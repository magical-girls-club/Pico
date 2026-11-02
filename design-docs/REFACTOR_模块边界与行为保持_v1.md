# 模块边界与行为保持重构 v1

状态：2026-11-02，按用户授权先设计、后由 Luna 实现，再独立审查和整体验证。本文约束本轮，不扩大旧设计文档尚未完成的目标。

## 1. 目标与范围

解决 Runtime 与 WebUI 的职责集中、公共工具契约位置、插件宿主对模型目录具体实现的依赖、传输边界校验、插件激活失败语义以及上下文处理对 Rolling Context 私有格式的认识。MCP 的配置、传输、执行位置、权限和恢复路径全部维持现状；只允许因共享工具类型迁移调整 import，不改变其算法。

沿用《IMPLEMENTATION_GUARDRAILS_设计哲学与实现锚点》《REFACTOR_执行与事实边界》《CONTEXT_PIPELINE_状态队列与结构化压缩设计》的既有语义与当前实现边界。不能把目标设计中尚未完成的持久队列等能力顺带加入本轮。

## 2. 必须保持的不变量

1. Thread 至多一条主 loop，Child 仍是普通 Thread；Pause 不取消已有执行，Interrupt 单独取消；Tool Batch 并发启动、整批等待。
2. Message/Execution 身份与去重、Provider 选择冻结、主/辅助模型调用归属及错误脱敏不变。新增内部模块不得产生另一套 loop、重试或执行提交实现。
3. Canonical 只追加；事实/物化视图仍在原事务提交，通知在提交后发出。诊断仍 best-effort。保留现有 SQL、迁移顺序、状态键、ID/hash、投影顺序、摘要策略及错误文案。
4. 保留工作树原有 runtime.ts 自动压缩失败 stackFrames/console.error 修改。基线完整源码保存于 /tmp/pico-architecture-before-rier3ndg；该路径仅为本次验证位置，不是产品依赖。
5. 不编辑 CSS、主题、资源、JSX 标签/顺序/class/可访问性名称/产品文案；不增加 UI wrapper。前端抽取只移动状态、网络和协调逻辑；展示的 DOM 树保持。
6. HTTP 路由、成功 DTO、WebSocket 已有事件 type/字段、Canonical/SQLite 格式不做破坏性变更；不添加依赖。新解析器接受现有合法值和可选字段，保留未知扩展字段，不改写 payload。无效数据不进入 UI，未知事件继续忽略。
7. 普通 activate() 不是全库事务。已提交 State/Secret/Cache/Canonical 写入在激活失败后保留；内存注册清理和 deactivate 顺序照旧。插件自行对业务多步写入使用 state.transaction；不跨 await 持有 SQLite 事务、不删除既有事实。该行为写入插件契约并用失败/重试测试锁定。
8. 不提交、不部署、不重启生产、不读取生产凭据或写生产 DB。验证使用内存或 /tmp 数据，不能调用外部付费 Provider。构建发布产物不等于运行验收。

## 3. 目标模块与接口

### 3.1 工具与插件宿主

- `contracts/tools.ts`：仅放 ToolSource、McpToolTarget、ToolInvocationContext（executionId/signal）与 RuntimeToolContext；后者直接声明 thread/workspacePath，不继承 Executor 环境能力。
- `executor/tool-context.ts`：ExecutorToolContext 的 workspacePath/workingDirectory/filesystemMode 与通用 invocation 身份；不包含 Thread。
- `runtime/tool-catalog.ts`（或中立目录）：当前 ToolCatalog 的纯 registry 实现与 RegisteredTool 联合，保留 register/replace/get/list/listBySource/removeOwner 的行为、顺序、错误。执行端使用相同纯 registry 不会启动 Runtime。旧入口若为仓库测试/插件所需可用薄 re-export 保持源兼容，但生产 import 使用正确归属。
- PluginHost 通过 `PluginModelCatalog` 的窄结构接口访问实际使用的目录能力，不 import Runtime ModelCatalog 值。Runtime 组装并注入实现；独立宿主缺省实现通过中立模块提供，不能损坏现有 PluginHost 构造方式/测试。
- 增加依赖检查：contracts 不引用 executor/runtime/web 实现；工具上下文无继承倒置；PluginHost 无 runtime 实现值导入。类型引用与运行时依赖分开判断。

### 3.2 前端传输与 Thread 会话

- `contracts/runtime-events.ts`：收敛核心 Runtime 事件判别联合，允许已有插件命名空间事件扩展。核心事件发送处接受明确类型；禁止用任意 index signature 隐藏核心字段错配。
- `contracts/runtime-validation.ts`：轻量类型守卫/解析器覆盖 Thread、Execution、CanonicalRecord、完整/initial Snapshot 和核心事件；验证关键标识、枚举、数组和分支必需字段，不裁剪/重建合法对象。JSON null/数组/未知事件安全拒绝或忽略。可选诊断/插件扩展保持兼容。
- `web/api.ts`：移动 HttpError/api 请求、401 事件与超时逻辑，支持边界 decoder；优先将 Snapshot、Thread、Execution 相关调用接入 decoder。保持原有失败文案与请求参数。
- `web/use-thread-session.ts` 及必要的纯状态辅助：拥有 Thread snapshot 加载/重试/版本/initial-event replay/历史增量处理的生命周期。App 保留展示和用户交互；通过少量领域方法接受 record/execution/thread/modelSelection 更新，而不是复制算法或传入几十个 setter。
- Thread 列表缓存统一更新规则；保留已有排序、activity 元数据、归档/独立 Thread、跨 Project 迁移以及迟到响应 guard。可以保留对现有代码友好的状态 setter 适配，但只有一个负责业务更新的实现。UI 选择和草稿/滚动只在原有边界改变。
- 核心事件契约接入 Runtime/McpManager 发布层由协调者在 Runtime 抽取完成后整合，避免两个代理同时编辑 runtime.ts。插件事件保留既有开放扩展面；MCP 本身不改实现。

