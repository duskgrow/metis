# 工单 01 · PR-1：设计规则的文档与目录

> **已完成（PR-1，2026-11-29）。** 保留为过程记录，不要重做；执行入口是
> [`RESUME.md`](../RESUME.md)。

> 目标仓库：`duskgrow/metis`
> 基线：`main@827d958`（或更新后的 main）
> 类型：**docs-only**。不改 Rust、不改 UI、不新增 CI。
> 依赖：无。这是第一单。

## 1. 先读什么

按顺序读，不要跳：

1. `docs/workbench-experience.md` —— 体验语义正本。
2. `docs/workbench-component-contracts.md` —— 组件契约与偏离登记。
3. `docs/decisions/0006-use-gpui-kit-for-mvp-ui.md` —— UI 技术边界。
4. `.agents/skills/workbench-ui/SKILL.md` —— 现有流程，**本 PR 不修改它**。
5. 本目录的 `payload/design-catalog.seed.toml` —— 规则与处置的种子。

读完先回答一句：这套东西**不改**哪些东西？（答案应包含：产品语义、公开 API、键盘行为、状态含义。）

## 2. 产出

### 2.1 `docs/design/sources.lock.toml`

只记来源，不复制正文：

```toml
[[source]]
id = "gpui-kit-guides"
repo = "longbridge/gpui-kit"
commit = "main@2026-11" # 换成你核对时的真实 commit
sections = ["design-thesis", "visual-language.color", "..."]
```

来源至少四个：`gpui-kit-guides`、`metis-experience`、`oil-ui`、`huashu-design`、`ui-ux-pro-max`。
`sections` 要能对应到原文的二级标题，宁可多列，不要少列。

### 2.2 `docs/design/dispositions.toml`

每个 section 一条处置：

```toml
[[disposition]]
source = "oil-ui"
section = "comparison-page"
verdict = "adapt" # adopt | adapt | reject
why = "同屏对比有效，但候选必须是可编译的 GPUI 变体"
rules = ["PROC-02"]
```

要求：

- `reject` 必须写理由，`rules = []`；
- `adopt` / `adapt` 至少指向一条规则；
- 不允许有 section 没有 disposition（这是 `coverage` 将来要检查的）。

### 2.3 `docs/design/catalog.toml`

以种子为起点，按仓库实际裁剪，**总数 ≤ 40**。每条规则必须有：

```toml
[[rule]]
id = "TOK-01"
title = "应用代码不得出现裸颜色"
assertion = "workbench/** 除 theme.rs 外不出现 rgb( / hsla( / 0x"
layer = "lint" # type | lint | test | golden | ci | prose
enforced_by = "design-lint/raw-color"
severity = "error"
source = "gpui-kit-guides#visual-language.color"
```

自检：

- 每条 `assertion` 都能判定真假；写不出判定的，删掉；
- `prose` 规则必须有 `review_checkpoint`；
- 不新增种子里没有的规则，除非你能指出它来自哪个来源章节。

### 2.4 `docs/design/rules/{tokens,layout,states,copy}.md`

每篇 40–80 行，只解释「为什么」，引用规则 ID，例如：

```markdown
# 颜色的约束

Metis 的颜色只有一个来源：`theme.rs` 的 `ResolvedTokens`。
应用代码里的裸颜色会让主题切换、对比度检查和高对比模式同时失效（TOK-01 / TOK-04）。

## 为什么不用 `cx.theme()` 直接取色

...
```

**不要**把 catalog 的规则正文复制过来。

### 2.5 `docs/decisions/00xx-adopt-design-evidence-loop.md`

用仓库下一个空号，按现有 ADR 的短格式：

```markdown
# 00xx: 采用设计证据闭环

- Status: Proposed
- Date: 2026-11-28
- Related: ADR-0006, docs/workbench-experience.md

## Context

当前设计判断只存在于文档与 review 中；没有可复现的屏幕证据，
agent 无法验证自己的改动，评审也拿不到稳定的对照物。

## Decision

引入 L0–L5 的分层执行：

- 规则进 catalog（可审计）
- 静态检查进 lint（可阻断）
- 行为进 headless 测试
- 视觉进 capture + golden
- 流程进 xtask 状态机（不可跳步）
  只改流程与工具，不改产品语义。

## Consequences

- 规则有执行层，不再依赖记忆
- 证据可复现、可对照

* 增加一条本地工具链与 CI 作业
* 需要维护 catalog 与 allowlist

## Alternatives considered

1. 不改造：继续靠文档 + review
2. 只写文档：多一份规范，仍然不可执行
3. 引入外部 UI skill：媒介与默认值不匹配（见 dispositions 的 reject 项）
4. 本方案
```

## 3. 验收（逐条在 PR 描述里回答）

- [ ] `just fmt` 通过
- [ ] `just agent-check` 通过
- [ ] `sources` 的每个 section 都有 disposition
- [ ] 每条 `adopt/adapt` 至少指向一条存在的规则
- [ ] 每条规则有 `layer` 与 `enforced_by`；`prose` 有 `review_checkpoint`
- [ ] 规则总数 ≤ 40
- [ ] ADR 含 Context / Decision / Consequences / Alternatives
- [ ] ADR 写明「不改产品语义」与「不做清单」

## 4. 禁止

- 新增 lint、CI、Rust 代码；
- 修改 `.agents/skills/workbench-ui/SKILL.md`（PR-5 才动）；
- 把 `payload/*.md` 整段复制进 `docs/design`；
- 把 Oil UI / huashu / UI UX Pro Max 的正文放进仓库；
- 新增依赖。

## 5. PR 描述模板

```markdown
## What

Add the design rule catalog, dispositions, source lock, rule rationale, and ADR.

## Why

Design decisions currently have no executable layer; see ADR 00xx.

## Scope

Docs only. No Rust, no CI, no UI change.

## Verification

- `just fmt` ✅
- `just agent-check` ✅
- catalog rules: NN (≤40)
- dispositions: NN (sources: 5, sections: NN)
- rejects with reason: NN
```
