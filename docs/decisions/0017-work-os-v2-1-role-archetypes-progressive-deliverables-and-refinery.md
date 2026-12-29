# 0017. Metis Work OS v2.1：角色正交原型、结构化渐进交付、VCS 无关单飞合流与盲审变速箱

- 状态：已接受（Accepted；在 [ADR 0012](./0012-metis-work-os-kernel.md)、[ADR 0013](./0013-three-tier-role-orchestration-and-incremental-overrides.md)、[ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md) 与 [ADR 0016](./0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md) 基础上的增量精化；后续由 [ADR 0019](./0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md) 扩展为全阶段五类 `v2` 信封、`T=0` 交付即编译合规门禁与 `METIS_HOME` 虚拟寻址/显式 `promote_artifact` 沉淀）
- 日期：2026-12-28

## 背景

[ADR 0016](./0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md) 跑通了 Work OS v2 的自驱闭环与宏观/微观工作台，但在连续多事项并行推进与真实代码交付中，系统仍存在四类高摩擦细节缺口：

1. **角色元信息双轨冗余与专员扩展不便**：角色定义同时存在 `dispatch.category` 与历史 `runtime.workRole`，导致设置页表单出现易混淆的双选框；同时用户需要快速派生轻重不同或侧重前端/检索的专员角色，但又不能破坏 5 个内置角色严格引擎中立的契约。
2. **交付产物停留在纯文本墙，`LIVING_SPEC` 存在静默截断风险**：Schema v4 `artifacts` 表已预留 `l2_detail_json` 列但长期闲置，规划、实施与审查阶段产出混为无结构 Markdown 长文，人类难以 3 秒扫读关键权衡、改动分簇与审检结论；`LIVING_SPEC` 超出上下文预算截断后缺少显式 L3 召回指针，执行代理容易遗漏长规格尾部约束。
3. **隔离分支收尾断层与 `in_place` 提交边界缺位**：`git_worktree` 隔离事项通过审查后分支仍滞留原地、没有宿主级单飞变基/快进落主干管线与安全清理（解绑会话 + 删除已合入 Worktree 与分支）；此外隔离目录 Diff 若未按 `merge-base` 计算，主干前进会污染审查 Diff；非 Git 目录则必须零副作用透传，不能把 Git 语义泄漏进内核。
4. **审查链路存在同源偏见、机械空转与单一重仪式感**：审查代理若直接看到执行代理自夸的交接摘要容易产生确认偏误；缺预期产出、残余合并冲突标记或空 Diff 等确定性低级错误直接拉起大模型审查既浪费 Token 又拉长返工延迟；微改与大型史诗共用同一套重流程会造成明显仪式感过载。

本决策坚持**「程序化（Tier 0）> Agent 自愈（Tier 1）> 人类注意力（Tier 2）」**的总原则，在**零数据库 Schema 迁移（保持 Schema v4）**与**零新增第三方依赖**约束下，落地 Metis Work OS v2.1。

### 范围边界与非目标（Non-Goals）

- **零数据库迁移**：复用 Schema v4 既有的 `artifacts.l2_detail_json`、`works.expected_outputs_json`、`works.sizing_tier` 与 `execution_leases`，不升级 `SCHEMA_VERSION`。
- **内置角色持续引擎中立**：内置 5 角色严禁绑定 `engineAffinity` 或厂商专属能力（例如不将特定外部引擎的生图角色硬编码为内置角色），专员模板保持完全引擎无关。
- **不引入第三方运行时依赖**：`@metis/work-core` 继续严守零外部依赖边界（`pnpm run verify:contract` 门禁）；`svn_rbt` 仍仅保留类型边界。
- **不做同文件 Hunk 级盲拆**：当共享工作区同一文件同时存在运行前改动、跨事项混改或审阅期漂移时，不在未单独验证的情况下拆半个 Hunk 自动提交，统一降级至 Tier 2 智能预选确认（自动预选其余纯净归属文件，置顶标注争议文件）。

## 决策

### 1. 角色正交原型（`archetype`）与引擎中立专员模板（M1）

