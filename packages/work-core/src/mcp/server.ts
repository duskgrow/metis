import { createHash } from 'node:crypto'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { assertPathWithinRoot, canonicalizePathWithAncestors } from '../drivers/workspace.ts'
import { isHumanActor } from '../guards/fork-bomb.ts'
import type { WorkKernel } from '../kernel.ts'
import type { McpVerb } from '../ports/index.ts'
import { truncateUtf8 } from '../scheduler/context.ts'
import type { WorkDispatcher } from '../scheduler/dispatcher.ts'
import type { DecayingReviewRating } from '../scheduler/frontier.ts'
import {
  ARTIFACT_ENCODINGS,
  ARTIFACT_KINDS,
  type Artifact,
  type ArtifactEncoding,
  type ArtifactId,
  type ArtifactKind,
  AUTONOMY_LEVELS,
  type AutonomyLevel,
  EDGE_KINDS,
  type EdgeKind,
  type ForkGuardCode,
  type GuardOverride,
  type RunId,
  WORK_CADENCES,
  WORK_EDGE_SOURCES,
  WORK_STATUSES,
  type WorkCadence,
  type WorkEdgeSource,
  type WorkExpectedOutput,
  type WorkId,
  WorkKernelError,
  WORKSPACE_DRIVER_KINDS,
  type WorkspaceDriverKind,
  type WorkStatus,
} from '../types.ts'
import {
  assertValidWorkMcpRole,
  getAllowedVerbsForPolicy,
  getWorkMcpToolDefinitions,
  type McpToolDefinition,
  resolveWorkToolPolicy,
  WORK_REVIEW_VERDICTS,
  WORK_SIGNAL_TARGET_STAGES,
  WORK_SIGNAL_V2_OPS,
  type WorkMcpRole,
  type WorkReviewVerdict,
  type WorkSignalTargetStage,
  type WorkSignalV2Op,
  type WorkToolPolicySpec,
  type WorkToolRoleDescriptor,
} from './tools.ts'

export * from './tools.ts'

export const DEFAULT_MAX_MCP_MESSAGE_BYTES = 1024 * 1024 // 1 MiB
const MAX_SHOW_RESPONSE_BYTES = 4096
const MAX_INLINE_ARTIFACT_CONTENT_BYTES = 128 * 1024
const MAX_FILE_ARTIFACT_CONTENT_BYTES = 512 * 1024
const MAX_RECALL_ARTIFACT_BYTES = 65_536
const MAX_ARTIFACT_L2_DETAIL_BYTES = 32 * 1024
const MAX_ARTIFACT_L1_SUMMARY_CHARS = 100
const METIS_SESSION_ARTIFACTS_URI_PREFIX = 'metis://session/artifacts/'

function normalizeLogicalArtifactSlot(raw: string): string {
  let candidate = raw.trim().replace(/^["']+|["']+$/g, '')
  if (candidate.startsWith(METIS_SESSION_ARTIFACTS_URI_PREFIX)) {
    candidate = candidate.slice(METIS_SESSION_ARTIFACTS_URI_PREFIX.length)
    const hashIdx = candidate.indexOf('#')
    if (hashIdx >= 0) {
      candidate = candidate.slice(0, hashIdx)
    }
    if (candidate.includes('%')) {
      try {
        candidate = decodeURIComponent(candidate)
      } catch {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          `Invalid logical artifact slot '${raw}': malformed percent-encoding`,
          { op: 'report_artifact', path: raw },
        )
      }
    }
  }
  const cleaned = candidate
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '')
  if (
    !cleaned ||
    cleaned.length > 240 ||
    /[\x00-\x1f\x7f]/.test(cleaned) ||
    cleaned.startsWith('/') ||
    /^[A-Za-z]:\//.test(cleaned) ||
    cleaned.includes('://')
  ) {
    throw new WorkKernelError(
      'ERR_WORKSPACE_PATH_ESCAPE',
      `Invalid logical artifact slot '${raw}': expected a relative logical slot such as 'specs/<slug>.md'`,
      {
        op: 'report_artifact',
        path: raw,
        hint: 'Pass a relative logical slot such as "specs/<slug>.md" or "reports/<slug>.md" (never an absolute path or .metis/**).',
      },
    )
  }
  const segments = cleaned.split('/')
  if (segments.length === 0 || segments.length > 10) {
    throw new WorkKernelError(
      'ERR_WORKSPACE_PATH_ESCAPE',
      `Invalid logical artifact slot '${raw}': path depth out of bounds`,
      { op: 'report_artifact', path: raw },
    )
  }
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.trim() !== seg) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `Invalid logical artifact slot '${raw}': path traversal or empty segment is forbidden`,
        { op: 'report_artifact', path: raw },
      )
    }
    if (seg.toLowerCase() === '.metis') {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `Forbidden workspace '.metis/**' path in report_artifact: '${raw}'. Use a logical slot such as 'specs/<slug>.md' instead.`,
        {
          op: 'report_artifact',
          path: raw,
          hint: 'Never reference repository .metis/** paths; pass a logical slot like "specs/<slug>.md" with inline content.',
        },
      )
    }
  }
  return segments.join('/')
}

function normalizeArtifactL1Summary(raw: string, maxChars = MAX_ARTIFACT_L1_SUMMARY_CHARS): string {
  const collapsed = raw
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:summary|abstract|tl;?dr|overview|总结|摘要|概述)\s*[:：-]\s*/i, '')
    .trim()
  if (collapsed.length === 0) return ''
  const chars = Array.from(collapsed)
  if (chars.length <= maxChars) return collapsed
  return `${chars.slice(0, Math.max(8, maxChars - 1)).join('').trimEnd()}…`
}

function parseOptionalArtifactL2Detail(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'Artifact field "l2" must be a plain JSON object',
      { op: 'report_artifact' },
    )
  }
  let serialized: string
  try {
    serialized = JSON.stringify(raw)
  } catch (err) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Artifact field "l2" is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
      { op: 'report_artifact' },
    )
  }
  const byteLen = Buffer.byteLength(serialized, 'utf8')
  if (byteLen > MAX_ARTIFACT_L2_DETAIL_BYTES) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Artifact field "l2" (${byteLen} B) exceeds limit (${MAX_ARTIFACT_L2_DETAIL_BYTES} B)`,
      { op: 'report_artifact', maxBytes: MAX_ARTIFACT_L2_DETAIL_BYTES },
    )
  }
  return JSON.parse(serialized) as Record<string, unknown>
}
const WORK_SIGNAL_V2_OP_SET: ReadonlySet<string> = new Set<string>(WORK_SIGNAL_V2_OPS)

export function normalizeMcpActor(
  rawActor: string | undefined,
  role: WorkMcpRole | string,
): string {
  if (rawActor === undefined) {
    return `mcp:${role}`
  }
  if (typeof rawActor !== 'string') {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'MCP actor must be a string')
  }
  const trimmed = rawActor.trim()
  if (trimmed.length === 0 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Invalid MCP actor '${rawActor}': must be a non-empty printable string`,
    )
  }
  const lower = trimmed.toLowerCase()
  if (
    isHumanActor(trimmed) ||
    isHumanActor(lower) ||
    lower === 'user' ||
    lower.startsWith('user:') ||
    lower === 'owner' ||
    lower.startsWith('owner:')
  ) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `MCP actor '${trimmed}' is forbidden: MCP callers cannot impersonate human actors`,
      { actor: trimmed },
    )
  }
  if (lower.startsWith('mcp:')) {
    const suffix = trimmed.slice(4).trim()
    if (suffix.length === 0) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Invalid MCP actor '${trimmed}': missing identifier after 'mcp:'`,
      )
    }
    return `mcp:${suffix}`
  }
  return `mcp:${trimmed}`
}

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null
  readonly method: string
  readonly params?: unknown
}

export interface JsonRpcErrorObject {
  readonly code: number
  readonly message: string
  readonly data?: Readonly<Record<string, unknown>>
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: JsonRpcErrorObject
}

export interface ResolvedArtifactFilePayload {
  readonly content: string
  readonly sourceRef?: string
  readonly mimeType?: string
}

export interface WorkMcpServerOptions {
  readonly role?: WorkMcpRole | string
  readonly policy?: WorkToolPolicySpec | WorkToolRoleDescriptor
  readonly roleId?: string
  readonly sessionId?: string
  readonly allowedVerbs?: readonly McpVerb[]
  readonly boundWorkId?: WorkId
  readonly boundRunId?: RunId | string
  readonly allowedWorkspaceRoots?: readonly string[]
  readonly allowUnrestrictedMount?: boolean
  readonly dispatcher?: WorkDispatcher
  readonly actor?: string
  readonly cwd?: string
  readonly resolveArtifactFile?: (
    relPath: string,
  ) => Promise<ResolvedArtifactFilePayload> | ResolvedArtifactFilePayload
}

export interface WorkMcpServer {
  readonly role: WorkMcpRole | string
  readonly policy: WorkToolPolicySpec
  readonly isReadOnlyRole: boolean
  readonly allowedVerbs: readonly McpVerb[]
  readonly boundWorkId: WorkId | null
  readonly boundRunId: RunId | null
  readonly actor: string
  listTools(): { readonly tools: readonly McpToolDefinition[] }
  callTool(name: string, args: Readonly<Record<string, unknown>>): Promise<unknown>
  handleRequest(raw: unknown): Promise<JsonRpcResponse | null>
  handleRawLine(line: string): Promise<JsonRpcResponse | null>
}

function asRecord(val: unknown): Record<string, unknown> {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>
  }
  return {}
}

function asOptionalString(val: unknown): string | undefined {
  return typeof val === 'string' && val.length > 0 ? val : undefined
}

function asPositiveInt(val: unknown, label: string, max?: number): number | undefined {
  if (val === undefined) return undefined
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `${label} must be a positive integer`)
  }
  return max !== undefined ? Math.min(val, max) : val
}

function asNonNegativeInt(val: unknown, label: string): number | undefined {
  if (val === undefined) return undefined
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `${label} must be a non-negative integer`)
  }
  return val
}

function asFiniteNumber(val: unknown, label: string): number | undefined {
  if (val === undefined) return undefined
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `${label} must be a finite number`)
  }
  return val
}

function isSameOrDescendantPath(ancestorPath: string, candidatePath: string): boolean {
  const canonicalAncestor = canonicalizePathWithAncestors(ancestorPath)
  const canonicalCandidate = canonicalizePathWithAncestors(candidatePath)
  const rel = relative(canonicalAncestor, canonicalCandidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function asEnum<T extends string>(
  val: unknown,
  allowed: readonly T[],
  label: string,
): T | undefined {
  if (val === undefined) return undefined
  if (typeof val === 'string' && (allowed as readonly string[]).includes(val)) {
    return val as T
  }
  throw new WorkKernelError(
    'ERR_INVALID_INPUT',
    `Invalid ${label} '${String(val)}'. Allowed: ${allowed.join(', ')}`,
  )
}

function parseOverride(raw: unknown): GuardOverride | undefined {
  if (raw === undefined || raw === null) return undefined
  const obj = asRecord(raw)
  const reason = typeof obj.reason === 'string' ? obj.reason : ''
  const allowGuards = Array.isArray(obj.allowGuards)
    ? obj.allowGuards.filter((g): g is ForkGuardCode => typeof g === 'string')
    : []
  return { reason, allowGuards }
}

const DECAYING_RATINGS: readonly DecayingReviewRating[] = ['again', 'hard', 'good', 'easy']
const INHERIT_EDGES = ['discovered_from', 'supersedes'] as const
const ARTIFACT_RECALL_LAYERS = ['l1', 'l2', 'l3'] as const

function assertNonTerminalStatusForAgent(status: WorkStatus | undefined, op: string): void {
  if (status === 'done' || status === 'composted' || status === 'superseded') {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Non-human MCP actor cannot set work status to '${status}' in work_mutate(${op}). Transition to 'review' or emit work_signal(op='stage_ready', targetStage='review') so independent review can verify completion.`,
      {
        op,
        status,
        hint: "Use status='review' or call work_signal(op='stage_ready', targetStage='review').",
      },
    )
  }
}

