# 0019. 工作账本：宿主侧的能力，项目零感知

- 状态：部分被取代（旧账本模型、流程与存储已由 [ADR 0024](0024-redesign-work-ledger.md) 取代；「宿主侧存储、项目零感知」基石继续保留；此前回执失效与 `done` 派生规则曾由 [ADR 0022](0022-one-shot-work-items.md) 修订）
- 日期：2026-12-01

## 背景

Metis 的需求散落在 ADR 的「下一步」、`product-scope.md` 的勾选、组件契约里的「待接入」、
代码里的 `todo!()`、失败的 CI 和对话里。直接问 agent「接下来做什么」，得到的是从上下文
推断出来的合理答案，不是事实。账本把事实、判断和证据分开，让三者都能被查、被质疑。

第一版把账本做成了仓库里的文件：`docs/work/items/<id>.toml`，代码里写 `work:<id>`，
CI 里跑 `work check`。想换来三件事——判断可评审、引用可解析、能力可迁移；实际得到的是
三个新问题：

1. **判断被迫走代码 PR。** 一个 `proposed` 条目落地，等于往仓库里塞一份审计快照；
   分诊的节奏被代码评审的节奏绑定。
2. **每个 worktree 一份副本。** 判断在多分支下分歧；回执的「当前」按 HEAD 判定，
   A 分支完成的工作在 B 分支立刻过期。
3. **squash-only 让回执结构性失效。** 回执命名的是分支 commit；squash 之后它在集成分支
   上根本不存在，祖先判定必然失败——`done` 一到手就过期。

能力也被绑死在一个项目上：别的项目要用，就得往它的仓库里塞一套目录和 CI 门禁；用别的
agent 的人还会看到满地的 `work:<id>` 标记。

## 决策

账本是宿主侧的能力，不是项目里的文件。项目对它零感知。

1. **数据出库。** 条目、回执、cycle、claim、checkpoint 全部在 state root，按项目定位。
   仓库里没有任何账本文件，包括配置文件。
2. **放弃事实层。** 没有 `work:<id>` 引用，没有 marker 门禁，没有锚点，不扫代码。
   账本只声称「我在做什么、做到什么程度」，不声称「代码里有什么」。缺口位置只作为
   `evidence` 提示，不参与任何判定。
3. **验收自动化。** `submit` 是一次状态转移：干净树、写集内、预算内才进 runner；
   runner 在独立的 detached worktree 上执行 `check`；通过为 `verified`，落到集成分支
   才算 `done`，失败即 `rejected` 并附输出。agent 侧没有 `verify`。
4. **观察而非介入。** 回执失效、写集越界、预算都从 git 的 diff 计算。任何 agent
   （包括不是 Metis 的）改动代码都会让回执失效，但不需要它知道账本存在。
5. **分层不变。** core 是 store 代数（无 dsh、无语言、无项目路径）；dsh 适配层提供
   tools 与 Session 生命周期；Host 提供项目解析、owner 决策和 UI RPC；Workbench 从
   条目直接开 session。

### 写入

- 唯一写者是宿主进程。写入先校验（依赖存在、无环、`accepted` 有 exit/check、词汇合法），
  再以 tmp + rename 原子替换。非法状态存不进去。
- 「模型不能直接改」是设计规则，不是权限问题：agent 面只有 tools，tools 只产出
  `proposed`；`decide` 和 runner 结果都不经由 tool。store 不在工作区内是这条规则的
  前提，但边界由宿主负责，不由账本自证。
- 单写者让文件锁与事务都不必要：没有跨对象事务，一条目一文件，原子替换足够。

### 映射

| 账本概念   | 原语                                                             |
| ---------- | ---------------------------------------------------------------- |
| brief/card | tool 结果 + `agent/pre-step` 注入；compaction 后重新 `work_card` |
| claim      | actor 是 `sessionId`；子代理记录父 session                       |
| checkpoint | `turn/end` + `git diff` 实测                                     |
| submit     | 显式 tool；Host 转交 runner                                      |
| verify     | runner；**不是 tool**                                            |
| decide     | Host RPC 的 owner 判断；**不是 tool**                            |
| live state | 派生；store 是唯一存储                                           |

## 信任边界

- **`decide` 不是 tool。** 模型不能接受自己的工作。
- **`verify` 不是 tool，也不是 CLI 的日常动作。** 回执只由 runner 写。agent 的终端
  即使能跑 check 看结果，也不能产生证明。
- **条目与回执不进 Session 持久化。** 它们要跨 harness 重启、跨会话存活；Session 日志
  只记录谁在什么时候做了什么。
- **不自动 claim 每个会话。** 聊天不是工作；claim 来自「从条目开 session」或显式
  `work_claim`。
- **单机单用户。** OS 用户就是 owner；`principal` 是 UX 保护，不是安全边界。

## 后果

正向：

- 项目干净：没有标记、没有配置文件、没有 CI 门禁，别的 agent 完全无感。
- 判断的改版不需要 PR；分诊和代码评审解耦。
- 多 worktree 共享同一份判断与租约，`done` 不再随分支抖动。
- 验收是机械事实：runner 证明「实现是对的」，集成分支证明「它落地了」。
- 能力可以装到任何 git 项目上，只需要项目标识和一条集成分支。

代价：

- **不跨机器。** 条目是本机的；共享靠 `work export` 到私有远端，不在本轮。
- **无事实层，条目会漂移。** 抗漂移靠改动成本接近于零（不在仓库里，删改不产生 diff），
  而不是靠机械校验；机器信号只有 `evidence` 路径缺失和 proposed 过期未分诊。
- **不可 diff 评审。** 决策历史改由 UI 与事件日志承担。
- **旧仓库不会自动获得 backlog。** 第一次启用时账本是空的。

## 备选方案

- **全部入库**：判断可评审，但 PR 被审计快照污染，worktree 分歧与 squash 回执问题无解。
  否决。
- **部分入库**（被引用的入库、其余本机）：同一类数据两种存法、两条读路径、两种失效规则，
  而且条目的身份取决于代码里有没有写 id。否决。
- **SQLite**：没有跨对象事务可用，文件形态已能保证写入原子；代价是失去 grep 与 diff。
  否决。
- **锚点**（条目指回代码的可校验指针）：把一条判断变成一条要维护的指针；`contains`
  太泛会误报、太细会因重构失效，维护成本高于它揭示的信息。否决。
- **把条目存进 Session 数据库**：不可导出、跨 harness 重启语义不清、owner 无法在 UI
  之外审阅。否决。

## 不做

- 不做 `work_decide` / `work_verify` tool。
- 不在项目里留任何账本文件，包括配置文件。
- 不做代码扫描、锚点、`work:<id>` 引用、prose 候选。
- 不做跨机器 claim 共享、自动合并、自动关单。
- 不引入动态插件市场；provider 编译期注册、配置选择。

## 接手

顺序是 store 落地（单写入口、写前校验、writes/invalidates）→ submit 与 runner →
D-5（dsh tools 与 session 生命周期）→ D-6（Workbench 从条目开 session）。

`work-status` 必须是 store 的读数；没有 accepted 条目就停下问 owner，不得从对话推断。
