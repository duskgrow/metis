# 工作账本（Work Ledger）

本目录回答一个问题：**现在到底有哪些事要做，做到什么程度，凭什么说做完了？**

Metis 的需求散落在 ADR 的「下一步」、`product-scope.md` 的勾选、组件契约里的「待接入」、
代码里的 `todo!()`、失败的 CI，以及对话里。直接问 agent「接下来做什么」，得到的是从上下文
推断出来的合理答案，不是事实。这套账本把判断、证据和运行态分开，让三者都能被查、被质疑。

账本**不在被管理的项目仓库里**。项目对它零感知：没有账本目录、没有标记、没有 CI 门禁；
本目录只是能力自己的文档。用别的 agent 的人看不到它。理由见
[ADR 0019](../decisions/0019-work-ledger-as-dsh-capability.md)，接口与 schema 见
[CONTRACT](CONTRACT.md)。

## 三层

| 层     | 存什么                                                       | 位置                          | 谁写                          |
| ------ | ------------------------------------------------------------ | ----------------------------- | ----------------------------- |
| 判断   | `decision`、`exit`、`check`、`writes`、`depends_on`、`owner` | `items/<id>.toml`             | 负责人；agent 只能提 proposed |
| 证据   | 回执：commit、check 摘要、退出码、`via`、attempt             | `receipts/<id>.json`          | runner / owner                |
| 运行态 | claim、heartbeat、checkpoint、submit、close                  | `events.jsonl`（append-only） | 宿主                          |

三条铁律：

1. **只有 `accepted` 进入计划。** `proposed` 是待分诊，`deferred`/`dropped` 明确不排期。
2. **agent 不得修改 `decision`，也不得结单或删除条目。** 它可以新增 proposed、补证据、改判据；「做不做」和「结单」由负责人决定。
3. **完成必须先验收再结单。** 代码写完、路径存在、自测通过，都不等于 done；runner 通过进入
   `verified`，合入后由负责人 `close` 才成为永久 `done`。任务是一次性的，结单后永不回退，
   可随时删除；长期防回归由仓库里的测试与 CI 承担。

## store 在哪

```
~/.metis/work/<projectKey>/
```

Metis 在宿主上只有一个根 `~/.metis`：账本在 `work/<projectKey>/`，workbench 会话在
`runs/`，用户级配置是 `config.toml`。`METIS_HOME` 可以整体改根。

`projectKey` 来自 git common directory 的真实路径，所以主 worktree 和所有 linked
worktree 共用同一份判断与租约。仓库移动会换 key，可由 remote 重新关联。

## 阶段

全部派生，不写回条目文件：`proposed` / `deferred` / `dropped` / `ready` / `blocked` /
`claimed` / `checkpointed` / `submitted` / `rejected` / `verified` / `done`。定义见
[CONTRACT §5](CONTRACT.md#5-阶段)。

其中 `verified` 是「runner 已通过、等待合入并结单」，`done` 是「负责人已 `close` 结单」
的永久终态。这样既兼容 squash-only 合并，也不会因后续正常开发重新打开历史任务；历史
`done` / `dropped` 条目可直接 `delete` 清理。设计依据见
[ADR 0022](../decisions/0022-one-shot-work-items.md)。

## 交付

`submit` 是唯一能进入验收的动作。它要求：持有 claim、至少一个 checkpoint、工作树干净、
改动都在 `writes` 内、没有超预算。满足才交给 runner；runner 在独立的 detached worktree
上执行 `check`，通过为 `verified`，失败为 `rejected` 并附输出。合入后由负责人执行
`close` 记为 `done`。

agent 没有 `verify`、`close` 或 `delete`：它能看到 check 的结果，但不能产生证明或自行结单。

## 日常

- **每天 5 分钟**：看 inbox，只处理「需要你决策」「阻塞」「进行中」，下一步永远只有一件。
- **每周 30 分钟**：对 proposed 做三选一（accept / defer / drop）。超过 30 天未分诊会进 `stale`。
- **每周期 60 分钟**：在 `cycle.toml` 里选 1–5 个 accepted 结果，写演示脚本。

## agent 契约

完整文案是 [agent-contract.md](agent-contract.md)：由能力在会话开始时注入，不随项目
分发，也不允许有第二份副本。要点：

- 只能引用 `accepted` 条目作为「要做的工作」；`proposed` 只能作为建议提出并要求人确认。
- 不读全量账本，只拿一张自包含 card：目标、exit、check、写集、预算、依赖、phase。
- 一次只做一个 checkpoint；做完 `submit`，交 packet，然后 `release`。
- 发现新缺口：`work_propose` 一条 proposed，不新增第二份清单。
- 被 `blocked` 的卡不要开始；先解决依赖。
- 不知道就说不知道，不得从对话上下文推断一个新的工作项。

## 信任模型

当前是单机单用户：OS 用户就是 owner。`owner` 字段和 Host 的 `principal` 是 UX 保护，
不是安全边界——本地进程本来就能改 store。claim 解决重复劳动，不是恶意 agent。
等多用户或远程出现时，再引入 actor 身份和签名事件。

## 已知限制

不跨机器；不做代码扫描、锚点或引用；`evidence` 只是提示；`verified` 到 `done` 需要
负责人（或合并钩子）显式 `close`。完整列表见 [CONTRACT §11](CONTRACT.md#11-已知限制)。
