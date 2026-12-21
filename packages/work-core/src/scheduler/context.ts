import {
  type AttentionPolicy,
  DEFAULT_ATTENTION_POLICY,
  isReviewBackpressured,
} from '../attention/cards.ts'
import type { WorkRepo } from '../ledger/repo.ts'
import type { WorkStore } from '../ledger/store.ts'
import {
  ALL_MCP_VERBS,
  type CompiledBootContext,
  type ExecutorRole,
  type McpVerb,
  READ_ONLY_MCP_VERBS,
} from '../ports/index.ts'
import {
  type Artifact,
  type ArtifactId,
  type Clock,
  HERITAGE_ARTIFACT_KINDS,
  type ModelTier,
  type Run,
  type RunId,
  type RunKind,
  type RunStatus,
  type Work,
  type WorkId,
  WorkKernelError,
} from '../types.ts'
import { getReadyFrontier } from './frontier.ts'

export type BootContextRole = RunKind | ExecutorRole

export interface BootContextPolicy {
  readonly runKind: RunKind
  readonly executorRole: ExecutorRole
  readonly maxBytes: number
  readonly rotateAtWatermark: number
  readonly allowWorkspaceWrite: boolean
  readonly allowedMcpVerbs: readonly McpVerb[]
  readonly defaultModelTier: ModelTier
}

export const BOOT_CONTEXT_POLICIES: Readonly<Record<RunKind, BootContextPolicy>> = {
  router: {
    runKind: 'router',
    executorRole: 'router',
    maxBytes: 2867, // 2.8 KiB
    rotateAtWatermark: 0.35,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: ALL_MCP_VERBS,
    defaultModelTier: 'cheap_fast',
  },
  execute: {
    runKind: 'execute',
    executorRole: 'worker',
    maxBytes: 4096, // 4.0 KiB
    rotateAtWatermark: 0.6,
    allowWorkspaceWrite: true,
    allowedMcpVerbs: ALL_MCP_VERBS,
    defaultModelTier: 'standard',
  },
  ask: {
    runKind: 'ask',
    executorRole: 'qa',
    maxBytes: 3277, // 3.2 KiB
    rotateAtWatermark: 0.45,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: READ_ONLY_MCP_VERBS,
    defaultModelTier: 'standard',
  },
  audit: {
    runKind: 'audit',
    executorRole: 'auditor',
    maxBytes: 3277, // 3.2 KiB
    rotateAtWatermark: 0.45,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: READ_ONLY_MCP_VERBS,
    defaultModelTier: 'strong_reasoning',
  },
  hygiene: {
    runKind: 'hygiene',
    executorRole: 'auditor',
    maxBytes: 2867, // 2.8 KiB
    rotateAtWatermark: 0.35,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: READ_ONLY_MCP_VERBS,
    defaultModelTier: 'cheap_fast',
  },
}

export function normalizeBootRole(role: BootContextRole): RunKind {
  switch (role) {
    case 'router':
    case 'classifier':
      return 'router'
    case 'execute':
    case 'worker':
      return 'execute'
    case 'ask':
    case 'qa':
      return 'ask'
    case 'audit':
    case 'auditor':
      return 'audit'
    case 'hygiene':
      return 'hygiene'
  }
}

export function getBootContextPolicy(role: BootContextRole): BootContextPolicy {
  return BOOT_CONTEXT_POLICIES[normalizeBootRole(role)]
}

/**
 * UTF-8 safe truncation by Unicode code point (never splits surrogate pairs or
 * exceeds maxBytes in UTF-8 encoding).
 */
export function truncateUtf8(text: string, maxBytes: number, suffix = '…'): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text

  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  if (maxBytes <= suffixBytes) {
    // Fit as many code points from text as possible without suffix
    let out = ''
    let used = 0
    for (const ch of text) {
      const chBytes = Buffer.byteLength(ch, 'utf8')
      if (used + chBytes > maxBytes) break
      out += ch
      used += chBytes
    }
    return out
  }

  const limit = maxBytes - suffixBytes
  let out = ''
  let used = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > limit) break
    out += ch
    used += chBytes
  }
  return `${out}${suffix}`
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

interface ContextSection {
  readonly heading: string
  readonly body: string
  readonly maxBytes: number
  readonly essential?: boolean
}

