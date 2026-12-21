import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import {
  parseHostMcpTransport,
  type HostMcpServerSummary,
  type HostMcpTransport,
} from '@metis/protocol'
import type { AcpMcpServerSpec } from '@metis/acp-runtime'
import {
  getWorkMcpToolDefinitions,
  getWorkMcpToolsByteSize,
  type WorkId,
  type WorkMcpRole,
} from '@metis/work-core'

// ---------------------------------------------------------------------------
// Structural DSH host context contracts (ADR 0002: zero @deepseek-ai/dsh* imports)
// ---------------------------------------------------------------------------

export interface DshMcpManagerVolatileLike<T> {
  get?(): T
}

export type DshMcpKeyValueMapOrPairsLike =
  | Readonly<Record<string, string>>
  | ReadonlyArray<{ readonly name: string; readonly value: string }>

export interface DshMcpManagerServerEntryLike {
  readonly transport?: string
  readonly type?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: DshMcpKeyValueMapOrPairsLike
  readonly cwd?: string
  readonly url?: string
  readonly headers?: DshMcpKeyValueMapOrPairsLike
  readonly enabled?: boolean
  readonly estimatedSchemaBytes?: number
  readonly schemaBytes?: number
  readonly tools?: readonly unknown[]
}

export type DshMcpManagerStatusLike =
  | string
  | {
      readonly state?: string
      readonly status?: string
      readonly toolCount?: number
      readonly toolsCount?: number
      readonly tools?: readonly unknown[]
      readonly estimatedSchemaBytes?: number
      readonly schemaBytes?: number
      readonly lastError?: string
      readonly errorMessage?: string
      readonly error?: string
      readonly reason?: string
      readonly result?: { readonly cleanupError?: string }
    }

export interface DshMcpManagerViewLike {
  readonly name: string
  readonly configured?: boolean
  readonly enabled?: boolean
  readonly transport?: string
  readonly type?: string
  readonly status?: DshMcpManagerStatusLike
  readonly toolCount?: number
  readonly toolsCount?: number
  readonly tools?: readonly unknown[]
  readonly estimatedSchemaBytes?: number
  readonly schemaBytes?: number
  readonly errorMessage?: string
}

export interface DshMcpManagerLike {
  readonly config?: {
    readonly servers?:
      | Readonly<Record<string, DshMcpManagerServerEntryLike>>
      | DshMcpManagerVolatileLike<Readonly<Record<string, DshMcpManagerServerEntryLike>>>
  }
  list?(): readonly DshMcpManagerViewLike[] | Promise<readonly DshMcpManagerViewLike[]>
  getTools?(serverName: string): readonly unknown[] | Promise<readonly unknown[]>
  listTools?(serverName: string): readonly unknown[] | Promise<readonly unknown[]>
  getServerConfig?(
    serverName: string,
  ):
    | DshMcpManagerServerEntryLike
    | undefined
    | Promise<DshMcpManagerServerEntryLike | undefined>
  getServerConfigs?():
    | Readonly<Record<string, DshMcpManagerServerEntryLike>>
    | Promise<Readonly<Record<string, DshMcpManagerServerEntryLike>>>
  register?(
    name: string,
    entry: {
      readonly transport: 'stdio'
      readonly command: string
      readonly args?: readonly string[]
      readonly env?: Readonly<Record<string, string>>
      readonly cwd?: string
    },
  ): (() => void) | void
}

export interface DshSettingsNamespaceLike {
  readonly ns?: string
  readonly value?: unknown
}

export interface DshSettingsLike {
  describe?():
    | { readonly namespaces?: readonly DshSettingsNamespaceLike[] }
    | Promise<{ readonly namespaces?: readonly DshSettingsNamespaceLike[] }>
  get?(ns: string): unknown
}

export interface DshToolSchemaLike {
  readonly name?: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly parameters?: unknown
  readonly schema?: unknown
}

