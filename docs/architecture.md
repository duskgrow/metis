# Metis 系统架构与运行方式

Metis 将分布在多台个人设备上的智能体组织为统一的多主机系统。本文件描述当前的组件边界、网络拓扑、状态归属与安全边界；各关键权衡的历史背景记录在 [架构决策记录](decisions/0001-record-architecture-decisions.md) 中，内置的跨项目 Work OS、控制面与自驱引擎设计见 [Work 系统设计](work-system.md)、[ADR 0015](decisions/0015-metis-chief-v2-work-os-control-plane.md)、[ADR 0016](decisions/0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)、[ADR 0017](decisions/0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md) 与 [ADR 0019](decisions/0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md)，统一 Agent Skills 治理与严进宽用准入体系见 [ADR 0018](decisions/0018-unified-metis-agent-skills-architecture.md)。

## 系统分层与产品形态

Metis 在单一 monorepo 中维护两层结构：共享内核包（`packages/`）与面向不同使用场景的应用产品（`apps/`）。

- **协议与身份层 (`packages/protocol`)**：定义节点元数据、设备白名单（`authorized_devices.json`）、Ed25519 签名/验签规则，以及统一宿主运行时、斜杠命令与引擎无关事件流契约（含浏览器同构子路径 `@metis/protocol/runtime`，参见 [ADR 0011](decisions/0011-unified-host-runtime-and-event-contract.md)）。
- **客户端核心 (`packages/client-core`)**：无界面依赖的跨端连接与运行时客户端层，供 Desktop、TUI 与 Mobile 共同复用，负责 Hub 登录、节点列表拉取、健康探测、节点会话换取，以及 `createMetisRuntimeClient`、`createSessionEventFeed`、`createWorkEventFeed`、`createSessionCatalogFeed` 与 `reduceMetisSessionEvents` 统一运行时控制与三层游标长轮询事件消费。
- **主机运行时与适配层 (`packages/dsh-adapter`、`packages/acp-runtime`、`packages/agent-base`、`packages/agent-server`)**：将底层 DeepSeek Harness 运行时封装在唯一适配边界后，以组合方式叠加 Metis 通用智能体行为、节点鉴权交换端点与出站隧道客户端，参见 [ADR 0002](decisions/0002-compose-upstream-runtime-without-forking.md)；同时通过独立的 `packages/acp-runtime` 以平级方式按需托管外部 ACP 智能体引擎（参见 [ADR 0008](decisions/0008-multi-engine-acp-runtime.md)），并由 `packages/agent-server` 中的 `MetisHostRuntime` 统一收敛跨引擎生命周期、斜杠命令、审批与事件流网关（参见 [ADR 0011](decisions/0011-unified-host-runtime-and-event-contract.md)）。
- **后端服务 (`apps/server`、`apps/hub`)**：分别承担单机主机执行与多主机聚合路由。
- **用户端产品 (`apps/desktop`、`apps/tui`、`apps/mobile`)**：面向桌面主力开发、命令行操作与移动碎片化审批三种交互形态。

## 多主机拓扑与出站隧道

Metis 采用 **Hub-Spoke（星型聚合）拓扑**，且网络核心仅依赖标准 HTTP/1.1 与 WebSocket，不绑定任何外网穿透或反向代理服务商，参见 [ADR 0003](decisions/0003-hub-spoke-single-domain-path-routing.md)。Hub 与节点之间只使用节点主动建立的出站隧道，参见 [ADR 0009](decisions/0009-outbound-tunnel-as-sole-hub-node-transport.md)。

```mermaid
flowchart TD
    C1[Metis Desktop] --> INGRESS
    C2[Metis TUI] --> INGRESS
    C3[Metis Mobile] --> INGRESS

    INGRESS[可插拔接入层\nCloudflare Tunnel / Caddy / FRP / LAN] --> HUB[Metis Hub\n127.0.0.1:4780]

    N1[Metis Server\nWindows 台式机] -->|持久出站 WSS\n/metis/tunnel| HUB
    N2[Metis Server\nLinux 主机] -->|持久出站 WSS\n/metis/tunnel| HUB
    N3[Metis Server\nmacOS 笔记本] -->|持久出站 WSS\n/metis/tunnel| HUB

    C1 -. 离线/本机自举 .-> LOCAL[本机私有 Metis Server\n127.0.0.1:随机端口]
```

节点在隧道握手时携带注册信息与节点 token，断线后自动重连，新连接会顶替同节点的旧连接。握手成功即在线；隧道通过 WS ping/pong 与 yamux 生命周期联动保活，异常断开后经过短暂重连宽限标记离线，不再有心跳端点、`upstreamUrl` 或 `METIS_UPSTREAM_URL`。

上图节点到 Hub 的箭头表示**连接建立方向**，数据面则双向复用这条连接：Hub 将 `/nodes/<nodeId>/*` 的每个 HTTP 请求或 WebSocket Upgrade 编码为一条 yamux 流，节点再转发到自己的本地 Web 服务。Hub 代理层同时提供 Keep-Alive 连接复用、节点重连宽限保持（Reconnect Hold，短暂闪断期间挂起请求并对幂等 `GET`/`HEAD` 执行单次透明重试）以及文本/JSON 响应按需 gzip 压缩（自动跳过流式 SSE、范围响应及已压缩载荷）。Hub 永不向节点发起回拨连接。

项目文件、Git 状态与智能体会话历史始终保存在各自所在的受管主机上。跨设备接续工作的本质是另一台客户端重新接入原主机，而不是把会话迁移或复制到其他机器。

外部接入方式（Cloudflare Tunnel、Caddy/Nginx、可选 FRP/Rathole、局域网或 Tailscale）的具体配置见 [多机部署与接入指南](deployment.md)。

## 节点分类、生命周期与发现

同一套主机实现支持三种由启动方显式声明的生命周期分类：

| `kind`       | 生命周期与用途                                                         |
| ------------ | ---------------------------------------------------------------------- |
| `persistent` | 由 systemd 用户服务等独立托管的常驻节点，生命周期不依赖客户端          |
| `private`    | Desktop 启动的本机私有节点，绑定回环随机端口并随 Desktop 退出          |
| `ephemeral`  | Desktop 通过 SSH 自举的临时节点，使用独立状态根并跟随 SSH 会话生命周期 |

每类节点都在监听成功后写入自己状态根下的 `<METIS_HOME>/host/server.json`，以实际监听 `host`、端口（`port`）、pid、分类和所属 Desktop 支持发现、存活判定与无头 `metis work` 本机 CLI 在线路由；优雅退出时删除。统一发现不依赖固定端口，具体探测与恢复规则不在本文件重复，见 [ADR 0010](decisions/0010-node-lifecycle-classification-and-discovery.md) 与 [部署指南](deployment.md)。

桌面端对每个节点分配独立的视图与存储分区（`persist:metis-node-<nodeId>`），切换机器时保留各自页面状态，避免不同主机的会话状态串扰。

