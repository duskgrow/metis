import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { AcpClient, type AcpCreateSessionParams, type AcpCreateSessionResult, type AcpSendPromptResult, type AcpTransport } from './client.ts'
import { validateMcpBudget } from './drivers.ts'
import { JsonRpcError } from './jsonrpc.ts'
import { extractTierInfo, normalizeConfigOptions, normalizeSlashCommands } from './normalizer.ts'
import type {
  AcpAgentCapabilities,
  AcpAuthMethod,
  AcpAuthStatusResult,
  AcpAuthStatusUpdateNotification,
  AcpAuthenticateResult,
  AcpElicitationRequest,
  AcpElicitationResponse,
  AcpEngineDriver,
  AcpForkSessionParams,
  AcpForkSessionResult,
  AcpLogoutResult,
  AcpPermissionRequest,
  AcpPermissionResponse,
  AcpPromptBlock,
  AcpRewindSessionParams,
  AcpRewindSessionResult,
  AcpSandboxSpec,
  AcpSandboxWrapper,
  AcpSessionOptionsParams,
  AcpSessionOptionsResult,
  AcpSpawnCommand,
  NormalizedSessionEvent,
} from './types.ts'

export interface ManagedChildProcess {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr?: Readable
  kill(signal?: NodeJS.Signals | number): boolean | void
}

export type AcpSpawnFn = (spec: AcpSpawnCommand) => ManagedChildProcess

export interface AcpSupervisorOptions {
  readonly maxConcurrentTurns?: number
  readonly maxConcurrentDelegatedTurns?: number
  readonly idleTimeoutMs?: number
  readonly sharedSpawnCwd?: string
  readonly now?: () => number
  readonly spawnImpl?: AcpSpawnFn
  readonly sandboxWrapper?: AcpSandboxWrapper
  readonly makeChildSessionKey?: (parentKey: string, childDriverSessionId: string, driverId: string) => string
  readonly onEvent?: (sessionKey: string, event: NormalizedSessionEvent) => void
  readonly onAuthStatusUpdate?: (update: AcpAuthStatusUpdateNotification) => void
  readonly onPermissionRequest?: (sessionKey: string, req: AcpPermissionRequest) => Promise<AcpPermissionResponse> | AcpPermissionResponse
  readonly onElicitationRequest?: (sessionKey: string, req: AcpElicitationRequest) => Promise<AcpElicitationResponse> | AcpElicitationResponse
}

export interface ManagedAcpSession {
  readonly sessionKey: string
  readonly driverId: string
  readonly sessionId: string
  readonly cwd: string
  readonly capabilities: AcpAgentCapabilities
  readonly authMethods: readonly AcpAuthMethod[]
  readonly createdAtMs: number
  lastActivityMs: number
  activeTurns: number
  running: boolean
  queuedTurns: number
  readonly client: AcpClient
  readonly parentSessionKey?: string
  readonly isSubagent?: boolean
}

export function makeAcpSubagentSessionId(driverId: string, childDriverSessionId: string): string {
  return `acp-${driverId}-sub-${childDriverSessionId}`
}

export function getChildSessionKey(driverId: string, childDriverSessionId: string): string {
  return makeAcpSubagentSessionId(driverId, childDriverSessionId)
}

export interface AcpOpenSessionParams extends AcpCreateSessionParams {
  readonly commandOverride?: string
  readonly extraArgs?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly sandbox?: AcpSandboxSpec
  readonly preferredProtocolVersion?: 1 | 2
}

export interface AcpResumeSessionParams extends AcpOpenSessionParams {
  readonly driverSessionId?: string
  readonly replayFromStart?: boolean
}

export interface AcpResumeSessionResult {
  readonly session: ManagedAcpSession
  readonly created: AcpCreateSessionResult
  readonly resumed: boolean
}

export interface AcpGetSessionOptionsParams extends AcpSessionOptionsParams {
  readonly sessionKey?: string
  readonly commandOverride?: string
  readonly extraArgs?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly sandbox?: AcpSandboxSpec
  readonly preferredProtocolVersion?: 1 | 2
}

export interface AcpAuthCommandOptions {
  readonly sessionKey?: string
  readonly cwd?: string
  readonly commandOverride?: string
  readonly extraArgs?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly sandbox?: AcpSandboxSpec
  readonly preferredProtocolVersion?: 1 | 2
}

export interface AcpSupervisorSendPromptOptions {
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
  readonly isDelegatedTurn?: boolean
}

export interface AcpSupervisorForkSessionParams extends AcpForkSessionParams {
  /**
   * Optional new logical sessionKey to immediately register the forked session under
   * on the same connection. Only supported when the session's driver enables
   * `supportsSharedProcess`; isolated (per-session) drivers should omit this and
   * open the returned `sessionId` via `resumeSession` in its own process.
   */
  readonly newSessionKey?: string
  /** Optional override for MCP schema byte budget validation (defaults to the session driver's maxMcpSchemaBytes). */
  readonly maxMcpSchemaBytes?: number
}

export interface AcpSupervisorForkSessionResult extends AcpForkSessionResult {
  readonly session?: ManagedAcpSession
}

const MAX_PENDING_EVENT_SESSIONS = 64
const MAX_PENDING_EVENTS_PER_SESSION = 256
const MAX_IGNORED_DRIVER_SESSIONS = 64
const MAX_ELICITATION_SESSION_KEYS = 256

interface RegistrationGrace {
  readonly sessionKey: string
  readonly events: NormalizedSessionEvent[]
}

