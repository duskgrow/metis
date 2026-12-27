# 0016. Metis Work OS v2：自驱引擎、VCS 无关执行租约、多模态产物桥与宏观/微观工作台重构

- 状态：已接受（Accepted；在 [ADR 0012](./0012-metis-work-os-kernel.md) 与 [ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md) 基础上的增量演进）
- 日期：2026-12-27

## 背景

[ADR 0012](./0012-metis-work-os-kernel.md) 确立了零依赖 Work OS 微内核与 8 态 DAG 状态机，[ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md) 落地了渐进披露侧栏、图谱控制面、统一宿主写/事件总线与三级算力门控。但在多项目持续推进与自治执行的真实场景下，系统仍暴露出五类结构性缺口：

1. **会话生命周期与 Work 阶段脱节**：底层智能体会话停机、发起权限/提问审批、缺少预期产出、连续报错或被用户弃用时，缺乏统一的宿主级事件反应器将实时运行态映射回 Work 状态机；交互式审批若直接污染 DAG `blocked` 态会破坏依赖拓扑，而助手末轮提问若被误判为「已完成待验收」则会向人类投递虚假验收卡。
2. **逻辑仓库挂载与临时隔离检出混为一谈**：此前 `works.workspace_mount_id` 直接绑定某次创建的 Git Worktree 路径，导致只读角色（`planner` / `explorer` / `reviewer`）容易误建冗余 Worktree、多运行共享或复用逻辑仓库困难、且界面与服务端将「隔离执行能力」硬编码耦合于 Git 概念，不利于未来按需插拔其他 VCS 隔离驱动。
3. **双产物仓割裂与纯文本 CAS 局限**：会话级文件/图片产物落在 `MetisFileArtifactStore`（`$METIS_HOME/artifacts/<session-slug>/`），与 Work 账本 CAS（`$METIS_HOME/work/artifacts/`）各自为政；Work CAS 仅提供 UTF-8 读取，无法二进制安全地承载图片等非文本多模态产物，也不记录产出所属阶段（`stage`）与来源角色（`origin_role_id`）。
4. **依赖连边高度依赖手工维护且拆解护栏单向偏斜**：依赖图缺乏机器自发闭环（规划拆解物化、入库语义依赖、同仓文件热点防冲突串行、运行期前置阻塞发现、取代边自迁移与 1 键误阻塞豁免）；防拆分护栏此前仅有上限防线，缺少「过胖单卡」反向提醒与面向子任务的快速通道生命周期。
5. **全局工作台盒中套盒且微观态分散**：Desktop `WorkLedgerView` 同时维护冗余的 `WorkL3Drawer` 与层层嵌套的玻璃箱卡片，且缺少面向多事项扫描的紧凑列表/状态看板与统一阶段自适应微观抽屉，未能通过 `/api/metis/work/stream` 形成实时低噪的宏观/微观双栏闭环。

本决策在**完整保留 [ADR 0012](./0012-metis-work-os-kernel.md) 零依赖微内核边界与 [ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md) 统一控制面基线**的前提下，以增量 Schema v4 迁移与组件复用优先原则落地 Metis Work OS v2。

### 范围边界与非目标（Non-Goals）

- **VCS 隔离边界仅适配 `null` / `folder` / `git`**：本次建立 VCS 无关的 `WorkspaceCapabilities` 与 `ExecutionLease` 契约，但仅实现 `null`、`folder` 与 `git`（`git_worktree`）驱动；`svn_rbt` 仅保留类型边界，不实现 SVN 驱动。
- **不引入第三方运行时或图谱依赖**：`@metis/work-core` 继续保持零运行依赖（由 `pnpm run verify:contract` 门禁守护），所有增量迁移、二进制安全 CAS、双向拆解护栏与前端宏观/微观工作台均在既有技术栈内自包含实现。

## 决策

### 1. 保持 8 态 DAG 状态机 + 正交 `liveExecution` / `stopReason` + 6 路自驱反应器

