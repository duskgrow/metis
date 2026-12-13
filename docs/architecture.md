# Metis 系统架构与运行方式

Metis 将分布在多台个人设备上的智能体组织为统一的多主机系统。本文件描述当前的组件边界、网络拓扑、状态归属与安全边界；各关键权衡的历史背景记录在 [架构决策记录](decisions/0001-record-architecture-decisions.md) 中，内置的跨项目任务能力规划见 [Work 任务能力设计](work-system.md)。

## 系统分层与产品形态

Metis 在单一 monorepo 中维护两层结构：共享内核包（`packages/`）与面向不同使用场景的应用产品（`apps/`）。

- **协议与身份层 (`packages/protocol`)**：定义节点元数据、设备白名单（`authorized_devices.json`）以及 Ed25519 签名/验签规则。
- **客户端核心 (`packages/client-core`)**：无界面依赖的跨端连接层，供 Desktop、TUI 与 Mobile 共同复用，负责 Hub 登录、节点列表拉取、健康探测与节点会话换取。
- **主机运行时与适配层 (`packages/dsh-adapter`、`packages/acp-runtime`、`packages/agent-base`、`packages/agent-server`)**：将底层 DeepSeek Harness 运行时封装在唯一适配边界后，以组合方式叠加 Metis 通用智能体行为、节点鉴权交换端点与心跳上报，参见 [ADR 0002](decisions/0002-compose-upstream-runtime-without-forking.md)；同时通过独立的 `packages/acp-runtime` 以平级方式按需托管外部 ACP 智能体引擎，参见 [ADR 0008](decisions/0008-multi-engine-acp-runtime.md)。
- **后端服务 (`apps/server`、`apps/hub`)**：分别承担单机主机执行与多主机聚合路由。
- **用户端产品 (`apps/desktop`、`apps/tui`、`apps/mobile`)**：面向桌面主力开发、命令行操作与移动碎片化审批三种交互形态。

## 多主机拓扑与暴露无感原则

Metis 采用 **Hub-Spoke（星型聚合）拓扑**，且网络核心仅依赖标准 HTTP/1.1 与 WebSocket，不绑定任何外网穿透或反向代理服务商，参见 [ADR 0003](decisions/0003-hub-spoke-single-domain-path-routing.md)。

```mermaid
flowchart TD
    C1[Metis Desktop] --> INGRESS
    C2[Metis TUI] --> INGRESS
    C3[Metis Mobile] --> INGRESS

    INGRESS[可插拔接入层\nCloudflare Tunnel / Caddy / FRP / LAN] --> HUB[Metis Hub\n127.0.0.1:4780]

    HUB -->|/nodes/win-pc/*| N1[Metis Server\nWindows 台式机]
    HUB -->|/nodes/linux-box/*| N2[Metis Server\nLinux 主机]
    HUB -->|/nodes/macbook/*| N3[Metis Server\nmacOS 笔记本]

    C1 -. 离线/本机自举 .-> LOCAL[本机私有 Metis Server\n127.0.0.1:随机端口]
```

项目文件、Git 状态与智能体会话历史始终保存在各自所在的受管主机上。跨设备接续工作的本质是另一台客户端重新接入原主机，而不是把会话迁移或复制到其他机器。

不同外部接入方式（Cloudflare Tunnel、Caddy/Nginx、FRP/Rathole、局域网或 Tailscale）的具体配置见 [多机部署与接入指南](deployment.md)。

## 私有与常驻主机生命周期

同一套主机实现支持两种运行模式：

- **桌面私有主机**：由 Metis Desktop 在启动时自动拉起，绑定本机回环随机端口，并随桌面应用退出而停止。它保证用户在断网、未部署 Hub 或本地开发时仍可开箱即用。
- **常驻主机服务**：由用户在受管主机上通过命令行或系统服务管理器独立运行，生命周期独立于任何客户端；关闭桌面、终端或手机客户端不会中断主机上正在运行的任务。

桌面端对每个节点分配独立的视图与存储分区（`persist:metis-node-<nodeId>`），切换机器时保留各自页面状态，避免不同主机的会话状态串扰。

## 单一状态根（`METIS_HOME`）

`METIS_HOME` 是 Metis 在每台主机上的唯一状态根，默认为 `~/.metis`，参见 [ADR 0006](decisions/0006-single-state-root-metis-home.md)。使用不同的 `METIS_HOME` 可以在同一台机器上并行运行完全隔离的开发实例与生产实例。

```text
~/.metis/
  authorized_devices.json   已配对客户端 Ed25519 公钥白名单（Server / Hub 共用）
  acp-engines.json          按需启用的外部 ACP 智能体引擎配置与自定义命令（未启用时不存在）
  desktop-config.json       Metis Desktop 本机设备密钥对、Hub 地址与直连书签（0600）
  electron-data/            Desktop 独立浏览器分区与本地视图缓存
  host/                     隔离后的底层主机运行时根目录（强制覆盖 DSH_HOME，绝不读写宿主 ~/.dsh）
    profile/                Metis Server 托管的运行时 profile 与用户覆盖 patch
    sessions/               本主机持久化的会话历史
    storages/               持久主机存储与工作区元数据
    cache/                  可随时清理的临时缓存
  agents/                   隔离的 Metis 代理扩展/技能目录（强制覆盖 DSH_AGENTS_HOME）
  work/                     （规划中）跨项目 Work 任务库与托管产物（对项目目录零侵入）
```

