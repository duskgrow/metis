import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  SKILL_TOOL_NAMES,
  type HostSessionOrigin,
  type MetisGlobalPermissionBaseline,
  type MetisRoleSpec,
} from '@metis/protocol'
import type { AgyHookPathRule, AgySessionHookPolicyFile } from './agy-hook-shim.ts'
import {
  composeMetisPromptStack,
  type MetisPromptDelegationContext,
} from './prompt-stack.ts'

export type AgyBackendMode = 'native' | 'metis-mcp'

export interface AgyRoleCompilerOptions {
  readonly overlayDir: string
  readonly policiesDir: string
  readonly hookShimPath?: string
  readonly nodeExecPath?: string
  readonly terminalBackend?: AgyBackendMode
  readonly delegationBackend?: AgyBackendMode
  readonly brandName?: string
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
}

export interface CompileAgyRoleOptions {
  readonly globalBaseline?: MetisGlobalPermissionBaseline
  readonly availableRoles?: readonly MetisRoleSpec[]
  readonly delegationContext?: MetisPromptDelegationContext
  readonly modelId?: string
  readonly attachedMcpServers?: readonly string[]
  readonly extraSystemPromptAppend?: string
  readonly origin?: HostSessionOrigin
  readonly terminalBackend?: AgyBackendMode
  readonly delegationBackend?: AgyBackendMode
  readonly platform?: NodeJS.Platform
}

export interface CompiledAgyRole {
  readonly roleId: string
  readonly agentName: string
  readonly extraArgs: readonly string[]
  readonly overlayDir: string
  readonly tools: readonly string[]
  readonly meta: {
    readonly antigravity: {
      readonly systemPrompt: { readonly append: string }
      readonly eagerMcpServers?: readonly string[]
    }
  }
  readonly writeSessionPolicy: (driverSessionId: string, cwd?: string) => string
  readonly cleanupSessionPolicy: (driverSessionId: string) => void
}

/**
 * Derive a deterministic AGY `--agent` profile name from the normalized built-in
 * tool set signature so distinct roles sharing identical built-in tools reuse a
 * single shared `agy acp` process while keeping per-session prompts, MCP servers,
 * and PreToolUse policy files completely isolated.
 */
export function computeAgyToolProfileName(input: {
  readonly tools: readonly string[]
  readonly excludeDefaultComponents?: boolean
  readonly origin?: HostSessionOrigin
}): string {
  if (input.origin === 'sidecar') {
    return 'metis-sidecar'
  }
  const sortedTools = [...new Set(input.tools.map((t) => t.trim()).filter(Boolean))].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  )
  const payload = JSON.stringify({
    v: 1,
    excludeDefaultComponents: input.excludeDefaultComponents === true,
    tools: sortedTools,
  })
  const hash8 = createHash('sha256').update(payload).digest('hex').slice(0, 8)
  return `metis-profile-${hash8}`
}

const KNOWN_AGY_BUILTIN_TOOLS: readonly string[] = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'manage_task',
  'search_web',
  'generate_image',
  'ask_question',
  'update_steps',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'swarm',
  'run_workflow',
  'schedule',
]

const AGY_WRITE_TOOL_ALIASES: readonly string[] = [
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'write',
  'edit',
  'delete_file',
  'move_file',
  'rename_file',
]

const YAML_RESERVED_SCALARS: ReadonlySet<string> = new Set([
  'true',
  'false',
  'null',
  'yes',
  'no',
  'on',
  'off',
  'y',
  'n',
  '~',
  '.nan',
  '.inf',
  '+.inf',
  '-.inf',
])

const YAML_NUMERIC_SCALAR_RE =
  /^[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?)$/

const SAFE_DRIVER_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/

