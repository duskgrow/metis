# Metis Work OS（跨会话、跨项目、跨引擎工作操作系统）

**Metis Work OS** 是内建在 Metis 多主机套件（Desktop、TUI、Mobile、Server、Hub）中的旗舰级共享能力，统一承接软件工程（Code）、项目规划（Project）、人生管理（Life）与持续学习（Learning）四类长期工作推进。它并非独立分发的产品或外部二进制，而是通过唯一 CLI 入口 `metis work`、极轻本地 MCP 服务与 `/api/metis/work/*` 服务端接口无缝融入 Metis 全端体验。

相关核心架构决策详见 [ADR 0006（单一状态根）](./decisions/0006-single-state-root-metis-home.md)、[ADR 0008（多引擎 ACP 运行时）](./decisions/0008-multi-engine-acp-runtime.md)、[ADR 0011（统一宿主运行时契约）](./decisions/0011-unified-host-runtime-and-event-contract.md)、[ADR 0012（Metis Work OS 微内核架构）](./decisions/0012-metis-work-os-kernel.md)、[ADR 0013（三层角色编排）](./decisions/0013-three-tier-role-orchestration-and-incremental-overrides.md)、[ADR 0015（Chief v2 与 Work OS 控制面重构）](./decisions/0015-metis-chief-v2-work-os-control-plane.md)、[ADR 0016（Work OS v2 自驱引擎与宏观/微观工作台）](./decisions/0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)、[ADR 0017（Work OS v2.1 角色原型、渐进交付与单飞合流）](./decisions/0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md) 与 [ADR 0019（`METIS_HOME` 虚拟制品仓、交付即编译门禁与四层双轨契约）](./decisions/0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md)。

---

## 1. 能力边界与单会话原语的互补关系

Metis 底层组合的 DeepSeek Harness 运行时与各外部智能体引擎已具备单会话内的执行原语。Metis Work OS 与这些原语严格正交互补，只承接**跨会话、跨项目、跨引擎的长期意图追踪、现实对账与人类注意力保护**：

| 原语层次 | 典型能力 | 职责边界 |
| --- | --- | --- |
| **单会话内步骤与续航** | `todo_write`、`dsh-goal`（`/goal`）、`dsh-agent-team`、`dsh-schedule` | 服务单次会话内的细粒度步骤拆解、单树子代理协同与周期提醒；随单次执行上下文演进 |
| **宿主会话与工作区基础** | `dsh-workspace`、统一会话历史与检索 | 管理目录注册、会话流与工作树 diff，作为 Work 延迟挂载与证据回查的基础设施 |
| **跨会话 Work OS（本文）** | **`Work`（`wrk_`）**、`Run`（`run_`）、`Artifact`（`art_`）、`Event`（`evt_`） | 持久化工作意图、跨项目依赖/冲突图谱、多引擎短窗接力、现实锚点保鲜、玻璃箱决策卡与人机权责边界 |

顶层持久本体统一命名为 **`Work`**（前缀 `wrk_`），彻底避开多引擎生态中 `task`（子代理委派 / 单会话 Todo / 团队 DAG）与 `goal`（单会话续航驱动）的命名碰撞。

---

## 2. 单一状态根与零依赖微内核分层

### 2.1 零侵入单一状态根

所有 Work OS 持久化状态严格收敛于 `$METIS_HOME/work/`（测试与开发支持参数注入独立状态根，遵守 [ADR 0006](./decisions/0006-single-state-root-metis-home.md)），绝不向用户的代码仓库或文档目录写入配置或隐藏文件：

```text
$METIS_HOME/work/
├── ledger.sqlite               # 单一薄真相账本（SQLite Schema v5，WAL + FTS5 trigram）
├── artifacts/<sha256[0..2]>/<sha256>  # 不可变二进制安全内容寻址制品仓（CAS）
├── sidecar/                    # engine_reuse 瞬态只读便签问答隔离目录（0o700，零工具硬沙箱）
└── scratch/                    # 零工作区正式 Work Run（shaping / plan_review / learning / life）执行隔离目录
```

- **写事务、Schema v5 无损迁移与跨版本保护**：外层写操作采用 `BEGIN IMMEDIATE`，嵌套调用自动升级为 `SAVEPOINT`；打开既有数据库前先执行只读 `schema_migrations` 预检（`?immutable=1` + 必要时 WAL 感知检查），当磁盘库 `MAX(version) > 5` 时零副作用抛出 `ERR_SCHEMA_TOO_NEW`，防止低版本进程误打开并破坏高版本 WAL。在 [ADR 0015](./decisions/0015-metis-chief-v2-work-os-control-plane.md)（Schema v3）与 [ADR 0016](./decisions/0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)（Schema v4：新增 `execution_leases` 表、重建多模态 `artifacts` 表及 `artifacts_fts`、增量扩列 `runs` / `works` / `work_edges`）之上，**Schema v5（`SCHEMA_VERSION = 5`）** 在事务外显式关闭外键检查（`PRAGMA foreign_keys = OFF;`）并配合 `BEGIN IMMEDIATE` 与 `PRAGMA foreign_key_check` + `finally { PRAGMA foreign_keys = ON; }` 执行 `works` 表无损重建与 `works_fts` 触发器重装，扩展 `works.status` 约束纳入一等状态 **`plan_review`**（方案评审），确保 `work_edges`、`runs`、`artifacts`、`subscriptions`、`sidecar_threads`、`execution_leases` 六张外键关联子表零级联误删。
- **中英文全量召回**：全文检索对 `>= 3` 字符词元走 FTS5 `trigram` + BM25 排序，对 `< 3` 字符短词（例如中文二字词 `"学习"`、`"内存"`）自动回退参数化转义 `LIKE` 检索，避免 trigram 短词静默漏召。

### 2.2 `@metis/work-core` 零依赖隔离边界

微内核实现在 `packages/work-core`（`@metis/work-core`），运行依赖严格为空（仅依赖 `.node-version` 锁定的 Node.js 内置模块与 `node:sqlite`），禁止反向依赖 `@deepseek-ai/*`、`@agentclientprotocol/*` 或任何第三方库，也不声明独立 `bin` 字段；该隔离边界由 `pnpm run verify:contract` 中的 `scanWorkCoreIsolation()` 持续强制门禁（[ADR 0002](./decisions/0002-compose-upstream-runtime-without-forking.md)、[ADR 0012](./decisions/0012-metis-work-os-kernel.md)）。

---

## 3. 微内核四大核心机制

### 3.1 Ledger（单一薄真相账本）

- **4 个正交核心对象 + 1:N 执行租约**：
  - `Work`（`wrk_`）：持久工作意图、验收准则（`acceptance`）、预期产出（`expectedOutputs`）、体量分级（`sizingTier`：`atomic | milestone | epic`）、现实锚点（`anchors`）、活规范（`livingSpec`）、稳定逻辑工作区挂载（`workspaceMountId`）与扩展属性（`traits`）。
  - `Run`（`run_`）：易逝执行尝试（`execute` / `ask` / `audit` / `router` / `hygiene`），记录执行器标识、绑定租约（`leaseId`）、所属阶段（`stage`）、停机原因（`stopReason`）、上下文水位与未读输入偏移。
  - `ExecutionLease`（`lse_`）：挂接在逻辑 `WorkspaceMount` 下的 1:N 物理执行租约（`isolationKind`: `none | git_worktree | vcs_checkout | copy_on_write`、`access`: `read_only | read_write`、`status`: `active | released | orphaned`、`checkoutPath` / `baseRef` / `refName`）。
  - `Artifact`（`art_`）：指向二进制安全 CAS 不可变载荷的结构化与多模态制品（`diff` / `decision` / `lesson` / `spec` / `proof` / `digest` / `note` / `review` / `media`），自带经单行去噪规范化（`<= 100` 字符）的 `l1Summary`、承载全阶段五类渐进交付信封（`spec_brief_v1/v2` / `delivery_brief_v1/v2` / `review_brief_v1/v2` / `research_brief_v1` / `decision_brief_v1`，含 `algedonicAlerts` 痛觉旁路）的 `l2Detail`、`stage`、`originRoleId`、`mimeType` / `byteLength` / `encoding` / `sourceRef`（规范为 `metis://work/<workId>/artifact/<artId>` 虚拟 URI，保留逻辑槽位 `path`）、依赖锚点（`depAnchors`）与新鲜度（`fresh` / `stale` / `superseded`）。其中 `kind`（产物类别）与 `stage`（产生所属主线阶段）严格正交：写入时内核通过 `resolveMainlineStageForWork` 强制盖戳非空主线阶段（`blocked` 态由内核自动维护的 `traits.blockedFromStage` 或近期 `work.status_changed` 回落 `'active'`，终态回落最近主线阶段或 `'done'`），读侧绝不按角色或文件类型猜测阶段。
  - `Event`（`evt_`）：数据库触发器硬保障只追加、不可改删的全局因果事件日志。
