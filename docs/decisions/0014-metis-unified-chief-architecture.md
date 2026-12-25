# 0014. Metis 统一常驻智慧中枢（Chief）架构与交互收敛

- 状态：已被取代（Superseded by [ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md)）
- 日期：2026-12-25

> **取代说明**：本决策中以单例常驻长聊天线程（`chief_threads('main')`）、内置 `chief` 角色、`/api/metis/chief/*` 路由、`MetisChiefSurface` 抽屉及 `delegatedByChief` 临时委派为核心的 Chief v1 架构，已被 [ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md) 正式取代并在 Schema v3 切换中全栈退役。当前正式架构收敛为「Work OS 图谱优先四层工作台 + `(hostId, cwd)` 会话解耦审阅 + 非模态 `Mod+J` 随手唤起与 `SidecarAskPane` + 统一宿主写/事件总线 + 可插拔双槽 L1 `FastDecisionPort`」及 5 个内置角色；本文档仅作为历史决策档案保留。

## 背景

在 [ADR 0012](./0012-metis-work-os-kernel.md) 建立 Work OS 微内核、以及 [ADR 0013](./0013-three-tier-role-orchestration-and-incremental-overrides.md) 确立三层角色编排之后，早期桌面端与服务端仍沿用了三块相互割裂的协作拼图：

1. **多入口割裂与心智负担**：独立控制室视图（`BridgeControlRoom` / `WorkView`）、按全局/空间分裂的多实例停靠侧栏（`CoPilotDock`）与单独的只读追问抽屉（`WorkQaDrawer`）各自维护会话与交互上下文，用户在跨项目对话、看账本与处理审批之间频繁切换。
2. **存储语义借壳与上下文断层**：协调会话临时寄存在 `runs` 表的 `status = 'parked'` 行中，缺少独立持久时间线、FTS5 检索、记忆快照与轮换审计；当上下文增长或切换引擎/模型时，无法在不中断在途委派子任务的前提下无感衔接。
3. **中性环境与跨工作区委派边界缺失**：`chief` 若误绑某个业务仓库目录，会意外加载该仓库的 `AGENTS.md`、技能与 `.envrc`；若被严格锁在单一 `cwd` 内，又无法从全局入口向其他已注册工作区派发任务；此外，旧版控制面存在 `origin` 未隔离导致内部支撑会话混入普通对话列表的问题。
4. **主动唤醒缺乏统一节流**：委派子任务回传、审阅就绪与 `WorkDispatcher` 批处理信号缺少统一的 L0–L3 注意力防火墙与滑动窗限流，容易退化为高频打扰或失控的自动派发。

本 ADR 正式取代上述割裂的「控制室 + 多作用域 `CoPilotDock` + `WorkQaDrawer` + `runs.status='parked'` 协调器」设计，同时演进 [ADR 0013](./0013-three-tier-role-orchestration-and-incremental-overrides.md) 中 `chief` 的运行时生命周期与桌面承载形态（完整保留三层角色金字塔、增量覆写与统一运行配置胶囊）。

## 决策

### 1. 每主机单一连续 Metis 中枢与 SQLite Schema v2 零损迁移

在 `$METIS_HOME/work/ledger.sqlite` 中将账本升级至 **Schema v2**（`SCHEMA_VERSION = 2`），保留既有 `schema_migrations` 只读预检与 WAL 保护，新增 3 张核心表与全文索引：

- **`chief_threads`**：每主机默认单例连续主线程（`DEFAULT_CHIEF_THREAD_ID = 'main'`），持久化当前绑定的底层支撑会话 ID（`active_session_id`）、目标引擎/提供商/模型/推理力度、结构化工作记忆快照（`memory_snapshot_json`，含 `userPreferences` / `activeDecisions` / `openThreads` / `recentRolloverDigest` / `legacyCoordinatorRefs`）、记忆覆盖游标、上下文水位（`context_watermark`）、轮换计数与工作区目录指纹（`last_ws_catalog_hash`）。
- **`chief_messages` + `chief_messages_fts`**：永久统一时间线（`user` / `assistant` / `system_notice` / `phase_divider` / `work_card` / `delegation_card` / `approval_card` / `rollover_marker`），配备触发器维护的 FTS5 `trigram` 虚拟表与短词回退能力，确保跨引擎切换与底层会话轮换后用户可见历史永久连续。
- **`chief_rollovers`**：只增审计记录，追踪每次轮换的源/目标会话、引擎与模型、触发原因（`initial` / `watermark` / `engine_switch` / `model_switch` / `recovery` / `manual`）、触发水位、记忆快照与尾消息序号。

