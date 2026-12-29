# Metis 界面设计指南

本文是 **Metis 自身产品界面**（Desktop、TUI、Mobile）的设计基线，用于指导本仓库日常 UI 开发与评审。流程入口见 [`.agents/skills/ui-design/SKILL.md`](../../.agents/skills/ui-design/SKILL.md)。

> 范围说明：本文档只规范 Metis 自身产品界面的设计与体验；跨项目的宿主持久化任务能力见 [Work 系统设计](../work-system.md)。

## 1. 核心体验原则

1. **独立 Metis 品牌与 Provider 中立**：所有产品界面以独立的 **Metis** 套件为核心叙事。DeepSeek 仅是与 Anthropic、OpenAI、Google、Kimi、Ollama 及自定义网关完全平等的 Provider 之一；严禁在界面层写死厂商清单或固定三档思考强度，模型与推理能力须由能力元数据动态驱动。
2. **按频次分层，杜绝双层套娃**：常驻外框（顶栏、侧栏、全局底栏）严格只承载高频定位、切换与实时信号；低频配置与节点清理收纳至二级入口；节点全健康时保持静默，不以 `2/3` 计数制造视觉噪音，杜绝外壳与内嵌页双层套娃。
3. **信息丰沛，表达克制**：优先使用紧凑视觉符号、状态圆点、微胶囊芯片、遵守 `prefers-reduced-motion` 的克制微动效，以及锚定在触发源附近的详情弹层，拒绝文字墙与机械化状态标签。
4. **键盘优先，多端语义一致**：
    - **Metis Desktop**：宽屏主力工作台，基于 8 大焦点区、渐进披露侧栏与宏观/微观 Work OS 工作台、侧栏聚焦不激活、输入法安全的 9 层 `Esc`、单一 `CommandRegistry`（统一驱动 `Mod+K` / 顶栏提示 / `?` / 动态和弦键位图）与终端 PTY 透传实现全键盘流畅操控。
    - **Metis TUI**：零鼠标依赖，流式输出不跳屏、快捷键直观可发现、弱网断线诚实可见。
    - **Metis Mobile**：单手竖屏高频操作，默认进入节点总览与待审批收件箱，不硬塞桌面多栏结构。
5. **语义令牌唯一事实源、4K 缩放与一键主题**：颜色、层次背景、边框、圆角与间距统一通过 OKLCH `--metis-*` 浅/深双套语义令牌（TUI 使用集中主题表）定义，同时提供持久化 4K 缩放（`Ctrl/Cmd +/-/0`）与底栏一键主题切换。
6. **诚实状态与真实运行时零 Mock 兜底**：任何联网或异步界面必须覆盖 `idle`、`connecting/loading`、`ready`、`empty`、`offline/reconnecting`、`error` 六态并提供可执行恢复动作；**live Electron 运行时严禁在主机离线或模型未配置时注入假主机、假会话或假模型**。
7. **跨端主机生命周期与高危防护**：跨端统一主机生命周期（`active` / `ephemeral` / `discovered` / `hidden`）与节点状态（`online` / `degraded` / `offline`）语义；停止运行、吊销公钥、删除配置及高危权限审批必须分级防误触，高危按钮不得置于默认焦点或高频点击路径。
8. **真实渲染实测验证**：任何 UI 改动均须在深/浅色主题、常规/窄窗宽度与完整交互流程中实测验证，不凭静态代码臆断。

## 2. 分级设计流程（按改动大小匹配成本）

不把每次小改都变成设计项目，也不靠拍脑袋推翻核心交互：

- **局部修改（Local）**：调间距、修正文案、补齐单个按钮/报错态、复用既有样式。直接按本指南语义令牌实现，验证浅色/深色与窄窗表现即可，不需要写设计简报。
- **新模式 / 跨端结构改动（New pattern）**：重做桌面壳布局、新增全局导航、定义新的跨端交互模型（如节点切换器、审批收件箱、Work 面板）。按三步推进：
    1. 写一份不超过一页的简短 **Brief**（目标用户场景、核心状态、约束）；
    2. 给出 **2–3 个在信息层级或布局上有实质差异的方向**（真实可交互原型或轻量静态预览，禁止只改配色凑数）；
    3. **人类拍板选定方向**后再收敛实现，并将新确定的约定回写进本文档。

## 3. 语义令牌基线（Web / Desktop / Mobile）

Desktop 与 Mobile 界面共享一套基于 **OKLCH** 色彩空间的 `--metis-*` 语义令牌分组，提供 **3 套精选氛围主题**——**`stone`（暖纸墨韵，默认）**、**`slate`（极简微灰）** 与 **`dusk`（静谧微蓝）**，并成对维护感知均匀的 `light` 与 `dark` 四级表面梯阶（默认通过 `prefers-color-scheme` 自动跟随系统，支持在 `设置 → 外观` 或底栏一键切换，切换时以 2 帧过渡锁实现全表面瞬时同步、零错位重绘）：

| 分组           | 语义令牌                                                                                                                                                                                  | 用途                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 表面层级       | `--metis-bg-chrome` / `--metis-bg-canvas` / `--metis-bg-surface` / `--metis-bg-elevated` / `--metis-bg-code` / `--metis-bg-hover` / `--metis-bg-active`                                   | 外框与侧栏、主工作画布、输入与交付表面、弹层浮层、代码块底色、悬停与激活底色（按 `stone` / `slate` / `dusk` × 浅/深成对调校） |
| 边框与分隔     | `--metis-border-hairline` / `--metis-border-subtle` / `--metis-border-strong` / `--metis-surface-highlight`                                                                               | 极细分割线、常规分隔线、输入框与聚焦边界、顶部微高光内阴影                                                                   |
| 文字层级       | `--metis-text-primary` / `--metis-text-secondary` / `--metis-text-muted`                                                                                                                  | 主标题与正文、次要元信息、占位与辅助说明                                                                                     |
| 交互强调       | `--metis-accent` / `--metis-accent-subtle` / `--metis-accent-fg` / `--metis-focus-ring`                                                                                                   | 当前激活态、主操作按钮、文字反色与焦点环                                                                                     |
| 状态语义       | `--metis-status-online` / `--metis-status-working` / `--metis-status-approval` / `--metis-status-unread` / `--metis-status-degraded` / `--metis-status-offline` / `--metis-status-danger` | 在线健康、运行中、待审批/待回答、未读更新、连接降级、离线与危险操作                                                          |
| 事项状态双编码 | `--metis-work-shaping` / `--metis-work-plan-review`（靛蓝 ~268°） / `--metis-work-ready`（冷蓝 ~238°） / `--metis-work-active`（琥珀 ~78°） / `--metis-work-review`（紫罗兰 ~308°） / `--metis-work-blocked`（警示红 ~25°） / `--metis-work-done`（植物绿 ~145°） / `--metis-work-superseded` / `--metis-work-composted` | 统一 `<WorkStatusMark />` 12px 差异化字形（虚线圆/文档核验/空心圆/半满进度环/眼形/警示圆/实心对勾/双向替换/归档盒，9 态两两可辨）与 `WORK_STATUS_LABEL` 唯一中文文案，按 3 氛围 × 浅/深 6 变体成对调校，色弱与灰度下亦可一键分辨 |
| 语法与终端着色 | `--metis-syn-*`（13 语义类） / `--metis-tool-*`（`read` / `edit` / `exec` / `agent` / `web` / `error`） / `--metis-ansi-*`（16 色 SGR）                                                   | 零重分词代码高亮色板、工具行 12px 克制微色相图标与浅/深双主题可读 ANSI 终端着色                                              |
| 排印、预设与图表 | `--metis-font-sans`（含 `Metis CJK` 光学配对） / `--metis-font-prose` / `--metis-font-mono` / `--pele-*`（映射到 `--metis-*` OKLCH 令牌）                                               | 3 套 `设置 → 外观` 字体预设（`precision` 精简现代 / `reading` 温润长文·霞鹜文楷屏幕版 / `craft` 终端匠艺·Maple Mono/Sarasa）与 `pele` Mermaid SVG 浅/深一致着色 |

## 4. 视觉与交互红线

- **禁止厂商硬编码与固定档位**：严禁在组件中写死 Provider 列表、把 DeepSeek 设为唯一默认叙事，或将思考强度写死为固定三档。
- **拒绝常驻健康计数、胶囊泛滥与双层边框**：常驻外框严禁出现全健康时的 `2/3` 计数或低频设置重复堆积；激活态拒绝“左侧粗彩条”；会话活动轨迹（工具调用、斜杠回执、子代理委派等）严禁使用 `999px` 胶囊芯片与多层嵌套盒子；输入框聚焦只允许外层 `.composer-card:focus-within` 光晕，禁止内层编辑表面（CodeMirror 6 编辑区）绘制独立描边与“框中套框”。
- **拒绝文字墙与机械标签**：能用状态圆点、图标、紧凑芯片、微动效（遵守 `prefers-reduced-motion`）与锚定弹层表达的，不铺陈冗长文案；纯图标按钮必须附带 `aria-label` 与 `title`/tooltip。
- **真实运行时零 Mock 兜底**：live Electron 运行时严禁在连接失败或未配置 Provider 时伪造主机、会话或模型数据掩盖空态/离线态。
- **键盘与输入法铁律**：快捷键统一注册于 `CommandRegistry`；IME 组合输入期间 `Enter` / `Esc` 不得误触发发送或关闭；终端聚焦时按键必须透传给 PTY。
- **单一滚动、零抖动与真实锚定**：每列只保留一个主滚动容器；悬停操作不得引发重排；菜单、选择器与遥测弹层必须直接锚定在触发源附近展开。
- **真实验证不造假**：UI 改完后以真实桌面/浏览器窗口在深浅色、常规/窄窗及交互链路下实测；不得凭脑补宣称界面已对齐。

## 5. Desktop 阶段二架构与交互基线

Desktop 阶段二全面收敛为 **单层原生桌面工作台**（底层宿主与主进程多节点连接池架构参见 [ADR 0004](../decisions/0004-progressive-desktop-shell-evolution.md)），视觉与交互遵循以下正式基线：

### 5.1 单层原生外壳、多平台标题栏与全局状态底栏

- **多平台标题栏与单层 DOM**：Windows 使用 `titleBarStyle: 'hidden'` + `titleBarOverlay`（高度 `40px`），macOS 使用 `hiddenInset`（避让交通灯），Linux/Windows 隐藏系统原生菜单栏（无冗余 `File/Edit/View` 外壳）；顶栏通过 `-webkit-app-region: drag` 支持拖拽、所有交互控件标记 `no-drag` 并按平台预留系统控制区安全留白（Windows 右侧、macOS 左侧），全部工作区元素运行在单一原生 DOM 内；
- **冷启动对齐、全表面主题与 4K 缩放**：冷启动窗口背景与首屏底色与 `--metis-bg-chrome` 对齐以消除启动闪烁；统一消费 OKLCH `--metis-*` 浅/深语义令牌并全局瞬时同步，主题切换同步 `nativeTheme.themeSource`、窗口背景与 Windows `titleBarOverlay` 配色，支持持久化缩放（`Ctrl/Cmd +/-/0`）；
- **统一 26px 全局底部状态栏（Global Bottom Status Bar）**：横跨整个窗口底部，严格仅承载 **全局与应急定位状态**，不与全局顶栏、会话顶栏或会话级遥测重复：
    - **左侧**：
        - **应急主机告警槽（健康态静默）**：全节点健康（`online`）时左侧彻底留白、不展示本机名或 `2/3` 计数；仅当存在 `offline`、`degraded`、`connecting` 或启动中的纳管节点时浮现显性告警芯片（`⚠ <名称> · 离线/异常`，窄窗永不隐藏），点击在正上方展开节点列表、重连与节点设置入口；
        - **全宽审查兜底工作区**：常规态下工作区与分支信息由顶栏与会话执行栏承接，底栏仅在**全宽代码审查模式**下显示只读工作区项目槽（有分支时显示分支图标，否则显示文件夹图标）；
        - **条件 `MCP / Jobs`**：仅在已连接 MCP 服务或运行中后台任务数大于 0 时显现（点击展开详情弹层，窄窗优先隐藏）；
    - **居中**：临时和弦前缀轻提示与运行态二次 `Esc` 停止提示（空闲隐藏）；
    - **右侧**：
        - **常驻订阅配额槽（Provider 中立，脱离活跃会话绑定）**：跨 `全局总览`、`事项主页`、`草稿` 与 `活跃对话` 全程常驻，经 `resolveResidentQuotaEntries` 聚合当前聚焦机器全部已就绪/低余量/待登录订阅引擎配额以及运行中远端机器的低余量（`≤20%`）告警；无支持配额的引擎时干净隐藏（0px，绝不捏造 `0%`）；单引擎呈 `[<ProviderGlyph /> 77%]`，多引擎紧凑并排展示（如 `[A 77% · C 42%]`），后台按冷却周期静默刷新期间保留上次数值、绝不退回空转 `◌ 配额`；低余量（`≤20%`）/ 危险（`≤5%` 或已耗尽）/ 需登录（`配额 · 待登录`）升级语义色且窄窗不隐藏；点击或按 `g q` 向上展开按引擎分组的配额弹层，支持 `r` 手动刷新、`Esc` 关闭与 `auth_required` 一键 `立即登录`（直达 `metis:open-engine-auth`）；
        - 条件缩放指示器（仅当缩放 `!= 100%` 时以低饱和缩放图标 + 百分比显示，点击复位）· 一键主题切换 · `?` 快捷键速查表；
    - **交互与窄窗退化**：底栏每个槽位点击均在正上方展开锚定详情弹层；窗口变窄时按确定性优先级逐级隐藏次要槽位，严禁折行或溢出裁切。
