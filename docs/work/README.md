# 工作账本（Work Ledger）

Metis 工作账本用于管理跨会话、长周期任务的规划、拆分、交接与交付确认，适用于代码开发、研究写作与个人事务等通用场景。

账本数据存放在宿主侧，**不在被管理的项目目录里写入任何账本文件、配置或代码标记**；项目仓库与其他工具对它保持零感知。设计背景与决策见 [ADR 0024](../decisions/0024-redesign-work-ledger.md)，架构与接口契约见 [CONTRACT.md](CONTRACT.md)。

## 空间（Space）与存储布局

任务按归属组织在三类 `Space` 中，不强绑定 Git 仓库：

- **Git 仓库空间（`git`）**：面向代码项目；同一仓库衍生的主 worktree 与所有 linked worktree 按 `git common dir` 归一化到同一个空间。
- **普通目录空间（`directory`）**：面向文档、研究笔记、教学资料等非 Git 目录，按规范化目录路径归属。
- **全局个人空间（`global`）**：不绑定文件系统目录，承载跨项目或个人事务。

所有数据统一存放在宿主状态根 `<METIS_HOME>/work/`（默认为 `~/.metis/work/`）下：

```
~/.metis/work/
  ledger.db        SQLite（WAL 模式 + FTS5 全文索引）
  artifacts/       按 SHA-256 分片存放的托管交付产物
```

## 任务结构与四段式卡片

任务层级采用**两级封顶 + 可选横向归批**：

- **两级树（`Goal → Task`）**：顶层 `Goal` 可拆分为一层子 `Task`（也支持独立顶层 `Task`）。在已批准的 `Goal` 下拆出的范围内子任务默认继承 `todo` 状态；识别出超出原 `Goal` 边界的新需求则进入 `inbox` 等待负责人分诊。
- **横向归批（`Batch`）**：可选分组机制，将来自不同目标、但共享解决方案或讨论语境的任务归为一批共同推进。`Batch` 记录共享背景与方案说明，不合并或销毁原卡片；Agent 可提出归批建议，由负责人决定接受或忽略。

每张卡片按任务生命周期组织为四段信息：

- **Intent（稳态意图）**：标题（`title`）、立项背景与权衡（`why`）、可观察目标（`goal`）、审阅策略（`review_policy`，默认为 `auto`，高风险或主观审美类任务可设为 `human`）、优先级（`p0`–`p3`）、参考线索（`refs`）与标签（`tags`）。
- **Plan（执行期动态计划）**：开工或交接时结合当下环境记录操作范围、执行步骤、规模预估与验证方式，按进展持续修订。
- **Handoff（跨会话交接）**：由两层组成——DeepSeek Harness（dsh）在每轮 `turn/end` 时以零额外 Token 成本自动记录 `turn_trace` 轨迹；模型在交棒、遇阻或接近上下文上限时通过工具写入结构化 `handoff` 笔记（进度摘要、关键决策、已踩的坑与下一步）。
- **Delivery（交付体验简报与托管产物）**：每次交付记录变更摘要、`howToExperience`（面向人的直接体验或验证路径）、异步客观验证结果，以及由宿主按内容寻址收存的托管产物（截图、报告、日志等）。

## 状态流转、自动结单与回溯调查

面向日常工作的核心状态为五态，辅以两个归档态：

| 状态          | 含义                                                                       |
| ------------- | -------------------------------------------------------------------------- |
| `inbox`       | 待负责人分诊的新提案或越界拆分项                                           |
| `todo`        | 已批准待执行；存在未完成的 `depends_on` 上游时自动标注为阻塞（`blocked`）  |
| `in_progress` | 已被认领执行中，持有活动租约（`lease`）                                    |
| `review`      | 交付完成，等待负责人审批（`review_policy = human` 或客观验证未通过时进入） |
| `done`        | 已完成；常规列表默认隐藏，可在 `status` 的「近期完成」中按交付简报抽检体验 |
| `deferred`    | 明确暂缓（可附原因）                                                       |
| `dropped`     | 明确放弃（可附原因）                                                       |

