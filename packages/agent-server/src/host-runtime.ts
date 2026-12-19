import { randomUUID } from 'node:crypto'
import {
  HOST_PERMISSION_MODES,
  METIS_RUNTIME_ROUTES,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseMetisElicitationAction,
  parseSlashCommandLine,
  sanitizeExternalElicitationUrl,
  type HostCreateSessionRequest,
  type HostCreateSessionResponse,
  type HostElicitationFormSchema,
  type HostEnginesListResponse,
  type HostPendingQuestion,
  type HostPermissionMode,
  type HostQuotaRefreshRequest,
  type HostQuotasResponse,
  type HostRuntimeCapabilities,
  type HostRuntimeEngineDescriptor,
  type HostSessionArchiveRequest,
  type HostSessionCancelRequest,
  type HostSessionCancelResponse,
  type HostSessionConfigOption,
  type HostSessionConfigRequest,
  type HostSessionConfigResponse,
  type HostSessionDeleteRequest,
  type HostSessionEventsQuery,
  type HostSessionEventsResponse,
  type HostSessionMutationResponse,
  type HostSessionPromptRequest,
  type HostSessionPromptResponse,
  type HostSessionQuestionReplyRequest,
  type HostSessionQuestionReplyResponse,
  type HostSessionRestoreRequest,
  type HostSessionState,
  type HostSessionSubagentMode,
  type HostSessionSummary,
  type HostSessionsListResponse,
  type HostSetPermissionModeRequest,
  type HostSetPermissionModeResponse,
  type MetisElicitationAction,
  type MetisPlanSnapshot,
  type MetisPromptAttachment,
  type MetisTurnTelemetry,
  type ParsedSlashCommand,
  type ProviderQuotaSnapshot,
  type SlashCommandDescriptor,
  type SlashCommandExecuteRequest,
  type SlashCommandExecuteResult,
  type SlashCommandListQuery,
  type SlashCommandListResponse,
  type SlashCommandSource,
  type SlashCommandStatePatch,
} from '@metis/protocol'
import {
  resolveHostConfigOptionId,
  type EngineProtocolKind,
  type HostConfigOptionLike,
} from './engine-contract.ts'
import {
  mapAcpTrackedStateToHostState,
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
  toHostSessionConfigOptions,
  type AcpEventEnvelope,
} from './host-runtime-events.ts'
import {
  toProviderQuotaSnapshot,
  type AcpQuotaSnapshotLike,
} from './quota-mapper.ts'

export type HostRuntimeErrorCode =
  | 'BAD_REQUEST'
  | 'NOT_FOUND'
  | 'PAYLOAD_TOO_LARGE'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_ARCHIVED'
  | 'SESSION_BUSY'
  | 'SUBAGENT_READ_ONLY'
  | 'SUBAGENT_NOT_CANCELLABLE'
  | 'UNSUPPORTED_OPERATION'
  | 'CWD_MISSING'
  | 'RUNTIME_UNAVAILABLE'
  | 'INTERNAL_ERROR'

export class HostRuntimeError extends Error {
  readonly status: number
  readonly code: HostRuntimeErrorCode

  constructor(status: number, code: HostRuntimeErrorCode, message: string) {
    super(message)
    this.name = 'HostRuntimeError'
    this.status = status
    this.code = code
  }
}

export const DSH_RUNTIME_CAPABILITIES: HostRuntimeCapabilities = {
  supportsQueue: true,
  supportsSteer: true,
  supportsFork: true,
  supportsDelete: false,
  supportsResume: true,
  supportsQuestions: true,
  supportsPermissionModes: true,
  supportsTurnDiff: true,
  supportsSubagentCancel: true,
  supportsCompact: true,
  imageInput: true,
  fileUpload: true,
}

export const ACP_RUNTIME_CAPABILITIES: HostRuntimeCapabilities = {
  supportsQueue: false,
  supportsSteer: false,
  supportsFork: false,
  supportsDelete: true,
  supportsResume: true,
  supportsQuestions: true,
  supportsPermissionModes: true,
  supportsTurnDiff: false,
  supportsSubagentCancel: true,
  supportsCompact: false,
  imageInput: true,
  fileUpload: false,
}

/**
 * Unified server-side engine runtime SPI hosted by `MetisHostRuntime`.
 * Built-in DSH and external ACP runtimes implement this contract as peers.
 */
export interface HostEngineRuntime {
  readonly id: string
  readonly protocol: EngineProtocolKind
  readonly capabilities: HostRuntimeCapabilities
  ownsSession(sessionId: string): boolean
  ownsProvider(provider?: string): boolean
  listEngineDescriptors(): Promise<readonly HostRuntimeEngineDescriptor[]>
  listCachedQuotas?(): readonly ProviderQuotaSnapshot[]
  getQuotaRevision?(): number
  refreshQuotas?(req?: HostQuotaRefreshRequest): Promise<HostQuotasResponse>
  listSessions(): Promise<readonly HostSessionSummary[]>
  getSessionSummary?(sessionId: string): Promise<HostSessionSummary | undefined>
  createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse>
  sendPrompt(req: HostSessionPromptRequest, signal?: AbortSignal): Promise<HostSessionPromptResponse>
  cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse>
  setConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse>
  archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse>
  restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse>
  deleteSession(req: HostSessionDeleteRequest): Promise<HostSessionMutationResponse>
  getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse>
  getPermissionMode?(sessionId: string): Promise<HostPermissionMode | undefined>
  setPermissionMode(
    sessionId: string,
    mode: HostPermissionMode,
    signal?: AbortSignal,
  ): Promise<void>
  replyQuestion?(req: HostSessionQuestionReplyRequest): Promise<HostSessionQuestionReplyResponse>
  listNativeCommands(query: SlashCommandListQuery): Promise<readonly SlashCommandDescriptor[]>
  executeNativeCommand(
    req: SlashCommandExecuteRequest,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult>
}

// ---------------------------------------------------------------------------
// Structural DSH host context contracts (ADR 0002: zero @deepseek-ai/dsh* imports)
// ---------------------------------------------------------------------------

export interface DshModelSelectionLike {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshSessionHeaderLike {
  readonly id?: string
  readonly cwd?: string
  readonly createdAt?: number
  readonly parentSession?: string
  readonly origin?: 'subagent'
}

export interface DshSessionLike {
  readonly id?: string
  readonly header?: DshSessionHeaderLike
  readonly seq?: number
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly unknown[]
}

export interface DshAgentModelLike {
  current?(): Readonly<DshModelSelectionLike> | undefined
  select?(selection: Readonly<DshModelSelectionLike>): void
}

export interface DshAgentLike {
  readonly id?: string
  readonly status?: 'idle' | 'running'
  readonly session?: DshSessionLike | unknown
  readonly model?: DshAgentModelLike
}

export interface DshAgentsLike {
  get?(sessionId: string): DshAgentLike | undefined
  list?(): readonly DshAgentLike[]
}

export interface DshAgentDefaultModelLike {
  currentSelection?(): Readonly<DshModelSelectionLike> | undefined
}

export interface DshRemoteErrorLike {
  readonly code?: string
  readonly message?: string
}

export type DshResolveAgentResultLike =
  | { readonly agent: DshAgentLike }
  | { readonly error: DshRemoteErrorLike }

export interface DshSessionSummaryLike {
  readonly agentAvailable?: boolean
  readonly sessionId: string
  readonly updatedAt?: number
  readonly running?: boolean
  readonly blank?: boolean
  readonly parentSessionId?: string
  readonly origin?: 'subagent'
  readonly cwd?: string
  readonly projections?: {
    readonly kind?: 'cached' | 'sequenced'
    readonly asOfSeq?: number
    readonly values?: Readonly<Record<string, unknown>>
  }
}

export interface DshSessionCreateRequestLike {
  readonly workspaceId?: string
  readonly cwd?: string
  readonly sessionId?: string
  readonly agentPreset?: string
}

export interface DshSessionCreateValueLike {
  readonly sessionId: string
  readonly agentPreset?: string
}

export interface DshSessionSelectModelRequestLike extends DshModelSelectionLike {
  readonly sessionId: string
}

export interface DshSessionSelectModelValueLike {
  readonly selected?: Readonly<DshModelSelectionLike>
}

export type DshPromptContentPartLike =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly mediaType: string
      readonly data: string
      readonly name?: string
    }
  | { readonly type: 'file'; readonly receiptId: string }

export interface DshSessionPromptRequestLike {
  readonly requestId: string
  readonly sessionId: string
  readonly mode: 'queue' | 'steer'
  readonly content: readonly DshPromptContentPartLike[]
  readonly clientTimeZone?: string
}

export interface DshSessionEventsRequestLike {
  readonly address:
    | { readonly kind: 'session'; readonly sessionId: string }
    | {
        readonly kind: 'subagent'
        readonly parentSessionId: string
        readonly childSessionId: string
        readonly mode: 'one-shot' | 'continuable' | 'unknown'
      }
  readonly throughSeq?: number
  readonly beforeSeq?: number
  readonly maxMessages?: number
}

export interface DshSessionEventsPageLike {
  readonly records: readonly unknown[]
  readonly hasMore?: boolean
  readonly cursor?: number
}

export interface DshSessionControllerLike {
  resolveAgent?(sessionId: string): Promise<DshResolveAgentResultLike>
  list?(
    request: { readonly cursor?: string },
    signal: AbortSignal,
  ): Promise<{ readonly items: readonly DshSessionSummaryLike[] }>
  create?(request: DshSessionCreateRequestLike): Promise<DshSessionCreateValueLike>
  selectModel?(
    request: DshSessionSelectModelRequestLike,
  ): Promise<DshSessionSelectModelValueLike | void>
  prompt?(
    request: DshSessionPromptRequestLike,
    signal: AbortSignal,
  ): Promise<{ readonly accepted?: boolean } | void>
  cancel?(
    request: { readonly sessionId: string },
  ): { readonly accepted?: boolean } | Promise<{ readonly accepted?: boolean } | void> | void
  events?(
    request: DshSessionEventsRequestLike,
    signal: AbortSignal,
  ): Promise<DshSessionEventsPageLike>
}

export interface DshWorkspaceControllerLike {
  archiveSession?(request: {
    readonly sessionId: string
    readonly stopActivity?: boolean
  }): Promise<{ readonly archivedSessionIds?: readonly string[] } | void>
  unarchiveSession?(request: {
    readonly sessionId: string
  }): Promise<{ readonly archivedSessionIds?: readonly string[] } | void>
}

export interface DshWorkspaceRegistryLike {
  readonly archivedSessionIds?: readonly string[]
  archiveSession?(
    sessionId: string,
    options?: { readonly stopActivity?: boolean },
  ): Promise<void>
  unarchiveSession?(sessionId: string): Promise<void>
}

export interface DshSubagentPromptRequestLike {
  readonly requestId: string
  readonly childSessionId: string
  readonly delivery: 'queue' | 'steer'
  readonly content: readonly DshPromptContentPartLike[]
  readonly clientTimeZone?: string
}

export interface DshSubagentsLike {
  prompt?(
    request: DshSubagentPromptRequestLike,
    signal: AbortSignal,
  ): Promise<{ readonly messageId?: string } | void>
  interruptByUser?(
    childSessionId: string,
  ): { readonly accepted?: boolean } | Promise<{ readonly accepted?: boolean } | void> | void
}

export interface DshCommandDescriptorLike {
  readonly name: string
  readonly description: string
  readonly input?: {
    readonly hint?: string
    readonly attachments?: boolean
  }
}

export interface DshCommandExecutionLike {
  readonly commandId?: string
  readonly result:
    | { readonly kind: 'success'; readonly text?: string }
    | { readonly kind: 'error'; readonly text: string }
}

export interface DshCommandsLike {
  list?(agent: DshAgentLike | undefined): readonly DshCommandDescriptorLike[]
  execute?(
    agent: DshAgentLike,
    line: string,
    submittedAttachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<DshCommandExecutionLike | undefined>
}

export interface DshPermissionPresetsLike {
  current?(session: unknown): string | undefined
}

export interface DshHostContextLike {
  readonly agents?: DshAgentsLike
  readonly agentDefaultModel?: DshAgentDefaultModelLike
  readonly sessionController?: DshSessionControllerLike
  readonly workspaceController?: DshWorkspaceControllerLike
  readonly workspaceRegistry?: DshWorkspaceRegistryLike
  readonly subagents?: DshSubagentsLike
  readonly commands?: DshCommandsLike
  readonly permissionPresets?: DshPermissionPresetsLike
  get?(serviceName: string): unknown
}

export interface CreateDshEngineRuntimeOptions {
  readonly idGenerator?: () => string
}

// ---------------------------------------------------------------------------
// Structural ACP service contracts
// ---------------------------------------------------------------------------

export interface AcpSlashCommandLike {
  readonly name: string
  readonly description?: string
  readonly inputHint?: string
  readonly input?: { readonly hint?: string }
  readonly category?: string
}

export interface AcpEngineSummaryLike {
  readonly id: string
  readonly displayName: string
  readonly enabled: boolean
  readonly status: string
}

export interface AcpConfigOptionChoiceLike {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly group?: string
}

export interface AcpConfigOptionLike extends HostConfigOptionLike {
  readonly name?: string
  readonly description?: string
  readonly type?: 'select' | 'boolean'
  readonly currentValue?: string | boolean
  readonly defaultValue?: string | boolean
  readonly options?: readonly AcpConfigOptionChoiceLike[]
}

export interface AcpPendingElicitationViewLike {
  readonly requestId: string
  readonly elicitationId?: string
  readonly sessionId: string
  readonly mode: 'form' | 'url'
  readonly title?: string
  readonly message?: string
  readonly url?: string
  readonly schema?: HostElicitationFormSchema
  readonly awaitingExternal?: boolean
  readonly createdAtMs?: number
}

export interface AcpTurnTelemetryLike {
  readonly estimatedTokPerSec?: number
  readonly tokPerSec?: number
  readonly ttftMs?: number
  readonly llmMs?: number
  readonly toolDurationMs?: number
  readonly toolMs?: number
  readonly totalMs?: number
  readonly outputTokens?: number
  readonly thinkingMs?: number
  readonly usage?: {
    readonly outputTokens?: number
  }
}

export interface AcpSessionViewLike {
  readonly sessionId: string
  readonly driverId: string
  readonly driverName?: string
  readonly cwd?: string
  readonly title?: string
  readonly state?: string
  readonly createdAtMs?: number
  readonly lastActivityMs: number
  readonly archived?: boolean
  readonly model?: string
  readonly thoughtLevel?: string
  readonly origin?: 'subagent'
  readonly parentSessionId?: string
  readonly subagentMode?: string
  readonly permissionMode: HostPermissionMode
  readonly plan?: MetisPlanSnapshot | null
  readonly configOptions?: readonly AcpConfigOptionLike[]
  readonly pendingElicitations?: readonly AcpPendingElicitationViewLike[]
  readonly pendingQuestions?: readonly HostPendingQuestion[]
  readonly availableCommands: readonly AcpSlashCommandLike[]
  readonly lastTelemetry?: AcpTurnTelemetryLike
  readonly lastSeq?: number
}

export interface AcpSessionEventsResultLike {
  readonly session: AcpSessionViewLike
  readonly events: readonly AcpEventEnvelope[]
  readonly resetRequired?: boolean
  readonly engine?: {
    readonly id?: string
    readonly displayName?: string
    readonly tier?: {
      readonly id: string
      readonly name: string
      readonly upgradeUri?: string
    }
    readonly quota?: AcpQuotaSnapshotLike
    readonly quotaRefreshing?: boolean
    readonly quotaCooldownUntilMs?: number
  }
}

export type AcpPromptBlockLike =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly mimeType: string
      readonly data: string
      readonly name?: string
    }
  | {
      readonly type: 'resource'
      readonly resource: {
        readonly uri: string
        readonly mimeType?: string
        readonly text: string
      }
    }

export interface AcpEngineServiceLike {
  hasSession(sessionId: string): boolean
  getSessionSummary(sessionId: string): AcpSessionViewLike | undefined
  listSessions(): readonly AcpSessionViewLike[]
  listEngines?(options?: { readonly probe?: boolean }): Promise<readonly AcpEngineSummaryLike[]>
  listCachedQuotas?(): readonly ProviderQuotaSnapshot[]
  getQuotaRevision?(): number
  refreshQuotas?(req?: HostQuotaRefreshRequest): Promise<HostQuotasResponse>
  createSession?(params: {
    readonly driverId: string
    readonly cwd: string
    readonly title?: string
  }): Promise<AcpSessionViewLike>
  setPermissionMode(sessionId: string, mode: HostPermissionMode): Promise<unknown>
  setConfigOption?(params: {
    readonly sessionId: string
    readonly configId: string
    readonly value: string | boolean
  }): Promise<unknown>
  respondElicitation?(params: {
    readonly sessionId: string
    readonly requestId: string
    readonly action: MetisElicitationAction
    readonly content?: Readonly<Record<string, unknown>>
  }):
    | {
        readonly ok: true
        readonly sessionId: string
        readonly requestId: string
        readonly action: MetisElicitationAction
      }
    | Promise<{
        readonly ok: true
        readonly sessionId: string
        readonly requestId: string
        readonly action: MetisElicitationAction
      }>
  startPromptAsync(params: {
    readonly sessionId: string
    readonly text: string
    readonly blocks?: readonly AcpPromptBlockLike[]
    readonly idempotencyKey?: string
  }): { readonly accepted: true } | Promise<{ readonly accepted: true }>
  cancelSession?(sessionId: string): void | Promise<void>
  archiveSession?(sessionId: string, opts?: { readonly force?: boolean }): Promise<unknown>
  restoreSession?(sessionId: string): Promise<unknown>
  deleteSession?(sessionId: string, opts?: { readonly force?: boolean }): Promise<unknown>
  getSessionEvents?(sessionId: string, sinceSeq?: number): AcpSessionEventsResultLike
  hydrateSessionEvents?(sessionId: string, opts?: { readonly force?: boolean }): Promise<void>
  refreshAgySubagents?(opts?: { readonly force?: boolean }): Promise<void>
}

// ---------------------------------------------------------------------------
// Shared constants & helpers
// ---------------------------------------------------------------------------

const DSH_PRESET_CANDIDATES: Readonly<Record<HostPermissionMode, readonly string[]>> = {
  plan: ['plan', 'read-only'],
  default: ['default', 'workspace-write'],
  'auto-edit': ['auto-edit'],
  'full-access': ['full-access', 'danger-full-access'],
}

const DSH_BUILTIN_COMMAND_ALIASES: Readonly<Record<string, readonly string[]>> = {
  goal: ['目标'],
  feedback: ['反馈'],
}

const DSH_ALIAS_TO_CANONICAL: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>()
  for (const [canonical, aliases] of Object.entries(DSH_BUILTIN_COMMAND_ALIASES)) {
    for (const alias of aliases) {
      map.set(alias.toLowerCase(), canonical)
    }
  }
  return map
})()

