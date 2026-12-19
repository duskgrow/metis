/** Canonical Metis host permission modes shared across Server, Desktop, TUI, and Mobile. */
export const HOST_PERMISSION_MODES = ['plan', 'default', 'auto-edit', 'full-access'] as const

export type HostPermissionMode = (typeof HOST_PERMISSION_MODES)[number]

/** Narrow an arbitrary value to a canonical `HostPermissionMode`. */
export function parseHostPermissionMode(value: unknown): HostPermissionMode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_PERMISSION_MODES.find((mode) => mode === normalized)
}

/** Canonical HTTP route paths for the unified Metis host runtime surface. */
export const METIS_RUNTIME_ROUTES = {
  engines: '/api/metis/runtime/engines',
  quotas: '/api/metis/runtime/quotas',
  mcpCatalog: '/api/metis/runtime/mcp',
  engineAuthStatus: '/api/metis/runtime/auth/status',
  engineAuthenticate: '/api/metis/runtime/auth/login',
  engineLogout: '/api/metis/runtime/auth/logout',
  engineAuthTerminal: '/api/metis/runtime/auth/terminal',
  commands: '/api/metis/commands',
  commandExecute: '/api/metis/commands/execute',
  sessions: '/api/metis/sessions',
  sessionPrompt: '/api/metis/sessions/prompt',
  sessionCancel: '/api/metis/sessions/cancel',
  sessionConfig: '/api/metis/sessions/config',
  sessionPermissionMode: '/api/metis/sessions/permission-mode',
  sessionPermission: '/api/metis/sessions/permission',
  sessionQuestion: '/api/metis/sessions/question',
  sessionAttachment: '/api/metis/sessions/attachment',
  sessionArchive: '/api/metis/sessions/archive',
  sessionRestore: '/api/metis/sessions/restore',
  sessionDelete: '/api/metis/sessions/delete',
  sessionFork: '/api/metis/sessions/fork',
  sessionRewind: '/api/metis/sessions/rewind',
  sessionEvents: '/api/metis/sessions/events',
  sessionArtifacts: '/api/metis/sessions/artifacts',
} as const

/** Canonical engine transport protocols hosted behind the unified Metis runtime API. */
export const HOST_ENGINE_PROTOCOLS = ['dsh', 'acp', 'rpc'] as const

export type HostEngineProtocol = (typeof HOST_ENGINE_PROTOCOLS)[number]

/** Narrow an arbitrary value to a canonical `HostEngineProtocol`. */
export function parseHostEngineProtocol(value: unknown): HostEngineProtocol | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_ENGINE_PROTOCOLS.find((protocol) => protocol === normalized)
}

/** Optional engine-level capability flags shared across engine descriptors and session summaries. */
export interface HostEngineCapabilities {
  readonly supportsFork?: boolean
  readonly supportsRewind?: boolean
  readonly supportsCursorFork?: boolean
  readonly rewindsFiles?: boolean
  readonly supportsAuthStatus?: boolean
  readonly supportsLogout?: boolean
  readonly supportsSessionOptions?: boolean
  readonly supportsAdditionalDirectories?: boolean
  readonly supportsStdioMcp?: boolean
  readonly supportsHttpMcp?: boolean
}

/** Capability flags advertised by a host runtime engine or session. */
export interface HostRuntimeCapabilities extends HostEngineCapabilities {
  readonly supportsQueue: boolean
  readonly supportsSteer: boolean
  readonly supportsFork: boolean
  readonly supportsDelete: boolean
  readonly supportsResume: boolean
  readonly supportsQuestions: boolean
  readonly supportsPermissionModes: boolean
  readonly supportsTurnDiff: boolean
  readonly supportsSubagentCancel: boolean
  readonly supportsCompact: boolean
  readonly imageInput?: boolean
  readonly fileUpload?: boolean
}

export const DEFAULT_HOST_RUNTIME_CAPABILITIES: HostRuntimeCapabilities = {
  supportsQueue: false,
  supportsSteer: false,
  supportsFork: false,
  supportsDelete: false,
  supportsResume: false,
  supportsQuestions: false,
  supportsPermissionModes: false,
  supportsTurnDiff: false,
  supportsSubagentCancel: false,
  supportsCompact: false,
}

// ---------------------------------------------------------------------------
// Unified Engine Auth & Controlled Auth Terminal Contracts
// ---------------------------------------------------------------------------

/** Canonical authentication states reported by a host runtime engine. */
export const HOST_ENGINE_AUTH_STATES = [
  'authenticated',
  'unauthenticated',
  'not_required',
  'unknown',
  'other',
] as const

export type HostEngineAuthState = (typeof HOST_ENGINE_AUTH_STATES)[number]

/** Narrow an arbitrary value to a canonical `HostEngineAuthState`. */
export function parseHostEngineAuthState(value: unknown): HostEngineAuthState | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_ENGINE_AUTH_STATES.find((state) => state === normalized)
}

/** Public descriptor for an engine login method (never includes raw environment secrets). */
export interface HostEngineAuthMethod {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly type?: 'agent' | 'terminal' | string
  readonly args?: readonly string[]
}

export interface HostEngineAuthAccount {
  readonly id?: string
  readonly label: string
  readonly email?: string
  readonly plan?: string
  readonly active?: boolean
}

export interface HostEngineAuthStatus {
  readonly engineId: string
  readonly supported: boolean
  readonly state: HostEngineAuthState
  readonly accounts: readonly HostEngineAuthAccount[]
  readonly authMethods: readonly HostEngineAuthMethod[]
  readonly checkedAtMs: number
  readonly errorMessage?: string
}

/** Canonical lifecycle states for a host-controlled auth terminal login session. */
export const HOST_AUTH_TERMINAL_STATES = ['running', 'exited', 'cancelled', 'failed'] as const

export type HostAuthTerminalState = (typeof HOST_AUTH_TERMINAL_STATES)[number]

/** Narrow an arbitrary value to a canonical `HostAuthTerminalState`. */
export function parseHostAuthTerminalState(value: unknown): HostAuthTerminalState | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_AUTH_TERMINAL_STATES.find((state) => state === normalized)
}

