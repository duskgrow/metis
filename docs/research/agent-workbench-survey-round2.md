# 主流 Agent 工作台界面调研（第二轮）：工作台形态、审查面与键盘

调研日期：2026-11-30。

第一轮见[主流 Agent 工作台界面调研](agent-workbench-survey.md)。本轮通过 MCP
搜索与正文抽取核验官方文档、产品页和源码，重点回答三个问题：

1. 桌面端 Agent 工作台正在形成什么稳定形态？
2. Worktree Diff 审查面应该长什么样？
3. 键盘优先和 Metis 的多 Host / 跨设备特性如何组合，而不是照搬某一家？

**证据边界：** MCP 本身只提供搜索与正文抽取；本轮额外用本机 Chromium 无头
浏览器截取官方页面与真实产品图，并在独立的 headless Sway 会话中运行本机
`dsh web`。Orca、Claude Desktop、Codex app、Herdr native app 没有在本地安装，
它们的画面来自官方页面或可核验的上手教程；dsh 是本地真实运行。第七节列出
截取到的场景、观察与来源。视觉判断仍不直接变成像素规格。

## 结论

1. **桌面端正在收敛为“pane workbench + review lane + attention inbox”。**
   Claude Desktop 把 chat、diff、browser、terminal、file、plan、tasks、
   subagent 做成可拖拽 pane；Codex 把 thread、review、terminal、browser、
   file tree 做成 tab/pane；Orca 把 worktree、tab、pane 和 Agent Dashboard
   叠成 IDE 式工作台。单列 transcript 仍存在，但桌面产品的竞争焦点已经转到
   “多工作面如何不互相争夺注意力”。
2. **审查面是 Agent 工作台最值得投入的差异化表面。** Codex 的 review pane
   有五种 scope、行内评论、按 file/hunk stage/revert、mark viewed、多 repo；
   Orca 有 combined diff、行级评论批量发送、attribution、hunk/line staging；
   Claude Desktop 支持行内评论并一次提交多条。Metis 的 Worktree Diff 目前
   只有 Unified/Split 查看，缺口不是“再加一个按钮”，而是整个审查 lane。
3. **注意力模型正在从“状态灯”转向“是否需要我”。** Herdr 把 `done`（未读
   完成）与 `idle`（已看过）分开，并 roll-up 到 pane/tab/workspace；Orca 用
   `Needs You` 作为 dashboard 的一列、sidebar 计数和 palette 排序权重；
   Claude 用 agent view 按 `Needs input / Working / Completed / Failed /
   Stopped` 分组。Metis 应该只有一个 Needs you 收件箱，而不是多个 dashboard。
4. **键盘优先的正确形态是“语法 + 可发现性”，不是隐藏 chord。** dsh 有完整
   命令注册表但没有全局 palette；Herdr 是鼠标优先 + prefix；Claude 很深但
   学习曲线陡；Codex 有 command menu 但部分动作默认无键；Linear 的
   palette + 单键 + `G/O` + `?` 是目前最平衡的语法。Metis 应该取 Linear 的
   动作层，接 dsh 的阅读轴。
5. **Metis 的形态应该是“单主面 + 单上下文 rail + Needs you”。** 不做
   Claude Desktop/Orca 的任意 pane tree，也不做 dsh 的四栏 dockkit。多 Host
   和跨设备已经提供了足够的复杂度；首版应把 pane 数量压到“主视图 + 一个
   可切换的审查/上下文 rail”，把注意力留给真正需要决定的时刻。视觉证据
   支持这个形态，但也暴露出一个需要显式裁决的张力：体验正本把 Diff 定义为
   临时审查页，而 Codex/Claude 的截图都把 review 放在与 chat 并排的右栏。
   下一轮 brief 必须决定是保留临时页，还是把 review 提升为 rail。

## 一、Claude Desktop：从 transcript 变成 pane 工作台

第一轮主要看 CLI；本轮核验 Desktop 后，结论需要修正：**Claude Desktop 已经是
完整的工作台，而不只是 transcript。**

