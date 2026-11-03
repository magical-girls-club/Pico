# Pico 模块交换与共享数据契约

> 2026-11-03 实施范围更新：用户已要求停止旧 Runtime，并归档现有数据。新实现采用全新数据格式，不提供旧数据库迁移或旧数据读取兼容；文中旧数据迁移/旧 Agent 兼容发布的要求不再属于本轮验收。新格式自身的重启恢复、版本契约、可靠结果交接与资源边界仍然必须实现。活跃设计、契约、运维和验收文档位于 `docs/`；旧代码与设计基线可从本地 `main` 分支查看，`archive/legacy-20261103T040538Z/` 只保留旧数据快照和需审计/恢复的持久状态。新版状态根默认是 `data/runtime/`，不读取或兼容归档中的旧数据库。

状态：重写接口设计草案。日期：2026-11-03。配套行为规范：[分层架构与行为契约设计](PICO_REWRITE_分层架构与行为契约设计_v1.md)。

本文定义模块之间允许交换的数据、生产者与消费者、提交边界及兼容规则。主设计的 G1–G6 定义行为，本契约定义承载这些行为的边界；修改内部算法、存储布局或第三方协议时，应尽量只改变所属模块及其适配器。这里的接口与类型是实现前的规范，不表示已经存在对应代码。

## 1 契约分层与所有权

### 1.1 四类数据分别演进

| 类别 | 可以依赖的内容 | 所有者与变更范围 |
| --- | --- | --- |
| 共享值 | 身份、版本证据、内容引用、命令应答与错误外壳 | 只维护必要的词汇和 codec，不纳入 Thread、模型或插件完整状态 |
| 模块公开契约 | 该模块发布的命令、查询、事件、只读快照与能力 | 发布模块拥有；消费者只能通过公开字段使用 |
| 外部传输 DTO | HTTP/WS、Executor 协议、插件 bridge、Provider/MCP wire | 对应边界适配器拥有；显式映射为模块契约 |
| 私有数据 | SQLite 行、内部树、调度索引、缓存、SDK/容器对象及句柄 | 所属模块可自行修改并负责迁移，不向其它模块导出 |

共享不等于共同写入。同一对象可以被多个模块读取，但只有一个状态 owner；跨 owner 的原子变化由有限的联合提交协调，不授予任意读写数据库的能力。公开 DTO 不通过继承数据库行或整个 Runtime/Thread 类型生成，也不使用 `Omit<PrivateState,...>` 充当长期契约。

### 1.2 交换方式

模块只通过四种方式交互：查询取得不可变视图；命令提出状态改变；提交后事件通知事实变化；持久引用传递大内容与来源。事件不负责跨 owner 同步提交，内容引用不负责授予访问权限。进程内实现可以直接调用窄端口，不要求增加 HTTP、消息总线或通用服务框架。

每个公开契约必须登记 owner、消费者、输入/输出、验证、幂等、提交点、取消、错误、版本、数据寿命。没有跨模块消费者的数据留在私有实现中；不能为了以后“可能有用”提前扩大共享对象。

### 1.3 契约目录

| 契约组 | 发布者 | 主要消费者 | 不公开的内容 |
| --- | --- | --- | --- |
| C01 共享交换值 | common codec | 各边界适配器与公开端口 | 全局业务实体、执行策略 |
| C02 存储与联合提交 | 各 repository、MutationCoordinator、ContentStore | 对应业务 owner | SQL、表名、事务连接、树布局 |
| C03 应用命令与消息 | Thread/Project 应用服务、MessageIngress | API、协作和集成 | loop Promise、暂停内部索引 |
| C04 上下文 | ContextService | Thread、输入准备、获授权插件 | 内部 root/node、全量历史重放算法 |
| C05 模型 | ModelDirectory、ModelInvoker、adapter registry | Thread、辅助调用 owner | SDK、授权头、Provider wire |
| C06 工具与权限 | ToolCatalog、PermissionService、Dispatcher | 输入准备、handler、MCP/Executor adapter | 可变 handler 注册表、策略私有结构 |
| C07 Executor | Agent 协议、ExecutorClient | Dispatcher、恢复协调器 | Thread/Goal/Project、Agent SQL |
| C08 环境与租约 | EnvironmentLifecycle、WorkspaceRegistry、LeaseCoordinator | ExecutorClient、生命周期管理 | Podman、PID、socket 及本地路径实现 |
| C09 插件 | PluginHost 与插件 owner | 插件实例、宿主桥接 | Runtime/Store 实例、其它插件状态 |
| C10 Web 与集成 | QueryFacade、NotificationJournal、StreamOwner、Ingress adapters | 浏览器、插件 UI、QQ/MCP adapters | 内部调用凭据、原始模型输入媒体字节 |
| C11 审计与资源 | Audit、ResourceBudget、ReferenceRegistry | 各状态/副作用 owner、清理器 | 业务决策、用户文件删除权限 |
| C12 配置与发布 | 配置 owner、ReleaseRegistry | Provider/环境/插件 adapter、部署器 | 服务进程环境、秘密值、未公开配置格式 |

## 2 C01 共享值和应答语义

### 2.1 标量与身份

| 值 | 必需形式与语义 |
| --- | --- |
| `OpaqueId` | 非空、不透明字符串；只按相等性使用，不从字符串解析 Thread/路由/父子关系。内部 ID 与 Provider/OneBot 等外部 ID 使用不同名义类型 |
| `Revision` | 规范非负十进制字符串：`0` 或不带前导零的正整数；只对同一 owner/entity 比较，不作全局时间 |
| `Counter` | 同样使用十进制字符串编码；seq、offset、epoch 分别是不同名义类型，不能互换或用字典序比较 |
| `Instant` | UTC 时间字符串，仅用于显示、审计和保留政策；跨机器排序、租约有效性不依赖客户端墙钟 |
| `Digest` | `{algorithm:"sha256",value:hex64}`，小写十六进制；字段名同时说明所摘要的对象或字节范围 |
| `ContractRef` | `{name:string,major:positiveInteger}`；稳定名称属于公开契约，不等于软件版本、插件版本或存储 schemaVersion |
| `OwnerRef` | `{moduleId,entityType,entityId}`；模块注册其可拥有的实体类型，消费者不能凭该引用取得写权限 |
| `VersionEvidence` | `{owner:OwnerRef,revision:Revision}`；解释读取来源，只有明确列入命令前置条件时才作为提交门槛 |
| `StateAuthorityRef` | `{installationId,recoveryEpoch:OpaqueId}`；标识接收者的持久状态实例，普通进程重启保持，受支持的数据恢复/克隆更换恢复身份 |
| `OperationRef` | `{owner:OwnerRef,operationId:OpaqueId}`；查询该 owner 的回执，不能假定所有 owner 有同一内部操作状态机 |
| `ActorRef` | `{principalId,kind:user/agent/integration/runtime,originOwner?}`；由认证、工具或集成边界构造，不信任请求正文自报的 actor |

进程内可以用各自的高效整数表示，codec 负责无损转换；JSON 不输出 BigInt，也不把大计数器转成不精确 number。数组顺序有语义；未声明可选的字段必须存在。省略表示未提供，`null` 仅在具体字段声明为清除/空值时允许；不能把空字符串、空数组、缺失和 null 互相归一化。

ThreadId、ProjectId、MessageId、RecordId、InvocationId、RoundId、CallMemberId、EnvironmentId 等都是各自的 OpaqueId 名义类型，不是可相互替换的 string。`JsonValue` 是经验证的 JSON 值，`JsonObject` 限对象；它们只用于有 owner/schema 的受限 payload，不作为整个模块的通用数据袋。`SourceRef={owner,itemId,digest}` 是跨模块最小来源值，具体来源闭包仍由 Context 契约拥有。

Counter 是编码族，不是允许混传的单一参数类型。公开字段使用 owner 声明的名义别名：ConversationSequence、InboxWatermark、NotificationSequence、ProducerEpoch、SubmissionSequence、LeaseGeneration、RenewalSequence、Utf16Offset、ByteOffset、ByteLength；同一编码不代表可赋值。新增模块可以声明自己的计数域，不修改一个全局枚举；scope/单位由具体字段和所属身份共同验证。

写请求的可信 `CommandContext={operationId,actor,receiverAuthority,requiredContract}` 由 adapter 注入。对外快照/握手给出 receiverAuthority，消费者的后续写必须针对同一状态实例；恢复后旧请求不能只因 revision 数字恰好相等就被应用。跨模块 VersionEvidence 在捕获的 authority 范围内解释，不比较不同恢复实例的 revision。进程内异步句柄同样绑定该实例，恢复先隔离旧句柄再开放新接纳。

本轮 HTTP adapter 使用 `GET /api/auth/status` 和所有 API 响应的 `X-Pico-Authority` 发布 `base64url(UTF8(JSON.stringify({installationId,recoveryEpoch})))`。除登录/注销外的写请求必须携带相同的 `X-Pico-Expected-Authority`；缺失或不等即拒绝，不能由服务端补为当前实例。Web 页首次握手后固定这个值；检测到改变就冻结该页写入，显式刷新后才重新握手。operationId 的固定摘要还必须包含契约、完整 actor、接收实例和业务输入，因此跨主体复用不能命中旧收据。


### 2.2 固定意图和摘要