- **统一 OKLCH 基础控件原语（`components/primitives/`）与全局防竖排铁律**：
    - 全桌面渲染层统一消费 `components/primitives/` 提供的四大基础原语——`<AnchoredPopover>`（视口自动翻转、零抖动定位与 IME 安全 `Esc` 关闭）、`<MetisSelect>` / `<SearchablePickerPopover>`（统一表面边框、分组标题、超过 6 项自动内嵌过滤框、完整键盘导航）、`<MetisCheckbox>` / `<MetisSwitch>`（`15×15px` OKLCH 矢量复选框与无障碍开关，支持 `indeterminate`）与 `<SegmentedControl>`（`xs`/`sm`/`md` 胶囊分段器），业务组件零裸 `<select>` 与零裸 `<input type="checkbox">`；
    - 全仓交互按钮、标签页、胶囊、徽标与状态芯片强制 `white-space: nowrap; flex-shrink: 0;`，可收缩标题成对具备 `min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`，并由 `verify:ui` 在 `1440×900` 与 `960×720` 双视口自动化校验零水平溢出与零中文一字一行竖排。

### 5.2 顶栏、左侧栏与主机生命周期

- **全局 5 级交互式面包屑顶栏（`TopBar`）**：
    - **左区（唯一权威层级导航）**：紧邻侧栏开关常驻统一 5 级路径 **`[🧭] › [机器] › [项目] › [事项 | 独立对话] › [会话]`**（依当前 `CanvasMode` 动态裁剪深度；子代理会话末尾附紧凑 `↳ 子代理角色`）：全端统一 `<Compass />` 总览图标；单机健康态下「机器」段仅渲染紧凑 `<Laptop />` 图标（悬停示主机名），多机或远端节点渲染 `<Laptop/Server /> + 机器名`；**双热区统一交互**——点击任意层级主体直接跳转（草稿绑定事项附 `×` 解绑；常规活跃会话标题点击原地行内重命名），点击任意独立 `›` 按钮（展开态旋为 `⌄`）弹出复用 `<SearchablePickerPopover>` 的同级可搜索切换框（支持快速新建/切换机器、工作区、事项/独立对话与同级会话）；窄窗（`960×720`）下按优先级阶梯式省略标题段，绝不撞击中区搜索框；
    - **中区与右区**：中区为 `Mod+K` 全局命令与搜索入口（含 `事项` 分组与 `!` 过滤）；右区依次承载**统一实时注意力胶囊（活动中心）**、**`session` 画布下的右侧审阅与终端开关（`.layout-toggles`）**（代码工作区能力在存在有效 `cwd` 时原生常开）以及最右侧 **随手唤起入口（`topbar-metis-orb`，`Mod+J`）**。各按钮快捷键提示由 `CommandRegistry` 动态提供，顶栏不堆砌设置齿轮或重复的主题按钮。
- **渐进披露左侧栏（`Sidebar`）**：
    - **单一顶栏主入口与精简头部**：顶行保留 **`全局总览`（统一 `<Compass />` 图标，`data-testid="sidebar-nav-overview"`，`g m` 主键，`g w` 兼容别名，右侧展示唯一权威待拍板计数徽标或静默 `g m` 提示）** 并排 **`+` 快捷新建菜单（`新建独立对话` / `记一笔事项` / `派发后台任务`）**；本机双节点经持久 `nodeId` 自动合并去重，**单机态彻底隐藏 `<HostScopeHeader>`**（仅真实纳管 `≥ 2` 台不同机器时显示轻量节点作用域筛选条）；收敛为单一工作区层次树（无「按项目 / 按状态」切换），仅保留按需展开的紧凑单行筛选框（`/`）；
    - **严格工作区白名单与内部控制路径屏蔽**：`$METIS_HOME` 本身及除 `$METIS_HOME/worktrees/**` 外的全部内部控制目录（`work/chief`、`work/sidecar`、`work/scratch`、`acp-cwd`、`acp-overlay`、`acp-sessions`、`drafts`、`host` 等）在服务端注册表自愈清理、RPC 网关与渲染层三层硬屏蔽，同时剔除 `origin === 'chief' | 'sidecar'` 会话；侧栏顶层工作区严格仅渲染用户显式注册的 `workspaceEntries`，严禁凭会话 `cwd` 反向合成顶层工作区——未归属已注册工作区的历史会话统一收纳至列表末尾默认折叠的单行 **`未归属目录对话 (N)`**（0 条隐藏，支持一键删除或将该目录注册为工作区）；
    - **条件紧凑 `正在发生` 快捷条（`data-testid="sidebar-live-strip"`，Calm UI）**：无运行中（`running`）或等待拍板（`approval` / `question`）会话时**完全不挂载（零空白占位）**；存在活跃项时按 `待审批/提问 > 运行中` 排序最多展示 **`5` 条**单行紧凑摘要（保留 `data-session-id` 与右键菜单供一键接管，超出时展示 `查看全部 (N)` 聚焦图谱活跃节点）；
    - **统一层次模型**：在侧边栏、设置页与对话执行栏统一为 **`主机 → 工作区 (仓库) → Worktree (主仓 / 托管 / 外部) → 事项 / 独立对话 → 会话`** 层次模型（普通非 Git 目录跳过 Worktree 层）；手动添加外部 Worktree 路径时自动归并至其所属主仓，不再分裂为平行工作区；
    - **草稿第 0 帧全视图同构绑定（Draft Session）**：新建会话先进入前端草稿态、不落盘；携带 `pendingWorkId` 的事项草稿在**第 0 帧**即直接归入侧栏对应 `Work` 子树顶部（自动展开该事项节点，绝不计入 `独立对话`），并在全局 `TopBar` 面包屑与画布保持同构定位，首轮发送物化前后在侧栏位置零跳动；独立草稿自然内嵌于所属工作区/Worktree 下，屏蔽持久态操作，首次发送时原子创建后端会话；
    - **默认 1 层折叠、逐事项会话折叠与独立对话冷折叠**：
        - 各已注册工作区默认以单行折叠态呈现（原始大小写项目名 + 远端主机微标 + 仅在存在运行/待拍板项时亮起的边缘状态点 + 右键/`···` `WorkspaceGroupMenu` + 悬停快捷新建对话），自动跟随展开当前活跃会话/事项所属工作区；支持折叠态记忆与 `Alt+Click` 同级批量折叠；
        - 展开工作区后，`活跃事项` 行统一使用 12px `<WorkStatusMark />` 与含状态的 `title`/`aria-label`（`标题 · 状态`）；每条绑定了会话的 `Work` 左侧均提供独立折叠开关（默认折叠，行尾显示会话数，选中或阻塞待处理时自动展开；单击事项标题进入 L2 `WorkItemHomeView`，单击箭头原地展开/收起）；归属事项的独立 `reviewer` 审查会话彻底从「独立对话 / 未归属目录对话」剔除（零泄漏），运行中/待处理审查通过 Active Peek 即时呈现，已完结审查会话折叠收纳于事项子节点末尾的默认收起单行 **`审查记录 (N)`** 中（选中审查会话或命中筛选时自动展开）；存在托管或外部非主仓 Worktree 时同级保留可折叠 **`隔离环境`** 分组；
        - **`独立对话` 自动冷折叠**：直接展示活跃/待处理会话与最近 **`6` 条**近期对话，第 `7` 条及更早对话原地收进单行折叠入口 **`更早对话 (M)`**（选中或命中筛选时自动展开）；各工作区下的 **`已完成 (N)`**（连同其绑定会话）及末尾条件 **`未归属目录对话 (N)`** 均默认折叠且 0 条隐藏；
        - **无嵌套项目总控室联动**：当主画布位于 L0 `全局总览` 时，单击侧栏工作区行直接在全局图谱中聚焦/切换该项目子图；位于 L2/L3 时折叠箭头与行主体解耦，单击原地展开/折叠并更新 `activeWorkspace` 上下文；工作区/Worktree 菜单提供「浏览文件」「查看 Git Diff」「在全局图谱中查看」与三态保护的「从列表移除」（不删除硬盘文件）；
    - **统一 5 秒可撤销「删除对话」与极简底栏**：
        - 侧栏底栏仅保留 **`⚙ 设置`**（无工作区时附 `+ 添加工作区` 引导）；
        - 会话悬停与右键菜单统一提供 **`删除对话`**（空闲会话即刻软隐藏并弹出 5 秒 `UndoToast` 可一键无损撤销，超时或关闭窗口时双引擎落盘删除——ACP 物理清理 `.json` 与 `index.sqlite` 行，DSH 在 `sessions-meta.json` 写入持久化 `deletedAtMs` 墓碑并全链路屏蔽；运行中或待拍板会话弹出默认聚焦「取消」的二次确认框）。
    - **设置页「工作区」嵌套卡片治理**：
        - 侧栏新建下拉与会话顶栏工作区弹层底部均提供「管理工作区…」直达统一设置 **`工作区` 分页**，按统一层次模型收敛为 **单仓库一卡** 的嵌套卡片治理视图；
        - 顶部操作条提供 `+ 添加工作区`、`检测路径`（进入时自动对在线节点执行路径健康校验，离线节点保持静默）及分级批量清理——`清理失效路径`、`清理无会话工作区`（包含当前草稿绑定的空工作区并在预览清单中明确标注，移除后自动切换草稿工作区）与 `清理闲置干净 Worktree`（批量清理严格限定 Metis 托管且干净闲置的目录，绝不触碰主仓或外部 Worktree，并保留本地分支）；
        - 每张仓库卡片头部展示原始大小写仓库名、远端主机徽标（本机静默）、路径健康度、紧凑计数、`+ 新建 Worktree`（支持新建分支或检出已有本地分支）及移除入口；卡片内按 `主仓 → 托管 → 外部` 顺序嵌套展示全部 Worktree（包含外部 Worktree 的路径健康度与 `外部` 标识，以及托管目录根路径与 `干净` / `未提交 N` / `目录缺失（可回收）` 状态徽标），支持直接 `新建会话`、`打开目录`、`清理/移除`（托管与外部 Worktree 均复用风险确认弹窗，运行态拦截并可跳转——外部 Worktree 允许用户在 Metis 中通过显式风险确认弹窗勾选确认外部目录删除与脏树强删守卫后执行 `git worktree remove`；主仓永不可删除磁盘目录）；
    - 统一设置（Unified Settings）保持为左下角二级低频入口，其中 **`模型` 设置页保持 Provider 中立**（平等支持 Anthropic、OpenAI、Google、DeepSeek、Kimi、Ollama 与自定义网关，动态加载可用模型与推理能力），绝不写死厂商或兜底假数据；该页顶部内嵌 Provider 中立的 **`FastModelSettingsCard`（即时语义辅助 / 快捷模型双槽配置卡）**，独立配置 `L1-Decision`（默认 `off`）与 `L1-Ask`（默认 `engine_reuse`），支持单配共享（`sharedProfile`）、本机/局域网 `allowPrivateHttp` 显式开关以及环境变量名（`apiKeyEnvVar`）或宿主已配凭证引用（`credentialRef`），严禁明文 API Key 输入与落盘（老版本远端节点返回不支持时诚实展示「暂不支持」）；**`角色与权限` 设置页**精确对齐 **5 个引擎中立内置角色**（`orchestrator` / `planner` / `worker` / `explorer` / `reviewer`，详见 [ADR 0017](../decisions/0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md)），表单将旧「分类」与「Work 角色」收敛为单一 **`角色原型`** 选择器（附主线阶段徽标，界面隐藏历史 `runtime.workRole` 并在保存时无损保留兼容），新建角色卡片内置 4 个引擎无关的专员起始模板（`worker-fast` / `worker-deep` / `worker-ui` / `explorer-web`），且在 `reviewer` 卡片检测到其默认模型与 `orchestrator` 同属同一粗粒度模型家族时提供厂商中立的异构交叉审查温和提示；其中的「推理力度」选择器严格由所选模型的推理能力元数据动态驱动（`none` 隐藏并提示清除无效旧值、`toggle` 渲染开关分段、`levels[]` 在 `≤ 5` 档时渲染分段胶囊而在 `> 5` 档时切换为下拉选择，绝不写死固定三档，并对不被当前模型支持的历史保存值提供显式警告与清除按钮）；同页按节点隔离呈现 **外部智能体引擎治理（`ExternalEnginesSection`）**——卡片头部按主机展示已认证账号胶囊或 `待登录` 状态徽标，展开态提供登录方式选择与一键登录（代理侧 OAuth 跳转仅经受控 `bridge.openExternalUrl` 打开经 `sanitizeExternalElicitationUrl` 校验的链接；`terminal` 方式在卡片内联展开受控登录终端，支持增量输出、自动提取安全 OAuth 链接按钮、stdin 交互输入与取消，并在节点切换或弹窗关闭时清理轮询），保留动态可复制命令行兜底；支持 `supportsLogout` 的引擎提供 `退出登录` 行内二次确认（`pendingConfirm`，默认焦点置于 `取消`，运行中会话返回 `409 ENGINE_BUSY` 阻断提示，成功退出后清除旧配额缓存）；未声明认证能力的外部引擎诚实标注「由外部 CLI 自行管理登录态」，不渲染无效按钮；卡片展开态同时按需折叠展示 **引擎默认 `附加 MCP 工具` 勾选清单与体积预算表**（当宿主存在 ≥1 个 MCP 服务且引擎声明支持 `stdio` 或 `http` MCP 时呈现，否则彻底隐藏）：采用 `@metis/client-core/mcp-budget` 驱动预算计量条（如 `12.0 KB` 上限，`<80%` 中性 / `80%–100%` 告警色 / `>100%` 危险色并提示超额量，未加载工具的条目诚实显示 `未知大小` 而不捏造 `0 KB`），并对引擎不支持的传输协议、已在主机禁用的服务与「勾选将超出上限」条目禁用新勾选（允许取消旧勾选），勾选保存失败时乐观回滚并展示行内错误。