- Code tab 里每个 conversation 是一个 session，有自己的 chat history、project
  folder；sidebar 列出 session，可并行运行；支持 split view 和独立窗口。
  [desktop](https://code.claude.com/docs/en/desktop)
- pane 类型包括 chat、diff、browser、terminal、file、plan、tasks、subagent；
  可拖拽、调整大小、弹出到独立窗口；split view 中最后聚焦的 pane 有焦点，另一
  个 pane 变暗。[desktop#arrange-your-workspace](https://code.claude.com/docs/en/desktop#arrange-your-workspace)
- session details rail 用卡片显示“在哪运行、改了什么、正在跑什么、context
  用了多少”；这在信息结构上非常接近 Metis 需要的“Host/Worktree/执行/统计”
  四组事实。[desktop#see-session-details](https://code.claude.com/docs/en/desktop#see-session-details)
- 视图密度有 Normal / Thinking / Verbose 三档，`Ctrl+O` 循环；工具调用默认
  折叠为摘要，Verbose 显示每一步。[desktop#switch-view-modes](https://code.claude.com/docs/en/desktop#switch-view-modes)
- Diff 支持行内评论：悬停行号点 `+` 写评论，多条评论用 `Cmd/Ctrl+Enter`
  一次提交；`/code-review` 的 findings 以 file 分组的 card 呈现，可
  `Walk through in changes` 或 `Apply fixes`。[desktop#review-changes-with-diff-view](https://code.claude.com/docs/en/desktop#review-changes-with-diff-view)、
  [desktop#review-your-code](https://code.claude.com/docs/en/desktop#review-your-code)
- session 可以选择 Worktree；文件 pane 在 local session 可编辑，默认自动保存；
  Cloud/SSH/WSL 为只读。[desktop#run-a-session-in-its-own-worktree](https://code.claude.com/docs/en/desktop#run-a-session-in-its-own-worktree)
- 键盘：`Cmd+/` 帮助、`Cmd+N` 新 session、`Ctrl+Tab` 切 session、
  `Cmd+Shift+D` diff、`Cmd+Shift+B` browser、`Ctrl+\`` terminal、 `Ctrl+O` 密度、`Cmd+Shift+M/I/E` 权限/模型/effort；`Esc` 停止。[desktop#keyboard-shortcuts](https://code.claude.com/docs/en/desktop#keyboard-shortcuts)

**判断：** Claude Desktop 的方向是“把不同决策类型放到不同 pane”，代价是 pane
一多就回到“现在该看哪”的问题。Metis 应该吸收它的 session rail 和 review
card，但不做任意 pane tree。

## 二、Codex：任务控制面 + 独立审阅通道

第一轮的“任务/线程模型”判断在本轮得到确认，并补充了桌面端细节：

- OpenAI 把 Codex app 定位为 **“a command center for agents”**：agents 在按
  project 组织的独立 thread 中运行，可并行；在 thread 内 review 改动、评论
  diff、在编辑器中打开；内置 worktree，每个 agent 在隔离副本上工作；app 承接
  CLI/IDE 的 session history 与配置。
  [Introducing the Codex app](https://openai.com/index/introducing-the-codex-app/)
- review pane 支持 `Unstaged / Staged / Commit / Branch / Last turn` 五种
  scope；多 repo project 可切换 repo；行内评论、按 file/hunk stage/unstage/
  revert、`Mark as viewed`；PR review 有 `Summary / Changes / Checks / Stack`，
  失败的 checks 可 `Fix` 附加到 chat。[code-review](https://learn.chatgpt.com/docs/code-review)
- 审批的核心仍然是 **sandbox 边界与“谁来审”分离**：`Ask for approval` 换成
  `Approve for me` 不会扩大 sandbox。[permission-modes](https://learn.chatgpt.com/docs/permission-modes)
- Activity view / 通知 / next-attention 快捷键把“哪个 chat 需要我”做成可键盘
  到达的动作；goal progress row 在 composer 上方。[notifications](https://learn.chatgpt.com/docs/notifications)、
  [long-running-work](https://learn.chatgpt.com/docs/long-running-work)

**判断：** Codex 的 review pane 是目前最完整的 review 工作面；它的弱点是
“面太多”，以及 keyboard 可发现性不一致。Metis 应借 review pane，不借多面
碎片化。

## 三、Orca：worktree 卡片就是任务行

本轮核验了 Orca 的 worktree、diff、sidebar 和 jump palette，确认它是
**“以 review 为中心的 ADE”**：

- 每个 task 一个 `git worktree`；worktree 卡片在 sidebar 中按 project 分组，
  显示 branch、agent、任务摘要、model、elapsed、状态 glyph、linked
  PR/issue、子 worktree 的 `N children`。[worktrees](https://orca.dev/docs/model/worktrees)
- 创建 worktree 是后台任务：对话框立即关闭，sidebar 出现 progress row，
  tab 显示 setup 状态；失败可 Retry；可取消。`Run on` 选择 Local / SSH /
  Remote / Cloud，`Project` 保持 `Add a new project` 常驻。[worktrees](https://orca.dev/docs/model/worktrees)
- diff viewer：combined diff（staged/unstaged/untracked）、双侧行号、image
  diff、三方 merge、hunk/line staging、whitespace、collapse unchanged、word
  wrap、file tree、scope 切换；键盘 `j/k` 文件、`n/p` hunk、
  `F7/Shift+F7` change、`s` stage、`c` 评论。[diff-viewer](https://orca.dev/docs/review/diff-viewer)
- Annotate AI Diff：行级评论 pin 在精确行，`Send to agent` 把多条评论合成一个
  prompt，评论在 agent 修改后保留，可 Resolve / 再 review；Attribution gutter
  标记 agent 写过的行。[annotate-ai-diff](https://orca.dev/docs/review/annotate-ai-diff)、
  [attribution](https://orca.dev/docs/review/attribution)
- 首页 mock 展示了 sidebar worktree 卡片、并行 agent、split pane、jump
  palette、queue、usage/accounts、mobile、bots 等完整表面；文案强调
  “Worktrees, terminals, browser, and CLI in one app”。[orca.dev](https://orca.dev/)

**判断：** Orca 的“worktree 卡片 = 任务行”是 Metis 最应该借的对象模型；但
Orca 有六个入口争夺注意力、默认 bypass 审批、审批不是对象，这些不要借。

## 四、Herdr：注意力运行时，而不是审查工作台

本轮核验了 Herdr 的 concepts、keyboard 和首页，确认：

- 结构是 `workspace → tab → pane`；agent 是 pane 内被识别的进程；状态
  roll-up 到 pane → tab → workspace。[concepts](https://herdr.dev/docs/concepts)
- 状态是 `blocked / working / done / idle / unknown`；**`done` 是“完成但未看”，
  `idle` 是“完成/等待且已看过”**；每个 client 各自记录 seen，一台设备看过不
  清另一台设备的 Done。[concepts](https://herdr.dev/docs/concepts)
- 多机：每台机器保留自己的 server/session/进程；断线时 cached 状态 dimmed、
  输入禁用，重连后恢复；所有机器出现在同一个 sidebar。[herdr.dev](https://herdr.dev/)
- Native app 和 TUI 不共享 agents；native app 有 `Ctrl/Cmd+Shift+P` command
  palette 与 `keys.json`；TUI 是 mouse-native + `ctrl+b` prefix +
  `prefix+?` 可搜索帮助 + goto picker 状态过滤。[keyboard](https://herdr.dev/docs/keyboard)
- 首页的移动端 Inbox 截图按 `needs you → done → working → idle` 排序；agent
  可以改 layout/keys/themes；`herdr-core` 让 agent 在关窗后继续运行。
  [herdr.dev](https://herdr.dev/)

**判断：** Herdr 的 `done`/`idle`、per-device seen、多机 cached 诚实，是 Metis
跨设备注意力模型的最佳参考；但它没有 task/diff/approval 对象，不能作为审查
工作台模板。

## 五、dsh：信息流仍是第一参考，键盘不是

本轮用官方 Web UI walkthrough 和源码复核：

- Home：左侧 `新会话` + workspaces + conversation sidebar；中间输入框；
  输入框右下角是模型选择；左下角账号/设置。[qcode walkthrough](https://docs.qcode.cc/en/docs/ide/deepseek-harness)
- Web 端是三栏 AppFrame：左栏导航、中栏 Session 阅读轴、右栏按 Session
  保存的 tab 面；右栏是“占一列的工作台”，不是浮层；打开时先让出空间、再压缩
  中栏，并为中栏保底 400px。[ui-layout](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-layout/README.md)
- Turn 解剖、三级折叠、回复在折叠外、四档 Work details、独立折叠时机、Turn
  tail changed-files 卡、审批接管 composer，均已在第一轮源码核验。[conversation-nodes](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-chat/src/client/conversation-nodes/README.md)、
  [ui-approval](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-approval/README.md)、
  [ui-deliverables](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-deliverables/README.md)
- 键盘：完整命令注册表（按设备 profile、可编辑/fixed、双键 chord、冲突检测），
  但没有全局命令面板；`Mod+K` 是 Session 搜索；指针假设很深。
  [shortcuts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/shortcuts/README.md)

**判断：** Metis 取 dsh 的信息流和阅读轴，不取它的指针优先和右栏复杂度。

## 六、横向对比：工作台形态、审查、注意力、键盘

| 维度              | Claude Desktop                     | Codex app                             | Orca                                        | Herdr                                | dsh Web                       | Linear                    |
| ----------------- | ---------------------------------- | ------------------------------------- | ------------------------------------------- | ------------------------------------ | ----------------------------- | ------------------------- |
| 工作台形态        | pane workbench + session rail      | thread + review/terminal/browser tabs | IDE 三栏 + dashboard/feed                   | terminal workspace + sidebar         | 三栏 + 右栏 tab               | 列表/详情 + Inbox/Reviews |
| 任务对象          | session                            | project → chat/thread                 | project → worktree                          | workspace/tab/pane                   | workspace → session           | issue/project/cycle       |
| 审查面            | diff pane + 行内评论               | review pane：scope/hunk/comments      | worktree diff + 行评论/批量发送             | 无核心 diff                          | Turn tail + changes-review    | Reviews + guided review   |
| 注意力            | agent view 状态分组 + session rail | Activity + next-attention             | Needs You + glyph                           | roll-up + done/idle                  | pendingInteraction 单值       | Inbox vs Triage           |
| 键盘              | 深但陡，Desktop 有 palette/快捷键  | command menu + slash + keymap         | Cmd 加速 + 两个 palette                     | mouse-native + prefix                | 命令注册表，无全局 palette    | palette + 单键 + G/O      |
| 多机/远程         | per-surface + teleport             | Local/Worktree/Cloud                  | Host badge + Run on                         | 多机同一 sidebar + cached 诚实       | Host 有，但 UI 未一等         | 无                        |
| 适合 Metis 的部分 | session rail、review card、密度档  | review pane、worktree 生命周期        | worktree=task、host、Needs You、review 闭环 | done/idle、per-device seen、多机诚实 | Turn 解剖、工件架、审批作用域 | 视觉/动作模型、peek、选择 |

## 七、实际截图与视觉核验

### 7.1 方法与证据范围

- **官方页面/文档**：用本机 Chromium headless（1440px 宽，固定窗口）截取
  Orca 首页、Herdr 首页与移动页、Linear 2026 刷新与 Reviews 文档、Claude
  Desktop 文档、Codex 文档镜像。
- **真实应用截图**：Codex 采用 Flavio Copes 上手教程中的真实 Codex app 截图
  （app、prompt panel、plan、review、inline comment、git actions、settings、
  terminal、browser annotations），该教程是第三方来源；Claude Desktop 采用
  Anthropic 官方发布图（经 chasingnext 转载）；Orca 采用官网产品图与 Annotate
  AI Diff 文档内截图；Herdr 采用官网产品图/移动端图。
- **本地运行**：dsh Web 在本机独立 `DSH_HOME` 下真实启动，截取 home、
  first-run、plugins；没有安装 Orca、Claude Desktop、Codex app 或 Herdr
  native app。
- **产物位置**：`target/design/research/`（gitignored）。竞品截图只用于本次
  研究，不入库、不当作交付物；需要长期保留的证据只写来源 URL 与观察。

### 7.2 场景与观察

| 产品   | 场景                          | 本地产物（示意）                                                                              | 观察                                                                                                                                                                                                                           |
| ------ | ----------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Orca   | 并行 agent + worktree 侧栏    | `orca-hero.png`                                                                               | 近黑 IDE 三栏；左栏 worktree 卡片带 branch、agent/model、elapsed、状态、子 worktree；中栏 chat + 两个 agent tab；右栏任务 detail/activity；底部账号限额与 hosts；信息密度接近专业 IDE。                                        |
| Orca   | agent 等输入 + 移动通知       | `orca-bots.png`、`orca-mobile.png`                                                            | chat 内出现 “Asked you about …”；右侧 activity 时间线与评论框；“Claude needs input” 手机通知；attention 以行内提示 + 手机推送出现，不是模态。                                                                                  |
| Orca   | diff 行评论                   | `orca-annotate.png`                                                                           | 代码 diff 内行级评论浮层，顶部 “Send notes to agent”；工具栏有 unified/split、文件选择器；评论 pin 到精确行；没有独立 Chat 摘要。                                                                                              |
| Orca   | split / jump / 预览           | `orca-agent-first-top.png`、`orca-agent-first-a.png`                                          | split pane、Cmd-J palette、文件拖入 prompt、design mode、rich preview、mobile emulator、usage、automations、computer use、plugins；功能入口很多，chrome 也重。                                                                 |
| Herdr  | 工作台与多机                  | `herdr-home.png`                                                                              | terminal-first 的 sidebar + pane 网格；sidebar 行有状态与相对时间；多机并列；首页 gallery 强调“每个窗口可不同”；不是 review 工作台。                                                                                           |
| Herdr  | 移动 Inbox / 终端             | `herdr-mobile.png`                                                                            | Inbox 按 `Needs you / Done / Working / Idle` 分组，蓝点未读，底部终端键条；`done` 与 `idle` 的区分在真实界面里很清楚。                                                                                                         |
| Codex  | app 默认 / composer           | `source/codex-app.webp`、`codex-prompt-panel.webp`                                            | 极浅、极简、近乎写作应用；左侧 sidebar 只放 New chat/Search/Plugins/Automations/Projects/Chats；中间大面积留白 + 居中 composer；composer 一行含 project、Local、branch、permission、model、voice。视觉上最接近 Linear 的安静。 |
| Codex  | plan gate                     | `source/codex-plan-ready.webp`                                                                | Plan 作为卡片嵌在 chat；下方 “Implement this plan?” 选项 + Skip；plan 与执行是两个明确阶段，不是弹窗。                                                                                                                         |
| Codex  | 完成 + review                 | `source/codex-agent-finished.webp`、`codex-review-diff.webp`                                  | 完成卡显示 Edited files、行数、Undo、Review；右侧 Review pane 有 scope、文件统计、unified diff；chat 与 review 并排。                                                                                                          |
| Codex  | 行评论 / git actions          | `source/codex-inline-comment.webp`、`codex-git-actions.webp`                                  | 行号旁 `+` 打开 Local comment，可 Request change；review pane 顶部 Commit/Push 菜单；同一画面左侧 chat 出现 “Awaiting approval” 与 Yes/Yes don't ask/No 的审批卡。                                                             |
| Codex  | settings / terminal / browser | `source/codex-settings-general.webp`、`codex-terminal.webp`、`codex-browser-annotations.webp` | Settings 是左侧分组 + 右侧卡片列表；terminal 是右侧 tab；browser annotation 直接在页面上选区并输入 prompt。整体以浅色、细边框、少量蓝色强调。                                                                                  |
| Claude | chat + diff pane              | `source/claude-panes.jpg`                                                                     | 深色；左栏 session list（Today/Yesterday/Older），中栏 chat + plan bullets + “Edited 3 files” 卡，右栏 `cart.spec.ts` diff；composer 在底部；右栏可独立弹出。                                                                  |
| Linear | 2026 刷新                     | `linear-refresh.png`                                                                          | 侧栏降亮、tab 紧凑、图标减量、边框软化；真实产品图显示“导航退后、内容前进”的效果；标签/列表仍保持密度。                                                                                                                        |
| dsh    | home / plugins                | `dsh-env-after1.png`、`dsh-int-after.png`                                                     | 浅色、居中 hero 输入区；sidebar 极简（新会话、插件、自动化任务、更多、工作区）；plugins 页是标准分组列表 + 开关 + 实验性 badge；信息流在无 session 时不可见。                                                                  |
| Metis  | 当前基线                      | `docs/design/evidence/golden/...`                                                             | 见第一轮批评：侧栏像调试表单、header 有 dev 开关、时间线平铺、工具卡 raw dump、composer/审批层级弱。                                                                                                                           |

### 7.3 视觉结论

1. **视觉上存在两个极。** Codex app 与 Linear 是“安静、浅色、排版驱动”；
   Orca 与 Herdr 是“近黑、终端/IDE、信息密集”；Claude Desktop 在两者之间，
   深色但比 Orca 克制。Metis 若坚持 Linear 风格，应明确站在安静的一极，
   只让状态色和 review 面承担重音。
2. **“主面 + 右栏”被 Codex 和 Claude 同时验证。** 两者的 chat 与 review/diff
   并排，而不是把 diff 做成全屏 tab；这比 Orca 的多 pane tree 更容易保持
   阅读轴。Metis 的“单主面 + 单 rail”方向成立。
3. **review pane 的解剖很稳定。** scope/统计/文件路径 → unified/split → 行号
   与 diff → 行评论 → commit/PR 动作。Codex 的 review pane 最清晰；Claude
   的右栏更窄，适合 chat-first；Orca 的 diff 更重、更适合 power user。
4. **composer 是紧凑卡片，不是 hero。** Codex/Claude/Orca 都把 project、
   branch、permission、model 放在 composer 附近；dsh 的居中 hero 是首页形态，
   不是持续工作台。Metis 应避免大留白 hero。
5. **审批是行内卡，不是模态。** Codex 在 chat 里显示 Yes/Yes don't ask/No 与
   Submit；dsh 让审批接管 composer；Claude 用 permission mode。Metis 的 dock
   方向正确，但需要更清楚的 scope/preview 与两步确认。
6. **attention 需要独立入口。** Herdr 的移动 Inbox、Orca 的 Needs You、
   Codex 的 “Awaiting approval” 与 activity 都在证明：不要靠颜色大灯，靠一个
   可排序、可键盘到达的待办入口。
7. **中文密度不能照搬。** Orca 的行高/字号在 1440 桌面截图中已经偏小；
   Codex 的留白更大但英文密度低。Metis 需要中文优先的 13–14 UI / 14–15
   正文 / 12 元信息，不能直接复制 Orca 或 Codex 的字号。
8. **Diff 的位置需要裁决。** 体验正本说 Diff 是临时审查页；视觉证据
   （Codex/Claude）支持把 review 放在与 chat 并排的右栏。两者可以折中为
   “Session 主面 + 可切换的 review rail，rail 关闭后回到来源 Session”，
   但这是对体验契约的修改，必须在下一轮 brief 中显式决定。

## 八、对 Metis 的设计含义（第二轮）

### 8.1 工作台形态：单主面 + 单上下文 rail

- **不做任意 pane tree。** Claude Desktop/Orca/Codex 的 pane 是强大的，但它们
  也把“现在该看哪”变成新问题；Metis 首版应固定为“主视图 + 一个可切换的
  rail”。rail 的 tab 类型先限制为 Diff、Subagent、Environment/Facts 三类。
- **主视图保留 Session / Diff / Subagent 三种。** 不新增顶级视图；把
  Trajectory/Ledger 作为 Session 内的密度/投影选项，而不是第四个主视图。
- **rail 是工作台，不是浮层。** 参考 dsh：打开时占一列，中栏让位，面板取
  页面地面色和正文字号；关闭后中栏恢复。不要做浮动 pane、拖拽 split、
  per-session 布局持久化。
- **Host/Worktree 上下文常驻但不喧宾夺主。** header 只放 Host freshness、
  Project/Worktree、Session 标题和主动作；详细元数据进 rail 的 Facts。

### 8.2 审查面：Worktree Diff 升级为 review lane

- **位置先裁决**：视觉证据支持 chat + review rail（Codex/Claude）；体验正本
  仍把 Diff 定义为临时审查页。下一轮 brief 应把“临时页”和“右栏 rail”都画出
  来，由维护者选；在裁决前不改体验正本，也不把 rail 当成既成事实。
- **文件树 + scope 选择**：combined / staged / unstaged / last turn /
  start-from，参考 Codex 与 Orca；Metis 的 Worktree Diff 属于 Worktree，不属于
  Session，返回路径仍恢复来源 Session。
- **行内评论 + 批量发送**：评论 pin 到精确行，`Send feedback` 一次合成一个
  prompt；Mark reviewed 只改变审查状态，Feedback 不自动 reviewed，Approval
  不因 Feedback 自动发生。
- **hunk/line 操作**：stage/unstage/revert 先作为只读审查动作，不做 Git 写入，
  直到 Host 具备明确能力；不要把“查看 diff”偷换成“应用补丁”。
- **诚实状态**：binary / too large / timeout / >5000 lines / file unavailable /
  retry，参考 dsh 的 deliverables；一句“这是该 Turn 的快照，不是当前文件”
  必须保留。
- **键盘**：`J/K` 文件、`N/P` hunk、`R` reviewed、`C` comment、
  `Cmd/Ctrl+Enter` 提交反馈、`Cmd/Ctrl+B` split/unified、`Esc` 返回来源。

### 8.3 注意力：一个 Needs you，不是多个 dashboard

- 条目类型：待审批、待回答、可恢复失败、待审查、Queue ready、跨设备冲突。
- 每条带 Host、Project、Worktree、Session、来源设备、等待时长；打开后恢复
  对应 Host 上下文。
- `seen` 是 per-device 的；一台设备看过不清另一台的未读。
- 审批是对象：`id / origin / kind / scope / risk / preview / expires /
  options`；`Allow once / Allow for session / Deny`，高风险两步确认。
- 运行中的 Session 只是状态，不进入 Needs you；常规流式输出不制造通知。

### 8.4 键盘：Linear 的动作层 + Metis 的领域

- 全局：`Cmd/Ctrl+K` palette；`?` 可搜索帮助；`Esc` 分层关闭；
  `Cmd/Ctrl+[`/`]` 前进后退。
- 导航：`G` + `H/P/S/I/D/Q` 去 Host/Project/Session/Inbox/Diff/Queue；
  `O` + `S/P/D` 开对象；which-key + 超时取消。
- 列表/时间线：`J/K` 移动高亮；`Space` peek；`X` 选择；`Esc` 清除；
  transcript 不用 `X` 抢文本选择。
- Composer：`Enter` Send/Queue；`Cmd/Ctrl+Enter` Send now/steer；
  中文 IME 组合期间不触发任何单键/序列。
- 审批：`A/D` 只选择，`Cmd/Ctrl+Enter` 确认；没有全局 Allow/Deny 单键。
- 所有动作从同一个 Action Registry 生成，按钮/菜单/palette/快捷键共享
  `ActionId / scope / when / enabled+reason / danger / default keys`。

### 8.5 视觉：Linear 的原则，中文的尺度

- 侧栏比主区低一档对比；header 只留上下文与主动作；减少边框和装饰图标。
- 排版建层级：UI 13–14、正文 14–15、元信息 12；代码/路径/时长等宽 +
  tabular numerals；不复制 Linear 的 13px/510 英文密度。
- 一个低饱和强调色；待处理琥珀、危险红只用于语义；过程行静止时降低对比，
  悬停才升到 secondary；状态始终“文字 + 图标 + 颜色”。
- 普通内容面扁平；palette/审批详情/peek/模态才 elevation；1px 边框只表达
  作用域。
- 密度三档 + 独立“完成后折叠”开关；阅读偏好跟人，布局偏好跟设备。

### 8.6 差异化：不要把 Metis 做成任何一家的复制品

| 特性          | 参考                                      | Metis 应该不同在哪                                                                |
| ------------- | ----------------------------------------- | --------------------------------------------------------------------------------- |
| 多 Host       | Orca Host badge、Herdr 多机 sidebar       | Host 是导航第一层；每个对象带 freshness；cached dimmed + 输入禁用                 |
| 跨设备审批    | Claude Remote Control、herder 聊天审批    | 审批对象可路由、带来源/scope/expiry；per-device seen；旧决定一致失效              |
| Worktree Diff | Codex review pane、Orca diff、Claude diff | review lane 以 Worktree 为归属，Session 只是来源；reviewed/feedback/approval 三分 |
| 只读 Subagent | Claude Explore/Plan、Herdr helper         | 能力强制只读 + UI badge + 结构化 findings + 审批升级到 parent                     |
| Session Queue | Orca queue cards、Codex steer/queue       | Queue 常驻 rail；queue/steer/interrupt 三动词；失败暂停；跨 reconnect 恢复        |
| 键盘优先      | Linear、Herdr `?`、Codex palette          | 真正的 keyboard-first 桌面：palette + 直接键 + G/O + peek + 显式选择              |

## 九、下一轮与需要拍板的点

本轮已完成文档/源码与视觉截图核验。下一轮直接进入 `workbench-shell` 的
设计定方向：

1. 写一页 brief：任务是“在一个 Session 里阅读 Agent 工作、做决定、审查改动”；
   现状问题用 7.3 的视觉结论，不再重复泛泛的“设计不好”。
2. 出三个方向（文档流 / 过程卡 / 审查优先分栏），用 7.2 的真实场景做代表
   内容；每个方向都必须能用键盘完成核心任务。
3. 由维护者选方向后，再实现选定构图和 Turn/Process/Tool；不要在设计方向
   确定前做大规模像素修补。

需要维护者拍板：

- **Diff 的位置**：临时审查页，还是 Session 右栏的 review rail？这是本轮
  视觉证据与体验正本之间唯一的显式冲突，必须优先决定。
- 主表面是 transcript-first 还是 task-first？（本文倾向 transcript-first +
  Needs you + review rail）
- rail 是单一上下文面，还是允许两个 pane 并排？（本文倾向一个）
- MVP 键盘集是“小语法 + 可发现”，还是先做全量可配置？（本文倾向前者）
- Worktree Diff 的 reviewed / feedback / approval 语义与提交路径。

## 来源

### 本轮新增/复核

- [Claude Code Desktop](https://code.claude.com/docs/en/desktop)
- [Claude Code diff review](https://code.claude.com/docs/en/desktop#review-changes-with-diff-view)
- [Codex: Introducing the app](https://openai.com/index/introducing-the-codex-app/)
- [Codex code review](https://learn.chatgpt.com/docs/code-review)
- [Codex permission modes](https://learn.chatgpt.com/docs/permission-modes)
- [Orca worktrees](https://orca.dev/docs/model/worktrees)
- [Orca diff viewer](https://orca.dev/docs/review/diff-viewer)
- [Orca Annotate AI Diff](https://orca.dev/docs/review/annotate-ai-diff)
- [Orca homepage](https://orca.dev/)
- [Herdr concepts](https://herdr.dev/docs/concepts)
- [Herdr keyboard](https://herdr.dev/docs/keyboard)
- [Herdr homepage](https://herdr.dev/)
- [Herdr mobile](https://herdr.dev/mobile/)
- [Codex desktop tutorial（含真实截图）](https://flaviocopes.com/codex/)
- [Claude Code Desktop pop-out panes（官方发布图）](https://chasingnext.com/updates/pop-out-panes-in-the-claude-code-desktop-app)
- [DeepSeek Harness Web UI walkthrough](https://docs.qcode.cc/en/docs/ide/deepseek-harness)
- [dsh ui-layout](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-layout/README.md)
- [dsh conversation-nodes](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-chat/src/client/conversation-nodes/README.md)
- [dsh ui-approval](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-approval/README.md)
- [dsh ui-deliverables](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-deliverables/README.md)
- [Linear 2026 refresh](https://linear.app/now/behind-the-latest-design-refresh)
- [Linear Reviews](https://linear.app/docs/diffs)

第一轮的完整来源见[主流 Agent 工作台界面调研](agent-workbench-survey.md#来源)。
