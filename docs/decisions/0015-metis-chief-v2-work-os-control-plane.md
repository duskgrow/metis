# 0015. Metis Chief v2 与 Work OS 控制面重构（渐进披露侧栏、图谱优先四层工作台、会话解耦审阅与三级算力门控）

- 状态：已接受（Accepted；取代 [ADR 0014](./0014-metis-unified-chief-architecture.md)；后续增量演进见 [ADR 0016](./0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)）
- 日期：2026-12-26

> **增量演进说明**：本决策确立的统一宿主写/事件总线、隔离便签问答、三级算力门控、`(hostId, cwd)` 会话解耦审阅与 5 角色体系持续生效；在此基础上的 Schema v4 增量演进、VCS 无关 `ExecutionLease`、多模态产物桥、Session-to-Work 自驱反应器、机器自发依赖引擎与宏观/微观桌面工作台（`列表 | 看板 | 图谱 | 透镜` + `WorkStageDrawer`）记录于 [ADR 0016](./0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)。

## 背景

在 [ADR 0012](./0012-metis-work-os-kernel.md) 建立零依赖 Work OS 微内核、[ADR 0013](./0013-three-tier-role-orchestration-and-incremental-overrides.md) 确立三层角色编排、以及 [ADR 0014](./0014-metis-unified-chief-architecture.md) 引入每主机单例常驻对话中枢（`chief_threads('main')`）之后，多项目高强度工程协作暴露出五类结构性瓶颈：

1. **无限长对话中枢的心智与延迟错位**：将跨项目态势查看、想法速记、后台任务派发、权限审批与随手技术问答全部塞入同一条 `chief_threads('main')` 聊天流，迫使用户通过等待重型模型推理的高延迟路径执行本应在 `0–100 ms` 完成的确定性控制面操作；即便配置了上下文双水位轮换，跨轮换摘要仍存在有损衰减，且线性聊天流会迅速淹没高优先级待拍板事项与跨事项依赖拓扑。
2. **双主入口、默认全展开 4 层侧栏与信息重复**：桌面端左侧栏顶部堆叠 `190–236 px` 固定控件区，同时并列 `Metis`（`g m`）与 `事项账本`（`g w`）两套全局入口，并在窄侧栏内默认展开 4 层嵌套树（`工作区 → 事项 → 不可折叠的绑定会话 → 子代理 / 已完成 / 独立对话`）以及重复的 `未绑定目录` 分组；同时侧栏、账本视图与顶栏各自维护独立的节点过滤范围与待处理计数，导致角标与视图范围漂移。
3. **右侧重型抽屉抢占视口与审阅面板强耦合会话**：`Mod+J` 呼出的 `MetisChiefSurface` 右抽屉（`340–560 px`）与右侧审阅面板 `InspectorPane`（`变更 / 文件 / 文档`）争抢水平空间，在 `< 1280 px` 窗口宽度下甚至强制关闭正在查看的 Diff 或文件面板；同时前端 `InspectorPane`、`FilesView` 与 `DiffView` 在状态与可见性门控上强耦合于活跃 `Session`（依赖 `borrowedSessionId` 借用会话或隐式回退 `activeSessionId`），导致用户在浏览事项详情或切换同一 Worktree 下的多个会话时无法直接、稳定地按 `(hostId, cwd)` 审阅工作区文件与变更。
4. **`metis-work` stdio 子进程多处直写 SQLite 旁路**：智能体会话与后台调度驱动（全局 DSH 注册、`work-executor-driver`、`mcp-catalog` 与 `acp-service`）挂载的 `@metis/work-core/mcp-stdio` 作为独立子进程直接打开 `$METIS_HOME/work/ledger.sqlite` 执行写入，绕过了宿主 `agent-server` 进程内 `MetisWorkService` 持有的单一权威内核实例、实时事件广播总线、异步入库分拣与工作区路径白名单，并在多代理并发时制造 SQLite WAL 写锁竞争。
5. **未绑事项临时委派的幽灵会话隐患**：[ADR 0014](./0014-metis-unified-chief-architecture.md) 允许 `chief` 派出不绑定 `workId` 的 `delegatedByChief: true` 临时子会话并将其从侧栏、归档视图与命令面板隐藏，仅寄生于聊天时间线卡片；一旦离开单例聊天视图，这类会话便沦为不可检索、不可独立恢复的幽灵会话。