function writeTextIfChangedAtomicSync(filePath: string, content: string, mode = 0o600): void {
  try {
    if (existsSync(filePath)) {
      const existing = readFileSync(filePath, 'utf8')
      if (existing === content) return
    }
  } catch {
    // Re-write below if unreadable.
  }

  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    try {
      renameSync(tmpPath, filePath)
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        writeFileSync(filePath, content, { encoding: 'utf8', mode })
        try {
          unlinkSync(tmpPath)
        } catch {
          // Best-effort cleanup.
        }
      } else {
        throw renameErr
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort cleanup.
    }
    throw err
  }
}

export function quoteCommandArg(arg: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    const escaped = arg
      .replace(/(\\*)"/g, '$1$1\\"')
      .replace(/(\\*)$/, '$1$1')
    return `"${escaped}"`
  }
  const escaped = arg.replace(/([\\"$`])/g, '\\$1')
  return `"${escaped}"`
}

export function formatYamlScalarString(value: string): string {
  const lower = value.toLowerCase()
  if (
    value.length === 0 ||
    YAML_RESERVED_SCALARS.has(lower) ||
    YAML_NUMERIC_SCALAR_RE.test(value)
  ) {
    return JSON.stringify(value)
  }
  if (/^[A-Za-z0-9_][A-Za-z0-9._/+-]*(?: [A-Za-z0-9._/+-]+)*$/.test(value)) {
    return value
  }
  return JSON.stringify(value)
}

function resolveDefaultHookShimPath(): string {
  const selfDir = dirname(fileURLToPath(import.meta.url))
  const siblingJs = join(selfDir, 'agy-hook-shim.js')
  if (existsSync(siblingJs)) return siblingJs
  const distJs = resolve(selfDir, '..', 'dist', 'agy-hook-shim.js')
  if (existsSync(distJs)) return distJs
  return join(selfDir, 'agy-hook-shim.ts')
}

function hasScopedWriteAllowRule(role: MetisRoleSpec): boolean {
  return (role.permissions.rules ?? []).some(
    (rule) =>
      rule.capability === 'fs.write' &&
      rule.effect === 'allow' &&
      rule.match?.paths !== undefined &&
      rule.match.paths.length > 0,
  )
}

function mapRoleCapabilitiesToAgyTools(
  role: MetisRoleSpec,
  terminalBackend: AgyBackendMode,
  delegationBackend: AgyBackendMode,
  remainingDelegationDepth?: number,
): string[] {
  const capSet = new Set<string>(role.capabilities)
  const tools: string[] = []
  const add = (tool: string): void => {
    if (!tools.includes(tool)) tools.push(tool)
  }

  if (capSet.has('fs.read')) {
    add('read_file')
  }
  const canWriteFiles =
    hasScopedWriteAllowRule(role) ||
    (capSet.has('fs.write') && role.permissions.sandbox !== 'read-only')
  if (canWriteFiles) {
    add('write_file')
    add('edit_file')
  }
  if (capSet.has('web.search')) {
    add('search_web')
  }
  if (capSet.has('media.generate_image')) {
    add('generate_image')
  }
  if (capSet.has('ui.ask_user')) {
    add('ask_question')
  }
  if (capSet.has('ui.steps')) {
    add('update_steps')
  }
  if (capSet.has('terminal.exec') && terminalBackend === 'native') {
    add('run_command')
    add('manage_task')
  }
  const hasDepthBudget = remainingDelegationDepth === undefined || remainingDelegationDepth > 0
  if (
    hasDepthBudget &&
    capSet.has('agents.delegate') &&
    delegationBackend === 'native' &&
    (role.delegation?.allow.length ?? 0) > 0
  ) {
    add('invoke_subagent')
    add('define_subagent')
    add('manage_subagents')
    add('send_message')
  }
  if (hasDepthBudget && capSet.has('agents.message') && delegationBackend === 'native') {
    add('send_message')
  }

  return tools
}

function deriveAllowedSubagentTypes(
  role: MetisRoleSpec,
  toolSet: ReadonlySet<string>,
): readonly string[] | undefined {
  if (!toolSet.has('invoke_subagent')) return undefined
  const delegation = role.delegation
  if (!delegation) return undefined

  const explicitSubagents = delegation.allowedSubagents
    ?.map((s) => s.trim())
    .filter((s) => s.length > 0)
  const explicitAllow = delegation.allow
    .map((s) => s.trim())
    .filter((s) => s.length > 0)

  const hasWildcardSub = explicitSubagents?.includes('*') ?? false
  const hasWildcardAllow = explicitAllow.includes('*')

  let source: string[]
  if (delegation.allowedSubagents !== undefined && !hasWildcardSub) {
    if (!hasWildcardAllow && explicitAllow.length > 0) {
      const allowSet = new Set(explicitAllow.map((s) => s.toLowerCase()))
      source = (explicitSubagents ?? []).filter((s) => allowSet.has(s.toLowerCase()))
    } else {
      source = explicitSubagents ?? []
    }
  } else if (!hasWildcardAllow) {
    source = explicitAllow
  } else {
    return undefined
  }

  return [...new Set(source)]
}

function isCapabilityPermittedByRole(
  role: MetisRoleSpec,
  capability:
    | 'terminal.exec'
    | 'search.code'
    | 'agents.delegate'
    | 'agents.message'
    | 'metis.config'
    | 'work.read'
    | 'work.signal'
    | 'work.mutate',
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
    return false
  }
  const hasUnscopedDenyRule = rules.some(
    (rule) =>
      rule.capability === capability &&
      rule.effect === 'deny' &&
      (!rule.match || Object.keys(rule.match).length === 0),
  )
  if (hasUnscopedDenyRule && !hasScopedNonDenyRule) {
    return false
  }
  if (role.permissions.defaults?.[capability] === 'deny' && !hasScopedNonDenyRule) {
    return false
  }
  return true
}

/**
 * SSOT predicate determining whether a role should have the built-in
 * `metis-terminal` capability MCP attached (true whenever `terminal.exec` is
 * allowed or asked — i.e., not denied).
 */
export function shouldAttachMetisTerminal(role: MetisRoleSpec): boolean {
  return isCapabilityPermittedByRole(role, 'terminal.exec')
}

/**
 * SSOT V3 conditional code-search predicate: attach `metis-search` when the
 * role permits `search.code` AND (`!shouldAttachMetisTerminal(role)` OR
 * `platform === 'win32'`). On POSIX roles with terminal access, omit
 * `metis-search` to save AGY prompt schema budget.
 */
export function shouldAttachMetisSearch(
  role: MetisRoleSpec,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!isCapabilityPermittedByRole(role, 'search.code')) {
    return false
  }
  return !shouldAttachMetisTerminal(role) || platform === 'win32'
}

/**
 * SSOT predicate determining whether a role should have the built-in
 * `metis-agents` delegation MCP attached (true when the role permits
 * `agents.delegate` with non-empty `delegation.allow` and remaining depth > 0,
 * OR permits `agents.message` while not depth-exhausted).
 */
export function shouldAttachMetisAgents(
  role: MetisRoleSpec,
  remainingDelegationDepth?: number,
): boolean {
  if (remainingDelegationDepth !== undefined && remainingDelegationDepth <= 0) {
    return false
  }
  const canDelegate =
    isCapabilityPermittedByRole(role, 'agents.delegate') &&
    (role.delegation === undefined ||
      (role.delegation.allow.length > 0 && role.delegation.maxDepth !== 0))
  const canMessage = isCapabilityPermittedByRole(role, 'agents.message')
  return canDelegate || canMessage
}

/**
 * SSOT predicate determining whether a session should have the built-in
 * `metis-work` capability MCP shim attached via `InternalCapabilityBridge`.
 * Returns `false` unconditionally for `origin === 'sidecar'`, and `true` if
 * the role permits any of `'work.read' | 'work.signal' | 'work.mutate'`.
 */
export function shouldAttachMetisWork(
  role: MetisRoleSpec | undefined,
  origin?: HostSessionOrigin,
): boolean {
  if (origin === 'sidecar') return false
  if (!role) return false
  return (
    isCapabilityPermittedByRole(role, 'work.read') ||
    isCapabilityPermittedByRole(role, 'work.signal') ||
    isCapabilityPermittedByRole(role, 'work.mutate')
  )
}

/**
 * SSOT predicate determining whether a role should have the built-in
 * `metis-config` configuration MCP attached (true when the role permits `metis.config`).
 */
export function shouldAttachMetisConfig(role: MetisRoleSpec): boolean {
  return isCapabilityPermittedByRole(role, 'metis.config')
}

/**
 * SSOT predicate determining whether a session should have the built-in
 * `metis-skills` unified Agent Skills MCP attached. Always `false` for `origin === 'sidecar'`.
 */
export function shouldAttachMetisSkills(
  role: MetisRoleSpec | undefined,
  origin?: HostSessionOrigin,
): boolean {
  if (origin === 'sidecar') return false
  return role !== undefined
}

/**
 * SSOT predicate determining whether `metis-skills` should expose `skill_run`
 * alongside `skill_load`. True when the role has at least one visible skill with
 * bundled `scripts/*` OR permits `terminal.exec`; always `false` for `sidecar`.
 */
export function shouldEnableMetisSkillRun(
  role: MetisRoleSpec | undefined,
  origin?: HostSessionOrigin,
  hasRunnableSkills?: boolean,
): boolean {
  if (origin === 'sidecar' || !role) return false
  return hasRunnableSkills === true || shouldAttachMetisTerminal(role)
}

/** Unmanaged host skill directories fenced from direct ACP engine reads unless cwd is inside them. */
export const UNMANAGED_HOST_SKILL_READ_DENY_PATTERNS: readonly string[] = [
  '~/.agents/skills/**',
  '~/.claude/skills/**',
  '~/.dsh/skills/**',
]

/** Bare engine-native skill tools always denied so Metis Host owns the skill surface. */
export const DENIED_NATIVE_SKILL_TOOLS: readonly string[] = [
  ...new Set([
    ...[...SKILL_TOOL_NAMES].filter((t) => t !== 'skill_load' && t !== 'skill_run'),
    'skill_search',
  ]),
]

function deriveEagerMcpServers(
  role: MetisRoleSpec,
  attachedMcpServers?: readonly string[],
  options?: {
    readonly origin?: HostSessionOrigin
    readonly terminalBackend?: AgyBackendMode
    readonly delegationBackend?: AgyBackendMode
    readonly platform?: NodeJS.Platform
    readonly remainingDelegationDepth?: number
  },
): string[] {
  if (options?.origin === 'sidecar') {
    return []
  }
  const attachedSet =
    attachedMcpServers && attachedMcpServers.length > 0
      ? new Set(attachedMcpServers.map((s) => s.trim()).filter(Boolean))
      : undefined
  const terminalBackend = options?.terminalBackend ?? 'native'
  const delegationBackend = options?.delegationBackend ?? 'native'
  const platform = options?.platform ?? process.platform
  const eager = new Set<string>()

  const isGatedBuiltinCapabilityServer = (server: string): boolean => {
    if (
      terminalBackend === 'metis-mcp' &&
      (server === 'metis-terminal' || server === 'metis-search')
    ) {
      return true
    }
    if (delegationBackend === 'metis-mcp' && server === 'metis-agents') {
      return true
    }
    if (server === 'metis-config' || server === 'metis-work' || server === 'metis-skills') {
      return true
    }
    return false
  }

  let hasWildcardMcp = false
  for (const cap of role.capabilities) {
    if (cap === 'work.read' || cap === 'work.signal' || cap === 'work.mutate') {
      continue
    }
    if (cap === 'mcp:*') {
      hasWildcardMcp = true
      continue
    }
    if (cap.startsWith('mcp:')) {
      const rest = cap.slice(4)
      const slashIdx = rest.indexOf('/')
      const server = (slashIdx >= 0 ? rest.slice(0, slashIdx) : rest).trim()
      if (server && server !== '*') {
        if (isGatedBuiltinCapabilityServer(server)) {
          continue
        }
        if (!attachedSet || attachedSet.has(server)) {
          eager.add(server)
        }
      }
    }
  }

  if (hasWildcardMcp && attachedSet) {
    for (const server of attachedSet) {
      if (isGatedBuiltinCapabilityServer(server)) {
        continue
      }
      eager.add(server)
    }
  }

  if (shouldAttachMetisWork(role, options?.origin) && attachedSet?.has('metis-work')) {
    eager.add('metis-work')
  }

  if (terminalBackend === 'metis-mcp') {
    if (shouldAttachMetisTerminal(role) && attachedSet?.has('metis-terminal')) {
      eager.add('metis-terminal')
    }
    if (shouldAttachMetisSearch(role, platform) && attachedSet?.has('metis-search')) {
      eager.add('metis-search')
    }
  }

  if (delegationBackend === 'metis-mcp') {
    if (
      shouldAttachMetisAgents(role, options?.remainingDelegationDepth) &&
      attachedSet?.has('metis-agents')
    ) {
      eager.add('metis-agents')
    }
  }

  if (shouldAttachMetisConfig(role) && attachedSet?.has('metis-config')) {
    eager.add('metis-config')
  }

  if (shouldAttachMetisSkills(role, options?.origin) && attachedSet?.has('metis-skills')) {
    eager.add('metis-skills')
  }

  return [...eager]
}

function buildAgentMarkdown(
  agentName: string,
  tools: readonly string[],
  excludeDefaultComponents: boolean,
): string {
  const sortedTools = [...new Set(tools.map((t) => t.trim()).filter(Boolean))].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  )
  const profileDescription =
    agentName === 'metis-sidecar'
      ? 'Metis zero-tool sidecar profile'
      : 'Metis managed AGY tool profile'
  const lines: string[] = ['---']
  lines.push(`name: ${formatYamlScalarString(agentName)}`)
  lines.push(`description: ${formatYamlScalarString(profileDescription)}`)
  lines.push('mainAgent: true')
  lines.push('subagent: false')
  if (excludeDefaultComponents) {
    lines.push('excludeDefaultComponents: true')
  }
  if (sortedTools.length === 0) {
    lines.push('tools: []')
  } else {
    lines.push('tools:')
    for (const tool of sortedTools) {
      lines.push(`  - ${tool}`)
    }
  }
  lines.push('---')
  // Do NOT write role-specific description or prompt body here: multiple roles sharing
  // the same normalized built-in tool signature share one `agent.md` & `agy acp` process,
  // while role persona, runtime boundaries, delegation roster, and work context are injected
  // per session via `_meta.antigravity.systemPrompt.append` and `<policiesDir>/<driverSessionId>.json`.
  return `${lines.join('\n')}\n`
}