- **4 条骨干边 + 2 条弱溯源边（全部带 `source` 溯源）**：`parent_of`、`blocks`（强防环 DAG）、`supersedes`、`contradicts`，以及弱关联边 `discovered_from`、`relates_to`；每条边显式标注 `source`（`human | planner | intake | hotspot | runtime | supersede | system`）。
- **一等节律字段 `cadence`**：`once`（一次性交付）、`recurring`（生活与运维周期稳态）、`decaying`（学习与知识保鲜 FSRS v4.5 遗忘曲线），四域业务属性全部放在 `traits` 与用户态 Lens 中，不污染内核表结构。
- **9 态状态机（6 步主线 + 3 旁路/终态）与正交 `liveExecution` / `stopReason`**：DAG 主状态升级为 **`shaping ⇄ plan_review → ready → active / blocked ⇄ review → done / superseded / composted`**，其中新增一等状态 **`plan_review`（方案评审）** 承接独立只读 `reviewer` 规格盲审、至多 `2` 轮原地纯技术修补（不回 `shaping` 横跳）与人类批准定稿；非人类 `actor` 严禁直接从 `shaping` / `plan_review` 跨入 `ready` / `active`（内核强阻并返回 `ERR_GUARD_OVERRIDE_FORBIDDEN`）；上游终结后自动解锁满足全部前置条件的下游 `blocked` 工作；实时运行态通过正交 `WorkLiveExecution`（`idle | queued | running | discussing | waiting_human | needs_input | auditing | awaiting_human | integrating | awaiting_landing | merge_conflict | paused | stalled | failed`）与 `WorkStopReason`（含 `awaiting_landing`、`merge_conflict`）表达，确保交互式权限审批、提问与主干合流等待均不污染 DAG `blocked` 状态。

### 3.2 Router & Scheduler（确定性调度与全员短窗接力）

- **L0 / L1 / L2 三级算力门控与可插拔 `FastDecisionPort`**：
  - **L0（确定性内核，0 ms，零模型配置 100% 可用）**：处理交互式因果图谱、前沿打分、依赖解锁、护栏检查、统一待拍板队列与宿主写/事件总线；
  - **L1（`FastDecisionPort` 快语义层，`< 300–800 ms`，可选）**：拆分为独立可配（支持 `sharedProfile` 单配共享）的双槽——`L1-Decision` 默认 `off`（支持 `off | local | fast_cloud | engine_reuse`，仅产出有界 JSON 槽位建议与入库后异步分拣提案，硬超时自动降级 L0）、`L1-Ask` 默认 `engine_reuse`（支持 `engine_reuse | fast_cloud | local | off`，服务隔离便签问答）；配置落盘于 `$METIS_HOME/host/fast-model.json`（`0o600`，零明文密钥），OpenAI 兼容 HTTP/SSE 路径强制 `redirect: 'error'` 与 DNS/IP/宿主端口 SSRF 防护，`engine_reuse` 强制落于 `$METIS_HOME/work/sidecar` 并施加 `origin: 'sidecar'` 零工具只读硬沙箱与 `finally` 物理销毁；
  - **L2（深编排执行层）**：由内置 DSH 与外部 ACP 多引擎承接 Worktree 隔离的深度工程执行与审查；角色体系统一收口为 5 个引擎中立的核心原型 `dispatch.archetype`（`orchestrator` / `planner` / `worker` / `explorer` / `reviewer`，无损向后兼容存量 `dispatch.category` 与 `runtime.workRole`），并提供引擎无关的专员创建模板（`worker-fast` / `worker-deep` / `worker-ui` / `explorer-web`）与按原型分组的 `<DELEGATION_ROSTER>`（内核 `resolveRoleForWorkKind('router' | 'coordinator' | 'classifier')` fail-closed 收敛至只读 `explorer`）。
