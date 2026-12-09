# work-view（Workbench Work 与注意力架构）设计简报

- surface: workbench
- kind: pattern
- slug: work-view
- required states: default, empty, active-work, needs-you, offline

## 1. 任务与现状问题（含 `PROC-08` 权威与正本裁决）

Work Ledger 已按 ADR 0024 重构为跨会话、面向通用 `Space` 的任务系统（`Space → Goal → Task` + 可选 `Batch`、四段式卡片与默认自动结单），但 Workbench 现状仍按纯 `Session` 工作台组织，在领域层级、容器槽位与注意力入口三处与正本存在张力。本简报以 `docs/workbench-experience.md`、`docs/workbench-component-contracts.md`、`docs/decisions/0024-redesign-work-ledger.md`、ADR 0006 与 `docs/design/catalog.toml` 为依据，作如下 `PROC-08` 正本裁决：

1. **领域层级裁决**：左栏并列支持两种导航模式——`Sessions` 沿用既有 `Host → Project → Worktree → Session`；`Work` 承载 ADR 0024 的 `Space (git / directory / global) → Goal → Task` 与可选横向 `Batch`。同一 Git 仓库衍生的多个 worktree 自动归一化到同一个 `git` Space；普通目录（`directory`）与全局个人（`global`）Space 为一等公民，不以已打开 Session 为前提。
2. **容器槽位裁决**：右侧 Layer 2 伴随 `Rail` 保持专注于当前 Session 工具（`Diff Review` 与 `Jobs` 互斥双检查器），不扩增第三 Rail。Work 落于左栏 `Work` 模式 + 主区文档流详情视图（`MainView::WorkItem`），并在 Session 顶栏（`session-header`）挂载单行绑定卡片 pill，展示当前关联 Work 并支持一键切回卡片详情或解绑。
3. **注意力分层裁决**：左栏顶部设统一的两段式 `Needs you (N)` 入口，显式拆分两类人类注意力：
   - **实时阻塞性 Session 中断**：待审批（来自 `session/state.pendingInput` 与已挂载 dock）、待回答询问（`userQuestions`，来自 `session/control`）及失败/中断运行；点击直达对应 Session 决策槽。
   - **异步 Work 决策**：待审批提案（`inbox`）与待人工复核交付（`review`）；点击打开对应 `MainView::WorkItem`，不与后台运行中的 Session 或常规输出混为一谈。
4. **多 Session 恢复契约**：单窗 16-Session 接入上限触发 LRU 淘汰时，仅卸载非活跃 Session 的实时订阅与消息流，**保留**各 Session 的本地草稿与滚动位置而不裁剪清空；桌面端重启时恢复上次打开的工作区/Session 选区与未提交草稿。

## 2. 三个独立方向对比与选定方向（`PROC-02`）

| 维度           | 方向 A：左栏 `Sessions / Work` 切换 + 顶部 `Needs you` + 主区文档流卡片（选定）     | 方向 B：右侧 Layer 2 新增第 3 个互斥 `Work Rail`                       | 方向 C：独立弹窗 / 全屏模态任务板                                          |
| -------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 布局与信息承载 | 左栏承载 `Space → Goal → Task` 树，主区 800px 阅读轴自然呈现四段式卡片与产物        | `380px` 窄栏无法同时容纳两级树、四段式交付简报与托管产物               | 覆盖式全屏遮罩割裂主工作区，无法与侧栏或上下文对照                         |
| 域与无会话语义 | 原生支持 `git / directory / global` Space，无打开 Session 时仍可浏览与决策          | 绑定 Session 右侧槽位，无打开 Session 或访问 `Global` Space 时语义失效 | 脱离四层容器分工，迫使同类任务操作在模态内重造导航                         |
| 导航与连续性   | `MainView::WorkItem` 纳入 `Back/Forward`，配合 Session 顶栏 pill 在卡片与对话间往返 | 与 `Diff` / `Jobs` 抢占同一检查器槽位，查看交付时被迫关闭 Diff/Jobs    | 破坏主区单一流与 `Back/Forward` 历史，割裂从卡片一键起/续 Session 的连贯性 |

**选定方向：方向 A**。它以最小概念增量把 Work 融入四层容器模型：左栏一级切换 `Sessions / Work` + 顶部两段式 `Needs you` 统一收口待办注意力，主区文档流完整呈现四段式卡片（`Intent` / `Plan` / `Handoff` / `Delivery`，含「如何感受」路径与托管产物），Session 顶栏单行 pill 保持执行上下文双向可追溯。

## 3. 密度与九态覆盖（`LAY-05`、`STA-01`、`STA-06`、`LAY-04`）