function toHookPathRule(
  paths: readonly string[] | undefined,
  excludePaths: readonly string[] | undefined,
): AgyHookPathRule | undefined {
  const cleanPaths = (paths ?? []).map((p) => p.trim()).filter((p) => p.length > 0)
  if (cleanPaths.length === 0) return undefined
  const cleanExcludes = (excludePaths ?? []).map((p) => p.trim()).filter((p) => p.length > 0)
  return {
    paths: [...new Set(cleanPaths)],
    ...(cleanExcludes.length > 0 ? { excludePaths: [...new Set(cleanExcludes)] } : {}),
  }
}

function buildPolicyPathRules(
  role: MetisRoleSpec,
  globalBaseline: MetisGlobalPermissionBaseline,
): {
  readonly baselineReadDenyRules: readonly AgyHookPathRule[]
  readonly baselineWriteDenyRules: readonly AgyHookPathRule[]
  readonly roleReadDenyRules: readonly AgyHookPathRule[]
  readonly roleWriteAllowRules: readonly AgyHookPathRule[]
  readonly roleWriteDenyRules: readonly AgyHookPathRule[]
} {
  const baselineReadDenyRules: AgyHookPathRule[] = []
  const baselineWriteDenyRules: AgyHookPathRule[] = []
  const roleReadDenyRules: AgyHookPathRule[] = []
  const roleWriteAllowRules: AgyHookPathRule[] = []
  const roleWriteDenyRules: AgyHookPathRule[] = []

  for (const rule of globalBaseline.rules) {
    if (rule.effect !== 'deny') continue
    if (rule.capability !== 'fs.read' && rule.capability !== 'fs.write') continue
    const hookRule = toHookPathRule(rule.match?.paths, rule.match?.excludePaths)
    if (!hookRule) continue
    if (rule.capability === 'fs.read') {
      baselineReadDenyRules.push(hookRule)
    } else {
      baselineWriteDenyRules.push(hookRule)
    }
  }

  for (const rule of role.permissions.rules ?? []) {
    const hookRule = toHookPathRule(rule.match?.paths, rule.match?.excludePaths)
    if (!hookRule) continue
    if (rule.capability === 'fs.read' && rule.effect === 'deny') {
      roleReadDenyRules.push(hookRule)
    } else if (rule.capability === 'fs.write') {
      if (rule.effect === 'allow') {
        roleWriteAllowRules.push(hookRule)
      } else if (rule.effect === 'deny') {
        roleWriteDenyRules.push(hookRule)
      }
    }
  }

  if (role.permissions.sandbox === 'read-only') {
    const hasWildcardWriteDeny = roleWriteDenyRules.some(
      (r) => !r.excludePaths && r.paths.includes('**'),
    )
    if (!hasWildcardWriteDeny) {
      roleWriteDenyRules.push({ paths: ['**'] })
    }
  }

  return {
    baselineReadDenyRules,
    baselineWriteDenyRules,
    roleReadDenyRules,
    roleWriteAllowRules,
    roleWriteDenyRules,
  }
}