- **主机生命周期（Host Lifecycle）**：统一收敛为四态——`active`（已配置并纳管）、`ephemeral`（临时直连）、`discovered`（局域网/环境自动发现待接入）与 `hidden`（用户主动隐藏/收起）；清理、隐藏与解绑均收纳在主机管理二级弹层或设置页，不污染常驻外框。

### 5.3 键盘优先交互架构

- **单一 `CommandRegistry`**：所有全局命令、快捷按键与描述由单一注册表声明，统一驱动 `Mod+K` 命令面板、`TopBar` 快捷键提示、动态 `ChordHint`（按键前缀后 `250ms` 于窗口右下角浮现的 Helix 风格紧凑双列键位图）与 `?` 快捷键速查表（按当前焦点区置顶展示），避免快捷键提示与行为漂移。
- **8 大焦点区与 Zed 风格切换**：明确划分 **8 个焦点区**——左侧栏 `sidebar`（侧边栏）、主会话流 `stream`（对话流）、悬浮输入区 `composer`（输入框）、底部停靠区 `bottom-dock`（底部面板）、右侧审查面板 `inspector`（审阅面板）、底部终端 `terminal`（终端）、顶部悬浮随手唤起 `quick-summon`（随手唤起）与可停靠便签问答 `sidecar-ask`（便签问答），并在 `ShortcutSheet` `REGION_LABELS` 穷尽映射；支持 Zed 风格 `Mod+1..4` `ToggleFocus`（首次聚焦、再次返回工作区或收起，在 `quick-summon` 焦点区内 `Mod+1/2/3` 切换三类微意图）与 `F6` 焦点区轮转。
- **侧栏聚焦不激活、树形导航与 `Space` Peek**：侧栏获焦后方向键仅移动焦点而不立即切换主画布；统一工作区树视图支持完整树形键盘操作——`↑/↓`（`k/j`）在可见的工作区、Worktree、事项与会话节点间移动焦点，`←/→`（`h/l`）折叠/展开节点或在父子节点间跳转；在分组行（工作区/Worktree）上 `Enter` 激活聚焦的 Workspace/Worktree（`activeWorkspace`）、`Space` 切换折叠/展开、`o` 直接打开聚焦工作区的右侧文件面板（`Files`）；会话行保持 `Enter` 激活目标会话与 `Space` `240ms` 阈值短按开关 / 长按松手即关 Peek 预览（忽略长按 `e.repeat` 防止闪烁）；`n` 在当前聚焦上下文新建会话，`w` 在当前聚焦仓库打开新建 Worktree 弹窗，支持高速键盘扫视与操作。
- **9 层输入法安全 `Esc` 与运行态防误停（`resolveEscapeLayer`）**：`Esc` 严格按由近及远 9 层优先级依次裁决——① IME 组合态（`isComposing || keyCode === 229`）→ `noop`；② 模态弹层 / 快捷键速查表（`hasOverlay`）→ `close-overlay`；③ 非模态 `QuickSummonBar`（`quickSummonOpen`）→ `close-quick-summon`（在 `requestAnimationFrame` 内经 `summonReturnFocusRef` 归还原焦点并保留 `60 s` 草稿）；④ 活跃按键和弦前缀（`chordPrefix`）→ `cancel-chord`；⑤ L1 图谱原地节点速览（`nodePeekOpen`）→ `close-node-peek`；⑥ `sidecar-ask` 焦点区（输入框聚焦时先 `blur-input`，非输入框时 `close-sidecar`）；⑦ `terminal` 焦点区 → `noop`（透传 PTY）；⑧ 文本输入聚焦（`isTextInput`）→ `blur-input`；⑨ 会话流运行态 **`1200 ms` 双击 `Esc`（或 `Mod+.`）** 触发停止（`confirm-stop` / `stop-run`），静息态返回 `stream`（`return-stream`）。
- **Helix / Neovim / Zed 会话流键盘导航**：处于 `stream` 焦点区（非输入/无遮罩弹层）时，`j`/`k` 在轮次、轨迹归并组与工具折叠行间步进，`Enter` 或 `za` 切换当前聚焦折叠项，`zM` 一键折叠全部非出错轨迹，`zR` 一键展开全部轨迹，`Mod+[`（`nav.back-stack`）与 `Ctrl+O`（`nav.back-stack-jump`）沿 `workbenchNavStack` 视口记忆返回栈回退，在 L3 亦支持 `g p` 返回父会话及 `[ s` / `] s` 在同级子代理间步进，`i` 或 `/` 立即返回主输入区继续键入。
- **终端 PTY 透传**：底部终端获焦时，除极少数全局焦点逃生组合键外，按键一律直通 PTY，避免吞掉 `Ctrl+C`、`Esc`、方向键等终端原生输入。
- **风险分级审批与防隔空误批**：`BottomDock` 接入焦点区 `bottom-dock` 并将其快捷键注册于 `CommandRegistry`，决策卡片单键（低中风险 `1`/`Y` 允许一次、`2` 本会话允许、`N` 拒绝、`R` 聚焦拒绝指引输入框；高危操作禁用“本会话允许”且须 `Shift+Enter` 确认，默认安全偏向拒绝）严格限定在会话 `BottomDock` 安全区（`bottom-dock` / `stream` / `composer`）或 `document.activeElement` 位于 `[data-decision-queue]` 聚焦卡片容器内且非文本输入/无遮罩弹层时响应，杜绝侧栏或终端聚焦时隔空误批。
- **Helix 风格前导快捷键与面板内导航**：前导键涵盖 `g f` 打开/聚焦右侧 `文件` 面板、`g r` 打开/聚焦右侧条件 `文档`（产物）标签并清除未读点（仅当前会话存在 ≥1 份产物文档时激活）、`g p` 从 Subagent 返回父会话、`[ s` / `] s` 在同级子代理间步进、`g q` 开关底部状态栏常驻订阅配额详情弹层、`g l` 展开/收起当前会话的执行计划条（有计划时激活）、`g o` 开关当前会话的扩展配置选项弹层（存在非标准配置项时激活，均与 `g a` 轮转阻塞审批一致由 `CommandRegistry` 与 `250ms` `ChordHint` 统一驱动）；右侧审阅面板内，`InspectorPane` 支持 `{`/`}`（或 `Alt+[`/`Alt+]`）与 `tablist` 方向键在当前可见标签（`变更` / `文件` / `文档`）间切换，`[` 切换当前视图的侧边列表/目录抽屉，`FilesView` 支持 `j/k/h/l/Enter` 文件树导航，`DiffView` 支持 `]f`/`[f` 切换变更文件，`ArtifactsPane` 支持 `j/k`（`↓/↑`）切换产物文档与 `Esc` 关闭浮层抽屉或返回主画布。
- **随手唤起、便签问答与图谱总览快捷键**：`Mod+J`（`chief.quick-summon`，标记 `inputSafe` 与 `terminalSafe`）可在任意文本输入或终端焦点下呼出/收起非模态顶部悬浮 `QuickSummonBar`；`Mod+Shift+J`（`sidecar.toggle`）展开/收起可停靠 `SidecarAskPane`；`Mod+Shift+C`（`chief.toggle-viewport-context`，仅标记 `inputSafe`、`TerminalDock` 保留 `Ctrl+Shift+C` 用于终端复制，故不设 `terminalSafe`）切换随手唤起与便签问答是否附带被动前台视野提示；前导键 **`g m`**（主键）与 **`g w`**（兼容别名）随时直达 L0 **`全局总览`（`WorkLedgerView`）** 并保持最近一次有效的 `GraphViewportMemory`；`Mod+[` / `Ctrl+O` 沿 `workbenchNavStack` 精确还原前序层级与图谱视口。
- **Git / Worktree 与命令面板快捷入口**：`Mod+Shift+W` 统一唤起 `ThreadHeader` 执行环境选择器（`WorktreePickerPopover`，草稿与活跃 Git 会话一致）；`Mod+Shift+B` 打开分支选择器（`BranchPickerPopover`）；`Mod+K` 命令面板支持 `!` 过滤 **`事项`** 分组直达 L2、`~`（及 `/`）工作区/Worktree 快速搜索（在 L0 下直接聚焦对应项目子图），在 `#` 会话搜索中标注子代理来源，并在活跃 Worktree 会话下额外提供 `在此 Worktree 新建会话`。

### 5.4 侧栏会话行交互规范