interface ManagedAcpConnection {
  readonly key: string
  readonly driverId: string
  readonly shared: boolean
  readonly hasCustomSpawnOverrides: boolean
  readonly maxMcpSchemaBytes?: number
  readonly client: AcpClient
  readonly capabilities: AcpAgentCapabilities
  readonly authMethods: readonly AcpAuthMethod[]
  readonly sessionKeys: Set<string>
  readonly childSessionKeys: Set<string>
  readonly childToParentKey: Map<string, string>
  readonly driverSessionToKey: Map<string, string>
  readonly pendingEvents: Map<string, NormalizedSessionEvent[]>
  readonly registrationGrace: Map<string, RegistrationGrace>
  readonly ignoredDriverSessions: Set<string>
  readonly elicitationSessionKeys: Map<string, string>
  inFlight: number
  closed: boolean
  clientDisposed: boolean
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

interface QueuedTurn {
  readonly run: () => void
  readonly reject: (reason: unknown) => void
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

interface TurnConcurrencyPool {
  readonly limit: number
  active: number
  readonly queue: QueuedTurn[]
}

function normalizeExtraArgs(extraArgs?: readonly string[]): readonly string[] {
  return extraArgs && extraArgs.length > 0 ? [...extraArgs] : []
}

function defaultSpawn(spec: AcpSpawnCommand): ManagedChildProcess {
  const child = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env as NodeJS.ProcessEnv | undefined,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (!child.stdin || !child.stdout) {
    child.kill('SIGTERM')
    throw new Error(`Failed to open stdio pipes for ACP process: ${spec.command}`)
  }
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr ?? undefined,
    kill: (sig) => child.kill(sig),
  }
}

/**
 * Strip agent-internal `--sandbox` flags when Metis wraps the subprocess in an
 * outer OS sandbox to prevent nested namespace / bubblewrap failures.
 */
export function buildSpawnSpec(
  driver: AcpEngineDriver,
  options: {
    readonly commandOverride?: string
    readonly extraArgs?: readonly string[]
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly sandbox?: AcpSandboxSpec
    readonly sandboxWrapper?: AcpSandboxWrapper
  } = {},
): AcpSpawnCommand {
  const command = options.commandOverride?.trim() || driver.command
  const useOuterSandbox = options.sandbox !== undefined && options.sandbox.mode !== 'off'
  const extraArgs = normalizeExtraArgs(options.extraArgs)
  const combinedArgs = extraArgs.length > 0 ? [...driver.args, ...extraArgs] : [...driver.args]
  const args = useOuterSandbox
    ? combinedArgs.filter((arg) => arg !== '--sandbox')
    : combinedArgs

  const baseSpec: AcpSpawnCommand = {
    command,
    args,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
  }

  if (useOuterSandbox && options.sandboxWrapper && options.sandbox) {
    return options.sandboxWrapper(baseSpec, options.sandbox)
  }
  return baseSpec
}

/**
 * Manages ACP engine child processes with:
 * - driver-selected shared process multiplexing (`supportsSharedProcess`) or per-session isolation
 * - per-session routing for events, permission/elicitation reverse requests, and lifecycle
 * - deterministic concurrency gate (`maxConcurrentTurns` FIFO queue)
 * - idle session reaping (`reapIdleSessions`) and guaranteed child cleanup on close/dispose
 */
export class AcpSupervisor {
  private readonly maxConcurrentTurns: number
  private readonly maxConcurrentDelegatedTurns: number
  private readonly idleTimeoutMs: number
  private readonly sharedSpawnCwd?: string
  private readonly now: () => number
  private readonly spawnImpl: AcpSpawnFn
  private readonly sandboxWrapper?: AcpSandboxWrapper
  private readonly makeChildSessionKey?: AcpSupervisorOptions['makeChildSessionKey']
  private readonly onEvent?: AcpSupervisorOptions['onEvent']
  private readonly onAuthStatusUpdate?: AcpSupervisorOptions['onAuthStatusUpdate']
  private readonly onPermissionRequest?: AcpSupervisorOptions['onPermissionRequest']
  private readonly onElicitationRequest?: AcpSupervisorOptions['onElicitationRequest']

  private readonly sessions = new Map<string, ManagedAcpSession>()
  private readonly childSessions = new Map<string, ManagedAcpSession>()
  private readonly connections = new Map<string, ManagedAcpConnection>()
  private readonly connecting = new Map<string, Promise<ManagedAcpConnection>>()
  private readonly sessionConnections = new Map<string, ManagedAcpConnection>()
  private readonly turnControllers = new Map<string, Set<AbortController>>()
  private connectionSeq = 0
  private disposed = false
  private readonly userTurnPool: TurnConcurrencyPool
  private readonly delegatedTurnPool: TurnConcurrencyPool

  constructor(options: AcpSupervisorOptions = {}) {
    this.maxConcurrentTurns = Math.max(1, options.maxConcurrentTurns ?? 3)
    this.maxConcurrentDelegatedTurns = Math.max(
      1,
      options.maxConcurrentDelegatedTurns ?? Math.max(6, this.maxConcurrentTurns * 2),
    )
    this.userTurnPool = { limit: this.maxConcurrentTurns, active: 0, queue: [] }
    this.delegatedTurnPool = { limit: this.maxConcurrentDelegatedTurns, active: 0, queue: [] }
    this.idleTimeoutMs = options.idleTimeoutMs ?? 15 * 60 * 1000
    this.sharedSpawnCwd = options.sharedSpawnCwd
    this.now = options.now ?? (() => Date.now())
    this.spawnImpl = options.spawnImpl ?? defaultSpawn
    this.sandboxWrapper = options.sandboxWrapper
    this.makeChildSessionKey = options.makeChildSessionKey
    this.onEvent = options.onEvent
    this.onAuthStatusUpdate = options.onAuthStatusUpdate
    this.onPermissionRequest = options.onPermissionRequest
    this.onElicitationRequest = options.onElicitationRequest
  }

  private resolveSharedSpawnCwd(env?: Readonly<Record<string, string | undefined>>): string {
    const explicit = this.sharedSpawnCwd?.trim()
    const metisHome = env?.METIS_HOME?.trim() || process.env.METIS_HOME?.trim()
    const candidate = explicit
      ? resolve(explicit)
      : metisHome
        ? join(resolve(metisHome), 'acp-cwd')
        : join(homedir(), '.metis', 'acp-cwd')

    try {
      mkdirSync(candidate, { recursive: true, mode: 0o700 })
      if (statSync(candidate).isDirectory()) {
        return candidate
      }
    } catch {
      // Fall through to dedicated temporary fallback directory.
    }

    const fallbackDirName =
      typeof process.getuid === 'function'
        ? `metis-acp-cwd-${process.getuid()}`
        : 'metis-acp-cwd'
    const fallback = join(tmpdir(), fallbackDirName)
    let existingFallbackStat: ReturnType<typeof lstatSync> | undefined
    try {
      existingFallbackStat = lstatSync(fallback)
    } catch {
      // Does not exist yet; create below.
    }
    if (existingFallbackStat) {
      if (existingFallbackStat.isSymbolicLink() || !existingFallbackStat.isDirectory()) {
        throw new Error(`ACP shared spawn cwd fallback is not a real directory: ${fallback}`)
      }
    } else {
      mkdirSync(fallback, { recursive: true, mode: 0o700 })
    }
    const fallbackStat = lstatSync(fallback)
    if (fallbackStat.isSymbolicLink() || !fallbackStat.isDirectory()) {
      throw new Error(`ACP shared spawn cwd fallback is not a real directory: ${fallback}`)
    }
    return fallback
  }

  get activeSessionCount(): number {
    return this.sessions.size
  }