不破坏既有的 8 态工作流状态机（`shaping → ready → active / blocked → review → done / superseded / composted`），引入与 DAG 状态正交的实时运行投影 **`WorkLiveExecution`**（`idle | queued | running | discussing | waiting_human | needs_input | auditing | awaiting_human | paused | stalled | failed`）与结构化停机原因 **`WorkStopReason`**（`completed | ready_for_review | needs_input | waiting_approval | stalled | user_paused | error | quota_exceeded | blocked_external | superseded | composted`）：

- **硬不变量（审批/提问不污染 DAG 阻塞态）**：会话进入 `approval` 或 `question` 时，仅将 `liveExecution` 置为 `waiting_human`（`stopReason: 'waiting_approval'`）并广播 `decision_queue_updated`，绝不把 `work.status` 篡改为 `blocked`。
- **被动 `SessionEventBus` 驱动的 `WorkLifecycleReactor`（6 类停机分流）**：订阅宿主 `SessionEventBus`（逐会话串行化队列 + 事件游标水位防重复计次），在绑定会话停机回到 `idle` 时精确分流 6 类路径：
  1. **显式阻塞/安灯**（`andon.raised` / 阻塞型 `signal.report_blocker`）→ `Run('paused', 'blocked_external')`、`Work('active' → 'blocked')`、`liveExecution = 'stalled'`；
  2. **显式人工输入请求**（`signal.needs_input`）→ `Run('paused', 'needs_input')`、`liveExecution = 'needs_input'`；
  3. **用户主动暂停/取消**（`turn_cancelled` / `user_cancelled`）→ `Run('paused', 'user_paused')`、`liveExecution = 'paused'`；
  4. **助手末轮隐式提问**（未发 `stage_ready` 且末条助手回复命中提问线索）→ `Run('paused', 'needs_input')`、`liveExecution = 'needs_input'`，严禁误判进入 `review`；
  5. **`shaping` 阶段收敛**：收到 `signal.stage_ready` 时推进至目标态（`ready` 或 `active`），否则保留 `shaping` / `discussing`；
  6. **`active` 执行期产出校验**：依据 `works.expected_outputs_json`（路径做 canonical 沙箱 containment 校验，防止绝对路径/穿越/符号链接逃逸）与新鲜 `artifacts` 核验预期产出——缺项时至多自动追问补齐 1 次（`DEFAULT_MAX_AUTO_NUDGES = 1`），仍缺失则标记 `paused` / `stalled`；齐备后自动采集 Git Diff 与真实结构化工具/信号验证证据（严禁从自由文本臆造通过结论），推进 `active → review`。
- **错误熔断与弃用强停回收**：执行出错时区分 `quota_exceeded` 与 `error`，连续失败达阈值（`DEFAULT_MAX_CONSECUTIVE_ERRORS = 3`）触发 L3 安灯并自动挂起为 `blocked`；事项执行 `compost` 或 `supersede` 弃用时，按「子会话优先、主会话随后」顺序强停并归档绑定会话、解除 `workContext` 绑定，并同步回收全部活跃 `ExecutionLease`。
- **单一顶层主会话锚定与双向 `redirect` 闭环**：
  - 服务端（`resolvePrimaryTopLevelSessionId`）与客户端共享一致的顶层主会话解析规则：严格排除 `origin === 'subagent' | 'sidecar'` 与已归档会话，优先锚定 `orchestrator` 主控对话（若仅绑定子代理，则沿 `parentSessionId` 带环路保护上溯至最近顶层主会话），确保子代理绝不顶替事项的「进入主对话」或人工反馈投递主入口；
  - `action: 'redirect'` 支持显式双向分流与主会话自动闭环——`toStatus: 'active'`（**退回修改**）切回执行态并清除 `traits.discussing`；`toStatus: 'shaping'`（**重议方案**）切回立项态并写入 `traits.discussing = true`，同步暂停 Autopilot 前沿派发与 `shaping` 阶段的 `stage_ready` 自动推进（直至人工 `approve` 或离开 `shaping` 清除）；当携带明确人工意见（及可选关联验收标准 `criterion`）且未设 `dispatchFollowup: false` 时，自动向该事项顶层主会话投递结构化反馈消息并在响应中回传 `deliveredToSessionId` / `followupError`。
