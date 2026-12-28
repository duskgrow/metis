import {
  parseHostPermissionMode,
  parseMetisToolKind,
  type HostPermissionMode,
  type HostSessionConfigOption,
  type HostSessionSubagentMode,
  type MetisToolKind,
} from './runtime.js'

const MAX_TOOL_COMMAND_CHARS = 2_000
const DEFAULT_MAX_TOOL_BRIEF_CHARS = 240
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g

/** Canonical slash commands that mutate session/host state (vs read-only queries). */
export const MUTATION_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'compact',
  '压缩',
  'clear',
  'reset',
  'new',
  'model',
  '模型',
  'permission',
  '权限',
  'mode',
  'plan',
  '计划',
  'rewind',
  'undo',
  'fork',
  'archive',
  'restore',
  'delete',
  'effort',
  'reasoning',
  'think',
  'thinking',
  'config',
  'set',
  'init',
  'login',
  'logout',
  'rename',
  'title',
  'resume',
  'cancel',
  'stop',
  'add-dir',
  'remove-dir',
])

export const ASK_USER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'ask_user',
  'askuser',
  'ask_question',
  'askquestion',
  'ask_user_question',
  'askuserquestion',
  'user_input',
  'request_user_input',
  'elicitation',
])

export const TODO_TOOL_NAMES: ReadonlySet<string> = new Set([
  'todo',
  'todos',
  'todo_write',
  'todowrite',
  'todo_read',
  'todoread',
  'write_todos',
  'update_todos',
  'update_plan',
  'update_steps',
  'task_create',
  'taskcreate',
  'task_update',
  'taskupdate',
  'task_list',
  'tasklist',
])

export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'subagent',
  'sub_agent',
  'invoke_subagent',
  'manage_subagents',
  'spawn_agent',
  'spawnagent',
  'spawn_subagent',
  'create_subagent',
  'call_subagent',
  'run_subagent',
  'delegate',
  'delegate_subagent',
  'delegate_task',
  'dispatch_agent',
  'agent',
  'task',
  'agent_spawn',
  'agent_send',
  'agent_status',
  'agent_cancel',
])

export const FETCH_TOOL_NAMES: ReadonlySet<string> = new Set([
  'web',
  'fetch',
  'web_fetch',
  'webfetch',
  'web_search',
  'websearch',
  'search_web',
  'google_web_search',
  'fetch_url',
  'read_url',
  'read_url_content',
  'http_request',
  'curl',
  'browse',
  'open_url',
])

export const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'readfile',
  'read_many_files',
  'fs_read',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'cat',
  'head',
  'tail',
  'open_file',
  'get_file',
  'read_notebook',
  'notebook_read',
  'notebookread',
  'read_resource',
  'read_terminal',
])

export const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'write',
  'write_file',
  'writefile',
  'write_to_file',
  'fs_write',
  'fs_edit',
  'edit',
  'edit_file',
  'editfile',
  'multi_edit',
  'multiedit',
  'apply_patch',
  'patch',
  'str_replace',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'replace',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'update_file',
  'insert_text',
  'notebook_edit',
  'notebookedit',
  'save_file',
  'file_edit',
  'file_write',
])

export const WRITE_LIKE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'write',
  'write_file',
  'writefile',
  'write_to_file',
  'fs_write',
  'create_file',
  'save_file',
  'file_write',
])

export const PATCH_LIKE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'apply_patch',
  'patch',
])

export const DELETE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'delete',
  'delete_file',
  'deletefile',
  'fs_delete',
  'remove_file',
  'remove',
  'rm',
  'unlink',
])

export const MOVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'move',
  'move_file',
  'movefile',
  'fs_move',
  'rename',
  'rename_file',
  'mv',
])

export const SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
  'fs_search',
  'fs_list',
  'fs_glob',
  'search',
  'grep',
  'grep_search',
  'ripgrep',
  'ripgrep_search',
  'rg',
  'glob',
  'find',
  'find_by_name',
  'find_files',
  'find_in_files',
  'list_dir',
  'list_directory',
  'list_files',
  'ls',
  'codebase_search',
  'file_search',
  'search_files',
  'search_content',
  'search_code',
])

export const EXECUTE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'pwsh',
  'powershell',
  'zsh',
  'fish',
  'sh',
  'shell',
  'shell_exec',
  'cmd',
  'terminal',
  'exec',
  'execute',
  'run_code',
  'run_command',
  'run_shell',
  'run_shell_command',
  'run_terminal_cmd',
  'execute_command',
  'command_status',
  'send_command_input',
  'shell_command',
  'local_shell',
  'exec_command',
  'write_stdin',
])

export const THINK_TOOL_NAMES: ReadonlySet<string> = new Set([
  'think',
  'thinking',
  'sequential_thinking',
  'sequentialthinking',
  'plan',
  'scratchpad',
  'reason',
  'reflect',
])

export const SKILL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'skill',
  'skills',
  'skill_load',
  'skill_run',
  'load_skill',
  'loadskill',
  'use_skill',
  'useskill',
  'read_skill',
  'readskill',
  'invoke_skill',
  'invokeskill',
  'activate_skill',
  'activateskill',
  'get_skill',
  'getskill',
  'run_skill',
  'runskill',
])

export const RAW_TOOL_KIND_ALIASES: Readonly<Record<string, MetisToolKind>> = {
  write: 'edit',
  patch: 'edit',
  replace: 'edit',
  create: 'edit',
  remove: 'delete',
  rm: 'delete',
  rename: 'move',
  mv: 'move',
  find: 'search',
  grep: 'search',
  glob: 'search',
  list: 'search',
  bash: 'execute',
  shell: 'execute',
  terminal: 'execute',
  command: 'execute',
  run: 'execute',
  web: 'fetch',
  http: 'fetch',
  browser: 'fetch',
  url: 'fetch',
  thought: 'think',
  reasoning: 'think',
  plan: 'think',
  question: 'ask_user',
  ask: 'ask_user',
  elicitation: 'ask_user',
  todos: 'todo',
  checklist: 'todo',
  skills: 'skill',
}

export const FILE_MODIFYING_TOOL_KINDS: ReadonlySet<MetisToolKind> = new Set<MetisToolKind>([
  'edit',
  'delete',
  'move',
  'execute',
])

/** Lazy MCP dispatcher tool names that wrap an arbitrary `(server, tool, arguments)` invocation. */
export const LAZY_MCP_DISPATCHER_NAMES: ReadonlySet<string> = new Set([
  'call_mcp_tool',
  'mcp_call_tool',
])

/** Canonical MCP server name for the Metis built-in Work OS runtime. */
export const METIS_WORK_MCP_SERVER = 'metis-work' as const

/** Canonical built-in Metis Work OS 4-verb tool names (bare DSH native & MCP forms). */
export const METIS_WORK_TOOL_NAMES: ReadonlySet<string> = new Set([
  'work_query',
  'work_recall',
  'work_mutate',
  'work_signal',
])

/** Canonical MCP server name for the Metis built-in terminal runtime. */
export const METIS_TERMINAL_MCP_SERVER = 'metis-terminal' as const

/** Canonical MCP server name for the Metis built-in search runtime. */
export const METIS_SEARCH_MCP_SERVER = 'metis-search' as const

/** Canonical MCP server name for the Metis built-in subagent delegation runtime. */
export const METIS_AGENTS_MCP_SERVER = 'metis-agents' as const

