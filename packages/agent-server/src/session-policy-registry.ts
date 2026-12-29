import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isMetisWorkSidecarPath } from '@metis/dsh-adapter'
import {
  BUILTIN_KNOWN_MCP_SERVERS,
  DEFAULT_METIS_ROLE_ID,
  parseMcpToolCall,
  parseMetisOnAskPolicy,
  parseMetisSessionGrant,
  parseWorkExecutionContextKind,
  resolveCanonicalRoleId,
  stripMcpSyntheticInputKeys,
  type HostSessionOrigin,
  type HostSessionSubagentMode,
  type McpToolAnnotations,
  type MetisCapabilityId,
  type MetisOnAskPolicy,
  type MetisPermissionEvalRequest,
  type MetisPermissionEvaluationResult,
  type MetisRoleSpec,
  type MetisSessionGrant,
  type WorkExecutionContextKind,
} from '@metis/protocol'
import type { DelegationSessionMeta } from './metis-delegation-service.ts'
import {
  buildPermissionEvalRequestFromMcpCall,
  evaluateRolePermissionWithBuiltinSemantics,
  normalizeEvalPathAgainstCwd,
  type SkillAccessEvaluator,
} from './permission-policy.ts'
import {
  composeMetisPromptStack,
  type MetisPromptDelegationContext,
} from './prompt-stack.ts'
import type { MetisRoleRegistry } from './roles.ts'
import { isRoleAllowedForSkill } from '@metis/protocol/skills'
import type { MetisSkillRegistry } from './skills.ts'
import { MetisSkillRegistryError } from './skills.ts'
import type { MetisHostDshSessionPolicy } from './work-executor-driver.ts'

export { normalizeEvalPathAgainstCwd }

/** Compact persisted cursor (~120 B) tracking the last Work execution context delivered to a session. */
export interface SessionWorkDeliveryCursor {
  readonly lastDeliveredWorkRevision?: number
  readonly lastDeliveredWorkHash?: string
  readonly lastDeliveredWorkStage?: string
  readonly lastDeliveryKind?: WorkExecutionContextKind
  readonly lastDeliveryByteLength?: number
  readonly lastDeliveryUpdatedAtMs?: number
}

export interface PersistedSessionMetaEntry {
  readonly roleId?: string
  readonly onAsk?: MetisOnAskPolicy
  readonly cwd?: string
  readonly engine?: string
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly subagentMode?: HostSessionSubagentMode
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly delegationDepth?: number
  readonly delegatedRoleId?: string
  readonly delegatedFromEngine?: string
  readonly workId?: string
  readonly lastDeliveredWorkRevision?: number
  readonly lastDeliveredWorkHash?: string
  readonly lastDeliveredWorkStage?: string
  readonly lastDeliveryKind?: WorkExecutionContextKind
  readonly lastDeliveryByteLength?: number
  readonly lastDeliveryUpdatedAtMs?: number
  readonly workAllowedMcpVerbs?: readonly string[]
  readonly allowWorkspaceWrite?: boolean
  readonly grants?: readonly MetisSessionGrant[]
  readonly deletedAtMs?: number
  readonly updatedAtMs?: number
}

interface PersistedSessionsMetaFile {
  readonly version: 1
  readonly sessions: Record<string, PersistedSessionMetaEntry>
}

export interface SessionPolicyBinding {
  readonly sessionId: string
  readonly roleId?: string
  readonly onAsk?: MetisOnAskPolicy
  readonly cwd?: string
  readonly engine?: string
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly subagentMode?: HostSessionSubagentMode
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly delegationDepth?: number
  readonly delegatedRoleId?: string
  readonly delegatedFromEngine?: string
  readonly workId?: string
  readonly lastDeliveredWorkRevision?: number
  readonly lastDeliveredWorkHash?: string
  readonly lastDeliveredWorkStage?: string
  readonly lastDeliveryKind?: WorkExecutionContextKind
  readonly lastDeliveryByteLength?: number
  readonly lastDeliveryUpdatedAtMs?: number
  /** In-memory only: optional delegated turn prompt append; NEVER persisted. */
  readonly systemPromptAppend?: string
  readonly dshWorkPolicy?: MetisHostDshSessionPolicy
  /** Persisted deletion tombstone timestamp (ms) for append-only DSH sessions. */
  readonly deletedAtMs?: number
}

export interface BindSessionRoleInput {
  readonly roleId?: string
  readonly onAsk?: MetisOnAskPolicy
  readonly cwd?: string
  readonly engine?: string
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly subagentMode?: HostSessionSubagentMode
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly delegationDepth?: number
  readonly delegatedRoleId?: string
  readonly delegatedFromEngine?: string
  readonly workId?: string | null
  readonly lastDeliveredWorkRevision?: number | null
  readonly lastDeliveredWorkHash?: string | null
  readonly lastDeliveredWorkStage?: string | null
  readonly lastDeliveryKind?: WorkExecutionContextKind | null
  readonly lastDeliveryByteLength?: number | null
  readonly lastDeliveryUpdatedAtMs?: number | null
  readonly systemPromptAppend?: string
  readonly dshWorkPolicy?: MetisHostDshSessionPolicy | null
}

export type AddSessionGrantInput = Omit<MetisSessionGrant, 'id' | 'createdAt'> & {
  readonly id?: string
  readonly createdAt?: string
}

/** Structural mirror of `@metis/agent-base`'s `ToolExecutionLike` (zero cross-package import). */
export interface AgentBaseToolExecutionLike {
  readonly name: string
  readonly arguments?: unknown
  readonly input?: unknown
  readonly rawInput?: unknown
  readonly args?: unknown
  readonly agent?: {
    readonly id?: string
    readonly session?: unknown
  }
  readonly annotations?: McpToolAnnotations
  readonly tool?: { readonly annotations?: McpToolAnnotations }
  readonly definition?: { readonly annotations?: McpToolAnnotations }
  readonly schema?: { readonly annotations?: McpToolAnnotations }
}

/** Structural mirror of `@metis/agent-base`'s `MetisSessionPolicyProvider`. */
export interface AgentBaseSessionPolicyProviderLike {
  readonly evaluateTool: (
    sessionId: string,
    exec: AgentBaseToolExecutionLike,
  ) =>
    | {
        readonly decision: 'allow' | 'ask' | 'ask_strict' | 'deny'
        readonly reason?: string
      }
    | undefined
  readonly getPromptSections: (
    sessionId: string,
    agent?: { readonly model?: string; readonly session?: unknown },
  ) => readonly { readonly id: string; readonly content: string }[] | undefined
  readonly getDeniedToolNames: (sessionId: string) => readonly string[] | undefined
  readonly getSessionCapabilities: (sessionId: string) => readonly string[] | undefined
  readonly getSessionOrigin?: (sessionId: string) => HostSessionOrigin | undefined
  readonly onPolicyChanged?: (listener: (sessionId: string) => void) => () => void
}

export interface MetisSessionPolicyRegistryOptions {
  readonly metisHome: string
  readonly roleRegistry: MetisRoleRegistry
  readonly brandName?: string
  readonly now?: () => number
  readonly idGen?: () => string
  readonly homeDir?: string
  /**
   * When `true` (Phase 2C host runtime), ALWAYS include upstream DSH-only
   * subagent/workflow tools (`DSH_DELEGATION_DENY_LIST`) in `getDeniedToolNames()`
   * so DSH uses Metis native delegation (`agent_spawn`/`agent_send`/etc.) exclusively.
   * Defaults to `false` for backward compatibility with Phase 2A unit tests.
   */
  readonly metisDelegationEnabled?: boolean
  readonly skillRegistry?: MetisSkillRegistry
}

const DSH_FS_READ_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'open_file',
  'read_many_files',
  'cat',
  'head',
  'tail',
  'read_notebook',
  'notebook_read',
])

const DSH_FS_MOVE_TOOLS = new Set([
  'move',
  'move_file',
  'rename',
  'rename_file',
])

const DSH_FS_WRITE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'delete',
  'delete_file',
  'move',
  'move_file',
  'rename',
  'rename_file',
  'notebook_edit',
])

const DSH_MOVE_SOURCE_KEYS = [
  'source',
  'Source',
  'source_path',
  'sourcePath',
  'SourcePath',
  'from',
  'From',
  'old_path',
  'oldPath',
  'OldPath',
  'path',
  'Path',
  'file_path',
  'filePath',
  'FilePath',
  'AbsolutePath',
] as const

const DSH_MOVE_DEST_KEYS = [
  'destination',
  'Destination',
  'dest',
  'Dest',
  'destination_path',
  'destinationPath',
  'DestinationPath',
  'to',
  'To',
  'new_path',
  'newPath',
  'NewPath',
  'target',
  'Target',
  'target_path',
  'targetPath',
  'TargetPath',
  'TargetFile',
] as const

export const MAX_GRANT_SESSIONS = 256
export const MAX_GRANTS_PER_SESSION = 64

const DSH_SHELL_TOOLS = new Set([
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
  'run_command',
  'shell',
  'exec',
  'job_output',
  'job_list',
  'job_kill',
])

const DSH_SEARCH_TOOLS = new Set([
  'glob',
  'grep',
  'search',
  'find',
  'list_dir',
  'ls',
  'codebase_search',
  'find_by_name',
])

const DSH_WEB_TOOLS = new Set([
  'web_search',
  'web_fetch',
  'search_web',
  'fetch_url',
  'read_url_content',
])

const DSH_DELEGATE_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'invoke_subagent',
  'workflow',
  'run_workflow',
  'swarm',
  'team_task_create',
  'team_task_update',
  'agent_spawn',
])

const DSH_MESSAGE_TOOLS = new Set([
  'send_message',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'list_subagent_models',
  'team_task_list',
  'team_task_get',
  'agent_send',
  'agent_status',
  'agent_cancel',
])

const DSH_CONFIG_TOOLS = new Set(['config_read', 'config_propose'])

const METIS_DELEGATION_TOOL_NAMES = [
  'agent_spawn',
  'agent_send',
  'agent_status',
  'agent_cancel',
] as const

