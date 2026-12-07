# context-compaction（上下文压缩时间线标记与摘要披露）设计简报

- surface: `workbench`
- kind: `pattern`（新模式：时间线独立 `Compaction` 水平分隔标记、默认折叠摘要披露与 `/compact` 单节点去重合并）
- slug: `context-compaction`
- 范围边界：对接 Host 持久 `compaction/start`、`compaction/summary`、`compact-checkpoint`、`compaction/end`（含 `compaction/prune`、`image/offload`）投影及手动 `/compact` 关联；本简报不改变自动压缩阈值策略或新增独立设置页，也不删除或折叠人类可见历史消息。
- required states：`running-manual`、`running-auto`、`completed-with-summary-collapsed`、`completed-with-summary-expanded`、`completed-window-split`、`backfilled-after-load-older`、`failed`、`manual-compact-noop-or-busy`、`offline`；次态校验：`1120×760` 最小窗口、`125%` / `150%` 文本缩放、`light` / `dark` 主题。

## 权威与正本裁决（`PROC-08`）

本简报以 `docs/workbench-experience.md`、`docs/workbench-component-contracts.md`、`docs/architecture.md`、ADR 0006 与 `docs/design/catalog.toml` 为正本；组件只通过 `gpui-kit` 公开表面构建，样式只读 `tokens.metis.*` 与 `tokens.projected.*`（`TOK-01..04`），密度沿用所属 Timeline / Composer surface（`LAY-05`），不针对单控件独立切换密度。

- **容器裁决**：
  - 上下文压缩以独立 `TimelineItem::Compaction` 节点按 `anchor_seq` 交错呈现于主时间线，采用全宽轻量水平分隔标记条，位于对话 `TurnSpan` / `ActiveTurn` 边界之外（绝不拆分 Turn 连续区间、不伪造 `User` / `Tool` 卡片，单一滚动所有者 `LAY-01`，零嵌套卡片 `LAY-04`）。
  - 视觉与结构上明确区别于右对齐 `User` 气泡、无边框 `Model` 正文、带审批/工作目录轴的 `Tool` 卡片以及通用 `Command` 命令条。
- **语言裁决（`COPY-02`）**：本 surface chrome 沿用 Timeline 与 Composer 一致的英文动作与状态标签（对象 + 动词，`COPY-01`，如 `Show summary`、`Hide summary`、`Compacting context`、`Context compacted`、`Context compaction failed`，禁用 `OK` / `Yes`）；行内展开摘要不打开模态框，不加省略号（`COPY-04`）；单条 UI 文案不混排中英，Host 返回的摘要文本与错误原因作为协议数据原样展示。

## 1. 核心不变量与 `TimelineItem::Compaction` 结构契约

- **核心不变量：模型上下文已压缩 ≠ 人类时间线历史被删除**：
  - 压缩只重写模型侧上下文窗口，人类时间线中所有压缩前的 `User`、`Model` 与 `Tool` 输出（包括模型侧 `compaction/prune` 裁剪与 `image/offload` 卸载记录）必须完整保留且可自由向上滚动阅读。
  - 模型侧 `compact-checkpoint` 内部信封绝不渲染为 `User` 对话气泡。
  - 向上分页 `load_older` 从 Host 拉取更早事件页时，必须同时恢复压缩前历史消息并在原地回填跨窗口切分的压缩摘要，保持 `stable_id`（`compaction:{compaction_id}`）与当前阅读滚动锚点不变（`DATA-01`）。
