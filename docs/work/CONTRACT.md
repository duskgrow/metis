# Work 服务契约

本文档定义 Metis Work 系统的模块分层、存储结构、领域规则、异步验证、权限边界、Host RPC、DeepSeek Harness（dsh）插件集成以及错误码。

账本数据位于宿主侧 `<METIS_HOME>/work/`，项目目录对其零感知。架构决策依据见 [ADR 0024](../decisions/0024-redesign-work-ledger.md)。

## 1. 模块分层与边界

| 模块 / 路径                                  | 职责                                                                                                  | 边界约束                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `packages/metis-host/src/work-core/`         | 领域模型、`WorkEngine`、`WorkStore` / `SearchProvider` / `ArtifactStore`、SQLite WAL/FTS5、异步验证   | 零 dsh 依赖，纯 TypeScript 核心；时间与 IO 均通过接口注入 |
| `packages/metis-host/src/work.ts`            | `WorkService`：暴露 `work/*` Typert RPC 与 `work/follow` 事件流，并在 `ctx.metisWork` 共享实时引擎    | 强制校验 Owner 权限、租约归属与产物文件路径收敛           |
| `packages/metis-host/src/work-plugin.ts`     | `WorkPlugin`：注册 9 个 dsh Agent 工具、注入契约与活跃上下文、在 `turn/end` 记录零 Token `turn_trace` | 不暴露任何 Owner 专属写操作                               |
| `packages/metis-host/src/work-cli-bridge.ts` | 单次 stdin/stdout JSON 离线桥接（打包产物 `work-cli-bridge.js`），与 `WorkService` 共享 wire schema   | 零 dsh 依赖，仅在本地无运行中 Host 时由 CLI 调用          |
| `crates/metis/src/work_cli.rs`               | `metis work` Rust CLI（`clap` 子命令与双模路由）                                                      | 优先探测运行中 Host 走 `DshClient` RPC，离线回落到桥接    |

## 2. 宿主侧存储布局与并发模型

宿主根为 `METIS_HOME`（默认 `~/.metis`），Work 系统占用其下的 `work/` 子树：

```
<METIS_HOME>/work/
  ledger.db              SQLite 数据库（node:sqlite）
  artifacts/<xx>/<sha>   内容寻址托管产物（按 sha256 前两位分片，原子写入）
```

- **并发控制**：`SqliteWorkStore` 启用 `WAL` 模式、默认 `busy_timeout = 5000ms` 以及 `BEGIN IMMEDIATE` 写事务，确保运行中 Host、离线 CLI 桥接与并发查询之间读写一致。
- **只进不退 Schema 迁移**：数据库通过 `schema_migrations` 记录版本并与 `SCHEMA_VERSION` 校验；打开旧库时在事务内顺序升级，遇到高于当前构建 `SCHEMA_VERSION` 的数据库直接返回 `work/storage-error` 拒绝打开，防止降级破坏数据。
- **全文检索**：数据库维护内置 SQLite FTS5（`trigram` 分词）索引，支持中英文子串、标签、状态、空间与时间范围联合过滤。核心层通过 `SearchProvider` 接口解耦检索实现，便于后续替换为语义或向量检索。
- **空间标识（`Space`）**：
  - `git`：按规范化后的 `gitCommonDir` 生成稳定空间 ID（同一仓库所有 worktree 共享同一空间），并记录 `integrationBranch`。
  - `directory`：按规范化 `rootPath` 生成空间 ID。
  - `global`：固定全局空间 `global`（`rootPath = null`）。

## 3. 领域模型与状态机

### 层级与归批

- **两级封顶**：`kind` 仅允许 `goal` 或 `task`。`goal` 始终为顶层卡片；`task` 可为独立顶层卡片，或通过 `parentId` 挂在 `goal` 之下。禁止在 `task` 下继续挂载子项，越界写入返回 `work/hierarchy-violation`。
- **横向归批（`WorkBatch`）**：状态为 `suggested` / `active` / `completed` / `dismissed`。归批保存 `title`、`rationale`、`sharedApproach` 与可选 `suggestedItemIds`；成员通过卡片的 `batchId` 关联，保留原卡片的父子归属与交付记录。

