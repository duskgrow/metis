/**
 * Engine-agnostic Metis contracts for external ACP agent runtimes.
 * Aligned with ADR 0008, ACP v1/v2 semantics, and ACP Quotas & Limits RFD.
 */

export type AcpProtocolVersion = 1 | 2

export type AcpEngineStatus =
  | 'not_installed'
  | 'installed'
  | 'connecting'
  | 'auth_required'
  | 'ineligible'
  | 'ready'
  | 'error'

export interface AcpAuthMethod {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly type?: 'agent' | 'terminal' | string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export const ACP_AUTH_STATES = [
  'authenticated',
  'unauthenticated',
  'not_required',
  'unknown',
  'other',
] as const

export type AcpAuthState = (typeof ACP_AUTH_STATES)[number]

export interface AcpAuthAccount {
  readonly id?: string
  readonly label: string
  readonly email?: string
  readonly plan?: string
  readonly active?: boolean
}

export interface AcpAuthStatusResult {
  readonly supported: boolean
  readonly state: AcpAuthState
  readonly accounts: readonly AcpAuthAccount[]
  readonly authMethods?: readonly AcpAuthMethod[]
  readonly checkedAtMs: number
}

export interface AcpAuthenticateResult {
  readonly supported: boolean
  readonly ok: boolean
  readonly status?: AcpAuthStatusResult
  readonly verificationUrl?: string
  readonly message?: string
}

export interface AcpLogoutResult {
  readonly supported: boolean
  readonly ok: boolean
}

export interface AcpTerminalAuthLaunchSpec {
  readonly methodId: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly description?: string
}

export interface AcpAuthStatusUpdateNotification {
  readonly driverId: string
  readonly status: AcpAuthStatusResult
}

export interface AcpAgentCapabilities {
  readonly protocolVersion: AcpProtocolVersion
  readonly agentName: string
  readonly agentVersion?: string
  readonly supportsList: boolean
  readonly supportsLoad: boolean
  readonly supportsResume: boolean
  readonly supportsFork: boolean
  readonly supportsRewind: boolean
  readonly supportsCursorFork: boolean
  readonly rewindsFiles?: boolean
  readonly supportsClose: boolean
  readonly supportsDelete: boolean
  readonly supportsSessionOptions: boolean
  readonly supportsAdditionalDirectories: boolean
  readonly supportsImagePrompt: boolean
  readonly supportsAudioPrompt: boolean
  readonly supportsEmbeddedContext: boolean
  readonly supportsHttpMcp: boolean
  readonly supportsStdioMcp: boolean
  readonly supportsLogout: boolean
  readonly supportsAuthStatus: boolean
  readonly supportsQuotaStatus: boolean
  readonly supportsSubagents: boolean
  readonly vendorMeta?: Readonly<Record<string, unknown>>
}

export type AcpConfigOptionType = 'select' | 'boolean'

export interface AcpConfigOptionChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly group?: string
}

export interface AcpConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: string
  readonly type: AcpConfigOptionType
  readonly currentValue?: string | boolean
  readonly defaultValue?: string | boolean
  readonly options: readonly AcpConfigOptionChoice[]
}

export interface AcpSessionModeChoice {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface AcpSessionModesSnapshot {
  readonly currentModeId?: string
  readonly availableModes: readonly AcpSessionModeChoice[]
}

export interface AcpSessionOptionsParams {
  readonly cwd?: string
  readonly additionalDirectories?: readonly string[]
  readonly sessionId?: string
}

export interface AcpSessionOptionsResult {
  readonly supported: boolean
  readonly configOptions: readonly AcpConfigOption[]
  readonly modes?: AcpSessionModesSnapshot
}

export interface AcpForkSessionParams {
  readonly cursorId?: string
  readonly cwd?: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServers?: readonly AcpMcpServerSpec[]
  readonly meta?: Readonly<Record<string, unknown>>
}

export interface AcpForkSessionResult {
  readonly supported: boolean
  readonly sessionId?: string
  readonly configOptions?: readonly AcpConfigOption[]
  readonly modes?: AcpSessionModesSnapshot
  readonly availableCommands?: readonly AcpSlashCommand[]
}

export interface AcpRewindSessionParams {
  readonly cursorId?: string
  readonly messageId?: string
}

export interface AcpRewindSessionResult {
  readonly supported: boolean
  readonly ok: boolean
  readonly cursorId?: string
  readonly rewindsFiles?: boolean
  readonly configOptions?: readonly AcpConfigOption[]
}

export type AcpPlanEntryStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'failed'

export type AcpPlanEntryPriority = 'high' | 'medium' | 'low'

export interface AcpPlanEntry {
  readonly id?: string
  readonly content: string
  readonly priority?: AcpPlanEntryPriority
  readonly status: AcpPlanEntryStatus
}

export interface AcpSlashCommand {
  readonly name: string
  readonly description?: string
}

export type AcpMcpServerSpec =
  | {
      readonly transport?: 'stdio'
      readonly name: string
      readonly command: string
      readonly args?: readonly string[]
      readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }>
      readonly estimatedSchemaBytes?: number
    }
  | {
      readonly transport: 'http'
      readonly name: string
      readonly url: string
      readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
      readonly estimatedSchemaBytes?: number
    }

