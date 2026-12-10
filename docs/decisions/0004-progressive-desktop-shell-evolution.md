# 0004. Metis Desktop 采用 Electron 容器壳与渐进式界面演进路线

- 状态：已接受
- 日期：2026-12-09

## 背景

桌面端有两个关键约束：一是必须尽快达到“可用并能用于自举开发 Metis 自身”的里程碑，避免在漫长的底层渲染重写中停滞；二是需要同时管理本机私有 Server 与多个远程主机，保证跨平台一致渲染、节点间存储严格隔离，且不额外背负跨平台 WebView 差异或独立 Node Sidecar 打包复杂度。

## 决策

1. **选择独立 Electron 作为桌面宿主**：相比系统原生 WebView 方案，Electron 提供跨 Windows / macOS / Linux 一致的 Chromium 引擎、按节点隔离的 `WebContentsView` 与 `persist:metis-node-<nodeId>` 存储分区，并可直接通过 `ELECTRON_RUN_AS_NODE=1` 拉起本机私有 `Metis Server`，免去额外维护独立 Node Sidecar。
2. **两阶段渐进演进**：
   - 阶段一：桌面端作为多主机工作台壳，自动托管本机私有节点并接入 Hub 远程节点，右侧复用成熟 Web 交互面并叠加 `@metis/ui-web-plugins`；
   - 阶段二：在已可日常自举的前提下，按高频交互痛点逐步将外框视觉、节点切换与核心工作区替换为 Metis 自研原生体验页面。

## 影响

大幅缩短从零到“可日常使用”的周期，同时避免了强绑定系统 WebView 的兼容性陷阱。桌面端必须使用独立的 `electron` 依赖并设置隔离的 `$METIS_HOME/electron-data`，不得复用其他已打包 Electron 宿主可执行文件。