/** Canonical MCP server name for the Metis built-in config management runtime. */
export const METIS_CONFIG_MCP_SERVER = 'metis-config' as const

/** Canonical MCP server name for the Metis built-in unified Agent Skills runtime. */
export const METIS_SKILLS_MCP_SERVER = 'metis-skills' as const

/** Built-in Metis-owned MCP server names always known for prefix disambiguation & canonicalization. */
export const BUILTIN_KNOWN_MCP_SERVERS: readonly string[] = [
  METIS_WORK_MCP_SERVER,
  METIS_TERMINAL_MCP_SERVER,
  METIS_SEARCH_MCP_SERVER,
  METIS_AGENTS_MCP_SERVER,
  METIS_CONFIG_MCP_SERVER,
  METIS_SKILLS_MCP_SERVER,
]

/** Model-injected synthetic summary keys that are not real MCP tool arguments. */
export const MCP_SYNTHETIC_INPUT_KEYS: ReadonlySet<string> = new Set([
  'toolSummary',
  'ToolSummary',
  'tool_summary',
])

/** Semantic tool kinds an MCP tool may project onto without losing its top-level `'mcp'` identity. */
export type MetisMcpSemanticKind = Exclude<MetisToolKind, 'mcp' | 'other'>

/** Canonical list of `MetisMcpSemanticKind` values. */
export const METIS_MCP_SEMANTIC_KINDS = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'fetch',
  'think',
  'subagent',
  'ask_user',
  'todo',
  'skill',
] as const satisfies readonly MetisMcpSemanticKind[]

/** Fail-closed access classification for MCP tools used by permission/risk policies. */
export type MetisMcpAccessClass = 'read' | 'write' | 'unknown'

/** Narrow an arbitrary value to a canonical `MetisMcpSemanticKind`. */
export function parseMetisMcpSemanticKind(value: unknown): MetisMcpSemanticKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_MCP_SEMANTIC_KINDS.find((kind) => kind === normalized)
}

export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
  readonly openWorldHint?: boolean
}

export interface ParseMcpToolCallInput {
  readonly name?: string
  readonly rawInput?: unknown
  readonly structuredInput?: Readonly<Record<string, unknown>>
  readonly explicitServer?: string
  readonly explicitTool?: string
  readonly meta?: Readonly<Record<string, unknown>>
  readonly knownMcpServers?: readonly string[]
  /**
   * Opt-in allowlist of canonical built-in Metis MCP server names (e.g. `['metis-agents', 'metis-search']`)
   * for which AGY-style `<builtin>_<8 lowercase hex>` collision suffixes may be normalized back
   * to the canonical built-in server name. Exact entries in `knownMcpServers` always take precedence.
   */
  readonly hashedBuiltinMcpServers?: readonly string[]
}

export interface ParsedMcpToolCall {
  readonly isMcp: boolean
  readonly isLazyCall: boolean
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly unwrappedInput?: Record<string, unknown>
  readonly toolSummary?: string
  readonly annotations?: McpToolAnnotations
  readonly explicitSemanticKind?: MetisMcpSemanticKind
}

export interface ClassifyMcpSemanticsInput {
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly rawKind?: string
  readonly isLazyCall?: boolean
  readonly annotations?: McpToolAnnotations
  readonly explicitSemanticKind?: MetisMcpSemanticKind | (string & {})
}

export interface IsFileModifyingToolNameOptions {
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly mcpSemanticKind?: MetisMcpSemanticKind
}

const SUBAGENT_TOOL_SUFFIX_RE =
  /(?:^|[:/._-])(invoke_subagent|manage_subagents|spawn_agent|spawnagent|spawn_subagent|dispatch_agent|subagent|sub_agent|agent_spawn|agent_send|agent_status|agent_cancel)$/
const SUBAGENT_MANAGEMENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'manage_subagents',
  'manage_subagent',
  'list_subagents',
  'agent_status',
  'agent_cancel',
])
const SUBAGENT_MANAGEMENT_TOOL_SUFFIX_RE =
  /(?:^|[:/._-])(manage_subagents|manage_subagent|list_subagents|agent_status|agent_cancel)$/
const SKILL_TOOL_SUFFIX_RE =
  /(?:^|[:/._-])(skill_load|skill_run|load_skill|use_skill|invoke_skill|activate_skill|read_skill|run_skill)$/
const FILE_MODIFYING_TOOL_NAME_RE =
  /(?:^|[_:/.-])(?:edit|write|patch|apply[_-]?patch|delete|remove|rm|unlink|move|mv|rename|create[_-]?file|replace|insert|multi[_-]?edit|str[_-]?replace|notebook[_-]?edit|bash|shell|sh|zsh|cmd|pwsh|powershell|terminal|exec|run[_-]?command|execute[_-]?command|command)(?:$|[_:/.-])/i

const VALID_SUBAGENT_MODES: ReadonlySet<string> = new Set<HostSessionSubagentMode>([
  'one-shot',
  'continuable',
  'external',
  'unknown',
])

const CONFIG_EFFORT_OPTION_IDS: ReadonlySet<string> = new Set([
  'thought_level',
  'thoughtlevel',
  'reasoning_effort',
  'thinking_level',
  'effort',
  'variant',
])

function optStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRecordFromInput(value: unknown): Record<string, unknown> | undefined {
  if (isPlainRecord(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || !trimmed.startsWith('{')) return undefined
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isPlainRecord(parsed)) return parsed
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractMcpToolSummary(
  record: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (!record) return undefined
  return optStr(record.toolSummary) ?? optStr(record.ToolSummary) ?? optStr(record.tool_summary)
}

function parseMcpToolAnnotations(value: unknown): McpToolAnnotations | undefined {
  if (!isPlainRecord(value)) return undefined
  const readOnlyHint = typeof value.readOnlyHint === 'boolean' ? value.readOnlyHint : undefined
  const destructiveHint =
    typeof value.destructiveHint === 'boolean' ? value.destructiveHint : undefined
  const idempotentHint =
    typeof value.idempotentHint === 'boolean' ? value.idempotentHint : undefined
  const openWorldHint = typeof value.openWorldHint === 'boolean' ? value.openWorldHint : undefined
  if (
    readOnlyHint === undefined &&
    destructiveHint === undefined &&
    idempotentHint === undefined &&
    openWorldHint === undefined
  ) {
    return undefined
  }
  return {
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    ...(destructiveHint !== undefined ? { destructiveHint } : {}),
    ...(idempotentHint !== undefined ? { idempotentHint } : {}),
    ...(openWorldHint !== undefined ? { openWorldHint } : {}),
  }
}

function mergeMcpToolAnnotations(
  base: McpToolAnnotations | undefined,
  override: McpToolAnnotations | undefined,
): McpToolAnnotations | undefined {
  if (!base) return override
  if (!override) return base
  const readOnlyHint = override.readOnlyHint ?? base.readOnlyHint
  const destructiveHint = override.destructiveHint ?? base.destructiveHint
  const idempotentHint = override.idempotentHint ?? base.idempotentHint
  const openWorldHint = override.openWorldHint ?? base.openWorldHint
  return {
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    ...(destructiveHint !== undefined ? { destructiveHint } : {}),
    ...(idempotentHint !== undefined ? { idempotentHint } : {}),
    ...(openWorldHint !== undefined ? { openWorldHint } : {}),
  }
}

function toUnderscoredServerPrefix(serverLower: string): string {
  return serverLower.replace(/[-.:/\s]+/g, '_')
}

/** Return true when `server` refers to the built-in `metis-work` MCP server. */
export function isMetisWorkMcpServer(server: string | undefined): boolean {
  const norm = optStr(server)?.toLowerCase()
  if (!norm) return false
  return norm === 'metis-work' || norm === 'metis_work'
}

/** Return true when `server` refers to the built-in `metis-terminal` MCP server. */
export function isMetisTerminalMcpServer(server: string | undefined): boolean {
  const norm = optStr(server)?.toLowerCase()
  if (!norm) return false
  return norm === 'metis-terminal' || norm === 'metis_terminal'
}

/** Return true when `server` refers to the built-in `metis-search` MCP server. */
export function isMetisSearchMcpServer(server: string | undefined): boolean {
  const norm = optStr(server)?.toLowerCase()
  if (!norm) return false
  return norm === 'metis-search' || norm === 'metis_search'
}

/** Return true when `server` refers to the built-in `metis-agents` MCP server. */
export function isMetisAgentsMcpServer(server: string | undefined): boolean {
  const norm = optStr(server)?.toLowerCase()
  if (!norm) return false
  return norm === 'metis-agents' || norm === 'metis_agents'
}

/** Return true when `server` refers to the built-in `metis-config` MCP server. */
export function isMetisConfigMcpServer(server: string | undefined): boolean {
  const norm = optStr(server)?.toLowerCase()
  if (!norm) return false
  return norm === 'metis-config' || norm === 'metis_config'
}

/** Return true when `server` refers to the built-in `metis-skills` MCP server. */
export function isMetisSkillsMcpServer(server: string | undefined): boolean {
  const norm = optStr(server)?.toLowerCase()
  if (!norm) return false
  return norm === 'metis-skills' || norm === 'metis_skills'
}

function collectKnownMcpServers(
  knownMcpServers?: readonly string[],
  extraServers?: readonly (string | undefined)[],
): readonly string[] {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const source of [knownMcpServers, BUILTIN_KNOWN_MCP_SERVERS]) {
    if (!source) continue
    for (const raw of source) {
      const trimmed = optStr(raw)
      if (!trimmed) continue
      const key = trimmed.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(trimmed)
    }
  }
  if (extraServers) {
    for (const raw of extraServers) {
      const trimmed = optStr(raw)
      if (!trimmed) continue
      const canonical = canonicalizeMcpServer(trimmed, merged)
      const key = canonical.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(canonical)
    }
  }
  return merged
}

const HASHED_BUILTIN_MCP_SERVER_RE =
  /^(metis[-_](?:work|terminal|search|agents|config|skills))_([0-9a-f]{8})$/i
const HASHED_BUILTIN_MCP_TOOL_RE =
  /^(metis[-_](?:work|terminal|search|agents|config|skills))_([0-9a-f]{8})_(.+)$/i
const LOWER_HEX8_RE = /^[0-9a-f]{8}$/

/** Returns `true` when `server` is one of Metis's built-in capability MCP servers. */
export function isAnyBuiltinMcpServer(server: string | undefined): boolean {
  return (
    isMetisWorkMcpServer(server) ||
    isMetisTerminalMcpServer(server) ||
    isMetisSearchMcpServer(server) ||
    isMetisAgentsMcpServer(server) ||
    isMetisConfigMcpServer(server) ||
    isMetisSkillsMcpServer(server)
  )
}

function buildAllowedHashedBuiltinSet(
  hashedBuiltinMcpServers?: readonly string[],
): ReadonlySet<string> | undefined {
  if (!hashedBuiltinMcpServers || hashedBuiltinMcpServers.length === 0) return undefined
  const allowed = new Set<string>()
  for (const raw of hashedBuiltinMcpServers) {
    const trimmed = optStr(raw)
    if (!trimmed) continue
    const canonical = canonicalizeMcpServer(trimmed, BUILTIN_KNOWN_MCP_SERVERS)
    if (isAnyBuiltinMcpServer(canonical)) {
      allowed.add(canonical)
    }
  }
  return allowed.size > 0 ? allowed : undefined
}

function hasExactOrUnderscoredKnownServer(
  rawServer: string,
  knownServers: readonly string[],
): boolean {
  const rawLower = rawServer.toLowerCase()
  const rawUnderscored = toUnderscoredServerPrefix(rawLower)
  for (const known of knownServers) {
    const knownLower = known.toLowerCase()
    if (knownLower === rawLower || toUnderscoredServerPrefix(knownLower) === rawUnderscored) {
      return true
    }
  }
  return false
}

function matchAuthorizedHashedBuiltinServer(
  rawServer: string,
  configuredKnownServers: readonly string[],
  allowedHashedBuiltins: ReadonlySet<string> | undefined,
): string | undefined {
  if (!allowedHashedBuiltins) return undefined
  if (hasExactOrUnderscoredKnownServer(rawServer, configuredKnownServers)) {
    return undefined
  }
  const match = HASHED_BUILTIN_MCP_SERVER_RE.exec(rawServer)
  if (!match || !match[1] || !match[2] || !LOWER_HEX8_RE.test(match[2])) {
    return undefined
  }
  const canonical = canonicalizeMcpServer(match[1], BUILTIN_KNOWN_MCP_SERVERS)
  return allowedHashedBuiltins.has(canonical) ? canonical : undefined
}

/**
 * Resolve an AGY-disambiguated built-in MCP server alias (`<builtin>_<8 lowercase hex>`)
 * back to its canonical built-in name when explicitly authorized by `hashedBuiltinMcpServers`
 * and not shadowed by an explicit entry in `knownMcpServers`.
 */
export function resolveHashedBuiltinMcpServerAlias(
  rawServer: string | undefined,
  opts?: {
    readonly knownMcpServers?: readonly string[]
    readonly hashedBuiltinMcpServers?: readonly string[]
  },
): string | undefined {
  const trimmed = optStr(rawServer)
  if (!trimmed) return undefined
  const allowed = buildAllowedHashedBuiltinSet(opts?.hashedBuiltinMcpServers)
  if (!allowed) return undefined
  const configuredKnown = collectKnownMcpServers(opts?.knownMcpServers)
  return matchAuthorizedHashedBuiltinServer(trimmed, configuredKnown, allowed)
}

function canonicalizeMcpServer(
  rawServer: string,
  knownServers: readonly string[],
  allowedHashedBuiltins?: ReadonlySet<string>,
): string {
  const rawLower = rawServer.toLowerCase()
  for (const known of knownServers) {
    if (known.toLowerCase() === rawLower) return known
  }
  const rawUnderscored = toUnderscoredServerPrefix(rawLower)
  for (const known of knownServers) {
    if (toUnderscoredServerPrefix(known.toLowerCase()) === rawUnderscored) return known
  }
  const hashedCanonical = matchAuthorizedHashedBuiltinServer(
    rawServer,
    knownServers,
    allowedHashedBuiltins,
  )
  if (hashedCanonical !== undefined) return hashedCanonical
  return rawServer
}

interface ServerPrefixCandidate {
  readonly prefix: string
  readonly canonicalServer: string
  readonly isExact: boolean
}

