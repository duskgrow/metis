# Metis 设计改造执行方案

### —— 从「有设计文档」到「设计可被自动验证」

> 配套：[agent-uiux-gpui-metis.md](agent-uiux-gpui-metis.md)（调研）、[design-catalog.seed.toml](design-catalog.seed.toml)（规则目录种子）
> 适用：`duskgrow/metis` main@827d958，gpui-kit 0.10，Linux 原生验收优先
> 原则：**Skill 负责「知道」，工具负责「做到」，CI 负责「必须做到」。**
> **Dated evidence。** 执行以 `work-orders/` 为准，规则正本在 `docs/design/`；
> 本文件记录的是当时的方案与命令。

---

## 0. 先直接回答四个问题

### Q1：这些 skill 要放进 Metis 吗？

**不放。** 这里说的「这些 skill」指调研的三个外部 skill（Oil UI / huashu / UI UX Pro Max）；Metis 自己的 `workbench-ui` 另算。不放，但要放的是另外几类东西：

| 对象                                  | 处置                                             | 理由                                                              |
| ------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------- |
| `gpui-kit` + `gpui-kit-design-guides` | **装到开发环境，不 vendor**                      | 它随框架版本演进，是 API 与平台规范的事实来源；复制进仓库必然过期 |
| Metis 现有 `workbench-ui`             | **留在仓库，但从 7KB 缩到约 1.5KB 的路由器**     | 它是项目语义的唯一入口，不该和第二个「设计 skill」竞争            |
| Oil UI / huashu / UI UX Pro Max       | **不装进仓库，也不常驻**                         | 媒介是 HTML、默认值偏移动、规则集庞大；常驻会与桌面规范打架       |
| 它们的「思想」                        | **蒸馏成 `docs/design/catalog.toml` + 处置清单** | 规则有 ID、有来源、有执行层、有测试；可审计、可回归               |
| 原始 skill 仓库                       | **只记 commit，记在 `sources.lock.toml`**        | 需要复核时按 commit 回看，不复制正文                              |

判断依据不是「它们好不好」，而是**知识的自然执行层在哪**。一段规则如果只能靠 agent 每次记得读，它迟早会失效；如果它能变成一个断言，就应该变成断言。

### Q2：不放进去，怎么保证思想已融入？

靠四件可检查的东西，而不是靠「读过了」：

1. **处置清单（dispositions）**：每一个来源章节都必须有一个去处——`adopt` / `adapt` / `reject`，并写理由。**被拒绝的也要写**（例如「92 种风格样张：reject，Web 媒介，不适用于原生桌面」）。漏掉的章节会让 `coverage` 直接失败。
2. **规则目录（catalog）**：每条规则有 `id / 断言 / 执行层 / 检查命令 / 来源`。规则数控制在 40 条以内；写不出断言又不是品味的，删掉。
3. **覆盖检查（`xtask design coverage`）**：来源章节没有处置 → 失败；规则没有执行层 → 失败；执行层引用的测试/lint 不存在 → 失败；纯 prose 规则没有 review checkpoint → 失败。
4. **变异自测（`xtask design selftest`）**：在临时副本里注入 12 个「坏设计」（裸颜色、双滚动、图标无名称、低对比、缺 disabled、左侧选中条、中英混排、缺焦点恢复、1px 错位、透明加载、过期审批仍可点、金色未更新），逐个断言**对应的门必须失败**。这是在测试「你的检查本身有没有漏」。

> 诚实的说法：你无法证明「没有漏掉任何一个好想法」，但你可以证明「每个来源章节都被显式处置过，每条规则都有人执行，每个门都真的会响」。这是可审计性，不是完备性。

### Q3：怎么让 agent 正确执行、全流程自动？

**把流程从提示词搬进工具，做成状态机。** 具体是三把锁：

- **锁 1（上下文）**：`AGENTS.md` 与 `workbench-ui` 只留一句「UI 改动先跑 `cargo xtask design status`」；`status` 输出就是下一步。规则按 surface 切片，`design brief` 一次只打印相关的 8–10 条，避免 agent 读不完就跳过。
- **锁 2（工具）**：命令有顺序、有前置工件、有明确报错。跳步会失败，并告诉你「缺什么、跑哪条」。默认参数齐全，一条 `design loop` 能跑完除「人选方向」和「人批准」之外的所有步骤。
- **锁 3（CI）**：改了 `workbench/**` 的 PR，没有证据文件就不能合并；golden 更新必须带 label 与 reviewer；`coverage` 与 `selftest` 是必过项。

两个**人类闸门**保留：方向选择、最终批准。其余全自动。让 agent 自己批准自己的设计，等于没有评审。

