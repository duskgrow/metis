export const name = 'metis-base'

export interface MetisBaseConfig {
  readonly brandName?: string
  readonly personaNote?: string
}

export type MetisPermissionMode = 'plan' | 'default' | 'auto-edit' | 'full-access'

export interface DshMcpToolAnnotationsLike {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
}

export interface ParsedDshMcpTool {
  readonly mcpServer?: string
  readonly mcpTool?: string
}

export type DshMcpAccess = 'read' | 'write' | 'unknown'

export type MetisDshToolDecision = 'allow' | 'ask' | 'deny'

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'zsh',
  'fish',
  'sh',
  'dash',
  'ksh',
  'ksh93',
  'mksh',
  'ash',
  'nu',
  'pwsh',
  'powershell',
  'cmd',
])

const FILE_MUTATION_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch'])

const METIS_WORK_READ_TOOLS = new Set(['work_query', 'work_recall'])
const METIS_WORK_WRITE_TOOLS = new Set(['work_mutate', 'work_signal'])

const MCP_SERVER_INPUT_KEYS = ['ServerName', 'serverName', 'server_name', 'server'] as const
const MCP_TOOL_INPUT_KEYS = ['ToolName', 'toolName', 'tool_name', 'tool', 'name'] as const

function readObjectRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

function pickStringField(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

function readToolAnnotations(value: unknown): DshMcpToolAnnotationsLike | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const readOnlyHint = typeof record.readOnlyHint === 'boolean' ? record.readOnlyHint : undefined
  const destructiveHint =
    typeof record.destructiveHint === 'boolean' ? record.destructiveHint : undefined
  if (readOnlyHint === undefined && destructiveHint === undefined) return undefined
  return {
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    ...(destructiveHint !== undefined ? { destructiveHint } : {}),
  }
}

function isMcpPrefixLower(lower: string): boolean {
  return (
    lower.startsWith('mcp__') ||
    lower.startsWith('mcp_') ||
    lower.startsWith('mcp:') ||
    lower.startsWith('mcp/')
  )
}

function isMetisWorkMcpServer(server: string | undefined): boolean {
  const norm = server?.trim().toLowerCase()
  if (!norm) return false
  return norm === 'metis-work' || norm === 'metis_work'
}

function buildParsedMcpTool(
  rawServer?: string,
  rawTool?: string,
): ParsedDshMcpTool {
  const trimmedServer = rawServer?.trim()
  const trimmedTool = rawTool?.trim()
  const isMetisWork = isMetisWorkMcpServer(trimmedServer)
  const mcpServer = trimmedServer
    ? isMetisWork
      ? 'metis-work'
      : trimmedServer
    : undefined
  const mcpTool = trimmedTool
    ? isMetisWork
      ? trimmedTool.toLowerCase()
      : trimmedTool
    : undefined
  return {
    ...(mcpServer ? { mcpServer } : {}),
    ...(mcpTool ? { mcpTool } : {}),
  }
}

/**
 * Strip leading vendor/namespace prefixes (`default_api:...`, `tools/...`,
 * `agy:...`, `functions....`) while preserving leading MCP tool prefixes
 * (`mcp__*`, `mcp_*`, `mcp:*`, `mcp/*`, case-insensitive).
 */
export function stripVendorNamespace(name: string): string {
  let current = name.trim()
  while (current.length > 0) {
    if (isMcpPrefixLower(current.toLowerCase())) {
      return current
    }
    let earliest = -1
    for (const sep of [':', '/', '.'] as const) {
      const idx = current.indexOf(sep)
      if (idx >= 0 && idx < current.length - 1 && (earliest === -1 || idx < earliest)) {
        earliest = idx
      }
    }
    if (earliest === -1) {
      return current
    }
    current = current.slice(earliest + 1).trim()
  }
  return current
}