- **独立只读 `reviewer` 去重与限次自动返工**：进入 `review` 后按 `snapshotKey = ${execRunId}:${diffHash}:${refName}` 校验是否已有同一快照的独立 `reviewer` 有效复核产物（必须满足 `originRoleId === 'reviewer'`、独立 `runId` 且 `reviewerSessionId !== workerSessionId`），避免重复审计；复核结论解析器采用否定语境感知且 fail-closed（`approved | changes_requested | ambiguous`，模糊结论强制交由 `awaiting_human`）；判定 `changes_requested` 时在 `DEFAULT_MAX_AUTO_REWORK = 2` 上限内自动回流执行会话或重新派发返工，达上限记录 `friction.recorded` 并交还人类决策。
- **Autopilot 前沿调度与周期 Hygiene 心跳**：单飞串行化 `runAutopilotTick()` 仅对 `status === 'ready'`、`autonomy === 'auto'` 且 `traits.discussing !== true` 的前沿事项在并发上限（`DEFAULT_MAX_AUTO_CONCURRENCY = 2`）内自动派发，受审阅背压阀（默认 `8`）与同仓文件热点串行守卫双重约束，上游解锁后以 `1,500 ms` 防抖触发级联调度；后台每 `15 min` 运行被动 Hygiene 心跳（若磁盘尚无账本则跳过，严禁冷启动创建空库）；通过新增静态路由 `GET / POST /api/metis/work/autopilot` 暴露状态与一键暂停/恢复总闸。

### 2. VCS 无关 `WorkspaceMount` 与 `ExecutionLease` 1:N 隔离抽象

将「稳定逻辑工作区」与「易逝物理检出目录」彻底解耦为 **1:N** 关系：

- **扩展 `WorkspacePort` 窄接口**：新增可选方法 `getCapabilities(rootPath)`、`acquireLease(opts)` 与 `releaseLease(lease, opts)`，以统一能力矩阵 `WorkspaceCapabilities`（`supportsIsolatedCheckout`、`isolationKind: 'none' | 'git_worktree' | 'vcs_checkout' | 'copy_on_write'`、`supportsBranchRef`、`supportsDiff`、`supportsPublishReview`、`supportsConcurrentWriteLeases`）屏蔽底层 VCS 差异。
- **逻辑挂载锚定不变**：`works.workspace_mount_id` 永久指向稳定逻辑仓库或文件夹根路径，不再被临时 Worktree 路径覆写；每次运行通过宿主 `WorkLeaseCoordinator`（`packages/agent-server/src/work-leases.ts`）按角色权限申请或复用 `ExecutionLease`（前缀 `lse_`）：
  - **`read_only` 租约**（`planner` / `explorer` / `reviewer`）：直接复用该事项当前 intact 的活跃写租约检出路径或回落至逻辑根目录，**绝不派发冗余隔离 Worktree**；
  - **`read_write` 租约**：优先复用同一事项已存在的健康活跃写租约；仅在显式请求 `isolation: 'isolated'` 或 `isolation: 'auto'` 且能力声明 `supportsIsolatedCheckout === true`（当前仅 `git` 驱动返回 `git_worktree`）时经 `WorkspaceGitService` 创建托管 Worktree；`null` 与 `folder` 均返回 `supportsIsolatedCheckout: false`，非 Git 目录请求强制隔离时诚实返回 `ERR_WORKSPACE_OP_UNSUPPORTED`；
  - **安全回收策略**：事项终结或弃用时释放全部活跃租约，对无其他事项共享的**干净**托管 Worktree 仅经 `workspaceGitService.removeWorktree` 清理（严禁原始 `rmSync`）；对存在未提交/未追踪改动的**脏目录**绝不强删，完整保留磁盘改动并追加诚实的 `lease.cleanup_skipped_dirty` 审计事件。

