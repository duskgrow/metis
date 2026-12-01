# 设计证据闭环

本目录把设计判断变成可审计的规则、来源与处置。规则正本是
[`catalog.toml`](catalog.toml)，不是外部工作包，也不是 `rules/` 里的说明文章。

## 正本与索引

- 体验语义：[工作台体验与设计边界](../workbench-experience.md)
- 组件契约：[工作台原生组件契约](../workbench-component-contracts.md)
- 决策：[ADR 0014：采用设计证据闭环](../decisions/0014-adopt-design-evidence-loop.md)
- 来源：[`sources.lock.toml`](sources.lock.toml)
- 处置：[`dispositions.toml`](dispositions.toml)
- 规则：[`catalog.toml`](catalog.toml)
- 规则到实现的映射：[`checks.toml`](checks.toml)
- 例外登记：[`lint-allow.toml`](lint-allow.toml)
- 缺陷注入：[`fixtures/defects/`](fixtures/defects/)
- 已提交证据索引：[`evidence/index.toml`](evidence/index.toml)
- 外观账本：[`ledger.md`](ledger.md)
- 审批 dock 决策：[ADR 0015](../decisions/0015-approval-dock-pattern.md)
- tool-call 卡决策：[ADR 0016](../decisions/0016-tool-call-card.md)
- composer 高度决策：[ADR 0017](../decisions/0017-composer-height-policy.md)
- workbench shell 决策：[ADR 0018](../decisions/0018-workbench-shell-document-flow.md)
- 规则说明：[tokens](rules/tokens.md)、[layout](rules/layout.md)、
  [states](rules/states.md)、[copy](rules/copy.md)
- 竞品界面与键盘调研（2026-11-30）：[第一轮](../research/agent-workbench-survey.md)、
  [第二轮](../research/agent-workbench-survey-round2.md)

## 执行层

`just ci` 在原有检查之后运行三条设计门：

| 命令                    | 检查什么                                                                                                                                     | 失败时                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `xtask design lint`     | `workbench/**` 的裸颜色、裸像素、图标名称、主题写路径、滚动、混排                                                                            | 退出 1，输出 `file:line RULE-ID`                 |
| `xtask design coverage` | 来源章节 ↔ 处置、规则 ↔ check、prose checkpoint、例外有效期                                                                                  | 退出 1，按文件 / 条目 / 缺什么 / 怎么补 四段输出 |
| `xtask design selftest` | 13 个缺陷注入是否被对应门捕获                                                                                                                | 自动捕获 < 10 或 patch 失效时退出 1              |
| `xtask design metrics`  | 合规率、门捕获率、返工率、规则存活率的仓库基线                                                                                               | 只报告，不阻断                                   |
| `xtask design check`    | 无参数：`evidence/golden/` 是否全部被索引且哈希一致；`--run`：brief 与采集匹配；pattern run 再加四状态、pick、结构门、before/after 与 review | 退出 1，指出缺什么与下一步                       |

`design lint --report` 只打印基线，不阻断；`--rule <check-id>` 用于单条调试。
`just ci` 用 `design lint --deny-warnings` 运行，因此草稿里的裸像素与混排也会阻断；
本地直接运行 `design lint` 是只看报告的模式。
`design coverage` 把没有实现的 `enforced_by` 视为失败，除非 `checks.toml` 明确
写了 `pending = "PR-n"` 或 `pending = "YYYY-Qn"` 和原因。当前 39 条规则里
27 条有可执行实现、6 条明确 pending、6 条是 prose（由 review checkpoint 承接）。
这个数字是状态，不是成绩：pending 的规则在对应实现落地前不会假装已执行。
`YYYY-Qn` 是带截止日的延期，季度结束后 `design audit` 会把它报为过期。STA-07
（选中态形状）由 `design-lint/selection-shape` 拦截「选中分支里加左边框/左彩条」
这一已知退化；STA-09 断言 tool-call 卡在四个状态下都保留参数、工作目录、原因与
输出；其余选中形状仍由评审与截图证据承担。

## 季度 audit

`just design-audit`（`cargo xtask design audit`）是季度复核入口，不进 `ci`：

- 列出每个来源的 pin、章节与处置数量、验证回执和到期状态；
- 对仓库内来源比较锁定 commit 与工作树的标题，指出新增与删除的章节；
- 列出所有规则仍为 pending 的处置，以及 pending 规则和原因；
- 计算规则存活率；低于 60% 时退出 1。

默认离线且只读。`--refresh` 用 `git ls-remote` 询问外部 Git 来源的当前 HEAD；
不可达的来源按 `unreachable <date>` 报告，规则不失效。审计不会自动改写
`sources.lock.toml`：来源是否过期、pin 是否移动，仍由人复核后提交。

## 静态 lint 的边界

`design lint` 是词法级扫描，不是编译器：

- `theme.rs` 是 token 正本，裸颜色与裸像素在这里跳过；
- `preview.rs` 与 `*tests.rs` / `tests.rs` 是 fixture，整文件跳过；内联
  `#[cfg(test)] mod` 由词法器标记后跳过；