**零损 v1 → v2 迁移**：打开 v1 数据库时，在同一原子事务内创建 Schema v2 表，并将既有 `runs` 表中 `work_id IS NULL AND kind = 'router' AND status = 'parked'` 的全局协调器与空间级协调器记录映射为 `chief_threads('main')` 的初始引用与 `memory_snapshot_json.legacyCoordinatorRefs`（同时由 `MetisChiefService` 执行幂等历史回填），不丢失既有数据。

### 2. 工作区中性全局根目录 `$METIS_HOME/work/chief`

- 由 `resolveMetisChiefRootDir(metisHome)` 统一解析至 `$METIS_HOME/work/chief`（遵守 [ADR 0006](./0006-single-state-root-metis-home.md)），首次使用时懒创建并施以 `0o700` 权限（非 Windows 平台）。
- 该目录保持严格工作区中性：启动时巡检 `.git`、`AGENTS.md`、`.agents` 与 `.envrc` 等意外仓库标记并发出告警；`ProjectEnvResolver` 对 `$METIS_HOME` 内部路径直接跳过 `.envrc` 查找与 `direnv` 探测；HTTP 接口 `POST /api/metis/chief/send` 明确拒绝请求体中携带 `cwd` 或 `workspaceId`，杜绝业务仓库指令或环境变量污染全局中枢。

### 3. 无条件挂载 `metis-work` 与双层 Layer 3 上下文预算

- **DSH 与 ACP 统一无条件挂载**：以 `shouldAttachMetisWork(role, origin)` 作为唯一真源判定——只要 `origin === 'chief'`、`role?.id === 'chief'` 或角色声明 `work.mutate`，即在 DSH 与 ACP 两条路径无条件 eager 挂载 `metis-work` 本地 MCP（`--role router`）。
- **严格控制工具 schema 预算**：`chief` 挂载 `metis-work`（完整 4 动词实测 `1,644 B` / `1.61 KiB`）与 `metis-agents`（实测 `1,905 B` / `1.86 KiB`，含 `agent_spawn.work_id`），合计 **`3,549 B`（`3.47 KiB`）**；主动排除 `metis-search`、`metis-terminal` 与 `metis-config`，单测硬锁 `<= 6 KiB`（`6,144 B`），在 [ADR 0008](./0008-multi-engine-acp-runtime.md) 的 `12 KiB`（`12,288 B`）AGY 硬预算下保留充裕余量。
- **双层有界 Layer 3 上下文**（`packages/agent-server/src/chief-context.ts`）：
  1. **`<METIS_CHIEF_BOOT_CONTEXT>`（`<= 3,686 B` / `3.6 KiB`）**：仅在创建新底层支撑会话时编译一次，按 `[REGISTERED_WORKSPACES]`（`1.1 KiB`）、`[LIVE_WORK_DIGEST]`（`1.0 KiB`）、`[WORKING_MEMORY]`（`1.2 KiB`）与 `[RECENT_TAIL]`（`0.3 KiB`）分区预算拼装，超预算时按 `RECENT_TAIL → REGISTERED_WORKSPACES → LIVE_WORK_DIGEST → WORKING_MEMORY` 顺序确定性裁剪；
  2. **`<METIS_CHIEF_LIVE_STATE>`（`<= 1,536 B` / `1.5 KiB`）**：每轮随线前缀注入（**绝不写入人类可见消息气泡**），按需承载 `[WORK_AND_WORKSPACE_DELTA]`（基于 `last_work_event_seq` 与 `last_ws_catalog_hash` 增量指纹）、`[PENDING_PIGGYBACK]`（L1 顺风车摘要）以及被动视野提示 `<FOREGROUND_VIEWPORT_HINT passive="true">`。视野提示显式声明仅供被动感知，绝不授予工作区所有权或写文件授权；标签净化正则同步剥离伪造闭合标签。

