# Pico 重写分层架构与行为契约设计

状态：待逐部分审阅的设计草案。日期：2026-11-02。行为基线：7ec6308f48c8c17bf3a2cd59cb50848734da9457。

重写保留 Pico 的现有产品能力和 WebUI 视觉，以明确的状态所有权、事务边界和协议取代集中式协调与历史反复解释。模型输入由持久维护的当前上下文生成；Thread 历史继续长期保存。Runtime 和通用 Executor 的受控行为具有可靠、可关联的记录，同时让连接、进程、容器运行状态、诊断和缓存按明确预算释放。

这里的“保留”指需要重新实现并验收的行为契约；“改变”指本次重写的目标行为；“建议”指尚待用户审阅的具体选择。旧设计中的阶段限制、旧实现的偶然行为和历史测试结果不自动成为新版本要求。

## 审阅顺序

每部分可独立批注，按顺序确认相互依赖的决策。未审阅的建议不能视为实现授权。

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
| Executor ledger 永久保存完整输入输出 | 接收确认、结果交接、去重窗口和到期拒绝共同允许安全回收 | 协议变更建议 |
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
| Thread 协调器 | loopEpoch、安全边界、pause intent、活动模型和批次引用、待消费消息 | 消息、控制命令、执行结局转为下一合法动作 | 从历史猜当前状态、管理容器细节 |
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
| Web 会话服务 | 客户端快照、事件游标、草稿、请求代次 | Runtime DTO 转稳定展示状态 | 成为业务状态唯一持有者 |

### 2.3 依赖和公共端口

contracts 层仅依赖领域值和 DTO，不导入 Runtime、Executor 或 Web 实现。平台实现向内提供端口；Thread 协调器通过窄接口调用。PluginHost 依赖模型目录能力接口，不能依赖目录的具体类。

关键端口包括 CommandPort、ThreadRepository、ContextRepository、ModelDirectory、ModelInvoker、ToolDispatcher、ExecutorClient、EnvironmentLifecycle、AuditSink、ResourceBudget 和 SecretStore。名称用于说明职责，不要求每个名称都落成一个空类。

所有改变状态的端口接收 operationId、actor、预期 revision 和取消信息；跨网络的重试另有 attemptId。线程、执行和协议身份用各自类型，不靠拼接字符串再反向猜含义。Executor 的工具上下文只含 execution、workspace、工作目录、环境模式和 signal，不含 Thread 对象。

### 2.4 可替换与不可绕过的边界

五个语义阶段继续是 step、projection、model、toolBatch、toolInvocation。插件可包装和短路尚未提交的业务处理，但不能跳过底层事务、接纳审计、固定调用身份、运行时参数校验和最终授权门。

projection 改为对不可变 ContextReadView 的纯转换；需要持久更改的插件提交 ContextMutationProposal，经当前状态服务校验。工具批次调度可调整启动时机和并发上限，不能删掉已提交成员或改其参数。审计由模块边界自动执行，不依赖某个 logging 插件是否排在链首。

本部分审阅点：确认模块所有者、平台边界和不可绕过的核心服务。与旧插件任意 invoke 短路相比，受控副作用路径将增加强制门。

## 3 持久数据和事务

### 3.1 四种数据寿命

| 数据 | 权威来源 | 寿命和清理 |
| --- | --- | --- |
| 用户业务历史 | ConversationStore 的原消息、完整 Assistant、结构化工具结果、用户可见控制事实 | 长期保存，不按日志 TTL 删除；归档和隐藏不删数据 |
| 业务当前状态 | StateStore 的 Thread、ContextState、插件行、审批、连接配置和设置 | 持久保存，事务更新；内存可卸载，不能靠诊断重建 |
| 执行和接纳回执 | 本地 operation receipts 与 Executor admission ledger | 未确认、未转交、被当前业务引用时保护；过期后只能按到期拒绝协议回收 |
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

跨插件状态与 ContextState 的联合提交通过 MutationCoordinator 的受限 UnitOfWork：插件只可准备自身 scope 的变更和获准的上下文 proposal，服务端校验全部 revision、能力和引用，再在同一事务提交。插件不能取得任意 SQL 或修改另一个插件行。只读 projection 没有提交端口。

引用目录区分强引用和软链接。历史素材、当前 Context root、保留分支、未交接结果、Summary 正文与活动调用是强引用，按 owner 事务增减。诊断详情链接是软链接，允许变 expired。原始正文可由历史和 ContextUnit 共用内容寻址 blob；不为每次快照复制一份。删除强引用目标必须拒绝或完成显式业务替换，不能由 TTL 偷偷破坏。

### 3.5 状态版本和损坏恢复

每个 owner 保存 schemaVersion 与 revision。ContextState 和关键业务状态必须参与一致性备份。正常启动读取持久当前态及未完成回执；日志清空不影响恢复。

检测到当前态缺失或损坏时停止该 Thread，优先恢复一致备份。可提供显式历史导入工具重建初态，但不静默丢掉已保存的摘要、分支或插件状态后继续运行。历史可用于证据和修复，不再成为每次请求的运行前提。

本部分审阅点：确认当前状态升级为独立持久真相，普通历史继续只追加；确认完整模型输入和重复 workflow 快照改为有限寿命数据，历史详情过期时使用现有详情区域显示明确状态。

## 4 Runtime 和 Thread 调度

### 4.1 当前态字段和展示状态

ThreadRuntimeState 至少保存 threadId、revision、loopEpoch、pauseIntent、pauseReason、stopBarrier、activeModelExecutionId、activeBatchId、inboxCursor 和待消费输入引用。活动循环 Promise、AbortController 和等待者属于进程内句柄，不持久化成恢复依据。

pauseIntent 保存来源 owner 和 revision，可有用户、Goal、模型错误或资源原因；展示选择当前有效原因。插件 resume 只能移除自己设置的原因，不能覆盖较新的用户 Pause。用户 Continue 是显式 Thread 控制，可以解除可继续的 Thread 屏障，但不会把 paused Goal 改为 active；部署 drain 和真实资源不可接纳仍独立生效。

idle、running、pausing、paused、model_error、waiting_permission 继续是展示投影。网络不可达、容器停止、等待调度容量和结果未确认分别记录原因及所涉组件，不扩充成不断膨胀的 Thread 业务状态枚举。

### 4.2 单一推进器

每 Thread 有一个命令队列和一个可唤醒推进器。队列串行提交短事务；网络和模型等待发生在队列外。推进器只根据当前态中的待处理项决定下一动作，不通过“最新 Assistant 后面是否有消息”的历史扫描决定续跑。

一次模型调用捕获 loopEpoch、contextRevision、branchId、完整模型选择、工具面及授权相关版本。返回时检查该调用仍属于活动步骤，防止旧回调在中断、换分支或关闭后提交。允许调用期间追加消息；这些消息保留在 inbox，不能使当前响应覆盖它们。

调度优先处理存储/审计不可接纳和部署 drain，再处理 Interrupt；Pause 阻止下一步骤但允许当前 step 收尾；已有批次和审批先于新模型；安全边界先消费 inbox，再判断纯 continuation。资源等待不占模型或 Executor 执行槽，不能因 Goal active 绕过背压。

推进顺序为：修复已确认结局的未交接结果，观察/恢复现有批次，在安全边界消费 inbox，处理已批准的上下文变更，冻结模型输入，调用模型，提交完整输出和批次，执行全部成员，关闭轮次，再判断消息或 continuation 是否要求继续。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant T as Thread 协调器
  participant S as 业务存储
  participant M as 模型服务
  participant E as 工具分发器
  C->>T: submit messageId
  T->>S: 原子接纳消息和 inbox
  T-->>C: durable receipt
  T->>S: 捕获当前 ContextReadView
  T->>M: 固定 ModelInvocation
  C->>T: 追加新消息
  T->>S: 保存 inbox 不改在途请求
  M-->>T: 完整响应及调用集合
  T->>S: 原子提交 Assistant 和 batch
  T->>E: 并发执行全部固定成员
  E-->>T: 各成员结局
  T->>S: 保存结果槽并关闭完整轮次
  T->>S: 消费排队消息并生成下一当前态
