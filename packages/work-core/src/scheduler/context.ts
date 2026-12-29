import { createHash } from 'node:crypto'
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
  type WorkStatus,
} from '../types.ts'
import { computeParentProgress, getReadyFrontier } from './frontier.ts'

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
      body: `rotate@${policy.rotateAtWatermark}; signal stage transitions via work_signal; fetch bodies via work_recall`,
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
    'Out-of-scope mutation? Call work_signal(op=needs_input) to escalate; NEVER mutate.',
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
    statuses: ['shaping', 'plan_review', 'ready', 'active', 'blocked', 'review'],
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
      body: `counts: shaping=${counts.shaping} plan_review=${counts.plan_review} ready=${counts.ready} active=${counts.active} blocked=${counts.blocked} review=${counts.review} done=${counts.done} | backpressured=${bp.backpressured}`,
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

// ============================================================================
// Unified Session Execution Context Compiler & Wire Envelope Helpers
// ============================================================================

export const DEFAULT_SESSION_WORK_CONTEXT_MAX_BYTES = 3_600
export const DEFAULT_SESSION_WORK_DELTA_MAX_BYTES = 1_600

export const WORK_EXECUTION_CONTEXT_KINDS = [
  'work_snapshot',
  'work_transition',
  'work_delta',
  'review_feedback',
  'missing_outputs_nudge',
  'shaping_contract_nudge',
  'integration_rebase',
  'in_place_attribution',
  'host_restart_recovery',
] as const

export type WorkExecutionContextKind = (typeof WORK_EXECUTION_CONTEXT_KINDS)[number]

export interface SessionWorkReviewFeedbackInput {
  readonly round: number
  readonly maxRounds: number
  readonly reviewArtifactId?: ArtifactId | string | null
  readonly verdict?: string | null
  readonly summary?: string | null
  readonly findings?: readonly string[]
}

export interface SessionWorkIntegrationRebaseInput {
  readonly attempt: number
  readonly maxAttempts: number
  readonly targetBranch: string
  readonly conflictPaths: readonly string[]
  readonly driftPaths?: readonly string[]
  readonly recentLandedSummary?: string | null
}

export interface SessionWorkInPlaceAttributionInput {
  readonly attempt: number
  readonly maxAttempts: number
  readonly reason: 'undeclared_shell_delta' | 'unattributed_shared_dirty'
  readonly undeclaredPaths: readonly string[]
  readonly explicitPaths?: readonly string[]
  readonly peerWorks?: ReadonlyArray<{ readonly id: string; readonly title: string }>
}

export interface SessionWorkRestartRecoverySubagentOutcome {
  readonly childSessionId: string
  readonly roleId: string
  readonly title?: string
  readonly status: 'completed' | 'error' | 'cancelled'
  readonly excerpt?: string
}

export interface SessionWorkRestartRecoveryInput {
  readonly cause: 'planned_drain' | 'crash'
  readonly interruptedStage: 'shaping' | 'plan_review' | 'active' | 'review'
  readonly previousRunId: string
  readonly attempt: number
  readonly maxAttempts: number
  readonly workspaceDirtySummary?: string
  readonly subagentOutcomes?: readonly SessionWorkRestartRecoverySubagentOutcome[]
  readonly preserveShapingBeat1Guard?: boolean
}

export interface CompileSessionWorkContextOptions {
  readonly roleId?: string | null
  readonly archetype?: string | null
  readonly workRole?: string | null
  readonly kind?: WorkExecutionContextKind
  readonly fromStage?: WorkStatus | string | null
  readonly transitionReason?: string | null
  readonly handoffSummary?: string | null
  readonly reviewFeedback?: SessionWorkReviewFeedbackInput
  readonly integrationRebase?: SessionWorkIntegrationRebaseInput
  readonly inPlaceAttribution?: SessionWorkInPlaceAttributionInput
  readonly restartRecovery?: SessionWorkRestartRecoveryInput
  readonly missingOutputs?: readonly string[]
  readonly shapingViolations?: readonly string[]
  readonly shapingNudgeMode?: 'pre_gate' | 'mermaid_repair'
  readonly maxBytes?: number
  readonly workspacePathOverride?: string | null
}

export interface CompiledSessionWorkContext {
  readonly workId: WorkId
  readonly revision: number
  readonly stage: WorkStatus
  readonly roleId: string | null
  readonly kind: WorkExecutionContextKind
  readonly text: string
  readonly byteLength: number
  readonly maxBytes: number
  readonly hash: string
  readonly sections: readonly string[]
  readonly artifactCount: number
  readonly blockerCount: number
  readonly truncated: boolean
}

function isReviewerContext(
  roleId: string | null,
  workRole: string | null,
  archetype: string | null,
): boolean {
  const normArch = archetype?.trim().toLowerCase() ?? ''
  if (normArch.length > 0) return normArch === 'reviewer'
  const normRole = roleId?.trim().toLowerCase() ?? ''
  const normWorkRole = workRole?.trim().toLowerCase() ?? ''
  return normRole === 'reviewer' || normWorkRole === 'audit' || normWorkRole === 'auditor' || normWorkRole === 'reviewer'
}

function buildSizingCeremonySuffix(work: Work, isReviewer: boolean): string {
  if (isReviewer || !work.sizingTier) return ''
  if (work.sizingTier === 'atomic') {
    return ' Sizing `atomic`: skip heavyweight planning prose, make the minimal surgical change, and verify directly with targeted tests.'
  }
  if (work.sizingTier === 'epic' && (work.status === 'shaping' || work.status === 'plan_review' || work.status === 'ready')) {
    return ' Sizing `epic`: compare distinct architectural directions before locking and decompose into parallelizable milestone children via `propose_split` when appropriate.'
  }
  return ''
}