### 4. 白名单跨工作区委派与 6 步规范路径围栏

`chief` 保持严格 **`permissions.sandbox: 'read-only'`**（禁止直接读写业务仓库或执行终端命令），同时通过角色字段 **`delegation.crossWorkspace: 'registered_workspaces'`** 向已注册工作区委派 `explorer` / `planner` / `orchestrator`。服务端 `MetisDelegationService.resolveChildCwd` 与 `validateWorkspaceOutputPath` 联合执行 fail-closed 的 6 步安全校验：

1. **拒绝省略 `cwd`**：当调用方位于 `$METIS_HOME/work/chief` 或 `$METIS_HOME` 内部时，省略 `cwd` 直接拒绝并回传当前已注册工作区提示；
2. **拒绝非法格式**：拒接空字符串、含 `\0` 字节或相对路径（仅允许绝对路径或 `~` 前缀）；
3. **规范 `realpath` 解析与目录校验**：展开路径并执行 canonical `realpath`（符号链接循环 fail-closed），确认目标存在且为真实目录；
4. **白名单前的硬黑名单**：在匹配白名单之前，优先拒绝文件系统根目录、用户 `$HOME` 根目录，以及任何与 `$METIS_HOME` 相等、包含或被包含的重叠路径；
5. **已注册工作区白名单匹配**：校验目标规范路径位于有效且已排除 `$METIS_HOME` 的已注册工作区根之内；
6. **只读沙箱 `output_path` 兜底封锁**：保持 `chief` 的 `allowOutsideWorkspace = false`，确保任何越界 `output_path` 写入请求在 `agent_spawn` 前即被拦截。

### 5. 静默上下文轮换、跨引擎热切与子任务接力不变量

- **双水位静默轮换**：`CHIEF_SOFT_ROLLOVER_WATERMARK = 0.72`（空闲或轮次结束后无感衔接）与 `CHIEF_HARD_ROLLOVER_WATERMARK = 0.85`（强制衔接），结合记忆摘要回调（默认 `8,000 ms` 超时，失败时确定性回退）生成新 `chief_threads` 支撑会话并写入 `rollover_marker`（`已衔接上下文`）。
- **无缝跨引擎与模型切换**：`POST /api/metis/chief/config` 在目标引擎/模型变更时触发 `engine_switch` 轮换（空闲即切，运行中登记 `pendingRolloverTarget` 于当前轮次收尾后切换）；切换过程对 `chief_messages` 永久时间线完全透明。
- **关键顺序不变量（`reparentActiveChildren`）**：创建新支撑会话后、**归档旧支撑会话之前**，必须原子调用 `delegationService.reparentActiveChildren(fromSessionId, toSessionId)` 与 `sessionPolicyRegistry.reparentChildren(fromSessionId, toSessionId)`，迁移在途子任务追踪、唤醒队列与持久化 `parentSessionId` 元数据，确保跨轮换的子任务完成后精准唤醒新会话而非已归档旧会话。

### 6. 事件驱动 `MetisChiefLoop` 与 L0–L3 注意力防火墙

`packages/agent-server/src/chief-loop.ts` 实现完全可注入时钟/定时器的主动协作闭环，默认自治策略为 **`observe`**（仅汇总与建议，绝不擅自自动派发）：

