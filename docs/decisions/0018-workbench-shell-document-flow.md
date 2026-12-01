# 0018. workbench-shell 采用文档流骨架 + 运行中 Turn 卡

- 状态：提议
- 日期：2026-11-30

## 背景

`workbench-shell` 是工作台外壳的第一次完整设计 run。现状问题不是配色，而是
信息架构和构图：侧栏顶部是调试式路径表单，header 把标题、上下文、连接状态与
主题开关放在同一权重，时间线平铺 `User / Model / Tool`，Diff 整页替换 Session
导致 chat 上下文消失。

第一轮与第二轮的竞品调研（dsh、Claude、Codex、Orca、Herdr、Linear）给出了两
个方向：Linear 的安静文档流与键盘模型，dsh 的 Turn / Process 信息流整理；
Codex 与 Claude 的真实截图证明 chat 与 review 并排比整页替换更可用。由此形成
三个真实变体：

- **A 文档流**：800px 居中阅读轴，Turn 靠字号、间距与时间戳分层，review rail
  按需打开为 380px 右侧列。
- **B 过程卡**：主列占满可用宽度，每个 Turn 是一张带状态头的表面卡片。
- **C 审查优先**：review 时 chat 约 60% + rail 约 40%，rail 520px。

三个方向的 pending 截图感知哈希距离为 a-b 67 / a-c 62 / b-c 41（门槛 16）。
维护者的原话（`pick.json` 记录）：

> 按 A 的骨架 + 运行中 Turn 卡做

维护者同时明确：A 与 B 都不是完整答案，历史需要 A 的阅读性，运行中的 Turn
需要 B 的可扫描性；C 只是更宽的 rail，不是独立方向。

## 决策

采用 **A 的文档流骨架 + B 的运行中 Turn 卡**，Diff 以右侧 review rail 出现。

1. **历史是文档**：Session 主列保持 800px 定宽居中；Turn 边界由时间戳、间距、
   标题与过程行表达，不给每个历史 Turn 套卡片。这样长会话仍是一篇可读的记录，
   也符合 Linear / dsh 的安静感。
2. **当前 Turn 是有界表面**：只有正在运行、等待审批、审批过期或 Host 离线时，
   当前 Turn 才呈现为一张卡片；卡片头显示 `Turn 1 · Process` 与 Host 状态
   （`Waiting for approval · 3 steps` / `Working · 3 steps` /
   `Approval expired · 3 steps` / `Host offline · 3 steps`）。Turn 结束后卡片
   消失，内容回到文档流。
3. **Diff 是 rail，不是页面**：rail 宽 380px，从 Session header 的 Diff 入口
   打开；chat 与 review 并排，关闭 rail 后恢复来源 Session 的草稿、选区、滚动
   与 Diff 入口焦点。rail 属于 Worktree，Session 只是来源；开关与宽度是设备
   本地布局偏好。
4. **rail 的主动作是 `Mark reviewed`**：`Send feedback` 为次要动作；rail 外边界
   使用 `projected.border`，内部行分隔继续用 `border_subtle`。评审前把两个动作
   从同权重改为 primary / secondary，并把外边界从几乎不可见的
   `border_subtle` 提升到 `projected.border`。
5. **键盘优先**：文档流比「每轮卡片」少一层焦点容器；`J/K` 在 Turn 之间移动，
   不进入每张卡的容器。rail 打开不抢 Composer 焦点，`Esc` 分层关闭并恢复入口
   焦点。
6. **LAY-04 例外**：运行中 Turn 卡是当前 Turn 的唯一分组表面，卡内至多有一个
   tool 表面。该例外只覆盖运行中 Turn；Turn 结束后卡片消失。若未来 Turn IA
   需要嵌套多层表面，必须重新裁决，不能沿用本例外。

pick 的度量状态：`design pick` 当前度量 `variants/<v>/pending`，因此 `pick.json`
的距离来自 pending；维护者实际是在三张 review 截图上做出选择的。工具已加入
`--state`，后续 run 应从决策表面（如 review）度量；本 run 保留 pending 度量并
在 ADR 里记录这一偏差，不用新截图替代旧证据。

`design-probe` 里的运行中卡片是生产 Turn IA 的近似：fixture 只有一个 Turn，
所以整条时间线就是当前 Turn；生产实现必须先按 Turn 分组，再只给当前 Turn 套
卡片。折叠后 probe 不再保留 A/B/C 变体分支。

## 备选方案

- **纯 B 每轮过程卡**：状态与时长最易扫视，但 20–30 轮后是一墙边框，工具卡嵌
  在卡片内形成嵌套容器，焦点容器数量也随之上升；与 Linear / dsh 的阅读目标
  冲突。保留其「当前 Turn 卡片」部分，拒绝其「历史每轮卡片」部分。
- **纯 A 无卡片**：最安静，但运行中 Turn 的状态、步骤与审批归属只能靠 header
  和时间戳推断；维护者明确要求补上运行中卡片。
- **C 审查优先分栏**：rail 520px 挤压 chat，min-window 下更难满足 chat 可读
  宽度；它没有改变信息架构，只是密度变体，未选。

## 后果

正向：

- 1440×900 pending 下主列 800px、卡片与 composer 同宽对齐；1120×760 仍显示
  Turn 头、时间线、审批 dock、composer 与 stats。
