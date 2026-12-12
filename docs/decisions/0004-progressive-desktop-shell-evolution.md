# 0004. Metis Desktop 采用 Electron 容器壳与渐进式界面演进路线

- 状态：已接受
- 日期：2026-12-09

## 背景

桌面端有两个关键约束：一是必须尽快达到“可用并能用于自举开发 Metis 自身”的里程碑，避免在漫长的底层渲染重写中停滞；二是需要同时管理本机私有 Server 与多个远程主机，保证跨平台一致渲染、节点间存储严格隔离，且不额外背负跨平台 WebView 差异或独立 Node Sidecar 打包复杂度。

## 决策

1. **选择独立 Electron 作为桌面宿主**：相比系统原生 WebView 方案，Electron 提供跨 Windows / macOS / Linux 一致的 Chromium 引擎，并可直接通过 `ELECTRON_RUN_AS_NODE=1` 拉起本机私有 `Metis Server`，免去额外维护独立 Node Sidecar；同时允许主进程统一承担节点生命周期管理与按节点隔离的会话状态控制。
2. **两阶段渐进演进**：
   - **阶段一（自举过渡壳）**：桌面端作为多主机工作台壳，借助按节点隔离的 `WebContentsView` 与 `persist:metis-node-<nodeId>` 存储分区自动托管本机私有节点并接入 Hub 远程节点，右侧复用既有 Web 交互面并叠加 `@metis/ui-web-plugins`；
   - **阶段二（已拍板单渲染原生架构）**：在已具备日常自举能力的基础上，全面收敛为由 Electron 托管的**独立单渲染进程原生 UI**（界面与交互规范见 [Metis 界面设计指南](../design/guide.md)），彻底消除外框与内嵌 WebView 的双层嵌套：
     - 底层 DeepSeek Harness（DSH）严格退居无头运行时（headless runtime）与远程 API 提供方，桌面端不再加载其自带 Web 页面，也不默认挂载第三方插件前端 React Bundle；
     - 在 **Electron 主进程（Main）建立按节点隔离的多节点连接池**，集中管理本机私有节点与全部 Hub 远程节点的会话 Cookie、实时事件流及 Ed25519 自动续签（延续 [ADR 0005](./0005-ed25519-two-layer-auth-and-cookie-isolation.md) 边界），再经受控 IPC 向单一原生渲染进程提供统一领域状态；
     - 主进程发往各节点的 API 请求必须严格遵守 DSH 的 `Origin` / `Sec-Fetch-Site` 同源信任防线（由主进程按节点上下文构造可信请求，不让渲染进程直接跨域穿透），且对 DSH 协议与运行契约的适配全部收口在 `packages/dsh-adapter` 内（遵守 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md)）。

## 影响

大幅缩短从零到“可日常使用”的周期，同时避免了强绑定系统 WebView 的兼容性陷阱。桌面端必须使用独立的 `electron` 依赖并设置隔离的 `$METIS_HOME/electron-data`，不得复用其他已打包 Electron 宿主可执行文件。阶段二收敛为单渲染进程 + 主进程多节点连接池后，桌面端可消除多 `WebContentsView` 的内存占用与双层主题割裂，把跨节点凭证、Cookie 隔离与 `Origin` / `Sec-Fetch-Site` 安全边界收敛在可信主进程内，并与 TUI、Mobile 共享同一套无头运行时协议抽象。

## 演进现状

阶段二（Route 3 独立单渲染原生架构）已完成 Wave 1–3 全部落地：旧过渡壳 `apps/desktop/shell/`、主进程多 `WebContentsView` 分支及旧 Web UI 插件包 `packages/ui-web-plugins` 均已移除，Metis Desktop 统一直接启动单窗口原生渲染进程；同时 `@metis/server` 默认以纯 API 无头模式运行并禁用 DSH 自带 Web UI（仅保留 `--legacy-web-ui` / `METIS_LEGACY_WEB_UI=1` 应急回退）。
