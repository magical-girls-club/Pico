# Pico 重写分层架构与行为契约设计

> 2026-11-03 实施范围更新：用户已要求停止旧 Runtime，并归档现有数据。新实现采用全新数据格式，不提供旧数据库迁移或旧数据读取兼容；文中旧数据迁移/旧 Agent 兼容发布的要求不再属于本轮验收。新格式自身的重启恢复、版本契约、可靠结果交接与资源边界仍然必须实现。目录现已统一：活跃设计、契约、运维和验收文档位于 `docs/`；旧受管源码和旧构建工件在 `data/archive/legacy-20261103T040538Z/`。新版状态根默认是 `data/runtime/`，不读取或兼容归档中的旧数据库。

状态：待审阅的设计草案。初稿：2026-11-02；规则组合修订：2026-11-03。旧实现行为基线：7ec6308f48c8c17bf3a2cd59cb50848734da9457。

重写保留 Pico 的现有产品能力和 WebUI 视觉，以明确的状态所有权、事务边界和协议取代集中式协调与历史反复解释。模型输入由持久维护的当前上下文生成；Thread 历史继续长期保存。Runtime 和通用 Executor 的受控行为具有可靠、可关联的记录，同时让连接、进程、容器运行状态、诊断和缓存按明确预算释放。

这里的“保留”指需要重新实现并验收的行为契约；“改变”指本次重写的目标行为；“建议”指尚待用户审阅的具体选择。旧设计中的阶段限制、旧实现的偶然行为和历史测试结果不自动成为新版本要求。

## 审阅顺序

各部分可独立或合并审阅。先评估共同规则及其组合，再核对类型策略、参数与行为案例；未确认的产品取舍不能视为实现授权。本次修订按用户要求采用少量规则组合行为的组织原则，不代表全部具体协议及默认数值已获批准。

| 部分 | 审阅范围 | 主要决策 | 状态 |
| --- | --- | --- | --- |
| 1 | 范围和语义基线 | 保留项与有意改变项 | 待审阅 |
| 2 | 分层组织和模块契约 | 单一所有者及依赖方向 | 待审阅 |
| 3 | 持久数据和事务 | 当前状态、历史、回执、日志的关系 | 待审阅 |
| 4 | Runtime 和 Thread | 调度、安全边界、暂停、中断、恢复 | 待审阅 |
| 5 | 当前上下文状态 | 主状态、增量维护、压缩、分支和来源 | 待审阅 |
| 6 | 模型连接和调用 | 选择冻结、统一传输、辅助调用 | 待审阅 |
| 7 | 通用 Executor 协议 | 连接、身份、回执、输出和去重回收 | 待审阅 |
| 8 | 生命周期和工作区 | 心跳、空闲释放、更新、容器和目录保护 | 待审阅 |
| 9 | 行为记录和排错 | 可靠审计、输出、故障和敏感字段 | 待审阅 |
| 10 | 资源预算和清理 | 保留期、容量、水位、清理屏障 | 待审阅 |
| 11 | 插件和功能契约 | 全部内置能力、输入、状态和扩展边界 | 待审阅 |
| 12 | WebUI 和服务接口 | 视觉保持、组件行为、快照、事件和草稿 | 待审阅 |
| 13 | 迁移和实施验收 | 迁移、发布、故障注入及长期资源测试 | 待审阅 |
| 附录 | 证据与检查目录 | 当前源码、历史修复、接口覆盖 | 随各部分审阅 |

## 1 范围和语义基线

### 1.1 本次固定约束

1. WebUI 的样式与布局保持当前基线。保留 CSS、级联顺序、主题角色、资源、DOM 结构、控件位置、响应式断点和可访问性语义。状态和网络代码可重写；不能顺便重设计页面。
2. Host、Container 和 Remote Host 使用同一独立 Executor Agent、工具契约和执行协议。启动位置、进程管理和连接地址由部署适配器处理，不分别维护工具执行内核。
3. 明确连接、Agent 进程、容器、工具执行和活动租约的独立生命周期。关闭连接不等于中断任务，停止容器不等于删除文件。
4. Runtime 及 Executor 的命令接纳、状态转换、调度决策、外部请求、输出接纳和清理均可关联排错。已经向调用方确认接纳的行为不能只有易失日志。
5. 诊断、连接、缓冲、临时文件和闲置运行资源有容量或时间上限。Thread 历史、工作目录、有效业务状态及其必要引用不走自动日志清理。
6. 上下文以持久维护的当前内部状态为主，正常请求不再扫描全量唯一历史重新推导当前上下文。
7. 依据可见行为和历史修复明确验收，不以文件拆分、类型通过或测试数量代替行为等价。

### 1.2 保留的核心语义

| 语义 | 契约和理由 |
| --- | --- |
| Thread 是长期工作单元 | 可独立或属于 Project，可反复运行和空闲，不增加 Task、Intent 或每次请求的 Run 作为另一条调度真相。 |
| 每 Thread 一条主循环 | 并行来自多个 Thread 和同批工具；禁止两个异步回调各自推进下一模型步骤。 |
| Thread 固定 Executor 绑定 | 更换环境新建 Thread；工作区附加、连接重建和 Agent 升级各有显式协议。 |
| Message 是统一输入 | 用户、父子 Thread 和集成入口都投递消息；运行时在下一安全边界消费，暂停时只保存。 |
| Child 是普通 Thread | 创建非阻塞；父子用普通消息双向协作；无隐藏 join 或 SubagentResult 执行器。 |
| Tool Batch 并发且整批等待 | 一次模型输出中的调用形成固定集合，逐个记录结果，全部终结后再调用模型。 |
| Pause 和 Interrupt 分离 | Pause 阻止下一安全边界后的推进；Interrupt 请求取消当前执行，不能声称回滚副作用。 |
| 网络状态和执行结局分离 | 断连不证明失败；结果未知不能转成可以安全重做。 |
| 完整模型输出才提交 | 草稿可显示、可记录，但失败的部分文字不成为普通 Assistant。 |
| 历史只追加 | 已有对话事实不被 compact、rewind、日志清理或归档改写。 |
| 作用域分立 | Goal、Todo、Project Memory、Global Memory、权限、模型选择各有自己的 owner 和 revision。 |
| 选择显式且冻结 | 模型、实例、适配器和参数共同确定一次调用；不能静默换目标或降级。 |

### 1.3 与旧实现明确不同的机制

| 当前机制或缺口 | 重写目标 | 变化分类 |
| --- | --- | --- |
| 从 Canonical 全量重建投影，内存 ContextState 再同步 | 持久 ContextState 直接拥有当前输入结构；历史按需回查 | 用户明确要求 |
| execution_log 尽力写入，部分行为只有 console | 强制接纳记录和状态审计，另保留可选低层诊断 | 用户明确要求 |
| 每次插件状态保存完整 map 到永久 workflow facts | 行级当前状态和局部变更；可清理审计不复制全部状态 | 资源目标下的设计建议 |
| Executor ledger 永久保存完整输入输出 | 结果交接后回收载荷，保留不可逆的旧请求拒绝依据 | 协议变更建议 |
| GET execution 可恢复调度 pending | GET 只观察；恢复由显式 resume 操作触发 | 行为修正建议 |
| Host shutdown 中断，Container 和 Remote 主要停止轮询 | 默认 Runtime 退出不隐式取消外部执行；部署平台需支持任务存续 | 行为修正建议 |
| QQ 在中间件直接 invoke，绕过权限 | 所有受控分发经过不可跳过的授权门；QQ 使用显式集成策略 | 行为修正建议 |
| projection 读取可能顺便发摘要、写状态 | 读取纯化；摘要计划在明确的安全边界调度 | 职责修正建议 |
| 多处临时布尔状态拼合恢复 | 各状态只有一个 owner；状态版本和接纳回执控制恢复 | 职责修正建议 |
| 任意工具参数主要由 handler 局部检查 | 统一执行前校验，handler 继续验证业务约束 | 输入契约修正建议 |
| 消息 seq 同时承担到达与投影推导 | 历史保留到达顺序，当前态显式保存完整轮次和 inbox 消费顺序 | 状态机制变更 |
| 不是所有 API 创建动作都幂等 | 有副作用应用命令统一接纳回执，重试不重复执行 | 接纳契约增强 |
| Goal block/complete 只靠描述要求独占工具调用 | 提交前按通用 call-set 约束验证 | 行为收紧建议 |
| 旧详情长久可读 | 有限诊断过期明确显示 expired，语义结果和必要证据继续保留 | 保留政策变更 |
| 审计写失败仍可继续新工作 | 可靠接纳失败不开始新副作用，积压到水位背压 | 可靠性要求 |
| 插件 resume 可能清除其它来源暂停 | 插件只解除自己拥有的暂停；用户 Continue 单独处理 | 控制所有权修正 |

旧文档中“不必持久维护投影”“诊断 best effort”等限制由本设计对应部分替代。旧文档允许改变 UI 的实现自由度由本次视觉保持要求收窄。问题修复不自动保留偶然缺陷；有意改变必须出现在本表和相应验收中。

### 1.4 目标不包含的扩展

不新增 IDE、插件市场、中心账号、P2P 同步、自动多主接管、跨 Executor 的单 Thread 动态调度或通用后台进程平台。多台 Runtime 可使用同一 Executor，但同一 Runtime 数据库只允许一个写入所有者。真正的多写入者部署另行设计，不能靠 SQLite 锁假装完成主循环选主。

本设计不重写用户工作目录，不把停止容器当成清空容器，也不把可信 Node 插件变成操作系统强沙箱。框架可完整审计其服务和分发路径；原生插件必须通过这些服务产生受控副作用，不能承诺记录任意第三方代码绕过 API 的系统行为。

本部分审阅点：确认上述固定约束、保留语义、有意改变项及不扩展范围；特别确认“界面保持”覆盖视觉与操作位置，而内部存储和协议允许一次性迁移。

### 1.5 共同规则及组合方式

全篇按六条共同规则组织。模块只补充其领域事实和类型策略；边界表是这些规则的推导与验收案例，不是另一套调度逻辑。新增行为先说明使用哪些规则，只有现有规则无法表达时才增加核心概念。

| 规则 | 必须保持的语义 | 主要组合点 |
| --- | --- | --- |
| G1 单一所有者与派生视图 | 每项事实只有一个 writer；查询和 projection 从已提交状态生成视图，不顺带修改业务状态、执行工具或调用模型。读取审计不改变这一点 | 当前态、插件读取、Web 状态、UI 展示枚举 |
| G2 固定动作与可靠回执 | 有副作用动作以固定身份、目标和输入持久接纳；重复请求复用回执，异意图冲突；观察失败不证明执行失败，结果保存后才交接确认 | 消息、模型/工具、审批、更新、迁移与恢复 |
| G3 冻结输入与适用性提交 | 异步计算使用不可变输入，在事务外运行；提交只验证该结果所属操作和所修改范围的必要条件，不要求所有无关状态停在旧版本 | 模型响应、摘要、插件后台工作、Web 迟到结果 |
| G4 租约维持运行，引用保护存储 | 运行资源由有效活动租约保持；数据由业务/恢复引用保护。租约到期按类型释放运行资源，不解除数据引用或撤销授权 | 浏览、插件、工具保活，容器停止，结果/素材/发布资源回收 |
| G5 容量约束接纳，控制可以收尾 | 缓冲、队列、日志有 owner/global 预算；触限限制新工作，结算、取消、ACK、释放和清理使用预留控制能力 | 并发、磁盘、输出、Outbox、慢客户端 |
| G6 派生内容可重新取得 | 展示、缓存及投影缺失时从其生产者的状态/游标恢复，不能伪造业务事实或重做原副作用 | 快照与事件、模型草稿、日志过期、输入预览 |

本文的四个层次各有位置：共同规则在本节；类型策略在对应模块；可调默认值集中在附录 D；行为库存与故障案例保留在第 11–13 部分及附录 B。旧代码中的数值仍作为行为基线注明，不因参数相同就成为新的跨模块规则。

## 2 分层组织和模块契约

### 2.1 运行拓扑

```mermaid
flowchart TD
  UI[现有 WebUI 展示层] --> API[HTTP 和 WebSocket 边界]
  API --> Commands[应用命令和查询]
  Integrations[QQ 等集成] --> Commands
  Commands --> Thread[Thread 协调器]
  Thread --> Context[上下文状态服务]
  Thread --> Model[模型调用服务]
  Thread --> Dispatch[工具分发和授权门]
  Plugins[插件宿主] --> Context
  Plugins --> Commands
  Dispatch --> Local[Runtime 工具]
  Dispatch --> Mcp[MCP 连接服务]
  Dispatch --> Link[Executor 连接服务]
  Link --> Agent[统一 Executor Agent]
  Environment[本地环境生命周期管理] --> Agent
  Commands --> Persistence[状态和历史存储]
  Thread --> Persistence
  Context --> Persistence
  Persistence --> Outbox[可靠事件 Outbox]
  Outbox --> Audit[有限保留审计库]
```

Runtime 是这些组件的组装者。它不直接实现 Podman 命令、OAuth 刷新、HTTP 流解析、React 状态或日志轮转。每个模块按独立状态、事务或生命周期拆分，避免为每个函数制造 service 和 factory。

### 2.2 模块所有权

| 模块 | 拥有的状态 | 输入和输出 | 不负责 |
| --- | --- | --- | --- |
| 应用命令服务 | commandId、请求摘要、执行回执、revision 前置条件 | 用户及集成命令转为已提交状态或明确拒绝 | Agent 语义推断、工具实际执行 |
| Thread 协调器 | loopEpoch、活动步骤、owner 阻塞、Interrupt 水位、模型和批次引用、待消费消息 | 消息、控制命令、执行结局转为下一合法动作 | 从历史猜当前状态、管理容器细节 |
| 上下文状态服务 | 当前 root、branch、revision、结构化单元、替换和来源 | append、close batch、replace range、fork、snapshot | Provider 请求、主动写记忆、启动工具 |
| 模型目录与选择 | Provider 实例、模型目录缓存、适配器注册、选择 revision | 目录查询、完整选择校验、冻结调用目标 | Thread 调度、发送推理请求 |
| 模型调用服务 | 逻辑 invocation、物理 attempt、取消和安全诊断 | 固定输入转完整响应或失败 | 普通 Assistant 提交、执行返回工具 |
| 工具目录 | 定义、schema 版本、owner、source、target | 生成可见工具面、解析持久目标 | 授权、运行 handler |
| 工具分发器 | execution、授权绑定、submission certainty、结果交接 | 固定调用转真实 Runtime/MCP/Executor 执行 | 替模型判断是否重做未知副作用 |
| Executor 连接服务 | endpoint 配置引用、session、能力、重连和池 | 建连、探测、提交、查询、输出、取消 | Podman start/stop、Thread Goal |
| 本地环境管理器 | 环境句柄、运行状态、管理操作锁、恢复 journal | ensureRunning、drain、stop、update、attach | 模型上下文、HTTP UI 状态 |
| Executor Agent | 接收账本、工具进程、输出流、租约和接单屏障 | 通用执行及控制协议 | Project、Thread、Goal、Memory |
| 插件宿主 | 注册、声明能力、插件实例生命周期 | tools、pipeline、commands、UI、state、context、audit | 直接公开整个 Runtime 或数据库 |
| 存储单元 | 当前业务状态、历史、回执及事务 Outbox | 原子提交、快照、有限分页 | 网络等待、插件异步调用 |
| 审计和资源服务 | journal 分段、保留政策、容量水位、GC 游标 | 可靠排错查询、受控清理和背压 | 删除工作数据、替代业务当前态 |
| Web 展示边界 | 第 12.3 节会话、列表和模型草稿各自的展示状态 | Runtime DTO 转稳定展示状态；此行只描述逻辑边界，不另设第四个 writer | 成为业务状态唯一持有者 |

### 2.3 依赖和公共端口

contracts 层仅依赖领域值和 DTO，不导入 Runtime、Executor 或 Web 实现。平台实现向内提供端口；Thread 协调器通过窄接口调用。PluginHost 依赖模型目录能力接口，不能依赖目录的具体类。

关键端口包括 CommandPort、ThreadRepository、ContextRepository、ModelDirectory、ModelInvoker、ToolDispatcher、ExecutorClient、EnvironmentLifecycle、AuditSink、ResourceBudget 和 SecretStore。名称用于说明职责，不要求每个名称都落成一个空类。

改变状态的端口按 G2 接收 operationId、actor 和固定输入；并发编辑另带所修改实体的 expectedRevision，跨网络尝试另有 attemptId。不能给所有端口机械附加一个全局版本前置条件。线程、执行和协议身份用各自类型，不靠拼接字符串再反向猜含义。Executor 的工具上下文只含 execution、workspace、工作目录、环境模式和 signal，不含 Thread 对象。

### 2.4 可替换与不可绕过的边界

五个语义阶段继续是 step、projection、model、toolBatch、toolInvocation。插件可包装和短路尚未提交的业务处理，但不能跳过底层事务、接纳审计、固定调用身份、运行时参数校验和最终授权门。

projection 改为对不可变 ContextReadView 的纯转换；需要持久更改的插件提交 ContextMutationProposal，经当前状态服务校验。工具批次调度可调整启动时机和并发上限，不能删掉已提交成员或改其参数。审计由模块边界自动执行，不依赖某个 logging 插件是否排在链首。

本部分审阅点：确认模块所有者、平台边界和不可绕过的核心服务。与旧插件任意 invoke 短路相比，受控副作用路径将增加强制门。

### 2.5 模块交换与共享数据

字段、公开端口、生产者/消费者、错误和演进规则集中于配套[模块交换与共享数据契约](PICO_CONTRACTS_模块交换与共享数据契约_v1.md)。本文定义业务语义，配套契约定义跨边界承载；变更公共保证时两者同步修订，私有实现变化不扩大全局类型。

共享层只包含身份、来源/版本证据、引用和交换应答等最小词汇，不共享整份 Thread、Execution、数据库行或 SDK 对象。ContextReadView、ModelPrompt、ToolOutcome、Executor wire 和 Web DTO 分别由各模块拥有，通过显式 adapter 连接。命令的 committed/accepted/rejected 与网络未确认分开；计数器按确定单位和作用域编码，不能混用事件 cursor、业务 revision 与草稿 offset。

恢复后的写请求和游标绑定其持久状态实例身份，不能只凭相同 revision/seq 数字接纳旧实例请求。协议/公开 schema 版本独立于代码版本和私有存储 schemaVersion，新增工具/插件字段不自动扩大 Core 共享类型。配套契约包含逐模块变更影响矩阵与实施验收要求。

## 3 持久数据和事务

### 3.1 四种数据寿命

| 数据 | 权威来源 | 寿命和清理 |
| --- | --- | --- |
| 用户业务历史 | ConversationStore 的原消息、完整 Assistant、结构化工具结果、用户可见控制事实 | 长期保存，不按日志 TTL 删除；归档和隐藏不删数据 |
| 业务当前状态 | StateStore 的 Thread、ContextState、插件行、审批、连接配置和设置 | 持久保存，事务更新；内存可卸载，不能靠诊断重建 |
| 执行和接纳回执 | 本地 operation receipts 与 Executor admission ledger | 未终结、未交接或被业务引用时保护；明细回收必须保留不可逆拒绝旧请求的依据，见第 7.6 节 |
| 审计和诊断 | 有限 journal、模型输入详情、原始输出分段、trace、临时草稿 | 按时间、容量和活动引用清理；清理后业务和恢复仍正确 |

工作目录、独立容器工作卷、用户安装的持久工具链、凭据、未完成审批和有效上下文均不是缓存。已被 Thread 历史引用的多模态素材和语义工具结果属于业务数据；原始连续 stdout 等排错流属于有预算的诊断，二者不能共用无差别清理。

### 3.2 建议存储组织

继续使用本地 SQLite 保存核心业务，配合内容寻址 blob 存储和单独审计分区。物理文件数量可在实现阶段调整，逻辑事务边界不变。

StateStore 保存 entity 当前行、ContextState roots 和 units、待处理消息、executions、batch members、operation receipts、provider selections、插件作用域行、资源引用及 audit outbox。ConversationStore 可在同一 SQLite 内，以保留原 recordId 和 seq。SecretStore 逻辑隔离，权限受限，不经通用 JSON 状态和历史接口导出。

模型输入详情和 attempt 内容不再永久重复写到普通历史。永久调用摘要只保存身份、输入版本、用量、终态和结果引用；完整实际请求快照按诊断保留期保存。当前上下文必须保留自身使用的正文或可靠引用，不能引用即将过期的请求快照作为唯一输入。

插件状态按 pluginId、scopeType、scopeId、key 和 revision 存行。一次 Todo 更新只写该 Thread 的行，不复制所有 Thread 的 map；审计只写局部变更和前后 revision。旧完整 workflow facts 仅在迁移器中读取，不继续作为永久全状态复制层。

