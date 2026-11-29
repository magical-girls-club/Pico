# Pico v2 实现对齐规范与历史踩坑防回归清单

> **配套设计**：[PICO_V2_架构设计与意图说明.md](PICO_V2_架构设计与意图说明.md)。
> **文档目的**：专门防范 11-03 重写中“设计文档很严谨、单测 190 项全绿、拼起来却接缝全断”的失真问题。本文固定实施阶段的最小共享契约、精简数据表、28 项历史踩坑防回归红线，以及按垂直切片交付的真组装验收门禁。

---

## 1. 工程结构与防漂移铁律

### 1.1 目录结构与依赖方向

```text
src/
  contracts/        # 唯一共享契约源：TS 类型 + 运行时校验器（WebUI / Server / Runtime / Executor / 插件共用）
    common.ts       # 强名义 ID/Revision、PicoError、CommandReply、LoggerContract
    api.ts          # HTTP 请求/响应 DTO 与严格 decoder
    ws.ts           # WS 增量事件、三车道流式草稿（text/reasoning/tool_preview）、resync
    executor.ts     # Executor HTTP 协议请求/回执/心跳/输出分页
    plugin.ts       # PluginManifest、5 阶段洋葱管线、工具源、模型接入（含会话锚点）、权限门、Slash 命令、UI 栏位
  persistence/      # runtime.sqlite（结构化领域表）、ContentStore、原子事务边界、文件锁
  runtime/          # ConversationStore、ThreadLoop、ContextState（单表独立分支）、Compaction、ModelPreparation
  model/            # ModelService（并发/流式/TTFT/TPS/Usage 事实）、ModelAdapter 注册表
  executor/         # 统一无知 Agent 内核、ledger.sqlite（幂等账本+分段输出+心跳保活）、复用 stdin gate + 进程校验
  environment/      # Host / Container(Podman) / Remote 薄适配器、工作区环境复用、Runtime 心跳聚合器
  plugins/          # PluginHost、非旁路权限门底座、Slash 命令路由，以及全部独立内置插件包
  server/           # Auth（沿用原方案）、HTTP 路由（含全方法插件路由）、WS EventGateway、统一错误出口与结构化日志
  web/              # 3 个 State Owner（Session/Lists/ModelDraft）+ 框架主题组件库（暴露给插件 ESM）+ 拆分区域组件 + 复用 64 CSS
```

### 1.2 五条硬性工程纪律

1. **彻底禁止 `compat` 翻译层**：`src/web/` 直接 import `src/contracts/api.ts` 与 `src/contracts/ws.ts` 的类型和运行时校验器；字段名变动在编译和契约测试期即报错，消灭前后端字段漂移。
2. **禁止上帝文件与跨层绕路**：严格按模块职责拆分，不在 `application` 或 `plugins/index.ts` 里硬编码绕过 `PluginHost` 的特判；内置插件与外部插件走完全相同的加载与管线路径。
3. **禁止 HTTP 200 吞错误与黑盒报错**：所有路由（含插件路由）统一经唯一响应出口把失败映射为对应 HTTP 4xx/5xx + `PicoError`；未知异常必带 `errorId` 与真实错误摘要。
4. **凭据与日志归属清晰**：框架不设中心 `SecretStore` 也不做全局猜测脱敏；各插件自管凭据、自保日志不泄密，框架管好自身 HTTP 授权头与 Executor Token（启动即从 `process.env` 删除）。
5. **垂直切片真组装验收**：每个切片必须通过**不 Mock 中间层**的端到端测试（真实 SQLite + 真实 `createApplication` + 真实 Express/WS + 前端真实 decoder + 真实 Agent HTTP）才能进入下一片。

---

## 2. 精简核心数据表与关键契约对齐

### 2.1 `runtime.sqlite` 精简领域表（告别单一 KV 表 `entities`）