/**
 * Uniform Antigravity (`agy`) role compiler.
 *
 * Compiles ANY `MetisRoleSpec` (built-in or user-defined, zero per-role special cases)
 * into `<overlayDir>/.agents/agents/metis-profile-<hash8>/agent.md` (or `metis-sidecar`
 * for zero-tool sidecar sessions), `<overlayDir>/.agents/hooks.json`,
 * ACP `_meta.antigravity`, and per-session PreToolUse policy files under `<policiesDir>`.
 *
 * Strictly lazy: constructor performs zero filesystem mutations.
 */
export class AgyRoleCompiler {
  readonly overlayDir: string
  readonly policiesDir: string
  private readonly hookShimPath?: string
  private readonly nodeExecPath: string
  private readonly terminalBackend: AgyBackendMode
  private readonly delegationBackend: AgyBackendMode
  private readonly brandName?: string
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string

  constructor(options: AgyRoleCompilerOptions) {
    this.overlayDir = resolve(options.overlayDir)
    this.policiesDir = resolve(options.policiesDir)
    this.hookShimPath = options.hookShimPath ? resolve(options.hookShimPath) : undefined
    this.nodeExecPath = options.nodeExecPath ?? process.execPath
    this.terminalBackend = options.terminalBackend ?? 'native'
    this.delegationBackend = options.delegationBackend ?? 'native'
    this.brandName = options.brandName
    this.platform = options.platform ?? process.platform
    this.homeDir = options.homeDir ?? homedir()
  }

