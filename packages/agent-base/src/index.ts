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
  readonly agent?: { readonly session?: unknown }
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
  readonly permissionPresets?: PermissionPresetsLike
  readonly tools?: ToolsServiceLike
  on(
    event: 'tools/pre-execute',
    listener: (
      exec: ToolExecutionLike,
      next: () => Promise<PreToolDecisionLike>,
    ) => Promise<PreToolDecisionLike>,
    options?: { readonly prepend?: boolean },
  ): unknown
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

export function apply(ctx: Record<string, any>, config: MetisBaseConfig = {}): void {
  const brandName = config.brandName ?? 'Metis'
  const personaNote = config.personaNote?.trim()

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (spCtx: Record<string, any>) => {
      if (typeof spCtx.systemPrompt?.section === 'function') {
        const lines = [
          `You are running inside ${brandName}, a personal multi-machine agent platform built on DeepSeek Harness.`,
        ]
        if (personaNote) lines.push(personaNote)
        spCtx.effect?.(() =>
          spCtx.systemPrompt.section('metis-identity', {
            content: lines.join('\n'),
          }),
        )
      }
    })

    ctx.inject(['tools', 'permissionPresets'], (scope: ToolScopeLike) => {
      const permissionPresets =
        scope.permissionPresets ?? (ctx.permissionPresets as PermissionPresetsLike | undefined)
      if (typeof permissionPresets?.current !== 'function') return
      const toolsService =
        scope.tools ?? (ctx.tools as ToolsServiceLike | undefined)
      scope.on(
        'tools/pre-execute',
        async (exec, next) => {
          // The outer PTC run_code transport is not a real side effect itself;
          // its nested tool dispatches pass through this gate individually.
          if (exec.parent === undefined && exec.name === 'run_code') return next()
          const session = exec.agent?.session
          if (session === undefined) return next()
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
}
