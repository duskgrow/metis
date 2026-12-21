import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  ACTIVE_WORK_STATUSES,
  METIS_WORK_ROUTES,
  WORK_ACTION_TYPES,
  WORK_ARTIFACT_FRESHNESS_VALUES,
  WORK_ARTIFACT_KINDS,
  WORK_ARTIFACT_LAYERS,
  WORK_AUTONOMY_LEVELS,
  WORK_CADENCES,
  WORK_CONFLICT_RESOLUTIONS,
  WORK_DECAYING_REVIEW_RATINGS,
  WORK_EDGE_KINDS,
  WORK_LENS_KINDS,
  WORK_LIFE_CHECKIN_OUTCOMES,
  WORK_MODEL_TIERS,
  WORK_STATUSES,
  WORK_WORKSPACE_DRIVER_KINDS,
  isTerminalWorkStatus,
  parseWorkActionType,
  parseWorkArtifactKind,
  parseWorkArtifactLayer,
  parseWorkAutonomyLevel,
  parseWorkCadence,
  parseWorkConflictResolution,
  parseWorkDecayingReviewRating,
  parseWorkEdgeKind,
  parseWorkLensKind,
  parseWorkLifeCheckInOutcome,
  parseWorkModelTier,
  parseWorkStatus,
  parseWorkWorkspaceDriverKind,
  type HostEnginesListResponse,
  type WorkActionRequest,
  type WorkActionResponse,
  type WorkActionType,
  type WorkArtifactDto,
  type WorkArtifactId,
  type WorkArtifactKind,
  type WorkArtifactLayer,
  type WorkArtifactReadResponse,
  type WorkAskPromoteRequest,
  type WorkAskPromoteResponse,
  type WorkAskQuoteContextDto,
  type WorkAskRequest,
  type WorkAskResponse,
  type WorkAskStatusResponse,
  type WorkCreateRequest,
  type WorkCreateResponse,
  type WorkDetailResponse,
  type WorkDigestResponse,
  type WorkEdgeDto,
  type WorkEdgeKind,
  type WorkEdgeMutateRequest,
  type WorkEdgeMutateResponse,
  type WorkErrorResponse,
  type WorkEventsResponse,
  type WorkEvolveRequest,
  type WorkEvolveResponse,
  type WorkForkGuardCode,
  type WorkFrictionAckDto,
  type WorkGlassBoxCardDto,
  type WorkGraphResponse,
  type WorkGuardOverrideDto,
  type WorkHygieneResponse,
  type WorkId,
  type WorkLensQuery,
  type WorkLensResponse,
  type WorkLifeCheckInRequest,
  type WorkLifeCheckInResponse,
  type WorkListResponse,
  type WorkMemoryHitDto,
  type WorkMountRequest,
  type WorkMountResponse,
  type WorkRealityAnchorDto,
  type WorkRecallResponse,
  type WorkRecordDto,
  type WorkRunId,
  type WorkStatus,
  type WorkUpdateRequest,
  type WorkUpdateResponse,
  type WorkWorkspaceDriverKind,
} from '@metis/protocol'
import {
  WorkDispatcher,
  WorkKernel,
  WorkKernelError,
  assertPathWithinRoot,
  canonicalizePathWithAncestors,
  createWorkDispatcher,
  createWorkKernel,
  type AnchorVerifier,
  type ArtifactId,
  type Clock,
  type EdgeKind,
  type ExecutorEvent,
  type ExecutorMessage,
  type ExecutorPort,
  type ExecutorRunHandle,
  type ExecutorStartRequest,
  type IdGen,
  type IntakeClassifier,
  type RunId,
  type Work,
  type WorkEdge,
  type WorkId as KernelWorkId,
} from '@metis/work-core'
import { HostRuntimeError } from './host-runtime.ts'
import { expandHostCwd } from './host-runtime-env.ts'
import {
  MetisHostExecutorDriver,
  createMetisHostExecutorDriver,
  type MetisHostDshSessionPolicy,
  type MetisHostRuntimeLike,
} from './work-executor-driver.ts'

/** Dedicated 2 MiB JSON request body cap for Metis Work OS HTTP routes. */
export const MAX_WORK_HTTP_BODY_BYTES = 2 * 1024 * 1024

export interface WorkRouteDef {
  readonly path: string
  readonly methods: readonly string[]
}

/** Exact static route table & allowed methods for Metis Work OS. */
export const METIS_WORK_ROUTE_DEFS: readonly WorkRouteDef[] = [
  { path: METIS_WORK_ROUTES.digest, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.items, methods: ['GET', 'POST'] },
  { path: METIS_WORK_ROUTES.item, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.itemUpdate, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.action, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.graph, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.edges, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.artifact, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.events, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.ask, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.askStatus, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.askPromote, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.hygiene, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.mount, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.recall, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.lens, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.checkin, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.evolve, methods: ['POST'] },
]

export interface MetisWorkHostRuntimeLike extends MetisHostRuntimeLike {
  listEngines?(): Promise<HostEnginesListResponse>
}

export interface MetisWorkServiceOptions {
  readonly metisHome: string
  readonly dataDir?: string
  readonly hostRuntime?: MetisWorkHostRuntimeLike
  readonly executor?: ExecutorPort
  readonly resolveAskProvider?: () => Promise<string | null> | string | null
  readonly defaultAskProvider?: string
  readonly onDshSessionPolicy?: (
    sessionId: string,
    policy: MetisHostDshSessionPolicy | null,
  ) => void
  readonly intakeClassifier?: IntakeClassifier
  readonly anchorVerifier?: AnchorVerifier
  readonly clock?: Clock
  readonly idGen?: IdGen
  readonly allowedWorkspaceRoots?: readonly string[]
  readonly cwd?: string
  readonly homeDir?: string
}

export class WorkHttpError extends Error {
  readonly status: number
  readonly code: string
  readonly extra?: Readonly<Record<string, unknown>>

  constructor(
    status: number,
    code: string,
    message: string,
    extra?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'WorkHttpError'
    this.status = status
    this.code = code
    this.extra = extra
  }
}

const MIN_ARTIFACT_READ_BYTES = 1024
const DEFAULT_ARTIFACT_READ_BYTES = 256 * 1024
const MAX_ARTIFACT_READ_BYTES = 1024 * 1024
const MAX_QA_OUTPUT_BYTES_PER_RUN = 256 * 1024
const MAX_QA_RUN_CACHE = 200
const MAX_HERITAGE_ITEM_PREVIEW_BYTES = 8 * 1024
const MAX_ERROR_RECALL_HITS = 8
const MAX_ERROR_RECALL_TITLE_BYTES = 200
const MAX_ERROR_RECALL_SNIPPET_BYTES = 320
const MAX_ERROR_MESSAGE_BYTES = 1024
const DESTRUCTIVE_ACTIONS: ReadonlySet<WorkActionType> = new Set([
  'compost',
  'supersede',
  'resolve_conflict',
])
const CANCELLABLE_RUN_STATUSES = ['queued', 'running', 'paused', 'parked'] as const
const QUOTE_SOURCE_KINDS = new Set(['card', 'artifact', 'diff', 'event'])

interface QaOutputEntry {
  text: string
  truncated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseBoolFlag(raw: string | null): boolean | undefined {
  if (raw === null) return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false
  return undefined
}

function parseClampedInt(
  raw: string | null,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === null || raw.trim().length === 0) return fallback
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid integer parameter: '${raw}'`)
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid positive integer parameter: '${raw}'`)
  }
  return Math.min(max, Math.max(min, parsed))
}

function parseOptionalNonNegIntParam(raw: string | null, label: string): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid non-negative integer for ${label}: '${raw}'`)
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid non-negative integer for ${label}: '${raw}'`)
  }
  return parsed
}

function parseOptionalPositiveIntParam(
  raw: string | null,
  label: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid positive integer for ${label}: '${raw}'`)
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `${label} must be a positive integer (>= 1): '${raw}'`,
    )
  }
  return Math.min(max, Math.max(min, parsed))
}

function parseOptionalPositiveIntField(
  raw: unknown,
  label: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isSafeInteger(raw) || raw < 1) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `${label} must be a finite positive integer (>= 1)`,
    )
  }
  return Math.min(max, Math.max(min, raw))
}

function isSameOrDescendantPath(ancestorPath: string, candidatePath: string): boolean {
  const canonicalAncestor = canonicalizePathWithAncestors(ancestorPath)
  const canonicalCandidate = canonicalizePathWithAncestors(candidatePath)
  const rel = relative(canonicalAncestor, canonicalCandidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function clampUtf8Head(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false }
  }
  let out = ''
  let used = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > maxBytes) break
    out += ch
    used += chBytes
  }
  return { text: out, truncated: true }
}

function parseStringArrayField(raw: unknown, label: string): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `${label} must be an array of strings`)
  }
  return raw.map((item) => item.trim()).filter((item) => item.length > 0)
}

function parseAnchorsField(raw: unknown): readonly WorkRealityAnchorDto[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'anchors must be an array')
  }
  const allowedKinds = new Set([
    'file_sha256',
    'file_exists',
    'work_ref',
    'artifact_ref',
    'git_ref',
    'svn_rev',
    'pr_state',
    'custom',
  ])
  const out: WorkRealityAnchorDto[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.kind !== 'string' || !allowedKinds.has(item.kind)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Invalid reality anchor entry')
    }
    const target = optStr(item.target)
    if (!target) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Reality anchor requires non-empty target')
    }
    const expected = typeof item.expected === 'string' ? item.expected : undefined
    const label = optStr(item.label)
    out.push({
      kind: item.kind as WorkRealityAnchorDto['kind'],
      target,
      ...(expected !== undefined ? { expected } : {}),
      ...(label !== undefined ? { label } : {}),
    })
  }
  return out
}

function parseGuardOverrideField(raw: unknown): WorkGuardOverrideDto | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'override must be an object')
  }
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : ''
  if (!Array.isArray(raw.allowGuards) || raw.allowGuards.some((g) => typeof g !== 'string')) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'override.allowGuards must be an array of strings')
  }
  return {
    reason,
    allowGuards: raw.allowGuards as readonly WorkForkGuardCode[],
  }
}

function parseFrictionAckField(raw: unknown): WorkFrictionAckDto | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'frictionAck must be an object')
  }
  if (typeof raw.confirmed !== 'boolean') {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'frictionAck.confirmed must be a boolean')
  }
  const reason = optStr(raw.reason)
  const checkedItems = parseStringArrayField(raw.checkedItems, 'frictionAck.checkedItems')
  return {
    confirmed: raw.confirmed,
    ...(reason !== undefined ? { reason } : {}),
    ...(checkedItems !== undefined ? { checkedItems } : {}),
  }
}

function parseQuoteContextField(raw: unknown): WorkAskQuoteContextDto | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'quoteContext must be an object')
  }
  const sourceKind = optStr(raw.sourceKind)
  if (!sourceKind || !QUOTE_SOURCE_KINDS.has(sourceKind)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'quoteContext.sourceKind must be one of card | artifact | diff | event',
    )
  }
  const label = optStr(raw.label)
  const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt.trim() : undefined
  const artifactId = optStr(raw.artifactId) as WorkArtifactId | undefined
  const filePath = optStr(raw.filePath)
  return {
    sourceKind: sourceKind as WorkAskQuoteContextDto['sourceKind'],
    ...(label !== undefined ? { label } : {}),
    ...(excerpt !== undefined && excerpt.length > 0 ? { excerpt } : {}),
    ...(artifactId !== undefined ? { artifactId } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
  }
}

// ---------------------------------------------------------------------------
// Safe Deterministic Mermaid DAG Builder (pele-compatible, zero HTML tags)
// ---------------------------------------------------------------------------

function sanitizeMermaidLabel(raw: string, maxChars = 44): string {
  const withoutTags = raw.replace(/<[^>]*>/g, ' ').replace(/[<>]/g, ' ')
  const cleaned = withoutTags
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/["'`[\]{}()|;#\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(cleaned.length > 0 ? cleaned : 'Work')
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

function toMermaidNodeId(workId: string): string {
  const safe = workId.replace(/[^A-Za-z0-9_]/g, '_')
  return `n_${safe}`
}

function formatMermaidEdgeLine(fromNode: string, toNode: string, kind: WorkEdgeKind): string {
  switch (kind) {
    case 'blocks':
      return `  ${fromNode} -->|"blocks"| ${toNode}`
    case 'parent_of':
      return `  ${fromNode} -->|"parent"| ${toNode}`
    case 'contradicts':
      return `  ${fromNode} -.->|"contradicts"| ${toNode}`
    case 'supersedes':
      return `  ${fromNode} -.->|"supersedes"| ${toNode}`
    case 'discovered_from':
      return `  ${fromNode} -.->|"discovered"| ${toNode}`
    case 'relates_to':
      return `  ${fromNode} ---|"relates"| ${toNode}`
  }
}

/**
 * Build a deterministic, XSS-safe Mermaid flowchart definition ready for Desktop
 * `MermaidDiagram` (`pele`). Labels are always double-quoted and contain zero HTML tags.
 */
export function buildWorkMermaidGraph(
  works: readonly WorkRecordDto[],
  edges: readonly WorkEdgeDto[],
  direction: 'LR' | 'TD' = 'LR',
): string {
  const lines: string[] = [`flowchart ${direction}`]
  if (works.length === 0) {
    lines.push('  empty["No work items"]')
    return lines.join('\n')
  }

  const sortedWorks = [...works].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )
  const nodeIdByWorkId = new Map<string, string>()

  for (const work of sortedWorks) {
    const nodeId = toMermaidNodeId(work.id)
    nodeIdByWorkId.set(work.id, nodeId)
    const rawLabel = work.projectKey ? `${work.projectKey} · ${work.title}` : work.title
    const label = sanitizeMermaidLabel(rawLabel, 40)
    lines.push(`  ${nodeId}["${label} · ${work.status}"]`)
  }

  const sortedEdges = [...edges].sort(
    (a, b) =>
      a.fromId.localeCompare(b.fromId) ||
      a.kind.localeCompare(b.kind) ||
      a.toId.localeCompare(b.toId),
  )
  const seenEdges = new Set<string>()
  for (const edge of sortedEdges) {
    const fromNode = nodeIdByWorkId.get(edge.fromId)
    const toNode = nodeIdByWorkId.get(edge.toId)
    if (!fromNode || !toNode) continue
    const key = `${edge.fromId}|${edge.kind}|${edge.toId}`
    if (seenEdges.has(key)) continue
    seenEdges.add(key)
    lines.push(formatMermaidEdgeLine(fromNode, toNode, edge.kind))
  }

  return lines.join('\n')
}

