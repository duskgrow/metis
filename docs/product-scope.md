# Metis 产品范围与里程碑

Metis 是面向个人用户的跨平台、多主机智能体产品矩阵。用户可以在桌面、终端与手机上统一操作分布在多台个人主机（Windows、Linux、macOS）上的智能体，跨设备接续会话、任务和审批，无需在手机或笔记本上依赖 VPN，也不绑定任何特定公网穿透厂商。

系统组件边界与安全模型见 [系统架构](architecture.md)，多机接入配置见 [多机部署与接入指南](deployment.md)。

## 产品矩阵与职责边界

Metis 在单一仓库中维护以下产品与共享能力，共用同一套协议与 Ed25519 设备身份体系：

- **Metis Base (`packages/agent-base`)**：定义 Metis 跨主机一致的智能体身份、默认行为扩展与通用能力，不依赖具体界面形态。
- **Metis Server (`apps/server`) 与内置 Hub 网关模式 (`apps/hub`)**：面向用户作为统一的无头服务端发行（参见 [ADR 0007](decisions/0007-distribution-and-isolated-bootstrapping.md)）。普通主机模式下运行在每台受管主机上，负责会话持久化、工具执行、Ed25519 设备鉴权与节点心跳；网关（Hub）模式下聚合多台主机，提供自洽 Ed25519 登录门禁、单域名路径代理（`/nodes/<nodeId>/*`）与按节点隔离的会话保护。代码与会话历史始终留在原主机，不迁移或复制。
- **Metis Desktop (`apps/desktop`)**：主力跨平台桌面工作台。启动时自动托管一个本机私有 Metis Server 保证离线独立可用，同时接入 Hub 发现的全部远程主机，支持单窗口多节点无串扰切换。
- **Metis TUI (`apps/tui`)**：面向终端与 SSH 工作流的键盘优先客户端，复用 `@metis/client-core`，支持本地私有启动与远程主机直连。
- **Metis Mobile (`apps/mobile`)**：面向手机高频碎片化场景的轻量客户端，首阶段由 Hub 直接托管标准 PWA（零商店审核、随 Hub 同步更新、无需 VPN），聚焦多机状态总览、权限审批、提问作答与简短任务下发；后续按需提供原生壳。

除上述产品形态外，Metis 规划内建跨项目、跨会话的 **Work 任务能力**（作为主机与各客户端共享的系统级能力，而非独立产品），详见 [Work 任务能力设计](work-system.md)。

## 里程碑与当前状态

交付按“先跑通可用闭环，再按真实痛点逐端打磨”的顺序推进：

### 里程碑 1：主机与多机网关闭环（已完成）

- [x] 实现 `@metis/protocol`：Ed25519 设备密钥、请求签名/验签、时间戳防漂移、一次性 nonce 防重放与 `authorized_devices.json` 白名单存储。
- [x] 实现 `@metis/hub`：自洽 Ed25519 登录门禁（`metis-hub-session` 签名 Cookie + 吊销实时生效）、节点注册与心跳状态判定、`/nodes/:nodeId/*` HTTP 与 WebSocket 代理、尾部斜杠规范化与按节点重写 `Set-Cookie` 路径。
- [x] 实现 `@metis/server` 与 `@metis/agent-server`：基于固定版本底层运行时引导完整主机能力，提供 `/metis/health`、`/metis/auth/exchange` 与 Hub 周期心跳，并提供 `pair` / `revoke` / `devices` / `start` 命令行入口。
- [x] 建立 `@metis/dsh-adapter` 隔离边界与 `verify:contract` 升级门禁，通过真实运行时端到端冒烟验证。

### 里程碑 2：桌面工作台与本地自举（基础可用，体验打磨中）

- [x] 实现 `@metis/desktop`：持久化 Ed25519 设备身份，启动时自动托管本机私有 Metis Server，并通过独立存储分区的节点视图承载本机与远程主机。
- [x] 跑通离线单机模式与 Hub 远程节点自动鉴权换取会话链路，Metis Desktop 已可用于日常自举开发。
- [ ] **桌面壳界面打磨**：按 [界面设计指南](design/guide.md) 收敛为超窄图标节点切换条、统一深浅色语义令牌与紧凑标题栏，消除双层外框割裂感。
- [ ] **多机常驻运维**：补充 Linux `systemd`、macOS `launchd` 与 Windows 后台服务模板，补齐 Hub 内置登录与节点发现引导页。

### 里程碑 3：终端客户端（Metis TUI）

- [ ] 基于 `@metis/client-core` 接入 Metis Hub 与 Metis Server，支持本地私有启动与远程节点切换。
- [ ] 覆盖终端内流式阅读、提示词发送、任务取消、权限审批与问答交互。
- [ ] 补齐快捷键与弱网/重启自动重连体验。

### 里程碑 4：移动端轻量客户端（Metis Mobile）

- [ ] 实现无需 VPN 的移动端 PWA 界面，聚焦节点总览、审批收件箱、提问作答与简短任务下发。
- [ ] 支持移动端设备扫码或密钥导入配对与无感会话恢复。
- [ ] 提供可选原生壳封装与消息提醒能力。

### 里程碑 5：内置 Work 任务能力与独立分发

- [ ] 按 [Work 任务能力设计](work-system.md) 在主机与各客户端内置跨项目宿主持久化任务能力（`@metis/work-core` + Server 插件工具 + 多端收件箱视图）。
- [ ] 支持受管主机主动向 Hub 建立出站 WSS 加密反向隧道，消除跨主机内网明文依赖与入站端口暴露。
- [ ] 按高频痛点将桌面工作台逐步演进为统一体验的 Metis 原生视图，参见 [ADR 0004](decisions/0004-progressive-desktop-shell-evolution.md)。
- [ ] 为四项用户交付物（Desktop、TUI、Server 含 Hub 模式、Mobile PWA）补齐跨平台独立分发包与升级校验流水线，参见 [ADR 0007](decisions/0007-distribution-and-isolated-bootstrapping.md)。