### 3. 统一多模态产物桥与 Schema v4 单跳增量迁移

- **Schema v4（`SCHEMA_VERSION = 4`）单跳增量演进**：全新库执行 `v1 → v3 → v4`，存量 v3 库单跳无损升级至 v4，同时将未来版本只读预检升级为 `MAX(version) > 4` 抛出 `ERR_SCHEMA_TOO_NEW`：
  1. 新增 `execution_leases` 表（按 `(work_id, status)` 与 `(mount_id, status)` 建索引）；
  2. 增量扩列：`runs` 增加 `lease_id`、`stop_reason`、`stage`；`works` 增加 `expected_outputs_json`、`sizing_tier`（`atomic | milestone | epic`）；`work_edges` 增加 `source`（`human | planner | intake | hotspot | runtime | supersede | system`，默认 `'human'`）；
  3. 重建 `artifacts`（并同步重建 `artifacts_fts`）：扩展 `kind` 新增 `'review'` 与 `'media'`，增加 `stage`、`origin_role_id`、`mime_type`、`byte_length`、`encoding`（`utf8 | base64 | binary`）、`source_ref` 及 `(work_id, stage)` / `(work_id, source_ref, content_hash)` 索引。
- **二进制安全 CAS 与 SVG 纵深防护**：在 `@metis/work-core` 新增 `readCasBlobBinary`，支持非 UTF-8 二进制载荷（图片、PDF 等）按原字节读写并以 Base64 经协议回传；对 `image/svg+xml` 强制优先判定为 UTF-8 文本，绝不作为不受控二进制或危险内联 HTML 渲染。
- **写入瞬间实态阶段盖戳与 `kind` / `stage` 正交**：`artifact.kind`（表达「产物是什么」，如 `media` / `spec` / `proof` / `diff` / `review` / `note`）与 `artifact.stage`（表达「产生于哪个主线阶段」）严格正交。事项进入 `blocked` 时由内核在 `traits.blockedFromStage` 记录受阻前主线阶段（恢复主线时清除）；`recordArtifact` / `createArtifact` 在未显式传入 `stage` 时通过 `resolveMainlineStageForWork` 强制写入非空主线阶段（`blocked` 按 `blockedFromStage` 或近期 `work.status_changed` 回落 `'active'`，终态按近期主线阶段回落 `'done'`）；`WorkArtifactBridge` 不再以 `shaping` 阶段覆写产物 `kind`，前后端均严禁按角色或文件类型反向猜测阶段。
- **双产物仓自动镜像（`WorkArtifactBridge`）**：监听 `MetisFileArtifactStore.onArtifactSaved` 并在回合结束时执行幂等兜底同步，将绑定事项的主会话与委派子会话产物按 `(workId, sourceRef, contentHash)` 去重镜像入 Work 账本并盖戳当前实际主线阶段（`review` 类型严格限定仅允许 `originRoleId === 'reviewer'` 产出），并在执行完成时自动收割 Git Diff（`diff`）与真实结构化验证证据（`proof`）。

### 4. 机器自发依赖引擎、双向拆解护栏与子任务快速通道

在 5 条内核护栏与 6 类机器触发器之间建立可审计、可一键纠偏的自发依赖闭环（`packages/work-core/src/guards/fork-bomb.ts`、`packages/agent-server/src/work-auto-deps.ts`）：

