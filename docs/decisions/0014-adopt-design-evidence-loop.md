# 0014. 采用设计证据闭环

- 状态：提议
- 日期：2026-11-28

## 背景

工作台已经有[体验正本](../workbench-experience.md)、[组件契约](../workbench-component-contracts.md)
和 ADR，但设计判断仍主要存在于文档与 review 中：没有可复现的屏幕证据，
agent 无法验证自己的改动，评审也拿不到稳定的对照物。结果是同一条规则每次
都要重新解释，视觉问题只能在合并后被发现。

本决策属于 `workbench-ui` 的 New pattern：它引入跨 surface 的流程与证据
契约，但不改变任何界面本身。

## 决策

引入 L0–L6 的分层执行，把规则放到它能被可靠执行的位置：

- **L0 语义**：[体验正本](../workbench-experience.md) 继续是产品体验的唯一正本。
- **L1 类型**：颜色、尺寸和状态尽量用 Rust 类型表达，能编译期拦截的不下沉到 lint。
- **L2 静态**：`xtask design lint` 检查裸颜色、裸像素、主题写路径与可访问名称。
- **L3 行为**：`#[gpui_kit::test]` 覆盖键盘、焦点、stale/offline 与异步更新。
- **L4 视觉**：capture 与 golden 覆盖对齐、密度、最小窗口、文本缩放和选中态。
- **L5 流程**：`xtask design` 状态机保证 brief、变体、pick、capture、check、
  review、promote 的顺序；缺前置工件就失败。
- **L6 品味**：`workbench-ui` 与 [`rules/`](../design/rules/tokens.md) 只解释
  「为什么」与「什么时候」，不复制规则正文。

规则进入 [`catalog.toml`](../design/catalog.toml)，每个来源章节在
[`dispositions.toml`](../design/dispositions.toml) 中有 adopt、adapt 或 reject
的去处，上游版本记录在 [`sources.lock.toml`](../design/sources.lock.toml)。
`adopt` 与 `adapt` 指向可执行的规则，`reject` 写明媒介或产品语义不匹配的
原因；没有一个来源章节可以没有处置。

来源不限于 Git：`sources.lock.toml` 用 `kind` 区分 git、web、document、
internal、conversation 与 product；非 Git 来源记录定位符、抓取时间、内容哈希
或归档链接，以及 `verified_by` / `verified_at` / `verification`。来源是证据，
不是规则权威；规则进入 catalog 后，仓库内容必须足以指导执行，来源消失只影响
追溯，不影响规则本身。

当来源本身就是某个产品的 UI/UX 时，用 `kind = "product"` 记录产品、版本、
平台与截图，并按**功能**切分 section（如触发、检索、分组、空态、键盘路径）。
逐节处置：交互语义与信息结构可以 adopt 或 adapt；品牌资产（颜色、字体、
图标、logo、插画）reject，避免把别人的识别系统搬进 Metis。Metis 自身的
capture 是唯一 golden。

只改流程与工具，不改产品语义、公开 API、键盘行为和状态含义。方向选择
（pick）与最终合并（merge）保留为人类闸门；agent 不自批设计，隔离评审者
的输出是建议而不是批准。

## 影响

正向影响：

- 规则有执行层，不再依赖记忆或每次重新解释。
- 证据可复现、可对照，评审有稳定输入。
- 来源章节有显式处置，漏项会变成 `coverage` 失败。
- 视觉回归能在合并前被发现，而不是靠用户撞见。

代价与约束：

- 增加一条本地工具链和 CI 作业，需要维护 catalog、allowlist 与 source lock。
- capture 与 golden 必须固定字体、DPI、主题和动效，否则会产生抖动。
- 规则目录有上限；写不出断言的条目应删除，而不是让目录膨胀成第二份文档。
- 例外必须登记 owner 与回收条件，过期即失败。
- 当前 5 个来源都是 Git；非 Git 字段已在 schema 中定义，但还没有实例。按 kind 的
  自动核对留到出现第一个非 Git 来源时实现，避免在没有实例时写死猜测；新增实例
  必须先补齐 locator、抓取时间、内容哈希或归档链接与 human 回执。

### 不做清单

- 不重做现有工作台 UI，不引入大 gallery 或 HTML 设计稿。
- 不重写全部 token；只在新 surface 或真正触碰到的区域做 strangler。
- 不在 Windows 上生成假截图；Windows 明确失败并指向 WSL2 或 CI artifact。
- 不让 agent 自己选方向，也不让 agent 批准自己的设计。
- 不 vendor 外部 skill 正文；只记录 commit、处置与规则，不复制原文。
- 本 PR（PR-1）不新增 lint、CI 或 Rust 代码；这些按后续工单推进。

## 备选方案

1. **不改造**：继续靠文档与 review。规则没有执行层，视觉回归只能在合并后
   发现，同一条规则每次都要重新解释。
2. **只写文档**：多一份规范，仍然不可执行，并与体验正本形成第二份可漂移的
   正本。
3. **引入外部 UI skill**：Oil UI、huashu 与 UI UX Pro Max 的媒介是 HTML
   和移动优先默认值，与桌面 GPUI 的组件、token 和键盘模型不匹配；只吸收
   经过处置的思想，不把正文放进仓库。
4. **本方案**：规则进 catalog，检查进工具，证据进 CI，品味留在人与 skill。
   成本是需要维护一套轻量工具链，收益是设计判断第一次可以被回归验证。

## 相关决策与正本

- [ADR 0006：使用 GPUI Kit 构建 MVP 界面](0006-use-gpui-kit-for-mvp-ui.md)
- [工作台体验与设计边界](../workbench-experience.md)
- [工作台原生组件契约](../workbench-component-contracts.md)
- 规则说明：[tokens](../design/rules/tokens.md)、[layout](../design/rules/layout.md)、
  [states](../design/rules/states.md)、[copy](../design/rules/copy.md)
