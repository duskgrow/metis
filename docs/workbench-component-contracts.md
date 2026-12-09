# Metis 工作台原生组件契约（Draft）

本文帮助后续实现者与评审者把已确认的工作台体验转化为可验证的原生探针和小切片实现。[工作台体验与设计边界](workbench-experience.md)是体验正本；[Metis 架构](architecture.md)与 [ADR 0006](decisions/0006-use-gpui-kit-for-mvp-ui.md)决定工程边界；[产品范围与里程碑](product-scope.md)持有交付状态、唯一下一阶段和后续顺序，本文不另排计划。

## 当前接手入口

实现保持 crate-private，模块组成见 [workbench 代码](../crates/metis/src/workbench/mod.rs)。无上下文读者按以下地图进入代码、rustdoc 和测试，本文不复述 API：

- 纯行为与本地状态：[`identity.rs`](../crates/metis/src/workbench/identity.rs)、[`stats.rs`](../crates/metis/src/workbench/stats.rs)、[`history.rs`](../crates/metis/src/workbench/history.rs)、[`focus.rs`](../crates/metis/src/workbench/focus.rs)。
- 主题与基础适配：[`theme.rs`](../crates/metis/src/workbench/theme.rs)、[`markdown.rs`](../crates/metis/src/workbench/markdown.rs)、[`disclosure.rs`](../crates/metis/src/workbench/disclosure.rs)。
- 原生 Session 纵切：[`session.rs`](../crates/metis/src/workbench/session.rs)及其 `session/` 子模块（含 Worktree 差异审查 [`diff_review.rs`](../crates/metis/src/workbench/session/diff_review.rs)、审批条 [`approval_dock.rs`](../crates/metis/src/workbench/session/approval_dock.rs)、用户询问分步决策区 [`question_dock.rs`](../crates/metis/src/workbench/session/question_dock.rs)、后台任务伴随 rail [`jobs_rail.rs`](../crates/metis/src/workbench/session/jobs_rail.rs)、Work 视图与统一注意力组件 [`work_view.rs`](../crates/metis/src/workbench/session/work_view.rs)、Work 投影与 `work/follow` 桥接 [`work_bridge.rs`](../crates/metis/src/workbench/session/work_bridge.rs)、多会话恢复状态 [`restore_state.rs`](../crates/metis/src/workbench/session/restore_state.rs) 以及容器解耦的模型设置面板 [`models_settings.rs`](../crates/metis/src/workbench/session/models_settings.rs)）；Host 快照与有序事件的纯适配位于 [`host_projection.rs`](../crates/metis/src/workbench/session/host_projection.rs)，交互覆盖从 [Session 测试](../crates/metis/src/workbench/session/tests.rs)和 [review 测试](../crates/metis/src/workbench/session/review_tests.rs)进入。
- Host 接入：[`local_host.rs`](../crates/metis/src/workbench/session/local_host.rs)管理 desktop 共享的 Host 接入和各 Session 的传输，接入侧栏的项目操作；[`host_bridge.rs`](../crates/metis/src/workbench/session/host_bridge.rs)生成单个 Session 的投影并转发动作。提示词与审批闭环见 [Session 传输集成测试](../crates/metis/tests/session_transport.rs)，产品冷启动流程见 [Workbench 冷启动测试](../crates/metis/src/workbench/session/cold_start_tests.rs)。

Composer 从 Host 读取模型目录，Send 和队列派发都携带当前模型与 Effort。Workbench 通过来源 Session 所属项目组合获取 `git/status` 与 `git/diff`（`WorkspaceDiffOverview`），只显示当前审查代际的结果；补丁呈现在 Session 右侧的 review rail，统一列出已跟踪与未跟踪文件并在超出 512 KiB 文本预算时降级为按需单文件差异加载。Subagent 暂为返回占位。`FocusTopology` 的方向移动待绑定产品键位。

本文保持 Draft。纯行为测试、生产组件的 GPUI 无头验证和真实 Host 集成的覆盖范围见第 7 节。

## 1. 规范来源与冲突处理

- **领域事实与工程能力轨**：真实 Harness 行为、架构、已接受 ADR，以及当前锁定的 gpui-kit 源码/API，决定 Host 事实、依赖边界与可实现能力。gpui-kit 实际版本以 `Cargo.lock` 为唯一 SSOT，本文不手抄版本号。
- **体验契约轨**：[工作台体验与设计边界](workbench-experience.md)决定已确认的体验语义，Work 视图与注意力分层的设计简报见 [work-view 设计简报](design/evidence/work-attention-brief.md)。本文只能映射这些决策，不能自行改写。

同一问题同时涉及两轨时，分别记录事实限制与体验缺口。不得虚构 Host 能力，也不得因工程限制自动降级体验。gpui-kit 未公开提供的组件、插槽或行为不得假定存在；先用最小 probe 确认，再评审本地薄适配或上游改动，并由体验评审决定如何满足已确认契约。

## 2. 身份、视图与本地状态

领域归属、展开、视图与 rail 体验以[体验正本](workbench-experience.md)为准；本章只固定逻辑身份、原生导航状态与归属校验。

### 2.1 逻辑身份

实现使用类型化逻辑身份，不以显示名称或可见行号充当持久身份；具体父子组成见 [`identity.rs`](../crates/metis/src/workbench/identity.rs)。文件和默认 Diff 属于 Worktree，Subagent 属于父 Session 且不进入领域 Session、Commands 或 Inbox，审批引用原 ToolCall；Queue item 和本地控件也使用稳定 ID。

`FocusAnchor` 以视图、语义区域和稳定 item ID 描述本地焦点，在渲染时解析为仍存活的原生目标；目标失效时回退到合法区域，不要求 GPUI 元素跨视图永久存活。字段与回退规则见 [`history.rs`](../crates/metis/src/workbench/history.rs)和 [`focus.rs`](../crates/metis/src/workbench/focus.rs)。

### 2.2 三套展开状态

`SessionNavigation` 分别持有 Project、Worktree 和父 Session Subagent 的展开状态，三者互不重置；原生 Tree 只保存投影，不是这些集合的正本。具体字段见 [`navigation.rs`](../crates/metis/src/workbench/session/navigation.rs)。

### 2.3 `MainView` 与路由归属

`MainView` 区分 `Session`、父 Session 下的只读 `Subagent` 以及文档流 `WorkItem { item_id }`。原生实现遵循体验正本的四层容器语义分层：主区承载核心工作流（`Session` / 只读 `Subagent` / `WorkItem`），Session 级阻塞性决策（`ApprovalDock` 与 `QuestionDock`）作为 Composer 顶部 Decision Dock 留在主区内以维持时间线与 Diff 可见性；伴随式检查器挂载为右侧非阻塞 `Rail`（专注于当前 Session 工具：Worktree 作用域的 `ReviewRail` 与 Session 作用域的 `JobsRail` 互斥共用单一槽位）；工作流内领域配置挂载为右侧 `Sheet`，内容组件与外层容器解耦（如 `ModelsSettingsPanel` 通过 `ModelsSettingsBackend` 注入数据与动作，不绑定特定容器外壳）；应用级 / 破坏性确认与后续完整应用偏好归属居中 `Dialog` 或独立 Preferences 视图。Diff 与 Jobs 都不是独立视图，而是 Session 内的设备本地伴随 rail：前者属于 Worktree，来源 Session 只负责连接、关闭后的焦点与本地状态恢复；后者属于当前 Session，切 Session 时保持开启并切换到新 Session 投影同时取消旧流；打开或关闭任一 rail 与右侧 `Sheet` 均不进入 Back/Forward，也不改变选中的 Session。`WorkItem` 与 `Subagent` 均纳入 Back/Forward 历史并在返回时恢复来源视图焦点与滚动锚点；`WorkItem` 面向独立 Work 账本存储，非空 `item_id` 跨 Session 快照刷新保持可路由，缺失条目在视图内诚实呈现。类型见 [`history.rs`](../crates/metis/src/workbench/history.rs)，rail 与 `Sheet` 接入见 [`session.rs`](../crates/metis/src/workbench/session.rs)。

