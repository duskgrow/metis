# 多引擎 ACP 运行时与订阅额度调研

本文记录截至 **2026-12-23** 对 Google Gemini 订阅政策、Agent Client Protocol（ACP v1/v2 与 Quotas RFD）的调研结论，以及 Metis 当前已落地的外部智能体引擎接入架构与真机校准基线。架构权衡依据见 [ADR 0008](../decisions/0008-multi-engine-acp-runtime.md)；`agy acp` 细粒度工具宇宙、限制机制与 MCP 线协议约束见专题文档 [Antigravity（`agy acp`）能力基线、限制机制与 MCP 适配约束](./agy-acp-capabilities.md)。

---

## 1. 上游政策与三份额度池结论（2026-12-13 基线）

### 1.1 合规利用三份独立额度的路径

| 额度池 | 适用订阅 | 底层协议 | Metis 接入形态 | 数据条款 |
| :--- | :--- | :--- | :--- | :--- |
| **月度 Gemini API Credits** | AI Pro（$10/月） / AI Ultra（$40–$100/月） | 标准 Gemini REST API（`GEMINI_API_KEY`） | **原生 DSH Provider**（内置 `google` 与 Gemini 4 全系模型） | Paid API 条款，不用于训练 |
| **Antigravity 主周配额** | Free / Plus / Pro / Ultra / Gemini Enterprise | 官方 **`agy acp`**（JSON-RPC over stdio） | **Metis ACP 运行时 → `agy acp`（单进程多会话复用）** | 个人版可于设置关闭遥测；企业版默认不训练 |
| **AI Ultra 第三方试点月额度**（至 `2027-01-09`） | 仅个人 AI Ultra（7 家白名单工具） | 白名单官方 OAuth → Interactions API | **Metis ACP 运行时 → `opencode acp` / `openclaw acp`** | Unpaid 条款，仅建议非机密个人项目 |

### 1.2 Google Antigravity 合规红线与工程边界

- **条款 §6（2026-12-01 更新）**：违规仅暂停 Antigravity 权限且不连坐 Google 主账号；明确**允许**第三方 UI 通过 `agy acp` 包装原版 harness、将未修改 `agy` 作为工具/子代理调用及挂载 MCP；明确**禁止**提取 OAuth Token、将 Antigravity 改造为外部 Agent Loop 的纯模型代理（raw model proxy）以及多账号轮换/拼车。
- **默认 Agent 与自定义 `--agent` 边界**：历史上 `agy 1.5.17+` 曾对自定义 `--agent` 收取约 `4×` 配额倍率，官方已于 `2026-11-30` 在服务端回滚为正常 **`1.0×`**；Metis 当前默认仍运行原版默认 agent，以完整保留手动 `/compact` 与全部内置斜杠命令（自定义 `--agent` 保留自动压缩但仍受 `#1472` 影响缺失手动 `/compact`，详见 [agy-acp-capabilities.md](./agy-acp-capabilities.md)）。
- **MCP 懒加载与预算护栏（`12 KiB`）**：自 `agy 1.5.26+` 起，`session/new` 挂载的 `mcpServers` 默认按懒加载（`call_mcp_tool`）暴露，而热加载（`eagerMcpServers` / `antigravity/alwaysLoad`）工具与定制项共享 **20,000-token** 预算且超限会直接丢弃；`AGY_DRIVER` 保留 `12 KiB` 预算护栏防止热加载工具挤占上下文预算（完整 MCP 线协议约束见 [agy-acp-capabilities.md](./agy-acp-capabilities.md)）。
- **历史 `gemini-cli` OAuth 已停服**：`cloudcode-pa` 个人版已于 `2026-06-18` 停服，不再纳入支持范围。

---

## 2. ACP 协议现状结论

- **v1 与 v2 Preview 共存**：ACP v2 于 `2026-11-20` 进入 Preview（新增异步 `state_update`、`replay_complete`、`idempotencyKey`、基线 `subagent_update`，并移除 v1 Client `fs/*` / `terminal/*` 回调，统一通过 MCP 扩展工具）。当前 `claude-agent-acp` / `codex-acp` 已支持 v1+v2 双栈，`agy acp` / `opencode acp` / `openclaw acp` 主力为 v1。
- **Quotas & Limits RFD（2026-12-07）**：ACP 已在 unstable schema 标准化连接级 `quota/status`、`quota/status_update`、`QuotaPool` / `QuotaMeter` 快照与 `-32003 Quota exceeded` 错误码；Metis 内部额度结构直接与之对齐，协议普及后零改动切换。