function packSections(sections: readonly ContextSection[], totalMaxBytes: number): string {
  const parts: string[] = []
  let usedBytes = 0

  for (const section of sections) {
    const body = section.body.trim()
    if (body.length === 0) continue

    const separator = parts.length > 0 ? '\n' : ''
    const sepBytes = Buffer.byteLength(separator, 'utf8')
    const remaining = totalMaxBytes - usedBytes - sepBytes
    if (remaining <= 0) break

    const header = `[${section.heading}]\n`
    const headerBytes = Buffer.byteLength(header, 'utf8')
    if (remaining <= headerBytes + 4) {
      if (!section.essential) continue
      const fitted = truncateUtf8(`${header}${body}`, remaining)
      if (fitted.length > 0) {
        parts.push(fitted)
        usedBytes += sepBytes + Buffer.byteLength(fitted, 'utf8')
      }
      break
    }

    const sectionBudget = Math.min(section.maxBytes, remaining)
    const bodyBudget = sectionBudget - headerBytes
    if (bodyBudget <= 0) continue

    const fittedBody = truncateUtf8(body, bodyBudget)
    const block = `${header}${fittedBody}`
    const blockBytes = Buffer.byteLength(block, 'utf8')
    if (usedBytes + sepBytes + blockBytes > totalMaxBytes) {
      const hardFit = truncateUtf8(block, remaining)
      if (hardFit.length > 0) {
        parts.push(hardFit)
        usedBytes += sepBytes + Buffer.byteLength(hardFit, 'utf8')
      }
      break
    }

    parts.push(block)
    usedBytes += sepBytes + blockBytes
  }

  return truncateUtf8(parts.join('\n'), totalMaxBytes)
}

function isTerminalRunStatus(status: RunStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'rotated'
  )
}

function extractFailedAttempts(repo: WorkRepo, workId: WorkId, limit = 6): string[] {
  const seen = new Set<string>()
  const attempts: string[] = []

  const pushAttempt = (raw: string): void => {
    const cleaned = collapseWhitespace(raw)
    if (cleaned.length === 0) return
    const capped = truncateUtf8(cleaned, 140)
    if (seen.has(capped)) return
    seen.add(capped)
    attempts.push(capped)
  }

  // 1. Failed runs on this work (most recent first)
  const failedRuns = repo.listRuns({ workId, statuses: ['failed'], limit: 8 })
  for (const run of failedRuns) {
    if (run.summary.trim().length > 0) {
      pushAttempt(`${run.id}: ${run.summary}`)
    } else {
      pushAttempt(`${run.id}: failed (${run.executorId})`)
    }
    if (attempts.length >= limit) return attempts
  }

  // 2. Durable failure / rotation / handoff events carrying failedAttempts or error messages
  const events = repo.listEvents({
    workId,
    types: ['run.failed', 'run.rotated', 'run.handoff', 'run.handoff_requested'],
    order: 'desc',
    limit: 20,
  })
  for (const evt of events) {
    const payload = evt.payload
    if (Array.isArray(payload.failedAttempts)) {
      for (const item of payload.failedAttempts) {
        if (typeof item === 'string') {
          pushAttempt(item)
          if (attempts.length >= limit) return attempts
        }
      }
    }
    if (evt.type === 'run.failed') {
      const code = typeof payload.errorCode === 'string' ? payload.errorCode : 'ERR'
      const msg = typeof payload.message === 'string' ? payload.message : ''
      if (msg.length > 0) {
        pushAttempt(`${evt.runId ?? 'run'}[${code}]: ${msg}`)
        if (attempts.length >= limit) return attempts
      }
    }
  }

  // 3. Handoff / note artifacts carrying l2Detail.failedAttempts
  const notes = repo.listArtifacts({ workId, kinds: ['note'], freshness: 'fresh', limit: 6 })
  for (const art of notes) {
    const list = art.l2Detail.failedAttempts
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string') {
          pushAttempt(item)
          if (attempts.length >= limit) return attempts
        }
      }
    }
  }

  return attempts
}

function toArtifactPointer(art: Artifact): CompiledBootContext['artifactPointers'][number] {
  return {
    id: art.id,
    kind: art.kind,
    l1: truncateUtf8(collapseWhitespace(art.l1Summary || art.title), 84),
    freshness: art.freshness,
  }
}

export interface CompileBootContextRequest {
  readonly role: BootContextRole
  readonly workId?: WorkId | null
  readonly focusProjectKey?: string
  readonly recentDialogue?: readonly string[]
  readonly rotatedFromRunId?: RunId | null
  readonly latestExecuteRunId?: RunId | null
  readonly maxBytes?: number
  readonly maxBlockingSpawnsPerRun?: number
  readonly spawnsUsed?: number
  readonly question?: string
  readonly attentionPolicy?: AttentionPolicy
}

export function compileBootContext(
  repo: WorkRepo,
  req: CompileBootContextRequest,
): CompiledBootContext {
  const runKind = normalizeBootRole(req.role)
  const policy = BOOT_CONTEXT_POLICIES[runKind]
  const maxBytes =
    req.maxBytes !== undefined && Number.isFinite(req.maxBytes) && req.maxBytes > 0
      ? Math.min(policy.maxBytes, Math.max(128, Math.trunc(req.maxBytes)))
      : policy.maxBytes

  if (runKind === 'router') {
    return compileRouterContext(repo, policy, maxBytes, req)
  }
  if (runKind === 'hygiene') {
    return compileHygieneContext(repo, policy, maxBytes, req)
  }

  if (!req.workId) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `compileBootContext(role='${req.role}') requires a workId`,
      { role: req.role },
    )
  }
  const work = repo.requireWork(req.workId)

  if (runKind === 'ask') {
    return compileAskContext(repo, work, policy, maxBytes, req)
  }
  if (runKind === 'audit') {
    return compileAuditContext(repo, work, policy, maxBytes, req)
  }
  return compileExecuteContext(repo, work, policy, maxBytes, req)
}

