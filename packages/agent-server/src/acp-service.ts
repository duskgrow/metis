import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  buildUserShellPathProbeArgv,
  detectUserShell,
  parseUserShellPathProbeOutput,
  resolveMetisAcpSessionsDir,
} from '@metis/dsh-adapter'
import {
  AcpClient,
  AcpSupervisor,
  BUILTIN_ACP_DRIVERS,
  JsonRpcError,
  checkRecommendedVersion,
  createCustomAcpDriver,
  type AcpAgentCapabilities,
  type AcpAuthMethod,
  type AcpConfigOption,
  type AcpEngineDriver,
  type AcpEngineStatus,
  type AcpMcpServerSpec,
  type AcpModelCatalogItem,
  type AcpPermissionRequest,
  type AcpPermissionResponse,
  type AcpPromptBlock,
  type AcpProtocolVersion,
  type AcpSessionState,
  type AcpSlashCommand,
  type AcpSpawnFn,
  type AcpTierInfo,
  type AcpTurnTelemetry,
  type AcpUsageSnapshot,
  type NormalizedSessionEvent,
  type QuotaProbeResult,
  type QuotaSnapshot,
} from '@metis/acp-runtime'

export const ACP_ROUTE_PREFIX = '/api/metis/acp'

export const ACP_ROUTES = {
  engines: `${ACP_ROUTE_PREFIX}/engines`,
  engineConnect: `${ACP_ROUTE_PREFIX}/engines/connect`,
  engineDisconnect: `${ACP_ROUTE_PREFIX}/engines/disconnect`,
  engineCustom: `${ACP_ROUTE_PREFIX}/engines/custom`,
  quota: `${ACP_ROUTE_PREFIX}/quota`,
  sessions: `${ACP_ROUTE_PREFIX}/sessions`,
  sessionEvents: `${ACP_ROUTE_PREFIX}/sessions/events`,
  sessionPrompt: `${ACP_ROUTE_PREFIX}/sessions/prompt`,
  sessionConfig: `${ACP_ROUTE_PREFIX}/sessions/config`,
  sessionCancel: `${ACP_ROUTE_PREFIX}/sessions/cancel`,
  sessionPermission: `${ACP_ROUTE_PREFIX}/sessions/permission`,
  sessionClose: `${ACP_ROUTE_PREFIX}/sessions/close`,
  sessionArchive: `${ACP_ROUTE_PREFIX}/sessions/archive`,
  sessionRestore: `${ACP_ROUTE_PREFIX}/sessions/restore`,
  sessionDelete: `${ACP_ROUTE_PREFIX}/sessions/delete`,
} as const

export type AcpServiceErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'SESSION_BUSY'
  | 'SESSION_ARCHIVED'
  | 'CWD_MISSING'

export class AcpServiceError extends Error {
  readonly status: number
  readonly code: AcpServiceErrorCode

  constructor(status: number, code: AcpServiceErrorCode, message: string) {
    super(message)
    this.name = 'AcpServiceError'
    this.status = status
    this.code = code
  }
}

export interface StoredCustomDriver {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly maxMcpSchemaBytes?: number
}

export interface StoredEngineEntry {
  readonly enabled: boolean
  readonly commandOverride?: string
}

export interface AcpEnginesConfigFile {
  readonly version: 1
  readonly engines: Readonly<Record<string, StoredEngineEntry>>
  readonly customDrivers: readonly StoredCustomDriver[]
}

export interface AcpEngineSummary {
  readonly id: string
  readonly displayName: string
  readonly builtin: boolean
  readonly enabled: boolean
  readonly command: string
  readonly commandOverride?: string
  readonly args: readonly string[]
  readonly status: AcpEngineStatus
  readonly commandPath?: string
  readonly version?: string
  readonly versionWarning?: string
  readonly minRecommendedVersion?: string
  readonly installDocsUrl?: string
  readonly installCommandHint?: string
  readonly capabilities?: AcpAgentCapabilities
  readonly authMethods?: readonly AcpAuthMethod[]
  readonly models?: readonly AcpModelCatalogItem[]
  readonly tier?: AcpTierInfo
  readonly quota?: QuotaSnapshot
  readonly reason?: string
  readonly verificationUrl?: string
}

export interface AcpPendingPermissionView {
  readonly requestId: string
  readonly sessionId: string
  readonly toolCallId?: string
  readonly title?: string
  readonly options: readonly { readonly optionId: string; readonly name: string; readonly kind?: string }[]
  readonly createdAtMs: number
}

export interface AcpSessionEventEnvelope {
  readonly seq: number
  readonly timestamp: number
  readonly event: NormalizedSessionEvent
}

export interface AcpSessionSummary {
  readonly sessionId: string
  readonly driverId: string
  readonly driverName?: string
  readonly cwd: string
  readonly title?: string
  readonly state: AcpSessionState
  readonly createdAtMs: number
  readonly lastActivityMs: number
  readonly archived: boolean
  readonly archivedAtMs?: number
  readonly cwdExists?: boolean
  readonly model?: string
  readonly mode?: string
  readonly thoughtLevel?: string
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly branch?: string
  readonly configOptions: readonly AcpConfigOption[]
  readonly availableCommands: readonly AcpSlashCommand[]
  readonly tier?: AcpTierInfo
  readonly usage?: AcpUsageSnapshot
  readonly lastTelemetry?: AcpTurnTelemetry
  readonly pendingPermissions: readonly AcpPendingPermissionView[]
  readonly lastSeq: number
}

export interface PersistedAcpSessionFile {
  readonly version: 1
  readonly sessionId: string
  readonly driverId: string
  readonly driverName: string
  readonly cwd: string
  readonly title?: string
  readonly createdAtMs: number
  readonly lastActivityMs: number
  readonly archived: boolean
  readonly archivedAtMs?: number
  readonly driverSessionId?: string
  readonly model?: string
  readonly mode?: string
  readonly thoughtLevel?: string
  readonly protocolVersion?: AcpProtocolVersion
  readonly capabilities?: AcpAgentCapabilities
  readonly configOptions: readonly AcpConfigOption[]
  readonly availableCommands: readonly AcpSlashCommand[]
  readonly tier?: AcpTierInfo
  readonly usage?: AcpUsageSnapshot
  readonly lastTelemetry?: AcpTurnTelemetry
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly branch?: string
  readonly nextSeq: number
  readonly events: readonly AcpSessionEventEnvelope[]
}

export interface ExecCommandResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
  readonly code?: number | string
}

export type ExecCommandFn = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
) => Promise<ExecCommandResult>

export interface MetisAcpServiceOptions {
  readonly configFile: string
  readonly sessionsDir?: string
  readonly now?: () => number
  readonly maxConcurrentTurns?: number
  readonly idleTimeoutMs?: number
  readonly execCommand?: ExecCommandFn
  readonly spawnImpl?: AcpSpawnFn
  readonly supervisor?: AcpSupervisor
  readonly resolveUserShellPath?: () => Promise<string | undefined>
  readonly probeClient?: (
    driver: AcpEngineDriver,
    commandOverride?: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<{
    readonly capabilities: AcpAgentCapabilities
    readonly authMethods: readonly AcpAuthMethod[]
  }>
}

interface EngineRuntimeCache {
  status: AcpEngineStatus
  commandPath?: string
  version?: string
  versionWarning?: string
  capabilities?: AcpAgentCapabilities
  authMethods?: readonly AcpAuthMethod[]
  models?: readonly AcpModelCatalogItem[]
  tier?: AcpTierInfo
  quota?: QuotaSnapshot
  reason?: string
  verificationUrl?: string
}

interface PendingPermissionEntry {
  readonly view: AcpPendingPermissionView
  readonly resolve: (response: AcpPermissionResponse) => void
}

interface TrackedSession {
  readonly sessionId: string
  readonly driverId: string
  driverName: string
  readonly cwd: string
  title?: string
  state: AcpSessionState
  readonly createdAtMs: number
  lastActivityMs: number
  archived: boolean
  archivedAtMs?: number
  driverSessionId?: string
  model?: string
  mode?: string
  thoughtLevel?: string
  protocolVersion?: AcpProtocolVersion
  capabilities?: AcpAgentCapabilities
  isWorktree?: boolean
  mainRepoRoot?: string
  branch?: string
  configOptions: readonly AcpConfigOption[]
  availableCommands: readonly AcpSlashCommand[]
  tier?: AcpTierInfo
  usage?: AcpUsageSnapshot
  lastTelemetry?: AcpTurnTelemetry
  readonly events: AcpSessionEventEnvelope[]
  nextSeq: number
  activePrompts: number
  readonly pendingPermissions: Map<string, PendingPermissionEntry>
}

const MAX_BUFFERED_EVENTS_PER_SESSION = 2000
const SESSION_FLUSH_DEBOUNCE_MS = 150
const DEFAULT_PROBE_TIMEOUT_MS = 15_000
const AUTO_QUOTA_COOLDOWN_MS = 5 * 60 * 1000
const MANUAL_QUOTA_COOLDOWN_MS = 15 * 1000
const USER_SHELL_PATH_PROBE_TIMEOUT_MS = 10_000
const USER_SHELL_PATH_PROBE_MAX_BYTES = 1024 * 1024

let cachedUserShellPath: Promise<string | undefined> | undefined

function probeUserShellPath(): Promise<string | undefined> {
  if (process.platform === 'win32') return Promise.resolve(undefined)
  const env = { ...process.env }
  const shell = detectUserShell({ env, platform: process.platform })
  const argv = buildUserShellPathProbeArgv(shell)
  const command = argv[0]
  if (!command) return Promise.resolve(undefined)
  const args = argv.slice(1)
  return new Promise((resolvePromise) => {
    let settled = false
    let output = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolvePromise(value)
    }
    let child: ReturnType<typeof spawn> | undefined
    try {
      child = spawn(command, args, {
        cwd: homedir(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch {
      finish(undefined)
      return
    }
    if (!child) {
      finish(undefined)
      return
    }
    const proc = child
    timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Ignore already exited shell.
      }
      finish(undefined)
    }, USER_SHELL_PATH_PROBE_TIMEOUT_MS)
    timer.unref?.()
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => {
      output += chunk
      if (output.length > USER_SHELL_PATH_PROBE_MAX_BYTES) {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore already exited shell.
        }
        finish(undefined)
      }
    })
    proc.stderr?.resume()
    proc.on('error', () => finish(undefined))
    proc.on('close', (code) => {
      finish(code === 0 ? parseUserShellPathProbeOutput(output) : undefined)
    })
  })
}

