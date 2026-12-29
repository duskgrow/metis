# 0013. 三层角色编排、动态 Prompt 编译、增量覆写与统一执行配置胶囊

- 状态：已接受
- 日期：2026-12-24

## 背景

在 [ADR 0011](./0011-unified-host-runtime-and-event-contract.md) 引入声明式角色（`MetisRoleSpec`）、四态权限求值与跨引擎委派，并在 [ADR 0012](./0012-metis-work-os-kernel.md) 建立 Work OS 微内核之后，端到端真实运行暴露出六类系统性缺口（调研依据见 [Super-Agent 与多角色编排范式调研](../research/super-agent-and-role-orchestration.md)）：

1. **角色边界与定位模糊**：旧版 `default`（主控编码）既缺少清晰的“何时亲自动手 vs 何时委派”决策门控，其 ID 命名又将“默认位置”与“角色职业”混为一谈；旧版 `router` 仅放行 `explorer` 且 `maxDepth: 1`，无法承担 Work OS 顶层 Super-Agent 职责，且在 Desktop 侧栏被命名为“规划助手”，与 `planner` 产生心智冲突。
2. **父角色对可用 Profile 彻底失明**：`composeMetisPromptStack()` 仅接收当前单个角色，不向模型注入实时可用角色目录、能力/成本/交互模式或 `useWhen / avoidWhen` 路由矩阵；`metis-agents` MCP schema 剥离了参数说明（隐去 `wait` 默认 `false`、`mode` 默认 `one_shot` 等关键语义）；`router` / `planner` 无 `metis.config` 权限甚至无法自查角色列表。
3. **运行时管道存在重复注入与断层**：
   - `AgyRoleCompiler` 将 `role.prompt` 同时写入 `agent.md` 与 `_meta.antigravity.systemPrompt.append` 造成双倍重复注入，且创建会话时未传 `modelId` 导致模型家族校准退化为 `generic`；
   - 委派深度耗尽（`delegationDepth >= effectiveMaxDepth`）时未从工具面裁除 `metis-agents`，也未告知子代理不可再委派；`continuable` 子代理未收到子代理身份信封；
   - `runtime.effort` 在运行时零消费，`runtime.preferredModel` 未在主会话创建时生效；
   - Work OS `MetisHostExecutorDriver` 未调用 `resolveRoleForWorkKind()`，Prompt Stack Layer 3 `workContext` 在生产路径零写入；非 AGY 外部 ACP 引擎绕过了角色 Prompt 注入。
4. **全量覆写冻结内置演进**：用户仅修改某个内置角色的模型或思考强度时，`saveRole` 会将整份内置 Prompt、权限与委派配置全量拷贝落盘至 `$METIS_HOME/roles/<id>.md`，导致后续内置边界与调度优化永久无法触达该用户。
5. **委派字段冗余**：`delegation.allow` 与 `delegation.allowedSubagents` 双轨取交集，极易造成配置错位。
6. **Desktop 输入区配置割裂**：角色位于底栏左侧，模型与思考强度位于右侧，三者既无物理归属又无数据联动（切换角色不自动带入预设模型与 `effort`），且在体系稳定后将低频模型切换常驻展开为多个独立触发器，违背 [Metis 界面设计指南](../design/guide.md) 的按频次分层原则。

## 决策

### 1. 确立三层角色金字塔与成对中枢命名（兼容别名迁移）

将内置 6 个引擎中立规范角色收敛为清晰的三层无环拓扑，并将「角色身份」与「默认角色地位」解耦：