由于 Work OS 尚处于早期演进阶段，本决策采取**复用优先、零历史兼容垫片**的演进路线：完整保留 [ADR 0012](./0012-metis-work-os-kernel.md) 零依赖微内核、[ADR 0013](./0013-three-tier-role-orchestration-and-incremental-overrides.md) 5 个核心编码编排角色（`orchestrator` / `planner` / `explorer` / `worker` / `reviewer`）以及桌面端已验证的账本、图谱、玻璃箱卡片、待处理信封卡片与审阅组件，彻底退役旧版 Chief v1 数据库表、路由、服务与前端抽屉，并正式取代 [ADR 0014](./0014-metis-unified-chief-architecture.md)。

### 范围边界与非目标（Non-Goals）

- **Node 运行时版本升级正交解耦**：本架构严格遵循仓库根目录 `.node-version` 单一版本真源（SSOT）与 `tsconfig.base.json`（`erasableSyntaxOnly: true` 原生 strip-types 兼容）约束；任何对 `.node-version` 的主版本升级与原生插件兼容性验证均作为独立运行时维护事项推进。
- **底层宿主 PTY 会话归属模型保持不变**：桌面端工作区文件与 Git 变更审阅彻底解耦至 `(hostId, cwd)`，但底层 DSH `TerminalController` 仍维持既有会话所有者生命周期边界；本次仅放宽前端 `TerminalDock` 在具备可解析宿主终端锚点时的跨画布可见性门控，不重写宿主侧 PTY 会话归属模型。

## 决策

### 1. 主客反转：Work OS 为唯一核心状态机，彻底退役单例长对话中枢与 `chief` 内置角色

- **核心原则**：**Work OS 是跨会话、跨项目、跨引擎的唯一持久意图与因果状态机；控制面回归「渐进披露图谱工作台 + 非模态随手语义算子（Quick Summon + `FastDecisionPort`）」，不再通过单例长聊天线程中转日常控制操作。**
- **零垫片清除旧版 Chief v1 资产**：直接移除 `chief_threads`、`chief_messages`（含 FTS5 虚表与触发器）、`chief_rollovers`、`METIS_CHIEF_ROUTES`（`/api/metis/chief/*`）、`chief-client`、服务端 `chief-{http,service,loop,context}`、桌面端 `MetisChiefSurface` 系列组件、全部 `chief:*` Electron IPC 通道以及全栈 `delegatedByChief` / `origin === 'chief'` 隐身兼容分支，不保留只读归档壳或 `410 Gone` 过渡接口。
- **收敛为 5 个内置角色**：从内置角色注册表中移除 `chief` 与 `CHIEF_METIS_ROLE_ID`、`router -> chief` 别名，保留 `default -> orchestrator` 常规会话别名（历史持久化未知角色 ID 按既定规则安全回退至 `DEFAULT_METIS_ROLE_ID = 'orchestrator'`；内核 `resolveRoleForWorkKind('router' | 'coordinator' | 'classifier')` 统一收敛至 fail-closed 只读 `'explorer'`，并在运行时按需叠加显式允许的只读/信号动词）。跨工作区后台任务一律通过原子派发协议在目标工作区创建绑定 `Work` 的标准执行会话（`orchestrator` / `planner` / `explorer`）。

### 2. 渐进披露侧栏、图谱优先四层工作台与 `(hostId, cwd)` 会话解耦审阅

遵循 [Metis 界面设计指南](../design/guide.md) 的低噪、按频次分层、全键盘优先与 OKLCH 语义令牌基线，在既有工作台组件之上原位演进，**不新建重叠的嵌套项目总控室**：