function compileRouterContext(
  repo: WorkRepo,
  policy: BootContextPolicy,
  maxBytes: number,
  req: CompileBootContextRequest,
): CompiledBootContext {
  const attentionPolicy = req.attentionPolicy ?? DEFAULT_ATTENTION_POLICY
  const bp = isReviewBackpressured(repo, attentionPolicy)
  const frontier = getReadyFrontier(repo, {
    focusProjectKey: req.focusProjectKey,
    limit: 8,
  })
  const activeWorks = repo.listWorks({
    statuses: ['active', 'blocked', 'review'],
    limit: 12,
  })
  const freshDecisions = repo.listArtifacts({
    kinds: ['decision', 'lesson'],
    freshness: 'fresh',
    limit: 5,
  })

  const artifactPointers = freshDecisions.map(toArtifactPointer)
  const recallPointers: string[] = []
  for (const art of freshDecisions) {
    recallPointers.push(`art:${art.id}`)
  }
  if (req.rotatedFromRunId) {
    recallPointers.push(`run:${req.rotatedFromRunId}`)
  }

  const workLines: string[] = []
  for (const w of activeWorks) {
    const proj = w.projectKey ? `[${w.projectKey}] ` : ''
    workLines.push(`${w.id} [${w.status}] ${proj}${truncateUtf8(collapseWhitespace(w.title), 56)}`)
  }
  for (const entry of frontier) {
    const proj = entry.work.projectKey ? `[${entry.work.projectKey}] ` : ''
    workLines.push(
      `${entry.work.id} [ready:${entry.computedScore}] ${proj}${truncateUtf8(collapseWhitespace(entry.work.title), 52)}`,
    )
  }

  const focusLines: string[] = []
  if (req.focusProjectKey) {
    focusLines.push(`focusProject=${req.focusProjectKey}`)
  }
  focusLines.push(
    `reviews=${bp.pendingReviews}/${bp.maxPendingReviews}${bp.backpressured ? ' BACKPRESSURED' : ''}`,
  )
  for (const art of freshDecisions) {
    focusLines.push(
      `${art.id}(${art.kind}): ${truncateUtf8(collapseWhitespace(art.l1Summary || art.title), 72)}`,
    )
  }

  // Recent dialogue tail from explicit param or recent inbound/handback events
  const dialogueLines: string[] = []
  if (req.recentDialogue && req.recentDialogue.length > 0) {
    for (const line of req.recentDialogue.slice(-5)) {
      dialogueLines.push(`- ${truncateUtf8(collapseWhitespace(line), 100)}`)
    }
  } else {
    const recentEvents = repo.listEvents({
      types: ['inbound.received', 'run.handback'],
      order: 'desc',
      limit: 4,
    })
    for (const evt of recentEvents.reverse()) {
      const text =
        typeof evt.payload.text === 'string'
          ? evt.payload.text
          : typeof evt.payload.reason === 'string'
            ? evt.payload.reason
            : evt.type
      dialogueLines.push(`- ${evt.actor}: ${truncateUtf8(collapseWhitespace(text), 90)}`)
    }
  }

  const sections: ContextSection[] = [
    {
      heading: 'ROLE',
      body: `router | write=false | rotate@${policy.rotateAtWatermark} | guards: depth<=3 children<=8 spawns<=3 ready<=12`,
      maxBytes: 220,
      essential: true,
    },
    {
      heading: 'FOCUS_AND_DECISIONS',
      body: focusLines.join('\n'),
      maxBytes: 680,
      essential: true,
    },
    {
      heading: 'WORKS',
      body: workLines.length > 0 ? workLines.join('\n') : '(no active/ready works)',
      maxBytes: 1150,
    },
    {
      heading: 'DIALOGUE_TAIL',
      body: dialogueLines.join('\n'),
      maxBytes: 480,
    },
    {
      heading: 'RECALL',
      body: `Lazy-load via work_query/work_recall by ID: ${recallPointers.slice(0, 8).join(', ') || '(none)'}`,
      maxBytes: 240,
      essential: true,
    },
  ]

  const systemBrief = packSections(sections, maxBytes)
  const byteLength = Buffer.byteLength(systemBrief, 'utf8')

  return {
    role: policy.executorRole,
    runKind: 'router',
    maxBytes,
    byteLength,
    rotateAtWatermark: policy.rotateAtWatermark,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: [...policy.allowedMcpVerbs],
    systemBrief,
    workId: null,
    rotatedFromRunId: req.rotatedFromRunId ?? null,
    failedAttempts: [],
    recallPointers,
    artifactPointers,
  }
}