function buildStageDirective(
  work: Work,
  kind: WorkExecutionContextKind,
  roleId: string | null,
  workRole: string | null,
  archetype: string | null,
  opts: CompileSessionWorkContextOptions,
): string {
  const normArch = archetype?.trim().toLowerCase() ?? ''
  const normRole = roleId?.trim().toLowerCase() ?? ''
  const normWorkRole = workRole?.trim().toLowerCase() ?? ''
  const isPlanner =
    normArch.length > 0
      ? normArch === 'planner'
      : normRole === 'planner' || normWorkRole === 'plan' || normWorkRole === 'planner'
  const isExplorer =
    normArch.length > 0
      ? normArch === 'explorer'
      : normRole === 'explorer' || normWorkRole === 'ask' || normWorkRole === 'explorer'
  const isReviewer = isReviewerContext(roleId, workRole, archetype)

  if (kind === 'review_feedback') {
    const fb = opts.reviewFeedback
    const isSpecPolish =
      isPlanner || work.status === 'plan_review' || work.status === 'shaping'
    const roundLabel = fb ? `${fb.round}/${fb.maxRounds}` : isSpecPolish ? '1/2' : '1/3'
    const artRef = fb?.reviewArtifactId ? ` (review ${fb.reviewArtifactId})` : ''
    if (isSpecPolish) {
      return `Spec review polish round ${roundLabel}${artRef}: for purely objective technical/architectural gaps preserving agreed user requirements, persist the revised spec via work_signal(op="report_artifact", artifactKind="spec", path="specs/<slug>.md", content=..., l2={envelopeKind:"spec_brief_v2",...}) + work_signal(op="update_spec"), then call work_signal(op="stage_ready", targetStage="plan_review"). If fixing a finding changes or revisits agreed requirements/UX/scope, NEVER alter consensus silently — call work_signal(op="needs_input", summary=...) to realign in shaping.`
    }
    return `Auto-rework round ${roundLabel}${artRef}: fix the blocking defects in the review report, re-run verification, then call work_signal(op="stage_ready", targetStage="review").`
  }

  if (kind === 'missing_outputs_nudge') {
    if (isPlanner || work.status === 'shaping' || work.status === 'plan_review') {
      return 'Required planning specification is still missing. Persist the executable spec via work_signal(op="report_artifact", artifactKind="spec", path="specs/<slug>.md", content=..., l2={envelopeKind:"spec_brief_v2",...}) + work_signal(op="update_spec"), then call work_signal(op="stage_ready", targetStage="plan_review").'
    }
    return 'Required expectedOutputs are still missing. Produce and verify all missing deliverables, then call work_signal(op="stage_ready", targetStage="review").'
  }

  if (kind === 'shaping_contract_nudge') {
    const violations = (opts.shapingViolations ?? [])
      .map((v) => collapseWhitespace(v))
      .filter((v) => v.length > 0)
    const violationHint =
      violations.length > 0
        ? ` (${truncateUtf8(violations.join('; '), 120)})`
        : ''
    if (opts.shapingNudgeMode === 'mermaid_repair') {
      return `Conversational Mermaid syntax check failed${violationHint}. Fix the Mermaid diagram syntax (no HTML tags like <br>, valid Mermaid header/edges), re-output the corrected diagram cleanly, and pause for human confirmation via work_signal(op="needs_input", summary=...) — DO NOT call work_signal(op="stage_ready", targetStage="plan_review") until the user confirms.`
    }
    return `Shaping contract pre-gate failed${violationHint}. Fix all violations and re-submit via work_signal(op="report_artifact", artifactKind="spec", path="specs/<slug>.md", content=..., l2={envelopeKind:"spec_brief_v2",...}) + work_signal(op="update_spec", ...), then call work_signal(op="stage_ready", targetStage="plan_review").`
  }

  if (kind === 'integration_rebase') {
    const rb = opts.integrationRebase
    const attemptLabel = rb ? `${rb.attempt}/${rb.maxAttempts}` : '1/2'
    const target = rb?.targetBranch || 'main'
    return `Integration rebase attempt ${attemptLabel}: rebase your isolated branch onto \`${target}\` inside this worktree, resolve conflicts cleanly, re-run verification tests, and call work_signal(op="stage_ready", targetStage="review"). NEVER touch the main worktree or delete this worktree.`
  }

  if (kind === 'in_place_attribution') {
    const attr = opts.inPlaceAttribution
    const attemptLabel = attr ? `${attr.attempt}/${attr.maxAttempts}` : '1/1'
    return `In-place attribution & cleanup round ${attemptLabel}: inspect git status/diff for the listed dirty files, delete any temporary debug/scratch files YOU created (NEVER delete or revert files belonging to the human or concurrent peer works), report ALL real deliverable file paths for this work via work_signal(op="report_artifact", artifactKind="proof", title="Delivery Brief", l2={envelopeKind:"delivery_brief_v2", cohorts:[{title,intent,paths:[...]}], verifications:[...]}), then call work_signal(op="stage_ready", targetStage="review").`
  }

  if (kind === 'host_restart_recovery') {
    const rec = opts.restartRecovery
    const causeLabel = rec?.cause === 'planned_drain' ? 'planned host restart (drain & park)' : 'unexpected host crash/restart'
    const attemptLabel = rec ? `${rec.attempt}/${rec.maxAttempts}` : '1/2'
    const stageLabel = rec?.interruptedStage ?? work.status
    const shapingGuard =
      stageLabel === 'shaping' && rec?.preserveShapingBeat1Guard
        ? ' IMPORTANT: This work is in shaping alignment; do NOT skip human confirmation or emit stage_ready(targetStage="plan_review") until the human has confirmed the design/decisions.'
        : ''
    return `Host restart recovery (${causeLabel}, interruptedStage=${stageLabel}, attempt ${attemptLabel}): FIRST verify real workspace state via git status / git diff or checking target files before taking further actions; NEVER blindly re-run destructive commands or duplicate already-completed side effects.${shapingGuard}`
  }

  let baseDirective: string
  switch (work.status) {
    case 'shaping':
      baseDirective = isPlanner
        ? 'Clarify requirements and design with the user, persist spec via work_signal(op="update_spec") and work_signal(op="report_artifact", artifactKind="spec", path="specs/<slug>.md", content=..., l2={envelopeKind:"spec_brief_v2",...}), then call work_signal(op="stage_ready", targetStage="plan_review").'
        : 'Work is in shaping: clarify scope, acceptance criteria, and deliverables before implementation.'
      break
    case 'plan_review':
      baseDirective = isReviewer
        ? 'Blind independent read-only spec audit (author handoff prose stripped): recall the full L3 spec via work_recall(op="artifact", targetId=..., layer="l3"), verify referenced file paths/symbols against real files, check ADR boundaries, schema/migration/concurrency safety, failure modes, and verification commands. Submit verdict="changes_requested" for technical defects, verdict="ambiguous" for unresolved product/UX tradeoffs, or verdict="approved" if ready for human sign-off via work_signal(op="report_artifact", artifactKind="review", verdict=..., summary=..., l2={envelopeKind:"review_brief_v2",...}).'
        : isPlanner
          ? 'Work is in plan_review awaiting independent spec audit or human sign-off; only modify the spec when addressing review_feedback or if human resumes discussion.'
          : 'Work is in plan_review awaiting spec audit and explicit human approval before entering ready.'
      break
    case 'ready':
      baseDirective =
        'Work is ready for execution handoff; inspect the living spec and L1 artifacts before modifying files.'
      break
    case 'active':
      if (isExplorer) {
        baseDirective =
          'Complete read-only research, save the report via work_signal(op="report_artifact", artifactKind="digest", ...), then call work_signal(op="stage_ready", targetStage="review").'
      } else {
        baseDirective =
          'Implement against the living spec and acceptance criteria, run real build/typecheck/tests, and call work_signal(op="stage_ready", targetStage="review") when self-checks pass.'
      }
      break
    case 'review':
      baseDirective = isReviewer
        ? 'Blind independent read-only audit (author handoff prose stripped): verify strictly against acceptance criteria, spec invariants, attributed diff, and real test proofs, then call work_signal(op="report_artifact", artifactKind="review", verdict="approved"|"changes_requested"|"ambiguous", summary=..., l2={envelopeKind:"review_brief_v2",...}).'
        : 'Work is currently under review; inspect review artifacts or await verdict.'
      break
    case 'blocked':
      baseDirective =
        'Work is blocked; inspect upstream blockers or request human input via work_signal(op="needs_input").'
      break
    default:
      baseDirective = `Work is terminal (${work.status}); treat as read-only reference unless reopened.`
      break
  }

  const sizingSuffix = buildSizingCeremonySuffix(work, isReviewer)
  const fullDirective = `${baseDirective}${sizingSuffix}`

  if (kind === 'work_transition' && opts.fromStage && opts.fromStage !== work.status) {
    const reasonSuffix = opts.transitionReason ? ` (reason: ${collapseWhitespace(opts.transitionReason)})` : ''
    return `Stage transitioned: ${opts.fromStage} -> ${work.status}${reasonSuffix}. ${fullDirective}`
  }

  return fullDirective
}