function buildServerPrefixCandidates(
  knownServers: readonly string[],
): readonly ServerPrefixCandidate[] {
  const seen = new Set<string>()
  const entries: ServerPrefixCandidate[] = []
  for (const known of knownServers) {
    const rawLower = known.toLowerCase()
    if (!seen.has(rawLower)) {
      seen.add(rawLower)
      entries.push({ prefix: rawLower, canonicalServer: known, isExact: true })
    }
  }
  for (const known of knownServers) {
    const underscored = toUnderscoredServerPrefix(known.toLowerCase())
    if (!seen.has(underscored)) {
      seen.add(underscored)
      entries.push({ prefix: underscored, canonicalServer: known, isExact: false })
    }
  }
  entries.sort((a, b) => {
    if (b.prefix.length !== a.prefix.length) return b.prefix.length - a.prefix.length
    if (a.isExact !== b.isExact) return a.isExact ? -1 : 1
    return 0
  })
  return entries
}

function isModifyingBareToolName(rawName: string): boolean {
  const strippedLower = stripToolNamespace(rawName).toLowerCase()
  if (
    EDIT_TOOL_NAMES.has(strippedLower) ||
    DELETE_TOOL_NAMES.has(strippedLower) ||
    MOVE_TOOL_NAMES.has(strippedLower) ||
    EXECUTE_TOOL_NAMES.has(strippedLower)
  ) {
    return true
  }
  return FILE_MODIFYING_TOOL_NAME_RE.test(rawName) || FILE_MODIFYING_TOOL_NAME_RE.test(strippedLower)
}

function truncateBoundedText(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return `${text.slice(0, maxChars - 1)}…`
}

/**
 * Strip a leading vendor/namespace prefix (`default_api:read_file`, `tools/edit`)
 * while preserving MCP tool prefixes (`mcp__*`, `mcp_*`, `mcp:*`, `mcp/*`).
 */
export function stripToolNamespace(rawName: string): string {
  const trimmed = rawName.trim()
  const lower = trimmed.toLowerCase()
  if (
    lower.startsWith('mcp__') ||
    lower.startsWith('mcp_') ||
    lower.startsWith('mcp:') ||
    lower.startsWith('mcp/')
  ) {
    return trimmed
  }
  const colonIdx = trimmed.lastIndexOf(':')
  if (colonIdx >= 0 && colonIdx < trimmed.length - 1) {
    return trimmed.slice(colonIdx + 1)
  }
  const slashIdx = trimmed.lastIndexOf('/')
  if (slashIdx >= 0 && slashIdx < trimmed.length - 1) {
    return trimmed.slice(slashIdx + 1)
  }
  return trimmed
}

/** Return true if a tool name uses one of the canonical MCP prefixes. */
export function isMcpPrefixedToolName(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return (
    lower.startsWith('mcp__') ||
    lower.startsWith('mcp_') ||
    lower.startsWith('mcp:') ||
    lower.startsWith('mcp/')
  )
}

/** Return true when `name` refers to a lazy MCP dispatcher (`call_mcp_tool`, `mcp_call_tool`). */
export function isLazyMcpToolName(name: string | undefined): boolean {
  const raw = optStr(name)
  if (!raw) return false
  return LAZY_MCP_DISPATCHER_NAMES.has(stripToolNamespace(raw).toLowerCase())
}

/**
 * Return true when `name` is an unprefixed, non-namespaced bare built-in Metis Work OS
 * tool name (`work_query`, `work_recall`, `work_mutate`, `work_signal`) as registered
 * natively on DSH sessions. Rejects MCP-prefixed (`mcp_*`), lazy (`call_mcp_tool`),
 * and external namespaced (`foreign:work_query`, `foreign/work_query`) forms.
 */
export function isBareMetisWorkToolName(name: string | undefined): boolean {
  const trimmed = optStr(name)
  if (!trimmed) return false
  if (trimmed.includes(':') || trimmed.includes('/')) return false
  if (isMcpPrefixedToolName(trimmed) || isLazyMcpToolName(trimmed)) return false
  return METIS_WORK_TOOL_NAMES.has(trimmed.toLowerCase())
}

const UNSAFE_MCP_INPUT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

/**
 * Strip model-injected synthetic summary keys (`toolSummary`, `ToolSummary`, `tool_summary`)
 * and prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * from an MCP argument object, returning a shallow copy (or `undefined` if `args` is `undefined`).
 */
export function stripMcpSyntheticInputKeys(
  args: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (!args) return undefined
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (MCP_SYNTHETIC_INPUT_KEYS.has(key) || UNSAFE_MCP_INPUT_KEYS.has(key)) continue
    Object.defineProperty(out, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }
  return out
}

/**
 * Parse and normalize any MCP tool invocation across direct prefixed tools
 * (`mcp__server__tool`, `mcp_server_tool`, `mcp:server:tool`, `mcp/server/tool`),
 * lazy dispatchers (`call_mcp_tool`, `mcp_call_tool`), and explicit/meta-annotated calls.
 */