function parseDshMcpToolCandidate(
  candidate: string,
  rawInput?: unknown,
): ParsedDshMcpTool | undefined {
  const trimmed = candidate.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()

  if (lower === 'call_mcp_tool' || lower === 'mcp_call_tool') {
    const input = readObjectRecord(rawInput)
    const mcpServer = pickStringField(input, MCP_SERVER_INPUT_KEYS)
    const mcpTool = pickStringField(input, MCP_TOOL_INPUT_KEYS)
    return buildParsedMcpTool(mcpServer, mcpTool)
  }

  if (lower.startsWith('mcp__')) {
    const rest = trimmed.slice(5)
    const sep = rest.indexOf('__')
    if (sep <= 0) {
      const mcpServer = rest.trim()
      return mcpServer && !mcpServer.includes('__') ? buildParsedMcpTool(mcpServer) : {}
    }
    return buildParsedMcpTool(rest.slice(0, sep), rest.slice(sep + 2))
  }

  if (lower.startsWith('mcp:') || lower.startsWith('mcp/')) {
    const delimiter = trimmed.charAt(3)
    const rest = trimmed.slice(4)
    const sep = rest.indexOf(delimiter)
    if (sep <= 0) {
      const mcpServer = rest.trim()
      return mcpServer && !mcpServer.includes(delimiter) ? buildParsedMcpTool(mcpServer) : {}
    }
    return buildParsedMcpTool(rest.slice(0, sep), rest.slice(sep + 1))
  }

  if (lower.startsWith('mcp_')) {
    const rest = trimmed.slice(4)
    const restLower = rest.toLowerCase()
    if (restLower === 'metis-work' || restLower === 'metis_work') {
      return { mcpServer: 'metis-work' }
    }
    if (restLower.startsWith('metis-work_') || restLower.startsWith('metis_work_')) {
      const mcpTool = rest.slice('metis-work_'.length).trim()
      return buildParsedMcpTool('metis-work', mcpTool)
    }
    const sep = rest.indexOf('_')
    if (sep <= 0) {
      const mcpServer = rest.trim()
      return mcpServer && !mcpServer.includes('_') ? buildParsedMcpTool(mcpServer) : {}
    }
    return buildParsedMcpTool(rest.slice(0, sep), rest.slice(sep + 1))
  }

  return undefined
}

/**
 * Parse a DSH tool invocation name (and optional raw arguments) when it
 * represents an MCP tool (`mcp__*`, `mcp:*`, `mcp/*`, `mcp_*`, `call_mcp_tool`,
 * `mcp_call_tool`, with or without a leading vendor namespace such as
 * `default_api:` or `tools/`). Returns `undefined` for non-MCP built-in tools;
 * returns a parsed descriptor (possibly empty) for every recognized MCP
 * invocation so malformed or truncated MCP tool names still fail closed.
 */