- **单一正交原型收口与无损向后兼容**：在 `@metis/protocol`（`packages/protocol/src/roles.ts`）确立 5 类核心角色原型 `METIS_ROLE_ARCHETYPES`（`planner | explorer | orchestrator | worker | reviewer`），通过 `dispatch.archetype` 声明，并经 `resolveMetisRoleArchetype` 按 `dispatch.archetype → 历史 dispatch.category → 历史 runtime.workRole → 规范内置 id → 沙箱兜底` 无损兼容存量用户角色文件。
- **工作台策略与提示词统一消费 `archetype`**：`@metis/work-core` `resolveWorkToolPolicy`、宿主 `work-tool-policy`、`work-http`、`work-reactor` 与 `prompt-stack` 统一以 `archetype` 判定阶段职责、审查角色识别与 Work 绑定委派排除；`<DELEGATION_ROSTER>` 按 `archetype` 分组展示，并支持可选 `dispatch.recommendedSkills` 提示。
- **UI 去冗余与引擎中立专员创建模板**：Desktop 设置页「角色与权限」将旧「分类」与「Work 角色」收口为单一 **角色原型** 选择器（附对应主线阶段徽标），隐藏冗余 `runtime.workRole` 控件但在编辑保存时无损保留存量字段；新建角色卡片内置 4 个引擎无关的专员起始模板（`worker-fast`、`worker-deep`、`worker-ui`、`explorer-web`），供用户一键预填能力与提示词骨架；`RolePicker` 同步呈现无框阶段与成本微标。

### 2. 双拍立项与零迁移 L1/L2/L3 结构化交付信封（M2）

- **激活 `artifacts.l2_detail_json` 三类结构化交付信封**：在 `@metis/protocol/work` 定义零抛错校验解析的 `WorkArtifactL2Envelope`：
  1. `spec_brief_v1`（规划）：目标、方案选项对比、范围边界、风险/回滚与可选 Mermaid 架构图；
  2. `delivery_brief_v1`（实施）：改动分簇（`cohorts`）、验证命令矩阵（`verifications`）、遗留项与提交草案；当执行代理未显式上报时，`WorkArtifactBridge` 在收割 Diff/验证证据时按路径前缀确定性合成兜底 `delivery_brief_v1`；
  3. `review_brief_v1`（审查）：裁决结论（`approved | changes_requested | ambiguous`）、结构化问题清单（含严重度、位置与建议）及风险摘要。
- **保持 `< 2,560 B` 工具预算锁的信号扩展**：`work_signal(report_artifact)` 增补可选对象参数 `l2`（服务端强制 `<= 32 KiB` UTF-8 序列化上限，原样落盘 `l2_detail_json`），并维持 `@metis/work-core`、ACP Shim 与 `@metis/agent-base` 逐字节同构（完整 `orchestrator` 4 动词仍严控在 `<= 2,350 B`）。
- **`/unslop` L1 密度锁与 `LIVING_SPEC` 显式 L3 召回指针**：`normalizeWorkL1Summary` 统一将 `l1Summary` 规范为单行、去套话、不超过 `100` 字符的高密度摘要；`compileSessionWorkContext` 将 `[LIVING_SPEC]` 区块严格封顶在 `1,200 B`（计入段头字节），并在存在规划规格制品时强制保留末尾 `L3 spec: work_recall(op="artifact", targetId="...", layer="l3")` 召回指针，杜绝关键规格被静默截断。
- **双拍立项提示词与渐进式前端交付卡片**：`planner` 内置提示词升级为「双拍立项」（先澄清/拍板关键取舍，再写 L3 规格与 `spec_brief_v1`）；Desktop `WorkSpecSection` 显式呈现 `expectedOutputs`，`WorkArtifactBriefCards` 为三类信封渲染可读结构化卡片（含安全 Mermaid 渲染），将原始 Diff 与运行日志收纳于按需展开的底层披露区，并严守自然中文界面文案红线。

### 3. VCS 无关结算抽象与宿主单飞集成队列 Refinery（M3）

