# 外观账本

每次 promote 追加一条：surface、构图、密度、强调手法与证据。

## approval-dock · 2026-11-29

- surface: approval
- 构图: 单块行内：标题、身份、参数、cwd、原因、动作；决定固定在 composer 顶部
- 密度: 高：metadata 字号与紧凑行距，最小窗口和 150% 文本下仍不重叠
- 强调: Allow once 用 primary，Reject 次之；不可用原因用文字说明而非仅置灰
- 证据: docs/design/evidence/approval-dock.json

## tool-call · 2026-11-29

- surface: tool-call
- 构图: 单行摘要 + 单一代码面展开体
- 密度: 高密度；折叠行 24px，正文 8/28px 内边距
- 强调: 状态词右对齐，正文标签分层，颜色只作辅助
- 证据: docs/design/evidence/tool-call.json

## approval-dock · 2026-11-29

- surface: approval
- 构图: 单块行内：标题、身份、参数、Working directory、Reason、Notice、动作；决定固定在 composer 顶部
- 密度: 高：metadata 字号与紧凑行距，最小窗口和 150% 文本下仍不重叠
- 强调: Allow once 用 primary，Reject 次之；Reason / Notice 用文字标签，不只靠置灰
- 证据: docs/design/evidence/approval-dock.json

## approval-dock · 2026-11-29

- surface: approval
- 构图: 单块行内：标题、身份、参数、Working directory、Reason、Notice、动作；决定固定在 composer 顶部
- 密度: 高：metadata 字号与紧凑行距，最小窗口和 150% 文本下仍不重叠
- 强调: Allow once 用 primary，Reject 次之；Reason / Notice 用文字标签；禁用动作保留完整 muted 标签，状态由变暗表面与 Notice 承担
- 证据: docs/design/evidence/approval-dock.json

## approval-dock · 2026-11-29

- surface: approval
- 构图: 单块行内：标题、身份、参数、Working directory、Reason、Notice、动作；决定固定在 composer 顶部
- 密度: 高：metadata 字号与紧凑行距，最小窗口和 150% 文本下仍不重叠
- 强调: Allow once 用 primary，Reject 次之；Reason / Notice 用文字标签；禁用动作保留完整 muted 标签；源链接无箭头，只在 pending/stale 且 Host 可达时出现
- 证据: docs/design/evidence/approval-dock.json

## approval-dock · 2026-11-29

- surface: approval
- 构图: 单块行内：标题、身份、参数、Working directory、Reason、Notice、动作；决定固定在 composer 顶部
- 密度: 高：metadata 字号与紧凑行距，最小窗口和 150% 文本下仍不重叠
- 强调: Allow once 用 primary，Reject 次之；Reason / Notice 用文字标签；禁用动作保留完整 muted 标签；源链接在决策下方、同一右缘，只在 pending/stale 且 Host 可达时出现
- 证据: docs/design/evidence/approval-dock.json

## approval-dock · 2026-11-29

- surface: approval
- 构图: 单块行内：标题、身份、参数、Working directory、Reason、Notice、动作；决定固定在 composer 顶部
- 密度: 高：metadata 字号与紧凑行距；最小窗口与 125%/150% 下 dock 自身不重叠（150% 整窗溢出来自 composer 高度策略）
- 强调: Allow once 用 primary，Reject 次之；Reason / Notice 用文字标签，Notice 为 muted、Reason 为 secondary；禁用动作保留完整 muted 标签；源链接在决策下方、与决策表面同一右缘，只在 pending/stale 且 Host 可达时出现
- 证据: docs/design/evidence/approval-dock.json

## composer · 2026-11-29

- surface: composer
- 构图: composer 按内容贴底：timeline 吸收剩余高度，dock → queue/输入卡片 → stats 页脚；没有固定预留
- 密度: 高：body 按内容取高，上限由 240px timeline 与窗口推导；125%/150% 随内容增长、不裁切
- 强调: Allow once 为 primary；输入卡片是唯一输入表面；stats 为固定页脚、命中高度 24px；长 queue 只滚动 body
- 证据: docs/design/evidence/composer.json

## workbench-shell · 2026-11-30

- surface: workbench
- 构图: 800px 文档流 + 运行中 Turn 卡; Diff 为 380px 右侧 review rail
- 密度: 中高: 主列 800px 居中, card header 38px, composer 贴底; 1120x760 与 150% 下不越界
- 强调: Mark reviewed 用 primary, Send feedback 次之; 运行中 Turn 以卡片头状态词区分, 历史保持文档流
- 证据: docs/design/evidence/workbench-shell.json

## workbench-shell · 2026-11-30

- surface: workbench
- 构图: 800px 文档流 + 运行中 Turn 卡; Diff 为 380px 右侧 review rail
- 密度: 中高: 主列 800px 居中, card header 38px, composer 贴底; 1120x760 与 150% 下不越界
- 强调: Mark reviewed 用 primary, Send feedback 次之; 运行中 Turn 以卡片头状态词区分, 历史保持文档流
- 证据: docs/design/evidence/workbench-shell.json

## workbench-shell · 2026-11-30

- surface: workbench
- 构图: 800px 文档流 + 运行中 Turn 卡; Diff 为 380px 右侧 review rail
- 密度: 中高: 主列 800px 居中, card header 38px, composer 贴底; 1120x760 与 150% 下不越界
- 强调: Mark reviewed 用 primary, Send feedback 次之; 运行中 Turn 以卡片头状态词区分, 历史保持文档流
- 证据: docs/design/evidence/workbench-shell.json
