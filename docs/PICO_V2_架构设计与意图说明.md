# Pico v2 架构设计与设计意图说明

> **文档性质**：Pico 下一阶段干净重建的唯一架构真相（Source of Truth）。
> 本文不仅写“怎么设计”，更着重记录**“为什么这么设计”**以及**典型场景的推演实例**，避免后续实现阶段因局部方便而偏离核心约束，或再次长出过度复杂的抽象。
> 配套实施规范与历史踩坑防回归清单见：[PICO_V2_实现对齐与防坑验收清单.md](PICO_V2_实现对齐与防坑验收清单.md)。

---

## 1. 背景反思与总体设计哲学

### 1.1 为什么不修修补补，而选择“保留好资产的干净重建”

`rewrite-11-03` 经历过一次全量重写，测试通过了 190 项，但实际使用质感依然奇怪、频繁需要救火修补。复盘下来，根因不是零散 Bug，而是**四条歪掉的承重结构**：

1. **双世界拼接**：后端按新契约重写，前端却把 `main` 的 9,147 行单体 `App.tsx` 和旧版隐藏 `<iframe>` 插件 UI 原样搬了过来，中间靠有损翻译层 `server/compat.ts` 强粘；后端只发粗粒度失效事件，前端还在等 18 种旧事件，导致发一条消息就触发 3–9 个 HTTP GET 刷新风暴，同时丢失 TPS、模型名、过期诊断与流式续传。
2. **水平并行切片导致接缝失真**：按 E/R/W/P/M 并行开发，各自用 Mock 跑绿单元测试，但真实跨模块边界大面积断裂（Vision 的 `toolResultMedia` 在拼装层丢弃、草稿续传 `digest` 字符串与对象错配、插件路由漏 `PATCH`、`restart()` 走到被状态机禁止的转移等）。
3. **重型仪式感与真实不变量倒挂**：设计引入了 64 槽连续 `submissionSeq + cancel-fill`、双 epoch、7 处各自复制的 JCS 幂等样板，但真正决定可靠性的约束反而写空了——全库塞进一张无索引 KV 表 `entities`、远程工具结果先 ACK 再落本地历史、5 阶段管线缺了 4 个、凭据透传给 `shell` 和普通插件。
4. **违背 0.x 原型定位**：在原型阶段过早背负了“假装分布式系统 + 永久兼容旧前端外壳”的双重包袱，丢掉了 Pico 最初追求的“小、透彻、顺手、诚实”。

因此，下一阶段采用 **“干净重建核心骨架 + 直接复用已验证资产 + 垂直切片推进”**：

- **直接复用的好资产**：
  - 64 份 Web CSS 与主题角色令牌体系（`--pico-*` 与既有视觉布局风格）；
  - Shell 的 `stdin gate` 启动门控 + `/proc` 进程身份（PID / pgrp / startTime / bootId）校验；
  - 严格 JSON / RFC 8785 JCS 编解码工具；
  - MCP 的 DNS Pinning 与 stdio 执行指纹校验思路；
  - 从 `main` 到 `rewrite-11-03` 沉淀出的全部真实踩坑回归用例。
- **彻底重塑的骨架**：
  - 结构化 SQLite 领域表与清晰的事务提交点；
  - 极简 Thread 单循环、真实落地的 5 阶段洋葱管线与单一结构 `ContextState`；
  - 极简 4 规则 Executor 协议与薄部署适配器；
  - 前后端同源共享契约（彻底消灭 `compat.ts`）、拆解后的 3-Owner WebUI 与热插拔 ESM 插件 UI。

### 1.2 六条不可违背的核心哲学

1. **三层解耦**：严格保持 **WebUI（交互） / Agent Runtime（调度与协调） / Executor（工作区执行环境）** 三层分离。
2. **用少量正交原语组合能力**：能用 `Project / Thread / Message / Execution / ContextState / Tool / Pipeline` 组合出来的行为，不发明新核心对象，不叠多余的状态机和专用钩子。
3. **全插件化 + 框架统一高频契约**：所有具体工作流、工具包、Provider、外部集成均以插件形式接入（内置插件保证开箱即用）；但**权限控制门、模型统一接入、全局用量审计、Slash 命令路由**这类高频且跨模块协同的必要能力，由框架提供统一契约底座，避免插件各自造轮子或互相绕过。
4. **事实不可改写，展示态由事实派生**：Conversation Log 只追加不修改；UI 状态从底层事实实时推导；绝不猜测网络断连后的现实副作用，不静默重跑可能已发生的副作用或付费调用。
5. **单一契约源**：所有跨边界数据（HTTP、WS、Executor Wire、插件能力）由同一 `src/contracts/` 模块同时导出 TypeScript 类型与运行时校验器，杜绝前后端/插件各写一份“差不多”的类型。
6. **诚实且克制**：预期内异常给清晰可读的提示与建议，未知代码异常诚实暴露错误摘要与 `errorId` 供翻查日志，绝不黑盒捂错让用户陷入被动。

---

## 2. 整体三层架构与边界划分