- **四类核心呈现态与来源标识**：
  - 明确标注触发来源（手动 `/compact` / 自动 `Auto`），且与普通消息和命令条在视觉层级上分离：
  - **`Running`（手动或自动）**：展示旋转加载指示器与非颜色诚实文案（如 `Compacting context` + 手动/自动标识），**全程非阻塞**——用户仍可滚动阅读历史、查看工具/任务与在 Composer 起草，不破坏现有 `Send` / `Queue` 与活跃 Turn 状态（自动压缩期间活跃 Turn 标题诚实显示 `Compacting context`）。
  - **`Completed`（含摘要）**：展示压缩覆盖统计（被压缩条目数与 Token 数，缺省字段诚实省略）及**默认折叠**的摘要披露开关（`Show summary` / `Hide summary`，复用 `Disclosure` 语义）；展开后展示经净化与长度封顶的只读摘要正文。
  - **`Completed`（无摘要，跨窗口切分态）**：当初始快照起点落在 `compaction/summary` 之后时，仅展示诚实的不可展开完成标记（不渲染空壳或无效展开按钮）；待用户触发 `load_older` 回填 `compaction/summary` 后，同一节点以相同 `stable_id` 自动原位升级为可展开摘要，且不跳动滚动位置或抢走焦点（`DATA-01`、`STA-06`）。
  - **`Failed`**：展示非颜色警示图标、`Context compaction failed` 标识及净化后的错误原因与恢复指引（`STA-08`、`COPY-03`），不影响历史消息可读性与后续对话。

## 2. 手动 `/compact` 去重合并规则与时间线交错边界

- **`sourceCommandId` 单节点合并（对齐 `dsh-client-ui-chat`）**：
  - 当一次手动 `/compact` 命令（`command_id`）产生了关联的 `compaction/*` 记录（`source_command_id == Some(command_id)`）时，投影层将两者合并为**唯一一个 `TimelineItem::Compaction` 节点**（标注为手动触发），并抑制对应的 `HostCommandEntry` 生成重复的 `TimelineItem::Command` 卡片。
  - 在手动 `/compact` 刚刚派发（`command/run` 为 `Running`）到 `compaction/start` 到达的极短窗口内，命令节点可短暂诚实呈现；`compaction/start` 一旦落盘并携带 `source_command_id`，重复的 `TimelineItem::Command` 立即消失，时间线仅保留唯一的 `TimelineItem::Compaction` 节点。
  - 当 `/compact` **未**产生任何 `compaction/*` 记录时（例如 `"No compactable history yet."`、代理忙碌报错 `busy` 或无效参数），该命令不会被任何压缩条目认领，自然保留为标准 `TimelineItem::Command` 节点并诚实展示 Host 返回结果。
- **跨 Turn 交错与状态诚实**：
  - `TimelineItem::Compaction` 与未合并的 `TimelineItem::Command` 一并按 `anchor_seq` 交错进入时间线，始终落在 `TurnSpan` 之外（位于两个 Turn 之间时落于边界处；自动压缩在某 Turn 内触发时落于该 Turn 区间之后），确保 `TurnSpan` 连续性不被破坏。
  - `SessionProjection::has_active_compaction()` 供 Turn 头部与 Composer 感知进行中的压缩状态，既如实反馈维护动作，也不误锁正常输入或干扰已有队列/发送路径。

## 3. 状态矩阵与九态检查（`STA-01..08`、`COPY-01..04`）

| 业务状态                        | 呈现与交互契约                                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `RunningManual`                 | 水平压缩条显示加载器 + 手动触发标识；原 `command/run` 合并去重不出现双卡；不阻塞阅读、起草与 `Cancel command`（`STA-03`）。 |
| `RunningAuto`                   | 水平压缩条显示加载器 + 自动触发标识；活跃 Turn 头部同步显示 `Compacting context`，压缩完成后自动恢复 Turn 状态。            |
| `CompletedWithSummaryCollapsed` | 展示完成图标、`Context compacted`、来源与条目/Token 统计，以及默认收起的 `Show summary` 按钮（`COPY-01`、`COPY-04`）。      |
| `CompletedWithSummaryExpanded`  | 展开有界只读摘要区，按钮切换为 `Hide summary`；不嵌套额外卡片（`LAY-04`），不改变其余时间线节点展开态。                     |
| `CompletedWindowSplit`          | 初始窗口缺少 `compaction/summary` 时展示只读完成标记，无假展开按钮；保留向上分页入口供用户加载更早历史（`STA-02`）。        |
| `BackfilledAfterLoadOlder`      | `load_older` 回填摘要后以同一 `compaction:{id}` 原位升级为可展开态，压缩前消息完整插入上方且滚动锚点不漂移（`DATA-01`）。   |
| `Failed`                        | 展示非颜色错误图标、`Context compaction failed` 与有界错误正文，说明失败原因及后续可执行动作（`STA-08`、`COPY-03`）。       |
| `ManualCompactNoOpOrBusy`       | 未产生 `compaction/*` 的 `/compact` 保留为标准 `TimelineItem::Command` 展示原样提示或错误，绝不伪造压缩标记。               |
| `Offline`                       | 保留已加载的压缩标记、已回填摘要与可读历史；禁用新的 `/compact` 与 `Load older` 请求并明确说明需待 Host 重连（`STA-04`）。  |