export function parseDshMcpTool(
  toolName: string,
  rawInput?: unknown,
): ParsedDshMcpTool | undefined {
  const trimmed = toolName.trim()
  if (!trimmed) return undefined
  const stripped = stripVendorNamespace(trimmed)
  const candidates = stripped === trimmed ? [trimmed] : [trimmed, stripped]
  for (const candidate of candidates) {
    const parsed = parseDshMcpToolCandidate(candidate, rawInput)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

/**
 * Classify an MCP tool's side-effect profile. Fails closed to `'unknown'`
 * unless explicitly proven read-only without destructive hints.
 */
export function classifyDshMcpAccess(
  parsed: ParsedDshMcpTool,
  annotations?: DshMcpToolAnnotationsLike,
): DshMcpAccess {
  if (annotations?.destructiveHint === true) return 'write'
  if (annotations?.readOnlyHint === true) return 'read'
  if (isMetisWorkMcpServer(parsed.mcpServer) && parsed.mcpTool !== undefined) {
    const toolLower = parsed.mcpTool.trim().toLowerCase()
    if (METIS_WORK_READ_TOOLS.has(toolLower)) return 'read'
    if (METIS_WORK_WRITE_TOOLS.has(toolLower)) return 'write'
  }
  return 'unknown'
}

/**
 * Map a DSH permission preset name (including legacy upstream presets still
 * present in older Session logs) to Metis' canonical permission mode.
 */
export function permissionModeFromPreset(
  preset: string | undefined,
): MetisPermissionMode | undefined {
  switch (preset?.trim()) {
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

export interface MetisSessionPolicyDecision {
  readonly decision: 'allow' | 'ask' | 'ask_strict' | 'deny'
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
}

export interface MetisSessionPromptSection {
  readonly id: string
  readonly content: string
}

export interface MetisSessionPolicyProvider {
  readonly evaluateTool?: (
    sessionId: string,
    exec: ToolExecutionLike,
  ) => MetisSessionPolicyDecision | undefined
  readonly getPromptSections?: (
    sessionId: string,
    agent?: { readonly model?: string; readonly session?: unknown },
  ) => readonly MetisSessionPromptSection[] | undefined
  readonly getDeniedToolNames?: (sessionId: string) => readonly string[] | undefined
}

export interface DshPromptAssembleContextLike {
  readonly scope?: unknown
  readonly agent?: DshAgentLike
  readonly signal?: AbortSignal
}

export interface DshPromptSectionLike {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: DshPromptAssembleContextLike) => string)
  readonly interpolate?: boolean
  readonly complete?: boolean
}

export interface DshSystemPromptServiceLike {
  section?(section: DshPromptSectionLike): unknown
  getSectionOrder?(name: string): number
}

export interface DshAgentToolsLike extends ToolsServiceLike {
  restrict?(filter: {
    readonly allow?: readonly string[]
    readonly deny?: readonly string[]
  }): unknown
  view?(scope?: unknown):
    | {
        readonly restrictableNames?: Iterable<string>
        readonly visible?: ReadonlyMap<string, ToolDefinitionLike>
      }
    | undefined
  definitions?(scope?: unknown): readonly { readonly name: string }[]
  schemas?(scope?: unknown): readonly { readonly name: string }[]
  list?(): readonly (string | { readonly name: string })[]
}

export interface DshAgentContextLike {
  readonly tools?: DshAgentToolsLike
  readonly systemPrompt?: DshSystemPromptServiceLike
  get?(serviceName: string): unknown
}

export interface DshAgentLike {
  readonly id?: string
  readonly session?: unknown
  readonly model?:
    | string
    | {
        readonly model?: string
        current?(): { readonly provider?: string; readonly model?: string } | undefined
      }
  readonly options?: { readonly model?: string }
  readonly ctx?: DshAgentContextLike
}

export interface AgentBaseContextLike {
  readonly metisSessionPolicy?: MetisSessionPolicyProvider
  readonly systemPrompt?: DshSystemPromptServiceLike
  readonly tools?: ToolsServiceLike
  readonly permissionPresets?: PermissionPresetsLike
  readonly logger?: {
    warn?(...args: unknown[]): void
  }
  get?(serviceName: string): unknown
  inject?(
    names: readonly string[],
    callback: (scope: Record<string, any>) => void,
  ): unknown
  effect?(callback: () => unknown): unknown
  on?(
    event: string,
    listener: (...args: any[]) => unknown,
    opts?: unknown,
  ): unknown
}

/**
 * Structural view of the DSH services this plugin consumes. Keeping the
 * contracts structural preserves the runtime adapter isolation boundary.
 */
interface PermissionPresetsLike {
  current(session: unknown): string
}

interface ToolDefinitionLike {
  readonly annotations?: DshMcpToolAnnotationsLike
}

interface ResolvedToolSetLike {
  view?(scope: unknown): ReadonlyMap<string, ToolDefinitionLike>
}

interface ToolsServiceLike {
  get?(
    name: string,
    scope?: unknown,
    toolSet?: ResolvedToolSetLike,
  ): ToolDefinitionLike | undefined
}

export interface ToolExecutionLike {
  readonly name: string
  /** Canonical DSH `ToolExecution.arguments` payload. */
  readonly arguments?: unknown
  /** Structural fallback aliases for non-DSH callers/tests. */
  readonly input?: unknown
  readonly rawInput?: unknown
  readonly args?: unknown
  readonly agent?: {
    readonly id?: string
    readonly session?: unknown
  }
  readonly parent?: unknown
  readonly annotations?: DshMcpToolAnnotationsLike
  readonly tool?: ToolDefinitionLike
  readonly definition?: ToolDefinitionLike
  readonly schema?: ToolDefinitionLike
  readonly toolSet?: ResolvedToolSetLike
}

interface ToolErrorInfoLike {
  readonly name: string
  readonly code: string
  readonly reason?: string
}

type PreToolDecisionLike =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string; readonly info?: ToolErrorInfoLike }
  | { readonly kind: 'cancel' }
  | {
      readonly kind: 'ask'
      readonly reason?: string
      readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
    }

interface ToolScopeLike {
  readonly metisSessionPolicy?: MetisSessionPolicyProvider
  readonly permissionPresets?: PermissionPresetsLike
  readonly tools?: ToolsServiceLike
  get?(serviceName: string): unknown
  on?(
    event: 'tools/pre-execute',
    listener: (
      exec: ToolExecutionLike,
      next: () => Promise<PreToolDecisionLike>,
    ) => Promise<PreToolDecisionLike>,
    options?: { readonly prepend?: boolean },
  ): unknown
}

const METIS_IDENTITY_SECTION_ORDER = 10
const METIS_SESSION_PROMPT_SECTION_ORDER = 50
const RESERVED_PTC_TRANSPORT_TOOL = 'run_code'

function nonEmptyTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractDshSessionIdInternal(
  sessionOrAgent: unknown,
  depth: number,
): string | undefined {
  if (depth > 3) return undefined
  const direct = nonEmptyTrimmedString(sessionOrAgent)
  if (direct) return direct
  if (typeof sessionOrAgent !== 'object' || sessionOrAgent === null) {
    return undefined
  }
  const record = sessionOrAgent as Record<string, unknown>

  if (
    'session' in record &&
    record.session !== undefined &&
    record.session !== sessionOrAgent
  ) {
    const fromNested = extractDshSessionIdInternal(record.session, depth + 1)
    if (fromNested) return fromNested
  }

  const id = nonEmptyTrimmedString(record.id)
  if (id) return id

  const sessionId = nonEmptyTrimmedString(record.sessionId)
  if (sessionId) return sessionId

  if (typeof record.header === 'object' && record.header !== null) {
    const header = record.header as Record<string, unknown>
    const headerId =
      nonEmptyTrimmedString(header.id) ??
      nonEmptyTrimmedString(header.sessionId)
    if (headerId) return headerId
  }

  return undefined
}

/**
 * Safely extract a canonical session ID from a DSH session or agent object.
 * Supports string IDs, `{ id }`, `{ sessionId }`, `{ header: { id } }`, and
 * Agent-shaped `{ id, session }` objects.
 */
export function extractDshSessionId(sessionOrAgent: unknown): string | undefined {
  return extractDshSessionIdInternal(sessionOrAgent, 0)
}

function isPolicyProviderLike(value: unknown): value is MetisSessionPolicyProvider {
  return typeof value === 'object' && value !== null
}

function safeGetService(
  source: { get?(serviceName: string): unknown } | undefined,
  serviceName: string,
): unknown {
  if (typeof source !== 'object' || source === null) return undefined
  try {
    if (typeof source.get !== 'function') return undefined
    return source.get(serviceName)
  } catch {
    return undefined
  }
}

function safeReadServiceProperty(
  source: unknown,
  serviceName: string,
): unknown {
  if (typeof source !== 'object' || source === null) return undefined
  try {
    return (source as Record<string, unknown>)[serviceName]
  } catch {
    return undefined
  }
}

function safeLogWarn(ctx: AgentBaseContextLike, message: string): void {
  const logger = (safeGetService(ctx, 'logger') ??
    safeReadServiceProperty(ctx, 'logger')) as
    | { warn?(...args: unknown[]): void }
    | undefined
  if (typeof logger?.warn !== 'function') return
  try {
    logger.warn(message)
  } catch {
    // Ignore logger failures during best-effort policy hooks.
  }
}

function resolveMetisSessionPolicyProvider(
  ctx: AgentBaseContextLike,
  scope?: {
    readonly metisSessionPolicy?: MetisSessionPolicyProvider
    get?(serviceName: string): unknown
  },
): MetisSessionPolicyProvider | undefined {
  const fromScopeGet = safeGetService(scope, 'metisSessionPolicy')
  if (isPolicyProviderLike(fromScopeGet)) {
    return fromScopeGet
  }
  const fromCtxGet = safeGetService(ctx, 'metisSessionPolicy')
  if (isPolicyProviderLike(fromCtxGet)) {
    return fromCtxGet
  }
  const fromScopeProp = safeReadServiceProperty(scope, 'metisSessionPolicy')
  if (isPolicyProviderLike(fromScopeProp)) {
    return fromScopeProp
  }
  const fromCtxProp = safeReadServiceProperty(ctx, 'metisSessionPolicy')
  if (isPolicyProviderLike(fromCtxProp)) {
    return fromCtxProp
  }
  return undefined
}

function extractDshAgentModelId(agent: DshAgentLike | undefined): string | undefined {
  if (!agent) return undefined
  const direct = nonEmptyTrimmedString(agent.model)
  if (direct) return direct
  if (typeof agent.model === 'object' && agent.model !== null) {
    if (typeof agent.model.current === 'function') {
      try {
        const current = agent.model.current()
        const fromCurrent = nonEmptyTrimmedString(current?.model)
        if (fromCurrent) return fromCurrent
      } catch {
        // Ignore model lookup errors during prompt composition.
      }
    }
    const fromField = nonEmptyTrimmedString(agent.model.model)
    if (fromField) return fromField
  }
  return nonEmptyTrimmedString(agent.options?.model)
}

function toPolicyPromptAgentView(
  agent: DshAgentLike | undefined,
): { readonly model?: string; readonly session?: unknown } | undefined {
  if (!agent) return undefined
  const model = extractDshAgentModelId(agent)
  return {
    ...(model !== undefined ? { model } : {}),
    ...(agent.session !== undefined ? { session: agent.session } : {}),
  }
}

function resolveAgentToolsService(
  agent: DshAgentLike,
): DshAgentToolsLike | undefined {
  const agentCtx = agent.ctx
  if (!agentCtx) return undefined
  const resolved =
    safeGetService(agentCtx, 'tools') ??
    safeReadServiceProperty(agentCtx, 'tools')
  return typeof resolved === 'object' && resolved !== null
    ? (resolved as DshAgentToolsLike)
    : undefined
}

function resolveAgentSystemPromptService(
  agent: DshAgentLike,
): DshSystemPromptServiceLike | undefined {
  const agentCtx = agent.ctx
  if (!agentCtx) return undefined
  const resolved =
    safeGetService(agentCtx, 'systemPrompt') ??
    safeReadServiceProperty(agentCtx, 'systemPrompt')
  return typeof resolved === 'object' && resolved !== null
    ? (resolved as DshSystemPromptServiceLike)
    : undefined
}

function collectToolNamesFromList(items: readonly unknown[]): Set<string> {
  const names = new Set<string>()
  for (const item of items) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed.length > 0) names.add(trimmed)
    } else if (typeof item === 'object' && item !== null) {
      const name = nonEmptyTrimmedString((item as { readonly name?: unknown }).name)
      if (name) names.add(name)
    }
  }
  return names
}