function compileExecuteContext(
  repo: WorkRepo,
  work: Work,
  policy: BootContextPolicy,
  maxBytes: number,
  req: CompileBootContextRequest,
): CompiledBootContext {
  const mount = work.workspaceMountId ? repo.getMount(work.workspaceMountId) : null
  const hasWritableWorkspace = mount !== null && mount.driver !== 'null'
  const allowWorkspaceWrite = policy.allowWorkspaceWrite && hasWritableWorkspace

  const maxSpawns = req.maxBlockingSpawnsPerRun ?? 3
  const spawnsRemaining = Math.max(0, maxSpawns - (req.spawnsUsed ?? 0))

  const failedAttempts = extractFailedAttempts(repo, work.id, 6)

  // 1-hop graph context: blockers, children, parents, contradicts, heritage sources
  const inBlockers = repo
    .listEdges(work.id, { direction: 'in', kind: 'blocks' })
    .map((e) => repo.getWork(e.fromId))
    .filter((w): w is Work => w !== null)
  const children = repo.getDirectChildren(work.id)
  const heritageEdges = repo.listEdges(work.id, { direction: 'out' }).filter(
    (e) => e.kind === 'supersedes' || e.kind === 'discovered_from',
  )

  const graphLines: string[] = []
  for (const b of inBlockers.slice(0, 4)) {
    graphLines.push(`blocker ${b.id} [${b.status}] ${truncateUtf8(collapseWhitespace(b.title), 48)}`)
  }
  for (const c of children.slice(0, 6)) {
    graphLines.push(`child ${c.id} [${c.status}] ${truncateUtf8(collapseWhitespace(c.title), 48)}`)
  }
  for (const edge of heritageEdges.slice(0, 3)) {
    const src = repo.getWork(edge.toId)
    if (src) {
      const hArts = repo.listArtifacts({
        workId: src.id,
        kinds: HERITAGE_ARTIFACT_KINDS,
        limit: 2,
      })
      const artIds = hArts.map((a) => a.id).join(',')
      graphLines.push(
        `heritage(${edge.kind}) ${src.id} [${src.status}]${artIds ? ` arts=${artIds}` : ''}`,
      )
    }
  }

  // Fresh artifacts on this work (pointers only — never raw CAS bodies!)
  const freshArtifacts = repo.listArtifacts({ workId: work.id, freshness: 'fresh', limit: 8 })
  const artifactPointers = freshArtifacts.map(toArtifactPointer)
  const recallPointers: string[] = freshArtifacts.map((a) => `art:${a.id}`)

  // Latest prior run handoff summary (without dumping chat transcripts)
  const priorRuns = repo.listRuns({ workId: work.id, kind: 'execute', limit: 3 })
  const handoffSource =
    (req.rotatedFromRunId ? repo.getRun(req.rotatedFromRunId) : null) ??
    priorRuns.find((r) => r.summary.trim().length > 0) ??
    null
  if (handoffSource) {
    recallPointers.unshift(`run:${handoffSource.id}`)
  }

  const contractLines = [
    `${work.id} [${work.status}] ${truncateUtf8(collapseWhitespace(work.title), 72)}`,
    `autonomy=${work.autonomy} proto=${work.prototypeMode ? 1 : 0} write=${allowWorkspaceWrite} spawnsLeft=${spawnsRemaining}`,
    mount ? `workspace=${mount.driver}:${truncateUtf8(mount.rootPath, 96)}` : 'workspace=none',
  ]
  if (work.summary.trim().length > 0) {
    contractLines.push(`summary: ${truncateUtf8(collapseWhitespace(work.summary), 220)}`)
  }
  if (work.livingSpec.trim().length > 0) {
    contractLines.push(`spec: ${truncateUtf8(collapseWhitespace(work.livingSpec), 640)}`)
  }
  if (work.acceptance.length > 0) {
    contractLines.push(
      `acceptance(Default-FAIL): ${work.acceptance.map((a, i) => `${i + 1}) ${truncateUtf8(collapseWhitespace(a), 90)}`).join(' ; ')}`,
    )
  } else {
    contractLines.push('acceptance(Default-FAIL): verify independently; never self-approve done')
  }

  const artifactLines = artifactPointers.map(
    (p) => `${p.id}|${p.kind}|${p.freshness}|${p.l1}`,
  )

  const sections: ContextSection[] = [
    {
      heading: 'WORK_CONTRACT',
      body: contractLines.join('\n'),
      maxBytes: 1350,
      essential: true,
    },
    {
      heading: 'FAILED_ATTEMPTS',
      body:
        failedAttempts.length > 0
          ? failedAttempts.map((a) => `- DO NOT REPEAT: ${a}`).join('\n')
          : '',
      maxBytes: 760,
      essential: failedAttempts.length > 0,
    },
    {
      heading: 'GRAPH_1HOP',
      body: graphLines.join('\n'),
      maxBytes: 560,
    },
    {
      heading: 'HANDOFF',
      body: handoffSource
        ? `from=${handoffSource.id} (${handoffSource.status}): ${truncateUtf8(collapseWhitespace(handoffSource.summary), 520)}`
        : '',
      maxBytes: 600,
    },
    {
      heading: 'ARTIFACTS_CAS',
      body: artifactLines.join('\n'),
      maxBytes: 620,
    },
    {
      heading: 'RULES',
      body: `rotate@${policy.rotateAtWatermark}; out-of-scope -> work_mutate(op=handback); fetch bodies via work_recall`,
      maxBytes: 180,
      essential: true,
    },
  ]

  const systemBrief = packSections(sections, maxBytes)
  const byteLength = Buffer.byteLength(systemBrief, 'utf8')

  return {
    role: policy.executorRole,
    runKind: 'execute',
    maxBytes,
    byteLength,
    rotateAtWatermark: policy.rotateAtWatermark,
    allowWorkspaceWrite,
    allowedMcpVerbs: [...policy.allowedMcpVerbs],
    systemBrief,
    workId: work.id,
    rotatedFromRunId: req.rotatedFromRunId ?? null,
    failedAttempts,
    recallPointers,
    artifactPointers,
  }
}