function parseExpectedOutputsInput(raw: unknown): readonly WorkExpectedOutput[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'expectedOutputs must be an array of { title, kind?, path?, verification? } objects',
      { op: 'update_spec', hint: 'Pass expectedOutputs as an array of objects with non-empty title.' },
    )
  }
  const out: WorkExpectedOutput[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = asRecord(raw[i])
    const title = asOptionalString(item.title)
    if (!title) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `expectedOutputs[${i}] requires a non-empty string "title"`,
        { op: 'update_spec', hint: 'Each expectedOutput entry requires a non-empty title.' },
      )
    }
    const kind = asOptionalString(item.kind)
    const path = asOptionalString(item.path)
    const verification = asOptionalString(item.verification)
    out.push({
      title,
      ...(kind ? { kind } : {}),
      ...(path ? { path } : {}),
      ...(verification ? { verification } : {}),
    })
  }
  return out
}

export function createWorkMcpServer(
  kernel: WorkKernel,
  opts: WorkMcpServerOptions = {},
): WorkMcpServer {
  let policy: WorkToolPolicySpec
  let role: WorkMcpRole | string
  if (opts.policy !== undefined) {
    policy = resolveWorkToolPolicy(opts.policy)
    role = opts.role ?? opts.roleId ?? policy.profileId ?? (policy.canMutate ? 'orchestrator' : 'explorer')
  } else {
    const validatedRole: WorkMcpRole =
      opts.role === undefined ? 'execute' : assertValidWorkMcpRole(opts.role)
    role = validatedRole
    policy = resolveWorkToolPolicy(validatedRole)
  }

  const effectiveRoleId = opts.roleId ?? policy.profileId ?? String(role)
  const readOnly = !policy.canMutate

  // Intersect explicit allowedVerbs with policy ceiling so read-only can NEVER be escalated
  const allowedVerbList: readonly McpVerb[] = getAllowedVerbsForPolicy(policy, opts.allowedVerbs)
  const allowedVerbSet = new Set<McpVerb>(allowedVerbList)
  const boundWorkId: WorkId | null = opts.boundWorkId ?? null
  let boundRunId: RunId | null = null
  if (opts.boundRunId !== undefined) {
    if (typeof opts.boundRunId !== 'string' || opts.boundRunId.trim().length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'boundRunId must be a non-empty string')
    }
    boundRunId = opts.boundRunId.trim() as RunId
  }
  const actor = normalizeMcpActor(opts.actor, role)

  const visibleTools = getWorkMcpToolDefinitions(policy, allowedVerbList)

  const listTools = (): { readonly tools: readonly McpToolDefinition[] } => ({
    tools: visibleTools,
  })

  const resolveWorkId = (rawId: unknown, op?: string): WorkId => {
    const candidate = asOptionalString(rawId) ?? boundWorkId ?? undefined
    if (!candidate) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required workId', {
        ...(op ? { op } : {}),
        hint: 'Pass workId (e.g. "wrk_...") or bind this session to a Work item.',
      })
    }
    return candidate as WorkId
  }

  const handleQuery = async (args: Record<string, unknown>): Promise<unknown> => {
    const op = asOptionalString(args.op)
    if (!op) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_query requires string field "op"', {
        hint: 'Pass op: "show" | "list" | "frontier" | "graph".',
      })
    }
    const limit = asPositiveInt(args.limit, 'limit', 500)

    switch (op) {
      case 'show':
      case 'get': {
        const id = resolveWorkId(args.workId ?? args.id, 'show')
        const work = kernel.requireWork(id)
        const allEdges = kernel.listEdges(id)
        const edges = allEdges.slice(0, 12).map((e) => ({
          fromId: e.fromId,
          toId: e.toId,
          kind: e.kind,
          reason: truncateUtf8(e.reason, 80),
        }))
        const progress = kernel.getParentProgress(id)
        const rawArtifacts = kernel.listArtifacts({ workId: id, freshness: 'fresh', limit: 8 })
        const artifacts = rawArtifacts.map((a) => ({
          id: a.id,
          kind: a.kind,
          title: truncateUtf8(a.title, 80),
          freshness: a.freshness,
          stage: a.stage,
          originRoleId: a.originRoleId,
          sourceRef: a.sourceRef,
          l1Summary: truncateUtf8(a.l1Summary, 140),
          createdAt: a.createdAt,
        }))
        const rawRuns = kernel.listRuns({ workId: id, limit: 3 })
        const runs = rawRuns.map((r) => ({
          id: r.id,
          kind: r.kind,
          status: r.status,
          stage: r.stage,
          stopReason: r.stopReason,
          summary: truncateUtf8(r.summary, 120),
          startedAt: r.startedAt,
          endedAt: r.endedAt,
        }))
        const mount = work.workspaceMountId ? kernel.repo.getMount(work.workspaceMountId) : null
        const compactMount = mount
          ? { id: mount.id, driver: mount.driver, rootPath: mount.rootPath }
          : null

        const basePayload = {
          work: {
            id: work.id,
            title: truncateUtf8(work.title, 160),
            summary: truncateUtf8(work.summary, 320),
            livingSpec: truncateUtf8(work.livingSpec, 1_400),
            status: work.status,
            cadence: work.cadence,
            autonomy: work.autonomy,
            projectKey: work.projectKey,
            workspaceMountId: work.workspaceMountId,
            acceptance: work.acceptance.slice(0, 12).map((a) => truncateUtf8(a, 120)),
            expectedOutputs: work.expectedOutputs.slice(0, 8),
            sizingTier: work.sizingTier,
            revision: work.revision,
            updatedAt: work.updatedAt,
          },
          mount: compactMount,
          progress,
          edges,
          artifacts,
          runs,
          ...(allEdges.length > 12 ? { edgesTotal: allEdges.length } : {}),
        }

        const serialized = JSON.stringify(basePayload)
        if (Buffer.byteLength(serialized, 'utf8') < MAX_SHOW_RESPONSE_BYTES) {
          return basePayload
        }

        // Progressively tighten livingSpec & lists so `work_query(show)` stays strictly < 4 KiB
        const recallHint = 'Use work_recall(op="artifact"|"events"|"run") for full bodies.'
        const tight = {
          ...basePayload,
          work: {
            ...basePayload.work,
            summary: truncateUtf8(work.summary, 180),
            livingSpec: truncateUtf8(work.livingSpec, 600),
            acceptance: work.acceptance.slice(0, 6).map((a) => truncateUtf8(a, 80)),
            expectedOutputs: work.expectedOutputs.slice(0, 4),
          },
          edges: edges.slice(0, 6),
          artifacts: artifacts.slice(0, 5).map((a) => ({
            ...a,
            l1Summary: truncateUtf8(a.l1Summary, 80),
          })),
          runs: runs.slice(0, 2),
          truncated: true,
          recallHint,
        }
        if (Buffer.byteLength(JSON.stringify(tight), 'utf8') < MAX_SHOW_RESPONSE_BYTES) {
          return tight
        }
        return {
          work: {
            id: work.id,
            title: truncateUtf8(work.title, 120),
            summary: truncateUtf8(work.summary, 120),
            livingSpec: truncateUtf8(work.livingSpec, 240),
            status: work.status,
            revision: work.revision,
          },
          mount: compactMount,
          progress,
          edges: edges.slice(0, 4),
          artifacts: artifacts.slice(0, 3).map((a) => ({
            id: a.id,
            kind: a.kind,
            title: truncateUtf8(a.title, 60),
            freshness: a.freshness,
            l1Summary: truncateUtf8(a.l1Summary, 60),
          })),
          runs: runs.slice(0, 1),
          truncated: true,
          recallHint,
        }
      }
      case 'list': {
        const rawStatuses = Array.isArray(args.status) ? args.status : undefined
        const statuses = rawStatuses?.map(
          (s) => asEnum<WorkStatus>(s, WORK_STATUSES, 'status')!,
        )
        const works = kernel.listWorks({
          statuses: statuses && statuses.length > 0 ? statuses : undefined,
          projectKey: asOptionalString(args.project),
          limit: limit ?? 50,
        })
        return { works }
      }
      case 'ready':
      case 'frontier': {
        const frontier = kernel.getReadyFrontier({
          projectKey: asOptionalString(args.project),
          limit: limit ?? 20,
        })
        return { frontier }
      }
      case 'digest': {
        return kernel.buildDigest({
          focusProjectKey: asOptionalString(args.project),
          topReadyLimit: limit ?? 10,
        })
      }
      case 'graph': {
        const id = resolveWorkId(args.workId ?? args.id, 'graph')
        const work = kernel.requireWork(id)
        const edges = kernel.listEdges(id)
        const progress = kernel.getParentProgress(id)
        return { work, edges, progress }
      }
      case 'status': {
        const counts = kernel.repo.countWorksByStatus()
        const backpressure = kernel.isReviewBackpressured()
        const activeRuns = kernel.listRuns({ statuses: ['running', 'queued', 'parked'], limit: 20 })
        return {
          schemaVersion: kernel.getSchemaVersion(),
          counts,
          backpressure,
          activeRuns,
          pool: opts.dispatcher?.getPoolStatus() ?? null,
        }
      }
      case 'subs': {
        const workId = asOptionalString(args.workId ?? args.id) as WorkId | undefined
        const subscriptions = kernel.listSubscriptions({ workId, activeOnly: true })
        return { subscriptions }
      }
      default:
        throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown work_query op '${op}'`, {
          op,
          hint: 'Use op: "show" | "list" | "frontier" | "graph".',
        })
    }
  }

  const handleMutate = async (args: Record<string, unknown>): Promise<unknown> => {
    // Defense-in-depth mechanical lock: NEVER mutate ledger in read-only/ask mode!
    if (readOnly || !allowedVerbSet.has('work_mutate')) {
      throw new WorkKernelError(
        'ERR_FORBIDDEN_IN_ASK_MODE',
        `ERR_FORBIDDEN_IN_ASK_MODE: work_mutate is mechanically disabled for role '${role}'`,
        { role, tool: 'work_mutate' },
      )
    }

    const op = asOptionalString(args.op)
    if (!op) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_mutate requires string field "op"', {
        hint: 'Use op: "create" | "update" | "transition" | "edge".',
      })
    }
    const data = asRecord(args.data)
    const override = parseOverride(args.override)
    const expectedRevision = asPositiveInt(args.rev ?? data.rev, 'rev')

    switch (op) {
      case 'create': {
        const title = asOptionalString(args.title ?? data.title)
        if (!title) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_mutate(create) requires title', {
            op: 'create',
            hint: 'Pass top-level string field "title".',
          })
        }
        const status = asEnum<WorkStatus>(args.status ?? data.status, WORK_STATUSES, 'status')
        assertNonTerminalStatusForAgent(status, 'create')
        const cadence = asEnum<WorkCadence>(args.cadence ?? data.cadence, WORK_CADENCES, 'cadence')
        const autonomy = asEnum<AutonomyLevel>(
          args.autonomy ?? data.autonomy,
          AUTONOMY_LEVELS,
          'autonomy',
        )
        const rawAcceptance = args.acceptance ?? data.acceptance
        const acceptance = Array.isArray(rawAcceptance)
          ? rawAcceptance.filter((a): a is string => typeof a === 'string')
          : undefined
        const rawProjectKey =
          args.projectKey !== undefined
            ? args.projectKey
            : args.project !== undefined
              ? args.project
              : data.projectKey !== undefined
                ? data.projectKey
                : data.project
        const rawTtlAt = args.ttlAt !== undefined ? args.ttlAt : data.ttlAt
        return kernel.createWork({
          title,
          summary: asOptionalString(args.summary ?? data.summary),
          livingSpec: asOptionalString(args.livingSpec ?? args.spec ?? data.livingSpec ?? data.spec),
          status,
          cadence,
          autonomy,
          projectKey: rawProjectKey === null ? null : asOptionalString(rawProjectKey),
          parentId: asOptionalString(args.parentId ?? data.parentId) as WorkId | undefined,
          runId: asOptionalString(args.runId ?? data.runId) as RunId | undefined,
          acceptance,
          priorityScore: asFiniteNumber(
            args.priorityScore ?? data.priorityScore,
            'priorityScore',
          ),
          ttlAt: rawTtlAt === null ? null : asOptionalString(rawTtlAt),
          skipDedup: args.skipDedup === true || data.skipDedup === true,
          actor,
          override,
        })
      }
      case 'update': {
        const id = resolveWorkId(args.workId ?? args.id ?? data.workId ?? data.id, 'update')
        const status = asEnum<WorkStatus>(args.status ?? data.status, WORK_STATUSES, 'status')
        assertNonTerminalStatusForAgent(status, 'update')
        const cadence = asEnum<WorkCadence>(args.cadence ?? data.cadence, WORK_CADENCES, 'cadence')
        const autonomy = asEnum<AutonomyLevel>(
          args.autonomy ?? data.autonomy,
          AUTONOMY_LEVELS,
          'autonomy',
        )
        const rawAcceptance = args.acceptance ?? data.acceptance
        const acceptance = Array.isArray(rawAcceptance)
          ? rawAcceptance.filter((a): a is string => typeof a === 'string')
          : undefined
        const expectedOutputs = parseExpectedOutputsInput(
          args.expectedOutputs ?? data.expectedOutputs,
        )
        const rawSummary = args.summary !== undefined ? args.summary : data.summary
        const rawLivingSpec =
          args.livingSpec !== undefined
            ? args.livingSpec
            : args.spec !== undefined
              ? args.spec
              : data.livingSpec !== undefined
                ? data.livingSpec
                : data.spec
        const rawProjectKey =
          args.projectKey !== undefined
            ? args.projectKey
            : args.project !== undefined
              ? args.project
              : data.projectKey !== undefined
                ? data.projectKey
                : data.project
        const rawTtlAt = args.ttlAt !== undefined ? args.ttlAt : data.ttlAt
        const work = kernel.updateWork(id, {
          title: asOptionalString(args.title ?? data.title),
          summary: typeof rawSummary === 'string' ? rawSummary : undefined,
          livingSpec: typeof rawLivingSpec === 'string' ? rawLivingSpec : undefined,
          status,
          cadence,
          autonomy,
          projectKey: rawProjectKey === null ? null : asOptionalString(rawProjectKey),
          acceptance,
          expectedOutputs,
          priorityScore: asFiniteNumber(
            args.priorityScore ?? data.priorityScore,
            'priorityScore',
          ),
          ttlAt: rawTtlAt === null ? null : asOptionalString(rawTtlAt),
          expectedRevision,
          actor,
          override,
        })
        return { work }
      }
      case 'transition': {
        const id = resolveWorkId(args.workId ?? args.id ?? data.workId ?? data.id, 'transition')
        const nextStatus = asEnum<WorkStatus>(args.status ?? data.status, WORK_STATUSES, 'status')
        if (!nextStatus) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_mutate(transition) requires status', {
            op: 'transition',
            hint: 'Pass status: "shaping" | "plan_review" | "ready" | "active" | "blocked" | "review".',
          })
        }
        assertNonTerminalStatusForAgent(nextStatus, 'transition')
        return kernel.transitionWork(id, nextStatus, {
          reason: asOptionalString(args.reason ?? data.reason),
          expectedRevision,
          actor,
          override,
        })
      }
      case 'edge':
      case 'link':
      case 'unlink': {
        const fromId = resolveWorkId(
          args.workId ?? args.id ?? data.fromId ?? data.workId,
          'edge',
        )
        const toId = asOptionalString(args.toWorkId ?? args.toId ?? data.toWorkId ?? data.toId) as
          | WorkId
          | undefined
        const kind = asEnum<EdgeKind>(
          args.edgeKind ?? args.kind ?? data.edgeKind ?? data.kind,
          EDGE_KINDS,
          'edgeKind',
        )
        if (!toId || !kind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_mutate(edge) requires toWorkId and edgeKind',
            {
              op: 'edge',
              hint: `Pass toWorkId ("wrk_...") and edgeKind (${EDGE_KINDS.join(' | ')}).`,
            },
          )
        }
        if (op === 'unlink' || args.remove === true || data.remove === true) {
          const removed = kernel.removeEdge(fromId, toId, kind, actor)
          return { removed, fromId, kind, toId }
        }
        const source = asEnum<WorkEdgeSource>(
          args.source ?? data.source,
          WORK_EDGE_SOURCES,
          'edge source',
        )
        const edge = kernel.addEdge({
          fromId,
          toId,
          kind,
          reason: asOptionalString(args.reason ?? data.reason),
          source,
          runId: asOptionalString(args.runId ?? data.runId) as RunId | undefined,
          actor,
          override,
        })
        return { edge }
      }
      case 'supersede': {
        assertNonTerminalStatusForAgent('superseded', 'supersede')
        const oldId = resolveWorkId(args.workId ?? args.id ?? data.oldWorkId, 'supersede')
        const newId = asOptionalString(
          args.toWorkId ?? data.newWorkId ?? data.toId,
        ) as WorkId | undefined
        if (!newId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_mutate(supersede) requires newWorkId',
          )
        }
        return kernel.supersedeWork(oldId, newId, {
          reason: asOptionalString(args.reason ?? data.reason),
          actor,
        })
      }
      case 'compost': {
        assertNonTerminalStatusForAgent('composted', 'compost')
        const id = resolveWorkId(args.workId ?? args.id ?? data.workId, 'compost')
        return kernel.compostWork(id, {
          reason: asOptionalString(args.reason ?? data.reason),
          cascade: args.cascade === true || data.cascade === true,
          actor,
        })
      }
      case 'inherit': {
        const fromId = resolveWorkId(args.workId ?? args.id ?? data.fromWorkId, 'inherit')
        const toId = asOptionalString(
          args.toWorkId ?? data.toWorkId ?? data.toId,
        ) as WorkId | undefined
        if (!toId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_mutate(inherit) requires toWorkId')
        }
        const edgeKind = asEnum<'discovered_from' | 'supersedes'>(
          args.edgeKind ?? data.edgeKind,
          INHERIT_EDGES,
          'edgeKind',
        )
        return kernel.inheritHeritage(fromId, toId, {
          edgeKind,
          includeDescendants: args.includeDescendants === true || data.includeDescendants === true,
          actor,
        })
      }
      case 'artifact': {
        const workId = resolveWorkId(args.workId ?? args.id ?? data.workId, 'artifact')
        const kind = asEnum<ArtifactKind>(
          args.artifactKind ?? data.kind,
          ARTIFACT_KINDS,
          'artifact kind',
        )
        const title = asOptionalString(args.title ?? data.title)
        if (!kind || !title) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_mutate(artifact) requires kind and title',
          )
        }
        if (kind === 'review' && !policy.canWriteReviewArtifact) {
          throw new WorkKernelError(
            'ERR_FORBIDDEN_IN_ASK_MODE',
            `ERR_FORBIDDEN_IN_ASK_MODE: artifact kind='review' is restricted to independent reviewer/audit roles (denied for '${effectiveRoleId}')`,
            {
              role: effectiveRoleId,
              tool: 'work_mutate',
              op: 'artifact',
              artifactKind: 'review',
              hint: "Only independent reviewer/audit roles may record kind='review' artifacts.",
            },
          )
        }
        const content =
          typeof args.content === 'string'
            ? args.content
            : typeof data.content === 'string'
              ? data.content
              : undefined
        const l1Summary =
          asOptionalString(args.summary ?? data.l1Summary ?? data.l1) ??
          (content ? content.slice(0, 160) : title)
        const l2Detail = parseOptionalArtifactL2Detail(args.l2 ?? data.l2Detail ?? data.l2) ?? {}
        const stage = asEnum<WorkStatus>(data.stage, WORK_STATUSES, 'artifact stage')
        const encoding = asEnum<ArtifactEncoding>(
          data.encoding,
          ARTIFACT_ENCODINGS,
          'artifact encoding',
        )
        const artifact = kernel.recordArtifact({
          workId,
          runId: asOptionalString(args.runId ?? data.runId) as RunId | undefined,
          kind,
          title,
          content,
          l1Summary,
          l2Detail,
          stage,
          originRoleId: effectiveRoleId,
          mimeType: asOptionalString(data.mimeType),
          encoding,
          sourceRef: asOptionalString(data.sourceRef),
          actor,
        })
        return { artifact }
      }
      case 'mount': {
        const workId = resolveWorkId(args.id ?? data.workId)
        if (data.unmount === true) {
          return kernel.unmountWorkspace(workId, { actor })
        }
        const driver = asEnum<WorkspaceDriverKind>(
          data.driver,
          WORKSPACE_DRIVER_KINDS,
          'workspace driver',
        )
        if (!driver) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_mutate(mount) requires data.driver')
        }
        const rawPath = typeof data.rootPath === 'string' ? data.rootPath : ''
        if (driver !== 'null') {
          if (rawPath.length === 0) {
            throw new WorkKernelError('ERR_INVALID_INPUT', 'work_mutate(mount) requires data.rootPath')
          }
          if (rawPath.includes('\0')) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              'work_mutate(mount) rejects NUL bytes in data.rootPath',
            )
          }
        }
        const baseCwd = opts.cwd ?? process.cwd()
        const rootPath = driver === 'null' ? '' : resolve(baseCwd, rawPath)

        if (driver !== 'null') {
          const canonicalTarget = canonicalizePathWithAncestors(rootPath)
          if (dirname(canonicalTarget) === canonicalTarget) {
            throw new WorkKernelError(
              'ERR_WORKSPACE_PATH_ESCAPE',
              `work_mutate(mount) refuses to mount filesystem root "${canonicalTarget}"`,
              { rootPath: canonicalTarget },
            )
          }

          // Always deny mounting the ledger's own dataDir (or any ancestor/descendant of it)
          const ledgerDataDir = kernel.store.dataDir
          if (ledgerDataDir && ledgerDataDir !== ':memory:') {
            if (
              isSameOrDescendantPath(ledgerDataDir, canonicalTarget) ||
              isSameOrDescendantPath(canonicalTarget, ledgerDataDir)
            ) {
              throw new WorkKernelError(
                'ERR_WORKSPACE_PATH_ESCAPE',
                'work_mutate(mount) refuses to mount ledger dataDir or its ancestor/descendant',
                { rootPath: canonicalTarget },
              )
            }
          }

          // Always deny mounting METIS_HOME (or any ancestor/descendant of it) when set
          const envMetisHome = process.env.METIS_HOME?.trim()
          if (envMetisHome && envMetisHome.length > 0 && !envMetisHome.includes('\0')) {
            const resolvedMetisHome = resolve(baseCwd, envMetisHome)
            if (
              isSameOrDescendantPath(resolvedMetisHome, canonicalTarget) ||
              isSameOrDescendantPath(canonicalTarget, resolvedMetisHome)
            ) {
              throw new WorkKernelError(
                'ERR_WORKSPACE_PATH_ESCAPE',
                'work_mutate(mount) refuses to mount METIS_HOME or its ancestor/descendant',
                { rootPath: canonicalTarget },
              )
            }
          }

          if (opts.allowedWorkspaceRoots !== undefined) {
            let withinAllowedRoot = false
            for (const allowedRoot of opts.allowedWorkspaceRoots) {
              if (typeof allowedRoot !== 'string' || allowedRoot.trim().length === 0) continue
              try {
                assertPathWithinRoot(resolve(baseCwd, allowedRoot), rootPath)
                withinAllowedRoot = true
                break
              } catch {
                // Continue checking remaining allowed roots
              }
            }
            if (!withinAllowedRoot) {
              throw new WorkKernelError(
                'ERR_WORKSPACE_PATH_ESCAPE',
                `work_mutate(mount) path "${canonicalTarget}" is outside allowedWorkspaceRoots`,
                { rootPath: canonicalTarget },
              )
            }
          } else if (opts.allowUnrestrictedMount !== true) {
            throw new WorkKernelError(
              'ERR_WORKSPACE_PATH_ESCAPE',
              `work_mutate(mount) for filesystem driver '${driver}' requires configured allowedWorkspaceRoots`,
              { role, driver, rootPath: canonicalTarget },
            )
          }
        }

        return kernel.mountWorkspace(workId, {
          driver,
          rootPath,
          isolated: data.isolated === true,
          actor,
        })
      }
      case 'handback': {
        const runId = asOptionalString(args.id ?? data.runId) as RunId | undefined
        const reason = asOptionalString(data.reason) ?? 'Out-of-scope handback to router'
        const channelId = asOptionalString(data.channelId)
        const threadKey = asOptionalString(data.threadKey)
        const payload = asRecord(data.payload)

        if (opts.dispatcher && runId) {
          return opts.dispatcher.handback(runId, {
            reason,
            payload,
            channelId,
            threadKey,
            actor,
          })
        }

        // Fallback when server is mounted standalone without a live dispatcher
        const run = runId ? kernel.repo.requireRun(runId) : null
        const workId = run?.workId ?? (asOptionalString(data.workId) as WorkId | undefined) ?? boundWorkId
        return kernel.store.transaction(() => {
          let deactivatedSubscriptions = 0
          if (runId) {
            deactivatedSubscriptions += kernel.repo.deactivateSubscriptionsByRun(runId)
          }
          if (channelId && threadKey) {
            if (kernel.repo.deactivateSubscription(channelId, threadKey)) {
              deactivatedSubscriptions += 1
            }
          }
          const event = kernel.repo.appendEvent({
            workId: workId ?? null,
            runId: runId ?? null,
            actor,
            type: 'run.handback',
            payload: {
              runId: runId ?? null,
              workId: workId ?? null,
              reason,
              payload,
              channelId: channelId ?? null,
              threadKey: threadKey ?? null,
              deactivatedSubscriptions,
            },
          })
          return {
            runId: runId ?? null,
            workId: workId ?? null,
            deactivatedSubscriptions,
            eventSeq: event.seq,
          }
        })
      }
      default:
        throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown work_mutate op '${op}'`)
    }
  }

  const handleRecall = async (args: Record<string, unknown>): Promise<unknown> => {
    const op = asOptionalString(args.op ?? args.kind)
    if (!op) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_recall requires string field "op"', {
        hint: 'Pass op: "search" | "artifact" | "events" | "run".',
      })
    }
    const limit = asPositiveInt(args.limit, 'limit', 500)
    const maxBytes = asPositiveInt(args.maxBytes, 'maxBytes', MAX_RECALL_ARTIFACT_BYTES)

    switch (op) {
      case 'search':
      case 'memory': {
        const query = asOptionalString(args.query ?? args.q)
        if (!query) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_recall(search) requires "query"', {
            op: 'search',
            hint: 'Pass non-empty string field "query".',
          })
        }
        const workId =
          (asOptionalString(args.workId ?? args.id) as WorkId | undefined) ??
          boundWorkId ??
          undefined
        const hits = await kernel.recall(query, {
          workId,
          limit: limit ?? 10,
        })
        return { query, hits }
      }
      case 'artifact': {
        const id = asOptionalString(args.targetId ?? args.id) as ArtifactId | undefined
        if (!id) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_recall(artifact) requires "targetId"',
            {
              op: 'artifact',
              hint: 'Pass artifact ID in "targetId" (e.g. "art_...").',
            },
          )
        }
        const layer = asEnum(args.layer, ARTIFACT_RECALL_LAYERS, 'layer') ?? 'l2'
        const artifact = kernel.getArtifact(id)
        if (!artifact) {
          throw new WorkKernelError('ERR_NOT_FOUND', `Artifact not found: ${id}`, {
            artifactId: id,
          })
        }
        if (layer === 'l1') {
          return {
            id: artifact.id,
            workId: artifact.workId,
            kind: artifact.kind,
            title: artifact.title,
            freshness: artifact.freshness,
            l1Summary: artifact.l1Summary,
          }
        }
        if (layer === 'l3') {
          const defaultMaxBytes = artifact.kind === 'spec' ? 32_768 : 16_384
          const offset = asNonNegativeInt(args.offset ?? args.afterSeq, 'offset') ?? 0
          const effectiveMaxBytes = Math.max(4, maxBytes ?? defaultMaxBytes)
          const cas = kernel.readArtifactContent(id, {
            maxBytes: effectiveMaxBytes,
            offset,
          })
          return { artifact, cas }
        }
        return { artifact }
      }
      case 'events': {
        const rawTarget = args.targetId ?? args.workId ?? args.id
        if (rawTarget !== undefined) {
          if (
            typeof rawTarget !== 'string' ||
            (!rawTarget.startsWith('wrk_') && !rawTarget.startsWith('run_')) ||
            rawTarget.length <= 4
          ) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `work_recall(events) targetId/workId must start with 'wrk_' or 'run_' (got '${String(rawTarget)}')`,
              {
                op: 'events',
                hint: 'Pass a workId ("wrk_...") or runId ("run_...") in targetId/workId.',
              },
            )
          }
        }
        const rawId = typeof rawTarget === 'string' ? rawTarget : undefined
        const workId =
          rawId && rawId.startsWith('wrk_')
            ? (rawId as WorkId)
            : !rawId && boundWorkId
              ? boundWorkId
              : undefined
        const runId = rawId && rawId.startsWith('run_') ? (rawId as RunId) : undefined
        const events = kernel.repo.listEvents({
          workId,
          runId,
          afterSeq: asNonNegativeInt(args.afterSeq, 'afterSeq'),
          limit: limit ?? 50,
        })
        return { events }
      }
      case 'run': {
        const id = asOptionalString(args.targetId ?? args.id) as RunId | undefined
        if (!id) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_recall(run) requires "targetId"', {
            op: 'run',
            hint: 'Pass run ID in "targetId" (e.g. "run_...").',
          })
        }
        const run = kernel.repo.requireRun(id)
        const events = kernel.repo.listEvents({ runId: id, limit: limit ?? 30 })
        return { run, events }
      }
      default:
        throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown work_recall op '${op}'`, {
          op,
          hint: 'Use op: "search" | "artifact" | "events" | "run".',
        })
    }
  }

  const handleSignal = async (args: Record<string, unknown>): Promise<unknown> => {
    const op = asOptionalString(args.op ?? args.kind)
    if (!op) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_signal requires string field "op"', {
        hint: `Allowed signal ops: ${policy.signalOps.join(', ')}.`,
      })
    }
    if (args.workId !== undefined && typeof args.workId !== 'string') {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_signal "workId" must be a string', {
        op,
        hint: 'Pass workId as a string (or omit to default to the bound Work item).',
      })
    }
    const requestedWorkId = asOptionalString(args.workId) as WorkId | undefined
    if (boundWorkId && requestedWorkId && requestedWorkId !== boundWorkId) {
      throw new WorkKernelError(
        'ERR_FORBIDDEN_IN_ASK_MODE',
        `ERR_FORBIDDEN_IN_ASK_MODE: work_signal(${op}) for work '${requestedWorkId}' is forbidden for server bound to work '${boundWorkId}'`,
        { role, tool: 'work_signal', op, workId: requestedWorkId, boundWorkId },
      )
    }
    const workId = requestedWorkId ?? boundWorkId ?? null
    if (args.runId !== undefined && typeof args.runId !== 'string') {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_signal "runId" must be a string')
    }
    const runId = (asOptionalString(args.runId) as RunId | undefined) ?? null
    const payload = asRecord(args.payload)
    const summary = asOptionalString(args.summary) ?? asOptionalString(payload.summary) ?? ''

    // Strict "visible === authorized" gate for all V2 signal ops BEFORE writing any event
    if (WORK_SIGNAL_V2_OP_SET.has(op)) {
      if (!policy.canSignal || !policy.signalOps.includes(op as WorkSignalV2Op)) {
        throw new WorkKernelError(
          'ERR_FORBIDDEN_IN_ASK_MODE',
          `ERR_FORBIDDEN_IN_ASK_MODE: work_signal(${op}) is not permitted for role '${effectiveRoleId}'`,
          {
            role: effectiveRoleId,
            tool: 'work_signal',
            op,
            allowedOps: policy.signalOps,
            hint: `Permitted work_signal ops for this role: ${policy.signalOps.join(', ') || '(none)'}.`,
          },
        )
      }
    }

    switch (op) {
      case 'human_action': {
        const event = kernel.repo.appendEvent({
          workId,
          runId,
          actor,
          type: 'signal.human_action',
          payload: { summary, ...payload },
        })
        return { event }
      }
      case 'friction': {
        const event = kernel.repo.appendEvent({
          workId,
          runId,
          actor,
          type: 'friction.recorded',
          payload: {
            category: asOptionalString(payload.category) ?? 'agent_friction',
            reason: summary || asOptionalString(payload.reason) || 'Friction reported',
            ...payload,
          },
        })
        return { event }
      }
      case 'andon': {
        return kernel.store.transaction(() => {
          const event = kernel.repo.appendEvent({
            workId,
            runId,
            actor,
            type: 'andon.raised',
            payload: {
              summary: summary || 'Andon raised',
              severity: asOptionalString(payload.severity) ?? 'high',
              ...payload,
            },
          })
          const outboxItem = kernel.repo.enqueueOutbox({
            eventSeq: event.seq,
            target: 'attention:L3',
            payload: {
              kind: 'andon',
              workId,
              runId,
              summary: summary || 'Andon raised',
              ...payload,
            },
          })
          return { event, outboxItem }
        })
      }
      case 'review_rating': {
        if (readOnly) {
          throw new WorkKernelError(
            'ERR_FORBIDDEN_IN_ASK_MODE',
            `ERR_FORBIDDEN_IN_ASK_MODE: review_rating mutation is forbidden in '${role}' mode`,
            { role, tool: 'work_signal', op: 'review_rating' },
          )
        }
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_signal(review_rating) requires workId')
        }
        const rating = asEnum<DecayingReviewRating>(
          payload.rating ?? args.summary,
          DECAYING_RATINGS,
          'review rating',
        )
        if (!rating) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(review_rating) requires payload.rating (again|hard|good|easy)',
          )
        }
        const work = kernel.recordDecayingReview(workId, { rating, actor })
        return { work, rating }
      }
      case 'ack_read': {
        if (readOnly) {
          throw new WorkKernelError(
            'ERR_FORBIDDEN_IN_ASK_MODE',
            `ERR_FORBIDDEN_IN_ASK_MODE: ack_read mutation is forbidden in '${role}' mode`,
            { role, tool: 'work_signal', op: 'ack_read' },
          )
        }
        const targetRunId = runId ?? boundRunId
        if (!targetRunId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_signal(ack_read) requires runId')
        }
        if (boundRunId && targetRunId !== boundRunId) {
          throw new WorkKernelError(
            'ERR_FORBIDDEN_IN_ASK_MODE',
            `ERR_FORBIDDEN_IN_ASK_MODE: ack_read for run '${targetRunId}' is forbidden for server bound to run '${boundRunId}'`,
            { role, tool: 'work_signal', op: 'ack_read', runId: targetRunId, boundRunId },
          )
        }
        if (boundWorkId) {
          const targetRun = kernel.repo.requireRun(targetRunId)
          if (targetRun.workId !== boundWorkId) {
            throw new WorkKernelError(
              'ERR_FORBIDDEN_IN_ASK_MODE',
              `ERR_FORBIDDEN_IN_ASK_MODE: ack_read for run '${targetRunId}' is forbidden for server bound to work '${boundWorkId}'`,
              {
                role,
                tool: 'work_signal',
                op: 'ack_read',
                runId: targetRunId,
                runWorkId: targetRun.workId,
                boundWorkId,
              },
            )
          }
        }
        const rawCount = payload.count ?? payload.seq ?? payload.inputsRead
        const count = asNonNegativeInt(rawCount, 'payload.count')
        if (count === undefined) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(ack_read) requires non-negative integer payload.count',
          )
        }
        const run = kernel.repo.ackRunInputsRead(targetRunId, count)
        return { run }
      }
      // Structured Work OS v2 flat signal ops (role-policy gated, pre-validated before write)
      case 'stage_ready': {
        const rawTargetStage = args.targetStage ?? payload.targetStage ?? payload.stage
        const parsedTargetStage =
          rawTargetStage !== undefined
            ? asEnum<WorkSignalTargetStage>(
                rawTargetStage,
                WORK_SIGNAL_TARGET_STAGES,
                'targetStage',
              )
            : null
        const effectiveSummary = summary || 'Stage ready signal emitted'
        const rawArtifactIds = args.artifactIds ?? payload.artifactIds
        const artifactIds = Array.isArray(rawArtifactIds)
          ? rawArtifactIds.filter((a): a is string => typeof a === 'string' && a.length > 0)
          : []
        return kernel.store.transaction(() => {
          const work = workId ? kernel.getWork(workId) : null
          const isPlannerOrigin =
            effectiveRoleId === 'planner' ||
            effectiveRoleId === 'plan' ||
            policy.profileId === 'planner'
          const inPlanPhase = work?.status === 'shaping' || work?.status === 'plan_review'
          const targetStage: WorkSignalTargetStage | null =
            inPlanPhase &&
            (isPlannerOrigin ||
              !parsedTargetStage ||
              parsedTargetStage === 'ready' ||
              parsedTargetStage === 'plan_review')
              ? 'plan_review'
              : (parsedTargetStage ?? null)
          const event = kernel.repo.appendEvent({
            workId,
            runId: runId ?? boundRunId,
            actor,
            type: 'signal.stage_ready',
            payload: {
              ...payload,
              summary: effectiveSummary,
              fromStage: work?.status ?? null,
              targetStage,
              originRoleId: effectiveRoleId,
              ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
              ...(artifactIds.length > 0 ? { artifactIds } : {}),
            },
          })
          if (work) {
            kernel.repo.updateWork(work.id, {
              traits: {
                ...work.traits,
                lastStageReady: {
                  fromStage: work.status,
                  targetStage,
                  summary: effectiveSummary,
                  originRoleId: effectiveRoleId,
                  sessionId: opts.sessionId ?? null,
                  artifactIds,
                  emittedAt: event.ts,
                },
              },
            })
          }
          return { event }
        })
      }
      case 'needs_input': {
        const effectiveSummary =
          summary || asOptionalString(args.question ?? payload.question) || ''
        if (!effectiveSummary) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(needs_input) requires a non-empty summary',
            {
              op: 'needs_input',
              hint: 'Provide "summary" describing the question or decision required from the user.',
            },
          )
        }
        const event = kernel.repo.appendEvent({
          workId,
          runId: runId ?? boundRunId,
          actor,
          type: 'signal.needs_input',
          payload: {
            ...payload,
            summary: effectiveSummary,
          },
        })
        return { event }
      }
      case 'propose_split': {
        const rawChildren = args.children ?? payload.children
        if (!workId || !kernel.getWork(workId)) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(propose_split) requires a valid workId',
            {
              op: 'propose_split',
              hint: 'Pass workId (or bind this session to an existing Work item) before proposing a split.',
            },
          )
        }
        if (!Array.isArray(rawChildren) || rawChildren.length === 0) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(propose_split) requires a non-empty "children" array',
            {
              op: 'propose_split',
              hint: 'Pass children: [{ title, boundaryReason, expectedOutputs, dependsOn?, summary? }].',
            },
          )
        }
        const rawParentMetrics = args.parentMetrics ?? payload.parentMetrics
        const validation = kernel.validateDecompositionProposal({
          parentId: workId,
          actor,
          children: rawChildren as readonly {
            readonly tempId?: string
            readonly title: string
          }[],
          parentMetrics:
            rawParentMetrics && typeof rawParentMetrics === 'object'
              ? (rawParentMetrics as Record<string, unknown>)
              : undefined,
        })
        if (!validation.valid) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `work_signal(propose_split) rejected: ${validation.errors.map((e) => e.message).join('; ')}`,
            {
              op: 'propose_split',
              hint: 'Each child needs a concrete deliverable title, valid boundaryReason, expectedOutputs, and acyclic dependsOn.',
              violations: validation.errors,
            },
          )
        }
        const event = kernel.repo.appendEvent({
          workId,
          runId: runId ?? boundRunId,
          actor,
          type: 'signal.propose_split',
          payload: {
            ...payload,
            summary: summary || 'Split proposal submitted',
            children: rawChildren,
            validationValid: validation.valid,
          },
        })
        return { event, validation }
      }
      case 'report_blocker': {
        const effectiveSummary =
          summary || asOptionalString(args.reason ?? payload.reason) || ''
        if (!effectiveSummary) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(report_blocker) requires a non-empty summary',
            {
              op: 'report_blocker',
              hint: 'Pass "summary" describing the external blocker or non-blocking finding.',
            },
          )
        }
        const blockerWorkId =
          asOptionalString(args.blockerWorkId ?? payload.blockerWorkId) ?? null
        if (blockerWorkId && !kernel.getWork(blockerWorkId as WorkId)) {
          throw new WorkKernelError(
            'ERR_NOT_FOUND',
            `work_signal(report_blocker) blockerWorkId not found: ${blockerWorkId}`,
            {
              op: 'report_blocker',
              blockerWorkId,
              hint: 'Verify blockerWorkId via work_query(op="list") or omit it for an external blocker.',
            },
          )
        }
        const nonBlocking = args.nonBlocking === true || payload.nonBlocking === true
        const event = kernel.repo.appendEvent({
          workId,
          runId: runId ?? boundRunId,
          actor,
          type: 'signal.report_blocker',
          payload: {
            ...payload,
            summary: effectiveSummary,
            blockerWorkId,
            nonBlocking,
            kind:
              asOptionalString(args.kind ?? payload.kind) ??
              (nonBlocking ? 'finding' : 'external'),
          },
        })
        return { event }
      }
      case 'report_artifact': {
        const rawArtifactKind =
          args.artifactKind ?? payload.artifactKind ?? args.kind ?? payload.kind
        const artifactKind = asEnum<ArtifactKind>(
          rawArtifactKind,
          ARTIFACT_KINDS,
          'artifactKind',
        )
        if (!artifactKind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(report_artifact) requires "artifactKind"',
            {
              op: 'report_artifact',
              hint: `Pass artifactKind (${policy.artifactKinds.join(' | ')}) and summary.`,
            },
          )
        }
        if (artifactKind === 'review' && !policy.canWriteReviewArtifact) {
          throw new WorkKernelError(
            'ERR_FORBIDDEN_IN_ASK_MODE',
            `ERR_FORBIDDEN_IN_ASK_MODE: artifactKind='review' is restricted to independent reviewer/audit roles (denied for '${effectiveRoleId}')`,
            {
              role: effectiveRoleId,
              op: 'report_artifact',
              artifactKind: 'review',
              hint: "Only independent reviewer/audit roles may submit artifactKind='review'.",
            },
          )
        }
        if (!policy.artifactKinds.includes(artifactKind)) {
          throw new WorkKernelError(
            'ERR_FORBIDDEN_IN_ASK_MODE',
            `ERR_FORBIDDEN_IN_ASK_MODE: artifactKind='${artifactKind}' is not permitted for role '${effectiveRoleId}'`,
            {
              role: effectiveRoleId,
              op: 'report_artifact',
              artifactKind,
              allowedArtifactKinds: policy.artifactKinds,
              hint: `Permitted artifactKind values for this role: ${policy.artifactKinds.join(', ')}.`,
            },
          )
        }

        const rawVerdict = args.verdict ?? payload.verdict
        const verdict =
          rawVerdict !== undefined
            ? asEnum<WorkReviewVerdict>(rawVerdict, WORK_REVIEW_VERDICTS, 'verdict')
            : undefined
        if (artifactKind === 'review' && !verdict) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(report_artifact) with artifactKind="review" requires "verdict"',
            {
              op: 'report_artifact',
              hint: 'Pass verdict: "approved" | "changes_requested" | "ambiguous".',
            },
          )
        }

        const title = asOptionalString(args.title ?? payload.title)
        const relPath = asOptionalString(args.path ?? payload.path)
        let content =
          typeof args.content === 'string'
            ? args.content
            : typeof payload.content === 'string'
              ? payload.content
              : undefined
        let sourceRef = asOptionalString(args.sourceRef ?? payload.sourceRef)
        let mimeType = asOptionalString(args.mimeType ?? payload.mimeType)
        let resolvedFromFile = false

        if (relPath && content === undefined && typeof opts.resolveArtifactFile === 'function') {
          const filePayload = await opts.resolveArtifactFile(relPath)
          content = filePayload.content
          sourceRef = filePayload.sourceRef ?? sourceRef
          mimeType = filePayload.mimeType ?? mimeType
          resolvedFromFile = true
        }

        if (content !== undefined) {
          const maxBytes = resolvedFromFile
            ? MAX_FILE_ARTIFACT_CONTENT_BYTES
            : MAX_INLINE_ARTIFACT_CONTENT_BYTES
          const contentBytes = Buffer.byteLength(content, 'utf8')
          if (contentBytes > maxBytes) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `work_signal(report_artifact) content (${contentBytes} B) exceeds limit (${maxBytes} B)`,
              {
                op: 'report_artifact',
                maxBytes,
                hint: 'Keep inline content <= 128 KiB or reference a workspace file <= 512 KiB via "path".',
              },
            )
          }
        }

        if (!summary && !title && !content && !relPath) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(report_artifact) requires summary, title, path, or content',
            {
              op: 'report_artifact',
              hint: 'Provide at least "summary" (and optionally "title", "path", or "content").',
            },
          )
        }

        const logicalSlot =
          !resolvedFromFile && content !== undefined && relPath !== undefined
            ? normalizeLogicalArtifactSlot(relPath)
            : undefined
        const effectiveRelPath = logicalSlot ?? relPath
        const effectiveTitle =
          title ??
          effectiveRelPath ??
          (summary ? truncateUtf8(summary, 80) : `${artifactKind} artifact`)
        const effectiveSummary = summary || effectiveTitle
        const normalizedL1Summary =
          normalizeArtifactL1Summary(effectiveSummary) || truncateUtf8(effectiveTitle, 100)
        const callerL2Detail = parseOptionalArtifactL2Detail(
          args.l2 ?? args.l2Detail ?? payload.l2 ?? payload.l2Detail,
        )
        const mergedL2Detail: Record<string, unknown> = {
          ...(callerL2Detail ?? {}),
          ...(verdict ? { verdict } : {}),
          ...(logicalSlot
            ? { slot: logicalSlot, relativePath: logicalSlot, path: logicalSlot }
            : relPath
              ? { path: relPath }
              : {}),
          summary: effectiveSummary,
        }
        const casContent = content ?? effectiveSummary

        return kernel.store.transaction(() => {
          let artifact: Artifact | undefined
          let effectiveSourceRef: string | undefined =
            sourceRef ?? (resolvedFromFile && relPath ? `file:${relPath}` : undefined)

          if (workId) {
            kernel.requireWork(workId)
            const contentHash = createHash('sha256').update(casContent, 'utf8').digest('hex')
            if (effectiveSourceRef === undefined && logicalSlot === undefined && relPath) {
              effectiveSourceRef = `file:${relPath}`
            }
            const existing = effectiveSourceRef
              ? kernel.findArtifactBySourceRefAndHash(workId, effectiveSourceRef, contentHash)
              : null
            if (existing) {
              artifact = existing
            } else if (effectiveSourceRef === undefined) {
              const preGeneratedId = kernel.idGen.next('art') as ArtifactId
              effectiveSourceRef = `metis://work/${workId}/artifact/${preGeneratedId}`
              artifact = kernel.recordArtifact({
                id: preGeneratedId,
                workId,
                runId: runId ?? boundRunId ?? undefined,
                kind: artifactKind,
                title: effectiveTitle,
                content: casContent,
                l1Summary: normalizedL1Summary,
                l2Detail: mergedL2Detail,
                originRoleId: effectiveRoleId,
                mimeType: mimeType ?? 'text/markdown',
                sourceRef: effectiveSourceRef,
                actor,
              })
            } else {
              artifact = kernel.recordArtifact({
                workId,
                runId: runId ?? boundRunId ?? undefined,
                kind: artifactKind,
                title: effectiveTitle,
                content: casContent,
                l1Summary: normalizedL1Summary,
                l2Detail: mergedL2Detail,
                originRoleId: effectiveRoleId,
                mimeType: mimeType ?? 'text/markdown',
                sourceRef: effectiveSourceRef,
                actor,
              })
            }
          } else if (effectiveSourceRef === undefined && logicalSlot !== undefined) {
            effectiveSourceRef = `${METIS_SESSION_ARTIFACTS_URI_PREFIX}${logicalSlot}`
          }

          const event = kernel.repo.appendEvent({
            workId,
            runId: runId ?? boundRunId,
            actor,
            type: 'signal.report_artifact',
            payload: {
              ...payload,
              summary: effectiveSummary,
              artifactKind,
              kind: artifactKind,
              artifactId: artifact?.id ?? null,
              title: effectiveTitle,
              path: effectiveRelPath ?? null,
              verdict: verdict ?? null,
              sourceRef: effectiveSourceRef ?? null,
            },
          })

          return artifact ? { event, artifact } : { event }
        })
      }
      case 'update_spec': {
        if (!workId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(update_spec) requires workId',
            {
              op: 'update_spec',
              hint: 'Pass workId (or bind this session to a Work item) before calling update_spec.',
            },
          )
        }
        const currentWork = kernel.getWork(workId)
        if (!currentWork) {
          throw new WorkKernelError('ERR_NOT_FOUND', `Work not found: ${workId}`, {
            op: 'update_spec',
            workId,
          })
        }
        if (
          !policy.canMutate &&
          currentWork.status !== 'shaping' &&
          currentWork.status !== 'plan_review' &&
          currentWork.status !== 'ready'
        ) {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            `work_signal(update_spec) for role '${effectiveRoleId}' is only permitted while work status is 'shaping', 'plan_review', or 'ready' (current: '${currentWork.status}')`,
            {
              op: 'update_spec',
              workId,
              status: currentWork.status,
              hint: "Use work_signal(op='report_artifact', artifactKind='spec', ...) to propose spec revisions after execution starts.",
            },
          )
        }
        if (
          currentWork.traits.specLocked === true ||
          currentWork.traits.specLockedByUser === true
        ) {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            'Living spec is locked by human edits; cannot overwrite via update_spec',
            {
              op: 'update_spec',
              workId,
              specLocked: true,
              hint: "Human locked this spec. Emit work_signal(op='report_artifact', artifactKind='spec', ...) with your proposed revision instead.",
            },
          )
        }

        const rawLivingSpec =
          args.livingSpec !== undefined ? args.livingSpec : payload.livingSpec
        const livingSpec = typeof rawLivingSpec === 'string' ? rawLivingSpec : undefined
        const rawAcceptance =
          args.acceptance !== undefined ? args.acceptance : payload.acceptance
        let acceptance: string[] | undefined
        if (rawAcceptance !== undefined) {
          if (!Array.isArray(rawAcceptance)) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              'work_signal(update_spec) "acceptance" must be an array of non-empty strings',
              { op: 'update_spec', hint: 'Pass acceptance as string[].' },
            )
          }
          acceptance = rawAcceptance
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
        }
        const expectedOutputs = parseExpectedOutputsInput(
          args.expectedOutputs !== undefined ? args.expectedOutputs : payload.expectedOutputs,
        )

        if (
          livingSpec === undefined &&
          acceptance === undefined &&
          expectedOutputs === undefined
        ) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(update_spec) requires at least one of livingSpec, acceptance, or expectedOutputs',
            {
              op: 'update_spec',
              hint: 'Pass livingSpec, acceptance, and/or expectedOutputs to update the shaping spec.',
            },
          )
        }

        const updatedFields: string[] = []
        if (livingSpec !== undefined) updatedFields.push('livingSpec')
        if (acceptance !== undefined) updatedFields.push('acceptance')
        if (expectedOutputs !== undefined) updatedFields.push('expectedOutputs')

        return kernel.store.transaction(() => {
          const work = kernel.updateWork(workId, {
            ...(livingSpec !== undefined ? { livingSpec } : {}),
            ...(acceptance !== undefined ? { acceptance } : {}),
            ...(expectedOutputs !== undefined ? { expectedOutputs } : {}),
            actor,
          })
          const event = kernel.repo.appendEvent({
            workId,
            runId: runId ?? boundRunId,
            actor,
            type: 'signal.update_spec',
            payload: {
              summary: summary || `Updated ${updatedFields.join(', ')}`,
              updatedFields,
              revision: work.revision,
              originRoleId: effectiveRoleId,
            },
          })
          return { work, event }
        })
      }
      default:
        throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown work_signal op '${op}'`, {
          op,
          hint: `Allowed signal ops: ${policy.signalOps.join(', ')}.`,
        })
    }
  }

  const callTool = async (
    name: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<unknown> => {
    if (name === 'work_mutate' && (readOnly || !allowedVerbSet.has('work_mutate'))) {
      throw new WorkKernelError(
        'ERR_FORBIDDEN_IN_ASK_MODE',
        `ERR_FORBIDDEN_IN_ASK_MODE: work_mutate is mechanically forbidden in '${role}' mode`,
        { role, tool: name },
      )
    }

    if (!allowedVerbSet.has(name as McpVerb)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Tool '${name}' is not enabled for role '${role}'`, {
        role,
        tool: name,
      })
    }

    const argMap = asRecord(args)
    switch (name) {
      case 'work_query':
        return handleQuery(argMap)
      case 'work_mutate':
        return handleMutate(argMap)
      case 'work_recall':
        return handleRecall(argMap)
      case 'work_signal':
        return handleSignal(argMap)
      default:
        throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown tool '${name}'`)
    }
  }

  const handleRequest = async (raw: unknown): Promise<JsonRpcResponse | null> => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: 'Invalid Request: expected a JSON-RPC 2.0 object',
          data: { code: 'ERR_MCP_INVALID_REQUEST' },
        },
      }
    }

    const msg = raw as Record<string, unknown>
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined
    const hasValidId =
      !hasId ||
      msg.id === null ||
      typeof msg.id === 'string' ||
      (typeof msg.id === 'number' && Number.isFinite(msg.id))

    if (!hasValidId) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: 'Invalid Request: JSON-RPC "id" must be a string, finite number, or null',
          data: { code: 'ERR_MCP_INVALID_REQUEST' },
        },
      }
    }

    const id: string | number | null = hasId ? (msg.id as string | number | null) : null

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || msg.method.length === 0) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32600,
          message: 'Invalid Request: jsonrpc must be "2.0" and method must be a non-empty string',
          data: { code: 'ERR_MCP_INVALID_REQUEST' },
        },
      }
    }

    const method = msg.method

    // JSON-RPC 2.0 notifications have no `id` and MUST NOT produce a response
    if (!hasId || method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null
    }

    try {
      switch (method) {
        case 'initialize': {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: {
                name: 'metis-work-core',
                version: '0.1.0',
              },
            },
          }
        }
        case 'ping': {
          return { jsonrpc: '2.0', id, result: {} }
        }
        case 'tools/list': {
          return { jsonrpc: '2.0', id, result: listTools() }
        }
        case 'tools/call': {
          const params = asRecord(msg.params)
          const toolName = asOptionalString(params.name)
          if (!toolName) {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32602,
                message: 'Invalid params: tools/call requires string "name"',
                data: { code: 'ERR_INVALID_INPUT' },
              },
            }
          }
          const toolArgs =
            params.arguments === undefined ? {} : asRecord(params.arguments)
          if (
            params.arguments !== undefined &&
            (typeof params.arguments !== 'object' ||
              params.arguments === null ||
              Array.isArray(params.arguments))
          ) {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32602,
                message: 'Invalid params: tools/call "arguments" must be an object',
                data: { code: 'ERR_INVALID_INPUT' },
              },
            }
          }

          const output = await callTool(toolName, toolArgs)
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(output) }],
              structuredContent: output,
              isError: false,
            },
          }
        }
        default: {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32601,
              message: `Method not found: ${method}`,
            },
          }
        }
      }
    } catch (error) {
      if (error instanceof WorkKernelError) {
        if (error.code === 'ERR_FORBIDDEN_IN_ASK_MODE') {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32003,
              message: error.message,
              data: {
                code: error.code,
                ...(error.details ?? {}),
              },
            },
          }
        }
        if (error.code === 'ERR_INVALID_INPUT') {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: error.message,
              data: {
                code: error.code,
                ...(error.details ?? {}),
              },
            },
          }
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: { code: error.code, message: error.message, details: error.details },
                }),
              },
            ],
            isError: true,
          },
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  const handleRawLine = async (line: string): Promise<JsonRpcResponse | null> => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: 'Parse error: malformed JSON',
          data: { code: 'ERR_MCP_INVALID_REQUEST' },
        },
      }
    }
    return handleRequest(parsed)
  }

  return {
    role,
    policy,
    isReadOnlyRole: readOnly,
    allowedVerbs: allowedVerbList,
    boundWorkId,
    boundRunId,
    actor,
    listTools,
    callTool,
    handleRequest,
    handleRawLine,
  }
}

export interface ServeWorkMcpStdioOptions {
  readonly server: WorkMcpServer
  readonly input?: NodeJS.ReadableStream
  readonly output?: NodeJS.WritableStream
  readonly maxMessageBytes?: number
  readonly maxPendingLines?: number
  readonly signal?: AbortSignal
}

const DEFAULT_MAX_MCP_PENDING_LINES = 64

/**
 * Bounded-memory NDJSON JSON-RPC 2.0 stdio transport (MCP stdio spec).
 * - Never writes non-JSON log lines to `output`.
 * - Hard-caps buffered line length at `maxMessageBytes` (default 1 MiB) to prevent memory DoS.
 * - Applies input backpressure when queued lines reach `maxPendingLines` (default 64).
 * - Serializes request execution so responses & SQLite writes never race.
 */
export async function serveWorkMcpStdio(opts: ServeWorkMcpStdioOptions): Promise<void> {
  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout
  const maxMessageBytes =
    typeof opts.maxMessageBytes === 'number' && Number.isFinite(opts.maxMessageBytes)
      ? Math.max(256, Math.trunc(opts.maxMessageBytes))
      : DEFAULT_MAX_MCP_MESSAGE_BYTES
  const maxPendingLines =
    typeof opts.maxPendingLines === 'number' && Number.isFinite(opts.maxPendingLines)
      ? Math.max(1, Math.trunc(opts.maxPendingLines))
      : DEFAULT_MAX_MCP_PENDING_LINES
  const resumeThreshold = Math.max(1, Math.floor(maxPendingLines / 2))

  return new Promise<void>((resolvePromise, rejectPromise) => {
    let accChunks: Buffer[] = []
    let accBytes = 0
    let discardingOversized = false
    let processingQueue: Promise<void> = Promise.resolve()
    let pendingLines = 0
    let pausedForBackpressure = false
    let ended = false
    let finished = false

    const pauseInput = (): void => {
      if (typeof input.pause === 'function') {
        input.pause()
      }
    }

    const resumeInput = (): void => {
      if (typeof input.resume === 'function') {
        input.resume()
      }
    }

    const cleanup = (): void => {
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('close', onClose)
      input.off('error', onError)
      output.off('error', onError)
      opts.signal?.removeEventListener('abort', onAbort)
      pauseInput()
    }

    const settle = (err?: Error): void => {
      if (finished) return
      finished = true
      cleanup()
      if (err) {
        rejectPromise(err)
      } else {
        resolvePromise()
      }
    }

    const writeResponse = (resp: JsonRpcResponse | null): void => {
      if (!resp || finished) return
      try {
        output.write(`${JSON.stringify(resp)}\n`)
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)))
      }
    }

    const enqueueTask = (task: () => Promise<void> | void): void => {
      if (finished) return
      pendingLines += 1
      if (!pausedForBackpressure && pendingLines >= maxPendingLines) {
        pausedForBackpressure = true
        pauseInput()
      }
      processingQueue = processingQueue
        .then(async () => {
          if (finished) return
          try {
            await task()
          } catch (error) {
            settle(error instanceof Error ? error : new Error(String(error)))
          }
        })
        .finally(() => {
          pendingLines = Math.max(0, pendingLines - 1)
          if (!finished && !ended && pausedForBackpressure && pendingLines < resumeThreshold) {
            pausedForBackpressure = false
            resumeInput()
          }
        })
    }

    const enqueueLine = (line: string): void => {
      enqueueTask(async () => {
        const resp = await opts.server.handleRawLine(line)
        writeResponse(resp)
      })
    }

    const enqueueOversizedError = (): void => {
      enqueueTask(() => {
        writeResponse({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message: `ERR_MCP_INVALID_REQUEST: message exceeds maxMessageBytes (${maxMessageBytes})`,
            data: { code: 'ERR_MCP_INVALID_REQUEST', maxMessageBytes },
          },
        })
      })
    }

    const flushAccumulatedLine = (): void => {
      if (accBytes === 0) return
      const buf = accChunks.length === 1 ? accChunks[0]! : Buffer.concat(accChunks, accBytes)
      accChunks = []
      accBytes = 0
      const line = buf.toString('utf8').replace(/\r$/, '')
      if (line.trim().length > 0) {
        enqueueLine(line)
      }
    }

    const onData = (rawChunk: Buffer | string): void => {
      if (finished || ended) return
      const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk
      let offset = 0

      while (offset < chunk.byteLength && !finished) {
        const nlIdx = chunk.indexOf(0x0a, offset) // '\n'

        if (discardingOversized) {
          if (nlIdx === -1) {
            return
          }
          discardingOversized = false
          offset = nlIdx + 1
          continue
        }

        if (nlIdx !== -1) {
          const sliceLen = nlIdx - offset
          if (accBytes + sliceLen > maxMessageBytes) {
            accChunks = []
            accBytes = 0
            enqueueOversizedError()
          } else {
            if (sliceLen > 0) {
              accChunks.push(chunk.subarray(offset, nlIdx))
              accBytes += sliceLen
            }
            flushAccumulatedLine()
          }
          offset = nlIdx + 1
          continue
        }

        // No newline in remaining chunk
        const remLen = chunk.byteLength - offset
        if (accBytes + remLen > maxMessageBytes) {
          accChunks = []
          accBytes = 0
          discardingOversized = true
          enqueueOversizedError()
          return
        }
        accChunks.push(chunk.subarray(offset))
        accBytes += remLen
        return
      }
    }

    const onEnd = (): void => {
      if (ended || finished) return
      ended = true
      if (!discardingOversized && accBytes > 0) {
        flushAccumulatedLine()
      }
      void processingQueue.then(
        () => settle(),
        (err) => settle(err instanceof Error ? err : new Error(String(err))),
      )
    }

    const onClose = (): void => {
      onEnd()
    }

    const onError = (err: Error): void => {
      settle(err)
    }

    const onAbort = (): void => {
      ended = true
      pauseInput()
      void processingQueue.then(
        () => settle(),
        (err) => settle(err instanceof Error ? err : new Error(String(err))),
      )
    }

    if (opts.signal?.aborted) {
      settle()
      return
    }

    opts.signal?.addEventListener('abort', onAbort, { once: true })
    input.on('data', onData)
    input.on('end', onEnd)
    input.on('close', onClose)
    input.on('error', onError)
    output.on('error', onError)
  })
}
