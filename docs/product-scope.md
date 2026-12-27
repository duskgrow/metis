# Metis 产品范围与里程碑

Metis 是面向个人用户的跨平台、多主机智能体产品矩阵。用户可以在桌面、终端与手机上统一操作分布在多台个人主机（Windows、Linux、macOS）上的智能体，跨设备接续会话、任务和审批，无需在手机或笔记本上依赖 VPN，也不绑定任何特定公网穿透厂商。

系统组件边界与安全模型见 [系统架构](architecture.md)，多机接入配置见 [多机部署与接入指南](deployment.md)。

## 产品矩阵与职责边界

Metis 在单一仓库中维护以下产品与共享能力，共用同一套协议与 Ed25519 设备身份体系：

- **Metis Base (`packages/agent-base`)**：定义 Metis 跨主机一致的智能体身份、默认行为扩展与通用能力，不依赖具体界面形态。
- **Metis Server (`apps/server`) 与内置 Hub 网关模式 (`apps/hub`)**：面向用户作为统一的无头服务端发行（参见 [ADR 0007](decisions/0007-distribution-and-isolated-bootstrapping.md)）。普通主机模式下运行在每台受管主机上，负责会话持久化、工具执行、Ed25519 设备鉴权与节点出站隧道注册；网关（Hub）模式下聚合多台主机，提供自洽 Ed25519 登录门禁、单域名路径代理（`/nodes/<nodeId>/*`）与按节点隔离的会话保护。代码与会话历史始终留在原主机，不迁移或复制。
- **Metis Desktop (`apps/desktop`)**：主力跨平台桌面工作台。启动时自动托管一个本机私有 Metis Server 保证离线独立可用，同时接入 Hub 发现的远程主机与通过 SSH 复用或自举的节点，支持单窗口多节点无串扰切换。
- **Metis TUI (`apps/tui`)**：面向终端与 SSH 工作流的键盘优先客户端，复用 `@metis/client-core`，支持本地私有启动与远程主机直连。
- **Metis Mobile (`apps/mobile`)**：面向手机高频碎片化场景的轻量客户端，首阶段由 Hub 直接托管标准 PWA（零商店审核、随 Hub 同步更新、无需 VPN），聚焦多机状态总览、权限审批、提问作答与简短任务下发；后续按需提供原生壳。

除上述产品形态外，Metis 在 Server 与 Desktop 端已内建跨项目、跨会话的 **Work OS v2 与 Chief v2 控制面能力**（作为主机与各客户端共享的系统级能力，而非独立产品），详见 [Work 系统设计](work-system.md)、[ADR 0015](decisions/0015-metis-chief-v2-work-os-control-plane.md) 与 [ADR 0016](decisions/0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)。

## 里程碑与当前状态

交付按“先跑通可用闭环，再按真实痛点逐端打磨”的顺序推进：

### 里程碑 1：主机与多机网关闭环（已完成）

- [x] 实现 `@metis/protocol`：Ed25519 设备密钥、请求签名/验签、时间戳防漂移、一次性 nonce 防重放与 `authorized_devices.json` 白名单存储。
- [x] 实现 `@metis/hub`：自洽 Ed25519 登录门禁（`metis-hub-session` 签名 Cookie + 吊销实时生效）、节点隧道注册与在线状态判定、`/nodes/:nodeId/*` HTTP 与 WebSocket 隧道代理、尾部斜杠规范化与按节点重写 `Set-Cookie` 路径。
- [x] 实现 `@metis/server` 与 `@metis/agent-server`：基于固定版本底层运行时引导完整主机能力，提供 `/metis/health`、`/metis/auth/exchange` 与 Hub 出站隧道，并提供 `pair` / `revoke` / `devices` / `start` 命令行入口。
- [x] 建立 `@metis/dsh-adapter` 隔离边界与 `verify:contract` 升级门禁，通过真实运行时端到端冒烟验证。

### 里程碑 2：桌面工作台与原生界面（阶段二 Wave 0–3 已完成，余多机常驻运维）

**阶段一自举基线（已完成）**：

- [x] 实现 `@metis/desktop`：持久化 Ed25519 设备身份，启动时自动托管本机私有 Metis Server，并通过独立存储分区的节点视图承载本机与远程主机。
- [x] 跑通离线单机模式与 Hub 远程节点自动鉴权换取会话链路，Metis Desktop 已可用于日常自举开发。

**阶段二原生界面演进路线（Route 3：Wave 0 → Wave 3，单一执行跟踪板）**：