```mermaid
flowchart TD
  subgraph UI["WebUI (用户界面层)"]
    Theme["统一主题令牌 (--pico-*) + 框架标准组件库"]
    Owners["3 个状态边界: Session / Lists / ModelDraft"]
    Slots["语义 UI 栏位 (动态 ESM 热插拔加载, 优先复用框架组件, 允许图表等自定义内容)"]
  end

  subgraph RT["Agent Runtime (核心协调层)"]
    Edge["HTTP / WS 边界 (访问认证 + 单通道增量同步 + 统一错误出口)"]
    Domain["核心领域: Project / Thread 层次树 / Conversation Log / ContextState"]
    Engine["Thread 单循环 + 5 阶段洋葱管线 + Slash 命令路由"]
    Contracts["框架统一契约底座: 模型统一接入 / 工具目录与权限门 / 用量统计 / 结构化日志"]
    PluginHost["PluginHost (热加载、启停重载、作用域隔离存储)"]
  end

  subgraph EX["Executor (工具实际执行环境层)"]
    Kernel["统一无知 Agent 内核 (Host / Container / Remote 同协议同内核)"]
    ExecTools["工作区工具集 (内置核心工具包 + 插件扩展)"]
  end

  UI <-->|"共享契约 HTTP + WS"| Edge
  Edge --> Domain
  Edge --> Engine
  Engine --> Contracts
  PluginHost --> Engine
  PluginHost --> Contracts
  PluginHost --> Slots
  Contracts -->|"幂等账本 + 心跳保活 + 显式取消"| Kernel
  Kernel --> ExecTools
```

### 为什么框架必须统一提供“权限门”与“模型接入”契约？

如果把模型调用和权限检查完全交给插件各自实现，会出现三个结构性问题：
1. **统计与审计断裂**：全系统的 Token 消耗、TTFT/TPS、失败尝试次数、以及谁授权了哪次工具调用，必须有统一的事实记录点，否则 `Usage` 统计和排错审计无法覆盖所有插件。
2. **旁路风险**：外部集成（如 QQ）或新插件如果各自拼 HTTP 调模型、直接调工具处理器，很容易绕开审批门或漏掉参数校验（11-03 的 QQ `allowAsk` 旁路和插件透传 `integrations.mcp` 就是教训）。
3. **开发成本过高**：让每个 Provider 插件自己写并发队列、流式草稿缓冲、超时取消与诊断记录，或者让每个工具插件自己写审批挂起与状态持久化，既重复又极易出错。

因此分工非常清晰：**框架统一管契约、流转、队列、审批门和用量事实；插件专注提供具体策略（Permissions）、具体 Provider/Adapter（OpenAI/ChatGPT/ACP）和具体工具（Executor/Runtime/MCP）。**

---

## 3. 核心领域模型、Project 与工作区设计

> 注：Project 与工作区边界目前定为清爽初版，保持低耦合，后续可根据实际多项目使用体验再微调。

### 3.1 Project 与 Thread 层次模型

- **Project**：可选的组织容器，用于归类相关 Thread、承载跨 Thread 共享记忆（如 Project Memory），可配置一个**默认的本地工作区目录**。
- **Thread**：长期存在的核心工作单元，可独立存在，也可属于某个 Project，支持 `parentThreadId` 构成原生 **Thread 层次树**。
  - **为什么层次树必须放在框架核心？** 因为内置的 `Collaboration` 子代理插件和未来可能的 `Orchestrator` 编排插件都依赖父子关系做权限继承、范围隔离、消息归属校验和侧栏/子线程展示，放在核心里才能保证所有插件共用同一份真实关系，不靠字符串拼接或插件自报父子关系。
  - Thread 创建时固定执行模式与绑定环境，不在运行途中切换环境；需要切换环境时在同一 Project 下新建 Thread。
  - 归档、恢复、隐藏只改变可见性与运行许可，绝不删除历史和工作区文件；独立 Thread 可转为 Project 并沿用其既有环境与账本。

### 3.2 四种执行模式与工作区语义

| 模式 | Executor 归属 | 工作区语义 | 设计理由 |
| --- | --- | --- | --- |
| **Chat** | 无 Executor（纯 Runtime 内置） | 无工作区 | 轻量对话或纯 Runtime / MCP 工具场景，不拉起任何本地进程或容器 |
| **Host** | 本机受管 Executor | Project 的默认本地工作区仅作为默认 `cwd`，**不人为限制 Agent 的可见路径范围** | 宿主模式的核心价值就是复用用户本机完整工具链与跨目录资料；真安全边界交给 Permission 审批，而不是做一层容易被 `shell` 绕过的假路径沙箱 |
| **Container** | 本地 Podman 受管容器 | **特殊隔离**：仅将当前工作区目录 bind-mount 进容器 `/workspace` | 容器天然提供文件系统隔离与干净环境，默认允许工作区工具执行，免打扰 |
| **Remote** | 连接远端独立运行的 Executor | 由远端 Executor 自身的工作区配置与模式决定 | Runtime 不对远端路径做本机文件系统探测或路径猜想 |