---

## 3. 当前已落地架构

```mermaid
flowchart TD
    UI[Metis Desktop 原生界面\n模型选择器 · 会话流 · 审批卡 · 外部引擎折叠设置]
    IPC[Desktop 主进程 IPC\nmetis:acp:* 透传至目标节点]
    UI --> IPC

    IPC --> SRV[受管主机 Metis Server\n/api/metis/acp/* Owner 鉴权路由]
    SRV --> SVC[MetisAcpService\n$METIS_HOME/acp-engines.json]
    SVC --> RT[packages/acp-runtime\nv1/v2 双栈 · 自适应并发治理 · 空闲 LRU · 遥测]

    RT --> AGY[agy acp\n规范化工具签名共享进程池]
    RT --> OTHER[opencode / openclaw / codex-acp / claude-agent-acp / 自定义命令]
```

- **唯一隔离层（`packages/acp-runtime`）**：零额外第三方依赖实现双向 NDJSON JSON-RPC 2.0、v1/v2 宽容归一化、TTFT/工具耗时自测、`AcpSupervisor` 按引擎隔离的统一自适应并发治理器（主会话与子代理平等准入、默认 32 活跃上限乐观直通 + 审批/提问/委派等待挂起态让槽 + 上游 `429` AIMD 同波退避恢复）、空闲会话与多余空闲共享连接 LRU 回收以及 `AcpVendorPlugin` 厂商扩展插件（将 `agy` 侧车发现等厂商专有逻辑从通用服务剥离）；支持驱动声明的单进程多会话连接共享与按 `sessionId` 会话路由，未声明共享的引擎保持每会话独立进程；`scripts/verify-dsh-contract.ts` 强制禁止外部包导入 `@agentclientprotocol/*`。
- **受管主机服务（`packages/agent-server/src/acp-service.ts` & `engine-contract.ts`）**：
  - 抽象出协议无关的 `HostExternalEngineRuntime` SPI 与动态 `configOptions` 解析（按 `category` 适配不同引擎的 `thought_level` / `reasoning_effort` / `model` 配置项），并通过 `AgyRoleCompiler` 按规范化内置工具集签名（`metis-profile-<hash8>`）合并 `agy` 共享进程池，在 `GET /api/metis/acp/diagnostics` 中统一暴露内存与各引擎实时并发快照；
  - 配置持久化在 `$METIS_HOME/acp-engines.json`，共享外部 ACP 进程统一以 `$METIS_HOME/acp-cwd/` 空目录作为启动目录以防 `$HOME`/`/tmp` 泄漏进 `workspacePaths`；未启用外部引擎时零探测、零后台进程；
  - 流式事件归并持久化（`coalesceSessionEvents`）与 `resetRequired` 游标回退恢复：落盘与全量回放前自动合并相邻 token 块和同类工具更新，长对话多轮后仍完整保留历史；
  - 协议版本动态缓存：首次连接或首个会话自动试探 v2 并记住实际协商版本，后续会话直连已知版本避免重复冷启；
  - 防频控额度刷新：空闲期零轮询，仅在对话回合结束且距上次刷新超过 **5 分钟**时静默更新，手动刷新内置 **15 秒**冷却与并发去重。
- **Desktop 无感融合（`apps/desktop`）**：
  - 通过 `SessionRuntimeAdapter` / `SessionRuntimeRegistry` 与引擎无关的 `session-tree.ts` 统一内置运行时、ACP 引擎与后续原生 RPC 引擎（`codex`、`opencode`、`pi`）的归档/恢复/删除级联、子树忙态检测与模型切换边界；
  - 「设置 → 模型」底部默认折叠收纳「外部智能体引擎（订阅直连 / ACP）」，自定义路径收在卡片内「高级」折叠项；
  - 连接就绪后，模型目录自动融入现有 `ModelPicker` 与思考强度选择器；新会话首句乐观 0ms 上屏并异步拉起底层 ACP 会话，实时呈现流式思考/正文/工具调用、本地时区额度重置时间、上下文/缓存遥测、停止运行与底部审批卡。

---

## 4. `agy 1.5.30` 实机校准结论（2026-12-13，Linux x64）

