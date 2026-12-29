import {
  DEFAULT_HOST_RUNTIME_CAPABILITIES,
  METIS_ON_ASK_POLICIES,
  METIS_RUNTIME_ROUTES,
  formatMetisInlineContextPart,
  isValidMetisCapabilityId,
  isValidRoleId,
  normalizeHostDefaultModelSelection,
  parseFastModelConfig,
  parseFastModelConfigUpdateRequest,
  parseFastModelTier,
  parseFastSlotsRequest,
  parseFastSlotsResponse,
  parseHostAuthTerminalState,
  parseHostDefaultModelUpdateRequest,
  parseHostEngineAuthState,
  parseHostEngineProtocol,
  parseHostMcpTransport,
  parseHostPermissionDecision,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseHostSessionConfigOptionType,
  parseHostSessionState,
  parseHostSessionSubagentSource,
  parseHostWorkContextDeliveryMode,
  parseWorkExecutionContextKind,
  parseMetisCommandCategory,
  parseMetisCompactionStatus,
  parseMetisElicitationAction,
  parseMetisEnvSettings,
  parseMetisEnvShellSource,
  parseMetisGlobalPermissionBaseline,
  parseMetisMcpSemanticKind,
  parseMetisNoticeSeverity,
  parseMetisOnAskPolicy,
  parseMetisPlanEntryPriority,
  parseMetisPlanEntryStatus,
  parseMetisPromptContentParts,
  parseMetisQuestionMode,
  parseMetisRoleOverridePatch,
  parseMetisRoleSpec,
  parseMetisSessionArtifactKind,
  parseMetisSessionArtifactSource,
  parseMetisSessionGrant,
  parseMetisShellDialect,
  parseMetisToolKind,
  parseMetisToolViewPayload,
  parseMetisUpdateEnvSettingsRequest,
  parseQuotaErrorCode,
  parseQuotaMeterStatus,
  parseQuotaPoolState,
  parseQuotaSnapshotStatus,
  parseQuotaSourceKind,
  sanitizeExternalElicitationUrl,
  type FastModelConfigDto,
  type FastModelConfigResponse,
  type FastModelConfigUpdateRequest,
  type FastModelSlotStatusDto,
  type FastSlotsRequest,
  type FastSlotsResponse,
  type HostAuthTerminalCancelRequest,
  type HostAuthTerminalPollQuery,
  type HostAuthTerminalResponse,
  type HostAuthTerminalSnapshot,
  type HostAuthTerminalWriteRequest,
  type HostCreateSessionRequest,
  type HostCreateSessionResponse,
  type HostDefaultModelResponse,
  type HostDefaultModelSelection,
  type HostDefaultModelUpdateRequest,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
  type HostEngineAuthAccount,
  type HostEngineAuthMethod,
  type HostEngineAuthStatus,
  type HostEngineAuthStatusQuery,
  type HostEngineAuthStatusResponse,
  type HostEngineAuthenticateRequest,
  type HostEngineAuthenticateResponse,
  type HostEngineLogoutRequest,
  type HostEngineLogoutResponse,
  type HostEngineMcpBudgetState,
  type HostEngineMcpDefaultsRequest,
  type HostEngineMcpDefaultsResponse,
  type HostEngineProtocol,
  type HostEnginesListResponse,
  type HostMcpCatalogResponse,
  type HostMcpServerSummary,
  type HostPendingPermissionSummary,
  type HostPendingQuestion,
  type HostQueuedMessageItem,
  type HostQuotaRefreshRequest,
  type HostQuotasResponse,
  type HostRespondPermissionRequest,
  type HostRespondPermissionResponse,
  type HostRuntimeCapabilities,
  type HostRuntimeEngineDescriptor,
  type HostSessionArchiveRequest,
  type HostSessionArtifactReadQuery,
  type HostSessionArtifactReadResponse,
  type HostSessionArtifactsQuery,
  type HostSessionArtifactsResponse,
  type HostSessionAttachmentRequest,
  type HostSessionAttachmentResponse,
  type HostSessionCancelRequest,
  type HostSessionCancelResponse,
  type HostSessionConfigChoice,
  type HostSessionConfigOption,
  type HostSessionConfigOptionType,
  type HostSessionConfigRequest,
  type HostSessionConfigResponse,
  type HostSessionDeleteRequest,
  type HostSessionEventsEngineSummary,
  type HostSessionEventsQuery,
  type HostSessionEventsResponse,
  type HostSessionForkRequest,
  type HostSessionForkResponse,
  type HostSessionMutationResponse,
  type HostSessionOrigin,
  type HostSessionPromptRequest,
  type HostSessionPromptResponse,
  type HostSessionQueueUpdateRequest,
  type HostSessionQueueUpdateResponse,
  type HostSessionQuestionReplyRequest,
  type HostSessionQuestionReplyResponse,
  type HostSessionRestoreRequest,
  type HostSessionRewindRequest,
  type HostSessionWorkContextMeta,
  type HostSessionRewindResponse,
  type HostSessionSubagentMode,
  type HostSessionSummary,
  type HostSessionTelemetrySummary,
  type HostSessionUsageSummary,
  type HostSessionsListQuery,
  type HostSessionsListResponse,
  type HostSetPermissionModeRequest,
  type HostSetPermissionModeResponse,
  type HostSubagentChildSummary,
  type HostSubagentTimingSummary,
  type MetisEnvDirenvStatus,
  type MetisEnvSettings,
  type MetisEnvSettingsResponse,
  type MetisEnvShellStatus,
  type MetisGlobalPermissionBaseline,
  type MetisMessageAttachment,
  type MetisOnAskPolicy,
  type MetisPermissionRequestOption,
  type MetisPlanEntry,
  type MetisPlanSnapshot,
  type MetisPromptContentPart,
  type MetisRoleOverridePatch,
  type MetisRoleSpec,
  type MetisSessionArtifact,
  type MetisSessionArtifactContent,
  type MetisSessionEvent,
  type MetisSessionEventBase,
  type MetisSessionGrant,
  type MetisToolDiffPreview,
  type MetisToolLocation,
  type MetisToolViewPayload,
  type MetisTurnTelemetry,
  type MetisUpdateEnvSettingsRequest,
  type ProviderQuotaSnapshot,
  type QuotaCreditsSummary,
  type QuotaMeter,
  type QuotaPool,
  type RuntimeSkillAuditRequest,
  type RuntimeSkillAuditResponse,
  type RuntimeSkillCheckUpdatesRequest,
  type RuntimeSkillCheckUpdatesResponse,
  type RuntimeSkillDeleteResponse,
  type RuntimeSkillDiscoverLocalRequest,
  type RuntimeSkillDiscoverLocalResponse,
  type RuntimeSkillGetResponse,
  type RuntimeSkillInstallApplyRequest,
  type RuntimeSkillInstallApplyResponse,
  type RuntimeSkillInstallPreviewRequest,
  type RuntimeSkillInstallPreviewResponse,
  type RuntimeSkillMutateRequest,
  type RuntimeSkillMutateResponse,
  type RuntimeSkillsListResponse,
  type RuntimeSkillUpdateApplyRequest,
  type RuntimeSkillUpdateApplyResponse,
  type RuntimeSkillUpdatePreviewRequest,
  type RuntimeSkillUpdatePreviewResponse,
  type SlashCommandDescriptor,
  type SlashCommandExecuteRequest,
  type SlashCommandExecuteResult,
  type SlashCommandExecutionKind,
  type SlashCommandListQuery,
  type SlashCommandListResponse,
  type SlashCommandOutcome,
  type SlashCommandSource,
  type SlashCommandStatePatch,
} from '@metis/protocol'

export {
  formatMetisInlineContextPart,
  parseMetisPromptContentParts,
  parseMetisToolViewPayload,
  type MetisPromptContentPart,
  type MetisToolViewPayload,
}

export interface RuntimeJsonTransport {
  fetchJson(path: string, init?: RequestInit): Promise<unknown>
}

export interface RuntimeRequestOptions {
  readonly signal?: AbortSignal
}

export interface MetisRuntimeClient {
  listEngines(): Promise<HostEnginesListResponse>
  getQuotas(): Promise<HostQuotasResponse>
  refreshQuotas(req?: HostQuotaRefreshRequest): Promise<HostQuotasResponse>
  getMcpCatalog(): Promise<HostMcpCatalogResponse>
  setEngineMcpDefaults(req: HostEngineMcpDefaultsRequest): Promise<HostEngineMcpDefaultsResponse>
  listRoles(): Promise<{ roles: MetisRoleSpec[] }>
  getRole(id: string): Promise<{ role: MetisRoleSpec; markdown: string }>
  saveRole(input: {
    readonly spec?: MetisRoleSpec
    readonly markdown?: string
    readonly patch?: MetisRoleOverridePatch
  }): Promise<{ role: MetisRoleSpec; markdown: string }>
  deleteRole(id: string): Promise<{ deleted: true; id: string; revertedToBuiltin: boolean }>
  listSkills(query?: {
    readonly cwd?: string
    readonly roleId?: string
    readonly includeDisabled?: boolean
  }): Promise<RuntimeSkillsListResponse>
  getSkill(query: {
    readonly name: string
    readonly cwd?: string
  }): Promise<RuntimeSkillGetResponse>
  mutateSkill(req: RuntimeSkillMutateRequest): Promise<RuntimeSkillMutateResponse>
  deleteSkill(query: {
    readonly name: string
    readonly cwd?: string
  }): Promise<RuntimeSkillDeleteResponse>
  previewInstallSkill(
    req: RuntimeSkillInstallPreviewRequest,
  ): Promise<RuntimeSkillInstallPreviewResponse>
  applyInstallSkill(
    req: RuntimeSkillInstallApplyRequest,
  ): Promise<RuntimeSkillInstallApplyResponse>
  checkSkillUpdates(
    req?: RuntimeSkillCheckUpdatesRequest,
  ): Promise<RuntimeSkillCheckUpdatesResponse>
  previewSkillUpdate(
    req: RuntimeSkillUpdatePreviewRequest,
  ): Promise<RuntimeSkillUpdatePreviewResponse>
  applySkillUpdate(
    req: RuntimeSkillUpdateApplyRequest,
  ): Promise<RuntimeSkillUpdateApplyResponse>
  discoverLocalSkills(
    req?: RuntimeSkillDiscoverLocalRequest,
  ): Promise<RuntimeSkillDiscoverLocalResponse>
  auditSkill(req: RuntimeSkillAuditRequest): Promise<RuntimeSkillAuditResponse>
  getPermissionsBaseline(): Promise<{ baseline: MetisGlobalPermissionBaseline }>
  savePermissionsBaseline(
    baseline: MetisGlobalPermissionBaseline,
  ): Promise<{ baseline: MetisGlobalPermissionBaseline }>
  getEnvSettings(options?: { readonly cwd?: string }): Promise<MetisEnvSettingsResponse>
  saveEnvSettings(
    patch: MetisUpdateEnvSettingsRequest,
    options?: { readonly cwd?: string },
  ): Promise<MetisEnvSettingsResponse>
  getDefaultModelConfig(): Promise<HostDefaultModelResponse>
  saveDefaultModelConfig(req: HostDefaultModelUpdateRequest): Promise<HostDefaultModelResponse>
  getFastModelConfig(): Promise<FastModelConfigResponse>
  saveFastModelConfig(config: FastModelConfigUpdateRequest): Promise<FastModelConfigResponse>
  suggestFastSlots(
    req: FastSlotsRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<FastSlotsResponse>
  listSessionGrants(
    sessionId: string,
  ): Promise<{ sessionId: string; grants: MetisSessionGrant[] }>
  addSessionGrant(
    sessionId: string,
    grant: Omit<MetisSessionGrant, 'id' | 'createdAt'> & {
      readonly id?: string
      readonly createdAt?: string
    },
  ): Promise<{ sessionId: string; grant: MetisSessionGrant; grants: MetisSessionGrant[] }>
  revokeSessionGrant(
    sessionId: string,
    grantId?: string,
  ): Promise<{ sessionId: string; revoked: boolean; grants: MetisSessionGrant[] }>
  getEngineAuthStatus(query: HostEngineAuthStatusQuery): Promise<HostEngineAuthStatusResponse>
  authenticateEngine(req: HostEngineAuthenticateRequest): Promise<HostEngineAuthenticateResponse>
  logoutEngine(req: HostEngineLogoutRequest): Promise<HostEngineLogoutResponse>
  pollAuthTerminal(query: HostAuthTerminalPollQuery): Promise<HostAuthTerminalResponse>
  writeAuthTerminal(req: HostAuthTerminalWriteRequest): Promise<HostAuthTerminalResponse>
  cancelAuthTerminal(req: HostAuthTerminalCancelRequest): Promise<HostAuthTerminalResponse>
  listCommands(query?: SlashCommandListQuery): Promise<SlashCommandListResponse>
  executeCommand(req: SlashCommandExecuteRequest): Promise<SlashCommandExecuteResult>
  listSessions(
    query?: HostSessionsListQuery,
    options?: RuntimeRequestOptions,
  ): Promise<HostSessionsListResponse>
  createSession(req?: HostCreateSessionRequest): Promise<HostCreateSessionResponse>
  sendPrompt(req: HostSessionPromptRequest): Promise<HostSessionPromptResponse>
  updateSessionQueue(req: HostSessionQueueUpdateRequest): Promise<HostSessionQueueUpdateResponse>
  cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse>
  setSessionConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse>
  setPermissionMode(req: HostSetPermissionModeRequest): Promise<HostSetPermissionModeResponse>
  respondPermission(req: HostRespondPermissionRequest): Promise<HostRespondPermissionResponse>
  replyQuestion(req: HostSessionQuestionReplyRequest): Promise<HostSessionQuestionReplyResponse>
  getSessionAttachment(req: HostSessionAttachmentRequest): Promise<HostSessionAttachmentResponse>
  archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse>
  restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse>
  deleteSession(req: HostSessionDeleteRequest): Promise<HostSessionMutationResponse>
  forkSession(req: HostSessionForkRequest): Promise<HostSessionForkResponse>
  rewindSession(req: HostSessionRewindRequest): Promise<HostSessionRewindResponse>
  getSessionEvents(
    query: HostSessionEventsQuery,
    options?: { readonly signal?: AbortSignal },
  ): Promise<HostSessionEventsResponse>
  listSessionArtifacts(sessionId: string): Promise<HostSessionArtifactsResponse>
  readSessionArtifact(
    query: HostSessionArtifactReadQuery,
  ): Promise<HostSessionArtifactReadResponse>
}

const SLASH_COMMAND_SOURCES: ReadonlySet<string> = new Set<SlashCommandSource>([
  'metis',
  'engine',
  'skill',
])

const SLASH_COMMAND_EXECUTION_KINDS: ReadonlySet<string> = new Set<SlashCommandExecutionKind>([
  'action',
  'prompt',
])

const SLASH_COMMAND_OUTCOMES: ReadonlySet<string> = new Set<SlashCommandOutcome>([
  'executed',
  'dispatched',
  'unmatched',
  'error',
])

const SESSION_ORIGINS: ReadonlySet<string> = new Set<HostSessionOrigin>([
  'user',
  'subagent',
  'sidecar',
])

const SESSION_SUBAGENT_MODES: ReadonlySet<string> = new Set<HostSessionSubagentMode>([
  'one-shot',
  'continuable',
  'external',
  'unknown',
])

const TOOL_CALL_STATUSES: ReadonlySet<string> = new Set(['running', 'done', 'error'])

const PERMISSION_RISKS: ReadonlySet<string> = new Set(['low', 'medium', 'high'])

const COMMAND_RECEIPT_STATUSES: ReadonlySet<string> = new Set(['running', 'success', 'error'])

const QUESTION_RESOLVED_STATUSES: ReadonlySet<string> = new Set([
  'resolved',
  'cancelled',
  'declined',
  'completed',
])

const QUESTION_SOURCES: ReadonlySet<string> = new Set(['dsh', 'acp'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function safeHttpsUrl(value: unknown): string | undefined {
  const raw = nonEmptyString(value)
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' ? raw : undefined
  } catch {
    return undefined
  }
}

function safeExternalActionUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const checked = sanitizeExternalElicitationUrl(value)
  return checked.safe ? checked.url : undefined
}

function normalizeTurnTelemetry(raw: unknown): MetisTurnTelemetry | undefined {
  if (!isRecord(raw)) return undefined
  const tokPerSec = finiteNumber(raw.tokPerSec)
  const ttftMs = finiteNumber(raw.ttftMs)
  const llmMs = finiteNumber(raw.llmMs)
  const toolMs = finiteNumber(raw.toolMs)
  const totalMs = finiteNumber(raw.totalMs)
  const outputTokens = finiteNumber(raw.outputTokens)
  const thinkingMs = finiteNumber(raw.thinkingMs)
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

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function positiveInt(value: unknown): number | undefined {
  const n = nonNegativeInt(value)
  return n !== undefined && n > 0 ? n : undefined
}

function normalizeQueuedMessagesList(raw: unknown): HostQueuedMessageItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: HostQueuedMessageItem[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = nonEmptyString(item.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const queue = item.queue === 'next-step' ? 'next-step' : 'next-turn'
    const text = typeof item.text === 'string' ? item.text : ''
    const createdAt = finiteNumber(item.createdAt) ?? 0
    out.push({ id, queue, text, createdAt })
  }
  return out
}

function normalizeUniqueStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const value = nonEmptyString(item)
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

function normalizeCommandName(value: unknown): string | undefined {
  const raw = nonEmptyString(value)
  if (!raw) return undefined
  const stripped = raw.replace(/^\/+/, '').trim()
  return stripped.length > 0 ? stripped : undefined
}

function requireSessionId(sessionId: unknown, operation: string): string {
  const normalized = nonEmptyString(sessionId)
  if (!normalized) {
    throw new Error(`metis-client: ${operation} requires a non-empty sessionId`)
  }
  return normalized
}

function requireEngineId(engineId: unknown, operation: string): string {
  const normalized = nonEmptyString(engineId)
  if (!normalized) {
    throw new Error(`metis-client: ${operation} requires a non-empty engineId`)
  }
  return normalized
}

function requireLoginSessionId(loginSessionId: unknown, operation: string): string {
  const normalized = nonEmptyString(loginSessionId)
  if (!normalized) {
    throw new Error(`metis-client: ${operation} requires a non-empty loginSessionId`)
  }
  return normalized
}

function requireRoleId(id: unknown, operation: string): string {
  if (typeof id !== 'string' || !isValidRoleId(id)) {
    throw new Error(`metis-client: ${operation} requires a valid role id`)
  }
  return id
}

function assertNotErrorResponse(raw: unknown, operation: string): void {
  if (isRecord(raw) && raw.ok === false) {
    const detail = nonEmptyString(raw.error) ?? nonEmptyString(raw.message)
    throw new Error(
      detail
        ? `metis-client: ${operation} failed: ${detail}`
        : `metis-client: ${operation} failed`,
    )
  }
}

function jsonPostInit(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

function jsonPutInit(body: unknown): RequestInit {
  return {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

function normalizeSessionGrantsList(raw: unknown): MetisSessionGrant[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: MetisSessionGrant[] = []
  for (const item of raw) {
    try {
      out.push(parseMetisSessionGrant(item))
    } catch {
      // Ignore malformed grant entries embedded in session summaries
    }
  }
  return out
}

function parseStrictRoleSpec(raw: unknown, operation: string): MetisRoleSpec {
  try {
    return parseMetisRoleSpec(raw)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`metis-client: ${operation} invalid role spec: ${detail}`)
  }
}

function parseStrictRoleDetailResponse(
  raw: unknown,
  operation: string,
): { role: MetisRoleSpec; markdown: string } {
  assertNotErrorResponse(raw, operation)
  if (!isRecord(raw)) {
    throw new Error(`metis-client: ${operation} response must be an object`)
  }
  if (raw.role === undefined) {
    throw new Error(`metis-client: ${operation} response missing role`)
  }
  if (typeof raw.markdown !== 'string') {
    throw new Error(`metis-client: ${operation} response missing markdown string`)
  }
  const role = parseStrictRoleSpec(raw.role, operation)
  return { role, markdown: raw.markdown }
}

function parseStrictPermissionsBaseline(
  raw: unknown,
  operation: string,
): MetisGlobalPermissionBaseline {
  try {
    return parseMetisGlobalPermissionBaseline(raw)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`metis-client: ${operation} invalid permissions baseline: ${detail}`)
  }
}

function parseStrictPermissionsBaselineResponse(
  raw: unknown,
  operation: string,
): { baseline: MetisGlobalPermissionBaseline } {
  assertNotErrorResponse(raw, operation)
  if (!isRecord(raw) || raw.baseline === undefined) {
    throw new Error(`metis-client: ${operation} response missing baseline`)
  }
  return { baseline: parseStrictPermissionsBaseline(raw.baseline, operation) }
}

function parseStrictEnvSettingsResponse(
  raw: unknown,
  operation: string,
): MetisEnvSettingsResponse {
  assertNotErrorResponse(raw, operation)
  if (!isRecord(raw)) {
    throw new Error(`metis-client: ${operation} response must be an object`)
  }
  if (raw.settings === undefined) {
    throw new Error(`metis-client: ${operation} response missing settings`)
  }
  let settings: MetisEnvSettings
  try {
    settings = parseMetisEnvSettings(raw.settings)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`metis-client: ${operation} invalid settings: ${detail}`)
  }

  if (!isRecord(raw.shell)) {
    throw new Error(`metis-client: ${operation} response missing shell status`)
  }
  const configured = nonEmptyString(raw.shell.configured)
  if (!configured) {
    throw new Error(`metis-client: ${operation} response missing shell.configured`)
  }
  const resolved = nonEmptyString(raw.shell.resolved)
  if (!resolved) {
    throw new Error(`metis-client: ${operation} response missing shell.resolved`)
  }
  const dialect = parseMetisShellDialect(raw.shell.dialect)
  if (!dialect) {
    throw new Error(`metis-client: ${operation} response has invalid shell.dialect`)
  }
  const source = parseMetisEnvShellSource(raw.shell.source)
  if (!source) {
    throw new Error(`metis-client: ${operation} response has invalid shell.source`)
  }
  const shell: MetisEnvShellStatus = {
    configured,
    resolved,
    dialect,
    source,
  }

  if (!isRecord(raw.direnv)) {
    throw new Error(`metis-client: ${operation} response missing direnv status`)
  }
  if (typeof raw.direnv.available !== 'boolean') {
    throw new Error(`metis-client: ${operation} response missing direnv.available boolean`)
  }
  const mode = raw.direnv.mode
  if (mode !== 'auto' && typeof mode !== 'boolean') {
    throw new Error(`metis-client: ${operation} response has invalid direnv.mode`)
  }
  const binaryPath = nonEmptyString(raw.direnv.binaryPath)
  const version = nonEmptyString(raw.direnv.version)
  const activeForCwd =
    typeof raw.direnv.activeForCwd === 'boolean' ? raw.direnv.activeForCwd : undefined
  const blockedForCwd =
    typeof raw.direnv.blockedForCwd === 'boolean' ? raw.direnv.blockedForCwd : undefined
  const envrcPath = nonEmptyString(raw.direnv.envrcPath)
  const watchedCount = nonNegativeInt(raw.direnv.watchedCount)
  const stale = typeof raw.direnv.stale === 'boolean' ? raw.direnv.stale : undefined
  const error = nonEmptyString(raw.direnv.error)
  const direnv: MetisEnvDirenvStatus = {
    available: raw.direnv.available,
    ...(binaryPath !== undefined ? { binaryPath } : {}),
    ...(version !== undefined ? { version } : {}),
    mode,
    ...(activeForCwd !== undefined ? { activeForCwd } : {}),
    ...(blockedForCwd !== undefined ? { blockedForCwd } : {}),
    ...(envrcPath !== undefined ? { envrcPath } : {}),
    ...(watchedCount !== undefined ? { watchedCount } : {}),
    ...(stale !== undefined ? { stale } : {}),
    ...(error !== undefined ? { error } : {}),
  }

  const cwd = nonEmptyString(raw.cwd)
  return {
    settings,
    shell,
    direnv,
    ...(cwd !== undefined ? { cwd } : {}),
  }
}

function normalizeFastModelSlotStatus(raw: unknown): FastModelSlotStatusDto | undefined {
  if (!isRecord(raw)) return undefined
  const tier = parseFastModelTier(raw.tier)
  if (!tier) return undefined
  const configured = typeof raw.configured === 'boolean' ? raw.configured : false
  const effectiveLabel = nonEmptyString(raw.effectiveLabel)
  const warning = nonEmptyString(raw.warning)
  return {
    tier,
    configured,
    ...(effectiveLabel !== undefined ? { effectiveLabel } : {}),
    ...(warning !== undefined ? { warning } : {}),
  }
}

function parseStrictHostDefaultModelResponse(
  raw: unknown,
  operation: string,
): HostDefaultModelResponse {
  assertNotErrorResponse(raw, operation)
  if (!isRecord(raw)) {
    throw new Error(`metis-client: ${operation} response must be an object`)
  }
  if (!Object.prototype.hasOwnProperty.call(raw, 'defaultModel')) {
    throw new Error(`metis-client: ${operation} response missing defaultModel`)
  }
  let defaultModel: HostDefaultModelSelection | null
  if (raw.defaultModel === null) {
    defaultModel = null
  } else {
    const normalized = normalizeHostDefaultModelSelection(raw.defaultModel)
    if (!normalized) {
      throw new Error(`metis-client: ${operation} response has invalid defaultModel`)
    }
    defaultModel = normalized
  }
  const updatedAtMs = finiteNumber(raw.updatedAtMs)
  const supported = typeof raw.supported === 'boolean' ? raw.supported : undefined
  return {
    ok: true,
    defaultModel,
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    ...(supported !== undefined ? { supported } : {}),
  }
}

function parseStrictFastModelConfigResponse(
  raw: unknown,
  operation: string,
): FastModelConfigResponse {
  assertNotErrorResponse(raw, operation)
  if (!isRecord(raw)) {
    throw new Error(`metis-client: ${operation} response must be an object`)
  }
  if (raw.config === undefined) {
    throw new Error(`metis-client: ${operation} response missing config`)
  }
  let config: FastModelConfigDto
  try {
    config = parseFastModelConfig(raw.config)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`metis-client: ${operation} invalid fast-model config: ${detail}`)
  }

  let status: FastModelConfigResponse['status']
  if (isRecord(raw.status)) {
    const decisionStatus = normalizeFastModelSlotStatus(raw.status.decision)
    const askStatus = normalizeFastModelSlotStatus(raw.status.ask)
    if (decisionStatus && askStatus) {
      status = { decision: decisionStatus, ask: askStatus }
    }
  }

  const availableCredentialRefs = normalizeUniqueStringList(raw.availableCredentialRefs)

  return {
    ok: true,
    config,
    ...(status !== undefined ? { status } : {}),
    ...(availableCredentialRefs !== undefined ? { availableCredentialRefs } : {}),
  }
}

function parseStrictSessionGrant(raw: unknown, operation: string): MetisSessionGrant {
  try {
    return parseMetisSessionGrant(raw)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`metis-client: ${operation} invalid session grant: ${detail}`)
  }
}

