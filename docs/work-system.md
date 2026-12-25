# Metis Work OS（跨会话、跨项目、跨引擎工作操作系统）

**Metis Work OS** 是内建在 Metis 多主机套件（Desktop、TUI、Mobile、Server、Hub）中的旗舰级共享能力，统一承接软件工程（Code）、项目规划（Project）、人生管理（Life）与持续学习（Learning）四类长期工作推进。它并非独立分发的产品或外部二进制，而是通过唯一 CLI 入口 `metis work`、极轻本地 MCP 服务与 `/api/metis/work/*` 服务端接口无缝融入 Metis 全端体验。

相关核心架构决策详见 [ADR 0006（单一状态根）](./decisions/0006-single-state-root-metis-home.md)、[ADR 0008（多引擎 ACP 运行时）](./decisions/0008-multi-engine-acp-runtime.md)、[ADR 0011（统一宿主运行时契约）](./decisions/0011-unified-host-runtime-and-event-contract.md)、[ADR 0012（Metis Work OS 微内核架构）](./decisions/0012-metis-work-os-kernel.md)、[ADR 0013（三层角色编排）](./decisions/0013-three-tier-role-orchestration-and-incremental-overrides.md) 与 [ADR 0014（Metis 统一常驻中枢架构）](./decisions/0014-metis-unified-chief-architecture.md)。

---

## 1. 能力边界与单会话原语的互补关系

Metis 底层组合的 DeepSeek Harness 运行时与各外部智能体引擎已具备单会话内的执行原语。Metis Work OS 与这些原语严格正交互补，只承接**跨会话、跨项目、跨引擎的长期意图追踪、现实对账与人类注意力保护**：

| 原语层次 | 典型能力 | 职责边界 |
| --- | --- | --- |
| **单会话内步骤与续航** | `todo_write`、`dsh-goal`（`/goal`）、`dsh-agent-team`、`dsh-schedule` | 服务单次会话内的细粒度步骤拆解、单树子代理协同与周期提醒；随单次执行上下文演进 |
| **宿主会话与工作区基础** | `dsh-workspace`、统一会话历史与检索 | 管理目录注册、会话流与工作树 diff，作为 Work 延迟挂载与证据回查的基础设施 |
| **跨会话 Work OS（本文）** | **`Work`（`wrk_`）**、`Run`（`run_`）、`Artifact`（`art_`）、`Event`（`evt_`） | 持久化工作意图、跨项目依赖/冲突图谱、多引擎短窗接力、现实锚点保鲜、玻璃箱决策卡与人机权责边界 |

顶层持久本体统一命名为 **`Work`**（前缀 `wrk_`），彻底避开多引擎生态中 `task`（子代理委派 / 单会话 Todo / 团队 DAG）与 `goal`（单会话续航驱动）的命名碰撞。

---

## 2. 单一状态根与零依赖微内核分层

### 2.1 零侵入单一状态根

所有 Work OS 持久化状态严格收敛于 `$METIS_HOME/work/`（测试与开发支持参数注入独立状态根，遵守 [ADR 0006](./decisions/0006-single-state-root-metis-home.md)），绝不向用户的代码仓库或文档目录写入配置或隐藏文件：

```text
$METIS_HOME/work/
├── ledger.sqlite               # 单一薄真相账本（SQLite Schema v2，WAL + FTS5 trigram）
├── packs.json                  # 内置能力包安装状态（默认仅启用 code_workspace）
├── artifacts/<sha256[0..2]>/<sha256>  # 不可变内容寻址制品仓（CAS）
├── chief/                      # Metis 统一中枢的工作区中性全局根目录（0o700，零仓库污染）
└── scratch/                    # 零工作区（shaping / learning / life）执行隔离目录
```