- **L0（静默状态）**：委派子任务启动、中间进展与步骤变更仅 0-Token 原地刷新 `delegation_card`，零模型唤醒；
- **L1（顺风车队列）**：轻量变化（如周期整理摘要及 `user_cancelled` 暂停期间暂存的事件）写入 `piggyback` 队列，随人类下一轮对话附带送达；
- **L2（合并窗唤醒）**：子任务完成/异常（默认合并窗 `2,500 ms`）以及来自 `WorkDispatcher` 的 `onRouterBatchItem`（`handback` / `inbound` 批处理，默认合并窗 `15,000 ms`）合并后无阻塞主动唤醒中枢归纳建议；仅当目标 Work 显式标记 `autonomy === 'auto'` 且待审积压 `< 8`（`DEFAULT_CHIEF_REVIEW_BACKPRESSURE_LIMIT`）时才允许调用自动派发回调；
- **L3（即时安灯，`<= 300 ms`）**：`approval_required`、`question`、`conflict` 与 `andon` 零合并延迟立即写入 `approval_card` / `work_card` 并推高统一待处理注意力计数；
- **全异步无阻塞与条件卫生巡检**：`chief` 委派由提示词与服务端双重保障非阻塞全异步（服务端对 `origin === 'chief'` 钳制 `wait_ms = 0`），主动唤醒不再设 `3 次 / 10 分钟` 限流与 `consecutiveWakeups = 5` 自动暂停熔断（仅保留用户显式停止 `user_cancelled` 与会话归档/终结边界）；每 `30 min` 的 0-Token 卫生检查仅在 Work SQLite 已打开时执行，保持冷启动零副作用。

### 7. 四层会话与空间归属契约及重启对账不变量

为彻底消除内部控制目录泄漏（如幽灵 `chief` / `scratch` 工作区）、临时委派污染侧栏「独立对话」以及进程重启后历史任务滞留「进行中」等状态割裂，系统确立严格的四层会话与空间归属契约：

1. **Layer 1（Metis Chief 底层支撑会话，严格隐身）**：服务端以四重纵深判定（`origin === 'chief'`、非子代理的 `roleId === 'chief'`、规范 `cwd` 位于 `$METIS_HOME/work/chief`、以及命中 `chief_threads.active_session_id` / `chief_rollovers.{from,to}_session_id`）统一收敛为 `origin: 'chief'`，且对损坏的 `$METIS_HOME/sessions-meta.json` 执行 `.corrupt-<ts>.bak` 备份与单条目抢救；DSH `workspaces:list`、主进程回退与 Desktop 5 处 normalizer / 侧栏同步剔除内部控制目录（`work/chief`、`work/scratch`、`acp-cwd`、`acp-overlay`，显式放行用户托管 `worktrees/**`），彻底根除幽灵工作区与支撑会话外泄。
2. **Layer 2（绑定事项的委派与执行会话，归入事项树）**：`agent_spawn` 支持可选 `work_id` 参数并在调用方已绑定事项时自动继承其 `workId`（形成 `chief` 显式传入 → `orchestrator` 绑定 → `worker` / `reviewer` 自动继承的不断链传递）；派发时经 `DelegationWorkBinderLike` 在 `WorkKernel` 中原子校验事项存在性、创建 `running` 态 `Run`、调用 `bindSessionToWork`、注入 Layer 3 `workContext`，并随子会话生命周期同步 `runs` 终态（`running → completed | failed | cancelled`）。侧栏「按项目」统一归入 `目标工作区（或未关联空间事项） → Work 事项 → 执行会话树`，并在 `WorkBridge` 与 `WorkItemHomeView` 去重父子同绑节点。
3. **Layer 3（Chief 未绑事项的临时委派，收敛于中枢卡片）**：由 `chief` 派发且未绑定 `workId` 的临时调研/探路会话持久化 `delegatedByChief: true`，默认严格收纳于 `MetisChiefSurface` 内联 `ChiefDelegationCard` 与活跃「进行中」条（支持点击「查看过程」下钻完整 `ConversationPane` 并一键返回 Metis，且保留手动「关联到事项」升入 Layer 2 的能力），彻底排除在侧栏「独立对话」、「按状态」与 `ArchiveView` 之外。
4. **Layer 4（人类工作区独立对话）与重启对账不变量**：人类在业务工作区主动发起的未绑事项对话及本地子代理保持于「独立对话」；跨进程重启后，`MetisDelegationService.listChildrenForParent({ includeCompleted: false })` 严格仅返回内存中仍在活跃追踪的子任务，并在 `MetisChiefService` 启动对账（`reconcilePersistedChildrenForParent`）中精准重水合真正仍在运行的子会话、同时将崩溃前滞留的 `delegation_card` 与 `delegation:*` 运行记录收敛至终态。

