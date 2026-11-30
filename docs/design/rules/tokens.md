# 颜色的约束

Metis 的界面颜色只有一个来源：`crates/metis/src/workbench/theme.rs` 中的
`ResolvedTokens`。应用代码里的裸颜色会让主题切换、对比度检查、高对比模式和
视觉回归同时失效（TOK-01 / TOK-03）。

## 为什么不让组件直接读 `cx.theme()`

GPUI Theme 是上游的解析结果，Metis 的语义令牌才是产品正本。组件从
`tokens.metis.*` 或 `tokens.projected.*` 读取快照，才能保证 config 与
projection 由同一份值单向派生，也才能在不启动原生窗口的 headless 测试里
断言颜色（TOK-04）。

直接读 `cx.theme()` 还有两个后果：组件会绑死上游的字段命名；主题切换时，
不同组件可能在不同帧读到新旧两份值。语义令牌快照把这两个风险收束到一个
写路径。

## 为什么新增 token 要成对

Light 与 Dark 不是两套皮肤，而是同一语义的两种解析。只补一套会让另一套在
切换时回退到上游默认值，对比度检查也会漏掉未覆盖的分支（TOK-05）。新增
token 还要能导出为 `tokens.json` 并通过 DTCG 校验，否则设计工具、审计和
视觉回归拿不到同一份值。

主题能力以 Rust 中的语义令牌为正本，GPUI Theme 只能由其单向派生。这个边界
见[工作台体验与设计边界](../../workbench-experience.md)的「设计系统边界」，
以及[工作台原生组件契约](../../workbench-component-contracts.md)的
「最小语义令牌与主题写路径」。

## 间距、密度与物理边界

布局尺寸来自语义刻度，不写裸 `px(`；真正的物理边界（例如 1 设备像素的
hairline）要登记，不能靠全局白名单掩盖（TOK-02）。密度是区域级决定：同一
surface 内混用 compact 与 comfortable 会让对齐脊柱失去意义（LAY-05）。

颜色与间距的刻度都应当有限。新增一个中间值之前，先确认现有刻度为什么不够；
如果答案是「这个组件特殊」，通常说明层级或分组还没有想清楚。

## 对比度

对比度从 token 对计算，不靠肉眼：正文 ≥ 4.5:1，大字号与边界 ≥ 3:1
（TOK-06）。状态色只在表达状态时使用，并且不能是唯一线索（STA-08）。

主题切换允许重排，但当前实体、焦点、文本选择、滚动锚点和待处理上下文必须
保留。颜色变化不是重排的借口，也不能改变信息架构、键盘行为或状态含义。

## 相关正本

- [工作台体验与设计边界](../../workbench-experience.md)
- [工作台原生组件契约](../../workbench-component-contracts.md)
- [ADR 0006：使用 GPUI Kit 构建 MVP 界面](../../decisions/0006-use-gpui-kit-for-mvp-ui.md)
- 规则目录：[catalog.toml](../catalog.toml)
