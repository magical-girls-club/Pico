# Pico 重写工作区

`rewrite-11-03` 分支包含新的 Runtime、Context、通用 Executor、环境管理、插件和 Web 服务。WebUI 使用原有布局、样式与主题资源；数据交换通过新的公开契约适配。

旧代码和历史设计文档可在本地 `main` 分支查看；文档中的 `main:<path>` 可用 `git show main:<path>` 查看。旧运行数据和需要保留的部署状态位于[本地私有归档](archive/legacy-20261103T040538Z/)。`archive/` 和 `data/` 均由 Git 忽略。新版运行数据默认写入 `data/runtime/`，不读取、迁移或兼容旧数据库。

## 本地运行

已验证的开发环境为 Node.js 26.13.0。首次使用安装依赖，然后构建并启动：

```sh
npm ci
npm run build
npm start
```

默认只监听 `127.0.0.1:4173`。通过 `PICO_DATA_DIRECTORY` 指定新版状态目录，默认是 `data/runtime/`；Podman 镜像和容器默认存放在该目录下的 `podman/`，可用 `PICO_PODMAN_ROOT` 覆盖。用户选择的工作目录仍按其绑定路径保存。绑定非回环地址时必须设置至少 32 字节的 `PICO_ACCESS_TOKEN`；浏览器登录后使用 HttpOnly 会话。不要将令牌写入仓库。

WebUI 支持 HTTP 访问，包括插件设置页、UUID 生成、报告复制和模型草稿摘要校验，不要求浏览器提供安全上下文专用的 API。在不可信网络上仍建议使用 HTTPS，保护传输中的登录凭据和工作区数据。

首次进入后配置 Provider 和模型，再创建 Chat、Host、Container 或 Remote Thread：

- Chat 只使用 Runtime 工具，不创建工作区或启动 Agent。
- Host 使用本次构建的独立 Agent 工件，在需要时启动；执行工具默认需审批。
- Container 镜像会在全量部署时自动构建，并按发布版本单独标记；`npm run deploy -- --checks` 不会修改 Podman 镜像存储。使用已有镜像时，可通过 `PICO_EXECUTOR_IMAGE` 指定并传入 `--skip-executor-image-build`。
- Remote 需要新版 Agent，创建时验证协议、身份和工作区。连接配置的地址修改只影响新绑定；现有 Thread 保持原目标。

独立运行 Agent 可用 `npm run start:executor -- --workspace-root=/absolute/path --filesystem-mode=scoped --port=8787`。不要将已有旧 Agent 账本作为输入。

## 验证与维护

Linux 用户级服务的部署命令、无 token 确认参数和回滚说明见 [重写版部署流程](docs/production-deployment.md)。

```sh
npm run typecheck
npm test
PICO_EXECUTOR_HTTP_TESTS=1 PICO_SERVER_HTTP_TESTS=1 PICO_INTEGRATION_SUBPROCESS_TESTS=1 npm test
```

最后一条会在临时目录启动本地 HTTP/WebSocket 和测试子进程，需要允许绑定本地端口。构建产物位于 `dist/`；旧版构建目录已移入私有归档。

新格式离线备份、隔离恢复和 Agent 更新/回滚步骤见 [运维说明](docs/EXECUTOR_RELEASE_OPERATIONS.md)。恢复的旧 Thread 先暂停；效果未知的工具批次保持阻塞，不能把数据库回滚当作重新执行许可。

## 目录约定

- `docs/` 集中存放分层设计、数据契约、运维、验收和 WebUI 组件清单。
- `data/runtime/` 是新版默认状态根；Pico 管理的 Podman 镜像与容器使用 `data/runtime/podman/`。现存共享 Podman 存储不迁移；用户工作目录仍由绑定配置决定。
- `archive/legacy-20261103T040538Z/` 保存旧数据快照和需要审计/恢复的本地状态；重复源码、文档和可重建构建产物已从归档移除。新版不读取这个旧格式快照。
- `dist/` 是 `npm run build` 生成的编译输出，`npm start` 和镜像构建会读取它；可从源码再生成，所以不作为持久数据归档。
- `.aws/` 是当前工作环境提供的空挂载点，Pico 源码没有引用；它不存放项目数据。
- 插件源码位于 `src/plugins/`，Executor 内核和内置工具位于 `src/executor/`。一个插件包可用同一 manifest 声明多个入口，不需要独立 `executor-plugins/` 目录；第三方 Executor 入口当前尚未接入加载器。

## 设计与审阅

- [分层架构与行为契约](docs/PICO_REWRITE_分层架构与行为契约设计_v1.md)
- [模块交换与共享数据契约](docs/PICO_CONTRACTS_模块交换与共享数据契约_v1.md)
- [实施、验收与已知验证范围](docs/IMPLEMENTATION_任务分工与验收.md)
- [WebUI 组件覆盖表](docs/UI_COMPONENT_INVENTORY.md)
