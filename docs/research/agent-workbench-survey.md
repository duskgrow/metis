# 主流 Agent 工作台界面调研：信息流、键盘与视觉

调研日期：2026-11-30。

本文回答一个问题：dsh、Claude Code、Codex、Orca、Herdr 与 Linear 分别把
Agent 工作台的哪些问题解决得好，哪些做法不适合 Metis。它是设计与键盘交互的
学习材料，不是设计规范，也不直接产生规则；结论用于下一轮 `workbench-shell`
设计 brief 与方向选择，规则仍需经过 [`workbench-ui`](../../.agents/skills/workbench-ui/SKILL.md)
的证据闭环。

本轮以官方文档、官方博客和源码为主；没有对 Orca、Herdr、Codex 桌面端和
Claude Desktop 做上手截图比对，视觉判断凡来自文档描述或二手评价处均标注为
“推断”。dsh 读的是 `master`（`841f76d`，2026-11-28），而 Metis 锁定的是
`@deepseek-ai/dsh@0.2.2-rc.3`；作者已对照源码核验核心信息流，版本差异仍可能
影响细节。

第二轮针对工作台形态、审查面、注意力与键盘的文档/源码与视觉截图核验见
[主流 Agent 工作台界面调研（第二轮）](agent-workbench-survey-round2.md)。

## 结论

1. **头部产品正在把“对话、任务、审查”拆成不同工作面。** Claude 是
   transcript + plan/permission 闸门 + agent 收件箱；Codex 是 task/chat +
   review pane + worktree/cloud；Orca 把 `worktree = task = review 单位`；
   Herdr 只做 process/attention。没有一个产品把所有东西塞进聊天流。
2. **dsh 最值得学的是信息流本身。** 一条 durable event 流可以投影成 Chat 与
   Trajectory；一个 Turn 由 `Turn → Process group → Tool` 组成；回复永远在
   折叠之外；显示密度、折叠时机、回复保留是三个独立开关；文件改动作为
   “Turn tail 工件”出现在答案之后，而不是污染推理过程。
3. **Linear 的“安静”是动作模型的结果，不是皮肤。** `Cmd/Ctrl+K` 命令菜单、
   单键作用于当前对象、`G`/`O` 导航序列、`Space` peek、`X` 显式选择、`?`
   可搜索帮助，把动作从 chrome 里拿走，侧栏、边框和图标才敢退后。
4. **键盘优先需要一套语法，而不是一堆快捷键。** palette 负责发现与长尾，
   直接键负责高频，序列负责导航，显式选择保证单键安全，`?` 与 which-key
   负责可发现性；审批这类高风险动作必须两步确认，不能绑定全局单键。
5. **Metis 的差异化不在“更像某个产品”，而在 host/device 维度。** 多主机、
   跨设备审批与接续、Worktree Diff 审查、只读 Subagent、Session Queue 和
   键盘优先，这些在六个参考产品里都没有被完整做成第一等公民。

## 调研范围与证据等级

| 产品        | 本轮读到的表面                                                     | 主要证据                        | 置信度                              |
| ----------- | ------------------------------------------------------------------ | ------------------------------- | ----------------------------------- |
| dsh         | Web GUI（三栏 AppFrame、Session 阅读轴、右栏、审批）与 dsh-TUI     | 上游源码与 README、dsh-TUI 文档 | 高（信息流）；中（实际观感）        |
| Claude Code | CLI/fullscreen TUI、Desktop Code tab、agent view                   | 官方文档                        | 高（交互）；中（Desktop 视觉）      |
| Codex       | CLI TUI、ChatGPT Desktop 内的 app、Cloud、review pane              | 官方文档与发布博客              | 高（任务/审查模型）；低（视觉细节） |
| Orca        | ADE：worktree、pane、diff review、dashboard、orchestration         | 官方文档、GitHub、二手概览      | 中高（对象模型）；低（视觉）        |
| Herdr       | TUI + native app：session/workspace/tab/pane、sidebar 状态 roll-up | 官方文档、GitHub                | 高（状态模型）；中（app 键盘）      |
| Linear      | 视觉系统、命令菜单、键盘语法、Inbox/Reviews                        | 官方 blog/changelog/docs        | 高（原则与键位）；中（精确字号）    |

“Herd” 按 `herdr.dev`（Herdr）理解；`herder.sh` 是另一个跨机器任务控制平面，
本文在 Herdr 一节末尾附了差异说明。

## 一、dsh：一条事件流，多种投影

### 1.1 信息架构

Web 端是固定的三栏 AppFrame：左栏导航（Workspace → Session 树），中栏是
Session 阅读轴，右栏是按 Session 保存的标签面（文件、终端、浏览器、
`changes-review`、subagent chat）。右栏是“占一列的工作台”，不是浮在内容上的
卡片；打开时先让出空间、再压缩中栏，并为中栏保底 400px。窗口 chrome 有
固定的 `shell.leading` / `shell.bottom` / `shell.overlay` 席位，不靠各页面自己
留白。[ui-layout](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-layout/README.md)

左栏顺序固定为 brand、New Session、插件面板、Workspace/Session 树、Settings。
Session 列表有排序、pin、归档、拖拽和 `Mod+K` 搜索；每个 Workspace 只展开前
5 个 Session，水位线只在“运行中 / 有子代理 / 等用户 / 未读完成 / 主视图打开”
时自动抬升。[ui-sidebar](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-sidebar/README.md)、
[ui-workspace](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-workspace/README.md)

### 1.2 一个 Turn 的解剖

