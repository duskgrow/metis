# 0008. 以平级 ACP 运行时与统一宿主基础设施接入外部智能体引擎

- 状态：已接受
- 日期：2026-12-13

## 背景

Metis 以单一多主机工作台统一管理多台个人设备上的开发会话（[ADR 0002](./0002-compose-upstream-runtime-without-forking.md)、[ADR 0004](./0004-progressive-desktop-shell-evolution.md)）。随着个人用户同时持有多种厂商订阅与 API 额度（例如 Google AI Pro / Ultra 的 Antigravity 配额、官方第三方试点配额与月度 Gemini API Credits，以及未来的 Codex、Claude Code 等），如果 Metis 仅支持直连 API Key 的单引擎模式，会面临两难：

1. **合规与配额现实**：主流厂商（包括 Google Antigravity 2026-12-01 新条款 §6）明确禁止提取消费级订阅 OAuth 凭证供第三方复用，也禁止将官方 CLI 剥离为外部 Agent Loop 的“纯模型代理（raw model proxy）”；但明确允许通过标准 **Agent Client Protocol（ACP）** 将未修改的官方智能体接入第三方界面，并允许跨智能体将其作为子代理调用。
2. **原生体验与 1+1 > 2 诉求**：如果仅做一个简陋的 ACP 转发壳，用户会丢失原 Agent 的模型/思考档位、斜杠命令、流式 Diff 与审批体验，且无法复用 Metis 自己的多机审批、跨会话 Work 任务、统一记忆、统一沙箱与跨引擎编排能力。
3. **发行体量与上游漂移风险**：Metis 发行包保持轻量自包含（[ADR 0007](./0007-distribution-and-isolated-bootstrapping.md)），不应捆绑第三方 CLI 二进制；同时 ACP 正处于 v1 向 v2 过渡期，各家外部 CLI 发版频繁，必须把协议漂移隔离在可控边界内。

## 决策

### 1. 在 `Metis Server` 侧建立与 DSH 平级的 ACP 会话运行时，而非伪装为 `LlmAdapter`

- 不将 `agy acp`、`opencode acp` 等外部引擎塞入 `@deepseek-ai/dsh-llm` 的 `LlmAdapter` 充当纯模型代理，避免触碰厂商条款红线、自定义 `--agent` 额度倍率放大与历史重放风控。
- 在 `Metis Server` 侧引入与 DSH 平级的会话运行时（独立包 `packages/acp-runtime`）：
  - **内置运行时（DSH）**：继续承载所有标准 API Key / 订阅 API Credits 直连模型与完整 DSH 进程内插件生态；
  - **外部引擎运行时（ACP）**：以子进程方式托管用户本机已安装的外部 ACP Agent（内置 `agy`、`opencode`、`openclaw`、`codex-acp`、`claude-agent-acp` 及任意自定义 ACP 命令）。
- 两种运行时向上统一投射为同一套 Metis 会话状态、流式块、权限审批、问答表单与工作区 Diff 契约，保证 Desktop、TUI 与 Mobile 拥有完全一致的原生界面与交互体验。

### 2. 延续 ADR 0002 隔离边界，实行「核心通用协议 + 薄引擎驱动 + v1/v2 双栈协商」

- **唯一协议隔离层**：所有 ACP 协议实现（及未来可能引入的 `@agentclientprotocol/*` 依赖）与厂商私有字段处理严格收口在 `packages/acp-runtime`，禁止跨边界泄露到 `packages/client-core` 或各应用层（已纳入 `verify:contract` 静态扫描）。
- **v1/v2 双栈与动态协商缓存**：Metis 内部事件模型对齐更现代的 ACP v2 语义（独立 `messageId`、显式 `state_update`、子会话树），连接器同时兼容 `protocolVersion: 1` 与 `2`，首次探测后缓存实际协商版本供后续会话直连（当 v1 引擎降级丢失 `terminal` 登录能力时自动干净重连为 v1），并按 `initialize` 协商的 `capabilities` 动态裁剪界面入口；对未知字段与未知事件一律宽容忽略。
- **薄引擎 Driver 与分级降级**：将进程生命周期、并发闸门、空闲回收与事件归一化沉淀为通用 ACP Core；各家引擎仅维护极薄的声明式 Driver（启动参数、最低推荐版本提示、只读模型/额度探针）。所有能力按 **P0 核心对话 / P1 能力增强 / P2 观测探针** 分级，P2 失效只降级隐藏指标，绝不阻塞主会话。

### 3. 将共享基础设施上移/外置到协议与 OS 边界，实现跨引擎 1+1 > 2

- **共享能力（Work / Memory / 跨引擎 Profile 委派）走「轻量本地 MCP + Pre/Post-Turn 边界」**：
  - 将共享扩展能力统一暴露为极简本地 MCP Server，严格控制总工具 schema 预算（`< 12KB`），避免触发部分 ACP 引擎的 eager 工具截断；
  - 自动召回与自动沉淀不依赖各家私有 Hook，而是由 Metis 宿主在每轮请求前与回合结束后统一驱动；
  - 跨模型/跨引擎子调用通过委派完整子任务实现，严格符合厂商对“作为工具或子代理调用”的合规边界。
- **统一沙箱下沉至 OS 进程启动边界**：Metis 维护单一策略声明，DSH 映射至内置 `ctx.sandboxPolicy`，ACP 子进程则在 `Metis Server` `spawn` 时通过可插拔的 OS 沙箱包装器启动，并自动剥离外部 Agent 内部的 `--sandbox` 参数以避免嵌套沙箱冲突。
- **统一观测与订阅额度模型**：遥测与订阅额度数据结构直接对齐 ACP `Quotas & Limits` RFD（`QuotaPool` / `QuotaMeter`），采用「客户端自测延迟/耗时 + ACP 协议标准字段 + 带冷却门禁的合规只读 CLI 探针」三层采集，空闲期零轮询，严禁读取或复用外部 CLI 的私有 OAuth Token 自行调用厂商内部接口。

### 4. 不捆绑第三方二进制，对未启用用户 100% 无感

- Metis 发行包不内置任何外部 Agent CLI，仅在受管主机 `$METIS_HOME/acp-engines.json` 保存用户显式启用的引擎配置（按节点独立管理）。
- 未启用任何外部引擎时，常驻外框、侧栏、底栏与模型选择器保持零露出、零后台子进程；仅在用户主动展开统一设置页的「外部智能体引擎」折叠入口后，才按需探测本机/远程主机环境，为已安装用户提供一键连接与官方登录态复用，为无资格或未安装用户提供诚实提示与渐进引导。

## 影响

- **正面影响**：Metis 在不破坏 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md) 与 [ADR 0007](./0007-distribution-and-isolated-bootstrapping.md) 的前提下，支持与 DSH 平级接入外部订阅智能体引擎，用户可以合规复用本地官方 CLI 订阅额度并享有统一原生界面、多主机路由与低频额度观测。
- **代价与约束**：`Metis Server` 需要承担额外的外部子进程生命周期管理（并发闸门、空闲回收、异常退出清理）与双轨事件归一化维护；部分原厂桌面壳独有视图及 DSH 细粒度内部 Hook 不会穿透到 ACP 会话。

## 参考调研

- 上游政策、ACP v1/v2 协议结论与 `agy 1.5.30` 实机校准基线详见 [多引擎 ACP 运行时与订阅额度调研](../research/acp-multi-engine.md)。