Desktop 由主进程 `HostConnectionController` 统一编排本机、Hub 与 SSH 节点连接（含 2-strike 离线滞回、系统睡眠唤醒自恢复与 POSIX SSH ControlMaster 探测复用），并为每个节点维护独立的连接与 Cookie 生命周期：Server 或本机 Desktop 重启后，节点连接会自动单飞重新交换会话 Cookie、恢复活动会话 follow（含 `NodeStreamManager.pumpSessionFollow` 对被动流无错 EOF 的自动重连自愈）与终端流；渲染层采用分层水合（Tier 1 优先首屏、Tier 2 后台补齐）、`ElectronBridge` 常驻三层游标长轮询订阅监督（`HostSubscriptionSupervisor` 统一托管所有在线可见节点的 `/api/metis/work/stream` 多节点 Work 流与 `GET /api/metis/sessions?afterCatalogSeq&waitMs` 低频会话目录流，聚焦非归档 ACP 会话前台常驻 `waitMs=20s` 挂起长轮询并叠加 `5s` 子代理唤醒护航窗；窗口 `hidden` 暂停纯空闲长轮询、切回 `visible` `0ms` 补拉，严守 `客户端 20s/25s < 服务端 25s/30s < node-http 35s/40s < Hub 45s` 超时阶梯）、只读本地历史缓存（`$METIS_HOME/cache/sessions/`，`SESSION_HISTORY_CACHE_SCHEMA_VERSION = 2`，仅持久化已提交前缀并按 schema 版本号与水位校验 fail-closed 淘汰旧缓存）与低优先级后台预取，并以作用域错误模型隔离瞬态传输抖动与终态业务错误；代码语法高亮通过窄端口 `CodeSurfacePort`（`apps/desktop/renderer/components/code-surface/code-surface-port.ts`）与 UI 消费方解耦——当前 Electron 渲染层绑定 CodeMirror 6 + Lezer（有界 LRU 缓存与超大文件截断保护），为未来原生 Rust 客户端接入 Tree-sitter 预留替换边界；本机私有 Server 异常退出后按退避自动重启；手动“重连”或“刷新工作台”会强制重建节点连接并同步最新状态。

## 单一状态根（`METIS_HOME`）

`METIS_HOME` 是 Metis 在每台主机上的唯一状态根，默认为 `~/.metis`，参见 [ADR 0006](decisions/0006-single-state-root-metis-home.md)。使用不同的 `METIS_HOME` 可以在同一台机器上并行运行完全隔离的开发实例与生产实例。

```text
~/.metis/
  authorized_devices.json   已配对客户端 Ed25519 公钥白名单（Server / Hub 共用）
  roles/                    用户自定义与覆写内置的声明式角色定义（Markdown + YAML frontmatter，如自定义角色 image-gen.md）
  sessions-meta.json        跨引擎会话被动角色、策略、受全局基线红线约束的持久化 MetisSessionGrant（归档/删除自动清理）与父子委派谱系元数据（roleId / onAsk / cwd / origin（user|subagent|sidecar）/ parentSessionId / subagentMode / delegationDepth / workId / Work OS DSH 策略，0o600，零密钥）
  artifacts/<session-slug>/ 按需懒创建的会话级 metis-file 产物存储与 manifest.json（存放跨引擎委派镜像产物如自定义 image-gen 角色生成的图片及 Metis 托管文件，会话删除时自动清理）
  acp-engines.json          按需启用的外部 ACP 智能体引擎配置与自定义命令（未启用时不存在）
  acp-sessions/             持久化的外部 ACP 智能体引擎会话记录（`<sessionId>.json` 紧凑单行自包含事件归档 + 懒创建的 `index.sqlite` WAL 旁路元数据索引，启动仅读索引冷加载，支持按需水合与后台渐进瘦身）
  acp-cwd/                  共享外部 ACP 引擎进程（如 agy acp）的专属空启动目录，避免宿主机目录泄漏进 workspacePaths
  acp-overlay/              外部 ACP 引擎会话覆盖配置目录（按角色与策略按需叠加）
  runtime/agy-policies/     外部 Agy 引擎运行时策略目录
  desktop-config.json       Metis Desktop 本机设备密钥对、Hub 地址与直连书签（0600）
  electron-data/            Desktop 独立浏览器分区与本地视图缓存
  cache/sessions/           Desktop 会话历史只读本地缓存（仅已提交前缀，受容量上限约束）
  drafts/                   Desktop 按会话持久化的未发送输入草稿（正文、行内节点与 Diff 批注）
    blobs/                  草稿引用的内容寻址去重二进制载荷（图片与附件 Blob）
  hub/                      Metis Hub 持久状态（0600 权限的 session-secret 与节点公钥固定记录）
  host/                     隔离后的底层主机运行时根目录（强制覆盖 DSH_HOME，绝不读写宿主 ~/.dsh）
    server.json             当前 Server 的 presence 运行信息（含监听 host / port / pid / draining 状态，监听成功后写入，优雅退出时删除）
    node-identity.json      本机持久化节点身份（nodeId / name，保证嵌入与持久服务身份统一并避免重复挂载）
    cli-device.json         无头主机本机专属 CLI Ed25519 鉴权凭证（0o600，供 metis work 在线签名调用宿主 HTTP API）
    default-model.json      宿主级全局默认模型配置（按需懒创建，0o600，跨 DSH / ACP 统一生效；仅由设置页或显式默认接口写入，单会话切换绝不透写）
    fast-model.json         双槽 L1 FastDecisionPort 快模型配置（按需懒创建，0o600，严禁明文 API Key，仅存 apiKeyEnvVar 或 credentialRef）
    permissions.json        宿主级全局权限基线红线配置（MetisGlobalPermissionBaseline）
    env-settings.json       宿主 Shell 与 direnv 环境配置（按需懒创建，0o600）
    skills-config.json      宿主技能启停开关与角色定向可见配置（allowedRoles，按需懒创建，0o600）
    skills-lock.json        外部托管技能溯源与内容哈希锁文件（schemaVersion: 1，按需懒创建）
    skills-trust.json       技能全目录与脚本 SHA-256 信任钉死记录（按需懒创建，0o600）
    profile/                Metis Server 托管的运行时 profile 与用户覆盖 patch
    sessions/               本主机持久化的会话历史
    storages/               持久主机存储与工作区元数据
    cache/                  可随时清理的临时缓存
  tmp/                      隔离的私有运行时临时目录（强制覆盖 TMPDIR / TEMP / TMP）
    terminal/               按需生成的受管终端任务完整输出日志（会话关闭或服务释放时自动清理）
    skill-stage/            外部技能两阶段安装与更新预览临时沙箱（TTL 自动清理）
  agents/                   隔离的 Metis 代理扩展/技能目录（强制覆盖 DSH_AGENTS_HOME）
    skills/                 用户托管的 agentskills 技能包目录（不扫描宿主机 ~/.agents/skills 或 ~/.claude/skills）
  work/                     内置 Work OS 状态根（对项目目录零侵入，见 ADR 0012 / ADR 0015 / ADR 0016）
    ledger.sqlite           SQLite Schema v4 账本（Work / Run / ExecutionLease / 多模态 Artifact / Event + sidecar_threads / sidecar_messages + FTS5）
    runtime-state.json      Autopilot 全局暂停/恢复偏好持久化文件（0o600，按需懒创建；优雅排空停机不覆写用户偏好）
    artifacts/              不可变二进制安全内容寻址制品仓（CAS）
    sidecar/                engine_reuse 瞬态只读便签推理专属隔离目录（0o700，跳过仓库规则与 .envrc，零工具硬沙箱）
    scratch/                零工作区正式 Work Run 执行隔离目录
```

**产品状态硬隔离**：Metis 启动底层运行时前会通过 `packages/dsh-adapter` 剥离父环境中可能泄露的 `DSH_*` 运行态变量，并将底层运行时根目录强制绑定到 `$METIS_HOME/host`、代理扩展目录绑定到 `$METIS_HOME/agents`。无论宿主机是否独立安装了官方 DeepSeek Harness，Metis 均不读取、不污染 `~/.dsh` 或 `~/.agents`。

## 智能体 Shell 适配与宿主能力服务

`packages/dsh-adapter` 与 `packages/agent-server` 共同提供跨平台 Shell 适配、项目环境解析、受管终端与工作区搜索等宿主能力服务：