### 四段式卡片数据

每张 `WorkItem` 包含：

- **`intent`**：`title`、`why`、`goal`、`reviewPolicy`（`auto` | `human`）、`refs`（`file` | `doc` | `url` | `item` | `commit`）、`tags`、`priority`（`p0` | `p1` | `p2` | `p3`）。
- **`plan`**（可选，执行期写入）：`summary`、`steps`（`{ text, done }`）、`expectedScope`、`estimatedSize`（`small` | `medium` | `large`）、`verification`、`updatedAt`、`updatedBy`。
- **`HandoffEntry`**：按时间追加，`kind` 区分程序自动留痕 `turn_trace` 与模型主动写入的结构化 `handoff`（含 `summary`、`decisions`、`pitfalls`、`nextStep`、`changedPaths`）。
- **`DeliveryRecord`**：每次交付递增 `attempt`，记录 `summary`、`howToExperience`、`artifactIds`、`verification`（`VerificationResult`）、`status`（`verifying` | `needs_review` | `accepted` | `rejected` | `verification_failed`）及审阅备注。关联的 `ArtifactRecord` 记录 `id`、`name`、`mimeType`、`sizeBytes`、`sha256` 与 `sourcePath`。

### 状态流转与依赖

卡片状态集合为 `inbox` / `todo` / `in_progress` / `review` / `done` / `deferred` / `dropped`：

- **提案与批准**：顶层提案进入 `inbox`；Owner 可执行 `approve`（进入 `todo`）、`defer` 或 `drop`（均支持记录 `stateReason`）。在已批准（`todo` / `in_progress`）的 `goal` 下拆分子 `task` 时，范围内子任务自动继承 `todo`；标明 `outOfScope` 的子任务进入 `inbox`。
- **依赖与目标门禁**：`dependsOn` 拒绝自依赖与环路（`work/dependency-cycle`）。对 `todo` 卡片，若存在任意未达 `done` 的上游依赖，查询视图派生 `blocked = true` 与 `blockedBy` 列表，且 `start` 返回 `work/blocked`。对 `goal` 卡片，若仍存在状态非 `done` 且非 `dropped` 的未完成子 `task`，`deliver` 及审阅 `approve` 均返回 `work/blocked`。
- **认领与租约**：`start` 将就绪的 `todo` 卡片推进到 `in_progress` 并写入 `WorkLease`（含 `actor`、`sessionId`、`expiresAt`）；活动租约期间其他执行者尝试认领返回 `work/leased`（Owner 传 `force: true` 可抢占）。`heartbeat` 续期，`release` 释放租约并退回 `todo`。
- **交付与自动结单**：`deliver` 将交付产物收入 `FsArtifactStore` 并异步执行验证器：
  - 验证通过且 `reviewPolicy = auto` → 交付记为 `accepted`，卡片自动推进到 `done` 并释放租约；
  - 验证通过且 `reviewPolicy = human` → 交付记为 `needs_review`，卡片停留在 `review` 等待 Owner 审阅；
  - 验证失败或执行异常 → 交付记为 `verification_failed`，卡片进入 `review` 供检查或打回。
- **审阅与重开**：Owner 对 `review` 卡片调用 `review`：`approve` 推进到 `done`，`reject` 退回 `todo`。Owner 可对 `done` / `deferred` / `dropped` 卡片调用 `reopen`（必须提供 `reason`），保留全部历史交接与交付记录并回到 `todo`。

## 4. 异步验证层

验证器在 Host 侧异步执行，不阻塞主事件循环；验证规格可在立项时声明、在 `plan.verification` 中细化，或在 `deliver` 时通过 `verificationOverride` 覆盖：

| 类型       | 关键参数                                              | 行为                                                                                |
| ---------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `none`     | 无                                                    | 不运行外部检查，直接通过                                                            |
| `artifact` | `requiredNames?`, `minCount?`                         | 校验本次交付托管产物的数量与必需文件名                                              |
| `command`  | `run`, `cwd?`, `timeoutSec?`                          | 异步子进程执行一次性客观验收命令，采集退出码、耗时、输出摘要与输出 SHA-256          |
| `git`      | `command?`, `timeoutSec?`, `isolated?`, `allowDirty?` | 代码空间插件：基于 `merge-base` 生成 `GitDiffSummary`，按需在隔离视图中运行验收命令 |