const METIS_CONFIG_TOOL_NAMES = ['config_read', 'config_propose'] as const

const VALID_SUBAGENT_MODES: ReadonlySet<string> = new Set<HostSessionSubagentMode>([
  'one-shot',
  'continuable',
  'external',
  'unknown',
])

function parseSubagentModeField(value: unknown): HostSessionSubagentMode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return VALID_SUBAGENT_MODES.has(normalized)
    ? (normalized as HostSessionSubagentMode)
    : undefined
}

function parseDelegationDepthField(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return undefined
  return value
}

const DSH_UI_ASK_TOOLS = new Set(['ask_user', 'ask_question', 'request_user_input'])
const DSH_UI_STEPS_TOOLS = new Set(['todo_write', 'todo_read', 'update_plan', 'update_steps'])

const DSH_WRITE_DENY_LIST = ['write', 'edit', 'apply_patch'] as const
const DSH_TERMINAL_DENY_LIST = [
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
  'job_output',
  'job_list',
  'job_kill',
] as const
const DSH_DELEGATION_DENY_LIST = [
  'subagent',
  'subagent_fork',
  'list_subagent_models',
  'send_message',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'workflow',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
] as const
const DSH_WEB_DENY_LIST = ['web_search', 'web_fetch'] as const

const EFFECT_STRICTNESS = {
  allow: 0,
  ask: 1,
  ask_strict: 2,
  deny: 3,
} as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseArgsRecord(raw: unknown): Record<string, unknown> {
  if (isPlainRecord(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isPlainRecord(parsed)) return parsed
      } catch {
        return {}
      }
    }
  }
  return {}
}

function pickStrField(
  rec: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = optStr(rec[key])
    if (val !== undefined) return val
  }
  return undefined
}

function isMcpPrefixLower(lower: string): boolean {
  return (
    lower.startsWith('mcp__') ||
    lower.startsWith('mcp_') ||
    lower.startsWith('mcp:') ||
    lower.startsWith('mcp/')
  )
}