- **全员状态重建短窗接力、Tangle 执行契约与盲审上下文剥离**：`router`、`worker`（`execute`）与只读 `qa`（`ask`）均不在长会话中无限压缩历史，而是在上下文触及低水位时落盘结构化产物与状态，开启全新空窗并由确定性编译器从 SQLite 拼装约 `2.8–4.0 KiB` 启动快照——其中 `compileSessionWorkContext` 从新鲜 `spec_brief_v2` 编织 Tangle `[EXECUTION_CONTRACT]`（`<= 680 B`，盲审 `reviewer` 仅投影不变量 `invariants`），并将 `[LIVING_SPEC]` 瘦身至 `<= 720 B` 且保留显式 `L3 spec: work_recall(op="artifact", targetId="...", layer="l3", maxBytes=32768)` 分页召回指针；头部透传 `sizing=<tier>` 并按 `sizingTier`（`atomic | milestone | epic`）适配阶段指引；为 `reviewer` 原型编译上下文时强制剥离执行者自述（`handoffSummary`、`traits.lastStageReady` 与非客观叙事类 `note`/`digest`/`lesson`/`decision` 制品），实现去自辩盲审（[ADR 0017](./decisions/0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md)、[ADR 0019](./decisions/0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md)）。
- **Session-to-Work 自驱反应器（`WorkLifecycleReactor`）、L0 立项/审前双预检、执行↔验收自动化乒乓闭环、单飞合流 Refinery 与 `in_place` 归属守卫（[ADR 0016](./decisions/0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)、[ADR 0017](./decisions/0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md)、[ADR 0019](./decisions/0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md)）**：
  - **6 类停机分流、`shaping` L0 预检与 `observe` 讨论轮次防误推**：被动订阅宿主 `SessionEventBus`（逐会话串行队列 + 事件游标水位），会话停机回 `idle` 时按确定性优先级分流——① 显式阻塞/安灯（`blocked_external` → `blocked` / `stalled`）；② 显式 `needs_input` 信号（`paused` / `needs_input`）；③ 用户暂停/取消（`paused` / `user_paused`）；④ 助手末轮隐式提问线索（`paused` / `needs_input`，绝不误判为 `review`）；⑤ `shaping` / `plan_review` 阶段收敛——调用 `stage_ready(plan_review)`（兼容旧 `targetStage="ready"` 自动归一）或在 `plan_review` 修补轮完成时，由 0-Token `runDeterministicShapingPreGate` 校验非 `atomic` 事项是否具备完整新鲜 `spec_brief_v2`（架构图、取舍、契约切片与验收准则且零 `.metis/**` 路径），缺项时触发有界 `<= 1` 轮 `<METIS_EXECUTION_CONTEXT kind="shaping_contract_nudge">` 自愈（对话态破损 Mermaid 亦享有界 `<= 1` 轮自愈，新人类发言或 `redirect` 清零计数），完备后流转/复审 `plan_review` 并持久盖戳 `traits.lastStageReady`；⑥ `active` 交付门控——非调研只读角色（`planner` / `reviewer`）与未发 `stage_ready(review)` 的 `explorer` 停机绝不推进 `review` 或收割 Diff；主理只读调研事项的 `explorer` 显式调用 `stage_ready(review)` 时跳过 Git Diff 收割并携 `report_artifact` 调研产物直接进入 `review`；写角色在 `expectedOutputs` 缺项（支持匹配 `metis://` URI、逻辑槽位与相对路径）时经 `hostRuntime.sendSystemExecutionTurn` 注入 `<METIS_EXECUTION_CONTEXT kind="missing_outputs_nudge">` 至多追问 `1` 次（零伪造人类消息）；隔离 `git_worktree` 事项在入审前自动固化审前检查点提交；`autonomy === 'auto'` 须具备真实交付证据（`stage_ready` / 预期产出齐备 / 写工具或归属非空 Diff），而默认 `observe` 与 `off` 仅在显式发出 `stage_ready(review)` 或人类点击「提交验收」时推进 `review`，彻底杜绝普通讨论/排查轮次误推验收。会话出错区分 `quota_exceeded` 与 `error`，连续失败达 `3` 次自动触发 L3 安灯并转为 `blocked`；事项弃用（`compost` / `supersede`）时强停子会话与主会话并回收全部活跃租约。
  - **`in_place` Git 三层防误提落库门禁与全周期路径归因**：共享原地目录（`isolationKind === 'none'`）启动写 `Run` 时采集不可变的 `initialBaselineSnapshot`（`HEAD` 与全仓脏文件指纹），跨中间轮次与返工轮次在租约元数据中持续累积 `touchedPaths` / `ranShellExec`，并在入审时锁定 `runEndDirtyFingerprints`；收割 Diff 与自动落库严禁静默丢弃未提交改动直接标 `done`——经按 `mountId` 单飞串行的 `WorkIntegrationQueue` 依次走三层门禁：① **Tier 0 五重硬锁 0-Token 自动隔离提交**（严格白名单、审阅期指纹锁、运行前基线干净锁、零跨事项重叠/盲伙伴校验、安全卫生与 Conventional Commit 门禁全过，经临时 `GIT_INDEX_FILE` + `:(literal)` pathspec 仅提交本事项归属文件并记录 `mergeCommitSha` 后流转 `done`）；② **Tier 1 有界 1 轮归因与清脏**（存在未声明 Shell 脏改动或未归因共享脏树时以 `<METIS_EXECUTION_CONTEXT kind="in_place_attribution">` 唤醒原 `orchestrator` 清理临时文件并上报 `delivery_brief_v1`，审阅后触发且交付指纹未变时复用既有独立审查结论）；③ **Tier 2 智能预选确认**（混改、漂移、安全拦截、缺失安全锁或状态抓取失败时保持 `review` 与活跃写租约，写入 `traits.awaitingLanding` (`mode: 'in_place_commit'`) 预选纯净文件并置顶争议芯片，待人类勾选 `commitPaths` 提交（空集/失败抛 HTTP `409`）或显式 `commitInPlace: false` 不提交完成）。
  - **L0 零 Token 审前硬门禁、盲审自动验收、`atomic` 快速通道与单飞合流 Refinery**：进入 `review` 后先执行确定性 `runDeterministicReviewPreGate`（检查缺失 `expectedOutputs`、Diff 残余冲突标记 `<<<<<<<`/`=======`/`>>>>>>>`、最新新鲜验证证明 `proof` 含失败项），命中硬缺陷时以 0 审查 Token 直接经 `review_feedback` 退回 `active` 修复（派发失败时自动回滚至 `review / awaiting_human`）；通过 L0 门禁后，若 `sizingTier === 'atomic'` 且具备显式通过的验证证明、改动文件 `<= 5` 且满足安全护栏，则走微改快速通道直接结算；否则按 `snapshotKey`（`${execRunId}:${diffHash}:${refName}`）去重并经 `sendSystemExecutionTurn` 拉起盲审独立只读 `reviewer`（`archetype === 'reviewer'`、独立 `runId`、`reviewerSessionId !== workerSessionId`），并完整保留其上报的 `review_brief_v1` 结构化信封；结论为 `changes_requested` 且未达上限（`DEFAULT_MAX_AUTO_REWORK = 3`）且 `autonomy !== 'off'` 时自动回流 `active` 注入 `<METIS_EXECUTION_CONTEXT kind="review_feedback">` 修复重验；结论为 `approved` 且预期产出齐备、满足安全护栏且 `autonomy !== 'off'`（或人类触发 `approve` / `land_integration`）时，面向隔离 `git_worktree` 事项进入宿主按逻辑挂载单飞串行化的 **`WorkIntegrationQueue`**（隔离目录先执行 `squashAndRebaseOntoTarget`——若相对 `targetBranch` 已零净改动 `prep.empty` 则直接短路跳过契约漂移校验与快进，清空旧 `integrationConflict` 并流转 `done` 清理托管 Worktree；存在净改动时执行 0-Token `detectSharedContractDrift` 契约漂移感知与 fail-closed 增量类型校验，其中 `verifyContractDrift` 经 `ProjectEnvResolver` 融合 `MetisEnvSettings.shell` 与 Nix Profile 兜底 `PATH` 并在托管 Worktree 未激活 `direnv` 时回退继承主仓 `repoRoot` 项目环境（剥离 `DIRENV_*`/`PWD` 后于 `checkoutPath` 执行）→ 主仓工作树脏文件重叠与跨 Worktree 检出守卫，命中转 `awaiting_landing` 保护用户现场 → `fastForwardTargetBranch` 快进落主干；冲突或契约漂移校验失败时先干净 `git rebase --abort` 并在 `<= 2` 次上限内经 `<METIS_EXECUTION_CONTEXT kind="integration_rebase">` 唤醒原 `orchestrator` 在隔离分支自愈重测，超限停 `merge_conflict`；成功合入后先经 `detachCheckoutSessions` 取消/归档绑定会话释放句柄并重锚策略，再通过 `removeWorktree({ force: false, deleteBranch: true })` 清理干净托管 Worktree 与分支）；仅非 Git 挂载或零脏改动的 `in_place` 事项执行 0-Op 透传直接流转 `done`、解锁下游并触发父级汇总。
  - **单一顶层主会话锚定与双向 `redirect` 闭环**：服务端 `resolvePrimaryTopLevelSessionId` 与客户端共用顶层主会话解析逻辑——严格排除 `origin === 'subagent' | 'sidecar'` 与已归档会话，优先选择 `orchestrator` 主控对话（仅绑定子代理时沿 `parentSessionId` 防环上溯至最近顶层主会话），确保子代理绝不顶替事项的主入口。人工发起 `redirect` 时显式双分流：`toStatus: 'active'`（**退回修改**）清除 `traits.discussing` 并切回执行；`toStatus: 'shaping'`（**重议方案**）写入 `traits.discussing = true` 暂停 Autopilot 派发与 `shaping` 阶段 `stage_ready` 自动推进；携带意见（及可选触发退回的验收标准 `criterion`）且未关闭 `dispatchFollowup` 时，自动向该事项顶层主会话发送结构化反馈消息并在响应中返回 `deliveredToSessionId` / `followupError`。
  - **立项方案评审门禁（`shaping ⇄ plan_review` 三子态闭环与共识回流）**：`shaping` 专属于 `planner` ⇄ 人类多轮沟通对齐，期间绝不触发 `reviewer`；当 `planner` 发出 `work_signal(op="stage_ready", targetStage="plan_review")`（兼容旧 `targetStage="ready"` 自动归一为 `plan_review`）且通过 `T=0`（`spec_brief_v2` 落盘编译校验，覆盖 `shaping | plan_review | ready`）与 `T=1` 0-Token `runDeterministicShapingPreGate` 预检（缺项时原位注入 `shaping_contract_nudge` 至多自愈 1 次）后，自动流转至一等状态 **`plan_review`** 并拉起独立只读 `reviewer`（`auditing` 子态，按规格快照键 `spec:<specHash>:<acceptanceHash>:<outputsHash>` 去重，未绑目录时隔离运行于 `$METIS_HOME/work/scratch`）。若审查指出纯客观技术硬伤（`verdict: "changes_requested"`，完整解析 `review_brief_v1/v2` 结构化 `findings`），在 `plan_review` 内保持不退回 `shaping`，于 **`<= 2` 轮上限**（`DEFAULT_MAX_SPEC_AUTO_REWORK = 2`）内以 `running` 子态唤醒原 `planner` 修补规格并在复跑 `runDeterministicShapingPreGate` 通过后自动重审；一旦修补/审查触及已谈妥需求共识（`needs_input`、隐式提问、`verdict: "ambiguous"`、人类在规划会话发新消息、人类编辑 `livingSpec` 或显式 `redirect -> shaping`），即刻中止在跑规格审查并退回 `shaping` 重议（清零 `specAutoReworkCount`）。规格盲审通过（`approved`）或修补达 2 轮上限后停靠于 `plan_review (awaiting_human)` 等待人类批准定稿（含可选目录绑定与工作区隔离偏好），**绝不自动跨入 `ready` 或 `active`**；且 `plan_review` 规格审查制品（`stage: 'plan_review'` / `reviewPhase: 'plan_review'`）与 `review` 交付验收制品（`stage: 'review'` / `reviewPhase: 'delivery_review'`）严格阶段隔离，规格审查通过绝不抵消交付代码审查。
  - **独立 `reviewer` 会话永久归属与开库自愈**：废除 `handleAuditRunCompleted` 末尾的 `unbindSessionFromWork`，所有独立 `reviewer` 审查会话以 `ask_only` 永久归属对应事项，并支持从审查制品卡片一键直达完整审查对话；服务端与客户端主会话解析（`resolvePrimaryNonAuditWorkSessionId` / `resolvePrimaryTopLevelSession`）统一排除 `reviewer` 防止劫持常规主对话入口，且开库 `runBootRecovery`（含 `reconcileStaleRunsOnOpen`）自动自愈历史孤儿 `audit:reviewer:*` 归属并按 R1/R2 策略恢复中断的 `plan_review` 规格审查与修补会话。
  - **`ready` 缓冲池自动派发（`observe` & `auto`）与 Git 默认新建隔离 Worktree**：人类批准定稿进入 `ready` 后，无论事项为默认 `observe` 还是 `auto`（仅 `autonomy === 'off'` 或全局 `paused` 除外），`WorkLifecycleReactor` 单飞串行 `runAutopilotTick()` 均在并发槽位（`maxAutoConcurrency = 2`）、审阅背压、前置依赖与同仓文件热点锁约束下自动拉起调度，并在所有产出 `ready` 的动作/流转/挂载/开库恢复路径即时唤醒 `scheduleFrontierTick`；对尚未挂载目录的常规 `ready` 事项绝不盲猜首个已注册工作区，而是保持 `ready (waiting_human)` 等待补挂目录。面向 Git 逻辑挂载获取写租约时默认采用 `isolation: 'auto'`——除非用户显式选择 `in_place`（`traits.preferredIsolation === 'in_place'`），否则默认自动新建托管 `git_worktree` 隔离执行，非 Git `folder` 挂载自动优雅降级为 `in_place`。后台每 `15 min` 执行被动 Hygiene 心跳（磁盘无账本时跳过，不冷建空库），并通过 `GET / POST /api/metis/work/autopilot` 提供全局暂停/恢复总闸。
- **机械去权与隔离槽**：
  - `ask` / `audit` / `hygiene` 强制关闭工作区写权并从 MCP 工具面机械裁除 `work_mutate`；
  - 内置 `N+1` 并发槽位（保留独立人类优先槽），确保人类就地追问永不被后台任务饿死；
  - 线程订阅直通（`subscriptions`）、越界回流（`handback`）与事务型幂等 `Outbox` 保障消息零丢失。

### 3.3 Guards & Hygiene（双向拆解护栏、机器自发依赖引擎与双环演化）