interface ExtractedExecutionContractSlice {
  readonly id: string
  readonly paths: readonly string[]
  readonly intent: string
}

interface ExtractedExecutionContract {
  readonly invariants: readonly string[]
  readonly slices: readonly ExtractedExecutionContractSlice[]
  readonly catastropheTriggers: readonly string[]
}

function readCleanContractStrings(raw: unknown, maxItems: number): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = collapseWhitespace(item)
    if (clean.length > 0) {
      out.push(clean)
      if (out.length >= maxItems) break
    }
  }
  return out
}

function extractExecutionContractFromSpec(
  artifact: Artifact | null,
): ExtractedExecutionContract | null {
  if (
    !artifact ||
    artifact.kind !== 'spec' ||
    !artifact.l2Detail ||
    typeof artifact.l2Detail !== 'object' ||
    Array.isArray(artifact.l2Detail)
  ) {
    return null
  }
  const rec = artifact.l2Detail as Record<string, unknown>
  const invariants = readCleanContractStrings(rec.invariants, 8)
  const catastropheTriggers = readCleanContractStrings(rec.catastropheTriggers, 6)
  const slices: ExtractedExecutionContractSlice[] = []
  if (Array.isArray(rec.slices)) {
    for (const rawSlice of rec.slices) {
      if (!rawSlice || typeof rawSlice !== 'object' || Array.isArray(rawSlice)) continue
      const sRec = rawSlice as Record<string, unknown>
      const id = typeof sRec.id === 'string' ? collapseWhitespace(sRec.id) : ''
      const title = typeof sRec.title === 'string' ? collapseWhitespace(sRec.title) : ''
      const intent = typeof sRec.intent === 'string' ? collapseWhitespace(sRec.intent) : ''
      const paths = readCleanContractStrings(sRec.paths, 6)
      if (!id && !title && !intent) continue
      slices.push({
        id: id || `S${slices.length + 1}`,
        paths,
        intent: intent || title,
      })
      if (slices.length >= 8) break
    }
  }
  if (invariants.length === 0 && slices.length === 0 && catastropheTriggers.length === 0) {
    return null
  }
  return { invariants, slices, catastropheTriggers }
}

