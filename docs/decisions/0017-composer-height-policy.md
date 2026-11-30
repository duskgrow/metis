# 0017. composer 采用内容定高

- 状态：提议
- 日期：2026-11-29

## 背景

composer 的高度原来按状态取固定常量：default 192、有待审批调用 320、有 queue
384，绝对定位在窗口底部，内部 body 顶部对齐。两处实测问题：

1. **死带**：1440×900 pending 下区域从 580 到 900，内容到 808 就结束，stats 与
   窗口底之间空出 92px，timeline 被无谓缩短。
2. **150% 裁切**：内容需要约 331px，区域仍是 320；stats 的布局位置到 911，
   超出的部分被 `overflow_hidden` 裁掉，一个像素也没画出来。

维护者的要求是：决定后输入区仍贴底、会话内容不被动态高度打乱；方向由三个真
变体选。变体采集的感知哈希距离 a-b 53 / a-c 24 / b-c 33（门槛 16）。

维护者原话（`pick.json` 记录）：

> 按B
>
> 按我的感觉是，B会好一点，这样是动态的，但是这个动态是否会影响会话内容的显示？
> 这里如何优雅决策？

## 决策

采用方向 B：**内容定高**。

1. Session 主区改为 flex 列：timeline `flex_1`，composer 按内容取高并贴窗口底；
   固定高度常量删除。
2. composer body 的上限由窗口推导：`viewport − header − 240px timeline −
   chrome`，再与 384px 上限取小；chrome 按有无 dock 分别估算。长 queue 只滚动
   body，不会把 timeline 挤到不可读。
3. stats 从滚动 body 移到 body 之外，作为 composer 的固定页脚；长 queue 或长
   反馈不会把 stats 推出视口。
4. timeline 继续使用 `MessageScroller` 的 tail-follow：dock 出现/消失改变
   composer 高度时，停在尾部的阅读位置仍锚在尾部；停在历史位置时只改变可视
   高度，不移动内容。新增 `composer_shrink_keeps_the_timeline_tail_anchored`
   断言 dock 消失后的收缩不破坏 tail-follow。
5. stats 的三个触发器保持文字尺寸的外观，但命中高度提升到 24px；这是
   `design check --run` 的 hit-target 门在本轮抓到的真实问题。

## 备选方案

- **A 固定分区 · 按文本缩放**：保留绝对分区，区域高度乘 text scale。150% 不再
  裁切，但 100% 下 stats 下方仍有 92px 死带，缩放后死带更大；分区稳定的代价
  是空间继续浪费。
- **C 填满卡片 · stats 页脚**：区域仍分区，输入卡片 `flex_1` 吃掉剩余高度。
  死带变成输入空间，但卡片在视觉上过重，queue 需要另做滚动区；维护者未选。

A 与 C 的渲染分支已在 `518f3d7` 后的实现中折叠删除，只保留 B。

## 后果

正向：

- pending 下 composer 242px（原 320），default 135px（原 192），queue 343px
  （原 384）；timeline 拿到释放的高度，stats 底边 893，死带消失。
- 125% / 150% 下 stats 全部在窗口内（150% 底边 890、触发器 28px），无裁切。
- 1120×760 下 dock、输入卡片与 stats 全部可见（stats 底边 753）。
- 输入卡片的 y 在 default / pending / queue 三个状态一致（766），高频目标不随
  状态移动。

已知不足（2026-11-29 首轮隔离评审）：

- queue 与输入卡片之间没有布局间距：最后一条队列行的边框在 765，卡片边框在
  766；caption、行与卡片读成一块。评审把它列为最重的未修项。
- body 上限（1440×900 下 324px）包含输入卡片；queue 超过约三条后 body 滚动，
  输入卡片会离开视口。评审要求改成「队列单独滚动、输入固定」；本轮未做。
- 输入边界的非文本对比度不足：卡片边框对页面 1.68:1、编辑器表面对页面
  1.25:1，低于 3:1。需要 token 级决定（新的输入边界语义色或加强现有边框），
  不在 composer 布局内解决。
- dock 的标题仍是 dock 内最暗的文字（约 5.9:1，细节约 8.2:1），`View tool
  call` 仍是无表面、无强调的裸文字；这两项属于审批 dock 的层级问题，沿用
  ADR 0015 的记录。
- 同一 surface 混排中英文：占位符与「排队：」是中文，`Queue · 2`、`Cancel`、
  dock 与 stats 是英文；这是产品级语言选择，需要单独裁决。
- queue caption 与首行只隔 2px，`Cancel` 在行内顶部对齐；属于同一条间距问题。

## 下一步

按优先级，每个后续都应该以新的 run 或 Local 修复 + 重新采集收尾，不要直接改
golden：

1. **queue 独立滚动、输入固定**：把 queue 从 composer body 的滚动区里拆出来，
   输入卡片保持可见；同时补 queue 与卡片之间的间距。验收：长 queue 下时间线
   与输入都可见，`design check --run composer` 的必需状态截图更新。
2. **输入边界的语义色**：卡片边框对页面只有 1.68:1，低于 3:1。先裁决是新增
   `input_border` 语义 token，还是加强现有 `projected.border`；前者需要走
   `adding-dependencies` 之外的设计 token 流程（theme.rs 是正本）。
3. **dock 标题与源链接的层级**：标题是 dock 内最暗的文字，`View tool call`
   是无表面的裸文字；并入 ADR 0015 的层级后续，不单独改 composer。
4. **surface 语言一致性**：占位符与队列前缀是中文，其余 chrome 是英文；这是
   产品级选择，确定后在同一个 run 里统一。

## 证据

- 运行摘要：[`docs/design/evidence/composer.json`](../design/evidence/composer.json)
- golden：`docs/design/evidence/golden/composer/`（default / pending / queue）
- pick / review / polish log：`target/design/runs/composer/`（运行态，不入库）
- 账本：[`docs/design/ledger.md`](../design/ledger.md)