| 表名 | 唯一所有者 | 核心字段与索引 | 必须守住的不变量 |
| --- | --- | --- | --- |
| `projects` | Project / Workspace | `id`, `name`, `default_workspace_path`, `revision`, `created_at` | 默认本地工作区可选；不把 Host Agent 硬锁在工作区内 |
| `environments` / `executor_connections` | Environment | `id`, `kind(host/container/remote)`, `workspace_path`, `endpoint`, `config_json`, `revision` | URL 入库统一规范化；同真实工作区容器环境唯一复用 |
| `threads` | ThreadLoop | `id`, `project_id`, `parent_thread_id`, `environment_id`, `active_branch_id`, `active_step_id`, `active_batch_id`, `model_selection_json`, `tool_visibility_json`, `title`, `revision`, `last_user_message_at`, `archived_at`, `hidden_at` | **不存可写 `display_state`**（纯派生）；轮次闭合即清 `active_batch_id` |
| `thread_blockers` | ThreadLoop | `(thread_id, owner)` 主键、`reason_code`, `message`, `detail_json`, `created_at` | 按 `owner` 隔离，插件只能增删自身阻塞；所有阻塞均有明确解除路径 |
| `conversation_items` | ConversationStore | `(thread_id, seq)` 唯一、`record_id`, `kind(message/assistant/tool_result/control/plugin_fact)`, `payload_json`, `created_at` | 只追加不可改写；`compact` 与 `rewind` 均写入可见 `control` 记录 |
| `context_branches` / `context_units` | ContextState | `branches(branch_id, thread_id, parent_branch_id, fork_record_seq, revision, adapter_state_json)`；`units(branch_id, position, unit_id, kind, payload_json, source_seq_start, source_seq_end, digest)` | **单一权威分支表**，废除双索引与跨分支共享 overlay；`adapter_state_json` 供有状态 Adapter 存远端指针（如 `previous_response_id` / `acp_session_id`） |
| `executions` | ThreadLoop / Dispatcher | `id`, `thread_id`, `batch_id`, `invocation_id`, `kind(model/tool)`, `tool_name`, `args_json`, `input_digest`, `state`, `effect_certainty`, `result_json`, `error_json`, `model_id`, `provider_requests_json`, `usage_json`, `assistant_seq`, `projection_through` | 保留真实 `model_id`、TTFT/TPS、`provider_requests` 与 `projection_through`；确定性业务错结算为 `failed` 而非 `unknown` |
| `approvals` / `permission_rules` | PermissionGate | `approvals(id, execution_id, thread_id, binding_digest, status, decided_by)`；`permission_rules(scope_type, scope_id, tool_id, policy, meta_json, revision)` | `allow_remember` 单事务写审批与规则；集成策略显式绑定工具白名单与目标会话 |
| `usage_records` | ModelService | `id`, `thread_id`, `project_id`, `provider_id`, `model_id`, `purpose`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `duration_ms`, `ttft_ms`, `created_at` | 只记已提交主调用与辅助调用；缺失 Token 字段存 `NULL` 绝不填 `0` |
| `plugin_state` | PluginHost | `(plugin_id, scope_type, scope_id, key)` 主键、`value_json`, `revision` | 全部有状态插件统一行级存储，隔离命名空间 |
| `notifications` / `audit_logs` | Persistence / Logger | `notifications(seq, journal_id, scope_kind, scope_id, event_type, payload_json, created_at)`；`audit_logs(id, error_id, source, level, thread_id, execution_id, payload_json, created_at)` | 有界保留；插件可通过 `logger` 契约并入 `audit_logs` |

- **Executor 侧 `ledger.sqlite`（独立于 Agent）**：仅 3 张清晰表——`executions`（以 `execution_id` 为主键，存 `input_digest`、`status`、`effect_certainty`、`result_json`、`terminal_digest`、`acked`）、`output_chunks`（按 `(execution_id, stream_id, chunk_seq)` 分段追加，彻底消除整块 BLOB 重写）、`leases`（外部 `viewer / plugin` 保活记录，配合 Agent 单调时钟与未终结 `executions` 本地自保活）。

### 2.2 关键跨边界协议对齐点