function formatExecutionContractBody(
  contract: ExtractedExecutionContract,
  blindReviewerMode: boolean,
  bodyBudget: number,
): string {
  if (blindReviewerMode) {
    if (contract.invariants.length === 0) return ''
    const lines = contract.invariants.map((inv) => `- ${truncateUtf8(inv, 140)}`)
    return truncateUtf8(`invariants:\n${lines.join('\n')}`, bodyBudget)
  }

  const blocks: Array<{ readonly key: string; readonly full: string; readonly minReserve: number }> = []
  if (contract.invariants.length > 0) {
    blocks.push({
      key: 'invariants',
      full: `invariants: ${contract.invariants.map((v) => truncateUtf8(v, 96)).join(' ; ')}`,
      minReserve: 180,
    })
  }
  if (contract.slices.length > 0) {
    const sliceText = contract.slices
      .map((s) => {
        const pathLabel = s.paths.length > 0 ? ` [${s.paths.slice(0, 3).join(', ')}]` : ''
        return `- ${s.id}${pathLabel}: ${truncateUtf8(s.intent, 84)}`
      })
      .join('\n')
    blocks.push({
      key: 'slices',
      full: `slices:\n${sliceText}`,
      minReserve: 240,
    })
  }
  if (contract.catastropheTriggers.length > 0) {
    blocks.push({
      key: 'catastropheTriggers',
      full: `catastropheTriggers: ${contract.catastropheTriggers.map((c) => truncateUtf8(c, 96)).join(' ; ')}`,
      minReserve: 120,
    })
  }
  if (blocks.length === 0) return ''

  const joined = blocks.map((b) => b.full).join('\n')
  if (Buffer.byteLength(joined, 'utf8') <= bodyBudget) {
    return joined
  }

  // Balanced per-category fitting so invariants, slices, and catastropheTriggers never starve one another
  const sepBytes = Math.max(0, blocks.length - 1)
  const usableBudget = Math.max(64, bodyBudget - sepBytes)
  const totalReserve = blocks.reduce((acc, b) => acc + b.minReserve, 0)
  const fittedBlocks = blocks.map((b) => {
    const share = Math.max(48, Math.floor((usableBudget * b.minReserve) / totalReserve))
    return truncateUtf8(b.full, share)
  })
  return truncateUtf8(fittedBlocks.join('\n'), bodyBudget)
}

function formatAcceptanceLines(work: Work): string[] {
  const checkMap = new Map<string, string>()
  const rawChecks = work.traits.acceptanceChecks
  if (Array.isArray(rawChecks)) {
    for (const entry of rawChecks) {
      if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>
        if (typeof rec.text === 'string' && typeof rec.verdict === 'string') {
          checkMap.set(rec.text.trim(), rec.verdict)
        }
      }
    }
  }
  return work.acceptance.map((criterion) => {
    const verdict = checkMap.get(criterion.trim()) ?? 'pending'
    return `- [${verdict}] ${truncateUtf8(collapseWhitespace(criterion), 120)}`
  })
}

/**
 * Compile the canonical 6-section dynamic Work execution context for any bound
 * session (DSH or ACP). Strictly bounded in UTF-8 bytes and deterministic so
 * identical ledger state yields an identical SHA-256 `hash` (0-byte no-op on
 * unchanged turns).
 */