- **静息态（Resting State）**：
    - 两行紧凑结构，左侧保留固定宽度的状态槽位（Status Slot）：待处理展示 `--metis-status-approval` 圆点、运行中展示 `--metis-status-working` 圆点、已完成待查看（含子代理未查看完成）展示 `--metis-status-unread` 圆点并配合标题加粗标识，查看会话后自动清除（侧栏无置顶状态）；
    - 仅远程主机显示 `Host` 胶囊，本机不显示 `Local`；统一遵循 **`主机 → 工作区 (仓库) → Worktree (主仓 / 托管 / 外部) → 事项 / 独立对话 → 会话`** 层次与自适应扁平树（非 Git 目录跳过 Worktree 层；0 个额外 Worktree 时保持 2 层，≥1 个托管或外部 Worktree 时以 `10px` 轻缩进 + `1px` 引导线展开为 3 层，并以 `GitFork` 图标与 `外部` 轻标区分，手动添加的外部 Worktree 自动归并至主仓；各节点内按 `待处理 > 运行中 > 待查看 > 近期活跃` 自动置前排序，节点折叠态按同优先级在右侧展示状态圆点——无更高优先级状态时展示 `--metis-status-unread` 待查看圆点；工作区标题使用原始大小写与清晰前景色，空工作区与空 Worktree 保持可见，携带 `pendingWorkId` 的草稿行第 0 帧即内嵌于对应 `Work` 子树顶部，折叠态自动记忆并支持 `Alt+Click` 同级批量折叠）；
    - 右缘严格只显示 **1** 项互斥指标：`待审批 / 待回答` > 运行耗时（运行中子代理按整秒平稳递增） > 代码改动（`+add -del`） > 相对时间。
- **悬停与键盘聚焦（Hover / `focus-within`）**：
    - 右缘零抖动覆盖层按状态克制显露图标按钮（显露前 `pointer-events: none`）：空闲态 `删除对话 + ···`、运行/待处理态仅显露 `···`（严禁悬停一键停止）；
    - 悬停约 `750ms` 或焦点下按 `Space`（`240ms` 短按开关 / 长按松手即关）唤起轻量 **Peek 预览卡**。
- **Subagent 树形层级、Active Peek 与有界展开**：
    - 依据 `origin === "subagent"` 严格区分 Subagent 与普通 Fork 会话，不再仅凭 `parentSessionId` 将 Fork 会话误标为子代理；
    - **无框状态字形触发器**：父会话右侧子代理触发器采用无框状态字形加单一紧凑数字（待处理展示告警色圆点 + 数量、运行中展示脉冲工作色圆点 + 数量、静息态展示折叠箭头 + 总数），绝不使用 `active/total` 斜杠分数制造视觉噪音，悬停提示提供各状态分项明细；
    - **优先级排序、仅活跃窥视（Active Peek）与有界展开**：各层级子代理按 **`待处理（approval/question） > 运行中（running） > 失败（error） > 已完成（settled）`** 确定性排序（同级按最近活跃时间倒序）；默认采用 **Active Peek** 策略，仅自动显露至多 **3** 条活跃（待处理/运行中）子代理（同时保留当前选中子代理所在分支不丢失上下文），已完成的一次性子代理静默收纳不自动展开；用户手动展开或命中搜索筛选时呈现全部子节点，并以 **`max-height: 184px` 有界滚动容器**（`overscroll-behavior: contain`）承载，避免大规模子代理冲垮侧栏列表；子代理行采用 **`24px` 紧凑行高**（`min-height: 24px`）；
    - 子代理执行完毕退出活跃态时原地转为 `idle`，保留完整上下文，不删除记录，也不将用户踢出当前查看视图。
- **统一删除、右键菜单与行内操控**：
    - 右键菜单与 `···` 共用菜单项，用分隔线隔离高危/终结类动作（`停止运行`、`删除对话`）与常规动作；空闲删除即刻软隐藏并弹出 5 秒 `撤销 (⌘Z)` Toast（撤销窗口内零磁盘破坏），运行中或待拍板删除需默认聚焦「取消」的二次确认；当前浏览会话被删除或随工作区清理时自动取消订阅并平滑切换至相邻会话或草稿，5 秒内撤销即切回原会话；未归属目录会话的菜单额外提供 `将该目录注册为工作区`；
    - **能力驱动的分叉（Fork）与行内操控**：侧栏右键菜单、快捷键与 `Mod+K` 均按真实运行时能力（`canFork` / `canCursorFork` / `canRewind`）门控，不再硬编码屏蔽外部引擎——支持分叉的引擎可无损复制至最新已完成轮次（不支持时禁用并提示「当前引擎不支持分叉」，首轮未完成或运行中亦禁用并说明）；`F2`/双击支持 IME 安全行内重命名；`/` 切换快捷筛选；支持同工作区拖拽排序。

### 5.5 会话顶栏、会话流、悬浮输入区与底部交互停靠区

- **会话执行环境与交付栏（`ThreadHeader`）**：由于层级导航、会话重命名与主机标识已统一收敛至全局 `TopBar`，`ThreadHeader` 彻底聚焦为单行清爽的执行环境与交付控制栏（普通非 Git 独立对话且无改动/无产物/无分叉时退化为超窄紧凑态，最大化阅读面积）：
    - **左区（Zed 风格成对联动选择器与溯源动作）**：Git 仓库下展示成对触发器 `[Folder/GitFork 主仓/Worktree 名 ▾] / [GitBranch 分支名 ▾]`（普通非 Git 目录维持单段文件夹选择器；Git Worktree 以 `GitFork` 图标强调并归属回主仓名显示，外部 Worktree 标注 `外部` 轻标；绑定 `additionalDirectories` 时附加紧凑 `+<N>` 微胶囊；草稿态同主仓存在并发运行时给出轻量提醒）；分叉会话展示可点击 `Fork [#seq]` 谱系胶囊（原会话已删除时降级为安静只读胶囊）；未绑定事项的独立对话提供低调 `[🔗 关联事项]` 快捷入口；常规态经 L1 纯文件事件低开销感知 `HEAD`，展开弹层按需触发 L2 完整 Git 状态；
    - **左段 `WorktreePickerPopover`（`Mod+Shift+W`）**：严格控宽（`320px`，无说明段落，零溢出），统一收敛 `主仓 Local`、`已有 Worktree`（`托管 / 外部`）、内联搜索、推入式 `新建隔离 Worktree…`（托管在 `$METIS_HOME/worktrees/<repo>/` 下）与 `切换项目` 子页，以及经统一安全确认弹窗守卫的 Worktree 清理/移除（默认焦点置于「取消」、运行态拦截、脏树强删需显式勾选，主仓永不可删磁盘）；
    - **右段 `BranchPickerPopover`（`Mod+Shift+B`）**：承载本地分支搜索/切换、内联新建分支（`Enter` 基于当前 `HEAD`、`Mod+Enter` 基于默认分支）与 **分支漂移提示条**，并为已被其他 Worktree 检出的分支标注 `wt` 直达复用/派生；运行中或节点离线时降级为只读；
    - **右区（交付胶囊与视图菜单）**：存在代码改动统计时展示可点击 **Diff `+add -del` 胶囊**；存在 ≥1 份产物文档时紧邻呈现可点击 **`[文档 N]` 胶囊**（带未读圆点，0 产物隐藏）；最右侧为 `···` 菜单（阅读密度、非草稿导出 Markdown、删除对话）。
- **中英混排阅读排印、全流 Markdown、统一语法高亮与 `pele` Mermaid 图表**：
    - 助手正文、用户消息（含交错 `contentParts` 文本段）、推理思考块（`ReasoningBlock`）、输入区 Live-Preview 编辑表面与右侧文档阅读器统一消费 `MarkdownBody` 与 Desktop 运行时 Chromium 原生 CSS 排印能力：`text-autospace: normal`（中西文自动留白）、`text-spacing-trim: trim-start`（行首标点挤压）与 `line-break: strict`（严格避头尾规则）；代码块、行内代码与键帽显式回落为 `text-autospace: no-autospace`、`text-spacing-trim: normal` 与 `line-break: auto` 以保持代码原貌；
    - 每条消息基于正文内容自动判定并注入动态 `lang="zh"` / `lang="en"`（忽略代码围栏、行内代码与 URL），自动匹配中文舒展行高与英文紧凑行高；完整支持 **LaTeX 数学公式**（KaTeX 渲染，兼容 `$...$` / `$$...$$` 与 `\(...\)` / `\[...\]`）、**CJK 友好强调解析**、**流式 Markdown 未闭合语法自动补全**、**GitHub Alerts 5 类编辑式提示块**（`[!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]`，2px 语义左轨去外框）、**GFM 任务清单**（复选框列表）、脚注、安全内联与本地工作区图片预览（`md-image`，本地位图与经清洗 SVG 异步加载并提供安全回退态）、确定性 CJK/Latin 标题锚点与长代码块折叠/自动换行切换；
    - 常规正文段落、列表、引用、提示块、标题与分割线限定 **`46ic`（紧凑态 `44ic`）舒适行宽**，配合统一 `720px` 阅读列宽，宽屏不拉成难以扫视的长行，窄窗平滑自适应；
    - 通过 `Metis CJK` `@font-face`（`unicode-range: U+4E00-9FFF, U+3400-4DBF, U+3000-303F, U+FF00-FFEF`）配合 `size-adjust: 98%` 完成中文字体与拉丁 UI 无衬线字体的光学字高配对，并可在 `设置 → 外观` 切换 3 套字体预设（`precision` 精简现代 / `reading` 温润长文·正文使用 `LXGW WenKai Screen` 霞鹜文楷屏幕版手书衬线、控件与代码保持锐利 / `craft` 终端匠艺·代码与终端优先 `Maple Mono NF CN` / `Sarasa Mono SC` 2:1 中英等宽）；
    - 会话流代码块、工具读取/差异、右侧 `文件` 与 `变更` 审阅面板统一经窄端口 **`CodeSurfacePort`** 绑定 CodeMirror 6 + Lezer 语法高亮（消费 `--metis-syn-*` 语义令牌，零 `dangerouslySetInnerHTML`，超大文件按字节/行数有界高亮并保持 1:1 行号对齐）；Markdown `mermaid` 代码块由 `pele`（懒加载）本地渲染为内联 SVG，颜色、边框、字体与系列色经 `--pele-*` 令牌直接映射至 `--metis-*` OKLCH 浅/深双套变量（强制关闭外链/外图并经纵深 SVG 净化器校验后挂载 DOM），支持图表/源码切换、复制代码与支持滚轮缩放/拖拽平移的灯箱放大视图。
