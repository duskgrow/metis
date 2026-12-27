# 0012. Metis Work OS 零依赖微内核、窄驱动口与注意力保护架构

- 状态：已接受
- 日期：2026-12-21

## 背景

Metis 作为独立的多主机个人智能体工作台（覆盖 Desktop、TUI、Mobile、Server 与 Hub），需要一项跨越单次会话、跨项目且跨引擎的旗舰级内置能力——**Metis Work OS**，用于统一承接软件与代码工程（Code）、项目规划（Project）、人生管理（Life）与持续学习（Learning）四类异构领域的长期工作推进。既有单会话步骤清单与续航驱动无法满足跨会话意图追踪、现实对账与人类注意力保护，同时正式落地前必须解决四类结构性约束：

1. **跨引擎生态命名碰撞**：
   - **`task` 四重语义冲突**：外部智能体生态将子代理委派工具命名为 `task` / `delegate_task`，同时将单会话 Todo 工具命名为 `task_create` / `task_update` / `task_list`；底层运行时内建团队看板使用 `team_task_*` 表示单树临时 DAG，定时调度亦称 scheduled task；早期文档又将叶节点命名为 `Task`。继续以 `task_*` 作为持久工作本体或工具前缀，会在多引擎会话中引发高频工具误调。
   - **`goal` 双重语义冲突**：底层运行时默认激活单会话续航驱动 `dsh-goal`（暴露 `get_goal` / `create_goal` / `update_goal` 工具与 `/goal` 命令），专指单会话内多轮自动续跑目标；若跨会话顶层工作容器同样命名为 `Goal`，模型与用户均难以分辨两者边界。
2. **单一状态根与零仓库侵入（[ADR 0006](./0006-single-state-root-metis-home.md)）**：所有 Work 账本、内容寻址制品与未来可选影子目录必须收敛于 `$METIS_HOME/work/`（测试与开发支持参数注入独立状态根），严禁向用户的代码仓库或文档目录写入元数据或隐藏文件。
3. **跨引擎极轻 MCP 预算红线（[ADR 0008](./0008-multi-engine-acp-runtime.md)）**：Work 能力需同时服务内置 DSH 与外部 ACP 智能体引擎，必须遵守宿主级 `12 KiB`（`12,288 B`）总 MCP 工具 schema 预算，避免触发部分外部引擎的 eager 工具截断并侵占用户业务 MCP 配额。
4. **零外部运行时锁定（[ADR 0002](./0002-compose-upstream-runtime-without-forking.md)、[ADR 0011](./0011-unified-host-runtime-and-event-contract.md)）**：Work 内核必须完全自包含，不反向依赖 DSH、`agy`、任何特定外部智能体框架、前端框架或单一 VCS 工具，以便随 Metis 长期演进、跨引擎复用并保持 100% 确定性测试。

## 决策

### 1. 锁定无碰撞顶层本体与 `packages/work-core` 零依赖微内核