### 3.3 事务单元

| 命令或结局 | 同一事务必须提交的内容 |
| --- | --- |
| 接收消息 | 去重回执、Conversation message、Thread inbox/当前状态引用、事件 Outbox |
| 创建 Thread | Thread、binding、初始模型选择、工具默认、插件初始化行、创建回执 |
| 完整模型响应 | Assistant、模型终态、固定 batch members 和工具路由、ContextState 的开放轮次、事件 Outbox |
| 工具终态转交 | receipt 状态、语义结果、对应历史记录、ContextState 结果槽、批次进度、结果接收确认所需 digest |
| Goal 或 Todo 编辑 | 相应 scope 行和 revision、必要业务事实、审计 Outbox |
| compact 或 rewind | branch/root、context revision、替换来源、可见控制事实、事件 Outbox |
| 审批决定 | 与调用 digest 绑定的决定、可选持久规则、审批状态和审计 |
| 清理申请 | 候选清单、保护引用检查、清理运行身份和审计 Outbox |

事务中不能 await 模型、网络、Podman 或任意插件异步代码。外部操作先写 durable intent，再异步执行，最后按身份和 revision 提交结局。数据库提交后才向 UI 发布事件；发布失败不反转事实。

### 3.4 可靠 Outbox

改变业务状态时，在同一事务写最小审计事件到 Outbox。后台 exporter 按 eventId 幂等写入审计分段；需要通知 UI 的事件另按同 eventId 幂等写入有界 NotificationJournal。只有事件声明的全部消费目标均确认落盘，才删除 Outbox 副本。审计库短暂不可用不会造成“状态成功而没有任何记录”；长时间不可用触发容量水位并停止接纳新的副作用工作。

读取请求和协议探测也记录开始与结局，但不生成永久 Thread 历史。高频记录可以批量落盘，不能在确认可靠接纳前只保存在内存。受控行为在日志期内可完整关联；超期保留的是必要业务回执，不承诺永久保留全部排错细节。

Outbox 是一个事务机制，事件带明确的 audit/notification 消费目标。高频探测审计不广播给 UI；业务变化的同 eventId 可同时被审计 exporter 和通知转存器消费。各消费者有独立游标/确认，不能因其中一方失败把另一方重复当新业务执行。NotificationJournal 是有限重放副本，不是第二套业务状态；客户端是否在线不阻碍 Outbox 回收，超出通知窗口的客户端改走快照重同步。

通知序号在业务事务写 notification 目标时由持久计数器分配，纯 audit 事件不占通知序号。快照在同一读取边界取得业务数据和已提交通知水位，不能用异步转存器的尾部替代。转存按通知序号推进连续水位，未完成时等待，不提前宣告追平；journal 维护最早可用水位，内容全部过期后仍能明确拒绝旧 cursor。第 12.4 节只使用这一个补放来源，不另维护浏览器快照期间的事件缓存。

跨插件状态与 ContextState 的联合提交通过 MutationCoordinator 的受限 UnitOfWork：插件只可准备自身 scope 的变更和获准的上下文 proposal，服务端校验全部 revision、能力和引用，再在同一事务提交。插件不能取得任意 SQL 或修改另一个插件行。只读 projection 没有提交端口。

按 G4，引用目录区分强引用和软链接。历史素材、当前 Context root、保留分支、未交接结果、Summary 正文与活动调用是强引用，按 owner 事务增减。诊断详情链接是软链接，允许变 expired。原始正文可由历史和 ContextUnit 共用内容寻址 blob；不为每次快照复制一份。第 10 部分统一决定候选是否可回收，不能由某个模块的 TTL 越过保护。未 ACK 的终态结果只保持存储引用，不要求 Agent 或容器一直运行。

### 3.5 状态版本和损坏恢复

每个 owner 保存 schemaVersion 与 revision。ContextState 和关键业务状态必须参与一致性备份。正常启动读取持久当前态及未完成回执；日志清空不影响恢复。

检测到当前态缺失或损坏时停止该 Thread，优先恢复一致备份。可提供显式历史导入工具重建初态，但不静默丢掉已保存的摘要、分支或插件状态后继续运行。历史可用于证据和修复，不再成为每次请求的运行前提。

本部分审阅点：确认当前状态升级为独立持久真相，普通历史继续只追加；确认完整模型输入和重复 workflow 快照改为有限寿命数据，历史详情过期时使用现有详情区域显示明确状态。

## 4 Runtime 和 Thread 调度

### 4.1 推进需求、阻塞与活动步骤

Thread 只持久保存决定推进的事实：revision、loopEpoch、活动 step/model/batch 引用、inbox 消费水位、按 owner 登记的业务阻塞及 Interrupt 水位。活动 Promise、AbortController 和等待者是可重建进程句柄；idle、running、pausing、paused、model_error 和 waiting_permission 是这些事实的展示投影，不各自成为另一套可写状态。

一次主步骤包含一次模型调用和它产生的完整工具批次。没有工具时，完整模型提交即闭合；有工具时，所有固定成员结算后闭合。Pause 不拆开这个边界；审批、容量和依赖就绪决定成员何时可以真正执行。

本部分用五条规则组合行为：

| 规则 | 内容 |
| --- | --- |
| T1 唯一推进者 | 每 Thread 的短事务队列只有一个主推进者，外部计算在队列外等待；旧 loopEpoch 不能写入较新的步骤 |
| T2 需求与阻塞独立 | 新消息、有效 continuation 或显式重试提供需求；新步骤仅在有需求、无适用阻塞且接纳门开放时开始 |
| T3 已有步骤先结算 | 先处理结果、控制和已接纳动作，再考虑新步骤。Pause 只阻止下一步骤；当前步骤的合法批次继续，不隐式取消 |
| T4 Interrupt 取消指定链 | Interrupt 请求取消其水位内的当前模型/工具，未发出的成员停止分发；按实际确认结算，不能把收到取消等同回滚成功 |
| T5 各门只控制所属范围 | 用户/插件阻塞按 owner 保存；审批属于具体调用；资源等待和部署 drain 是接纳门，不写成用户 Pause。结果结算、取消、ACK 和释放按 G5 保持可用 |

资源等待不占模型或 Executor 执行槽。Goal active 只提供 continuation 需求，不能清除用户阻塞或绕过接纳门；Todo 不提供 continuation。插件只移除自己设置的阻塞。用户 Continue 可明确解除允许继续的 Thread 业务阻塞并提供推进需求，但不修改 paused Goal、审批决定或部署 drain。

### 4.2 单循环和输入边界

正常循环为：结算已知结果和控制命令，推进已有步骤，在步骤闭合边界按服务端接纳序号消费 inbox，准备上下文变更，冻结输入并调用模型，提交完整响应及固定批次，调度全部合法成员，再回到结算阶段。

冻结输入时记录 loopEpoch、activeStepId、branch、输入水位、模型选择、工具面和其来源版本。模型返回只在仍属于该活动步骤时提交；它不要求调用期间所有设置和 inbox 都保持原样。新消息原文立即保存，等待下一输入边界，不覆盖或插入已经发出的请求。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant T as Thread 协调器
  participant S as 业务存储
  participant M as 模型服务
  participant E as 工具分发器
  C->>T: submit 固定 messageId
  T->>S: 原子保存消息 inbox 和回执
  T-->>C: durable receipt
  T->>S: 无阻塞且门开放时冻结输入
  T->>M: 固定 ModelInvocation
  C->>T: 追加消息或 Pause
  T->>S: 保存输入或阻塞 不改在途请求
  M-->>T: 完整响应及调用集合
  T->>S: 原子提交 Assistant 和固定 batch
  T->>E: 授权和容量允许时并发执行成员
  E-->>T: 真实结局
  T->>S: 保存结果槽 全部结算后闭合步骤
  T->>T: 按需求 阻塞和接纳门决定下一步
