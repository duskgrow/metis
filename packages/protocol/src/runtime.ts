import {
  isMetisAgentsMcpServer,
  MCP_SYNTHETIC_INPUT_KEYS,
  type MetisMcpSemanticKind,
} from './tool-metadata.js'
import type {
  MetisCapabilityId,
  MetisOnAskPolicy,
  MetisSessionGrant,
} from './roles.js'
import type {
  AgentSkillDialect,
  MetisShadowedSkill,
  MetisSkillDetail,
  MetisSkillDiagnostic,
  MetisSkillLockEntry,
  MetisSkillScope,
  MetisSkillSecurityAudit,
  MetisSkillSourceType,
  MetisSkillSummary,
  MetisSkillTrustRecord,
  MetisSkillTrustStatus,
} from './skills.js'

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
  roles: '/api/metis/runtime/roles',
  skills: '/api/metis/runtime/skills',
  skillsInstall: '/api/metis/runtime/skills/install',
  skillsCheckUpdates: '/api/metis/runtime/skills/check-updates',
  skillsUpdate: '/api/metis/runtime/skills/update',
  skillsDiscoverLocal: '/api/metis/runtime/skills/discover-local',
  skillsAudit: '/api/metis/runtime/skills/audit',
  permissionsBaseline: '/api/metis/runtime/permissions',
  envSettings: '/api/metis/runtime/env-settings',
  defaultModel: '/api/metis/runtime/default-model',
  fastModel: '/api/metis/runtime/fast-model',
  fastSlots: '/api/metis/runtime/fast-slots',
  runtimeDrain: '/api/metis/runtime/drain',
  engineAuthStatus: '/api/metis/runtime/auth/status',
  engineAuthenticate: '/api/metis/runtime/auth/login',
  engineLogout: '/api/metis/runtime/auth/logout',
  engineAuthTerminal: '/api/metis/runtime/auth/terminal',
  commands: '/api/metis/commands',
  commandExecute: '/api/metis/commands/execute',
  sessions: '/api/metis/sessions',
  sessionPrompt: '/api/metis/sessions/prompt',
  sessionQueue: '/api/metis/sessions/queue',
  sessionCancel: '/api/metis/sessions/cancel',
  sessionConfig: '/api/metis/sessions/config',
  sessionPermissionMode: '/api/metis/sessions/permission-mode',
  sessionPermission: '/api/metis/sessions/permission',
  sessionGrants: '/api/metis/sessions/grants',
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

/** Canonical origins for host runtime sessions. */
export const HOST_SESSION_ORIGINS = ['user', 'subagent', 'sidecar'] as const

export type HostSessionOrigin = (typeof HOST_SESSION_ORIGINS)[number]

/** Narrow an arbitrary value to a canonical `HostSessionOrigin`. */
export function parseHostSessionOrigin(value: unknown): HostSessionOrigin | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_SESSION_ORIGINS.find((origin) => origin === normalized)
}

export type HostSessionSubagentMode = 'one-shot' | 'continuable' | 'external' | 'unknown'

/** Provenance of a subagent session across DSH-native, ACP-native, and Metis-delegated runtimes. */
export const HOST_SESSION_SUBAGENT_SOURCES = [
  'dsh-native',
  'protocol',
  'agy-brain',
  'metis-delegation',
] as const

export type HostSessionSubagentSource = (typeof HOST_SESSION_SUBAGENT_SOURCES)[number]

/** Narrow an arbitrary value to a canonical `HostSessionSubagentSource`. */
export function parseHostSessionSubagentSource(
  value: unknown,
): HostSessionSubagentSource | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_SESSION_SUBAGENT_SOURCES.find((source) => source === normalized)
}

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
  readonly strict?: boolean
  readonly capability?: MetisCapabilityId
  readonly diffPreview?: string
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
  readonly delegationDepth?: number
  readonly roleId?: string
  readonly roleName?: string
  readonly onAsk?: MetisOnAskPolicy
}

export interface HostQueuedMessageItem {
  readonly id: string
  readonly queue: 'next-turn' | 'next-step'
  readonly text: string
  readonly createdAt: number
}

/** Canonical kinds for Metis dynamic Work execution context injection envelopes. */
export const WORK_EXECUTION_CONTEXT_KINDS = [
  'work_snapshot',
  'work_transition',
  'work_delta',
  'review_feedback',
  'missing_outputs_nudge',
  'shaping_contract_nudge',
  'integration_rebase',
  'in_place_attribution',
  'host_restart_recovery',
] as const

export type WorkExecutionContextKind = (typeof WORK_EXECUTION_CONTEXT_KINDS)[number]

/** Canonical kinds for Metis unified Agent Skills execution context envelopes. */
export const SKILL_EXECUTION_CONTEXT_KINDS = [
  'skills_catalog',
  'skill_invocation',
] as const

export type SkillExecutionContextKind = (typeof SKILL_EXECUTION_CONTEXT_KINDS)[number]

/** Union of all canonical `<METIS_EXECUTION_CONTEXT>` envelope kinds. */
export type MetisExecutionContextKind = WorkExecutionContextKind | SkillExecutionContextKind

/** Narrow an arbitrary value to a canonical `WorkExecutionContextKind`. */
export function parseWorkExecutionContextKind(
  value: unknown,
): WorkExecutionContextKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_EXECUTION_CONTEXT_KINDS.find((kind) => kind === normalized)
}

/** Narrow an arbitrary value to any canonical `MetisExecutionContextKind`. */
export function parseMetisExecutionContextKind(
  value: unknown,
): MetisExecutionContextKind | undefined {
  const workKind = parseWorkExecutionContextKind(value)
  if (workKind) return workKind
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return SKILL_EXECUTION_CONTEXT_KINDS.find((kind) => kind === normalized)
}

/** Canonical delivery states for per-session Work execution context injection. */
export const HOST_WORK_CONTEXT_DELIVERY_MODES = [
  'pending_first_turn',
  'injected_execution_context',
  'transition_or_delta_queued',
  'unbound',
] as const

export type HostWorkContextDeliveryMode = (typeof HOST_WORK_CONTEXT_DELIVERY_MODES)[number]

/** Narrow an arbitrary value to a canonical `HostWorkContextDeliveryMode`. */
export function parseHostWorkContextDeliveryMode(
  value: unknown,
): HostWorkContextDeliveryMode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_WORK_CONTEXT_DELIVERY_MODES.find((mode) => mode === normalized)
}

/** Lightweight observability metadata describing a session's Work execution context injection state. */
export interface HostSessionWorkContextMeta {
  readonly workId: string
  readonly injected: boolean
  readonly deliveryMode: HostWorkContextDeliveryMode
  readonly injectedRevision: number
  readonly currentWorkRevision?: number
  readonly currentStage?: string
  readonly deliveredStage?: string
  readonly lastDeliveryKind?: WorkExecutionContextKind
  readonly stale?: boolean
  readonly byteLength: number
  readonly sections: readonly string[]
  readonly artifactCount: number
  readonly blockerCount: number
  readonly updatedAtMs?: number
}

export interface HostSessionSummary {
  readonly sessionId: string
  readonly engineId: string
  readonly engineDisplayName?: string
  readonly protocol: HostEngineProtocol
  readonly cwd: string
  readonly workspaceId?: string
  readonly workId?: string
  readonly workContextMeta?: HostSessionWorkContextMeta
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
  readonly roleId?: string
  readonly roleName?: string
  readonly onAsk?: MetisOnAskPolicy
  readonly sessionGrants?: readonly MetisSessionGrant[]
  readonly lastSeq?: number
  readonly asOfSeq?: number
  readonly queuedCount?: number
  readonly queuedMessages?: readonly HostQueuedMessageItem[]
  readonly queuePaused?: boolean
  readonly queuePausedReason?: 'host_restart' | 'recovery_failed'
  readonly tier?: string
  readonly configOptions?: readonly HostSessionConfigOption[]
  readonly availableCommands?: readonly HostSlashCommandDescriptor[]
  readonly pendingPermissions?: readonly HostPendingPermissionSummary[]
  readonly usage?: HostSessionUsageSummary
  readonly lastTelemetry?: HostSessionTelemetrySummary
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly subagentMode?: HostSessionSubagentMode
  readonly subagentSource?: HostSessionSubagentSource
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly delegationDepth?: number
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

export interface HostSessionsListQuery {
  readonly includeSidecar?: boolean
  readonly afterCatalogSeq?: number
  readonly waitMs?: number
}

export interface HostSessionsListResponse {
  readonly sessions: readonly HostSessionSummary[]
  readonly catalogSeq?: number
  readonly changed?: boolean
}

export interface HostCreateSessionRequest {
  readonly provider?: string
  readonly cwd?: string
  readonly workspaceId?: string
  readonly sessionId?: string
  readonly agentPreset?: string
  readonly title?: string
  readonly permissionMode?: HostPermissionMode
  readonly roleId?: string
  readonly onAsk?: MetisOnAskPolicy
  readonly model?: string
  readonly reasoningEffort?: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServerNames?: readonly string[]
  readonly mcpServers?: readonly unknown[]
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly branch?: string
  readonly origin?: 'subagent' | 'sidecar'
  readonly parentSessionId?: string
  readonly subagentMode?: HostSessionSubagentMode
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly delegationDepth?: number
  readonly isDelegatedTurn?: boolean
  readonly systemPromptAppend?: string
  readonly workId?: string
  readonly workContext?: string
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

export const METIS_PROMPT_IMAGE_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

export interface MetisPromptImageAttachment {
  readonly type: 'image'
  readonly mediaType: string
  readonly data: string
  readonly name?: string
}

export interface PromptImageAttachmentLimits {
  readonly maxImages: number
  readonly maxImageBytes: number
  readonly maxTotalBytes: number
}

/**
 * Bounded image budget shared by Work quick-summon dispatch / Sidecar Ask
 * requests (and enforced client-side before upload). Kept under the Work HTTP
 * 20 MiB body budget after base64 expansion.
 */
export const PROMPT_IMAGE_ATTACHMENT_LIMITS: PromptImageAttachmentLimits = {
  maxImages: 4,
  maxImageBytes: 3 * 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
}

/** Lenient cap used when re-reading persisted Sidecar Ask message history. */
export const PERSISTED_PROMPT_IMAGE_ATTACHMENT_LIMITS: PromptImageAttachmentLimits = {
  maxImages: 8,
  maxImageBytes: 10 * 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
}

export type ParsePromptImageAttachmentsResult =
  | { readonly ok: true; readonly attachments: readonly MetisPromptImageAttachment[] }
  | { readonly ok: false; readonly error: string }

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

/**
 * Ordered prompt content part preserving exact WYSIWYG ("所见即所发") interleaving
 * across text, media attachments, resource links, file references, pasted blocks, and quotes.
 */
export type MetisPromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly name: string
      readonly mimeType: string
      readonly dataBase64?: string
      readonly sizeBytes?: number
      readonly width?: number
      readonly height?: number
      readonly receiptId?: string
      readonly previewUrl?: string
    }
  | {
      readonly type: 'file'
      readonly name: string
      readonly mimeType: string
      readonly dataBase64?: string
      readonly sizeBytes?: number
      readonly receiptId?: string
    }
  | {
      readonly type: 'resource_link'
      readonly uri: string
      readonly name: string
      readonly mimeType?: string
      readonly title?: string
      readonly description?: string
      readonly sizeBytes?: number
    }
  | {
      readonly type: 'file_ref'
      readonly path: string
      readonly startLine?: number
      readonly endLine?: number
      readonly label?: string
      readonly snippet?: string
    }
  | {
      readonly type: 'pasted_text'
      readonly label: string
      readonly text: string
      readonly lineCount?: number
    }
  | {
      readonly type: 'quote'
      readonly text: string
      readonly source?: string
      readonly label?: string
    }

export const MAX_METIS_PROMPT_CONTENT_PARTS = 64
const MAX_METIS_PROMPT_PART_TEXT_CHARS = 1_000_000
const MAX_METIS_PROMPT_PART_BASE64_CHARS = 20 * 1024 * 1024
const MAX_METIS_PROMPT_PART_META_CHARS = 4_096
const MAX_METIS_PROMPT_PART_DESC_CHARS = 16_384

function escapeInlineContextAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
}

function formatInlineContextAttrs(
  entries: ReadonlyArray<readonly [string, string | undefined]>,
): string {
  const out: string[] = []
  for (const [key, value] of entries) {
    if (value !== undefined && value.length > 0) {
      out.push(`${key}="${escapeInlineContextAttr(value)}"`)
    }
  }
  return out.length > 0 ? ` ${out.join(' ')}` : ''
}

function formatInlineContextLineRange(startLine?: number, endLine?: number): string | undefined {
  if (startLine === undefined || !Number.isFinite(startLine)) return undefined
  const s = Math.trunc(startLine)
  if (s < 1) return undefined
  if (endLine !== undefined && Number.isFinite(endLine)) {
    const e = Math.trunc(endLine)
    if (e > s) return `${s}-${e}`
    if (e === s) return String(s)
  }
  return String(s)
}

const ESCAPABLE_INLINE_CLOSE_TAG_RE =
  /<(\\*)\/(file_snippet|pasted_text|quote|resource_link)>/g

function escapeInlineContextBody(value: string): string {
  return value.replace(ESCAPABLE_INLINE_CLOSE_TAG_RE, '<$1\\/$2>')
}

/**
 * Shared pure formatter turning an inline context `MetisPromptContentPart` into a
 * well-formed XML-like text fragment so server and clients render identical wire text.
 */
export function formatMetisInlineContextPart(part: MetisPromptContentPart): string {
  switch (part.type) {
    case 'text':
      return part.text
    case 'file_ref': {
      const lines = formatInlineContextLineRange(part.startLine, part.endLine)
      const attrs = formatInlineContextAttrs([
        ['path', part.path],
        ['lines', lines],
        ['label', part.label],
      ])
      if (part.snippet !== undefined && part.snippet.length > 0) {
        return `<file_snippet${attrs}>\n${escapeInlineContextBody(part.snippet)}\n</file_snippet>`
      }
      return `<file_ref${attrs} />`
    }
    case 'pasted_text': {
      const attrs = formatInlineContextAttrs([['label', part.label]])
      return `<pasted_text${attrs}>\n${escapeInlineContextBody(part.text)}\n</pasted_text>`
    }
    case 'quote': {
      const attrs = formatInlineContextAttrs([
        ['source', part.source],
        ['label', part.label],
      ])
      return `<quote${attrs}>\n${escapeInlineContextBody(part.text)}\n</quote>`
    }
    case 'resource_link': {
      const attrs = formatInlineContextAttrs([
        ['uri', part.uri],
        ['name', part.name],
        ['mime_type', part.mimeType],
        ['title', part.title],
      ])
      if (part.description !== undefined && part.description.length > 0) {
        return `<resource_link${attrs}>\n${escapeInlineContextBody(part.description)}\n</resource_link>`
      }
      return `<resource_link${attrs} />`
    }
    case 'image':
      return part.name ? `[image: ${part.name}]` : '[image]'
    case 'file':
      return part.name ? `[file: ${part.name}]` : '[file]'
  }
}

function parsePromptMetaString(
  value: unknown,
  maxLen = MAX_METIS_PROMPT_PART_META_CHARS,
): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) return undefined
  return trimmed
}

function parsePromptNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function parsePromptPosInt(value: unknown): number | undefined {
  const n = parsePromptNonNegInt(value)
  return n !== undefined && n > 0 ? n : undefined
}

function parsePromptBase64(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_METIS_PROMPT_PART_BASE64_CHARS
  ) {
    return undefined
  }
  return value
}