const PERMISSION_MODE_CHINESE_ALIASES: Readonly<Record<string, HostPermissionMode>> = {
  只读: 'plan',
  默认: 'default',
  自动编辑: 'auto-edit',
  完全访问: 'full-access',
}

const KNOWN_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'max',
  'xhigh',
  'on',
  'off',
])

const VALID_SUBAGENT_MODES: ReadonlySet<string> = new Set<HostSessionSubagentMode>([
  'one-shot',
  'continuable',
  'external',
  'unknown',
])

type PlatformCommandName = 'plan' | 'permission' | 'compact' | 'status' | 'model'

export const METIS_PLATFORM_COMMANDS: readonly SlashCommandDescriptor[] = [
  {
    name: 'plan',
    description: '切换只读计划模式，或携带提示词在计划模式下直接规划',
    source: 'metis',
    aliases: ['计划'],
    inputHint: '[off | 提示词]',
    executionKind: 'action',
  },
  {
    name: 'permission',
    description: '查看或切换当前会话的权限模式',
    source: 'metis',
    aliases: ['权限', 'mode'],
    inputHint: '<plan | default | auto-edit | full-access>',
    executionKind: 'action',
  },
  {
    name: 'compact',
    description: '压缩当前会话上下文以释放窗口空间',
    source: 'metis',
    aliases: ['压缩'],
    executionKind: 'action',
  },
  {
    name: 'status',
    description: '查看当前会话的引擎、状态、权限模式与模型配置',
    source: 'metis',
    aliases: ['状态'],
    executionKind: 'action',
  },
  {
    name: 'model',
    description: '查看或切换当前会话的模型与推理强度',
    source: 'metis',
    aliases: ['模型'],
    inputHint: '[provider/]model [effort]',
    executionKind: 'action',
  },
]

const SHADOWED_PLATFORM_COMMANDS: ReadonlySet<string> = new Set(
  METIS_PLATFORM_COMMANDS.map((cmd) => cmd.name.toLowerCase()),
)

const PLATFORM_COMMAND_LOOKUP: ReadonlyMap<string, PlatformCommandName> = (() => {
  const map = new Map<string, PlatformCommandName>()
  for (const cmd of METIS_PLATFORM_COMMANDS) {
    const canonical = cmd.name as PlatformCommandName
    map.set(canonical.toLowerCase(), canonical)
    for (const alias of cmd.aliases ?? []) {
      map.set(alias.toLowerCase(), canonical)
    }
  }
  return map
})()

export function mapDshPresetToHostPermissionMode(
  preset: string | undefined,
): HostPermissionMode | undefined {
  switch (preset?.trim().toLowerCase()) {
    case 'plan':
    case 'read-only':
      return 'plan'
    case 'default':
    case 'workspace-write':
      return 'default'
    case 'auto-edit':
      return 'auto-edit'
    case 'full-access':
    case 'danger-full-access':
      return 'full-access'
    default:
      return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePermissionTarget(raw: string): HostPermissionMode | undefined {
  const canonical = parseHostPermissionMode(raw)
  if (canonical) return canonical
  return PERMISSION_MODE_CHINESE_ALIASES[raw.trim()]
}

function readCtxService<T>(
  ctx: DshHostContextLike,
  key: keyof DshHostContextLike & string,
): T | undefined {
  if (typeof ctx.get === 'function') {
    const resolved = ctx.get(key)
    if (resolved !== undefined) return resolved as T
  }
  const direct = (ctx as Record<string, unknown>)[key]
  return direct as T | undefined
}

function stripLeadingSlash(name: string): string {
  return name.trim().replace(/^\/+/, '')
}

function classifyAcpCommandSource(
  name: string,
  description: string,
  category?: string,
): SlashCommandSource {
  if (category && category.toLowerCase().includes('skill')) return 'skill'
  if (name.toLowerCase().startsWith('skill:')) return 'skill'
  if (/\bskill\b|技能/i.test(description)) return 'skill'
  return 'engine'
}

function normalizeAcpCommands(
  rawCommands: readonly AcpSlashCommandLike[],
): SlashCommandDescriptor[] {
  const seen = new Set<string>()
  const out: SlashCommandDescriptor[] = []
  for (const cmd of rawCommands) {
    const name = stripLeadingSlash(cmd.name)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const description = cmd.description?.trim() ?? ''
    const inputHint = cmd.inputHint?.trim() || cmd.input?.hint?.trim() || undefined
    out.push({
      name,
      description,
      source: classifyAcpCommandSource(name, description, cmd.category),
      ...(inputHint ? { inputHint } : {}),
      executionKind: 'prompt',
    })
  }
  return out
}

function parseSubagentMode(raw: unknown): HostSessionSubagentMode | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  return VALID_SUBAGENT_MODES.has(normalized)
    ? (normalized as HostSessionSubagentMode)
    : undefined
}

function rethrowDshError(err: unknown, fallbackMessage: string): never {
  if (err instanceof HostRuntimeError) throw err
  if (isRecord(err)) {
    const code = typeof err.code === 'string' ? err.code : undefined
    const name = err instanceof Error ? err.name : typeof err.name === 'string' ? err.name : ''
    const message =
      err instanceof Error
        ? err.message
        : typeof err.message === 'string'
          ? err.message
          : fallbackMessage

    if (code === 'session/not-found' || name === 'WorkspaceUnknownSessionError') {
      throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', message)
    }
    if (
      code === 'session/agent-busy' ||
      code === 'session/writer-held' ||
      code === 'workspace/session-active' ||
      name === 'WorkspaceActiveSessionError'
    ) {
      throw new HostRuntimeError(409, 'SESSION_BUSY', message)
    }
    if (code === 'subagent/not-resumable') {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', message)
    }
    if (
      code === 'session/model-unavailable' ||
      code === 'session/provider-models-unavailable' ||
      code === 'session/provider-credentials-unavailable' ||
      code === 'gateway/bad-request'
    ) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', message)
    }
    throw new HostRuntimeError(500, 'INTERNAL_ERROR', message)
  }
  throw new HostRuntimeError(500, 'INTERNAL_ERROR', String(err || fallbackMessage))
}

function formatCapabilitiesSummary(capabilities: HostRuntimeCapabilities): string {
  const labels: string[] = []
  if (capabilities.supportsQueue) labels.push('队列')
  if (capabilities.supportsSteer) labels.push('实时插话')
  if (capabilities.supportsFork) labels.push('分叉')
  if (capabilities.supportsDelete) labels.push('永久删除')
  if (capabilities.supportsResume) labels.push('恢复')
  if (capabilities.supportsQuestions) labels.push('交互问答')
  if (capabilities.supportsPermissionModes) labels.push('权限模式')
  if (capabilities.supportsTurnDiff) labels.push('回合 Diff')
  if (capabilities.supportsCompact) labels.push('上下文压缩')
  return labels.length > 0 ? labels.join('、') : '基础对话'
}