```

### 4.3 控制行为的推导案例

以下案例验证 T1–T5，不增加独立恢复分支。

| 输入或情境 | 由规则得到的行为 |
| --- | --- |
| idle/running/paused 时收到消息 | 一律先按 G2 持久接纳和去重；只影响后续需求，当前请求不变，暂停不被清除 |
| 模型调用期间 Pause | 保存用户阻塞；当前模型及其合法工具批次结算，T2 阻止下一步骤 |
| Pause 时成员等待审批 | 决定仍绑定该调用；不自动允许/拒绝；其它获批成员可结算，步骤在等待期间仍未闭合 |
| Continue | 解除被该命令明确覆盖的可继续业务阻塞；先观察已有执行，再按 T2 推进；无需求则 idle |
| Interrupt 与新消息并发 | 接纳水位固定原取消范围；较新消息保留。原步骤确认结算后再按需求/阻塞推进；仍有未知副作用则保持可见未决，不能伪造终态跳过 |
| Retry Model | 必须仍对应可重试边界，且没有较新工作超越；新显式意图创建新 execution，原尝试保留 |
| 模型达到输出上限 | 记录限额结局和已返回正文，不执行截断工具调用；建立对应错误阻塞，等待显式控制 |
| step 插件短路但不改变状态/登记等待 | 没有合法下一动作，停止推进并报告插件协议错误，不自唤醒形成热循环 |
| Goal active 而资源不足 | 需求保持，接纳门关闭；资源恢复后重评 T2，不要求用户额外 Continue，也不自动撤销用户 Pause |
| 归档和隐藏 | 对涉及 Thread 树验证无活动步骤、待执行审批或环境变更，再改变可见性；数据不删除 |

### 4.4 固定批次与最终授权

Model commit 原子保存 Assistant、executionId、callId、batchId、名称、语义参数、schemaVersion、source 和稳定 target。成员和参数提交后不变；一个成员失败不隐式取消或回滚其它成员。执行并发由预算控制，全部结算才允许下一主模型步骤。

工具可见、参数合法和获授权是三个条件。每次副作用分发复核实际调用的授权与目标；已批准的参数/目标 digest 不能因重连或同名工具变更被偷换。审批等待不占数据库事务、模型连接或工具执行槽。容量及 drain 在每次新的外部接纳时生效，Pause 本身不阻止当前批次的正常分发。

### 4.5 从相同规则恢复和关闭

Runtime 启动先取得数据库单写所有权，恢复当前态及未完成回执，再开放接纳。已丢失的本地模型流记录 interrupted 并建立对应错误阻塞；远端执行按原 authority/identity 查询。需要启动已停止的绑定环境才能交接时，提交第 8.5 节有界结果恢复命令，而非让普通 query 隐式启动资源。已完成结果使用联合事务补齐历史、ContextState 和批次进度，提交后 ACK；相同 digest 已保存时只补 ACK。清空诊断不改变这条恢复路径。

关闭是关闭接纳门的显式 drain 命令：不开始新主步骤、辅助调用或外部工具接纳；控制与结算继续，Message 可持久排队并告知暂不推进。已分配的批次成员不能被丢掉；尚未分发的成员保存为未提交，由恢复流程观察后处理。结算/取消本地工作，释放 Runtime 自己的浏览/插件租约，保存待交接引用后关闭连接。

Executor 的执行租约由其本地维护，Runtime 退出不自动取消外部工具；是否能跨服务退出存续由部署托管能力决定。不能支持时等任务结束或明确报告限制。持久 drain 只有其管理 owner 的结束/恢复命令能解除，普通 Continue 和旧回调均无权解除。

本部分审阅点：确认步骤边界、需求/阻塞/接纳门的分工，以及 Pause、Interrupt、容量恢复和关闭均由 T1–T5 推导。

## 5 当前上下文状态和管线

### 5.1 权威状态与输入视图

ContextState 是持久的、版本化的当前模型工作上下文。它不只是 history projection 的缓存。正常 Model Input 从 ContextState root 读取结构化单元，再组合当前设置和插件贡献；不重新扫描整个 Thread 历史。

| 对象 | 必需字段或内容 | 所有者 |
| --- | --- | --- |
| ContextState | threadId、schemaVersion、revision、branchId、rootRef、closedRoundCursor、inboxCursor | 上下文状态服务 |
| ContextUnit | unitId、kind、正文/持久 blob、sourceRefs、sourceDigest、model origin/replay metadata | 上下文状态服务 |
| ModelRound | Assistant 单元、固定 call slots、全部结果槽、closed 标志 | Thread 和上下文联合事务 |
| SummaryUnit | 直接输入、传递来源闭包及其上界、summary 内容、producer call、格式版本、计量证据 | 生成插件，提交由上下文服务验证 |
| ContextBranch | branchId、parent/rootRef、fork boundary、当前 root | 上下文状态服务 |
| ContextReadView | 不可变 root、revision、完整轮次、来源和待附加上下文快照 | 每次请求的冻结视图 |
| ModelInputSnapshot | 实际 system、turns、tools、selection/adapter 版本、来源和 token source | 模型调用服务的有限诊断 |

核心 unit kinds 只表达 message、model_round、summary 和通用 extension，不增加“当前意图”等由框架猜测的认知状态。摘要拥有的正文属于当前态，不能只保存一个会过期的审计地址。

按 G3，ContextReadView 在同一读取边界捕获实际使用的 Context root、输入水位、scope 内容、模型选择、工具定义及 system/config；注册表提供不可变 generation 快照。各来源版本用于解释本次输入，不构成要求全局状态停止变化的门槛。纯投影只读取冻结值；不读取的 scope 不加入依赖集。

本次准备固定调用目标和配置。创建 InvocationSpec 时只验证活动步骤、branch 和准备所需的注册能力仍适用；副作用前另查授权是否仍有效。普通记忆、Todo 等在快照后的编辑和较新 inbox 影响下一次请求，不强迫这次重做投影。模型响应按所属活动步骤提交，摘要替换按其修改范围提交，不能用同一个“所有版本都相等”条件替代二者。

### 5.2 消息、工具结果和到达顺序

真实消息到达顺序由历史 seq 保留；模型消费顺序由 ContextState 的结构表达。用户或 Child 消息在开放工具轮次期间进入 inbox，原文立即持久化；轮次关闭后，完整 Assistant/tool results 组与排队消息按规则合并。不能把一条新消息夹到 Provider 必须相邻的 tool call/result 结构中。

结果可以乱序抵达并写入各自槽位，但 ModelRound 只有在全部成员终态后闭合。重复结果按 executionId、result revision 和 digest 去重。未闭合轮次不能被 compact、rewind 边界选择或普通投影截断。

按 G2/T2，用户、Child 和 QQ 消息统一获得服务端接纳序号，不使用对方时间戳重排；相同 messageId 的不同 payload 是 conflict。每次冻结明确消费水位，水位之后的消息留待后续；对话 seq 只表达历史到达次序。没有工具的完整响应在同一提交事务中闭合；有工具时最后一个终态事务关闭轮次并记录水位。permission pending 或 unknown 使轮次保持 open；连接可释放而回执、控制入口和引用保留，系统不造失败结果绕过屏障。

### 5.3 事务操作和并发

公开状态操作为 appendMessage、openRound、setToolResult、closeRound、replaceRange、forkBranch、restoreCheckpoint 和 readSnapshot。输入带 expectedRevision 或捕获的 unit 集合/hash；返回新 revision 或明确 conflict。上下文服务维护自己的索引，不把任意 Canonical seq 当作当前数组下标。

上下文变更按 G3 执行：

1. 接纳固定 operationId，捕获当前 branch、root、候选范围及实际计算输入。
2. 在事务外生成摘要或计算候选。
3. 提交时验证目标 branch 及被修改范围的 unit 身份、内容和来源仍匹配；只读背景修改不自动构成写冲突。
4. 如果只有候选范围之外增加了消息尾部，按明确定义的 suffix rebase 保留尾部；其它冲突不提交。
5. 同一事务更新 root、来源映射、操作的应用结局和业务审计 Outbox。

旧 revision 不是无条件拒绝一切的理由，也不是允许覆盖的理由；能否 rebase 由操作声明的不可变范围决定。758759d 修复过摘要等待期间新消息被遗漏，重写必须保留其行为结果。

### 5.4 读管线和写管线分开

读管线按确定顺序组合基础提示、当前上下文、Goal 指令、Todo 静态工具指引、Project/Global Memory、协作说明、权限后的工具面及 Vision。插件贡献声明来源和作用域，不能因打开 Model Input 预览就发起付费摘要、修改游标或暂停 Thread。

写管线接纳明确的 boundary notification 或用户/工具命令，通过对应状态 owner 提交变更。Rolling 的封存和摘要计划、Project Memory 记录、Goal checkpoint 都使用 G2/G3。涉及插件状态和 ContextState 的联合修改走第 3.4 节受限 UnitOfWork；普通局部编辑不必被包装成跨服务事务。

读管线允许调整未来请求中的文本和单元选择，但不得伪造已提交来源。保护的是工具协议完整性、身份和审计可解释性，不要求所有历史内容必须出现在每次模型请求。

BoundaryWork 只是通用操作回执的一种用途，不另设业务 Task/Run、重试器或提交状态机。Thread 在闭合轮次事务中发布 boundary；插件消费 cursor 与操作接纳原子保存。幂等身份由 plugin/thread/boundary/purpose/sourceDigest 决定，注册 generation 只用于提交适用性，不因重载而更换旧操作身份。cursor 代表通知已可靠接纳，不代表语义修改已完成；完成/失败/未应用由该操作回执表达。

purpose 的语义版本、输出格式及影响计算的配置摘要在首次接纳时冻结于回执；重复通知不能改用最新配置解释旧结果。相同语义的重载复用原回执；语义/配置变化对新 boundary 使用新快照，不自动重新收费计算已消费 boundary。旧结果不兼容新应用要求时保留但不应用，只有显式 Retry/重算命令可创建关联的新操作。注册 generation、业务语义版本和新计算意图分别承担失效检查、解释结果和授权重算的职责，不互相替代。

worker 按 G2 原子取得执行权，有界排队并在事务外计算；生成的响应先保存，再按 G3 申请应用。冲突记录 generated_not_applied，不因版本变化再次付费；重启从原回执查询结果，不从 cursor 猜是否应该重做。任何租约或 worker 失效都不能把已经发出的模型调用重新变成未执行。

显式 Retry 是新的操作意图，同一 Retry 的网络重发仍幂等；已有失败或中断不能因队列恢复自动收费重试。T2 的 Pause 阻止新自动辅助调用，已有调用允许结算。停用/重载统一按第 11.1 节处理；取消尚未开始的工作不回退已消费 cursor，重新启用也不自动补发旧失败调用。

### 5.5 Runtime compact 和 Rolling

Runtime compact 保留为可独立使用的核心能力。它捕获完整最终结构化 Model Input，在末尾附加摘要指令，保留工具定义但拒绝执行摘要返回的调用；摘要替换可安全覆盖的旧前缀，保护近期完整轮次和所有较新 inbox。保留预算和最少完整调用数属于策略参数，默认见附录 D。

Rolling 保留 model-round 语义：用户和 Child 消息是独立原文单元，完整 Assistant 及结果批次为 round。满足当前模型和经济参数条件时，在下一主步骤准备边界为最新完整 round 生成摘要；有摘要仍为 hot，Agent 显式 rolling_compact 通过成本门后才转 warm。生成摘要不等于替换，当前没有自动 evaluator 或自动 cold。

新实现共用 SummaryUnit 和 replaceRange，不互相理解私有插件 ID。Runtime compact 可以覆盖现有 rolling summaries，但成功后原被替换单元及其来源仍可回查。Rolling 不能重复封存已由 Runtime summary 覆盖的来源。两种策略的保留、来源、失败和幂等各自可观测。

两条策略共享一条来源规则：SummaryUnit 的直接输入、传递来源闭包和来源上界在生成时固定；当前 branch root 决定单元是否可见，replaceRange 不修改来源。Runtime compact 遇到已有 warm summary 就总结该摘要的实际内容，不偷偷展开原文；来源闭包仍可指向原始证据。原始正文由历史强引用保存，摘要正文由当前/保留分支 root 引用；请求详情过期不破坏二者。

### 5.6 分支和恢复

rewind 创建新 branch root 指向可恢复单元边界，不修改旧历史。restore 指向匹配的持久 checkpoint，再建立后续活动路径。分支使用结构共享，避免每次 fork 复制整段历史；只清理无任何业务 root、历史引用或活动调用引用的临时中间版本。

从很早的历史位置创建分支可按需读取历史建立一次 branch state；这是显式命令，不是常规请求构造。分支只引用其允许范围内的单元和来源闭包，共同前缀可结构共享；摘要实际见过较晚信息就不适用于较早分支，不能只看摘要文字似乎相关便复用。

rewind 输入绑定用户确认时的 Thread revision 和 inbox 水位；期间到达未见新消息则 conflict 并要求刷新。事务前已经可见但处于目标之后的消息仍归旧路径，不自动搬到新 branch；提交后的新消息属于新 branch。这样避免无声丢失新 steer，也避免把旧分支未消费输入重复消费。

rewind 是对话路径选择，不是整个系统时间旅行：权限、模型连接、用户当前 Goal/Todo 和共享记忆不自动恢复旧版本。它们以 current-scope 背景及明确的 revision/来源呈现；分支摘要和轮次结论必须受 fork 边界约束。若需要纯历史回放，应是排除当前背景的只读模式，不能恢复旧权限来执行。此区别需用户审阅，不能宣称 rewind 后模型完全不知道当前共享事实。

上下文被损坏或迁移无法映射时进入可恢复错误态；不能自动“改回全历史”并继续，掩盖状态丢失。日志过期不应造成 ContextState 缺失。

### 5.7 计量和缓存

每份 token observation 绑定完整模型选择、adapter、system、tools、参数、unit layout 和内容 digest。严格满足同输入加相同尾部的条件时，才可利用 Provider 用量差计量新增段。内容替换、模型变更、图片或 replay 无可靠映射时，标记 unknown 或 estimate。

自动 compact 保留阈值体验，但预算以当前输入身份为准：兼容的最近请求 input 加 output、可靠的当前输入计量、明确标注的估算依次使用。窗口/阈值配置默认见附录 D，不宣称为所选模型能力。摘要后的输入重新计量，不能沿用旧 usage 宣称当前超限。

Responses cache key 继续稳定绑定 Thread；Runtime compact 沿用该身份，其他辅助用途有独立目的作用域。相同 key 不证明命中；缺失的 cache usage、TTL 和价格不伪造。Rolling 的字符加权收益保持“估算分数”含义，不能标金额或保证净节省。

本部分审阅点：确认当前上下文是独立持久主状态、projection 纯读取、原子 mutation、消息尾部合并和分支共享；确认保留两条压缩策略的现有产品语义。

## 6 模型连接和统一调用

### 6.1 三种身份

ProviderType 由插件注册账户或连接类型；ProviderInstance 拥有具体配置、secret 和目录缓存；ModelSelection 选择具体实例模型、adapter 和参数。相同模型名来自不同实例时保持独立。Provider 插件不负责推理重试循环，adapter 不直接发送 HTTP。

调用准备时生成不可变 InvocationSpec，包含实际 endpoint、实例配置 revision、credential reference/revision、模型/adapter identity、最终 prompt、参数和缓存作用域。凭据只在发送前从私密服务解析到该冻结目标；配置变化不能把旧调用授权发送到新 endpoint。

credential reference 取得有期限的 AuthorizationLease：API key 按冻结版本用于本次 attempt，显式撤销使未发送/重试请求失败，不静默换另一把 key。OAuth token 刷新可以更新同一账户和固定 endpoint 的 token generation，不能改变实例/账户；新一物理 attempt 记录授权 generation，不记录 token。旧 secret 版本只在活动 lease 引用期保留，不无限保存历史密钥。

### 6.2 请求和结果契约

共享执行层支持当前 Chat Completions 和 Responses，将文本、reasoning summary、opaque replay、工具参数、usage 和完成标记规范化。协议必须等待合法完整结局；临时工具预览不产生调用。合法 completed-empty 保留，超限响应不运行截断工具调用。

主模型完整响应交给 Thread 协调器原子提交；辅助模型响应交给发起方，不生成普通 Assistant 或自动执行返回工具。模型输入详情保存的是最后适配后的实际 prompt，过滤授权、内联图像字节和不可公开 replay；输入来源和 digest 仍能关联到当前状态版本。

### 6.3 调用与重试规则

主调用和辅助调用共用 G2/G3：逻辑 invocation 固定目标与输入，每个物理 attempt 单独记录；只有声明的传输策略可在同一逻辑调用内尝试连接/授权恢复，不能在进程恢复、队列重领或响应失败后自动新建付费调用。Provider 差异表达为策略配置，不各自实现重试循环；具体次数和间隔集中在附录 D。

| 情境 | 契约 |
| --- | --- |
| 普通 API-key / ChatGPT 连接 | 按该 Provider 明确配置的可重试传输错误和预算执行；每个 attempt 可关联，不推断缺失响应等于上游未发生 |
| 401 且支持刷新 | 在固定实例/账户内按有界授权策略刷新，不换目标；与 fetch 共享预算 |
| 429/5xx 或流/解析失败 | 不自动重生成整段回复；记录准确类别，Thread 等显式 Continue/Retry |
| Runtime 取消 | 中止当前请求；上游自行 AbortError 不冒充用户 Interrupt |
| 带授权重定向 | 拒绝；不得把旧密钥带到未经批准地址 |
| 辅助调用同 key 同意图 | 共享进行中结果或重放已完成结果；调用配置以首次接纳冻结值为准 |
| 同 key 不同意图 | conflict；不按当前参数重新解释 |
| 已失败、中断或回执过期 | 不自动付费重试；返回原终态或 expired，新执行需明确新意图 |

辅助调用的最小幂等回执属于恢复状态；完整 prompt/attempt 细节可清理。被 Goal 验证、SummaryUnit、标题更新或权限决定引用的必要响应随业务引用保留。不能因为删了旧辅助日志，就让相同 key 再发一次模型请求。

### 6.4 replay 和可观测性

opaque reasoning replay 与原始模型身份、格式和 adapter 版本一起保存；换模型时由 adapter 声明兼容性，不兼容不直接回放。Vision 按第 11.8 节为最终保留的工具结果附加图片；当前实现依靠投影保留结果和 batch/call 身份匹配，不自行判断分支。重写时从当前分支的明确素材引用取图，不能因仍能读取历史原图就把它重新加入已被摘要替换的输入。

usage 按 Provider 实际字段保存；首字延迟只统计第一个非空用户可见文本；TPS 使用整个物理请求耗时，不冒充首字后的生成速度。Usage 插件继续区分主调用和辅助用途，补充的 attempt 诊断不能偷偷改变旧费用统计口径；若新增统计口径必须单列。

本部分审阅点：确认固定目标和统一执行路径，辅助调用的持久回执与有限诊断分离；保持当前模型选择菜单及参数入口。

## 7 通用 Executor 协议和连接

### 7.1 配置和运行会话

ExecutorConnection 是持久配置：connectionId、endpoint、secretRef、管理模式和配置 revision。ExecutorSession 是可释放的连接池和协商结果。ThreadBinding 固定连接、环境与工作区配置，不固定 socket。

连接可用性只回答“此刻能否通信和执行所需操作”，不代表工具执行状态，也不决定远端任务是否仍在运行。现有 WebUI 的 connected、compatible、inactive 和 notice 由统一 selector 从观测结果映射；不增加布局。状态观测、能力探测和日志查询不启动工具或容器，也不续租。

### 7.2 身份和目标

协议版本与旧 v2 分开协商，不静默混用。请求和回执使用以下身份：

| 身份 | 用途 |
| --- | --- |
| runtimeInstallationId | Runtime 数据目录的持久身份；受支持的恢复流程按既定恢复规则处理 |
| executorAuthority | `(executorInstallationId, recoveryEpoch)`，标识可查询同一接纳账本的权威 |
| bootId | Agent 每次启动变化，用于区分进程内工作是否可能丢失 |
| connectionRevision | 固定 endpoint、secret 引用和能力配置的版本 |
| operationId / attemptId | 一个逻辑协议动作 / 一次物理通信尝试 |
| executionId / inputDigest | 一次固定工具调用及其确切输入；重试不能改输入 |
| producerSlot / producerEpoch / submissionSeq | 服务端有界提交槽、槽代次和连续接纳序号，见 7.6 |

不同 `executorAuthority` 不是同一回执权威：旧执行不可被当作新 authority 下的“不存在”而重提。更换 authority 后进入 `authority_changed`，由明确恢复流程处理。authority 不证明主机、文件、工具链或用户环境没有变化。

握手协商协议版本、Agent 版本、schema 和工具目录 revision、workspace 能力、输出续传、租约及生命周期能力。只有已协商且满足要求的能力才开放操作。兼容版本继续工作并显示更新提示；不兼容时禁止新工具执行，不自动替换正在使用的 Agent。

### 7.3 固定动作协议

每个动作固定 `protocolVersion`、`operationId`、`attemptId`、`actor`、目标 `executorAuthority`、参数 digest、deadline 和所需能力版本。执行身份为 `(executorAuthority, producerSlot, producerEpoch, submissionSeq)`；执行提交另带固定的 `executionId` 业务关联、工具/schema identity、workspace reference 和参数。`executionId` 不是执行身份，不能通过换 seq 重试。一次通信重试沿用同一逻辑身份和 digest，只改变 attemptId。Thread ID 只在 Runtime 审计侧关联，不成为 Executor 的业务依赖。

| 动作 | 行为 |
| --- | --- |
| info/capabilities | 只读观测，不启动资源、不创建租约 |
| workspace validate | 检查 Executor 所见路径及允许范围，不改 Thread binding |
| workspace file download | 受工作区范围限制；记录路径引用、字节数、结局与取消，不复制文件字节到通用审计 |
| execution submit | 先校验并可靠接纳；同 identity、同 digest 返回原回执，不同 digest 冲突 |
| execution query | 纯观察；区分不存在、已回收和 authority_changed，不调度工具 |
| execution resume | 只恢复已接纳且确认未启动的执行；不建新调用 |
| execution interrupt | 独立动作；“已收到请求”不等于“工具已停止” |
| output read/subscribe | 以 stream、offset、chunk digest 续读；过期回明确缺失范围，不重跑工具 |
| result ACK | Runtime 先原子保存结果及业务引用，再确认 terminal revision 和 digest |
| lease heartbeat/release | 带持有者及 generation；旧 generation 不能覆盖新租约 |
| update/recovery | 受同环境独占接纳屏障约束，作为显式管理动作记录 |

GET/query 始终无副作用。任何连接探测、状态轮询或日志查询都不能悄悄恢复 pending、续租或产生工具调用。

### 7.4 接纳、执行、结果交接

执行分为可分别观察的接纳事实与副作用事实，不用连接状态推测执行状态：

1. Runtime 先持久保存 invocation、固定目标和提交 intent。
2. Executor 校验目标、身份、输入、容量和工作区；在一个持久事务中保存接纳回执及审计 Outbox，并保护该执行。只有事务成功后才能答复 durable accepted。
3. 工具启动通过账本原子 claim：只有一个 worker 可将 pending 转为 running 并持有 launch fencing token。执行前保存 running intent；没赢得 claim 的恢复者或并发 resume 只返回当前事实，不能再启动工具。
4. 对外发布的输出 offset 必须已落盘。终态必须有可读语义结果，或明确标注 `result_persistence_failed` / `unknown`；不能以缺失结果伪装成功。
5. Runtime 将终态、历史、ContextState 和批次进度原子提交后 ACK 对应 execution identity、terminal revision 和 digest。重复 ACK 的相同内容返回已确认结果；冲突 digest 或非终态 ACK 拒绝且不释放载荷。
6. ACK 后大结果可在无其他业务引用时回收；去重凭证按 7.6 回收。未 ACK 结果受存储保护，但 ACK 等待本身不继续保持 Agent 或容器运行。

通用工具不能保证物理 exactly-once：工具副作用完成到结果落盘之间仍可能崩溃；不能恢复未落盘字节或保证外部副作用回滚。保留最后 durable offset、streamComplete 和 effectCertainty，不补造输出。

执行接纳冻结等待启动和实际运行的两个有限预算，字段定义见配套契约 C07。尚未启动时超过等待预算，只能与启动 claim 原子竞争，仍 pending 则记录未启动失败并释放租约；已 running 则按运行/取消契约结算。跨 Agent 重启恢复原截止证据，不重置等待预算；无法证明尚有有效等待时间时，只终结确认未启动的记录。它不因离线或重连无限续期，也不把过期身份变成可自动重做。

### 7.5 未知提交和恢复

| 已知事实 | 行为 |
| --- | --- |
| Runtime intent 已持久且本进程证明尚未发送 | 可按原 identity 发送；证明丢失先 query |
| 提交可能到达但应答丢失 | 记为 submission_unknown；按原 authority 和 identity 查询/重试，不换 executionId 或输入 |
| 已接纳、尚未启动 | 仅显式 resume；以原子 claim 决定唯一启动者 |
| 已 running 且连接断开 | 继续观察，断连不改执行终态 |
| Agent 重启后确认无活动进程 | 终结为 interrupted/unknown，并记录副作用可能部分发生；不重跑 |
| completed/failed/interrupted | Runtime 幂等接收；本地事务提交后 ACK |
| 无回执且首次提交是否到达不明 | 保持 unknown；单凭 404 或新连接不能证明安全重做 |
| 结果已交接、排错流已过期 | 返回语义回执和 output_expired 范围，不重跑 |
| authority 改变或可检测到账本回退 | 隔离旧未完成调用，要求明确恢复决策 |

Runtime 重启按原 execution identity 查询；对已终结结果先提交本地业务事务，再 ACK。若本地已经有相同 digest，则只补 ACK，不重复插入历史或执行工具。连接关闭、Runtime 退出、工具完成、容器停止是不同事实，不能互相代替。

### 7.6 连续序号与有界 producer 槽

回收完整执行记录后，旧请求仍不能再次产生副作用。首次提交到期凭证需要额外处理签名、时钟回退和密钥轮换；连续序号则要求同一 producer 的接纳有序，但执行仍可并行。本草案选择后者：服务端提供有界 producer 槽，每槽维护当前 `producerEpoch` 和下一个期望 `submissionSeq`，不再叠加签名窗口。槽位预算见附录 D；槽满时背压注册，不删除水位或遗忘旧代来腾位置。

每个 Runtime 对同一 authority 复用其持久 producer 槽，所有 Thread 共用提交队列，不按 Thread、浏览或每次重连注册新槽。正常进程重启沿用槽和序号；只有数据库恢复/克隆等明确改变持久提交身份的流程才取得新代。

每次提交的执行身份为 `(executorAuthority, producerSlot, producerEpoch, submissionSeq)`。Runtime 必须在本地持久记录分配的身份与固定输入，之后只能原样提交、查询或取消；不能通过新的 executionId 或 seq 重试同一意图。一个槽代次内接纳序号连续：

- Executor 只处理期望 seq。大于期望值是 gap，拒绝且不推进；producer 先补交缺失身份。每个 producer 槽的**接纳**串行，接纳后工具执行仍可并行。
- 验证 authority、槽归属、代次及认证后，接纳/确定性业务拒绝、该 seq 的回执和水位前移在同一账本事务完成。无效认证/身份不能推进别人的水位；容量不足、draining、磁盘不可写等临时拒绝也不推进，按原身份重试。
- 已分配的 seq 不在 Runtime 本地直接丢弃。取消命令始终指向原执行身份和 submission digest：若尚未接纳，原子保存取消回执并填入该序号，之后原 submit 只得到取消结局；若已经接纳，同一取消意图请求中断原执行；若已终态，返回真实结局。取消和 submit 在相同屏障内竞争，取消本身不启动工具。这既避免序号缺口，也不要求用户重复授权同一次取消。
- 对仍保留回执的同 identity、同 digest 请求返回原回执；不同 digest 返回 conflict。水位已越过且明细已回收时只返回 expired 并拒绝，不承诺能比较任意旧请求的 digest，也绝不将其作为新调用接纳。

**有界性由槽位和接纳水位提供。** 单条执行的终态载荷及明细回执在 ACK、无业务/恢复引用后可按政策回收，不必等整个 producer 代退役；每槽只常驻其代次和接纳水位，不永久保留逐执行 tombstone。回收后的旧序号由水位拒绝。

只有该代全部已接纳执行终结并 ACK、且无恢复引用时，槽才可关闭旧代并递增 epoch 复用。注册只能由服务端分配代次，客户端不能重新注册旧 epoch；旧代从此禁止新接纳，查询已回收明细返回 expired。未完成/未 ACK 行另受数量和字节预算限制，触限背压，不能用 TTL 删除换取槽位复用。

Runtime 数据库恢复/克隆时必须 fence 旧 producer 代，停止其新接纳，并从服务端取得新槽/epoch 后才能提交新意图；旧代仍可按原身份查询、取消、ACK 已接纳执行。未解决的旧 intent 不得改用新代重放。旧代全部完成 ACK 且无恢复引用后才能释放槽。新代槽不足时明确背压，不能遗忘旧代水位。Executor 普通进程重启保持 `executorAuthority`；受支持的 Executor 账本恢复/克隆在开放接单前生成新的 `recoveryEpoch`，旧 authority 请求不转成新 authority 的新执行。绕过受支持流程的整盘静默回滚不可保证检测，须列为不支持。

心跳明细、结果大载荷和完整诊断可有限保留；最小业务幂等身份与已提交历史按业务寿命保存。默认预算和期限集中定义于附录 D；预算耗尽先背压，不删工作目录、业务历史或未交接回执。

### 7.7 工具宿主和内置工具

协议循环、租约和接纳账本不能被慢文件或插件同步代码阻塞。ToolRunner 使用有界 worker 或受管子进程；执行槽与连接槽分开。取消先请求 handler 收尾，再依据声明能力结束受管进程。PID 与 startTime/bootId 一起校验，避免误杀复用 PID。worker 隔离解决生命周期和响应性问题，不构成 OS 安全沙箱。

| 工具 | 正常输入和输出契约 | 必须维持的边界 |
| --- | --- | --- |
| `read_file(path)` | UTF-8 文本、path、truncated；最多 60000 字符、读取 240004 字节；拒绝 NUL 二进制 | 执行前校验路径和长度；取消/deadline 可响应；不得先把超大文件全部读入内存 |
| `read_image(path)` | PNG/JPEG/WebP 签名；最多 4 MiB；返回多模态语义结果 | stat 和实际读取均限额；素材引用可持久；错误和取消可关联 |
| `search_files(pattern,path?)` | JS 正则，默认 cwd；跳过 `.git/node_modules/dist/target/.next/.pico`；深度 18；单文件 1000000 字节；最多 200 matches/30000 字符；单行 2000 字符；明确 truncated | 无效 regex、路径越界、超时不拖住 Agent；默认期限 120 秒 |
| `apply_patch(patch)` | 文件增删改、unified hunks、严格上下文匹配；返回 changed paths | 保留逐文件写入、不保证整 patch 回滚的语义；记录进度；失败记录已改文件 |
| `shell(command,timeout_ms?)` | POSIX sh 或 Windows cmd；默认 120 秒，允许 1–600 秒；返回 exitCode/stdout/stderr；每路可读结果保留尾部 40000 字符 | 运行时校验参数；原始流受第 9/10 部分预算约束；非零退出不自动变 execution 失败；明确无限输出和进程树取消 |

scoped 模式拒绝绝对路径、上跳和真实路径/symlink 逃逸；Host 模式保持宿主路径能力，workspace 只是 cwd，不是隔离边界。下载端点始终限制在 workspace 内。shell 不通过 safePath 成为 OS 沙箱。

## 8 连接、租约和环境生命周期

### 8.1 只保留四项独立事实

行为由四项事实组合决定，不维护一个含糊的“活跃”布尔值：

1. **连接可用性：**能否与目标 authority 通信，及已观测协议/能力。
2. **活动租约：**统一容纳 viewer、plugin 和 execution 三种来源；执行租约由 Agent 本地维护。
3. **环境事实：**Agent/容器是否存在、运行或变更中；工作区和账本归属是谁。
4. **独占管理操作：**Update、恢复、迁移等短期 fence 与在途临界区；它们阻止冲突操作，不是第四种常驻租约。

连接断开不改执行状态；Thread 长期存在不等于租约；租约到期不等于取消；容器停止不等于删除。连接 UI 状态只由连接观测生成；执行终态从账本恢复，租约从租约账本/运行事实恢复。

### 8.2 一套租约、三种需求来源

统一租约记录包含 owner、generation、来源、到期和环境目标；有效条件只有“当前代、未释放、未到期”。续租延长有效期，释放和到期都只移除该项活动需求。只保留三种来源：

| 来源 | 续租主体 | 何时建立/释放 |
| --- | --- | --- |
| viewer | Runtime 的统一连接/租约管理器 | 浏览器页面可见且正在查看绑定该 Executor 的 Thread 时建立；离开、隐藏、切换或断连后释放/到期 |
| plugin | 同一个 Runtime 管理器 | 活跃插件声明有限保活需求；停用、卸载或租约到期后释放。保活语义与 viewer 相同 |
| execution | Executor Agent 本地 | 接纳事务原子建立 execution 租约；从 accepted/pending 开始，持续到工具终态，不依赖 Runtime 在线 |

Runtime 的租约管理器为 viewer/plugin 汇总需求并发送心跳；UI 和插件不各自维护 Executor 心跳连接。多个 Thread/插件需求在同环境聚合续租；活动从无到有建立新 generation，旧 generation heartbeat/release 不能覆盖或删除新代，已释放代不得由迟到续租复活。Agent 用本地单调时间判定到期。execution 由 Agent 根据已接纳账本在本地续租，pending 与 running 同样受保护，终态原子释放 execution 租约。无 viewer/plugin 租约时的新 submit 可在接纳事务中建立 execution 租约，不要求先有浏览器保活。建议的 TTL、续租间隔和抖动值见附录 D。

Agent 启动先恢复账本并核对受管进程，重建有效 execution 来源，完成后才启用 idle 判定并开放就绪/接纳；每次空闲判断先刷新已确认仍有效的本地来源，再应用同一到期规则。跨 boot 不沿用旧单调时钟绝对值；无法证明旧工具仍存活就先记录其真实恢复结局，不把过期的内存租约当成执行失败或成功。

**结果存储保护不续租。** execution 到终态就释放运行租约；即使结果尚未 ACK，也必须持久保护结果并允许恢复，但不继续占用运行容器或 Agent 进程。若 Runtime 仍在查看 Thread，viewer 租约会独立保活。

### 8.3 接纳与停止的唯一竞争点

Executor 的接纳、execution 租约建立和空闲 drain 必须经过同一环境的原子屏障：

- 接纳先成功：在同一账本事务中写 accepted receipt 并建立 execution 租约；随后可启动唯一 worker。没有外部 viewer/plugin 租约也允许这样接纳。
- drain 先成功：设置 draining fence，拒绝新接纳并返回可重试的明确状态；Runtime 可确保环境运行后，沿用原 execution identity 再提交。
- drain 期间仍可 query、interrupt、ACK、释放租约和完成已接纳工作；不得开始新工具或工作区变更。

全部活动租约到期且没有正在处理的协议/文件临界区或环境事务时，到期即建立 drain fence；等待临界区退出并持久化结局后按 Executor 类型释放。execution 租约已覆盖所有 accepted/pending/running 工作，不另查一套“活动工具”状态。**不再叠加第二个 idle 倒计时。** 单次租约 TTL 和时限统一见附录 D。观测请求不建租约；viewer/plugin 需求可唤醒环境，显式管理操作可在短期操作范围内启动其所需环境。Thread 存续本身不保活。

### 8.4 统一到期结果，按类型释放资源

| Executor 类型 | 全部常驻租约到期且无在途管理/文件临界区时 | 保留项 |
| --- | --- | --- |
| 本地受管 Host | 排空后退出受管 Agent；不把 Runtime socket 关闭当作杀任务命令 | 主机、workspace、账本和持久用户进程按其归属保留 |
| 本地 Container | 结束 PID 1 并 stop 容器；配置不得立即自动 restart | 容器对象、可写层、workspace、账本卷和业务文件 |
| Remote Host | Runtime 释放客户端 socket/session；不替远端服务决定退出 | 远端工作和服务端生命周期由其明确管理策略控制 |

运行中的 execution 租约由 Agent 本地续期，不会因 Runtime 心跳丢失而被 idle stop 打断。pending 和 running 都受保护，终态释放租约；未 ACK 结果另由持久存储规则保护。用户显式 Interrupt、Stop、Restart 或 Update 才触发对应操作，不混同于连接释放。用户 detach 的进程归工作环境管理，普通空闲不自动 kill；容器 stop 对它的影响按环境能力说明。

Runtime、Agent、supervisor、Podman/conmon/network helper 的托管范围必须独立于 Runtime 服务退出并可验证。POSIX detached/unref 不等于脱离 systemd cgroup；平台能力不同要明确报告，不声称所有部署都能在 Runtime 退出后保持相同执行能力。

### 8.5 显式更新、恢复和迁移

所有实际协议/文件工作在有界的在途操作范围内使用环境，结束/超时就释放；这避免正在处理一次请求时被停止，不产生可永久续期的第四种活动来源。普通观测只使用已运行环境，不负责唤醒。

结果交接恢复是独立的应用命令：可由 Runtime 启动恢复自动提交，在操作范围内按需启动已有绑定环境，按原 authority/identity 查询并 ACK 已有结果，结束即释放。它不创建新工具执行、不隐式 resume pending，也不需要独占正在运行的其他工具；若需要 resume，另走原执行的显式恢复命令和最终授权。Remote 无启动管理能力时只报告可达性，不自动创建替代环境。这里的“显式”指有固定操作回执，不要求用户每次点击恢复。

Update、账本恢复及工作区迁移是显式管理动作。操作先在同环境原子取得 exclusive admission fence：取得后拒绝新 execution 和冲突的工作区变更；必须按当前执行事实等待或拒绝，不能把排空解释成隐式 Interrupt。活动 viewer/plugin 仍可观察进度，但不能绕过 fence 接纳工作。

这类动作取得同环境的短期独占操作引用；它是本次管理操作的范围，不增加第四种常驻租约。Fence 建立后拒绝新 execution，即使当前没有 viewer/plugin 租约也可启动所需的本地管理流程。操作完成、失败或转 `recovery_required` 后释放引用。只读观测不创建该引用。管理动作超时返回 busy 和具体阻挡 execution/事务；需取消工作由用户显式 Interrupt 后重试。具体等待上限见附录 D。

Container Restart 仅针对现有受管容器、无活动 execution 和无迁移事务；只 stop/start，不删容器或工作数据。Update/迁移须保存 journal 和回滚所需版本，验证协议、authority、账本及租约能力后才提交；应答丢失先查询操作状态，不重复应用。未完成回滚转 `recovery_required`，阻止普通接纳，直到明确恢复。

### 8.6 工作区与环境归属

工作区真实路径或独立 workspace volume 是业务资源；临时 socket 不决定容器复用。WorkspaceRegistry 为同一真实工作区选定唯一已配置环境。多个 Thread 指向同环境时共享租约需求、接纳屏障和生命周期；Thread 转 Project 不更换账本或丢失来源。

独立根 Thread 转 Project 时锁定整棵树及目标路径，检查空闲和空目标，规划环境采用，暂存复制并逐项检查冲突，再提交业务绑定。失败按 journal 回滚，重启先恢复未完 journal。提交前不广播成功；不删除唯一文件源或仍被回执引用的旧卷。

自动资源释放只 stop，不删除容器、可写层、镜像或卷。通用 prune 不属于生命周期清理。未来如允许删除可重建环境，必须单独 opt-in，验证重建声明、无业务引用、工作数据独立及恢复路径；闲置时间不能证明可删除。

## 9 行为记录、审计和排错契约

### 9.1 记录对象与保留边界

系统记录三类不同对象，不能以一种记录的保留期限代替另一种：

| 类别 | 内容与用途 | 保留原则 |
| --- | --- | --- |
| 业务状态与历史 | 用户提交、已接纳事实、当前工作状态、已确认结果、上下文及其来源 | 按业务语义持久保留；不作为诊断日志清理 |
| 接纳回执与恢复引用 | 边界动作的接纳/拒绝/结局、幂等身份、因果链、未 ACK 结果引用、清理 journal | 保留到该动作可安全重试/恢复、去重或 ACK；需要长时间查询的业务回执按业务策略保留其紧凑形式 |
| 有限诊断资料 | 原始输入/输出分段、模型输入详情、协议细节、心跳和低层诊断 | 有明确 TTL 与容量预算；过期后删除或聚合，界面标出详情已过期 |

审计的核心是受控边界动作，而不是逐行记录每个内部函数。每个会改变持久状态、跨越进程/服务边界、启动副作用或确认其结果的动作，都必须形成可查询的因果链：**接纳或拒绝 → 派发/执行（如已接纳）→ 结局或当前不确定状态**。链上包含稳定 event/operation/attempt 标识、actor、目标、父子关系、相关 revision、接纳时刻、输入摘要、数据引用、结局和错误类别。重复请求记录为 duplicate/replayed 结局，并指向原动作，不创建新的副作用。

因果链只承诺记录系统已观察到的事实。发生在写入前的事件无法保证落盘；系统不得以“审计可靠”为由声称物理磁盘完全不可写后仍能持久记录错误。

### 9.2 最小审计事件

审计事件使用版本化结构，至少可回答：谁请求了什么、作用于哪个 owner/目标和哪个状态版本、系统是否接纳、是否派发、结果是否确认、若未确认如何恢复。跨进程排序依赖局部序号和父子因果关系，不依赖不同主机时钟的全局排序。

必须覆盖的边界类别：

| 类别 | 审计的边界 |
| --- | --- |
| 命令和消息入口 | 校验、接纳/拒绝、重复、入队、消费及取消 |
| Runtime 控制 | pause/continue/interrupt、调度接受/等待、调用冻结、批次派发和结算 |
| 模型和工具 | 实际调用身份、输入版本、授权结论、外部派发、流终结、输出水位、结果接纳/拒绝和恢复查询 |
| 持久状态 | 状态变更、摘要/replace、分支切换、回执 ACK、插件状态提案的提交或冲突 |
| 权限和插件 | 授权/拒绝、能力边界、插件激活/停用/重载及其未完成工作的处理 |
| 资源操作 | 资源接纳/拒绝、租约变更、启动/停止、迁移 journal、清理候选/复核/结果 |
| 管理边界 | 配置发布、兼容期结束、恢复、清理和运维操作 |

指标、采样和聚合帮助识别趋势，但不能替代单次动作的接纳回执或结局。逐心跳和普通探测不必成为永久业务事件。

### 9.3 原始输出和接纳水位

输出以有序分段保存，每段具有稳定序号或 byte offset、长度和 checksum；执行记录维护最后一个已可靠接纳的水位。工具卡可展示既有大小的可读结果，诊断导出按该水位返回连续分段，并明确任何缺口或截断。对输出的接纳必须有界：逐段校验单任务和 owner/global 预算，超限后拒绝后续分段并记录 output_limit 及水位；不得先把无限输出聚入内存再一次性序列化。

输出限额触发取消请求时，只表示系统发起了取消。若外部执行尚未确认停止或其最终结果尚未可靠接纳，执行仍为进行中或结果未知；不得伪造 terminal、完成 ACK 或成功结果。后续查询确认结局，再进入对应终态。语义结果及恢复所需水位受强引用保护，独立原始排错分段属于有限诊断，超期回收明确返回过期范围，不因未 ACK 而无限缓存整条排错流。

### 9.4 敏感资料和查询

Provider/Executor 授权头、Cookie、token、OAuth 交换正文和完整进程环境不写入通用诊断流。脱敏在构造诊断事件时完成。受保护的业务输入/结果与诊断导出采用不同授权；图片和 opaque replay 只经受保护引用访问。系统不承诺自动发现任意用户内容中的所有秘密。

经过授权的查询以 operation/execution/Thread 为入口，展示接纳、派发、确认、状态 revision、父子因果关系、ACK、水位、恢复引用、过期详情和清理结果。过期详情仍可显示摘要、digest、字节范围及“详情已过期”，不得误报为从未发生。

### 9.5 审计不可用与故障语义

| 情境 | 行为 |
| --- | --- |
| 接纳所需的状态与回执不能原子提交 | 不确认接纳，不启动新的副作用 |
| 审计/Outbox 消费暂时失败 | 保留已接纳事件和有界水位，退避；达到预算门槛后阻止新的相应动作 |
| 外部动作已派发但结果未持久接纳 | 不 ACK；保持进行中/未知，并按恢复契约查询或接收结果 |
| 输出写入或后续分段被拒绝 | 保留已接纳水位，标明缺口/限额；依策略请求取消，但不伪造动作结局 |
| 进程崩溃 | 从最后持久水位、未完成回执和恢复引用继续；不补造崩溃期间不可观察的事件 |
| 清理日志/回执 | 清理动作本身带范围、候选数、删除数、字节和失败结局；不得在同一批次删除尚未 ACK 或作为恢复依据的记录 |
| 物理存储完全不可写 | 拒绝新的持久接纳并报告降级；不能承诺错误报告本身已落盘 |

异常报告通道可以尽力提供当前健康信息，但不能以同一失效存储的递归写入实现“日志失败日志”。业务是否已发生与系统能否记录该事实是两个不同状态，必须如实呈现。

**F-Audit：** 受控边界动作必须具备接纳/拒绝及可观察结局的因果链；回执不等同于永久原始日志。

**F-Watermark：** 流式输出只确认连续已接纳水位；限额/取消不等于终态。

## 10 资源预算、背压和回收

### 10.1 预算对象

资源按 Runtime 与 owner 双重计量，任一预算先到即生效；不得通过增加 Thread、Executor 或环境实例绕过全局限制。至少分别计量运行资源、持久业务状态、回执/恢复引用、有限诊断、临时文件和发布资源。计量维度包括占用字节/对象数、活动量、队列或水位、增长/清理速率及所属 owner；心跳、任意 Thread ID 等高基数字段不得变成无界永久指标序列。

历史、有效上下文分支、工作目录、用户记忆和真正需要保留的业务状态允许随实际业务增长，须单列其增长，不能把完整状态快照或心跳当作业务数据规避预算。逐调用计费/幂等查询若需长期留存，只保存紧凑业务行，不复制完整 prompt、输出或诊断材料。

具体 TTL、字节数、并发数、保留条数和警戒水位统一列于附录 D 的预算表；这些是可配置工程参数，不是跨模块语义规则。除单一租约 TTL 外，不再增加 Agent 空闲计时层；资源不得依靠自有 Thread 或 operation 的永久租约保持存活。

### 10.2 统一预算规则

- **L-Budget：** 每项有限资源同时受 owner 预算和 Runtime/global 预算约束；触及任一上限时对该类新工作背压或拒绝，不能清理仍受保护的业务事实来维持接纳。
- **L-Reclaim：** 资源只有同时满足“属于明确可回收类别”“已到 TTL 或已选为容量压力下的回收候选”“不存在保护引用”才可回收。TTL 到期只是候选，不足以单独授权删除。
- **L-Pressure：** 资源压力阻止新工作；它不能阻止已接纳工作的结算、ACK、取消、租约释放和清理 journal 前进。上述控制路径使用有界预留控制容量，避免数据面耗尽后 Interrupt 或释放自身也被阻塞。
- **L-Ownership：** 运行活动租约只决定运行资源是否保持活动；业务引用或未 ACK 回执只决定存储对象能否回收。两种引用分属不同 owner/资源类型，不得互相延长或解除保护。

由这些规则直接得到：达到预算但已有工作未结算时，新工作等待或拒绝；运行容器因空闲而停止，不表示其工作目录或未 ACK 结果可删；业务数据已归档也不自动释放活动执行；ACK 解除其对应恢复保护，但仍须满足该数据类别的 TTL/容量条件。

### 10.3 回收流程与可回收类别

清理器按资源 owner 并发安全地处理有限批次，并维护持久清理 journal：记录规则版本、资源类别、候选范围、保护检查、删除/保留结果和可恢复进度。候选生成与最终删除之间必须复核保护引用。先标记回收意图，再删除/移动可回收文件，最后提交结果；崩溃后可幂等恢复。不得因清理器失败丢失唯一数据源或未确认回执。

默认可回收类别包括：无保护引用的有限诊断分段、无活动事务引用的临时下载/构建文件、已完成全部消费目标的 Outbox 副本、有限窗口外的 NotificationJournal，以及结束兼容期且无当前/回滚引用的发布产物。通知 journal 不等待浏览器 ACK；落后客户端按 G6 重取快照。清理临时文件前检查执行、迁移、发布 journal 和操作引用。数据库维护采用有界增量回收，不每次全库重写。

默认排除自动删除的类别包括：业务历史、工作目录/用户卷、有效上下文或保留分支引用、当前状态、未 ACK Executor 结果、活动迁移唯一快照、当前与回滚保护版本、Secret owner 配置。停止运行资源不改变上述存储保护。未来若允许删除可重建环境，须另有明确授权、可重建声明、无业务引用证明、工作数据独立验证及恢复路径。

运行进程只有在属于本系统管理且身份/PID startTime 仍匹配时才能自动停止；非管理进程、身份不符或明确 detached 的用户进程不进入清理候选。Podman 通用 prune 不属于自动回收流程。

### 10.4 背压、SOAK 和验收

接近预算时按类别告警并停止接纳对应的新工作，不依赖过度清理才能维持运行。Outbox、未 ACK 回执、清理 journal 和取消/释放控制通道各自计量；它们到达水位时可拒绝新的副作用，但须允许已有项目的 ACK、恢复和释放继续推进。若连预留控制容量或持久介质都不可用，应明确进入不可持久接纳状态；物理介质完全不可写时不保证回执继续落盘。

SOAK 验收固定业务工作集，持续重复 Thread 切换、断连重连、插件启停、资源 idle/唤醒、输出限额、日志轮转、未 ACK 恢复、临时文件中断清理和时钟推进。分别观察内存、句柄/监听器、连接/租约、队列、分段字节及水位、SQLite/WAL、Executor/容器/辅助进程、临时文件、旧发布资源和清理滞后。运行资源应回到预算范围；业务状态按业务增长单列；诊断存储应在 TTL/容量候选且无保护后有界回收。只看堆内存或单一“容器已停止”指标不足以证明稳定。

附录 D 集中维护具体预算默认值和 SOAK 负载参数；修改参数不改变 L-Budget、L-Reclaim、L-Pressure、L-Ownership 的语义。

## 11 插件和完整功能契约

### 11.1 宿主契约

插件 manifest 声明 id、version、API version、Runtime/Executor/UI entrypoints、模型调用能力、默认工具可见性、所需服务能力和明确的管线顺序。重复 ID、无效工具 schema、路由或 UI 贡献整项拒绝，不能半注册。

插件以单一 `pluginId` 和单一包目录组织；同一个 manifest 可以同时声明 Runtime patch、Executor 工具和 UI entrypoint，不设置独立的 `executor-plugins/` 根目录。不同 entrypoint 运行在各自的 Runtime/Agent 边界，分别取得最小服务能力；它们共享版本、身份、启停/发布归属和状态 owner 约定，跨边界交互走模块契约与持久回执。当前重写实现的内置 Runtime 插件由 `src/plugins/` 注册，Executor 内置工具在 `src/executor/`；虽然 manifest 类型含 `entrypoints.executor`，当前尚未接入第三方 Executor entrypoint 的发现/加载，因此不能把该入口描述为已可运行功能。

注册先暂存、校验后原子发布。停用和重载只有一条规则：插件仍有在途业务调用时返回 busy，空闲时关闭接纳、取消未开始的工作，再原子移除/替换注册；不同时运行多代业务 handler。读取冻结视图不构成另一代业务调用，返回结果仍须通过 owner/generation 检查。注册失败清理暂存贡献，已提交业务写不反转；初始化迁移是独立命令，不靠跨 await 的 activate 全库事务。

插件只有两条业务接入路径：纯读取投影按 G1 生成视图；状态修改、辅助模型和工具执行按 G2/G3 进入对应 owner 的命令服务。插件 state port 只写自身 scope，上下文修改由 ContextService 验证，工具调用由 dispatcher 最终授权。事件订阅只交付已提交通知，需要可靠消费时原子保存 cursor 与操作回执；卸载释放 timer/listener/MessagePort/worker/活动租约，不删除业务状态或配置。

工具注册包括 schema dialect、schema revision、参数 validator、modelOnlyArguments、取消/运行期限、语义结果大小和可选 call-set 约束。核心执行校验不依赖模型遵守 schema；不支持的 schema 方言不得假装已验证。MCP 描述与 Provider 投影可做兼容转换，执行参数仍按原目标契约验证。

模型侧扩展 schema 先验证 model-only 字段，再剥离这些字段，用固定原 schema 验证实际参数并计算执行 digest。未知属性是否允许由 additionalProperties 等原契约决定，不统一静默删除；未知字段、错误类型或不可支持方言明确失败。schema/参数树的深度、字节和计算预算在注册及调用时限制，复杂 validator 不能阻塞协议循环。旧 handler 对非法值的静默忽略/夹限只在明确保留的兼容归一化器里存在，新入口不能把 schema 当文案。

### 11.2 Goal 和 Todo

| 组件和输入 | 当前态与预期行为 | 实现注意 |
| --- | --- | --- |
| Goal toolbar 读取 | 显示目标、约束、完成条件、状态、进展、阻塞和验证摘要 | Goal 独立 scope 行；只读不触发模型 |
| 用户创建/编辑 Goal | 置 active，清理过时 blocker/证据，更新 revision 并唤醒正常循环 | 用户才能修改目标和重开；与 Thread pause 区分 |
| 用户 pause/resume/clear | 改 Goal 状态；pause/resume 联动明确 Thread 控制；clear 解除 continuation | 新消息不自动恢复暂停 Goal |
| goal_checkpoint continue | 必须 active 且有 progress，记录里程碑并继续 | 不按固定步数强行停止 |
| goal_checkpoint block/complete | block 保存原因并暂停；complete 保存结果和验证说明，停止 Goal continuation | 建议通过通用 call-set 约束要求其为该响应唯一工具，提交前验证；不能只写提示词 |
| Goal 证据 | 保留历史有效引用，说明验证来自哪条结果 | 完成说明由 Agent 提供，不冒称框架自动验收 |
| todo_list | 默认过滤完成项；返回 revision 和 phase/task | 不自动把整个列表注入每次 prompt |
| todo_edit | expected_revision 配合原子 operations：add/update/set_status/move/delete | 1–100 操作，100 总项/50 未完成；冲突方重读，不覆盖 |
| Todo phase/task 规则 | blocked 要原因；done phase 不含未完成任务；删除 phase 保留独立任务 | client_ref/phase_ref 只在本次编辑内解析，引用和顺序严格校验 |

Goal 完成或 block 的唯一工具约束是新建议，需以工具能力元数据表达，Core 不硬编码 goal_checkpoint 名称。Todo 是计划数据，不授权切任务、不驱动 continuation；这项区别必须保留。Todo 更新用本 Thread 行，不永久复制全局 map。

Goal 编辑保留 text 和 completionCriteria 必填、constraints 可选；只有 text 变化清空 recentProgress，改约束或完成条件保留进展但清旧完成证据。completion evidence 非必填；旧格式无效证据保持“记录完成但不附 citation 并给 warning”，不能伪造验证。Todo title 最长 240，note/next_action/blocker 最长 4000；null 清可选字段，非法编辑整批拒绝。

### 11.3 协作和历史读取

| 工具或入口 | 输入和预期行为 |
| --- | --- |
| spawn_thread | prompt 必填且不超过 20000 字符，title 最长 120；executor 为 inherit/runtime/container/host，可给完整 model 与最多 100 个 tool_settings。稳定创建身份绑定首次参数，返回立即可访问的普通 Child Thread |
| inherit Executor | 同类型复制可见设置；本地 Container 可共享直接父绑定；Remote inherit 保留连接，显式 host 选择本机 Host |
| Child 模型 | 省略时复制父当时完整选择，此后独立；显式选择整体校验后与创建原子保存 |
| list_models | 返回目录、匹配 adapter、temperature 和参数 controls，禁止模型猜 opaque IDs |
| send_thread_message | thread_id/message 非空、最长 20000；目标限同 Project 或独立 Thread 树，不能发自己；固定消息 ID，不等回复、不 resume paused |
| list_project_threads | 按作用域、可见/非归档和分页返回；默认 ask 权限保留 |
| list_child_threads 和 /children | 显示直接子 Thread，用户可打开、发消息、继续或暂停 |
| read_thread_history PAGE | thread_id 可省略；after_seq 和 limit，默认 50、最多 100；最多 16000 JSON 字符，超限要求减小 page |
| read_thread_history CHUNK | record_seq、offset、chunk_chars，默认块 8000；不能混 after_seq/limit，不能用 null 假装省略 |
| 历史读取投影 | 过滤插件诊断和嵌套 history 输出；原文只作为证据，成功结果后续使用占位避免重复膨胀；需要可再次显式读取 |

父子共享文件取决于 workspace，不由消息关系保证。父暂停不默认传播所有后代；若插件提供子树控制必须显式列出目标，按普通 Thread 命令执行并记录结果。

list_project_threads 使用 offset 默认 0、limit 默认 50/最多 100，按创建时间的当前列表顺序返回；它与侧栏的用户活动排序不是同一口径。list_child_threads 默认不含归档/隐藏后代。发消息的目标必须 active 可访问，不能因历史可读就向已归档或跨 scope Thread 发送。read_thread_history 仅提供原历史证据，不自动覆盖 ContextState；需要纳入当前输入时仍遵守有界工具结果规则。

### 11.4 权限和集成主体

| 状态/输入 | 契约 |
| --- | --- |
| 默认策略 | Runtime 工具 allow，Host 和 MCP ask，Container allow；list_project_threads 特别 ask，用户规则覆盖 |
| 工具 visible/enabled | 只控制发现和可调用面；不构成授权 |
| allow once | 绑定 execution、目标、实际参数 digest、策略版本；换目标不能复用 |
| allow and remember | 同时提交一次决定和当前 Thread 工具规则；deny 不误存 allow |
| ask | 审批持久等待；允许中断/取消，不占网络执行槽位 |
| Auto-review | 只审 ask；通过统一辅助模型服务，解释和工具输出是不可信材料；不能改参数或创建通配授权 |
| reviewer 不可用/超时 | 与 deny 分开；不降为 allow；是否直接拒绝按现有配置语义 |
| Child 权限继承 | 只在相同 Executor 类型与 remote 属性的首次创建继承；之后各自独立 |
| MCP 服务器 allow 默认 | Thread 明确规则优先；服务级默认与工具可见默认分开 |
| permission_reason | 仅供审核的未验证声明；从真实执行参数中移除，审核和审计都绑定实际参数 |
| QQ/其他集成 | 有明确 service actor 和允许作用域，统一进入不可绕过的授权门；需要自动化时显式配置规则 |

QQ 当前的直接 invoke 绕过不保留。入口白名单证明消息可被接收，不等于获准在整个 Project 任意执行。工具规则、一次决定、审核配置和集成主体权限分开保存和解释。trusted Node 插件仍不构成 OS 强隔离；受控分发契约不能被调用内部 invoke 函数跳过。

审批接口的 rememberForThread 只允许 allow；Auto-review 的用户 override 只能 allow once；已经 cancelled、denied、failed 或执行不再 pending 的决定不能再放行。父面板的 child-auto-review 现有动作同时开启审核和 reviewer deny 直接生效模式，应保留其组合含义并在原入口说明；它不是仅查看子状态。集成策略记录 actorId、入口类型、允许聊天/Project/Thread scope、工具策略引用和配置 revision，日志解释使用哪条规则。

### 11.5 记忆和上下文插件

| 组件 | 输入、当前态和行为 |
| --- | --- |
| Project Memory | 按 Project 存 fact/decision/activity/open-issue；工具 project_memory_record/search，来源限当前 Thread 有效 seq；operation_id 默认绑定 execution，支持 supersedes、confidence、expiry、pin/conflict |
| Project toolbar/API | 检索、创建、编辑、pin、标冲突/过期、删除和来源跳转；对更新使用 revision，拒绝静默覆盖 |
| /project-context | 无参查看；set 加换行文本替换手动内容；clear 清手动/legacy，保留 Agent 条目 |
| Project 自动输入 | 当前相关项和 pin 组成显式背景单元；不自动采集所有历史、不提升成 system 命令 |
| Global Memory | 工具 memory_search/save/replace/delete；文本最多 1200、最多 500 项；来源、置信度、适用范围、pin 和替代链分别保存 |
| Agent memory_save | 开关和用户 opt-out 约束自动写；拒绝明显凭据及无效来源，不能把项目细节无证据升级全局 |
| Global 手工管理 | 设置页允许显式新增/编辑/删除与开关；与 Agent 自动保存 gate 区分 |
| Global 自动输入 | 最多 8 条相关背景，带来源；关闭自动行为不删除已有条目 |
| Rolling Inspector | 查看 segment、tier、摘要/调用/evaluator 状态、实际输入及来源，不发隐式付费调用 |
| rolling_segments / recall | 查看，或按 segment ID/hash 取证；源不匹配明确失败 |
| rolling_compact | 非负 keep_recent_rounds，保护当前批次，校验摘要和正收益后原子 hot→warm；不顺便生成摘要 |
| Rolling actions | retry-summary 使用新显式意图/幂等键；pin 回 hot；warm/compact-all 不能绕过成本门；cold 不支持 |
| Runtime /compact | 不依赖 Rolling 是否安装，按第 5 部分工作 |

记忆当前态与 ContextReadView 通过有 revision 的来源联系；记忆编辑影响后续请求，不改在途请求或旧历史。删除条目只改变未来使用，不倒改已经提交的模型输入。CurrentState 不应被扩展成未经来源校验的“模型自述即事实”仓库。

Project operation_id 在同 Project 去重；手工新增也有独立 commandId。Global confidence 缺省 0.75，新请求校验 0–1；来源输入最多 20 个、去重后的保留来源最多 30 个，未知 memory_delete 返回 deleted=false，replace 要求旧项仍 active。无效 category 等旧 handler 宽容行为不复制到新写入口，迁移器才按旧规则归一化。HTTP 手工管理仍有认证与字段校验，只是不受 Agent 自动写 opt-out gate。

Rolling economics 明确包含 provider、model、input/cache-read/cache-write 单价及正整数 expectedFutureCalls，匹配 Thread 当前选择；图片或 opaque replay 使估算不可用。retry-summary 的客户端 commandId 和 attempt generation 持久绑定，重复点击/超时重试返回同次尝试，不以每次随机 key 重付费。

### 11.6 Provider 和其他组件

| 组件 | 输入、状态和行为 |
| --- | --- |
| OpenAI-compatible Provider | 多实例；合法 HTTP(S) endpoint、协议、模型列表和可选 secret。create 刷新失败撤销新实例，update 刷新失败保留更改并报告；不能把认证存到公开 config |
| ChatGPT Plan | 独立 OAuth operationId、回调、重试和模型刷新；账户 secret 与目录隔离，refresh 串行；不记录 OAuth 原文或把旧账号授权发到新目标 |
| Model Parameters | 提供模型/endpoint/协议匹配、controls、校验和序列化；ChatGPT reasoning/fast 与不支持温度的能力保留 |
| Auto Thread Title | 默认标题且首条用户消息存在时发辅助调用，最多两次失败尝试；提交标题前再确认用户未改名；失败不影响主步骤 |
| Usage | 保存费率并按 Thread/Project/provider/model/purpose/date 汇总；缺值未知，现有主模型统计只计 committed Assistant，历史成本按当前费率回算 |
| Vision | 独立可启停的 projection 插件，将已完成工具结果中的图像附到匹配的最终 tool_result；read_image 属于 Executor，模型适配器负责实际图像消息，WebUI 显示脱敏元数据；完整边界和输入矩阵见 11.8 |
| Deepsea Theme | 只注册经过角色/资源契约校验的外观数据，不注入布局或 CSS；停用卸载注册但保留浏览器偏好 |
| Workspace companion | workspace_info、/workspace 显示选择的环境和目录；Chat 没有外部 Executor 工作区 |
| Built-in help | /help 及命令发现；命令通过独立 router，非普通 Message |
| Example Notes | 实际加载候选 pico.example-notes；save_thread_note 非空保存，/notes 读取，toolbar 命令入口；默认不开放其工具 |

OpenAI-compatible 保留 label 1–120、URL 最长 2048 且禁止 query/fragment/内嵌凭据、模型列表 1–500、单名最长 256 并去重、API key 最长 8192 且禁止换行。更新省略/空 key 保持当前 key，显式清除应走清除命令而非误解空表单。ChatGPT callback 必须匹配同实例 pending operationId，交换失败可按现有一次显式 retry 规则处理。

workspace_info 原有 callsFromThisPlugin 计数可在对应作用域当前行累加，记录读取动作而不复制全局状态；/workspace 对 Chat 返回没有外接工作区，其他模式记录 workspace-inspected。Usage 费率包含 provider/model/currency/input/output 及可选 cache 字段；改费率会重算历史估价，不能覆盖历史实际 token。报告仍保留 Thread/Project、日期和辅助用途筛选。

### 11.7 QQ 和 MCP

QQ 配置含 Project、Executor 模板、SnowLuma MCP、ws/wss endpoint、私聊/群聊开关和来源列表。空 allowlist 保持当前“启用类型内全收”含义，配置页不能暗示为空即拒绝。仅支持的 OneBot message 事件进入路由；有 message_id 时稳定去重，否则仅按 event.time、sender 和 content hash 的相同组合去重，不能承诺不同时间的重复文本也能识别。聊天身份和 Project 形成 route key，回复严格绑定接收该消息的 Thread，不能受 UI 当前选择影响。

MCP 工具缺失时消息仍持久，插件登记自己拥有的等待原因；就绪后只解除自身引入的阻塞，不解除用户/Goal/model_error 暂停。集成连接和重连计时器有 owner、generation、退避上限和卸载清理；不会每次读取配置都额外开一个 socket。

MCP 保留 stdio 和 Streamable HTTP。stdio 本地执行确认绑定命令、args、cwd、环境和实际可执行文件 fingerprint；配置变化使确认失效。Bearer 必须 HTTPS，私网访问显式绑定 origin，DNS 解析后地址固定用于该次连接，禁止重定向跨站。secret/config 原子保存，停止先取消并等待活动调用，再移除工具和关连接。MCP 本身不具备 Executor ledger 的远端去重保证，失败不自动重发副作用。

autoStart 表示用户配置的服务可用性，不能为资源优化偷偷改为“用了再启动”；默认保留它。连接数和调用并发受预算，未来按需启动模式需要独立设计。MCP/QQ 当前工具来源可以在 Chat 使用，Chat 不应被解释成没有外部副作用。

### 11.8 Vision 和工具图像输入

本小节补全前版第 11.6 节过于简略的描述。下面先还原当前实现，再单列重写要求；预算选择、图像读取、投影、Provider 编码与公开展示由不同模块负责。

**当前职责链。** Executor 的 read_image(path) 读取其所处环境中的 PNG/JPEG/WebP 文件，检查文件签名并返回顶层 pico.multimodal-tool-result、version=1、text 和 images。每张图片含 MIME、标准 Base64 data 和可选 name；name 只是显示提示，Runtime 不根据它重新打开本机文件。Host、Container、Remote 都通过工具结果传输字节，不要求 Runtime 能访问相同路径。read_image 是内置 Executor 工具，不是 Vision 插件注册的工具；停用 Vision 不会自动移除 read_image。

Runtime 校验/清理工具结果，合法图片字节随语义结果保存；不合法的多模态标记以脱敏、invalid 视图保存。普通 Canonical 投影先生成文本结果及图片标签。pico.vision 自身只注册 projection，priority=90，先 await next(input)，然后在返回的投影上附图；没有自有工具、专用页面、模型调用或持久插件状态。它有独立插件启停/重载入口，图像结果仍通过现有 Tool Card 可见，不能将“没有专用页面”解释成没有用户可见行为。

Vision 扫描本次 input.records 中 status=completed 且顶层结果通过多模态校验的 tool_result，以 batchId 和 toolCallId 建表，再仅给 projected.turns 中 batchId/callId 匹配的 tool_result 附加 images。它不按工具名称限定 read_image；其它工具必须返回相同顶层契约才能使用这条路径。普通 MCP image content、任意嵌套 images 对象和 URL 不会自动被它转换为图像输入。它不会恢复已经没有对应 tool_result 的摘要内容；但插件本身不检查 branch，当前分支正确性依赖前序投影与调用身份。

**当前预算和选择算法。** 单张图像最多 4 MiB；单个合法 envelope 含 1–8 张图片、解码后合计最多 12 MiB，text 最多 65536 个 JS UTF-16 单元，name 最长 200。校验器检查字段、MIME、Base64 形状及长度，不负责完整图像解码。Vision 对整个请求另外执行最多 8 张、合计 12 MiB 的预算，按解码字节数计算，不按 Base64 字符数计算。

候选按最终 tool_result 从后向前、单结果 images 从后向前检查，优先保留较新的项；装不下的项跳过，仍继续寻找可以装下的更早图片，最后按原投影顺序输出。部分或全部图片因预算未入选时，在对应请求的文本结果后追加“图片因本轮输入预算未发送，请缩小/减少图片。”原工具结果和历史图片不被删除；下个请求重新计算预算。当前没有缩放、裁切、OCR、自动图像描述，也没有按图片内容去重。

| 输入或状态 | 当前预期行为和边界 |
| --- | --- |
| completed 且合法 envelope、匹配的结果仍保留 | 按请求预算附图，不额外发起模型调用或读文件 |
| 失败/中断、无合法 batch/call 身份、无匹配投影结果 | 该来源不用于附图；文本错误/结果由普通投影处理 |
| envelope 版本/字段/Base64/数量/容量不合法 | 不把其中一部分当作合法图像继续发送；进入清理后的 invalid/超限文本与元数据路径 |
| envelope 合法，但本请求累计图像触限 | 选择预算内图片，并给发生省略的结果追加说明；不修改持久结果 |
| Vision 停用 | 普通文本结果与图片标签仍可进入输入，不再由此插件附加图片；不是让模型看见图片后再隐藏输出 |
| 当前模型 supportsImages 不为 true，最终 prompt 仍含图片 | Runtime 在网络调用前拒绝并进入模型错误处理；不静默删图重发、不换模型、不另找视觉模型 |
| Rolling hot round | 最终结果仍保留时，可继续附图；已有摘要本身不等于图片被替换 |
| Rolling warm 或 Runtime compact 已替换对应结果 | 不向摘要额外补回原图；仍保留的近期结果正常附图 |
| 查看历史 Tool Card、公开快照/事件或 Model Input 诊断 | 图片只显示 MIME、name、byteLength 等元数据与结果文本，不输出 Base64，不新增缩略图/上传控件 |

**Provider 编码与消息结构。** OpenAI-compatible Chat 编码器先输出同批全部 role=tool 文本结果，再为带图结果追加带调用说明的 role=user 图像消息，其中使用 image_url data URL。Responses 编码器先输出同批全部 function_call_output，再追加 role=user 的 input_text/input_image。图片没有被直接塞进工具文本输出；补充的 user 消息只是 Provider wire 表达，不是用户真的发了一条新业务 Message，不能写入 inbox、活动排序或永久对话事实。即使图片来自较早轮次，也按该结果在最终投影中的位置编码。

模型目录的 supportsImages 是声明。当前两个一方 Provider 实现为目录模型声明 true，不代表实际 endpoint 上每个模型都经过图像能力实测；上游拒绝仍是模型调用失败。重写不能把这个声明写成已验证兼容性。

**与摘要的区别。** Runtime compact 捕获完整最终结构化输入，可能包含 Vision 已选图片，摘要调用也受模型图像能力校验。Rolling 的单 round summary 则从历史记录生成文本材料，嵌套多模态 payload 经清理只含图像元数据，不等于视觉总结原图；其成本门遇到最终投影中的图片会返回 cannot_estimate，不能承诺仍可自动 warm 或已算出节省。两条摘要路径不能因都叫 summary 就合成同一种图像行为。

**重写要求。** 保留上述可见功能、默认限额、明确省略提示、同批工具结果先完整输出以及不支持图片时显式失败的语义。素材以第 3/5 部分的业务强引用和当前分支结果身份读取，不再为每次附图扫描唯一全量历史；合法图片可以迁移到共享 blob，这属于新存储设计，不是当前实现已经具备的能力。预算只作用于本次请求的派生视图，不能写回或裁掉 ContextState 的原素材，也不能因诊断 TTL 删除业务图像。恢复分支、摘要替换、插件启停和请求重试都重新生成该派生视图，不把一次选择结果永久缓存为所有后续请求的图像集合。

重写验收需覆盖 envelope 非法、结果不匹配、图像数量/总字节、倒序选择但正序输出、省略提示、插件停用、模型能力不符、两类 Provider 批次编码、公开视图脱敏、分支/摘要和重复请求。当前已复核 vision.test.ts 与 structured-compaction.test.ts，2026-11-02 本次运行合计 11 项通过；它们覆盖基础读取、匹配附图、脱敏、两类编码和结构化压缩，不证明上述全部边界已有测试，也不证明真实模型端点均可收图。

本部分审阅点：确认每个插件的 owner、输入、持久态、可见入口和保留/修正行为；重点审阅 Goal 批次约束、QQ 授权、纯读取 Inspector，以及 Vision 读图/附图/编码/摘要的不同职责。

## 12 WebUI 服务接口和可见组件

### 12.1 视觉保持的方法

保留当前主 WebUI 与插件 WebUI 的 CSS、主题、public 资源、`index.html` 外观初始化和 CSS 导入次序，以现有 JSX/HTML 标签、顺序、class、尺寸、文案和可访问性名称为基线。主应用样式基线以 `data/archive/legacy-20261103T040538Z/reference/docs/ui-styles.md`、`data/archive/legacy-20261103T040538Z/reference/docs/ui-style-inventory.md`、`data/archive/legacy-20261103T040538Z/reference/docs/ui-themes.md`、`data/archive/legacy-20261103T040538Z/reference/src/web/styles.css` 和 `data/archive/legacy-20261103T040538Z/reference/index.html` 为依据；插件页面同时盘点 `data/archive/legacy-20261103T040538Z/reference/plugins/*/webui` 下的 HTML、JS、CSS、图片与注册入口。状态和网络代码可重写；不能顺便重设计页面。

不得新增 wrapper、合并外观相似却语义不同的控件，或借重写改变工具栏、弹层、设置和移动端布局。“Model More 参数”“移动端 Toolbar More”“插件 Select”和“模型选择菜单”分别验收；样式相似不代表它们可以共用定位、焦点或键盘行为。新增内部状态通过现有 status、notice、详情和错误区域呈现；确有必要的“日志过期/资源忙”文案变化单列，不改变布局。保持主题角色、portal 行为、响应式断点、个人背景图的本地存储范围和跨标签同步语义。

视觉验收使用固定字体、主题、缩放、测试数据和视口，对比主页面与插件 UI 基线；视口尺寸和差异容限由附录 D 给出。覆盖 light、dark、可用插件主题、个人背景、portal、移动侧栏和 More；固定动画与时间字段后比图。DOM/CSS 等价不是截图验证，截图等价也不替代键盘、触屏和焦点验证。

### 12.2 可见组件和输入行为库存

| 编号 | 组件和输入 | 预期行为与状态归属 |
| --- | --- | --- |
| UI01 | AuthGate 初载、token 登录、登出 | 状态未明时等待/可重试，合法会话才进入 App；网络故障不直接认定凭据失效 |
| UI02 | 欢迎/空页新建入口 | 保持创建 Thread、Project 和设置位置；不把 Chat、Host、Container、Remote 的选择合并 |
| UI03 | 独立 Threads 和 Projects 折叠 | 分别保持折叠状态和当前选择，沿用当前侧栏滚动结构 |
| UI04 | 项目列表 Expand、项目展开 | 保持初始五项与每次增加五项、Thread 每页十项的体验；列表缓存不做无限预取 |
| UI05 | 侧栏 Thread 活动排序 | 使用现有最近用户来源消息时间及既有 tie-break，普通刷新或 Agent 状态更新不改变活动含义 |
| UI06 | 项目/Thread 切换 | 旧请求、工具列表、模型响应不能覆盖新选择；列表和快照各自在自己的 owner 内按 generation 对账 |
| UI07 | 新建 Project/Thread 表单 | 校验名称和路径类型；远端填写所选连接和远端路径；创建后固定绑定 |
| UI08 | Thread 转 Project/附加工作区 | 现有入口和确认不变；繁忙、非空目标、冲突和恢复失败明确反馈 |
| UI09 | 标题与 Thread 信息 | 表单草稿本地，保存后服务端持久；自动标题不能覆盖用户改名 |
| UI10 | 归档、恢复、隐藏 | 归档停止整棵子树；恢复仅指定 Thread，不自动恢复全部 Child；隐藏需已归档，不删除历史或工作文件 |
| UI11 | Runtime/Executor 状态及 notice | 分清 Runtime 断连、Executor inactive、连接失败、版本不兼容和正在操作；状态不只靠颜色 |
| UI12 | Toolbar 和 Native Tools | 保持锚点、行密度、badge、刷新/加载/空/错误状态；开面板不为取 schema 拉起容器 |
| UI13 | 工具开关 | 改未来可见面，执行前复核；Project 工具在无 Project 时不能启用，MCP 默认与授权分别呈现 |
| UI14 | Goal/Todo/Memory/Children 弹层 | 位置、大小、滚动和关闭方式保持；数据和动作走第 11 部分契约 |
| UI15 | Pause/Continue/Interrupt | 保留状态对应按钮；仍有活动执行时可 Interrupt，Pausing 不冒充已停 |
| UI16 | Executor Update/Restart 提示 | 打开检查能力和版本；Update 只重开提示，确认才更新；Restart 不清空环境 |
| UI17 | Composer 输入及草稿 | 每 Thread 本地保存未提交草稿；Enter 发、Shift+Enter 换行，IME/229 不提交 |
| UI18 | 消息发送及超时重试 | 空白不发、同 Thread 发送中防重复；运行期间可追加消息；未确认时保留同消息 ID 和草稿 |
| UI19 | Slash 菜单 | 前缀候选、选择填入和独立执行命令保持；命令名后 prose/换行按 rawArgs 保留 |
| UI20 | 模型选择和 More 参数 | 模型/adapter/参数整体草稿和保存；参数不兼容明确提示，不静默套用旧值 |
| UI21 | 时间线和早期历史 | 最新 20 条先显，分页按 recordId/seq 去重；旧页插入维持滚动锚点，非近底部不强制跳动 |
| UI22 | Assistant 流式草稿 | 用 executionId 和 UTF-16 offset 合并，重叠去重；有缺口标未确认，不伪装完整 Canonical |
| UI23 | 模型尝试切换和 Retry | 只切展示不运行新调用；Retry 创建新的受限尝试，后端继续裁决可重试性 |
| UI24 | 推理摘要和工具调用预览 | 临时预览与完整结果分开；失败不能留下可执行的半工具调用 |
| UI25 | Tool Card | 保留统一 card shell、折叠、可读/原始、状态和插件结果区；shell 非零退出码按错误样式显示但 Execution 可以 completed |
| UI26 | Model Input 详情 | 展开才加载，展示实际输入及来源；超期显示 expired 而非空白或从当前状态伪造旧请求 |
| UI27 | compact、rewind、restore | 保留事件卡和确认位置，改变活动路径后完整对账；旧路径仍可浏览 |
| UI28 | Markdown/文件下载 | GFM 和既有修复规则保持，相对文件链接路由到所属 Thread 工作区；保持下载取消向上游传递 |
| UI29 | Settings 导航 | 保持分组、移动页切换、方向键/Enter/Escape、焦点恢复 |
| UI30 | Providers/模型目录设置 | 多实例卡、连接/重连/刷新/断开与掩码信息保持；密钥只提交不读回 |
| UI31 | MCP 设置 | stdio/HTTP 编辑、确认、启动/停止、工具可见默认和错误反馈保持 |
| UI32 | Plugins 设置 | 启停、重载、插件页和模型选择保持；忙碌时拒绝更换 handler，状态不丢 |
| UI33 | General/上下文设置 | 正整数窗口/阈值/保留预算且阈值小于窗口；便捷参数、工具默认折叠保存失败回滚乐观值 |
| UI34 | 外观和背景 | localStorage 主题偏好、IndexedDB 图片，按主题分别保存来源/模糊/overlay；跨标签同步，不冒称跨设备 |
| UI35 | 插件主题不可用 | 临时回退显示但保留偏好，恢复注册后可再选；角色和资源受宿主验证 |
| UI36 | Modal/popover 和滚动条 | 顶层 Escape、IME、点击外部、焦点回归、键盘滚动、触屏可达性保持 |
| UI37 | 移动侧栏/Toolbar More | 维持滚动、菜单不裁切、遮罩/弹层层级及窄通知换行 |
| UI38 | Developer 和错误诊断 | 保留 iframe load/bridge/ready/error 信息与安全错误；支持 operationId 的插件操作可关联，错误不进入普通消息 |
| UI39 | Usage 插件报告/筛选/费率、Composer 用量/TPS 和 Provider 诊断 | 保留插件既有报告页、费率编辑及 Thread 用量摘要；快速切换和乱序结果不串状态；原生 TPS/单次 Provider 诊断单独保持，不混为费用统计 |
| UI40 | 插件宿主视图 | 隐藏 iframe 控制逻辑、宿主渲染树、slot 白名单、同插件 API/命令/页面及有界动作保持 |

有异步请求或可提交操作的组件，逐项标注适用的 idle/loading/success/empty/error/disabled、重复输入、取消和迟到响应；纯展示与静态选择控件只验收实际适用状态，不虚构生命周期。上述库存覆盖主 WebUI 与 `data/archive/legacy-20261103T040538Z/reference/plugins/*/webui` 的现有可见能力；插件页面仍按其既有入口和 DOM/CSS 单独保存基线，不因共用宿主桥接而改布局。

### 12.3 Web 状态 owner 和异步结果规则

Web 层只保留三个逻辑写入者：Session owner 写当前 Thread 的快照、branch、游标和会话 generation；List owner 写 Project/Thread 列表缓存与列表分页；模型 Draft owner 写待 Canonical 接管的模型草稿展示状态。App 组合展示，不另存第二套网络状态或排序结果。浏览器 composer 草稿属于逐 Thread 的本地存储；插件视图状态属于对应插件 UI/宿主桥接，不并入模型 Draft owner。这里的 owner 是逻辑责任边界，不要求每个都实现成独立类。

唯一异步应用规则：每个请求绑定发起时的 owner 和 generation，只有该 owner 仍有效时，其成功或失败结果才能更新该 owner 的状态。切换 Thread、切换插件视图或替换对应请求会推进 generation。取消只用于释放网络、CPU 或句柄，不作为正确性保证；取消未及时生效的旧响应仍由 generation 检查拒绝。已被服务端接纳的命令不会因页面切换而撤销；其结果按原业务实体写入对应列表/会话 owner，但不得覆盖用户当前选择的其它实体。

业务变更冲突使用其领域 owner 的 revision；客户端会话同步只使用 eventCursor；异步显示所有权只使用 generation。不要增加含义重叠的通用 snapshotRevision。

### 12.4 快照和事件同步

以下为重写协议目标；当前旧接口/事件不提供完整保证。每个查询快照在同一读取边界返回展示数据、该数据所用领域 revisions、当前 branch 和 notification eventCursor。eventCursor 绑定 journalId 与通知 sequence；日志重置/状态恢复更换 journalId，旧 cursor 统一 resync。它不等于 Canonical record seq，领域 revision 也只用于对应 owner 的写入冲突；具体编码和状态实例范围见配套契约。

客户端只使用一条同步路径：先取得快照和 cursor，再从该 cursor 订阅有限 NotificationJournal；服务端按序补放 cursor 之后的通知，发出 live 水位后进入实时推送。Outbox 到 NotificationJournal 的提交边界、连续水位和回收条件见第 3 部分；Journal 保留窗口和上限见第 10 部分。Journal 是事件补放数据，不是第二份业务状态，也不因客户端在线与否阻止 Outbox 回收。

过滤订阅必须携带服务端 watermark，以区分合法过滤和丢事件。除已声明的过滤 watermark 外，过期 cursor、序号缺口、branch/revision 不一致、客户端或服务端慢队列超限统一进入 `resync_required`；具体 reason 仅用于诊断，不改变恢复动作。客户端保留未提交 composer 草稿，重新取快照和新 cursor，再重新订阅。不得靠浏览器在快照请求期间另存一份事件暂存数组，也不得由局部事件自行更改工具结局。

同一 generation 内的旧快照、旧事件响应都不得覆盖新选择；generation 失效后的迟到事件直接丢弃。服务端慢客户端达到预算后发送 resync 通知并关闭连接，不能无限排队或拖住 Runtime 关闭。错误重试、退避和队列/事件预算由附录 D 给出，不添加第二套 per-component 恢复循环。

### 12.5 三种草稿及其交接

草稿分为三个互不混用的域：

1. **Composer 草稿：**浏览器逐 Thread 本地保存未提交用户文本。消息提交未确认时复用同一消息 ID；网络断开、版本刷新或快照重取不能清掉未提交文本。
2. **模型输出草稿：**Runtime 按 executionId 持有有限可恢复缓冲，Web Draft owner 只维护展示和消费位置。Web 协议 offset 使用 UTF-16 单元；重复重叠片段去重，缺口/不匹配显示未确认并按原 execution 请求补放。与活动路径匹配的 Canonical Assistant/终态已可见后才撤下草稿。缓冲过期或 Runtime 重启后标记 gap/unavailable，不重新调用模型。
3. **Executor 原始输出：**Executor ledger 按字节 offset 管理，不能复用模型草稿的 UTF-16 索引。超出保留窗口时显式返回 gap/过期信息；业务结果和工具结局以持久交接状态为准。

失败的部分模型文字不能伪装成普通 Assistant；三类草稿的所有权、单位、预算和恢复语义独立定义。Emoji、分段边界、重复/重叠、缺口、branch 切换、Runtime/Executor 重启和 Canonical 交接均纳入验收。

### 12.6 HTTP 认证和错误

保留当前单用户 Cookie 会话：非回环必须配置足够长度 token；HttpOnly、SameSite、HTTPS Secure、会话撤销与 token 更换失效语义保持。插件静态 UI 是不含秘密的发布资源，状态 API 需要认证；插件写入另验证同源，插件 frame 只能请求自身能力。

公共入口统一验证 DTO 的对象形状、字符串/数组/长度、游标、有限数字、枚举和状态前置条件。明确 DomainError 映射为稳定安全 code/status；未知异常不返回任意 message/cause。Secret、工作区内部路径和上游正文按授权决定，不能因排错新接口泄漏。

保留旧成功 DTO 和主要路由作为现有 UI 的应用门面，新增内部协议字段通过单一适配层转换。内部 StateStore 不继续复制旧 SQLite 格式；一次迁移后不得在每个 handler 保留新旧双写分支。旧客户端不兼容时明确拒绝不支持的命令并给出可识别的刷新提示，不能悄悄丢弃其命令或未提交草稿。

### 12.7 客户端、Runtime、插件 UI 和 Agent 版本

Web 客户端、Runtime HTTP/WS、各插件 UI/bridge 和 Executor Agent 各自声明 build/version 与协议能力；它们独立协商，不建立要求所有组件同时升级的全局 release epoch。HTTP/WS 通过现有信息/连接门面协商：能力足够时走对应兼容适配器；不支持的命令或协议明确拒绝，并使用该客户端可识别的错误/notice 路径提示更新。旧版 decoder 未识别新事件时，不依赖它理解新的 event type 才能获得刷新提示。

Web-only 发布只切换 Web 资源，不重启 Runtime。插件 UI 发布按插件资源版本和 bridge 能力独立管理；Agent 更新按远端 Agent 能力/ledger 协议独立管理，不为发布 Web 或插件 UI 强制同步重启。涉及共享 Runtime API/事件语义时，先确认已部署 Runtime 能提供该能力；不满足则 Web 使用兼容行为或明确拒绝，不把未部署能力当成已存在。

发布资源只在当前版本、显式回滚版本或尚在承诺兼容期的客户端/插件引用时受保护。兼容截止时撤销对应 API/WS/bridge 兼容并解除该版本资源引用，随后才回收整套 release；在线页面或租约不无限延长截止。过期资源返回明确 version-expired 结果，不回落到 `index.html` 造成脚本解析错误。已打开页面通过兼容提示刷新；刷新保留浏览器 composer 草稿。资源数量、大小、保留期和回收阈值引用附录 D；核心规则是先解除兼容/回滚引用、再整版回收，不逐文件提前删除懒加载资源。

迁移、回滚和发布按第 13 部分执行：组件版本独立，但数据库/Agent ledger/资源之间的恢复依赖必须作为同一受保护回滚集合核验；这不要求它们每次同时升级。第 13 部分应复用这里的兼容期限和资源引用术语，不另造发布 epoch 或第二套清理判据。

本部分审阅点：确认 UI01–UI40 与主/插件 WebUI 视觉基线覆盖足够；确认异步应用只有 owner/generation 一条规则，快照同步只有 cursor/journal 一条路径，草稿单位按生产者区分，版本与资源按组件兼容和实际引用管理；数字预算及视口建议见附录 D。

## 13 归档、实施和验收

### 13.1 旧数据归档与新格式恢复

用户于 2026-11-03 明确取消旧数据格式兼容及迁移。旧受管源码保留在 `data/archive/legacy-20261103T040538Z/reference/`，旧运行数据生成私有一致性归档；不导入旧 Thread、权限、Provider、Executor ledger 或插件记录。原工作目录与容器卷保留，新实现使用独立的新格式数据根。浏览器本地主题、背景和 composer 草稿继续使用原 UI 的 key；这些偏好不构成旧后端数据库兼容。

新格式自身必须支持普通重启、离线备份和隔离恢复。备份取得与 Runtime/Agent 相同的 owner lock，拒绝活动写者，包含本地数据库、内容素材、加密密钥和新数据根内部的 Agent/环境状态；外部工作区和独立 Remote Agent 不在归档保证内。清单校验摘要、权限和符号链接边界，目标已存在时拒绝覆盖。

恢复保持安装 ID 以保留业务素材引用，但产生新的 Runtime recoveryEpoch 和 journalId。恢复前的命令不得通过新实例接纳，旧通知游标必须 resync；通知 Outbox 不作为重新推进业务的依据。恢复隔离 marker 与数据库元数据必须一致，缺失一边或被修改时拒绝启动。

Runtime 在启动恢复前由自身 owner 将恢复的 Thread 暂停，取消自动推进意图；未确认的模型结果保留 unknown，未确认工具批次及含 unknown effect 的终结批次继续阻塞，不能自动重投。无未知批次的 Thread 可以在用户显式 Continue 后处理待办；新建 Thread 使用新实例。对已证明 partial/none/observed 的结果不改写为 unknown。独立工作区、远端 Agent 与容器的实际状态仍需分别核对，不能从旧快照推断副作用已回滚。

Agent 工件按独立版本、摘要和受保护 current/rollback 指针更新；Web-only 构建不隐式重启 Agent。归档、构建及临时验证不等同于生产发布，也不自动删除旧库、原文件或容器卷。具体操作以 `EXECUTOR_RELEASE_OPERATIONS.md` 为准。

### 13.2 实施切片

| 阶段 | 可独立审阅的结果 | 进入下一阶段条件 |
| --- | --- | --- |
| P0 | 行为库存、视觉基线、协议样本、关键历史回归 | 本设计相应部分获审阅，基线证据可重复 |
| P1 | StateStore/业务历史/receipts/Outbox/预算骨架 | 原子性、存储失败和清理保护测试通过 |
| P2 | 通用 Agent 协议、回执和输出、连接与生命周期 | 多端共用、丢 ACK、重启、空闲和去重回收闭环 |
| P3 | 持久 ContextState、Thread 调度、统一模型服务 | 热路径不扫全历史，批次/消息/分支/摘要竞态通过 |
| P4 | 内置插件和 MCP/QQ 能力迁移 | 每项输入矩阵通过，无权限旁路/读取副作用 |
| P5 | Web 会话/列表/草稿适配 | 旧视觉及 UI01–UI40 行为通过，未新增布局变化 |
| P6 | 全量迁移、故障注入和长期资源试验 | 数据保持、资源平台、恢复及回滚证据齐全 |
| P7 | 受控环境试用和正式发布计划 | 用户审阅发布结果，单独授权正式切换 |

已经确定契约的独立实现任务可以交给 Luna 并行；高风险数据/执行路径由新的代理做独立 review。主协调者负责设计、接口整合和最终验证。不能让多个代理同时改同一 owner 或同时运行全量测试、迁移或部署。

### 13.3 语义和故障验收矩阵

| 编号 | 必须覆盖的情境 | 通过条件 |
| --- | --- | --- |
| A01 | 同 messageId 同/不同内容、双击、丢应答 | 同请求只消费一次，异请求 conflict |
| A02 | 同 Thread 并发唤醒、重启和迟到回调 | 至多一个主步骤 owner，旧 epoch 不能提交 |
| A03 | Pause 在模型/批次中到达 | 当前步骤收尾，下一模型不开始，消息仍保存 |
| A04 | Interrupt、Continue 和新消息竞态 | 不重跑中断工作，新输入不丢，真实结局明确 |
| A05 | 并行工具乱序/部分失败/审批等待 | 固定成员、并发、全部终态才闭合，不擅自回滚 |
| A06 | 模型流失败、上游 AbortError、限额、空完成 | 无部分 Assistant，无热重试，合法空结果保留 |
| A07 | Model Retry 后已有较新工作 | 拒绝旧边界重做，原尝试保留 |
| A08 | 结果提交任意写入点故障 | 事务全成或全退，不 ACK 未保存结果，不重跑工具 |
| A09 | Executor 接纳前/后断连、丢 POST ACK | 查原身份，unknown 不转新调用 |
| A10 | Agent 在副作用前/后崩溃 | 有接纳证据，最后输出水位明确，不声称无副作用 |
| A11 | 两客户端并发 resume、query 和 interrupt | 只有一个启动 claim，GET 无副作用 |
| A12 | terminal ACK 丢失/重复/冲突 digest | 同 ACK 幂等，冲突不释放载荷 |
| A13 | producer 序号重复/乱序/缺口/取消、明细回收、槽复用和备份恢复 | 接纳水位原子推进，旧 seq/epoch 永不重新接纳，槽及未交接回执有界 |
| A14 | 多 Runtime/Thread/插件共享环境，旧租约释放延迟、Runtime 退出 | 同一租约规则；不撤销别人的引用，工具在本地续租，终态未 ACK 仅保护存储 |
| A15 | idle/wake/start 和 draining 同时到达 | fence 有单一胜者，新工具拒绝可重试，不丢任务 |
| A16 | Runtime 退出而外部工具继续；终态未 ACK 后环境停止 | 本地执行租约保持任务，启动先恢复来源；有界结果恢复可唤醒原环境并交接，不重跑工具 |
| A17 | 接纳后长期 pending、启动与等待到期竞争、长任务、取消不响应、离线未 ACK | 未启动期限只终结仍 pending；有 deadline/容量和 intervention_required，不无限保活、增长或静默删除 |
| A18 | update/restart/attach 与活动工作竞态 | 忙碌拒绝，journal 恢复，工作目录/ledger 不丢 |
| A19 | 固定工作集上反复模型请求 | 热路径只读当前态，不按全历史长度线性重建 |
| A20 | 用户/Child/QQ 消息穿插工具批次和摘要 | inbox 水位、闭合结构、消息顺序和后缀全部正确 |
| A21 | projection 预览、Inspector 读取 | 无付费模型、持久写或生命周期副作用 |
| A22 | 摘要成功后提交冲突/重启/重复通知 | 复用结果或拒绝，不重复付费，不应用迟到摘要 |
| A23 | Runtime compact 包含 warm summaries | 输入和来源闭包可核对，原始证据可查 |
| A24 | rewind/restore 和最新插件状态 | 分支内容不串，当前背景和历史来源明确区分 |
| A25 | 模型、adapter、endpoint、凭据修改 | 在途目标和授权不漂移，不静默 fallback |
| A26 | 全工具非法类型、额外字段、schema 方言和大结果 | 运行前明确拒绝，无副作用，错误安全 |
| A27 | Goal/Todo 编辑与 continuation/pause 竞争 | 用户控制优先，revision 不覆盖，exclusive 调用集有效 |
| A28 | 权限、Child、Auto-review、QQ、MCP | 精确授权，无新入口旁路，审核失败不自动 allow |
| A29 | 记忆来源失效、opt-out、scope 和替代 | 不越界、不伪造来源，手工/自动写区别明确 |
| A30 | 插件加载失败/忙时重载/重复边界/语义配置变更 | 无半注册；同语义重载复用回执，变化不静默复用不兼容结果或重复收费，引用和租约释放 |
| A31 | MCP stdio 确认变更、私网和跨站 token | 确认绑定有效目标，敏感数据不外发 |
| A32 | 审计/Outbox/磁盘满/无限输出 | 新工作背压，预留控制能力允许结算/取消/释放，不假确认、不无限缓存 |
| A33 | 日志/缓存/旧 release 自动清理 | 当前态、历史、未 ACK、工作卷和回滚引用不受影响 |
| A34 | 快照内插事件、通知 journal 清理、过期游标、慢客户端、旧客户端和懒加载 | 一致水位、重放或 resync；受控刷新，不误删兼容资源或丢草稿 |
| A35 | Thread 快速切换和各种迟到成功/失败 | 列表、工具、模型、Provider 诊断、插件统计、notice 不串作用域 |
| A36 | 草稿重复/重叠/emoji/缺口/rewind | 不重复、不提前隐藏、不把失败草稿当事实 |
| A37 | UI01–UI40 桌面与移动状态 | 操作与布局基线通过，差异逐项审阅 |
| A38 | 故障、导出、上游回显合成 token | 日志/历史/错误/模型输入均不泄漏框架凭据 |
| A39 | 旧库迁移、重复迁移和回滚 | ID/seq/分支/工作目录/选择/权限保持，不执行原副作用 |
| A40 | 固定业务量持续运行和模拟多日清理 | 非业务资源回落预算，统计包括 SQLite/WAL/容器/helper/文件 |

验收按纯领域、存储事务、协议契约、故障注入、受控 Runtime 集成、浏览器交互/视觉和长期资源测试分层。测试使用临时 DB/工作区/本机模拟 Provider，真实模型、真实账户和生产发布另行授权。明确列出环境限制和基线失败，不能删测试或把未运行检查写成通过。

### 13.4 防止再次积累技术债

每个 owner 必须有输入/输出/状态/错误/清理契约；公共接口的变化先改契约和行为矩阵。新增行为要说明来源、唯一 writer、事务边界、幂等身份、取消、崩溃、权限和保留政策。模块抽取不能公开整个 Runtime 或用任意类型绕过所有权。

没有真实生命周期或可替换边界的代码不额外拆多层空壳；有独立副作用的代码不能只靠 UI 布尔值串接。新增边界案例先用 G1–G6、领域规则及类型策略推导，不另设特例状态；预算数值只在附录 D 维护。兼容代码只留在一次迁移或明确版本门面，有退出条件。所有新 timer/map/cache/订阅指定释放者和上限，新数据说明业务类别及引用关系。

完成一部分先做该部分的输入矩阵与故障验收，再整合；不得因为整体重写而一次性合入无法审阅的所有模块。设计偏离在审阅记录里写明理由、影响和替代，不把实现者临时选择悄悄升级为产品语义。

本部分审阅点：确认一次迁移路线、实施切片、验收矩阵和发布独立授权；批准设计不等于确认测试已经通过。

### 13.5 入口 组装 构建和运维组件

这些组件也是重写范围；不能只重写主循环而继续依赖隐式启动副作用或无法回退的发布脚本。

| 组件 | 保留的职责与输入 | 重写契约与注意 |
| --- | --- | --- |
| Runtime 启动入口 | start-runtime.sh 可给一个非空 bind address；服务读取 PICO_HOST/PICO_PORT、DB、插件目录和生产模式配置 | 先校验配置/路径/端口/认证，再取得 DB owner、迁移与恢复状态、注册依赖，最后开放就绪；失败逆序释放已经取得的句柄，不遗留监听器或后台任务 |
| 服务组装 | server.ts 当前组装 Store、Cookie sessions、Runtime、HTTP/WS、开发 Vite 或生产静态资源 | 新入口只负责组装；配置对象一次解析后注入 owner，模块不自行多次读取可漂移环境变量；health 区分 liveness、readiness 和 draining，启动失败不伪报 ready |
| Agent 启动入口 | start-executor.sh 与 agent.ts 使用同一 Agent bundle；host/port/token、workspaceRoot、filesystemMode、ledgerPath、版本、supervised 和 idle 配置 | 明确协商环境能力，拒绝无效配置；先恢复 ledger/authority、核对进程并重建 execution 来源，再允许接单和 idle 判断；update/idle/signal 共用关闭规则 |
| 兼容配置导入 | PICO_MODEL_BASE_URL/API_KEY/MODEL、旧偏好和 disabled 插件配置 | 只在明确的初始化/一次迁移端口读取，建立真实 Provider/Selection/Plugin 状态；已持久选择不会在每次启动被环境默认覆盖。公开诊断只显示配置来源和掩码，不导出秘密 |
| 数据与凭据路径 | PICO_DB_PATH、独立 OAuth 路径和 Agent ledger 路径；用户自选 plugin directory | 规范化后冻结，验证可写/锁和 owner；外部插件目录不得默认为被内置部署器覆盖。OAuth 路径默认值和现有数据位置通过迁移兼容，不能因更换 cwd 丢账户 |
| 主构建 | TypeScript Runtime、通用 Executor bundle、主 WebUI；Node 内置/外部模块和版本约束 | 产物 manifest 记录源内容摘要、协议/schema、依赖锁和 bundle digest；构建不接触在线 DB，不自动发布或启动容器。开发按需打包缓存有大小、失败重试和临时文件清理 |
| 插件构建 | Runtime entrypoint 和 WebUI entrypoint 分开；部分 WebUI 是原生 JS/HTML，部分经 Vite | 不遗漏未在 src/web 的插件页面；注册契约与 manifest 一致，发布包含主题图片/品牌资源。通用 Agent 只加载明确 Executor entrypoint，不能附带 Runtime 业务状态 |
| 发布规划 | deploy:plan、显式 full/web/plugin-ui/checks 范围，源内容对比包含未提交/未跟踪源文件 | plan 纯读取；未知路径和范围外变化列出且不自动扩大发布范围。文档变更不触发产品发布；Web-only 不重启 Runtime；共享协议变更必须包含兼容 Runtime |
| 构建隔离与目标确认 | 项目部署锁、独立 snapshot、依赖校验、监听 PID/startTime、工件基线 | 不在用户工作树覆盖构建结果；部署锁有进程身份。先构建/校验/准备工件，再检查凭据与托管能力；阻塞发生在停服务前，不能停后再发现无法恢复 |
| Runtime 切换 | 持久 draining 命令提供接纳屏障，随后等受控边界；外部执行按生命周期契约存续 | 明确区别当前仅轮询 API idle 的不足与新原子 drain；超时不默认强杀。独立管理的容器/helper 不被 Runtime cgroup 退出连带杀死，替换进程校验 token、workspace、插件和 health |
| 静态发布与回滚 | immutable release、原子入口切换、HTTP hash/content-type 校验、故障恢复 journal | 主 UI 和插件 UI 各有版本基线；第 12.7 节约束懒加载和退役。普通 build 不覆盖 live 发布；失败恢复原入口/工件，未健康不写成功 baseline |
| 运维记录 | 本次新增的可靠审计与进程外启动/失败日志 | Runtime 未启动时也能定位启动失败；部署和 detached launcher 日志必须限额轮转并归入主机诊断总预算，不继续无限 append /tmp 日志；systemd journal 记录 retention 归属 |

现有实现所依赖的 systemd unit reference、凭据内存交接、Podman helper cgroup 转移、PID startTime 复核和回滚备份不应因“代码更简洁”被删掉。新平台适配器可替换机制，但须证明同一保护成立；本设计不宣称 Windows/macOS 已具备 Linux 的托管能力。生产地址、实际 token 和当前容器运行快照不是设计常量。

这一小节随第 13 部分审阅；涉及执行与资源的条款同时受第 7–10 部分约束。

## 附录 A 设计依据和历史修复

### A.1 依据的优先级

本次用户固定要求优先；审阅确认后的新设计决定目标契约；当前源码和测试表达旧行为；可解析提交的 diff 用于恢复改变原因；旧设计讨论解释意图但不能覆盖较新的实现和本次要求。历史提交中的测试结果不等于重写版本已经验收。

当前基线是本地 checkout 的 7ec6308，不以远端分支位置替代。旧文档有历史改写前的 commit ID；下面仅使用本仓库已核对的提交前缀，不复制旧文档中无法对应的 hash。

### A.2 当前源码锚点

| 职责 | 源码和关键符号 | 旧行为证据 |
| --- | --- | --- |
| 领域和公开传输 | [types](../data/archive/legacy-20261103T040538Z/reference/src/core/types.ts)、[runtime contracts](../data/archive/legacy-20261103T040538Z/reference/src/contracts/runtime.ts)、[events](../data/archive/legacy-20261103T040538Z/reference/src/contracts/runtime-events.ts)、[validation](../data/archive/legacy-20261103T040538Z/reference/src/contracts/runtime-validation.ts) | Thread/Execution 枚举、snapshot、草稿和边界 decoder |
| 存储 | [Store](../data/archive/legacy-20261103T040538Z/reference/src/core/store.ts)：transaction、appendCanonical、commitModelStep、setPluginState、rebuildWorkflowViews | append-only、事务、诊断 best effort 和全状态 workflow 副本 |
| 主循环 | [Runtime](../data/archive/legacy-20261103T040538Z/reference/src/runtime/runtime.ts)：startLoop、performStep、runModelStep、runToolBatch、interrupt | 单循环、并发批次、暂停和恢复 |
| 上下文 | [ContextState](../data/archive/legacy-20261103T040538Z/reference/src/runtime/context-state.ts)、[Canonical projection](../data/archive/legacy-20261103T040538Z/reference/src/contracts/canonical-projection.ts)、[compaction](../data/archive/legacy-20261103T040538Z/reference/src/runtime/compaction-coordinator.ts) | 当前缓存仍从历史构造，分支、结构压缩和 CAS |
| 计量和来源 | [token accounting](../data/archive/legacy-20261103T040538Z/reference/src/runtime/context-token-accounting.ts)、[token history](../data/archive/legacy-20261103T040538Z/reference/src/runtime/context-token-history.ts)、[summary evidence](../data/archive/legacy-20261103T040538Z/reference/src/runtime/context-summary-evidence.ts) | 观测用量身份、严格增量和通用来源证据 |
| 模型 | [catalog](../data/archive/legacy-20261103T040538Z/reference/src/model-catalog/catalog.ts)、[transport](../data/archive/legacy-20261103T040538Z/reference/src/runtime/model-transport.ts)、[Chat](../data/archive/legacy-20261103T040538Z/reference/src/runtime/model.ts)、[Responses](../data/archive/legacy-20261103T040538Z/reference/src/runtime/responses-model.ts) | 实例选择、冻结、协议解析和物理尝试 |
| 工具和分发 | [catalog](../data/archive/legacy-20261103T040538Z/reference/src/tools/catalog.ts)、[tool surface](../data/archive/legacy-20261103T040538Z/reference/src/runtime/tool-surface.ts)、[tool contexts](../data/archive/legacy-20261103T040538Z/reference/src/executor/tool-context.ts) | source/target 分离、碰撞和 Executor 无 Thread |
| Agent 协议 | [server](../data/archive/legacy-20261103T040538Z/reference/src/executor/remote-server.ts)、[client](../data/archive/legacy-20261103T040538Z/reference/src/executor/remote-executor.ts)、[ledger](../data/archive/legacy-20261103T040538Z/reference/src/executor/remote-ledger.ts) | 持久接纳、GET 恢复 pending、未知提交与保守恢复 |
| 生命周期 | [activity](../data/archive/legacy-20261103T040538Z/reference/src/runtime/executor-activity.ts)、[Host](../data/archive/legacy-20261103T040538Z/reference/src/executor/host-executor.ts)、[Container](../data/archive/legacy-20261103T040538Z/reference/src/executor/container-executor.ts)、[supervisor](../data/archive/legacy-20261103T040538Z/reference/src/executor/container-supervisor.mjs) | 多租约、idle stop、更新和托管差异 |
| 环境迁移 | [workspace coordinator](../data/archive/legacy-20261103T040538Z/reference/src/runtime/workspace-coordinator.ts)、[legacy update](../data/archive/legacy-20261103T040538Z/reference/src/executor/legacy-container-update.ts) | 锁、采用容器、暂存复制、journal 和回滚 |
| 工具实现 | [tools](../data/archive/legacy-20261103T040538Z/reference/src/executor/tools.ts)、[limits](../data/archive/legacy-20261103T040538Z/reference/src/executor/tool-limits.ts)、[download](../data/archive/legacy-20261103T040538Z/reference/src/executor/workspace-file.ts) | 文件/图片/搜索/patch/shell 限额及真实路径保护 |
| 插件平台 | [Host](../data/archive/legacy-20261103T040538Z/reference/src/plugins/host.ts)、[services](../data/archive/legacy-20261103T040538Z/reference/src/plugins/services.ts)、[pipeline](../data/archive/legacy-20261103T040538Z/reference/src/core/pipeline.ts)、[plugin guide](../data/archive/legacy-20261103T040538Z/reference/plugins/README.md) | owner、激活残留、能力、五阶段和动态入口 |
| 全部插件 | [plugin sources](../data/archive/legacy-20261103T040538Z/reference/src/plugins)、[plugin packages](../data/archive/legacy-20261103T040538Z/reference/plugins) | 第 11 部分按功能逐项对应 |
| Vision 全链路 | [projection](../data/archive/legacy-20261103T040538Z/reference/src/plugins/vision.ts)、[multimodal contract](../data/archive/legacy-20261103T040538Z/reference/src/contracts/multimodal.ts)、[vision tests](../data/archive/legacy-20261103T040538Z/reference/src/plugins/vision/test/vision.test.ts)、[structured compaction tests](../data/archive/legacy-20261103T040538Z/reference/test/structured-compaction.test.ts)、[Tool Card](../data/archive/legacy-20261103T040538Z/reference/src/web/tool-card.tsx) | Executor 读图、投影附图、Provider 编码和公开元数据展示分开，第 11.8 节记录当前边界 |
| 插件可见统计 | [Usage registration](../data/archive/legacy-20261103T040538Z/reference/src/plugins/usage.ts)、[Usage UI](../data/archive/legacy-20261103T040538Z/reference/plugins/pico.usage/webui/usage.js) | 报告/筛选/费率及 composer 统计贡献，不能因不在 src/web 就遗漏 |
| 入口和构建 | [Runtime launcher](../data/archive/legacy-20261103T040538Z/reference/scripts/start-runtime.sh)、[Executor launcher](../data/archive/legacy-20261103T040538Z/reference/scripts/start-executor.sh)、[Agent main](../data/archive/legacy-20261103T040538Z/reference/src/executor/agent.ts)、[plugin build](../data/archive/legacy-20261103T040538Z/reference/scripts/build-plugins.mjs)、[bundle](../data/archive/legacy-20261103T040538Z/reference/src/executor/bundle.ts)、[package](../data/archive/legacy-20261103T040538Z/reference/package.json) | 配置、supervised/idle、构建与启动相分离 |
| 发布组件 | [deploy](../data/archive/legacy-20261103T040538Z/reference/scripts/deploy-production.mjs)、[manifest](../data/archive/legacy-20261103T040538Z/reference/scripts/deploy/manifest.mjs)、[rules](../data/archive/legacy-20261103T040538Z/reference/scripts/deploy/rules.mjs)、[web publication](../data/archive/legacy-20261103T040538Z/reference/scripts/deploy/publish-web.mjs) | 显式范围、内容基线、隔离快照、版本入口与回退 |
| Server/auth | [server](../data/archive/legacy-20261103T040538Z/reference/src/server.ts)、[auth](../data/archive/legacy-20261103T040538Z/reference/src/server-auth.ts)、[errors](../data/archive/legacy-20261103T040538Z/reference/src/server-errors.ts) | HTTP、Cookie、WebSocket、插件同源和安全错误 |
| 前端会话 | [App](../data/archive/legacy-20261103T040538Z/reference/src/web/App.tsx)、[session coordinator](../data/archive/legacy-20261103T040538Z/reference/src/web/thread-session-coordinator.ts)、[session hook](../data/archive/legacy-20261103T040538Z/reference/src/web/use-thread-session.ts)、[lists hook](../data/archive/legacy-20261103T040538Z/reference/src/web/use-thread-lists.ts) | 快照事件竞态、列表原子更新和迟到请求 |
| 前端草稿 | [draft buffer](../data/archive/legacy-20261103T040538Z/reference/src/runtime/model-draft-buffer.ts)、[draft store](../data/archive/legacy-20261103T040538Z/reference/src/web/assistant-drafts-store.ts)、[handoff](../data/archive/legacy-20261103T040538Z/reference/src/web/assistant-draft-handoff.ts)、[history pages](../data/archive/legacy-20261103T040538Z/reference/src/web/history-pages.ts) | offset、gap、Canonical 交接与分页 |
| 前端视图 | [model selection](../data/archive/legacy-20261103T040538Z/reference/src/web/model-selection.tsx)、[tool card](../data/archive/legacy-20261103T040538Z/reference/src/web/tool-card.tsx)、[plugin view](../data/archive/legacy-20261103T040538Z/reference/src/web/plugin-web-view.tsx)、[UI protocol](../data/archive/legacy-20261103T040538Z/reference/src/plugins/ui-protocol.ts) | 模型参数、工具卡和受限宿主组件树 |
| 样式和外观 | [styles](../data/archive/legacy-20261103T040538Z/reference/src/web/styles.css)、[style inventory](../data/archive/legacy-20261103T040538Z/reference/docs/ui-style-inventory.md)、[style order](../data/archive/legacy-20261103T040538Z/reference/docs/ui-styles.md)、[themes](../data/archive/legacy-20261103T040538Z/reference/docs/ui-themes.md) | 原视觉、级联、语义控件差异和本地背景 |
| 构建部署 | [package scripts](../data/archive/legacy-20261103T040538Z/reference/package.json)、[deploy](../data/archive/legacy-20261103T040538Z/reference/scripts/deploy-production.mjs)、[deploy helpers](../data/archive/legacy-20261103T040538Z/reference/scripts/deploy)、[production flow](../data/archive/legacy-20261103T040538Z/reference/docs/production-deployment.md) | 显式范围、版本资源、凭据交接、systemd 和回滚 |

### A.3 历史修改与必须防止的回归

| 提交 | 改动还原的意图 | 本设计落点 |
| --- | --- | --- |
| e718281 | 容器丢 ACK 时保留可能运行的状态 | 7.5 未知提交不能伪终结 |
| 1d098c1 | 持久 claim/result 避免同身份重跑副作用 | 7.4/7.6 接纳、claim 和回执 |
| 5cc01c6 | 用 PID 和开始时间辨别 shell 进程，避免 PID 复用 | 7.7 受管工具身份 |
| 56e76ee | Runtime 退出与 Container 在途任务分离 | 4.5/8.4 统一关闭与外部托管 |
| f28d2dc | pending interrupt 和提交竞态不能乱终结 | 4.3/7.5 中断和不确定性 |
| 517f03d | 传输恢复有界，按原执行身份查结局 | 7.5 连接恢复预算 |
| ef512ac | 从容器专用 runner 转统一 standalone Agent | 2/7 保持多端通用执行内核 |
| 79a3784 | 活动租约、安全恢复、supervisor 与旧容器更新 journal | 8 活动屏障和一次迁移 |
| a3b8ed1 | Host 启动输出被丢弃导致失败无法排查 | 9 统一可靠记录，不只一份启动 stdout |
| a1b3fe7 | 无 Project Thread 需要独立持久工作区 | 8.6/10 禁把独立卷当缓存 |
| ba096e4 | 工作区附加复制独立内容，冲突拒绝 | 8.6/13 迁移文件保护 |
| b36a24a | Thread 树转 Project 后沿用已采用容器和账本 | 8.6 固定环境与 ledger 连续性 |
| 97a0190 | 引入每 Thread 上下文队列和结构化 compact | 5 从内存缓存升级持久当前态 |
| 758759d | compact 等待期间新消息必须保留原文尾部 | 5.3 suffix rebase 和 A20 |
| eda089b | 当前最终投影计量与替换证据不能用过期估计冒充 | 5.7 身份绑定计量 |
| c80807a | compact 优先最近兼容请求 input 加 output 预算 | 5.7 预算次序和失效规则 |
| 54a464b | 通用 transition/summary 证据替代 Rolling 私有特判 | 2.4/5 通用 proposal 和来源 |
| e3ecb00 | 工具路由必须独立于可丢诊断恢复 | 3/7 路由回执为持久状态 |
| 859f614 | Thread 插件初始化必须和创建原子 | 3.3 创建事务 |
| 00056de | MCP config/secret 不能各自成功形成半状态 | 3.3/11.7 配置原子性 |
| 56146ed | Goal checkpoint 显式 continue/block/complete | 11.2 目标和完成语义 |
| fa62e94 | Todo 收敛为 revision 编辑批次及 phase/task | 11.2 并发计划编辑 |
| 436ef3f | Todo 指引不能造成不稳定上下文/cache 前缀 | 5.4/11.2 静态指引和显式读取 |
| 42e3cba | 协作能力扩展，复用普通 Thread 和消息 | 11.3 协作输入契约 |
| 2cfbebe | history 工具结果过大、重复回放导致上下文膨胀 | 11.3 PAGE/CHUNK 和一次投影 |
| c482994 | 插件调用模型必须显式声明 | 6/11.1 模型能力和受控调用 |
| e45ea44 | 调用解释是未验证声明，不能作为授权 | 11.4 permission_reason |
| 83e583a | MCP 默认授权和父面板 Child approvals | 11.4 默认/一次/子审核分开 |
| c3c6c33 | Child 权限仅在匹配环境继承 | 11.4 创建与独立后续配置 |
| ac133b0 | Rolling 使用模型 round 与独立消息 capsule | 5.5/11.5 分段语义 |
| e49fd2f | 经济数据不足时不能隐式付费摘要或声称收益 | 5.5/5.7/11.5 经济门 |
| 51248e0、57edd35、cbca22c | Provider 多实例、Thread 显式选择、协议共享传输 | 6 模型三种身份和统一路径 |
| 088a884、7947638、2d3f8ca、e22530e | 会话竞态、列表原子更新、请求集中与边界验证 | 12.3/12.4 单一客户端 owner |
| 597c743、4013e2c | 快速最近历史页和诊断不混普通 timeline | 12.2 UI21/UI26 和当前态查询 |
| c4006ba、888b6cf、0c83d0c | 草稿续传、历史追上前保留、rewind 后交接 | 12.5 草稿与 Canonical 分离 |
| 177c21a、a9e88e2 | 移动 Toolbar/侧栏层级和通知换行 | UI11/UI37 与视觉回归 |
| dc890a8、bfc1f1f | 侧栏分组、活动排序和项目分页 | UI03/UI04/UI05 |
| 08a8f65、b4d2490 | 插件主题、按主题背景与浏览器持久 | UI34/UI35 与本地范围 |
| c034a4f、de8507f、f541523、03703aa | 按工作区事务、压缩协调、目录端口和工具上下文拆边界 | 2 所有权与依赖规则 |
| 7ec6308 | 记录行为保持重构的验收范围和未验证边界 | 13 分层证据，不把源码等价冒称像素验收 |

### A.4 旧设计与新契约的关系

[核心意图 v5](../data/archive/legacy-20261103T040538Z/reference/design-docs/Agent_Harness_核心架构与设计意图记录_v5.md)和[实现锚点](../data/archive/legacy-20261103T040538Z/reference/design-docs/IMPLEMENTATION_GUARDRAILS_设计哲学与实现锚点.md)提供 Thread、消息、并发和边界的理由。[执行与事实设计](../data/archive/legacy-20261103T040538Z/reference/design-docs/REFACTOR_执行与事实边界_v1.md)明确旧事实/诊断区别；本次增强可靠审计，但不把可清理日志升级为唯一恢复来源。[状态队列设计](../data/archive/legacy-20261103T040538Z/reference/design-docs/CONTEXT_PIPELINE_状态队列与结构化压缩设计_v1.md)最后一节承认进程内投影、Rolling 写入未统一事务；第 5 部分补完这类目标。

[模型目录设计](../data/archive/legacy-20261103T040538Z/reference/design-docs/REFACTOR_模型配置与统一请求路径_v1.md)的显式选择和统一执行保留。[Rolling 设计](../data/archive/legacy-20261103T040538Z/reference/design-docs/ROLLING_CONTEXT_轮次胶囊与自动压缩设计_v1.md)与[Workflow 早期设计](../data/archive/legacy-20261103T040538Z/reference/design-docs/WORKFLOW_PLUGINS_功能与实现设计_v1.md)中的自动分层、旧 Goal/Todo 阶段描述不直接照搬。[行为保持重构](../data/archive/legacy-20261103T040538Z/reference/design-docs/REFACTOR_模块边界与行为保持_v1.md)的视觉及竞态保护保留，但其“不改数据库和协议”是旧轮次范围，不限制本次已明确要求的重写和迁移。

## 附录 B 外部输入覆盖目录

### B.1 Runtime 应用门面

以下列出现有路由家族作为迁移/差分验收清单；详细状态行为由对应部分规定。新审计/资源运维接口单独命名空间，不能借用 message 接口执行管理命令。

| 范围 | 方法和路径 | 输入与错误维度 |
| --- | --- | --- |
| 认证 | GET /api/auth/status；POST/DELETE /api/auth/session | token 正确/错误、过期、撤销、网络失败 |
| 信息 | GET /api/health、/api/info | 认证、运行/排空/不可接纳状态 |
| Project | GET/POST /api/projects；POST /api/projects/:id/workspace | name/path 类型、存在性、空目录、已设置、冲突 |
| 项目 Thread | GET/POST /api/projects/:id/threads | Executor enum、remote connection/path、未知 Project |
| 独立 Thread | GET/POST /api/threads；POST /api/threads/:id/project | projectId/unassigned、title、转换范围和空闲 |
| 可见性 | GET /api/threads/archived；POST :id/archive、:id/unarchive；DELETE :id | 子树忙、归档/隐藏重复、禁止删历史 |
| 快照 | GET /api/threads/:id 和 :id/initial-snapshot | view full/timeline、正整数 beforeSeq、分支和缺口 |
| 标题 | PATCH /api/threads/:id | 非空 title、用户与自动标题竞争 |
| 模型 | GET/PUT :id/model-selection；GET /api/model-catalog、/adapters | 完整组合、modelId、失效/不匹配/非法参数 |
| 工具 | GET/PUT :id/tools | name、enabled、未知来源、无 Project 工具 |
| 模型详情与重试 | GET :id/executions/:eid/model-input；POST :id/executions/:eid/retry | 所属 Thread、终态、新工作边界、expired |
| 消息与控制 | POST :id/messages、:id/pause、:id/continue、:id/interrupt | id/content、重复冲突、暂停、中断竞态 |
| 上下文 | POST :id/context/restore、:id/context/rewind | targetRecordId、版本、可恢复边界和在途工作 |
| Executor | GET :id/executor；POST :id/executor/update、:id/executor/restart | inactive 不唤醒、兼容、能力、busy、结果未知 |
| 远端连接 | GET/POST /api/executor-connections；PUT /api/executor-connections/:id | name/endpoint/token、endpoint 不可偷换、私密字段 |
| Provider 实例 | POST /api/provider-instances；POST :id/refresh；PATCH/DELETE :id | typeId、仅 label 改名、owner、目录刷新和删除引用 |
| 插件模型 | GET /api/plugins/model-selections；PUT /api/plugins/:id/model-selection | declared modelCalls、thread/fixed、失效选择 |
| 设置 | GET /api/settings/model；GET/PUT /api/settings/context-management、/miscellaneous | 正整数和阈值、布尔字段、无有效字段 |
| 命令 | GET /api/commands；POST /api/commands/execute | pluginId/threadId/id/command、归属、重复回执 |
| 插件管理 | GET /api/plugins；PUT :id；POST :id/reload | enabled 布尔、运行中引用、激活失败和回滚 |
| 文件 | GET /api/threads/:id/workspace-file?path= | 相对路径、symlink、普通文件、上游取消 |
| 草稿交接 | POST :id/draft-handoff-state | executionIds 1–50，归属、缺失与终态 |
| UI 静态资源 | /_pico/plugin-ui 与版本化 release | 注册入口、相对资源、CSP、主题 manifest |
| WebSocket | /api/events：thread.viewer、model.resume、事件订阅 | Origin/会话、大小/shape、offset、cursor、慢客户端 |

### B.2 插件 API 和工具

插件相对路由统一位于 /api/plugins/<pluginId>，写操作要求认证/同源并经过 owner 的应用命令，不把 HTTP handler 当持久 writer。

| 插件 | 当前 API 操作清单 | Agent 工具/命令 |
| --- | --- | --- |
| pico.goal | GET/PUT /goal；POST /goal/action | goal_checkpoint |
| pico.todo | GET /threads；POST /edit | todo_list、todo_edit |
| pico.collaboration | GET /threads；POST /threads/message、/threads/state | spawn_thread、list_models、send_thread_message、list_project_threads、list_child_threads、read_thread_history；/children |
| pico.permissions | GET/PUT /mcp-servers；GET /threads；PUT /rules、/reviewer、/reviewer-denials；POST /child-auto-review、/approvals | invocation gate；无把审批伪装为模型工具的要求 |
| pico.project-context | GET/POST/PATCH/DELETE /memory | project_memory_record、project_memory_search；/project-context |
| pico.global-memory | GET/POST/PATCH/DELETE /items；PUT /settings | memory_search、memory_save、memory_replace、memory_delete |
| pico.rolling-context | GET/PUT /economics；GET /segments、/inputs、/source；POST /action | rolling_segments、rolling_recall、rolling_compact |
| pico.openai-provider | GET/POST/PUT/DELETE /instances | 类型和实例配置，无独立推理工具 |
| pico.chatgpt-plan | GET/POST /instances；GET /status、/models；POST /models/refresh、/sign-in、/sign-in/complete、/sign-in/retry；DELETE /account | OAuth、模型和参数贡献 |
| pico.qq-adapter | GET/PUT /config；POST /reconnect | 外部消息路由，无权限旁路 |
| pico.usage | GET /catalog、/options、/report；PUT/DELETE /rates | UI 统计贡献 |
| pico.workspace | 无独立 HTTP 业务页面 | workspace_info；/workspace |
| pico.commands | 命令发现/执行由应用门面提供 | /help |
| pico.example-notes | 无独立 API | save_thread_note；/notes |
| model-parameters、auto-thread-title、vision、deepsea-theme | 各自注册、状态及 UI 贡献面 | 第 11 部分，不新增隐藏控制入口 |

### B.3 每个入口的共同验收维度

正常、空值、错误类型、未知 enum/字段、超长和超大、跨 owner、跨 Thread/Project、已归档/隐藏、重复同意图、重复异意图、revision 过期、超时未确认、取消、进程重启、日志过期和容量背压都需要明确结局。未知错误安全返回，命令/查询不能因失败改走第二条执行路径。

## 附录 C 待审阅决策表

| 决策 | 部分 | 草案建议 | 需要确认的取舍 |
| --- | --- | --- | --- |
| D01 | 1/12 | 视觉与布局严格保持，内部协议/存储可迁移 | 新状态文字在旧详情/notice 内呈现，不新增布局 |
| D02 | 2/3 | 每状态单一 owner，单 Runtime 写一份数据库 | 暂不做多主自动接管 |
| D03 | 3/9 | 强制接纳/审计 Outbox，诊断有限保留 | 审计积压时新副作用背压，不继续无记录执行 |
| D04 | 5 | 持久 ContextState 为输入主状态 | 历史用于展示、证据和显式修复，不常规全量重建 |
| D05 | 5 | rewind 只切对话路径，当前权限/共享记忆不回退 | 当前背景明确标版本，不宣称完整系统时间旅行 |
| D06 | 5/11 | projection 纯读取，辅助写工作独立可靠接纳 | 保留 Rolling 时机和经济门，消除预览副作用 |
| D07 | 7 | 新协议区分 installation、recoveryEpoch、boot 和 attempt | 不证明环境相同，只防误认旧回执权威 |
| D08 | 7 | 有界 producer 槽、单调代次及连续接纳序号 | 同槽接纳串行、执行可并行；明细回收后仍拒绝旧身份，不引入签名到期窗口 |
| D09 | 7 | query 纯读，pending resume 显式且原子 claim | 修正旧 GET 会启动工具的行为 |
| D10 | 4/8 | Runtime 退出不自动中断外部工具 | 平台须独立托管，不能支持时明确限制 |
| D11 | 8/10 | 三种活动来源共用租约，到期按类型释放；存储独立按引用保护 | 不叠加 idle 倒计时；容器只 stop，未 ACK 终态不继续保活 |
| D12 | 9/10 | 原始流超预算显式取消并记录不完整 | 改变原来静默尾部截断的排错流采集策略；UI 可读结果仍保留 |
| D13 | 11 | QQ 统一授权，Goal 独占控制调用硬校验 | 有意收紧旧旁路和提示词约束 |
| D14 | 10/附录 D | TTL、容量、并发和验收负载集中配置 | 可调整数值，不改变共同规则；数据容量不能挤掉全部控制能力 |
| D15 | 3/12 | 实际 Model Input/详细 trace 过期 | 业务结果、当前上下文、用量与必要证据仍可读 |
| D16 | 13 | 一次迁移，旧协议不永久进入新执行内核 | Remote 逐连接手动升级，不能静默重建环境 |

审阅记录由用户反馈后更新，记录同意项、修改项、未决项和受影响契约。2026-11-03 已按用户要求采用规则组合的组织方式并修订各部分；上表具体产品/协议取舍和附录 D 数值仍待审阅，不能将同意整理文档视为已完成实现或配置验收。

## 附录 D 参数与验收配置

### D.1 参数的适用方式

本表集中保存初始建议，便于单独审阅和调参。先由正文确定是否可接纳、可停止或可删除，再应用数量/时间上限；改变数值不增加特例状态或替换保护引用。表内默认均未作为新实现的验证结果，现有工具输入硬限额仍见第 7.7、11.8 节。

| 资源或策略 | 初始建议 | 触限/到期的规则 |
| --- | --- | --- |
| viewer/plugin/execution 活动租约 | TTL 60 秒，20 秒续租并加小幅抖动 | 第 8 节同一租约规则；execution 本地续租至真实终态 |
| 无本地需求的连接/session | 最后活动需求和在途请求释放后关闭，无追加 idle 倒计时 | 不取消远端工具，不自行建立新租约 |
| 无租约 Agent/Container | 无追加 idle 倒计时 | 临界区退出后按类型释放；不删除数据 |
| idle Thread 当前态缓存 | 5 分钟、最多 128 个、合计 32 MiB | 卸载内存，下次从持久当前态读取 |
| 模型生成草稿 | 单流 128 Ki UTF-16 单元、总 2 Mi 单元、最多 128 流 | 淘汰可恢复缓存并返回 gap，不改变完整响应提交 |
| WebSocket 队列 | 每客户端 1 MiB 或 1000 事件 | 同一 resync 流程后关闭慢连接；不是快照期间的第二套事件缓存 |
| Web 重连 | 初始 1 秒、退避上限 30 秒并加 jitter | 同一会话恢复流程；认证失效和普通断网区分 |
| 未消费 inbox | 每 Thread 最多 256 条/8 MiB，单消息最多 1 MiB UTF-8 | 超限拒绝新消息；已接纳身份仍可幂等查询，控制不受阻 |
| 模型并发 | 每 Runtime 4，等待最多 128 | 新调用有界排队，T2 阻塞与资源门分开 |
| 工具并发/待办 | 每 Executor 8，待接纳最多 256，单批最多 64 | 同 producer 接纳排序不影响已接纳工具并发 |
| producer 槽 | 每 authority 最多 64 个 | 槽/旧代受引用保护，触限背压；不遗忘旧水位 |
| Runtime 审计/详情 | 7 天、总 256 MiB | 按类别、时间/容量候选及引用判断回收 |
| 受管 Executor 诊断 | 每环境 128 MiB、当前主机合计 512 MiB | 先回收可删诊断，再限制新工作/输出 |
| 心跳/探测明细 | 48 小时，计入诊断总额 | 明细可回收，聚合指标有界；不成为永久 Thread 事实 |
| 实际模型输入详情 | 24 小时、最多 100 份/64 MiB，计入总额 | expired；当前上下文与业务素材不依赖该副本 |
| 单 execution 原始排错流 | 16 MiB，计入 Executor 诊断总额 | 记录 output_limit/水位并请求取消，等待真实结局 |
| Outbox | 数据预算 16 MiB 或 10000 事件 | 接近上限限制新副作用，不删未导出事件 |
| 控制预留 | 每实例另留 4 MiB/1000 个紧凑控制事件，计入主机总预算 | 只供结算、取消、ACK、释放及清理推进，不被普通接纳占用；耗尽时诚实报告不可持久化 |
| NotificationJournal | 15 分钟、最多 10000 事件/16 MiB | 回收旧通知，旧 cursor 统一 resync，不等待浏览器 ACK |
| 临时构建/下载文件 | 结束即释放；孤立候选 24 小时 | 复核执行/迁移/发布引用后回收 |
| 发布资源 | 当前与前一成功版受保护；额外最多 3 版，全部成功版合计 256 MiB；退役版兼容最长 7 天 | 承诺兼容期间整版保留，预算不足阻止新发布；解除引用后整版回收 |
| 环境管理命令等待 | 最多 30 秒 | busy，不隐式 Interrupt；操作/回滚引用按 journal 处理 |
| 工具运行期限 | handler 显式声明；未声明时建议 10 分钟 | 超期请求取消，不把未确认退出伪装成终态 |
| 已接纳工作等待启动 | 建议 10 分钟，可由能力允许的明确策略调整 | 接纳时冻结，不靠心跳延长；到期与启动 claim 原子竞争，未启动失败回执不可自动重做 |
| 终态未 ACK 告警 | 24 小时 | 告警且限制新接纳，不删结果；不续运行租约 |
| 容器/可写层/工作卷 | 不自动删除 | 空闲只停止；业务删除另行授权 |
| 上下文窗口/自动 compact 阈值 | 272000/256000 | 配置默认不等于模型能力，按当前输入身份计量 |
| Runtime compact 近期保留 | 16000 token 预算且至少两次完整调用 | 不拆开轮次，不丢较新 inbox |
| Provider 传输重试 | API-key 默认 0；ChatGPT 指定连接错误最多 5 次、间隔默认 2 秒；401 刷新最多一次并共享有界预算 | 固定 invocation/目标，记录物理 attempt；不对流/解析失败自动重生成 |

### D.2 验收配置

视觉基线建议使用 1440×900、1024×768、768×1024、390×844、320×640；字体、缩放、主题、背景、动画及测试数据固定，主 WebUI 与插件页面分别比较。布局/位置差异逐项审阅，不能用宽泛像素容差掩盖样式变化；抗锯齿等渲染差异单列说明。

固定业务量的资源试验至少重复 1000 次 Thread 切换，穿插多 Runtime/插件/工具租约、断连重连、取消填槽、producer 复用、未 ACK 交接、清理中断和模拟多日时间推进。第 13.3 节案例只验证规则组合；参数可以调整，但不能删掉困难案例或把业务数据删除当作资源稳定。
