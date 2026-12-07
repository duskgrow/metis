# slash-commands（Composer 斜杠命令补全与时间线命令节点）设计简报

- surface: `workbench`
- kind: `pattern`（新模式：Composer `/` 命令发现与参数提示浮层 + 时间线独立 `Command` 节点）
- slug: `slash-commands`
- 范围边界：对接 Host 级/Session 级 `commands/list`（含 `commands/changed` 热刷新）、`commands/execute`（含进行中取消）与持久 `command/run` / `command/done` 投影；本简报不实现 `@` 文件引用、附件上传或参数枚举值补全，但预留统一触发器与浮层骨架以对齐后续 `@` 补全。
- required states：`catalog-loading`、`catalog-ready`、`catalog-empty-match`、`catalog-failed`、`catalog-unsupported`、`command-running`、`command-success`（单行与多行可折叠输出）、`command-error`、`offline`；次态校验：`1120×760` 最小窗口、`125%` / `150%` 文本缩放、`light` / `dark` 主题。

## 权威与正本裁决（`PROC-08`）

本简报以 `docs/workbench-experience.md`、`docs/workbench-component-contracts.md`、`docs/architecture.md`（本地安全边界）、ADR 0006 与 `docs/design/catalog.toml` 为正本；组件只通过 `gpui-kit` 公开表面构建，样式只读 `tokens.metis.*` 与 `tokens.projected.*`（`TOK-01..04`），密度沿用所属 Composer / Timeline surface（`LAY-05`），不针对单控件独立切换密度。

- **容器裁决**：
  - `/` 命令补全采用锚定于 Composer 输入区上方的轻量非阻塞 `Popover`（单一内部滚动所有者 `LAY-01`、零嵌套卡片 `LAY-04`），不遮挡时间线主阅读轴；触发段解析与浮层列表骨架预留给后续 `@` 文件引用补全复用，避免建设两套平行浮层。
  - 时间线命令执行记录以独立 `TimelineItem::Command` 节点按 `anchor_seq` 交错呈现于主时间线，位于对话 `Turn` 边界之外（绝不改写 `TurnSpan` 或并入 `ActiveTurn` 卡片），在结构与视觉上明确区别于 `User` 气泡、`Model` 正文与 `Tool` 卡片。
- **语言裁决（`COPY-02`）**：本 surface chrome 沿用 Composer 与 Timeline 一致的英文动作标签（对象 + 动词，`COPY-01`，如 `Run command`、`Cancel command`、`Retry loading commands`、`Show output`、`Hide output`，禁用 `OK` / `Yes`）；常规命令直接执行不加省略号，会打开高风险权限确认 `Dialog` 的入口遵从 `COPY-04`；单条 UI 文案不混排中英，Host 返回的命令 `name`、`description`、`input.hint` 与输出文本作为协议数据原样展示。

## 1. Composer `/` 命令发现、补全与提交路由

- **触发与过滤**：仅当草稿首段以 `/` 开头且光标位于命令名段（`/` 之后至首个空白符之前）时激活补全 `Popover`。过滤按命令名与描述进行不区分大小写匹配（前缀命中优先于子串命中，同优先级保持 Host 目录原序）；每行展示等宽 `/name`、可选参数占位提示 `input.hint`（低对比次级文本）与单行 `description`。
- **键盘导航与焦点（`STA-05`、`STA-06`、`A11Y-02`）**：
  - 浮层打开期间键盘焦点始终停留在 Composer `Textarea`，不抢走光标与选区（`STA-06`）。
  - `Up` / `Down` 在候选列表间循环移动当前选中项（以 `projected.selection` 表面填充表达，禁用左侧彩条/左边框，`STA-07`）。
  - `Tab` 将当前高亮命令填入草稿为 `/name `（保留或便于用户继续键入参数）；`Enter` 在浮层展开且命令名尚未完整匹配时先补全选中项，若命令已完整匹配且无需额外参数提示（或再次按 `Enter`）则直接提交执行。
  - `Escape` 仅关闭补全浮层，保留当前草稿且焦点不离开 Composer 输入框（`STA-05`），不穿透关闭底层 `ReviewRail` / `JobsRail`。
- **目录异常与降级态**：
  - `Loading`：首次加载未就绪时在浮层展示只读加载行；刷新中若存在缓存目录则继续展示缓存列表（`STA-03`）。
  - `Failed`：保留已缓存目录（若有），行内说明加载失败原因并提供 `Retry loading commands`（`COPY-01`、`COPY-03`），不阻塞用户手工输入并提交 `/command`。
  - `Unsupported`：Host 未暴露 `commands/list` 时静默隐藏补全浮层，不展示空壳或伪造命令列表。
  - `Offline`：保留草稿可编辑，禁用命令提交并明确说明需待 Host 重连后执行（`STA-04`）。
  - `EmptyMatch`：键入 `/` 后无目录项匹配时展示只读空匹配提示，不锁定输入框，用户可继续修改或直接提交由 Host 裁决。
