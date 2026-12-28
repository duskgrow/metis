# 0018. Metis 统一 Agent Skills 架构、后端剥离、严进宽用准入与外部包管理

- 状态：已接受（Accepted；在 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md)、[ADR 0006](./0006-single-state-root-metis-home.md)、[ADR 0008](./0008-multi-engine-acp-runtime.md)、[ADR 0011](./0011-unified-host-runtime-and-event-contract.md) 与 [ADR 0013](./0013-three-tier-role-orchestration-and-incremental-overrides.md) 基础上的统一技能治理体系）
- 日期：2026-12-28

## 背景

在多主机、多引擎并行的运行模式下，Metis 既有架构已统一会话生命周期、角色权限、受管终端与 Work OS，但智能体技能（Agent Skills）长期由各底层引擎各自为政，暴露出四类结构性缺口：

1. **双引擎原生 Skill 割裂与状态根越界**：内置 DeepSeek Harness（`dsh-skill*`、`tool-skill`、`skill-office`）与外部 ACP 智能体引擎（`agy`、`claude-agent-acp`、`codex-acp`、`opencode`、`openclaw`）各自维护独立的目录扫描、原生工具名与斜杠命令。外部引擎往往隐式读取宿主机 `~/.agents/skills`、`~/.claude/skills` 或 `~/.dsh/skills`，违背 `$METIS_HOME` 单一状态根隔离原则（[ADR 0006](./0006-single-state-root-metis-home.md)），同时导致同一工作区技能在 DSH 与 ACP 下行为不一致，甚至因命令清洗粗粒度误伤引擎内置命令。
2. **多生态技能方言混杂与规范漂移**：真实社区技能横跨开放规范 `agentskills/agentskills`、Claude Code（`user-invocable`、`argument-hint`、`${CLAUDE_SKILL_DIR}`、内联 `` !`cmd` ``）、Codex（`agents/openai.yaml`）、OpenClaw（`metadata.openclaw`）与 DSH 等多种写法。单一严格解析器会拒载大量社区技能，而无底线放宽又会导致自建技能与本仓文档校验退化。
3. **运行期权限的“瘸腿”与“裸奔”两难**：如果技能附带脚本完全依赖角色通用 `terminal.exec` 且每次调用都弹审批，只读角色（如 `planner`、`explorer`）即便能看见技能也无法运行脚本，执行角色则陷入审批疲劳；反之，如果允许 `allowed-tools` 自动提权或缺乏前置审查直接放行外部代码，恶意技能中的隐写字符、Prompt Injection 与外泄脚本将轻易突破安全边界。
4. **缺少安全的外部多源包管理与自配置闭环**：传统 `npm install` 伴随 `postinstall` 生命周期脚本任意代码执行（RCE）风险，未经校验的归档解包存在 Zip-Slip / 软链逃逸隐患，静默后台热更会放大供应链投毒面，且缺乏与 `metis.config` 自配置和桌面端管理工作台贯通的统一控制面。

本决策确立**「后端彻底剥离、规范双模兼容、严进宽用准入、零新增第三方依赖」**的总原则，将 Agent Skills 完整收口为 Metis 宿主级一等能力。

### 范围边界与非目标（Non-Goals）

- **零新增第三方运行时依赖**：`@metis/protocol/skills`、纯 TypeScript `.tar`/`.tar.gz`/`.zip`/`.skill` 安全解包器、`MetisSkillLlmAuditor` 与 `MetisSkillPackageManager` 均仅依赖 Node 原生模块与系统 `git`，不引入额外第三方包。
- **绝不静默扫描宿主机非受管目录**：Metis 严禁自动加载或污染宿主机 `~/.agents/skills`、`~/.claude/skills`、`~/.cursor/skills`、`~/.codex/skills` 与 `~/.dsh/skills`；仅支持用户经显式发现界面勾选并通过准入审计拷贝导入 `$METIS_HOME/agents/skills/`。
- **`allowed-tools` 永不自动提权，第三方 `hooks` 永不接入宿主钩子链**：frontmatter 声明的 `allowed-tools` 仅作只读元数据展示，绝不覆盖角色或宿主全局权限基线；外部技能携带的内联 `hooks` 或 `hooks/hooks.json` 仅在审计报告中标注已屏蔽，永不接入宿主 `PreToolUse` 执行链。
- **严禁静默热更与绕过人类准入的自动信任**：外部技能更新必须走显式 `check → diff → apply` 审阅确认流；模型审查官（L1）与 `config_propose` 均无权绕过人类确认直接为外部未审技能签发 `trusted` 信任记录。

## 决策

