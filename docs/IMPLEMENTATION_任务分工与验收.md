# Pico 重写任务分工与验收

实施依据为分层设计和模块数据契约。2026-11-03 用户授权完整重写，并要求用 Luna 子代理执行；核心设计已确定，子代理按明确所有权并行实现，主协调者负责公开接口、存储基础设施、整合与验证。

## 固定要求

- 新核心不读取、复制或 import 归档源码的 Runtime、Store、Executor 状态机实现；依照两份规范独立编写。
- 归档源码仅用于前端视觉/布局及确需保持的 UI 和外部工具格式核对。查看旧后端必须说明局部兼容目的，不将其整体包装成新核心。
- 所有新运行与测试使用 `data/runtime/` 或临时目录；不打开/修改旧 data 数据库，不覆盖 dist 线上工件，新实现不部署；旧 Runtime 已按用户后续指示停止。
- 不交付 mock 核心、TODO handler、空插件页面或借旧服务代办的新 facade。每项现有可见能力必须有真实状态 owner 和可运行路径。
- 单一线程推进、持久当前上下文、三来源统一租约、可靠接纳/输出/ACK、有限资源、公开 DTO 适配及旧 UI 保持都是完成条件。

## 任务及所有权

| 任务 | 写入范围 | 必须交付 |
| --- | --- | --- |
| 公共基础与整合（主协调者） | src/contracts、src/codec、src/persistence、src/application、src/server、构建配置 | 强校验与摘要、SQLite 当前态/历史/回执/Outbox/blob/保护引用、预算、应用组装、认证API及通知同步、完整集成 |
| E 通用 Executor（Luna） | src/executor、src/environment、test/executor、test/environment | Agent/客户端、producer 接纳序号、启动claim/取消/输出/ACK、工具、统一租约和 Host/Container/Remote 生命周期 |
| R Runtime 与模型（Luna） | src/runtime、src/context、src/model、test/runtime、test/context、test/model | 单推进者、控制与恢复、持久 ContextState/分支/摘要、Provider目录/授权/统一模型流及取消 |
| W 前端保持（Luna） | src/web、src/compat、public、index.html、vite.config.ts、test/web | 旧DOM/CSS/主题/插件界面基线，隔离兼容DTO，新的单owner/cursor同步与草稿交接，无旧后端运行依赖 |
| P 插件与集成（下一独立批次 Luna） | src/plugins、src/integrations、plugins、test/plugins | 所有内置插件真实契约和状态、权限、MCP/QQ、provider入口及原插件UI桥接 |
| M 运维与归档（范围更新） | scripts、test/deployment | 旧数据私有归档、新格式独立启动/备份恢复、工件与启动说明；用户已取消旧数据迁移与兼容 |

不允许并行修改同一模块；公开契约由主协调者维护，需求通过消息协调。子代理不提交 Git、不执行部署或真实模型调用；各自运行有明确所有权的临时环境测试，主协调者运行最终整合检查。

## 验收与进度

每个任务需要实现文件清单、针对性测试、接口说明和未解决项。完成以类型检查、独立契约/故障测试、跨模块集成、浏览器视觉/交互、新格式备份恢复演练及资源试验为准，不以文件存在或测试数量作完成依据。主设计 UI01–UI40/A01–A40 必须保留并建立对应覆盖记录。

- E/R/W/P/M 的新实现与根应用整合已完成；运行入口为 `src/server/main.ts`，独立 Agent 入口为 `src/executor/main.ts`。
- 最终完整构建通过；开启全部本地 socket/子进程测试开关的全量回归为 **57 个测试文件、187 项通过、0 项跳过**。
- 浏览器完成了模拟 Provider 配置、Chat 创建/发送、命令选择执行、Host 拉起、单次审批、工具输出、模型输入详情、重启后已完成未 ACK 结果交接，以及桌面/390×844 移动端检查。64 个 Web CSS 文件与 reference 的样式内容一致（一个原文件仅移除结尾空行）。
- 本机实测为 Linux、Node.js 26.13.0。没有执行完整生产发布流程；新版 Runtime 的启动与在线检查记录见下文。真实 Podman、远端 Windows、QQ 账号、真实 Provider/OAuth 的验收范围见下文。

## 2026-11-03 停机与数据归档

