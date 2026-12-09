# Metis 工作台体验与设计边界

本文定义工作台开发需要保持的体验语义和设计边界，是产品体验决策的当前正本。具体变更流程见 [`workbench-ui`](../.agents/skills/workbench-ui/SKILL.md)；当前阶段与下一步见[产品范围与里程碑](product-scope.md)；外部依据与候选视觉方向见 [UI/UX 调研](research/workbench-uiux.md)。首个 Session 工作台的体验规则已经确认，完整冷启动和原生验收仍未完成；原生组件职责、状态映射和计算口径见 [工作台原生组件契约](workbench-component-contracts.md)。

## 体验原则

- **上下文明确。** 页面、审批、错误和通知都应能追溯到主机、项目与会话。跨设备接续是重新接入原主机，不是复制或迁移执行环境。
- **内容优先。** 对话、代码和差异获得最高视觉权重；导航和辅助信息降低存在感。密度来自有效信息和稳定对齐，不来自更多高亮控件。
- **注意力有明确用途。** 待审批、待输入、可恢复失败和待审查与后台正常运行分开表达。例行输出不制造全局打断。
- **状态诚实。** 界面说明实际状态、保留结果、未知信息和恢复路径，不用乐观文案掩盖未验证结果。
- **高频操作高效。** 常用动作有稳定入口和键盘路径；按钮、菜单、命令面板和快捷键共享动作语义。高级诊断渐进展开，高风险信息不得隐藏。
- **可访问性内建。** 键盘、焦点、对比度、非颜色提示、文本缩放和减少动效在组件设计时确定。流式正文、状态播报和系统通知分别处理。

## 领域归属与导航

领域归属在会话侧固定为 Host → Project → Worktree → Session。单 Worktree 的导航可以压平显示，但不改变领域层级。Worktree 拥有文件和默认 Diff；多个 Session 可以共享同一 Worktree 的文件与 Diff，不能把这些共享事实归给某一个 Session。

左栏顶部设统一的两段式 `Needs you (N)` 入口，显式拆分两类人类注意力：第一段聚合实时阻塞性 Session 中断（待审批、待回答用户询问及失败/中断运行），点击直达对应 Session 的决策槽；第二段聚合异步 Work 决策（待审批提案 `inbox` 与待人工复核交付 `review`），点击打开对应的主区 Work 卡片详情，不与后台正常运行或例行输出混为一谈。

`Needs you` 下方提供并列的一级模式切换 `Sessions / Work`：`Sessions` 模式沿用 `Host → Project → Worktree → Session` 会话树；`Work` 模式承载跨会话任务视图，按 `Space (git / directory / global) → Goal → Task` 与可选横向 `Batch` 组织，同一 Git 仓库的多个 Worktree 自动归一化到同一个 `git` Space，普通目录（`directory`）与全局个人（`global`）Space 均可独立浏览与决策，不以已打开 Session 为前提。

Project、Worktree 和父 Session 的 subagent 分别拥有独立的展开状态。展开或折叠一个节点不重置其他节点；折叠 Project 只隐藏子树，恢复后仍保留其中 Worktree 的展开状态。选择或定位 Session 只显露所属路径；Host 过滤只改变可见投影，不销毁上述展开状态。

在侧栏输入本机目录的绝对路径，按回车或选择 **Open Project**。工作台优先回到 Host 列出的最近 Session，没有时才创建。快照到达前保留当前视图；如果焦点已移到别处，或用户在等待期间切换了视图，新 Session 仅加入侧栏。失败时保留路径以便重试。每个窗口最多同时接入 16 个活跃 Session；达到上限触发 LRU 淘汰时，仅卸载非活跃 Session 的实时订阅与消息流，保留各 Session 的本地草稿与滚动位置，再次切换回该 Session 时自动恢复。桌面端重启时从 `<stateRoot>/workbench-state.json` 恢复上次打开的工作区、Session 选区以及各 Session 的未提交草稿与滚动锚点。

同一 `METIS_HOME` 下再次启动 desktop 时，第二实例把自身 `cwd` 对应的项目路径转发给已运行的 desktop，由后者打开新窗口；所有窗口共享 Host。不同 `METIS_HOME` 的 desktop、Host 与数据保持隔离。Host 发现和互斥细节见 [Metis 架构](architecture.md)。