状态流转遵循两条关键规则：

1. **默认自动结单**：当卡片的 `review_policy = auto` 且挂载的验证器（`none` / `artifact` / `command` / `git`）全部通过时，交付后自动推进到 `done`，无需逐条手工结单；仅在 `review_policy = human` 或验证失败时停留在 `review` 等待负责人处理。
2. **先调查、再定性**：对 `done` 任务抽检或后续使用发现问题时，先使用 `search` / `show`（或 Agent 侧 `work_search` / `work_get`）检索历史 `why`、交接笔记与交付记录，再由负责人决定三类处置之一：原交付确有缺漏时执行 `reopen --reason` 保留全部历史重新打开；属于衍生新需求时创建关联原卡（`related_to`）的新卡片；属于当初有意权衡则保持不变。

## 三个平等入口

三个入口共享同一套 `work-core` 领域规则与宿主 SQLite 存储：

1. **`metis work` CLI**：内置于 `metis` 主二进制，采用双模路由——本地已有运行中的 Metis Host 时优先走已认证的 Host RPC（触发实时事件广播与异步验证）；本地无 Host 时直接通过轻量 Node 桥接读写同一份 SQLite WAL 数据库，不拉起私有的 dsh Host。
2. **dsh Agent 工具集**：由 Host 内的 `WorkPlugin` 挂载 9 个受限工具（`work_list`、`work_get`、`work_search`、`work_propose`、`work_start`、`work_handoff`、`work_deliver`、`work_split`、`work_batch_suggest`），在会话中注入精炼契约与活跃工作快照，并在 `turn/end` 自动留痕。Owner 专属决策动作从不暴露给 Agent；完整契约见 [agent-contract.md](agent-contract.md)。
3. **Workbench Work Rail**：桌面工作台界面将通过相同的 Host `work/*` RPC 与 `work/follow` 实时事件流接入，提供状态浏览、分诊与交付体验入口。

## `metis work` 常用命令

所有子命令均支持全局参数 `--home <PATH>`、`--space <ID>`、`--cwd <PATH>`、`--global` 与 `--json`（省略子命令时默认运行 `status`）：

```sh
# 查看当前空间总览、下一步建议与近期完成（--recent 0 隐藏近期完成）
metis work status
metis work status --recent 10

# 列出活跃任务、树形视图、按批次/状态过滤或包含已完成/归档项
metis work ls --tree
metis work ls --done
metis work ls --all --state review

# 查看单张卡片完整的 Intent / Plan / Handoff / Delivery / 子任务
metis work show T-1

# 新增目标或任务（--approve 直接进入 todo；--parent 指定父 Goal）
metis work add "梳理跨会话交接体验" --why "减少重启后的上下文丢失" --goal "完成验证" --approve
metis work add "补齐文档" --parent G-1 --review human --tag docs

# 编辑卡片元数据、依赖或所属批次
metis work edit T-1 --priority p1 --depends-on T-0 --batch B-1

# Owner 分诊、交付审阅与重新打开
metis work approve T-2
metis work defer T-3 --reason "等待上游接口稳定"
metis work drop T-4 --reason "已有替代方案"
metis work review T-1 --approve --note "界面体验符合预期"
metis work reopen T-1 --reason "发现边界输入未处理"

# 横向归批管理
metis work batch ls
metis work batch create "文档同步" --rationale "同批更新" --approach "按模块校对" --item T-1 --item T-2
metis work batch accept B-1
metis work batch complete B-1
metis work batch dismiss B-2
metis work batch assign B-1 T-5

# 全文检索、导出与空间查看
metis work search "交接" --done
metis work export --format markdown -o work-snapshot.md
metis work space ls
metis work space show
```