- **v2→v1 降级重连行为**：向 `agy 1.5.30` 发 `protocolVersion: 2` 会降级返回 `protocolVersion: 1` 且因未传 v1 `clientCapabilities.auth.terminal: true` 导致 `authMethods` 丢失 `terminal-login`；`AcpClient.connectWithNegotiation` 已在检测到该降级时自动重开连接以 v1 握手恢复完整 `authMethods`。
- **只读零消耗探针**：
  - `agy usage --json` 返回官方结构化 `command.data.groups[].buckets[]`（含组名、模型范围说明、`remaining_fraction`、`window`、`reset_time`）；Google AI Plus（`g1-plus-tier`）仅含 `weekly` 周限桶，Pro/Ultra 新增窗口将自动按 `buckets[]` 呈现；
  - `agy models` 返回 Tab 分隔模型清单，按后缀归并为带 `low` / `medium` / `high` / `xhigh` 思考档位的模型条目。
- **会话元数据与精确计量**：
  - `session/new._meta.antigravity.tier` 返回 `{ id, name, upgradeUri }`；
  - `session/prompt` 返回体与末尾 `usage_update._meta.antigravity.turnUsage` 同步提供 `inputTokens`、`outputTokens`、`cachedReadTokens`、`cachedWriteTokens`、`thoughtTokens`、`totalTokens` 与 `1,048,576`（1M）上下文窗口；
  - 运行期间推送 `session_info_update`（自动标题）与 `available_commands_update`（含内置命令与 `~/.agents/skills/`）。
- **无资格账号边界（`ineligible`）**：未订阅或未满足资格的账号调用 `agy acp` `session/new` 仍会返回成功，仅在 `session/prompt` 正文输出 `⚠ Verification Required`，而 `agy usage` 报 `Eligibility check failed`；Metis 连接校验与事件归一化均已显式识别 `ineligible` 状态并提供切换账号 / 官方说明 / 改用 Google API Key 三条平级恢复动作。
- **时延与本地 MCP 基线**：`initialize` 约 `103ms`，挂载本地 stdio MCP 的 `session/new` 约 `1.35s`。

### 4.1 `agy 1.5.31` 单进程多会话补充校准（2026-12-16，Linux x64）

- 默认 `agy acp` 单 front 进程可在同一连接上承载多个 session：`session/new` 返回不同 `sessionId`，`session/update` 按 `sessionId` 路由，`session/list` / `session/close` 正常；默认模式不派生额外 worker。
- 显式 `--process-per-session` 会为每个 session 另起 `antigravity acp --worker`：front 进程约 `192MB`，每个 worker 约 `255MB`，即每会话约 `450MB` RSS；默认单进程承载两个 session 合计约 `260MB` RSS。
- 本次探针仅执行 `initialize` / `session/new` / `session/list` / `session/close`，未发送 `session/prompt`；并发回合隔离与恢复行为仍以实际对话校准为准。
- Metis `AGY_DRIVER` 已切换为默认 `agy acp` 并启用共享连接（`supportsSharedProcess`），按兼容启动配置复用单进程，最后一个会话关闭或空闲回收时终止进程。

### 4.2 `agy 1.6.2` 能力基线与自维护回归（2026-12-23，Linux x64）

- `AGY_DRIVER` 推荐版本与已验证基线已提升至 `1.6.2`，共享进程启动目录固定至 `$METIS_HOME/acp-cwd/`，并补齐 `session/resume` 的 MCP 重挂与 ACP v2 `type: 'stdio'` 兼容。
- 完整的 82 项工具作用域分层、`--agent` / `PreToolUse` 能力限制与 `$METIS_HOME` 零污染隔离、MCP 线协议（`server/discover`、`call_mcp_tool`、`mcp_<server>_<tool>`、10 KiB 输出落盘悬崖）以及升级回归流程统一收口于专题文档 [Antigravity（`agy acp`）能力基线、限制机制与 MCP 适配约束](./agy-acp-capabilities.md)。
- 配套版本化协议基线 [agy-1.6.2.json](../../packages/acp-runtime/test/fixtures/agy-1.6.2.json) 与零配额自检命令 `pnpm run probe:agy`（支持 `--live` 最小配额复测与 `--strict` 漂移门禁），用于在新版 `agy` 发布后快速校验协议与能力漂移。

---

## 5. 后续可选演进边界（当前阶段不含）

- 跨引擎角色 Profile 与轻量 `metis-orchestrator` MCP 子任务委派（含最大递归深度与 Git Worktree 写隔离）；
- 将 `Work` 与未来 `Memory` 内核以轻量本地 MCP（总 schema `< 12KB`）挂接至全部引擎；
- 在 `AcpSupervisor` 已预留的 `sandboxWrapper` 钩子上补齐各平台 OS 级子进程沙箱实现（Linux `bubblewrap`/Landlock、macOS `sandbox-exec`、Windows 隔离作业）。