| 层次 | 规范 ID | 中文名 | 职责定位与核心边界 | 默认委派拓扑 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 跨任务控制面** | **`chief`** | **工作幕僚** | Work OS 常驻 Super-Agent（Desktop 控制室 CoPilotDock 称「全局幕僚 / 空间幕僚」）：面向人类收口目标、维护 Work 账本、签发 Mandate、守护注意力防火墙（静默推进，仅在需拍板/待验收/卡死时升级）；**严格只读代码区，绝不写代码或跑终端命令**；标记 `delegatable: false` 防止下层倒挂调用。 | `allow: ['explorer', 'planner', 'orchestrator']`，`maxDepth: 2` |
| **L2 任务负责层（默认）** | **`orchestrator`** | **任务编排** | 普通对话的默认角色（`isDefault: true`，`DEFAULT_ROLE_ID = 'orchestrator'`），亦承接 `chief` 派发的工程类 Work 端到端交付：执行 Intent Gate，单点小改直接完成，复杂/多模块任务按 6 段契约调度 `explorer` / `worker` / `reviewer` 及自定义专员，独占 `metis.config`。 | `allow: ['*']`（动态排除 `delegatable: false`），`maxDepth: 2` |
| **L2 任务负责层（规划）** | **`planner`** | **架构规划** | 战略规划与架构设计角色：**绝不修改业务源码或执行命令**（后续 [ADR 0019](./0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md) 进一步收回其工作区写权，改为严格只读并通过 `work_signal(report_artifact)` 写入 `$METIS_HOME` 托管虚拟槽位，由人类按需显式沉淀至仓库 `docs/`）；执行「意图判别 → 阻断歧义澄清 → `explorer` 事实核查 → 托管落盘方案 → 停止交接」。 | `allow: ['explorer']`，`maxDepth: 1` |
| **L3 叶子专员（探索）** | **`explorer`** | **探索调研员** | 严格只读代码库与文档快速侦察员（`onAsk: 'deny'`），并行搜读并返回带 `file:line` 证据的结构化结论。 | `allow: []`，`maxDepth: 0` |
| **L3 叶子专员（执行）** | **`worker`** | **执行子代理** | 专注单目标契约内代码实现、重构与真实命令验证的独立执行手，严禁越界重构与递归委派，遇阻塞即带证据停机上报。 | `allow: []`，`maxDepth: 0` |
| **L3 叶子专员（审查）** | **`reviewer`** | **对抗审查顾问** | 单轮新鲜视角只读对抗审查与架构顾问（`interaction: 'one_shot'`、`onAsk: 'deny'`），Default-FAIL 立场，只报告有证据的 `Critical / Major / Minor` 缺陷与手术式修复建议，不改码不追问。 | `allow: []`，`maxDepth: 0` |

- **历史 ID 零破坏别名**：在 `@metis/protocol` 与 `MetisRoleRegistry` 声明规范别名映射 `LEGACY_ROLE_ID_ALIASES = { default: 'orchestrator', router: 'chief' }`。外部接口、已有 `$METIS_HOME/sessions-meta.json`、旧客户端请求以及用户历史 `$METIS_HOME/roles/default.md` / `router.md` 覆写文件均透明解析至新规范 ID（若新 ID 文件已存在则新 ID 优先）。
- **收敛冗余委派字段**：以 `delegation.allow` 作为唯一委派白名单真源；解析层继续容忍历史 `allowedSubagents` 并在求值时向后兼容，但内置角色定义、新序列化输出与 UI 编辑器统一收口至 `delegation.allow`。

### 2. 声明式 `dispatch` 元数据与「增量覆写（Patch Override）」存储模型

- **结构化调度元数据（`MetisRoleDispatchMetadata`）**：在 `MetisRoleSpec`（保持 `schemaVersion: 1`）新增可选 `dispatch` 字段：
  - `category`: `'coordinator' | 'orchestrator' | 'planner' | 'executor' | 'explorer' | 'advisor' | 'specialist'`
  - `costTier`: `'low' | 'medium' | 'high'`
  - `delegatable`: `boolean`（默认 `true`；`chief` 显式设为 `false`）
  - `useWhen`: `readonly string[]`
  - `avoidWhen`: `readonly string[]`
  - `outputContract`: `string`
  - 对未声明 `dispatch` 的用户自定义角色（如 `image-gen`），动态编译器自动由 `description`、`capabilities`、`sandbox`、`delegation.interaction` 与 `runtime.preferredModel` 推导路由行，确保开箱可被发现与调度。
- **增量覆写模型（`extendsBuiltin` + `promptAppend`）**：
  - 用户对内置角色仅调整偏好模型（`runtime.preferredModel`）、思考强度（`runtime.effort`）、引擎亲和、委派或权限局部项时，`$METIS_HOME/roles/<id>.md` 可使用增量格式（`extendsBuiltin: true` + 仅包含差异字段，正文可选作为 `promptAppend` 追加，不拷贝内置 `prompt`）。
  - `MetisRoleRegistry` 读取时将最新 `BUILTIN_METIS_ROLES` 与用户增量覆写合并（深合并 `runtime` / `dispatch` / `permissions.defaults` 等局部字段，追加 `promptAppend`）；删除覆写文件即无损回退内置默认。
  - **兼容历史全量覆写**：仍完整支持既有全量 `.md` 文件（显式完全自定义 Prompt 场景）；在读取历史全量覆写且正文与旧版内置提示词完全一致（即用户当年仅改了模型/委派）时，UI 提供清晰提示与一键转为增量覆写的能力，避免锁死内置升级。