- **零卡片编辑式编排流（Zero-Card Editorial Flow）与斜杠回执**：
    - 用户消息采用右对齐克制中性卡片（按提交顺序忠实渲染 Markdown 文本与图文/引用等 `contentParts` 交错排布），助手回复采用全栏平铺编辑式排版；悬停操作仅透明显隐且零抖动——按会话能力动态显露 `编辑并 Fork`（DSH 或具备 `canCursorFork` 且携带 `cursorId` 的消息）、`从此 Fork`（具备 `canCursorFork` 的历史检查点或仅头部 `canFork` 的最新已完成回复）以及破坏性 `回退到此处`（需具备 `canRewind` 且消息已绑定 `cursorId`，亦可通过 `Mod+K`「回退上一轮…」触发）；
    - **破坏性回退安全护栏（`RewindConfirmModal`）**：所有原地回退必须经模态二次确认（`useRegisterOverlay(true)` + IME 安全 `Esc` 关闭），默认焦点严格置于 `取消` 按钮以防误按 `Enter` 确认；预览将被永久移除的后续轮次数与首条摘录，并依据引擎真实 `rewindsFiles` 能力诚实告知边界（为 `true` 时醒目警示「同时回滚工作区文件改动」，为 `false` 时说明「仅回退对话上下文，不会自动撤销已修改的磁盘文件」）；当引擎支持 `canFork` 时在弹窗左下角提供安全的 `改为无损分叉` 替代入口，提交完成后自动失效本地历史缓存、重置轮询游标并按需刷新 Git 状态；
    - **零卡片无框轨迹、10+ 专属语义视图与实时流式工具**：全面去除工具外层卡片盒框（`.tool-subagent-block`、`.tool-diff-surface`、`.tool-terminal-surface` 均零边框、零圆角底板、零阴影）与冗余 `26px` 表面顶栏，严禁 `999px` 胶囊芯片；每步默认以单行无框节点（12px `--metis-tool-*` 微色相类目图标 + 语义动词/目标 + 行内指标）落在正文脊线上，展开后沿 **`1px` 纵向发丝缩进线（`.tool-spine-indent`）** 垂落单行轻工具条与详情（出错项保留红态提示与退出码且默认展开）；连续的只读/搜索/抓取步自动收敛为单行 **探索归并（Exploration Rollup）**，同一工具块内连续 `≥ 2` 次无报错的只读事项查询/记忆检索（`work_query` / `work_recall`）同步收敛为单行 **事项只读归并（Work Read Rollup）**，关键阶段信号与状态变更（`work_signal` / `work_mutate`）始终保持独立单行高可见度；其余调用按协议 `toolKind` 与 `viewPayload` 路由至 **10+ 专属语义视图**——`Read`（带行号 Lezer `CodeSurface`）、`Search`（按文件分组与高亮命中跳转）、`Edit / Write / Patch`（双栏行号 Lezer 差异与未变更上下文折叠）、`Delete / Move`（删除线与重命名跳转）、`Execute / Terminal`（主题感知 16/256/TrueColor ANSI SGR 解析、`\r` 进度条覆写与 `stderr` 左轨区分）、`Subagent`（无框委派行、可展开嵌套子步骤与一键钻取）、`Todo / Plan`（任务状态清单）、`AskUser`（问答对记录）、`Web`（严格 `http(s)` 外链的搜索结果与抓取 Markdown）、`Skill`（仅呈技能名/说明/路径元数据，绝不倾倒整份长文）、`Work`（在内置 DSH 与外部 ACP 引擎下统一呈现 V2 扁平参数的语义化中文动词：`宣告阶段就绪` / `请求人工拍板` / `提交拆解提案` / `上报外部阻塞` / `登记跟进发现` / `提交审查结论` / `登记阶段产物` / `更新立项方案` / `查询待推进事项` / `查询依赖图谱` 等，完整承接依赖边、拆解子项、规格更新、L1/L2/L3 产物摘要与正文，支持产物文件路径直达右侧文件面板与点击 `wrk_*` 事项原地展开右侧 `WorkStageDrawer` 或推栈进入 `WorkItemHomeView`，严禁暴露底层原始工具名、内部事件名或合成英文 `toolSummary`）及 `MCP`（结构化 KV 参数表 + 智能 JSON/Markdown 结果查看器）；运行中的编辑（DSH `tool-call-delta` 渐进提取）与终端命令（DSH `job.follow` / ACP `terminal/*` 实时流）自动展开共享的限高尾部跟随视口（`LiveStreamingViewport`，用户上滚脱离底部 `>24px` 时自动暂停跟随并浮现「跟随输出」回底按钮），配合实时耗时计时器呈现零跳动流式反馈；
    - **执行上下文零气泡污染**：DSH 与 ACP 共享的执行上下文注入（`<METIS_EXECUTION_CONTEXT>` 与外层 `<USER_MESSAGE>` 边界）在渲染层与事件归一化层精准解包——人类气泡仅呈现纯净用户输入原文，常规快照/增量由顶栏胶囊呈现，阶段转移、审查自动返工与产出补齐等系统轮次折叠为单行 `system_notice` 提示，绝不泄漏裸 XML 或伪造人类消息；
    - **斜杠命令回执双轨排版**：变更会话状态类命令（`mutation`，如 `/permission`、`/model`、`/plan`、`/compact`）以 **`1px` 全宽水平编辑分隔线（Editorial Rule）** 居中展示命令与结果摘要（出错或含长详情时沿发丝缩进线展开）；查询/只读类命令（`query`，如 `/status`、`/help`）以及审批/问答不可变时序回执以 **`2px` 静音左发丝线日志（Editorial Log）** 呈现，去边框与阴影噪音；
    - **上下文压缩与结构化流内通知**：收到 `compaction_update` 时，运行中在会话流底部展示轻量单行 `正在压缩上下文…` 状态行（遵循 `prefers-reduced-motion` 并在轮次结束/报错/归档时自动清理），完成后插入全宽发丝线时间轴分隔符（`✦ 上下文已压缩 · before → after tok (-N%)`，附默认折叠的「查看摘要」抽屉），失败则降级为 `warning` 通知并附带受状态守卫的 `重试 (/compact)` 按钮；结构化 `system_notice` 按 `info` / `warning` / `error` 三级渲染 `StreamNoticeCard`（`warning` / `error` 使用 `2px` 语义色左轨，绝不堆叠告警横幅），按上下文条件显隐 `前往登录`（仅当 `AUTH_REQUIRED` / 未登录告警且主机在线时显现，直达对应节点引擎认证卡片）、`重试`、`查看配额`（仅当当前会话存在配额槽时显现）与经 `sanitizeExternalElicitationUrl` 校验的 `查看详情` 外链动作；
    - **明晰底部表面分隔与导航**：会话流与输入停靠区采用明晰表面分隔（不使用底部渐隐遮罩）——会话流滚动区底部保留 **`32px` 呼吸留白**，下方输入停靠区（`.composer-dock-wrap`）以同画布实底衔接，**仅当会话流向上滚动脱离底部时在停靠区顶部呈现 `1px` 发丝边框**（`.has-scroll-below`）提示下方尚有未读流；向上浏览历史时浮现 `↓` 一键回底，最右侧提供轻量轮次定位轨（Turn Rail），并完整支持 §5.3 的 Helix/Neovim/Zed 键盘流导航（`Esc`/`i`/`/`/`j`/`k`/`za`/`zM`/`zR`/`Ctrl-o`/`Ctrl-i`）；含代码改动的轮次末尾附带变更文件交付卡；本轮新增或修订会话产物时，在该助手消息尾部附带紧凑的 **产物交付条（`AssistantArtifactsBar`，方案 B）**，最多展示 3 枚产物胶囊（溢出收敛为 `+N` 胶囊），点击直接展开右侧 `文档` 标签并精确定位至对应产物（产物引用随本地历史缓存与快照深拷贝持久保真）。
- **CodeMirror 6 Live-Preview 居中悬浮输入区（Floating Composer）**：
    - `16px` 圆角悬浮卡片内置 **CodeMirror 6 Live-Preview WYSIWYG 编辑器**，在纯文本缓冲区上提供光标就近揭示的 Markdown 实时排版与中西文排印规则；聚焦态仅通过外层 `.composer-card:focus-within` 光晕呈现，**禁止内层编辑表面绘制独立 outline**；
    - **Zed 风格行内原子折叠块、行内图片与双向粘贴切换**：图片（剪贴板粘贴、拖拽或 `+` 菜单上传）、文件引用（`@`）、划词引用片段、Diff 片段、附加目录与长文本粘贴均作为行内原子节点嵌入编辑流并完整纳入撤销栈与光标移动；粘贴长文本（`≥ 6` 行或 `≥ 260` 字符）默认自动折叠为行内粘贴芯片，并在底部浮现即时撤销条支持一键「展开为正文」，同时支持 **`Mod+Shift+V`（macOS `⌘⇧V`）原样直贴** 绕过折叠，亦支持将选中正文反向折叠为行内粘贴芯片，实现折叠块 ↔ 原始正文双向切换；其余非行内上下文（如上传文件与 Diff 批注卡）及草稿态附加参考目录芯片收敛于输入区内部统一上下文托盘（0 条时零常驻占位），严格遵循引擎与会话能力边界（如子代理会话限制非图片文件上传；`附加参考目录…` 仅在在线主机、草稿会话且当前引擎声明 `supportsAdditionalDirectories` 时出现于 `+` 菜单，本机调用原生目录选择器、远程复用 `RemoteDirModal`，切换至不支持的引擎或变更主工作区目录时自动清空并弹出轻提示）；输入 `/artifact [文档名]`（或中文别名 `/文档`、`/产物`）可直接展开并按名称/标题/路径模糊定位目标产物文档（0 产物时给出轻提示而不强开空标签）；
    - **“所见即所发”有序 `contentParts` 与发送顺序预览**：提交时按编辑器内文本与行内节点的精确出现顺序序列化为有序 `contentParts` 协议载荷发往服务端，保证模型收到的图文/引用/代码顺序与用户所见严格一致；存在结构化或图文内容时，底栏显现可选的 **发送顺序预览（Payload Order Preview）** 按钮，向上锚定弹层按序号列出即将发给模型的实际块顺序；
    - **按会话持久化草稿**：未发送的编辑正文、行内节点、图片/文件附件（二进制内容按内容寻址外置为独立 Blob）与 Diff 批注按 `(hostId, draftKey)` 持久化于 `$METIS_HOME/drafts/`（参见 [ADR 0006](../decisions/0006-single-state-root-metis-home.md)），跨会话切换与 Desktop 重启自动恢复，发送成功后清除；
    - **去框化底栏工具条与统一运行配置胶囊（`RunProfileCapsule`，[ADR 0013](../decisions/0013-three-tier-role-orchestration-and-incremental-overrides.md)）**：输入区底栏控件全面去框化——静息态透明无外框，悬停/激活态呈现克制微底色；左侧仅保留 `+`（附件/上下文）、条件显隐的 **`Session Grants` 临时授权胶囊**（`> 0` 项时显示，支持单条或全部吊销）与 **发送顺序预览**；右侧紧邻发送/停止按钮放置条件显隐的 **会话扩展选项触发器（`SessionOptionsPopover`，`[⚙]` / 偏离默认时展示 `[⚙ N]`，快捷键 `g o`）** 与 **统一运行配置胶囊（`[角色 · 模型 · 思考力度 ▾]`）**（窄宽停靠栏下模型段平滑省略而不挤压发送按钮；只读/无限制沙箱以 `5px` 语义微圆点提示；实时会话角色段附锁图标；当模型或思考力度偏离当前角色预设时在右侧呈现微弱覆盖圆点）：
      - 向上展开的统一三段弹层依次承载：**角色区**（草稿态可选，每项附无框主线阶段与成本微标，支持 `Shift+Tab` 快捷轮转并在切角色时自动联动其预设模型与思考力度；实时会话态呈现紧凑只读摘要，仍可随时切换下方模型与力度）、**模型搜索与按提供商分组列表**（保持 Provider 中立，未配置密钥的提供商折叠收敛并提供直达设置入口）与 **动态思考力度控制区**（严格由当前模型能力元数据驱动：`none` 隐藏、`toggle` 开关、或任意长度 `levels[]` 分段胶囊，绝不写死固定三档，保留 `⌘⇧E` / `Ctrl+Shift+E` 快捷键）；
      - 弹层底部按上下文提供一键 **「恢复角色默认」** 与 **「存为『角色』默认」**（对内置角色写入最小化增量覆写补丁，绝不冻结内置提示词）。
    - 所有选择器（`+`、临时授权、顺序预览、会话选项、统一运行配置胶囊、`/` 命令、`@` 引用）均直接锚定在触发源正上方展开；
    - **锚定执行计划条（`SessionPlanStrip`，Direction P1）**：当当前活跃会话存在非空结构化执行计划（`session.plan`）时，在悬浮输入区或底部停靠区正上方紧贴呈现 `30px` 单行进度条（`◉ 计划 done/total · 当前步骤` + 迷你进度条 + `g l` 提示；主机离线附 `离线` 微标）；点击或按 `g l` 向上平滑展开 `max-height: 220px` 步骤清单抽屉（高优先级步骤以圆点标注），按 `Esc` 收起（让位于模态框、已打开弹层与聚焦文本输入）；当 `BottomDock` 出现时自动让位折叠为单行，全部步骤完成后自动收敛为低存在感 `✓ 计划已完成 n/n`，无计划或收到 `plan_removed` 时彻底不占位；
    - **去框化会话级遥测条（`SessionTelemetryStrip`）**：紧贴悬浮输入卡片或只读提示栏下方以无框轻文本槽仅展示当前会话专属指标——`tok/s`、`缓存 %` 与 `Context Ring %`（不新增静息槽位；点击各槽位向上展开锚定明细弹层，`tok` 弹层按数据条件补充展示 `思考 Token`（仅 `thoughtTokens > 0`）与 `会话费用`（仅有效 USD 金额，`< $0.01` 保留 4 位小数、`≥ $0.01` 保留 2 位小数，无费用或非 USD 币种时不捏造 `$0.00` 且同步体现于 `tok` 槽位 `title` 提示），上下文弹层内提供 `/compact` 压缩入口），并对只读子代理、可续聊子代理与已归档会话同步呈现只读模型/推理强度徽标与轮次遥测；无遥测数据时自动隐藏不占位；与窗口底部 26px 全局状态栏职责清晰解耦，不重复放置草稿 Worktree / Git 控件；
    - 运行态发送状态机（IME 安全）：空闲为 `发送 (↑)`；运行中且输入为空为 `停止 (■)`；运行中草拟时并排提供 `停止 (■)` 与 `排队发送 (↑)`（按住 `Mod` 切为 `即时纠偏 / Steer (↳)`）。
