# 检查点清单（执行者逐条填写）

规则：每条都必须填「证据」。没有证据 = 未完成。跑不了就写「未验证 + 原因」，不能写通过。
当前规则与执行入口见 [`docs/design/README.md`](../../design/README.md)。

## S0 · 定边界（PR-1）

| #   | 检查点               | 怎么验证                 | 证据                                                                           | 判定  |
| --- | -------------------- | ------------------------ | ------------------------------------------------------------------------------ | ----- |
| 0.1 | brief 七问齐全       | 打开 `brief.md` 逐项对照 | `brief.md` §1–§7                                                               | agent |
| 0.2 | 写明只改流程与工具   | 读 ADR Context/Decision  | ADR 0014「决策」段：只改流程与工具，不改产品语义、公开 API、键盘行为和状态含义 | agent |
| 0.3 | 不做清单 ≥5 项       | 数条目                   | ADR 0014「不做清单」6 项                                                       | agent |
| 0.4 | ADR 含备选方案       | 读 Alternatives          | ADR 0014「备选方案」4 项                                                       | agent |
| 0.5 | 经验 + 工程双 review | 维护者确认               | 维护者本地审核通过（2026-11-29）；按约定本轮不开远程 PR                        | human |

> PR-1 交付记录：commit `e3d4f03`（规则与 ADR）、`870ff7e`（工作包入库）；
> 两次 `just ci` 全绿；S0 已完成，S1 起未开始。

## S1 · 基线（PR-2 前半）

| #   | 检查点                       | 怎么验证                                  | 证据                                                                                                   | 判定  |
| --- | ---------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----- |
| 1.1 | 六状态截图齐全               | `ls states/*/shot.png`                    | `target/design/baseline/{default,pending,decided,queue,offline,stale}/shot.png`（6/6）                 | agent |
| 1.2 | 两次 capture 像素一致        | `sha256sum shot-1.png shot-2.png`         | 六态 `shot-1 == shot-2`；pending `706fc2cc…`；工具输出 `deterministic: yes`                            | agent |
| 1.3 | 元素树可读                   | `jq length elements.json` + 抽查 3 个控件 | `elements.json` 40（default）/ 50（pending）/ 62（queue）；含 `Allow once`、`Reject`、`View tool call` | agent |
| 1.4 | 只看图能说出主任务与下一动作 | 截两张图给不看代码的人                    | 未验证：等待维护者看 `baseline/default` 与 `baseline/pending` 截图                                     | human |
| 1.5 | 现状问题 ≤3 条且可定位       | 每条带截图坐标或元素 ID                   | 0 条；六张图人工检查未发现可定位问题；基线用于后续对比                                                 | agent |

## S2 · 证据通道（PR-2 后半）

| #   | 检查点                 | 怎么验证                         | 证据                                                                                                                                                    | 判定  |
| --- | ---------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 2.1 | 干净环境从零跑通       | 新 clone / CI 上 `new → capture` | `design new approval-dock` → `capture --all-states` 成功（4/4）；未在全新 clone 验证（构建缓存已存在）                                                  | agent |
| 2.2 | 删 state 后能续跑      | `rm state.json && status`        | 删除后输出 `phase: captured`；`why: states/index.json exists`；随后已恢复 state.json                                                                    | agent |
| 2.3 | 失败信息给 missing/run | 故意跳步                         | 删 brief 后 capture 输出 `missing: .../brief.md` + `run: ...`；不存在的 run 同样两行                                                                    | agent |
| 2.4 | 产物四件套齐全         | `ls` + `jq` meta 字段            | 每态 `shot.png`、`shot-1/2.png`、`elements.json`、`bounds.txt`、`meta.json`；meta 含 commit/theme/scale/fonts/fontconfig/renderer                       | agent |
| 2.5 | 换 surface 也能用      | 用第二个 fixture 跑一次          | `design new host-filter --kind local --states host-filter` → capture 成功；44 elements；见 `target/design/runs/host-filter/states/host-filter/shot.png` | agent |
| 2.6 | Windows 明确失败       | 退出码 2                         | 未验证：当前无 Windows runner；`design_probe` 的 `#[cfg(windows)]` 分支与 xtask capture 均为 `exit 2`（代码审查）                                       | agent |