const SAFE_RASTER_PREVIEW_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i

function sanitizePromptPreviewUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (CONTROL_CHAR_RE.test(value)) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('data:')) {
    return trimmed.length <= MAX_METIS_PROMPT_PART_BASE64_CHARS &&
      SAFE_RASTER_PREVIEW_DATA_URL_RE.test(trimmed)
      ? trimmed
      : undefined
  }
  if (trimmed.length > MAX_METIS_PROMPT_PART_META_CHARS) return undefined
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed
  }
  if (
    lower.startsWith('https://') ||
    lower.startsWith('http://') ||
    lower.startsWith('blob:')
  ) {
    try {
      const parsed = new URL(trimmed)
      if (
        parsed.protocol === 'https:' ||
        parsed.protocol === 'http:' ||
        parsed.protocol === 'blob:'
      ) {
        return trimmed
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Validate and normalize an arbitrary value into a bounded list of canonical
 * `MetisPromptContentPart` entries. Unrecognized or malformed entries are dropped.
 */
export function parseMetisPromptContentParts(
  value: unknown,
): MetisPromptContentPart[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const out: MetisPromptContentPart[] = []
  for (const raw of value) {
    if (out.length >= MAX_METIS_PROMPT_CONTENT_PARTS) break
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const type = item.type
    if (typeof type !== 'string') continue

    switch (type) {
      case 'text': {
        if (
          typeof item.text !== 'string' ||
          item.text.length === 0 ||
          item.text.length > MAX_METIS_PROMPT_PART_TEXT_CHARS
        ) {
          continue
        }
        out.push({ type: 'text', text: item.text })
        break
      }
      case 'image': {
        const mimeType = (
          parsePromptMetaString(item.mimeType) ?? parsePromptMetaString(item.mediaType)
        )?.toLowerCase()
        if (!mimeType) continue
        const name = parsePromptMetaString(item.name) ?? 'image'
        const dataBase64 = parsePromptBase64(item.dataBase64)
        const sizeBytes = parsePromptNonNegInt(item.sizeBytes)
        const width = parsePromptPosInt(item.width)
        const height = parsePromptPosInt(item.height)
        const receiptId = parsePromptMetaString(item.receiptId)
        const previewUrl = sanitizePromptPreviewUrl(item.previewUrl)
        out.push({
          type: 'image',
          name,
          mimeType,
          ...(dataBase64 !== undefined ? { dataBase64 } : {}),
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(receiptId !== undefined ? { receiptId } : {}),
          ...(previewUrl !== undefined ? { previewUrl } : {}),
        })
        break
      }
      case 'file': {
        const rawName = parsePromptMetaString(item.name)
        const rawMimeType = (
          parsePromptMetaString(item.mimeType) ?? parsePromptMetaString(item.mediaType)
        )?.toLowerCase()
        const dataBase64 = parsePromptBase64(item.dataBase64)
        const receiptId = parsePromptMetaString(item.receiptId)
        if (!rawName && !receiptId && dataBase64 === undefined) continue
        const name = rawName ?? 'file'
        const mimeType = rawMimeType ?? 'application/octet-stream'
        const sizeBytes = parsePromptNonNegInt(item.sizeBytes)
        out.push({
          type: 'file',
          name,
          mimeType,
          ...(dataBase64 !== undefined ? { dataBase64 } : {}),
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          ...(receiptId !== undefined ? { receiptId } : {}),
        })
        break
      }
      case 'resource_link': {
        const uri = parsePromptMetaString(item.uri)
        if (!uri) continue
        const name = parsePromptMetaString(item.name) ?? uri
        const mimeType = (
          parsePromptMetaString(item.mimeType) ?? parsePromptMetaString(item.mediaType)
        )?.toLowerCase()
        const title = parsePromptMetaString(item.title)
        const description = parsePromptMetaString(item.description, MAX_METIS_PROMPT_PART_DESC_CHARS)
        const sizeBytes = parsePromptNonNegInt(item.sizeBytes)
        out.push({
          type: 'resource_link',
          uri,
          name,
          ...(mimeType !== undefined ? { mimeType } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        })
        break
      }
      case 'file_ref': {
        const path = parsePromptMetaString(item.path)
        if (!path) continue
        const startLine = parsePromptPosInt(item.startLine)
        const rawEndLine = parsePromptPosInt(item.endLine)
        const endLine =
          rawEndLine !== undefined && (startLine === undefined || rawEndLine >= startLine)
            ? rawEndLine
            : undefined
        const label = parsePromptMetaString(item.label)
        const snippet =
          typeof item.snippet === 'string' &&
          item.snippet.length > 0 &&
          item.snippet.length <= MAX_METIS_PROMPT_PART_TEXT_CHARS
            ? item.snippet
            : undefined
        out.push({
          type: 'file_ref',
          path,
          ...(startLine !== undefined ? { startLine } : {}),
          ...(endLine !== undefined ? { endLine } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
        })
        break
      }
      case 'pasted_text': {
        if (
          typeof item.text !== 'string' ||
          item.text.length === 0 ||
          item.text.length > MAX_METIS_PROMPT_PART_TEXT_CHARS
        ) {
          continue
        }
        const label = parsePromptMetaString(item.label) ?? 'Pasted text'
        const lineCount = parsePromptPosInt(item.lineCount)
        out.push({
          type: 'pasted_text',
          label,
          text: item.text,
          ...(lineCount !== undefined ? { lineCount } : {}),
        })
        break
      }
      case 'quote': {
        if (
          typeof item.text !== 'string' ||
          item.text.length === 0 ||
          item.text.length > MAX_METIS_PROMPT_PART_TEXT_CHARS
        ) {
          continue
        }
        const source = parsePromptMetaString(item.source)
        const label = parsePromptMetaString(item.label)
        out.push({
          type: 'quote',
          text: item.text,
          ...(source !== undefined ? { source } : {}),
          ...(label !== undefined ? { label } : {}),
        })
        break
      }
      default:
        continue
    }
  }
  return out.length > 0 ? out : undefined
}

const PROMPT_IMAGE_MEDIA_TYPE_SET: ReadonlySet<string> = new Set(
  METIS_PROMPT_IMAGE_MEDIA_TYPES,
)

function isValidStrictBase64Payload(raw: string): boolean {
  if (raw.length === 0 || raw.length % 4 === 1) return false
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return false
  if (raw.includes('=') && raw.length % 4 !== 0) return false
  return true
}

function decodedBase64PayloadBytes(raw: string): number {
  return Math.floor((raw.replace(/=+$/, '').length * 3) / 4)
}

function formatPromptImageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Fail-closed validation for image attachments carried by Work control-plane
 * requests. Rejects unknown shapes, non-image attachments, unsupported MIME
 * types, invalid base64, and per-image / aggregate size overruns instead of
 * silently dropping entries.
 */
export function parseMetisPromptImageAttachments(
  value: unknown,
  limits: Partial<PromptImageAttachmentLimits> = PROMPT_IMAGE_ATTACHMENT_LIMITS,
): ParsePromptImageAttachmentsResult {
  const maxImages =
    typeof limits.maxImages === 'number' && Number.isFinite(limits.maxImages) && limits.maxImages >= 0
      ? Math.floor(limits.maxImages)
      : PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImages
  const maxImageBytes =
    typeof limits.maxImageBytes === 'number' &&
    Number.isFinite(limits.maxImageBytes) &&
    limits.maxImageBytes > 0
      ? Math.floor(limits.maxImageBytes)
      : PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImageBytes
  const maxTotalBytes =
    typeof limits.maxTotalBytes === 'number' &&
    Number.isFinite(limits.maxTotalBytes) &&
    limits.maxTotalBytes > 0
      ? Math.floor(limits.maxTotalBytes)
      : PROMPT_IMAGE_ATTACHMENT_LIMITS.maxTotalBytes

  if (value === undefined || value === null) {
    return { ok: true, attachments: [] }
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: '图片附件格式无效，请重新选择图片' }
  }
  if (value.length > maxImages) {
    return { ok: false, error: `单条消息最多附加 ${maxImages} 张图片` }
  }

  const attachments: MetisPromptImageAttachment[] = []
  let totalBytes = 0
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { ok: false, error: '图片附件格式无效，请重新选择图片' }
    }
    const item = raw as Record<string, unknown>
    if (item.type !== 'image') {
      return { ok: false, error: '仅支持图片附件（PNG / JPEG / WebP / GIF）' }
    }
    const rawMediaType =
      typeof item.mediaType === 'string'
        ? item.mediaType.split(';')[0]?.trim().toLowerCase() ?? ''
        : ''
    const mediaType = rawMediaType === 'image/jpg' ? 'image/jpeg' : rawMediaType
    if (!PROMPT_IMAGE_MEDIA_TYPE_SET.has(mediaType)) {
      return {
        ok: false,
        error: '不支持的图片格式，仅支持 PNG / JPEG / WebP / GIF',
      }
    }
    const data = typeof item.data === 'string' ? item.data.trim() : ''
    if (!isValidStrictBase64Payload(data)) {
      return { ok: false, error: '图片数据无效，请重新选择图片' }
    }
    const bytes = decodedBase64PayloadBytes(data)
    if (bytes <= 0) {
      return { ok: false, error: '图片数据无效，请重新选择图片' }
    }
    if (bytes > maxImageBytes) {
      return {
        ok: false,
        error: `单张图片超过大小上限（${formatPromptImageBytes(maxImageBytes)}）`,
      }
    }
    totalBytes += bytes
    if (totalBytes > maxTotalBytes) {
      return {
        ok: false,
        error: `图片总大小超过上限（${formatPromptImageBytes(maxTotalBytes)}）`,
      }
    }
    const name =
      typeof item.name === 'string' && item.name.trim().length > 0
        ? item.name.trim().slice(0, 200)
        : undefined
    attachments.push({
      type: 'image',
      mediaType,
      data,
      ...(name !== undefined ? { name } : {}),
    })
  }
  return { ok: true, attachments }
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
  readonly contentParts?: readonly MetisPromptContentPart[]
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
  readonly queued?: boolean
  readonly queueItemId?: string
}

export type HostSessionQueueAction =
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }
  | { readonly kind: 'edit'; readonly text: string }
  | { readonly kind: 'resume_queue' }

export interface HostSessionQueueUpdateRequest {
  readonly sessionId: string
  readonly itemId: string
  readonly action: HostSessionQueueAction
}

export interface HostSessionQueueUpdateResponse {
  readonly ok: true
  readonly sessionId: string
  readonly removed?: boolean
  readonly queuedCount?: number
  readonly queuedMessages?: readonly HostQueuedMessageItem[]
  readonly queuePaused?: boolean
  readonly queuePausedReason?: 'host_restart' | 'recovery_failed'
}

export interface HostDrainRequest {
  readonly timeoutMs?: number
  readonly reason?: string
  readonly exitAfterDrain?: boolean
}

export interface HostDrainResponse {
  readonly ok: true
  readonly state: 'idle' | 'draining' | 'parked' | 'drained'
  readonly activeSessions: number
  readonly activeIntegrations: number
  readonly parkedRuns: number
  readonly startedAt?: string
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
  /** Optional origin scope for `source === 'skill'` commands (`workspace` | `user` | `builtin`). */
  readonly skillScope?: MetisSkillScope
  /** Optional normalized `allowedRoles` scope list for `source === 'skill'` commands. */
  readonly allowedRoles?: readonly string[]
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
  readonly sessionId?: string
  readonly previousSessionId?: string
  readonly compactedSummary?: string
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

export interface HostQuestionOption {
  readonly key?: string
  readonly label: string
  readonly detail?: string
  readonly description?: string
}

export interface HostQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly HostQuestionOption[]
  readonly multiSelect?: boolean
  readonly intent?: string
}

export interface HostPendingQuestion {
  readonly requestId: string
  readonly sessionId: string
  readonly mode: MetisQuestionMode
  readonly title?: string
  readonly header?: string
  readonly detail?: string
  readonly message?: string
  readonly prompt?: string
  readonly multiSelect?: boolean
  readonly options?: readonly HostQuestionOption[]
  readonly questions?: readonly HostQuestionItem[]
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
  readonly originChildSessionId?: string
  readonly originRoleId?: string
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
  readonly contentParts?: readonly MetisPromptContentPart[]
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

/** Canonical normalized tool kinds shared across DSH and ACP runtimes. */
export const METIS_TOOL_KINDS = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'fetch',
  'think',
  'subagent',
  'mcp',
  'ask_user',
  'todo',
  'skill',
  'other',
] as const

export type MetisToolKind = (typeof METIS_TOOL_KINDS)[number]

/** Narrow an arbitrary value to a canonical `MetisToolKind`. */
export function parseMetisToolKind(value: unknown): MetisToolKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_TOOL_KINDS.find((kind) => kind === normalized)
}

/** Structured file location referenced by a tool call. */
export interface MetisToolLocation {
  readonly path: string
  readonly line?: number
  readonly endLine?: number
}

/** Bounded structured diff preview extracted from a file-modifying tool call. */
export interface MetisToolDiffPreview {
  readonly path?: string
  readonly unified?: string
  readonly before?: string
  readonly after?: string
  readonly added?: number
  readonly removed?: number
}

/** Canonical operation verb for a subagent / `metis-agents` tool view payload. */
export type MetisToolSubagentOperation = 'spawn' | 'send' | 'status' | 'cancel' | 'delegate'

/** Canonical subagent lifecycle mode inside a tool view payload. */
export type MetisToolSubagentMode = 'one_shot' | 'continuable'

/** Bounded artifact reference surfaced in a subagent tool view payload. */
export interface MetisToolSubagentArtifact {
  readonly path: string
  readonly name?: string
  readonly kind?: string
  readonly mimeType?: string
  readonly bytes?: number
}

/** Bounded child session summary entry for `agent_status` roster results. */
export interface MetisToolSubagentChildSummary {
  readonly childSessionId: string
  readonly role?: string
  readonly title?: string
  readonly engine?: string
  readonly status?: string
  readonly state?: string
  readonly mode?: MetisToolSubagentMode
  readonly elapsedMs?: number
  readonly unconsumed?: boolean
  readonly lastActivityMs?: number
}

/** Bounded structured view payload for `metis-agents` and subagent delegation tool calls. */
export interface MetisToolSubagentViewPayload {
  readonly kind: 'subagent'
  readonly operation: MetisToolSubagentOperation
  readonly childSessionId?: string
  readonly role?: string
  readonly title?: string
  readonly prompt?: string
  readonly engine?: string
  readonly model?: string
  readonly mode?: MetisToolSubagentMode
  readonly cwd?: string
  readonly outputPath?: string
  readonly wait?: boolean
  readonly waitMs?: number
  readonly timeoutMs?: number
  readonly notifyOnComplete?: boolean
  readonly includeCompleted?: boolean
  readonly childStatus?: string
  readonly childState?: string
  readonly stopReason?: string
  readonly elapsedMs?: number
  readonly reply?: string
  readonly error?: string
  readonly offset?: number
  readonly nextOffset?: number
  readonly totalReplyBytes?: number
  readonly hasMore?: boolean
  readonly limitBytes?: number
  readonly artifacts?: readonly MetisToolSubagentArtifact[]
  readonly copiedToPath?: string
  readonly warnings?: readonly string[]
  readonly children?: readonly MetisToolSubagentChildSummary[]
  readonly totalChildren?: number
  readonly truncated?: boolean
}