export type AcpPromptBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly data: string; readonly name?: string }
  | {
      readonly type: 'resource'
      readonly resource: {
        readonly uri: string
        readonly mimeType?: string
        readonly text?: string
        readonly blob?: string
      }
    }
  | {
      readonly type: 'resource_link'
      readonly uri: string
      readonly name?: string
      readonly mimeType?: string
    }

export type AcpMessageAttachment =
  | {
      readonly type: 'image'
      readonly attachmentId?: string
      readonly mediaType: string
      readonly data?: string
      readonly name?: string
      readonly bytes?: number
      readonly width?: number
      readonly height?: number
    }
  | {
      readonly type: 'file'
      readonly attachmentId?: string
      readonly name?: string
      readonly mediaType?: string
      readonly bytes?: number
      readonly uri?: string
    }

export type AcpSessionState = 'idle' | 'running' | 'requires_action' | 'unknown'

export type AcpSubagentState = 'running' | 'requires_action' | 'idle' | 'error' | 'unknown'

export type AcpStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal'
  | 'cancelled'
  | 'error'
  | string

export interface AcpTerminalExitStatus {
  readonly exitCode?: number | null
  readonly signal?: string | null
}

export interface AcpToolCallSnapshot {
  readonly toolCallId: string
  readonly name?: string
  readonly title?: string
  readonly kind?: string
  readonly status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'paused' | string
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly content?: readonly unknown[]
  readonly locations?: readonly unknown[]
  readonly parentToolCallId?: string
  readonly referencedSessionIds?: readonly string[]
  readonly terminalIds?: readonly string[]
  readonly textContent?: string
  readonly streaming?: boolean
  readonly truncated?: boolean
  readonly durationMs?: number
  readonly exitCode?: number
  readonly originChildDriverSessionId?: string
  readonly isSubagentTool?: boolean
  readonly _meta?: Readonly<Record<string, unknown>>
}

export interface AcpTierInfo {
  readonly id: string
  readonly name: string
  readonly upgradeUri?: string
}

export type AcpNoticeSeverity = 'info' | 'warning' | 'error'

export type AcpCompactionStatus = 'started' | 'completed' | 'failed'

export interface AcpUsageSnapshot {
  readonly contextUsedTokens?: number
  readonly contextWindowTokens?: number
  readonly costUsd?: number
  readonly costCurrency?: string
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
  readonly model?: string
}

/** Aligned with ACP Quotas & Limits RFD (2026-12-07). */
export type QuotaPoolState = 'available' | 'exhausted' | 'unavailable'
export type QuotaMeterStatus = 'ok' | 'warning' | 'exceeded' | 'unavailable'
export type QuotaErrorCode =
  | 'AUTH_REQUIRED'
  | 'INELIGIBLE'
  | 'CLI_NOT_FOUND'
  | 'PROBE_TIMEOUT'
  | 'PARSE_FAILED'
  | 'RATE_LIMITED'
  | 'UNSUPPORTED'
  | 'UNKNOWN'