  get activeConnectionCount(): number {
    return this.connections.size
  }

  get runningTurnCount(): number {
    return this.userTurnPool.active
  }

  get queuedTurnCount(): number {
    return this.userTurnPool.queue.length
  }

  get runningDelegatedTurnCount(): number {
    return this.delegatedTurnPool.active
  }

  get queuedDelegatedTurnCount(): number {
    return this.delegatedTurnPool.queue.length
  }

  getSession(sessionKey: string): ManagedAcpSession | undefined {
    return this.sessions.get(sessionKey) ?? this.childSessions.get(sessionKey)
  }

  cancelSession(sessionKey: string): boolean {
    const session = this.sessions.get(sessionKey) ?? this.childSessions.get(sessionKey)
    if (!session || session.client.isClosed) return false
    session.client.cancelSession(session.sessionId)
    return true
  }

  /**
   * Query `session/options` either on an already-open session (`params.sessionKey`)
   * or by acquiring a connection for `driver` to preview available models/modes/options
   * before creating a session. Returns `{ supported: false, configOptions: [] }` on `-32601`.
   */
  async getSessionOptions(
    driver: AcpEngineDriver,
    params: AcpGetSessionOptionsParams = {},
  ): Promise<AcpSessionOptionsResult> {
    if (params.sessionKey) {
      const existing = this.sessions.get(params.sessionKey) ?? this.childSessions.get(params.sessionKey)
      if (existing && !existing.client.isClosed) {
        return existing.client.getSessionOptions({
          cwd: params.cwd ?? existing.cwd,
          additionalDirectories: params.additionalDirectories,
          sessionId: params.sessionId ?? existing.sessionId,
        })
      }
    }

    const extraArgs = normalizeExtraArgs(params.extraArgs)
    const openParams: AcpOpenSessionParams = {
      cwd: params.cwd ?? this.resolveSharedSpawnCwd(params.env),
      ...(params.additionalDirectories ? { additionalDirectories: params.additionalDirectories } : {}),
      ...(params.commandOverride ? { commandOverride: params.commandOverride } : {}),
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
      ...(params.env ? { env: params.env } : {}),
      ...(params.sandbox ? { sandbox: params.sandbox } : {}),
      ...(params.preferredProtocolVersion !== undefined
        ? { preferredProtocolVersion: params.preferredProtocolVersion }
        : {}),
    }

    const connection = await this.acquireConnection(`options:${driver.id}`, driver, openParams)
    connection.inFlight += 1
    try {
      return await connection.client.getSessionOptions({
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.additionalDirectories ? { additionalDirectories: params.additionalDirectories } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      })
    } finally {
      connection.inFlight = Math.max(0, connection.inFlight - 1)
      this.closeConnectionIfEmpty(connection)
    }
  }

  private async withDriverConnection<T>(
    purpose: string,
    driver: AcpEngineDriver,
    options: AcpAuthCommandOptions,
    fn: (client: AcpClient) => Promise<T>,
  ): Promise<T> {
    if (this.disposed) {
      throw new JsonRpcError(-32099, 'ACP supervisor disposed')
    }
    if (options.sessionKey) {
      const existingSession =
        this.sessions.get(options.sessionKey) ?? this.childSessions.get(options.sessionKey)
      if (existingSession && existingSession.driverId === driver.id && !existingSession.client.isClosed) {
        const existingConn = this.sessionConnections.get(options.sessionKey)
        if (existingConn && !existingConn.closed) {
          existingConn.inFlight += 1
          try {
            return await fn(existingSession.client)
          } finally {
            existingConn.inFlight = Math.max(0, existingConn.inFlight - 1)
            this.closeConnectionIfEmpty(existingConn)
          }
        }
        return fn(existingSession.client)
      }
    }

    const extraArgs = normalizeExtraArgs(options.extraArgs)
    const hasCustomSpawnOverrides =
      options.commandOverride !== undefined ||
      extraArgs.length > 0 ||
      options.env !== undefined ||
      (options.sandbox !== undefined && options.sandbox.mode !== 'off') ||
      options.preferredProtocolVersion !== undefined
    if (!hasCustomSpawnOverrides) {
      for (const conn of this.connections.values()) {
        if (
          conn.driverId === driver.id &&
          !conn.hasCustomSpawnOverrides &&
          !conn.closed &&
          !conn.client.isClosed
        ) {
          conn.inFlight += 1
          try {
            return await fn(conn.client)
          } finally {
            conn.inFlight = Math.max(0, conn.inFlight - 1)
            this.closeConnectionIfEmpty(conn)
          }
        }
      }
    }

    const openParams: AcpOpenSessionParams = {
      cwd: options.cwd ?? this.resolveSharedSpawnCwd(options.env),
      ...(options.commandOverride ? { commandOverride: options.commandOverride } : {}),
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.sandbox ? { sandbox: options.sandbox } : {}),
      ...(options.preferredProtocolVersion !== undefined
        ? { preferredProtocolVersion: options.preferredProtocolVersion }
        : {}),
    }

    const connection = await this.acquireConnection(`${purpose}:${driver.id}`, driver, openParams)
    connection.inFlight += 1
    try {
      return await fn(connection.client)
    } finally {
      connection.inFlight = Math.max(0, connection.inFlight - 1)
      this.closeConnectionIfEmpty(connection)
    }
  }

  /**
   * Query `auth/status` reusing an existing live connection for `driver` or acquiring
   * and cleanly releasing a temporary connection. Returns `{ supported: false, ... }` on `-32601`.
   */
  async getAuthStatus(
    driver: AcpEngineDriver,
    options: AcpAuthCommandOptions = {},
  ): Promise<AcpAuthStatusResult> {
    return this.withDriverConnection('auth-status', driver, options, (client) => client.getAuthStatus())
  }

  /**
   * Invoke agent-side `authenticate` (v1) or `auth/login` (v2) reusing an existing live
   * connection or acquiring and cleanly releasing a temporary connection.
   */
  async authenticate(
    driver: AcpEngineDriver,
    methodId: string,
    options: AcpAuthCommandOptions = {},
  ): Promise<AcpAuthenticateResult> {
    return this.withDriverConnection('auth-login', driver, options, (client) =>
      client.authenticate(methodId),
    )
  }

  /**
   * Invoke `logout` (v1) or `auth/logout` (v2) reusing an existing live connection or
   * acquiring and cleanly releasing a temporary connection.
   */
  async logout(
    driver: AcpEngineDriver,
    options: AcpAuthCommandOptions = {},
  ): Promise<AcpLogoutResult> {
    return this.withDriverConnection('auth-logout', driver, options, (client) => client.logout())
  }

