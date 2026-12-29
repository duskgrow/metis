import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { JsonRpcError, NdjsonJsonRpcConnection } from './jsonrpc.ts'
import {
  extractTierInfo,
  extractTurnUsage,
  normalizeAuthStatusResult,
  normalizeAuthenticateResult,
  normalizeConfigOptions,
  normalizeElicitationComplete,
  normalizeElicitationRequest,
  normalizeForkSessionResult,
  normalizeInitializeResult,
  normalizeQuotaSnapshot,
  normalizeRewindSessionResult,
  normalizeSessionOptionsResult,
  normalizeSessionUpdate,
  normalizeSlashCommands,
} from './normalizer.ts'
import {
  AcpTerminalManager,
  type AcpTerminalOutputUpdate,
  type AcpTerminalResolveEnvFn,
  type AcpTerminalSpawnFn,
} from './terminal-manager.ts'
export * from './terminal-manager.ts'
import type {
  AcpAgentCapabilities,
  AcpAuthMethod,
  AcpAuthStatusResult,
  AcpAuthenticateResult,
  AcpConfigOption,
  AcpConfigOptionType,
  AcpElicitationRequest,
  AcpElicitationResponse,
  AcpForkSessionParams,
  AcpForkSessionResult,
  AcpLogoutResult,
  AcpMcpServerSpec,
  AcpPermissionRequest,
  AcpPermissionResponse,
  AcpPromptBlock,
  AcpProtocolVersion,
  AcpRewindSessionParams,
  AcpRewindSessionResult,
  AcpSessionOptionsParams,
  AcpSessionOptionsResult,
  AcpSlashCommand,
  AcpStopReason,
  AcpTierInfo,
  AcpTurnTelemetry,
  AcpUsageSnapshot,
  NormalizedSessionEvent,
  QuotaSnapshot,
} from './types.ts'

export interface AcpTransport {
  readonly input: Readable
  readonly output: Writable
  dispose(): void
}

export interface AcpClientOptions {
  readonly transport: AcpTransport
  readonly clientName?: string
  readonly clientTitle?: string
  readonly clientVersion?: string
  readonly now?: () => number
  readonly defaultTimeoutMs?: number
  readonly promptTimeoutMs?: number
  readonly onEvent?: (event: NormalizedSessionEvent) => void
  readonly onAuthStatusUpdate?: (status: AcpAuthStatusResult) => void
  readonly onPermissionRequest?: (req: AcpPermissionRequest) => Promise<AcpPermissionResponse> | AcpPermissionResponse
  readonly onElicitationRequest?: (req: AcpElicitationRequest) => Promise<AcpElicitationResponse> | AcpElicitationResponse
  readonly onTerminalOutput?: (update: AcpTerminalOutputUpdate) => void
  readonly terminalSpawn?: AcpTerminalSpawnFn
  readonly terminalBaseEnv?: NodeJS.ProcessEnv
  readonly resolveTerminalEnv?: AcpTerminalResolveEnvFn
  readonly terminalMaxConcurrent?: number
  readonly terminalOutputThrottleMs?: number
  readonly onClose?: (error?: Error) => void
}

export interface AcpInitializeOptions {
  readonly preferredVersion?: AcpProtocolVersion
  readonly advertiseTerminalAuth?: boolean
}

export interface AcpCreateSessionParams {
  readonly cwd: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServers?: readonly AcpMcpServerSpec[]
  readonly meta?: Readonly<Record<string, unknown>>
}

export interface AcpResumeSessionClientOptions {
  readonly cwd?: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServers?: readonly AcpMcpServerSpec[]
  readonly replayFromStart?: boolean
  readonly meta?: Readonly<Record<string, unknown>>
}

export interface AcpCreateSessionResult {
  readonly sessionId: string
  readonly configOptions: readonly AcpConfigOption[]
  readonly availableCommands: readonly AcpSlashCommand[]
  readonly tier?: AcpTierInfo
}

export interface AcpSendPromptResult {
  readonly turnId: string
  readonly messageId?: string
  readonly stopReason?: AcpStopReason
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
  readonly telemetry: AcpTurnTelemetry
  readonly ineligible?: { readonly reason: string; readonly verificationUrl?: string }
}

interface ToolInterval {
  readonly startMs: number
  readonly endMs: number
}

interface ActiveTurnTracker {
  readonly turnId: string
  readonly sessionId: string
  readonly startedAtMs: number
  firstChunkAtMs?: number
  outputChars: number
  toolStarts: Map<string, number>
  toolIntervals: ToolInterval[]
  toolCallCount: number
  lastUsage?: AcpUsageSnapshot
  ineligible?: { readonly reason: string; readonly verificationUrl?: string }
  idleEmitted: boolean
  v2Resolve?: (info: {
    readonly stopReason?: AcpStopReason
    readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
  }) => void
}