> [!NOTE]
> **Web 文件下载的独立边界**：虽然 Host 模式不限制 Agent 工具读取工作区以外的文件，但暴露给浏览器的 Markdown 相对文件下载接口（`GET /api/threads/:id/workspace-file`）必须始终严格限制在绑定的工作区目录内（校验 `realpath` 防 symlink 逃逸），防止 Web 接口成为读取宿主任意系统文件的漏洞。

---

## 4. Agent Loop 与上下文管线机制（核心详述）

### 4.1 为什么把“会话历史（Log）”与“当前上下文状态（`ContextState`）”分开？

系统维护两份职责截然不同的持久数据：

1. **Conversation Log（只追加事实日志）**：
   - 本质是一个 **append-only log**，按每条 Thread 严格单调递增的 `seq` 永久记录一切已提交事实：`user_message`、`assistant`（完整回复与工具调用列表）、`tool_result`、`control`（如 `context_compacted`、`context_rewound`），以及插件追加的命名空间事实（`plugin_fact`）。
   - **铁律**：压缩、回退、插件改写投影，都**绝不修改或删除** Conversation Log 中的任何历史条目。它永远是用户回看历史、审计取证和极端回退重建的权威事实。
2. **ContextState（当前工作上下文状态）**：
   - 每个 Thread 持久化维护当前活动分支 `activeBranchId` 及其有序结构化单元列表 `units`（仅 4 种基础单元：`message`、`model_round`、`summary`、`extension`）。
   - **为什么不每次从 Log 现算？** 长 Thread 动辄数千条历史，若每次发模型请求都重扫全量 Log 推导压缩和分支状态，热路径复杂度会随历史线性恶化，且容易把投影读取和状态写入搅成一团。独立维护持久 `ContextState` 后，常规请求直接读取当前分支的活跃单元（通常仅数十条），复杂度恒定且状态清晰可查。

### 4.2 上下文管线（Projection Pipeline）、缓存友好原则与内置 `compact`

```mermaid
flowchart LR
  Input["用户原始消息 -> 原样写入 Conversation Log"] --> State["ContextState (当前活动分支单元)"]
  State --> Stage1["1. 前置展开插件 (如 @file 展开, 必要时追加新 Log)"]
  Stage1 --> Stage2["2. 上下文瘦身插件 (如 Rolling Context 轮次摘要)"]
  Stage2 --> Stage3["3. 内置 Compact (达到阈值或手动 /compact 时压缩旧前缀)"]
  Stage3 --> Stage4["4. 持久背景与多模态注入 (Goal / Memory / 静态工具指引 / Vision / 图片 Paste)"]
  Stage4 --> Prompt["冻结 ModelPrompt -> 进入 Model 阶段"]
```

这一管线排布背后的**四条关键设计理由**（含具体案例）：

1. **原始消息必先原样落 Log，展开放在管线最前面（不单独造 `messageIngress` 钩子）**
   - *例子*：用户在输入框打了 `@src/app.ts 帮我看看这段代码`。原始文本必须原样落入 Conversation Log 保证事实不失真；随后在管线最前面由展开插件解析 `@src/app.ts`，将展开内容用于当前上下文，若需要留存展开依据则额外追加一条 Log，既不破坏事实又不增加多余钩子层级。
2. **Rolling Context 与内置 `compact` 不做特殊“协作协议”，靠管线顺序自然衔接**
   - *为什么*：之前如果让内置 `compact` 去识别 Rolling 插件的私有结构，核心就会耦合特定插件。
   - *例子*：在上下文管线上，`Rolling Context` 排在内置 `compact` **之前**。启用 Rolling 时，旧轮次先经 Rolling 处理为摘要单元；当整体上下文仍然逼近阈值触发内置 `compact` 时，内置 `compact` 看到的**本来就是 Rolling 处理后的结果**，直接对当前旧前缀做压缩即可。两个机制完全正交，停用 Rolling 时内置 `compact` 照常独立工作。
3. **不希望被压缩丢弃的内容靠后注入，且严格遵守 Prompt Prefix Cache 友好原则（不单造 `PreCompact` 钩子）**
   - *为什么*：Goal 目标、Project Memory、Global Memory 等当前业务状态本来就不是对话历史前缀，把它们安排在内置 `compact` **之后**注入，它们天然不会被压缩丢弃，完全不需要单造一个 `PreCompact` 钩子把它们硬塞进摘要提示词里。
   - *缓存铁律*：不要频繁改写靠前的注入内容，否则会击穿模型提供商的 Prompt Prefix Cache 导致成本与延迟飙升。例如历史上 `Todo` 插件曾把动态变化中的 50 条待办直接塞进 System Prompt，结果每改一条 Todo 整段缓存就失效——正确做法是 **System 只放静态工具指引**，让模型按需调 `todo_list` 读取；真正随轮次变化的小段注入放在靠后位置。
4. **多模态（Vision 与未来的图片 Paste）均以管线注入方式统一接入**
   - *例子*：`Vision` 插件在 `projection` 管线尾部扫描当前分支仍保留的已完成多模态工具结果（如 `read_image`），按预算倒序选图、正序输出并把图片引用附到顶层 `ProjectionResult.toolResultMedia`（避免旧版嵌套丢失的 Bug）。
   - *扩展例子*：未来需要支持用户在输入框直接 **Paste 粘贴截图** 时，同样可以做成一个插件——前端 Composer 留轻量粘贴入口存下图片引用，后端插件在 `projection` 管线把它注入到对应消息的图片块中；至于通用文件上传附件，因涉及工作区落盘归属与清理策略，留待后续单独设计，不在首版硬塞。