function compileAskContext(
  repo: WorkRepo,
  work: Work,
  policy: BootContextPolicy,
  maxBytes: number,
  req: CompileBootContextRequest,
): CompiledBootContext {
  // Mechanically enforce read-only Q&A: NEVER write workspace, NEVER work_mutate, NEVER dump execution transcripts!
  const latestExecuteRun =
    (req.latestExecuteRunId ? repo.getRun(req.latestExecuteRunId) : null) ??
    repo.listRuns({ workId: work.id, kind: 'execute', limit: 1 })[0] ??
    null

  const decisions = repo.listArtifacts({
    workId: work.id,
    kinds: ['decision'],
    freshness: 'fresh',
    limit: 2,
  })
  const finalArtifacts = repo.listArtifacts({
    workId: work.id,
    kinds: ['diff', 'proof', 'spec'],
    freshness: 'fresh',
    limit: 5,
  })
  const qaNotes = repo.listArtifacts({
    workId: work.id,
    kinds: ['note'],
    freshness: 'fresh',
    limit: 2,
  })

  const combinedArtifacts = [...decisions, ...finalArtifacts, ...qaNotes].slice(0, 8)
  const artifactPointers = combinedArtifacts.map(toArtifactPointer)

  const recallPointers: string[] = []
  if (latestExecuteRun) {
    recallPointers.push(`run:${latestExecuteRun.id}`)
  }
  if (req.rotatedFromRunId) {
    recallPointers.push(`run:${req.rotatedFromRunId}`)
  }
  for (const art of combinedArtifacts) {
    recallPointers.push(`art:${art.id}`)
  }

  const workLines = [
    `${work.id} [${work.status}] ${truncateUtf8(collapseWhitespace(work.title), 72)}`,
    work.summary.trim().length > 0
      ? `summary: ${truncateUtf8(collapseWhitespace(work.summary), 240)}`
      : '',
    work.livingSpec.trim().length > 0
      ? `spec: ${truncateUtf8(collapseWhitespace(work.livingSpec), 360)}`
      : '',
  ].filter((l) => l.length > 0)

  const decisionLines = decisions.map((d) => {
    const rationale =
      typeof d.l2Detail.rationale === 'string' && d.l2Detail.rationale.length > 0
        ? d.l2Detail.rationale
        : d.l1Summary || d.title
    return `${d.id}: ${truncateUtf8(collapseWhitespace(rationale), 280)}`
  })

  const pointerLines = [...finalArtifacts, ...qaNotes].map(
    (a) => `${a.id}|${a.kind}|${truncateUtf8(collapseWhitespace(a.l1Summary || a.title), 88)}`,
  )

  const recallBodyLines = [
    latestExecuteRun
      ? `execRun=${latestExecuteRun.id} (${latestExecuteRun.status}, wm=${latestExecuteRun.contextWatermark.toFixed(2)}) -> use work_recall(op=events,id=${latestExecuteRun.id})`
      : 'execRun=none',
    'Out-of-scope mutation? Call work_signal(op=andon) or request handback; NEVER mutate.',
  ]
  if (req.question && req.question.trim().length > 0) {
    recallBodyLines.unshift(`question: ${truncateUtf8(collapseWhitespace(req.question), 180)}`)
  }

  const sections: ContextSection[] = [
    {
      heading: 'ROLE',
      body: `ask(READ-ONLY) | write=false | verbs=work_query,work_recall,work_signal (work_mutate STRIPPED) | rotate@${policy.rotateAtWatermark}`,
      maxBytes: 200,
      essential: true,
    },
    {
      heading: 'WORK_SUMMARY',
      body: workLines.join('\n'),
      maxBytes: 820,
      essential: true,
    },
    {
      heading: 'DECISION_RATIONALE',
      body: decisionLines.join('\n'),
      maxBytes: 760,
    },
    {
      heading: 'ARTIFACT_POINTERS',
      body: pointerLines.join('\n'),
      maxBytes: 820,
    },
    {
      heading: 'RECALL_POINTERS',
      body: recallBodyLines.join('\n'),
      maxBytes: 560,
      essential: true,
    },
  ]

  const systemBrief = packSections(sections, maxBytes)
  const byteLength = Buffer.byteLength(systemBrief, 'utf8')

  return {
    role: 'qa',
    runKind: 'ask',
    maxBytes,
    byteLength,
    rotateAtWatermark: policy.rotateAtWatermark,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: [...READ_ONLY_MCP_VERBS],
    systemBrief,
    workId: work.id,
    rotatedFromRunId: req.rotatedFromRunId ?? null,
    failedAttempts: [],
    recallPointers,
    artifactPointers,
  }
}