- **写事务、Schema v2 与跨版本保护**：外层写操作采用 `BEGIN IMMEDIATE`，嵌套调用自动升级为 `SAVEPOINT`；打开既有数据库前先执行只读 `schema_migrations` 预检（`?immutable=1` + 必要时 WAL 感知检查），防止低版本进程误打开并破坏高版本 WAL。Schema v2 在既有账本表基础上新增 `chief_threads`、`chief_messages`（附 `chief_messages_fts`）、`chief_rollovers` 三张统一中枢表，并内置零损 v1→v2 迁移以保留既有协调器引用（详见 [ADR 0014](./decisions/0014-metis-unified-chief-architecture.md)）。
- **中英文全量召回**：全文检索对 `>= 3` 字符词元走 FTS5 `trigram` + BM25 排序，对 `< 3` 字符短词（例如中文二字词 `"学习"`、`"内存"`）自动回退参数化转义 `LIKE` 检索，避免 trigram 短词静默漏召。

### 2.2 `@metis/work-core` 零依赖隔离边界

微内核实现在 `packages/work-core`（`@metis/work-core`），运行依赖严格为空（仅依赖 `.node-version` 锁定的 Node.js 内置模块与 `node:sqlite`），禁止反向依赖 `@deepseek-ai/*`、`@agentclientprotocol/*` 或任何第三方库，也不声明独立 `bin` 字段；该隔离边界由 `pnpm run verify:contract` 中的 `scanWorkCoreIsolation()` 持续强制门禁（[ADR 0002](./decisions/0002-compose-upstream-runtime-without-forking.md)、[ADR 0012](./decisions/0012-metis-work-os-kernel.md)）。

---

## 3. 微内核四大核心机制

### 3.1 Ledger（单一薄真相账本）

- **4 个正交核心对象**：
  - `Work`（`wrk_`）：持久工作意图、验收准则（`acceptance`）、现实锚点（`anchors`）、活规范（`livingSpec`）、可选延迟挂载工作区（`workspaceMountId`）与扩展属性（`traits`）。
  - `Run`（`run_`）：易逝执行尝试（`execute` / `ask` / `audit` / `router` / `hygiene`），记录执行器标识、上下文水位与未读输入偏移。
  - `Artifact`（`art_`）：指向 CAS 不可变载荷的结构化制品（`diff` / `decision` / `lesson` / `spec` / `proof` / `digest` / `note`），自带 `l1Summary`、`l2Detail`、依赖锚点（`depAnchors`）与新鲜度（`fresh` / `stale` / `superseded`）。
  - `Event`（`evt_`）：数据库触发器硬保障只追加、不可改删的全局因果事件日志。
- **4 条骨干边 + 2 条弱溯源边**：`parent_of`、`blocks`（强防环 DAG）、`supersedes`、`contradicts`，以及弱关联边 `discovered_from`、`relates_to`。
- **一等节律字段 `cadence`**：`once`（一次性交付）、`recurring`（生活与运维周期稳态）、`decaying`（学习与知识保鲜 FSRS v4.5 遗忘曲线），四域业务属性全部放在 `traits` 与用户态 Lens 中，不污染内核表结构。
- **8 态状态机**：`shaping → ready → active / blocked → review → done / superseded / composted`。上游终结后自动解锁满足全部前置条件的下游 `blocked` 工作。

### 3.2 Router & Scheduler（确定性调度与全员短窗接力）

- **三级算力配比**：0-Token 确定性程序处理前沿打分、依赖解锁与护栏检查；廉价快模型执行入库分拣与路由批处理；强模型专注攻坚执行与只读审计。
- **全员状态重建短窗接力**：`router`、`worker`（`execute`）与只读 `qa`（`ask`）均不在长会话中无限压缩历史，而是在上下文触及低水位时落盘结构化产物与状态，开启全新空窗并由确定性编译器从 SQLite 拼装约 `2.8–4.0 KiB` 启动快照（含失败尝试、制品 L1 指针与按需召回指针）。
- **机械去权与隔离槽**：
  - `ask` / `audit` / `hygiene` 强制关闭工作区写权并从 MCP 工具面机械裁除 `work_mutate`；
  - 内置 `N+1` 并发槽位（保留独立人类优先槽），确保人类就地追问永不被后台任务饿死；
  - 线程订阅直通（`subscriptions`）、越界回流（`handback`）与事务型幂等 `Outbox` 保障消息零丢失。

### 3.3 Guards & Hygiene（图谱卫生与双环演化）