> PR-2 交付记录：commit `affb50b`；`just ci` 全绿（256 + 5 tests）；基线在 `target/design/baseline/`（未提交）。
> S1.4 待维护者看图；S2.1 的全新 clone 与 S2.6 的 Windows 运行未验证。

## S3 · 规则与门（PR-3）

| #   | 检查点                     | 怎么验证               | 证据                                                                                                                                    | 判定  |
| --- | -------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 3.1 | 12 注入 ≥10 自动捕获       | `design selftest` 输出 | `caught 10/12 (deferred 2)`；01–04、06–09、11、12 自动捕获；05 / 10 标 `deferred = "PR-4"`（golden / bounds），patch 仍做 apply --check | agent |
| 3.2 | 删 disposition 变红        | 删除后跑 coverage      | 删除 `gpui-kit-guides#motion` 后：`no disposition for this source section`，退出 1；已恢复                                              | agent |
| 3.3 | 裸颜色变红                 | 加一行 `rgb(0x…)`      | `composer.rs:775` 加 `rgb(0x00ff_0000)` 后：TOK-01 两条命中，退出 1；已恢复                                                             | agent |
| 3.4 | 悬空 enforced_by 变红      | 改一个 ID              | TOK-01 改为 `design-lint/raw-color-missing` 后：`enforced_by ... is not in checks.toml`，退出 1；已恢复                                 | agent |
| 3.5 | prose 缺 checkpoint 变红   | 删字段                 | 删除 LAY-04 的 `review_checkpoint` 后：`prose rule has no review_checkpoint`，退出 1；已恢复                                            | agent |
| 3.6 | 未注入时全绿               | `just ci`              | `just ci` 全绿：workspace 276 tests + cli 5 tests；design check / lint(--deny-warnings) / coverage / selftest 均通过                    | agent |
| 3.7 | allowlist 有 owner/expires | 读文件                 | 6 条均含 owner / reason / expires / match；`design lint --today 2027-03-01` 对 6 条全部报 expired，退出 1                               | agent |
| 3.8 | Windows 作业通过           | CI 链接                | 未验证：本地无 Windows runner；按约定未开远程 PR，Windows CI 尚未运行                                                                   | agent |

> PR-3 交付记录：`7a4a09d`（门禁主体）、`f64f52d`（评审修复）、`d337e42`（证据分支测试）。
> `design check` / `lint --deny-warnings` / `coverage` / `selftest` 已接入 `just ci`；
> selftest 自动捕获 10/12，剩余 2 项属于 PR-4 视觉门。3.8 的 Windows 运行未验证，
> 不能写成通过。
>
> PR-4 后续：10-one-pixel-drift 已改为审批 dock 的 1px 左脊注入，并由
> `approval_dock_bounds_spine_holds` 自动捕获；05-selection-left-bar 属于
> navigation surface，deferred 改为 PR-6。

## S4 · 试点（PR-4）

| #   | 检查点                  | 怎么验证            | 证据                                                                                                                                                                                                                                                          | 判定  |
| --- | ----------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 4.1 | 三变体差异达标          | 感知哈希 + 两轴说明 | 三个方向各采 `pending`；256 位 dHash：A-B 57、A-C 56、B-C 55（阈值 16）；轴见 brief §3                                                                                                                                                                        | agent |
| 4.2 | 用户原话入 pick.json    | 读文件              | `target/design/runs/approval-dock/pick.json` 记录维护者原话（A 的密度优势、B 的决策速度、C 不考虑、固定 dock 的诉求）                                                                                                                                         | human |
| 4.3 | 首轮 check 抓到真实问题 | check 报告          | 首轮报 `states/stale` 无 dock；原因是 `decision_surface` 只含 Pending/Submitting。修复后 stale/offline 保留 dock 并说明原因，`check --run` 通过                                                                                                               | agent |
| 4.4 | 四状态齐全              | `ls states`         | `states/{pending,decided,stale,offline}` 各含 shot / shot-1 / shot-2 / elements / bounds / meta；两次 capture 哈希一致                                                                                                                                        | agent |
| 4.5 | stale 下主操作不可用    | 截图 + 测试名       | `states/stale` 中两个按钮 disabled，并显示 `This approval expired…`；`reconnect_does_not_replay_queue_or_revive_stale_approval` 断言 stale dock 可见且不可决定                                                                                                | agent |
| 4.6 | 盲评六维 + findings ≥2  | review.json         | 隔离评审写 `review.json`：六维 3/4/3/4/4/3，8 条 findings，13 条 not_checked                                                                                                                                                                                  | agent |
| 4.7 | before/after 改进确认   | 并排图              | 维护者 2026-11-29 确认：stale 从「无 dock」变为「保留 dock + 禁用原因」；pending 从可被 queue 推出变为固定 dock。对比：`baseline/stale`（`ba90dced…`）vs `states/stale`（`0faedf0d…`）；`variants/a/pending`（`706fc2cc…`）vs `states/pending`（`25cff1d2…`） | human |
| 4.8 | status = promoted       | `design status`     | `phase: promoted`；golden 12 个文件已索引；账本与 ADR 哈希写入运行摘要                                                                                                                                                                                        | agent |