export interface QuotaMeter {
  readonly meterId: string
  readonly label?: string
  readonly usedPercent?: number
  readonly remainingPercent?: number
  readonly used?: number
  readonly limit?: number
  readonly remaining?: number
  readonly usedAmount?: number
  readonly limitAmount?: number
  readonly remainingAmount?: number
  readonly unit?: string
  readonly window?: string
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

export interface QuotaSnapshot {
  readonly source: 'acp_protocol' | 'cli_probe' | 'local_estimate'
  readonly capturedAtMs: number
  readonly pools: readonly QuotaPool[]
  readonly displayName?: string
  readonly errorCode?: QuotaErrorCode
}

export interface AcpTurnTelemetry {
  readonly turnId: string
  readonly sessionId: string
  readonly startedAtMs: number
  readonly firstChunkAtMs?: number
  readonly completedAtMs: number
  readonly ttftMs?: number
  readonly totalMs: number
  readonly toolDurationMs?: number
  readonly llmMs?: number
  readonly toolCallCount: number
  readonly outputChars: number
  readonly estimatedTokPerSec?: number
  readonly stopReason?: AcpStopReason
  readonly usage?: AcpUsageSnapshot
}

export type NormalizedSessionEvent =
  | { readonly kind: 'state_update'; readonly sessionId: string; readonly state: AcpSessionState; readonly stopReason?: AcpStopReason; readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown } }
  | { readonly kind: 'message_chunk'; readonly sessionId: string; readonly role: 'user' | 'assistant'; readonly messageId?: string; readonly text: string; readonly attachments?: readonly AcpMessageAttachment[] }
  | { readonly kind: 'thought_chunk'; readonly sessionId: string; readonly messageId?: string; readonly text: string }
  | { readonly kind: 'tool_call'; readonly sessionId: string; readonly tool: AcpToolCallSnapshot }
  | { readonly kind: 'config_options'; readonly sessionId: string; readonly options: readonly AcpConfigOption[] }
  | { readonly kind: 'available_commands'; readonly sessionId: string; readonly commands: readonly AcpSlashCommand[] }
  | { readonly kind: 'usage'; readonly sessionId: string; readonly usage: AcpUsageSnapshot }
  | { readonly kind: 'session_info'; readonly sessionId: string; readonly title?: string }
  | {
      readonly kind: 'plan'
      readonly sessionId: string
      readonly planId?: string
      readonly title?: string
      readonly entries: readonly AcpPlanEntry[]
      readonly removed?: boolean
    }
  | { readonly kind: 'elicitation_complete'; readonly sessionId?: string; readonly elicitationId: string }
  | {
      readonly kind: 'subagent'
      readonly sessionId: string
      readonly childSessionId?: string
      readonly title?: string | null
      readonly description?: string | null
      readonly cwd?: string | null
      readonly state?: AcpSubagentState
      readonly stopReason?: string
      readonly errorMessage?: string
      readonly canCancel?: boolean
      readonly source?: 'protocol' | 'agy-brain' | 'metis-delegation'
      readonly payload: unknown
    }
  | {
      readonly kind: 'session_message'
      readonly sessionId: string
      readonly messageId?: string
      readonly senderSessionId?: string
      readonly recipientSessionId?: string
      readonly text: string
      readonly attachments?: readonly AcpMessageAttachment[]
      readonly isChunk?: boolean
      readonly role?: 'delegated_task' | 'child_reply' | 'system'
    }
  | {
      readonly kind: 'notice'
      readonly sessionId: string
      readonly severity: AcpNoticeSeverity
      readonly title?: string
      readonly message: string
      readonly code?: string
      readonly actionUrl?: string
    }
  | {
      readonly kind: 'compaction_update'
      readonly sessionId: string
      readonly compactionId?: string
      readonly status: AcpCompactionStatus
      readonly beforeTokens?: number
      readonly afterTokens?: number
      readonly summary?: string
      readonly errorMessage?: string
    }
  | {
      readonly kind: 'compaction_summary_chunk'
      readonly sessionId: string
      readonly compactionId?: string
      readonly text: string
    }
  | {
      readonly kind: 'cursor_update'
      readonly sessionId: string
      readonly cursorId: string
      readonly messageId?: string
      readonly turnIndex?: number
    }
  | { readonly kind: 'replay_complete'; readonly sessionId: string }
  | {
      readonly kind: 'terminal_output'
      readonly sessionId?: string
      readonly terminalId: string
      readonly output: string
      readonly truncated: boolean
      readonly exitStatus?: AcpTerminalExitStatus
    }
  | { readonly kind: 'ineligible_detected'; readonly sessionId: string; readonly reason: string; readonly verificationUrl?: string }
  | { readonly kind: 'quota_update'; readonly snapshot: QuotaSnapshot }
  | { readonly kind: 'raw_unknown'; readonly sessionId?: string; readonly updateType: string; readonly payload: unknown }

export interface AcpPermissionRequest {
  readonly sessionId: string
  readonly toolCallId?: string
  readonly title?: string
  readonly toolKind?: string
  readonly toolName?: string
  readonly options: readonly { readonly optionId: string; readonly name: string; readonly kind?: string }[]
  readonly raw: unknown
}

export interface AcpPermissionResponse {
  readonly outcome:
    | { readonly outcome: 'selected'; readonly optionId: string }
    | { readonly outcome: 'cancelled' }
}

