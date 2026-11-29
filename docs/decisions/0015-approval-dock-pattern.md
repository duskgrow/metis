# 0015. 审批 dock 采用紧凑行内方向

- 状态：提议
- 日期：2026-11-29

## 背景

审批 dock 是 Session 里唯一阻止执行继续的界面。PR-4 把它作为设计证据闭环的
第一个试点：先出三个真方向，由维护者看图选择，再采集四状态、跑结构门、隔离
评审、promote 成 golden 与账本。

试点前的 dock 层级扁平，stale 只把按钮置灰而不解释原因；offline fixture 甚至
不含待审批调用，因此「断线时 dock 长什么样」没有证据。维护者还指出：上下文
很长或待审批内容在屏外时，无法确认是否仍在阻塞，而且需要滚动才能审批。

## 决策

采用方向 A：**紧凑行内**。保留原来的单块布局与高密度，并补两条布局契约：

1. **决定面固定**：dock 在 composer 顶部，不随内容滚动；只有 composer body
   （queue、编辑器、stats）滚动。queue 再长也不会把决定推出视口。
2. **查看可逆**：`View tool call` 把 timeline 滚到源调用并展开、聚焦；dock 保持
   可见和可操作，决定不要求先滚回去。

同时把 `stale` 纳入决定面（`decision_surface`）：过期调用继续显示 dock，动作
禁用，并用一句话说明「Host 不再接受决定」。offline 同理，fixture 保留待审批
调用。理由来自规则 STA-04 与维护者的四状态要求。

维护者原话（`pick.json` 记录）：

> A 和 B 我在做抉择，A 的好处是信息密度高，B 的好处是决策迅速，C 不考虑，
> 因为审批并不是一定的重点，我们后续可能会考虑一个权限 scope，能够让模型在
> 特定条件下不阻塞地跑，这样人才不会成为瓶颈。
>
> A 的坏处可能就是当上下文过长或者说需要审批的内容不在屏幕中，被后续的内容
> 遮挡的时候，我们无法知道是否还在阻塞等待我们审批，以及审批的时候还需要用
> 滚轮调整内容到上面去审批，除了这个，我认为 A 是更好的。

## 备选方案

- **B 决策卡**：身份 → 原因 → 分隔动作栏，层级更清楚，但多占约 30px 高度，
  把输入区继续往下推；在「审批不是常态」的前提下不划算。
- **C 分栏决策轨**：左文右轨，纵向全宽动作。决定区最稳定，但左栏变窄、纵向
  两键更慢，且右轨的表面权重过高；维护者明确不考虑。
- **timeline 内联审批卡**：审批会随内容滚走，正是本轮要消除的问题。

B 与 C 的实现保留在 git 历史（`3066b4b` 与之前的提交），工作树只保留 A。

## 后果

正向：

- 审批信息密度不变，queue 增长与 timeline 滚动都不再遮住决定。
- stale / offline 从「灰按钮」变成「可见的调用 + 原因」，状态可被文字理解。
- 四状态、最小窗口、125% / 150% 文本都有可执行断言；`design check --run`
  在没有 golden 时也能校验捕获、pick、before/after 与结构门。

已知不足（2026-11-29 复评记录）：

- 禁用原因与 reason 已有 `Notice:` / `Reason:` 标签，但仍与正文同色；层级继续
  由字体与位置承担。
- 层级仍扁平：身份、参数、cwd 与 reason 同一字号，`Allow once` 是唯一强元素；
  复评将其列为 major。方向 A 以密度为先，改层级会把 dock 推高。
- 动作簇的按钮边界已对齐；`View tool call` 的 ghost 内边距让可见文字比决策
  按钮右缘内缩约 10px。
- 复评所说的「阅读顺序（决策先于身份）」来自按 bounds 排序的 `elements.json`，
  不是辅助技术的树序；dock 的构造顺序是文本列在前、动作组在后。真实屏幕
  阅读器顺序未验证，不按缺陷处理。

权限 scope 是后续产品方向：当规则可以自动放行时，dock 不出现，本轮不实现。

2026-11-29 更新：dock 与 tool-call 卡统一 `Working directory` / `Reason` /
`Notice` 三个词，并重采四状态、最小窗口与 125% / 150%。隔离评审复评：
hierarchy 3 / density 4 / alignment 4 / states 4 / copy 3 / a11y 3。header
150% 溢出已由 `2f6e01f` 修复：header 高度随 text scale 缩放，文本缩放测试
断言 connection 仍在 header 内。阅读顺序仍是未修项。

2026-11-29 更新（`59501ac`）：禁用决策标签不再跟随组件库的 50% 淡化，
stale / offline 下保留完整 `muted_foreground`（约 2.3–2.4:1 → ≥4.2:1）；
禁用状态由变暗的表面与 `Notice:` 承担。重采并再次隔离评审：hierarchy 3 /
density 4 / alignment 3 / states 4 / copy 3 / a11y 4（a11y +1，alignment −1：
新评审更看重 `View tool call` 与决策按钮脱开）。源链接箭头与动作簇对齐仍未修。

2026-11-29 更新（`af21d9d`）：`View tool call` 去掉下拉箭头，并且只在
pending / stale 且 Host 可达时出现；offline 与 submitting 保留记录和禁用决策，
不再混入一个看似可用的导航动作。重采并隔离评审：hierarchy 3 / density 4 /
alignment 3 / states 4 / copy 4 / a11y 4（copy +1，箭头误读消失）。

2026-11-29 更新（`9622397`）：`View tool call` 移入动作列、放在决策按钮下方，
三个动作共享同一条右缘；源链接在 offline 消失时，决策按钮位置不变。重采并
隔离评审：hierarchy 3 / density 4 / alignment 4 / states 4 / copy 4 / a11y 4。
剩余：层级扁平（major）、Notice 与 reason 同色、ghost 文字内缩 10px。

## 证据

- 运行摘要：[`docs/design/evidence/approval-dock.json`](../design/evidence/approval-dock.json)
- golden：`docs/design/evidence/golden/approval-dock/`（四状态截图、元素树、bounds）
- pick / review / polish log：`target/design/runs/approval-dock/`（运行态，不入库）
- 账本：[`docs/design/ledger.md`](../design/ledger.md)