- **单一归属底部交互停靠区（Bottom Dock）与三态 `AskUser` 卡片**：
    - 当前会话存在待处理的 **权限审批**、**`AskUserQuestion`（`choice`）** 或 **结构化信息采集 / 外部验证（ACP `elicitation` 的 `form` 与 `url` 模式）** 时，统一停靠在输入区同位底部槽位，取代遮挡式弹窗；ACP `elicitation/create` 表单经 `tryExtractChoiceQuestionsFromElicitationSchema` 自动识别枚举选择题（剥离伪造 `"Other"` 枚举项并配对 `*_other` 补充字段，排除含密码/数值等异构通用表单）并统一渲染为结构化 `choice` 卡片；
    - **正交三态「选项 + 补充说明（Other）」交互与自适应排版**：单选与多选均支持 **① 仅选预设选项、② 预设选项 + 补充说明、③ 不选预设仅填自定义回答** 三种合法提交态（选项与补充至少其一非空即可提交；单选点击选项保留补充文本、再次点击已选选项可取消选中）；选项列表在含 `detail`、单选项超过 26 字或面板宽度 `< 560px` 时采用舒展单列全宽列表（左侧 OKLCH 圆环/复选框 + 右侧数字键帽 `1..9`），仅短选项采用紧凑双列网格；提交按钮按当前组合动态呈现 `提交选择` / `提交选择与补充` / `提交自定义回答`，并经 `formatMultiQuestionSemanticPayload` 向 DSH 与 ACP 传递零歧义三态语义载荷，流内回执（`ToolCallCards`）直接按结构化 `{ selected, custom, answerKind }` 分列展示已选方案与补充说明；
    - **`form` 模式信息采集**：按浅层 JSON Schema 渲染单选芯片（`enum ≤ 4`）/ `<MetisSelect>`（`enum > 4`）、多选数组芯片、数值/整数输入（`tnum` 与边界校验）、`<MetisSwitch>` 布尔开关与文本/密码输入（密码项支持显隐切换，并在服务端落盘与事件流中强制脱敏为 `[REDACTED]`）；支持 `Mod+Enter` 提交、`Tab`/`Shift+Tab` 表单项间自由移动、IME 组合安全与已填写内容的 `Esc` 二次确认取消守卫；
    - **`url` 模式外部验证**：安全高亮展示目标 `origin` 并支持一键复制，仅放行 `https://` 与回环 `http://localhost` / `127.0.0.1` / `[::1]`（本地回环显式展示告警提示）；对 `javascript:`、`file:`、`data:` 及远端明文 `http://` 在服务端、主进程 `view:openExternal` 与渲染层三层联动拦截并展示告警；点击「在浏览器中打开」后呈现 `等待外部确认…` 状态，待 `elicitation/complete` 到达或用户取消/拒绝后自动清除；
    - 多会话并发审批与提问按 `sessionId` 独立映射、互不覆盖；当其他会话仍有待处理项时，`BottomDock` 头部右侧展示可点击队列微标（`dock-queue-badge`，标注剩余数量与跳转快捷键），提交完成当前会话最后一项待处理后底部浮现 8 秒自动渐隐的跨会话连续审批引导条（`attention-next-toast`），支持一键或通过顶栏活动中心、`Mod+Shift+A` / `g a` 连续轮转处理其余阻塞会话；
    - 权限卡盖戳目标 `Host + CWD`，按风险分级防护（高危禁用 `本会话允许`、默认拒绝、提供行内 `拒绝并补充指引`），配合可见键帽在安全焦点区支持单键决策；提交后在会话流写入不可变时序回执。
- **会话内实时 Subagent 调度条（`SessionSubagentStrip`）与双向钻取**：
    - 父会话顶部（`ThreadHeader` / `WorkStageBar` 下方）挂载 `<SessionSubagentStrip />`：无子代理时 0px 完全不渲染；存在子代理时以 `32px` 单行展示汇总状态（脉冲 `子代理调度 · N 运行中` / `N 待拍板` / 静音 `✓ 已调度 M 个子代理`）与横向流式单行调度芯片（角色、任务摘要、实时耗时，单击直接钻取、运行中悬停支持停止，可展开明细抽屉）；
    - 子代理会话顶部 `<SubagentInstrumentBar />` 保留 `[← 返回父会话 (g p)]` 并内嵌同父兄弟子代理快速步进器（`[◀ [s] 2/3 [▶ ]s]`）及角色/耗时/Token 指标，实现无需退回父会话的多子代理瞬时巡航；
    - `one-shot` 子代理在底部展示只读提示栏，并禁用标题重命名、切换模型与分叉（Fork）；子代理执行完毕退出活跃态时原地转为 `idle` 保留完整上下文，不删除记录或踢出当前视图。

### 5.6 可调宽与全宽化的右侧审阅面板（`变更` / `文件` / 条件 `文档`）

- 右侧审阅面板采用中文统一标签 **`变更`**（Diff）、**`文件`**（Files）与条件第 3 标签 **`文档`**（产物）；面板默认收起，按需通过顶栏开关、变更摘要卡、`ThreadHeader` `[文档 N]` 胶囊、助手轮次产物条、Workspace / Worktree 行悬停与右键菜单（「浏览文件」「查看 Git Diff」）、侧栏 `o`、前导键 `g f` / `g r` 或 `/artifact` 打开，统一承接代码审查、只读文件浏览与会话产物文档阅读；
- **统一工作台外框、单线发丝切分与 `FilesView` 固定贴边轻工具条**：
    - 在桌面工作区内，外层 `10px` 圆角（`var(--metis-radius-md)`）与 `1px solid var(--metis-border-subtle)` 外描边唯一由共享工作台容器 **`.workbench-stage`** 持有，主画布（`.main-pane`）、右侧停靠栏（`<WorkbenchRightDock>`）与底部停靠区（`<TerminalDock>` / `<SidecarAskPane>`）共处同一圆角工作台表面，相邻面板间严格仅以 **`1px` 单线分割 + `6px` 跨线居中透明拖拽热区**切分（悬停/拖拽/键盘聚焦时显露 `2px` `--metis-accent` 指示条，静息态零深色沟槽、零双线、零圆角缺口）；`< 840px` 矮视口共享底栏标签态由 `.workbench-bottom-dock-slot.is-tabbed` 持有唯一顶部分割线，内部子面板自动取消重复 `border-top`；
    - 面板内 `FilesView`、`DiffView` 与 `ArtifactsPane` 顶栏/预览头统一采用 `var(--metis-bg-canvas)` 表面，单栏文件树与变更列表承接 `var(--metis-bg-canvas)`、分栏展开预览时微退阶为 `color-mix(in oklch, var(--metis-bg-chrome) 38%, var(--metis-bg-canvas))`，内部分栏拖拽条同步收敛为 `6px` 跨线透明热区；
    - `FilesView` 将顶部固定贴边 **`30px` `.files-tree-header`**（底部分割线 `100%` 闭合至左分界线、与右侧 `.files-viewer-head` 同高贯通，滚动不消失）与独立滚动体 **`.files-tree-scroll[role="tree"]`** 拆离，常规工作区态展示真实目录名（悬停显示完整路径），「打开路径」采用去框悬停微底色轻按钮，树节点与变更列表行聚焦环统一由键盘导航内嵌圆角 `box-shadow` 承接，不产生外扩撞线裁切；
- **非对称用户掌控抽屉（Asymmetric User-Controlled Drawer）与 `< 640px` 浮层回退**：
    - `变更`（变更文件列表）、`文件`（目录文件树）与 `文档`（共享 **文档列表 / 大纲 TOC** 双页签抽屉）的侧边导航均严格由用户显式开关并持久化状态与宽度（面板内按 `[` 快速切换），**绝不随右侧面板拉宽自动弹出** 抢占正文阅读空间；
    - 在 `文档` 视图下，抽屉默认收起以优先完整呈现正文；打开后，当面板宽度 `≥ 640px`（或处于全宽模式）时以可拖拽调宽的停靠分栏呈现，**`< 640px` 窄面板下自动降级为浮层抽屉（Overlay + 轻遮罩，`Esc` 可直接关闭）**；文档抽屉支持在「文档列表（含筛选）」与「大纲 TOC（随阅读滚动高亮当前章节）」间自由切换；
- **结构折叠、统一 Lezer 高亮、居中阅读与局部片段引用**：
    - `变更` 支持按单个 Hunk 折叠/展开及一键全部折叠/展开（搜索定位命中折叠 Hunk 时自动展开），`文件` 支持目录树层级折叠/展开与状态记忆，`文档` 支持 Markdown 按标题层级分段折叠及一键全部折叠/展开；
    - `文件` 代码预览与 `变更` Diff Hunk（按新/旧双流保持多行注释与字符串连续性）统一通过 `CodeSurfacePort` 消费 CodeMirror 6 + Lezer 高亮；`文档` 与 `文件` 的 Markdown 预览正文统一采用居中舒适行宽、§5.5 中西文排印规则与 `pele` Mermaid SVG 渲染；
    - **`变更`、`文件` 与 `文档` 均支持局部片段划词引用**：选中任意代码、Diff 行或文档段落后，可通过浮动操作条或 `Mod+.` 将局部片段以行内原子引用/Diff 片段节点精确引用回输入区（`文档` 与 `文件` 同时保留整篇引用入口）；
- **`(hostId, cwd)` 会话解耦、统一缓存与跨画布作用域边界**：
    - `InspectorPane`、`FilesView`、`DiffView`（工作树模式）及桥接动作（`electron-actions`）与活跃会话解耦，直接以显式 `(hostId, cwd)` 一等寻址（当调用方显式传入 `cwd` 且未传 `sessionId` 时绝不回退读取 `snapshot.activeSessionId`，保证无会话抽屉与事项主页审阅零串扰）；后端提供带严格目录边界校验的 `GET /api/metis/workspace-files`、`GET /api/metis/workspace-file` 与 `GET /api/metis/workspace-diff`（前者默认严格隔离工作区，支持 `includeExternalSymlinks=1` 与有界递归搜索，后者支持 `includeMedia=1` 安全图片预览）；
    - `FilesCacheStore` 与工作树模式 `DiffCacheStore`（含选中路径重置依赖）统一按 `(effectiveNodeId, normalizedCwd)` 建键，确保在同一 Worktree 下切换主会话、子代理或从 L2 `WorkItemHomeView` 切入 L3 会话时直接复用缓存、零闪烁不丢选中态（仅按轮次对比的 `turn` 模式继续绑定具体 `sessionId`）；
    - 主壳层放宽 `InspectorPane` 可见性门控为 `diffOpen && Boolean(activeInspectorCwd)`，支持在 L1 节点速览、L2 `WorkItemHomeView`（按 `effectiveWorkCwd`）、空 Workspace 落地画布与 L3 `session` 画布直接展开审阅；无会话语境自动仅暴露 `["diff", "files"]`（隐藏仅属会话产物的 `文档` 标签），行内评论在无会话时提供「复制评审意见 / 带着意见新建对话」；底层 `TerminalDock` 在具备可解析宿主终端锚点（`resolveHostTerminalSessionId`）时允许跨画布展开，无锚点时诚实提示需先创建或进入会话；
