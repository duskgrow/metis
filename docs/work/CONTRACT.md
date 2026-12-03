# Work 服务契约

这份文档定义 Metis 工作账本的数据模型、派生规则、写入权限、交付门禁和接口。
`packages/metis-work` 是唯一实现；Host、UI、CLI 和测试都调用它，不再有第二套逻辑。

账本**不在项目仓库里**。项目对它零感知：没有文件、没有标记、没有 CI 门禁。分层理由与
一次性任务语义见 [ADR 0019](../decisions/0019-work-ledger-as-dsh-capability.md) 和
[ADR 0022](../decisions/0022-one-shot-work-items.md)。

## 1. 分层

| 层                | 拥有什么                                                       | 不拥有什么                 |
| ----------------- | -------------------------------------------------------------- | -------------------------- |
| `@metis/work`     | 条目/回执 schema、phase 代数、依赖、claim 事件、store 读写校验 | dsh、项目路径、语言、shell |
| `@metis/dsh-work` | agent tools 与 Session 生命周期（D-5）                         | 条目存储、owner 决策、回执 |
| `@metis/dsh-host` | 项目解析、owner 决策、runner 调度、UI RPC                      | agent loop                 |
| CLI               | 离线/调试/导出的参考客户端                                     | agent 的主契约             |
| Workbench         | 从条目开会话、决策与状态呈现（D-6）                            | 领域不变量                 |

core 不 import dsh。`Vcs`（git 查询）与 `CommandRunner`（执行 check）是注入的接口，
测试用内存实现，不启动子进程。

## 2. store

### 定位

```
~/.metis/work/<projectKey>/
  project.toml      身份与集成分支
  config.toml       词汇与策略（项目级）
  items/<id>.toml   判断
  receipts/<id>.json 证据
  events.jsonl      claim / heartbeat / checkpoint / submit / result / release / expire / close / delete
```

宿主根固定为 `~/.metis`，`METIS_HOME` 可整体覆盖。Metis 的其他宿主数据也在同一个根
下：workbench 会话在 `runs/`，用户级配置是 `config.toml`。

`projectKey` 是 git common directory 真实路径的 sha256 前 16 位：主 worktree 与所有
linked worktree 得到同一个 key，因此同一份判断和同一份租约。运行态路径只允许来自
用户级配置与环境变量，项目级配置不能改它。

### project.toml

```toml
schema = 1
root = "/home/loon/project/metis" # 仅诊断用，不参与判定
remote = "github.com/duskgrow/metis" # 可选，用于仓库移动后的重新关联
first_commit = "9f3c8a1" # 可选，同上
integration = "main"
```

### config.toml

store 里的两个配置文件与条目同一个语法：**扁平 TOML 子集**，没有 section，未知字段
直接拒绝。词汇表的顺序就是优先级，不再单独维护 rank。

```toml
schema = 1
items = "items"
receipts = "receipts"
areas = ["harness", "ui", "platform", "process"]
severities = ["P0", "P1", "P2", "P3", "D"]
budget = "enforced" # advisory | enforced
writes = "enforced" # advisory | enforced
runner_timeout = 900 # 秒；条目里的 timeout 不能超过它
```

覆盖序：代码默认 → 用户级 `~/.config/metis/work.toml` → 项目级 `config.toml` → 环境变量。
`areas` / `severities` 为空表示不校验，未知值由写入路径拒绝。

## 3. 条目

一条目一文件，`items/<id>.toml`。写入走定点替换：只改目标 key，保留注释、顺序与行尾。

```toml
schema = 1
id = "P2-4"
title = "性能验收未执行"
area = "ui" # 对照 config.vocabulary 校验
severity = "P2" # 可选；只对 proposed 有分诊意义
decision = "accepted" # proposed | accepted | deferred | dropped
owner = "loon"
opened = "2026-12-01"
decided_at = "2026-12-01" # 可选
reason = "阻塞 H1 的会话闭环" # deferred / dropped 必填
exit = "三个测试各产出一次可复现测量，阈值记在证据里" # accepted 必填

check_kind = "cmd" # cmd | file | grep | demo
check_run = "just perf-workbench"
check_timeout = 600 # 可选；上限见 config.toml 的 runner_timeout
# file:  check_path
# grep:  check_path + check_pattern
# demo:  check_script

evidence = ["crates/metis/tests/workbench_performance.rs"] # 缺口在哪；仅提示
writes = ["crates/metis/tests/workbench_performance.rs"] # 交付级写集
depends_on = []
review_files = 12 # checkpoint 实测，不手填
review_lines = 600
```

规则：

