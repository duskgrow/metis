# Changelog

All notable changes to Metis will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- 新增 GitHub Releases 稳定版与 Nightly 发布通道：稳定版由 `vX.Y.Z` 标签触发，Nightly 按 UTC 日期、源提交短 SHA 与工作流运行号生成不可变版本 `X.Y.Z-nightly.YYYYMMDD.<短SHA>.<run>.<attempt>` 并仅在 `main` 有更新时发布（支持手动强制新建）；发布 `linux-x64`、`win32-x64`、`darwin-arm64` 自包含 tarball 与 `SHA256SUMS`。
- 新增统一版本注入：`scripts/gen-version.mjs` 从根 `package.json` 及发行覆盖值生成 Server 版本，使 `metis --version` 与发行包 `manifest.json` 一致；新增 Nightly 检查与支持 `--dry-run` 的 Release 发布脚本。
- 新增 Nix 分发通道：`metis-host` / `metis-host-nightly` 包直接获取并校验官方 Release tarball，NixOS 模块与传统 systemd 用户单元模板均可托管 Hub 和 `persistent` Server；发布工作流提交 flake pin 更新 PR 并自动 squash 合并到 `main`。
- 新增 `persistent` / `private` / `ephemeral` 节点分类及 `<METIS_HOME>/host/server.json` presence 文件，支持不依赖固定端口的发现、存活判定与 SSH 节点恢复（ADR 0010）。
- 新增 Desktop SSH 节点接入：复用已授权常驻节点、恢复本机临时节点，或校验并缓存发行运行时后自举 `ephemeral` 节点；通过系统 OpenSSH 与本地端口转发连接，并提供设置界面和 `scripts/ssh-node.mjs` 手动入口。

### Changed

- Hub ↔ 节点数据面统一为节点主动建立的持久出站 WSS 隧道（`/metis/tunnel`），通过 yamux 承载 HTTP 请求和客户端 WebSocket Upgrade；节点在线状态由活隧道与短暂重连宽限判定，Hub 不再要求节点暴露入站地址（ADR 0009）。
- 简化设备配对流程：Desktop 身份页改为“填写设备名称 → 生成并复制配对命令”的表单，仅展示设备 ID 等必要信息，不展示原始命令与公钥；生成的命令通过 `/dev/stdin` 兼容旧版 host CLI；`metis pair --pubkey -` 支持从标准输入读取 PEM；全新 Desktop 配置自动生成 `metis-xx:xx:xx:xx:xx:xx` 格式的随机唯一设备 ID（可用 `METIS_DEVICE_ID` 覆盖）。

### Removed

- 移除节点周期心跳端点、`upstreamUrl` / `METIS_UPSTREAM_URL` 及 Hub 回拨拨号分支；配套 SSRF / upstream URL 校验守卫随回拨攻击面一并删除。Hub 的 Ed25519 门禁、Cookie 过滤与按节点路径隔离保持不变。

### Fixed

- 修复 Hub 隧道代理在普通 HTTP 响应结束后未关闭对应 yamux 流的问题：此前每个经隧道代理的请求都会泄漏一条出站流，累计约 1000 次后所有节点请求返回 502 `max outbound streams exceeded`；现在响应转发完成后关闭流，读取/转发错误与客户端中断路径也会中止流。
- 修复 Desktop 在 Server 或本机 Desktop 重启后不自动恢复连接的问题：节点重连时重新交换会话 Cookie，恢复活动会话 follow、终端 attach 与保留态流；本机私有 Server 异常退出后按退避自动重启，启动过程幂等且不会因重复启动/停止产生陈旧错误状态，并剥离宿主泄露的 Hub/节点环境变量；SSH 书签持久化连接参数，Desktop 重启后自动恢复 SSH 会话并按退避重连，节点“重连”可真正重建 SSH 转发；节点“重连”按钮通过 IPC 真正重建该节点连接（包括 Hub 列表暂时离线时主动重试）、等待就绪并重新拉取会话数据，失败时给出错误提示。