路由恢复、深链或 Back/Forward 必须先校验目标存在性及父子、Session、Worktree 归属。非法或跨归属目标不得定位隐藏内容，应清理导航意图并回退到合法 Session 视图。

Back/Forward 只恢复视图和本地导航上下文，不回滚 Host 连接、Session 历史、审批决定、执行结果、验证或审查事实。领域事实来自 Host 快照和有序事件；本地视图历史不是另一份可漂移正本。

### 2.4 Host 接入与窗口生命周期

组件入口为 [`local_host.rs`](../crates/metis/src/workbench/session/local_host.rs) 的 `ActiveHost` 与 `ActiveSession`；多 Session 冷态保留与重启恢复由 [`restore_state.rs`](../crates/metis/src/workbench/session/restore_state.rs) 的 `RestoreStateStore` 负责，单窗 16 个活跃 Session 上限触发 LRU 淘汰时保留被淘汰 Session 的草稿与滚动锚点，并通过原子读写 `<stateRoot>/workbench-state.json` 在桌面端重启后恢复工作区/Session 选区与草稿。第二实例和关闭窗口的体验语义分别见体验正本的[领域归属与导航](workbench-experience.md#领域归属与导航)与[状态语义](workbench-experience.md#状态语义)，Host 发现、互斥与生命周期见 [Metis 架构](architecture.md#主机运行时)。

## 3. 最小语义令牌与主题写路径

### 3.1 单向解析

同一 Rust `MetisThemeSpec` 持有完整 `ResolvedTokens`，并单向生成 GPUI config 与 projection；`ThemeController` 持有当前完整快照并执行写入，产品组件读取该快照，不从 GPUI Theme 反读正本。config 与 projection 都由同一份值派生，没有独立维护的主题值。实际字段、单向写路径和 Light/Dark 配置重载顺序见 [`theme.rs`](../crates/metis/src/workbench/theme.rs)，对应 headless 覆盖见 [`workbench_theme.rs`](../crates/metis/tests/workbench_theme.rs)；本文不复制令牌或 API 清单。

主题切换允许重排，但当前视图、逻辑实体、FocusAnchor、文本选择、滚动锚点、草稿和待处理上下文必须保留。现有 Session/Theme 测试只证明其注入状态下的行为，不代替原生视觉验收。

### 3.2 语义与偏好边界

语义令牌优先复用 gpui-kit，Metis 只补产品独立语义；统计组件的私有样式不扩大为全局 token。Diff 保留原生 renderer，不虚构上游样式插槽。

当前运行时只实现 Light/Dark；高对比、文本缩放、密度和减少动效仍有未完成的实现与验证。后续文本缩放必须同时覆盖正文、metadata、Composer 和代码，重排不得丢失动作，状态也不得只靠颜色表达。

## 4. 组件与依赖边界

### 4.1 只通过 gpui-kit

遵循 ADR-0006，只经 `gpui-kit` 使用重新导出的 GPUI、Base、Component 和 assets，不新增直接 GPUI 依赖。实际组件组合和上游 API 以 [Session 实现](../crates/metis/src/workbench/session.rs)及[组件 probe](../crates/metis/tests)为准；不得把本文或隐藏入口当作稳定公共 API。

### 4.2 Metis 本地基础适配

当前 crate-private 适配包括 [`ThemeController`](../crates/metis/src/workbench/theme.rs)、[`AgentMarkdown`](../crates/metis/src/workbench/markdown.rs)和 [`Disclosure`](../crates/metis/src/workbench/disclosure.rs)，分别负责当前完整主题快照与单向写入、统一不可信 Markdown 策略，以及 controlled disclosure 的可聚焦 summary。职责和 API 以代码及 rustdoc 为准；它们不因单个切片而晋升 Stable。

### 4.3 产品组件职责

最小 Session 切片由 `Workbench` 组合 Navigation、Timeline 与 Composer，并由左栏顶部统一两段式 `Needs you (N)`、`Sessions / Work` 模式切换、主区 `MainView::WorkItem` 详情视图与 Session 顶栏单行绑定 Work pill 共同承载跨会话任务工作流。`MainViewController` 只拥有本地导航和焦点，Host projection 与 effect 从外部注入，renderer 不伪造领域事实。Navigation 持有三套展开状态；原生 Textarea/MessageScroller 是 draft、selection 与 scroll 实际恢复的唯一 owner，生产路径的 `NavigationState` 只保存视图历史及按 Session 的 FocusAnchor，不复制这些原生状态。具体组件树见 [`session.rs`](../crates/metis/src/workbench/session.rs) 与 [`work_view.rs`](../crates/metis/src/workbench/session/work_view.rs)。

Worktree Diff 已从 Session Header 接入右侧 review rail：打开/关闭、`Esc` 与关闭按钮的入口焦点恢复、真实 Host 补丁的 Unified/Split 查看、覆盖已跟踪与未跟踪文件的统一文件清单与计数、超出 512 KiB 整仓预算时的按需单文件浏览（含截断预览、二进制元数据、`Copy path` 与单文件重试），以及离线、空改动和错误状态。窗口足够宽时 chat 与 rail 并排并留出 gutter；1120 最小窗口改用 360px rail + 240px sidebar 的紧凑并排，更窄才覆盖 chat。同一 Worktree 的 Session 切换保留 rail 并把请求重绑到新来源，切换到其他 Worktree 关闭 rail。独立 [Editor](../crates/metis/tests/workbench_editor.rs)/[Diff](../crates/metis/tests/workbench_diff.rs) probe 仍只验证组件边界，不代表完整冷启动或 OS 原生验收已经完成。逐文件 reviewed、Feedback 与全局 Mark reviewed 动作仍待接入。Subagent transcript 尚无 Host 投影，因此继续保留不可交互的返回占位。

## 5. 关键行为契约

领域、视图与 rail、审批、Permission、Composer、Diff 和 Subagent 的体验语义均以[体验正本](workbench-experience.md)为准；本章只保留独立状态轴、原生实现不变量和三域数据边界。

### 5.1 ToolCall 与 Approval 使用独立状态轴

实现不得把相互独立的事实压成一个庞大 enum，至少需要分别表达：

- 连接与快照事实：在线、离线、重连、缓存、Host/Event 代际及最后已知状态。窗口接入状态由 [`HostAccessState`](../crates/metis/src/workbench/session.rs) 表达，Host ownership 与 mode 分别由 [`LocalHostOwnership`](../crates/metis/src/session_transport.rs) 和 [`HostMode`](../crates/metis/src/headless.rs) 提供；显示语义见[体验正本](workbench-experience.md#状态语义)。
- 执行事实：未执行、运行、成功、失败、停止、未知。
- 审批请求、提交和决定：请求与待决定/提交中状态、AllowOnce 或 Reject，以及失效、被取代或其他客户端已处理。
- 验证、代码变更和审查：各自独立的 pending、结果或未知，不从一个总状态推导。

普通工具和需审批工具始终使用同一 `ToolCallKey`、renderer 和 output 状态，更新对应 Entity/ElementId，不追加执行卡；Pending/Submitting 诊断与决定后的真实 output 分开。

### 5.2 授权提交与代际

- 当前投影和 `EffectHandler` 均由外部注入；测试中的 `Recorded` 和 `Unavailable` 都不代表 Host 接受。真实 Host 必须以快照和有序事件更新投影，effect 提交前重验目标归属、连接及适用的 Host/Event 代际；旧闭包不得提交，intent 不得被改写成本地 Host 事实。
- Session 权限预设由 Host 的 `permissions` 投影与 `permissionPresets/catalog`（随 `permission-presets/catalog-changed` 和重连刷新）共同驱动，切换经 `commands/execute` 派发 `/permission <preset>`，原生视图不得另存一份授权正本。Host 不支持目录或 Session 缺少 `permissions` 投影时静默隐藏选择器；`custom` 仅作派生只读展示，不进入可选列表也不允许派发 `/permission custom`（仍可切回目录内任意可选预设），未知预设按原始键名回退展示；离线、目录加载中或切换中保留最后已知预设并禁用触发器；切换到 `danger-full-access`（其 Host 审批策略为 `never`，不再逐次发起常规人工审批）或动态 `auto` 前须经居中 `Dialog` 显式确认，未确认前不派发命令，确认框在 Session 切换、断连、代际变更、目标下线或他端已生效时自动失效关闭。
- 单次工具授权（`AllowOnce`）仅作用于对应 `ToolCallKey`，不修改当前 Session 的权限预设；审批回答提交前必须校验 Session/call 归属、当前 Host/Event 代际和审批有效性，旧回答在断连、重连、被取代或其他客户端已决定后不得继续提交。
- 无 `callId` 的独立 Host 审批按 `(SessionKey, event_id)` 与连接代际 `generation` 独立投影，直接呈现在同一 `ApprovalDock` 中，绝不伪造 `TimelineItem::Tool` 卡片或渲染 `View tool call`；在线且代际匹配时提供 `Allow once` / `Reject`（提交中禁用并呈现 `Submitting…`，可重试错误行内展示），在 `Offline`、`Cancelled`、`Stale`（含无 live 句柄的历史记录）或容量溢出时失败关闭，明确展示原因并提供本地 `Dismiss`；异步到达不抢占焦点，持有焦点时消失或 `Dismiss` 回退至 Composer 输入区。
- Offline/Cached、Stale、Unknown 和 Not replayed 按体验正本投影为不同事实；Host 未确认执行结果时保持 `Execution: Unknown`，不由连接或本地重放行为推断执行结果。

纯 Host 适配器以完整校验后的快照和连续事件原子更新投影；重连快照只重建一次，live append 增量应用，保留的 Timeline 窗口有界。Assistant 瞬态帧按 attemptId 和连续 index 折叠为当前 Turn 的稳定文本项，opening baseline 恢复未结算前缀；durable settlement 替换瞬态项，abandoned 清除。增量和结算更新保留用户的阅读锚点。持久 `approval/asked` 与当前 `$events` 代际的唯一匹配请求同时存在时才允许回答；取消、决定、断代、实时候选歧义或容量溢出均失败关闭。由于 `$events.event_id` 不是 durable approval ID，同一 ToolCall 多个 durable 审批代际的未决请求保持 Stale，不按 `callId` 猜测请求的新旧；已确认决定仍按 outcome 投影。`cancelled`/`unavailable` 不映射成用户拒绝，`TOOL_NOT_STARTED`/`TOOL_OUTCOME_UNKNOWN` 也不映射成执行失败。Host 队列由 `session/observeState` 实时驱动；Timeline 已支持经由 `session/events` 向上加载历史并保持阅读滚动锚点。

### 5.3 Composer 原生连续状态

- 每个 Session 的原生 Textarea 和 MessageScroller 持有未提交草稿、选区和滚动位置。提示词提交直接走 `session/prompt`（`queue` / `steer`），在收到 Host 接收回执后清除本次提交的草稿，保留等待期间新编辑的内容。Send、Queue 与 Steer 的可用性遵循体验正本。
- 待执行提示词队列由 Host 托管，通过 `session/observeState` 实时投影，修改与移除走 `session/updateQueue`。稳定条目 `itemId` 用于定位、编辑、移除与焦点恢复；移除后聚焦相邻存活项，队列为空时回到 Composer。客户端使用 `metis:<deviceId>:<uuid>` 前缀的 `requestId` 区分本机与远端条目；`requestId` 仅用于未确认的传输重试，条目因 Host 优雅关闭被取消后重发必须生成新的 `requestId`。
- 并发编辑保护：开始编辑待执行条目时记录编辑基线；若 `observeState` 推来远端变更则对比基线并提示冲突而不静默覆盖；若提交编辑返回 `session/queue-item-not-found`，将编辑内容恢复至草稿区。
- 模型目录按连接加载，模型身份由 provider 和 model 共同确定。模型与 Effort 是 Session 级共享状态，通过 `session/selectModel` 提交并由 `modelSelection` 投影同步到所有客户端；在运行中或 Host 队列非空时切换模型需显式提示其作用范围。参见 [ADR 0023](decisions/0023-adopt-shared-session-model-and-host-queue.md)。
- Host 驱动的队列出队或消费更新不把焦点移入其他 Queue 行；只有用户显式移除时才把焦点交给相邻存活行。
- Session 视图的 Header 在运行中提供 Stop，走 `session/cancel`（保留待执行队列）。当 `active && !running && !queue.is_empty()`（如取消运行或崩溃恢复后）时，明确呈现队列暂停态，并区分停止当前轮次与清空队列，不隐式自动重放；执行状态以 Host 的 `TurnEnd` 为准，传输失败时反馈停止未完成并恢复 Stop 可用。
- streaming 和审批异步更新不得抢走 draft、其他工具或 popover 的焦点，也不得重置 selection/scroll；jump-to-latest 恢复 tail，按钮即将隐藏且仍持有焦点时先聚焦对应 ToolSummary，再移除或禁用按钮。

### 5.4 三域统计数据边界

Activity 只描述完整 Session 的执行活动与耗时；Usage 只描述 token 用量，不表示货币成本；Context 只描述下一次请求的上下文估算。三域分别使用独立 `Option`；某域缺失时只隐藏该域，不补零、不跨域推导，三域均不可显示时不保留空 dock，摘要与详情共用同一数据域投影。

零分母不得伪造为 0、NaN 或 Infinity；Usage 不得把部分 cache hit 显示成 100%，Context 不得从累计 Usage 反推，也不得强制分类和等于 projected tokens。精确公式、负值钳制、舍入、单位和显示格式以 [`stats.rs` 的 rustdoc 与同文件测试](../crates/metis/src/workbench/stats.rs)为正本，本文不再复制。

### 5.5 Diff、文本预算与只读 Subagent 原生不变量

- **结构化文本预算错误（512 KiB）**：Host 的 `git/budget-exceeded` 与 `project/budget-exceeded` 返回结构化错误详情（`limitBytes` / `actualBytes` / `operation` / `path`），客户端解析为 [`TextBudgetError`](../crates/metis/src/client.rs)，供上层精确降级而不落回不透明错误文本。
- **`WorkspaceDiffOverview`（`git/status` + `git/diff`）**：[`LocalProjectClient::workspace_diff_overview`](../crates/metis/src/session_transport.rs) 组合 `git/status`（`--porcelain=v1 -z`，并对子目录项目按 `repoPrefix` 归一化为工作区相对路径）与整仓 `git/diff`。整仓补丁在 512 KiB 预算内时返回 `FullPatch` 并与未跟踪状态条目去重合并（未跟踪文件显式标注 `Untracked` 与 `?`，即使已跟踪补丁为空也不误报无改动）；触发 `git/budget-exceeded` 时返回 `BudgetFallback`，保留完整文件清单并渲染预算横幅，不把整个 `ReviewRail` 折叠成 `Diff unavailable`。
- **按需单文件 `git/diff`（`allowTruncated: true`）**：[`DiffReview`](../crates/metis/src/workbench/session/diff_review.rs) 按审查代际隔离缓存单文件加载态（`NotLoaded` / `Loading` / `Loaded` / `Error`），选中未预加载的已跟踪或未跟踪文件时发起带 `allowTruncated: true` 的单文件 `git/diff`。Host 返回有界 UTF-8 按行补丁预览（`truncated`、`totalBytes`、`limitBytes`，客户端修复截断末 hunk 的声明行数以正常解析且不以截断结果覆写增删计数）、二进制元数据（`binary`、`totalBytes`）或未跟踪文件合成 unified diff（`untracked`）；截断横幅、二进制与空文件面板均提供 `Copy path`（将解析后的工作区路径写入剪贴板并反馈 `Path copied`），单文件错误隔离在当前文件并提供 `Retry`。
- **`project/read` 有界预览**：[`DshClient::read_project_file_preview`](../crates/metis/src/client.rs) 以 `allowTruncated: true`（及可选字节上限）返回 `ProjectReadPreview`（`content`、`truncated`、`total_bytes`、`limit_bytes`、`binary`），与 `git/diff` 共享同一 512 KiB 文本预算契约。
- **独立审查事实与本地布局边界**：Diff 和 reviewed/Feedback/Approval 的体验关系遵循体验正本；原生输入中的 patch、路径、行号和 annotation 目标必须来自当前 Worktree 的有效数据，reducer 不得互相补齐这些事实。review rail 的开关是设备本地布局状态，不写入 `MainView` 历史；打开不改变选中的 Session，关闭恢复来源 Session 的草稿、选区、滚动和 Diff 入口焦点；reviewed/Feedback 未接入时不得显示成已完成。
- **只读 Subagent**：组件组合只包含 Transcript 投影与来源导航，不创建 Session 动作区；continuable 等投影字段不得改变这个约束。

### 5.6 模型设置面板原生不变量

- `ModelsSettingsPanel` 与外层 `Sheet` 容器及 Host 传输层解耦，表单与导航完全由 `llm/listConfigurableProviders`、`settings/describe`、`credentials/describe` 与 `session/modelCatalog` 驱动，不针对具体 Provider 硬编码表单分支；外层主体禁用自身滚动，将滚动权分别交给左栏 `Providers` 列表与右栏表单正文两个平级区域，无嵌套纵向滚动。
- 唤起面板前先退掉短暂 `PopupMenu` 焦点层，再向 `FocusReducer` 压入 `FocusScope::Overlay("models-settings")`，并显式记录 Shell 触发句柄（顶栏 `Models…` 或 Composer `model-effort` 触发器）；按 `Escape` 或关闭只释放设置 `Sheet` 并恢复触发焦点，不关闭底层的 `ReviewRail`。
- API Key 输入框启用掩码与 `InputContentType::Password`，在捕获阶段拦截 `Undo` / `Redo`，`Debug` 实现脱敏；保存、放弃、清除密钥、切换导航项或 `Sheet` `on_close` 时均调用 `clear_secret_draft` 重置掩码并清空值与撤销栈。`design_probe` 对 `Role::PasswordInput` 强制输出 `value: null`，确保明文不进入 `elements.json`。
- 写入携带 `expectedRevision`，冲突时保留草稿并提供 `Reload latest`；Host 离线、启动中或只读时呈现状态横幅并禁用所有写操作；保存或删除完成后广播触发所有活动 Session 的 `ModelCatalog` 热刷新。

### 5.7 用户询问（Composer Question Dock）原生不变量

- `QuestionDock`（[`question_dock.rs`](../crates/metis/src/workbench/session/question_dock.rs)）固定挂载在 `session-composer-body-region` 之上；当同一 Session 同时存在待处理审批与用户询问时，按 `ApprovalDock` 在上、`QuestionDock` 在下的固定顺序以 `1px border_subtle` 分隔纵排，不互相覆盖，且仅在 `render_question_body` 内部维护单一有界纵向滚动容器，确保 `1120×760` 与 `125%` / `150%` 文本缩放下仍保留 `MIN_TIMELINE_HEIGHT = 240px` 与 Stats 页脚。
- 问答草稿按 `(SessionKey, event_id)` 隔离存储于 `ComposerSession`：同 `event_id` 在 `Submitting` → `Failed` 重试、`Offline` 断连或跨 Session 切回时完整保留步骤、所选项与自定义文本；切换 `event_id` 时重置草稿，不在 Session 间泄漏。
- 问题正文与 `detail`（含 `plan-review` 方案 Markdown）统一经 `AgentMarkdown` 与 `LinkConfirmation` 渲染（raw HTML 仅作文本、图片一律拒绝、链接仅完整 `https://` 经确认打开）；`intent: "approval"` 禁渲染 `Other` 输入，仅展示纯文本 `subject.name` 并严格忽略 `subject.icon`。
- 焦点拓扑在 `Approval` 与 `Queue` 之间注册 `Region::Question`：问题到达或状态变更不抢占已有焦点；问题消失且焦点正位于 `QuestionDock` 内时，焦点回退至 Composer 输入区。提交前由 `HostSessionBridge` 对 `generation` 与 `client_id` 失败关闭校验并切入 `Submitting` 防止重复提交；`Cancelled`、`Stale` 与 `Offline` 禁用提交/取消并由显式 `Dismiss` 清理。

### 5.8 后台任务（Jobs Rail 与 ToolCall 协同）原生不变量

- **单槽互斥与作用域分离**：Layer 2 右侧伴随 `Rail` 同一时刻至多打开一个——`ReviewRail` 绑定 Worktree 作用域，[`JobsRail`](../crates/metis/src/workbench/session/jobs_rail.rs) 绑定 Session 作用域，二者共用 `ShellLayout`（宽屏 `380px`、紧凑 `360px`、窄窗覆盖与 `480px` 主阅读轴底线）。打开 `ReviewRail` 会关闭 `JobsRail` 并立即取消其展开任务的 `job/follow` 流；切换 Session 时 `JobsRail` 保持打开并切至目标 Session 投影，同时立即取消前一个 Session 上已展开的 `job/follow` 流并重置展开状态。
- **单滚动所有权与按需单流约束**：`JobsRail` 仅在 `jobs-rail-body` 维护唯一一个纵向 `overflow_y_scroll()` 容器，展开输出区直接位于同一滚动流内（零嵌套滚动条）。仅在展开任务时发起 `job/follow`，展开另一任务前先 `unfollow` 旧任务，折叠或关闭时立即 `unfollow`，确保每个 Session 至多一条活跃输出流；重连后按保留的 `next_offset` 续跟，客户端尾部缓冲硬上限 `128 KiB`，并显式呈现通道标签（`stdout` / `stderr` / `log`）、截断、`lossy`、`gap_detected`、`spill_paths` 与流错误。
- **`ToolCall <-> Job` 共享身份不变量**：`SessionJobsProjection` 按 `ToolCallKey`（优先 `rootCallId` 回退 `callId`）将后台任务摘要挂载到时间线既有 `ToolCall` 卡片行内（[`tool_call.rs`](../crates/metis/src/workbench/session/tool_call.rs) 与 [`timeline.rs`](../crates/metis/src/workbench/session/timeline.rs)），零重复卡片；行内展示实时七态摘要、`Inspect output`（打开 `JobsRail` 并订阅该任务输出）与 `Stop`（仅 `Running` 且在线时可用，发起 `job/kill` 并乐观进入 `Stopping`）。`JobsRail` 仅对 `tool_call.is_some()` 渲染 `View tool call` 跳转并展开源卡片。
- **非抢焦点与 `Escape` 恢复**：后台任务到达、状态更新与输出流到达不抢占焦点、选区或滚动位置；存在 `FocusScope::Overlay`（如 `ModelsSettings` `Sheet`）时 `Escape` 只关闭最上层 Overlay 而不关闭底层 `JobsRail`；关闭 `JobsRail` 时若 Composer 未持有焦点，将焦点恢复至触发来源（Header `jobs-rail-entry` 或唤起它的源 `ToolCall` 卡片）。

### 5.9 斜杠命令与时间线 `Command` 节点原生不变量

- **命令目录与执行契约（`commands/list` / `commands/change` / `commands/execute`）**：命令目录按 Session 经 `commands/list` 加载，并随 Host `commands/change` 事件与重连热刷新；刷新期间保留已有缓存列表，加载失败时行内提供 `Retry loading commands` 且不阻塞手工输入提交，Host 不支持该端点时静默隐藏补全浮层。`commands/execute` 路由完全独立于模型目录与当前模型选择，支持非阻塞并发执行与进行中取消（按 `(request_id, line)` 追踪并阻止相同命令行重复提交）；协议层保留 `input.attachments` 与 `submittedAttachments` 能力元数据以统一承载后续文件/图片附件载荷。仅当 `MatchedSuccess` 且草稿未被进一步修改时清空输入；`MatchedError`、`NotMatched`、`Cancelled` 与 `TransportError` 完整保留草稿并给出行内反馈，异步完成回调不抢占焦点。
- **持久配对与翻页回填（`command/run` ↔ `command/done`）**：持久日志事件 `command/run` 与 `command/done` 按 `commandId` 仅作日志配对并投影为独立 `TimelineItem::Command`，以 `anchor_seq`（优先 `run_seq`）交错落于对话 `TurnSpan` 边界之外，绝不改写 `TurnSpan`、不并入 `ActiveTurn`、也不伪造 `ToolCall` 卡片。通过 `session/events` 向上翻页拉取到被窗口截断的早期 `command/run` 时，按 `commandId` 原地回填对应 `command/done` 的名称、参数与锚点序号，避免重复条目。
- **`/permission` 降噪与高风险确认连续性**：投影层对 `name == "permission"`、带非空参数且状态非 `Error` 的切换记录执行确定性隐藏（结果已由权限选择器呈现）；无参 `/permission` 查询与任意 `/permission` `Error` 始终保留在时间线。在 Composer 手工提交命中 `danger-full-access` 或动态 `auto` 的 `/permission <preset>` 时，复用权限选择器的居中高风险确认 `Dialog`，未确认前不派发。
- **时间线 `Command` 节点披露态**：`TimelineItem::Command` 在 [`timeline.rs`](../crates/metis/src/workbench/session/timeline.rs) 中以全宽轻量中性条呈现（零嵌套卡片，仅读语义令牌），以非颜色图标与文本区分 `Running…`、`Done` 与 `Failed`。空输出仅渲染单行完成条；短输出（`≤ 3` 行且 `≤ 280` 字节）直接行内显示；多行或超长输出展示 3 行有界预览与 `Show output` / `Hide output` 折叠按钮（最小 `24×24` 命中区），展开覆盖按 `command_id` 存于 `SessionTimeline` 本地状态（`Success` 默认收起、`Error` 默认展开，淘汰条目同步清理）。切换展开仅重测目标虚拟行，不抢占焦点，也不破坏阅读滚动锚点。

### 5.10 上下文压缩与时间线 `Compaction` 节点原生不变量

- **无损历史投影与多轮压缩**：[`host_projection.rs`](../crates/metis/src/workbench/session/host_projection.rs) 将 `surfaceOp: replace` 视为仅作用于模型上下文窗口的操作，绝不删除已投影的人类可见消息与工具输出。`user/message` 携带 `source.kind == "compact-checkpoint"` 时只更新压缩检查点元数据，不渲染为 `TimelineItem::User`；`tool/result` 经 `surfaceOp: replace`（如 `tool-result-pruner`）裁剪时保留既有完整输出（仅在窗口内无前序输出时回退显示替换文本）。多轮压缩在替换高序号检查点时合法出现 `surfaceOp.startSeq > surfaceOp.endSeq`，解析层按非负整数校验而不强加单调序假设。
- **压缩生命周期与 `sourceCommandId` 单节点合并**：持久事件 `compaction/start`、`compaction/summary`、`compact-checkpoint`、`compaction/end`（及 `compaction/prune`、`image/offload` 元数据）按 `compactionId` 归并投影为独立 `TimelineItem::Compaction`，以 `anchor_seq` 交错落在对话 `TurnSpan` 边界之外（不拆分 `TurnSpan`、不并入 `ActiveTurn`、不伪造 `ToolCall`），同时经 `has_active_compaction()` 向活跃 Turn 头部同步进行中状态。当 `compaction/*` 携带 `sourceCommandId` 时，投影层将对应 `/compact` 的 `command/run` / `command/done` 认领并合并为单一 `TimelineItem::Compaction` 节点（`is_manual == true`），抑制重复的 `TimelineItem::Command`；未产生压缩记录的 `/compact`（如无可压缩历史、忙碌或失败）保持为标准 `Command` 节点。
- **跨窗口切分回填与滚动锚点保活**：当初始事件窗口起点落在 `compaction/summary` 之后时，已完成的 `TimelineItem::Compaction` 以 `summary: None` 呈现为不可展开的诚实提示（`Summary in earlier history`），缺失统计字段省略不补零。通过 `session/events` 向上翻页（`load_older`）拉取更早事件页时，归并层以同一稳定身份（`compaction:{compaction_id}`）原位回填摘要与覆盖统计并前置压缩前历史消息，[`timeline.rs`](../crates/metis/src/workbench/session/timeline.rs) 的 `plan_scroll_anchor` 通过稳定行身份维持当前阅读滚动锚点与行内偏移不漂移。
- **时间线 `Compaction` 节点披露态**：`TimelineItem::Compaction` 在 [`timeline.rs`](../crates/metis/src/workbench/session/timeline.rs) 中以全宽 `border_subtle` 水平分隔标记呈现（零嵌套卡片，仅读语义令牌，非颜色状态图标 + 文本区分 `Running`、`Completed`、`Failed` 与 `Auto` / `/compact` 来源）。含摘要的完成态默认折叠，提供最小 `24×24` 命中区的 `Show summary` / `Hide summary` 切换按钮，展开状态按 `compaction_id` 存于 `SessionTimeline` 的 `open_compactions` 并随条目淘汰清理；切换展开仅重测目标虚拟行，不抢占 Composer 焦点，并在 `1120×760` 与 `125%` / `150%` 文本缩放下无横向溢出或裁切。

### 5.11 图片与文件附件原生不变量

- **暂存上传与多部分提交**：Composer 通过文件选择器、拖拽 `ExternalPaths` 或剪贴板粘贴获取本地内容，经 Host `POST /api/session/uploadFileBinary` 流式暂存并获取图片/文件回执；发送时将文本与已暂存附件编码为 `session/prompt` 的多部分 `PromptPart`（含纯附件消息），带附件的斜杠命令经 `commands/execute` 携带 `submittedAttachments` 并在本地按 `CommandDescriptor::accepts_attachments()`（`input.attachments`）预检，不支持时行内说明原因并保留草稿与附件。
- **`imageLimits` 投影、卸载归并与队列只读保护**：[`host_projection.rs`](../crates/metis/src/workbench/session/host_projection.rs) 维护 Session 级 `imageLimits` 投影供上传/提交前诚实预检，并将持久 `user/message`（`image` / `file` 块）与 `image/offload`（含向上翻页历史归并）合成为 `UserAttachmentProjection`，区分模型上下文卸载（`offloaded`）与人类时间线保留。含非文本附件的待执行队列项通过 `QueueItemProjection.has_attachments` 在渲染层禁用原地编辑以规避 `QUEUE_EDIT_NON_TEXT`，同时保留 `Steer` 与 `Remove`。
- **鉴权回读、64 项安全位图缓存与时间线/预览弹窗**：[`session.rs`](../crates/metis/src/workbench/session.rs) 维护按 `(SessionKey, attachment_id)` 索引的 64 项有界 LRU 缓存与在途请求去重表，通过鉴权 `session/attachment`（12 MiB 上限）回读字节并严格仅解码 PNG / JPEG / WebP / GIF 安全位图（显式拒绝 SVG）。[`timeline.rs`](../crates/metis/src/workbench/session/timeline.rs) 独立于 `AgentMarkdown` 渲染用户气泡内的图片缩略图（`Loading` / `Ready` / `Failed` + `Retry` / `Offloaded from context`）与只读文件卡，纯附件消息省略空正文块；点击就绪缩略图打开居中 Layer-4 预览 `Dialog`，切 Session 或 Session 关闭时失败关闭，经 `Close` / `Escape` / 遮罩关闭时恢复焦点至触发缩略图且不穿透关闭底层伴随栏。

### 5.12 `@` 工作区文件引用原生不变量

- **复用补全浮层与防乱序查询（`fileReferences/list`）**：[`composer.rs`](../crates/metis/src/workbench/session/composer.rs) 复用统一的 `Composer` 补全浮层基础设施，在光标处于 `@` / `@"` 触发段（仅在字符串起点或空白后触发，忽略邮箱）时调用 Host `fileReferences/list`，并通过按 Session 递增的 `(session, request_seq)` 校验丢弃迟到响应，切换 Session 或重连时自动取消在途请求。浮层显式区分加载中、空结果、失败重试（保留既有缓存列表）与离线禁用态；当 Host 返回端点不支持时静默隐藏，且不拦截 `Escape`。
- **目录/文件插入与纯文本发送语义**：选择目录候选时插入 `@dir/` 或开放引号 `@"dir/`（无尾随空格）并立即续查下级条目；选择文件候选时插入 `@path ` 或 `@"path with spaces" ` 完成当前引用。所有 `@` 引用以纯文本保留在草稿中，随标准 `session/prompt`（或斜杠命令参数）发送给 Host，不引入额外上传或附件协议载荷。
- **时间线受限解析与可区分芯片**：[`timeline.rs`](../crates/metis/src/workbench/session/timeline.rs) 仅对用户消息正文按 `(?<!\S)(@"[^"\n]+"|@[^\s]+)` 语法执行零依赖确定性解析（要求前置空白边界、闭合非空引号、无换行，忽略邮箱与孤立 `@`），并对单条消息的芯片数量与单条展示路径长度实施硬上限与双向/控制字符净化。解析命中的引用以 `Folder`（尾随 `/` 目录）与 `File`（文件）图标芯片呈现在用户气泡内，在 `1120×760` 及 `125%` / `150%` 文本缩放下不溢出或遮挡附件；无引用的普通用户消息保持原有渲染树不变。

### 5.13 Work 视图、统一 `Needs you` 与多会话状态恢复原生不变量

设计边界与裁决见 [work-view 设计简报](design/evidence/work-attention-brief.md)，原生实现遵守以下不变量：

- **两段式 `Needs you (N)` 与 `Sessions / Work` 侧栏模式**：[`work_view.rs`](../crates/metis/src/workbench/session/work_view.rs) 在左栏顶部聚合两类待处理注意力——实时阻塞性 Session 中断（按 `Approval > Question > Failed` 排序，聚合 `session/state.pendingInput`、已挂载决策 dock 与失败运行，点击直达对应 Session 决策槽）与异步 Work 决策（`review` / `inbox`，点击打开 `MainView::WorkItem`）。`SidebarMode::Work` 展示 `Space (git / directory / global) → Goal → Task` 树与横向 `Batch`，同一 Git 仓库的多个 Worktree 归一化至同一 `git` Space，`directory` 与 `global` Space 不依赖已打开 Session。
- **`MainView::WorkItem` 卡片、Owner 动作与顶栏绑定 pill**：主区 `MainView::WorkItem` 以唯一纵向滚动容器与 `800px` 无嵌套卡片文档流呈现四段式卡片（`Intent`、`Plan`、`Handoff`、`Delivery` 含「如何感受」与托管产物），集中提供仅属 Owner 的写动作（`Approve`、`Defer`、`Drop`、`Reopen`、`Review`、`Accept Batch` / `Dismiss Batch`）、`Open Session` / `Resume Session` 以及面向已完成条目的 `Start Investigation`（按先调查再定性原则向目标 Session 注入带 `work_search` / `work_get` 上下文的回溯提示词）。Session 顶栏（`session-header`）以单行 pill 展示当前绑定的 Work 条目，支持一键切回卡片详情或解绑。
- **数据流、离线与隔离红线**：Work 投影与写动作全部经 [`work_bridge.rs`](../crates/metis/src/workbench/session/work_bridge.rs) 的 `work/*` RPC 与 `work/follow`（`afterSeq` 断点续跟）驱动；异步推送与 `session/control` 更新不抢占焦点、文本选区与滚动锚点；离线保留最近快照只读浏览并禁用全部写动作，重连后增量追平；账本与产物严格位于 `<METIS_HOME>/work/`，绝不写入目标项目仓库。
- **16-Session LRU 保留与桌面重启恢复**：[`restore_state.rs`](../crates/metis/src/workbench/session/restore_state.rs) 在单窗 16 个活跃 Session 上限触发 LRU 淘汰时，将非活跃 Session 的草稿与阅读滚动锚点保存至有界内存缓存（最多 64 项），再次切回时无损恢复；`RestoreStateStore` 通过注入路径与时钟原子读写 `<stateRoot>/workbench-state.json`，在桌面端重启后恢复工作区/Session 选区、未提交草稿与滚动位置。

## 6. 安全边界

安全策略以生产 [`markdown.rs`](../crates/metis/src/workbench/markdown.rs)和[安全测试](../crates/metis/tests/workbench_markdown_security.rs)为正本，本文只保留边界，不维护参数表：

- `AgentMarkdown` 是智能体和工具 Markdown 的统一入口；raw HTML 只按文本呈现，不依赖上游默认值。
- 链接不得自动打开；只有完整 `https` 目标在用户显式激活并确认后才可打开。其他 scheme、相对链接、取消确认或截断目标均不得打开。
- `AgentMarkdown` 仍严格拒绝全部 Markdown 图片（不得触发网络、本地路径或 `data:` 解码，也不得回退到不可信来源）；用户消息中的 `ImageBlock` 仅经独立鉴权的本地 Host `session/attachment` 通道（`sha256` 寻址、仅限 PNG/JPEG/WebP/GIF 安全位图，显式拒绝 SVG）渲染，绝不经过 `AgentMarkdown`。
- Diff、cwd、command、结构化参数、reason 和审批 ID 都按不可信输入处理；校验数据、归属和代际，不把显示文本拼接成新的 shell 命令。
- Git patch 和文件能力沿用真实 Host 边界。测试输入不得成为放宽路径、授权、图片、链接或队列规则的后门。
- 模型设置的 API Key 凭据只在内存中短暂停留于掩码密码框，阻止 `Undo` / `Redo` 重放，在日志、`Debug` 与 `design_probe`（[`design_probe.rs`](../crates/metis/src/design_probe.rs)）中强制脱敏，并在提交、放弃、切换或关闭时清空草稿与撤销栈（见 [`models_settings.rs`](../crates/metis/src/workbench/session/models_settings.rs)）。

## 7. 验证顺序与 probe 退出条件

原生组件测试从 [Session 测试](../crates/metis/src/workbench/session/tests.rs)、[review 测试](../crates/metis/src/workbench/session/review_tests.rs)，以及 [Theme](../crates/metis/tests/workbench_theme.rs)、[Markdown](../crates/metis/tests/workbench_markdown.rs)、[Markdown 安全](../crates/metis/tests/workbench_markdown_security.rs)、[弹层与 Disclosure](../crates/metis/tests/workbench_popups.rs)、[Editor](../crates/metis/tests/workbench_editor.rs)、[Diff](../crates/metis/tests/workbench_diff.rs) probes 进入。Editor/Diff 中的真实 Host 只提供独立组件输入，不能证明 Workbench 产品流程已接入 Host。

测试命令以 [`AGENTS.md`](../AGENTS.md) 为准：先用 scoped nextest 缩小验证范围，再运行完整测试；实现收尾必须通过 `just ci`，不能以 headless probe 或文档检查代替。

### 7.1 纯行为门

验证顺序固定为纯 projection/reducer、生产组件的 headless 集成、真实 Host/OS 验收。失败时先缩小并修复根因；前一层的通过不能代替后一层。纯行为测试已覆盖：

- **三域统计**：独立数据域、隐藏规则、公式与格式边界，详见 [`stats.rs`](../crates/metis/src/workbench/stats.rs)。
- **历史与归属**：Subagent 的来源恢复、Back/Forward、独立审查事实和只读约束，详见 [`history.rs`](../crates/metis/src/workbench/history.rs)；review rail 的开关、跨 Worktree 关闭与来源焦点恢复由 [Session 测试](../crates/metis/src/workbench/session/tests.rs)覆盖。
- **方向焦点**：区域顺序、动态区域、Overlay scope 与历史锚点恢复，详见 [`focus.rs`](../crates/metis/src/workbench/focus.rs)。
- **Host 投影**：真实协议形状的快照、连续事件、重连窗口、Surface 替换、审批代际与歧义、恢复错误码和有界 Timeline，详见 [`host_projection.rs`](../crates/metis/src/workbench/session/host_projection.rs)。

这些结果只证明本地模型行为，不证明真实 Host 提交或原生交互。产品入口已订阅 Host，局部 Session 与传输测试不能证明分页、淘汰恢复、完整冷启动或性能验收已经完成；仍需真实 Host/OS 验收。

### 7.2 组件 probe 与原生验收状态

既有组件 probe 和 Session 测试已在 headless GPUI 环境运行。以下范围不得扩大解释，未完成的原生事项保持未完成：

1. **Theme / assets**：已有生产 `ThemeController` 的有损投影、Light/Dark 重载、状态保留和选择性图标来源测试；Light/Dark 的真实帧已按第 9 项复核，高对比与文本缩放仍按第 5 项验收。
2. **Focus / Disclosure / Tree / Popover**：已有纯焦点模型及菜单、弹层、Disclosure、Session 的 headless 覆盖。`FocusMove` 尚无产品键位绑定，不能声称方向性键盘主流程已完成；仍需验证真实焦点恢复以及 Tree 重建、Overlay 关闭后的行为。
3. **Streaming / tool identity**：无头测试覆盖流式 Markdown、阅读位置、同一工具卡和本地队列行为。产品冷启动测试通过真实 Host 和本地测试适配器验证模型目录、Effort、中文提示词发送以及队列的空闲派发；真实 Host 无头测试还覆盖断线后的自动重连、断线期间快照变更与本地状态保留。外部模型服务和桌面交互待验收。参见 [冷启动测试](../crates/metis/src/workbench/session/cold_start_tests.rs)。
4. **Markdown security**：已有生产 `AgentMarkdown` 的 raw HTML、链接确认与图片拒绝 headless probe；这不扩展为 OS 桌面集成或原生视觉验收。
5. **200% 中文、长路径、窄布局与 DPI**：未完成。需在 200% 或平台上限验证内容和动作可达、局部滚动及焦点／选区／滚动锚点保留，并覆盖高对比和减少动效。
6. **真实 IME**：未完成。需在 Composer 的流式更新、弹层和 Session 切换中验证 preedit、候选提交、选区与剪贴板；里程碑 0 的 GPUI Kit IME 结果和无头输入结果均不能替代此项。
7. **真实辅助技术**：未完成。先做语义快照，再在目标平台用真实辅助技术验证核心任务、非颜色状态、焦点事件及 Transcript／状态／通知的分离。
8. **有界历史、流式与大文件性能**：参考平台、输入规模、warmed baseline 和延迟／内存／重建预算已预登记在[性能验收测试定义](../crates/metis/tests/workbench_performance.rs)；实际测量未完成。常规 CI 只编译并跳过这些定义，签署前必须实现测量体、在参考平台运行并记录结果，不得以“交互可用”等主观表述代替记录。大文件定义只覆盖 Editor 组件，不能据此关闭受当前 Host 文本上限约束的产品流程验收。
9. **少量受控原生视觉证据**：局部 Session 已完成，完整原生视觉验收仍未完成。2026-11-26 在 NixOS 的隔离 Sway headless Wayland 会话中，使用 Mesa lavapipe Vulkan、固定 CJK 字体和 1 倍缩放，先运行 `direnv exec . cargo build -p metis --bin metis`，再以 `direnv exec . node target/native-workbench-visual.mjs` 启动未入库的一次性 harness（环境变量选择状态和尺寸），由其调用 `grim -o HEADLESS-1 <临时 PNG>`。人工对照已确认原型，覆盖 1440×900 的 Dark/Light Session、1120×760 的审批加 Queue、以及 Offline/Stale；导航层级、审批 cwd/reason/来源入口、Queue、Composer 工具行与统计均可见，Offline 动作禁用。未覆盖原生弹层、成功/拒绝展开、多 Worktree、Subagent、Queue 空闲派发、焦点环视觉和真实输入；review rail 已在 1440×900、1120×760 与 1120×760 / 150% 采到运行态帧并人工对照，但尚未写入 golden，125% 仍待补。一次性 harness 与 PNG 在审查后删除，headless 断言未充当视觉证据。
10. **冷启动到差异审查**：在 Linux 的 GPUI 无头环境下，真实 Host 测试覆盖打开含中文和空格路径的第二个项目、从 Session Header 打开该 Worktree 的 review rail 并检查 Git 补丁、整仓超 512 KiB 预算时的 `BudgetFallback` 降级与未跟踪/截断/二进制按需单文件加载、切回原 Session 恢复草稿、重复打开复用 Session，以及关闭窗口清理传输与 Host。无效路径可重试，结果不会覆盖晚于请求的视图切换。验证入口：`cargo nextest run -p metis cold_start_tests`、`cargo nextest run -p metis diff_budget`、`cargo nextest run -p metis review_rail`。桌面端的完整流程仍待验收。
11. **模型与 Provider 设置回归**：验证入口 `cargo nextest run -p metis models_settings_` 与 `cargo nextest run -p metis --features design-probe --bin metis design_probe::tests::models_settings_`（均已纳入 `just test`），覆盖通用 Schemastery 表单引擎（含无硬编码合成命名空间）、双入口与 `Escape` 焦点恢复、掩码密钥输入/`Undo`/`Redo` 拦截/`design_probe` `PasswordInput` 脱敏与草稿清空、离线/只读/修订冲突/未保存草稿拦截、`1120×760` 及 `125%` / `150%` 文本缩放，以及真实 Host 下的增删、模型发现、默认模型保存与 `ModelCatalog` 热刷新。桌面端视觉采集与 `design promote` 仍待完成。
12. **用户询问（Composer Question Dock）回归**：验证入口 `cargo nextest run -p metis user_question`，覆盖多题分步（`1 / N` 单选/多选 + `Other`/自由文本/跳过）、`Cancel`（`ASK_CANCELLED`）与非抢焦点/消失恢复焦点语义、`Pending` / `Submitting` / `Failed`（保留草稿重试）/ `Cancelled` / `Stale` / `Offline` 与 `Dismiss`、`plan-review`（`AgentMarkdown` 渲染、`intent.approve` 主按钮、`View plan call`）、`intent: "approval"`（无 `Other`、忽略 `subject.icon`）、Composer 队列阻塞与 `ApprovalDock` 共存、`1120×760` 及 `125%` / `150%` 缩放几何，以及真实 Host 下的回答与取消往返。桌面端视觉采集仍待完成。
13. **后台任务（Jobs Rail 与 ToolCall 协同）回归**：验证入口 `cargo nextest run -p metis jobs_rail`，覆盖 Session Header `Jobs (N)` 低打扰计数、与 `ReviewRail` 的单槽互斥、`Escape` 与 `ModelsSettings` Overlay 的分层焦点恢复、按需单流 `follow`/`unfollow` 与跨 Session 清理、诚实七态（含 `Completed` 非零退出码、`Unknown`、`Offline`）与输出通道/截断/`lossy`/`gap_detected`/`spill_paths` 提示、`ToolCall` 共享身份与双向跳转、`1440×900` 与 `1120×760`（`1.0×` / `1.25×` / `1.5×`）缩放布局及最小命中区，以及真实 Host 下的实时输出流与终止闭环。桌面端视觉采集仍待完成。

局部实现的保留偏差已经体验与工程双评审，范围和回收条件如下：

- 阅读轴已按 Turn 分组：历史 Turn 保持文档流，运行、审批、过期和离线状态下的当前 Turn 是唯一卡片；Turn 结束后内容回到文档流。长 Turn 的卡头随 tail-follow 滚动，固定卡头或持久状态条待新设计裁决；Test/Review 结果槽与 Process 子分组仍待真实 Host projection 接入，不提前晋升 Stable。
- Session Header 显示 Host 返回的项目名称和 Worktree 路径，分支尚未显示。review rail 已接入真实 patch、文件状态与开关焦点；逐文件 reviewed、Feedback、全局 Mark reviewed、选中行和行内评论仍待接入。Subagent transcript 尚无 Host 投影，当前保持只读占位。
- Composer 目前按审批/Queue 模块分档并在溢出时局部滚动，尚未实现原型的内容测量与逐级收缩；后续原生自适应布局落地时回收，200%、窄布局和高 DPI 仍按第 5 项验收。
- Permission 详情与侧栏底部工具随对应动作流程接入；主题切换 probe 在正式入口定案后移除或替换。

每项记录实际命令、环境、输入、结果、审查范围和未覆盖限制。截图只用于当次对比审查，不作为交付物保存；视觉证据只补充行为测试，不建立大批 gallery。

## 8. 晋升与 canonical 同步

- 体验语义由 `workbench-experience.md` 持有；实现、API、统计公式和安全策略由代码、rustdoc 与测试持有。行为变化与对应文档在同一变更中同步，不复制细节。
- 本文和局部原生组件保持 Draft。共享组件、token 和交互模式遵循 `Draft → Preview → Stable`；Preview 需要真实使用、行为测试和明确所有权，Stable 还需要持续复用、契约、文档和迁移纪律。代码落地或 headless 通过不自动晋升。
- `product-scope.md` 中的高保真流程和各项关键探针不得因局部实现或单一 smoke 提前勾选；局部 Session 切片不冒充完整冷启动设计。
- 局部实现保持 crate-private。确有上游通用缺陷时单独评审上游修复，不把 Metis 产品组件或领域状态塞进 gpui-kit。