function boundRecallHitsForError(
  hits: readonly WorkMemoryHitDto[],
): readonly WorkMemoryHitDto[] {
  return hits.slice(0, MAX_ERROR_RECALL_HITS).map((hit) => ({
    ...hit,
    title: clampUtf8Head(hit.title, MAX_ERROR_RECALL_TITLE_BYTES).text,
    snippet: clampUtf8Head(hit.snippet, MAX_ERROR_RECALL_SNIPPET_BYTES).text,
  }))
}

function isExecutorUnavailableError(error: unknown): boolean {
  if (error instanceof WorkKernelError) {
    return error.code === 'ERR_EXECUTOR_NOT_FOUND' || error.code === 'ERR_EXECUTOR_FAILED'
  }
  if (error instanceof HostRuntimeError) {
    return (
      error.code === 'RUNTIME_UNAVAILABLE' ||
      error.code === 'ENGINE_NOT_FOUND' ||
      error.code === 'ENGINE_DISABLED' ||
      error.code === 'ENGINE_BUSY' ||
      error.code === 'UNSUPPORTED_OPERATION'
    )
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase()
    return (
      msg.includes('executor') ||
      msg.includes('provider') ||
      msg.includes('unavailable') ||
      msg.includes('not configured') ||
      msg.includes('ondshsessionpolicy') ||
      msg.includes('not connected') ||
      msg.includes('enoent')
    )
  }
  return false
}

function resolveNonDestructiveTargetStatus(
  action: WorkActionType,
  currentStatus: WorkStatus,
  reqToStatus: WorkStatus | undefined,
): WorkStatus | undefined {
  switch (action) {
    case 'approve':
      return (
        reqToStatus ??
        (currentStatus === 'review'
          ? 'done'
          : currentStatus === 'shaping' || currentStatus === 'blocked'
            ? 'ready'
            : currentStatus)
      )
    case 'redirect':
      return (
        reqToStatus ??
        (currentStatus === 'review' || currentStatus === 'active' || currentStatus === 'blocked'
          ? 'ready'
          : currentStatus)
      )
    case 'defer':
      return reqToStatus ?? 'shaping'
    case 'takeover':
      return reqToStatus ?? 'active'
    case 'reopen':
      return reqToStatus ?? 'ready'
    case 'transition':
      return reqToStatus
    default:
      return undefined
  }
}

export function enforceWorkIntentionalFriction(
  workId: WorkId,
  action: WorkActionType,
  card: WorkGlassBoxCardDto,
  req: WorkActionRequest,
  opts?: { readonly forceFriction?: boolean },
): { readonly enforced: boolean; readonly checkedItems: readonly string[] } {
  const isDestructive = DESTRUCTIVE_ACTIONS.has(action)
  const forceFriction = opts?.forceFriction === true
  const matchedCardAction = card.l1.actions.find(
    (a) => a.id === action || (action === 'approve' && a.primary === true),
  )
  const primaryChecklist = card.l1.actions.find((a) => a.primary === true)?.requiresChecklist
  const cardChecklist =
    card.l1.intentionalFriction && matchedCardAction?.requiresChecklist
      ? matchedCardAction.requiresChecklist
      : forceFriction && card.l1.intentionalFriction && primaryChecklist
        ? primaryChecklist
        : []
  const requiresCardChecklist = card.l1.intentionalFriction && cardChecklist.length > 0

  if (!isDestructive && !requiresCardChecklist && !forceFriction) {
    return { enforced: false, checkedItems: [] }
  }

  const providedChecklist =
    req.frictionAck?.checkedItems !== undefined
      ? req.frictionAck.checkedItems
      : req.checkedItems !== undefined
        ? req.checkedItems
        : undefined

  const missingChecklistItems =
    cardChecklist.length > 0
      ? cardChecklist.filter((requiredItem) => {
          if (!providedChecklist) return true
          return !providedChecklist.some((item) => item.trim() === requiredItem.trim())
        })
      : []

  if (req.frictionAck !== undefined && req.frictionAck.confirmed !== true) {
    throw new WorkHttpError(
      400,
      'INTENTIONAL_FRICTION_REQUIRED',
      `Action '${action}' on ${workId} requires explicit intentional friction confirmation`,
      {
        requiresConfirmation: true,
        requiredChecklist:
          cardChecklist.length > 0
            ? cardChecklist
            : [`Confirm irreversible action '${action}' on ${workId}`],
        ...(missingChecklistItems.length > 0 ? { missingChecklistItems } : {}),
      },
    )
  }

  if (isDestructive || forceFriction) {
    const ackConfirmed = req.frictionAck?.confirmed === true
    if (!ackConfirmed) {
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `${isDestructive ? 'Destructive' : 'High-risk'} action '${action}' on ${workId} requires frictionAck.confirmed === true`,
        {
          requiresConfirmation: true,
          requiredChecklist:
            cardChecklist.length > 0
              ? cardChecklist
              : [`Confirm irreversible action '${action}' on ${workId}`],
          ...(missingChecklistItems.length > 0 ? { missingChecklistItems } : {}),
        },
      )
    }

    // Whenever a required checklist exists, ALWAYS verify every item is checked even when confirmed === true.
    if (cardChecklist.length > 0 && missingChecklistItems.length > 0) {
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `Incomplete intentional friction checklist for '${action}' on ${workId}`,
        {
          requiresConfirmation: true,
          requiredChecklist: cardChecklist,
          missingChecklistItems,
        },
      )
    }

    return { enforced: true, checkedItems: providedChecklist ?? [] }
  }

  // Non-destructive action on an intentionalFriction card (e.g. `approve` on high-risk card)
  if (missingChecklistItems.length > 0) {
    throw new WorkHttpError(
      400,
      'INTENTIONAL_FRICTION_REQUIRED',
      `High-risk irreversible action '${action}' on ${workId} requires confirming every checklist item`,
      {
        requiresConfirmation: true,
        requiredChecklist: cardChecklist,
        missingChecklistItems,
      },
    )
  }

  return { enforced: true, checkedItems: providedChecklist ?? [] }
}

// ---------------------------------------------------------------------------
// Q&A Output Capturing Executor Wrapper
// ---------------------------------------------------------------------------

function createCapturingExecutorProxy(
  inner: ExecutorPort,
  onOutput: (runId: RunId, text: string) => void,
  onComplete: (runId: RunId, summary: string) => void,
): ExecutorPort {
  return {
    id: inner.id,
    capabilities: inner.capabilities,
    start(req: ExecutorStartRequest): Promise<ExecutorRunHandle> {
      return inner.start({
        ...req,
        onEvent: async (event: ExecutorEvent) => {
          if (event.type === 'output' && event.text.length > 0) {
            onOutput(event.runId, event.text)
          } else if (event.type === 'completed' && event.summary.length > 0) {
            onComplete(event.runId, event.summary)
          }
          await req.onEvent(event)
        },
      })
    },
    deliver(handle: ExecutorRunHandle, msg: ExecutorMessage): Promise<void> {
      return inner.deliver(handle, msg)
    },
    stop(
      handle: ExecutorRunHandle,
      reason: 'completed' | 'rotate' | 'park' | 'abort',
    ): Promise<void> {
      return inner.stop(handle, reason)
    },
  }
}

// ---------------------------------------------------------------------------
// Lazy Work Service (opens SQLite only on first Work request)
// ---------------------------------------------------------------------------

export class MetisWorkService {
  private readonly options: MetisWorkServiceOptions
  private readonly metisHome: string
  private readonly dataDir: string
  private readonly cwd: string

  private kernel: WorkKernel | null = null
  private dispatcher: WorkDispatcher | null = null
  private hostExecutorDriver: MetisHostExecutorDriver | null = null
  private activeAskProvider: string | null = null
  private readonly qaOutputByRunId = new Map<string, QaOutputEntry>()
  private readonly trackedActiveRunIds = new Set<RunId>()
  private disposed = false

  constructor(options: MetisWorkServiceOptions) {
    this.options = options
    this.metisHome = options.metisHome
    this.dataDir = options.dataDir ?? join(options.metisHome, 'work')
    this.cwd = options.cwd ?? process.cwd()
  }

  /** Returns true only after the SQLite ledger has been lazily opened. */
  isOpen(): boolean {
    return this.kernel !== null
  }

  private recordQaOutput(runId: RunId, chunk: string): void {
    const existing = this.qaOutputByRunId.get(runId)
    const currentText = existing?.text ?? ''
    if (existing?.truncated) return
    const next = clampUtf8Head(currentText + chunk, MAX_QA_OUTPUT_BYTES_PER_RUN)
    this.qaOutputByRunId.set(runId, { text: next.text, truncated: next.truncated })
    this.trimQaOutputCache()
  }

  private recordQaCompletion(runId: RunId, summary: string): void {
    this.trackedActiveRunIds.delete(runId)
    const next = clampUtf8Head(summary, MAX_QA_OUTPUT_BYTES_PER_RUN)
    this.qaOutputByRunId.set(runId, { text: next.text, truncated: next.truncated })
    this.trimQaOutputCache()
  }

  private trimQaOutputCache(): void {
    while (this.qaOutputByRunId.size > MAX_QA_RUN_CACHE) {
      const oldestKey = this.qaOutputByRunId.keys().next().value
      if (oldestKey === undefined) break
      this.qaOutputByRunId.delete(oldestKey)
    }
  }