`command` 与 `git` 验证仅作为交付时刻的一次性客观证明；长期防回归由目标项目自身的测试与 CI 负责。

## 5. 权限与安全边界

Host 通过 `WorkService` 的调用方主体（`principal.kind`）强制执行三类边界：

1. **Owner 专属边界（`requireOwner`）**：以下操作要求主体为 `owner`，否则返回 `work/owner-required`：
   - `work/add`（仅当 `approve: true`）、`work/edit`、`work/approve`、`work/defer`、`work/drop`、`work/decide`、`work/delete`、`work/reopen`、`work/review`；
   - `work/start`（仅当 `force: true`）、`work/release`（仅当 `force: true`）；
   - `work/batch` 的 `create` / `decide` / `assign`；
   - `work/artifact` 的 `put`。
2. **租约边界**：`heartbeat`、`release`（非 `force`）、`handoff`、`plan` 与 `deliver` 在卡片处于 `in_progress` 时校验调用方持有有效租约（否则返回 `work/not-leased` 或 `work/leased`）。
3. **产物路径收敛（`resolveContainedArtifactFilePath`）**：当 `work/deliver` 或 `work/artifact:put` 通过 `filePath` 收存文件时，Host 解析真实路径并强制限制在对应 `Space` 的 `rootPath` 内，拒绝路径穿越与越界符号链接；`global` 空间禁止传本地文件路径，只能使用内联文本或 Base64 内容。

## 6. Host `work/*` RPC 与实时事件流

`WorkService` 在 Typert 命名空间 `work` 下暴露以下方法：

| 方法                                         | 角色 / 权限                                                      | 作用                                                                                       |
| -------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `work/space`                                 | 通用                                                             | `action`: `resolve`（默认）/ `list` / `get`                                                |
| `work/status`                                | 通用                                                             | 返回空间计数、`nextActions`、`suggestedBatches` 与可选 `recentDone`                        |
| `work/list`                                  | 通用                                                             | 按空间、状态、父卡、批次、类型过滤并返回 `ItemView[]`                                      |
| `work/show`                                  | 通用                                                             | 返回单卡完整 `ItemDetail`（含 `handoffs`、`deliveries`、`artifacts`、`children`、`batch`） |
| `work/add`                                   | 通用（`approve` 仅 Owner）                                       | 创建 `goal` 或 `task`                                                                      |
| `work/edit`                                  | 仅 Owner                                                         | 修改意图字段、依赖、关联卡与批次归属                                                       |
| `work/approve` / `defer` / `drop` / `decide` | 仅 Owner                                                         | 分诊与状态决策                                                                             |
| `work/delete`                                | 仅 Owner                                                         | 删除卡片                                                                                   |
| `work/reopen`                                | 仅 Owner                                                         | 带 `reason` 将 `done` / `deferred` / `dropped` 卡片重新打开为 `todo`                       |
| `work/review`                                | 仅 Owner                                                         | 审批或打回 `review` 中的最新交付                                                           |
| `work/start`                                 | 执行者（`force` 仅 Owner）                                       | 认领就绪 `todo` 卡片并获取租约                                                             |
| `work/heartbeat`                             | 租约持有者                                                       | 续期活动租约                                                                               |
| `work/release`                               | 租约持有者（`force` 仅 Owner）                                   | 释放租约并退回 `todo`                                                                      |
| `work/handoff`                               | 执行者                                                           | 写入结构化交接笔记（`handoff`）或轨迹记录（`turn_trace`）                                  |
| `work/plan`                                  | 执行者                                                           | 创建或更新卡片执行期 `WorkPlan`                                                            |
| `work/deliver`                               | 租约持有者                                                       | 收存托管产物、执行异步验证并推进状态                                                       |
| `work/split`                                 | 执行者                                                           | 将 `Goal` 拆分为一组子 `Task`（支持批内 `dependsOnIndexes`）                               |
| `work/batch`                                 | `list`/`get`/`suggest` 通用；`create`/`decide`/`assign` 仅 Owner | 横向归批全生命周期管理                                                                     |
| `work/search`                                | 通用                                                             | FTS5 检索并按空间、状态、标签与时间过滤                                                    |
| `work/export`                                | 通用                                                             | 将指定空间导出为 `json` 或 `markdown`                                                      |
| `work/artifact`                              | `list`/`read` 通用；`put` 仅 Owner                               | 收存、列出或读取托管产物                                                                   |
| `work/follow`                                | 通用（流式 RPC）                                                 | 支持按 `afterSeq` 补发持久化 `WorkChangeEvent` 并无缝衔接实时变更流（按 `seq` 去重）       |

