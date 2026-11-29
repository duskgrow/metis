# 用 Agent 设计 UI/UX 的优雅方案

### —— 面向 GPUI Kit，辅助 `duskgrow/metis` 的深度调研

> 调研时间：2026-11-28
> 对象：`alchaincyf/huashu-design` 3.5.0、`nextlevelbuilder/ui-ux-pro-max-skill` 2.15、`oil-oil/oil-ui` 0.34（基准测试版 0.24.2）、`longbridge/gpui-kit` 0.11.0、`duskgrow/metis` main@827d958
> 口径：仓库与官方文档能核对的事实直接引用；属于判断的段落会标明「判断」。本文不代替 Metis 的 `docs/workbench-experience.md` 与 GPUI Kit 的 Design Guides，两者仍是各自层级的正本。

---

## 0. 结论先行

1. **三个 skill 的价值大约 80% 在流程与判断，20% 在媒介实现。** 直接套到 GPUI 上，那 20% 会变成负资产：它们产出 HTML/CSS，GPUI 没有 DOM、没有选择器与级联、没有 CSS 过渡，生成结果既不能编译，也会把 Web 习气带进桌面应用。
2. **真正可迁移的是四件事**：方向多样性（先看三个真方案再选）、真实屏幕反馈（截图 + 盲评 + 再改）、减法与反 AI slop、把规则固化成 gate 文件。这四件事与语言、框架无关。
3. **GPUI Kit 的底座比大多数 Web 项目更适合做 agent 设计闭环**：约 140 个语义色 token、20+ 内置主题、JSON 主题、75+ 组件、rem 缩放、九态规范、`TestWindowExt` / `elements()` 无障碍树查询，以及 macOS/Linux 上的离屏像素渲染。
4. **缺的不是更多提示词，而是「在目标媒介里闭环」**：能启动某个具体状态 → 截图 → agent 读图 → 改 → 再截。没有这一步，再好的 skill 也只能靠想象打分。
5. **Metis 已经拥有这个闭环的一半。** `scripts/smoke-native-editor.mjs` 用 headless Sway + `grim` + `wtype` + Fcitx5 + JSON snapshot + 像素区域断言，已经是一套可复现的原生验收装置；把它从「编辑器冒烟」泛化成「设计证据采集器」，比另造一套便宜一个数量级。
6. **Metis 的另一半缺口非常具体**：没有 story/gallery 启动器、仓库里零张截图、没有 golden；token 只有 23 个值；shell 里有 7 个硬编码尺寸；`session.rs` 1436 行；设置、命令面板、文件树、编辑器、jobs、通知等整屏缺失。
7. **优雅方案 = L0–L4 五层结构 + 一层记忆**：L0 权威与 token → L1 方向实验（真 GPUI 变体）→ L2 采集 → L3 评审（自查 + 隔离盲评）→ L4 机器门禁；L5 账本与 ADR 负责「不要每个版本长一个样」。命令面收敛为 `cargo xtask design …`，产物进 `target/`，只有定稿证据进 `docs/`。
8. **不要在 Metis 里建大 gallery。** 它的组件契约明确把视觉证据定位为行为测试的补充；正确形态是按需采集某个 projection 状态，而不是维护一个组件陈列馆。这一点上与 Oil UI / huashu 的「style specimen 库」思路相反，必须刻意不学。

---

## 1. 三个 skill 到底在做什么

### 1.1 速览

|                  | huashu-design                                          | UI UX Pro Max                                            | Oil UI                                                               |
| ---------------- | ------------------------------------------------------ | -------------------------------------------------------- | -------------------------------------------------------------------- |
| 作者/仓库        | 花叔 / `alchaincyf/huashu-design`                      | `nextlevelbuilder/ui-ux-pro-max-skill`                   | `oil-oil/oil-ui`                                                     |
| 版本与许可       | 3.5.0，MIT（2026-05-14 起）                            | 2.15（基准测试版），MIT                                  | 0.34，MIT；Pro $19.99 一次性                                         |
| 形态             | 单 `SKILL.md` + 430+ 参考/脚本/素材文件                | `SKILL.md` + 本地 CSV 知识库 + Python 检索器             | `SKILL.md` + references + Python/Node 工具                           |
| 交付媒介         | HTML（原型 / deck / 动画 / 信息图 / 小红书 / 商店图）  | HTML + Tailwind / React 等 23 个栈                       | HTML（网站 / App / 后台 / 组件）                                     |
| 一句话机制       | 六个候选里挑三个真方向 → 做真稿 → 看图打磨 → gate 文件 | BM25 检索设计知识 → 生成设计系统 + DTCG token → 规则清单 | 先定一句北极星 → 三个真不同方向 → 同屏对比 → 真浏览器截图盲评 → 减法 |
| 对 GPUI 的适配度 | 流程 ★★★★，媒介 ☆                                      | 知识库 ★★★，栈指导 ☆                                     | 流程 ★★★★★，媒介 ☆                                                   |

### 1.2 huashu-design：最完整的「设计流程工程」

它真正值得抄的不是 92 种风格样张，而是把设计过程变成**可检查的文件状态**：