// ---------------------------------------------------------------------------
// DSH Engine Runtime
// ---------------------------------------------------------------------------

function extractDshProjectionMetadata(values: Readonly<Record<string, unknown>> | undefined): {
  readonly title?: string
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
  readonly permissionMode?: HostPermissionMode
} {
  if (!values) return {}
  const title = optStr(values.title)

  let provider: string | undefined
  let model: string | undefined
  let effort: string | undefined
  const modelSel = values.modelSelection
  if (isRecord(modelSel)) {
    const activeSel = isRecord(modelSel.next)
      ? modelSel.next
      : isRecord(modelSel.lastUsed)
        ? modelSel.lastUsed
        : undefined
    if (activeSel) {
      provider = optStr(activeSel.provider)
      model = optStr(activeSel.model)
      effort = optStr(activeSel.reasoningEffort)
    }
  }

  let permissionMode: HostPermissionMode | undefined
  const permVal = values.permission
  if (typeof permVal === 'string') {
    permissionMode = mapDshPresetToHostPermissionMode(permVal)
  } else if (isRecord(permVal)) {
    permissionMode = mapDshPresetToHostPermissionMode(
      optStr(permVal.preset) ?? optStr(permVal.mode),
    )
  }
  if (isRecord(values.plan) && values.plan.active === true) {
    permissionMode = 'plan'
  }

  return {
    ...(title ? { title } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  }
}

function buildDshPromptContent(
  text: string,
  attachments?: readonly MetisPromptAttachment[],
): DshPromptContentPartLike[] {
  const attachmentParts: DshPromptContentPartLike[] = []
  if (Array.isArray(attachments)) {
    for (const att of attachments) {
      if (att.type === 'image') {
        const mediaType = optStr(att.mediaType)
        if (mediaType && typeof att.data === 'string' && att.data.length > 0) {
          const name = optStr(att.name)
          attachmentParts.push({
            type: 'image',
            mediaType,
            data: att.data,
            ...(name ? { name } : {}),
          })
        }
      } else if (att.type === 'file') {
        const receiptId = optStr(att.receiptId)
        if (receiptId) {
          attachmentParts.push({ type: 'file', receiptId })
        }
      }
    }
  }
  const parts: DshPromptContentPartLike[] = []
  if (text.trim().length > 0 || attachmentParts.length === 0) {
    parts.push({ type: 'text', text })
  }
  parts.push(...attachmentParts)
  return parts
}

const ALLOWED_PROMPT_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
const MAX_PROMPT_ATTACHMENTS = 16
const MAX_PROMPT_ATTACHMENT_BYTES = 15 * 1024 * 1024

function isValidBase64Payload(raw: string): boolean {
  if (raw.length === 0 || raw.length % 4 === 1) return false
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return false
  if (raw.includes('=') && raw.length % 4 !== 0) return false
  return true
}

function decodedBase64ByteLength(raw: string): number {
  const trimmed = raw.replace(/=+$/, '')
  return Math.floor((trimmed.length * 3) / 4)
}

function isAcpTextCompatibleMime(mediaType: string | undefined): boolean {
  if (!mediaType) return false
  const base = mediaType.split(';')[0]?.trim().toLowerCase() ?? ''
  return base.startsWith('text/') || base === 'application/json' || base === 'application/xml'
}

function buildAcpPromptBlocks(
  text: string,
  attachments?: readonly MetisPromptAttachment[],
): AcpPromptBlockLike[] | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined
  const attachmentBlocks: AcpPromptBlockLike[] = []
  for (const att of attachments) {
    if (att.type === 'image') {
      const mimeType = optStr(att.mediaType)?.toLowerCase()
      if (
        mimeType &&
        ALLOWED_PROMPT_IMAGE_MEDIA_TYPES.has(mimeType) &&
        typeof att.data === 'string' &&
        att.data.length > 0
      ) {
        const name = optStr(att.name)
        attachmentBlocks.push({
          type: 'image',
          mimeType,
          data: att.data,
          ...(name ? { name } : {}),
        })
      }
    } else if (att.type === 'file') {
      const mediaType = optStr(att.mediaType)
      if (
        typeof att.data === 'string' &&
        att.data.length > 0 &&
        isValidBase64Payload(att.data) &&
        isAcpTextCompatibleMime(mediaType)
      ) {
        let decodedText: string
        try {
          decodedText = new TextDecoder('utf-8', { fatal: true }).decode(
            Buffer.from(att.data, 'base64'),
          )
        } catch {
          throw new HostRuntimeError(
            400,
            'UNSUPPORTED_OPERATION',
            'ACP engine does not support binary file attachments',
          )
        }
        const fileName = optStr(att.name) ?? 'file.txt'
        attachmentBlocks.push({
          type: 'resource',
          resource: {
            uri: `file:///uploaded/${encodeURIComponent(fileName)}`,
            mimeType: mediaType ?? 'text/plain',
            text: decodedText,
          },
        })
      } else {
        throw new HostRuntimeError(
          400,
          'UNSUPPORTED_OPERATION',
          'ACP engine does not support binary file attachments',
        )
      }
    }
  }
  if (attachmentBlocks.length === 0) return undefined
  return text.trim().length > 0
    ? [{ type: 'text', text }, ...attachmentBlocks]
    : attachmentBlocks
}

function readLiveAgentSession(agent: DshAgentLike | undefined): DshSessionLike | undefined {
  if (!agent || !isRecord(agent.session)) return undefined
  return agent.session as DshSessionLike
}

