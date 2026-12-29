# 0019. `METIS_HOME` 虚拟制品仓、交付即编译合规门禁与全阶段四层双轨交付契约

- 状态：已接受（Accepted；延续 [ADR 0006](./0006-single-state-root-metis-home.md)、[ADR 0013](./0013-three-tier-role-orchestration-and-incremental-overrides.md) 与 [ADR 0017](./0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md)）
- 日期：2026-12-29

## 背景

在 [ADR 0006](./0006-single-state-root-metis-home.md) 确立单一状态根 `METIS_HOME`、并在 [ADR 0017](./0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md) 引入三类 `v1` 结构化交付信封后，真实研发工作流仍暴露出四类结构性问题：

1. **过程产物污染用户代码仓库**：内置 `planner` 角色保留了 `.metis/plans/**` 与 `docs/**` 的工作区写白名单，并在提示词中引导将规划方案写进项目目录，导致仓库中堆积大量未跟踪的过程文档，破坏「零侵入用户仓库」承诺，也干扰 `in_place` 脏文件归因。
2. **宿主路径泄漏与独立/绑定会话割裂**：若直接把 `$METIS_HOME` 宿主机真实路径注入提示词，模型会尝试用通用文件写工具穿透边界；同时，未绑定 Work 的独立会话缺乏与 Work CAS 同构的逻辑槽位写入与浏览路径，也没有安全的人工显式「沉淀至仓库」出口。
3. **写侧缺少编译级质量门禁（`T=0`）**：Mermaid 语法错误或 HTML 标签（如 `<br>`）、未闭合 Markdown 代码围栏、破损 GFM 表格、原始系统标签泄漏、残缺 `l2` 信封或违规 Conventional Commit 标题往往在前端渲染或合流提交阶段才暴露，浪费审查与返工轮次。
4. **交付结构与消费链路仍有断层**：规划阶段缺乏 0-Token 立项完备性预检（`T=1`）；执行代理在 `delivery_brief` 中自报的验证命令未与真实运行观测到的 `toolProofs` 交叉核验；`WorkSpecSection` 与阶段产物区存在方案正文重复投影；长规格 L3 读取缺少按字节偏移分页召回，且 `ready` 态修订规格受 `shaping` 单态限制。

本决策在**零 SQLite Schema 迁移（保持 `SCHEMA_VERSION = 4`）**、**零 `packages/work-core/src/mcp/tools.ts` 字节增量（严格守住 `< 2,560 B` 工具预算锁与三端逐字节同构）**与**零新增外部第三方依赖（仅复用 `pnpm-workspace.yaml` `catalog:` 中既有 `pele`）**的前提下，一次性收口过程产物物理归宿、编译级合规门禁与全阶段四层双轨交付体系。

## 决策

### 1. `METIS_HOME` 虚拟双仓寻址与仓库零熵收敛

- **逻辑槽位 + `metis://` 虚拟 URI（零宿主路径泄漏）**：
  - `@metis/protocol/work` 新增纯零依赖虚拟寻址与路径围栏原语（`parseMetisArtifactUri`、`formatWorkArtifactUri`、`formatSessionArtifactUri`、`normalizeMetisLogicalSlot`、`isForbiddenWorkspaceMetisPath`）：
    - Work 绑定产物统一寻址为 `metis://work/<workId>/artifact/<artId>`；
    - 独立会话产物统一寻址为 `metis://session/artifacts/<slot>`（逻辑相对槽位如 `plans/<slug>.md`、`deliveries/<slug>.md`、`research/<slug>.md`）。
  - `packages/agent-server/src/prompt-stack.ts` 向所有非 `sidecar` 会话的 Layer 2B 注入紧凑 `<ARTIFACT_PROTOCOL>`（`<= 360 B`），严格只暴露逻辑槽位与 `work_signal(op="report_artifact")`，绝不泄露 `$METIS_HOME` 或宿主机绝对路径。
- **收回 `planner` 工作区写权并封禁 `.metis/**` 残留**：
  - 内置 `planner` 角色收回全部 `fs.write` 能力与路径白名单规则，回归严格 `sandbox: 'read-only'`（同步反映在 AGY 编译工具白名单中，从工具面根除规划期写仓库文件）；
  - 服务端 `readSafeWorkspaceArtifactFile` 与 `promote_artifact` 统一拒绝读写工作区内 `.metis/**`，仓库 `.gitignore` 纳入 `.metis/` 并安全清理既有遗留 `.metis/plans/` 目录。
