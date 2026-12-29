import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import {
  AcpClient,
  type AcpCreateSessionParams,
  type AcpCreateSessionResult,
  type AcpSendPromptResult,
  type AcpTerminalEnvResolveContext,
  type AcpTerminalSpawnFn,
  type AcpTransport,
} from './client.ts'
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

export const DEFAULT_ACP_MAX_CONCURRENT_TURNS = 32
export const DEFAULT_ACP_MIN_TOTAL_IN_FLIGHT = 128
export const DEFAULT_ACP_ONE_SHOT_SUBAGENT_IDLE_TIMEOUT_MS = 2 * 60 * 1000
export const DEFAULT_ACP_MAX_IDLE_SHARED_CONNECTIONS_PER_DRIVER = 3
export const DEFAULT_ACP_IDLE_CONNECTION_MIN_GRACE_MS = 60_000
export const DEFAULT_ACP_RATE_LIMIT_BASE_BACKOFF_MS = 1_500
export const DEFAULT_ACP_RATE_LIMIT_MAX_BACKOFF_MS = 15_000
export const DEFAULT_ACP_AIMD_IDLE_RESET_MS = 60_000

const MIN_RETRY_AFTER_MS = 500
const MAX_RETRY_AFTER_MS = 30_000
const RATE_LIMIT_JITTER_RATIO = 0.15

export interface AcpSupervisorOptions {
  /** Per-driver active executing turn ceiling (default 32; 0 or Infinity = unlimited up to maxTotalInFlightPerDriver). */
  readonly maxConcurrentTurns?: number
  /** @deprecated Ignored: main and subagent turns share the unified per-driver governor. */
  readonly maxConcurrentDelegatedTurns?: number
  /** Per-driver hard ceiling on total in-flight turns (executing + parked). Defaults to max(ceiling * 4, 128). */
  readonly maxTotalInFlightPerDriver?: number
  readonly idleTimeoutMs?: number
  readonly oneShotSubagentIdleTimeoutMs?: number
  readonly maxIdleSharedConnectionsPerDriver?: number
  readonly idleConnectionMinGraceMs?: number
  readonly sharedSpawnCwd?: string
  readonly now?: () => number
  readonly setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>
  readonly clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void
  /** Returns a jitter factor in [-1, 1] applied as ±15% on exponential rate-limit backoff. */
  readonly jitterFn?: () => number
  readonly spawnImpl?: AcpSpawnFn
  readonly terminalSpawn?: AcpTerminalSpawnFn
  readonly resolveTerminalEnv?: (
    sessionKey: string | undefined,
    context: AcpTerminalEnvResolveContext,
  ) => Promise<NodeJS.ProcessEnv | undefined> | NodeJS.ProcessEnv | undefined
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
  readonly isOneShotSubagent?: boolean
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
  readonly isOneShotSubagent?: boolean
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

export interface AcpTurnQueuedInfo {
  readonly driverId: string
  readonly queuePosition: number
  readonly reason: 'rate_limit_backoff' | 'concurrency_ceiling' | 'total_in_flight_ceiling'
  readonly cooldownRemainingMs: number
  readonly cwnd: number
  readonly executing: number
  readonly parked: number
}

export interface AcpSupervisorSendPromptOptions {
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
  /** @deprecated Ignored for concurrency pooling; all turns share the unified per-driver governor. */
  readonly isDelegatedTurn?: boolean
  readonly onQueued?: (info: AcpTurnQueuedInfo) => void
  /** Invoked when a previously queued turn is admitted for execution. */
  readonly onAdmitted?: () => void
}

export interface AcpDriverConcurrencySnapshot {
  readonly driverId: string
  readonly ceiling: number | null
  readonly maxTotalInFlight: number
  readonly cwnd: number | null
  readonly inFlight: number
  readonly executing: number
  readonly parked: number
  readonly queued: number
  readonly cooldownRemainingMs: number
  readonly consecutiveRateLimits: number
  readonly activeConnections: number
  readonly idleConnections: number
}

export interface AcpConcurrencyDiagnostics {
  readonly totalInFlight: number
  readonly totalExecuting: number
  readonly totalParked: number
  readonly totalQueued: number
  readonly activeConnections: number
  readonly drivers: Readonly<Record<string, AcpDriverConcurrencySnapshot>>
}

export interface TransientRateLimitClassification {
  readonly isRateLimit: boolean
  readonly retryAfterMs?: number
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
  readonly commandOverride: string | null
  readonly envHash: string | null
  readonly sandboxActive: boolean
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
  lastActivityMs: number
  inFlight: number
  closed: boolean
  clientDisposed: boolean
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

interface QueuedTurn {
  readonly sessionKey: string
  readonly run: () => void
  readonly reject: (reason: unknown) => void
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

interface DriverTurnGovernor {
  readonly driverId: string
  readonly ceiling: number
  readonly maxTotalInFlight: number
  cwnd: number
  readonly minCwnd: number
  successStreak: number
  consecutiveRateLimits: number
  cooldownUntilMs: number
  lastRateLimitAtMs?: number
  cooldownTimer?: ReturnType<typeof setTimeout>
  inFlight: number
  parked: number
  readonly queue: QueuedTurn[]
}

interface ActiveWireTurn {
  readonly sessionKey: string
  readonly driverId: string
  parkDepth: number
  parked: boolean
  settled: boolean
}

const PERMANENT_AUTH_OR_INELIGIBLE_RE =
  /ineligible|verification\s+required|auth(?:entication|orization)?[\s_-]*(?:required|failed|expired)|unauthenticated|unauthorized|not\s+logged\s+in|please\s+sign\s+in|\b401\b/i

const TRANSIENT_RATE_LIMIT_RE =
  /\b429\b|rate[\s_-]*limit|too\s+many\s+requests|resource[\s_-]*exhausted|overloaded/i

const RETRY_AFTER_TEXT_RE =
  /retry[\s_-]*after[:\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)?/i

function clampRetryAfterMs(rawMs: number): number {
  return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, Math.round(rawMs)))
}

function parseFiniteNumeric(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  return undefined
}

function extractRetryAfterMs(data: unknown, message: string): number | undefined {
  if (isRec(data)) {
    const directMs = parseFiniteNumeric(data.retryAfterMs)
    if (directMs !== undefined) return clampRetryAfterMs(directMs)
    const retryAfterSec =
      parseFiniteNumeric(data.retry_after) ??
      parseFiniteNumeric(data.retryAfter) ??
      parseFiniteNumeric(data.retryAfterSeconds)
    if (retryAfterSec !== undefined) return clampRetryAfterMs(retryAfterSec * 1000)
  }
  const match = RETRY_AFTER_TEXT_RE.exec(message)
  if (match && match[1]) {
    const amount = Number(match[1])
    if (Number.isFinite(amount) && amount > 0) {
      const unit = match[2]?.toLowerCase()
      return clampRetryAfterMs(unit === 'ms' ? amount : amount * 1000)
    }
  }
  return undefined
}

export function classifyTransientRateLimit(err: unknown): TransientRateLimitClassification {
  let code: number | undefined
  let message = ''
  let data: unknown

  if (err instanceof JsonRpcError) {
    code = err.code
    message = err.message
    data = err.data
  } else if (err instanceof Error) {
    message = err.message
    const rec = err as unknown as Record<string, unknown>
    if (typeof rec.code === 'number') code = rec.code
    if ('data' in rec) data = rec.data
  } else if (typeof err === 'string') {
    message = err
  } else if (isRec(err)) {
    if (typeof err.code === 'number') code = err.code
    if (typeof err.message === 'string') message = err.message
    if ('data' in err) data = err.data
  }

  // Explicitly exclude permanent auth/eligibility failures from transient AIMD backoff.
  if (code === 401 || code === -32000 || PERMANENT_AUTH_OR_INELIGIBLE_RE.test(message)) {
    return { isRateLimit: false }
  }

  const isTransient =
    code === 429 ||
    code === -32003 ||
    TRANSIENT_RATE_LIMIT_RE.test(message)

  if (!isTransient) {
    return { isRateLimit: false }
  }

  const retryAfterMs = extractRetryAfterMs(data, message)
  return {
    isRateLimit: true,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }
}

function normalizeConcurrencyCeiling(value: number | undefined): number {
  if (value === undefined) return DEFAULT_ACP_MAX_CONCURRENT_TURNS
  if (value === 0 || value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value)
  }
  return DEFAULT_ACP_MAX_CONCURRENT_TURNS
}

