# Super-Agent 与多角色编排范式调研（DSH Super-Agent × Oh My OpenAgent）

> **调研日期**：2026-12-24
> **关联架构决策**：[ADR 0012（Metis Work OS 微内核架构）](../decisions/0012-metis-work-os-kernel.md) · [ADR 0013（三层角色编排、动态 Prompt 编译与增量覆写）](../decisions/0013-three-tier-role-orchestration-and-incremental-overrides.md)
> **文档边界**：本文沉淀 Metis 推进 Work OS 与声明式角色（Profile）体系时，对上游 DeepSeek Harness Super-Agent 原型与 `oh-my-openagent`（OmO）多代理编排范式的调研结论及融合原则；具体系统架构与实现契约以 [ADR 0013](../decisions/0013-three-tier-role-orchestration-and-incremental-overrides.md) 为唯一权威源。

---

## 1. 背景：单层角色配置为何在真实工作流中失效

Metis 在前期已落地声明式角色规格（`MetisRoleSpec`）、四态细粒度权限引擎、跨引擎委派（`agent_spawn` / `agent_send`）与 Work OS 微内核（`packages/work-core`）。但在实际高强度使用中，单靠静态角色描述与工具白名单暴露出四类结构性短板：

1. **角色边界漂移**：静态 6–10 行提示词缺少强身份负边界（“我绝对不是谁、越界请求必须交谁”）与运行时自知（模型不知道自身沙箱、剩余委派深度与被裁剪工具），导致只读或规划角色反复试探越界动作，主控角色也不清楚“何时亲自动手 vs 何时委派”。
2. **调度失明与配置漂移**：父角色的系统提示词与 `agent_spawn` Schema 不包含实时可用角色目录及其能力、成本、交互模式与适用场景；一旦用户调整委派列表或新增自定义专员（如生图专员），父角色完全无法感知。
3. **跨任务调度与单任务编排混为一谈**：Work OS 顶层协调角色既缺乏真正的任务派发纵深，又与单会话默认编码角色在命名与定位上互相抢位。
4. **全量覆写锁死内置演进**：用户仅为内置角色配置模型或思考强度时，整份内置提示词与规则被拷贝冻结为本地静态副本，导致后续角色边界与调度能力优化无法自动生效。

---

## 2. DeepSeek Harness Super-Agent 调研（`dsh-superagent-prototype`）

DeepSeek Harness 团队发布的研究原型 `deepseek-ai/dsh-superagent-prototype` 及设计论文 *《Exploring Super-agent Design: Towards a More Autonomous Agent System》*，针对的是多智能体并发推进中的**宏观控制面问题**。

### 2.1 第一性原理：人类注意力才是最终瓶颈

- 当底层模型已具备独立完成单个隔离工程任务的能力后，限制产出吞吐的不再是单模型智力，而是**人类操作者的注意力带宽**——人在同一时间最多跟踪 **3–5 个活跃对话会话**，超过即发生上下文切换崩塌。
- 核心设计信条：**“消耗最少的人类注意力，交付最大的有效产出（take as little human attention as possible, and give as much value as possible）”**。

### 2.2 四大结构性机制

| 机制 | 核心做法 | 对 Metis Work OS 的直接启发 |
| :--- | :--- | :--- |
| **控制面与执行面彻底分离（Router vs Workers）** | 常驻顶层 **Router** 面向人类与外部事件源，负责入库评估、分诊与跨任务统筹，**绝不自己写代码或陷进具体调试细节**；每个获批任务在独立上下文与隔离工作区中拉起执行单元并发推进。 | Metis 顶层 Work 幕僚（`chief`）必须机械剥离代码写权与终端执行，但必须拥有向规划层（`planner`）与交付层（`orchestrator`）派发并保留下游 1 层协作深度的纵深能力，绝不能降级为“只能记笔记的只读聊天窗”。 |
| **明确授权契约（Mandate）** | 评估通过后生成带明确范围、授权强度与策略版本的 Ticket/Mandate；执行单元严格在 Mandate 边界内作业，遇越界或策略变更即触发停机与回流（`handback`）。 | 直接对应 Metis Work OS 的 `Work`（`livingSpec` + `acceptance` + 锚点）与 6 段式委派简报；Work 上下文必须真实注入执行会话的 Prompt Stack Layer 3，而非停留在空闲字段。 |
| **注意力预算（Attention Budget）** | 后台执行保持静默，不以过程碎语刷屏；**仅在三类状态消耗人类注意力**：需人类拍板（`Awaiting answer`）、成果就绪可验收（`Awaiting review`）、不可自愈阻塞（`Blocked / Failed`）。 | 结合 [ADR 0012](../decisions/0012-metis-work-os-kernel.md) 的 L0–L3 注意力防火墙与玻璃箱决策卡，在顶层幕僚提示词中硬编码静默推进与高信号聚合汇报纪律。 |
| **线程直通与越界回流（Pass-through & Handback）** | 人类对已交付成果的后续反馈直接路由回原执行上下文，避免重复铺垫背景；执行器遇到超出 Mandate 的需求则主动交回顶层重评估。 | 与 Work OS 的 `subscriptions` 线程直通及 `work_mutate(op=handback)` 天然契合，需在角色提示词中明确各自的交接出口。 |