- **跨平台 Shell 适配与用户配置**：统一支持 `zsh`、`bash`、`fish`、`sh`、`pwsh` 与 `cmd`（按 `posix` / `fish` / `pwsh` / `cmd` 方言生成调用参数），支持通过 `GET/PUT /api/metis/runtime/env-settings` 覆写宿主默认 Shell 与 `direnv` 策略（懒持久化于 `$METIS_HOME/host/env-settings.json`）。POSIX 主机上，`packages/dsh-adapter` 不再使用上游固定的 `bash -c` 执行器：按用户 shell 暴露对应方言工具并隐藏上游原始 `bash` 工具，以交互模式（如 `<shell> -i -c <command>`）原生执行并经 `ctx.sandbox.confine` 保持沙箱边界；针对 zsh 生成指向用户启动文件的临时 `ZDOTDIR` 并追加为 `workspace-write` 可写根，避免只读 `$HOME` 触发 `compinit` 报错。
- **两级动态 `direnv` 环境解析（`ProjectEnvResolver`）**：`packages/agent-server/src/project-env-resolver.ts` 按工作区目录动态解析项目环境变量——L1 解码 `DIRENV_WATCHES` 并对监听文件执行 `stat` 新鲜度校验，缓存未命中或文件变更时触发 L2 增量 `direnv export json`；`DIRENV_DIFF` 严格仅驻留服务端内存（绝不落盘、不写入日志、不透传给子进程，也不经状态 API 暴露）；项目 `.envrc` 环境严格隔离在具体项目命令与能力调用上下文中，绝不注入外部 ACP 智能体宿主进程。
- **统一受管终端（`MetisTerminalService`）与条件搜索（`MetisSearchService`）**：
  - `MetisTerminalService`（`packages/agent-server/src/metis-terminal-service.ts`）通过平台无关的 `ProcessTreeIsolator`（`packages/agent-server/src/process-tree-isolator.ts`）管理命令进程树生命周期：在支持用户态 cgroup v2 `memory` 与 `pids` 委派的 Linux 主机上，默认以 `systemd-run --user --scope` 将每个任务隔离至 `metis-terminal.slice/metis-term-<taskId>.scope`（依据 `user@<uid>.service` 祖先有效物理内存动态施加 `MemoryMax`/`MemoryHigh`、默认 `MemorySwapMax=0`、`TasksMax` 与 `OOMPolicy=kill`，主动终止优先直写 `cgroup.kill` 原子清杀含脱离 PGID 的孙进程，命中局部 OOM 时自动注入诊断横幅并上报 `oomKilled: true` / `memoryMaxBytes`；资源上限仅由宿主环境变量与 `$METIS_HOME/host/env-settings.json` 管辖，`config_propose` 机械拒绝模型修改）；无委派环境（macOS、Windows 或精简容器）静默回退至 POSIX 进程组（`detached: true` + `-pid` `SIGTERM → SIGKILL` 升级）与 Windows `taskkill /PID /T /F`。同时提供 256 KiB UTF-8 安全环形缓冲、50ms 节流实时输出流回调，以及 ≤ 9 KiB 序列化内联 JSON 返回上限配合 `$METIS_HOME/tmp/terminal/` 完整输出日志溢写与分页读取（会话关闭或服务释放时自动清理）。
  - `MetisSearchService`（`packages/agent-server/src/metis-search-service.ts`）提供基于 `rg` 与纯 Node.js 回退的工作区文件/内容搜索，并强制叠加与宿主全局权限基线一致的敏感路径排除（`.git`、`node_modules`、`.ssh`、`.gnupg`、`.env*`（保留模板文件）、私钥证书与云/包管理器凭证等）；按角色与平台条件挂载——具备 `terminal.exec` 能力的 POSIX 角色省略挂载以节约工具 schema 预算，只读角色与 Windows 主机按需挂载。
- **跨引擎智能体委派（`MetisDelegationService`）**：`packages/agent-server/src/metis-delegation-service.ts` 提供宿主侧跨引擎委派能力（`agent_spawn`、`agent_send`、`agent_status`、`agent_cancel`），默认异步优先（`wait: false`），主会话与委派子代理共享按引擎隔离的统一自适应并发治理器（常态直通、挂起自动让槽、上游 `429` AIMD 自适应退避），同步等待（`wait: true` / `wait_ms`）期间通过引用计数 `parkSessionTurn` 自动释放执行槽位、避免嵌套死锁；`agent_spawn` 支持可选 `work_id` 参数并在调用方已绑定事项时自动继承父级 `workId`，经窄回调与 Work OS `runs` / `subscriptions` 生命周期自动联动（派发建 `Run`、绑定会话并同步 `completed` / `failed` / `cancelled` 终态）；服务端统一强制执行角色 `delegation.allow`、`maxDepth`、`maxChildren`、祖先环路检测、工作区受限 `cwd`/`output_path`、`one-shot` 与 `continuable` 语义及严格父会话归属校验；跨引擎父子委派谱系（`origin`、`parentSessionId`、`subagentMode`、`delegationDepth`、`workId` 等）持久化于 `$METIS_HOME/sessions-meta.json`，同时 `listChildrenForParent({ includeCompleted: false })` 跨重启严格过滤非活跃历史子会话并支持启动对账重水合真正在途子任务。
- **统一会话产物与委派镜像（`MetisFileArtifactStore`）**：`packages/agent-server/src/metis-file-artifact-store.ts` 实现 `HostSessionArtifactProvider`（`source: 'metis-file'`），以懒创建方式将产物及 `manifest.json` 原子写入（`0600`）`$METIS_HOME/artifacts/<session-slug>/`（强制 canonical `realpath` 围栏，会话删除时自动清理），并在宿主层与引擎原生来源（如 `agy-brain`）统一合并，跨 DSH 与 ACP 一致提供列表、只读拉取与 `artifact_update` 通知；委派子会话产出的产物（如用户自定义角色 `$METIS_HOME/roles/image-gen.md` 生成的图片）自动镜像回父会话并记录 `originChildSessionId` / `originRoleId` 溯源，支持可选的工作区受限 `output_path` 拷贝（强制 canonical 工作区围栏与敏感/VCS 路径排除），Desktop 内置图片产物内联预览。
- **受控 `metis.config` 自配置服务（`MetisConfigService`）**：`packages/agent-server/src/metis-config-service.ts` 提供 `config_read` 与 `config_propose` 工具，仅在默认任务编排角色 `orchestrator`（兼容旧别名 `default`）等显式授权角色开放（排除在子代理角色之外）；`config_read` 默认 `allow` 且严格脱敏（绝不返回环境变量值或 `DIRENV_DIFF`，支持 `target: 'skill' | 'skills'` 读取技能摘要、详情与审计报告），所有写入提议（`write_role`、`write_permissions`、`write_env`、`write_skill`）强制受宿主全局权限基线 `ask_strict` 红线兜底（且拒绝降级该红线的基线修改，亦禁止经 `config_propose` 绕过准入界面直接为外部未审技能签发 `trusted`），在弹出审批前完成严格 schema 预校验（支持内置角色增量覆写补丁 `patch` 与托管技能 `upsert`/`delete`/`set_enabled`）并生成统一 Diff 预览（`diffPreview`），最终通过一次性精确参数审批票据落盘生效。
- **统一 Agent Skills 注册、后端剥离、严进宽用准入与外部包管理（[ADR 0018](decisions/0018-unified-metis-agent-skills-architecture.md)）**：
  - **双模式协议内核、宿主权威注册表与内置 `metis-config`**：`@metis/protocol/skills`（`packages/protocol/src/skills.ts`）零依赖实现 `agentskills/agentskills` `strict` / `tolerant` 双模式解析（保留第三方磁盘字节不变并容错归一化 Claude Code、Codex、OpenClaw 与 DSH 扩展，`allowed-tools` 仅作只读元数据绝不自动提权）；`MetisSkillRegistry`（`packages/agent-server/src/skills.ts`）按 `workspace (<projectRoot>/.agents/skills) > user ($METIS_HOME/agents/skills) > builtin` 三层优先级确定性合并（`origin === 'sidecar'` 严格零技能，强制 canonical `realpath` 围栏与全目录 SHA-256 摘要），并随宿主内置只读 `metis-config` 自配置技能（`packages/agent-server/src/builtin-skills.ts`，默认 `trusted`、`allowedRoles: ['orchestrator']`）。
  - **DSH 与 ACP 原生技能彻底剥离**：DSH 侧经 `@metis/dsh-adapter/null-skills`（`NullSkillRegistry`）覆写 `id: skill`（零 `chokidar` 监听、零磁盘扫描）、禁用 `skill-office` / `ui-skill` 并强制 `restrict({ deny: ['skill', ...] })`；ACP 侧经 `AcpVendorPlugin.knownBuiltinCommands` 剥离引擎技能斜杠命令，`AgyRoleCompiler`、`AgyHookShim` 与 `MetisSessionPolicyRegistry` 拒绝裸 `SKILL_TOOL_NAMES` / `skill_search` 并围栏宿主机 `~/.agents/skills/**`、`~/.claude/skills/**` 与 `~/.dsh/skills/**` 非受管读取。
  - **L0+L1 抗注入准入审计、`allowedRoles` 定向可见与能力票据化 `skill_run`**：`MetisSkillLlmAuditor`（`packages/agent-server/src/skill-auditor.ts`）将 L0 确定性静态/隐写扫描（Unicode Tag、零宽/BiDi 控制符、伪造系统边界与高危命令模式）与复用 `FastDecisionService` 的 L1 零工具瞬态 `sidecar` 模型审查官组合（128-bit 随机 `boundaryNonce` + `L0001 | ` 行号 Spotlighting + 64-bit `canaryNonce` fail-closed + `finalRisk = max(L0, L1, coverage)` 单调风险地板），人类确认后按全目录与逐脚本 SHA-256 钉死于 `$METIS_HOME/host/skills-trust.json` 并在 `$METIS_HOME/host/skills-config.json` 配置 `allowedRoles`；`skill-runner.ts` 在命中 `allowedRoles` 且实时 SHA-256 验签通过时，经 `MetisTerminalService` 以 **`shell: false`** 零注入直跑 `skill_run`（免弹审批且不要求只读角色持有通用 `terminal.exec`，发生哈希漂移自动降级 `drifted`）。
  - **零依赖外部多源包管理**：`MetisSkillPackageManager`（`packages/agent-server/src/skill-package-manager.ts`）与纯 TS 安全解包器 `skill-archive.ts` 统一支持 GitHub/Git（含 `.claude-plugin` 仓并显式屏蔽第三方 `hooks/`）、npm 直拉 `.tgz` + `sha512` SRI（零 `postinstall` 执行）、`.well-known/agent-skills/index.json` / URL / 归档（拦截 Zip-Slip/软链/体积炸弹）及本机/`node_modules` 显式发现导入，持久化 `$METIS_HOME/host/skills-lock.json`（及可选工作区 `skills-lock.json` `v2`）并强制两阶段安装与 `check → diff → apply` 安全更新流。