- **防无限拆分 4 硬限**：最大父子深度 `3`、单父节点活跃子节点扇出 `8`、单 `Run` 派生配额 `3`、全局就绪前沿上限 `12`，辅以「动作 ≠ Work」原子粒度门；人类显式 `override` 在同一写事务中记录审计与 `FrictionEvent`。
- **入库查重与矛盾漏斗**：新建 `Work` 先经 0-Token 跨项目 FTS5 Top-5 粗筛，再经可注入语义分类器给出三元裁决（`distinct` / `duplicate` / `contradicts`）。高置信重复自动合并为 `note` 制品；语义矛盾立即双边冻结为 `blocked`，写入 `contradicts` 边并推送 L3 冲突决策卡。
- **现实对账、堆肥与遗产继承**：
  - `reconcileAnchors` 定期校验文件哈希、文件存在性、关联 `Work`/`Artifact` 与外部锚点，将漂移条目与依赖制品传递标为 `stale`，或对已满足锚点自动标记 `auto_resolved`；
  - `TTL` 到期闲置条目自动进入 `composted` 并取消其活跃运行与订阅；
  - `supersede` / `compost` 后仍可通过 `extractHeritage` / `inheritHeritage` 跨项目继承技术栈无关的 `decision`、`spec`、`lesson` 制品，排除过时代码 diff。

### 3.4 Attention Firewall（节律防护与玻璃箱 L1/L2/L3 披露）

- **四级节律与审阅背压**：支持 `L0` 静默、`L1` 主动拉取、`L2` 定时 Digest、`L3` 限量安灯；当待人工审阅数量达到阈值（默认 `8`）时，审阅背压阀自动暂停上游 `execute` 派发，空闲算力转入只读审计或图谱保鲜。
- **玻璃箱三层渐进披露**：
  - **L1 速览**：徽标、标题、单行增量摘要、风险与可逆性、置信度与一键动作；
  - **L2 0ms 本地展开**：依据说明、被否决备选与权衡、语义变更块、验证回执与显缝盲区（`seamfulBlindspots`）；
  - **L3 原始真相穿透**：按需拉取有界 CAS 制品原文、不可变 `Event` 轨迹与工作区真实 Diff；
  - **防误触确认摩擦（`intentionalFriction`）**：高危不可逆决策以及 `compost`、`supersede`、`resolve_conflict` 等破坏性动作均由服务端强制校验显式确认（`frictionAck` / 完整检查清单），未确认直接返回 HTTP `400`（`INTENTIONAL_FRICTION_REQUIRED`）。

---

## 4. 三条极窄驱动口与 `1.61 KiB` 4 动词本地 MCP

微内核通过三条窄契约接口与宿主基础设施解耦：

1. **`ExecutorPort`（`start / deliver / stop`）**：在 `@metis/agent-server` 中由 `MetisHostExecutorDriver` 适配统一的 `MetisHostRuntime`，无差别驱动内置 DSH 与外部 ACP 引擎（[ADR 0008](./decisions/0008-multi-engine-acp-runtime.md)、[ADR 0011](./decisions/0011-unified-host-runtime-and-event-contract.md)）。
2. **`WorkspacePort`（延迟 `mount`：`acquire / snapshot / diff / publishReview / syncReview / apply / rollback`）**：创建 `Work` 时不绑定目录，执行前按需挂载。内核内置 `null`（零工作区）、`folder`（普通目录）与最小 `git`（只读元数据与 diff）驱动；服务端挂载入口复用内核路径边界校验，严格拒绝 `\0`、文件系统根目录 `/`、`$METIS_HOME` 与账本 `dataDir`（及其祖先/子目录）。
3. **`ChannelPort` + 可选 `MemoryPort`**：`ChannelPort` 对接多端卡片渲染与事件输入，内核内置零依赖 `WebhookChannelDriver`（强制 HTTPS / 可选环回白名单与 SSRF IPv4/IPv6 校验、有界紧凑 JSON 载荷、HMAC-SHA256 双向签名校验，支持 `quick_capture` / `approval_reply` / `thread_reply` 入站信号）；`MemoryPort` 默认由 `LedgerMemoryDriver` 直查账本 FTS5 与 1-hop 图邻域（按需过滤 `stale`/`superseded`）。