- **开箱即用模型与思考强度透传**：
  - 统一在主会话创建（`host-runtime.ts`）、跨引擎委派（`metis-delegation-service.ts`）及 Desktop 草稿切换角色时消费 `role.runtime?.preferredModel` 与 `role.runtime?.effort`（显式请求参数优先于角色偏好，角色偏好优先于引擎默认）。
  - 角色模型路由先于引擎默认选择：`acp:<driver>/<model>` 限定、`engineAffinity` 或已启用 ACP 引擎模型目录可将裸模型 ID（如 `gemini-4-neon`）路由到对应 ACP 引擎；无模型/未限定 provider 的 `QuickSummonBar` 后台派发与 Work 执行器同样生效，不再把 ACP 模型交给 DSH 后静默回退到默认模型。Desktop 保存角色时把已知归属的裸 ACP 模型规范化为 `acp:<driver>/<model>`。

### 3. 动态 Prompt 编译器与三层边界闭环

将 `packages/agent-server/src/prompt-stack.ts` 升级为引擎无关的动态 Prompt 编译器（`composeMetisPromptStack` 接收 `role`、`availableRoles`、`delegationContext`、`modelId`、`workContext`）：

1. **Layer 1 `metis-identity`**：平台身份、`$METIS_HOME` 边界、Glass Box 与 `REFUSAL_IS_FINAL`。
2. **Layer 2A `metis-role-persona`**：角色强身份宣言（IS / IS NOT + Intent Gate + 退出/交接协议）+ 经准确 `modelId` 匹配的模型家族校准段（`gemini` / `claude` / `gpt` / `generic`）+ `promptAppend` / `promptOverlays`。
3. **Layer 2B `metis-runtime-boundaries`（代码实时生成，零漂移）**：
   - **运行时自我认知（`<ROLE_BOUNDARIES>`）**：准确注入当前 `roleId`、沙箱级别、可写路径白名单、禁止能力、剩余委派深度（`depth / maxDepth`），以及遇到越权请求时的明确交接出口；
   - **被委派子代理信封（`<DELEGATED_SUBAGENT>`）**：覆盖 `one_shot` 与 `continuable` 全部子代理，声明父角色、生命周期模式、8.5 KiB 回传预算与结构化汇报规范；
   - **权限与深度感知的动态委派表（`<DELEGATION_ROSTER>`）**：仅当 `canDelegate && remainingDepth > 0` 时，按 `delegation.allow` ∩ `delegatable !== false` 过滤 `availableRoles` 生成紧凑调度表（含角色 ID、定位、能力/沙箱、交互模式、模型/成本档、`useWhen` / `avoidWhen`）与 6 段契约及 `wait`/`mode` 默认语义；当 `remainingDepth === 0` 时显式声明不可再委派并同步从工具面机械剥离 `metis-agents`。
4. **Layer 3 `metis-work-context`**：真实注入绑定 Work 的精炼快照（`id` / `status` / `title` / `livingSpec` / `acceptance` / 关键指针）或 `chief` 活跃前沿态势摘要。

同时落实现场管道修复：
- **消除 AGY 双倍注入与 `modelId` 丢失**：`agent.md` 仅输出 YAML 元数据与 `tools:` 白名单（不再重复正文 `role.prompt`），完整动态 Prompt Stack 统一经 `_meta.antigravity.systemPrompt.append` 注入；`acpService.createSession` 提前接收目标 `modelId`（`req.model ?? resolvedRole.runtime?.preferredModel`）供 `compileRole` 准确校准。
- **补齐工具 Schema 与纠偏拦截**：在 `MAX_AGENTS_TOOLS_SCHEMA_BYTES`（`1,700 B`）预算内补齐 `agent_spawn` / `agent_send` 关键参数说明（明确 `wait` 默认 `false`、`mode` 默认 `one_shot`、`output_path` 语义），与 DSH 原生工具定义保持语义一致；`PreToolUse` Hook 与 `SessionPolicyRegistry` 拦截越界工具时返回角色边界纠偏提示。
- **全引擎与 Work OS 对齐**：未传 `roleId` 时统一回落至 `DEFAULT_ROLE_ID`（`orchestrator`），避免 MCP 与 Prompt/Hook 分裂；非 AGY 外部 ACP 引擎在首轮提示前提供结构化角色边界上下文兜底；`MetisHostExecutorDriver.start()` 接入 `resolveRoleForWorkKind()` 绑定规范角色。