- **独立于模型选择的提交路由与草稿保留**：
  - 行首以 `/` 开头的提交走 `SessionIntent::ExecuteSlashCommand`（底层 `commands/execute`），**完全独立于模型目录就绪与当前模型选择**——即使当前 Session 未选择模型或模型目录不可用，只要在线且快照就绪仍可执行斜杠命令。
  - 仅在 Host 结算为 `MatchedSuccess`（且草稿未被用户进一步修改）时清空本次提交的草稿；结算为 `MatchedError`、`NotMatched`、`Cancelled` 或 `TransportError` 时**完整保留草稿**，并在 Composer 行内以非颜色线索说明原因与恢复路径（`COPY-03`、`STA-08`），绝不静默吞错或伪造本地执行记录。
  - 进行中的本地命令以 `(request_id, line)` 追踪并暴露 `Cancel command`（`SessionIntent::CancelSlashCommand`），阻止重复提交同一请求（`STA-03`）；异步完成回调不抢走用户已移动的焦点或新草稿（`STA-06`）。
- **与后续 `@` 文件引用补全的对齐**：触发段解析器与补全浮层共享同一锚点几何、键盘协议（`Up`/`Down`/`Tab`/`Enter`/`Escape`）、单滚动容器（`LAY-01`）、最小命中区（`≥ 24×24`，`A11Y-03`）与无抢焦点契约，后续 `@` 文件引用直接复用同一浮层框架。

## 2. 时间线独立 `Command` 节点、`/permission` 降噪与安全诚实边界

- **独立于对话 Turn 的 `Command` 节点**：
  - 由 Host 持久 `command/run` / `command/done` 驱动，按 `anchor_seq` 交错投影为 `TimelineItem::Command(CommandProjection)`，与 `User`、`Model`、`Tool` 并列但**绝不进入任何 `TurnSpan` 或 `ActiveTurn` 卡片**（跨 Turn 边界落于对应时间位置；在某个 Turn 进行中触发的命令落于该 Turn 之后以保持 Turn 连续性与稳定行身份 `DATA-01`）。
  - 视觉上采用紧凑全宽轻量命令条（中性底色、等宽 `/name args` 标题与非颜色状态文字/图标），避免与右对齐 `User` 气泡、无边框 `Model` 正文或带审批轴/工作目录的 `Tool` 卡片混淆，且不套多层嵌套卡片（`LAY-04`）。
  - 生命周期三态：
    - `Running`：展示 `/name args` 与非颜色 `Running` 状态，保留命令上下文（`STA-03`、`STA-08`）。
    - `Success`：展示 `/name args` 与非颜色 `Done` 状态；单行短输出直接行内显示，多行或超长输出提供可聚焦折叠区（默认收起，`Show output` / `Hide output`，复用 `Disclosure` 语义），无文本输出时仅展示紧凑完成行。
    - `Error`：展示 `/name args`、非颜色 `Failed` 标识与默认展开的有界错误正文（`STA-08`、`COPY-03`）。
- **`/permission` 降噪规则（对齐 `dsh-client-ui-chat`）**：
  - 权限预设选择器在切换预设时底层经 `/permission <preset>` 执行，结果已由工具栏权限选择器实时呈现。为避免时间线被常规权限切换刷屏，投影层执行如下确定性过滤：
    1. 当 `name == "permission"`、带有非空参数（`args` 非空，即预设切换命令）且状态**非 `Error`**（`Running` 或 `Success`）时，从时间线隐藏该条 `Command` 节点；
    2. 当用户执行**无参 `/permission`**（查询当前权限预设，`args == None`）时，**保留显示**其运行与返回文本；
    3. 当任意 `/permission` 命令结算为 **`Error`**（无论是否带参，例如 `/permission invalid-preset`）时，**始终保留显示**，确保错误可观察且可追责。
- **`/permission danger-full-access` 路由与安全诚实边界**：
  - 用户在 Composer 手动提交 `/permission <preset>` 且目标属于需显式风险确认的预设（`danger-full-access` 或当前目录启用的动态 `auto`）时，Workbench 拦截直发并复用既有权限预设高风险确认 `Dialog`（`Workbench::request_session_permission_preset`），遵循体验正本「按钮、菜单、命令入口共享动作语义」；未确认前不派发命令，取消后焦点回到 Composer 并保留草稿。
  - 对 Host 或插件提供的其他自定义命令，客户端不虚构本地权限判定，也不改写命令参数；执行结果、权限拦截与错误文案均以 Host 权威返回为准。

