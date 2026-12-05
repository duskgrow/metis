# jobs-rail（Jobs Rail 与 ToolCall 后台作业协同）设计简报

- surface: `workbench`
- kind: `pattern`（新模式：Layer 2 伴随式右侧 `Rail` 泛化为互斥双检查器，承载 Session 级后台作业列表、按需有界输出流与 `ToolCall` 内联协同）
- slug: `jobs-rail`
- 范围边界：消费当前 Session 的 `SessionJobsProjection`、`JobRecordProjection`、`JobSummary` 与 `JobOutputProjection`，通过 `job/list`、`job/follow`、`job/kill` 与 Host 同步，不引入独立作业页、不新建重复工具卡片。
- required states：`Running`、`Stopping`、`Completed`、`Killed`、`Failed`、`Unknown`、`Offline`（含空列表、截断/`lossy`/`gap_detected`/`spill_paths` 与 `job_list_error`）；次态校验：`1440×900`、`1120×760`、`125%` / `150%` 文本缩放、`light` / `dark` 主题。

## 权威与正本裁决（`PROC-08`）

本简报以 `docs/workbench-experience.md`、`docs/workbench-component-contracts.md`、ADR 0006、ADR 0016 与 `docs/design/catalog.toml` 为正本；组件仅经 `gpui-kit` 公开表面构建，样式只读 `tokens.metis.*` 与 `tokens.projected.*`（`TOK-01..04`）。

- **容器裁决**：归属四层容器中的 **Layer 2（右侧非阻塞伴随 `Rail`）**，与 `Diff Review Rail` 共用单一右侧槽位，不进主区时间线、不占 Layer 3 `Sheet`、不弹模态 `Dialog`。
- **语言裁决（`COPY-02`）**：沿用 Session Header、`ReviewRail` 与 `ToolCall` 既有英文 chrome（对象 + 动词，如 `Jobs`、`Inspect output`、`Stop`、`View tool call`、`Close`，禁用泛化词，`COPY-01`）；单条 UI 字符串不混排中英，协议传入的 `label`、`progress`、`detail` 与原始输出按原样展示。

## 1. Layer 2 伴随 `Rail` 泛化与作用域边界

- **单槽互斥与共享几何**：同一时刻至多打开一个右侧伴随 `Rail`——打开 `Jobs Rail` 自动关闭 `Diff Review Rail`，反之亦然。两者完全复用 `ShellLayout` 几何：宽屏并排 `380px`（`268px` 侧栏 + `16px` gutter）；`1120×760` 紧凑并排 `360px`（`240px` 侧栏 + `16px` gutter）；宽度低于 `480px` 主阅读轴底线（`SESSION_CHAT_MIN_WIDTH`）时自动降级为右侧 `Overlay`（`380px`、`0px` gutter）。开关属于设备本地布局，不进入 Back/Forward，也不改变当前 Session。
- **作用域显式对比**：
  - `Diff Review Rail` 为 **Worktree 作用域**：同一 Worktree 下切换 Session 保持打开并重绑来源，切至其他 Worktree 时关闭。
  - `Jobs Rail` 为 **Session 作用域**：严格绑定当前 Session 的 `SessionJobsProjection`；切换 Session 时立即切至目标 Session 的作业视图，并**立即取消前一个 Session 上所有活跃的 `job/follow` 流**，避免后台串流或内存滞留。

## 2. 入口、低打扰纪律与 `ToolCall` 内联协同

- **Session Header 入口**：在 `session-header` 动作行提供低存在感 `Jobs` 按钮；仅当 `active_count() > 0` 时附加活跃计数（如 `Jobs (2)`），无活跃作业时显示 `Jobs`。采用中性样式，禁用告警高亮、脉冲动效或自动弹出（遵循「后台运行 ≠ 需要用户立即处理」与 `STA-06`）。
- **源 `ToolCall` 卡片协同（`tool_call.rs`）**：通过 `job_id <-> ToolCallKey` 双向关联（`JobRecordProjection::tool_call` 解析自 `rootCallId` 回退 `callId`），与既有 `ToolCall` 卡片共享同一身份，**零重复卡片**。卡片通过 `summary_for_tool_call` 读取 `JobSummary` 展示实时作业状态（含 `progress` / `detail`），并提供行内动作：
  - `Inspect output`：打开 `Jobs Rail`，展开对应 `job_id` 并启动其输出流；
  - `Stop`：仅在 `status.is_stoppable()`（`Running`）且连接在线时可用，发起 `job/kill`。

