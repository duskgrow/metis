# 0011. 统一宿主运行时契约、跨引擎斜杠命令与引擎无关事件流

- 状态：已接受
- 日期：2026-12-18

## 背景

在 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md) 与 [ADR 0008](./0008-multi-engine-acp-runtime.md) 确立「内置 DSH + 平级外部 ACP」双轨运行格局之后，产品功能开始在审批模式、斜杠命令、模型/推理配置、会话生命周期（创建、发消息、取消、归档、恢复、删除）以及实时事件流五个方向持续扩展。如果继续沿用按功能零散打补丁的方式，会出现四类结构性问题：

1. **三端分支爆炸与语义漂移**：Desktop、TUI 与 Mobile 各自在前端或主进程维护 `if (isAcp)` 分支，审批模式、模型切换、归档恢复和事件解析极易出现跨端不一致。
2. **命令所有权模糊**：不同底层引擎对 `/plan`、`/permission`、`/compact`、`/status`、`/model` 的定义与行为各异，且部分引擎缺乏命令校验，未知斜杠命令一旦透传会误当作普通提示词发给模型。
3. **冷会话误唤醒与状态越权**：会话列表、只读回看与命令补全若直接触发底层会话恢复，会在浏览历史时意外唤醒大批 DSH 冷会话或破坏归档/子代理只读边界。
4. **新引擎接入成本线性放大**：未来接入原生 RPC 引擎（如 `pi --mode rpc`、`codex app-server`）时，若无统一服务端 SPI 与引擎无关事件信封，每增一个引擎都要同步修改所有客户端。

## 决策

建立「**共享协议层 → 跨端客户端核心 → 服务端统一宿主网关**」三层统一架构，作为 Metis 全部跨引擎与多端功能的权威契约基线。

### 1. 共享协议层（`packages/protocol/src/runtime.ts`）

- 在 `packages/protocol/src/runtime.ts` 定义零 Node.js 依赖的运行时契约，并通过子路径 `@metis/protocol/runtime` 导出，供服务端、Electron 主进程、浏览器渲染层、TUI 与 Mobile 同构复用。
- **23 条统一路由 SSOT (`METIS_RUNTIME_ROUTES`)**：
  - 引擎、认证、配额、MCP 目录与命令：`GET /api/metis/runtime/engines`（附带 `HostEngineCapabilities`、缓存 `HostEngineAuthStatus` 以及 `maxMcpSchemaBytes` / `defaultMcpServerNames`）、`GET/POST /api/metis/runtime/quotas`（`GET` 严格只读缓存不阻塞，`POST` 冷却保护刷新，响应带 `Cache-Control: no-store`）、`GET/POST /api/metis/runtime/mcp`（`GET` 返回经严格脱敏的宿主 MCP 服务目录 `HostMcpCatalogResponse` / `HostMcpServerSummary` 与各引擎估算体积上限及默认绑定名单，绝不泄露 `env` / `headers` / `command` / `args` / `url` 或密钥；`POST` 校验引擎预算上限并持久化默认服务名至 `$METIS_HOME/acp-engines.json`，均附带 `Cache-Control: no-store`）、`GET /api/metis/runtime/auth/status`、`POST /api/metis/runtime/auth/login`、`POST /api/metis/runtime/auth/logout`、`GET/POST/DELETE /api/metis/runtime/auth/terminal`（统一引擎登录态查询、代理/终端双模登录、受控终端增量轮询/stdin 写入/取消与退出登录，全部附带 `Cache-Control: no-store` 并剥离 `authMethods[].env` 机密）、`GET /api/metis/commands`、`POST /api/metis/commands/execute`；
  - 会话生命周期、控制、分叉/回退、审批、问答与附件：`GET/POST /api/metis/sessions`（创建支持 `additionalDirectories` 与 `mcpServerNames`——未传继承引擎默认、`[]` 显式不挂载、非空在宿主侧经 `HostMcpCatalogProvider` 内存解析真实密钥并在开启/分叉/空闲回收后拉起前通过 `validateMcpBudget` 校验预算；落盘仅保存目录与服务名，绝不落盘任何密钥）、`POST /api/metis/sessions/prompt`、`POST /api/metis/sessions/cancel`、`POST /api/metis/sessions/config`（支持 `model` / `reasoningEffort` 以及泛型 `select` / `boolean` 配置项）、`POST /api/metis/sessions/permission-mode`、`POST /api/metis/sessions/permission`、`POST /api/metis/sessions/question`（统一问答与 ACP `elicitation` 回复，含 `accept` / `decline` / `cancel` 与密码字段脱敏落盘）、`GET /api/metis/sessions/attachment`、`POST /api/metis/sessions/archive`、`POST /api/metis/sessions/restore`、`POST /api/metis/sessions/delete`、`POST /api/metis/sessions/fork`（统一 DSH `atSeq` 与 ACP `cursorId`/头部无损分叉，ACP 仅共享进程驱动传递 `newSessionKey`、隔离驱动按需通过 `session/resume` 懒拉起，并附带 `Cache-Control: no-store`）、`POST /api/metis/sessions/rewind`（统一检查点原地回退，按 `cursorId`/`messageId` 截断历史、清空 `plan`/待处理交互、递进 `compactedUpToSeq` 与 `historyRevision` 水位驱动陈旧客户端以 `truncated: true` 无循环重建，不支持时返回 `{ ok: false, supported: false }`）；
  - 统一事件流：`GET /api/metis/sessions/events`（支持 `sinceSeq` / `limit` 增量游标查询、`waitMs` 长轮询等待（服务端上限钳制为 25 秒）、`includeMeta=0` 与 `metaVersion` 元数据版本指纹裁剪、`lastSeq` / `hasMore` / `truncated` 信号，并按需附带待审批摘要、计划 `plan`、配置选项 `configOptions`、待回复问答 `pendingQuestions`、用量与轮次遥测 `usage` / `lastTelemetry` / `turnTelemetry`、子代理元数据、会话摘要、能力标志 `capabilities` 与引擎配额/登录态快照 `quota` / `authStatus`）。