#### 内置 `compact` 的可靠执行细节

- **触发**：手动 `/compact` 或主步骤准备时 Token 预算超阈值。
- **Token 预算三级降级**（修复旧版含图片/reasoning 时自动压缩静默失效的坑）：优先采用兼容的最近一次真实请求 `input + output` → 其次当前精确计量 → 最后明确标注的字符估算；且快照始终如实向 WebUI 透出 `contextUsage`。
- **Suffix Rebase（防压缩期间丢失新消息）**：压缩模型调用在事务外异步执行（受并发预算与 `AbortSignal` 约束）。提交时**只校验被替换的旧前缀单元（`unitIds + digest`）未被改动**，如果等待期间有新消息或子 Thread 回复到达尾部，直接将其原样保留在新 `summary` 单元之后（绝不因无关背景如 Todo/Memory 变化而废弃已付费摘要），同时向 Conversation Log 追加一条 `context_compacted` 控制记录用于前端渲染压缩卡片。

### 4.3 彻底解决“状态与历史分离后 Rewind 麻烦”的方案

**为什么旧版 Rewind 复杂又出 Bug？**
因为 `rewrite-11-03` 在 `ContextState` 里同时维护了 `visible-node` 链表和 `raw ref + overlay` 两套索引，且子分支通过继承父分支 `overlay` 共享压缩状态，结果一分叉就漏截断，导致父分支的摘要串进子分支。

**v2 采用“单表独立分支 + 两路径物化”彻底拉直：**

- 数据库只存一张 `context_units(branch_id, position, unit_id, kind, payload_json, source_seq_start, source_seq_end, digest)`，每个分支拥有自己完整独立的单元行，**零跨分支共享指针、零 overlay 叠加**。
- 当用户对任意历史记录 `targetRecordId (seq = T)` 执行 `Rewind` 时：
  - **路径 A（常见：目标仍在当前分支未压缩单元中）**：新建 `branchId`，在单事务内直接把当前分支 `position <= target` 的单元复制一份到新分支（通常仅几十到几百行，毫秒级完成）。
  - **路径 B（目标已被早期 `compact` 折叠进摘要）**：因为 append-only 的 **Conversation Log** 完好保存了所有原始消息、完整 Assistant 与工具结果，按 `seq <= T` 一次性从 Log 重建结构化单元写入新分支（**只在执行 Rewind 的这一次读 Log，常规对话热路径永远不扫 Log**）。
- **Rewind 行为边界**：
  - 切换 `activeBranchId`，并在 Conversation Log 追加一条 `context_rewound` 可见控制事实；旧分支原样保留，可随时浏览切换；
  - Rewind 只是对话上下文分支选择，不回退权限规则、模型连接、共享记忆与 Goal/Todo；
  - **Rewind 提交后绝不自动启动新模型回复**，等用户发新消息或显式点 `Continue`。

### 4.4 单循环控制语义与 5 阶段洋葱管线（附推演实例）

每个 Thread 同一时间至多运行一条主循环（带 `loopEpoch` 防迟到回调串写）：
- **Pause ≠ Interrupt**：`Pause` 只登记阻塞、允许当前模型和并发 Tool Batch 自然结算完毕后停止；`Interrupt` 才向在途模型与工具发送取消信号。
- **展示态纯派生**：`idle / running / pausing / paused / waiting_permission / model_error / archived` 全部由“活动步骤 + 按 `owner` 登记的 `thread_blockers` + 归档标记”实时派生，不单独存可写 `displayState` 字段。
- **轮次闭合即清空活动批次**：同一模型响应产生的并发工具调用组成固定 Tool Batch，全部结算完毕闭合 `model_round` 后立即清除 `active_batch_id`，彻底杜绝残留批次破坏 Pause/Continue 和阻塞门判定。
- **洋葱模型 5 阶段管线**：`step`、`projection`、`model`、`toolBatch`、`toolInvocation` 全部采用标准中间件签名 `(ctx, next) => Promise<Result>`：
  - 显式调用 `await next()` = 放行，并在 `next()` 返回后拿到真实结局；
  - **不调用 `next()` = 拦截接管**（主循环唯一防空转规则：若本步被拦截且未产生新的待处理输入，循环即自然停止等待下次唤醒）。

#### 为什么洋葱模型极其强大？看 4 个核心实战例子

1. **例子 1：Orchestrator 编排插件（感知子 Thread 结束 + 确定性调度）**
   - 不需要另造复杂的全局事件总线或三态返回值：
   - Orchestrator 注册在 `step` 管线上：
     - 对子 Thread：执行 `const result = await next()`，返回后若发现没有新的工具调用（或报错结束），立刻获知该子任务已结束，直接汇总结果并向父 Thread 投递消息或唤醒下一步编排；
     - 对父 Thread：若当前处于“等待 3 个子任务汇聚”或“纯确定性派发下一阶段、无需调 LLM”的阶段，直接**不调 `next()`** 完成调度并停下，等最后一个子任务在 `step` 后置逻辑里把它唤醒。