### Q4：这份 MD 能直接交给 Metis 吗？

**不能。** 它是「调研 + 方案」，在 Metis 的文档体系里属于 dated evidence，不是规则，也不是决策。直接丢进仓库有三个问题：

1. **没有裁决**：Metis 的决策走 ADR；一份 md 不是决策，下一个人不知道该按哪份执行。
2. **不能执行**：它描述的工具还不存在，规则也没有执行层。
3. **会被 agent 当成规范读**：散文规则会和 `catalog.toml` 打架，最后谁也说不清哪条算数。

正确的交付是把它拆成六类工件：

| 交付物   | 位置                                                           | 判定它「交付完成」的标准                   |
| -------- | -------------------------------------------------------------- | ------------------------------------------ |
| 决策     | `docs/decisions/00xx-adopt-design-evidence-loop.md`            | ADR 合入，含备选方案与后果                 |
| 规则     | `docs/design/catalog.toml`                                     | PR-1 结构自检通过；PR-3 起 `coverage` 通过 |
| 处置     | `docs/design/dispositions.toml`                                | 来源章节全覆盖，含 reject 理由             |
| 源锁     | `docs/design/sources.lock.toml`                                | 每条有 commit，可季度审计                  |
| 规则说明 | `docs/design/rules/*.md`                                       | 只解释「为什么」，引用规则 ID，不复制正文  |
| 入口     | `.agents/skills/workbench-ui/SKILL.md`                         | ≤120 行，`agent-check` 通过                |
| 工具     | `crates/xtask/src/design/`、`crates/metis/src/design_probe.rs` | `status/new/capture/check` 可用            |
| 测试     | `crates/metis/tests/design_*.rs`、`design/fixtures/`           | `selftest` 12 个注入生效                   |
| CI       | `justfile`、`.github/workflows/`                               | 相关 PR 必过                               |
| 试点证据 | `docs/design/evidence/approval-dock.json`、`ledger.md`         | `status = promoted`                        |
| 本 MD    | `docs/research/`（可选）                                       | 只作依据，不被规则引用                     |

一句话：**MD 是提案，ADR 是决定，catalog 是法律，工具是执法，证据是判例。** 只交 MD，等于只交了提案。

Metis 自己的规则也支持这一点：research 文档是 dated evidence，规则不许复制研究；`workbench-ui` 要求 New pattern 先写一页 brief 并过两次 review。所以这次改造本身，也要先按 New pattern 走一遍流程。

---

## 1. 知识落位：六层模型

同一条规则，放错层就等于没写。按「可靠性 / 成本」排序：

| 层      | 载体                                       | 谁保证    | 典型内容                                                                 | 成本 |
| ------- | ------------------------------------------ | --------- | ------------------------------------------------------------------------ | ---- |
| L0 语义 | `docs/workbench-experience.md`             | 人        | Host→Project→Worktree→Session、审批是 tool call 的阶段、状态不可互相替代 | 文档 |
| L1 类型 | Rust newtype / enum / 只读字段             | 编译器    | 颜色只能来自 `Tokens`、尺寸只能是 `Space` 枚举、状态用 enum 而非 bool    | 低   |
| L2 静态 | `xtask design lint`                        | CI        | 裸颜色、裸 px、`Theme::global_mut`、图标无名称、中英混排                 | 低   |
| L3 行为 | `#[gpui_kit::test]`                        | CI        | 键盘可达、焦点恢复、Escape 关闭、stale 不可点、加载防重复                | 中   |
| L4 视觉 | capture + golden                           | CI + 人   | 层级、对齐脊柱、密度、对比度、窄窗                                       | 中高 |
| L5 流程 | `xtask design` 状态机                      | 工具 + CI | 先变体后实现、证据齐全、盲评、账本、例外登记                             | 中   |
| L6 品味 | `workbench-ui` 与 `docs/design/rules/*.md` | 人        | 「什么时候该克制」「这个方向是否成立」                                   | 人   |

**四条落位规矩**：

1. 能编译期表达的，不要写进 lint。
2. 能 lint 的，不要写进测试。
3. 能测试的，不要写进 skill。
4. **skill 只写「为什么」与「什么时候」，不写「怎么做」**——怎么做由命令承担。

举例：

- 「不要用裸颜色」→ L2。写成 lint，`theme.rs` 白名单。
- 「按钮必须有 accessible name」→ L2（有 `aria_label` 吗）+ L3（读屏树里真的有吗）双保险。
- 「异步更新不得抢焦点」→ L3。只有测试能证明，prose 证明不了。
- 「层级要克制」→ L4 + L6。golden 能发现「一屏五个 primary」，但是否克制要人判断。
- 「先出三个方向再实现」→ L5。状态机不让你跳过，而不是靠记住。