### 1. `agentskills/agentskills` 双模式解析内核、单一状态根合并与内置 `metis-config`（M1）

- **零依赖双模式解析器（`@metis/protocol/skills`）**：在 `packages/protocol/src/skills.ts` 实现浏览器与 Node 同构的 `agentskills/agentskills` 解析、校验与 XML 序列化内核，提供 `mode: 'strict' | 'tolerant'` 双模式：
  - **`strict` 模式**：用于仓库 `scripts/check-docs.mjs` 校验、用户自建技能校验与平台内置技能校验，严格约束六项规范顶层字段 `ALLOWED_AGENT_SKILL_FIELDS`（`name`、`description`、`license`、`compatibility`、`metadata`、`allowed-tools`）及 NFKC 名称格式、长度上限与 1 层 `metadata` 映射；
  - **`tolerant` 模式**：用于 `MetisSkillRegistry` 运行期加载第三方技能与外部包准入预检，在**保持磁盘原文件字节不变**（保障全目录 SHA-256 与上游锁文件一致、更新 Diff 零噪音）的前提下，自动剥离 UTF-8 BOM 并无损归一化 Claude Code（`user-invocable`、`disable-model-invocation`、`argument-hint`、`when_to_use`）、Codex（`agents/openai.yaml`）、OpenClaw（`metadata.openclaw`）与 DSH（`whenToUse`）扩展；正文加载期仅做纯文本 `${CLAUDE_SKILL_DIR}` / `${CLAUDE_PLUGIN_ROOT}`（受 canonical `realpath` 围栏约束）与 `$ARGUMENTS` / `$ARGUMENTS[N]` / `$0..$N` 插值，**严禁二次 Shell 展开**。
- **宿主权威 `MetisSkillRegistry` 与三层作用域优先级**：`packages/agent-server/src/skills.ts` 按 **`workspace`（`<projectRoot>/.agents/skills`） > `user`（`$METIS_HOME/agents/skills`） > `builtin`（平台内置）** 确定性合并，同名高优先级覆盖低优先级并保留 `shadowed` 诊断记录：
  - 当会话 `origin === 'sidecar'` 或 `cwd` 落在 Metis 内部控制路径时强制零技能隔离；
  - 所有 `SKILL.md` 与 Tier 3 资源读取（`references/`、`scripts/`、`assets/`）均经 canonical `realpath` 围栏校验严格位于 `<skillDir>` 内，拒绝软链逃逸、`..`、NUL 字节、`.git`、`.env*` 与全局 `fs.read` 拒绝规则，单文件读取封顶 `256 KiB`；
  - 在 `$METIS_HOME` 单一状态根下懒持久化四类受管状态：`agents/skills/`（托管技能目录）、`host/skills-config.json`（`0o600`，启停开关与 `allowedRoles` 角色定向可见表）、`host/skills-trust.json`（`0o600`，按 `<scope>:<name>` 及防跨仓串用的 `workspace:<rootHash>:<name>` 钉死全目录 `trustedContentHash`、逐脚本 `trustedScripts` SHA-256 与 `trustedInlineCommands`）、`host/skills-lock.json`（`schemaVersion: 1` 溯源与内容哈希锁，另兼容可选工作区 `<workspace>/skills-lock.json` `version: 2`）。
- **内置只读 `metis-config` 自配置技能**：`packages/agent-server/src/builtin-skills.ts` 纯内存/打包内置只读 `metis-config` 技能（默认 `trusted`、`allowedRoles: ['orchestrator']`，附带 `references/roles-and-permissions.md` 与 `references/environment-and-skills.md`），系统化指导 `config_read` 先读、角色原型与增量覆写、`ask_strict` 权限红线、Shell/`direnv` 以及技能规范编写；同步为内置 `orchestrator` 配置 `recommendedSkills: ['metis-config']`、为 `reviewer` 配置 `recommendedSkills: ['review']`。

### 2. 双引擎原生 Skill 彻底剥离与双轨同构投递（M2）

- **DSH 侧零 Preset 复制、零监听剥离（[ADR 0002](./0002-compose-upstream-runtime-without-forking.md)）**：
  - 在 `packages/dsh-adapter/src/null-skills.ts` 实现并导出 `@metis/dsh-adapter/null-skills`（`NullSkillRegistry` 继承 `Service(ctx, 'skills')`）：`registerProvider` 正常触发创建闭包以保持上游插件初始化与优雅 `dispose()` 契约，但**永不调用 `provider.list()`**，彻底消除 `chokidar` 监听泄露与磁盘误扫，同时满足 `preset-standard`、`ptc` 与 Windows ACL 等上游插件对 `skills` 服务的依赖声明；
  - `packages/agent-base/cordis.patch.yml` 将 `id: skill` 覆写为 `@metis/dsh-adapter/null-skills` 并禁用 `skill-office` 与 `ui-skill`；`packages/agent-base/src/index.ts` 无条件执行 `agentTools.restrict({ deny: ['skill', ...] })` 屏蔽原生工具，并在进程内原生注册 Metis 统一的 `skill_load` 与按需裁剪的 `skill_run`。