- **扩展 `WorkspaceCapabilities` 与 `WorkspacePort` 结算契约**：在 `@metis/work-core` 新增三项能力标志（`supportsCheckpointCommit`、`supportsIsolatedIntegration`、`supportsMergeBaseDiff`）与三项可选窄端口方法（`checkpointLease?`、`prepareIntegration?`、`landIntegration?`）。`null` 与 `folder` 驱动三项能力均返回 `false` 并零副作用透传，确保非 Git 工作区与未来其他 VCS 驱动完全不受 Git 细节污染。
- **修复隔离分支 `merge-base` Diff**：`workspace-git.ts` 新增 `collectMergeBaseDiff`，`WorkArtifactBridge` 在存在隔离租约 `baseRef` 时按 `merge-base(baseRef, HEAD)` 叠加当前工作树增量采集审查 Diff，消除主干前进导致的虚假审查噪音。
- **隔离分支三阶结算与宿主单飞集成队列（`WorkIntegrationQueue`）**：
  1. **审前检查点提交**：隔离 `git_worktree` 事项进入 `review` 前，自动将未提交改动以规范化检查点提交固化到隔离分支，确保审查快照与后续变基目标完全一致；
  2. **按逻辑挂载单飞串行合流**：`packages/agent-server/src/work-integration-queue.ts` 对同一逻辑工作区挂载（`mountId`）串行执行合流——① 隔离 Worktree 内先执行 `squashAndRebaseOntoTarget`；若相对 `targetBranch` 已零净改动（`prep.empty === true`，例如分支已手动 fast-forward 或 cherry-pick 合入主干），直接短路跳过契约漂移检测与快进落主干，原子清理存量 `integrationConflict` 并流转 `done`、安全回收干净 Worktree；② 存在非空净改动时检测主干相对锚定基线的共享契约漂移（0-Token `detectSharedContractDrift`），命中时经 `verifyContractDrift` 融合 `MetisEnvSettings.shell`、Nix Profile 尾部兜底 `PATH` 与 `ProjectEnvResolver`（托管 Worktree 位于 `METIS_HOME` 内未激活 `direnv` 时回退读取逻辑主仓 `repoRoot` 环境并剥离 `DIRENV_*`/`PWD`）于隔离目录执行增量类型校验；③ 合流主干前校验主仓工作树脏文件与本次改动集合是否重叠，若存在重叠立即转为 `awaiting_landing` 保护用户主仓现场，待用户清理或确认后经 `action: 'land_integration'` 一键重试；④ 干净时执行 `fastForwardTargetBranch` 快进落主干；
  3. **有限自愈与安全清理**：变基冲突时先强制执行干净的 `git rebase --abort` 避免半截态残留，在 `MAX_AUTO_INTEGRATION_ATTEMPTS = 2` 上限内通过 `<METIS_EXECUTION_CONTEXT kind="integration_rebase">` 唤醒原 `orchestrator` 在隔离分支自愈重测；超限则停留在 `merge_conflict` 交由人类处理。成功落主干后，先由宿主回调 `detachCheckoutSessions` 将绑定该 Worktree 的活跃会话安全解绑回逻辑主仓，再经 `WorkLeaseCoordinator` 调用 `removeWorktree({ force: false, deleteBranch: true })` 安全回收托管目录与分支（严禁原始 `rmSync`）。
- **`in_place` 三层防误提落库门禁（Tier 0 > Tier 1 > Tier 2）**：在支持检查点提交的 Git 工作区上，`in_place` 事项通过独立复审、快速通道，或由人类在 `review` 阶段执行未显式传 `commitInPlace: false` 的常规 `approve` 后，**严禁静默丢弃未提交改动直接标 `done`**，而是进入同挂载单飞 `WorkIntegrationQueue` 按三层门禁分流（人工常规 `approve` 跳过 Tier 1 模型唤醒，直接进入 Tier 0 五道硬锁自动提交或 Tier 2 `awaiting_landing` 智能预选确认卡）：
  1. **Tier 0 五道确定性硬锁自动隔离提交（0 Token）**：零归属脏改动且无未声明 Shell 脏文件/脏树跳过时直接 `passthrough → done`；存在归属脏改动时，仅当同时满足 **① 显式溯源白名单**（`(累计写工具 touchedPaths ∪ delivery_brief_v1 显式声明路径) ∩ currentDirtyKeys`，绝不盲吞人类并行编辑的其他文件）、**② `runEndDirtyFingerprints` 审阅期防漂移锁**、**③ `initialBaselineSnapshot` 运行前干净锁**（跨多轮返工严格不可变）、**④ 跨并发事项零同文件重叠且非盲伙伴未核验声明**、**⑤ 0-Token 暂存区秘钥/敏感文件名与 Conventional Commit 卫生门禁** 时，通过基于 `HEAD` 的临时 `GIT_INDEX_FILE` 仅提交本事项文件并记录 `mergeCommitSha` 与 `work.in_place_committed` 后流转 `done`，人类 `.git/index` 预暂存文件与未归属改动零污染；
  2. **Tier 1 有界 1 轮模型自动归因与清脏**：当执行期跑过 Shell 产生未声明新增脏文件或共享脏树缺少归因时（`inPlaceAttributionAttempts < 1`），优先在 `active → review` 审前门禁（兜底在复审结算时）通过 `<METIS_EXECUTION_CONTEXT kind="in_place_attribution">` 唤醒原 `orchestrator` 清理自身遗留临时文件并通过 `delivery_brief_v1` 补报真实交付路径；若审后触发且未修改已审归属代码文件指纹，直接复用原 `approved` 审查结论免重审；
  3. **Tier 2 判别式 `awaiting_landing` 智能预选确认**：命中同文件混改、审阅期漂移、未归因脏树或秘钥拦截时停留在 `review`（保留写租约，反应器短路不重审），通过判别式 `traits.awaitingLanding`（`mode: 'in_place_commit' | 'worktree_overlap'`）下发 `candidatePaths`、`preselectedPaths`（默认预选全部纯净归属文件）与 `disputedFiles`（逐文件标注精确原因）；人工通过 `approve` / `land_integration` 提交 `commitInPlace: true`（可选 `commitPaths` 子集）若有效脏路径为空或失败强制抛 HTTP `409`（`IN_PLACE_COMMIT_EMPTY` / `IN_PLACE_COMMIT_FAILED`），选 `commitInPlace: false` 显式跳过提交并归档。
