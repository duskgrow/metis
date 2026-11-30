# 设计证据闭环复盘（PR-6 · S7）

一页记录第二个 surface 的复制结果与首次季度 audit：哪些门真的响了、哪些规则
从未触发、删掉了什么。数字来自仓库数据，不是感受。

## 1. 交付

- tool-call 卡按方向 A（紧凑状态行）落地：折叠行带状态词，展开体在四个状态都
  保留参数、工作目录、原因与输出。
- 复用 `status → new → capture → pick → check → packet → promote`，没有为
  tool-call 写专用脚本；`pick` 以 run slug 作为 surface 根，`runcheck` 的窗口、
  命中区域、文本缩放与状态区分门对非审批 surface 生效。
- 05-selection-left-bar 从 deferred 变成 `design-lint/selection-shape` 的真实门。
- 中文 pick 原话在 packet 里乱码，原因是手写 JSON 解析按字节转 Latin-1；已修，
  并加 raw UTF-8 回归测试。

## 2. 四项指标（PR-6 基线）

| 指标       | 定义（仓库代理）                                         | 来源                                     | 当前值        |
| ---------- | -------------------------------------------------------- | ---------------------------------------- | ------------- |
| 合规率     | 非 prose 规则中有已实现 check 的比例                     | `design metrics` / catalog + checks      | 26/34 = 76.5% |
| 门捕获率   | 最近一次完整 selftest 中被自动门抓住的注入 / 全部注入    | `target/design/selftest/last.json`       | 13/13 = 100%  |
| 返工率     | promote 后 14 天内再次 promote 的 surface / 全部 surface | `ledger.md` 的 `## <slug> · <date>` 条目 | 0/2 = 0%      |
| 规则存活率 | 有可执行 check 或有 prose checkpoint 的规则 / 全部规则   | `design metrics` / catalog + checks      | 32/40 = 80%   |

口径限制：仓库没有存每个 PR 的设计证据状态，也没有存每条规则的实际触发日志；
合规率与存活率是规则层的代理，不是 PR 层统计。门捕获率只反映最近一次完整
selftest；新 clone 先跑 `design selftest` 才有 `last.json`。返工率按账本日期
计算，promote 覆盖同 slug 的历史记录时以账本为准。

## 3. 哪些检查点没用、哪些规则没触发

- `check --run` 原来的 `check_state_semantics` 只认 approval-dock id；tool-call
  run 因为 dock 恰好也在截图里而通过，等于没有检查第二 surface。已换成
  按 run slug 找 surface，并对非审批 surface 增加“四状态可见文本两两不同”的
  通用门。这是本轮最值得删掉的“假通过”。
- `design-capture/selection-shape` 从 PR-3 deferred 到 PR-5，始终没有执行；
  现在由词法 lint 承接，注入 05 能稳定抓住。
- 8 条规则仍 pending，从未触发：TOK-04、TOK-05、TOK-06、COPY-04、MOT-01、
  MOT-02、DATA-01、DATA-02。它们有明确计划和原因，不是假装已执行；下一轮
  audit 要么落地，要么删掉。
- 6 条 prose 规则（COPY-01、COPY-03、LAY-04、LAY-05、PROC-06、PROC-08）只在
  评审清单里触发，没有机器证据；隔离评审的 `not_checked` 是它们的实际边界。

## 4. 重复出现的问题与固化

| 重复问题                         | 固化方式                                              |
| -------------------------------- | ----------------------------------------------------- |
| 状态只在 dock 上，卡上不可回读   | STA-08 → `card_states_carry_distinct_text` + 注入 13  |
| 选中行用左边框/左彩条            | STA-07 → `design-lint/selection-shape` + 注入 05      |
| 折叠行低于 24px 命中区域         | A11Y-03 → `gate_surface_fits` 的 24×24 检查           |
| 125% / 150% 文本重叠             | A11Y-04 → `gate_surface_fits` + 同级 Label 重叠检查   |
| 1120×760 下 surface 溢出         | LAY-03 → `gate_surface_fits`                          |
| pick 方向相同、before/after 相同 | PROC-05 → `check_before_after` 哈希比较               |
| 同一离线条件三种说法             | 卡的状态、Notice 与 dock 统一为复数 decisions         |
| 中文原话在 packet 中乱码         | JSON raw UTF-8 解码 + `decodes_raw_utf8_strings` 测试 |

## 5. 删掉了什么

- `tool_call/variant_b.rs`、`variant_c.rs` 与 `ToolCardVariant` 选择器；工作树只
  保留方向 A，B/C 留在 git 历史。
- timeline 跳转按钮的 `px(12.)` 白名单条目，改成命名常量
  `JUMP_BUTTON_OFFSET`。
