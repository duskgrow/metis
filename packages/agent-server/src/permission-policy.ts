import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import type { AcpPermissionRequest } from '@metis/acp-runtime'
import { expandHostCwd } from './host-runtime-env.ts'
import {
  ASK_USER_TOOL_NAMES,
  BUILTIN_KNOWN_MCP_SERVERS,
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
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
  isMetisAgentsMcpServer,
  isMetisConfigMcpServer,
  isMetisSearchMcpServer,
  isMetisSkillsMcpServer,
  isMetisTerminalMcpServer,
  isValidMetisCapabilityId,
  parseHostPermissionMode,
  parseMcpToolCall,
  resolveCanonicalRoleId,
  resolveMetisRoleArchetype,
  stripMcpSyntheticInputKeys,
  type HostPermissionMode,
  type McpToolAnnotations,
  type MetisCapabilityId,
  type MetisGlobalPermissionBaseline,
  type MetisOnAskPolicy,
  type MetisPermissionEvalRequest,
  type MetisPermissionEvaluationResult,
  type MetisRoleSpec,
  type MetisSessionGrant,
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
const DIRECT_BUILTIN_MCP_SLASH_RE =
  /^((?:metis[-_](?:terminal|search|work|agents|config|skills))(?:_[0-9a-f]{8})?)\/([A-Za-z0-9_.-]+)$/i
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/
const WINDOWS_DRIVE_RELATIVE_RE = /^([A-Za-z]):(?!\/)/

function isRelativeInsideRoot(rel: string): boolean {
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) return false
  return true
}

/**
 * Resolve the canonical realpath of `targetPath`. When a child path does not exist yet,
 * walks up to the nearest existing ancestor (following dangling symlinks up to
 * `maxSymlinkHops`), resolves its realpath, and re-appends the remaining segments.
 * Returns `undefined` when a symlink cycle exceeds `maxSymlinkHops` so callers can fail closed.
 */
export function resolveCanonicalPath(
  targetPath: string,
  maxSymlinkHops = 32,
): string | undefined {
  const resolved = resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    // Fall through to ancestor walk with dangling symlink awareness.
  }

  let current = resolved
  let trailingSegments: string[] = []
  let hops = 0

  while (true) {
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink()) {
        if (hops >= maxSymlinkHops) {
          return undefined
        }
        hops += 1
        const linkTarget = readlinkSync(current)
        const nextResolved = resolve(dirname(current), linkTarget, ...trailingSegments)
        try {
          return realpathSync(nextResolved)
        } catch {
          current = nextResolved
          trailingSegments = []
          continue
        }
      }
      const realAncestor = realpathSync(current)
      return trailingSegments.length > 0
        ? resolve(realAncestor, ...trailingSegments)
        : realAncestor
    } catch {
      const parent = dirname(current)
      if (parent === current) {
        return trailingSegments.length > 0
          ? resolve(current, ...trailingSegments)
          : current
      }
      trailingSegments.unshift(basename(current))
      current = parent
    }
  }
}