### 8. 单实例 `MetisChiefSurface`、按需 `WorkLedgerView` 与渐进卡片

Desktop 端收敛为单层统一的协作模型：

- **单挂载 `<MetisChiefSurface presentation="stage|drawer|hidden" />`**：同一组件实例在主舞台（`g m`）与右侧可调宽抽屉（`340–560px`，`Mod+J`，注册为 `inputSafe` + `terminalSafe`，可在任意文本输入或终端焦点下直达）之间无缝切换并保留滚动与输入状态；支持 `Mod+Shift+C` 切换被动前台视野附带（`当前视野：...` 可单轮取消），顶栏右侧设 **Metis 召唤球**。
- **内联实时卡片与记忆玻璃箱**：时间线经 `MetisChiefInlineCards`（`ChiefWorkCard` / `ChiefDelegationCard` / `ChiefApprovalCard`）直接承载 `work_card`、`delegation_card`、`approval_card` 与 `rollover_marker`，并经 `MetisChiefMemoryPopover` 提供记忆玻璃箱弹层（读写 `GET / POST /api/metis/chief/memory`，支持偏好增删、决定/线程移除与 digest 清理，用户完全可控）。
- **按需 `WorkLedgerView`（`g w`）**：保留完整全宽事项账本（`总览 / 关系图 / 透镜` + `WorkItemHomeView` 事项主页下钻），内嵌「问 Metis」快捷入口回流至统一中枢，而不再与独立控制室或 `WorkQaDrawer` 重复建设；右侧 `InspectorPane` 与底部 `TerminalDock` 严格限定在 `canvasMode === "session"` 时可见。

### 9. 8 条 `METIS_CHIEF_ROUTES`、旧接口兼容与老节点降级

- 新增 8 条精确静态、强制 `owner` 鉴权、`2 MiB` 请求体上限与 `Cache-Control: no-store` 的 HTTP 路由（定义于 `@metis/protocol/work`）：`GET /api/metis/chief/state`、`GET /api/metis/chief/timeline`、`POST /api/metis/chief/send`、`POST /api/metis/chief/config`、`POST /api/metis/chief/cancel`、`GET /api/metis/chief/events`、`GET / POST /api/metis/chief/memory` 与 `POST /api/metis/chief/rollover`。
- 旧路由 `GET / POST /api/metis/work/coordinator` 标记为**兼容弃用**并短期保留读写转发，避免旧版客户端或脚本突然中断；不再作为主路径推荐使用。
- Desktop 桥接层（`apps/desktop/renderer/bridge/electron-chief-actions.ts`）识别老版本远端节点返回的 `supported: false` 或 `CHIEF_UNSUPPORTED` / `UNSUPPORTED` / `UNSUPPORTED_METHOD` 响应，诚实降级为不支持提示态而不产生死循环重试或假数据。

## 影响与权衡

- **正面收益**：用户全端心智模型从「控制室 + 全局/空间多幕僚 + 追问抽屉」收敛为单一连续的 **Metis 中枢 + 按需事项账本**；底层会话轮换与跨引擎切换对用户透明且不断连在途子任务；`$METIS_HOME/work/chief` 与 6 步路径围栏兼顾了工作区零污染与跨仓库调度安全；L0–L3 注意力防火墙与 `observe` 默认策略防止后台自动化反客为主。
- **代价与约束**：
  - 过渡期内需维持 Schema v1→v2 迁移、旧 `coordinator` 路由兼容与 `supported: false` 老节点降级路径；
  - `chief` 保持只读且主动放弃 `metis-search` 等重工具，以守住 `<= 6 KiB` 局部预算与 `12 KiB` 全局 MCP 上限；需要代码检索时必须经 `agent_spawn` 委派 `explorer`；
  - 当前每主机默认维护单一 `'main'` 线程，多主机聚合与 TUI/Mobile 端 Metis 收件箱在后续里程碑按需扩展。