- **5 条内核护栏与双向拆解边界**：
  - **防无限拆分护栏（人工/机器双限）**：最大父子深度（人工 `3` / 机器自动拆解 **`maxAutoDepth = 1`**）、单父节点活跃子节点扇出（人工 `8` / 机器 **`maxAutoChildrenPerParent = 5`**）、单 `Run` 派生配额 `3`、全局就绪前沿上限 `12`，辅以防环检查与「动作 ≠ Work」原子粒度门；人类显式 `override` 在同一写事务中记录审计与 `FrictionEvent`；
  - **双向拆解校验器（`validateDecompositionProposal`）**：下界拒绝空提案、微动作、缺失合法 `boundaryReason`（`cross_workspace | independent_deliverable | external_gate | multi_milestone`）、缺失 `expectedOutputs`、超深/超扇出与提案内成环；上界在跨子系统、可并行切片 `>= 2` 或预计文件数 `> 10`（`maxSingleCardFiles = 10`）时发出 `WARN_OVERSIZED_SINGLE_CARD` 提示；
  - **子任务快速通道（Fast-Track）与父级汇总**：经 `materialize_split` 物化的 `plannedChild` 跳过 `shaping` 直入 `ready` 或 `blocked`；执行通过独立机器审查或真实测试证明（且低/中风险、可逆、无确认摩擦）后由反应器自动推入 `done`、释放干净租约、解锁下游，所有子任务进入终态时自动将父 Epic 汇总至 `review`。
- **机器自发依赖引擎（6 类触发器，全量写入 `work_edges.source`）**：
  1. **S1 规划 DAG 物化（`planner`）**：`work_signal(propose_split)` 落盘 `traits.splitProposal`，人工确认 `action: 'materialize_split'` 后单事务物化子任务、`parent_of` 与兄弟 `blocks` 边并将父项切入协调态；
  2. **S2 入库语义依赖（`intake`）**：CAS 守护（仅 `shaping` 且 `revision` 匹配）的异步分类器识别 `depends_on`——置信度 `>= 0.85` 无环时自动连 `blocks` 边，置信度 `[0.60, 0.85)` 时连非阻塞 `relates_to` 边并附分拣提案；
  3. **S3 0-Token 同仓文件热点串行（`hotspot`）**：派发前零 Token 比对候选与同逻辑挂载下 `active` 事项的 `anchors`、`expectedOutputs`、`livingSpec`/`summary` 及活跃检出 `git status --porcelain` 相对路径，存在 `>= 1` 重叠文件（且未在 `ignoredBlockers`、非祖先、无环）即加 `blocks` 边自动串行防冲突；
  4. **S4 运行期前置阻塞（`runtime`）**：`work_signal(report_blocker)` 关联既有阻塞项或原子派生 `ready` 前置项（受 `maxAutoDepth = 1` 与单 Run 配额约束），挂起当前项并调度前置项；
  5. **S4b 非阻塞发现（`runtime`）**：`work_signal(report_blocker, { nonBlocking: true })` 派生 `shaping` 新事项并以 `discovered_from` 弱边关联（单 Run 上限 `3`），不阻塞当前运行；
  6. **S5/S6 取代自迁移、弃用防僵尸与 1 键误阻塞豁免**：`supersedeWork` 单事务将非终态下游 `blocks` 边自 `old → B` 自动迁移至 `new → B`（`source: 'supersede'`，避环去重）；`compost` 向受阻下游写入 `compostedBlockerNotice` 防僵尸阻塞；人类通过 `action: 'override_block'` 1 键移除误阻塞边、写入 `traits.ignoredBlockers` 防止重复添加、记录 `friction.recorded` 供双环学习并在无剩余阻塞时即时解锁回 `ready`。
- **L0 智能标题提炼、入库查重、速记分离（`fast_capture`）与非破坏 CAS 分拣**：
  - 0-Token `extractSmartIntakeTitle` 在原始输入超 `48` 字符或含多行/多句时提取精炼首句作 `title` 并将完整原文保留于 `livingSpec`（尊重已锁定规范）；
  - 标准入库路径先经 0-Token 跨项目 FTS5 Top-5 粗筛，再经可注入语义分类器给出裁决（`distinct` / `duplicate` / `contradicts` / `depends_on`）；
  - **`fast_capture` 速记路径（Capture ≠ Dispatch）**：随手速记显式携带 `intakeMode: 'fast_capture'` 并启用 `skipDedup: true` 跳过同步查重阻塞，在 `< 1 s` 内乐观落盘为 `status = 'shaping'` 且零后台重型会话扇出；若在 `15 s` 宽限窗内由已认证 `owner` 发起撤销（`skipFrictionWithinUndoGrace: true`、`status === 'shaping'` 且 `0` 条关联 `Run`），服务端绑定 `actor = 'human:owner_undo'` 免清单归档为 `composted`；
  - **异步 CAS 非破坏分拣**：`L1-Decision` 开启时在入库后异步执行 `IntakeClassifier`（硬超时 `1,200 ms`），仅在目标事项仍为 `status === 'shaping'` 且 `expectedRevision` 匹配的 CAS 条件下写入 `traits.intakeTriage` 非破坏提案（`suggested_conflict` / `suggested_merge` 附 `relates_to` 弱边 / `triaged` / `depends_on` 依赖识别）交由人工经 `POST /api/metis/work/triage` 拍板；**绝不凭模型置信度自动冻结已处于 `active` 推进中的既有事项与运行中 `Run`**，已被宽限窗撤销归档的条目则因 CAS 失配静默丢弃。
- **现实对账、堆肥与遗产继承**：
  - `reconcileAnchors` 定期校验文件哈希、文件存在性、关联 `Work`/`Artifact` 与外部锚点，将漂移条目与依赖制品传递标为 `stale`，或对已满足锚点自动标记 `auto_resolved`；
  - `TTL` 到期闲置条目自动进入 `composted` 并取消其活跃运行与订阅；
  - `supersede` / `compost` 后仍可通过 `extractHeritage` / `inheritHeritage` 跨项目继承技术栈无关的 `decision`、`spec`、`lesson` 制品，排除过时代码 diff。

### 3.4 Attention Firewall（节律防护与玻璃箱 L1/L2/L3 披露）

- **四级节律与审阅背压**：支持 `L0` 静默、`L1` 主动拉取、`L2` 定时 Digest、`L3` 限量安灯；当待人工审阅数量达到阈值（默认 `8`）时，审阅背压阀自动暂停上游 `execute` 派发，空闲算力转入只读审计或图谱保鲜。
- **玻璃箱三层渐进披露**：
  - **L1 速览**：徽标、标题、单行增量摘要、风险与可逆性、置信度与一键动作；
  - **L2 0ms 本地展开**：依据说明、被否决备选与权衡、语义变更块、验证回执、只读机器自证验收契约（`acceptanceChecks`：由 `deriveWorkAcceptanceChecks` 结合显式核验、新鲜通过的 `proof`/`review` 产物以及 `review_brief_v2.criteriaMatrix` 诚实推导 `verified | attention | pending`，主观/视觉/人工确认项标为 `attention` 而不伪造通过，并与真实拆分的 `children` 子事项彻底分离）以及自然中文显缝盲区（`seamfulBlindspots`：仅在 `review`/`blocked` 态检查缺失验收准则与自动化验证产物，避免立项期伪告警；过期产物与锚点漂移随时提示）；
  - **L3 原始真相穿透**：按需拉取有界 CAS 制品原文、不可变 `Event` 轨迹与工作区真实 Diff；
  - **防误触确认摩擦（`intentionalFriction`）**：高危不可逆决策以及 `compost`、`supersede`、`resolve_conflict` 等破坏性动作均由服务端强制校验显式确认（`frictionAck` / 完整检查清单），未确认直接返回 HTTP `400`（`INTENTIONAL_FRICTION_REQUIRED`）。

---

## 4. 三条极窄驱动口、3 粒度能力桥与统一宿主写总线

微内核通过三条窄契约接口与宿主基础设施解耦：

