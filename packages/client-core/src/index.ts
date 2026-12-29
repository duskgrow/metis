import {
  METIS_TRANSPORT_ERROR_CODES,
  isTransientTransportError,
  signAuthExchangeRequest,
  signHubLoginRequest,
  type ExchangeMode,
  type InteractionRole,
  type NodeDescriptor,
  type NodeHealthSnapshot,
} from '@metis/protocol'

export interface DeviceCredentials {
  readonly deviceId: string
  readonly privateKeyPem: string
}

export interface NodeSessionCookie {
  readonly cookieHeader: string
  readonly muxPath: string
}

export interface MetisHubClientOptions {
  readonly hubUrl: string
  readonly device?: DeviceCredentials
  readonly fetchImpl?: typeof fetch
  readonly requestTimeoutMs?: number
  readonly healthTimeoutMs?: number
  readonly maxRetries?: number
  readonly retryBaseDelayMs?: number
  readonly sleep?: (ms: number) => Promise<void>
  readonly random?: () => number
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_RETRY_BASE_DELAY_MS = 200
const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504])

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function createTimeoutError(timeoutMs: number): Error {
  const err = new Error(`metis-client: request timed out after ${String(timeoutMs)}ms`)
  err.name = 'TimeoutError'
  ;(err as { code?: string }).code = METIS_TRANSPORT_ERROR_CODES.TIMEOUT
  return err
}

/**
 * UI-framework-agnostic client core shared by Desktop, TUI, and Mobile.
 * Exposure-agnostic: works identically whether Hub is reached via Cloudflare Tunnel,
 * Caddy/Nginx, FRP, Tailscale, or direct LAN/loopback.
 */
export class MetisClientCore {
  private readonly hubUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly device?: DeviceCredentials
  private readonly requestTimeoutMs: number
  private readonly healthTimeoutMs: number
  private readonly maxRetries: number
  private readonly retryBaseDelayMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly random: () => number
  private hubCookieHeader?: string
  private loginInFlight?: Promise<string>