function compileAuditContext(
  repo: WorkRepo,
  work: Work,
  policy: BootContextPolicy,
  maxBytes: number,
  req: CompileBootContextRequest,
): CompiledBootContext {
  const failedAttempts = extractFailedAttempts(repo, work.id, 4)
  const artifacts = repo.listArtifacts({
    workId: work.id,
    kinds: ['diff', 'proof', 'decision', 'spec'],
    freshness: 'fresh',
    limit: 6,
  })
  const artifactPointers = artifacts.map(toArtifactPointer)
  const recallPointers = artifacts.map((a) => `art:${a.id}`)

  const sections: ContextSection[] = [
    {
      heading: 'ROLE',
      body: `audit(READ-ONLY) | write=false | Default-FAIL independent review | rotate@${policy.rotateAtWatermark}`,
      maxBytes: 180,
      essential: true,
    },
    {
      heading: 'WORK',
      body: [
        `${work.id} [${work.status}] ${truncateUtf8(collapseWhitespace(work.title), 72)}`,
        work.acceptance.length > 0
          ? `acceptance: ${work.acceptance.join(' ; ')}`
          : 'acceptance: (none recorded)',
        work.livingSpec ? `spec: ${truncateUtf8(collapseWhitespace(work.livingSpec), 480)}` : '',
      ]
        .filter((l) => l.length > 0)
        .join('\n'),
      maxBytes: 1100,
      essential: true,
    },
    {
      heading: 'FAILED_ATTEMPTS',
      body: failedAttempts.map((f) => `- ${f}`).join('\n'),
      maxBytes: 560,
    },
    {
      heading: 'EVIDENCE_POINTERS',
      body: artifactPointers.map((p) => `${p.id}|${p.kind}|${p.l1}`).join('\n'),
      maxBytes: 880,
    },
  ]

  const systemBrief = packSections(sections, maxBytes)
  const byteLength = Buffer.byteLength(systemBrief, 'utf8')

  return {
    role: 'auditor',
    runKind: 'audit',
    maxBytes,
    byteLength,
    rotateAtWatermark: policy.rotateAtWatermark,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: [...READ_ONLY_MCP_VERBS],
    systemBrief,
    workId: work.id,
    rotatedFromRunId: req.rotatedFromRunId ?? null,
    failedAttempts,
    recallPointers,
    artifactPointers,
  }
}

function compileHygieneContext(
  repo: WorkRepo,
  policy: BootContextPolicy,
  maxBytes: number,
  req: CompileBootContextRequest,
): CompiledBootContext {
  const bp = isReviewBackpressured(repo, req.attentionPolicy ?? DEFAULT_ATTENTION_POLICY)
  const counts = repo.countWorksByStatus()
  const active = repo.listWorks({
    statuses: ['shaping', 'ready', 'active', 'blocked', 'review'],
    limit: 20,
  })
  const staleWorks = active.filter((w) => w.traits.stale === true)
  const ttlWorks = active.filter((w) => w.ttlAt !== null)

  const sections: ContextSection[] = [
    {
      heading: 'ROLE',
      body: `hygiene(READ-ONLY) | write=false | rotate@${policy.rotateAtWatermark}`,
      maxBytes: 160,
      essential: true,
    },
    {
      heading: 'STATE',
      body: `counts: shaping=${counts.shaping} ready=${counts.ready} active=${counts.active} blocked=${counts.blocked} review=${counts.review} done=${counts.done} | backpressured=${bp.backpressured}`,
      maxBytes: 320,
      essential: true,
    },
    {
      heading: 'STALE_AND_TTL',
      body: [
        ...staleWorks.slice(0, 8).map((w) => `stale ${w.id} ${truncateUtf8(w.title, 48)}`),
        ...ttlWorks.slice(0, 8).map((w) => `ttl(${w.ttlAt}) ${w.id} ${truncateUtf8(w.title, 44)}`),
      ].join('\n'),
      maxBytes: 1800,
    },
  ]

  const systemBrief = packSections(sections, maxBytes)
  const byteLength = Buffer.byteLength(systemBrief, 'utf8')

  return {
    role: 'auditor',
    runKind: 'hygiene',
    maxBytes,
    byteLength,
    rotateAtWatermark: policy.rotateAtWatermark,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: [...READ_ONLY_MCP_VERBS],
    systemBrief,
    workId: null,
    rotatedFromRunId: req.rotatedFromRunId ?? null,
    failedAttempts: [],
    recallPointers: staleWorks.map((w) => `wrk:${w.id}`),
    artifactPointers: [],
  }
}

// ============================================================================
// Watermark-Triggered State-Rebuilt Run Rotation (Zero Lossy Compaction!)
// ============================================================================