1. **`ExecutorPort`（`start / deliver / stop`）**：在 `@metis/agent-server` 中由 `MetisHostExecutorDriver` 适配统一的 `MetisHostRuntime`，无差别驱动内置 DSH 与外部 ACP 引擎（[ADR 0008](./decisions/0008-multi-engine-acp-runtime.md)、[ADR 0011](./decisions/0011-unified-host-runtime-and-event-contract.md)）。
2. **`WorkspacePort`（延迟 `mount`、VCS 无关 1:N 租约与结算端口：`getCapabilities / acquire / acquireLease / releaseLease / checkpointLease / prepareIntegration / landIntegration / snapshot / diff / publishReview / syncReview / apply / rollback`）**：创建 `Work` 时不绑定目录，执行前按需挂载稳定逻辑工作区（`works.workspace_mount_id` 永不被临时 Worktree 路径覆写）。`WorkspaceCapabilities` 显式声明 `supportsCheckpointCommit`、`supportsIsolatedIntegration` 与 `supportsMergeBaseDiff`；当前实现 `null`（零工作区）、`folder`（普通目录，隔离与结算能力均 `false` 并零副作用透传）与 `git`（`isolationKind: 'git_worktree'`，`supportsIsolatedCheckout: true`）三类驱动（`svn_rbt` 仅保留类型边界）；宿主 `WorkLeaseCoordinator` 统一按角色签发/复用 `ExecutionLease`（`read_only` 复用活跃写检出或逻辑根目录、不派冗余 Worktree；`read_write` 优先复用活跃写租约，终结或成功合入主干后先经 `detachCheckoutSessions` 安全解绑绑定会话，再仅经 `removeWorktree` 清理干净托管目录与已合入分支，脏目录无损保留并记录 `lease.cleanup_skipped_dirty`）。服务端挂载入口复用内核路径边界校验，严格拒绝 `\0`、文件系统根目录 `/`、`$METIS_HOME` 与账本 `dataDir`（及其祖先/子目录）。
3. **统一多模态产物桥（`WorkArtifactBridge`）与反伪造实证核验**：监听 `MetisFileArtifactStore.onArtifactSaved` 并在回合结束执行幂等兜底同步，将绑定事项的主/子会话文件与图片产物按 `(workId, sourceRef, contentHash)` 去重镜像入 Work 二进制安全 CAS（对已由 `report_artifact` 写入的 `metis://work/` 同哈希记录精确去重，不误伤跨阶段多模态图片），写入瞬间严格按 `kernel.resolveWorkMainlineStage(work)` 盖戳实际主线阶段并保持 `kind` 与 `stage` 完全正交（不以 `shaping` 阶段覆写图片或笔记类别；`review` 类型限定仅 `originRoleId === 'reviewer'` 可产出）；在执行完成时对隔离 `git_worktree` 按 `merge-base` 自动收割纯净审查 Diff，同步收割真实结构化验证证据，通过 `crossCheckDeliveryVerificationsAgainstToolProofs` 核验代理在 `delivery_brief` 中自报的验证命令与真实工具通过回执（未观测到真实通过回执即自动加盖 `unverifiedClaim: true` 并写入 `algedonicAlerts`），按路径前缀确定性合成或补全 `delivery_brief_v2` 结构化交付信封。
4. **`ChannelPort` + 可选 `MemoryPort`**：`ChannelPort` 对接多端卡片渲染与事件输入，内核内置零依赖 `WebhookChannelDriver`（强制 HTTPS / 可选环回白名单与 SSRF IPv4/IPv6 校验、有界紧凑 JSON 载荷、HMAC-SHA256 双向签名校验，支持 `quick_capture` / `approval_reply` / `thread_reply` 入站信号）；`MemoryPort` 默认由 `LedgerMemoryDriver` 直查账本 FTS5 与 1-hop 图邻域（按需过滤 `stale`/`superseded`）。

### 3 粒度可扩展能力桥、扁平 4 动词单一 Schema 源与统一写总线

`metis-work` 仅暴露 **4 个扁平强类型正交动词**（全部拍平旧 `data` / `payload` 黑盒，统一可选 `workId` 省略即取当前绑定事项），由 `packages/work-core/src/mcp/tools.ts` 作为**唯一权威 Schema 事实源**按开放的能力策略 **`WorkToolPolicySpec`**（`canRead`、`canSignal`、`canMutate`、`signalOps`、`artifactKinds`、`canWriteReviewArtifact`、`canUpdateSpecInShaping`）动态裁剪生成，同时桥接内置 DSH（`@metis/agent-base` 动态调用 `workService.getToolDefinitionsForSession`）与外部 ACP Shim（`metis-capability-mcp-shim`），并由宿主 `InternalCapabilityBridge`（独立 `127.0.0.1:0` 回环监听，端点 `/api/metis/internal/capabilities/work/call`）按三项独立权限作用域机械裁决：

- `work_query`（`work.read`）：`op: ['show', 'list', 'frontier', 'graph']`（`show` 硬控 `< 4 KiB` 有界摘要，执行层向后兼容旧查询别名）；
- `work_recall`（`work.read`）：`op: ['search', 'artifact', 'events', 'run']`（按需链式召回记忆、制品 L1/L2/L3 UTF-8 偏移分页读取（`spec` 默认 `32 KiB`、上限 `64 KiB`）、`Event` 与 `Run` 回查）；
- `work_signal`（`work.signal`，在 DSH 规则引擎与共享协议层 `classifyMcpToolAccess` 统一归入免写审批信号类，由 `work.signal` 令牌作用域与内核角色策略机械守卫）：退役 V1 5 个僵尸信号，收敛为 **6 个扁平强类型 V2 信号**——`stage_ready`（支持 `plan_review | ready | active | review`，立项与方案评审期自动归一至 `plan_review`）、`needs_input`、`propose_split`、`report_blocker`（含 `nonBlocking` 非阻塞发现）、`report_artifact`（落盘前先过 `T=0` 交付即编译合规门禁——含 Node 零 DOM `pele` Mermaid 编译校验、Markdown/GFM/协议泄漏检测与写侧严格 `l2`/Commit 校验，违规 0 持久化；通过后绑定会话单事务落盘二进制安全 CAS 并同步双写镜像至会话 `MetisFileArtifactStore` 返回 `metis://work/...`，独立会话零冷建 `ledger.sqlite` 直写 `$METIS_HOME/artifacts/<session-slug>/` 返回 `metis://session/...`；`l2` 结构化信封 `<= 32 KiB` 原样持久化于 `l2_detail_json` 并自动规范化单行 `l1Summary`；`artifactKind: 'review'` 机械限定仅独立审查角色可写）与 **`update_spec`**（允许规划角色在 `shaping | plan_review | ready` 阶段回写 `livingSpec` / `acceptance` / `expectedOutputs`，尊重人类 `specLocked` 锁定）；
- `work_mutate`（`work.mutate`，仅具备 `work.mutate` 的主控角色可见）：收敛为 `op: ['create', 'update', 'transition', 'edge']`，支持 `status` 涵盖 `plan_review`，机械拦截非人类 `actor` 写入终态（`done | composted | superseded`）以及未经人类批准直接从 `shaping` / `plan_review` 跨入 `ready` / `active`。

内置 5 角色仅作为便捷预置映射到 `WorkToolPolicySpec`；宿主 `MetisWorkService` 对任意内置或用户自定义角色均依据其 `capabilities`、`permissions.sandbox` 与 `dispatch.archetype`（无损回落历史 `runtime.workRole`）动态派生策略，实现**可见集合 === 授权集合**与前置自愈校验（零脏事件落库）；`origin === 'sidecar'` 会话强制零工具硬沙箱。

- **闭合全部 4 处 `@metis/work-core/mcp-stdio` 直写 SQLite 旁路**：
  1. **内置 DSH 进程内直调**：移除全局 DSH stdio `metis-work` 子进程注册，改为经 `@metis/agent-base` 与宿主进程内服务直接回调 `MetisWorkService` 单例并动态消费角色裁剪定义；
  2. **`work-executor-driver` 移除直连规格**：删除后台 Work Run 的 `@metis/work-core/mcp-stdio` 规格注入，统一经宿主能力总线写入；
  3. **`mcp-catalog` 仅做预算元数据展示**：`resolveServerSpecs` 不再返回直连 SQLite 的 `mcp-stdio` 规格；
  4. **`acp-service` 强制剥离并挂载零依赖 Shim**：无条件剥离外部传入的裸 `metis-work` 规格，对具备 `work.read | work.signal | work.mutate` 任一权限的非 `sidecar` 会话经 `InternalCapabilityBridge` 挂载 `metis-capability-mcp-shim --server metis-work`，按角色能力策略动态裁剪工具面（无 `work.mutate` 的自定义角色严格 fail-closed）。
- **逐字节同构与统一字节预算锁**：通过 `measureWorkMcpToolsBytes` 统一计量 `@metis/work-core`、ACP shim 与 DSH 动态定义，单测硬锁三端逐字节同构且单调预算可控（只读与子代理角色 `<= 1,850 B`，完整 `orchestrator` 4 动词 `<= 2,560 B` 硬上限），在宿主 `12 KiB` 跨引擎 MCP 总预算下为业务 MCP 保留充裕空间。
- **实时事件总线与便签流物理隔离**：所有账本事务提交后统一经宿主单一 `WorkKernel` 发布至 `512` 槽环形缓冲 `WorkHostEventBus`（`GET /api/metis/work/stream` 长轮询推送低频状态与决策事件）；Sidecar Ask 的高频流式增量严禁进入 `WorkHostEventBus`，由独立 `SidecarStreamHub`（`>= 50 ms` 块合并，`GET /api/metis/work/sidecar/events`）隔离承载。

---

## 5. 服务端 HTTP 契约、统一 CLI 与宏观/微观工作台

### 5.1 同构协议与精确路径 HTTP API