- 九态声明（`STA-01`）：`rest` / `hover` / `pressed` 继承 `gpui-kit` 轻量按钮与 `Disclosure` 控件；`open` 对应摘要展开态；`focus` 通过 `projected.ring` 表达在摘要展开/收起按钮上（键盘可达，异步回填不抢焦点，`STA-05`、`STA-06`）；`selected` 为 N/A（压缩分隔标记不可选中，禁用左侧彩条/左边框，`STA-07`）；`disabled`（`Offline` 下禁用的 `/compact` 与分页操作）与 `readonly`（窗口切分无摘要完成态、只读摘要正文与统计元数据）视觉与可交互性明确区分（`STA-02`、`TOK-06`）；`loading` 对应 `RunningManual` / `RunningAuto` 与 `load_older` 回填中（保留上下文，`STA-03`）；`error` 对应 `Failed` 压缩与失败的 `/compact` 命令（非颜色图标 + 文案，`STA-08`）。
- 最小窗口与缩放约束（`LAY-03`、`A11Y-01..04`）：所有可交互展开按钮具可访问名称且命中区 `≥ 24×24`；在 `1120×760` 最小窗口与 `125%` / `150%` 文本缩放下，标题、触发来源、条目/Token 统计与 `Show summary` / `Hide summary` 按钮合理换行或截断，摘要正文自动换行，不横向溢出、不裁剪主操作。

## 4. 方案权衡与推荐结论

| 维度           | 方向 A：时间线独立水平分隔标记 + 默认折叠摘要 + `sourceCommandId` 去重（推荐） | 方向 B：复用通用 `Command` 卡片并折叠隐藏压缩前消息  | 方向 C：顶部状态横幅 + 模态 `Dialog` 查看摘要          |
| -------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------ |
| 历史诚实与心智 | 明确区分「模型窗口边界」与「人类完整历史」，压缩前消息与工具输出始终原地可读   | 隐藏压缩前消息违背核心不变量，且自动压缩混入命令语义 | 脱离时间线发生位置，多轮压缩时难以定位每次压缩对应区间 |
| 视觉信噪比     | 单行水平标记默认折叠摘要，零嵌套卡片；手动 `/compact` 合并为单节点无刷屏       | 手动 `/compact` 易与压缩事件产生双卡，长摘要挤压主轴 | 为低频回看摘要引入模态弹窗过重，打断阅读流             |
| 分页回填稳定性 | 同一 `compaction:{id}` 身份在 `load_older` 后原位升级可展开，滚动锚点零跳动    | 分页恢复被折叠历史时需重排折叠区间，容易丢失阅读位置 | 顶部横幅难以同时表达多条历史压缩与跨页回填状态         |

**推荐结论：采用方向 A（时间线独立 `Compaction` 水平分隔标记 + 默认折叠摘要披露 + `sourceCommandId` 单节点合并）**。它在守住「模型上下文已压缩 ≠ 人类时间线历史被删除」底线与零嵌套卡片（`LAY-04`）的前提下，清晰呈现手动/自动压缩全生命周期、跨页摘要原位回填以及 `1120×760` / `150%` 缩放下的可读性。
