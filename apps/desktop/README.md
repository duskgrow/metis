# Metis Desktop (`@metis/desktop`)

Metis Desktop 是面向主力开发场景的跨平台桌面工作台，在同一窗口中统一管理本机私有主机与通过 Metis Hub 发现的全部远程主机。

## 能力与运行模式

- **离线独立可用**：启动时自动拉起并托管一个仅服务本窗口的私有 `Metis Server`（监听本机回环随机端口），退出桌面时自动回收。
- **多主机无串扰切换**：每个节点绑定独立的 `WebContentsView` 与 Chromium 存储分区（`persist:metis-node-<nodeId>`），切换主机保留各自滚动位置与状态，且自动完成 Ed25519 登录与会话 Cookie 交换。
- **设备身份持久化**：首次启动自动生成 Ed25519 设备密钥对并保存在 `$METIS_HOME/desktop-config.json`。

## 开发命令

```bash
pnpm run build
pnpm run dev:desktop
```

整体架构与状态归属见 [系统架构与运行方式](../../docs/architecture.md)，演进路线见 [ADR 0004](../../docs/decisions/0004-progressive-desktop-shell-evolution.md)。