export function createDshEngineRuntime(
  ctx: DshHostContextLike,
  options: CreateDshEngineRuntimeOptions = {},
): HostEngineRuntime {
  const nextId = options.idGenerator ?? randomUUID

  async function resolveAgent(sessionId: string): Promise<DshAgentLike> {
    const agents = readCtxService<DshAgentsLike>(ctx, 'agents')
    const live = agents?.get?.(sessionId)
    if (live !== undefined) return live

    const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
    if (typeof controller?.resolveAgent === 'function') {
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved && 'agent' in resolved && resolved.agent !== undefined) {
        return resolved.agent
      }
      if (resolved && 'error' in resolved) {
        const code = resolved.error?.code
        const message = resolved.error?.message || `无法加载 DSH 会话 ${sessionId}`
        if (code === 'session/not-found') {
          throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', message)
        }
        if (code === 'session/agent-busy' || code === 'session/writer-held') {
          throw new HostRuntimeError(409, 'SESSION_BUSY', message)
        }
        throw new HostRuntimeError(500, 'INTERNAL_ERROR', message)
      }
      throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 DSH 会话 ${sessionId}`)
    }

    if (agents) {
      throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 DSH 会话 ${sessionId}`)
    }
    throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 运行时服务不可用')
  }

  function listGlobalDescriptors(commands: DshCommandsLike): readonly DshCommandDescriptorLike[] {
    if (typeof commands.list !== 'function') return []
    try {
      return commands.list(undefined)
    } catch {
      const agents = readCtxService<DshAgentsLike>(ctx, 'agents')
      const fallbackAgent = agents?.list?.()[0]
      if (!fallbackAgent) return []
      try {
        return commands.list(fallbackAgent)
      } catch {
        return []
      }
    }
  }

  function normalizeDshDescriptors(
    descriptors: readonly DshCommandDescriptorLike[],
  ): SlashCommandDescriptor[] {
    const seen = new Set<string>()
    const out: SlashCommandDescriptor[] = []
    for (const descriptor of descriptors) {
      const name = stripLeadingSlash(descriptor.name).toLowerCase()
      if (!name || seen.has(name)) continue
      seen.add(name)
      const aliases = DSH_BUILTIN_COMMAND_ALIASES[name]
      const inputHint = descriptor.input?.hint?.trim() || undefined
      const acceptsAttachments =
        typeof descriptor.input?.attachments === 'boolean'
          ? descriptor.input.attachments
          : undefined
      out.push({
        name,
        description: descriptor.description,
        source: 'engine',
        ...(aliases && aliases.length > 0 ? { aliases } : {}),
        ...(inputHint ? { inputHint } : {}),
        ...(acceptsAttachments !== undefined ? { acceptsAttachments } : {}),
        executionKind: 'action',
      })
    }
    return out
  }

  function getArchivedSet(): ReadonlySet<string> {
    const registry = readCtxService<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
    const ids = registry?.archivedSessionIds
    return ids ? new Set(ids) : new Set<string>()
  }

  function buildPassiveSummaryFromLiveAgent(
    agent: DshAgentLike,
    archivedSet: ReadonlySet<string>,
  ): HostSessionSummary | undefined {
    const session = readLiveAgentSession(agent)
    const sessionId = optStr(agent.id) ?? optStr(session?.id)
    if (!sessionId) return undefined
    const header = session?.header
    const archived = archivedSet.has(sessionId)
    const state: HostSessionState = archived
      ? 'archived'
      : agent.status === 'running'
        ? 'running'
        : 'idle'
    const sel = agent.model?.current?.()
    const permissionPresets = readCtxService<DshPermissionPresetsLike>(ctx, 'permissionPresets')
    const preset =
      agent.session !== undefined && typeof permissionPresets?.current === 'function'
        ? permissionPresets.current(agent.session)
        : undefined
    const permissionMode = mapDshPresetToHostPermissionMode(preset)
    const origin = header?.origin === 'subagent' ? 'subagent' : 'user'

    return {
      sessionId,
      engineId: 'dsh',
      protocol: 'dsh',
      cwd: header?.cwd ?? '',
      state,
      archived,
      ...(typeof header?.createdAt === 'number' ? { createdAtMs: header.createdAt } : {}),
      ...(sel?.provider ? { provider: sel.provider } : {}),
      ...(sel?.model ? { model: sel.model } : {}),
      ...(sel?.reasoningEffort ? { effort: sel.reasoningEffort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      origin,
      ...(header?.parentSession ? { parentSessionId: header.parentSession } : {}),
      capabilities: DSH_RUNTIME_CAPABILITIES,
    }
  }

  /**
   * Read all visible DSH sessions without waking any cold session via
   * `sessionController.resolveAgent`.
   */
  async function listDshSessionsPassive(): Promise<readonly HostSessionSummary[]> {
    const archivedSet = getArchivedSet()
    const agents = readCtxService<DshAgentsLike>(ctx, 'agents')
    const permissionPresets = readCtxService<DshPermissionPresetsLike>(ctx, 'permissionPresets')
    const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')

    if (typeof controller?.list === 'function') {
      const result = await controller.list({}, new AbortController().signal)
      const items = result?.items ?? []
      return items.map((item): HostSessionSummary => {
        const live = agents?.get?.(item.sessionId)
        const liveSession = readLiveAgentSession(live)
        const liveModel = live?.model?.current?.()
        const proj = extractDshProjectionMetadata(item.projections?.values)
        const livePreset =
          live?.session !== undefined && typeof permissionPresets?.current === 'function'
            ? mapDshPresetToHostPermissionMode(permissionPresets.current(live.session))
            : undefined
        const archived = archivedSet.has(item.sessionId)
        const running = Boolean(item.running || live?.status === 'running')
        const state: HostSessionState = archived ? 'archived' : running ? 'running' : 'idle'

        const provider = liveModel?.provider ?? proj.provider
        const model = liveModel?.model ?? proj.model
        const effort = liveModel?.reasoningEffort ?? proj.effort
        const permissionMode = livePreset ?? proj.permissionMode
        const createdAtMs =
          typeof liveSession?.header?.createdAt === 'number'
            ? liveSession.header.createdAt
            : undefined
        const origin = item.origin === 'subagent' ? 'subagent' : 'user'

        return {
          sessionId: item.sessionId,
          engineId: 'dsh',
          protocol: 'dsh',
          cwd: item.cwd ?? liveSession?.header?.cwd ?? '',
          ...(proj.title ? { title: proj.title } : {}),
          state,
          archived,
          ...(createdAtMs !== undefined ? { createdAtMs } : {}),
          ...(typeof item.updatedAt === 'number' ? { lastActivityMs: item.updatedAt } : {}),
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          origin,
          ...(item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}),
          capabilities: DSH_RUNTIME_CAPABILITIES,
        }
      })
    }

    const liveList = agents?.list?.() ?? []
    const out: HostSessionSummary[] = []
    for (const agent of liveList) {
      const summary = buildPassiveSummaryFromLiveAgent(agent, archivedSet)
      if (summary) out.push(summary)
    }
    return out
  }

  async function getDshSessionSummaryPassive(
    sessionId: string,
  ): Promise<HostSessionSummary | undefined> {
    const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
    if (typeof controller?.list === 'function') {
      const sessions = await listDshSessionsPassive()
      const matched = sessions.find((s) => s.sessionId === sessionId)
      if (matched) return matched
    }
    const live = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(sessionId)
    if (!live) return undefined
    return buildPassiveSummaryFromLiveAgent(live, getArchivedSet())
  }

  async function setDshPermissionMode(
    sessionId: string,
    mode: HostPermissionMode,
    signal?: AbortSignal,
  ): Promise<void> {
    if (getArchivedSet().has(sessionId)) {
      throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再修改权限模式')
    }
    const live = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(sessionId)
    if (readLiveAgentSession(live)?.header?.origin === 'subagent') {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持修改权限模式')
    }
    const agent = await resolveAgent(sessionId)
    const commands = readCtxService<DshCommandsLike>(ctx, 'commands')
    if (typeof commands?.execute !== 'function') {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 命令服务不可用')
    }

    const candidates = DSH_PRESET_CANDIDATES[mode]
    const effectiveSignal = signal ?? new AbortController().signal
    let lastError: string | undefined

    for (const preset of candidates) {
      const execution = await commands.execute(
        agent,
        `/permission ${preset}`,
        [],
        effectiveSignal,
      )
      if (execution === undefined) {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 未注册 /permission 命令')
      }
      if (execution.result.kind === 'success') {
        return
      }
      lastError = execution.result.text
    }

    throw new HostRuntimeError(
      500,
      'INTERNAL_ERROR',
      lastError || `切换 DSH 权限模式 ${mode} 失败`,
    )
  }

  async function setDshConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse> {
    const summary = await getDshSessionSummaryPassive(req.sessionId)
    if (summary?.archived) {
      throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再修改配置')
    }
    if (summary?.origin === 'subagent') {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持修改模型配置')
    }

    const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
    if (typeof controller?.selectModel !== 'function') {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 模型配置服务不可用')
    }

    let explicitModel = optStr(req.model)
    let explicitEffort = optStr(req.reasoningEffort)
    const rawProvider = optStr(req.provider)
    const explicitProvider = rawProvider && rawProvider.toLowerCase() !== 'dsh' ? rawProvider : undefined

    const configId = optStr(req.configId)?.toLowerCase()
    const configValue = optStr(req.value)
    if (configId && (configValue !== undefined || typeof req.value === 'boolean')) {
      if (configId === 'model' && configValue) {
        explicitModel = explicitModel ?? configValue
      } else if (
        (configId === 'effort' ||
          configId === 'reasoning_effort' ||
          configId === 'thought_level' ||
          configId === 'thinking_level') &&
        configValue
      ) {
        explicitEffort = explicitEffort ?? configValue
      } else if (!explicitModel && !explicitEffort) {
        throw new HostRuntimeError(400, 'BAD_REQUEST', `不支持的 DSH 配置项「${configId}」`)
      }
    }

    const liveAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(req.sessionId)
    const liveSelection = liveAgent?.model?.current?.()
    const defaultSelection = readCtxService<DshAgentDefaultModelLike>(
      ctx,
      'agentDefaultModel',
    )?.currentSelection?.()

    const resolvedProvider =
      explicitProvider ?? liveSelection?.provider ?? summary?.provider ?? defaultSelection?.provider
    const resolvedModel =
      explicitModel ?? liveSelection?.model ?? summary?.model ?? defaultSelection?.model
    const resolvedEffort =
      explicitEffort ??
      (explicitModel === undefined
        ? (liveSelection?.reasoningEffort ?? summary?.effort)
        : undefined)

    if (!resolvedProvider || !resolvedModel) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', '切换模型需要有效的 provider 和 model')
    }

    try {
      const result = await controller.selectModel({
        sessionId: req.sessionId,
        provider: resolvedProvider,
        model: resolvedModel,
        ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
      })
      const selected = result?.selected
      const finalProvider = selected?.provider ?? resolvedProvider
      const finalModel = selected?.model ?? resolvedModel
      const finalEffort = selected?.reasoningEffort ?? resolvedEffort
      return {
        ok: true,
        sessionId: req.sessionId,
        provider: finalProvider,
        model: finalModel,
        ...(finalEffort ? { reasoningEffort: finalEffort } : {}),
      }
    } catch (err) {
      rethrowDshError(err, `切换 DSH 会话 ${req.sessionId} 模型配置失败`)
    }
  }

  return {
    id: 'dsh',
    protocol: 'dsh',
    capabilities: DSH_RUNTIME_CAPABILITIES,

    ownsSession(sessionId: string): boolean {
      return !sessionId.startsWith('acp-')
    },

    ownsProvider(provider?: string): boolean {
      return !provider || !provider.startsWith('acp:')
    },

    async listEngineDescriptors(): Promise<readonly HostRuntimeEngineDescriptor[]> {
      const available = Boolean(
        readCtxService<DshSessionControllerLike>(ctx, 'sessionController') ||
          readCtxService<DshAgentsLike>(ctx, 'agents'),
      )
      return [
        {
          engineId: 'dsh',
          displayName: 'Metis 内置运行时',
          protocol: 'dsh',
          available,
          capabilities: DSH_RUNTIME_CAPABILITIES,
        },
      ]
    },

    async listSessions(): Promise<readonly HostSessionSummary[]> {
      return listDshSessionsPassive()
    },

    async getSessionSummary(sessionId: string): Promise<HostSessionSummary | undefined> {
      return getDshSessionSummaryPassive(sessionId)
    },

    async createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse> {
      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.create !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 会话创建服务不可用')
      }

      const workspaceId = optStr(req.workspaceId)
      const cwd = workspaceId ? undefined : optStr(req.cwd)
      const requestedSessionId = optStr(req.sessionId)
      const agentPreset = optStr(req.agentPreset)

      let created: DshSessionCreateValueLike
      try {
        created = await controller.create({
          ...(workspaceId ? { workspaceId } : {}),
          ...(cwd ? { cwd } : {}),
          ...(requestedSessionId ? { sessionId: requestedSessionId } : {}),
          ...(agentPreset ? { agentPreset } : {}),
        })
      } catch (err) {
        rethrowDshError(err, '创建 DSH 会话失败')
      }

      const sessionId = created.sessionId
      if (req.model || req.reasoningEffort) {
        await setDshConfig({
          sessionId,
          ...(req.provider ? { provider: req.provider } : {}),
          ...(req.model ? { model: req.model } : {}),
          ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
        })
      }
      if (req.permissionMode) {
        await setDshPermissionMode(sessionId, req.permissionMode)
      }

      const session = await getDshSessionSummaryPassive(sessionId)
      return {
        ok: true,
        sessionId,
        ...(session ? { session } : {}),
      }
    },

    async sendPrompt(
      req: HostSessionPromptRequest,
      signal?: AbortSignal,
    ): Promise<HostSessionPromptResponse> {
      const effectiveSignal = signal ?? new AbortController().signal
      const delivery: 'queue' | 'steer' = req.mode === 'steer' ? 'steer' : 'queue'
      const requestId = optStr(req.requestId) ?? nextId()
      const content = buildDshPromptContent(req.text, req.attachments)

      if (req.isSubagent) {
        if (req.subagentMode === 'one-shot') {
          throw new HostRuntimeError(
            400,
            'SUBAGENT_READ_ONLY',
            '一次性子代理会话不支持继续发送消息',
          )
        }
        const subagents = readCtxService<DshSubagentsLike>(ctx, 'subagents')
        if (typeof subagents?.prompt !== 'function') {
          throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 子代理消息服务不可用')
        }
        try {
          const receipt = await subagents.prompt(
            {
              requestId,
              childSessionId: req.sessionId,
              delivery,
              content,
              ...(req.clientTimeZone ? { clientTimeZone: req.clientTimeZone } : {}),
            },
            effectiveSignal,
          )
          const turnId = optStr(receipt?.messageId)
          return {
            ok: true,
            accepted: true,
            sessionId: req.sessionId,
            ...(turnId ? { turnId } : {}),
          }
        } catch (err) {
          rethrowDshError(err, `发送 DSH 子代理消息失败`)
        }
      }

      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.prompt !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 会话消息服务不可用')
      }
      try {
        const res = await controller.prompt(
          {
            requestId,
            sessionId: req.sessionId,
            mode: delivery,
            content,
            ...(req.clientTimeZone ? { clientTimeZone: req.clientTimeZone } : {}),
          },
          effectiveSignal,
        )
        return {
          ok: true,
          accepted: res?.accepted !== false,
          sessionId: req.sessionId,
        }
      } catch (err) {
        rethrowDshError(err, `发送 DSH 会话消息失败`)
      }
    },

    async cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse> {
      if (req.isSubagent) {
        const subagents = readCtxService<DshSubagentsLike>(ctx, 'subagents')
        if (typeof subagents?.interruptByUser !== 'function') {
          throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 子代理取消服务不可用')
        }
        try {
          const res = await subagents.interruptByUser(req.sessionId)
          return {
            ok: true,
            sessionId: req.sessionId,
            cancelled: res?.accepted !== false,
          }
        } catch (err) {
          rethrowDshError(err, `取消 DSH 子代理 ${req.sessionId} 失败`)
        }
      }

      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.cancel !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 会话取消服务不可用')
      }
      try {
        const res = await controller.cancel({ sessionId: req.sessionId })
        return {
          ok: true,
          sessionId: req.sessionId,
          cancelled: res?.accepted !== false,
        }
      } catch (err) {
        rethrowDshError(err, `取消 DSH 会话 ${req.sessionId} 失败`)
      }
    },

    async setConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse> {
      return setDshConfig(req)
    },

    async archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse> {
      const workspaceController = readCtxService<DshWorkspaceControllerLike>(
        ctx,
        'workspaceController',
      )
      if (typeof workspaceController?.archiveSession === 'function') {
        try {
          await workspaceController.archiveSession({
            sessionId: req.sessionId,
            ...(req.stopActivity !== undefined ? { stopActivity: req.stopActivity } : {}),
          })
          return { ok: true, sessionId: req.sessionId }
        } catch (err) {
          rethrowDshError(err, `归档 DSH 会话 ${req.sessionId} 失败`)
        }
      }

      const workspaceRegistry = readCtxService<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
      if (typeof workspaceRegistry?.archiveSession === 'function') {
        try {
          await workspaceRegistry.archiveSession(
            req.sessionId,
            req.stopActivity !== undefined ? { stopActivity: req.stopActivity } : undefined,
          )
          return { ok: true, sessionId: req.sessionId }
        } catch (err) {
          rethrowDshError(err, `归档 DSH 会话 ${req.sessionId} 失败`)
        }
      }

      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 工作区归档服务不可用')
    },

    async restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse> {
      const workspaceController = readCtxService<DshWorkspaceControllerLike>(
        ctx,
        'workspaceController',
      )
      if (typeof workspaceController?.unarchiveSession === 'function') {
        try {
          await workspaceController.unarchiveSession({ sessionId: req.sessionId })
          return { ok: true, sessionId: req.sessionId }
        } catch (err) {
          rethrowDshError(err, `恢复 DSH 会话 ${req.sessionId} 失败`)
        }
      }

      const workspaceRegistry = readCtxService<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
      if (typeof workspaceRegistry?.unarchiveSession === 'function') {
        try {
          await workspaceRegistry.unarchiveSession(req.sessionId)
          return { ok: true, sessionId: req.sessionId }
        } catch (err) {
          rethrowDshError(err, `恢复 DSH 会话 ${req.sessionId} 失败`)
        }
      }

      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 工作区恢复服务不可用')
    },

    async deleteSession(): Promise<HostSessionMutationResponse> {
      throw new HostRuntimeError(
        400,
        'UNSUPPORTED_OPERATION',
        '内置运行时会话暂不支持永久删除，请使用归档',
      )
    },

    async getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse> {
      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      const liveAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(query.sessionId)
      const liveSession = readLiveAgentSession(liveAgent)

      let rawRecords: readonly unknown[]
      let pageCursor: number | undefined
      let pageHasOlder = false

      if (typeof controller?.events === 'function') {
        try {
          const page = await controller.events(
            {
              address: { kind: 'session', sessionId: query.sessionId },
            },
            new AbortController().signal,
          )
          rawRecords = page?.records ?? []
          pageCursor = typeof page?.cursor === 'number' && Number.isFinite(page.cursor)
            ? Math.max(0, Math.floor(page.cursor))
            : undefined
          pageHasOlder = Boolean(page?.hasMore)
        } catch (err) {
          rethrowDshError(err, `读取 DSH 会话 ${query.sessionId} 事件失败`)
        }
      } else if (typeof liveSession?.snapshotEvents === 'function') {
        rawRecords = liveSession.snapshotEvents()
        pageCursor =
          typeof liveSession.seq === 'number' && Number.isFinite(liveSession.seq)
            ? Math.max(0, Math.floor(liveSession.seq) - 1)
            : undefined
      } else if (readCtxService<DshAgentsLike>(ctx, 'agents')) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 DSH 会话 ${query.sessionId}`)
      } else {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 会话事件服务不可用')
      }

      const normalized = normalizeDshEventsToMetis(query.sessionId, rawRecords)
      const sinceSeq =
        typeof query.sinceSeq === 'number' && Number.isFinite(query.sinceSeq) && query.sinceSeq > 0
          ? Math.floor(query.sinceSeq)
          : 0
      const limit =
        typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0
          ? Math.floor(query.limit)
          : undefined

      const filtered = sinceSeq > 0 ? normalized.filter((ev) => ev.seq > sinceSeq) : normalized
      let cut = filtered.length
      if (limit !== undefined && filtered.length > limit) {
        cut = limit
        const boundarySeq = filtered[cut - 1]!.seq
        while (cut < filtered.length && filtered[cut]!.seq === boundarySeq) {
          cut += 1
        }
      }
      const sliced = cut < filtered.length ? filtered.slice(0, cut) : filtered
      const hasMoreByLimit = cut < filtered.length
      const maxNormalizedSeq = normalized.reduce((acc, ev) => Math.max(acc, ev.seq), 0)
      const actualMaxSeq = Math.max(pageCursor ?? 0, maxNormalizedSeq)
      const lastSeq = hasMoreByLimit
        ? sliced[sliced.length - 1]!.seq
        : actualMaxSeq
      const hasMore = hasMoreByLimit

      const summary = await getDshSessionSummaryPassive(query.sessionId)
      return {
        sessionId: query.sessionId,
        protocol: 'dsh',
        events: sliced,
        lastSeq,
        hasMore,
        ...(sinceSeq === 0 && pageHasOlder ? { truncated: true } : {}),
        ...(summary?.state ? { state: summary.state } : {}),
        ...(summary?.permissionMode ? { permissionMode: summary.permissionMode } : {}),
        ...(summary?.model ? { model: summary.model } : {}),
        ...(summary?.effort ? { effort: summary.effort } : {}),
        ...(summary?.title ? { title: summary.title } : {}),
      }
    },

    async getPermissionMode(sessionId: string): Promise<HostPermissionMode | undefined> {
      const permissionPresets = readCtxService<DshPermissionPresetsLike>(ctx, 'permissionPresets')
      const live = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(sessionId)
      if (live?.session !== undefined && typeof permissionPresets?.current === 'function') {
        const mode = mapDshPresetToHostPermissionMode(permissionPresets.current(live.session))
        if (mode) return mode
      }

      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.list === 'function') {
        const summary = await getDshSessionSummaryPassive(sessionId)
        return summary?.permissionMode
      }

      if (typeof permissionPresets?.current !== 'function') return undefined
      try {
        const agent = await resolveAgent(sessionId)
        if (agent.session === undefined) return undefined
        return mapDshPresetToHostPermissionMode(permissionPresets.current(agent.session))
      } catch {
        return undefined
      }
    },

    async setPermissionMode(
      sessionId: string,
      mode: HostPermissionMode,
      signal?: AbortSignal,
    ): Promise<void> {
      return setDshPermissionMode(sessionId, mode, signal)
    },

    async replyQuestion(): Promise<HostSessionQuestionReplyResponse> {
      throw new HostRuntimeError(
        501,
        'UNSUPPORTED_OPERATION',
        '内置运行时问答请使用 DSH 原生通道',
      )
    },

    async listNativeCommands(
      query: SlashCommandListQuery,
    ): Promise<readonly SlashCommandDescriptor[]> {
      const commands = readCtxService<DshCommandsLike>(ctx, 'commands')
      if (!commands || typeof commands.list !== 'function') return []

      // Passively look up already-live agents so browsing cold sessions never
      // wakes persisted agents via `sessionController.resolveAgent`.
      let raw: readonly DshCommandDescriptorLike[]
      if (query.sessionId) {
        const live = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(query.sessionId)
        if (live !== undefined) {
          try {
            raw = commands.list(live)
          } catch {
            raw = listGlobalDescriptors(commands)
          }
        } else {
          raw = listGlobalDescriptors(commands)
        }
      } else {
        raw = listGlobalDescriptors(commands)
      }
      return normalizeDshDescriptors(raw)
    },

    async executeNativeCommand(
      req: SlashCommandExecuteRequest,
      signal?: AbortSignal,
    ): Promise<SlashCommandExecuteResult> {
      const parsed = parseSlashCommandLine(req.line)
      if (!parsed) return { outcome: 'unmatched' }

      const agent = await resolveAgent(req.sessionId)
      const commands = readCtxService<DshCommandsLike>(ctx, 'commands')
      if (typeof commands?.execute !== 'function') {
        return { outcome: 'unmatched' }
      }

      const canonicalName = DSH_ALIAS_TO_CANONICAL.get(parsed.name) ?? parsed.name
      const suffix = parsed.line.slice(1 + parsed.rawName.length)
      const normalizedLine = `/${canonicalName}${suffix}`

      const execution = await commands.execute(
        agent,
        normalizedLine,
        [],
        signal ?? new AbortController().signal,
      )
      if (execution === undefined) {
        return { outcome: 'unmatched' }
      }
      if (execution.result.kind === 'error') {
        return {
          outcome: 'error',
          commandName: canonicalName,
          message: execution.result.text,
        }
      }
      return {
        outcome: 'executed',
        commandName: canonicalName,
        ...(execution.result.text !== undefined ? { message: execution.result.text } : {}),
      }
    },
  }
}

// ---------------------------------------------------------------------------
// ACP Engine Runtime
// ---------------------------------------------------------------------------

function toHostPendingQuestions(session: AcpSessionViewLike): HostPendingQuestion[] {
  const out: HostPendingQuestion[] = []
  const seen = new Set<string>()
  if (Array.isArray(session.pendingQuestions)) {
    for (const q of session.pendingQuestions) {
      if (!q?.requestId || seen.has(q.requestId)) continue
      seen.add(q.requestId)
      out.push(q)
    }
  }
  if (Array.isArray(session.pendingElicitations)) {
    for (const e of session.pendingElicitations) {
      if (!e?.requestId || seen.has(e.requestId)) continue
      seen.add(e.requestId)
      let safeUrl: string | undefined
      if (e.mode === 'url') {
        const check = sanitizeExternalElicitationUrl(e.url ?? '')
        if (!check.safe || !check.url) continue
        safeUrl = check.url
      }
      out.push({
        requestId: e.requestId,
        sessionId: e.sessionId || session.sessionId,
        mode: e.mode,
        ...(e.title ? { title: e.title } : {}),
        ...(e.message !== undefined ? { message: e.message, prompt: e.message } : {}),
        ...(safeUrl ? { url: safeUrl } : {}),
        ...(e.schema ? { schema: e.schema } : {}),
        ...(e.awaitingExternal !== undefined ? { awaitingExternal: e.awaitingExternal } : {}),
        ...(typeof e.createdAtMs === 'number' ? { createdAtMs: e.createdAtMs } : {}),
        source: 'acp',
      })
    }
  }
  return out
}

function finiteTelemetryNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function toMetisTurnTelemetry(
  raw: AcpTurnTelemetryLike | undefined,
): MetisTurnTelemetry | undefined {
  if (!raw) return undefined
  const tokPerSec =
    finiteTelemetryNumber(raw.tokPerSec) ?? finiteTelemetryNumber(raw.estimatedTokPerSec)
  const ttftMs = finiteTelemetryNumber(raw.ttftMs)
  const llmMs = finiteTelemetryNumber(raw.llmMs)
  const toolMs =
    finiteTelemetryNumber(raw.toolMs) ?? finiteTelemetryNumber(raw.toolDurationMs)
  const totalMs = finiteTelemetryNumber(raw.totalMs)
  const outputTokens =
    finiteTelemetryNumber(raw.outputTokens) ?? finiteTelemetryNumber(raw.usage?.outputTokens)
  const thinkingMs = finiteTelemetryNumber(raw.thinkingMs)
  if (
    tokPerSec === undefined &&
    ttftMs === undefined &&
    llmMs === undefined &&
    toolMs === undefined &&
    totalMs === undefined &&
    outputTokens === undefined &&
    thinkingMs === undefined
  ) {
    return undefined
  }
  return {
    ...(tokPerSec !== undefined ? { tokPerSec } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(llmMs !== undefined ? { llmMs } : {}),
    ...(toolMs !== undefined ? { toolMs } : {}),
    ...(totalMs !== undefined ? { totalMs } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thinkingMs !== undefined ? { thinkingMs } : {}),
  }
}

function resolveCachedAcpSessionQuota(
  acpService: AcpEngineServiceLike,
  raw: AcpSessionEventsResultLike,
): ProviderQuotaSnapshot | undefined {
  const driverId = raw.engine?.id ?? raw.session.driverId
  if (typeof acpService.listCachedQuotas === 'function') {
    const expectedSourceKey = `acp:${driverId}`
    const cached = acpService.listCachedQuotas()
    const matched = cached.find(
      (snap) => snap.engineId === driverId || snap.sourceKey === expectedSourceKey,
    )
    if (matched) return matched
  }
  if (raw.engine?.quota) {
    return toProviderQuotaSnapshot({
      driverId,
      displayName: raw.engine.displayName ?? raw.session.driverName,
      snapshot: raw.engine.quota,
      ...(raw.engine.tier ? { tier: raw.engine.tier } : {}),
      ...(typeof raw.engine.quotaRefreshing === 'boolean'
        ? { refreshing: raw.engine.quotaRefreshing }
        : {}),
      ...(raw.engine.quotaCooldownUntilMs !== undefined
        ? { cooldownUntilMs: raw.engine.quotaCooldownUntilMs }
        : {}),
    })
  }
  return undefined
}

function toAcpHostSessionSummary(session: AcpSessionViewLike): HostSessionSummary {
  const archived = Boolean(session.archived)
  const state = mapAcpTrackedStateToHostState(session.state, archived)
  const origin = session.origin === 'subagent' ? 'subagent' : 'user'
  const subagentMode = parseSubagentMode(session.subagentMode)
  const engineId = `acp:${session.driverId}`
  const configOptions = toHostSessionConfigOptions(session.configOptions)
  const pendingQuestions = toHostPendingQuestions(session)

  return {
    sessionId: session.sessionId,
    engineId,
    protocol: 'acp',
    cwd: session.cwd ?? '',
    ...(session.title ? { title: session.title } : {}),
    state,
    archived,
    ...(typeof session.createdAtMs === 'number' ? { createdAtMs: session.createdAtMs } : {}),
    ...(typeof session.lastActivityMs === 'number'
      ? { lastActivityMs: session.lastActivityMs }
      : {}),
    provider: engineId,
    ...(session.model ? { model: session.model } : {}),
    ...(session.thoughtLevel ? { effort: session.thoughtLevel } : {}),
    permissionMode: session.permissionMode,
    origin,
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(subagentMode ? { subagentMode } : {}),
    ...(session.plan !== undefined ? { plan: session.plan } : {}),
    ...(configOptions.length > 0 ? { configOptions } : {}),
    ...(pendingQuestions.length > 0 ? { pendingQuestions } : {}),
    capabilities: ACP_RUNTIME_CAPABILITIES,
  }
}

export function createAcpEngineRuntime(acpService: AcpEngineServiceLike): HostEngineRuntime {
  async function applyAcpConfig(
    req: HostSessionConfigRequest,
  ): Promise<HostSessionConfigResponse> {
    if (typeof acpService.setConfigOption !== 'function') {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 配置服务不可用')
    }
    const session = acpService.getSessionSummary(req.sessionId)
    if (!session) {
      throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${req.sessionId}`)
    }
    if (session.archived) {
      throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再修改配置')
    }
    if (session.origin === 'subagent') {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持修改配置')
    }

    const configOptions = session.configOptions ?? []
    const configId = optStr(req.configId)
    const configValue: string | boolean | undefined =
      typeof req.value === 'boolean' ? req.value : optStr(req.value)
    const model = optStr(req.model)
    const reasoningEffort = optStr(req.reasoningEffort)

    if (!model && !reasoningEffort && !(configId && configValue !== undefined)) {
      throw new HostRuntimeError(
        400,
        'BAD_REQUEST',
        '至少需要提供 model、reasoningEffort 或 configId 与 value',
      )
    }

    if (configId && configValue !== undefined) {
      const targetId = resolveHostConfigOptionId(configOptions, configId)
      await acpService.setConfigOption({
        sessionId: req.sessionId,
        configId: targetId,
        value: configValue,
      })
    }

    if (model) {
      const targetId = resolveHostConfigOptionId(configOptions, 'model')
      await acpService.setConfigOption({
        sessionId: req.sessionId,
        configId: targetId,
        value: model,
      })
    }

    if (reasoningEffort) {
      const targetId = resolveHostConfigOptionId(configOptions, 'effort')
      await acpService.setConfigOption({
        sessionId: req.sessionId,
        configId: targetId,
        value: reasoningEffort,
      })
    }

    const updated = acpService.getSessionSummary(req.sessionId) ?? session
    const finalModel = updated.model ?? model
    const finalEffort = updated.thoughtLevel ?? reasoningEffort
    const normalizedConfigOptions: readonly HostSessionConfigOption[] = toHostSessionConfigOptions(
      updated.configOptions,
    )
    return {
      ok: true,
      sessionId: req.sessionId,
      provider: `acp:${updated.driverId}`,
      ...(finalModel ? { model: finalModel } : {}),
      ...(finalEffort ? { reasoningEffort: finalEffort } : {}),
      ...(normalizedConfigOptions.length > 0 ? { configOptions: normalizedConfigOptions } : {}),
    }
  }

  return {
    id: 'acp',
    protocol: 'acp',
    capabilities: ACP_RUNTIME_CAPABILITIES,

    ownsSession(sessionId: string): boolean {
      return sessionId.startsWith('acp-') || acpService.hasSession(sessionId)
    },

    ownsProvider(provider?: string): boolean {
      return Boolean(provider && provider.startsWith('acp:'))
    },

    async listEngineDescriptors(): Promise<readonly HostRuntimeEngineDescriptor[]> {
      if (typeof acpService.listEngines !== 'function') return []
      const engines = await acpService.listEngines({ probe: false })
      return engines.map(
        (engine): HostRuntimeEngineDescriptor => ({
          engineId: `acp:${engine.id}`,
          displayName: engine.displayName || engine.id,
          protocol: 'acp',
          available: Boolean(engine.enabled && engine.status === 'ready'),
          capabilities: ACP_RUNTIME_CAPABILITIES,
        }),
      )
    },

    listCachedQuotas(): readonly ProviderQuotaSnapshot[] {
      return typeof acpService.listCachedQuotas === 'function'
        ? acpService.listCachedQuotas()
        : []
    },

    getQuotaRevision(): number {
      return typeof acpService.getQuotaRevision === 'function'
        ? acpService.getQuotaRevision()
        : 0
    },

    async refreshQuotas(req?: HostQuotaRefreshRequest): Promise<HostQuotasResponse> {
      if (typeof acpService.refreshQuotas === 'function') {
        return acpService.refreshQuotas(req)
      }
      return {
        quotas:
          typeof acpService.listCachedQuotas === 'function'
            ? acpService.listCachedQuotas()
            : [],
        revision:
          typeof acpService.getQuotaRevision === 'function'
            ? acpService.getQuotaRevision()
            : 0,
      }
    },

    async listSessions(): Promise<readonly HostSessionSummary[]> {
      if (typeof acpService.refreshAgySubagents === 'function') {
        await acpService.refreshAgySubagents().catch(() => {})
      }
      return acpService.listSessions().map(toAcpHostSessionSummary)
    },

    async getSessionSummary(sessionId: string): Promise<HostSessionSummary | undefined> {
      const session = acpService.getSessionSummary(sessionId)
      return session ? toAcpHostSessionSummary(session) : undefined
    },

    async createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse> {
      if (typeof acpService.createSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 会话创建服务不可用')
      }
      const rawProvider = optStr(req.provider)
      const driverId = rawProvider?.startsWith('acp:')
        ? rawProvider.slice('acp:'.length).trim()
        : rawProvider
      const cwd = optStr(req.cwd)
      if (!driverId || !cwd) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          '创建 ACP 会话需要提供 provider（acp:<driverId>）与 cwd',
        )
      }

      const created = await acpService.createSession({ driverId, cwd })
      if (req.permissionMode) {
        await acpService.setPermissionMode(created.sessionId, req.permissionMode)
      }
      if (req.model || req.reasoningEffort) {
        await applyAcpConfig({
          sessionId: created.sessionId,
          ...(req.model ? { model: req.model } : {}),
          ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
        })
      }

      const latest = acpService.getSessionSummary(created.sessionId) ?? created
      return {
        ok: true,
        sessionId: created.sessionId,
        session: toAcpHostSessionSummary(latest),
      }
    },

    async sendPrompt(req: HostSessionPromptRequest): Promise<HostSessionPromptResponse> {
      const session = acpService.getSessionSummary(req.sessionId)
      if (!session) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${req.sessionId}`)
      }
      if (session.archived) {
        throw new HostRuntimeError(
          409,
          'SESSION_ARCHIVED',
          '该会话已归档，请先恢复后再发送消息',
        )
      }
      const isOneShotSubagent =
        (session.origin === 'subagent' && session.subagentMode !== 'continuable') ||
        (req.isSubagent === true && req.subagentMode === 'one-shot')
      if (isOneShotSubagent) {
        throw new HostRuntimeError(
          400,
          'SUBAGENT_READ_ONLY',
          '子代理会话不支持继续发送消息',
        )
      }

      const blocks = buildAcpPromptBlocks(req.text, req.attachments)
      await acpService.startPromptAsync({
        sessionId: req.sessionId,
        text: req.text,
        ...(blocks ? { blocks } : {}),
        ...(req.requestId ? { idempotencyKey: req.requestId } : {}),
      })
      return {
        ok: true,
        accepted: true,
        sessionId: req.sessionId,
      }
    },

    async cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse> {
      if (typeof acpService.cancelSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 取消服务不可用')
      }
      await acpService.cancelSession(req.sessionId)
      return {
        ok: true,
        sessionId: req.sessionId,
        cancelled: true,
      }
    },

    async setConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse> {
      return applyAcpConfig(req)
    },

    async archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse> {
      if (typeof acpService.archiveSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 归档服务不可用')
      }
      await acpService.archiveSession(
        req.sessionId,
        req.stopActivity !== undefined ? { force: req.stopActivity } : undefined,
      )
      return { ok: true, sessionId: req.sessionId }
    },

    async restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse> {
      if (typeof acpService.restoreSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 恢复服务不可用')
      }
      await acpService.restoreSession(req.sessionId)
      return { ok: true, sessionId: req.sessionId }
    },

    async deleteSession(req: HostSessionDeleteRequest): Promise<HostSessionMutationResponse> {
      if (typeof acpService.deleteSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 删除服务不可用')
      }
      await acpService.deleteSession(
        req.sessionId,
        req.force !== undefined ? { force: req.force } : undefined,
      )
      return { ok: true, sessionId: req.sessionId }
    },

    async getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse> {
      if (typeof acpService.getSessionEvents !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 事件服务不可用')
      }
      if (typeof acpService.hydrateSessionEvents === 'function') {
        await acpService.hydrateSessionEvents(query.sessionId).catch(() => {})
      }

      const sinceSeq =
        typeof query.sinceSeq === 'number' && Number.isFinite(query.sinceSeq) && query.sinceSeq > 0
          ? Math.floor(query.sinceSeq)
          : 0
      const limit =
        typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0
          ? Math.floor(query.limit)
          : undefined

      const raw = acpService.getSessionEvents(query.sessionId, sinceSeq)
      const normalized = normalizeAcpEventsToMetis(query.sessionId, raw.events, undefined, {
        driverId: raw.session.driverId,
        displayName: raw.engine?.displayName ?? raw.session.driverName,
        ...(raw.engine?.tier ? { tier: raw.engine.tier } : {}),
        ...(raw.engine?.quotaCooldownUntilMs !== undefined
          ? { cooldownUntilMs: raw.engine.quotaCooldownUntilMs }
          : {}),
      })
      const filtered =
        sinceSeq > 0 && !raw.resetRequired
          ? normalized.filter((ev) => ev.seq > sinceSeq)
          : normalized
      const sliced =
        limit !== undefined && filtered.length > limit ? filtered.slice(0, limit) : filtered
      const hasMore = limit !== undefined && filtered.length > limit
      const maxNormalizedSeq = normalized.reduce((acc, ev) => Math.max(acc, ev.seq), 0)
      const sessionMaxSeq = Math.max(raw.session.lastSeq ?? 0, maxNormalizedSeq)
      const lastSeq = hasMore
        ? sliced[sliced.length - 1]!.seq
        : raw.resetRequired || raw.session.lastSeq !== undefined || maxNormalizedSeq > 0
          ? sessionMaxSeq
          : sinceSeq

      const state = mapAcpTrackedStateToHostState(raw.session.state, raw.session.archived)
      const availableCommands = normalizeAcpCommands(raw.session.availableCommands ?? [])
      const configOptions = toHostSessionConfigOptions(raw.session.configOptions)
      const pendingQuestions = toHostPendingQuestions(raw.session)
      const turnTelemetry = toMetisTurnTelemetry(raw.session.lastTelemetry)
      const quota = resolveCachedAcpSessionQuota(acpService, raw)

      return {
        sessionId: query.sessionId,
        protocol: 'acp',
        events: sliced,
        lastSeq,
        hasMore,
        ...(raw.resetRequired ? { truncated: true } : {}),
        state,
        permissionMode: raw.session.permissionMode,
        ...(raw.session.model ? { model: raw.session.model } : {}),
        ...(raw.session.thoughtLevel ? { effort: raw.session.thoughtLevel } : {}),
        ...(raw.session.title ? { title: raw.session.title } : {}),
        ...(raw.session.plan !== undefined ? { plan: raw.session.plan } : {}),
        ...(configOptions.length > 0 ? { configOptions } : {}),
        ...(pendingQuestions.length > 0 ? { pendingQuestions } : {}),
        availableCommands,
        ...(turnTelemetry ? { turnTelemetry } : {}),
        ...(quota ? { quota } : {}),
      }
    },

    async getPermissionMode(sessionId: string): Promise<HostPermissionMode | undefined> {
      return acpService.getSessionSummary(sessionId)?.permissionMode
    },

    async setPermissionMode(sessionId: string, mode: HostPermissionMode): Promise<void> {
      const session = acpService.getSessionSummary(sessionId)
      if (session?.origin === 'subagent') {
        throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持修改权限模式')
      }
      await acpService.setPermissionMode(sessionId, mode)
    },

    async replyQuestion(
      req: HostSessionQuestionReplyRequest,
    ): Promise<HostSessionQuestionReplyResponse> {
      if (typeof acpService.respondElicitation !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 问答回复服务不可用')
      }
      const content = req.content ?? req.answers
      const action: MetisElicitationAction | undefined =
        req.action ?? (content !== undefined ? 'accept' : undefined)
      if (!action) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'Missing or invalid action (accept | decline | cancel)',
        )
      }
      const result = await acpService.respondElicitation({
        sessionId: req.sessionId,
        requestId: req.requestId,
        action,
        ...(content !== undefined ? { content } : {}),
      })
      return {
        ok: true,
        sessionId: result.sessionId,
        requestId: result.requestId,
        action: result.action,
      }
    },

    async listNativeCommands(
      query: SlashCommandListQuery,
    ): Promise<readonly SlashCommandDescriptor[]> {
      if (query.sessionId) {
        const session = acpService.getSessionSummary(query.sessionId)
        if (!session) return []
        return normalizeAcpCommands(session.availableCommands)
      }

      if (query.provider && query.provider.startsWith('acp:')) {
        const driverId = query.provider.slice('acp:'.length).trim()
        if (!driverId) return []

        const driverSessions = acpService
          .listSessions()
          .filter((session) => session.driverId === driverId && session.availableCommands.length > 0)
          .sort((a, b) => b.lastActivityMs - a.lastActivityMs)

        const active =
          driverSessions.find((session) => !session.archived && session.origin !== 'subagent') ??
          driverSessions.find((session) => !session.archived) ??
          driverSessions[0]
        if (!active) return []
        return normalizeAcpCommands(active.availableCommands)
      }

      return []
    },

    async executeNativeCommand(
      req: SlashCommandExecuteRequest,
    ): Promise<SlashCommandExecuteResult> {
      const parsed = parseSlashCommandLine(req.line)
      if (!parsed) return { outcome: 'unmatched' }

      const session = acpService.getSessionSummary(req.sessionId)
      if (!session) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${req.sessionId}`)
      }
      if (session.archived) {
        throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再执行命令')
      }
      if (session.origin === 'subagent') {
        throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话暂不支持斜杠命令')
      }

      const matched = session.availableCommands.find(
        (cmd) => stripLeadingSlash(cmd.name).toLowerCase() === parsed.name,
      )
      if (!matched) {
        return { outcome: 'unmatched' }
      }

      const commandName = stripLeadingSlash(matched.name)
      const suffix = parsed.line.slice(1 + parsed.rawName.length)
      const normalizedLine = `/${commandName}${suffix}`
      await acpService.startPromptAsync({
        sessionId: req.sessionId,
        text: normalizedLine,
      })

      return {
        outcome: 'dispatched',
        commandName,
        message: `已派发命令 /${commandName}`,
      }
    },
  }
}