  private resolveHookCommand(): string {
    const shimPath = this.hookShimPath ?? resolveDefaultHookShimPath()
    const parts: string[] = [quoteCommandArg(this.nodeExecPath, this.platform)]
    if (shimPath.endsWith('.ts')) {
      parts.push('--experimental-strip-types')
    }
    parts.push(quoteCommandArg(shimPath, this.platform))
    parts.push('--policies-dir')
    parts.push(quoteCommandArg(this.policiesDir, this.platform))
    return parts.join(' ')
  }

  private writeHooksConfig(): void {
    const hooksPath = join(this.overlayDir, '.agents', 'hooks.json')
    const config = {
      'metis-policy': {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'command',
                command: this.resolveHookCommand(),
                timeout: 10,
              },
            ],
          },
        ],
      },
    }
    writeTextIfChangedAtomicSync(hooksPath, `${JSON.stringify(config, null, 2)}\n`, 0o600)
  }

  private resolvePolicyFilePath(driverSessionId: string): string {
    const trimmed = driverSessionId.trim()
    if (!trimmed || !SAFE_DRIVER_SESSION_ID_RE.test(trimmed) || trimmed.includes('..')) {
      throw new Error(`Invalid AGY driverSessionId for policy file: ${JSON.stringify(driverSessionId)}`)
    }
    const target = resolve(this.policiesDir, `${trimmed}.json`)
    if (!target.startsWith(`${this.policiesDir}${sep}`)) {
      throw new Error('AGY session policy path escapes policiesDir')
    }
    return target
  }

  cleanupSessionPolicy(driverSessionId: string): void {
    if (!driverSessionId || !SAFE_DRIVER_SESSION_ID_RE.test(driverSessionId.trim())) return
    try {
      const target = this.resolvePolicyFilePath(driverSessionId)
      if (existsSync(target)) {
        unlinkSync(target)
      }
    } catch {
      // Best-effort cleanup.
    }
  }

  compileRole(role: MetisRoleSpec, options: CompileAgyRoleOptions = {}): CompiledAgyRole {
    const terminalBackend = options.terminalBackend ?? this.terminalBackend
    const delegationBackend = options.delegationBackend ?? this.delegationBackend
    const platform = options.platform ?? this.platform
    const globalBaseline = options.globalBaseline ?? DEFAULT_GLOBAL_PERMISSION_BASELINE

    const isSidecar = options.origin === 'sidecar'
    const remainingDelegationDepth =
      options.delegationContext !== undefined
        ? Math.max(
            0,
            (options.delegationContext.effectiveMaxDepth ?? role.delegation?.maxDepth ?? 0) -
              (options.delegationContext.currentDepth ?? 0),
          )
        : undefined
    const tools = isSidecar
      ? []
      : mapRoleCapabilitiesToAgyTools(
          role,
          terminalBackend,
          delegationBackend,
          remainingDelegationDepth,
        )
    const excludeDefaultComponents = !isSidecar && role.runtime?.excludeEngineDefaults === true
    const agentName = computeAgyToolProfileName({
      tools,
      excludeDefaultComponents,
      ...(options.origin ? { origin: options.origin } : {}),
    })
    const toolSet = new Set(tools)

    const agentMdPath = join(this.overlayDir, '.agents', 'agents', agentName, 'agent.md')
    writeTextIfChangedAtomicSync(
      agentMdPath,
      buildAgentMarkdown(agentName, tools, excludeDefaultComponents),
      0o600,
    )
    this.writeHooksConfig()

    const effectiveModelId =
      options.modelId?.trim() || role.runtime?.preferredModel?.trim() || undefined
    const promptStack = composeMetisPromptStack({
      role,
      ...(options.availableRoles ? { availableRoles: options.availableRoles } : {}),
      ...(options.delegationContext ? { delegationContext: options.delegationContext } : {}),
      ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
      ...(this.brandName ? { brandName: this.brandName } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
      includeIdentity: true,
    })

    const extraAppend = options.extraSystemPromptAppend?.trim()
    const appendText =
      extraAppend && !promptStack.combinedText.includes(extraAppend)
        ? `${promptStack.combinedText}\n\n${extraAppend}`
        : promptStack.combinedText

    const eagerMcpServers = deriveEagerMcpServers(role, options.attachedMcpServers, {
      ...(options.origin ? { origin: options.origin } : {}),
      terminalBackend,
      delegationBackend,
      platform,
      ...(remainingDelegationDepth !== undefined ? { remainingDelegationDepth } : {}),
    })

    const deniedToolsSet = new Set<string>()
    for (const builtinTool of KNOWN_AGY_BUILTIN_TOOLS) {
      if (!toolSet.has(builtinTool)) {
        deniedToolsSet.add(builtinTool)
      }
    }

    // For sidecar sessions or roles without write access (no fs.write or read-only sandbox
    // without scoped write allow), deny ALL known file-write tool aliases as defense-in-depth.
    const capSet = new Set<string>(role.capabilities)
    const hasScopedAllow = hasScopedWriteAllowRule(role)
    if (
      isSidecar ||
      (!hasScopedAllow && (!capSet.has('fs.write') || role.permissions.sandbox === 'read-only'))
    ) {
      for (const writeAlias of AGY_WRITE_TOOL_ALIASES) {
        deniedToolsSet.add(writeAlias)
      }
    }

    // Always deny `manage_task` unless native `run_command` is active.
    if (!toolSet.has('run_command')) {
      deniedToolsSet.add('manage_task')
    } else {
      deniedToolsSet.delete('manage_task')
    }
    // `swarm`, `run_workflow`, and bare engine-native skill tools are always denied.
    deniedToolsSet.add('swarm')
    deniedToolsSet.add('run_workflow')
    for (const nativeSkillTool of DENIED_NATIVE_SKILL_TOOLS) {
      deniedToolsSet.add(nativeSkillTool)
    }
    if (isSidecar) {
      deniedToolsSet.add('skill_load')
      deniedToolsSet.add('skill_run')
    }

    const deniedTools = [...deniedToolsSet].sort((a, b) => a.localeCompare(b))
    const allowedSubagentTypes = deriveAllowedSubagentTypes(role, toolSet)
    const pathRules = buildPolicyPathRules(role, globalBaseline)

    const writeSessionPolicy = (driverSessionId: string, cwd?: string): string => {
      const policyPath = this.resolvePolicyFilePath(driverSessionId)
      const normalizedCwd = cwd ? resolve(cwd) : undefined
      const hostSkillFencePatterns = UNMANAGED_HOST_SKILL_READ_DENY_PATTERNS.filter((pattern) => {
        if (!normalizedCwd) return true
        const rootRel = pattern.replace(/^~\//, '').replace(/\/\*\*$/, '')
        const absRoot = resolve(this.homeDir, rootRel)
        const cmpCwd = process.platform === 'win32' ? normalizedCwd.toLowerCase() : normalizedCwd
        const cmpRoot = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot
        return cmpCwd !== cmpRoot && !cmpCwd.startsWith(`${cmpRoot}${sep}`)
      })
      const roleReadDenyRules: AgyHookPathRule[] =
        hostSkillFencePatterns.length > 0
          ? [...pathRules.roleReadDenyRules, { paths: hostSkillFencePatterns }]
          : [...pathRules.roleReadDenyRules]
      const payload: AgySessionHookPolicyFile = {
        schemaVersion: 1,
        sessionId: driverSessionId,
        roleId: role.id,
        ...(cwd ? { cwd } : {}),
        homeDir: this.homeDir,
        deniedTools,
        ...(allowedSubagentTypes !== undefined ? { allowedSubagentTypes } : {}),
        baselineReadDenyRules: pathRules.baselineReadDenyRules,
        baselineWriteDenyRules: pathRules.baselineWriteDenyRules,
        roleReadDenyRules,
        roleWriteAllowRules: pathRules.roleWriteAllowRules,
        roleWriteDenyRules: pathRules.roleWriteDenyRules,
      }
      writeTextIfChangedAtomicSync(policyPath, `${JSON.stringify(payload, null, 2)}\n`, 0o600)
      return policyPath
    }

    return {
      roleId: role.id,
      agentName,
      extraArgs: ['--agent', agentName],
      overlayDir: this.overlayDir,
      tools,
      meta: {
        antigravity: {
          systemPrompt: { append: appendText },
          ...(eagerMcpServers.length > 0 ? { eagerMcpServers } : {}),
        },
      },
      writeSessionPolicy,
      cleanupSessionPolicy: (driverSessionId: string) => this.cleanupSessionPolicy(driverSessionId),
    }
  }
}