/** Bounded structured view payload tailored to each canonical tool category. */
export type MetisToolViewPayload =
  | {
      readonly kind: 'read'
      readonly path: string
      readonly startLine?: number
      readonly endLine?: number
      readonly totalLines?: number
      readonly language?: string
      readonly content: string
      readonly truncated?: boolean
    }
  | {
      readonly kind: 'search'
      readonly query?: string
      readonly scope?: string
      readonly totalMatches?: number
      readonly totalFiles?: number
      readonly groups: readonly {
        readonly path: string
        readonly matches: readonly { readonly line?: number; readonly text: string }[]
      }[]
      readonly truncated?: boolean
    }
  | {
      readonly kind: 'edit'
      readonly path?: string
      readonly oldStartLine?: number
      readonly newStartLine?: number
      readonly added?: number
      readonly removed?: number
      readonly unified?: string
      readonly before?: string
      readonly after?: string
      readonly truncated?: boolean
    }
  | {
      readonly kind: 'delete_move'
      readonly operation: 'delete' | 'move'
      readonly entries: readonly { readonly path: string; readonly targetPath?: string }[]
    }
  | {
      readonly kind: 'execute'
      readonly command: string
      readonly brief?: string
      readonly cwd?: string
      readonly stdout?: string
      readonly stderr?: string
      readonly combined?: string
      readonly exitCode?: number
      readonly truncated?: boolean
    }
  | {
      readonly kind: 'todo'
      readonly items: readonly {
        readonly id?: string
        readonly content: string
        readonly status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
        readonly priority?: string
      }[]
    }
  | {
      readonly kind: 'ask_user'
      readonly questions: readonly {
        readonly question: string
        readonly options?: readonly string[]
        readonly optionDescriptions?: Readonly<Record<string, string>>
        readonly answer?: string
        readonly selected?: readonly string[]
        readonly custom?: string
        readonly answerKind?: HostQuestionAnswerKind
      }[]
    }
  | {
      readonly kind: 'web'
      readonly mode: 'search' | 'fetch'
      readonly query?: string
      readonly url?: string
      readonly results?: readonly {
        readonly title: string
        readonly url: string
        readonly domain?: string
        readonly snippet?: string
      }[]
      readonly markdown?: string
      readonly truncated?: boolean
    }
  | {
      readonly kind: 'skill'
      readonly name: string
      readonly path?: string
      readonly description?: string
      readonly action?: 'load' | 'load_resource' | 'run'
      readonly scope?: MetisSkillScope
      readonly trustStatus?: MetisSkillTrustStatus
      readonly resourcePath?: string
      readonly resources?: readonly string[]
      readonly script?: string
      readonly args?: readonly string[]
      readonly exitCode?: number
      readonly stdout?: string
      readonly stderr?: string
      readonly truncated?: boolean
      readonly inlineCommandsExecuted?: number
    }
  | MetisToolSubagentViewPayload
  | {
      readonly kind: 'mcp'
      readonly server?: string
      readonly tool: string
      readonly args?: Readonly<Record<string, unknown>>
      readonly resultText?: string
      readonly truncated?: boolean
    }

const MAX_TOOL_VIEW_READ_CHARS = 12 * 1024
const MAX_TOOL_VIEW_EDIT_CHARS = 16 * 1024
const MAX_TOOL_VIEW_EXECUTE_CHARS = 16 * 1024
const MAX_TOOL_VIEW_WEB_MARKDOWN_CHARS = 8 * 1024
const MAX_TOOL_VIEW_MCP_RESULT_CHARS = 8 * 1024
const MAX_TOOL_VIEW_SUBAGENT_PROMPT_CHARS = 8 * 1024
const MAX_TOOL_VIEW_SUBAGENT_REPLY_CHARS = 12 * 1024
const MAX_TOOL_VIEW_SUBAGENT_CHILDREN = 50
const MAX_TOOL_VIEW_SUBAGENT_ARTIFACTS = 32
const MAX_TOOL_VIEW_SUBAGENT_WARNINGS = 16
const MAX_TOOL_VIEW_SEARCH_GROUPS = 40
const MAX_TOOL_VIEW_SEARCH_MATCHES = 120
const MAX_TOOL_VIEW_DELETE_MOVE_ENTRIES = 64
const MAX_TOOL_VIEW_TODO_ITEMS = 100
const MAX_TOOL_VIEW_ASK_USER_QUESTIONS = 32
const MAX_TOOL_VIEW_ASK_USER_OPTIONS = 32
const MAX_TOOL_VIEW_WEB_RESULTS = 30
const MAX_TOOL_VIEW_MCP_ARGS_KEYS = 20
const MAX_TOOL_VIEW_META_CHARS = 4_096
const MAX_TOOL_VIEW_SHORT_CHARS = 1_024
const FORBIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseViewTrimmedString(
  value: unknown,
  maxLen = MAX_TOOL_VIEW_META_CHARS,
): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed
}

function parseViewNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function parseViewPosInt(value: unknown): number | undefined {
  const n = parseViewNonNegInt(value)
  return n !== undefined && n > 0 ? n : undefined
}

function parseViewInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.trunc(value)
}

function boundHeadString(
  value: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const cleaned = value.includes('\u0000') ? value.replace(/\u0000/g, '') : value
  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false }
  }
  return { text: cleaned.slice(0, maxChars), truncated: true }
}

function boundTailString(
  value: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const cleaned = value.includes('\u0000') ? value.replace(/\u0000/g, '') : value
  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false }
  }
  return { text: cleaned.slice(cleaned.length - maxChars), truncated: true }
}

function sanitizeHttpWebUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || CONTROL_CHAR_RE.test(value)) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_TOOL_VIEW_META_CHARS) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    if (!parsed.hostname) return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

function normalizeTodoViewStatus(
  value: unknown,
): 'pending' | 'in_progress' | 'completed' | 'cancelled' {
  if (typeof value !== 'string') return 'pending'
  switch (value.trim().toLowerCase()) {
    case 'in_progress':
    case 'in-progress':
    case 'inprogress':
    case 'running':
    case 'active':
      return 'in_progress'
    case 'completed':
    case 'done':
    case 'finished':
      return 'completed'
    case 'cancelled':
    case 'canceled':
    case 'skipped':
    case 'failed':
      return 'cancelled'
    case 'pending':
    default:
      return 'pending'
  }
}

function sanitizeMcpArgValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const cleaned = value.includes('\u0000') ? value.replace(/\u0000/g, '') : value
    return cleaned.length > MAX_TOOL_VIEW_SHORT_CHARS
      ? `${cleaned.slice(0, MAX_TOOL_VIEW_SHORT_CHARS - 1)}…`
      : cleaned
  }
  if (depth >= 3) {
    if (Array.isArray(value)) return `[Array(${value.length})]`
    if (isPlainObject(value)) return '[Object]'
    return undefined
  }
  if (Array.isArray(value)) {
    const out: unknown[] = []
    const limit = Math.min(value.length, 20)
    for (let i = 0; i < limit; i += 1) {
      const sanitized = sanitizeMcpArgValue(value[i], depth + 1)
      if (sanitized !== undefined) out.push(sanitized)
    }
    return out
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(value)) {
      if (count >= MAX_TOOL_VIEW_MCP_ARGS_KEYS) break
      if (!k || k.length > 128 || FORBIDDEN_RECORD_KEYS.has(k)) continue
      const sanitized = sanitizeMcpArgValue(v, depth + 1)
      if (sanitized !== undefined) {
        out[k] = sanitized
        count += 1
      }
    }
    return out
  }
  return undefined
}