function parseStrictSessionGrantsArray(raw: unknown, operation: string): MetisSessionGrant[] {
  if (!Array.isArray(raw)) {
    throw new Error(`metis-client: ${operation} response missing grants array`)
  }
  return raw.map((item, idx) => parseStrictSessionGrant(item, `${operation} grants[${idx}]`))
}

function resolveStrictResponseSessionId(
  raw: Record<string, unknown>,
  fallbackSessionId: string,
  operation: string,
): string {
  if (raw.sessionId === undefined) return fallbackSessionId
  const parsed = nonEmptyString(raw.sessionId)
  if (!parsed) {
    throw new Error(`metis-client: ${operation} response has invalid sessionId`)
  }
  return parsed
}

function normalizeCapabilities(raw: unknown): HostRuntimeCapabilities {
  if (!isRecord(raw)) return { ...DEFAULT_HOST_RUNTIME_CAPABILITIES }
  return {
    supportsQueue: Boolean(raw.supportsQueue),
    supportsSteer: Boolean(raw.supportsSteer),
    supportsFork: Boolean(raw.supportsFork),
    supportsDelete: Boolean(raw.supportsDelete),
    supportsResume: Boolean(raw.supportsResume),
    supportsQuestions: Boolean(raw.supportsQuestions),
    supportsPermissionModes: Boolean(raw.supportsPermissionModes),
    supportsTurnDiff: Boolean(raw.supportsTurnDiff),
    supportsSubagentCancel: Boolean(raw.supportsSubagentCancel),
    supportsCompact: Boolean(raw.supportsCompact),
    ...(typeof raw.imageInput === 'boolean' ? { imageInput: raw.imageInput } : {}),
    ...(typeof raw.fileUpload === 'boolean' ? { fileUpload: raw.fileUpload } : {}),
    ...(typeof raw.supportsRewind === 'boolean' ? { supportsRewind: raw.supportsRewind } : {}),
    ...(typeof raw.supportsCursorFork === 'boolean'
      ? { supportsCursorFork: raw.supportsCursorFork }
      : {}),
    ...(typeof raw.rewindsFiles === 'boolean' ? { rewindsFiles: raw.rewindsFiles } : {}),
    ...(typeof raw.supportsAuthStatus === 'boolean'
      ? { supportsAuthStatus: raw.supportsAuthStatus }
      : {}),
    ...(typeof raw.supportsLogout === 'boolean' ? { supportsLogout: raw.supportsLogout } : {}),
    ...(typeof raw.supportsSessionOptions === 'boolean'
      ? { supportsSessionOptions: raw.supportsSessionOptions }
      : {}),
    ...(typeof raw.supportsAdditionalDirectories === 'boolean'
      ? { supportsAdditionalDirectories: raw.supportsAdditionalDirectories }
      : {}),
    ...(typeof raw.supportsStdioMcp === 'boolean'
      ? { supportsStdioMcp: raw.supportsStdioMcp }
      : {}),
    ...(typeof raw.supportsHttpMcp === 'boolean' ? { supportsHttpMcp: raw.supportsHttpMcp } : {}),
  }
}

function normalizeEngineAuthMethod(value: unknown): HostEngineAuthMethod | undefined {
  if (!isRecord(value)) return undefined
  const id = nonEmptyString(value.id)
  if (!id) return undefined
  const name = nonEmptyString(value.name) ?? id
  const description = nonEmptyString(value.description)
  const type = nonEmptyString(value.type)
  const args = Array.isArray(value.args)
    ? value.args.filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(args !== undefined && args.length > 0 ? { args } : {}),
  }
}