export interface HostAuthTerminalSnapshot {
  readonly loginSessionId: string
  readonly engineId: string
  readonly methodId: string
  readonly state: HostAuthTerminalState
  readonly output: string
  readonly outputSeq: number
  readonly truncated?: boolean
  readonly exitCode?: number | null
  readonly errorMessage?: string
  readonly startedAtMs: number
  readonly updatedAtMs: number
}

export interface HostEngineAuthStatusQuery {
  readonly engineId: string
  readonly refresh?: boolean
}

export interface HostEngineAuthStatusResponse {
  readonly status: HostEngineAuthStatus
}

export interface HostEngineAuthenticateRequest {
  readonly engineId: string
  readonly methodId: string
}

export interface HostEngineAuthenticateResponse {
  readonly ok: boolean
  readonly supported: boolean
  readonly mode: 'agent' | 'terminal'
  readonly status?: HostEngineAuthStatus
  readonly verificationUrl?: string
  readonly message?: string
  readonly terminalSession?: HostAuthTerminalSnapshot
}

export interface HostEngineLogoutRequest {
  readonly engineId: string
}

export interface HostEngineLogoutResponse {
  readonly ok: boolean
  readonly supported: boolean
  readonly status?: HostEngineAuthStatus
  readonly message?: string
}

export interface HostAuthTerminalPollQuery {
  readonly loginSessionId: string
  readonly afterSeq?: number
}

export interface HostAuthTerminalWriteRequest {
  readonly loginSessionId: string
  readonly input: string
}

export interface HostAuthTerminalCancelRequest {
  readonly loginSessionId: string
}

export interface HostAuthTerminalResponse {
  readonly terminalSession: HostAuthTerminalSnapshot
  readonly authStatus?: HostEngineAuthStatus
}

// ---------------------------------------------------------------------------
// Sanitized Host MCP Catalog & Engine Default MCP Attachment Contracts
// ---------------------------------------------------------------------------

/** Canonical MCP server transport kinds exposed in the sanitized host catalog. */
export const HOST_MCP_TRANSPORTS = ['stdio', 'http', 'sse'] as const

export type HostMcpTransport = (typeof HOST_MCP_TRANSPORTS)[number]

/** Narrow an arbitrary value to a canonical `HostMcpTransport`. */
export function parseHostMcpTransport(value: unknown): HostMcpTransport | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_MCP_TRANSPORTS.find((transport) => transport === normalized)
}

/**
 * Sanitized summary of a configured host MCP server.
 * Security invariant: NEVER includes raw `env`, `headers`, `command`, `args`, `url`,
 * tokens, or secrets.
 */
export interface HostMcpServerSummary {
  readonly name: string
  readonly transport: HostMcpTransport
  readonly enabled?: boolean
  readonly status?: string
  readonly toolsCount?: number
  readonly estimatedSchemaBytes?: number
  readonly errorMessage?: string
}

export interface HostEngineMcpBudgetState {
  readonly maxMcpSchemaBytes?: number
  readonly defaultServerNames: readonly string[]
}

export interface HostMcpCatalogResponse {
  readonly servers: readonly HostMcpServerSummary[]
  readonly engines: Readonly<Record<string, HostEngineMcpBudgetState>>
}

export interface HostEngineMcpDefaultsRequest {
  readonly engineId: string
  readonly serverNames: readonly string[]
}

export interface HostEngineMcpDefaultsResponse {
  readonly ok: boolean
  readonly engineId: string
  readonly serverNames: readonly string[]
  readonly totalEstimatedBytes?: number
  readonly maxMcpSchemaBytes?: number
  readonly message?: string
}

export interface HostRuntimeEngineDescriptor {
  readonly engineId: string
  readonly displayName: string
  readonly protocol: HostEngineProtocol
  readonly available: boolean
  readonly capabilities: HostRuntimeCapabilities
  readonly authStatus?: HostEngineAuthStatus
  readonly maxMcpSchemaBytes?: number
  readonly defaultMcpServerNames?: readonly string[]
}

export interface HostEnginesListResponse {
  readonly engines: readonly HostRuntimeEngineDescriptor[]
}

/** Canonical session lifecycle states exposed by the unified host runtime API. */
export const HOST_SESSION_STATES = [
  'idle',
  'running',
  'approval',
  'question',
  'archived',
  'error',
] as const

export type HostSessionState = (typeof HOST_SESSION_STATES)[number]

/** Narrow an arbitrary value to a canonical `HostSessionState`. */
export function parseHostSessionState(value: unknown): HostSessionState | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_SESSION_STATES.find((state) => state === normalized)
}

export type HostSessionOrigin = 'user' | 'subagent'

export type HostSessionSubagentMode = 'one-shot' | 'continuable' | 'external' | 'unknown'

export interface HostPendingPermissionSummary {
  readonly requestId: string
  readonly toolName: string
  readonly callId?: string
  readonly title?: string
  readonly reason?: string
  readonly command?: string
  readonly rawInput?: unknown
  readonly options?: readonly MetisPermissionRequestOption[]
  readonly createdAtMs?: number
}

export interface HostSessionUsageSummary {
  readonly contextUsedTokens?: number
  readonly contextWindowTokens?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly cacheHitPct?: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
  readonly costUsd?: number
  readonly costCurrency?: string
  readonly systemTokens?: number
  readonly toolsTokens?: number
  readonly messageTokens?: number
}

export interface HostSessionTelemetrySummary {
  readonly turnId?: string
  readonly startedAtMs?: number
  readonly completedAtMs?: number
  readonly tokPerSec?: number
  readonly ttftMs?: number
  readonly llmMs?: number
  readonly toolMs?: number
  readonly durationMs?: number
  readonly toolCallCount?: number
  readonly outputChars?: number
  readonly stopReason?: string
  readonly usage?: HostSessionUsageSummary
}

export interface HostSubagentTimingSummary {
  readonly settledMs: number
  readonly active?: {
    readonly since: number
    readonly through: number
  }
  readonly lastTurnCompleted?: boolean
}

export interface HostSubagentChildSummary {
  readonly id: string
  readonly createdAt?: number
  readonly mode: HostSessionSubagentMode
  readonly label?: string
  readonly name?: string
}

