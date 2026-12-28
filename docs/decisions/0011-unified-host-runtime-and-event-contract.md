# 0011. 统一宿主运行时契约、跨引擎斜杠命令与引擎无关事件流

- 状态：已接受
- 日期：2026-12-18

## 背景

在 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md) 与 [ADR 0008](./0008-multi-engine-acp-runtime.md) 确立「内置 DSH + 平级外部 ACP」双轨运行格局之后，产品功能开始在审批模式、斜杠命令、模型/推理配置、会话生命周期（创建、发消息、取消、归档、恢复、删除）以及实时事件流五个方向持续扩展。如果继续沿用按功能零散打补丁的方式，会出现四类结构性问题：

1. **三端分支爆炸与语义漂移**：Desktop、TUI 与 Mobile 各自在前端或主进程维护 `if (isAcp)` 分支，审批模式、模型切换、归档恢复和事件解析极易出现跨端不一致。
2. **命令所有权模糊**：不同底层引擎对 `/plan`、`/permission`、`/compact`、`/status`、`/model`、`/artifact` 的定义与行为各异，且部分引擎缺乏命令校验，未知斜杠命令一旦透传会误当作普通提示词发给模型。
3. **冷会话误唤醒与状态越权**：会话列表、只读回看与命令补全若直接触发底层会话恢复，会在浏览历史时意外唤醒大批 DSH 冷会话或破坏归档/子代理只读边界。
4. **新引擎接入成本线性放大**：未来接入原生 RPC 引擎（如 `pi --mode rpc`、`codex app-server`）时，若无统一服务端 SPI 与引擎无关事件信封，每增一个引擎都要同步修改所有客户端。

## 决策

建立「**共享协议层 → 跨端客户端核心 → 服务端统一宿主网关**」三层统一架构，作为 Metis 全部跨引擎与多端功能的权威契约基线。

### 1. 共享协议层（`packages/protocol/src/runtime.ts`）

- 在 `packages/protocol/src/runtime.ts` 定义零 Node.js 依赖的运行时契约，并通过子路径 `@metis/protocol/runtime` 导出，供服务端、Electron 主进程、浏览器渲染层、TUI 与 Mobile 同构复用。
- **28 条统一路由 SSOT (`METIS_RUNTIME_ROUTES`)**：
  - 引擎、角色、全局权限基线、宿主环境配置、认证、配额、MCP 目录与命令：`GET /api/metis/runtime/engines`（附带 `HostEngineCapabilities`、缓存 `HostEngineAuthStatus` 以及 `maxMcpSchemaBytes` / `defaultMcpServerNames`）、`GET/PUT/DELETE /api/metis/runtime/roles`、`GET/PUT /api/metis/runtime/permissions`（角色与全局权限基线语义详见下文修订节）、`GET/PUT /api/metis/runtime/env-settings`（宿主 Shell 与 `direnv` 环境配置读取与更新，可选 `?cwd=<path>` 探测工作区 `direnv` 活跃/阻断与监听状态，懒持久化于 `$METIS_HOME/host/env-settings.json` 且绝不暴露环境变量值或 `DIRENV_DIFF`）、`GET/POST /api/metis/runtime/quotas`（`GET` 严格只读缓存不阻塞，`POST` 冷却保护刷新，响应带 `Cache-Control: no-store`）、`GET/POST /api/metis/runtime/mcp`（`GET` 返回经严格脱敏的宿主 MCP 服务目录 `HostMcpCatalogResponse` / `HostMcpServerSummary` 与各引擎估算体积上限及默认绑定名单，绝不泄露 `env` / `headers` / `command` / `args` / `url` 或密钥；`POST` 校验引擎预算上限并持久化默认服务名至 `$METIS_HOME/acp-engines.json`，均附带 `Cache-Control: no-store`）、`GET /api/metis/runtime/auth/status`、`POST /api/metis/runtime/auth/login`、`POST /api/metis/runtime/auth/logout`、`GET/POST/DELETE /api/metis/runtime/auth/terminal`（统一引擎登录态查询、代理/终端双模登录、受控终端增量轮询/stdin 写入/取消与退出登录，全部附带 `Cache-Control: no-store` 并剥离 `authMethods[].env` 机密）、`GET /api/metis/commands`、`POST /api/metis/commands/execute`；
  - 会话生命周期、控制、分叉/回退、审批与临时授权、问答、附件与产物：`GET/POST /api/metis/sessions`（创建支持 `roleId`、`onAsk`、`additionalDirectories` 与 `mcpServerNames`——未传继承引擎默认、`[]` 显式不挂载、非空在宿主侧经 `HostMcpCatalogProvider` 内存解析真实密钥并在开启/分叉/空闲回收后拉起前通过 `validateMcpBudget` 校验预算；落盘仅保存目录与服务名，绝不落盘任何密钥）、`POST /api/metis/sessions/prompt`、`POST /api/metis/sessions/cancel`、`POST /api/metis/sessions/config`（支持 `model` / `reasoningEffort` 以及泛型 `select` / `boolean` 配置项）、`POST /api/metis/sessions/permission-mode`、`POST /api/metis/sessions/permission`、`GET/POST/DELETE /api/metis/sessions/grants`（服务端内存持有的易失会话临时授权增查吊销，绝不落盘）、`POST /api/metis/sessions/question`（统一问答与 ACP `elicitation` 回复，含 `accept` / `decline` / `cancel` 与密码字段脱敏落盘）、`GET /api/metis/sessions/attachment`、`GET /api/metis/sessions/artifacts`（统一会话产物列表与按 `artifactId` / `relativePath` 只读拉取单份产物内容，附带 `Cache-Control: no-store`，强制路径穿越校验 `400 INVALID_PATH`、体积上限 `413 ARTIFACT_TOO_LARGE` 与底层 I/O 异常脱敏 `500 ARTIFACT_READ_FAILED`，服务端仅按受控映射解析 `agy-brain` 会话目录，绝不泄露 `driverSessionId` 或宿主绝对路径）、`POST /api/metis/sessions/archive`、`POST /api/metis/sessions/restore`、`POST /api/metis/sessions/delete`、`POST /api/metis/sessions/fork`（统一 DSH `atSeq` 与 ACP `cursorId`/头部无损分叉，ACP 仅共享进程驱动传递 `newSessionKey`、隔离驱动按需通过 `session/resume` 懒拉起，并附带 `Cache-Control: no-store`）、`POST /api/metis/sessions/rewind`（统一检查点原地回退，按 `cursorId`/`messageId` 截断历史、清空 `plan`/待处理交互、递进 `compactedUpToSeq` 与 `historyRevision` 水位驱动陈旧客户端以 `truncated: true` 无循环重建，不支持时返回 `{ ok: false, supported: false }`）；
  - 统一事件流：`GET /api/metis/sessions/events`（支持 `sinceSeq` / `limit` 增量游标查询、`waitMs` 长轮询等待（服务端上限钳制为 25 秒）、`includeMeta=0` 与 `metaVersion` 元数据版本指纹裁剪（指纹纳入产物 `id@revision` 集合，仅在一致时裁剪 `artifacts`）、`lastSeq` / `hasMore` / `truncated` 信号，并按需附带待审批摘要、计划 `plan`、配置选项 `configOptions`、待回复问答 `pendingQuestions`、产物列表 `artifacts` / `artifactCount`、用量与轮次遥测 `usage` / `lastTelemetry` / `turnTelemetry`、子代理元数据、会话摘要、能力标志 `capabilities` 与引擎配额/登录态快照 `quota` / `authStatus`）。