export function parseMcpToolCall(input: ParseMcpToolCallInput): ParsedMcpToolCall {
  const rootMeta = isPlainRecord(input.meta)
    ? isPlainRecord(input.meta._meta)
      ? input.meta._meta
      : input.meta
    : undefined
  const mcpMeta = rootMeta && isPlainRecord(rootMeta.mcp) ? rootMeta.mcp : undefined
  const metisMeta = rootMeta && isPlainRecord(rootMeta.metis) ? rootMeta.metis : undefined

  const metaServer = mcpMeta
    ? (optStr(mcpMeta.server) ?? optStr(mcpMeta.serverName) ?? optStr(mcpMeta.mcpServer))
    : undefined
  const metaTool = mcpMeta
    ? (optStr(mcpMeta.tool) ?? optStr(mcpMeta.toolName) ?? optStr(mcpMeta.mcpTool))
    : undefined
  const annotations = mergeMcpToolAnnotations(
    parseMcpToolAnnotations(rootMeta?.annotations),
    parseMcpToolAnnotations(mcpMeta?.annotations),
  )
  const explicitSemanticKind =
    parseMetisMcpSemanticKind(metisMeta?.semanticKind) ??
    parseMetisMcpSemanticKind(mcpMeta?.semanticKind)

  const explicitServer = optStr(input.explicitServer)
  const explicitTool = optStr(input.explicitTool)
  const trimmedName = optStr(input.name)
  const configuredKnownServers = collectKnownMcpServers(input.knownMcpServers)
  const allowedHashedBuiltins = buildAllowedHashedBuiltinSet(input.hashedBuiltinMcpServers)
  const knownServers = collectKnownMcpServers(input.knownMcpServers, [explicitServer, metaServer])
  const outerRecord = isPlainRecord(input.structuredInput)
    ? input.structuredInput
    : parseRecordFromInput(input.rawInput)
  const outerToolSummary = extractMcpToolSummary(outerRecord)

  if (isLazyMcpToolName(trimmedName)) {
    const rawServer =
      (outerRecord
        ? (optStr(outerRecord.ServerName) ??
          optStr(outerRecord.serverName) ??
          optStr(outerRecord.server_name) ??
          optStr(outerRecord.server))
        : undefined) ??
      explicitServer ??
      metaServer
    const mcpServer = rawServer
      ? canonicalizeMcpServer(rawServer, configuredKnownServers, allowedHashedBuiltins)
      : undefined
    const mcpTool =
      (outerRecord
        ? (optStr(outerRecord.ToolName) ??
          optStr(outerRecord.toolName) ??
          optStr(outerRecord.tool_name) ??
          optStr(outerRecord.tool))
        : undefined) ??
      explicitTool ??
      metaTool
    const rawUnwrapped = outerRecord
      ? (parseRecordFromInput(outerRecord.Arguments) ??
        parseRecordFromInput(outerRecord.arguments) ??
        parseRecordFromInput(outerRecord.args) ??
        parseRecordFromInput(outerRecord.input))
      : undefined
    const toolSummary = outerToolSummary ?? extractMcpToolSummary(rawUnwrapped)
    const unwrappedInput = stripMcpSyntheticInputKeys(rawUnwrapped)

    return {
      isMcp: true,
      isLazyCall: true,
      ...(mcpServer !== undefined ? { mcpServer } : {}),
      ...(mcpTool !== undefined ? { mcpTool } : {}),
      ...(unwrappedInput !== undefined ? { unwrappedInput } : {}),
      ...(toolSummary !== undefined ? { toolSummary } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
      ...(explicitSemanticKind !== undefined ? { explicitSemanticKind } : {}),
    }
  }

  let isPrefixed = false
  let parsedServer: string | undefined
  let parsedTool: string | undefined

  if (trimmedName) {
    const stripped = stripToolNamespace(trimmedName)
    const candidates = stripped === trimmedName ? [trimmedName] : [trimmedName, stripped]
    for (const candidate of candidates) {
      const lower = candidate.toLowerCase()
      if (lower.startsWith('mcp__')) {
        isPrefixed = true
        const rest = candidate.slice(5)
        const sepIdx = rest.indexOf('__')
        if (sepIdx > 0 && sepIdx < rest.length - 2) {
          parsedServer = canonicalizeMcpServer(
            rest.slice(0, sepIdx),
            configuredKnownServers,
            allowedHashedBuiltins,
          )
          parsedTool = rest.slice(sepIdx + 2)
        } else if (rest.length > 0) {
          parsedTool = rest
        }
        break
      }
      if (lower.startsWith('mcp:') || lower.startsWith('mcp/')) {
        isPrefixed = true
        const sep = candidate[3] ?? ':'
        const rest = candidate.slice(4)
        const sepIdx = rest.indexOf(sep)
        if (sepIdx > 0 && sepIdx < rest.length - 1) {
          parsedServer = canonicalizeMcpServer(
            rest.slice(0, sepIdx),
            configuredKnownServers,
            allowedHashedBuiltins,
          )
          parsedTool = rest.slice(sepIdx + 1)
        } else if (rest.length > 0) {
          parsedTool = rest
        }
        break
      }
      if (lower.startsWith('mcp_')) {
        isPrefixed = true
        const rest = candidate.slice(4)
        const restLower = rest.toLowerCase()
        const prefixCandidates = buildServerPrefixCandidates(knownServers)
        let matchedKnown = false
        for (const entry of prefixCandidates) {
          if (restLower.startsWith(`${entry.prefix}_`) && rest.length > entry.prefix.length + 1) {
            if (allowedHashedBuiltins && isAnyBuiltinMcpServer(entry.canonicalServer)) {
              const hashedMatch = HASHED_BUILTIN_MCP_TOOL_RE.exec(rest)
              if (hashedMatch && hashedMatch[1] && hashedMatch[2] && hashedMatch[3]) {
                const rawAlias = `${hashedMatch[1]}_${hashedMatch[2]}`
                const canonical = matchAuthorizedHashedBuiltinServer(
                  rawAlias,
                  configuredKnownServers,
                  allowedHashedBuiltins,
                )
                if (canonical !== undefined) {
                  parsedServer = canonical
                  parsedTool = hashedMatch[3]
                  matchedKnown = true
                  break
                }
              }
            }
            parsedServer = entry.canonicalServer
            parsedTool = rest.slice(entry.prefix.length + 1)
            matchedKnown = true
            break
          }
        }
        if (!matchedKnown) {
          const sepIdx = rest.indexOf('_')
          if (sepIdx > 0 && sepIdx < rest.length - 1) {
            parsedServer = canonicalizeMcpServer(
              rest.slice(0, sepIdx),
              configuredKnownServers,
              allowedHashedBuiltins,
            )
            parsedTool = rest.slice(sepIdx + 1)
          } else if (rest.length > 0) {
            parsedTool = rest
          }
        }
        break
      }
    }
  }

  const rawResolvedServer = explicitServer ?? metaServer ?? parsedServer
  const mcpServer = rawResolvedServer
    ? canonicalizeMcpServer(rawResolvedServer, configuredKnownServers, allowedHashedBuiltins)
    : undefined
  const isMcp = Boolean(isPrefixed || mcpServer !== undefined || explicitTool || metaTool)
  const fallbackTool =
    isMcp && !isPrefixed && trimmedName ? optStr(stripToolNamespace(trimmedName)) : undefined
  const mcpTool = explicitTool ?? metaTool ?? parsedTool ?? fallbackTool

  return {
    isMcp,
    isLazyCall: false,
    ...(mcpServer !== undefined ? { mcpServer } : {}),
    ...(mcpTool !== undefined ? { mcpTool } : {}),
    ...(outerToolSummary !== undefined ? { toolSummary: outerToolSummary } : {}),
    ...(annotations !== undefined ? { annotations } : {}),
    ...(explicitSemanticKind !== undefined ? { explicitSemanticKind } : {}),
  }
}

/**
 * Classify an MCP tool call into an optional semantic kind (`read`, `search`, `edit`, etc.)
 * while leaving arbitrary 3rd-party verbs unclassified (`undefined`).
 */
export function classifyMcpSemanticKind(
  input: ClassifyMcpSemanticsInput,
): MetisMcpSemanticKind | undefined {
  const explicit = parseMetisMcpSemanticKind(input.explicitSemanticKind)
  if (explicit) return explicit

  const rawTool = optStr(input.mcpTool)
  const toolLower = rawTool ? stripToolNamespace(rawTool).toLowerCase() : undefined
  if (isMetisWorkMcpServer(input.mcpServer) && toolLower) {
    switch (toolLower) {
      case 'work_query':
        return 'read'
      case 'work_recall':
        return 'search'
      case 'work_mutate':
        return 'edit'
      case 'work_signal':
        return undefined
      default:
        break
    }
  }

  // Must run before generic sets like TODO_TOOL_NAMES so `metis-terminal`
  // `task_list` classifies as `'execute'` rather than `'todo'`.
  if (isMetisTerminalMcpServer(input.mcpServer) && toolLower) {
    switch (toolLower) {
      case 'run_command':
      case 'task_output':
      case 'task_list':
      case 'task_control':
        return 'execute'
      default:
        break
    }
  }

  if (isMetisSearchMcpServer(input.mcpServer) && toolLower) {
    switch (toolLower) {
      case 'search_files':
      case 'search_content':
        return 'search'
      default:
        break
    }
  }

  if (isMetisAgentsMcpServer(input.mcpServer) && toolLower) {
    switch (toolLower) {
      case 'agent_spawn':
      case 'agent_send':
      case 'agent_status':
      case 'agent_cancel':
        return 'subagent'
      default:
        break
    }
  }

  if (isMetisConfigMcpServer(input.mcpServer) && toolLower) {
    switch (toolLower) {
      case 'config_read':
        return 'read'
      case 'config_propose':
        return 'edit'
      default:
        break
    }
  }

  if (isMetisSkillsMcpServer(input.mcpServer) && toolLower) {
    switch (toolLower) {
      case 'skill_load':
      case 'skill_run':
        return 'skill'
      default:
        break
    }
  }

  const normalizedRawKind = optStr(input.rawKind)?.toLowerCase()
  if (
    normalizedRawKind &&
    normalizedRawKind !== 'other' &&
    normalizedRawKind !== 'unknown' &&
    normalizedRawKind !== 'tool' &&
    normalizedRawKind !== 'mcp'
  ) {
    const resolved =
      parseMetisToolKind(normalizedRawKind) ?? RAW_TOOL_KIND_ALIASES[normalizedRawKind]
    if (resolved && resolved !== 'mcp' && resolved !== 'other') {
      // Never blindly trust generic ACP transport rawKind 'execute' for eager or lazy MCP tools
      // unless the unwrapped tool name itself is a canonical execute tool (or explicitSemanticKind
      // was provided above).
      if (resolved !== 'execute' || (toolLower !== undefined && EXECUTE_TOOL_NAMES.has(toolLower))) {
        return resolved
      }
    }
  }

  if (toolLower) {
    if (ASK_USER_TOOL_NAMES.has(toolLower)) return 'ask_user'
    if (TODO_TOOL_NAMES.has(toolLower)) return 'todo'
    if (SKILL_TOOL_NAMES.has(toolLower)) return 'skill'
    if (FETCH_TOOL_NAMES.has(toolLower)) return 'fetch'
    if (READ_TOOL_NAMES.has(toolLower)) return 'read'
    if (EDIT_TOOL_NAMES.has(toolLower)) return 'edit'
    if (DELETE_TOOL_NAMES.has(toolLower)) return 'delete'
    if (MOVE_TOOL_NAMES.has(toolLower)) return 'move'
    if (SEARCH_TOOL_NAMES.has(toolLower)) return 'search'
    if (EXECUTE_TOOL_NAMES.has(toolLower)) return 'execute'
  }

  return undefined
}

/**
 * Fail-closed access classification for MCP tools.
 * Never guesses `'read'` from unannotated 3rd-party tool names.
 */
export function classifyMcpToolAccess(input: ClassifyMcpSemanticsInput): MetisMcpAccessClass {
  if (input.annotations?.destructiveHint === true) return 'write'
  if (input.annotations?.readOnlyHint === true) return 'read'

  const rawTool = optStr(input.mcpTool)
  const toolLower = rawTool ? stripToolNamespace(rawTool).toLowerCase() : undefined
  if (isMetisWorkMcpServer(input.mcpServer) && toolLower) {
    if (
      toolLower === 'work_query' ||
      toolLower === 'work_recall' ||
      toolLower === 'work_signal'
    ) {
      return 'read'
    }
    if (toolLower === 'work_mutate') return 'write'
  }
  if (isMetisTerminalMcpServer(input.mcpServer) && toolLower) {
    if (toolLower === 'run_command' || toolLower === 'task_control') return 'write'
    if (toolLower === 'task_output' || toolLower === 'task_list') return 'read'
  }
  if (isMetisSearchMcpServer(input.mcpServer) && toolLower) {
    if (toolLower === 'search_files' || toolLower === 'search_content') return 'read'
  }
  if (isMetisAgentsMcpServer(input.mcpServer) && toolLower) {
    if (toolLower === 'agent_status') return 'read'
    if (
      toolLower === 'agent_spawn' ||
      toolLower === 'agent_send' ||
      toolLower === 'agent_cancel'
    ) {
      return 'write'
    }
  }
  if (isMetisConfigMcpServer(input.mcpServer) && toolLower) {
    if (toolLower === 'config_read') return 'read'
    if (toolLower === 'config_propose') return 'write'
  }
  if (isMetisSkillsMcpServer(input.mcpServer) && toolLower) {
    if (toolLower === 'skill_load') return 'read'
    if (toolLower === 'skill_run') return 'write'
  }

  return 'unknown'
}

/** Return true when `name` refers to a subagent delegation or management tool. */
export function isSubagentToolName(name: string | undefined): boolean {
  if (!name) return false
  const trimmed = name.trim()
  if (!trimmed) return false
  const lowerFull = trimmed.toLowerCase()
  if (SUBAGENT_TOOL_NAMES.has(lowerFull) || SUBAGENT_TOOL_SUFFIX_RE.test(lowerFull)) {
    return true
  }
  const strippedLower = stripToolNamespace(trimmed).toLowerCase()
  return SUBAGENT_TOOL_NAMES.has(strippedLower) || SUBAGENT_TOOL_SUFFIX_RE.test(strippedLower)
}

/**
 * Return true when `name` refers to a non-drilldown subagent management/status tool
 * (`manage_subagents`, `list_subagents`, `agent_status`, `agent_cancel`, and their MCP/namespaced forms).
 */
export function isSubagentManagementToolName(name: string | undefined): boolean {
  if (!name) return false
  const trimmed = name.trim()
  if (!trimmed) return false
  const lowerFull = trimmed.toLowerCase()
  if (
    SUBAGENT_MANAGEMENT_TOOL_NAMES.has(lowerFull) ||
    SUBAGENT_MANAGEMENT_TOOL_SUFFIX_RE.test(lowerFull)
  ) {
    return true
  }
  const strippedLower = stripToolNamespace(trimmed).toLowerCase()
  return (
    SUBAGENT_MANAGEMENT_TOOL_NAMES.has(strippedLower) ||
    SUBAGENT_MANAGEMENT_TOOL_SUFFIX_RE.test(strippedLower)
  )
}

/**
 * Return true when `name` refers to a subagent delegation/execution tool that spawns
 * or drives a child session (`agent_spawn`, `agent_send`, `invoke_subagent`, etc.,
 * including MCP-prefixed and AGY-hashed forms), excluding read/management tools like
 * `agent_status`, `agent_cancel`, and `manage_subagents`.
 */
export function isSubagentDelegationToolName(name: string | undefined): boolean {
  return isSubagentToolName(name) && !isSubagentManagementToolName(name)
}

/**
 * Return true when a tool (by name and/or canonical `toolKind`) may mutate
 * files on disk or run shell commands that invalidate git working-tree status.
 */
export function isFileModifyingToolName(
  name: string | undefined,
  toolKind?: string,
  opts?: IsFileModifyingToolNameOptions,
): boolean {
  const rawName = optStr(name)
  let effectiveMcpServer = optStr(opts?.mcpServer)
  let effectiveMcpTool = optStr(opts?.mcpTool)
  if (!effectiveMcpServer && rawName) {
    const stripped = stripToolNamespace(rawName)
    if (isMcpPrefixedToolName(rawName) || isMcpPrefixedToolName(stripped)) {
      const parsed = parseMcpToolCall({ name: rawName })
      effectiveMcpServer = parsed.mcpServer
      if (!effectiveMcpTool) effectiveMcpTool = parsed.mcpTool
    } else {
      const slashIdx = rawName.indexOf('/')
      if (slashIdx > 0 && slashIdx < rawName.length - 1) {
        const candidateServer = rawName.slice(0, slashIdx)
        if (
          isMetisWorkMcpServer(candidateServer) ||
          isMetisSearchMcpServer(candidateServer) ||
          isMetisTerminalMcpServer(candidateServer) ||
          isMetisAgentsMcpServer(candidateServer) ||
          isMetisConfigMcpServer(candidateServer) ||
          isMetisSkillsMcpServer(candidateServer)
        ) {
          effectiveMcpServer = candidateServer
          if (!effectiveMcpTool) effectiveMcpTool = rawName.slice(slashIdx + 1)
        }
      }
    }
  }
  const effectiveMcpToolLower = effectiveMcpTool
    ? stripToolNamespace(effectiveMcpTool).toLowerCase()
    : undefined

  if (!effectiveMcpServer && rawName && isBareMetisWorkToolName(rawName)) {
    return false
  }
  if (isMetisWorkMcpServer(effectiveMcpServer)) {
    return false
  }
  if (isMetisSearchMcpServer(effectiveMcpServer)) {
    return false
  }
  if (isMetisTerminalMcpServer(effectiveMcpServer)) {
    if (effectiveMcpToolLower === 'task_output' || effectiveMcpToolLower === 'task_list') {
      return false
    }
    if (effectiveMcpToolLower === 'run_command' || effectiveMcpToolLower === 'task_control') {
      return true
    }
  }
  if (isMetisConfigMcpServer(effectiveMcpServer)) {
    if (effectiveMcpToolLower === 'config_propose') {
      return true
    }
    if (effectiveMcpToolLower === 'config_read') {
      return false
    }
  }
  if (isMetisSkillsMcpServer(effectiveMcpServer)) {
    if (effectiveMcpToolLower === 'skill_load') {
      return false
    }
    if (effectiveMcpToolLower === 'skill_run') {
      return true
    }
  }
  if (isMetisAgentsMcpServer(effectiveMcpServer)) {
    if (effectiveMcpToolLower === 'agent_status') {
      return false
    }
  }
  if (opts?.mcpSemanticKind) {
    return FILE_MODIFYING_TOOL_KINDS.has(opts.mcpSemanticKind)
  }

  const normalizedKind = optStr(toolKind)?.toLowerCase()
  const isLazy = isLazyMcpToolName(rawName)
  const mcpTool = optStr(opts?.mcpTool)

  if (isLazy || normalizedKind === 'mcp' || mcpTool !== undefined) {
    if (mcpTool) {
      return isModifyingBareToolName(mcpTool)
    }
    if (isLazy) {
      return false
    }
  }

  if (normalizedKind) {
    const parsedKind = parseMetisToolKind(normalizedKind) ?? RAW_TOOL_KIND_ALIASES[normalizedKind]
    if (parsedKind && FILE_MODIFYING_TOOL_KINDS.has(parsedKind)) {
      return true
    }
  }

  if (!rawName) return false
  return isModifyingBareToolName(rawName)
}

export interface ClassifyMetisToolKindInput {
  readonly name?: string
  readonly rawKind?: string
  readonly toolKind?: string
  readonly isSubagent?: boolean
  readonly delegatedChildSessionId?: string
  readonly mcpServer?: string
}

/**
 * Classify any DSH or ACP tool call into one of the 14 canonical `MetisToolKind`s.
 */
export function classifyMetisToolKind(input: ClassifyMetisToolKindInput): MetisToolKind {
  if (input.isSubagent === true || optStr(input.delegatedChildSessionId) !== undefined) {
    return 'subagent'
  }

  const rawName = optStr(input.name)
  const strippedName = rawName ? stripToolNamespace(rawName) : undefined
  const lowerName = strippedName?.toLowerCase()
  const rawKindNormalized = (optStr(input.rawKind) ?? optStr(input.toolKind))?.toLowerCase()

  if (
    optStr(input.mcpServer) !== undefined ||
    rawKindNormalized === 'mcp' ||
    (rawName !== undefined && isMcpPrefixedToolName(rawName)) ||
    (strippedName !== undefined && isMcpPrefixedToolName(strippedName)) ||
    isLazyMcpToolName(rawName)
  ) {
    return 'mcp'
  }

  if (lowerName) {
    if (ASK_USER_TOOL_NAMES.has(lowerName)) return 'ask_user'
    if (TODO_TOOL_NAMES.has(lowerName)) return 'todo'
    if (SKILL_TOOL_NAMES.has(lowerName) || SKILL_TOOL_SUFFIX_RE.test(lowerName)) {
      return 'skill'
    }
    if (isSubagentToolName(rawName)) {
      return 'subagent'
    }
  }

  if (
    rawKindNormalized &&
    rawKindNormalized !== 'other' &&
    rawKindNormalized !== 'unknown' &&
    rawKindNormalized !== 'tool'
  ) {
    const direct = parseMetisToolKind(rawKindNormalized)
    if (direct && direct !== 'other') return direct
    const aliased = RAW_TOOL_KIND_ALIASES[rawKindNormalized]
    if (aliased) return aliased
  }

  if (lowerName) {
    if (FETCH_TOOL_NAMES.has(lowerName)) return 'fetch'
    if (READ_TOOL_NAMES.has(lowerName)) return 'read'
    if (EDIT_TOOL_NAMES.has(lowerName)) return 'edit'
    if (DELETE_TOOL_NAMES.has(lowerName)) return 'delete'
    if (MOVE_TOOL_NAMES.has(lowerName)) return 'move'
    if (SEARCH_TOOL_NAMES.has(lowerName)) return 'search'
    if (EXECUTE_TOOL_NAMES.has(lowerName)) return 'execute'
    if (THINK_TOOL_NAMES.has(lowerName)) return 'think'
  }

  return 'other'
}

export interface ExtractToolCommandInput {
  readonly explicitCommand?: unknown
  readonly structuredInput?: Readonly<Record<string, unknown>>
  readonly toolKind: MetisToolKind
  readonly maxChars?: number
}

function extractCommandString(value: unknown, maxChars: number): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? truncateBoundedText(trimmed, maxChars) : undefined
  }
  if (Array.isArray(value)) {
    const parts = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    if (parts.length > 0) {
      return truncateBoundedText(parts.join(' ').trim(), maxChars)
    }
  }
  return undefined
}