### 3.3 Runtime 与存储内部边界

- 以既有事务和生命周期为拆分单位，不按任意行数切片，不使用 `this as unknown as PicoRuntime`、公开所有私有字段或整对象转发规避接口。
- 提取上下文投影/压缩协调：复用 ThreadContextState，保持读取/冻结/模型调用/返回校验/事务提交的顺序；Runtime 通过窄 port 提供 Store、模型选择、投影准备、辅助模型调用及事件发布。状态（revision/cache/in-flight）只能有一个 owner。纯格式化/provenance/token helper 归上下文模块。
- 提取工作区变更协调：集中管理 thread/project/path 锁、idle 检查、附件计划/回滚/最终清理与本地迁移。Runtime 通过 port 提供 loop/in-flight/interrupt 事实与解锁后的 continuation；原文件操作顺序、409 条件、回滚失败提示和容器处理不变。公开 API 仍由 Runtime 代理。
- Store 的 schema/migration 或只读查询可提取内部模块，沿用同一 DatabaseSync/transaction，不能拆散 commitModelStep 等跨事实原子边界。优先提取自包含迁移，保留顺序与历史兼容。

### 3.4 通用投影证据与旧 Rolling 格式

- 核心不再凭 `pico.rolling-context` 字面量判断投影是否可同步，也不直接选择该插件的模型调用记录。
- projection 中间件可通过通用、仅内存的 transition evidence 显式声明其本轮追加且不改变对话内容的记录身份。Runtime 校验 ID/范围/owner，仅放行这些记录；缺失、混有消息或其它变更时保持现有保守拒绝，不能把所有 plugin record 视为无害。
- token 证据按 provenance 的 sourcePluginId/summaryCallId 等通用身份解析；完整 call/来源 hash/model selection 校验不放宽。旧 `rolling_segment`、rc-* ID 与摘要目的解析收敛到一个明确的兼容 adapter；不删除旧事实、不变更现有合法投影的 turns/计量结果。新接口服务通用来源，不能只把 hardcode 移进另一个核心 helper 就宣称解耦。
- 若需附加新的内存字段，不能进入普通历史或改变 provider request；已有持久快照可从旧格式安全读取。兼容 adapter 只负责证据转换，不拥有 loop、模型调用或插件私有状态。

## 4. 实施顺序与代理分工

1. S1：Luna 实现工具契约、registry 归属、PluginHost 目录依赖与激活语义说明/测试。协调者检查后进入下一阶段。
2. S2：两个 Luna 分别实现前端传输/会话与 Runtime/上下文/工作区/Store 抽取。文件所有权分离；前端代理不编辑 runtime.ts，Runtime 代理不编辑 web。若内部耦合过大，先交协调者决定最小必要接口，不擅自改变语义。
3. S3：协调者整合共享事件契约；新的 Luna 独立审查所有 diff 与语义/依赖边界，修复后重新验证。测试统一单 worker，避免多代理同时运行完整回归。
4. S4：完整回归、类型、构建、lint（区分基线失败）、样式/JSX 一致性及隔离 Runtime smoke。根据实际证据更新本文验收记录。

本轮采用上述流程；旧重构文档中的历史 S1-S6 代理执行次序仅记录旧项目，不限制这里已定义的互不重叠实现任务。

## 5. 验收矩阵

| 编号 | 验收 |
|---|---|
| B1 | 原有 CSS/主题/public/index.html 字节不变；JSX 标签、顺序、属性和文案 AST 不变；现有 SSR/主题/UI 测试通过 |
| B2 | 原有 runtime.ts stackFrames 修改保留；MCP 除 import 外无算法 diff；无 schema/路由/公共协议破坏性变更 |
| B3 | tool catalog 行为/顺序、Executor 无 Thread、独立插件宿主可加载 Provider、动态入口隔离与依赖约束通过 |
| B4 | activate 失败的内存贡献清理、持久化残留、幂等重试、Thread initializer 原子回滚分别有验证 |
| B5 | 核心事件非法字段被拒；JSON null/数组/未知/扩展安全处理；真实 Runtime 事件与 Snapshot 均通过相同 decoder |
| B6 | 快照乱序/initial replay/切 Thread/归档/独立 Thread/跨 Project/重连草稿/增量排序保留；UI 仍从事实恢复 |
| B7 | Runtime/Store/Provider/权限/工具并发、Pause/Interrupt、消息重试、恢复、工作区迁移与回滚测试通过 |
| B8 | compact/rewind/context replacement/Rolling/计量完整回归；不同插件来源可使用通用证据；伪造或过期证据安全拒绝；旧格式结果一致 |
| B9 | 全量单 worker 测试、typecheck、build、相关 lint、diff check；隔离 Runtime 模型/Tool/Child/重启恢复 smoke；没有生产或外部模型副作用 |

浏览器工具当前报告本地浏览器在 Work settings 中关闭，因此截图级视觉对比无法执行；不能把源码/SSR 等价称作浏览器像素验收。通过不改 DOM/CSS 与渲染测试约束样式保持，并如实记录该验证边界。

## 6. 验收记录

- 设计前基线：仅 runtime.ts 的 11 行用户修改；初始 typecheck 与 34 项聚焦测试通过。完整回归运行记录保存在隔离基线目录。