| 协议面 | 必须对齐的硬细节 |
| --- | --- |
| **HTTP 路由** | 插件路由完整放行 `GET / POST / PUT / PATCH / DELETE` 并统一走 `sendResult()`；提供 `POST /api/plugins/:id/reload`；`/api/health` 区分运行与 `draining`；缺失静态资源返回 404/过期错误，**绝不回退 `index.html`**；`POST /api/threads/:id/messages` 强制由登录会话注入 `origin`，绝不信任请求体自报 `origin` |
| **WS 单通道同步** | 连接建立即允许订阅（不要求先选 Thread）；推送细粒度增量事件 + 断线按游标补放 + 超窗发 `resync_required`（慢客户端先发 `resync_required` 再关连接）；前端**仅在成功应用事件后**推进 `eventCursor` |
| **三车道流式草稿** | 共用 `DraftChunk` 结构（`unit: "utf16"`, `start`, `end`, `text`, `digest: { algorithm: "sha256", value }`），覆盖 `text / reasoning / tool_preview`；前端允许早到 delta 先缓存再挂接，不丢首包 token |
| **Executor Wire** | `GET /executions/:id` 对 404/410 返回结构化 `{ kind: "not_found" | "expired" }`，**`ExecutorClient` 严格结构化解码绝不当网络异常抛出**；`POST /executions/:id/ack` 仅在本地事务成功后发出；`GET /info` 与 `observe()` 区分 `"stopped"`（显示 `inactive`）与真实不可达 |
| **插件热插拔 UI** | 独立浏览器 ESM 动态 `import()` 加载，宿主提供统一主题组件库与 `--pico-*` CSS 变量；常规界面优先复用框架组件，同时允许图表/Diff/缩略图等自定义渲染；`tool.result` 栏位支持工具自定义卡片内容，未注册自动回退通用 Tool Card |

---

## 3. 历史踩坑逐条防回归对照表（28 项）

本表完整收录 `main` 早期修复记录与 `rewrite-11-03` 五层审计发现的真实问题，**每一条都必须在对应切片的真实接缝测试中过关**：

### A 组：Runtime 调度、上下文、管线与模型（1–11）