2. **例子 2：通过 ACP 接入完整外部 Coding Agent（如 Claude Code / Codex / Gemini CLI）**
   - ACP 外部 Agent 的特点是：收到一句 prompt 后，它在自己进程内一口气跑完多步思考 + 工具调用 + 最终回答，一边流式推送事件，遇到敏感操作时反向请求宿主 `session/request_permission`，需要读写/终端时反向回调宿主 `fs/*` 与 `terminal/*`。
   - 接入方式极其自然：ACP 插件直接**拦截 `step`（不调 `next()`）** 接管该轮运行，并调用框架已有的四个标准能力——
     1. 推流式草稿（正文/思考/工具进度）；
     2. 追加标准对话事实（`assistant / tool_call / tool_result`，WebUI 自动渲染成原生 Tool Card）；
     3. 收到 `request_permission` 时调用框架统一权限门；收到 `fs/* / terminal/*` 时转发给该 Thread 绑定的 Executor；
     4. 监听框架 `Interrupt` 传下的 `AbortSignal` 映射为 ACP `session/cancel`，结束后回报 Usage 事实。
3. **例子 3：工具调用前后拦截（替代 `PreToolUse / PostToolUse`）**
   - `toolInvocation` 中间件在 `next()` 之前可拦截/校验/走权限门；在 `await next()` 之后可清洗超大输出、记录审计、在 `apply_patch` 后自动触发 lint/typecheck 并反馈结果。
4. **例子 4：状态提醒统一管理**
   - 一个负责桌面通知 / 声音 / 外部推送的提醒插件，只需分别挂在 `step` 后置（感知任务结束变 `idle` 或出错 `model_error`）和权限门 / `toolInvocation`（感知卡在 `waiting_permission`），即可统一承接全部常见提醒场景，不需要为每个状态硬编码一套复杂钩子。

---

## 5. 框架统一契约：模型接入、工具权限、用量统计与 Slash 命令

### 5.1 统一模型接入与有状态会话兼容（凭据由插件自理）

- **框架职责**：
  - 统一管理 Provider 实例配置列表、模型目录缓存、Thread 级和插件级模型选择（调用前冻结目标和参数，绝不静默降级或偷换模型）；
  - 统一运行调用队列、超时取消、`text / reasoning / tool_preview` 三车道流式草稿推送、单次物理尝试诊断（**TTFT、TPS、各次 attempt 状态与错误、可过期的请求输入快照**，过期明确返 `expired`）；
  - 统一落盘全局 **`usage_records` 事实表**（Thread / Project / Provider / Model / 用途 `primary` 或插件命名空间用途 / 实际 Token 维数，缺失字段保持 `null` 绝不伪造为 0），支撑全局使用量统计。
- **插件职责**：
  - 注册 Provider 类型、模型发现逻辑与协议 `ModelAdapter`（请求编码、流式解析、重试策略声明、参数 UI 控件与对称的 `encodeParams / decodeParams`，确保非 ChatGPT 参数正常回显、OpenAI Responses 发送合法嵌套结构）；
  - **凭据完全由插件自行实现与保存**（框架不建中心 `SecretStore` 也不做全局 pin/GC）：例如 OpenAI 插件自行托管 API Key、ChatGPT 插件自行托管并串行刷新 OAuth Token；公开配置接口只返回 `hasCredential: boolean` 或掩码，调用前通过 Adapter 回调提供本次请求的授权头。
- **兼容有状态模型/协议设计（OpenAI Responses `previous_response_id` & ACP `session_id`）**：
  - *为什么需要*：传统 Chat Completions 每次无状态发全量消息；但 **OpenAI Responses API 支持 `previous_response_id` 服务端有状态链式延续**，**ACP 支持 `session/new` + 增量 `session/prompt`**。一旦用户执行了 **Rewind** 或触发 **Compact**，上下文已被改写，如果只给 Adapter 一份扁平消息数组，它无法分辨“该复用远端会话只发新增消息”还是“必须丢弃旧远端状态重建会话”。
  - *极简解法*：框架调用 `ModelAdapter` 时，除标准 `ModelPrompt` 外顺手附带不可变会话锚点：
    ```ts
    sessionAnchor: {
      threadId: string;
      branchId: string;
      contextRevision: number;
      contextRewritten: boolean; // 自上次成功调用后是否发生过 compact / rewind / branch 切换
      incrementalUnits: ContextUnit[]; // 自上次成功调用后新增的单元
    }
    ```
    并允许 Adapter 在当前 `(threadId, branchId)` 下保存少量不透明的远端状态指针（如 `previousResponseId` / `acpSessionId`）。无状态适配器直接忽略该锚点；有状态适配器据此零误差判断续接或重置。

### 5.2 统一工具目录与不可绕过的权限门