## 7. dsh `WorkPlugin` 与 CLI 双模路由

### dsh `WorkPlugin`

`WorkPlugin` 在 dsh 会话中挂接四项能力：

1. **9 个 Agent 工具**：`work_list`、`work_get`、`work_search`、`work_propose`、`work_start`、`work_handoff`、`work_deliver`、`work_split`、`work_batch_suggest`。所有 Owner 专属操作均不注册为工具。
2. **静态契约注入**：通过 `systemPrompt` 注册 `metis-work-contract` 段落（文案正本与 [agent-contract.md](agent-contract.md) 保持一致）。
3. **动态上下文注入**：在 `agent/pre-step` 阶段解析当前会话对应空间与该会话持有的 `in_progress` 卡片，按内容指纹去重后以精简快照注入模型上下文。
4. **零 Token 自动留痕**：监听会话事件缓冲本轮工具调用与路径线索，在 `turn/end` 且未显式调用 `work_handoff` / `work_deliver` 时，自动为该会话持有的卡片写入一条 `turn_trace` 交接并续期租约。

### `metis work` CLI 双模路由

`crates/metis/src/work_cli.rs` 对每次调用按以下顺序路由：

1. 检查 `<METIS_HOME>/host.lock` 与 `<METIS_HOME>/host/connection.json`：若本地已有运行中 Host 且协议兼容，通过 `DshClient::connect_rpc_only` 发起已认证的一元 `work/*` RPC。
2. **故障封闭（Fail-Closed）**：若运行中 Host 持有 `host.lock`，但 `connection.json` 缺少或声明了不兼容的协议版本、元数据损坏/不可读，或在重试窗口内持续变化未能稳定，CLI 直接返回运行时错误，拒绝回落到离线桥接。
3. 若无运行中 Host（锁空闲、`connection.json` 缺失或连接不可达），不拉起私有 Host，直接启动单次 `node work-cli-bridge.js`，通过 stdin/stdout JSON 以同一 wire schema 读写 `<METIS_HOME>/work/ledger.db` 与 `artifacts/`。

## 8. 错误码

错误码统一定义于 `packages/metis-host/src/work-core/errors.ts`，并在 Host RPC 与 CLI 桥接间原样透传：

- `work/not-found`：目标卡片或交付记录不存在
- `work/space-not-found`：目标空间不存在
- `work/invalid-input`：参数缺失、类型非法或产物路径越界
- `work/invalid-transition`：当前状态不允许该状态转移
- `work/hierarchy-violation`：违反两级 `Goal → Task` 层级约束
- `work/dependency-cycle`：`dependsOn` 存在自依赖或环路
- `work/blocked`：存在未完成的上游依赖，或对仍含未完成子 `task`（状态非 `done` 且非 `dropped`）的 `goal` 执行 `deliver` / 审阅 `approve`
- `work/leased`：卡片已被其他执行者持有有效租约
- `work/not-leased`：卡片未持有有效租约或调用方非租约持有者
- `work/owner-required`：操作要求 Owner 权限
- `work/verification-failed`：验证未通过
- `work/artifact-not-found`：目标托管产物不存在
- `work/git-failed`：Git 探测或隔离验证执行失败
- `work/storage-error`：SQLite 或产物文件系统读写错误