/** Extract a bounded command string for execute tool calls from explicit fields or structured input. */
export function extractToolCommand(options: ExtractToolCommandInput): string | undefined {
  const maxChars = options.maxChars ?? MAX_TOOL_COMMAND_CHARS
  const direct = extractCommandString(options.explicitCommand, maxChars)
  if (direct) return direct
  if (options.toolKind !== 'execute' || !options.structuredInput) return undefined
  return (
    extractCommandString(options.structuredInput.command, maxChars) ??
    extractCommandString(options.structuredInput.cmd, maxChars) ??
    extractCommandString(options.structuredInput.CommandLine, maxChars) ??
    extractCommandString(options.structuredInput.command_line, maxChars) ??
    extractCommandString(options.structuredInput.script, maxChars) ??
    extractCommandString(options.structuredInput.code, maxChars)
  )
}

export interface ExtractToolBriefInput {
  readonly explicitBrief?: unknown
  readonly structuredInput?: Readonly<Record<string, unknown>>
  readonly title?: unknown
  readonly summary?: unknown
  readonly command?: string
  readonly name?: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly maxChars?: number
}

const GENERIC_TOOL_TITLE_WRAPPER_RE =
  /^(?:run|running|call|calling|execute|executing|invoke|invoking)\s+(.+)$/i