export function compileSessionWorkContext(
  repo: WorkRepo,
  workId: WorkId,
  opts: CompileSessionWorkContextOptions = {},
): CompiledSessionWorkContext {
  const work = repo.requireWork(workId)
  const kind: WorkExecutionContextKind = opts.kind ?? 'work_snapshot'
  const roleId =
    typeof opts.roleId === 'string' && opts.roleId.trim().length > 0 ? opts.roleId.trim() : null
  const archetype =
    typeof opts.archetype === 'string' && opts.archetype.trim().length > 0
      ? opts.archetype.trim()
      : null
  const workRole =
    typeof opts.workRole === 'string' && opts.workRole.trim().length > 0
      ? opts.workRole.trim()
      : null
  const blindReviewerMode = isReviewerContext(roleId, workRole, archetype)
  const defaultCap =
    kind === 'work_delta'
      ? DEFAULT_SESSION_WORK_DELTA_MAX_BYTES
      : DEFAULT_SESSION_WORK_CONTEXT_MAX_BYTES
  const maxBytes =
    opts.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.max(256, Math.trunc(opts.maxBytes))
      : defaultCap

  const mount = work.workspaceMountId ? repo.getMount(work.workspaceMountId) : null
  const activeLeases = repo.listLeases({ workId: work.id, status: 'active', limit: 4 })
  const activeWriteLease = activeLeases.find((l) => l.access === 'read_write') ?? activeLeases[0] ?? null
  const workspaceLabel = opts.workspacePathOverride ?? mount?.rootPath ?? null
  const isolationLabel =
    activeWriteLease?.isolationKind === 'git_worktree'
      ? `git_worktree:${activeWriteLease.refName ?? 'detached'}`
      : 'in_place'

  const headerLines = [
    `work_id=${work.id} status=${work.status} rev=${work.revision} isolation=${isolationLabel}${work.sizingTier ? ` sizing=${work.sizingTier}` : ''}`,
    `title: ${truncateUtf8(collapseWhitespace(work.title), 120)}`,
    ...(workspaceLabel ? [`workspace: ${truncateUtf8(workspaceLabel, 120)}`] : []),
  ]

  const freshArtifacts = repo.listArtifacts({ workId: work.id, freshness: 'fresh', limit: 8 })
  const latestSpecArtifact =
    freshArtifacts.find((a) => a.kind === 'spec') ??
    repo.listArtifacts({ workId: work.id, kinds: ['spec'], freshness: 'fresh', limit: 1 })[0] ??
    null

  // 1b. Tangle [EXECUTION_CONTRACT] compiled from latest fresh spec L2 (invariants/slices/catastropheTriggers)
  const executionContractBudget = kind === 'work_delta' ? 360 : 680
  const extractedContract = extractExecutionContractFromSpec(latestSpecArtifact)
  const executionContractBody = extractedContract
    ? formatExecutionContractBody(
        extractedContract,
        blindReviewerMode,
        executionContractBudget - Buffer.byteLength('[EXECUTION_CONTRACT]\n', 'utf8') - 2,
      )
    : ''
  const hasExecutionContract = executionContractBody.trim().length > 0

  // 2. LIVING_SPEC (compact human summary <= 1,200 B, or slimmed <= 720 B when [EXECUTION_CONTRACT] is emitted)
  const rawSpec = work.livingSpec.trim().length > 0 ? work.livingSpec.trim() : work.summary.trim()
  const specBudget = kind === 'work_delta' ? 420 : hasExecutionContract ? 720 : 1_200
  const specBodyMaxBytes = specBudget - Buffer.byteLength('[LIVING_SPEC]\n', 'utf8') - 2
  const specPointerLine = latestSpecArtifact
    ? hasExecutionContract
      ? `L3 spec: work_recall(op="artifact", targetId="${latestSpecArtifact.id}", layer="l3", maxBytes=32768)`
      : `L3 spec: work_recall(op="artifact", targetId="${latestSpecArtifact.id}", layer="l3")`
    : ''
  const pointerReserve = specPointerLine ? Buffer.byteLength(specPointerLine, 'utf8') + 2 : 0
  const effectiveSpecCap = Math.max(96, specBodyMaxBytes - pointerReserve)
  const specExceeded = Buffer.byteLength(rawSpec, 'utf8') > effectiveSpecCap
  let specBody = ''
  if (rawSpec.length > 0) {
    if (specExceeded) {
      const suffix = specPointerLine
        ? `\n(truncated; ${specPointerLine})`
        : '\n(truncated; use work_query(op="show") or work_recall for full details)'
      const suffixBytes = Buffer.byteLength(suffix, 'utf8')
      specBody = `${truncateUtf8(rawSpec, Math.max(64, specBodyMaxBytes - suffixBytes))}${suffix}`
    } else {
      specBody = specPointerLine ? `${rawSpec}\n${specPointerLine}` : rawSpec
    }
  } else if (specPointerLine) {
    specBody = specPointerLine
  }

  // 3. ACCEPTANCE_AND_OUTPUTS
  const acceptanceLines = formatAcceptanceLines(work)
  if (work.expectedOutputs.length > 0) {
    acceptanceLines.push(
      `expectedOutputs: ${work.expectedOutputs
        .slice(0, 6)
        .map((o) => (o.path ? `${o.title} (${o.path})` : o.title))
        .join(' ; ')}`,
    )
  }
  if (typeof work.traits.redirectNote === 'string' && work.traits.redirectNote.trim().length > 0) {
    acceptanceLines.push(
      `redirectNote: ${truncateUtf8(collapseWhitespace(work.traits.redirectNote), 200)}`,
    )
  }

  // Dedicated high-priority sections for missingOutputs / reviewFeedback so long acceptance lists never truncate them.
  const missingOutputLines: string[] = []
  if (opts.missingOutputs && opts.missingOutputs.length > 0) {
    missingOutputLines.push(
      `missingOutputs: ${opts.missingOutputs.map((m) => truncateUtf8(collapseWhitespace(m), 80)).join(' ; ')}`,
    )
  }
  const shapingViolationLines: string[] = []
  if (
    kind === 'shaping_contract_nudge' &&
    opts.shapingViolations &&
    opts.shapingViolations.length > 0
  ) {
    for (const violation of opts.shapingViolations.slice(0, 8)) {
      const clean = collapseWhitespace(violation)
      if (clean.length > 0) {
        shapingViolationLines.push(`* ${truncateUtf8(clean, 140)}`)
      }
    }
  }
  const reviewFeedbackLines: string[] = []
  if (opts.reviewFeedback) {
    const fb = opts.reviewFeedback
    const fbHead = `reviewFeedback(round ${fb.round}/${fb.maxRounds}${fb.reviewArtifactId ? `, ${fb.reviewArtifactId}` : ''}${fb.verdict ? `, ${fb.verdict}` : ''}): ${truncateUtf8(collapseWhitespace(fb.summary ?? 'Changes requested'), 180)}`
    reviewFeedbackLines.push(fbHead)
    if (fb.findings && fb.findings.length > 0) {
      for (const finding of fb.findings.slice(0, 5)) {
        reviewFeedbackLines.push(`* ${truncateUtf8(collapseWhitespace(finding), 120)}`)
      }
    }
  }

  const integrationRebaseLines: string[] = []
  if (opts.integrationRebase) {
    const rb = opts.integrationRebase
    integrationRebaseLines.push(
      `integrationRebase(attempt ${rb.attempt}/${rb.maxAttempts}, target=${rb.targetBranch})`,
    )
    if (rb.conflictPaths.length > 0) {
      integrationRebaseLines.push(`conflicts: ${rb.conflictPaths.slice(0, 12).join(', ')}`)
    }
    if (rb.driftPaths && rb.driftPaths.length > 0) {
      integrationRebaseLines.push(`contractDrift: ${rb.driftPaths.slice(0, 12).join(', ')}`)
    }
    if (rb.recentLandedSummary && rb.recentLandedSummary.trim().length > 0) {
      integrationRebaseLines.push(
        `recentLanded: ${truncateUtf8(collapseWhitespace(rb.recentLandedSummary), 180)}`,
      )
    }
  }

  const inPlaceAttributionLines: string[] = []
  if (opts.inPlaceAttribution) {
    const attr = opts.inPlaceAttribution
    inPlaceAttributionLines.push(
      `inPlaceAttribution(attempt ${attr.attempt}/${attr.maxAttempts}, reason=${attr.reason})`,
    )
    if (attr.undeclaredPaths.length > 0) {
      inPlaceAttributionLines.push(
        `undeclaredDirtyPaths: ${attr.undeclaredPaths.slice(0, 20).join(', ')}`,
      )
    }
    if (attr.explicitPaths && attr.explicitPaths.length > 0) {
      inPlaceAttributionLines.push(
        `knownOwnPaths: ${attr.explicitPaths.slice(0, 20).join(', ')}`,
      )
    }
    if (attr.peerWorks && attr.peerWorks.length > 0) {
      for (const peer of attr.peerWorks.slice(0, 5)) {
        inPlaceAttributionLines.push(
          `concurrentPeerWork: ${peer.id} (${truncateUtf8(collapseWhitespace(peer.title), 64)})`,
        )
      }
    }
  }

  const restartRecoveryLines: string[] = []
  if (opts.restartRecovery) {
    const rec = opts.restartRecovery
    restartRecoveryLines.push(
      `hostRestartRecovery(cause=${rec.cause}, interruptedStage=${rec.interruptedStage}, previousRunId=${rec.previousRunId}, attempt=${rec.attempt}/${rec.maxAttempts})`,
    )
    if (rec.workspaceDirtySummary && rec.workspaceDirtySummary.trim().length > 0) {
      const dirtyLines = rec.workspaceDirtySummary
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(0, 25)
      if (dirtyLines.length > 0) {
        restartRecoveryLines.push('workspaceDirtySummary:')
        for (const line of dirtyLines) {
          restartRecoveryLines.push(`  ${truncateUtf8(line, 120)}`)
        }
      }
    }
    if (rec.subagentOutcomes && rec.subagentOutcomes.length > 0) {
      restartRecoveryLines.push('subagentOutcomes:')
      for (const child of rec.subagentOutcomes.slice(0, 8)) {
        const titlePart = child.title ? ` (${truncateUtf8(collapseWhitespace(child.title), 48)})` : ''
        const excerptPart = child.excerpt
          ? ` — ${truncateUtf8(collapseWhitespace(child.excerpt), 96)}`
          : ''
        restartRecoveryLines.push(
          `  - ${child.childSessionId} [${child.roleId}] status=${child.status}${titlePart}${excerptPart}`,
        )
      }
    }
    if (rec.interruptedStage === 'shaping' && rec.preserveShapingBeat1Guard) {
      restartRecoveryLines.push(
        'guard: preserve_shaping_beat1_confirmation (do NOT emit stage_ready before human approval)',
      )
    }
  }

  // 4. ARTIFACTS_L1 (blind reviewer receives ONLY objective evidence kinds: spec/diff/proof/review)
  const visibleArtifacts = blindReviewerMode
    ? freshArtifacts.filter(
        (a) => a.kind === 'spec' || a.kind === 'diff' || a.kind === 'proof' || a.kind === 'review',
      )
    : freshArtifacts
  const artifactLines = visibleArtifacts.map(
    (a) =>
      `${a.id}|${a.kind}|${truncateUtf8(collapseWhitespace(a.title), 48)}|${truncateUtf8(collapseWhitespace(a.l1Summary || a.title), 72)}`,
  )
  if (artifactLines.length > 0) {
    artifactLines.push('Recall body: work_recall(op="artifact", targetId="<art_id>", layer="l3")')
  }

  // 5. HANDOFF_AND_GRAPH (physically strip author self-praise/handoff prose in blind reviewer mode)
  const handoffLines: string[] = []
  if (!blindReviewerMode) {
    if (opts.handoffSummary && opts.handoffSummary.trim().length > 0) {
      handoffLines.push(`handoff: ${truncateUtf8(collapseWhitespace(opts.handoffSummary), 180)}`)
    } else if (work.traits.lastStageReady && typeof work.traits.lastStageReady === 'object') {
      const lsr = work.traits.lastStageReady as Record<string, unknown>
      if (typeof lsr.summary === 'string' && lsr.summary.trim().length > 0) {
        const target = typeof lsr.targetStage === 'string' ? ` -> ${lsr.targetStage}` : ''
        handoffLines.push(
          `lastStageReady${target}: ${truncateUtf8(collapseWhitespace(lsr.summary), 160)}`,
        )
      }
    }
  }

  const inBlockers = repo
    .listEdges(work.id, { direction: 'in', kind: 'blocks' })
    .map((e) => repo.getWork(e.fromId))
    .filter(
      (w): w is Work =>
        w !== null && w.status !== 'done' && w.status !== 'superseded' && w.status !== 'composted',
    )
  for (const blocker of inBlockers.slice(0, 4)) {
    handoffLines.push(
      `blocker ${blocker.id} [${blocker.status}] ${truncateUtf8(collapseWhitespace(blocker.title), 56)}`,
    )
  }

  const progress = computeParentProgress(repo, work.id)
  if (progress.total > 0) {
    handoffLines.push(
      `children: ${progress.done}/${progress.total} done (active=${progress.active}, blocked=${progress.blocked}, review=${progress.review})`,
    )
  }

  const failedAttempts = extractFailedAttempts(repo, work.id, 3)
  for (const failed of failedAttempts) {
    handoffLines.push(`DO NOT REPEAT: ${truncateUtf8(failed, 110)}`)
  }

  // 6. STAGE_DIRECTIVE
  const directiveBody = buildStageDirective(work, kind, roleId, workRole, archetype, opts)

  const sections: ContextSection[] = [
    {
      heading: 'WORK_HEADER',
      body: headerLines.join('\n'),
      maxBytes: 280,
      essential: true,
    },
    ...(reviewFeedbackLines.length > 0
      ? [
          {
            heading: 'REVIEW_FEEDBACK',
            body: reviewFeedbackLines.join('\n'),
            maxBytes: 680,
            essential: true,
          },
        ]
      : []),
    ...(missingOutputLines.length > 0
      ? [
          {
            heading: 'MISSING_OUTPUTS',
            body: missingOutputLines.join('\n'),
            maxBytes: 360,
            essential: true,
          },
        ]
      : []),
    ...(shapingViolationLines.length > 0
      ? [
          {
            heading: 'SHAPING_VIOLATIONS',
            body: shapingViolationLines.join('\n'),
            maxBytes: 560,
            essential: true,
          },
        ]
      : []),
    ...(integrationRebaseLines.length > 0
      ? [
          {
            heading: 'INTEGRATION_REBASE',
            body: integrationRebaseLines.join('\n'),
            maxBytes: 560,
            essential: true,
          },
        ]
      : []),
    ...(inPlaceAttributionLines.length > 0
      ? [
          {
            heading: 'IN_PLACE_ATTRIBUTION',
            body: inPlaceAttributionLines.join('\n'),
            maxBytes: 680,
            essential: true,
          },
        ]
      : []),
    ...(hasExecutionContract
      ? [
          {
            heading: 'EXECUTION_CONTRACT',
            body: executionContractBody,
            maxBytes: executionContractBudget,
            essential: true,
          },
        ]
      : []),
    ...(restartRecoveryLines.length > 0
      ? [
          {
            heading: 'HOST_RESTART_RECOVERY',
            body: restartRecoveryLines.join('\n'),
            maxBytes: 960,
            essential: true,
          },
        ]
      : []),
    {
      heading: 'LIVING_SPEC',
      body: specBody,
      maxBytes: specBudget,
    },
    {
      heading: 'ACCEPTANCE_AND_OUTPUTS',
      body: acceptanceLines.join('\n'),
      maxBytes: kind === 'work_delta' ? 360 : 650,
    },
    {
      heading: 'ARTIFACTS_L1',
      body: artifactLines.join('\n'),
      maxBytes: kind === 'work_delta' ? 280 : 540,
    },
    {
      heading: 'HANDOFF_AND_GRAPH',
      body: kind === 'work_delta' ? handoffLines.slice(0, 3).join('\n') : handoffLines.join('\n'),
      maxBytes: kind === 'work_delta' ? 240 : 480,
    },
    {
      heading: 'STAGE_DIRECTIVE',
      body: directiveBody,
      maxBytes: 720,
      essential: true,
    },
  ]

  // Reserve exact byte budgets for subsequent essential sections so optional
  // sections (e.g. long specs or delta diffs) can NEVER starve STAGE_DIRECTIVE,
  // REVIEW_FEEDBACK, or MISSING_OUTPUTS.
  const nonEmptySections = sections.filter((s) => s.body.trim().length > 0)
  const essentialEstimate = (section: ContextSection): number => {
    const header = `[${section.heading}]\n`
    const fullBytes = Buffer.byteLength(`${header}${section.body.trim()}`, 'utf8')
    return Math.min(section.maxBytes, fullBytes) + 1 // +1 for newline separator
  }
  const trailingEssentialReserve: number[] = new Array<number>(nonEmptySections.length).fill(0)
  let runningReserve = 0
  for (let idx = nonEmptySections.length - 1; idx >= 0; idx -= 1) {
    trailingEssentialReserve[idx] = runningReserve
    const sec = nonEmptySections[idx]!
    if (sec.essential) {
      runningReserve += essentialEstimate(sec)
    }
  }

  // Pack sections while tracking exact included section headings and truncation
  const includedSections: string[] = []
  const parts: string[] = []
  let usedBytes = 0
  let truncated = specExceeded

  for (let idx = 0; idx < nonEmptySections.length; idx += 1) {
    const section = nonEmptySections[idx]!
    const body = section.body.trim()
    const separator = parts.length > 0 ? '\n' : ''
    const sepBytes = Buffer.byteLength(separator, 'utf8')
    const rawRemaining = maxBytes - usedBytes - sepBytes
    const reserve = trailingEssentialReserve[idx] ?? 0
    const remaining = section.essential
      ? Math.max(0, rawRemaining - Math.min(reserve, Math.max(0, rawRemaining - 48)))
      : rawRemaining - reserve
    if (remaining <= 0) {
      truncated = true
      continue
    }

    const header = `[${section.heading}]\n`
    const headerBytes = Buffer.byteLength(header, 'utf8')
    if (remaining <= headerBytes + 4) {
      if (!section.essential) {
        truncated = true
        continue
      }
      const fitted = truncateUtf8(`${header}${body}`, Math.max(0, rawRemaining))
      if (fitted.length > 0) {
        parts.push(fitted)
        includedSections.push(section.heading)
        usedBytes += sepBytes + Buffer.byteLength(fitted, 'utf8')
      }
      truncated = true
      continue
    }

    const sectionBudget = Math.min(section.maxBytes, remaining)
    const bodyBudget = sectionBudget - headerBytes
    if (bodyBudget <= 0) {
      truncated = true
      continue
    }

    if (Buffer.byteLength(body, 'utf8') > bodyBudget) {
      truncated = true
    }
    const fittedBody = truncateUtf8(body, bodyBudget)
    const block = `${header}${fittedBody}`
    const blockBytes = Buffer.byteLength(block, 'utf8')
    if (usedBytes + sepBytes + blockBytes > maxBytes) {
      const hardFit = truncateUtf8(block, rawRemaining)
      if (hardFit.length > 0) {
        parts.push(hardFit)
        includedSections.push(section.heading)
        usedBytes += sepBytes + Buffer.byteLength(hardFit, 'utf8')
      }
      truncated = true
      continue
    }

    parts.push(block)
    includedSections.push(section.heading)
    usedBytes += sepBytes + blockBytes
  }

  const text = truncateUtf8(parts.join('\n'), maxBytes)
  const byteLength = Buffer.byteLength(text, 'utf8')
  const hash = createHash('sha256').update(text, 'utf8').digest('hex')

  return {
    workId: work.id,
    revision: work.revision,
    stage: work.status,
    roleId,
    kind,
    text,
    byteLength,
    maxBytes,
    hash,
    sections: includedSections,
    artifactCount: freshArtifacts.length,
    blockerCount: inBlockers.length,
    truncated,
  }
}