- **三方向门（100% 强制执行）**：任何新视觉任务，先出三个方向的真实初稿，用户选定后才执行；指定风格或品牌也不豁免。六个候选来自三套逻辑：最佳设计师、现实参照（先 `ref_board.py` 截图亲眼看）、秒数轮盘（从风格库随机抽以打破惯性）。
- **品牌资产协议五步**：问 → 搜官方渠道 → 下载 → 从资产里 grep 色值 → 固化成 `brand-spec.md`。README 称 A/B 测试中 v2 的稳定性方差比 v1 低 5 倍，归因于这条协议与 gate 文件。
- **Gate 文件**：`brand-spec.md`、`direction-approved.md`（含用户选择的原话）、`导演稿.md`、`polish-log.md`。「文件不在 = 环节没做」。
- **打磨环**：`polish.py shot` 按原尺寸逐屏截图，模型看自己的截图改一轮再交；正式版至少两轮。
- **只量事实的体检**：`design_lint.py` 只报图裂、字号过小、对比度不足、控制台报错、三版换皮、与最近项目撞车；好不好看仍归人判断。
- **外观账本**：每次交付记录「长什么样」，下个项目主动避开——解决「单个项目都不错，放一起却像一个人做的」。
- **反 AI slop 清单**：紫渐变、emoji 图标、圆角+左彩条、每个标题上一行全大写小标签、「A · B · C」中点连接、按钮尾巴的「→」、编造数据与 logo 墙。

**它的局限**（作者自己写明）：完全空白的品牌从零设计会掉到 60–65 分；交付物是 HTML，不是可维护的产品代码。

### 1.3 UI UX Pro Max：最大的「设计知识检索库」

- 本地数据：80 种风格（51 种活跃）、194 套行业配色与推理、74 组字体搭配、141 条 UX 规则、105 个图标、20 个 GSAP 预设、25 种图表、23 个技术栈。
- `scripts/search.py` 支持三种查询：整页/系统级 `--design-system`、单点 `--domain`、实现栈 `--stack`。
- 三个真正有用的工程能力：
  1. **`--tokens dtcg`** 直接输出 W3C Design Tokens JSON（含 semantic 层），可被任何设计系统消费；
  2. **`--persist`** 生成 `design-system/<slug>/MASTER.md` + 页面级覆盖，形成「主设计系统 + 页面例外」；
  3. **设计旋钮** `--variance` / `--motion` / `--density`，把「更活泼/更克制/更密」变成可复现参数。
- 它的「桌面栈」覆盖是 JavaFX、WPF、WinUI、Avalonia、Uno、UWP，**没有 GPUI**；默认值偏 Web/移动（44×44 触控、移动优先、hover 交互）。直接用于 Metis 会与 GPUI Kit 的「桌面优先、medium 密度、按钮 20/24/32」冲突。

**判断**：它是一个优秀的「离线顾问」，不是执行器。正确用法是让它产出候选 token 与规则清单，再由人按 GPUI Kit 的规范筛选，而不是让它决定布局。

### 1.4 Oil UI：最成熟的「方向探索 + 盲评」协议

- 流程七步：认品类 → 把「高级/干净」翻译成具体决定 → 每个方向从具体参照出发 → 决定首屏给谁 → 三方向必须真正不同（任意两者在布局/字体/色彩/主图上最多共享一个特征）→ 留一个记忆点 → 真屏幕验收（桌面+移动视口、隔离评审者、减法收尾）。
- 内置对比页：候选可以是 HTML 文件、图片或本地 dev server，当前版本作基线，可切视口、按方向键浏览、点选后把 prompt 复制回 agent。
- **盲评**：派一个不带构建历史的隔离评审者看截图打分；Open Source 给视觉分与轻量 UX 走查，Pro 默认盲评 + 最多三轮 9/10 深打磨。
- 它自己做的 15 次盲测是本报告最重要的外部证据（见 2.1）。

### 1.5 生态信号：GPUI 专属的设计 skill 已经出现

这三个不是本次调研的主角，但它们证明「在目标媒介里闭环」正在成为共识：

- **`gpui-mockup`（sheprd）**：把 3–4 个变体写进一个 `mockup.rs`，编译进 app 的 dev-only 窗口并排展示，用渲染器回读截图自检，用户在窗口里点选、写批注，选中的变体直接 promote 进真实模块。它的定位一句话就说清了价值：「用 HTML mockup skill 时，你选中的不是要 ship 的东西」。
- **`paper-to-gpui`（lassejlv）**：把 Paper 设计稿转成可维护的 GPUI 代码，并要求在同一视口下用原生结果对照设计稿验收——视口是契约的一部分。
- **`course2md-design`**：项目级「设计权威」skill，明确「kit 拥有外观（色板、形状、字号、动效、图标、控件），应用只拥有构图」，并把未通过验收的原生截图当作问题证据、而不是模板。

共同点：真代码、真截图、同视口对照。没有一个是「先出 HTML 再翻译」。这与本报告的判断一致，也说明 Metis 要走的路不是发明，而是把已被验证的模式本地化。

---

## 2. 证据：skill 的收益到底在哪里

### 2.1 Oil UI 的 15 次盲测

同一个模型（kimi-1021-preview）、同一份 CommonShelf 需求、每个条件 3 次独立生成、匿名六维评分 + 独立 Playwright 功能验收：

| 条件               | 三轮均值 | 功能验收                                  |
| ------------------ | -------- | ----------------------------------------- |
| 无 skill           | 84.3     | 1/3 通过（2 次因 Toast 文案精确匹配失败） |
| Oil UI 0.24.2      | 87.0     | 3/3                                       |
| frontend-design    | 88.0     | 3/3                                       |
| UI UX Pro Max 2.15 | 86.7     | 3/3                                       |
| Impeccable 4.7     | 88.0     | 3/3                                       |

六维满分构成：层级与可读性 20、产品契合与原创 20、响应式 15、交互与状态反馈 20、无障碍 15、细节与动效 10。