## 3. `Jobs Rail` 结构、`LAY-01` 单滚动所有权与按需输出流

- **固定顶栏 + 单一滚动体（`LAY-01`、`LAY-04`、`LAY-05`）**：顶栏固定展示标题 `Jobs`、计数摘要（活跃/总数，及 `job_list_error` 或离线提示）与 `Close` 按钮；主体仅设**唯一一个**纵向 `overflow_y_scroll()` 容器，零嵌套滚动条、零嵌套装饰卡片；全区采用与 `ReviewRail` 一致的紧凑行密度，整区统一切换。
- **行内手风琴与单流约束（`DATA-01`）**：列表按 `SessionJobsProjection::jobs` 确定性顺序平铺（`Running` → `Stopping` → `Offline` → `Unknown` → `Failed` → `Killed` → `Completed`，同级按 `started_at` 降序与 `job_id` 升序）。点击作业行在当前滚动流内直接展开输出面板；**仅在展开时发起 `job/follow`**，折叠该行、展开另一作业、关闭 `Jobs Rail` 或切换 Session 时立即取消（`unfollow_job_output`），保证**每个 Session 至多一个活跃 `job/follow` 流**。展开态由条目自身表面填充（`projected.selection`）与折叠箭头表达，禁用左侧彩条/左边框（`STA-07`）。
- **有界等宽输出区**：在展开区域内以 `tokens.projected.mono_font_size` 与 `tokens.metis.code_surface` 呈现 `JobOutputProjection::chunks`（按 `stdout` / `stderr` / `log` 显式标注通道，不单靠颜色）。客户端尾部缓冲硬上限 **`128 KiB`（`JOB_OUTPUT_BUFFER_BYTES`）**，显式以文字提示前端截断（`is_truncated()` / `truncated_bytes`）、丢帧（`lossy`）、缺口（`gap_detected`）、溢出文件路径（`spill_paths`）与流错误（`error`），重连后按 `next_offset` 续跟并保持稳定元素身份。

## 4. 诚实七态词表、动作与九态声明（`STA-01`、`STA-03`、`STA-04`、`STA-08`、`COPY-03`）

| `JobProjectionStatus` | 非颜色文字标签与展示契约（`STA-08`）                                                                         | `Stop` / `View tool call` 规则                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `Running`             | `Running` + 可选 `progress`，低强调状态文本                                                                  | 在线时允许 `Stop`；有 `tool_call` 时提供 `View tool call`    |
| `Stopping`            | `Stopping`；点击 `Stop` 后立即乐观进入，保留作业与已收输出不清空，待 Host 确认终态（`STA-03`）               | 禁用 `Stop` 防止重复提交；失败未受理则回退并说明原因恢复可用 |
| `Completed`           | `Completed` + **始终呈现 `detail`**（如 `exit code: 0` / 非零退出码），不将结束等同于验证通过                | 终态无 `Stop`；有 `tool_call` 时提供 `View tool call`        |
| `Killed`              | `Killed` + `detail`（如终止原因/信号）                                                                       | 终态无 `Stop`；有 `tool_call` 时提供 `View tool call`        |
| `Failed`              | `Failed` + `detail` 失败摘要，含明确文字线索（无技术码与道歉，`COPY-03`）                                    | 终态无 `Stop`；有 `tool_call` 时提供 `View tool call`        |
| `Unknown`             | `Unknown`；用于 Host 重启后未结算记录或 `job/list` 未同步/中断，**绝不伪造为 `Running`**，附可见文字说明原因 | 禁用 `Stop`；有 `tool_call` 时仍允许 `View tool call`        |
| `Offline`             | `Offline`；Host 断连时保留历史与已有输出，文字说明待重连恢复实时状态（`STA-04`）                             | 禁用 `Stop`；有 `tool_call` 时仍允许 `View tool call`        |