---

## 2. 防遗漏：双向追溯 + 变异自测 + 源锁

### 2.1 三个文件

```
docs/design/
  sources.lock.toml     # 来源：repo + commit + 章节清单
  dispositions.toml     # 每个来源章节 → adopt / adapt / reject + 理由 + 规则 ID
  catalog.toml          # 规则：id / 断言 / 执行层 / 检查 / 来源
```

`dispositions.toml` 是防遗漏的核心。它长这样：

```toml
[[source]]
id = "oil-ui"
repo = "oil-oil/oil-ui"
commit = "…"
version = "0.34.9"
sections = [
  "how-it-designs",
  "comparison-page",
  "blind-review",
  "subtraction",
  "design-md",
  "pro-renovation",
]

[[disposition]]
source = "oil-ui"
section = "comparison-page"
verdict = "adapt"
why = "同屏对比有效，但候选必须是可编译的 GPUI 变体，不是 HTML iframe"
rules = ["PROC-02"]
```

被拒绝的同样要写：

```toml
[[disposition]]
source = "huashu-design"
section = "style-specimens-92"
verdict = "reject"
why = "HTML 原生风格库是 Web 媒介的产物；Metis 的视觉来自 token 与组件系统，不来自风格样张"
rules = []
```

### 2.2 覆盖检查

`cargo xtask design coverage` 做五件事：

1. `sources.lock.toml` 里每个 `sections` 条目，都必须有对应 `disposition`；
2. 每个 `adopt/adapt` 必须指向至少一条存在的规则；
3. 每条规则的 `enforced_by` 必须能在仓库里解析到具体检查（lint ID / 测试名 / golden 名 / 命令）；
4. 每条 `prose` 规则必须有 `review_checkpoint`（在哪个清单、由谁看）；
5. `reject` 必须有 `why`，且不能为空。

任何一条不满足，CI 红。这把「有没有漏」从记忆问题变成了构建问题。

### 2.3 变异自测

`cargo xtask design selftest` 在临时 worktree 里逐个应用 `design/fixtures/defects/*.patch`，断言指定门失败：

| 注入的坏设计                     | 应当失败的门                            |
| -------------------------------- | --------------------------------------- |
| `theme.rs` 之外写 `rgb(0x…)`     | lint/raw-color                          |
| 标题写死 `text_size(px(17.))`    | lint/px-literal                         |
| 图标按钮无 `aria_label`          | lint/a11y-name                          |
| 一个区域两个 `overflow_y_scroll` | lint/scroll-owner                       |
| 选中态用左侧 3px 彩条            | review/selection-shape（golden + 人工） |
| disabled 与 readonly 视觉相同    | test/state-distinct                     |
| 浮层关闭后焦点不回触发点         | test/focus-restore                      |
| stale 审批仍可提交               | test/stale-action                       |
| 中文标签混进英文界面             | lint/copy-mix                           |
| 1px 对齐错位                     | capture/bounds-spine                    |
| 加载中卡片全透明                 | golden/loading-contrast                 |
| 更新 golden 但不写证据           | ci/evidence-required                    |

这个套件本身也要有覆盖率要求：12 个注入里至少有 10 个是自动门捕获，剩下 2 个必须落在人工 review checkpoint 上。

### 2.4 源锁与季度审计

`sources.lock.toml` 记录每个上游的 commit。每季度跑一次 `xtask design audit`：列出上游章节变化、哪些 disposition 需要复核、哪些规则的引用已失效。上游 skill 改版不会悄悄改变 Metis 的行为。

---

## 3. 流程即代码：状态机

### 3.1 阶段与工件

```
brief → variants → picked → captured → checked → reviewed → promoted
```

| 阶段       | 产物                                                          | 谁产生     | 进入下一阶段的条件             |
| ---------- | ------------------------------------------------------------- | ---------- | ------------------------------ |
| `brief`    | `brief.md`（任务、对象、动作、状态、键盘路径、token、影响面） | agent      | 必填项齐全                     |
| `variants` | `variants/*.rs` + `variants/*.png`                            | agent      | 3–4 个变体，差异度达标         |
| `picked`   | `pick.json`（选中的 id + 用户原话）                           | **人**     | 有原话，不是「都行」           |
| `captured` | `states/<state>/{shot.png,elements.json,bounds.txt}`          | 工具       | 必需状态齐全、两次运行像素一致 |
| `checked`  | `check.json`（lint + test + golden + a11y + contrast）        | 工具       | 全绿或例外已登记               |
| `reviewed` | `review.json`（盲评六维 + findings，schema 校验）             | 隔离 agent | 分数与 findings 齐备           |
| `promoted` | `docs/design/evidence/<slug>.json` + ADR + ledger 条目        | 工具       | 证据哈希匹配、变体文件已移除   |

