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
const METIS_WORK_SIGNAL_TOOLS = new Set(['work_signal'])
const METIS_WORK_WRITE_TOOLS = new Set(['work_mutate'])
const METIS_CONFIG_PROPOSE_TOOL = 'config_propose'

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
    if (METIS_WORK_READ_TOOLS.has(toolLower) || METIS_WORK_SIGNAL_TOOLS.has(toolLower)) {
      return 'read'
    }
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

export interface MetisNativeToolCallContext {
  readonly sessionId: string
  readonly cwd?: string
  readonly signal?: AbortSignal
}

export interface MetisNativeToolResult {
  readonly result: unknown
  readonly isError?: boolean
}

export type MetisDelegationToolName =
  | 'agent_spawn'
  | 'agent_send'
  | 'agent_status'
  | 'agent_cancel'

export type MetisConfigToolName = 'config_read' | 'config_propose'

export type MetisWorkToolName = 'work_query' | 'work_mutate' | 'work_recall' | 'work_signal'

export type MetisSkillsToolName = 'skill_load' | 'skill_run'

export interface MetisSkillsServiceLike {
  callTool(
    ctx: MetisNativeToolCallContext,
    tool: MetisSkillsToolName,
    args: Record<string, unknown>,
  ): Promise<MetisNativeToolResult>
  shouldExposeSkillRun?(sessionId: string, cwd?: string): boolean
}

export interface MetisDelegationServiceLike {
  callTool(
    ctx: MetisNativeToolCallContext,
    tool: MetisDelegationToolName,
    args: Record<string, unknown>,
  ): Promise<MetisNativeToolResult>
}

export interface MetisWorkToolDefinitionLike {
  readonly name: MetisWorkToolName
  readonly description: string
  readonly inputSchema?: Readonly<Record<string, unknown>>
  readonly parameters?: Readonly<Record<string, unknown>>
}

export interface MetisWorkServiceLike {
  callTool(
    ctx: MetisNativeToolCallContext,
    tool: MetisWorkToolName,
    args: Record<string, unknown>,
  ): Promise<MetisNativeToolResult>
  getToolDefinitionsForSession?(sessionId: string): readonly MetisWorkToolDefinitionLike[] | undefined
}

export interface MetisConfigProposePreview {
  readonly configOp?: string
  readonly targetLabel?: string
  readonly diff?: string
  readonly valid?: boolean
  readonly error?: string
}

export interface MetisConfigServiceLike {
  callTool(
    ctx: MetisNativeToolCallContext,
    tool: MetisConfigToolName,
    args: Record<string, unknown>,
  ): Promise<MetisNativeToolResult>
  previewPropose?(
    args: Record<string, unknown>,
    opts?: { readonly cwd?: string },
  ): MetisConfigProposePreview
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
  readonly getSessionCapabilities?: (sessionId: string) => readonly string[] | undefined
  readonly getSessionOrigin?: (sessionId: string) => string | undefined
  readonly onPolicyChanged?: (listener: (sessionId: string) => void) => () => void
}

export interface DshNativeToolOutputDefinitionLike {
  readonly schema: Record<string, unknown>
  render(
    args: unknown,
    value: unknown,
  ): readonly { readonly type: 'text'; readonly text: string }[]
}

export interface DshNativeToolRunContextLike {
  readonly callId?: string
  readonly name?: string
  readonly agent?: DshAgentLike
  readonly signal?: AbortSignal
}

export interface DshNativeToolDefinitionLike {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: DshNativeToolOutputDefinitionLike
  execute(args: unknown, exec: DshNativeToolRunContextLike): Promise<unknown>
  isConcurrencySafe?(args: unknown): boolean
  presentCall?(args: unknown):
    | {
        readonly card: 'generic'
        readonly title: string
        readonly kind?:
          | 'read'
          | 'edit'
          | 'delete'
          | 'move'
          | 'search'
          | 'execute'
          | 'fetch'
          | 'other'
        readonly rawInput?: unknown
      }
    | undefined
}

export interface ApprovalRequestLike {
  readonly agent?: DshAgentLike
  readonly toolName?: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly signal?: AbortSignal
  strict?: true
  command?: string
  diffPreview?: string
  title?: string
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
  register?(definition: DshNativeToolDefinitionLike): unknown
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
  readonly workingDirectory?: { get?(session: unknown): unknown }
  readonly metisSessionPolicy?: MetisSessionPolicyProvider
  readonly metisDelegationService?: MetisDelegationServiceLike
  readonly metisConfigService?: MetisConfigServiceLike
  readonly metisWorkService?: MetisWorkServiceLike
  readonly metisSkillsService?: MetisSkillsServiceLike
  get?(serviceName: string): unknown
}

export interface DshAgentLike {
  readonly id?: string
  readonly session?: unknown
  readonly cwd?: string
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
  readonly metisDelegationService?: MetisDelegationServiceLike
  readonly metisConfigService?: MetisConfigServiceLike
  readonly metisWorkService?: MetisWorkServiceLike
  readonly metisSkillsService?: MetisSkillsServiceLike
  readonly agents?: { get?(sessionId: string): DshAgentLike | undefined }
  readonly workingDirectory?: { get?(session: unknown): unknown }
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
  readonly callId?: string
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
  readonly signal?: AbortSignal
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

export type PreToolDecisionLike =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string; readonly info?: ToolErrorInfoLike }
  | { readonly kind: 'cancel' }
  | {
      readonly kind: 'ask'
      readonly reason?: string
      readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
      readonly strict?: true
      readonly command?: string
      readonly diffPreview?: string
      readonly title?: string
    }

interface ToolScopeLike {
  readonly metisSessionPolicy?: MetisSessionPolicyProvider
  readonly metisDelegationService?: MetisDelegationServiceLike
  readonly metisConfigService?: MetisConfigServiceLike
  readonly metisWorkService?: MetisWorkServiceLike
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
const MAX_TRACKED_LIVE_AGENTS = 512
const METIS_AGENT_BASE_POLICY_MANAGED_SYMBOL = Symbol.for('metis.agentBase.policyManaged')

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

function isDelegationServiceLike(value: unknown): value is MetisDelegationServiceLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly callTool?: unknown }).callTool === 'function'
  )
}

function isConfigServiceLike(value: unknown): value is MetisConfigServiceLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly callTool?: unknown }).callTool === 'function'
  )
}

function isWorkServiceLike(value: unknown): value is MetisWorkServiceLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly callTool?: unknown }).callTool === 'function'
  )
}

function isSkillsServiceLike(value: unknown): value is MetisSkillsServiceLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly callTool?: unknown }).callTool === 'function'
  )
}

function isWorkingDirectoryServiceLike(
  value: unknown,
): value is { readonly get: (session: unknown) => unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly get?: unknown }).get === 'function'
  )
}

