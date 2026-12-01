# Work 服务契约

这份文档定义 Metis 工作账本的数据模型、派生规则、写入权限、交付门禁和接口。
`packages/metis-work` 是唯一实现；Host、UI、CLI 和测试都调用它，不再有第二套逻辑。

账本**不在项目仓库里**。项目对它零感知：没有文件、没有标记、没有 CI 门禁。分层理由和
为什么出库见 [ADR 0019](../decisions/0019-work-ledger-as-dsh-capability.md)。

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
  events.jsonl      claim / heartbeat / checkpoint / submit / release / expire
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
timeout = 600 # 可选；上限见 config.policy.runner_timeout
# file:  check_path
# grep:  check_path + check_pattern
# demo:  check_script

evidence = ["crates/metis/tests/workbench_performance.rs"] # 缺口在哪；仅提示
writes = ["crates/metis/tests/workbench_performance.rs"] # 交付级写集
invalidates = [
  "crates/metis/tests",
  "crates/metis/src/workbench",
] # 缺省等于 writes
depends_on = []
review_files = 12 # checkpoint 实测，不手填
review_lines = 600
```

规则：

- `schema` 必须为 1；未知字段、重复字段、未闭合数组都是错误，不静默忽略。
- `id` 与文件名一致；只允许 `[A-Za-z0-9][A-Za-z0-9-]*`。
- `accepted` 必须有非空 `exit` 和 `check`；`deferred`/`dropped` 必须有非空 `reason`。
- `review_files` / `review_lines` 是正整数，由 checkpoint 的 `git diff` 实测回填。
- `evidence` 可为空；路径不存在只产生 `evidence-missing` 提示，不阻断任何动作。
  它不是锚点，不参与失效判定。
- `invalidates` 缺省等于 `writes`；`writes` 为空表示该条目不限制写集（文档类条目）。
- `check` 的四种形态：`cmd` 在 runner 里执行，退出码 0 为通过；`file` 路径存在；
  `grep` 文件内容匹配；`demo` 无法机器判定，由 owner 在 `submit` 时附
  `--artifact` 签收，回执的 `via` 为 `owner`。

## 4. 回执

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

回执「当前」的条件：

1. `checkHash` 与条目当前 check 一致；
2. `commit` 是**集成分支**的祖先（不是 HEAD 的祖先）；
3. `commit..集成` 没有改动 `invalidates` 里的路径；
4. demo 的 `artifact` 存在。

任一不满足，条目不再是 `done`。用集成分支而非 HEAD 作坐标，是为了让所有 worktree 对
「完成」看到同一个答案。

## 5. 阶段

阶段全部派生，不写回文件。

| phase           | 条件                                            |
| --------------- | ----------------------------------------------- |
| `proposed`      | 待分诊                                          |
| `deferred`      | 明确暂缓（需要 reason）                         |
| `dropped`       | 明确不做（需要 reason）                         |
| `ready`         | accepted、依赖都完成、无有效 claim、无当前回执  |
| `blocked`       | accepted，但 `depends_on` 里有条目没有当前回执  |
| `claimed`       | 有效 claim，无 checkpoint                       |
| `checkpointed`  | 有效 claim，至少一个 checkpoint                 |
| `submitted`     | 交付 commit 已登记，等 runner                   |
| `rejected`      | runner 失败；附退出码、输出摘要、attempt        |
| `verified`      | runner 通过，但 commit 还没落到集成分支         |
| `done`          | 回执在集成分支上仍然当前                        |
| `needs-recheck` | 有回执，但 check / invalidates / 分支状态已变化 |

`verified` 是 squash-only 的必然产物：回执命名分支 commit，合并后那个 commit 不存在于
集成分支，所以「验过但没落地」必须是一个可停留的状态。

## 6. 依赖

- `depends_on` 是就绪门禁，不是调度器；表达「能不能开始」。
- 依赖必须存在、不能自依赖、不能成环。
- accepted 只能依赖 accepted。
- cycle 里的条目，其依赖必须也在 cycle 里或已经 `done`。
- `blocked` 的条目不可 claim；card 返回 `blockedBy`。

## 7. 提交与验收

`submit` 是唯一能进入验收的动作。以下全部成立才转交 runner，否则当场拒绝：

1. 提交者持有该条目的有效 claim；
2. 至少一个 checkpoint；
3. 工作树干净（`writes` 范围内没有 staged / unstaged / untracked 改动）；
4. `claim.base..HEAD` 的改动都在 `writes` 内（`writes` 非空且策略为 enforced 时）；
5. 没有超出 `review_files` / `review_lines`（策略为 enforced 时）；
6. 条目有 `check`。

runner 在**独立的 detached worktree** 上对交付 commit 执行 check，不继承提交者的工作区、
环境之外的状态或索引。结果写入回执：

- 通过 → `verified`；当 commit 成为集成分支的祖先且 invalidates 未变，转 `done`。
- 失败 → `rejected`，附 `exitCode`、输出摘要与 `attempt`；条目回到可再提交的状态。

`demo` 类 check 不进 runner：owner 在 `submit` 时提供已存在的 `artifact`，回执
`via = "owner"`，等价于人工签收。

## 8. 权限与写入

| 动作                                          | 谁                     | 理由                       |
| --------------------------------------------- | ---------------------- | -------------------------- |
| `decide`（accept/defer/drop）                 | 仅 owner               | 范围是负责人的判断         |
| 新增条目                                      | agent（只能 proposed） | 发现缺口要落账，但不能承诺 |
| `claim` / `checkpoint` / `submit` / `release` | 已认证 agent           | 执行与证据                 |
| 回执                                          | runner / owner         | 独立执行路径               |
| `override`（超预算放行）                      | 仅 owner               | 例外必须显式               |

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

| 方法              | 请求                                       | 返回                                               |
| ----------------- | ------------------------------------------ | -------------------------------------------------- |
| `work/state`      | `{ projectId }`                            | `{ cycle, items, summary, claims, … }`             |
| `work/inbox`      | `{ projectId }`                            | `{ decide, blocking, active, done, later, stale }` |
| `work/card`       | `{ projectId, itemId }`                    | `{ id, exit, check, phase, blockedBy, … }`         |
| `work/claim`      | `{ projectId, itemId, sessionId }`         | claim                                              |
| `work/release`    | `{ projectId, itemId, reason? }`           | `{}`                                               |
| `work/checkpoint` | `{ projectId, itemId, demo?, note? }`      | `{ checkpoint, over, reason }`                     |
| `work/submit`     | `{ projectId, itemId, artifact? }`         | `{ phase, attempt, detail }`                       |
| `work/decide`     | `{ projectId, itemId, decision, reason? }` | `{ itemId, decision }`（仅 owner）                 |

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
- 账本要求项目是 git 仓库：`projectKey`、集成分支、写集与失效判定都依赖 git。
  非 git 目录只能跑「无回执」的退化模式。
- 没有事实层：账本不知道代码里有哪些 `todo!()`，也不做引用扫描。`work_propose`
  由 agent 或 UI 显式触发。
- `invalidates` 是路径级失效；重命名或跨目录移动可能漏判，重要条目请写细。
- `evidence` 只是提示，路径漂移不会被自动发现；proposed 超过 30 天未分诊会进 `stale`。
- 首次启用时账本为空，旧仓库不会自动获得 backlog。