每个阶段的产物写在 `target/design/runs/<slug>/state.json` 里，带哈希。**后续阶段校验前序哈希**，防止「用旧截图配新代码」。

### 3.2 命令面

```bash
cargo xtask design status                  # 当前阶段、缺什么、下一条命令
cargo xtask design new approval-dock       # 建 run 目录 + brief 模板 + 相关规则切片
cargo xtask design variants --surface approval
cargo xtask design pick a --why "…"        # 人执行
cargo xtask design capture --all-states    # 自动遍历必需状态 × 主题
cargo xtask design check                   # lint + tests + golden + a11y + contrast
cargo xtask design packet                  # 生成匿名评审包（PNG + brief + rubric）
cargo xtask design review --from review.json
cargo xtask design promote
cargo xtask design loop --task approval-dock  # 驱动全流程，只在 pick/review/promote 停
```

失败时的输出必须像编译器，而不是像建议：

```
design: cannot capture — direction not picked
  missing: target/design/runs/approval-dock/pick.json
  run: cargo xtask design pick a --why "选中 A：审批作用域一行说清"
```

### 3.3 `status` 是 agent 的唯一入口

`status` 输出固定三段：

```
phase: captured
next:  cargo xtask design check
why:   check.json 不存在
notes: 2 个状态缺 stale；上一次 capture 的确定性自检未通过
```

agent 不需要记住流程，只需要执行 `next`。这比任何 checklist 都可靠。

### 3.4 一次完整会话长什么样

```text
$ cargo xtask design status
phase: none
next:  cargo xtask design new approval-dock

$ cargo xtask design new approval-dock --surface approval --kind pattern
created target/design/runs/approval-dock/brief.md
rules in scope: STA-01 STA-04 STA-05 COPY-01 COPY-03 PROC-02 PROC-04
next: cargo xtask design variants

  … agent 写 3 个变体；人打开窗口选 A，写下原话 …

$ cargo xtask design pick a --why "A 把作用域、参数、影响分三行说清，B 挤成一段"
picked: a
next: cargo xtask design capture --all-states

$ cargo xtask design capture --all-states
captured: pending, decided, stale, offline
determinism: ok (2 runs, diff 0)
next: cargo xtask design check

$ cargo xtask design check
FAIL contrast/token-pairs: stale badge 3.8:1 < 4.5:1 (token.metis.stale_fg)
FAIL STA-04: stale 下 Allow once 仍可点击
next: fix, then `cargo xtask design capture --state stale`

  … agent 改 token 与按钮 disabled 逻辑，重采 stale …

$ cargo xtask design check
ok (lint 0, tests 42, golden 4/4, a11y 8/8)
next: cargo xtask design packet

$ cargo xtask design packet && <reviewer subagent>
$ cargo xtask design review --from review.json
reviewed: 84/100, 3 findings
next: cargo xtask design promote

$ cargo xtask design promote
evidence: docs/design/evidence/approval-dock.json
adr: docs/decisions/0013-ui-approval-dock.md
ledger: updated
variants: removed from working tree
phase: promoted
```

注意两处设计：`check` 一次报出所有失败项，而不是只报第一条——agent 需要一次拿到完整待办；`capture --state` 支持只重采一个状态，避免为了一个 badge 重跑全部。

---

## 4. Agent 执行可靠性：三把锁的具体做法

### 4.1 锁 1：上下文只留路由

`workbench-ui/SKILL.md` 从 7KB 缩到约 1.5KB，只保留：

- 何时用（设计/实现/评审 UI）；
- Local vs New pattern 的分类问题；
- **第一条动作：`cargo xtask design status`**；
- 三条硬规则（不新增 GPUI 直接依赖；语义 token 是正本；评审是建议不是批准）；
- 指向 `docs/design/rules/` 的索引。

其余全部下沉：规则进 catalog，流程进命令，规范进 docs。skill 不再复述规则，只负责「把 agent 带到正确的命令前」。

### 4.2 锁 2：正确路径必须是最便宜的路径

- `design loop` 一条命令跑完，默认值从 surface 推导；
- `design new` 预填 brief 模板与规则切片，agent 只需补事实；
- `capture --all-states` 自动枚举必需状态，不靠 agent 记得；
- 所有命令幂等、可续跑，`state.json` 让新会话能接着做；
- 错误信息永远包含「下一条命令」。