export function normalizeEvalPathAgainstCwd(
  rawPath: string,
  cwd: string | undefined,
  homeDir: string = homedir(),
): { readonly path: string; readonly inWorkspace?: boolean } {
  if (rawPath.includes('\0') || cwd?.includes('\0')) {
    return { path: rawPath, inWorkspace: false }
  }

  const trimmed = rawPath.trim()
  let expanded = expandHostCwd(trimmed, homeDir)

  if (WINDOWS_DRIVE_PREFIX_RE.test(expanded)) {
    const normalizedDrive = expanded
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(WINDOWS_DRIVE_RELATIVE_RE, '$1:/')
    if (process.platform !== 'win32') {
      if (cwd && WINDOWS_DRIVE_PREFIX_RE.test(cwd.trim())) {
        const normalizedCwd = cwd
          .trim()
          .replace(/\\/g, '/')
          .replace(/\/+/g, '/')
          .replace(WINDOWS_DRIVE_RELATIVE_RE, '$1:/')
          .replace(/\/+$/, '')
        const prefix = `${normalizedCwd.toLowerCase()}/`
        if (normalizedDrive.toLowerCase() === normalizedCwd.toLowerCase()) {
          return { path: '.', inWorkspace: true }
        }
        if (normalizedDrive.toLowerCase().startsWith(prefix)) {
          return { path: normalizedDrive.slice(prefix.length), inWorkspace: true }
        }
      }
      return {
        path: normalizedDrive,
        ...(cwd ? { inWorkspace: false } : {}),
      }
    }
    expanded = normalizedDrive
  }

  if (!cwd) {
    return { path: expanded.replace(/\\/g, '/') }
  }

  let expandedCwd = expandHostCwd(cwd, homeDir)
  if (process.platform === 'win32' && WINDOWS_DRIVE_PREFIX_RE.test(expandedCwd)) {
    expandedCwd = expandedCwd
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(WINDOWS_DRIVE_RELATIVE_RE, '$1:/')
  }

  const canonicalCwd = resolveCanonicalPath(expandedCwd)
  if (!canonicalCwd) {
    return {
      path: expanded.replace(/\\/g, '/'),
      inWorkspace: false,
    }
  }

  const candidateTarget = isAbsolute(expanded)
    ? resolve(expanded)
    : resolve(canonicalCwd, expanded)
  const canonicalTarget = resolveCanonicalPath(candidateTarget)
  if (!canonicalTarget) {
    return {
      path: candidateTarget.replace(/\\/g, '/'),
      inWorkspace: false,
    }
  }

  const rel = relative(canonicalCwd, canonicalTarget)
  const inWorkspace = isRelativeInsideRoot(rel)

  if (inWorkspace) {
    const posixRel = rel.replace(/\\/g, '/')
    return {
      path: posixRel.length > 0 ? posixRel : '.',
      inWorkspace: true,
    }
  }

  return {
    path: canonicalTarget.replace(/\\/g, '/'),
    inWorkspace: false,
  }
}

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
      str(rec.tool_name) ||
      (str(rec.server) && str(rec.tool)),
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
  opts?: {
    readonly knownMcpServers?: readonly string[]
    readonly hashedBuiltinMcpServers?: readonly string[]
  },
): ParsedMcpToolCall {
  const { rawName, rawTitle, rawInput, meta, explicitServer, explicitTool } =
    requestToolFields(req)
  const directSlashMatch =
    (rawName ? DIRECT_BUILTIN_MCP_SLASH_RE.exec(rawName) : null) ??
    (!rawName && rawTitle ? DIRECT_BUILTIN_MCP_SLASH_RE.exec(rawTitle) : null)
  const slashServer = directSlashMatch?.[1]
  const slashTool = directSlashMatch?.[2]
  const knownMcpServers = opts?.knownMcpServers
    ? [...new Set([...opts.knownMcpServers, ...BUILTIN_KNOWN_MCP_SERVERS])]
    : BUILTIN_KNOWN_MCP_SERVERS
  const resolvedExplicitServer = explicitServer ?? slashServer
  const resolvedExplicitTool = explicitTool ?? slashTool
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
    ...(resolvedExplicitServer ? { explicitServer: resolvedExplicitServer } : {}),
    ...(resolvedExplicitTool ? { explicitTool: resolvedExplicitTool } : {}),
    ...(meta ? { meta } : {}),
    knownMcpServers,
    ...(opts?.hashedBuiltinMcpServers
      ? { hashedBuiltinMcpServers: opts.hashedBuiltinMcpServers }
      : {}),
  })
}

