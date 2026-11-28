# 续跑入口

> 给「没有本轮对话上下文的新 agent」：只读仓库就能继续。不需要 zip、不需要
> 仓库外副本、不需要 `/tmp` 里的上游浅克隆。最后更新：2026-11-29。

## 1. 当前状态

| 项      | 值                                                                                  |
| ------- | ----------------------------------------------------------------------------------- |
| 分支    | `main`                                                                              |
| PR-1    | 已完成：`e3d4f03`（规则与 ADR）、`870ff7e`、`7641dac`、`91d8bec`                    |
| PR-2    | 已完成并本地提交：`affb50b`（确定性采集通道）                                       |
| PR-3    | 已完成并本地提交：`7a4a09d`（规则门禁：`lint` / `coverage` / `selftest` / `check`） |
| 验证    | PR-2 `affb50b` 上 `just ci` 全绿（256 + 5 tests）；PR-3 门禁见 `checkpoints.md` S3  |
| 远程 PR | 无；按约定由维护者本地审核，agent 不 push、不开 PR                                  |
| 检查点  | S0–S3 完成（S3.8 Windows 未运行，不能写成通过）；S4 起空白                          |
| 下一步  | `work-orders/04-pilot-and-rollout.md` 的 PR-4，开工前需维护者放行                   |

## 2. 新会话阅读顺序

1. 本文件。
2. [`checkpoints.md`](checkpoints.md)：S0–S2 有证据，S3 起空白。
3. [`work-orders/03-gates.md`](work-orders/03-gates.md)。
4. [`docs/design/README.md`](../../design/README.md) 与
   [ADR 0014](../../decisions/0014-adopt-design-evidence-loop.md)。
5. [`brief.md`](brief.md)：S0 的七问。

`payload/` 里的两份长文是依据，不是工单；执行前不必通读。

## 3. 权威位置

| 内容         | 位置                                                |
| ------------ | --------------------------------------------------- |
| 规则（正本） | `docs/design/catalog.toml`                          |
| 来源章节处置 | `docs/design/dispositions.toml`                     |
| 来源引用     | `docs/design/sources.lock.toml`                     |
| 规则的理由   | `docs/design/rules/{tokens,layout,states,copy}.md`  |
| 决策         | `docs/decisions/0014-adopt-design-evidence-loop.md` |
| 过程与工单   | 本目录                                              |

## 4. 外部依赖：没有必须的

- 来源锁里的 `repo + commit` 是可重建引用，不是本地路径；规则正文已全部落在
  `catalog.toml`，上游消失只影响追溯，不影响执行。
- 交接包已完整入库；任何仓库外副本、临时克隆或 zip 都可删除，删掉后
  `just ci` 与后续工单不受影响。
- 复核来源时：Git 按 `repo + commit` 取回；web / document 先看
  `content_sha256` 与 `archive_url`；都不可达就在 `verification` 记
  `unreachable <date>`，规则不因此失效。
- 唯一需要的外部输入是 Metis 自身源码与 flake 工具链。

## 5. 已经是决定的事（不要重新讨论）

- 来源锁允许多种 `kind`；非 Git 的字段与验证约定见 `sources.lock.toml` 头注释。
- 仿制某个产品的 UI/UX：记为 `kind = "product"`，按**功能**切分 section，
  逐节 adopt / adapt / reject；交互语义与信息结构可采纳，品牌资产（颜色、
  字体、图标、logo、插画）reject；Metis 自身 capture 是唯一 golden。
- 工作包必须放在仓库内，保证换 agent 可续跑。
- PR 一次一单；agent 停在提交，merge 属于人类；不开远程 PR，除非维护者明确要求。
- capture 只接受连续两次逐字节相同的帧；Linux 用 headless Sway + grim，
  Windows / macOS 明确 `exit 2`，不生成假截图。

## 6. 开工前的最小验证

```sh
direnv allow                  # 或 nix develop；agent shell 用 direnv exec .
direnv exec . just ci
git --no-pager log --oneline -3
```

然后按工单 04 进入 PR-4（审批 dock 试点），第一条命令是
`cargo run -q -p xtask -- design status`。PR-3 已提供 `design lint`、
`design coverage`、`design selftest` 与 `design check`；`design check` 目前只校验
已提交的证据索引，before/after run 检查随 PR-4 落地。

## 7. 维护规则

完成任一工单时，在同一次提交里更新 `checkpoints.md` 与本文件的「当前状态」；
没有证据的检查点不能写成通过。历史工单不回改；需要偏离时在 PR 里说明原因，
并同步更新本文件。PR-6 完成并通过 S7 首次 audit 后，按
[`work-orders/04-pilot-and-rollout.md`](work-orders/04-pilot-and-rollout.md)
的退役清单收缩本目录；在此之前不删除仍被引用的文件。