function resolveOptionalService<T extends object>(
  serviceName: string,
  ctx: AgentBaseContextLike,
  scope?: { get?(serviceName: string): unknown },
  guard?: (value: unknown) => value is T,
): T | undefined {
  const matches = (value: unknown): value is T =>
    typeof value === 'object' &&
    value !== null &&
    (guard === undefined || guard(value))

  const fromScopeGet = safeGetService(scope, serviceName)
  if (matches(fromScopeGet)) {
    return fromScopeGet
  }
  const fromCtxGet = safeGetService(ctx, serviceName)
  if (matches(fromCtxGet)) {
    return fromCtxGet
  }
  const fromScopeProp = safeReadServiceProperty(scope, serviceName)
  if (matches(fromScopeProp)) {
    return fromScopeProp
  }
  const fromCtxProp = safeReadServiceProperty(ctx, serviceName)
  if (matches(fromCtxProp)) {
    return fromCtxProp
  }
  return undefined
}

function resolveMetisSessionPolicyProvider(
  ctx: AgentBaseContextLike,
  scope?: {
    readonly metisSessionPolicy?: MetisSessionPolicyProvider
    get?(serviceName: string): unknown
  },
): MetisSessionPolicyProvider | undefined {
  return resolveOptionalService<MetisSessionPolicyProvider>(
    'metisSessionPolicy',
    ctx,
    scope,
    isPolicyProviderLike,
  )
}

function resolveMetisDelegationService(
  ctx: AgentBaseContextLike,
  scope?: {
    readonly metisDelegationService?: MetisDelegationServiceLike
    get?(serviceName: string): unknown
  },
): MetisDelegationServiceLike | undefined {
  return resolveOptionalService<MetisDelegationServiceLike>(
    'metisDelegationService',
    ctx,
    scope,
    isDelegationServiceLike,
  )
}

function resolveMetisConfigService(
  ctx: AgentBaseContextLike,
  scope?: {
    readonly metisConfigService?: MetisConfigServiceLike
    get?(serviceName: string): unknown
  },
): MetisConfigServiceLike | undefined {
  return resolveOptionalService<MetisConfigServiceLike>(
    'metisConfigService',
    ctx,
    scope,
    isConfigServiceLike,
  )
}

function resolveMetisWorkService(
  ctx: AgentBaseContextLike,
  scope?: {
    readonly metisWorkService?: MetisWorkServiceLike
    get?(serviceName: string): unknown
  },
): MetisWorkServiceLike | undefined {
  return resolveOptionalService<MetisWorkServiceLike>(
    'metisWorkService',
    ctx,
    scope,
    isWorkServiceLike,
  )
}

function resolveMetisSkillsService(
  ctx: AgentBaseContextLike,
  scope?: {
    readonly metisSkillsService?: MetisSkillsServiceLike
    get?(serviceName: string): unknown
  },
): MetisSkillsServiceLike | undefined {
  return resolveOptionalService<MetisSkillsServiceLike>(
    'metisSkillsService',
    ctx,
    scope,
    isSkillsServiceLike,
  )
}

function resolveAgentCwd(
  ctx: AgentBaseContextLike,
  agent: DshAgentLike | undefined,
): string | undefined {
  const session = agent?.session
  if (session !== undefined) {
    const workingDirectory = resolveOptionalService(
      'workingDirectory',
      ctx,
      agent?.ctx,
      isWorkingDirectoryServiceLike,
    )
    if (workingDirectory !== undefined) {
      try {
        const resolved = nonEmptyTrimmedString(workingDirectory.get(session))
        if (resolved !== undefined) return resolved
      } catch {
        // Fall back to static session/agent cwd hints.
      }
    }
  }
  if (typeof session === 'object' && session !== null) {
    const record = session as Record<string, unknown>
    const sessionCwd = nonEmptyTrimmedString(record.cwd)
    if (sessionCwd !== undefined) return sessionCwd
    if (typeof record.header === 'object' && record.header !== null) {
      const headerCwd = nonEmptyTrimmedString(
        (record.header as Record<string, unknown>).cwd,
      )
      if (headerCwd !== undefined) return headerCwd
    }
  }
  return nonEmptyTrimmedString(agent?.cwd)
}

const NATIVE_TOOL_OUTPUT_SCHEMA: Record<string, unknown> = {
  description: 'Structured JSON result returned by the Metis host service.',
}

function toLosslessJsonValue(value: unknown): unknown {
  if (value === undefined) return null
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return 0
    if (!Number.isFinite(value)) return String(value)
    return value
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value
  }
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return null
    return JSON.parse(serialized) as unknown
  } catch {
    return String(value)
  }
}

function formatNativeToolError(toolName: string, result: unknown): string {
  const direct = nonEmptyTrimmedString(result)
  if (direct !== undefined) return direct
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
    const record = result as Record<string, unknown>
    const fromError = nonEmptyTrimmedString(record.error)
    if (fromError !== undefined) return fromError
    const fromMessage = nonEmptyTrimmedString(record.message)
    if (fromMessage !== undefined) return fromMessage
  }
  try {
    const serialized = JSON.stringify(result)
    if (serialized && serialized !== 'null' && serialized !== '{}') {
      return serialized
    }
  } catch {
    // Fall through to generic message.
  }
  return `Tool "${toolName}" failed`
}

function renderNativeToolOutput(
  _args: unknown,
  value: unknown,
): readonly { readonly type: 'text'; readonly text: string }[] {
  const text =
    typeof value === 'string' ? value : JSON.stringify(value ?? null)
  return [{ type: 'text', text }]
}

interface NativeToolSpec<TName extends string> {
  readonly name: TName
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly concurrencySafe?: boolean
  readonly presentCall?: DshNativeToolDefinitionLike['presentCall']
}