- **单一节点作用域（Unified Host Scope）**：将 `hostScope: 'all' | nodeId` 上提为工作台唯一节点过滤真源，统一驱动左侧栏、顶栏待处理徽标、主画布图谱/列表与 `Mod+J` 随手唤起，消除跨视图计数与过滤漂移。
- **渐进披露左侧栏（`Sidebar` 原位演进）**：
  1. **合并单一全局主入口**：将原并列的 `Metis` 与 `事项账本` 合并为顶部单行 **`全局总览`（`g m` 主键，`g w` 兼容别名，右侧展示唯一权威待拍板计数）** + **`+` 快捷新建菜单**（`新建独立对话` / `记一笔事项` / `派发后台任务`）；
  2. **精简顶栏常驻控件**：保留 `<HostScopeHeader actionMode="workspace">`（承载节点范围切换、隐藏节点恢复、本机/远端工作区添加与管理），并将分组切换与快速筛选收敛为单行紧凑工具条；
  3. **条件紧凑 `正在发生` 快捷条**：严格遵循 Calm UI——无运行中或等待人工拍板的会话时整块不渲染；存在活跃/阻塞项时按优先级最多展示 `5` 条单行摘要（保留会话 ID 选择器与右键上下文菜单供一键接管）；
  4. **渐进展开的工作区目录树**：静息状态下各工作区默认呈现干净的 1 层折叠摘要行（项目名 + 极简运行/待拍板边缘状态点 + 工作区操作菜单），仅自动跟随展开当前活跃工作区；展开工作区后呈现 **`活跃事项`**（新增**逐事项折叠开关**，绑定的执行会话默认折叠收纳，仅在会话运行/阻塞或被选中时展开）与 **`独立对话`**，并将 **`已完成 (N)`** 与条件出现的 **`未绑定目录`** 严格收敛为默认折叠的单行入口；
  5. **无嵌套双总控室交互**：当主画布处于全局总览时，点击侧栏工作区行直接在全局图谱中聚焦/筛选该项目子图；当处于具体会话时则定位并展开对应工作区目录，绝不跳转至第二套重复的「项目总控室」画布。
- **图谱优先四层渐进披露（Graph-First 4-Layer Progressive Disclosure）与视口记忆返回栈**：
  1. **L0 全局图谱总览（`WorkLedgerView` + `WorkGraphView` 原位演进，默认启动主页）**：默认着陆在**交互式原生 SVG 有向无环图（DAG）画布**（纯 TypeScript 确定性分层布局与项目聚簇框，零新增第三方图谱依赖；突出显示当前可立即推进事项、运行中脉冲与阻塞边，悬停节点高亮上下游因果链并柔化无关背景，支持平滑平移缩放，同时保留 `<MermaidDiagram>` 作为可切换的「源码 / 导出」视图），右侧搭配可折叠的**待拍板与收件箱分拣栏**（直接复用 `PendingEnvelopeCard`，无待办时自动收起将全宽让渡给图谱），顶栏保留 `图谱 | 列表 | 透镜` 切换（`WorkLensPanel` 支持将命中事项集合直接联动高亮至图谱节点）；
  2. **L1 原地节点速览（In-Place Node Peek）**：单击图谱节点不发生画布跳转、不丢失图谱视口坐标，原地浮现轻量速览面板（复用 `WorkGlassCard` 核心摘要、`PendingEnvelopeCard` 内联拍板、运行中智能体实时状态条及 `展开详情` / `查看文件与 Diff` / `接管会话` 快捷动作），按 `Esc` 或点击空白处瞬时收起；
  3. **L2 事项聚焦主页（`WorkItemHomeView` 原位演进）**：双击图谱节点或点击 `展开详情` 进入事项主页，集中呈现动态规范（Living Spec）、复用同一套交互式 SVG 图谱渲染器的 **1 跳邻域子图**（支持直接在上下游相邻事项间横向巡航）、绑定执行会话列表及工作区文件/变更入口；
  4. **L3 深度执行会话（`ConversationPane` + `ThreadHeader` 原位演进）**：点击任一绑定或独立会话进入深度对话画布，顶栏渲染完整可点击四层返回面包屑（`全局总览 › <项目> › <事项> › <会话 ▾>`），支持父子与同级子代理快捷切换（`g p` / `[ s` / `] s`）及 `Mod+K` 命令面板（含 `事项` 分组）直达；
  5. **确定性导航栈与视口记忆（`workbenchNavStack`）**：每一次跨层下钻（`L0 → L2 → L3` 或 `L2 → 相邻 L2`）均将前序停靠点及 L0 图谱视口状态 `{ panX, panY, zoom, projectFilter, selectedNodeId }` 压入导航栈；按返回键（`Mod+[` / `Ctrl+O`）或点击面包屑任意祖先节点时精确还原对应层级与图谱平移缩放视口，按 `g m` 返回全局总览时亦保持当前项目筛选与缩放上下文不丢失。