| # | 历史踩过的坑 | v2 结构性根治方式 | 真实接缝验收条件 |
| --- | --- | --- | --- |
| 1 | 已结算 `batch` 从不清空，导致非用户 blocker 被绕过、空闲 Pause 不变 paused、空闲 Continue 乱发新模型调用（`11-03`） | 轮次闭合即置 `active_batch_id = NULL`；展示态纯派生 | 跑完工具批次后：非用户 blocker 生效、空闲 Pause 立即变 `paused`、无需求 Continue 保持 `idle` |
| 2 | `runtime / continuation / recovery` 阻塞无解除入口；Goal 调 `pause/continue` 覆盖用户暂停（`11-03`） | `thread_blockers` 按 `owner` 独立登记，各 owner 只管自身阻塞，每种阻塞有明确解除路径 | Goal block 不覆盖 user pause；Goal resume 不清 user pause；异常/中断后可正常恢复 |
| 3 | 插件工具抛普通 `DomainError` 把 Thread 永久锁死为 `unknown`（`11-03`） | 确定性业务错误（参数/状态校验失败）直接结算为 `failed(effectCertainty: "none")`，仅跨进程未观测结果记 `unknown` | `goal_checkpoint` 在无 Goal 时抛错直接返回工具失败给模型，Thread 不卡死 |
| 4 | `rewind()` 提交后自动唤醒模型，打脸确认弹窗文案（`11-03`） | `rewind` 只建新分支并追加 `context_rewound` 控制事实，显式禁止自动 `wake` | UI 确认 Rewind 后保持静止，仅在发新消息或点 Continue 后推进 |
| 5 | Compact 等待期间新到达消息被丢弃（`main 758759d`）或因无关背景改动废弃已付费摘要（`11-03`） | `replaceRange` 仅校验被替换旧前缀的 `unitIds + digest`，原生 **Suffix Rebase** 保留新尾部 | 慢摘要期间连发 2 条 steer 并改 Todo，摘要成功提交且 2 条新消息完整保留在尾部 |
| 6 | `ContextState` 双索引（`visible-node` + `overlay`）导致父分支摘要污染子分支（`11-03`） | 单表 `context_units` 独立分支；未压缩直接复制前缀，已压缩点从 Log 一次性物化 | 压缩后在更早节点 Rewind，子分支追加消息和再压缩绝不串入父分支摘要 |
| 7 | `contextUsage` 恒为 `null`；含图片或 reasoning replay 时自动 compact 静默失效（`11-03`） | Token 预算严格按“兼容最近请求 `input+output` → 当前精确计量 → 估算”降级；快照统一透出 | 带图/带 reasoning 的 Thread 正确显示用量并在超阈值时正常触发自动 compact |
| 8 | Vision 的 `toolResultMedia` 在拼装层被丢弃 + OpenAI 插件硬编码 `supportsImages: false`（`11-03`） | `ProjectionResult` 顶层原生承载 `toolResultMedia`；模型图像能力由 Adapter/配置如实声明 | 通过完整应用跑 `read_image` → 下轮模型请求真实携带图像载荷，历史公开视图只露元数据 |
| 9 | ChatGPT OAuth 主动刷新报 `credential_revision_changed` + 并发刷新重复请求；重启重放因随机 `bootUUID` 报 `adapter_changed`（`11-03`） | 凭据与串行刷新由插件自理，彻底解耦框架全局 revision；稳定语义 `adapterId` 先查已落盘终态 | 临过期并发两次调用只刷新一次且成功；进程重启后可正确重放已终结模型回执 |
| 10 | `openai-responses` 发送扁平键 `"reasoning.effort"`；非 ChatGPT 参数保存后读回 `{}`；有状态会话在 Rewind/Compact 后未重置（`11-03`） | 所有 `ModelAdapter` 实现对称 `encodeParams / decodeParams` 并接收 `{ threadId, branchId, contextRevision, contextRewritten }` 会话锚点 | 各协议参数刷新准确回显；Responses 发合法嵌套 JSON；Rewind/Compact 后 Responses/ACP 自动重置远端会话 |
| 11 | Todo 把 50 条待办直接塞进 System 破坏 Prefix Cache（`main 436ef3f` / `11-03`）；`read_thread_history` 重复膨胀上下文（`main 2cfbebe`） | 稳定前置 + 变化后置，Todo 仅注入静态指引；`read_thread_history` 严格分页与单次投影占位 | 检查 Model Input 确认未自动注入动态 Todo 列表；长历史分页不膨胀后续上下文 |

### B 组：Executor、工具与环境生命周期（12–19）