- `pick`、`runcheck`、`promote` 里写死 approval-dock 的假设；改为按 run slug
  定位 surface，审批 dock 仍保留自己的更强状态语义。
- 没有新增规则（40 条上限未破），也没有为第二个 surface 新增流程命令。

没有删但应该在下轮处理的：交接包（等 S7 audit 后按清单退役）、8 条 pending
规则（落地或删除）、dock/header 的已知文案差异（属于各自 surface）。

## 6. 未验证与下一步

- Windows CI 仍未运行（无 runner、无远程 PR）；不能写成通过。
- PR 模板证据段仍待真实 PR 使用（S5.4）。
- 评审的 `not_checked` 包括 hover/focus、aria 顺序、真实长输出、light 主题、
  Rejected/Failed、最小窗口与文本缩放组合、减少动效。
- 下一步是 S7：首次季度 audit、规则存活率复核、交接包退役。

## 7. S7 首次季度 audit（2026-11-29）

`cargo xtask design audit` 的首次输出：5 个来源、52 条处置；仓库内来源
`metis-experience` 的 15 个标题与锁定 commit 一致；4 条处置引用的规则全部
pending；5 个来源都只有 agent 回执，`human:<name>` 仍待评审后追加。

### 7.1 8 条 pending 规则的裁决

| 规则    | 决定         | 触发 / 理由                                                        |
| ------- | ------------ | ------------------------------------------------------------------ |
| TOK-04  | 延期 2027-Q1 | 主题快照收口后补 lint                                              |
| TOK-05  | 延期 2027-Q1 | tokens.json 导出脚本落地                                           |
| TOK-06  | 延期 2027-Q1 | 与 TOK-05 的导出脚本同批                                           |
| COPY-04 | 延期 2027-Q1 | 命令到浮层的清单落地                                               |
| MOT-01  | 延期 2027-Q1 | 工作台出现第一个过渡调用                                           |
| DATA-01 | 延期 2027-Q1 | 下一次 timeline 改动                                               |
| MOT-02  | 删除         | 工作台没有过渡，规则无法执行；减少动效随第一个过渡与 MOT-01 一起补 |
| DATA-02 | 删除         | timeline 尚未虚拟化；虚拟化时重新提出                              |

删除的两条不再有 check；`gpui-kit#motion` 与 `data-heavy` 的处置仍分别由
MOT-01 与 A11Y-03 承接。没有把 6 条延期规则直接删掉：它们都有仍然成立的来源
处置，强行删除会把“未实现”伪装成“已覆盖”，并把存活率推到 100%。

新增 STA-09（状态切换后仍保留决策所需记录）与
`card_keeps_the_record_in_every_state`。规则总数 39，存活率 33/39 = 84.6%，
高于 60% 下限。`design audit` 在 `YYYY-Qn` 截止日后会把仍 pending 的规则报为
失败，避免延期变成永久。

### 7.2 golden 更新流程

已执行（2026-11-29）：`ab369f7` 统一 dock 的 `Working directory` / `Reason:` /
`Notice:` 标签 → 重采四状态、最小窗口与 125% / 150% → 新隔离评审（7 条
findings，hierarchy 3 / density 4 / alignment 4 / states 4 / copy 3 /
a11y 3）→ `design check --run` → `design promote`。approval-dock 的 golden、
证据摘要与索引已替换，账本保留同日两条记录。

这次更新暴露了一个真实工具缺陷：`promote` 的账本按 `## <slug> · <date>`
去重，同一天二次 promote 不会追加记录，返工率会一直显示 0/2。已改为
append-only 并加回归测试；更新后返工率是 **1/2 = 50%**——这次主动重采就是一次
真实的返工，不是指标出错。

评审仍记录两条结构性问题：决策按钮在阅读顺序上先于身份/原因（未修）；150%
下 session header 的文字越过固定高度（已由 `2f6e01f` 修复：header 高度随
text scale 缩放，文本缩放测试新增 header 断言）。

### 7.3 逃逸缺陷归因

严格意义的“合入后才发现”视觉缺陷在本批不存在：PR-6 最接近的一例是隔离评审
首轮发现 decided 卡丢失 Arguments / Working directory / Reason，发生在 promote
之前。归因：应当拦住它的是“状态切换后仍保留决策所需记录”这一断言；现有规则
里没有这条（STA-08 只要求状态文本可区分，COPY-03 只覆盖错误恢复，LAY-04 只
限制容器嵌套），`check --run` 能读元素树但没有把完整性写成断言。因此缺口是
规则缺失，不是某条门失效。本轮补上 STA-09 与对应测试，让归因落到下一个门，
而不是又一条待办。