- **同构契约**：`@metis/protocol/work`（`packages/protocol/src/work.ts`）与 `@metis/protocol/fast-model`（`packages/protocol/src/fast-model.ts`）定义零 `node:*`、零 `@metis/work-core` 依赖的纯 TypeScript 契约，由 Vite 浏览器端与 Node 服务端共享；`@metis/client-core` 导出 `createMetisWorkClient(transport)` 与 `createMetisRuntimeClient(transport)`，复用 `RuntimeJsonTransport`。
- **宿主服务与鉴权**：`@metis/agent-server` 中的 `MetisWorkService` 保持空 `METIS_HOME` 零副作用懒打开；若 `$METIS_HOME/work/ledger.sqlite` 已存在，宿主就绪后主动触发启动对账与 R0–R3 分级自愈（兼在首次懒打开路径通过 `reconcileStaleRunsOnOpen` 严格识别含 `state === 'idle'` 在内的陈旧僵尸 `Run`），宿主优雅退出时经 `HostLifecycleCoordinator` 先清洁挂起长任务再全量 `await dispose` 关闭数据库；全部 **32 条 `METIS_WORK_ROUTES`**、**2 条 `METIS_RUNTIME_ROUTES` 快模型路由**与 **`GET/POST /api/metis/runtime/drain`** 均强制 `owner` 鉴权与 `Cache-Control: no-store`。

#### A. Work OS 账本、自驱引擎与便签路由（`METIS_WORK_ROUTES`，32 条）

| 方法与精确路径 | 职责 |
| --- | --- |
| `GET /api/metis/work/bridge` | 返回事项账本聚合快照：运行态统计、6 槽统一待处理交互（事项分歧/待确认 + 实时会话权限/提问/表单）、依赖事项簇、独立事项与对话关联映射（`installedPacks` 固定返回只读空数组兼容旧端） |
| `POST /api/metis/work/bind` | 绑定或解绑真实 Metis 对话与目标事项（零迁移复用 `subscriptions` 表；新建绑定对话优先在 `POST /api/metis/sessions` 携带 `workId` 原子预绑定，由执行上下文注入通道在首轮/状态转移/变更时按需投递 `<METIS_EXECUTION_CONTEXT>`，不污染静态系统提示词） |
| `GET / POST /api/metis/work/coordinator` | 历史兼容保留路由（读取或更新旧协调器引用），新端不再依赖 |
| `GET /api/metis/work/packs` | 只读向后兼容路由（固定返回空数组 `[]`；历史写接口 `POST` 已退役返回 `410 Gone`） |
| `GET /api/metis/work/digest` | 获取摘要、状态计数、审阅背压、就绪队列、冲突/待确认卡片、活跃 `Run` 与并发槽状态 |
| `GET /api/metis/work/items` | 按状态、项目、节律、Lens、陈旧标记或关键词筛选工作项，默认附带预编译决策卡 |
| `POST /api/metis/work/items` | 创建工作项（支持零工作区立项；携带 `intakeMode: 'fast_capture'` 时显式 `skipDedup: true` 乐观落盘 `shaping` 并在启用 `L1-Decision` 时异步触发 CAS 非破坏分拣） |
| `GET /api/metis/work/item` | 按 `?id=wrk_...` 返回完整详情（含父子进度、只读机器自证 `acceptanceChecks`、`stageReady` 交接提示、边、产出文档、运行、活跃/已释放租约、事件、可复用经验预览与挂载信息；携带 `includeContextPreview=1&previewRoleId=...` 时按需返回执行上下文注入原文预览） |
| `POST /api/metis/work/item/update` | 更新字段、活规范（支持 `lockSpec` 用户锁定保护，防止助手覆盖用户编辑）、关联空间、验收条件或状态变更（支持乐观锁 `expectedRevision`） |
| `POST /api/metis/work/action` | 执行一键决策与内核动作（`approve`/`redirect`/`defer`/`takeover`/`reopen`/`transition`/`supersede`/`compost`/`inherit`/`review_rating`/`resolve_conflict`/`add_artifact`/`promote_artifact`/`override_block`/`materialize_split`/`reawaken`/`land_integration`），服务端强制高危操作清单确认校验；`promote_artifact` 支持将 Work CAS 产物（`workId + artifactId`）或独立会话产物（`sessionId + sessionArtifactId`，此时允许省略 `workId`）显式沉淀写入工作区指定相对路径（默认 `docs/`，强制拦截 `.metis/**` 与敏感/VCS 路径，目标已存在时返回 `409 ERR_CONFLICT` 直至显式 `overwrite: true`，写入后记审计事件 `work.artifact_promoted`）；`approve` 与 `land_integration` 的 `in_place` Git 结算统一经 `WorkIntegrationQueue` 单飞串行执行，支持 `commitInPlace`（`true` 显式提交，支持可选 `commitPaths` 子集与 `commitMessage`，有效脏路径为空或提交失败硬报错 HTTP `409 IN_PLACE_COMMIT_EMPTY / IN_PLACE_COMMIT_FAILED` 保持 `review`；`false` 显式跳过提交并清理 `awaitingLanding` 归档）与 `keepBranchOnly` 并返回结构化 `integrationResult`；`redirect` 支持双向分流（`toStatus: 'active'` 退回修改 / `'shaping'` 重议方案并置 `traits.discussing = true` 暂停自动派发，同步清零立项自愈计数），可选附带 `criterion` 并默认经 `dispatchFollowup` 自动将结构化反馈送入顶层主会话（返回 `deliveredToSessionId` / `followupError`）；`compost`/`supersede` 联动强停主/子会话与回收活跃租约；认证 `owner` 在 `15 s` 宽限窗内对 `shaping` 且 `0` 运行的新建事项传入 `skipFrictionWithinUndoGrace: true` 时免清单撤销 |
| `GET /api/metis/work/graph` | 返回跨项目节点、有向边、待开始队列与已转义无 HTML 标签的 Mermaid 源码 |
| `POST /api/metis/work/edges` | 增删工作边（执行 DAG 环路检查与防拆分护栏） |
| `GET /api/metis/work/artifact` | 按 `?id=art_...&layer=l1\|l2\|l3&offset=<n>&maxBytes=<m>` 分层分页读取文档/多模态产物元数据及二进制安全 CAS 载荷（文本 UTF-8 边界安全偏移分页与 `nextOffset`、非 SVG 二进制 Base64） |
| `GET /api/metis/work/events` | 读取不可变原始因果事件日志 |
| `GET /api/metis/work/stream` | 按 `afterSeq` 与 `waitMs`（客户端 `25 s` < 服务端钳制 `30 s` < `node-http` `40 s` < Hub `45 s`）长轮询 `WorkHostEventBus`（`512` 槽环形缓冲）中的低频账本与决策增量事件；Desktop 由 `ElectronBridge` 级 `HostSubscriptionSupervisor` 对所有在线可见节点常驻订阅（无视当前画布），`0 ms` 热修补 `workByNode` 并联动刷新侧边栏、会话顶栏、右侧 `WorkStageDrawer` 与 `WorkLedgerView` |
| `POST /api/metis/work/dispatch` | **原子后台派发与显式阶段交接（Side-Dispatch / Stage Handoff）**：6 步规范路径校验已注册工作区（存量已挂载 `workId` 允许省略 `cwd`）并经 `WorkLeaseCoordinator` 按 VCS 无关 `isolation`（`auto \| isolated \| in_place`）获取或复用 `ExecutionLease`；新建事项按起点角色确定性落地——`planner` 落地 `shaping`、`explorer` 直连 `active`（写入 `traits.researchOnly = true`，以调研报告为交付物）；存量事项移交 `orchestrator` 原子切入 `active` 并经 `sendSystemExecutionTurn` 注入携带交接摘要与定稿产物指针的 `<METIS_EXECUTION_CONTEXT kind="work_transition">`，可选有界图片附件（上限 4 张 / 单张 3 MB / 总量 4 MB），中途失败自动清理回滚 |
| `POST /api/metis/work/triage` | 人工裁决收件箱分拣提案（采纳/忽略 `suggested_conflict`、`suggested_merge` 或项目归属，带 `expectedRevision` CAS 保护） |
| `POST /api/metis/work/ask` | 发起事项级就地只读追问 `Run`（立即返回同步 `recallHits` 与只读 `bootContext`；无可用执行器时诚实返回 HTTP `503 EXECUTOR_UNAVAILABLE`） |
| `GET /api/metis/work/ask/status` | 轮询事项级只读追问 `Run` 状态、渐进/最终回答与关联事件 |
| `POST /api/metis/work/ask/promote` | 将追问发现沉淀为笔记文档，或经入库派生带 `discovered_from` 边的新事项 |
| `POST /api/metis/work/hygiene` | 触发锚点现实对账、节律衰减唤醒与到期归档清理 |
| `POST /api/metis/work/mount` | 执行延迟挂载/卸载工作区（复用严格路径边界防护与 Git Worktree 逻辑根归一；在单事务内双向同步 `workspaceMountId`、`projectKey` 并清理陈旧 `traits.workspaces`，存在活跃 `read_write` 租约时以 `ERR_CONFLICT` 保护禁止卸载或跨仓库切换，并经 `WorkHostEventBus` 实时广播 `work_upserted`） |
| `GET /api/metis/work/recall` | 跨工作与文档的 FTS5 + 短词 `LIKE` 全量召回 |
| `GET /api/metis/work/lens` | 投影零表用户态透镜（`?kind=learning\|life\|evolution`，可选 `windowDays`、`minOccurrences`） |
| `POST /api/metis/work/checkin` | 记录 `recurring` 周期习惯打卡（`completed` / 温和 `skipped`，零逾期积压） |
| `POST /api/metis/work/evolve` | 汇总近期流程摩擦模式并可选幂等派生改进事项（`propose: true`） |
| `GET /api/metis/work/sidecar/threads` | 列出最近便签问答线程（受 `30` 条未转化线程上限约束） |
| `GET / DELETE /api/metis/work/sidecar/thread` | 按 `?id=...` 读取单条便签线程及其消息，或删除指定便签线程 |
| `POST /api/metis/work/sidecar/ask` | 发起隔离便签问答：`L1-Ask === 'off'` 时返回 `409 FAST_ASK_DISABLED`；对 `viewportHint.snippet` 执行 `sanitizeViewportSnippet` 剥离伪造标签，可选有界图片附件（`attachments`，同派发上限）持久化于用户消息 `meta.attachments` 并以 OpenAI 兼容视觉内容段或 `engine_reuse` 初始提示附件送入 L1-Ask，注册线程级 `AbortController` 异步流式推理并立即返回 **`202 Accepted`**（含 `thread`、`userMessage`、`turnId`、`assistantMessageId`） |
| `POST /api/metis/work/sidecar/cancel` | 经 `AbortController.abort('user_cancelled')` 即时中止生成中的便签问答轮次 |
| `GET /api/metis/work/sidecar/events` | 长轮询独立 `SidecarStreamHub`（`>= 50 ms` 块合并推送 `delta` / `completed` / `cancelled` / `error`），零挤占账本事件总线 |
| `POST /api/metis/work/sidecar/promote` | 单事务将便签问答线程原子沉淀为正式 `Work` + CAS `note` `Artifact` 并写回 `sidecar_threads.promoted_work_id` |
| `GET / POST /api/metis/work/autopilot` | 查询 Autopilot 调度状态（启停、暂停原因、活跃自动运行数/并发上限、最近巡检与调度时间戳），或一键暂停/恢复全局自动前沿调度（人工偏好原子持久化于 `$METIS_HOME/work/runtime-state.json`，优雅排空停机绝不覆写） |