| # | 历史踩过的坑 | v2 结构性根治方式 | 真实接缝验收条件 |
| --- | --- | --- | --- |
| 12 | `PICO_EXECUTOR_TOKEN` 泄漏进每次 `shell` 环境变量；Managed Host 裸奔无鉴权（`11-03`） | Host/Container/Remote 全模式强制 Bearer 鉴权；Agent 读取 token 后立刻从 `process.env` 删除 | Host 与 Container 执行 `shell("env")` 均不含 token；无 token 访问 Host 返回 401 |
| 13 | 远程工具结果先发 ACK 再落本地历史与 ContextState，崩溃即丢结果（`11-03`） | 严格在 `AcceptToolResult` 本地单事务落盘历史、Context 槽与引用**之后**再发远端 `ack` | 本地提交前注入崩溃，重启后重新 `query` 仍可完整收回结果且不重跑工具 |
| 14 | 并发 `submit` 触发 `sequence_gap` 卡槽；`client.query()` 把 404/410 当异常抛；30s 默认观察超时把长命令打进 `unknown`（`11-03`） | 改用 `(authority, executionId, inputDigest)` 幂等账本；结构化解码 404/410；观察/运行期限覆盖 600s `shell` | 同批并发 4 工具 + 跑 45s 命令全成功；查询不存在/已回收执行返回准确结构态 |
| 15 | Runtime 退出误杀外部在途任务；丢 ACK 盲目重跑副作用；PID 复用误杀无关进程（`main e718281 / 5cc01c6 / 56e76ee`） | Runtime 退出只做 `detach` 不发取消；重启按原 `executionId` 查结局；保留 `shell` `stdin gate` + `/proc` 进程身份校验 | Runtime 退出期间容器长命令继续跑完并可在重启后收回；取消准确杀进程组并保留已有输出 |
| 16 | Agent 无自主空闲退出；`observe()` 从不返回 `stopped` 导致界面显示红字报错（`11-03`） | 全单调时钟统一保活（viewer/plugin 心跳 + 本地 execution 自保活），归零后 Agent 自主退出/停容器；`observe()` 准确报 `stopped` | 无观看和执行后容器自动 stop，前端显示 `inactive` 而非红色错误 |
| 17 | `restart()` 状态转移非法 100% 锁死；Podman 停启换端口失联；容器 `update()` 漏 CLI 参数（`11-03`） | 简明闭合状态机；Podman 启动后重发现端口 + HTTP 就绪探针；对齐更新脚本参数并纳入实测 | 对 Host 与 Container 执行 `stop -> start`、`restart`、`update` 全程顺畅不锁死 |
| 18 | `read_file` >240KB 拒读；`apply_patch` 静默忽略 `diff --git` 且误解析 `` `$` ``；输出日志 $O(N^2)$ 整块重写（`11-03`） | `read_file` 有界读取并回 `truncated: true`；`apply_patch` 支持标准 diff 且函数替换防 `` `$` `` 转义；`output_chunks` 分段追加 | 读取 1MB 文件正常截断；patch 含 `` `$1` ``/`` `$&` `` 的 `git diff` 精确生效；大输出不阻塞心跳与取消 |
| 19 | 独立 Thread 转 Project 后未复用原环境，新建第二个容器 Thread 另起第二个容器挂同一目录（`main b36a24a` / `11-03`） | 环境绑定按真实工作区复用，Thread 转 Project 迁移绑定关系，同工作区容器 Thread 共享同一容器与账本 | 独立容器 Thread 转 Project 后再建新容器 Thread，验证共用同一容器 |

### C 组：插件平台、权限门与外部集成（20–24）

| # | 历史踩过的坑 | v2 结构性根治方式 | 真实接缝验收条件 |
| --- | --- | --- | --- |
| 20 | 4 个插件管线阶段缺失；内置插件硬编码绕过 `PluginHost` 导致停用/重载无效（`11-03`） | 真正落地 5 阶段洋葱管线，全部内置插件（含 Goal/Todo/Rolling/Vision/AutoTitle/MCP/QQ）经 `PluginHost` 注册，零绕路 | 停用任意内置插件后，其工具、管线逻辑、Slash 命令与 UI 栏位立即停止生效 |
| 21 | `Collaboration.owns()` 拿子 ID 和父 ID 对比，把所有 Child Thread 锁死在协作工具之外（`11-03`） | 按发送方真实 `actor.threadId` 与目标 Thread 所属树/Project 作用域校验 | 子 Thread 可正常调用 `send_thread_message` 回复父 Thread 与拉取允许范围历史 |
| 22 | `allow_remember` 同 `operationId` 碰撞静默失效；`permission_reason` 未剥离；Container 误默认 `ask`；Child 不继承权限（`main e45ea44 / c3c6c33` / `11-03`） | 单事务同时写审批与记住规则；框架 `SchemaProjection` 剥离 `permission_reason`；默认策略按执行模式区分；`onThreadCreated` 首次继承 | 点一次“允许并记住”后同工具二次自动放行；执行参数不含 `permission_reason`；Container 默认免审 |
| 23 | MCP `redirect: "error"` 误入 `headers`、stdio 泄露 `process.env`、重连跳过指纹复核、`stop` 不取消在途调用（`11-03`） | MCP 内置插件严格落实清洁 env 白名单、正确 `redirect`、重连复核执行指纹、`stop` 先取消在途调用 | 修改 stdio 脚本后重连必须重新确认；stdio 读不到宿主 env；带 Bearer 重定向被拦截 |
| 24 | QQ 用 `allowAsk` 旁路放行整台 SnowLuma MCP、`routeKey` 缺私/群区分撞车、MCP 未就绪裸跑、租约泄漏（`11-03`） | 显式 Integration Policy（绑定工具白名单与目标会话）；完整 `routeKey`；MCP 未就绪挂插件自身阻塞；释放空闲租约 | QQ 调用越权工具或跨群回复被权限门拒绝；MCP 延迟启动时消息排队待就绪后自动推进 |

