import { createHash } from 'node:crypto'
import {
  diffRoleAgainstBuiltin,
  evaluateMetisPermission,
  isValidRoleId,
  mergeMetisEnvSettings,
  mergeRoleOverridePatch,
  parseMetisGlobalPermissionBaseline,
  parseMetisRoleOverridePatch,
  parseMetisRoleSpec,
  parseMetisUpdateEnvSettingsRequest,
  parseRoleDocument,
  resolveCanonicalRoleId,
  serializeRoleMarkdown,
  serializeRoleOverrideMarkdown,
  type MetisEnvSettingsResponse,
  type MetisGlobalPermissionBaseline,
  type MetisRoleOverridePatch,
  type MetisRoleSpec,
  type MetisTerminalIsolationSettings,
  type MetisUpdateEnvSettingsRequest,
} from '@metis/protocol'
import type { EnvSettingsStore } from './env-settings.ts'
import type { ProjectEnvResolver } from './project-env-resolver.ts'
import { BUILTIN_METIS_ROLES, type MetisRoleRegistry } from './roles.ts'
import {
  isValidAgentSkillName,
  normalizeRoleScopeList,
  parseAgentSkillDocument,
} from '@metis/protocol/skills'
import type { MetisSkillRegistry } from './skills.ts'

export const MAX_CONFIG_TOOL_JSON_BYTES = 8_704 // 8.5 KiB (under agy's 10,240 B spill cliff)
export const DEFAULT_UNIFIED_DIFF_MAX_LINES = 120

const DIFF_CONTEXT_LINES = 3
const MAX_LCS_CELLS = 250_000
const MAX_RECENT_PREVIEW_DIGESTS = 128
const RECENT_PREVIEW_DIGEST_TTL_MS = 5 * 60 * 1000 // 5 minutes

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const ALLOWED_ENV_PATCH_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'shell',
  'direnv',
])

const ALLOWED_ENV_DIRENV_KEYS: ReadonlySet<string> = new Set(['enabled'])

const BUILTIN_ROLE_BY_ID: ReadonlyMap<string, MetisRoleSpec> = new Map(
  BUILTIN_METIS_ROLES.map((role) => [role.id, role]),
)

const PROTECTED_CONFIG_WRITE_OPS = [
  'write_role',
  'write_permissions',
  'write_env',
  'write_skill',
] as const

const CONFIG_REDLINE_PROBE_ROLE: MetisRoleSpec = parseMetisRoleSpec({
  schemaVersion: 1,
  id: 'config-probe',
  name: 'Config Probe',
  description: 'Internal probe role for validating global baseline metis.config redlines',
  capabilities: ['metis.config'],
  permissions: {
    sandbox: 'unrestricted',
    onAsk: 'prompt',
    defaults: {
      'metis.config': 'allow',
    },
  },
  prompt: 'probe',
})

export type MetisConfigToolName = 'config_read' | 'config_propose'

export interface MetisConfigNativeToolCallContext {
  readonly sessionId: string
  readonly cwd?: string
  readonly signal?: AbortSignal
}

export interface MetisConfigNativeToolResult {
  readonly result: unknown
  readonly isError?: boolean
}

export interface MetisConfigProposePreview {
  readonly configOp?: string
  readonly targetLabel?: string
  readonly diff?: string
  readonly beforeSha256?: string
  readonly valid?: boolean
  readonly error?: string
}

export interface ApplyMetisConfigProposeOptions {
  readonly expectedBeforeSha256?: string
  readonly cwd?: string
}

export interface MetisConfigServiceOptions {
  readonly roleRegistry: MetisRoleRegistry
  readonly envSettingsStore: EnvSettingsStore
  readonly projectEnvResolver: Pick<ProjectEnvResolver, 'getStatus'>
  readonly skillRegistry?: MetisSkillRegistry
  readonly onConfigMutated?: () => void
  readonly maxJsonBytes?: number
  readonly now?: () => number
}

interface RecentPreviewDigestRecord {
  readonly beforeSha256: string
  readonly recordedAtMs: number
}

interface DiffOp {
  readonly kind: 'equal' | 'delete' | 'insert'
  readonly line: string
  readonly oldLine: number
  readonly newLine: number
}

type ValidatedConfigProposal =
  | {
      readonly valid: true
      readonly target: 'role'
      readonly action: 'delete'
      readonly configOp: 'write_role'
      readonly roleId: string
      readonly targetLabel: string
      readonly diff: string
      readonly beforeSha256: string
      readonly summary?: string
    }
  | {
      readonly valid: true
      readonly target: 'role'
      readonly action: 'upsert'
      readonly configOp: 'write_role'
      readonly spec?: MetisRoleSpec
      readonly patch?: MetisRoleOverridePatch
      readonly targetLabel: string
      readonly diff: string
      readonly beforeSha256: string
      readonly summary?: string
    }
  | {
      readonly valid: true
      readonly target: 'permissions'
      readonly action: 'upsert'
      readonly configOp: 'write_permissions'
      readonly baseline: MetisGlobalPermissionBaseline
      readonly targetLabel: string
      readonly diff: string
      readonly beforeSha256: string
      readonly summary?: string
    }
  | {
      readonly valid: true
      readonly target: 'env'
      readonly action: 'upsert'
      readonly configOp: 'write_env'
      readonly patch: MetisUpdateEnvSettingsRequest
      readonly targetLabel: string
      readonly diff: string
      readonly beforeSha256: string
      readonly summary?: string
    }
  | {
      readonly valid: true
      readonly target: 'skill'
      readonly action: 'upsert'
      readonly configOp: 'write_skill'
      readonly skillName: string
      readonly content: string
      readonly allowedRoles?: readonly string[]
      readonly cwd?: string
      readonly targetLabel: string
      readonly diff: string
      readonly beforeSha256: string
      readonly summary?: string
    }
  | {
      readonly valid: true
      readonly target: 'skill'
      readonly action: 'delete'
      readonly configOp: 'write_skill'
      readonly skillName: string
      readonly cwd?: string
      readonly targetLabel: string
      readonly diff: string
      readonly beforeSha256: string
      readonly summary?: string
    }
  | {
      readonly valid: true
      readonly target: 'skill'
      readonly action: 'set_enabled'
      readonly configOp: 'write_skill'
      readonly skillName: string
      readonly enabled?: boolean
      readonly allowedRoles?: readonly string[]
      readonly cwd?: string
      readonly targetLabel: string
      readonly diff: string
      readonly beforeSha256: string
      readonly summary?: string
    }
  | {
      readonly valid: false
      readonly configOp?: string
      readonly error: string
    }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizePlainObject(input: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 32) {
    throw new Error('Configuration payload nesting depth exceeded')
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue
    let cleanVal: unknown = value
    if (Array.isArray(value)) {
      cleanVal = value.map((item) =>
        isPlainRecord(item) ? sanitizePlainObject(item, depth + 1) : item,
      )
    } else if (isPlainRecord(value)) {
      cleanVal = sanitizePlainObject(value, depth + 1)
    }
    Object.defineProperty(out, key, {
      value: cleanVal,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }
  return out
}

function containsNulByte(value: unknown, depth = 0): boolean {
  if (depth > 32) return false
  if (typeof value === 'string') return value.includes('\0')
  if (Array.isArray(value)) return value.some((item) => containsNulByte(item, depth + 1))
  if (isPlainRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes('\0') || containsNulByte(v, depth + 1)) return true
    }
  }
  return false
}

function optTrimmedStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function splitTextLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.replace(/\r\n/g, '\n')
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  if (trimmedTrailing.length === 0) return []
  return trimmedTrailing.split('\n')
}

function computeLineDiffOps(beforeLines: readonly string[], afterLines: readonly string[]): DiffOp[] {
  const n = beforeLines.length
  const m = afterLines.length

  let prefix = 0
  while (prefix < n && prefix < m && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    beforeLines[n - 1 - suffix] === afterLines[m - 1 - suffix]
  ) {
    suffix += 1
  }

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: 'equal', line: beforeLines[i]!, oldLine: i + 1, newLine: i + 1 })
  }

  const midA = beforeLines.slice(prefix, n - suffix)
  const midB = afterLines.slice(prefix, m - suffix)
  const aLen = midA.length
  const bLen = midB.length

  if (aLen === 0 && bLen === 0) {
    // No middle differences.
  } else if (aLen * bLen <= MAX_LCS_CELLS) {
    const stride = bLen + 1
    const dp = new Int32Array((aLen + 1) * stride)
    for (let i = aLen - 1; i >= 0; i -= 1) {
      for (let j = bLen - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1
        } else {
          const down = dp[(i + 1) * stride + j]!
          const right = dp[i * stride + (j + 1)]!
          dp[i * stride + j] = down >= right ? down : right
        }
      }
    }

    let i = 0
    let j = 0
    while (i < aLen && j < bLen) {
      if (midA[i] === midB[j]) {
        ops.push({
          kind: 'equal',
          line: midA[i]!,
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        })
        i += 1
        j += 1
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({
          kind: 'delete',
          line: midA[i]!,
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        })
        i += 1
      } else {
        ops.push({
          kind: 'insert',
          line: midB[j]!,
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        })
        j += 1
      }
    }
    while (i < aLen) {
      ops.push({
        kind: 'delete',
        line: midA[i]!,
        oldLine: prefix + i + 1,
        newLine: prefix + j + 1,
      })
      i += 1
    }
    while (j < bLen) {
      ops.push({
        kind: 'insert',
        line: midB[j]!,
        oldLine: prefix + i + 1,
        newLine: prefix + j + 1,
      })
      j += 1
    }
  } else {
    for (let i = 0; i < aLen; i += 1) {
      ops.push({
        kind: 'delete',
        line: midA[i]!,
        oldLine: prefix + i + 1,
        newLine: prefix + 1,
      })
    }
    for (let j = 0; j < bLen; j += 1) {
      ops.push({
        kind: 'insert',
        line: midB[j]!,
        oldLine: prefix + aLen + 1,
        newLine: prefix + j + 1,
      })
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = n - suffix + k
    const newIdx = m - suffix + k
    ops.push({
      kind: 'equal',
      line: beforeLines[oldIdx]!,
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
    })
  }

  return ops
}

/**
 * Pure deterministic unified text diff generator (`--- a/<label>` / `+++ b/<label>`)
 * with context hunks and a bounded line cap for Desktop approval cards.
 */
export function buildUnifiedTextDiff(
  beforeText: string,
  afterText: string,
  label: string,
  maxLines = DEFAULT_UNIFIED_DIFF_MAX_LINES,
): string {
  const safeLabel = label.replace(/[\r\n\0]/g, '').trim() || 'config'
  const beforeLines = splitTextLines(beforeText)
  const afterLines = splitTextLines(afterText)
  const ops = computeLineDiffOps(beforeLines, afterLines)

  const changedIndices: number[] = []
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.kind !== 'equal') {
      changedIndices.push(i)
    }
  }

  const outLines: string[] = [`--- a/${safeLabel}`, `+++ b/${safeLabel}`]
  if (changedIndices.length === 0) {
    outLines.push('(no changes)')
    return outLines.join('\n')
  }

  interface HunkRange {
    start: number
    end: number
  }
  const hunks: HunkRange[] = []
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - DIFF_CONTEXT_LINES)
    const end = Math.min(ops.length - 1, idx + DIFF_CONTEXT_LINES)
    const prev = hunks[hunks.length - 1]
    if (prev && start <= prev.end + 1) {
      prev.end = end
    } else {
      hunks.push({ start, end })
    }
  }

  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1)
    let oldCount = 0
    let newCount = 0
    let oldStart = 0
    let newStart = 0

    for (const op of slice) {
      if (op.kind === 'equal' || op.kind === 'delete') {
        if (oldStart === 0) oldStart = op.oldLine
        oldCount += 1
      }
      if (op.kind === 'equal' || op.kind === 'insert') {
        if (newStart === 0) newStart = op.newLine
        newCount += 1
      }
    }

    if (oldCount === 0) {
      oldStart = Math.max(0, (slice[0]?.oldLine ?? 1) - 1)
    }
    if (newCount === 0) {
      newStart = Math.max(0, (slice[0]?.newLine ?? 1) - 1)
    }

    outLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const op of slice) {
      if (op.kind === 'equal') {
        outLines.push(` ${op.line}`)
      } else if (op.kind === 'delete') {
        outLines.push(`-${op.line}`)
      } else {
        outLines.push(`+${op.line}`)
      }
    }
  }

  const effectiveMaxLines = Math.max(4, Math.floor(maxLines))
  if (outLines.length > effectiveMaxLines) {
    const omitted = outLines.length - (effectiveMaxLines - 1)
    return [
      ...outLines.slice(0, effectiveMaxLines - 1),
      `... (diff truncated: ${omitted} more lines)`,
    ].join('\n')
  }

  return outLines.join('\n')
}

