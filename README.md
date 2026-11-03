# Pico 重写工作区

`rewrite-11-03` 分支包含新的 Runtime、Context、通用 Executor、环境管理、插件和 Web 服务。WebUI 使用原有布局、样式与主题资源；数据交换通过新的公开契约适配。

旧受管源码在 [reference/](reference/)。现有运行数据已单独私有归档，原 `data/`、工作目录和容器卷保留。新版默认使用 `.pico-rewrite/`，不读取、迁移或兼容旧数据库。本分支未替换生产服务，旧 Runtime 已按要求停止。

## 本地运行

已验证的开发环境为 Node.js 26.13.0。首次使用安装依赖，然后构建并启动：

```sh
npm ci
npm run build
npm start
```

默认只监听 `127.0.0.1:4173`。通过 `PICO_DATA_DIRECTORY` 指定全新的数据目录。绑定非回环地址时必须设置至少 32 字节的 `PICO_ACCESS_TOKEN`；浏览器登录后使用 HttpOnly 会话。不要将令牌写入仓库。

首次进入后配置 Provider 和模型，再创建 Chat、Host、Container 或 Remote Thread：

- Chat 只使用 Runtime 工具，不创建工作区或启动 Agent。
- Host 使用本次构建的独立 Agent 工件，在需要时启动；执行工具默认需审批。
- Container 需要先执行 `npm run build:executor:image`，并通过 `PICO_EXECUTOR_IMAGE` 指定镜像。实际 Podman 环境需独立验收。
- Remote 需要新版 Agent，创建时验证协议、身份和工作区。连接配置的地址修改只影响新绑定；现有 Thread 保持原目标。

独立运行 Agent 可用 `npm run start:executor -- --workspace-root=/absolute/path --filesystem-mode=scoped --port=8787`。不要将已有旧 Agent 账本作为输入。

## 验证与维护

```sh
npm run typecheck
npm test
PICO_EXECUTOR_HTTP_TESTS=1 PICO_SERVER_HTTP_TESTS=1 PICO_INTEGRATION_SUBPROCESS_TESTS=1 npm test
```

最后一条会在临时目录启动本地 HTTP/WebSocket 和测试子进程，需要允许绑定本地端口。构建产物位于 `.build/`，不会写入旧 `dist/`。

新格式离线备份、隔离恢复和 Agent 更新/回滚步骤见 [运维说明](rewrite-docs/EXECUTOR_RELEASE_OPERATIONS.md)。恢复的旧 Thread 先暂停；效果未知的工具批次保持阻塞，不能把数据库回滚当作重新执行许可。

## 设计与审阅

- [分层架构与行为契约](rewrite-docs/PICO_REWRITE_分层架构与行为契约设计_v1.md)
- [模块交换与共享数据契约](rewrite-docs/PICO_CONTRACTS_模块交换与共享数据契约_v1.md)
- [实施、验收与已知验证范围](rewrite-docs/IMPLEMENTATION_任务分工与验收.md)
- [WebUI 组件覆盖表](test/web/ui-inventory.md)