export interface DshToolsRegistryLike {
  schemas?(): readonly DshToolSchemaLike[]
  definitions?(): readonly DshToolSchemaLike[]
}

export interface HostMcpContextLike {
  readonly mcpManager?: DshMcpManagerLike
  readonly settings?: DshSettingsLike
  readonly tools?: DshToolsRegistryLike
  get?(serviceName: string): unknown
}

/**
 * Host-local MCP catalog & secret resolver.
 *
 * Security invariant:
 * - `listSanitizedServers()` returns strictly sanitized `HostMcpServerSummary`
 *   records with NO `env`, `headers`, `command`, `args`, `url`, or secrets.
 * - `resolveServerSpecs()` is invoked strictly inside host-side ACP session
 *   open/resume flows and NEVER serialized over HTTP responses.
 */
export interface HostMcpCatalogProvider {
  listSanitizedServers(): Promise<readonly HostMcpServerSummary[]>
  resolveServerSpecs(names: readonly string[]): Promise<readonly AcpMcpServerSpec[]>
}

export const EMPTY_HOST_MCP_CATALOG_PROVIDER: HostMcpCatalogProvider = {
  async listSanitizedServers(): Promise<readonly HostMcpServerSummary[]> {
    return []
  },
  async resolveServerSpecs(): Promise<readonly AcpMcpServerSpec[]> {
    return []
  },
}

export const METIS_WORK_MCP_SERVER_NAME = 'metis-work'

export interface HostBuiltinMcpServerSpec {
  readonly spec: AcpMcpServerSpec
  readonly toolsCount?: number
  readonly status?: string
  readonly enabled?: boolean
}

export interface CreateHostMcpCatalogProviderOptions {
  readonly builtinServers?: readonly HostBuiltinMcpServerSpec[]
}

export interface BuildWorkMcpServerSpecOptions {
  readonly metisHome: string
  readonly role?: WorkMcpRole
  readonly workId?: WorkId | string
  readonly maxBytes?: number
  readonly nodeExecPath?: string
  readonly entryScriptPath?: string
  readonly extraArgs?: readonly string[]
}

/**
 * Resolve the portable `@metis/work-core` stdio MCP entrypoint path.
 * Prefers the compiled `./mcp-stdio` export (`dist/mcp/stdio.js`), with a
 * source-tree fallback (`src/mcp/stdio.ts`) for unbuilt dev environments.
 */
export function resolveWorkMcpStdioEntryPath(): string {
  const req = createRequire(import.meta.url)
  try {
    return req.resolve('@metis/work-core/mcp-stdio')
  } catch {
    const pkgPath = req.resolve('@metis/work-core/package.json')
    const distPath = join(dirname(pkgPath), 'dist', 'mcp', 'stdio.js')
    if (existsSync(distPath)) return distPath
    return join(dirname(pkgPath), 'src', 'mcp', 'stdio.ts')
  }
}

const RESERVED_WORK_MCP_EXTRA_FLAGS: ReadonlySet<string> = new Set([
  '--role',
  '--data-dir',
  '--home',
  '--work',
  '--actor',
  '--max-bytes',
  '--',
])

function validateWorkMcpExtraArgs(extraArgs: readonly string[] | undefined): readonly string[] {
  if (!extraArgs || extraArgs.length === 0) return []
  const validated: string[] = []
  for (const rawArg of extraArgs) {
    if (typeof rawArg !== 'string' || rawArg.includes('\0')) {
      throw new Error('Invalid MCP extraArg: expected a non-NUL string')
    }
    const trimmed = rawArg.trim()
    if (trimmed === '--') {
      throw new Error(`Forbidden reserved MCP flag '${rawArg}' in extraArgs`)
    }
    const eqIdx = trimmed.indexOf('=')
    const flagName = (eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx)).toLowerCase()
    if (RESERVED_WORK_MCP_EXTRA_FLAGS.has(flagName)) {
      throw new Error(`Forbidden reserved MCP flag '${rawArg}' in extraArgs`)
    }
    validated.push(rawArg)
  }
  return validated
}