- **ACP 侧多层纵深剥离**：
  - **斜杠命令层**：`AcpVendorPlugin` 增加 `knownBuiltinCommands`（为 `AGY_VENDOR_PLUGIN` 声明 14 项官方内置命令），`AcpEngineRuntime.listNativeCommands` / `executeNativeCommand` 精准放行真实引擎非技能命令并剥离 `skill:` 前缀、`category`/`source` 含 `skill` 及与 `MetisSkillRegistry` 重名的命令；
  - **工具与宿主目录围栏层**：`AgyRoleCompiler`、`AgyHookShim` 与 `MetisSessionPolicyRegistry` 拦截裸 `SKILL_TOOL_NAMES` 与 `skill_search`（绝不碰撞受管 `metis-skills` MCP 工具），同时围栏阻断外部 ACP 进程读取宿主机非受管 `~/.agents/skills/**`、`~/.claude/skills/**` 与 `~/.dsh/skills/**`（当前会话 `cwd` 显式位于其中时例外）。
- **双轨同构投递、斜杠命令打通与 MCP 预算锁**：
  - **静态协议 + 动态去重目录**：`composeMetisPromptStack` 为非 `sidecar` 会话注入固定 4 行 `<SKILL_PROTOCOL>` 与角色 `recommendedSkills` 提示；`MetisHostRuntime` 按 `(roleId, cwd)` 过滤出命中 `allowedRoles` 且 `modelInvocable !== false` 的启用技能，在 `<METIS_EXECUTION_CONTEXT>` 中通过 SHA-256 摘要去重投递 `<available_skills>`（无变化轮次 0 字节开销，气泡零 XML 泄漏）；
  - **统一 `/<skill>` 调用**：`MetisHostRuntime.listCommands` 按「平台命令 → 当前角色可见且 `userInvocable !== false` 的 Metis 技能（附 `inputHint`）→ 已剥离技能的引擎原生命令」顺序合并；`executeCommand` 命中 `/<skill> [args]` 时执行纯文本变量替换与已信任内联命令求值，经 `<METIS_EXECUTION_CONTEXT kind="skill_invocation">` 跨引擎一致派发；
  - **`metis-skills` 回环 MCP Shim 与预算硬锁**：`packages/agent-server/src/metis-capability-mcp-shim.ts` 新增第 6 个内置回环能力服务 `metis-skills`（内部作用域 `skills.read` / `skills.exec`），动态按角色裁剪工具定义——无可见含脚本技能时仅暴露 `skill_load`（`<= 550 B`），有可见含脚本技能时暴露 `skill_load` + `skill_run`（`MAX_SKILLS_TOOLS_SCHEMA_BYTES = 1,050 B`），最坏 6 服务全挂组合仍稳定远低于外部引擎 `12,288 B` 工具预算上限。

### 3. 「严进宽用」安全模型：L0+L1 抗注入审查、`allowedRoles` 角色定向授权与能力票据化 `skill_run`（M2 & M5）

- **`allowedRoles` 角色定向可见与 `recommendedSkills` 正交分工**：
  - 每个技能在 `$METIS_HOME/host/skills-config.json` 维护 `allowedRoles`（支持 `'*'`、经 `resolveCanonicalRoleId` 归一化的角色 ID 或原型通配符 `'archetype:<planner|explorer|orchestrator|worker|reviewer>'`；纯指令技能默认 `['*']`，含脚本或内联命令的技能准入时默认预选 `['orchestrator', 'worker']`，`metis-config` 默认 `['orchestrator']`）；
  - 服务端在目录枚举、`skill_load` 与 `skill_run` 入口强制执行 `isRoleAllowedForSkill` 校验，未命中直接 fail-closed 返回 `SKILL_NOT_ALLOWED_FOR_ROLE`，既杜绝越权又削减无关角色上下文噪声；`role.dispatch.recommendedSkills` 则仅在可见集合内提供优先推荐提示。