- **核心领域类型 SSOT**：统一定义权限模式 `HOST_PERMISSION_MODES`（`plan` / `default` / `auto-edit` / `full-access`）、审批决定 `HOST_PERMISSION_DECISIONS`（`allow_once` / `allow_session` / `reject` / `cancel`）、引擎协议标识 `HOST_ENGINE_PROTOCOLS`（`dsh` / `acp` / `rpc`）、细粒度引擎与运行时能力声明 `HostEngineCapabilities` / `HostRuntimeCapabilities`（含 `supportsFork` / `supportsRewind` / `supportsCursorFork` / `rewindsFiles` / `supportsAuthStatus` / `supportsLogout` / `supportsSessionOptions` / `supportsAdditionalDirectories` / `supportsStdioMcp` / `supportsHttpMcp` 以及 `imageInput` / `fileUpload` 多模态能力标志）、宿主 Shell 与 `direnv` 环境配置契约（`METIS_SHELL_DIALECTS`、`MetisEnvSettings`、`MetisEnvShellStatus`、`MetisEnvDirenvStatus`、`MetisEnvSettingsResponse`、`MetisUpdateEnvSettingsRequest`，定义于 `packages/protocol/src/env-settings.ts` 并经 `@metis/protocol/runtime` 零 Node.js 依赖导出）、脱敏宿主 MCP 目录与引擎默认绑定契约（`HOST_MCP_TRANSPORTS`、`HostMcpServerSummary`、`HostEngineMcpBudgetState`、`HostMcpCatalogResponse`、`HostEngineMcpDefaultsRequest`、`HostEngineMcpDefaultsResponse`）、引擎认证与受控登录终端契约（`HOST_ENGINE_AUTH_STATES`、`HostEngineAuthMethod`、`HostEngineAuthAccount`、`HostEngineAuthStatus`、`HOST_AUTH_TERMINAL_STATES`、`HostAuthTerminalSnapshot` 及请求/响应信封）、多模态附件与读取契约（`MetisPromptAttachment` / `MetisPromptResourceLink` / `MetisMessageAttachment` / `HostSessionAttachmentRequest`）、Provider 中立会话产物契约（`METIS_ARTIFACT_KINDS`、`METIS_ARTIFACT_SOURCES`、`MetisSessionArtifact`、`MetisSessionArtifactContent`、`HostSessionArtifactsQuery` / `HostSessionArtifactsResponse`、`HostSessionArtifactReadQuery` / `HostSessionArtifactReadResponse`）、Provider 中立配额契约（`ProviderQuotaSnapshot`、`QuotaPool`、`QuotaMeter`、`HostQuotasResponse`、`HostQuotaRefreshRequest`）、会话用量与轮次遥测契约（`MetisSessionUsage`、`MetisTurnTelemetry`、`HostSessionUsageSummary`、`HostSessionTelemetrySummary`）、会话配置项与计划/问答契约（`HostSessionConfigOption`、`MetisPlanSnapshot`、`HostPendingQuestion`、`sanitizeExternalElicitationUrl`）、分叉与回退契约（`HostSessionForkRequest` / `HostSessionForkResponse` / `HostSessionRewindRequest` / `HostSessionRewindResponse`）、通知级别与压缩状态枚举（`METIS_NOTICE_SEVERITIES`、`METIS_COMPACTION_STATUSES`）、丰富化会话摘要 `HostSessionSummary`（含 Worktree 元数据、附加参考目录 `additionalDirectories`、脱敏已挂载 MCP 服务名 `mcpServerNames`、产物索引 `artifacts` / `artifactCount`、待审批摘要 `HostPendingPermissionSummary`、子代理谱系与计时 `HostSubagentChildSummary` / `HostSubagentTimingSummary`，以及分叉谱系与检查点字段 `forkedFromSessionId` / `forkedAtSeq` / `forkedAtCursorId` / `latestCursorId`）、斜杠命令描述符与执行结果（`SlashCommandDescriptor`、`SlashCommandExecuteResult`、`parseSlashCommandLine`）。
- **21 类引擎无关统一事件信封 (`MetisSessionEvent`)**：统一覆盖 `user_message`、`assistant_delta`、`assistant_message`、`thinking_delta`、`tool_call`、`permission_request`、`permission_resolved`、`question_request`、`question_resolved`、`command_receipt`、`available_commands`、`state_change`（含 `configOptions`）、`usage`（含缓存读写 Token、思考 Token、USD/币种费用及吞吐/首字/耗时遥测）、`turn_complete`、`system_notice`（含 `severity`、`title`、`code`、经校验的 `actionUrl` 及子代理通知角色）、`compaction_update`（含 `status`、`beforeTokens`、`afterTokens`、`summary`、`errorMessage`）、`quota_update`、`plan_update`、`subagent`（`MetisSubagentEvent`）、`cursor_update`（`MetisCursorUpdateEvent`，携带 `cursorId`、可选 `messageId` 与 `turnIndex` 供各端将检查点绑定至对应消息）与 `artifact_update`（`MetisArtifactUpdateEvent`，携带当前全量 `artifacts` 与变更集合 `changedIds` 供各端刷新产物面板、未读指示与助手轮次产物条），所有事件均携带单调递增 `seq`、`sessionId`、`protocol` 与 `timestampMs`。