如果绕开流程更麻烦，agent 就会走流程；如果流程比绕开更麻烦，再好的 skill 也拦不住。

### 4.3 锁 3：CI 是最终仲裁

| 检查              | 触发                | 失败后果                                          |
| ----------------- | ------------------- | ------------------------------------------------- |
| `design lint`     | 所有 PR             | 阻断                                              |
| `design coverage` | 所有 PR             | 阻断                                              |
| `design selftest` | 所有 PR             | 阻断                                              |
| 交互测试          | 改动 `workbench/**` | 阻断                                              |
| golden（Linux）   | 改动影响视觉        | 阻断；更新需 label + reviewer                     |
| 证据文件          | 改动 `workbench/**` | 阻断，除非 label `ui:no-visual-change` 且写明理由 |
| `agent-check`     | 所有 PR             | 阻断（校验 skill 引用的命令真实存在）             |

`agent-check` 已有，扩展一条：扫描 skill 与 AGENTS.md 里出现的 `cargo xtask design …`，逐个跑 `--help` 验证存在。防止文档漂移。

### 4.4 三个防止「自动化形式主义」的设计

1. **变体差异度**：`packet` 计算变体截图的感知哈希距离；两两过近则 `pick` 拒绝，要求重做。避免「三个变体只是换了按钮颜色」。
2. **评审输出结构化**：`review.json` 必须包含六维分数、每维一条证据（指向截图区域或元素 ID）、至少两条可执行修改。拒绝「看起来不错」。
3. **golden 更新需双签**：PR 修改 `goldens/**` 时，CI 要求 `golden-update` label + 至少一名 reviewer 的 approve；否则视为「把测试改绿」。

### 4.5 skill 文本本身的六条写法

工具决定下限，文本决定 agent 愿不愿意走到工具前。`workbench-ui` 改写时按这六条：

1. **第一屏给触发条件与第一条命令**，不给背景故事。agent 只读前 20 行。
2. **一条指令一个动作**，不用「可以考虑」「视情况」；模糊措辞等于没写。
3. **不复制规则**，只给规则 ID 与命令。规则只在 catalog 里有一份，避免过期与自相矛盾。
4. **完成条件必须可执行**：不是「确认无误」，而是「`design status` 输出 `phase: promoted`」。
5. **给出绕开时的替代动作**：想跳过 capture 时，先跑 `design status` 看它为什么不允许；绕过必须有登记，而不是消失。
6. **长度上限 120 行**。超过就说明有内容该下沉到工具或 `docs/design/rules/`。

---

## 5. CI 与人类闸门

### 5.1 两个人类闸门

- **pick**：方向选择。必须带用户原话，不能由 agent 代填。
- **merge**：最终批准。走正常 PR review + 分支保护；证据文件是 review 的输入，不是替代品。

`promote` 之后就是开 PR，不额外增加一个「设计批准」阶段——否则会出现「设计批准了但代码没批」的两套状态。其余步骤可无人值守。这与 Metis 现有规则一致（「subagent review is advice, not approval」）。

### 5.2 CI 作业

在现有 `just ci` 里加轻量项，重的放独立 job：

- `just ci` 增量：`design lint`、`design coverage`、`design selftest`（纯静态，秒级）。
- `design-golden`（Linux，nightly + 相关 PR）：构建 probe → 六状态 capture → golden 比对 → 上传 artifacts。
- `design-evidence`（PR）：校验证据文件与 run id、哈希。
- 现有 `native-editor-smoke` 保持 nightly，不并入 PR 关键路径。

### 5.3 PR 模板新增段

```markdown
## Design evidence

- Surface / states: approval (pending, decided, stale, offline)
- Run: target/design/runs/approval-dock (sha256: …)
- Evidence: docs/design/evidence/approval-dock.json
- Checklist exceptions: 无 / 见 …
- Screenshots: before / after
```

没有这一段，UI PR 直接打回；不是靠 reviewer 记得问。

---

## 6. 流程与检查点

不按时间排，按**依赖顺序**排。每个阶段只做一件事，产出一个可演示的工件；检查点是二值的——能演示、能命令验证就通过，否则不进入下一阶段。失败只回退到「产出该工件」的那一步，不回退全部。

### 6.1 交付形态：六个可独立合并的 PR