const METIS_DELEGATION_TOOL_SPECS: readonly NativeToolSpec<MetisDelegationToolName>[] =
  [
    {
      name: 'agent_spawn',
      description:
        'Spawn a child agent session under a permitted role from the delegation roster (async by default; use wait_ms for soft wait or wait=true for hard wait).',
      parameters: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description: 'Target role ID from the active delegation roster.',
          },
          prompt: {
            type: 'string',
            description:
              'Structured 6-field task brief (Goal, Expected Deliverables, Scope Boundaries, Must Follow, Must Not Do, Context).',
          },
          title: {
            type: 'string',
            description: 'Optional display title for the child session.',
          },
          cwd: {
            type: 'string',
            description: 'Optional working directory for the child session.',
          },
          wait: {
            type: 'boolean',
            description: 'Hard sync wait until the child settles or timeout_ms cancels it (default false).',
          },
          wait_ms: {
            type: 'integer',
            description: 'Soft wait in milliseconds (returns running without cancelling on expiry).',
          },
          timeout_ms: {
            type: 'integer',
            description: 'Optional hard wait timeout in milliseconds (used with wait=true).',
          },
          notify_on_complete: {
            type: 'boolean',
            description: 'Automatically wake the parent session when the background child settles (default true).',
          },
          mode: {
            type: 'string',
            enum: ['one_shot', 'continuable'],
            description: 'Lifecycle mode (default "one_shot"; pass "continuable" to follow up with agent_send).',
          },
          output_path: {
            type: 'string',
            description: 'Optional workspace path to mirror generated child file artifacts.',
          },
          model: {
            type: 'string',
            description: 'Optional model override for the child session.',
          },
          work_id: {
            type: 'string',
            description:
              'Optional Work item ID (wrk_...) to bind the child session and record its execution Run (automatically inherited when caller is already bound to a Work item).',
          },
        },
        required: ['role', 'prompt'],
      },
      presentCall(args) {
        const record = readObjectRecord(args)
        const role = nonEmptyTrimmedString(record?.role)
        return {
          card: 'generic',
          kind: 'other',
          title: role ? `Spawn ${role}` : 'Spawn subagent',
          ...(record?.title !== undefined ? { rawInput: record.title } : {}),
        }
      },
    },
    {
      name: 'agent_send',
      description:
        'Send a follow-up prompt to an existing continuable child agent session.',
      parameters: {
        type: 'object',
        properties: {
          child_session_id: {
            type: 'string',
            description: 'Target child session ID.',
          },
          prompt: {
            type: 'string',
            description: 'Follow-up prompt to deliver to the child session.',
          },
          wait: {
            type: 'boolean',
            description: 'Hard sync wait for the child turn to complete before returning.',
          },
          wait_ms: {
            type: 'integer',
            description: 'Soft wait in milliseconds (returns running without cancelling on expiry).',
          },
          timeout_ms: {
            type: 'integer',
            description: 'Optional hard wait timeout in milliseconds (used with wait=true).',
          },
          notify_on_complete: {
            type: 'boolean',
            description: 'Automatically wake the parent session when this turn settles (default true).',
          },
        },
        required: ['child_session_id', 'prompt'],
      },
      presentCall(args) {
        const record = readObjectRecord(args)
        const childId = nonEmptyTrimmedString(record?.child_session_id)
        return {
          card: 'generic',
          kind: 'other',
          title: childId ? `Message ${childId}` : 'Message subagent',
        }
      },
    },
    {
      name: 'agent_status',
      description:
        'Inspect or wait for the status and paginated output of spawned child agent sessions.',
      parameters: {
        type: 'object',
        properties: {
          child_session_id: {
            type: 'string',
            description: 'Optional child session ID to inspect or wait on.',
          },
          include_completed: {
            type: 'boolean',
            description: 'Include completed child sessions in the listing.',
          },
          wait_ms: {
            type: 'integer',
            description: 'Block up to wait_ms milliseconds for completion (single child or wait-any in list mode).',
          },
          offset: {
            type: 'integer',
            description: 'UTF-8 byte offset into the child reply for lossless pagination.',
          },
          limit_bytes: {
            type: 'integer',
            description: 'Maximum UTF-8 reply bytes to return in this page.',
          },
        },
      },
      concurrencySafe: true,
      presentCall(args) {
        const record = readObjectRecord(args)
        const childId = nonEmptyTrimmedString(record?.child_session_id)
        return {
          card: 'generic',
          kind: 'read',
          title: childId ? `Check status of ${childId}` : 'Check subagent status',
        }
      },
    },
    {
      name: 'agent_cancel',
      description: 'Cancel an active child agent session.',
      parameters: {
        type: 'object',
        properties: {
          child_session_id: {
            type: 'string',
            description: 'Child session ID to cancel.',
          },
        },
        required: ['child_session_id'],
      },
      presentCall(args) {
        const record = readObjectRecord(args)
        const childId = nonEmptyTrimmedString(record?.child_session_id)
        return {
          card: 'generic',
          kind: 'delete',
          title: childId ? `Cancel ${childId}` : 'Cancel subagent',
        }
      },
    },
  ]

const METIS_CONFIG_TOOL_SPECS: readonly NativeToolSpec<MetisConfigToolName>[] = [
  {
    name: 'config_read',
    description:
      'Read Metis host configuration (roles, a specific role, permissions baseline, environment settings, or managed Agent Skills).',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['roles', 'role', 'permissions', 'env', 'skills', 'skill'],
          description: 'Configuration resource to read.',
        },
        role_id: {
          type: 'string',
          description: 'Role ID when target is "role".',
        },
        skill_name: {
          type: 'string',
          description: 'Skill name when target is "skill".',
        },
      },
      required: ['target'],
    },
    concurrencySafe: true,
    presentCall(args) {
      const record = readObjectRecord(args)
      const target = nonEmptyTrimmedString(record?.target)
      const roleId = nonEmptyTrimmedString(record?.role_id)
      const skillName = nonEmptyTrimmedString(record?.skill_name)
      return {
        card: 'generic',
        kind: 'read',
        title:
          target === 'role' && roleId
            ? `Read role "${roleId}"`
            : target === 'skill' && skillName
              ? `Read skill "${skillName}"`
              : target
                ? `Read config (${target})`
                : 'Read configuration',
      }
    },
  },
  {
    name: 'config_propose',
    description:
      'Propose a validated Metis configuration update (role, permissions, env, or user skill) for strict user diff approval before applying.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['role', 'permissions', 'env', 'skill'],
          description: 'Configuration resource to update.',
        },
        action: {
          type: 'string',
          enum: ['upsert', 'delete', 'set_enabled'],
          description: 'Mutation action to propose.',
        },
        role_id: {
          type: 'string',
          description: 'Target role ID when target is "role".',
        },
        skill_name: {
          type: 'string',
          description: 'Target skill name when target is "skill".',
        },
        data: {
          type: 'object',
          additionalProperties: true,
          description: 'Configuration payload for upsert or set_enabled actions.',
        },
        summary: {
          type: 'string',
          description: 'Short human-readable summary of the proposed change.',
        },
      },
      required: ['target', 'action'],
    },
    presentCall(args) {
      const record = readObjectRecord(args)
      const summary = nonEmptyTrimmedString(record?.summary)
      const target = nonEmptyTrimmedString(record?.target)
      const action = nonEmptyTrimmedString(record?.action)
      return {
        card: 'generic',
        kind: 'edit',
        title:
          summary ??
          (target && action
            ? `Propose config ${action} (${target})`
            : 'Propose configuration change'),
      }
    },
  },
]

const METIS_SKILLS_TOOL_SPECS: readonly NativeToolSpec<MetisSkillsToolName>[] = [
  {
    name: 'skill_load',
    description:
      'Load a Metis Agent Skill body (SKILL.md) or a relative reference/asset file within that skill.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Skill name from <available_skills>.',
        },
        resource_path: {
          type: 'string',
          description: 'Optional relative path (e.g. references/guide.md) to read.',
        },
        offset: {
          type: 'integer',
          description: 'Optional byte offset when paginating a resource file.',
        },
        limit_bytes: {
          type: 'integer',
          description: 'Optional byte limit when paginating a resource file.',
        },
      },
      required: ['name'],
    },
    concurrencySafe: true,
    presentCall(args) {
      const record = readObjectRecord(args)
      const name = nonEmptyTrimmedString(record?.name)
      const resourcePath = nonEmptyTrimmedString(record?.resource_path)
      return {
        card: 'generic',
        kind: 'read',
        title:
          name && resourcePath
            ? `Read skill resource "${name}/${resourcePath}"`
            : name
              ? `Load skill "${name}"`
              : 'Load skill',
      }
    },
  },
  {
    name: 'skill_run',
    description:
      'Execute a bundled script under scripts/ of an allowed Metis Agent Skill with shell:false argv isolation.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Skill name.',
        },
        script: {
          type: 'string',
          description: 'Relative script path under scripts/ (e.g. scripts/run.py).',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Literal argv arguments passed without shell expansion.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory.',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional execution timeout in milliseconds.',
        },
      },
      required: ['name', 'script'],
    },
    presentCall(args) {
      const record = readObjectRecord(args)
      const name = nonEmptyTrimmedString(record?.name)
      const script = nonEmptyTrimmedString(record?.script)
      return {
        card: 'generic',
        kind: 'execute',
        title:
          name && script ? `Run skill script "${name} · ${script}"` : 'Run skill script',
      }
    },
  },
]