- **工作区文件与 Diff 审阅彻底解耦会话（`(hostId, cwd)` 一等寻址）**：
  - 依托服务端已原生支持无会话寻址的 `/api/metis/workspace-files` 与 `/api/metis/workspace-diff`，将前端 `InspectorPane`、`FilesView`、`DiffView`（工作树模式）及桥接动作从 `activeSession` 解耦至显式 `(hostId, cwd)`；
  - 移除 `borrowedSessionId` 借用会话垫片，修复无会话抽屉调用 `DiffView` 时隐式泄漏后台 `activeSessionId` 的缺陷，将文件树与工作树变更缓存统一按 `(hostId, cwd)` 建键（使同一 Worktree 下切换不同会话或子代理时零闪烁复用缓存），并解除主壳层 `canvasMode === 'session'` 的硬编码可见性锁，使 L1 节点速览与 L2 事项主页均可直接打开目标 `effectiveWorkCwd` 的 `InspectorPane` 审阅代码与变更。

### 3. 非模态随手唤起（`Mod+J` Quick Summon）与可停靠便签问答（Sidecar Ask）

将任意画布下的 `Mod+J`（`inputSafe` + `terminalSafe`）重构为**零布局挤压、无全屏遮罩、拥有独立焦点区（`quick-summon`）与输入法安全分层 `Esc` 精确焦点归还**的顶部悬浮指令条，绝不挤压或强制关闭右侧 `InspectorPane`。完整保留标准 `Tab` / `Shift+Tab` 在模式栏、输入框与各目标胶囊（`[节点]` / `[工作区]` / `[角色]` / `[视野]`）间的无障碍焦点遍历，通过 `Mod+1/2/3`、模式栏方向键、提交修饰键或行首 `! ` / `? ` 前缀切换三类正交微意图：

1. **A. `记一笔`（速记与派发严格分离）**：`< 100 ms` 瞬时唤起，`Enter` 乐观入库（同步写入显式启用 `skipDedup: true` 跳过阻塞检索）在 `< 1 s` 内落入收件箱（`status = 'shaping'`），立即关闭指令条、精确恢复原焦点（编辑器、输入框或 PTY 终端）并展示 5 秒通用 `UndoToast`（支持 `clientRequestId` 在途请求排队撤销、中日韩输入法组合态守卫、以及编辑器/终端聚焦时自动让出 `Mod+Z` 快捷键；服务端仅凭已认证 `owner` 人类身份在宽限窗内执行免清单快速撤销）；**速记路径严禁自动扇出后台重型会话**，仅在后台异步触发可选且受 `revision` CAS 保护的非破坏归类建议。
2. **B. `派后台`（Side-Dispatch 原子立项派发，零幽灵会话）**：在不离开当前前台视口的前提下（目标节点离线时显式禁用并给出切换在线节点或转为速记的诚实恢复动作），经单次服务端原子协议在目标已注册工作区（或新建托管隔离 Worktree）完成 `Work`（`status = 'active'`）立项、工作区挂载、`Run`（`status = 'running'`）登记与绑定后台 L2 执行会话拉起（中途失败自动回滚清理新建会话与托管 Worktree，宿主启动时自动对账收敛崩溃残留的 `pending:dispatch` / 孤儿 `running` 记录）。所有后台派发任务从创建起即为标准可观测实体，在全局图谱、侧栏 `正在发生` 条与 `Mod+K` 命令面板中全程可见、可接管，其审批与提问自动冒泡至统一待拍板队列。
3. **C. `随便问`（Sidecar Ask 独立便签问答）**：完全隔离于事项账本与当前编码会话上下文；提交后平滑移交至**可停靠轻量便签面板（`SidecarAskPane`，独立焦点区 `sidecar-ask`）**。底部停靠高度受 `min(320px, 38vh)` 钳制，并在窗口高度 `< 840 px` 时与 `TerminalDock` 自动共享底栏标签化互斥切换（折叠而不销毁底层 PTY）；在总览图谱与事项主页下采用底部停靠或右缘浮层，确保不压缩主画布双栏断点。本地保留有界滚动便签历史，并支持一键 **「转为事项」** 将问答结论原子沉淀为正式 `Work` 与笔记产出文档。