**关键不是 3 分的风格差，而是功能通过率从 1/3 到 3/3。** 失分点也几乎全是「验证」问题而非「审美」问题：卡片重建时从全透明重播动画导致搜索结果看起来是空的；移动端错误对话框的取消/保存落在 844px 首屏之外；修正字段后旧错误仍然显示。

**推论（判断）**：对 Metis 这种状态复杂、异步密集的应用，设计投入的最高回报在「状态是否诚实、操作是否够得着、改完有没有回看」，而不是再收集 100 条配色规则。

### 2.2 GPUI Kit 自己的 AI 验收标准

`examples/ai_recipes/README.md` 把「AI 改 UI」的验收写成可复现实验：必须记录模型/版本、prompt、仓库 revision、任务、首次结果、修复次数、独立行为检查；明确「修复后不算首次成功」「跳过的检查不算通过」。这比任何 skill 的自我评分都严格，也说明**设计质量必须用实验说话**。

### 2.3 Metis 的现状：文档密度很高，验证密度很低

- 已有：`docs/workbench-experience.md`（体验语义正本）、`docs/workbench-component-contracts.md`（组件契约与偏离登记）、39KB 的 `docs/research/workbench-uiux.md`、ADR-0006、`.agents/skills/workbench-ui`（Local / New pattern 两级流程 + 审查清单）。
- 自述缺口：没有高保真原型、没有用户测试、没有读屏验收；当前 UI 是垂直切片原型，不是设计完成品。
- 工程缺口（来自仓库事实）：零张图片、无 golden、无 gallery；唯一能「看到」界面的方式是写 Rust 测试；`open_preview` 只存在于测试里且 `Workbench::new` 是 `pub(super)`。

**判断**：Metis 不缺设计判断，缺的是**把判断变成可见证据的低成本通道**。这正是三个 skill 帮不上、必须自己补的一段。

---

## 3. GPUI Kit 作为设计底座：能用什么，不能用什么

### 3.1 能用的

**主题与 token**

- `Theme` 是 GPUI 的 `Global`，通过 `ActiveTheme` 取用；`cx.theme().background` 直接可用（`Theme` Deref 到 `ThemeColor`）。
- `ThemeColor` 是约 140 个 `Hsla` 字段的扁平记录，覆盖 base、语义状态（danger/warning/success/info 及 hover/active/foreground）、各类表面（popover/group_box/sidebar/table/tab/title_bar/status_bar）、图表色、按钮矩阵、调色板。
- 语义 token 层：`ColorTokens`、`RadiusTokens`、`SpacingTokens`、`TypographyTokens`、`ShadowTokens`、`MotionTokens`，与组件名解耦。
- **主题是 JSON**：`{"colors": {"button.primary.background": "linear-gradient(135deg, #4F46E5, #06B6D4)"}}`，支持点号 token 名与渐变字符串；`ThemeRegistry` 可枚举、可 `watch_dir` 热加载 20+ 内置主题。
- `Theme::update` 是唯一正确写路径（会重建 Base 投影并刷新窗口）；`global_mut` 会留下过期投影。

**组件**：75+，分表单、展示/反馈、浮层、导航/布局、数据、聊天、图表七类。Metis 目前只用了 `Tree`、`Button`、`DropdownMenu`、`Textarea`、`ButtonGroup`、`Diff`、`MessageScroller`、`TextView`、`Collapsible` 等少数几个；`Command`、`Dialog`、`Settings`、`Tabs`、`Resizable`、`Dock`、`Popover` 都还没用。

**样式**：Taffy 布局，flex + **grid** + absolute 都支持；`p_4`、`gap_2`、`text_sm`、`rounded_lg`、`shadow_md` 等 rem 化助手；`truncate`、`line_clamp`、`overflow_y_scrollbar`；`Sizable`（xsmall→large）让字号、图标、内边距、命中区一起变。

**测试**：`#[gpui_kit::test]`、`TestAppContext`、`TestWindowExt`（click/hover/press/input/scroll/drag/within/find）、`TestQueryExt`（`elements()`、`find_by_label`、`find_all_by_role`）、`TestSupportExt`、`ElementSnapshot`（role/label/value/bounds/visible）、`simulate_window_resize`、`simulate_window_scale_factor_change`。

**离屏像素**：`HeadlessAppContext::capture_screenshot(handle) -> RgbaImage`，内部就是 `Window::render_to_image()`；GPUI Kit 的 `crates/kit/tests/rendering.rs` 用它做「复选框勾没画出来」「输入框文字透明」这类像素级回归，并验证相同控件渲染确定性一致。

**一个必须注意的版本差**：Metis 目前 pin 的是 `gpui-kit = "0.10.0"`，而上面引用的 Design Guides / 测试 API 来自 `main`（0.11.0）。两者在同一套语义 token 与测试入口上基本一致，但升级 0.10 → 0.11 要单独评估；写进 skill 的 API 例子必须以 Metis 实际 pinned 的版本为准，不能照抄 `main`。

### 3.2 不能用的（决定方案形状）

