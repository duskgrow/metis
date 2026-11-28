# Metis 设计闭环 · 交接包

> **仓库内位置：`docs/research/design-evidence-loop/`。** 本目录是 2026-11-28 的过程工作包，
> 作为 dated evidence 保留；规则正本仍是 [`docs/design/catalog.toml`](../../design/catalog.toml)
> 与 [ADR 0014](../../decisions/0014-adopt-design-evidence-loop.md)。**新会话先读
> [`RESUME.md`](RESUME.md)**。PR-1 已提交（`e3d4f03`、`870ff7e`），下一步 PR-2，
> 需人类放行。

这份目录是给「在 Metis 仓库里干活的 agent」的完整工单，不是又一份调研。
调研与方案在 `payload/` 里，只作依据；真正要执行的是 `work-orders/` 里的工单
（覆盖 PR-2 到 PR-6；`01` 是 PR-1 的历史记录）。

## 1. 谁做什么

下表记录交接时的历史分工，不是接手 agent 的环境限制。

| 角色        | 谁                                                         | 能做                                             | 不能做                                        |
| ----------- | ---------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------- |
| 作者 / 审阅 | 本轮对话的 lead（Windows，无仓库、无 Rust 工具链、无网络） | 写 ADR、规则目录、处置清单、工单、代码骨架、评审 | clone、编译、跑 `just ci`、原生截图、视觉判断 |
| 执行        | 你本地的 agent（Linux / WSL2，有仓库与工具链）             | 落代码、接 CI、跑采集、填检查点                  | 替你选方向、替你批准                          |
| 决策        | 你                                                         | pick 方向、merge、判断「这个界面是否成立」       | 把视觉判断外包给 agent                        |

**结论：我负责「写对」，执行 agent 负责「跑通」，你负责「拍板」。** 这不是能力谦虚，是环境事实：本会话在 Windows 上，shell 无网络（TLS 失败）、无 cargo/rustc，而 Metis 的原生采集链是 Linux 的 headless Sway + lavapipe；Windows 即使装上工具链，gpui-kit 固定的 GPUI 快照也没有 headless renderer。

## 2. 目录内容

```text
docs/research/design-evidence-loop/
  RESUME.md                     # 新会话从这里开始：当前状态、阅读顺序、已定事项
  README.md                     # 本文件：角色、顺序、验收原则
  brief.md                      # S0 七问（过程改造的 New pattern brief）
  checkpoints.md                # S0–S7 检查点清单，执行者逐条填
  work-orders/
    01-docs-and-rules.md        # PR-1（历史）：只写文档与规则目录
    02-capture-channel.md       # PR-2：隐藏子命令 + status/new/capture
    03-gates.md                 # PR-3：lint + coverage + selftest + CI
    04-pilot-and-rollout.md     # PR-4/5/6：试点、入口、复制
  payload/
    agent-uiux-gpui-metis.md    # 调研（只作依据，不进 docs/design）
    metis-design-retrofit-plan.md  # 方案（含 Q1–Q4、S0–S7）
    design-catalog.seed.toml    # 40 条规则 + 24 条处置种子
```

## 3. 怎么用

1. 新会话从 `RESUME.md` 开始；工作包已随仓库提交，直接从本目录读取，
   不要再依赖仓库外副本。
2. PR-1 已完成（`e3d4f03`、`870ff7e`），S0 检查点见 `checkpoints.md`。
   下一步是 `work-orders/02-capture-channel.md`；开始前先确认 S1/S2 检查点。
3. PR-2 结束必须能在干净环境里截出六张图。
4. 再发 `03-gates.md`；这一单结束必须能让「故意写坏的设计」变红。
5. 每一单结束，让执行 agent 把 `checkpoints.md` 对应行填上「命令 / 输出 / 证据路径」，没有证据的行一律视为未完成。

## 4. 验收原则（给执行 agent 的硬约束）

- **检查点是二值的**：能演示、能命令验证就过；「基本可用」「应该没问题」不算。
- **没有跳过的检查**：跑不了就写「未验证 + 原因」，不能写成通过。
- **一次一个 PR**：禁止把多个工单合成一个大 PR。
- **不改产品语义**：`docs/workbench-experience.md` 是正本；工单只改流程与工具。
- **不 vendor 外部 skill**：只记 commit 与处置，不复制正文。

## 5. 不要交给执行 agent 的东西

- 三个 skill 仓库的整份内容（它会照着写 HTML/CSS）。
- 本对话的全部记录（噪声太大；工单已经提炼过）。
- 「顺便把 UI 也重做一下」这种合并指令（先用 PR-4 的试点证明流程，再谈重做）。

## 6. 如果只想先理解 PR-1

读 [`brief.md`](brief.md) 与 [ADR 0014](../../decisions/0014-adopt-design-evidence-loop.md)。
PR-1 是纯文档、零代码、可回滚，却把「决定、规则、处置、来源」固定下来；
之后所有 PR 都引用它，而不是引用这两份 md。