// ---------------------------------------------------------------------------
// MetisHostRuntime: Unified Strategy Hub
// ---------------------------------------------------------------------------

export class MetisHostRuntime {
  private readonly runtimes: HostEngineRuntime[]

  constructor(runtimes: readonly HostEngineRuntime[] = []) {
    this.runtimes = [...runtimes]
  }

  registerRuntime(runtime: HostEngineRuntime): void {
    this.runtimes.push(runtime)
  }

  private resolveRuntimeForSession(sessionId: string): HostEngineRuntime {
    const runtime = this.runtimes.find((candidate) => candidate.ownsSession(sessionId))
    if (!runtime) {
      throw new HostRuntimeError(
        404,
        'SESSION_NOT_FOUND',
        `未找到处理会话 ${sessionId} 的运行时`,
      )
    }
    return runtime
  }

  private resolveRuntimeForProvider(provider?: string): HostEngineRuntime {
    const runtime = this.runtimes.find((candidate) => candidate.ownsProvider(provider))
    if (!runtime) {
      throw new HostRuntimeError(
        404,
        'NOT_FOUND',
        provider ? `未找到支持 provider「${provider}」的运行时` : '未找到可用运行时',
      )
    }
    return runtime
  }

  private resolveRuntimeForQuery(query: SlashCommandListQuery): HostEngineRuntime | undefined {
    if (query.sessionId) {
      return this.runtimes.find((candidate) => candidate.ownsSession(query.sessionId!))
    }
    return this.runtimes.find((candidate) => candidate.ownsProvider(query.provider))
  }