### 4. 统一宿主写与事件总线（闭合全部 `metis-work` stdio 直写旁路）

严守 `packages/work-core` 零外部依赖隔离边界（`verify:contract`），在宿主 `packages/agent-server` 闭合全部直连 SQLite 的子进程旁路，统一收口账本写入与实时事件分发：

- **三粒度权限作用域与双轨能力归口宿主内存单例**：
  - **细粒度能力作用域**：`InternalCapabilityBridge`（独立 `127.0.0.1:0` 回环监听，与远端隧道物理隔离）提供 `/api/metis/internal/capabilities/work/call` 及 **`work.read`、`work.signal`、`work.mutate` 三项独立作用域**——将 `work_query` / `work_recall` 映射至 `work.read`、`work_signal` 映射至 `work.signal`、`work_mutate` 映射至 `work.mutate`，保障仅具备 `work.read` + `work.signal` 的 `planner`、`worker`、`explorer`、`reviewer` 角色正常上报进度与阻塞信号，同时在桥接层与工具暴露层双重机械阻断未授权的 `work_mutate`；
  - **闭合四处直连旁路**：① 移除全局 DSH stdio `metis-work` 子进程注册，改为经 `@metis/agent-base` 与宿主进程内服务直接回调 `MetisWorkService`；② 移除 `work-executor-driver` 中的 `@metis/work-core/mcp-stdio` 子进程规格注入；③ `mcp-catalog` 对 `metis-work` 仅提供目录预算元数据，`resolveServerSpecs` 不再返回直连 SQLite 的 stdio 规格；④ `acp-service` 无条件剥离外部传入的裸 `metis-work` 规格，对具备 `work.read | work.signal | work.mutate` 任一权限的非 `sidecar` 会话挂载零依赖 `metis-capability-mcp-shim --server metis-work`，且对无 `work.mutate` 权限的角色严格默认降级（fail-closed）至只读 3 动词模式（契约测试锁定 `@metis/work-core` `JSON.stringify({ tools })` 完整 4 动词 `1,644 B` / 只读 3 动词 `1,210 B` 与 shim 裸数组 `1,634 B` / `1,200 B` 逐字节同构，远低于 `2,560 B` 预算上限）；
  - **无头主机友好的 `metis work` 本机 CLI 路由**：扩展 `<METIS_HOME>/host/server.json`（[ADR 0010](./0010-node-lifecycle-classification-and-discovery.md)）记录监听 `host` 与 `port`，由宿主启动时自动维护 `0o600` 本机专属 CLI 鉴权凭证（`$METIS_HOME/host/cli-device.json`，独立于桌面端配置）；CLI 执行时结合进程存活探测与 `<= 500 ms` `/metis/health` 探针，宿主在线时统一走签名 HTTP 接口写入并触发实时事件广播，仅在宿主未运行时回退至直连 `$METIS_HOME/work/ledger.sqlite`。
- **账本 `WorkHostEventBus` 与便签流式通道物理隔离**：
  - 所有账本事务提交后向 `512` 槽环形缓冲 `WorkHostEventBus` 发布单调递增序号（`streamSeq`）的低频状态与决策事件（经 `GET /api/metis/work/stream` 长轮询实时推送）；
  - `Sidecar Ask` 的高频流式增量严禁进入 `WorkHostEventBus`，由 `POST /api/metis/work/sidecar/ask` 立即返回 `202 Accepted`（携带 `turnId`），配合 `POST /api/metis/work/sidecar/cancel`（`AbortController` 中止）与独立合并流通道 `GET /api/metis/work/sidecar/events`（`>= 50 ms` 块合并）传输，防止高频 Token 输出冲刷账本环形事件缓冲。

### 5. L0 / L1 / L2 三级算力架构与宿主可插拔 `FastDecisionPort`

确立**「确定性内核零配置可用、快语义层可选增强、深编排层重型隔离」**的三级算力架构：