function hashEnv(env?: Readonly<Record<string, string | undefined>>): string | null {
  if (env === undefined) return null
  const envEntries = Object.entries(env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  if (envEntries.length === 0) return null
  return createHash('sha256').update(JSON.stringify(envEntries)).digest('hex')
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
 * - per-driver unified adaptive AIMD turn governor (optimistic direct admission, parked-slot release,
 *   wave-coalesced 429 backoff, and FIFO admission queueing across main & subagent sessions alike)
 * - idle session & excess idle shared connection LRU reaping (`reapIdleSessions`) and guaranteed cleanup
 */
export class AcpSupervisor {
  private readonly maxConcurrentTurns: number
  private readonly maxTotalInFlightPerDriver: number
  private readonly idleTimeoutMs: number
  private readonly oneShotSubagentIdleTimeoutMs: number
  private readonly maxIdleSharedConnectionsPerDriver: number
  private readonly idleConnectionMinGraceMs: number
  private readonly sharedSpawnCwd?: string
  private readonly now: () => number
  private readonly setTimeoutFn: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => void
  private readonly jitterFn: () => number
  private readonly spawnImpl: AcpSpawnFn
  private readonly terminalSpawn?: AcpTerminalSpawnFn
  private readonly resolveTerminalEnv?: AcpSupervisorOptions['resolveTerminalEnv']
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
  private readonly driverPools = new Map<string, DriverTurnGovernor>()
  private readonly activeWireTurnsBySession = new Map<string, Set<ActiveWireTurn>>()
  private connectionSeq = 0
  private disposed = false

  constructor(options: AcpSupervisorOptions = {}) {
    this.maxConcurrentTurns = normalizeConcurrencyCeiling(options.maxConcurrentTurns)
    const defaultTotalInFlight = Number.isFinite(this.maxConcurrentTurns)
      ? Math.max(this.maxConcurrentTurns * 4, DEFAULT_ACP_MIN_TOTAL_IN_FLIGHT)
      : DEFAULT_ACP_MIN_TOTAL_IN_FLIGHT
    this.maxTotalInFlightPerDriver =
      typeof options.maxTotalInFlightPerDriver === 'number' &&
      Number.isFinite(options.maxTotalInFlightPerDriver) &&
      options.maxTotalInFlightPerDriver >= 1
        ? Math.floor(options.maxTotalInFlightPerDriver)
        : defaultTotalInFlight
    this.idleTimeoutMs = options.idleTimeoutMs ?? 15 * 60 * 1000
    this.oneShotSubagentIdleTimeoutMs =
      typeof options.oneShotSubagentIdleTimeoutMs === 'number' &&
      Number.isFinite(options.oneShotSubagentIdleTimeoutMs) &&
      options.oneShotSubagentIdleTimeoutMs >= 0
        ? Math.floor(options.oneShotSubagentIdleTimeoutMs)
        : DEFAULT_ACP_ONE_SHOT_SUBAGENT_IDLE_TIMEOUT_MS
    this.maxIdleSharedConnectionsPerDriver =
      typeof options.maxIdleSharedConnectionsPerDriver === 'number' &&
      Number.isFinite(options.maxIdleSharedConnectionsPerDriver) &&
      options.maxIdleSharedConnectionsPerDriver >= 0
        ? Math.floor(options.maxIdleSharedConnectionsPerDriver)
        : DEFAULT_ACP_MAX_IDLE_SHARED_CONNECTIONS_PER_DRIVER
    this.idleConnectionMinGraceMs =
      typeof options.idleConnectionMinGraceMs === 'number' &&
      Number.isFinite(options.idleConnectionMinGraceMs) &&
      options.idleConnectionMinGraceMs >= 0
        ? Math.floor(options.idleConnectionMinGraceMs)
        : DEFAULT_ACP_IDLE_CONNECTION_MIN_GRACE_MS
    this.sharedSpawnCwd = options.sharedSpawnCwd
    this.now = options.now ?? (() => Date.now())
    this.setTimeoutFn = options.setTimeoutFn ?? ((cb, ms) => globalThis.setTimeout(cb, ms))
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => globalThis.clearTimeout(handle))
    this.jitterFn = options.jitterFn ?? (() => Math.random() * 2 - 1)
    this.spawnImpl = options.spawnImpl ?? defaultSpawn
    this.terminalSpawn = options.terminalSpawn
    this.resolveTerminalEnv = options.resolveTerminalEnv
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
    let total = 0
    for (const governor of this.driverPools.values()) {
      total += governor.inFlight
    }
    return total
  }

  get executingTurnCount(): number {
    let total = 0
    for (const governor of this.driverPools.values()) {
      total += Math.max(0, governor.inFlight - governor.parked)
    }
    return total
  }

  get parkedTurnCount(): number {
    let total = 0
    for (const governor of this.driverPools.values()) {
      total += governor.parked
    }
    return total
  }

  get queuedTurnCount(): number {
    let total = 0
    for (const governor of this.driverPools.values()) {
      total += governor.queue.length
    }
    return total
  }

  private isConnectionIdle(conn: ManagedAcpConnection): boolean {
    if (conn.closed || conn.client.isClosed || conn.inFlight > 0) return false
    for (const key of conn.sessionKeys) {
      const sess = this.sessions.get(key)
      if (sess && (sess.activeTurns > 0 || sess.running || sess.queuedTurns > 0)) {
        return false
      }
    }
    for (const childKey of conn.childSessionKeys) {
      const child = this.childSessions.get(childKey)
      if (child && (child.activeTurns > 0 || child.running || child.queuedTurns > 0)) {
        return false
      }
    }
    return true
  }

  getConcurrencyDiagnostics(): AcpConcurrencyDiagnostics {
    const nowMs = this.now()
    const driverIds = new Set<string>(this.driverPools.keys())
    const activeConnsByDriver = new Map<string, number>()
    const idleConnsByDriver = new Map<string, number>()
    let totalActiveConnections = 0

    for (const conn of this.connections.values()) {
      if (conn.closed || conn.client.isClosed) continue
      driverIds.add(conn.driverId)
      totalActiveConnections += 1
      activeConnsByDriver.set(conn.driverId, (activeConnsByDriver.get(conn.driverId) ?? 0) + 1)
      if (this.isConnectionIdle(conn)) {
        idleConnsByDriver.set(conn.driverId, (idleConnsByDriver.get(conn.driverId) ?? 0) + 1)
      }
    }

    let totalInFlight = 0
    let totalExecuting = 0
    let totalParked = 0
    let totalQueued = 0
    const drivers: Record<string, AcpDriverConcurrencySnapshot> = {}

    for (const driverId of driverIds) {
      const gov = this.driverPools.get(driverId)
      const ceiling = gov ? gov.ceiling : this.maxConcurrentTurns
      const maxTotalInFlight = gov ? gov.maxTotalInFlight : this.maxTotalInFlightPerDriver
      const cwnd = gov ? gov.cwnd : ceiling
      const inFlight = gov ? gov.inFlight : 0
      const parked = gov ? gov.parked : 0
      const executing = Math.max(0, inFlight - parked)
      const queued = gov ? gov.queue.length : 0
      const cooldownRemainingMs = gov ? Math.max(0, gov.cooldownUntilMs - nowMs) : 0
      const consecutiveRateLimits = gov ? gov.consecutiveRateLimits : 0

      totalInFlight += inFlight
      totalExecuting += executing
      totalParked += parked
      totalQueued += queued

      drivers[driverId] = {
        driverId,
        ceiling: Number.isFinite(ceiling) ? ceiling : null,
        maxTotalInFlight,
        cwnd: Number.isFinite(cwnd) ? cwnd : null,
        inFlight,
        executing,
        parked,
        queued,
        cooldownRemainingMs,
        consecutiveRateLimits,
        activeConnections: activeConnsByDriver.get(driverId) ?? 0,
        idleConnections: idleConnsByDriver.get(driverId) ?? 0,
      }
    }

    return {
      totalInFlight,
      totalExecuting,
      totalParked,
      totalQueued,
      activeConnections: totalActiveConnections,
      drivers,
    }
  }

  private resolveActiveWireTurn(sessionKey: string): ActiveWireTurn | undefined {
    const visited = new Set<string>()
    let currentKey: string | undefined = sessionKey
    while (currentKey && !visited.has(currentKey)) {
      visited.add(currentKey)
      const wireTurns = this.activeWireTurnsBySession.get(currentKey)
      if (wireTurns) {
        for (const candidate of wireTurns) {
          if (!candidate.settled) return candidate
        }
      }
      currentKey = this.childSessions.get(currentKey)?.parentSessionKey
    }
    return undefined
  }

  /**
   * Mark an active wire turn as temporarily parked (waiting on human permission, elicitation,
   * or synchronous subagent wait), immediately releasing its executing slot to unblock queued
   * turns on the same driver. Returns an idempotent single-use unpark callback that never blocks.
   */
  parkSessionTurn(sessionKey: string): () => void {
    const targetTurn = this.resolveActiveWireTurn(sessionKey)
    if (!targetTurn) return () => {}
    const governor = this.driverPools.get(targetTurn.driverId)
    if (!governor) return () => {}

    targetTurn.parkDepth += 1
    if (!targetTurn.parked) {
      targetTurn.parked = true
      governor.parked += 1
      this.drainDriverQueue(governor)
    }

    let released = false
    return () => {
      if (released) return
      released = true
      if (targetTurn.settled) return
      targetTurn.parkDepth = Math.max(0, targetTurn.parkDepth - 1)
      if (targetTurn.parkDepth === 0 && targetTurn.parked) {
        targetTurn.parked = false
        governor.parked = Math.max(0, governor.parked - 1)
      }
    }
  }

  async withParkedSessionTurn<T>(sessionKey: string, fn: () => Promise<T> | T): Promise<T> {
    const unpark = this.parkSessionTurn(sessionKey)
    try {
      return await fn()
    } finally {
      unpark()
    }
  }

  getSession(sessionKey: string): ManagedAcpSession | undefined {
    return this.sessions.get(sessionKey) ?? this.childSessions.get(sessionKey)
  }

  cancelSession(sessionKey: string): boolean {
    const session = this.sessions.get(sessionKey) ?? this.childSessions.get(sessionKey)
    const governor = session ? this.driverPools.get(session.driverId) : undefined
    let cancelledQueued = 0
    if (governor && governor.queue.length > 0) {
      for (let i = governor.queue.length - 1; i >= 0; i -= 1) {
        const entry = governor.queue[i]!
        if (entry.sessionKey !== sessionKey) continue
        governor.queue.splice(i, 1)
        if (entry.onAbort) entry.signal?.removeEventListener('abort', entry.onAbort)
        entry.reject(new JsonRpcError(-32800, 'Turn cancelled while queued'))
        cancelledQueued += 1
      }
    }
    if (!session) return cancelledQueued > 0
    // Queued-only turn cancellation requires zero wire traffic once removed from the admission queue.
    if (cancelledQueued > 0 && session.activeTurns === 0 && !session.running) {
      return true
    }
    if (session.client.isClosed) return cancelledQueued > 0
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
    const requestedSandboxActive =
      options.sandbox !== undefined && options.sandbox.mode !== 'off'
    const requestedCommandOverride = options.commandOverride?.trim() || null
    const requestedEnvHash = hashEnv(options.env)
    if (!requestedSandboxActive && extraArgs.length === 0) {
      for (const conn of this.connections.values()) {
        // Security invariant: require exact `envHash` match so default auth calls (no custom env)
        // never hijack isolated custom-env sessions, while matching-env callers (e.g. MetisAcpService)
        // reuse live `--agent` connections regardless of extraArgs or preferredProtocolVersion.
        if (
          conn.driverId === driver.id &&
          !conn.closed &&
          !conn.client.isClosed &&
          !conn.sandboxActive &&
          conn.commandOverride === requestedCommandOverride &&
          conn.envHash === requestedEnvHash
        ) {
          conn.inFlight += 1
          conn.lastActivityMs = this.now()
          try {
            return await fn(conn.client)
          } finally {
            conn.inFlight = Math.max(0, conn.inFlight - 1)
            conn.lastActivityMs = this.now()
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
        params.isOneShotSubagent,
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
            params.isOneShotSubagent,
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
        params.isOneShotSubagent,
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
    const material = JSON.stringify({
      driverId: driver.id,
      command: driver.command,
      args: effectiveArgs,
      commandOverride: params.commandOverride?.trim() || null,
      sandbox: sandboxActive ? params.sandbox : null,
      envHash: hashEnv(params.env),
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
      ...(this.terminalSpawn ? { terminalSpawn: this.terminalSpawn } : {}),
      ...(this.resolveTerminalEnv
        ? {
            resolveTerminalEnv: (context) => {
              const sessionKey = connection
                ? this.resolveRequestSessionKey(connection, context.sessionId)
                : undefined
              return this.resolveTerminalEnv!(sessionKey, context)
            },
          }
        : {}),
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
            return this.withParkedSessionTurn(sessionKey, () =>
              this.onPermissionRequest!(sessionKey, req),
            )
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
            return this.withParkedSessionTurn(sessionKey, () => {
              const response = this.onElicitationRequest!(sessionKey, req)
              if (req.elicitationId && req.mode === 'form') {
                const elicId = req.elicitationId
                void Promise.resolve(response).finally(() => {
                  connection?.elicitationSessionKeys.delete(elicId)
                })
              }
              return response
            })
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

    const commandOverride = params.commandOverride?.trim() || null
    const envHash = hashEnv(params.env)
    const ts = this.now()

    connection = {
      key,
      driverId: driver.id,
      shared,
      commandOverride,
      envHash,
      sandboxActive,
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
      lastActivityMs: ts,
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
      if (connection.ignoredDriverSessions.has(sid)) return undefined
      const mapped = connection.driverSessionToKey.get(sid)
      if (mapped) return mapped
    }
    if (connection.sessionKeys.size === 1) {
      return connection.sessionKeys.values().next().value
    }
    // Multiple sessions share this connection and the request omitted (or sent an unmapped) sessionId:
    // fall back only when there is a single unambiguous active turn on this connection.
    const activeKeys: string[] = []
    for (const key of connection.sessionKeys) {
      const sess = this.sessions.get(key)
      if (sess && (sess.activeTurns > 0 || sess.running)) {
        activeKeys.push(key)
      }
    }
    for (const key of connection.childSessionKeys) {
      const child = this.childSessions.get(key)
      if (child && (child.activeTurns > 0 || child.running)) {
        activeKeys.push(key)
      }
    }
    if (activeKeys.length === 1) {
      return activeKeys[0]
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
    isOneShotSubagent?: boolean,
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
      ...(isOneShotSubagent === true ? { isOneShotSubagent: true } : {}),
    }
    connection.lastActivityMs = ts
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

    const governor = this.getOrCreateDriverGovernor(session.driverId)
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
        await this.acquireTurnSlot(governor, sessionKey, controller.signal, options)
      } finally {
        session.queuedTurns = Math.max(0, session.queuedTurns - 1)
      }

      const wireTurn: ActiveWireTurn = {
        sessionKey,
        driverId: session.driverId,
        parkDepth: 0,
        parked: false,
        settled: false,
      }
      let wireTurns = this.activeWireTurnsBySession.get(sessionKey)
      if (!wireTurns) {
        wireTurns = new Set()
        this.activeWireTurnsBySession.set(sessionKey, wireTurns)
      }
      wireTurns.add(wireTurn)

      const startTs = this.now()
      const connection = this.sessionConnections.get(sessionKey)
      session.activeTurns += 1
      session.running = session.activeTurns > 0
      session.lastActivityMs = startTs
      if (connection) connection.lastActivityMs = startTs

      let succeeded = false
      let rateLimitInfo: TransientRateLimitClassification | undefined
      try {
        const result = await session.client.sendPrompt(session.sessionId, prompt, {
          ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
          signal: controller.signal,
        })
        if (result.error) {
          rateLimitInfo = classifyTransientRateLimit(result.error)
        }
        const normalizedStop = result.stopReason?.trim().toLowerCase()
        const isTerminalFailureOrCancel =
          rateLimitInfo?.isRateLimit === true ||
          result.error !== undefined ||
          result.ineligible !== undefined ||
          normalizedStop === 'error' ||
          normalizedStop === 'cancelled' ||
          normalizedStop === 'canceled'
        succeeded = !isTerminalFailureOrCancel
        return result
      } catch (err) {
        rateLimitInfo = classifyTransientRateLimit(err)
        throw err
      } finally {
        const doneAt = this.now()
        session.activeTurns = Math.max(0, session.activeTurns - 1)
        session.running = session.activeTurns > 0
        session.lastActivityMs = doneAt
        if (connection) connection.lastActivityMs = doneAt
        this.settleWireTurn(governor, wireTurn)
        if (succeeded) {
          this.recordTurnSuccess(governor, doneAt)
        } else if (rateLimitInfo?.isRateLimit) {
          this.recordTurnRateLimit(governor, doneAt, rateLimitInfo.retryAfterMs)
        }
        this.drainDriverQueue(governor)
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
   * Close and reap idle non-running sessions older than `idleTimeoutMs` (or
   * `oneShotSubagentIdleTimeoutMs` for completed one-shot subagent sessions),
   * and LRU-evict excess fully-idle shared connections per driver past
   * `maxIdleSharedConnectionsPerDriver` once older than `idleConnectionMinGraceMs`.
   * Returns the list of reaped session keys.
   */
  async reapIdleSessions(): Promise<string[]> {
    const nowMs = this.now()
    const candidateSnapshots = new Map<string, number>()
    const lruOnlyKeys = new Set<string>()
    const oneShotTimeout = Math.min(this.idleTimeoutMs, this.oneShotSubagentIdleTimeoutMs)

    for (const [key, session] of this.sessions.entries()) {
      if (session.activeTurns !== 0 || session.running || session.queuedTurns !== 0) continue
      const timeoutMs = session.isOneShotSubagent === true ? oneShotTimeout : this.idleTimeoutMs
      if (nowMs - session.lastActivityMs >= timeoutMs) {
        candidateSnapshots.set(key, session.lastActivityMs)
      }
    }

    const idleSharedByDriver = new Map<
      string,
      Array<{
        readonly lastActivityMs: number
        readonly remainingSessionKeys: string[]
      }>
    >()

    for (const conn of this.connections.values()) {
      if (!conn.shared || conn.closed || conn.client.isClosed || conn.inFlight > 0) continue
      if (conn.sessionKeys.size === 0) continue

      let allIdle = true
      let connLastActivityMs = 0
      let sawAnySession = false
      const remainingSessionKeys: string[] = []

      for (const key of conn.sessionKeys) {
        const sess = this.sessions.get(key)
        if (!sess) continue
        sawAnySession = true
        if (sess.activeTurns !== 0 || sess.running || sess.queuedTurns !== 0) {
          allIdle = false
          break
        }
        if (sess.lastActivityMs > connLastActivityMs) {
          connLastActivityMs = sess.lastActivityMs
        }
        if (!candidateSnapshots.has(key)) {
          remainingSessionKeys.push(key)
        }
      }
      if (!allIdle || remainingSessionKeys.length === 0) continue

      for (const childKey of conn.childSessionKeys) {
        const child = this.childSessions.get(childKey)
        if (!child) continue
        if (child.activeTurns !== 0 || child.running || child.queuedTurns !== 0) {
          allIdle = false
          break
        }
        if (child.lastActivityMs > connLastActivityMs) {
          connLastActivityMs = child.lastActivityMs
        }
      }
      if (!allIdle) continue

      const effectiveLastActivity = sawAnySession ? connLastActivityMs : conn.lastActivityMs
      let list = idleSharedByDriver.get(conn.driverId)
      if (!list) {
        list = []
        idleSharedByDriver.set(conn.driverId, list)
      }
      list.push({
        lastActivityMs: effectiveLastActivity,
        remainingSessionKeys,
      })
    }

    for (const list of idleSharedByDriver.values()) {
      if (list.length <= this.maxIdleSharedConnectionsPerDriver) continue
      list.sort((a, b) => b.lastActivityMs - a.lastActivityMs)
      for (let i = this.maxIdleSharedConnectionsPerDriver; i < list.length; i += 1) {
        const victim = list[i]!
        if (nowMs - victim.lastActivityMs >= this.idleConnectionMinGraceMs) {
          for (const key of victim.remainingSessionKeys) {
            const sess = this.sessions.get(key)
            if (sess && !candidateSnapshots.has(key)) {
              candidateSnapshots.set(key, sess.lastActivityMs)
              lruOnlyKeys.add(key)
            }
          }
        }
      }
    }

    const reaped: string[] = []
    for (const [key, snapshotActivityMs] of candidateSnapshots.entries()) {
      const live = this.sessions.get(key)
      if (!live) continue
      if (
        live.activeTurns !== 0 ||
        live.running ||
        live.queuedTurns !== 0 ||
        live.lastActivityMs !== snapshotActivityMs
      ) {
        continue
      }
      const conn = this.sessionConnections.get(key)
      if (conn && conn.inFlight > 0) continue
      if (lruOnlyKeys.has(key) && conn) {
        let connStillIdleForEviction = true
        for (const siblingKey of conn.sessionKeys) {
          const sibling = this.sessions.get(siblingKey)
          if (!sibling) continue
          if (
            sibling.activeTurns !== 0 ||
            sibling.running ||
            sibling.queuedTurns !== 0 ||
            !candidateSnapshots.has(siblingKey)
          ) {
            connStillIdleForEviction = false
            break
          }
        }
        if (connStillIdleForEviction) {
          for (const childKey of conn.childSessionKeys) {
            const child = this.childSessions.get(childKey)
            if (!child) continue
            if (child.activeTurns !== 0 || child.running || child.queuedTurns !== 0) {
              connStillIdleForEviction = false
              break
            }
          }
        }
        if (!connStillIdleForEviction) continue
      }
      await this.closeSession(key)
      reaped.push(key)
    }
    return reaped
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const governor of this.driverPools.values()) {
      if (governor.cooldownTimer !== undefined) {
        this.clearTimeoutFn(governor.cooldownTimer)
        governor.cooldownTimer = undefined
      }
      while (governor.queue.length > 0) {
        const waiter = governor.queue.shift()!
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

  private getOrCreateDriverGovernor(driverId: string): DriverTurnGovernor {
    let governor = this.driverPools.get(driverId)
    if (!governor) {
      governor = {
        driverId,
        ceiling: this.maxConcurrentTurns,
        maxTotalInFlight: this.maxTotalInFlightPerDriver,
        cwnd: this.maxConcurrentTurns,
        minCwnd: 1,
        successStreak: 0,
        consecutiveRateLimits: 0,
        cooldownUntilMs: 0,
        inFlight: 0,
        parked: 0,
        queue: [],
      }
      this.driverPools.set(driverId, governor)
    }
    return governor
  }

  private canAdmit(governor: DriverTurnGovernor, nowMs: number): boolean {
    const executing = Math.max(0, governor.inFlight - governor.parked)
    return (
      nowMs >= governor.cooldownUntilMs &&
      governor.inFlight < governor.maxTotalInFlight &&
      executing < governor.cwnd
    )
  }

  private acquireTurnSlot(
    governor: DriverTurnGovernor,
    sessionKey: string,
    signal: AbortSignal | undefined,
    options: AcpSupervisorSendPromptOptions,
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new JsonRpcError(-32099, 'ACP supervisor disposed'))
    }
    if (signal?.aborted) {
      return Promise.reject(new JsonRpcError(-32800, 'Turn aborted before acquiring slot'))
    }
    const nowMs = this.now()
    if (governor.queue.length > 0 && nowMs >= governor.cooldownUntilMs) {
      this.drainDriverQueue(governor)
    }
    if (governor.queue.length === 0 && this.canAdmit(governor, nowMs)) {
      governor.inFlight += 1
      return Promise.resolve()
    }

    return new Promise<void>((resolve, reject) => {
      const entry: QueuedTurn = {
        sessionKey,
        run: () => {
          if (entry.onAbort) signal?.removeEventListener('abort', entry.onAbort)
          governor.inFlight += 1
          try {
            options.onAdmitted?.()
          } catch {
            // Keep admission alive even if an observer callback throws.
          }
          resolve()
        },
        reject,
        signal,
        onAbort: signal
          ? () => {
              const idx = governor.queue.indexOf(entry)
              if (idx !== -1) governor.queue.splice(idx, 1)
              reject(new JsonRpcError(-32800, 'Turn aborted while queued'))
            }
          : undefined,
      }
      if (entry.onAbort) signal?.addEventListener('abort', entry.onAbort, { once: true })
      governor.queue.push(entry)

      const cooldownRemainingMs = Math.max(0, governor.cooldownUntilMs - nowMs)
      if (cooldownRemainingMs > 0 && governor.cooldownTimer === undefined) {
        this.scheduleCooldownDrain(governor, cooldownRemainingMs)
      }

      if (options.onQueued) {
        const reason: AcpTurnQueuedInfo['reason'] =
          cooldownRemainingMs > 0
            ? 'rate_limit_backoff'
            : governor.inFlight >= governor.maxTotalInFlight
              ? 'total_in_flight_ceiling'
              : 'concurrency_ceiling'
        try {
          options.onQueued({
            driverId: governor.driverId,
            queuePosition: governor.queue.length,
            reason,
            cooldownRemainingMs,
            cwnd: Number.isFinite(governor.cwnd) ? governor.cwnd : governor.maxTotalInFlight,
            executing: Math.max(0, governor.inFlight - governor.parked),
            parked: governor.parked,
          })
        } catch {
          // Keep admission alive even if an observer callback throws.
        }
      }
    })
  }

  private settleWireTurn(governor: DriverTurnGovernor, wireTurn: ActiveWireTurn): void {
    if (wireTurn.settled) return
    wireTurn.settled = true
    const wireTurns = this.activeWireTurnsBySession.get(wireTurn.sessionKey)
    if (wireTurns) {
      wireTurns.delete(wireTurn)
      if (wireTurns.size === 0) {
        this.activeWireTurnsBySession.delete(wireTurn.sessionKey)
      }
    }
    if (wireTurn.parked) {
      wireTurn.parked = false
      governor.parked = Math.max(0, governor.parked - 1)
    }
    governor.inFlight = Math.max(0, governor.inFlight - 1)
  }

  private recordTurnSuccess(governor: DriverTurnGovernor, nowMs: number): void {
    governor.consecutiveRateLimits = 0
    if (governor.cwnd >= governor.ceiling) {
      governor.successStreak = 0
      return
    }
    if (
      governor.lastRateLimitAtMs !== undefined &&
      nowMs - governor.lastRateLimitAtMs >= DEFAULT_ACP_AIMD_IDLE_RESET_MS
    ) {
      governor.cwnd = governor.ceiling
      governor.successStreak = 0
      return
    }
    governor.successStreak += 1
    if (governor.successStreak >= governor.cwnd) {
      governor.cwnd = Math.min(governor.ceiling, governor.cwnd + 1)
      governor.successStreak = 0
    }
  }

  private recordTurnRateLimit(
    governor: DriverTurnGovernor,
    nowMs: number,
    retryAfterMs?: number,
  ): void {
    const executing = Math.max(0, governor.inFlight - governor.parked)
    if (nowMs >= governor.cooldownUntilMs) {
      // New rate-limit wave: single multiplicative decrease + jittered cooldown window.
      const effectiveBase = Math.max(2, Math.min(governor.cwnd, executing + 1))
      governor.cwnd = Math.max(governor.minCwnd, Math.floor(effectiveBase / 2))
      governor.consecutiveRateLimits += 1
      governor.successStreak = 0
      governor.lastRateLimitAtMs = nowMs

      let backoffMs: number
      if (retryAfterMs !== undefined) {
        backoffMs = retryAfterMs
      } else {
        const expMs = Math.min(
          DEFAULT_ACP_RATE_LIMIT_MAX_BACKOFF_MS,
          DEFAULT_ACP_RATE_LIMIT_BASE_BACKOFF_MS * Math.pow(2, governor.consecutiveRateLimits - 1),
        )
        const rawJitter = this.jitterFn()
        const clampedJitter = Number.isFinite(rawJitter) ? Math.max(-1, Math.min(1, rawJitter)) : 0
        backoffMs = Math.max(100, Math.round(expMs * (1 + clampedJitter * RATE_LIMIT_JITTER_RATIO)))
      }
      governor.cooldownUntilMs = nowMs + backoffMs
      this.scheduleCooldownDrain(governor, backoffMs)
    } else {
      // Same wave: coalesce without re-halving cwnd; only extend cooldown if explicit Retry-After is longer.
      governor.lastRateLimitAtMs = Math.max(governor.lastRateLimitAtMs ?? 0, nowMs)
      if (retryAfterMs !== undefined) {
        const candidateUntil = nowMs + retryAfterMs
        if (candidateUntil > governor.cooldownUntilMs) {
          governor.cooldownUntilMs = candidateUntil
          this.scheduleCooldownDrain(governor, candidateUntil - nowMs)
        }
      }
    }
  }

  private scheduleCooldownDrain(governor: DriverTurnGovernor, delayMs: number): void {
    if (governor.cooldownTimer !== undefined) {
      this.clearTimeoutFn(governor.cooldownTimer)
      governor.cooldownTimer = undefined
    }
    if (this.disposed) return
    const handle = this.setTimeoutFn(() => {
      if (governor.cooldownTimer === handle) {
        governor.cooldownTimer = undefined
      }
      if (this.disposed) return
      this.drainDriverQueue(governor)
    }, Math.max(1, Math.ceil(delayMs)))
    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      ;(handle as { unref?: () => void }).unref?.()
    }
    governor.cooldownTimer = handle
  }

  private drainDriverQueue(governor: DriverTurnGovernor): void {
    if (this.disposed) return
    const nowMs = this.now()
    if (nowMs < governor.cooldownUntilMs) {
      if (governor.queue.length > 0 && governor.cooldownTimer === undefined) {
        this.scheduleCooldownDrain(governor, governor.cooldownUntilMs - nowMs)
      }
      return
    }
    if (governor.cooldownTimer !== undefined) {
      this.clearTimeoutFn(governor.cooldownTimer)
      governor.cooldownTimer = undefined
    }
    while (governor.queue.length > 0 && this.canAdmit(governor, nowMs)) {
      const next = governor.queue.shift()!
      next.run()
    }
  }
}