- **扩展 `work_signal` 动词且守住 `< 2 KiB` MCP 预算**：在既有 4 动词结构不变的前提下，为 `work_signal` 增补 5 个结构化信号操作（`stage_ready`、`needs_input`、`propose_split`、`report_blocker`、`report_artifact`，合计 10 个 `op`）。实测 `@metis/work-core` `JSON.stringify({ tools })` 完整 4 动词 **`1,726 B`（`1.69 KiB`）**、只读 3 动词 **`1,292 B`（`1.26 KiB`）**；ACP shim 裸数组精确对应 **`1,716 B`** / **`1,282 B`**，仍严格低于 `2,048 B`（`2 KiB`）目标与 `2,560 B` 硬上限。
- **6 类机器自发依赖触发器（全部写入 `work_edges.source` 溯源）**：
  1. **S1 规划 DAG 物化（`source: 'planner'`）**：规划角色通过 `work_signal(propose_split)` 落盘经双向校验的 `traits.splitProposal`，人类经 `action: 'materialize_split'` 单事务物化父子 `parent_of` 与兄弟 `blocks` 边并将父 Epic 切入协调态（`active`）；
  2. **S2 入库语义依赖（`source: 'intake'`）**：CAS 守护（仅 `status === 'shaping'` 且 `revision` 匹配）的异步分类器识别 `depends_on`——置信度 `>= 0.85` 且无环时自动连 `blocks` 边，置信度 `[0.60, 0.85)` 时连非阻塞 `relates_to` 边并给出分拣提案，绝不冻结已在 `active` 推进的事项；
  3. **S3 0-Token 同仓文件热点串行（`source: 'hotspot'`）**：写任务派发前零 Token 提取 `anchors`、`expectedOutputs`、`livingSpec`/`summary` 与活跃检出 `git status --porcelain` 中的工作区相对路径；与同逻辑挂载下任一 `active` 事项存在 `>= 1` 重叠文件（且未在 `ignoredBlockers`、非祖先关系、无环）时自动加 `blocks` 边串行等待；
  4. **S4 运行期前置阻塞（`source: 'runtime'`）**：`work_signal(report_blocker)` 关联既有 `blockerWorkId` 或原子派生前置 `ready` 事项（遵守 `maxAutoDepth = 1` 与单 Run 配额），阻塞当前事项并触发前沿调度；
  5. **S4b 非阻塞跟进发现（`source: 'runtime'`）**：`work_signal(report_blocker, { nonBlocking: true })` 派生 `shaping` 新事项并以 `discovered_from` 弱边关联（单 Run 上限 `3`），不打断当前执行；
  6. **S5/S6 取代自迁移、弃用防僵尸与 1 键误阻塞豁免**：`supersedeWork` 单事务将非终态下游 `blocks` 边由 `old → B` 自动迁移为 `new → B`（`source: 'supersede'`，避环去重并解锁新就绪项）；`compost` 经 `notifyDownstreamOnCompost` 向受阻下游写入 `compostedBlockerNotice` 防静默僵尸阻塞；人类通过 `action: 'override_block'` 1 键移除误阻塞边、写入 `traits.ignoredBlockers` 防止 S2/S3/S4 重复添加、记录 `friction.recorded` 供双环演进学习，并在无其余阻塞时即时解锁回 `ready`。
- **5 条内核护栏与双向拆解边界**：
  - 保留防环、单 `Run` 派生配额（`3`）、全局就绪前沿上限（`12`）与原子粒度门，并将深度与扇出细化为**人工/机器双限**（人类 `maxDepth = 3` / `maxActiveChildren = 8`，机器自动拆解收紧至 **`maxAutoDepth = 1`** / **`maxAutoChildrenPerParent = 5`**）；
  - `validateDecompositionProposal` 同时守住**下界（防过度拆分）**（拒绝空提案、微动作、缺合法 `boundaryReason`（`cross_workspace | independent_deliverable | external_gate | multi_milestone`）、缺 `expectedOutputs`、超深/超扇出与提案内成环）与**上界（防单卡过胖）**（跨子系统、可并行切片 `>= 2` 或预计文件数 `> 10` 时发出 `WARN_OVERSIZED_SINGLE_CARD`）；
  - **子任务快速通道（Fast-Track）与父级自动汇总**：物化的 `plannedChild` 跳过 `shaping` 直入 `ready` 或 `blocked`；完成执行并通过独立机器审查或真实测试证明（且低/中风险、可逆、无高危确认摩擦）后由反应器自动推进 `review → done`、释放干净租约、解锁下游，并在所有子任务进入终态时自动将父 Epic 汇总推入 `review`；同时在入库侧提供 0-Token L0 智能标题提炼（超 `48` 字符或多句/多行时提取首句作标题并保留全文入 `livingSpec`，尊重用户锁定的规范）。