function resolveUserShellPath(): Promise<string | undefined> {
  cachedUserShellPath ??= probeUserShellPath()
  return cachedUserShellPath
}

function defaultExecCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<ExecCommandResult> {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      [...args],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        ...(env ? { env } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = error as NodeJS.ErrnoException & { status?: number }
          resolvePromise({
            ok: false,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : error.message,
            code: err.code ?? err.status,
          })
          return
        }
        resolvePromise({
          ok: true,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          code: 0,
        })
      },
    )
  })
}

async function defaultProbeClient(
  driver: AcpEngineDriver,
  commandOverride?: string,
  env?: NodeJS.ProcessEnv,
): Promise<{
  readonly capabilities: AcpAgentCapabilities
  readonly authMethods: readonly AcpAuthMethod[]
}> {
  const command = commandOverride?.trim() || driver.command
  const connected = await AcpClient.connectWithNegotiation(
    () => {
      const child = spawn(command, [...driver.args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(env ? { env } : {}),
      })
      if (!child.stdin || !child.stdout) {
        child.kill('SIGTERM')
        throw new Error(`Failed to spawn ACP command: ${command}`)
      }
      return {
        input: child.stdout,
        output: child.stdin,
        dispose: () => {
          try {
            child.kill('SIGTERM')
          } catch {
            // Ignore already exited process.
          }
        },
      }
    },
    { defaultTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS },
  )
  try {
    return {
      capabilities: connected.capabilities,
      authMethods: connected.authMethods,
    }
  } finally {
    connected.client.close()
  }
}

function emptyConfig(): AcpEnginesConfigFile {
  return { version: 1, engines: {}, customDrivers: [] }
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function optStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function extractVersionString(stdout: string, stderr: string): string | undefined {
  const combined = `${stdout}\n${stderr}`
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(combined)
  return match?.[1]
}

function toSafeSessionKey(sessionId: string): string {
  const sanitized = sessionId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_')
  return sanitized || 'session'
}

function isExistingDirSync(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

async function isExistingDir(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

function extractUserPromptText(blocks: readonly AcpPromptBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push(block.text)
    } else if (block.type === 'resource') {
      parts.push(block.resource.text || block.resource.uri)
    } else if (block.type === 'resource_link') {
      parts.push(block.name ? `${block.name} (${block.uri})` : block.uri)
    } else if (block.type === 'image') {
      parts.push(`[image:${block.mimeType}]`)
    }
  }
  return parts.join('\n')
}

function deriveConfigMetadata(options: readonly AcpConfigOption[]): {
  readonly model?: string
  readonly mode?: string
  readonly thoughtLevel?: string
} {
  let model: string | undefined
  let mode: string | undefined
  let thoughtLevel: string | undefined
  for (const opt of options) {
    const val = optStr(opt.currentValue)
    if (!val) continue
    const idLower = opt.id.toLowerCase()
    const catLower = opt.category?.toLowerCase()
    if (!model && (idLower === 'model' || catLower === 'model')) {
      model = val
    } else if (!mode && (idLower === 'mode' || catLower === 'mode')) {
      mode = val
    } else if (
      !thoughtLevel &&
      (idLower === 'thought_level' ||
        idLower === 'thoughtlevel' ||
        idLower === 'reasoning_effort' ||
        catLower === 'thought_level' ||
        catLower === 'reasoning')
    ) {
      thoughtLevel = val
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(mode ? { mode } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
  }
}

function writeJsonFileAtomicSync(filePath: string, payload: unknown): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const serialized = JSON.stringify(payload, null, 2) + '\n'
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, serialized, 'utf8')
    try {
      renameSync(tmpPath, filePath)
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        writeFileSync(filePath, serialized, 'utf8')
        try {
          unlinkSync(tmpPath)
        } catch {
          // Best-effort temp cleanup.
        }
      } else {
        throw renameErr
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort temp cleanup.
    }
    throw err
  }
}

export class MetisAcpService {
  private readonly configFile: string
  private readonly sessionsDir: string
  private readonly now: () => number
  private readonly execCommand: ExecCommandFn
  private readonly probeClient: NonNullable<MetisAcpServiceOptions['probeClient']>
  private readonly userShellPathResolver: () => Promise<string | undefined>
  private readonly supervisor: AcpSupervisor
  private runtimeEnvPromise?: Promise<NodeJS.ProcessEnv>
  private readonly engineCache = new Map<string, EngineRuntimeCache>()
  private readonly quotaInFlight = new Map<string, Promise<QuotaSnapshot | null>>()
  private readonly lastQuotaProbeAt = new Map<string, number>()
  private readonly trackedSessions = new Map<string, TrackedSession>()
  private readonly dirtySessions = new Set<string>()
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly respawningSessions = new Map<string, Promise<void>>()
  private readonly idleTimer?: ReturnType<typeof setInterval>
  private config: AcpEnginesConfigFile

  constructor(options: MetisAcpServiceOptions) {
    this.configFile = options.configFile
    this.sessionsDir = options.sessionsDir
      ? resolve(options.sessionsDir)
      : resolveMetisAcpSessionsDir(dirname(resolve(options.configFile)))
    this.now = options.now ?? (() => Date.now())
    this.execCommand = options.execCommand ?? defaultExecCommand
    this.probeClient = options.probeClient ?? defaultProbeClient
    this.userShellPathResolver = options.resolveUserShellPath ?? resolveUserShellPath
    this.config = this.loadConfig()
    this.loadPersistedSessions()

    this.supervisor =
      options.supervisor ??
      new AcpSupervisor({
        maxConcurrentTurns: options.maxConcurrentTurns ?? 3,
        idleTimeoutMs: options.idleTimeoutMs ?? 15 * 60 * 1000,
        now: this.now,
        spawnImpl: options.spawnImpl,
        onEvent: (sessionKey, event) => this.handleSessionEvent(sessionKey, event),
        onPermissionRequest: (sessionKey, req) => this.handlePermissionRequest(sessionKey, req),
      })

    if (!options.supervisor) {
      this.idleTimer = setInterval(() => {
        void this.reapIdleSessions().catch(() => {})
      }, 60_000)
      this.idleTimer.unref?.()
    }
  }

  private getRuntimeEnv(): Promise<NodeJS.ProcessEnv> {
    this.runtimeEnvPromise ??= this.loadRuntimeEnv()
    return this.runtimeEnvPromise
  }

  private async loadRuntimeEnv(): Promise<NodeJS.ProcessEnv> {
    const baseEnv: NodeJS.ProcessEnv = { ...process.env }
    const userPath = await this.userShellPathResolver().catch(() => undefined)
    if (!userPath) return baseEnv
    return { ...baseEnv, PATH: userPath }
  }

  getAllDrivers(): AcpEngineDriver[] {
    const out: AcpEngineDriver[] = Object.values(BUILTIN_ACP_DRIVERS)
    const seen = new Set(out.map((d) => d.id))
    for (const custom of this.config.customDrivers) {
      if (seen.has(custom.id)) continue
      seen.add(custom.id)
      out.push(createCustomAcpDriver(custom))
    }
    return out
  }

  getDriver(driverId: string): AcpEngineDriver | undefined {
    const builtin = BUILTIN_ACP_DRIVERS[driverId]
    if (builtin) return builtin
    const custom = this.config.customDrivers.find((d) => d.id === driverId)
    return custom ? createCustomAcpDriver(custom) : undefined
  }

  hasEnabledEngines(): boolean {
    return Object.values(this.config.engines).some((entry) => entry.enabled)
  }

