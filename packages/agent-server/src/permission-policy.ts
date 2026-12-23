import { homedir } from 'node:os'
import type { AcpPermissionRequest } from '@metis/acp-runtime'
import {
  ASK_USER_TOOL_NAMES,
  EDIT_TOOL_NAMES,
  EXECUTE_TOOL_NAMES,
  FETCH_TOOL_NAMES,
  HOST_PERMISSION_MODES,
  READ_TOOL_NAMES,
  SEARCH_TOOL_NAMES,
  SUBAGENT_TOOL_NAMES,
  TODO_TOOL_NAMES,
  classifyMcpToolAccess,
  evaluateMetisPermission,
  isLazyMcpToolName,
  isMcpPrefixedToolName,
  isValidMetisCapabilityId,
  parseHostPermissionMode,
  parseMcpToolCall,
  type HostPermissionMode,
  type MetisCapabilityId,
  type MetisGlobalPermissionBaseline,
  type MetisOnAskPolicy,
  type MetisPermissionEvalRequest,
  type MetisPermissionEvaluationResult,
  type MetisRoleSpec,
  type MetisSessionGrant,
  type ParsedMcpToolCall,
} from '@metis/protocol'
import { normalizeEvalPathAgainstCwd } from './session-policy-registry.ts'

export { HOST_PERMISSION_MODES, parseHostPermissionMode, type HostPermissionMode }

export type AcpPermissionActionClass =
  | 'edit'
  | 'command'
  | 'read'
  | 'mcp_read'
  | 'mcp_write'
  | 'other'

export type AcpPermissionPolicyDecision = 'allow' | 'ask' | 'deny'

const READ_TOOL_KINDS = new Set(['read', 'search', 'think', 'fetch'])
const EDIT_TOOL_KINDS = new Set(['edit', 'delete', 'move', 'write'])
const COMMAND_TOOL_KINDS = new Set(['execute'])

const EDIT_TOOL_NAME_PATTERN =
  /(?:^|[^a-z0-9])(?:write|edit|patch|apply_patch|write_file|edit_file|replace|delete|move|create_file|str_replace)(?:$|[^a-z0-9])/i
const COMMAND_TOOL_NAME_PATTERN =
  /(?:^|[^a-z0-9])(?:run_command|bash|shell|terminal|execute|command|exec|pwsh|powershell|zsh|fish|sh|cmd)(?:$|[^a-z0-9])/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined

function parseRawInputRecord(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isRecord(parsed)) return parsed
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

function hasLazyMcpWrapperFields(rawInput: unknown): boolean {
  const rec = parseRawInputRecord(rawInput)
  if (!rec) return false
  return Boolean(
    str(rec.ServerName) ||
      str(rec.serverName) ||
      str(rec.server_name) ||
      str(rec.ToolName) ||
      str(rec.toolName) ||
      str(rec.tool_name),
  )
}

function titleIndicatesLazyMcpCall(rawTitle: string | undefined): boolean {
  if (!rawTitle) return false
  return (
    isLazyMcpToolName(rawTitle) ||
    /^mcp\s+tool\b/i.test(rawTitle) ||
    /call_mcp_tool|mcp_call_tool/i.test(rawTitle)
  )
}

function requestToolFields(req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>): {
  readonly kind?: string
  readonly rawName?: string
  readonly name?: string
  readonly rawTitle?: string
  readonly title?: string
  readonly rawInput?: unknown
  readonly meta?: Readonly<Record<string, unknown>>
  readonly explicitServer?: string
  readonly explicitTool?: string
} {
  const raw = isRecord(req.raw) ? req.raw : {}
  const toolCall = isRecord(raw.toolCall) ? raw.toolCall : {}
  const rawName = str(req.toolName) ?? str(toolCall.name)
  const rawTitle = str(req.title) ?? str(toolCall.title)
  const rawInput =
    toolCall.rawInput !== undefined
      ? toolCall.rawInput
      : raw.rawInput !== undefined
        ? raw.rawInput
        : undefined
  const toolCallMeta = isRecord(toolCall._meta) ? toolCall._meta : undefined
  const rawMeta = isRecord(raw._meta) ? raw._meta : undefined
  const meta =
    toolCallMeta && rawMeta
      ? { ...rawMeta, ...toolCallMeta }
      : (toolCallMeta ?? rawMeta)
  const explicitServer =
    str(toolCall.mcpServer) ??
    str(toolCall.serverName) ??
    str(raw.mcpServer) ??
    str(raw.serverName)
  const explicitTool = str(toolCall.mcpTool) ?? str(raw.mcpTool)
  return {
    kind: (req.toolKind ?? str(toolCall.kind))?.toLowerCase(),
    rawName,
    name: rawName?.toLowerCase(),
    rawTitle,
    title: rawTitle?.toLowerCase(),
    rawInput,
    meta,
    explicitServer,
    explicitTool,
  }
}