- **独立 / 绑定双仓打通与镜像去重**：
  - **绑定 Work 会话**：`work_signal(op="report_artifact")` 单事务写入 `$METIS_HOME/work/artifacts/` 二进制安全 CAS（`sourceRef` 规范化为 `metis://work/<workId>/artifact/<artId>`，保留逻辑槽位 `path`），同时双写镜像至当前会话的 `MetisFileArtifactStore`（`$METIS_HOME/artifacts/<session-slug>/`），并向调用方回传权威 `uri`；`WorkArtifactBridge` 仅对 `sourceRef.startsWith('metis://work/')` 的同 `contentHash` 记录去重，避免回流重复建卡同时保留跨阶段同字节多模态图片的独立阶段归属。
  - **独立非 Work 会话**：直接调用 `work_signal(op="report_artifact")` 时零冷建 `$METIS_HOME/work/ledger.sqlite`，直写 `$METIS_HOME/artifacts/<session-slug>/<slot>` 并经 `emitArtifactUpdate` 实时推送至 Desktop `ArtifactsPane`，返回 `metis://session/artifacts/<slot>`。

### 2. `T=0` 交付即编译合规引擎与 `T=1` 有界自愈

- **`T=0` 写侧零持久化硬门禁（`packages/agent-server/src/artifact-compliance.ts`）**：
  - `@metis/agent-server` 复用 `pnpm-workspace.yaml` `catalog:` 既有 `pele`（`pele/lazy` `renderAsync`），在 Node 零 DOM 环境下以与 Desktop `MermaidDiagram.tsx` 一致的渲染配置真实编译 Markdown 交付物中的全部 Mermaid 代码块，并在编译前精确拦截 `<br>` 等 HTML 标签并报告精确行号；
  - 同步运行 `@metis/protocol/work` 导出的写侧严格校验器：`validateMarkdownRenderability`（未闭合围栏、GFM 表头/分隔列数失配、`<METIS_EXECUTION_CONTEXT` / `<ROLE_BOUNDARIES>` / `<TOOL_CALL_MANDATE>` / `\0` 协议标签泄漏）、`validateWorkArtifactL2EnvelopeStrict`（五类信封必填结构）与 `validateConventionalCommitSubject`（与 `scripts/check-commit.mjs` 同构的纯 ASCII `<= 100` 字符无尾句点规则）；
  - 任何 `T=0` 违规均在落盘前直接阻断并返回结构化纠错清单（行号 + 修复指引），确保 **0 字节写入 CAS / SQLite / 会话制品仓**，迫使模型在当前回合即时修好后重试。
- **`T=1` 0-Token 立项完备性预检与对话态 Mermaid 有界自愈**：
  - `packages/agent-server/src/work-reactor.ts` 提供 0-Token 确定性立项预检 `runDeterministicShapingPreGate`：非 `atomic` 事项在 `shaping → ready`（`stage_ready`）时，若缺少新鲜且完备的 `spec_brief_v2`（架构图、选项取舍、关键不变量/切片或验收标准），以有界 `<= 1` 轮 `<METIS_EXECUTION_CONTEXT kind="shaping_contract_nudge">`（附 `[SHAPING_VIOLATIONS]`）引导 `planner` 原地补齐；
  - 对话态 `shaping` 助手回复若含不可编译 Mermaid，触发有界 `<= 1` 轮自动自愈提示；两类计数器在收到新的人类发言或 `redirect` 时清零。

### 3. 全阶段五类四层双轨信封、Weave/Tangle 同源编译与实证防伪

- **五类八版本零抛错协议信封（`@metis/protocol/work`）**：
  - 保留 `v1` 只读兼容，全面升级并扩展为覆盖全生命周期的五类信封：`spec_brief_v1/v2`（架构规划）、`delivery_brief_v1/v2`（实施交付）、`review_brief_v1/v2`（独立审查）、`research_brief_v1`（探索调研）与 `decision_brief_v1`（关键拍板）；
  - 统一引入 **痛觉旁路（`AlgedonicAlert`：`severity: 'critical' | 'warning'`）**，使高危阻断、越界风险与未核验自报在卡片首屏以语义左轨置顶暴露。