- **核心领域类型 SSOT**：统一定义权限模式 `HOST_PERMISSION_MODES`（`plan` / `default` / `auto-edit` / `full-access`）、审批决定 `HOST_PERMISSION_DECISIONS`（`allow_once` / `allow_session` / `reject` / `cancel`）、引擎协议标识 `HOST_ENGINE_PROTOCOLS`（`dsh` / `acp` / `rpc`）、细粒度引擎与运行时能力声明 `HostEngineCapabilities` / `HostRuntimeCapabilities`（含 `supportsFork` / `supportsRewind` / `supportsCursorFork` / `rewindsFiles` / `supportsAuthStatus` / `supportsLogout` / `supportsSessionOptions` / `supportsAdditionalDirectories` / `supportsStdioMcp` / `supportsHttpMcp` 以及 `imageInput` / `fileUpload` 多模态能力标志）、脱敏宿主 MCP 目录与引擎默认绑定契约（`HOST_MCP_TRANSPORTS`、`HostMcpServerSummary`、`HostEngineMcpBudgetState`、`HostMcpCatalogResponse`、`HostEngineMcpDefaultsRequest`、`HostEngineMcpDefaultsResponse`）、引擎认证与受控登录终端契约（`HOST_ENGINE_AUTH_STATES`、`HostEngineAuthMethod`、`HostEngineAuthAccount`、`HostEngineAuthStatus`、`HOST_AUTH_TERMINAL_STATES`、`HostAuthTerminalSnapshot` 及请求/响应信封）、多模态附件与读取契约（`MetisPromptAttachment` / `MetisPromptResourceLink` / `MetisMessageAttachment` / `HostSessionAttachmentRequest`）、Provider 中立配额契约（`ProviderQuotaSnapshot`、`QuotaPool`、`QuotaMeter`、`HostQuotasResponse`、`HostQuotaRefreshRequest`）、会话用量与轮次遥测契约（`MetisSessionUsage`、`MetisTurnTelemetry`、`HostSessionUsageSummary`、`HostSessionTelemetrySummary`）、会话配置项与计划/问答契约（`HostSessionConfigOption`、`MetisPlanSnapshot`、`HostPendingQuestion`、`sanitizeExternalElicitationUrl`）、分叉与回退契约（`HostSessionForkRequest` / `HostSessionForkResponse` / `HostSessionRewindRequest` / `HostSessionRewindResponse`）、通知级别与压缩状态枚举（`METIS_NOTICE_SEVERITIES`、`METIS_COMPACTION_STATUSES`）、丰富化会话摘要 `HostSessionSummary`（含 Worktree 元数据、附加参考目录 `additionalDirectories`、脱敏已挂载 MCP 服务名 `mcpServerNames`、待审批摘要 `HostPendingPermissionSummary`、子代理谱系与计时 `HostSubagentChildSummary` / `HostSubagentTimingSummary`，以及分叉谱系与检查点字段 `forkedFromSessionId` / `forkedAtSeq` / `forkedAtCursorId` / `latestCursorId`）、斜杠命令描述符与执行结果（`SlashCommandDescriptor`、`SlashCommandExecuteResult`、`parseSlashCommandLine`）。
- **20 类引擎无关统一事件信封 (`MetisSessionEvent`)**：统一覆盖 `user_message`、`assistant_delta`、`assistant_message`、`thinking_delta`、`tool_call`、`permission_request`、`permission_resolved`、`question_request`、`question_resolved`、`command_receipt`、`available_commands`、`state_change`（含 `configOptions`）、`usage`（含缓存读写 Token、思考 Token、USD/币种费用及吞吐/首字/耗时遥测）、`turn_complete`、`system_notice`（含 `severity`、`title`、`code`、经校验的 `actionUrl` 及子代理通知角色）、`compaction_update`（含 `status`、`beforeTokens`、`afterTokens`、`summary`、`errorMessage`）、`quota_update`、`plan_update`、`subagent`（`MetisSubagentEvent`）与 `cursor_update`（`MetisCursorUpdateEvent`，携带 `cursorId`、可选 `messageId` 与 `turnIndex` 供各端将检查点绑定至对应消息），所有事件均携带单调递增 `seq`、`sessionId`、`protocol` 与 `timestampMs`。