export interface ExecutionContextEnvelopeInput {
  readonly kind: WorkExecutionContextKind
  readonly workId: string
  readonly stage?: string
  readonly revision?: number
  readonly role?: string
  readonly from?: string
  readonly to?: string
  readonly round?: string
  readonly reviewArtifactId?: string
  readonly body: string
}

export interface ParsedExecutionContextEnvelope {
  readonly kind: WorkExecutionContextKind
  readonly workId?: string
  readonly stage?: string
  readonly revision?: number
  readonly role?: string
  readonly from?: string
  readonly to?: string
  readonly round?: string
  readonly reviewArtifactId?: string
  readonly attrs: Readonly<Record<string, string>>
  readonly body: string
  readonly raw: string
}

const ESCAPABLE_EXEC_CTX_CLOSE_TAG_RE =
  /<(\\*)\/(\s*)(METIS_EXECUTION_CONTEXT|USER_MESSAGE|system-reminder)(\s*)>/gi
const ESCAPABLE_EXEC_CTX_OPEN_TAG_RE =
  /<(\\*)(METIS_EXECUTION_CONTEXT|USER_MESSAGE|system-reminder)(?=[\s/>])/gi

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
}

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&#10;/g, '\n')
    .replace(/&#13;/g, '\r')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

export function sanitizeExecutionContextBody(text: string): string {
  return text
    .replace(ESCAPABLE_EXEC_CTX_CLOSE_TAG_RE, '<$1\\/$2$3$4>')
    .replace(ESCAPABLE_EXEC_CTX_OPEN_TAG_RE, '<$1\\$2')
}

export function formatExecutionContextEnvelope(input: ExecutionContextEnvelopeInput): string {
  const entries: ReadonlyArray<readonly [string, string | undefined]> = [
    ['kind', input.kind],
    ['work_id', input.workId],
    ['stage', input.stage],
    [
      'revision',
      input.revision !== undefined && Number.isFinite(input.revision)
        ? String(Math.trunc(input.revision))
        : undefined,
    ],
    ['role', input.role],
    ['from', input.from],
    ['to', input.to],
    ['round', input.round],
    ['review_artifact_id', input.reviewArtifactId],
  ]
  const attrParts: string[] = []
  for (const [k, v] of entries) {
    if (v !== undefined && v.length > 0) {
      attrParts.push(`${k}="${escapeXmlAttr(v)}"`)
    }
  }
  const attrs = attrParts.length > 0 ? ` ${attrParts.join(' ')}` : ''
  const sanitizedBody = sanitizeExecutionContextBody(input.body.trim())
  const headerComment = '<!-- System-injected Metis execution context; not a human message -->'
  const inner = sanitizedBody.length > 0 ? `${headerComment}\n${sanitizedBody}` : headerComment
  return `<METIS_EXECUTION_CONTEXT${attrs}>\n${inner}\n</METIS_EXECUTION_CONTEXT>`
}

export function wrapMetisUserMessageEnvelope(userText: string): string {
  return `<USER_MESSAGE>\n${userText}\n</USER_MESSAGE>`
}

const EXEC_CTX_ENVELOPE_RE =
  /^<METIS_EXECUTION_CONTEXT\b([^>]*)>\r?\n?([\s\S]*?)\r?\n?<\/METIS_EXECUTION_CONTEXT>$/
const EXEC_CTX_ATTR_RE = /([A-Za-z_][A-Za-z0-9_-]*)="([^"]*)"/g
const EXEC_CTX_KIND_SET: ReadonlySet<string> = new Set<string>(WORK_EXECUTION_CONTEXT_KINDS)