- **统一本体命名**：产品能力对外统称 **Metis Work OS**，唯一顶层持久实体定名为 **`Work`（模型与存储称 `WorkItem`，前缀 `wrk_`）**，彻底弃用 `Task` 与 `Goal` 作为跨会话持久本体；与易逝执行尝试 **`Run`（`run_`）**、不可变可验证产物 **`Artifact`（`art_`）**、只追加因果事件 **`Event`（`evt_`）** 及有界上下文窗口 **`Session`** 正交解耦。
- **零依赖自包含边界**：新建 `packages/work-core`（`@metis/work-core`），运行时 `dependencies`、`peerDependencies` 与 `optionalDependencies` 严格为空，仅依赖 `.node-version` 锁定的 Node.js 运行时内置模块（含 `node:sqlite`）；严格遵守 `tsconfig.base.json` 的 `erasableSyntaxOnly: true`（禁用 TS `enum`、`namespace` 与构造函数参数属性），所有时钟、ID 生成器、数据目录、子进程与 HTTP 客户端一律经参数注入以保持确定性单测；不向外部直接暴露独立 `work` 二进制。
- **微内核 4 块核心机制**：
  1. **Ledger（单一薄真相账本）**：以 `$METIS_HOME/work/ledger.sqlite`（SQLite WAL、`BEGIN IMMEDIATE` + 嵌套 `SAVEPOINT`、打开既有库前只读预检 `schema_migrations` 防低版本损坏高版本 WAL、FTS5 `trigram` 配合 `< 3` 字符短词参数化 `LIKE` 回退）与不可变 CAS 制品仓 `$METIS_HOME/work/artifacts/<sha256[0..2]>/<sha256>` 为单一真相源。核心模型仅含 **4 个对象**（`Work` / `Run` / `Artifact` / `Event`，`Event` 由触发器硬保障只追加不可改删）、**4 条骨干跨项目有向边**（`parent_of`、`blocks`、`supersedes`、`contradicts`，辅以弱溯源边 `discovered_from` / `relates_to`）、**1 个一等节律字段**（`cadence = once | recurring | decaying`，一次覆盖一次性交付、生活周期稳态与学习/保鲜遗忘衰减）以及 8 态状态机（`shaping → ready → active / blocked → review → done / superseded / composted`）。四域业务字段零泄漏至内核表结构，全部通过 `traits_json` 与用户态 Lens 表达。
  2. **Router & Scheduler（确定性调度与全员短窗状态重建接力）**：采用「0-Token 确定性程序 → 廉价快模型分拣 → 强模型攻坚/审计」三级算力配比。**Router、执行 Worker 与只读问答（`qa`）三类角色全员采用状态重建短窗接力**——上下文触及低水位即落盘结构化状态与产物并切换全新空窗，由确定性编译器从 SQLite 拼装约 2–4 KB 启动快照并按 `Work` ID 懒召回，不再依赖失真的长对话无限压缩。工具层对 `router` 与 `qa` 机械剥离工作区写权（`qa` 同时裁除写变异动词），区分执行 `Run` 与只读现场问答 `Run`，配合线程直通订阅（`subscriptions`）、越界 `handback` 回流、`N+1` 人类优先抢占槽与事务型幂等 `Outbox` 保障零丢失派发。
  3. **Guards & Hygiene（图谱卫生与双环自演化）**：在写事务内以 0-Token 执行防无限拆分 4 硬限（最大深度、活跃子节点扇出、单 `Run` 派生配额、滚动波浪就绪前沿上限）与「动作≠Work」原子粒度门（人类显式 Override 同事务双写审计与 `FrictionEvent`）；入库经 FTS5 跨项目 Top-5 粗筛与轻模型三元裁决门（`distinct` / `duplicate` / `contradicts`，矛盾自动冻结并弹出冲突决策卡）；通过依赖锚点现实对账（`stale` / `auto_resolved`）、TTL 闲置自动堆肥（`composted`）、`superseded` / `composted` 遗产继承、`Default-FAIL` 验收门（配显式 `prototype` 探索豁免区）与 `FrictionEvent` 双环演化抑制图谱腐化与模型谄媚。
  4. **Attention Firewall（节律防护与玻璃箱 L1/L2/L3 渐进披露）**：提供 `L0` 静默、`L1` 主动拉取、`L2` 定时 Digest、`L3` 限量安灯四级注意力节律，以及审阅背压阀（人类待审队列满载即暂停上游需审派生，空闲算力转向只读审计、补测或保鲜）；交互层交付预加工决策卡与三层按需钻取——**L1 极简速览**（数秒建立全局）→ **L2 0ms 本地就地展开**（原因、否决备选、证据回执与显缝盲区）→ **L3 原始真相一键穿透**（完整 Diff、CAS 制品与不可变 Event 轨迹），高危不可逆操作施以防误触确认摩擦，仅超出三层预备证据的追问才按需唤起只读 `qa` Run。

### 2. 三条极窄驱动接口（Ports）与可选 `MemoryPort`

内核通过极窄契约与执行引擎、版本控制及触达表面彻底解耦：