### 2. 跨端客户端核心（`packages/client-core`）

- **`runtime-client.ts` (`createMetisRuntimeClient`)**：无 UI 框架依赖的统一客户端，面向任意注入的 `RuntimeJsonTransport` 封装 23 条路由的参数校验、错误检测与响应归一化（含 `getQuotas` / `refreshQuotas`、`getMcpCatalog` / `setEngineMcpDefaults`、`getEngineAuthStatus` / `authenticateEngine` / `logoutEngine` / `pollAuthTerminal` / `writeAuthTerminal` / `cancelAuthTerminal`、`forkSession` / `rewindSession`、`setSessionConfig`、`respondPermission`、`replyQuestion`、`getSessionAttachment` 及丰富化会话摘要与事件响应）。
- **`quota-selectors.ts` (`@metis/client-core/quota-selectors`)**：无 UI 框架依赖的配额模型匹配与分级选择器（精确模型名 → 模型家族 → 最紧张池 → 首池兜底），供 Desktop、TUI 与 Mobile 同构复用。
- **`config-options.ts` (`@metis/client-core/config-options`)**：无 UI 框架依赖的浏览器安全子路径，统一将 `HostSessionConfigOption[]` 切分为标准工具栏项（`mode` / `model` / `effort`）与扩展项（`extra`），并计算偏离默认值的计数供各端展示徽标与重置。
- **`mcp-budget.ts` (`@metis/client-core/mcp-budget`)**：无 UI 框架依赖的浏览器安全子路径，提供 `evaluateMcpBudget`、`wouldExceedMcpBudget`、`isMcpTransportSupportedByEngine` 与 `formatBytesKb`（未加载工具时返回「未知大小」，绝不捏造 `0 KB`），供各端同构渲染引擎 MCP 预算计量与勾选守卫。
- **`runtime-event-feed.ts` (`createSessionEventFeed` & `reduceMetisSessionEvents`)**：
  - `createSessionEventFeed` 封装游标推进、长轮询（`waitMs`）与元数据裁剪（`includeMeta=0` / `metaVersion`）、同批复合去重（含 `tool_call`、`quota_update`、`subagent`）、截断重置（`truncated: true`）、并发 `pollOnce()` 合并、可注入定时器、`onError` 非中断回调与指数退避恢复，以及 `stop()` / `resetCursor()` 代际失效保护（确保停止后在途请求不会再触发回调或污染游标）；
  - `reduceMetisSessionEvents` 提供纯不可变状态归约器，将 `MetisSessionEvent` 序列直接折叠为 `MetisSessionSnapshot`，供 TUI、Mobile 与无头测试直接消费；Desktop 渲染层通过 `apps/desktop/renderer/bridge/runtime-events.ts` 与 `electron-acp.ts`（`createAcpSessionPoller`）直接消费同一事件信封并按 `seq` 幂等合并至 `DesktopSnapshot`。