- 当前分支 `rewrite-11-03`。旧 `pico-runtime.service` 已停止，宿主服务状态 `inactive/dead`、`MainPID=0`、原 4173 端口无监听。停机前隔离了 30 个容器辅助进程；未执行容器/卷清理。
- 旧代码和历史设计文档在本地 `main` 分支。`archive/legacy-20261103T040538Z/` 保留旧运行数据快照、预览数据库和部署状态；重复源码/文档以及可重建的 dist、插件 bundle 和旧部署 bundle 已清理。清理后的 manifest 包含 558 个文件，其中旧 data 快照 556 个文件；4 个 SQLite 数据库通过 `quick_check`，三份旧运行数据库与归档副本逻辑内容一致。`archive/` 和 `data/` 均由 Git 忽略，不提交归档数据或凭据。
- 根 `data/` 中原有的旧数据库及 WAL/SHM、Executor 文件和日志、Podman 配置与插件预览目录现已清理；对应可恢复快照保存在 `archive/legacy-20261103T040538Z/data/`。外部工作目录、卷及共享 Podman graphroot 原地保留，不声称已包含于仓库归档。新版默认状态根是 `data/runtime/`，首次启动时与旧数据分开创建。
- W 首次 UI 构建曾写入旧忽略产物 `dist/client-build`；旧版 `dist/` 已整体移入私有归档。当前构建统一使用 `dist/`，通过源码即可重建。

## 2026-11-03 新版 Runtime 启动

- `npm run build` 成功；Vite 提示主 JavaScript bundle 超过 500 kB，未影响构建。新版 Runtime 已通过用户级 transient systemd unit `pico-runtime-rewrite.service` 启动，监听 Tailscale 地址 `100.64.209.124:4173`。用户 systemd 管理器中原有访问令牌为 64 字节，仅在内存中交接，没有写入日志或命令行。
- 启动后确认 unit `active/running`、监听 PID `2083722`、进程环境中的令牌长度为 64 字节，`GET /` 返回 HTTP 200。首次启动创建了 `data/runtime/` 下的新格式数据库和密钥文件；未读取归档旧数据库。
- 这是 transient unit，不是持久 unit 文件；当前没有配置开机自启或失败自动重启。日志可用 `journalctl --user -u pico-runtime-rewrite.service` 查看。此次只确认进程、监听和 Web 根页面，不代表已完成登录、Provider、Thread、Executor 或完整生产发布验收。


## 分层交付与建议审阅顺序

| 部分 | 实现与职责 | 主要契约与需注意处 | 证据 |
| --- | --- | --- | --- |
| 1 共享词汇与持久边界 | `src/contracts`、`src/codec`、`src/persistence` | 字符串计数器、严格 JSON/摘要、完整 actor/authority/intent 幂等；SQLite owner lock、状态/审计 Outbox 同事务；内容引用和通知游标分开管理 | codec/persistence tests、实体恢复及通知断点测试 |
| 2 Runtime/Context | `src/runtime`、`src/context` | 单推进者；Pause 完成当前 step、Interrupt 明确取消、shutdown detach；不可拆工具批次；当前可见链支撑上下文热路径，原始历史独立保留；摘要来源 CAS/分支/restore | Runtime/Context tests、10k 已隐藏单元读取回归、压缩后 fork、恢复隔离与模型队列/Inbox 背压 |
| 3 模型 | `src/model`、`src/application/auxiliary.ts` | 主/辅助调用统一冻结目标与 attempt；传输重试范围明确；完整结构化 prompt/工具集计量，不能把上次输入 token 当当前上下文；请求详情软引用、业务结果强引用 | Responses/stream/discovery/admission/accounting tests、模型输入浏览器查询 |
| 4 Executor/环境 | `src/executor`、`src/environment`、`src/application/environments.ts` | producer 槽/代次/连续接纳水位；进程登记后 gate 放行；固定终态版本；本地输出和收据提交后才 ACK；viewer/plugin/execution 同租约；观察/释放不唤醒，使用范围保护缓存句柄 | 真 Agent＋Transport＋HTTP 交接测试、Host 缓存淘汰后停止、并发 ledger owner 拒绝、快速 shell 启动/取消/强杀测试 |
| 5 插件/集成 | `src/plugins`、`src/integrations` | 每插件 state/repository 作用域；暂存注册与 generation 检查；权限精确绑定实际调用；Vision 只读投影 ContentRef；MCP 空闲连接关闭、目录保留与惰性重连；QQ durable ingress/ACK | 插件/模型生命周期与审批流程、MCP fake transport/真实 stdio、QQ fake WebSocket 回归 |
| 6 应用/Web | `src/application`、`src/server`、`src/web`、`src/compat` | 应用门面负责跨 owner 关联；Web 使用明确 message/execution 关联，不拼接 ID；快照/cursor 与独立草稿；页面固定 authority；旧页面写入拒绝；原 UI 布局/样式保持 | HTTP/WebSocket、auth/authority/DTO、原 CSS 哈希核对、实际桌面/移动端流程 |
| 7 运维与资源 | `scripts`、`src/persistence/offline-recovery.ts` | 新数据根离线备份/完整性清单；未知效果隔离恢复；独立 Agent 工件及 current/rollback；不导入旧格式，不删除用户目录/卷 | 离线 CLI 临时目录演练、真实 Application 备份恢复测试、1000 次环境访问缓存有界试验 |