  async listEngines(): Promise<HostEnginesListResponse> {
    const chunks = await Promise.all(
      this.runtimes.map((runtime) => runtime.listEngineDescriptors()),
    )
    const engines: HostRuntimeEngineDescriptor[] = []
    for (const chunk of chunks) {
      engines.push(...chunk)
    }
    return { engines }
  }

  getQuotas(): HostQuotasResponse {
    const quotas: ProviderQuotaSnapshot[] = []
    let revision = 0
    for (const runtime of this.runtimes) {
      if (typeof runtime.listCachedQuotas === 'function') {
        quotas.push(...runtime.listCachedQuotas())
      }
      if (typeof runtime.getQuotaRevision === 'function') {
        revision += runtime.getQuotaRevision()
      }
    }
    return { quotas, revision }
  }

  async refreshQuotas(req: HostQuotaRefreshRequest = {}): Promise<HostQuotasResponse> {
    const sourceKey = optStr(req.sourceKey)
    const targetRuntimes = sourceKey
      ? this.runtimes.filter(
          (runtime) =>
            typeof runtime.refreshQuotas === 'function' && runtime.ownsProvider(sourceKey),
        )
      : this.runtimes.filter((runtime) => typeof runtime.refreshQuotas === 'function')

    await Promise.all(
      targetRuntimes.map((runtime) =>
        runtime.refreshQuotas!({
          ...(sourceKey ? { sourceKey } : {}),
          ...(req.mode ? { mode: req.mode } : {}),
        }),
      ),
    )

    return this.getQuotas()
  }