/**
 * Build a portable stdio `AcpMcpServerSpec` for the built-in `'metis-work'`
 * 4-verb Work OS MCP server with exact deterministic `estimatedSchemaBytes`.
 */
export function buildWorkMcpServerSpec(
  options: BuildWorkMcpServerSpecOptions,
): Extract<AcpMcpServerSpec, { readonly command: string }> {
  const validatedExtraArgs = validateWorkMcpExtraArgs(options.extraArgs)
  const entryPath = options.entryScriptPath ?? resolveWorkMcpStdioEntryPath()
  const isTypeScriptEntry = /\.(?:ts|mts|cts)$/i.test(entryPath)
  const dataDir = join(options.metisHome, 'work')
  // Place validated non-reserved extraArgs BEFORE canonical security flags for defense in depth.
  const args: string[] = [
    ...(isTypeScriptEntry ? ['--experimental-strip-types'] : []),
    entryPath,
    ...validatedExtraArgs,
    '--data-dir',
    dataDir,
  ]

  if (options.role) {
    args.push('--role', options.role)
  }
  if (options.workId && options.workId.trim().length > 0) {
    args.push('--work', options.workId.trim())
  }
  if (
    typeof options.maxBytes === 'number' &&
    Number.isSafeInteger(options.maxBytes) &&
    options.maxBytes > 0
  ) {
    args.push('--max-bytes', String(options.maxBytes))
  }

  const estimatedSchemaBytes = getWorkMcpToolsByteSize(options.role)

  return {
    transport: 'stdio',
    name: METIS_WORK_MCP_SERVER_NAME,
    command: options.nodeExecPath ?? process.execPath,
    args,
    env: [{ name: 'METIS_HOME', value: options.metisHome }],
    estimatedSchemaBytes,
  }
}

export function buildWorkMcpBuiltinServer(
  options: BuildWorkMcpServerSpecOptions,
): HostBuiltinMcpServerSpec {
  const spec = buildWorkMcpServerSpec(options)
  return {
    spec,
    toolsCount: getWorkMcpToolDefinitions(options.role).length,
    status: 'ready',
    enabled: true,
  }
}

