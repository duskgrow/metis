import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { assertPathWithinRoot, canonicalizePathWithAncestors } from '../drivers/workspace.ts'
import { isHumanActor } from '../guards/fork-bomb.ts'
import type { WorkKernel } from '../kernel.ts'
import { ALL_MCP_VERBS, type McpVerb, READ_ONLY_MCP_VERBS } from '../ports/index.ts'
import type { WorkDispatcher } from '../scheduler/dispatcher.ts'
import type { DecayingReviewRating } from '../scheduler/frontier.ts'
import {
  ARTIFACT_ENCODINGS,
  ARTIFACT_KINDS,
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
  type WorkId,
  WorkKernelError,
  WORKSPACE_DRIVER_KINDS,
  type WorkspaceDriverKind,
  type WorkStatus,
} from '../types.ts'

export type WorkMcpRole =
  | 'router'
  | 'execute'
  | 'worker'
  | 'ask'
  | 'qa'
  | 'audit'
  | 'auditor'
  | 'hygiene'

export const WORK_MCP_ROLES: readonly WorkMcpRole[] = [
  'router',
  'execute',
  'worker',
  'ask',
  'qa',
  'audit',
  'auditor',
  'hygiene',
]

export const MAX_MCP_TOOLS_LIST_BYTES = 2560
export const DEFAULT_MAX_MCP_MESSAGE_BYTES = 1024 * 1024 // 1 MiB

export interface McpToolDefinition {
  readonly name: McpVerb
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

// Compact 4-verb tool catalog (serialized `{"tools":[...]}` is ~1.5 KiB, well under 2.5 KiB!)
export const WORK_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'work_query',
    description: 'Read work, list, ready frontier, graph, digest, status, or subs.',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['show', 'list', 'ready', 'frontier', 'digest', 'graph', 'status', 'subs'],
        },
        id: { type: 'string' },
        status: { type: 'array', items: { type: 'string' } },
        project: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['op'],
    },
  },
  {
    name: 'work_mutate',
    description:
      'Create/update/transition work, edge, supersede, compost, inherit, artifact, mount, or handback.',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: [
            'create',
            'update',
            'transition',
            'edge',
            'supersede',
            'compost',
            'inherit',
            'artifact',
            'mount',
            'handback',
          ],
        },
        id: { type: 'string' },
        rev: { type: 'integer' },
        data: { type: 'object' },
        override: { type: 'object' },
      },
      required: ['op'],
    },
  },
  {
    name: 'work_recall',
    description: 'Chain-of-recall: search memory, fetch artifact L1/L2/L3, run, or events.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['search', 'artifact', 'events', 'run'] },
        id: { type: 'string' },
        q: { type: 'string' },
        layer: { type: 'string', enum: ['l1', 'l2', 'l3'] },
        afterSeq: { type: 'integer' },
        maxBytes: { type: 'integer' },
        limit: { type: 'integer' },
      },
      required: ['op'],
    },
  },
  {
    name: 'work_signal',
    description: 'Emit structured work signal, blocker, split proposal, or artifact report.',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: [
            'human_action',
            'friction',
            'andon',
            'review_rating',
            'ack_read',
            'stage_ready',
            'needs_input',
            'propose_split',
            'report_blocker',
            'report_artifact',
          ],
        },
        workId: { type: 'string' },
        runId: { type: 'string' },
        summary: { type: 'string' },
        payload: { type: 'object' },
      },
      required: ['op'],
    },
  },
]

export const WORK_MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = WORK_MCP_TOOLS

const WORK_MCP_ROLE_SET: ReadonlySet<string> = new Set<string>(WORK_MCP_ROLES)

export const WRITE_ENABLED_MCP_ROLES: ReadonlySet<WorkMcpRole> = new Set<WorkMcpRole>([
  'router',
  'execute',
  'worker',
])

export function assertValidWorkMcpRole(role: unknown): WorkMcpRole {
  if (typeof role === 'string' && WORK_MCP_ROLE_SET.has(role)) {
    return role as WorkMcpRole
  }
  throw new WorkKernelError(
    'ERR_INVALID_INPUT',
    `Invalid MCP role '${String(role)}'. Allowed: ${WORK_MCP_ROLES.join(', ')}`,
    { role },
  )
}