### 极轻 4 动词本地 stdio MCP

`@metis/work-core` 内置纯 Node.js stdio 本地 MCP 服务（宿主目录服务名 `metis-work`），仅暴露 4 个正交动词：

- `work_query`：读取单个工作、列表、就绪前沿、图谱、Digest、运行状态与订阅；
- `work_mutate`：创建/更新/状态流转、连边、取代、堆肥、继承、记录制品、挂载工作区与回流交接；
- `work_recall`：按需链式召回（记忆检索、制品 L1/L2/L3 分层读取、`Event` 与 `Run` 回查）；
- `work_signal`：记录人类动作、摩擦信号、安灯升级与遗忘曲线复习评分。

完整 4 动词 `{"tools":[...]}` schema 仅 **`1,644 B`（`1.61 KiB`）**，只读角色（`ask`/`qa`/`audit`）机械裁除 `work_mutate` 后仅 **`1,210 B`（`1.18 KiB`）**（单测硬锁 `<= 2.5 KiB`）。在宿主 `12 KiB`（`12,288 B`）跨引擎 MCP 总预算下，为用户的业务 MCP 服务保留超过 86% 的配额空间。

---

## 5. 服务端 HTTP 契约、统一 CLI 与 Desktop 统一协作界面

### 5.1 同构协议与精确路径 HTTP API

- **同构契约**：`@metis/protocol/work`（`packages/protocol/src/work.ts`）定义零 `node:*`、零 `@metis/work-core` 依赖的纯 TypeScript 契约，可直接被 Vite 浏览器端与 Node 服务端共享；`@metis/client-core` 导出 `createMetisWorkClient(transport)` 与统一中枢客户端 `chief-client.ts`，复用 `RuntimeJsonTransport`。
- **宿主服务与鉴权**：`@metis/agent-server` 中的 `MetisWorkService` 以**懒打开**模式接入宿主（首次收到 `/api/metis/work/*` 或 `/api/metis/chief/*` 请求时才打开 `$METIS_HOME/work/ledger.sqlite`，并在宿主退出时通过 `ctx.effect` 优雅停跑并关闭数据库）；全部 22 条 `METIS_WORK_ROUTES` 与 8 条 `METIS_CHIEF_ROUTES` 精确静态路由均走既有双注册通道并强制 `owner` 鉴权。

#### A. Work OS 账本路由（`METIS_WORK_ROUTES`，22 条）