  constructor(options: MetisHubClientOptions) {
    this.hubUrl = options.hubUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.device = options.device
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES)
    this.retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS)
    this.sleep = options.sleep ?? defaultSleep
    this.random = options.random ?? (() => Math.random())
  }

  /** Return the currently retained Hub session cookie header, if any. */
  getHubCookieHeader(): string | undefined {
    return this.hubCookieHeader
  }

  /** Clear any cached Hub session cookie so the next request re-authenticates. */
  clearHubCookie(): void {
    this.hubCookieHeader = undefined
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return this.fetchImpl(url, init)
    }
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(createTimeoutError(timeoutMs))
    }, timeoutMs)
    timer.unref?.()
    const signal =
      init.signal !== undefined && init.signal !== null
        ? AbortSignal.any([init.signal, controller.signal])
        : controller.signal
    try {
      return await this.fetchImpl(url, { ...init, signal })
    } catch (error) {
      if (timedOut && !(init.signal?.aborted)) {
        throw createTimeoutError(timeoutMs)
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private computeRetryDelayMs(attempt: number): number {
    const base = this.retryBaseDelayMs * 2 ** attempt
    const jitterFactor = 0.75 + 0.5 * Math.min(1, Math.max(0, this.random()))
    return Math.round(base * jitterFactor)
  }

  private async fetchIdempotentGet(
    url: string,
    buildInit: () => RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const res = await this.fetchWithTimeout(url, buildInit(), timeoutMs)
        if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < this.maxRetries) {
          void res.body?.cancel().catch(() => undefined)
          await this.sleep(this.computeRetryDelayMs(attempt))
          continue
        }
        return res
      } catch (error) {
        lastError = error
        if (attempt < this.maxRetries && isTransientTransportError(error)) {
          await this.sleep(this.computeRetryDelayMs(attempt))
          continue
        }
        throw error
      }
    }
    throw lastError
  }

  /** Authenticate this device against the Hub and retain its `metis-hub-session` cookie. */
  async loginToHub(device?: DeviceCredentials): Promise<string> {
    const creds = device ?? this.device
    if (!creds) {
      throw new Error('metis-client: DeviceCredentials are required for loginToHub')
    }
    const useCoalesced = device === undefined
    if (useCoalesced && this.loginInFlight !== undefined) {
      return this.loginInFlight
    }
    const run = (async (): Promise<string> => {
      const target = new URL(`${this.hubUrl}/api/hub/auth/login`)
      const signed = signHubLoginRequest({
        host: target.host,
        deviceId: creds.deviceId,
        privateKeyPem: creds.privateKeyPem,
      })
      const res = await this.fetchWithTimeout(
        target.href,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(signed),
        },
        this.requestTimeoutMs,
      )
      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        const err = new Error(`metis-client: Hub login failed (${res.status}): ${detail}`)
        ;(err as { status?: number }).status = res.status
        if (res.status === 401) {
          ;(err as { code?: string }).code = METIS_TRANSPORT_ERROR_CODES.HUB_AUTH_EXPIRED
        }
        throw err
      }
      const setCookie = res.headers.get('set-cookie')
      if (setCookie) {
        this.hubCookieHeader = setCookie.split(';', 1)[0] ?? undefined
      }
      return this.hubCookieHeader ?? ''
    })()

    if (useCoalesced) {
      const tracked = run.finally(() => {
        if (this.loginInFlight === tracked) this.loginInFlight = undefined
      })
      this.loginInFlight = tracked
      return tracked
    }
    return run
  }

  /** List all nodes currently known to the Hub. Reuses the cached cookie and auto-relogins once on HTTP 401. */
  async listNodes(): Promise<NodeDescriptor[]> {
    if (!this.hubCookieHeader && this.device) {
      await this.loginToHub()
    }
    const url = `${this.hubUrl}/api/hub/nodes`
    const buildInit = (): RequestInit => ({
      headers: {
        accept: 'application/json',
        ...(this.hubCookieHeader ? { cookie: this.hubCookieHeader } : {}),
      },
    })
    let res = await this.fetchIdempotentGet(url, buildInit, this.requestTimeoutMs)
    if (res.status === 401 && this.device) {
      void res.body?.cancel().catch(() => undefined)
      this.hubCookieHeader = undefined
      await this.loginToHub()
      res = await this.fetchIdempotentGet(url, buildInit, this.requestTimeoutMs)
    }
    if (!res.ok) {
      const err = new Error(`metis-client: Hub listNodes failed with HTTP ${res.status}`)
      ;(err as { status?: number }).status = res.status
      if (res.status === 401) {
        ;(err as { code?: string }).code = METIS_TRANSPORT_ERROR_CODES.HUB_AUTH_EXPIRED
      }
      throw err
    }
    const body = (await res.json()) as { nodes: NodeDescriptor[] }
    return body.nodes
  }

  /** Build the proxied base URL for one node through the Hub. */
  nodeBaseUrl(nodeId: string): string {
    return `${this.hubUrl}/nodes/${encodeURIComponent(nodeId)}`
  }

  /** Probe a node directly (or via Hub proxy URL). */
  async checkHealth(baseUrl: string): Promise<NodeHealthSnapshot> {
    const clean = baseUrl.replace(/\/+$/, '')
    const res = await this.fetchIdempotentGet(
      `${clean}/metis/health`,
      () => ({
        headers: {
          accept: 'application/json',
          ...(this.hubCookieHeader ? { cookie: this.hubCookieHeader } : {}),
        },
      }),
      this.healthTimeoutMs,
    )
    if (!res.ok) {
      const err = new Error(`metis-client: health check failed with HTTP ${res.status}`)
      ;(err as { status?: number }).status = res.status
      throw err
    }
    return (await res.json()) as NodeHealthSnapshot
  }

  /**
   * Exchange the device's Ed25519 signature for a fresh native DSH Cookie.
   * Works transparently across DSH Host restarts because the Host mints
   * the cookie internally with its live process launchToken.
   */
  async exchangeSessionCookie(params: {
    readonly baseUrl: string
    readonly mode: ExchangeMode
    readonly interactions?: InteractionRole
    readonly device?: DeviceCredentials
  }): Promise<NodeSessionCookie> {
    const creds = params.device ?? this.device
    if (!creds) {
      throw new Error('metis-client: DeviceCredentials are required for exchangeSessionCookie')
    }
    const target = new URL(`${params.baseUrl.replace(/\/+$/, '')}/metis/auth/exchange`)
    const signed = signAuthExchangeRequest({
      host: target.host,
      deviceId: creds.deviceId,
      privateKeyPem: creds.privateKeyPem,
      mode: params.mode,
      interactions: params.interactions ?? 'answer',
    })

    const res = await this.fetchWithTimeout(
      target.href,
      {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          ...(this.hubCookieHeader ? { cookie: this.hubCookieHeader } : {}),
        },
        body: JSON.stringify(signed),
      },
      this.requestTimeoutMs,
    )

    if (res.status !== 302 && res.status !== 303 && res.status !== 200) {
      const detail = await res.text().catch(() => '')
      const err = new Error(`metis-client: auth exchange failed (${res.status}): ${detail}`)
      ;(err as { status?: number }).status = res.status
      if (res.status === 401) {
        ;(err as { code?: string }).code = METIS_TRANSPORT_ERROR_CODES.SESSION_AUTH_EXPIRED
      }
      throw err
    }

    const setCookie = res.headers.get('set-cookie')
    if (!setCookie) {
      throw new Error('metis-client: auth exchange succeeded without Set-Cookie header')
    }
    const nodeCookie = setCookie.split(';', 1)[0] ?? ''
    const combinedCookie = this.hubCookieHeader
      ? `${this.hubCookieHeader}; ${nodeCookie}`
      : nodeCookie
    const muxPath = res.headers.get('location') ?? './api/remote.mux'
    return { cookieHeader: combinedCookie, muxPath }
  }
}

