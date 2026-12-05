# user-questions（Composer Question Dock）设计简报

- surface: `workbench`
- kind: `pattern`（新模式：Composer 决策区结构化问答交互，覆盖单选/多选/自由文本、`plan-review` 与 `intent: "approval"`）
- slug: `user-questions`
- 范围边界：首版对接 `@deepseek-ai/dsh-tool-ask-user`（`mode: "legacy"`，经 `ctx.userQuestions` 阻塞等待回答），不含 `timed` 倒计时与迟交续答条。
- required states：`pending`、`submitting`、`cancelled`、`stale`、`offline`、`failed`；次态校验：`1120×760` 最小窗口、`125%` / `150%` 文本缩放、`light` / `dark` 主题。

## 权威与正本裁决（`PROC-08`）

本简报以 `docs/workbench-experience.md`、`docs/workbench-component-contracts.md`、ADR 0015、ADR 0017 与 `docs/design/catalog.toml` 为正本；组件只通过 `gpui-kit` 公开表面构建，样式只读 `tokens.metis.*` 与 `tokens.projected.*`（`TOK-01..04`）。

- **容器裁决**：沿用维护者已确认的 **Composer Decision Dock**（锚定在 `session-composer-body-region` 之上，不进时间线、不弹遮挡对话的模态框），与 `ApprovalDock` 共享同一决策区空间语法。
- **语言裁决（`COPY-02`）**：在全局语言裁决落地前，本 surface chrome 沿用与 `ApprovalDock` / `Composer` 一致的英文标签（对象 + 动词，如 `Submit answer`、`Next question`、`Skip question`，禁用 `OK` / `Yes`，`COPY-01`）；单条 UI 文案不混排中英，协议传入的问题/选项文本按原始数据展示。

## 1. 信息架构与交互模式

### 单题分步布局（`1 / N`）

- 顶部固定标题行：显示短标题（优先 `header`，缺省为 `Question`）+ 进度标记 `1 / N`（`N == 1` 时省略分步导航与计数）；多题时提供 `Previous` / `Next question` 在题间往返，各题草稿按稳定 `question.id` 保留，最后一题主动作切换为 `Submit answers`（单题为 `Submit answer`）。
- 题型映射：
  - **单选（`options` 非空且 `multiSelect != true`）**：互斥选项行（标签 + 可选 `description` 副文），选中态用 `projected.selection` 表面填充与非颜色勾选标记表达，禁用左侧彩条/左边框（`STA-07`）；附可选 `Other` 自由文本项，填写即自动切为自定义回答。
  - **多选（`options` 非空且 `multiSelect == true`）**：复选选项行 + 可选 `Other` 自由文本输入框，支持同时携带 `selected` 与 `custom`（与 `AskUserQuestionAnswerItem` 协议一致）。
  - **纯自由文本（无 `options`）**：直接展示单/多行 `Textarea` 输入区。
  - **跳过语义**：协议将 `selected: []` 且无 `custom` 定义为显式跳过（绝不视为授权）；提供明确次动作 `Skip question`（或单题 `Skip`），避免用户误解为批准。
- **`intent: "plan-review"`**：将 `detail`（方案 Markdown）严格经 `AgentMarkdown` 渲染——raw HTML 仅作纯文本、所有 Markdown 图片经 `ImageSource::Custom(None)` 拒绝、链接仅完整 `https://` 经 `LinkConfirmation` 二次确认后才可打开。以 `intent.approve` 精确匹配主强调按钮（`.primary()`），其余选项为次级拒绝/修订项，不按选项顺序猜测结论；若带 `callId` 且 Host 在线，动作列提供 `View plan call` 跳转到源工具调用。
- **`intent: "approval"`**：固定权限决策态，**不提供 `Other` 自由文本输入**；按 `approve` / `reject` / 可选 `always` 绑定协议回传值，优先读取 `display.*` 英文/本地化文案回退到 `question` / `detail` / 选项标签。`subject.name` 仅作人类识别文本（非授权身份）；**严格忽略 `subject.icon`，绝不发起远程图标请求或本地解码**，与工作台零远端图片策略一致。

## 2. 共存关系、焦点、滚动与缩放几何

- **与 `ApprovalDock` 及 Composer Queue 共存**：
  - `ApprovalDock` 与 `QuestionDock` 均位于 `session-composer` 顶部固定决策槽、`session-composer-body-region` 之外。同时活跃时按固定优先级纵排：**`ApprovalDock` 在上**（特权工具执行闸门），**`QuestionDock` 在下**，以 `1px border_subtle` 分隔，绝不互相覆盖。
  - 存在待回答阻塞问题时，Composer 主动作与待审批一致切换为 `Queue`，`can_dispatch()` 暂停自动派发；用户仍可编辑/取消队列项，问题提交或断线重连后不自动重放队列。