### 4. Desktop 输入区统一执行配置胶囊（方向 2）

遵循 [Metis 界面设计指南](../design/guide.md)「按频次分层、去框化低噪、Provider 中立、键盘优先」原则，在 `FloatingComposer`（同时服务主对话与 `CoPilotDock`）落地 **单一执行配置胶囊 + 同屏复合弹层（方向 2）**：

- **触发胶囊**：将原先分散在左右两端的角色、模型、思考强度收敛为右侧发送键旁单一去框化紧凑槽 `[ ◈ 角色 · 模型 · 思考力度 ▾ ]`（窄窗下自动优雅收敛次要元信息，零折行；活跃会话角色锁定以轻锁图标表达；偏离角色预设时以微圆点标识“已微调”）。
- **复合弹层**：点击向上锚定展开三段式同屏面板：
  1. **角色区**：草稿态可切换（每行展示角色名、沙箱徽标及预设模型/effort），活跃态折叠为只读身份头；切换角色即时自动联动预设模型与思考强度；
  2. **模型区**：支持搜索、按 Provider 分组动态渲染可用模型；
  3. **思考强度区 + 预设回写**：严格按当前选中模型能力元数据动态渲染（`none` 隐藏 / `toggle` 开关 / 任意长度 `levels[]` 分段条）；当相对角色预设发生微调时，提供一键 **「恢复角色默认」** 与 **「存为该角色默认」**（直接调用角色 API 写入增量覆写，省去跳转设置页）。
- **键盘无退化**：继续保留 `Shift+Tab` 轮转草稿角色与 `⌘⇧E / Ctrl+Shift+E` 快捷调节思考强度，并同步将 `CoPilotDock` 定位更新为 `chief`（工作幕僚），在 `WorkItemHomeView` 新建对话按事项阶段智能推荐角色（`shaping` → `planner`、`active` → `orchestrator`、`review` → `reviewer`）。

## 分阶段落地路径

1. **Phase 1（契约、增量覆写与动态 Prompt 编译）**：扩展 `@metis/protocol/roles`（`dispatch`、`extendsBuiltin`、`promptAppend`、`isDefault`、`LEGACY_ROLE_ID_ALIASES`、`DEFAULT_ROLE_ID = 'orchestrator'`）、升级 `MetisRoleRegistry` 增量合并与别名兼容、重写 6 个强边界内置角色与动态 `composeMetisPromptStack()`、更新 `metis-agents` 工具描述与单元测试。
2. **Phase 2（运行时止血、模型/Effort 透传与 Work OS 闭环）**：修复 AGY 双倍注入与 `modelId` 丢失、打通 `preferredModel` + `effort`、深度耗尽剥离 `metis-agents`、全子代理信封、缺省角色统一与非 AGY 兜底、拦截纠偏文案、接通 `work-executor-driver` 与 `workContext` Layer 3。
3. **Phase 3（Desktop 单一执行配置胶囊与角色 UI 统一）**：实现方向 2 统一执行配置胶囊与复合弹层、一键存为角色默认（增量覆写）、更新 `CoPilotDock`（`chief` 工作幕僚）/`WorkItemHomeView`/`SettingsRolesTab`、同步更新 `docs/architecture.md` / `docs/work-system.md` / `docs/design/guide.md` 并通过全量 `pnpm run ci`。

## 影响与权衡

- **正面影响**：消除跨任务与单任务角色冲突，让模型对自身边界与全局可用专员形成实时、零漂移的认知；用户通过增量覆写仅配模型与思考强度即可持续享受内置能力升级；Desktop 输入区从 3 处割裂控件收敛为高频低噪的统一配置胶囊。
- **代价与约束**：过渡期内需维护 `default → orchestrator` 与 `router → chief` 别名解析及旧全量 `.md` 兼容逻辑；动态委派表需严格控制字节紧凑度，避免在角色数量增多时挤占首轮上下文（硬预算截断与精炼摘要保护）。