function computeMergedDurationMs(
  intervals: readonly ToolInterval[],
  clipStartMs?: number,
  clipEndMs?: number,
): number {
  if (intervals.length === 0) return 0
  const clipped: Array<{ startMs: number; endMs: number }> = []
  for (const interval of intervals) {
    const startMs = clipStartMs !== undefined ? Math.max(interval.startMs, clipStartMs) : interval.startMs
    const endMs = clipEndMs !== undefined ? Math.min(interval.endMs, clipEndMs) : interval.endMs
    if (endMs > startMs) {
      clipped.push({ startMs, endMs })
    }
  }
  if (clipped.length === 0) return 0
  clipped.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  let total = 0
  let curStart = clipped[0]!.startMs
  let curEnd = clipped[0]!.endMs
  for (let i = 1; i < clipped.length; i += 1) {
    const next = clipped[i]!
    if (next.startMs <= curEnd) {
      curEnd = Math.max(curEnd, next.endMs)
    } else {
      total += curEnd - curStart
      curStart = next.startMs
      curEnd = next.endMs
    }
  }
  total += curEnd - curStart
  return total
}

function estimateGeneratedTokens(
  usage: AcpUsageSnapshot | undefined,
  outputChars: number,
): number {
  if (usage) {
    const output = usage.outputTokens
    const thought = usage.thoughtTokens
    if (output !== undefined || thought !== undefined) {
      const outVal = Math.max(0, output ?? 0)
      const thoughtVal = Math.max(0, thought ?? 0)
      if (thoughtVal > 0 && outVal > 0) {
        // When inputTokens + outputTokens already reaches totalTokens (and thoughtTokens <= outputTokens),
        // outputTokens already includes reasoning/thought tokens, so avoid double-counting.
        if (
          usage.totalTokens !== undefined &&
          usage.inputTokens !== undefined &&
          usage.inputTokens + outVal >= usage.totalTokens &&
          thoughtVal <= outVal
        ) {
          return outVal
        }
        return outVal + thoughtVal
      }
      return outVal + thoughtVal
    }
  }
  return Math.round(outputChars / 4)
}