function resolveRestrictableToolNames(
  tools: DshAgentToolsLike,
  agent: DshAgentLike,
): ReadonlySet<string> | undefined {
  if (typeof tools.view === 'function') {
    try {
      const view = tools.view(agent)
      if (view) {
        if (
          view.restrictableNames !== undefined &&
          typeof view.restrictableNames !== 'string' &&
          typeof view.restrictableNames[Symbol.iterator] === 'function'
        ) {
          const names = new Set<string>()
          for (const entry of view.restrictableNames) {
            const name = nonEmptyTrimmedString(entry)
            if (name) names.add(name)
          }
          return names
        }
        if (view.visible && typeof view.visible.keys === 'function') {
          return collectToolNamesFromList([...view.visible.keys()])
        }
      }
    } catch {
      // Fall through to public inspection methods.
    }
  }

  if (typeof tools.definitions === 'function') {
    try {
      let defs = tools.definitions()
      if (
        Array.isArray(defs) &&
        defs.length === 0 &&
        tools.definitions.length > 0
      ) {
        const scopedDefs = tools.definitions(agent)
        if (Array.isArray(scopedDefs) && scopedDefs.length > 0) {
          defs = scopedDefs
        }
      }
      if (Array.isArray(defs)) {
        return collectToolNamesFromList(defs)
      }
    } catch {
      // Fall through to next inspection method.
    }
  }

  if (typeof tools.schemas === 'function') {
    try {
      const schemas = tools.schemas()
      if (Array.isArray(schemas)) {
        return collectToolNamesFromList(schemas)
      }
    } catch {
      // Fall through to next inspection method.
    }
  }

  if (typeof tools.list === 'function') {
    try {
      const listed = tools.list()
      if (Array.isArray(listed)) {
        return collectToolNamesFromList(listed)
      }
    } catch {
      // Fall through to tools.get probe.
    }
  }

  return undefined
}

