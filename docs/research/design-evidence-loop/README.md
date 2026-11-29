# Metis 设计证据闭环 · 过程记录

> Dated evidence（2026-11-28 起），不是规则正本。规则、来源、处置、门禁与已提交
> 证据在 [`docs/design/`](../../design/README.md)；采用这个闭环的决策见
> [ADR 0014](../../decisions/0014-adopt-design-evidence-loop.md)。

本目录只保留审计需要的过程证据：

- [`brief.md`](brief.md)：S0 的七问与边界；
- [`checkpoints.md`](checkpoints.md)：S0–S7 的检查点与证据；
- [`retro.md`](retro.md)：PR-6 指标与 S7 首次季度 audit；
- [`payload/agent-uiux-gpui-metis.md`](payload/agent-uiux-gpui-metis.md)：外部 skill 的
  dated research。

当前执行入口是 [`workbench-ui` skill](../../../.agents/skills/workbench-ui/SKILL.md)
与 `cargo xtask design status`。