- 裸像素指 `px(<数字字面量>)`；`px(SIDEBAR_WIDTH)` 是命名常量，留给 token 化
  改造，不计为裸像素；
- 图标名称要求同一语句里出现 `.aria_label(` 或 `.label(`；tooltip 是描述，不是名称；
- 滚动所有权按函数统计 `overflow_y_scroll()`，同一函数多于一个即报；
- 混排只检查单个字符串内同时出现 CJK 与拉丁字母；surface 级语言一致性仍是
  review checkpoint。

这些是启发式，可能漏报。它们的目标是让常见退化为构建失败，而不是替代编译期
类型和人工评审。新增语法或新组件时，先补 fixture 再改规则。

## 运行状态

`design new` 只生成 brief 模板，不把空模板的哈希写进 `state.json`；第一次
`capture` 才记录作者写好的 brief。capture 之后再改 brief 必须用
`design new <slug> --refresh-brief` 显式刷新，并重新 capture；刷新会清掉
capture 标记，`check --run` 在重新采集前拒绝验证。`local` 与 `baseline` run
只校验 brief 与状态采集，pick、结构门、before/after 与 review 只属于 pattern
run。

## 例外

`lint-allow.toml` 的每一条都必须有 `rule`、`file`、`owner`、`reason`、
`expires` 和至少一个 `match`（源码行子串）。匹配按 rule + file + 行内容进行：

- 命中但没有登记 → lint 失败；
- 登记了但没有任何命中 → coverage 失败（白名单比代码活得久）；
- `expires` 早于今天 → lint 与 coverage 都失败。

例外是带回收日期的技术债，不是静音开关。修复后删除对应条目，不要提高上限。

## 证据与 selftest

`design selftest` 在 `target/design/selftest/worktree` 建一个 detached worktree，
同步当前工作树（未提交时也成立），逐个应用 `fixtures/defects/*.patch`，运行
对应 check，要求它以预期规则 ID 或测试名失败。当前 13 个注入全部有自动门；
`05-selection-left-bar` 由 `design-lint/selection-shape` 捕获，
`13-card-status-invisible` 由 `card_states_carry_distinct_text` 捕获。完整一轮
会把 `caught / total` 写进 `target/design/selftest/last.json`，供
`design metrics` 读取。deferred 只留给尚未落地的门，仍会做 `git apply --check`。

`design check` 无参数时只校验已提交的证据索引。`--run <slug>` 校验一次
试点的完整链：必需状态截图与确定性、pick 原话与方向距离、bounds/最小窗口/
文本缩放门、polish-log、before/after 哈希与隔离 `review.json`。`design packet`
冻结评审包；`design promote` 在 review 通过后写 golden、索引、运行摘要、
账本与 ADR 哈希。golden 按 surface 替换而不是累积：工作树只保留当前版本的
状态图，旧版本留在 git 历史里。

## 过程工作包

PR-1 到 PR-6 的 brief、检查点与复盘在
[docs/research/design-evidence-loop](../research/design-evidence-loop/README.md)。
它是 2026-11-28 的 dated evidence，不是规则正本；当前规则与处置以本目录的 TOML 为准，
执行入口是 [`workbench-ui` skill](../../.agents/skills/workbench-ui/SKILL.md)。

当前状态：PR-1 到 PR-6 与 S7 已完成并本地提交；审批 dock、tool-call 卡与
composer 的 golden、账本和 ADR 0015 / 0016 / 0017 已入库；交接包已按退役清单
收缩为过程证据。2026-11-29 的 dock 标签更新（`Working directory` / `Reason` /
`Notice`）已重采并 promote；账本保留同日两条记录，返工率因此为 1/2。

composer run（2026-11-29）由维护者在三个方向中选 B（内容定高）；`design promote`
写入 `evidence/composer.json` 与 `golden/composer/`，ADR 0017 记录被拒方向与
首轮评审的已知缺口（queue 与输入无间距、长 queue 滚走输入、输入边界对比度、
dock 层级、surface 语言混排）。新的 agent 从 `design status --run composer` 与
ADR 0017 的“下一步”继续。运行态的 brief / pick / review / polish log 仍只在
`target/design/runs/`，不入库；决策原话在 `evidence/composer.json` 的 `quote`，
评审结论在 ADR 0017。

workbench-shell run（2026-11-30）由维护者在三个方向中选 A 的文档流骨架，并把
B 的卡片保留为“运行中 Turn”状态；`design promote` 写入
`evidence/workbench-shell.json` 与 `golden/workbench-shell/`，ADR 0018 记录
被拒方向、review rail 决策与 5 条评审 finding（侧栏调试表单、卡片边界对比度、
rail 逐文件状态、review 留白、150% 滚动锚定）。2026-12-01 生产 Turn IA 落地，
四个必需状态与 2+ Turn 的 post-turn 状态已重采；随后 rail 接线落地（生产
review rail、真实 `DiffState`、开关焦点与 1440/1120/150 的最小窗口布局），
但只是运行态验证，review 动作、125% 采集与 golden 晋升尚未完成。新的 agent 从
`design status --run workbench-shell` 与 ADR 0018 的“下一步”第 3 项
（review 动作）继续。