export interface RotateRunKernelLike {
  readonly store: WorkStore
  readonly repo: WorkRepo
  readonly clock: Clock
}

export interface RunHandoffNotes {
  readonly summary?: string
  readonly establishedFacts?: readonly string[]
  readonly failedAttempts?: readonly string[]
  readonly openQuestions?: readonly string[]
  readonly nextAtomicGoal?: string
}

export interface RotateRunOptions {
  readonly watermark?: number
  readonly threshold?: number
  readonly force?: boolean
  readonly closeStatus?: 'rotated' | 'completed'
  readonly initialStatus?: 'queued' | 'running'
  readonly newRunStatus?: RunStatus
  readonly executorId?: string
  readonly actor?: string
  readonly handoffSummary?: string
  readonly handoff?: RunHandoffNotes
  readonly focusProjectKey?: string
  readonly recentDialogue?: readonly string[]
}

export interface PendingRunInputRecord {
  readonly inputSeq: number
  readonly eventSeq: number
  readonly from: 'human' | 'kernel' | 'channel'
  readonly actor?: string
  readonly text: string
  readonly priority: 'normal' | 'interrupt'
  readonly attachmentIds: readonly ArtifactId[]
  readonly channelId: string | null
  readonly threadKey: string | null
  readonly ts: string
}

export interface RotateRunResult {
  readonly rotated: boolean
  readonly reason: 'watermark_reached' | 'forced' | 'below_watermark' | 'already_terminal'
  readonly threshold: number
  readonly watermark: number
  readonly previousRun: Run
  readonly newRun: Run | null
  readonly bootContext: CompiledBootContext | null
  readonly handoffArtifact: Artifact | null
  readonly reboundSubscriptions: number
  readonly pendingUnreadInputs: readonly PendingRunInputRecord[]
}

export function readPendingRunInputsFromRepo(
  repo: WorkRepo,
  runId: RunId,
): PendingRunInputRecord[] {
  const run = repo.requireRun(runId)
  if (run.inputsDelivered <= run.inputsRead) return []

  const events = repo.listEvents({
    runId,
    type: 'run.input_delivered',
    order: 'asc',
  })

  const pending: PendingRunInputRecord[] = []
  for (const evt of events) {
    const rawSeq = Number(evt.payload.inputSeq)
    if (!Number.isSafeInteger(rawSeq)) continue
    if (rawSeq <= run.inputsRead || rawSeq > run.inputsDelivered) continue

    const rawFrom = evt.payload.from
    const from: 'human' | 'kernel' | 'channel' =
      rawFrom === 'human' || rawFrom === 'kernel' || rawFrom === 'channel' ? rawFrom : 'channel'
    const priority: 'normal' | 'interrupt' =
      evt.payload.priority === 'interrupt' ? 'interrupt' : 'normal'
    const attachmentIds = Array.isArray(evt.payload.attachmentIds)
      ? evt.payload.attachmentIds.filter((v): v is ArtifactId => typeof v === 'string')
      : []

    pending.push({
      inputSeq: rawSeq,
      eventSeq: evt.seq,
      from,
      actor: evt.actor,
      text: typeof evt.payload.text === 'string' ? evt.payload.text : '',
      priority,
      attachmentIds,
      channelId: typeof evt.payload.channelId === 'string' ? evt.payload.channelId : null,
      threadKey: typeof evt.payload.threadKey === 'string' ? evt.payload.threadKey : null,
      ts: evt.ts,
    })
  }

  pending.sort((a, b) => a.inputSeq - b.inputSeq)
  return pending
}