### D 组：WebUI、实时同步、插件界面与错误处理（25–28）

| # | 历史踩过的坑 | v2 结构性根治方式 | 真实接缝验收条件 |
| --- | --- | --- | --- |
| 25 | 后端发粗粒度事件 + 旧 `App.tsx` 触发 9-GET 刷新风暴、200ms 补拉与 WS 重订阅风暴（`11-03`） | 废除 `compat.ts` 与单体 `App.tsx`；单通道增量 WS（连接即订阅）+ 3 个独立 State Owner（`owner + generation`） | 发消息与工具流转期间无全量刷新风暴、无重复 `subscribe` 断连、快速切换 Thread 不串态 |
| 26 | 草稿续传 `digest` 格式错配 100% 失败；首包 delta 丢失；TPS 永远 `—`、缺模型名、Compaction/Rewind 卡全死（`11-03`） | 前后端共享 `src/contracts/ws.ts`；早到 delta 先入草稿再挂接；原生透传模型名、TTFT/TPS、`providerRequests`、`expired` 与控制卡片 | 断网恢复平滑续传不误报中断；实时显示模型名与 TPS；过期 Model Input 明确示 `expired`；压缩/回退卡片正常渲染 |
| 27 | 隐藏全屏 `<iframe>` 插件 UI 卡顿、Firefox 丢 Cookie、HTTP 缺 `randomUUID`、2×228KB 冗余 React、插件 `PATCH` 404（`11-03`） | 动态 ESM 加载 + 宿主共享主题组件库（允许图表等自定义内容）；插件路由放行全方法（含 `PATCH`）且支持重载 | 插件面板秒开、切主题 100% 同步无闪白、Memory 编辑（`PATCH`）成功、HTTP 局域网无加密报错 |
| 28 | 未知异常被黑盒隐藏；插件路由 HTTP 200 返回失败；`AUTHORITY_CHANGED` 静默冻结无提示（`11-03`） | `PicoError` 两层模型（`expected` 可读 / `unexpected` 诚实露摘要 + `source` + `errorId` 查日志，生产者自管凭据不外泄）；唯一响应出口禁止 200 报错；权威变更弹明确刷新横幅 | 人为抛未捕获异常时界面清晰露出摘要与 `errorId` 且日志可秒查；恢复重启后弹刷新提示并保住输入框草稿 |

---

## 4. 垂直切片实施顺序与真组装验收门禁

绝不再按“前端一组、后端一组、插件一组”水平并行拆分，严格按 **Slice 1 → Slice 4** 垂直推进，每一片完成后都能启动真实应用验证交互与质感：

### Slice 1：核心对话、上下文管线、模型统计与全新 WebUI 骨架
- **落地内容**：
  - `src/contracts/*` 唯一共享契约与校验器；
  - `runtime.sqlite` 精简领域表、修复后的文件锁、`ConversationStore`、`ContextState`（单表独立分支 + 内置 `compact` + 两路径 `rewind`）；
  - `ThreadLoop`（T1–T5 + 派生展示态 + 5 阶段洋葱管线骨架 + Slash 命令路由）；
  - `ModelService` + 首批内置 Provider/Adapter 插件（`OpenAI-compatible`、`ChatGPT Plan`、`Model Parameters`，含会话锚点、TTFT/TPS、`usage_records`、`providerRequests` 与 `expired` 诊断）；
  - 拆解后的新 WebUI（复用 64 CSS + 主题体系 + 3 个 State Owner + 单通道增量 WS + 三车道流式草稿续传 + `PicoError` 诚实呈现 + 访问认证）。