function filterRestrictableToolNames(
  deniedRaw: readonly string[],
  tools: DshAgentToolsLike,
  agent: DshAgentLike,
): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  for (const raw of deniedRaw) {
    const trimmed = nonEmptyTrimmedString(raw)
    if (!trimmed || trimmed === RESERVED_PTC_TRANSPORT_TOOL || seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    candidates.push(trimmed)
  }
  if (candidates.length === 0) return []

  const restrictable = resolveRestrictableToolNames(tools, agent)
  if (restrictable !== undefined) {
    return candidates.filter((name) => restrictable.has(name))
  }

  if (typeof tools.get === 'function') {
    return candidates.filter((name) => {
      try {
        return tools.get!(name) !== undefined
      } catch {
        return false
      }
    })
  }

  return candidates
}

function extractDshToolInput(exec: ToolExecutionLike): unknown {
  if (exec.arguments !== undefined) return exec.arguments
  if (exec.input !== undefined) return exec.input
  if (exec.rawInput !== undefined) return exec.rawInput
  if (exec.args !== undefined) return exec.args
  return undefined
}

function extractDshToolAnnotations(
  exec: ToolExecutionLike,
  tools?: ToolsServiceLike,
): DshMcpToolAnnotationsLike | undefined {
  const direct =
    readToolAnnotations(exec.annotations) ??
    readToolAnnotations(exec.tool?.annotations) ??
    readToolAnnotations(exec.definition?.annotations) ??
    readToolAnnotations(exec.schema?.annotations)
  if (direct !== undefined) return direct

  if (typeof exec.toolSet?.view === 'function') {
    try {
      const fromToolSet = readToolAnnotations(exec.toolSet.view(exec.agent)?.get(exec.name)?.annotations)
      if (fromToolSet !== undefined) return fromToolSet
    } catch {
      // Fail closed if a toolSet lookup throws.
    }
  }

  if (typeof tools?.get === 'function') {
    try {
      const fromRegistry = readToolAnnotations(tools.get(exec.name, exec.agent, exec.toolSet)?.annotations)
      if (fromRegistry !== undefined) return fromRegistry
    } catch {
      // Fail closed if a tools registry lookup throws.
    }
  }

  return undefined
}