- **区域密度（`LAY-05`）**：左栏（`Needs you`、`Sessions` 与 `Work` 树）整区采用 `compact` 列表行密度；主区 `MainView::WorkItem` 整区采用与 Session 一致的 `comfortable` `800px` 文档阅读轴密度，不按单个控件混用密度。
- **九态显式声明（`STA-01`）**：
  - `rest` / `hover` / `pressed` / `focus`：统一复用 `gpui-kit` 交互原语与 `projected.ring` 可见焦点环；
  - `open`：左栏 `Space`/`Goal` 节点、`Needs you` 折叠段与卡片内 `Plan`/`Handoff`/产物预览展开态（带 `aria_expanded`）；
  - `selected`：左栏当前行与 `Sessions / Work` 切换项以自身表面填充（`projected.selection`）表达，禁用左侧彩条或左边框（`STA-07`）；
  - `disabled`：离线、`blocked`（未满足 `depends_on`）或终态下的不可用写动作禁用并说明原因，与只读详情文本视觉可区分（`STA-02`、`STA-04`）；
  - `loading`：RPC 提交中或 `work/follow` 首帧/重连回放期间保留现有列表与卡片内容，阻止主动作重复触发（`STA-03`）；
  - `error`：RPC 失败、`work/follow` 断流或异步验证失败在行内给出具体原因与恢复动作，不暴露技术码或道歉（`COPY-03`）。
- **空态与离线回退**：`empty` 区分空 Space、无活跃待办与筛选无命中，给出明确下一步而不留空白；`offline` 保留最近快照只读浏览、禁用全部写动作并文字说明待重连，恢复连接后经 `work/follow` 携带 `afterSeq` 增量追平。
- **硬不变量**：
  - `work/follow` 与 `session/control` 异步推送绝不抢占焦点、文本选区与滚动锚点，并保持列表与卡片稳定元素身份（`STA-06`、`DATA-01`）；
  - 左栏与主区各自严格保持唯一一个 `overflow_y_scroll()` 容器，零嵌套滚动（`LAY-01`）；
  - 单区域至多一层卡片表面，四段式内容以文档分节与分隔线排布，不套装饰性嵌套卡片（`LAY-04`）；
  - `workbench/` 生产 UI 文案沿用既有纯英文 chrome，遵循对象 + 动词（`COPY-01`）、单条字面量绝不混排中英（`COPY-02`）、错误给原因与恢复路径（`COPY-03`）、打开 `Dialog`/`Sheet` 动作以 `…` 结尾（`COPY-04`）；用户任务标题、正文与交付说明按原样展示；状态同时提供非颜色文字/图形线索（`STA-08`），最小命中区 `≥ 24×24` 且 `1120×760` 与 `125%`/`150%` 缩放不破版（`LAY-03`、`A11Y-01..04`）。

## 4. 交互、键盘焦点与数据边界

- **导航与焦点**：`MainView` 扩展为 `Session`、`Subagent` 与 `WorkItem { item_id }` 三类主区视图，统一进入 `Back/Forward` 历史并在返回时恢复来源视图焦点与滚动锚点（`STA-05`）；方向性区域导航覆盖 `Needs you`、左栏模式切换/树与主区卡片，移动焦点不触发写操作或变更领域事实（`A11Y-02`）。
- **`MainView::WorkItem` 详情与 Owner 动作**：按 `Intent`（`why` / `goal` / `review_policy` / `refs`）、`Plan`、`Handoff`（自动轮次轨迹 + 结构化交棒）与 `Delivery`（摘要、「如何感受」与托管产物）四段文档流展示，并集中提供仅属 Owner 的决策动作：`Approve`、`Defer`、`Drop`、`Reopen`、`Review`（`Approve` / `Request Changes`）、`Accept Batch` / `Dismiss Batch`、`Open Session` / `Resume Session`，以及面向已完成条目的 `Start Investigation`（按「先调查、再定性」原则启动或向目标 Session 注入带 `work_search` / `work_get` 上下文的回溯提示词）。
- **数据边界**：Work 视图与写动作全部经 `work/*` RPC 与 `work/follow`（`afterSeq` 断点续跟）驱动；`Needs you` 实时中断段聚合 `session/control`（`userQuestions`）、`session/state.pendingInput` 与已挂载 Session 决策 dock，异步决策段聚合 Work `review` / `inbox` 投影。
- **实现红线**：严禁在目标项目仓库写入账本、产物或 `work:<id>` 标记（存储唯一位于 `<METIS_HOME>/work/`）；严禁新增直接 `gpui` 依赖（全部经 `gpui-kit` 公开表面，ADR 0006）；样式仅读语义令牌 `tokens.metis.*` 与 `tokens.projected.*`，禁止裸颜色与 `cx.theme()`（`TOK-01..06`）。