export function classifyAcpPermissionRequest(
  req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>,
  opts?: {
    readonly knownMcpServers?: readonly string[]
    readonly hashedBuiltinMcpServers?: readonly string[]
  },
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

export interface BuildMcpPermissionEvalRequestInput {
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly args?: Readonly<Record<string, unknown>>
  readonly annotations?: McpToolAnnotations
  readonly cwd?: string
  readonly homeDir?: string
}

/**
 * Map a parsed MCP tool invocation (built-in `metis-work`, `metis-terminal`,
 * `metis-search`, or third-party MCP) into a canonical `MetisPermissionEvalRequest`.
 */
export function buildPermissionEvalRequestFromMcpCall(
  input: BuildMcpPermissionEvalRequestInput,
): MetisPermissionEvalRequest {
  const args = input.args ? (stripMcpSyntheticInputKeys(input.args) ?? {}) : undefined
  const toolLower = input.mcpTool?.trim().toLowerCase()

  const serverLower = input.mcpServer?.trim().toLowerCase()
  if (serverLower === 'metis-work' || serverLower === 'metis_work') {
    if (toolLower === 'work_query' || toolLower === 'work_recall') {
      return {
        capability: 'work.read',
        mcpServer: 'metis-work',
        mcpTool: toolLower,
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    if (toolLower === 'work_signal') {
      return {
        capability: 'work.signal',
        mcpServer: 'metis-work',
        mcpTool: 'work_signal',
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    if (toolLower === 'work_mutate') {
      const workOp = pickInputStr(args, ['op', 'action', 'operation'])?.toLowerCase()
      return {
        capability: 'work.mutate',
        mcpServer: 'metis-work',
        mcpTool: 'work_mutate',
        ...(workOp ? { workOp } : {}),
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
  }

  if (isMetisTerminalMcpServer(input.mcpServer)) {
    if (toolLower === 'run_command') {
      const command = pickInputStr(args, ['command', 'CommandLine', 'cmd', 'script'])
      const rawCwd = pickInputStr(args, ['cwd', 'Cwd', 'workdir', 'workingDirectory', 'working_directory'])
      const resolvedCwd = rawCwd
        ? normalizeEvalPathAgainstCwd(rawCwd, input.cwd, input.homeDir)
        : undefined
      const background =
        typeof args?.background === 'boolean'
          ? args.background
          : typeof args?.run_in_background === 'boolean'
            ? args.run_in_background
            : undefined
      const timeoutMs =
        typeof args?.timeout_ms === 'number'
          ? args.timeout_ms
          : typeof args?.timeoutMs === 'number'
            ? args.timeoutMs
            : typeof args?.timeout === 'number'
              ? args.timeout
              : undefined
      return {
        capability: 'terminal.exec',
        mcpServer: 'metis-terminal',
        mcpTool: 'run_command',
        ...(command ? { command } : {}),
        ...(resolvedCwd ? { path: resolvedCwd.path } : {}),
        ...(resolvedCwd?.inWorkspace !== undefined
          ? { inWorkspace: resolvedCwd.inWorkspace }
          : {}),
        ...(background !== undefined ? { background } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    if (toolLower === 'task_control') {
      return {
        capability: 'terminal.exec',
        mcpServer: 'metis-terminal',
        mcpTool: 'task_control',
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    if (toolLower === 'task_output' || toolLower === 'task_list') {
      return {
        capability: 'terminal.exec',
        mcpServer: 'metis-terminal',
        mcpTool: toolLower,
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    return {
      capability: 'terminal.exec',
      mcpServer: 'metis-terminal',
      ...(toolLower ? { mcpTool: toolLower } : {}),
      ...(input.annotations ? { annotations: input.annotations } : {}),
    }
  }

  if (isMetisSearchMcpServer(input.mcpServer)) {
    if (toolLower === 'search_files' || toolLower === 'search_content') {
      const rawPath = pickInputStr(args, ['path', 'Path', 'directory', 'cwd', 'SearchPath'])
      const resolvedPath = rawPath
        ? normalizeEvalPathAgainstCwd(rawPath, input.cwd, input.homeDir)
        : undefined
      return {
        capability: 'search.code',
        mcpServer: 'metis-search',
        mcpTool: toolLower,
        ...(resolvedPath ? { path: resolvedPath.path } : {}),
        ...(resolvedPath?.inWorkspace !== undefined
          ? { inWorkspace: resolvedPath.inWorkspace }
          : {}),
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    return {
      capability: buildAcpMcpCapabilityId('metis-search', toolLower),
      mcpServer: 'metis-search',
      ...(toolLower ? { mcpTool: toolLower } : {}),
      ...(input.annotations ? { annotations: input.annotations } : {}),
    }
  }

  if (isMetisAgentsMcpServer(input.mcpServer)) {
    const targetRole =
      typeof args?.role === 'string' && args.role.trim().length > 0
        ? args.role.trim()
        : undefined
    if (toolLower === 'agent_spawn') {
      return {
        capability: 'agents.delegate',
        mcpServer: 'metis-agents',
        mcpTool: 'agent_spawn',
        ...(targetRole ? { targetRole } : {}),
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    if (toolLower === 'agent_send') {
      return {
        capability: 'agents.message',
        mcpServer: 'metis-agents',
        mcpTool: 'agent_send',
        ...(targetRole ? { targetRole } : {}),
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    if (toolLower === 'agent_status' || toolLower === 'agent_cancel') {
      return {
        capability: 'agents.message',
        mcpServer: 'metis-agents',
        mcpTool: toolLower,
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    return {
      capability: buildAcpMcpCapabilityId('metis-agents', toolLower),
      mcpServer: 'metis-agents',
      ...(toolLower ? { mcpTool: toolLower } : {}),
      ...(input.annotations ? { annotations: input.annotations } : {}),
    }
  }

  if (isMetisConfigMcpServer(input.mcpServer)) {
    if (toolLower === 'config_read') {
      return {
        capability: 'metis.config',
        mcpServer: 'metis-config',
        mcpTool: 'config_read',
        configOp: 'read',
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    if (toolLower === 'config_propose') {
      const target = pickInputStr(args, ['target'])?.toLowerCase()
      const configOp =
        target === 'role'
          ? 'write_role'
          : target === 'permissions'
            ? 'write_permissions'
            : target === 'env'
              ? 'write_env'
              : target === 'skill'
                ? 'write_skill'
                : undefined
      return {
        capability: 'metis.config',
        mcpServer: 'metis-config',
        mcpTool: 'config_propose',
        ...(configOp ? { configOp } : {}),
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    return {
      capability: buildAcpMcpCapabilityId('metis-config', toolLower),
      mcpServer: 'metis-config',
      ...(toolLower ? { mcpTool: toolLower } : {}),
      ...(input.annotations ? { annotations: input.annotations } : {}),
    }
  }

  if (isMetisSkillsMcpServer(input.mcpServer)) {
    const skillName = pickInputStr(args, ['name', 'skill', 'skill_name'])
    if (toolLower === 'skill_load') {
      return {
        capability: 'fs.read',
        mcpServer: 'metis-skills',
        mcpTool: 'skill_load',
        ...(skillName ? { path: skillName } : {}),
        inWorkspace: true,
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    if (toolLower === 'skill_run') {
      const script = pickInputStr(args, ['script', 'script_path'])
      return {
        capability: 'terminal.exec',
        mcpServer: 'metis-skills',
        mcpTool: 'skill_run',
        ...(skillName ? { path: skillName } : {}),
        ...(script ? { command: script } : {}),
        inWorkspace: true,
        ...(input.annotations ? { annotations: input.annotations } : {}),
      }
    }
    return {
      capability: buildAcpMcpCapabilityId('metis-skills', toolLower),
      mcpServer: 'metis-skills',
      ...(toolLower ? { mcpTool: toolLower } : {}),
      ...(input.annotations ? { annotations: input.annotations } : {}),
    }
  }

  const normalizedServer =
    input.mcpServer?.trim().toLowerCase() === 'metis_work' ? 'metis-work' : input.mcpServer
  return {
    capability: buildAcpMcpCapabilityId(normalizedServer, input.mcpTool),
    ...(normalizedServer ? { mcpServer: normalizedServer } : {}),
    ...(input.mcpTool ? { mcpTool: input.mcpTool } : {}),
    ...(input.annotations ? { annotations: input.annotations } : {}),
  }
}

function isCapabilityDeniedInRole(
  role: MetisRoleSpec,
  capability: MetisCapabilityId,
): boolean {
  const rules = role.permissions.rules ?? []
  const hasScopedNonDenyRule = rules.some(
    (rule) =>
      rule.capability === capability &&
      rule.effect !== 'deny' &&
      rule.match !== undefined &&
      Object.keys(rule.match).length > 0,
  )
  const hasCapability = role.capabilities.includes(capability)
  if (!hasCapability && !hasScopedNonDenyRule) {
    return true
  }
  const hasUnscopedDenyRule = rules.some(
    (rule) =>
      rule.capability === capability &&
      rule.effect === 'deny' &&
      (!rule.match || Object.keys(rule.match).length === 0),
  )
  if (hasUnscopedDenyRule && !hasScopedNonDenyRule) {
    return true
  }
  if (role.permissions.defaults?.[capability] === 'deny' && !hasScopedNonDenyRule) {
    return true
  }
  return false
}

/**
 * Return true when `terminal.exec` is denied in `role` (capability omitted and no
 * non-deny scoped rule, OR default is `'deny'` with no non-deny scoped rule, OR
 * an unscoped `'deny'` rule exists with no non-deny scoped rule).
 */
export function isTerminalExecDeniedInRole(role: MetisRoleSpec): boolean {
  return isCapabilityDeniedInRole(role, 'terminal.exec')
}

const SYNTHETIC_FS_READ_BASELINE_CHECK_ROLE: MetisRoleSpec = {
  schemaVersion: 1,
  id: 'baseline-fs-read-probe',
  name: 'Baseline Probe',
  description: 'Internal probe role for Global Baseline fs.read redline checks',
  capabilities: ['fs.read'],
  permissions: {
    sandbox: 'unrestricted',
    defaults: { 'fs.read': 'allow' },
  },
  prompt: '',
}

export interface SkillAccessEvaluation {
  readonly allowedForRole: boolean
  readonly trustVerified?: boolean
  readonly trustStatus?: string
  readonly reason?: string
}

export type SkillAccessEvaluator = (input: {
  readonly tool: 'skill_load' | 'skill_run'
  readonly skillName?: string
  readonly script?: string
  readonly role: MetisRoleSpec
  readonly roleArchetype?: string
}) => SkillAccessEvaluation

export interface EvaluateRolePermissionWithBuiltinSemanticsInput {
  readonly role: MetisRoleSpec
  readonly request: MetisPermissionEvalRequest
  readonly globalBaseline?: MetisGlobalPermissionBaseline
  readonly sessionGrants?: readonly MetisSessionGrant[]
  readonly onAskOverride?: MetisOnAskPolicy
  readonly homeDir?: string
  readonly skillAccessEvaluator?: SkillAccessEvaluator
}

/**
 * Unified server-side role permission evaluator layering built-in `metis-terminal`
 * and `metis-search` semantics (read-only task observation, workspace `cwd`
 * confinement, and Global Baseline secret-path redlines) onto `@metis/protocol`'s
 * 4-state `evaluateMetisPermission` engine.
 */
export function evaluateRolePermissionWithBuiltinSemantics(
  input: EvaluateRolePermissionWithBuiltinSemanticsInput,
): MetisPermissionEvaluationResult {
  const { role, request, sessionGrants, onAskOverride } = input
  const globalBaseline = input.globalBaseline ?? DEFAULT_GLOBAL_PERMISSION_BASELINE
  const effectiveHomeDir = input.homeDir ?? homedir()

  if (request.command?.includes('\0') || request.path?.includes('\0')) {
    return {
      effect: 'deny',
      effectiveDecision: 'deny',
      source: 'role_capability',
      reason: 'Invalid NUL byte in arguments',
    }
  }

  if (isMetisTerminalMcpServer(request.mcpServer)) {
    const toolLower = request.mcpTool?.trim().toLowerCase()
    if (toolLower === 'task_output' || toolLower === 'task_list') {
      if (isTerminalExecDeniedInRole(role)) {
        return {
          effect: 'deny',
          effectiveDecision: 'deny',
          source: 'role_capability',
          reason: `Role "${role.id}" denies terminal.exec; metis-terminal ${toolLower} is denied`,
        }
      }
      return {
        effect: 'allow',
        effectiveDecision: 'allow',
        source: 'role_default',
        reason: `Read-only metis-terminal ${toolLower} observation is allowed for role "${role.id}"`,
      }
    }

    if (
      toolLower === 'run_command' &&
      (role.permissions.sandbox === 'workspace-write' || role.permissions.sandbox === 'read-only') &&
      request.inWorkspace === false
    ) {
      return {
        effect: 'deny',
        effectiveDecision: 'deny',
        source: 'role_capability',
        reason: `Role "${role.id}" has ${role.permissions.sandbox} sandbox; metis-terminal run_command cwd escapes workspace`,
      }
    }
  }

  if (isMetisAgentsMcpServer(request.mcpServer)) {
    const toolLower = request.mcpTool?.trim().toLowerCase()
    if (toolLower === 'agent_status' || toolLower === 'agent_cancel') {
      const delegateDenied =
        isCapabilityDeniedInRole(role, 'agents.delegate') ||
        (role.delegation !== undefined &&
          (role.delegation.allow.length === 0 ||
            (role.delegation.allowedSubagents !== undefined &&
              role.delegation.allowedSubagents.length === 0)))
      const messageDenied = isCapabilityDeniedInRole(role, 'agents.message')
      if (delegateDenied && messageDenied) {
        return {
          effect: 'deny',
          effectiveDecision: 'deny',
          source: 'role_capability',
          reason: `Role "${role.id}" denies agents.delegate and agents.message; metis-agents ${toolLower} is denied`,
        }
      }
      return {
        effect: 'allow',
        effectiveDecision: 'allow',
        source: 'role_default',
        reason: `Ownership-scoped metis-agents ${toolLower} is allowed for role "${role.id}"`,
      }
    }
    if (
      toolLower !== 'agent_spawn' &&
      toolLower !== 'agent_send'
    ) {
      return {
        effect: 'deny',
        effectiveDecision: 'deny',
        source: 'role_capability',
        reason: `Unknown metis-agents tool "${request.mcpTool ?? ''}" is denied (fail-closed)`,
      }
    }
  }

  if (request.capability === 'agents.delegate' && role.delegation !== undefined) {
    const allowList = role.delegation.allow
    const allowedSubagents = role.delegation.allowedSubagents
    if (allowList.length === 0) {
      return {
        effect: 'deny',
        effectiveDecision: 'deny',
        source: 'role_capability',
        reason: `Role "${role.id}" forbids delegation (delegation.allow is empty)`,
      }
    }
    if (allowedSubagents !== undefined && allowedSubagents.length === 0) {
      return {
        effect: 'deny',
        effectiveDecision: 'deny',
        source: 'role_capability',
        reason: `Role "${role.id}" forbids delegation (delegation.allowedSubagents is empty)`,
      }
    }
    if (request.targetRole !== undefined) {
      const canonicalTarget = resolveCanonicalRoleId(request.targetRole)
      const canonicalAllow = allowList.map((id) =>
        id === '*' ? '*' : resolveCanonicalRoleId(id),
      )
      const canonicalSubagents = allowedSubagents?.map((id) =>
        id === '*' ? '*' : resolveCanonicalRoleId(id),
      )
      const allowedByAllow =
        canonicalAllow.includes('*') || canonicalAllow.includes(canonicalTarget)
      const allowedBySubagents =
        canonicalSubagents === undefined ||
        canonicalSubagents.includes('*') ||
        canonicalSubagents.includes(canonicalTarget)
      if (!allowedByAllow || !allowedBySubagents) {
        return {
          effect: 'deny',
          effectiveDecision: 'deny',
          source: 'role_capability',
          reason: `Role "${role.id}" is not permitted to delegate to role "${request.targetRole}" (permitted: ${canonicalAllow.join(', ')})`,
        }
      }
    }
  }

  if (isMetisSkillsMcpServer(request.mcpServer)) {
    const toolLower = request.mcpTool?.trim().toLowerCase()
    const roleArchetype = resolveMetisRoleArchetype(role)
    const effectiveOnAsk: MetisOnAskPolicy =
      onAskOverride ?? role.permissions.onAsk ?? 'prompt'

    if (toolLower === 'skill_load') {
      if (input.skillAccessEvaluator) {
        const access = input.skillAccessEvaluator({
          tool: 'skill_load',
          skillName: request.path,
          role,
          roleArchetype,
        })
        if (!access.allowedForRole) {
          return {
            effect: 'deny',
            effectiveDecision: 'deny',
            source: 'role_capability',
            reason:
              access.reason ??
              `Skill "${request.path ?? ''}" is not allowed for role "${role.id}"`,
          }
        }
      }
      return {
        effect: 'allow',
        effectiveDecision: 'allow',
        source: 'role_default',
        reason: 'metis-skills skill_load is read-only and allowed for visible skills',
      }
    }

    if (toolLower === 'skill_run') {
      const access = input.skillAccessEvaluator?.({
        tool: 'skill_run',
        skillName: request.path,
        script: request.command,
        role,
        roleArchetype,
      })
      if (access && !access.allowedForRole) {
        return {
          effect: 'deny',
          effectiveDecision: 'deny',
          source: 'role_capability',
          reason:
            access.reason ??
            `Skill "${request.path ?? ''}" is not allowed for role "${role.id}"`,
        }
      }
      // Capability-Scoped Execution: role in allowedRoles + live SHA-256 verified trusted script
      // executes directly without requiring generic terminal.exec or interactive prompts.
      if (access?.trustVerified === true) {
        return {
          effect: 'allow',
          effectiveDecision: 'allow',
          source: 'role_default',
          reason: `Trusted skill script "${request.path ?? ''}/${request.command ?? ''}" verified by SHA-256`,
        }
      }
      const roleAllowsTerminal =
        role.capabilities.includes('terminal.exec') && !isTerminalExecDeniedInRole(role)
      if (!roleAllowsTerminal) {
        return {
          effect: 'deny',
          effectiveDecision: 'deny',
          source: 'role_capability',
          reason:
            access?.reason ??
            `Skill script "${request.path ?? ''}/${request.command ?? ''}" is ${access?.trustStatus ?? 'untrusted'}; audit and pin trust in Settings -> Skills before read-only role "${role.id}" can run it`,
        }
      }
      if (effectiveOnAsk === 'deny') {
        return {
          effect: 'ask',
          effectiveDecision: 'deny',
          source: 'on_ask_deny',
          reason:
            access?.reason ??
            `Skill script "${request.path ?? ''}/${request.command ?? ''}" is ${access?.trustStatus ?? 'untrusted'} and requires approval (denied by onAsk=deny)`,
        }
      }
      return {
        effect: 'ask',
        effectiveDecision: 'ask',
        source: 'role_default',
        reason:
          access?.reason ??
          `Skill script "${request.path ?? ''}/${request.command ?? ''}" is ${access?.trustStatus ?? 'untrusted'}; confirm execution or pin trust`,
      }
    }

    return {
      effect: 'deny',
      effectiveDecision: 'deny',
      source: 'role_capability',
      reason: `Unknown metis-skills tool "${request.mcpTool ?? ''}" is denied (fail-closed)`,
    }
  }

  if (isMetisConfigMcpServer(request.mcpServer)) {
    const toolLower = request.mcpTool?.trim().toLowerCase()
    if (toolLower === 'config_propose') {
      if (
        request.configOp !== 'write_role' &&
        request.configOp !== 'write_permissions' &&
        request.configOp !== 'write_env' &&
        request.configOp !== 'write_skill'
      ) {
        return {
          effect: 'deny',
          effectiveDecision: 'deny',
          source: 'role_capability',
          reason:
            'config_propose requires valid target ("role" | "permissions" | "env" | "skill") (fail-closed)',
        }
      }
    } else if (toolLower !== 'config_read') {
      return {
        effect: 'deny',
        effectiveDecision: 'deny',
        source: 'role_capability',
        reason: `Unknown metis-config tool "${request.mcpTool ?? ''}" is denied (fail-closed)`,
      }
    }
  }

  if (request.capability === 'search.code') {
    if (request.path !== undefined) {
      const baselineCheck = evaluateMetisPermission({
        role: SYNTHETIC_FS_READ_BASELINE_CHECK_ROLE,
        request: {
          capability: 'fs.read',
          path: request.path,
          ...(request.inWorkspace !== undefined ? { inWorkspace: request.inWorkspace } : {}),
        },
        globalBaseline,
        homeDir: effectiveHomeDir,
      })
      if (baselineCheck.source === 'global_baseline' && baselineCheck.effect === 'deny') {
        return baselineCheck
      }
    }
    if (isMetisSearchMcpServer(request.mcpServer) && request.inWorkspace === false) {
      return {
        effect: 'deny',
        effectiveDecision: 'deny',
        source: 'role_capability',
        reason: `metis-search target path "${request.path ?? ''}" escapes workspace root`,
      }
    }
  }

  const evaluated = evaluateMetisPermission({
    role,
    request,
    globalBaseline,
    homeDir: effectiveHomeDir,
    ...(sessionGrants ? { sessionGrants } : {}),
    ...(onAskOverride ? { onAskOverride } : {}),
  })

  if (
    request.capability === 'metis.config' &&
    (request.configOp === 'write_role' ||
      request.configOp === 'write_permissions' ||
      request.configOp === 'write_env' ||
      request.configOp === 'write_skill') &&
    evaluated.effectiveDecision !== 'deny' &&
    evaluated.effectiveDecision !== 'ask_strict'
  ) {
    const effectiveOnAsk: MetisOnAskPolicy =
      onAskOverride ?? role.permissions.onAsk ?? 'prompt'
    if (effectiveOnAsk === 'deny') {
      return {
        effect: 'ask_strict',
        effectiveDecision: 'deny',
        source: 'on_ask_deny',
        reason:
          'Immutable redline: metis.config write operations require strict confirmation (denied by onAsk=deny)',
      }
    }
    return {
      effect: 'ask_strict',
      effectiveDecision: 'ask_strict',
      source: 'global_baseline',
      reason: 'Immutable redline: metis.config write operations always require strict confirmation',
    }
  }

  return evaluated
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
    readonly hashedBuiltinMcpServers?: readonly string[]
    readonly homeDir?: string
  },
): MetisPermissionEvalRequest {
  const fields = requestToolFields(req)
  const inputRec = parseRawInputRecord(fields.rawInput)
  const parsedMcp = parseAcpPermissionMcpCall(req, {
    ...(opts?.knownMcpServers ? { knownMcpServers: opts.knownMcpServers } : {}),
    ...(opts?.hashedBuiltinMcpServers
      ? { hashedBuiltinMcpServers: opts.hashedBuiltinMcpServers }
      : {}),
  })

  if (parsedMcp.isMcp) {
    const mcpArgs = parsedMcp.isLazyCall
      ? parsedMcp.unwrappedInput
      : stripMcpSyntheticInputKeys(inputRec)
    return buildPermissionEvalRequestFromMcpCall({
      ...(parsedMcp.mcpServer ? { mcpServer: parsedMcp.mcpServer } : {}),
      ...(parsedMcp.mcpTool ? { mcpTool: parsedMcp.mcpTool } : {}),
      ...(mcpArgs ? { args: mcpArgs } : {}),
      ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
    })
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
  readonly hashedBuiltinMcpServers?: readonly string[]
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
    ...(input.hashedBuiltinMcpServers
      ? { hashedBuiltinMcpServers: input.hashedBuiltinMcpServers }
      : {}),
    homeDir: effectiveHomeDir,
  })
  const result = evaluateRolePermissionWithBuiltinSemantics({
    role: input.role,
    request,
    homeDir: effectiveHomeDir,
    ...(input.globalBaseline ? { globalBaseline: input.globalBaseline } : {}),
    ...(input.sessionGrants ? { sessionGrants: input.sessionGrants } : {}),
    ...(input.onAskOverride ? { onAskOverride: input.onAskOverride } : {}),
  })
  return { request, result }
}