> PR-4 交付记录：`3066b4b`（三方向与 pick 工具）、`c920847`（收敛方向 A）、
> `01a40ce`（固定 dock 与可逆 reveal）；门禁、pick/packet/promote、golden、
> 账本与 ADR 0015 在收尾提交。S4.7 已由维护者确认；S3.8 的 Windows 运行仍未验证。

## S5 · 规范化（PR-5）

| #   | 检查点                        | 怎么验证      | 证据                                                                                                                                                                                                                                                                                                        | 判定  |
| --- | ----------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 5.1 | 新会话只读 skill 能跑 capture | 开新会话实测  | 两个无上文子代理：第一个按 skill 建 run、填 brief 后发现 `design new` 记录的是空模板哈希，`capture` 必失败；修复为首次 capture 记录 authored brief 后，第二个子代理从 skill 独立建 `skill-smoke-2`、填 brief、`capture --all-states` 成功（default 43 elements，deterministic yes），`status` 报 `captured` | agent |
| 5.2 | skill ≤120 行                 | `wc -l`       | `wc -l .agents/skills/workbench-ui/SKILL.md` → 105                                                                                                                                                                                                                                                          | agent |
| 5.3 | 命令都存在                    | `agent-check` | `agent-check` 绿：9 skills、10 design commands；每个 `design <sub> --help` 退出 0；临时加入 `cargo xtask design nope` 时报告 `unknown design subcommand`                                                                                                                                                    | agent |
| 5.4 | PR 模板被真实使用             | 一个 PR 链接  | 未验证：模板段已于 2026-11-29 获维护者确认并加入；按约定不发远程 PR，真实 PR 使用留待下一次提交                                                                                                                                                                                                             | human |

> PR-5 交付记录：`workbench-ui` 重写为入口（分类、`design status`、三条硬规则、
> 规则索引），`AGENTS.md` 只加一行指针；`agent-check` 扫描 skill 与 AGENTS.md
> 中的 `cargo xtask design …` 并逐个 `--help` 验证；`design new` 不再记录空
> 模板哈希，首次 `capture` 记录 authored brief，新增 `--refresh-brief`；`status`
> 在多 run 时给出 `--run` / `new` 两条路径，local / baseline 不再进入 pattern 门。
> 两个无上文子代理实测：第一个复现并定位了 brief 哈希缺陷，修复后第二个独立
> 完成 capture。S5.4 的模板段已加入，真实 PR 使用待下一次提交。

## S6 · 复制（PR-6）

| #   | 检查点                      | 怎么验证               | 证据                                                                                                                                                                                                          | 判定  |
| --- | --------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 6.1 | 第二 surface 无新增流程代码 | diff 只含 surface 文件 | tool-call 只加 `session/tool_call.rs`、测试、catalog/checks 条目；没有 surface 分支或专用脚本。`pick` / `runcheck` / `promote` 的改动是把 approval-dock 假设改成按 run slug 定位 surface 的泛化，不是新流程。 | agent |
| 6.2 | 全链路复用                  | 跑一遍 status→promote  | `design status --run tool-call` → `phase: promoted`；golden 12 个文件已索引；`docs/design/evidence/tool-call.json`、ADR 0016、账本已写入；`design check --run tool-call` 通过。                               | agent |
| 6.3 | 重复问题已固化              | 规则 ID 列表           | STA-07 → `design-lint/selection-shape`（注入 05）；STA-08 → `card_states_carry_distinct_text`（注入 13）；A11Y-03/04、LAY-03 → `gate_surface_fits`；PROC-05 → before/after 哈希。                             | agent |
| 6.4 | 四指标可计算                | 一段脚本或清单         | `cargo xtask design metrics`：合规率 26/34（76.5%）、门捕获率 13/13（最近一次完整 selftest）、返工率 0/2、规则存活率 32/40（80%）；口径与限制见 `retro.md`。                                                  | agent |

