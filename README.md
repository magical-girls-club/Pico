# Pico 重写工作区

当前分支 `rewrite-11-03` 用于 Pico 重写设计与后续实现。

- [reference/](reference/)：旧实现的源代码、插件、测试、构建配置、脚本和历史文档。旧实现基线为 `7ec6308`，保留用于行为核对和迁移参考。
- [rewrite-docs/](rewrite-docs/)：本次重写的设计文档，与旧设计分开维护。
- [详细设计草案](rewrite-docs/PICO_REWRITE_分层架构与行为契约设计_v1.md)：当前待审阅版本。
- [模块交换与共享数据契约](rewrite-docs/PICO_CONTRACTS_模块交换与共享数据契约_v1.md)：字段、端口、提交点、版本兼容与变更影响范围。

新的实现尚未开始。旧项目的使用说明见 [reference/README.md](reference/README.md)。

本地未纳入版本控制的运行数据、依赖和构建产物保持原位，不属于 `reference/` 的源码归档。目录整理不迁移生产数据，也不发布或重启服务。