---

## 3. `oh-my-openagent`（OmO）多角色编排范式调研

`code-yeongyu/oh-my-openagent`（原 `oh-my-opencode`）针对的是**单个复杂任务内部的微观执行编排问题**，其核心实践是将多模型、多角色协作工程化为可测试、可组合的代码管道。

### 3.1 四项关键工程实践

1. **Prompt Engineering as Code（动态编译替代静态长文）**：
   - 通过 `dynamic-agent-prompt-builder` 在运行时根据实际生效的角色与配置动态拼装系统提示词（如 `buildDelegationTable`、`buildToolSelectionTable`、`buildKeyTriggersSection`）。
   - 核心收益：**提示词与真实运行配置单一真相源同步**——禁用或新增角色时，编排者的决策矩阵自动更新，绝不引用不存在的幽灵角色，也绝不遗漏新注册的自定义专员。
2. **声明式自描述元数据（`AgentPromptMetadata`）**：
   - 每个角色显式声明 `category`（角色类别）、`cost`（成本档位）、`triggers`（触发条件）、`useWhen`（何时委派）与 `avoidWhen`（何时禁止委派），使主控编排者具备清晰的路由判据，且符合开闭原则。
3. **强身份负边界（Hard Identity Framing）+ 意图门控（Intent Gate）**：
   - 对非执行角色采用明确且不容妥协的“IS / IS NOT”身份声明（例如规划角色 `Prometheus` 显式声明 *“YOU ARE A PLANNER. YOU ARE NOT AN IMPLEMENTER.”*，协调角色 `Atlas` 禁止直接改源码），防止模型因讨好用户而顺手越界改代码。
   - 主控编排角色（`Sisyphus`）在动手前先走 **Intent Gate** 判别意图（单点直接修改 vs 并行只读侦察 vs 架构规划 vs 多模块并行实施 vs 独立对抗审查），并按结构化契约（目标 / 期望产物 / 工具与范围边界 / 必须遵守 / 禁止事项 / 上下文）下发委派。
4. **Prompt–Tool–Hook 三层同源拦截与纠偏**：
   - 仅靠软提示不足以防止越界，须与工具面裁剪及 PreToolUse Hook（如 `prometheus-md-only`）三层对齐；当 Hook 拦截越界调用时，返回清晰可执行的纠偏理由，引导模型立即回到本职轨道。
   - 配置覆写采用**增量覆盖模型**（用户仅覆盖模型、推理档位、追加提示等局部配置），不破坏内置基础提示词的持续迭代。

---

## 4. 两套范式的正交融合：Metis 三层角色金字塔

DSH Super-Agent 与 `oh-my-openagent` 并非竞争关系，而是**上下正交的两层互补架构**：

| 层次 | 范式来源 | 负责范围 | Metis 规范角色 |
| :--- | :--- | :--- | :--- |
| **第 1 层：跨任务控制面** | DSH Super-Agent | 跨项目、跨会话目标收口、Work 账本治理、Mandate 签发、注意力防火墙 | **`chief`**（工作幕僚，CoPilotDock 全局/空间幕僚入口） |
| **第 2 层：单任务负责层** | `oh-my-openagent` 主控/规划层 | 单一任务或对话的端到端编排交付（`Sisyphus`）或战略规划（`Prometheus`） | **`orchestrator`**（任务编排，默认角色）、**`planner`**（架构规划） |
| **第 3 层：高纯度叶子专员** | `oh-my-openagent` 专员层 + Metis 跨引擎专员 | 只读侦察、契约内单目标实现、单轮对抗审查及用户自定义跨引擎能力 | **`explorer`**、**`worker`**、**`reviewer`** 及用户自定义专员（如 `image-gen`） |

核心落地约束（详见 [ADR 0013](../decisions/0013-three-tier-role-orchestration-and-incremental-overrides.md)）：
- **开箱即用**：内置 6 角色保持引擎中立、权限与委派拓扑默认可直接运转，用户常规只需通过**增量覆写**指定各角色的偏好模型与思考强度（`effort`）。
- **预算与隔离守恒**：动态调度表与工具 schema 严格遵守宿主 `12 KiB` MCP 预算与 `agy` `10 KiB` 工具输出落盘悬崖，且坚持单状态根 `$METIS_HOME`（[ADR 0006](../decisions/0006-single-state-root-metis-home.md)）。