- **Tangle 执行契约编译与 L3 UTF-8 偏移分页（`@metis/work-core`）**：
  - `compileSessionWorkContext` 从新鲜 `spec_brief_v2` 的 `invariants` 与 `slices` 自动编织紧凑 `[EXECUTION_CONTRACT]`（`<= 680 B`；对盲审 `reviewer` 仅投影 `invariants` 保持独立性），同步将 `[LIVING_SPEC]` 瘦身至 `<= 720 B` 并附显式 `maxBytes=32768` L3 召回提示；
  - `work_recall(op="artifact", layer="l3")` 与 `GET /api/metis/work/artifact` 支持 UTF-8 字符边界安全的字节偏移分页（`offset` / `nextOffset`，`spec` 类默认 `32 KiB`、上限 `64 KiB`，MCP 端零新增参数名复用 `afterSeq` / `offset` 维持 `tools.ts` **0 B** 增量）；
  - `work_signal(op="update_spec")` 放宽至 `shaping | ready` 阶段（继续严守人类 `specLocked` 保护），`deriveWorkAcceptanceChecks` 自动将 `review_brief_v2.criteriaMatrix` 联动投影至验收自证状态。
- **反伪造 `toolProofs` 交叉核验（`WorkArtifactBridge`）**：
  - 执行阶段收割交付时，`crossCheckDeliveryVerificationsAgainstToolProofs` 将代理在 `delivery_brief` 中声明的每条 `verifications` 命令与宿主实际观测到的通过回执比对；对未观测到真实通过回执的声明强制加盖 `unverifiedClaim: true` 并注入 `algedonicAlerts`，防止虚报测试通过。

### 4. 人类显式「沉淀至仓库」（`promote_artifact`）与 Desktop Weave 投影

- **受控显式导出出口（`POST /api/metis/work/action` `action: 'promote_artifact'`）**：
  - 同时支持 Work CAS 产物（`workId + artifactId`）与独立会话产物（`sessionId + sessionArtifactId`，此时允许省略 `workId`），强制校验目标相对路径归属工作区且拦截 `.metis/**` 与敏感/VCS 路径；默认目标文件存在时返回 `409 ERR_CONFLICT`（仅显式 `overwrite: true` 允许原子覆盖），写入后记录 `work.artifact_promoted` 审计事件。
- **Desktop 同源 Weave 投影与 `metis://` 全链路路由**：
  - `WorkSpecSection` 在未锁定态直接同源投影最新 `spec_brief_v2` 摘要（附「编辑说明」「展开全文」「沉淀至仓库」），并在 `WorkStageArtifactsSection` 中对已投影规格去重标注，消除双倍重复阅读；人类锁定方案后在锁定正文下按需折叠保留「展开架构摘要」；
  - `WorkArtifactBriefCards` 覆盖全部五类信封渲染，提供置顶 `AlgedonicAlertStrip`、可展开「调度契约（不变量 & 执行切片）」、改动/审检分布条、`未观测实证` 徽标与 `commitDraft` 折叠预览；
  - 会话文本、工具卡与交付卡中的 `metis://` 链接统一拦截路由至 Work 抽屉/详情或 Inspector `文档` 面板；`WorkSpecSection`、阶段产物条与 `ArtifactsPane` 复用 `<PromoteArtifactPopover>` 提供一键「沉淀至仓库（默认 `docs/`）」与冲突覆盖确认。

## 影响与权衡

- **正面收益**：
  - 用户项目仓库彻底摆脱 `.metis/plans/` 过程文件残留，人类仍可通过显式 `promote_artifact` 将值得长期版本化的文档精准落盘至 `docs/`；
  - `T=0` 编译级门禁在落盘前即消灭绝大多数破损 Mermaid、截断 Markdown 与残缺交付信封，减少无效审查往返；
  - 规划、调研、执行、审查与拍板全阶段统一在同一套四层双轨结构化契约之上，机器读 Tangle 契约、人类读 Weave 卡片，且严格守住零 Schema 迁移、零 MCP 预算膨胀与零新增外部依赖三条硬红线。
- **代价与约束**：
  - `@metis/agent-server` 复用 `catalog:` `pele` 执行 Node 侧 Mermaid 编译校验，因此宿主打包脚本（`scripts/package-host.mjs`）需正确解析 `pnpm-workspace.yaml` 中无引号与有引号的 catalog 版本声明，确保独立打包闭环包含 `pele`；
  - 严格 `T=0` 写侧校验会即时拒绝格式不合规的 `report_artifact` 调用，要求内置角色提示词与 `<ARTIFACT_PROTOCOL>` 给出清晰简短的字段规范，并在测试夹具中维持合法信封结构。