### 2. 跨端客户端核心（`packages/client-core`）

- **`runtime-client.ts` (`createMetisRuntimeClient`)**：无 UI 框架依赖的统一客户端，面向任意注入的 `RuntimeJsonTransport` 封装 28 条路由的参数校验、错误检测与响应归一化（含 `listRoles` / `getRole` / `saveRole` / `deleteRole`、`getPermissionsBaseline` / `savePermissionsBaseline`、`getEnvSettings` / `saveEnvSettings`、`listSessionGrants` / `addSessionGrant` / `revokeSessionGrant`、`getQuotas` / `refreshQuotas`、`getMcpCatalog` / `setEngineMcpDefaults`、`getEngineAuthStatus` / `authenticateEngine` / `logoutEngine` / `pollAuthTerminal` / `writeAuthTerminal` / `cancelAuthTerminal`、`forkSession` / `rewindSession`、`setSessionConfig`、`respondPermission`、`replyQuestion`、`getSessionAttachment`、`listSessionArtifacts` / `readSessionArtifact` 及丰富化会话摘要与事件响应）。
- **`quota-selectors.ts` (`@metis/client-core/quota-selectors`)**：无 UI 框架依赖的配额模型匹配与分级选择器（精确模型名 → 模型家族 → 最紧张池 → 首池兜底），供 Desktop、TUI 与 Mobile 同构复用。
- **`config-options.ts` (`@metis/client-core/config-options`)**：无 UI 框架依赖的浏览器安全子路径，统一将 `HostSessionConfigOption[]` 切分为标准工具栏项（`mode` / `model` / `effort`）与扩展项（`extra`），并计算偏离默认值的计数供各端展示徽标与重置。
- **`mcp-budget.ts` (`@metis/client-core/mcp-budget`)**：无 UI 框架依赖的浏览器安全子路径，提供 `evaluateMcpBudget`、`wouldExceedMcpBudget`、`isMcpTransportSupportedByEngine` 与 `formatBytesKb`（未加载工具时返回「未知大小」，绝不捏造 `0 KB`），供各端同构渲染引擎 MCP 预算计量与勾选守卫。
- **`runtime-event-feed.ts` (`createSessionEventFeed` & `reduceMetisSessionEvents`)**：
  - `createSessionEventFeed` 封装游标推进、长轮询（`waitMs`）与元数据裁剪（`includeMeta=0` / `metaVersion`）、同批复合去重（含 `tool_call`、`quota_update`、`subagent`）、截断重置（`truncated: true`）、并发 `pollOnce()` 合并、可注入定时器、`onError` 非中断回调与指数退避恢复，以及 `stop()` / `resetCursor()` 代际失效保护（确保停止后在途请求不会再触发回调或污染游标）；
  - `reduceMetisSessionEvents` 提供纯不可变状态归约器，将 `MetisSessionEvent` 序列直接折叠为 `MetisSessionSnapshot`，供 TUI、Mobile 与无头测试直接消费；Desktop 渲染层通过 `apps/desktop/renderer/bridge/runtime-events.ts` 与 `electron-acp.ts`（`createAcpSessionPoller`）直接消费同一事件信封并按 `seq` 幂等合并至 `DesktopSnapshot`。