- **外部文件内联预览与任意宿主目录浏览**：后端独立提供受 `owner` 鉴权与 `Cache-Control: no-store` 保护的只读端点 `GET /api/metis/host-file` 与 `GET /api/metis/host-files`（所有文件读取均在 `open` 前执行 `stat` 普通文件校验以阻断 FIFO/设备阻塞，文本沿用 1 MiB 截断上限与 8 KiB NUL 二进制嗅探；携带 `includeMedia=1` 时支持白名单位图与经纵深清洗的 SVG 有界 Base64 预览，客户端仅经 `<img src="data:...">` 渲染且零 `dangerouslySetInnerHTML`，并复用于 Markdown 本地相对路径图片解析）；会话内文件路径链接、工具轨迹、产物文档（`ArtifactsPane`）、外链附件回跳、`FilesView` 顶栏「打开路径」（本机附原生「选择文件…」）以及 `Mod+K`「打开外部文件 / 路径…」在本地与远程节点均统一内联预览并支持 `:行号` / `#L` 定位高亮与局部/整篇引用回对话；预览外部文件时保持当前工作区文件树不被覆盖，在预览顶部展示紧凑横幅（`外部文件` / `附加目录` 微标、完整规范路径、复制路径、「查看所在目录」支持 `..` 漫游与一键「返回工作区」，以及仅本机节点显示的「用系统应用打开」）；当会话绑定 `additionalDirectories` 时在文件树顶栏提供紧凑根切换芯片；连接旧版远程节点遇 HTTP 404 时对绝对路径平滑回退至 `/api/metis/workspace-file` / `/api/metis/workspace-files`；
- **条件第 3 标签 `文档`（`ArtifactsPane`，0 产物零噪音）**：仅当当前会话存在 ≥1 份产物文档（或显式激活时）在 `InspectorPane` 出现第 3 标签 `文档`（附计数微标与未读圆点），切回 0 产物会话或产物清零时自动复位至 `变更` 不留死标签；只读支持 Markdown（含可点击文件路径及 `metis://` 托管产物链接内联跳转与 `pele` Mermaid SVG）、纯文本与经白名单 MIME（PNG / JPEG / WebP / GIF / SVG）及严格 Base64 校验封装的 `<img src="data:...">` 安全图片预览（严禁 `dangerouslySetInnerHTML`）；支持修订热更新保持滚动位置与短暂「已更新」轻脉冲、主机离线时优先回显本地有界缓存并禁用刷新、整篇/划词引用至输入区、复制，以及面向 Markdown/文本托管产物的 `<AnchoredPopover>` 显式 **`沉淀至仓库`**（默认 `docs/`、拦截 `.metis/**` 并处理 `409` 覆盖确认；全链路仅呈现会话内逻辑相对槽位，绝不暴露宿主绝对路径或 `driverSessionId`）；
- 支持拖动调宽与一键进入**全宽代码审查模式**，支持在 Diff 行内累计多条批注并一次性批量发回给 Agent；面板内支持全键盘驱动（`InspectorPane` `{`/`}` 或 `Alt+[`/`Alt+]` 与 `tablist` 方向键在可见标签间切换、`[` 开关当前视图导航抽屉、`FilesView` `j/k/h/l/Enter` 文件树导航、`DiffView` `]f`/`[f` 切换变更文件、`ArtifactsPane` `j/k` 切换文档与 `Esc` 关闭浮层抽屉或返回主画布）。

### 5.7 宏观/微观 Work OS 工作台（L0–L3）、三表面共享组件、随手唤起与便签问答

遵循 [ADR 0015](../decisions/0015-metis-chief-v2-work-os-control-plane.md)、[ADR 0016](../decisions/0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)、[ADR 0017](../decisions/0017-work-os-v2-1-role-archetypes-progressive-deliverables-and-refinery.md) 与 [ADR 0019](../decisions/0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md)，`CanvasMode` 严格收敛为 `"work_ledger" | "work_item" | "session"` 三态（绝不新建嵌套项目总控室），代码工作区能力（`变更` / `文件` / `终端`）作为有效目录（`cwd`）的原生能力常开，严格遵循**组件复用优先**原则，围绕「宏观/微观工作台 + 三表面统一原子组件 + 对话内心流阶段条与单一容器右停靠栏 `<WorkbenchRightDock>` + 非模态随手唤起 + 视口安全便签问答」组织跨项目工作流：

- **宏观左栏（`WorkLedgerView`，接入 `/api/metis/work/stream` 实时流）**：
    - **L0 宏观视图（统一 `<Compass />` 图标、`列表 | 看板 | 图谱 | 透镜` + 诚实四态 `Autopilot` 总闸）**：`WorkLedgerView` 订阅 `GET /api/metis/work/stream` 实时接收账本、运行与决策队列增量，顶栏呈现诚实四态 `Autopilot` 胶囊——`自动调度已暂停`（灰点）/ `自动推进中 (N)`（脉冲绿点）/ `自动调度待命 (M 待发 / K 项开启)`（静态绿点）/ **`默认人工把关`（中性空心圆点，无自动事项时绝不误亮绿点）**——以及四视图切换：默认着陆高密紧凑可扫视的 **`列表`**（默认聚焦活跃事项，`已完成 / 已替换 / 已放弃` 收折于底部单行 `已完成与归档事项 (N)` 并按 40 条分页增量展开，每行附 6 步微进度条、`liveExecution` 实时状态与条件 `[⑂ branch]` Worktree 隔离微标），可切换为 7 列冷热分层 **`看板`**（`立项(冷) | 评审 | 就绪 | 执行 | 阻塞 | 验收 | 终态(冷)`，终态列默认折叠为窄竖轨，卡片严格遵循 2 行高密度信息架构与独立列内滚动）、零第三方图谱依赖的原生交互式 SVG 分层 DAG **`图谱`**（`<WorkInteractiveDag />` + 确定性分层布局、项目聚簇框、悬停因果上下游高亮、`0.35x–2.0x` 平移缩放与 `<MermaidDiagram>` 源码/导出切换），以及三套用户态 **`透镜`**（`WorkLensPanel` 支持将命中集合联动高亮至图谱节点）；独立待处理收件箱与总览队列继续由 `PendingEnvelopeCard`（同构三态 `AskUser` 交互）承接。
- **三表面统一共享组件体系（`WorkSharedSections.tsx`）、统一阶段交接与统一术语**：
    - 「主对话内（L3）」「全局总览右侧抽屉（L1）」「事项聚焦主页（L2）」三处界面共用一套纯净原子组件、单一阶段主动作裁决器（`resolveWorkStagePrimaryAction`）与统一中文术语（**`方案说明`** / **`阶段产物`** / **`子事项`** / **`验收标准`**），彻底消除盒中套盒与跨视图割裂：
        - **`WorkStageBar`（`variant: "thread" | "drawer" | "page"`）与内嵌 `WorkContextCapsule`**：紧凑 6 步主线阶段轨（`立项 › 评审 › 就绪 › 执行 › 验收 › 完成`，窄窗下自动收敛字距/间距确保零折行零溢出，旁路/终态以紧凑徽标标注 `⊗ 受阻` / `已替换` / `已放弃`）+ 阶段状态摘要芯片（含 `盲审规格中…`、`规格修补中 (k/2)`、`待你批准定稿`、`自动返工 (k/3)`、`独立审查验收中…`、`独立审查已自动通过` 等诚实微态）+ 当前阶段显式交接动作（`shaping` 为 **`提交方案评审`** 附紧急跳过下拉；`plan_review` 待定稿时提供 **`批准定稿 · 进入就绪 →`**、**`退回重议`** 及 Git 仓默认勾选的 **`[新建隔离分支]`** 开关；`ready`/仅剩只读会话的 `active` 呈现 **`立即优先执行 →`** / **`补建编排执行 →`** 附默认勾选 `[隔离分支]`；`review` 承接 **`确认通过`** 与双分流 **`退回 ▾`** 及 `auditing` 态 `人工提前拍板 ▾`）。在 `variant="thread"` 中零新增横幅、原位内嵌 **`WorkContextCapsule`**（`✦ 待首轮注入` / `✦ 上下文 vN` / `↻ 阶段已变 · 下轮同步` / `↻ 待下轮同步 vN`）与 `360px` 锚定 **`WorkContextPopover`**（展示执行上下文注入状态、阶段、字节预算、段落芯片与按需缓存的「查看实际注入原文」+ 复制）；草稿态保留阶段轨与 `WorkContextCapsule` 并隐藏状态流转按钮；
        - **扁平去嵌套 `WorkInlineDecisionStrip` 与 `WorkIntegrationStatusBanner`**：取代抽屉与详情页内的嵌套 `PendingEnvelopeCard` 卡片盒，以单层扁平横幅承载方案评审三子态（盲审中 / 规格修补中 / 待批准定稿，附默认勾选 `[新建隔离分支]`）、就绪缓冲池排队提示、待确认、`auditing` 自动审查中、`stage_ready` 引导、受阻（含 1 键 `override_block`）、立项讨论中、拆解提案物化（`materialize_split`）、冲突裁决与终态复用提示，绝不重复项目名、标题或面包屑；同时在 `WorkItemHomeView` 与 `WorkStageDrawer` 同步挂载 `WorkIntegrationStatusBanner`，诚实呈现隔离分支主干合流态（`integrating` 合流中 / `awaiting_landing` `mode: 'worktree_overlap'` 主仓脏重叠待安全落主干 / `merge_conflict` 严格区分 `contract_drift_failed` 黄色契约增量校验未通过横幅展示 `漂移契约` 与 `校验输出`、`merge_conflict` 红色代码合并冲突横幅展示 `冲突文件` 以及 `fast_forward_failed` 快进受阻横幅 + 一键 `重试合入主分支`，并在 `WorkStageBar`、列表与看板同步区分 `契约校验未通过` / `契约待重验` 与 `合入冲突`）、原地工作区待确认提交态（`awaiting_landing` `mode: 'in_place_commit'`：自动预选全部纯净归属文件 `preselectedPaths`，将争议文件 `disputedFiles` 置顶取消默认勾选并标注精确原因芯片与单文件「查看变更」入口，配 Commit Message 输入框及 **`确认提交已选 (M) 并完成`** / **`仅标记完成（不提交）`** 双主次按钮，同时在列表行、看板卡片与 `WorkStageBar` 展示 `审查已过 · 待提交` / `审查已过 · 待确认提交` 状态微标）以及常规原地工作区显式提交勾选条；
        - **只读机器自证 `WorkAcceptanceSection` 与独立 `WorkSubitemsSection`**：验收标准告别强迫人类逐条勾选复选框，改为只读验收契约与机器自证板——待人类关注项（`attention`）置顶展示，机器/审查已核验项（`verified`）默认折为 1 行可展开摘要并附证据产物直达链接，悬停单条可一键 `指出问题 →` 携带该条 `criterion` 唤起双向退回弹窗；真实拆分的子 `Work` 独立呈现于 `WorkSubitemsSection`（由子卡自身状态机汇总，全部完成时自动折成 1 行汇总，存在进行中或受阻子卡时默认展开）；
        - **原地分阶段手风琴 `WorkStageArtifactsSection` 与全阶段五类结构化交付卡（`WorkArtifactBriefCards`）**：严格依据写入时盖戳的 `artifact.stage` 原地分组（含 `plan_review` 与 `review` 独立分组，未标注回落 `未标注阶段`，零阶段猜测）——当前主线阶段默认展开（列表单条紧凑不预展大图，点选后再按需拉取 L3 内容与经 `buildSafeImageDataUrl` 净化的安全图片预览），当产物携带五类四层双轨 `l2Detail` 信封（`spec_brief_v1/v2` / `delivery_brief_v1/v2` / `review_brief_v1/v2` / `research_brief_v1` / `decision_brief_v1`）时，优先呈现置顶语义左轨 `AlgedonicAlertStrip` 痛觉条、清晰中文结构化卡片（含可展开「调度契约（不变量 & 执行切片）」、改动/审检分布条、`未观测实证` 警示徽标、折叠单行 `commitDraft` 及安全 Mermaid 渲染与可点击 `metis://` 跳转），审查制品（`kind === "review"` 且具真实 `reviewerSessionId`）在卡片头部提供 **`查看审查过程 →`** 按钮一键直达完整独立审查会话；将原始 Diff 与完整执行规格收纳于底层按需展开区，并为已同源投影至 `WorkSpecSection` 的方案去重标注「已投影至方案说明」，在 `.wk-art-provenance` 为文本类产物提供 `<AnchoredPopover>` **`沉淀至仓库`** 显式导出，更早阶段各自收成 1 行原地折叠条，避免挤压下方决策信息；
        - **阶段自适应优先级排序（`getStageSectionOrder`）与同源 Weave 方案投影**：抽屉与主页左主栏共用同一优先级——`验收 (review)` 按 `验收标准 → 阶段产物 → 子事项 → 方案说明` 排列，`立项 / 方案评审 (shaping / plan_review)` 优先 `方案说明 → 阶段产物 → 验收标准 → 子事项`，`就绪 / 执行 / 受阻 (ready / active / blocked)` 优先 `子事项 → 阶段产物 → 验收标准 → 方案说明`，`完成 / 终态 (done / superseded / composted)` 优先 `阶段产物 → 验收标准 → 子事项 → 方案说明`；`WorkSpecSection` 在未锁定态直接同源投影最新 `spec_brief_v2` 摘要并附「编辑说明」「展开全文」「沉淀至仓库」（人类锁定后保留锁定正文并在下方可展开「展开架构摘要」），显式展示含 `metis://` 托管产物标识的 `预期产出` 清单与状态，在非立项/评审态默认 2 行折叠并支持原地编辑「保存并锁定」。
