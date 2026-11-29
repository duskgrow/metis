# Metis 设计闭环 · 交接包

> **仓库内位置：`docs/research/design-evidence-loop/`。** 本目录是 2026-11-28 的过程工作包，
> 作为 dated evidence 保留；规则正本仍是 [`docs/design/catalog.toml`](../../design/catalog.toml)
> 与 [ADR 0014](../../decisions/0014-adopt-design-evidence-loop.md)。
> **新会话先读 [`RESUME.md`](RESUME.md)**：当前状态、阅读顺序与已定事项都在那里。

这里放执行工单、检查点和调研依据，不是又一份规则文档。规则在 `docs/design/`，
执行从 `RESUME.md` 开始，调研与方案在 `payload/` 里只作依据。

## 目录

```text
docs/research/design-evidence-loop/
  RESUME.md                     # 新会话入口：当前状态、阅读顺序、已定事项
  README.md                     # 本文件：目录与验收原则
  brief.md                      # S0 七问（过程改造的 New pattern brief）
  checkpoints.md                # S0–S7 检查点与证据
  retro.md                      # PR-6 复盘：四项指标、触发过的规则、删掉的东西
  work-orders/
    01-docs-and-rules.md        # PR-1（已完成，过程记录）
    02-capture-channel.md       # PR-2（已完成）：隐藏子命令 + status/new/capture
    03-gates.md                 # PR-3（已完成）：lint + coverage + selftest + CI
    04-pilot-and-rollout.md     # PR-4/5/6（已完成）+ S7 退役清单
  payload/
    agent-uiux-gpui-metis.md    # 调研（dated evidence）
    metis-design-retrofit-plan.md  # 方案（dated evidence）
    design-catalog.seed.toml    # 历史种子（已被 catalog.toml 取代）
```

## 验收原则（给执行 agent 的硬约束）

- **检查点是二值的**：能演示、能命令验证就过；「基本可用」「应该没问题」不算。
- **没有跳过的检查**：跑不了就写「未验证 + 原因」，不能写成通过。
- **一次一个 PR**：禁止把多个工单合成一个大 PR。
- **不改产品语义**：`docs/workbench-experience.md` 是正本；工单只改流程与工具。
- **不 vendor 外部 skill**：只记 commit 与处置，不复制正文。

## 不要交给执行 agent 的东西

- 三个 skill 仓库的整份内容（它会照着写 HTML/CSS）。
- 本对话的全部记录（噪声太大；工单已经提炼过）。
- 「顺便把 UI 也重做一下」这种合并指令（先用 PR-4 的试点证明流程，再谈重做）。

## 退役

PR-6 完成并通过 S7 首次 audit 后，按
[`work-orders/04-pilot-and-rollout.md`](work-orders/04-pilot-and-rollout.md)
的「S7：交接包退役」收缩本目录；在此之前不删除仍被引用的文件。