- **门禁**：Chat 对话、运行中追加消息（steer）、Pause/Interrupt/Continue、Rewind（不自动发模型）、手动/自动 Compact、断线草稿续传、实时 TPS/模型名/过期提示、未知异常 `errorId` 定位全部通过真实端到端测试。

### Slice 2：极简 Executor 4 规则与环境生命周期闭环
- **落地内容**：
  - 统一无知 `ExecutorAgent` + `ledger.sqlite`（幂等账本 + `output_chunks` 分段追加 + 单调时钟自主保活与排空）；
  - 5 个内置工作区工具（复用 `shell` `stdin gate` + `/proc` 进程校验，修复 `read_file` 截断、`apply_patch` 标准 diff 与 `` `$` `` 转义、全工具响应取消）；
  - Host / Podman Container / Remote 薄适配器（全模式鉴权 + 剥离 `PICO_EXECUTOR_TOKEN`、Podman 端口重发现与就绪探针、可用 `restart`/`update`、`observe()` 报 `stopped`、独立 Thread 转 Project 复用原环境）+ 安全工作区文件下载；
  - 严格 `AcceptToolResult` 先落盘本地历史/Context 再发远端 ACK。
- **门禁**：同批并发工具、>30s 与 >300s 长命令、`shell("env")` 零 token、`read_file` 1MB 截断、`apply_patch` 含 `` `$` `` 的 `git diff`、Runtime 退出外部任务存续与重启收回、空闲自主停容器显示 `inactive`、真实 `restart()` 与转 Project 容器复用全部通过。

### Slice 3：插件平台、非旁路权限门、动态 ESM 主题 UI 与核心工作流插件
- **落地内容**：
  - 完整 `PluginHost`（独立 `.mjs` 热加载、启停/重载、5 阶段洋葱管线、作用域 `plugin_state` / `plugin_facts`、`logger` 并入契约、`onThreadCreated` / `onThreadArchived`）；
  - 动态 ESM 插件 UI 宿主与共享主题组件库（支持复用组件 + 图表/Diff 等自定义内容，覆盖 `thread.toolbar`、`tool.result`、`composer.action/status`、`settings.page`、`provider.editor`）；
  - 非旁路权限门（`SchemaProjection` + `permission_reason` 剥离）与 `Permissions` 插件（含 `allow_remember` 单事务、Child 首次继承、Auto-Review）；
  - 全部内置工作流与体验插件收编：`Collaboration`、`Vision`、`Project Memory`、`Global Memory`、`Rolling Context`、`Goal`、`Todo`、`Usage`（含多维报表与自定义趋势图）、`Auto Title`、`Deepsea Theme`、`Workspace / Help`。
- **门禁**：Vision 端到端附图、子 Thread 协作回复父 Thread、Memory `PATCH` 编辑、权限记住规则与实时审批、Rolling 按管线顺序自然前置在内置 `compact` 之前、停用任意内置插件立即全面失效、切换 Light/Dark/Deepsea 主题所有插件面板无闪烁统一生效。

### Slice 4：MCP / QQ 外部集成与运维部署收尾
- **落地内容**：
  - `MCP` 内置插件（通过 `toolSources` 接入，落实清洁 env、正确 `redirect`、重连复核指纹、`stop` 先取消在途调用）；
  - `QQ Adapter` 内置插件（显式集成授权策略取代 `allowAsk` 旁路、完整 `routeKey`、MCP 未就绪插件阻塞与自动恢复、空闲租约释放）；
  - 离线备份恢复（含全部 SQLite 库与 WAL checkpoint、隔离恢复可明确解封）与原子部署脚本（持久 `draining`、静态资源缺失不回退 `index.html`）。
- **门禁**：真实 stdio/HTTP MCP 安全与生命周期测试、QQ 入站与受限策略回复闭环、离线备份恢复闭环、全量跨层接缝回归测试全绿。