  async listSessions(): Promise<HostSessionsListResponse> {
    const chunks = await Promise.all(this.runtimes.map((runtime) => runtime.listSessions()))
    const sessions: HostSessionSummary[] = []
    for (const chunk of chunks) {
      sessions.push(...chunk)
    }
    sessions.sort((a, b) => (b.lastActivityMs ?? 0) - (a.lastActivityMs ?? 0))
    return { sessions }
  }

  async createSession(req: HostCreateSessionRequest = {}): Promise<HostCreateSessionResponse> {
    const runtime = this.resolveRuntimeForProvider(req.provider)
    return runtime.createSession(req)
  }

  async sendPrompt(
    req: HostSessionPromptRequest,
    signal?: AbortSignal,
  ): Promise<HostSessionPromptResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    return runtime.sendPrompt(req, signal)
  }

  async cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    return runtime.cancelSession(req)
  }

  async setSessionConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    return runtime.setConfig(req)
  }

  async archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    return runtime.archiveSession(req)
  }

  async restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    return runtime.restoreSession(req)
  }

  async deleteSession(req: HostSessionDeleteRequest): Promise<HostSessionMutationResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    return runtime.deleteSession(req)
  }

  async getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse> {
    const runtime = this.resolveRuntimeForSession(query.sessionId)
    return runtime.getSessionEvents(query)
  }

  async listCommands(query: SlashCommandListQuery = {}): Promise<readonly SlashCommandDescriptor[]> {
    const runtime = this.resolveRuntimeForQuery(query)
    const nativeCommands = runtime ? await runtime.listNativeCommands(query) : []

    const seen = new Set<string>(SHADOWED_PLATFORM_COMMANDS)
    const filteredNative: SlashCommandDescriptor[] = []
    for (const descriptor of nativeCommands) {
      const key = descriptor.name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      filteredNative.push(descriptor)
    }

    return [...METIS_PLATFORM_COMMANDS, ...filteredNative]
  }

  async executeCommand(
    req: SlashCommandExecuteRequest,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult> {
    const parsed = parseSlashCommandLine(req.line)
    if (!parsed) {
      return {
        outcome: 'unmatched',
        message: '不是有效的斜杠命令',
      }
    }

    const runtime = this.resolveRuntimeForSession(req.sessionId)
    const platformCommand = PLATFORM_COMMAND_LOOKUP.get(parsed.name)
    if (platformCommand) {
      return this.executePlatformCommand(platformCommand, runtime, req.sessionId, parsed, signal)
    }

    const nativeResult = await runtime.executeNativeCommand(req, signal)
    if (nativeResult.outcome === 'unmatched') {
      return {
        outcome: 'unmatched',
        message: `未找到命令 /${parsed.rawName}，可输入 / 查看当前会话可用命令`,
      }
    }
    return nativeResult
  }

  async setPermissionMode(
    req: HostSetPermissionModeRequest,
    signal?: AbortSignal,
  ): Promise<HostSetPermissionModeResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    await runtime.setPermissionMode(req.sessionId, req.mode, signal)
    return {
      ok: true,
      sessionId: req.sessionId,
      mode: req.mode,
    }
  }

  async replyQuestion(
    req: HostSessionQuestionReplyRequest,
  ): Promise<HostSessionQuestionReplyResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    if (typeof runtime.replyQuestion !== 'function') {
      throw new HostRuntimeError(
        501,
        'UNSUPPORTED_OPERATION',
        `运行时 ${runtime.id} 暂不支持通过统一接口回复问答`,
      )
    }
    return runtime.replyQuestion(req)
  }

  private async executePlatformCommand(
    command: PlatformCommandName,
    runtime: HostEngineRuntime,
    sessionId: string,
    parsed: ParsedSlashCommand,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult> {
    switch (command) {
      case 'plan':
        return this.executePlanCommand(runtime, sessionId, parsed.args, signal)
      case 'permission':
        return this.executePermissionCommand(runtime, sessionId, parsed.args, signal)
      case 'compact':
        return this.executeCompactCommand(runtime, sessionId, parsed.args, signal)
      case 'status':
        return this.executeStatusCommand(runtime, sessionId)
      case 'model':
        return this.executeModelCommand(runtime, sessionId, parsed.args)
    }
  }

  private async executePlanCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
    args: string,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult> {
    if (!args) {
      await runtime.setPermissionMode(sessionId, 'plan', signal)
      return {
        outcome: 'executed',
        commandName: 'plan',
        message: '已切入计划模式（plan）',
        statePatch: { permissionMode: 'plan' },
      }
    }

    const lowerArgs = args.toLowerCase()
    if (lowerArgs === 'off' || args === '退出') {
      await runtime.setPermissionMode(sessionId, 'default', signal)
      return {
        outcome: 'executed',
        commandName: 'plan',
        message: '已退出计划模式，恢复默认权限模式（default）',
        statePatch: { permissionMode: 'default' },
      }
    }

    await runtime.setPermissionMode(sessionId, 'plan', signal)
    await runtime.sendPrompt({ sessionId, text: args }, signal)
    return {
      outcome: 'dispatched',
      commandName: 'plan',
      message: '已切入计划模式并发送规划提示词',
      statePatch: { permissionMode: 'plan' },
    }
  }

  private async executePermissionCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
    args: string,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult> {
    const validModesText = HOST_PERMISSION_MODES.join(' | ')
    if (!args) {
      const current = runtime.getPermissionMode
        ? await runtime.getPermissionMode(sessionId)
        : undefined
      return {
        outcome: 'executed',
        commandName: 'permission',
        message: current
          ? `当前权限模式：${current}（可选：${validModesText}）`
          : `可选权限模式：${validModesText}`,
      }
    }

    const mode = parsePermissionTarget(args)
    if (!mode) {
      return {
        outcome: 'error',
        commandName: 'permission',
        message: `无效的权限模式「${args}」，可选值：${validModesText}`,
      }
    }

    await runtime.setPermissionMode(sessionId, mode, signal)
    return {
      outcome: 'executed',
      commandName: 'permission',
      message: `权限模式已切换为 ${mode}`,
      statePatch: { permissionMode: mode },
    }
  }

  private async executeCompactCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
    args: string,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult> {
    const compactLine = args ? `/compact ${args}` : '/compact'
    const unsupportedResult: SlashCommandExecuteResult = {
      outcome: 'error',
      commandName: 'compact',
      message: '当前引擎会话暂不支持 /compact 上下文压缩',
    }

    if (runtime.protocol === 'dsh') {
      const nativeResult = await runtime.executeNativeCommand(
        { sessionId, line: compactLine },
        signal,
      )
      if (nativeResult.outcome === 'unmatched') return unsupportedResult
      return {
        ...nativeResult,
        commandName: nativeResult.commandName ?? 'compact',
      }
    }

    const nativeCommands = await runtime.listNativeCommands({ sessionId })
    const supportsCompact = nativeCommands.some((cmd) => cmd.name.toLowerCase() === 'compact')
    if (!supportsCompact) return unsupportedResult

    const nativeResult = await runtime.executeNativeCommand(
      { sessionId, line: compactLine },
      signal,
    )
    if (nativeResult.outcome === 'unmatched') return unsupportedResult
    return {
      ...nativeResult,
      commandName: nativeResult.commandName ?? 'compact',
    }
  }

  private async executeStatusCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
  ): Promise<SlashCommandExecuteResult> {
    const summary = runtime.getSessionSummary
      ? await runtime.getSessionSummary(sessionId)
      : undefined
    const permissionMode =
      summary?.permissionMode ??
      (summary === undefined && runtime.getPermissionMode
        ? await runtime.getPermissionMode(sessionId)
        : undefined)
    const capabilities = summary?.capabilities ?? runtime.capabilities
    const engineLabel = summary?.engineId ?? runtime.id
    const stateLabel = summary?.state ?? 'unknown'
    const permLabel = permissionMode ?? '未设置'
    const modelLabel = summary?.model
      ? summary.provider && !summary.provider.startsWith('acp:')
        ? `${summary.provider}/${summary.model}`
        : summary.model
      : '未设置'
    const effortSuffix = summary?.effort ? `（推理强度：${summary.effort}）` : ''
    const capsLabel = formatCapabilitiesSummary(capabilities)

    const message = [
      `引擎：${engineLabel}（${runtime.protocol}）`,
      `状态：${stateLabel}`,
      `权限模式：${permLabel}`,
      `模型：${modelLabel}${effortSuffix}`,
      `支持能力：${capsLabel}`,
    ].join('\n')

    return {
      outcome: 'executed',
      commandName: 'status',
      message,
    }
  }

  private async executeModelCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
    args: string,
  ): Promise<SlashCommandExecuteResult> {
    const summary = runtime.getSessionSummary
      ? await runtime.getSessionSummary(sessionId)
      : undefined

    if (!args) {
      const modelDisplay = summary?.model
        ? summary.provider && !summary.provider.startsWith('acp:')
          ? `${summary.provider}/${summary.model}`
          : summary.model
        : '未设置'
      const effortDisplay = summary?.effort ? `，推理强度：${summary.effort}` : ''
      return {
        outcome: 'executed',
        commandName: 'model',
        message: `当前模型：${modelDisplay}${effortDisplay}（用法：/model [provider/]model [effort]）`,
      }
    }

    if (summary?.archived) {
      throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再切换模型')
    }
    if (summary?.origin === 'subagent') {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持切换模型')
    }

    const tokens = args.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) {
      return {
        outcome: 'error',
        commandName: 'model',
        message: '用法：/model [provider/]model [effort]',
      }
    }

    let provider: string | undefined
    let model: string | undefined
    let reasoningEffort: string | undefined

    if (tokens.length === 1 && KNOWN_REASONING_EFFORTS.has(tokens[0]!.toLowerCase())) {
      reasoningEffort = tokens[0]!.toLowerCase()
    } else {
      const modelToken = tokens[0]!
      if (runtime.protocol === 'acp') {
        const enginePrefix = summary?.engineId ? `${summary.engineId}/` : undefined
        if (enginePrefix && modelToken.startsWith(enginePrefix) && modelToken.length > enginePrefix.length) {
          model = modelToken.slice(enginePrefix.length)
        } else {
          model = modelToken
        }
      } else {
        const slashIdx = modelToken.indexOf('/')
        if (slashIdx > 0 && slashIdx < modelToken.length - 1) {
          provider = modelToken.slice(0, slashIdx)
          model = modelToken.slice(slashIdx + 1)
        } else {
          model = modelToken
        }
      }
      if (tokens.length >= 2) {
        reasoningEffort = tokens[1]!.toLowerCase()
      }
    }

    const res = await runtime.setConfig({
      sessionId,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    })

    const patchProvider =
      res.provider && !res.provider.startsWith('acp:') ? res.provider : undefined
    const patch: SlashCommandStatePatch = {
      ...(patchProvider ? { provider: patchProvider } : {}),
      ...(res.model ? { model: res.model } : {}),
      ...(res.reasoningEffort ? { reasoningEffort: res.reasoningEffort } : {}),
    }
    const modelLabel = res.model
      ? res.provider && !res.provider.startsWith('acp:')
        ? `${res.provider}/${res.model}`
        : res.model
      : '当前模型'
    const effortText = res.reasoningEffort ? `（推理强度：${res.reasoningEffort}）` : ''

    return {
      outcome: 'executed',
      commandName: 'model',
      message: `已切换模型为 ${modelLabel}${effortText}`,
      ...(Object.keys(patch).length > 0 ? { statePatch: patch } : {}),
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP Fetch Handler
// ---------------------------------------------------------------------------

export const MAX_HOST_RUNTIME_BODY_BYTES = 20 * 1024 * 1024

function parsePromptAttachments(raw: unknown): MetisPromptAttachment[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid attachments: must be an array')
  }
  if (raw.length > MAX_PROMPT_ATTACHMENTS) {
    throw new HostRuntimeError(
      400,
      'BAD_REQUEST',
      `Too many attachments (max ${MAX_PROMPT_ATTACHMENTS})`,
    )
  }
  const out: MetisPromptAttachment[] = []
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid attachment entry')
    }
    if (item.type === 'image') {
      const mediaType = optStr(item.mediaType)?.toLowerCase()
      const data = typeof item.data === 'string' && item.data.length > 0 ? item.data : undefined
      if (!mediaType || !ALLOWED_PROMPT_IMAGE_MEDIA_TYPES.has(mediaType)) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'Image attachment requires a supported mediaType (image/png, image/jpeg, image/webp, image/gif)',
        )
      }
      if (
        !data ||
        data.length > MAX_PROMPT_ATTACHMENT_BYTES ||
        !isValidBase64Payload(data) ||
        decodedBase64ByteLength(data) === 0 ||
        decodedBase64ByteLength(data) > MAX_PROMPT_ATTACHMENT_BYTES
      ) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'Image attachment requires valid base64 data within size limit',
        )
      }
      const name = optStr(item.name)
      out.push({
        type: 'image',
        mediaType,
        data,
        ...(name ? { name } : {}),
      })
    } else if (item.type === 'file') {
      const receiptId = optStr(item.receiptId)
      const name = optStr(item.name)
      const mediaType = optStr(item.mediaType)
      const data = typeof item.data === 'string' && item.data.length > 0 ? item.data : undefined
      if (!receiptId && !data) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'File attachment requires receiptId or data',
        )
      }
      if (
        data !== undefined &&
        (data.length > MAX_PROMPT_ATTACHMENT_BYTES ||
          !isValidBase64Payload(data) ||
          decodedBase64ByteLength(data) > MAX_PROMPT_ATTACHMENT_BYTES)
      ) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'File attachment data must be valid base64 within size limit',
        )
      }
      out.push({
        type: 'file',
        ...(receiptId ? { receiptId } : {}),
        ...(name ? { name } : {}),
        ...(mediaType ? { mediaType } : {}),
        ...(data ? { data } : {}),
      })
    } else {
      throw new HostRuntimeError(400, 'BAD_REQUEST', 'Unsupported attachment type')
    }
  }
  return out.length > 0 ? out : undefined
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function parseOptionalNonNegInt(raw: string | null): number | undefined {
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/u.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined
  return parsed
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declaredLen = request.headers.get('content-length')
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new HostRuntimeError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
    }
  }

  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new HostRuntimeError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
    }
    return new TextDecoder().decode(buf)
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new HostRuntimeError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }

  return Buffer.concat(chunks).toString('utf8')
}

