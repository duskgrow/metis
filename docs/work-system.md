# Metis Work OS（跨会话、跨项目、跨引擎工作操作系统）

**Metis Work OS** 是内建在 Metis 多主机套件（Desktop、TUI、Mobile、Server、Hub）中的旗舰级共享能力，统一承接软件工程（Code）、项目规划（Project）、人生管理（Life）与持续学习（Learning）四类长期工作推进。它并非独立分发的产品或外部二进制，而是通过唯一 CLI 入口 `metis work`、极轻本地 MCP 服务与 `/api/metis/work/*` 服务端接口无缝融入 Metis 全端体验。

相关核心架构决策详见 [ADR 0006（单一状态根）](./decisions/0006-single-state-root-metis-home.md)、[ADR 0008（多引擎 ACP 运行时）](./decisions/0008-multi-engine-acp-runtime.md)、[ADR 0011（统一宿主运行时契约）](./decisions/0011-unified-host-runtime-and-event-contract.md)、[ADR 0012（Metis Work OS 微内核架构）](./decisions/0012-metis-work-os-kernel.md)、[ADR 0013（三层角色编排）](./decisions/0013-three-tier-role-orchestration-and-incremental-overrides.md) 与 [ADR 0015（Chief v2 与 Work OS 控制面重构）](./decisions/0015-metis-chief-v2-work-os-control-plane.md)。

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
├── ledger.sqlite               # 单一薄真相账本（SQLite Schema v3，WAL + FTS5 trigram）
├── packs.json                  # 内置能力包安装状态（默认仅启用 code_workspace）
├── artifacts/<sha256[0..2]>/<sha256>  # 不可变内容寻址制品仓（CAS）
├── sidecar/                    # engine_reuse 瞬态只读便签问答隔离目录（0o700，零工具硬沙箱）
└── scratch/                    # 零工作区正式 Work Run（shaping / learning / life）执行隔离目录
```

- **写事务、Schema v3 单跳纯净演进与跨版本保护**：外层写操作采用 `BEGIN IMMEDIATE`，嵌套调用自动升级为 `SAVEPOINT`；打开既有数据库前先执行只读 `schema_migrations` 预检（`?immutable=1` + 必要时 WAL 感知检查），当磁盘库 `MAX(version) > 3` 时零副作用抛出 `ERR_SCHEMA_TOO_NEW`，防止低版本进程误打开并破坏高版本 WAL。**Schema v3（`SCHEMA_VERSION = 3`）** 在单事务内彻底清理已退役的旧 `chief_*` 表与触发器，并新增与核心账本正交隔离的有界便签问答表 `sidecar_threads`（未转化为事项的便签线程上限 `30` 条自动 FIFO 淘汰，通过 `promoted_work_id REFERENCES works(id) ON DELETE SET NULL` 保留转化溯源）与 `sidecar_messages`（单线程上限 `60` 条自动裁剪并在同一事务内重算校准 `message_count`），全新库直接执行 `v1 → v3`、存量 v1/v2 库单跳升级至纯净 v3（详见 [ADR 0015](./decisions/0015-metis-chief-v2-work-os-control-plane.md)）。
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

- **L0 / L1 / L2 三级算力门控与可插拔 `FastDecisionPort`**：
  - **L0（确定性内核，0 ms，零模型配置 100% 可用）**：处理交互式因果图谱、前沿打分、依赖解锁、护栏检查、统一待拍板队列与宿主写/事件总线；
  - **L1（`FastDecisionPort` 快语义层，`< 300–800 ms`，可选）**：拆分为独立可配（支持 `sharedProfile` 单配共享）的双槽——`L1-Decision` 默认 `off`（支持 `off | local | fast_cloud | engine_reuse`，仅产出有界 JSON 槽位建议与入库后异步分拣提案，硬超时自动降级 L0）、`L1-Ask` 默认 `engine_reuse`（支持 `engine_reuse | fast_cloud | local | off`，服务隔离便签问答）；配置落盘于 `$METIS_HOME/host/fast-model.json`（`0o600`，零明文密钥），OpenAI 兼容 HTTP/SSE 路径强制 `redirect: 'error'` 与 DNS/IP/宿主端口 SSRF 防护，`engine_reuse` 强制落于 `$METIS_HOME/work/sidecar` 并施加 `origin: 'sidecar'` 零工具只读硬沙箱与 `finally` 物理销毁；
  - **L2（深编排执行层）**：由内置 DSH 与外部 ACP 多引擎承接 Worktree 隔离的深度工程执行与审查（5 个内置角色：`orchestrator` / `planner` / `worker` / `explorer` / `reviewer`，内核 `resolveRoleForWorkKind('router' | 'coordinator' | 'classifier')` fail-closed 收敛至只读 `explorer`）。
- **全员状态重建短窗接力**：`router`、`worker`（`execute`）与只读 `qa`（`ask`）均不在长会话中无限压缩历史，而是在上下文触及低水位时落盘结构化产物与状态，开启全新空窗并由确定性编译器从 SQLite 拼装约 `2.8–4.0 KiB` 启动快照（含失败尝试、制品 L1 指针与按需召回指针）。
- **机械去权与隔离槽**：
  - `ask` / `audit` / `hygiene` 强制关闭工作区写权并从 MCP 工具面机械裁除 `work_mutate`；
  - 内置 `N+1` 并发槽位（保留独立人类优先槽），确保人类就地追问永不被后台任务饿死；
  - 线程订阅直通（`subscriptions`）、越界回流（`handback`）与事务型幂等 `Outbox` 保障消息零丢失。

### 3.3 Guards & Hygiene（图谱卫生与双环演化）

- **防无限拆分 4 硬限**：最大父子深度 `3`、单父节点活跃子节点扇出 `8`、单 `Run` 派生配额 `3`、全局就绪前沿上限 `12`，辅以「动作 ≠ Work」原子粒度门；人类显式 `override` 在同一写事务中记录审计与 `FrictionEvent`。
- **入库查重、速记分离（`fast_capture`）与非破坏 CAS 分拣**：
  - 标准入库路径先经 0-Token 跨项目 FTS5 Top-5 粗筛，再经可注入语义分类器给出三元裁决（`distinct` / `duplicate` / `contradicts`）；
  - **`fast_capture` 速记路径（Capture ≠ Dispatch）**：随手速记显式携带 `intakeMode: 'fast_capture'` 并启用 `skipDedup: true` 跳过同步查重阻塞，在 `< 1 s` 内乐观落盘为 `status = 'shaping'` 且零后台重型会话扇出；若在 `15 s` 宽限窗内由已认证 `owner` 发起撤销（`skipFrictionWithinUndoGrace: true`、`status === 'shaping'` 且 `0` 条关联 `Run`），服务端绑定 `actor = 'human:owner_undo'` 免清单归档为 `composted`；
  - **异步 CAS 非破坏分拣**：`L1-Decision` 开启时在入库后异步执行 `IntakeClassifier`（硬超时 `1,200 ms`），仅在目标事项仍为 `status === 'shaping'` 且 `expectedRevision` 匹配的 CAS 条件下写入 `traits.intakeTriage` 非破坏提案（`suggested_conflict` / `suggested_merge` 附 `relates_to` 弱边 / `triaged`）交由人工经 `POST /api/metis/work/triage` 拍板；**绝不凭模型置信度自动冻结已处于 `active` 推进中的既有事项与运行中 `Run`**，已被宽限窗撤销归档的条目则因 CAS 失配静默丢弃。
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

## 4. 三条极窄驱动口、3 粒度能力桥与统一宿主写总线

微内核通过三条窄契约接口与宿主基础设施解耦：

1. **`ExecutorPort`（`start / deliver / stop`）**：在 `@metis/agent-server` 中由 `MetisHostExecutorDriver` 适配统一的 `MetisHostRuntime`，无差别驱动内置 DSH 与外部 ACP 引擎（[ADR 0008](./decisions/0008-multi-engine-acp-runtime.md)、[ADR 0011](./decisions/0011-unified-host-runtime-and-event-contract.md)）。
2. **`WorkspacePort`（延迟 `mount`：`acquire / snapshot / diff / publishReview / syncReview / apply / rollback`）**：创建 `Work` 时不绑定目录，执行前按需挂载。内核内置 `null`（零工作区）、`folder`（普通目录）与最小 `git`（只读元数据与 diff）驱动；服务端挂载入口复用内核路径边界校验，严格拒绝 `\0`、文件系统根目录 `/`、`$METIS_HOME` 与账本 `dataDir`（及其祖先/子目录）。
3. **`ChannelPort` + 可选 `MemoryPort`**：`ChannelPort` 对接多端卡片渲染与事件输入，内核内置零依赖 `WebhookChannelDriver`（强制 HTTPS / 可选环回白名单与 SSRF IPv4/IPv6 校验、有界紧凑 JSON 载荷、HMAC-SHA256 双向签名校验，支持 `quick_capture` / `approval_reply` / `thread_reply` 入站信号）；`MemoryPort` 默认由 `LedgerMemoryDriver` 直查账本 FTS5 与 1-hop 图邻域（按需过滤 `stale`/`superseded`）。

### 3 粒度能力桥、双轨 `metis-work` 写总线与 4 处直写旁路闭合

`metis-work` 仅暴露 4 个正交动词，并由宿主 `InternalCapabilityBridge`（独立 `127.0.0.1:0` 回环监听，端点 `/api/metis/internal/capabilities/work/call`）按三项独立权限作用域裁决：

- `work_query`（`work.read`）：读取单个工作、列表、就绪前沿、图谱、Digest、运行状态与订阅；
- `work_recall`（`work.read`）：按需链式召回（记忆检索、制品 L1/L2/L3 分层读取、`Event` 与 `Run` 回查）；
- `work_signal`（`work.signal`）：记录人类动作、摩擦信号、安灯升级与遗忘曲线复习评分；
- `work_mutate`（`work.mutate`）：创建/更新/状态流转、连边、取代、堆肥、继承、记录制品、挂载工作区与回流交接。

通过三粒度拆分，仅具备 `work.read` + `work.signal` 的 `planner` / `worker` / `explorer` / `reviewer` 角色可正常上报进度与阻塞信号，而未授权的 `work_mutate` 在工具暴露层与能力桥层双重机械拦截；`origin === 'sidecar'` 会话强制零工具硬沙箱。

- **闭合全部 4 处 `@metis/work-core/mcp-stdio` 直写 SQLite 旁路**：
  1. **内置 DSH 进程内直调**：移除全局 DSH stdio `metis-work` 子进程注册，改为经 `@metis/agent-base` 与宿主进程内服务直接回调 `MetisWorkService` 单例；
  2. **`work-executor-driver` 移除直连规格**：删除后台 Work Run 的 `@metis/work-core/mcp-stdio` 规格注入，统一经宿主能力总线写入；
  3. **`mcp-catalog` 仅做预算元数据展示**：`resolveServerSpecs` 不再返回直连 SQLite 的 `mcp-stdio` 规格；
  4. **`acp-service` 强制剥离并挂载零依赖 Shim**：无条件剥离外部传入的裸 `metis-work` 规格，对具备 `work.read | work.signal | work.mutate` 任一权限的非 `sidecar` 会话经 `InternalCapabilityBridge` 挂载 `metis-capability-mcp-shim --server metis-work`，无 `work.mutate` 权限的角色严格 fail-closed 降级为只读 3 动词模式（`'ask'`）。
- **逐字节同构与预算锁**：`@metis/work-core` `JSON.stringify({ tools })` 完整 4 动词仅 **`1,644 B`（`1.61 KiB`）**、只读 3 动词仅 **`1,210 B`（`1.18 KiB`）**；ACP shim 裸 `tools` 数组精确对应 **`1,634 B`** / **`1,200 B`**（单测硬锁逐字节同构且 `<= 2.5 KiB`），在宿主 `12 KiB` 跨引擎 MCP 总预算下为业务 MCP 保留超过 86% 空间。
- **实时事件总线与便签流物理隔离**：所有账本事务提交后统一经宿主单一 `WorkKernel` 发布至 `512` 槽环形缓冲 `WorkHostEventBus`（`GET /api/metis/work/stream` 长轮询推送低频状态与决策事件）；Sidecar Ask 的高频流式增量严禁进入 `WorkHostEventBus`，由独立 `SidecarStreamHub`（`>= 50 ms` 块合并，`GET /api/metis/work/sidecar/events`）隔离承载。

---

## 5. 服务端 HTTP 契约、统一 CLI 与图谱优先四层工作台

### 5.1 同构协议与精确路径 HTTP API

- **同构契约**：`@metis/protocol/work`（`packages/protocol/src/work.ts`）与 `@metis/protocol/fast-model`（`packages/protocol/src/fast-model.ts`）定义零 `node:*`、零 `@metis/work-core` 依赖的纯 TypeScript 契约，由 Vite 浏览器端与 Node 服务端共享；`@metis/client-core` 导出 `createMetisWorkClient(transport)` 与 `createMetisRuntimeClient(transport)`，复用 `RuntimeJsonTransport`。
- **宿主服务与鉴权**：`@metis/agent-server` 中的 `MetisWorkService` 以**懒打开**模式接入宿主（首次收到 `/api/metis/work/*` 请求时才打开 `$METIS_HOME/work/ledger.sqlite`，首次打开既有账本时惰性执行 `reconcileStaleRunsOnOpen` 将重启残留的 `pending:dispatch` 与崩溃孤儿 `running` `Run` 收敛为 `failed` 并将无活跃运行的 `active` 事项安全回退至 `ready`，宿主退出时通过 `ctx.effect` 优雅停跑并关闭数据库）；全部 **31 条 `METIS_WORK_ROUTES`** 与 **2 条 `METIS_RUNTIME_ROUTES` 快模型路由**均强制 `owner` 鉴权与 `Cache-Control: no-store`。

#### A. Work OS 账本与便签路由（`METIS_WORK_ROUTES`，31 条）

| 方法与精确路径 | 职责 |
| --- | --- |
| `GET /api/metis/work/bridge` | 返回事项账本聚合快照：运行态统计、6 槽统一待处理交互（事项分歧/待确认 + 实时会话权限/提问/表单）、依赖事项簇、独立事项、对话关联映射与已启用能力包 |
| `POST /api/metis/work/bind` | 绑定或解绑真实 Metis 对话与目标事项（零迁移复用 `subscriptions` 表，并自动同步 Prompt Stack Layer 3 `workContext`） |
| `GET / POST /api/metis/work/coordinator` | 历史兼容保留路由（读取或更新旧协调器引用），新端不再依赖 |
| `GET / POST /api/metis/work/packs` | 查询或按需启停内置能力包（`code_workspace` / `spaced_review` / `recurring_habits`），原子落盘至 `$METIS_HOME/work/packs.json` |
| `GET /api/metis/work/digest` | 获取摘要、状态计数、审阅背压、就绪队列、冲突/待确认卡片、活跃 `Run` 与并发槽状态 |
| `GET /api/metis/work/items` | 按状态、项目、节律、Lens、陈旧标记或关键词筛选工作项，默认附带预编译决策卡 |
| `POST /api/metis/work/items` | 创建工作项（支持零工作区立项；携带 `intakeMode: 'fast_capture'` 时显式 `skipDedup: true` 乐观落盘 `shaping` 并在启用 `L1-Decision` 时异步触发 CAS 非破坏分拣） |
| `GET /api/metis/work/item` | 按 `?id=wrk_...` 返回完整详情（含父子进度、边、产出文档、运行、事件、可复用经验预览与挂载信息） |
| `POST /api/metis/work/item/update` | 更新字段、活规范（支持 `lockSpec` 用户锁定保护，防止助手覆盖用户编辑）、关联空间、验收条件或状态变更（支持乐观锁 `expectedRevision`） |
| `POST /api/metis/work/action` | 执行一键决策与内核动作（`approve`/`redirect`/`defer`/`takeover`/`reopen`/`transition`/`supersede`/`compost`/`inherit`/`review_rating`/`resolve_conflict`/`add_artifact`），服务端强制高危操作清单确认校验；认证 `owner` 在 `15 s` 宽限窗内对 `shaping` 且 `0` 运行的新建事项传入 `skipFrictionWithinUndoGrace: true` 时免清单撤销 |
| `GET /api/metis/work/graph` | 返回跨项目节点、有向边、待开始队列与已转义无 HTML 标签的 Mermaid 源码 |
| `POST /api/metis/work/edges` | 增删工作边（执行 DAG 环路检查与防拆分护栏） |
| `GET /api/metis/work/artifact` | 按 `?id=art_...&layer=l1\|l2\|l3` 分层读取文档元数据及有界原文 |
| `GET /api/metis/work/events` | 读取不可变原始因果事件日志 |
| `GET /api/metis/work/stream` | 按 `afterSeq` 与 `waitMs` 长轮询 `WorkHostEventBus`（`512` 槽环形缓冲）中的低频账本与决策增量事件 |
| `POST /api/metis/work/dispatch` | **原子后台派发（Side-Dispatch）**：6 步规范路径校验已注册工作区或可选创建托管 Worktree，在单事务内完成工作区挂载 + `Work('active')` + `Run('running')` + 拉起绑定后台执行会话（角色限定 `orchestrator` / `planner` / `explorer`），可选有界图片附件（`attachments`，上限 4 张 / 单张 3 MB / 总量 4 MB）随初始会话提示一并转发，中途失败自动清理回滚 |
| `POST /api/metis/work/triage` | 人工裁决收件箱分拣提案（采纳/忽略 `suggested_conflict`、`suggested_merge` 或项目归属，带 `expectedRevision` CAS 保护） |
| `POST /api/metis/work/ask` | 发起事项级就地只读追问 `Run`（立即返回同步 `recallHits` 与只读 `bootContext`；无可用执行器时诚实返回 HTTP `503 EXECUTOR_UNAVAILABLE`） |
| `GET /api/metis/work/ask/status` | 轮询事项级只读追问 `Run` 状态、渐进/最终回答与关联事件 |
| `POST /api/metis/work/ask/promote` | 将追问发现沉淀为笔记文档，或经入库派生带 `discovered_from` 边的新事项 |
| `POST /api/metis/work/hygiene` | 触发锚点现实对账、节律衰减唤醒与到期归档清理 |
| `POST /api/metis/work/mount` | 执行延迟挂载/卸载工作区（复用严格路径边界防护） |
| `GET /api/metis/work/recall` | 跨工作与文档的 FTS5 + 短词 `LIKE` 全量召回 |
| `GET /api/metis/work/lens` | 投影零表用户态透镜（`?kind=learning\|life\|evolution`，可选 `windowDays`、`minOccurrences`） |
| `POST /api/metis/work/checkin` | 记录 `recurring` 周期习惯打卡（`completed` / 温和 `skipped`，零逾期积压） |
| `POST /api/metis/work/evolve` | 汇总近期流程摩擦模式并可选幂等派生改进事项（`propose: true`） |
| `GET /api/metis/work/sidecar/threads` | 列出最近便签问答线程（受 `30` 条未转化线程上限约束） |
| `GET / DELETE /api/metis/work/sidecar/thread` | 按 `?id=...` 读取单条便签线程及其消息，或删除指定便签线程 |
| `POST /api/metis/work/sidecar/ask` | 发起隔离便签问答：`L1-Ask === 'off'` 时返回 `409 FAST_ASK_DISABLED`；对 `viewportHint.snippet` 执行 `sanitizeViewportSnippet` 剥离伪造标签，可选有界图片附件（`attachments`，同派发上限）持久化于用户消息 `meta.attachments` 并以 OpenAI 兼容视觉内容段或 `engine_reuse` 初始提示附件送入 L1-Ask，注册线程级 `AbortController` 异步流式推理并立即返回 **`202 Accepted`**（含 `thread`、`userMessage`、`turnId`、`assistantMessageId`） |
| `POST /api/metis/work/sidecar/cancel` | 经 `AbortController.abort('user_cancelled')` 即时中止生成中的便签问答轮次 |
| `GET /api/metis/work/sidecar/events` | 长轮询独立 `SidecarStreamHub`（`>= 50 ms` 块合并推送 `delta` / `completed` / `cancelled` / `error`），零挤占账本事件总线 |
| `POST /api/metis/work/sidecar/promote` | 单事务将便签问答线程原子沉淀为正式 `Work` + CAS `note` `Artifact` 并写回 `sidecar_threads.promoted_work_id` |

#### B. L1 快模型运行时路由（`METIS_RUNTIME_ROUTES` 新增 2 条）

| 方法与精确路径 | 职责 |
| --- | --- |
| `GET / PUT /api/metis/runtime/fast-model` | 读取或保存 `$METIS_HOME/host/fast-model.json`（`0o600`）双槽配置（`decision` / `ask` 与 `sharedProfile`）；检测到任何明文密钥字段即拒并返回 `400 ERR_PLAINTEXT_SECRET_FORBIDDEN` |
| `POST /api/metis/runtime/fast-slots` | 调用 `L1-Decision` 为随手唤起草稿生成有界 JSON 槽位建议（建议工作区/模式提示），`L1-Decision` 关闭或硬超时自动静默降级 L0 |

- **工作区文件原地自修改（`PUT /api/metis/workspace-file`）**：桌面端文件面板支持直接编辑并保存工作区文本文件；服务端复用路径逃逸、符号链接 containment 与 `.git/` 禁写校验，强制 `2 MiB` UTF-8 硬上限与二进制拒写（Desktop 原地编辑器另设 `1 MiB` 软上限以保持流畅编辑体验），支持 `expectedMtimeMs` / `expectedSha256` 并发冲突保护（外部磁盘变更时返回 HTTP `409 FILE_CONFLICT`），保存后原子替换并立即刷新改动对比视图。
- **明确的 404 与老节点降级隔离**：缺失的 Work / Artifact / Run / Edge / Sidecar 资源固定返回 HTTP `404` 且携带 `code: "ERR_NOT_FOUND"`，使 Desktop 端能够精准区分「老版本远端节点尚未支持新路由」与「目标条目不存在」；老节点不支持 `fast-model` 或 `sidecar` 路由时，桌面端诚实显示「暂不支持」提示态而不死循环重试。

### 5.2 统一 `metis work` CLI 与图谱优先四层工作台

- **无头主机友好的唯一命令行入口**：用户与脚本统一通过 `metis work ...` 访问 Work 能力（`apps/server/src/cli.ts`）。宿主启动时在 `$METIS_HOME/host/server.json` 记录监听 `host`/`port` 并维护 `0o600` 本机专属 Ed25519 凭证 `$METIS_HOME/host/cli-device.json`；CLI 通过进程存活探测 + `<= 500 ms` `/metis/health` 探针确认宿主在线后，统一经签名 HTTP 接口写入并触发 `WorkHostEventBus` 实时广播（在线鉴权或业务报错直接透传失败，绝不静默旁路直写），仅在宿主离线或运行 `metis work mcp` 时回退直连 `$METIS_HOME/work/ledger.sqlite`。
- **图谱优先四层渐进披露（L0 → L1 → L2 → L3）与视口记忆返回栈**：遵循 [Metis 界面设计指南](./design/guide.md) 的 OKLCH 语义令牌、低噪分层与渐进披露原则（详见 [ADR 0015](./decisions/0015-metis-chief-v2-work-os-control-plane.md)）：
  1. **L0 全局图谱总览（`WorkLedgerView` 默认启动画布，默认 `"graph"` 页签）**：默认着陆在零第三方图谱依赖的原生交互式 SVG 分层 DAG 画布（`<WorkInteractiveDag />` + `packages/client-core/src/work-dag-layout.ts` 确定性分层布局、同项目聚簇框、悬停因果上下游高亮与平滑平移缩放，工具栏支持一键切回 `<MermaidDiagram>` 源码/导出），右侧搭配复用 `<PendingEnvelopeCard />` 的可折叠待拍板与收件箱分拣栏（无待办时自动让宽），顶栏保留 `图谱 | 列表 | 透镜` 切换（`WorkLensPanel` 支持将命中事项直接高亮至图谱节点）；
  2. **L1 原地节点速览（In-Place Node Peek）**：单击图谱节点零视口位移浮现速览抽屉卡，直接复用 `<WorkGlassCard />`、`<PendingEnvelopeCard />` 与活跃运行条，提供 `展开详情`、`查看文件与 Diff`（直接按 `(hostId, effectiveWorkCwd)` 打开解耦 `InspectorPane`）与 `接管会话` 三项直达动作；
  3. **L2 事项聚焦主页（`WorkItemHomeView`）**：双击节点或点击 `展开详情` 进入，集中呈现可原地编辑并支持「保存并锁定」的活规范（锁定后助手无法覆盖）、延迟关联本地目录、复用 `<WorkInteractiveDag mode="neighborhood" />` 的 1 跳交互式邻域子图（支持横向跳转并压入返回栈）、绑定对话与产出文档，以及无需创建会话即可打开的 `(hostId, effectiveWorkCwd)` 代码/Diff 审阅面板；
  4. **L3 深度执行会话与透明子代理（`ConversationPane` + `ThreadHeader` + `SubagentInstrumentBar`）**：顶栏呈现四层可点击返回面包屑（`全局总览 › <项目> › <事项> › <会话 ▾>`），配合 `workbenchNavStack`（上限 `32` 帧，`Mod+[` / `Ctrl+O` / `g m`）精确还原 L0 图谱 `{ panX, panY, zoom, projectFilter, selectedNodeId }`；新建绑定对话按事项状态预选 5 内置角色之一（`shaping` → `planner`、`review` → `reviewer`、其余 → `orchestrator`）；子代理经 `agent_spawn(work_id)` 自动继承父级 `workId` 并在 `SubagentInstrumentBar` 全程透明可钻取。
- **非模态随手唤起（`Mod+J`）与可停靠便签问答（`Mod+Shift+J`）**：任意画布按 `Mod+J` 唤起无遮罩顶部悬浮 `QuickSummonBar`（绝不关闭 `InspectorPane`），支持 `记一笔`（`fast_capture` 乐观落盘 + 5 秒硬化 `UndoToast`）、`派后台`（原子 `POST /api/metis/work/dispatch`，零幽灵会话，离线节点硬守卫）与 `随便问`（移交视口安全的 `SidecarAskPane`，支持 `停止`、最近 30 条便签切换与一键 `转为事项`）；随手唤起与便签问答均复用主输入区的图片附件管线，支持粘贴、拖拽或图片按钮添加图片并随对应接口转发（`记一笔` 保持纯文字并提示切换模式）。
- **内置能力包（按需启停，未来插件化）**：支持从事项账本或侧栏底部「能力包」随时开关内置能力，默认仅启用**代码工作区（`code_workspace`）**，其余两项（**间隔复习 `spaced_review`**、**周期习惯 `recurring_habits`**）按需添加：
  - 关闭**代码工作区**后，侧栏与工作台自动隐藏「文件」「变更」面板标签与底部「终端」入口（保留「文档/产物」视图），适配纯知识整理或非编程工作流；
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