- **三类工具统一注册**：Runtime 工具、Executor 工具、以及外部工具源（如 **MCP 内置插件** 通过框架 `toolSources` 契约动态注册的工具），全部汇总到框架统一 Tool Catalog，强制工具名唯一校验与调用前 JSON Schema 校验。
- **不可绕过的授权门**：
  - 工具可见性（模型看得到）≠ 授权执行；
  - 每次实际副作用执行前必须经过框架权限门（返回 `allow` / `deny` / `ask`）；
  - 框架支持标准 `SchemaProjection`：权限插件可为兼容工具注入模型侧辅助字段 `permission_reason`，框架在验证并剥离该字段后再把纯净的 `actualArguments` 交给执行器，审批摘要严格绑定真实参数与目标；
  - 审批等待挂起在持久化的 `approvals` 表上，**不占用主循环执行槽**；点击“允许并记住（`rememberForThread`）”在同一事务内提交本次放行与 Thread 工具规则（绝不再发生同 `operationId` 碰撞）；
  - 外部消息入口（如 QQ）统一使用框架的**显式集成授权策略**（声明允许的工具白名单与目标聊天范围），彻底杜绝绕过权限门的特判代码。
- **权限插件职责**：提供具体默认策略（Runtime `allow`、Container `allow`、Host `ask`、MCP `ask`、`list_project_threads` `ask`）、规则管理、Child 首次继承、Auto-Review 辅助审核与审批界面。

### 5.3 统一 Slash 命令路由（开放插件注册入口）

- 框架提供 `CommandRegistry`，**任何插件均可注册 Slash 命令**（声明 `name`、`description`、`argsHint`、`scope` 与执行器），彻底补齐之前漏掉的插件入口。
- 用户在 Composer 输入 `/` 时自动拉取注册表补全，`/help` 自动汇总全部已启用命令；命中 Slash 命令时走独立命令通道，**不写成普通用户对话消息，不自动触发模型推理**。

---

## 6. 插件平台、内置插件全景与热插拔 UI

### 6.1 插件能力声明与极薄生命周期点

插件为独立模块包，由 `PluginHost` 统一管理加载、启停与热重载（忙时拒绝重载防多代并跑）。**所有内置插件均走同一套注册接口，严禁框架层硬编码特判绕过**。

| 能力面 | 职责说明 |
| --- | --- |
| `executorTools` | 注册运行在 Executor 环境里的工作区工具 |
| `runtimeTools` | 注册运行在 Runtime 侧的控制/工作流工具 |
| `toolSources` | 动态注册/注销外部工具源（如 MCP 插件） |
| `pipelines` | 注册 5 阶段洋葱管线：`step`、`projection`、`model`、`toolBatch`、`toolInvocation` |
| `providers` / `modelAdapters` | 注册模型 Provider 类型、模型列表发现与协议适配器（含参数控件） |
| `permissionPolicy` | 向框架统一权限门提供规则判定与审批扩展 |
| `commands` | 注册 Slash 命令入口 |
| `ui` | 注册语义 UI 栏位（动态 ESM 入口） |
| `themes` | 注册符合 `--pico-*` 角色契约的主题配色与静态资源 |
| `ingress` | 注册外部消息入口（统一走 `submitMessage` + 显式集成授权策略） |
| `state` / `facts` | 插件自身命名空间的行级持久状态与只追加业务事实（严禁跨插件读取或暴露整库事务） |
| `logger` | 可选将插件自行脱敏后的结构化日志并入框架统一日志流（关联 `errorId / threadId / executionId`）；插件也可自行保存日志 |
| `onThreadCreated` / `onThreadArchived` | **仅保留这两个极薄可选回调**（原因见下） |

#### 为什么只保留 `onThreadCreated` 和 `onThreadArchived` 两个极薄回调？

盘点历史全部需求后，绝大多数插件状态靠首次访问时**懒初始化**即可，不需要生命周期钩子。真正无法用懒初始化或洋葱管线替代的只有两件事：
1. **创建时刻的快照继承（`onThreadCreated`）**：新建根 Thread 时捕获当时工具可见默认值（防止日后改全局默认值破坏老 Thread）；新建 Child Thread 时，框架复制父 Thread 此刻的模型选择与工具开关，Permissions 插件在此刻按环境匹配条件**首次继承父权限规则**（之后父子独立演化）。
2. **资源回收（`onThreadArchived`）**：Thread 被归档或隐藏删除时，给持有外部有状态资源的插件（如未来 ACP 外部进程会话、OpenAI Responses 缓存指针或外部通道路由）一个干净的释放时机。

### 6.2 开箱即用的内置插件清单