这是 dsh 最值得 Metis 学习的一部分：

```mermaid
flowchart TD
  U[User input] --> C[Whole-Turn control]
  C --> G1[Process group G1: reasoning, read, bash]
  C --> G2[Process group G2: reasoning, run_code]
  G1 --> R[Intermediate reply]
  R --> G2
  G2 --> F[Final answer]
  F --> T[Completed-turn footer]
  T --> A[Turn tail: changed files / deliveries]
```

规则来自
[conversation-nodes](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-chat/src/client/conversation-nodes/README.md)：

- **回复永远在过程折叠之外。** 默认 `All replies`，中间回复和最终回复都可见；
  只有 `Final answer only` 才折叠中间回复。
- **过程分三级折叠：** Whole-Turn → Process group → 单个 reasoning/tool 行；
  外层关闭时，打开内层不能绕过外层。
- **分组边界由回复/输入决定，不由工具类型决定。** `read → bash` 不分组，中间
  回复才分组；避免“按工具名切块”的碎片化。
- **组标题不是计数。** 运行中用“最新正在做的事”，关闭后用计数最高的类别；
  计数不决定折叠。
- **折叠不能藏焦点。** 自动折叠若会隐藏键盘焦点则保持展开；手动关闭先把焦点
  移到控制条。

### 1.3 密度是用户的开关

`Settings → General → Work details` 提供 `Compact / Standard / Detailed /
Verbose` 四档，默认按设备类不同（Desktop 用 `standard`，非 Desktop Web 用
`detailed`）。另有三个独立开关：折叠时机（完成后 / 下一条消息）、回复保留
（全部 / 仅最终）、以及每档内部的 reasoning/tool 手动展开。关键判断是
**“显示多少”与“什么时候收起”是两件事**，不能合成一个开关。
[ui-chat](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-chat/README.md)

### 1.4 工件在答案之后

Turn 结束后，收尾消息与动作 footer 之间出现 changed-files 卡：

- 数据来自 Host 的 `workspace/changes` 摘要，不从工具调用里猜；
- 4 行以内直接列，超过 4 行折叠；
- 行内是路径（常规 UI 字体）+ 等宽增删行数；
- 点击行打开 `changes-review` tab 并定位文件；
- 审查 tab 支持 unified / side-by-side、wrap、文件选择器，视图选择按 tab 保存；
- 状态诚实：binary / too large / Host 比较超时 / 超过 5000 行停止绘制 / 文件已
  不可用 / 读取失败可重试；
- 一句必须保留的文案：**“comparison is the turn's snapshot of the file, not its
  current content.”**
  [ui-deliverables](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-deliverables/README.md)

### 1.5 审批接管 composer

审批不是模态框，而是接管 composer 区域，保证用户视线和手都在同一位置。
`Enter` 在详情区永远只授予最小范围（tool 一次 / CUA 当前会话）；`Esc` 拒绝；
更宽的授权必须显式点 `Always allow`。键盘与指针共享一个 pending-request 锁，
被撤回或替换的请求不能再接受回答。
[ui-approval](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-approval/README.md)

### 1.6 键盘与扩展

- 有完整的命令注册表：按设备 profile 给默认值、可编辑 vs fixed、双普通键
  chord、单键与组合的包含冲突检测、按设备保存 override；快捷键会出现在
  tooltip 与 `aria-keyshortcuts` 上。
  [shortcuts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/shortcuts/README.md)
- **本轮未发现全局命令面板**；`Mod+K` 是 Session 搜索，动作靠 `/` 菜单、
  快捷键速查表和菜单提示发现。
- 指针假设很深：hover 500ms 预览、拖拽改宽、抽屉、marquee；键盘是另一条路，
  不是同一条路。
- 焦点环在指针模态下被抑制，这对键盘优先产品是明确的反面教材。

### 1.7 对 Metis 的启示

借：Turn 解剖、三级折叠、密度/折叠时机/回复保留分离、Turn tail 工件架、
审查控件词汇与诚实状态、审批作用域显式、命令注册表冲突模型、阅读偏好跟人/
布局偏好跟设备。

改：四档压成三档 + 独立折叠开关；右栏缩成只读 facts inspector；审批保留
Metis 的 dock 形态，不接管整个 composer；把 dsh 的指针披露改成显式键盘动作。

避：指针模态下隐藏焦点环、hover-only 预览、右栏 dockkit 全套、`Always allow`
高亮而 `Enter` 只给小授权、自动折叠把内容从读者眼皮底下移走、单一 pending
interaction（Metis 是多 Host/多设备，审批必须按 call 可寻址）、插件可替换内建
UI、把人格化动画当状态载体。

## 二、Claude Code：账本、闸门、收件箱

### 2.1 三种密度，一条账本