- **双轨能力绑定、单一 Work Schema 源与可扩展 3 粒度写总线**：内置 DSH 通过 Cordis 服务注入（`metisEnvResolver` 注入 `MetisUserShellExecutor`）以及 `@metis/agent-base` 在进程内原生注册 `agent_*`、`config_*`、`work_*` 与 `skill_load` / `skill_run`（动态调用宿主单例 `MetisWorkService.getToolDefinitionsForSession` 消费与 `packages/work-core/src/mcp/tools.ts` 逐字节同构的扁平 4 动词定义，将 `work_signal` 从写审批组独立为 `METIS_WORK_SIGNAL_TOOLS`，隐藏上游仅限 DSH 的子代理工具与原生 `skill` 工具，对 `origin === 'sidecar'` 强制零工具）；外部 ACP 引擎通过零第三方依赖的薄 stdio MCP Shim（`metis-terminal`、`metis-search`、`metis-agents`、`metis-config`、`metis-work`、`metis-skills`）对接 `InternalCapabilityBridge`，其中 `metis-skills` 按角色可见含脚本技能动态暴露 `skill_load`（`<= 550 B`）或 `skill_load` + 能力票据化 `skill_run`（`MAX_SKILLS_TOOLS_SCHEMA_BYTES = 1,050 B`），同时彻底闭合所有 `@metis/work-core/mcp-stdio` 子进程直写 SQLite 旁路；`@metis/work-core` 以开放能力策略 **`WorkToolPolicySpec`** 按任意内置或用户自定义角色的 `capabilities` / `permissions.sandbox` / `dispatch.archetype`（无损回落历史 `runtime.workRole`）动态裁剪工具与操作枚举（实现可见即授权，无 `work.mutate` 严格 fail-closed，完整 4 动词严格守在 `<= 2,560 B` 硬上限与 `agy` 12 KiB 总预算以内）；内部端点 `/api/metis/internal/capabilities/*`（含 `/api/metis/internal/capabilities/work/call`，按 **`work.read`、`work.signal`、`work.mutate`** 三粒度独立裁决，以及按 **`skills.read`、`skills.exec`** 独立裁决的技能端点）运行在独立随机回环监听端口（`127.0.0.1:0`）上，与经隧道暴露的 `webServer` 物理隔离，并叠加仅驻留内存的按会话短期 Bearer Capability Token、fail-closed 服务端策略评估与一次性精确参数审批票据校验双重守卫。
- **宿主命令与外部引擎 PATH 对齐**：`packages/agent-server/src/host-runtime-env.ts` 统一解析并缓存 POSIX 用户登录交互 shell 的 `PATH` 以及 `~` 路径展开，复用于工作区 Git 状态/Diff/Worktree 命令、外部 ACP 引擎探测与子进程拉起，并在 `apps/server` 启动期补齐进程 `PATH`（NixOS `systemd --user` 模块同步声明 `pkgs.git` 与 `pkgs.systemd`），避免最小化守护进程或非登录 SSH 环境下找不到 `git`、`systemd-run` 或 `agy` 等命令。
- **统一多引擎会话抽象**：宿主侧通过 `packages/agent-server/src/engine-contract.ts` 与 `host-runtime.ts`（`HostEngineRuntime` SPI、`MetisHostRuntime`）以及 `packages/acp-runtime` 的 `AcpVendorPlugin` 解耦引擎协议与厂商扩展；客户端通过 `apps/desktop/renderer/bridge/session-runtime.ts`、`runtime-events.ts` 与 `session-tree.ts`（引擎无关的子代理树谱系、子树忙态与级联归档/恢复/删除规则）统一内置运行时、ACP 引擎及后续原生 RPC 引擎（如 `codex`、`opencode`、`pi`）的会话生命周期。
- **统一宿主运行时、跨引擎命令与事件流**：三层统一契约的设计权衡与扩展规范见 [ADR 0011](decisions/0011-unified-host-runtime-and-event-contract.md)。`packages/protocol`（`@metis/protocol/runtime`）定义 39 条 `METIS_RUNTIME_ROUTES`（含宿主双阶排空控制 `GET/POST /api/metis/runtime/drain`、角色管理 `GET/PUT/DELETE /api/metis/runtime/roles`、统一技能管理与外部包管理 6 条路由 `GET/PUT/DELETE /api/metis/runtime/skills`、`POST /api/metis/runtime/skills/install`、`POST /api/metis/runtime/skills/check-updates`、`POST /api/metis/runtime/skills/update`、`POST /api/metis/runtime/skills/discover-local`、`POST /api/metis/runtime/skills/audit`、宿主全局权限基线 `GET/PUT /api/metis/runtime/permissions`、宿主 Shell 与 `direnv` 环境配置 `GET/PUT /api/metis/runtime/env-settings`、宿主全局默认模型 `GET/PUT /api/metis/runtime/default-model`、双槽 L1 快捷模型配置与槽位建议 `GET/PUT /api/metis/runtime/fast-model` 与 `POST /api/metis/runtime/fast-slots`、会话队列管理 `POST /api/metis/sessions/queue`（支持 `remove`/`steer`/`edit`/`resume_queue`）、会话临时授权 `GET/POST/DELETE /api/metis/sessions/grants`、会话分叉 `POST /api/metis/sessions/fork`、会话回退 `POST /api/metis/sessions/rewind`、审批响应 `POST /api/metis/sessions/permission`、统一问答/信息采集回复 `POST /api/metis/sessions/question`、会话附件读取 `GET /api/metis/sessions/attachment`、统一会话产物列表与只读读取 `GET /api/metis/sessions/artifacts`、Provider 中立配额路由 `GET/POST /api/metis/runtime/quotas`、脱敏宿主 MCP 目录与引擎默认绑定路由 `GET/POST /api/metis/runtime/mcp` 以及 4 条统一引擎认证与受控登录终端路由 `GET /api/metis/runtime/auth/status`、`POST /api/metis/runtime/auth/login`、`POST /api/metis/runtime/auth/logout`、`GET/POST/DELETE /api/metis/runtime/auth/terminal`）、声明式角色与四态细粒度权限契约（`MetisRoleSpec`、`MetisGlobalPermissionBaseline`、`MetisSessionGrant` 与 `allow`/`ask`/`ask_strict`/`deny` 求值引擎）、宿主环境配置契约（`MetisEnvSettings`、`MetisEnvSettingsResponse`）、双槽快模型契约（`@metis/protocol/fast-model`）、细粒度能力/认证/MCP 目录与会话产物契约（`HostEngineCapabilities`、`HostEngineAuthStatus`、`HostAuthTerminalSnapshot`、`HostMcpCatalogResponse`、`HostMcpServerSummary`、`MetisSessionArtifact`、`MetisSessionArtifactContent`）、有序多模态与结构化输入契约（`MetisPromptContentPart[]`，按出现顺序承载 `text` / `image` / `file` / `resource_link` / `file_ref` / `pasted_text` / `quote` 并贯穿 `POST /api/metis/sessions/prompt`、`MetisUserMessageEvent` 与 DSH/ACP 载荷映射，确保“所见即所发”）、覆盖子代理/分叉谱系（`forkedFromSessionId` / `forkedAtSeq` / `forkedAtCursorId` / `latestCursorId`）、角色与会话授权（`roleId` / `roleName` / `sessionGrants`）、附加参考目录（`additionalDirectories`）、脱敏已挂载 MCP 服务名（`mcpServerNames`）、产物索引（`artifacts` / `artifactCount`）与计划/配置项/问答/遥测的丰富化 `HostSessionSummary` 以及 21 类引擎无关事件信封 `MetisSessionEvent`（含扩展 `usage`、携带 `toolKind`/`locations`/`diff`/`command`/`mcpServer`/`mcpTool`/子代理关联 ID 以及受协议边界校验的结构化视图载荷 `viewPayload`（`MetisToolViewPayload`）、尾部输出缓冲 `outputTail` 与流式标记 `streaming` 的结构化 `tool_call`、携带 `commandCategory`（`mutation` | `query`）与 `commandArgs` 的 `command_receipt`、三级结构化 `system_notice`、`compaction_update`、`quota_update`、`plan_update`、`question_request`、`question_resolved`、`subagent`、检查点游标 `cursor_update` 与产物更新 `artifact_update`，并在 `HostSessionEventsResponse` 附带 `plan`、`configOptions`、`pendingQuestions`、`artifacts` / `artifactCount`、`turnTelemetry`、`capabilities`、`quota`、`authStatus` 与子代理侧车元数据）；`packages/client-core` 提供 `createMetisRuntimeClient`（含角色、全局权限基线、宿主环境配置 `getEnvSettings` / `saveEnvSettings`、宿主全局默认模型 `getDefaultModelConfig` / `saveDefaultModelConfig`、L1 快捷模型 `getFastModelConfig` / `saveFastModelConfig` / `suggestFastSlots`、会话临时授权与 `listSessionArtifacts` / `readSessionArtifact`）、`createMetisWorkClient`、`createSessionEventFeed`、`reduceMetisSessionEvents`、`work-dag-layout`、`workbench-selectors`、`@metis/client-core/quota-selectors`、`@metis/client-core/config-options` 与 `@metis/client-core/mcp-budget`；服务端由 `MetisHostRuntime` 平级托管 `DshEngineRuntime` 与 `AcpEngineRuntime`（配合 `packages/acp-runtime` 的 `AcpTerminalManager` 声明并承接 ACP 客户端 `terminal/*` RPC，以 `shell: false`、并发上限、256 KiB UTF-8 安全尾部环形缓冲、50ms 节流回调与退出/释放清理将实时终端输出桥接至对应 `tool_call`；配合 `session-artifacts.ts` `agy-brain` 服务端只读适配器按会话串行刷新并在修订变化时发出 `artifact_update`，强制 `Cache-Control: no-store`、路径穿越/体积上限校验与错误脱敏且绝不泄露 `driverSessionId` 或宿主绝对路径；配合 `HostMcpCatalogProvider` 严格在宿主内存解析 MCP 密钥、持久化引擎默认 `defaultMcpServerNames` 与会话 `additionalDirectories` / `mcpServerNames` 以保障空闲回收与重启拉起保真且不落盘任何密钥；配合 `AuthTerminalManager` 以 `shell: false`、64 KiB UTF-8 缓冲上限与 `Cache-Control: no-store` 托管外部引擎交互登录终端，兼保留旧 `/api/metis/acp/*` 供旧节点回退；`MetisAcpService` 对 `$METIS_HOME/acp-sessions/` 实施冷热分离与内存治理——启动期仅读取 `index.sqlite`（WAL 模式 + 只读 `user_version` 预检 + 损坏自愈）与目录对账构建全量冷会话元数据，访问或续聊时以引用计数钉住并单飞按需水合完整事件流，经空闲回收、服务重启、冷态切模型或 `session/resume` 失败回退 `session/new` 时由 `ensureSessionLive` 严格按「权限基线 → `desiredModel` → `thoughtLevel`」顺序强粘性还原并配合运行中非 Metis 发起 `config_option_update` 漂移的有界单次自动重申与系统提示护栏（同时保持 `agy models` 探测出的逐模型思考档位不被运行态快照覆盖），空闲热会话按默认 `128 MiB` 内存预算 / `24` 活跃空闲会话 / `30 分钟` TTL 双水位 LRU+TTL 回收（活跃运行、待审批、脏写与活跃终端流强制钉住），落盘统一执行 `tool_call` 三合一无损去重、`256 KiB` UTF-8/代理对安全首尾截断与紧凑单行 JSON（后台空闲单并发渐进瘦身存量历史文件），并通过已鉴权的 `GET /api/metis/acp/diagnostics` 暴露冷热驻留与内存诊断指标），并通过共享 `SessionEventBus` 为 `GET /api/metis/sessions/events` 提供最长 25 秒长轮询、`includeMeta=0` / `metaVersion` 元数据裁剪（指纹纳入产物 `id@revision` 集合）与断连即释放能力，同时以严格物理隔离的 `150 ms` 微批低频目录游标 `catalogSeq` 支撑 `GET /api/metis/sessions?afterCatalogSeq=<n>&waitMs=<ms>`（高频 Token delta 零触发、`seqBefore` 枚举前水位防竞态、进程重启序号回退立即重锚，复用既有会话枚举端点与 DSH 冷会话只读保护）。Desktop 已将全部会话控制面（含 `runtime:sessionFork` / `runtime:sessionRewind` / `runtime:sessionArtifactsList` / `runtime:sessionArtifactRead` / `runtime:mcpCatalog` / `runtime:setEngineMcpDefaults`、`runtime:getDefaultModel` / `runtime:saveDefaultModel`、`runtime:getFastModel` / `runtime:saveFastModel` / `runtime:suggestFastSlots` 与持久化草稿 `drafts:*` IPC）与外部引擎事件消费收敛至 `/api/metis/*` 并退役 12 条旧 `acp.*` 会话/配额 IPC 与全部旧 `chief:*` IPC 通道（按 [ADR 0008](decisions/0008-multi-engine-acp-runtime.md) 仅保留 4 条外部引擎安装管理通道，保留内置 DSH 的实时 WebSocket `session/follow` 推送、经 `node-rpc-streams.ts` 透传的 `tool-call-delta` 渐进参数流与按 `job/registered` / `job/settled` 生命周期受控订阅且受单会话并发上限与断连清理约束的 `job.follow` 实时终端流，以及审批 waterfall 以维持零退化实时流体验，并在连接旧远程节点遇 HTTP 404 时自动回退或平滑降级）。平台层掌控 `/plan`、`/permission`、`/compact`、`/status`、`/model`、`/artifact`（别名 `/文档`、`/产物`）并遮蔽底层同名命令，由 `MetisSkillRegistry` 跨引擎统一提供当前角色可见的 `/<skill>` 技能命令，其余已剥离技能的引擎原生命令动态发现透传，未匹配命令直接报错且不误发模型；所有只读查询与事件拉取严格保护 DSH 冷会话不被唤醒。
- **Work OS 自驱引擎、VCS 无关租约与单飞合流、重启自愈、多模态产物桥、`FastDecisionPort` 与无头 CLI 鉴权（[ADR 0015](decisions/0015-metis-chief-v2-work-os-control-plane.md)、[ADR 0016](decisions/0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)、[ADR 0017](decisions/0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md)）**：旧版 Chief v1 单例常驻中枢已全面退役；宿主进程内 `MetisWorkService` 持有唯一权威 `WorkKernel`（Schema v4，空 `METIS_HOME` 保持懒打开零副作用；若 `$METIS_HOME/work/ledger.sqlite` 已存在，宿主就绪后主动清扫本实例切片下的崩溃残留 `metis-term-*.scope` 并触发 R0–R3 启动期分级自愈），配合 `HostLifecycleCoordinator`（`packages/agent-server/src/host-lifecycle-coordinator.ts`）承接 `SIGTERM`/`SIGINT` 与 `GET/POST /api/metis/runtime/drain` 双阶优雅排空（冻结新派单并返 `503 SERVER_DRAINING`、放行短回合与在途 Git 合流、超期清洁挂起 `host_draining_parked` 并全量 `await dispose`）、`fast_capture` 乐观速记、CAS 非破坏异步分拣、单事务原子 `/api/metis/work/dispatch`（经 `WorkLeaseCoordinator` 签发/复用 VCS 无关 `ExecutionLease`、转发有界图片附件与失败自动回滚）、持久化于 `$METIS_HOME/work/runtime-state.json` 的 `GET / POST /api/metis/work/autopilot` 调度总闸与 Sidecar Ask（有界图片附件持久化于用户消息 `meta.attachments` 并送入 L1-Ask 视觉内容 / `engine_reuse` 初始提示，`202 Accepted` + `AbortController` 取消 + 原子 `/promote` 转为事项）：
  - **VCS 无关 `WorkLeaseCoordinator`、`T=0` 合规门禁与 `WorkArtifactBridge`**：`packages/agent-server/src/work-leases.ts` 将逻辑工作区挂载（`works.workspace_mount_id`）与 1:N 物理执行租约（`execution_leases`）解耦（适配 `null` / `folder` / `git`，只读运行绝不派发冗余 Worktree，终结回收仅清理干净托管目录并保留脏改动）；`packages/agent-server/src/artifact-compliance.ts` 在 `work_signal(report_artifact)` 落盘前执行 `T=0` 交付即编译门禁（复用 `catalog:` `pele` 在 Node 侧真实编译 Mermaid SVG 并拦截 HTML `<br>`、检验 Markdown 围栏/GFM 表格/协议标签泄漏及严格 `l2` 信封与 Conventional Commit 标题，违规零持久化并返回精确纠错清单；支持独立非 Work 会话直写 `$METIS_HOME/artifacts/<session-slug>/` 与绑定会话 CAS + 会话双写，同时提供显式 `promote_artifact` 沉淀至工作区 `docs/` 并封禁 `.metis/**`）；`packages/agent-server/src/work-artifact-bridge.ts` 监听 `MetisFileArtifactStore.onArtifactSaved` 并按 `(workId, sourceRef, contentHash)` 去重镜像至二进制安全 Work CAS（对 `metis://work/` 同哈希自动去重，`image/svg+xml` 强制 UTF-8，`review` 仅限独立 `reviewer`），同时在执行完成时自动收割 Git Diff 与真实结构化工具/信号验证证据，并对 `delivery_brief` 自报验证命令执行反伪造 `toolProofs` 交叉核验（未观测真实通过回执即标记 `unverifiedClaim` 与痛觉告警）；
  - **`WorkLifecycleReactor`、`WorkIntegrationQueue` 与 `work-auto-deps` 自驱闭环**：`packages/agent-server/src/work-reactor.ts` 被动订阅宿主 `SessionEventBus` 并按 `sinceSeq` 翻页拉取完整会话事件（修复 >25 事件截断并补齐 ACP 大写 `Path` 提取），实现 6 类停机分流（含 `observe` 讨论轮次防误推与只读调研 `explorer` `stage_ready(review)` 交付）、隔离分支审前检查点提交、`in_place` 租约级不可变初始基线 `initialBaselineSnapshot` / 跨返工累积 `touchedPaths` / 审前 `runEndDirtyFingerprints` 指纹锁与 Tier 1 有界 1 轮归因清脏（`in_place_attribution`，审后未改代码指纹直接复用原 `approved` 审查）、错误熔断、弃用强停与租约回收、L0 零 Token 审前确定性硬门禁（`runDeterministicReviewPreGate`）、`sizingTier === 'atomic'` 轻量快速通道、快照去重的盲审独立只读 `reviewer` 自动验收（对 `in_place_commit` 待确认态自动短路防重审）、经 `sendSystemExecutionTurn` 驱动的有界自动返工（上限 `3` 次）、父级自动汇总、单飞 Autopilot 前沿调度与 15 分钟被动 Hygiene 心跳；`packages/agent-server/src/work-integration-queue.ts` 按逻辑挂载单飞串行承载两条落库管线——① 隔离 `git_worktree` 分支合流（先隔离变基 `squashAndRebaseOntoTarget`，零净改动 `prep.empty` 直接短路结项清理 → 非空改动执行 0-Token 契约漂移检测与经 `ProjectEnvResolver`（含主仓 `repoRoot` `direnv` 回退与 Nix Profile 兜底 `PATH`）的增量类型校验 → 主仓脏重叠保护 `awaiting_landing` → 快进落主干；冲突时干净 `git rebase --abort` 并在 `<= 2` 次上限内经 `integration_rebase` 唤醒原 `orchestrator` 自愈；落主干后先经 `detachCheckoutSessions` 解绑会话再安全清理 Worktree 与分支）；② `in_place` Git 三层防误提落库门禁（Tier 0 显式溯源白名单 + `runEndDirtyFingerprints` + 运行前干净 + 跨事项零重叠 + 暂存秘钥/提交格式校验五道硬锁全过时经临时 `GIT_INDEX_FILE` 自动仅提交本事项文件 → `done`；存在未声明 Shell 脏文件或未归因脏树时触发有界 1 轮 Tier 1 归因清脏；同文件混改、审阅期漂移或秘钥拦截时转入 Tier 2 `awaiting_landing` `mode: 'in_place_commit'` 携带 `preselectedPaths` 与 `disputedFiles` 停留 `review` 待人工确认；非 Git 目录 0-Op 透传）；`packages/agent-server/src/work-auto-deps.ts` 实现 L0 智能标题提炼、规划 DAG 物化、CAS 入库语义依赖、0-Token 同仓文件热点串行与共享契约漂移检测、运行期前置阻塞/非阻塞发现与 1 键 `override_block` 误阻塞豁免；
  - **`WorkHostEventBus` 与 `SidecarStreamHub` 物理隔离**：`packages/agent-server/src/work-event-bus.ts` 维护 `512` 槽环形缓冲 `WorkHostEventBus` 专供低频账本与决策事件（`GET /api/metis/work/stream` 长轮询推送），而高频便签问答流式增量严禁进入账本事件总线，由独立的 `SidecarStreamHub`（`>= 50 ms` 块合并，`GET /api/metis/work/sidecar/events`）隔离承载；
  - **`FastModelStore` 与 `FastDecisionService`（双槽 L1 `FastDecisionPort`）**：`packages/agent-server/src/fast-model-store.ts` 懒管理 `$METIS_HOME/host/fast-model.json`（`0o600`，零明文密钥，检测到明文字段即返 `400 ERR_PLAINTEXT_SECRET_FORBIDDEN`）；`packages/agent-server/src/fast-decision-service.ts` 提供独立可配的双槽（`L1-Decision` 默认 `off`、`L1-Ask` 默认 `engine_reuse`，支持 `sharedProfile` 单配共享），以原生 `fetch`（强制 `redirect: 'error'`）+ `node:dns/promises` 全 IP 校验（含还原 `::ffff:` IPv4-mapped IPv6，拦截链路本地、未指定地址、未授权私网/ULA 与宿主自身 `InternalCapabilityBridge`/`webServer` 端口）及经 [ADR 0002](decisions/0002-compose-upstream-runtime-without-forking.md) 边界注入的 Cordis `credentialResolver` 实现零第三方依赖安全调用；`engine_reuse` 瞬态推理统一隔离于 `$METIS_HOME/work/sidecar` 并强制 `origin: 'sidecar'` 零工具只读硬沙箱（`sandbox: 'read-only'`、`onAsk: 'deny'`、`mcpServers: []`、跳过项目 `.envrc`、轮次结束 `finally` 物理销毁 `deleteSession`）；
  - **无头主机友好的 `metis work` 本机 CLI 鉴权**：`apps/server` 启动时在 `<METIS_HOME>/host/server.json` 记录监听 `host`/`port`，并自动维护 `0o600` 本机专属 Ed25519 凭证 `$METIS_HOME/host/cli-device.json` 注册至 `AuthorizedDeviceStore`；CLI 执行时结合进程存活检查与 `<= 500 ms` `/metis/health` 探针，宿主在线时统一经签名 HTTP 接口写入并触发 `WorkHostEventBus` 实时广播，仅在宿主离线时回退直连 `$METIS_HOME/work/ledger.sqlite`。