- **Executor 默认工具包**：`read_file`、`read_image`、`search_files`、`apply_patch`、`shell`
- **模型接入与参数**：`OpenAI-compatible`、`ChatGPT Plan (OAuth)`、`Model Parameters`
- **权限控制**：`Permissions`（默认策略、Thread/MCP 规则、单次/记住审批、Child 继承、Auto-Review）
- **外部工具托管**：`MCP`（内置插件形态，管理 stdio 执行指纹确认与清洁环境变量 + Streamable HTTP 安全连接，通过 `toolSources` 接入框架工具目录与权限门）
- **上下文与多模态**：`Vision`、`Project Memory`（含 `/project-context`）、`Global Memory`、`Rolling Context`
- **协作与工作流**：`Collaboration`（基于框架 Thread 层次树提供 `spawn_thread` / `send_thread_message` / `list_project_threads` / `list_child_threads` / `read_thread_history` / `/children`）、`Goal`、`Todo`
- **统计、体验与外观**：`Usage`（基于框架统一 `usage_records` 提供费率、多维图表报表与 Composer 用量条）、`Auto Title`、`Deepsea Theme`、`Workspace / Help`
- **外部消息通道**：`QQ Adapter`（OneBot 入站 + 显式集成策略）

### 6.3 插件热插拔 UI：统一主题 + 不卡死自定义内容

**为什么既不沿用隐藏 `<iframe>`，也不做成静态编译进主 React？**
- 静态编译进主包会失去运行时热插拔与独立开发扩展性；
- 隐藏全屏 `<iframe>` + `MessageChannel` 则是为了浏览器不可信沙盒付出的过度代价（引发每次开弹层冷启动卡顿、2×228KB 重复打包 React、Firefox 沙盒丢 Cookie 和 HTTP crypto 补丁），而 Pico 的 Node 侧插件本就是本地可信代码。

**v2 采用“独立浏览器 ESM 动态加载 + 宿主暴露统一主题组件库”：**
1. **真正热插拔**：插件独立提供轻量前端 ESM 入口，由 Runtime 托管；WebUI 运行时按需动态 `import()` 挂载到对应语义栏位，支持热启停与热重载，完全不随主框架编译。
2. **统一主题管理**：宿主向插件暴露框架标准组件库（按钮、输入框、下拉、开关、卡片、列表、表格、状态胶囊、折叠面板、弹层）及全局 `--pico-*` CSS 变量。**插件开发指南明确要求常规交互界面优先复用框架组件**，自动适配 Light / Dark / 插件主题与移动端布局。
3. **允许必要自定义内容**：对图表（如 `Usage` 费用趋势图、`Rolling` 上下文占比图）、彩色 Diff 视图、图片缩略图等标准控件无法表达的内容，允许插件在宿主插槽容器内自由渲染 SVG / Canvas / 自定义视图，并读取 `--pico-*` 主题色保持视觉和谐。
4. **语义栏位覆盖**：`thread.toolbar`（工具栏按钮及点击展开卡片）、`tool.result`（时间线内工具调用卡片的内容增强，如审批操作、Diff 或缩略图，未注册则回退框架通用 Tool Card）、`composer.action`（含未来图片粘贴等扩展入口）、`composer.status`（如 Usage 指标条）、`settings.page`、`provider.editor`。

---

## 7. Executor 极简语义模型

延续“用少量正交语义组合行为”的一贯风格，彻底放弃 11-03 过度复杂的 64 槽连续 `submissionSeq + cancel-fill` 状态机。Host / Container / Remote 共用同一个无知 Agent 内核（不理解 Project / Thread / Goal / Model），由 **4 条正交规则** 组合出全部行为：

1. **稳定身份的幂等账本 + 先落本地再 ACK**
   - 唯一执行键：`(executorAuthority, executionId, inputDigest)`。同 ID 同输入幂等返回原回执，同 ID 异输入报冲突；不同执行天然无序并行，永不出现 `sequence_gap` 卡槽。
   - `query` 纯只读不唤醒不调度，明确区分 `found / not_found / expired`（客户端按结构化结果解码，不把 404/410 当网络报错）。
   - Runtime **必须在本地单事务完成历史、Context 结果槽与内容落盘之后**，才向 Agent 发 `ack(executionId, terminalDigest)`；Agent 收到 ACK 后回收大输出载荷，仅留轻量终态索引。
2. **统一心跳保活 + 执行本地自保活（全单调时钟）**
   - 活跃 Thread 浏览（viewer）和活跃插件（plugin）由 Runtime 按环境聚合并定时发送心跳保活；
   - Agent 收到已接纳未终结的 `execution` 时自动在本地保活直到终态（不依赖 Runtime 在线）；终态未 ACK 仅保留磁盘数据，不继续保活进程或容器；
   - 全部保活归零且无在途文件下载/管理请求时，Agent **自主排空并按类型释放**（Host 进程退出、Container `stop` 但不删容器/工作卷、Remote 断开客户端连接），不叠加第二层 idle 倒计时。
3. **显式控制状态，绝不隐式推断**
   - 断连 ≠ 取消；心跳停止 ≠ 强杀；Runtime 退出 = `detach`（只释放自身心跳并断连，不取消外部工具）。
   - 需要停止工具时显式发送 `cancel(executionId)`，写入取消状态并按进程组终止工具，等待真实退出后回报终态（保留已产生的部分 `stdout/stderr` 与准确的 `effectCertainty`）。
   - `restart` / `update` 显式挂起 `draining` 拒绝新提交，等待在途任务或明确报 `busy`，状态机简明闭合不再自锁。