### 方向性区域导航

工作台按语义区域树组织导航与主区内容，方向移动在可见区域间进行，区域内部仍遵循控件自身的导航规则。`FocusMove` 只表达方向意图，与具体键位解耦；键位由动作层绑定，不属于区域语义本身。

移动焦点不等于选择或切换 Session，也不修改领域事实。Overlay 使用独立焦点 scope，不参与 Shell 的区域移动，关闭时逐层恢复触发来源。审批、Queue 等动态区域出现时不抢焦点；当前目标消失时回退到仍存在且语义相近的区域，并修复后续返回锚点。来源返回与 Back/Forward 恢复对应视图保存的焦点，目标失效时回退到合法主操作区；恢复焦点不回滚 Host、审批或执行事实。

## 主区视图与连续体验

工作台按四类容器语义分层组织界面，避免同类能力在不同容器中反复造轮子：

1. **核心工作流** → 主区（`Session`、只读 `Subagent` 或文档流 `WorkItem`）。Session 级阻塞性决策（工具审批与用户询问）固定挂载在主区 Composer 顶部的 **Composer Decision Dock**，保持时间线与 Diff 始终可见可滚动，不以遮罩阻断阅读上下文，也不抢占用户当前焦点。
2. **伴随式检查器** → 右侧非阻塞 `Rail`（专注于当前 Session 工具：Worktree 作用域的 `Diff Review Rail` 与 Session 作用域的 `Jobs Rail` 共用单一右侧槽位，同一时刻至多打开一个）。
3. **工作流内领域配置** → 右侧 `Sheet`（如 `Models` 一级双栏配置面板；内部面板与外层容器解耦，不绑定特定外壳）。
4. **应用级或破坏性确认、以及后续完整应用偏好设置** → 居中 `Dialog` 或独立 Preferences 视图。

主区同时只呈现 `Session`、只读 `Subagent` 或 `WorkItem` 三种视图之一。`Diff Review Rail` 与 `Jobs Rail` 都是 Session 右侧的伴随检查器，不是与 Session 平级的视图：打开与关闭只改变设备本地布局，不进入 Back/Forward，也不改变选中的 Session，且二者互斥共用同一右侧槽位。只读 Subagent 与 `WorkItem` 均纳入 Back/Forward 导航并保留清晰的返回路径，返回时恢复来源视图的本地状态与焦点；普通导航与 Back/Forward 只改变视图和本地导航上下文，不回滚 Host、审批、执行、验证、任务或审查事实。

### Agent-first Session 阅读轴

当前 Session 是默认的唯一主阅读轴。有待决定审批时，它是主要行动焦点；否则 Composer 是主要行动焦点。导航、连接和后台进度处于辅助层级，不与对话争夺阅读注意力。

用户消息与模型响应沿同一时间线呈现；工具、审批和结果位于模型响应通道。执行过程采用 Turn → Process group → 单个 Tool 的固定层级，最终或阶段回复留在过程容器外。过程按 Turn、Process、Tool 渐进展开，默认收起已完成细节；运行、失败和停止状态必须保留真实活动与错误入口，不因折叠而不可发现。

斜杠命令的执行记录作为独立 `Command` 节点按时间顺序交错呈现在主时间线中，位于对话 Turn 边界之外，不进入 Turn 计数或过程容器，并在结构与视觉上区别于用户气泡、模型正文与工具卡片。命令条以等宽 `/name args` 与非颜色状态（`Running…` / `Done` / `Failed`）呈现：无输出时仅展示紧凑单行，短输出直接行内展示，多行或超长输出提供预览与 `Show output` / `Hide output` 折叠切换，持久错误默认展开便于排查。常规 `/permission <preset>` 切换结果已由工具栏权限选择器实时呈现，时间线仅保留无参 `/permission` 查询与任意 `/permission` 错误记录，避免噪音刷屏。

运行中提供可见的 Stop；点击只发出取消请求。

### Composer 与 Session 状态