| PR   | 内容                                                                            | 明确不改什么                    | 合并前提                                     |
| ---- | ------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------- |
| PR-1 | ADR + `catalog.toml` + `dispositions.toml` + `sources.lock.toml` + `rules/*.md` | 不改任何代码、不改产品 UI       | 经验 + 工程两个 review；处置清单人工过一遍   |
| PR-2 | `__design-probe` 隐藏子命令 + `xtask design status/new/capture` + 基线截图      | 不新增公开 API、不进产品路径    | 干净环境从零跑通；确定性自检通过             |
| PR-3 | `design lint` + `coverage` + `selftest` + CI/justfile                           | 不改任何界面                    | 12 个注入 ≥10 被自动捕获；`just ci` 全绿     |
| PR-4 | 审批 dock 试点：变体、pick、四状态证据、盲评、promote、golden                   | 不改语义，只改该 surface 的实现 | `status=promoted`；人工 before/after 确认    |
| PR-5 | `workbench-ui` 缩成路由器 + AGENTS.md 一行 + PR 模板 + `agent-check` 扩展       | 不改规则本身，只改入口          | 新会话只读 skill 能独立跑完 capture；≤120 行 |
| PR-6 | 第二个 surface（tool-call 卡）+ 指标基线 + allowlist 清理                       | 不新增流程代码                  | 复用率 100%；指标可计算                      |

不允许把这些压成一个「大改造 PR」。每个 PR 单独可回滚，这是 Metis 现有的 review 文化。

### 6.2 阶段与检查点

#### S0 · 定边界（PR-1）

产出：一页 brief（按 `workbench-ui` 的 New pattern 模板）+ ADR 草案 + 不做清单。

- [ ] brief 回答七问：任务、代表内容与状态、现有组件为何不够、行为与键盘路径、token、无障碍与长文本、验证方式
- [ ] 写明「只改流程与工具，不改产品语义」
- [ ] 不做清单至少五项：大 gallery、HTML 设计稿、全量 token 重写、Windows 假截图、agent 自批
- [ ] ADR 记录备选方案（不改造 / 只写文档 / 引入外部 skill / 本方案）与取舍
- [ ] 经验向 + 工程向各一次 review

不通过：说明这是「还没想清楚要改什么」，不要进入工具开发。

#### S1 · 基线（PR-2 的前半）

产出：6 张现状截图 + `elements.json` + 确定性报告 + 现状问题清单（≤3 条）。

- [ ] 同一 state 连续两次 capture，像素 diff = 0
- [ ] 六个状态齐全：默认、待审批、已决定、queue、offline、stale
- [ ] `elements.json` 里可交互元素数量与 `find_all_by_role` 结果一致
- [ ] 只看截图能说出「主任务是什么、下一个动作在哪」（人测，不看代码）
- [ ] 现状问题清单每条都指向具体截图区域或元素 ID，不写「整体不够精致」

不通过：先修采集器，不要带着不确定的截图做判断。

#### S2 · 证据通道（PR-2 的后半）

产出：可复用的 probe + `status/new/capture` + `state.json`。

- [ ] 干净环境（新 clone 或 CI）从 `new` 到 `capture` 成功
- [ ] 删掉 `state.json` 再跑 `status`，能识别已完成的阶段（幂等、可续跑）
- [ ] Windows 返回退出码 2，并明确指向 WSL2 / CI artifact
- [ ] 每条失败信息都同时给出 `missing:` 与 `run:`
- [ ] 产物四件套齐全，`meta.json` 含 commit / theme / scale / fonts / renderer
- [ ] 换一个 surface 也能用，不依赖本次试点

不通过：说明它还是个一次性脚本，不是通道。

#### S3 · 规则与门（PR-3）

产出：catalog 40 条、dispositions 全覆盖、四条硬 lint、`coverage`、`selftest` 12 个注入、CI 接入。

- [ ] 12 个注入里，自动门捕获 ≥10
- [ ] 删掉任意一条 disposition → `coverage` 红
- [ ] 加一个裸颜色 → `lint` 红
- [ ] 规则引用不存在的测试 → `coverage` 红
- [ ] 纯 prose 规则没有 review checkpoint → `coverage` 红
- [ ] 未注入时 `just ci` 全绿
- [ ] 白名单每条都有 owner + 到期日，过期即失败

不通过：规则目录只是文档，不是门。

#### S4 · 试点（PR-4）

产出：审批 dock 的三个变体、pick、四状态证据、`check` 报告、盲评、promote、evidence、ADR、ledger。

- [ ] 三个变体两两差异达标（感知哈希 + 至少两个轴不同）
- [ ] `pick.json` 含用户原话，不是「都行」
- [ ] `check` 一次列出全部失败项，而不是只报第一条
- [ ] 第一轮 `check` 至少抓到一个真实问题（抓不到说明门太松或改动太小）
- [ ] `review.json` 六维齐全、findings ≥2、`not_checked` 如实
- [ ] `promote` 后 `status=promoted`，变体文件已移出工作树
- [ ] before/after 人工确认至少两个真实改进，且交互测试无回归
- [ ] 新会话只凭 `status` 能接着跑