export function parseExecutionContextEnvelope(
  raw: string,
): ParsedExecutionContextEnvelope | undefined {
  const trimmed = raw.trim()
  const match = EXEC_CTX_ENVELOPE_RE.exec(trimmed)
  if (!match) return undefined

  const attrStr = match[1] ?? ''
  const rawBody = match[2] ?? ''
  const attrs: Record<string, string> = {}
  EXEC_CTX_ATTR_RE.lastIndex = 0
  let attrMatch: RegExpExecArray | null = EXEC_CTX_ATTR_RE.exec(attrStr)
  while (attrMatch !== null) {
    const key = attrMatch[1]
    const val = attrMatch[2]
    if (key && val !== undefined) {
      attrs[key] = unescapeXmlAttr(val)
    }
    attrMatch = EXEC_CTX_ATTR_RE.exec(attrStr)
  }

  const rawKind = attrs.kind?.trim().toLowerCase()
  if (!rawKind || !EXEC_CTX_KIND_SET.has(rawKind)) return undefined
  const kind = rawKind as WorkExecutionContextKind

  const revNum = attrs.revision !== undefined ? Number(attrs.revision) : undefined
  const revision =
    revNum !== undefined && Number.isFinite(revNum) && Number.isInteger(revNum)
      ? revNum
      : undefined

  return {
    kind,
    ...(attrs.work_id ? { workId: attrs.work_id } : {}),
    ...(attrs.stage ? { stage: attrs.stage } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(attrs.role ? { role: attrs.role } : {}),
    ...(attrs.from ? { from: attrs.from } : {}),
    ...(attrs.to ? { to: attrs.to } : {}),
    ...(attrs.round ? { round: attrs.round } : {}),
    ...(attrs.review_artifact_id ? { reviewArtifactId: attrs.review_artifact_id } : {}),
    attrs,
    body: rawBody,
    raw: trimmed,
  }
}

const USER_MESSAGE_OPEN_TAG = '<USER_MESSAGE>'
const USER_MESSAGE_CLOSE_TAG = '</USER_MESSAGE>'

export function unwrapMetisUserMessageEnvelope(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith(USER_MESSAGE_OPEN_TAG) || !trimmed.endsWith(USER_MESSAGE_CLOSE_TAG)) {
    return text
  }
  let inner = trimmed.slice(
    USER_MESSAGE_OPEN_TAG.length,
    trimmed.length - USER_MESSAGE_CLOSE_TAG.length,
  )
  if (inner.startsWith('\r\n')) {
    inner = inner.slice(2)
  } else if (inner.startsWith('\n')) {
    inner = inner.slice(1)
  }
  if (inner.endsWith('\r\n')) {
    inner = inner.slice(0, -2)
  } else if (inner.endsWith('\n')) {
    inner = inner.slice(0, -1)
  }
  return inner
}
