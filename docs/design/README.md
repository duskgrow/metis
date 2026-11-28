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
- 规则说明：[tokens](rules/tokens.md)、[layout](rules/layout.md)、
  [states](rules/states.md)、[copy](rules/copy.md)

## 过程工作包

PR-2 到 PR-6 的工单、检查点和调研依据在
[docs/research/design-evidence-loop](../research/design-evidence-loop/README.md)。
新会话从那里的 [`RESUME.md`](../research/design-evidence-loop/RESUME.md) 开始。
它是 2026-11-28 的过程证据，不是规则正本；当前规则与处置以本目录的 TOML 为准。

当前状态：PR-1、PR-2 已提交（PR-2 `affb50b`），下一步 PR-3，需人类放行；基线证据在
`target/design/baseline/`（未提交）。