### 3. 服务端统一宿主网关（`packages/agent-server`）

- **`host-runtime.ts` (`HostEngineRuntime` SPI + `MetisHostRuntime`)**：
  - 定义引擎无关的服务端 SPI `HostEngineRuntime`，覆盖引擎描述、会话枚举与只读摘要、全生命周期控制、配置与权限模式切换、审批响应（`respondPermission`）、附件读取（`getSessionAttachment`）、原生命令发现与执行以及统一事件查询；
  - `MetisHostRuntime` 作为平台策略中枢平级托管 `DshEngineRuntime` 与 `AcpEngineRuntime`，并共享进程内事件唤醒总线 `SessionEventBus`（`packages/agent-server/src/session-event-bus.ts`）驱动长轮询即时唤醒、短窗口微批合并及客户端断连 `AbortSignal` 释放；
  - `DshEngineRuntime` 严格遵守 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md)，仅通过结构化上下文契约访问宿主服务，零 `@deepseek-ai/dsh*` 越界导入；对已归档/子代理会话执行被动守卫而不唤醒冷会话，且 DSH 实时审批继续由 WebSocket waterfall 处理（`POST /api/metis/sessions/permission` 对 DSH 返回 `501 UNSUPPORTED_OPERATION` 以避免与实时审批通道冲突）；
  - `createHostRuntimeFetchHandler` 在 `packages/agent-server/src/index.ts` 中挂载全部 23 条统一路由于已鉴权的节点连接层，强制请求体上限（20 MiB，兼容多模态附件载荷）、附件 ID 路径穿越校验与结构化错误码映射（`BAD_REQUEST`、`SESSION_NOT_FOUND`、`SESSION_ARCHIVED`、`SESSION_BUSY`、`ENGINE_NOT_FOUND`、`ENGINE_BUSY`、`ENGINE_DISABLED`、`AUTH_METHOD_NOT_FOUND`、`AUTH_TERMINAL_NOT_FOUND`、`AUTH_TERMINAL_NOT_RUNNING`、`AUTH_TERMINAL_LIMIT`、`ATTACHMENT_NOT_FOUND`、`SUBAGENT_READ_ONLY`、`SUBAGENT_NOT_CANCELLABLE`、`UNSUPPORTED_OPERATION`、`CWD_MISSING` 等）。