  /**
   * Fork an active session via `session/fork` (optionally from a `cursorId` and/or with
   * updated `cwd`, `additionalDirectories`, `mcpServers`). Enforces `validateMcpBudget`
   * when `mcpServers` are provided and optionally registers the forked session under `newSessionKey`.
   */
  async forkSession(
    sessionKey: string,
    params?: AcpSupervisorForkSessionParams,
  ): Promise<AcpSupervisorForkSessionResult> {
    const session = this.sessions.get(sessionKey)
    const connection = this.sessionConnections.get(sessionKey)
    if (!session || !connection || connection.closed || session.client.isClosed) {
      throw new JsonRpcError(-32002, `Unknown or closed ACP session key: ${sessionKey}`)
    }
    if (
      params?.newSessionKey &&
      (this.sessions.has(params.newSessionKey) || this.childSessions.has(params.newSessionKey))
    ) {
      throw new Error(`ACP session already open for key: ${params.newSessionKey}`)
    }
    if (params?.newSessionKey && !connection.shared) {
      throw new JsonRpcError(
        -32602,
        `Cannot register forked session "${params.newSessionKey}" on isolated (non-shared) driver "${session.driverId}"; omit newSessionKey and open the returned sessionId via resumeSession`,
      )
    }

    const budget = params?.maxMcpSchemaBytes ?? connection.maxMcpSchemaBytes
    if (budget !== undefined && params?.mcpServers && params.mcpServers.length > 0) {
      const check = validateMcpBudget(params.mcpServers, budget)
      if (!check.ok) {
        throw new JsonRpcError(
          -32602,
          `MCP schema budget exceeded for ${session.driverId}: ${check.totalBytes}B > ${check.maxBytes}B`,
          check,
        )
      }
    }

    connection.inFlight += 1
    try {
      const forkParams: AcpForkSessionParams | undefined = params
        ? {
            ...(params.cursorId ? { cursorId: params.cursorId } : {}),
            ...(params.cwd ? { cwd: params.cwd } : {}),
            ...(params.additionalDirectories
              ? { additionalDirectories: params.additionalDirectories }
              : {}),
            ...(params.mcpServers !== undefined ? { mcpServers: params.mcpServers } : {}),
            ...(params.meta !== undefined ? { meta: params.meta } : {}),
          }
        : undefined
      const result = await session.client.forkSession(session.sessionId, forkParams)
      session.lastActivityMs = this.now()
      if (result.supported && result.sessionId && params?.newSessionKey) {
        const managed = this.registerManagedSession(
          params.newSessionKey,
          session.driverId,
          params.cwd ?? session.cwd,
          result.sessionId,
          connection,
        )
        return { ...result, session: managed }
      }
      return result
    } finally {
      connection.inFlight = Math.max(0, connection.inFlight - 1)
      this.closeConnectionIfEmpty(connection)
    }
  }

  /**
   * Rewind an active session via `session/rewind` to a `cursorId` or `messageId`.
   */
  async rewindSession(
    sessionKey: string,
    params?: AcpRewindSessionParams,
  ): Promise<AcpRewindSessionResult> {
    const session = this.sessions.get(sessionKey)
    const connection = this.sessionConnections.get(sessionKey)
    if (!session || !connection || connection.closed || session.client.isClosed) {
      throw new JsonRpcError(-32002, `Unknown or closed ACP session key: ${sessionKey}`)
    }

    connection.inFlight += 1
    try {
      const result = await session.client.rewindSession(session.sessionId, params)
      session.lastActivityMs = this.now()
      return result
    } finally {
      connection.inFlight = Math.max(0, connection.inFlight - 1)
      this.closeConnectionIfEmpty(connection)
    }
  }

  async openSession(
    sessionKey: string,
    driver: AcpEngineDriver,
    params: AcpOpenSessionParams,
  ): Promise<{ readonly session: ManagedAcpSession; readonly created: AcpCreateSessionResult }> {
    if (this.sessions.has(sessionKey) || this.childSessions.has(sessionKey)) {
      throw new Error(`ACP session already open for key: ${sessionKey}`)
    }

    const connection = await this.acquireConnection(sessionKey, driver, params)
    connection.inFlight += 1
    try {
      if (this.sessions.has(sessionKey)) {
        throw new Error(`ACP session already open for key: ${sessionKey}`)
      }
      const created = await connection.client.createSession({
        cwd: params.cwd,
        additionalDirectories: params.additionalDirectories,
        mcpServers: params.mcpServers,
        ...(params.meta !== undefined ? { meta: params.meta } : {}),
      })
      if (connection.closed || connection.client.isClosed) {
        throw new JsonRpcError(-32099, 'ACP connection closed before session registration')
      }
      if (this.sessions.has(sessionKey)) {
        throw new Error(`ACP session already open for key: ${sessionKey}`)
      }
      const managed = this.registerManagedSession(
        sessionKey,
        driver.id,
        params.cwd,
        created.sessionId,
        connection,
      )
      return { session: managed, created }
    } finally {
      connection.inFlight = Math.max(0, connection.inFlight - 1)
      this.closeConnectionIfEmpty(connection)
    }
  }