- **L1 抽屉、L2 主页与 L3 对话内心流停靠栏**：
    - **L1 统一微观右侧抽屉（`WorkStageDrawer`）**：在总览列表、看板或图谱中选中任意事项展开（图谱视图零跳变以浮层形态展开且不重置视口坐标），头部精简至最多 3 枚高价值芯片（状态、非默认自治、活跃 `[⑂ branch]` Worktree 胶囊），复用 `WorkStageBar(variant="drawer")`、扁平 `WorkInlineDecisionStrip`、`WorkIntegrationStatusBanner` 与按阶段排序的共享区块；存在 Git Worktree 租约或隔离会话时直接呈现分支、干净/脏树状态与一键动作（`进入执行对话` / `查看文件与 Diff` / 终态 `回收隔离 Worktree`）；底部由 `resolveWorkStagePrimaryAction` 驱动阶段交接，`···` 菜单提供单项三档自治切换，按 `Esc` 或点击画布空白即时收起；
    - **L2 事项聚焦主页（`WorkItemHomeView`）**：双击或点击 `展开详情` 进入响应式双栏页（`<= 1020px` 自动收敛为单栏）——顶部以 `WorkStageBar(variant="page")`、紧凑三档体量/仪式感切换器（`微改 / 标准 / 史诗` 对应 `sizingTier`）与统一阶段交接主按钮承接推进（未绑目录时原地展开紧凑工作区选择条，绝不抛裸 `400`；手工状态干预收敛于 `···` 菜单），左主栏复用扁平 `WorkInlineDecisionStrip`、`WorkIntegrationStatusBanner` 与同一套阶段自适应共享区块，右信息栏为每条顶层对话呈现角色微标签并将新建对话升级为显式角色拆分按钮 **`+ 新建对话 · <推荐角色> ▾`**（动态列出节点全部可用内置与用户自定义角色及 `读写`/`只读` 微标，不改变事项阶段），同栏承载子代理树、一等公民 Worktree 执行环境卡（分支、干净/脏树与一键回收）、逻辑目录挂载与活跃/已释放 `execution_leases` 状态、带 `source` 溯源标注的 1 跳交互式邻域子图、审计轨迹及无需会话即可打开的 `(hostId, effectiveWorkCwd)` `InspectorPane` 审阅入口；
    - **L3 对话内 `35px` 阶段条、`SessionSubagentStrip` 与单一统一右停靠栏（`<WorkbenchRightDock>`）**：草稿态与已物化绑定会话的层级定位统一由全局 `TopBar` 5 级面包屑承接，配合有界（上限 `32` 帧）的 `workbenchNavStack` 精确还原 L0 视口；`ThreadHeader` 正下方常驻 **`35px` 单行 `WorkStageBar(variant="thread")`**（内嵌 `WorkContextCapsule` / `WorkContextPopover`）与条件 **`<SessionSubagentStrip />`**；当 `stage_ready` 就绪时在 `FloatingComposer` 上方锚定单行扁平交接引导条（`thread-stage-ready-banner`，附可选 `[隔离分支]` 与 `移交编排执行 →`）；右侧采用**单一物理容器 `<WorkbenchRightDock>`**（统一左侧 `1px` 分界线 + `6px` 跨线拖拽调宽，默认 `420px`、范围 `340–720px` 并持久化；统一 **`40px` 顶栏与 `--metis-bg-canvas` 表面**，与主画布常规单行顶栏共享 `40px` 水平分割基准线，左区以 `<SegmentedControl size="sm">` 在 `事项` 与 `文件与改动` 间切换或无事项时直接呈 `变更 | 文件 | 文档`，右区固定恒定坐标的 `[⤢ 全宽切换]` 与 `[× 关闭]` 按钮；绑定事项会话下的内嵌二级条 `.inspector-embedded-subbar` 对齐左侧 **`35px`** `WorkStageBar` 高度并在远端/跨目录语境下轻量补齐右侧上下文标，嵌入式 `InspectorPane` 去除重复外框实现零跳变切换；`<= 1080px` 自动转为浮层抽屉覆盖展开并在 `.workbench-stage` 圆角边界内自然裁切，`Esc` 可关）；
- **非模态随手唤起（`QuickSummonBar`，`Mod+J`）与硬化 `UndoToast`**：
    - 顶部居中悬浮（`position: fixed; top: 52px; width: min(640px, calc(100vw - 32px)); z-index: 60`），零全屏遮罩、**绝不挤压或关闭右侧 `InspectorPane`**；严格保留标准 `Tab` / `Shift+Tab` 无障碍焦点遍历；底栏仅展示真实快捷键提示（`Enter 提交 · ⌘1/2/3 切模式 · ⌘↵ 派后台 · ⌥↵ 随便问 · Esc 收起`，Windows/Linux 显示 `Ctrl`/`Alt`）；
    - 通过 `Mod+1/2/3`（`quick-summon` 域内）、模式栏 `←/→`、行首 `! ` / `? ` 前缀或提交修饰键切换三类微意图：**`记一笔`**（`< 1 s` 乐观落盘并归还原焦点，展示 5 秒通用 `UndoToast`）、**`派后台`**（收敛为极简二段起点模式单选组 `quick-summon-start-mode`：**`先出方案`**（默认，`架构规划 planner → shaping`）与 **`只读调研`**（`探索调研员 explorer → active`），移除「直接执行」与隔离分支开关——隔离分支迁至阶段交接入口；目标节点 `offline` 时硬性禁用提交并给出恢复动作）、**`随便问`**（可开关被动视野胶囊，移交便签面板）；`L1-Decision` 开启时停顿 `350 ms` 仅非阻塞高亮建议工作区胶囊，绝不篡改用户所选模式；
    - **全模式统一复用主输入区图片附件管线**：支持粘贴、拖拽或输入框旁图片按钮选择图片（`PNG / JPEG / WebP / GIF`），沿用 `FloatingComposer` 的 `prepareMediaAttachmentsFromFiles` 校验与安全预览数据 URL（单条上限 `4` 张 / 单张 `3 MB` / 总量 `4 MB`），以缩略图托盘展示并支持移除与灯箱预览；`记一笔` 落盘后自动将所附图片经 `add_artifact` 以 `kind: 'media'`、`encoding: 'base64'` 存入该事项二进制安全 CAS，`派后台` 将图片作为初始提示附件随 `/work/dispatch` 转发给目标会话，`随便问` 将图片随 `/sidecar/ask` 移交便签问答；收起时图片随 `60 s` 草稿一并保留；
- **视口安全可停靠便签问答（`SidecarAskPane`，`Mod+Shift+J`）**：
    - 独立焦点区 `sidecar-ask`，底部停靠高度严格钳制在 `clamp(180px, userHeight, min(320px, 38vh))`；
    - 当窗口高度 **`< 840 px`**（含 `960×720` 窄矮视口）时，自动与 `TerminalDock` 共享底栏停靠槽并以标签页互斥切换（`终端` | `便签问答`，切换时仅隐藏 DOM 不销毁底层 PTY 实例），保证主画布恒有充足阅读高度；支持最近 `30` 条便签历史切换、生成中 `停止` 与一键 `转为事项`；
    - 输入区复用同一套图片附件管线（粘贴、拖拽或图片按钮，随输入框旁附件按钮与缩略图托盘呈现）；图片随 `POST /api/metis/work/sidecar/ask` 作为有界 `attachments` 发送，并持久化于用户消息 `meta.attachments`（历史回看与追问均安全渲染缩略图）；
- **可扩展单一中文角色词表与自然中文界面红线**：界面层动态读取节点实时角色目录（支持全部内置与用户自定义角色），内置 5 角色中文兜底词表统一由 `@metis/protocol` `METIS_BUILTIN_ROLE_LABELS` 维护（`orchestrator` → **`任务编排`**、`planner` → **`架构规划`**、`worker` → **`执行子代理`**、`explorer` → **`探索调研员`**、`reviewer` → **`对抗审查顾问`**），侧栏事项行 `+` 按钮的 `title` / `aria-label` 同步预告默认角色；统一使用清晰自然中文，严禁将内部协议/工程黑话或旧别名泄漏至用户可见文案。

### 5.8 侧栏、全局顶栏与会话执行栏分工边界

- **全局顶栏（`TopBar`）**：唯一承接跨画布 5 级层级导航（`[🧭] › [机器] › [项目] › [事项 | 独立对话] › [会话]`）、同级 `<SearchablePickerPopover>` 快速切换、会话标题行内重命名、全局搜索（`Mod+K`）、活动中心、右侧面板/终端开关与随手唤起（`Mod+J`）；
- **左侧栏会话行与工作区树节点**：聚焦集合浏览与会话生命周期管理（重命名、分叉、复制路径、停止运行、5 秒可撤销删除对话；未归属目录历史对话支持一键注册为工作区），Subagent 作为父会话下按优先级排序的 Active Peek（至多 3 条活跃）/ 有界展开（`max-height: 184px`、`24px` 紧凑行）子树呈现；携带 `pendingWorkId` 的草稿第 0 帧即归入对应 `Work` 子树；严格白名单工作区与 Worktree 节点将折叠箭头（`▸/▾`）与行主体点击解耦，独立对话超过近期 6 条自动收进 `更早对话 (M)`，全局路径巡检、单仓库嵌套卡片治理与分级批量清理收纳于设置页 `工作区` 分页；
- **会话执行栏（`ThreadHeader`）**：聚焦执行目录、Worktree 与分支控制（`WorktreePickerPopover` `Mod+Shift+W` + `BranchPickerPopover` `Mod+Shift+B`、`+N` 附加目录、`Fork [#seq]` 溯源与独立对话 `[🔗 关联事项]`）及会话级交付动作（Diff `+add -del`、`[文档 N]` 与 `···` 视图菜单：阅读密度、导出 Markdown、删除对话）；严禁重复全局面包屑、主机名或设置入口；
- 消息级 `从此处分叉` 与 `编辑并分叉` 归属会话流内各条已完成消息的悬停条。

### 5.9 插件 UI 降级基线

- 桌面端默认不加载第三方运行时插件自带的 React 前端 Bundle，以确保 Desktop、TUI 与 Mobile 拥有一致、可控的跨端体验与视觉基线；
- 工具执行统一以零卡片编辑式编排流与标准化专属语义视图呈现在会话流中，插件配置项在统一设置内基于 Schemastery Schema 自动渲染表单。