export interface HostSessionSummary {
  readonly sessionId: string
  readonly engineId: string
  readonly engineDisplayName?: string
  readonly protocol: HostEngineProtocol
  readonly cwd: string
  readonly workspaceId?: string
  readonly title?: string
  readonly state: HostSessionState
  readonly archived: boolean
  readonly archivedAtMs?: number
  readonly pinned?: boolean
  readonly blank?: boolean
  readonly agentAvailable?: boolean
  readonly agentPreset?: string
  readonly cwdExists?: boolean
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly branch?: string
  readonly createdAtMs?: number
  readonly lastActivityMs?: number
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
  readonly permissionMode?: HostPermissionMode
  readonly lastSeq?: number
  readonly asOfSeq?: number
  readonly queuedCount?: number
  readonly tier?: string
  readonly configOptions?: readonly HostSessionConfigOption[]
  readonly availableCommands?: readonly HostSlashCommandDescriptor[]
  readonly pendingPermissions?: readonly HostPendingPermissionSummary[]
  readonly usage?: HostSessionUsageSummary
  readonly lastTelemetry?: HostSessionTelemetrySummary
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly subagentMode?: HostSessionSubagentMode
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly subagentCanCancel?: boolean
  readonly subagentTiming?: HostSubagentTimingSummary
  readonly subagentChildren?: readonly HostSubagentChildSummary[]
  readonly plan?: MetisPlanSnapshot | null
  readonly pendingQuestions?: readonly HostPendingQuestion[]
  readonly forkedFromSessionId?: string
  readonly forkedAtSeq?: number
  readonly forkedAtCursorId?: string
  readonly latestCursorId?: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServerNames?: readonly string[]
  readonly artifactCount?: number
  readonly artifacts?: readonly MetisSessionArtifact[]
  readonly capabilities: HostRuntimeCapabilities
}

export interface HostSessionsListResponse {
  readonly sessions: readonly HostSessionSummary[]
}

export interface HostCreateSessionRequest {
  readonly provider?: string
  readonly cwd?: string
  readonly workspaceId?: string
  readonly sessionId?: string
  readonly agentPreset?: string
  readonly title?: string
  readonly permissionMode?: HostPermissionMode
  readonly model?: string
  readonly reasoningEffort?: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServerNames?: readonly string[]
  readonly mcpServers?: readonly unknown[]
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly branch?: string
}

export interface HostCreateSessionResponse {
  readonly ok: true
  readonly sessionId: string
  readonly session?: HostSessionSummary
}

/** Canonical prompt delivery modes supported by runtime engines. */
export const HOST_PROMPT_DELIVERY_MODES = ['send', 'queue', 'steer'] as const

export type HostPromptDeliveryMode = (typeof HOST_PROMPT_DELIVERY_MODES)[number]

/** Narrow an arbitrary value to a canonical `HostPromptDeliveryMode`. */
export function parseHostPromptDeliveryMode(value: unknown): HostPromptDeliveryMode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_PROMPT_DELIVERY_MODES.find((mode) => mode === normalized)
}

export interface MetisPromptImageAttachment {
  readonly type: 'image'
  readonly mediaType: string
  readonly data: string
  readonly name?: string
}

export interface MetisPromptFileAttachment {
  readonly type: 'file'
  readonly receiptId?: string
  readonly name?: string
  readonly mediaType?: string
  readonly data?: string
}

export type MetisPromptAttachment = MetisPromptImageAttachment | MetisPromptFileAttachment

export interface MetisPromptResourceLink {
  readonly uri: string
  readonly name?: string
  readonly mediaType?: string
}

export interface MetisMessageAttachment {
  readonly type: 'image' | 'file'
  readonly attachmentId?: string
  readonly mediaType?: string
  readonly name?: string
  readonly bytes?: number
  readonly width?: number
  readonly height?: number
  readonly originalDimensions?: {
    readonly width: number
    readonly height: number
  }
  readonly data?: string
}

export interface HostSessionPromptRequest {
  readonly sessionId: string
  readonly text: string
  readonly attachments?: readonly MetisPromptAttachment[]
  readonly resourceLinks?: readonly MetisPromptResourceLink[]
  readonly mode?: HostPromptDeliveryMode
  readonly requestId?: string
  readonly isSubagent?: boolean
  readonly subagentMode?: string
  readonly clientTimeZone?: string
}

export interface HostSessionPromptResponse {
  readonly ok: true
  readonly accepted: boolean
  readonly sessionId: string
  readonly turnId?: string
}

export interface HostSessionCancelRequest {
  readonly sessionId: string
  readonly isSubagent?: boolean
}

export interface HostSessionCancelResponse {
  readonly ok: true
  readonly sessionId: string
  readonly cancelled: boolean
}

export interface HostSessionConfigRequest {
  readonly sessionId: string
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly configId?: string
  readonly value?: string | boolean
}

export interface HostSessionConfigResponse {
  readonly ok: true
  readonly sessionId: string
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly configOptions?: readonly HostSessionConfigOption[]
  readonly session?: HostSessionSummary
}

export interface HostSessionArchiveRequest {
  readonly sessionId: string
  readonly stopActivity?: boolean
}

export interface HostSessionRestoreRequest {
  readonly sessionId: string
}

export interface HostSessionDeleteRequest {
  readonly sessionId: string
  readonly force?: boolean
}

export interface HostSessionMutationResponse {
  readonly ok: true
  readonly sessionId: string
  readonly session?: HostSessionSummary
  readonly affectedSessionIds?: readonly string[]
}

export interface HostSessionForkRequest {
  readonly sessionId: string
  readonly cursorId?: string
  readonly atSeq?: number
  readonly allowMigration?: boolean
  readonly title?: string
  readonly cwd?: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServers?: readonly unknown[]
}

export interface HostSessionForkResponse {
  readonly ok: boolean
  readonly supported: boolean
  readonly session?: HostSessionSummary
  readonly sessionId?: string
  readonly forkedFromSessionId?: string
  readonly forkedAtSeq?: number
  readonly forkedAtCursorId?: string
  readonly message?: string
}

export interface HostSessionRewindRequest {
  readonly sessionId: string
  readonly cursorId?: string
  readonly messageId?: string
}