> PR-6 交付记录：tool-call 方向 A（维护者原话「密度和使用体验优先」）、四状态
> golden、ADR 0016、`design metrics`、STA-07/08 门、JSON UTF-8 修复。隔离评审
> 首轮抓到 decided 卡丢失参数/原因，修复后重评：hierarchy 4 / density 4 /
> alignment 5 / states 5 / copy 4 / a11y 4。S3.8 的 Windows 运行仍未验证；
> S5.4 的真实 PR 使用仍待人类提交。

## S7 · 稳态

| #    | 检查点                     | 怎么验证              | 证据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 判定  |
| ---- | -------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 7.1  | 季度 audit 可跑            | 命令输出              | `cargo xtask design audit`（2026-11-29）：5 个来源、52 条处置、4 条处置的规则全 pending、6 条 pending 规则；仓库内来源 15 个标题与 pin 一致；`--refresh` 报告 4 个外部来源 HEAD 已移动，规则不失效                                                                                                                                                                                                                                                                                                      | agent |
| 7.2  | 规则存活率 ≥60%            | 统计                  | 删除 MOT-02 / DATA-02、新增 STA-09 后：`design metrics` 与 `design audit` 均为 33/39 = 84.6%                                                                                                                                                                                                                                                                                                                                                                                                            | agent |
| 7.3  | golden 更新流程用过一次    | 命令记录              | 已执行：`ab369f7` 改 dock 标签 → 重采四状态/最小窗口/125%/150% → 隔离评审（7 findings）→ `design check --run` → `design promote`；golden 与索引已替换                                                                                                                                                                                                                                                                                                                                                   | human |
| 7.4  | 逃逸缺陷可归因             | 一次复盘              | `retro.md` §7.3：decided 卡丢失记录由评审在 promote 前抓到；缺口是缺少“状态切换后保留记录”的断言，已补 STA-09 与 `card_keeps_the_record_in_every_state`                                                                                                                                                                                                                                                                                                                                                 | human |
| 7.5  | 交接包仅剩证据             | 按退役清单删除并 `rg` | 已删除 RESUME、work-orders 与两份种子；保留 README / brief / checkpoints / retro / payload/agent-uiux-gpui-metis；`rg` 无工作树引用；`docs/design/` 独立运行；`just ci` 与 `just agent-check` 绿                                                                                                                                                                                                                                                                                                        | agent |
| 7.6  | 复评发现按单修复           | 一轮 promote 记录     | 已执行：`59501ac` 让禁用决策标签保留完整 muted token（stale/offline 约 2.3–2.4:1 → ≥4.2:1）→ 重采四状态/最小窗口/125%/150%（哈希与评审包一致）→ 隔离评审（hierarchy 3 / density 4 / alignment 3 / states 4 / copy 3 / a11y 4）→ `design check --run` → `design promote`；阅读顺序后经核对为元素列表排序造成的误读，源链接箭头与动作簇对齐仍未修                                                                                                                                                         | agent |
| 7.7  | 源链接行为与 brief 对齐    | 一轮 promote 记录     | 已执行：`af21d9d` 去掉下拉箭头，且只在 pending/stale 且 Host 可达时显示源链接（offline/submitting 不再混入可用外观的导航动作）→ 重采四状态/最小窗口/125%/150% → 隔离评审（hierarchy 3 / density 4 / alignment 3 / states 4 / copy 4 / a11y 4，copy +1）→ `design check --run` → `design promote`；动作簇右脊与 Notice 层级仍未修                                                                                                                                                                        | agent |
| 7.8  | 动作簇共享右缘             | 一轮 promote 记录     | 已执行：`9622397` 把 `View tool call` 移入动作列、放在决策按钮下方（按钮边界对齐；源链接消失时决策不上移）→ 重采四状态/最小窗口/125%/150% → 隔离评审（hierarchy 3 / density 4 / alignment 4 / states 4 / copy 4 / a11y 4）→ `design check --run` → `design promote`；层级扁平、Notice 同色、ghost 文字内缩 10px 仍未修                                                                                                                                                                                  | agent |
| 7.9  | 标签 token 与源链接右缘    | 一轮 promote 记录     | 已执行：`0cad363` 把颜色落到 `Label`（此前写在包裹 `div` 上，被 `Label` 重置为 foreground）、`6a91a6e` 去掉源链接的 ghost 横向内边距 → 重采四状态/最小窗口/125%/150% → 隔离评审（hierarchy 2 / density 4 / alignment 3 / states 4 / copy 4 / a11y 2）→ `design check --run` → `design promote`；复评新抓到的 150% stats 行裁切与 dock 带比卡片宽 10px 属 composer 策略，列为下一 run                                                                                                                    | agent |
| 7.10 | composer 新 surface 三方向 | 一轮 promote 记录     | 已执行：`composer` run 建 brief（default/pending/queue）→ 三个真变体 a/b/c（哈希距离 53/24/33，门槛 16）→ 维护者选 B 并写入原话 → `518f3d7` 实现内容定高、tail-follow 锚定与 240px timeline 下限 → `design check --run` 抓到 stats 触发器 18px 命中高度并修复（`7105dae`）→ 重采三状态/最小窗口/125%/150% → 隔离评审（hierarchy 3 / density 4 / alignment 3 / states 4 / copy 3 / a11y 3）→ `design promote`；已知缺口（queue 与输入无间距、长 queue 滚走输入、输入边界 1.68:1、中英混排）记入 ADR 0017 | agent |
| 7.11 | workbench shell 三方向     | 一轮 promote 记录     | 已执行：`workbench-shell` run 建 brief（pending/decided/stale/offline）→ 三个真变体 a/b/c（哈希距离 67/62/41，门槛 16）→ 维护者原话「按 A 的骨架 + 运行中 Turn 卡做」→ 折叠 B/C，probe 只保留文档流 + 运行中 Turn 卡 → 重采四状态/最小窗口/125%/150% → 隔离评审（hierarchy 3 / density 3 / alignment 3 / states 4 / copy 3 / a11y 2，5 findings）→ `design promote`；已知缺口（侧栏调试表单、卡片边界 1.68:1、rail 逐文件状态、review 留白、150% 滚动锚定）记入 ADR 0018                                | agent |
| 7.12 | 生产 Turn IA 重采          | 一轮 promote 记录     | 已执行：`c82b1e7` 按 Turn 分组时间线、`2a311e8` 更新文档 → 重采四状态/最小窗口/125%/150%，并补 post-turn 与 review 额外采集 → 隔离视觉评审（hierarchy 4 / density 4 / alignment 3 / states 4 / copy 3 / a11y 3，9 findings）→ `design check --run` → `design promote`；golden 替换为生产卡片，post-turn 与 review 仍为 target 额外采集                                                                                                                                                                  | agent |