- **能力票据化 `skill_run`（`packages/agent-server/src/skill-runner.ts`）**：
  - **按需挂载**：仅在 `origin !== 'sidecar'` 且当前角色存在 `>= 1` 个可见且含 `scripts/*` 的启用技能（或角色具备通用 `terminal.exec`）时挂载 `skill_run`；
  - **实时密码学验签与免审直跑**：调用 `skill_run({ name, script, args?, cwd?, timeout_ms? })` 时，服务端依次校验角色可见性、`<skillDir>/scripts/` canonical 路径围栏，并实时重算技能全目录与目标脚本 SHA-256；当 `trustStatus === 'trusted'` 且脚本哈希精确命中 `trustedScripts[script]` 时，策略引擎直接裁决 **`allow` 免弹审批直跑**——即使当前角色是没有通用 `terminal.exec` 的 `planner` 或 `explorer`，也可作为受限能力票据执行已验签脚本而不获得任意 Shell 或写盘权限；
  - **漂移防篡改降级**：任何磁盘改动（含 `git pull` 修改脚本）都会导致实时哈希失配并自动降级为 `drifted`，此时具备 `terminal.exec` 的角色降级为 `ask` 人工审批，无 `terminal.exec` 的只读角色直接 fail-closed `deny` 并提示重新审阅信任；
  - **`shell: false` 零注入与进程树隔离**：按 shebang / 可执行位或扩展名解析直调 `(executable, argv[])`，以 `shell: false` 交由 `MetisTerminalService` 执行，天然复用 Linux cgroup v2 内存/PID 隔离、项目 `direnv` 环境、实时输出流与完整审计轨迹；
  - **已信任内联命令（`` !`cmd` ``）**：仅当技能命中 `allowedRoles`、处于 `trusted` 且命令字面精确钉死于 `trustedInlineCommands` 时在受控超时与输出上限内执行，否则一律降级为只读代码块。
- **L0 确定性扫描 + L1 零工具抗 Prompt 注入模型审查官（`packages/agent-server/src/skill-auditor.ts`）**：
  - **L0 确定性静态与隐写检测**：枚举全部 `scripts/**` 路径/大小/SHA-256、提取内联命令与被屏蔽 `hooks`、汇总依赖声明，扫描高危命令模式、提示词劫持诱饵，以及 Unicode Tag（`U+E0000–U+E007F`）、零宽字符、BiDi 双向控制符与伪造系统边界标签（`<system>` / `<METIS_*>` / `<|im_start|>`）；命中隐写或伪造标签立即将 L0 风险地板抬升至 `high_risk`；
  - **L1 零工具 `sidecar` 对抗审查官（`MetisSkillLlmAuditor`）**：复用 `FastDecisionService` 在零工具瞬态 `sidecar` 沙箱（`$METIS_HOME/work/sidecar`、`origin: 'sidecar'`、`sandbox: 'read-only'`、`onAsk: 'deny'`、`mcpServers: []`，轮次结束 `finally` 物理销毁）中通读技能文本与脚本，核对“声称行为与实际代码是否一致”；采用 **128-bit 随机 `boundaryNonce` 边界封装 + `L0001 | ` 行号 Spotlighting** 阻断语流劫持，并以 **64-bit `canaryNonce` 严格 JSON 契约**实现 fail-closed（任何格式损坏、金丝雀失配或超时均判 `inconclusive` / `needs_review`）；
  - **单调风险地板与覆盖率诚实护栏**：`mergeSkillAuditVerdict` 强制计算 `finalRisk = max(l0StaticRisk, l1LlmRisk, coverageRisk)`——即便模型被诱导输出 `low_risk` 也无法拉低 L0 发现或超预算大文件/二进制文件带来的 `partial` 覆盖率风险；离线或未配置模型时自动降级为纯 L0 审计报告，绝不阻塞使用，且人类始终握有写入 `trusted` 状态的唯一决定权。

### 4. 零依赖外部多源包管理、统一控制面与桌面端体验（M3–M5）

