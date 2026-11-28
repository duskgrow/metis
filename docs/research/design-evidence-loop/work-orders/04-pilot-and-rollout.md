# 工单 04 · PR-4 / PR-5 / PR-6：试点、规范化、复制

> 依赖：PR-2（采集通道）与 PR-3（门禁）合入。
> 这三单可以分开提，但顺序不能变：先在一个 surface 上跑通，再把流程写进 skill，最后复制。
> 注意：PR-4 有一个**人类闸门**（pick），执行 agent 不得代选。

## 1. PR-4：审批 dock 试点

### 范围

只改审批 dock（`session/composer.rs` 的 `approval_dock`）及其必需的 token / 测试。
不改别的 surface，不改语义。

### 步骤

1. `cargo xtask design new approval-dock --surface approval --kind pattern`
2. 写 brief：任务、作用域/参数/影响、四个状态（pending / decided / stale / offline）、键盘路径、token、无障碍、长文本。
3. 写 3 个变体（dev-only），必须至少两个轴不同（布局 / 层级 / 密度 / 交互），不能只换颜色。
4. **停下来让人选**：执行 agent 输出三个变体的截图与差异说明，等用户给原话；写入 `pick.json`。
5. `capture --all-states` → `check` → 修 → 再 capture。
6. `packet` → 派隔离评审者 → `review.json`（六维 + findings ≥2 + not_checked）。
7. `promote`：变体文件移出工作树，写 `docs/design/evidence/approval-dock.json`、ADR、ledger 条目。

### 验收

- [ ] 三个变体两两差异达标，且用户能不看代码说出区别
- [ ] `pick.json` 含用户原话
- [ ] 第一轮 `check` 至少抓到一个真实问题
- [ ] 四状态截图齐全；stale 下主操作不可用
- [ ] `review.json` 六维齐全、findings ≥2
- [ ] before/after 人工确认 ≥2 个真实改进，交互测试无回归
- [ ] `status = promoted`；变体文件不在工作树

### 禁止

- agent 自己选方向；
- 顺手改 tool-call 卡或 header；
- 用「整体更精致」当改进理由。

## 2. PR-5：把流程写进入口

### 范围

只改入口与说明，不改规则本身。

### 产出

- `.agents/skills/workbench-ui/SKILL.md`：≤120 行，只保留
  1. 何时用；2) Local vs New pattern 的分类问题；3) 第一条命令 `cargo xtask design status`；
  2. 三条硬规则（不新增 GPUI 直接依赖 / 语义 token 是正本 / 评审是建议不是批准）；
  3. 规则索引指针。
- `AGENTS.md`：**只加一行**指针，不复制规则。
- `docs/design/rules/*.md`：补齐四篇（若 PR-1 只写了骨架）。
- PR 模板：加「Design evidence」段。
- `xtask agent-check`：扫描 skill 与 AGENTS.md 里的 `cargo xtask design …`，逐个 `--help` 验证存在。

### 验收

- [ ] 一个**没有上文的新会话**，只读 skill 能独立完成一次 `capture`
- [ ] skill ≤120 行，且不含规则正文
- [ ] skill 里每条命令都能解析（agent-check 绿）
- [ ] PR 模板证据段被至少一个真实 PR 使用
- [ ] `just ci` 绿

### 禁止

- 在 skill 里复制 catalog 的规则正文；
- 同时保留旧的流程段落（会造成两套说法）。

## 3. PR-6：复制到第二个 surface

### 范围

选 tool-call 卡（`session/timeline.rs` 的 `ToolCallView`）做第二例。
目标不是「再做一个界面」，而是证明**工具可复用、流程无特例**。

### 验收

- [ ] 第二个 surface **没有新增流程代码**（只加 brief、变体、测试、token）
- [ ] 复用 `status/new/capture/check/packet/promote` 全链路
- [ ] 两次试点中重复出现的问题被固化成规则或测试（列出对应 ID）
- [ ] allowlist 到期项 = 0
- [ ] 能从仓库数据算出四个指标：合规率、门捕获率、返工率、规则存活率
- [ ] 写一页复盘：哪些检查点没用、哪些规则从未触发、删了什么

### 禁止

- 为第二个 surface 写「专用脚本」；
- 在复盘里只写成绩，不写删掉了什么。

## 4. S7：交接包退役

触发：PR-6 完成，且 S7 首次季度 audit 通过。此时规则、证据与入口都已固化，
本目录只保留审计所需的最小证据，不再保留可执行工单。

保留：

- `README.md`：收缩为索引，指向 `docs/design/` 与 ADR 0014；
- `brief.md`：S0 的七问与边界；
- `checkpoints.md`：S0–S7 的证据；
- `payload/agent-uiux-gpui-metis.md`：外部 skill 的 dated research。

删除：

- `RESUME.md`、`work-orders/`；
- `payload/metis-design-retrofit-plan.md`、`payload/design-catalog.seed.toml`。

理由：工单与提示词是执行脚手架，git 历史可查；种子是 catalog 的第二份副本，
留在工作树会随规则演进漂移。

验收：

- [ ] `rg` 上述文件名，工作树中无引用；
- [ ] `docs/design/` 不依赖本目录即可执行；
- [ ] `just ci` 与 `just agent-check` 绿。

## 5. 三单共同的完成定义

`cargo xtask design status` 对每个已完成的 run 都输出 `phase: promoted`，且：

- evidence 文件存在、哈希与 run 匹配；
- ADR 记录了方向与被否掉的方案；
- ledger 有一条外观记录；
- 变体文件不在工作树；
- `just ci` 绿。