  /**
   * Spawn a subprocess (or reuse a shared connection) for an existing logical session
   * and attempt `session/resume` when the driver advertises `supportsResume` and
   * `driverSessionId` is provided. Falls back cleanly to `session/new` if resume is
   * unsupported or rejected by the engine.
   */
  async resumeSession(
    sessionKey: string,
    driver: AcpEngineDriver,
    params: AcpResumeSessionParams,
  ): Promise<AcpResumeSessionResult> {
    if (this.sessions.has(sessionKey) || this.childSessions.has(sessionKey)) {
      throw new Error(`ACP session already open for key: ${sessionKey}`)
    }

    const connection = await this.acquireConnection(sessionKey, driver, params)
    connection.inFlight += 1
    try {
      if (this.sessions.has(sessionKey)) {
        throw new Error(`ACP session already open for key: ${sessionKey}`)
      }
      const targetDriverSessionId = params.driverSessionId?.trim()
      if (targetDriverSessionId) {
        // Resuming the same driver session on a still-live shared connection must not
        // discard replay/update notifications emitted before session/resume resolves.
        connection.ignoredDriverSessions.delete(targetDriverSessionId)
      }
      if (targetDriverSessionId && connection.capabilities.supportsResume) {
        let created: AcpCreateSessionResult | undefined
        try {
          const raw = await connection.client.resumeSession(targetDriverSessionId, {
            cwd: params.cwd,
            ...(params.additionalDirectories && params.additionalDirectories.length > 0
              ? { additionalDirectories: params.additionalDirectories }
              : {}),
            mcpServers: params.mcpServers ?? [],
            replayFromStart: params.replayFromStart ?? false,
            ...(params.meta !== undefined ? { meta: params.meta } : {}),
          })
          const rec = isRec(raw) ? raw : {}
          const resumedSessionId =
            typeof rec.sessionId === 'string' && rec.sessionId.trim().length > 0
              ? rec.sessionId.trim()
              : targetDriverSessionId
          const tier = extractTierInfo(rec)
          created = {
            sessionId: resumedSessionId,
            configOptions: normalizeConfigOptions(rec.configOptions),
            availableCommands: normalizeSlashCommands(rec.availableCommands),
            ...(tier ? { tier } : {}),
          }
        } catch {
          if (connection.client.isClosed) {
            this.detachConnection(connection)
            this.disposeConnectionClient(connection)
            const opened = await this.openSession(sessionKey, driver, params)
            return { ...opened, resumed: false }
          }
          connection.ignoredDriverSessions.add(targetDriverSessionId)
        }

        if (created) {
          if (connection.closed || connection.client.isClosed) {
            throw new JsonRpcError(-32099, 'ACP connection closed before session registration')
          }
          if (this.sessions.has(sessionKey)) {
            throw new Error(`ACP session already open for key: ${sessionKey}`)
          }
          const managed = this.registerManagedSession(
            sessionKey,
            driver.id,
            params.cwd,
            created.sessionId,
            connection,
          )
          return { session: managed, created, resumed: true }
        }
      }

      const created = await connection.client.createSession({
        cwd: params.cwd,
        additionalDirectories: params.additionalDirectories,
        mcpServers: params.mcpServers,
        ...(params.meta !== undefined ? { meta: params.meta } : {}),
      })
      if (connection.closed || connection.client.isClosed) {
        throw new JsonRpcError(-32099, 'ACP connection closed before session registration')
      }
      if (this.sessions.has(sessionKey)) {
        throw new Error(`ACP session already open for key: ${sessionKey}`)
      }
      const managed = this.registerManagedSession(
        sessionKey,
        driver.id,
        params.cwd,
        created.sessionId,
        connection,
      )
      return { session: managed, created, resumed: false }
    } finally {
      connection.inFlight = Math.max(0, connection.inFlight - 1)
      this.closeConnectionIfEmpty(connection)
    }
  }

  private async acquireConnection(
    sessionKey: string,
    driver: AcpEngineDriver,
    params: AcpOpenSessionParams,
  ): Promise<ManagedAcpConnection> {
    if (this.disposed) {
      throw new JsonRpcError(-32099, 'ACP supervisor disposed')
    }
    if (driver.maxMcpSchemaBytes !== undefined && params.mcpServers && params.mcpServers.length > 0) {
      const check = validateMcpBudget(params.mcpServers, driver.maxMcpSchemaBytes)
      if (!check.ok) {
        throw new JsonRpcError(
          -32602,
          `MCP schema budget exceeded for ${driver.id}: ${check.totalBytes}B > ${check.maxBytes}B`,
          check,
        )
      }
    }

    const preferredVersion = params.preferredProtocolVersion ?? driver.preferredProtocolVersion ?? 2
    const shared = driver.supportsSharedProcess === true
    const key = shared
      ? this.sharedConnectionKey(driver, params)
      : `isolated:${sessionKey}:${++this.connectionSeq}`

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (shared) {
        const existing = this.connections.get(key)
        if (existing) {
          if (!existing.closed && !existing.client.isClosed) return existing
          this.detachConnection(existing)
          this.disposeConnectionClient(existing)
        }
      }

      let pending = shared ? this.connecting.get(key) : undefined
      if (!pending) {
        pending = this.createConnection(key, shared, driver, params, preferredVersion)
        if (shared) this.connecting.set(key, pending)
      }

      let connection: ManagedAcpConnection
      try {
        connection = await pending
      } finally {
        if (shared && this.connecting.get(key) === pending) {
          this.connecting.delete(key)
        }
      }

      if (connection.closed || connection.client.isClosed) {
        this.detachConnection(connection)
        this.disposeConnectionClient(connection)
        continue
      }
      return connection
    }