export const METIS_WORK_TOOL_SPECS: readonly NativeToolSpec<MetisWorkToolName>[] = [
  {
    name: 'work_query',
    description: 'Query work, list, frontier, or graph.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['show', 'list', 'frontier', 'graph'] },
        workId: { type: 'string' },
        status: { type: 'array', items: { type: 'string' } },
        project: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['op'],
    },
    concurrencySafe: true,
    presentCall(args) {
      const record = readObjectRecord(args)
      const op = nonEmptyTrimmedString(record?.op)
      return {
        card: 'generic',
        kind: 'read',
        title: op ? `Work query (${op})` : 'Work query',
      }
    },
  },
  {
    name: 'work_mutate',
    description: 'Mutate work/edges.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['create', 'update', 'transition', 'edge'] },
        workId: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        livingSpec: { type: 'string' },
        status: { type: 'string', enum: ['shaping', 'plan_review', 'ready', 'active', 'blocked', 'review'] },
        acceptance: { type: 'array', items: { type: 'string' } },
        parentId: { type: 'string' },
        toWorkId: { type: 'string' },
        edgeKind: {
          type: 'string',
          enum: ['parent_of', 'blocks', 'supersedes', 'contradicts', 'discovered_from', 'relates_to'],
        },
        remove: { type: 'boolean' },
        reason: { type: 'string' },
        rev: { type: 'integer' },
      },
      required: ['op'],
    },
    presentCall(args) {
      const record = readObjectRecord(args)
      const op = nonEmptyTrimmedString(record?.op)
      return {
        card: 'generic',
        kind: 'edit',
        title: op ? `Work mutate (${op})` : 'Work mutate',
      }
    },
  },
  {
    name: 'work_recall',
    description: 'Recall memory/artifact/events/run.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['search', 'artifact', 'events', 'run'] },
        workId: { type: 'string' },
        targetId: { type: 'string' },
        query: { type: 'string' },
        layer: { type: 'string', enum: ['l1', 'l2', 'l3'] },
        afterSeq: { type: 'integer' },
        maxBytes: { type: 'integer' },
        limit: { type: 'integer' },
      },
      required: ['op'],
    },
    concurrencySafe: true,
    presentCall(args) {
      const record = readObjectRecord(args)
      const op = nonEmptyTrimmedString(record?.op)
      return {
        card: 'generic',
        kind: 'read',
        title: op ? `Work recall (${op})` : 'Work recall',
      }
    },
  },
  {
    name: 'work_signal',
    description: 'Emit work signal or artifact.',
    parameters: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: [
            'stage_ready',
            'needs_input',
            'propose_split',
            'report_blocker',
            'report_artifact',
            'update_spec',
          ],
        },
        workId: { type: 'string' },
        summary: { type: 'string' },
        targetStage: { type: 'string', enum: ['plan_review', 'ready', 'active', 'review'] },
        // Matches work-core `orchestrator` policy byte-for-byte; `review` / `verdict`
        // are dynamically injected only for independent reviewer/audit roles via
        // `workService.getToolDefinitionsForSession`.
        artifactKind: {
          type: 'string',
          enum: ['spec', 'decision', 'proof', 'note', 'lesson', 'digest'],
        },
        title: { type: 'string' },
        path: { type: 'string' },
        content: { type: 'string' },
        l2: { type: 'object' },
        blockerWorkId: { type: 'string' },
        nonBlocking: { type: 'boolean' },
        children: { type: 'array', items: { type: 'object' } },
        livingSpec: { type: 'string' },
        acceptance: { type: 'array', items: { type: 'string' } },
        expectedOutputs: { type: 'array', items: { type: 'object' } },
      },
      required: ['op'],
    },
    presentCall(args) {
      const record = readObjectRecord(args)
      const op = nonEmptyTrimmedString(record?.op)
      return {
        card: 'generic',
        kind: 'other',
        title: op ? `Work signal (${op})` : 'Work signal',
      }
    },
  },
]

const METIS_WORK_TOOL_SPEC_BY_NAME: ReadonlyMap<
  MetisWorkToolName,
  NativeToolSpec<MetisWorkToolName>
> = new Map(METIS_WORK_TOOL_SPECS.map((spec) => [spec.name, spec]))