按 [ADR 0004](decisions/0004-progressive-desktop-shell-evolution.md) 与 [界面设计指南](design/guide.md) 分四个 Wave 推进单层原生桌面架构落地：

- **Wave 0：设计与协议探针（已完成）**
    - [x] 完成阶段二原生 UI/UX 设计基线与规范入档（[界面设计指南](design/guide.md)、[ADR 0004](decisions/0004-progressive-desktop-shell-evolution.md)）。
    - [x] 完成单进程多节点协议探针（实测本机直连 + Hub 代理双节点并发 `installConnection`、Node 24 原生 WebSocket Cookie 握手、二进制读取与 22 项 `settings/describe`）。
    - [x] 输出最小前端技术栈与 Wave 1–3 并行拆分方案。
- **Wave 1：底座、多节点连接池与视觉自测闭环（已完成）**
    - [x] `packages/dsh-adapter` 多节点连接池（按节点隔离会话状态、无感 Cookie 续期与 `Origin` / `Sec-Fetch-Site` 信任封装）。
    - [x] `@metis/client-core` 无界面跨端状态层。
    - [x] Electron 主进程类型化 IPC 与双模式切换（`METIS_DESKTOP_UI=native`）。
    - [x] Desktop 单层原生外壳与 `--metis-*` OKLCH 浅色/深色语义令牌。
    - [x] `playwright-core` 复用 Electron Chromium 自动化视觉自测（6 态 × 深浅色 × 常规/窄窗）及 `verify:contract` 禁止跨边界导入扫描。
- **Wave 2：核心 MVP 闭环并切换默认原生界面（已完成）**
    - [x] 完整会话流与悬浮输入区（流式 Markdown / 同步代码高亮、工具时间线、四态发送/停止/排队/插队、锚定弹层、底部遥测条）。
    - [x] 底部单槽位分级审批与 `AskUserQuestion`，以及跨机即时提醒胶囊。
    - [x] 侧栏会话行完整操控（静息两行与单指标、悬停零抖动双按钮与 Peek 预览、右键/`···` 菜单、IME 安全行内重命名、空闲归档 5 秒撤销与运行态归档二次确认、`/` 快捷筛选与同工作区拖拽重排）。
    - [x] 统一设置中心（Hub / Ed25519 / SSH 节点 / 直连书签 / 节点模型与 MCP / Schemastery 自动表单）。
    - [x] 切换原生界面为默认并保留 `METIS_DESKTOP_LEGACY_SHELL=1` 应急回退；完成 **Human Gate #2 真机手感验收**。
- **Wave 3：开发者高阶工作台与旧壳清理（已完成）**
    - [x] 右侧可拖宽及全宽 `Diff` 批注与 `Files` 预览。
    - [x] 底部节点级内嵌终端（`MessagePort` + xterm）。
    - [x] 移除旧 `apps/desktop/shell/` 与 `WebContentsView`。
    - [x] 服务端默认切换为纯 API 无头模式（默认禁用 DSH Web UI 并移除 `packages/ui-web-plugins`，保留 `--legacy-web-ui` 应急回退）。

**配套常驻运维**：

- [ ] **多机常驻运维**：Linux 已提供 `systemd` 用户单元模板与 NixOS 模块；macOS `launchd` 与 Windows 后台服务模板仍待补齐，Hub 内置登录与节点发现引导页仍待补齐。

> **与后续里程碑（M3 / M4 / M5）的衔接**：Wave 3 完成 Metis Desktop 的理想单层原生架构；后续里程碑在其底座上增量叠加、无需返工——**M3（TUI）**复用 `@metis/client-core` 与多节点连接协议，**M4（Mobile PWA）**复用 `@metis/client-core` 及 `--metis-*` 语义令牌与交互原语，**M5（Work OS v2、Chief v2 控制面与分发）**已在 Server/Desktop 落地 Schema v4 `packages/work-core`（含 VCS 无关 1:N `ExecutionLease` 抽象、写入瞬间实态阶段产物盖戳、只读机器自证验收契约与双向拆解护栏）、统一宿主写/事件总线与自驱生命周期反应器（含单一顶层主会话锚定与双向退回主会话闭环）、双产物仓镜像与机器自发依赖引擎、三表面共享原子组件驱动的宏观/微观桌面工作台（`列表 | 看板 | 图谱 | 透镜`、对话内 35px 心流阶段条与 `事项` | `文件与改动` 单一互斥右停靠栏、双栏事项主页）、`(hostId, cwd)` 会话解耦的 Files/Diff 审阅、非模态随手唤起（`Mod+J`）+ 可停靠便签问答（`Mod+Shift+J`）以及宿主可插拔双槽 L1 `FastDecisionPort`，并继续补齐 TUI/Mobile 收件箱、多主机账本聚合与跨平台独立分发；出站 WSS 反向隧道已提前落地。

