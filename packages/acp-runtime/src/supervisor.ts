import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { AcpClient, type AcpCreateSessionParams, type AcpCreateSessionResult, type AcpSendPromptResult, type AcpTransport } from './client.ts'
import { validateMcpBudget } from './drivers.ts'
import { JsonRpcError } from './jsonrpc.ts'
import { extractTierInfo, normalizeConfigOptions, normalizeSlashCommands } from './normalizer.ts'
import type {
  AcpAgentCapabilities,
  AcpAuthMethod,
  AcpElicitationRequest,
  AcpElicitationResponse,
  AcpEngineDriver,
  AcpPermissionRequest,
  AcpPermissionResponse,
  AcpPromptBlock,
  AcpSandboxSpec,
  AcpSandboxWrapper,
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
  readonly idleTimeoutMs?: number
  readonly now?: () => number
  readonly spawnImpl?: AcpSpawnFn
  readonly sandboxWrapper?: AcpSandboxWrapper
  readonly onEvent?: (sessionKey: string, event: NormalizedSessionEvent) => void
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
  running: boolean
  queuedTurns: number
  readonly client: AcpClient
}

export interface AcpOpenSessionParams extends AcpCreateSessionParams {
  readonly commandOverride?: string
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

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

interface QueuedTurn {
  readonly run: () => void
  readonly reject: (reason: unknown) => void
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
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
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly sandbox?: AcpSandboxSpec
    readonly sandboxWrapper?: AcpSandboxWrapper
  } = {},
): AcpSpawnCommand {
  const command = options.commandOverride?.trim() || driver.command
  const useOuterSandbox = options.sandbox !== undefined && options.sandbox.mode !== 'off'
  const args = useOuterSandbox
    ? driver.args.filter((arg) => arg !== '--sandbox')
    : [...driver.args]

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
 * Manages isolated ACP child processes with:
 * - per-session isolation & optional OS sandbox wrapping
 * - deterministic concurrency gate (`maxConcurrentTurns` FIFO queue)
 * - idle session reaping (`reapIdleSessions`)
 * - guaranteed child process cleanup on close/dispose
 */
export class AcpSupervisor {
  private readonly maxConcurrentTurns: number
  private readonly idleTimeoutMs: number
  private readonly now: () => number
  private readonly spawnImpl: AcpSpawnFn
  private readonly sandboxWrapper?: AcpSandboxWrapper
  private readonly onEvent?: AcpSupervisorOptions['onEvent']
  private readonly onPermissionRequest?: AcpSupervisorOptions['onPermissionRequest']
  private readonly onElicitationRequest?: AcpSupervisorOptions['onElicitationRequest']

  private readonly sessions = new Map<string, ManagedAcpSession>()
  private activeTurnCount = 0
  private readonly turnQueue: QueuedTurn[] = []

  constructor(options: AcpSupervisorOptions = {}) {
    this.maxConcurrentTurns = Math.max(1, options.maxConcurrentTurns ?? 3)
    this.idleTimeoutMs = options.idleTimeoutMs ?? 15 * 60 * 1000
    this.now = options.now ?? (() => Date.now())
    this.spawnImpl = options.spawnImpl ?? defaultSpawn
    this.sandboxWrapper = options.sandboxWrapper
    this.onEvent = options.onEvent
    this.onPermissionRequest = options.onPermissionRequest
    this.onElicitationRequest = options.onElicitationRequest
  }

  get activeSessionCount(): number {
    return this.sessions.size
  }

  get runningTurnCount(): number {
    return this.activeTurnCount
  }

  get queuedTurnCount(): number {
    return this.turnQueue.length
  }

  getSession(sessionKey: string): ManagedAcpSession | undefined {
    return this.sessions.get(sessionKey)
  }

  async openSession(
    sessionKey: string,
    driver: AcpEngineDriver,
    params: AcpOpenSessionParams,
  ): Promise<{ readonly session: ManagedAcpSession; readonly created: AcpCreateSessionResult }> {
    if (this.sessions.has(sessionKey)) {
      throw new Error(`ACP session already open for key: ${sessionKey}`)
    }

    const { client, capabilities, authMethods } = await this.connectForSession(sessionKey, driver, params)

    try {
      const created = await client.createSession({
        cwd: params.cwd,
        additionalDirectories: params.additionalDirectories,
        mcpServers: params.mcpServers,
      })
      const managed = this.registerManagedSession(sessionKey, driver.id, params.cwd, created.sessionId, capabilities, authMethods, client)
      return { session: managed, created }
    } catch (err) {
      client.close()
      throw err
    }
  }

  /**
   * Spawn a subprocess for an existing logical session key and attempt `session/resume`
   * when the driver advertises `supportsResume` and `driverSessionId` is provided.
   * Falls back cleanly to `session/new` (`createSession` / `openSession`) if resume
   * is unsupported or rejected by the engine.
   */
  async resumeSession(
    sessionKey: string,
    driver: AcpEngineDriver,
    params: AcpResumeSessionParams,
  ): Promise<AcpResumeSessionResult> {
    if (this.sessions.has(sessionKey)) {
      throw new Error(`ACP session already open for key: ${sessionKey}`)
    }

    const { client, capabilities, authMethods } = await this.connectForSession(sessionKey, driver, params)

    try {
      const targetDriverSessionId = params.driverSessionId?.trim()
      if (targetDriverSessionId && capabilities.supportsResume) {
        try {
          const raw = await client.resumeSession(targetDriverSessionId, params.replayFromStart ?? false)
          const rec = isRec(raw) ? raw : {}
          const resumedSessionId =
            typeof rec.sessionId === 'string' && rec.sessionId.trim().length > 0
              ? rec.sessionId.trim()
              : targetDriverSessionId
          const tier = extractTierInfo(rec)
          const created: AcpCreateSessionResult = {
            sessionId: resumedSessionId,
            configOptions: normalizeConfigOptions(rec.configOptions),
            availableCommands: normalizeSlashCommands(rec.availableCommands),
            ...(tier ? { tier } : {}),
          }
          const managed = this.registerManagedSession(
            sessionKey,
            driver.id,
            params.cwd,
            created.sessionId,
            capabilities,
            authMethods,
            client,
          )
          return { session: managed, created, resumed: true }
        } catch {
          if (client.isClosed) {
            client.close()
            const opened = await this.openSession(sessionKey, driver, params)
            return { ...opened, resumed: false }
          }
        }
      }

      const created = await client.createSession({
        cwd: params.cwd,
        additionalDirectories: params.additionalDirectories,
        mcpServers: params.mcpServers,
      })
      const managed = this.registerManagedSession(
        sessionKey,
        driver.id,
        params.cwd,
        created.sessionId,
        capabilities,
        authMethods,
        client,
      )
      return { session: managed, created, resumed: false }
    } catch (err) {
      client.close()
      throw err
    }
  }

  private async connectForSession(
    sessionKey: string,
    driver: AcpEngineDriver,
    params: AcpOpenSessionParams,
  ): Promise<{
    readonly client: AcpClient
    readonly capabilities: AcpAgentCapabilities
    readonly authMethods: readonly AcpAuthMethod[]
  }> {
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

    const spawnSpec = buildSpawnSpec(driver, {
      commandOverride: params.commandOverride,
      cwd: params.cwd,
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

    return AcpClient.connectWithNegotiation(createTransport, {
      preferredVersion: params.preferredProtocolVersion ?? driver.preferredProtocolVersion ?? 2,
      now: this.now,
      onEvent: (event) => this.onEvent?.(sessionKey, event),
      onPermissionRequest: this.onPermissionRequest
        ? (req) => this.onPermissionRequest!(sessionKey, req)
        : undefined,
      onElicitationRequest: this.onElicitationRequest
        ? (req) => this.onElicitationRequest!(sessionKey, req)
        : undefined,
      onClose: () => {
        this.sessions.delete(sessionKey)
      },
    })
  }

  private registerManagedSession(
    sessionKey: string,
    driverId: string,
    cwd: string,
    driverSessionId: string,
    capabilities: AcpAgentCapabilities,
    authMethods: readonly AcpAuthMethod[],
    client: AcpClient,
  ): ManagedAcpSession {
    const ts = this.now()
    const managed: ManagedAcpSession = {
      sessionKey,
      driverId,
      sessionId: driverSessionId,
      cwd,
      capabilities,
      authMethods,
      createdAtMs: ts,
      lastActivityMs: ts,
      running: false,
      queuedTurns: 0,
      client,
    }
    this.sessions.set(sessionKey, managed)
    return managed
  }

  async sendPrompt(
    sessionKey: string,
    prompt: readonly AcpPromptBlock[],
    options: { readonly idempotencyKey?: string; readonly signal?: AbortSignal } = {},
  ): Promise<AcpSendPromptResult> {
    const session = this.sessions.get(sessionKey)
    if (!session) {
      throw new JsonRpcError(-32002, `Unknown ACP session key: ${sessionKey}`)
    }

    session.queuedTurns += 1
    session.lastActivityMs = this.now()
    try {
      await this.acquireTurnSlot(options.signal)
    } finally {
      session.queuedTurns = Math.max(0, session.queuedTurns - 1)
    }

    session.running = true
    session.lastActivityMs = this.now()
    try {
      const result = await session.client.sendPrompt(session.sessionId, prompt, options)
      session.lastActivityMs = this.now()
      return result
    } finally {
      session.running = false
      session.lastActivityMs = this.now()
      this.releaseTurnSlot()
    }
  }

  async closeSession(sessionKey: string): Promise<void> {
    const session = this.sessions.get(sessionKey)
    if (!session) return
    this.sessions.delete(sessionKey)
    try {
      if (!session.client.isClosed && session.capabilities.supportsClose) {
        await session.client.closeSession(session.sessionId)
      }
    } catch {
      // Best-effort graceful close before terminating the subprocess.
    } finally {
      session.client.close()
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
      if (!session.running && session.queuedTurns === 0 && session.lastActivityMs <= cutoff) {
        candidates.push(key)
      }
    }
    for (const key of candidates) {
      await this.closeSession(key)
    }
    return candidates
  }

  async dispose(): Promise<void> {
    while (this.turnQueue.length > 0) {
      const waiter = this.turnQueue.shift()!
      if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort)
      waiter.reject(new JsonRpcError(-32099, 'ACP supervisor disposed'))
    }
    const keys = [...this.sessions.keys()]
    await Promise.all(keys.map((key) => this.closeSession(key)))
  }

  private acquireTurnSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new JsonRpcError(-32800, 'Turn aborted before acquiring slot'))
    }
    if (this.activeTurnCount < this.maxConcurrentTurns) {
      this.activeTurnCount += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const entry: QueuedTurn = {
        run: () => {
          if (entry.onAbort) signal?.removeEventListener('abort', entry.onAbort)
          this.activeTurnCount += 1
          resolve()
        },
        reject,
        signal,
        onAbort: signal
          ? () => {
              const idx = this.turnQueue.indexOf(entry)
              if (idx !== -1) this.turnQueue.splice(idx, 1)
              reject(new JsonRpcError(-32800, 'Turn aborted while queued'))
            }
          : undefined,
      }
      if (entry.onAbort) signal?.addEventListener('abort', entry.onAbort, { once: true })
      this.turnQueue.push(entry)
    })
  }

  private releaseTurnSlot(): void {
    this.activeTurnCount = Math.max(0, this.activeTurnCount - 1)
    const next = this.turnQueue.shift()
    if (next) {
      next.run()
    }
  }
}
