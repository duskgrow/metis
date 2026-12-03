# metis

中文为正本；[English translation](./README.md) 仅供参考。

面向个人开发者的多主机智能体工作台，支持跨设备接续会话、任务和审批，并集成代码编辑与差异审查。

## 安装

运行 Metis 的主机需要预先安装 Git。

首次发版后可使用 GitHub Release 的安装脚本：

    curl --proto '=https' --tlsv1.2 -LsSf https://github.com/duskgrow/metis/releases/latest/download/metis-installer.sh | sh

按 CONTRIBUTING.zh-CN.md「发布」启用 registry 发布并实际发布 crate 后，也可以从 crates.io 安装。

## 使用

启动 `metis` 可在工作台中打开当前目录。在侧栏输入另一个项目目录的绝对路径并选择 **Open Project**，即可在同一窗口切换项目。

同一 `METIS_HOME` 的桌面采用单实例、多窗口，所有窗口共享当前 Host。启动时优先接入已有 Host，没有运行中的 Host 时才启动桌面私有 Host。关闭非最后一个窗口不会停止共享 Host；关闭最后一个窗口或退出桌面时，由桌面启动的私有 Host 随之停止，已接入的常驻 Host 会继续运行。

`METIS_HOME` 是唯一状态根，默认为 `~/.metis`。根目录保存用户配置 `config.toml`、Host 凭据 `credentials.yaml`、会话历史 `sessions/`、工作账本 `work/<projectKey>/` 以及独占锁 `host.lock`；Host home 固定为 `host/`，其中 `host/connection.json` 记录当前连接信息，`host/storages/` 保存持久 Host 状态，`host/cache/` 为可清理缓存。使用不同的 `METIS_HOME` 可以并存隔离的开发和生产实例。

使用 DeepSeek API 时，先在启动环境中设置 `DEEPSEEK_API_KEY`。Composer 从 Host 读取可用模型，并在发送时使用所选模型和 Effort。

`metis --help` 可查看命令帮助。无显示运行包使用 `bin/metis host` 启动常驻 Host；常驻服务也可由 systemd、launchd 或 Windows 登录任务管理。

## 设计文档

- [产品架构与运行方式](./docs/architecture.md)
- [产品范围与里程碑](./docs/product-scope.md)
- [DeepSeek Harness 集成调研](./docs/research/deepseek-harness.md)

## 开发

    direnv allow   # 或 nix develop（进入 devShell 会自动安装 git 钩子）
    just ci        # 本地核心质量门；CI 另跑平台矩阵与托管侧检查

详见 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)。

## 许可证

MIT OR Apache-2.0，见 [LICENSE-MIT](./LICENSE-MIT) 与 [LICENSE-APACHE](./LICENSE-APACHE)。