Composer 草稿、焦点、文本选区和滚动位置按 Session 在本地保留，在 16 个活跃 Session 上限触发 LRU 淘汰与桌面端重启（经 `<stateRoot>/workbench-state.json`）后均继续保持。普通切换恢复来源焦点、选区和滚动锚点；流式输出、审批和其他异步更新不得抢走用户已移至草稿或其他控件的焦点，也不得重置选区与滚动。待执行提示词队列由 Host 托管并实时同步，支持在被领取前编辑和移除，并区分本机与远端来源；取消运行或恢复后若仍存在待执行队列，界面显式提示队列已暂停并区分停止与清空，不隐式自动重放。

在草稿行首键入 `/` 且光标位于命令名段时，Composer 在输入区上方弹出轻量非阻塞补全浮层，按名称与描述实时过滤并展示 `/name`、参数提示与说明；`Up` / `Down` / `Tab` / `Enter` / `Escape` 全程不抢占输入框焦点，Host 不支持命令目录时静默隐藏。以 `/` 开头的提交走斜杠命令路由，完全独立于当前模型选择与模型目录状态；仅在 Host 结算成功且草稿未被继续修改时清空输入，未匹配、执行失败、取消或传输错误均完整保留草稿并在行内说明原因与恢复路径，进行中的命令允许行内取消。手工提交 `/permission <preset>` 若命中高风险预设（`danger-full-access` 或动态 `auto`），与工具栏权限选择器共享同一居中确认 `Dialog`，未确认前不派发。

Composer 工具行左侧显示当前 Permission；右侧以合并入口呈现 Model + Effort，并放置 Send/Queue 主动作（运行中亦支持 Steer）。主动作在在线且空闲时为 Send，在运行中、待审批或存在待回答的用户询问时为 Queue；Offline 禁止发送和入队，但草稿仍可编辑。Model + Effort 是 Session 级共享选择，通过合并菜单在所有接入客户端间同步；运行中或队列非空时切换模型会给出明确提示。合并菜单的 root 分别提供 Model 与 Effort 入口，当前项使用 checked 等非颜色标记。切换模型后采用新模型的 default Effort 和有效 Effort 集合；模型不支持 Effort 时，trigger 和菜单均不呈现该维度。

### 图片与文件附件

用户可在同一对话主轴直接附加本地图片或文件并随消息一并发送，无需切换侧栏或离开 Composer：

- **多通道输入与草稿附件条**：支持工具栏文件选择器（`Attach file…`）、拖拽本地文件到 Composer 区域（仅以焦点环高亮投放区、不抢占输入框焦点与选区）及剪贴板图片/文件粘贴。草稿附件按 Session 保存在本地并内嵌于输入区上方，单条明确呈现上传中（`Uploading`，阻止重复/提前提交同时保持正文可编辑）、就绪（缩略图或文件芯片配净化文件名与大小）与失败（非颜色警示图标、具体原因与 `Retry` / `Remove`）状态；仅在 Host 接受提交后清空草稿与附件。
- **能力预检与含附件队列保护**：上传与提交前依据当前 Session 的 `imageLimits` 校验格式、单图大小、单条消息图片数与总字节上限；带附件提交斜杠命令前检查该命令的 `input.attachments` 能力。任一预检或 Host 能力拒绝（如模型不支持图片、暂存过期等）均在行内给出原因与恢复指引，并完整保留草稿正文与全部附件。含附件的待执行队列项以只读正文配附件计数展示并禁用原地文本编辑，同时保留 `Steer` 与 `Remove`。
- **时间线呈现与居中预览**：用户消息中的图片经独立鉴权通道按需加载，在固定比例框内诚实呈现加载中、就绪缩略图与失败重试（离线时保留已缓存缩略图可读并禁用未缓存拉取）；被模型上下文卸载的图片附带非颜色 `Offloaded from context` 标识，提示模型窗口已卸载但人类时间线仍保留完整原图。点击就绪缩略图打开居中 Layer-4 图片预览 `Dialog`（展示净化文件名、分辨率、大小与卸载标记），按 `Escape`、点击遮罩或 `Close` 关闭时焦点恢复至触发缩略图且不穿透关闭底层伴随栏。文件附件以单层只读卡片展示文件名与字节大小；纯附件消息省略空正文块，不伪造占位文字。

### `@` 工作区文件引用

用户在 Composer 正文或斜杠命令参数中输入 `@` 或 `@"`（位于行首或空白之后）即可直接检索并引用工作区内的文件与目录，无需手动复制路径：

