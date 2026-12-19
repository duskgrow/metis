import {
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
  private hubCookieHeader?: string

  constructor(options: MetisHubClientOptions) {
    this.hubUrl = options.hubUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.device = options.device
  }

  /** Authenticate this device against the Hub and retain its `metis-hub-session` cookie. */
  async loginToHub(device?: DeviceCredentials): Promise<string> {
    const creds = device ?? this.device
    if (!creds) {
      throw new Error('metis-client: DeviceCredentials are required for loginToHub')
    }
    const target = new URL(`${this.hubUrl}/api/hub/auth/login`)
    const signed = signHubLoginRequest({
      host: target.host,
      deviceId: creds.deviceId,
      privateKeyPem: creds.privateKeyPem,
    })
    const res = await this.fetchImpl(target.href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signed),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`metis-client: Hub login failed (${res.status}): ${detail}`)
    }
    const setCookie = res.headers.get('set-cookie')
    if (setCookie) {
      this.hubCookieHeader = setCookie.split(';', 1)[0] ?? undefined
    }
    return this.hubCookieHeader ?? ''
  }

  /** List all nodes currently known to the Hub. */
  async listNodes(): Promise<NodeDescriptor[]> {
    const res = await this.fetchImpl(`${this.hubUrl}/api/hub/nodes`, {
      headers: {
        accept: 'application/json',
        ...(this.hubCookieHeader ? { cookie: this.hubCookieHeader } : {}),
      },
    })
    if (!res.ok) {
      throw new Error(`metis-client: Hub listNodes failed with HTTP ${res.status}`)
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
    const res = await this.fetchImpl(`${clean}/metis/health`, {
      headers: {
        accept: 'application/json',
        ...(this.hubCookieHeader ? { cookie: this.hubCookieHeader } : {}),
      },
    })
    if (!res.ok) {
      throw new Error(`metis-client: health check failed with HTTP ${res.status}`)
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

    const res = await this.fetchImpl(target.href, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(this.hubCookieHeader ? { cookie: this.hubCookieHeader } : {}),
      },
      body: JSON.stringify(signed),
    })

    if (res.status !== 302 && res.status !== 303 && res.status !== 200) {
      const detail = await res.text().catch(() => '')
      throw new Error(`metis-client: auth exchange failed (${res.status}): ${detail}`)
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
  DEFAULT_HOST_RUNTIME_CAPABILITIES,
  HOST_ENGINE_PROTOCOLS,
  HOST_PERMISSION_MODES,
  HOST_PROMPT_DELIVERY_MODES,
  HOST_SESSION_CONFIG_OPTION_TYPES,
  HOST_SESSION_STATES,
  METIS_COMPACTION_STATUSES,
  METIS_ELICITATION_ACTIONS,
  METIS_NOTICE_SEVERITIES,
  METIS_PLAN_ENTRY_PRIORITIES,
  METIS_PLAN_ENTRY_STATUSES,
  METIS_QUESTION_MODES,
  METIS_RUNTIME_ROUTES,
  QUOTA_ERROR_CODES,
  QUOTA_METER_STATUSES,
  QUOTA_POOL_STATES,
  QUOTA_SNAPSHOT_STATUSES,
  QUOTA_SOURCE_KINDS,
  parseHostEngineProtocol,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseHostSessionConfigOptionType,
  parseHostSessionState,
  parseMetisCompactionStatus,
  parseMetisElicitationAction,
  parseMetisNoticeSeverity,
  parseMetisPlanEntryPriority,
  parseMetisPlanEntryStatus,
  parseMetisQuestionMode,
  parseQuotaErrorCode,
  parseQuotaMeterStatus,
  parseQuotaPoolState,
  parseQuotaSnapshotStatus,
  parseQuotaSourceKind,
  parseSlashCommandLine,
  sanitizeExternalElicitationUrl,
  type ExternalElicitationUrlCheck,
  type HostCreateSessionRequest,
  type HostCreateSessionResponse,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
  type HostElicitationStringFormat,
  type HostEngineProtocol,
  type HostEnginesListResponse,
  type HostPendingQuestion,
  type HostPermissionMode,
  type HostPromptDeliveryMode,
  type HostQuotaRefreshRequest,
  type HostQuotasResponse,
  type HostRuntimeCapabilities,
  type HostRuntimeEngineDescriptor,
  type HostSessionArchiveRequest,
  type HostSessionCancelRequest,
  type HostSessionCancelResponse,
  type HostSessionConfigChoice,
  type HostSessionConfigOption,
  type HostSessionConfigOptionType,
  type HostSessionConfigRequest,
  type HostSessionConfigResponse,
  type HostSessionDeleteRequest,
  type HostSessionEventsQuery,
  type HostSessionEventsResponse,
  type HostSessionMutationResponse,
  type HostSessionOrigin,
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
  type MetisAssistantDeltaEvent,
  type MetisAssistantMessageEvent,
  type MetisAvailableCommandsEvent,
  type MetisCommandReceiptEvent,
  type MetisCompactionEvent,
  type MetisCompactionStatus,
  type MetisElicitationAction,
  type MetisNoticeSeverity,
  type MetisPermissionRequestEvent,
  type MetisPermissionRequestOption,
  type MetisPermissionResolvedEvent,
  type MetisPlanEntry,
  type MetisPlanEntryPriority,
  type MetisPlanEntryStatus,
  type MetisPlanSnapshot,
  type MetisPlanUpdateEvent,
  type MetisQuestionMode,
  type MetisQuestionRequestEvent,
  type MetisQuestionResolvedEvent,
  type MetisQuotaUpdateEvent,
  type MetisSessionEvent,
  type MetisSessionEventBase,
  type MetisStateChangeEvent,
  type MetisSystemNoticeEvent,
  type MetisThinkingDeltaEvent,
  type MetisToolCallEvent,
  type MetisTurnCompleteEvent,
  type MetisTurnTelemetry,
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

export * from './config-options.js'
export * from './external-store.js'
export * from './quota-selectors.js'
export * from './runtime-client.js'
export * from './runtime-event-feed.js'
export * from './workbench-types.js'
export * from './workbench-selectors.js'
export * from './workbench-store.js'