- **`ExecutorPort`（`start / deliver / stop`）**：统一驱动内置 DSH、外部 ACP 引擎、Shell 子进程与人类异步执行器，屏蔽底层框架差异。
- **`WorkspacePort`（延迟 `mount`：`acquire / snapshot / diff / publishReview / syncReview / apply / rollback`）**：`Work` 创建时不强制绑定工作区（`workspace_mount_id` 可空），仅在执行前按需延迟挂载。内核首期仅内置极薄 `Null` / `Folder` / 最小 `GitMount` 适配以保障非代码域零工作区运行与路径边界验证，同时锁定契约供后续按需零内核改动插拔重型 VCS 扩展（如在 `$METIS_HOME/work/shadows/` 维护隔离影子快照的 SVN + `rbt` / Review Board 驱动或富 Turn Diff 驱动）。
- **`ChannelPort` + 可选 `MemoryPort`**：`ChannelPort` 接通 Desktop / TUI / Mobile / IM 决策卡渲染、输入捕获与定时/外部事件；`MemoryPort`（`recall` / `emitLesson`）默认由内置 `LedgerMemoryDriver` 直查账本 FTS5 与 1-hop 图邻域，避免过早引入泛化记忆黑盒，同时保留无痛插拔独立记忆系统的扩展口。

### 3. 唯一 `metis work` 入口与 `1.85 KiB` 4 动词本地 MCP

- **唯一 CLI 入口**：Metis Work OS 作为 Metis 套件内置旗舰能力，**不分发独立 `work` 二进制**；唯一命令行入口收敛为 `apps/server/src/cli.ts` 暴露的 `metis work ...`——检测到活跃本地节点时自动走鉴权 `/api/metis/work/*` HTTP 路由，离线时回退委托 `@metis/work-core` 导出的零依赖纯函数 `runWorkCli` 直连 `$METIS_HOME/work/ledger.sqlite`。
- **极轻 4 动词本地 MCP**：`@metis/work-core` 提供纯 Node.js stdio 本地 MCP 服务，仅暴露 `work_query`、`work_mutate`、`work_recall`、`work_signal` 四个正交动词；完整 `{"tools":[...]}` 载荷控制在 **`1,890 B`（`1.85 KiB`）** 级别，只读角色（`qa` / `auditor`）机械裁除 `work_mutate` 后仅 **`1,328 B`（`1.30 KiB`）**（并由单测断言 `<= 2.5 KiB` 警戒线）。在 [ADR 0008](./0008-multi-engine-acp-runtime.md) 的 `12 KiB` 硬预算下净余超过 84% 空间给用户自定义 MCP 服务。

## 影响与门禁

- **静态隔离门禁（`verify:contract`）**：在 `scripts/verify-dsh-contract.ts` 新增 `scanWorkCoreIsolation()` 并接入 `pnpm run verify:contract`（纳入 `ci:checks`），从清单与源码双维度硬锁边界：
  1. `packages/work-core/package.json` 必须满足 `dependencies` / `peerDependencies` / `optionalDependencies` 全空（或省略），且严禁声明独立 `bin` 字段；
  2. `packages/work-core/src` 与 `packages/work-core/test` 下所有静态/动态 `import`、`export ... from`、`require` / `require.resolve` / `import.meta.resolve` 仅允许包内相对路径（`./`、`../` 且禁止越界逃逸出 `packages/work-core`）与 `node:*` 内置模块，任何 `@metis/*`、`@deepseek-ai/*`、`@agentclientprotocol/*` 或第三方依赖导入立即阻断 CI。
- **架构演进与可扩展性**：
  - 单机 `$METIS_HOME/work/` 单主权威起步，配合不可变 `events` 日志与内容寻址制品仓，天然支持未来多主机聚合与增量同步；
  - `WorkspacePort` 稳定契约使未来扩展 SVN + `rbt` 影子快照或高级 Turn Diff 驱动无需触碰微内核表结构与核心状态机；
  - 四域业务视图与模板（含 Learning FSRS、Life 弹性节律带、IM 轻审批）完全停留在用户态 Lens，保证微内核长期精简。
- **代价与约束**：
  - 宿主侧接线（DSH / ACP 驱动适配、`/api/metis/work/*` 路由、Desktop 玻璃箱 `WorkView`）须严格通过窄驱动口与 `@metis/protocol` 同构契约交互，不得绕过边界直接耦合微内核私有表；
  - 因微内核严禁引入第三方运行时依赖，SQLite WAL 并发锁治理、FTS5 短词回退及 Windows NTFS Junction 安全目录清理需在包内自包含维护并由确定性单测覆盖；
  - 既有的早期工作系统草案（[docs/work-system.md](../work-system.md)）已按本决策收敛更新；后续控制面重构、Schema v4、VCS 无关 `ExecutionLease` 租约扩展、自驱引擎与宏观/微观工作台的增量演进分别记录于 [ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md) 与 [ADR 0016](./0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)。