### 5.1.1 宿主重启与崩溃自愈（R0–R3 分级恢复与连续崩溃熔断）

在不升级 `ledger.sqlite` Schema v4 的前提下，Work OS 将计划内优雅重启与计划外崩溃统一纳入确定性账本自愈闭环：

1. **计划内双阶排空（`HostLifecycleCoordinator`）**：收到 `SIGTERM`/`SIGINT`（`systemd` `KillMode=mixed` + `TimeoutStopSec=45s`）或 `POST /api/metis/runtime/drain` 后，立即置 `draining = true`、内存冻结 Autopilot 新派单（不覆写 `runtime-state.json`）、暂缓新合流并向外部写入入口返回 `503 SERVER_DRAINING`（`Retry-After: 5`）；在默认 `25s` 排空窗内放行短回合与在途 Git 合流原子落库，超期长任务在 `dispose()` 之前统一写入 `status: 'parked', stopReason: 'host_draining_parked'`（捕获原地脏指纹并保留会话 `promptQueue`），最后在 `10s` 宽限内按序 `await` 释放全部宿主服务。
2. **启动期四级分级自愈（R0–R3）**：新进程就绪且 `ledger.sqlite` 已存在时，主动对账所有 `running` / `parked(host_draining_parked)` 主 `Run`（修复旧版对重启后 `state === 'idle'` 会话僵尸 `Run` 的漏判）与孤儿 `delegation:*` 子 `Run`：
   - **R0（0-Token 合流续跑）**：`review` 阶段已具备新鲜 `approved` 独立审查且无 `awaiting_landing` 阻塞的事项直接重入 `WorkIntegrationQueue`；
   - **R1（只读自动重跑）**：`review` 中断的独立 `reviewer` 盲审与只读 `explorer` 事项自动重拉零写风险执行；
   - **R2（原会话对账续跑）**：`active` 执行中事项、`shaping` 中断的活跃 `planner` 运行以及因异步子代理中断而沉睡的父会话，优先复用原绑定会话与原 `ExecutionLease`，0-Token 采集工作区脏文件差异与子代理终态清单，派发 `<METIS_EXECUTION_CONTEXT kind="host_restart_recovery">`（`shaping` 阶段附加 Beat 1 人类确认护栏；若 ACP 引擎 `session/resume` 降级新建则自动注入 `<= 6 KiB` 历史恢复摘要），恢复回合正常完成后自动放行该会话暂停中的 `promptQueue`；
   - **R3（连续崩溃熔断与人工把关）**：`host_draining_parked` 计划排空永不计入崩溃次数；非计划异常崩溃在 `10 min` 滑窗内连续达 `>= 2` 次立即熔断转入 `awaiting_human`（`stopReason: 'host_restart_interrupted'`）并保持 `promptQueue` 暂停（`recovery_failed`），待人工核实后一键「手动继续」；`shaping` 讨论等待态与非 Work 独立聊天会话仅闭合悬空工具卡片与中断提示，不静默后台续跑。

#### B. L1 快模型运行时路由（`METIS_RUNTIME_ROUTES` 新增 2 条）

| 方法与精确路径 | 职责 |
| --- | --- |
| `GET / PUT /api/metis/runtime/fast-model` | 读取或保存 `$METIS_HOME/host/fast-model.json`（`0o600`）双槽配置（`decision` / `ask` 与 `sharedProfile`）；检测到任何明文密钥字段即拒并返回 `400 ERR_PLAINTEXT_SECRET_FORBIDDEN` |
| `POST /api/metis/runtime/fast-slots` | 调用 `L1-Decision` 为随手唤起草稿生成有界 JSON 槽位建议（建议工作区/模式提示），`L1-Decision` 关闭或硬超时自动静默降级 L0 |

- **工作区文件原地自修改（`PUT /api/metis/workspace-file`）**：桌面端文件面板支持直接编辑并保存工作区文本文件；服务端复用路径逃逸、符号链接 containment 与 `.git/` 禁写校验，强制 `2 MiB` UTF-8 硬上限与二进制拒写（Desktop 原地编辑器另设 `1 MiB` 软上限以保持流畅编辑体验），支持 `expectedMtimeMs` / `expectedSha256` 并发冲突保护（外部磁盘变更时返回 HTTP `409 FILE_CONFLICT`），保存后原子替换并立即刷新改动对比视图。
- **明确的 404 与老节点降级隔离**：缺失的 Work / Artifact / Run / Edge / Sidecar 资源固定返回 HTTP `404` 且携带 `code: "ERR_NOT_FOUND"`，使 Desktop 端能够精准区分「老版本远端节点尚未支持新路由」与「目标条目不存在」；老节点不支持 `fast-model` 或 `sidecar` 路由时，桌面端诚实显示「暂不支持」提示态而不死循环重试。

### 5.2 统一 `metis work` CLI 与宏观/微观工作台