## 关键整合修正

1. `terminalRevision` 与终态发布时的 `receiptRevision` 相等，ACK 后 terminal 不变。已补真实 Agent + Transport 测试，避免两端 fake 恰好复现同一错误。
2. Shell 使用 stdin gate，避免 STOP/CONT 信号顺序竞态。注册失败/取消时不放行；退出宽限期后终止原进程组；终态等待真实关闭。
3. 历史、模型、工具和草稿使用独立的明确身份关系。执行状态查询不依赖草稿是否仍在缓存，也不依赖当前历史分页。
4. 原 Permissions UI 保持不变；审批接口适配原 `allow`/`rememberForThread` 请求，真实调用经审批后执行。没有新增替代原流程的审批布局。
5. 不把连接配置编辑变成已有 Thread 的目标切换。换地址要求显式重设/清空凭据，凭据轮换只影响同一端点的既有环境。
6. 恢复快照时不能信任“数据库里没记录”代表“外部没发生”。所有旧 Thread 暂停；未确认模型不重生成，unknown 工具批次不自动重投，包括已经 settle 但效果仍 unknown 的批次。

## 当前资源参数与回收行为

- HTTP 同时接纳最多 128 个新请求，另留 16 个控制请求；正文共享预算 64 MiB，控制正文另留 4 MiB。请求结束释放预算，不无限等待。
- Runtime 模型同时最多 4 个，等待最多 128 个。每 Thread 未消费消息最多 256 条/8 MiB，单消息最多 1 MiB UTF-8；重复接纳仍返回原身份，超限不丢已接纳消息。
- 环境 runtime 缓存默认最多 128 个，空闲 5 分钟可淘汰，有限在途访问持引用；1000 次访问试验使用上限 8，并验证结束后回收到 0。持久配置本身属于业务状态，未在试验中删除来伪造稳定。
- Lease TTL 60 秒；浏览器选中且可见时每 20 秒续租，插件与执行采用同一来源模型。到期空闲停止受管环境，Remote 释放本地句柄，不删除用户工作区/卷。
- MCP 物理连接默认空闲 60 秒关闭，工具目录保留；活动调用阻止关闭，显式 stop 后不能惰性复活。重连目录变化会拒绝旧 frozen revision，不重试已开始的 effect call。
- Runtime 审计默认 7 天/256 MiB；通知窗口 15 分钟且有条数/字节预算；模型输入详情、草稿与软内容引用独立到期；Agent 输出有单执行/总量限额，未 ACK 结果不能当日志直接删除。
- 密钥按当前配置引用和冻结调用 pin 保护；孤立旧版本在宽限期后清理。强业务素材、历史、工作内容和活动恢复引用不按普通日志 TTL 删除。

## 验证边界

完整回归命令：

```sh
PICO_EXECUTOR_HTTP_TESTS=1 PICO_SERVER_HTTP_TESTS=1 PICO_INTEGRATION_SUBPROCESS_TESTS=1 npm test
```

浏览器截图：[桌面](validation/desktop.jpg)、[390×844 移动端](validation/mobile.jpg)。它们记录本轮模拟数据流程，不是所有 UI01–UI40 输入组合的像素级回归。组件来源覆盖见 `docs/UI_COMPONENT_INVENTORY.md`。

尚未实机验收：真实 Podman 创建/更新/回滚及卷边界；真实 Remote Windows 进程身份/启动门控；真实 QQ/OneBot 服务；真实 Provider 长流、401 refresh 和 ChatGPT OAuth；多日实时间 SOAK。已执行对应接口/故障测试及模拟时间/固定业务量资源测试，不能据此声称这些外部条件全部通过。

旧生产 Runtime 保持停止。新版项目容器和镜像使用独立的 `data/runtime/podman/`；现存共享 Podman graphroot 位于仓库外，约 14 GiB 且仍有运行容器，因此本次未迁移或停止它。用户绑定的工作目录仍按配置路径保存。Git 忽略整个 `data/`（包含新运行状态和私有归档）、`dist/` 和 `node_modules/`。没有 push 或部署。