### 5. 三表面共享组件体系、对话内心流工作台与只读自证验收契约（退役 `WorkL3Drawer`）

在既有 Desktop 组件体系上原位演进，将「主对话内」「全局总览右侧抽屉」「事项聚焦主页」统一至同一套纯净原子组件（`WorkSharedSections.tsx`），消除盒中套盒、术语割裂与冗余抽屉：

- **只读机器自证验收契约（`acceptanceChecks`）与子事项（`children`）分家**：
  - `@metis/work-core`（`cards.ts` `deriveWorkAcceptanceChecks`）结合显式 `traits.acceptanceChecks` 与新鲜通过的 `proof`/`review` 产物，为 `work.acceptance[]` 诚实推导 `verified | attention | pending` 三态核验结论与证据链接（主观/视觉/人工确认条款自动归为 `attention`，不伪造机器通过，也不再强迫人类逐条手打复选框），经 `GlassBoxCard.l2.acceptanceChecks` 与 `WorkDetailResponse.acceptanceChecks` 下发；
  - 真实拆分的子 `Work`（`children`）独立渲染为 `WorkSubitemsSection`（由子卡自身状态机汇总，全完成自动折成 1 行），与只读验收契约 `WorkAcceptanceSection`（待关注项置顶、已自证项默认折为 1 行可展开摘要、悬停单条一键 `指出问题 →` 带入双向退回弹窗）彻底分家。
- **三表面统一共享原子组件与阶段自适应排序**：
  - 统一抽取 `WorkStageBar`（`thread | drawer | page` 三形态，承接 5 步主线轨、旁路/终态微标、自证摘要芯片与当前阶段情境动作含双向 `退回 ▾`）、`WorkSendBackModal`、`WorkInlineDecisionStrip`（扁平无嵌套单条内联横幅；`PendingEnvelopeCard` 回归独立待处理收件箱/总览定位，不再整块塞入抽屉与详情页）、`WorkAcceptanceSection`、`WorkStageArtifactsSection`（按 `artifact.stage` 原地分组手风琴：当前阶段默认展开、更早阶段各自收成 1 行，点选再读 L3 详情与安全图片预览，零阶段猜测）、`WorkSubitemsSection` 与 `WorkSpecSection`（统一称呼 `方案说明` / `阶段产物` / `子事项` / `验收标准`）；
  - `WorkStageDrawer`（重构自 `WorkGlassCard.tsx`，彻底退役 `WorkL3Drawer`）与 `WorkItemHomeView`（响应式双栏页，顶部以 `WorkStageBar(variant="page")` 取代旧状态 `<select>`，手工流转收纳于 `···`）共用 `getStageSectionOrder` 阶段优先级：`review` 优先 `验收标准 → 阶段产物 → 子事项 → 方案说明`，`shaping` 优先 `方案说明 → 阶段产物`，`ready/active/blocked` 优先 `子事项 → 阶段产物`，`done`/终态优先 `阶段产物 → 验收标准`。
- **对话内 `35px` 心流阶段条与互斥单一右侧停靠栏（`事项` | `文件与改动`）**：
  - 绑定了事项的顶层主对话（非子代理）在 `ThreadHeader` 正下方常驻 `35px` 单行 `WorkStageBar(variant="thread")`，在对话内即可查看阶段、确认通过、发起双分流退回或一键滑出右侧事项抽屉；
  - 对话画布右侧采用单一互斥停靠槽（`410px` 标准 / `540px` 展宽），顶部以 `事项`（复用 `WorkStageDrawer`）| `文件与改动`（复用 `InspectorPane`）双标签互斥切换，窄视口（`<= 1080px`）自动转为浮层抽屉，绝不同时并开两块右栏挤压聊天区。