### 3. 服务端统一宿主网关（`packages/agent-server`）

- **`host-runtime.ts` (`HostEngineRuntime` SPI + `MetisHostRuntime`)**：
  - 定义引擎无关的服务端 SPI `HostEngineRuntime`，覆盖引擎描述、会话枚举与只读摘要、全生命周期控制、配置与权限模式切换、审批响应（`respondPermission`）、附件读取（`getSessionAttachment`）、会话产物列表与读取（`listSessionArtifacts` / `readSessionArtifact`）、原生命令发现与执行以及统一事件查询；
  - `MetisHostRuntime` 作为平台策略中枢平级托管 `DshEngineRuntime` 与 `AcpEngineRuntime`，并共享进程内事件唤醒总线 `SessionEventBus`（`packages/agent-server/src/session-event-bus.ts`）驱动长轮询即时唤醒、短窗口微批合并及客户端断连 `AbortSignal` 释放（`computeSessionMetaVersion` 将产物 `id@revision` 集合纳入指纹，避免 `includeMeta=0` 遗漏产物更新）；
  - `DshEngineRuntime` 严格遵守 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md)，仅通过结构化上下文契约访问宿主服务，零 `@deepseek-ai/dsh*` 越界导入；对已归档/子代理会话执行被动守卫而不唤醒冷会话，且 DSH 实时审批继续由 WebSocket waterfall 处理（`POST /api/metis/sessions/permission` 对 DSH 返回 `501 UNSUPPORTED_OPERATION` 以避免与实时审批通道冲突）；
  - `createHostRuntimeFetchHandler` 在 `packages/agent-server/src/index.ts` 中挂载全部 28 条统一路由于已鉴权的节点连接层，强制请求体上限（20 MiB，兼容多模态附件载荷）、附件 ID 与产物相对路径穿越校验与结构化错误码映射（`BAD_REQUEST`、`SESSION_NOT_FOUND`、`SESSION_ARCHIVED`、`SESSION_BUSY`、`ENGINE_NOT_FOUND`、`ENGINE_BUSY`、`ENGINE_DISABLED`、`AUTH_METHOD_NOT_FOUND`、`AUTH_TERMINAL_NOT_FOUND`、`AUTH_TERMINAL_NOT_RUNNING`、`AUTH_TERMINAL_LIMIT`、`ATTACHMENT_NOT_FOUND`、`INVALID_PATH`、`ARTIFACT_TOO_LARGE`、`UNSUPPORTED_TYPE`、`ARTIFACT_READ_FAILED`、`SUBAGENT_READ_ONLY`、`SUBAGENT_NOT_CANCELLABLE`、`UNSUPPORTED_OPERATION`、`CWD_MISSING` 等）。
- **`session-artifacts.ts` (`HostSessionArtifactProvider` + `agy-brain` 服务端只读适配器)**：定义引擎无关产物 SPI 并在服务端提供 `agy-brain` 只读适配器（借助 `packages/acp-runtime` 的路径越界/符号链接逃逸/文件大小上限校验与 `.metadata.json` 侧车元数据提取），并配合 `metis-file-artifact-store.ts`（`MetisFileArtifactStore`，`source: 'metis-file'`）在宿主层跨 DSH 与 ACP 统一合并会话产物（详见下文 2026-12 修订节）；`MetisAcpService` 按会话串行刷新产物列表（轮次结束与显式查询时触发），通过 `diffSessionArtifacts` 去重并仅在新增/修订/删除时发出 `artifact_update` 事件且将产物摘要持久化至会话文件；客户端仅见会话内相对路径与修订号，永不触达 `driverSessionId` 或宿主绝对路径。
- **`mcp-catalog.ts` (`HostMcpCatalogProvider`)**：遵守 [ADR 0002](./0002-compose-upstream-runtime-without-forking.md) 通过结构化宿主上下文读取已配置的 MCP 服务列表与真实工具 schema 字节估算（工具未加载时保持 `undefined`，不捏造 `0`）；对外仅输出白名单脱敏 `HostMcpServerSummary`，仅在服务端开启、分叉与空闲回收后拉起（`ensureSessionLive`）ACP 会话时按服务名在内存中解析真实 `command`/`args`/`env`/`url`/`headers` 并静默跳过已在宿主删除或禁用的服务，再经传输能力过滤与 `validateMcpBudget` 校验后传递给子进程；`$METIS_HOME/acp-engines.json` 与 `$METIS_HOME/acp-sessions/<id>.json` 仅持久化服务名与 `additionalDirectories`，绝不落盘任何密钥。
- **`auth-terminal-manager.ts` (`AuthTerminalManager`)**：在宿主侧统一管理 `AuthMethodTerminal` 受控交互登录子进程（本地与远端节点同构，不依赖 DSH 会话）：通过 `resolveTerminalAuthLaunchSpec` 剥离危险环境变量并以 `shell: false` 启动，提供 64 KiB UTF-8 码点安全循环缓冲与单调 `outputSeq` 增量轮询、stdin 写入上限（4096 字符且绝不落盘或打印日志）、5 分钟超时自动终止、并发会话上限、`SIGTERM → SIGKILL` 兜底回收以及退出码 0 后的单飞登录态/配额刷新；`logoutEngine` 对存在活跃会话的引擎返回 `409 ENGINE_BUSY`，空闲退出后自动清空旧配额缓存并通知会话，禁用引擎严禁拉起子进程。
- **`host-runtime-events.ts`**：提供 `normalizeDshEventsToMetis` 与 `normalizeAcpEventsToMetis`，在服务端将 DSH 会话日志与 ACP 事件信封（含 `subagent`、`session_message` 子代理角色与全量遥测字段）归一化为 `MetisSessionEvent`，保障单调 `seq`、同 `seq` 分页不撕裂、增量游标语义一致以及异常载荷容错。