| 能力                         | 现状                                                                                                  | 影响                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Windows 离屏渲染             | gpui-kit 0.11 固定的 GPUI 快照没有 Windows headless renderer，官方 rendering 测试在 Windows 直接 skip | Windows 本机拿不到确定性截图；需 WSL2 / Linux CI / WASM 兜底 |
| macOS / Linux 离屏           | Metal / WGPU（lavapipe 可软件渲染），CI 可跑                                                          | 金标像素测试的现实落点                                       |
| WASM 预览                    | `story-web` 把组件渲染到单 canvas，可被 Playwright 截图；官方定位 showcase only                       | 可做「浏览器里的近似评审」，但不是产品保真                   |
| `z-index`                    | 无；靠绘制顺序与浮层宿主                                                                              | 不能用 Web 的层叠思维                                        |
| CSS 选择器 / 级联 / 媒体查询 | 无；响应式是 Rust `if viewport_size()` + `.when()`                                                    | 设计稿里的断点必须翻译成代码分支                             |
| CSS transition / keyframes   | 无；用 `Animation`、`with_animation`、Base 的 `transition` / `spring` / `Keyframes` / `Presence`      | 动效规范要写成 Rust 参数，不是 CSS                           |
| backdrop-filter / blur       | 未发现对应 API；modal 用半透明 `overlay` token                                                        | 玻璃拟态只能靠半透明近似                                     |
| transform 栈                 | 无 CSS 形式；只能动画采样值或在 canvas 上画                                                           | 复杂位移/旋转需底层绘制                                      |

### 3.3 CSS → GPUI 映射（给写 skill 的人）

| Web                  | GPUI Kit                                                     | 备注                                           |
| -------------------- | ------------------------------------------------------------ | ---------------------------------------------- |
| `--color-background` | `cx.theme().background`                                      | 约 140 个语义字段                              |
| DTCG `color.primary` | `ThemeColor::primary` / `SemanticThemeTokens.colors.primary` | 可由 JSON 主题承接                             |
| `p-4` / `gap-2`      | `p_4()` / `gap_2()`                                          | `_1`=0.25rem，随 `Root` 的 base font_size 缩放 |
| `text-sm`            | `text_sm()`                                                  | 字阶 12/14/16/18/20                            |
| `rounded-md`         | `rounded_md()`                                               | 半径分层 sm/md/lg/xl                           |
| `:hover`             | 组件状态参数或 hover 回调                                    | 没有伪类；hover 不是唯一线索（桌面规范）       |
| `@media`             | `if window.viewport_size().width < px(600.)`                 | 显式 Rust 分支                                 |
| `display:grid`       | `.grid()` + `grid_cols` / `col_span`                         | Taffy 支持                                     |
| `box-shadow`         | `shadow_xs…2xl` / `ShadowTokens`                             | 阴影表达层级，不是重要性                       |

---

## 4. 五个关键判断

**4.1 媒介不迁移，判断迁移。**
三方向、盲评、减法、反 slop、gate 文件、外观账本——这些是「设计如何被决定」的机制；HTML/CSS/Playwright 只是它们当前的宿主。把机制搬过来，把宿主换成 GPUI，是唯一正确的移植方式。

**4.2 闭环 > 提示词。**
15 次盲测里，skill 之间风格分只差 3 分，功能通过率却差一倍；失分点全是「没看真实结果」。所以投资顺序应是：能截到图 > 能读图改 > 能有第二个评审者 > 能有更多风格词。

**4.3 约束下沉为代码。**
Metis 已经有「Rust token 是正本」的正确架构，但 23 个值撑不起一次改版；GPUI Kit 的 Design Guides 也明确说「能写成检查的规则不要留在散文里」。规则应该分布在：token 类型、编译期 lint、交互测试、像素 golden、PR 模板——散文只保留 taste 与产品语义。

**4.4 方向必须是「要 ship 的那个东西」。**
`gpui-mockup` 这个社区 skill 说得最准确：变体直接写成 GPUI 代码，用户选中的那个就是最终代码；用 HTML 画完再翻译，等于做两遍，而且第二遍一定走样。

**4.5 权威金字塔：用户 > Metis 文档 > GPUI Kit 规范 > skill 品味。**
任何冲突按此降级。skill 的职责是**生产选项与证据**，不是改写产品语义，更不是批准。

---

## 5. 优雅方案：Metis Design Loop

### 5.1 全景

> 图：Metis Design Loop 全景（原图未随交接包提供；结构见本节文字）。

一句话概括：**把「设计」从一次性的生成，改成一条能反复跑、每次都留下证据的流水线。** 上游是只读的权威与 token；中段是三个真变体和一条采集命令；下游是评审、门禁与记忆。任何一环缺失，agent 就会退回到「凭想象打分」。

### 5.2 L0：权威与 Token —— 先把「可被 agent 读取的正本」做出来

Metis 现在的问题不是没有正本，而是正本**不可被 agent 直接消费**：`theme.rs` 里的 23 个值只在 Rust 里，token 没有导出的机器可读形式，shell 里还有 7 个硬编码尺寸。

建议做三件小事：

1. **`cargo xtask design tokens --format dtcg`**：把 `ResolvedTokens` 导出为 `target/design/tokens.json`（W3C DTCG 形状），同时打印对比度矩阵。它不改变正本，只是让正本可读、可 diff、可被外部工具消费。
2. **把 token 从 23 个扩到「够用」**：spacing 2/4/8/12/16/24/32、type 12/14/16/18/20、radius sm/md/lg/xl、motion 120/180/240ms + 缓动、elevation 三级、focus ring、density（comfortable/standard/compact）。**只加被两个以上 surface 使用的 token**，避免为一次性需求发明抽象。
3. **把 7 个 shell 常量收进 token**：`SIDEBAR_WIDTH 268`、`SESSION_HEADER_HEIGHT 86`、`SESSION_CONTENT_WIDTH 800`、`COMPOSER_*` 等。同时把 `motion_duration` 真正消费掉（现在定义了但没用）。

这一步的验收很简单：`tokens.json` 能在一次对话里被 agent 读完；新增 token 后 light/dark 两套值都有人眼确认过对比度。