| 算力层 | 延迟目标 | 配置依赖 | 职责边界 |
| --- | --- | --- | --- |
| **L0（确定性内核层）** | `0 ms` | **零模型配置（100% 可用）** | 渐进披露侧栏、交互式 SVG 因果图谱、节点速览、会话解耦审阅、统一待拍板队列、模糊检索、快捷键/前缀意图切换、Work OS 状态机与宿主写/事件总线 |
| **L1（`FastDecisionPort` 快语义层）** | `< 300–800 ms` | 可选本机/局域网小模型、快云端或复用既有引擎 | 拆分为独立可配（单配可共享端点）的双槽：<br>1. **`L1-Decision`**：默认 `off`（零配置纯走 L0），支持 `off \| local \| fast_cloud \| engine_reuse`；<br>2. **`L1-Ask`**：默认 `engine_reuse`（零额外密钥复用既有引擎快档），支持 `engine_reuse \| fast_cloud \| local \| off` |
| **L2（深编排执行层）** | 秒至分钟级 | 既有内置 DSH 与外部 ACP 多引擎（[ADR 0008](./0008-multi-engine-acp-runtime.md)） | Worktree 隔离的深度工程执行与审查（`orchestrator` / `planner` / `explorer` / `worker` / `reviewer`）、父子会话树导航与目标级交接 |

**`FastDecisionPort` 四项核心工程与安全不变量**：

1. **有界槽位建议与非破坏分拣提案**：`L1-Decision` 严格限定为有界 JSON Schema 槽位建议器与入库后异步 `IntakeClassifier`（`distinct | duplicate | contradicts`），**绝不凭模型置信度擅自扇出后台执行会话、静默丢弃用户输入、或自动冻结已处于 `active` 推进中的既有事项与运行中 `Run`**。异步判定 `contradicts` 时，仅在目标事项仍处于 `status === 'shaping'` 且 `expectedRevision` 匹配的 CAS 条件下写入非破坏分拣提案（`traits.intakeTriage = { state: 'suggested_conflict', candidateWorkId, ... }`）交由人工拍板；若条目已在宽限窗内被用户撤销归档，CAS 不匹配将自动静默丢弃迟到结果。
2. **`engine_reuse` 专属目录与 `origin: 'sidecar'` 零工具只读硬沙箱**：`engine_reuse` 瞬态推理会话统一隔离于专用内部控制目录 **`$METIS_HOME/work/sidecar`**（绝不与无工作区正式 Work Run 使用的 `$METIS_HOME/work/scratch` 混用，并同步纳入服务端与客户端内部控制路径过滤）。全栈显式识别 `origin: 'sidecar'` 并强制施加零工具硬沙箱：`sandbox: 'read-only'`、`onAsk: 'deny'`、`mcpServers: []`、跳过项目环境变量注入、禁止回退至默认 `orchestrator` 角色；每轮推理结束后在 `finally` 块物理销毁会话（`deleteSession`），并在宿主启动时清扫 `$METIS_HOME/work/sidecar` 崩溃残留。
3. **零新增第三方依赖、零明文密钥与防重定向/DNS SSRF 防护**：OpenAI 兼容 HTTP/SSE 客户端基于 `.node-version` 所定义宿主 Node 运行时内置 `fetch` + `AbortSignal` + `node:dns/promises` 实现，强制设置 `redirect: 'error'`（阻断跨域/跨协议重定向泄露鉴权头或跳入内网）；发起请求前解析并校验全部目标 IP（含还原 `::ffff:` IPv4-mapped IPv6），无条件拒绝链路本地（`169.254.0.0/16`、`fe80::/10`）、未指定地址（`0.0.0.0/8`、`::`）、未显式开启 `allowPrivateHttp` 的私网/ULA（`fc00::/7`）以及宿主自身 `InternalCapabilityBridge` 与 `webServer` 监听端口。配置文件 `$METIS_HOME/host/fast-model.json`（`0o600`，遵守 [ADR 0006](./0006-single-state-root-metis-home.md)）严禁落盘明文密钥，仅记录 `apiKeyEnvVar` 或经 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md) 边界注入的 `credentialResolver` 引用（`credentialRef`，缺失时 fail-closed）；拼装被动视野摘录前严格执行 `sanitizeViewportSnippet` 转义剥离伪造闭合分隔标签。
4. **Provider 中立**：平等支持本机/局域网推理端点（Ollama、`llama.cpp`、`vLLM`、LM Studio）、任意 OpenAI 兼容快模型网关及宿主已配置引擎复用，不在协议或界面硬编码特定厂商推荐。