function builtInToolRequiresMetisApproval(
  mode: MetisPermissionMode,
  toolName: string,
): boolean {
  if (mode === 'default') {
    return (
      SHELL_TOOL_NAMES.has(toolName) || FILE_MUTATION_TOOL_NAMES.has(toolName)
    )
  }
  if (mode === 'auto-edit') return SHELL_TOOL_NAMES.has(toolName)
  return false
}

/**
 * Compute Metis' pre-execute permission decision for one DSH tool call.
 *
 * - Read-only MCP tools auto-allow in every mode (including `plan`).
 * - Non-read-only / unannotated MCP tools fail closed: `deny` in `plan` (since
 *   external MCP servers are not confined by DSH's OS `read-only` sandbox) and
 *   `ask` in `default` and `auto-edit` (never auto-approved under `auto-edit`).
 * - Built-in tools retain their existing mode semantics (`plan` delegates file
 *   and shell enforcement to DSH's `read-only` sandbox).
 */
export function decideMetisDshToolPermission(
  mode: MetisPermissionMode | undefined,
  execOrName: string | ToolExecutionLike,
  tools?: ToolsServiceLike,
): MetisDshToolDecision {
  if (!mode || mode === 'full-access') return 'allow'

  const toolName = typeof execOrName === 'string' ? execOrName : execOrName.name
  const rawInput = typeof execOrName === 'string' ? undefined : extractDshToolInput(execOrName)
  const parsedMcp = parseDshMcpTool(toolName, rawInput)
  if (parsedMcp !== undefined) {
    const annotations =
      typeof execOrName === 'string'
        ? undefined
        : extractDshToolAnnotations(execOrName, tools)
    const access = classifyDshMcpAccess(parsedMcp, annotations)
    if (access === 'read') return 'allow'
    if (mode === 'plan') return 'deny'
    return 'ask'
  }

  return builtInToolRequiresMetisApproval(mode, toolName) ? 'ask' : 'allow'
}

/**
 * Whether a tool call needs a Metis approval prompt under the given mode.
 * `plan` relies on the read-only sandbox for built-ins and denies non-read-only
 * MCP tools outright; `full-access` never prompts.
 */
export function toolRequiresMetisApproval(
  mode: MetisPermissionMode | undefined,
  toolName: string,
): boolean {
  return decideMetisDshToolPermission(mode, toolName) === 'ask'
}