export interface HostSessionRewindResponse {
  readonly ok: boolean
  readonly supported: boolean
  readonly sessionId: string
  readonly cursorId?: string
  readonly rewindsFiles?: boolean
  readonly truncatedFromSeq?: number
  readonly configOptions?: readonly HostSessionConfigOption[]
  readonly session?: HostSessionSummary
  readonly message?: string
}

export const HOST_PERMISSION_DECISIONS = [
  'allow_once',
  'allow_session',
  'reject',
  'cancel',
] as const

export type HostPermissionDecision = (typeof HOST_PERMISSION_DECISIONS)[number]

/** Narrow an arbitrary value to a canonical `HostPermissionDecision`. */
export function parseHostPermissionDecision(value: unknown): HostPermissionDecision | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_PERMISSION_DECISIONS.find((decision) => decision === normalized)
}

export interface HostRespondPermissionRequest {
  readonly sessionId: string
  readonly requestId: string
  readonly decision: HostPermissionDecision
  readonly optionId?: string
  readonly rememberSession?: boolean
}

export interface HostRespondPermissionResponse {
  readonly ok: true
  readonly sessionId: string
  readonly requestId: string
  readonly decision: string
  readonly session?: HostSessionSummary
}

export interface HostSessionAttachmentRequest {
  readonly sessionId: string
  readonly attachmentId: string
  readonly mediaType?: string
  readonly bytes?: number
  readonly width?: number
  readonly height?: number
  readonly name?: string
  readonly originalWidth?: number
  readonly originalHeight?: number
}

export interface HostSessionAttachmentResponse {
  readonly ok: true
  readonly attachment: MetisMessageAttachment
  readonly data: string
}

export type SlashCommandSource = 'metis' | 'engine' | 'skill'

export type SlashCommandExecutionKind = 'action' | 'prompt'

export interface SlashCommandDescriptor {
  /** Canonical command name without leading `/`. */
  readonly name: string
  readonly description: string
  readonly source: SlashCommandSource
  readonly aliases?: readonly string[]
  readonly inputHint?: string
  readonly acceptsAttachments?: boolean
  readonly executionKind: SlashCommandExecutionKind
}

export type HostSlashCommandDescriptor = SlashCommandDescriptor

export interface SlashCommandListQuery {
  readonly sessionId?: string
  readonly provider?: string
  readonly cwd?: string
}

export interface SlashCommandListResponse {
  readonly commands: readonly SlashCommandDescriptor[]
}

export interface SlashCommandExecuteRequest {
  readonly sessionId: string
  readonly line: string
}

export type SlashCommandOutcome = 'executed' | 'dispatched' | 'unmatched' | 'error'

export interface SlashCommandStatePatch {
  readonly permissionMode?: HostPermissionMode
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

export interface SlashCommandExecuteResult {
  readonly outcome: SlashCommandOutcome
  readonly commandName?: string
  readonly message?: string
  readonly statePatch?: SlashCommandStatePatch
}

export interface HostSetPermissionModeRequest {
  readonly sessionId: string
  readonly mode: HostPermissionMode
}

export interface HostSetPermissionModeResponse {
  readonly ok: true
  readonly sessionId: string
  readonly mode: HostPermissionMode
}

// ---------------------------------------------------------------------------
// Structured Plan, Generic Config Options, and Elicitation / Question Contracts
// ---------------------------------------------------------------------------

/** Canonical lifecycle statuses for an agent plan entry. */
export const METIS_PLAN_ENTRY_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'cancelled',
  'failed',
] as const

export type MetisPlanEntryStatus = (typeof METIS_PLAN_ENTRY_STATUSES)[number]

/** Narrow an arbitrary value to a canonical `MetisPlanEntryStatus`. */
export function parseMetisPlanEntryStatus(value: unknown): MetisPlanEntryStatus | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_PLAN_ENTRY_STATUSES.find((status) => status === normalized)
}

/** Canonical priority levels for an agent plan entry. */
export const METIS_PLAN_ENTRY_PRIORITIES = ['high', 'medium', 'low'] as const

export type MetisPlanEntryPriority = (typeof METIS_PLAN_ENTRY_PRIORITIES)[number]

/** Narrow an arbitrary value to a canonical `MetisPlanEntryPriority`. */
export function parseMetisPlanEntryPriority(value: unknown): MetisPlanEntryPriority | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_PLAN_ENTRY_PRIORITIES.find((priority) => priority === normalized)
}

export interface MetisPlanEntry {
  readonly id?: string
  readonly content: string
  readonly priority?: MetisPlanEntryPriority
  readonly status: MetisPlanEntryStatus
}

export interface MetisPlanSnapshot {
  readonly planId?: string
  readonly title?: string
  readonly entries: readonly MetisPlanEntry[]
  readonly updatedAtMs?: number
}

/** Canonical generic session config option types beyond canonical model/effort/mode. */
export const HOST_SESSION_CONFIG_OPTION_TYPES = ['select', 'boolean'] as const

export type HostSessionConfigOptionType = (typeof HOST_SESSION_CONFIG_OPTION_TYPES)[number]

/** Narrow an arbitrary value to a canonical `HostSessionConfigOptionType`. */
export function parseHostSessionConfigOptionType(
  value: unknown,
): HostSessionConfigOptionType | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_SESSION_CONFIG_OPTION_TYPES.find((type) => type === normalized)
}

export interface HostSessionConfigChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly group?: string
}

export type HostSessionConfigOptionChoice = HostSessionConfigChoice

export interface HostSessionConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: string
  readonly type: HostSessionConfigOptionType
  readonly currentValue: string | boolean
  readonly defaultValue?: string | boolean
  readonly options?: readonly HostSessionConfigChoice[]
}

/** Canonical interaction modes for unified host questions & ACP elicitations. */
export const METIS_QUESTION_MODES = ['choice', 'form', 'url'] as const

export type MetisQuestionMode = (typeof METIS_QUESTION_MODES)[number]

/** Narrow an arbitrary value to a canonical `MetisQuestionMode`. */
export function parseMetisQuestionMode(value: unknown): MetisQuestionMode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_QUESTION_MODES.find((mode) => mode === normalized)
}