- **实时事件流接入、Autopilot 总闸与全表面能力对齐**：
  - `WorkLedgerView` 接入 `GET /api/metis/work/stream`（`useWorkStream`），顶栏提供 `Autopilot` 暂停/恢复状态胶囊与 **`列表 | 看板 | 图谱 | 透镜`** 四视图切换（默认着陆高密可扫视的 `列表`，支持 6 列冷热分层 `看板`、交互式 SVG DAG `图谱` 与三套用户态 `透镜`）；
  - `QuickSummonBar` 的 `记一笔` 支持图片附件（乐观落盘后以 `kind: 'media'`、`encoding: 'base64'` 存入该事项 CAS）；`派后台` 以 `supportsIsolatedCheckout` 门控隔离环境开关并发送 VCS 无关 `isolation: 'isolated' | 'in_place'`；`WorkItemHomeView` 右侧信息栏集中承载主对话与子代理树、逻辑目录与 `execution_leases` 状态、带 `source` 溯源标注的依赖邻域图与审计轨迹；`Sidebar` 在展开工作区下保留可折叠的 **`隔离环境`** 分组与 `活跃事项`、`独立对话` 共存。

## 影响与权衡

- **正面收益**：
  - 完整打通「会话实时事件 → 6 路停机分流 → 多模态产物同步 → 独立只读审查与限次返工 → 机器自发依赖与前沿自动推进 → 宏观/微观实时工作台」自驱闭环，同时保持人工拍板与 1 键纠偏的最终主权；
  - 逻辑工作区挂载与 1:N `ExecutionLease` 解耦消除了只读角色误建 Worktree 与路径污染，并为未来扩展其他 VCS 隔离驱动预留零破坏边界；
  - 双向拆解护栏与子任务快速通道在防止「无限拆分爆炸」与「巨无霸单卡」之间取得可量化平衡，全链路仍将 4 动词 MCP 预算稳控在 `1.7 KiB` 级别。
- **代价与约束**：
  - `WorkLifecycleReactor`、`WorkLeaseCoordinator`、`WorkArtifactBridge` 与 `work-auto-deps` 引入了更丰富的宿主机内协作状态（会话事件游标、审计去重快照、单飞调度锁），需依赖高覆盖率的确定性注入时钟/定时器单测锁死并发与边界条件；
  - Schema v4 迁移重建 `artifacts` 表以放宽 `kind` 约束并补充多模态列，在包含大量历史制品的账本首次打开时会执行一次事务内迁移与 FTS5 重建（存量低版本进程打开 v4 库时由 `ERR_SCHEMA_TOO_NEW` fail-closed 保护）；
  - 本期不实现 SVN/Review Board 驱动，非 Git 普通目录仅支持原地读写租约（`isolationKind: 'none'`），若需隔离检出仍须在后续阶段按 `WorkspacePort` 契约插拔对应驱动。

## 修订注记（2026-12-27：执行上下文注入、角色重塑、自动验收闭环与 Tool Call 统一收口）

在真实多项目连续运行验证后，对上述实现做以下不破坏 Schema v4 与 8 态状态机的架构收口：

1. **三层正交提示词与统一执行上下文注入取代静态 System Prompt 承载 Work**：
   - 将易变的 Work 上下文彻底移出 `composeMetisPromptStack`、AGY `compileRole` 与 DSH `getPromptSections`，System Prompt 仅保留核心不可变身份、权限硬边界与精简角色定义；领域规范沉淀至 Skills；
   - 新增经 `MetisHostRuntime.sendPrompt` / `sendSystemExecutionTurn` 汇流的 DSH & ACP 同构执行上下文注入通道（`<METIS_EXECUTION_CONTEXT kind="work_snapshot|work_transition|work_delta|review_feedback|missing_outputs_nudge">` + 人类轮次外层 `<USER_MESSAGE>` 边界），支持 `POST /api/metis/sessions` 携带 `workId` 原子预绑定、跨重启游标恢复、零用户聊天气泡 XML 泄漏，以及内嵌于 `35px` `WorkStageBar(variant="thread")` 的 `WorkContextCapsule` / `WorkContextPopover` 透明可检视面板（经 `GET /api/metis/work/item?includeContextPreview=1` 按需拉取原文）。