export function parseAcpPermissionMcpCall(
  req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>,
  opts?: { readonly knownMcpServers?: readonly string[] },
): ParsedMcpToolCall {
  const { rawName, rawTitle, rawInput, meta, explicitServer, explicitTool } =
    requestToolFields(req)
  const candidateName =
    rawName ??
    (rawTitle && isLazyMcpToolName(rawTitle)
      ? rawTitle
      : rawTitle && isMcpPrefixedToolName(rawTitle)
        ? rawTitle
        : hasLazyMcpWrapperFields(rawInput) || titleIndicatesLazyMcpCall(rawTitle)
          ? 'call_mcp_tool'
          : undefined)
  return parseMcpToolCall({
    ...(candidateName ? { name: candidateName } : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(explicitServer ? { explicitServer } : {}),
    ...(explicitTool ? { explicitTool } : {}),
    ...(meta ? { meta } : {}),
    ...(opts?.knownMcpServers ? { knownMcpServers: opts.knownMcpServers } : {}),
  })
}

export function classifyAcpPermissionRequest(
  req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>,
  opts?: { readonly knownMcpServers?: readonly string[] },
): AcpPermissionActionClass {
  const parsedMcp = parseAcpPermissionMcpCall(req, opts)
  if (parsedMcp.isMcp) {
    const access = classifyMcpToolAccess({
      ...(parsedMcp.mcpServer ? { mcpServer: parsedMcp.mcpServer } : {}),
      ...(parsedMcp.mcpTool ? { mcpTool: parsedMcp.mcpTool } : {}),
      isLazyCall: parsedMcp.isLazyCall,
      ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
    })
    return access === 'read' ? 'mcp_read' : 'mcp_write'
  }

  const { kind, name, title } = requestToolFields(req)
  if (kind) {
    if (EDIT_TOOL_KINDS.has(kind)) return 'edit'
    if (COMMAND_TOOL_KINDS.has(kind)) return 'command'
    if (READ_TOOL_KINDS.has(kind)) return 'read'
  }
  if (name) {
    if (COMMAND_TOOL_NAME_PATTERN.test(name)) return 'command'
    if (EDIT_TOOL_NAME_PATTERN.test(name)) return 'edit'
  }
  const descriptor = title ?? ''
  if (descriptor) {
    if (COMMAND_TOOL_NAME_PATTERN.test(descriptor)) return 'command'
    if (EDIT_TOOL_NAME_PATTERN.test(descriptor)) return 'edit'
  }
  return 'other'
}

/**
 * Metis owns the four approval modes. This pure policy decides whether an ACP
 * permission request is auto-allowed, auto-denied, or surfaced to the user.
 */
export function decideAcpPermission(
  mode: HostPermissionMode,
  actionClass: AcpPermissionActionClass,
): AcpPermissionPolicyDecision {
  if (mode === 'full-access') return 'allow'
  if (actionClass === 'read' || actionClass === 'mcp_read') return 'allow'
  if (actionClass === 'mcp_write') {
    return mode === 'plan' ? 'deny' : 'ask'
  }
  if (mode === 'plan') {
    if (actionClass === 'edit') return 'deny'
    return 'ask'
  }
  if (mode === 'auto-edit') {
    return actionClass === 'edit' ? 'allow' : 'ask'
  }
  return 'ask'
}

const LEGACY_FULL_ACCESS_VALUES = new Set([
  'auto',
  'full-access',
  'full_access',
  'danger-full-access',
  'danger_full_access',
  'bypasspermissions',
  'bypass_permissions',
  'yolo',
])

/** Best-effort migration for sessions persisted before Metis owned permissionMode. */
export function legacyHostPermissionModeFromAcpMode(
  value: string | undefined,
): HostPermissionMode | undefined {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return undefined
  if (normalized === 'plan') return 'plan'
  if (normalized === 'default' || normalized === 'ask' || normalized === 'standard') return 'default'
  if (
    normalized === 'accept-edits' ||
    normalized === 'acceptedits' ||
    normalized === 'accept_edits' ||
    normalized === 'auto-edit' ||
    normalized === 'auto_edit'
  ) {
    return 'auto-edit'
  }
  if (LEGACY_FULL_ACCESS_VALUES.has(normalized)) return 'full-access'
  return undefined
}

function stripAcpToolNamespace(rawName: string): string {
  let current = rawName.trim()
  while (current.length > 0) {
    if (isMcpPrefixedToolName(current)) return current.toLowerCase()
    let earliest = -1
    for (const sep of [':', '/', '.'] as const) {
      const idx = current.indexOf(sep)
      if (idx >= 0 && idx < current.length - 1 && (earliest === -1 || idx < earliest)) {
        earliest = idx
      }
    }
    if (earliest === -1) break
    current = current.slice(earliest + 1).trim()
  }
  return current.toLowerCase()
}

function pickInputStr(
  rec: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!rec) return undefined
  for (const key of keys) {
    const val = str(rec[key])
    if (val !== undefined) return val
  }
  return undefined
}