/** Canonical user decision actions for elicitation / question replies. */
export const METIS_ELICITATION_ACTIONS = ['accept', 'decline', 'cancel'] as const

export type MetisElicitationAction = (typeof METIS_ELICITATION_ACTIONS)[number]

/** Narrow an arbitrary value to a canonical `MetisElicitationAction`. */
export function parseMetisElicitationAction(value: unknown): MetisElicitationAction | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_ELICITATION_ACTIONS.find((action) => action === normalized)
}

export type HostElicitationStringFormat = 'password' | 'uri' | 'email' | 'date' | 'date-time'

export interface HostElicitationFieldSchema {
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array'
  readonly title?: string
  readonly description?: string
  readonly format?: HostElicitationStringFormat | string
  readonly enum?: readonly string[]
  readonly enumNames?: readonly string[]
  readonly minLength?: number
  readonly maxLength?: number
  readonly minimum?: number
  readonly maximum?: number
  readonly default?: string | number | boolean | readonly string[]
  readonly items?: {
    readonly type?: 'string'
    readonly enum?: readonly string[]
    readonly enumNames?: readonly string[]
  }
}

export interface HostElicitationFormSchema {
  readonly type: 'object'
  readonly title?: string
  readonly description?: string
  readonly properties: Readonly<Record<string, HostElicitationFieldSchema>>
  readonly required?: readonly string[]
}

export interface HostPendingQuestion {
  readonly requestId: string
  readonly sessionId: string
  readonly mode: MetisQuestionMode
  readonly title?: string
  readonly message?: string
  readonly prompt?: string
  readonly url?: string
  readonly schema?: HostElicitationFormSchema
  readonly awaitingExternal?: boolean
  readonly createdAtMs?: number
  readonly source?: 'dsh' | 'acp'
}

export interface HostSessionQuestionReplyRequest {
  readonly sessionId: string
  readonly requestId: string
  readonly action?: MetisElicitationAction
  readonly content?: Readonly<Record<string, unknown>>
  readonly answers?: Readonly<Record<string, unknown>>
}

export interface HostSessionQuestionReplyResponse {
  readonly ok: true
  readonly sessionId: string
  readonly requestId: string
  readonly action?: MetisElicitationAction
}

export interface ExternalElicitationUrlCheck {
  readonly safe: boolean
  readonly url?: string
  readonly origin?: string
  readonly host?: string
  readonly protocol?: 'https:' | 'http:'
  readonly isLocalhost?: boolean
  readonly reason?: string
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1'
}

/**
 * Validate and sanitize an external elicitation URL (e.g. OAuth / login handoff).
 * - Allows `https://` URLs (`safe: true`).
 * - Allows loopback `http://localhost`, `http://127.0.0.1`, and `http://[::1]`
 *   with `isLocalhost: true` so local callbacks work with an explicit UI warning.
 * - Rejects `javascript:`, `file:`, `data:`, `vbscript:`, `blob:`, and remote `http://`.
 */
export function sanitizeExternalElicitationUrl(rawUrl: string): ExternalElicitationUrlCheck {
  if (typeof rawUrl !== 'string') {
    return { safe: false, reason: 'URL must be a string' }
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    return { safe: false, reason: 'URL contains control characters' }
  }
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { safe: false, reason: 'URL is empty' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { safe: false, reason: 'Invalid URL' }
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { safe: false, reason: `Disallowed URL protocol: ${parsed.protocol}` }
  }
  if (!parsed.hostname) {
    return { safe: false, reason: 'URL is missing a hostname' }
  }

  const localhost = isLoopbackHostname(parsed.hostname)
  if (parsed.protocol === 'http:' && !localhost) {
    return { safe: false, reason: 'Remote http:// URLs are not allowed; use https://' }
  }

  return {
    safe: true,
    url: parsed.href,
    origin: parsed.origin,
    host: parsed.host,
    protocol: parsed.protocol,
    isLocalhost: localhost,
  }
}

// ---------------------------------------------------------------------------
// Provider-Neutral Quota Contract
// ---------------------------------------------------------------------------

/** Sources from which a provider quota snapshot can be obtained. */
export const QUOTA_SOURCE_KINDS = [
  'acp_protocol',
  'cli_probe',
  'provider_api',
  'local_estimate',
] as const

export type QuotaSourceKind = (typeof QUOTA_SOURCE_KINDS)[number]

/** Narrow an arbitrary value to a canonical `QuotaSourceKind`. */
export function parseQuotaSourceKind(value: unknown): QuotaSourceKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return QUOTA_SOURCE_KINDS.find((kind) => kind === normalized)
}

/** High-level health/availability status of a provider quota snapshot. */
export const QUOTA_SNAPSHOT_STATUSES = [
  'ok',
  'degraded',
  'auth_required',
  'ineligible',
  'unavailable',
] as const

export type QuotaSnapshotStatus = (typeof QUOTA_SNAPSHOT_STATUSES)[number]

/** Narrow an arbitrary value to a canonical `QuotaSnapshotStatus`. */
export function parseQuotaSnapshotStatus(value: unknown): QuotaSnapshotStatus | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return QUOTA_SNAPSHOT_STATUSES.find((status) => status === normalized)
}

/** Aggregate availability state of a quota pool. */
export const QUOTA_POOL_STATES = ['available', 'exhausted', 'unavailable'] as const

export type QuotaPoolState = (typeof QUOTA_POOL_STATES)[number]

/** Narrow an arbitrary value to a canonical `QuotaPoolState`. */
export function parseQuotaPoolState(value: unknown): QuotaPoolState | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return QUOTA_POOL_STATES.find((state) => state === normalized)
}

/** Threshold status of a single quota meter. */
export const QUOTA_METER_STATUSES = ['ok', 'warning', 'exceeded', 'unavailable'] as const

export type QuotaMeterStatus = (typeof QUOTA_METER_STATUSES)[number]

/** Narrow an arbitrary value to a canonical `QuotaMeterStatus`. */
export function parseQuotaMeterStatus(value: unknown): QuotaMeterStatus | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return QUOTA_METER_STATUSES.find((status) => status === normalized)
}