```

### 4.3 控制输入契约

| 输入 | 接纳、推进和记录 |
| --- | --- |
| idle 时 Message | 原子保存后唤醒；相同 ID 和请求返回原回执，不重复消费 |
| running 时 Message | 立即保存，当前模型和整批工具完成后进入下一模型输入 |
| paused 时 Message | 保存到 inbox，保持暂停；Child/QQ 不得默认解除用户暂停 |
| Pause | 立即保存 pause intent；当前已开始的 step 及它产生的批次收尾，之后不发下一模型请求 |
| Continue | 检查没有进行中的 Interrupt，清 pause/stop barrier，观察已有执行再推进；没有工作则回 idle |
| Interrupt | 保存独立命令和水位，取消当前模型，向活动工具发中断；最终可能 completed，也可能 interrupted |
| Interrupt 期间新消息 | 与停止命令有独立顺序；停止原步骤后处理较新输入，不重新开始原中断尝试 |
| Retry Model | 仅失败、中断或合法空完成且未被更新工作超越的步骤；创建新 executionId，保留原尝试 |
| 模型达到输出上限 | 保留已返回正文作为限额结局，不执行截断工具调用，暂停并给出原因 |
| step 插件短路 | 若没有合法状态变更或已登记等待条件，停止推进并记录协议错误，禁止热循环 |
| Goal active | 只读 continuation predicate 请求正常循环继续；pause、stop barrier 和资源门优先 |
| 归档和隐藏 | 要求涉及 Thread 树无活动调用、审批执行或工作区变更；仅改变可见/归档状态 |

### 4.4 批次和授权

Model commit 为每个调用保存 executionId、callId、batchId、名称、语义参数、schemaVersion、source 和稳定 target。批次成员及参数在提交后不可改变。并发上限由资源预算提供，仍允许多个成员并行；一个成员失败不取消其余成员，也不回滚它们。

每个调用在真正产生副作用之前完成参数验证和授权绑定。审批可以长时间等待，但不占数据库事务或模型连接。授权不能因重连、重命名或同名工具切换目标而复用；目标或参数 digest 变化必须创建新的逻辑调用和决定。

### 4.5 重启和关闭

Runtime 启动取得数据库写入所有权，校验当前态，终结确已丢失的本地模型流，读取未完成回执并联系对应 Executor。没有观察到的远端任务保留不确定性；禁止以新 ID 重做来完成恢复。

具体恢复为：读原 invocation 和固定目标，按原 execution identity 查询；对已终结结果执行一次本地联合事务，补齐结果、历史、ContextState 和批次进度，提交成功后再 ACK。若本地已有同 digest 结果，只重试交接确认，不再插入历史或运行工具。清空诊断日志后此流程仍须成立。

正常关闭先进入 draining：阻止新的模型步骤、工具创建及有副作用命令接纳；已经投递的 Message 可保存为排队输入并告知调用方当前不推进。关闭后台新任务和 UI viewer 租约，结算本地模型/Runtime handler，持久记录远端待交接工作，然后关闭网络会话。默认不因 Runtime 退出中断外部 Executor 工具；这一点改变当前 Host 与 Container 的不一致行为。平台若不能让 Agent 脱离 Runtime 的进程/cgroup，必须显式报告能力限制并等待任务结束，不假称已安全脱离。

drain 状态持久可查询，部署工具可等待其完成，不再仅凭某次列表为空判断没有新工作。重新启动是否解除部署 drain 由部署会话的完成协议决定，不能被旧自动回调解除。

本部分审阅点：确认安全边界、并发容量和统一关闭语义；确认当前态字段足以决定续跑，历史只用于展示与证据。

## 5 当前上下文状态和管线

### 5.1 权威状态与输入视图

ContextState 是持久的、版本化的当前模型工作上下文。它不只是 history projection 的缓存。正常 Model Input 从 ContextState root 读取结构化单元，再组合当前设置和插件贡献；不重新扫描整个 Thread 历史。

| 对象 | 必需字段或内容 | 所有者 |
| --- | --- | --- |
| ContextState | threadId、schemaVersion、revision、branchId、rootRef、closedRoundCursor、inboxCursor | 上下文状态服务 |
| ContextUnit | unitId、kind、正文/持久 blob、sourceRefs、sourceDigest、model origin/replay metadata | 上下文状态服务 |
| ModelRound | Assistant 单元、固定 call slots、全部结果槽、closed 标志 | Thread 和上下文联合事务 |
| SummaryUnit | 覆盖的 unit IDs/hash、summary 内容、producer call、格式版本、计量证据 | 生成插件，提交由上下文服务验证 |
| ContextBranch | branchId、parent/rootRef、fork boundary、当前 root | 上下文状态服务 |
| ContextReadView | 不可变 root、revision、完整轮次、来源和待附加上下文快照 | 每次请求的冻结视图 |
| ModelInputSnapshot | 实际 system、turns、tools、selection/adapter 版本、来源和 token source | 模型调用服务的有限诊断 |

核心 unit kinds 只表达 message、model_round、summary 和通用 extension，不增加“当前意图”等由框架猜测的认知状态。摘要拥有的正文属于当前态，不能只保存一个会过期的审计地址。

ContextReadView 还捕获 inputVersionVector：Thread 输入水位、Context revision、Goal/Todo/Project/Global 所用 scope revisions、权限策略、工具目录、模型选择、adapter/插件注册 generation 和 system/config revision。业务表在同一个读事务内取快照；进程内注册表用前后 generation 校验，期间变动则重取。纯投影只读取这些冻结值。

计算完成后在创建 InvocationSpec 的短事务里再次核对相关版本并冻结。输入范围之外仅增加 inbox 允许留给下一步；branch、目标或构造所需版本冲突则重准备。InvocationSpec 正式接纳之后的设置变化只影响新调用，不能要求已发出的旧请求返回时再读取最新插件状态冒充旧输入。

### 5.2 消息、工具结果和到达顺序

真实消息到达顺序由历史 seq 保留；模型消费顺序由 ContextState 的结构表达。用户或 Child 消息在开放工具轮次期间进入 inbox，原文立即持久化；轮次关闭后，完整 Assistant/tool results 组与排队消息按规则合并。不能把一条新消息夹到 Provider 必须相邻的 tool call/result 结构中。

结果可以乱序抵达并写入各自槽位，但 ModelRound 只有在全部成员终态后闭合。重复结果按 executionId、result revision 和 digest 去重。未闭合轮次不能被 compact、rewind 边界选择或普通投影截断。

用户、Child 和 QQ 消息统一按服务端接纳序号排序，不使用对方时间戳重排。相同 messageId 的不同 payload 是 conflict。没有工具的完整响应在同一提交事务中直接闭合；有工具时最后一个终态的本地事务同时关闭轮次并记录可消费 inbox 水位，下一次冻结前可再接纳更晚消息。permission pending 或永久 unknown 使轮次保持 open，释放空闲连接但保留回执、控制入口和必要引用；用户可 Interrupt 或显式处理未知结果，系统不自动造一个失败结果绕过屏障。

### 5.3 事务操作和并发

公开状态操作为 appendMessage、openRound、setToolResult、closeRound、replaceRange、forkBranch、restoreCheckpoint 和 readSnapshot。输入带 expectedRevision 或捕获的 unit 集合/hash；返回新 revision 或明确 conflict。上下文服务维护自己的索引，不把任意 Canonical seq 当作当前数组下标。

异步工作按“捕获、计算、复核、提交”执行：

1. 捕获当前 branch、root、revision、候选范围和模型/插件配置版本。
2. 在事务外生成摘要或计算候选。
3. 提交时验证原范围的 unit 身份、内容、来源、分支及策略仍匹配。
4. 如果只有候选范围之外增加了消息尾部，按明确定义的 suffix rebase 保留尾部；其它冲突不提交。
5. 同一事务更新 root、来源映射、相应插件游标和业务审计 Outbox。

旧 revision 不是无条件拒绝一切的理由，也不是允许覆盖的理由；能否 rebase 由操作声明的不可变范围决定。758759d 修复过摘要等待期间新消息被遗漏，重写必须保留其行为结果。

### 5.4 读管线和写管线分开

读管线按确定顺序组合基础提示、当前上下文、Goal 指令、Todo 静态工具指引、Project/Global Memory、协作说明、权限后的工具面及 Vision。插件贡献声明来源和作用域，不能因打开 Model Input 预览就发起付费摘要、修改游标或暂停 Thread。

写管线消费明确的 boundary notification 或用户/工具命令，提交结构化 mutation proposal。Rolling 的封存和摘要计划、Project Memory 记录、Goal checkpoint 都属于写侧。边界事件消费游标按插件和 Thread 持久保存，重复通知不能重复生成任务；停用插件不回滚已经接纳的事实。

读管线允许调整未来请求中的文本和单元选择，但不得伪造已提交来源。保护的是工具协议完整性、身份和审计可解释性，不要求所有历史内容必须出现在每次模型请求。

BoundaryWork 是内部可恢复的工作记录，不是新的用户 Task/Run。Thread 在闭合轮次事务中发布 boundary；插件的消费 cursor 与工作接纳在同一事务更新，身份由 plugin/generation/thread/boundary/purpose/sourceDigest 决定。worker 以原子 claim 和 fencing token 取得一次执行权，网络等待在事务外，最多保留有界待办。摘要成功先保存可复用的语义响应，再尝试 proposal；提交冲突只标 generated_not_applied，不因换 revision 再自动付费。

同一 Retry 点击的 operationId 重发只产生一次新 attempt generation，不在每次 HTTP 重试随机创建新收费调用。已失败/中断的模型尝试不会被 worker lease 到期自动重发。用户 Pause 阻止新自动辅助调用，已开始的调用允许结算；Runtime shutdown 按模型取消契约终结。插件 disable/reload 在运行中调用存在时拒绝，尚未开始的 queued work 标取消；不得让卸载后的回调提交上下文。

### 5.5 Runtime compact 和 Rolling

Runtime compact 保留为可独立使用的核心能力。它捕获完整最终结构化 Model Input，在末尾附加摘要指令，保留工具定义但拒绝执行摘要返回的调用；摘要替换可安全覆盖的旧前缀，保留近期完整轮次和所有较新 inbox。默认保留预算沿用当前 16000，至少保留两次完整调用；数值由用户设置。

Rolling 保留 model-round 语义：用户和 Child 消息是独立原文单元，完整 Assistant 及结果批次为 round。满足当前模型和经济参数条件时，在下一主步骤准备边界为最新完整 round 生成摘要；有摘要仍为 hot，Agent 显式 rolling_compact 通过成本门后才转 warm。生成摘要不等于替换，当前没有自动 evaluator 或自动 cold。

新实现共用 SummaryUnit 和 replaceRange，不互相理解私有插件 ID。Runtime compact 可以覆盖现有 rolling summaries，但成功后原被替换单元及其来源仍可回查。Rolling 不能重复封存已由 Runtime summary 覆盖的来源。两种策略的保留、来源、失败和幂等各自可观测。

Runtime compact 总结的是捕获的最终输入：遇到已有 warm summary，直接把该摘要当输入，不偷偷展开为另一份原文。新 SummaryUnit 同时保留直接输入 unit IDs 与传递的原始 source closure/hash，区分“摘要实际见过的材料”和“可回查的原始证据”。原始证据正文由业务历史强引用保存，摘要正文由当前/分支 root 强引用保存；过期请求详情不是证据的唯一存放处。

### 5.6 分支和恢复

rewind 创建新 branch root 指向可恢复单元边界，不修改旧历史。restore 指向匹配的持久 checkpoint，再建立后续活动路径。分支使用结构共享，避免每次 fork 复制整段历史；只清理无任何业务 root、历史引用或活动调用引用的临时中间版本。

从很早的历史位置创建分支允许按需读取历史建立一次新的 branch state，但它是显式操作，不是常规请求构造方式。摘要来源必须全部属于该分支允许范围；摘要实际见过的较晚信息也需要绑定，不能把后来知识带回较早位置。

rewind 输入绑定用户确认时的 Thread revision 和 inbox 水位；期间到达未见新消息则 conflict 并要求刷新。事务前已经可见但处于目标之后的消息仍归旧路径，不自动搬到新 branch；提交后的新消息属于新 branch。这样避免无声丢失新 steer，也避免把旧分支未消费输入重复消费。

rewind 是对话路径选择，不是整个系统时间旅行：权限、模型连接、用户当前 Goal/Todo 和共享记忆不自动恢复旧版本。它们以 current-scope 背景及明确的 revision/来源呈现；分支摘要和轮次结论必须受 fork 边界约束。若需要纯历史回放，应是排除当前背景的只读模式，不能恢复旧权限来执行。此区别需用户审阅，不能宣称 rewind 后模型完全不知道当前共享事实。

上下文被损坏或迁移无法映射时进入可恢复错误态；不能自动“改回全历史”并继续，掩盖状态丢失。日志过期不应造成 ContextState 缺失。

### 5.7 计量和缓存

每份 token observation 绑定完整模型选择、adapter、system、tools、参数、unit layout 和内容 digest。严格满足同输入加相同尾部的条件时，才可利用 Provider 用量差计量新增段。内容替换、模型变更、图片或 replay 无可靠映射时，标记 unknown 或 estimate。

自动 compact 可以保留当前阈值体验，但预算以当前输入身份为准：兼容的最近请求 input 加 output、可靠的当前输入计量、明确标注的估算依次使用。272000/256000 是 Runtime 配置默认值，不宣称为所选模型能力。摘要后的输入重新计量，不能沿用旧 usage 宣称当前超限。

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

### 6.3 重试和辅助幂等

| 情境 | 契约 |
| --- | --- |
| 普通 API-key 连接 | 沿用不自动增加 fetch 重试的默认值 |
| ChatGPT 连接传输失败 | 只对选定传输错误有界重试，当前最多五次、默认两秒；记录每个物理 attempt |
| 401 且支持刷新 | 强制刷新最多一次，与 fetch 共享有界预算 |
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

### 7.1 配置和运行会话分开

ExecutorConnection 是持久配置，包含 connectionId、endpoint、secretRef、管理模式和配置 revision。ExecutorSession 是可释放的运行对象，包含协商能力、实际连接池、observedAt、bootId 和重试状态。ThreadBinding 指向固定连接/本地环境及工作区配置，不指向一个短命 socket。

连接服务统一使用 unobserved、inactive、connecting、ready、unreachable、incompatible、draining 等内部状态。现有 UI 的 connected、compatible、inactive 和 notice 由统一 selector 映射，不增加布局。连接错误必须区分认证、协议、版本、启动、网络和资源不足。

### 7.2 身份和协议协商

新协议建议引入以下身份，协议版本与旧 v2 分开协商，不静默混用：

| 身份 | 寿命与用途 |
| --- | --- |
| runtimeInstallationId | 当前 Runtime 数据目录的持久身份；恢复同一备份时保持 |
| executorInstallationId | Agent 执行账本的持久身份，与 recoveryEpoch 一起确定回执权威 |
| recoveryEpoch | Executor 侧受支持的账本恢复/克隆流程在重新开放接单前生成并持久化的新代次；普通进程重启保持 |
| bootId | 每次 Agent 启动变化，标识进程内任务和租约是否可能丢失 |
| connectionRevision | 固定目标地址、凭据引用及能力配置，不随瞬时断连变化 |
| operationId | 一次逻辑协议动作，如提交、取消、更新、工作区校验 |
| attemptId | 一次物理网络尝试；不能成为新的工具 executionId |
| executionId 和 inputDigest | 逻辑工具执行及确切输入；重提不得更改 |
| admissionWindow | 首次提交有效期与去重安全回收的协议凭证 |

executorAuthority = (executorInstallationId, recoveryEpoch)。它只回答“是不是同一执行账本权威”，不自动证明机器、文件、工具链或用户环境没有变化。endpoint 返回不同 authority 时不能宣告旧 running 已失败，也不能把旧请求当新任务提交；应进入 authority_changed 并要求明确处理。

握手返回 protocolVersion、agentVersion、schema capabilities、工具目录 revision、workspace 能力、输出续传、租约、更新和生命周期管理能力。只有满足所需能力才开放对应操作；兼容旧版本可以继续使用并显示手动更新，不自动替换正在使用的 Agent。

### 7.3 请求和回执

所有协议动作使用固定 envelope：protocolVersion、operationId、attemptId、actor/producer、目标 executorAuthority、参数 digest、deadline 和必要能力版本。提交、查询、resume、取消、输出、ACK、租约及回执均绑定该 authority；握手探测可不预设目标，但其后必须固定。旧 epoch 查询返回 authority_changed，不能被当作新 epoch 的不存在并重提。工具 submission 另带 executionId、admissionWindow、tool/schema identity、workspace reference 和实际参数。Thread ID 可以由 Runtime 在审计侧关联，不能成为 Executor 的业务依赖。

| 操作 | 规范行为 |
| --- | --- |
| info 和 capabilities | 只读；记录观测与版本，不启动工具或容器 |
| workspace validate | 校验 Executor 所见路径、真实目录和允许范围；不改变 Thread binding |
| workspace file download | 限范围的普通文件流；记录路径引用、字节数、状态和取消，不把下载字节复制进通用审计 |
| execution submit | 校验和持久接纳后返回 receipt；接受相同身份同 digest，拒绝同身份改输入 |
| execution query | 纯观察；不存在、已过期和 authority_changed 明确区分，不自动 schedule |
| execution resume accepted | 对已存在且确认尚未启动的 pending 回执显式恢复；不创建新调用 |
| execution interrupt | 独立 operationId；记录请求与最终观察，不将“收到取消”直接等同 interrupted |
| output read/subscribe | 按 streamId、offset、chunk digest 补读；过期返回明确范围，不能重新执行补输出 |
| result acknowledge | Runtime 确认已原子保存结果和业务引用后回传 digest，允许 Agent 释放重复大载荷 |
| lease heartbeat/release | 带 generation/token，只更新对应持有者，不影响其他 Runtime |
| update | 显式排空和更新屏障，版本确认和回滚单独记录 |

GET query 不再恢复 pending 是有意变更。服务发现、健康探测、日志查看和资源检查不得隐式产生工具副作用。

### 7.4 提交和输出的可靠顺序

```mermaid
sequenceDiagram
  participant R as Runtime
  participant E as Executor Agent
  participant L as Executor 账本和输出存储
  participant T as 工具
  R->>R: 保存 invocation 和提交 intent
  R->>E: submit 固定 execution identity
  E->>L: 原子保存 accepted receipt 和审计 Outbox
  E-->>R: durable accepted
  E->>L: running 和启动记录
  E->>T: 调用
  T-->>E: output chunks 或语义结果
  E->>L: 保存输出及 durable offset
  E-->>R: 可续传输出或 terminal receipt
  R->>R: 原子保存结果 历史 ContextState
  R->>E: acknowledge result digest
  E->>L: 标记已交接 后续按政策回收