function truncateUtf8ToBytes(value: string, maxBytes: number, suffix = '\n… [truncated]'): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  if (budget === 0) return suffix.slice(0, maxBytes)

  let low = 0
  let high = value.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(value.slice(0, mid), 'utf8') <= budget) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return `${value.slice(0, low)}${suffix}`
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function stableSerializeValue(value: unknown, depth = 0): string {
  if (depth > 32) return 'null'
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerializeValue(item, depth + 1)).join(',')}]`
  }
  const keys = Object.keys(value)
    .filter((key) => !FORBIDDEN_OBJECT_KEYS.has(key))
    .sort()
  const parts: string[] = []
  for (const key of keys) {
    const val = (value as Record<string, unknown>)[key]
    if (val === undefined) continue
    parts.push(`${JSON.stringify(key)}:${stableSerializeValue(val, depth + 1)}`)
  }
  return `{${parts.join(',')}}`
}

function computeCanonicalArgsDigest(args: Record<string, unknown>): string {
  return sha256Hex(stableSerializeValue(args))
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function verifyConfigWriteRedlinesPreserved(
  baseline: MetisGlobalPermissionBaseline,
): string | undefined {
  for (const configOp of PROTECTED_CONFIG_WRITE_OPS) {
    const evaluation = evaluateMetisPermission({
      role: CONFIG_REDLINE_PROBE_ROLE,
      globalBaseline: baseline,
      request: {
        capability: 'metis.config',
        configOp,
      },
    })
    const enforcesStrictFloor =
      evaluation.source === 'global_baseline' &&
      (evaluation.effect === 'ask_strict' || evaluation.effect === 'deny')
    if (!enforcesStrictFloor) {
      return `Global permission baseline must preserve at least "ask_strict" protection for metis.config operation "${configOp}"`
    }
  }
  return undefined
}

function sanitizeTerminalIsolationSettings(
  terminal: MetisTerminalIsolationSettings,
): MetisTerminalIsolationSettings {
  return {
    ...(terminal.isolationMode !== undefined ? { isolationMode: terminal.isolationMode } : {}),
    ...(terminal.taskMemoryMaxBytes !== undefined
      ? { taskMemoryMaxBytes: terminal.taskMemoryMaxBytes }
      : {}),
    ...(terminal.taskMemoryHighBytes !== undefined
      ? { taskMemoryHighBytes: terminal.taskMemoryHighBytes }
      : {}),
    ...(terminal.taskMemorySwapMaxBytes !== undefined
      ? { taskMemorySwapMaxBytes: terminal.taskMemorySwapMaxBytes }
      : {}),
    ...(terminal.taskTasksMax !== undefined ? { taskTasksMax: terminal.taskTasksMax } : {}),
    ...(terminal.sliceMemoryMaxBytes !== undefined
      ? { sliceMemoryMaxBytes: terminal.sliceMemoryMaxBytes }
      : {}),
    ...(terminal.sliceMemoryHighBytes !== undefined
      ? { sliceMemoryHighBytes: terminal.sliceMemoryHighBytes }
      : {}),
    ...(terminal.sliceMemorySwapMaxBytes !== undefined
      ? { sliceMemorySwapMaxBytes: terminal.sliceMemorySwapMaxBytes }
      : {}),
    ...(terminal.sliceTasksMax !== undefined ? { sliceTasksMax: terminal.sliceTasksMax } : {}),
  }
}

function sanitizeEnvStatusResponse(status: MetisEnvSettingsResponse): MetisEnvSettingsResponse {
  return {
    settings: {
      schemaVersion: status.settings.schemaVersion,
      shell: status.settings.shell,
      direnv: {
        enabled: status.settings.direnv.enabled,
      },
      ...(status.settings.terminal !== undefined
        ? { terminal: sanitizeTerminalIsolationSettings(status.settings.terminal) }
        : {}),
    },
    shell: {
      configured: status.shell.configured,
      resolved: status.shell.resolved,
      dialect: status.shell.dialect,
      source: status.shell.source,
    },
    direnv: {
      available: status.direnv.available,
      ...(status.direnv.binaryPath !== undefined ? { binaryPath: status.direnv.binaryPath } : {}),
      ...(status.direnv.version !== undefined ? { version: status.direnv.version } : {}),
      mode: status.direnv.mode,
      ...(status.direnv.activeForCwd !== undefined
        ? { activeForCwd: status.direnv.activeForCwd }
        : {}),
      ...(status.direnv.blockedForCwd !== undefined
        ? { blockedForCwd: status.direnv.blockedForCwd }
        : {}),
      ...(status.direnv.envrcPath !== undefined ? { envrcPath: status.direnv.envrcPath } : {}),
      ...(status.direnv.watchedCount !== undefined
        ? { watchedCount: status.direnv.watchedCount }
        : {}),
      ...(status.direnv.stale !== undefined ? { stale: status.direnv.stale } : {}),
      ...(status.direnv.error !== undefined ? { error: status.direnv.error } : {}),
    },
    ...(status.cwd !== undefined ? { cwd: status.cwd } : {}),
  }
}

/**
 * Host-owned Metis configuration read/propose service backing the `config_read`
 * and `config_propose` native tools across DSH and ACP.
 *
 * Security invariants:
 * - `config_read(target: 'env')` NEVER exposes raw environment values or `DIRENV_DIFF`.
 * - `previewPropose` strictly validates every schema and enforces immutable `metis.config`
 *   write redlines (`>= ask_strict`) before any user confirmation card is shown.
 * - All serialized tool responses stay strictly within `<= 8.5 KiB` (`8_704 B`).
 */
export class MetisConfigService {
  private readonly roleRegistry: MetisRoleRegistry
  private readonly envSettingsStore: EnvSettingsStore
  private readonly projectEnvResolver: Pick<ProjectEnvResolver, 'getStatus'>
  private skillRegistry?: MetisSkillRegistry
  private readonly onConfigMutated?: () => void
  private readonly maxJsonBytes: number
  private readonly now: () => number
  private readonly recentPreviewDigests = new Map<string, RecentPreviewDigestRecord>()

  constructor(options: MetisConfigServiceOptions) {
    this.roleRegistry = options.roleRegistry
    this.envSettingsStore = options.envSettingsStore
    this.projectEnvResolver = options.projectEnvResolver
    this.skillRegistry = options.skillRegistry
    this.onConfigMutated = options.onConfigMutated
    this.maxJsonBytes =
      typeof options.maxJsonBytes === 'number' &&
      Number.isFinite(options.maxJsonBytes) &&
      options.maxJsonBytes >= 512
        ? Math.floor(options.maxJsonBytes)
        : MAX_CONFIG_TOOL_JSON_BYTES
    this.now = options.now ?? (() => Date.now())
  }

  private pruneExpiredPreviewDigests(nowMs: number): void {
    for (const [key, entry] of this.recentPreviewDigests) {
      if (nowMs - entry.recordedAtMs > RECENT_PREVIEW_DIGEST_TTL_MS) {
        this.recentPreviewDigests.delete(key)
      }
    }
  }

  private recordPreviewDigest(argsDigest: string, beforeSha256: string): void {
    const nowMs = this.now()
    this.pruneExpiredPreviewDigests(nowMs)
    if (this.recentPreviewDigests.has(argsDigest)) {
      this.recentPreviewDigests.delete(argsDigest)
    }
    while (this.recentPreviewDigests.size >= MAX_RECENT_PREVIEW_DIGESTS) {
      const oldestKey = this.recentPreviewDigests.keys().next().value
      if (oldestKey === undefined) break
      this.recentPreviewDigests.delete(oldestKey)
    }
    this.recentPreviewDigests.set(argsDigest, { beforeSha256, recordedAtMs: nowMs })
  }

  private lookupPreviewDigest(argsDigest: string): string | undefined {
    const nowMs = this.now()
    this.pruneExpiredPreviewDigests(nowMs)
    return this.recentPreviewDigests.get(argsDigest)?.beforeSha256
  }

  private validateProposal(
    args: Record<string, unknown>,
    opts?: { readonly cwd?: string },
  ): ValidatedConfigProposal {
    if (!isPlainRecord(args)) {
      return { valid: false, error: 'Arguments must be an object' }
    }
    if (containsNulByte(args)) {
      return { valid: false, error: 'Configuration proposal arguments must not contain NUL bytes' }
    }

    const target = optTrimmedStr(args.target)
    const action = optTrimmedStr(args.action)
    const summary = optTrimmedStr(args.summary)

    if (target !== 'role' && target !== 'permissions' && target !== 'env' && target !== 'skill') {
      return {
        valid: false,
        error: 'Invalid target: expected one of "role", "permissions", "env", "skill"',
      }
    }
    if (action !== 'upsert' && action !== 'delete' && action !== 'set_enabled') {
      return {
        valid: false,
        error: 'Invalid action: expected "upsert", "delete", or "set_enabled"',
      }
    }
    if (action === 'set_enabled' && target !== 'skill') {
      return {
        valid: false,
        error: 'Action "set_enabled" is only valid for target="skill"',
      }
    }

    if (target === 'role') {
      const configOp = 'write_role' as const
      if (action === 'delete') {
        const roleId = optTrimmedStr(args.role_id)
        if (!roleId) {
          return {
            valid: false,
            configOp,
            error: 'Deleting a role requires a non-empty "role_id"',
          }
        }
        if (!isValidRoleId(roleId)) {
          return {
            valid: false,
            configOp,
            error: `Invalid role_id: ${JSON.stringify(roleId)}`,
          }
        }
        const canonicalRoleId = resolveCanonicalRoleId(roleId)
        const existing = this.roleRegistry.getRoleMarkdown(canonicalRoleId)
        if (!existing) {
          return {
            valid: false,
            configOp,
            error: `Role "${roleId}" does not exist`,
          }
        }
        if (existing.role.source === 'builtin') {
          return {
            valid: false,
            configOp,
            error: `Cannot delete built-in role "${canonicalRoleId}"`,
          }
        }
        const builtinFallback = BUILTIN_ROLE_BY_ID.get(canonicalRoleId)
        const afterText = builtinFallback ? serializeRoleMarkdown(builtinFallback) : ''
        const targetLabel = `roles/${canonicalRoleId}.md`
        const diff = buildUnifiedTextDiff(existing.markdown, afterText, targetLabel)
        const beforeSha256 = sha256Hex(existing.markdown)
        return {
          valid: true,
          target: 'role',
          action: 'delete',
          configOp,
          roleId: canonicalRoleId,
          targetLabel,
          diff,
          beforeSha256,
          ...(summary !== undefined ? { summary } : {}),
        }
      }

      // target === 'role', action === 'upsert'
      const rawData = args.data
      if (!isPlainRecord(rawData)) {
        return {
          valid: false,
          configOp,
          error: 'Upserting a role requires a "data" object',
        }
      }

      let cleanData: Record<string, unknown>
      try {
        cleanData = sanitizePlainObject(rawData)
      } catch (err) {
        return {
          valid: false,
          configOp,
          error: err instanceof Error ? err.message : String(err),
        }
      }

      const argRoleId = optTrimmedStr(args.role_id)
      const dataRoleId = optTrimmedStr(cleanData.id)
      if (
        argRoleId !== undefined &&
        dataRoleId !== undefined &&
        resolveCanonicalRoleId(argRoleId) !== resolveCanonicalRoleId(dataRoleId)
      ) {
        return {
          valid: false,
          configOp,
          error: `Mismatched role_id "${argRoleId}" and data.id "${dataRoleId}"`,
        }
      }

      const dataKeys = Object.keys(cleanData)
      const isMarkdownOnly =
        typeof cleanData.markdown === 'string' &&
        dataKeys.every((key) => key === 'markdown' || key === 'id')

      let parsedSpec: MetisRoleSpec | undefined
      let parsedPatch: MetisRoleOverridePatch | undefined
      try {
        if (isMarkdownOnly) {
          const doc = parseRoleDocument(cleanData.markdown as string, argRoleId ?? dataRoleId)
          const docId = doc.kind === 'patch' ? doc.patch.id : doc.spec.id
          if (
            argRoleId !== undefined &&
            resolveCanonicalRoleId(docId) !== resolveCanonicalRoleId(argRoleId)
          ) {
            throw new Error(
              `Mismatched role_id "${argRoleId}" and markdown frontmatter id "${docId}"`,
            )
          }
          if (doc.kind === 'patch') {
            parsedPatch = doc.patch
          } else {
            parsedSpec = doc.spec
          }
        } else if (cleanData.extendsBuiltin === true) {
          const candidate: Record<string, unknown> = {
            ...(cleanData.schemaVersion === undefined ? { schemaVersion: 1 } : {}),
            ...cleanData,
            ...(argRoleId !== undefined && cleanData.id === undefined ? { id: argRoleId } : {}),
          }
          parsedPatch = parseMetisRoleOverridePatch(candidate)
        } else {
          const candidate: Record<string, unknown> = {
            ...(cleanData.schemaVersion === undefined ? { schemaVersion: 1 } : {}),
            ...cleanData,
            ...(argRoleId !== undefined && cleanData.id === undefined ? { id: argRoleId } : {}),
            source: 'user',
          }
          parsedSpec = parseMetisRoleSpec(candidate)
        }
      } catch (err) {
        return {
          valid: false,
          configOp,
          error: err instanceof Error ? err.message : String(err),
        }
      }

      if (parsedPatch) {
        const canonicalId = resolveCanonicalRoleId(parsedPatch.id)
        const builtin = BUILTIN_ROLE_BY_ID.get(canonicalId)
        if (!builtin) {
          return {
            valid: false,
            configOp,
            error: `Incremental override requires a built-in role ID (unknown built-in "${canonicalId}")`,
          }
        }
        const canonicalPatch: MetisRoleOverridePatch = { ...parsedPatch, id: canonicalId }
        const merged = mergeRoleOverridePatch(builtin, canonicalPatch)
        const minimalPatch = diffRoleAgainstBuiltin(builtin, merged)
        const afterMarkdown = serializeRoleOverrideMarkdown(minimalPatch)
        const beforeMarkdown = this.roleRegistry.getRoleMarkdown(canonicalId)?.markdown ?? ''
        const targetLabel = `roles/${canonicalId}.md`
        const diff = buildUnifiedTextDiff(beforeMarkdown, afterMarkdown, targetLabel)
        const beforeSha256 = sha256Hex(beforeMarkdown)

        return {
          valid: true,
          target: 'role',
          action: 'upsert',
          configOp,
          patch: minimalPatch,
          targetLabel,
          diff,
          beforeSha256,
          ...(summary !== undefined ? { summary } : {}),
        }
      }

      const canonicalId = resolveCanonicalRoleId(parsedSpec!.id)
      const normalizedSpec = parseMetisRoleSpec({
        ...parsedSpec!,
        id: canonicalId,
        source: 'user',
      })
      const afterMarkdown = serializeRoleMarkdown(normalizedSpec)
      const beforeMarkdown = this.roleRegistry.getRoleMarkdown(canonicalId)?.markdown ?? ''
      const targetLabel = `roles/${canonicalId}.md`
      const diff = buildUnifiedTextDiff(beforeMarkdown, afterMarkdown, targetLabel)
      const beforeSha256 = sha256Hex(beforeMarkdown)

      return {
        valid: true,
        target: 'role',
        action: 'upsert',
        configOp,
        spec: normalizedSpec,
        targetLabel,
        diff,
        beforeSha256,
        ...(summary !== undefined ? { summary } : {}),
      }
    }

    if (target === 'permissions') {
      const configOp = 'write_permissions' as const
      if (action !== 'upsert') {
        return {
          valid: false,
          configOp,
          error: 'Permissions baseline only supports action "upsert"',
        }
      }
      const rawData = args.data
      if (!isPlainRecord(rawData)) {
        return {
          valid: false,
          configOp,
          error: 'Updating permissions baseline requires a "data" object',
        }
      }

      let cleanData: Record<string, unknown>
      try {
        cleanData = sanitizePlainObject(rawData)
      } catch (err) {
        return {
          valid: false,
          configOp,
          error: err instanceof Error ? err.message : String(err),
        }
      }

      let validatedBaseline: MetisGlobalPermissionBaseline
      try {
        const candidate: Record<string, unknown> = {
          ...(cleanData.schemaVersion === undefined ? { schemaVersion: 1 } : {}),
          ...cleanData,
        }
        validatedBaseline = parseMetisGlobalPermissionBaseline(candidate)
      } catch (err) {
        return {
          valid: false,
          configOp,
          error: err instanceof Error ? err.message : String(err),
        }
      }

      const redlineViolation = verifyConfigWriteRedlinesPreserved(validatedBaseline)
      if (redlineViolation !== undefined) {
        return {
          valid: false,
          configOp,
          error: redlineViolation,
        }
      }

      const currentBaseline = this.roleRegistry.getGlobalBaseline()
      const beforeJson = `${JSON.stringify(currentBaseline, null, 2)}\n`
      const afterJson = `${JSON.stringify(validatedBaseline, null, 2)}\n`
      const targetLabel = 'host/permissions.json'
      const diff = buildUnifiedTextDiff(beforeJson, afterJson, targetLabel)
      const beforeSha256 = sha256Hex(beforeJson)

      return {
        valid: true,
        target: 'permissions',
        action: 'upsert',
        configOp,
        baseline: validatedBaseline,
        targetLabel,
        diff,
        beforeSha256,
        ...(summary !== undefined ? { summary } : {}),
      }
    }

    if (target === 'skill') {
      const configOp = 'write_skill' as const
      if (!this.skillRegistry) {
        return {
          valid: false,
          configOp,
          error: 'Skill registry is not configured on this host',
        }
      }
      const rawData = args.data
      const cleanData = isPlainRecord(rawData) ? sanitizePlainObject(rawData) : undefined
      const skillName =
        optTrimmedStr(args.skill_name) ??
        optTrimmedStr(args.name) ??
        (cleanData ? optTrimmedStr(cleanData.name) : undefined)
      if (!skillName || !isValidAgentSkillName(skillName)) {
        return {
          valid: false,
          configOp,
          error: 'target="skill" requires a valid kebab-case skill_name (1..64 lowercase chars)',
        }
      }
      const skillCwd = optTrimmedStr(args.cwd) ?? optTrimmedStr(opts?.cwd)
      const existing = this.skillRegistry.getSkill(skillName, {
        ...(skillCwd ? { cwd: skillCwd } : {}),
        includeDisabled: true,
      })

      if (action === 'delete') {
        if (!existing) {
          return {
            valid: false,
            configOp,
            error: `Skill "${skillName}" was not found`,
          }
        }
        if (existing.scope !== 'user') {
          return {
            valid: false,
            configOp,
            error:
              existing.scope === 'builtin'
                ? `Built-in skill "${skillName}" cannot be deleted (use set_enabled instead)`
                : `Workspace skill "${skillName}" is owned by the repository and cannot be deleted via config_propose`,
          }
        }
        const beforeText = existing.rawMarkdown
        const targetLabel = `agents/skills/${skillName}/SKILL.md`
        const diff = buildUnifiedTextDiff(beforeText, '', targetLabel)
        return {
          valid: true,
          target: 'skill',
          action: 'delete',
          configOp,
          skillName,
          targetLabel,
          diff,
          beforeSha256: sha256Hex(beforeText),
          ...(summary !== undefined ? { summary } : {}),
        }
      }

      if (action === 'set_enabled') {
        if (!existing) {
          return {
            valid: false,
            configOp,
            error: `Skill "${skillName}" was not found`,
          }
        }
        const enabled =
          cleanData && typeof cleanData.enabled === 'boolean' ? cleanData.enabled : undefined
        const hasAllowedRolesInput = cleanData !== undefined && Array.isArray(cleanData.allowedRoles)
        const allowedRoles = hasAllowedRolesInput
          ? normalizeRoleScopeList(
              (cleanData.allowedRoles as unknown[]).filter((v): v is string => typeof v === 'string'),
            )
          : undefined
        if (hasAllowedRolesInput && (!allowedRoles || allowedRoles.length === 0)) {
          return {
            valid: false,
            configOp,
            error: 'data.allowedRoles must include at least one role ID or "*" (use enabled=false to disable)',
          }
        }
        if (enabled === undefined && allowedRoles === undefined) {
          return {
            valid: false,
            configOp,
            error: 'set_enabled requires data.enabled (boolean) and/or data.allowedRoles (string[])',
          }
        }
        const beforeObj = {
          name: existing.name,
          enabled: existing.enabled,
          allowedRoles: existing.allowedRoles,
        }
        const afterObj = {
          name: existing.name,
          enabled: enabled ?? existing.enabled,
          allowedRoles: allowedRoles ?? existing.allowedRoles,
        }
        const beforeJson = `${JSON.stringify(beforeObj, null, 2)}\n`
        const afterJson = `${JSON.stringify(afterObj, null, 2)}\n`
        const targetLabel = `host/skills-config.json (${skillName})`
        const diff = buildUnifiedTextDiff(beforeJson, afterJson, targetLabel)
        return {
          valid: true,
          target: 'skill',
          action: 'set_enabled',
          configOp,
          skillName,
          ...(enabled !== undefined ? { enabled } : {}),
          ...(allowedRoles !== undefined ? { allowedRoles } : {}),
          ...(skillCwd ? { cwd: skillCwd } : {}),
          targetLabel,
          diff,
          beforeSha256: sha256Hex(beforeJson),
          ...(summary !== undefined ? { summary } : {}),
        }
      }

      // action === 'upsert'
      if (!cleanData || typeof cleanData.content !== 'string' || !cleanData.content.trim()) {
        return {
          valid: false,
          configOp,
          error: 'Skill upsert requires data.content containing a valid agentskills SKILL.md document',
        }
      }
      if ('trustLevel' in cleanData || 'trusted' in cleanData) {
        return {
          valid: false,
          configOp,
          error:
            'Security policy: config_propose cannot directly sign trusted script execution status; review and pin trust in Settings -> Skills',
        }
      }
      const parsed = parseAgentSkillDocument(cleanData.content, {
        mode: 'strict',
        expectedName: skillName,
      })
      if (!parsed.valid) {
        const errs = parsed.diagnostics
          .filter((d) => d.severity === 'error')
          .map((d) => d.message)
          .join('; ')
        return {
          valid: false,
          configOp,
          error: `Invalid SKILL.md: ${errs}`,
        }
      }
      const allowedRoles = Array.isArray(cleanData.allowedRoles)
        ? normalizeRoleScopeList(
            cleanData.allowedRoles.filter((v): v is string => typeof v === 'string'),
          )
        : undefined
      const beforeText = existing && existing.scope === 'user' ? existing.rawMarkdown : ''
      const targetLabel = `agents/skills/${skillName}/SKILL.md`
      const diff = buildUnifiedTextDiff(beforeText, cleanData.content, targetLabel)
      return {
        valid: true,
        target: 'skill',
        action: 'upsert',
        configOp,
        skillName,
        content: cleanData.content,
        ...(allowedRoles !== undefined ? { allowedRoles } : {}),
        targetLabel,
        diff,
        beforeSha256: sha256Hex(beforeText),
        ...(summary !== undefined ? { summary } : {}),
      }
    }

    // target === 'env'
    const configOp = 'write_env' as const
    if (action !== 'upsert') {
      return {
        valid: false,
        configOp,
        error: 'Environment settings only support action "upsert"',
      }
    }
    const rawData = args.data
    if (!isPlainRecord(rawData)) {
      return {
        valid: false,
        configOp,
        error: 'Updating environment settings requires a "data" object',
      }
    }

    let cleanData: Record<string, unknown>
    try {
      cleanData = sanitizePlainObject(rawData)
    } catch (err) {
      return {
        valid: false,
        configOp,
        error: err instanceof Error ? err.message : String(err),
      }
    }

    if (Object.prototype.hasOwnProperty.call(cleanData, 'terminal')) {
      return {
        valid: false,
        configOp,
        error:
          'Terminal resource isolation limits are host-controlled and cannot be modified via config_propose',
      }
    }

    for (const key of Object.keys(cleanData)) {
      if (!ALLOWED_ENV_PATCH_KEYS.has(key)) {
        return {
          valid: false,
          configOp,
          error: `Unknown env settings field: "${key}"`,
        }
      }
    }
    if (cleanData.direnv !== undefined && isPlainRecord(cleanData.direnv)) {
      for (const key of Object.keys(cleanData.direnv)) {
        if (!ALLOWED_ENV_DIRENV_KEYS.has(key)) {
          return {
            valid: false,
            configOp,
            error: `Unknown env settings direnv field: "${key}"`,
          }
        }
      }
    }

    let patch: MetisUpdateEnvSettingsRequest
    let merged: ReturnType<typeof mergeMetisEnvSettings>
    try {
      patch = parseMetisUpdateEnvSettingsRequest(cleanData)
      if (patch.shell === undefined && patch.direnv?.enabled === undefined) {
        throw new Error('Environment settings update must specify "shell" or "direnv.enabled"')
      }
      const current = this.envSettingsStore.getSettings()
      merged = mergeMetisEnvSettings(current, patch)
    } catch (err) {
      return {
        valid: false,
        configOp,
        error: err instanceof Error ? err.message : String(err),
      }
    }

    const current = this.envSettingsStore.getSettings()
    const beforeJson = `${JSON.stringify(current, null, 2)}\n`
    const afterJson = `${JSON.stringify(merged, null, 2)}\n`
    const targetLabel = 'host/env-settings.json'
    const diff = buildUnifiedTextDiff(beforeJson, afterJson, targetLabel)
    const beforeSha256 = sha256Hex(beforeJson)

    return {
      valid: true,
      target: 'env',
      action: 'upsert',
      configOp,
      patch,
      targetLabel,
      diff,
      beforeSha256,
      ...(summary !== undefined ? { summary } : {}),
    }
  }

  /**
   * Synchronously validate a `config_propose` call and build its unified diff preview
   * before showing a strict confirmation prompt to the user.
   */
  previewPropose(
    args: Record<string, unknown>,
    opts?: { readonly cwd?: string },
  ): MetisConfigProposePreview {
    const plan = this.validateProposal(args, opts)
    if (!plan.valid) {
      return {
        valid: false,
        ...(plan.configOp !== undefined ? { configOp: plan.configOp } : {}),
        error: plan.error,
      }
    }
    this.recordPreviewDigest(computeCanonicalArgsDigest(args), plan.beforeSha256)
    return {
      valid: true,
      configOp: plan.configOp,
      targetLabel: plan.targetLabel,
      diff: plan.diff,
      beforeSha256: plan.beforeSha256,
    }
  }

  /**
   * Read sanitized Metis configuration (`roles`, `role`, `permissions`, or `env`),
   * strictly capped within `<= 8.5 KiB`.
   */
  async readConfig(
    args: Record<string, unknown>,
    ctx?: MetisConfigNativeToolCallContext,
  ): Promise<MetisConfigNativeToolResult> {
    if (!isPlainRecord(args)) {
      return { isError: true, result: { error: 'Arguments must be an object' } }
    }
    if (containsNulByte(args)) {
      return { isError: true, result: { error: 'Arguments must not contain NUL bytes' } }
    }

    const target = optTrimmedStr(args.target)
    if (target === 'roles') {
      const allRoles = this.roleRegistry.listRoles()
      const summaries = allRoles.map((role) => ({
        id: role.id,
        name: role.name,
        description: role.description,
        builtin: BUILTIN_ROLE_BY_ID.has(role.id),
        isDefault: Boolean(role.isDefault),
        source: role.source ?? (BUILTIN_ROLE_BY_ID.has(role.id) ? 'builtin' : 'user'),
        overridesBuiltin: Boolean(role.overridesBuiltin),
        ...(role.overrideMode ? { overrideMode: role.overrideMode } : {}),
        engine: role.runtime?.engineAffinity ?? null,
        model: role.runtime?.preferredModel ?? null,
        effort: role.runtime?.effort ?? null,
        capabilities: [...role.capabilities],
        sandbox: role.permissions.sandbox,
        onAsk: role.permissions.onAsk ?? 'prompt',
        delegation: role.delegation
          ? {
              allow: [...role.delegation.allow],
              ...(role.delegation.maxDepth !== undefined
                ? { maxDepth: role.delegation.maxDepth }
                : {}),
              ...(role.delegation.maxChildren !== undefined
                ? { maxChildren: role.delegation.maxChildren }
                : {}),
              ...(role.delegation.interaction !== undefined
                ? { interaction: role.delegation.interaction }
                : {}),
            }
          : null,
        ...(role.dispatch ? { dispatch: role.dispatch } : {}),
        ruleCount: role.permissions.rules?.length ?? 0,
      }))

      const included: typeof summaries = []
      let truncated = false
      for (const item of summaries) {
        included.push(item)
        const candidate = {
          target: 'roles' as const,
          totalRoles: summaries.length,
          truncated: truncated || included.length < summaries.length,
          roles: included,
        }
        if (jsonBytes(candidate) > this.maxJsonBytes) {
          included.pop()
          truncated = true
          break
        }
      }
      if (included.length < summaries.length) {
        truncated = true
      }

      return {
        result: {
          target: 'roles',
          totalRoles: summaries.length,
          truncated,
          roles: included,
        },
      }
    }

    if (target === 'role') {
      const roleId = optTrimmedStr(args.role_id)
      if (!roleId) {
        return {
          isError: true,
          result: { error: 'Reading a single role requires a non-empty "role_id"' },
        }
      }
      if (!isValidRoleId(roleId)) {
        return {
          isError: true,
          result: { error: `Invalid role_id: ${JSON.stringify(roleId)}` },
        }
      }
      const entry = this.roleRegistry.getRoleMarkdown(roleId)
      if (!entry) {
        return {
          isError: true,
          result: { error: `Role "${roleId}" not found` },
        }
      }

      const builtin = BUILTIN_ROLE_BY_ID.has(entry.role.id)
      const overridesBuiltin = Boolean(entry.role.overridesBuiltin)
      const fullPayload = {
        target: 'role' as const,
        builtin,
        overridesBuiltin,
        role: entry.role,
        markdown: entry.markdown,
        truncated: false,
      }
      if (jsonBytes(fullPayload) <= this.maxJsonBytes) {
        return { result: fullPayload }
      }

      // First try truncating the markdown representation while preserving full role spec.
      const baseWithoutMarkdown = {
        target: 'role' as const,
        builtin,
        overridesBuiltin,
        role: entry.role,
        markdown: '',
        truncated: true,
      }
      const overheadBytes = jsonBytes(baseWithoutMarkdown)
      if (overheadBytes + 64 <= this.maxJsonBytes) {
        const availableForMarkdown = this.maxJsonBytes - overheadBytes - 32
        let md = truncateUtf8ToBytes(entry.markdown, availableForMarkdown)
        let candidate = {
          target: 'role' as const,
          builtin,
          overridesBuiltin,
          role: entry.role,
          markdown: md,
          truncated: true,
        }
        while (md.length > 0 && jsonBytes(candidate) > this.maxJsonBytes) {
          md = truncateUtf8ToBytes(md, Math.floor(Buffer.byteLength(md, 'utf8') * 0.75))
          candidate = { ...candidate, markdown: md }
        }
        return { result: candidate }
      }

      // Fallback when role.prompt itself is very large: omit markdown and truncate prompt.
      const shellRole: MetisRoleSpec = { ...entry.role, prompt: '' }
      const shellPayload = {
        target: 'role' as const,
        builtin,
        overridesBuiltin,
        role: shellRole,
        truncated: true,
      }
      const promptBudget = Math.max(0, this.maxJsonBytes - jsonBytes(shellPayload) - 64)
      let prompt = truncateUtf8ToBytes(entry.role.prompt, promptBudget)
      let finalPayload = {
        target: 'role' as const,
        builtin,
        overridesBuiltin,
        role: { ...entry.role, prompt },
        truncated: true,
      }
      while (prompt.length > 0 && jsonBytes(finalPayload) > this.maxJsonBytes) {
        prompt = truncateUtf8ToBytes(prompt, Math.floor(Buffer.byteLength(prompt, 'utf8') * 0.75))
        finalPayload = {
          target: 'role' as const,
          builtin,
          overridesBuiltin,
          role: { ...entry.role, prompt },
          truncated: true,
        }
      }
      return { result: finalPayload }
    }

    if (target === 'permissions') {
      const baseline = this.roleRegistry.getGlobalBaseline()
      const fullPayload = {
        target: 'permissions' as const,
        baseline,
        totalRules: baseline.rules.length,
        truncated: false,
      }
      if (jsonBytes(fullPayload) <= this.maxJsonBytes) {
        return { result: fullPayload }
      }

      const includedRules: typeof baseline.rules[number][] = []
      for (const rule of baseline.rules) {
        includedRules.push(rule)
        const candidate = {
          target: 'permissions' as const,
          baseline: {
            schemaVersion: baseline.schemaVersion,
            rules: includedRules,
          },
          totalRules: baseline.rules.length,
          truncated: true,
        }
        if (jsonBytes(candidate) > this.maxJsonBytes) {
          includedRules.pop()
          break
        }
      }

      return {
        result: {
          target: 'permissions',
          baseline: {
            schemaVersion: baseline.schemaVersion,
            rules: includedRules,
          },
          totalRules: baseline.rules.length,
          truncated: true,
        },
      }
    }

    if (target === 'env') {
      const cwd = optTrimmedStr(args.cwd) ?? optTrimmedStr(ctx?.cwd)
      const status = sanitizeEnvStatusResponse(await this.projectEnvResolver.getStatus(cwd))
      const payload = {
        target: 'env' as const,
        ...status,
      }
      if (jsonBytes(payload) <= this.maxJsonBytes) {
        return { result: payload }
      }
      const trimmedError = status.direnv.error
        ? truncateUtf8ToBytes(status.direnv.error, 512)
        : undefined
      return {
        result: {
          target: 'env',
          settings: status.settings,
          shell: status.shell,
          direnv: {
            ...status.direnv,
            ...(trimmedError !== undefined ? { error: trimmedError } : {}),
          },
          ...(status.cwd !== undefined ? { cwd: status.cwd } : {}),
          truncated: true,
        },
      }
    }

    if (target === 'skills') {
      if (!this.skillRegistry) {
        return { isError: true, result: { error: 'Skill registry is not configured on this host' } }
      }
      const cwd = optTrimmedStr(args.cwd) ?? optTrimmedStr(ctx?.cwd)
      const listed = this.skillRegistry.listSkills({ cwd, includeDisabled: true })
      const compactSkills = listed.skills.map((s) => ({
        name: s.name,
        scope: s.scope,
        enabled: s.enabled,
        dialect: s.dialect,
        trustStatus: s.trustStatus,
        allowedRoles: s.allowedRoles,
        hasScripts: s.hasScripts,
        description: truncateUtf8ToBytes(s.description, 200),
      }))
      const included: typeof compactSkills = []
      let truncated = false
      for (const item of compactSkills) {
        included.push(item)
        if (jsonBytes({ target: 'skills', skills: included, total: compactSkills.length }) > this.maxJsonBytes) {
          included.pop()
          truncated = true
          break
        }
      }
      return {
        result: {
          target: 'skills',
          skills: included,
          total: compactSkills.length,
          ...(truncated ? { truncated: true } : {}),
        },
      }
    }

    if (target === 'skill') {
      if (!this.skillRegistry) {
        return { isError: true, result: { error: 'Skill registry is not configured on this host' } }
      }
      const skillName = optTrimmedStr(args.skill_name) ?? optTrimmedStr(args.name)
      if (!skillName) {
        return {
          isError: true,
          result: { error: 'Field "skill_name" is required when target="skill"' },
        }
      }
      const cwd = optTrimmedStr(args.cwd) ?? optTrimmedStr(ctx?.cwd)
      const detail = this.skillRegistry.getSkill(skillName, { cwd, includeDisabled: true })
      if (!detail) {
        return { isError: true, result: { error: `Skill "${skillName}" was not found` } }
      }
      const baseResult = {
        target: 'skill' as const,
        name: detail.name,
        scope: detail.scope,
        enabled: detail.enabled,
        dialect: detail.dialect,
        trustStatus: detail.trustStatus,
        trustDrifted: detail.trustDrifted,
        allowedRoles: detail.allowedRoles,
        contentHash: detail.contentHash,
        resources: detail.resources.map((r) => r.relativePath),
        audit: {
          l0Risk: detail.audit.l0Risk,
          finalRisk: detail.audit.finalRisk,
          scriptCount: detail.audit.scripts.length,
          inlineCommandCount: detail.audit.inlineCommands.length,
          hasHooks: detail.audit.hasHooks,
          riskFindingsCount: detail.audit.riskFindings.length,
        },
      }
      const fullPayload = { ...baseResult, rawMarkdown: detail.rawMarkdown }
      if (jsonBytes(fullPayload) <= this.maxJsonBytes) {
        return { result: fullPayload }
      }
      const budget = Math.max(256, this.maxJsonBytes - jsonBytes(baseResult) - 64)
      return {
        result: {
          ...baseResult,
          rawMarkdown: truncateUtf8ToBytes(detail.rawMarkdown, budget),
          truncated: true,
        },
      }
    }

    return {
      isError: true,
      result: {
        error: 'Invalid target: expected one of "roles", "role", "permissions", "env", "skills", "skill"',
      },
    }
  }

  /**
   * Re-validate and persist a proposed configuration mutation, verify optimistic concurrency
   * against any explicit `expectedBeforeSha256` or recent `previewPropose` digest, invoke
   * `onConfigMutated`, and return a compact (`<= 8.5 KiB`) receipt including the unified diff.
   */
  async applyPropose(
    args: Record<string, unknown>,
    options?: ApplyMetisConfigProposeOptions,
  ): Promise<MetisConfigNativeToolResult> {
    const argsDigest = isPlainRecord(args) ? computeCanonicalArgsDigest(args) : undefined
    const plan = this.validateProposal(args, options)
    if (!plan.valid) {
      return {
        isError: true,
        result: {
          error: plan.error,
          ...(plan.configOp !== undefined ? { configOp: plan.configOp } : {}),
        },
      }
    }

    const explicitExpected = optTrimmedStr(options?.expectedBeforeSha256)
    const recordedExpected =
      argsDigest !== undefined ? this.lookupPreviewDigest(argsDigest) : undefined
    const expectedBeforeSha256 = explicitExpected ?? recordedExpected
    if (expectedBeforeSha256 !== undefined && expectedBeforeSha256 !== plan.beforeSha256) {
      return {
        isError: true,
        result: {
          error: 'Configuration changed since approval preview; please re-read and re-propose.',
          configOp: plan.configOp,
        },
      }
    }

    let revertedToBuiltin: boolean | undefined
    try {
      if (plan.target === 'role' && plan.action === 'delete') {
        const deleted = this.roleRegistry.deleteRole(plan.roleId)
        revertedToBuiltin = deleted.revertedToBuiltin
      } else if (plan.target === 'role' && plan.action === 'upsert') {
        if (plan.patch) {
          this.roleRegistry.saveRole({ patch: plan.patch })
        } else {
          this.roleRegistry.saveRole({ spec: plan.spec })
        }
      } else if (plan.target === 'permissions') {
        this.roleRegistry.saveGlobalBaseline(plan.baseline)
      } else if (plan.target === 'skill') {
        if (!this.skillRegistry) {
          throw new Error('Skill registry is not configured on this host')
        }
        if (plan.action === 'delete') {
          this.skillRegistry.deleteUserSkill(plan.skillName, plan.cwd ? { cwd: plan.cwd } : undefined)
        } else if (plan.action === 'set_enabled') {
          if (plan.enabled !== undefined) {
            this.skillRegistry.setSkillEnabled(
              plan.skillName,
              plan.enabled,
              plan.cwd ? { cwd: plan.cwd } : undefined,
            )
          }
          if (plan.allowedRoles !== undefined) {
            this.skillRegistry.setSkillRoleScope(
              plan.skillName,
              plan.allowedRoles,
              plan.cwd ? { cwd: plan.cwd } : undefined,
            )
          }
        } else {
          this.skillRegistry.saveUserSkill({
            name: plan.skillName,
            content: plan.content,
            ...(plan.allowedRoles !== undefined ? { allowedRoles: plan.allowedRoles } : {}),
            ...(plan.cwd ? { cwd: plan.cwd } : {}),
            trustCurrentVersion: false,
          })
        }
      } else {
        this.envSettingsStore.saveSettings(plan.patch)
      }
    } catch (err) {
      return {
        isError: true,
        result: {
          error: err instanceof Error ? err.message : String(err),
          configOp: plan.configOp,
        },
      }
    }

    if (argsDigest !== undefined) {
      this.recentPreviewDigests.delete(argsDigest)
    }

    this.onConfigMutated?.()

    let diff = plan.diff
    let truncated = false
    const buildReceipt = (currentDiff: string, isTruncated: boolean) => ({
      applied: true,
      target: plan.target,
      action: plan.action,
      targetLabel: plan.targetLabel,
      ...(plan.summary !== undefined ? { summary: plan.summary } : {}),
      ...(revertedToBuiltin !== undefined ? { revertedToBuiltin } : {}),
      diff: currentDiff,
      ...(isTruncated ? { truncated: true } : {}),
    })

    let receipt = buildReceipt(diff, truncated)
    if (jsonBytes(receipt) > this.maxJsonBytes) {
      truncated = true
      const baseOverhead = jsonBytes(buildReceipt('', true))
      const diffBudget = Math.max(0, this.maxJsonBytes - baseOverhead - 32)
      diff = truncateUtf8ToBytes(diff, diffBudget)
      receipt = buildReceipt(diff, true)
      while (diff.length > 0 && jsonBytes(receipt) > this.maxJsonBytes) {
        diff = truncateUtf8ToBytes(diff, Math.floor(Buffer.byteLength(diff, 'utf8') * 0.75))
        receipt = buildReceipt(diff, true)
      }
    }

    return { result: receipt }
  }

  /**
   * Dispatch native `config_read` / `config_propose` tool invocations.
   */
  async callTool(
    ctx: MetisConfigNativeToolCallContext,
    tool: MetisConfigToolName,
    args: Record<string, unknown>,
  ): Promise<MetisConfigNativeToolResult> {
    if (tool === 'config_read') {
      return this.readConfig(args, ctx)
    }
    if (tool === 'config_propose') {
      return this.applyPropose(args, ctx.cwd ? { cwd: ctx.cwd } : undefined)
    }
    return {
      isError: true,
      result: { error: `Unsupported config tool: ${String(tool)}` },
    }
  }
}