// ---------------------------------------------------------------------------
// Sanitization & estimation helpers
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex -- intentionally stripping control characters from diagnostic text
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g
const MAX_ERROR_MESSAGE_CHARS = 500

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function nonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function sanitizeErrorText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  if (cleaned.length <= MAX_ERROR_MESSAGE_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_ERROR_MESSAGE_CHARS - 1)}…`
}

/**
 * Normalize a raw host/DSH MCP transport string (e.g. `streamable-http`, `http`, `sse`, `stdio`)
 * to the canonical `HostMcpTransport` union (`'stdio' | 'http' | 'sse'`).
 */
export function normalizeHostMcpTransport(
  raw: unknown,
  fallbackHints?: { readonly command?: unknown; readonly url?: unknown },
): HostMcpTransport {
  const direct = parseHostMcpTransport(raw)
  if (direct) return direct
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (
      normalized === 'streamable-http' ||
      normalized === 'streamable_http' ||
      normalized === 'streamablehttp' ||
      normalized === 'http-stream'
    ) {
      return 'http'
    }
  }
  if (optStr(fallbackHints?.command)) return 'stdio'
  if (optStr(fallbackHints?.url)) return 'http'
  return 'stdio'
}

/**
 * Compute UTF-8 JSON byte size of real MCP tool schemas.
 * Returns `undefined` when tool schemas are absent or empty — NEVER fabricates `0`.
 */
export function estimateMcpToolSchemasBytes(
  tools: readonly unknown[] | undefined,
): number | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  try {
    const serialized = JSON.stringify(tools)
    if (!serialized) return undefined
    return Buffer.byteLength(serialized, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Strictly allowlist public fields on `HostMcpServerSummary` so raw `env`,
 * `headers`, `command`, `args`, `url`, tokens, or secrets can never escape.
 */
export function sanitizeHostMcpServerSummary(raw: HostMcpServerSummary): HostMcpServerSummary {
  const name = optStr(raw.name) ?? ''
  const transport = normalizeHostMcpTransport(raw.transport)
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : undefined
  const status = optStr(raw.status)
  const toolsCount = nonNegInt(raw.toolsCount)
  const estimatedSchemaBytes = nonNegInt(raw.estimatedSchemaBytes)
  const errorMessage = sanitizeErrorText(raw.errorMessage)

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

function toNameValuePairs(
  raw: unknown,
): ReadonlyArray<{ readonly name: string; readonly value: string }> {
  const pairs: Array<{ readonly name: string; readonly value: string }> = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRec(item)) continue
      const name = optStr(item.name)
      const value = typeof item.value === 'string' ? item.value : undefined
      if (name && value !== undefined) {
        pairs.push({ name, value })
      }
    }
    return pairs
  }
  if (isRec(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const name = key.trim()
      if (!name || typeof value !== 'string') continue
      pairs.push({ name, value })
    }
  }
  return pairs
}

function readCtxService<T>(
  ctx: HostMcpContextLike | undefined,
  key: keyof HostMcpContextLike & string,
): T | undefined {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const resolved = ctx.get(key)
      if (resolved !== undefined) return resolved as T
    } catch {
      // Fall through to direct property lookup
    }
  }
  return (ctx as Record<string, unknown>)[key] as T | undefined
}

function readServersRecordFromVolatileOrMap(
  raw: unknown,
): Readonly<Record<string, DshMcpManagerServerEntryLike>> {
  if (!raw || typeof raw !== 'object') return {}
  let candidate: unknown = raw
  if (typeof (raw as DshMcpManagerVolatileLike<unknown>).get === 'function') {
    try {
      candidate = (raw as DshMcpManagerVolatileLike<unknown>).get!()
    } catch {
      return {}
    }
  }
  if (!isRec(candidate)) return {}
  const result: Record<string, DshMcpManagerServerEntryLike> = {}
  for (const [key, value] of Object.entries(candidate)) {
    const name = key.trim()
    if (!name || !isRec(value)) continue
    result[name] = value as DshMcpManagerServerEntryLike
  }
  return result
}

async function readConfiguredServers(
  mcpManager: DshMcpManagerLike | undefined,
  settings: DshSettingsLike | undefined,
): Promise<Readonly<Record<string, DshMcpManagerServerEntryLike>>> {
  const merged: Record<string, DshMcpManagerServerEntryLike> = {}

  // Fallback low-priority source: settings namespaces containing `servers`
  if (settings && typeof settings.describe === 'function') {
    try {
      const described = await settings.describe()
      const namespaces = Array.isArray(described?.namespaces) ? described.namespaces : []
      for (const nsView of namespaces) {
        const ns = optStr(nsView?.ns)?.toLowerCase() ?? ''
        if (!ns.includes('mcp')) continue
        if (!isRec(nsView?.value)) continue
        const servers = readServersRecordFromVolatileOrMap(nsView.value.servers)
        for (const [name, entry] of Object.entries(servers)) {
          merged[name] = entry
        }
      }
    } catch {
      // Ignore unavailable settings provider
    }
  }

  // Primary source: live host mcpManager config (contains unredacted host-local specs)
  if (mcpManager) {
    if (typeof mcpManager.getServerConfigs === 'function') {
      try {
        const fromMethod = await mcpManager.getServerConfigs()
        for (const [name, entry] of Object.entries(readServersRecordFromVolatileOrMap(fromMethod))) {
          merged[name] = entry
        }
      } catch {
        // Fall back to config.servers
      }
    }
    const fromConfig = readServersRecordFromVolatileOrMap(mcpManager.config?.servers)
    for (const [name, entry] of Object.entries(fromConfig)) {
      merged[name] = entry
    }
  }

  return merged
}

async function readManagerViews(
  mcpManager: DshMcpManagerLike | undefined,
): Promise<ReadonlyMap<string, DshMcpManagerViewLike>> {
  const map = new Map<string, DshMcpManagerViewLike>()
  if (!mcpManager || typeof mcpManager.list !== 'function') return map
  try {
    const views = await mcpManager.list()
    if (!Array.isArray(views)) return map
    for (const view of views) {
      if (!isRec(view)) continue
      const name = optStr(view.name)
      if (!name) continue
      map.set(name, view as unknown as DshMcpManagerViewLike)
    }
  } catch {
    // Ignore manager list errors
  }
  return map
}

function extractStatusFields(statusRaw: DshMcpManagerStatusLike | undefined): {
  readonly status?: string
  readonly toolsCount?: number
  readonly estimatedSchemaBytes?: number
  readonly tools?: readonly unknown[]
  readonly errorMessage?: string
} {
  if (typeof statusRaw === 'string') {
    return { status: optStr(statusRaw) }
  }
  if (!isRec(statusRaw)) return {}
  const status = optStr(statusRaw.state) ?? optStr(statusRaw.status)
  const toolsCount = nonNegInt(statusRaw.toolCount) ?? nonNegInt(statusRaw.toolsCount)
  const estimatedSchemaBytes =
    nonNegInt(statusRaw.estimatedSchemaBytes) ?? nonNegInt(statusRaw.schemaBytes)
  const tools = Array.isArray(statusRaw.tools) ? statusRaw.tools : undefined
  const errorMessage =
    sanitizeErrorText(statusRaw.lastError) ??
    sanitizeErrorText(statusRaw.errorMessage) ??
    sanitizeErrorText(statusRaw.error) ??
    sanitizeErrorText(isRec(statusRaw.result) ? statusRaw.result.cleanupError : undefined)
  return {
    ...(status ? { status } : {}),
    ...(toolsCount !== undefined ? { toolsCount } : {}),
    ...(estimatedSchemaBytes !== undefined ? { estimatedSchemaBytes } : {}),
    ...(tools ? { tools } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  }
}

function collectRegisteredToolsByServer(
  toolsRegistry: DshToolsRegistryLike | undefined,
): ReadonlyMap<string, readonly unknown[]> {
  const byPrefix = new Map<string, unknown[]>()
  if (!toolsRegistry) return byPrefix

  let allTools: readonly DshToolSchemaLike[] | undefined
  if (typeof toolsRegistry.schemas === 'function') {
    try {
      allTools = toolsRegistry.schemas()
    } catch {
      allTools = undefined
    }
  }
  if (!allTools && typeof toolsRegistry.definitions === 'function') {
    try {
      allTools = toolsRegistry.definitions()
    } catch {
      allTools = undefined
    }
  }
  if (!Array.isArray(allTools) || allTools.length === 0) return byPrefix

  for (const tool of allTools) {
    if (!isRec(tool)) continue
    const toolName = optStr(tool.name)
    if (!toolName || !toolName.startsWith('mcp__')) continue
    const rest = toolName.slice('mcp__'.length)
    const sepIdx = rest.indexOf('__')
    if (sepIdx <= 0) continue
    const serverKey = rest.slice(0, sepIdx)
    const projected = {
      name: toolName,
      ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
      ...(tool.inputSchema !== undefined
        ? { inputSchema: tool.inputSchema }
        : tool.parameters !== undefined
          ? { parameters: tool.parameters }
          : tool.schema !== undefined
            ? { schema: tool.schema }
            : {}),
    }
    const list = byPrefix.get(serverKey)
    if (list) list.push(projected)
    else byPrefix.set(serverKey, [projected])
  }
  return byPrefix
}

async function resolveToolsForServer(
  name: string,
  mcpManager: DshMcpManagerLike | undefined,
  view: DshMcpManagerViewLike | undefined,
  statusTools: readonly unknown[] | undefined,
  entry: DshMcpManagerServerEntryLike | undefined,
  registeredToolsMap: ReadonlyMap<string, readonly unknown[]>,
): Promise<readonly unknown[] | undefined> {
  if (Array.isArray(view?.tools) && view.tools.length > 0) return view.tools
  if (Array.isArray(statusTools) && statusTools.length > 0) return statusTools
  if (Array.isArray(entry?.tools) && entry.tools.length > 0) return entry.tools

  if (mcpManager) {
    const fetcher =
      typeof mcpManager.getTools === 'function'
        ? mcpManager.getTools.bind(mcpManager)
        : typeof mcpManager.listTools === 'function'
          ? mcpManager.listTools.bind(mcpManager)
          : undefined
    if (fetcher) {
      try {
        const fetched = await fetcher(name)
        if (Array.isArray(fetched) && fetched.length > 0) return fetched
      } catch {
        // Ignore tool lookup error; fall through to registry
      }
    }
  }

  const directMatch = registeredToolsMap.get(name)
  if (directMatch && directMatch.length > 0) return directMatch
  const normalizedName = name.replace(/[^A-Za-z0-9_-]/g, '_')
  const normalizedMatch = registeredToolsMap.get(normalizedName)
  if (normalizedMatch && normalizedMatch.length > 0) return normalizedMatch

  return undefined
}

function cloneAcpMcpServerSpec(
  spec: AcpMcpServerSpec,
  estimatedSchemaBytes?: number,
): AcpMcpServerSpec {
  if (spec.transport === 'http') {
    return {
      transport: 'http',
      name: spec.name,
      url: spec.url,
      ...(spec.headers && spec.headers.length > 0
        ? { headers: spec.headers.map((h) => ({ name: h.name, value: h.value })) }
        : {}),
      ...(estimatedSchemaBytes !== undefined ? { estimatedSchemaBytes } : {}),
    }
  }
  return {
    transport: 'stdio',
    name: spec.name,
    command: spec.command,
    ...(spec.args && spec.args.length > 0 ? { args: [...spec.args] } : {}),
    ...(spec.env && spec.env.length > 0
      ? { env: spec.env.map((e) => ({ name: e.name, value: e.value })) }
      : {}),
    ...(estimatedSchemaBytes !== undefined ? { estimatedSchemaBytes } : {}),
  }
}

/**
 * Create the default host-local `HostMcpCatalogProvider` backed by optional
 * structural DSH services (`ctx.mcpManager`, `ctx.settings`, `ctx.tools`) and
 * optional built-in host MCP server specs (e.g. `'metis-work'`).
 */
export function createHostMcpCatalogProvider(
  ctx?: HostMcpContextLike,
  options?: CreateHostMcpCatalogProviderOptions,
): HostMcpCatalogProvider {
  const builtinByName = new Map<string, HostBuiltinMcpServerSpec>()
  for (const builtin of options?.builtinServers ?? []) {
    const name = optStr(builtin?.spec?.name)
    if (!name) continue
    builtinByName.set(name, builtin)
  }

  if (!ctx && builtinByName.size === 0) return EMPTY_HOST_MCP_CATALOG_PROVIDER

  const computeEstimatedBytesForServer = async (
    name: string,
    mcpManager: DshMcpManagerLike | undefined,
    view: DshMcpManagerViewLike | undefined,
    entry: DshMcpManagerServerEntryLike | undefined,
    registeredToolsMap: ReadonlyMap<string, readonly unknown[]>,
  ): Promise<{ readonly estimatedSchemaBytes?: number; readonly toolsCount?: number }> => {
    const statusFields = extractStatusFields(view?.status)
    const explicitBytes =
      nonNegInt(view?.estimatedSchemaBytes) ??
      nonNegInt(view?.schemaBytes) ??
      statusFields.estimatedSchemaBytes ??
      nonNegInt(entry?.estimatedSchemaBytes) ??
      nonNegInt(entry?.schemaBytes)

    const tools = await resolveToolsForServer(
      name,
      mcpManager,
      view,
      statusFields.tools,
      entry,
      registeredToolsMap,
    )
    const computedBytes = explicitBytes ?? estimateMcpToolSchemasBytes(tools)
    const toolsCount =
      nonNegInt(view?.toolsCount) ??
      nonNegInt(view?.toolCount) ??
      statusFields.toolsCount ??
      (tools ? tools.length : undefined)

    return {
      ...(computedBytes !== undefined ? { estimatedSchemaBytes: computedBytes } : {}),
      ...(toolsCount !== undefined ? { toolsCount } : {}),
    }
  }

  return {
    async listSanitizedServers(): Promise<readonly HostMcpServerSummary[]> {
      const mcpManager = readCtxService<DshMcpManagerLike>(ctx, 'mcpManager')
      const settings = readCtxService<DshSettingsLike>(ctx, 'settings')
      const toolsRegistry = readCtxService<DshToolsRegistryLike>(ctx, 'tools')

      const [configured, views] = await Promise.all([
        readConfiguredServers(mcpManager, settings),
        readManagerViews(mcpManager),
      ])
      const registeredToolsMap = collectRegisteredToolsByServer(toolsRegistry)

      const names = new Set<string>([
        ...builtinByName.keys(),
        ...Object.keys(configured),
        ...views.keys(),
      ])
      const summaries: HostMcpServerSummary[] = []

      for (const name of names) {
        const entry = configured[name]
        const view = views.get(name)
        const builtin = builtinByName.get(name)
        // Skip retained cleanup-only records that are no longer configured unless entry or builtin exists
        if (view && view.configured === false && !entry && !builtin) continue

        const useBuiltinFallback = !entry && builtin !== undefined
        const statusFields = extractStatusFields(view?.status)
        const transport = normalizeHostMcpTransport(
          entry?.transport ??
            entry?.type ??
            (useBuiltinFallback ? builtin.spec.transport : undefined) ??
            view?.transport ??
            view?.type,
          {
            command:
              entry?.command ??
              (useBuiltinFallback && builtin.spec.transport !== 'http'
                ? builtin.spec.command
                : undefined),
            url:
              entry?.url ??
              (useBuiltinFallback && builtin.spec.transport === 'http'
                ? builtin.spec.url
                : undefined),
          },
        )
        const enabled =
          typeof entry?.enabled === 'boolean'
            ? entry.enabled
            : typeof view?.enabled === 'boolean'
              ? view.enabled
              : statusFields.status === 'disabled'
                ? false
                : useBuiltinFallback
                  ? (builtin.enabled ?? true)
                  : undefined
        const errorMessage = sanitizeErrorText(view?.errorMessage) ?? statusFields.errorMessage
        const metrics = await computeEstimatedBytesForServer(
          name,
          mcpManager,
          view,
          entry,
          registeredToolsMap,
        )
        const estimatedSchemaBytes =
          metrics.estimatedSchemaBytes ?? nonNegInt(builtin?.spec.estimatedSchemaBytes)
        const toolsCount = metrics.toolsCount ?? nonNegInt(builtin?.toolsCount)
        const status =
          statusFields.status ?? (useBuiltinFallback ? optStr(builtin.status) : undefined)

        summaries.push(
          sanitizeHostMcpServerSummary({
            name,
            transport,
            ...(enabled !== undefined ? { enabled } : {}),
            ...(status ? { status } : {}),
            ...(toolsCount !== undefined ? { toolsCount } : {}),
            ...(estimatedSchemaBytes !== undefined ? { estimatedSchemaBytes } : {}),
            ...(errorMessage ? { errorMessage } : {}),
          }),
        )
      }

      return summaries
    },

    async resolveServerSpecs(names: readonly string[]): Promise<readonly AcpMcpServerSpec[]> {
      if (!Array.isArray(names) || names.length === 0) return []
      const mcpManager = readCtxService<DshMcpManagerLike>(ctx, 'mcpManager')
      const settings = readCtxService<DshSettingsLike>(ctx, 'settings')
      const toolsRegistry = readCtxService<DshToolsRegistryLike>(ctx, 'tools')

      const [configured, views] = await Promise.all([
        readConfiguredServers(mcpManager, settings),
        readManagerViews(mcpManager),
      ])
      const registeredToolsMap = collectRegisteredToolsByServer(toolsRegistry)

      const seen = new Set<string>()
      const resolved: AcpMcpServerSpec[] = []

      for (const rawName of names) {
        const name = optStr(rawName)
        if (!name || seen.has(name)) continue
        seen.add(name)

        let entry: DshMcpManagerServerEntryLike | undefined = configured[name]
        if (!entry && typeof mcpManager?.getServerConfig === 'function') {
          try {
            entry = await mcpManager.getServerConfig(name)
          } catch {
            entry = undefined
          }
        }
        const view = views.get(name)
        const statusFields = extractStatusFields(view?.status)

        const builtin = builtinByName.get(name)
        if (!entry) {
          if (!builtin) continue
          const isBuiltinDisabled =
            builtin.enabled === false ||
            view?.enabled === false ||
            (view?.enabled === undefined && statusFields.status === 'disabled')
          if (isBuiltinDisabled) continue
          const metrics = await computeEstimatedBytesForServer(
            name,
            mcpManager,
            view,
            undefined,
            registeredToolsMap,
          )
          const estimatedSchemaBytes =
            metrics.estimatedSchemaBytes ?? nonNegInt(builtin.spec.estimatedSchemaBytes)
          resolved.push(cloneAcpMcpServerSpec(builtin.spec, estimatedSchemaBytes))
          continue
        }

        const isDisabled =
          entry.enabled === false ||
          (entry.enabled === undefined && view?.enabled === false) ||
          (entry.enabled === undefined &&
            view?.enabled === undefined &&
            statusFields.status === 'disabled')
        if (isDisabled) continue

        const transport = normalizeHostMcpTransport(entry.transport ?? entry.type ?? view?.transport, {
          command: entry.command,
          url: entry.url,
        })
        const metrics = await computeEstimatedBytesForServer(
          name,
          mcpManager,
          view,
          entry,
          registeredToolsMap,
        )
        const estimatedSchemaBytes =
          metrics.estimatedSchemaBytes ?? nonNegInt(builtin?.spec.estimatedSchemaBytes)

        if (transport === 'http' || transport === 'sse') {
          const url = optStr(entry.url)
          if (!url) continue
          const headers = toNameValuePairs(entry.headers)
          resolved.push({
            transport: 'http',
            name,
            url,
            ...(headers.length > 0 ? { headers } : {}),
            ...(estimatedSchemaBytes !== undefined ? { estimatedSchemaBytes } : {}),
          })
          continue
        }

        const command = optStr(entry.command)
        if (!command) continue
        const args = Array.isArray(entry.args)
          ? entry.args.filter((arg): arg is string => typeof arg === 'string')
          : []
        const env = toNameValuePairs(entry.env)
        resolved.push({
          transport: 'stdio',
          name,
          command,
          ...(args.length > 0 ? { args } : {}),
          ...(env.length > 0 ? { env } : {}),
          ...(estimatedSchemaBytes !== undefined ? { estimatedSchemaBytes } : {}),
        })
      }

      return resolved
    },
  }
}