### 5.3 L1：方向实验 —— 三个真变体，而不是三张效果图

形态：`crates/metis/examples/ui_variants.rs`（dev-only，不进产品），复用测试里已有的 `open_preview(cx, WorkbenchProjection)` 与 fixtures（`preview` / `pending_preview` / `queued_preview` / `host_filter_projection`）。

```
cargo run -p metis --example ui_variants -- \
  --surface approval \
  --variants a,b,c \
  --size 1440x900 --theme dark --density standard \
  --out target/design/variants/approval
```

每个变体是一个 `fn(&Tokens, &mut Window, &mut App) -> AnyElement`，约束：

- 只使用 `tokens.metis.*` / `tokens.projected.*`，不出现 `rgb/hsla/0x`；
- 内容用真实中文（长会话名、长路径、多主机、错误与恢复），不用 Lorem；
- 必须覆盖该 surface 的关键状态（待审批 / 已决定 / stale / offline / 长文本 / 窄窗），而不是只画理想态；
- 不新增 `pub` API，不引入第二个组件库，变体文件不 merge 进产品。

窗口内提供：`1..9` 单看、`0` 全看、主题切换、宽度预设（Narrow / Design / Wide）、`d` 导出当前变体 id 到 stdout。

**为什么不用 HTML mockup**：选中的 HTML 无法成为产品代码；更糟的是，HTML 里成立的间距、层级、hover 语义在 GPUI 里要重新解释一遍，评审结论会失效。`gpui-mockup` 的实践已经证明，直接把变体写成目标语言的代码，用户选中的就是最终实现。

### 5.4 L2：采集 —— 把「看到界面」变成一条命令

这是整个方案的核心投资。建议直接泛化 Metis 已有的原生验收装置，而不是新造：

- **复用** `scripts/smoke-native-editor.mjs` 的模式：隔离 Wayland（headless Sway）+ 固定字体 + lavapipe + `grim` 截图 + 虚拟键盘 + Rust harness 通过 stdout 输出 `ready` / `snapshot` JSON。
- **新增** `cargo xtask design capture`，参数：`--state`、`--surface`、`--size`、`--scale`、`--theme`、`--density`、`--out`。
- **输出四件套**：
  - `shot.png`：设备像素、固定 DPI、动画归零；
  - `elements.json`：`window.find` / `elements()` 导出的 role、label、value、bounds、visible；
  - `bounds.txt`：关键节点的左/右/基线坐标，用来查「对齐脊柱」与「等距是否真的相等」；
  - `meta.json`：commit、theme、density、scale、字体、耗时、平台、renderer。
- **平台策略**：
  - Linux / macOS：`HeadlessAppContext::capture_screenshot`，确定性最好；
  - Windows：gpui-kit 0.11 的 GPUI 快照没有 headless renderer，明确返回「不支持」并指向 WSL2 或 CI artifact，不要用真实的 `PrintWindow` 假装成功；
  - 需要给非开发者看时，再用 WASM gallery + Playwright 做「近似预览」，并在图上标明不是产品保真。

**agent 的读图协议**（写进 skill，防止「看一眼就夸」）：

1. 先读 `elements.json` 与 `bounds.txt`，回答：主任务是什么、当前焦点在哪、下一个动作是什么、哪些状态缺失；
2. 再看 `shot.png`，只找三类问题：层级/可读性、状态诚实性、对齐与间距；
3. 写下**最差的三处**再动手（沿用 huashu 的 polish-log 格式）；
4. 改完必须再采集一次，把 before/after 并排；没有 after 的修改视为未完成。

这一条比任何风格规则都更能提升质量，因为它强制模型面对自己的输出。

### 5.5 L3：评审 —— 作者自查 + 隔离盲评

- **自查**：用 GPUI Kit Design Guides 的 8 条 review checklist + Metis `workbench-ui` 的比例化清单（任务是否清楚、动作是否守信、层级是否克制、结构是否精确、是否遵循组件系统、各状态是否可用、是否在真实窗口试过）。
- **盲评**：派生一个 subagent，只给 `shot.png` + 一句任务 brief + 六维评分表（层级/可读性 20、产品契合 20、适应性 15、状态反馈 20、无障碍 15、细节与动效 10），**不给代码、不给历史、不给作者的解释**。它的输出是建议，不是批准——与 Metis 现有规则一致。
- **评分只用于比较，不用于放行**。放行条件是：交互测试通过 + lint 通过 + 关键状态截图存在 + 人确认。
- **轮数上限 3 轮**，与 Oil UI Pro 的深打磨一致；第 3 轮仍不达标就回到方向层，而不是继续抠像素。

### 5.6 L4：门禁 —— 能自动化的绝不留给人

**`cargo xtask design lint`** 建议规则（按优先级）：

| 规则           | 检查                                                        | 处置                                    |
| -------------- | ----------------------------------------------------------- | --------------------------------------- |
| 原始颜色泄漏   | `workbench/**` 除 `theme.rs` 外出现 `rgb(` / `hsla(` / `0x` | 阻断                                    |
| 像素字面量     | 布局出现 `px(`，白名单外                                    | 警告→阻断                               |
| token 绕过     | 组件直接读 `cx.theme()` 而不用 `tokens.metis.*`             | 警告（现有 `disclosure.rs` 是已知例外） |
| 图标按钮无名称 | `Button::new(..).icon(..)` 缺 `aria_label` / `.tooltip`     | 阻断                                    |
| 交互热点无身份 | 新交互元素缺 `.id()` / `.test_support()`                    | 警告                                    |
| 双语混排       | 生产标签里出现中文，而该文件不在数据/fixture 白名单         | 警告                                    |
| 单一滚动所有者 | 同一区域出现两个 `overflow_y_scroll`                        | 警告                                    |
| 主题写路径     | 出现 `Theme::global_mut`                                    | 阻断                                    |