### 4. 平台所有权与边界规则

- **平台掌控审批与核心斜杠命令**：Metis 平台层持有 4 种权限模式与 6 个跨引擎核心命令（`/plan`、`/permission`、`/compact`、`/status`、`/model`、`/artifact` 及其别名如 `/文档`、`/产物`）并排在命令列表首位、遮蔽底层同名命令。`/model` 在内置 DSH 按首个 `/` 解析 `[provider/]model`，在 ACP 保留模型标识自身包含的斜杠（如 `anthropic/claude-3-7-sonnet`），并通过 `statePatch.provider` 消除客户端二次猜测切分；`/artifact [文档名]` 在服务端与客户端统一列出或模糊定位当前会话的产物文档。
- **引擎原生命令与技能动态发现**：各引擎的原生命令与技能（`source: 'engine' | 'skill'`）按会话或草稿 provider 动态发现并按所属运行时透传；未匹配的斜杠命令一律返回 `outcome: 'unmatched'` 与明确提示，绝不误发给底层模型。
- **冷会话严格只读保护**：`listSessions`、`getSessionSummary`、`getSessionEvents`、`listCommands` 以及 `/status`、无参 `/permission` 查询对 DSH 冷会话仅读取被动索引与缓存投影，绝不调用 `sessionController.resolveAgent` 唤醒冷会话。
- **归档与子代理防护**：已归档会话拒绝提示词、模型配置、权限修改与命令执行（`409 SESSION_ARCHIVED`）；只读或一次性子代理拒绝写入、配置、权限修改与命令执行（`400 SUBAGENT_READ_ONLY`），不支持取消的子代理返回 `400 SUBAGENT_NOT_CANCELLABLE`。

### 5. Desktop 全面收敛与向后兼容策略

- **Desktop 统一控制面与 IPC 退役**：Desktop 已完成全部会话控制面（`runtime:sessions`、`runtime:sessionEvents`、`runtime:sessionConfig`、`runtime:sessionQuestion`、`runtime:sessionFork`、`runtime:sessionRewind`、`runtime:sessionArtifactsList`、`runtime:sessionArtifactRead`、`runtime:quotas`、`runtime:quotaRefresh`、`runtime:mcpCatalog`、`runtime:setEngineMcpDefaults`、`runtime:engineAuthStatus`、`runtime:engineAuthenticate`、`runtime:engineLogout`、`runtime:authTerminalPoll`、`runtime:authTerminalWrite`、`runtime:authTerminalCancel`、`sessions:create/archive/restore/delete/stop/setPermission/attachment`、`chat:send/queue/steer/abort`、`models:select`、`attention:respondApproval`）与外部引擎事件消费向 `/api/metis/*` 的收敛，退役了 12 条旧 `api.acp.*` 会话与配额 IPC 通道，按 [ADR 0008](./0008-multi-engine-acp-runtime.md) 仅保留 4 条外部引擎安装管理通道（`acp:enginesList`、`acp:engineConnect`、`acp:engineDisconnect`、`acp:engineCustom`）。
- **零退化实时流保留**：为维持内置 DSH 的毫秒级增量推送与低延迟交互，Desktop 继续保留内置 DSH 的 WebSocket `session/follow` 实时推送流与 `approval/request` 审批 waterfall（审批响应优先命中活跃 waterfall，未命中再走 `POST /api/metis/sessions/permission`）。
- **旧节点兼容回退**：服务端继续保留既有 `/api/metis/acp/*` 兼容路由与 DSH 原生 RPC 接口，保证旧版客户端以及新版客户端连接旧远程节点时的平滑过渡。Desktop 主进程（`apps/desktop/src/node-rpc-dispatch.ts`、`node-rpc-runtime-fallback.ts`）优先调用 `/api/metis/*` 统一路由，**仅当旧节点未挂载对应路由返回 HTTP 404（无业务错误码或 `code === 'NOT_FOUND'`）时才回退到旧路径或平滑降级**（含 `runtime:sessionConfig` 回退至 `/api/metis/acp/sessions/config`、`runtime:sessionQuestion` 回退至 `/api/metis/acp/sessions/elicitation`、`runtime:sessionFork` 对 DSH 回退至 `session.fork` 而对 ACP 与 `runtime:sessionRewind` 返回 `supported: false` 平滑降级、`runtime:sessionArtifactsList` 返回空数组且 `runtime:sessionArtifactRead` 返回 `{ content: null }` 平滑降级、`runtime:mcpCatalog` 返回空目录且 `runtime:setEngineMcpDefaults` 返回不支持提示，以及 `/api/metis/runtime/auth/*` 返回 404 时以 `supported: false` 平滑降级且不污染错误中心）；对于新节点返回的业务 `404 SESSION_NOT_FOUND`、`409 SESSION_ARCHIVED`、`409 SESSION_BUSY`、`409 ENGINE_BUSY`、`409 ENGINE_DISABLED`、`413 ARTIFACT_TOO_LARGE` 等领域错误，直接向上暴露，绝不误回退。