- **无头主机友好的唯一命令行入口**：用户与脚本统一通过 `metis work ...` 访问 Work 能力（`apps/server/src/cli.ts`）。宿主启动时在 `$METIS_HOME/host/server.json` 记录监听 `host`/`port` 并维护 `0o600` 本机专属 Ed25519 凭证 `$METIS_HOME/host/cli-device.json`；CLI 通过进程存活探测 + `<= 500 ms` `/metis/health` 探针确认宿主在线后，统一经签名 HTTP 接口写入并触发 `WorkHostEventBus` 实时广播（在线鉴权或业务报错直接透传失败，绝不静默旁路直写），仅在宿主离线或运行 `metis work mcp` 时回退直连 `$METIS_HOME/work/ledger.sqlite`。
- **可扩展宏观/微观双栏工作台与四层下钻（L0–L3）**：遵循 [Metis 界面设计指南](./design/guide.md) 的 OKLCH 语义令牌、组件复用优先与渐进披露原则（详见 [ADR 0015](./decisions/0015-metis-chief-v2-work-os-control-plane.md)、[ADR 0016](./decisions/0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md) 与 [ADR 0017](./decisions/0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md)）：
  1. **L0 宏观工作台（`WorkLedgerView`，复用 Bridge 级常驻 `/api/metis/work/stream` 实时流与诚实四态 `Autopilot` 胶囊）**：统一 `<Compass />` 图标，依托 `ElectronBridge` 级多节点 `HostSubscriptionSupervisor`（基于 `@metis/client-core` `createWorkEventFeed`）常驻消费 `/api/metis/work/stream` 并 `0 ms` 热修补 `workByNode`（无论用户停留在 Work 视图还是深度对话视图，侧边栏、顶栏、会话顶栏与右侧 `WorkStageDrawer` 均实时同步，避免组件挂载重复轮询，并在窗口隐藏时节能暂停、切回时 `0 ms` 补拉），顶栏提供诚实四态 `Autopilot` 胶囊（`自动调度已暂停` 灰点 / `自动推进中 (N)` 脉冲绿点 / `自动调度待命` 静态绿点 / **`默认人工把关` 中性空心点**，零自动事项绝不误亮绿点）与 **`列表 | 看板 | 图谱 | 透镜`** 切换——默认着陆紧凑可扫视的 **`列表`**（活跃事项置顶、终态默认折叠至 `已完成与归档事项 (N)` 并按 40 条分页展开，每行附 6 步微进度条、`liveExecution` 实时态与条件 `[⑂ branch]` Worktree 微标），一键切至 7 列冷热分层 **`看板`**（`立项(冷) | 评审 | 就绪 | 执行 | 阻塞 | 验收 | 终态(冷)`，终态列默认折叠为窄竖轨，卡片采用 2 行高密度布局与独立列滚动）、零第三方依赖的原生交互式 SVG 分层 DAG **`图谱`**（`<WorkInteractiveDag />` + 同项目聚簇框 + 上下游因果高亮 + `<MermaidDiagram>` 导出）以及三套用户态 **`透镜`**；
  2. **L1 统一微观右侧抽屉（`WorkStageDrawer`）**：在列表、看板或图谱中选中任意事项，右侧展开基于共享原子组件体系（`WorkSharedSections.tsx`）构建的单一阶段自适应抽屉——头部精简至最多 3 枚高价值芯片，顶部复用 `WorkStageBar` 呈现 **6 步主线轨（`立项 › 评审 › 就绪 › 执行 › 验收 › 完成`）+ 3 旁路/终态**、自证摘要芯片（含 `盲审规格中…` / `规格修补中` / `待你批准定稿` / `审查已过 · 待确认提交`）与 `[⑂ branch]` 隔离微标；内容区以扁平无嵌套的 `WorkInlineDecisionStrip` 与 `WorkIntegrationStatusBanner`（承载 `integrating` / `awaiting_landing`（区分 `worktree_overlap` 重试合入与 `in_place_commit` 纯净文件智能预选 + 争议文件置顶标注 + 「确认提交已选并完成」/「仅标记完成（不提交）」双主次按钮） / `merge_conflict`（区分 `contract_drift_failed` 共享契约校验失败展示 `driftPaths` 与 `stderr`、`merge_conflict` 代码合并冲突展示 `conflictPaths` 与 `fast_forward_failed` 快进受阻）结算横幅与 `in_place` 显式提交勾选）承载关键决策，按当前阶段优先级自动排布只读自证 `验收标准`、支持全阶段五类结构化交付卡片（`spec_brief_v1/v2` / `delivery_brief_v1/v2` / `review_brief_v1/v2` / `research_brief_v1` / `decision_brief_v1` + 置顶痛觉条、调度契约抽屉、分布条、`未观测实证` 徽标与 `metis://` 跳转，其中 `review` 卡片提供 `查看审查过程 →` 直达独立审查会话）的原地分阶段 `阶段产物`（对已投影至 `WorkSpecSection` 的方案自动去重标注，并提供 `沉淀至仓库`）、`子事项` 进度与同源 Weave 投影的 `方案说明`（含 `预期产出` 清单与一键 `沉淀至仓库`），并直接提供 Git Worktree 分支/脏树状态与一键动作（`进入执行对话` / `查看文件与 Diff` / 终态 `回收隔离 Worktree`）；底部通过统一阶段主动作裁决器 `resolveWorkStagePrimaryAction` 驱动显式**阶段交接**（Git 仓库默认勾选新建隔离分支），`···` 菜单提供单项三档自治切换；
  3. **L2 事项聚焦主页（`WorkItemHomeView`）**：点击 `展开详情` 或双击进入响应式双栏主页——顶部复用 `WorkStageBar(variant="page")`、紧凑三档体量/仪式感切换器（`微改 / 标准 / 史诗` 对应 `sizingTier`）与统一阶段交接主按钮（未绑目录时原地展开紧凑工作区选择条，不抛裸 `400`），左主栏与右侧抽屉 100% 复用同一套阶段自适应共享组件；右信息栏的关联会话区为每条顶层对话呈现角色微标签，并将补充对话升级为与阶段交接彻底解耦的显式角色拆分按钮 **`+ 新建对话 · <推荐角色> ▾`**（动态列出节点全部可用内置与自定义角色及 `读写`/`只读` 微标，新建补充对话绝不篡改事项阶段），同栏承载一等公民 Worktree 执行环境卡（分支、干净/脏树与一键回收）、逻辑目录与活跃/已释放 `execution_leases` 状态、带 `source` 溯源标注的 1 跳交互式邻域子图、不可变审计轨迹与 `(hostId, effectiveWorkCwd)` 审阅入口；
  4. **L3 深度执行会话、执行上下文胶囊、子代理实时调度条与单一统一右停靠栏（`ConversationPane` + `SessionSubagentStrip` + `WorkbenchRightDock`）**：草稿态与已物化绑定会话的层级定位统一归属全局 `TopBar` 5 级交互面包屑，配合 `workbenchNavStack` 精确还原 L0 视口；`ThreadHeader` 专注执行目录/Worktree/分支与交付操作，正下方常驻 **`35px` 单行 `WorkStageBar(variant="thread")`**（内嵌 `WorkContextCapsule` / `WorkContextPopover`）与条件 **`<SessionSubagentStrip />`**（实时呈现运行中/待拍板/已完成子代理调度并支持一键钻取与停止）；当 `stage_ready` 就绪时在输入区上方锚定扁平单行交接引导条（含可选 `[隔离分支]` 与 `移交编排执行 →`）；右侧以**单一物理容器 `<WorkbenchRightDock>`** 统一承载 `事项`（`WorkStageDrawer`）与 `文件与改动`（嵌入式 `InspectorPane`）零跳变切换（窄视口 `<= 1080px` 自动转为浮层抽屉）；子代理经 `agent_spawn(work_id)` 自动继承父级 `workId`，并在 `SubagentInstrumentBar` 提供同父兄弟子代理快速步进器。
- **非模态随手唤起（`Mod+J`）与可停靠便签问答（`Mod+Shift+J`）**：任意画布按 `Mod+J` 唤起无遮罩顶部悬浮 `QuickSummonBar`（绝不关闭 `InspectorPane`），支持 `记一笔`（`fast_capture` 乐观落盘 + 5 秒硬化 `UndoToast` + 图片自动存为 CAS `media` 产物）、**`派后台`（收敛为极简二段起点模式：`先出方案`（默认，`架构规划 planner → shaping`）与 `只读调研`（`探索调研员 explorer → active`），移除「直接执行」与隔离分支开关——隔离分支按需在「移交编排执行」交接入口勾选；需零立项直接动手时直接新建独立对话即可）**与 `随便问`（移交视口安全的 `SidecarAskPane`，支持 `停止`、最近 30 条便签切换与一键 `转为事项`）；底栏展示真实键位提示，三类意图均复用主输入区的图片附件管线。
- **原生代码工作区能力**：代码工作区审阅能力（`变更`、`文件`、`底部终端` 与事项目录挂载）作为存在有效工作目录（`cwd`）时的内置原生能力常开，不再额外引入开关式能力包门控。

### 5.3 三大零表用户态 Lens（Learning / Life / Evolution）

基于 `works.cadence`、`works.traits`、`work_edges` 与只追加 `events` 账本，Metis Work OS 不新增任何领域专用表，直接提供三套正交用户态投影与双环演进能力（可通过 `metis work lens / checkin / evolve` 与 HTTP 接口统一调用）：

- **Learning Lens（`learning`）**：面向 `cadence = 'decaying'` 工作项，基于 FSRS v4.5 遗忘曲线实时计算保持率与到期阈值，按 `dueNow` 与未来潮汐分桶（`within24h` / `within7d` / `within14d` / `stable`）排列复习队列，并结合 `blocks` 边生成前置条件已满足的学习前沿（`prerequisiteFrontier`）。
- **Life Rhythm Lens（`life`）**：面向 `cadence = 'recurring'` 持久单实体习惯，按 `traits.pillar` 聚合支柱概况与温和提醒（`gentleNudges`）；`checkin` 支持完成打卡（`completed`）与零负罪感跳过（`skipped`，清零当前连胜但保留 `bestStreak` 并顺延下次温和窗口），绝不派生逾期积压副本。
- **Double-Loop Evolution Lens（`evolution`）**：扫描时间窗（`windowDays`）内的摩擦因果事件（护栏覆写、运行回流、规格矛盾、取代震荡与显式摩擦信号，自动 1:1 去重伴随事件），按规范化 `patternKey` 聚类生成演进建议；调用 `evolve`（`propose: true`）时幂等派生处于 `shaping` 态的一等 `MetaWork`（`traits.metaWork = true`），对已存在未终结同模式 `MetaWork` 自动跳过。

---

## 6. 可插拔扩展边界

微内核与窄驱动口设计允许在不修改核心表结构与状态机的前提下持续演进：

- **重型外部 VCS 与富 Diff 驱动**：在 `WorkspacePort` 之后按需插拔基于 `$METIS_HOME/work/shadows/` 隔离影子快照的 SVN + `rbt` / Review Board 驱动或高级 Turn Diff 驱动；
- **自定义用户态 Lens**：遵循三大内置 Lens 的零表投影范式，直接基于 `cadence`、`traits` 与因果事件日志扩展新的领域透镜；
- **多端渠道与独立记忆后端**：在内置 `WebhookChannelDriver` 基础上通过 `ChannelPort` 接入更多 TUI / Mobile / IM 轻审批流，并在需要跨设备语义检索时无痛替换 `MemoryPort`。