export function isReadOnlyMcpRole(role: WorkMcpRole): boolean {
  // Explicit write-allowlist: fails CLOSED to read-only for anything outside WRITE_ENABLED_MCP_ROLES!
  return !WRITE_ENABLED_MCP_ROLES.has(role)
}

export function normalizeMcpActor(rawActor: string | undefined, role: WorkMcpRole): string {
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

export function getWorkMcpToolDefinitions(
  role: WorkMcpRole = 'execute',
  allowedVerbs?: readonly McpVerb[],
): readonly McpToolDefinition[] {
  const validatedRole = assertValidWorkMcpRole(role)
  const baseVerbs = isReadOnlyMcpRole(validatedRole) ? READ_ONLY_MCP_VERBS : ALL_MCP_VERBS
  const effectiveVerbs = allowedVerbs
    ? baseVerbs.filter((verb) => allowedVerbs.includes(verb))
    : baseVerbs
  const verbSet = new Set<McpVerb>(effectiveVerbs)
  return WORK_MCP_TOOLS.filter((tool) => verbSet.has(tool.name))
}

export function getWorkMcpToolsByteSize(
  role: WorkMcpRole = 'execute',
  allowedVerbs?: readonly McpVerb[],
): number {
  const tools = getWorkMcpToolDefinitions(role, allowedVerbs)
  return Buffer.byteLength(JSON.stringify({ tools }), 'utf8')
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

export interface WorkMcpServerOptions {
  readonly role?: WorkMcpRole
  readonly allowedVerbs?: readonly McpVerb[]
  readonly boundWorkId?: WorkId
  readonly boundRunId?: RunId | string
  readonly allowedWorkspaceRoots?: readonly string[]
  readonly allowUnrestrictedMount?: boolean
  readonly dispatcher?: WorkDispatcher
  readonly actor?: string
  readonly cwd?: string
}

export interface WorkMcpServer {
  readonly role: WorkMcpRole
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

export function createWorkMcpServer(
  kernel: WorkKernel,
  opts: WorkMcpServerOptions = {},
): WorkMcpServer {
  const role: WorkMcpRole =
    opts.role === undefined ? 'execute' : assertValidWorkMcpRole(opts.role)
  const readOnly = isReadOnlyMcpRole(role)
  const baseVerbs = readOnly ? READ_ONLY_MCP_VERBS : ALL_MCP_VERBS

  // Intersect explicit allowedVerbs with role ceiling so `ask`/read-only can NEVER be escalated
  const allowedVerbList: readonly McpVerb[] = opts.allowedVerbs
    ? baseVerbs.filter((v) => opts.allowedVerbs!.includes(v))
    : [...baseVerbs]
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

  const visibleTools = getWorkMcpToolDefinitions(role, allowedVerbList)

  const listTools = (): { readonly tools: readonly McpToolDefinition[] } => ({
    tools: visibleTools,
  })

  const resolveWorkId = (rawId: unknown): WorkId => {
    const candidate = asOptionalString(rawId) ?? boundWorkId ?? undefined
    if (!candidate) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required work id')
    }
    return candidate as WorkId
  }

  const handleQuery = async (args: Record<string, unknown>): Promise<unknown> => {
    const op = asOptionalString(args.op)
    if (!op) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_query requires string field "op"')
    }
    const limit = asPositiveInt(args.limit, 'limit', 500)

    switch (op) {
      case 'show':
      case 'get': {
        const id = resolveWorkId(args.id)
        const work = kernel.requireWork(id)
        const edges = kernel.listEdges(id)
        const progress = kernel.getParentProgress(id)
        const artifacts = kernel.listArtifacts({ workId: id, limit: limit ?? 20 })
        const runs = kernel.listRuns({ workId: id, limit: 10 })
        const mount = work.workspaceMountId ? kernel.repo.getMount(work.workspaceMountId) : null
        return { work, mount, progress, edges, artifacts, runs }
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
        const id = resolveWorkId(args.id)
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
        const workId = asOptionalString(args.id) as WorkId | undefined
        const subscriptions = kernel.listSubscriptions({ workId, activeOnly: true })
        return { subscriptions }
      }
      default:
        throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown work_query op '${op}'`)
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
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_mutate requires string field "op"')
    }
    const data = asRecord(args.data)
    const override = parseOverride(args.override)
    const expectedRevision = asPositiveInt(args.rev, 'rev')

    switch (op) {
      case 'create': {
        const title = asOptionalString(data.title)
        if (!title) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_mutate(create) requires data.title')
        }
        const status = asEnum<WorkStatus>(data.status, WORK_STATUSES, 'status')
        const cadence = asEnum<WorkCadence>(data.cadence, WORK_CADENCES, 'cadence')
        const autonomy = asEnum<AutonomyLevel>(data.autonomy, AUTONOMY_LEVELS, 'autonomy')
        const acceptance = Array.isArray(data.acceptance)
          ? data.acceptance.filter((a): a is string => typeof a === 'string')
          : undefined
        return kernel.createWork({
          title,
          summary: asOptionalString(data.summary),
          livingSpec: asOptionalString(data.livingSpec ?? data.spec),
          status,
          cadence,
          autonomy,
          projectKey:
            data.projectKey === null
              ? null
              : asOptionalString(data.projectKey ?? data.project),
          parentId: asOptionalString(data.parentId) as WorkId | undefined,
          runId: asOptionalString(data.runId) as RunId | undefined,
          acceptance,
          priorityScore: asFiniteNumber(data.priorityScore, 'data.priorityScore'),
          ttlAt: data.ttlAt === null ? null : asOptionalString(data.ttlAt),
          skipDedup: data.skipDedup === true,
          actor,
          override,
        })
      }
      case 'update': {
        const id = resolveWorkId(args.id ?? data.id)
        const status = asEnum<WorkStatus>(data.status, WORK_STATUSES, 'status')
        const cadence = asEnum<WorkCadence>(data.cadence, WORK_CADENCES, 'cadence')
        const autonomy = asEnum<AutonomyLevel>(data.autonomy, AUTONOMY_LEVELS, 'autonomy')
        const acceptance = Array.isArray(data.acceptance)
          ? data.acceptance.filter((a): a is string => typeof a === 'string')
          : undefined
        const work = kernel.updateWork(id, {
          title: asOptionalString(data.title),
          summary: typeof data.summary === 'string' ? data.summary : undefined,
          livingSpec:
            typeof data.livingSpec === 'string'
              ? data.livingSpec
              : typeof data.spec === 'string'
                ? data.spec
                : undefined,
          status,
          cadence,
          autonomy,
          projectKey:
            data.projectKey === null
              ? null
              : asOptionalString(data.projectKey ?? data.project),
          acceptance,
          priorityScore: asFiniteNumber(data.priorityScore, 'data.priorityScore'),
          ttlAt: data.ttlAt === null ? null : asOptionalString(data.ttlAt),
          expectedRevision,
          actor,
          override,
        })
        return { work }
      }
      case 'transition': {
        const id = resolveWorkId(args.id ?? data.id)
        const nextStatus = asEnum<WorkStatus>(data.status, WORK_STATUSES, 'status')
        if (!nextStatus) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_mutate(transition) requires data.status',
          )
        }
        return kernel.transitionWork(id, nextStatus, {
          reason: asOptionalString(data.reason),
          expectedRevision,
          actor,
          override,
        })
      }
      case 'edge':
      case 'link':
      case 'unlink': {
        const fromId = resolveWorkId(args.id ?? data.fromId)
        const toId = asOptionalString(data.toId) as WorkId | undefined
        const kind = asEnum<EdgeKind>(data.kind, EDGE_KINDS, 'edge kind')
        if (!toId || !kind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_mutate(edge) requires data.toId and data.kind',
          )
        }
        if (op === 'unlink' || data.remove === true) {
          const removed = kernel.removeEdge(fromId, toId, kind, actor)
          return { removed, fromId, kind, toId }
        }
        const source = asEnum<WorkEdgeSource>(data.source, WORK_EDGE_SOURCES, 'edge source')
        const edge = kernel.addEdge({
          fromId,
          toId,
          kind,
          reason: asOptionalString(data.reason),
          source,
          runId: asOptionalString(data.runId) as RunId | undefined,
          actor,
          override,
        })
        return { edge }
      }
      case 'supersede': {
        const oldId = resolveWorkId(args.id ?? data.oldWorkId)
        const newId = asOptionalString(data.newWorkId ?? data.toId) as WorkId | undefined
        if (!newId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_mutate(supersede) requires data.newWorkId',
          )
        }
        return kernel.supersedeWork(oldId, newId, {
          reason: asOptionalString(data.reason),
          actor,
        })
      }
      case 'compost': {
        const id = resolveWorkId(args.id ?? data.workId)
        return kernel.compostWork(id, {
          reason: asOptionalString(data.reason),
          cascade: data.cascade === true,
          actor,
        })
      }
      case 'inherit': {
        const fromId = resolveWorkId(args.id ?? data.fromWorkId)
        const toId = asOptionalString(data.toWorkId ?? data.toId) as WorkId | undefined
        if (!toId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_mutate(inherit) requires data.toWorkId')
        }
        const edgeKind = asEnum<'discovered_from' | 'supersedes'>(
          data.edgeKind,
          INHERIT_EDGES,
          'edgeKind',
        )
        return kernel.inheritHeritage(fromId, toId, {
          edgeKind,
          includeDescendants: data.includeDescendants === true,
          actor,
        })
      }
      case 'artifact': {
        const workId = resolveWorkId(args.id ?? data.workId)
        const kind = asEnum<ArtifactKind>(data.kind, ARTIFACT_KINDS, 'artifact kind')
        const title = asOptionalString(data.title)
        if (!kind || !title) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_mutate(artifact) requires data.kind and data.title',
          )
        }
        const content = typeof data.content === 'string' ? data.content : undefined
        const l1Summary =
          asOptionalString(data.l1Summary ?? data.l1) ??
          (content ? content.slice(0, 160) : title)
        const l2Detail = asRecord(data.l2Detail ?? data.l2)
        const stage = asEnum<WorkStatus>(data.stage, WORK_STATUSES, 'artifact stage')
        const encoding = asEnum<ArtifactEncoding>(
          data.encoding,
          ARTIFACT_ENCODINGS,
          'artifact encoding',
        )
        const artifact = kernel.recordArtifact({
          workId,
          runId: asOptionalString(data.runId) as RunId | undefined,
          kind,
          title,
          content,
          l1Summary,
          l2Detail,
          stage,
          originRoleId: asOptionalString(data.originRoleId),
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
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_recall requires string field "op"')
    }
    const limit = asPositiveInt(args.limit, 'limit', 500)
    const maxBytes = asPositiveInt(args.maxBytes, 'maxBytes', 1_048_576)

    switch (op) {
      case 'search':
      case 'memory': {
        const q = asOptionalString(args.q)
        if (!q) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_recall(search) requires "q"')
        }
        const workId = (asOptionalString(args.id) as WorkId | undefined) ?? boundWorkId ?? undefined
        const hits = await kernel.recall(q, {
          workId,
          limit: limit ?? 10,
        })
        return { query: q, hits }
      }
      case 'artifact': {
        const id = asOptionalString(args.id) as ArtifactId | undefined
        if (!id) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_recall(artifact) requires "id"')
        }
        const layer = asEnum(args.layer, ARTIFACT_RECALL_LAYERS, 'layer') ?? 'l2'
        const artifact = kernel.getArtifact(id)
        if (!artifact) {
          throw new WorkKernelError('ERR_NOT_FOUND', `Artifact not found: ${id}`, { artifactId: id })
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
          const cas = kernel.readArtifactContent(id, { maxBytes: maxBytes ?? 16_384 })
          return { artifact, cas }
        }
        return { artifact }
      }
      case 'events': {
        if (args.id !== undefined) {
          if (
            typeof args.id !== 'string' ||
            (!args.id.startsWith('wrk_') && !args.id.startsWith('run_')) ||
            args.id.length <= 4
          ) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `work_recall(events) "id" must start with 'wrk_' or 'run_' (got '${String(args.id)}')`,
            )
          }
        }
        const rawId = typeof args.id === 'string' ? args.id : undefined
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
        const id = asOptionalString(args.id) as RunId | undefined
        if (!id) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_recall(run) requires "id"')
        }
        const run = kernel.repo.requireRun(id)
        const events = kernel.repo.listEvents({ runId: id, limit: limit ?? 30 })
        return { run, events }
      }
      default:
        throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown work_recall op '${op}'`)
    }
  }

  const handleSignal = async (args: Record<string, unknown>): Promise<unknown> => {
    const op = asOptionalString(args.op ?? args.kind)
    if (!op) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_signal requires string field "op"')
    }
    if (args.workId !== undefined && typeof args.workId !== 'string') {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'work_signal "workId" must be a string')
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
    const summary = asOptionalString(args.summary) ?? ''
    const payload = asRecord(args.payload)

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
      // Structured Work OS v2 readOnly-safe signal ops (allowed for planner/worker/explorer/reviewer without work_mutate!)
      case 'stage_ready': {
        const targetStage = asOptionalString(payload.targetStage ?? payload.stage) ?? null
        const event = kernel.repo.appendEvent({
          workId,
          runId: runId ?? boundRunId,
          actor,
          type: 'signal.stage_ready',
          payload: {
            summary: summary || 'Stage ready signal emitted',
            targetStage,
            ...payload,
          },
        })
        return { event }
      }
      case 'needs_input': {
        const event = kernel.repo.appendEvent({
          workId,
          runId: runId ?? boundRunId,
          actor,
          type: 'signal.needs_input',
          payload: {
            summary: summary || asOptionalString(payload.question) || 'Human input requested',
            ...payload,
          },
        })
        return { event }
      }
      case 'propose_split': {
        const validation =
          workId && kernel.getWork(workId) && Array.isArray(payload.children)
            ? kernel.validateDecompositionProposal({
                parentId: workId,
                actor,
                children: payload.children as readonly {
                  readonly tempId?: string
                  readonly title: string
                }[],
                parentMetrics:
                  payload.parentMetrics && typeof payload.parentMetrics === 'object'
                    ? (payload.parentMetrics as Record<string, unknown>)
                    : undefined,
              })
            : undefined
        const event = kernel.repo.appendEvent({
          workId,
          runId: runId ?? boundRunId,
          actor,
          type: 'signal.propose_split',
          payload: {
            summary: summary || 'Split proposal submitted',
            ...(validation ? { validationValid: validation.valid } : {}),
            ...payload,
          },
        })
        return validation ? { event, validation } : { event }
      }
      case 'report_blocker': {
        const event = kernel.repo.appendEvent({
          workId,
          runId: runId ?? boundRunId,
          actor,
          type: 'signal.report_blocker',
          payload: {
            summary: summary || asOptionalString(payload.reason) || 'Blocker reported',
            blockerWorkId: asOptionalString(payload.blockerWorkId) ?? null,
            kind: asOptionalString(payload.kind) ?? 'external',
            ...payload,
          },
        })
        return { event }
      }
      case 'report_artifact': {
        const event = kernel.repo.appendEvent({
          workId,
          runId: runId ?? boundRunId,
          actor,
          type: 'signal.report_artifact',
          payload: {
            summary: summary || asOptionalString(payload.title) || 'Artifact reported',
            kind: asOptionalString(payload.kind) ?? null,
            title: asOptionalString(payload.title) ?? null,
            path: asOptionalString(payload.path) ?? null,
            verdict: asOptionalString(payload.verdict) ?? null,
            ...payload,
          },
        })
        return { event }
      }
      default:
        throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown work_signal op '${op}'`)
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