| 方法与精确路径 | 职责 |
| --- | --- |
| `GET /api/metis/work/bridge` | 返回事项账本聚合快照：运行态统计、6 槽统一待处理交互（事项分歧/待确认 + 实时会话权限/提问/表单）、依赖事项簇、独立事项、对话关联映射、协调器兼容映射与已启用能力包 |
| `POST /api/metis/work/bind` | 绑定或解绑真实 Metis 对话与目标事项（零迁移复用 `subscriptions` 表，并自动同步 Prompt Stack Layer 3 `workContext`） |
| `GET / POST /api/metis/work/coordinator` | **兼容弃用**：保留给老版本客户端/脚本读取或更新历史协调器引用；新端统一迁移至 `/api/metis/chief/*`（[ADR 0014](./decisions/0014-metis-unified-chief-architecture.md)） |
| `GET / POST /api/metis/work/packs` | 查询或按需启停内置能力包（`code_workspace` / `spaced_review` / `recurring_habits`），原子落盘至 `$METIS_HOME/work/packs.json` |
| `GET /api/metis/work/digest` | 获取摘要、状态计数、审阅背压、就绪队列、冲突/待确认卡片、活跃 `Run` 与并发槽状态 |
| `GET /api/metis/work/items` | 按状态、项目、节律、Lens、陈旧标记或关键词筛选工作项，默认附带预编译决策卡 |
| `POST /api/metis/work/items` | 经真实入库查重与矛盾漏斗创建工作项（支持零工作区立项） |
| `GET /api/metis/work/item` | 按 `?id=wrk_...` 返回完整详情（含父子进度、边、产出文档、运行、事件、可复用经验预览与挂载信息） |
| `POST /api/metis/work/item/update` | 更新字段、活规范（支持 `lockSpec` 用户锁定保护，防止助手覆盖用户编辑）、关联空间、验收条件或状态变更（支持乐观锁 `expectedRevision`） |
| `POST /api/metis/work/action` | 执行一键决策与内核动作（`approve`/`redirect`/`defer`/`takeover`/`reopen`/`transition`/`supersede`/`compost`/`inherit`/`review_rating`/`resolve_conflict`/`add_artifact`），服务端强制高危操作清单确认校验 |
| `GET /api/metis/work/graph` | 返回跨项目节点、有向边、待开始队列与已转义无 HTML 标签的 Mermaid 图谱 |
| `POST /api/metis/work/edges` | 增删工作边（执行 DAG 环路检查与防拆分护栏） |
| `GET /api/metis/work/artifact` | 按 `?id=art_...&layer=l1\|l2\|l3` 分层读取文档元数据及有界原文 |
| `GET /api/metis/work/events` | 读取不可变原始因果事件日志 |
| `POST /api/metis/work/ask` | 发起就地只读追问 `Run`（立即返回同步 `recallHits` 与只读 `bootContext`；无可用执行器时诚实返回 HTTP `503 EXECUTOR_UNAVAILABLE`） |
| `GET /api/metis/work/ask/status` | 轮询只读追问 `Run` 状态、渐进/最终回答与关联事件 |
| `POST /api/metis/work/ask/promote` | 将追问发现沉淀为笔记文档，或经入库派生带 `discovered_from` 边的新事项 |
| `POST /api/metis/work/hygiene` | 触发锚点现实对账、节律衰减唤醒与到期归档清理 |
| `POST /api/metis/work/mount` | 执行延迟挂载/卸载工作区（复用严格路径边界防护） |
| `GET /api/metis/work/recall` | 跨工作与文档的 FTS5 + 短词 `LIKE` 全量召回 |
| `GET /api/metis/work/lens` | 投影零表用户态透镜（`?kind=learning\|life\|evolution`，可选 `windowDays`、`minOccurrences`） |
| `POST /api/metis/work/checkin` | 记录 `recurring` 周期习惯打卡（`completed` / 温和 `skipped`，零逾期积压） |
| `POST /api/metis/work/evolve` | 汇总近期流程摩擦模式并可选幂等派生改进事项（`propose: true`） |

#### B. Metis 统一中枢路由（`METIS_CHIEF_ROUTES`，8 条）

全部中枢路由强制 `2 MiB` JSON 请求体上限与 `Cache-Control: no-store`：

| 方法与精确路径 | 职责 |
| --- | --- |
| `GET /api/metis/chief/state` | 返回单例中枢线程状态（`supported: true`、活跃底层会话与引擎/模型/水位、运行状态、在途委派摘要、待处理计数与最近轮换记录） |
| `GET /api/metis/chief/timeline` | 按 `beforeSeq` / `afterSeq` / `limit` 分页读取 `chief_messages` 永久统一时间线（含各类内联卡片与 `rollover_marker`） |
| `POST /api/metis/chief/send` | 发送用户消息（支持 `contentParts`、附件、引用链接、`queue`/`steer`、幂等键与可选被动 `viewportHint`；严禁传入 `cwd` / `workspaceId`） |
| `POST /api/metis/chief/config` | 切换中枢目标提供商、模型或推理力度；变更引擎时触发静默 `engine_switch` 轮换（运行中则待当前轮次收尾后衔接） |
| `POST /api/metis/chief/cancel` | 中断中枢当前运行轮次或指定委派子会话（`childSessionId`） |
| `GET /api/metis/chief/events` | 按 `afterSeq` 与 `waitMs`（最长 `25 s`）长轮询中枢流式增量、卡片更新、轮换与注意力事件 |
| `GET / POST /api/metis/chief/memory` | 读取或维护结构化记忆快照（支持 `replace`、`add_preference`、`remove_preference`、`remove_decision`、`remove_thread`、`clear_digest`） |
| `POST /api/metis/chief/rollover` | 主动触发无感上下文轮换（`reason` 支持 `manual` / `recovery` 等），原子完成在途子任务 `reparentActiveChildren` 迁移 |