function normalizeEngineAuthAccount(value: unknown): HostEngineAuthAccount | undefined {
  if (!isRecord(value)) return undefined
  const id = nonEmptyString(value.id)
  const email = nonEmptyString(value.email)
  const label = nonEmptyString(value.label) ?? email ?? id
  if (!label) return undefined
  const plan = nonEmptyString(value.plan)
  const active = typeof value.active === 'boolean' ? value.active : undefined
  return {
    ...(id !== undefined ? { id } : {}),
    label,
    ...(email !== undefined ? { email } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(active !== undefined ? { active } : {}),
  }
}

function normalizeEngineAuthStatus(
  raw: unknown,
  fallbackEngineId?: string,
): HostEngineAuthStatus | undefined {
  if (!isRecord(raw)) return undefined
  const engineId = nonEmptyString(raw.engineId) ?? fallbackEngineId
  if (!engineId) return undefined
  const supported = typeof raw.supported === 'boolean' ? raw.supported : true
  const state = parseHostEngineAuthState(raw.state) ?? 'unknown'
  const accounts: HostEngineAuthAccount[] = []
  if (Array.isArray(raw.accounts)) {
    for (const item of raw.accounts) {
      const account = normalizeEngineAuthAccount(item)
      if (account) accounts.push(account)
    }
  }
  const authMethods: HostEngineAuthMethod[] = []
  if (Array.isArray(raw.authMethods)) {
    for (const item of raw.authMethods) {
      const method = normalizeEngineAuthMethod(item)
      if (method) authMethods.push(method)
    }
  }
  const checkedAtMs = finiteNumber(raw.checkedAtMs) ?? 0
  const errorMessage = nonEmptyString(raw.errorMessage)
  return {
    engineId,
    supported,
    state,
    accounts,
    authMethods,
    checkedAtMs,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  }
}

function normalizeAuthTerminalSnapshot(
  raw: unknown,
  fallbackLoginSessionId?: string,
): HostAuthTerminalSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const loginSessionId = nonEmptyString(raw.loginSessionId) ?? fallbackLoginSessionId
  if (!loginSessionId) return undefined
  const engineId = nonEmptyString(raw.engineId) ?? ''
  const methodId = nonEmptyString(raw.methodId) ?? ''
  const state = parseHostAuthTerminalState(raw.state) ?? 'running'
  const output = typeof raw.output === 'string' ? raw.output : ''
  const outputSeq = nonNegativeInt(raw.outputSeq) ?? 0
  const truncated = typeof raw.truncated === 'boolean' ? raw.truncated : undefined
  const exitCode =
    raw.exitCode === null ? null : finiteNumber(raw.exitCode)
  const errorMessage = nonEmptyString(raw.errorMessage)
  const startedAtMs = finiteNumber(raw.startedAtMs) ?? 0
  const updatedAtMs = finiteNumber(raw.updatedAtMs) ?? startedAtMs
  return {
    loginSessionId,
    engineId,
    methodId,
    state,
    output,
    outputSeq,
    ...(truncated !== undefined ? { truncated } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    startedAtMs,
    updatedAtMs,
  }
}

function normalizeAuthTerminalResponse(
  raw: unknown,
  fallbackLoginSessionId: string,
  operation: string,
): HostAuthTerminalResponse {
  assertNotErrorResponse(raw, operation)
  const terminalSession = isRecord(raw)
    ? normalizeAuthTerminalSnapshot(raw.terminalSession, fallbackLoginSessionId)
    : undefined
  if (!terminalSession) {
    throw new Error(`metis-client: ${operation} response missing terminalSession`)
  }
  const authStatus = isRecord(raw)
    ? normalizeEngineAuthStatus(raw.authStatus, terminalSession.engineId || undefined)
    : undefined
  return {
    terminalSession,
    ...(authStatus !== undefined ? { authStatus } : {}),
  }
}

function normalizeEngineDescriptor(value: unknown): HostRuntimeEngineDescriptor | undefined {
  if (!isRecord(value)) return undefined
  const engineId = nonEmptyString(value.engineId)
  if (!engineId) return undefined
  const displayName = nonEmptyString(value.displayName) ?? engineId
  const protocol = parseHostEngineProtocol(value.protocol) ?? 'dsh'
  const available = typeof value.available === 'boolean' ? value.available : true
  const authStatus = normalizeEngineAuthStatus(value.authStatus, engineId)
  const maxMcpSchemaBytes = positiveInt(value.maxMcpSchemaBytes)
  const defaultMcpServerNames = normalizeUniqueStringList(value.defaultMcpServerNames)
  return {
    engineId,
    displayName,
    protocol,
    available,
    capabilities: normalizeCapabilities(value.capabilities),
    ...(authStatus !== undefined ? { authStatus } : {}),
    ...(maxMcpSchemaBytes !== undefined ? { maxMcpSchemaBytes } : {}),
    ...(defaultMcpServerNames !== undefined ? { defaultMcpServerNames } : {}),
  }
}

/**
 * Strictly normalize a sanitized host MCP server summary.
 * Defensively strips any unexpected keys such as `env`, `headers`, `command`, `args`, `url`, or secrets.
 */
function normalizeMcpServerSummary(value: unknown): HostMcpServerSummary | undefined {
  if (!isRecord(value)) return undefined
  const name = nonEmptyString(value.name)
  if (!name) return undefined
  const transport = parseHostMcpTransport(value.transport)
  if (!transport) return undefined
  const enabled = typeof value.enabled === 'boolean' ? value.enabled : undefined
  const status = nonEmptyString(value.status)
  const toolsCount = nonNegativeInt(value.toolsCount)
  const estimatedSchemaBytes = nonNegativeInt(value.estimatedSchemaBytes)
  const errorMessage = nonEmptyString(value.errorMessage)
  return {
    name,
    transport,
    ...(enabled !== undefined ? { enabled } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(toolsCount !== undefined ? { toolsCount } : {}),
    ...(estimatedSchemaBytes !== undefined ? { estimatedSchemaBytes } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  }
}

function normalizeEngineMcpBudgetState(value: unknown): HostEngineMcpBudgetState | undefined {
  if (!isRecord(value)) return undefined
  const maxMcpSchemaBytes = positiveInt(value.maxMcpSchemaBytes)
  const defaultServerNames = normalizeUniqueStringList(value.defaultServerNames) ?? []
  return {
    ...(maxMcpSchemaBytes !== undefined ? { maxMcpSchemaBytes } : {}),
    defaultServerNames,
  }
}

function normalizeMcpCatalogResponse(raw: unknown): HostMcpCatalogResponse {
  if (!isRecord(raw)) {
    return { servers: [], engines: {} }
  }
  const servers: HostMcpServerSummary[] = []
  const seenNames = new Set<string>()
  if (Array.isArray(raw.servers)) {
    for (const item of raw.servers) {
      const summary = normalizeMcpServerSummary(item)
      if (!summary || seenNames.has(summary.name)) continue
      seenNames.add(summary.name)
      servers.push(summary)
    }
  }
  const engines: Record<string, HostEngineMcpBudgetState> = {}
  if (isRecord(raw.engines)) {
    for (const [rawKey, stateRaw] of Object.entries(raw.engines)) {
      const engineId = nonEmptyString(rawKey)
      if (!engineId) continue
      const state = normalizeEngineMcpBudgetState(stateRaw)
      if (state) engines[engineId] = state
    }
  }
  return { servers, engines }
}

function normalizeEnginesListResponse(raw: unknown): HostEnginesListResponse {
  if (!isRecord(raw) || !Array.isArray(raw.engines)) {
    return { engines: [] }
  }
  const engines: HostRuntimeEngineDescriptor[] = []
  for (const item of raw.engines) {
    const descriptor = normalizeEngineDescriptor(item)
    if (descriptor) engines.push(descriptor)
  }
  return { engines }
}

function normalizeQuotaMeter(value: unknown): QuotaMeter | undefined {
  if (!isRecord(value)) return undefined
  const meterId = nonEmptyString(value.meterId) ?? nonEmptyString(value.id)
  if (!meterId) return undefined

  const label = nonEmptyString(value.label)
  const window = nonEmptyString(value.window)
  const usedPercent = finiteNumber(value.usedPercent)
  const remainingPercent = finiteNumber(value.remainingPercent)
  const usedAmount = finiteNumber(value.usedAmount) ?? finiteNumber(value.used)
  const limitAmount = finiteNumber(value.limitAmount) ?? finiteNumber(value.limit)
  const remainingAmount = finiteNumber(value.remainingAmount) ?? finiteNumber(value.remaining)
  const unit = nonEmptyString(value.unit)
  const resetsAt = nonEmptyString(value.resetsAt)
  const status = parseQuotaMeterStatus(value.status)

  return {
    meterId,
    ...(label !== undefined ? { label } : {}),
    ...(window !== undefined ? { window } : {}),
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(usedAmount !== undefined ? { usedAmount } : {}),
    ...(limitAmount !== undefined ? { limitAmount } : {}),
    ...(remainingAmount !== undefined ? { remainingAmount } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(status !== undefined ? { status } : {}),
  }
}

function normalizeQuotaPool(value: unknown): QuotaPool | undefined {
  if (!isRecord(value)) return undefined
  const poolId = nonEmptyString(value.poolId) ?? nonEmptyString(value.id)
  if (!poolId) return undefined

  const label = nonEmptyString(value.label)
  const description = nonEmptyString(value.description)
  const url = safeHttpsUrl(value.url)
  const informational = value.informational === true ? true : undefined
  const models = Array.isArray(value.models)
    ? value.models
        .map((item) => nonEmptyString(item))
        .filter((item): item is string => item !== undefined)
    : undefined

  const meters: QuotaMeter[] = []
  if (Array.isArray(value.meters)) {
    for (const item of value.meters) {
      const meter = normalizeQuotaMeter(item)
      if (meter) meters.push(meter)
    }
  }

  const state =
    parseQuotaPoolState(value.state) ??
    (informational || meters.length === 0
      ? 'unavailable'
      : meters.some((m) => m.status === 'exceeded')
        ? 'exhausted'
        : meters.every((m) => m.status === 'unavailable')
          ? 'unavailable'
          : 'available')

  return {
    poolId,
    ...(label !== undefined ? { label } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(informational !== undefined ? { informational } : {}),
    state,
    ...(models && models.length > 0 ? { models } : {}),
    meters,
  }
}

function normalizeQuotaCredits(value: unknown): QuotaCreditsSummary | undefined {
  if (!isRecord(value)) return undefined
  const balance = finiteNumber(value.balance)
  const currency = nonEmptyString(value.currency)
  const unit = nonEmptyString(value.unit)
  const resetsAt = nonEmptyString(value.resetsAt)
  if (
    balance === undefined &&
    currency === undefined &&
    unit === undefined &&
    resetsAt === undefined
  ) {
    return undefined
  }
  return {
    ...(balance !== undefined ? { balance } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  }
}

function normalizeProviderQuotaSnapshot(value: unknown): ProviderQuotaSnapshot | undefined {
  if (!isRecord(value)) return undefined
  const sourceKey = nonEmptyString(value.sourceKey)
  if (!sourceKey) return undefined

  const engineId = nonEmptyString(value.engineId)
  const providerId = nonEmptyString(value.providerId)
  const displayName = nonEmptyString(value.displayName)
  const source = parseQuotaSourceKind(value.source) ?? 'cli_probe'
  const status = parseQuotaSnapshotStatus(value.status) ?? 'unavailable'
  const capturedAtMs = finiteNumber(value.capturedAtMs)
  const fetchedAt = finiteNumber(value.fetchedAt) ?? capturedAtMs ?? 0

  const pools: QuotaPool[] = []
  if (Array.isArray(value.pools)) {
    for (const item of value.pools) {
      const pool = normalizeQuotaPool(item)
      if (pool) pools.push(pool)
    }
  }

  let tier: ProviderQuotaSnapshot['tier']
  if (isRecord(value.tier)) {
    const id = nonEmptyString(value.tier.id)
    const name = nonEmptyString(value.tier.name)
    if (id && name) {
      const upgradeUri = safeHttpsUrl(value.tier.upgradeUri)
      tier = { id, name, ...(upgradeUri !== undefined ? { upgradeUri } : {}) }
    }
  }

  const credits = normalizeQuotaCredits(value.credits)
  const errorCode = parseQuotaErrorCode(value.errorCode)
  const errorMessage = nonEmptyString(value.errorMessage)
  const verificationUrl = safeHttpsUrl(value.verificationUrl)
  const refreshing = typeof value.refreshing === 'boolean' ? value.refreshing : undefined
  const cooldownUntilMs = finiteNumber(value.cooldownUntilMs)

  return {
    sourceKey,
    ...(engineId !== undefined ? { engineId } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    source,
    status,
    fetchedAt,
    ...(capturedAtMs !== undefined ? { capturedAtMs } : {}),
    pools,
    ...(tier !== undefined ? { tier } : {}),
    ...(credits !== undefined ? { credits } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(verificationUrl !== undefined ? { verificationUrl } : {}),
    ...(refreshing !== undefined ? { refreshing } : {}),
    ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
  }
}

function normalizeHostQuotasResponse(raw: unknown): HostQuotasResponse {
  if (!isRecord(raw)) {
    return { quotas: [], revision: 0 }
  }
  const quotas: ProviderQuotaSnapshot[] = []
  if (Array.isArray(raw.quotas)) {
    for (const item of raw.quotas) {
      const snapshot = normalizeProviderQuotaSnapshot(item)
      if (snapshot) quotas.push(snapshot)
    }
  }
  const revision = nonNegativeInt(raw.revision) ?? 0
  return { quotas, revision }
}

function normalizePlanEntry(value: unknown): MetisPlanEntry | undefined {
  if (!isRecord(value)) return undefined
  const content = nonEmptyString(value.content)
  if (!content) return undefined
  const id = nonEmptyString(value.id)
  const priority = parseMetisPlanEntryPriority(value.priority)
  const status = parseMetisPlanEntryStatus(value.status) ?? 'pending'
  return {
    ...(id !== undefined ? { id } : {}),
    content,
    ...(priority !== undefined ? { priority } : {}),
    status,
  }
}

function normalizePlanEntries(raw: unknown): MetisPlanEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: MetisPlanEntry[] = []
  for (const item of raw) {
    const entry = normalizePlanEntry(item)
    if (entry) entries.push(entry)
  }
  return entries
}

function normalizePlanSnapshot(raw: unknown): MetisPlanSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  if (!Array.isArray(raw.entries)) return undefined
  const planId = nonEmptyString(raw.planId)
  const title = nonEmptyString(raw.title)
  const updatedAtMs = finiteNumber(raw.updatedAtMs)
  return {
    ...(planId !== undefined ? { planId } : {}),
    ...(title !== undefined ? { title } : {}),
    entries: normalizePlanEntries(raw.entries),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  }
}

function normalizeConfigChoice(value: unknown): HostSessionConfigChoice | undefined {
  if (!isRecord(value)) return undefined
  const choiceValue = nonEmptyString(value.value)
  if (!choiceValue) return undefined
  const name = nonEmptyString(value.name) ?? choiceValue
  const description = nonEmptyString(value.description)
  const group = nonEmptyString(value.group)
  return {
    value: choiceValue,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(group !== undefined ? { group } : {}),
  }
}

function normalizeConfigOption(value: unknown): HostSessionConfigOption | undefined {
  if (!isRecord(value)) return undefined
  const id = nonEmptyString(value.id)
  if (!id) return undefined
  const name = nonEmptyString(value.name) ?? id
  const description = nonEmptyString(value.description)
  const category = nonEmptyString(value.category)
  const explicitType = parseHostSessionConfigOptionType(value.type)
  const type: HostSessionConfigOptionType =
    explicitType ?? (typeof value.currentValue === 'boolean' ? 'boolean' : 'select')

  let currentValue: string | boolean
  if (type === 'boolean') {
    if (typeof value.currentValue === 'boolean') {
      currentValue = value.currentValue
    } else if (typeof value.currentValue === 'string') {
      currentValue = value.currentValue.trim().toLowerCase() === 'true'
    } else {
      currentValue = false
    }
  } else {
    currentValue = nonEmptyString(value.currentValue) ?? ''
  }

  let defaultValue: string | boolean | undefined
  if (type === 'boolean') {
    if (typeof value.defaultValue === 'boolean') {
      defaultValue = value.defaultValue
    } else if (typeof value.defaultValue === 'string') {
      const lower = value.defaultValue.trim().toLowerCase()
      if (lower === 'true') defaultValue = true
      else if (lower === 'false') defaultValue = false
    }
  } else {
    defaultValue = nonEmptyString(value.defaultValue)
  }

  let options: HostSessionConfigChoice[] | undefined
  if (type === 'select' && Array.isArray(value.options)) {
    const choices: HostSessionConfigChoice[] = []
    for (const item of value.options) {
      const choice = normalizeConfigChoice(item)
      if (choice) choices.push(choice)
    }
    options = choices
  }

  return {
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(category !== undefined ? { category } : {}),
    type,
    currentValue,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    ...(options !== undefined ? { options } : {}),
  }
}

function normalizeConfigOptionsList(raw: unknown): HostSessionConfigOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const options: HostSessionConfigOption[] = []
  for (const item of raw) {
    const option = normalizeConfigOption(item)
    if (option) options.push(option)
  }
  return options
}

function normalizeElicitationStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw.filter((item): item is string => typeof item === 'string')
  return out.length > 0 ? out : undefined
}

function normalizeElicitationFieldSchema(raw: unknown): HostElicitationFieldSchema | undefined {
  if (!isRecord(raw)) return undefined
  const rawType = nonEmptyString(raw.type)?.toLowerCase()
  let type: HostElicitationFieldSchema['type'] | undefined
  if (
    rawType === 'string' ||
    rawType === 'number' ||
    rawType === 'integer' ||
    rawType === 'boolean' ||
    rawType === 'array'
  ) {
    type = rawType
  } else if (Array.isArray(raw.enum)) {
    type = 'string'
  }
  if (!type) return undefined

  const title = nonEmptyString(raw.title)
  const description = nonEmptyString(raw.description)
  const format = nonEmptyString(raw.format)
  const enumVals = normalizeElicitationStringArray(raw.enum)
  const enumNames = normalizeElicitationStringArray(raw.enumNames)
  const minLength = finiteNumber(raw.minLength)
  const maxLength = finiteNumber(raw.maxLength)
  const minimum = finiteNumber(raw.minimum)
  const maximum = finiteNumber(raw.maximum)

  let defaultVal: HostElicitationFieldSchema['default']
  if (
    typeof raw.default === 'string' ||
    typeof raw.default === 'boolean' ||
    (typeof raw.default === 'number' && Number.isFinite(raw.default))
  ) {
    defaultVal = raw.default
  } else if (Array.isArray(raw.default)) {
    const arr = raw.default.filter((v): v is string => typeof v === 'string')
    if (arr.length === raw.default.length) defaultVal = arr
  }

  let items: HostElicitationFieldSchema['items']
  if (type === 'array' && isRecord(raw.items)) {
    const itemEnum = normalizeElicitationStringArray(raw.items.enum)
    const itemEnumNames = normalizeElicitationStringArray(raw.items.enumNames)
    items = {
      type: 'string',
      ...(itemEnum !== undefined ? { enum: itemEnum } : {}),
      ...(itemEnumNames !== undefined ? { enumNames: itemEnumNames } : {}),
    }
  }

  return {
    type,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(enumVals !== undefined ? { enum: enumVals } : {}),
    ...(enumNames !== undefined ? { enumNames } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    ...(items !== undefined ? { items } : {}),
  }
}

function normalizeElicitationFormSchema(raw: unknown): HostElicitationFormSchema | undefined {
  if (!isRecord(raw) || !isRecord(raw.properties)) return undefined
  const properties: Record<string, HostElicitationFieldSchema> = {}
  for (const [key, fieldRaw] of Object.entries(raw.properties)) {
    const field = normalizeElicitationFieldSchema(fieldRaw)
    if (field) properties[key] = field
  }
  const title = nonEmptyString(raw.title)
  const description = nonEmptyString(raw.description)
  const required = Array.isArray(raw.required)
    ? raw.required
        .map((item) => nonEmptyString(item))
        .filter((item): item is string => item !== undefined)
    : undefined

  return {
    type: 'object',
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  }
}

function normalizePendingQuestion(
  value: unknown,
  fallbackSessionId?: string,
): HostPendingQuestion | undefined {
  if (!isRecord(value)) return undefined
  const requestId = nonEmptyString(value.requestId)
  const sessionId = nonEmptyString(value.sessionId) ?? fallbackSessionId
  if (!requestId || !sessionId) return undefined

  const url = nonEmptyString(value.url)
  const schema = normalizeElicitationFormSchema(value.schema)
  const mode =
    parseMetisQuestionMode(value.mode) ?? (url !== undefined ? 'url' : schema !== undefined ? 'form' : 'choice')
  const title = nonEmptyString(value.title)
  const message = typeof value.message === 'string' ? value.message : undefined
  const prompt = typeof value.prompt === 'string' ? value.prompt : undefined
  const awaitingExternal =
    typeof value.awaitingExternal === 'boolean' ? value.awaitingExternal : undefined
  const createdAtMs = finiteNumber(value.createdAtMs)
  const source =
    typeof value.source === 'string' && QUESTION_SOURCES.has(value.source)
      ? (value.source as 'dsh' | 'acp')
      : undefined

  return {
    requestId,
    sessionId,
    mode,
    ...(title !== undefined ? { title } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(schema !== undefined ? { schema } : {}),
    ...(awaitingExternal !== undefined ? { awaitingExternal } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(source !== undefined ? { source } : {}),
  }
}

function normalizePendingQuestionsList(
  raw: unknown,
  fallbackSessionId?: string,
): HostPendingQuestion[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const questions: HostPendingQuestion[] = []
  for (const item of raw) {
    const q = normalizePendingQuestion(item, fallbackSessionId)
    if (q) questions.push(q)
  }
  return questions
}

function normalizePendingPermissions(raw: unknown): HostPendingPermissionSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: HostPendingPermissionSummary[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const requestId = nonEmptyString(item.requestId)
    if (!requestId) continue
    const title = nonEmptyString(item.title)
    const toolName = nonEmptyString(item.toolName) ?? title ?? 'tool'
    const callId = nonEmptyString(item.callId) ?? nonEmptyString(item.toolCallId)
    const reason = nonEmptyString(item.reason)
    const command = typeof item.command === 'string' ? item.command : undefined
    const options = normalizePermissionOptions(item.options)
    const createdAtMs = finiteNumber(item.createdAtMs)
    const strict = typeof item.strict === 'boolean' ? item.strict : undefined
    const capability =
      typeof item.capability === 'string' && isValidMetisCapabilityId(item.capability)
        ? item.capability
        : undefined
    const diffPreview =
      typeof item.diffPreview === 'string' && item.diffPreview.length > 0
        ? item.diffPreview
        : undefined
    out.push({
      requestId,
      toolName,
      ...(callId !== undefined ? { callId } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(item.rawInput !== undefined ? { rawInput: item.rawInput } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      ...(strict !== undefined ? { strict } : {}),
      ...(capability !== undefined ? { capability } : {}),
      ...(diffPreview !== undefined ? { diffPreview } : {}),
    })
  }
  return out
}

function normalizeUsageSummary(raw: unknown): HostSessionUsageSummary | undefined {
  if (!isRecord(raw)) return undefined
  const contextUsedTokens = finiteNumber(raw.contextUsedTokens)
  const contextWindowTokens = finiteNumber(raw.contextWindowTokens)
  const inputTokens = finiteNumber(raw.inputTokens) ?? finiteNumber(raw.uncachedInputTokens)
  const outputTokens = finiteNumber(raw.outputTokens)
  const cacheReadTokens = finiteNumber(raw.cacheReadTokens) ?? finiteNumber(raw.cachedReadTokens)
  const cacheWriteTokens = finiteNumber(raw.cacheWriteTokens) ?? finiteNumber(raw.cachedWriteTokens)
  const cacheHitPct = finiteNumber(raw.cacheHitPct)
  const thoughtTokens = finiteNumber(raw.thoughtTokens)
  const totalTokens = finiteNumber(raw.totalTokens)
  const rawCurrency = nonEmptyString(raw.costCurrency)
  const costCurrency = rawCurrency ? rawCurrency.toUpperCase() : undefined
  const rawCostUsd = finiteNumber(raw.costUsd)
  const costUsd =
    rawCostUsd !== undefined &&
    rawCostUsd >= 0 &&
    (costCurrency === undefined || costCurrency === 'USD')
      ? rawCostUsd
      : undefined
  const systemTokens = finiteNumber(raw.systemTokens)
  const toolsTokens = finiteNumber(raw.toolsTokens)
  const messageTokens = finiteNumber(raw.messageTokens)

  if (
    contextUsedTokens === undefined &&
    contextWindowTokens === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    cacheHitPct === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined &&
    costUsd === undefined &&
    costCurrency === undefined &&
    systemTokens === undefined &&
    toolsTokens === undefined &&
    messageTokens === undefined
  ) {
    return undefined
  }

  return {
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costCurrency !== undefined ? { costCurrency } : {}),
    ...(systemTokens !== undefined ? { systemTokens } : {}),
    ...(toolsTokens !== undefined ? { toolsTokens } : {}),
    ...(messageTokens !== undefined ? { messageTokens } : {}),
  }
}

function normalizeTelemetrySummary(raw: unknown): HostSessionTelemetrySummary | undefined {
  if (!isRecord(raw)) return undefined
  const turnId = nonEmptyString(raw.turnId)
  const startedAtMs = finiteNumber(raw.startedAtMs)
  const completedAtMs = finiteNumber(raw.completedAtMs)
  const tokPerSec = finiteNumber(raw.tokPerSec) ?? finiteNumber(raw.estimatedTokPerSec)
  const ttftMs = finiteNumber(raw.ttftMs)
  const llmMs = finiteNumber(raw.llmMs)
  const toolMs = finiteNumber(raw.toolMs) ?? finiteNumber(raw.toolDurationMs)
  const durationMs = finiteNumber(raw.durationMs) ?? finiteNumber(raw.totalMs)
  const toolCallCount = finiteNumber(raw.toolCallCount)
  const outputChars = finiteNumber(raw.outputChars)
  const stopReason = nonEmptyString(raw.stopReason)
  const usage = normalizeUsageSummary(raw.usage)

  if (
    turnId === undefined &&
    startedAtMs === undefined &&
    completedAtMs === undefined &&
    tokPerSec === undefined &&
    ttftMs === undefined &&
    llmMs === undefined &&
    toolMs === undefined &&
    durationMs === undefined &&
    toolCallCount === undefined &&
    outputChars === undefined &&
    stopReason === undefined &&
    usage === undefined
  ) {
    return undefined
  }

  return {
    ...(turnId !== undefined ? { turnId } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    ...(tokPerSec !== undefined ? { tokPerSec } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(llmMs !== undefined ? { llmMs } : {}),
    ...(toolMs !== undefined ? { toolMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(toolCallCount !== undefined ? { toolCallCount } : {}),
    ...(outputChars !== undefined ? { outputChars } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
  }
}

function normalizeSubagentTiming(raw: unknown): HostSubagentTimingSummary | undefined {
  if (!isRecord(raw)) return undefined
  const settledMs = finiteNumber(raw.settledMs)
  let active: { readonly since: number; readonly through: number } | undefined
  if (isRecord(raw.active)) {
    const since = finiteNumber(raw.active.since)
    const through = finiteNumber(raw.active.through)
    if (since !== undefined && through !== undefined) {
      active = { since, through }
    }
  }
  const lastTurnCompleted =
    typeof raw.lastTurnCompleted === 'boolean' ? raw.lastTurnCompleted : undefined
  if (settledMs === undefined && active === undefined && lastTurnCompleted === undefined) {
    return undefined
  }
  return {
    settledMs: settledMs ?? 0,
    ...(active !== undefined ? { active } : {}),
    ...(lastTurnCompleted !== undefined ? { lastTurnCompleted } : {}),
  }
}

function normalizeSubagentChildren(raw: unknown): HostSubagentChildSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: HostSubagentChildSummary[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = nonEmptyString(item.id)
    if (!id) continue
    const mode: HostSessionSubagentMode =
      typeof item.mode === 'string' && SESSION_SUBAGENT_MODES.has(item.mode)
        ? (item.mode as HostSessionSubagentMode)
        : 'unknown'
    const createdAt = finiteNumber(item.createdAt)
    const label = nonEmptyString(item.label)
    const name = nonEmptyString(item.name)
    const delegationDepth = nonNegativeInt(item.delegationDepth)
    const roleId =
      typeof item.roleId === 'string' && isValidRoleId(item.roleId) ? item.roleId : undefined
    const roleName = nonEmptyString(item.roleName)
    const onAsk = parseMetisOnAskPolicy(item.onAsk)
    out.push({
      id,
      ...(createdAt !== undefined ? { createdAt } : {}),
      mode,
      ...(label !== undefined ? { label } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(delegationDepth !== undefined ? { delegationDepth } : {}),
      ...(roleId !== undefined ? { roleId } : {}),
      ...(roleName !== undefined ? { roleName } : {}),
      ...(onAsk !== undefined ? { onAsk } : {}),
    })
  }
  return out
}

function normalizeEventsEngineSummary(raw: unknown): HostSessionEventsEngineSummary | undefined {
  if (!isRecord(raw)) return undefined
  const engineId = nonEmptyString(raw.engineId) ?? nonEmptyString(raw.id)
  if (!engineId) return undefined
  const displayName = nonEmptyString(raw.displayName)
  const protocol = parseHostEngineProtocol(raw.protocol)
  let tier: HostSessionEventsEngineSummary['tier']
  if (isRecord(raw.tier)) {
    const id = nonEmptyString(raw.tier.id)
    const name = nonEmptyString(raw.tier.name)
    if (id && name) {
      const upgradeUri = safeHttpsUrl(raw.tier.upgradeUri)
      tier = { id, name, ...(upgradeUri !== undefined ? { upgradeUri } : {}) }
    }
  }
  const quota = normalizeProviderQuotaSnapshot(raw.quota)
  const quotaCooldownUntilMs = finiteNumber(raw.quotaCooldownUntilMs)
  const capabilities = isRecord(raw.capabilities)
    ? normalizeCapabilities(raw.capabilities)
    : undefined
  const authStatus = normalizeEngineAuthStatus(raw.authStatus, engineId)
  return {
    engineId,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(protocol !== undefined ? { protocol } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(quota !== undefined ? { quota } : {}),
    ...(quotaCooldownUntilMs !== undefined ? { quotaCooldownUntilMs } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(authStatus !== undefined ? { authStatus } : {}),
  }
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    const value = nonEmptyString(item)
    if (value) out.push(value)
  }
  return out.length > 0 ? out : undefined
}

function normalizeSessionArtifact(
  value: unknown,
  fallbackSessionId?: string,
): MetisSessionArtifact | undefined {
  if (!isRecord(value)) return undefined
  const id = nonEmptyString(value.id)
  const sessionId = nonEmptyString(value.sessionId) ?? fallbackSessionId
  const relativePath = nonEmptyString(value.relativePath)
  const kind = parseMetisSessionArtifactKind(value.kind)
  const source = parseMetisSessionArtifactSource(value.source)
  if (!id || !sessionId || !relativePath || !kind || !source) return undefined

  const fallbackName = relativePath.split('/').filter(Boolean).pop() ?? relativePath
  const name = nonEmptyString(value.name) ?? fallbackName
  const title = nonEmptyString(value.title)
  const summary = nonEmptyString(value.summary)
  const artifactType = nonEmptyString(value.artifactType)
  const mimeType =
    nonEmptyString(value.mimeType) ??
    (kind === 'markdown'
      ? 'text/markdown'
      : kind === 'image'
        ? 'application/octet-stream'
        : 'text/plain')
  const bytes = nonNegativeInt(value.bytes) ?? 0
  const updatedAtMs = finiteNumber(value.updatedAtMs) ?? 0
  const revision = nonEmptyString(value.revision) ?? `${updatedAtMs}:${bytes}`
  const originChildSessionId = nonEmptyString(value.originChildSessionId)
  const originRoleId =
    typeof value.originRoleId === 'string' && isValidRoleId(value.originRoleId)
      ? value.originRoleId
      : undefined

  return {
    id,
    sessionId,
    name,
    ...(title !== undefined ? { title } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(artifactType !== undefined ? { artifactType } : {}),
    kind,
    relativePath,
    mimeType,
    bytes,
    updatedAtMs,
    revision,
    source,
    ...(originChildSessionId !== undefined ? { originChildSessionId } : {}),
    ...(originRoleId !== undefined ? { originRoleId } : {}),
  }
}

function normalizeSessionArtifactsList(
  raw: unknown,
  fallbackSessionId?: string,
): MetisSessionArtifact[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: MetisSessionArtifact[] = []
  const seenIds = new Set<string>()
  for (const item of raw) {
    const artifact = normalizeSessionArtifact(item, fallbackSessionId)
    if (!artifact || seenIds.has(artifact.id)) continue
    seenIds.add(artifact.id)
    out.push(artifact)
  }
  return out
}

function normalizeSessionArtifactContent(
  raw: unknown,
  fallbackSessionId?: string,
): MetisSessionArtifactContent | undefined {
  if (!isRecord(raw)) return undefined
  const artifact = normalizeSessionArtifact(raw.artifact, fallbackSessionId)
  if (!artifact) return undefined
  const encoding = raw.encoding === 'utf8' || raw.encoding === 'base64' ? raw.encoding : undefined
  if (!encoding) return undefined
  if (typeof raw.content !== 'string') return undefined
  const truncated = typeof raw.truncated === 'boolean' ? raw.truncated : undefined
  return {
    artifact,
    encoding,
    content: raw.content,
    ...(truncated !== undefined ? { truncated } : {}),
  }
}

function normalizeSessionWorkContextMeta(raw: unknown): HostSessionWorkContextMeta | undefined {
  if (!isRecord(raw)) return undefined
  const workId = nonEmptyString(raw.workId)
  if (!workId) return undefined
  const deliveryMode = parseHostWorkContextDeliveryMode(raw.deliveryMode)
  if (!deliveryMode) return undefined
  const injected = typeof raw.injected === 'boolean' ? raw.injected : deliveryMode === 'injected_execution_context'
  const injectedRevision = nonNegativeInt(raw.injectedRevision) ?? 0
  const currentWorkRevision = nonNegativeInt(raw.currentWorkRevision)
  const currentStage = nonEmptyString(raw.currentStage)
  const deliveredStage = nonEmptyString(raw.deliveredStage)
  const lastDeliveryKind = parseWorkExecutionContextKind(raw.lastDeliveryKind)
  const stale = typeof raw.stale === 'boolean' ? raw.stale : undefined
  const byteLength = nonNegativeInt(raw.byteLength) ?? 0
  const sections = Array.isArray(raw.sections)
    ? raw.sections.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : []
  const artifactCount = nonNegativeInt(raw.artifactCount) ?? 0
  const blockerCount = nonNegativeInt(raw.blockerCount) ?? 0
  const updatedAtMs = finiteNumber(raw.updatedAtMs)
  return {
    workId,
    injected,
    deliveryMode,
    injectedRevision,
    ...(currentWorkRevision !== undefined ? { currentWorkRevision } : {}),
    ...(currentStage !== undefined ? { currentStage } : {}),
    ...(deliveredStage !== undefined ? { deliveredStage } : {}),
    ...(lastDeliveryKind !== undefined ? { lastDeliveryKind } : {}),
    ...(stale !== undefined ? { stale } : {}),
    byteLength,
    sections,
    artifactCount,
    blockerCount,
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  }
}

function normalizeSessionSummary(value: unknown): HostSessionSummary | undefined {
  if (!isRecord(value)) return undefined
  const sessionId = nonEmptyString(value.sessionId)
  if (!sessionId) return undefined

  const protocol = parseHostEngineProtocol(value.protocol) ?? 'dsh'
  const provider = nonEmptyString(value.provider)
  const engineId = nonEmptyString(value.engineId) ?? provider ?? protocol
  const engineDisplayName = nonEmptyString(value.engineDisplayName)
  const cwd = typeof value.cwd === 'string' ? value.cwd : ''
  const workspaceId = nonEmptyString(value.workspaceId)
  const workId = nonEmptyString(value.workId)
  const workContextMeta = normalizeSessionWorkContextMeta(value.workContextMeta)
  const title = nonEmptyString(value.title)
  const state = parseHostSessionState(value.state) ?? (value.archived === true ? 'archived' : 'idle')
  const archived = typeof value.archived === 'boolean' ? value.archived : state === 'archived'
  const archivedAtMs = finiteNumber(value.archivedAtMs)
  const pinned = typeof value.pinned === 'boolean' ? value.pinned : undefined
  const blank = typeof value.blank === 'boolean' ? value.blank : undefined
  const agentAvailable = typeof value.agentAvailable === 'boolean' ? value.agentAvailable : undefined
  const agentPreset = nonEmptyString(value.agentPreset)
  const cwdExists = typeof value.cwdExists === 'boolean' ? value.cwdExists : undefined
  const isWorktree = typeof value.isWorktree === 'boolean' ? value.isWorktree : undefined
  const mainRepoRoot = nonEmptyString(value.mainRepoRoot)
  const branch = nonEmptyString(value.branch)
  const createdAtMs = finiteNumber(value.createdAtMs)
  const lastActivityMs = finiteNumber(value.lastActivityMs)
  const model = nonEmptyString(value.model)
  const effort = nonEmptyString(value.effort)
  const permissionMode = parseHostPermissionMode(value.permissionMode)
  const roleId =
    typeof value.roleId === 'string' && isValidRoleId(value.roleId) ? value.roleId : undefined
  const roleName = nonEmptyString(value.roleName)
  const onAsk = parseMetisOnAskPolicy(value.onAsk)
  const sessionGrants = normalizeSessionGrantsList(value.sessionGrants)
  const lastSeq = nonNegativeInt(value.lastSeq)
  const asOfSeq = nonNegativeInt(value.asOfSeq)
  const queuedMessages = normalizeQueuedMessagesList(value.queuedMessages)
  const queuedCount = nonNegativeInt(value.queuedCount) ?? queuedMessages?.length
  const queuePaused = typeof value.queuePaused === 'boolean' ? value.queuePaused : undefined
  const queuePausedReason =
    value.queuePausedReason === 'host_restart' || value.queuePausedReason === 'recovery_failed'
      ? value.queuePausedReason
      : undefined
  const tier = nonEmptyString(value.tier)
  const configOptions = normalizeConfigOptionsList(value.configOptions)
  const availableCommands = Array.isArray(value.availableCommands)
    ? normalizeSlashCommandList(value.availableCommands)
    : undefined
  const pendingPermissions = normalizePendingPermissions(value.pendingPermissions)
  const usage = normalizeUsageSummary(value.usage)
  const lastTelemetry = normalizeTelemetrySummary(value.lastTelemetry)
  const origin =
    typeof value.origin === 'string' && SESSION_ORIGINS.has(value.origin)
      ? (value.origin as HostSessionOrigin)
      : undefined
  const parentSessionId = nonEmptyString(value.parentSessionId)
  const subagentMode =
    typeof value.subagentMode === 'string' && SESSION_SUBAGENT_MODES.has(value.subagentMode)
      ? (value.subagentMode as HostSessionSubagentMode)
      : undefined
  const subagentSource = parseHostSessionSubagentSource(value.subagentSource)
  const subagentLabel = nonEmptyString(value.subagentLabel)
  const subagentName = nonEmptyString(value.subagentName)
  const delegationDepth = nonNegativeInt(value.delegationDepth)
  const subagentCanCancel =
    typeof value.subagentCanCancel === 'boolean' ? value.subagentCanCancel : undefined
  const subagentTiming = normalizeSubagentTiming(value.subagentTiming)
  const subagentChildren = normalizeSubagentChildren(value.subagentChildren)
  const plan =
    value.plan === null ? null : value.plan !== undefined ? normalizePlanSnapshot(value.plan) : undefined
  const pendingQuestions = normalizePendingQuestionsList(value.pendingQuestions, sessionId)
  const forkedFromSessionId = nonEmptyString(value.forkedFromSessionId)
  const forkedAtSeq = nonNegativeInt(value.forkedAtSeq)
  const forkedAtCursorId = nonEmptyString(value.forkedAtCursorId)
  const latestCursorId = nonEmptyString(value.latestCursorId)
  const additionalDirectories = normalizeUniqueStringList(value.additionalDirectories)
  const mcpServerNames = normalizeUniqueStringList(value.mcpServerNames)
  const artifacts = normalizeSessionArtifactsList(value.artifacts, sessionId)
  const artifactCount = nonNegativeInt(value.artifactCount)

  return {
    sessionId,
    engineId,
    ...(engineDisplayName !== undefined ? { engineDisplayName } : {}),
    protocol,
    cwd,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workId !== undefined ? { workId } : {}),
    ...(workContextMeta !== undefined ? { workContextMeta } : {}),
    ...(title !== undefined ? { title } : {}),
    state,
    archived,
    ...(archivedAtMs !== undefined ? { archivedAtMs } : {}),
    ...(pinned !== undefined ? { pinned } : {}),
    ...(blank !== undefined ? { blank } : {}),
    ...(agentAvailable !== undefined ? { agentAvailable } : {}),
    ...(agentPreset !== undefined ? { agentPreset } : {}),
    ...(cwdExists !== undefined ? { cwdExists } : {}),
    ...(isWorktree !== undefined ? { isWorktree } : {}),
    ...(mainRepoRoot !== undefined ? { mainRepoRoot } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(lastActivityMs !== undefined ? { lastActivityMs } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(roleId !== undefined ? { roleId } : {}),
    ...(roleName !== undefined ? { roleName } : {}),
    ...(onAsk !== undefined ? { onAsk } : {}),
    ...(sessionGrants !== undefined ? { sessionGrants } : {}),
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(asOfSeq !== undefined ? { asOfSeq } : {}),
    ...(queuedCount !== undefined ? { queuedCount } : {}),
    ...(queuedMessages !== undefined ? { queuedMessages } : {}),
    ...(queuePaused !== undefined ? { queuePaused } : {}),
    ...(queuePausedReason !== undefined ? { queuePausedReason } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(configOptions !== undefined ? { configOptions } : {}),
    ...(availableCommands !== undefined ? { availableCommands } : {}),
    ...(pendingPermissions !== undefined ? { pendingPermissions } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(lastTelemetry !== undefined ? { lastTelemetry } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    ...(subagentMode !== undefined ? { subagentMode } : {}),
    ...(subagentSource !== undefined ? { subagentSource } : {}),
    ...(subagentLabel !== undefined ? { subagentLabel } : {}),
    ...(subagentName !== undefined ? { subagentName } : {}),
    ...(delegationDepth !== undefined ? { delegationDepth } : {}),
    ...(subagentCanCancel !== undefined ? { subagentCanCancel } : {}),
    ...(subagentTiming !== undefined ? { subagentTiming } : {}),
    ...(subagentChildren !== undefined ? { subagentChildren } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(pendingQuestions !== undefined ? { pendingQuestions } : {}),
    ...(forkedFromSessionId !== undefined ? { forkedFromSessionId } : {}),
    ...(forkedAtSeq !== undefined ? { forkedAtSeq } : {}),
    ...(forkedAtCursorId !== undefined ? { forkedAtCursorId } : {}),
    ...(latestCursorId !== undefined ? { latestCursorId } : {}),
    ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
    ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
    ...(artifactCount !== undefined ? { artifactCount } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
    capabilities: normalizeCapabilities(value.capabilities),
  }
}

function normalizeSessionsListResponse(raw: unknown): HostSessionsListResponse {
  if (!isRecord(raw) || !Array.isArray(raw.sessions)) {
    return { sessions: [] }
  }
  const sessions: HostSessionSummary[] = []
  for (const item of raw.sessions) {
    const summary = normalizeSessionSummary(item)
    if (summary) sessions.push(summary)
  }
  const catalogSeq =
    typeof raw.catalogSeq === 'number' && Number.isInteger(raw.catalogSeq) && raw.catalogSeq >= 0
      ? raw.catalogSeq
      : undefined
  const changed = typeof raw.changed === 'boolean' ? raw.changed : undefined
  return {
    sessions,
    ...(catalogSeq !== undefined ? { catalogSeq } : {}),
    ...(changed !== undefined ? { changed } : {}),
  }
}

function normalizeSlashCommandDescriptor(value: unknown): SlashCommandDescriptor | undefined {
  if (!isRecord(value)) return undefined
  const name = normalizeCommandName(value.name)
  if (!name) return undefined

  const description = typeof value.description === 'string' ? value.description : ''
  const source: SlashCommandSource =
    typeof value.source === 'string' && SLASH_COMMAND_SOURCES.has(value.source)
      ? (value.source as SlashCommandSource)
      : 'engine'
  const executionKind: SlashCommandExecutionKind =
    typeof value.executionKind === 'string' && SLASH_COMMAND_EXECUTION_KINDS.has(value.executionKind)
      ? (value.executionKind as SlashCommandExecutionKind)
      : 'prompt'

  let aliases: string[] | undefined
  if (Array.isArray(value.aliases)) {
    const seen = new Set<string>()
    const normalized: string[] = []
    for (const item of value.aliases) {
      const alias = normalizeCommandName(item)
      if (!alias || seen.has(alias)) continue
      seen.add(alias)
      normalized.push(alias)
    }
    if (normalized.length > 0) {
      aliases = normalized
    }
  }

  const inputHint = nonEmptyString(value.inputHint)
  const acceptsAttachments =
    typeof value.acceptsAttachments === 'boolean' ? value.acceptsAttachments : undefined
  const skillScope =
    value.skillScope === 'workspace' ||
    value.skillScope === 'user' ||
    value.skillScope === 'builtin'
      ? value.skillScope
      : undefined
  const allowedRoles = normalizeUniqueStringList(value.allowedRoles)

  return {
    name,
    description,
    source,
    ...(aliases ? { aliases } : {}),
    ...(inputHint !== undefined ? { inputHint } : {}),
    ...(acceptsAttachments !== undefined ? { acceptsAttachments } : {}),
    ...(skillScope !== undefined ? { skillScope } : {}),
    ...(allowedRoles !== undefined && allowedRoles.length > 0 ? { allowedRoles } : {}),
    executionKind,
  }
}

function normalizeSlashCommandList(raw: unknown): SlashCommandDescriptor[] {
  if (!Array.isArray(raw)) return []
  const commands: SlashCommandDescriptor[] = []
  for (const item of raw) {
    const descriptor = normalizeSlashCommandDescriptor(item)
    if (descriptor) commands.push(descriptor)
  }
  return commands
}

function normalizeSlashCommandListResponse(raw: unknown): SlashCommandListResponse {
  if (!isRecord(raw)) {
    return { commands: [] }
  }
  return { commands: normalizeSlashCommandList(raw.commands) }
}

function normalizeStatePatch(raw: unknown): SlashCommandStatePatch | undefined {
  if (!isRecord(raw)) return undefined
  const permissionMode = parseHostPermissionMode(raw.permissionMode)
  const provider = nonEmptyString(raw.provider)
  const model = nonEmptyString(raw.model)
  const reasoningEffort = nonEmptyString(raw.reasoningEffort)
  if (
    permissionMode === undefined &&
    provider === undefined &&
    model === undefined &&
    reasoningEffort === undefined
  ) {
    return undefined
  }
  return {
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  }
}

function normalizeSlashCommandExecuteResult(raw: unknown): SlashCommandExecuteResult {
  if (!isRecord(raw)) {
    return {
      outcome: 'error',
      message: 'Invalid slash command execution response',
    }
  }

  const outcome: SlashCommandOutcome =
    typeof raw.outcome === 'string' && SLASH_COMMAND_OUTCOMES.has(raw.outcome)
      ? (raw.outcome as SlashCommandOutcome)
      : 'error'
  const commandName = normalizeCommandName(raw.commandName)
  const message =
    typeof raw.message === 'string'
      ? raw.message
      : outcome === 'error' && typeof raw.error === 'string'
        ? raw.error
        : undefined
  const statePatch = normalizeStatePatch(raw.statePatch)
  const sessionId = nonEmptyString(raw.sessionId)
  const previousSessionId = nonEmptyString(raw.previousSessionId)
  const compactedSummary =
    typeof raw.compactedSummary === 'string' && raw.compactedSummary.trim().length > 0
      ? raw.compactedSummary
      : undefined

  return {
    outcome,
    ...(commandName !== undefined ? { commandName } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(statePatch !== undefined ? { statePatch } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(previousSessionId !== undefined ? { previousSessionId } : {}),
    ...(compactedSummary !== undefined ? { compactedSummary } : {}),
  }
}

function normalizePermissionOptions(raw: unknown): MetisPermissionRequestOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const options: MetisPermissionRequestOption[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const optionId = nonEmptyString(item.optionId)
    const label = nonEmptyString(item.label) ?? nonEmptyString(item.name) ?? optionId
    if (!optionId || !label) continue
    const kind = nonEmptyString(item.kind)
    options.push({
      optionId,
      label,
      ...(kind !== undefined ? { kind } : {}),
    })
  }
  return options.length > 0 ? options : undefined
}

function normalizeSingleMessageAttachment(
  item: unknown,
  fallbackType?: 'image' | 'file',
): MetisMessageAttachment | undefined {
  if (!isRecord(item)) return undefined
  const type = item.type === 'image' || item.type === 'file' ? item.type : fallbackType
  if (!type) return undefined
  const attachmentId = nonEmptyString(item.attachmentId)
  const mediaType = nonEmptyString(item.mediaType)
  const name = nonEmptyString(item.name)
  const bytes = finiteNumber(item.bytes)
  const width = finiteNumber(item.width)
  const height = finiteNumber(item.height)
  let originalDimensions: { readonly width: number; readonly height: number } | undefined
  if (isRecord(item.originalDimensions)) {
    const origW = finiteNumber(item.originalDimensions.width)
    const origH = finiteNumber(item.originalDimensions.height)
    if (origW !== undefined && origH !== undefined) {
      originalDimensions = { width: origW, height: origH }
    }
  }
  const data = typeof item.data === 'string' && item.data.length > 0 ? item.data : undefined
  return {
    type,
    ...(attachmentId !== undefined ? { attachmentId } : {}),
    ...(mediaType !== undefined ? { mediaType } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(originalDimensions !== undefined ? { originalDimensions } : {}),
    ...(data !== undefined ? { data } : {}),
  }
}

function normalizeMessageAttachments(raw: unknown): MetisMessageAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const attachments: MetisMessageAttachment[] = []
  for (const item of raw) {
    const normalized = normalizeSingleMessageAttachment(item)
    if (normalized) attachments.push(normalized)
  }
  return attachments.length > 0 ? attachments : undefined
}

function normalizeToolLocations(raw: unknown): MetisToolLocation[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: MetisToolLocation[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= 32) break
    if (!isRecord(item)) continue
    const path = nonEmptyString(item.path)
    if (!path) continue
    const line = nonNegativeInt(item.line)
    const rawEndLine = nonNegativeInt(item.endLine)
    const endLine =
      rawEndLine !== undefined && (line === undefined || rawEndLine >= line)
        ? rawEndLine
        : undefined
    const key = `${path}\0${line ?? ''}\0${endLine ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      path,
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function normalizeToolDiffPreview(raw: unknown): MetisToolDiffPreview | undefined {
  if (!isRecord(raw)) return undefined
  const path = nonEmptyString(raw.path)
  const unified = typeof raw.unified === 'string' && raw.unified.length > 0 ? raw.unified : undefined
  const before = typeof raw.before === 'string' ? raw.before : undefined
  const after = typeof raw.after === 'string' ? raw.after : undefined
  const added = nonNegativeInt(raw.added)
  const removed = nonNegativeInt(raw.removed)
  if (
    unified === undefined &&
    before === undefined &&
    after === undefined &&
    added === undefined &&
    removed === undefined
  ) {
    return undefined
  }
  return {
    ...(path !== undefined ? { path } : {}),
    ...(unified !== undefined ? { unified } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(added !== undefined ? { added } : {}),
    ...(removed !== undefined ? { removed } : {}),
  }
}

function normalizeMetisSessionEvent(
  raw: unknown,
  fallbackSessionId: string,
  fallbackProtocol: HostEngineProtocol,
): MetisSessionEvent | undefined {
  if (!isRecord(raw)) return undefined
  const seq = nonNegativeInt(raw.seq)
  if (seq === undefined) return undefined
  const kind = nonEmptyString(raw.kind)
  if (!kind) return undefined

  const base: MetisSessionEventBase = {
    seq,
    sessionId: nonEmptyString(raw.sessionId) ?? fallbackSessionId,
    protocol: parseHostEngineProtocol(raw.protocol) ?? fallbackProtocol,
    timestampMs: finiteNumber(raw.timestampMs) ?? 0,
  }

  switch (kind) {
    case 'user_message': {
      const contentParts = parseMetisPromptContentParts(raw.contentParts)
      if (typeof raw.text !== 'string' && contentParts === undefined) return undefined
      const id = nonEmptyString(raw.id)
      const mode = parseHostPromptDeliveryMode(raw.mode)
      const attachments = normalizeMessageAttachments(raw.attachments)
      const subagentRole = raw.subagentRole === 'delegated_task' ? 'delegated_task' : undefined
      const isChunk = raw.isChunk === true ? true : undefined
      const senderSessionId = nonEmptyString(raw.senderSessionId)
      return {
        ...base,
        kind: 'user_message',
        ...(id !== undefined ? { id } : {}),
        text: typeof raw.text === 'string' ? raw.text : '',
        ...(attachments !== undefined ? { attachments } : {}),
        ...(contentParts !== undefined ? { contentParts } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(subagentRole !== undefined ? { subagentRole } : {}),
        ...(isChunk !== undefined ? { isChunk } : {}),
        ...(senderSessionId !== undefined ? { senderSessionId } : {}),
      }
    }
    case 'assistant_delta': {
      if (typeof raw.text !== 'string') return undefined
      const messageId = nonEmptyString(raw.messageId)
      const subagentRole = raw.subagentRole === 'child_reply' ? 'child_reply' : undefined
      const senderSessionId = nonEmptyString(raw.senderSessionId)
      return {
        ...base,
        kind: 'assistant_delta',
        ...(messageId !== undefined ? { messageId } : {}),
        text: raw.text,
        ...(subagentRole !== undefined ? { subagentRole } : {}),
        ...(senderSessionId !== undefined ? { senderSessionId } : {}),
      }
    }
    case 'assistant_message': {
      if (typeof raw.text !== 'string') return undefined
      const id = nonEmptyString(raw.id)
      const thinking = typeof raw.thinking === 'string' ? raw.thinking : undefined
      const reasoningTokens = finiteNumber(raw.reasoningTokens)
      const turnNumber = finiteNumber(raw.turnNumber)
      const subagentRole = raw.subagentRole === 'child_reply' ? 'child_reply' : undefined
      const senderSessionId = nonEmptyString(raw.senderSessionId)
      return {
        ...base,
        kind: 'assistant_message',
        ...(id !== undefined ? { id } : {}),
        text: raw.text,
        ...(thinking !== undefined ? { thinking } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(turnNumber !== undefined ? { turnNumber } : {}),
        ...(subagentRole !== undefined ? { subagentRole } : {}),
        ...(senderSessionId !== undefined ? { senderSessionId } : {}),
      }
    }
    case 'thinking_delta': {
      if (typeof raw.text !== 'string') return undefined
      const messageId = nonEmptyString(raw.messageId)
      return {
        ...base,
        kind: 'thinking_delta',
        ...(messageId !== undefined ? { messageId } : {}),
        text: raw.text,
      }
    }
    case 'tool_call': {
      const callId = nonEmptyString(raw.callId)
      const name = nonEmptyString(raw.name)
      if (!callId || !name) return undefined
      const status =
        typeof raw.status === 'string' && TOOL_CALL_STATUSES.has(raw.status)
          ? (raw.status as 'running' | 'done' | 'error')
          : 'running'
      const toolKind = parseMetisToolKind(raw.toolKind) ?? nonEmptyString(raw.toolKind)
      const summary = typeof raw.summary === 'string' ? raw.summary : undefined
      const brief = nonEmptyString(raw.brief)
      const startedAtMs = finiteNumber(raw.startedAtMs)
      const inputPreview = typeof raw.inputPreview === 'string' ? raw.inputPreview : undefined
      const outputPreview = typeof raw.outputPreview === 'string' ? raw.outputPreview : undefined
      const outputTail =
        typeof raw.outputTail === 'string' && raw.outputTail.length > 0
          ? raw.outputTail.length > 16_384
            ? raw.outputTail.slice(raw.outputTail.length - 16_384)
            : raw.outputTail
          : undefined
      const streaming = typeof raw.streaming === 'boolean' ? raw.streaming : undefined
      const viewPayload = parseMetisToolViewPayload(raw.viewPayload)
      const durationMs = finiteNumber(raw.durationMs)
      const exitCode = finiteNumber(raw.exitCode)
      const locations = normalizeToolLocations(raw.locations)
      const diff = normalizeToolDiffPreview(raw.diff)
      const command = nonEmptyString(raw.command)
      const mcpServer = nonEmptyString(raw.mcpServer)
      const mcpTool = nonEmptyString(raw.mcpTool)
      const mcpSemanticKind = parseMetisMcpSemanticKind(raw.mcpSemanticKind)
      const parentToolCallId = nonEmptyString(raw.parentToolCallId)
      const isSubagent = typeof raw.isSubagent === 'boolean' ? raw.isSubagent : undefined
      const childSessionId = nonEmptyString(raw.childSessionId)
      const delegatedChildSessionId = nonEmptyString(raw.delegatedChildSessionId)
      const originChildSessionId = nonEmptyString(raw.originChildSessionId)
      return {
        ...base,
        kind: 'tool_call',
        callId,
        name,
        ...(toolKind !== undefined ? { toolKind } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(brief !== undefined ? { brief } : {}),
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        status,
        ...(inputPreview !== undefined ? { inputPreview } : {}),
        ...(outputPreview !== undefined ? { outputPreview } : {}),
        ...(outputTail !== undefined ? { outputTail } : {}),
        ...(streaming !== undefined ? { streaming } : {}),
        ...(viewPayload !== undefined ? { viewPayload } : {}),
        ...(raw.rawInput !== undefined ? { rawInput: raw.rawInput } : {}),
        ...(raw.rawOutput !== undefined ? { rawOutput: raw.rawOutput } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(locations !== undefined ? { locations } : {}),
        ...(diff !== undefined ? { diff } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(mcpServer !== undefined ? { mcpServer } : {}),
        ...(mcpTool !== undefined ? { mcpTool } : {}),
        ...(mcpSemanticKind !== undefined ? { mcpSemanticKind } : {}),
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        ...(isSubagent !== undefined ? { isSubagent } : {}),
        ...(childSessionId !== undefined ? { childSessionId } : {}),
        ...(delegatedChildSessionId !== undefined ? { delegatedChildSessionId } : {}),
        ...(originChildSessionId !== undefined ? { originChildSessionId } : {}),
      }
    }
    case 'permission_request': {
      const requestId = nonEmptyString(raw.requestId)
      if (!requestId) return undefined
      const toolName = nonEmptyString(raw.toolName)
      const title = nonEmptyString(raw.title)
      const command = typeof raw.command === 'string' ? raw.command : undefined
      const risk =
        typeof raw.risk === 'string' && PERMISSION_RISKS.has(raw.risk)
          ? (raw.risk as 'low' | 'medium' | 'high')
          : undefined
      const strict = typeof raw.strict === 'boolean' ? raw.strict : undefined
      const capability =
        typeof raw.capability === 'string' && isValidMetisCapabilityId(raw.capability)
          ? raw.capability
          : undefined
      const diffPreview =
        typeof raw.diffPreview === 'string' && raw.diffPreview.length > 0
          ? raw.diffPreview
          : undefined
      const options = normalizePermissionOptions(raw.options)
      return {
        ...base,
        kind: 'permission_request',
        requestId,
        ...(toolName !== undefined ? { toolName } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(risk !== undefined ? { risk } : {}),
        ...(strict !== undefined ? { strict } : {}),
        ...(capability !== undefined ? { capability } : {}),
        ...(diffPreview !== undefined ? { diffPreview } : {}),
        ...(options !== undefined ? { options } : {}),
      }
    }
    case 'permission_resolved': {
      const requestId = nonEmptyString(raw.requestId)
      const decision = nonEmptyString(raw.decision)
      if (!requestId || !decision) return undefined
      const note = typeof raw.note === 'string' ? raw.note : undefined
      return {
        ...base,
        kind: 'permission_resolved',
        requestId,
        decision,
        ...(note !== undefined ? { note } : {}),
      }
    }
    case 'question_request': {
      const requestId = nonEmptyString(raw.requestId)
      if (!requestId) return undefined
      const url = nonEmptyString(raw.url)
      const schema = normalizeElicitationFormSchema(raw.schema)
      const mode =
        parseMetisQuestionMode(raw.mode) ??
        (url !== undefined ? 'url' : schema !== undefined ? 'form' : 'choice')
      const title = nonEmptyString(raw.title)
      const message = typeof raw.message === 'string' ? raw.message : undefined
      const prompt = typeof raw.prompt === 'string' ? raw.prompt : undefined
      const awaitingExternal =
        typeof raw.awaitingExternal === 'boolean' ? raw.awaitingExternal : undefined
      const source =
        typeof raw.source === 'string' && QUESTION_SOURCES.has(raw.source)
          ? (raw.source as 'dsh' | 'acp')
          : undefined
      return {
        ...base,
        kind: 'question_request',
        requestId,
        mode,
        ...(title !== undefined ? { title } : {}),
        ...(message !== undefined ? { message } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(schema !== undefined ? { schema } : {}),
        ...(awaitingExternal !== undefined ? { awaitingExternal } : {}),
        ...(source !== undefined ? { source } : {}),
      }
    }
    case 'question_resolved': {
      const requestId = nonEmptyString(raw.requestId)
      if (!requestId) return undefined
      const action = parseMetisElicitationAction(raw.action)
      const status =
        typeof raw.status === 'string' && QUESTION_RESOLVED_STATUSES.has(raw.status)
          ? (raw.status as 'resolved' | 'cancelled' | 'declined' | 'completed')
          : undefined
      const content = isRecord(raw.content) ? raw.content : undefined
      const note = typeof raw.note === 'string' ? raw.note : undefined
      return {
        ...base,
        kind: 'question_resolved',
        requestId,
        ...(action !== undefined ? { action } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(note !== undefined ? { note } : {}),
      }
    }
    case 'command_receipt': {
      const name = normalizeCommandName(raw.name)
      if (!name) return undefined
      const commandId = nonEmptyString(raw.commandId)
      const args = typeof raw.args === 'string' ? raw.args : undefined
      const commandArgs = typeof raw.commandArgs === 'string' ? raw.commandArgs : undefined
      const commandCategory = parseMetisCommandCategory(raw.commandCategory)
      const status =
        typeof raw.status === 'string' && COMMAND_RECEIPT_STATUSES.has(raw.status)
          ? (raw.status as 'running' | 'success' | 'error')
          : 'success'
      const text = typeof raw.text === 'string' ? raw.text : undefined
      return {
        ...base,
        kind: 'command_receipt',
        ...(commandId !== undefined ? { commandId } : {}),
        name,
        ...(args !== undefined ? { args } : {}),
        ...(commandArgs !== undefined ? { commandArgs } : {}),
        ...(commandCategory !== undefined ? { commandCategory } : {}),
        status,
        ...(text !== undefined ? { text } : {}),
      }
    }
    case 'available_commands': {
      return {
        ...base,
        kind: 'available_commands',
        commands: normalizeSlashCommandList(raw.commands),
      }
    }
    case 'state_change': {
      const state = parseHostSessionState(raw.state)
      const permissionMode = parseHostPermissionMode(raw.permissionMode)
      const model = nonEmptyString(raw.model)
      const effort = nonEmptyString(raw.effort)
      const title = nonEmptyString(raw.title)
      const configOptions = normalizeConfigOptionsList(raw.configOptions)
      return {
        ...base,
        kind: 'state_change',
        ...(state !== undefined ? { state } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(configOptions !== undefined ? { configOptions } : {}),
      }
    }
    case 'usage': {
      const contextUsedTokens = finiteNumber(raw.contextUsedTokens)
      const contextWindowTokens = finiteNumber(raw.contextWindowTokens)
      const inputTokens = finiteNumber(raw.inputTokens)
      const outputTokens = finiteNumber(raw.outputTokens)
      const cachedReadTokens = finiteNumber(raw.cachedReadTokens)
      const cachedWriteTokens = finiteNumber(raw.cachedWriteTokens)
      const cacheReadTokens = finiteNumber(raw.cacheReadTokens)
      const cacheWriteTokens = finiteNumber(raw.cacheWriteTokens)
      const cacheHitPct = finiteNumber(raw.cacheHitPct)
      const thoughtTokens = finiteNumber(raw.thoughtTokens)
      const totalTokens = finiteNumber(raw.totalTokens)
      const rawCurrency = nonEmptyString(raw.costCurrency)
      const costCurrency = rawCurrency ? rawCurrency.toUpperCase() : undefined
      const rawCostUsd = finiteNumber(raw.costUsd)
      const costUsd =
        rawCostUsd !== undefined &&
        rawCostUsd >= 0 &&
        (costCurrency === undefined || costCurrency === 'USD')
          ? rawCostUsd
          : undefined
      const tokPerSec = finiteNumber(raw.tokPerSec) ?? finiteNumber(raw.estimatedTokPerSec)
      const ttftMs = finiteNumber(raw.ttftMs)
      const llmMs = finiteNumber(raw.llmMs)
      const toolMs = finiteNumber(raw.toolMs) ?? finiteNumber(raw.toolDurationMs)
      const durationMs = finiteNumber(raw.durationMs) ?? finiteNumber(raw.totalMs)
      const stopReason = nonEmptyString(raw.stopReason)
      return {
        ...base,
        kind: 'usage',
        ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
        ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
        ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(costCurrency !== undefined ? { costCurrency } : {}),
        ...(tokPerSec !== undefined ? { tokPerSec } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(llmMs !== undefined ? { llmMs } : {}),
        ...(toolMs !== undefined ? { toolMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(stopReason !== undefined ? { stopReason } : {}),
      }
    }
    case 'turn_complete': {
      const stopReason = nonEmptyString(raw.stopReason)
      const error = typeof raw.error === 'string' ? raw.error : undefined
      return {
        ...base,
        kind: 'turn_complete',
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(error !== undefined ? { error } : {}),
      }
    }
    case 'system_notice': {
      const severity = parseMetisNoticeSeverity(raw.severity)
      const title = nonEmptyString(raw.title)
      const label = nonEmptyString(raw.label) ?? title ?? severity
      const detail =
        typeof raw.detail === 'string'
          ? raw.detail
          : typeof raw.message === 'string'
            ? raw.message
            : undefined
      if (!label || detail === undefined) return undefined
      const id = nonEmptyString(raw.id)
      const form = nonEmptyString(raw.form)
      const code = nonEmptyString(raw.code)
      const actionUrl = safeExternalActionUrl(raw.actionUrl)
      const subagentRole = raw.subagentRole === 'system' ? 'system' : undefined
      const isChunk = raw.isChunk === true ? true : undefined
      const senderSessionId = nonEmptyString(raw.senderSessionId)
      return {
        ...base,
        kind: 'system_notice',
        ...(id !== undefined ? { id } : {}),
        label,
        detail,
        ...(form !== undefined ? { form } : {}),
        ...(severity !== undefined ? { severity } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(actionUrl !== undefined ? { actionUrl } : {}),
        ...(subagentRole !== undefined ? { subagentRole } : {}),
        ...(isChunk !== undefined ? { isChunk } : {}),
        ...(senderSessionId !== undefined ? { senderSessionId } : {}),
      }
    }
    case 'compaction_update': {
      const status = parseMetisCompactionStatus(raw.status)
      if (!status) return undefined
      const compactionId = nonEmptyString(raw.compactionId)
      const beforeTokens = finiteNumber(raw.beforeTokens)
      const afterTokens = finiteNumber(raw.afterTokens)
      const summary = typeof raw.summary === 'string' ? raw.summary : undefined
      const errorMessage = nonEmptyString(raw.errorMessage)
      return {
        ...base,
        kind: 'compaction_update',
        ...(compactionId !== undefined ? { compactionId } : {}),
        status,
        ...(beforeTokens !== undefined ? { beforeTokens } : {}),
        ...(afterTokens !== undefined ? { afterTokens } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      }
    }
    case 'quota_update': {
      const quota = normalizeProviderQuotaSnapshot(raw.quota)
      if (!quota) return undefined
      return {
        ...base,
        kind: 'quota_update',
        quota,
      }
    }
    case 'plan_update': {
      const removed = raw.removed === true
      const rawPlan = raw.plan === null ? null : normalizePlanSnapshot(raw.plan)
      const entries = removed
        ? []
        : Array.isArray(raw.entries)
          ? normalizePlanEntries(raw.entries)
          : rawPlan
            ? [...rawPlan.entries]
            : []
      const planId = nonEmptyString(raw.planId) ?? rawPlan?.planId
      const plan: MetisPlanSnapshot | null =
        removed || raw.plan === null
          ? null
          : rawPlan ?? {
              ...(planId !== undefined ? { planId } : {}),
              entries,
              updatedAtMs: base.timestampMs,
            }
      return {
        ...base,
        kind: 'plan_update',
        plan,
        entries,
        ...(planId !== undefined ? { planId } : {}),
        ...(removed ? { removed: true } : {}),
      }
    }
    case 'subagent': {
      const childSessionId = nonEmptyString(raw.childSessionId)
      if (!childSessionId) return undefined
      const driverChildSessionId = nonEmptyString(raw.driverChildSessionId)
      const title = nonEmptyString(raw.title)
      const description = nonEmptyString(raw.description)
      const cwd = nonEmptyString(raw.cwd)
      const state = parseHostSessionState(raw.state)
      const subagentMode =
        typeof raw.subagentMode === 'string' && SESSION_SUBAGENT_MODES.has(raw.subagentMode)
          ? (raw.subagentMode as HostSessionSubagentMode)
          : undefined
      const stopReason = nonEmptyString(raw.stopReason)
      const errorMessage = nonEmptyString(raw.errorMessage)
      const canCancel = typeof raw.canCancel === 'boolean' ? raw.canCancel : undefined
      const source = nonEmptyString(raw.source)
      const model = nonEmptyString(raw.model)
      const effort = nonEmptyString(raw.effort)
      const usage = normalizeUsageSummary(raw.usage)
      return {
        ...base,
        kind: 'subagent',
        childSessionId,
        ...(driverChildSessionId !== undefined ? { driverChildSessionId } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(subagentMode !== undefined ? { subagentMode } : {}),
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...(canCancel !== undefined ? { canCancel } : {}),
        ...(source !== undefined ? { source } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(raw.payload !== undefined ? { payload: raw.payload } : {}),
      }
    }
    case 'cursor_update': {
      const cursorId = nonEmptyString(raw.cursorId)
      if (!cursorId) return undefined
      const messageId = nonEmptyString(raw.messageId)
      const turnIndex = nonNegativeInt(raw.turnIndex)
      return {
        ...base,
        kind: 'cursor_update',
        cursorId,
        ...(messageId !== undefined ? { messageId } : {}),
        ...(turnIndex !== undefined ? { turnIndex } : {}),
      }
    }
    case 'artifact_update': {
      const artifacts = normalizeSessionArtifactsList(raw.artifacts, base.sessionId)
      if (artifacts === undefined) return undefined
      const changedIds = normalizeUniqueStringList(raw.changedIds)
      return {
        ...base,
        kind: 'artifact_update',
        artifacts,
        ...(changedIds !== undefined && changedIds.length > 0 ? { changedIds } : {}),
      }
    }
    default:
      return undefined
  }
}

function normalizeSessionEventsResponse(
  raw: unknown,
  query: HostSessionEventsQuery,
): HostSessionEventsResponse {
  assertNotErrorResponse(raw, 'getSessionEvents')
  const requestedSessionId = requireSessionId(query.sessionId, 'getSessionEvents')
  if (!isRecord(raw)) {
    return {
      sessionId: requestedSessionId,
      protocol: 'dsh',
      events: [],
      lastSeq: nonNegativeInt(query.sinceSeq) ?? 0,
      hasMore: false,
    }
  }

  const sessionId = nonEmptyString(raw.sessionId) ?? requestedSessionId
  const protocol = parseHostEngineProtocol(raw.protocol) ?? 'dsh'
  const events: MetisSessionEvent[] = []
  let maxEventSeq = 0
  if (Array.isArray(raw.events)) {
    for (const item of raw.events) {
      const normalized = normalizeMetisSessionEvent(item, sessionId, protocol)
      if (!normalized) continue
      events.push(normalized)
      if (normalized.seq > maxEventSeq) maxEventSeq = normalized.seq
    }
  }

  const truncated = typeof raw.truncated === 'boolean' ? raw.truncated : undefined
  const fallbackSeq = truncated === true ? maxEventSeq : Math.max(nonNegativeInt(query.sinceSeq) ?? 0, maxEventSeq)
  const lastSeq = nonNegativeInt(raw.lastSeq) ?? fallbackSeq
  const hasMore = Boolean(raw.hasMore)
  const state = parseHostSessionState(raw.state)
  const permissionMode = parseHostPermissionMode(raw.permissionMode)
  const roleId =
    typeof raw.roleId === 'string' && isValidRoleId(raw.roleId) ? raw.roleId : undefined
  const roleName = nonEmptyString(raw.roleName)
  const onAsk = parseMetisOnAskPolicy(raw.onAsk)
  const delegationDepth = nonNegativeInt(raw.delegationDepth)
  const model = nonEmptyString(raw.model)
  const effort = nonEmptyString(raw.effort)
  const title = nonEmptyString(raw.title)
  const plan =
    raw.plan === null ? null : raw.plan !== undefined ? normalizePlanSnapshot(raw.plan) : undefined
  const configOptions = normalizeConfigOptionsList(raw.configOptions)
  const pendingQuestions = normalizePendingQuestionsList(raw.pendingQuestions, sessionId)
  const availableCommands = Array.isArray(raw.availableCommands)
    ? normalizeSlashCommandList(raw.availableCommands)
    : undefined
  const pendingPermissions = normalizePendingPermissions(raw.pendingPermissions)
  const usage = normalizeUsageSummary(raw.usage)
  const lastTelemetry = normalizeTelemetrySummary(raw.lastTelemetry)
  const turnTelemetry = normalizeTurnTelemetry(raw.turnTelemetry)
  const quota = normalizeProviderQuotaSnapshot(raw.quota)
  const subagentChildren = normalizeSubagentChildren(raw.subagentChildren)
  const subagentTiming = normalizeSubagentTiming(raw.subagentTiming)
  const subagentLabel = nonEmptyString(raw.subagentLabel)
  const subagentName = nonEmptyString(raw.subagentName)
  const subagentCanCancel =
    typeof raw.subagentCanCancel === 'boolean' ? raw.subagentCanCancel : undefined
  const artifacts = normalizeSessionArtifactsList(raw.artifacts, sessionId)
  const artifactCount = nonNegativeInt(raw.artifactCount)
  const queuedMessages = normalizeQueuedMessagesList(raw.queuedMessages)
  const queuedCount = nonNegativeInt(raw.queuedCount) ?? queuedMessages?.length
  const queuePaused = typeof raw.queuePaused === 'boolean' ? raw.queuePaused : undefined
  const queuePausedReason =
    raw.queuePausedReason === 'host_restart' || raw.queuePausedReason === 'recovery_failed'
      ? raw.queuePausedReason
      : undefined
  const capabilities = isRecord(raw.capabilities)
    ? normalizeCapabilities(raw.capabilities)
    : undefined
  const session = normalizeSessionSummary(raw.session)
  const engine = normalizeEventsEngineSummary(raw.engine)
  const metaVersion = nonEmptyString(raw.metaVersion)

  return {
    sessionId,
    protocol,
    events,
    lastSeq,
    hasMore,
    ...(truncated !== undefined ? { truncated } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(roleId !== undefined ? { roleId } : {}),
    ...(roleName !== undefined ? { roleName } : {}),
    ...(onAsk !== undefined ? { onAsk } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(configOptions !== undefined ? { configOptions } : {}),
    ...(pendingQuestions !== undefined ? { pendingQuestions } : {}),
    ...(availableCommands !== undefined ? { availableCommands } : {}),
    ...(pendingPermissions !== undefined ? { pendingPermissions } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(lastTelemetry !== undefined ? { lastTelemetry } : {}),
    ...(turnTelemetry !== undefined ? { turnTelemetry } : {}),
    ...(quota !== undefined ? { quota } : {}),
    ...(subagentChildren !== undefined ? { subagentChildren } : {}),
    ...(subagentTiming !== undefined ? { subagentTiming } : {}),
    ...(subagentLabel !== undefined ? { subagentLabel } : {}),
    ...(subagentName !== undefined ? { subagentName } : {}),
    ...(delegationDepth !== undefined ? { delegationDepth } : {}),
    ...(subagentCanCancel !== undefined ? { subagentCanCancel } : {}),
    ...(artifactCount !== undefined ? { artifactCount } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(queuedCount !== undefined ? { queuedCount } : {}),
    ...(queuedMessages !== undefined ? { queuedMessages } : {}),
    ...(queuePaused !== undefined ? { queuePaused } : {}),
    ...(queuePausedReason !== undefined ? { queuePausedReason } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(session !== undefined ? { session } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(metaVersion !== undefined ? { metaVersion } : {}),
  }
}

/** Build the GET/DELETE path + encoded query string for `METIS_RUNTIME_ROUTES.roles` by role ID. */
export function buildRolePath(id: string): string {
  const validId = requireRoleId(id, 'buildRolePath')
  const params = new URLSearchParams()
  params.set('id', validId)
  return `${METIS_RUNTIME_ROUTES.roles}?${params.toString()}`
}

/** Build the GET path + encoded query string for `METIS_RUNTIME_ROUTES.skills`. */
export function buildSkillsListPath(query?: {
  readonly cwd?: string
  readonly roleId?: string
  readonly includeDisabled?: boolean
}): string {
  if (!query) return METIS_RUNTIME_ROUTES.skills
  const params = new URLSearchParams()
  const cwd = nonEmptyString(query.cwd)
  const roleId = nonEmptyString(query.roleId)
  if (cwd) params.set('cwd', cwd)
  if (roleId) params.set('roleId', roleId)
  if (query.includeDisabled === false) params.set('includeDisabled', '0')
  const qs = params.toString()
  return qs.length > 0 ? `${METIS_RUNTIME_ROUTES.skills}?${qs}` : METIS_RUNTIME_ROUTES.skills
}

/** Build the GET/DELETE path + encoded query string for one skill on `METIS_RUNTIME_ROUTES.skills`. */
export function buildSkillDetailPath(query: {
  readonly name: string
  readonly cwd?: string
}): string {
  const name = nonEmptyString(query.name)
  if (!name) {
    throw new Error('metis-client: buildSkillDetailPath requires a non-empty skill name')
  }
  const params = new URLSearchParams()
  params.set('name', name)
  const cwd = nonEmptyString(query.cwd)
  if (cwd) params.set('cwd', cwd)
  return `${METIS_RUNTIME_ROUTES.skills}?${params.toString()}`
}

/** Build the GET/PUT path + optional encoded `cwd` query string for `METIS_RUNTIME_ROUTES.envSettings`. */
export function buildEnvSettingsPath(options?: { readonly cwd?: string }): string {
  const cwd = nonEmptyString(options?.cwd)
  if (!cwd) return METIS_RUNTIME_ROUTES.envSettings
  const params = new URLSearchParams()
  params.set('cwd', cwd)
  return `${METIS_RUNTIME_ROUTES.envSettings}?${params.toString()}`
}

/** Build the GET/DELETE path + encoded query string for `METIS_RUNTIME_ROUTES.sessionGrants`. */
export function buildSessionGrantsPath(sessionId: string, grantId?: string): string {
  const validSessionId = requireSessionId(sessionId, 'buildSessionGrantsPath')
  const params = new URLSearchParams()
  params.set('sessionId', validSessionId)
  if (grantId !== undefined) {
    const validGrantId = nonEmptyString(grantId)
    if (!validGrantId) {
      throw new Error(
        'metis-client: buildSessionGrantsPath grantId must be a non-empty string when provided',
      )
    }
    params.set('grantId', validGrantId)
  }
  return `${METIS_RUNTIME_ROUTES.sessionGrants}?${params.toString()}`
}

/** Build the GET path + encoded query string for `METIS_RUNTIME_ROUTES.engineAuthStatus`. */
export function buildEngineAuthStatusPath(query: HostEngineAuthStatusQuery): string {
  const engineId = requireEngineId(query.engineId, 'buildEngineAuthStatusPath')
  const params = new URLSearchParams()
  params.set('engineId', engineId)
  if (query.refresh === true) {
    params.set('refresh', '1')
  }
  return `${METIS_RUNTIME_ROUTES.engineAuthStatus}?${params.toString()}`
}

/** Build the GET path + encoded query string for `METIS_RUNTIME_ROUTES.engineAuthTerminal`. */
export function buildAuthTerminalPollPath(query: HostAuthTerminalPollQuery): string {
  const loginSessionId = requireLoginSessionId(query.loginSessionId, 'buildAuthTerminalPollPath')
  const params = new URLSearchParams()
  params.set('loginSessionId', loginSessionId)
  const afterSeq = nonNegativeInt(query.afterSeq)
  if (afterSeq !== undefined) {
    params.set('afterSeq', String(afterSeq))
  }
  return `${METIS_RUNTIME_ROUTES.engineAuthTerminal}?${params.toString()}`
}

/** Build the DELETE path + encoded query string for `METIS_RUNTIME_ROUTES.engineAuthTerminal`. */
export function buildAuthTerminalCancelPath(req: HostAuthTerminalCancelRequest): string {
  const loginSessionId = requireLoginSessionId(req.loginSessionId, 'buildAuthTerminalCancelPath')
  const params = new URLSearchParams()
  params.set('loginSessionId', loginSessionId)
  return `${METIS_RUNTIME_ROUTES.engineAuthTerminal}?${params.toString()}`
}

/** Build the GET path + encoded query string for `METIS_RUNTIME_ROUTES.commands`. */
export function buildSlashCommandsListPath(query?: SlashCommandListQuery): string {
  if (!query) return METIS_RUNTIME_ROUTES.commands
  const params = new URLSearchParams()
  const sessionId = nonEmptyString(query.sessionId)
  const provider = nonEmptyString(query.provider)
  const cwd = nonEmptyString(query.cwd)
  if (sessionId) params.set('sessionId', sessionId)
  if (provider) params.set('provider', provider)
  if (cwd) params.set('cwd', cwd)
  const qs = params.toString()
  return qs.length > 0 ? `${METIS_RUNTIME_ROUTES.commands}?${qs}` : METIS_RUNTIME_ROUTES.commands
}

/** Build the GET path + optional query string for `METIS_RUNTIME_ROUTES.sessions`. */
export function buildSessionsListPath(query?: HostSessionsListQuery): string {
  if (!query) return METIS_RUNTIME_ROUTES.sessions
  const params = new URLSearchParams()
  if (query.includeSidecar === true) {
    params.set('includeSidecar', '1')
  }
  if (query.afterCatalogSeq !== undefined) {
    if (
      typeof query.afterCatalogSeq !== 'number' ||
      !Number.isInteger(query.afterCatalogSeq) ||
      query.afterCatalogSeq < 0
    ) {
      throw new Error(
        `metis-client: listSessions afterCatalogSeq must be a non-negative integer (got ${String(query.afterCatalogSeq)})`,
      )
    }
    params.set('afterCatalogSeq', String(query.afterCatalogSeq))
  }
  if (query.waitMs !== undefined) {
    if (
      typeof query.waitMs !== 'number' ||
      !Number.isInteger(query.waitMs) ||
      query.waitMs < 0
    ) {
      throw new Error(
        `metis-client: listSessions waitMs must be a non-negative integer (got ${String(query.waitMs)})`,
      )
    }
    if (query.waitMs > 0) {
      params.set('waitMs', String(query.waitMs))
    }
  }
  const qs = params.toString()
  return qs.length > 0 ? `${METIS_RUNTIME_ROUTES.sessions}?${qs}` : METIS_RUNTIME_ROUTES.sessions
}

/** Build the GET path + encoded query string for `METIS_RUNTIME_ROUTES.sessionEvents`. */
export function buildSessionEventsPath(query: HostSessionEventsQuery): string {
  const sessionId = requireSessionId(query.sessionId, 'buildSessionEventsPath')
  const params = new URLSearchParams()
  params.set('sessionId', sessionId)
  const sinceSeq = nonNegativeInt(query.sinceSeq)
  if (sinceSeq !== undefined) {
    params.set('sinceSeq', String(sinceSeq))
  }
  const limit = nonNegativeInt(query.limit)
  if (limit !== undefined && limit > 0) {
    params.set('limit', String(limit))
  }
  const waitMs = nonNegativeInt(query.waitMs)
  if (waitMs !== undefined && waitMs > 0) {
    params.set('waitMs', String(waitMs))
  }
  if (query.includeMeta === false) {
    params.set('includeMeta', '0')
  }
  const metaVersion = nonEmptyString(query.metaVersion)
  if (metaVersion !== undefined) {
    params.set('metaVersion', metaVersion)
  }
  return `${METIS_RUNTIME_ROUTES.sessionEvents}?${params.toString()}`
}

/** Build the GET path + encoded query string for `METIS_RUNTIME_ROUTES.sessionAttachment`. */
export function buildSessionAttachmentPath(req: HostSessionAttachmentRequest): string {
  const sessionId = requireSessionId(req.sessionId, 'buildSessionAttachmentPath')
  const attachmentId = nonEmptyString(req.attachmentId)
  if (!attachmentId) {
    throw new Error('metis-client: buildSessionAttachmentPath requires a non-empty attachmentId')
  }
  const params = new URLSearchParams()
  params.set('sessionId', sessionId)
  params.set('attachmentId', attachmentId)
  const mediaType = nonEmptyString(req.mediaType)
  if (mediaType) params.set('mediaType', mediaType)
  const bytes = nonNegativeInt(req.bytes)
  if (bytes !== undefined) params.set('bytes', String(bytes))
  const width = nonNegativeInt(req.width)
  if (width !== undefined) params.set('width', String(width))
  const height = nonNegativeInt(req.height)
  if (height !== undefined) params.set('height', String(height))
  const name = nonEmptyString(req.name)
  if (name) params.set('name', name)
  const originalWidth = nonNegativeInt(req.originalWidth)
  if (originalWidth !== undefined) params.set('originalWidth', String(originalWidth))
  const originalHeight = nonNegativeInt(req.originalHeight)
  if (originalHeight !== undefined) params.set('originalHeight', String(originalHeight))
  return `${METIS_RUNTIME_ROUTES.sessionAttachment}?${params.toString()}`
}

/** Build the GET path + encoded query string for `METIS_RUNTIME_ROUTES.sessionArtifacts`. */
export function buildSessionArtifactsPath(
  query: HostSessionArtifactsQuery | HostSessionArtifactReadQuery,
): string {
  const sessionId = requireSessionId(query.sessionId, 'buildSessionArtifactsPath')
  const params = new URLSearchParams()
  params.set('sessionId', sessionId)
  if ('artifactId' in query) {
    const artifactId = nonEmptyString(query.artifactId)
    if (artifactId !== undefined) {
      params.set('artifactId', artifactId)
    }
  }
  if ('relativePath' in query) {
    const relativePath = nonEmptyString(query.relativePath)
    if (relativePath !== undefined) {
      params.set('relativePath', relativePath)
    }
  }
  return `${METIS_RUNTIME_ROUTES.sessionArtifacts}?${params.toString()}`
}

/**
 * Create a lightweight, UI-framework-agnostic client for the unified Metis host
 * runtime HTTP endpoints (engines, slash commands, sessions lifecycle, config,
 * permission modes, and session event streams).
 */
export function createMetisRuntimeClient(transport: RuntimeJsonTransport): MetisRuntimeClient {
  return {
    async listEngines(): Promise<HostEnginesListResponse> {
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.engines)
      return normalizeEnginesListResponse(raw)
    },

    async getQuotas(): Promise<HostQuotasResponse> {
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.quotas)
      assertNotErrorResponse(raw, 'getQuotas')
      return normalizeHostQuotasResponse(raw)
    },

    async refreshQuotas(req?: HostQuotaRefreshRequest): Promise<HostQuotasResponse> {
      const payload: Record<string, unknown> = {}
      const sourceKey = nonEmptyString(req?.sourceKey)
      if (sourceKey !== undefined) payload.sourceKey = sourceKey
      if (req?.mode === 'manual' || req?.mode === 'auto') payload.mode = req.mode
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.quotas, jsonPostInit(payload))
      assertNotErrorResponse(raw, 'refreshQuotas')
      return normalizeHostQuotasResponse(raw)
    },

    async getMcpCatalog(): Promise<HostMcpCatalogResponse> {
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.mcpCatalog)
      assertNotErrorResponse(raw, 'getMcpCatalog')
      return normalizeMcpCatalogResponse(raw)
    },

    async setEngineMcpDefaults(
      req: HostEngineMcpDefaultsRequest,
    ): Promise<HostEngineMcpDefaultsResponse> {
      const engineId = requireEngineId(req.engineId, 'setEngineMcpDefaults')
      if (!Array.isArray(req.serverNames)) {
        throw new Error('metis-client: setEngineMcpDefaults requires a serverNames array')
      }
      const serverNames = normalizeUniqueStringList(req.serverNames) ?? []
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.mcpCatalog,
        jsonPostInit({ engineId, serverNames }),
      )
      const ok = isRecord(raw) && typeof raw.ok === 'boolean' ? raw.ok : false
      const resolvedEngineId =
        (isRecord(raw) ? nonEmptyString(raw.engineId) : undefined) ?? engineId
      const resolvedServerNames =
        (isRecord(raw) ? normalizeUniqueStringList(raw.serverNames) : undefined) ?? serverNames
      const totalEstimatedBytes = isRecord(raw)
        ? nonNegativeInt(raw.totalEstimatedBytes)
        : undefined
      const maxMcpSchemaBytes = isRecord(raw) ? positiveInt(raw.maxMcpSchemaBytes) : undefined
      const message = isRecord(raw)
        ? (nonEmptyString(raw.message) ?? nonEmptyString(raw.error))
        : undefined
      return {
        ok,
        engineId: resolvedEngineId,
        serverNames: resolvedServerNames,
        ...(totalEstimatedBytes !== undefined ? { totalEstimatedBytes } : {}),
        ...(maxMcpSchemaBytes !== undefined ? { maxMcpSchemaBytes } : {}),
        ...(message !== undefined ? { message } : {}),
      }
    },

    async listRoles(): Promise<{ roles: MetisRoleSpec[] }> {
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.roles)
      assertNotErrorResponse(raw, 'listRoles')
      if (!isRecord(raw) || !Array.isArray(raw.roles)) {
        throw new Error('metis-client: listRoles response missing roles array')
      }
      const roles = raw.roles.map((item, idx) =>
        parseStrictRoleSpec(item, `listRoles roles[${idx}]`),
      )
      return { roles }
    },

    async getRole(id: string): Promise<{ role: MetisRoleSpec; markdown: string }> {
      const validId = requireRoleId(id, 'getRole')
      const raw = await transport.fetchJson(buildRolePath(validId))
      return parseStrictRoleDetailResponse(raw, 'getRole')
    },

    async saveRole(input: {
      readonly spec?: MetisRoleSpec
      readonly markdown?: string
      readonly patch?: MetisRoleOverridePatch
    }): Promise<{ role: MetisRoleSpec; markdown: string }> {
      if (
        !isRecord(input) ||
        (input.spec === undefined && input.markdown === undefined && input.patch === undefined)
      ) {
        throw new Error('metis-client: saveRole requires spec, patch, or markdown')
      }
      const payload: Record<string, unknown> = {}
      if (input.spec !== undefined) {
        payload.spec = parseStrictRoleSpec(input.spec, 'saveRole')
      }
      if (input.patch !== undefined) {
        try {
          payload.patch = parseMetisRoleOverridePatch(input.patch)
        } catch (err) {
          throw new Error(
            `metis-client: saveRole invalid patch: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      if (input.markdown !== undefined) {
        if (typeof input.markdown !== 'string' || input.markdown.trim().length === 0) {
          throw new Error('metis-client: saveRole markdown must be a non-empty string')
        }
        payload.markdown = input.markdown
      }
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.roles, jsonPutInit(payload))
      return parseStrictRoleDetailResponse(raw, 'saveRole')
    },

    async deleteRole(
      id: string,
    ): Promise<{ deleted: true; id: string; revertedToBuiltin: boolean }> {
      const validId = requireRoleId(id, 'deleteRole')
      const raw = await transport.fetchJson(buildRolePath(validId), { method: 'DELETE' })
      assertNotErrorResponse(raw, 'deleteRole')
      if (!isRecord(raw) || raw.deleted !== true) {
        throw new Error('metis-client: deleteRole response missing deleted: true')
      }
      const resolvedId =
        raw.id === undefined ? validId : requireRoleId(raw.id, 'deleteRole response')
      if (typeof raw.revertedToBuiltin !== 'boolean') {
        throw new Error('metis-client: deleteRole response missing revertedToBuiltin boolean')
      }
      return {
        deleted: true,
        id: resolvedId,
        revertedToBuiltin: raw.revertedToBuiltin,
      }
    },

    async listSkills(query?: {
      readonly cwd?: string
      readonly roleId?: string
      readonly includeDisabled?: boolean
    }): Promise<RuntimeSkillsListResponse> {
      const raw = await transport.fetchJson(buildSkillsListPath(query))
      assertNotErrorResponse(raw, 'listSkills')
      if (!isRecord(raw) || !Array.isArray(raw.skills)) {
        throw new Error('metis-client: listSkills response missing skills array')
      }
      return raw as unknown as RuntimeSkillsListResponse
    },

    async getSkill(query: {
      readonly name: string
      readonly cwd?: string
    }): Promise<RuntimeSkillGetResponse> {
      const raw = await transport.fetchJson(buildSkillDetailPath(query))
      assertNotErrorResponse(raw, 'getSkill')
      if (!isRecord(raw) || !isRecord(raw.skill)) {
        throw new Error('metis-client: getSkill response missing skill')
      }
      return raw as unknown as RuntimeSkillGetResponse
    },

    async mutateSkill(req: RuntimeSkillMutateRequest): Promise<RuntimeSkillMutateResponse> {
      const name = nonEmptyString(req.name)
      if (!name) {
        throw new Error('metis-client: mutateSkill requires a non-empty skill name')
      }
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.skills, jsonPutInit({ ...req, name }))
      assertNotErrorResponse(raw, 'mutateSkill')
      if (!isRecord(raw) || !isRecord(raw.skill)) {
        throw new Error('metis-client: mutateSkill response missing skill')
      }
      return raw as unknown as RuntimeSkillMutateResponse
    },

    async deleteSkill(query: {
      readonly name: string
      readonly cwd?: string
    }): Promise<RuntimeSkillDeleteResponse> {
      const raw = await transport.fetchJson(buildSkillDetailPath(query), { method: 'DELETE' })
      assertNotErrorResponse(raw, 'deleteSkill')
      if (!isRecord(raw) || raw.deleted !== true) {
        throw new Error('metis-client: deleteSkill response missing deleted: true')
      }
      return raw as unknown as RuntimeSkillDeleteResponse
    },

    async previewInstallSkill(
      req: RuntimeSkillInstallPreviewRequest,
    ): Promise<RuntimeSkillInstallPreviewResponse> {
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.skillsInstall,
        jsonPostInit({ ...req, phase: 'preview' }),
      )
      assertNotErrorResponse(raw, 'previewInstallSkill')
      if (!isRecord(raw) || !nonEmptyString(raw.stageId) || !Array.isArray(raw.candidates)) {
        throw new Error('metis-client: previewInstallSkill response missing stageId or candidates')
      }
      return raw as unknown as RuntimeSkillInstallPreviewResponse
    },

    async applyInstallSkill(
      req: RuntimeSkillInstallApplyRequest,
    ): Promise<RuntimeSkillInstallApplyResponse> {
      if (!nonEmptyString(req.stageId) || !Array.isArray(req.selectedNames)) {
        throw new Error('metis-client: applyInstallSkill requires stageId and selectedNames')
      }
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.skillsInstall,
        jsonPostInit({ ...req, phase: 'apply' }),
      )
      assertNotErrorResponse(raw, 'applyInstallSkill')
      if (!isRecord(raw) || !Array.isArray(raw.installed)) {
        throw new Error('metis-client: applyInstallSkill response missing installed array')
      }
      return raw as unknown as RuntimeSkillInstallApplyResponse
    },

    async checkSkillUpdates(
      req: RuntimeSkillCheckUpdatesRequest = {},
    ): Promise<RuntimeSkillCheckUpdatesResponse> {
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.skillsCheckUpdates,
        jsonPostInit(req),
      )
      assertNotErrorResponse(raw, 'checkSkillUpdates')
      if (!isRecord(raw) || !Array.isArray(raw.entries)) {
        throw new Error('metis-client: checkSkillUpdates response missing entries')
      }
      return raw as unknown as RuntimeSkillCheckUpdatesResponse
    },

    async previewSkillUpdate(
      req: RuntimeSkillUpdatePreviewRequest,
    ): Promise<RuntimeSkillUpdatePreviewResponse> {
      if (!nonEmptyString(req.name)) {
        throw new Error('metis-client: previewSkillUpdate requires skill name')
      }
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.skillsUpdate,
        jsonPostInit({ ...req, phase: 'preview' }),
      )
      assertNotErrorResponse(raw, 'previewSkillUpdate')
      if (!isRecord(raw) || !nonEmptyString(raw.stageId)) {
        throw new Error('metis-client: previewSkillUpdate response missing stageId')
      }
      return raw as unknown as RuntimeSkillUpdatePreviewResponse
    },

    async applySkillUpdate(
      req: RuntimeSkillUpdateApplyRequest,
    ): Promise<RuntimeSkillUpdateApplyResponse> {
      if (!nonEmptyString(req.stageId) || !nonEmptyString(req.name)) {
        throw new Error('metis-client: applySkillUpdate requires stageId and name')
      }
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.skillsUpdate,
        jsonPostInit({ ...req, phase: 'apply' }),
      )
      assertNotErrorResponse(raw, 'applySkillUpdate')
      if (!isRecord(raw) || !isRecord(raw.skill)) {
        throw new Error('metis-client: applySkillUpdate response missing skill')
      }
      return raw as unknown as RuntimeSkillUpdateApplyResponse
    },

    async discoverLocalSkills(
      req: RuntimeSkillDiscoverLocalRequest = {},
    ): Promise<RuntimeSkillDiscoverLocalResponse> {
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.skillsDiscoverLocal,
        jsonPostInit(req),
      )
      assertNotErrorResponse(raw, 'discoverLocalSkills')
      if (!isRecord(raw) || !Array.isArray(raw.candidates)) {
        throw new Error('metis-client: discoverLocalSkills response missing candidates')
      }
      return raw as unknown as RuntimeSkillDiscoverLocalResponse
    },

    async auditSkill(req: RuntimeSkillAuditRequest): Promise<RuntimeSkillAuditResponse> {
      if (!nonEmptyString(req.name)) {
        throw new Error('metis-client: auditSkill requires skill name')
      }
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.skillsAudit, jsonPostInit(req))
      assertNotErrorResponse(raw, 'auditSkill')
      if (!isRecord(raw) || !isRecord(raw.audit)) {
        throw new Error('metis-client: auditSkill response missing audit')
      }
      return raw as unknown as RuntimeSkillAuditResponse
    },

    async getPermissionsBaseline(): Promise<{ baseline: MetisGlobalPermissionBaseline }> {
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.permissionsBaseline)
      return parseStrictPermissionsBaselineResponse(raw, 'getPermissionsBaseline')
    },

    async savePermissionsBaseline(
      baseline: MetisGlobalPermissionBaseline,
    ): Promise<{ baseline: MetisGlobalPermissionBaseline }> {
      const validBaseline = parseStrictPermissionsBaseline(baseline, 'savePermissionsBaseline')
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.permissionsBaseline,
        jsonPutInit({ baseline: validBaseline }),
      )
      return parseStrictPermissionsBaselineResponse(raw, 'savePermissionsBaseline')
    },

    async getEnvSettings(options?: {
      readonly cwd?: string
    }): Promise<MetisEnvSettingsResponse> {
      const raw = await transport.fetchJson(buildEnvSettingsPath(options))
      return parseStrictEnvSettingsResponse(raw, 'getEnvSettings')
    },

    async saveEnvSettings(
      patch: MetisUpdateEnvSettingsRequest,
      options?: { readonly cwd?: string },
    ): Promise<MetisEnvSettingsResponse> {
      let normalizedPatch: MetisUpdateEnvSettingsRequest
      try {
        normalizedPatch = parseMetisUpdateEnvSettingsRequest(patch)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        throw new Error(`metis-client: saveEnvSettings invalid patch: ${detail}`)
      }
      const raw = await transport.fetchJson(
        buildEnvSettingsPath(options),
        jsonPutInit(normalizedPatch),
      )
      return parseStrictEnvSettingsResponse(raw, 'saveEnvSettings')
    },

    async getDefaultModelConfig(): Promise<HostDefaultModelResponse> {
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.defaultModel)
      return parseStrictHostDefaultModelResponse(raw, 'getDefaultModelConfig')
    },

    async saveDefaultModelConfig(
      req: HostDefaultModelUpdateRequest,
    ): Promise<HostDefaultModelResponse> {
      let normalized: HostDefaultModelUpdateRequest
      try {
        normalized = parseHostDefaultModelUpdateRequest(req)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        throw new Error(`metis-client: saveDefaultModelConfig invalid request: ${detail}`)
      }
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.defaultModel,
        jsonPutInit(normalized),
      )
      return parseStrictHostDefaultModelResponse(raw, 'saveDefaultModelConfig')
    },

    async getFastModelConfig(): Promise<FastModelConfigResponse> {
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.fastModel)
      return parseStrictFastModelConfigResponse(raw, 'getFastModelConfig')
    },

    async saveFastModelConfig(
      config: FastModelConfigUpdateRequest,
    ): Promise<FastModelConfigResponse> {
      const normalized = parseFastModelConfigUpdateRequest(config)
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.fastModel,
        jsonPutInit(normalized),
      )
      return parseStrictFastModelConfigResponse(raw, 'saveFastModelConfig')
    },

    async suggestFastSlots(
      req: FastSlotsRequest,
      options?: { readonly signal?: AbortSignal },
    ): Promise<FastSlotsResponse> {
      const normalized = parseFastSlotsRequest(req)
      const init: RequestInit = {
        ...jsonPostInit(normalized),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      }
      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.fastSlots, init)
      assertNotErrorResponse(raw, 'suggestFastSlots')
      return parseFastSlotsResponse(raw)
    },

    async listSessionGrants(
      sessionId: string,
    ): Promise<{ sessionId: string; grants: MetisSessionGrant[] }> {
      const validSessionId = requireSessionId(sessionId, 'listSessionGrants')
      const raw = await transport.fetchJson(buildSessionGrantsPath(validSessionId))
      assertNotErrorResponse(raw, 'listSessionGrants')
      if (!isRecord(raw)) {
        throw new Error('metis-client: listSessionGrants response must be an object')
      }
      const resolvedSessionId = resolveStrictResponseSessionId(
        raw,
        validSessionId,
        'listSessionGrants',
      )
      const grants = parseStrictSessionGrantsArray(raw.grants, 'listSessionGrants')
      return { sessionId: resolvedSessionId, grants }
    },

    async addSessionGrant(
      sessionId: string,
      grant: Omit<MetisSessionGrant, 'id' | 'createdAt'> & {
        readonly id?: string
        readonly createdAt?: string
      },
    ): Promise<{ sessionId: string; grant: MetisSessionGrant; grants: MetisSessionGrant[] }> {
      const validSessionId = requireSessionId(sessionId, 'addSessionGrant')
      if (!isRecord(grant)) {
        throw new Error('metis-client: addSessionGrant requires a grant object')
      }
      const validatedGrant = parseStrictSessionGrant(
        {
          ...grant,
          id: grant.id !== undefined ? grant.id : '__pending__',
          createdAt: grant.createdAt !== undefined ? grant.createdAt : '__pending__',
        },
        'addSessionGrant',
      )
      const grantPayload: Omit<MetisSessionGrant, 'id' | 'createdAt'> & {
        readonly id?: string
        readonly createdAt?: string
      } = {
        capability: validatedGrant.capability,
        scopeKey: validatedGrant.scopeKey,
        label: validatedGrant.label,
        ...(validatedGrant.match !== undefined ? { match: validatedGrant.match } : {}),
        ...(grant.id !== undefined ? { id: validatedGrant.id } : {}),
        ...(grant.createdAt !== undefined ? { createdAt: validatedGrant.createdAt } : {}),
      }
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.sessionGrants,
        jsonPostInit({ sessionId: validSessionId, grant: grantPayload }),
      )
      assertNotErrorResponse(raw, 'addSessionGrant')
      if (!isRecord(raw)) {
        throw new Error('metis-client: addSessionGrant response must be an object')
      }
      if (raw.grant === undefined) {
        throw new Error('metis-client: addSessionGrant response missing grant')
      }
      const resolvedSessionId = resolveStrictResponseSessionId(
        raw,
        validSessionId,
        'addSessionGrant',
      )
      const createdGrant = parseStrictSessionGrant(raw.grant, 'addSessionGrant')
      const grants = parseStrictSessionGrantsArray(raw.grants, 'addSessionGrant')
      return { sessionId: resolvedSessionId, grant: createdGrant, grants }
    },

    async revokeSessionGrant(
      sessionId: string,
      grantId?: string,
    ): Promise<{ sessionId: string; revoked: boolean; grants: MetisSessionGrant[] }> {
      const validSessionId = requireSessionId(sessionId, 'revokeSessionGrant')
      const path = buildSessionGrantsPath(validSessionId, grantId)
      const raw = await transport.fetchJson(path, { method: 'DELETE' })
      assertNotErrorResponse(raw, 'revokeSessionGrant')
      if (!isRecord(raw)) {
        throw new Error('metis-client: revokeSessionGrant response must be an object')
      }
      if (typeof raw.revoked !== 'boolean') {
        throw new Error('metis-client: revokeSessionGrant response missing revoked boolean')
      }
      const resolvedSessionId = resolveStrictResponseSessionId(
        raw,
        validSessionId,
        'revokeSessionGrant',
      )
      const grants = parseStrictSessionGrantsArray(raw.grants, 'revokeSessionGrant')
      return { sessionId: resolvedSessionId, revoked: raw.revoked, grants }
    },

    async getEngineAuthStatus(
      query: HostEngineAuthStatusQuery,
    ): Promise<HostEngineAuthStatusResponse> {
      const engineId = requireEngineId(query.engineId, 'getEngineAuthStatus')
      const raw = await transport.fetchJson(buildEngineAuthStatusPath({ ...query, engineId }))
      assertNotErrorResponse(raw, 'getEngineAuthStatus')
      const status =
        (isRecord(raw) ? normalizeEngineAuthStatus(raw.status, engineId) : undefined) ?? {
          engineId,
          supported: false,
          state: 'unknown' as const,
          accounts: [],
          authMethods: [],
          checkedAtMs: 0,
        }
      return { status }
    },

    async authenticateEngine(
      req: HostEngineAuthenticateRequest,
    ): Promise<HostEngineAuthenticateResponse> {
      const engineId = requireEngineId(req.engineId, 'authenticateEngine')
      const methodId = nonEmptyString(req.methodId)
      if (!methodId) {
        throw new Error('metis-client: authenticateEngine requires a non-empty methodId')
      }
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.engineAuthenticate,
        jsonPostInit({ engineId, methodId }),
      )
      const ok = isRecord(raw) && typeof raw.ok === 'boolean' ? raw.ok : false
      const supported = isRecord(raw) && typeof raw.supported === 'boolean' ? raw.supported : ok
      const terminalSession = isRecord(raw)
        ? normalizeAuthTerminalSnapshot(raw.terminalSession)
        : undefined
      const mode: 'agent' | 'terminal' =
        isRecord(raw) && (raw.mode === 'agent' || raw.mode === 'terminal')
          ? raw.mode
          : terminalSession !== undefined
            ? 'terminal'
            : 'agent'
      const status = isRecord(raw) ? normalizeEngineAuthStatus(raw.status, engineId) : undefined
      const verificationUrl = isRecord(raw)
        ? safeExternalActionUrl(raw.verificationUrl)
        : undefined
      const message = isRecord(raw)
        ? (nonEmptyString(raw.message) ?? nonEmptyString(raw.error))
        : undefined
      return {
        ok,
        supported,
        mode,
        ...(status !== undefined ? { status } : {}),
        ...(verificationUrl !== undefined ? { verificationUrl } : {}),
        ...(message !== undefined ? { message } : {}),
        ...(terminalSession !== undefined ? { terminalSession } : {}),
      }
    },

    async logoutEngine(req: HostEngineLogoutRequest): Promise<HostEngineLogoutResponse> {
      const engineId = requireEngineId(req.engineId, 'logoutEngine')
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.engineLogout,
        jsonPostInit({ engineId }),
      )
      const ok = isRecord(raw) && typeof raw.ok === 'boolean' ? raw.ok : false
      const supported = isRecord(raw) && typeof raw.supported === 'boolean' ? raw.supported : ok
      const status = isRecord(raw) ? normalizeEngineAuthStatus(raw.status, engineId) : undefined
      const message = isRecord(raw)
        ? (nonEmptyString(raw.message) ?? nonEmptyString(raw.error))
        : undefined
      return {
        ok,
        supported,
        ...(status !== undefined ? { status } : {}),
        ...(message !== undefined ? { message } : {}),
      }
    },

    async pollAuthTerminal(query: HostAuthTerminalPollQuery): Promise<HostAuthTerminalResponse> {
      const loginSessionId = requireLoginSessionId(query.loginSessionId, 'pollAuthTerminal')
      const raw = await transport.fetchJson(
        buildAuthTerminalPollPath({ ...query, loginSessionId }),
      )
      return normalizeAuthTerminalResponse(raw, loginSessionId, 'pollAuthTerminal')
    },

    async writeAuthTerminal(
      req: HostAuthTerminalWriteRequest,
    ): Promise<HostAuthTerminalResponse> {
      const loginSessionId = requireLoginSessionId(req.loginSessionId, 'writeAuthTerminal')
      if (typeof req.input !== 'string') {
        throw new Error('metis-client: writeAuthTerminal requires string input')
      }
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.engineAuthTerminal,
        jsonPostInit({ loginSessionId, input: req.input }),
      )
      return normalizeAuthTerminalResponse(raw, loginSessionId, 'writeAuthTerminal')
    },

    async cancelAuthTerminal(
      req: HostAuthTerminalCancelRequest,
    ): Promise<HostAuthTerminalResponse> {
      const loginSessionId = requireLoginSessionId(req.loginSessionId, 'cancelAuthTerminal')
      const raw = await transport.fetchJson(
        buildAuthTerminalCancelPath({ loginSessionId }),
        { method: 'DELETE' },
      )
      return normalizeAuthTerminalResponse(raw, loginSessionId, 'cancelAuthTerminal')
    },

    async listCommands(query?: SlashCommandListQuery): Promise<SlashCommandListResponse> {
      const raw = await transport.fetchJson(buildSlashCommandsListPath(query))
      return normalizeSlashCommandListResponse(raw)
    },

    async executeCommand(req: SlashCommandExecuteRequest): Promise<SlashCommandExecuteResult> {
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.commandExecute,
        jsonPostInit({
          sessionId: req.sessionId,
          line: req.line,
        }),
      )
      return normalizeSlashCommandExecuteResult(raw)
    },

    async listSessions(
      query?: HostSessionsListQuery,
      options?: RuntimeRequestOptions,
    ): Promise<HostSessionsListResponse> {
      const path = buildSessionsListPath(query)
      const raw =
        options?.signal !== undefined
          ? await transport.fetchJson(path, { signal: options.signal })
          : await transport.fetchJson(path)
      return normalizeSessionsListResponse(raw)
    },

    async createSession(req: HostCreateSessionRequest = {}): Promise<HostCreateSessionResponse> {
      let permissionMode: HostCreateSessionRequest['permissionMode']
      if (req.permissionMode !== undefined) {
        const parsed = parseHostPermissionMode(req.permissionMode)
        if (!parsed) {
          throw new Error(
            `metis-client: invalid host permission mode "${String(req.permissionMode)}"`,
          )
        }
        permissionMode = parsed
      }

      let roleId: string | undefined
      if (req.roleId !== undefined) {
        if (typeof req.roleId !== 'string' || !isValidRoleId(req.roleId)) {
          throw new Error(`metis-client: invalid roleId "${String(req.roleId)}"`)
        }
        roleId = req.roleId
      }

      let onAsk: MetisOnAskPolicy | undefined
      if (req.onAsk !== undefined) {
        const parsedOnAsk = parseMetisOnAskPolicy(req.onAsk)
        if (!parsedOnAsk) {
          throw new Error(
            `metis-client: invalid onAsk policy "${String(req.onAsk)}" (expected one of ${METIS_ON_ASK_POLICIES.join(', ')})`,
          )
        }
        onAsk = parsedOnAsk
      }

      const payload: Record<string, unknown> = {}
      if (req.provider !== undefined) payload.provider = req.provider
      if (req.cwd !== undefined) payload.cwd = req.cwd
      if (req.workspaceId !== undefined) payload.workspaceId = req.workspaceId
      if (req.sessionId !== undefined) payload.sessionId = req.sessionId
      if (req.agentPreset !== undefined) payload.agentPreset = req.agentPreset
      if (req.title !== undefined) payload.title = req.title
      if (permissionMode !== undefined) payload.permissionMode = permissionMode
      if (roleId !== undefined) payload.roleId = roleId
      if (onAsk !== undefined) payload.onAsk = onAsk
      if (req.model !== undefined) payload.model = req.model
      if (req.reasoningEffort !== undefined) payload.reasoningEffort = req.reasoningEffort
      if (req.additionalDirectories !== undefined && req.additionalDirectories.length > 0) {
        payload.additionalDirectories = req.additionalDirectories
      }
      if (req.mcpServerNames !== undefined) {
        payload.mcpServerNames = normalizeUniqueStringList(req.mcpServerNames) ?? []
      }
      if (req.mcpServers !== undefined && req.mcpServers.length > 0) {
        payload.mcpServers = req.mcpServers
      }
      if (req.isWorktree !== undefined) payload.isWorktree = req.isWorktree
      if (req.mainRepoRoot !== undefined) payload.mainRepoRoot = req.mainRepoRoot
      if (req.branch !== undefined) payload.branch = req.branch
      if (req.origin !== undefined) {
        if (req.origin !== 'subagent' && req.origin !== 'sidecar') {
          throw new Error(`metis-client: invalid session origin "${String(req.origin)}"`)
        }
        payload.origin = req.origin
      }
      if (req.parentSessionId !== undefined) {
        const parentSessionId = nonEmptyString(req.parentSessionId)
        if (!parentSessionId) {
          throw new Error('metis-client: createSession parentSessionId must be a non-empty string')
        }
        payload.parentSessionId = parentSessionId
      }
      if (req.subagentMode !== undefined) {
        if (
          typeof req.subagentMode !== 'string' ||
          !SESSION_SUBAGENT_MODES.has(req.subagentMode)
        ) {
          throw new Error(`metis-client: invalid subagentMode "${String(req.subagentMode)}"`)
        }
        payload.subagentMode = req.subagentMode
      }
      if (req.subagentLabel !== undefined) payload.subagentLabel = req.subagentLabel
      if (req.subagentName !== undefined) payload.subagentName = req.subagentName
      if (req.delegationDepth !== undefined) {
        if (
          typeof req.delegationDepth !== 'number' ||
          !Number.isInteger(req.delegationDepth) ||
          req.delegationDepth < 0
        ) {
          throw new Error(
            'metis-client: createSession delegationDepth must be a non-negative finite integer',
          )
        }
        payload.delegationDepth = req.delegationDepth
      }
      if (req.isDelegatedTurn !== undefined) {
        if (typeof req.isDelegatedTurn !== 'boolean') {
          throw new Error('metis-client: createSession isDelegatedTurn must be a boolean')
        }
        payload.isDelegatedTurn = req.isDelegatedTurn
      }
      if (req.systemPromptAppend !== undefined) {
        if (typeof req.systemPromptAppend !== 'string') {
          throw new Error('metis-client: createSession systemPromptAppend must be a string')
        }
        payload.systemPromptAppend = req.systemPromptAppend
      }
      if (req.workId !== undefined) {
        const workId = nonEmptyString(req.workId)
        if (!workId) {
          throw new Error('metis-client: createSession workId must be a non-empty string')
        }
        payload.workId = workId
      }

      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.sessions, jsonPostInit(payload))
      assertNotErrorResponse(raw, 'createSession')

      const session = isRecord(raw) ? normalizeSessionSummary(raw.session) : undefined
      const sessionId =
        (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ??
        session?.sessionId ??
        nonEmptyString(req.sessionId)
      if (!sessionId) {
        throw new Error('metis-client: createSession response missing sessionId')
      }

      return {
        ok: true,
        sessionId,
        ...(session !== undefined ? { session } : {}),
      }
    },

    async sendPrompt(req: HostSessionPromptRequest): Promise<HostSessionPromptResponse> {
      const sessionId = requireSessionId(req.sessionId, 'sendPrompt')
      let mode: HostSessionPromptRequest['mode']
      if (req.mode !== undefined) {
        const parsed = parseHostPromptDeliveryMode(req.mode)
        if (!parsed) {
          throw new Error(`metis-client: invalid prompt delivery mode "${String(req.mode)}"`)
        }
        mode = parsed
      }

      const payload: Record<string, unknown> = {
        sessionId,
        text: req.text,
      }
      if (req.attachments !== undefined && req.attachments.length > 0) {
        payload.attachments = req.attachments
      }
      if (req.resourceLinks !== undefined && req.resourceLinks.length > 0) {
        payload.resourceLinks = req.resourceLinks
      }
      if (req.contentParts !== undefined && req.contentParts.length > 0) {
        payload.contentParts = req.contentParts
      }
      if (mode !== undefined) payload.mode = mode
      if (req.requestId !== undefined) payload.requestId = req.requestId
      if (req.isSubagent !== undefined) payload.isSubagent = req.isSubagent
      if (req.subagentMode !== undefined) payload.subagentMode = req.subagentMode
      if (req.clientTimeZone !== undefined) payload.clientTimeZone = req.clientTimeZone

      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.sessionPrompt, jsonPostInit(payload))
      assertNotErrorResponse(raw, 'sendPrompt')

      const resolvedSessionId = (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? sessionId
      const accepted = isRecord(raw) && typeof raw.accepted === 'boolean' ? raw.accepted : true
      const turnId = isRecord(raw) ? nonEmptyString(raw.turnId) : undefined
      const queued = isRecord(raw) && typeof raw.queued === 'boolean' ? raw.queued : undefined
      const queueItemId = isRecord(raw) ? nonEmptyString(raw.queueItemId) : undefined

      return {
        ok: true,
        accepted,
        sessionId: resolvedSessionId,
        ...(turnId !== undefined ? { turnId } : {}),
        ...(queued !== undefined ? { queued } : {}),
        ...(queueItemId !== undefined ? { queueItemId } : {}),
      }
    },

    async updateSessionQueue(
      req: HostSessionQueueUpdateRequest,
    ): Promise<HostSessionQueueUpdateResponse> {
      const sessionId = requireSessionId(req.sessionId, 'updateSessionQueue')
      const itemId = nonEmptyString(req.itemId) ?? ''
      if (!itemId && req.action.kind !== 'resume_queue') {
        throw new Error('metis-client: updateSessionQueue requires a non-empty itemId')
      }
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.sessionQueue,
        jsonPostInit({
          sessionId,
          itemId,
          action: req.action,
        }),
      )
      assertNotErrorResponse(raw, 'updateSessionQueue')
      const resolvedSessionId = (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? sessionId
      const removed = isRecord(raw) && typeof raw.removed === 'boolean' ? raw.removed : undefined
      const queuedMessages = isRecord(raw)
        ? normalizeQueuedMessagesList(raw.queuedMessages)
        : undefined
      const queuedCount =
        (isRecord(raw) ? nonNegativeInt(raw.queuedCount) : undefined) ?? queuedMessages?.length
      const queuePaused =
        isRecord(raw) && typeof raw.queuePaused === 'boolean' ? raw.queuePaused : undefined
      const queuePausedReason =
        isRecord(raw) &&
        (raw.queuePausedReason === 'host_restart' || raw.queuePausedReason === 'recovery_failed')
          ? raw.queuePausedReason
          : undefined
      return {
        ok: true,
        sessionId: resolvedSessionId,
        ...(removed !== undefined ? { removed } : {}),
        ...(queuedCount !== undefined ? { queuedCount } : {}),
        ...(queuedMessages !== undefined ? { queuedMessages } : {}),
        ...(queuePaused !== undefined ? { queuePaused } : {}),
        ...(queuePausedReason !== undefined ? { queuePausedReason } : {}),
      }
    },

    async cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse> {
      const sessionId = requireSessionId(req.sessionId, 'cancelSession')
      const payload: Record<string, unknown> = { sessionId }
      if (req.isSubagent !== undefined) payload.isSubagent = req.isSubagent

      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.sessionCancel, jsonPostInit(payload))
      assertNotErrorResponse(raw, 'cancelSession')

      const resolvedSessionId = (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? sessionId
      const cancelled = isRecord(raw) && typeof raw.cancelled === 'boolean' ? raw.cancelled : true

      return {
        ok: true,
        sessionId: resolvedSessionId,
        cancelled,
      }
    },

    async setSessionConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse> {
      const sessionId = requireSessionId(req.sessionId, 'setSessionConfig')
      const payload: Record<string, unknown> = { sessionId }
      if (req.provider !== undefined) payload.provider = req.provider
      if (req.model !== undefined) payload.model = req.model
      if (req.reasoningEffort !== undefined) payload.reasoningEffort = req.reasoningEffort
      if (req.configId !== undefined) payload.configId = req.configId
      if (req.value !== undefined) payload.value = req.value

      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.sessionConfig, jsonPostInit(payload))
      assertNotErrorResponse(raw, 'setSessionConfig')

      const resolvedSessionId = (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? sessionId
      const provider =
        (isRecord(raw) ? nonEmptyString(raw.provider) : undefined) ?? nonEmptyString(req.provider)
      const model =
        (isRecord(raw) ? nonEmptyString(raw.model) : undefined) ?? nonEmptyString(req.model)
      const reasoningEffort =
        (isRecord(raw) ? nonEmptyString(raw.reasoningEffort) : undefined) ??
        nonEmptyString(req.reasoningEffort)
      const configOptions = isRecord(raw) ? normalizeConfigOptionsList(raw.configOptions) : undefined
      const session = isRecord(raw) ? normalizeSessionSummary(raw.session) : undefined

      return {
        ok: true,
        sessionId: resolvedSessionId,
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(configOptions !== undefined ? { configOptions } : {}),
        ...(session !== undefined ? { session } : {}),
      }
    },

    async setPermissionMode(
      req: HostSetPermissionModeRequest,
    ): Promise<HostSetPermissionModeResponse> {
      const requestedMode = parseHostPermissionMode(req.mode)
      if (!requestedMode) {
        throw new Error(`metis-client: invalid host permission mode "${String(req.mode)}"`)
      }
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.sessionPermissionMode,
        jsonPostInit({
          sessionId: req.sessionId,
          mode: requestedMode,
        }),
      )
      assertNotErrorResponse(raw, 'setPermissionMode')
      const sessionId = (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? req.sessionId
      const mode = (isRecord(raw) ? parseHostPermissionMode(raw.mode) : undefined) ?? requestedMode
      return {
        ok: true,
        sessionId,
        mode,
      }
    },

    async respondPermission(
      req: HostRespondPermissionRequest,
    ): Promise<HostRespondPermissionResponse> {
      const sessionId = requireSessionId(req.sessionId, 'respondPermission')
      const requestId = nonEmptyString(req.requestId)
      if (!requestId) {
        throw new Error('metis-client: respondPermission requires a non-empty requestId')
      }
      const decision = parseHostPermissionDecision(req.decision)
      if (!decision) {
        throw new Error(`metis-client: invalid permission decision "${String(req.decision)}"`)
      }

      const payload: Record<string, unknown> = {
        sessionId,
        requestId,
        decision,
      }
      const optionId = nonEmptyString(req.optionId)
      if (optionId !== undefined) payload.optionId = optionId
      if (req.rememberSession !== undefined) payload.rememberSession = req.rememberSession

      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.sessionPermission,
        jsonPostInit(payload),
      )
      assertNotErrorResponse(raw, 'respondPermission')

      const resolvedSessionId =
        (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? sessionId
      const resolvedRequestId =
        (isRecord(raw) ? nonEmptyString(raw.requestId) : undefined) ?? requestId
      const resolvedDecision =
        (isRecord(raw) ? nonEmptyString(raw.decision) : undefined) ?? decision
      const session = isRecord(raw) ? normalizeSessionSummary(raw.session) : undefined

      return {
        ok: true,
        sessionId: resolvedSessionId,
        requestId: resolvedRequestId,
        decision: resolvedDecision,
        ...(session !== undefined ? { session } : {}),
      }
    },

    async replyQuestion(
      req: HostSessionQuestionReplyRequest,
    ): Promise<HostSessionQuestionReplyResponse> {
      const sessionId = requireSessionId(req.sessionId, 'replyQuestion')
      const requestId = nonEmptyString(req.requestId)
      if (!requestId) {
        throw new Error('metis-client: replyQuestion requires a non-empty requestId')
      }
      let action = req.action
      if (action !== undefined) {
        const parsed = parseMetisElicitationAction(action)
        if (!parsed) {
          throw new Error(`metis-client: invalid elicitation action "${String(req.action)}"`)
        }
        action = parsed
      }

      const payload: Record<string, unknown> = { sessionId, requestId }
      if (action !== undefined) payload.action = action
      if (req.content !== undefined) payload.content = req.content
      if (req.answers !== undefined) payload.answers = req.answers

      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.sessionQuestion,
        jsonPostInit(payload),
      )
      assertNotErrorResponse(raw, 'replyQuestion')

      const resolvedSessionId = (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? sessionId
      const resolvedRequestId = (isRecord(raw) ? nonEmptyString(raw.requestId) : undefined) ?? requestId
      const resolvedAction =
        (isRecord(raw) ? parseMetisElicitationAction(raw.action) : undefined) ?? action
      return {
        ok: true,
        sessionId: resolvedSessionId,
        requestId: resolvedRequestId,
        ...(resolvedAction !== undefined ? { action: resolvedAction } : {}),
      }
    },

    async getSessionAttachment(
      req: HostSessionAttachmentRequest,
    ): Promise<HostSessionAttachmentResponse> {
      const path = buildSessionAttachmentPath(req)
      const raw = await transport.fetchJson(path)
      assertNotErrorResponse(raw, 'getSessionAttachment')
      if (!isRecord(raw) || typeof raw.data !== 'string') {
        throw new Error('metis-client: getSessionAttachment response missing attachment data')
      }
      const normalizedAtt = normalizeSingleMessageAttachment(raw.attachment, 'image') ?? {
        type: 'image' as const,
        attachmentId: req.attachmentId.trim(),
        ...(nonEmptyString(req.mediaType) ? { mediaType: nonEmptyString(req.mediaType) } : {}),
        ...(nonEmptyString(req.name) ? { name: nonEmptyString(req.name) } : {}),
        ...(finiteNumber(req.bytes) !== undefined ? { bytes: finiteNumber(req.bytes) } : {}),
        ...(finiteNumber(req.width) !== undefined ? { width: finiteNumber(req.width) } : {}),
        ...(finiteNumber(req.height) !== undefined ? { height: finiteNumber(req.height) } : {}),
      }
      return {
        ok: true,
        attachment: normalizedAtt,
        data: raw.data,
      }
    },
    async archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse> {
      const sessionId = requireSessionId(req.sessionId, 'archiveSession')
      const payload: Record<string, unknown> = { sessionId }
      if (req.stopActivity !== undefined) payload.stopActivity = req.stopActivity

      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.sessionArchive, jsonPostInit(payload))
      assertNotErrorResponse(raw, 'archiveSession')
      const session = isRecord(raw) ? normalizeSessionSummary(raw.session) : undefined
      const affectedSessionIds = isRecord(raw)
        ? normalizeStringArray(raw.affectedSessionIds)
        : undefined
      return {
        ok: true,
        sessionId: (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? sessionId,
        ...(session !== undefined ? { session } : {}),
        ...(affectedSessionIds !== undefined ? { affectedSessionIds } : {}),
      }
    },

    async restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse> {
      const sessionId = requireSessionId(req.sessionId, 'restoreSession')
      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.sessionRestore,
        jsonPostInit({ sessionId }),
      )
      assertNotErrorResponse(raw, 'restoreSession')
      const session = isRecord(raw) ? normalizeSessionSummary(raw.session) : undefined
      const affectedSessionIds = isRecord(raw)
        ? normalizeStringArray(raw.affectedSessionIds)
        : undefined
      return {
        ok: true,
        sessionId: (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? sessionId,
        ...(session !== undefined ? { session } : {}),
        ...(affectedSessionIds !== undefined ? { affectedSessionIds } : {}),
      }
    },

    async deleteSession(req: HostSessionDeleteRequest): Promise<HostSessionMutationResponse> {
      const sessionId = requireSessionId(req.sessionId, 'deleteSession')
      const payload: Record<string, unknown> = { sessionId }
      if (req.force !== undefined) payload.force = req.force

      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.sessionDelete, jsonPostInit(payload))
      assertNotErrorResponse(raw, 'deleteSession')
      const session = isRecord(raw) ? normalizeSessionSummary(raw.session) : undefined
      const affectedSessionIds = isRecord(raw)
        ? normalizeStringArray(raw.affectedSessionIds)
        : undefined
      return {
        ok: true,
        sessionId: (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? sessionId,
        ...(session !== undefined ? { session } : {}),
        ...(affectedSessionIds !== undefined ? { affectedSessionIds } : {}),
      }
    },

    async forkSession(req: HostSessionForkRequest): Promise<HostSessionForkResponse> {
      const sessionId = requireSessionId(req.sessionId, 'forkSession')
      const payload: Record<string, unknown> = { sessionId }
      const cursorId = nonEmptyString(req.cursorId)
      if (cursorId !== undefined) payload.cursorId = cursorId
      if (req.atSeq !== undefined) {
        const atSeq = nonNegativeInt(req.atSeq)
        if (atSeq === undefined) {
          throw new Error('metis-client: forkSession atSeq must be a non-negative finite integer')
        }
        payload.atSeq = atSeq
      }
      if (req.allowMigration !== undefined) payload.allowMigration = req.allowMigration
      if (req.title !== undefined) payload.title = req.title
      if (req.cwd !== undefined) payload.cwd = req.cwd
      if (req.additionalDirectories !== undefined && req.additionalDirectories.length > 0) {
        payload.additionalDirectories = req.additionalDirectories
      }
      if (req.mcpServers !== undefined && req.mcpServers.length > 0) {
        payload.mcpServers = req.mcpServers
      }

      const raw = await transport.fetchJson(METIS_RUNTIME_ROUTES.sessionFork, jsonPostInit(payload))
      const ok = isRecord(raw) && typeof raw.ok === 'boolean' ? raw.ok : false
      const supported = isRecord(raw) && typeof raw.supported === 'boolean' ? raw.supported : ok
      const session = isRecord(raw) ? normalizeSessionSummary(raw.session) : undefined
      const resolvedSessionId =
        (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? session?.sessionId
      const forkedFromSessionId =
        (isRecord(raw) ? nonEmptyString(raw.forkedFromSessionId) : undefined) ??
        session?.forkedFromSessionId
      const forkedAtSeq =
        (isRecord(raw) ? nonNegativeInt(raw.forkedAtSeq) : undefined) ?? session?.forkedAtSeq
      const forkedAtCursorId =
        (isRecord(raw) ? nonEmptyString(raw.forkedAtCursorId) : undefined) ??
        session?.forkedAtCursorId
      const message = isRecord(raw)
        ? (nonEmptyString(raw.message) ?? nonEmptyString(raw.error))
        : undefined

      return {
        ok,
        supported,
        ...(session !== undefined ? { session } : {}),
        ...(resolvedSessionId !== undefined ? { sessionId: resolvedSessionId } : {}),
        ...(forkedFromSessionId !== undefined ? { forkedFromSessionId } : {}),
        ...(forkedAtSeq !== undefined ? { forkedAtSeq } : {}),
        ...(forkedAtCursorId !== undefined ? { forkedAtCursorId } : {}),
        ...(message !== undefined ? { message } : {}),
      }
    },

    async rewindSession(req: HostSessionRewindRequest): Promise<HostSessionRewindResponse> {
      const sessionId = requireSessionId(req.sessionId, 'rewindSession')
      const payload: Record<string, unknown> = { sessionId }
      const cursorId = nonEmptyString(req.cursorId)
      if (cursorId !== undefined) payload.cursorId = cursorId
      const messageId = nonEmptyString(req.messageId)
      if (messageId !== undefined) payload.messageId = messageId

      const raw = await transport.fetchJson(
        METIS_RUNTIME_ROUTES.sessionRewind,
        jsonPostInit(payload),
      )
      const ok = isRecord(raw) && typeof raw.ok === 'boolean' ? raw.ok : false
      const supported = isRecord(raw) && typeof raw.supported === 'boolean' ? raw.supported : ok
      const session = isRecord(raw) ? normalizeSessionSummary(raw.session) : undefined
      const resolvedSessionId =
        (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? session?.sessionId ?? sessionId
      const resolvedCursorId =
        (isRecord(raw) ? nonEmptyString(raw.cursorId) : undefined) ?? session?.latestCursorId
      const rewindsFiles =
        isRecord(raw) && typeof raw.rewindsFiles === 'boolean' ? raw.rewindsFiles : undefined
      const truncatedFromSeq = isRecord(raw) ? nonNegativeInt(raw.truncatedFromSeq) : undefined
      const configOptions = isRecord(raw)
        ? normalizeConfigOptionsList(raw.configOptions)
        : undefined
      const message = isRecord(raw)
        ? (nonEmptyString(raw.message) ?? nonEmptyString(raw.error))
        : undefined

      return {
        ok,
        supported,
        sessionId: resolvedSessionId,
        ...(resolvedCursorId !== undefined ? { cursorId: resolvedCursorId } : {}),
        ...(rewindsFiles !== undefined ? { rewindsFiles } : {}),
        ...(truncatedFromSeq !== undefined ? { truncatedFromSeq } : {}),
        ...(configOptions !== undefined ? { configOptions } : {}),
        ...(session !== undefined ? { session } : {}),
        ...(message !== undefined ? { message } : {}),
      }
    },

    async getSessionEvents(
      query: HostSessionEventsQuery,
      options?: { readonly signal?: AbortSignal },
    ): Promise<HostSessionEventsResponse> {
      const path = buildSessionEventsPath(query)
      const raw =
        options?.signal !== undefined
          ? await transport.fetchJson(path, { signal: options.signal })
          : await transport.fetchJson(path)
      return normalizeSessionEventsResponse(raw, query)
    },

    async listSessionArtifacts(sessionId: string): Promise<HostSessionArtifactsResponse> {
      const resolvedSessionId = requireSessionId(sessionId, 'listSessionArtifacts')
      const path = buildSessionArtifactsPath({ sessionId: resolvedSessionId })
      const raw = await transport.fetchJson(path)
      assertNotErrorResponse(raw, 'listSessionArtifacts')
      const responseSessionId =
        (isRecord(raw) ? nonEmptyString(raw.sessionId) : undefined) ?? resolvedSessionId
      const artifacts = isRecord(raw)
        ? (normalizeSessionArtifactsList(raw.artifacts, responseSessionId) ?? [])
        : []
      return {
        sessionId: responseSessionId,
        artifacts,
      }
    },

    async readSessionArtifact(
      query: HostSessionArtifactReadQuery,
    ): Promise<HostSessionArtifactReadResponse> {
      const sessionId = requireSessionId(query.sessionId, 'readSessionArtifact')
      const artifactId = nonEmptyString(query.artifactId)
      const relativePath = nonEmptyString(query.relativePath)
      if (!artifactId && !relativePath) {
        throw new Error('metis-client: readSessionArtifact requires artifactId or relativePath')
      }
      const path = buildSessionArtifactsPath({
        sessionId,
        ...(artifactId !== undefined ? { artifactId } : {}),
        ...(relativePath !== undefined ? { relativePath } : {}),
      })
      const raw = await transport.fetchJson(path)
      assertNotErrorResponse(raw, 'readSessionArtifact')
      if (!isRecord(raw) || raw.content === null || raw.content === undefined) {
        return { content: null }
      }
      const content = normalizeSessionArtifactContent(raw.content, sessionId) ?? null
      return { content }
    },
  }
}
