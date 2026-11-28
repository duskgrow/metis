# S0 brief：设计证据闭环

> 按 [`workbench-ui`](../../../.agents/skills/workbench-ui/SKILL.md) 的 New pattern 七问填写。
> 对象是过程与工具，不是某个界面；产品语义、公开 API、键盘行为和状态含义不变。
> 内容整理自 ADR 0014 与 `payload/metis-design-retrofit-plan.md`，作为 S0 的检查依据。

## 1. 任务与现状问题

维护者要判断一次 UI 改动是否成立，执行 agent 要在提交前自己验证。现在两者都
缺少可复现的屏幕证据：

- 设计判断散在体验正本、组件契约和 review 里，同一条规则每次重新解释；
- agent 看不到自己改出来的界面，只能靠读代码猜；
- 视觉回归通常在合并后才被用户撞见。

## 2. 代表内容与状态

基线覆盖六个状态：默认、待审批、已决定、queue、offline、stale。每个状态使用
真实中文、长路径、长标题和窄窗口，并在 light / dark 下各捕获一次。
失败与恢复同样要有证据：采集失败必须说明缺什么、跑哪条；Windows 明确失败并
指向 WSL2 或 CI artifact，不生成假截图。

## 3. 现有模式为何不够

- 体验正本与组件契约是语义正本，不可执行；
- ADR 记录决策，不做回归；
- `workbench-ui` 是程序说明，没有状态机、产物约束和失败信息；
- `gpui-kit` 测试覆盖行为，不提供像素、布局与元素树证据；
- 手工截图不可复现，也无法把视觉问题定位到元素；
- 外部 skill（huashu、oil-ui、UI UX Pro Max）以 HTML 和移动优先为媒介，与
  桌面 GPUI 不匹配；只吸收经过处置的思想，不 vendor 正文。

## 4. 行为、键盘与焦点

不改产品行为。工具侧新增隐藏子命令与 `xtask design` 状态机，按
brief → variants → picked → captured → checked → reviewed → promoted 推进，
缺前置工件就失败。capture 以 `show: false` 打开窗口，不抢焦点；证据覆盖
focus 态和焦点恢复测试，现有键盘路径不变。

## 5. Token

不新增 token。规则引用现有语义 token，主题只能经 `Theme::update` 写入。
试点若确需新 token，按 TOK-05 成对新增并导出 `tokens.json`；不为截图方便
引入一次性颜色或尺寸。

## 6. 无障碍、主题/密度、长内容

- 对比度从 token 计算（TOK-06），状态不只靠颜色（STA-08）；
- light / dark、固定缩放与 DPI 都记录在 capture meta 中；
- 中文长文本、长路径、窄宽度进入基线六态，不以理想英文短句截图。

## 7. 验证与临时例外

- PR-2：干净环境从 `new` 到 `capture` 跑通，六态齐全，两次 capture 像素一致；
- PR-3：12 个缺陷注入中至少 10 个被自动捕获；删 disposition、加裸颜色、
  悬空 `enforced_by` 都必须变红；
- 每单结束 `just ci` 全绿，检查点逐条填命令与证据。
- 临时缺口：非 Git 来源的自动 `audit` 在 PR-3 实现；Windows 原生 capture
  按设计不支持（退出码 2），不属于待补例外。