- **异步不抢焦点（`STA-06`）**：问题到达、提交完成、取消或重连均不得抢走用户在 Composer 草稿、Queue 编辑器、Timeline 或浮层上的焦点、选区与滚动锚点。用户通过点击或方向区域导航主动进入 Question Dock；当 dock 消失且仍持有焦点时，焦点按规则回退至 Composer 输入区（`STA-05`）。
- **单滚动所有者（`LAY-01`）**：`session-composer` 外层不滚动；Question Dock 标题行与底部动作栏固定，仅在 `render_question_body` 内部提供**至多一个**有界 `overflow_y_scroll()` 容器承载题干、`AgentMarkdown` 方案详情与选项列表（`AgentMarkdown` 自身不嵌套独立滚动条），与兄弟区域 `session-composer-body` 及 `Timeline` 严格零嵌套。
- **最小窗口与文本缩放（`LAY-03`、`A11Y-03`、`A11Y-04`）**：`SESSION_CONTENT_WIDTH = 800px` 在 `1120×760` 下无横向滚动；dock 正文滚动上限按视口高度动态推导（扣除 `SESSION_HEADER_HEIGHT * scale`、`MIN_TIMELINE_HEIGHT = 240px`、Composer 编辑器与固定 Stats 页脚），确保 `125%` / `150%` 缩放下时间线可读、Stats 不被裁切、所有可点击选项与按钮命中区 `≥ 24×24` 且动作行可自然换行。

## 3. 状态矩阵与九态检查（`STA-01`、`STA-03`、`STA-04`、`STA-08`、`COPY-03`）

| 业务状态     | 呈现与交互契约                                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------------------- |
| `Pending`    | 正常可选/可填；满足当前题有效选择或显式跳过时主动作可用。                                                             |
| `Submitting` | 保留全部题目与当前答案上下文不清空，主/次提交按钮禁用并显示 `Submitting…`，阻止重复提交（`STA-03`）。                 |
| `Cancelled`  | 对应 `Stop` / `AbortSignal` 取消；控件切为只读/禁用，显示可见文字原因（如运行已取消，无需回答），无可用提交动作。     |
| `Stale`      | 代际失效、会话切换或已被其他客户端处理；保留问题上下文，动作禁用并配明确文字说明，重连不复活旧回答（`STA-04`）。      |
| `Offline`    | Host 断连时保留本地已选草稿，禁用提交并以文字说明需待 Host 重连（`STA-04`）。                                         |
| `Failed`     | 提交被 Host 拒绝或校验失败；行内用非颜色文字/图标提示说明原因与下一步（如修改后重试或刷新状态），无技术码与道歉文案。 |

- 九态声明（`STA-01`）：`rest` / `hover` / `pressed` / `focus` 继承 `gpui-kit` 控件与 `projected.ring`；`open` 为 N/A（dock 行内展开，不引入弹出菜单）；`selected` 用 `projected.selection` + 勾选标记；`disabled` 与 `readonly` 视觉区分且保持禁用标签完整 `muted_foreground` 对比度（`STA-02`、`TOK-06`）；`loading` 对应 `Submitting`；`error` 对应 `Failed` / 校验失败。

## 4. 布局方案权衡与推荐结论

| 维度         | 方向 A：Composer 单题分步 Dock（`1 / N` · 推荐）      | 方向 B：Composer 全题纵向展开 Dock      | 方向 C：居中模态 `Dialog` 问答弹窗     |
| ------------ | ----------------------------------------------------- | --------------------------------------- | -------------------------------------- |
| 上下文可见性 | 保留 Timeline 与代码脉络，边读边答                    | 保留 Timeline，但多题时剧烈挤压可视高度 | 遮罩阻断 Timeline 与 Diff 参照         |
| 高度与缩放   | 固定单题槽 + 单一有界滚动体，`1120×760`/150% 稳定     | 多题叠加极易触发长滚动与双区抢高        | 高度充裕但侵占整个阅读轴               |
| 键盘与心智   | 单题聚焦，方向键/回车路径明确，与 `ApprovalDock` 同源 | 多题混排导致焦点链长、提交时机模糊      | 强制焦点陷阱，违背 `STA-06` 非打断原则 |

**推荐结论：采用方向 A（Composer 顶部单题分步 Decision Dock，`1 / N`）**。它延续 ADR 0015 / 0017 的紧凑决策区语法、整区统一中密度（`density_gap = 8px`，`LAY-05`）与零嵌套卡片（`LAY-04`），在多题与长 `plan-review` 场景下仍能守住 `MIN_TIMELINE_HEIGHT = 240px`、`LAY-01` 单滚动所有权与 `STA-06` 不抢焦点契约。