> S7 记录：`design audit` 与到期标记机制已入库；6 条延期规则统一标 `2027-Q1`，
> 到期后 audit 退出 1；MOT-02 / DATA-02 删除，STA-09 新增。golden 更新链已
> 跑通，并暴露、修复了 promote 的同日账本去重缺陷，返工率变为 1/2。7.6 起的
> 复评修复沿用同一条链：代码修复先提交，重采后确认与评审包哈希一致，再 promote。
> S3.8 的 Windows 运行与 S5.4 的真实 PR 使用仍未验证，不能写成通过。

## 交接回执

| 项                   | 值                                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 执行者 / 环境        | agent / Linux（direnv + Nix）；无 Windows runner                                                                             |
| 基线 commit          | `73cde8a`                                                                                                                    |
| 完成的 PR            | PR-1 到 PR-6、S7 首次季度 audit、交接包退役与 golden 更新链                                                                  |
| 未完成的检查点及原因 | S3.8 Windows CI 未运行（无 runner、无远程 PR）；S5.4 真实 PR 使用待人类提交                                                  |
| 下一步建议           | 处理复评中的阅读顺序发现（决策按钮先于身份/原因）；下一个季度 audit 复核 6 条 `2027-Q1` 延期；评审后追加 `human:<name>` 回执 |