/** Canonical error codes for quota retrieval failures. */
export const QUOTA_ERROR_CODES = [
  'AUTH_REQUIRED',
  'INELIGIBLE',
  'CLI_NOT_FOUND',
  'PROBE_TIMEOUT',
  'PARSE_FAILED',
  'RATE_LIMITED',
  'UNSUPPORTED',
  'UNKNOWN',
] as const

export type QuotaErrorCode = (typeof QUOTA_ERROR_CODES)[number]

/** Narrow an arbitrary value to a canonical `QuotaErrorCode`. */
export function parseQuotaErrorCode(value: unknown): QuotaErrorCode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toUpperCase()
  return QUOTA_ERROR_CODES.find((code) => code === normalized)
}

export interface QuotaMeter {
  readonly meterId: string
  readonly label?: string
  readonly window?: string
  readonly usedPercent?: number
  readonly remainingPercent?: number
  readonly usedAmount?: number
  readonly limitAmount?: number
  readonly remainingAmount?: number
  readonly unit?: string
  readonly resetsAt?: string
  readonly status?: QuotaMeterStatus
}

export interface QuotaPool {
  readonly poolId: string
  readonly label?: string
  readonly description?: string
  readonly url?: string
  readonly informational?: boolean
  readonly state: QuotaPoolState
  readonly models?: readonly string[]
  readonly meters: readonly QuotaMeter[]
}

/** Reserved optional summary for credit-backed plans (unused by default). */
export interface QuotaCreditsSummary {
  readonly balance?: number
  readonly currency?: string
  readonly unit?: string
  readonly resetsAt?: string
}

export interface ProviderQuotaSnapshot {
  readonly sourceKey: string
  readonly engineId?: string
  readonly providerId?: string
  readonly displayName?: string
  readonly source: QuotaSourceKind
  readonly status: QuotaSnapshotStatus
  readonly fetchedAt: number
  readonly capturedAtMs?: number
  readonly pools: readonly QuotaPool[]
  readonly tier?: {
    readonly id: string
    readonly name: string
    readonly upgradeUri?: string
  }
  readonly credits?: QuotaCreditsSummary
  readonly errorCode?: QuotaErrorCode
  readonly errorMessage?: string
  readonly verificationUrl?: string
  readonly refreshing?: boolean
  readonly cooldownUntilMs?: number
}

export interface HostQuotasResponse {
  readonly quotas: readonly ProviderQuotaSnapshot[]
  readonly revision: number
}

export interface HostQuotaRefreshRequest {
  readonly sourceKey?: string
  readonly mode?: 'manual' | 'auto'
}

// ---------------------------------------------------------------------------
// Provider-Neutral Session Artifact Contract
// ---------------------------------------------------------------------------

/** Canonical preview/content kinds for unified session artifacts. */
export const METIS_ARTIFACT_KINDS = ['markdown', 'image', 'text'] as const

export type MetisSessionArtifactKind = (typeof METIS_ARTIFACT_KINDS)[number]

/** Narrow an arbitrary value to a canonical `MetisSessionArtifactKind`. */
export function parseMetisSessionArtifactKind(
  value: unknown,
): MetisSessionArtifactKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_ARTIFACT_KINDS.find((kind) => kind === normalized)
}

/** Canonical provenance sources for unified session artifacts across Metis engines. */
export const METIS_ARTIFACT_SOURCES = ['agy-brain', 'acp-resource', 'metis-file'] as const

export type MetisSessionArtifactSource = (typeof METIS_ARTIFACT_SOURCES)[number]

/** Narrow an arbitrary value to a canonical `MetisSessionArtifactSource`. */
export function parseMetisSessionArtifactSource(
  value: unknown,
): MetisSessionArtifactSource | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_ARTIFACT_SOURCES.find((source) => source === normalized)
}

export interface MetisSessionArtifact {
  readonly id: string
  readonly sessionId: string
  readonly name: string
  readonly title?: string
  readonly summary?: string
  readonly artifactType?: string
  readonly kind: MetisSessionArtifactKind
  readonly relativePath: string
  readonly mimeType: string
  readonly bytes: number
  readonly updatedAtMs: number
  readonly revision: string
  readonly source: MetisSessionArtifactSource
}

export interface MetisSessionArtifactContent {
  readonly artifact: MetisSessionArtifact
  readonly encoding: 'utf8' | 'base64'
  readonly content: string
  readonly truncated?: boolean
}

export interface HostSessionArtifactsQuery {
  readonly sessionId: string
}

export interface HostSessionArtifactsResponse {
  readonly sessionId: string
  readonly artifacts: readonly MetisSessionArtifact[]
}

export interface HostSessionArtifactReadQuery {
  readonly sessionId: string
  readonly artifactId?: string
  readonly relativePath?: string
}

export interface HostSessionArtifactReadResponse {
  readonly content: MetisSessionArtifactContent | null
}

// ---------------------------------------------------------------------------
// Phase 3: Unified Session Event Envelope (`MetisSessionEvent`)
// ---------------------------------------------------------------------------

export interface MetisSessionEventBase {
  readonly seq: number
  readonly sessionId: string
  readonly protocol: HostEngineProtocol
  readonly timestampMs: number
}

export interface MetisPermissionRequestOption {
  readonly optionId: string
  readonly label: string
  readonly kind?: string
}

export interface MetisUserMessageEvent extends MetisSessionEventBase {
  readonly kind: 'user_message'
  readonly id?: string
  readonly text: string
  readonly attachments?: readonly MetisMessageAttachment[]
  readonly mode?: HostPromptDeliveryMode
  readonly subagentRole?: 'delegated_task'
  readonly isChunk?: boolean
  readonly senderSessionId?: string
}

export interface MetisAssistantDeltaEvent extends MetisSessionEventBase {
  readonly kind: 'assistant_delta'
  readonly messageId?: string
  readonly text: string
  readonly subagentRole?: 'child_reply'
  readonly senderSessionId?: string
}

export interface MetisAssistantMessageEvent extends MetisSessionEventBase {
  readonly kind: 'assistant_message'
  readonly id?: string
  readonly text: string
  readonly thinking?: string
  readonly reasoningTokens?: number
  readonly turnNumber?: number
  readonly subagentRole?: 'child_reply'
  readonly senderSessionId?: string
}