- 125% / 150% 文本下卡片头、审批动作与 composer 都不越界；150% 下主列仍为
  800px，时间线按 tail-follow 滚动。
- 四个必需状态仅靠文字即可区分：`Waiting for approval`、`Working` +
  `Approved · running`、`Approval expired` + 过期说明、`Host offline` +
  `Offline · decisions unavailable`。
- review rail 与 chat 并排，`Mark reviewed` 是唯一填充动作，文件计数与 diff
  头一致（`+2 −1` / `+1 −0`）。

已知不足（2026-11-30 隔离评审，5 条 findings）：

- **侧栏顶部仍是调试表单**：`Project folder on this Host` + 绝对路径输入 +
  禁用 `Open Project` 占 122px，排在项目树之前；没有 Session 搜索入口。属于
  Navigation 组件，不在本 run 的 shell 范围。
- **运行中卡片边界太弱**：边框对页面 1.68:1、`popover` 填充 1.13:1，100% 下
  正文边界几乎不可见。需要 token 级决定（新增 Turn surface 边界语义色，或加强
  `projected.border`），不在本次 collapse 内解决。
- **rail 文件列表只是展示行**：没有 A/M/R 状态、逐文件 reviewed、选中行或行内
  评论入口；`Mark reviewed` 只能全局执行。rail 目前是审查的静态外壳。
- **review 状态失去阅读留白**：rail 打开后 chat 变 790px，审批按钮与 composer
  距 rail 边界只有 1–2px；需要在生产实现里加 rail 侧 gutter，或让 rail 在窄窗
  口覆盖而非挤压。
- **150% 下用户消息在视口外**：卡片的 tail-follow 让首条用户消息滚出视口，
  评审记录为「用户消息消失」；这是滚动锚定行为，不是内容删除。生产 Turn IA
  后卡片头也在同一条滚动行内，长 Turn 或审批 dock 挤压视口时卡头会与用户
  消息一起滚出；时间线滚动条在内容溢出时还会压住卡片右缘（150% 下卡片填充
  止于 x=1237）。固定卡头、持久状态条或滚动条 gutter 需要新的设计裁决，不在
  本 run 内解决。
- 其他未验证：light theme、rail 在 1120×760 / 125% / 150% 下的换行、键盘焦点
  环与 `J/K/N/P/R/C`、真实流式输出与长 queue、混合中英文 copy 的产品级裁决。
- **rail 未进入 golden 的 required states**：本 run 的 required states 在 rail
  决策前固定为四个审批状态；`review` 只是额外采集（target），没有进 golden，
  也没有 min-window / 125% / 150% 的 rail 采集。下一次 rail 接线 run 必须把
  `review` 纳入 required states 与这些门，并解决 1120 宽度下
  `1120 − 268 − 380 = 472px` 的 chat 低于 480 目标的问题。
- **pick 度量在 pending**：工具当时只度量 pending；维护者在 review 截图上选择。
  `design pick --state` 已加入，下一次 run 直接从决策表面度量。
- **fixture 只有一个 Turn**：原 run 没有历史文档流与「Turn 结束后卡片折回
  文档」的截图证据；生产 Turn IA 已补 `post-turn` probe 状态并重采 2+ Turn
  的 post-turn 状态（运行态在 `target/`，不入库），golden 仍保留本 run 的
  设计裁决。
- **rail 数据是 probe fixture**：文件列表、`+2 −1` / `+1 −0` 与 `Worktree · 2
  files` 都是硬编码；生产必须从 `DiffState` 派生，避免与真实 patch 漂移。
- **变体采集路径已折叠**：`design capture --variant` 在下一轮变体代码加入前
  不可用；这是 collapse 的预期状态，不是工具回归。

## 下一步

1. **生产 Turn IA**（已完成 2026-12-01）：按 Turn 分组 timeline，只给当前 Turn 套卡片；卡片头读取
   Host 状态与步骤数，Turn 结束后折叠回文档流。验收：active Turn 测试 + 四个
   必需状态复采。
2. **rail 接线**：Diff 入口打开 rail、`Esc` 关闭并恢复焦点/草稿/滚动；补 rail
   侧 gutter 与 1120×760 / 125% / 150% 的 rail 采集，并把 `review` 纳入 required
   states，解决窄窗口下 chat 低于 480px 的问题。
3. **review 动作**：逐文件 reviewed 状态与选中行、行内评论入口、全局
   `Mark reviewed` 的语义；之后再做 Subagent 与 Editor。
4. **边界 token 裁决**：为 Turn surface 决定语义边界色；优先加强
   `projected.border` 或新增 `turn_surface_border`，不在组件里写裸颜色。
5. **Navigation 重做**：把调试路径表单移出首屏，补 Session 搜索与 Host /
   Project / Session 的导航层级。
6. **语言一致性**：确定产品 UI 语言（当前 chrome 英文、内容中文），在同一轮
   里统一 rail、header、stats 与 composer。

## 证据

- 运行摘要：[`docs/design/evidence/workbench-shell.json`](../design/evidence/workbench-shell.json)
- golden：`docs/design/evidence/golden/workbench-shell/`（pending / decided / stale / offline）
- pick / review / polish log：`target/design/runs/workbench-shell/`（运行态，不入库）
- 账本：[`docs/design/ledger.md`](../design/ledger.md)
- 调研：[第一轮](../research/agent-workbench-survey.md)、
  [第二轮](../research/agent-workbench-survey-round2.md)