2. **角色定位重塑与 Work 绑定会话结构化排除 `reviewer` 委派**：
   - 精简 5 内置角色 System Prompt，`planner.delegation.allow` 收敛为 `['explorer']`，`explorer` 可直接主理只读调研类 `active` 事项；
   - 在 `prompt-stack.ts` 编译 `<DELEGATION_ROSTER>` 与 `MetisDelegationService` 校验委派目标时，凡当前会话已绑定至 Work 事项，程序层直接**结构化排除审查类角色**（`runtime.workRole === 'audit' || id === 'reviewer'`），让独立验收完全由反应器自动闭环主导，同时保留非 Work 独立会话按需委派 `reviewer` 的能力。
3. **主线流转收敛、`QuickSummonBar` 二段起点与统一阶段交接**：
   - `QuickSummonBar`「派后台」移除「直接执行」与隔离分支开关，收敛为 **`先出方案`（默认，`planner → shaping`）** 与 **`只读调研`（`explorer → active`）**，消除 `planFirst × roleId` 死锁；隔离分支迁至 `shaping/ready → active` 的显式阶段交接入口；
   - 以 `resolveWorkStagePrimaryAction` 统一 `WorkStageBar`、`WorkInlineDecisionStrip`、`WorkStageDrawer` 与 `WorkItemHomeView` 的阶段交接动作，修复只读会话遮蔽执行交接入口问题；解耦显式角色补充对话 **`+ 新建对话 · <推荐角色> ▾`**（动态读取节点全量角色目录），全端统一消费 `@metis/protocol` `METIS_BUILTIN_ROLE_LABELS` 兜底词表，并将总览 `Autopilot` 胶囊升级为含中性空心点 **`默认人工把关`** 的诚实四态。
4. **执行 ↔ 验收自动乒乓闭环、全量合格事项自动通过与 `in_place` Diff 归属过滤**：
   - 严控 `active → review` 门控：`observe`/`off` 下仅显式 `stage_ready(review)` 或人工提交才进入验收（杜绝讨论轮次误推）；`explorer` 调研事项支持显式 `stage_ready(review)` 跳过 Diff 直接入审；
   - 独立 `reviewer` 审查、返工（上限提升至 `DEFAULT_MAX_AUTO_REWORK = 3`）与缺产出追问统一走 `sendSystemExecutionTurn` 注入系统执行上下文（零伪造人类消息）；独立 `reviewer` 给出 `approved` 且满足预期产出与安全护栏时，**面向全部合格事项自动流转 `review → done`**；
   - `in_place` 共享目录引入运行起点 `InPlaceGitBaselineSnapshot` 与主/子会话触达路径归属过滤，彻底隔离并发事项脏树串扰。
5. **可扩展能力驱动的扁平 4 动词 Work Tool Call 单一事实源**：
   - `packages/work-core/src/mcp/tools.ts` 成为 ACP Shim 与 DSH `@metis/agent-base` 的唯一 Schema 事实源，以开放策略 `WorkToolPolicySpec` 按任意内置或自定义角色的能力/沙箱/`workRole` 动态生成裁剪 Schema（不写死闭集 5 角色），统一字节预算计量 `measureWorkMcpToolsBytes` 严守 `<= 2,560 B` 硬上限；
   - 将 `work_signal` 移出 DSH 写审批组，退役全部 V1 僵尸 `op`，拍平 `data`/`payload` 黑盒，收敛为 6 个扁平 V2 信号（含 `report_artifact` 单事务真落盘 CAS 与 `planner` `shaping` 回写 `update_spec`），并同步升级桌面端 `ToolCallCards` 语义化中文轨迹动词。