- **溯源跳转**：`View tool call` 调用 `reveal_tool_call` 定位并展开时间线中的源 `ToolCallKey`；无归属/非工具作业（`tool_call == None`）**省略该按钮**。
- **九态检查（`STA-01`）**：`rest` / `hover` / `pressed` / `focus` 继承 `gpui-kit` 与 `projected.ring`；`open` 对应行内手风琴展开态（`aria_expanded`）；`selected` 用 `projected.selection` 表面填充（无左边框，`STA-07`）；`disabled`（如 `Offline`/`Unknown` 下的 `Stop`）与 `readonly`（已终结输出与元数据）视觉可区分且保持 `muted_foreground` 对比度（`STA-02`、`TOK-06`）；`loading` 对应 `Stopping` 与 `following` 等待首帧；`error` 对应 `Failed`、`job_list_error` 与 `output.error`。

## 5. 焦点、`Esc` 恢复与多尺寸/缩放校验

- **非打扰与焦点恢复（`STA-05`、`STA-06`）**：后台作业增减、状态变更或输出流帧到达均不抢走 Composer 草稿、Approval/Question Dock 或 Timeline 的焦点、选区与滚动锚点。当上层 Overlay（如 `Models` `Sheet`）未打开时，按 `Esc`（若焦点在 Composer 内则保持 Composer 焦点不被夺走，与 `ReviewRail` 一致）或点 `Close` 关闭 `Jobs Rail`，并将焦点恢复至其触发源（Session Header `Jobs` 按钮或唤起它的源 `ToolCall` 卡片）。
- **视口、命中与文本缩放（`LAY-03`、`A11Y-01`、`A11Y-03`、`A11Y-04`）**：在 `1440×900`、`1120×760` 及 `125%` / `150%` 文本缩放下，主阅读轴保持 `≥ 480px`、无横向滚动与文字重叠；所有按钮与可展开作业行具备可访问名称且最小命中区 `≥ 24×24`，紧凑宽度或放大字号下动作行自然换行。

## 6. 布局方案权衡与推荐结论

| 维度           | 方向 A：右侧单滚动 `Rail` + 行内手风琴（推荐）          | 方向 B：右侧 `Rail` 上下双分栏（列表 + 底部日志） | 方向 C：右侧独立 `Sheet` / 浮动抽屉                   |
| -------------- | ------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------- |
| `LAY-01` 滚动  | 仅一个 `overflow_y_scroll()`，零嵌套滚动                | 上列表与下日志双滚动区，极易互抢高度与滚轮        | 单滚动可行，但脱离 Layer 2 伴随式检查器几何           |
| 上下文与缩放   | 复用 `ShellLayout` 并排/紧凑/Overlay，1120/150% 稳定    | 760px 高视口或 150% 缩放下上下两栏均被压扁        | 遮罩式覆盖遮挡时间线与源 `ToolCall` 参照              |
| 焦点与流控契约 | 展开即 `job/follow`、折叠即取消，天然保证单流且不抢焦点 | 需额外维护选中态与日志面板生命周期，易出现空面板  | 独立 Overlay 焦点域较重，不符合后台巡检的轻量伴随语义 |

**推荐结论：采用方向 A（右侧单滚动 `Rail` + 行内手风琴）**。它以最小概念增量将 Layer 2 伴随 `Rail` 泛化为互斥双检查器，严格守住 `LAY-01` 单滚动所有权、`STA-06` 不抢焦点与每 Session 单 `job/follow` 流约束，并在 `1440×900`、`1120×760` 与 `150%` 缩放下保持与时间线、源 `ToolCall` 的稳定对照。