export function apply(
  ctx: AgentBaseContextLike,
  config: MetisBaseConfig = {},
): void {
  const brandName = config.brandName ?? 'Metis'
  const personaNote = config.personaNote?.trim()
  const scopedPromptRegisteredAgents = new WeakSet<object>()

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (spCtx: Record<string, any>) => {
      const systemPrompt = (safeGetService(spCtx, 'systemPrompt') ??
        safeGetService(ctx, 'systemPrompt') ??
        safeReadServiceProperty(spCtx, 'systemPrompt') ??
        safeReadServiceProperty(ctx, 'systemPrompt')) as
        | DshSystemPromptServiceLike
        | undefined
      if (typeof systemPrompt?.section !== 'function') return

      const lines = [
        `You are an agent operating inside ${brandName}, a personal multi-machine workbench.`,
        'Respect host and METIS_HOME state boundaries (never write hidden platform config into user repositories). Surface key tradeoffs, assumptions, and blindspots clearly.',
        'A permission denial or refusal by the user is final for that intended action; never work around a refusal with another tool, command, or path—ask the user instead.',
      ]
      if (personaNote) lines.push(personaNote)

      systemPrompt.section({
        name: 'metis-identity',
        order: METIS_IDENTITY_SECTION_ORDER,
        text: lines.join('\n'),
        interpolate: false,
      })

      systemPrompt.section({
        name: 'metis-session-policy',
        order: METIS_SESSION_PROMPT_SECTION_ORDER,
        interpolate: false,
        text: (assembleContext: DshPromptAssembleContextLike) => {
          const agent = assembleContext?.agent
          if (!agent || scopedPromptRegisteredAgents.has(agent)) return ''
          const policyProvider = resolveMetisSessionPolicyProvider(ctx)
          if (typeof policyProvider?.getPromptSections !== 'function') return ''
          const sessionId =
            extractDshSessionId(agent.session) ?? extractDshSessionId(agent)
          if (sessionId === undefined) return ''
          const sections = policyProvider.getPromptSections(
            sessionId,
            toPolicyPromptAgentView(agent),
          )
          if (!sections || sections.length === 0) return ''
          return sections
            .map((section) => section.content.trim())
            .filter((content) => content.length > 0)
            .join('\n\n')
        },
      })
    })

    ctx.inject(['tools', 'permissionPresets'], (scope: ToolScopeLike) => {
      if (typeof scope.on !== 'function') return
      const permissionPresets = (safeGetService(scope, 'permissionPresets') ??
        safeGetService(ctx, 'permissionPresets') ??
        safeReadServiceProperty(scope, 'permissionPresets') ??
        safeReadServiceProperty(ctx, 'permissionPresets')) as
        | PermissionPresetsLike
        | undefined
      const toolsService = (safeGetService(scope, 'tools') ??
        safeGetService(ctx, 'tools') ??
        safeReadServiceProperty(scope, 'tools') ??
        safeReadServiceProperty(ctx, 'tools')) as ToolsServiceLike | undefined
      scope.on(
        'tools/pre-execute',
        async (exec, next) => {
          // The outer PTC run_code transport is not a real side effect itself;
          // its nested tool dispatches pass through this gate individually.
          if (
            exec.parent === undefined &&
            exec.name === RESERVED_PTC_TRANSPORT_TOOL
          ) {
            return next()
          }

          // Unified per-session policy hook (4-state decision engine & RoleSpec).
          const policyProvider = resolveMetisSessionPolicyProvider(ctx, scope)
          const sessionId =
            extractDshSessionId(exec.agent?.session) ??
            extractDshSessionId(exec.agent)
          if (
            typeof policyProvider?.evaluateTool === 'function' &&
            sessionId !== undefined
          ) {
            const policyDecision = policyProvider.evaluateTool(sessionId, exec)
            if (policyDecision !== undefined) {
              if (policyDecision.decision === 'allow') {
                return next()
              }
              if (policyDecision.decision === 'deny') {
                return {
                  kind: 'deny',
                  reason:
                    policyDecision.reason ??
                    `session policy denies tool "${exec.name}"`,
                  info: {
                    name: 'PermissionDeniedError',
                    code: 'PERMISSION_DENIED',
                  },
                }
              }
              const downstream = await next()
              if (downstream.kind !== 'allow') return downstream
              const isStrict = policyDecision.decision === 'ask_strict'
              const baseReason =
                policyDecision.reason ??
                (isStrict
                  ? `session policy requires strict confirmation before running tool "${exec.name}"`
                  : `session policy requires approval before running tool "${exec.name}"`)
              const reason =
                isStrict && !baseReason.startsWith('[ask_strict]')
                  ? `[ask_strict] ${baseReason}`
                  : baseReason
              const displayReason =
                policyDecision.displayReason ??
                (isStrict
                  ? {
                      en: `Strict confirmation required before running "${exec.name}".`,
                      zh: `执行高风险工具「${exec.name}」前需进行严格人工确认。`,
                    }
                  : {
                      en: `Session policy requires approval before running "${exec.name}".`,
                      zh: `当前会话策略需经人工确认后才会执行工具「${exec.name}」。`,
                    })
              return {
                kind: 'ask',
                reason,
                displayReason,
              }
            }
          }

          const session = exec.agent?.session
          if (
            session === undefined ||
            typeof permissionPresets?.current !== 'function'
          ) {
            return next()
          }
          const preset = permissionPresets.current(session)
          const mode = permissionModeFromPreset(preset)
          const decision = decideMetisDshToolPermission(mode, exec, toolsService)
          if (decision === 'allow') return next()
          if (decision === 'deny') {
            return {
              kind: 'deny',
              reason: `permission mode "${preset}" denies non-read-only MCP tool "${exec.name}"`,
              info: {
                name: 'PermissionDeniedError',
                code: 'PERMISSION_DENIED',
              },
            }
          }
          const downstream = await next()
          if (downstream.kind !== 'allow') return downstream
          return {
            kind: 'ask',
            reason: `permission mode "${preset}" requires approval before running tool "${exec.name}"`,
            displayReason: {
              en: `Permission mode "${preset}" requires approval before running "${exec.name}".`,
              zh: `当前权限模式需经人工确认后才会执行工具「${exec.name}」。`,
            },
          }
        },
        { prepend: true },
      )
    })
  }

  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', (payload: unknown) => {
      const agent =
        typeof payload === 'object' && payload !== null && 'agent' in payload
          ? (payload as { readonly agent?: DshAgentLike }).agent
          : undefined
      if (!agent) return

      const policyProvider = resolveMetisSessionPolicyProvider(ctx)
      if (!policyProvider) return

      const sessionId =
        extractDshSessionId(agent.session) ?? extractDshSessionId(agent)
      if (sessionId === undefined) return

      if (typeof policyProvider.getDeniedToolNames === 'function') {
        const deniedRaw = policyProvider.getDeniedToolNames(sessionId)
        const agentTools = resolveAgentToolsService(agent)
        if (
          deniedRaw &&
          deniedRaw.length > 0 &&
          typeof agentTools?.restrict === 'function'
        ) {
          const validDenied = filterRestrictableToolNames(
            deniedRaw,
            agentTools,
            agent,
          )
          if (validDenied.length > 0) {
            try {
              agentTools.restrict({ deny: validDenied })
            } catch (error) {
              safeLogWarn(
                ctx,
                `[metis-base] failed to restrict tools for session "${sessionId}": ${
                  error instanceof Error ? error.message : String(error)
                }`,
              )
            }
          }
        }
      }

      if (typeof policyProvider.getPromptSections === 'function') {
        const sections = policyProvider.getPromptSections(
          sessionId,
          toPolicyPromptAgentView(agent),
        )
        const agentSystemPrompt = resolveAgentSystemPromptService(agent)
        if (
          sections &&
          sections.length > 0 &&
          typeof agentSystemPrompt?.section === 'function'
        ) {
          const seenIds = new Set<string>()
          let registeredAny = false
          let orderOffset = 0
          for (const section of sections) {
            const sectionId = nonEmptyTrimmedString(section.id)
            const content = section.content.trim()
            if (!sectionId || !content || seenIds.has(sectionId)) continue
            seenIds.add(sectionId)
            try {
              agentSystemPrompt.section({
                name: sectionId,
                order: METIS_SESSION_PROMPT_SECTION_ORDER + orderOffset,
                text: content,
                interpolate: false,
              })
              registeredAny = true
              orderOffset += 1
            } catch (error) {
              safeLogWarn(
                ctx,
                `[metis-base] failed to register prompt section "${sectionId}" for session "${sessionId}": ${
                  error instanceof Error ? error.message : String(error)
                }`,
              )
            }
          }
          if (registeredAny) {
            scopedPromptRegisteredAgents.add(agent)
          }
        }
      }
    })
  }
}