- **跨引擎角色编排、正交原型、动态自认知与增量覆写**：详见 [ADR 0013](decisions/0013-three-tier-role-orchestration-and-incremental-overrides.md)、[ADR 0015](decisions/0015-metis-chief-v2-work-os-control-plane.md)、[ADR 0017](decisions/0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md) 与 [ADR 0011](decisions/0011-unified-host-runtime-and-event-contract.md)。Metis 内置 **5 个**完全后端无关的规范角色，并通过正交原型 `dispatch.archetype`（`planner | explorer | orchestrator | worker | reviewer`，无损兼容历史 `dispatch.category` 与 `runtime.workRole`）与 4 个引擎无关的专员创建模板（`worker-fast` / `worker-deep` / `worker-ui` / `explorer-web`）支撑角色扩展（已退役旧内置 `chief` 角色与 `router` 别名，保留 `default -> orchestrator` 常规别名；内核 `resolveRoleForWorkKind('router' | 'coordinator' | 'classifier')` 统一收敛至 fail-closed 只读 `explorer`）：
  - **任务主控与规划**：`orchestrator`（任务编排，`isDefault: true`，默认会话角色，`delegation.allow: ['*']`，`maxDepth: 2`，独占 `metis.config`；在独立非 Work 会话按需委派全部角色，而在 Work 绑定会话中由程序层结构化排除审查类角色以避免与自动验收重复）与 `planner`（架构规划，严格 `sandbox: 'read-only'`、无工作区写权，通过逻辑槽位 `work_signal(report_artifact)` 产出托管方案并由人类按需显式沉淀至仓库 `docs/`，`delegation.allow: ['explorer']`，`maxDepth: 1`，支持在 `shaping | ready` 阶段通过 `work_signal(update_spec)` 回写方案，见 [ADR 0019](decisions/0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md)）；
  - **叶子执行与顾问**：`worker`（执行子代理，`workspace-write`，无递归委派）、`explorer`（探索调研员，严格只读，既作子代理侦察也可直接主理只读调研类 `active` Work 事项）与 `reviewer`（对抗审查顾问，严格只读 `one_shot`，专职程序自动触发的独立验收裁判）。
  - 全部内置角色严禁绑定 `engineAffinity` 或引擎专属能力；需要特定引擎能力（如经 `acp:agy` 开放 `media.generate_image` 的生图专员）时，以用户自定义角色文件（如 `$METIS_HOME/roles/image-gen.md`）按需声明。
  - **三层正交提示词与动态执行上下文注入（DSH & ACP 同构、零气泡污染）**：
    - **L1 静态 System Prompt**：`composeMetisPromptStack` 仅编译核心不可变身份、精简角色定位、`<ROLE_BOUNDARIES>`、零宿主路径泄漏的 `<ARTIFACT_PROTOCOL>`（`<= 360 B`，非 `sidecar` 注入逻辑槽位与 `report_artifact` 契约）、子代理信封 `<DELEGATED_SUBAGENT>`、经权限与剩余深度裁剪的动态角色花名册 `<DELEGATION_ROSTER>`（当会话绑定至 Work 事项时，程序层直接在花名册与委派运行时校验中**结构化排除审查类角色**（`resolveMetisRoleArchetype(role) === 'reviewer'`），从根源消除执行期自审）以及 `<DELEGATION_BUDGET_EXHAUSTED>`；彻底移出易变的 Work 上下文，保持整场会话 KV 前缀缓存稳定；
    - **L2 领域规范层（Skills）**：由 `MetisSkillRegistry` 按 `workspace (.agents/skills) > user ($METIS_HOME/agents/skills) > builtin` 统一管理与按角色 `allowedRoles` 过滤，经 `<METIS_EXECUTION_CONTEXT>` SHA-256 去重投递 `<available_skills>` 并通过 `skill_load` / `skill_run` 按需渐进加载与受控执行（参见 [ADR 0018](decisions/0018-unified-metis-agent-skills-architecture.md)）；
    - **L3 动态执行上下文注入（`<METIS_EXECUTION_CONTEXT>` + `<USER_MESSAGE>`）**：`POST /api/metis/sessions` 支持携带 `workId` 原子预绑定（失败零孤儿会话，跨重启仅在 `sessions-meta.json` / `acp-sessions/*.json` 持久化精简投递游标）；`MetisHostRuntime.sendPrompt` 与 `sendSystemExecutionTurn` 在首轮快照（`work_snapshot`）、阶段转移（`work_transition`）、内容增量（`work_delta`）、立项契约预检自愈（`shaping_contract_nudge`）、独立审查返工（`review_feedback`）、产出补齐追问（`missing_outputs_nudge`）、隔离分支变基自愈（`integration_rebase`）、原地工作区文件级归因清脏（`in_place_attribution`）与宿主重启对账续跑（`host_restart_recovery`，携带磁盘脏文件差异与受影响子代理终态）时统一经底层传输通道注入 `<METIS_EXECUTION_CONTEXT ...>`（从新鲜 `spec_brief_v2` 编织 Tangle `[EXECUTION_CONTRACT]` `<= 680 B` 并将 `[LIVING_SPEC]` 瘦身至 `<= 720 B` 附显式 `maxBytes=32768` L3 规格分页召回指针；`reviewer` 原型仅投影不变量并强制剥离执行者自述实现盲审），人类发言显式包裹 `<USER_MESSAGE>` 而纯系统轮次严禁包裹 `<USER_MESSAGE>`；无变更轮次 0 字节注入；DSH 与 ACP 归一化管线静默吸收常规快照/增量、将阶段转移与系统轮次折叠为简洁单行 `system_notice` 并精准解包最外层 `<USER_MESSAGE>`，确保用户聊天气泡零 XML 泄漏。若 ACP 引擎 `session/resume` 降级至新建空白引擎会话（`resumed: false`），`MetisAcpService` 自动前置于首轮请求一份 `<= 6 KiB` 的 `<METIS_SESSION_RECOVERY_DIGEST>` 历史恢复摘要。
  - **增量覆写（`extendsBuiltin: true` + `promptAppend`）**：用户调整内置角色的偏好模型（`runtime.preferredModel`）、推理力度（`runtime.effort`）或追加指令时，默认写入最小化增量补丁（`overrideMode: 'patch'`），持续自动继承 Metis 升级后的内置主提示词与安全纪律；同时也保留显式完整覆写（`overrideMode: 'full'`）与一键转回增量覆写/恢复默认的能力。角色预设的模型与 `effort` 在主会话创建（含 `QuickSummonBar` 后台派发、Work 执行器与 Desktop 草稿）与 `agent_spawn` 子代理拉起两条路径端到端生效，并统一遵守 **`会话显式指定 > 角色预设 > 宿主全局默认模型（$METIS_HOME/host/default-model.json） > 首个可用模型`** 优先级；单会话切换模型仅作用于该会话本身，绝不改写宿主全局默认配置。宿主创建会话时会按 `acp:<driver>/<model>` 限定、`engineAffinity` 或已启用 ACP 引擎目录把历史裸模型 ID（如 `gemini-4-neon`）路由到对应 ACP 引擎并剥离前缀后下发，避免误入 DSH 后静默回退到默认模型；Desktop 设置页直接绑定独立全局默认配置，角色编辑器保存时同步将裸 ACP 模型规范化为 `acp:<driver>/<model>`。
  - 宿主全局权限基线红线（`$METIS_HOME/host/permissions.json`）、四态细粒度求值引擎（`allow` / `ask` / `ask_strict` / `deny`）与持久化于 `$METIS_HOME/sessions-meta.json`（`0o600`，零密钥，会话归档或删除时自动清空）的临时授权 `MetisSessionGrant`（同时持久化 `roleId` / `onAsk` / `cwd`、跨引擎父子委派谱系与 Work OS DSH 策略等被动元数据）统一裁决所有内置 DSH 与外部 ACP 工具调用。其中 `ask_strict` 与 `deny` 永远由全局权限基线兜底，绝不可被持久化或内存中的会话授权绕过；传统四档 `permissionMode` 仅作为只读兼容投影经 `deriveCompatPermissionModeFromRole` 派生。Desktop 端交互同步收敛至该模型：Composer 右下角紧邻发送按钮提供**统一运行配置胶囊（`RunProfileCapsule`：`[角色 · 模型 · 思考力度 ▾]`）**，切角色自动联动预设模型与力度并支持一键「恢复角色默认」与「存为该角色默认」（落盘增量覆写），搭配左侧可随时查看/吊销的 **`Session Grants` 胶囊**与设置面板 **「角色与权限」** / **「环境」** 编辑器，所有状态以服务端回读为准。