export interface AcpElicitationFieldSchema {
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array'
  readonly title?: string
  readonly description?: string
  readonly format?: string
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

export interface AcpElicitationFormSchema {
  readonly type: 'object'
  readonly title?: string
  readonly description?: string
  readonly properties: Readonly<Record<string, AcpElicitationFieldSchema>>
  readonly required?: readonly string[]
}

export interface AcpElicitationRequest {
  readonly elicitationId?: string
  readonly sessionId?: string
  readonly message: string
  readonly mode: 'form' | 'url'
  readonly title?: string
  readonly schema?: AcpElicitationFormSchema
  readonly url?: string
  readonly raw: unknown
}

export interface AcpElicitationResponse {
  readonly action: 'accept' | 'decline' | 'cancel'
  readonly content?: Readonly<Record<string, unknown>>
}

export interface AcpModelCatalogItem {
  readonly id: string
  readonly displayName: string
  readonly contextWindow?: number
  readonly efforts?: readonly { readonly id: string; readonly label: string }[]
  readonly defaultEffort?: string
}

export interface AcpVendorPlugin {
  /** Preferred config option IDs for reasoning/thinking effort (e.g. `thought_level`, `reasoning_effort`). */
  readonly effortConfigIds?: readonly string[]
  /** Optional local filesystem sidecar strategy for subagent discovery when the agent lacks native ACP subagent events. */
  readonly subagentSidecarKind?: 'agy-brain'
  /** Optional local filesystem sidecar strategy for session artifact discovery when the agent stores artifacts on disk. */
  readonly artifactSidecarKind?: 'agy-brain'
  /**
   * Optional allowlist of canonical non-skill built-in slash commands shipped
   * by this ACP engine. Commands outside this set (e.g. engine-discovered
   * `~/.agents/skills/*`) are stripped so Metis Host owns the skill surface.
   */
  readonly knownBuiltinCommands?: ReadonlySet<string>
  /** Detect vendor-specific tool calls that spawn/delegate a subagent. */
  isSubagentTriggerTool?(tool: {
    readonly name?: string
    readonly title?: string
    readonly kind?: string
    readonly isSubagentTool?: boolean
    readonly originChildDriverSessionId?: string
  }): boolean
}

export interface AcpEngineDriver {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly preferredProtocolVersion?: AcpProtocolVersion
  readonly minRecommendedVersion?: string
  readonly lastVerifiedVersion?: string
  readonly installDocsUrl?: string
  readonly installCommandHint?: string
  readonly maxMcpSchemaBytes?: number
  readonly envAllowlist?: readonly string[]
  /**
   * Whether one engine process can safely multiplex multiple sessions.
   * When true, the supervisor shares a single connection per compatible spawn
   * configuration; otherwise every session gets an isolated process.
   */
  readonly supportsSharedProcess?: boolean
  readonly quotaProbeCommand?: readonly string[]
  readonly modelsProbeCommand?: readonly string[]
  readonly vendorPlugin?: AcpVendorPlugin
  parseQuotaProbeOutput?(stdout: string, stderr: string, nowMs: number): QuotaProbeResult
  parseModelsProbeOutput?(stdout: string, stderr: string): readonly AcpModelCatalogItem[]
}

export type QuotaProbeResult =
  | { readonly kind: 'ok'; readonly snapshot: QuotaSnapshot }
  | { readonly kind: 'ineligible'; readonly reason: string; readonly verificationUrl?: string; readonly errorCode?: QuotaErrorCode }
  | { readonly kind: 'auth_required'; readonly reason: string; readonly errorCode?: QuotaErrorCode }
  | { readonly kind: 'unavailable'; readonly reason: string; readonly errorCode?: QuotaErrorCode }

export interface AcpEngineProbeReport {
  readonly driverId: string
  readonly status: AcpEngineStatus
  readonly commandPath?: string
  readonly version?: string
  readonly versionWarning?: string
  readonly capabilities?: AcpAgentCapabilities
  readonly authMethods?: readonly AcpAuthMethod[]
  readonly reason?: string
  readonly verificationUrl?: string
}

export interface AcpSandboxSpec {
  readonly mode: 'off' | 'workspace-write' | 'read-only'
  readonly cwd: string
  readonly additionalReadWriteDirs?: readonly string[]
  readonly additionalReadOnlyDirs?: readonly string[]
  readonly allowNetwork?: boolean
}

export interface AcpSpawnCommand {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export type AcpSandboxWrapper = (
  spawnSpec: AcpSpawnCommand,
  sandbox: AcpSandboxSpec,
) => AcpSpawnCommand

export const ACP_SESSION_ARTIFACT_KINDS = ['markdown', 'image', 'text'] as const
export type AcpSessionArtifactKind = (typeof ACP_SESSION_ARTIFACT_KINDS)[number]

export const ACP_SESSION_ARTIFACT_SOURCES = ['agy-brain', 'acp-resource'] as const
export type AcpSessionArtifactSource = (typeof ACP_SESSION_ARTIFACT_SOURCES)[number]

export interface AcpSessionArtifactEntry {
  readonly id: string
  readonly name: string
  readonly title?: string
  readonly summary?: string
  readonly artifactType?: string
  readonly kind: AcpSessionArtifactKind
  readonly relativePath: string
  readonly mimeType: string
  readonly bytes: number
  readonly updatedAtMs: number
  readonly revision: string
  readonly source: AcpSessionArtifactSource
}

export interface AcpSessionArtifactContent {
  readonly entry: AcpSessionArtifactEntry
  readonly encoding: 'utf8' | 'base64'
  readonly content: string
  readonly truncated?: boolean
}