function sanitizeMcpArgs(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isPlainObject(value)) return undefined
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(value)) {
    if (count >= MAX_TOOL_VIEW_MCP_ARGS_KEYS) break
    if (!k || k.length > 128 || FORBIDDEN_RECORD_KEYS.has(k) || MCP_SYNTHETIC_INPUT_KEYS.has(k)) {
      continue
    }
    const sanitized = sanitizeMcpArgValue(v, 0)
    if (sanitized !== undefined) {
      out[k] = sanitized
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

/**
 * Validate and normalize an arbitrary value into a bounded canonical `MetisToolViewPayload`.
 * Returns `undefined` when the value does not conform to any known view payload shape.
 */
export function parseMetisToolViewPayload(value: unknown): MetisToolViewPayload | undefined {
  if (!isPlainObject(value)) return undefined
  const kind = typeof value.kind === 'string' ? value.kind.trim().toLowerCase() : ''

  switch (kind) {
    case 'read': {
      const path = parseViewTrimmedString(value.path)
      if (!path || typeof value.content !== 'string') return undefined
      const startLine = parseViewPosInt(value.startLine)
      const rawEndLine = parseViewPosInt(value.endLine)
      const endLine =
        rawEndLine !== undefined && (startLine === undefined || rawEndLine >= startLine)
          ? rawEndLine
          : undefined
      const totalLines = parseViewNonNegInt(value.totalLines)
      const language = parseViewTrimmedString(value.language, 64)
      const bounded = boundHeadString(value.content, MAX_TOOL_VIEW_READ_CHARS)
      const truncated = value.truncated === true || bounded.truncated ? true : undefined
      return {
        kind: 'read',
        path,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(totalLines !== undefined ? { totalLines } : {}),
        ...(language !== undefined ? { language } : {}),
        content: bounded.text,
        ...(truncated !== undefined ? { truncated } : {}),
      }
    }

    case 'search': {
      if (!Array.isArray(value.groups)) return undefined
      const query = parseViewTrimmedString(value.query, MAX_TOOL_VIEW_SHORT_CHARS)
      const scope = parseViewTrimmedString(value.scope)
      const totalMatches = parseViewNonNegInt(value.totalMatches)
      const totalFiles = parseViewNonNegInt(value.totalFiles)
      const groups: Array<{
        readonly path: string
        readonly matches: readonly { readonly line?: number; readonly text: string }[]
      }> = []
      let totalCollectedMatches = 0
      let wasTruncated = value.truncated === true

      for (const rawGroup of value.groups) {
        if (groups.length >= MAX_TOOL_VIEW_SEARCH_GROUPS) {
          wasTruncated = true
          break
        }
        if (!isPlainObject(rawGroup)) continue
        const path = parseViewTrimmedString(rawGroup.path)
        if (!path) continue
        const rawMatches = Array.isArray(rawGroup.matches) ? rawGroup.matches : []
        const matches: Array<{ readonly line?: number; readonly text: string }> = []
        for (const rawMatch of rawMatches) {
          if (totalCollectedMatches >= MAX_TOOL_VIEW_SEARCH_MATCHES) {
            wasTruncated = true
            break
          }
          if (!isPlainObject(rawMatch) || typeof rawMatch.text !== 'string') continue
          const line = parseViewPosInt(rawMatch.line)
          const text = boundHeadString(rawMatch.text, 2_048).text
          matches.push({
            ...(line !== undefined ? { line } : {}),
            text,
          })
          totalCollectedMatches += 1
        }
        groups.push({ path, matches })
      }

      return {
        kind: 'search',
        ...(query !== undefined ? { query } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(totalMatches !== undefined ? { totalMatches } : {}),
        ...(totalFiles !== undefined ? { totalFiles } : {}),
        groups,
        ...(wasTruncated ? { truncated: true } : {}),
      }
    }

    case 'edit': {
      const path = parseViewTrimmedString(value.path)
      const oldStartLine = parseViewNonNegInt(value.oldStartLine)
      const newStartLine = parseViewNonNegInt(value.newStartLine)
      const added = parseViewNonNegInt(value.added)
      const removed = parseViewNonNegInt(value.removed)
      let wasTruncated = value.truncated === true
      let unified: string | undefined
      if (typeof value.unified === 'string' && value.unified.length > 0) {
        const b = boundHeadString(value.unified, MAX_TOOL_VIEW_EDIT_CHARS)
        unified = b.text
        if (b.truncated) wasTruncated = true
      }
      let before: string | undefined
      let after: string | undefined
      if (typeof value.before === 'string' && typeof value.after === 'string') {
        if (value.before.length + value.after.length <= MAX_TOOL_VIEW_EDIT_CHARS) {
          before = boundHeadString(value.before, MAX_TOOL_VIEW_EDIT_CHARS).text
          after = boundHeadString(value.after, MAX_TOOL_VIEW_EDIT_CHARS).text
        } else {
          const half = Math.floor(MAX_TOOL_VIEW_EDIT_CHARS / 2)
          let beforeBudget = half
          let afterBudget = MAX_TOOL_VIEW_EDIT_CHARS - half
          if (value.before.length < beforeBudget) {
            afterBudget += beforeBudget - value.before.length
            beforeBudget = value.before.length
          } else if (value.after.length < afterBudget) {
            beforeBudget += afterBudget - value.after.length
            afterBudget = value.after.length
          }
          before = boundHeadString(value.before, beforeBudget).text
          after = boundHeadString(value.after, afterBudget).text
          wasTruncated = true
        }
      } else if (typeof value.before === 'string') {
        const b = boundHeadString(value.before, MAX_TOOL_VIEW_EDIT_CHARS)
        before = b.text
        if (b.truncated) wasTruncated = true
      } else if (typeof value.after === 'string') {
        const b = boundHeadString(value.after, MAX_TOOL_VIEW_EDIT_CHARS)
        after = b.text
        if (b.truncated) wasTruncated = true
      }
      if (
        path === undefined &&
        unified === undefined &&
        before === undefined &&
        after === undefined &&
        added === undefined &&
        removed === undefined
      ) {
        return undefined
      }
      return {
        kind: 'edit',
        ...(path !== undefined ? { path } : {}),
        ...(oldStartLine !== undefined ? { oldStartLine } : {}),
        ...(newStartLine !== undefined ? { newStartLine } : {}),
        ...(added !== undefined ? { added } : {}),
        ...(removed !== undefined ? { removed } : {}),
        ...(unified !== undefined ? { unified } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      }
    }

    case 'delete_move': {
      const rawOp = typeof value.operation === 'string' ? value.operation.trim().toLowerCase() : ''
      if (rawOp !== 'delete' && rawOp !== 'move') return undefined
      if (!Array.isArray(value.entries)) return undefined
      const entries: Array<{ readonly path: string; readonly targetPath?: string }> = []
      for (const rawEntry of value.entries) {
        if (entries.length >= MAX_TOOL_VIEW_DELETE_MOVE_ENTRIES) break
        if (!isPlainObject(rawEntry)) continue
        const path = parseViewTrimmedString(rawEntry.path)
        if (!path) continue
        const targetPath = parseViewTrimmedString(rawEntry.targetPath)
        entries.push({
          path,
          ...(targetPath !== undefined ? { targetPath } : {}),
        })
      }
      if (entries.length === 0) return undefined
      return {
        kind: 'delete_move',
        operation: rawOp,
        entries,
      }
    }

    case 'execute': {
      if (typeof value.command !== 'string') return undefined
      const command = parseViewTrimmedString(value.command) ?? ''
      const brief = parseViewTrimmedString(value.brief, MAX_TOOL_VIEW_SHORT_CHARS)
      const cwd = parseViewTrimmedString(value.cwd)
      let wasTruncated = value.truncated === true
      let stdout: string | undefined
      let stderr: string | undefined
      let combined: string | undefined
      if (typeof value.stdout === 'string') {
        const b = boundTailString(value.stdout, MAX_TOOL_VIEW_EXECUTE_CHARS)
        stdout = b.text
        if (b.truncated) wasTruncated = true
      }
      if (typeof value.stderr === 'string') {
        const b = boundTailString(value.stderr, MAX_TOOL_VIEW_EXECUTE_CHARS)
        stderr = b.text
        if (b.truncated) wasTruncated = true
      }
      if (typeof value.combined === 'string') {
        const b = boundTailString(value.combined, MAX_TOOL_VIEW_EXECUTE_CHARS)
        combined = b.text
        if (b.truncated) wasTruncated = true
      }
      const exitCode = parseViewInt(value.exitCode)
      if (
        command.length === 0 &&
        stdout === undefined &&
        stderr === undefined &&
        combined === undefined
      ) {
        return undefined
      }
      return {
        kind: 'execute',
        command,
        ...(brief !== undefined ? { brief } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(stdout !== undefined ? { stdout } : {}),
        ...(stderr !== undefined ? { stderr } : {}),
        ...(combined !== undefined ? { combined } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      }
    }

    case 'todo': {
      if (!Array.isArray(value.items)) return undefined
      const items: Array<{
        readonly id?: string
        readonly content: string
        readonly status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
        readonly priority?: string
      }> = []
      for (const rawItem of value.items) {
        if (items.length >= MAX_TOOL_VIEW_TODO_ITEMS) break
        if (!isPlainObject(rawItem)) continue
        const content = parseViewTrimmedString(rawItem.content, 2_048)
        if (!content) continue
        const id = parseViewTrimmedString(rawItem.id, 128)
        const priority = parseViewTrimmedString(rawItem.priority, 64)
        const status = normalizeTodoViewStatus(rawItem.status)
        items.push({
          ...(id !== undefined ? { id } : {}),
          content,
          status,
          ...(priority !== undefined ? { priority } : {}),
        })
      }
      return {
        kind: 'todo',
        items,
      }
    }

    case 'ask_user': {
      if (!Array.isArray(value.questions)) return undefined
      const questions: Array<{
        readonly question: string
        readonly options?: readonly string[]
        readonly optionDescriptions?: Readonly<Record<string, string>>
        readonly answer?: string
        readonly selected?: readonly string[]
        readonly custom?: string
        readonly answerKind?: HostQuestionAnswerKind
      }> = []
      for (const rawQ of value.questions) {
        if (questions.length >= MAX_TOOL_VIEW_ASK_USER_QUESTIONS) break
        if (!isPlainObject(rawQ)) continue
        const question = parseViewTrimmedString(rawQ.question, 2_048)
        if (!question) continue
        let options: string[] | undefined
        if (Array.isArray(rawQ.options)) {
          const collected: string[] = []
          for (const opt of rawQ.options) {
            if (collected.length >= MAX_TOOL_VIEW_ASK_USER_OPTIONS) break
            const text = parseViewTrimmedString(opt, 512)
            if (text) collected.push(text)
          }
          if (collected.length > 0) options = collected
        }
        let optionDescriptions: Record<string, string> | undefined
        if (isPlainObject(rawQ.optionDescriptions)) {
          const collectedDesc: Record<string, string> = {}
          let descCount = 0
          for (const [optKey, optDesc] of Object.entries(rawQ.optionDescriptions)) {
            if (descCount >= MAX_TOOL_VIEW_ASK_USER_OPTIONS) break
            if (!optKey || FORBIDDEN_RECORD_KEYS.has(optKey)) continue
            const cleanKey = parseViewTrimmedString(optKey, 512)
            const cleanDesc = parseViewTrimmedString(optDesc, 1_024)
            if (cleanKey && cleanDesc) {
              collectedDesc[cleanKey] = cleanDesc
              descCount += 1
            }
          }
          if (descCount > 0) optionDescriptions = collectedDesc
        }
        const answer = parseViewTrimmedString(rawQ.answer)
        let selected: string[] | undefined
        if (Array.isArray(rawQ.selected)) {
          const collectedSelected: string[] = []
          for (const item of rawQ.selected) {
            if (collectedSelected.length >= MAX_TOOL_VIEW_ASK_USER_OPTIONS) break
            const text = parseViewTrimmedString(item, 512)
            if (text) collectedSelected.push(text)
          }
          if (collectedSelected.length > 0) selected = collectedSelected
        }
        const custom = parseViewTrimmedString(rawQ.custom, 4_096)
        const rawKind = typeof rawQ.answerKind === 'string' ? rawQ.answerKind.trim() : ''
        const answerKind: HostQuestionAnswerKind | undefined =
          rawKind === 'preset_only' ||
          rawKind === 'preset_with_supplement' ||
          rawKind === 'custom_only'
            ? rawKind
            : undefined
        questions.push({
          question,
          ...(options !== undefined ? { options } : {}),
          ...(optionDescriptions !== undefined ? { optionDescriptions } : {}),
          ...(answer !== undefined ? { answer } : {}),
          ...(selected !== undefined ? { selected } : {}),
          ...(custom !== undefined ? { custom } : {}),
          ...(answerKind !== undefined ? { answerKind } : {}),
        })
      }
      if (questions.length === 0) return undefined
      return {
        kind: 'ask_user',
        questions,
      }
    }

    case 'web': {
      const rawMode = typeof value.mode === 'string' ? value.mode.trim().toLowerCase() : ''
      if (rawMode !== 'search' && rawMode !== 'fetch') return undefined
      const query = parseViewTrimmedString(value.query, MAX_TOOL_VIEW_SHORT_CHARS)
      const url = sanitizeHttpWebUrl(value.url)
      let wasTruncated = value.truncated === true
      let results:
        | Array<{
            readonly title: string
            readonly url: string
            readonly domain?: string
            readonly snippet?: string
          }>
        | undefined
      if (Array.isArray(value.results)) {
        const collected: Array<{
          readonly title: string
          readonly url: string
          readonly domain?: string
          readonly snippet?: string
        }> = []
        for (const rawRes of value.results) {
          if (collected.length >= MAX_TOOL_VIEW_WEB_RESULTS) {
            wasTruncated = true
            break
          }
          if (!isPlainObject(rawRes)) continue
          const resUrl = sanitizeHttpWebUrl(rawRes.url)
          if (!resUrl) continue
          const title = parseViewTrimmedString(rawRes.title, 512) ?? resUrl
          let domain = parseViewTrimmedString(rawRes.domain, 256)
          if (!domain) {
            try {
              domain = new URL(resUrl).hostname
            } catch {
              domain = undefined
            }
          }
          const snippet = parseViewTrimmedString(rawRes.snippet, MAX_TOOL_VIEW_SHORT_CHARS)
          collected.push({
            title,
            url: resUrl,
            ...(domain !== undefined ? { domain } : {}),
            ...(snippet !== undefined ? { snippet } : {}),
          })
        }
        results = collected
      }
      let markdown: string | undefined
      if (typeof value.markdown === 'string' && value.markdown.length > 0) {
        const b = boundHeadString(value.markdown, MAX_TOOL_VIEW_WEB_MARKDOWN_CHARS)
        markdown = b.text
        if (b.truncated) wasTruncated = true
      }
      if (
        query === undefined &&
        url === undefined &&
        results === undefined &&
        markdown === undefined
      ) {
        return undefined
      }
      return {
        kind: 'web',
        mode: rawMode,
        ...(query !== undefined ? { query } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(results !== undefined ? { results } : {}),
        ...(markdown !== undefined ? { markdown } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      }
    }

    case 'skill': {
      const name = parseViewTrimmedString(value.name, 256)
      if (!name) return undefined
      const path = parseViewTrimmedString(value.path)
      const description = parseViewTrimmedString(value.description, MAX_TOOL_VIEW_SHORT_CHARS)
      const rawAction = parseViewTrimmedString(value.action, 32)
      const action =
        rawAction === 'load' || rawAction === 'load_resource' || rawAction === 'run'
          ? rawAction
          : undefined
      const rawScope = parseViewTrimmedString(value.scope, 32)
      const scope =
        rawScope === 'workspace' || rawScope === 'user' || rawScope === 'builtin'
          ? rawScope
          : undefined
      const rawTrust = parseViewTrimmedString(value.trustStatus, 32)
      const trustStatus =
        rawTrust === 'trusted' ||
        rawTrust === 'read_only' ||
        rawTrust === 'untrusted' ||
        rawTrust === 'drifted'
          ? rawTrust
          : undefined
      const resourcePath = parseViewTrimmedString(value.resourcePath)
      const resources = Array.isArray(value.resources)
        ? value.resources
            .map((item) => parseViewTrimmedString(item, 256))
            .filter((item): item is string => item !== undefined)
            .slice(0, 64)
        : undefined
      const script = parseViewTrimmedString(value.script, 512)
      const args = Array.isArray(value.args)
        ? value.args
            .map((item) => (typeof item === 'string' ? item.slice(0, 512) : undefined))
            .filter((item): item is string => item !== undefined)
            .slice(0, 64)
        : undefined
      const exitCode =
        typeof value.exitCode === 'number' && Number.isInteger(value.exitCode)
          ? value.exitCode
          : undefined
      const stdout =
        typeof value.stdout === 'string'
          ? value.stdout.slice(0, MAX_TOOL_VIEW_EXECUTE_CHARS)
          : undefined
      const stderr =
        typeof value.stderr === 'string'
          ? value.stderr.slice(0, MAX_TOOL_VIEW_EXECUTE_CHARS)
          : undefined
      const truncated = value.truncated === true ? true : undefined
      const inlineCommandsExecuted =
        typeof value.inlineCommandsExecuted === 'number' &&
        Number.isInteger(value.inlineCommandsExecuted) &&
        value.inlineCommandsExecuted >= 0
          ? value.inlineCommandsExecuted
          : undefined
      return {
        kind: 'skill',
        name,
        ...(path !== undefined ? { path } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(action !== undefined ? { action } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(trustStatus !== undefined ? { trustStatus } : {}),
        ...(resourcePath !== undefined ? { resourcePath } : {}),
        ...(resources !== undefined && resources.length > 0 ? { resources } : {}),
        ...(script !== undefined ? { script } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(stdout !== undefined ? { stdout } : {}),
        ...(stderr !== undefined ? { stderr } : {}),
        ...(truncated !== undefined ? { truncated } : {}),
        ...(inlineCommandsExecuted !== undefined ? { inlineCommandsExecuted } : {}),
      }
    }

    case 'subagent': {
      const rawOp = typeof value.operation === 'string' ? value.operation.trim().toLowerCase() : ''
      if (
        rawOp !== 'spawn' &&
        rawOp !== 'send' &&
        rawOp !== 'status' &&
        rawOp !== 'cancel' &&
        rawOp !== 'delegate'
      ) {
        return undefined
      }
      const childSessionId = parseViewTrimmedString(value.childSessionId, 256)
      const role = parseViewTrimmedString(value.role, 128)
      const title = parseViewTrimmedString(value.title, 512)
      const engine = parseViewTrimmedString(value.engine, 128)
      const model = parseViewTrimmedString(value.model, 256)
      const mode = normalizeSubagentViewMode(value.mode)
      const cwd = parseViewTrimmedString(value.cwd)
      const outputPath = parseViewTrimmedString(value.outputPath)
      const wait = typeof value.wait === 'boolean' ? value.wait : undefined
      const waitMs = parseViewNonNegInt(value.waitMs)
      const timeoutMs = parseViewNonNegInt(value.timeoutMs)
      const notifyOnComplete =
        typeof value.notifyOnComplete === 'boolean' ? value.notifyOnComplete : undefined
      const includeCompleted =
        typeof value.includeCompleted === 'boolean' ? value.includeCompleted : undefined
      const childStatus = parseViewTrimmedString(value.childStatus, 64)
      const childState = parseViewTrimmedString(value.childState, 64)
      const stopReason = parseViewTrimmedString(value.stopReason, 128)
      const elapsedMs = parseViewNonNegInt(value.elapsedMs)
      const offset = parseViewNonNegInt(value.offset)
      const nextOffset = parseViewNonNegInt(value.nextOffset)
      const totalReplyBytes = parseViewNonNegInt(value.totalReplyBytes)
      const hasMore = typeof value.hasMore === 'boolean' ? value.hasMore : undefined
      const limitBytes = parseViewNonNegInt(value.limitBytes)
      const copiedToPath = parseViewTrimmedString(value.copiedToPath)
      const error = parseViewTrimmedString(value.error, MAX_TOOL_VIEW_META_CHARS)
      let wasTruncated = value.truncated === true

      let prompt: string | undefined
      if (typeof value.prompt === 'string' && value.prompt.trim().length > 0) {
        const b = boundHeadString(value.prompt, MAX_TOOL_VIEW_SUBAGENT_PROMPT_CHARS)
        prompt = b.text
      }
      let reply: string | undefined
      if (typeof value.reply === 'string' && value.reply.length > 0) {
        const b = boundHeadString(value.reply, MAX_TOOL_VIEW_SUBAGENT_REPLY_CHARS)
        reply = b.text
        if (b.truncated) wasTruncated = true
      }

      let artifacts: MetisToolSubagentArtifact[] | undefined
      if (Array.isArray(value.artifacts)) {
        const collected: MetisToolSubagentArtifact[] = []
        for (const rawArt of value.artifacts) {
          if (collected.length >= MAX_TOOL_VIEW_SUBAGENT_ARTIFACTS) break
          if (!isPlainObject(rawArt)) continue
          const artPath =
            parseViewTrimmedString(rawArt.path) ??
            parseViewTrimmedString(rawArt.relativePath) ??
            parseViewTrimmedString(rawArt.name)
          if (!artPath) continue
          const artName = parseViewTrimmedString(rawArt.name, 256)
          const artKind = parseViewTrimmedString(rawArt.kind, 64)
          const artMime = parseViewTrimmedString(rawArt.mimeType, 128)
          const artBytes = parseViewNonNegInt(rawArt.bytes ?? rawArt.sizeBytes)
          collected.push({
            path: artPath,
            ...(artName !== undefined ? { name: artName } : {}),
            ...(artKind !== undefined ? { kind: artKind } : {}),
            ...(artMime !== undefined ? { mimeType: artMime } : {}),
            ...(artBytes !== undefined ? { bytes: artBytes } : {}),
          })
        }
        if (collected.length > 0) artifacts = collected
      }

      let warnings: string[] | undefined
      if (Array.isArray(value.warnings)) {
        const collected: string[] = []
        for (const rawWarn of value.warnings) {
          if (collected.length >= MAX_TOOL_VIEW_SUBAGENT_WARNINGS) break
          const clean = parseViewTrimmedString(rawWarn, MAX_TOOL_VIEW_SHORT_CHARS)
          if (clean) collected.push(clean)
        }
        if (collected.length > 0) warnings = collected
      }

      let children: MetisToolSubagentChildSummary[] | undefined
      if (Array.isArray(value.children)) {
        const collected: MetisToolSubagentChildSummary[] = []
        for (const rawChild of value.children) {
          if (collected.length >= MAX_TOOL_VIEW_SUBAGENT_CHILDREN) {
            wasTruncated = true
            break
          }
          if (!isPlainObject(rawChild)) continue
          const cid =
            parseViewTrimmedString(rawChild.childSessionId, 256) ??
            parseViewTrimmedString(rawChild.child_session_id, 256)
          if (!cid) continue
          const cRole = parseViewTrimmedString(rawChild.role, 128)
          const cTitle = parseViewTrimmedString(rawChild.title, 512)
          const cEngine = parseViewTrimmedString(rawChild.engine, 128)
          const cStatus = parseViewTrimmedString(rawChild.status, 64)
          const cState = parseViewTrimmedString(rawChild.state, 64)
          const cMode = normalizeSubagentViewMode(rawChild.mode)
          const cElapsedMs = parseViewNonNegInt(rawChild.elapsedMs ?? rawChild.elapsed_ms)
          const cUnconsumed = rawChild.unconsumed === true ? true : undefined
          const cLastActivityMs = parseViewNonNegInt(
            rawChild.lastActivityMs ?? rawChild.last_activity_ms,
          )
          collected.push({
            childSessionId: cid,
            ...(cRole !== undefined ? { role: cRole } : {}),
            ...(cTitle !== undefined ? { title: cTitle } : {}),
            ...(cEngine !== undefined ? { engine: cEngine } : {}),
            ...(cStatus !== undefined ? { status: cStatus } : {}),
            ...(cState !== undefined ? { state: cState } : {}),
            ...(cMode !== undefined ? { mode: cMode } : {}),
            ...(cElapsedMs !== undefined ? { elapsedMs: cElapsedMs } : {}),
            ...(cUnconsumed !== undefined ? { unconsumed: cUnconsumed } : {}),
            ...(cLastActivityMs !== undefined ? { lastActivityMs: cLastActivityMs } : {}),
          })
        }
        children = collected
      }
      const totalChildren = parseViewNonNegInt(value.totalChildren)

      return {
        kind: 'subagent',
        operation: rawOp,
        ...(childSessionId !== undefined ? { childSessionId } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(engine !== undefined ? { engine } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(outputPath !== undefined ? { outputPath } : {}),
        ...(wait !== undefined ? { wait } : {}),
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(notifyOnComplete !== undefined ? { notifyOnComplete } : {}),
        ...(includeCompleted !== undefined ? { includeCompleted } : {}),
        ...(childStatus !== undefined ? { childStatus } : {}),
        ...(childState !== undefined ? { childState } : {}),
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        ...(reply !== undefined ? { reply } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(nextOffset !== undefined ? { nextOffset } : {}),
        ...(totalReplyBytes !== undefined ? { totalReplyBytes } : {}),
        ...(hasMore !== undefined ? { hasMore } : {}),
        ...(limitBytes !== undefined ? { limitBytes } : {}),
        ...(artifacts !== undefined ? { artifacts } : {}),
        ...(copiedToPath !== undefined ? { copiedToPath } : {}),
        ...(warnings !== undefined ? { warnings } : {}),
        ...(children !== undefined ? { children } : {}),
        ...(totalChildren !== undefined ? { totalChildren } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      }
    }

    case 'mcp': {
      const tool = parseViewTrimmedString(value.tool, 256)
      if (!tool) return undefined
      const server = parseViewTrimmedString(value.server, 256)
      const args = sanitizeMcpArgs(value.args)
      let wasTruncated = value.truncated === true
      let resultText: string | undefined
      if (typeof value.resultText === 'string' && value.resultText.length > 0) {
        const b = boundHeadString(value.resultText, MAX_TOOL_VIEW_MCP_RESULT_CHARS)
        resultText = b.text
        if (b.truncated) wasTruncated = true
      }
      return {
        kind: 'mcp',
        ...(server !== undefined ? { server } : {}),
        tool,
        ...(args !== undefined ? { args } : {}),
        ...(resultText !== undefined ? { resultText } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      }
    }

    default:
      return undefined
  }
}

function normalizeSubagentViewMode(value: unknown): MetisToolSubagentMode | undefined {
  if (typeof value !== 'string') return undefined
  const norm = value.trim().toLowerCase()
  if (norm === 'continuable') return 'continuable'
  if (norm === 'one_shot' || norm === 'one-shot') return 'one_shot'
  return undefined
}

const LEADING_DURATION_PREFIX_RE = /^\s*Duration:[^\r\n]*\r?\n/i
const TRAILING_SHIM_TRUNCATED_RE = /\r?\n\.\.\.\[truncated\]\s*$/i
const MAX_PARTIAL_JSON_SCAN_CHARS = 65_536
const MAX_PARTIAL_JSON_DEPTH = 4

const METIS_AGENTS_OUTPUT_KEYS: ReadonlySet<string> = new Set([
  'child_session_id',
  'childSessionId',
  'children',
  'reply',
  'error',
  'status',
  'state',
  'total',
  'artifacts',
  'copied_to_path',
  'copiedToPath',
  'warnings',
  'cancelled',
  'offset',
  'next_offset',
  'total_reply_bytes',
  'has_more',
  'stop_reason',
  'elapsed_ms',
])

function readJsonStringToken(
  text: string,
  startIdx: number,
): { readonly value: string; readonly nextPos: number; readonly closed: boolean } {
  let out = ''
  let i = startIdx + 1
  const len = text.length
  while (i < len) {
    const ch = text[i]!
    if (ch === '"') {
      return { value: out, nextPos: i + 1, closed: true }
    }
    if (ch === '\\') {
      if (i + 1 >= len) {
        return { value: out, nextPos: len, closed: false }
      }
      const next = text[i + 1]!
      switch (next) {
        case '"':
          out += '"'
          i += 2
          break
        case '\\':
          out += '\\'
          i += 2
          break
        case '/':
          out += '/'
          i += 2
          break
        case 'b':
          out += '\b'
          i += 2
          break
        case 'f':
          out += '\f'
          i += 2
          break
        case 'n':
          out += '\n'
          i += 2
          break
        case 'r':
          out += '\r'
          i += 2
          break
        case 't':
          out += '\t'
          i += 2
          break
        case 'u': {
          if (i + 6 <= len) {
            const hex = text.slice(i + 2, i + 6)
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(Number.parseInt(hex, 16))
              i += 6
              break
            }
          }
          return { value: out, nextPos: len, closed: false }
        }
        default:
          out += next
          i += 2
          break
      }
      continue
    }
    out += ch
    i += 1
  }
  return { value: out, nextPos: len, closed: false }
}

function skipBalancedJsonComposite(
  text: string,
  startIdx: number,
): { readonly endPos: number; readonly closed: boolean } {
  const openChar = text[startIdx]
  if (openChar !== '{' && openChar !== '[') {
    return { endPos: startIdx, closed: false }
  }
  let depth = 0
  let inString = false
  let i = startIdx
  const len = text.length
  while (i < len) {
    const ch = text[i]!
    if (inString) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') {
        inString = false
      }
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      i += 1
      continue
    }
    if (ch === '{' || ch === '[') {
      depth += 1
    } else if (ch === '}' || ch === ']') {
      depth -= 1
      if (depth === 0) {
        return { endPos: i + 1, closed: true }
      }
    }
    i += 1
  }
  return { endPos: len, closed: false }
}

const MAX_PARTIAL_JSON_ARRAY_ITEMS = 64

function extractPartialJsonObjectArray(rawSlice: string): unknown[] | undefined {
  if (!rawSlice.startsWith('[')) return undefined
  const items: unknown[] = []
  let i = 1
  const len = rawSlice.length
  while (i < len && items.length < MAX_PARTIAL_JSON_ARRAY_ITEMS) {
    while (i < len) {
      const ch = rawSlice[i]!
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',') {
        i += 1
      } else {
        break
      }
    }
    if (i >= len || rawSlice[i] === ']') break
    if (rawSlice[i] === '{') {
      const comp = skipBalancedJsonComposite(rawSlice, i)
      if (!comp.closed) break
      try {
        items.push(JSON.parse(rawSlice.slice(i, comp.endPos)))
      } catch {
        break
      }
      i = comp.endPos
      continue
    }
    if (rawSlice[i] === '"') {
      const strRes = readJsonStringToken(rawSlice, i)
      if (!strRes.closed) break
      items.push(strRes.value)
      i = strRes.nextPos
      continue
    }
    break
  }
  return items.length > 0 ? items : undefined
}

function extractPartialJsonObject(
  rawText: string,
  depth = 0,
): Record<string, unknown> | undefined {
  if (depth >= MAX_PARTIAL_JSON_DEPTH) return undefined
  const stripped =
    depth === 0
      ? rawText
          .replace(LEADING_DURATION_PREFIX_RE, '')
          .replace(TRAILING_SHIM_TRUNCATED_RE, '')
          .trim()
      : rawText.trim()
  if (!stripped.startsWith('{')) return undefined
  const bounded =
    depth === 0 && stripped.length > MAX_PARTIAL_JSON_SCAN_CHARS
      ? stripped.slice(0, MAX_PARTIAL_JSON_SCAN_CHARS)
      : stripped

  const out: Record<string, unknown> = {}
  let foundAny = false
  let i = 1
  const len = bounded.length

  const skipWs = (): void => {
    while (i < len) {
      const ch = bounded[i]!
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        i += 1
      } else {
        break
      }
    }
  }

  while (i < len) {
    skipWs()
    if (i >= len || bounded[i] === '}') break
    if (bounded[i] === ',') {
      i += 1
      continue
    }
    if (bounded[i] !== '"') break
    const keyToken = readJsonStringToken(bounded, i)
    if (!keyToken.closed) break
    const key = keyToken.value
    i = keyToken.nextPos
    skipWs()
    if (i >= len || bounded[i] !== ':') break
    i += 1
    skipWs()
    if (i >= len) break

    const valChar = bounded[i]!
    const safeKey = key.length > 0 && key.length <= 128 && !FORBIDDEN_RECORD_KEYS.has(key)

    if (valChar === '"') {
      const strToken = readJsonStringToken(bounded, i)
      if (safeKey) {
        out[key] = strToken.value
        foundAny = true
      }
      i = strToken.nextPos
      if (!strToken.closed) break
      continue
    }

    if (valChar === '{' || valChar === '[') {
      const comp = skipBalancedJsonComposite(bounded, i)
      const slice = bounded.slice(i, comp.endPos)
      if (comp.closed) {
        try {
          const parsed: unknown = JSON.parse(slice)
          if (safeKey) {
            out[key] = parsed
            foundAny = true
          }
        } catch {
          // Ignore invalid composite value.
        }
        i = comp.endPos
        continue
      }
      if (valChar === '{' && safeKey && depth + 1 < MAX_PARTIAL_JSON_DEPTH) {
        const nestedPartial = extractPartialJsonObject(slice, depth + 1)
        if (nestedPartial) {
          out[key] = nestedPartial
          foundAny = true
        }
      } else if (valChar === '[' && safeKey) {
        const partialArray = extractPartialJsonObjectArray(slice)
        if (partialArray) {
          out[key] = partialArray
          foundAny = true
        }
      }
      break
    }

    const tokenStart = i
    while (i < len) {
      const ch = bounded[i]!
      if (ch === ',' || ch === '}' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        break
      }
      i += 1
    }
    const rawLit = bounded.slice(tokenStart, i)
    if (safeKey) {
      if (rawLit === 'true') {
        out[key] = true
        foundAny = true
      } else if (rawLit === 'false') {
        out[key] = false
        foundAny = true
      } else if (rawLit === 'null') {
        out[key] = null
        foundAny = true
      } else if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(rawLit)) {
        const num = Number(rawLit)
        if (Number.isFinite(num)) {
          out[key] = num
          foundAny = true
        }
      }
    }
  }

  return foundAny ? out : undefined
}

/**
 * Leniently parse a JSON object from an MCP/tool string or object payload,
 * stripping optional AGY `Duration:` headers, MCP `content` arrays, and
 * shim `\n...[truncated]` suffixes while staying depth- and length-bounded.
 */
export function parseMetisJsonObjectLenient(
  value: unknown,
  depth = 0,
): { readonly record?: Record<string, unknown>; readonly truncated: boolean } {
  if (value === undefined || value === null || depth > 4) {
    return { truncated: false }
  }
  if (typeof value === 'string') {
    return parseJsonObjectLenient(value)
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const blockText =
        typeof item === 'string'
          ? item
          : isPlainObject(item)
            ? typeof item.text === 'string'
              ? item.text
              : typeof item.content === 'string'
                ? item.content
                : isPlainObject(item.content) && typeof item.content.text === 'string'
                  ? item.content.text
                  : undefined
            : undefined
      if (blockText) {
        const parsed = parseJsonObjectLenient(blockText)
        if (parsed.record) return parsed
      }
    }
    const joined = extractTextBlocksFromArray(value)
    return joined ? parseJsonObjectLenient(joined) : { truncated: false }
  }
  if (isPlainObject(value)) {
    if (Array.isArray(value.content)) {
      const fromContent = parseMetisJsonObjectLenient(value.content, depth + 1)
      if (fromContent.record) return fromContent
    }
    const keys = Object.keys(value)
    const isWrapperOnly =
      keys.length > 0 &&
      keys.length <= 3 &&
      keys.every(
        (k) =>
          k === 'output' ||
          k === 'text' ||
          k === 'result' ||
          k === 'content' ||
          k === 'isError' ||
          k === 'duration',
      )
    if (isWrapperOnly) {
      for (const key of ['output', 'text', 'result'] as const) {
        if (typeof value[key] === 'string') {
          const parsed = parseJsonObjectLenient(value[key])
          if (parsed.record) return parsed
        }
      }
    }
    return { record: value, truncated: false }
  }
  return { truncated: false }
}

function parseJsonObjectLenient(
  value: unknown,
): { readonly record?: Record<string, unknown>; readonly truncated: boolean } {
  if (isPlainObject(value)) {
    return { record: value, truncated: false }
  }
  if (typeof value !== 'string') return { truncated: false }
  const withoutDuration = value.replace(LEADING_DURATION_PREFIX_RE, '')
  const hadShimTruncation = TRAILING_SHIM_TRUNCATED_RE.test(withoutDuration)
  const cleaned = withoutDuration.replace(TRAILING_SHIM_TRUNCATED_RE, '').trim()
  if (!cleaned.startsWith('{')) return { truncated: hadShimTruncation }
  if (cleaned.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(cleaned)
      if (isPlainObject(parsed)) {
        return { record: parsed, truncated: hadShimTruncation }
      }
    } catch {
      // Fall through to partial extraction.
    }
  }
  const partial = extractPartialJsonObject(cleaned)
  if (partial) {
    return { record: partial, truncated: true }
  }
  return { truncated: hadShimTruncation }
}

function unwrapLazyInputRecord(
  record: Record<string, unknown> | undefined,
): { readonly record?: Record<string, unknown>; readonly truncated: boolean } {
  if (!record) return { truncated: false }
  const hasWrapperMeta =
    record.ServerName !== undefined ||
    record.serverName !== undefined ||
    record.server_name !== undefined ||
    record.ToolName !== undefined ||
    record.toolName !== undefined ||
    record.tool_name !== undefined
  const rawArgs =
    record.Arguments ?? record.arguments ?? record.args ?? (hasWrapperMeta ? record.input : undefined)
  if (rawArgs !== undefined) {
    const parsedArgs = parseJsonObjectLenient(rawArgs)
    if (parsedArgs.record) {
      return parsedArgs
    }
  }
  return { record, truncated: false }
}

function hasMetisAgentsOutputShape(rec: Record<string, unknown>): boolean {
  for (const key of Object.keys(rec)) {
    if (METIS_AGENTS_OUTPUT_KEYS.has(key)) return true
  }
  return false
}

function extractTextBlocksFromArray(items: readonly unknown[]): string | undefined {
  const parts: string[] = []
  for (const item of items) {
    if (typeof item === 'string' && item.length > 0) {
      parts.push(item)
    } else if (isPlainObject(item)) {
      if (typeof item.text === 'string' && item.text.length > 0) {
        parts.push(item.text)
      } else if (typeof item.content === 'string' && item.content.length > 0) {
        parts.push(item.content)
      } else if (isPlainObject(item.content) && typeof item.content.text === 'string') {
        parts.push(item.content.text)
      }
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function unwrapSubagentOutputRecord(
  value: unknown,
  depth = 0,
): { readonly record?: Record<string, unknown>; readonly truncated: boolean } {
  if (value === undefined || value === null || depth > 4) {
    return { truncated: false }
  }
  if (typeof value === 'string') {
    const parsed = parseJsonObjectLenient(value)
    if (!parsed.record) return { truncated: parsed.truncated }
    if (hasMetisAgentsOutputShape(parsed.record)) {
      return parsed
    }
    const nested = unwrapSubagentOutputRecord(parsed.record, depth + 1)
    if (nested.record) {
      return { record: nested.record, truncated: parsed.truncated || nested.truncated }
    }
    return { truncated: parsed.truncated }
  }
  if (Array.isArray(value)) {
    // Probe individual array blocks first so multi-block MCP outputs do not mis-set
    // truncated or fail when a non-JSON block precedes/follows the JSON envelope.
    for (const item of value) {
      const blockText =
        typeof item === 'string'
          ? item
          : isPlainObject(item)
            ? typeof item.text === 'string'
              ? item.text
              : typeof item.content === 'string'
                ? item.content
                : isPlainObject(item.content) && typeof item.content.text === 'string'
                  ? item.content.text
                  : undefined
            : undefined
      if (blockText) {
        const single = unwrapSubagentOutputRecord(blockText, depth + 1)
        if (single.record) return single
      } else if (isPlainObject(item) && hasMetisAgentsOutputShape(item)) {
        return { record: item, truncated: false }
      }
    }
    const text = extractTextBlocksFromArray(value)
    return text ? unwrapSubagentOutputRecord(text, depth + 1) : { truncated: false }
  }
  if (isPlainObject(value)) {
    if (hasMetisAgentsOutputShape(value)) {
      return { record: value, truncated: false }
    }
    if (Array.isArray(value.content)) {
      const fromContent = unwrapSubagentOutputRecord(value.content, depth + 1)
      if (fromContent.record) return fromContent
    }
    for (const key of ['output', 'text', 'result', 'content'] as const) {
      const candidate = value[key]
      if (candidate !== undefined) {
        const nested = unwrapSubagentOutputRecord(candidate, depth + 1)
        if (nested.record) return nested
      }
    }
  }
  return { truncated: false }
}

const SUBAGENT_OP_SUFFIX_RE =
  /(?:^|[:/._-])(agent_spawn|agent_send|agent_status|agent_cancel|manage_subagents|manage_subagent|list_subagents)$/i

function resolveSubagentOperationInfo(
  name: string | undefined,
  mcpServer: string | undefined,
  mcpTool: string | undefined,
): {
  readonly operation: MetisToolSubagentOperation
  readonly isMetisAgents: boolean
} {
  // Never hijack an explicit foreign / shadowed MCP server (commit 35f0886 isolation).
  const trimmedServer = mcpServer?.trim()
  if (trimmedServer && !isMetisAgentsMcpServer(trimmedServer)) {
    return { operation: 'delegate', isMetisAgents: false }
  }

  const candidates = [mcpTool, name]
  let matchedOp: MetisToolSubagentOperation | undefined
  let matchedMetisVerb = false

  for (const raw of candidates) {
    if (!raw) continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const match = SUBAGENT_OP_SUFFIX_RE.exec(trimmed)
    if (!match?.[1]) continue
    const verb = match[1].toLowerCase()
    if (verb === 'agent_spawn') {
      matchedOp = 'spawn'
      matchedMetisVerb = true
      break
    }
    if (verb === 'agent_send') {
      matchedOp = 'send'
      matchedMetisVerb = true
      break
    }
    if (verb === 'agent_status') {
      matchedOp = 'status'
      matchedMetisVerb = true
      break
    }
    if (verb === 'agent_cancel') {
      matchedOp = 'cancel'
      matchedMetisVerb = true
      break
    }
    if (verb === 'manage_subagents' || verb === 'manage_subagent' || verb === 'list_subagents') {
      matchedOp = 'status'
      break
    }
  }

  return {
    operation: matchedOp ?? 'delegate',
    isMetisAgents: Boolean(isMetisAgentsMcpServer(mcpServer) || matchedMetisVerb),
  }
}

function firstTrimmedStringField(
  rec: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
  maxLen = MAX_TOOL_VIEW_META_CHARS,
): string | undefined {
  if (!rec) return undefined
  for (const key of keys) {
    const v = parseViewTrimmedString(rec[key], maxLen)
    if (v !== undefined) return v
  }
  return undefined
}

function firstBooleanField(
  rec: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
): boolean | undefined {
  if (!rec) return undefined
  for (const key of keys) {
    if (typeof rec[key] === 'boolean') return rec[key]
  }
  return undefined
}

function firstNonNegIntField(
  rec: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
): number | undefined {
  if (!rec) return undefined
  for (const key of keys) {
    const n = parseViewNonNegInt(rec[key])
    if (n !== undefined) return n
  }
  return undefined
}

/** Input accepted by `buildSubagentToolViewPayload`. */
export interface BuildSubagentToolViewPayloadInput {
  readonly name?: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly status?: 'running' | 'done' | 'error'
  readonly summary?: string
  readonly delegatedChildSessionId?: string
  readonly structuredInput?: Readonly<Record<string, unknown>>
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly fullOutputText?: string
  readonly truncated?: boolean
}

/**
 * Build a bounded canonical `MetisToolSubagentViewPayload` from full or preview
 * inputs/outputs for `metis-agents` (`agent_spawn`, `agent_send`, `agent_status`,
 * `agent_cancel`) and generic subagent delegation tools.
 */
export function buildSubagentToolViewPayload(
  input: BuildSubagentToolViewPayloadInput,
): MetisToolSubagentViewPayload | undefined {
  const { operation, isMetisAgents } = resolveSubagentOperationInfo(
    input.name,
    input.mcpServer,
    input.mcpTool,
  )

  const parsedFromRawInput =
    typeof input.rawInput === 'string'
      ? parseJsonObjectLenient(input.rawInput)
      : input.structuredInput
        ? { record: undefined, truncated: false }
        : parseJsonObjectLenient(input.rawInput)
  const mergedRawInputRec =
    input.structuredInput && parsedFromRawInput.record
      ? { ...parsedFromRawInput.record, ...input.structuredInput }
      : ((input.structuredInput as Record<string, unknown> | undefined) ??
          parsedFromRawInput.record)
  const unwrappedInput = unwrapLazyInputRecord(mergedRawInputRec)
  const inputRec = unwrappedInput.record

  const outputFromRaw = unwrapSubagentOutputRecord(input.rawOutput)
  const outputFromText = outputFromRaw.record
    ? { record: undefined, truncated: false }
    : unwrapSubagentOutputRecord(input.fullOutputText)
  const outputRec = outputFromRaw.record ?? outputFromText.record
  let wasTruncated = Boolean(
    input.truncated === true ||
      outputFromRaw.truncated ||
      outputFromText.truncated ||
      outputRec?.truncated === true,
  )

  const childSessionId =
    firstTrimmedStringField(
      outputRec,
      ['child_session_id', 'childSessionId', 'subagent_session_id', 'subagentSessionId'],
      256,
    ) ??
    firstTrimmedStringField(
      inputRec,
      ['child_session_id', 'childSessionId', 'subagent_session_id', 'subagentSessionId'],
      256,
    ) ??
    parseViewTrimmedString(input.delegatedChildSessionId, 256)

  const role =
    firstTrimmedStringField(outputRec, ['role', 'Role'], 128) ??
    firstTrimmedStringField(
      inputRec,
      ['role', 'Role', 'subagent_type', 'subagentType', 'TypeName', 'typeName'],
      128,
    )

  const title =
    firstTrimmedStringField(outputRec, ['title', 'Title', 'label', 'Label'], 512) ??
    firstTrimmedStringField(inputRec, ['title', 'Title', 'label', 'Label', 'name', 'Name'], 512)

  const prompt = firstTrimmedStringField(
    inputRec,
    ['prompt', 'Prompt', 'task', 'goal', 'description'],
    MAX_TOOL_VIEW_SUBAGENT_PROMPT_CHARS,
  )

  const engine =
    firstTrimmedStringField(outputRec, ['engine'], 128) ??
    firstTrimmedStringField(inputRec, ['engine'], 128)
  const model =
    firstTrimmedStringField(outputRec, ['model'], 256) ??
    firstTrimmedStringField(inputRec, ['model'], 256)
  const mode =
    normalizeSubagentViewMode(outputRec?.mode) ?? normalizeSubagentViewMode(inputRec?.mode)
  const cwd = firstTrimmedStringField(inputRec, ['cwd', 'Cwd'])
  const outputPath = firstTrimmedStringField(inputRec, ['output_path', 'outputPath'])
  const wait = firstBooleanField(inputRec, ['wait'])
  const waitMs = firstNonNegIntField(inputRec, ['wait_ms', 'waitMs'])
  const timeoutMs = firstNonNegIntField(inputRec, ['timeout_ms', 'timeoutMs'])
  const notifyOnComplete = firstBooleanField(inputRec, ['notify_on_complete', 'notifyOnComplete'])
  const includeCompleted = firstBooleanField(inputRec, ['include_completed', 'includeCompleted'])

  let childStatus = firstTrimmedStringField(outputRec, ['status'], 64)
  if (!childStatus && operation === 'cancel' && outputRec?.cancelled === true) {
    childStatus = 'cancelled'
  }
  const childState = firstTrimmedStringField(outputRec, ['state'], 64)
  const stopReason = firstTrimmedStringField(outputRec, ['stop_reason', 'stopReason'], 128)
  const elapsedMs = firstNonNegIntField(outputRec, ['elapsed_ms', 'elapsedMs'])
  const offset =
    firstNonNegIntField(outputRec, ['offset']) ?? firstNonNegIntField(inputRec, ['offset'])
  const nextOffset = firstNonNegIntField(outputRec, ['next_offset', 'nextOffset'])
  const totalReplyBytes = firstNonNegIntField(outputRec, ['total_reply_bytes', 'totalReplyBytes'])
  const hasMore = firstBooleanField(outputRec, ['has_more', 'hasMore'])
  const limitBytes = firstNonNegIntField(inputRec, ['limit_bytes', 'limitBytes'])
  const copiedToPath = firstTrimmedStringField(outputRec, ['copied_to_path', 'copiedToPath'])

  let error = firstTrimmedStringField(outputRec, ['error'], MAX_TOOL_VIEW_META_CHARS)
  if (!error && isPlainObject(outputRec?.error)) {
    error = firstTrimmedStringField(outputRec.error, ['message', 'reason', 'error'])
  }
  if (!error && input.status === 'error' && !outputRec) {
    const rawErrText =
      typeof input.fullOutputText === 'string'
        ? input.fullOutputText
        : typeof input.rawOutput === 'string'
          ? input.rawOutput
          : Array.isArray(input.rawOutput)
            ? extractTextBlocksFromArray(input.rawOutput)
            : isPlainObject(input.rawOutput)
              ? Array.isArray(input.rawOutput.content)
                ? extractTextBlocksFromArray(input.rawOutput.content)
                : firstTrimmedStringField(input.rawOutput, ['error', 'message', 'reason', 'text', 'output'])
              : undefined
    if (rawErrText) {
      const cleanedErr = rawErrText
        .replace(LEADING_DURATION_PREFIX_RE, '')
        .replace(TRAILING_SHIM_TRUNCATED_RE, '')
        .trim()
      if (cleanedErr.length > 0) {
        error =
          cleanedErr.length > MAX_TOOL_VIEW_META_CHARS
            ? cleanedErr.slice(0, MAX_TOOL_VIEW_META_CHARS)
            : cleanedErr
      }
    }
  }

  let reply: string | undefined
  if (typeof outputRec?.reply === 'string' && outputRec.reply.length > 0) {
    reply = outputRec.reply
  } else if (!isMetisAgents && !outputRec && typeof input.fullOutputText === 'string') {
    const cleaned = input.fullOutputText
      .replace(LEADING_DURATION_PREFIX_RE, '')
      .replace(TRAILING_SHIM_TRUNCATED_RE, '')
      .trim()
    if (cleaned.length > 0 && !cleaned.startsWith('{') && !cleaned.startsWith('[')) {
      reply = cleaned
    }
  }

  let artifacts: MetisToolSubagentArtifact[] | undefined
  if (Array.isArray(outputRec?.artifacts)) {
    const collected: MetisToolSubagentArtifact[] = []
    for (const rawArt of outputRec.artifacts) {
      if (collected.length >= MAX_TOOL_VIEW_SUBAGENT_ARTIFACTS) break
      if (!isPlainObject(rawArt)) continue
      const artPath =
        parseViewTrimmedString(rawArt.relativePath) ??
        parseViewTrimmedString(rawArt.path) ??
        parseViewTrimmedString(rawArt.name)
      if (!artPath) continue
      const artName = parseViewTrimmedString(rawArt.name, 256)
      const artKind = parseViewTrimmedString(rawArt.kind, 64)
      const artMime = parseViewTrimmedString(rawArt.mimeType, 128)
      const artBytes = parseViewNonNegInt(rawArt.bytes ?? rawArt.sizeBytes)
      collected.push({
        path: artPath,
        ...(artName !== undefined ? { name: artName } : {}),
        ...(artKind !== undefined ? { kind: artKind } : {}),
        ...(artMime !== undefined ? { mimeType: artMime } : {}),
        ...(artBytes !== undefined ? { bytes: artBytes } : {}),
      })
    }
    if (collected.length > 0) artifacts = collected
  }

  let warnings: string[] | undefined
  if (Array.isArray(outputRec?.warnings)) {
    const collected: string[] = []
    for (const rawWarn of outputRec.warnings) {
      if (collected.length >= MAX_TOOL_VIEW_SUBAGENT_WARNINGS) break
      const clean = parseViewTrimmedString(rawWarn, MAX_TOOL_VIEW_SHORT_CHARS)
      if (clean) collected.push(clean)
    }
    if (collected.length > 0) warnings = collected
  }

  let children: MetisToolSubagentChildSummary[] | undefined
  if (Array.isArray(outputRec?.children)) {
    const collected: MetisToolSubagentChildSummary[] = []
    for (const rawChild of outputRec.children) {
      if (collected.length >= MAX_TOOL_VIEW_SUBAGENT_CHILDREN) {
        wasTruncated = true
        break
      }
      if (!isPlainObject(rawChild)) continue
      const cid =
        parseViewTrimmedString(rawChild.child_session_id, 256) ??
        parseViewTrimmedString(rawChild.childSessionId, 256) ??
        parseViewTrimmedString(rawChild.id, 256)
      if (!cid) continue
      const cRole = parseViewTrimmedString(rawChild.role, 128)
      const cTitle = parseViewTrimmedString(rawChild.title, 512)
      const cEngine = parseViewTrimmedString(rawChild.engine, 128)
      const cStatus = parseViewTrimmedString(rawChild.status, 64)
      const cState = parseViewTrimmedString(rawChild.state, 64)
      const cMode = normalizeSubagentViewMode(rawChild.mode)
      const cElapsedMs = parseViewNonNegInt(rawChild.elapsed_ms ?? rawChild.elapsedMs)
      const cUnconsumed = rawChild.unconsumed === true ? true : undefined
      const cLastActivityMs = parseViewNonNegInt(
        rawChild.last_activity_ms ?? rawChild.lastActivityMs,
      )
      collected.push({
        childSessionId: cid,
        ...(cRole !== undefined ? { role: cRole } : {}),
        ...(cTitle !== undefined ? { title: cTitle } : {}),
        ...(cEngine !== undefined ? { engine: cEngine } : {}),
        ...(cStatus !== undefined ? { status: cStatus } : {}),
        ...(cState !== undefined ? { state: cState } : {}),
        ...(cMode !== undefined ? { mode: cMode } : {}),
        ...(cElapsedMs !== undefined ? { elapsedMs: cElapsedMs } : {}),
        ...(cUnconsumed !== undefined ? { unconsumed: cUnconsumed } : {}),
        ...(cLastActivityMs !== undefined ? { lastActivityMs: cLastActivityMs } : {}),
      })
    }
    children = collected
  }

  const totalChildren =
    firstNonNegIntField(outputRec, ['total', 'totalChildren']) ??
    (children !== undefined ? children.length : undefined)

  const hasAnyStructuredSignal = Boolean(
    childSessionId ||
      role ||
      title ||
      prompt ||
      reply ||
      error ||
      childStatus ||
      children !== undefined ||
      artifacts !== undefined ||
      copiedToPath ||
      warnings !== undefined,
  )

  if (!isMetisAgents && !hasAnyStructuredSignal) {
    return undefined
  }

  const parsed = parseMetisToolViewPayload({
    kind: 'subagent',
    operation,
    ...(childSessionId !== undefined ? { childSessionId } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(outputPath !== undefined ? { outputPath } : {}),
    ...(wait !== undefined ? { wait } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(notifyOnComplete !== undefined ? { notifyOnComplete } : {}),
    ...(includeCompleted !== undefined ? { includeCompleted } : {}),
    ...(childStatus !== undefined ? { childStatus } : {}),
    ...(childState !== undefined ? { childState } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(reply !== undefined ? { reply } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(totalReplyBytes !== undefined ? { totalReplyBytes } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(limitBytes !== undefined ? { limitBytes } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(copiedToPath !== undefined ? { copiedToPath } : {}),
    ...(warnings !== undefined ? { warnings } : {}),
    ...(children !== undefined ? { children } : {}),
    ...(totalChildren !== undefined ? { totalChildren } : {}),
    ...(wasTruncated ? { truncated: true } : {}),
  })
  return parsed?.kind === 'subagent' ? parsed : undefined
}

/**
 * Merge two `MetisToolSubagentViewPayload` snapshots (e.g. initial `running` call
 * carrying full input metadata + later `done`/`error` frame carrying output fields).
 */
export function mergeSubagentToolViewPayload(
  existing: MetisToolSubagentViewPayload,
  incoming: MetisToolSubagentViewPayload,
): MetisToolSubagentViewPayload {
  const operation: MetisToolSubagentOperation =
    incoming.operation !== 'delegate' ? incoming.operation : existing.operation
  const childSessionId = incoming.childSessionId ?? existing.childSessionId
  const role = incoming.role ?? existing.role
  const title = incoming.title ?? existing.title
  const prompt = (() => {
    if (incoming.prompt === undefined) return existing.prompt
    if (existing.prompt !== undefined && existing.prompt.length > incoming.prompt.length) {
      const prefix = incoming.prompt.endsWith('…')
        ? incoming.prompt.slice(0, -1)
        : incoming.prompt
      if (prefix.length > 0 && existing.prompt.startsWith(prefix)) {
        return existing.prompt
      }
    }
    return incoming.prompt
  })()
  const engine = incoming.engine ?? existing.engine
  const model = incoming.model ?? existing.model
  const mode = incoming.mode ?? existing.mode
  const cwd = incoming.cwd ?? existing.cwd
  const outputPath = incoming.outputPath ?? existing.outputPath
  const wait = incoming.wait ?? existing.wait
  const waitMs = incoming.waitMs ?? existing.waitMs
  const timeoutMs = incoming.timeoutMs ?? existing.timeoutMs
  const notifyOnComplete = incoming.notifyOnComplete ?? existing.notifyOnComplete
  const includeCompleted = incoming.includeCompleted ?? existing.includeCompleted
  const childStatus = incoming.childStatus ?? existing.childStatus
  const childState = incoming.childState ?? existing.childState
  const stopReason = incoming.stopReason ?? existing.stopReason
  const elapsedMs = incoming.elapsedMs ?? existing.elapsedMs
  const reply = incoming.reply ?? existing.reply
  const error = incoming.error ?? existing.error
  const offset = incoming.offset ?? existing.offset
  const nextOffset = incoming.nextOffset ?? existing.nextOffset
  const totalReplyBytes = incoming.totalReplyBytes ?? existing.totalReplyBytes
  const hasMore = incoming.hasMore ?? existing.hasMore
  const limitBytes = incoming.limitBytes ?? existing.limitBytes
  const artifacts = incoming.artifacts ?? existing.artifacts
  const copiedToPath = incoming.copiedToPath ?? existing.copiedToPath
  const warnings = incoming.warnings ?? existing.warnings
  const children = incoming.children ?? existing.children
  const totalChildren = incoming.totalChildren ?? existing.totalChildren
  const incomingHasFreshOutput =
    incoming.reply !== undefined ||
    incoming.children !== undefined ||
    incoming.error !== undefined ||
    incoming.childStatus !== undefined
  const truncated = incomingHasFreshOutput
    ? incoming.truncated
    : (incoming.truncated ?? existing.truncated)

  return {
    kind: 'subagent',
    operation,
    ...(childSessionId !== undefined ? { childSessionId } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(outputPath !== undefined ? { outputPath } : {}),
    ...(wait !== undefined ? { wait } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(notifyOnComplete !== undefined ? { notifyOnComplete } : {}),
    ...(includeCompleted !== undefined ? { includeCompleted } : {}),
    ...(childStatus !== undefined ? { childStatus } : {}),
    ...(childState !== undefined ? { childState } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(reply !== undefined ? { reply } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(totalReplyBytes !== undefined ? { totalReplyBytes } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(limitBytes !== undefined ? { limitBytes } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(copiedToPath !== undefined ? { copiedToPath } : {}),
    ...(warnings !== undefined ? { warnings } : {}),
    ...(children !== undefined ? { children } : {}),
    ...(totalChildren !== undefined ? { totalChildren } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
  }
}

/** Canonical slash command receipt categories distinguishing state mutations from read-only queries. */
export const METIS_COMMAND_CATEGORIES = ['mutation', 'query'] as const

export type MetisCommandCategory = (typeof METIS_COMMAND_CATEGORIES)[number]

/** Narrow an arbitrary value to a canonical `MetisCommandCategory`. */
export function parseMetisCommandCategory(value: unknown): MetisCommandCategory | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_COMMAND_CATEGORIES.find((category) => category === normalized)
}

export interface MetisToolCallEvent extends MetisSessionEventBase {
  readonly kind: 'tool_call'
  readonly callId: string
  readonly name: string
  readonly toolKind?: MetisToolKind | (string & {})
  readonly summary?: string
  readonly brief?: string
  readonly startedAtMs?: number
  readonly status: 'running' | 'done' | 'error'
  readonly inputPreview?: string
  readonly outputPreview?: string
  readonly outputTail?: string
  readonly streaming?: boolean
  readonly viewPayload?: MetisToolViewPayload
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly durationMs?: number
  readonly exitCode?: number
  readonly locations?: readonly MetisToolLocation[]
  readonly diff?: MetisToolDiffPreview
  readonly command?: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly mcpSemanticKind?: MetisMcpSemanticKind
  readonly parentToolCallId?: string
  readonly isSubagent?: boolean
  readonly childSessionId?: string
  readonly delegatedChildSessionId?: string
  readonly originChildSessionId?: string
}

export interface MetisPermissionRequestEvent extends MetisSessionEventBase {
  readonly kind: 'permission_request'
  readonly requestId: string
  readonly toolName?: string
  readonly title?: string
  readonly command?: string
  readonly risk?: 'low' | 'medium' | 'high'
  readonly strict?: boolean
  readonly capability?: MetisCapabilityId
  readonly diffPreview?: string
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
  readonly commandArgs?: string
  readonly commandCategory?: MetisCommandCategory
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
  readonly header?: string
  readonly detail?: string
  readonly message?: string
  readonly prompt?: string
  readonly multiSelect?: boolean
  readonly options?: readonly HostQuestionOption[]
  readonly questions?: readonly HostQuestionItem[]
  readonly url?: string
  readonly schema?: HostElicitationFormSchema
  readonly awaitingExternal?: boolean
  readonly source?: 'dsh' | 'acp'
}

export type HostQuestionAnswerKind =
  | 'preset_only'
  | 'preset_with_supplement'
  | 'custom_only'

export interface HostQuestionStructuredAnswer {
  readonly questionId?: string
  readonly kind?: HostQuestionAnswerKind
  readonly selected: readonly string[]
  readonly custom?: string
  readonly modelText?: string
}

export interface MetisQuestionResolvedEvent extends MetisSessionEventBase {
  readonly kind: 'question_resolved'
  readonly requestId: string
  readonly action?: MetisElicitationAction
  readonly status?: 'resolved' | 'cancelled' | 'declined' | 'completed'
  readonly content?: Readonly<Record<string, unknown>>
  readonly answers?: readonly HostQuestionStructuredAnswer[]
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
  readonly roleId?: string
  readonly roleName?: string
  readonly onAsk?: MetisOnAskPolicy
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
  readonly delegationDepth?: number
  readonly subagentCanCancel?: boolean
  readonly artifactCount?: number
  readonly artifacts?: readonly MetisSessionArtifact[]
  readonly queuedCount?: number
  readonly queuedMessages?: readonly HostQueuedMessageItem[]
  readonly queuePaused?: boolean
  readonly queuePausedReason?: 'host_restart' | 'recovery_failed'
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

// ---------------------------------------------------------------------------
// Dynamic Work Execution Context & User Message Wire Envelope Helpers
// ---------------------------------------------------------------------------

export interface ExecutionContextEnvelopeInput {
  readonly kind: MetisExecutionContextKind
  readonly workId?: string
  readonly stage?: string
  readonly revision?: number
  readonly role?: string
  readonly from?: string
  readonly to?: string
  readonly round?: string
  readonly reviewArtifactId?: string
  readonly skill?: string
  readonly body: string
}

export interface ParsedExecutionContextEnvelope {
  readonly kind: MetisExecutionContextKind
  readonly workId?: string
  readonly stage?: string
  readonly revision?: number
  readonly role?: string
  readonly from?: string
  readonly to?: string
  readonly round?: string
  readonly reviewArtifactId?: string
  readonly skill?: string
  readonly attrs: Readonly<Record<string, string>>
  readonly body: string
  readonly raw: string
}

const ESCAPABLE_EXEC_CTX_CLOSE_TAG_RE =
  /<(\\*)\/(\s*)(METIS_EXECUTION_CONTEXT|USER_MESSAGE|system-reminder)(\s*)>/gi
const ESCAPABLE_EXEC_CTX_OPEN_TAG_RE =
  /<(\\*)(METIS_EXECUTION_CONTEXT|USER_MESSAGE|system-reminder)(?=[\s/>])/gi

/**
 * Neutralize embedded closing/opening envelope tags inside execution context
 * bodies so untrusted Work text (specs, titles, comments) can never break out
 * of `<METIS_EXECUTION_CONTEXT>`, `<USER_MESSAGE>`, or `<system-reminder>`.
 */
export function sanitizeExecutionContextBody(text: string): string {
  return text
    .replace(ESCAPABLE_EXEC_CTX_CLOSE_TAG_RE, '<$1\\/$2$3$4>')
    .replace(ESCAPABLE_EXEC_CTX_OPEN_TAG_RE, '<$1\\$2')
}

function unescapeExecutionContextAttr(value: string): string {
  return value
    .replace(/&#10;/g, '\n')
    .replace(/&#13;/g, '\r')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

/**
 * Format a `<METIS_EXECUTION_CONTEXT ...>...</METIS_EXECUTION_CONTEXT>` wire
 * block with attribute escaping and body tag sanitization.
 */
export function formatExecutionContextEnvelope(input: ExecutionContextEnvelopeInput): string {
  const attrs = formatInlineContextAttrs([
    ['kind', input.kind],
    ['work_id', input.workId],
    ['stage', input.stage],
    [
      'revision',
      input.revision !== undefined && Number.isFinite(input.revision)
        ? String(Math.trunc(input.revision))
        : undefined,
    ],
    ['role', input.role],
    ['from', input.from],
    ['to', input.to],
    ['round', input.round],
    ['review_artifact_id', input.reviewArtifactId],
    ['skill', input.skill],
  ])
  const sanitizedBody = sanitizeExecutionContextBody(input.body.trim())
  const headerComment = '<!-- System-injected Metis execution context; not a human message -->'
  const inner = sanitizedBody.length > 0 ? `${headerComment}\n${sanitizedBody}` : headerComment
  return `<METIS_EXECUTION_CONTEXT${attrs}>\n${inner}\n</METIS_EXECUTION_CONTEXT>`
}

/**
 * Wrap a real user message in `<USER_MESSAGE>...</USER_MESSAGE>` when paired
 * with a `<METIS_EXECUTION_CONTEXT>` block on the wire.
 */
export function wrapMetisUserMessageEnvelope(userText: string): string {
  return `<USER_MESSAGE>\n${userText}\n</USER_MESSAGE>`
}

const EXEC_CTX_ENVELOPE_RE =
  /^<METIS_EXECUTION_CONTEXT\b([^>]*)>\r?\n?([\s\S]*?)\r?\n?<\/METIS_EXECUTION_CONTEXT>$/
const EXEC_CTX_CLOSE_TAG = '</METIS_EXECUTION_CONTEXT>'
const EXEC_CTX_MULTI_ENVELOPE_RE =
  /<METIS_EXECUTION_CONTEXT\b([^>]*)>\r?\n?([\s\S]*?)\r?\n?<\/METIS_EXECUTION_CONTEXT>/g
const EXEC_CTX_ATTR_RE = /([A-Za-z_][A-Za-z0-9_-]*)="([^"]*)"/g

/**
 * Strictly parse a single `<METIS_EXECUTION_CONTEXT ...>...</METIS_EXECUTION_CONTEXT>`
 * wire block (ignoring outer whitespace). Returns `undefined` if not a valid single
 * envelope or if the body contains an embedded closing `</METIS_EXECUTION_CONTEXT>` tag.
 */
export function parseExecutionContextEnvelope(
  raw: string,
): ParsedExecutionContextEnvelope | undefined {
  const trimmed = raw.trim()
  const match = EXEC_CTX_ENVELOPE_RE.exec(trimmed)
  if (!match) return undefined

  const attrStr = match[1] ?? ''
  const rawBody = match[2] ?? ''
  // Reject matching across an embedded closing tag (e.g., two concatenated envelopes).
  if (rawBody.includes(EXEC_CTX_CLOSE_TAG)) return undefined
  const attrs: Record<string, string> = {}
  EXEC_CTX_ATTR_RE.lastIndex = 0
  let attrMatch: RegExpExecArray | null = EXEC_CTX_ATTR_RE.exec(attrStr)
  while (attrMatch !== null) {
    const key = attrMatch[1]
    const val = attrMatch[2]
    if (key && val !== undefined) {
      attrs[key] = unescapeExecutionContextAttr(val)
    }
    attrMatch = EXEC_CTX_ATTR_RE.exec(attrStr)
  }

  const kind = parseMetisExecutionContextKind(attrs.kind)
  if (!kind) return undefined

  const revNum = attrs.revision !== undefined ? Number(attrs.revision) : undefined
  const revision =
    revNum !== undefined && Number.isFinite(revNum) && Number.isInteger(revNum)
      ? revNum
      : undefined

  return {
    kind,
    ...(attrs.work_id ? { workId: attrs.work_id } : {}),
    ...(attrs.stage ? { stage: attrs.stage } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(attrs.role ? { role: attrs.role } : {}),
    ...(attrs.from ? { from: attrs.from } : {}),
    ...(attrs.to ? { to: attrs.to } : {}),
    ...(attrs.round ? { round: attrs.round } : {}),
    ...(attrs.review_artifact_id ? { reviewArtifactId: attrs.review_artifact_id } : {}),
    ...(attrs.skill ? { skill: attrs.skill } : {}),
    attrs,
    body: rawBody,
    raw: trimmed,
  }
}

/**
 * Strictly parse one or more consecutive `<METIS_EXECUTION_CONTEXT ...>...</METIS_EXECUTION_CONTEXT>`
 * envelopes separated only by whitespace. Returns `[]` if any non-whitespace text appears
 * outside valid envelopes or if any block is malformed.
 */
export function parseExecutionContextEnvelopes(
  raw: string,
): readonly ParsedExecutionContextEnvelope[] {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('<METIS_EXECUTION_CONTEXT')) return []

  const results: ParsedExecutionContextEnvelope[] = []
  EXEC_CTX_MULTI_ENVELOPE_RE.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null = EXEC_CTX_MULTI_ENVELOPE_RE.exec(trimmed)
  while (match !== null) {
    // Reject any non-whitespace text between consecutive envelopes.
    if (trimmed.slice(cursor, match.index).trim().length > 0) {
      return []
    }
    const parsed = parseExecutionContextEnvelope(match[0])
    if (!parsed) return []
    results.push(parsed)
    cursor = match.index + match[0].length
    match = EXEC_CTX_MULTI_ENVELOPE_RE.exec(trimmed)
  }
  if (results.length === 0 || trimmed.slice(cursor).trim().length > 0) {
    return []
  }
  return results
}

const USER_MESSAGE_OPEN_TAG = '<USER_MESSAGE>'
const USER_MESSAGE_CLOSE_TAG = '</USER_MESSAGE>'

/**
 * Strictly unwrap ONE outermost `<USER_MESSAGE>...</USER_MESSAGE>` envelope,
 * stripping at most one leading newline after `<USER_MESSAGE>` and one trailing
 * newline before `</USER_MESSAGE>` so arbitrary inner user text (including literal
 * nested tags) round-trips losslessly.
 *
 * Callers MUST only invoke this when a paired `<METIS_EXECUTION_CONTEXT>` was
 * stripped from the same wire message so literal user prose is never altered.
 */
export function unwrapMetisUserMessageEnvelope(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith(USER_MESSAGE_OPEN_TAG) || !trimmed.endsWith(USER_MESSAGE_CLOSE_TAG)) {
    return text
  }
  let inner = trimmed.slice(USER_MESSAGE_OPEN_TAG.length, trimmed.length - USER_MESSAGE_CLOSE_TAG.length)
  if (inner.startsWith('\r\n')) {
    inner = inner.slice(2)
  } else if (inner.startsWith('\n')) {
    inner = inner.slice(1)
  }
  if (inner.endsWith('\r\n')) {
    inner = inner.slice(0, -2)
  } else if (inner.endsWith('\n')) {
    inner = inner.slice(0, -1)
  }
  return inner
}

// ---------------------------------------------------------------------------
// Unified Agent Skills Runtime HTTP Contracts (`/api/metis/runtime/skills*`)
// ---------------------------------------------------------------------------

export interface RuntimeSkillsListResponse {
  readonly ok: true
  readonly skills: readonly MetisSkillSummary[]
  readonly shadowed: readonly MetisShadowedSkill[]
  readonly diagnostics: readonly MetisSkillDiagnostic[]
  readonly catalogDigest: string
}

export interface RuntimeSkillGetResponse {
  readonly ok: true
  readonly skill: MetisSkillDetail
}

export type RuntimeSkillMutateRequest =
  | {
      readonly action: 'set_enabled'
      readonly name: string
      readonly enabled: boolean
      readonly cwd?: string
    }
  | {
      readonly action: 'set_role_scope'
      readonly name: string
      readonly allowedRoles: readonly string[]
      readonly cwd?: string
    }
  | {
      readonly action: 'set_trust'
      readonly name: string
      readonly trustLevel: 'trusted' | 'read_only' | 'revoke'
      readonly expectedContentHash: string
      readonly cwd?: string
    }
  | {
      readonly action: 'upsert'
      readonly name: string
      readonly content: string
      readonly allowedRoles?: readonly string[]
      readonly trustCurrentVersion?: boolean
      readonly cwd?: string
    }

export interface RuntimeSkillMutateResponse {
  readonly ok: true
  readonly skill: MetisSkillDetail
}

export interface RuntimeSkillDeleteResponse {
  readonly ok: true
  readonly name: string
  readonly deleted: true
}

export interface RuntimeSkillInstallPreviewRequest {
  readonly phase: 'preview'
  readonly source?: string
  readonly archiveBase64?: string
  readonly archiveFilename?: string
  readonly localPaths?: readonly string[]
  readonly cwd?: string
  readonly skipLlmAudit?: boolean
}

export interface RuntimeSkillInstallPreviewCandidate {
  readonly name: string
  readonly description: string
  readonly dialect: AgentSkillDialect
  readonly sourceType: MetisSkillSourceType
  readonly sourceUri: string
  readonly subpath?: string
  readonly requestedRef?: string
  readonly resolvedRevision?: string
  readonly integrity?: string
  readonly conflictScope?: MetisSkillScope
  readonly defaultAllowedRoles: readonly string[]
  readonly rawMarkdown: string
  readonly audit: MetisSkillSecurityAudit
  readonly skippedItems?: readonly string[]
  readonly diagnostics: readonly MetisSkillDiagnostic[]
}

export interface RuntimeSkillInstallPreviewResponse {
  readonly ok: true
  readonly phase: 'preview'
  readonly stageId: string
  readonly expiresAt: string
  readonly candidates: readonly RuntimeSkillInstallPreviewCandidate[]
  readonly warnings: readonly string[]
}

export interface RuntimeSkillInstallTrustSelection {
  readonly trustLevel: 'trusted' | 'read_only'
  readonly expectedContentHash: string
  readonly allowedRoles?: readonly string[]
}

export interface RuntimeSkillInstallApplyRequest {
  readonly phase: 'apply'
  readonly stageId: string
  readonly selectedNames: readonly string[]
  readonly targetScope?: 'user' | 'workspace'
  readonly cwd?: string
  readonly trustSelection?: Readonly<Record<string, RuntimeSkillInstallTrustSelection>>
}

export interface RuntimeSkillInstallApplyResponse {
  readonly ok: true
  readonly phase: 'apply'
  readonly installed: readonly MetisSkillDetail[]
}

export interface RuntimeSkillCheckUpdatesRequest {
  readonly names?: readonly string[]
  readonly cwd?: string
}

export interface RuntimeSkillUpdateStatusEntry {
  readonly name: string
  readonly scope: MetisSkillScope
  readonly sourceType: MetisSkillSourceType
  readonly sourceUri: string
  readonly currentRevision?: string
  readonly latestRevision?: string
  readonly currentHash: string
  readonly lockedHash: string
  readonly locallyModified: boolean
  readonly updateAvailable: boolean
  readonly status: 'up_to_date' | 'update_available' | 'error' | 'untracked'
  readonly error?: string
}

export interface RuntimeSkillCheckUpdatesResponse {
  readonly ok: true
  readonly checkedAt: string
  readonly entries: readonly RuntimeSkillUpdateStatusEntry[]
}

export interface RuntimeSkillUpdatePreviewRequest {
  readonly phase: 'preview'
  readonly name: string
  readonly cwd?: string
  readonly skipLlmAudit?: boolean
}

export interface RuntimeSkillUpdateFileDiff {
  readonly relativePath: string
  readonly status: 'added' | 'modified' | 'deleted'
  readonly unifiedDiff: string
  readonly isScript: boolean
}

export interface RuntimeSkillUpdatePreviewResponse {
  readonly ok: true
  readonly phase: 'preview'
  readonly stageId: string
  readonly expiresAt: string
  readonly name: string
  readonly scope: MetisSkillScope
  readonly currentHash: string
  readonly newContentHash: string
  readonly currentRevision?: string
  readonly latestRevision?: string
  readonly locallyModified: boolean
  readonly diffs: readonly RuntimeSkillUpdateFileDiff[]
  readonly newScriptsAdded: readonly string[]
  readonly newRisksAdded: number
  readonly audit: MetisSkillSecurityAudit
  readonly lockEntry?: MetisSkillLockEntry
  readonly trustRecord?: MetisSkillTrustRecord
}

export interface RuntimeSkillUpdateApplyRequest {
  readonly phase: 'apply'
  readonly stageId: string
  readonly name: string
  readonly expectedNewContentHash: string
  readonly trustLevel: 'trusted' | 'read_only'
  readonly allowedRoles?: readonly string[]
  readonly overwriteLocalChanges?: boolean
  readonly cwd?: string
}

export interface RuntimeSkillUpdateApplyResponse {
  readonly ok: true
  readonly phase: 'apply'
  readonly skill: MetisSkillDetail
}

export interface RuntimeSkillDiscoverLocalRequest {
  readonly cwd?: string
  readonly includeNodeModules?: boolean
}

export interface RuntimeLocalSkillCandidate {
  readonly name: string
  readonly description: string
  readonly sourceType: 'local' | 'node_modules'
  readonly sourceLabel: string
  readonly path: string
  readonly dialect: AgentSkillDialect
  readonly hasScripts: boolean
  readonly alreadyInstalled: boolean
}

export interface RuntimeSkillDiscoverLocalResponse {
  readonly ok: true
  readonly candidates: readonly RuntimeLocalSkillCandidate[]
  readonly scannedRoots: readonly string[]
}

export interface RuntimeSkillAuditRequest {
  readonly name: string
  readonly cwd?: string
  readonly skipLlmAudit?: boolean
}

export interface RuntimeSkillAuditResponse {
  readonly ok: true
  readonly name: string
  readonly scope: MetisSkillScope
  readonly audit: MetisSkillSecurityAudit
}

// ---------------------------------------------------------------------------
// Host Default Model SSOT Contracts (`/api/metis/runtime/default-model`)
// ---------------------------------------------------------------------------

export const HOST_DEFAULT_MODEL_SCHEMA_VERSION = 1 as const

export interface HostDefaultModelSelection {
  readonly provider: string
  readonly model: string
  readonly effort?: string
}

export interface HostDefaultModelConfig {
  readonly schemaVersion: typeof HOST_DEFAULT_MODEL_SCHEMA_VERSION
  readonly defaultModel: HostDefaultModelSelection | null
  readonly updatedAtMs?: number
}

export interface HostDefaultModelResponse {
  readonly ok: true
  readonly defaultModel: HostDefaultModelSelection | null
  readonly updatedAtMs?: number
  readonly supported?: boolean
}

export interface HostDefaultModelUpdateRequest {
  readonly defaultModel: HostDefaultModelSelection | null
}

const ACP_QUALIFIED_MODEL_RE = /^acp:([^/\s]+)\/(.+)$/i

/**
 * Normalize and validate a host default model selection.
 *
 * Rules:
 * - Rejects non-objects, empty `provider`/`model`, and sentinel model id `"default"`.
 * - If `model` is ACP-qualified (`acp:<driver>/<modelId>`):
 *   - When `provider` is empty, splits into `{ provider: "acp:<driver>", model: "<modelId>" }`.
 *   - When `provider` matches `acp:<driver>` (case-insensitive), strips the duplicate prefix.
 *   - When `provider` specifies a conflicting `acp:*` engine, returns `null`.
 * - Normalizes `acp:*` provider ids to lowercase driver names and rejects empty driver ids (`acp:`).
 */
export function normalizeHostDefaultModelSelection(raw: unknown): HostDefaultModelSelection | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null
  }
  const rec = raw as Record<string, unknown>
  let provider = typeof rec.provider === 'string' ? rec.provider.trim() : ''
  let model = typeof rec.model === 'string' ? rec.model.trim() : ''
  const rawEffort = typeof rec.effort === 'string' ? rec.effort.trim() : ''

  if (!model) {
    return null
  }

  const acpMatch = ACP_QUALIFIED_MODEL_RE.exec(model)
  if (acpMatch) {
    const parsedDriver = acpMatch[1]!.trim().toLowerCase()
    const parsedModel = acpMatch[2]!.trim()
    if (!parsedDriver || !parsedModel) {
      return null
    }
    const parsedProvider = `acp:${parsedDriver}`
    if (!provider) {
      provider = parsedProvider
      model = parsedModel
    } else if (provider.toLowerCase() === parsedProvider) {
      provider = parsedProvider
      model = parsedModel
    } else if (provider.toLowerCase().startsWith('acp:')) {
      return null
    }
  }

  if (!provider || !model) {
    return null
  }

  if (provider.toLowerCase().startsWith('acp:')) {
    const driver = provider.slice(4).trim().toLowerCase()
    if (!driver || /\s|\//.test(driver)) {
      return null
    }
    provider = `acp:${driver}`
  }

  if (model.toLowerCase() === 'default') {
    return null
  }

  if (
    provider.length > 256 ||
    model.length > 256 ||
    rawEffort.length > 64 ||
    /[\r\n\0]/.test(provider) ||
    /[\r\n\0]/.test(model) ||
    /[\r\n\0]/.test(rawEffort)
  ) {
    return null
  }

  return {
    provider,
    model,
    ...(rawEffort.length > 0 ? { effort: rawEffort } : {}),
  }
}

/**
 * Strictly parse a persisted `HostDefaultModelConfig` object (`schemaVersion === 1`).
 * Throws an `Error` if the payload does not match the schema.
 */
export function parseHostDefaultModelConfig(raw: unknown): HostDefaultModelConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('HostDefaultModelConfig must be an object')
  }
  const rec = raw as Record<string, unknown>
  if (rec.schemaVersion !== HOST_DEFAULT_MODEL_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported HostDefaultModelConfig schemaVersion: ${String(rec.schemaVersion)}`,
    )
  }
  let defaultModel: HostDefaultModelSelection | null
  if (rec.defaultModel === null) {
    defaultModel = null
  } else {
    const normalized = normalizeHostDefaultModelSelection(rec.defaultModel)
    if (!normalized) {
      throw new Error('Invalid HostDefaultModelConfig.defaultModel')
    }
    defaultModel = normalized
  }
  let updatedAtMs: number | undefined
  if (rec.updatedAtMs !== undefined) {
    if (typeof rec.updatedAtMs !== 'number' || !Number.isFinite(rec.updatedAtMs) || rec.updatedAtMs < 0) {
      throw new Error('Invalid HostDefaultModelConfig.updatedAtMs')
    }
    updatedAtMs = rec.updatedAtMs
  }
  return {
    schemaVersion: HOST_DEFAULT_MODEL_SCHEMA_VERSION,
    defaultModel,
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  }
}

/**
 * Strictly parse a `PUT /api/metis/runtime/default-model` request body.
 * Throws an `Error` if `defaultModel` is missing or invalid.
 */
export function parseHostDefaultModelUpdateRequest(raw: unknown): HostDefaultModelUpdateRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('defaultModel update request must be an object')
  }
  const rec = raw as Record<string, unknown>
  if (!Object.prototype.hasOwnProperty.call(rec, 'defaultModel')) {
    throw new Error('defaultModel field is required (object or null)')
  }
  if (rec.defaultModel === null) {
    return { defaultModel: null }
  }
  const normalized = normalizeHostDefaultModelSelection(rec.defaultModel)
  if (!normalized) {
    throw new Error('defaultModel must include non-empty provider and model (not "default")')
  }
  return { defaultModel: normalized }
}

export * from './transport-errors.js'
export * from './tool-metadata.js'
export * from './roles.js'
export * from './permissions.js'
export * from './env-settings.js'
export * from './skills.js'
