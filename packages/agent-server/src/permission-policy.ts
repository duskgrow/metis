import type { AcpPermissionRequest } from '@metis/acp-runtime'

export const HOST_PERMISSION_MODES = ['plan', 'default', 'auto-edit', 'full-access'] as const

export type HostPermissionMode = (typeof HOST_PERMISSION_MODES)[number]

export function parseHostPermissionMode(value: unknown): HostPermissionMode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return HOST_PERMISSION_MODES.find((mode) => mode === normalized)
}

export type AcpPermissionActionClass = 'edit' | 'command' | 'read' | 'other'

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

function requestToolFields(req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>): {
  readonly kind?: string
  readonly name?: string
  readonly title?: string
} {
  const raw = isRecord(req.raw) ? req.raw : {}
  const toolCall = isRecord(raw.toolCall) ? raw.toolCall : {}
  return {
    kind: (req.toolKind ?? str(toolCall.kind))?.toLowerCase(),
    name: (req.toolName ?? str(toolCall.name))?.toLowerCase(),
    title: (req.title ?? str(toolCall.title))?.toLowerCase(),
  }
}

export function classifyAcpPermissionRequest(
  req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>,
): AcpPermissionActionClass {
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
  if (actionClass === 'read') return 'allow'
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