不通过：流程在真实任务上不成立，回到 S2/S3 修，不要靠人工补。

#### S5 · 规范化（PR-5）

产出：120 行以内的 `workbench-ui`、`rules/*.md`、AGENTS.md 一行、PR 模板、`agent-check` 扩展。

- [ ] 一个没有上文的新会话，只读 skill 就能独立完成一次 capture
- [ ] skill ≤120 行，且不含规则正文，只有规则 ID 与命令
- [ ] skill 里出现的每条命令都能通过 `--help` 解析（`agent-check` 验证）
- [ ] PR 模板的「设计证据」段被至少一个真实 PR 使用
- [ ] AGENTS.md 只增加一行指针，不复制规则

不通过：说明流程只对作者本人可用。

#### S6 · 复制（PR-6）

产出：第二个 surface、指标基线、allowlist 清理。

- [ ] 第二个 surface 没有新增任何流程代码（工具复用率 100%）
- [ ] 只新增 surface 特有的 brief、变体、测试
- [ ] 合规率、门捕获率、返工率、规则存活率都能从仓库数据算出来
- [ ] allowlist 到期项 = 0
- [ ] 两次试点中重复出现的问题被固化成规则或测试

不通过：说明它仍是「审批 dock 专用流程」。

#### S7 · 稳态（长期）

- [ ] `xtask design audit` 能列出上游章节变化与待复核的 disposition
- [ ] 规则存活率 ≥60%，低于阈值就删规则或改检查
- [ ] golden 更新流程至少被正确使用一次（label + reviewer）
- [ ] 任取一个合并后发现的视觉缺陷，能回答「哪条规则本该拦住、为什么没拦住」

最后一条是整个改造的最终检验：**门禁的价值不在于它现在绿，而在于漏掉的东西能被定位到具体缺口。**

### 6.3 检查点的写法

每个检查点都必须回答三个问题：

1. **命令是什么？**（能复制粘贴执行）
2. **输出是什么？**（截图、JSON 字段、退出码、CI 链接）
3. **谁看？**（工具自动判定 / 人看一眼 / reviewer 签字）

答不出第三问的检查点，通常只是愿望，不是检查点。

---

## 7. 度量：证明改造有效，而不是感觉良好

| 指标       | 定义                                       | 目标          |
| ---------- | ------------------------------------------ | ------------- |
| 合规率     | 有完整证据的 UI PR / 全部 UI PR            | ≥ 90%         |
| 门捕获率   | `selftest` 中被自动门抓住的注入 / 全部注入 | ≥ 10/12       |
| 首次通过率 | 第一次 `check` 即全绿的比例                | 逐季上升      |
| 返工率     | promote 后两周内被重新打开的 surface 比例  | 下降          |
| 逃逸缺陷   | 合并后才发现的状态/焦点/对比问题           | 逐季下降      |
| 决策轮数   | 用户选方向所需轮数                         | ≤ 2           |
| 规则存活率 | 季度内实际触发过的规则 / 全部规则          | ≥ 60%，否则删 |

最后一条很重要：**从不触发的规则要么是废话，要么是坏检查**。规则目录需要像代码一样被清理。

---

## 8. 风险与对策

| 风险                         | 对策                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 截图不确定性导致 golden 抖动 | 固定字体/DPI/主题，关闭动效，两次运行自检，容差 + 区域比对                                                       |
| 规则目录膨胀成第二份文档     | 上限 40 条；每条必须有断言；季度清理                                                                             |
| lint 误报让人绕过            | 白名单必须带 owner + 到期日；到期未处理即失败                                                                    |
| 证据变成形式（截图不看）     | 盲评 + `observations` 必填 + 人工抽检 10%                                                                        |
| 模型没有看图能力             | 降级为结构化证据（elements.json + bounds + golden diff）+ 人工看；交付说明必须写「未验证实际视觉」，不得声称通过 |
| 流程太重，agent 绕开         | `loop` 一条命令；默认值；错误信息给下一步                                                                        |
| 上游 skill 改版造成漂移      | `sources.lock.toml` + 季度 `audit`                                                                               |
| token 大爆炸                 | strangler：碰到才迁；两个 surface 使用才提升为 token                                                             |
| Windows 开发体验断裂         | 明确 WSL2 / CI artifact 路径，不做假截图                                                                         |

---

## 附录 A：目录结构