每条规则都要有 `design-lint-allow.toml`，例外必须写理由与回收条件——这与 Metis 的「偏离登记」制度一致。

**测试与 golden**

- 新 pattern 必须有 headless 交互测试（键盘可达、焦点进入/退出/恢复、Escape 关闭浮层、长文本/窄窗不丢动作）；
- 六个规范状态（默认 / 待审批 / 已决定 / queue / offline / stale）在 Linux CI 做像素 golden，容差 + `UPDATE_GOLDENS=1`，用已有的 `insta` 做评审而不自动接受；
- Windows 只跑交互测试与编译，不跑像素——与上游一致，避免假绿。

**PR 模板新增「设计证据」段**：改了哪些状态、用了哪条采集命令、截图路径、清单里哪些项 N/A 及理由。没有这一段的 UI PR 不进入 review。

### 5.7 L5：记忆 —— 防止「每个版本长一个样」

- `docs/design/ledger.md`：每次定稿记一条「surface / 用了什么构图与密度 / 强调手法 / 为什么」，下一个 surface 主动避开重复。这是 huashu 外观账本的 Metis 版。
- `docs/decisions/00xx-ui-*.md`：方向选择的 ADR，附最终截图与用户原话。Metis 已有 ADR 制度，直接沿用。
- 用户口味原话单独记，并写明适用范围（「只用于审批卡」而不是「所有界面」），避免外溢。

---

## 6. 落地路线（按投入产出排序）

### 先设计哪一个：按「风险 × 可见度」排序

| 顺序 | Surface                               | 为什么先做                                                                                              | 需要的状态                                         |
| ---- | ------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 1    | 审批 dock                             | 唯一涉及授权与不可逆后果的界面；当前是手搓 `div` + 三个按钮，作用域/参数/影响是否说清直接决定产品可信度 | 待审批、已决定、已被其他客户端处理、stale、offline |
| 2    | Tool-call 卡与 Turn/Process/Tool 层级 | 这是 Metis 的主阅读轴；目前左侧竖线 + 自绘 Disclosure，信息密度与层级最容易失控                         | 运行中、失败、停止、折叠、超长输出、多工具         |
| 3    | 离线 / 过期 / Unknown 状态            | 多主机产品的差异化就在这里；也是「状态诚实」原则最容易被文案和颜色破坏的地方                            | offline、cached、stale、unknown、not replayed      |
| 4    | Diff 页的来源标识                     | 现在只有「Return to Session」，用户不知道自己在看哪个 Worktree、哪次请求                                | 单文件、多文件、加载中、错误、只读                 |
| 5    | Composer 三域统计                     | Activity / Usage / Context 三个独立 Option，缺失时不能补零；布局要能容纳 0–3 个域                       | 全有、缺一、缺二、全缺、运行中                     |
| 6    | 命令面板首版                          | 整屏缺失，且是 `Command` 组件的第一次真实使用；决定后续键盘优先的基调                                   | 空查询、分组结果、无结果、最近使用                 |

排序依据不是「哪个好看」，而是「哪个错了代价最大、哪个最能暴露系统的缺口」。前三个做完，采集器、lint、golden 也就被真实需求打磨过一轮了。

### 改造顺序（不估时间）

具体阶段、检查点与六个可独立合并的 PR，已收进 [`docs/design/`](../../../design/README.md)
与 [ADR 0014](../../../decisions/0014-adopt-design-evidence-loop.md)。这里只保留三条顺序原则：

1. **先证明「看得到」**：做一个 dev-only 的采集通道。注意实现形态是隐藏子命令 `__design-probe`，不是 `examples/ui_probe.rs`——UI 在 bin crate 的私有模块里，example 是独立 crate，拿不到 `pub(super)`。
2. **再把规则变成门**：catalog + lint + coverage + 变异自测，让「有没有漏」变成构建问题。
3. **再拿一个 surface 试点，最后复制**：试点只选审批 dock，不并行铺开。

补缺失界面的顺序仍是：`Command` → `Settings` → `Tabs`/`Editor` → `Dock`/`Jobs` → 通知中心，每次走 Metis 的 New pattern 流程。

---

## 7. 三个 skill 的具体用法（以及不要怎么用）

| 场景                          | 用哪个                                               | 怎么用                                                                                              | 不要怎么用                          |
| ----------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------- |
| 新 surface 的方向探索         | Oil UI + huashu                                      | 借 Oil UI 的「三方向必须真不同 + 对比 + 减法」，借 huashu 的「六候选挑三」；在 `ui_variants` 里执行 | 不要用它们生成 HTML 当设计稿        |
| 现有界面改造                  | Oil UI（Pro 的三步法）                               | 先去噪（删装饰/嵌套卡）→ 再升级布局 → 最后重做流程；每步单独出证据                                  | 不要一次重排整个 shell              |
| token / 字体 / 配色候选       | UI UX Pro Max                                        | `--design-system --tokens dtcg` 出候选；人按 GPUI 规范筛；映射进 `MetisTokens`                      | 不要采用它的 44px 触控/移动优先默认 |
| 文案与空状态                  | gpui-kit 的 interface language + oil-tone 的文案思路 | 名称+动词、句子式大小写、错误说「发生了什么 + 怎么恢复」                                            | 不要中英混排（Metis 已有此问题）    |
| 评审                          | Oil UI 的盲评协议                                    | 隔离评审者 + 六维 + 只看截图                                                                        | 不要让作者自评自批                  |
| 发布页 / 宣传片 / README 视觉 | huashu（媒介正确）                                   | 直接用；它的 HTML/MP4/PPTX 交付链是完整产品                                                         | 不要把这些物料当成产品 UI 的验收    |
| 给非技术人看概念              | Oil UI / huashu                                      | 可以出 HTML 概念页，但标注「非实现契约」                                                            | 不要让概念页进入仓库当正本          |

