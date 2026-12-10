# Work 任务能力设计（跨项目、跨会话）

本文档定义内建在 Metis 中的 **Work 任务能力**——它是 Metis 主机与各终端共享的系统级能力，而非一款独立产品。面向代码开发、科研调研、文档写作与个人长期事务，解决“多会话推进长周期工作时上下文断裂、反复提醒、交付难以回溯”的痛点。

> 边界区分：Work 是 Metis 为所有用户项目提供的**内置产品能力**（数据存放在宿主 `$METIS_HOME/work/`，对目标项目目录零侵入，就像会话历史与权限审批一样融入 Desktop / TUI / Mobile 与 CLI），而不是独立分发的应用，也不等同于 Metis 仓库自身的开发流程。

## 1. 与底层运行时现有能力的盘点与互补边界

底层 DeepSeek Harness（`0.2.2-rc.5`）已经内置若干任务与会话相关插件，设计 Work 能力时应**直接复用已有能力，只补齐真正缺失的跨会话空白**，避免重复造轮子：

| 已有底层能力 | 能力范围 | 与 Work 能力的关系 |
| --- | --- | --- |
| `dsh-tool-todo`（`todo_write`） | **单会话内**的轻量步骤清单 | 保留用于单次会话内的小步骤拆解；不替代跨会话持久任务 |
| `dsh-goal` / `dsh-goal-round-driver` | **单会话内**的多轮自动续跑目标驱动 | 保留作为“单个任务执行期”的自动推进引擎；不是跨会话任务库 |
| `dsh-agent-team` | 单个主从 **Subagent 树内**的临时任务 DAG | 保留用于单次复杂任务的并行子代理协同；随会话结束而停驻 |
| `dsh-schedule` | 宿主级定时触发与提醒（RFC 5545） | 保留用于周期提醒与定时触发；可作为未来 Work 的定时跟进触发器 |
| `dsh-session-query-sqlite` | 工作区内的历史会话全文检索 | 可在“先调查再定性”阶段配合检索历史对话，但缺少结构化意图与交付简报 |
| `dsh-workspace` | 宿主级工作区实体注册表 | 可作为代码空间（Git / 目录 Space）的直接标识来源 |

**明确结论**：底层运行时目前**没有**跨会话、跨项目、带立项动机（Why）、结构化交接（Handoff）、交付体验指南（How to try）与人机权限分离的持久化任务能力。因此：

- **先用起来**：单会话内步骤和长任务续跑直接用底层既有的 `todo_write`、`goal` 和 `schedule`，不急于在 M2/M3 早期就重造复杂系统；
- **内置 Work 能力时**，聚焦它独有的跨会话、跨端（Desktop / TUI / Mobile）持久价值，并做大幅精简。

## 2. 核心设计原则（批判性精简版）

1. **宿主侧零侵入存储**：数据统一落在 `$METIS_HOME/work/`（SQLite WAL + FTS5 + 托管产物目录），绝不在用户的代码仓库或文档目录写入任何配置文件、`work:<id>` 注释或任务数据库。
2. **解除对 Git 的硬绑定（`Space` 模型）**：任务归属到三类平等空间——**Git 仓库空间**（多 worktree 自动归一化）、**普通目录空间**（研究/写作目录）、**个人全局空间**（不绑目录的跨项目事务）。
3. **注意力杠杆（减少人的机械仪式）**：
   - 默认 `review_policy = auto`：客观验证通过即自动进入 `done`，不逼迫用户逐条手工点击关闭；仅高风险或主观审美类任务标为 `human` 停留在 `review`；
   - 交付必须给“**如何感受（How to try）**”：人只需要打开“近期完成”按简报抽检体验，而非翻日志猜改了什么；
   - 发现问题先查历史再定性：区分“原任务未完备（`reopen`）”、“衍生新需求（新建关联卡）”或“既定权衡（WAI）”。
4. **人机权限硬边界**：Agent 只能查询、提案、拆解、认领、交接与交付；**批准（approve）、推迟、放弃、删除、人工签收与重开仅属 Owner（人）**，绝不向模型暴露。

## 3. 数据模型与刻意砍掉的复杂度

### 保留的最小核心模型

- **两级封顶层级**：`Goal`（顶层目标）→ `Task`（可执行子任务）或独立 `Task`，禁止三层及以上嵌套。已批准 `Goal` 下拆出的子 `Task` 默认继承 `todo` 状态，避免重复审批仪式；越界新需求进入 `inbox`。
- **精简五态**：`inbox`（待人拍板）→ `todo`（已批准待办，自动标出 `depends_on` 阻塞）→ `in_progress`（执行中）→ `review`（仅 `human` 策略或验证失败时停留）→ `done`（默认隐藏在待办外，进“近期完成”抽检）；外加归档态 `deferred` / `dropped`。
- **四段式卡片结构**（不提前写死易漂移字段）：
  - `Intent`：稳态标题、立项背景（`why`）、自然语言目标（`goal`）、审阅策略（`auto` / `human`）；
  - `Plan`：开工时基于真实环境动态生成的执行计划；
  - `Handoff`：程序在 `turn/end` 零成本自动记录的轨迹 + 模型在交棒/遇阻时写入的决策与避坑笔记；
  - `Delivery`：变更摘要、`howToExperience` 体验步骤与可选托管产物。

### 刻意砍掉/延后的过度设计（反糟粕清单）

- **砍掉前期静态预算门禁**：不在立项阶段写死 `writes` 白名单或固定行数预算（代码演进后极易误杀或被绕过）。
- **延后 `Batch` 横向分组**：MVP 阶段不做复杂的 `Batch` 实体与 `work_batch_suggest` 审批流；先用简单的轻量 `tag` 满足临时归类，确认真实高频需求后再决定是否升级。
- **缩减 Agent 工具面**：首版收敛为 7 个核心工具（`work_list`、`work_get`、`work_search`、`work_propose`、`work_split`、`work_handoff`、`work_deliver`；认领可合并在 `work_handoff` 或独立 `work_start`），降低模型工具选择噪音。
- **直接内聚在 TypeScript 生态**：核心模块 `@metis/work-core` 使用 Node 24 内置 `node:sqlite`（零外部原生编译依赖），同时服务 `Metis Server` 插件、`Metis CLI/TUI` 与 `Metis Desktop/Mobile` 视图，不再维护跨语言桥接。

## 4. 分阶段接入路线

1. **阶段 0（当前）**：先直接复用底层运行时的 `todo_write`、`goal` 与 `schedule` 处理单会话与定时场景，把主精力放在 Metis 多端核心链路（Desktop 打磨、TUI、Mobile）。
2. **阶段 1（单机可用）**：新增 `packages/work-core`（Node 24 `node:sqlite` WAL + FTS5），接入 `@metis/agent-server`（插件工具 + `turn/end` 自动交接轨迹 + `agent/pre-step` 轻量快照）与 `metis work` CLI。
3. **阶段 2（多端同步视图）**：在 Metis Desktop、TUI 与 Mobile 接入统一的 Work 收件箱（Owner 快速审批 `inbox`、抽检 `done` 的体验简报、处理 `review` 升级项），通过 Metis Hub 聚合展示多台主机上的待办与交付。
