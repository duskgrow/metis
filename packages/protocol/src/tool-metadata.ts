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

const SUBAGENT_TOOL_SUFFIX_RE =
  /(?:^|[:/._-])(invoke_subagent|manage_subagents|spawn_agent|spawnagent|spawn_subagent|dispatch_agent|subagent|sub_agent)$/
const SKILL_TOOL_SUFFIX_RE =
  /(?:^|[:/._-])(load_skill|use_skill|invoke_skill|activate_skill|read_skill|run_skill)$/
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
 * Return true when a tool (by name and/or canonical `toolKind`) may mutate
 * files on disk or run shell commands that invalidate git working-tree status.
 */
export function isFileModifyingToolName(
  name: string | undefined,
  toolKind?: string,
): boolean {
  const normalizedKind = optStr(toolKind)?.toLowerCase()
  if (normalizedKind) {
    const parsedKind = parseMetisToolKind(normalizedKind) ?? RAW_TOOL_KIND_ALIASES[normalizedKind]
    if (parsedKind && FILE_MODIFYING_TOOL_KINDS.has(parsedKind)) {
      return true
    }
  }
  const rawName = optStr(name)
  if (!rawName) return false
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
    (strippedName !== undefined && isMcpPrefixedToolName(strippedName))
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
  readonly maxChars?: number
}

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

function isRedundantWithCommandOrName(
  candidate: string,
  command: string | undefined,
  name: string | undefined,
): boolean {
  const normCandidate = normalizeForComparison(candidate)
  if (!normCandidate) return true
  if (name) {
    const normName = normalizeForComparison(name)
    const normStripped = normalizeForComparison(stripToolNamespace(name))
    if (normCandidate === normName || normCandidate === normStripped) {
      return true
    }
  }
  if (command) {
    const normCmd = normalizeForComparison(command)
    if (normCmd && normCandidate === normCmd) return true
    if (normCmd && name) {
      const stripped = normalizeForComparison(stripToolNamespace(name))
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
 * 2. Structured input `brief` / `description` / `toolSummary` / `ToolSummary`
 * 3. Concise ACP `title` or `summary` when it adds information beyond the raw command & bare tool name
 */
export function extractToolBrief(options: ExtractToolBriefInput): string | undefined {
  const maxChars = options.maxChars ?? DEFAULT_MAX_TOOL_BRIEF_CHARS
  const explicit = sanitizeBriefText(options.explicitBrief, maxChars)
  if (explicit && !isRedundantWithCommandOrName(explicit, options.command, options.name)) {
    return explicit
  }

  const input = options.structuredInput
  if (input) {
    const fromInput =
      sanitizeBriefText(input.brief, maxChars) ??
      sanitizeBriefText(input.description, maxChars) ??
      sanitizeBriefText(input.toolSummary, maxChars) ??
      sanitizeBriefText(input.ToolSummary, maxChars)
    if (fromInput && !isRedundantWithCommandOrName(fromInput, options.command, options.name)) {
      return fromInput
    }
  }

  for (const rawTitle of [options.title, options.summary]) {
    if (typeof rawTitle !== 'string') continue
    if (rawTitle.includes('\n') || rawTitle.includes('\r')) continue
    const trimmed = sanitizeBriefText(rawTitle, maxChars)
    if (!trimmed) continue
    if (trimmed.length > 160) continue
    if (!isRedundantWithCommandOrName(trimmed, options.command, options.name)) {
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