- **零依赖多源包管理与安全解包（`MetisSkillPackageManager` + `skill-archive.ts`）**：
  - `packages/agent-server/src/skill-archive.ts` 基于 Node 原生 `node:zlib` 实现纯 TypeScript `.tar`/`.tar.gz`/`.zip`/`.skill` 解包器，强制拦截 Zip-Slip / Tar-Slip、软硬链接、设备节点、超 `50 MiB` 解压体积与超 `512` 文件上限；
  - `packages/agent-server/src/skill-package-manager.ts` 统一支持 5 类外部来源：① **GitHub / Git**（优先 HTTPS codeload `.tar.gz`，私有/自定义仓走 `git clone --depth 1 --filter=blob:none` 且强制 `GIT_TERMINAL_PROMPT=0`、`core.hooksPath=/dev/null`、`protocol.file.allow=never`、`protocol.ext.allow=never` 与 `--` 参数隔离，自动识别 `.claude-plugin` 仓库并显式报告已跳过的 `hooks/` 与 `.mcp.json`）；② **npm Registry**（直拉 packument 与 `.tgz` 并强制校验 `sha512` SRI，仅解压技能目录，**0 `npm install` / 0 `postinstall` 执行**）；③ **`.well-known/agent-skills/index.json`（v0.2.0）/ URL / 归档**（校验 `sha256` 摘要并复用逐跳重定向校验的 DNS/IP SSRF 防护）；④ **本机与项目依赖显式发现导入**（按需只读扫描 `~/.claude/skills`、`~/.agents/skills`、`~/.cursor/skills`、`~/.codex/skills` 与 `node_modules/*/skills` 供用户挑选导入）；
  - **两阶段安装与三步更新流**：安装经 `preview`（`$METIS_HOME/tmp/skill-stage/<stageId>` 10 分钟 TTL 沙箱 + L0/L1 审计）→ `apply`（校验 `expectedContentHash` 原子落盘并写入锁文件、角色范围与信任记录）；更新经 `check-updates`（含本地手改 `locallyModified` 检测）→ `update(preview)`（生成 `SKILL.md` 与全部 `scripts/*` Unified Diff + 增量审计）→ `update(apply)`（防覆盖未确认本地手改并重新钉死新哈希）。
- **统一运行时路由扩展与 `metis.config` 红线收口**：
  - `@metis/protocol/runtime` 在 `METIS_RUNTIME_ROUTES` 新增 6 条技能管理路由（`/api/metis/runtime/skills`、`skills/install`、`skills/check-updates`、`skills/update`、`skills/discover-local`、`skills/audit`），总路由数由 31 条扩展至 **37 条**，并同步补齐 `@metis/client-core` `MetisRuntimeClient` 方法与 `Cache-Control: no-store` 保护；
  - `MetisConfigService` 扩展 `target: 'skill' | 'skills'`（支持读摘要/详情/审计与托管技能变更提议），将 `write_skill` 纳入不可降级的 `PROTECTED_CONFIG_WRITE_OPS`（`ask_strict` 全局基线红线），且严禁经 `config_propose` 为外部未审代码直接签发 `trusted`。
- **桌面端管理与会话渲染契约**：
  - Desktop 设置弹窗新增紧邻「角色与权限」的 **「技能」标签页**（方向 A 列表–详情双栏工作台 `SettingsSkillsTab`，右栏原地承接 L0+L1 准入审计、Unified Diff 与 `allowedRoles` 多选芯片条，零嵌套二级弹窗；辅以 `Mod+K` 与 Composer `/` 菜单底部 `管理技能…` 快捷直达）；
  - 会话轨迹 `SkillToolCard` 遵循无框脊线（Zero-Card Editorial Flow），隐藏内部 `metis-skills` MCP 徽标，将 `skill_load` 与 `skill_run` 默认折叠为高密度单行脊线（按需展开结构化详情或流式终端输出，绝不将数百行 `SKILL.md` 原文倾倒进对话流）。

## 影响与权衡

- **正面收益**：
  - DSH 与全部外部 ACP 引擎实现 100% 统一的技能发现、目录注入、`/<skill>` 调用与 `skill_load`/`skill_run` 体验，彻底消除跨引擎割裂与宿主机目录越界污染；
  - 「严进宽用」将高成本安全审阅收敛到引入与更新一次性关卡，L0+L1 抗注入摘要大幅降低人工核验负担，同时通过 `allowedRoles` + 哈希钉死能力票据，使只读与执行角色都能安全、免弹窗、低上下文开销地完整运行已信任技能；
  - 外部多源安装与更新保持零新增第三方运行时依赖、零 `postinstall` RCE 风险与完整 `check → diff → apply` 供应链可审计性。
- **代价与约束**：
  - 每次 `skill_run` 与目录查询需执行实时目录/脚本 SHA-256 校验，对包含超大附件的技能目录存在轻微 I/O 成本（通过 `256 KiB` 单文件上限、跳过 VCS 元数据与目录摘要去重控制在毫秒级）；
  - DSH 剥离依赖 `@metis/dsh-adapter/null-skills` 持续匹配上游 `ctx.skills` 服务契约，上游升级时需继续由 `packages/dsh-adapter` 承接适配并通过 `pnpm run verify:contract` 门禁；
  - 第三方技能中的 Claude/OpenClaw 专有 `hooks` 与跨进程自定义 MCP 配置不会被自动激活，用户在准入审计视图中会看到明确跳过提示，需按需以 Metis 受管 MCP 目录或角色规则显式配置。