**产品状态硬隔离**：Metis 启动底层运行时前会通过 `packages/dsh-adapter` 剥离父环境中可能泄露的 `DSH_*` 运行态变量，并将底层运行时根目录强制绑定到 `$METIS_HOME/host`、代理扩展目录绑定到 `$METIS_HOME/agents`。无论宿主机是否独立安装了官方 DeepSeek Harness，Metis 均不读取、不污染 `~/.dsh` 或 `~/.agents`。

## 三段传输链路与加密威胁模型

在公网与家庭多机混合环境下，必须按链路分段评估 HTTP / HTTPS 传输风险，不把“本机回环 HTTP”和“跨网络明文 HTTP”混为一谈：

```text
[客户端] ══(1. 公网)══▶ [外部接入层] ──(2. 本机回环)──▶ [Metis Hub] ──(3. 跨机/内网)──▶ [受管 Metis Server]
```

| 链路分段 | 传输协议 | 威胁与安全结论 | 防护措施 |
| --- | --- | --- | --- |
| **1. 客户端 ↔ 外部接入层（公网）** | **强制 HTTPS / WSS (TLS)** | 若走明文 HTTP，会话 Cookie、提示词、代码与工具输出会全量泄露 | 公网入口必须由接入层终结 TLS；Hub 在识别到 HTTPS（或 `X-Forwarded-Proto: https`）时为 `metis-hub-session` 自动附带 `Secure` 属性，防止浏览器降级明文发送 |
| **2. 外部接入层 ↔ Metis Hub（同机）** | `http://127.0.0.1:4780` | **无网络窃听风险**：回环流量不经过物理网卡与路由器 | 标准反向代理模式，Hub 默认只监听回环地址 |
| **3. Metis Hub ↔ 异机 Metis Server** | 当前默认内网 HTTP | **存在局域网窃听与篡改风险**：同一 Wi-Fi / 网段内被攻陷的设备可能抓取明文会话与内层 Cookie（Ed25519 私钥不会泄露，nonce 亦不可重放） | **当前推荐**：家里主机间通过 Tailscale / WireGuard（仅用于主机间加密，手机端仍无需 VPN）或 SSH 隧道承载，且强制配置 `METIS_HUB_TOKEN` 防止未授权节点注册。<br>**架构演进**：后续由 `Metis Server` 主动向 `Metis Hub` 发起**出站 WSS（TLS 加密）反向隧道**，让受管主机也仅监听 `127.0.0.1`，彻底消除跨机明文链路 |

## 两层自洽安全边界

为了确保即使挂在普通反向代理或公网入口之后也不依赖外层网关兜底，Metis 使用同一份 Ed25519 公钥白名单保护两层边界，参见 [ADR 0005](decisions/0005-ed25519-two-layer-auth-and-cookie-isolation.md)：

1. **Hub 外层门禁**：
   - Hub 默认仅监听回环地址（`127.0.0.1:4780`）。
   - `GET /api/hub/health` 仅返回最小存活状态，不暴露节点列表与内网地址。
   - 客户端向 `POST /api/hub/auth/login` 提交绑定目标 `Host`、时间戳（±60 秒容差）与一次性 `nonce` 的 Ed25519 签名请求，通过后获得 `HttpOnly; SameSite=Strict` 的 HMAC 签名会话 Cookie（`metis-hub-session`）。
   - 所有 `/api/hub/nodes` 与 `/nodes/:nodeId/*` 流量（含 WebSocket Upgrade）均校验会话 Cookie，并实时检查对应设备是否已在白名单中被吊销。
   - Hub 在将请求转发到上游节点前自动剥离 `metis-hub-session`，并在上游响应返回客户端时将 `Set-Cookie` 的 `Path` 重写为 `/nodes/<nodeId>/`，实现单域名下多台主机 Cookie 完全隔离。
2. **节点内层会话交换**：
   - 底层主机运行时每次进程重启都会重置内存级启动令牌。
   - 客户端向 `POST /metis/auth/exchange`（经 Hub 代理或直连节点）提交 Ed25519 签名，由 `@metis/agent-server` 完成验签与防重放后，在进程内读取实时启动令牌并委托底层运行时签发标准浏览器或 API 会话 Cookie。
   - 节点重启后，Desktop、TUI 与 Mobile 均可自动重新交换会话，无需人工复制令牌。

## 上游运行时升级策略

所有底层运行时依赖版本统一锁定在根目录 [pnpm-workspace.yaml](../pnpm-workspace.yaml) 的 `catalog:` 中，公开契约边界收口在 `packages/dsh-adapter`。升级时按以下固定顺序验证：

1. 更新 `pnpm-workspace.yaml` 中的运行时版本并执行 `pnpm install`；
2. 运行 `pnpm run verify:contract` 验证版本锁定与各 `@metis/*` Bundle 清单；
3. 运行 `pnpm run ci` 与 `pnpm run smoke:server` 验证编译、测试与真实启动链路；
4. 若上游公开接口存在破坏性变化，仅在 `packages/dsh-adapter` 内部做适配，并将实测结论同步记录到 [外部运行时集成调研](research/deepseek-harness.md)。