- **协议与桌面端三表面闭环**：`WorkLiveExecution` 新增 `integrating | awaiting_landing | merge_conflict`，`WorkStopReason` 新增 `awaiting_landing | merge_conflict`，`WorkActionType` 新增 `land_integration`，`WorkIntegrationOutcomeDto` 增补 `'attribution_triggered'`；桌面端在 `WorkItemHomeView` 与 `WorkStageDrawer` 同步挂载升级版 `WorkIntegrationStatusBanner`（自动应用 `preselectedPaths`、争议文件置顶配原因芯片、「确认提交已选并完成」与「仅标记完成（不提交）」双主次按钮，并诚实区分 `contract_drift_failed` 共享契约校验失败与真实 Git `merge_conflict` 代码合并冲突），并在 `WorkLedgerView` 列表与看板展示 `审查已过 · 待提交` / `契约待重验` / `合入冲突` 状态信号。

### 4. 去自辩盲审、L0 零 Token 审前硬门禁、异构审查提示与三档仪式感（M4）

- **去自辩盲审上下文隔离**：当 `compileSessionWorkContext` 为 `reviewer` 原型编译上下文时，机械剥离 `handoffSummary`、`traits.lastStageReady` 与非客观叙事类制品（`note | digest | lesson | decision`），仅保留客观验收标准、规格、Diff 与验证证明，降低审查代理被执行代理自述诱导的概率。
- **L0 零 Token 审前确定性硬门禁（`runDeterministicReviewPreGate`）**：在 `WorkLifecycleReactor` 唤起独立 `reviewer` 之前先行运行确定性检查——缺失 `expectedOutputs`、Diff 含未解决冲突标记（`<<<<<<<` / `=======` / `>>>>>>>`）或最新新鲜验证证明（`proof`）含失败检查/失败裁决时，以 0 审查 Token 直接经 `review_feedback` 退回 `active` 修复（计入有界返工配额，若退回派发失败则原子回滚至 `review / awaiting_human` 绝不搁浅）。
- **厂商中立的异构模型审查提示**：在设置页「角色与权限」对 `reviewer` 卡片提供轻量的粗粒度模型家族同源检测提示（`checkHeterogeneousReviewerHint`），当 `reviewer` 与 `orchestrator` 命中同一模型家族时温和建议选用异构模型交叉审查，不锁定任何特定厂商或阻止保存。
- **激活 `sizingTier` 三档变速箱（`atomic | milestone | epic`）**：
  - `compileSessionWorkContext` 在头部透传 `sizing=<tier>` 并按档位调整阶段提示指令（`atomic` 强调极简直达、跳过拆解；`epic` 引导里程碑拆解）；
  - 反应器为 `sizingTier === 'atomic'` 提供轻量快速通道——当已通过 L0 硬门禁、具备真实通过的验证证明且改动文件数 `<= 5`（且满足安全护栏）时，可免去重型独立审查直接进入合流结算；
  - Desktop 事项聚焦主页顶栏提供紧凑三档切换器（`微改 / 标准 / 史诗`），支持人类随时调节仪式感档位。

## 影响与权衡

- **正面收益**：
  - 全链路零 Schema 迁移、零新增第三方依赖、MCP 工具预算守在 `2.3 KiB` 以内，平滑兼容存量 v4 账本与存量用户自定义角色文件；
  - 规划、实施与审查产出从纯文本升级为结构化渐进卡片，配合 `/unslop` L1 密度锁与显式 L3 召回指针，同时降低人类扫读成本与代理长文漏读率；
  - 隔离分支实现从「开发 → 审前检查点 → 盲审 + L0 门禁 → 宿主单飞变基快进 → 会话解绑与安全清理」的完整工程闭环，同时保护人类主仓脏现场与非 Git 工作区纯洁性。
- **代价与约束**：
  - 单飞集成队列（`WorkIntegrationQueue`）引入了 `integrating / awaiting_landing / merge_conflict` 三类瞬态与跨会话变基唤醒路径，依赖真实 Git 临时仓库并发集成测试锁死主仓脏保护、冲突中止与重试上限；
  - `atomic` 快速通道依赖执行阶段产出的真实结构化验证证据（`proof`）与文件数阈值（`<= 5`），若无真实验证证据仍安全回退至完整独立 `reviewer` 盲审；
  - 跨模型家族识别基于模型 ID 关键词启发式匹配，对自定义私有网关别名不强制拦截，仅作温和提示。