CLI/fullscreen 的主表面是单一 transcript。默认把工具调用折叠成摘要；`Ctrl+O`
打开 transcript viewer，显示详细 tool usage、时间戳与模型；`/focus` 只保留本轮
prompt、一行 tool summary 和 final response。Desktop 把三种密度命名为
Normal / Thinking / Verbose，`Ctrl+O` 循环切换。
[interactive-mode](https://code.claude.com/docs/en/interactive-mode)、
[desktop](https://code.claude.com/docs/en/desktop)

### 2.2 两道闸门

- **Plan gate：** `Shift+Tab` 或 `/plan` 进入只读探索，写 plan；审批时可
  `Ctrl+G` 在外编辑器直接改 plan；选项区分“批准并自动执行 / 批准但手动改 /
  继续规划”。[permission-modes](https://code.claude.com/docs/en/permission-modes)
- **Permission gate：** 展示动作、命令、描述与影响；选项包括一次批准、
  会话级放行、切换 auto mode、拒绝；`Tab` 可给批准/拒绝附加注释，拒绝理由会
  回到 Agent。[permissions](https://code.claude.com/docs/en/permissions)

### 2.3 收件箱

`claude agents` 把所有 background session 汇总为按状态分组的列表：`Needs
input / Working / Completed / Failed / Stopped`；`Space` peek，`Enter` attach，
`Alt+1..9` 直达，`Ctrl+S` 切换分组，`Ctrl+F` 查找。它解决的是“我不在某个
会话里时，怎么知道哪个需要我”。[agent-view](https://code.claude.com/docs/en/agent-view)

### 2.4 键盘

Claude 是真正的 keyboard-first，但不是 keyboard-only。键位按
`Global / Chat / Confirmation / Transcript / DiffPanel / Agents / Scroll`
分作用域；支持 chord、unbind、热加载 `~/.claude/keybindings.json`；`Ctrl+C`、
`Ctrl+D`、`Ctrl+M` 等保留不可重绑。`Ctrl+T` 显示 todo（最多 5 项），
`Ctrl+R` 反向搜索，`Esc Esc` 清空 draft / rewind，`Ctrl+B` 后台运行 Bash
（与 tmux 冲突时按两次）。[keybindings](https://code.claude.com/docs/en/keybindings)

它的可发现性依赖 `?` 帮助、footer hint 和 slash 菜单；chord 与终端冲突是实际
成本。Desktop 的键位又和 CLI 不完全一致，例如 `Shift+Tab` 在 Desktop 不再
循环 permission modes。

### 2.5 对 Metis 的启示

借：三层密度、审批即上下文的提示结构、plan gate、agent view 的注意力模型、
session picker 的预览/过滤/分支、只读内置 subagent（Explore/Plan 直接禁用
Write/Edit）。

改：todo 不截断到 5 项；模式命名跨 surface 保持一致；关键动作不藏在隐藏
chord 里；session 不做成 per-surface 私有列表；auto mode 必须可解释、可回放。

避：把终端高密度直接搬进 GUI；让审批疲劳变成条件反射批准；用 instructions
代替只读约束。

## 三、Codex：任务对象 + 审阅通道

### 3.1 任务/线程模型

Codex 把 `Project → Chat` 作为顶层对象；每个 chat 可选 Local / Worktree /
Cloud，worktree 是 chat 的属性（默认 detached HEAD，完成后可
`Create branch here`，`Hand off` 在 Local ↔ Worktree 间移动，删除前保存
snapshot）。这把“任务在哪里跑”变成创建任务的一部分，而不是事后设置。
[projects](https://learn.chatgpt.com/docs/projects)、
[environments](https://learn.chatgpt.com/docs/environments/modes)、
[git-worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees)

### 3.2 审阅是独立工作面

Review pane 支持 `Unstaged / Staged / Commit / Branch / Last turn` 五种 scope，
多 repo 可切换；支持行内评论、按 file/hunk stage/unstage/revert、
`Mark as viewed`；PR review 有 `Summary / Changes / Checks / Stack`，失败的
checks 可以 `Fix` 附加到 chat。[code-review](https://learn.chatgpt.com/docs/code-review)

### 3.3 审批与注意力

Codex 明确把 **sandbox 边界**与**谁来审**分开：`Ask for approval` 换成
`Approve for me` 不会扩大 sandbox。Activity view / 通知 / next-attention
快捷键把“哪个 chat 需要我”做成可键盘到达的动作。Goal 是持久目标，progress
row 在 composer 上方，可暂停/恢复/编辑/清除。
[permission-modes](https://learn.chatgpt.com/docs/permission-modes)、
[notifications](https://learn.chatgpt.com/docs/notifications)、
[long-running-work](https://learn.chatgpt.com/docs/long-running-work)

### 3.4 对 Metis 的启示

借：review pane 的 scope/行内评论/hunk 级操作/mark viewed、worktree 生命周期、
queue 与 steer 区分、goal progress row、command menu + 可配置 keymap/status
line、subagent 审批带 source thread。

改：不要把所有信息拆成太多面；Metis 应有一个主 task/Session 视图，其他面是
drill-down；sandbox 与 approval 的语义必须在 UI 上明确区分；read-only 不能
只靠 instructions；worktree 不要藏进高级设置。

避：Search 默认无快捷键这种可发现性缺口；cloud-first 的默认叙事；把
`Approve for me` 表现成扩大权限。

## 四、Orca：worktree = task = review 单位

### 4.1 对象模型

Orca 的主窗口是 IDE 三栏骨架：左侧 sidebar、中间 tab + pane tree、右侧
Agent Session History、底部 status bar；Agent Dashboard、Agents feed、
Activity inbox 是第二层表面。对象模型是
`Host → Project → Worktree（任务）→ Tab → Pane`。一个 worktree 卡片同时是
任务行、agent 运行单位、review 的比较单位。
[worktrees](https://orca.dev/docs/model/worktrees)、
[tabs-panes](https://orca.dev/docs/model/tabs-panes-splits)

### 4.2 注意力与状态

Orca 用一套 glyph 跨 tab、worktree row、dashboard、jump palette 复用：
spinner=working、amber ?=waiting on you、emerald check/dot=done、red
dot=blocked/failed、gray dot=idle。关键纪律是 **只有 Needs You 染 amber、
Done 染 green，其他状态中性**，让“颜色 = 看这里”。
[agents-sessions](https://orca.dev/docs/model/agents-sessions)

### 4.3 Diff review

- 默认对比 worktree 的 start-from ref，可切任意 commit/branch/base；
- combined diff 覆盖 staged/unstaged/untracked，支持 image diff、三方 merge、
  hunk/line staging、whitespace、collapse unchanged、word wrap、file tree；
- 键盘：`j/k` 文件、`n/p` hunk、`F7/Shift+F7` change、`s` stage、`c` 评论；
- Annotate AI Diff：行级评论 pin 在精确行，`Send to agent` 批量合成一个
  prompt，评论在 agent 修改后保留，可 Resolve / 再 review；
- Attribution gutter 标记 agent 写过的行，人工改动会翻回 human。
  [diff-viewer](https://orca.dev/docs/review/diff-viewer)、
  [annotate-ai-diff](https://orca.dev/docs/review/annotate-ai-diff)、
  [attribution](https://orca.dev/docs/review/attribution)

### 4.4 键盘与队列

Orca 是桌面加速键模型：`Cmd-J` Worktree Jump Palette（带状态排序、host/
project 过滤、无匹配可创建 worktree）、`Cmd-P` Quick Open、`Cmd-\` split、
`Cmd-Shift-A` review note；review 内 `j/k/n/p/s/c`。队列在 composer 上方，
默认 Enter 排队、`Cmd/Ctrl+Enter` steer，卡片可拖动/编辑，turn 失败时暂停并
提供 Resume。[quick-open](https://orca.dev/docs/model/quick-open)、
[native-chat](https://orca.dev/docs/agents/native-chat)

### 4.5 对 Metis 的启示

借：worktree 卡片作为任务行、host 一等维度、Needs You 一等公民、review 闭环
（scope → diff → 行评论 → 批量发送 → 再 review → stage）、状态 glyph 跨表面
复用、queue cards 的 steer/reorder/failure-pause。

改：不要六个入口争夺注意力；把 host 放在 project 之上并加 freshness；把
board/kanban 降为可选视图；审批对象化（scope/risk/expiry/options），不要默认
bypass；keyboard 不要 macOS 偏置，也不要让 review 最后一环默认未绑定。

避：两个 inbox（feed + bell + activity）、三种颜色表达同一状态、默认
`--dangerously-*`、把 idle 当授权信号、terminal/chat 双表面却没有共享对象
模型。

## 五、Herdr：注意力运行时

### 5.1 结构

Herdr 的 TUI 是 `session → workspace → tab → pane`，agent 是 pane 内被识别的
foreground process；native app 是 `space → tab → pane`，sidebar 把所有 agents
拉成一张列表。它是 process-first：终端是原子，space/tab 是组织约定，agent 是
识别层；没有 task / diff / approval 一等对象。
[concepts](https://herdr.dev/docs/concepts)

### 5.2 状态 roll-up

Herdr 从 pane 的 live bottom + agent integration 判断
`working / blocked / done / idle / unknown`，并把状态 roll-up 到 pane → tab →
workspace。**`done` 与 `idle` 的区分是最锋利的设计洞察**：完成不是一个进程
状态，而是一个注意力状态；agent 在后台完成是 `done`，你看了之后才是
`idle`。每个 client 各自记录 seen，一台设备看过不会清掉另一台设备的 Done。
[agents](https://herdr.dev/docs/agents)

### 5.3 多机诚实

每台机器保留自己的 Herdr server、session、进程；断线时保留最后一次
workspace/agent 状态但 **dimmed**，输入和导航进入 cached pane 被禁用，直到
重连并收到新 screen；`! auth` / `! error` badge 显示需要人工处理的错误和
CLI 命令；多机 agent row 增加 `machine` token。
[connecting-machines](https://herdr.dev/docs/connecting-machines)

### 5.4 键盘

TUI 官方立场是鼠标优先：`ctrl+b` prefix + action key、`prefix+?` 可搜索帮助、
`prefix+g` goto picker（`b/w/i/d` 按 blocked/working/idle/done 过滤）、
copy mode、可配 prefix-free `ctrl+alt` chord。Native app 有
`Ctrl/Cmd+Shift+P` command palette 与 `keys.json`。
[keyboard](https://herdr.dev/docs/keyboard)

### 5.5 对 Metis 的启示

借：状态 roll-up、`done` vs `idle`、per-device seen、多机 cached 的 dimmed/
input-disabled 诚实、`prefix+?` 可搜索帮助、goto picker 的状态过滤、agent 可
驱动的 CLI/socket（但不要把它当产品主入口）。

改：leader/prefix 只用于终端焦点内的快捷键；GUI chrome 用 direct chord +
全局 palette；把审批、diff、queue 做成对象，而不是只 roll-up 一个 blocked。

避：没有 task/diff/approval 对象的低介入模型、两套不共享 session 的 runtime、
mod/layout 碎片化、把每个窗口做成不同视觉系统、用动画状态占用注意力。

> 若“herd”指 `herder.sh`：它是 Hub → Machine → Task 的跨机器任务控制平面，
> Board/Fleet/Providers 是主界面，审批走 iPhone/Slack/Telegram。对 Metis 的
> 启示是“跨机器 task board + 账号限额 failover 状态”值得参考，但它的
> Allow/Deny 粒度过粗，不能替代 Metis 的 scope/risk/expiry。

## 六、Linear：安静来自动作模型

### 6.1 视觉

Linear 2026 刷新的两条原则值得直接引用：

- **Don't compete for attention you haven't earned.** 支持定位和导航的元素
  应退后，当前任务留在焦点；侧栏降亮、tab 更紧凑、图标减少缩小、彩色 team
  icon 背景去掉。
- **Structure should be felt not seen.** 边框和分隔线用于帮助定位，但不应
  到处出现；把边缘变圆、对比变软，让结构存在但不 clutter。
  [2026 refresh](https://linear.app/now/behind-the-latest-design-refresh)

2024 重设计把主题从 98 个变量收敛成三个旋钮（base color、accent color、
contrast），用 LCH 生成一致的表面与文本层级；高对比主题因此可自动生成。
标题用 Inter Display，正文用 Inter；层级靠字号、字重、对比和对齐，而不是给
每个区块加盒子。[2024 redesign](https://linear.app/now/how-we-redesigned-the-linear-ui)

可迁移的是“中性 chrome + 单一强调色 + 对比档位”，不是 Linear 的品牌靛蓝，
也不是第三方拆解出的 13px/510 英文密度。中文的 x-height 与回退字体不同，
Metis 的正文、元信息与路径需要自己的中文优先字号。

### 6.2 键盘语法

- `Cmd/Ctrl+K` 命令菜单，按当前视图/选择排序，行内显示快捷键；从触发元素
  附近出现，而不是永远从屏幕中央弹出。
- 单键作用于当前聚焦对象；`G` 去视图、`O` 开对象、`Space` peek、
  `X` 选择、`?` 打开可搜索帮助。
- **highlight ≠ selection：** 列表默认不选中任何项；`J/K` 只移动高亮，`X`
  才把高亮变成可批量操作的选择；`Esc` 清除选择。这解决了“单键动作到底作用
  于谁”的安全问题。[issues](https://linear.app/docs/creating-issues)
- Peek 支持按住临时预览、松开关闭；命令菜单打开时 peek 停用，避免两个浮层
  争夺焦点。[custom-views](https://linear.app/docs/custom-views)
- 右键菜单显示每个动作对应的快捷键，让鼠标用户顺带学习键盘路径。

### 6.3 信息架构

Inbox 是“我的通知/待决定”，Triage 是“外来未分诊工作”，两者不能混为一谈；
Reviews 是独立审查模式，支持 guided review（先讲 why，再给相关 diff）、
hide reviewed/test/generated、unified/split、reviewed 状态与评论/approve/
request changes 分离。[inbox](https://linear.app/docs/inbox)、
[triage](https://linear.app/docs/triage)、
[reviews](https://linear.app/docs/diffs)

### 6.4 对 Metis 的启示

借：导航退后/内容前进、排版与对比建层级、单一强调色、命令菜单作为动作注册表
的视图、单键 + `G/O` 语法、peek、显式选择、`?` 可搜索帮助、Inbox 的
“是否需要我行动”准入标准、Reviews 的 guided review 与 reviewed/test/generated
过滤。

改：中文优先字号（UI 13–14、正文 14–15、元信息 12）；不做 issue-tracker
的 Teams/Cycles/Triage 实体，只借“Needs you vs background”的区分；MVP 不做
全量键位/主题自定义，先把 ActionId/scope/when/默认键位稳定下来。

避：品牌靛蓝、过低对比的小字、全局单键危险动作、把审批藏进 palette、
乐观执行/乐观审批、hover-only、card-everything、divider proliferation。

## 七、横向对比

| 维度      | dsh                                 | Claude Code                        | Codex                              | Orca                                 | Herdr                      | Linear                     |
| --------- | ----------------------------------- | ---------------------------------- | ---------------------------------- | ------------------------------------ | -------------------------- | -------------------------- |
| 顶层对象  | Workspace → Session                 | Session → agent view               | Project → Chat → Worktree/Cloud    | Host → Project → Worktree → Tab/Pane | Machine → Space → Tab/Pane | Team → Issue/Project/Cycle |
| 主表面    | 三栏：导航 / 阅读轴 / 右栏          | transcript（+ Desktop pane）       | chat + review pane                 | IDE 三栏 + dashboard/feed            | 终端网格 + sidebar         | 列表/详情 + Inbox/Reviews  |
| 信息流    | Turn → Process → Tool；回复在折叠外 | 账本 + 两层闸门 + 收件箱           | 任务对象 + 多个工作面              | 任务/会话/回合/行四级缩放            | 进程 → 状态 → 注意力       | 对象中心 + peek/详情       |
| 键盘      | 命令注册表；无全局 palette          | context keymap + chord + slash     | command menu + slash + keymap      | Cmd 加速 + palette                   | prefix + `?` + goto        | palette + 单键 + G/O       |
| 注意力    | pendingInteraction 单值             | agent view 状态分组                | Activity + next-attention          | Needs You + glyph                    | roll-up + done/idle        | Inbox vs Triage            |
| Diff/审查 | Turn tail + changes-review          | `/diff` + Desktop review card      | review pane（scope/hunk/comments） | worktree diff + line comments        | 无核心 diff                | Reviews                    |
| 多机/远程 | 有 Host，但 UI 未把它做成一等       | per-surface + teleport             | Local/Worktree/Cloud               | Host badge / Run on                  | 多机 dimmed cache          | 无                         |
| Subagent  | Session panel + tab                 | 一行 delegation；只读 Explore/Plan | thread/panel；只读靠 instructions  | subagent rows                        | helper 报告回 parent       | 无 agent 语义              |
| 视觉      | 高密度、指针优先                    | 终端工具、克制                     | ChatGPT 产品语言                   | 深色 IDE、状态色纪律                 | 可塑 chrome + token        | 安静、排版驱动             |

## 八、对 Metis 的设计含义

### 8.1 信息架构：一条任务脊柱，一个注意力入口

建议保留 Metis 的正本领域层级，不引入 issue-tracker 对象：

```mermaid
flowchart TB
  H[Host + freshness] --> P[Project]
  P --> W[Worktree]
  W --> S[Session]
  S --> T[Turn]
  T --> G[Process group]
  G --> C[Tool call / approval / result]
  S --> Q[Queue]
  S --> SA[Read-only subagent]
  W --> D[Diff review lane]
  H --> N[Needs you inbox]
  N --> C
  N --> D
  N --> Q
```

- **Transcript 是主阅读轴**，但 Turn → Process → Tool 必须成为真实结构，而不是
  平铺日志；回复在折叠之外，过程默认收起，运行/失败/停止保留真实入口。
- **一个 Needs you 收件箱**：审批、可恢复失败、待审查、Queue ready、跨设备
  冲突都进入同一个行动队列；运行中的 Session 只是状态，不是通知。不要再做
  第二个 inbox 或第二个 dashboard。
- **Review 是 lane，不是弹窗**：Worktree Diff 从 Session 打开，但拥有自己的
  文件导航、审查状态和返回路径；Mark reviewed / Feedback / Approval 是三个
  独立事实，不互相补齐。
- **Queue 是 composer 上方的常驻 rail**：区分 queue / steer / interrupt 三个
  动词，条目显示目标 Session、model/effort、状态与 receipt；失败时整条队列
  暂停，不自动重放。
- **Subagent 是父 Session 的投影**：缩进节点或可 peek 的行，不进入
  Commands/Inbox，不实例化 Composer/审批/Model/统计/Diff；只读是能力约束，
  不只是文案。

### 8.2 键盘：一套语法，四种机制

| 机制         | 职责                       | Metis 的起点                                                                                             |
| ------------ | -------------------------- | -------------------------------------------------------------------------------------------------------- |
| 全局 palette | 发现、长尾动作、跨对象跳转 | `Cmd/Ctrl+K`；按 zone/selection 排序；行内显示键位；`>` 动作、`@` 文件、`#` Session/Approval             |
| 直接快捷键   | 高频、肌肉记忆             | `Cmd/Ctrl+[`/`]` 前进后退；`Cmd/Ctrl+B` split/unified；`Cmd/Ctrl+Enter` 发送/确认                        |
| 序列         | 导航命名空间               | `G` + `H/P/S/I/D/Q` 去 Host/Project/Session/Inbox/Diff/Queue；`O` + `S/P/D` 开对象；which-key + 超时取消 |
| 显式选择     | 让单键安全                 | `J/K` 移动高亮；`Space` peek；`X` 选择；`Esc` 清除；transcript 不用 `X` 抢文本选择                       |

风险动作必须两步确认：审批区 `A/D` 只选择 Allow/Deny，`Cmd/Ctrl+Enter`
才确认；没有全局 `A`=Approve、`D`=Deny。文本输入焦点下任何 printable 单键
都不得触发动作；中文 IME 组合期间同样不得触发。`?` 打开按 zone 分组的可搜索
帮助，状态栏显示 pending 序列。

### 8.3 视觉：Linear 的克制 + 状态色纪律

- **Chrome 退后：** 侧栏比主区低一档对比；header 只留上下文与主动作；减少
  边框和装饰图标；不做“每个区域都是卡片”。
- **排版建层级：** 中文优先的 UI 13–14px、正文 14–15px、元信息 12px；代码、
  路径、时长用等宽 + tabular numerals；行高 1.5–1.6；不靠缩小字号制造密度。
- **色彩：** 中性石墨基底 + 一个低饱和交互强调色；待处理琥珀、危险红只用于
  语义；状态始终“文字 + 图标 + 颜色”；过程行静止时降低对比度，悬停才升到
  secondary。
- **表面：** transcript、列表、普通面板扁平；palette、审批详情、peek、模态
  才用 elevation；1px 边框只表达作用域。
- **密度是偏好：** 三档（Comfort / Compact / Verbose）+ 独立的“完成后折叠”
  开关；阅读偏好跟人（Host/账户），布局偏好跟设备。
- **动效：** 只解释状态与空间变化；进入即时、退出快；流式正文直接追加，不做
  逐 token 淡入；reduced motion 是规格的一部分。

### 8.4 Metis 的差异化特性

| 特性                   | 六个参考产品的缺口                                                   | Metis 的设计动作                                                                                                                     |
| ---------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **多 Host / 跨设备**   | Claude/Codex 是 per-surface/Cloud；Orca/Herdr 有 host 但对象模型不同 | Host 是导航第一层；每个对象带 host + freshness（live / cached / reconnecting / offline / auth-error）；cached 状态 dimmed 且输入禁用 |
| **跨设备审批**         | Claude 有 Remote Control，Codex 仍单机；Herdr 只 roll-up blocked     | 审批是对象：id、来源 Session/Subagent/Host、scope、risk、preview、expires、options；per-device seen；旧决定在所有端一致失效          |
| **Worktree Diff 审查** | Codex/Orca 最强，但都是单机/PR 语义                                  | Review lane：guided summary、scope、文件/hunk、行评论批量发送、attribution、reviewed/feedback/approval 三分                          |
| **只读 Subagent**      | Claude 只读 Explore/Plan；Codex 只靠 instructions                    | 能力强制只读 + UI badge + 结构化 findings + 审批升级到 parent；不实例化 Session 动作区                                               |
| **Session Queue**      | Orca/Codex/dsh 各有实现                                              | Queue 常驻 rail；queue/steer/interrupt 三动词；可编辑/重排/失败暂停；跨 reconnect 恢复                                               |
| **Model + Effort**     | 多为全局或 composer chip                                             | Session 属性；显示 context/latency 影响；切换语义（下一 turn vs 当前）明确                                                           |
| **键盘优先**           | dsh 指针优先；Herdr prefix 妥协；Claude 可发现性陡                   | 真正的 keyboard-first 桌面：palette + 直接键 + 序列 + peek + 显式选择 + `?`                                                          |

### 8.5 借 / 改 / 避

| 来源   | 借                                                                                                | 改                                                                    | 避                                                           |
| ------ | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------ |
| dsh    | Turn 解剖、三级折叠、密度/折叠时机/回复保留分离、Turn tail 工件架、审批作用域显式、命令注册表     | 四档→三档；右栏→facts inspector；审批保留 dock；指针披露→显式键盘动作 | 隐藏焦点环、hover-only、dockkit、单一 pending、插件替换内建  |
| Claude | 三层密度、审批即上下文、plan gate、agent view、session picker、只读 subagent                      | todo 不截断；模式命名一致；关键动作不藏 chord；session 不 per-surface | 终端密度直搬 GUI、审批疲劳、instructions 代替只读            |
| Codex  | review pane 的 scope/评论/hunk、worktree 生命周期、queue/steer、goal、command menu                | 一个主 Session 视图 + drill-down；sandbox/approval 语义可见；只读强制 | 多面碎片化、cloud-first 默认、search 无快捷键                |
| Orca   | worktree=task=review、host 一等、Needs You、review 闭环、glyph 复用、queue cards                  | 减少入口；host 在 project 之上；审批对象化；keyboard 不做 macOS 偏置  | 两个 inbox、默认 bypass、三种颜色同义、idle 当授权           |
| Herdr  | 状态 roll-up、done vs idle、per-device seen、多机诚实、`?` 帮助、goto 状态过滤                    | leader 只在终端焦点；GUI 用 palette + chord；审批/diff/queue 对象化   | 无 task/diff/approval 对象、双 runtime、mod 碎片化、动画状态 |
| Linear | 安静 chrome、排版层级、三旋钮主题、命令菜单、单键 + G/O、peek、显式选择、Inbox vs Triage、Reviews | 中文优先字号；不做 issue-tracker 实体；MVP 不做全量自定义             | 品牌靛蓝、低对比小字、全局危险单键、审批藏 palette、乐观审批 |

## 九、下一轮：设计切片与需要决定的点

本轮只做竞品学习，不进入实现。下一轮建议按 `workbench-ui` 的 New pattern
流程开 `workbench-shell` run：

1. **写一页 brief**：任务是“在一个 Session 里阅读 Agent 工作、做决定、审查
   改动”；现状问题包括平铺时间线、raw tool dump、调试式侧栏、弱层级。
2. **三个真实方向**（轴是布局/层级/密度，不是颜色）：
   - **A 文档流**：单列阅读轴，Turn 作章节，Process/Tool 内联渐进展开；
     安静、高密度，接近 dsh + Claude。
   - **B 过程卡**：每个 Turn 是过程容器，Process group 在容器内折叠，状态/
     失败在容器头；结构强、可扫描，接近 dsh 的 Turn 解剖 + Orca structured chat。
   - **C 审查优先分栏**：Session 主列 + 右侧 Diff/上下文 rail；适合长任务与
     审查，接近 Codex/Claude Desktop/Orca，但保持 Linear 式克制。
3. **代表内容与状态**：多轮中文对话、运行/失败/停止的 Tool、审批
   pending/stale/offline、Queue、changed files、只读 Subagent、长标题/长路径、
   1120×760、125%/150% 文本。
4. **键盘契约**：palette、`G/O`、`J/K`、`Space` peek、`X` 选择、审批
   `A/D` + `Cmd/Ctrl+Enter`、`Esc` 阶梯、`?`、IME guard；每个方向都必须能
   用键盘完成核心任务。
5. **需要维护者拍板的点**：
   - 主表面是 transcript-first 还是 task-first？（本文倾向 transcript-first +
     Needs you + review lane）
   - 右侧只保留一个上下文 rail，还是允许并排多个 pane？（本文倾向一个）
   - MVP 键盘集是“小语法 + 可发现”，还是先做全量可配置？（本文倾向前者）
   - 中文正文/元信息的字号与密度默认值。
   - Diff 的 reviewed / feedback / approval 具体语义与提交路径。

下一轮调研建议做“上手核验”：在可行环境中截取 Orca、Herdr、Codex、Claude
Desktop、dsh Web 的真实界面，重点看默认密度、侧栏行高、diff 工具栏、审批卡
层级与键盘焦点环。本轮文档的视觉判断只能作为方向，不应直接变成像素规格。

## 十、证据边界与未决问题

- **视觉判断多为推断。** 没有对 Orca、Herdr、Codex App、Claude Desktop 做
  像素级截图比对；Linear 的精确字号/字重/间距没有官方公开规范，第三方拆解
  只作方向参考。
- **dsh 版本差异。** 本文读 master；Metis 锁 0.2.2-rc.3，`ui-session-panel`、
  `ui-primitives`、`ui-dockkit` 等包在锁文件中的可用性不同，落地前要按 rc.3
  复核。
- **Herdr 与 herder 的名称歧义。** 若维护者指的是 herder.sh，跨机器 task
  board/账号 failover 是另一条参考线；本文以 herdr.dev 为主。
- **Claude agent view / fullscreen 是 research preview。** 交互与快捷键可能
  变化，不能按版本号硬编码。
- **Codex 的 todo 在官方文档中未见常驻 checklist。** 本文把它标为“未见”，
  不是“确定不存在”。
- **Metis 的键位表是候选起点，不是最终规范。** 需要中文 IME、非美式键盘、
  200% 文本缩放和真实任务的验证。

## 来源

### dsh / dsh-TUI

- <https://github.com/deepseek-ai/deepseek-harness>（`master` @ `841f76d`）
- [ui-layout](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-layout/README.md)
- [ui-sidebar](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-sidebar/README.md)
- [ui-workspace](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-workspace/README.md)
- [ui-sidebar-right](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-sidebar-right/README.md)
- [ui-chat](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-chat/README.md)
- [conversation-nodes](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-chat/src/client/conversation-nodes/README.md)
- [ui-approval](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-approval/README.md)
- [ui-deliverables](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-deliverables/README.md)
- [ui-session-panel](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-session-panel/README.md)
- [ui-tool](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-tool/README.md)
- [shortcuts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/shortcuts/README.md)
- [docs/web-styling.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/web-styling.md)
- [docs/subsystems/conversation.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/conversation.md)
- [dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI)
- [dsh-TUI interaction](https://github.com/ccch1mneyyy/dsh-TUI/blob/main/docs/interaction.en.md)

### Claude Code

- [Interactive mode](https://code.claude.com/docs/en/interactive-mode)
- [Keybindings](https://code.claude.com/docs/en/keybindings)
- [Permissions](https://code.claude.com/docs/en/permissions)
- [Permission modes](https://code.claude.com/docs/en/permission-modes)
- [Sessions](https://code.claude.com/docs/en/sessions)
- [Subagents](https://code.claude.com/docs/en/sub-agents)
- [Agent view](https://code.claude.com/docs/en/agent-view)
- [Fullscreen](https://code.claude.com/docs/en/fullscreen)
- [Desktop](https://code.claude.com/docs/en/desktop)

### Codex

- [Projects](https://learn.chatgpt.com/docs/projects)
- [Environments and modes](https://learn.chatgpt.com/docs/environments/modes)
- [Git worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees)
- [Code review](https://learn.chatgpt.com/docs/code-review)
- [Permission modes](https://learn.chatgpt.com/docs/permission-modes)
- [Notifications](https://learn.chatgpt.com/docs/notifications)
- [Long-running work](https://learn.chatgpt.com/docs/long-running-work)
- [Commands reference](https://learn.chatgpt.com/docs/reference/commands)
- [Developer commands](https://learn.chatgpt.com/docs/developer-commands?surface=cli)
- [Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- [Introducing the Codex app](https://openai.com/index/introducing-the-codex-app/)

### Orca

- <https://orca.dev/>
- <https://github.com/stablyai/orca>
- [Worktrees](https://orca.dev/docs/model/worktrees)
- [Tabs, panes & splits](https://orca.dev/docs/model/tabs-panes-splits)
- [Agents & sessions](https://orca.dev/docs/model/agents-sessions)
- [Quick Open & Jump Palette](https://orca.dev/docs/model/quick-open)
- [Diff viewer](https://orca.dev/docs/review/diff-viewer)
- [Annotate AI Diff](https://orca.dev/docs/review/annotate-ai-diff)
- [Attribution](https://orca.dev/docs/review/attribution)
- [Chat UI](https://orca.dev/docs/agents/native-chat)
- [Ways to run](https://orca.dev/docs/ways-to-run)
- [Orchestration](https://orca.dev/docs/cli/orchestration)

### Herdr

- <https://herdr.dev/>
- <https://github.com/herdrdev/herdr>
- [Concepts](https://herdr.dev/docs/concepts)
- [Keyboard](https://herdr.dev/docs/keyboard)
- [Agents](https://herdr.dev/docs/agents)
- [Connecting machines](https://herdr.dev/docs/connecting-machines)
- [Session state](https://herdr.dev/docs/session-state)
- [Mobile](https://herdr.dev/mobile)
- [Blog](https://herdr.dev/blog)
- [herder.sh](https://herder.sh/)（名称歧义时的补充）

### Linear 与键盘模式

- [A calmer interface for a product in motion](https://linear.app/now/behind-the-latest-design-refresh)
- [How we redesigned the Linear UI](https://linear.app/now/how-we-redesigned-the-linear-ui)
- [A design reset](https://linear.app/now/a-design-reset)
- [New command menu](https://linear.app/changelog/2019-12-18-new-command-menu)
- [Keyboard shortcuts help](https://linear.app/changelog/2021-03-25-keyboard-shortcuts-help)
- [Issues](https://linear.app/docs/creating-issues)
- [Custom Views](https://linear.app/docs/custom-views)
- [Inbox](https://linear.app/docs/inbox)
- [Triage](https://linear.app/docs/triage)
- [Reviews](https://linear.app/docs/diffs)
- [Superhuman command palette](https://blog.superhuman.com/how-to-build-a-remarkable-command-palette/)
- [Raycast Action Panel](https://manual.raycast.com/action-panel)
- [VS Code keybindings](https://code.visualstudio.com/docs/configure/keybindings)
- [Zed key bindings](https://zed.dev/docs/key-bindings)
- [NN/g: UI accelerators](https://www.nngroup.com/articles/ui-accelerators/)