- **实时补全与目录逐层下钻**：Composer 在输入区上方弹出非阻塞补全浮层，以文件夹/文件图标与路径区分候选类型。选择目录时自动补全为 `@dir/`（含空格路径保持开放引号 `@"dir/`）且不加尾随空格以继续下钻；选择文件时完成引用并附加尾随空格，带空格路径自动以 `@"..."` 包裹。`Up` / `Down` / `Tab` / `Enter` / `Escape` 全程保持焦点留在输入框内，未命中时清晰呈现空结果，加载失败时行内提供重试并保留可用缓存，Host 离线时显式提示并禁用选择，Host 不支持该端点时静默隐藏。
- **时间线可区分芯片**：引用以纯文本 `@path` / `@"..."` 随消息发送；时间线在用户消息内解析 `@file` 与 `@dir/` 引用，并渲染为带文件/目录图标的可区分芯片，同时严格忽略邮箱地址、孤立 `@` 与未闭合引号，不改变纯文本用户消息的原有呈现。

### 用户询问（User Questions）

当 Agent 在运行过程中向用户提出结构化问题时，工作台在 Composer 顶部决策槽内以单题分步布局（`1 / N`）呈现 **Composer Question Dock**（与待审批共存时固定位于审批条之下），用户可边对照时间线与 Diff 边作答：

- **题型与意图**：支持单选（互斥选项与可选 `Other` 自定义输入）、多选（可同时提交所选项与 `Other` 文本）、纯自由文本、`plan-review` 与权限确认意图（`intent: "approval"`）。`plan-review` 通过 `AgentMarkdown` 安全渲染方案正文，按 `intent.approve` 精确绑定主强调动作，并在携带 `callId` 且 Host 在线时提供跳转源工具调用的入口；`intent: "approval"` 只呈现协议规定的固定决策动作，不提供 `Other` 自由文本，`subject.name` 仅作纯文本展示且绝不加载远端图标。显式跳过会提交空选择且无自定义文本，绝不被解释为批准或授权。
- **焦点与队列约束**：问题到达、提交、取消或重连均不抢走用户当前焦点、选区与滚动位置；若用户正在问题区内操作而问题条消失，焦点回退至 Composer 输入区。存在未决问题（`Pending`、`Submitting`、`Failed`）期间，Composer 主动作切为 `Queue`，待执行提示词由 Host 排队等待当前阻塞解除；对带计时续答语义的请求，界面诚实提示当前客户端不支持倒计时续答，允许立即回答、取消或转交（Delegate）。
- **显式状态与草稿保留**：顶部与正文通过非颜色文字明确区分 `Pending`、`Submitting`、`Cancelled`、`Stale`、`Offline` 与 `Failed`。提交失败（`Failed`）与跨 Session 往返期间均按 `(Session, event_id)` 完整保留已填草稿以便重试；`Cancelled`、`Stale` 与 `Offline` 禁用提交动作并说明原因，提供显式 `Dismiss` 清理已终结提示。

### Activity、Usage 与 Context

Composer 的辅助统计分为 Activity、Usage、Context 三个独立数据域：Activity 只描述执行活动与耗时，Usage 只描述 token 用量且不表示货币成本，Context 只描述下一次请求的上下文估算。首层提供低强度摘要，各域详情通过自身入口渐进披露，摘要与详情必须来自同一数据域。

三域分别使用独立 Option。某域缺失时只隐藏该域，不补零、不跨域推导；三域均不可显示时不保留空容器。精确公式、舍入和显示格式以 [`stats.rs` 的 rustdoc 与同文件测试](../crates/metis/src/workbench/stats.rs)为正本，不在本文复制。

### 上下文压缩

上下文压缩遵循核心不变量：**模型上下文已压缩 ≠ 人类时间线历史被删除**。压缩只重写模型侧上下文窗口，压缩前的用户消息、模型回复与工具输出在时间线中完整保留，始终可向上滚动阅读；模型内部摘要检查点不渲染为普通用户气泡。