### 6. SQLite Schema `v2 → v3` 单跳纯净演进与协议面收敛

在 `$METIS_HOME/work/ledger.sqlite` 中采用从 `SCHEMA_VERSION = 2` 到 **`SCHEMA_VERSION = 3`（`SCHEMA_V3_SQL`）** 的单次单调跃迁，一步到位完成旧表清理与便签表建表，不引入任何中间过渡版本号或冗余兼容读取器：

- **Schema v3 单跳变更内容**：
  1. 原子清理旧版 Chief v1 数据库对象：`DROP TRIGGER IF EXISTS trg_chief_messages_fts_{ai,ad,au}`、`DROP TABLE IF EXISTS chief_messages_fts`、`DROP TABLE IF EXISTS chief_messages`、`DROP TABLE IF EXISTS chief_rollovers` 与 `DROP TABLE IF EXISTS chief_threads`，同步移除内核中的 `SCHEMA_V2_SQL`、历史协调器迁移逻辑与全部 `chief_*` 读写接口；
  2. 创建与核心账本正交隔离的有界便签问答表 `sidecar_threads` 与 `sidecar_messages`（内置未转化线程 `30` 条上限 FIFO 自动淘汰、单线程 `60` 条消息上限裁剪并在同一事务内重算校准 `message_count`，通过 `promoted_work_id REFERENCES works(id) ON DELETE SET NULL` 保留转化溯源）。
- **单调迁移与预检一致性**：全新数据库初始化直接执行 `SCHEMA_V1_SQL` → `SCHEMA_V3_SQL` 并在 `schema_migrations` 记录版本 `3`；存量 v1/v2 数据库按单调版本号一次性无损升级至不含任何 `chief_*` 对象的纯净 Schema v3，同时完整保留只读 `ERR_SCHEMA_TOO_NEW` 未来版本预检保护。
- **纯净静态协议面**：新增精确静态路由 `GET /api/metis/work/stream`、`POST /api/metis/work/dispatch`、`POST /api/metis/work/triage`、`GET / PUT /api/metis/runtime/fast-model`、`POST /api/metis/runtime/fast-slots` 及 `/api/metis/work/sidecar/{threads,thread,ask,cancel,events,promote}`（强制 `owner` 鉴权与 `Cache-Control: no-store`）；同步彻底移除 `/api/metis/chief/*` 路由表与全部 `chief:*` Electron IPC 通道。

## 影响与权衡

- **正面收益**：
  - 将跨项目态势巡航、审批拍板与想法速记延迟从「大模型对话级（数秒）」降至「L0 确定性 `< 100 ms` + L1 快语义 `< 300–800 ms`」，零模型配置即可获得完整的交互式因果图谱总览、原地节点速览与会话解耦代码审阅体验；
  - 通过渐进披露侧栏与图谱优先四层工作台（辅以确定性视口记忆返回栈），既消除了默认全展开 4 层侧栏树的视觉噪音与双入口割裂，又避免了新建重叠的「项目总控室」画布和重复造轮子；
  - 将 `InspectorPane` / `FilesView` / `DiffView` 解耦至 `(hostId, cwd)`，彻底终结借用会话垫片与同一 Worktree 跨会话切换时的重复刷新；
  - 单跳升级至纯净 Schema v3，一次性卸下旧版 Chief v1 数据库表、路由、隐藏角色与 `delegatedByChief` 幽灵会话债务，并全面闭合 4 处 `metis-work` stdio 直写 SQLite 旁路与 `engine_reuse` 越权隐患。
- **代价与约束**：
  - 升级至 Schema v3 时存量 `chief_*` 聊天时间线表将被直接删除，不提供旧聊天记录迁出查看器；
  - 交互式 SVG 有向图分层布局与 `FastDecisionPort` OpenAI 兼容 HTTP/SSE 客户端（含 DNS/IP SSRF 预检、禁重定向与超时取消）均坚持零新增第三方依赖而在仓库内自维护纯 TypeScript 实现，需由确定性单元测试完整锁死边界条件；
  - 内置 DSH 与外部 ACP 双轨挂载 `metis-work` 工具需由契约测试持续锁死完整 4 动词与只读 3 动词 JSON Schema 的逐字节同构（`<= 2.5 KiB` 预算线）。