  async listEngines(options: { readonly probe?: boolean } = {}): Promise<AcpEngineSummary[]> {
    const drivers = this.getAllDrivers()
    if (options.probe) {
      await Promise.all(drivers.map((driver) => this.probeBinary(driver)))
    }
    // For already-enabled engines whose models/quota haven't been hydrated yet in this process,
    // lazily hydrate once without touching disabled engines (preserves zero-noise for non-users).
    const enabledDrivers = drivers.filter((d) => this.config.engines[d.id]?.enabled === true)
    await Promise.all(
      enabledDrivers.map(async (driver) => {
        const cache = this.ensureCache(driver.id)
        const override = this.config.engines[driver.id]?.commandOverride
        if (!cache.models && driver.modelsProbeCommand && driver.parseModelsProbeOutput) {
          const models = await this.runCliModelsProbe(driver, override)
          if (models.length > 0) cache.models = models
        }
        if (cache.status !== 'ready' && cache.status !== 'ineligible' && cache.status !== 'auth_required') {
          const binOk = await this.probeBinary(driver, override)
          if (binOk) {
            cache.status = 'ready'
            if (!cache.quota && driver.quotaProbeCommand && driver.parseQuotaProbeOutput) {
              const q = await this.runCliQuotaProbe(driver, override)
              if (q.kind === 'ok') cache.quota = q.snapshot
              else if (q.kind === 'ineligible') {
                cache.status = 'ineligible'
                cache.reason = q.reason
                cache.verificationUrl = q.verificationUrl
              }
            }
          }
        }
      }),
    )
    return drivers.map((driver) => this.buildEngineSummary(driver))
  }

  async connectEngine(
    driverId: string,
    options: { readonly commandOverride?: string } = {},
  ): Promise<AcpEngineSummary> {
    const driver = this.getDriver(driverId)
    if (!driver) {
      throw new JsonRpcError(-32602, `Unknown ACP engine driver: ${driverId}`)
    }

    const commandOverride =
      options.commandOverride !== undefined
        ? optStr(options.commandOverride)
        : this.config.engines[driverId]?.commandOverride

    const binaryOk = await this.probeBinary(driver, commandOverride)
    const cache = this.ensureCache(driverId)
    if (!binaryOk) {
      cache.status = 'not_installed'
      cache.reason = `未检测到命令 ${commandOverride || driver.command}`
      return this.buildEngineSummary(driver, commandOverride)
    }

    const env = await this.getRuntimeEnv()
    try {
      const { capabilities, authMethods } = await this.probeClient(driver, commandOverride, env)
      cache.capabilities = capabilities
      cache.authMethods = authMethods
      if (capabilities.agentVersion) {
        cache.version = capabilities.agentVersion
        cache.versionWarning = checkRecommendedVersion(capabilities.agentVersion, driver.minRecommendedVersion)
      }
      cache.reason = undefined
      cache.verificationUrl = undefined
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32000) {
        cache.status = 'auth_required'
        cache.reason = err.message
        return this.buildEngineSummary(driver, commandOverride)
      }
      cache.status = 'error'
      cache.reason = err instanceof Error ? err.message : String(err)
      return this.buildEngineSummary(driver, commandOverride)
    }

    // Run zero-inference eligibility & quota probe if the driver declares one (e.g. `agy -p "/usage"`).
    if (driver.quotaProbeCommand && driver.parseQuotaProbeOutput) {
      const probe = await this.runCliQuotaProbe(driver, commandOverride)
      if (probe.kind === 'ineligible') {
        cache.status = 'ineligible'
        cache.reason = probe.reason
        cache.verificationUrl = probe.verificationUrl
        this.saveEngineEntry(driverId, { enabled: false, ...(commandOverride ? { commandOverride } : {}) })
        return this.buildEngineSummary(driver, commandOverride)
      }
      if (probe.kind === 'auth_required') {
        cache.status = 'auth_required'
        cache.reason = probe.reason
        return this.buildEngineSummary(driver, commandOverride)
      }
      if (probe.kind === 'ok') {
        cache.quota = probe.snapshot
        this.lastQuotaProbeAt.set(driverId, this.now())
      }
    }

    if (driver.modelsProbeCommand && driver.parseModelsProbeOutput) {
      const models = await this.runCliModelsProbe(driver, commandOverride)
      if (models.length > 0) cache.models = models
    }