时间线以全宽水平分隔标记（`Compaction` 节点）在对话 Turn 边界之外呈现自动与手动压缩，并明确区分触发来源（`Auto` / `/compact`）与运行态、完成态、失败态：进行中展示非颜色加载提示且全程不阻塞阅读、起草与排队；完成后展示覆盖统计（省略缺失项、不补零）并默认折叠摘要，点击 `Show summary` / `Hide summary` 原地展开或收起而不抢占焦点或跳动滚动位置；若初始窗口切在摘要之后，节点诚实提示摘要位于更早历史（不显示无效展开按钮），向上加载更早历史后同时恢复压缩前消息并在原位升级为可展开摘要；失败时以非颜色警示图标与错误正文说明原因，不破坏既有对话历史。

手动压缩通过 Composer 斜杠命令 `/compact` 触发。当 `/compact` 实际触发压缩时，命令记录与压缩事件按关联身份合并为时间线上的唯一 `Compaction` 标记，不出现重复卡片；若 Host 返回无可压缩历史、代理忙碌、已取消或处于 `Offline` 状态，则按常规斜杠命令反馈原因并保留输入草稿，不伪造压缩标记。

### Worktree Diff 审查

Diff 是 Session 右侧的 review rail，不是与 Session 平级的持久页或 tab。rail 属于 Worktree，打开它的 Session 只是来源；关闭后恢复来源 Session 的草稿、选区、滚动和 Diff 入口焦点。开关与宽度是设备本地布局偏好：同一 Worktree 的 Session 切换保留 rail，切到其他 Worktree 关闭 rail。窗口足够宽时 chat 与 rail 并排并留出 gutter；宽度不足时先缩为 360px rail + 240px sidebar 的紧凑并排，仍不足才让 rail 覆盖 chat，避免把主阅读轴压到 480px 以下。

rail 统一呈现当前工作区的全部文件改动，包括已跟踪修改与未跟踪新建文件（在文件列表计数中一并统计，并以非颜色 `Untracked` 标识显式区分，不因仅有未跟踪文件而误报无改动）。当整仓补丁超过 512 KiB 文本预算时，rail 以明确横幅优雅降级为按需单文件浏览，保留完整文件清单并按选中项逐个拉取差异，不将整个面板折叠为 `Diff unavailable`。单文件补丁超限时展示有界预览与显式截断提示，二进制文件展示类型与字节大小元数据，二者均提供 `Copy path` 以便在外部编辑器或工具中查看完整内容；单文件加载失败仅隔离于当前文件并提供 `Retry`。

rail 当前只呈现补丁和文件状态，不伪造 reviewed 或 feedback；审查动作接入前不改变这些事实。

Mark reviewed、Feedback 和 Approval 是独立事实与动作。Mark reviewed 只改变审查状态，不发送 Feedback，也不改变验证或 Approval；发送 Feedback 不自动标记 reviewed 或作出 Approval。三者不得互相补齐结果。

### 后台任务（Jobs）

当前 Session 的后台任务通过 Session Header 的低存在感 `Jobs` 入口与右侧伴随 `Jobs Rail` 查看，不新建独立任务页，也不打断对话主轴：

- **低打扰入口与互斥槽位**：Header 入口采用中性样式，仅在存在活跃任务时附加计数（如 `Jobs (2)`），遵循「后台运行 ≠ 需要用户立即处理」；后台任务增减、状态变更或输出流到达均不抢占 Composer 草稿、决策槽或时间线的焦点、选区与滚动锚点。`Jobs Rail` 与 `Diff Review Rail` 共用右侧伴随槽位与同一 `ShellLayout` 几何（宽屏并排、紧凑并排与窄窗覆盖），打开其一会自动关闭另一者。
- **Session 作用域与按需有界输出**：`Jobs Rail` 绑定当前 Session，并在单一纵向滚动体内以行内手风琴平铺任务列表；仅在展开某条任务时按需订阅 `job/follow` 实时输出（每 Session 至多一条活跃流），折叠、展开另一条、关闭 `Jobs Rail` 或切换 Session 时立即取消旧流。输出区按通道显式标注 `stdout` / `stderr` / `log`，客户端尾部缓冲保持有界，并以文字诚实提示截断、丢帧、缺口、溢出文件路径与流错误。
- **诚实状态与 `ToolCall` 双向协同**：界面以非颜色文字区分 `Running`、`Stopping`、`Completed`、`Killed`、`Failed`、`Unknown`（如 Host 重启后未结算或列表同步失败，不伪造为 `Running`）与 `Offline`（断连时保留已有记录并禁用 `Stop`）；`Completed` 始终呈现非零退出码等 `detail`。源自工具调用的后台任务与时间线中既有 `ToolCall` 卡片共享同一身份，不生成重复卡片，在卡片行内提供实时状态、`Inspect output` 与 `Stop`；`Jobs Rail` 为有源工具的任务提供 `View tool call` 定位并展开源卡片，无归属任务省略该入口。按 `Escape`（有上层 Overlay 时只关 Overlay；Composer 持焦点时不夺走焦点）或关闭按钮收起 `Jobs Rail` 后，焦点恢复至触发入口或源 `ToolCall` 卡片。