## 三段传输链路与加密威胁模型

在公网与家庭多机混合环境下，必须按链路分段评估 HTTP / HTTPS 传输风险，不把“本机回环 HTTP”和“跨网络明文 HTTP”混为一谈：

```text
[客户端] ══(1. 公网)══▶ [外部接入层] ──(2. 本机回环)──▶ [Metis Hub]
                                                              ▲
[受管 Metis Server] ═════════(3. 节点主动建立的出站 WSS)════════╝
```

| 链路分段                                   | 传输协议                                 | 威胁与安全结论                                                                                                              | 防护措施                                                                                                                                                 |
| ------------------------------------------ | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 客户端 ↔ 外部接入层（公网）**         | **强制 HTTPS / WSS (TLS)**               | 若走明文 HTTP，会话 Cookie、提示词、代码与工具输出会全量泄露                                                                | 公网入口必须由接入层终结 TLS；Hub 在识别到 HTTPS（或 `X-Forwarded-Proto: https`）时为 `metis-hub-session` 自动附带 `Secure` 属性，防止浏览器降级明文发送 |
| **2. 外部接入层 ↔ Metis Hub（同机）**      | `http://127.0.0.1:4780`                  | **无网络窃听风险**：回环流量不经过物理网卡与路由器                                                                          | 标准反向代理模式，Hub 默认只监听回环地址；客户端连接与节点隧道都在此终结                                                                                 |
| **3. Metis Server → Hub 公网入口（跨机）** | **出站 WSS (TLS)**，路径 `/metis/tunnel` | 节点到 Hub 的跨机流量由 TLS 保护，且节点不需要暴露任何入站端口；同机 `http://127.0.0.1` Hub 地址对应回环 WS，不经过物理网络 | 接入层必须支持持久 WSS；使用 `METIS_HUB_TOKEN` 验证节点隧道握手，所有客户端请求与 WebSocket Upgrade 在已认证隧道内复用                                   |