function sanitizeBriefText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const collapsed = value
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!collapsed) return undefined
  return truncateBoundedText(collapsed, maxChars)
}

function normalizeForComparison(text: string): string {
  return text
    .replace(/^`+|`+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * Returns `true` when `candidate` merely echoes the raw tool name, MCP `server / tool`
 * identifier, ACP wrapper title (`Run mcp_...` / `Call ...`), or raw shell command.
 */
export function isRedundantToolBrief(
  candidate: string,
  options: {
    readonly command?: string
    readonly name?: string
    readonly mcpServer?: string
    readonly mcpTool?: string
  },
): boolean {
  const normCandidate = normalizeForComparison(candidate)
  if (!normCandidate) return true

  const wrapperMatch = GENERIC_TOOL_TITLE_WRAPPER_RE.exec(normCandidate)
  const unwrappedCandidate = wrapperMatch?.[1] ? normalizeForComparison(wrapperMatch[1]) : normCandidate
  const candidateForms =
    unwrappedCandidate !== normCandidate
      ? [normCandidate, unwrappedCandidate]
      : [normCandidate]

  const redundantNames = new Set<string>()
  const addNameForm = (raw: string | undefined): void => {
    if (!raw) return
    const norm = normalizeForComparison(raw)
    if (norm) redundantNames.add(norm)
    const stripped = normalizeForComparison(stripToolNamespace(raw))
    if (stripped) redundantNames.add(stripped)
  }

  addNameForm(options.name)
  addNameForm(options.mcpTool)

  const normServer = options.mcpServer ? normalizeForComparison(options.mcpServer) : undefined
  const normTool = options.mcpTool
    ? normalizeForComparison(stripToolNamespace(options.mcpTool))
    : undefined
  if (normServer && normTool) {
    const serverForms = [normServer, normServer.replace(/-/g, '_')]
    for (const s of serverForms) {
      redundantNames.add(`${s} / ${normTool}`)
      redundantNames.add(`${s}/${normTool}`)
      redundantNames.add(`${s}:${normTool}`)
      redundantNames.add(`${s} ${normTool}`)
      redundantNames.add(`mcp_${s}_${normTool}`)
      redundantNames.add(`mcp__${s}__${normTool}`)
      redundantNames.add(`mcp:${s}:${normTool}`)
      redundantNames.add(`mcp/${s}/${normTool}`)
    }
  }

  for (const form of candidateForms) {
    if (redundantNames.has(form)) return true
    if (wrapperMatch && /^(?:default_api:)?mcp[_:/]\S+$/.test(form)) {
      return true
    }
  }

  if (options.command) {
    const normCmd = normalizeForComparison(options.command)
    if (normCmd && normCandidate === normCmd) return true
    if (normCmd && options.name) {
      const stripped = normalizeForComparison(stripToolNamespace(options.name))
      if (
        normCandidate === `${stripped}: ${normCmd}` ||
        normCandidate === `${stripped} ${normCmd}`
      ) {
        return true
      }
    }
    if (normCmd && normCmd.length > 40 && normCandidate.endsWith('…')) {
      const prefix = normCandidate.slice(0, -1).trim()
      if (prefix.length >= 20 && normCmd.startsWith(prefix)) {
        return true
      }
    }
    if (normCmd && normCmd.length > 40 && normCandidate.endsWith('...')) {
      const prefix = normCandidate.slice(0, -3).trim()
      if (prefix.length >= 20 && normCmd.startsWith(prefix)) {
        return true
      }
    }
  }
  return false
}

/**
 * Extract a concise human-readable intent/brief description for a tool call from:
 * 1. Explicit `brief` field
 * 2. Structured input `brief` / `description` / `toolSummary` / `ToolSummary` / `summary` / `title`
 * 3. Concise ACP `title` or `summary` when it adds information beyond the raw command & tool identity
 */
export function extractToolBrief(options: ExtractToolBriefInput): string | undefined {
  const maxChars = options.maxChars ?? DEFAULT_MAX_TOOL_BRIEF_CHARS
  const redundancyCtx = {
    ...(options.command ? { command: options.command } : {}),
    ...(options.name ? { name: options.name } : {}),
    ...(options.mcpServer ? { mcpServer: options.mcpServer } : {}),
    ...(options.mcpTool ? { mcpTool: options.mcpTool } : {}),
  }

  const explicit = sanitizeBriefText(options.explicitBrief, maxChars)
  if (explicit && !isRedundantToolBrief(explicit, redundancyCtx)) {
    return explicit
  }

  const input = options.structuredInput
  if (input) {
    const fromInput =
      sanitizeBriefText(input.brief, maxChars) ??
      sanitizeBriefText(input.description, maxChars) ??
      sanitizeBriefText(input.toolSummary, maxChars) ??
      sanitizeBriefText(input.ToolSummary, maxChars) ??
      sanitizeBriefText(input.tool_summary, maxChars) ??
      sanitizeBriefText(input.summary, maxChars) ??
      sanitizeBriefText(input.title, maxChars)
    if (fromInput && !isRedundantToolBrief(fromInput, redundancyCtx)) {
      return fromInput
    }
  }

  for (const rawTitle of [options.title, options.summary]) {
    if (typeof rawTitle !== 'string') continue
    if (rawTitle.includes('\n') || rawTitle.includes('\r')) continue
    const trimmed = sanitizeBriefText(rawTitle, maxChars)
    if (!trimmed) continue
    if (trimmed.length > 160) continue
    if (!isRedundantToolBrief(trimmed, redundancyCtx)) {
      return trimmed
    }
  }

  return undefined
}

/** Normalize an arbitrary value to a canonical `HostSessionSubagentMode`. */
export function normalizeSubagentMode(raw: unknown): HostSessionSubagentMode | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  return VALID_SUBAGENT_MODES.has(normalized)
    ? (normalized as HostSessionSubagentMode)
    : undefined
}

/** Map a DSH permission preset name or canonical mode to `HostPermissionMode`. */
export function mapDshPermissionPreset(preset: unknown): HostPermissionMode | undefined {
  if (typeof preset !== 'string') return undefined
  switch (preset.trim().toLowerCase()) {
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
      return parseHostPermissionMode(preset)
  }
}

/** Extract canonical `model` and `effort` values from session `configOptions`. */
export function extractConfigModelAndEffort(
  configOptions: readonly HostSessionConfigOption[] | undefined,
): {
  readonly model?: string
  readonly effort?: string
} {
  if (!Array.isArray(configOptions)) return {}
  let model: string | undefined
  let effort: string | undefined
  for (const item of configOptions) {
    if (!item) continue
    const val = optStr(item.currentValue)
    if (!val) continue
    const idLower = optStr(item.id)?.toLowerCase()
    const catLower = optStr(item.category)?.toLowerCase()
    if (!model && (idLower === 'model' || catLower === 'model')) {
      model = val
    } else if (
      !effort &&
      ((idLower !== undefined && CONFIG_EFFORT_OPTION_IDS.has(idLower)) ||
        catLower === 'thought_level' ||
        catLower === 'reasoning')
    ) {
      effort = val
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  }
}