每个命令 owner 定义 `IntentV1={contract,kind,owner,actor,target,input,preconditions}` 的具体 schema，target 包含 receiverAuthority，再计算 `intentDigest=SHA256(UTF8(JCS(IntentV1)))`。JSON 规范化采用 [RFC 8785 JCS](https://www.rfc-editor.org/info/rfc8785/)；拒绝重复属性、无效 Unicode、NaN/Infinity，不对正文另做 Unicode 归一化。业务需要默认值时，在首次接纳前按固定 schema 补全；后续重试使用原已归一化意图，不按最新配置重新补默认值。

`operationId` 绑定这份意图；`attemptId`、HTTP 请求 ID、追踪 ID、观察超时和网络重试次数不进入摘要。它们改变不构成新业务；工具运行期限等会改变执行效果的参数属于 input，不能在重试中偷换。actor 来自可信边界后才参与摘要。二进制摘要直接针对原字节，不针对 Base64 文本。

算法和编码配置固定为该契约版本。修改摘要算法或默认值解释属于身份语义变化，不能让同一已接纳操作在升级后得到不同摘要。消费者重算摘要前必须使用原 schema；无法解释就返回不兼容，不重新执行。

### 2.3 命令、查询和传输观察

```ts
type CommandReply<T> =
  | { kind: 'committed'; operation: OperationRef; value: T; duplicate: boolean }
  | { kind: 'accepted'; operation: OperationRef; duplicate: boolean }
  | { kind: 'rejected'; error: ContractError; receipt?: OperationRef };

type QueryReply<T> =
  | { kind: 'found'; value: T }
  | { kind: 'not_found' }
  | { kind: 'expired'; reasonCode: string }
  | { kind: 'rejected'; error: ContractError };

type TransportObservation<T> =
  | { kind: 'received'; reply: T }
  | { kind: 'unobserved'; reason: 'timeout' | 'disconnect' | 'cancelled' | 'invalid_reply' };
```

`committed` 表示该命令声明的提交点已经完成；`accepted` 只表示意图已可靠接纳，结果通过该 owner 的操作查询取得。提交消息 committed 不表示模型已回答，submit 工具 committed 若只提交接纳回执也不表示工具已完成，具体提交点必须在对应方法中写明。

有效 `rejected` 保证本次请求没有新增其被拒绝的业务副作用，允许已经保存拒绝回执/审计；重复请求仍可指向原操作，不能推断原操作从未执行。暂时背压/不兼容在新副作用前拒绝；已经执行后发生的错误进入原操作的结局，不能伪装为首次接纳被拒绝。

没有收到可验证、可关联答复只能是 `unobserved`，即使原因是调用方取消或解析失败。它不是业务拒绝，也不证明安全重做。查询的 not_found/expired 同样不自动证明原动作没发生；恢复依据由该 owner 的回执与水位契约给出。

进程内端口可直接返回 Reply；跨进程 adapter 额外返回 TransportObservation。停止等待使用本地 `observeSignal`，它不默认取消已接纳业务；取消执行使用明确的 cancel/Interrupt 命令。handler/ModelInvoker 收到的本地 executionSignal 来自对应 owner 的取消决定，不由浏览器 socket 关闭直接替代。

### 2.4 稳定错误外壳

`ContractError={category,code,message,operation?,currentVersion?,retryAfterMs?}`。category 为 validation、forbidden、conflict、busy、quota、unavailable、unsupported、not_found、expired 或 internal；code 由 owner 命名，例如 `context.source_changed`，不维护覆盖所有插件错误的全局大枚举。message 是可公开的安全说明，不能放异常 cause、请求头或 secret。

| 类别 | 调用方可以据此做什么 |
| --- | --- |
| validation / forbidden / unsupported | 修改输入或能力条件后提出新意图；不能静默删掉不认识的业务字段继续执行 |
| conflict | 刷新相关实体，明确重新决定；不自动覆盖旧 expectedRevision |
| busy / quota / unavailable | 在原身份仍适用时退避或查询；是否可重投由方法契约决定，不换 ID 绕过 |
| not_found / expired | 展示缺失/过期，按 owner 的恢复规则处理；不视为重做许可 |
| internal / 未知 owner code | 保留操作身份，安全报告并查询；不猜测已失败或已回滚 |

错误在领域内保持含义，由 HTTP/WS/插件桥接 adapter 映射状态码和现有 UI 文案。HTTP code 不反向成为 Thread 调度条件。

### 2.5 内容、秘密和本地句柄

`ContentRef={storeId,contentId,digest,mediaType,byteLength:ByteLength}` 指向某个内容 owner 的不可变字节。它不包含磁盘路径、对象存储凭据或任意下载 URL；读取需经过内容 owner 的授权端口。字节可去重，但不同 owner 的保护引用单独记录，不能因一个诊断引用过期删除仍被历史引用的正文。

`OwnedReference={referenceId,owner,target:ContentRef,strength:strong/soft,purpose}` 由 ReferenceRegistry 管理。数据类别和清理政策属于引用 owner，不从 MIME 或 Blob ID 猜测。跨 Executor 交接时两侧引用属于不同 storeId；Runtime 完成自己的持久化和强引用提交后才能 ACK，不能仅保存一个会被远端回收的地址。

`SecretRef={secretId,revision}` 只在私密端口间传递；Web DTO 只给 credentialConfigured/掩码等显式字段。解析后的 AuthorizationHandle、AbortSignal、ReadableStream、数据库连接、锁、容器对象和清理预留令牌是本地句柄，不可 JSON 序列化、放进事件或暴露给插件通用端口。

### 2.6 解码与大小边界

每个公开 schema 在注册时固定字段类型、长度、枚举、数组/嵌套上限和 null/省略规则；接收端另发布该协议面的包体上限，不能借一个全局 JsonValue 跳过验证。Counter 先校验规范字符串和位数预算，再转内部整数；毫秒、major 和有界集合数使用非负/正的安全整数，具体字段明确是否允许零，不做字符串到 number 的隐式转换。

写输入在任何副作用前完整验证，不部分执行合法字段。读输出先验证，再映射到消费者 DTO；解码失败属于 invalid_reply，不能当作业务 rejected。主 Web API、Agent 内容传输和本地端口的大小上限分别由其 owner 管理，图片传输不能照搬普通 HTTP JSON 包体大小；修改预算不让旧客户端静默截断。

## 3 C02 存储、引用和联合提交

### 3.1 私有 repository 和公开视图

每个 owner 使用自己的 repository；其它模块依赖其查询/命令端口，不导入 repository 的行类型或实现。共享同一 SQLite 文件不代表所有表都是公共接口。

| 端口 | 输入与输出 | 可公开保证 |
| --- | --- | --- |
| owner repository | owner 私有实体和更新，不作为跨模块 DTO | 局部 schemaVersion、revision 和恢复由 owner 负责 |
| `ContentStore.stage` | 受限字节流、digest/长度约束 → StagedContent 本地句柄 | 临时写不等于业务可见，不返回文件路径 |
| `ContentStore.attach` | staged handle、OwnerRef、purpose → ContentRef 和强引用 | 持久字节完成后才在业务事务中发布引用 |
| `ContentReader.read` | ContentRef、可信 accessContext、范围 → 有界字节流 | 再授权、核对 store/digest，缺失与过期区分 |
| `MutationCoordinator.commit` | 准备好的有限 participant 变更和前置条件 → 提交回执或 conflict | 全部状态、必要引用和 Outbox 同成同退，不调用异步插件/网络 |

stage 可以在事务外完成；提交失败的临时内容成为可清理候选。禁止在数据库指针已经发布后继续写它的正文。SQL 事务句柄只在基础设施内部传给已注册 participant，不出现在公开 DTO 中。

### 3.2 联合提交的固定操作

不提供 `transaction(callbackWithWholeStore)` 给插件或任意模块。协调器只组合已登记的操作：消息接纳、完整模型响应、工具结果交接、上下文替换、审批决定、Thread/binding 初始化等。每个 participant 只验证和修改自己拥有的数据。

| 联合操作 | 同一提交内的 participant |
| --- | --- |
| `AcceptMessage` | Ingress 去重、Conversation message、Thread inbox、notification/audit Outbox |
| `CommitModelStep` | Model invocation 结局、Conversation Assistant、固定 batch、Context round、Thread 活动步骤、引用和 Outbox |
| `AcceptToolResult` | 固定调用结果/receipt、Conversation tool result、Context 结果槽、batch 进度、引用、ACK 所需 digest 和 Outbox |
| `ApplyContextChange` | Context root/来源、所声明插件 scope 变更、操作应用结局、引用和 Outbox |
| `DecidePermission` | 精确决定、可选 remember 规则、审批回执和 Outbox |
| `CreateOrRebindThread` | Thread/binding、初始模型/工具/插件行或工作区采用结局、引用和 Outbox |

调用端提交有限准备数据，不直接指定 SQL/表名。跨 SQLite/远端 Agent 的行为不伪装成一个分布式事务：使用 durable intent、各方回执、内容校验及结果 ACK；它们的失败状态仍可查询。

PreparedChange 是已注册 participant 生成的本地句柄，绑定 owner、operationId、必要前置条件与受控变更，不作为公共 JSON 或任意 callback 传入。协调器只调用已登记的同步验证/应用 facet；读取快照、内容 stage 等准备在事务外完成，正式提交再重验必要条件。新增插件不能凭一个 PreparedChange 包装任意 SQL 或跨 await 的业务函数。

### 3.3 历史记录的读取边界

ConversationStore 发布 `ConversationItem={recordId,threadId,seq,createdAt,body}`。body 是 message、assistant、tool_result 或已登记的控制事实；每类有自己的 ContractRef。插件审计和当前插件 map 不再成为必需的模型历史输入。分页返回 items、nextCursor、hasMore；游标是 ConversationStore 的 opaque token，不导出 SQL offset。

历史读取返回显式 `HistoryItemView`；公开视图删除图像字节、秘密与不可公开 replay，模型取证视图遵守其授权和大小限制。展示投影与模型输入不是同一 DTO；ContextService 不通过解析公开历史 DTO 重建正常请求。

## 4 C03 应用命令与统一消息入口

### 4.1 应用服务交换对象

ThreadService 发布命令，API、协作插件和集成 adapter 调用。ProjectService 和 WorkspaceRegistry 拥有项目/绑定事实，Thread 协调器只消费其窄引用。所有命令带固定 operationId；actor 从调用上下文注入。

| 命令 | 具体 input | committed 的含义 |
| --- | --- | --- |
| `CreateThread` | title、可选 projectId/parentThreadId、bindingRequest、完整初始 modelSelection、初始 toolSettings | 返回 threadId 及初始实体 revisions；Thread、binding、选择与插件初始化已经联合提交 |
| `SubmitMessage` | MessageRequest + adapter 注入的可信 IngressContext | 返回 MessageAccepted；消息和 inbox 已存，不表示模型回答 |
| `ControlThread` | threadId、action=pause/continue/interrupt、必要的 observedStep/中断范围 | 返回 ControlReceipt；控制意图和水位已存，不表示外部工具已停止 |
| `RetryModel` | threadId、failedInvocationId、对应边界证据 | 可靠接纳新重试意图；真正调用通过 accepted 的 OperationRef 查询 |
| `Archive/Hide/RestoreVisibility` | threadId、目标可见性和 expectedRevision | 状态提交；子树规则由 ThreadService 验证，归档不删除历史或工作区 |
| `RenameThread` | threadId、title、expectedRevision | 新标题 revision；自动标题还验证默认标题及用户修改证据 |
| `AttachProject/Workspace` | threadId、projectId/WorkspaceRef、预期绑定 revision、明确采用策略 | 长工作先 accepted；最终 binding 提交只由协调器完成 |

`ThreadDescriptor={threadId,projectId?,parentThreadId?,title,bindingRef,revision}` 是业务身份视图，不含 loop 状态和模型输入。`ThreadControlView={threadId,activeStep?,blockers,admission,displayState,revision}` 是协调器的只读控制视图。blocker 仅公开 owner、稳定 reasonCode 和可执行控制能力；AbortController、等待者和内部队列不出现在二者中。

### 4.2 接纳前后分开

```ts
type MessageRequest = {
  threadId: ThreadId;
  messageId: MessageId;
  text: string;
};
type MessageAccepted = {
  messageId: MessageId;
  recordId: RecordId;
  threadId: ThreadId;
  acceptedSeq: ConversationSequence;
  inboxRevision: Revision;
  receivedAt: Instant;
  origin: MessageOrigin;
};
type MessageOrigin =
  | { kind: 'user'; principalId: OpaqueId }
  | { kind: 'thread'; senderThreadId: ThreadId }
  | { kind: 'integration'; adapterId: OpaqueId; sourceKey: OpaqueId };
```

MessageRequest 是客户端可提交内容；actor、acceptedSeq、receivedAt、sender label 和真实 origin 不由任意请求正文决定。第一版统一输入保持现有 text 能力，不借契约整理新增用户图片上传或附件功能。父/子/其它允许范围内 Thread 的显示关系由服务端实体关系计算，不靠发送者自报“父线程”。

`IngressContext={actor,origin,sourceEvidence?,receiverAuthority}` 由已认证 adapter 注入，与 MessageRequest 分开传递。API 不能接受客户端自报这个上下文；Child/QQ 也必须通过各自的来源验证。acceptedSeq 使用 ConversationStore 的接纳记录序号，inboxWatermark 引用明确的消息接纳前缀，不凭发送者时间或其它流 offset 生成。

消息去重键为 `(threadId,messageId)`，同规范化请求返回原结果，异内容 conflict；控制命令另以其 owner/operationId 去重。ThreadService 一次提交接纳序号、原消息、inbox 和 Outbox。暂停不影响消息持久接纳；模型步骤在自己的冻结边界消费。

### 4.3 入口身份与去重强度

User adapter 从会话取得 actor；Thread adapter 验证发送方与目标 scope；QQ adapter 验证入口来源再形成集成 actor。它们都调用同一个 SubmitMessage，不向协调器传递 HTTP Request、WS socket、OneBot 客户端或整份插件配置。

外部去重信息属于 adapter 的 `IngressEvidence={adapterId,sourceScope,externalId?,fallbackDigest?,strength}`。QQ 有 message_id 时在账号/聊天作用域内使用它；缺失时仅按 event.time、sender、content digest 的相同组合识别，不保证不同时间的重复文本。可靠来源 ID 与 best-effort 证据不混为 exactly-once；本地一旦形成稳定 messageId，其网络重发仍使用原 ID。

## 5 C04 当前上下文交换契约

### 5.1 只读视图和来源

ContextService 发布，ThreadCoordinator、ModelPreparation 和获能力的插件消费。`readView({threadId,branch?,inputWatermark?})` 返回不可变 ContextReadView；内部树/节点布局、SQL 和可变数组不公开。

| 对象 | 必需字段 | 说明 |
| --- | --- | --- |
| `ContextReadView` | viewId、threadId、branchId、contextRevision、inboxWatermark、units、sources、readVersions | 描述本次读到的结构，不要求含全部历史；viewId 不用于通用全局 CAS |
| `ContextUnitView` | unitId、kind=message/model_round/summary/已登记 extension、bodyRef、sourceRefs | 是不可变单元内容视图，不是内部树节点；扩展按独立 schema 解码 |
| `SourceRef` | owner、itemId、digest | 绑定具体来源内容；单靠 seq 区间不足以识别来源 |
| `SummaryEvidence` | directInputs、transitiveSources、sourceUpperBound、producerInvocationId、formatRef | 区分模型实际看见的输入与可回查证据，不能根据文本相关性跨分支复用 |

Context 单元是保存的工作上下文，最终 ModelPrompt 是另一种派生视图。`ProjectionContribution={contributionId,owner,placement,content,sources}` 只能在声明的 system/context slot 贡献内容或提出合法选择；不能返回新 Thread 对象覆盖原步骤。Contribution 的 schema 和顺序由插件注册声明，ModelPreparation 最终校验工具调用/结果完整性。

每个 bodyRef 同时带其公开 bodySchemaRef，不能让 ModelPreparation 解码 Context 私有二进制节点。SummaryEvidence 的上界固定为捕获时的 branch、inboxWatermark 和 sourceSetDigest；非对话来源以确切 SourceRef/VersionEvidence 记录，不发明跨模块通用 seq。

### 5.2 结构化变更

```ts
type ContextMutation =
  | { kind: 'append_message'; accepted: MessageAccepted }
  | { kind: 'open_round'; invocationId: InvocationId; round: ModelRoundInput }
  | { kind: 'set_result'; roundId: RoundId; memberId: CallMemberId; result: ToolOutcome }
  | { kind: 'close_round'; roundId: RoundId }
  | { kind: 'replace_range'; range: ContextRange; replacement: SummaryInput }
  | { kind: 'fork'; checkpoint: CheckpointRef; confirmedInboxWatermark: InboxWatermark }
  | { kind: 'restore'; checkpoint: CheckpointRef; confirmedInboxWatermark: InboxWatermark };
```

`ContextRange={branchId,unitIds,expectedDigests}` 保留顺序且两数组一一对应；`CheckpointRef={checkpointId,threadId,branchId,sourceDigest}` 不等于当前树指针。`ModelRoundInput={roundId,assistantRef,calls:FixedCallMember[]}` 固定成员，assistantRef 指向公开格式的完整 Assistant 内容；`FixedCallMember={memberId,callId,executionId,callInputRef}` 的 callInputRef 指向冻结的调用名/参数及其 schema。`SummaryInput={contentRef,evidence:SummaryEvidence}` 固定摘要正文和来源。它们不开放任意 root 写入。

提案外壳为 `{operationId,owner,mutation,sourceSet,readVersions,preconditions}`。preconditions 只支持本 owner 注册的条件：目标 branch 仍活动、指定 unit 的身份/digest 仍匹配、指定 round/member 仍存在、用户确认水位仍有效。readVersions 默认仅作证据；不自动要求 Goal/Todo/Memory 所有 revision 相等。

mutation 联合不是对所有插件开放的权限集：append_message 只消费 C03 已提交消息的验证引用；open_round/set_result/close_round 只由 C02 联合提交的受信 participant 调用；replace_range 只给声明范围的摘要/上下文能力；fork/restore 通过允许的应用命令及用户确认水位。插件提交的 MessageAccepted/SourceRef 字段不能自证真实，ContextService 必须验证引用确实来自对应 owner 的已提交记录及匹配 digest，不能因此跳过消息入口或工具结果交接。

允许的 append-only 尾部合并由 replace_range 的范围语义定义；改变原来源则 conflict。结果为 committed 的新 contextRevision、受影响 unit/branch 引用，或 accepted 的后台 operation，或安全拒绝。对插件状态联合写入使用 C02，不能先更新 Context 再靠通知补写必需状态。

### 5.3 可局部修改的内容

ContextService 可以更换树、索引、分段和持久化布局；消费者继续使用 unit、来源和范围条件。新增摘要算法是 producer 私有变化；改变 SummaryEvidence 的含义或扩展新的不可降级单元种类才修改相应公共契约。模型响应仅按所属活动步骤提交，摘要按修改范围提交，二者不共用一个粗粒度“整个上下文没变”判断。

## 6 C05 模型目录、调用和适配器

### 6.1 选择与冻结调用

ModelDirectory 拥有 ProviderType/Instance、目录能力及选择校验；ModelInvoker 拥有 invocation/attempt；Thread/插件分别拥有主响应/辅助响应的业务应用。公开目录不等于真实端点已实测。

| 对象 | 必需字段 |
| --- | --- |
| `ModelSelectionSnapshot` | instanceId、modelId、adapterId、parameters、selectionRevision、modelDescriptorRevision |
| `ModelDescriptor` | modelId、label、protocol、declaredCapabilities、parameterSchemaRef |
| `FrozenModelTarget` | instanceId、instanceRevision、endpoint、protocol、adapterContract、modelName、private credentialRef |
| `ModelInvocation` | invocationId、operationId、purpose、target、selection、prompt、inputDigest、sources、applicationOwner、primaryExecutionId? |
| `InvocationView` | invocationId、receiptRevision、phase、observedOutcome、usageEvidence、safeError? |

phase 是本 Model owner 的 pending/running/settled；observedOutcome 区分完整响应、失败和中断，不将不可观察的上游状态伪造成成功。purpose 区分 primary/summary/reviewer/title 等注册用途，新增插件用途使用命名空间，不修改 Core 全局枚举。

主调用必须给出 primaryExecutionId，以便把流和最终响应关联到原业务执行；辅助调用不冒充主执行，应用关联由 applicationOwner/purpose 表达。primaryExecutionId 是关联字段，不替代 invocationId 或 attemptId 的去重和流身份。

endpoint 和 credentialRef 只传给受信 Model transport/authorization facet，不传给普通投影插件或浏览器。插件只提交合法选择引用和 prompt，由宿主冻结目标。AuthorizationPort 在发送前为固定实例/账户解析本地 AuthorizationHandle；API key 冻结版本与 OAuth 同账户刷新按主设计执行。

### 6.2 Provider 中立 prompt 和完整响应

`ModelPrompt={systemText,turns,tools,parameters,cacheScopeRef?}`。turns 使用闭合的结构化联合：

| kind | 字段 |
| --- | --- |
| `message` | role=user/assistant、text、可选受限 ReplayRef |
| `assistant_calls` | invocationId、text、calls、可选 ReplayRef |
| `tool_result` | invocationId、callId、toolName、text、可选 mediaRefs |

`PromptCall={callId,name,arguments:JsonObject}`；callId 在对应 invocation 内唯一，不能脱离 invocation/batch 当全局执行身份。`PromptMedia={kind:image,mimeType,name?,content:ContentRef}`；真正字节由授权 MediaReader 读取，adapter 再生成图像 wire 表达。`ReplayRef={owner,format,modelIdentity,content}` 只交给声明兼容的 adapter，其内容与秘密一样不进入公开诊断；换模型不能直接复用。

`ModelCompletion={invocationId,text,toolCalls,reasoningSummary?,replayRef?,usage,finish}` 只在合法完整响应后产生。finish.kind 为 completed、completed_empty 或 output_limit；Provider 原 finish 字符串只作安全诊断，不成为全局调度枚举。限额不能把半截工具参数当可执行调用。`UsageEvidence={source:provider/estimate/unknown,dimensions,modelIdentity}` 的缺失字段表示未知，不能将缺值当零；估计值不冒称 Provider 实测。

### 6.3 窄端口和本地传输对象

| 端口 | 输入 → 输出 | 不负责 |
| --- | --- | --- |
| `ModelDirectory.resolve` | 选择引用 → ModelSelectionSnapshot + 目标能力 | 网络推理、Thread 推进 |
| `ModelInvoker.submit/query/cancel` | 固定 ModelInvocation / InvocationId → 接纳回执、InvocationView 或完整结果 | 提交 Assistant、执行返回的工具 |
| `ModelAdapter.encode` | 冻结 prompt + 已授权媒体读取 facet → 本地 EncodedRequest | 选择实例、拿任意 Secret、HTTP 重试 |
| `ModelAdapter.consume` | 本地传输 frames → draft events 和最终 ModelCompletion | 持久化 Thread、直接调用工具 |
| `AuthorizationPort.resolve` | 固定 target/credentialRef → 本地 AuthorizationHandle | 向调用方返回原密钥或换 endpoint |

EncodedRequest、授权头和 Provider 原生 frame 是 Model 子系统私有本地值，不成为共享 JSON。Invoker 提供受控传输并记录每个 attempt；adapter 的新 SDK/协议解析不改变上层 ModelCompletion。中断会取消原 invocation；查询缺失草稿或失败恢复不自动创建新付费调用。完整响应交给其 applicationOwner，通过 C02 提交，辅助响应不自动写普通 Assistant。

公开调用方法具体为：submit 接收可信 CommandContext 与固定 ModelInvocation，返回 CommandReply<InvocationView>，committed 只表示调用登记已存；query 以 InvocationId 返回 pending/running，或 settled 的完整结果/失败/中断；cancel 以独立 operationId 指向原 InvocationId，返回取消请求回执。草稿另走 C10 的 stream 接口，不用“返回一段文本”兼任最终响应。目录 resolve 只读现有目录，刷新目录是独立命令。

## 7 C06 工具定义、固定调用和权限

### 7.1 工具定义与路由分开

ToolCatalog 发布不可变定义，ModelPreparation 只消费模型可见面，Dispatcher 消费真实路由和 validator。插件是 owner，不额外成为第四种执行位置。

| 对象 | 字段与消费者 |
| --- | --- |
| `ToolDescriptor` | toolId、owner、displayName、description、schemaRef、schemaDigest、cancelCapability、resultSchemaRef/limit；给目录和分发器 |
| `ModelToolView` | promptName、description、projectedInputSchema、definitionDigest；只给模型，不含 endpoint/token/handler |
| `ToolRoute` | routeId、revision、target；target 为 runtimeHandler / mcpServerTool / executorTool 的联合，各有自己引用 |
| `SchemaRef` | owner、schemaId、revision、dialect、digest；固定的 validator 归 owner，schema 不是跨 Core 的任意 type 扩展 |
| `FixedToolCall` | executionId、invocationId、batchId、callId、actor、toolId、固定 route/schema、actualArguments、inputDigest |

实际参数属于 FixedToolCall，不能放进 ToolDescriptor。模型侧审核说明等 model-only 字段由 SchemaProjection 提供，先验证扩展输入，再剥离，用原 schema 校验 actualArguments；它们不进入 handler 真实参数，审核记录仍引用原调用的可信字段与不可信说明。

OwnedSchemaRef 使用相同的 SchemaRef 结构，只表示该 schema 的解释/迁移由其 owner 负责；它不把工具/插件数据格式升级为全局公共 ContractRef。

runtimeHandler target 仅含 handler 注册引用；mcpServerTool 含 serverId、server/tool revision 和原工具名；executorTool 含环境/工作区引用及 Agent 工具定义身份。运行前冻结 route，重名或插件重载不能悄悄解析成另一个 target。

ToolRoute 只携带窄的版本化引用，不导入整个 EnvironmentDescriptor 或 MCP SDK 类型；边界 adapter 负责解析。ModelToolView 是 Model 所需输入表示，由 ToolCatalog→Model adapter 生成，不因工具内部增加 target 字段而改变模型契约。

### 7.2 精确授权决定

`PermissionBinding={executionId,actor,toolId,routeDigest,schemaDigest,actualArgsDigest,policyScope:OwnerRef,policyRevision}`。PermissionService 发布 `PermissionCheck=allow(grantRef)/deny(error)/pending(approvalRef)`；浏览器和 auto-review 提交 DecideApproval 命令，不自行构造有效 grant。

Grant owner 保存 binding 与决定来源；Dispatcher 每次真实派发检查其仍适用于该逻辑调用。allow once 绑定逻辑 execution，不因网络重试再次消费或转用给别的 execution；持久记住规则是另一份 scope 状态，不把一次决定当通配授权。policyRevision 属于实际使用的策略 scope，无关 Thread 的编辑不让本次全部背景版本失效。撤销语义由 PermissionService 返回新的检查结局，不能靠一个公开 bool 永久放行。

### 7.3 执行结局

`ToolOutcome` 是 completed（semanticResult）、failed（safeError、可选 partialResult）或 interrupted（safeReason、可选 partialResult）；各分支都携带 effectCertainty：none 表示确认未产生相关业务副作用，partial 表示确认有部分效果，observed 表示取得该工具契约声明的完成观察，unknown 表示证据不足。observed 不宣称任意外部系统已原子完成；它与状态/语义结果一起解释。网络断开不能单独生成 failed。shell 非零退出仍可 completed，其业务错误由结果 schema 和工具展示决定。

`SemanticResult={schemaRef,value}`，value 为受大小限制的内联 JSON，或 ContentRef；多模态结果以相应 schema 给出 text 和图片 ContentRef，原始 read_image v1 envelope 由结果 codec 适配，不能仅因任意 MCP 字段叫 images 就变成 Vision 输入。纯排错 stdout 分段与必要语义结果分开。

Dispatcher 发布 submit/query/cancel，Runtime/MCP/Executor adapters 实际执行；handler 只收实际参数、限定 workspace facet、executionId 与本地 executionSignal。结果带固定 executionId、terminalRevision 和 digest；C02 保存后才向远端 ACK。审批等待、外部 running、远端观察未知分别属于调用/观察事实，不增加全局大 Execution 共享类。

Dispatcher.submit 的 committed 表示 FixedToolCall 及本地回执已存，query 返回该调用的审批/资源等待、已派发观察或 ToolOutcome；它不把本地入队等同远端接纳。只有获授权的执行 adapter 能提交外部结局证据，普通插件/API 不能自行提交一个伪 completed。Executor seq 在具备实际提交条件时分配，等待用户审批不会先占一个远端序号形成缺口。

## 8 C07 通用 Executor 协议

### 8.1 身份和握手

Agent 发布 wire 契约，ExecutorClient 映射为 Runtime 的窄端口；Agent 不接收 Thread/Project/Goal 对象。两侧保存各自的回执，不共享可变 Execution 实例。

```ts
type ExecutorAuthority = {
  executorInstallationId: OpaqueId;
  recoveryEpoch: OpaqueId;
};
type ExecutionIdentity = {
  authority: ExecutorAuthority;
  producerSlot: OpaqueId;
  producerEpoch: ProducerEpoch;
  submissionSeq: SubmissionSequence;
};
type ProducerBinding = {
  authority: ExecutorAuthority;
  producerSlot: OpaqueId;
  producerEpoch: ProducerEpoch;
  nextSubmissionSeq: SubmissionSequence;
  state: 'open' | 'fenced';
};
```

recoveryEpoch 是恢复流程生成的不重复新身份，只比较相等，不从可能回滚的旧 DB 数字加一得到；producerEpoch 是当前 authority 内由服务端单调维护的槽代次。Runtime 安装身份、普通进程 boot 和两种 epoch 的语义不同，不能共用一个 Counter 或全局版本。

`Handshake={protocol:ContractRef,agentVersion,authority,bootId,capabilities,toolCatalogRevision,contentStoreId}`。capability 为带稳定名称和版本的集合；协商结果是连接快照，不意味着本地容器已启动。`ConnectionProfile={connectionId,revision,endpoint,secretRef,managementPolicyRef}` 仅在可信连接/环境边界流转；Web 的 ConnectionSummary 不含 secretRef。

### 8.2 请求和回执

| 方法 | 请求 body | 返回值及提交点 |
| --- | --- | --- |
| `openProducer` | operationId、Runtime 的 StateAuthorityRef、已认证连接主体；恢复替换另带 previousBinding/fenceReceipt | committed ProducerBinding；按完整 Runtime 状态实例去重，普通重启复用，丢答复不新分配孤儿槽 |
| `fenceProducer` | operationId、旧 binding、旧/新 Runtime StateAuthorityRef、明确恢复原因 | committed fenced binding 和可查询 fenceReceipt；关闭旧代新接纳，旧回执仍可查询/取消/ACK |
| `submit` | identity、executionId 业务关联、tool/schema 身份、WorkspaceTargetRef、actualArguments、输入 digest、ExecutionLimits | committed ExecutionReceipt 表示已接纳回执落盘，不表示工具结束；启动必须另获原子 claim |
| `validateWorkspace` | 受认证的 PathRequest、filesystemMode 与所需能力 | 返回规范化 WorkspaceTargetRef；仅验证路径和身份，不创建 Thread binding 或执行工具 |
| `query` | 完整 ExecutionIdentity | QueryReply<ExecutionQueryView>；不唤醒环境、不 schedule pending；authority 不同明确拒绝 |
| `cancel` | 独立 operationId、原 identity、原 inputDigest、reasonCode | committed 取消请求/取消回执；未接纳时填槽、已接纳时请求取消；结局通过 query，不假称回滚 |
| `resume` | operationId、原 identity/inputDigest、expectedReceiptRevision | 接纳对原 pending 的显式恢复；原子 claim 保证至多一个启动者，不分配新执行身份 |
| `readOutput` | identity、streamId、unit=byte、offset、limit | OutputPage，范围及校验摘要明确；不重新执行补流 |
| `acknowledge` | operationId、identity、terminalRevision、terminalDigest | committed ACK；同 revision/digest 幂等，冲突不解除保护 |
| `retireProducer` | operationId、binding | 仅在该代全部已接纳工作终态并 ACK、无恢复引用时成功；随后服务端可复用槽并增代 |

所有请求另有已协商 contract、attemptId 和调用方观察超时元数据；不接受客户端用 actor 字段替代实际认证主体。协议 adapter 重算 schema/digest，未认证或错 authority 不推进 producer 序号。

producer 注册键包括 Agent authority、认证主体及完整 Runtime StateAuthorityRef，不只用 installationId。恢复流程先用稳定 operationId fence 旧 binding，再凭关联新状态实例的 fenceReceipt 申请新 binding；两步分别幂等。分配新槽背压时旧 fence 不回退，不能返回旧代继续新执行；仍可查询/交接旧结果后再申请。不得仅因安装 ID 相同就把恢复后 Runtime 当普通重连，也不自动 fence 其它 Runtime。

Runtime 的 WorkspaceRef 在跨 Agent 边界时映射成 `WorkspaceTargetRef={authority,workspaceId,configurationRevision,location:{pathFlavor,rootPath},filesystemMode,relativeWorkingDirectory}`。根路径只在受保护的环境/Agent 协议范围内传递，由目标 Agent 验证；普通插件/Web/通用审计不取得整份对象。validateWorkspace 返回规范化说明，不要求创建另一套根句柄注册服务。Executor wire 不导入 Runtime 的 EnvironmentDescriptor，修改本地路径/挂载策略只修改 Resolver/adapter；实际路径改变仍须修改冻结输入和重新授权。

`ExecutionReceipt={identity,executionId,inputDigest,receiptRevision,status,effectCertainty,result,outputStreams,ackState,terminal?}`。status 为 pending/running/completed/failed/interrupted；未知递交/网络状态属于消费者的 Observation，不新增伪 terminal。terminal 在终态必需，内容为 `{terminalRevision,terminalDigest}`，一旦发布即固定；ACK/清理可改变 receiptRevision，但不改变 terminalRevision/digest，重复 ACK 比较固定 terminal，不能因 ACK 自身更新版本而失败。

result 是明确的联合：未终态为 not_ready；终态未 ACK 必须 available（C06 ToolOutcome）；已 ACK 的载荷回收后可为 transferred（终态摘要/结果 digest）。整条明细回收才返回 QueryReply.expired，不能用缺失 result 暗示 pending。terminalDigest 摘要 Agent 发布的原终态必要内容和 effectCertainty，排除 ACK 状态、过期诊断流、观测时间和网络状态。

receipt 与终态 ToolOutcome 的 effectCertainty 必须一致；非终态不得把一个暂时观测写成终态结果，receiptRevision 也不能因纯查询时间流逝而递增。

`ExecutionQueryView={receipt,timing,observedAt}` 中 timing 是 waiting（remainingStartMs）、running（remainingRunMs）或 settled；剩余毫秒数由 Agent 当前时钟派生，不能用它更新 ledger 的 receiptRevision 或改变冻结期限。ackState 为未终态的 not_applicable，或终态的 unacknowledged/acknowledged；动态查询视图不改写回执事实。

已终结、已 ACK 的明细可回收；每 producer 槽常驻 epoch/接纳水位。旧 seq 已回收时返回 expired，既不承诺比较旧 digest，也不重新接纳。当前期望 seq 的确定接纳/确定业务拒绝/取消填槽与水位同事务；暂时背压及 gap 不推进。接纳按序不要求执行串行。普通重启保留 binding；数据库恢复按主设计 fence 旧代，不改身份重放未决意图。

### 8.3 执行期限与输出

`ExecutionLimits={startWithinMs,runWithinMs,semanticResultMaxBytes:ByteLength,diagnosticOutputMaxBytes:ByteLength}` 在首次接纳冻结。两个毫秒数是正的安全整数：startWithinMs 从接纳起约束尚未开始的等待，runWithinMs 从启动起约束运行；它们不同于请求方等 HTTP 答复的超时。字节限额按受验证序列化/原始字节分别计量，引用正文仍需由内容 owner 限额。值必须有限并符合该工具/环境能力，默认值由主设计附录 D 管理。

接纳事务同时持久保存 Agent 自己计算的固定启动截止证据，不采用客户端时间。当前 boot 用单调时钟消耗预算；重启只能恢复不大于原剩余量的预算，不能重新获得完整 startWithinMs。可以用接纳时持久截止和接收者可信时钟校验，具体存储由 Agent 私有实现。若恢复后无法证明剩余有效时间，则仅将仍 pending 的记录原子终结为未启动失败（`executor.start_window_unverifiable`、effectCertainty=none）；不会给不确定计时再续一轮执行租约。公开查询只给 remainingStartMs/状态，不共享本地单调时间戳。

未启动期限到达只允许原子地把仍 pending 的回执变为 failed（`executor.start_deadline`、effectCertainty=none），同时释放 execution 租约；若启动 claim 已获胜，则按运行/取消规则处理，不把正在执行误报为未启动。运行期限到达请求取消并等待真实结局。这样 Runtime 长期离线的 pending 不会无限续租；原身份也不因此获得自动重做许可。

`OutputStreamDescriptor={streamId,identity,channel,unit:byte,durableEnd:ByteOffset,complete}`。OutputPage 返回可用范围及 chunks，具体请求与 chunk 字段见 C10。stdout/stderr 可分别建流，不把它们按到达时间拼成一个未经声明顺序的流。只有持久分段才推进 durableEnd；诊断过期返回范围，必要语义结果另受保护。

Runtime 验证 Agent 身份、原终态摘要及所有读取字节的 digest，完成自己的结果/内容强引用、历史、Context 槽和 receipt 联合提交，再 ACK。该事务保存不变的 `RemoteResultEvidence={identity,terminalRevision,terminalDigest}`；Agent ContentRef 迁入 Runtime 后的本地引用不是原 wire 对象，不能用重新映射后的 JSON hash 冒充原 terminalDigest。ACK 从已保存的原证据重发，避免存储映射或应答丢失改变确认身份。

接纳协议与取消、claim、输出、ACK 的 codec 可替换，只要这些公开保证、身份和回执不变；Agent SQL、进程树和本地输出文件名不进入协议。

## 9 C08 环境、工作区和租约

### 9.1 稳定引用与位置解析

EnvironmentLifecycle 拥有管理动作和平台适配；WorkspaceRegistry 拥有绑定。Thread 只保存 `EnvironmentRef`/`WorkspaceRef`，Executor 只见其可解释的工作区描述。

`EnvironmentRef={environmentId,configurationRevision}` 是引用；`EnvironmentDescriptor={ref,kind:host/container/remote-host,capabilities,managementPolicyRef,connectionRef}` 是 Runtime 范围的只读说明。Agent 协议不依赖这种 Runtime 类型分类，它只协商自己的能力与 filesystemMode。

`WorkspaceRef={workspaceId,revision}` 不向普通模块公开路径。配置入口允许用户输入本机或远端路径，Resolver 必须在明确的 LocalPathRequest 或 RemotePathRequest 中解释，不能看字符串形状猜机器：

| 位置契约 | 字段 | 解释者 |
| --- | --- | --- |
| LocalPathRequest | environmentRef、path、pathFlavor=posix/windows | 本地平台/文件 owner |
| RemotePathRequest | connectionId、目标 authority、path、pathFlavor | 所选远端 Agent；Runtime 不先对它做本机 resolve/stat |
| ResolvedWorkspace | workspaceRef、environmentRef、executorTarget、validationEvidence | 绑定/Agent adapter；executorTarget 使用 C07 的受保护位置说明 |
| WorkspaceFileRequest | workspaceRef、relativePath | 文件下载 owner；始终验证工作区内普通文件与真实路径，不因 Host 工具可用绝对路径而放开下载 |

用户有权查看的工作区路径可以进入专用 WorkspaceDisplay DTO，但不因此把平台绝对路径加入所有通用事件。Host 工具的绝对路径参数仍由其工具契约允许；Resolver/日志规则不能把这一既有能力删掉。

### 9.2 窄管理端口

| 方法 | 输入 → 输出 | 约束 |
| --- | --- | --- |
| `observe` | EnvironmentRef → EnvironmentObservation | 只观测，不创建环境或租约 |
| `ensureAvailable` | EnvironmentRef、本地 OperationScope → 本地 EnvironmentAccess | 只用原绑定；显式有界使用，不因 observe 失败私自创建替代环境 |
| `update/restart/stop` | operationId、目标 ref、expected configuration revision、目标版本/动作 | 返回可查询的 EnvironmentOperation；冲突管理动作取得独占 fence，不隐式 Interrupt |
| `attachWorkspace` | operationId、source/target WorkspaceRef、目标绑定 revision、mode=adopt/copy | 先 accepted，最终 WorkspaceAttachResult 只在 journal 验证及绑定提交后返回 |
| `recoverResult` | operationId、原 ExecutionIdentity、原环境引用 | 有界启动原受管环境后 query/ACK；不 schedule 原 pending，不创建新执行 |

EnvironmentObservation 只给 ref、observedAt、availability、safeReason、已观测 authority/能力。`EnvironmentOperation={operationRef,phase,blockingRefs,journalRef?,safeError?}` 的具体结局属于环境 owner；UI 不用 PID/startTime 猜完成。

`WorkspaceAttachResult={workspaceRef,bindingRevision,disposition:adopted/copied,changedFiles,sourceRetained,journalRef}`。部分文件变更后失败是已接纳操作的失败结局，附 journal/可恢复进度，不能返回像从未动过文件的首次 rejected。多个 owner 的业务绑定通过 C02 提交；文件/容器等待在事务外。

OperationScope 是本地有界使用句柄，不是常驻心跳来源。普通结果恢复只持使用范围，不取得阻止其它正常执行的独占 fence；更新、账本恢复、迁移才取得独占管理范围。EnvironmentAccess 只暴露连接/工作区窄 facet 和 release，不暴露 Podman、PID、原始 socket，也不能放进 CommandReply 的可序列化 value。

### 9.3 同一租约协议

```ts
type LeaseKey = {
  environmentId: EnvironmentId;
  leaseId: OpaqueId;
  owner: OwnerRef;
  source: 'viewer' | 'plugin' | 'execution';
};
type LeaseRevision = { generation: LeaseGeneration; renewalSeq: RenewalSequence };
type LeaseView = {
  key: LeaseKey;
  revision: LeaseRevision;
  state: 'held' | 'expired' | 'released';
  remainingMs: number;
};
```

LeaseCoordinator 发布 acquire/renew/release/observe；LeaseGrant 的认证 token 只在私密连接 facet 内流转，不进 LeaseView、Web 或审计。renew/release 带 key、generation、renewalSeq 和认证证明。低序更新不覆盖高序；相同序同意图幂等，异意图冲突；新活动使用新 generation，释放后的旧代不被迟到心跳复活。

acquire 请求给出 key、拟建立的 generation 和受接收端能力限制的 ttlMs；renew 给出 key、LeaseRevision、ttlMs；release 给出 key 和新的 LeaseRevision；observe 只给环境引用。ttlMs 是有上限的正安全整数，调用方不能申请无限保活。鉴权后的 RPC adapter 持有本地 LeaseHandle 来完成私有认证，公开命令只返回 LeaseView；该 handle/proof 不混入 CommandReply 的通用 value。execution acquire/renew/release 仅 Agent 内部账本 participant 可调用。

viewer/plugin 本地需求由 Runtime 汇总，语义等价；execution 只能由 Agent 从已接纳账本建立和续期，Runtime 不能伪造 execution 来源。来源结束释放自身引用，不触碰其它 owner。remainingMs 是 Agent 当前单调时钟下的观测值，不是客户端计算有效性的授权时间。

Agent 先恢复账本和进程、重建来源，再开放 idle 判定。接纳与 execution 租约建立、终态与释放分别原子；未 ACK 仅保留结果存储引用。所有租约失效且有界在途操作退出后，Environment 策略决定 Host 退出/Container stop/Remote 释放客户端；换容器平台只改变该 adapter，不改变 LeaseKey/续租语义。

## 10 C09 插件公开扩展契约

### 10.1 声明和授权端口

`PluginManifest={pluginId,pluginVersion,hostApi:ContractRef,entrypoints,capabilities,stateSchemas,contributions}`。pluginVersion 是插件发布版本；stateSchemas 属于插件数据；hostApi 是公共 SDK；运行 generation 只用于失效旧回调。四者不能用一个 version 字段代替。

PluginHost 验证并发布注册快照，按 manifest 给插件实例授予 `CapabilityFacet` 本地句柄。它只暴露获准 scope 的查询和命令；scope/actor 由宿主绑定，插件不能自行构造另一个 OwnerRef 取得别人的写权限。

| facet | 允许交换 | 不允许 |
| --- | --- | --- |
| context.read / projection | ContextReadView、ProjectionContribution | 修改 root、隐式生成摘要、调用模型 |
| context.propose | 受能力限制的 ContextMutation 和 preconditions | SQL/内部节点 patch、删除固定批次成员 |
| plugin.state | 当前插件 scope 的 `{key,schemaRef,revision,value}`；put/delete 带 expectedRevision 和 operationId | 修改别的插件 scope、把全局 map 传给 Core 当共享事实 |
| model.aux | purpose、选择引用、prompt、来源及幂等意图 | 凭据、任意 endpoint 或越过 ModelInvoker 自建重试 |
| tools.dispatch | FixedToolCall 引用、query/cancel | 调用未授权的真实 handler、改变冻结输入后沿用批准 |
| commands/messages | 已登记 `CommandDefinition`、目标实体引用；执行时由宿主绑定 actor/target，携带校验后的 input 与 mutation `operationId` | 伪造用户/父 Thread 身份、把命令伪装成普通用户消息或直接改 inbox |
| events | 已授权事件筛选、cursor、明确的消费回执 | 在业务提交前向浏览器广播伪事实 |
| UI/HTTP | 注册路由、语义 slot/schema、PluginView DTO、桥接 action | 整份私密配置、任意宿主路由或依赖 DOM/组件树的注入能力 |
| executor.keepAlive | 自身 owner 的有限 plugin 需求 | 新建 execution 租约、永久 active 标志 |
| plugin.canonical | 宿主绑定插件 namespace 后，按 schema 追加或读取授权的插件业务事实及 cursor | 修改/删除已提交事实、越过 owner 写全局 Canonical 或把诊断日志当作业务事实 |

插件 payload 使用其 `OwnedSchemaRef`，消费者声明兼容版本后才能解释。Goal/Todo/Memory 不被扩成一个 Core `PluginState` 联合；其它插件若需读取，调用该 owner 发布的窄查询，不把插件私有字段加入 ThreadSnapshot 基础对象。

### 10.2 五阶段输入输出边界

五阶段是可组合扩展点，不等于授予整个调用栈和任意 invoke 闭包。

| 阶段 | 最小输入 | 合法输出/替换范围 |
| --- | --- | --- |
| step | StepView：Thread 引用、当前需求/等待摘要、活动步骤引用 | Proceed 或已登记的 WaitRef/命令提案；等待有 owner，不写全 Thread 状态 |
| projection | 固定 ContextReadView、插件声明的只读 scope 快照和有来源贡献 | ProjectionContribution；最终结构完整性由宿主验证 |
| model | 固定 invocation 引用、受限 prompt 视图和注册调用端口 | 包装同一调用或经已声明 backend 返回可核对的 ModelCompletion；不偷换固定 target/身份 |
| toolBatch | batchId、不可变成员引用、受控 dispatch 端口 | 合法启动顺序/并发调度及成员结局；不删成员、不改输入、不伪造完成 |
| toolInvocation | 固定调用视图、精确拒绝/等待能力、受控 dispatcher | 在副作用前拒绝/等待或继续原调用；不能跳过 schema、授权与接纳审计 |

注册 backend/handler 先确定真实 target 再冻结调用；中间件不能在冻结后把它换成未审计执行路径。`next` 至多一次，非法返回视为插件协议错误。短路结果仍通过对应 owner 的提交与验证，不使日志、身份和权限成为可选中间件。

### 10.3 插件工作与数据版本

后台工作使用稳定 `{pluginId,threadId,boundaryId,purpose,sourceDigest}` 身份，首次接纳冻结语义版本/格式/配置摘要。可靠消费 cursor 与操作接纳同事务；完成/未应用由该操作回执表达。普通 reload 不换身份，语义变化影响新 boundary；已消费 boundary 只有显式重算命令才创建新操作。

在途业务调用存在时停用/重载返回 busy；空闲变更原子替换注册，取消未开始工作并释放本地句柄/租约，业务状态和原 cursor/receipt 保留。插件自有 schema 迁移在该 owner 内完成，迁移失败不发布不兼容的公共视图。

### 10.4 组合式插件能力、命令与 UI 贡献

插件能力是可组合的语义贡献面，不是互斥的插件类型。一个 `PluginManifest` 可以声明以下能力的任意子集或组合：`tools` 增加 Agent 可调用能力；`pipeline` 参与 Runtime 稳定语义阶段；`commands` 暴露用户显式动作；`ui` 向公开界面贡献呈现/交互；`plugin.state` 维护插件当前可变状态；`plugin.canonical` 追加不可变业务事实。一个插件包可同时提供 Runtime、Executor 和 UI entrypoint，共享 `pluginId`、版本和发布归属；每个 entrypoint 只取得自身所需的 facet。契约不假定这些 entrypoint 与 UI 位于同一进程，跨边界交换使用公开 DTO、命令回执和通知 cursor，不共享可变对象。当前重写尚未接入第三方 Executor entrypoint 加载，这不改变该跨进程契约目标。

命令定义至少包含插件内唯一的 `commandId`、可读名称/描述、参数 schema 和允许的目标类型。执行请求携带 `commandId`、目标、schema 校验后的参数；宿主绑定调用 actor，所有有副作用的命令带稳定 `operationId` 并进入相应 owner 的应用命令。普通文本继续通过 `MessageIngress`；命中 slash 命令时走独立 `CommandRegistry/Router`，不自动写成用户 Message、不自动进入模型上下文或触发模型调用。Slash、Command Palette、移动端 Action Sheet 和帮助页都是同一命令定义的不同入口，不得各自维护一套 handler 或权限规则。命令只有在其明确业务语义要求时才提交对应业务事实。

UI 插件贡献以宿主公布的语义 slot 标识与有 schema 的 `PluginViewDTO`/桥接 action 表达，例如 Thread toolbar、composer actions、sidebar/panel、status area、settings、message decoration 和 tool result renderer。slot 表达“此处用于什么”，不暴露 DOM、React 组件树或内部 CSS 选择器；桌面、移动端或后续 UI 重构可以用不同实现消费同一个 slot。Tool renderer 是可选贡献，没有注册时仍显示通用 Tool Card；插件能力不能依赖专用 UI 才能执行。

`plugin.state` 与 `plugin.canonical` 是两种不同数据。前者是插件当前状态，按自身 schema 和 revision 写入，可由 expectedRevision/operationId 做冲突与幂等检查；后者是追加后不可变、带插件 namespace、record type、schema reference、目标实体和 operation identity 的业务事实，由宿主存储分配 record/cursor。已提交事实不可原地更新或删除；订阅通过授权事件 cursor 消费。Canonical 事实流也不等于诊断审计流：Execution Pipeline 决定行为，业务事实记载已提交状态变化，审计事件记录执行/排错证据，三者不能互相替代。

## 11 C10 Web、通知流与集成

### 11.1 公开查询 DTO

QueryFacade 用显式映射组合各 owner 的公开视图，不把 StateStore 行、FixedModelTarget 或 ExecutionReceipt 原封发送浏览器。

| DTO | 明确字段与权限 |
| --- | --- |
| `ThreadSummaryDTO` | id、projectId/parentId、title、可见性、活动排序时间、revision；不含私有 loop/binding 配置 |
| `ThreadSnapshotDTO` | threadSummary、branch、HistoryItemView 页、ExecutionSummaryDTO、model/tool/context 的公开视图、domainRevisions、eventCursor、历史分页元数据 |
| `ExecutionSummaryDTO` | executionId、类别/可见状态、对应步骤和调用信息、安全错误、授权查看的结果投影；不含 Agent token 或任意 raw trace |
| `ModelInputDetailDTO` | 实际 prompt 的文本/工具/来源及图片 metadata、调用/attempt 摘要，或 expired；不含 image Base64、SecretRef、opaque replay 正文 |
| `PluginViewDTO` | pluginId、slot/page/action、已注册树节点、当前 view revision/generation 所需公开字段；按插件自己的 schema 解码 |

threadSummary、branch、各公开领域 revision 和 eventCursor 必须来自同一读取边界；不能先读一个 Thread，再附上另一个时间点的上下文来冒充一致快照。纯展示的统一 snapshotRevision 不另设，内部存储版本不出现在 DTO。

扩展字段放进由 owner 注册的有 schema 的扩展视图，而不是向所有客户端基础 Thread 类型无限加字段。公共 DTO 的媒体 metadata 不等于可读取正文的 ContentRef；下载通过授权文件/内容端口执行。

### 11.2 通知与单一同步协议

`Notification={eventId,cursor,contract,owner,entityRevision,operation?,change}`。change 是 owner 发布的已提交事实，或要求重新取该实体的 invalidation；业务必需修改不能靠消费者处理通知才生效。事件正文只用该消费者可读的公开 DTO/引用，不广播内部 record/凭据。

```ts
type NotificationCursor = { journalId: OpaqueId; sequence: NotificationSequence };
type RegisteredSubscriptionFilter = {
  scope: { kind: 'runtime' } | { kind: 'thread'; threadId: ThreadId }
    | { kind: 'project'; projectId: ProjectId };
  topics: ContractRef[];
};
type SubscribeRequest = {
  after: NotificationCursor;
  filter: RegisteredSubscriptionFilter;
};
type NotificationFrame =
  | { kind: 'event'; notification: Notification }
  | { kind: 'watermark'; through: NotificationCursor }
  | { kind: 'ready'; through: NotificationCursor }
  | { kind: 'resync_required'; reasonCode: string };
```

先取 snapshot，再从返回 cursor 订阅。服务端在 journal 内按序补放到捕获水位，随后 ready 并转 live；被合法筛选跳过的区间用 watermark 明确覆盖。事件只在完整应用后推进客户端 cursor，重复 eventId 幂等处理；缺口、过期、慢客户端一律 resync。过滤改变视为新订阅，不能继续拿旧过滤 cursor 猜另一 scope 的状态。

journalId 在普通重启保持，在状态恢复/通知日志重置时更换；旧 journalId 的 cursor 一律 resync，不能把数字相同视为同一事实前缀。topics 和 scope 仍经订阅授权，不能利用 runtime scope 读取全部插件/Thread 私密事件。

Outbox 在业务提交时分配通知序号，独立消费者转存审计和 NotificationJournal；两者确认后才能删 Outbox。快照 cursor 是已提交水位，不是异步 journal 尾部；尚未转存的通知需要等待。journal 可按政策清理，不等待浏览器 ACK；它是唯一补放来源，不再使用快照期间的前端事件暂存数组。

客户端 owner/generation 检查适用于成功、失败和订阅帧。它只决定哪些异步结果可以应用，不改变服务端业务结局。主 WebUI 和 `main:plugins/*/webui` 通过各自公开 DTO/bridge 适配，保持原 CSS、DOM 和控件位置。

### 11.3 三类草稿和字节流

Composer 草稿属于浏览器逐 Thread 本地状态；它不使用执行流协议。模型草稿由 Runtime 生产，Executor 输出由 Agent 生产：

| 流 | 稳定关联 | 单位/载荷 | 完成含义 |
| --- | --- | --- | --- |
| 模型草稿 | streamId、invocationId、attemptId、业务 executionId | utf16，文本片段 | 草稿结束仍需等待对应完整 Assistant/终态可见，不能自动当作历史 |
| 工具原始输出 | streamId、完整 ExecutionIdentity、channel | byte，字节/Base64 或内容分段引用 | durableEnd 是已持久前缀，不表示工具成功 |

所有 offset 使用对应单位的名义 Counter 字符串，range 为 `[start,end)`；不能把安全整数形式与十进制 Counter 随接口任意混用。请求与数据分段的 v1 结构固定为：

```ts
type ModelDraftResumeRequest = {
  invocationId: InvocationId;
  attemptId: OpaqueId;
  streamId: OpaqueId;
  unit: 'utf16';
  from: Utf16Offset;
  maxUnits: number;
};
type ModelTextChunk = {
  invocationId: InvocationId;
  attemptId: OpaqueId;
  streamId: OpaqueId;
  unit: 'utf16';
  start: Utf16Offset;
  end: Utf16Offset;
  text: string;
  digest: Digest;
};
type ExecutorOutputRequest = {
  identity: ExecutionIdentity;
  streamId: OpaqueId;
  unit: 'byte';
  from: ByteOffset;
  maxBytes: number;
};
type ExecutorByteChunk = {
  identity: ExecutionIdentity;
  streamId: OpaqueId;
  unit: 'byte';
  start: ByteOffset;
  end: ByteOffset;
  payload: { kind: 'base64'; data: string }
    | { kind: 'content_slice'; content: ContentRef; offset: ByteOffset };
  digest: Digest;
};
```

maxUnits/maxBytes 是接收端限额内的正安全整数；from 是相同 stream/单位的合法 offset。早于可保留前缀返回 gap，晚于生产者已知尾部返回 invalid_cursor；正好位于未完成尾部可返回空 chunks 和 complete=false，不创建新流。ModelTextChunk 的 `end-start=text.length`（UTF-16 单元），digest 摘要其合法 Unicode 文本的 UTF-8 字节，不使用该字节长度当 offset。ExecutorByteChunk 的 `end-start` 等于 Base64 解码后长度，或 content_slice 从 offset 开始所取的该段字节数；切片不得越过 content.byteLength，digest 摘要切片原字节，不拿整个 blob 的 digest 替代。

`StreamResumeReply` 为 `chunks={streamId,unit,chunks,nextOffset,complete}`、`gap={streamId,unit,availableFrom,availableEnd}` 或 `unavailable={reasonCode}`；各 offset 的名义类型由 unit 决定，Executor availableEnd 不超过 durableEnd。关联 invocation/attempt/identity 不匹配则明确拒绝，不给另一个流顶替。from 落在不合法 UTF-16 边界时拒绝游标，不拼接半个字符。

非空数据 chunk 必须 start<end；空尾部用空 chunks 回复，不发送零长度 chunk。重复范围内容一致才去重；范围缺口返回 gap，内容冲突或摘要校验失败报告 unavailable（`stream.integrity_failed`）并停止应用该流，不当作普通缺失反复补拉。不同 streamId/attempt/unit 不拼接。字节流的文本解码由 adapter 单独维护映射，不改原字节 offset。

缓存失效不重跑模型/工具。Runtime/浏览器断线后使用原 stream 身份补放；重新查询业务终态再交接草稿。消息未确认时保留 composer 原文本与 messageId，版本刷新或 resync 不清空它。

### 11.4 MCP 和 QQ adapter

MCP owner 发布 server 配置、工具目录 revision 和实际 target 引用。adapter 负责 SDK/stdio/HTTP 异构格式，并将原生 content blocks、structured content、isError 放入有来源 schema 的受限 SemanticResult；不能为了公共 DTO 统一而删掉结构信息。模型/展示投影从该 schema 取自己需要的表示；任意 MCP image/嵌套 images 不自动符合 Vision 契约。

MCP 调用不声称拥有 Executor 连续序号去重保证；已可能派发的原生调用失败按未决观察处理，不自动重发副作用。stdio 句柄、Bearer、DNS/连接策略属于 MCP 子系统私有连接数据。

QQ adapter 只验证入口、归一化内容与来源证据，交给 C03 形成 MessageAccepted。routeKey 绑定 account/chat/project 与原接收 Thread，不依赖浏览器当前选择。接收 allowlist 不代表工具授权；MCP 未就绪只登记该集成 owner 的等待原因，恢复只解除自身等待，不改用户 Pause。

## 12 C11 审计、预算与回收

### 12.1 可靠审计的输入

Audit 接收 `AuditFact={eventId,contract,owner,operation?,attemptId?,parentOperation?,actor?,eventType,revisions?,inputDigest?,resultDigest?,safeSummary?,protectedRefs?,occurredAt}`。eventType 由发布模块命名，不要求 Core 穷举所有插件事件；安全摘要的 schema/长度受注册约束，不是任意对象日志入口。

业务 owner 在状态事务中准备最小事实和 Outbox；Audit exporter 仅改变分段/导出表示，不能据日志反向推进 Thread。私密 Header、token、环境变量和未经授权原文不进入 AuditFact；排错细节使用有限 TraceRef，不能用它作为唯一恢复状态。

查询返回 `AuditPage={items,nextCursor,expiredRanges}`，授权范围由查询主体/owner 决定。原始输出已过期返回过期元信息，不能从当前状态伪造旧 trace。

### 12.2 预算使用与归还

`BudgetRequest={owner,budgetClass,operation?,amount,usageClass:new_work/control}`；amount 明确 bytes/count/slots 的单位，不用无单位 number。ResourceBudget 返回本地 Reservation 或结构化拒绝；Reservation 不是客户端可自报的 quota grant，也不能序列化给插件。

调用 owner 在真正接纳前 reserve，提交时绑定该 operation，终结或撤销未消费预留时 release；同 operation 的 retry 不重复扣量。事务内只使用已准备的预留/同步校验，不 await 另一个服务。观测用量只是 QueryView，不能充当已保证容量的预留。

Runtime、Agent 和本机受管环境池分别维护自身预算权威；跨主机不假装有一个瞬时全局计数器。data 面不能挤占全部 control 预留；control 仅供结算、取消、ACK、释放和清理推进，不是跳过 actor/授权校验的通道。

### 12.3 保护引用和回收授权

ReferenceRegistry 发布 attach/release/query，只允许 owner 操作自身引用；ContentStore/资源 owner 实际删除。`ReclaimCandidate={resourceRef,resourceRevision,category,policyRef,estimatedBytes,protectionSummary}` 只是候选，不是删除许可。

清理时由资源 owner 在事务内复核并标记 deleting，阻止新的强引用与删除竞态；若此时有新引用则候选作废。`ReclaimDecision={candidateId,outcome:keep/delete,checkedRevision,reasonCode}` 和清理 journal 同步记录，崩溃后按原身份恢复。清理器不能凭旧查询结果删文件，也不能解除其它 owner 的业务引用。

租约与持久引用是不同接口：Lease expiry 可释放运行资源，不能删除 ContentRef；ACK 只解除对应未交接保护，不解除历史/当前上下文的引用。更换磁盘日志实现或对象存储只改变 Audit/ContentStore/清理 adapter，不把目录名带到 Thread、插件或浏览器。

## 13 C12 配置、组件能力和发布

配置由对应 owner 发布 schema 和只读视图，不设可任意读写所有配置的全局 Config 对象。写命令为 `{operationId,owner,expectedRevision,schemaRef,patch}`；patch 的字段和 null/省略语义由该 schema 定义。Secret 走独立写入端口，公开查询只返回是否配置/掩码；Provider 的实例配置变化发布新 revision，不重定向已冻结调用。

`ComponentDescriptor={componentId,buildId,providedContracts,requiredCapabilities}` 按 Web、Runtime、插件 UI/bridge、Agent 分别发布。CapabilityRef 具有独立名称、major 和所需最小修订；连接 adapter 在调用前验证，不把软件版本字符串大小当协议兼容性。

`ReleaseDescriptor={componentId,buildId,artifactDigest,assetsManifestRef,providedContracts,compatibilityDeadline?}` 由该发布 owner 保存。部署命令声明明确 component/scope/目标 build，先验证兼容与工件，再变更入口；不自动扩大 scope。Web-only 不重启 Runtime，Agent 也不因 Web build 变化而升级。

ReleaseRegistry 为当前、回滚和有效兼容承诺建立持久保护引用；截止后先撤销相应兼容，再整版回收资源。实际文件目录、systemd unit/cgroup、快照路径和 npm 构建细节是平台/部署私有实现。组件可以独立发布，但恢复时仍须核对实际数据和回执依赖，不能只换一个 bundle 假装完成数据回滚。

## 14 契约演进与改动范围

### 14.1 依赖方向和适配责任

公共定义按 owner 分包，common 只依赖语言/JSON 值，不反向导入业务模块。ModelPrompt 不导入 Context 内部单元；ToolRoute 不导入完整 Environment 对象；Executor 不导入 Thread；Web DTO 不导入 repository 行。需要互相引用时使用最小身份/来源值，或由组装层 adapter 映射两个分别拥有的 DTO，不创建循环依赖的大公共实体。

实现中每个公开契约的类型、运行时 decoder、编码/摘要 fixture 和兼容测试由同一 owner 维护；接口文档定位到该公开定义，不在浏览器、Agent、插件各复制一份“差不多”的类型。可以生成必要 schema/SDK，但不要求为私有函数建公开接口或为每个端口建空壳类。消费者只 import 使用的公开 facet，不通过一个导出全部状态的 barrel 访问私有类型。

### 14.2 兼容判断

| 改动 | 兼容规则 |
| --- | --- |
| 私有存储/算法/SDK/平台实现 | owner 内迁移或换 adapter；公开保证不变则公共契约不升版 |
| 查询结果新增纯描述的可选字段 | 同 major 可添加；旧 reader 可忽略，不能借新增字段改变原字段含义 |
| 命令新增影响行为的输入 | 发布新 schema/能力并先协商；旧 writer 不提交，旧 receiver 明确拒绝不认识的业务字段，不静默忽略 |
| 必填字段、单位、身份、空值、提交点或幂等含义变化 | 属破坏性变更；新 major/新命令，显式适配或迁移，不只改类型别名 |
| 联合类型新增业务分支 | 需要该能力的消费者先协商；旧 reader 显示 unsupported 并查询/同步，不能猜默认或当作 completed |
| 新 owner error code、已知 category | 可用 category 安全展示/协调；不依据未知 code 自动重试副作用 |
| 工具/插件自有 schema 改变 | 只升级该 owner 的 schema；固定旧 invocation 继续按旧 schema 解释，Core 公共词汇不自动改版 |
| 保留 TTL/容量调整 | 配置/政策 revision 改变；不改变引用与 ACK 语义，不因缩短 TTL 删除受保护数据 |

`ContractRef` 负责语义主版本，精确 `SchemaRef`/digest 固定实际验证定义，组件 build/version 负责发布追踪。协议帧可携带已协商 ContractRef 或由握手固定，不要求进程内每个小对象都重复序列化版本字段。

JSON 命令按固定 schema 严格验证；只忽略声明为非语义扩展的 envelope 元数据。输出中未知可选描述字段可以忽略，未知业务分支不能参与调度。旧 HTTP DTO 由单一 facade 映射；旧 number 型计数仅在安全范围内无损转换，无法表示时明确不兼容，不截断。兼容代码有退出条件，不发展为永久双写存储。

### 14.3 修改影响矩阵

| 计划修改 | 首要改动模块 | 需要保持或单独演进的契约 | 正常不应波及 |
| --- | --- | --- | --- |
| 更换 Context 树/存储结构 | Context repository/迁移 | ContextReadView、范围条件、来源证据 | Provider wire、Agent、Web 样式 |
| 更换摘要算法 | 对应摘要 producer | SummaryInput/Evidence 和语义配置快照 | Thread 控制、Executor、所有记忆插件 |
| 接入另一 Provider/SDK | 该 adapter/目录/授权实现 | ModelPrompt、Completion、能力声明 | Context 内部状态、Executor 工具 |
| 更改工具参数/结果 | 工具 owner/validator/结果 codec | 该工具 SchemaRef、固定调用及权限 digest | 无关工具与 Thread 公共身份 |
| 修改权限规则存储 | PermissionService | PermissionBinding/Check 和 scope revision | Tool handler、Agent ledger 格式 |
| 换容器平台 | Environment adapter/部署器 | EnvironmentAccess、Workspace 映射、生命周期保证 | 模型与插件状态、Executor 工具协议 |
| 调整心跳频率 | LeaseCoordinator 配置 | LeaseKey/代次/续租顺序和到期含义 | 工具结果、对话历史、模型选择 |
| 修改去重/ACK 协议 | ExecutorClient 与 Agent wire/ledger | 完整 identity、接纳水位、终态 digest、恢复迁移 | 由 Dispatcher adapter 隔离 Thread/Web；业务保证改变仍需上层审阅 |
| 修改 Goal/Todo 私有字段 | 该插件/私有迁移与自身 UI | 该插件公开 view/command schema | Core Thread/Context/其它插件 |
| 调整 Web 组件组织 | Web owner/DTO adapter | Snapshot、通知、草稿单位及既有视觉基线 | Agent、Provider SDK、SQL schema |
| 修改日志分段/清理存储 | Audit/ContentStore/清理 adapter | AuditFact、水位、保护引用和过期查询 | Thread 推进与插件业务状态 |
| 增加新消息集成 | 新 ingress adapter/来源授权 | MessageRequest/Origin 和去重证据 | Thread 消费循环和模型调用 |

矩阵不是保证一切修改都局部：如果产品含义变了，例如允许跨 Executor 迁移同一个 Thread，就必须同时修改真实涉及的 binding/执行/恢复契约。边界的作用是准确列出这些依赖，不能把语义变化藏进一个“兼容 adapter”中。

## 15 交互链路与契约验收

### 15.1 一次消息到结果的链路

1. Web/Child/QQ adapter 验证来源，调用 C03，取得稳定 MessageAccepted。
2. Thread 在可推进边界读取 C04；ModelPreparation 把单元和来源贡献映射为 C05 prompt，不暴露内部树。
3. ModelInvoker 冻结并执行调用；完整 Completion 通过 C02 提交 Assistant、批次和 round。
4. Dispatcher 把模型调用映射为 C06 FixedToolCall，最终检查精确 PermissionBinding。
5. Executor adapter 把 Runtime 调用/工作区引用映射为 C07 identity/target；Agent 接纳并建立 C08 execution 租约，输出按字节持久。
6. Runtime 接收 ToolOutcome，通过 C02 提交结果/来源/引用后 ACK；C10 通知从同事务 Outbox 补放给当前 Web owner。

每一步依赖对方公开的数据和保证，不依赖其内部表/SDK/缓存。传输失败回到原身份的查询/观察，不跨步骤重新生成新意图补空缺。

### 15.2 异步结果和清理的链路

摘要 producer 取得冻结来源，返回 SummaryInput/Evidence；ContextService 只校验对应写范围并决定应用。失败/冲突仍在原操作回执中，插件 reload 不重新收费。历史与当前 root 各持强引用，审计输入详情只是软引用；清理器先在资源 owner 复核保护，不能从插件是否启用推断内容可删。

### 15.3 实现时必须具备的契约检查

| 检查组 | 必须证明的内容 |
| --- | --- |
| 值与 codec | Counter 超过 JS 安全整数仍无损；省略/null/未知分支按规则处理；身份不混用；JCS/digest 两端 fixture 一致 |
| 命令与观察 | committed/accepted 提交点明确；同意图重试幂等；丢答复/本地取消不伪 rejected；错误不泄密 |
| 原子与引用 | 消息/模型/工具联合提交全成或全退；未持久结果不 ACK；staged blob 与清理并发不出现悬空引用 |
| 冻结与变化 | 无关 scope 改动不使调用重新收费；目标/来源变化正确 conflict；旧 actor/route/schema grant 不被复用 |
| Executor 与租约 | seq 乱序/取消填槽/回收/槽复用不重复执行；pending 截止与 claim 原子竞争；租约无跨 owner 释放/旧代复活 |
| Web 与流 | 同一读取边界取得 authority/branch/cursor；恢复后旧 journal cursor resync；UTF-16 与 byte、不同 attempt 流不混拼 |
| 版本与局部替换 | 每个 adapter 有旧/新 fixture；替换一个私有实现时，未改变的消费者契约测试保持通过 |
| 导入和公开面 | 公共包不导出内部 state/SQL/SDK；插件拿不到未声明 facet；公开 DTO 用 allowlist 映射，不继承私有实体 |

以上是实施验收要求，不是本次已经运行或通过的代码测试。评审一次契约修改时列出受影响的 owner、消费者与版本范围，连同这些检查一起更新；无需为了私有实现变化同步改写全部模块。


## 16 本轮实现的明确关联与恢复边界

- 历史 `recordId`、`messageId`、model invocation、model execution、tool call 和 tool execution 都是独立身份。Web DTO 的 MessagePayload 传 `messageId`，AssistantPayload 传实际 `executionId`，每个 ToolCall 传实际 tool `executionId`。客户端不拼接身份。ExecutionView 的 `projectionThrough` 与 `assistantSeq` 由 Runtime 提交，草稿缓存不能冒充执行状态 owner。
- Agent 终态发布时 `terminalRevision == receiptRevision`。ACK 可以推进 receiptRevision，但 terminalRevision/digest 固定；Runtime 必须先验证终态并在同一事务落盘原始收据、输出摘要/内容引用和语义结果，再 ACK。OutputPage 按 streamId 查询，channel 仅表示 stdout/stderr 等用途。
- Shell 启动在用户命令前等待明确 gate；进程身份记录持久化成功后才放行。调用方取消与运行期限先请求退出，宽限期后终止原进程组，确认实际进程关闭再给终态。Runtime shutdown 使用 detach，不把停止观察伪装成工具取消。
- 连接 Profile 的 endpoint/root 修改仅用于新绑定；既有 Thread 保持目标。换 endpoint 时已有凭据必须显式重新提供或清空；同目标 token 轮换由环境 owner 提升配置 revision。释放租约和纯观察不能启动环境。
- 新格式离线恢复产生新的 Runtime authority，保留安装身份以维持 ContentRef。恢复隔离由 Runtime 自己提交；未知工具效果保持阻塞，无未知效果的旧 Thread 经显式 Continue 才推进。旧数据归档不参与此流程。