export interface MetisThinkingDeltaEvent extends MetisSessionEventBase {
  readonly kind: 'thinking_delta'
  readonly messageId?: string
  readonly text: string
}

export interface MetisToolCallEvent extends MetisSessionEventBase {
  readonly kind: 'tool_call'
  readonly callId: string
  readonly name: string
  readonly toolKind?: string
  readonly summary?: string
  readonly status: 'running' | 'done' | 'error'
  readonly inputPreview?: string
  readonly outputPreview?: string
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly durationMs?: number
  readonly exitCode?: number
  readonly isSubagent?: boolean
  readonly childSessionId?: string
}

export interface MetisPermissionRequestEvent extends MetisSessionEventBase {
  readonly kind: 'permission_request'
  readonly requestId: string
  readonly toolName?: string
  readonly title?: string
  readonly command?: string
  readonly risk?: 'low' | 'medium' | 'high'
  readonly options?: readonly MetisPermissionRequestOption[]
}

export interface MetisPermissionResolvedEvent extends MetisSessionEventBase {
  readonly kind: 'permission_resolved'
  readonly requestId: string
  readonly decision: string
  readonly note?: string
}

export interface MetisCommandReceiptEvent extends MetisSessionEventBase {
  readonly kind: 'command_receipt'
  readonly commandId?: string
  readonly name: string
  readonly args?: string
  readonly status: 'running' | 'success' | 'error'
  readonly text?: string
}

export interface MetisAvailableCommandsEvent extends MetisSessionEventBase {
  readonly kind: 'available_commands'
  readonly commands: readonly SlashCommandDescriptor[]
}

export interface MetisStateChangeEvent extends MetisSessionEventBase {
  readonly kind: 'state_change'
  readonly state?: HostSessionState
  readonly permissionMode?: HostPermissionMode
  readonly model?: string
  readonly effort?: string
  readonly title?: string
  readonly configOptions?: readonly HostSessionConfigOption[]
}

/** Canonical severity levels for protocol-level system notices. */
export const METIS_NOTICE_SEVERITIES = ['info', 'warning', 'error'] as const

export type MetisNoticeSeverity = (typeof METIS_NOTICE_SEVERITIES)[number]

/** Narrow an arbitrary value to a canonical `MetisNoticeSeverity`. */
export function parseMetisNoticeSeverity(value: unknown): MetisNoticeSeverity | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_NOTICE_SEVERITIES.find((severity) => severity === normalized)
}

/** Canonical lifecycle statuses for context compaction events. */
export const METIS_COMPACTION_STATUSES = ['started', 'completed', 'failed'] as const

export type MetisCompactionStatus = (typeof METIS_COMPACTION_STATUSES)[number]

/** Narrow an arbitrary value to a canonical `MetisCompactionStatus`. */
export function parseMetisCompactionStatus(value: unknown): MetisCompactionStatus | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_COMPACTION_STATUSES.find((status) => status === normalized)
}

export interface MetisSessionUsage {
  readonly contextUsedTokens?: number
  readonly contextWindowTokens?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly cacheHitPct?: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
  readonly costUsd?: number
  readonly costCurrency?: string
  readonly tokPerSec?: number
  readonly ttftMs?: number
  readonly llmMs?: number
  readonly toolMs?: number
  readonly durationMs?: number
  readonly stopReason?: string
}

export interface MetisTurnTelemetry {
  readonly tokPerSec?: number
  readonly ttftMs?: number
  readonly llmMs?: number
  readonly toolMs?: number
  readonly totalMs?: number
  readonly outputTokens?: number
  readonly thinkingMs?: number
}

export interface MetisUsageEvent extends MetisSessionEventBase {
  readonly kind: 'usage'
  readonly contextUsedTokens?: number
  readonly contextWindowTokens?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly cacheHitPct?: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
  readonly costUsd?: number
  readonly costCurrency?: string
  readonly tokPerSec?: number
  readonly ttftMs?: number
  readonly llmMs?: number
  readonly toolMs?: number
  readonly durationMs?: number
  readonly stopReason?: string
}

export interface MetisTurnCompleteEvent extends MetisSessionEventBase {
  readonly kind: 'turn_complete'
  readonly stopReason?: string
  readonly error?: string
}

export interface MetisSystemNoticeEvent extends MetisSessionEventBase {
  readonly kind: 'system_notice'
  readonly id?: string
  readonly label: string
  readonly detail: string
  readonly form?: string
  readonly severity?: MetisNoticeSeverity
  readonly title?: string
  readonly code?: string
  readonly actionUrl?: string
  readonly subagentRole?: 'system'
  readonly isChunk?: boolean
  readonly senderSessionId?: string
}

export interface MetisCompactionEvent extends MetisSessionEventBase {
  readonly kind: 'compaction_update'
  readonly compactionId?: string
  readonly status: MetisCompactionStatus
  readonly beforeTokens?: number
  readonly afterTokens?: number
  readonly summary?: string
  readonly errorMessage?: string
}

export interface MetisQuotaUpdateEvent extends MetisSessionEventBase {
  readonly kind: 'quota_update'
  readonly quota: ProviderQuotaSnapshot
}

export interface MetisPlanUpdateEvent extends MetisSessionEventBase {
  readonly kind: 'plan_update'
  readonly plan: MetisPlanSnapshot | null
  readonly entries: readonly MetisPlanEntry[]
  readonly planId?: string
  readonly removed?: boolean
}

export interface MetisQuestionRequestEvent extends MetisSessionEventBase {
  readonly kind: 'question_request'
  readonly requestId: string
  readonly mode: MetisQuestionMode
  readonly title?: string
  readonly message?: string
  readonly prompt?: string
  readonly url?: string
  readonly schema?: HostElicitationFormSchema
  readonly awaitingExternal?: boolean
  readonly source?: 'dsh' | 'acp'
}

export interface MetisQuestionResolvedEvent extends MetisSessionEventBase {
  readonly kind: 'question_resolved'
  readonly requestId: string
  readonly action?: MetisElicitationAction
  readonly status?: 'resolved' | 'cancelled' | 'declined' | 'completed'
  readonly content?: Readonly<Record<string, unknown>>
  readonly note?: string
}