### 里程碑 3：终端客户端（Metis TUI）

- [ ] 基于 `@metis/client-core` 接入 Metis Hub 与 Metis Server，支持本地私有启动与远程节点切换。
- [ ] 覆盖终端内流式阅读、提示词发送、任务取消、权限审批与问答交互。
- [ ] 补齐快捷键与弱网/重启自动重连体验。

### 里程碑 4：移动端轻量客户端（Metis Mobile）

- [ ] 复用 `@metis/client-core` 与 `--metis-*` 语义令牌/基础原语，实现无需 VPN 的移动端 PWA 界面，聚焦节点总览、审批收件箱、提问作答与简短任务下发。
- [ ] 支持移动端设备扫码或密钥导入配对与无感会话恢复。
- [ ] 提供可选原生壳封装与消息提醒能力。

### 里程碑 5：内置 Work OS、Chief v2 控制面与独立分发

- [x] 落地零依赖微内核 `packages/work-core`（SQLite Schema v4，含正交隔离 `sidecar_threads` / `sidecar_messages`、VCS 无关 1:N `execution_leases`、`review`/`media` 二进制安全 CAS 与写入瞬间实态阶段盖戳、只读机器自证 `acceptanceChecks`、双向拆解与图谱自愈护栏、三大零表用户态 Lens）、3 粒度 `InternalCapabilityBridge` + 统一宿主写/事件总线、`WorkLifecycleReactor` 自驱反应器与机器自发依赖引擎、单一顶层主会话锚定与双向退回主会话闭环、双产物仓自动镜像、无头签名 HTTP `metis work` 统一 CLI，以及 Server `/api/metis/work/*`（32 条路由，含 `/api/metis/work/autopilot`）与 `/api/metis/runtime/fast-{model,slots}`，详见 [Work 系统设计](work-system.md)、[ADR 0012](decisions/0012-metis-work-os-kernel.md)、[ADR 0015](decisions/0015-metis-chief-v2-work-os-control-plane.md) 与 [ADR 0016](decisions/0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)。
- [x] 落地 Desktop Work OS v2 × Chief v2 控制面与 5 角色体系：渐进披露侧栏（单一 `全局总览`、条件 `正在发生` 快捷条、默认 1 层折叠工作区与隔离环境分组）、三表面统一共享原子组件体系（跨主对话内 35px 心流阶段条与 `事项` | `文件与改动` 单一互斥右停靠栏、全局总览右侧抽屉、响应式双栏 L2 事项主页复用阶段轨、扁平决策条、原地阶段产物手风琴、分离的 `子事项` 与只读自证 `验收标准` 及阶段自适应排序）、宏观左栏（`列表` / 6 列`看板` / 带来源标注的原生 SVG `图谱` / `透镜` + 置顶 Autopilot 开关）与视口记忆返回栈、`(hostId, cwd)` 会话解耦的 Files/Diff 审阅、非模态 `Mod+J` 随手唤起（支持截图产物与按能力动态切换隔离模式）+ 视口安全 `SidecarAskPane`（`Mod+Shift+J`），以及宿主可插拔双槽 L1 `FastDecisionPort` 与 Provider 中立快捷模型设置卡。
- [ ] 在 Metis TUI（`apps/tui`）与 Metis Mobile PWA（`apps/mobile`）接入跨会话 Work 收件箱与轻交互控制面。
- [ ] 实现多主机 Work 账本聚合与跨节点增量同步（以及按需插拔的重型 VCS 驱动，如 SVN + `rbt`）。
- [x] 受管主机主动向 Hub 建立出站 WSS 加密反向隧道，以 yamux 承载 HTTP 与 WebSocket 流量，消除跨主机内网明文依赖与节点入站端口暴露；该传输已提前落地并成为 Hub ↔ 节点唯一数据面，参见 [ADR 0009](decisions/0009-outbound-tunnel-as-sole-hub-node-transport.md)。
- [ ] 为四项用户交付物（Desktop、TUI、Server 含 Hub 模式、Mobile PWA）补齐跨平台独立分发包与升级校验流水线，参见 [ADR 0007](decisions/0007-distribution-and-isolated-bootstrapping.md)。