### Work 任务视图与会话绑定

`MainView::WorkItem` 作为与 `Session`、`Subagent` 平级的主区文档流视图，沿 `800px` 阅读轴呈现四段式任务卡片（`Intent`、`Plan`、`Handoff` 与 `Delivery`，含「如何感受」路径与托管产物）及仅属 Owner 的决策动作（`Approve`、`Defer`、`Drop`、`Reopen`、`Review`、`Accept Batch` / `Dismiss Batch`、`Open Session` / `Resume Session`，以及面向已完成条目的 `Start Investigation`）。

当 Session 绑定了 Work 条目时，Session 顶栏（`session-header`）挂载单行绑定卡片 pill，展示当前关联任务并支持一键切回对应 `WorkItem` 详情或解绑，保持任务决策与对话执行的双向连续性。`work/follow` 异步更新不抢占当前焦点、选区与滚动锚点；离线时保留最近快照只读浏览并禁用全部写动作，恢复连接后增量追平。

### 只读 Subagent

Subagent 是父 Session 的投影，不计入领域 Session 集合，也不进入 Commands 或 Inbox；它不因为被展示而隐式拥有自己的 Worktree。只读 Subagent 视图复用 transcript 投影，不实例化 Composer、审批、Permission、Model、统计或 Diff 等 Session 动作区；continuable 不解锁这些动作。

打开 Subagent 时保存父 Session 的本地状态，返回后恢复父视图与原 subagent 入口焦点，各 subagent 的滚动位置独立保留。

### 模型与 Provider 设置