- `schema` 必须为 1；未知字段、重复字段、未闭合数组都是错误，不静默忽略。
- `id` 与文件名一致；只允许 `[A-Za-z0-9][A-Za-z0-9-]*`。
- `accepted` 必须有非空 `exit` 和 `check`；`deferred`/`dropped` 必须有非空 `reason`。
- `review_files` / `review_lines` 是正整数，由 checkpoint 的 `git diff` 实测回填。
- `evidence` 可为空；路径不存在只产生提示，不阻断任何动作，不参与状态判定。
- `writes` 为空表示该条目不限制写集（例如文档类条目）。
- `check` 的四种形态：`cmd` 在 runner 里执行，退出码 0 为通过；`file` 路径存在；
  `grep` 文件内容匹配；`demo` 无法机器判定，由 owner 在 `submit` 时附
  `--artifact` 签收，回执的 `via` 为 `owner`。

## 4. 回执与结单

```json
{
    "schema": 1,
    "item": "P2-4",
    "commit": "9f3c8a1…",
    "checkHash": "sha256 of the canonical check spec",
    "kind": "cmd",
    "exitCode": 0,
    "durationMs": 1234,
    "outputSha256": "…",
    "artifact": "docs/work/evidence/P0-2.mp4",
    "via": "runner",
    "principal": "host",
    "attempt": 1,
    "at": "2026-12-01T12:00:00.000Z"
}
```

`via` 是 `runner` / `ci` / `owner`；`principal` 是宿主或 CI 的身份。回执只由 runner
（或 demo 的 owner 签收）写入；agent 没有任何写入口。

任务是一次性的交付工作单：

1. 退出码为 0 的回执证明交付在提交时刻通过了验收，条目进入 `verified`。
2. 交付合入后，负责人执行 `close` 写入 `close` 事件（可附落地指针 `ref` 如 PR 号或
   squash commit 与 `note`），条目进入不可逆终态 `done`，同时释放现有 claim。
3. 后续对仓库的任何改动都不会让 `verified` 或 `done` 失效回退；持续性的回归保护由
   仓库内的测试与 CI 承担。
4. 处于 `done` 或 `dropped` 的条目可由负责人随时 `delete` 删除（连同回执文件一并清理）。
   事件日志保留 `close` 记录，防止新提案复用已删除任务的 id。

## 5. 阶段

阶段全部派生，不写回条目文件。

| phase          | 条件                                           |
| -------------- | ---------------------------------------------- |
| `proposed`     | 待分诊                                         |
| `deferred`     | 明确暂缓（需要 reason）                        |
| `dropped`      | 明确不做（需要 reason）                        |
| `ready`        | accepted、活跃依赖都已完成、无有效 claim/回执  |
| `blocked`      | accepted，但 `depends_on` 里有未 `done` 的条目 |
| `claimed`      | 有效 claim，无 checkpoint                      |
| `checkpointed` | 有效 claim，至少一个 checkpoint                |
| `submitted`    | 交付 commit 已登记，等 runner                  |
| `rejected`     | runner 失败；附退出码、输出摘要、attempt       |
| `verified`     | runner（或 demo 签收）通过，等待负责人 `close` |
| `done`         | 已 `close` 结单（永久终态，可随时删除）        |

`verified` 与 `done` 分离：前者表示实现已通过独立验收、可以合入，后者表示负责人确认已落地
结单。由于不依赖回执 commit 是否仍在集成分支历史中，squash-only 合并不会破坏验收状态。

## 6. 依赖

- `depends_on` 是活跃任务之间的就绪门禁，不是调度器；表达「能不能开始」。
- 依赖不能自依赖、不能成环；活跃中的依赖必须存在且 accepted 只能依赖 accepted。
- 上游一旦 `done`（即便随后被 `delete` 删除），该依赖即视为已满足，不再阻塞下游。
- cycle 里的条目，其依赖必须也在 cycle 里或已经 `done`（含已结单并删除的条目）。
- `blocked` 的条目不可 claim；card 返回 `blockedBy`。

## 7. 提交、验收与结单

`submit` 是唯一能进入验收的动作。以下全部成立才转交 runner，否则当场拒绝：

1. 提交者持有该条目的有效 claim；
2. 至少一个 checkpoint；
3. 工作树干净（`writes` 范围内没有 staged / unstaged / untracked 改动）；
4. `claim.base..HEAD` 的改动都在 `writes` 内（`writes` 非空且策略为 enforced 时）；
5. 没有超出 `review_files` / `review_lines`（策略为 enforced 时）；
6. 条目有 `check`。

runner 在**独立的 detached worktree** 上对交付 commit 执行 check，不继承提交者的工作区、
环境之外的状态或索引。结果写入回执：

- 通过 → `verified`；合入后由负责人执行 `close` 转 `done`。
- 失败 → `rejected`，附 `exitCode`、输出摘要与 `attempt`；条目回到可再提交或重新认领的状态。

`demo` 类 check 不进 runner：owner 在 `submit` 时提供已存在的 `artifact`，回执
`via = "owner"`，进入 `verified`，再由 owner `close` 结单。

## 8. 权限与写入