## 3. 状态矩阵与九态检查（`STA-01..08`、`COPY-01..04`）

| 业务状态             | 呈现与交互契约                                                                                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `CatalogLoading`     | 首次读取 `commands/list` 展示只读加载提示；刷新且有缓存时保留缓存项不空白（`STA-03`）。                                                        |
| `CatalogReady`       | `/` 触发浮层列出过滤后的命令（`/name` + 可选 `input.hint` + `description`），键盘与点击均可补全或提交。                                        |
| `CatalogEmptyMatch`  | 输入未命中任何目录项时显示只读空匹配说明，不阻塞修改或直接提交给 Host 裁决。                                                                   |
| `CatalogFailed`      | 保留缓存列表（若有），行内以非颜色线索说明原因并提供 `Retry loading commands`（`COPY-01`、`COPY-03`）。                                        |
| `CatalogUnsupported` | Host 不支持 `commands/list` 时静默隐藏补全浮层，不显示假列表或报错。                                                                           |
| `Offline`            | 保留草稿编辑与已有时间线命令记录，禁用命令执行/取消并说明需待 Host 重连（`STA-04`）。                                                          |
| `CommandRunning`     | 时间线命令条展示 `/name args` 与非颜色 `Running` 线索；Composer 保留进行中条目并允许 `Cancel command`（`STA-03`、`STA-08`）。                  |
| `CommandSuccess`     | 结算成功后清空未改动的原草稿；时间线命令条展示 `Done` 与单行输出或默认折叠的多行输出（`Show output` / `Hide output`）。                        |
| `CommandError`       | 保留草稿并在 Composer 行内说明原因与恢复路径（`MatchedError` / `NotMatched` / `Cancelled` / `TransportError`）；持久错误在时间线默认展开展示。 |

- 九态声明（`STA-01`）：`rest` / `hover` / `pressed` 继承 `gpui-kit` 列表项与 `Disclosure` 控件；`open` 对应补全 `Popover` 展开态与多行输出展开态；`focus` 使用 `projected.ring` 焦点环（浮层开启时输入焦点留在 Composer，折叠输出按钮独立可聚焦，`STA-05`）；`selected` 使用 `projected.selection` 表面填充（无左边框，`STA-07`）；`disabled`（`Offline` 提交与不可用取消）与 `readonly`（`CatalogLoading` / `CatalogEmptyMatch` 状态行、只读命令输出）视觉与可交互性明确区分（`STA-02`、`TOK-06`）；`loading` 对应 `CatalogLoading` 与 `CommandRunning`；`error` 对应 `CatalogFailed`、`CommandError` 及未匹配/传输失败行内反馈。
- 无障碍与缩放（`LAY-03`、`A11Y-01..04`）：所有可交互行、重试、取消与折叠按钮具可访问名称且命中区 `≥ 24×24`；在 `1120×760` 最小窗口与 `125%` / `150%` 文本缩放下，命令名、参数提示与输出长行正确截断或换行，不横向溢出、不遮挡主发送操作。

## 4. 方案权衡与推荐结论

| 维度           | 方向 A：Composer `/` 浮层 + 时间线独立 `Command` 节点（推荐） | 方向 B：全局居中命令面板 `Dialog` + Toast 提示 | 方向 C：将命令与结果伪装为 `User` / `Model` 对话消息 |
| -------------- | ------------------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------- |
| 心智与空间连续 | 与输入草稿同源，不离手完成发现、填参、执行与回看              | 模态遮罩打断对话阅读，Toast 易消逝难查长输出   | 污染对话上下文与 Turn 计数，误导用户以为发送给了模型 |
| 历史与错误诚实 | 持久 `Command` 节点独立于 Turn，多行输出可折叠、错误可追溯    | 刷新或切换 Session 后丢失历史命令执行记录      | 无法区分协议命令失败与模型回复，破坏三通道结构       |
| 未来扩展性     | 触发器与浮层框架直接对齐后续 `@` 文件引用补全                 | 无法与输入行内 `@` 文件引用共用交互语法        | 随命令类型增多需不断在气泡中打补丁                   |

**推荐结论：采用方向 A（Composer `/` 补全 `Popover` + 时间线独立 `Command` 节点）**。它在保持主阅读轴零遮挡与零嵌套卡片（`LAY-04`）的前提下，完整承接 Host 命令目录、独立于模型的执行路由、多行输出折叠与 `/permission` 降噪及高风险确认边界，并为后续 `@` 文件引用补全奠定统一浮层语法。