### 7.1 三个 skill 的机制 → GPUI 版对应物

| 原机制             | Web 实现                   | Metis/GPUI 版                                       |
| ------------------ | -------------------------- | --------------------------------------------------- |
| 三方向对比页       | 单页 HTML + iframe         | `ui_variants` 窗口 + contact sheet（截图拼图）      |
| 真浏览器截图       | Playwright                 | `xtask design capture`（headless Sway / Metal）     |
| `design_lint.py`   | 解析 HTML/CSS              | `xtask design lint` 解析 Rust + token               |
| 品牌色提取         | grep 资产里的 hex          | 读 JSON 主题 / `tokens.json`，不猜色                |
| 92 种风格样张      | HTML 样张                  | 不需要；用真实 Metis 截图 + GPUI Kit gallery 作参照 |
| DESIGN.md 冲突检查 | 比对多份 Markdown          | 比对 `workbench-experience.md` / contracts / ADR    |
| 外观账本           | `~/.huashu-design/ledger`  | `docs/design/ledger.md`                             |
| Gate 文件          | `direction-approved.md` 等 | `target/design/runs/<id>/` + PR 证据段              |
| 盲评               | 隔离 reviewer subagent     | 同左，rubric 换成六维                               |

---

## 8. 如何证明这套东西有效

不要用「感觉好多了」来结项。建议做一个最小实验：

- **任务**：6 个真实任务（审批 dock 重做、tool-call 卡信息层级、离线/过期状态表达、diff 页来源标识、composer 三域统计、命令面板首版）。
- **条件**：A = 只用 `workbench-ui`；B = A + 采集闭环；C = B + 盲评。
- **每次 3 轮**，记录模型/版本、prompt、revision、首次是否通过、修复次数、耗时。
- **指标**：首次验收率、平均修复轮数、六维分、lint 违规数、无障碍清单通过项、截图确定性（两次 diff 是否为 0）、用户做决定所需轮数。
- **约束**：没有截图的分数不算；跳过的检查不算通过；评审者不能是作者。

这套实验设计的模板直接来自 Oil UI 的 15 次盲测与 GPUI Kit 的 AI recipe 验收标准，可信度高于任何单一 skill 的自述。

---

## 9. 风险与反模式

**风险**

- **截图不确定性**：字体、DPI、动画、光标闪烁都会让 golden 抖动。对策：固定字体与 scale、关闭动画、`show:false`、`focus:false`、两次运行自检。
- **视觉评审的成本与偏见**：每张图都过一遍 vision 很贵。对策：只评改动影响的状态；盲评只在方向确认后做一次；rubric 固定。
- **lint 误报**：规则越细越容易误报。对策：先只上「原始颜色、px 字面量、图标无名称、Theme::global_mut」四条硬规则，其余观察一个迭代再加。
- **token 膨胀**：为一次性需求发明 token 会让系统失去约束力。对策：两个以上 surface 使用才提升为 token。
- **skill 漂移**：gpui-kit 从 0.10 到 0.11 已经在动，skill 里的 API 会过期。对策：pin 版本、`just agent-check`、季度复核。
- **许可**：huashu 与 oil-ui 是 MIT，ui-ux-pro-max 是 MIT；gpui-kit 文档是 CC BY 4.0。改编文本要署名并注明修改。

**反模式**

1. 用 HTML 做设计稿再「翻译」成 Rust——双倍工作且必然走样。
2. 全局装三个 skill 一起用——默认值互相打架（44px 触控 vs 20/24/32 按钮；移动优先 vs 桌面优先；hover 揭示 vs 键盘可达）。
3. 建一个组件 storybook 当设计系统——违反 Metis 契约，维护成本高，且容易让 agent 只优化「陈列效果」。
4. 只看一张理想截图就打分——GPUI Kit 明说「视觉上说得通的截图不是证明」。
5. 用视觉分代替批准——分数只用于比较方向。
6. 让写代码的 agent 自己当评审——它知道太多构建历史，会为自己的选择辩护。

---

## 10. 最终建议：装什么、改什么、不做什么

**装（原样）**

- `npx skills add longbridge/gpui-kit`：`gpui-kit` + `gpui-kit-design-guides`。这是唯一知道 GPUI API 的权威，任何 UI 任务先读。
- 保留 Metis 现有 `workbench-ui`，它是项目语义的唯一入口。

**装（只借流程，不借媒介）**

- Oil UI：借方向探索、对比、盲评、减法、DESIGN.md 冲突检查。
- huashu-design：借六→三方向门、gate 文件、外观账本、反 slop、打磨环。
- UI UX Pro Max：当离线顾问，用 `--design-system --tokens dtcg` 产候选，人工筛。

**改（Metis 仓库内）**

- 加 `examples/ui_probe.rs` 与 `examples/ui_variants.rs`；
- 加 `cargo xtask design capture|lint|tokens`；
- 扩 token、收 shell 常量、消费 motion；
- 六个 golden + PR 证据段；
- `workbench-ui` 增一节 “Design evidence loop”（附录 A 给了可直接粘贴的草案）。

**不做**

