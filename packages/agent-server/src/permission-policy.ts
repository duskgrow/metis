import type { AcpPermissionRequest } from '@metis/acp-runtime'
import {
  HOST_PERMISSION_MODES,
  classifyMcpToolAccess,
  isLazyMcpToolName,
  isMcpPrefixedToolName,
  parseHostPermissionMode,
  parseMcpToolCall,
  type HostPermissionMode,
  type ParsedMcpToolCall,
} from '@metis/protocol'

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