- **`mcp-catalog.ts` (`HostMcpCatalogProvider`)**：遵守 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md) 通过结构化宿主上下文读取已配置的 MCP 服务列表与真实工具 schema 字节估算（工具未加载时保持 `undefined`，不捏造 `0`）；对外仅输出白名单脱敏 `HostMcpServerSummary`，仅在服务端开启、分叉与空闲回收后拉起（`ensureSessionLive`）ACP 会话时按服务名在内存中解析真实 `command`/`args`/`env`/`url`/`headers` 并静默跳过已在宿主删除或禁用的服务，再经传输能力过滤与 `validateMcpBudget` 校验后传递给子进程；`$METIS_HOME/acp-engines.json` 与 `$METIS_HOME/acp-sessions/<id>.json` 仅持久化服务名与 `additionalDirectories`，绝不落盘任何密钥。
- **`auth-terminal-manager.ts` (`AuthTerminalManager`)**：在宿主侧统一管理 `AuthMethodTerminal` 受控交互登录子进程（本地与远端节点同构，不依赖 DSH 会话）：通过 `resolveTerminalAuthLaunchSpec` 剥离危险环境变量并以 `shell: false` 启动，提供 64 KiB UTF-8 码点安全循环缓冲与单调 `outputSeq` 增量轮询、stdin 写入上限（4096 字符且绝不落盘或打印日志）、5 分钟超时自动终止、并发会话上限、`SIGTERM → SIGKILL` 兜底回收以及退出码 0 后的单飞登录态/配额刷新；`logoutEngine` 对存在活跃会话的引擎返回 `409 ENGINE_BUSY`，空闲退出后自动清空旧配额缓存并通知会话，禁用引擎严禁拉起子进程。
- **`host-runtime-events.ts`**：提供 `normalizeDshEventsToMetis` 与 `normalizeAcpEventsToMetis`，在服务端将 DSH 会话日志与 ACP 事件信封（含 `subagent`、`session_message` 子代理角色与全量遥测字段）归一化为 `MetisSessionEvent`，保障单调 `seq`、同 `seq` 分页不撕裂、增量游标语义一致以及异常载荷容错。

### 4. 平台所有权与边界规则

- **平台掌控审批与核心斜杠命令**：Metis 平台层持有 4 种权限模式与 5 个跨引擎核心命令（`/plan`、`/permission`、`/compact`、`/status`、`/model` 及其别名）并排在命令列表首位、遮蔽底层同名命令。`/model` 在内置 DSH 按首个 `/` 解析 `[provider/]model`，在 ACP 保留模型标识自身包含的斜杠（如 `anthropic/claude-3-7-sonnet`），并通过 `statePatch.provider` 消除客户端二次猜测切分。
- **引擎原生命令与技能动态发现**：各引擎的原生命令与技能（`source: 'engine' | 'skill'`）按会话或草稿 provider 动态发现并按所属运行时透传；未匹配的斜杠命令一律返回 `outcome: 'unmatched'` 与明确提示，绝不误发给底层模型。
- **冷会话严格只读保护**：`listSessions`、`getSessionSummary`、`getSessionEvents`、`listCommands` 以及 `/status`、无参 `/permission` 查询对 DSH 冷会话仅读取被动索引与缓存投影，绝不调用 `sessionController.resolveAgent` 唤醒冷会话。
- **归档与子代理防护**：已归档会话拒绝提示词、模型配置、权限修改与命令执行（`409 SESSION_ARCHIVED`）；只读或一次性子代理拒绝写入、配置、权限修改与命令执行（`400 SUBAGENT_READ_ONLY`），不支持取消的子代理返回 `400 SUBAGENT_NOT_CANCELLABLE`。

### 5. Desktop 全面收敛与向后兼容策略