function resolveDynamicWorkToolSpecs(
  workService: MetisWorkServiceLike,
  sessionId: string,
  ctx: AgentBaseContextLike,
): readonly NativeToolSpec<MetisWorkToolName>[] {
  if (typeof workService.getToolDefinitionsForSession !== 'function') {
    return METIS_WORK_TOOL_SPECS
  }
  try {
    const dynamicDefs = workService.getToolDefinitionsForSession(sessionId)
    if (!Array.isArray(dynamicDefs)) {
      return METIS_WORK_TOOL_SPECS
    }
    const specs: NativeToolSpec<MetisWorkToolName>[] = []
    const seen = new Set<string>()
    for (const def of dynamicDefs) {
      if (!def || typeof def !== 'object') continue
      const base = METIS_WORK_TOOL_SPEC_BY_NAME.get(def.name)
      if (!base || seen.has(def.name)) continue
      seen.add(def.name)
      const rawParams = def.inputSchema ?? def.parameters
      const parameters =
        rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
          ? (rawParams as Record<string, unknown>)
          : base.parameters
      specs.push({
        name: base.name,
        description:
          typeof def.description === 'string' && def.description.trim().length > 0
            ? def.description
            : base.description,
        parameters,
        ...(base.concurrencySafe !== undefined ? { concurrencySafe: base.concurrencySafe } : {}),
        ...(base.presentCall !== undefined ? { presentCall: base.presentCall } : {}),
      })
    }
    return specs
  } catch (error) {
    safeLogWarn(
      ctx,
      `[metis-base] failed to resolve dynamic work tool definitions for session "${sessionId}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return METIS_WORK_TOOL_SPECS
  }
}

function requiredCapabilityForWorkTool(tool: MetisWorkToolName): 'work.read' | 'work.signal' | 'work.mutate' {
  if (tool === 'work_mutate') return 'work.mutate'
  if (tool === 'work_signal') return 'work.signal'
  return 'work.read'
}

function buildNativeToolDefinition<TName extends string>(
  spec: NativeToolSpec<TName>,
  ctx: AgentBaseContextLike,
  fallbackSessionId: string,
  fallbackAgent: DshAgentLike,
  invoke: (
    callCtx: MetisNativeToolCallContext,
    tool: TName,
    args: Record<string, unknown>,
  ) => Promise<MetisNativeToolResult>,
): DshNativeToolDefinitionLike {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: NATIVE_TOOL_OUTPUT_SCHEMA,
      render: renderNativeToolOutput,
    },
    ...(spec.concurrencySafe === true
      ? { isConcurrencySafe: () => true }
      : {}),
    ...(spec.presentCall !== undefined ? { presentCall: spec.presentCall } : {}),
    async execute(args: unknown, exec?: DshNativeToolRunContextLike): Promise<unknown> {
      const activeAgent = exec?.agent ?? fallbackAgent
      const sessionId =
        extractDshSessionId(activeAgent?.session) ??
        extractDshSessionId(activeAgent) ??
        fallbackSessionId
      const cwd = resolveAgentCwd(ctx, activeAgent)
      const callCtx: MetisNativeToolCallContext = {
        sessionId,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
      }
      const parsedArgs = readObjectRecord(args)
      const normalizedArgs: Record<string, unknown> =
        parsedArgs !== undefined ? { ...parsedArgs } : {}
      const outcome = await invoke(callCtx, spec.name, normalizedArgs)
      if (outcome?.isError === true) {
        throw new Error(formatNativeToolError(spec.name, outcome.result))
      }
      return toLosslessJsonValue(outcome?.result)
    },
  }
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
  const toolName = typeof execOrName === 'string' ? execOrName : execOrName.name
  const strippedToolName = stripVendorNamespace(toolName)
  if (strippedToolName === METIS_CONFIG_PROPOSE_TOOL) {
    return mode === 'plan' ? 'deny' : 'ask'
  }
  if (!mode || mode === 'full-access') return 'allow'
  const strippedLower = strippedToolName.toLowerCase()
  if (METIS_WORK_READ_TOOLS.has(strippedLower) || METIS_WORK_SIGNAL_TOOLS.has(strippedLower)) {
    return 'allow'
  }
  if (METIS_WORK_WRITE_TOOLS.has(strippedLower)) {
    return mode === 'plan' ? 'deny' : 'ask'
  }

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

interface PendingApprovalEnrichment {
  readonly strict?: true
  readonly command?: string
  readonly diffPreview?: string
  readonly title?: string
  readonly expiresAtMs: number
}

const PENDING_APPROVAL_TTL_MS = 5 * 60 * 1000
const MAX_PENDING_APPROVAL_ENTRIES = 256

export function apply(
  ctx: AgentBaseContextLike,
  config: MetisBaseConfig = {},
): void {
  const brandName = config.brandName ?? 'Metis'
  const personaNote = config.personaNote?.trim()
  const scopedPromptRegisteredAgents = new WeakSet<object>()
  const agentPolicyDisposers = new WeakMap<
    object,
    {
      readonly restrict: (() => void)[]
      readonly nativeTools: (() => void)[]
      readonly prompt: (() => void)[]
    }
  >()
  const trackedAgentsBySessionId = new Map<string, DshAgentLike>()
  const subscribedPolicyProviders = new WeakSet<object>()
  const pendingApprovalByCallId = new Map<string, PendingApprovalEnrichment>()
  const pendingApprovalByFallbackKey = new Map<
    string,
    PendingApprovalEnrichment[]
  >()

  const disposeRecordedCallbacks = (callbacks: (() => void)[]): void => {
    for (let i = callbacks.length - 1; i >= 0; i -= 1) {
      try {
        callbacks[i]?.()
      } catch {
        // Best-effort cleanup of stale DSH tool/restrict/prompt registrations.
      }
    }
    callbacks.length = 0
  }

  const recordTrackedAgent = (sessionId: string, agent: DshAgentLike): void => {
    if (trackedAgentsBySessionId.has(sessionId)) {
      trackedAgentsBySessionId.delete(sessionId)
    }
    trackedAgentsBySessionId.set(sessionId, agent)
    while (trackedAgentsBySessionId.size > MAX_TRACKED_LIVE_AGENTS) {
      const oldest = trackedAgentsBySessionId.keys().next().value
      if (oldest === undefined) break
      trackedAgentsBySessionId.delete(oldest)
    }
  }

  const resolveTrackedLiveAgent = (sessionId: string): DshAgentLike | undefined => {
    const tracked = trackedAgentsBySessionId.get(sessionId)
    if (tracked) return tracked
    const agentsSvc = (safeGetService(ctx, 'agents') ??
      safeReadServiceProperty(ctx, 'agents')) as
      | { get?(id: string): DshAgentLike | undefined }
      | undefined
    if (typeof agentsSvc?.get === 'function') {
      try {
        return agentsSvc.get(sessionId)
      } catch {
        return undefined
      }
    }
    return undefined
  }

  const pruneExpiredApprovals = (nowMs: number): void => {
    for (const [key, entry] of pendingApprovalByCallId) {
      if (entry.expiresAtMs <= nowMs) pendingApprovalByCallId.delete(key)
    }
    for (const [key, queue] of pendingApprovalByFallbackKey) {
      const remaining = queue.filter((entry) => entry.expiresAtMs > nowMs)
      if (remaining.length === 0) {
        pendingApprovalByFallbackKey.delete(key)
      } else if (remaining.length !== queue.length) {
        pendingApprovalByFallbackKey.set(key, remaining)
      }
    }
  }

  const recordPendingApproval = (
    exec: ToolExecutionLike,
    sessionId: string | undefined,
    enrichment: Omit<PendingApprovalEnrichment, 'expiresAtMs'>,
  ): void => {
    if (
      enrichment.strict !== true &&
      enrichment.command === undefined &&
      enrichment.diffPreview === undefined &&
      enrichment.title === undefined
    ) {
      return
    }
    const nowMs = Date.now()
    pruneExpiredApprovals(nowMs)
    const entry: PendingApprovalEnrichment = {
      ...enrichment,
      expiresAtMs: nowMs + PENDING_APPROVAL_TTL_MS,
    }
    const callId = nonEmptyTrimmedString(exec.callId)
    if (callId !== undefined) {
      if (pendingApprovalByCallId.size >= MAX_PENDING_APPROVAL_ENTRIES) {
        const oldestKey = pendingApprovalByCallId.keys().next().value
        if (oldestKey !== undefined) pendingApprovalByCallId.delete(oldestKey)
      }
      pendingApprovalByCallId.set(callId, entry)
      exec.signal?.addEventListener(
        'abort',
        () => {
          if (pendingApprovalByCallId.get(callId) === entry) {
            pendingApprovalByCallId.delete(callId)
          }
        },
        { once: true },
      )
      return
    }

    const fallbackKey = `${sessionId ?? ''}:${exec.name}`
    const queue = pendingApprovalByFallbackKey.get(fallbackKey) ?? []
    queue.push(entry)
    while (queue.length > MAX_PENDING_APPROVAL_ENTRIES) queue.shift()
    pendingApprovalByFallbackKey.set(fallbackKey, queue)
    exec.signal?.addEventListener(
      'abort',
      () => {
        const current = pendingApprovalByFallbackKey.get(fallbackKey)
        if (!current) return
        const idx = current.indexOf(entry)
        if (idx >= 0) current.splice(idx, 1)
        if (current.length === 0) pendingApprovalByFallbackKey.delete(fallbackKey)
      },
      { once: true },
    )
  }

  const consumePendingApproval = (
    req: ApprovalRequestLike,
  ): PendingApprovalEnrichment | undefined => {
    const nowMs = Date.now()
    pruneExpiredApprovals(nowMs)
    const callId = nonEmptyTrimmedString(req.callId)
    if (callId !== undefined) {
      const matched = pendingApprovalByCallId.get(callId)
      if (matched !== undefined) {
        pendingApprovalByCallId.delete(callId)
        return matched
      }
    }
    const sessionId =
      extractDshSessionId(req.agent?.session) ?? extractDshSessionId(req.agent)
    const toolName = nonEmptyTrimmedString(req.toolName)
    if (toolName !== undefined) {
      const fallbackKey = `${sessionId ?? ''}:${toolName}`
      const queue = pendingApprovalByFallbackKey.get(fallbackKey)
      if (queue && queue.length > 0) {
        const matched = queue.shift()
        if (queue.length === 0) pendingApprovalByFallbackKey.delete(fallbackKey)
        return matched
      }
    }
    return undefined
  }

  const enrichApprovalRequest = (req: unknown): void => {
    if (typeof req !== 'object' || req === null) return
    const approvalReq = req as ApprovalRequestLike
    const pending = consumePendingApproval(approvalReq)
    const isStrictFromReason =
      typeof approvalReq.reason === 'string' &&
      approvalReq.reason.includes('[ask_strict]')
    const isStrict = pending?.strict === true || isStrictFromReason
    try {
      if (isStrict) {
        approvalReq.strict = true
      }
      if (pending?.command !== undefined) {
        approvalReq.command = pending.command
      }
      if (pending?.diffPreview !== undefined) {
        approvalReq.diffPreview = pending.diffPreview
      }
      if (pending?.title !== undefined) {
        approvalReq.title = pending.title
      }
    } catch {
      // Ignore frozen or non-extensible approval request objects in mock callers.
    }
  }

  const resolveConfigProposePreview = (
    exec: ToolExecutionLike,
    scope: ToolScopeLike,
  ): MetisConfigProposePreview | undefined => {
    const configService = resolveMetisConfigService(ctx, scope)
    if (typeof configService?.previewPropose !== 'function') return undefined
    const parsedArgs = readObjectRecord(extractDshToolInput(exec))
    const args: Record<string, unknown> =
      parsedArgs !== undefined ? { ...parsedArgs } : {}
    try {
      const agentCwd = resolveAgentCwd(ctx, exec.agent)
      return configService.previewPropose(args, agentCwd ? { cwd: agentCwd } : undefined)
    } catch (error) {
      return {
        valid: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  const buildAskDecision = (options: {
    readonly exec: ToolExecutionLike
    readonly sessionId: string | undefined
    readonly isStrict: boolean
    readonly baseReason: string
    readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
    readonly preview?: MetisConfigProposePreview
  }): Extract<PreToolDecisionLike, { readonly kind: 'ask' }> => {
    const { exec, sessionId, isStrict, baseReason, preview } = options
    const diffPreview =
      typeof preview?.diff === 'string' && preview.diff.length > 0
        ? preview.diff
        : undefined
    const title = nonEmptyTrimmedString(preview?.targetLabel)
    const reason =
      isStrict && !baseReason.startsWith('[ask_strict]')
        ? `[ask_strict] ${baseReason}`
        : baseReason
    const displayReason =
      options.displayReason ??
      (isStrict
        ? title !== undefined
          ? {
              en: `Strict confirmation required before applying configuration change to ${title}.`,
              zh: `修改配置「${title}」前需进行严格人工确认。`,
            }
          : {
              en: `Strict confirmation required before running "${exec.name}".`,
              zh: `执行高风险工具「${exec.name}」前需进行严格人工确认。`,
            }
        : {
            en: `Session policy requires approval before running "${exec.name}".`,
            zh: `当前会话策略需经人工确认后才会执行工具「${exec.name}」。`,
          })

    recordPendingApproval(exec, sessionId, {
      ...(isStrict ? { strict: true as const } : {}),
      ...(diffPreview !== undefined
        ? { command: diffPreview, diffPreview }
        : {}),
      ...(title !== undefined ? { title } : {}),
    })

    return {
      kind: 'ask',
      reason,
      displayReason,
      ...(isStrict ? { strict: true as const } : {}),
      ...(diffPreview !== undefined
        ? { command: diffPreview, diffPreview }
        : {}),
      ...(title !== undefined ? { title } : {}),
    }
  }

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
          // Unified per-session policy hook (4-state decision engine & RoleSpec).
          // Enforce sidecar zero-tool isolation BEFORE the outer PTC run_code bypass
          // so DSH Sidecar can NEVER invoke `run_code` or any other tool.
          const policyProvider = resolveMetisSessionPolicyProvider(ctx, scope)
          const sessionId =
            extractDshSessionId(exec.agent?.session) ??
            extractDshSessionId(exec.agent)
          if (
            sessionId !== undefined &&
            typeof policyProvider?.getSessionOrigin === 'function' &&
            policyProvider.getSessionOrigin(sessionId) === 'sidecar'
          ) {
            return {
              kind: 'deny',
              reason: `sidecar session denies tool "${exec.name}"`,
              info: {
                name: 'PermissionDeniedError',
                code: 'PERMISSION_DENIED',
              },
            }
          }

          // The outer PTC run_code transport is not a real side effect itself;
          // its nested tool dispatches pass through this gate individually.
          if (
            exec.parent === undefined &&
            exec.name === RESERVED_PTC_TRANSPORT_TOOL
          ) {
            return next()
          }

          const canonicalToolName = stripVendorNamespace(exec.name)
          const isConfigPropose = canonicalToolName === METIS_CONFIG_PROPOSE_TOOL
          if (
            typeof policyProvider?.evaluateTool === 'function' &&
            sessionId !== undefined
          ) {
            const policyDecision = policyProvider.evaluateTool(sessionId, exec)
            if (policyDecision !== undefined) {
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
              if (policyDecision.decision === 'allow' && !isConfigPropose) {
                return next()
              }

              let preview: MetisConfigProposePreview | undefined
              if (isConfigPropose) {
                preview = resolveConfigProposePreview(exec, scope)
                if (preview?.valid === false) {
                  return {
                    kind: 'deny',
                    reason:
                      nonEmptyTrimmedString(preview.error) ??
                      `invalid configuration proposal for "${exec.name}"`,
                    info: {
                      name: 'ToolArgsError',
                      code: 'INVALID_ARGS',
                    },
                  }
                }
              }

              const downstream = await next()
              if (downstream.kind !== 'allow') return downstream
              const isStrict =
                policyDecision.decision === 'ask_strict' || isConfigPropose
              const targetLabel = nonEmptyTrimmedString(preview?.targetLabel)
              const baseReason =
                policyDecision.reason ??
                (isStrict
                  ? targetLabel !== undefined
                    ? `configuration change to "${targetLabel}" requires strict confirmation`
                    : `session policy requires strict confirmation before running tool "${exec.name}"`
                  : `session policy requires approval before running tool "${exec.name}"`)
              return buildAskDecision({
                exec,
                sessionId,
                isStrict,
                baseReason,
                ...(policyDecision.displayReason !== undefined
                  ? { displayReason: policyDecision.displayReason }
                  : {}),
                ...(preview !== undefined ? { preview } : {}),
              })
            }
          }

          const session = exec.agent?.session
          const hasPresetService =
            session !== undefined &&
            typeof permissionPresets?.current === 'function'
          const preset = hasPresetService
            ? permissionPresets.current(session)
            : undefined
          const mode = permissionModeFromPreset(preset)

          // `config_propose` must NEVER be treated as read-only or auto-approved
          // by any fallback path (even without permissionPresets or under full-access).
          if (isConfigPropose) {
            if (mode === 'plan') {
              return {
                kind: 'deny',
                reason: `permission mode "${preset}" denies configuration mutation tool "${exec.name}"`,
                info: {
                  name: 'PermissionDeniedError',
                  code: 'PERMISSION_DENIED',
                },
              }
            }
            const preview = resolveConfigProposePreview(exec, scope)
            if (preview?.valid === false) {
              return {
                kind: 'deny',
                reason:
                  nonEmptyTrimmedString(preview.error) ??
                  `invalid configuration proposal for "${exec.name}"`,
                info: {
                  name: 'ToolArgsError',
                  code: 'INVALID_ARGS',
                },
              }
            }
            const downstream = await next()
            if (downstream.kind !== 'allow') return downstream
            const targetLabel = nonEmptyTrimmedString(preview?.targetLabel)
            const baseReason =
              targetLabel !== undefined
                ? `configuration change to "${targetLabel}" requires strict confirmation`
                : `configuration mutation tool "${exec.name}" requires strict confirmation`
            return buildAskDecision({
              exec,
              sessionId,
              isStrict: true,
              baseReason,
              ...(preview !== undefined ? { preview } : {}),
            })
          }

          if (!hasPresetService) {
            return next()
          }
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
    // Passive waterfall enricher: attaches strict confirmation & config diff
    // preview metadata onto DSH `approval/request` payloads before delegating
    // unconditionally to downstream answerers (`dsh-api-remotes`, Desktop, etc.).
    ctx.on(
      'approval/request',
      (req: unknown, next: () => unknown) => {
        enrichApprovalRequest(req)
        return next()
      },
      { prepend: true },
    )

    const reconcileAgentPolicy = (agent: DshAgentLike, sessionId: string): void => {
      let disposerBucket = agentPolicyDisposers.get(agent)
      if (!disposerBucket) {
        disposerBucket = { restrict: [], nativeTools: [], prompt: [] }
        agentPolicyDisposers.set(agent, disposerBucket)
      } else {
        disposeRecordedCallbacks(disposerBucket.nativeTools)
        disposeRecordedCallbacks(disposerBucket.restrict)
        disposeRecordedCallbacks(disposerBucket.prompt)
        scopedPromptRegisteredAgents.delete(agent)
      }

      const policyProvider = resolveMetisSessionPolicyProvider(ctx, agent.ctx)
      ensurePolicySubscription(policyProvider)
      const agentTools = resolveAgentToolsService(agent)

      let isSidecarOrigin = false
      if (typeof policyProvider?.getSessionOrigin === 'function') {
        try {
          isSidecarOrigin = policyProvider.getSessionOrigin(sessionId) === 'sidecar'
        } catch (error) {
          safeLogWarn(
            ctx,
            `[metis-base] failed to query session origin for "${sessionId}": ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }

      const deniedSet = new Set<string>()
      let deniedRaw: readonly string[] | undefined
      if (typeof policyProvider?.getDeniedToolNames === 'function') {
        try {
          deniedRaw = policyProvider.getDeniedToolNames(sessionId)
          if (deniedRaw) {
            for (const entry of deniedRaw) {
              const trimmed = nonEmptyTrimmedString(entry)
              if (trimmed !== undefined) deniedSet.add(trimmed)
            }
          }
        } catch (error) {
          safeLogWarn(
            ctx,
            `[metis-base] failed to query denied tools for session "${sessionId}": ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }

      if (isSidecarOrigin && typeof agentTools?.restrict === 'function') {
        const restrictable = resolveRestrictableToolNames(agentTools, agent)
        const allDenied = new Set<string>(deniedSet)
        if (restrictable) {
          for (const name of restrictable) {
            if (name !== RESERVED_PTC_TRANSPORT_TOOL) {
              allDenied.add(name)
            }
          }
        }
        const validDenied = filterRestrictableToolNames(
          [...allDenied],
          agentTools,
          agent,
        )
        if (validDenied.length > 0) {
          try {
            const disposeRestrict = agentTools.restrict({ deny: validDenied })
            if (typeof disposeRestrict === 'function') {
              disposerBucket.restrict.push(disposeRestrict as () => void)
            }
          } catch (error) {
            safeLogWarn(
              ctx,
              `[metis-base] failed to restrict sidecar tools for session "${sessionId}": ${
                error instanceof Error ? error.message : String(error)
              }`,
            )
          }
        }
      } else if (typeof agentTools?.restrict === 'function') {
        const mergedDenied = [...new Set([...(deniedRaw ?? []), 'skill', 'skill_search'])]
        const validDenied = filterRestrictableToolNames(
          mergedDenied,
          agentTools,
          agent,
        )
        if (validDenied.length > 0) {
          try {
            const disposeRestrict = agentTools.restrict({ deny: validDenied })
            if (typeof disposeRestrict === 'function') {
              disposerBucket.restrict.push(disposeRestrict as () => void)
            }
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

      // Register role-gated native in-process DSH tools for host delegation, config & work services.
      // Hard invariant: `origin === 'sidecar'` receives ZERO native tools.
      if (!isSidecarOrigin && typeof agentTools?.register === 'function') {
        let capabilitySet: ReadonlySet<string> | undefined
        let capabilitiesQueryFailed = false
        if (typeof policyProvider?.getSessionCapabilities === 'function') {
          try {
            const rawCaps = policyProvider.getSessionCapabilities(sessionId)
            if (rawCaps !== undefined) {
              const collected = new Set<string>()
              for (const cap of rawCaps) {
                const trimmed = nonEmptyTrimmedString(cap)
                if (trimmed !== undefined) collected.add(trimmed)
              }
              capabilitySet = collected
            }
          } catch (error) {
            capabilitiesQueryFailed = true
            safeLogWarn(
              ctx,
              `[metis-base] failed to query session capabilities for "${sessionId}": ${
                error instanceof Error ? error.message : String(error)
              }`,
            )
          }
        }

        if (!capabilitiesQueryFailed) {
          const delegationService = resolveMetisDelegationService(ctx, agent.ctx)
          const allowDelegationTools =
            delegationService !== undefined &&
            (capabilitySet === undefined ||
              capabilitySet.has('agents.delegate') ||
              capabilitySet.has('agents.message'))
          if (allowDelegationTools) {
            for (const spec of METIS_DELEGATION_TOOL_SPECS) {
              if (deniedSet.has(spec.name)) continue
              try {
                const disposeTool = agentTools.register(
                  buildNativeToolDefinition(
                    spec,
                    ctx,
                    sessionId,
                    agent,
                    (callCtx, tool, args) =>
                      delegationService.callTool(callCtx, tool, args),
                  ),
                )
                if (typeof disposeTool === 'function') {
                  disposerBucket.nativeTools.push(disposeTool as () => void)
                }
              } catch (error) {
                safeLogWarn(
                  ctx,
                  `[metis-base] failed to register native tool "${spec.name}" for session "${sessionId}": ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                )
              }
            }
          }

          const configService = resolveMetisConfigService(ctx, agent.ctx)
          const allowConfigTools =
            configService !== undefined &&
            !deniedSet.has('config_read') &&
            (capabilitySet === undefined || capabilitySet.has('metis.config'))
          if (allowConfigTools) {
            for (const spec of METIS_CONFIG_TOOL_SPECS) {
              if (deniedSet.has(spec.name)) continue
              try {
                const disposeTool = agentTools.register(
                  buildNativeToolDefinition(
                    spec,
                    ctx,
                    sessionId,
                    agent,
                    (callCtx, tool, args) =>
                      configService.callTool(callCtx, tool, args),
                  ),
                )
                if (typeof disposeTool === 'function') {
                  disposerBucket.nativeTools.push(disposeTool as () => void)
                }
              } catch (error) {
                safeLogWarn(
                  ctx,
                  `[metis-base] failed to register native tool "${spec.name}" for session "${sessionId}": ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                )
              }
            }
          }

          const workService = resolveMetisWorkService(ctx, agent.ctx)
          if (workService !== undefined) {
            const workSpecs = resolveDynamicWorkToolSpecs(workService, sessionId, ctx)
            for (const spec of workSpecs) {
              if (deniedSet.has(spec.name)) continue
              const requiredCap = requiredCapabilityForWorkTool(spec.name)
              if (capabilitySet !== undefined && !capabilitySet.has(requiredCap)) {
                continue
              }
              try {
                const disposeTool = agentTools.register(
                  buildNativeToolDefinition(
                    spec,
                    ctx,
                    sessionId,
                    agent,
                    (callCtx, tool, args) =>
                      workService.callTool(callCtx, tool, args),
                  ),
                )
                if (typeof disposeTool === 'function') {
                  disposerBucket.nativeTools.push(disposeTool as () => void)
                }
              } catch (error) {
                safeLogWarn(
                  ctx,
                  `[metis-base] failed to register native tool "${spec.name}" for session "${sessionId}": ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                )
              }
            }
          }

          const skillsService = resolveMetisSkillsService(ctx, agent.ctx)
          if (skillsService !== undefined) {
            const sessionCwd = resolveAgentCwd(ctx, agent)
            const allowSkillLoad = !deniedSet.has('skill_load')
            const allowSkillRun =
              !deniedSet.has('skill_run') &&
              (skillsService.shouldExposeSkillRun?.(sessionId, sessionCwd) === true ||
                capabilitySet === undefined ||
                capabilitySet.has('terminal.exec'))
            for (const spec of METIS_SKILLS_TOOL_SPECS) {
              if (spec.name === 'skill_load' && !allowSkillLoad) continue
              if (spec.name === 'skill_run' && !allowSkillRun) continue
              try {
                const disposeTool = agentTools.register(
                  buildNativeToolDefinition(
                    spec,
                    ctx,
                    sessionId,
                    agent,
                    (callCtx, tool, args) =>
                      skillsService.callTool(callCtx, tool, args),
                  ),
                )
                if (typeof disposeTool === 'function') {
                  disposerBucket.nativeTools.push(disposeTool as () => void)
                }
              } catch (error) {
                safeLogWarn(
                  ctx,
                  `[metis-base] failed to register native tool "${spec.name}" for session "${sessionId}": ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                )
              }
            }
          }
        }
      }

      if (typeof policyProvider?.getPromptSections === 'function') {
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
              const disposeSection = agentSystemPrompt.section({
                name: sectionId,
                order: METIS_SESSION_PROMPT_SECTION_ORDER + orderOffset,
                text: content,
                interpolate: false,
              })
              if (typeof disposeSection === 'function') {
                disposerBucket.prompt.push(disposeSection as () => void)
              }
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

      try {
        Object.defineProperty(agent, METIS_AGENT_BASE_POLICY_MANAGED_SYMBOL, {
          value: true,
          configurable: true,
          writable: true,
          enumerable: false,
        })
      } catch {
        // Ignore frozen or non-extensible agent objects in mocks.
      }
    }

    const ensurePolicySubscription = (
      policyProvider: MetisSessionPolicyProvider | undefined,
    ): void => {
      if (
        !policyProvider ||
        typeof policyProvider.onPolicyChanged !== 'function' ||
        subscribedPolicyProviders.has(policyProvider)
      ) {
        return
      }
      subscribedPolicyProviders.add(policyProvider)
      const unsubscribe = policyProvider.onPolicyChanged((changedSessionId) => {
        const sid = nonEmptyTrimmedString(changedSessionId)
        if (!sid) return
        const liveAgent = resolveTrackedLiveAgent(sid)
        if (!liveAgent) return
        reconcileAgentPolicy(liveAgent, sid)
      })
      if (typeof unsubscribe === 'function' && typeof ctx.effect === 'function') {
        try {
          ctx.effect(() => unsubscribe)
        } catch {
          // Best-effort disposer attachment.
        }
      }
    }

    // Eagerly attach when `metisSessionPolicy` is already provided at plugin init.
    ensurePolicySubscription(resolveMetisSessionPolicyProvider(ctx))

    ctx.on('agent/created', (payload: unknown) => {
      const agent =
        typeof payload === 'object' && payload !== null && 'agent' in payload
          ? (payload as { readonly agent?: DshAgentLike }).agent
          : undefined
      if (!agent) return

      const sessionId =
        extractDshSessionId(agent.session) ?? extractDshSessionId(agent)
      if (sessionId === undefined) return

      recordTrackedAgent(sessionId, agent)
      reconcileAgentPolicy(agent, sessionId)
    })

    const handleAgentTeardown = (payload: unknown): void => {
      const agent =
        typeof payload === 'object' && payload !== null && 'agent' in payload
          ? (payload as { readonly agent?: DshAgentLike }).agent
          : undefined
      const sidFromPayload =
        typeof payload === 'object' && payload !== null && 'sessionId' in payload
          ? nonEmptyTrimmedString((payload as { readonly sessionId?: unknown }).sessionId)
          : undefined
      const sessionId =
        sidFromPayload ??
        (agent ? extractDshSessionId(agent.session) ?? extractDshSessionId(agent) : undefined)
      if (sessionId !== undefined) {
        const current = trackedAgentsBySessionId.get(sessionId)
        if (!agent || current === agent) {
          trackedAgentsBySessionId.delete(sessionId)
        }
      }
    }
    ctx.on('agent/disposed', handleAgentTeardown)
    ctx.on('agent/closed', handleAgentTeardown)
  }
}