- **工作区文件原地自修改（`PUT /api/metis/workspace-file`）**：桌面端文件面板支持直接编辑并保存工作区文本文件；服务端复用路径逃逸、符号链接 containment 与 `.git/` 禁写校验，强制 `2 MiB` UTF-8 硬上限与二进制拒写（Desktop 原地编辑器另设 `1 MiB` 软上限以保持流畅编辑体验），支持 `expectedMtimeMs` / `expectedSha256` 并发冲突保护（外部磁盘变更时返回 HTTP `409 FILE_CONFLICT`），保存后原子替换并立即刷新改动对比视图。
- **明确的 404 与老节点降级隔离**：缺失的 Work / Artifact / Run / Edge 资源固定返回 HTTP `404` 且携带 `code: "ERR_NOT_FOUND"`，使 Desktop 端能够精准区分「老版本远端节点尚未支持该路由」与「目标条目不存在」；对于中枢路由，老节点返回 `supported: false` 或 `CHIEF_UNSUPPORTED` / `UNSUPPORTED` / `UNSUPPORTED_METHOD` 时，Desktop 诚实降级为不支持提示态而不死循环重试。

### 5.2 统一 `metis work` CLI 与 Desktop 统一协作界面

- **唯一命令行入口**：用户与脚本统一通过 `metis work ...` 访问 Work 能力（`apps/server/src/cli.ts`），本地节点在线时可走鉴权 HTTP API，离线或运行 `metis work mcp` 时直接操作 `$METIS_HOME/work/ledger.sqlite`。
- **单实例 Metis 统一中枢（`MetisChiefSurface`：`stage | drawer | hidden`）**：每主机收敛为单一连续的 **Metis**（角色 `chief`，工作区中性根 `$METIS_HOME/work/chief`，详见 [ADR 0013](./decisions/0013-three-tier-role-orchestration-and-incremental-overrides.md)、[ADR 0014](./decisions/0014-metis-unified-chief-architecture.md)）。Desktop 以单一挂载实例在 **主舞台（`g m`）** 与 **随叫随到抽屉（`Mod+J`，支持在输入框与终端内直呼）** 间切换：时间线经 `MetisChiefInlineCards`（`ChiefWorkCard` / `ChiefDelegationCard` / `ChiefApprovalCard`）直接承载实时内联卡片与 `rollover_marker`，配合 `Mod+Shift+C` 可切换的被动前台视野提示（`当前视野：...`）以及可控的**记忆玻璃箱弹层（`MetisChiefMemoryPopover`）**（查看、增删偏好/决定/未完线程与清理 digest）。
- **按需事项账本（`WorkLedgerView`，`g w`）**：遵循 [Metis 界面设计指南](./design/guide.md) 的 OKLCH 语义令牌与低噪约束，提供 **`总览`、`关系图`、`透镜`** 三页签，集中呈现运行态统计、统一待处理交互、跨空间依赖事项簇、独立推进事项与稀疏 SVG 因果图；顶部与事项内建「问 Metis」快捷入口，将深度追问统一回流至 `MetisChiefSurface`，彻底收敛不再维护多套割裂的追问抽屉或分立作用域侧栏。
- **四层零黑箱下钻（空间 → 事项主页 → 真实对话 → 透明子代理）**：
  1. **空间层**：侧栏「按项目」视图按空间聚合事项与未绑定目录事项，绑定事项的委派执行会话（含由 Metis 中枢携带 `work_id` 派发及子代理继承的会话树）直接归入对应事项节点下并自动记录 `Run`，未绑定事项的 Metis 临时调研委派留驻中枢时间线卡片而不混入「独立对话」，仅人类主动发起的未关联事项对话收纳于「独立对话」；`origin: 'chief'` 内部支撑会话与内部控制目录自动隐藏不污染列表；
  2. **事项主页（`WorkItemHomeView`）**：点击任意事项固定进入事项主页（绝不跳过主页直跳首条对话），集中呈现可原地编辑并支持「保存并锁定」的方案说明（锁定后助手无法覆盖，随时可解除）、延迟关联本地目录、子项清单、关联对话与产出文档；
  3. **真实对话（`ConversationPane`）**：在事项主页或侧栏发起绑定对话（按事项状态自动预选推荐角色：`shaping` → `planner`、`review` → `reviewer`、其余 → `orchestrator`，草稿对话在首次发送物化后自动完成 `sessionId ↔ workId` 绑定），顶部线程栏展示可点击事项面包屑或一键「关联到事项」；
  4. **透明子代理（`SubagentInstrumentBar`）**：从侧栏 Active Peek、中枢 `delegation_card`、账本卡片或工具调用时间线点击任意子代理，均直接复用完整对话流呈现思考与工具轨迹，顶部仪表条实时展示子代理角色、模型、运行计时、Token/费用与中断/返回主对话操作。