## 修订：声明式角色、四态细粒度权限与服务端 Session Grants（2026-12）

在既有统一运行时契约之上，Metis 将静态四档审批模式演进为「**声明式角色（`RoleSpec`）+ 宿主全局基线红线 + 四态细粒度权限求值 + 服务端持有临时授权（`Session Grants`）**」，实现跨 DSH / ACP 引擎的一致权限语义与可审计能力边界：

1. **3 条新增统一路由（`METIS_RUNTIME_ROUTES` 扩展至 27 条）**：
   - `/api/metis/runtime/roles`（`METIS_RUNTIME_ROUTES.roles`）：`GET` 返回角色列表 `{ roles }`，带 `?id=<id>` 返回单个角色规格与规范化 Markdown `{ role, markdown }`；`PUT` 接收 `{ spec?, markdown? }` 保存用户角色或覆写内置角色并返回 `{ role, markdown }`；`DELETE ?id=<id>` 删除用户角色文件并返回 `{ deleted: true, id, revertedToBuiltin }`（覆写内置角色时自动回退至内置定义）。
   - `/api/metis/runtime/permissions`（`METIS_RUNTIME_ROUTES.permissionsBaseline`）：`GET/PUT` 读取与更新宿主级全局权限基线红线 `{ baseline: MetisGlobalPermissionBaseline }`（持久化于 `$METIS_HOME/host/permissions.json`）。
   - `/api/metis/sessions/grants`（`METIS_RUNTIME_ROUTES.sessionGrants`）：`GET ?sessionId=<id>` 查询会话临时授权列表 `{ sessionId, grants }`；`POST` 追加结构化授权并返回 `{ sessionId, grant, grants }`；`DELETE ?sessionId=<id>[&grantId=<grantId>]` 吊销单条或清空整会话临时授权并返回 `{ sessionId, revoked, grants }`。
2. **声明式 `RoleSpec`、四态细粒度权限与服务端 `Session Grants`**：
   - 协议层在 `packages/protocol/src/roles.ts` 与 `packages/protocol/src/permissions.ts`（经 `@metis/protocol/runtime` 与 `@metis/client-core` 零 Node.js 依赖同构导出）定义 `MetisRoleSpec`（Markdown + YAML frontmatter 存储于 `$METIS_HOME/roles/`，声明能力白名单 `capabilities`、沙箱级别 `read-only` / `workspace-write` / `unrestricted`、询问兜底 `onAsk: 'prompt' | 'deny'`、委派规则 `delegation` 与运行时提示 `runtime`）以及四态求值结果 `allow` / `ask` / `ask_strict` / `deny`。
   - 权限求值按「全局基线红线 → 角色规则与能力默认 → 服务端内存持有的临时授权 `Session Grants`（会话级易失状态、绝不落盘，进程重启后清空；`$METIS_HOME/sessions-meta.json` 仅持久化 `roleId` / `onAsk` / `cwd` 与 Work OS DSH 策略等被动元数据，零密钥）」确定性生效，内置无 ReDoS 路径 glob 匹配与复合 Shell 子命令拆解；其中 `ask_strict` 通过审批事件与待审批摘要上的 `strict: true` 与 `capability` 显式透传给各端，强制严格确认且不可被普通会话放行覆盖。
   - `POST /api/metis/sessions` 支持声明 `roleId` 与 `onAsk`；`HostSessionSummary` 附带 `roleId`、`roleName` 与 `sessionGrants`；`MetisRuntimeClient` 完整封装上述 3 条路由的输入/响应严格校验与查询参数编码。
3. **旧远程节点的只读 `permissionMode` 兼容派生**：
   - 传统四档 `permissionMode`（`plan` / `default` / `auto-edit` / `full-access`）保留为只读兼容投影：协议层提供纯函数 `deriveCompatPermissionModeFromRole(role)` 由声明式角色确定性派生对应的传统模式（`read-only` 或不含 `fs.write` → `plan`；`unrestricted` 且默认允许 `terminal.exec` → `full-access`；默认允许 `fs.write` → `auto-edit`；其余 → `default`）。新节点以角色、全局基线与 `Session Grants` 作为真实权限真源，旧远程节点或尚未升级的兼容路径仍可按既有 `permissionMode` 无缝运行。