```

工具启动前必须有 durable accepted 和 running intent；终态回执确认前必须有可读取结果或明确的 result_persistence_failed/unknown。Executor 接受的输出分段在对外发布相应 durable offset 前落盘。语义结果可存 SQLite 或先完成内容寻址文件，再在事务中发布引用；未完成文件不能被引用为成功结果。

工具副作用完成与结果写入之间仍可能崩溃。通用工具无法保证物理 exactly-once 或捕获进程死亡前未被系统接纳的每个字节；协议必须保留最后 durable offset、streamComplete 和 effectCertainty。不得填补虚构输出或声称回滚成功。

### 7.5 未知提交和状态恢复

| 故障位置 | 恢复行为 |
| --- | --- |
| Runtime intent 已存，尚未发送且有本进程证明 | 可以发送原 submission；证明丢失时先查询 |
| POST 可能到达但应答丢失 | 记录 submission_unknown，按原身份查询；不自动换 ID 或新窗口重提 |
| 查询到 accepted/pending | 可以显式恢复该已接纳任务，不创建第二条 ledger 行 |
| 查询到 running | 继续观察；网络断连不改终态 |
| 同账本重启且 running 无活动进程 | 确认该进程内执行已丢失，终结为 interrupted，副作用可能部分发生 |
| 查询到 completed/failed/interrupted | 幂等接收结局；保存完成后 ACK |
| 查不到，且首次提交是否到达无法证明 | 保持 unknown；不能由 404 推导“安全重做” |
| 结果已交接但排错流过期 | 返回保留的语义回执和 output_expired 范围；不重跑 |
| endpoint 换账本或数据恢复回退 | authority_changed/recovery_conflict；隔离旧未完成调用，禁止盲重放 |

### 7.6 去重回执的有限回收

仅给 ledger 行加 TTL 不安全：行删除后旧请求会像新任务一样再次产生副作用。推荐采用“首次提交窗口到期后拒绝”的协议，作为本部分关键待审阅选择。

Agent 向已认证 producer 签发有截止时间的 admissionWindow，签名绑定 executorAuthority 和 producer。首次提交只在窗口有效时接纳；已接纳任务可以跨窗口到期继续运行和查询。同一逻辑调用的窗口在 Runtime 首次 intent 中固定，不能为重试换窗口。窗口过期后无论该 execution 明细是否还存在，都拒绝首次接纳或再次执行。

accepted→running 必须通过账本原子 claim；并发 resume、原 worker 调度和启动恢复只允许一个 launch fencing token 获胜。没有赢得 claim 的调用只返回当前状态。新进程不能把已 running 的回执重新 claim 成同一工具重做。

终态大结果只有在 Runtime ACK 且没有其他业务引用后才能回收；紧凑去重凭证至少保留到窗口过期及宽限结束。之后旧窗口本身就能证明请求不可再接纳，不必永久保存每条完整输入输出。窗口签名验证不依赖可清理诊断，时间判断需要持久的时间高水位，时钟回退不能重新激活过期窗口。

未完成和未 ACK 回执不按普通 TTL 删除；数量或字节达上限时背压新提交。Runtime 长期离线不会让 Agent 无限接纳并积累未交接输出。过期调用不允许“自动申请新窗口继续原调用”；真实新执行必须有新的用户/模型意图和新的 executionId。旧 v2 只保留在迁移工具或显式兼容连接，不允许在新协议清理后退回无期限重投。

窗口签名包含 key generation 和 producer 授权 generation。撤销 producer 立即禁止其旧窗口新接纳；已接纳执行仍保留，查询、取消和结果交接必须使用仍有效的授权或显式恢复授权，不能让撤销凭据继续通行。轮换签名保留旧验证材料至其窗口全部到期，不恢复旧授权。受支持的 Executor 账本备份恢复/克隆工具必须在开放接单前生成并持久化 recoveryEpoch 与新签名权威，不能从可能一并回滚的备份值推导“仍是原权威”；旧窗口全部失效，普通进程重启才可沿用原权威。不能检测任意绕过恢复流程的整盘静默回滚，因此不支持用旧 DB 冒充未回滚权威；可检测的 revision 回退一律隔离，不自动执行。

result ACK 按 execution identity、terminal revision 和 digest 幂等。相同 ACK 重发返回已确认结果；不同 digest 或非终态 ACK 拒绝且不释放载荷。ACK 应答丢失由 Runtime 从已提交业务记录重发，不再重新接收或执行工具。

工具必须声明运行期限和可取消能力；建议默认最长 10 分钟，显式支持的长任务配置可更长。期限到达触发工具取消，确认进程退出后再记录终态；不响应取消则保留不确定性和 intervention_required 健康原因，占用的预算可见但不能无限接纳新工作。离线未 ACK 超过 24 小时告警而不删结果，可由原 Runtime 恢复交接，或显式导出并验证接收后解除保护。不能把 owner 离线当作撤销其执行或丢弃结果的授权。

本地 Message、Thread 创建和用户命令的最小幂等身份可随业务历史/实体保留；完整参数与排错副本仍可过期。辅助自动任务以所属业务版本和已消费游标防重复，不能把每次心跳包装成永久业务事实。

### 7.7 工具宿主和内置工具

Agent 的协议循环、租约和账本维护不能被慢文件或插件同步代码阻塞。ToolRunner 采用有界 worker/受管子进程执行，执行槽与连接槽分离；取消先请求 handler 收尾，再按已声明的进程身份终止。进程 PID 必须配 startTime/bootId 验证，不能误杀复用 PID。worker 隔离用于生命周期和响应性，不宣称为强安全沙箱。

| 工具 | 保留的正常契约 | 重写必须补足的边界 |
| --- | --- | --- |
| read_file(path) | UTF-8 文本、path、truncated；最多 60000 字符，最多读取 240004 字节，NUL 二进制拒绝 | 路径和长度在执行前校验，读取取消/deadline 可响应；不让大文件先全部进内存 |
| read_image(path) | PNG/JPEG/WebP 签名识别，最大 4 MiB，多模态语义结果 | stat 和实际读取都限额，素材引用可持久，错误和取消可关联 |
| search_files(pattern,path?) | JS 正则，默认 cwd；跳过 .git/node_modules/dist/target/.next/.pico，深度 18、单文件 1000000 字节、200 matches/30000 字符、单行 2000 字符，truncated 明确 | 无效 regex、越界和超时不拖住 Agent；保留 120 秒默认搜索期限 |
| apply_patch(patch) | 文件增删改及 unified hunks，上下文严格匹配；返回 changed paths | 保留逐文件写入且不保证整 patch 回滚的语义，新增逐文件进展和取消检查；失败仍记录已经修改的文件 |
| shell(command,timeout_ms?) | POSIX sh 或 Windows cmd，默认 120 秒，允许 1–600 秒，返回 exitCode/stdout/stderr；可读结果每路保留尾部 40000 字符 | 真正 runtime 参数校验，原始流按第 9/10 部分记录；非零退出不自动改 Execution 状态；无限输出及进程树取消明确 |

scoped 模式拒绝绝对路径、上跳和真实路径/symlink 逃逸；Host 模式保持宿主路径访问能力，工作区只是 cwd，不是隔离边界。workspace download 始终是工作区内普通文件能力，不能因为 Host 工具可越目录就允许下载端点越界。shell 不通过 safePath 形成 OS 沙箱。

本部分审阅点：确认新账本身份、纯查询、结果交接和到期拒绝窗口；建议首次提交窗口默认 24 小时，已接纳任务不受该时长限制。无限保留紧凑 tombstone 是替代方案，但不满足执行次数增长时非业务账本严格有界的目标。

## 8 连接 进程 容器和工作区生命周期

### 8.1 独立的状态机

| 状态机 | 状态和约束 |
| --- | --- |
| 连接观测 | inactive、connecting、ready、unreachable、incompatible、draining；与执行事实分离 |
| Agent 进程 | stopped、starting、ready、stopping、failed；有 bootId 和 supervisor 身份 |
| 本地容器 | absent、created、running、paused、stopping、stopped、updating、recovering；owner 和 journal 独立 |
| 工具执行 | pending、running、completed、failed、interrupted；submission/effect certainty 为附属字段 |
| 活动租约 | held、expired、released；作用于资源保持，不表示 Thread 运行或授权 |
| 环境变更事务 | planned、prepared、applied、verified、committed、rolling_back、recovery_required |

容器被外部 pause、删除或更换时不自动猜测修复。absent 只在确认首次创建或显式重新配置时允许创建；已经存在过的独立工作环境丢失时，先暴露恢复问题，不建空容器掩盖数据丢失。

### 8.2 心跳和活动引用

租约由 runtimeInstallationId、session generation、leaseId、purpose 和随机 token 标识，purpose 为 viewer、thread、plugin 或 operation。续租带单调 renewal sequence，旧续租和旧 release 不能覆盖新状态。Agent 用自身单调时钟计算 TTL，不比较客户端墙钟。

建议 TTL 60 秒，每 20 秒续租并加入小幅抖动；一个环境多条活动引用聚合成有限租约，避免每个 UI 定时器重复启动连接。运行中的工具和正在接纳的请求是 Agent 内在活动屏障，不依赖 Runtime 还能发心跳。Agent 重启后有恢复宽限，先核对账本及本地进程，再判断 idle。

viewer 只在页面可见且当前 Thread 被查看时续租，断连后靠 TTL 释放；Thread 本身长期存在不保持容器运行。插件租约必须有限 TTL、有 owner 和卸载清理，不能用永久 active 标志。只读目录列表、日志查询和 inactive 状态检查不唤醒环境；用户查看 Thread 按现有体验可以唤醒。

### 8.3 空闲释放顺序

当所有租约到期、没有活动工具、没有接纳/更新/文件变更事务时，Agent 先建立 draining fence。此后拒绝新工具接纳，仍允许 query、interrupt、result ACK 和 release；等待已有接单临界区退出，落盘状态和日志，再结束 Agent。

本地 Container supervisor 收到正常 idle 结局后结束 PID 1，使容器停止，不能被 restart policy 立即拉起。停止后释放 CPU、内存、端口监听和网络运行状态，保留容器对象、可写层、工作区及 ledger 卷。本地 Host 同样空闲退出受管 Agent；Remote Host 只释放当前客户端连接，服务端是否退出由其明确管理策略决定。

ConnectionManager 在无引用且无未完成请求后关闭空闲 socket/HTTP pool，删除 session 缓存。状态轮询不能自己制造活动租约，形成“因为在查状态所以永远不空闲”的循环。

### 8.4 进程与平台边界

本地环境管理器为 Agent、supervisor、Podman/conmon/网络 helper 建立独立于 Runtime 服务退出的托管范围。POSIX detached 不等于脱离 systemd cgroup；不能靠 unref 保证存续。Linux 使用可验证的独立 service/scope 或外部 supervisor；其他平台实现相同生命周期端口并报告能力。

Runtime 退出时只释放自身租约。用户显式 Interrupt、环境 Stop、Restart 或更新按照各自命令处理，不混入 Runtime 的网络连接关闭。显式 detach 的用户后台进程仍属于工作环境普通进程，框架不按“没有 Thread 活动”自动 kill；容器 idle stop 对这些进程的影响必须在工具/环境能力中明确，插件如需持续运行应持有有限续租或采用外部托管。

### 8.5 手动更新和重启

兼容版本继续工作并显示现有更新提示；不兼容则阻止新工具调用。Toolbar Update 只打开提示，用户明确提交才更新。更新前拒绝新接纳，确认没有活动执行及工作区事务，保存 bundle/version 备份和 journal，安装后验证协议、版本、账本身份及租约能力。应答丢失先查版本，不重复上传。

Container Restart 仅对现有受管容器、空闲执行和无迁移事务开放；不删除容器或工作数据。旧容器升级通过一次性迁移器处理，迁移后不长期保留 health-marker、旧 runner 和新 supervisor 三套自动生命周期。回滚未完成时进入 recovery_required，后续不能继续正常工具调用。

更新/重启的等待建议上限 30 秒，到期返回 busy 和具体阻挡引用，不无限等待、不隐式 Interrupt。需要先停止长任务时由用户用现有 Interrupt 再重试；无法取消的工作转人工恢复。强制停止若未来提供，必须独立显式动作并记录可能部分副作用，不藏在普通 Restart 失败重试里。

### 8.6 工作区和容器归属

工作区真实路径或独立 workspace volume 是业务资源。容器复用由 WorkspaceRegistry 决定，不由临时 socket 决定。多个 Thread 指向同环境时共享其生命周期引用和锁；同一真实工作区只选一个已配置容器，不因 Thread 转 Project 换掉账本。

独立根 Thread 转 Project 时锁定整棵树及目标路径，检查空闲与空目标目录，规划环境采用，暂存复制并逐项检测冲突，再提交业务绑定；失败按 journal 回滚。重启后先处理未完 journal。禁止在事务提交前广播完成，禁止删除唯一文件源或仍被回执使用的旧 volume。

默认自动资源释放只 stop，不删除容器、可写层、镜像和卷。通用 Podman prune 不属于清理器。若未来允许删除可重建环境，必须单独 opt-in，提供可重建声明、无业务引用证明、工作数据独立验证和恢复路径；不能仅凭“几天没用”推断可删除。

本部分审阅点：确认 idle stop 默认、独立托管范围、跨 Runtime 租约和工作数据保护；容器自动删除保持关闭。

## 9 行为记录和排错契约

### 9.1 记录层级

| 层级 | 必须回答的问题 | 可靠性 |
| --- | --- | --- |
| 业务事实和当前状态 | 用户提交了什么、系统接纳了什么、现在哪一步、已确认结果是什么 | 原子持久，业务保留 |
| 操作审计 | 谁因何原因，在何目标、版本和状态下执行了什么，如何结束 | 接纳后可靠，有限保留 |
| 原始排错流 | stdout/stderr、模型输入详情、分段输出、协议解析细节 | 按接纳边界落盘，有大小/时间/敏感信息政策 |
| 指标和聚合 | 连接成功率、延迟、字节、调用数、资源水位 | 可重建或聚合；不能代替单次接纳回执 |

可靠记录不等于永久记录。日志期内每个受控动作可追踪；超期后历史和必要回执仍正确，界面明确细节已过期。不能用抽样丢掉必须记录的提交、终态、授权或清理决定。

### 9.2 事件结构

事件至少包含 schemaVersion、eventId、component、eventType、operationId、attemptId、parentOperationId、actor、目标标识、相关 Thread/execution/batch、前后 revision、event time、duration、outcome、errorCode、inputDigest、outputDigest 和数据引用。跨机器顺序使用局部序号与因果关系，不按各机器时间戳强行全局排序。

日志级别不能决定是否保留业务必要事件。debug 可以关闭低层细节，但不能关闭 accepted、dispatch、terminal、permission decision、context replacement、resource transition 或 cleanup result。重复请求也记录 duplicate/replayed 结局，不能伪装成新执行。

### 9.3 Runtime 事件覆盖

| 类别 | 必须记录的动作 |
| --- | --- |
| 命令入口 | API/命令/集成输入的校验、接纳、拒绝、重复及取消 |
| Thread | 创建、改名、消息投递/消费、pause/continue/interrupt、loop 进入退出、调度等待和异常 |
| 模型 | 选择冻结、实际输入版本、物理 attempt、授权刷新结果、流终结、usage 和响应提交 |
| 工具 | 可见面解析、参数校验、授权、批次分发、提交确定性、输出接纳、结果交接及恢复查询 |
| 上下文 | 当前态 mutation、摘要计划/结果、replace 决定、冲突/rebase、rewind/restore、来源验证 |
| 插件 | 加载、激活、停用、重载、注册回滚、状态修改、能力拒绝和后台任务 |
| 集成和 MCP | 连接、配置、启动、发现工具、来源过滤/路由、调用、断线和停止 |
| 资源和运维 | 租约、进程/容器操作、工作区迁移、更新、drain、清理候选/执行/失败、容量背压 |
| UI 协议 | 订阅/重连、快照游标、草稿恢复结果、越权和无效消息；普通每帧渲染不写永久事实 |

Executor 对每个 info、validate、download、submit、query、resume、interrupt、output、ACK、lease、update 和 supervisor 动作记录对应接纳与结局。心跳可在短保留期结束后聚合统计，但保留期内的请求不能只剩一个“当前在线”布尔值。

### 9.4 输入 输出和敏感信息

精确执行参数与语义结果保存在受保护的业务执行记录，audit 保存 digest、来源及安全摘要，避免在多处复制潜在秘密。Provider/Executor 授权头、Cookie、token、OAuth 交换正文和完整进程环境禁止进入通用日志。脱敏在日志构造前完成，不靠前端隐藏。

工具输出可能包含用户文件或敏感数据；受保护业务存储与普通诊断导出分别授权，导出默认脱敏。不能既承诺保存任意原文又宣称能自动识别所有秘密。图片和 opaque replay 通过受保护引用处理，详情只给出必要元数据。

stdout/stderr 以有序分段、字节 offset 和 checksum 保存；现有工具卡继续显示原有大小的可读结果，完整已接纳排错流可以在日志期内导出。达到单任务或全局输出预算时，建议停止接纳输出并尝试取消产生无限输出的任务，记录 output_limit 和不完整范围，不能静默吞字节后标 complete。这个行为需要作为工具策略变更审阅。

### 9.5 记录失败和故障语义

| 情境 | 必须行为 |
| --- | --- |
| 接纳事务/Outbox 写失败 | 不返回成功接纳，不开始新副作用 |
| 审计 exporter 故障 | 保留 Outbox，退避并显示水位；到上限后背压 |
| 工具已经开始后存储失败 | 尝试停止接纳新工作，保留可用分段，结果明确 unknown/记录失败；不能把未持久结果确认成功 |
| Runtime 未保存远端结果 | 不 ACK，Executor 保护结果供后续恢复 |
| 进程崩溃 | 下次记录启动恢复边界、最后 durable offset 和未完成操作；不补造崩溃期间事件 |
| 磁盘完全不可写 | 返回明确不可接纳状态；紧急只读健康信息可报告故障，不能承诺该响应也已落盘 |
| 清理日志 | 有清理运行回执、范围、数量、字节及失败原因；不在同一批中删掉自身未导出的记录 |

不递归尝试把“日志写失败”无限写回同一个失败日志。使用有界应急错误通道和持久存储恢复标记；必须承认物理存储故障和未观测输出的边界。

### 9.6 排错查询

提供经过认证的 operation/execution/Thread 查询和导出接口，可以看到因果链、状态版本、接纳/发送/确认、Executor 身份、最后输出水位、资源迁移 journal、清理和过期信息。先沿用现有 Model Input、Tool Card、Developer 诊断入口；详细导出可以通过运维命令提供，不为本次重写增加新页面布局。

本部分审阅点：确认强制审计与有限保留并存、精确参数/结果与脱敏诊断分离、输出超预算策略，以及不保证通用副作用物理 exactly-once。

## 10 资源预算和自动清理

### 10.1 目标和计量范围

在业务历史、工作目录和有效当前态不增加的条件下，内存、句柄、连接、运行容器、审计磁盘、缓存、临时文件和发布资源应随时间进入稳定平台，不能随打开过的 Thread 数或运行小时数持续增加。

持久历史、有效上下文分支、用户记忆、最小计费/幂等索引可以随真实业务量增长，但应单独报告其大小，不能把心跳或整份状态重复快照归类为业务数据来逃避预算。计费明细若需要长期逐调用查询，只保留紧凑用量行，不复制完整 prompt 和输出。

### 10.2 建议默认值

以下是待审阅的初始工程预算，不是旧实现承诺。容量由全局和 owner 双重限制，先达到者生效，不能把单进程上限乘以无限环境数。

| 资源 | 建议默认 | 触限行为 |
| --- | --- | --- |
| viewer/plugin 租约 | TTL 60 秒，20 秒续租 | 到期释放对应活动引用 |
| 无引用连接池/session | 60 秒空闲 | 关闭 socket，释放定时器和 session 缓存 |
| 无活动 Agent/Container | 60 秒空闲后排空停止 | 停进程/容器，保留全部业务数据 |
| idle Thread 内存状态 | 5 分钟、最多 128 个，另限 32 MiB 缓存 | 卸载内存，下一次从当前态表恢复 |
| 模型生成草稿 | 单流 128 Ki UTF-16 单元，总 2 Mi，最多 128 流 | 丢弃可恢复缓存并返回 gap，不影响完整结果持久化 |
| WebSocket 队列 | 每客户端 1 MiB 或 1000 事件 | 提示 resync 并关闭慢连接，不拖累全 Runtime |
| 模型并发 | 每 Runtime 4，排队长度 128 | 公平等待，超额拒绝/暂停并可解释 |
| 工具并发 | 每 Executor 8，总待接纳 256，单批最多 64 | 有界并发；不退化成逐个同步调用 |
| Runtime 审计与详情 | 7 天、总 256 MiB | 清理已完成且无保护引用的最旧记录 |
| 受管 Executor 诊断 | 每环境 128 MiB，当前主机汇总 512 MiB | 统一预算，先清旧诊断，再背压新输出/工作 |
| 心跳和普通探测明细 | 48 小时，包含在上述总额内 | 到期删除明细，可保留有界聚合 |
| 实际模型输入详情 | 24 小时、最多 100 份/64 MiB，包含在总额内 | 旧详情标 expired，当前态正文不受影响 |
| 单 execution 原始排错流 | 16 MiB，包含在 Executor 预算内 | 显式 output_limit，按策略取消；语义结果单独受 schema 约束 |
| Outbox | 16 MiB 或 10000 事件 | 预警、限流；不能清理未导出事件换取继续副作用 |
| NotificationJournal | 15 分钟、最多 10000 事件/16 MiB | 超窗口或容量回收旧通知，落后客户端 resync；不删业务事实 |
| 临时构建/下载文件 | 完成后即清，孤立文件 24 小时 | 先核对活动事务和 journal 再清 |
| 旧成功发布资源 | 当前和前一成功版本为回滚基线；其余退役版本兼容期最多 7 天 | 按第 12.7 节结束旧客户端兼容后清；不可删除当前/回滚保护版本 |
| 容器对象/可写层/工作卷 | 默认不自动删除 | 只空闲 stop；显式清理另行授权 |

单条长任务、离线结果和故障 Outbox 可以暂时阻止一部分回收；预算不通过删业务证据解决，改用接纳背压。运行记录的“大输出”先验证 schema 的硬限额，不能等序列化完巨型对象才检查。

### 10.3 清理算法

清理器单实例运行，按分区有持久游标和有限 batch，避免同时扫描所有 Thread。每次先生成候选集，再在资源 owner 的事务里复核活动执行、未 ACK、业务引用、租约、journal 和回滚保护。标记 tombstone 后移动/删除可清理 blob，最后确认账目；崩溃后可幂等继续。

只有“超过保留期且无保护”才是时间候选；容量压力可先淘汰已结束诊断，但不能越过活动回执和业务引用。磁盘不足时停止新的昂贵接纳，保留恢复必需的预留空间。日志按分段回收，SQLite 使用增量空闲页回收/WAL checkpoint 的有界维护，不能每次删行都全库 VACUUM。

### 10.4 不同资源的保护条件

| 资源 | 禁止清理条件 |
| --- | --- |
| Executor 结果和输入 | 未终结、未被 Runtime ACK、仍在提交窗口保护内或有恢复事务 |
| Context unit/blob | 被当前 root、保留分支、历史素材或活动调用引用 |
| 环境迁移快照 | journal 未 committed/rolled_back，或仍是唯一数据源 |
| 旧发布资源 | 当前/回滚引用、兼容期限内的客户端仍可能请求 |
| Secret | owner 配置、有效授权或恢复流程仍引用；不按日志时间清理 |
| 工作目录/卷/可写层 | 默认全部排除自动删除；归档或隐藏不解除保护 |
| 进程 | 非 Pico 管理、身份/PID startTime 不符、明确 detached 用户进程 |

### 10.5 监测和长期验收

资源计量按 Runtime、Executor、环境和数据类别输出：活动/空闲连接数、租约/定时器/监听器、线程缓存、队列、各存储字节、水位、旧版资源、输出保护量和清理滞后。计量本身使用固定桶和有界标签，不能以任意 Thread ID 创建永久时间序列。

长期测试固定业务数据集，重复切换至少 1000 次 Thread、断连重连、启停插件、容器 idle/wake、日志轮转及模拟多日时钟。运行资源应回到预算内；不能仅看堆内存而忽略 sqlite/WAL、输出文件、conmon、网络 helper、监听器、旧 release 和孤立 volume。

本部分审阅点：确认 TTL 与容量建议、背压优先、业务保护、默认只停容器，以及长期资源增长的明确验收口径。

## 11 插件和完整功能契约

### 11.1 宿主契约

插件 manifest 声明 id、version、API version、Runtime/Executor/UI entrypoints、模型调用能力、默认工具可见性、所需服务能力和明确的管线顺序。重复 ID、无效工具 schema、路由或 UI 贡献整项拒绝，不能半注册。

注册先暂存、校验后原子发布；有活动 invocation 的旧插件 generation 保持到工作结束，或拒绝本次重载，不强制替换运行中的 handler。注册失败清理内存贡献；已经通过服务提交的持久业务写不反转。初始化迁移和后台动作是独立、可审计命令，不靠一个跨 await 的 activate 全库事务。

插件只能通过所属作用域 state port 修改当前态，通过 context proposal 改上下文，通过模型服务发辅助请求，通过分发器执行工具；读取历史可分页、订阅只交付提交后事件。事件订阅不是持久队列，边界任务另用持久 cursor。卸载清理 timer、listener、MessagePort、worker 和 lease，不删除业务状态或用户配置。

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

保留当前 CSS/主题/public 资源、index.html 外观初始化和 CSS 导入次序，以现有 JSX 的标签、顺序、class、尺寸、文案和可访问性名称为基线。允许抽出状态和事件协调，但不新增 wrapper、不合并外观相似却语义不同的控件，不借重写改变工具栏、弹层、设置或移动端布局。

“Model More 参数”“移动端 Toolbar More”“插件 Select”和“模型选择菜单”分别验收。样式相似不代表它们能共用一套定位和焦点行为。新增内部状态通过既有 status、notice、详情和错误区域呈现；必要的“日志过期/资源忙”内容变化单列，不改变布局。

建议固定 1440×900、1024×768、768×1024、390×844、320×640 视口及同一字体、主题、缩放和固定测试数据，保存视觉基线。覆盖 light、dark、可用插件主题、个人背景、portal、移动侧栏和 More；动画和时间字段固定后比图。DOM/CSS 等价不是截图验证，截图等价也不替代键盘、触屏和焦点验证。

### 12.2 可见组件和输入行为库存

| 编号 | 组件和输入 | 预期行为与状态归属 |
| --- | --- | --- |
| UI01 | AuthGate 初载、token 登录、登出 | 状态未明时等待/可重试，合法会话才进入 App；网络故障不直接认定凭据失效 |
| UI02 | 欢迎/空页新建入口 | 保持创建 Thread、Project 和设置位置；不把 Chat、Host、Container、Remote 的选择合并 |
| UI03 | 独立 Threads 和 Projects 折叠 | 分别保持折叠状态和当前选择，沿用当前侧栏滚动结构 |
| UI04 | 项目列表 Expand、项目展开 | 保持初始五项与每次增加五项/Thread 每页十项的体验；列表缓存不做无限预取 |
| UI05 | 侧栏 Thread 活动排序 | 使用现有最近用户来源消息时间及既有 tie-break，普通刷新或 Agent 状态更新不改变活动含义 |
| UI06 | 项目/Thread 切换 | 旧请求、工具列表、模型响应不能覆盖新选择；列表和快照各自在自己的 owner 内原子应用并按 generation 对账 |
| UI07 | 新建 Project/Thread 表单 | 校验名称和路径类型；远端填写所选连接和远端路径；创建后固定绑定 |
| UI08 | Thread 转 Project/附加工作区 | 现有入口和确认不变；繁忙、非空目标、冲突和恢复失败明确反馈 |
| UI09 | 标题与 Thread 信息 | 表单草稿本地，保存后服务端持久；自动标题不能覆盖用户改名 |
| UI10 | 归档、恢复、隐藏 | 归档停止的整棵子树；恢复仅指定 Thread，不自动恢复全部 Child；隐藏需已归档，不删除历史或工作文件 |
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
| UI28 | Markdown/文件下载 | GFM 和既有修复规则保持，相对文件链接路由到所属 Thread 工作区；重写补足下载取消向上游传递 |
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

有异步请求或可提交操作的组件，逐项标注适用的 idle/loading/success/empty/error/disabled、重复输入、取消和迟到响应；纯展示与静态选择控件只验收实际适用状态，不虚构生命周期。组件库存用于行为验收，不能只实现正常截图。

### 12.3 Web 客户端状态所有者

SessionController 只拥有当前 Thread 的快照、snapshotRevision、eventCursor、请求 generation 和重试；ListController 拥有 Project/Thread 列表缓存与原子变更；DraftController 拥有尚未接管的模型草稿。App 保留展示组合，不各自维护第二套网络和排序算法。

弹窗打开、hover、焦点、设置草稿和滚动属于页面状态；主题/背景/composer 草稿属于浏览器本地偏好；业务状态来自 Runtime。Thread notice 按 Thread ID 归属，切换不能串到另一 Thread。每次异步请求绑定 owner ID 和 generation，成功和失败都必须做所有权检查。

### 12.4 查询 快照和事件

以下版本、游标和重放属于重写协议，当前实现尚不提供完整保证。查询接口从持久当前态和有界历史页构建一致快照；snapshotRevision、当前 branch 和事件 cursor 在同一读事务中取得。cursor 是通知逻辑提交序号：业务事务在写 notification 目标时同时递增持久计数器；纯 audit 事件不占通知序号。快照取得已提交通知水位，不能只用异步 exporter 已转存的尾部。首次轻量快照可以不加载详情，但不能向 UI 提供错误活动路径。当前态读取不需等待全历史分析。

业务事务 Outbox 的通知目标转存到有界 NotificationJournal；完成第 3.4 节全部消费目标后允许回收 Outbox，重连从 journal 补放，不从已删除的 Outbox 或审计文件猜事件。转存严格推进连续通知水位，遇到尚未转存的事件需等待而不提前宣告追平；journal 另持久保存最早可用水位，全部内容过期后也能明确拒绝旧 cursor。两者使用同一事件身份，只有一套业务 writer。有限窗口过期时返回 resync_required，不能承诺永久重放。事件 cursor 与 Canonical record seq 分开：前者推进网络同步，后者索引历史。过滤订阅使用服务端 watermark 表达合法跳过，不能按全局序号不连续误判消息丢失。

首次订阅使用 snapshot 返回的 cursor；重连提交最后完整应用 cursor。服务端返回 replaying/ready 和 watermark，或 resync_required（window_expired、cursor_invalid、overflow、branch_changed）。落在可用范围内则补放后进入 live，落在范围外则客户端保留未提交 composer 草稿并重新取快照。客户端通过已协商的 decoder 识别这些结果；不支持该版本的旧客户端由 HTTP 握手/版本门面要求刷新，不能向它发送一个无法识别的新事件后假设已处理。

快照请求期间暂存最多 1000 个/有界字节事件，按快照高水位重放较新事件；溢出、branch 改变或 revision 冲突转完整同步。旧请求在 Thread 切换后取消应用。当前上游/浏览器断线只影响观测，不让前端自己修改工具结局。

### 12.5 草稿和慢客户端

模型草稿的 UI offset 继续使用 JS UTF-16 单元；Executor 原始输出使用字节 offset，协议和转换索引必须分别标识。Emoji、分段边界、重复/重叠和缺口要专门测试。

连接恢复先尝试补草稿，再按 executionId 向稳定快照交接。只有 Canonical Assistant/终态与当前活动路径匹配且已可见时撤下草稿；失败的部分文本仍不能变为普通 Assistant。草稿缓存过期或 Runtime 重启后返回 gap/unavailable，不为恢复显示重新调用模型。

慢 WebSocket 客户端超过发送预算时收到 resync 提示并关闭连接；不会拖住 Runtime shutdown 或无限积累队列。重连使用有上限退避与 jitter；401 检查会话，不把普通网络错误当登出。

### 12.6 HTTP 认证和错误

保留当前单用户 Cookie 会话：非回环必须配置足够长度 token；HttpOnly、SameSite、HTTPS Secure、会话撤销与 token 更换失效语义保持。插件静态 UI 是不含秘密的发布资源，状态 API 需要认证；插件写入另验证同源，插件 frame 只能请求自身能力。

公共入口统一验证 DTO 的对象形状、字符串/数组/长度、游标、有限数字、枚举和状态前置条件。明确 DomainError 映射为稳定安全 code/status；未知异常不返回任意 message/cause。Secret、工作区内部路径和上游正文按授权决定，不能因排错新接口泄漏。

保留旧成功 DTO 和主要路由作为现有 UI 的应用门面，新增内部协议字段通过单一适配层转换。内部 StateStore 不继续复制旧 SQLite 格式；一次迁移后不得在每个 handler 保留新旧双写分支。旧客户端不兼容时明确要求刷新，不能悄悄丢弃其命令。

### 12.7 客户端版本和发布资源

客户端初载/重连通过现有 info 门面协商 clientBuildId、协议能力和兼容截止时间。仅在新内核可安全提供旧门面时接受旧版本；重写切换时无法兼容的旧客户端使用现有连接 notice 提示刷新，并停止接纳其新命令。旧版 decoder 没有版本握手时，由它已识别的连接失败/不兼容状态触发同一刷新路径，迁移夹具必须验证，不能只为新 UI 加一个新 event type。

当前和前一成功版本保持可启动回滚；额外退役版本从退役起最多兼容 7 天，受支持客户端租约不延长该绝对截止。该版本的全部懒加载资源在其兼容期内保留，不逐文件提前删；到期先撤销 API/WS 兼容和续租，再清资源。过期资源返回明确 410/version_expired，不能回落成 index.html 导致隐晦脚本解析错误。已打开页面通过当前 notice 和初始页内的恢复逻辑提示刷新，不新增界面布局；未提交草稿保留。

兼容期限不是所有发布都保留 7 天的保证：建议当前/前一版本之外额外保留最多 3 个成功 release，全部成功发布资源合计最多 256 MiB。容量不够时阻止继续发布并先安排兼容版本退役；不删除仍在承诺兼容期内的资源腾空间。当前/前一版本必须计入总预算，单个 release 即超限时发布失败并给出原因。迁移/回滚的临时受保护工件单独计量，完成操作后回收。不能因用户页面长期不关闭而无限保留所有历史版本，也不能把定时刷新当成可丢未提交输入的授权。

本部分审阅点：确认 UI01–UI40 和视觉基线覆盖足够，服务接口门面保留而内部状态重写；确认超期诊断和新资源状态使用现有位置呈现。

## 13 迁移 实施和验收

### 13.1 一次迁移和可回退发布

先冻结行为基线、真实测试夹具、样式资源哈希和 DTO/事件样本。旧代码仅供差分行为和迁移参考，不作为新实现持续 import 的第二内核。工作在隔离分支/目录，保留原工作树和未跟踪内容；此设计草案不授权重启或替换生产。

迁移在一致性备份上离线演练，检查空间、schema、Thread/record ID/seq、活动分支、模型选择、插件行、独立工作卷、容器采用关系、secret 引用和未完成 execution。不能在验证目录中连接真实 Provider 或执行原工具。

| 旧数据 | 新数据目标与校验 |
| --- | --- |
| 原始 Message/Assistant/tool_result | 保留 ID、seq、正文、模型来源和必要素材引用；分页和分支结果一致 |
| 旧 workflow facts/视图 | 一次导入当前 Thread/插件/执行/选择状态；保留原库/历史归档，不继续产生全 map 快照 |
| 旧 compact/rewind/Rolling | 按活动路径建立持久 ContextState、SummaryUnit、branch 和来源；无法可靠映射则暂停并列出原因 |
| 旧 Model Input 诊断 | 不就地删除或重写旧 Canonical；按历史归档保留旧事实，新请求改用有限详情库 |
| 权限和审批 | 保留 pending/allowed/denied 等决定与精确调用绑定；不批量升级 allow |
| 模型和 Provider | 能可靠映射才保存完整选择；未知组合保持需选择，不套用当前全局默认 |
| 私密配置 | 由私密迁移端口传递和验证，不进入导出清单、日志、命令行或审阅文档 |
| v2 Executor ledger | 先观察未完执行和结果，明确 quiesce/交接后由一次迁移工具导入；不为了清理删除旧去重证据 |
| 工作区和独立卷 | 验证真实 owner、路径、文件计数/摘要与冲突；保持用户内容和容器可写层 |
| 浏览器本地偏好 | 保留原存储 key 和读逻辑，包含主题、背景和 composer 草稿 |

新 Agent 不兼容 v2 时沿用现有不兼容提示和手动升级；不为“无感”保留永久双协议执行内核。新协议启用回执回收前，旧提交路径必须关闭或迁移；不能让旧客户端绕过到期拒绝。多台 Remote Host 可以分别迁移，未升级连接明确不可新执行而仍可诊断。Web 发布同时演练第 12.7 节的旧客户端握手、拒绝不兼容命令、懒加载、过期与保留草稿刷新，不能先清旧资源再发现旧页面无法恢复。

回滚恢复一致的业务数据库、Agent ledger、窗口权威代次和客户端版本，不只回滚 JS bundle。Agent 备份恢复必须创建新的恢复代次，旧窗口失效；不能让旧备份以原接纳权威重新执行旧请求。保留恢复所需旧工件，完成验证前不清理；迁移不自动删除旧库和唯一文件源。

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
| A13 | admissionWindow 过期、时钟回退、签名轮换、备份恢复 | 旧请求永不重新接纳，恢复代次变化可观察 |
| A14 | 多 Runtime/Thread 共享环境，旧 release 延迟 | 不撤销别人的租约，不提前停止运行任务 |
| A15 | idle/wake/start 和 draining 同时到达 | fence 有单一胜者，新工具拒绝可重试，不丢任务 |
| A16 | Runtime 退出而外部工具继续 | 受支持托管范围保持任务，重启查询并交接结果 |
| A17 | 长任务、取消不响应、离线未 ACK | 有 deadline/容量和 intervention_required，不无限增长或静默删除 |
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
| A30 | 插件加载失败/重载/停用/重复边界 | 无半注册，已接纳状态保留，句柄和租约释放 |
| A31 | MCP stdio 确认变更、私网和跨站 token | 确认绑定有效目标，敏感数据不外发 |
| A32 | 审计/Outbox/磁盘满/无限输出 | 背压、不假确认、无静默丢失或无限队列 |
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

没有真实生命周期或可替换边界的代码不额外拆多层空壳；有独立副作用的代码不能只靠 UI 布尔值串接。兼容代码只留在一次迁移或明确版本门面，有退出条件。所有新 timer/map/cache/订阅都指定释放者和上限；所有新数据都说明是否业务持久、能否过期和引用关系。

完成一部分先做该部分的输入矩阵与故障验收，再整合；不得因为整体重写而一次性合入无法审阅的所有模块。设计偏离在审阅记录里写明理由、影响和替代，不把实现者临时选择悄悄升级为产品语义。

本部分审阅点：确认一次迁移路线、实施切片、验收矩阵和发布独立授权；批准设计不等于确认测试已经通过。

### 13.5 入口 组装 构建和运维组件

这些组件也是重写范围；不能只重写主循环而继续依赖隐式启动副作用或无法回退的发布脚本。

| 组件 | 保留的职责与输入 | 重写契约与注意 |
| --- | --- | --- |
| Runtime 启动入口 | start-runtime.sh 可给一个非空 bind address；服务读取 PICO_HOST/PICO_PORT、DB、插件目录和生产模式配置 | 先校验配置/路径/端口/认证，再取得 DB owner、迁移与恢复状态、注册依赖，最后开放就绪；失败逆序释放已经取得的句柄，不遗留监听器或后台任务 |
| 服务组装 | server.ts 当前组装 Store、Cookie sessions、Runtime、HTTP/WS、开发 Vite 或生产静态资源 | 新入口只负责组装；配置对象一次解析后注入 owner，模块不自行多次读取可漂移环境变量；health 区分 liveness、readiness 和 draining，启动失败不伪报 ready |
| Agent 启动入口 | start-executor.sh 与 agent.ts 使用同一 Agent bundle；host/port/token、workspaceRoot、filesystemMode、ledgerPath、版本、supervised 和 idle 配置 | host/scoped、直接启动/受管启动明确协商；无效 mode/端口/期限拒绝，不把拼写错误默认为另一种环境；恢复 ledger 和 authority 后才接单，update/idle/signal 全走同一关闭状态机 |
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
| 领域和公开传输 | [types](../reference/src/core/types.ts)、[runtime contracts](../reference/src/contracts/runtime.ts)、[events](../reference/src/contracts/runtime-events.ts)、[validation](../reference/src/contracts/runtime-validation.ts) | Thread/Execution 枚举、snapshot、草稿和边界 decoder |
| 存储 | [Store](../reference/src/core/store.ts)：transaction、appendCanonical、commitModelStep、setPluginState、rebuildWorkflowViews | append-only、事务、诊断 best effort 和全状态 workflow 副本 |
| 主循环 | [Runtime](../reference/src/runtime/runtime.ts)：startLoop、performStep、runModelStep、runToolBatch、interrupt | 单循环、并发批次、暂停和恢复 |
| 上下文 | [ContextState](../reference/src/runtime/context-state.ts)、[Canonical projection](../reference/src/contracts/canonical-projection.ts)、[compaction](../reference/src/runtime/compaction-coordinator.ts) | 当前缓存仍从历史构造，分支、结构压缩和 CAS |
| 计量和来源 | [token accounting](../reference/src/runtime/context-token-accounting.ts)、[token history](../reference/src/runtime/context-token-history.ts)、[summary evidence](../reference/src/runtime/context-summary-evidence.ts) | 观测用量身份、严格增量和通用来源证据 |
| 模型 | [catalog](../reference/src/model-catalog/catalog.ts)、[transport](../reference/src/runtime/model-transport.ts)、[Chat](../reference/src/runtime/model.ts)、[Responses](../reference/src/runtime/responses-model.ts) | 实例选择、冻结、协议解析和物理尝试 |
| 工具和分发 | [catalog](../reference/src/tools/catalog.ts)、[tool surface](../reference/src/runtime/tool-surface.ts)、[tool contexts](../reference/src/executor/tool-context.ts) | source/target 分离、碰撞和 Executor 无 Thread |
| Agent 协议 | [server](../reference/src/executor/remote-server.ts)、[client](../reference/src/executor/remote-executor.ts)、[ledger](../reference/src/executor/remote-ledger.ts) | 持久接纳、GET 恢复 pending、未知提交与保守恢复 |
| 生命周期 | [activity](../reference/src/runtime/executor-activity.ts)、[Host](../reference/src/executor/host-executor.ts)、[Container](../reference/src/executor/container-executor.ts)、[supervisor](../reference/src/executor/container-supervisor.mjs) | 多租约、idle stop、更新和托管差异 |
| 环境迁移 | [workspace coordinator](../reference/src/runtime/workspace-coordinator.ts)、[legacy update](../reference/src/executor/legacy-container-update.ts) | 锁、采用容器、暂存复制、journal 和回滚 |
| 工具实现 | [tools](../reference/src/executor/tools.ts)、[limits](../reference/src/executor/tool-limits.ts)、[download](../reference/src/executor/workspace-file.ts) | 文件/图片/搜索/patch/shell 限额及真实路径保护 |
| 插件平台 | [Host](../reference/src/plugins/host.ts)、[services](../reference/src/plugins/services.ts)、[pipeline](../reference/src/core/pipeline.ts)、[plugin guide](../reference/plugins/README.md) | owner、激活残留、能力、五阶段和动态入口 |
| 全部插件 | [plugin sources](../reference/src/plugins)、[plugin packages](../reference/plugins) | 第 11 部分按功能逐项对应 |
| Vision 全链路 | [projection](../reference/src/plugins/vision.ts)、[multimodal contract](../reference/src/contracts/multimodal.ts)、[vision tests](../reference/src/plugins/vision/test/vision.test.ts)、[structured compaction tests](../reference/test/structured-compaction.test.ts)、[Tool Card](../reference/src/web/tool-card.tsx) | Executor 读图、投影附图、Provider 编码和公开元数据展示分开，第 11.8 节记录当前边界 |
| 插件可见统计 | [Usage registration](../reference/src/plugins/usage.ts)、[Usage UI](../reference/plugins/pico.usage/webui/usage.js) | 报告/筛选/费率及 composer 统计贡献，不能因不在 src/web 就遗漏 |
| 入口和构建 | [Runtime launcher](../reference/scripts/start-runtime.sh)、[Executor launcher](../reference/scripts/start-executor.sh)、[Agent main](../reference/src/executor/agent.ts)、[plugin build](../reference/scripts/build-plugins.mjs)、[bundle](../reference/src/executor/bundle.ts)、[package](../reference/package.json) | 配置、supervised/idle、构建与启动相分离 |
| 发布组件 | [deploy](../reference/scripts/deploy-production.mjs)、[manifest](../reference/scripts/deploy/manifest.mjs)、[rules](../reference/scripts/deploy/rules.mjs)、[web publication](../reference/scripts/deploy/publish-web.mjs) | 显式范围、内容基线、隔离快照、版本入口与回退 |
| Server/auth | [server](../reference/src/server.ts)、[auth](../reference/src/server-auth.ts)、[errors](../reference/src/server-errors.ts) | HTTP、Cookie、WebSocket、插件同源和安全错误 |
| 前端会话 | [App](../reference/src/web/App.tsx)、[session coordinator](../reference/src/web/thread-session-coordinator.ts)、[session hook](../reference/src/web/use-thread-session.ts)、[lists hook](../reference/src/web/use-thread-lists.ts) | 快照事件竞态、列表原子更新和迟到请求 |
| 前端草稿 | [draft buffer](../reference/src/runtime/model-draft-buffer.ts)、[draft store](../reference/src/web/assistant-drafts-store.ts)、[handoff](../reference/src/web/assistant-draft-handoff.ts)、[history pages](../reference/src/web/history-pages.ts) | offset、gap、Canonical 交接与分页 |
| 前端视图 | [model selection](../reference/src/web/model-selection.tsx)、[tool card](../reference/src/web/tool-card.tsx)、[plugin view](../reference/src/web/plugin-web-view.tsx)、[UI protocol](../reference/src/plugins/ui-protocol.ts) | 模型参数、工具卡和受限宿主组件树 |
| 样式和外观 | [styles](../reference/src/web/styles.css)、[style inventory](../reference/docs/ui-style-inventory.md)、[style order](../reference/docs/ui-styles.md)、[themes](../reference/docs/ui-themes.md) | 原视觉、级联、语义控件差异和本地背景 |
| 构建部署 | [package scripts](../reference/package.json)、[deploy](../reference/scripts/deploy-production.mjs)、[deploy helpers](../reference/scripts/deploy)、[production flow](../reference/docs/production-deployment.md) | 显式范围、版本资源、凭据交接、systemd 和回滚 |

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

[核心意图 v5](../reference/design-docs/Agent_Harness_核心架构与设计意图记录_v5.md)和[实现锚点](../reference/design-docs/IMPLEMENTATION_GUARDRAILS_设计哲学与实现锚点.md)提供 Thread、消息、并发和边界的理由。[执行与事实设计](../reference/design-docs/REFACTOR_执行与事实边界_v1.md)明确旧事实/诊断区别；本次增强可靠审计，但不把可清理日志升级为唯一恢复来源。[状态队列设计](../reference/design-docs/CONTEXT_PIPELINE_状态队列与结构化压缩设计_v1.md)最后一节承认进程内投影、Rolling 写入未统一事务；第 5 部分补完这类目标。

[模型目录设计](../reference/design-docs/REFACTOR_模型配置与统一请求路径_v1.md)的显式选择和统一执行保留。[Rolling 设计](../reference/design-docs/ROLLING_CONTEXT_轮次胶囊与自动压缩设计_v1.md)与[Workflow 早期设计](../reference/design-docs/WORKFLOW_PLUGINS_功能与实现设计_v1.md)中的自动分层、旧 Goal/Todo 阶段描述不直接照搬。[行为保持重构](../reference/design-docs/REFACTOR_模块边界与行为保持_v1.md)的视觉及竞态保护保留，但其“不改数据库和协议”是旧轮次范围，不限制本次已明确要求的重写和迁移。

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
| D08 | 7 | 24 小时首次提交窗口，到期拒绝旧请求 | 换取远端去重账本可安全回收；不是任务最长时长 |
| D09 | 7 | query 纯读，pending resume 显式且原子 claim | 修正旧 GET 会启动工具的行为 |
| D10 | 4/8 | Runtime 退出不自动中断外部工具 | 平台须独立托管，不能支持时明确限制 |
| D11 | 8/10 | 空闲只 stop，容器/可写层/卷不自动删除 | 释放运行资源但不自动回收用户安装环境的磁盘 |
| D12 | 9/10 | 原始流超预算显式取消并记录不完整 | 改变原来静默尾部截断的排错流采集策略；UI 可读结果仍保留 |
| D13 | 11 | QQ 统一授权，Goal 独占控制调用硬校验 | 有意收紧旧旁路和提示词约束 |
| D14 | 10 | 表中 TTL、容量、并发作为初始默认 | 可调整预算，不允许靠无限队列满足可用性 |
| D15 | 3/12 | 实际 Model Input/详细 trace 过期 | 业务结果、当前上下文、用量与必要证据仍可读 |
| D16 | 13 | 一次迁移，旧协议不永久进入新执行内核 | Remote 逐连接手动升级，不能静默重建环境 |

审阅记录由用户反馈后更新：每部分记录同意项、修改项、未决项和受影响契约。当前所有部分与 D01–D16 均待审阅。实施必须先落实所依赖的决策，不把默认建议当成用户已经批准的配置。