- 不做 HTML 设计稿；
- 不做大 gallery；
- 不在 Windows 上假装离屏截图可用；
- 不让任何 skill 覆盖 `docs/workbench-experience.md` 的语义。

**在本机 DSH 里怎么装**

- `npx skills add longbridge/gpui-kit` 装两个 GPUI Kit skill；
- huashu-design 仓库本身就是 DSH 插件，也可以在插件面板里按 GitHub 地址安装；Oil UI 有原生插件 `dsh-oil-ui`；
- 装完先只启用 `gpui-kit` + `gpui-kit-design-guides` + Metis 自己的 `workbench-ui`，Oil UI / huashu 作为**按需调用**的流程参考，不要常驻三个互相竞争的默认值。

---

## 附录 A：`workbench-ui` 可直接增补的一节（英文，匹配仓库风格）

```markdown
## 6. Design evidence loop

A visual change is not reviewable until it has been seen in the product's own
medium. Use the capture loop for any New pattern, and for Local changes that
alter hierarchy, density, or state treatment.

1. Pick the projection state that the change affects. Reuse the existing
   `open_preview` fixtures; do not invent a parallel screen.
2. Capture it:
   `cargo xtask design capture --state approval --size 1440x900 --theme dark`
   Artifacts land in `target/design/runs/<id>/`: `shot.png`, `elements.json`,
   `bounds.txt`, `meta.json`. Never commit a run; promote only the final
   evidence named by the ADR.
3. Read `elements.json` and `bounds.txt` before the image. State the primary
   task, the focused region, the next action, and any missing state.
4. Look at `shot.png` and write down the three worst problems before editing.
   A change without a second capture is incomplete.
5. Score with an isolated reviewer only after the direction is confirmed: give
   the reviewer the PNG, the task brief, and the six-dimension rubric. Do not
   give it the diff, the history, or your rationale. A reviewer's score is
   advice, not approval.
6. Stop after three rounds. If it is still wrong, the direction is wrong;
   return to the variant stage instead of polishing pixels.

Capture is unavailable on Windows headless (the pinned GPUI snapshot has no
Windows headless renderer). Use WSL2 or a Linux CI artifact, and say so in the
PR instead of substituting a non-deterministic screenshot.
```

## 附录 B：`design lint` 规则清单（首版）

```toml
# design-lint-allow.toml
[[allow]]
file = "crates/metis/src/workbench/theme.rs"
rules = ["raw-color", "px-literal"]
reason = "theme definition is the only place raw color values are legal"
owner = "workbench"
expires = "never"

[[allow]]
file = "crates/metis/src/workbench/session.rs"
rules = ["px-literal"]
reason = "SIDEBAR_WIDTH / SESSION_HEADER_HEIGHT / COMPOSER_* are pre-token shell geometry; remove as each becomes a token"
owner = "workbench"
expires = "2026-12-31"

[[allow]]
file = "crates/metis/src/workbench/disclosure.rs"
rules = ["token-bypass"]
reason = "known deviation: hover/focus colors read cx.theme() directly; tracked in component contracts"
owner = "workbench"
expires = "2026-12-31"
```

规则实现建议：先用 `syn` 做语法级扫描（比正则稳），只匹配 `crates/metis/src/workbench/**`；每条输出 `file:line` + 规则 + 建议替代；CI 以 `-D warnings` 运行。

## 附录 C：采集命令的工件契约

```json
// target/design/runs/2026-11-28T10-12-03/approval/meta.json
{
  "schema": 1,
  "commit": "827d958",
  "surface": "approval",
  "state": "pending",
  "size": [1440, 900],
  "scale": 1.0,
  "theme": "dark",
  "density": "standard",
  "platform": "linux",
  "renderer": "lavapipe",
  "fonts": ["Inter", "Noto Sans SC"],
  "duration_ms": 1840,
  "capture": "headless-sway+grim",
  "deterministic": true
}
```

```json
// elements.json（节选）
[
  {"role": "button", "label": "Allow once", "value": null,
   "bounds": [1180, 742, 96, 32], "visible": true, "focused": false},
  {"role": "button", "label": "Reject", "value": null,
   "bounds": [1076, 742, 96, 32], "visible": true, "focused": false}
]
```

## 附录 D：主要来源

- GPUI Kit 仓库与文档：<https://github.com/longbridge/gpui-kit>、<https://gpui-kit.com/docs/design-guides>、<https://gpui-kit.com/docs/test>、<https://gpui-kit.com/docs/style>、<https://gpui-kit.com/docs/webassembly>
- GPUI Kit 离屏渲染测试：<https://github.com/longbridge/gpui-kit/blob/main/crates/kit/tests/rendering.rs>
- GPUI Kit AI 验收标准：<https://github.com/longbridge/gpui-kit/blob/main/examples/ai_recipes/README.md>
- huashu-design：<https://github.com/alchaincyf/huashu-design>
- Oil UI：<https://github.com/oil-oil/oil-ui>；15 次盲测：<https://ui.oiloil.org/en/guide/ui-design-skills-tested/>
- UI UX Pro Max：<https://github.com/nextlevelbuilder/ui-ux-pro-max-skill>
- fastgpui：<https://github.com/AnswerDotAI/fastgpui>
- gpui-mockup（社区实践）：<https://github.com/sheprd-labs/sheprd/tree/main/.claude/skills/gpui-mockup>
- Metis：<https://github.com/duskgrow/metis>；体验正本 `docs/workbench-experience.md`；组件契约 `docs/workbench-component-contracts.md`；原生验收 `scripts/smoke-native-editor.mjs`
