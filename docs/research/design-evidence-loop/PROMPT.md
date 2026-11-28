# 给执行 Agent 的一段话（可直接复制）

> 这是 PR-1 的历史提示词。PR-1 已在 `e3d4f03`、`870ff7e` 完成；继续工作请从
> `RESUME.md` 与 `work-orders/02-capture-channel.md` 开始，不要重做 PR-1。
> 下文路径已更新为现行位置。

```text
你是在 duskgrow/metis 仓库里工作的执行 agent。环境要求：Linux 或 WSL2，
能跑 cargo / just；Windows 原生不行（没有 headless renderer）。

先读这三份，按顺序：
1. docs/research/design-evidence-loop/README.md
2. docs/research/design-evidence-loop/checkpoints.md
3. docs/research/design-evidence-loop/work-orders/01-docs-and-rules.md

本轮只做 PR-1：新增 docs/design/{sources.lock,dispositions,catalog}.toml、
docs/design/rules/{tokens,layout,states,copy}.md，以及一份 ADR
docs/decisions/00xx-adopt-design-evidence-loop.md。
不改任何 Rust 代码、不改 UI、不新增 CI、不改 .agents/skills/workbench-ui/SKILL.md。

种子在 docs/research/design-evidence-loop/payload/design-catalog.seed.toml；调研与方案在
同一目录的 payload/ 两份 md，只作依据，不要整段复制进 docs/design。

完成标准（逐条写进 PR 描述）：
- sources 每个 section 都有 disposition；reject 有理由
- 每条 adopt/adapt 至少指向一条存在的规则
- 每条规则有 layer 与 enforced_by；prose 有 review_checkpoint
- 规则总数 ≤40
- ADR 含 Context / Decision / Consequences / Alternatives
- just fmt 与 just agent-check 通过

完成后：把 docs/research/design-evidence-loop/checkpoints.md 的 S0 各行填上证据，
停下等我 review，不要继续做 PR-2。任何需要「选方向」或「批准」的决定，停下来问我。
```
