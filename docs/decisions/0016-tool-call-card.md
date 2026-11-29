# 0016. tool-call 卡采用紧凑状态行

- 状态：提议
- 日期：2026-11-29

## 背景

tool-call 卡是 timeline 里一次调用的唯一记录。PR-6 用它作为设计证据闭环的
第二个 surface，目的不是再做一个界面，而是证明 `status → new → capture →
check → packet → promote` 对审批 dock 之外的面同样可用。

试点前的卡只有一行 `▸ read_file /workspace/a/long/path.rs`：pending 与
offline 完全相同，decided 只追加 `Running`，审批结论只存在于底部 dock。
dock 在决定后消失，长对话里被滚出视口后，transcript 无法回答「这次调用为什么
被批准、从哪个目录执行」。参数、cwd 与原因也只在未决状态下出现。

## 决策

采用方向 A：**紧凑状态行**。折叠行保持单行，标题、参数预览与状态词共用一行，
状态右对齐；展开体是一个代码面，按 `Arguments → Working directory → Reason
→ Notice → Output` 分层。

1. **状态词是文字**：pending / submitting / stale / offline / approved /
   rejected 各有固定词汇；执行态作为次要 detail（`Approved · running`）。
   状态颜色只是辅助，颜色缺失不影响理解（STA-08）。
2. **完整记录**：四个状态的展开体都保留参数、工作目录与原因。决定后 dock
   消失，卡必须能独立回答调用身份与理由；已拒绝的调用同样保留上下文。
3. **终态文案诚实**：stale 与 rejected 的 Output 写 `Not run.`；只有
   pending / offline / submitting 写 `Not run yet.`。过期说明单独成为
   `Notice` 小节，不紧贴 Reason。
4. **对齐是结构**：折叠箭头占固定宽度列，正文与摘要文字共用同一左缘；125% /
   150% 下仍对齐。
5. **离线只有一种说法**：状态、Notice 与 dock 都使用复数
   `decisions unavailable`；session header 的 `Host actions unavailable`
   属于更上层，保留原样。

维护者原话（`pick.json` 记录）：

> 密度和使用体验优先

## 备选方案

- **B 两行身份卡**：第一行标题 + 状态，第二行参数 + cwd。标题与状态更近，但
  每个调用固定多占一行；在 tool call 密集的 timeline 里密度代价过高。
- **C 状态轨**：左侧文字状态轨，右侧内容。状态最先被读到，但每行让出 96px，
  状态词与 `Working directory` 都会换行；维护者选择了密度更高的 A。
- **只改 dock，不改卡**：决定后仍无法从 transcript 回读结论，问题没有解决。

B 与 C 的实现留在 git 历史（`0389e1c`），工作树只保留 A。

## 后果

正向：

- 折叠行自身携带状态，扫描 timeline 不再依赖底部 dock。
- decided / stale / offline 的展开体是完整记录，dock 消失后仍可回读。
- `design check --run` 的窗口、命中区域、文本缩放与状态区分门对非审批 surface
  复用；pick 以 run slug 作为 surface 根，不再写死 approval-dock。
- 入口 skill 不需要为第二个 surface 增加特例。

已知不足（隔离评审 `review.json` 记录，未在本轮修改）：

- dock 在 stale / offline 下仍把说明紧贴 Reason，没有 `Notice` 标签；同一句
  在卡与 dock 的呈现方式不同。
- dock 仍写 `cwd`，卡写 `Working directory`；两个 surface 的标签尚未统一。
- session header 的 `Host actions unavailable` 与卡/notice 的 `decisions
  unavailable` 名词范围不同，属于 header surface。
- 评审未覆盖：hover/focus、aria 顺序、真实长输出、light 主题、Rejected /
  Failed、最小窗口与文本缩放组合、减少动效。

## 证据

- 运行摘要：[`docs/design/evidence/tool-call.json`](../design/evidence/tool-call.json)
- golden：`docs/design/evidence/golden/tool-call/`（四状态截图、元素树、bounds）
- pick / review / polish log：`target/design/runs/tool-call/`（运行态，不入库）
- 账本：[`docs/design/ledger.md`](../design/ledger.md)