| 动作                                          | 谁                     | 理由                         |
| --------------------------------------------- | ---------------------- | ---------------------------- |
| `decide`（accept/defer/drop）                 | 仅 owner               | 范围是负责人的判断           |
| `close` / `delete`                            | 仅 owner               | 结单与清理历史任务归属负责人 |
| 新增条目                                      | agent（只能 proposed） | 发现缺口要落账，但不能承诺   |
| `claim` / `checkpoint` / `submit` / `release` | 已认证 agent           | 执行与证据                   |
| 回执                                          | runner / owner         | 独立执行路径                 |
| `override`（超预算放行）                      | 仅 owner               | 例外必须显式                 |

写入规则：

- 唯一写者是宿主进程；写入前在内存里校验，再 tmp + rename 原子替换。
- 定点修改条目：只替换目标 key 所在行，保留注释与行尾。
- 事件日志 append-only：崩溃最多丢尾部一行，不会覆盖别人的 claim。
- 单机单用户下 OS 用户就是 owner；`principal` 是 UX 保护，不是安全边界。claim 防止
  重复劳动，不防恶意 agent。

## 9. agent 面与 Host 接口

agent 面的唯一文案正本是 [agent-contract.md](agent-contract.md)。能力在会话开始时把它
原样注入（`agent/pre-step` 或首个 system 段），`work_card` 再提供每张卡的 instruction。
Host、CLI 和任何 skill 都不得维护第二份——副本一旦分叉，模型就会按旧规则行动。

agent 只有 tools（D-5 落地）：

| tool              | 作用                                                |
| ----------------- | --------------------------------------------------- |
| `work_card`       | 取自包含卡片（目标、exit、check、写集、预算、依赖） |
| `work_claim`      | 认领，actor 为 `sessionId`                          |
| `work_checkpoint` | 记录本轮 diff；`turn/end` 也会自动记录              |
| `work_submit`     | 交付，触发 runner                                   |
| `work_release`    | 释放 claim                                          |
| `work_propose`    | 写一条 `proposed`，分配空闲 id                      |

Host RPC（namespace `work`）：

| 方法              | 请求                                                  | 返回                                               |
| ----------------- | ----------------------------------------------------- | -------------------------------------------------- |
| `work/state`      | `{ projectId }`                                       | `{ cycle, items, summary, claims, … }`             |
| `work/inbox`      | `{ projectId }`                                       | `{ decide, blocking, active, done, later, stale }` |
| `work/card`       | `{ projectId, itemId }`                               | `{ id, exit, check, phase, blockedBy, … }`         |
| `work/claim`      | `{ projectId, itemId, agent, sessionId?, worktree? }` | claim                                              |
| `work/release`    | `{ projectId, itemId, reason? }`                      | `{}`                                               |
| `work/checkpoint` | `{ projectId, itemId, demo?, note? }`                 | `{ checkpoint, over, reason }`                     |
| `work/submit`     | `{ projectId, itemId, agent, artifact? }`             | `{ ok, phase, attempt, detail, receipt }`          |
| `work/decide`     | `{ projectId, itemId, decision, reason? }`            | `{ itemId, decision }`（仅 owner）                 |
| `work/close`      | `{ projectId, itemId, ref?, note? }`                  | `{ id, at, ref, note }`（仅 owner）                |
| `work/delete`     | `{ projectId, itemId }`                               | `{ deleted }`（仅 owner）                          |

`work/verify` 不存在：验收是 runner 的内部动作，不经远程接口暴露。

## 10. 错误码

- `work/not-found` `{ itemId }`
- `work/not-accepted` `{ itemId, decision }`
- `work/not-ready` `{ itemId, blockedBy? }`
- `work/already-claimed` `{ itemId, agent }`
- `work/not-claimed` `{ itemId }`
- `work/already-done` `{ itemId }`
- `work/no-checkpoint` `{ itemId }`
- `work/no-check` `{ itemId }`
- `work/dirty-tree` `{ itemId, paths }`
- `work/outside-writes` `{ itemId, paths }`
- `work/over-budget` `{ itemId, files?, lines?, maxFiles?, maxLines? }`
- `work/owner-required` `{}`
- `work/ledger-invalid` `{ itemId?, detail? }`
- `work/invalid-item` `{ itemId? }`
- `work/git-failed` `{ detail? }`

## 11. 已知限制

- 条目按机器隔离；跨机器共享靠 `work export`，不在本轮。
- 账本要求项目是 git 仓库：`projectKey`、写集与评审预算测量都依赖 git。非 git 目录只能跑退化模式。
- 没有事实层：账本不知道代码里有哪些 `todo!()`，也不做引用扫描。`work_propose` 由 agent 或 UI 显式触发。
- `verified` 到 `done` 需要负责人（或合并钩子）显式执行 `close`；账本不从集成分支历史猜测合并结果，也不因后续改动重新打开已结单任务。
- `evidence` 只是提示，路径漂移不会被自动发现；proposed 超过 30 天未分诊会进 `stale`。
- 首次启用时账本为空，旧仓库不会自动获得 backlog。