4. **薄部署适配与工具安全底线**
   - Host、Container、Remote 全部启用 Bearer 鉴权；Agent 读取 `PICO_EXECUTOR_TOKEN` 后立即从 `process.env` 删除，绝不透传给 `shell`。
   - Podman 容器停启后动态重发现端口（或绑定稳定本地端口）并做 HTTP 就绪轮询；`observe()` 准确区分 `"stopped"`（前端显示 `inactive`）与真实连接故障。
   - 保留 `shell` 的 `stdin gate` + `/proc` 进程身份校验；输出采用独立 `output_chunks` 表分段追加（消除全块 BLOB 重写），超限标记 `output_limit` 并显式取消；`read_file` 有界读取并回 `truncated: true`，`apply_patch` 严格校验且支持 `diff --git`，全工具响应取消信号。

---

## 8. 实时同步、流式草稿、认证、日志与诚实错误处理

### 8.1 实时同步、流式草稿与性能/用量体验

这组链路直接决定产品日常使用的顺滑度，必须多模块端到端贯通：

- **WebUI 拆解为 3 个清晰状态边界**（均由 `owner + generation` 守卫防止快速切换串态）：
  1. `Session`：当前选中 Thread 的快照、分支、历史分页、待审批与同步游标；
  2. `Lists`：Project 列表、独立/归档 Thread 列表与按需分页（绝不启动全量预拉）；
  3. `ModelDraft`：按 `(executionId, streamId, attemptId)` 管理的流式草稿，拆分为 `text`、`reasoning`、`tool_preview` 三条车道。
- **单通道增量 WebSocket 同步**：
  - 连接建立即订阅（不要求必须先选中 Thread），服务端推送细粒度增量事实事件（新消息、执行状态变更、待审批、Thread/Project 元数据变更、插件视图失效）；
  - 断线重连先按游标补放，仅在超出保留窗口时返回 `resync_required` 重拉快照（始终保留本地未提交 Composer 草稿），彻底消灭 9-GET 刷新风暴与重复订阅断连。
- **流式草稿与统计数据全链路贯通**：
  - 前后端共用 `DraftChunk` 定义（UTF-16 offset + 摘要校验），允许早到 delta 先缓存再挂接，断线精确补拉，直至正式 Assistant 记录落盘后平滑交接；
  - 单次请求的 **TTFT、TPS、Token 用量与 `providerRequests` 明细** 从 `ModelService` 直通前端气泡与 Composer 底部栏；
  - 全局已提交主调用与辅助调用持续汇入 `usage_records`，由 `Usage` 插件提供费率配置、多维筛选报表与自定义趋势图。

### 8.2 访问认证

完全沿用既有简洁可靠的方案：
- 监听回环地址（`127.0.0.1` / `::1` / `localhost`）时默认直连免 Token；
- 绑定非回环地址时强制要求 ≥32 字节的 `PICO_ACCESS_TOKEN`（或显式启动确认参数），浏览器通过 `HttpOnly / SameSite` Cookie 会话鉴权，支持登出撤销与更换 Token 即时失效。

### 8.3 极简两层错误处理与日志归属

抛弃过去“把所有未知报错捂成一句泛化提示导致用户极其被动”的黑盒风格，采用**极简两层模型 + `errorId` 关联查日志**：

```ts
type PicoError = {
  kind: "expected" | "unexpected"; // 计划内可预期异常 vs 未知/代码本身异常
  category:
    | "validation" | "auth" | "permission" | "conflict"
    | "busy" | "network" | "upstream" | "not_found" | "expired" | "internal";
  code: string;        // 稳定归属码，如 "executor.unreachable" / "model.rate_limited"
  message: string;     // expected: 可读说明；unexpected: 诚实的错误摘要
  errorId: string;     // 短定位码（如 "err_9f3a2c18"），用于直接检索服务端日志
  source: string;      // 发生模块/阶段，如 "runtime.model" / "plugin:pico.mcp"
  hint?: string;       // 下一步操作建议（如“点击刷新页面”/“检查远端服务”）
  retryable?: boolean; // 是否允许直接重试
};
```

- **预期内异常（`expected`）**：参数校验、权限拒绝、版本冲突、资源忙、环境空闲停止（正常展示 `inactive` 而非报错）、网络超时/断连、Provider 429/5xx、诊断过期（明确展示 `expired`）——界面直接展示清晰可读的 `message` 与 `hint` 及对应操作按钮。
- **未知异常（`unexpected`）**：代码 Bug、未捕获异常、契约校验失败——界面**诚实展示错误摘要、`source`、`code` 与 `errorId`**（紧凑折叠区支持一键复制定位信息），完整堆栈连同相同 `errorId` 写入服务端结构化日志，不把整页堆栈糊在界面上，也不让用户无从定位。
- **唯一错误出口**：所有 HTTP 路由（含插件路由）和 WS 通道统一映射准确状态码与 `PicoError`，**严禁以 HTTP 200 返回失败结果**。
- **日志与脱敏归属**：框架不内置全局正则脱敏器，由**各模块与插件自行保证不向错误和日志输出明文凭据**。框架提供结构化日志写入契约（`logger`），插件可声明并将自己的日志并入框架统一日志流（方便按 `errorId / threadId` 串联排错），也可以完全自行保存日志。