## 修订：宿主 Shell 与动态 `direnv` 环境配置路由（2026-12）

在既有 27 条统一运行时路由之上新增宿主环境配置路由，使 `METIS_RUNTIME_ROUTES` 扩展至 **28 条**：

- `/api/metis/runtime/env-settings`（`METIS_RUNTIME_ROUTES.envSettings`）：`GET`（支持可选 `?cwd=<path>`）返回当前宿主 Shell 与 `direnv` 配置及实时探测状态 `MetisEnvSettingsResponse`（`{ settings, shell, direnv, cwd? }`），绝不暴露具体环境变量值或内存态 `DIRENV_DIFF`；`PUT`（支持可选 `?cwd=<path>`）接收经严格校验的 `MetisUpdateEnvSettingsRequest` 增量补丁，原子写入 `$METIS_HOME/host/env-settings.json`（按需懒创建，`0600`，参见 [ADR 0006](./0006-single-state-root-metis-home.md)）并通知宿主环境解析器即时失效重算，返回更新后的 `MetisEnvSettingsResponse`。`MetisRuntimeClient` 通过 `getEnvSettings` 与 `saveEnvSettings` 封装该路由。

## 修订：跨引擎委派元数据、统一会话产物合并与配置变更审批扩展（2026-12）

本阶段在保持 **28 条 `METIS_RUNTIME_ROUTES`** 路由集合不变的前提下，向后兼容扩展会话创建/摘要、会话产物与审批事件契约，以承载跨引擎智能体委派、宿主托管产物镜像与受控 `metis.config` 变更确认：

1. **跨引擎委派元数据与父子谱系重建**：
   - `HostCreateSessionRequest` 扩展可选委派创建字段：`origin`（`'subagent'`）、`parentSessionId`、`subagentMode`、`subagentLabel`、`subagentName`、`delegationDepth`、`isDelegatedTurn` 与 `systemPromptAppend`（外部 ACP 经独立 `delegatedTurnPool` 调度 `isDelegatedTurn` 轮次，避免同步等待引发并发死锁）；
   - `HostSessionSummary`（以及 `HostSessionEventsResponse` 与 `HostSubagentChildSummary`）承载 `origin`、`parentSessionId`、`subagentMode`、`subagentSource`（`'dsh-native' | 'protocol' | 'agy-brain' | 'metis-delegation'`）与 `delegationDepth` 等字段；跨引擎父子委派谱系持久化于 `$METIS_HOME/sessions-meta.json`，宿主层汇总会话时据此跨 DSH 与 ACP 统一重建 `subagentChildren` 列表，摆脱单引擎原生子代理记录限制。同时，仅当 `subagentSource` 为原生 DSH 子代理（`'dsh-native'`）时才使用 DSH 原生 `{ kind: 'subagent' }` 寻址与 `subagents.*` RPC；由 Metis 委派创建的 DSH 子会话（`'metis-delegation'`，底层为普通 DSH 会话头）统一按普通 `session` 寻址读写/取消，并在会话创建后置配置失败回滚或永久删除时同步解除 `$METIS_HOME/sessions-meta.json` 绑定与归档空壳会话，避免残留幽灵子代理。
2. **统一会话产物溯源与宿主级 `metis-file` 合并**：
   - `MetisSessionArtifact` 新增可选委派溯源字段 `originChildSessionId` 与 `originRoleId`；
   - 宿主层通过 `MetisFileArtifactStore`（实现 `HostSessionArtifactProvider`，`source: 'metis-file'`，按需懒持久化于 `$METIS_HOME/artifacts/<session-slug>/`，参见 [ADR 0006](./0006-single-state-root-metis-home.md)）在 DSH 与 ACP 之上统一合并引擎原生来源（如 `agy-brain`）与 Metis 托管/委派镜像产物；既有 `GET /api/metis/sessions/artifacts`、`artifact_update` 事件及 `metaVersion` 指纹自动覆盖全部来源。
3. **`ask_strict` 与 `metis.config` 统一 Diff 审批预览**：
   - `MetisPermissionRequestEvent` 与 `HostPendingPermissionSummary` 扩展 `strict`、`capability` 与 `diffPreview` 字段，用于向各端透传 `ask_strict` 严格单次确认要求及 `metis.config`（`config_propose` 对应 `write_role` / `write_permissions` / `write_env`）经预校验生成的统一 Diff 预览，确保用户审查变更内容后经一次性精确参数审批票据落盘。

## 修订：统一游标挂起长轮询三层订阅面与低频会话目录流（2026-12）

在保持既有 **31 条 `METIS_RUNTIME_ROUTES`** 与 **32 条 `METIS_WORK_ROUTES`** 路由集合零新增的前提下，将跨端实时推送统一收口为「**聚焦会话事件流 + 多节点常驻 Work 事件流 + 宿主级低频会话目录流**」三层游标挂起长轮询订阅面（方案 A），彻底消除子代理唤醒空窗断流、会话页 Work 断订与后台 ACP 会话目录盲区：