    cache.status = 'ready'
    this.saveEngineEntry(driverId, { enabled: true, ...(commandOverride ? { commandOverride } : {}) })
    return this.buildEngineSummary(driver, commandOverride)
  }

  async disconnectEngine(driverId: string): Promise<void> {
    const matchingKeys = [...this.trackedSessions.values()]
      .filter((s) => s.driverId === driverId)
      .map((s) => s.sessionId)
    await Promise.all(matchingKeys.map((sid) => this.closeSession(sid)))

    const existing = this.config.engines[driverId]
    this.saveEngineEntry(driverId, {
      enabled: false,
      ...(existing?.commandOverride ? { commandOverride: existing.commandOverride } : {}),
    })

    const cache = this.engineCache.get(driverId)
    if (cache && cache.status === 'ready') {
      cache.status = 'installed'
    }
  }

  saveCustomDriver(spec: StoredCustomDriver): AcpEngineSummary {
    const id = spec.id.trim().toLowerCase().replace(/[^a-z0-9-_]+/g, '-')
    if (!id || !spec.command.trim()) {
      throw new JsonRpcError(-32602, 'Custom ACP engine requires non-empty id and command')
    }
    if (BUILTIN_ACP_DRIVERS[id]) {
      throw new JsonRpcError(-32602, `Cannot override built-in ACP engine id: ${id}`)
    }
    const nextEntry: StoredCustomDriver = {
      id,
      displayName: spec.displayName.trim() || id,
      command: spec.command.trim(),
      args: spec.args.map((a) => a.trim()).filter(Boolean),
      ...(spec.maxMcpSchemaBytes !== undefined ? { maxMcpSchemaBytes: spec.maxMcpSchemaBytes } : {}),
    }
    const filtered = this.config.customDrivers.filter((d) => d.id !== id)
    this.config = {
      ...this.config,
      customDrivers: [...filtered, nextEntry],
    }
    this.persistConfig()
    return this.buildEngineSummary(createCustomAcpDriver(nextEntry))
  }

  async deleteCustomDriver(driverId: string): Promise<void> {
    if (BUILTIN_ACP_DRIVERS[driverId]) {
      throw new JsonRpcError(-32602, `Cannot delete built-in ACP engine: ${driverId}`)
    }
    await this.disconnectEngine(driverId)
    const nextEngines: Record<string, StoredEngineEntry> = { ...this.config.engines }
    delete nextEngines[driverId]
    this.config = {
      ...this.config,
      engines: nextEngines,
      customDrivers: this.config.customDrivers.filter((d) => d.id !== driverId),
    }
    this.engineCache.delete(driverId)
    this.persistConfig()
  }

  async refreshQuota(
    driverId?: string,
    options: { readonly mode?: 'manual' | 'auto'; readonly force?: boolean } = {},
  ): Promise<Readonly<Record<string, QuotaSnapshot | null>>> {
    const mode = options.mode ?? 'manual'
    const minIntervalMs = options.force
      ? 0
      : mode === 'auto'
        ? AUTO_QUOTA_COOLDOWN_MS
        : MANUAL_QUOTA_COOLDOWN_MS
    const targets = driverId
      ? [this.getDriver(driverId)].filter((d): d is AcpEngineDriver => d !== undefined)
      : this.getAllDrivers().filter((d) => this.config.engines[d.id]?.enabled)

    const out: Record<string, QuotaSnapshot | null> = {}
    for (const driver of targets) {
      out[driver.id] = await this.refreshDriverQuotaGuarded(driver, minIntervalMs)
    }
    return out
  }

  private async refreshDriverQuotaGuarded(
    driver: AcpEngineDriver,
    minIntervalMs: number,
  ): Promise<QuotaSnapshot | null> {
    const cache = this.ensureCache(driver.id)
    const lastAt = this.lastQuotaProbeAt.get(driver.id) ?? cache.quota?.capturedAtMs ?? 0
    if (minIntervalMs > 0 && lastAt > 0 && this.now() - lastAt < minIntervalMs) {
      return cache.quota ?? null
    }

    const existingFlight = this.quotaInFlight.get(driver.id)
    if (existingFlight) return existingFlight

    const task = (async (): Promise<QuotaSnapshot | null> => {
      this.lastQuotaProbeAt.set(driver.id, this.now())
      // Prefer protocol-level quota/status if any active session advertises it
      const activeManaged = [...this.trackedSessions.values()].find((s) => s.driverId === driver.id)
      const managedHandle = activeManaged ? this.supervisor.getSession(activeManaged.sessionId) : undefined
      if (managedHandle && managedHandle.capabilities.supportsQuotaStatus) {
        try {
          const snap = await managedHandle.client.getQuotaStatus()
          if (snap) {
            cache.quota = snap
            return snap
          }
        } catch {
          // Fall through to CLI probe gracefully (P2 degradation).
        }
      }

      if (driver.quotaProbeCommand && driver.parseQuotaProbeOutput) {
        const override = this.config.engines[driver.id]?.commandOverride
        const probe = await this.runCliQuotaProbe(driver, override)
        if (probe.kind === 'ok') {
          cache.quota = probe.snapshot
          return probe.snapshot
        }
        if (probe.kind === 'ineligible') {
          cache.status = 'ineligible'
          cache.reason = probe.reason
          cache.verificationUrl = probe.verificationUrl
        }
      }
      return cache.quota ?? null
    })()

    this.quotaInFlight.set(driver.id, task)
    try {
      return await task
    } finally {
      this.quotaInFlight.delete(driver.id)
    }
  }

  listSessions(): AcpSessionSummary[] {
    return [...this.trackedSessions.values()]
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs)
      .map((s) => this.toSessionSummary(s))
  }

  async reapIdleSessions(): Promise<string[]> {
    const reaped = await this.supervisor.reapIdleSessions()
    for (const key of reaped) {
      const tracked = this.trackedSessions.get(key)
      if (!tracked) continue
      for (const pending of tracked.pendingPermissions.values()) {
        pending.resolve({ outcome: { outcome: 'cancelled' } })
      }
      tracked.pendingPermissions.clear()
      if (tracked.activePrompts === 0) {
        tracked.state = 'idle'
      }
      this.flushSessionNow(tracked)
    }
    return reaped
  }

  async createSession(params: {
    readonly driverId: string
    readonly cwd: string
    readonly additionalDirectories?: readonly string[]
    readonly mcpServers?: readonly AcpMcpServerSpec[]
    readonly title?: string
    readonly isWorktree?: boolean
    readonly mainRepoRoot?: string
    readonly branch?: string
  }): Promise<AcpSessionSummary> {
    const driver = this.getDriver(params.driverId)
    if (!driver) {
      throw new JsonRpcError(-32602, `Unknown ACP engine driver: ${params.driverId}`)
    }
    const commandOverride = this.config.engines[driver.id]?.commandOverride
    const cachedVersion = this.engineCache.get(driver.id)?.capabilities?.protocolVersion
    const sessionKey = `acp-${driver.id}-${randomUUID()}`
    const env = await this.getRuntimeEnv()

    const { session, created } = await this.supervisor.openSession(sessionKey, driver, {
      cwd: params.cwd,
      additionalDirectories: params.additionalDirectories,
      mcpServers: params.mcpServers,
      commandOverride,
      env,
      preferredProtocolVersion: cachedVersion,
    })

    const cache = this.ensureCache(driver.id)
    cache.capabilities = session.capabilities
    cache.authMethods = session.authMethods
    if (created.tier) cache.tier = created.tier
    cache.status = 'ready'

    const meta = deriveConfigMetadata(created.configOptions)
    const tracked: TrackedSession = {
      sessionId: sessionKey,
      driverId: driver.id,
      driverName: driver.displayName,
      cwd: params.cwd,
      ...(params.title ? { title: params.title } : {}),
      state: 'idle',
      createdAtMs: session.createdAtMs,
      lastActivityMs: session.lastActivityMs,
      archived: false,
      driverSessionId: created.sessionId,
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.mode ? { mode: meta.mode } : {}),
      ...(meta.thoughtLevel ? { thoughtLevel: meta.thoughtLevel } : {}),
      protocolVersion: session.capabilities.protocolVersion,
      capabilities: session.capabilities,
      ...(params.isWorktree !== undefined ? { isWorktree: params.isWorktree } : {}),
      ...(params.mainRepoRoot ? { mainRepoRoot: params.mainRepoRoot } : {}),
      ...(params.branch ? { branch: params.branch } : {}),
      configOptions: created.configOptions,
      availableCommands: created.availableCommands,
      ...(created.tier ? { tier: created.tier } : {}),
      events: [],
      nextSeq: 1,
      activePrompts: 0,
      pendingPermissions: new Map(),
    }
    this.trackedSessions.set(sessionKey, tracked)
    this.flushSessionNow(tracked)
    return this.toSessionSummary(tracked)
  }

  getSessionEvents(sessionId: string, sinceSeq = 0): {
    readonly session: AcpSessionSummary
    readonly events: readonly AcpSessionEventEnvelope[]
  } {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${sessionId}`)
    }
    const events = sinceSeq > 0 ? tracked.events.filter((e) => e.seq > sinceSeq) : [...tracked.events]
    return { session: this.toSessionSummary(tracked), events }
  }

  startPromptAsync(params: {
    readonly sessionId: string
    readonly text?: string
    readonly blocks?: readonly AcpPromptBlock[]
    readonly idempotencyKey?: string
  }): { readonly accepted: true } {
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${params.sessionId}`)
    }
    if (tracked.archived) {
      throw new AcpServiceError(
        409,
        'SESSION_ARCHIVED',
        '该会话已归档，请先恢复后再发送消息',
      )
    }
    const blocks: readonly AcpPromptBlock[] =
      params.blocks && params.blocks.length > 0
        ? params.blocks
        : params.text !== undefined
          ? [{ type: 'text', text: params.text }]
          : []
    if (blocks.length === 0) {
      throw new JsonRpcError(-32602, 'Prompt requires non-empty text or blocks')
    }
    if (!this.supervisor.getSession(params.sessionId) && !isExistingDirSync(tracked.cwd)) {
      throw new AcpServiceError(
        409,
        'CWD_MISSING',
        '该会话所在目录或 Worktree 已不存在，无法继续对话',
      )
    }
    const startSeq = tracked.nextSeq
    tracked.state = 'running'
    tracked.lastActivityMs = this.now()
    void this.sendPrompt(params)
      .catch((err) => {
        const current = this.trackedSessions.get(params.sessionId)
        if (!current) return
        const alreadyEmittedIdle = current.events.some(
          (e) => e.seq >= startSeq && e.event.kind === 'state_update' && e.event.state === 'idle',
        )
        if (!alreadyEmittedIdle) {
          const message = err instanceof Error ? err.message : String(err)
          this.handleSessionEvent(params.sessionId, {
            kind: 'state_update',
            sessionId: params.sessionId,
            state: 'idle',
            stopReason: 'error',
            error: { code: err instanceof JsonRpcError ? err.code : -32603, message },
          })
        }
      })
      .finally(() => {
        const current = this.trackedSessions.get(params.sessionId)
        if (!current) return
        if (
          current.activePrompts === 0 &&
          current.state === 'running' &&
          current.pendingPermissions.size === 0
        ) {
          current.state = 'idle'
        }
        this.flushSessionNow(current)
      })
    return { accepted: true }
  }

  async sendPrompt(params: {
    readonly sessionId: string
    readonly text?: string
    readonly blocks?: readonly AcpPromptBlock[]
    readonly idempotencyKey?: string
  }): Promise<{
    readonly turnId: string
    readonly stopReason?: string
    readonly telemetry: AcpTurnTelemetry
    readonly ineligible?: { readonly reason: string; readonly verificationUrl?: string }
  }> {
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${params.sessionId}`)
    }
    if (tracked.archived) {
      throw new AcpServiceError(
        409,
        'SESSION_ARCHIVED',
        '该会话已归档，请先恢复后再发送消息',
      )
    }
    const blocks: readonly AcpPromptBlock[] =
      params.blocks && params.blocks.length > 0
        ? params.blocks
        : params.text !== undefined
          ? [{ type: 'text', text: params.text }]
          : []
    if (blocks.length === 0) {
      throw new JsonRpcError(-32602, 'Prompt requires non-empty text or blocks')
    }

    if (!this.supervisor.getSession(params.sessionId)) {
      await this.ensureSessionLive(tracked)
    }

    const userText = extractUserPromptText(blocks)
    this.appendTrackedEvent(tracked, {
      kind: 'message_chunk',
      sessionId: tracked.sessionId,
      role: 'user',
      messageId: params.idempotencyKey ?? `user-${randomUUID()}`,
      text: userText,
    })
    this.flushSessionNow(tracked)

    tracked.activePrompts += 1
    try {
      const res = await this.supervisor.sendPrompt(params.sessionId, blocks, {
        idempotencyKey: params.idempotencyKey,
      })
      tracked.lastTelemetry = res.telemetry
      if (res.telemetry.usage) {
        tracked.usage = { ...tracked.usage, ...res.telemetry.usage }
      }
      tracked.lastActivityMs = this.now()
      if (res.ineligible) {
        const cache = this.ensureCache(tracked.driverId)
        cache.status = 'ineligible'
        cache.reason = res.ineligible.reason
        cache.verificationUrl = res.ineligible.verificationUrl
      } else {
        // Rate-limited (5-minute cooldown) passive quota refresh after completed turns; zero idle polling.
        void this.refreshQuota(tracked.driverId, { mode: 'auto' }).catch(() => {})
      }
      return {
        turnId: res.turnId,
        ...(res.stopReason ? { stopReason: res.stopReason } : {}),
        telemetry: res.telemetry,
        ...(res.ineligible ? { ineligible: res.ineligible } : {}),
      }
    } finally {
      tracked.activePrompts = Math.max(0, tracked.activePrompts - 1)
      const isAlive = this.supervisor.getSession(params.sessionId) !== undefined
      if (tracked.activePrompts === 0 && !isAlive) {
        for (const pending of tracked.pendingPermissions.values()) {
          pending.resolve({ outcome: { outcome: 'cancelled' } })
        }
        tracked.pendingPermissions.clear()
      }
      if (
        tracked.activePrompts === 0 &&
        tracked.pendingPermissions.size === 0 &&
        (tracked.state === 'running' || (tracked.state === 'requires_action' && !isAlive))
      ) {
        tracked.state = 'idle'
      }
      if (this.trackedSessions.has(params.sessionId)) {
        this.flushSessionNow(tracked)
      }
    }
  }

  async setConfigOption(params: {
    readonly sessionId: string
    readonly configId: string
    readonly value: string
  }): Promise<readonly AcpConfigOption[]> {
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${params.sessionId}`)
    }
    if (tracked.archived) {
      throw new AcpServiceError(
        409,
        'SESSION_ARCHIVED',
        '该会话已归档，请先恢复后再修改配置',
      )
    }
    const managed = this.supervisor.getSession(params.sessionId)
    if (managed) {
      const updated = await managed.client.setConfigOption(managed.sessionId, params.configId, params.value)
      if (updated.length > 0) {
        tracked.configOptions = updated
      }
    } else {
      const hasExisting = tracked.configOptions.some((o) => o.id === params.configId)
      tracked.configOptions = hasExisting
        ? tracked.configOptions.map((o) =>
            o.id === params.configId ? { ...o, currentValue: params.value } : o,
          )
        : [
            ...tracked.configOptions,
            {
              id: params.configId,
              name: params.configId,
              type: 'select',
              currentValue: params.value,
              options: [{ value: params.value, name: params.value }],
            },
          ]
    }
    this.syncDerivedConfigMeta(tracked)
    tracked.lastActivityMs = this.now()
    this.flushSessionNow(tracked)
    return tracked.configOptions
  }

  cancelSession(sessionId: string): void {
    const managed = this.supervisor.getSession(sessionId)
    if (!managed) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${sessionId}`)
    }
    managed.client.cancelSession(managed.sessionId)
  }

  respondPermission(params: {
    readonly sessionId: string
    readonly requestId: string
    readonly optionId?: string
    readonly cancel?: boolean
  }): void {
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${params.sessionId}`)
    }
    const pending = tracked.pendingPermissions.get(params.requestId)
    if (!pending) {
      throw new JsonRpcError(-32602, `Unknown permission request: ${params.requestId}`)
    }
    tracked.pendingPermissions.delete(params.requestId)
    if (tracked.pendingPermissions.size === 0 && tracked.state === 'requires_action') {
      const managed = this.supervisor.getSession(params.sessionId)
      const isPromptActive = tracked.activePrompts > 0 || managed?.running === true
      tracked.state = isPromptActive ? 'running' : 'idle'
    }
    tracked.lastActivityMs = this.now()
    const response: AcpPermissionResponse =
      params.cancel || !params.optionId
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: params.optionId } }
    pending.resolve(response)
  }

  async archiveSession(
    sessionId: string,
    opts?: { readonly force?: boolean },
  ): Promise<{ readonly ok: true; readonly session: AcpSessionSummary }> {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new AcpServiceError(404, 'SESSION_NOT_FOUND', `Unknown ACP session: ${sessionId}`)
    }
    const isBusy =
      tracked.state === 'running' ||
      tracked.activePrompts > 0 ||
      tracked.pendingPermissions.size > 0
    if (isBusy && !opts?.force) {
      throw new AcpServiceError(
        409,
        'SESSION_BUSY',
        '会话正在运行，请先停止或勾选强制归档',
      )
    }
    for (const pending of tracked.pendingPermissions.values()) {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }
    tracked.pendingPermissions.clear()
    try {
      await this.supervisor.closeSession(sessionId)
    } catch {
      // Best-effort: release OS cwd handles even if subprocess already exited.
    }
    tracked.archived = true
    tracked.archivedAtMs = this.now()
    tracked.state = 'idle'
    tracked.activePrompts = 0
    this.flushSessionNow(tracked)
    return { ok: true, session: this.toSessionSummary(tracked) }
  }

  async restoreSession(
    sessionId: string,
  ): Promise<{ readonly ok: true; readonly session: AcpSessionSummary }> {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new AcpServiceError(404, 'SESSION_NOT_FOUND', `Unknown ACP session: ${sessionId}`)
    }
    if (!(await isExistingDir(tracked.cwd))) {
      throw new AcpServiceError(
        409,
        'CWD_MISSING',
        '该会话所在目录或 Worktree 已不存在，无法恢复，仅支持只读回看',
      )
    }
    tracked.archived = false
    tracked.archivedAtMs = undefined
    tracked.state = 'idle'
    this.flushSessionNow(tracked)
    return { ok: true, session: this.toSessionSummary(tracked) }
  }

  async deleteSession(
    sessionId: string,
    opts?: { readonly force?: boolean },
  ): Promise<{ readonly ok: true }> {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      try {
        await this.supervisor.closeSession(sessionId)
      } catch {
        // Idempotent delete.
      }
      await this.removePersistedSessionFile(sessionId)
      return { ok: true }
    }
    const isBusy =
      tracked.state === 'running' ||
      tracked.activePrompts > 0 ||
      tracked.pendingPermissions.size > 0
    if (isBusy && !opts?.force) {
      throw new AcpServiceError(
        409,
        'SESSION_BUSY',
        '会话正在运行，请先停止或勾选强制删除',
      )
    }
    for (const pending of tracked.pendingPermissions.values()) {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }
    tracked.pendingPermissions.clear()
    tracked.state = 'idle'
    tracked.activePrompts = 0
    this.clearPendingFlush(sessionId)
    this.trackedSessions.delete(sessionId)
    try {
      await this.supervisor.closeSession(sessionId)
    } catch {
      // Idempotent delete: ignore already-dead subprocesses.
    }
    await this.removePersistedSessionFile(sessionId)
    return { ok: true }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.deleteSession(sessionId, { force: true })
  }

  async dispose(): Promise<void> {
    if (this.idleTimer) clearInterval(this.idleTimer)
    for (const timer of this.flushTimers.values()) {
      clearTimeout(timer)
    }
    this.flushTimers.clear()
    for (const sessionId of [...this.dirtySessions]) {
      const tracked = this.trackedSessions.get(sessionId)
      if (tracked) {
        try {
          this.flushSessionNow(tracked)
        } catch {
          // Best-effort flush on shutdown.
        }
      }
    }
    this.dirtySessions.clear()
    for (const tracked of this.trackedSessions.values()) {
      for (const pending of tracked.pendingPermissions.values()) {
        pending.resolve({ outcome: { outcome: 'cancelled' } })
      }
      tracked.pendingPermissions.clear()
    }
    this.trackedSessions.clear()
    await this.supervisor.dispose()
  }

  private async ensureSessionLive(tracked: TrackedSession): Promise<void> {
    if (this.supervisor.getSession(tracked.sessionId)) return
    const existing = this.respawningSessions.get(tracked.sessionId)
    if (existing) {
      await existing
      return
    }
    const task = (async () => {
      if (this.supervisor.getSession(tracked.sessionId)) return
      if (!(await isExistingDir(tracked.cwd))) {
        throw new AcpServiceError(
          409,
          'CWD_MISSING',
          '该会话所在目录或 Worktree 已不存在，无法继续对话',
        )
      }
      const driver = this.getDriver(tracked.driverId)
      if (!driver) {
        throw new JsonRpcError(-32602, `Unknown ACP engine driver: ${tracked.driverId}`)
      }
      const commandOverride = this.config.engines[driver.id]?.commandOverride
      const preferredProtocolVersion =
        tracked.protocolVersion ?? this.engineCache.get(driver.id)?.capabilities?.protocolVersion
      const env = await this.getRuntimeEnv()

      const { session, created } = await this.supervisor.resumeSession(tracked.sessionId, driver, {
        cwd: tracked.cwd,
        driverSessionId: tracked.driverSessionId,
        commandOverride,
        env,
        preferredProtocolVersion,
      })

      const cache = this.ensureCache(driver.id)
      cache.capabilities = session.capabilities
      cache.authMethods = session.authMethods
      if (created.tier) cache.tier = created.tier
      cache.status = 'ready'

      tracked.driverName = driver.displayName
      tracked.driverSessionId = created.sessionId
      tracked.protocolVersion = session.capabilities.protocolVersion
      tracked.capabilities = session.capabilities
      if (created.configOptions.length > 0) {
        tracked.configOptions = created.configOptions
        this.syncDerivedConfigMeta(tracked)
      }
      if (created.availableCommands.length > 0) {
        tracked.availableCommands = created.availableCommands
      }
      if (created.tier) {
        tracked.tier = created.tier
      }
      this.flushSessionNow(tracked)
    })()

    this.respawningSessions.set(tracked.sessionId, task)
    try {
      await task
    } finally {
      this.respawningSessions.delete(tracked.sessionId)
    }
  }

  private appendTrackedEvent(
    tracked: TrackedSession,
    event: NormalizedSessionEvent,
    ts = this.now(),
  ): void {
    tracked.lastActivityMs = ts
    tracked.events.push({ seq: tracked.nextSeq, timestamp: ts, event })
    tracked.nextSeq += 1
    if (tracked.events.length > MAX_BUFFERED_EVENTS_PER_SESSION) {
      tracked.events.splice(0, tracked.events.length - MAX_BUFFERED_EVENTS_PER_SESSION)
    }
  }

  private handleSessionEvent(sessionKey: string, event: NormalizedSessionEvent): void {
    const tracked = this.trackedSessions.get(sessionKey)
    if (!tracked) return
    const ts = this.now()
    let flushImmediately = false

    switch (event.kind) {
      case 'state_update':
        tracked.state = event.state
        if (event.state === 'idle') flushImmediately = true
        break
      case 'config_options':
        tracked.configOptions = event.options
        this.syncDerivedConfigMeta(tracked)
        flushImmediately = true
        break
      case 'available_commands':
        tracked.availableCommands = event.commands
        break
      case 'usage':
        tracked.usage = { ...tracked.usage, ...event.usage }
        break
      case 'session_info':
        if (event.title) {
          tracked.title = event.title
          flushImmediately = true
        }
        break
      case 'quota_update': {
        const cache = this.ensureCache(tracked.driverId)
        cache.quota = event.snapshot
        break
      }
      case 'ineligible_detected': {
        const cache = this.ensureCache(tracked.driverId)
        cache.status = 'ineligible'
        cache.reason = event.reason
        cache.verificationUrl = event.verificationUrl
        break
      }
    }

    this.appendTrackedEvent(tracked, event, ts)
    if (flushImmediately) {
      this.flushSessionNow(tracked)
    } else {
      this.scheduleSessionFlush(sessionKey)
    }
  }

  private handlePermissionRequest(
    sessionKey: string,
    req: AcpPermissionRequest,
  ): Promise<AcpPermissionResponse> {
    const tracked = this.trackedSessions.get(sessionKey)
    if (!tracked) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    }
    const requestId = randomUUID()
    const view: AcpPendingPermissionView = {
      requestId,
      sessionId: sessionKey,
      ...(req.toolCallId ? { toolCallId: req.toolCallId } : {}),
      ...(req.title ? { title: req.title } : {}),
      options: req.options,
      createdAtMs: this.now(),
    }
    tracked.state = 'requires_action'
    return new Promise<AcpPermissionResponse>((resolve) => {
      tracked.pendingPermissions.set(requestId, { view, resolve })
    })
  }

  private async probeBinary(driver: AcpEngineDriver, commandOverride?: string): Promise<boolean> {
    const cmd = commandOverride?.trim() || driver.command
    const cache = this.ensureCache(driver.id)
    const env = await this.getRuntimeEnv()

    const locateCmd = process.platform === 'win32' ? 'where' : 'which'
    const isExplicitPath = cmd.includes('/') || cmd.includes('\\')
    if (isExplicitPath) {
      if (!existsSync(cmd)) {
        cache.status = 'not_installed'
        cache.commandPath = undefined
        return false
      }
      cache.commandPath = cmd
    } else {
      const located = await this.execCommand(locateCmd, [cmd], 5_000, env)
      const firstLine = located.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      if (!located.ok || !firstLine) {
        cache.status = 'not_installed'
        cache.commandPath = undefined
        return false
      }
      cache.commandPath = firstLine
    }

    const verRes = await this.execCommand(cmd, ['--version'], 5_000, env)
    const version = extractVersionString(verRes.stdout, verRes.stderr)
    if (version) {
      cache.version = version
      cache.versionWarning = checkRecommendedVersion(version, driver.minRecommendedVersion)
    }
    if (cache.status === 'not_installed') {
      cache.status = this.config.engines[driver.id]?.enabled ? 'ready' : 'installed'
    }
    return true
  }

  private async runCliModelsProbe(
    driver: AcpEngineDriver,
    commandOverride?: string,
  ): Promise<readonly AcpModelCatalogItem[]> {
    if (!driver.modelsProbeCommand || !driver.parseModelsProbeOutput) return []
    const [baseCmd, ...restArgs] = driver.modelsProbeCommand
    const cmd = commandOverride?.trim() || baseCmd || driver.command
    const env = await this.getRuntimeEnv()
    const res = await this.execCommand(cmd, restArgs, DEFAULT_PROBE_TIMEOUT_MS, env)
    if (!res.ok && !res.stdout.trim()) return []
    try {
      return driver.parseModelsProbeOutput(res.stdout, res.stderr)
    } catch {
      return []
    }
  }

  private async runCliQuotaProbe(
    driver: AcpEngineDriver,
    commandOverride?: string,
  ): Promise<QuotaProbeResult> {
    if (!driver.quotaProbeCommand || !driver.parseQuotaProbeOutput) {
      return { kind: 'unavailable', reason: 'No CLI quota probe configured' }
    }
    const [baseCmd, ...restArgs] = driver.quotaProbeCommand
    const cmd = commandOverride?.trim() || baseCmd || driver.command
    const env = await this.getRuntimeEnv()
    const res = await this.execCommand(cmd, restArgs, DEFAULT_PROBE_TIMEOUT_MS, env)
    return driver.parseQuotaProbeOutput(res.stdout, res.stderr, this.now())
  }

  private ensureCache(driverId: string): EngineRuntimeCache {
    let cache = this.engineCache.get(driverId)
    if (!cache) {
      const enabled = this.config.engines[driverId]?.enabled === true
      cache = { status: enabled ? 'installed' : 'not_installed' }
      this.engineCache.set(driverId, cache)
    }
    return cache
  }

  private buildEngineSummary(driver: AcpEngineDriver, commandOverride?: string): AcpEngineSummary {
    const stored = this.config.engines[driver.id]
    const cache = this.engineCache.get(driver.id)
    const override = commandOverride ?? stored?.commandOverride
    const enabled = stored?.enabled === true
    const status: AcpEngineStatus = cache?.status ?? (enabled ? 'installed' : 'not_installed')

    return {
      id: driver.id,
      displayName: driver.displayName,
      builtin: Boolean(BUILTIN_ACP_DRIVERS[driver.id]),
      enabled,
      command: driver.command,
      ...(override ? { commandOverride: override } : {}),
      args: driver.args,
      status,
      ...(cache?.commandPath ? { commandPath: cache.commandPath } : {}),
      ...(cache?.version ? { version: cache.version } : {}),
      ...(cache?.versionWarning ? { versionWarning: cache.versionWarning } : {}),
      ...(driver.minRecommendedVersion ? { minRecommendedVersion: driver.minRecommendedVersion } : {}),
      ...(driver.installDocsUrl ? { installDocsUrl: driver.installDocsUrl } : {}),
      ...(driver.installCommandHint ? { installCommandHint: driver.installCommandHint } : {}),
      ...(cache?.capabilities ? { capabilities: cache.capabilities } : {}),
      ...(cache?.authMethods ? { authMethods: cache.authMethods } : {}),
      ...(cache?.models ? { models: cache.models } : {}),
      ...(cache?.tier ? { tier: cache.tier } : {}),
      ...(cache?.quota ? { quota: cache.quota } : {}),
      ...(cache?.reason ? { reason: cache.reason } : {}),
      ...(cache?.verificationUrl ? { verificationUrl: cache.verificationUrl } : {}),
    }
  }

  private syncDerivedConfigMeta(tracked: TrackedSession): void {
    const meta = deriveConfigMetadata(tracked.configOptions)
    if (meta.model) tracked.model = meta.model
    if (meta.mode) tracked.mode = meta.mode
    if (meta.thoughtLevel) tracked.thoughtLevel = meta.thoughtLevel
  }

  private toSessionSummary(tracked: TrackedSession): AcpSessionSummary {
    return {
      sessionId: tracked.sessionId,
      driverId: tracked.driverId,
      driverName: tracked.driverName,
      cwd: tracked.cwd,
      ...(tracked.title ? { title: tracked.title } : {}),
      state: tracked.state,
      createdAtMs: tracked.createdAtMs,
      lastActivityMs: tracked.lastActivityMs,
      archived: tracked.archived,
      ...(tracked.archivedAtMs !== undefined ? { archivedAtMs: tracked.archivedAtMs } : {}),
      cwdExists: isExistingDirSync(tracked.cwd),
      ...(tracked.model ? { model: tracked.model } : {}),
      ...(tracked.mode ? { mode: tracked.mode } : {}),
      ...(tracked.thoughtLevel ? { thoughtLevel: tracked.thoughtLevel } : {}),
      ...(tracked.isWorktree !== undefined ? { isWorktree: tracked.isWorktree } : {}),
      ...(tracked.mainRepoRoot ? { mainRepoRoot: tracked.mainRepoRoot } : {}),
      ...(tracked.branch ? { branch: tracked.branch } : {}),
      configOptions: tracked.configOptions,
      availableCommands: tracked.availableCommands,
      ...(tracked.tier ? { tier: tracked.tier } : {}),
      ...(tracked.usage ? { usage: tracked.usage } : {}),
      ...(tracked.lastTelemetry ? { lastTelemetry: tracked.lastTelemetry } : {}),
      pendingPermissions: [...tracked.pendingPermissions.values()].map((p) => p.view),
      lastSeq: tracked.nextSeq - 1,
    }
  }

  private sessionFilePath(sessionId: string): string {
    return join(this.sessionsDir, `${toSafeSessionKey(sessionId)}.json`)
  }

  private toPersistedSessionFile(tracked: TrackedSession): PersistedAcpSessionFile {
    const boundedEvents =
      tracked.events.length > MAX_BUFFERED_EVENTS_PER_SESSION
        ? tracked.events.slice(tracked.events.length - MAX_BUFFERED_EVENTS_PER_SESSION)
        : [...tracked.events]
    return {
      version: 1,
      sessionId: tracked.sessionId,
      driverId: tracked.driverId,
      driverName: tracked.driverName,
      cwd: tracked.cwd,
      ...(tracked.title ? { title: tracked.title } : {}),
      createdAtMs: tracked.createdAtMs,
      lastActivityMs: tracked.lastActivityMs,
      archived: tracked.archived,
      ...(tracked.archivedAtMs !== undefined ? { archivedAtMs: tracked.archivedAtMs } : {}),
      ...(tracked.driverSessionId ? { driverSessionId: tracked.driverSessionId } : {}),
      ...(tracked.model ? { model: tracked.model } : {}),
      ...(tracked.mode ? { mode: tracked.mode } : {}),
      ...(tracked.thoughtLevel ? { thoughtLevel: tracked.thoughtLevel } : {}),
      ...(tracked.protocolVersion ? { protocolVersion: tracked.protocolVersion } : {}),
      ...(tracked.capabilities ? { capabilities: tracked.capabilities } : {}),
      configOptions: tracked.configOptions,
      availableCommands: tracked.availableCommands,
      ...(tracked.tier ? { tier: tracked.tier } : {}),
      ...(tracked.usage ? { usage: tracked.usage } : {}),
      ...(tracked.lastTelemetry ? { lastTelemetry: tracked.lastTelemetry } : {}),
      ...(tracked.isWorktree !== undefined ? { isWorktree: tracked.isWorktree } : {}),
      ...(tracked.mainRepoRoot ? { mainRepoRoot: tracked.mainRepoRoot } : {}),
      ...(tracked.branch ? { branch: tracked.branch } : {}),
      nextSeq: tracked.nextSeq,
      events: boundedEvents,
    }
  }

  private clearPendingFlush(sessionId: string): void {
    const existing = this.flushTimers.get(sessionId)
    if (existing) {
      clearTimeout(existing)
      this.flushTimers.delete(sessionId)
    }
    this.dirtySessions.delete(sessionId)
  }

  private scheduleSessionFlush(sessionId: string): void {
    this.dirtySessions.add(sessionId)
    if (this.flushTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.flushTimers.delete(sessionId)
      const tracked = this.trackedSessions.get(sessionId)
      if (!tracked || !this.dirtySessions.has(sessionId)) return
      try {
        this.flushSessionNow(tracked)
      } catch (err) {
        console.warn(`[metis-acp] failed to flush session ${sessionId}:`, err)
      }
    }, SESSION_FLUSH_DEBOUNCE_MS)
    timer.unref?.()
    this.flushTimers.set(sessionId, timer)
  }

  private flushSessionNow(tracked: TrackedSession): void {
    this.clearPendingFlush(tracked.sessionId)
    writeJsonFileAtomicSync(
      this.sessionFilePath(tracked.sessionId),
      this.toPersistedSessionFile(tracked),
    )
  }

  private async removePersistedSessionFile(sessionId: string): Promise<void> {
    this.clearPendingFlush(sessionId)
    try {
      await unlink(this.sessionFilePath(sessionId))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[metis-acp] failed to remove persisted session ${sessionId}:`, err)
      }
    }
  }

  private loadPersistedSessions(): void {
    if (!existsSync(this.sessionsDir)) return
    let entries: string[]
    try {
      entries = readdirSync(this.sessionsDir)
    } catch (err) {
      console.warn(`[metis-acp] failed to read sessions directory ${this.sessionsDir}:`, err)
      return
    }
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      const fullPath = join(this.sessionsDir, entry)
      try {
        const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as unknown
        if (!isRec(raw)) {
          console.warn(`[metis-acp] skipping invalid persisted session file: ${entry}`)
          continue
        }
        const sessionId = optStr(raw.sessionId)
        const driverId = optStr(raw.driverId)
        const cwd = optStr(raw.cwd)
        if (!sessionId || !driverId || !cwd) {
          console.warn(`[metis-acp] skipping incomplete persisted session file: ${entry}`)
          continue
        }
        const createdAtMs =
          typeof raw.createdAtMs === 'number' && Number.isFinite(raw.createdAtMs)
            ? raw.createdAtMs
            : this.now()
        const lastActivityMs =
          typeof raw.lastActivityMs === 'number' && Number.isFinite(raw.lastActivityMs)
            ? raw.lastActivityMs
            : createdAtMs
        const rawEvents = Array.isArray(raw.events) ? raw.events : []
        const events: AcpSessionEventEnvelope[] = []
        let maxSeq = 0
        for (const item of rawEvents) {
          if (
            isRec(item) &&
            typeof item.seq === 'number' &&
            Number.isFinite(item.seq) &&
            typeof item.timestamp === 'number' &&
            Number.isFinite(item.timestamp) &&
            isRec(item.event) &&
            typeof item.event.kind === 'string'
          ) {
            events.push({
              seq: item.seq,
              timestamp: item.timestamp,
              event: item.event as unknown as NormalizedSessionEvent,
            })
            if (item.seq > maxSeq) maxSeq = item.seq
          }
        }
        if (events.length > MAX_BUFFERED_EVENTS_PER_SESSION) {
          events.splice(0, events.length - MAX_BUFFERED_EVENTS_PER_SESSION)
        }
        const parsedNextSeq =
          typeof raw.nextSeq === 'number' && Number.isFinite(raw.nextSeq) ? raw.nextSeq : 1
        const nextSeq = Math.max(parsedNextSeq, maxSeq + 1, 1)
        const configOptions = Array.isArray(raw.configOptions)
          ? (raw.configOptions as AcpConfigOption[])
          : []
        const availableCommands = Array.isArray(raw.availableCommands)
          ? (raw.availableCommands as AcpSlashCommand[])
          : []
        const derived = deriveConfigMetadata(configOptions)
        const model = optStr(raw.model) ?? derived.model
        const mode = optStr(raw.mode) ?? derived.mode
        const thoughtLevel = optStr(raw.thoughtLevel) ?? derived.thoughtLevel
        const protocolVersion: AcpProtocolVersion | undefined =
          raw.protocolVersion === 1 || raw.protocolVersion === 2 ? raw.protocolVersion : undefined
        const driverName =
          optStr(raw.driverName) ?? this.getDriver(driverId)?.displayName ?? driverId

        const tracked: TrackedSession = {
          sessionId,
          driverId,
          driverName,
          cwd,
          ...(optStr(raw.title) ? { title: optStr(raw.title) } : {}),
          state: 'idle',
          createdAtMs,
          lastActivityMs,
          archived: raw.archived === true,
          ...(typeof raw.archivedAtMs === 'number' && Number.isFinite(raw.archivedAtMs)
            ? { archivedAtMs: raw.archivedAtMs }
            : {}),
          ...(optStr(raw.driverSessionId) ? { driverSessionId: optStr(raw.driverSessionId) } : {}),
          ...(model ? { model } : {}),
          ...(mode ? { mode } : {}),
          ...(thoughtLevel ? { thoughtLevel } : {}),
          ...(protocolVersion ? { protocolVersion } : {}),
          ...(isRec(raw.capabilities)
            ? { capabilities: raw.capabilities as unknown as AcpAgentCapabilities }
            : {}),
          ...(typeof raw.isWorktree === 'boolean' ? { isWorktree: raw.isWorktree } : {}),
          ...(optStr(raw.mainRepoRoot) ? { mainRepoRoot: optStr(raw.mainRepoRoot) } : {}),
          ...(optStr(raw.branch) ? { branch: optStr(raw.branch) } : {}),
          configOptions,
          availableCommands,
          ...(isRec(raw.tier) ? { tier: raw.tier as unknown as AcpTierInfo } : {}),
          ...(isRec(raw.usage) ? { usage: raw.usage as unknown as AcpUsageSnapshot } : {}),
          ...(isRec(raw.lastTelemetry)
            ? { lastTelemetry: raw.lastTelemetry as unknown as AcpTurnTelemetry }
            : {}),
          events,
          nextSeq,
          activePrompts: 0,
          pendingPermissions: new Map(),
        }
        this.trackedSessions.set(sessionId, tracked)
      } catch (err) {
        console.warn(`[metis-acp] skipping corrupt persisted session file ${entry}:`, err)
      }
    }
  }

  private loadConfig(): AcpEnginesConfigFile {
    if (!existsSync(this.configFile)) return emptyConfig()
    try {
      const parsed = JSON.parse(readFileSync(this.configFile, 'utf8')) as unknown
      if (!isRec(parsed)) return emptyConfig()
      const engines: Record<string, StoredEngineEntry> = {}
      if (isRec(parsed.engines)) {
        for (const [id, entry] of Object.entries(parsed.engines)) {
          if (!isRec(entry)) continue
          const override = optStr(entry.commandOverride)
          engines[id] = {
            enabled: entry.enabled === true,
            ...(override ? { commandOverride: override } : {}),
          }
        }
      }
      const customDrivers: StoredCustomDriver[] = []
      if (Array.isArray(parsed.customDrivers)) {
        for (const d of parsed.customDrivers) {
          if (!isRec(d)) continue
          const id = optStr(d.id)
          const command = optStr(d.command)
          if (!id || !command) continue
          customDrivers.push({
            id,
            displayName: optStr(d.displayName) ?? id,
            command,
            args: Array.isArray(d.args) ? d.args.filter((a): a is string => typeof a === 'string') : [],
            ...(typeof d.maxMcpSchemaBytes === 'number' ? { maxMcpSchemaBytes: d.maxMcpSchemaBytes } : {}),
          })
        }
      }
      return { version: 1, engines, customDrivers }
    } catch {
      return emptyConfig()
    }
  }

  private saveEngineEntry(driverId: string, entry: StoredEngineEntry): void {
    this.config = {
      ...this.config,
      engines: {
        ...this.config.engines,
        [driverId]: entry,
      },
    }
    this.persistConfig()
  }

  private persistConfig(): void {
    mkdirSync(dirname(this.configFile), { recursive: true })
    writeFileSync(this.configFile, JSON.stringify(this.config, null, 2) + '\n', 'utf8')
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const text = await request.text()
    if (!text.trim()) return {}
    const parsed = JSON.parse(text) as unknown
    return isRec(parsed) ? parsed : {}
  } catch {
    throw new JsonRpcError(-32700, 'Invalid JSON request body')
  }
}

export function createAcpFetchHandler(
  service: MetisAcpService,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const pathname = url.pathname.replace(/\/+$/, '')
    const method = request.method.toUpperCase()

    try {
      if (pathname === ACP_ROUTES.engines && method === 'GET') {
        const probe = url.searchParams.get('probe') === '1' || url.searchParams.get('probe') === 'true'
        const engines = await service.listEngines({ probe })
        return jsonResponse({ engines, hasEnabled: service.hasEnabledEngines() })
      }

      if (pathname === ACP_ROUTES.engineConnect && method === 'POST') {
        const body = await readJsonBody(request)
        const driverId = optStr(body.driverId)
        if (!driverId) return jsonResponse({ error: 'missing_driver_id' }, 400)
        const engine = await service.connectEngine(driverId, {
          commandOverride: typeof body.commandOverride === 'string' ? body.commandOverride : undefined,
        })
        return jsonResponse({ engine })
      }

      if (pathname === ACP_ROUTES.engineDisconnect && method === 'POST') {
        const body = await readJsonBody(request)
        const driverId = optStr(body.driverId)
        if (!driverId) return jsonResponse({ error: 'missing_driver_id' }, 400)
        await service.disconnectEngine(driverId)
        return jsonResponse({ ok: true })
      }

      if (pathname === ACP_ROUTES.engineCustom && method === 'POST') {
        const body = await readJsonBody(request)
        if (body.action === 'delete') {
          const driverId = optStr(body.driverId) ?? optStr(body.id)
          if (!driverId) return jsonResponse({ error: 'missing_driver_id' }, 400)
          await service.deleteCustomDriver(driverId)
          return jsonResponse({ ok: true })
        }
        const id = optStr(body.id)
        const command = optStr(body.command)
        if (!id || !command) return jsonResponse({ error: 'missing_custom_driver_fields' }, 400)
        const args = Array.isArray(body.args)
          ? body.args.filter((a): a is string => typeof a === 'string')
          : typeof body.args === 'string'
            ? body.args.split(/\s+/).filter(Boolean)
            : []
        const engine = service.saveCustomDriver({
          id,
          displayName: optStr(body.displayName) ?? id,
          command,
          args,
        })
        return jsonResponse({ engine })
      }

      if (pathname === ACP_ROUTES.quota && method === 'GET') {
        const driverId = optStr(url.searchParams.get('driverId'))
        const quotas = await service.refreshQuota(driverId)
        return jsonResponse({ quotas })
      }

      if (pathname === ACP_ROUTES.sessions && method === 'GET') {
        return jsonResponse({ sessions: service.listSessions() })
      }

      if (pathname === ACP_ROUTES.sessions && method === 'POST') {
        const body = await readJsonBody(request)
        const driverId = optStr(body.driverId)
        const cwd = optStr(body.cwd)
        if (!driverId || !cwd) return jsonResponse({ error: 'missing_driver_or_cwd' }, 400)
        const additionalDirectories = Array.isArray(body.additionalDirectories)
          ? body.additionalDirectories.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
          : undefined
        const mcpServers = Array.isArray(body.mcpServers) ? (body.mcpServers as AcpMcpServerSpec[]) : undefined
        const session = await service.createSession({
          driverId,
          cwd,
          additionalDirectories,
          mcpServers,
          title: optStr(body.title),
          isWorktree: typeof body.isWorktree === 'boolean' ? body.isWorktree : undefined,
          mainRepoRoot: optStr(body.mainRepoRoot),
          branch: optStr(body.branch),
        })
        return jsonResponse({ session })
      }

      if (pathname === ACP_ROUTES.sessionEvents && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        if (!sessionId) return jsonResponse({ error: 'missing_session_id' }, 400)
        const rawSince = url.searchParams.get('sinceSeq')
        const sinceSeq = rawSince ? Number(rawSince) : 0
        const data = service.getSessionEvents(sessionId, Number.isFinite(sinceSeq) ? sinceSeq : 0)
        return jsonResponse(data)
      }

      if (pathname === ACP_ROUTES.sessionPrompt && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ error: 'missing_session_id' }, 400)
        const promptParams = {
          sessionId,
          text: typeof body.text === 'string' ? body.text : undefined,
          blocks: Array.isArray(body.blocks) ? (body.blocks as AcpPromptBlock[]) : undefined,
          idempotencyKey: optStr(body.idempotencyKey),
        }
        if (body.async === true) {
          return jsonResponse(service.startPromptAsync(promptParams))
        }
        const result = await service.sendPrompt(promptParams)
        return jsonResponse(result)
      }

      if (pathname === ACP_ROUTES.sessionConfig && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        const configId = optStr(body.configId)
        const value = optStr(body.value)
        if (!sessionId || !configId || !value) return jsonResponse({ error: 'missing_config_fields' }, 400)
        const configOptions = await service.setConfigOption({ sessionId, configId, value })
        return jsonResponse({ configOptions })
      }

      if (pathname === ACP_ROUTES.sessionCancel && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ error: 'missing_session_id' }, 400)
        service.cancelSession(sessionId)
        return jsonResponse({ ok: true })
      }

      if (pathname === ACP_ROUTES.sessionPermission && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        const requestId = optStr(body.requestId)
        if (!sessionId || !requestId) return jsonResponse({ error: 'missing_permission_fields' }, 400)
        service.respondPermission({
          sessionId,
          requestId,
          optionId: optStr(body.optionId),
          cancel: body.cancel === true,
        })
        return jsonResponse({ ok: true })
      }

      if (pathname === ACP_ROUTES.sessionClose && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ error: 'missing_session_id' }, 400)
        await service.closeSession(sessionId)
        return jsonResponse({ ok: true })
      }

      if (pathname === ACP_ROUTES.sessionArchive && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ ok: false, code: 'INVALID_REQUEST', error: 'missing_session_id' }, 400)
        const result = await service.archiveSession(sessionId, {
          force: body.force === true,
        })
        return jsonResponse(result)
      }

      if (pathname === ACP_ROUTES.sessionRestore && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ ok: false, code: 'INVALID_REQUEST', error: 'missing_session_id' }, 400)
        const result = await service.restoreSession(sessionId)
        return jsonResponse(result)
      }

      if (pathname === ACP_ROUTES.sessionDelete && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ ok: false, code: 'INVALID_REQUEST', error: 'missing_session_id' }, 400)
        const result = await service.deleteSession(sessionId, {
          force: body.force === true,
        })
        return jsonResponse(result)
      }

      return jsonResponse({ error: 'not_found' }, 404)
    } catch (err) {
      if (err instanceof AcpServiceError) {
        return jsonResponse({ ok: false, code: err.code, error: err.message }, err.status)
      }
      if (err instanceof JsonRpcError) {
        const status = err.code === -32000 ? 401 : err.code === -32002 ? 404 : err.code === -32602 ? 400 : 500
        return jsonResponse({ error: err.message, code: err.code, ...(err.data !== undefined ? { data: err.data } : {}) }, status)
      }
      const message = err instanceof Error ? err.message : String(err)
      return jsonResponse({ error: message }, 500)
    }
  }
}