```text
crates/xtask/src/design/
  mod.rs          # 子命令分发
  state.rs        # 阶段机、哈希、续跑
  status.rs
  new.rs
  capture.rs
  check.rs
  packet.rs
  promote.rs
  coverage.rs
  selftest.rs

crates/metis/src/
  design_probe.rs        # #[cfg(feature = "design-probe")] 隐藏子命令
  main.rs                # 挂 __design-probe

docs/design/
  sources.lock.toml
  dispositions.toml
  catalog.toml
  rules/
    tokens.md
    layout.md
    states.md
    copy.md
  ledger.md
  evidence/
    approval-dock.json

design/fixtures/defects/   # 12 个注入补丁
scripts/design-capture.mjs # 复用 smoke-native-editor 的隔离 Sway 装置
```

## 附录 B：`state.json`

```json
{
  "schema": 1,
  "slug": "approval-dock",
  "phase": "captured",
  "surface": "approval",
  "kind": "pattern",
  "commit": "827d958",
  "required_states": ["pending", "decided", "stale", "offline"],
  "artifacts": {
    "brief": {"path": "brief.md", "sha256": "…"},
    "pick": {"path": "pick.json", "sha256": "…"},
    "capture": {"path": "states/index.json", "sha256": "…"}
  },
  "updated_at": "2026-11-28T17:40:00+08:00"
}
```

## 附录 C：`review.json`

```json
{
  "schema": 1,
  "reviewer": "isolated",
  "scores": {
    "hierarchy_readability": 17,
    "product_fit": 18,
    "adaptivity": 12,
    "state_feedback": 16,
    "accessibility": 13,
    "detail_motion": 8
  },
  "findings": [
    {"severity": "high", "where": "approval-dock/pending", "evidence": "scope 行被折成两行，参数不可扫读", "fix": "把 scope 与参数拆成两列对齐"},
    {"severity": "medium", "where": "approval-dock/stale", "evidence": "Allow once 仍是 primary", "fix": "stale 时置灰并说明原因"}
  ],
  "not_checked": ["OS 读屏播报"]
}
```

`promote` 校验：六维齐全、findings ≥ 2、`not_checked` 必须如实列出。

## 附录 D：一页纸的 agent 协议

```text
1. UI 任务开始：跑 `cargo xtask design status`，照 `next` 执行。
2. 只改 `next` 指定的工件；不要手写 evidence，不要跳过 pick。
3. 命令失败先读 "missing/run"，修产物而不是改门。
4. 提交前：`cargo xtask design status` 必须是 promoted。
5. 不确认时问人；方向和批准永远是人。
```

## 附录 E：交给 Metis 仓库 agent 的 PR-1 提示词

把下面这段连同两个 md 的路径一起发给在 metis 仓库里工作的 agent，它就能产出第一个可评审的 PR：

```text
你在 duskgrow/metis 仓库工作。只做 PR-1：建立设计规则的文档与目录。
不改任何 Rust 代码、不改 UI、不新增 CI。

输入：
- research/agent-uiux-gpui-metis.md（调研，只作依据）
- research/metis-design-retrofit-plan.md（方案）
- research/design-catalog.seed.toml（规则种子）

任务：
1. 读 docs/workbench-experience.md、docs/workbench-component-contracts.md、
   docs/decisions/0006-use-gpui-kit-for-mvp-ui.md，确认语义边界；不要复制它们。
2. 新建 docs/design/sources.lock.toml、dispositions.toml、catalog.toml，
   以种子为起点，按仓库实际裁剪到 ≤40 条规则。
3. 新建 docs/design/rules/{tokens,layout,states,copy}.md：
   每篇只解释「为什么」，引用规则 ID，不复制规则正文。
4. 写 ADR：docs/decisions/00xx-adopt-design-evidence-loop.md（用下一个空号），
   包含 Status / Context / Decision / Consequences / Alternatives
   （不改造、只写文档、引入外部 skill、本方案）。
5. 跑 just fmt 与 just agent-check；不要跑全量 just ci（本 PR 不涉及代码）。

验收（逐条自检并在 PR 描述里回答）：
- sources 的每个 section 都有 disposition；reject 有理由。
- 每条 adopt/adapt 至少指向一条存在的规则。
- 每条规则有 layer 与 enforced_by；prose 规则有 review_checkpoint。
- 规则总数 ≤40；每条断言都能被判定真假。
- ADR 写明「只改流程与工具，不改产品语义」与「不做清单」。

禁止：
- 新增 lint / CI / Rust 代码。
- 把调研 md 整段复制进 docs/design。
- 把 Oil UI / huashu / UI UX Pro Max 的正文放进仓库。
- 修改 .agents/skills/workbench-ui/SKILL.md（那是 PR-5）。
```