  private ensureOpen(): { readonly kernel: WorkKernel; readonly dispatcher: WorkDispatcher } {
    if (this.disposed) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'MetisWorkService has been disposed')
    }
    if (this.kernel && this.dispatcher) {
      return { kernel: this.kernel, dispatcher: this.dispatcher }
    }

    const kernel = createWorkKernel({
      dataDir: this.dataDir,
      clock: this.options.clock,
      idGen: this.options.idGen,
      classifier: this.options.intakeClassifier,
      anchorVerifier: this.options.anchorVerifier,
    })

    const executors: ExecutorPort[] = []
    let defaultExecutorId: string | undefined

    if (this.options.executor) {
      const wrapped = createCapturingExecutorProxy(
        this.options.executor,
        (runId, chunk) => this.recordQaOutput(runId, chunk),
        (runId, summary) => this.recordQaCompletion(runId, summary),
      )
      executors.push(wrapped)
      defaultExecutorId = wrapped.id
    }

    const dispatcher = createWorkDispatcher({
      kernel,
      executors,
      defaultExecutorId,
    })

    this.kernel = kernel
    this.dispatcher = dispatcher
    return { kernel, dispatcher }
  }

  private async resolveAskExecutor(
    dispatcher: WorkDispatcher,
    requestedExecutorId?: string,
  ): Promise<string | null> {
    if (this.options.executor) {
      return requestedExecutorId ?? this.options.executor.id
    }

    if (!this.options.hostRuntime) {
      return null
    }

    let provider: string | null = null
    if (this.options.resolveAskProvider) {
      provider = await this.options.resolveAskProvider()
    } else if (typeof this.options.hostRuntime.listEngines === 'function') {
      try {
        const listed = await this.options.hostRuntime.listEngines()
        const engines = listed.engines ?? []
        const acpEngine = engines.find(
          (engine) => engine.available && engine.protocol === 'acp',
        )
        if (acpEngine) {
          provider = acpEngine.engineId.startsWith('acp:')
            ? acpEngine.engineId
            : `acp:${acpEngine.engineId}`
        } else if (this.options.onDshSessionPolicy) {
          const dshEngine = engines.find(
            (engine) => engine.available && engine.protocol === 'dsh',
          )
          if (dshEngine) {
            provider = 'dsh'
          }
        }
      } catch {
        provider = null
      }
    } else if (this.options.defaultAskProvider) {
      provider = this.options.defaultAskProvider
    } else if (this.options.onDshSessionPolicy) {
      provider = 'dsh'
    }

    if (!provider) {
      return null
    }

    // Read-only runs on DSH fail closed unless a per-session policy hook is configured.
    if (!provider.startsWith('acp:') && !this.options.onDshSessionPolicy) {
      return null
    }

    this.activeAskProvider = provider
    if (!this.hostExecutorDriver) {
      this.hostExecutorDriver = createMetisHostExecutorDriver({
        id: 'metis-host',
        hostRuntime: this.options.hostRuntime,
        metisHome: this.metisHome,
        resolveTarget: () => ({
          provider: this.activeAskProvider ?? provider,
        }),
        ...(this.options.onDshSessionPolicy
          ? { onDshSessionPolicy: this.options.onDshSessionPolicy }
          : {}),
      })
      const wrapped = createCapturingExecutorProxy(
        this.hostExecutorDriver,
        (runId, chunk) => this.recordQaOutput(runId, chunk),
        (runId, summary) => this.recordQaCompletion(runId, summary),
      )
      dispatcher.registerExecutor(wrapped)
    }

    return requestedExecutorId ?? this.hostExecutorDriver.id
  }

  /** Cleanly stop active runs, release background pumps, and close SQLite. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true

    const dispatcher = this.dispatcher
    const runIds = [...this.trackedActiveRunIds]
    this.trackedActiveRunIds.clear()

    if (dispatcher) {
      for (const runId of runIds) {
        await dispatcher.stopRun(runId, 'abort').catch(() => {})
      }
    }

    this.hostExecutorDriver?.dispose()
    this.hostExecutorDriver = null
    this.activeAskProvider = null

    if (this.kernel) {
      try {
        this.kernel.close()
      } catch {
        // Ignore duplicate close errors during shutdown.
      }
    }

    this.kernel = null
    this.dispatcher = null
    this.qaOutputByRunId.clear()
  }

  // -------------------------------------------------------------------------
  // Endpoint Implementations
  // -------------------------------------------------------------------------

  getDigest(opts: { readonly projectKey?: string; readonly limit?: number } = {}): WorkDigestResponse {
    const { kernel, dispatcher } = this.ensureOpen()
    const digest = kernel.buildDigest({
      focusProjectKey: opts.projectKey,
      topReadyLimit: opts.limit ?? 10,
    })
    const activeRuns = kernel.listRuns({
      statuses: ['queued', 'running', 'paused', 'parked'],
      limit: 30,
    })
    return {
      ok: true,
      supported: true,
      generatedAt: digest.generatedAt,
      attentionLevel: digest.attentionLevel,
      backpressure: digest.backpressure,
      counts: digest.counts,
      topReady: digest.topReady,
      pendingReviewCards: digest.pendingReviewCards,
      conflictCards: digest.conflictCards,
      staleWorkIds: digest.staleWorkIds,
      activeRuns,
      pool: dispatcher.getPoolStatus(),
      schemaVersion: kernel.getSchemaVersion(),
    }
  }

  listItems(opts: {
    readonly statuses?: readonly WorkStatus[]
    readonly projectKey?: string
    readonly cadence?: WorkRecordDto['cadence']
    readonly lens?: string
    readonly stale?: boolean
    readonly q?: string
    readonly limit?: number
    readonly includeCards?: boolean
  } = {}): WorkListResponse {
    const { kernel } = this.ensureOpen()
    const limit = opts.limit ?? 100
    const includeCards = opts.includeCards !== false

    let works: Work[]
    if (opts.q && opts.q.trim().length > 0) {
      const hits = kernel.searchWorks(opts.q, {
        filterProjectKey: opts.projectKey,
        projectKey: opts.projectKey,
        limit: Math.max(limit * 2, 100),
      })
      works = hits.map((hit) => hit.work)
      if (opts.statuses && opts.statuses.length > 0) {
        const statusSet = new Set(opts.statuses)
        works = works.filter((w) => statusSet.has(w.status))
      }
      if (opts.cadence !== undefined) {
        works = works.filter((w) => w.cadence === opts.cadence)
      }
    } else {
      works = kernel.listWorks({
        statuses: opts.statuses && opts.statuses.length > 0 ? opts.statuses : undefined,
        projectKey: opts.projectKey,
        cadence: opts.cadence,
        limit: opts.lens !== undefined || opts.stale !== undefined ? 500 : limit,
      })
    }

    if (opts.lens !== undefined) {
      const normalizedLens = opts.lens.trim().toLowerCase()
      works = works.filter((w) => {
        const traitLens =
          typeof w.traits.lens === 'string'
            ? w.traits.lens.trim().toLowerCase()
            : typeof w.traits.domain === 'string'
              ? w.traits.domain.trim().toLowerCase()
              : undefined
        return traitLens === normalizedLens
      })
    }

    if (opts.stale !== undefined) {
      works = works.filter((w) => (w.traits.stale === true) === opts.stale)
    }

    const total = works.length
    const sliced = works.slice(0, limit)

    const cardsByWorkId: Record<string, WorkGlassBoxCardDto> = {}
    if (includeCards) {
      for (const work of sliced) {
        cardsByWorkId[work.id] = kernel.buildWorkCard(work.id)
      }
    }

    return {
      ok: true,
      works: sliced,
      cardsByWorkId,
      total,
    }
  }

  getItem(workId: WorkId): WorkDetailResponse {
    const { kernel } = this.ensureOpen()
    const work = kernel.requireWork(workId)
    const card = kernel.buildWorkCard(work.id)
    const children = kernel.repo.getDirectChildren(work.id)
    const parents = kernel.repo.getDirectParents(work.id)
    const parentProgress = kernel.getParentProgress(work.id)
    const edges = kernel.listEdges(work.id, { direction: 'both' })
    const artifacts = kernel.listArtifacts({ workId: work.id, limit: 100 })
    const runs = kernel.listRuns({ workId: work.id, limit: 30 })
    const events = kernel
      .listEvents({ workId: work.id, order: 'desc', limit: 100 })
      .reverse()

    const rawHeritage = kernel.extractHeritage(work.id, { includeDescendants: false })
    const heritagePreview = {
      ...rawHeritage,
      items: rawHeritage.items.map((item) => ({
        ...item,
        content:
          item.content === null
            ? null
            : clampUtf8Head(item.content, MAX_HERITAGE_ITEM_PREVIEW_BYTES).text,
      })),
    }

    const mount = work.workspaceMountId ? kernel.repo.getMount(work.workspaceMountId) : null
    const linkedCwd =
      mount && mount.driver !== 'null' && mount.rootPath.trim().length > 0
        ? mount.rootPath
        : null

    return {
      ok: true,
      work,
      card,
      children,
      parents,
      parentProgress,
      edges,
      artifacts,
      runs,
      events,
      heritagePreview,
      mount,
      linkedCwd,
    }
  }

  async createItem(req: WorkCreateRequest): Promise<{
    readonly status: number
    readonly body: WorkCreateResponse
  }> {
    const { kernel } = this.ensureOpen()
    const title = optStr(req.title)
    if (!title) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Work title must not be empty')
    }

    const outcome = await kernel.createWork({
      title,
      summary: typeof req.summary === 'string' ? req.summary : undefined,
      livingSpec: typeof req.livingSpec === 'string' ? req.livingSpec : undefined,
      status: req.status,
      cadence: req.cadence,
      cadenceState: req.cadenceState,
      autonomy: req.autonomy,
      prototypeMode: req.prototypeMode,
      workspaceMountId: req.workspaceMountId,
      projectKey: req.projectKey,
      acceptance: req.acceptance,
      anchors: req.anchors,
      traits: req.traits,
      priorityScore: req.priorityScore,
      ttlAt: req.ttlAt,
      parentId: req.parentId,
      runId: req.runId,
      crossesBoundary: req.crossesBoundary,
      estimatedRuns: req.estimatedRuns,
      actor: optStr(req.actor) ?? 'human',
      override: req.override,
      skipDedup: req.skipDedup,
    })

    if (outcome.outcome === 'contradiction_frozen') {
      return {
        status: 201,
        body: {
          ok: true,
          outcome: outcome.outcome,
          work: outcome.work,
          card: outcome.card,
          verdict: outcome.verdict,
          stage1Matches: outcome.stage1Matches,
          conflictWith: outcome.targetWork,
        },
      }
    }

    if (outcome.outcome === 'merged') {
      return {
        status: 200,
        body: {
          ok: true,
          outcome: outcome.outcome,
          work: outcome.work,
          card: kernel.buildWorkCard(outcome.work.id),
          verdict: outcome.verdict,
          stage1Matches: outcome.stage1Matches,
          artifact: outcome.artifact,
          duplicateOf: outcome.work.id,
        },
      }
    }

    if (outcome.outcome === 'created_soft_duplicate') {
      return {
        status: 201,
        body: {
          ok: true,
          outcome: outcome.outcome,
          work: outcome.work,
          card: kernel.buildWorkCard(outcome.work.id),
          verdict: outcome.verdict,
          stage1Matches: outcome.stage1Matches,
          duplicateOf: outcome.targetWorkId,
        },
      }
    }

    return {
      status: 201,
      body: {
        ok: true,
        outcome: outcome.outcome,
        work: outcome.work,
        card: kernel.buildWorkCard(outcome.work.id),
        verdict: outcome.verdict,
        stage1Matches: outcome.stage1Matches,
        classifierFallback: outcome.classifierFallback,
      },
    }
  }

  private hasActiveContradictions(kernel: WorkKernel, workId: WorkId): boolean {
    return kernel
      .listEdges(workId, { direction: 'both', kind: 'contradicts' })
      .some((edge) => {
        const peerId = edge.fromId === workId ? edge.toId : edge.fromId
        const peer = kernel.getWork(peerId)
        return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
      })
  }

  private async stopLiveRuns(
    dispatcher: WorkDispatcher,
    runIds: readonly RunId[],
  ): Promise<void> {
    const unique = new Set<RunId>(runIds)
    for (const runId of unique) {
      await dispatcher.stopRun(runId, 'abort').catch(() => {})
      this.trackedActiveRunIds.delete(runId)
    }
  }

  updateItem(req: WorkUpdateRequest): WorkUpdateResponse {
    const { kernel } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const current = kernel.requireWork(workId)

    if (req.status === 'composted' || req.status === 'superseded') {
      const requiredAction = req.status === 'composted' ? 'compost' : 'supersede'
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `Cannot set status to '${req.status}' via updateItem; use POST ${METIS_WORK_ROUTES.action} with action '${requiredAction}' and confirmed frictionAck`,
        {
          requiresConfirmation: true,
          requiredChecklist: [`Confirm irreversible action '${requiredAction}' on ${workId}`],
        },
      )
    }

    if (current.status === 'blocked' && req.status !== undefined && req.status !== 'blocked') {
      const hasConflict = this.hasActiveContradictions(kernel, workId)
      const card = kernel.buildWorkCard(workId)
      if (hasConflict || card.l1.intentionalFriction) {
        const primaryChecklist = card.l1.actions.find((a) => a.primary === true)?.requiresChecklist
        const requiredChecklist =
          primaryChecklist && primaryChecklist.length > 0
            ? primaryChecklist
            : hasConflict
              ? [`Resolve active conflict on ${workId} via action 'resolve_conflict'`]
              : [`Confirm unblocking ${workId} via POST ${METIS_WORK_ROUTES.action}`]
        throw new WorkHttpError(
          400,
          'INTENTIONAL_FRICTION_REQUIRED',
          hasConflict
            ? `Cannot transition conflict-frozen work ${workId} out of 'blocked' via updateItem; use POST ${METIS_WORK_ROUTES.action} with action 'resolve_conflict' and confirmed frictionAck`
            : `Cannot transition intentional-friction work ${workId} out of 'blocked' via updateItem; use POST ${METIS_WORK_ROUTES.action} with confirmed frictionAck`,
          {
            requiresConfirmation: true,
            requiredChecklist,
            missingChecklistItems: requiredChecklist,
          },
        )
      }
    }

    const work = kernel.updateWork(workId, {
      title: req.title,
      summary: req.summary,
      livingSpec: req.livingSpec,
      status: req.status,
      cadence: req.cadence,
      cadenceState: req.cadenceState,
      autonomy: req.autonomy,
      prototypeMode: req.prototypeMode,
      projectKey: req.projectKey,
      acceptance: req.acceptance,
      anchors: req.anchors,
      traits: req.traits,
      priorityScore: req.priorityScore,
      ttlAt: req.ttlAt,
      expectedRevision: req.expectedRevision,
      actor: optStr(req.actor) ?? 'human',
      override: req.override,
    })

    return {
      ok: true,
      work,
      card: kernel.buildWorkCard(work.id),
    }
  }

  private enforceIntentionalFriction(
    workId: WorkId,
    action: WorkActionType,
    card: WorkGlassBoxCardDto,
    req: WorkActionRequest,
    opts?: { readonly forceFriction?: boolean },
  ): { readonly enforced: boolean; readonly checkedItems: readonly string[] } {
    return enforceWorkIntentionalFriction(workId, action, card, req, opts)
  }

  async performAction(req: WorkActionRequest): Promise<WorkActionResponse> {
    const { kernel, dispatcher } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    if (
      req.priorityScore !== undefined &&
      (typeof req.priorityScore !== 'number' || !Number.isFinite(req.priorityScore))
    ) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'priorityScore must be a finite number')
    }
    const actor = optStr(req.actor) ?? 'human'
    const current = kernel.requireWork(workId)
    const cardBefore = kernel.buildWorkCard(workId)

    if (
      !DESTRUCTIVE_ACTIONS.has(req.action) &&
      (req.toStatus === 'composted' || req.toStatus === 'superseded')
    ) {
      const requiredAction = req.toStatus === 'composted' ? 'compost' : 'supersede'
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `Cannot transition ${workId} to '${req.toStatus}' via action '${req.action}'; use action '${requiredAction}' with confirmed frictionAck`,
        {
          requiresConfirmation: true,
          requiredChecklist: [`Confirm irreversible action '${requiredAction}' on ${workId}`],
        },
      )
    }

    const resolvedTargetStatus = resolveNonDestructiveTargetStatus(
      req.action,
      current.status,
      req.toStatus,
    )
    const leavingBlocked =
      current.status === 'blocked' &&
      resolvedTargetStatus !== undefined &&
      resolvedTargetStatus !== 'blocked'

    if (leavingBlocked && this.hasActiveContradictions(kernel, workId)) {
      const primaryChecklist = cardBefore.l1.actions.find(
        (a) => a.primary === true,
      )?.requiresChecklist
      const requiredChecklist =
        primaryChecklist && primaryChecklist.length > 0
          ? primaryChecklist
          : [`Resolve active conflict on ${workId} via action 'resolve_conflict'`]
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `Cannot transition conflict-frozen work ${workId} out of 'blocked' via action '${req.action}'; use action 'resolve_conflict' with confirmed frictionAck`,
        {
          requiresConfirmation: true,
          requiredChecklist,
          missingChecklistItems: requiredChecklist,
        },
      )
    }

    const frictionAudit = this.enforceIntentionalFriction(workId, req.action, cardBefore, req, {
      forceFriction: leavingBlocked && cardBefore.l1.intentionalFriction,
    })
    const effectiveReason = optStr(req.reason) ?? optStr(req.frictionAck?.reason) ?? optStr(req.note)

    switch (req.action) {
      case 'approve': {
        const nextStatus: WorkStatus =
          req.toStatus ??
          (current.status === 'review'
            ? 'done'
            : current.status === 'shaping' || current.status === 'blocked'
              ? 'ready'
              : current.status)

        const { work, unlockedWorks, eventSeq } = kernel.store.transaction(() => {
          const transitioned =
            nextStatus !== current.status
              ? kernel.transitionWork(workId, nextStatus, {
                  reason: effectiveReason ?? 'Approved via Work OS',
                  actor,
                  expectedRevision: req.expectedRevision,
                  override: req.override,
                })
              : { work: current, unlockedWorks: [] as readonly Work[] }

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'approve',
              fromStatus: current.status,
              toStatus: transitioned.work.status,
              reason: effectiveReason ?? '',
              frictionEnforced: frictionAudit.enforced,
              checkedItems: frictionAudit.checkedItems,
            },
          })

          return {
            work: transitioned.work,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: actionEvent.seq,
          }
        })

        return {
          ok: true,
          action: 'approve',
          work,
          card: kernel.buildWorkCard(work.id),
          unlockedWorks,
          eventSeq,
        }
      }

      case 'redirect': {
        const note = optStr(req.note) ?? effectiveReason ?? 'Redirected by human'
        const targetStatus: WorkStatus =
          req.toStatus ??
          (current.status === 'review' || current.status === 'active' || current.status === 'blocked'
            ? 'ready'
            : current.status)

        const { work, unlockedWorks, eventSeq } = kernel.store.transaction(() => {
          const transitioned =
            targetStatus !== current.status
              ? kernel.transitionWork(workId, targetStatus, {
                  reason: note,
                  actor,
                  expectedRevision: req.expectedRevision,
                  override: req.override,
                })
              : { work: current, unlockedWorks: [] as readonly Work[] }

          kernel.appendEvent({
            workId,
            actor,
            type: 'friction.recorded',
            payload: {
              category: 'human_redirect',
              reason: note,
              fromStatus: current.status,
              toStatus: transitioned.work.status,
            },
          })

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'redirect',
              note,
              fromStatus: current.status,
              toStatus: transitioned.work.status,
            },
          })

          return {
            work: transitioned.work,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: actionEvent.seq,
          }
        })

        return {
          ok: true,
          action: 'redirect',
          work,
          card: kernel.buildWorkCard(work.id),
          unlockedWorks,
          eventSeq,
        }
      }

      case 'defer': {
        const reason = effectiveReason ?? 'Deferred by human'
        const targetStatus: WorkStatus = req.toStatus ?? 'shaping'

        const { work, eventSeq } = kernel.store.transaction(() => {
          const updated = kernel.updateWork(workId, {
            status: targetStatus,
            ...(req.ttlAt !== undefined ? { ttlAt: req.ttlAt } : {}),
            ...(req.priorityScore !== undefined ? { priorityScore: req.priorityScore } : {}),
            expectedRevision: req.expectedRevision,
            actor,
            override: req.override,
          })

          kernel.appendEvent({
            workId,
            actor,
            type: 'friction.recorded',
            payload: {
              category: 'human_defer',
              reason,
              fromStatus: current.status,
              toStatus: updated.status,
            },
          })

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'defer',
              reason,
              fromStatus: current.status,
              toStatus: updated.status,
            },
          })

          return { work: updated, eventSeq: actionEvent.seq }
        })

        return {
          ok: true,
          action: 'defer',
          work,
          card: kernel.buildWorkCard(work.id),
          unlockedWorks: [],
          eventSeq,
        }
      }

      case 'takeover': {
        const runningRuns = kernel.listRuns({
          workId,
          statuses: ['queued', 'running', 'paused', 'parked'],
        })
        for (const run of runningRuns) {
          await dispatcher.stopRun(run.id, 'abort').catch(() => {})
          this.trackedActiveRunIds.delete(run.id)
        }

        const { work, eventSeq } = kernel.store.transaction(() => {
          const updated = kernel.updateWork(workId, {
            status: req.toStatus ?? 'active',
            autonomy: 'off',
            expectedRevision: req.expectedRevision,
            actor,
            override: req.override,
          })

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'takeover',
              reason: effectiveReason ?? 'Human takeover',
              stoppedRunIds: runningRuns.map((r) => r.id),
            },
          })

          return { work: updated, eventSeq: actionEvent.seq }
        })

        return {
          ok: true,
          action: 'takeover',
          work,
          card: kernel.buildWorkCard(work.id),
          unlockedWorks: [],
          eventSeq,
        }
      }

      case 'reopen': {
        const nextStatus: WorkStatus = req.toStatus ?? 'ready'
        const { work, unlockedWorks, eventSeq } = kernel.store.transaction(() => {
          const transitioned = kernel.transitionWork(workId, nextStatus, {
            reason: effectiveReason ?? 'Reopened by human',
            actor,
            expectedRevision: req.expectedRevision,
            override: req.override,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'reopen',
              fromStatus: current.status,
              toStatus: transitioned.work.status,
              reason: effectiveReason ?? '',
            },
          })
          return {
            work: transitioned.work,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: actionEvent.seq,
          }
        })

        return {
          ok: true,
          action: 'reopen',
          work,
          card: kernel.buildWorkCard(work.id),
          unlockedWorks,
          eventSeq,
        }
      }

      case 'transition': {
        if (!req.toStatus) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "Action 'transition' requires 'toStatus'")
        }
        const { work, unlockedWorks, eventSeq } = kernel.store.transaction(() => {
          const transitioned = kernel.transitionWork(workId, req.toStatus!, {
            reason: effectiveReason,
            actor,
            expectedRevision: req.expectedRevision,
            override: req.override,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'transition',
              fromStatus: current.status,
              toStatus: transitioned.work.status,
              reason: effectiveReason ?? '',
            },
          })
          return {
            work: transitioned.work,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: actionEvent.seq,
          }
        })

        return {
          ok: true,
          action: 'transition',
          work,
          card: kernel.buildWorkCard(work.id),
          unlockedWorks,
          eventSeq,
        }
      }

      case 'supersede': {
        const otherWorkId = optStr(req.newWorkId ?? req.targetWorkId) as WorkId | undefined
        if (!otherWorkId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Action 'supersede' requires 'newWorkId' or 'targetWorkId'",
          )
        }
        const oldWorkId: WorkId =
          req.supersedeMode === 'replace_target' ? otherWorkId : workId
        const newWorkId: WorkId =
          req.supersedeMode === 'replace_target' ? workId : otherWorkId

        const { supersedeResult, cancelledRunIds, eventSeq } = kernel.store.transaction(() => {
          const liveOldRunIds = kernel
            .listRuns({ workId: oldWorkId, statuses: CANCELLABLE_RUN_STATUSES })
            .map((r) => r.id)
          const res = kernel.supersedeWork(oldWorkId, newWorkId, {
            reason: effectiveReason,
            actor,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'supersede',
              oldWorkId,
              newWorkId,
              reason: effectiveReason ?? '',
              frictionEnforced: frictionAudit.enforced,
              checkedItems: frictionAudit.checkedItems,
            },
          })
          return { supersedeResult: res, cancelledRunIds: liveOldRunIds, eventSeq: actionEvent.seq }
        })

        await this.stopLiveRuns(dispatcher, cancelledRunIds)

        const primaryWork =
          workId === supersedeResult.oldWork.id
            ? supersedeResult.oldWork
            : supersedeResult.newWork

        return {
          ok: true,
          action: 'supersede',
          work: primaryWork,
          card: kernel.buildWorkCard(primaryWork.id),
          unlockedWorks: [],
          eventSeq,
          supersedeResult,
        }
      }

      case 'compost': {
        const { compostResult, eventSeq } = kernel.store.transaction(() => {
          const res = kernel.compostWork(workId, {
            reason: effectiveReason,
            actor,
            cascade: req.cascade === true,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'compost',
              cascade: req.cascade === true,
              reason: effectiveReason ?? '',
              frictionEnforced: frictionAudit.enforced,
              checkedItems: frictionAudit.checkedItems,
            },
          })
          return { compostResult: res, eventSeq: actionEvent.seq }
        })

        await this.stopLiveRuns(dispatcher, compostResult.cancelledRunIds)

        return {
          ok: true,
          action: 'compost',
          work: compostResult.work,
          card: kernel.buildWorkCard(compostResult.work.id),
          unlockedWorks: [],
          eventSeq,
          compostResult,
        }
      }

      case 'inherit': {
        const fromWorkId = optStr(req.sourceWorkId ?? req.targetWorkId) as WorkId | undefined
        if (!fromWorkId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Action 'inherit' requires 'sourceWorkId' or 'targetWorkId'",
          )
        }
        const edgeKind =
          req.edgeKind === 'supersedes' ? 'supersedes' : 'discovered_from'

        const { inheritResult, updatedWork, eventSeq } = kernel.store.transaction(() => {
          const res = kernel.inheritHeritage(fromWorkId, workId, {
            edgeKind,
            includeDescendants: req.includeDescendants,
            actor,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'inherit',
              fromWorkId,
              toWorkId: workId,
              edgeKind,
              inheritedCount: res.inheritedArtifacts.length,
            },
          })
          return {
            inheritResult: res,
            updatedWork: kernel.requireWork(workId),
            eventSeq: actionEvent.seq,
          }
        })

        return {
          ok: true,
          action: 'inherit',
          work: updatedWork,
          card: kernel.buildWorkCard(updatedWork.id),
          unlockedWorks: [],
          eventSeq,
          inheritResult,
        }
      }

      case 'review_rating': {
        if (!req.rating) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Action 'review_rating' requires rating (${WORK_DECAYING_REVIEW_RATINGS.join(' | ')})`,
          )
        }
        const { work, eventSeq } = kernel.store.transaction(() => {
          const updated = kernel.recordDecayingReview(workId, {
            rating: req.rating!,
            actor,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'review_rating',
              rating: req.rating,
            },
          })
          return { work: updated, eventSeq: actionEvent.seq }
        })

        return {
          ok: true,
          action: 'review_rating',
          work,
          card: kernel.buildWorkCard(work.id),
          unlockedWorks: [],
          eventSeq,
        }
      }

      case 'resolve_conflict': {
        const resolution = req.resolution
        if (!resolution) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Action 'resolve_conflict' requires resolution (${WORK_CONFLICT_RESOLUTIONS.join(' | ')})`,
          )
        }

        const activeConflictEdges = kernel
          .listEdges(workId, { direction: 'both', kind: 'contradicts' })
          .filter((edge) => {
            const peerId = edge.fromId === workId ? edge.toId : edge.fromId
            const peer = kernel.getWork(peerId)
            return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
          })

        let peerId = optStr(req.targetWorkId) as WorkId | undefined
        if (!peerId) {
          if (activeConflictEdges.length === 1) {
            const onlyEdge = activeConflictEdges[0]!
            peerId = onlyEdge.fromId === workId ? onlyEdge.toId : onlyEdge.fromId
          } else if (activeConflictEdges.length === 0) {
            throw new WorkKernelError(
              'ERR_NOT_FOUND',
              `No active conflict found for work ${workId}`,
              { workId },
            )
          } else {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Multiple active conflicts on ${workId}; specify 'targetWorkId'`,
            )
          }
        } else {
          kernel.requireWork(peerId)
        }

        const tryUnblockIfClear = (candidateId: WorkId): Work | null => {
          const candidate = kernel.getWork(candidateId)
          if (!candidate || candidate.status !== 'blocked') return null
          const hasBlocker = kernel
            .listEdges(candidateId, { direction: 'in', kind: 'blocks' })
            .some((edge) => {
              const blocker = kernel.getWork(edge.fromId)
              return blocker !== null && !isTerminalWorkStatus(blocker.status)
            })
          const hasConflict = kernel
            .listEdges(candidateId, { direction: 'both', kind: 'contradicts' })
            .some((edge) => {
              const otherId = edge.fromId === candidateId ? edge.toId : edge.fromId
              const other = kernel.getWork(otherId)
              return other !== null && other.status !== 'superseded' && other.status !== 'composted'
            })
          if (!hasBlocker && !hasConflict) {
            return kernel.transitionWork(candidateId, 'ready', {
              reason: effectiveReason ?? `Conflict resolved (${resolution})`,
              actor,
            }).work
          }
          return null
        }

        const outcome = kernel.store.transaction(() => {
          const unlocked: Work[] = []
          let supersedeResult: ReturnType<WorkKernel['supersedeWork']> | undefined
          let compostResult: ReturnType<WorkKernel['compostWork']> | undefined
          const runIdsToStop: RunId[] = []

          if (resolution === 'supersede_peer') {
            for (const run of kernel.listRuns({
              workId: peerId!,
              statuses: CANCELLABLE_RUN_STATUSES,
            })) {
              runIdsToStop.push(run.id)
            }
            supersedeResult = kernel.supersedeWork(peerId!, workId, {
              reason: effectiveReason ?? `Conflict resolved: ${workId} supersedes ${peerId}`,
              actor,
            })
            const unblockedSelf = tryUnblockIfClear(workId)
            if (unblockedSelf) unlocked.push(unblockedSelf)
          } else if (resolution === 'compost_self') {
            compostResult = kernel.compostWork(workId, {
              reason: effectiveReason ?? `Conflict resolved: composted in favor of ${peerId}`,
              actor,
              cascade: req.cascade === true,
            })
            runIdsToStop.push(...compostResult.cancelledRunIds)
            const unblockedPeer = tryUnblockIfClear(peerId!)
            if (unblockedPeer) unlocked.push(unblockedPeer)
          } else {
            // keep_both: remove contradicts edge(s) in either direction and unblock both if clear
            kernel.removeEdge(workId, peerId!, 'contradicts', actor)
            kernel.removeEdge(peerId!, workId, 'contradicts', actor)
            const unblockedSelf = tryUnblockIfClear(workId)
            if (unblockedSelf) unlocked.push(unblockedSelf)
            const unblockedPeer = tryUnblockIfClear(peerId!)
            if (unblockedPeer) unlocked.push(unblockedPeer)
          }

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'resolve_conflict',
              resolution,
              peerWorkId: peerId,
              reason: effectiveReason ?? '',
              frictionEnforced: frictionAudit.enforced,
              checkedItems: frictionAudit.checkedItems,
            },
          })

          return {
            work: kernel.requireWork(workId),
            peerWork: kernel.requireWork(peerId!),
            unlockedWorks: unlocked,
            eventSeq: actionEvent.seq,
            supersedeResult,
            compostResult,
            runIdsToStop,
          }
        })

        await this.stopLiveRuns(dispatcher, outcome.runIdsToStop)

        return {
          ok: true,
          action: 'resolve_conflict',
          work: outcome.work,
          card: kernel.buildWorkCard(outcome.work.id),
          unlockedWorks: outcome.unlockedWorks,
          eventSeq: outcome.eventSeq,
          peerWork: outcome.peerWork,
          ...(outcome.supersedeResult ? { supersedeResult: outcome.supersedeResult } : {}),
          ...(outcome.compostResult ? { compostResult: outcome.compostResult } : {}),
        }
      }

      case 'add_artifact': {
        if (!req.artifact) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "Action 'add_artifact' requires 'artifact'")
        }
        const artInput = req.artifact
        const title = optStr(artInput.title)
        if (!title) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'artifact.title must not be empty')
        }
        const { artifact, eventSeq } = kernel.store.transaction(() => {
          const recorded = kernel.recordArtifact({
            workId,
            runId: artInput.runId ?? null,
            kind: artInput.kind,
            title,
            content: artInput.content ?? artInput.l1Summary ?? title,
            depAnchors: artInput.depAnchors,
            freshness: artInput.freshness,
            l1Summary: artInput.l1Summary ?? title,
            l2Detail: artInput.l2Detail ?? {},
            actor,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            runId: recorded.runId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'add_artifact',
              artifactId: recorded.id,
              kind: recorded.kind,
              title: recorded.title,
            },
          })
          return { artifact: recorded, eventSeq: actionEvent.seq }
        })

        const latest = kernel.requireWork(workId)
        return {
          ok: true,
          action: 'add_artifact',
          work: latest,
          card: kernel.buildWorkCard(latest.id),
          unlockedWorks: [],
          eventSeq,
          artifact,
        }
      }
    }
  }

  getGraph(opts: {
    readonly workId?: WorkId
    readonly projectKey?: string
    readonly includeTerminal?: boolean
    readonly direction?: 'LR' | 'TD'
    readonly limit?: number
  } = {}): WorkGraphResponse {
    const { kernel } = this.ensureOpen()
    const limit = opts.limit ?? 200
    const includeTerminal = opts.includeTerminal === true

    let works: Work[]
    if (opts.workId) {
      const root = kernel.requireWork(opts.workId)
      const collected = new Map<KernelWorkId, Work>([[root.id, root]])
      const queue: KernelWorkId[] = [root.id]
      while (queue.length > 0 && collected.size < limit) {
        const cur = queue.shift()!
        for (const edge of kernel.listEdges(cur, { direction: 'both' })) {
          const otherId = edge.fromId === cur ? edge.toId : edge.fromId
          if (collected.has(otherId)) continue
          const other = kernel.getWork(otherId)
          if (!other) continue
          if (!includeTerminal && isTerminalWorkStatus(other.status)) continue
          collected.set(other.id, other)
          queue.push(other.id)
          if (collected.size >= limit) break
        }
      }
      works = [...collected.values()]
    } else {
      works = kernel.listWorks({
        statuses: includeTerminal ? undefined : ACTIVE_WORK_STATUSES,
        projectKey: opts.projectKey,
        limit,
      })
    }

    const includedIds = new Set<KernelWorkId>(works.map((w) => w.id))
    const edgeMap = new Map<string, WorkEdge>()
    for (const work of works) {
      for (const edge of kernel.listEdges(work.id, { direction: 'out' })) {
        if (!includedIds.has(edge.toId)) continue
        const key = `${edge.fromId}|${edge.kind}|${edge.toId}`
        if (!edgeMap.has(key)) edgeMap.set(key, edge)
      }
    }

    const edges = [...edgeMap.values()]
    const readyFrontier = kernel.getReadyFrontier({
      projectKey: opts.projectKey,
      limit: 20,
    })
    const counts = kernel.repo.countWorksByStatus()
    const mermaid = buildWorkMermaidGraph(works, edges, opts.direction ?? 'LR')

    return {
      ok: true,
      works,
      edges,
      readyFrontier,
      mermaid,
      counts,
    }
  }

  mutateEdge(req: WorkEdgeMutateRequest): WorkEdgeMutateResponse {
    const { kernel } = this.ensureOpen()
    const actor = optStr(req.actor) ?? 'human'
    if (req.op === 'add') {
      const edge = kernel.addEdge({
        fromId: req.fromId,
        toId: req.toId,
        kind: req.kind as EdgeKind,
        reason: typeof req.reason === 'string' ? req.reason : undefined,
        runId: req.runId,
        actor,
        override: req.override,
      })
      return {
        ok: true,
        op: 'add',
        edge,
      }
    }

    // Verify endpoints exist first so unknown work IDs return 404 ERR_NOT_FOUND
    kernel.requireWork(req.fromId)
    kernel.requireWork(req.toId)
    const removed = kernel.removeEdge(req.fromId, req.toId, req.kind as EdgeKind, actor)
    if (!removed) {
      throw new WorkKernelError(
        'ERR_NOT_FOUND',
        `Edge not found: ${req.fromId} -[${req.kind}]-> ${req.toId}`,
        { fromId: req.fromId, toId: req.toId, kind: req.kind },
      )
    }
    return {
      ok: true,
      op: 'remove',
      removed: true,
    }
  }

  readArtifact(opts: {
    readonly id: WorkArtifactId
    readonly layer?: WorkArtifactLayer
    readonly maxBytes?: number
  }): WorkArtifactReadResponse {
    const { kernel } = this.ensureOpen()
    const artifact = kernel.getArtifact(opts.id as ArtifactId)
    if (!artifact) {
      throw new WorkKernelError('ERR_NOT_FOUND', `Artifact not found: ${opts.id}`, {
        artifactId: opts.id,
      })
    }

    const layer: WorkArtifactLayer = opts.layer ?? 'l2'
    if (layer === 'l1') {
      return {
        ok: true,
        layer: 'l1',
        artifact: {
          ...artifact,
          l2Detail: {},
        },
        cas: null,
      }
    }

    if (layer === 'l3') {
      const maxBytes = Math.min(
        MAX_ARTIFACT_READ_BYTES,
        Math.max(MIN_ARTIFACT_READ_BYTES, opts.maxBytes ?? DEFAULT_ARTIFACT_READ_BYTES),
      )
      const casRaw = kernel.readArtifactContent(artifact.id, { maxBytes })
      return {
        ok: true,
        layer: 'l3',
        artifact,
        cas: casRaw
          ? {
              content: casRaw.content,
              truncated: casRaw.truncated,
              totalBytes: casRaw.totalBytes,
              contentHash: artifact.contentHash,
            }
          : null,
      }
    }

    return {
      ok: true,
      layer: 'l2',
      artifact,
      cas: null,
    }
  }

  listEvents(opts: {
    readonly workId?: WorkId
    readonly runId?: WorkRunId
    readonly type?: string
    readonly afterSeq?: number
    readonly order?: 'asc' | 'desc'
    readonly limit?: number
  } = {}): WorkEventsResponse {
    const { kernel } = this.ensureOpen()
    if (opts.workId) {
      kernel.requireWork(opts.workId)
    }
    if (opts.runId) {
      kernel.repo.requireRun(opts.runId)
    }
    const events = kernel.listEvents({
      workId: opts.workId,
      runId: opts.runId,
      type: opts.type,
      afterSeq: opts.afterSeq,
      order: opts.order ?? 'asc',
      limit: opts.limit ?? 100,
    })
    return { ok: true, events }
  }

  async askWork(req: WorkAskRequest): Promise<WorkAskResponse> {
    const { kernel, dispatcher } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const question = optStr(req.question)
    if (!question) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: question')
    }

    // Verify work exists (throws ERR_NOT_FOUND -> 404)
    kernel.requireWork(workId)

    let formattedQuestion = question
    if (req.quoteContext) {
      const qc = req.quoteContext
      const header = `[Quote: ${qc.sourceKind}${qc.label ? ` (${qc.label})` : ''}${qc.filePath ? ` @ ${qc.filePath}` : ''}${qc.artifactId ? ` #${qc.artifactId}` : ''}]`
      const excerpt = qc.excerpt ? qc.excerpt.slice(0, 4000) : ''
      formattedQuestion = excerpt
        ? `${header}\n${excerpt}\n\n${question}`
        : `${header}\n${question}`
    }

    // Immediate deterministic recall & compiled read-only bootContext preview
    const recallHits = await kernel.recall(question, { workId, limit: 8 })
    const previewBootContext = kernel.compileBootContext({
      role: 'ask',
      workId,
      question: formattedQuestion,
    })

    const executorId = await this.resolveAskExecutor(dispatcher, optStr(req.executorId))
    if (!executorId) {
      throw new WorkHttpError(
        503,
        'EXECUTOR_UNAVAILABLE',
        'No read-only Q&A executor is currently configured on this host',
        {
          dispatched: false,
          recallHits: boundRecallHitsForError(recallHits),
          bootContext: previewBootContext,
        },
      )
    }

    let askRes
    try {
      askRes = await dispatcher.askWork(workId, formattedQuestion, {
        executorId,
        modelTier: req.modelTier ?? 'standard',
        threadKey: optStr(req.threadKey),
        actor: optStr(req.actor) ?? 'human',
        channelId: req.threadKey ? 'http:work-qa' : undefined,
      })
    } catch (error) {
      if (error instanceof WorkHttpError) {
        throw error
      }
      if (isExecutorUnavailableError(error)) {
        const message = clampUtf8Head(
          error instanceof Error ? error.message : String(error),
          MAX_ERROR_MESSAGE_BYTES,
        ).text
        throw new WorkHttpError(503, 'EXECUTOR_UNAVAILABLE', message, {
          dispatched: false,
          recallHits: boundRecallHitsForError(recallHits),
          bootContext: previewBootContext,
        })
      }
      if (error instanceof HostRuntimeError) {
        throw new WorkHttpError(error.status, error.code, error.message)
      }
      throw error
    }

    if (!askRes.dispatched) {
      return {
        ok: true,
        dispatched: false,
        reason: askRes.reason,
        recallHits,
        bootContext: previewBootContext,
      }
    }

    this.trackedActiveRunIds.add(askRes.run.id)

    return {
      ok: true,
      dispatched: true,
      run: askRes.run,
      isolationReason: askRes.isolationReason,
      inputEventSeq: askRes.inputEventSeq,
      recallHits,
      bootContext: askRes.bootContext,
    }
  }

  getAskStatus(runId: WorkRunId): WorkAskStatusResponse {
    const { kernel } = this.ensureOpen()
    const run = kernel.repo.requireRun(runId)
    const events = kernel.listEvents({ runId, limit: 100 })
    const live = this.qaOutputByRunId.get(runId)?.text ?? ''
    const answer = run.summary.length > 0 ? run.summary : live
    const done =
      run.status === 'completed' ||
      run.status === 'failed' ||
      run.status === 'cancelled' ||
      run.status === 'rotated'

    if (done) {
      this.trackedActiveRunIds.delete(runId)
    }

    return {
      ok: true,
      run,
      answer,
      done,
      events,
    }
  }

  async promoteAsk(req: WorkAskPromoteRequest): Promise<WorkAskPromoteResponse> {
    const { kernel, dispatcher } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const title = optStr(req.title)
    if (!title) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: title')
    }
    const sourceWork = kernel.requireWork(workId)
    const runId = optStr(req.runId) as RunId | undefined
    if (runId) {
      kernel.repo.requireRun(runId)
    }
    const actor = optStr(req.actor) ?? 'human'
    const mode: 'note' | 'spawn_work' = req.mode ?? 'spawn_work'
    const contentText =
      typeof req.content === 'string' && req.content.trim().length > 0
        ? req.content.trim()
        : typeof req.livingSpec === 'string' && req.livingSpec.trim().length > 0
          ? req.livingSpec.trim()
          : typeof req.summary === 'string' && req.summary.trim().length > 0
            ? req.summary.trim()
            : title

    if (mode === 'note') {
      const { artifact, eventSeq } = kernel.store.transaction(() => {
        const recorded = kernel.recordArtifact({
          workId,
          runId: runId ?? null,
          kind: 'note',
          title,
          content: contentText,
          l1Summary: optStr(req.summary) ?? contentText.slice(0, 140),
          l2Detail: {
            promotedFromQa: true,
            ...(runId ? { sourceRunId: runId } : {}),
          },
          actor,
        })
        const evt = kernel.appendEvent({
          workId,
          runId: runId ?? null,
          actor,
          type: 'qa.promoted_note',
          payload: {
            artifactId: recorded.id,
            title: recorded.title,
          },
        })
        return { artifact: recorded, eventSeq: evt.seq }
      })

      return {
        ok: true,
        mode: 'note',
        artifact,
        eventSeq,
      }
    }

    // mode === 'spawn_work': handback (when runId provided) + intake + discovered_from edge
    let handbackEventSeq: number | undefined
    if (runId) {
      const hb = await dispatcher.handback(runId, {
        reason: `Promoted Q&A finding to new Work: ${title}`,
        payload: {
          sourceWorkId: workId,
          title,
          asChild: req.asChild === true,
        },
        actor,
      })
      handbackEventSeq = hb.eventSeq
    }

    const intake = await kernel.createWork({
      title,
      summary: optStr(req.summary) ?? contentText.slice(0, 240),
      livingSpec: optStr(req.livingSpec) ?? contentText,
      projectKey: req.projectKey !== undefined ? req.projectKey : sourceWork.projectKey,
      cadence: req.cadence,
      acceptance: req.acceptance,
      parentId: req.asChild === true ? workId : undefined,
      runId,
      actor,
      skipDedup: req.skipDedup,
    })

    let edge: WorkEdgeDto | undefined
    if (intake.work.id !== workId) {
      edge = kernel.addEdge({
        fromId: intake.work.id,
        toId: workId,
        kind: 'discovered_from',
        reason: runId
          ? `Promoted from read-only Q&A run ${runId}`
          : 'Promoted from in-situ Work Q&A',
        runId,
        actor,
      })
    }

    const event = kernel.appendEvent({
      workId: intake.work.id,
      runId: runId ?? null,
      actor,
      type: 'qa.promoted_work',
      payload: {
        sourceWorkId: workId,
        newWorkId: intake.work.id,
        intakeOutcome: intake.outcome,
        asChild: req.asChild === true,
      },
    })

    return {
      ok: true,
      mode: 'spawn_work',
      work: intake.work,
      card: kernel.buildWorkCard(intake.work.id),
      ...(edge ? { edge } : {}),
      intakeOutcome: intake.outcome,
      ...(handbackEventSeq !== undefined ? { handbackEventSeq } : {}),
      eventSeq: event.seq,
    }
  }

  async runHygiene(actor?: string): Promise<WorkHygieneResponse> {
    const { kernel, dispatcher } = this.ensureOpen()
    const report = await kernel.runHygiene({
      actor: optStr(actor) ?? 'human:hygiene',
    })
    for (const comp of report.composted) {
      await this.stopLiveRuns(dispatcher, comp.cancelledRunIds)
    }
    return {
      ok: true,
      anchors: report.anchors,
      composted: report.composted,
      cadences: report.cadences,
    }
  }

  private assertSafeMountPath(rootPath: string, kernel: WorkKernel): string {
    if (rootPath.includes('\0')) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        'Workspace mount path contains NUL byte and is rejected',
        { rootPath },
      )
    }

    const homeEnv = this.options.homeDir ?? process.env
    const expandedPath = expandHostCwd(rootPath, homeEnv)
    if (expandedPath.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Workspace mount rootPath must not be empty')
    }
    if (expandedPath.includes('\0')) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        'Workspace mount path contains NUL byte and is rejected',
        { rootPath },
      )
    }

    const resolvedPath = resolve(this.cwd, expandedPath)
    const canonicalTarget = canonicalizePathWithAncestors(resolvedPath)

    if (dirname(canonicalTarget) === canonicalTarget) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `Refusing to mount filesystem root "${canonicalTarget}"`,
        { rootPath: canonicalTarget },
      )
    }

    const ledgerDataDir = kernel.store.dataDir
    if (ledgerDataDir && ledgerDataDir !== ':memory:') {
      if (
        isSameOrDescendantPath(ledgerDataDir, canonicalTarget) ||
        isSameOrDescendantPath(canonicalTarget, ledgerDataDir)
      ) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          'Refusing to mount ledger dataDir or its ancestor/descendant',
          { rootPath: canonicalTarget },
        )
      }
    }

    const resolvedHome =
      this.metisHome.trim().length > 0 && !this.metisHome.includes('\0')
        ? resolve(this.cwd, expandHostCwd(this.metisHome, homeEnv))
        : null
    if (
      resolvedHome &&
      (isSameOrDescendantPath(resolvedHome, canonicalTarget) ||
        isSameOrDescendantPath(canonicalTarget, resolvedHome))
    ) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        'Refusing to mount METIS_HOME or its ancestor/descendant',
        { rootPath: canonicalTarget },
      )
    }

    if (this.options.allowedWorkspaceRoots !== undefined) {
      let withinAllowed = false
      for (const allowedRoot of this.options.allowedWorkspaceRoots) {
        if (typeof allowedRoot !== 'string' || allowedRoot.trim().length === 0) continue
        try {
          const expandedAllowedRoot = expandHostCwd(allowedRoot, homeEnv)
          assertPathWithinRoot(resolve(this.cwd, expandedAllowedRoot), canonicalTarget)
          withinAllowed = true
          break
        } catch {
          // Continue checking remaining allowed roots.
        }
      }
      if (!withinAllowed) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          `Mount path "${canonicalTarget}" is outside allowedWorkspaceRoots`,
          { rootPath: canonicalTarget },
        )
      }
    }

    return canonicalTarget
  }

  async mutateMount(req: WorkMountRequest): Promise<WorkMountResponse> {
    const { kernel } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const actor = optStr(req.actor) ?? 'human'

    if (req.op === 'unmount') {
      const res = kernel.unmountWorkspace(workId, { actor })
      return {
        ok: true,
        op: 'unmount',
        work: res.work,
        mount: null,
        previousMountId: res.previousMountId,
      }
    }

    // Verify work exists before filesystem path validation
    kernel.requireWork(workId)

    const driver: WorkWorkspaceDriverKind = req.driver ?? 'folder'
    let rootPath = ''
    if (driver !== 'null') {
      const rawPath = typeof req.rootPath === 'string' ? req.rootPath.trim() : ''
      if (rawPath.length === 0) {
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Mounting with driver '${driver}' requires non-empty rootPath`,
        )
      }
      rootPath = this.assertSafeMountPath(rawPath, kernel)
    }

    const res = await kernel.mountWorkspace(workId, {
      driver,
      rootPath,
      isolated: req.isolated === true,
      actor,
    })

    return {
      ok: true,
      op: 'mount',
      work: res.work,
      mount: res.mount,
      handle: res.handle,
    }
  }

  async recall(opts: {
    readonly q: string
    readonly workId?: WorkId
    readonly projectKey?: string
    readonly kinds?: readonly WorkArtifactKind[]
    readonly onlyFresh?: boolean
    readonly includeWorks?: boolean
    readonly limit?: number
  }): Promise<WorkRecallResponse> {
    const { kernel } = this.ensureOpen()
    const query = optStr(opts.q)
    if (!query) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: q')
    }
    const onlyFresh = opts.onlyFresh !== false
    const hits = await kernel.recall(query, {
      workId: opts.workId,
      projectKey: opts.projectKey,
      kinds: opts.kinds,
      includeWorks: opts.includeWorks,
      onlyFresh,
      limit: opts.limit ?? 15,
    })
    return {
      ok: true,
      query,
      onlyFresh,
      hits,
    }
  }

  getLens(opts: WorkLensQuery): WorkLensResponse {
    const kind = parseWorkLensKind(opts.kind)
    if (!kind) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Invalid lens kind '${String(opts.kind)}'. Allowed: ${WORK_LENS_KINDS.join(', ')}`,
      )
    }
    const windowDays = parseOptionalPositiveIntField(opts.windowDays, 'windowDays', 1, 365)
    const minOccurrences = parseOptionalPositiveIntField(
      opts.minOccurrences,
      'minOccurrences',
      1,
      100,
    )
    const { kernel } = this.ensureOpen()
    if (kind === 'learning') {
      return {
        ok: true,
        kind: 'learning',
        view: kernel.getLearningLens(),
      }
    }
    if (kind === 'life') {
      return {
        ok: true,
        kind: 'life',
        view: kernel.getLifeLens(),
      }
    }
    return {
      ok: true,
      kind: 'evolution',
      view: kernel.getEvolutionLens({ windowDays, minOccurrences }),
    }
  }

  recordLifeCheckIn(req: WorkLifeCheckInRequest): WorkLifeCheckInResponse {
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const outcome = parseWorkLifeCheckInOutcome(req.outcome)
    if (!outcome) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Invalid check-in outcome '${String(req.outcome)}'. Allowed: ${WORK_LIFE_CHECKIN_OUTCOMES.join(', ')}`,
      )
    }
    if (req.note !== undefined && typeof req.note !== 'string') {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'note must be a string')
    }
    const { kernel } = this.ensureOpen()
    const result = kernel.recordLifeCheckIn(workId, {
      outcome,
      note: req.note,
      actor: optStr(req.actor) ?? 'human',
    })
    return {
      ok: true,
      work: result.work,
      card: kernel.buildWorkCard(result.work.id),
      outcome: result.outcome,
      currentStreak: result.currentStreak,
      bestStreak: result.bestStreak,
      nextGentleWindowAt: result.nextGentleWindowAt,
      event: result.event,
    }
  }

  async evolve(req: WorkEvolveRequest = {}): Promise<WorkEvolveResponse> {
    if (req.propose !== undefined && typeof req.propose !== 'boolean') {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'propose must be a boolean')
    }
    const windowDays = parseOptionalPositiveIntField(req.windowDays, 'windowDays', 1, 365)
    const minOccurrences = parseOptionalPositiveIntField(
      req.minOccurrences,
      'minOccurrences',
      1,
      100,
    )
    const { kernel } = this.ensureOpen()
    if (req.propose === true) {
      const result = await kernel.proposeMetaWorks({
        windowDays,
        minOccurrences,
        actor: optStr(req.actor) ?? 'lens:evolution',
      })
      const view = kernel.getEvolutionLens({
        nowIso: result.generatedAt,
        windowDays: result.windowDays,
        minOccurrences: result.minOccurrences,
      })
      return {
        ok: true,
        proposed: true,
        generatedAt: result.generatedAt,
        windowDays: result.windowDays,
        minOccurrences: result.minOccurrences,
        clusters: result.clusters,
        createdWorks: result.createdWorks,
        skippedPatterns: result.skippedPatterns,
        view,
      }
    }
    const view = kernel.getEvolutionLens({ windowDays, minOccurrences })
    return {
      ok: true,
      proposed: false,
      generatedAt: view.generatedAt,
      windowDays: view.windowDays,
      minOccurrences: view.minOccurrences,
      clusters: view.clusters,
      createdWorks: [],
      skippedPatterns: [],
      view,
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP Helpers & Error Mapping
// ---------------------------------------------------------------------------

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declaredLen = request.headers.get('content-length')
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new WorkHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
    }
  }

  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new WorkHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
    }
    return new TextDecoder().decode(buf)
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new WorkHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }

  return Buffer.concat(chunks).toString('utf8')
}

async function readJsonObject(
  request: Request,
  options?: { readonly allowEmpty?: boolean },
): Promise<Record<string, unknown>> {
  const rawText = await readBoundedText(request, MAX_WORK_HTTP_BODY_BYTES)
  if (options?.allowEmpty && rawText.trim().length === 0) {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'Invalid JSON body')
  }
  if (!isRecord(parsed)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'JSON body must be an object')
  }
  return parsed
}

function mapKernelErrorStatus(code: WorkKernelError['code']): number {
  switch (code) {
    case 'ERR_INVALID_INPUT':
    case 'ERR_WORKSPACE_INVALID':
    case 'ERR_FORK_MAX_DEPTH':
    case 'ERR_FORK_MAX_CHILDREN':
    case 'ERR_FORK_RUN_QUOTA':
    case 'ERR_FORK_NOT_ATOMIC_WORK':
    case 'ERR_FORK_NON_FRONTIER':
    case 'ERR_CYCLE_DETECTED':
    case 'ERR_MCP_INVALID_REQUEST':
      return 400
    case 'ERR_FORBIDDEN_IN_ASK_MODE':
    case 'ERR_GUARD_OVERRIDE_FORBIDDEN':
    case 'ERR_WORKSPACE_PATH_ESCAPE':
      return 403
    case 'ERR_NOT_FOUND':
      return 404
    case 'ERR_CONFLICT':
    case 'ERR_REVIEW_BACKPRESSURE':
    case 'ERR_SLOT_EXHAUSTED':
      return 409
    case 'ERR_WORKSPACE_OP_UNSUPPORTED':
      return 501
    case 'ERR_CHANNEL_FAILED':
      return 502
    case 'ERR_EXECUTOR_NOT_FOUND':
    case 'ERR_EXECUTOR_FAILED':
      return 503
    case 'ERR_SCHEMA_TOO_NEW':
      return 500
  }
}

function mapWorkErrorToResponse(error: unknown): Response {
  if (error instanceof WorkHttpError) {
    const payload: WorkErrorResponse = {
      ok: false,
      code: error.code,
      error: error.message,
      ...(error.extra ?? {}),
    }
    return jsonResponse(payload, error.status)
  }

  if (error instanceof WorkKernelError) {
    const status = mapKernelErrorStatus(error.code)
    const payload: WorkErrorResponse = {
      ok: false,
      code: error.code,
      error: error.message,
      ...(error.details ? { details: error.details } : {}),
    }
    return jsonResponse(payload, status)
  }

  const message = error instanceof Error ? error.message : String(error)
  return jsonResponse(
    {
      ok: false,
      code: 'INTERNAL_ERROR',
      error: message,
    } satisfies WorkErrorResponse,
    500,
  )
}

function parseStatusListParams(searchParams: URLSearchParams): WorkStatus[] | undefined {
  const rawValues = searchParams.getAll('status')
  if (rawValues.length === 0) return undefined
  const statuses: WorkStatus[] = []
  for (const raw of rawValues) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim()
      if (trimmed.length === 0) continue
      const parsed = parseWorkStatus(trimmed)
      if (!parsed) {
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Invalid status '${trimmed}'. Allowed: ${WORK_STATUSES.join(', ')}`,
        )
      }
      if (!statuses.includes(parsed)) statuses.push(parsed)
    }
  }
  return statuses.length > 0 ? statuses : undefined
}

function parseArtifactKindListParams(searchParams: URLSearchParams): WorkArtifactKind[] | undefined {
  const rawValues = searchParams.getAll('kinds')
  if (rawValues.length === 0) return undefined
  const kinds: WorkArtifactKind[] = []
  for (const raw of rawValues) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim()
      if (trimmed.length === 0) continue
      const parsed = parseWorkArtifactKind(trimmed)
      if (!parsed) {
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Invalid artifact kind '${trimmed}'. Allowed: ${WORK_ARTIFACT_KINDS.join(', ')}`,
        )
      }
      if (!kinds.includes(parsed)) kinds.push(parsed)
    }
  }
  return kinds.length > 0 ? kinds : undefined
}

// ---------------------------------------------------------------------------
// Fetch Router Factory
// ---------------------------------------------------------------------------

/**
 * Creates a Fetch API handler serving all 18 exact-path `/api/metis/work/*` routes.
 *
 * Critical 404 invariant: Missing Work / Artifact / Run / Edge resources ALWAYS return
 * HTTP `404` with `{ ok: false, code: "ERR_NOT_FOUND", error: "..." }` so Desktop's
 * `isRuntimeRouteNotFound()` never mistakes a missing Work ID for an unsupported host.
 */