1. **低频会话目录游标契约（向后兼容扩展 `GET /api/metis/sessions`）**：
   - `packages/protocol/src/runtime.ts` 新增 `HostSessionsListQuery`（可选 `includeSidecar`、`afterCatalogSeq`、`waitMs`）并在 `HostSessionsListResponse` 上扩展可选 `catalogSeq?: number` 与 `changed?: boolean`；`MetisRuntimeClient.listSessions(query?, options?)` 支持查询参数校验编码与 `AbortSignal` 透传。
   - 服务端 `SessionEventBus` 将高频单会话流唤醒（`notify(sessionId)`，`40 ms` 微批，含流式 Token delta）与低频宿主目录游标 `catalogSeq`（`notifyCatalog` / `notifySessionStateIfChanged` / `forgetSessionCatalogState`，`150 ms` 微批，容量 `2048` FIFO 去重）严格物理隔离——**严禁**流式文本/思考/工具增量或用量更新推进 `catalogSeq`，仅会话增删归档恢复、跨态跃迁（`idle ↔ running ↔ approval ↔ question ↔ error`）、标题/配置/角色/Work 绑定与子代理谱系变化递增 `catalogSeq`。
   - `GET /api/metis/sessions?afterCatalogSeq=<n>&waitMs=<ms>` 将 `waitMs` 钳制于 `[0, 25_000]`，采用 `catalogSeq !== afterCatalogSeq` 双向不等判定以在服务端重启游标归零回退时立即重锚返回，在枚举开始前锚定 `seqBefore` 杜绝枚举窗口期漏事件竞态，附带 `Cache-Control: no-store`，并继续保持 DSH 冷会话 100% 被动只读保护与 `DshEngineRuntime.sendWakeupNotification` 显式事件总线唤醒。
2. **跨端无 UI 流状态机下沉（`packages/client-core`）**：
   - 与 `createSessionEventFeed` 同构沉淀 `createWorkEventFeed`（`packages/client-core/src/work-event-feed.ts`）与 `createSessionCatalogFeed`（`packages/client-core/src/session-catalog-feed.ts`），统一提供 `AbortSignal` + 单调代际取消、`pause()`/`resume({ immediate })`、防热自旋节流（`.unref()` 定时器）、服务端重启序号回退自动重锚，以及面向旧节点（`{ supported: false }` / 缺失 `catalogSeq`）的 **0 重试**优雅停机，供 Desktop、TUI 与 Mobile 复用。
3. **全链路超时阶梯与客户端常驻监督边界**：
   - 全链路严格遵守超时阶梯：`客户端 waitMs (20s 会话 / 25s Work 与目录) < 服务端钳制 (25s / 30s) < node-http 请求超时 (waitMs + 15s = 35s / 40s) < Hub 隧道首包超时 (45s)`。
   - Desktop 渲染层通过 `ElectronBridge` 内建 `HostSubscriptionSupervisor` 常驻接管所有在线可见节点的 Work 事件流与会话目录流（无视当前处于会话画布还是 Work 画布），聚焦非归档 ACP 会话前台常驻 `waitMs=20s` 挂起长轮询并叠加 `5s` 子代理唤醒护航窗（覆盖服务端 `1.5s` 通知合并期），DSH `NodeStreamManager.pumpSessionFollow` 补齐被动流无错 EOF 自动重连，并在窗口 `visibilityState === 'hidden'` 时暂停纯空闲长轮询、切回 `'visible'` 时 `0ms` 增量补拉。

## 后续功能展开规范

所有后续跨引擎与多端功能须遵循以下三条单一扩展路径：

1. **新增跨引擎平台命令**：只需在 `packages/agent-server/src/host-runtime.ts` 的 `METIS_PLATFORM_COMMANDS` 与 `MetisHostRuntime` 平台分发器中注册，即可自动覆盖全部已接入引擎并遮蔽底层同名命令；各端通过 `GET /api/metis/commands` 动态拉取展示，无需逐端硬编码引擎特判。
2. **接入新智能体引擎（如 `pi --mode rpc`、`codex app-server`）**：只需在服务端实现 `HostEngineRuntime` SPI（包含引擎事件到 `MetisSessionEvent` 的归一化）并注册到 `MetisHostRuntime`，即可自动复用统一审批策略、平台斜杠命令、会话生命周期管理与跨端事件流。
3. **TUI / Mobile 客户端消费**：直接依赖 `@metis/client-core` 导出的 `createMetisRuntimeClient`、`createSessionEventFeed`、`createWorkEventFeed`、`createSessionCatalogFeed` 与 `reduceMetisSessionEvents` 完成控制面调用与实时会话/事项/目录流渲染，不再在端侧重复实现协议解析或事件拼装。

## 影响

- **正面影响**：将多引擎协议差异与平台策略收口到服务端单一网关与共享协议包，消除 Desktop / TUI / Mobile 三端重复适配，确保冷会话保护、审批策略、斜杠命令与事件流语义在全矩阵保持一致，并为后续原生 RPC 引擎接入建立清晰 SPI。
- **代价与约束**：过渡期内服务端需同时维护统一 `/api/metis/*` 路由与旧 `/api/metis/acp/*` 兼容路由；`DshEngineRuntime` 通过结构化接口对接底层上下文，上游运行时升级时需继续由 `verify:contract` 与集成测试验证契约兼容性。