async function readJsonObject(
  request: Request,
  options?: { readonly allowEmpty?: boolean },
): Promise<Record<string, unknown>> {
  const rawText = await readBoundedText(request, MAX_HOST_RUNTIME_BODY_BYTES)
  if (options?.allowEmpty && rawText.trim().length === 0) {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid JSON body')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HostRuntimeError(400, 'BAD_REQUEST', 'JSON body must be an object')
  }
  return parsed as Record<string, unknown>
}

function mapErrorToResponse(err: unknown): Response {
  if (err instanceof HostRuntimeError) {
    return jsonResponse({ ok: false, code: err.code, error: err.message }, err.status)
  }
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>
    const message =
      err instanceof Error
        ? err.message
        : typeof rec.message === 'string'
          ? rec.message
          : String(err)
    const status = typeof rec.status === 'number' ? rec.status : undefined
    const code = rec.code

    if (status !== undefined && typeof code === 'string') {
      return jsonResponse({ ok: false, code, error: message }, status)
    }
    if (code === -32002 || code === 'session/not-found') {
      return jsonResponse({ ok: false, code: 'SESSION_NOT_FOUND', error: message }, 404)
    }
    if (code === -32602) {
      return jsonResponse({ ok: false, code: 'BAD_REQUEST', error: message }, 400)
    }
    if (
      code === 'session/agent-busy' ||
      code === 'session/writer-held' ||
      code === 'workspace/session-active'
    ) {
      return jsonResponse({ ok: false, code: 'SESSION_BUSY', error: message }, 409)
    }
    return jsonResponse({ ok: false, code: 'INTERNAL_ERROR', error: message }, 500)
  }
  return jsonResponse({ ok: false, code: 'INTERNAL_ERROR', error: String(err) }, 500)
}

export function createHostRuntimeFetchHandler(
  hostRuntime: MetisHostRuntime,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const pathname = url.pathname
    const method = request.method.toUpperCase()

    try {
      if (pathname === METIS_RUNTIME_ROUTES.engines && method === 'GET') {
        const result = await hostRuntime.listEngines()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.quotas && method === 'GET') {
        const result = hostRuntime.getQuotas()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.quotas && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        const sourceKey = optStr(body.sourceKey)
        let mode: HostQuotaRefreshRequest['mode']
        if (body.mode !== undefined) {
          if (body.mode !== 'manual' && body.mode !== 'auto') {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid mode (manual | auto)',
              },
              400,
            )
          }
          mode = body.mode
        }
        const result = await hostRuntime.refreshQuotas({
          ...(sourceKey ? { sourceKey } : {}),
          ...(mode ? { mode } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.commands && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        const provider = optStr(url.searchParams.get('provider'))
        const cwd = optStr(url.searchParams.get('cwd'))
        const commands = await hostRuntime.listCommands({
          ...(sessionId ? { sessionId } : {}),
          ...(provider ? { provider } : {}),
          ...(cwd ? { cwd } : {}),
        })
        const payload: SlashCommandListResponse = { commands }
        return jsonResponse(payload)
      }

      if (pathname === METIS_RUNTIME_ROUTES.commandExecute && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const line =
          typeof body.line === 'string' && body.line.trim().length > 0 ? body.line : undefined
        if (!sessionId || !line) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required fields: sessionId and line',
            },
            400,
          )
        }
        const result = await hostRuntime.executeCommand({ sessionId, line }, request.signal)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessions && method === 'GET') {
        const result = await hostRuntime.listSessions()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessions && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        let permissionMode: HostPermissionMode | undefined
        if (body.permissionMode !== undefined) {
          const parsedMode = parseHostPermissionMode(body.permissionMode)
          if (!parsedMode) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: `Invalid permissionMode (${HOST_PERMISSION_MODES.join(' | ')})`,
              },
              400,
            )
          }
          permissionMode = parsedMode
        }
        const provider = optStr(body.provider)
        const cwd = optStr(body.cwd)
        const workspaceId = optStr(body.workspaceId)
        const sessionId = optStr(body.sessionId)
        const agentPreset = optStr(body.agentPreset)
        const model = optStr(body.model)
        const reasoningEffort = optStr(body.reasoningEffort)

        const result = await hostRuntime.createSession({
          ...(provider ? { provider } : {}),
          ...(cwd ? { cwd } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(agentPreset ? { agentPreset } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionPrompt && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const rawText = typeof body.text === 'string' ? body.text : ''
        const hasText = rawText.trim().length > 0
        const attachments = parsePromptAttachments(body.attachments)
        const hasAttachments = attachments !== undefined && attachments.length > 0
        if (!sessionId || (!hasText && !hasAttachments)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required fields: sessionId and text (or attachments)',
            },
            400,
          )
        }
        let deliveryMode: HostSessionPromptRequest['mode']
        if (body.mode !== undefined) {
          const parsed = parseHostPromptDeliveryMode(body.mode)
          if (!parsed) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid mode (send | queue | steer)',
              },
              400,
            )
          }
          deliveryMode = parsed
        }
        const requestId = optStr(body.requestId)
        const subagentMode = optStr(body.subagentMode)
        const clientTimeZone = optStr(body.clientTimeZone)
        const result = await hostRuntime.sendPrompt(
          {
            sessionId,
            text: rawText,
            ...(hasAttachments ? { attachments } : {}),
            ...(deliveryMode ? { mode: deliveryMode } : {}),
            ...(requestId ? { requestId } : {}),
            ...(typeof body.isSubagent === 'boolean' ? { isSubagent: body.isSubagent } : {}),
            ...(subagentMode ? { subagentMode } : {}),
            ...(clientTimeZone ? { clientTimeZone } : {}),
          },
          request.signal,
        )
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionCancel && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const result = await hostRuntime.cancelSession({
          sessionId,
          ...(typeof body.isSubagent === 'boolean' ? { isSubagent: body.isSubagent } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionConfig && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const provider = optStr(body.provider)
        const model = optStr(body.model)
        const reasoningEffort = optStr(body.reasoningEffort)
        const configId = optStr(body.configId)
        const value: string | boolean | undefined =
          typeof body.value === 'boolean' ? body.value : optStr(body.value)
        if (!model && !reasoningEffort && !(configId && value !== undefined)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing config update fields: model, reasoningEffort, or configId + value',
            },
            400,
          )
        }
        const result = await hostRuntime.setSessionConfig({
          sessionId,
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(configId ? { configId } : {}),
          ...(value !== undefined ? { value } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionPermissionMode && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const mode = parseHostPermissionMode(body.mode)
        if (!sessionId || !mode) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: `Missing or invalid fields: sessionId and mode (${HOST_PERMISSION_MODES.join(' | ')})`,
            },
            400,
          )
        }
        const result = await hostRuntime.setPermissionMode({ sessionId, mode }, request.signal)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionQuestion && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const requestId = optStr(body.requestId)
        if (!sessionId || !requestId) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required fields: sessionId and requestId',
            },
            400,
          )
        }
        let action: MetisElicitationAction | undefined
        if (body.action !== undefined) {
          const parsedAction = parseMetisElicitationAction(body.action)
          if (!parsedAction) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid action (accept | decline | cancel)',
              },
              400,
            )
          }
          action = parsedAction
        }
        if (body.content !== undefined && !isRecord(body.content)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Invalid content: must be an object',
            },
            400,
          )
        }
        if (body.answers !== undefined && !isRecord(body.answers)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Invalid answers: must be an object',
            },
            400,
          )
        }
        const content = isRecord(body.content) ? body.content : undefined
        const answers = isRecord(body.answers) ? body.answers : undefined
        if (!action && !content && !answers) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing action, content, or answers',
            },
            400,
          )
        }
        const result = await hostRuntime.replyQuestion({
          sessionId,
          requestId,
          ...(action ? { action } : {}),
          ...(content ? { content } : {}),
          ...(answers ? { answers } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionArchive && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const result = await hostRuntime.archiveSession({
          sessionId,
          ...(typeof body.stopActivity === 'boolean' ? { stopActivity: body.stopActivity } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionRestore && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const result = await hostRuntime.restoreSession({ sessionId })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionDelete && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const result = await hostRuntime.deleteSession({
          sessionId,
          ...(typeof body.force === 'boolean' ? { force: body.force } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionEvents && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required query param: sessionId' },
            400,
          )
        }
        const sinceSeq = parseOptionalNonNegInt(
          url.searchParams.get('sinceSeq') ?? url.searchParams.get('afterSeq'),
        )
        const rawLimit = parseOptionalNonNegInt(url.searchParams.get('limit'))
        const limit = rawLimit !== undefined && rawLimit > 0 ? rawLimit : undefined
        const result = await hostRuntime.getSessionEvents({
          sessionId,
          ...(sinceSeq !== undefined ? { sinceSeq } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
        return jsonResponse(result)
      }

      return jsonResponse({ ok: false, code: 'NOT_FOUND', error: 'Not found' }, 404)
    } catch (err) {
      return mapErrorToResponse(err)
    }
  }
}