    throw new JsonRpcError(-32099, `Failed to acquire ACP connection for ${driver.id}`)
  }

  private sharedConnectionKey(driver: AcpEngineDriver, params: AcpOpenSessionParams): string {
    const sandboxActive = params.sandbox !== undefined && params.sandbox.mode !== 'off'
    const extraArgs = normalizeExtraArgs(params.extraArgs)
    const effectiveArgs = buildSpawnSpec(driver, {
      commandOverride: params.commandOverride,
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
      sandbox: params.sandbox,
    }).args
    const envEntries = params.env
      ? Object.entries(params.env)
          .filter((entry): entry is [string, string] => entry[1] !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      : []
    const material = JSON.stringify({
      driverId: driver.id,
      command: driver.command,
      args: effectiveArgs,
      commandOverride: params.commandOverride?.trim() || null,
      sandbox: sandboxActive ? params.sandbox : null,
      envHash:
        params.env === undefined
          ? null
          : createHash('sha256').update(JSON.stringify(envEntries)).digest('hex'),
    })
    return `shared:${createHash('sha256').update(material).digest('hex')}`
  }

  private async createConnection(
    key: string,
    shared: boolean,
    driver: AcpEngineDriver,
    params: AcpOpenSessionParams,
    preferredVersion: 1 | 2,
  ): Promise<ManagedAcpConnection> {
    const sandboxActive = params.sandbox !== undefined && params.sandbox.mode !== 'off'
    const extraArgs = normalizeExtraArgs(params.extraArgs)
    // Shared connections serve sessions across different workspaces, so avoid pinning
    // the long-lived process cwd to any one repository/worktree unless sandboxed.
    const spawnCwd = shared
      ? (sandboxActive ? params.cwd : this.resolveSharedSpawnCwd(params.env))
      : params.cwd
    const spawnSpec = buildSpawnSpec(driver, {
      commandOverride: params.commandOverride,
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
      cwd: spawnCwd,
      env: params.env,
      sandbox: params.sandbox,
      sandboxWrapper: this.sandboxWrapper,
    })

    const createTransport = (): AcpTransport => {
      const child = this.spawnImpl(spawnSpec)
      return {
        input: child.stdout,
        output: child.stdin,
        dispose: () => {
          try {
            child.kill('SIGTERM')
          } catch {
            // Ignore already-exited processes.
          }
        },
      }
    }

    let connection: ManagedAcpConnection | undefined
    const result = await AcpClient.connectWithNegotiation(createTransport, {
      preferredVersion,
      now: this.now,
      onEvent: (event) => {
        if (!connection || connection.closed) return
        this.routeConnectionEvent(connection, event)
      },
      onAuthStatusUpdate: this.onAuthStatusUpdate
        ? (status) => {
            if (this.disposed || connection?.closed) return
            try {
              this.onAuthStatusUpdate?.({ driverId: driver.id, status })
            } catch {
              // Keep wire alive even if a subscriber throws.
            }
          }
        : undefined,
      onPermissionRequest: this.onPermissionRequest
        ? (req) => {
            if (!connection) return { outcome: { outcome: 'cancelled' } }
            const sessionKey = this.resolveRequestSessionKey(connection, req.sessionId)
            if (!sessionKey) return { outcome: { outcome: 'cancelled' } }
            return this.onPermissionRequest!(sessionKey, req)
          }
        : undefined,
      onElicitationRequest: this.onElicitationRequest
        ? (req) => {
            if (!connection) return { action: 'cancel' }
            const sessionKey = this.resolveRequestSessionKey(connection, req.sessionId)
            if (!sessionKey) return { action: 'cancel' }
            if (req.elicitationId) {
              connection.elicitationSessionKeys.set(req.elicitationId, sessionKey)
              while (connection.elicitationSessionKeys.size > MAX_ELICITATION_SESSION_KEYS) {
                const oldest = connection.elicitationSessionKeys.keys().next().value
                if (oldest === undefined) break
                connection.elicitationSessionKeys.delete(oldest)
              }
            }
            const response = this.onElicitationRequest!(sessionKey, req)
            if (req.elicitationId && req.mode === 'form') {
              const elicId = req.elicitationId
              void Promise.resolve(response).finally(() => {
                connection?.elicitationSessionKeys.delete(elicId)
              })
            }
            return response
          }
        : undefined,
      onClose: () => {
        if (connection) this.handleConnectionClosed(connection)
      },
    })

    if (this.disposed) {
      result.client.close()
      throw new JsonRpcError(-32099, 'ACP supervisor disposed')
    }
    if (result.client.isClosed) {
      result.client.close()
      throw new JsonRpcError(-32099, `ACP connection closed during initialization for ${driver.id}`)
    }

    const hasCustomSpawnOverrides =
      params.commandOverride !== undefined ||
      extraArgs.length > 0 ||
      params.env !== undefined ||
      sandboxActive ||
      params.preferredProtocolVersion !== undefined

    connection = {
      key,
      driverId: driver.id,
      shared,
      hasCustomSpawnOverrides,
      ...(driver.maxMcpSchemaBytes !== undefined ? { maxMcpSchemaBytes: driver.maxMcpSchemaBytes } : {}),
      client: result.client,
      capabilities: result.capabilities,
      authMethods: result.authMethods,
      sessionKeys: new Set(),
      childSessionKeys: new Set(),
      childToParentKey: new Map(),
      driverSessionToKey: new Map(),
      pendingEvents: new Map(),
      registrationGrace: new Map(),
      ignoredDriverSessions: new Set(),
      elicitationSessionKeys: new Map(),
      inFlight: 0,
      closed: false,
      clientDisposed: false,
    }
    this.connections.set(key, connection)
    return connection
  }

  private resolveRequestSessionKey(connection: ManagedAcpConnection, sessionId?: string): string | undefined {
    const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined
    if (sid) {
      const mapped = connection.driverSessionToKey.get(sid)
      if (mapped) return mapped
      // Unmapped child or late-announced session: fall back when there is a single unambiguous root session.
      if (connection.sessionKeys.size === 1) {
        return connection.sessionKeys.values().next().value
      }
      return undefined
    }
    if (connection.sessionKeys.size === 1) {
      return connection.sessionKeys.values().next().value
    }
    return undefined
  }

  private registerChildSession(
    connection: ManagedAcpConnection,
    parentSessionKey: string,
    childDriverSessionId: string,
    cwd?: string | null,
  ): { readonly childSessionKey: string; readonly buffered: NormalizedSessionEvent[] } {
    const existingKey = connection.driverSessionToKey.get(childDriverSessionId)
    if (existingKey) {
      const buffered = connection.pendingEvents.get(childDriverSessionId) ?? []
      connection.pendingEvents.delete(childDriverSessionId)
      return { childSessionKey: existingKey, buffered }
    }

    const parent = this.sessions.get(parentSessionKey) ?? this.childSessions.get(parentSessionKey)
    const driverId = parent?.driverId ?? connection.driverId
    const childSessionKey = this.makeChildSessionKey
      ? this.makeChildSessionKey(parentSessionKey, childDriverSessionId, driverId)
      : makeAcpSubagentSessionId(driverId, childDriverSessionId)

    const ts = this.now()
    const managed: ManagedAcpSession = {
      sessionKey: childSessionKey,
      driverId,
      sessionId: childDriverSessionId,
      cwd: cwd?.trim() || parent?.cwd || '',
      capabilities: connection.capabilities,
      authMethods: connection.authMethods,
      createdAtMs: ts,
      lastActivityMs: ts,
      activeTurns: 1,
      running: true,
      queuedTurns: 0,
      client: connection.client,
      parentSessionKey,
      isSubagent: true,
    }

    connection.ignoredDriverSessions.delete(childDriverSessionId)
    connection.childSessionKeys.add(childSessionKey)
    connection.childToParentKey.set(childSessionKey, parentSessionKey)
    connection.driverSessionToKey.set(childDriverSessionId, childSessionKey)
    this.childSessions.set(childSessionKey, managed)
    this.sessionConnections.set(childSessionKey, connection)

    const buffered = connection.pendingEvents.get(childDriverSessionId) ?? []
    connection.pendingEvents.delete(childDriverSessionId)
    return { childSessionKey, buffered }
  }

  private deliverAndProcessSubagent(
    connection: ManagedAcpConnection,
    sessionKey: string,
    event: NormalizedSessionEvent,
  ): void {
    const childSession = this.childSessions.get(sessionKey)
    if (childSession) {
      childSession.lastActivityMs = this.now()
      if (event.kind === 'state_update') {
        const isChildRunning = event.state === 'running' || event.state === 'requires_action'
        childSession.running = isChildRunning
        childSession.activeTurns = isChildRunning ? Math.max(1, childSession.activeTurns) : 0
      }
    }

    if (event.kind === 'subagent' && event.childSessionId) {
      const { childSessionKey, buffered } = this.registerChildSession(
        connection,
        sessionKey,
        event.childSessionId,
        event.cwd,
      )
      const registeredChild = this.childSessions.get(childSessionKey)
      if (registeredChild && event.state) {
        const isChildRunning = event.state === 'running' || event.state === 'requires_action'
        registeredChild.running = isChildRunning
        registeredChild.activeTurns = isChildRunning ? Math.max(1, registeredChild.activeTurns) : 0
        registeredChild.lastActivityMs = this.now()
      }
      this.deliverSessionEvent(connection, sessionKey, event)
      for (const bufferedEvent of buffered) {
        this.deliverAndProcessSubagent(connection, childSessionKey, bufferedEvent)
      }
      return
    }

    this.deliverSessionEvent(connection, sessionKey, event)
  }

  private routeConnectionEvent(connection: ManagedAcpConnection, event: NormalizedSessionEvent): void {
    if (event.kind === 'elicitation_complete') {
      const mappedKey =
        (event.sessionId ? connection.driverSessionToKey.get(event.sessionId) : undefined) ??
        connection.elicitationSessionKeys.get(event.elicitationId)
      connection.elicitationSessionKeys.delete(event.elicitationId)
      if (mappedKey) {
        this.deliverSessionEvent(connection, mappedKey, event)
        return
      }
    }

    const sessionId = 'sessionId' in event ? event.sessionId : undefined
    if (sessionId) {
      if (connection.ignoredDriverSessions.has(sessionId)) return
      const grace = connection.registrationGrace.get(sessionId)
      if (grace) {
        if (grace.events.length < MAX_PENDING_EVENTS_PER_SESSION) grace.events.push(event)
        return
      }
      const sessionKey = connection.driverSessionToKey.get(sessionId)
      if (sessionKey) {
        this.deliverAndProcessSubagent(connection, sessionKey, event)
        return
      }
      const buffered = connection.pendingEvents.get(sessionId)
      if (buffered) {
        if (buffered.length < MAX_PENDING_EVENTS_PER_SESSION) buffered.push(event)
      } else if (connection.pendingEvents.size < MAX_PENDING_EVENT_SESSIONS) {
        connection.pendingEvents.set(sessionId, [event])
      }
      return
    }

    // Connection-scoped events (e.g. quota updates, unknown updates without sessionId)
    const firstKey = connection.sessionKeys.values().next().value
    if (firstKey) this.deliverSessionEvent(connection, firstKey, event)
  }

  private deliverSessionEvent(
    connection: ManagedAcpConnection,
    sessionKey: string,
    event: NormalizedSessionEvent,
  ): void {
    if (connection.closed) return
    try {
      this.onEvent?.(sessionKey, event)
    } catch {
      // Keep wire alive even if a subscriber throws.
    }
  }

  private registerManagedSession(
    sessionKey: string,
    driverId: string,
    cwd: string,
    driverSessionId: string,
    connection: ManagedAcpConnection,
  ): ManagedAcpSession {
    if (connection.closed || connection.client.isClosed) {
      throw new JsonRpcError(-32099, 'ACP connection closed before session registration')
    }
    if (this.sessions.has(sessionKey) || this.childSessions.has(sessionKey)) {
      throw new Error(`ACP session already open for key: ${sessionKey}`)
    }
    if (connection.driverSessionToKey.has(driverSessionId) || connection.registrationGrace.has(driverSessionId)) {
      throw new JsonRpcError(-32603, `ACP engine returned duplicate sessionId: ${driverSessionId}`)
    }

    const ts = this.now()
    const managed: ManagedAcpSession = {
      sessionKey,
      driverId,
      sessionId: driverSessionId,
      cwd,
      capabilities: connection.capabilities,
      authMethods: connection.authMethods,
      createdAtMs: ts,
      lastActivityMs: ts,
      activeTurns: 0,
      running: false,
      queuedTurns: 0,
      client: connection.client,
    }
    connection.ignoredDriverSessions.delete(driverSessionId)
    connection.sessionKeys.add(sessionKey)
    connection.driverSessionToKey.set(driverSessionId, sessionKey)
    this.sessions.set(sessionKey, managed)
    this.sessionConnections.set(sessionKey, connection)

    const buffered = connection.pendingEvents.get(driverSessionId) ?? []
    connection.pendingEvents.delete(driverSessionId)
    const grace: RegistrationGrace = { sessionKey, events: [...buffered] }
    connection.registrationGrace.set(driverSessionId, grace)
    queueMicrotask(() => {
      queueMicrotask(() => {
        if (connection.closed) return
        const current = connection.registrationGrace.get(driverSessionId)
        if (current !== grace) return
        connection.registrationGrace.delete(driverSessionId)
        for (const event of grace.events) {
          this.deliverAndProcessSubagent(connection, grace.sessionKey, event)
        }
      })
    })

    return managed
  }

  private closeConnectionIfEmpty(connection: ManagedAcpConnection): void {
    if (connection.sessionKeys.size === 0 && connection.inFlight === 0) {
      this.closeConnection(connection)
    }
  }

  private closeConnection(connection: ManagedAcpConnection): void {
    this.detachConnection(connection)
    this.disposeConnectionClient(connection)
  }

  private disposeConnectionClient(connection: ManagedAcpConnection): void {
    if (connection.clientDisposed) return
    connection.clientDisposed = true
    try {
      connection.client.close()
    } catch {
      // Best-effort process/transport cleanup.
    }
  }

  private handleConnectionClosed(connection: ManagedAcpConnection): void {
    this.detachConnection(connection)
    this.disposeConnectionClient(connection)
  }

  private detachConnection(connection: ManagedAcpConnection): void {
    if (this.connections.get(connection.key) === connection) {
      this.connections.delete(connection.key)
    }
    connection.closed = true
    const keys = [...connection.sessionKeys]
    const childKeys = [...connection.childSessionKeys]
    connection.sessionKeys.clear()
    connection.childSessionKeys.clear()
    connection.childToParentKey.clear()
    connection.driverSessionToKey.clear()
    connection.pendingEvents.clear()
    connection.registrationGrace.clear()
    connection.ignoredDriverSessions.clear()
    connection.elicitationSessionKeys.clear()
    for (const key of childKeys) {
      this.childSessions.delete(key)
      this.sessionConnections.delete(key)
      this.abortSessionTurns(key)
    }
    for (const key of keys) {
      this.sessions.delete(key)
      this.sessionConnections.delete(key)
      this.abortSessionTurns(key)
    }
  }

  private abortSessionTurns(sessionKey: string): void {
    const controllers = this.turnControllers.get(sessionKey)
    if (!controllers) return
    for (const controller of [...controllers]) controller.abort()
  }

  async sendPrompt(
    sessionKey: string,
    prompt: readonly AcpPromptBlock[],
    options: AcpSupervisorSendPromptOptions = {},
  ): Promise<AcpSendPromptResult> {
    const session = this.sessions.get(sessionKey)
    if (!session) {
      throw new JsonRpcError(-32002, `Unknown ACP session key: ${sessionKey}`)
    }

    const pool = options.isDelegatedTurn ? this.delegatedTurnPool : this.userTurnPool
    const controller = new AbortController()
    const externalSignal = options.signal
    const onExternalAbort = (): void => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    let controllers = this.turnControllers.get(sessionKey)
    if (!controllers) {
      controllers = new Set()
      this.turnControllers.set(sessionKey, controllers)
    }
    controllers.add(controller)

    try {
      session.queuedTurns += 1
      session.lastActivityMs = this.now()
      try {
        await this.acquireTurnSlot(pool, controller.signal)
      } finally {
        session.queuedTurns = Math.max(0, session.queuedTurns - 1)
      }

      session.activeTurns += 1
      session.running = session.activeTurns > 0
      session.lastActivityMs = this.now()
      try {
        const result = await session.client.sendPrompt(session.sessionId, prompt, {
          ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
          signal: controller.signal,
        })
        session.lastActivityMs = this.now()
        return result
      } finally {
        session.activeTurns = Math.max(0, session.activeTurns - 1)
        session.running = session.activeTurns > 0
        session.lastActivityMs = this.now()
        this.releaseTurnSlot(pool)
      }
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
      controllers.delete(controller)
      if (controllers.size === 0 && this.turnControllers.get(sessionKey) === controllers) {
        this.turnControllers.delete(sessionKey)
      }
    }
  }

  async closeSession(sessionKey: string): Promise<void> {
    const session = this.sessions.get(sessionKey)
    if (!session) return
    const connection = this.sessionConnections.get(sessionKey)
    this.sessions.delete(sessionKey)
    this.sessionConnections.delete(sessionKey)
    if (connection) {
      connection.sessionKeys.delete(sessionKey)
      if (connection.driverSessionToKey.get(session.sessionId) === sessionKey) {
        connection.driverSessionToKey.delete(session.sessionId)
      }
      connection.registrationGrace.delete(session.sessionId)
      connection.pendingEvents.delete(session.sessionId)
      connection.ignoredDriverSessions.add(session.sessionId)
      for (const [elicId, ownerKey] of [...connection.elicitationSessionKeys.entries()]) {
        if (ownerKey === sessionKey) {
          connection.elicitationSessionKeys.delete(elicId)
        }
      }
      this.cleanupDescendantSubagents(connection, sessionKey)
      while (connection.ignoredDriverSessions.size > MAX_IGNORED_DRIVER_SESSIONS) {
        const oldest = connection.ignoredDriverSessions.values().next().value
        if (oldest === undefined) break
        connection.ignoredDriverSessions.delete(oldest)
      }
    }
    this.abortSessionTurns(sessionKey)
    try {
      if (!session.client.isClosed && session.capabilities.supportsClose) {
        await session.client.closeSession(session.sessionId)
      }
    } catch {
      // Best-effort graceful close before releasing an empty connection.
    } finally {
      if (connection) this.closeConnectionIfEmpty(connection)
    }
  }

  private cleanupDescendantSubagents(connection: ManagedAcpConnection, rootKey: string): void {
    const queue = [rootKey]
    while (queue.length > 0) {
      const parentKey = queue.shift()!
      for (const [childKey, mappedParent] of [...connection.childToParentKey.entries()]) {
        if (mappedParent !== parentKey) continue
        queue.push(childKey)
        connection.childToParentKey.delete(childKey)
        connection.childSessionKeys.delete(childKey)
        const child = this.childSessions.get(childKey)
        this.childSessions.delete(childKey)
        this.sessionConnections.delete(childKey)
        this.abortSessionTurns(childKey)
        if (child) {
          if (connection.driverSessionToKey.get(child.sessionId) === childKey) {
            connection.driverSessionToKey.delete(child.sessionId)
          }
          connection.pendingEvents.delete(child.sessionId)
          connection.ignoredDriverSessions.add(child.sessionId)
        }
      }
    }
  }

  /**
   * Close and reap idle non-running sessions older than `idleTimeoutMs`.
   * Returns the list of reaped session keys.
   */
  async reapIdleSessions(): Promise<string[]> {
    const cutoff = this.now() - this.idleTimeoutMs
    const candidates: string[] = []
    for (const [key, session] of this.sessions.entries()) {
      if (session.activeTurns === 0 && !session.running && session.queuedTurns === 0 && session.lastActivityMs <= cutoff) {
        candidates.push(key)
      }
    }
    for (const key of candidates) {
      await this.closeSession(key)
    }
    return candidates
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const pool of [this.userTurnPool, this.delegatedTurnPool]) {
      while (pool.queue.length > 0) {
        const waiter = pool.queue.shift()!
        if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort)
        waiter.reject(new JsonRpcError(-32099, 'ACP supervisor disposed'))
      }
    }
    const keys = [...this.sessions.keys()]
    await Promise.all(keys.map((key) => this.closeSession(key)))
    for (const connection of [...this.connections.values()]) {
      this.closeConnection(connection)
    }
  }

  private acquireTurnSlot(pool: TurnConcurrencyPool, signal?: AbortSignal): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new JsonRpcError(-32099, 'ACP supervisor disposed'))
    }
    if (signal?.aborted) {
      return Promise.reject(new JsonRpcError(-32800, 'Turn aborted before acquiring slot'))
    }
    if (pool.active < pool.limit) {
      pool.active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const entry: QueuedTurn = {
        run: () => {
          if (entry.onAbort) signal?.removeEventListener('abort', entry.onAbort)
          pool.active += 1
          resolve()
        },
        reject,
        signal,
        onAbort: signal
          ? () => {
              const idx = pool.queue.indexOf(entry)
              if (idx !== -1) pool.queue.splice(idx, 1)
              reject(new JsonRpcError(-32800, 'Turn aborted while queued'))
            }
          : undefined,
      }
      if (entry.onAbort) signal?.addEventListener('abort', entry.onAbort, { once: true })
      pool.queue.push(entry)
    })
  }

  private releaseTurnSlot(pool: TurnConcurrencyPool): void {
    pool.active = Math.max(0, pool.active - 1)
    const next = pool.queue.shift()
    if (next) {
      next.run()
    }
  }
}
