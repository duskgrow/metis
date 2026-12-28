<p align="center">
  <img src="./assets/brand/social-banner.jpg" alt="Metis — Multi-Host Agent Workbench" width="100%" />
</p>

# Metis

**属于你自己的跨平台、多主机智能体工作台。**

在桌面、终端与手机上统一管理分布在多台个人主机（Windows、Linux、macOS）上的智能体，跨设备接续会话、任务与审批——不依赖 VPN，也不绑定任何特定公网穿透方案。

## 为什么做 Metis

- **多台主机，一个入口**：家里的台式机、Linux 主机、Mac 与云主机各司其职，项目代码与会话历史留在原主机，不迁移也不重复同步，切换设备只是重新接回原主机。
- **出门不用挂 VPN**：通过单一标准 HTTPS/WSS 入口访问全部受管主机，底层采用 Ed25519 设备公钥认证与按节点隔离的会话机制，无论放在 Cloudflare Tunnel、Caddy、FRP 还是局域网后，行为完全一致。
- **离线也能独立干活**：Metis Desktop 启动时自动托管一个本机私有节点，断网或未部署远程网关时照样开箱即用。
- **全场景产品矩阵**：桌面端负责主力开发，终端负责键盘与 SSH 场景，移动端聚焦审批、问答与碎片化下发任务。

## 产品矩阵与交付形态

面向用户提供四个清晰交付物（架构细节见 [系统架构](./docs/architecture.md) 与 [ADR 0007](./docs/decisions/0007-distribution-and-isolated-bootstrapping.md)）：

| 交付物 | 面向场景 | 核心能力与推荐发行形态 |
| --- | --- | --- |
| **Metis Desktop** | 桌面主力工作台 | 托管本机私有节点并一键切换全部远程主机；跨平台独立安装包（Windows / macOS / Linux） |
| **Metis TUI** | 终端与命令行工作流 | 键盘优先的轻量交互终端，支持本地私有与远程直连；npm 包与便携离线归档 |
| **Metis Mobile** | 手机碎片化协同 | 无需 VPN 直连，聚焦状态总览、权限审批、提问作答与简短任务；首阶段由网关直接托管零安装 PWA |
| **Metis Server（含 Hub 模式）** | 受管主机与家庭中控网关 | 无头运行在每台受管主机上承载会话与设备鉴权，同一服务端支持以 Hub 模式聚合多机；便携离线归档与可选轻量容器 |

各端共享统一的智能体能力层，并规划内置跨项目、跨会话的 **Work 任务能力**（宿主持久化存储、对目标项目目录零侵入），在桌面、终端与手机上提供一致的任务推进、交接与交付体验。

> Metis 底层智能体运行时基于固定版本的 DeepSeek Harness 组合扩展，不维护上游分叉，以便持续跟随上游演进。

## 快速开始

环境要求：Node.js（版本见 [.node-version](./.node-version)）与 pnpm。

```bash
pnpm install
pnpm run build
pnpm run dev:desktop
```

其他常用开发入口：

```bash
pnpm run dev:stack      # 在隔离的 .metis-dev 下同时拉起开发态 Hub + Server，用于秒级联调
pnpm run package:host   # 打出单一自包含无头发行包（内置匹配 Node 与 bin/metis 统一入口）
pnpm run package:desktop # 打出便携桌面发行包（内置 Electron 运行时，目标机无需 Node）
pnpm run dev:tui        # 启动终端客户端
```

所有本地配置、设备密钥与运行时数据统一保存在 `METIS_HOME`（默认 `~/.metis`）。设置不同的 `METIS_HOME` 即可并行运行完全隔离的开发与生产实例。

## 文档导航

- [产品范围与里程碑](./docs/product-scope.md) — 完整产品矩阵边界、当前状态与演进路线
- [系统架构](./docs/architecture.md) — 组件边界、网络拓扑、传输加密模型、状态归属与安全边界
- [多机部署与接入指南](./docs/deployment.md) — Cloudflare Tunnel、Caddy、FRP 与局域网/Tailscale 接入配方
- [Work 任务能力设计](./docs/work-system.md) — 内置跨会话任务能力定位、与底层运行时的互补边界及精简方案
- [界面设计指南](./docs/design/guide.md) — Metis 自身界面的设计原则、语义令牌与分级评审流程
- [架构决策记录](./docs/decisions/0001-record-architecture-decisions.md) — 关键技术选型背后的权衡依据
- [开发与贡献指南](./CONTRIBUTING.md) — 本地验证金字塔、分机自举工作流、质量门禁与提交规范

## 许可证

基于 [MIT License](./LICENSE) 开源。