function extractUrlDomain(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    return parsed.hostname.toLowerCase() || undefined
  } catch {
    return undefined
  }
}

function buildAcpMcpCapabilityId(server?: string, tool?: string): MetisCapabilityId {
  if (server && tool) {
    const candidate = `mcp:${server}/${tool}`
    if (isValidMetisCapabilityId(candidate)) return candidate
  }
  if (server) {
    const candidate = `mcp:${server}`
    if (isValidMetisCapabilityId(candidate)) return candidate
  }
  return 'mcp:*'
}

/**
 * Convert an ACP permission request into a canonical `MetisPermissionEvalRequest`
 * for the unified 4-state permission engine.
 */
export function buildPermissionEvalRequestFromAcp(
  req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>,
  opts?: {
    readonly cwd?: string
    readonly knownMcpServers?: readonly string[]
    readonly homeDir?: string
  },
): MetisPermissionEvalRequest {
  const fields = requestToolFields(req)
  const inputRec = parseRawInputRecord(fields.rawInput)
  const parsedMcp = parseAcpPermissionMcpCall(req, {
    ...(opts?.knownMcpServers ? { knownMcpServers: opts.knownMcpServers } : {}),
  })

  if (parsedMcp.isMcp) {
    const serverLower = parsedMcp.mcpServer?.trim().toLowerCase()
    const toolLower = parsedMcp.mcpTool?.trim().toLowerCase()
    if (serverLower === 'metis-work' || serverLower === 'metis_work') {
      if (toolLower === 'work_query' || toolLower === 'work_recall') {
        return {
          capability: 'work.read',
          mcpServer: 'metis-work',
          mcpTool: toolLower,
          ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
        }
      }
      if (toolLower === 'work_signal') {
        return {
          capability: 'work.signal',
          mcpServer: 'metis-work',
          mcpTool: 'work_signal',
          ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
        }
      }
      if (toolLower === 'work_mutate') {
        const workOp = pickInputStr(inputRec, ['op', 'action', 'operation'])?.toLowerCase()
        return {
          capability: 'work.mutate',
          mcpServer: 'metis-work',
          mcpTool: 'work_mutate',
          ...(workOp ? { workOp } : {}),
          ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
        }
      }
    }

    return {
      capability: buildAcpMcpCapabilityId(parsedMcp.mcpServer, parsedMcp.mcpTool),
      ...(parsedMcp.mcpServer ? { mcpServer: parsedMcp.mcpServer } : {}),
      ...(parsedMcp.mcpTool ? { mcpTool: parsedMcp.mcpTool } : {}),
      ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
    }
  }

  const normalizedName = fields.rawName ? stripAcpToolNamespace(fields.rawName) : undefined
  const rawPath = pickInputStr(inputRec, [
    'Path',
    'AbsolutePath',
    'TargetFile',
    'FilePath',
    'TargetPath',
    'file_path',
    'filePath',
    'path',
    'directory',
    'SearchPath',
  ])
  const resolvedPath = rawPath
    ? normalizeEvalPathAgainstCwd(rawPath, opts?.cwd, opts?.homeDir)
    : undefined

  if (normalizedName === 'generate_image') {
    return { capability: 'media.generate_image' }
  }
  if (normalizedName && ASK_USER_TOOL_NAMES.has(normalizedName)) {
    return { capability: 'ui.ask_user' }
  }
  if (normalizedName && TODO_TOOL_NAMES.has(normalizedName)) {
    return { capability: 'ui.steps' }
  }
  if (normalizedName === 'send_message') {
    return { capability: 'agents.message' }
  }
  if (
    normalizedName &&
    (SUBAGENT_TOOL_NAMES.has(normalizedName) ||
      normalizedName === 'define_subagent' ||
      normalizedName === 'swarm' ||
      normalizedName === 'run_workflow')
  ) {
    const targetRole = pickInputStr(inputRec, [
      'TypeName',
      'typeName',
      'subagentType',
      'role',
      'roleId',
      'agent',
    ])
    return {
      capability: 'agents.delegate',
      ...(targetRole ? { targetRole } : {}),
    }
  }
  if (
    (normalizedName && FETCH_TOOL_NAMES.has(normalizedName)) ||
    fields.kind === 'fetch'
  ) {
    const domain = extractUrlDomain(pickInputStr(inputRec, ['url', 'Url', 'uri']))
    return {
      capability: 'web.search',
      ...(domain ? { domain } : {}),
    }
  }
  if (
    (normalizedName && SEARCH_TOOL_NAMES.has(normalizedName)) ||
    fields.kind === 'search'
  ) {
    return {
      capability: 'search.code',
      ...(resolvedPath ? { path: resolvedPath.path } : {}),
      ...(resolvedPath?.inWorkspace !== undefined
        ? { inWorkspace: resolvedPath.inWorkspace }
        : {}),
    }
  }
  if (
    (normalizedName && EDIT_TOOL_NAMES.has(normalizedName)) ||
    (fields.kind && EDIT_TOOL_KINDS.has(fields.kind)) ||
    (fields.name && EDIT_TOOL_NAME_PATTERN.test(fields.name))
  ) {
    return {
      capability: 'fs.write',
      ...(resolvedPath ? { path: resolvedPath.path } : {}),
      ...(resolvedPath?.inWorkspace !== undefined
        ? { inWorkspace: resolvedPath.inWorkspace }
        : {}),
    }
  }
  if (
    (normalizedName && EXECUTE_TOOL_NAMES.has(normalizedName)) ||
    (fields.kind && COMMAND_TOOL_KINDS.has(fields.kind)) ||
    (fields.name && COMMAND_TOOL_NAME_PATTERN.test(fields.name)) ||
    (fields.title && COMMAND_TOOL_NAME_PATTERN.test(fields.title))
  ) {
    const command =
      pickInputStr(inputRec, ['CommandLine', 'command', 'cmd', 'script']) ??
      (fields.rawTitle && !COMMAND_TOOL_NAME_PATTERN.test(fields.rawTitle)
        ? fields.rawTitle
        : undefined)
    const background =
      typeof inputRec?.background === 'boolean'
        ? inputRec.background
        : typeof inputRec?.run_in_background === 'boolean'
          ? inputRec.run_in_background
          : undefined
    const timeoutMs =
      typeof inputRec?.timeoutMs === 'number'
        ? inputRec.timeoutMs
        : typeof inputRec?.timeout_ms === 'number'
          ? inputRec.timeout_ms
          : typeof inputRec?.timeout === 'number'
            ? inputRec.timeout
            : undefined
    return {
      capability: 'terminal.exec',
      ...(command ? { command } : {}),
      ...(background !== undefined ? { background } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }
  }
  if (
    (normalizedName && READ_TOOL_NAMES.has(normalizedName)) ||
    (fields.kind && READ_TOOL_KINDS.has(fields.kind))
  ) {
    return {
      capability: 'fs.read',
      ...(resolvedPath ? { path: resolvedPath.path } : {}),
      ...(resolvedPath?.inWorkspace !== undefined
        ? { inWorkspace: resolvedPath.inWorkspace }
        : {}),
    }
  }
  if (fields.title && EDIT_TOOL_NAME_PATTERN.test(fields.title)) {
    return {
      capability: 'fs.write',
      ...(resolvedPath ? { path: resolvedPath.path } : {}),
      ...(resolvedPath?.inWorkspace !== undefined
        ? { inWorkspace: resolvedPath.inWorkspace }
        : {}),
    }
  }

  return {
    capability: 'terminal.exec',
    ...(fields.rawTitle ? { command: fields.rawTitle } : {}),
  }
}

export interface EvaluateAcpRolePermissionInput {
  readonly role: MetisRoleSpec
  readonly req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>
  readonly cwd?: string
  readonly knownMcpServers?: readonly string[]
  readonly homeDir?: string
  readonly globalBaseline?: MetisGlobalPermissionBaseline
  readonly sessionGrants?: readonly MetisSessionGrant[]
  readonly onAskOverride?: MetisOnAskPolicy
}

/**
 * Evaluate an ACP permission request against a `MetisRoleSpec`, global baseline,
 * and server-owned session grants.
 */
export function evaluateAcpRolePermission(input: EvaluateAcpRolePermissionInput): {
  readonly request: MetisPermissionEvalRequest
  readonly result: MetisPermissionEvaluationResult
} {
  const effectiveHomeDir = input.homeDir ?? homedir()
  const request = buildPermissionEvalRequestFromAcp(input.req, {
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.knownMcpServers ? { knownMcpServers: input.knownMcpServers } : {}),
    homeDir: effectiveHomeDir,
  })
  const result = evaluateMetisPermission({
    role: input.role,
    request,
    homeDir: effectiveHomeDir,
    ...(input.globalBaseline ? { globalBaseline: input.globalBaseline } : {}),
    ...(input.sessionGrants ? { sessionGrants: input.sessionGrants } : {}),
    ...(input.onAskOverride ? { onAskOverride: input.onAskOverride } : {}),
  })
  return { request, result }
}