- **内置能力包（按需启停，未来插件化）**：支持从事项账本或侧栏底部「能力包」随时开关内置能力，默认仅启用**代码工作区（`code_workspace`）**，其余两项（**间隔复习 `spaced_review`**、**周期习惯 `recurring_habits`**）按需添加：
  - 关闭**代码工作区**后，侧栏与对话区自动隐藏「文件」「变更」面板标签与底部「终端」入口（保留「文档/产物」视图），适配纯知识整理或非编程工作流；
  - 开启**间隔复习**或**周期习惯**后，对应事项主页即时呈现复习评分条（忘了 / 有点难 / 记住了 / 很熟）或每日打卡条（今天完成 / 今天跳过），保持主界面零冗余噪音。

### 5.3 三大零表用户态 Lens（Learning / Life / Evolution）

基于 `works.cadence`、`works.traits`、`work_edges` 与只追加 `events` 账本，Metis Work OS 不新增任何领域专用表，直接提供三套正交用户态投影与双环演进能力（可通过 `metis work lens / checkin / evolve` 与 HTTP 接口统一调用）：

- **Learning Lens（`learning`）**：面向 `cadence = 'decaying'` 工作项，基于 FSRS v4.5 遗忘曲线实时计算保持率与到期阈值，按 `dueNow` 与未来潮汐分桶（`within24h` / `within7d` / `within14d` / `stable`）排列复习队列，并结合 `blocks` 边生成前置条件已满足的学习前沿（`prerequisiteFrontier`）。
- **Life Rhythm Lens（`life`）**：面向 `cadence = 'recurring'` 持久单实体习惯，按 `traits.pillar` 聚合支柱概况与温和提醒（`gentleNudges`）；`checkin` 支持完成打卡（`completed`）与零负罪感跳过（`skipped`，清零当前连胜但保留 `bestStreak` 并顺延下次温和窗口），绝不派生逾期积压副本。
- **Double-Loop Evolution Lens（`evolution`）**：扫描时间窗（`windowDays`）内的摩擦因果事件（护栏覆写、运行回流、规格矛盾、取代震荡与显式摩擦信号，自动 1:1 去重伴随事件），按规范化 `patternKey` 聚类生成演进建议；调用 `evolve`（`propose: true`）时幂等派生处于 `shaping` 态的一等 `MetaWork`（`traits.metaWork = true`），对已存在未终结同模式 `MetaWork` 自动跳过。

---

## 6. 可插拔扩展边界

微内核与窄驱动口设计允许在不修改核心表结构与状态机的前提下持续演进：

- **重型外部 VCS 与富 Diff 驱动**：在 `WorkspacePort` 之后按需插拔基于 `$METIS_HOME/work/shadows/` 隔离影子快照的 SVN + `rbt` / Review Board 驱动或高级 Turn Diff 驱动；
- **自定义用户态 Lens**：遵循三大内置 Lens 的零表投影范式，直接基于 `cadence`、`traits` 与因果事件日志扩展新的领域透镜；
- **多端渠道与独立记忆后端**：在内置 `WebhookChannelDriver` 基础上通过 `ChannelPort` 接入更多 TUI / Mobile / IM 轻审批流，并在需要跨设备语义检索时无痛替换 `MemoryPort`。