- **Desktop 统一控制面与 IPC 退役**：Desktop 已完成全部会话控制面（`runtime:sessions`、`runtime:sessionEvents`、`runtime:sessionConfig`、`runtime:sessionQuestion`、`runtime:sessionFork`、`runtime:sessionRewind`、`runtime:quotas`、`runtime:quotaRefresh`、`runtime:mcpCatalog`、`runtime:setEngineMcpDefaults`、`runtime:engineAuthStatus`、`runtime:engineAuthenticate`、`runtime:engineLogout`、`runtime:authTerminalPoll`、`runtime:authTerminalWrite`、`runtime:authTerminalCancel`、`sessions:create/archive/restore/delete/stop/setPermission/attachment`、`chat:send/queue/steer/abort`、`models:select`、`attention:respondApproval`）与外部引擎事件消费向 `/api/metis/*` 的收敛，退役了 12 条旧 `api.acp.*` 会话与配额 IPC 通道，按 [ADR 0008](./0008-multi-engine-acp-runtime.md) 仅保留 4 条外部引擎安装管理通道（`acp:enginesList`、`acp:engineConnect`、`acp:engineDisconnect`、`acp:engineCustom`）。
- **零退化实时流保留**：为维持内置 DSH 的毫秒级增量推送与低延迟交互，Desktop 继续保留内置 DSH 的 WebSocket `session/follow` 实时推送流与 `approval/request` 审批 waterfall（审批响应优先命中活跃 waterfall，未命中再走 `POST /api/metis/sessions/permission`）。
- **旧节点兼容回退**：服务端继续保留既有 `/api/metis/acp/*` 兼容路由与 DSH 原生 RPC 接口，保证旧版客户端以及新版客户端连接旧远程节点时的平滑过渡。Desktop 主进程（`apps/desktop/src/node-rpc-dispatch.ts`、`node-rpc-runtime-fallback.ts`）优先调用 `/api/metis/*` 统一路由，**仅当旧节点未挂载对应路由返回 HTTP 404（无业务错误码或 `code === 'NOT_FOUND'`）时才回退到旧路径或平滑降级**（含 `runtime:sessionConfig` 回退至 `/api/metis/acp/sessions/config`、`runtime:sessionQuestion` 回退至 `/api/metis/acp/sessions/elicitation`、`runtime:sessionFork` 对 DSH 回退至 `session.fork` 而对 ACP 与 `runtime:sessionRewind` 返回 `supported: false` 平滑降级、`runtime:mcpCatalog` 返回空目录且 `runtime:setEngineMcpDefaults` 返回不支持提示，以及 `/api/metis/runtime/auth/*` 返回 404 时以 `supported: false` 平滑降级且不污染错误中心）；对于新节点返回的业务 `404 SESSION_NOT_FOUND`、`409 SESSION_ARCHIVED`、`409 SESSION_BUSY`、`409 ENGINE_BUSY`、`409 ENGINE_DISABLED` 等领域错误，直接向上暴露，绝不误回退。

## 后续功能展开规范

所有后续跨引擎与多端功能须遵循以下三条单一扩展路径：

1. **新增跨引擎平台命令**：只需在 `packages/agent-server/src/host-runtime.ts` 的 `METIS_PLATFORM_COMMANDS` 与 `MetisHostRuntime` 平台分发器中注册，即可自动覆盖全部已接入引擎并遮蔽底层同名命令；各端通过 `GET /api/metis/commands` 动态拉取展示，无需逐端硬编码引擎特判。
2. **接入新智能体引擎（如 `pi --mode rpc`、`codex app-server`）**：只需在服务端实现 `HostEngineRuntime` SPI（包含引擎事件到 `MetisSessionEvent` 的归一化）并注册到 `MetisHostRuntime`，即可自动复用统一审批策略、平台斜杠命令、会话生命周期管理与跨端事件流。
3. **TUI / Mobile 客户端消费**：直接依赖 `@metis/client-core` 导出的 `createMetisRuntimeClient`、`createSessionEventFeed` 与 `reduceMetisSessionEvents` 完成控制面调用与实时会话渲染，不再在端侧重复实现协议解析或事件拼装。

## 影响

- **正面影响**：将多引擎协议差异与平台策略收口到服务端单一网关与共享协议包，消除 Desktop / TUI / Mobile 三端重复适配，确保冷会话保护、审批策略、斜杠命令与事件流语义在全矩阵保持一致，并为后续原生 RPC 引擎接入建立清晰 SPI。
- **代价与约束**：过渡期内服务端需同时维护统一 `/api/metis/*` 路由与旧 `/api/metis/acp/*` 兼容路由；`DshEngineRuntime` 通过结构化接口对接底层上下文，上游运行时升级时需继续由 `verify:contract` 与集成测试验证契约兼容性。