Host 级模型与 Provider 配置以右侧一级双栏 `Sheet` 呈现，可由顶栏 `Models…` 或 Composer 模型菜单（`Configure models…` / `Manage models…`）唤起；无活动 Session 或 Host 离线时仍可打开查看当前配置与诊断（完整配置与凭据边界见[模型与多 Provider 配置](models.md#工作台模型设置界面)）。

- 打开设置 `Sheet` 时压入独立焦点域 `FocusScope::Overlay("models-settings")`，不参与主 Shell 的方向区域移动；按 `Escape` 或关闭面板只关闭最上层设置 `Sheet` 并恢复焦点至 Shell 触发入口，不穿透关闭底层的 `ReviewRail`。
- 存在未保存改动时切换左栏导航项需经行内确认（`Keep editing` / `Discard & switch`），不静默丢弃草稿或串味到其他 Provider；Host 离线、只读或修订冲突时以明确文字与恢复动作说明状态。
- API Key 输入使用掩码密码框并拦截 `Undo` / `Redo`，已存密钥仅展示只读脱敏摘要，绝不落入诊断导出或日志，并在保存、放弃、清除密钥、切换导航项或关闭时立即清空草稿。

## 状态语义

界面不能用单一“会话状态”替代所有事实。连接、执行、审批决定、行动执行、代码变更、验证和审查是相互关联但独立的信息；实现可以映射现有 Harness 数据，不要求为每条轴另建后端实体。

以下等价关系不成立：

```text
执行完成 ≠ 验证通过 ≠ 用户接受
连接断开 ≠ 执行失败
停止执行 ≠ 撤销文件或外部副作用
取消请求被受理 ≠ 执行已停止
后台运行 ≠ 需要用户立即处理
生成补丁 ≠ 补丁已经应用
```

审批必须说明作用域、参数、影响和授权范围。审批失效、被取代或已在其他客户端处理后，不能继续提交旧回答；决定与执行结果都要保留。

审批是同一 tool call 的等待授权阶段，不是独立的工具类型或执行卡。需审批工具在待审批、决定和执行阶段始终保持同一 call 身份；普通工具与需审批工具复用同一 renderer 和 output 结构，审批操作只引用原 call。允许后，运行与结果仍在原 tool call 中呈现，完成后的可见正文与普通工具一致，不保留另一张审批卡或专用结果区；拒绝通过原 output 表达未执行和决定来源，不伪造正常命令输出。其他客户端作出的决定也沿用同一投影，不自动切换当前 Session 或滚动位置。不关联具体 tool call（无 `callId`）的 Host 审批直接在同一 Composer Decision Dock 中呈现，不伪造工具执行卡或跳转入口；离线、取消、过期或仅来自历史记录时明确说明不可回答原因并允许本地清理，消失时焦点回退至 Composer。

当前 Session 的权限预设由 Host 的 `permissions` 投影与 `permissionPresets/catalog` 共同驱动，涵盖内置预设（`read-only`、`workspace-write`、`danger-full-access`）、参数不匹配任何预设时派生的只读 `custom` 以及 Host 动态提供的 `auto`。该权限预设与 `agentPreset` 作用域分离，不能混淆；切换到削弱或绕过逐次审批的高风险预设（`danger-full-access` 或动态 `auto`）前，必须经居中 `Dialog` 显式风险确认。`AllowOnce` 只授权一个有效 tool call，不改写当前 Session 的权限预设、不持久化，也不扩展到后续调用；Offline 保留最后已知预设并禁止切换，不改变 Session 权限策略。

断连、重连或离开页面不能改变已保存状态，也不能把未加载的历史显示成不存在。会话、任务、审批与设备本地状态的所有权见 [Metis 架构](architecture.md)；历史展示不得另建一份可漂移的正本。

连接状态与 Host、事件代际共同决定审批是否仍可提交。Offline/Cached 可以保留历史、结果与草稿，但需要连接的动作不可用；Stale 表示旧代际或旧审批已失效，重连、普通导航和视图往返不能复活旧操作。Host 未明确确认执行结果时必须显示 Unknown，不得推断成功或失败；Not replayed 只描述本客户端没有重放，不是 Host 的执行事实。

Workbench 的 Starting、Connected、Offline 只描述客户端的 Host discovery、认证 attach 和传输状态，不表示 Host 进程或 systemd 服务状态。private/service mode 只能来自已验证的 Host ownership；Starting 时 ownership 尚未知，不显示 mode。单个 Session 断连不等于整个 Host 离线。

关闭非最后窗口只释放该窗口的本地状态，不停止共享 Host；关闭最后窗口使 desktop 退出时，desktop-private Host 随之停止，service Host 不受影响。Workbench 不提供全局 **Stop Host** 控件。

## 设计系统边界

### 骨架与主题

新工作台代码通过语义令牌表达表面、前景、边框、焦点、状态、排版、间距、密度和动效，不在页面中分别创造同义视觉决策。

主题可以改变语义令牌的解析值，但不能改变信息架构、区域语义、内容、动作、授权、公共组件 API、键盘行为和状态含义。字体、间距和密度可以触发重排；当前实体、焦点、文本选择、滚动锚点和待处理上下文必须保留。

新增主题能力以 Rust 中的语义令牌为正本，GPUI Theme 只能由其单向派生；实现与对应架构评审在同一变更中落地。出现真实的外部主题或设计工具交换需求后，再引入公共主题格式和生成工具。

### 组件、动作与区域

优先组合现有组件。新的共享组件需要定义用途、类型化 API、组合方式、状态、键盘与焦点、语义令牌、无障碍行为和测试；局部一次性组件不需要独立建设公共抽象。

同一动作由按钮、菜单、命令面板和快捷键共享定义，不分别实现业务行为。新面板进入稳定区域，使用稳定标识和可迁移的布局数据；首版不提供任意位置与任意样式的扩展方式。

界面技术与依赖边界见 [ADR 0006](decisions/0006-use-gpui-kit-for-mvp-ui.md)。

### 演进与例外

共享组件、语义令牌和公共交互模式采用 `Draft → Preview → Stable → Deprecated → Removed` 生命周期。Stable 需要真实使用、契约、文档和测试；移除公共能力需要替代者与迁移路径。局部实现不需要为生命周期另建文档。

偏离既有模式的例外必须在变更中说明范围、理由和回收条件。例外不能因为没有记录而变成新的默认风格。