Hub 的节点数据面不再根据节点上报地址发起出站连接，因此已删除 `upstreamUrl`、回拨拨号分支及配套 SSRF / upstream URL 校验守卫。当前姿态是：Hub 只接受节点主动建立的已认证隧道，并在该现有连接内打开 yamux 流；节点无需提供可供 Hub 拨号的地址。这收敛的是 Hub 回拨攻击面，客户端的 Ed25519 门禁与节点会话交换仍是独立必需的安全边界。

## 两层自洽安全边界

为了确保即使挂在普通反向代理或公网入口之后也不依赖外层网关兜底，Metis 使用同一份 Ed25519 公钥白名单保护两层边界，参见 [ADR 0005](decisions/0005-ed25519-two-layer-auth-and-cookie-isolation.md)：

1. **Hub 外层门禁**：
    - Hub 默认仅监听回环地址（`127.0.0.1:4780`）。
    - `GET /api/hub/health` 仅返回最小存活状态，不暴露节点列表与内网地址。
    - 客户端向 `POST /api/hub/auth/login` 提交绑定目标 `Host`、时间戳（±60 秒容差）与一次性 `nonce` 的 Ed25519 签名请求，通过后获得 `HttpOnly; SameSite=Strict` 的 HMAC 签名会话 Cookie（`metis-hub-session`）；Hub 会话签名密钥持久化于 `<METIS_HOME>/hub/session-secret`（`0600`），重启后既有客户端会话保持有效。
    - 所有 `/api/hub/nodes` 与 `/nodes/:nodeId/*` 流量（含 WebSocket Upgrade）均校验会话 Cookie，并实时检查对应设备是否已在白名单中被吊销。
    - Hub 在经隧道将请求转发到节点前自动剥离 `metis-hub-session`，并在节点响应返回客户端时将 `Set-Cookie` 的 `Path` 重写为 `/nodes/<nodeId>/`，实现单域名下多台主机 Cookie 完全隔离。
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