export function createWorkFetchHandler(
  service: MetisWorkService,
): (request: Request) => Promise<Response> {
  const allowedMethodsByPath = new Map<string, ReadonlySet<string>>(
    METIS_WORK_ROUTE_DEFS.map((def) => [def.path, new Set(def.methods)]),
  )

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const pathname = url.pathname
    const method = request.method.toUpperCase()

    const allowedMethods = allowedMethodsByPath.get(pathname)
    if (!allowedMethods) {
      return jsonResponse(
        { ok: false, code: 'NOT_FOUND', error: `Unknown Work route: ${pathname}` },
        404,
      )
    }
    if (!allowedMethods.has(method)) {
      return jsonResponse(
        {
          ok: false,
          code: 'METHOD_NOT_ALLOWED',
          error: `Method ${method} is not allowed on ${pathname}`,
        },
        405,
      )
    }

    try {
      // 1. GET /api/metis/work/digest
      if (pathname === METIS_WORK_ROUTES.digest && method === 'GET') {
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 100, 10)
        return jsonResponse(service.getDigest({ projectKey, limit }))
      }

      // 2. GET /api/metis/work/items
      if (pathname === METIS_WORK_ROUTES.items && method === 'GET') {
        const statuses = parseStatusListParams(url.searchParams)
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const rawCadence = optStr(url.searchParams.get('cadence'))
        const cadence = rawCadence ? parseWorkCadence(rawCadence) : undefined
        if (rawCadence && !cadence) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid cadence '${rawCadence}'. Allowed: ${WORK_CADENCES.join(', ')}`,
          )
        }
        const lens = optStr(url.searchParams.get('lens'))
        const stale = parseBoolFlag(url.searchParams.get('stale'))
        const q = optStr(url.searchParams.get('q'))
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 500, 100)
        const includeCards = parseBoolFlag(url.searchParams.get('includeCards'))
        return jsonResponse(
          service.listItems({
            statuses,
            projectKey,
            cadence,
            lens,
            stale,
            q,
            limit,
            includeCards,
          }),
        )
      }

      // 3. POST /api/metis/work/items
      if (pathname === METIS_WORK_ROUTES.items && method === 'POST') {
        const body = await readJsonObject(request)
        const title = optStr(body.title)
        if (!title) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: title')
        }
        const status = body.status !== undefined ? parseWorkStatus(body.status) : undefined
        if (body.status !== undefined && !status) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid status '${String(body.status)}'. Allowed: ${WORK_STATUSES.join(', ')}`,
          )
        }
        const cadence = body.cadence !== undefined ? parseWorkCadence(body.cadence) : undefined
        if (body.cadence !== undefined && !cadence) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid cadence '${String(body.cadence)}'. Allowed: ${WORK_CADENCES.join(', ')}`,
          )
        }
        const autonomy =
          body.autonomy !== undefined ? parseWorkAutonomyLevel(body.autonomy) : undefined
        if (body.autonomy !== undefined && !autonomy) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid autonomy '${String(body.autonomy)}'. Allowed: ${WORK_AUTONOMY_LEVELS.join(', ')}`,
          )
        }
        const priorityScore =
          body.priorityScore !== undefined
            ? typeof body.priorityScore === 'number' && Number.isFinite(body.priorityScore)
              ? body.priorityScore
              : (() => {
                  throw new WorkKernelError('ERR_INVALID_INPUT', 'priorityScore must be a finite number')
                })()
            : undefined
        const estimatedRuns =
          body.estimatedRuns !== undefined
            ? typeof body.estimatedRuns === 'number' &&
              Number.isSafeInteger(body.estimatedRuns) &&
              body.estimatedRuns >= 1
              ? body.estimatedRuns
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    'estimatedRuns must be a positive integer',
                  )
                })()
            : undefined

        const reqPayload: WorkCreateRequest = {
          title,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          livingSpec: typeof body.livingSpec === 'string' ? body.livingSpec : undefined,
          status,
          cadence,
          cadenceState: isRecord(body.cadenceState) ? body.cadenceState : undefined,
          autonomy,
          prototypeMode: typeof body.prototypeMode === 'boolean' ? body.prototypeMode : undefined,
          workspaceMountId:
            body.workspaceMountId === null
              ? null
              : (optStr(body.workspaceMountId) as WorkCreateRequest['workspaceMountId']),
          projectKey:
            body.projectKey === null ? null : optStr(body.projectKey),
          acceptance: parseStringArrayField(body.acceptance, 'acceptance'),
          anchors: parseAnchorsField(body.anchors),
          traits: isRecord(body.traits) ? body.traits : undefined,
          priorityScore,
          ttlAt: body.ttlAt === null ? null : optStr(body.ttlAt),
          parentId: optStr(body.parentId) as WorkId | undefined,
          runId: optStr(body.runId) as WorkRunId | undefined,
          crossesBoundary:
            typeof body.crossesBoundary === 'boolean' ? body.crossesBoundary : undefined,
          estimatedRuns,
          actor: optStr(body.actor),
          override: parseGuardOverrideField(body.override),
          skipDedup: body.skipDedup === true,
        }

        const result = await service.createItem(reqPayload)
        return jsonResponse(result.body, result.status)
      }

      // 4. GET /api/metis/work/item
      if (pathname === METIS_WORK_ROUTES.item && method === 'GET') {
        const workId = optStr(url.searchParams.get('id') ?? url.searchParams.get('workId')) as
          | WorkId
          | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: id')
        }
        return jsonResponse(service.getItem(workId))
      }

      // 5. POST /api/metis/work/item/update
      if (pathname === METIS_WORK_ROUTES.itemUpdate && method === 'POST') {
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
        }
        const status = body.status !== undefined ? parseWorkStatus(body.status) : undefined
        if (body.status !== undefined && !status) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid status '${String(body.status)}'. Allowed: ${WORK_STATUSES.join(', ')}`,
          )
        }
        const cadence = body.cadence !== undefined ? parseWorkCadence(body.cadence) : undefined
        if (body.cadence !== undefined && !cadence) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid cadence '${String(body.cadence)}'. Allowed: ${WORK_CADENCES.join(', ')}`,
          )
        }
        const autonomy =
          body.autonomy !== undefined ? parseWorkAutonomyLevel(body.autonomy) : undefined
        if (body.autonomy !== undefined && !autonomy) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid autonomy '${String(body.autonomy)}'. Allowed: ${WORK_AUTONOMY_LEVELS.join(', ')}`,
          )
        }
        const expectedRevision =
          body.expectedRevision !== undefined
            ? typeof body.expectedRevision === 'number' &&
              Number.isSafeInteger(body.expectedRevision) &&
              body.expectedRevision >= 1
              ? body.expectedRevision
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    'expectedRevision must be a positive integer',
                  )
                })()
            : undefined
        const priorityScore =
          body.priorityScore !== undefined
            ? typeof body.priorityScore === 'number' && Number.isFinite(body.priorityScore)
              ? body.priorityScore
              : (() => {
                  throw new WorkKernelError('ERR_INVALID_INPUT', 'priorityScore must be a finite number')
                })()
            : undefined

        const updateReq: WorkUpdateRequest = {
          workId,
          title: typeof body.title === 'string' ? body.title : undefined,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          livingSpec: typeof body.livingSpec === 'string' ? body.livingSpec : undefined,
          status,
          cadence,
          cadenceState: isRecord(body.cadenceState) ? body.cadenceState : undefined,
          autonomy,
          prototypeMode: typeof body.prototypeMode === 'boolean' ? body.prototypeMode : undefined,
          projectKey: body.projectKey === null ? null : optStr(body.projectKey),
          acceptance: parseStringArrayField(body.acceptance, 'acceptance'),
          anchors: parseAnchorsField(body.anchors),
          traits: isRecord(body.traits) ? body.traits : undefined,
          priorityScore,
          ttlAt: body.ttlAt === null ? null : optStr(body.ttlAt),
          expectedRevision,
          actor: optStr(body.actor),
          override: parseGuardOverrideField(body.override),
        }

        return jsonResponse(service.updateItem(updateReq))
      }

      // 6. POST /api/metis/work/action
      if (pathname === METIS_WORK_ROUTES.action && method === 'POST') {
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
        }
        const action = parseWorkActionType(body.action)
        if (!action) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid action '${String(body.action)}'. Allowed: ${WORK_ACTION_TYPES.join(', ')}`,
          )
        }
        const toStatus =
          body.toStatus !== undefined ? parseWorkStatus(body.toStatus) : undefined
        if (body.toStatus !== undefined && !toStatus) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid toStatus '${String(body.toStatus)}'. Allowed: ${WORK_STATUSES.join(', ')}`,
          )
        }
        const rating =
          body.rating !== undefined ? parseWorkDecayingReviewRating(body.rating) : undefined
        if (body.rating !== undefined && !rating) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid rating '${String(body.rating)}'. Allowed: ${WORK_DECAYING_REVIEW_RATINGS.join(', ')}`,
          )
        }
        const resolution =
          body.resolution !== undefined ? parseWorkConflictResolution(body.resolution) : undefined
        if (body.resolution !== undefined && !resolution) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid resolution '${String(body.resolution)}'. Allowed: ${WORK_CONFLICT_RESOLUTIONS.join(', ')}`,
          )
        }
        const supersedeMode =
          body.supersedeMode === 'replace_target' || body.supersedeMode === 'replace_self'
            ? body.supersedeMode
            : undefined
        if (body.supersedeMode !== undefined && !supersedeMode) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Invalid supersedeMode (must be 'replace_self' or 'replace_target')",
          )
        }
        const edgeKind =
          body.edgeKind === 'discovered_from' || body.edgeKind === 'supersedes'
            ? body.edgeKind
            : undefined
        if (body.edgeKind !== undefined && !edgeKind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Invalid edgeKind for inherit (must be 'discovered_from' or 'supersedes')",
          )
        }

        let artifact: WorkActionRequest['artifact']
        if (body.artifact !== undefined) {
          if (!isRecord(body.artifact)) {
            throw new WorkKernelError('ERR_INVALID_INPUT', 'artifact must be an object')
          }
          const kind = parseWorkArtifactKind(body.artifact.kind)
          if (!kind) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Invalid artifact.kind '${String(body.artifact.kind)}'. Allowed: ${WORK_ARTIFACT_KINDS.join(', ')}`,
            )
          }
          const artTitle = optStr(body.artifact.title)
          if (!artTitle) {
            throw new WorkKernelError('ERR_INVALID_INPUT', 'artifact.title must not be empty')
          }
          const freshnessRaw = optStr(body.artifact.freshness)
          if (
            freshnessRaw &&
            !(WORK_ARTIFACT_FRESHNESS_VALUES as readonly string[]).includes(freshnessRaw)
          ) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Invalid artifact.freshness '${freshnessRaw}'`,
            )
          }
          artifact = {
            kind,
            title: artTitle,
            content: typeof body.artifact.content === 'string' ? body.artifact.content : undefined,
            l1Summary:
              typeof body.artifact.l1Summary === 'string' ? body.artifact.l1Summary : undefined,
            l2Detail: isRecord(body.artifact.l2Detail) ? body.artifact.l2Detail : undefined,
            depAnchors: parseAnchorsField(body.artifact.depAnchors),
            freshness: freshnessRaw as WorkArtifactDto['freshness'] | undefined,
            runId:
              body.artifact.runId === null
                ? null
                : (optStr(body.artifact.runId) as WorkRunId | undefined),
          }
        }

        const expectedRevision =
          body.expectedRevision !== undefined
            ? typeof body.expectedRevision === 'number' &&
              Number.isSafeInteger(body.expectedRevision) &&
              body.expectedRevision >= 1
              ? body.expectedRevision
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    'expectedRevision must be a positive integer',
                  )
                })()
            : undefined

        const priorityScore =
          body.priorityScore !== undefined
            ? typeof body.priorityScore === 'number' && Number.isFinite(body.priorityScore)
              ? body.priorityScore
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    'priorityScore must be a finite number',
                  )
                })()
            : undefined

        const actionReq: WorkActionRequest = {
          workId,
          action,
          reason: optStr(body.reason),
          note: typeof body.note === 'string' ? body.note : undefined,
          actor: optStr(body.actor),
          expectedRevision,
          override: parseGuardOverrideField(body.override),
          frictionAck: parseFrictionAckField(body.frictionAck),
          checkedItems: parseStringArrayField(body.checkedItems, 'checkedItems'),
          toStatus,
          targetWorkId: optStr(body.targetWorkId) as WorkId | undefined,
          sourceWorkId: optStr(body.sourceWorkId) as WorkId | undefined,
          newWorkId: optStr(body.newWorkId) as WorkId | undefined,
          supersedeMode,
          cascade: typeof body.cascade === 'boolean' ? body.cascade : undefined,
          edgeKind,
          includeDescendants:
            typeof body.includeDescendants === 'boolean' ? body.includeDescendants : undefined,
          rating,
          resolution,
          artifact,
          ttlAt: body.ttlAt === null ? null : optStr(body.ttlAt),
          priorityScore,
        }

        const result = await service.performAction(actionReq)
        return jsonResponse(result)
      }

      // 7. GET /api/metis/work/graph
      if (pathname === METIS_WORK_ROUTES.graph && method === 'GET') {
        const workId = optStr(url.searchParams.get('workId') ?? url.searchParams.get('id')) as
          | WorkId
          | undefined
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const includeTerminal = parseBoolFlag(url.searchParams.get('includeTerminal')) === true
        const rawDir = optStr(url.searchParams.get('direction'))?.toUpperCase()
        if (rawDir && rawDir !== 'LR' && rawDir !== 'TD') {
          throw new WorkKernelError('ERR_INVALID_INPUT', "direction must be 'LR' or 'TD'")
        }
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 500, 200)
        return jsonResponse(
          service.getGraph({
            workId,
            projectKey,
            includeTerminal,
            direction: rawDir === 'TD' ? 'TD' : 'LR',
            limit,
          }),
        )
      }

      // 8. POST /api/metis/work/edges
      if (pathname === METIS_WORK_ROUTES.edges && method === 'POST') {
        const body = await readJsonObject(request)
        const op = body.op === 'add' || body.op === 'remove' ? body.op : undefined
        if (!op) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "op must be 'add' or 'remove'")
        }
        const fromId = optStr(body.fromId) as WorkId | undefined
        const toId = optStr(body.toId) as WorkId | undefined
        if (!fromId || !toId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required fields: fromId and toId')
        }
        const kind = parseWorkEdgeKind(body.kind)
        if (!kind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid edge kind '${String(body.kind)}'. Allowed: ${WORK_EDGE_KINDS.join(', ')}`,
          )
        }
        const edgeReq: WorkEdgeMutateRequest = {
          op,
          fromId,
          toId,
          kind,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          runId: optStr(body.runId) as WorkRunId | undefined,
          actor: optStr(body.actor),
          override: parseGuardOverrideField(body.override),
        }
        return jsonResponse(service.mutateEdge(edgeReq))
      }

      // 9. GET /api/metis/work/artifact
      if (pathname === METIS_WORK_ROUTES.artifact && method === 'GET') {
        const id = optStr(url.searchParams.get('id') ?? url.searchParams.get('artifactId')) as
          | WorkArtifactId
          | undefined
        if (!id) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: id')
        }
        const rawLayer = optStr(url.searchParams.get('layer'))
        const layer = rawLayer ? parseWorkArtifactLayer(rawLayer) : undefined
        if (rawLayer && !layer) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid layer '${rawLayer}'. Allowed: ${WORK_ARTIFACT_LAYERS.join(', ')}`,
          )
        }
        const maxBytes = parseClampedInt(
          url.searchParams.get('maxBytes'),
          MIN_ARTIFACT_READ_BYTES,
          MAX_ARTIFACT_READ_BYTES,
          DEFAULT_ARTIFACT_READ_BYTES,
        )
        return jsonResponse(service.readArtifact({ id, layer, maxBytes }))
      }

      // 10. GET /api/metis/work/events
      if (pathname === METIS_WORK_ROUTES.events && method === 'GET') {
        const workId = optStr(url.searchParams.get('workId')) as WorkId | undefined
        const runId = optStr(url.searchParams.get('runId')) as WorkRunId | undefined
        const type = optStr(url.searchParams.get('type'))
        const afterSeq = parseOptionalNonNegIntParam(url.searchParams.get('afterSeq'), 'afterSeq')
        const rawOrder = optStr(url.searchParams.get('order'))?.toLowerCase()
        if (rawOrder && rawOrder !== 'asc' && rawOrder !== 'desc') {
          throw new WorkKernelError('ERR_INVALID_INPUT', "order must be 'asc' or 'desc'")
        }
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 500, 100)
        return jsonResponse(
          service.listEvents({
            workId,
            runId,
            type,
            afterSeq,
            order: rawOrder === 'desc' ? 'desc' : 'asc',
            limit,
          }),
        )
      }

      // 11. POST /api/metis/work/ask
      if (pathname === METIS_WORK_ROUTES.ask && method === 'POST') {
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        const question = optStr(body.question)
        if (!workId || !question) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Missing required fields: workId and question',
          )
        }
        const modelTier =
          body.modelTier !== undefined ? parseWorkModelTier(body.modelTier) : undefined
        if (body.modelTier !== undefined && !modelTier) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid modelTier '${String(body.modelTier)}'. Allowed: ${WORK_MODEL_TIERS.join(', ')}`,
          )
        }
        const askReq: WorkAskRequest = {
          workId,
          question,
          quoteContext: parseQuoteContextField(body.quoteContext),
          threadKey: optStr(body.threadKey),
          modelTier,
          executorId: optStr(body.executorId),
          actor: optStr(body.actor),
        }
        return jsonResponse(await service.askWork(askReq))
      }

      // 12. GET /api/metis/work/ask/status
      if (pathname === METIS_WORK_ROUTES.askStatus && method === 'GET') {
        const runId = optStr(url.searchParams.get('runId') ?? url.searchParams.get('id')) as
          | WorkRunId
          | undefined
        if (!runId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: runId')
        }
        return jsonResponse(service.getAskStatus(runId))
      }

      // 13. POST /api/metis/work/ask/promote
      if (pathname === METIS_WORK_ROUTES.askPromote && method === 'POST') {
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        const title = optStr(body.title)
        if (!workId || !title) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required fields: workId and title')
        }
        const mode =
          body.mode === undefined
            ? 'spawn_work'
            : body.mode === 'note' || body.mode === 'spawn_work'
              ? body.mode
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    "Invalid mode (must be 'note' or 'spawn_work')",
                  )
                })()
        const cadence = body.cadence !== undefined ? parseWorkCadence(body.cadence) : undefined
        if (body.cadence !== undefined && !cadence) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid cadence '${String(body.cadence)}'. Allowed: ${WORK_CADENCES.join(', ')}`,
          )
        }
        const promoteReq: WorkAskPromoteRequest = {
          workId,
          runId: optStr(body.runId) as WorkRunId | undefined,
          mode,
          title,
          content: typeof body.content === 'string' ? body.content : undefined,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          livingSpec: typeof body.livingSpec === 'string' ? body.livingSpec : undefined,
          projectKey: body.projectKey === null ? null : optStr(body.projectKey),
          asChild: body.asChild === true,
          cadence,
          acceptance: parseStringArrayField(body.acceptance, 'acceptance'),
          actor: optStr(body.actor),
          skipDedup: body.skipDedup === true,
        }
        return jsonResponse(await service.promoteAsk(promoteReq))
      }

      // 14. POST /api/metis/work/hygiene
      if (pathname === METIS_WORK_ROUTES.hygiene && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        return jsonResponse(await service.runHygiene(optStr(body.actor)))
      }

      // 15. POST /api/metis/work/mount
      if (pathname === METIS_WORK_ROUTES.mount && method === 'POST') {
        const body = await readJsonObject(request)
        const op = body.op === 'mount' || body.op === 'unmount' ? body.op : undefined
        if (!op) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "op must be 'mount' or 'unmount'")
        }
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
        }
        const driver =
          body.driver !== undefined ? parseWorkWorkspaceDriverKind(body.driver) : undefined
        if (body.driver !== undefined && !driver) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid driver '${String(body.driver)}'. Allowed: ${WORK_WORKSPACE_DRIVER_KINDS.join(', ')}`,
          )
        }
        const mountReq: WorkMountRequest = {
          op,
          workId,
          driver,
          rootPath: typeof body.rootPath === 'string' ? body.rootPath : undefined,
          isolated: body.isolated === true,
          actor: optStr(body.actor),
        }
        return jsonResponse(await service.mutateMount(mountReq))
      }

      // 16. GET /api/metis/work/recall
      if (pathname === METIS_WORK_ROUTES.recall && method === 'GET') {
        const q = optStr(url.searchParams.get('q'))
        if (!q) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: q')
        }
        const workId = optStr(url.searchParams.get('workId')) as WorkId | undefined
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const kinds = parseArtifactKindListParams(url.searchParams)
        const allFlag = parseBoolFlag(url.searchParams.get('all'))
        const onlyFreshFlag = parseBoolFlag(url.searchParams.get('onlyFresh'))
        const onlyFresh = allFlag === true ? false : (onlyFreshFlag ?? true)
        const includeWorks = parseBoolFlag(url.searchParams.get('includeWorks'))
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 100, 15)
        return jsonResponse(
          await service.recall({
            q,
            workId,
            projectKey,
            kinds,
            onlyFresh,
            includeWorks,
            limit,
          }),
        )
      }

      // 17. GET /api/metis/work/lens
      if (pathname === METIS_WORK_ROUTES.lens && method === 'GET') {
        const rawKind = optStr(url.searchParams.get('kind'))
        if (!rawKind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Missing required query param: kind. Allowed: ${WORK_LENS_KINDS.join(', ')}`,
          )
        }
        const kind = parseWorkLensKind(rawKind)
        if (!kind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid lens kind '${rawKind}'. Allowed: ${WORK_LENS_KINDS.join(', ')}`,
          )
        }
        const windowDays = parseOptionalPositiveIntParam(
          url.searchParams.get('windowDays'),
          'windowDays',
          1,
          365,
        )
        const minOccurrences = parseOptionalPositiveIntParam(
          url.searchParams.get('minOccurrences'),
          'minOccurrences',
          1,
          100,
        )
        return jsonResponse(service.getLens({ kind, windowDays, minOccurrences }))
      }

      // 18. POST /api/metis/work/checkin
      if (pathname === METIS_WORK_ROUTES.checkin && method === 'POST') {
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
        }
        const outcome = parseWorkLifeCheckInOutcome(body.outcome)
        if (!outcome) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid check-in outcome '${String(body.outcome)}'. Allowed: ${WORK_LIFE_CHECKIN_OUTCOMES.join(', ')}`,
          )
        }
        if (body.note !== undefined && typeof body.note !== 'string') {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'note must be a string')
        }
        const checkInReq: WorkLifeCheckInRequest = {
          workId,
          outcome,
          note: body.note,
          actor: optStr(body.actor),
        }
        return jsonResponse(service.recordLifeCheckIn(checkInReq))
      }

      // 19. POST /api/metis/work/evolve
      if (pathname === METIS_WORK_ROUTES.evolve && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        if (body.propose !== undefined && typeof body.propose !== 'boolean') {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'propose must be a boolean')
        }
        const windowDays = parseOptionalPositiveIntField(body.windowDays, 'windowDays', 1, 365)
        const minOccurrences = parseOptionalPositiveIntField(
          body.minOccurrences,
          'minOccurrences',
          1,
          100,
        )
        const evolveReq: WorkEvolveRequest = {
          propose: body.propose,
          windowDays,
          minOccurrences,
          actor: optStr(body.actor),
        }
        return jsonResponse(await service.evolve(evolveReq))
      }

      return jsonResponse({ ok: false, code: 'NOT_FOUND', error: `Unknown Work route: ${pathname}` }, 404)
    } catch (error) {
      return mapWorkErrorToResponse(error)
    }
  }
}