export function rotateRunIfNeeded(
  kernel: RotateRunKernelLike,
  runId: RunId,
  opts: RotateRunOptions = {},
): RotateRunResult {
  const policy = getBootContextPolicy(kernel.repo.requireRun(runId).kind)
  const threshold = opts.threshold ?? policy.rotateAtWatermark
  const actor = opts.actor ?? 'kernel:rotator'

  return kernel.store.transaction(() => {
    let run = kernel.repo.requireRun(runId)

    if (opts.watermark !== undefined) {
      if (!Number.isFinite(opts.watermark)) {
        throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid watermark: ${String(opts.watermark)}`)
      }
      const clamped = Math.min(1, Math.max(0, opts.watermark))
      run = kernel.repo.updateRun(runId, { contextWatermark: clamped })
    }

    const watermark = run.contextWatermark
    if (isTerminalRunStatus(run.status)) {
      return {
        rotated: false,
        reason: 'already_terminal',
        threshold,
        watermark,
        previousRun: run,
        newRun: null,
        bootContext: null,
        handoffArtifact: null,
        reboundSubscriptions: 0,
        pendingUnreadInputs: [],
      }
    }

    if (!opts.force && watermark < threshold) {
      return {
        rotated: false,
        reason: 'below_watermark',
        threshold,
        watermark,
        previousRun: run,
        newRun: null,
        bootContext: null,
        handoffArtifact: null,
        reboundSubscriptions: 0,
        pendingUnreadInputs: [],
      }
    }

    const handoffSummary =
      opts.handoffSummary ??
      opts.handoff?.summary ??
      (run.summary.trim().length > 0
        ? run.summary
        : `Rotated ${run.kind} run ${run.id} at watermark ${watermark.toFixed(2)}`)

    const handoffDetail: Record<string, unknown> = {
      rotatedFromRunId: run.id,
      watermark,
      threshold,
      summary: handoffSummary,
      establishedFacts: opts.handoff?.establishedFacts ?? [],
      failedAttempts: opts.handoff?.failedAttempts ?? [],
      openQuestions: opts.handoff?.openQuestions ?? [],
      nextAtomicGoal: opts.handoff?.nextAtomicGoal ?? '',
    }

    let handoffArtifact: Artifact | null = null
    if (run.workId !== null) {
      handoffArtifact = kernel.repo.createArtifact({
        workId: run.workId,
        runId: run.id,
        kind: 'note',
        title: `Run handoff (${run.id})`,
        content: JSON.stringify(handoffDetail, null, 2),
        l1Summary: truncateUtf8(collapseWhitespace(handoffSummary), 160),
        l2Detail: handoffDetail,
      })
    }

    const pendingUnreadInputs = readPendingRunInputsFromRepo(kernel.repo, run.id)
    const closeStatus = opts.closeStatus ?? 'rotated'
    const previousRun = kernel.repo.updateRun(run.id, {
      status: closeStatus,
      summary: handoffSummary,
      contextWatermark: watermark,
      endedAt: kernel.clock.nowIso(),
    })

    const initialStatus: RunStatus = opts.initialStatus ?? opts.newRunStatus ?? 'queued'
    let newRun = kernel.repo.createRun({
      workId: run.workId,
      kind: run.kind,
      executorId: opts.executorId ?? run.executorId,
      status: initialStatus,
      summary: `Rotated from ${run.id}`,
    })

    // Atomically carry over unread inputs onto newRun inside the same SQLite transaction
    // so a crash or startNewRun:false NEVER loses unread human/channel inputs!
    const carriedPendingInputs: PendingRunInputRecord[] = []
    for (let idx = 0; idx < pendingUnreadInputs.length; idx += 1) {
      const unread = pendingUnreadInputs[idx]!
      const carriedInputSeq = idx + 1
      const carriedEvent = kernel.repo.appendEvent({
        workId: newRun.workId,
        runId: newRun.id,
        actor: unread.actor ?? unread.from,
        type: 'run.input_delivered',
        payload: {
          inputSeq: carriedInputSeq,
          from: unread.from,
          text: unread.text,
          priority: unread.priority,
          attachmentIds: unread.attachmentIds,
          channelId: unread.channelId,
          threadKey: unread.threadKey,
          carriedOverFromRunId: run.id,
          carriedOverFromInputSeq: unread.inputSeq,
          carriedOverFromEventSeq: unread.eventSeq,
        },
      })
      carriedPendingInputs.push({
        inputSeq: carriedInputSeq,
        eventSeq: carriedEvent.seq,
        from: unread.from,
        actor: unread.actor ?? unread.from,
        text: unread.text,
        priority: unread.priority,
        attachmentIds: unread.attachmentIds,
        channelId: unread.channelId,
        threadKey: unread.threadKey,
        ts: carriedEvent.ts,
      })
    }
    if (carriedPendingInputs.length > 0) {
      newRun = kernel.repo.updateRun(newRun.id, {
        inputsDelivered: carriedPendingInputs.length,
      })
    }

    const reboundSubscriptions = kernel.repo.rebindSubscriptionsRun(run.id, newRun.id)

    kernel.repo.appendEvent({
      workId: run.workId,
      runId: run.id,
      actor,
      type: 'run.rotated',
      payload: {
        previousRunId: run.id,
        newRunId: newRun.id,
        closeStatus,
        watermark,
        threshold,
        handoffSummary,
        handoffArtifactId: handoffArtifact?.id ?? null,
        failedAttempts: opts.handoff?.failedAttempts ?? [],
        establishedFacts: opts.handoff?.establishedFacts ?? [],
        nextAtomicGoal: opts.handoff?.nextAtomicGoal ?? '',
        reboundSubscriptions,
        unreadInputCount: carriedPendingInputs.length,
      },
    })

    kernel.repo.appendEvent({
      workId: newRun.workId,
      runId: newRun.id,
      actor,
      type: 'run.created',
      payload: {
        kind: newRun.kind,
        status: newRun.status,
        executorId: newRun.executorId,
        rotatedFromRunId: run.id,
      },
    })

    const bootContext = compileBootContext(kernel.repo, {
      role: newRun.kind,
      workId: newRun.workId,
      rotatedFromRunId: run.id,
      focusProjectKey: opts.focusProjectKey,
      recentDialogue: opts.recentDialogue,
    })

    return {
      rotated: true,
      reason: opts.force ? 'forced' : 'watermark_reached',
      threshold,
      watermark,
      previousRun,
      newRun,
      bootContext,
      handoffArtifact,
      reboundSubscriptions,
      pendingUnreadInputs: carriedPendingInputs,
    }
  })
}