function stripNamespace(rawName: string): string {
  let current = rawName.trim()
  while (current.length > 0) {
    if (isMcpPrefixLower(current.toLowerCase())) {
      return current.toLowerCase()
    }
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

function writeJsonAtomicSync(filePath: string, payload: unknown): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const serialized = `${JSON.stringify(payload, null, 2)}\n`
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(tmpPath, filePath)
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        writeFileSync(filePath, serialized, { encoding: 'utf8', mode: 0o600 })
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

function extractPatchTargetPaths(patchText: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const lines = patchText.split(/\r?\n/)
  for (const line of lines) {
    const fileMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/.exec(line)
    if (fileMatch && fileMatch[1]) {
      const p = fileMatch[1].trim()
      if (p && !seen.has(p)) {
        seen.add(p)
        paths.push(p)
      }
      continue
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s+(.+?)\s*$/.exec(line)
    if (moveMatch && moveMatch[1]) {
      const p = moveMatch[1].trim()
      if (p && !seen.has(p)) {
        seen.add(p)
        paths.push(p)
      }
    }
  }
  return paths
}

function extractDomainFromUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    return parsed.hostname.toLowerCase() || undefined
  } catch {
    return undefined
  }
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

function resolveWorkVerbForEvalRequest(req: MetisPermissionEvalRequest): string | undefined {
  if (req.mcpTool) {
    const lower = req.mcpTool.trim().toLowerCase()
    if (
      lower === 'work_query' ||
      lower === 'work_recall' ||
      lower === 'work_signal' ||
      lower === 'work_mutate'
    ) {
      return lower
    }
  }
  if (req.capability === 'work.mutate') return 'work_mutate'
  if (req.capability === 'work.signal') return 'work_signal'
  if (req.capability === 'work.read') return 'work_query'
  return undefined
}

function synthesizeWorkFallbackRole(
  policy: MetisHostDshSessionPolicy,
  roleRegistry: MetisRoleRegistry,
): MetisRoleSpec {
  const baseRole = policy.allowWorkspaceWrite
    ? roleRegistry.resolveRoleForWorkKind('execute')
    : policy.allowedMcpVerbs.includes('work_mutate')
      ? roleRegistry.resolveRoleForWorkKind('router')
      : roleRegistry.resolveRoleForWorkKind('ask')

  const capabilities = new Set<MetisCapabilityId>(baseRole.capabilities)
  const defaults: Record<string, 'allow' | 'ask' | 'ask_strict' | 'deny'> = {
    ...(baseRole.permissions.defaults as Record<string, 'allow' | 'ask' | 'ask_strict' | 'deny'> | undefined),
  }

  for (const verb of policy.allowedMcpVerbs) {
    if (verb === 'work_query' || verb === 'work_recall') {
      capabilities.add('work.read')
      defaults['work.read'] = 'allow'
    } else if (verb === 'work_signal') {
      capabilities.add('work.signal')
      defaults['work.signal'] = 'allow'
    } else if (verb === 'work_mutate') {
      capabilities.add('work.mutate')
      defaults['work.mutate'] = 'allow'
    }
  }

  if (policy.allowWorkspaceWrite) {
    capabilities.add('fs.write')
    defaults['fs.write'] = 'allow'
  } else {
    capabilities.delete('fs.write')
    capabilities.delete('terminal.exec')
  }

  return {
    ...baseRole,
    capabilities: [...capabilities],
    permissions: {
      ...baseRole.permissions,
      sandbox: policy.allowWorkspaceWrite ? 'workspace-write' : 'read-only',
      defaults,
    },
  }
}

/**
 * Server-owned registry for per-session role bindings, passive metadata persistence
 * (`<METIS_HOME>/sessions-meta.json`), persisted Session Grants (subject to global baseline
 * `deny`/`ask_strict` redlines), Work OS DSH policies, and the structural `@metis/agent-base`
 * policy provider bridge.
 *
 * Strictly lazy: construction performs zero filesystem writes (ADR 0006 / ADR 0008 §4).
 * Zero secrets: never persists MCP credentials, `DIRENV_DIFF`, or prompt context (ADR 0011).
 */
export class MetisSessionPolicyRegistry {
  readonly metisHome: string
  readonly metaFilePath: string
  private readonly roleRegistry: MetisRoleRegistry
  private readonly brandName?: string
  private readonly now: () => number
  private readonly idGen: () => string
  private readonly homeDir: string
  private readonly metisDelegationEnabled: boolean
  private skillRegistry?: MetisSkillRegistry

  private loadedFromDisk = false
  private readonly bindings = new Map<string, SessionPolicyBinding>()
  private readonly grants = new Map<string, MetisSessionGrant[]>()
  private readonly policyChangeListeners = new Set<(sessionId: string) => void>()

  constructor(options: MetisSessionPolicyRegistryOptions) {
    this.metisHome = resolve(options.metisHome)
    this.metaFilePath = join(this.metisHome, 'sessions-meta.json')
    this.roleRegistry = options.roleRegistry
    this.brandName = options.brandName
    this.now = options.now ?? (() => Date.now())
    this.idGen = options.idGen ?? (() => randomUUID())
    this.homeDir = options.homeDir ?? homedir()
    this.metisDelegationEnabled = options.metisDelegationEnabled === true
    this.skillRegistry = options.skillRegistry
  }

  setSkillRegistry(registry: MetisSkillRegistry | undefined): void {
    this.skillRegistry = registry
  }

  /**
   * Subscribe to per-session role/policy/grant mutations so downstream caches
   * (such as `InternalCapabilityBridge` approval tickets) are invalidated immediately.
   */
  addPolicyChangeListener(listener: (sessionId: string) => void): () => void {
    this.policyChangeListeners.add(listener)
    return () => {
      this.policyChangeListeners.delete(listener)
    }
  }

  private emitPolicyChanged(sessionId: string): void {
    if (this.policyChangeListeners.size === 0) return
    for (const listener of [...this.policyChangeListeners]) {
      try {
        listener(sessionId)
      } catch {
        // Never allow observer errors to disrupt policy mutations.
      }
    }
  }

  private backupCorruptMetaFile(rawText: string): void {
    try {
      writeFileSync(`${this.metaFilePath}.corrupt-${this.now()}.bak`, rawText, { mode: 0o600 })
    } catch {
      // Best-effort forensic backup; never block startup.
    }
  }

  private ensureLoaded(): void {
    if (this.loadedFromDisk) return
    this.loadedFromDisk = true
    let rawText: string
    try {
      rawText = readFileSync(this.metaFilePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      console.warn(`[metis-session-policy] failed to read ${this.metaFilePath}:`, err)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch (err) {
      this.backupCorruptMetaFile(rawText)
      console.warn(`[metis-session-policy] ignoring corrupt ${this.metaFilePath}:`, err)
      return
    }
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.sessions)) {
      this.backupCorruptMetaFile(rawText)
      console.warn(`[metis-session-policy] ignoring malformed ${this.metaFilePath}`)
      return
    }
    for (const [sessionId, rawEntry] of Object.entries(parsed.sessions)) {
      try {
        if (!sessionId || !isPlainRecord(rawEntry)) continue
        if (this.bindings.has(sessionId)) continue
        const rawRoleId = optStr(rawEntry.roleId)
        const roleId = rawRoleId ? resolveCanonicalRoleId(rawRoleId) : undefined
        const onAsk = parseMetisOnAskPolicy(rawEntry.onAsk)
        const cwd = optStr(rawEntry.cwd)
        const engine = optStr(rawEntry.engine)
        const parentSessionId = optStr(rawEntry.parentSessionId)
        const inferredSidecar =
          cwd !== undefined &&
          isMetisWorkSidecarPath(cwd, this.metisHome) &&
          !parentSessionId &&
          rawEntry.origin !== 'subagent'
        const origin: HostSessionOrigin | undefined =
          rawEntry.origin === 'subagent'
            ? 'subagent'
            : rawEntry.origin === 'sidecar' || inferredSidecar
              ? 'sidecar'
              : undefined
        const subagentMode = parseSubagentModeField(rawEntry.subagentMode)
        const subagentLabel = optStr(rawEntry.subagentLabel)
        const subagentName = optStr(rawEntry.subagentName)
        const delegationDepth = parseDelegationDepthField(rawEntry.delegationDepth)
        const rawDelegatedRoleId = optStr(rawEntry.delegatedRoleId)
        const delegatedRoleId = rawDelegatedRoleId
          ? resolveCanonicalRoleId(rawDelegatedRoleId)
          : undefined
        const delegatedFromEngine = optStr(rawEntry.delegatedFromEngine)
        const workId = optStr(rawEntry.workId)
        const lastDeliveredWorkRevision =
          typeof rawEntry.lastDeliveredWorkRevision === 'number' &&
          Number.isInteger(rawEntry.lastDeliveredWorkRevision) &&
          rawEntry.lastDeliveredWorkRevision >= 0
            ? rawEntry.lastDeliveredWorkRevision
            : undefined
        const lastDeliveredWorkHash = optStr(rawEntry.lastDeliveredWorkHash)
        const lastDeliveredWorkStage = optStr(rawEntry.lastDeliveredWorkStage)
        const lastDeliveryKind = parseWorkExecutionContextKind(rawEntry.lastDeliveryKind)
        const lastDeliveryByteLength =
          typeof rawEntry.lastDeliveryByteLength === 'number' &&
          Number.isInteger(rawEntry.lastDeliveryByteLength) &&
          rawEntry.lastDeliveryByteLength >= 0
            ? rawEntry.lastDeliveryByteLength
            : undefined
        const lastDeliveryUpdatedAtMs =
          typeof rawEntry.lastDeliveryUpdatedAtMs === 'number' &&
          Number.isFinite(rawEntry.lastDeliveryUpdatedAtMs) &&
          rawEntry.lastDeliveryUpdatedAtMs > 0
            ? rawEntry.lastDeliveryUpdatedAtMs
            : undefined
        const verbs = Array.isArray(rawEntry.workAllowedMcpVerbs)
          ? rawEntry.workAllowedMcpVerbs.filter(
              (v): v is 'work_query' | 'work_recall' | 'work_signal' | 'work_mutate' =>
                v === 'work_query' ||
                v === 'work_recall' ||
                v === 'work_signal' ||
                v === 'work_mutate',
            )
          : undefined
        const allowWorkspaceWrite =
          typeof rawEntry.allowWorkspaceWrite === 'boolean'
            ? rawEntry.allowWorkspaceWrite
            : undefined
        const dshWorkPolicy: MetisHostDshSessionPolicy | undefined =
          verbs !== undefined || allowWorkspaceWrite !== undefined
            ? {
                allowedMcpVerbs: verbs ?? [],
                allowWorkspaceWrite: allowWorkspaceWrite === true,
              }
            : undefined
        const deletedAtMs =
          typeof rawEntry.deletedAtMs === 'number' &&
          Number.isFinite(rawEntry.deletedAtMs) &&
          rawEntry.deletedAtMs > 0
            ? rawEntry.deletedAtMs
            : undefined
        const parsedGrants: MetisSessionGrant[] = []
        if (deletedAtMs === undefined && Array.isArray(rawEntry.grants)) {
          const seenKeys = new Map<string, number>()
          for (const rawGrant of rawEntry.grants) {
            try {
              const grant = parseMetisSessionGrant(rawGrant)
              const dedupeKey = `${grant.capability}::${grant.scopeKey}`
              const prevIdx = seenKeys.get(dedupeKey)
              if (prevIdx !== undefined) {
                parsedGrants[prevIdx] = grant
              } else {
                seenKeys.set(dedupeKey, parsedGrants.length)
                parsedGrants.push(grant)
              }
            } catch {
              // Fail-closed: silently drop malformed persisted grants.
            }
          }
          if (parsedGrants.length > MAX_GRANTS_PER_SESSION) {
            parsedGrants.splice(0, parsedGrants.length - MAX_GRANTS_PER_SESSION)
          }
        }
        if (parsedGrants.length > 0 && !this.grants.has(sessionId)) {
          this.grants.set(sessionId, parsedGrants)
          while (this.grants.size > MAX_GRANT_SESSIONS) {
            const oldestSessionId = this.grants.keys().next().value
            if (oldestSessionId === undefined) break
            this.grants.delete(oldestSessionId)
          }
        }
        if (
          !roleId &&
          !onAsk &&
          !dshWorkPolicy &&
          !origin &&
          !parentSessionId &&
          !workId &&
          deletedAtMs === undefined
        ) {
          continue
        }
        this.bindings.set(sessionId, {
          sessionId,
          ...(roleId ? { roleId } : {}),
          ...(onAsk ? { onAsk } : {}),
          ...(cwd ? { cwd } : {}),
          ...(engine ? { engine } : {}),
          ...(origin ? { origin } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(subagentMode ? { subagentMode } : {}),
          ...(subagentLabel ? { subagentLabel } : {}),
          ...(subagentName ? { subagentName } : {}),
          ...(delegationDepth !== undefined ? { delegationDepth } : {}),
          ...(delegatedRoleId ? { delegatedRoleId } : {}),
          ...(delegatedFromEngine ? { delegatedFromEngine } : {}),
          ...(workId ? { workId } : {}),
          ...(lastDeliveredWorkRevision !== undefined ? { lastDeliveredWorkRevision } : {}),
          ...(lastDeliveredWorkHash ? { lastDeliveredWorkHash } : {}),
          ...(lastDeliveredWorkStage ? { lastDeliveredWorkStage } : {}),
          ...(lastDeliveryKind ? { lastDeliveryKind } : {}),
          ...(lastDeliveryByteLength !== undefined ? { lastDeliveryByteLength } : {}),
          ...(lastDeliveryUpdatedAtMs !== undefined ? { lastDeliveryUpdatedAtMs } : {}),
          ...(dshWorkPolicy ? { dshWorkPolicy } : {}),
          ...(deletedAtMs !== undefined ? { deletedAtMs } : {}),
        })
      } catch (entryErr) {
        console.warn(
          `[metis-session-policy] ignoring corrupt entry "${sessionId}" in ${this.metaFilePath}:`,
          entryErr,
        )
      }
    }
  }

  private persist(): void {
    const sessions: Record<string, PersistedSessionMetaEntry> = {}
    const ts = this.now()
    const allSessionIds = new Set<string>([
      ...this.bindings.keys(),
      ...this.grants.keys(),
    ])
    for (const sessionId of allSessionIds) {
      const binding = this.bindings.get(sessionId)
      const sessionGrants =
        binding?.deletedAtMs === undefined ? this.grants.get(sessionId) : undefined
      const hasGrants = Boolean(sessionGrants && sessionGrants.length > 0)
      if (!binding && !hasGrants) continue
      const entry: PersistedSessionMetaEntry = {
        ...(binding?.roleId ? { roleId: binding.roleId } : {}),
        ...(binding?.onAsk ? { onAsk: binding.onAsk } : {}),
        ...(binding?.cwd ? { cwd: binding.cwd } : {}),
        ...(binding?.engine ? { engine: binding.engine } : {}),
        ...(binding?.origin ? { origin: binding.origin } : {}),
        ...(binding?.parentSessionId ? { parentSessionId: binding.parentSessionId } : {}),
        ...(binding?.subagentMode ? { subagentMode: binding.subagentMode } : {}),
        ...(binding?.subagentLabel ? { subagentLabel: binding.subagentLabel } : {}),
        ...(binding?.subagentName ? { subagentName: binding.subagentName } : {}),
        ...(binding?.delegationDepth !== undefined
          ? { delegationDepth: binding.delegationDepth }
          : {}),
        ...(binding?.delegatedRoleId ? { delegatedRoleId: binding.delegatedRoleId } : {}),
        ...(binding?.delegatedFromEngine
          ? { delegatedFromEngine: binding.delegatedFromEngine }
          : {}),
        ...(binding?.workId ? { workId: binding.workId } : {}),
        ...(binding?.lastDeliveredWorkRevision !== undefined
          ? { lastDeliveredWorkRevision: binding.lastDeliveredWorkRevision }
          : {}),
        ...(binding?.lastDeliveredWorkHash
          ? { lastDeliveredWorkHash: binding.lastDeliveredWorkHash }
          : {}),
        ...(binding?.lastDeliveredWorkStage
          ? { lastDeliveredWorkStage: binding.lastDeliveredWorkStage }
          : {}),
        ...(binding?.lastDeliveryKind ? { lastDeliveryKind: binding.lastDeliveryKind } : {}),
        ...(binding?.lastDeliveryByteLength !== undefined
          ? { lastDeliveryByteLength: binding.lastDeliveryByteLength }
          : {}),
        ...(binding?.lastDeliveryUpdatedAtMs !== undefined
          ? { lastDeliveryUpdatedAtMs: binding.lastDeliveryUpdatedAtMs }
          : {}),
        ...(binding?.dshWorkPolicy
          ? {
              workAllowedMcpVerbs: [...binding.dshWorkPolicy.allowedMcpVerbs],
              allowWorkspaceWrite: binding.dshWorkPolicy.allowWorkspaceWrite,
            }
          : {}),
        ...(hasGrants ? { grants: [...sessionGrants!] } : {}),
        ...(binding?.deletedAtMs !== undefined ? { deletedAtMs: binding.deletedAtMs } : {}),
        updatedAtMs: ts,
      }
      sessions[sessionId] = entry
    }
    const payload: PersistedSessionsMetaFile = {
      version: 1,
      sessions,
    }
    writeJsonAtomicSync(this.metaFilePath, payload)
  }

  bindSessionRole(sessionId: string, input: BindSessionRoleInput): SessionPolicyBinding {
    this.ensureLoaded()
    const existing = this.bindings.get(sessionId)
    const rawRoleId = input.roleId !== undefined ? optStr(input.roleId) : undefined
    const roleId =
      input.roleId !== undefined
        ? rawRoleId
          ? resolveCanonicalRoleId(rawRoleId)
          : undefined
        : existing?.roleId
    const onAsk = input.onAsk !== undefined ? input.onAsk : existing?.onAsk
    const cwd = input.cwd !== undefined ? optStr(input.cwd) : existing?.cwd
    const engine = input.engine !== undefined ? optStr(input.engine) : existing?.engine
    const origin = input.origin !== undefined ? input.origin : existing?.origin
    const parentSessionId =
      input.parentSessionId !== undefined
        ? optStr(input.parentSessionId)
        : existing?.parentSessionId
    const subagentMode =
      input.subagentMode !== undefined ? input.subagentMode : existing?.subagentMode
    const subagentLabel =
      input.subagentLabel !== undefined ? optStr(input.subagentLabel) : existing?.subagentLabel
    const subagentName =
      input.subagentName !== undefined ? optStr(input.subagentName) : existing?.subagentName
    const delegationDepth =
      input.delegationDepth !== undefined
        ? parseDelegationDepthField(input.delegationDepth)
        : existing?.delegationDepth
    const rawDelegatedRoleId =
      input.delegatedRoleId !== undefined ? optStr(input.delegatedRoleId) : undefined
    const delegatedRoleId =
      input.delegatedRoleId !== undefined
        ? rawDelegatedRoleId
          ? resolveCanonicalRoleId(rawDelegatedRoleId)
          : undefined
        : existing?.delegatedRoleId
    const delegatedFromEngine =
      input.delegatedFromEngine !== undefined
        ? optStr(input.delegatedFromEngine)
        : existing?.delegatedFromEngine
    const workId =
      input.workId === null
        ? undefined
        : input.workId !== undefined
          ? optStr(input.workId)
          : existing?.workId
    const workIdChanged = input.workId !== undefined && workId !== existing?.workId
    const lastDeliveredWorkRevision =
      input.lastDeliveredWorkRevision === null
        ? undefined
        : input.lastDeliveredWorkRevision !== undefined
          ? input.lastDeliveredWorkRevision
          : workIdChanged
            ? undefined
            : existing?.lastDeliveredWorkRevision
    const lastDeliveredWorkHash =
      input.lastDeliveredWorkHash === null
        ? undefined
        : input.lastDeliveredWorkHash !== undefined
          ? optStr(input.lastDeliveredWorkHash)
          : workIdChanged
            ? undefined
            : existing?.lastDeliveredWorkHash
    const lastDeliveredWorkStage =
      input.lastDeliveredWorkStage === null
        ? undefined
        : input.lastDeliveredWorkStage !== undefined
          ? optStr(input.lastDeliveredWorkStage)
          : workIdChanged
            ? undefined
            : existing?.lastDeliveredWorkStage
    const lastDeliveryKind =
      input.lastDeliveryKind === null
        ? undefined
        : input.lastDeliveryKind !== undefined
          ? input.lastDeliveryKind
          : workIdChanged
            ? undefined
            : existing?.lastDeliveryKind
    const lastDeliveryByteLength =
      input.lastDeliveryByteLength === null
        ? undefined
        : input.lastDeliveryByteLength !== undefined
          ? input.lastDeliveryByteLength
          : workIdChanged
            ? undefined
            : existing?.lastDeliveryByteLength
    const lastDeliveryUpdatedAtMs =
      input.lastDeliveryUpdatedAtMs === null
        ? undefined
        : input.lastDeliveryUpdatedAtMs !== undefined
          ? input.lastDeliveryUpdatedAtMs
          : workIdChanged
            ? undefined
            : existing?.lastDeliveryUpdatedAtMs
    const systemPromptAppend =
      input.systemPromptAppend !== undefined
        ? optStr(input.systemPromptAppend)
        : existing?.systemPromptAppend
    const dshWorkPolicy =
      input.dshWorkPolicy === null
        ? undefined
        : input.dshWorkPolicy !== undefined
          ? {
              allowedMcpVerbs: [...input.dshWorkPolicy.allowedMcpVerbs],
              allowWorkspaceWrite: input.dshWorkPolicy.allowWorkspaceWrite,
            }
          : existing?.dshWorkPolicy

    const next: SessionPolicyBinding = {
      sessionId,
      ...(roleId ? { roleId } : {}),
      ...(onAsk ? { onAsk } : {}),
      ...(cwd ? { cwd } : {}),
      ...(engine ? { engine } : {}),
      ...(origin ? { origin } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(subagentMode ? { subagentMode } : {}),
      ...(subagentLabel ? { subagentLabel } : {}),
      ...(subagentName ? { subagentName } : {}),
      ...(delegationDepth !== undefined ? { delegationDepth } : {}),
      ...(delegatedRoleId ? { delegatedRoleId } : {}),
      ...(delegatedFromEngine ? { delegatedFromEngine } : {}),
      ...(workId ? { workId } : {}),
      ...(lastDeliveredWorkRevision !== undefined ? { lastDeliveredWorkRevision } : {}),
      ...(lastDeliveredWorkHash ? { lastDeliveredWorkHash } : {}),
      ...(lastDeliveredWorkStage ? { lastDeliveredWorkStage } : {}),
      ...(lastDeliveryKind ? { lastDeliveryKind } : {}),
      ...(lastDeliveryByteLength !== undefined ? { lastDeliveryByteLength } : {}),
      ...(lastDeliveryUpdatedAtMs !== undefined ? { lastDeliveryUpdatedAtMs } : {}),
      ...(systemPromptAppend !== undefined ? { systemPromptAppend } : {}),
      ...(dshWorkPolicy ? { dshWorkPolicy } : {}),
    }
    this.bindings.set(sessionId, next)
    this.persist()
    this.emitPolicyChanged(sessionId)
    return next
  }

  /**
   * Read the persisted compact Work execution context delivery cursor for a session.
   */
  getWorkDeliveryCursor(sessionId: string): SessionWorkDeliveryCursor | undefined {
    const binding = this.getSessionBinding(sessionId)
    if (!binding) return undefined
    if (
      binding.lastDeliveredWorkRevision === undefined &&
      !binding.lastDeliveredWorkHash &&
      !binding.lastDeliveredWorkStage &&
      !binding.lastDeliveryKind
    ) {
      return undefined
    }
    return {
      ...(binding.lastDeliveredWorkRevision !== undefined
        ? { lastDeliveredWorkRevision: binding.lastDeliveredWorkRevision }
        : {}),
      ...(binding.lastDeliveredWorkHash
        ? { lastDeliveredWorkHash: binding.lastDeliveredWorkHash }
        : {}),
      ...(binding.lastDeliveredWorkStage
        ? { lastDeliveredWorkStage: binding.lastDeliveredWorkStage }
        : {}),
      ...(binding.lastDeliveryKind ? { lastDeliveryKind: binding.lastDeliveryKind } : {}),
      ...(binding.lastDeliveryByteLength !== undefined
        ? { lastDeliveryByteLength: binding.lastDeliveryByteLength }
        : {}),
      ...(binding.lastDeliveryUpdatedAtMs !== undefined
        ? { lastDeliveryUpdatedAtMs: binding.lastDeliveryUpdatedAtMs }
        : {}),
    }
  }

  /**
   * Atomically update (or clear when `null`) the compact Work execution context
   * delivery cursor persisted for `sessionId`.
   */
  updateWorkDeliveryCursor(
    sessionId: string,
    cursor: SessionWorkDeliveryCursor | null,
    workId?: string,
  ): SessionPolicyBinding {
    if (cursor === null) {
      return this.bindSessionRole(sessionId, {
        ...(workId ? { workId } : {}),
        lastDeliveredWorkRevision: null,
        lastDeliveredWorkHash: null,
        lastDeliveredWorkStage: null,
        lastDeliveryKind: null,
        lastDeliveryByteLength: null,
        lastDeliveryUpdatedAtMs: null,
      })
    }
    return this.bindSessionRole(sessionId, {
      ...(workId ? { workId } : {}),
      lastDeliveredWorkRevision: cursor.lastDeliveredWorkRevision ?? null,
      lastDeliveredWorkHash: cursor.lastDeliveredWorkHash ?? null,
      lastDeliveredWorkStage: cursor.lastDeliveredWorkStage ?? null,
      lastDeliveryKind: cursor.lastDeliveryKind ?? null,
      lastDeliveryByteLength: cursor.lastDeliveryByteLength ?? null,
      lastDeliveryUpdatedAtMs: cursor.lastDeliveryUpdatedAtMs ?? this.now(),
    })
  }

  setDshWorkPolicy(sessionId: string, policy: MetisHostDshSessionPolicy | null): void {
    this.ensureLoaded()
    const existing = this.bindings.get(sessionId)
    if (policy === null) {
      if (!existing) return
      if (
        !existing.roleId &&
        !existing.onAsk &&
        !existing.systemPromptAppend &&
        !existing.origin &&
        !existing.parentSessionId &&
        !existing.workId
      ) {
        this.bindings.delete(sessionId)
      } else {
        const { dshWorkPolicy: _removed, ...rest } = existing
        this.bindings.set(sessionId, rest)
      }
      this.persist()
      this.emitPolicyChanged(sessionId)
      return
    }

    this.bindSessionRole(sessionId, { dshWorkPolicy: policy })
  }

  getSessionMeta(sessionId: string): DelegationSessionMeta | undefined {
    const binding = this.getSessionBinding(sessionId)
    if (!binding) return undefined
    const roleId = binding.roleId ?? binding.delegatedRoleId
    if (!roleId && !binding.origin && !binding.parentSessionId) return undefined
    return {
      sessionId: binding.sessionId,
      roleId: roleId ? resolveCanonicalRoleId(roleId) : DEFAULT_METIS_ROLE_ID,
      ...(binding.cwd ? { cwd: binding.cwd } : {}),
      ...(binding.engine ? { engine: binding.engine } : {}),
      ...(binding.origin ? { origin: binding.origin } : {}),
      ...(binding.parentSessionId ? { parentSessionId: binding.parentSessionId } : {}),
      ...(binding.subagentMode ? { subagentMode: binding.subagentMode } : {}),
      ...(binding.subagentLabel ? { subagentLabel: binding.subagentLabel } : {}),
      ...(binding.subagentName ? { subagentName: binding.subagentName } : {}),
      ...(binding.delegationDepth !== undefined
        ? { delegationDepth: binding.delegationDepth }
        : {}),
      ...(binding.workId ? { workId: binding.workId } : {}),
    }
  }

  /**
   * Compute dynamic delegation runtime context (subagent lineage, current depth,
   * and effective max depth across the ancestor chain) so both Prompt Stack compilation
   * and delegation tool stripping stay mechanically consistent with `MetisDelegationService`.
   */
  computeDelegationContext(params: {
    readonly role: MetisRoleSpec
    readonly parentSessionId?: string
    readonly origin?: HostSessionOrigin
    readonly subagentMode?: HostSessionSubagentMode
    readonly delegationDepth?: number
    readonly workId?: string
  }): MetisPromptDelegationContext {
    this.ensureLoaded()
    const isSubagent = params.origin === 'subagent' || Boolean(optStr(params.parentSessionId))
    let ancestorHops = 0
    let ancestorMaxDepthCeiling: number | undefined
    let parentRoleId: string | undefined
    let parentRoleName: string | undefined

    const visited = new Set<string>()
    let cursorId = optStr(params.parentSessionId)
    while (cursorId && ancestorHops < 32 && !visited.has(cursorId)) {
      visited.add(cursorId)
      const parentBinding = this.bindings.get(cursorId)
      if (!parentBinding) break
      ancestorHops += 1
      const rawAncestorRoleId =
        parentBinding.roleId ?? parentBinding.delegatedRoleId ?? DEFAULT_METIS_ROLE_ID
      const canonicalAncestorRoleId = resolveCanonicalRoleId(rawAncestorRoleId)
      const ancestorRole = this.roleRegistry.getRole(canonicalAncestorRoleId)
      if (ancestorHops === 1) {
        parentRoleId = ancestorRole?.id ?? canonicalAncestorRoleId
        parentRoleName = ancestorRole?.name
      }
      const ancestorMaxDepth = ancestorRole
        ? (ancestorRole.delegation?.maxDepth ??
          (ancestorRole.capabilities.includes('agents.delegate') ? 2 : 0))
        : 0
      ancestorMaxDepthCeiling =
        ancestorMaxDepthCeiling === undefined
          ? ancestorMaxDepth
          : Math.min(ancestorMaxDepthCeiling, ancestorMaxDepth)
      cursorId = optStr(parentBinding.parentSessionId)
    }

    const explicitDepth =
      typeof params.delegationDepth === 'number' &&
      Number.isInteger(params.delegationDepth) &&
      params.delegationDepth >= 0
        ? params.delegationDepth
        : undefined
    const currentDepth = Math.max(explicitDepth ?? (isSubagent ? 1 : 0), ancestorHops)
    const roleMaxDepth =
      params.role.delegation?.maxDepth ??
      (params.role.capabilities.includes('agents.delegate') ? 2 : 0)
    const effectiveMaxDepth =
      ancestorMaxDepthCeiling !== undefined
        ? Math.min(roleMaxDepth, ancestorMaxDepthCeiling)
        : roleMaxDepth
    const mappedMode: 'one_shot' | 'continuable' | undefined =
      params.subagentMode === 'one-shot'
        ? 'one_shot'
        : params.subagentMode === 'continuable'
          ? 'continuable'
          : undefined

    return {
      ...(isSubagent ? { isSubagent: true } : {}),
      ...(parentRoleId ? { parentRoleId } : {}),
      ...(parentRoleName ? { parentRoleName } : {}),
      ...(mappedMode ? { subagentMode: mappedMode } : {}),
      currentDepth,
      effectiveMaxDepth,
      ...(optStr(params.workId) ? { workBound: true } : {}),
    }
  }

  listChildSessions(parentSessionId: string): readonly DelegationSessionMeta[] {
    this.ensureLoaded()
    const targetParent = optStr(parentSessionId)
    if (!targetParent) return []
    const children: DelegationSessionMeta[] = []
    for (const binding of this.bindings.values()) {
      if (binding.parentSessionId !== targetParent) continue
      const meta = this.getSessionMeta(binding.sessionId)
      if (meta) children.push(meta)
    }
    return children
  }

  /**
   * Atomically migrate all child session bindings from `fromParentSessionId` to
   * `toParentSessionId` in memory and in persisted `sessions-meta.json`.
   */
  reparentChildren(fromParentSessionId: string, toParentSessionId: string): number {
    this.ensureLoaded()
    const fromParent = optStr(fromParentSessionId)
    const toParent = optStr(toParentSessionId)
    if (!fromParent || !toParent || fromParent === toParent) return 0

    const mutatedIds: string[] = []
    for (const [sessionId, binding] of this.bindings.entries()) {
      if (binding.parentSessionId !== fromParent) continue
      this.bindings.set(sessionId, {
        ...binding,
        parentSessionId: toParent,
      })
      mutatedIds.push(sessionId)
    }

    if (mutatedIds.length > 0) {
      this.persist()
      for (const sessionId of mutatedIds) {
        this.emitPolicyChanged(sessionId)
      }
    }
    return mutatedIds.length
  }

  recordDelegatedChildMeta(
    meta: DelegationSessionMeta & { readonly delegatedFromEngine?: string },
  ): void {
    const sessionId = optStr(meta.sessionId)
    if (!sessionId) return
    this.ensureLoaded()
    const parentBinding = meta.parentSessionId
      ? this.bindings.get(meta.parentSessionId)
      : undefined
    const delegatedFromEngine =
      optStr(meta.delegatedFromEngine) ?? optStr(parentBinding?.engine)
    this.bindSessionRole(sessionId, {
      roleId: meta.roleId,
      delegatedRoleId: meta.roleId,
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(meta.engine !== undefined ? { engine: meta.engine } : {}),
      origin: meta.origin ?? 'subagent',
      ...(meta.parentSessionId !== undefined ? { parentSessionId: meta.parentSessionId } : {}),
      ...(meta.subagentMode !== undefined ? { subagentMode: meta.subagentMode } : {}),
      ...(meta.subagentLabel !== undefined ? { subagentLabel: meta.subagentLabel } : {}),
      ...(meta.subagentName !== undefined ? { subagentName: meta.subagentName } : {}),
      ...(meta.delegationDepth !== undefined ? { delegationDepth: meta.delegationDepth } : {}),
      ...(delegatedFromEngine !== undefined ? { delegatedFromEngine } : {}),
      ...(meta.workId !== undefined ? { workId: meta.workId } : {}),
    })
  }

  getSessionBinding(sessionId: string): SessionPolicyBinding | undefined {
    this.ensureLoaded()
    const binding = this.bindings.get(sessionId)
    if (!binding || binding.deletedAtMs !== undefined) return undefined
    return binding
  }

  hasPersistedMetaFile(): boolean {
    return existsSync(this.metaFilePath)
  }

  listSidecarSessionIds(): readonly string[] {
    if (!this.loadedFromDisk && !existsSync(this.metaFilePath)) {
      return []
    }
    this.ensureLoaded()
    const ids: string[] = []
    for (const [sessionId, binding] of this.bindings.entries()) {
      if (binding.deletedAtMs !== undefined) continue
      if (
        binding.origin === 'sidecar' ||
        (binding.cwd !== undefined && isMetisWorkSidecarPath(binding.cwd, this.metisHome))
      ) {
        ids.push(sessionId)
      }
    }
    return ids
  }

  isSidecarBinding(binding: SessionPolicyBinding | undefined): boolean {
    if (!binding) return false
    return (
      binding.origin === 'sidecar' ||
      (binding.cwd !== undefined && isMetisWorkSidecarPath(binding.cwd, this.metisHome))
    )
  }

  getSessionRole(sessionId: string): MetisRoleSpec | undefined {
    const binding = this.getSessionBinding(sessionId)
    if (!binding?.roleId) return undefined
    return this.roleRegistry.getRole(binding.roleId)
  }

  unbindSession(sessionId: string): void {
    this.ensureLoaded()
    const hadBinding = this.bindings.delete(sessionId)
    const hadGrants = this.grants.delete(sessionId)
    if (hadBinding || hadGrants) {
      this.persist()
      this.emitPolicyChanged(sessionId)
    }
  }

  /** Clear persisted session grants when a session is archived (Invariant I8). */
  onSessionArchived(sessionId: string): boolean {
    return this.clearGrants(sessionId)
  }

  /**
   * Persist a deletion tombstone (`deletedAtMs`) for a session (primarily append-only DSH sessions)
   * so `listSessions` and `getSessionSummary` consistently hide it across restarts.
   */
  markSessionDeleted(sessionId: string, deletedAtMs: number = this.now()): boolean {
    const id = optStr(sessionId)
    if (!id) return false
    this.ensureLoaded()
    const ts = Number.isFinite(deletedAtMs) && deletedAtMs > 0 ? deletedAtMs : this.now()
    const existing = this.bindings.get(id)
    this.bindings.set(id, {
      ...(existing ?? { sessionId: id }),
      sessionId: id,
      deletedAtMs: ts,
    })
    this.grants.delete(id)
    this.persist()
    this.emitPolicyChanged(id)
    return true
  }

  /**
   * Remove a persisted deletion tombstone (`deletedAtMs`), restoring the session's visibility.
   * Returns `true` if a tombstone existed and was cleared.
   */
  restoreDeletedSession(sessionId: string): boolean {
    const id = optStr(sessionId)
    if (!id) return false
    this.ensureLoaded()
    const existing = this.bindings.get(id)
    if (!existing || existing.deletedAtMs === undefined) return false
    const { deletedAtMs: _removed, ...rest } = existing
    const hasRemainingMeta = Boolean(
      rest.roleId ||
        rest.onAsk ||
        rest.dshWorkPolicy ||
        rest.origin ||
        rest.parentSessionId ||
        rest.workId,
    )
    if (hasRemainingMeta) {
      this.bindings.set(id, rest)
    } else {
      this.bindings.delete(id)
    }
    this.persist()
    this.emitPolicyChanged(id)
    return true
  }

  /** Check whether a session has been tombstoned as deleted in `sessions-meta.json`. */
  isSessionDeleted(sessionId: string): boolean {
    const id = optStr(sessionId)
    if (!id) return false
    this.ensureLoaded()
    return this.bindings.get(id)?.deletedAtMs !== undefined
  }

  /** Return all currently tombstoned session IDs. */
  listDeletedSessionIds(): readonly string[] {
    if (!this.loadedFromDisk && !existsSync(this.metaFilePath)) {
      return []
    }
    this.ensureLoaded()
    const ids: string[] = []
    for (const [sessionId, binding] of this.bindings.entries()) {
      if (binding.deletedAtMs !== undefined) ids.push(sessionId)
    }
    return ids
  }

  listGrants(sessionId: string): readonly MetisSessionGrant[] {
    this.ensureLoaded()
    const list = this.grants.get(sessionId)
    if (!list) return []
    // Refresh LRU position on active read.
    this.grants.delete(sessionId)
    this.grants.set(sessionId, list)
    return [...list]
  }

  addGrant(
    sessionId: string,
    input: AddSessionGrantInput,
  ): { readonly grant: MetisSessionGrant; readonly grants: readonly MetisSessionGrant[] } {
    this.ensureLoaded()
    const candidate = {
      ...input,
      id: optStr(input.id) ?? this.idGen(),
      createdAt: optStr(input.createdAt) ?? new Date(this.now()).toISOString(),
    }
    const grant = parseMetisSessionGrant(candidate)
    const existing = this.grants.get(sessionId) ?? []
    const next = existing.filter(
      (item) => !(item.capability === grant.capability && item.scopeKey === grant.scopeKey),
    )
    next.push(grant)
    if (next.length > MAX_GRANTS_PER_SESSION) {
      next.splice(0, next.length - MAX_GRANTS_PER_SESSION)
    }
    // Refresh LRU order and enforce MAX_GRANT_SESSIONS bound.
    this.grants.delete(sessionId)
    this.grants.set(sessionId, next)
    while (this.grants.size > MAX_GRANT_SESSIONS) {
      const oldestSessionId = this.grants.keys().next().value
      if (oldestSessionId === undefined) break
      this.grants.delete(oldestSessionId)
    }
    this.persist()
    this.emitPolicyChanged(sessionId)
    return {
      grant,
      grants: [...next],
    }
  }

  revokeGrant(
    sessionId: string,
    grantId?: string,
  ): { readonly revoked: boolean; readonly grants: readonly MetisSessionGrant[] } {
    this.ensureLoaded()
    const existing = this.grants.get(sessionId)
    if (!existing || existing.length === 0) {
      return { revoked: false, grants: [] }
    }
    const trimmedGrantId = optStr(grantId)
    if (!trimmedGrantId) {
      this.grants.delete(sessionId)
      this.persist()
      this.emitPolicyChanged(sessionId)
      return { revoked: true, grants: [] }
    }
    const next = existing.filter((g) => g.id !== trimmedGrantId)
    const revoked = next.length !== existing.length
    if (next.length === 0) {
      this.grants.delete(sessionId)
    } else {
      this.grants.set(sessionId, next)
    }
    if (revoked) {
      this.persist()
      this.emitPolicyChanged(sessionId)
    }
    return {
      revoked,
      grants: next,
    }
  }

  clearGrants(sessionId: string): boolean {
    this.ensureLoaded()
    const cleared = this.grants.delete(sessionId)
    if (cleared) {
      this.persist()
      this.emitPolicyChanged(sessionId)
    }
    return cleared
  }

  evaluateSessionTool(
    sessionId: string,
    evalReq: MetisPermissionEvalRequest,
  ): MetisPermissionEvaluationResult | undefined {
    const binding = this.getSessionBinding(sessionId)
    if (this.isSidecarBinding(binding)) {
      return {
        effect: 'deny',
        effectiveDecision: 'deny',
        source: 'role_capability',
        reason: 'Sidecar session operates in strict zero-tool read-only mode',
      }
    }
    if (!binding || (!binding.roleId && !binding.dshWorkPolicy)) {
      return undefined
    }

    const workPolicy = binding.dshWorkPolicy
    if (workPolicy) {
      if (
        !workPolicy.allowWorkspaceWrite &&
        (evalReq.capability === 'fs.write' || evalReq.capability === 'terminal.exec')
      ) {
        return {
          effect: 'deny',
          effectiveDecision: 'deny',
          source: 'role_capability',
          reason: `Work OS session policy forbids ${evalReq.capability} when allowWorkspaceWrite is false`,
        }
      }

      const normalizedMcpServer = evalReq.mcpServer?.trim().toLowerCase().replace(/_/g, '-')
      const isWorkCap =
        evalReq.capability === 'work.read' ||
        evalReq.capability === 'work.signal' ||
        evalReq.capability === 'work.mutate' ||
        normalizedMcpServer === 'metis-work'
      if (isWorkCap) {
        const verb = resolveWorkVerbForEvalRequest(evalReq)
        if (!verb || !workPolicy.allowedMcpVerbs.includes(verb as never)) {
          return {
            effect: 'deny',
            effectiveDecision: 'deny',
            source: 'role_capability',
            reason: `Work OS session policy denies metis-work verb "${verb ?? evalReq.mcpTool ?? evalReq.capability}"`,
          }
        }
      }
    }

    let role: MetisRoleSpec | undefined
    if (binding.roleId) {
      role = this.roleRegistry.getRole(binding.roleId)
      if (!role) {
        return {
          effect: 'deny',
          effectiveDecision: 'deny',
          source: 'role_capability',
          reason: `Bound role "${binding.roleId}" no longer exists (fail-closed)`,
        }
      }
      if (workPolicy) {
        // Ensure explicitly permitted Work OS verbs (e.g. work_signal) are evaluated
        // cleanly under the role while still respecting Global Baseline redlines.
        const caps = new Set<MetisCapabilityId>(role.capabilities)
        const defaults = {
          ...(role.permissions.defaults as Record<string, 'allow' | 'ask' | 'ask_strict' | 'deny'> | undefined),
        }
        for (const verb of workPolicy.allowedMcpVerbs) {
          if (verb === 'work_query' || verb === 'work_recall') {
            caps.add('work.read')
            if (defaults['work.read'] === undefined) defaults['work.read'] = 'allow'
          } else if (verb === 'work_signal') {
            caps.add('work.signal')
            if (defaults['work.signal'] === undefined) defaults['work.signal'] = 'allow'
          } else if (verb === 'work_mutate') {
            caps.add('work.mutate')
            if (defaults['work.mutate'] === undefined) defaults['work.mutate'] = 'allow'
          }
        }
        role = {
          ...role,
          capabilities: [...caps],
          permissions: {
            ...role.permissions,
            defaults,
          },
        }
      }
    } else if (workPolicy) {
      role = synthesizeWorkFallbackRole(workPolicy, this.roleRegistry)
    }

    if (!role) return undefined

    const globalBaseline = this.roleRegistry.getGlobalBaseline()
    const sessionGrants = this.listGrants(sessionId)
    const skillRegistry = this.skillRegistry
    const sessionCwd = binding.cwd
    const skillAccessEvaluator: SkillAccessEvaluator | undefined = skillRegistry
      ? (skillInput) => {
          if (!skillInput.skillName) {
            return { allowedForRole: false, reason: 'Skill name is required' }
          }
          if (skillInput.tool === 'skill_load') {
            const detail = skillRegistry.getSkill(skillInput.skillName, {
              cwd: sessionCwd,
              includeDisabled: false,
            })
            if (!detail) {
              return {
                allowedForRole: false,
                reason: `Skill "${skillInput.skillName}" not found or disabled`,
              }
            }
            const allowed = isRoleAllowedForSkill(
              skillInput.role.id,
              skillInput.roleArchetype,
              detail.allowedRoles,
            )
            return {
              allowedForRole: allowed,
              trustStatus: detail.trustStatus,
              ...(allowed
                ? {}
                : {
                    reason: `Skill "${detail.name}" is not allowed for role "${skillInput.role.id}"`,
                  }),
            }
          }
          if (!skillInput.script) {
            return { allowedForRole: false, reason: 'Script path is required for skill_run' }
          }
          try {
            const resolved = skillRegistry.resolveScriptForRun({
              name: skillInput.skillName,
              script: skillInput.script,
              cwd: sessionCwd,
              origin: binding.origin,
              roleId: skillInput.role.id,
              roleArchetype: skillInput.roleArchetype,
            })
            return {
              allowedForRole: true,
              trustVerified: resolved.trustVerified,
              trustStatus: resolved.trustStatus,
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (err instanceof MetisSkillRegistryError && err.code === 'SKILL_NOT_ALLOWED_FOR_ROLE') {
              return { allowedForRole: false, reason: msg }
            }
            return { allowedForRole: false, reason: msg }
          }
        }
      : undefined

    return evaluateRolePermissionWithBuiltinSemantics({
      role,
      request: evalReq,
      globalBaseline,
      sessionGrants,
      homeDir: this.homeDir,
      ...(binding.onAsk ? { onAskOverride: binding.onAsk } : {}),
      ...(skillAccessEvaluator ? { skillAccessEvaluator } : {}),
    })
  }

  private mapDshToolExecutionToEval(
    exec: AgentBaseToolExecutionLike,
    cwd: string | undefined,
  ):
    | { readonly kind: 'requests'; readonly requests: readonly MetisPermissionEvalRequest[] }
    | { readonly kind: 'decision'; readonly decision: 'allow' | 'ask' | 'ask_strict' | 'deny'; readonly reason: string }
    | undefined {
    const rawInput =
      exec.arguments !== undefined
        ? exec.arguments
        : exec.input !== undefined
          ? exec.input
          : exec.rawInput !== undefined
            ? exec.rawInput
            : exec.args
    const args = parseArgsRecord(rawInput)
    const directAnnotations =
      exec.annotations ??
      exec.tool?.annotations ??
      exec.definition?.annotations ??
      exec.schema?.annotations

    const parsedMcp = parseMcpToolCall({
      name: exec.name,
      ...(rawInput !== undefined ? { rawInput } : {}),
      knownMcpServers: BUILTIN_KNOWN_MCP_SERVERS,
    })

    if (parsedMcp.isMcp) {
      const annotations = directAnnotations ?? parsedMcp.annotations
      const mcpArgs = parsedMcp.isLazyCall
        ? parsedMcp.unwrappedInput
        : stripMcpSyntheticInputKeys(args)
      return {
        kind: 'requests',
        requests: [
          buildPermissionEvalRequestFromMcpCall({
            ...(parsedMcp.mcpServer ? { mcpServer: parsedMcp.mcpServer } : {}),
            ...(parsedMcp.mcpTool ? { mcpTool: parsedMcp.mcpTool } : {}),
            ...(mcpArgs ? { args: mcpArgs } : {}),
            ...(annotations ? { annotations } : {}),
            ...(cwd ? { cwd } : {}),
            homeDir: this.homeDir,
          }),
        ],
      }
    }

    const toolName = stripNamespace(exec.name)

    if (DSH_FS_READ_TOOLS.has(toolName)) {
      const multiPaths: string[] = []
      const singlePath = pickStrField(args, [
        'path',
        'file_path',
        'filePath',
        'Path',
        'AbsolutePath',
        'TargetFile',
      ])
      if (singlePath) multiPaths.push(singlePath)
      for (const listKey of ['paths', 'Paths', 'files', 'Files'] as const) {
        const arr = args[listKey]
        if (!Array.isArray(arr)) continue
        for (const item of arr) {
          if (typeof item === 'string' && optStr(item)) {
            multiPaths.push(item.trim())
          } else if (isPlainRecord(item)) {
            const p = pickStrField(item, ['path', 'Path', 'file_path', 'filePath', 'AbsolutePath'])
            if (p) multiPaths.push(p)
          }
        }
      }
      if (multiPaths.length > 0) {
        return {
          kind: 'requests',
          requests: [...new Set(multiPaths)].map((p) => {
            const resolved = normalizeEvalPathAgainstCwd(p, cwd, this.homeDir)
            return {
              capability: 'fs.read' as const,
              path: resolved.path,
              ...(resolved.inWorkspace !== undefined ? { inWorkspace: resolved.inWorkspace } : {}),
            }
          }),
        }
      }
      return {
        kind: 'requests',
        requests: [{ capability: 'fs.read' }],
      }
    }

    if (DSH_FS_WRITE_TOOLS.has(toolName)) {
      if (toolName === 'apply_patch') {
        const patchText =
          pickStrField(args, ['patch', 'Patch', 'input', 'Input', 'diff', 'Diff']) ??
          (typeof rawInput === 'string' ? optStr(rawInput) : undefined)
        const patchPaths = patchText ? extractPatchTargetPaths(patchText) : []
        if (patchPaths.length === 0) {
          return {
            kind: 'decision',
            decision: 'deny',
            reason: 'Blocked: apply_patch contained no parseable target file paths (fail-closed)',
          }
        }
        return {
          kind: 'requests',
          requests: patchPaths.map((p) => {
            const resolved = normalizeEvalPathAgainstCwd(p, cwd, this.homeDir)
            return {
              capability: 'fs.write' as const,
              path: resolved.path,
              ...(resolved.inWorkspace !== undefined ? { inWorkspace: resolved.inWorkspace } : {}),
            }
          }),
        }
      }
      if (DSH_FS_MOVE_TOOLS.has(toolName)) {
        const src = pickStrField(args, DSH_MOVE_SOURCE_KEYS)
        const dst = pickStrField(args, DSH_MOVE_DEST_KEYS)
        if (!src || !dst) {
          return {
            kind: 'decision',
            decision: 'deny',
            reason: `Blocked: ${toolName} missing required source or destination path (fail-closed)`,
          }
        }
        const resolvedSrc = normalizeEvalPathAgainstCwd(src, cwd, this.homeDir)
        const resolvedDst = normalizeEvalPathAgainstCwd(dst, cwd, this.homeDir)
        const requests: MetisPermissionEvalRequest[] = [
          {
            capability: 'fs.read',
            path: resolvedSrc.path,
            ...(resolvedSrc.inWorkspace !== undefined
              ? { inWorkspace: resolvedSrc.inWorkspace }
              : {}),
          },
          {
            capability: 'fs.write',
            path: resolvedSrc.path,
            ...(resolvedSrc.inWorkspace !== undefined
              ? { inWorkspace: resolvedSrc.inWorkspace }
              : {}),
          },
          {
            capability: 'fs.write',
            path: resolvedDst.path,
            ...(resolvedDst.inWorkspace !== undefined
              ? { inWorkspace: resolvedDst.inWorkspace }
              : {}),
          },
        ]
        return { kind: 'requests', requests }
      }
      const rawPath = pickStrField(args, [
        'path',
        'file_path',
        'filePath',
        'Path',
        'AbsolutePath',
        'TargetFile',
        'destination',
      ])
      const resolved = rawPath
        ? normalizeEvalPathAgainstCwd(rawPath, cwd, this.homeDir)
        : undefined
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'fs.write',
            ...(resolved ? { path: resolved.path } : {}),
            ...(resolved?.inWorkspace !== undefined ? { inWorkspace: resolved.inWorkspace } : {}),
          },
        ],
      }
    }

    if (DSH_SHELL_TOOLS.has(toolName)) {
      const command = pickStrField(args, ['command', 'CommandLine', 'cmd', 'script'])
      const background =
        typeof args.background === 'boolean'
          ? args.background
          : typeof args.run_in_background === 'boolean'
            ? args.run_in_background
            : undefined
      const timeoutMs =
        typeof args.timeoutMs === 'number'
          ? args.timeoutMs
          : typeof args.timeout_ms === 'number'
            ? args.timeout_ms
            : typeof args.timeout === 'number'
              ? args.timeout
              : undefined
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'terminal.exec',
            ...(command ? { command } : {}),
            ...(background !== undefined ? { background } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          },
        ],
      }
    }

    if (DSH_SEARCH_TOOLS.has(toolName)) {
      const rawPath = pickStrField(args, ['path', 'directory', 'cwd', 'SearchPath'])
      const resolved = rawPath
        ? normalizeEvalPathAgainstCwd(rawPath, cwd, this.homeDir)
        : undefined
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'search.code',
            ...(resolved ? { path: resolved.path } : {}),
            ...(resolved?.inWorkspace !== undefined ? { inWorkspace: resolved.inWorkspace } : {}),
          },
        ],
      }
    }

    if (DSH_WEB_TOOLS.has(toolName)) {
      const domain = extractDomainFromUrl(pickStrField(args, ['url', 'Url', 'uri']))
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'web.search',
            ...(domain ? { domain } : {}),
          },
        ],
      }
    }

    if (DSH_UI_ASK_TOOLS.has(toolName)) {
      return { kind: 'requests', requests: [{ capability: 'ui.ask_user' }] }
    }

    if (DSH_UI_STEPS_TOOLS.has(toolName)) {
      return { kind: 'requests', requests: [{ capability: 'ui.steps' }] }
    }

    if (toolName === 'generate_image') {
      return { kind: 'requests', requests: [{ capability: 'media.generate_image' }] }
    }

    if (toolName === 'agent_spawn') {
      const targetRole = pickStrField(args, ['role', 'roleId', 'agent', 'type', 'TypeName'])
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'agents.delegate',
            mcpServer: 'metis-agents',
            mcpTool: 'agent_spawn',
            ...(targetRole ? { targetRole } : {}),
          },
        ],
      }
    }

    if (toolName === 'agent_send') {
      const targetRole = pickStrField(args, ['role', 'roleId', 'agent'])
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'agents.message',
            mcpServer: 'metis-agents',
            mcpTool: 'agent_send',
            ...(targetRole ? { targetRole } : {}),
          },
        ],
      }
    }

    if (toolName === 'agent_status' || toolName === 'agent_cancel') {
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'agents.message',
            mcpServer: 'metis-agents',
            mcpTool: toolName,
          },
        ],
      }
    }

    if (DSH_CONFIG_TOOLS.has(toolName)) {
      if (toolName === 'config_read') {
        return {
          kind: 'requests',
          requests: [
            {
              capability: 'metis.config',
              mcpServer: 'metis-config',
              mcpTool: 'config_read',
              configOp: 'read',
            },
          ],
        }
      }
      const target = pickStrField(args, ['target'])?.toLowerCase()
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
      if (!configOp) {
        return {
          kind: 'decision',
          decision: 'deny',
          reason:
            'Blocked: config_propose requires valid target ("role" | "permissions" | "env" | "skill") (fail-closed)',
        }
      }
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'metis.config',
            mcpServer: 'metis-config',
            mcpTool: 'config_propose',
            configOp,
          },
        ],
      }
    }

    if (toolName === 'skill_load' || toolName === 'skill_run') {
      return {
        kind: 'requests',
        requests: [
          buildPermissionEvalRequestFromMcpCall({
            mcpServer: 'metis-skills',
            mcpTool: toolName,
            args,
            ...(cwd ? { cwd } : {}),
            homeDir: this.homeDir,
          }),
        ],
      }
    }

    if (toolName === 'skill' || toolName === 'skill_search') {
      return {
        kind: 'decision',
        decision: 'deny',
        reason: `Blocked: native "${toolName}" tool is disabled; use Metis skill_load / skill_run`,
      }
    }

    if (toolName === 'work_query' || toolName === 'work_recall') {
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'work.read',
            mcpServer: 'metis-work',
            mcpTool: toolName,
          },
        ],
      }
    }

    if (toolName === 'work_signal') {
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'work.signal',
            mcpServer: 'metis-work',
            mcpTool: 'work_signal',
          },
        ],
      }
    }

    if (toolName === 'work_mutate') {
      const workOp = pickStrField(args, ['op'])
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'work.mutate',
            mcpServer: 'metis-work',
            mcpTool: 'work_mutate',
            ...(workOp ? { workOp } : {}),
          },
        ],
      }
    }

    if (DSH_DELEGATE_TOOLS.has(toolName)) {
      const targetRole = pickStrField(args, ['role', 'roleId', 'agent', 'type', 'TypeName'])
      return {
        kind: 'requests',
        requests: [
          {
            capability: 'agents.delegate',
            ...(targetRole ? { targetRole } : {}),
          },
        ],
      }
    }

    if (DSH_MESSAGE_TOOLS.has(toolName)) {
      return { kind: 'requests', requests: [{ capability: 'agents.message' }] }
    }

    return undefined
  }

  asAgentBaseProvider(): AgentBaseSessionPolicyProviderLike {
    return {
      evaluateTool: (sessionId, exec) => {
        const binding = this.getSessionBinding(sessionId)
        if (this.isSidecarBinding(binding)) {
          return {
            decision: 'deny',
            reason: 'Sidecar session operates in strict zero-tool read-only mode',
          }
        }
        if (!binding || (!binding.roleId && !binding.dshWorkPolicy)) {
          return undefined
        }

        const role = binding.roleId ? this.roleRegistry.getRole(binding.roleId) : undefined
        if (binding.roleId && !role) {
          return {
            decision: 'deny',
            reason: `Bound role "${binding.roleId}" no longer exists (fail-closed)`,
          }
        }

        const mapped = this.mapDshToolExecutionToEval(exec, binding.cwd)
        if (!mapped) {
          const effectiveOnAsk = binding.onAsk ?? role?.permissions.onAsk ?? 'prompt'
          return {
            decision: effectiveOnAsk === 'deny' ? 'deny' : 'ask',
            reason: `Unmapped DSH tool "${exec.name}" requires confirmation under role policy`,
          }
        }
        if (mapped.kind === 'decision') {
          return {
            decision: mapped.decision,
            reason: mapped.reason,
          }
        }
        if (mapped.requests.length === 0) {
          return undefined
        }

        let strictest: MetisPermissionEvaluationResult | undefined
        for (const req of mapped.requests) {
          const result = this.evaluateSessionTool(sessionId, req)
          if (!result) continue
          if (
            !strictest ||
            EFFECT_STRICTNESS[result.effectiveDecision] >
              EFFECT_STRICTNESS[strictest.effectiveDecision]
          ) {
            strictest = result
          }
        }
        if (!strictest) return undefined
        return {
          decision: strictest.effectiveDecision,
          ...(strictest.reason ? { reason: strictest.reason } : {}),
        }
      },

      getPromptSections: (sessionId, agent) => {
        const binding = this.getSessionBinding(sessionId)
        if (!binding?.roleId) return undefined
        const role = this.roleRegistry.getRole(binding.roleId)
        if (!role) return undefined

        const delegationContext = this.computeDelegationContext({
          role,
          ...(binding.parentSessionId ? { parentSessionId: binding.parentSessionId } : {}),
          ...(binding.origin ? { origin: binding.origin } : {}),
          ...(binding.subagentMode ? { subagentMode: binding.subagentMode } : {}),
          ...(binding.delegationDepth !== undefined
            ? { delegationDepth: binding.delegationDepth }
            : {}),
          ...(binding.workId ? { workId: binding.workId } : {}),
        })
        const effectiveModelId =
          optStr(agent?.model) ?? optStr(role.runtime?.preferredModel ?? undefined)

        const stack = composeMetisPromptStack({
          role,
          availableRoles: this.roleRegistry.listRoles(),
          delegationContext,
          ...(binding.origin ? { origin: binding.origin } : {}),
          ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
          ...(this.brandName ? { brandName: this.brandName } : {}),
          includeIdentity: false,
        })
        if (binding.systemPromptAppend) {
          return [
            ...stack.sections,
            {
              id: 'metis-delegation-context',
              content: binding.systemPromptAppend,
            },
          ]
        }
        return stack.sections
      },

      getDeniedToolNames: (sessionId) => {
        const binding = this.getSessionBinding(sessionId)
        if (this.isSidecarBinding(binding)) {
          return [
            ...new Set([
              ...DSH_FS_READ_TOOLS,
              ...DSH_SEARCH_TOOLS,
              ...DSH_FS_WRITE_TOOLS,
              ...DSH_WRITE_DENY_LIST,
              ...DSH_SHELL_TOOLS,
              ...DSH_TERMINAL_DENY_LIST,
              ...DSH_DELEGATE_TOOLS,
              ...DSH_MESSAGE_TOOLS,
              ...DSH_DELEGATION_DENY_LIST,
              ...METIS_DELEGATION_TOOL_NAMES,
              ...METIS_CONFIG_TOOL_NAMES,
              ...DSH_WEB_TOOLS,
              ...DSH_WEB_DENY_LIST,
              ...DSH_UI_ASK_TOOLS,
              ...DSH_UI_STEPS_TOOLS,
              'generate_image',
              'work_query',
              'work_recall',
              'work_signal',
              'work_mutate',
              'skill',
              'skill_search',
              'skill_load',
              'skill_run',
              'mcp__metis-work__work_query',
              'mcp__metis-work__work_recall',
              'mcp__metis-work__work_signal',
              'mcp__metis-work__work_mutate',
              'mcp__metis-config__config_read',
              'mcp__metis-config__config_propose',
              'mcp__metis-agents__agent_spawn',
              'mcp__metis-agents__agent_send',
              'mcp__metis-agents__agent_status',
              'mcp__metis-agents__agent_cancel',
              'mcp__metis-skills__skill_load',
              'mcp__metis-skills__skill_run',
              'mcp__*',
            ]),
          ]
        }
        if (!binding || (!binding.roleId && !binding.dshWorkPolicy)) {
          return undefined
        }
        const role = binding.roleId
          ? this.roleRegistry.getRole(binding.roleId)
          : binding.dshWorkPolicy
            ? synthesizeWorkFallbackRole(binding.dshWorkPolicy, this.roleRegistry)
            : undefined
        if (!role) return undefined

        const capSet = new Set<string>(role.capabilities)
        const denied = new Set<string>()

        const allowWrite =
          (capSet.has('fs.write') || hasScopedWriteAllowRule(role)) &&
          binding.dshWorkPolicy?.allowWorkspaceWrite !== false
        if (!allowWrite) {
          for (const t of DSH_WRITE_DENY_LIST) denied.add(t)
        }
        if (!capSet.has('terminal.exec') || binding.dshWorkPolicy?.allowWorkspaceWrite === false) {
          for (const t of DSH_TERMINAL_DENY_LIST) denied.add(t)
        }
        const delegationContext = this.computeDelegationContext({
          role,
          ...(binding.parentSessionId ? { parentSessionId: binding.parentSessionId } : {}),
          ...(binding.origin ? { origin: binding.origin } : {}),
          ...(binding.subagentMode ? { subagentMode: binding.subagentMode } : {}),
          ...(binding.delegationDepth !== undefined
            ? { delegationDepth: binding.delegationDepth }
            : {}),
        })
        const remainingDepth = Math.max(
          0,
          (delegationContext.effectiveMaxDepth ?? 0) - (delegationContext.currentDepth ?? 0),
        )
        const canDelegate =
          capSet.has('agents.delegate') &&
          remainingDepth > 0 &&
          (!role.delegation ||
            (role.delegation.allow.length > 0 &&
              (role.delegation.allowedSubagents === undefined ||
                role.delegation.allowedSubagents.length > 0)))
        const canMessage = capSet.has('agents.message')
        if (this.metisDelegationEnabled || !canDelegate) {
          for (const t of DSH_DELEGATION_DENY_LIST) denied.add(t)
        }
        const hasSpawnedChildren = this.listChildSessions(sessionId).length > 0
        if (!canDelegate && (!canMessage || (remainingDepth <= 0 && !hasSpawnedChildren))) {
          for (const t of METIS_DELEGATION_TOOL_NAMES) denied.add(t)
        } else {
          if (!canDelegate) denied.add('agent_spawn')
          if (!canMessage) denied.add('agent_send')
        }
        if (!capSet.has('metis.config')) {
          for (const t of METIS_CONFIG_TOOL_NAMES) denied.add(t)
        }
        if (!capSet.has('web.search')) {
          for (const t of DSH_WEB_DENY_LIST) denied.add(t)
        }
        if (!capSet.has('work.read')) {
          denied.add('work_query')
          denied.add('work_recall')
        }
        if (!capSet.has('work.signal')) {
          denied.add('work_signal')
        }
        if (!capSet.has('work.mutate')) {
          denied.add('work_mutate')
        }
        // Always deny legacy DSH native skill tools so Metis unified skill_load / skill_run own the surface.
        denied.add('skill')
        denied.add('skill_search')

        return denied.size > 0 ? [...denied] : undefined
      },

      getSessionCapabilities: (sessionId) => {
        const binding = this.getSessionBinding(sessionId)
        if (this.isSidecarBinding(binding)) {
          return []
        }
        if (!binding || (!binding.roleId && !binding.dshWorkPolicy)) {
          return undefined
        }
        const role = binding.roleId
          ? this.roleRegistry.getRole(binding.roleId)
          : binding.dshWorkPolicy
            ? synthesizeWorkFallbackRole(binding.dshWorkPolicy, this.roleRegistry)
            : undefined
        if (!role) return []
        return [...role.capabilities]
      },

      getSessionOrigin: (sessionId) => {
        const binding = this.getSessionBinding(sessionId)
        if (this.isSidecarBinding(binding)) {
          return 'sidecar'
        }
        return binding?.origin
      },

      onPolicyChanged: (listener) => this.addPolicyChangeListener(listener),
    }
  }
}