export interface MetisSubagentEvent extends MetisSessionEventBase {
  readonly kind: 'subagent'
  readonly childSessionId: string
  readonly driverChildSessionId?: string
  readonly title?: string
  readonly description?: string
  readonly cwd?: string
  readonly state?: HostSessionState
  readonly subagentMode?: HostSessionSubagentMode
  readonly stopReason?: string
  readonly errorMessage?: string
  readonly canCancel?: boolean
  readonly source?: string
  readonly model?: string
  readonly effort?: string
  readonly usage?: HostSessionUsageSummary
  readonly payload?: unknown
}

export interface MetisCursorUpdateEvent extends MetisSessionEventBase {
  readonly kind: 'cursor_update'
  readonly cursorId: string
  readonly messageId?: string
  readonly turnIndex?: number
}

export interface MetisArtifactUpdateEvent extends MetisSessionEventBase {
  readonly kind: 'artifact_update'
  readonly artifacts: readonly MetisSessionArtifact[]
  readonly changedIds?: readonly string[]
}

export type MetisSessionEvent =
  | MetisUserMessageEvent
  | MetisAssistantDeltaEvent
  | MetisAssistantMessageEvent
  | MetisThinkingDeltaEvent
  | MetisToolCallEvent
  | MetisPermissionRequestEvent
  | MetisPermissionResolvedEvent
  | MetisQuestionRequestEvent
  | MetisQuestionResolvedEvent
  | MetisCommandReceiptEvent
  | MetisAvailableCommandsEvent
  | MetisStateChangeEvent
  | MetisUsageEvent
  | MetisTurnCompleteEvent
  | MetisSystemNoticeEvent
  | MetisCompactionEvent
  | MetisQuotaUpdateEvent
  | MetisPlanUpdateEvent
  | MetisSubagentEvent
  | MetisCursorUpdateEvent
  | MetisArtifactUpdateEvent

export interface HostSessionEventsEngineSummary {
  readonly engineId: string
  readonly displayName?: string
  readonly protocol?: HostEngineProtocol
  readonly tier?: {
    readonly id: string
    readonly name: string
    readonly upgradeUri?: string
  }
  readonly quota?: ProviderQuotaSnapshot
  readonly quotaCooldownUntilMs?: number
  readonly capabilities?: HostRuntimeCapabilities
  readonly authStatus?: HostEngineAuthStatus
}

export interface HostSessionEventsQuery {
  readonly sessionId: string
  readonly sinceSeq?: number
  readonly limit?: number
  /** Optional long-poll wait window in milliseconds (server clamps to `[0, 25_000]`). */
  readonly waitMs?: number
  /** When `false`, serialized as `includeMeta=0` so server omits bulky unchanged metadata. */
  readonly includeMeta?: boolean
  /** Client's last observed `metaVersion`; server includes fresh metadata if current version differs. */
  readonly metaVersion?: string
}

export type HostSessionEventsRequest = HostSessionEventsQuery

export interface HostSessionEventsResponse {
  readonly sessionId: string
  readonly protocol: HostEngineProtocol
  readonly events: readonly MetisSessionEvent[]
  readonly lastSeq: number
  readonly hasMore: boolean
  readonly truncated?: boolean
  readonly state?: HostSessionState
  readonly permissionMode?: HostPermissionMode
  readonly model?: string
  readonly effort?: string
  readonly title?: string
  readonly plan?: MetisPlanSnapshot | null
  readonly configOptions?: readonly HostSessionConfigOption[]
  readonly pendingQuestions?: readonly HostPendingQuestion[]
  readonly availableCommands?: readonly SlashCommandDescriptor[]
  readonly pendingPermissions?: readonly HostPendingPermissionSummary[]
  readonly usage?: HostSessionUsageSummary
  readonly lastTelemetry?: HostSessionTelemetrySummary
  readonly turnTelemetry?: MetisTurnTelemetry
  readonly quota?: ProviderQuotaSnapshot
  readonly subagentChildren?: readonly HostSubagentChildSummary[]
  readonly subagentTiming?: HostSubagentTimingSummary
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly subagentCanCancel?: boolean
  readonly artifactCount?: number
  readonly artifacts?: readonly MetisSessionArtifact[]
  readonly capabilities?: HostRuntimeCapabilities
  readonly session?: HostSessionSummary
  readonly engine?: HostSessionEventsEngineSummary
  readonly metaVersion?: string
}

export interface ParsedSlashCommand {
  /** Normalized lowercase command name without leading `/` (preserves non-ASCII characters). */
  readonly name: string
  /** Original command name without leading `/` before case normalization. */
  readonly rawName: string
  /** Trimmed argument text after the command name (preserves internal newlines). */
  readonly args: string
  /**
   * Raw remainder text after the command name and its immediate separating
   * whitespace (`[\t \r\n]+`), preserving internal newlines and trailing whitespace.
   */
  readonly rawArgs: string
  /** Original input after `trimStart()`. */
  readonly line: string
}

const SLASH_COMMAND_LINE_RE = /^\/([\p{L}\p{N}_:-]+)(?:([\t \r\n]+)([\s\S]*))?$/u

/**
 * Parse a leading slash command line such as `/plan`, `/review:pr --strict`,
 * `/计划 第一行\n第二行`, or `  /Plan arg`.
 *
 * Returns `undefined` for non-commands, empty input, `//` comments, and file
 * paths containing `/` or `.` (e.g. `/usr/local/bin`, `/etc/hosts`, `/.env`).
 */
export function parseSlashCommandLine(input: string): ParsedSlashCommand | undefined {
  const line = input.trimStart()
  if (!line.startsWith('/') || line.startsWith('//')) return undefined

  const match = SLASH_COMMAND_LINE_RE.exec(line)
  if (!match) return undefined

  const rawName = match[1]
  if (!rawName) return undefined

  const rawArgs = match[3] ?? ''
  return {
    name: rawName.toLowerCase(),
    rawName,
    args: rawArgs.trim(),
    rawArgs,
    line,
  }
}

export * from './transport-errors.js'