export {
  METIS_TRANSPORT_ERROR_CODES,
  classifyTransportError,
  isSessionAuthError,
  isTransientTransportError,
  type ClassifyTransportErrorOptions,
  type MetisTransportErrorCode,
} from '@metis/protocol'

export {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  DEFAULT_HOST_RUNTIME_CAPABILITIES,
  FAST_MODEL_CONFIG_SCHEMA_VERSION,
  FAST_MODEL_ERROR_CODES,
  FAST_MODEL_SLOT_KINDS,
  FAST_MODEL_TIERS,
  FAST_SLOT_INTENTS,
  FastModelValidationError,
  HOST_AUTH_TERMINAL_STATES,
  HOST_DEFAULT_MODEL_SCHEMA_VERSION,
  HOST_ENGINE_AUTH_STATES,
  HOST_ENGINE_PROTOCOLS,
  HOST_MCP_TRANSPORTS,
  HOST_PERMISSION_DECISIONS,
  HOST_PERMISSION_MODES,
  HOST_PROMPT_DELIVERY_MODES,
  HOST_SESSION_CONFIG_OPTION_TYPES,
  HOST_SESSION_ORIGINS,
  HOST_SESSION_STATES,
  METIS_ARTIFACT_KINDS,
  METIS_ARTIFACT_SOURCES,
  METIS_BUILTIN_CAPABILITIES,
  METIS_COMPACTION_STATUSES,
  METIS_DELEGATION_INTERACTIONS,
  METIS_ELICITATION_ACTIONS,
  METIS_ENV_SETTINGS_SCHEMA_VERSION,
  METIS_ENV_SHELL_SOURCES,
  METIS_NOTICE_SEVERITIES,
  METIS_ON_ASK_POLICIES,
  METIS_PERMISSION_EFFECTS,
  METIS_PLAN_ENTRY_PRIORITIES,
  METIS_PLAN_ENTRY_STATUSES,
  METIS_QUESTION_MODES,
  METIS_RUNTIME_ROUTES,
  METIS_SANDBOX_LEVELS,
  METIS_SHELL_DIALECTS,
  QUOTA_ERROR_CODES,
  QUOTA_METER_STATUSES,
  QUOTA_POOL_STATES,
  QUOTA_SNAPSHOT_STATUSES,
  QUOTA_SOURCE_KINDS,
  createDefaultFastModelConfig,
  createDefaultMetisEnvSettings,
  deriveCompatPermissionModeFromRole,
  detectPlaintextSecretInFastModelInput,
  evaluateMetisPermission,
  isValidMetisCapabilityId,
  isValidRoleId,
  matchGlobPath,
  mergeFastModelConfig,
  mergeMetisEnvSettings,
  normalizeHostDefaultModelSelection,
  parseFastModelConfig,
  parseFastModelConfigUpdateRequest,
  parseFastModelEndpointProfile,
  parseFastModelSlotConfig,
  parseFastModelSlotKind,
  parseFastModelTier,
  parseFastSlotIntent,
  parseFastSlotsRequest,
  parseFastSlotsResponse,
  parseHostAuthTerminalState,
  parseHostDefaultModelConfig,
  parseHostDefaultModelUpdateRequest,
  parseHostEngineAuthState,
  parseHostEngineProtocol,
  parseHostMcpTransport,
  parseHostPermissionDecision,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseHostSessionConfigOptionType,
  parseHostSessionOrigin,
  parseHostSessionState,
  parseMetisCompactionStatus,
  parseMetisDelegationInteraction,
  parseMetisElicitationAction,
  parseMetisEnvSettings,
  parseMetisEnvShellSource,
  parseMetisGlobalPermissionBaseline,
  parseMetisNoticeSeverity,
  parseMetisOnAskPolicy,
  parseMetisPermissionEffect,
  parseMetisPlanEntryPriority,
  parseMetisPlanEntryStatus,
  parseMetisQuestionMode,
  parseMetisRoleSpec,
  parseMetisSandboxLevel,
  parseMetisSessionArtifactKind,
  parseMetisSessionArtifactSource,
  parseMetisSessionGrant,
  parseMetisShellDialect,
  parseMetisUpdateEnvSettingsRequest,
  parseQuotaErrorCode,
  parseQuotaMeterStatus,
  parseQuotaPoolState,
  parseQuotaSnapshotStatus,
  parseQuotaSourceKind,
  parseRoleMarkdown,
  parseSlashCommandLine,
  sanitizeExternalElicitationUrl,
  serializeRoleMarkdown,
  splitShellSubcommands,
  type EvaluateMetisPermissionInput,
  type ExternalElicitationUrlCheck,
  type FastModelConfigDto,
  type FastModelConfigResponse,
  type FastModelConfigUpdateRequest,
  type FastModelEndpointProfile,
  type FastModelErrorCode,
  type FastModelSlotConfig,
  type FastModelSlotKind,
  type FastModelSlotStatusDto,
  type FastModelTier,
  type FastSlotIntent,
  type FastSlotsRequest,
  type FastSlotsResponse,
  type FastSlotsSuggestionDto,
  type FastSlotsWorkspaceCandidateDto,
  type HostAuthTerminalCancelRequest,
  type HostAuthTerminalPollQuery,
  type HostAuthTerminalResponse,
  type HostAuthTerminalSnapshot,
  type HostAuthTerminalState,
  type HostAuthTerminalWriteRequest,
  type HostCreateSessionRequest,
  type HostCreateSessionResponse,
  type HostDefaultModelConfig,
  type HostDefaultModelResponse,
  type HostDefaultModelSelection,
  type HostDefaultModelUpdateRequest,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
  type HostElicitationStringFormat,
  type HostEngineAuthAccount,
  type HostEngineAuthMethod,
  type HostEngineAuthState,
  type HostEngineAuthStatus,
  type HostEngineAuthStatusQuery,
  type HostEngineAuthStatusResponse,
  type HostEngineAuthenticateRequest,
  type HostEngineAuthenticateResponse,
  type HostEngineCapabilities,
  type HostEngineLogoutRequest,
  type HostEngineLogoutResponse,
  type HostEngineMcpBudgetState,
  type HostEngineMcpDefaultsRequest,
  type HostEngineMcpDefaultsResponse,
  type HostEngineProtocol,
  type HostEnginesListResponse,
  type HostMcpCatalogResponse,
  type HostMcpServerSummary,
  type HostMcpTransport,
  type HostPendingPermissionSummary,
  type HostPendingQuestion,
  type HostPermissionDecision,
  type HostPermissionMode,
  type HostPromptDeliveryMode,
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
  type HostSessionConfigOptionChoice,
  type HostSessionConfigOptionType,
  type HostSessionConfigRequest,
  type HostSessionConfigResponse,
  type HostSessionDeleteRequest,
  type HostSessionEventsEngineSummary,
  type HostSessionEventsQuery,
  type HostSessionEventsRequest,
  type HostSessionEventsResponse,
  type HostSessionForkRequest,
  type HostSessionForkResponse,
  type HostSessionMutationResponse,
  type HostSessionOrigin,
  type HostSessionPromptRequest,
  type HostSessionPromptResponse,
  type HostSessionQuestionReplyRequest,
  type HostSessionQuestionReplyResponse,
  type HostSessionRestoreRequest,
  type HostSessionRewindRequest,
  type HostSessionRewindResponse,
  type HostSessionState,
  type HostSessionSubagentMode,
  type HostSessionSummary,
  type HostSessionTelemetrySummary,
  type HostSessionUsageSummary,
  type HostSessionsListQuery,
  type HostSessionsListResponse,
  type HostSetPermissionModeRequest,
  type HostSetPermissionModeResponse,
  type HostSlashCommandDescriptor,
  type HostSubagentChildSummary,
  type HostSubagentTimingSummary,
  type MetisArtifactUpdateEvent,
  type MetisAssistantDeltaEvent,
  type MetisAssistantMessageEvent,
  type MetisAvailableCommandsEvent,
  type MetisBuiltinCapabilityId,
  type MetisCapabilityId,
  type MetisCommandReceiptEvent,
  type MetisCompactionEvent,
  type MetisCompactionStatus,
  type MetisCursorUpdateEvent,
  type MetisDelegationInteraction,
  type MetisDirenvMode,
  type MetisElicitationAction,
  type MetisEnvDirenvStatus,
  type MetisEnvSettings,
  type MetisEnvSettingsResponse,
  type MetisEnvShellSource,
  type MetisEnvShellStatus,
  type MetisGlobalPermissionBaseline,
  type MetisMessageAttachment,
  type MetisNoticeSeverity,
  type MetisOnAskPolicy,
  type MetisPermissionEffect,
  type MetisPermissionEvalRequest,
  type MetisPermissionEvaluationResult,
  type MetisPermissionEvaluationSource,
  type MetisPermissionRequestEvent,
  type MetisPermissionRequestOption,
  type MetisPermissionResolvedEvent,
  type MetisPermissionRule,
  type MetisPermissionRuleMatch,
  type MetisPlanEntry,
  type MetisPlanEntryPriority,
  type MetisPlanEntryStatus,
  type MetisPlanSnapshot,
  type MetisPlanUpdateEvent,
  type MetisPromptAttachment,
  type MetisPromptFileAttachment,
  type MetisPromptImageAttachment,
  type MetisPromptResourceLink,
  type MetisQuestionMode,
  type MetisQuestionRequestEvent,
  type MetisQuestionResolvedEvent,
  type MetisQuotaUpdateEvent,
  type MetisRoleDelegation,
  type MetisRolePermissions,
  type MetisRoleRuntimeHints,
  type MetisRoleSpec,
  type MetisSandboxLevel,
  type MetisSessionArtifact,
  type MetisSessionArtifactContent,
  type MetisSessionArtifactKind,
  type MetisSessionArtifactSource,
  type MetisSessionEvent,
  type MetisSessionEventBase,
  type MetisSessionGrant,
  type MetisSessionUsage,
  type MetisShellDialect,
  type MetisShellSetting,
  type MetisStateChangeEvent,
  type MetisSubagentEvent,
  type MetisSystemNoticeEvent,
  type MetisThinkingDeltaEvent,
  type MetisToolCallEvent,
  type MetisTurnCompleteEvent,
  type MetisTurnTelemetry,
  type MetisUpdateEnvSettingsRequest,
  type MetisUsageEvent,
  type MetisUserMessageEvent,
  type ParsedSlashCommand,
  type ProviderQuotaSnapshot,
  type QuotaCreditsSummary,
  type QuotaErrorCode,
  type QuotaMeter,
  type QuotaMeterStatus,
  type QuotaPool,
  type QuotaPoolState,
  type QuotaSnapshotStatus,
  type QuotaSourceKind,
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
  ACTIVE_WORK_STATUSES,
  BRIDGE_PENDING_KINDS,
  MAINLINE_WORK_STATUSES,
  METIS_WORKSPACE_FILE_ROUTE,
  type MainlineWorkStatus,
  type WorkApproveActionInput,
  type WorkPreferredIsolation,
  type WorkReviewVerdict,
  type WorkSpecReviewTrait,
  METIS_WORK_ROUTES,
  SIDECAR_EVENT_KINDS,
  SIDECAR_MESSAGE_ROLES,
  TERMINAL_WORK_STATUSES,
  WORK_ACTION_TYPES,
  WORK_ARTIFACT_ENCODINGS,
  WORK_ARTIFACT_FRESHNESS_VALUES,
  WORK_ARTIFACT_KINDS,
  WORK_ARTIFACT_LAYERS,
  WORK_ATTENTION_LEVELS,
  WORK_AUTONOMY_LEVELS,
  WORK_CADENCES,
  WORK_CAPABILITY_PACK_IDS,
  WORK_CARD_ACTION_IDS,
  WORK_CONFLICT_RESOLUTIONS,
  WORK_DECAYING_REVIEW_RATINGS,
  WORK_DECOMPOSITION_BOUNDARY_REASONS,
  WORK_DISPATCH_ISOLATION_MODES,
  WORK_DISPATCH_ROLE_IDS,
  WORK_EDGE_KINDS,
  WORK_EDGE_SOURCES,
  WORK_ERROR_CODES,
  WORK_FORK_GUARD_CODES,
  WORK_FRICTION_CLUSTER_KINDS,
  WORK_GLASS_BOX_CARD_KINDS,
  WORK_INTAKE_MODES,
  WORK_INTAKE_TRIAGE_STATES,
  WORK_ISOLATION_KINDS,
  WORK_LEARNING_DECAY_BUCKETS,
  WORK_LEASE_ACCESS_MODES,
  WORK_LEASE_STATUSES,
  WORK_LENS_KINDS,
  WORK_LIFE_CHECKIN_OUTCOMES,
  WORK_LIVE_EXECUTION_STATES,
  WORK_MODEL_TIERS,
  WORK_RISK_LEVELS,
  WORK_RUN_KINDS,
  WORK_RUN_STATUSES,
  WORK_SIZING_TIERS,
  WORK_STATUSES,
  WORK_STOP_REASONS,
  WORK_STREAM_EVENT_KINDS,
  WORK_TRIAGE_ACTIONS,
  WORK_WORKSPACE_DRIVER_KINDS,
  isActiveWorkStatus,
  isTerminalWorkStatus,
  parseCapabilityPackId,
  parseSidecarEventKind,
  parseSidecarMessageRole,
  parseWorkActionType,
  parseWorkArtifactKind,
  parseWorkArtifactLayer,
  parseWorkAutonomyLevel,
  parseWorkCadence,
  parseWorkConflictResolution,
  parseWorkDecayingReviewRating,
  parseWorkDecompositionBoundaryReason,
  parseWorkDispatchIsolationMode,
  parseWorkDispatchRoleId,
  parseWorkEdgeKind,
  parseWorkEdgeSource,
  parseWorkIntakeMode,
  parseWorkIntakeTriageState,
  parseWorkIsolationKind,
  parseWorkLeaseAccess,
  parseWorkLeaseStatus,
  parseWorkLensKind,
  parseWorkLifeCheckInOutcome,
  parseWorkLiveExecutionState,
  parseWorkModelTier,
  parseWorkSizingTier,
  parseWorkStatus,
  parseWorkStopReason,
  parseWorkStreamEventKind,
  parseWorkTriageAction,
  parseWorkWorkspaceDriverKind,
  type BridgePendingActionDto,
  type BridgePendingInteractionDto,
  type BridgePendingKind,
  type BridgePendingPayloadDto,
  type BridgePendingSourceDto,
  type CapabilityPackDto,
  type CapabilityPackId,
  type MetisWorkRouteKey,
  type MetisWorkRoutePath,
  type SidecarAskRequest,
  type SidecarAskResponse,
  type SidecarCancelRequest,
  type SidecarCancelResponse,
  type SidecarEventDto,
  type SidecarEventKind,
  type SidecarEventsQuery,
  type SidecarEventsResponse,
  type SidecarMessageDto,
  type SidecarMessageRole,
  type SidecarPromoteRequest,
  type SidecarPromoteResponse,
  type SidecarThreadDeleteRequest,
  type SidecarThreadDeleteResponse,
  type SidecarThreadDetailResponse,
  type SidecarThreadDto,
  type SidecarThreadQuery,
  type SidecarThreadsQuery,
  type SidecarThreadsResponse,
  type SidecarViewportHintDto,
  type WorkActionArtifactInputDto,
  type WorkActionRequest,
  type WorkActionResponse,
  type WorkActionType,
  type WorkAnchorReconciliationReportDto,
  type WorkArtifactCasContentDto,
  type WorkArtifactDto,
  type WorkArtifactEncoding,
  type WorkArtifactFreshness,
  type WorkArtifactId,
  type WorkArtifactKind,
  type WorkArtifactLayer,
  type WorkArtifactReadQuery,
  type WorkArtifactReadResponse,
  type WorkAskPromoteRequest,
  type WorkAskPromoteResponse,
  type WorkAskQuoteContextDto,
  type WorkAskRequest,
  type WorkAskResponse,
  type WorkAskStatusQuery,
  type WorkAskStatusResponse,
  type WorkAttentionLevel,
  type WorkAutonomyLevel,
  type WorkAutopilotResponse,
  type WorkAutopilotStatusDto,
  type WorkAutopilotUpdateRequest,
  type WorkBridgeClusterDto,
  type WorkBridgeFeedItemDto,
  type WorkBridgeNodeDto,
  type WorkBridgeQuery,
  type WorkBridgeResponse,
  type WorkBridgeSessionSummaryDto,
  type WorkBridgeSubagentSummaryDto,
  type WorkBridgeTelemetryDto,
  type WorkCadence,
  type WorkCadenceEvaluationResultDto,
  type WorkCardActionId,
  type WorkCardId,
  type WorkCompiledBootContextDto,
  type WorkCompostResultDto,
  type WorkConcurrencyPoolDto,
  type WorkConflictResolution,
  type WorkCoordinatorQuery,
  type WorkCoordinatorRequest,
  type WorkCoordinatorResponse,
  type WorkCreateRequest,
  type WorkCreateResponse,
  type WorkDecayingReviewRating,
  type WorkDecompositionBoundaryReason,
  type WorkDecompositionChildProposalDto,
  type WorkDecompositionProposalDto,
  type WorkDetailResponse,
  type WorkDigestQuery,
  type WorkDigestResponse,
  type WorkDispatchIsolationMode,
  type WorkDispatchRequest,
  type WorkDispatchResponse,
  type WorkDispatchRoleId,
  type WorkEdgeDto,
  type WorkEdgeKind,
  type WorkEdgeMutateRequest,
  type WorkEdgeMutateResponse,
  type WorkEdgeSource,
  type WorkErrorCode,
  type WorkErrorResponse,
  type WorkEventDto,
  type WorkEventId,
  type WorkEventsQuery,
  type WorkEventsResponse,
  type WorkEvolutionLensStatsDto,
  type WorkEvolutionLensView,
  type WorkEvolutionProposalDto,
  type WorkEvolveRequest,
  type WorkEvolveResponse,
  type WorkExecutionLeaseDto,
  type WorkExecutorRole,
  type WorkExpectedOutputDto,
  type WorkForkGuardCode,
  type WorkFrictionAckDto,
  type WorkFrictionClusterDto,
  type WorkFrictionClusterKind,
  type WorkGlassBoxCardActionDto,
  type WorkGlassBoxCardDto,
  type WorkGlassBoxCardKind,
  type WorkGraphQuery,
  type WorkGraphResponse,
  type WorkGuardOverrideDto,
  type WorkHeritageBundleDto,
  type WorkHeritageItemDto,
  type WorkHygieneRequest,
  type WorkHygieneResponse,
  type WorkId,
  type WorkInheritResultDto,
  type WorkIntakeMatchSummaryDto,
  type WorkIntakeMode,
  type WorkIntakeOutcomeKind,
  type WorkIntakeTriageMetadataDto,
  type WorkIntakeTriageState,
  type WorkIntakeVerdictDto,
  type WorkIsolationKind,
  type WorkItemQuery,
  type WorkLearningDecayBucket,
  type WorkLearningDeckItemDto,
  type WorkLearningLensStatsDto,
  type WorkLearningLensTideDto,
  type WorkLearningLensView,
  type WorkLeaseAccess,
  type WorkLeaseId,
  type WorkLeaseStatus,
  type WorkLensKind,
  type WorkLensQuery,
  type WorkLensResponse,
  type WorkLensView,
  type WorkLifeCheckInOutcome,
  type WorkLifeCheckInRequest,
  type WorkLifeCheckInResponse,
  type WorkLifeLensStatsDto,
  type WorkLifeLensView,
  type WorkLifePillarSummaryDto,
  type WorkLifeRhythmItemDto,
  type WorkListQuery,
  type WorkListResponse,
  type WorkLiveExecutionDto,
  type WorkLiveExecutionState,
  type WorkMcpVerb,
  type WorkMemoryHitDto,
  type WorkModelTier,
  type WorkMountDto,
  type WorkMountId,
  type WorkMountRequest,
  type WorkMountResponse,
  type WorkPacksMutateRequest,
  type WorkPacksResponse,
  type WorkParentProgressDto,
  type WorkReadyFrontierEntryDto,
  type WorkRealityAnchorDto,
  type WorkRecallQuery,
  type WorkRecallResponse,
  type WorkRecordDto,
  type WorkReviewBackpressureDto,
  type WorkRiskLevel,
  type WorkRunDto,
  type WorkRunId,
  type WorkRunKind,
  type WorkRunStatus,
  type WorkSessionBindRequest,
  type WorkSessionBindResponse,
  type WorkSizingTier,
  type WorkStatus,
  type WorkStopReason,
  type WorkStreamEventDto,
  type WorkStreamEventKind,
  type WorkStreamQuery,
  type WorkStreamResponse,
  type WorkSupersedeResultDto,
  type WorkTriageAction,
  type WorkTriageRequest,
  type WorkTriageResponse,
  type WorkUpdateRequest,
  type WorkUpdateResponse,
  type WorkWorkspaceCapabilitiesDto,
  type WorkWorkspaceDriverKind,
  type WorkWorkspaceHandleDto,
  type WorkspaceFileConflictResponse,
  type WorkspaceFileWriteRequest,
  type WorkspaceFileWriteResponse,
  type AgentSkillDialect,
  type AgentSkillFrontmatter,
  type AgentSkillInvocationPolicy,
  type MetisShadowedSkill,
  type MetisSkillDeclaredRequirements,
  type MetisSkillDetail,
  type MetisSkillDiagnostic,
  type MetisSkillInlineCommand,
  type MetisSkillLlmAuditFinding,
  type MetisSkillLlmAuditReport,
  type MetisSkillLockEntry,
  type MetisSkillResourceFile,
  type MetisSkillRiskFinding,
  type MetisSkillRiskLevel,
  type MetisSkillRiskSeverity,
  type MetisSkillScope,
  type MetisSkillScriptEntry,
  type MetisSkillSecurityAudit,
  type MetisSkillSourceType,
  type MetisSkillSummary,
  type MetisSkillTrustRecord,
  type MetisSkillTrustStatus,
  type RuntimeLocalSkillCandidate,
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
  type RuntimeSkillInstallPreviewCandidate,
  type RuntimeSkillInstallPreviewRequest,
  type RuntimeSkillInstallPreviewResponse,
  type RuntimeSkillInstallTrustSelection,
  type RuntimeSkillMutateRequest,
  type RuntimeSkillMutateResponse,
  type RuntimeSkillsListResponse,
  type RuntimeSkillUpdateApplyRequest,
  type RuntimeSkillUpdateApplyResponse,
  type RuntimeSkillUpdateFileDiff,
  type RuntimeSkillUpdatePreviewRequest,
  type RuntimeSkillUpdatePreviewResponse,
  type RuntimeSkillUpdateStatusEntry,
} from '@metis/protocol'

export * from './config-options.js'
export * from './external-store.js'
export * from './mcp-budget.js'
export * from './presentation.js'
export * from './quota-selectors.js'
export * from './runtime-client.js'
export * from './runtime-event-feed.js'
export * from './session-catalog-feed.js'
export * from './work-client.js'
export * from './work-dag-layout.js'
export * from './work-event-feed.js'
export * from './workbench-types.js'
export * from './workbench-selectors.js'
export * from './workbench-store.js'