function mergeAcpUsage(
  previous: AcpUsageSnapshot | undefined,
  incoming: AcpUsageSnapshot,
): AcpUsageSnapshot {
  const merged: Record<string, unknown> = {
    ...previous,
    ...incoming,
  }
  if (
    incoming.costCurrency !== undefined &&
    incoming.costCurrency !== 'USD' &&
    incoming.costUsd === undefined
  ) {
    delete merged.costUsd
  } else if (
    incoming.costCurrency === undefined &&
    incoming.costUsd !== undefined &&
    typeof previous?.costCurrency === 'string' &&
    previous.costCurrency !== 'USD'
  ) {
    merged.costCurrency = 'USD'
  }
  return merged as AcpUsageSnapshot
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function hasNonEmptyMeta(
  meta: Readonly<Record<string, unknown>> | undefined,
): meta is Readonly<Record<string, unknown>> {
  if (!isRec(meta)) return false
  for (const key of Object.keys(meta)) {
    if (meta[key] !== undefined) return true
  }
  return false
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

export function toWireMcpServers(
  servers: readonly AcpMcpServerSpec[],
  protocolVersion?: AcpProtocolVersion,
): Record<string, unknown>[] {
  const isV2 = (protocolVersion ?? 1) >= 2
  return servers.map((server) => {
    if (server.transport === 'http') {
      return {
        type: 'http',
        name: server.name,
        url: server.url,
        headers: server.headers ?? [],
      }
    }
    return {
      ...(isV2 ? { type: 'stdio' } : {}),
      name: server.name,
      command: server.command,
      args: server.args ?? [],
      env: server.env ?? [],
    }
  })
}

/**
 * Dual-stack ACP v1/v2 client wrapping a single bidirectional stdio transport.
 * Normalizes both v1 blocking-prompt turns and v2 async state_update turns into
 * one uniform event and telemetry stream.
 */
export class AcpClient {
  private readonly transport: AcpTransport
  private readonly rpc: NdjsonJsonRpcConnection
  private readonly clientName: string
  private readonly clientTitle: string
  private readonly clientVersion: string
  private readonly now: () => number
  private readonly promptTimeoutMs: number
  private readonly onEvent?: (event: NormalizedSessionEvent) => void
  private readonly onAuthStatusUpdate?: (status: AcpAuthStatusResult) => void
  private readonly onPermissionRequest?: AcpClientOptions['onPermissionRequest']
  private readonly onElicitationRequest?: AcpClientOptions['onElicitationRequest']
  private readonly onTerminalOutput?: AcpClientOptions['onTerminalOutput']
  private readonly terminalManager: AcpTerminalManager

  private capabilitiesValue?: AcpAgentCapabilities
  private authMethodsValue: readonly AcpAuthMethod[] = []
  private readonly activeTurns = new Map<string, ActiveTurnTracker>()
  private readonly activeTurnIdsBySession = new Map<string, string[]>()

  constructor(options: AcpClientOptions) {
    this.transport = options.transport
    this.clientName = options.clientName ?? 'metis'
    this.clientTitle = options.clientTitle ?? 'Metis'
    this.clientVersion = options.clientVersion ?? '0.1.0'
    this.now = options.now ?? (() => Date.now())
    this.promptTimeoutMs = options.promptTimeoutMs ?? 0
    this.onEvent = options.onEvent
    this.onAuthStatusUpdate = options.onAuthStatusUpdate
    this.onPermissionRequest = options.onPermissionRequest
    this.onElicitationRequest = options.onElicitationRequest
    this.onTerminalOutput = options.onTerminalOutput
    this.terminalManager = new AcpTerminalManager({
      now: this.now,
      ...(options.terminalSpawn ? { spawnProcess: options.terminalSpawn } : {}),
      ...(options.terminalBaseEnv ? { baseEnv: options.terminalBaseEnv } : {}),
      ...(options.resolveTerminalEnv ? { resolveTerminalEnv: options.resolveTerminalEnv } : {}),
      ...(options.terminalMaxConcurrent !== undefined
        ? { maxConcurrentTerminals: options.terminalMaxConcurrent }
        : {}),
      ...(options.terminalOutputThrottleMs !== undefined
        ? { outputThrottleMs: options.terminalOutputThrottleMs }
        : {}),
      onTerminalOutput: (update) => {
        try {
          this.onTerminalOutput?.(update)
        } catch {
          // Keep wire alive even if a subscriber throws.
        }
        this.emit({
          kind: 'terminal_output',
          ...(update.sessionId ? { sessionId: update.sessionId } : {}),
          terminalId: update.terminalId,
          output: update.output,
          truncated: update.truncated,
          ...(update.exitStatus !== undefined ? { exitStatus: update.exitStatus } : {}),
        })
      },
    })

    this.rpc = new NdjsonJsonRpcConnection({
      input: options.transport.input,
      output: options.transport.output,
      defaultTimeoutMs: options.defaultTimeoutMs ?? 30_000,
      onRequest: (method, params) => this.handleAgentRequest(method, params),
      onNotification: (method, params) => this.handleAgentNotification(method, params),
      onClose: (err) => {
        this.terminalManager.dispose()
        const errorPayload = {
          code: err instanceof JsonRpcError ? err.code : -32099,
          message: err?.message || 'ACP process closed unexpectedly',
        }
        for (const tracker of this.activeTurns.values()) {
          if (!tracker.idleEmitted) {
            tracker.idleEmitted = true
            this.emit({
              kind: 'state_update',
              sessionId: tracker.sessionId,
              state: 'idle',
              stopReason: 'error',
              error: errorPayload,
            })
          }
          tracker.v2Resolve?.({ stopReason: 'error', error: errorPayload })
          tracker.v2Resolve = undefined
        }
        this.activeTurns.clear()
        this.activeTurnIdsBySession.clear()
        options.onClose?.(err)
      },
    })
  }

  get capabilities(): AcpAgentCapabilities | undefined {
    return this.capabilitiesValue
  }

  get authMethods(): readonly AcpAuthMethod[] {
    return this.authMethodsValue
  }

  get isClosed(): boolean {
    return this.rpc.isClosed
  }

  async initialize(options: AcpInitializeOptions = {}): Promise<{
    readonly capabilities: AcpAgentCapabilities
    readonly authMethods: readonly AcpAuthMethod[]
  }> {
    const preferredVersion: AcpProtocolVersion = options.preferredVersion ?? 2
    const advertiseTerminalAuth = options.advertiseTerminalAuth ?? true

    const sessionCapabilities = {
      compaction: {},
      notices: {},
    }

    const params =
      preferredVersion === 2
        ? {
            protocolVersion: 2,
            info: {
              name: this.clientName,
              title: this.clientTitle,
              version: this.clientVersion,
            },
            capabilities: {
              ...(advertiseTerminalAuth ? { auth: { terminal: {} } } : {}),
              terminal: true,
              elicitation: { form: {}, url: {} },
              plan: {},
              subagents: {},
              session: { ...sessionCapabilities },
            },
          }
        : {
            protocolVersion: 1,
            clientInfo: {
              name: this.clientName,
              version: this.clientVersion,
            },
            clientCapabilities: {
              ...(advertiseTerminalAuth ? { auth: { terminal: true } } : {}),
              terminal: true,
              elicitation: { form: {}, url: {} },
              plan: {},
              subagents: {},
              session: { ...sessionCapabilities },
            },
          }

    const raw = await this.rpc.request('initialize', params)
    const normalized = normalizeInitializeResult(raw)
    this.capabilitiesValue = normalized.capabilities
    this.authMethodsValue = normalized.authMethods
    return normalized
  }

  /**
   * Connect with automatic v2 -> v1 clean reconnect:
   * Per ACP v2 migration rules & agy 1.5.30 field probe, a v1-only agent that
   * downgrades a v2 initialize ignores v2 `capabilities`, losing v1 client
   * capabilities like `auth.terminal` (so `terminal-login` disappears).
   * When that downgrade is detected, this factory cleanly reopens a fresh
   * transport and initializes natively as v1.
   */
  static async connectWithNegotiation(
    createTransport: () => AcpTransport,
    options: Omit<AcpClientOptions, 'transport'> & AcpInitializeOptions = {},
  ): Promise<{
    readonly client: AcpClient
    readonly capabilities: AcpAgentCapabilities
    readonly authMethods: readonly AcpAuthMethod[]
    readonly renegotiatedAsV1: boolean
  }> {
    const preferredVersion = options.preferredVersion ?? 2
    const advertiseTerminalAuth = options.advertiseTerminalAuth ?? true

    const firstClient = new AcpClient({ ...options, transport: createTransport() })
    try {
      const first = await firstClient.initialize({ preferredVersion, advertiseTerminalAuth })
      if (preferredVersion === 2 && first.capabilities.protocolVersion === 1 && advertiseTerminalAuth) {
        const hasTerminalAuth = first.authMethods.some(
          (m) => m.type?.trim().toLowerCase() === 'terminal',
        )
        if (!hasTerminalAuth) {
          firstClient.close()
          const v1Client = new AcpClient({ ...options, transport: createTransport() })
          try {
            const v1 = await v1Client.initialize({ preferredVersion: 1, advertiseTerminalAuth })
            return {
              client: v1Client,
              capabilities: v1.capabilities,
              authMethods: v1.authMethods,
              renegotiatedAsV1: true,
            }
          } catch (err) {
            v1Client.close()
            throw err
          }
        }
      }
      return {
        client: firstClient,
        capabilities: first.capabilities,
        authMethods: first.authMethods,
        renegotiatedAsV1: false,
      }
    } catch (err) {
      firstClient.close()
      throw err
    }
  }

  async createSession(params: AcpCreateSessionParams): Promise<AcpCreateSessionResult> {
    const wireParams: Record<string, unknown> = {
      cwd: params.cwd,
      mcpServers: toWireMcpServers(params.mcpServers ?? [], this.capabilitiesValue?.protocolVersion),
    }
    if (params.additionalDirectories && params.additionalDirectories.length > 0) {
      wireParams.additionalDirectories = [...params.additionalDirectories]
    }
    if (hasNonEmptyMeta(params.meta)) {
      wireParams._meta = params.meta
    }
    const raw = await this.rpc.request('session/new', wireParams)
    if (!isRec(raw) || typeof raw.sessionId !== 'string') {
      throw new JsonRpcError(-32603, 'ACP session/new returned no sessionId')
    }
    const tier = extractTierInfo(raw)
    return {
      sessionId: raw.sessionId,
      configOptions: normalizeConfigOptions(raw.configOptions),
      availableCommands: normalizeSlashCommands(raw.availableCommands),
      ...(tier ? { tier } : {}),
    }
  }

  async getSessionOptions(params: AcpSessionOptionsParams = {}): Promise<AcpSessionOptionsResult> {
    const wireParams: Record<string, unknown> = {}
    if (params.cwd) {
      wireParams.cwd = params.cwd
    }
    if (params.additionalDirectories && params.additionalDirectories.length > 0) {
      wireParams.additionalDirectories = [...params.additionalDirectories]
    }
    if (params.sessionId) {
      wireParams.sessionId = params.sessionId
    }
    try {
      const raw = await this.rpc.request('session/options', wireParams)
      return normalizeSessionOptionsResult(raw)
    } catch (err) {
      if (
        err instanceof JsonRpcError &&
        (err.code === -32601 || /not\s+(?:supported|implemented|found)/i.test(err.message))
      ) {
        return { supported: false, configOptions: [] }
      }
      throw err
    }
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
    type?: AcpConfigOptionType | string,
  ): Promise<readonly AcpConfigOption[]> {
    const isV2 = this.capabilitiesValue?.protocolVersion === 2
    const resolvedType = type ?? (typeof value === 'boolean' ? 'boolean' : 'select')
    const raw = await this.rpc.request('session/set_config_option', {
      sessionId,
      configId,
      value,
      ...(isV2 ? { type: resolvedType } : {}),
    })
    return isRec(raw) ? normalizeConfigOptions(raw.configOptions) : []
  }

  async listSessions(): Promise<unknown> {
    return this.rpc.request('session/list', {})
  }

  async resumeSession(
    sessionId: string,
    optionsOrReplay: boolean | AcpResumeSessionClientOptions = false,
  ): Promise<unknown> {
    const protocolVersion = this.capabilitiesValue?.protocolVersion
    const isV2 = protocolVersion === 2
    const options: AcpResumeSessionClientOptions =
      typeof optionsOrReplay === 'boolean'
        ? { replayFromStart: optionsOrReplay }
        : optionsOrReplay

    const wireParams: Record<string, unknown> = { sessionId }
    if (options.cwd) {
      wireParams.cwd = options.cwd
    }
    if (options.additionalDirectories && options.additionalDirectories.length > 0) {
      wireParams.additionalDirectories = [...options.additionalDirectories]
    }
    if (options.mcpServers !== undefined) {
      wireParams.mcpServers = toWireMcpServers(options.mcpServers, protocolVersion)
    }
    if (isV2 && options.replayFromStart) {
      wireParams.replayFrom = { type: 'start' }
    }
    if (hasNonEmptyMeta(options.meta)) {
      wireParams._meta = options.meta
    }
    return this.rpc.request('session/resume', wireParams)
  }

  async forkSession(
    sessionId: string,
    params?: AcpForkSessionParams,
  ): Promise<AcpForkSessionResult> {
    const wireParams: Record<string, unknown> = { sessionId }
    if (params?.cursorId) {
      wireParams.cursorId = params.cursorId
    }
    if (params?.cwd) {
      wireParams.cwd = params.cwd
    }
    if (params?.additionalDirectories && params.additionalDirectories.length > 0) {
      wireParams.additionalDirectories = [...params.additionalDirectories]
    }
    if (params?.mcpServers !== undefined) {
      wireParams.mcpServers = toWireMcpServers(
        params.mcpServers,
        this.capabilitiesValue?.protocolVersion,
      )
    }
    const meta = params?.meta
    if (hasNonEmptyMeta(meta)) {
      wireParams._meta = meta
    }
    try {
      const raw = await this.rpc.request('session/fork', wireParams)
      const normalized = normalizeForkSessionResult(raw)
      if (!normalized.sessionId) {
        throw new JsonRpcError(-32603, 'ACP session/fork returned no sessionId')
      }
      return normalized
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) {
        return { supported: false }
      }
      throw err
    }
  }

  async rewindSession(
    sessionId: string,
    params?: AcpRewindSessionParams,
  ): Promise<AcpRewindSessionResult> {
    const wireParams: Record<string, unknown> = {
      sessionId,
      ...(params?.cursorId ? { cursorId: params.cursorId } : {}),
      ...(params?.messageId ? { messageId: params.messageId } : {}),
    }
    try {
      const raw = await this.rpc.request('session/rewind', wireParams)
      return normalizeRewindSessionResult(raw)
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) {
        return { supported: false, ok: false }
      }
      throw err
    }
  }

  async getAuthStatus(): Promise<AcpAuthStatusResult> {
    try {
      const raw = await this.rpc.request('auth/status', {})
      const normalized = normalizeAuthStatusResult(raw, this.now())
      if (normalized.authMethods !== undefined) {
        this.authMethodsValue = normalized.authMethods
      }
      return normalized
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) {
        return {
          supported: false,
          state: 'unknown',
          accounts: [],
          checkedAtMs: this.now(),
        }
      }
      throw err
    }
  }

  async authenticate(methodId: string): Promise<AcpAuthenticateResult> {
    const trimmedMethodId = typeof methodId === 'string' ? methodId.trim() : ''
    if (!trimmedMethodId) {
      throw new Error('ACP authenticate requires a non-empty methodId')
    }
    if (this.authMethodsValue.length === 0 && this.capabilitiesValue?.supportsAuthStatus) {
      try {
        await this.getAuthStatus()
      } catch {
        // Best-effort refresh to discover terminal auth methods before login RPC.
      }
    }
    const lowerMethodId = trimmedMethodId.toLowerCase()
    const matchedMethod =
      this.authMethodsValue.find((m) => m.id === trimmedMethodId) ??
      this.authMethodsValue.find((m) => m.id.toLowerCase() === lowerMethodId)
    if (matchedMethod?.type?.trim().toLowerCase() === 'terminal') {
      throw new Error(
        `Terminal auth method "${trimmedMethodId}" must be launched via PTY, not JSON-RPC authenticate`,
      )
    }
    const isV2 = this.capabilitiesValue?.protocolVersion === 2
    const rpcMethod = isV2 ? 'auth/login' : 'authenticate'
    try {
      const raw = await this.rpc.request(rpcMethod, { methodId: trimmedMethodId })
      const normalized = normalizeAuthenticateResult(raw, this.now())
      if (normalized.status?.authMethods !== undefined) {
        this.authMethodsValue = normalized.status.authMethods
      }
      return normalized
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) {
        return { supported: false, ok: false }
      }
      throw err
    }
  }

  async logout(): Promise<AcpLogoutResult> {
    const isV2 = this.capabilitiesValue?.protocolVersion === 2
    const rpcMethod = isV2 ? 'auth/logout' : 'logout'
    try {
      const raw = await this.rpc.request(rpcMethod, {})
      const ok = isRec(raw) && typeof raw.ok === 'boolean' ? raw.ok : true
      return { supported: true, ok }
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) {
        return { supported: false, ok: false }
      }
      throw err
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.rpc.request('session/close', { sessionId }, { timeoutMs: 3_000 })
  }

  cancelSession(sessionId: string): void {
    this.rpc.notify('session/cancel', { sessionId })
  }

  async getQuotaStatus(): Promise<QuotaSnapshot | null> {
    if (!this.capabilitiesValue?.supportsQuotaStatus) return null
    const raw = await this.rpc.request('quota/status', {})
    return normalizeQuotaSnapshot(raw, 'acp_protocol', this.now())
  }

  async sendPrompt(
    sessionId: string,
    prompt: readonly AcpPromptBlock[],
    options: { readonly idempotencyKey?: string; readonly signal?: AbortSignal } = {},
  ): Promise<AcpSendPromptResult> {
    const isV2 = this.capabilitiesValue?.protocolVersion === 2
    const turnId = randomUUID()
    const startedAtMs = this.now()

    const tracker: ActiveTurnTracker = {
      turnId,
      sessionId,
      startedAtMs,
      outputChars: 0,
      toolStarts: new Map<string, number>(),
      toolIntervals: [],
      toolCallCount: 0,
      idleEmitted: false,
    }
    this.activeTurns.set(turnId, tracker)
    let sessionTurnIds = this.activeTurnIdsBySession.get(sessionId)
    if (!sessionTurnIds) {
      sessionTurnIds = []
      this.activeTurnIdsBySession.set(sessionId, sessionTurnIds)
    }
    sessionTurnIds.push(turnId)

    if (!isV2) {
      this.emit({ kind: 'state_update', sessionId, state: 'running' })
    }

    const onAbort = (): void => {
      this.cancelSession(sessionId)
      if (isV2) {
        if (!tracker.idleEmitted) {
          tracker.idleEmitted = true
          this.emit({ kind: 'state_update', sessionId, state: 'idle', stopReason: 'cancelled' })
        }
        tracker.v2Resolve?.({ stopReason: 'cancelled' })
        tracker.v2Resolve = undefined
      }
    }
    if (options.signal) {
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      const wireParams: Record<string, unknown> = {
        sessionId,
        prompt,
        ...(isV2 && options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      }

      if (!isV2) {
        const raw = await this.rpc.request('session/prompt', wireParams, {
          timeoutMs: this.promptTimeoutMs,
          signal: options.signal,
        })
        const stopReason = isRec(raw) ? str(raw.stopReason) : undefined
        const turnUsage = extractTurnUsage(raw)
        if (turnUsage) {
          tracker.lastUsage = mergeAcpUsage(tracker.lastUsage, turnUsage)
          this.emit({ kind: 'usage', sessionId, usage: tracker.lastUsage })
        }
        tracker.idleEmitted = true
        this.emit({
          kind: 'state_update',
          sessionId,
          state: 'idle',
          ...(stopReason ? { stopReason } : {}),
        })
        const telemetry = this.finalizeTelemetry(tracker, stopReason)
        return {
          turnId,
          ...(stopReason ? { stopReason } : {}),
          telemetry,
          ...(tracker.ineligible ? { ineligible: tracker.ineligible } : {}),
        }
      }

      // ACP v2: `session/prompt` acknowledges insertion with `messageId`;
      // turn completion arrives asynchronously via `state_update: idle`.
      const idlePromise = new Promise<{
        readonly stopReason?: AcpStopReason
        readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
      }>((resolve) => {
        tracker.v2Resolve = resolve
      })
      const ack = await this.rpc.request('session/prompt', wireParams, {
        timeoutMs: 30_000,
        signal: options.signal,
      })
      const messageId = isRec(ack) ? str(ack.messageId) : undefined
      const done = await idlePromise
      const telemetry = this.finalizeTelemetry(tracker, done.stopReason)
      return {
        turnId,
        ...(messageId ? { messageId } : {}),
        ...(done.stopReason ? { stopReason: done.stopReason } : {}),
        ...(done.error ? { error: done.error } : {}),
        telemetry,
        ...(tracker.ineligible ? { ineligible: tracker.ineligible } : {}),
      }
    } catch (err) {
      if (!tracker.idleEmitted) {
        tracker.idleEmitted = true
        const stopReason: AcpStopReason =
          err instanceof JsonRpcError && err.code === -32800 ? 'cancelled' : 'error'
        this.emit({
          kind: 'state_update',
          sessionId,
          state: 'idle',
          stopReason,
          error: {
            code: err instanceof JsonRpcError ? err.code : -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        })
      }
      throw err
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      this.activeTurns.delete(turnId)
      const sessionTurnIds = this.activeTurnIdsBySession.get(sessionId)
      if (sessionTurnIds) {
        const idx = sessionTurnIds.indexOf(turnId)
        if (idx !== -1) sessionTurnIds.splice(idx, 1)
        if (sessionTurnIds.length === 0) {
          this.activeTurnIdsBySession.delete(sessionId)
        }
      }
    }
  }

  close(): void {
    this.terminalManager.dispose()
    this.rpc.close()
    this.transport.dispose()
  }

  private emit(event: NormalizedSessionEvent): void {
    try {
      this.onEvent?.(event)
    } catch {
      // Keep wire alive even if a UI subscriber throws.
    }
  }

  private finalizeTelemetry(
    tracker: ActiveTurnTracker,
    stopReason?: AcpStopReason,
  ): AcpTurnTelemetry {
    const completedAtMs = this.now()
    for (const started of tracker.toolStarts.values()) {
      tracker.toolIntervals.push({ startMs: started, endMs: Math.max(started, completedAtMs) })
    }
    tracker.toolStarts.clear()

    const totalMs = Math.max(0, completedAtMs - tracker.startedAtMs)
    const toolDurationMs = computeMergedDurationMs(
      tracker.toolIntervals,
      tracker.startedAtMs,
      completedAtMs,
    )
    const llmMs = Math.max(0, totalMs - toolDurationMs)
    const ttftMs =
      tracker.firstChunkAtMs !== undefined
        ? Math.max(0, tracker.firstChunkAtMs - tracker.startedAtMs)
        : undefined
    const genStartMs = tracker.firstChunkAtMs ?? tracker.startedAtMs
    const genToolDurationMs =
      tracker.firstChunkAtMs !== undefined
        ? computeMergedDurationMs(tracker.toolIntervals, genStartMs, completedAtMs)
        : toolDurationMs
    const genWindowMs = Math.max(1, completedAtMs - genStartMs - genToolDurationMs)
    const estimatedTokens = estimateGeneratedTokens(tracker.lastUsage, tracker.outputChars)
    const estimatedTokPerSec =
      estimatedTokens > 0 ? Math.round((estimatedTokens / (genWindowMs / 1000)) * 10) / 10 : undefined

    return {
      turnId: tracker.turnId,
      sessionId: tracker.sessionId,
      startedAtMs: tracker.startedAtMs,
      ...(tracker.firstChunkAtMs !== undefined ? { firstChunkAtMs: tracker.firstChunkAtMs } : {}),
      completedAtMs,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      totalMs,
      toolDurationMs,
      llmMs,
      toolCallCount: tracker.toolCallCount,
      outputChars: tracker.outputChars,
      ...(estimatedTokPerSec !== undefined ? { estimatedTokPerSec } : {}),
      ...(stopReason ? { stopReason } : {}),
      ...(tracker.lastUsage ? { usage: tracker.lastUsage } : {}),
    }
  }

  private handleAgentNotification(method: string, params: unknown): void {
    if (method === 'auth/status_update') {
      const status = normalizeAuthStatusResult(params, this.now())
      if (status.authMethods !== undefined) {
        this.authMethodsValue = status.authMethods
      }
      try {
        this.onAuthStatusUpdate?.(status)
      } catch {
        // Keep wire alive even if a subscriber throws.
      }
      return
    }

    if (method === 'quota/status_update') {
      const snapshot = normalizeQuotaSnapshot(params, 'acp_protocol', this.now())
      this.emit({ kind: 'quota_update', snapshot })
      return
    }

    if (method === 'elicitation/complete') {
      const event = normalizeElicitationComplete(params)
      if (event) {
        this.emit(event)
      }
      return
    }

    if (method !== 'session/update' || !isRec(params)) {
      return
    }

    const sessionId = str(params.sessionId)
    if (!sessionId) return
    const events = normalizeSessionUpdate(sessionId, params.update)
    const tracker = this.getCurrentTurnTracker(sessionId)

    for (const event of events) {
      if (tracker) {
        this.recordTelemetryEvent(tracker, event)
      }
      this.emit(event)
      if (tracker && event.kind === 'state_update' && event.state === 'idle') {
        tracker.idleEmitted = true
        tracker.v2Resolve?.({
          ...(event.stopReason ? { stopReason: event.stopReason } : {}),
          ...(event.error ? { error: event.error } : {}),
        })
        tracker.v2Resolve = undefined
      }
    }
  }

  private getCurrentTurnTracker(sessionId: string): ActiveTurnTracker | undefined {
    const turnIds = this.activeTurnIdsBySession.get(sessionId)
    if (!turnIds || turnIds.length === 0) return undefined
    for (const id of turnIds) {
      const candidate = this.activeTurns.get(id)
      if (candidate && !candidate.idleEmitted) return candidate
    }
    return this.activeTurns.get(turnIds[0]!)
  }

  private recordTelemetryEvent(tracker: ActiveTurnTracker, event: NormalizedSessionEvent): void {
    const t = this.now()
    if (event.kind === 'message_chunk' && event.role === 'assistant') {
      if (tracker.firstChunkAtMs === undefined) tracker.firstChunkAtMs = t
      tracker.outputChars += event.text.length
    } else if (event.kind === 'thought_chunk') {
      if (tracker.firstChunkAtMs === undefined) tracker.firstChunkAtMs = t
      tracker.outputChars += event.text.length
    } else if (event.kind === 'tool_call') {
      const id = event.tool.toolCallId
      const status = event.tool.status
      if (!tracker.toolStarts.has(id) && status !== 'completed' && status !== 'failed' && status !== 'cancelled') {
        tracker.toolStarts.set(id, t)
        tracker.toolCallCount += 1
      } else if (
        tracker.toolStarts.has(id) &&
        (status === 'completed' || status === 'failed' || status === 'cancelled')
      ) {
        const started = tracker.toolStarts.get(id)!
        tracker.toolIntervals.push({ startMs: started, endMs: Math.max(started, t) })
        tracker.toolStarts.delete(id)
      }
    } else if (event.kind === 'usage') {
      tracker.lastUsage = mergeAcpUsage(tracker.lastUsage, event.usage)
    } else if (event.kind === 'ineligible_detected') {
      tracker.ineligible = {
        reason: event.reason,
        ...(event.verificationUrl ? { verificationUrl: event.verificationUrl } : {}),
      }
    }
  }

  private async handleAgentRequest(method: string, params: unknown): Promise<unknown> {
    if (method === 'session/request_permission') {
      const rec = isRec(params) ? params : {}
      const sessionId = str(rec.sessionId) ?? ''
      const toolCall = isRec(rec.toolCall) ? rec.toolCall : undefined
      const rawOptions = Array.isArray(rec.options) ? rec.options : []
      const options = rawOptions
        .filter(isRec)
        .map((o) => ({
          optionId: str(o.optionId) ?? str(o.id) ?? '',
          name: str(o.name) ?? str(o.label) ?? '',
          ...(str(o.kind) ? { kind: str(o.kind) } : {}),
        }))
        .filter((o) => o.optionId.length > 0)

      const req: AcpPermissionRequest = {
        sessionId,
        ...(toolCall && str(toolCall.toolCallId) ? { toolCallId: str(toolCall.toolCallId) } : {}),
        ...(str(rec.title) ?? (toolCall ? str(toolCall.title) : undefined)
          ? { title: str(rec.title) ?? str(toolCall?.title) }
          : {}),
        ...(toolCall && str(toolCall.kind) ? { toolKind: str(toolCall.kind) } : {}),
        ...(toolCall && str(toolCall.name) ? { toolName: str(toolCall.name) } : {}),
        options,
        raw: params,
      }
      if (!this.onPermissionRequest) {
        return { outcome: { outcome: 'cancelled' } } satisfies AcpPermissionResponse
      }
      return this.onPermissionRequest(req)
    }

    if (method === 'elicitation/create') {
      const req = normalizeElicitationRequest(params)
      if (!this.onElicitationRequest) {
        return { action: 'cancel' } satisfies AcpElicitationResponse
      }
      return this.onElicitationRequest(req)
    }

    if (method === 'terminal/create') {
      return this.terminalManager.createAsync(params)
    }

    if (method === 'terminal/output') {
      return this.terminalManager.output(params)
    }

    if (method === 'terminal/wait_for_exit') {
      return this.terminalManager.waitForExit(params)
    }

    if (method === 'terminal/kill') {
      return this.terminalManager.kill(params)
    }

    if (method === 'terminal/release') {
      return this.terminalManager.release(params)
    }

    throw new JsonRpcError(-32601, `Client method not supported: ${method}`)
  }
}
