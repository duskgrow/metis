import type { WorkRepo } from '../ledger/repo.ts'
import {
  type EdgeKind,
  type ForkGuardCode,
  type GuardOverride,
  isActiveWorkStatus,
  isTerminalWorkStatus,
  type RunId,
  WORK_DECOMPOSITION_BOUNDARY_REASONS,
  type WorkDecompositionBoundaryReason,
  type WorkExpectedOutput,
  type WorkId,
  WorkKernelError,
  type WorkStatus,
} from '../types.ts'

export interface ForkGuardPolicy {
  readonly maxDepth: number
  readonly maxAutoDepth: number
  readonly maxActiveChildren: number
  readonly maxAutoChildrenPerParent: number
  readonly maxBlockingSpawnsPerRun: number
  readonly rollingWaveMaxReadyFrontier: number
  readonly minTitleLength: number
  readonly maxSingleCardFiles: number
  readonly microActionPatterns: readonly RegExp[]
}

export const DEFAULT_FORK_GUARD_POLICY: ForkGuardPolicy = {
  maxDepth: 3,
  maxAutoDepth: 1,
  maxActiveChildren: 8,
  maxAutoChildrenPerParent: 5,
  maxBlockingSpawnsPerRun: 3,
  rollingWaveMaxReadyFrontier: 12,
  minTitleLength: 4,
  maxSingleCardFiles: 10,
  microActionPatterns: [
    /^(run|re-run)\s+(tests?|lint|build|typecheck)$/i,
    /^(read|open|inspect|check)\s+[\w./-]+$/i,
    /^(fix\s+typo|format\s+file|add\s+import)$/i,
    /^(跑单测|看日志|读文件|改拼写|格式化)$/u,
  ],
}

export interface ForkGuardCheckInput {
  readonly title?: string
  readonly status?: WorkStatus
  readonly parentId?: WorkId
  readonly parentIds?: readonly WorkId[]
  readonly childId?: WorkId
  readonly edgeKind?: EdgeKind
  readonly runId?: RunId
  readonly acceptance?: readonly string[]
  readonly crossesBoundary?: boolean
  readonly estimatedRuns?: number
  readonly actor?: string
  readonly override?: GuardOverride
  readonly workIdForAudit?: WorkId
  readonly checkDepth?: boolean
  readonly checkActiveChildren?: boolean
  readonly checkNonFrontierParent?: boolean
  readonly checkReadyFrontier?: boolean
}

export interface ForkGuardCheckResult {
  readonly overriddenGuards: readonly ForkGuardCode[]
  readonly consumedRunSpawn: boolean
}

const HAS_CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/u

export function isHumanActor(actor: string): boolean {
  return actor === 'human' || actor.startsWith('human:')
}

function isParentBlockedByUpstream(repo: WorkRepo, parentId: WorkId): boolean {
  const incomingBlocks = repo.listEdges(parentId, { direction: 'in', kind: 'blocks' })
  for (const edge of incomingBlocks) {
    const blocker = repo.getWork(edge.fromId)
    if (blocker && !isTerminalWorkStatus(blocker.status)) {
      return true
    }
  }
  return false
}

export function isMicroActionTitle(title: string, policy: ForkGuardPolicy): boolean {
  const trimmed = title.trim()
  if (trimmed.length === 0) return true
  for (const pattern of policy.microActionPatterns) {
    if (pattern.test(trimmed)) return true
  }
  const codePointLen = Array.from(trimmed).length
  if (!HAS_CJK_RE.test(trimmed) && codePointLen < policy.minTitleLength) {
    return true
  }
  return false
}

/**
 * Deterministic 0-token fork-bomb guard. Must be called inside a SQLite transaction
 * so quota checks, spawns_used increments, and override audit events commit atomically.
 */
export function enforceForkGuards(
  repo: WorkRepo,
  input: ForkGuardCheckInput,
  policy: ForkGuardPolicy = DEFAULT_FORK_GUARD_POLICY,
): ForkGuardCheckResult {
  const actor = input.actor ?? 'human'
  const override = input.override

  if (override !== undefined) {
    if (!isHumanActor(actor)) {
      throw new WorkKernelError(
        'ERR_GUARD_OVERRIDE_FORBIDDEN',
        `Only human actors may override fork guards (got actor '${actor}')`,
        { actor, allowGuards: override.allowGuards },
      )
    }
    if (override.reason.trim().length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Guard override requires a non-empty reason')
    }
  }

  const overridden: ForkGuardCode[] = []
  const violations: Array<{
    readonly code: ForkGuardCode
    readonly message: string
    readonly details: Readonly<Record<string, unknown>>
  }> = []

  const recordOrThrow = (
    code: ForkGuardCode,
    message: string,
    details: Readonly<Record<string, unknown>>,
  ): void => {
    if (override && override.allowGuards.includes(code)) {
      if (!overridden.includes(code)) {
        overridden.push(code)
      }
      return
    }
    violations.push({ code, message, details })
  }

  const allParentIds: WorkId[] = []
  if (input.parentId !== undefined) {
    allParentIds.push(input.parentId)
  }
  if (input.parentIds) {
    for (const pid of input.parentIds) {
      if (!allParentIds.includes(pid)) {
        allParentIds.push(pid)
      }
    }
  }

  const effectiveStatus: WorkStatus = input.status ?? 'shaping'
  const shouldCheckDepth = input.checkDepth ?? true
  const shouldCheckActiveChildren =
    input.checkActiveChildren ?? isActiveWorkStatus(effectiveStatus)
  const shouldCheckNonFrontierParent =
    input.checkNonFrontierParent ?? input.status === 'ready'
  const shouldCheckReadyFrontier =
    input.checkReadyFrontier ?? input.status === 'ready'

  const human = isHumanActor(actor)
  const effectiveMaxDepth = human
    ? policy.maxDepth
    : Math.min(policy.maxDepth, policy.maxAutoDepth)
  const effectiveMaxActiveChildren = human
    ? policy.maxActiveChildren
    : Math.min(policy.maxActiveChildren, policy.maxAutoChildrenPerParent)

  const subtreeHeight =
    shouldCheckDepth && input.childId !== undefined
      ? repo.getSubtreeHeight(input.childId)
      : 0

  for (const parentId of allParentIds) {
    // Guard 1: Max nesting depth (root = 0; human maxDepth = 3, non-human maxAutoDepth = 1)
    if (shouldCheckDepth) {
      const parentDepth = repo.getDepth(parentId)
      const nextDepth = parentDepth + 1 + subtreeHeight
      if (nextDepth > effectiveMaxDepth) {
        recordOrThrow(
          'ERR_FORK_MAX_DEPTH',
          `Nesting depth ${nextDepth} exceeds ${human ? 'maxDepth' : 'maxAutoDepth'} ${effectiveMaxDepth} under parent ${parentId}`,
          {
            parentId,
            childId: input.childId ?? null,
            parentDepth,
            subtreeHeight,
            nextDepth,
            maxDepth: effectiveMaxDepth,
            human,
          },
        )
      }
    }

    // Guard 2: Max active children under the same parent (human = 8, non-human = 5)
    if (shouldCheckActiveChildren) {
      const activeChildren = repo.countActiveChildren(parentId)
      if (activeChildren >= effectiveMaxActiveChildren) {
        recordOrThrow(
          'ERR_FORK_MAX_CHILDREN',
          `Parent ${parentId} already has ${activeChildren} active children (limit ${effectiveMaxActiveChildren})`,
          {
            parentId,
            activeChildren,
            maxActiveChildren: effectiveMaxActiveChildren,
            human,
          },
        )
      }
    }

    // Rolling-wave frontier check: do not refine a blocked parent into 'ready' children
    if (shouldCheckNonFrontierParent && isParentBlockedByUpstream(repo, parentId)) {
      recordOrThrow(
        'ERR_FORK_NON_FRONTIER',
        `Parent ${parentId} is blocked by upstream dependencies; keep future children in 'shaping'`,
        { parentId },
      )
    }
  }

  // Rolling-wave global ready frontier cap
  if (shouldCheckReadyFrontier) {
    const readyCount = repo.countReadyWorks()
    if (readyCount >= policy.rollingWaveMaxReadyFrontier) {
      recordOrThrow(
        'ERR_FORK_NON_FRONTIER',
        `Ready frontier already has ${readyCount} works (limit ${policy.rollingWaveMaxReadyFrontier}); keep future work in 'shaping'`,
        {
          readyCount,
          rollingWaveMaxReadyFrontier: policy.rollingWaveMaxReadyFrontier,
        },
      )
    }
  }

  // Guard 3: Per-run blocking spawn quota (non-human runs spawning parent_of or blocks)
  const isBlockingSpawn =
    input.edgeKind === 'parent_of' ||
    input.edgeKind === 'blocks' ||
    (input.parentId !== undefined && input.edgeKind === undefined)

  let consumedRunSpawn = false
  if (input.runId !== undefined && isBlockingSpawn && !isHumanActor(actor)) {
    const run = repo.requireRun(input.runId)
    if (run.spawnsUsed >= policy.maxBlockingSpawnsPerRun) {
      recordOrThrow(
        'ERR_FORK_RUN_QUOTA',
        `Run ${run.id} reached maxBlockingSpawnsPerRun (${run.spawnsUsed}/${policy.maxBlockingSpawnsPerRun})`,
        {
          runId: run.id,
          spawnsUsed: run.spawnsUsed,
          maxBlockingSpawnsPerRun: policy.maxBlockingSpawnsPerRun,
        },
      )
    }
    consumedRunSpawn = true
  }

  // Guard 4: Atomic granularity validator ("an action is not a Work")
  if (input.title !== undefined) {
    const hasAcceptance = (input.acceptance?.length ?? 0) > 0
    const crossesBoundary = input.crossesBoundary === true
    if (!hasAcceptance && !crossesBoundary) {
      const microTitle = isMicroActionTitle(input.title, policy)
      const trivialEstimate = input.estimatedRuns !== undefined && input.estimatedRuns <= 1
      if (microTitle || trivialEstimate) {
        recordOrThrow(
          'ERR_FORK_NOT_ATOMIC_WORK',
          `Candidate "${input.title}" is a micro-action, not an atomic Work. Complete it inside the current run or supply acceptance criteria.`,
          {
            title: input.title,
            microTitle,
            estimatedRuns: input.estimatedRuns ?? null,
          },
        )
      }
    }
  }

  if (violations.length > 0) {
    const first = violations[0]!
    throw new WorkKernelError(first.code, first.message, {
      ...first.details,
      allViolations: violations.map((v) => v.code),
    })
  }

  if (consumedRunSpawn && input.runId !== undefined) {
    repo.incrementRunSpawns(input.runId)
  }

  // Emit BOTH guard.overridden AND friction.recorded atomically in the same transaction
  if (overridden.length > 0 && override !== undefined) {
    for (const guardCode of overridden) {
      repo.appendEvent({
        workId: input.workIdForAudit ?? input.parentId ?? null,
        runId: input.runId ?? null,
        actor,
        type: 'guard.overridden',
        payload: {
          guard: guardCode,
          reason: override.reason,
          parentId: input.parentId ?? null,
          title: input.title ?? null,
        },
      })
      repo.appendEvent({
        workId: input.workIdForAudit ?? input.parentId ?? null,
        runId: input.runId ?? null,
        actor,
        type: 'friction.recorded',
        payload: {
          category: 'fork_guard_override',
          guard: guardCode,
          reason: override.reason,
          parentId: input.parentId ?? null,
          title: input.title ?? null,
        },
      })
    }
  }

  return {
    overriddenGuards: overridden,
    consumedRunSpawn,
  }
}

// ---------------------------------------------------------------------------
// Bidirectional Decomposition Validator & Fast-Track Child Status Helper
// ---------------------------------------------------------------------------

export interface OversizedCardMetrics {
  readonly crossesSubsystems?: boolean
  readonly parallelizableSlices?: number
  readonly estimatedFiles?: number
}

export type OversizedCardSignal =
  | 'crosses_subsystems'
  | 'parallelizable_slices'
  | 'estimated_files_exceeded'

export function detectOversizedCardSignals(
  metrics: OversizedCardMetrics | undefined,
  policy: ForkGuardPolicy = DEFAULT_FORK_GUARD_POLICY,
): readonly OversizedCardSignal[] {
  if (!metrics) return []
  const signals: OversizedCardSignal[] = []
  if (metrics.crossesSubsystems === true) {
    signals.push('crosses_subsystems')
  }
  if (
    typeof metrics.parallelizableSlices === 'number' &&
    Number.isFinite(metrics.parallelizableSlices) &&
    metrics.parallelizableSlices >= 2
  ) {
    signals.push('parallelizable_slices')
  }
  if (
    typeof metrics.estimatedFiles === 'number' &&
    Number.isFinite(metrics.estimatedFiles) &&
    metrics.estimatedFiles > policy.maxSingleCardFiles
  ) {
    signals.push('estimated_files_exceeded')
  }
  return signals
}

export interface DecompositionChildProposal {
  readonly tempId?: string
  readonly title: string
  readonly summary?: string
  readonly livingSpec?: string
  readonly acceptance?: readonly string[]
  readonly expectedOutputs?: readonly WorkExpectedOutput[]
  readonly boundaryReason?: WorkDecompositionBoundaryReason | string
  readonly dependsOn?: readonly string[]
  readonly estimatedFiles?: number
  readonly estimatedRuns?: number
  readonly crossesSubsystems?: boolean
  readonly parallelizableSlices?: number
  readonly skipShaping?: boolean
}

export interface DecompositionProposalInput {
  readonly parentId: WorkId
  readonly actor?: string
  readonly children: readonly DecompositionChildProposal[]
  readonly parentMetrics?: OversizedCardMetrics
}

export type DecompositionIssueCode =
  | 'ERR_FORK_MAX_DEPTH'
  | 'ERR_FORK_MAX_CHILDREN'
  | 'ERR_FORK_NOT_ATOMIC_WORK'
  | 'ERR_DECOMP_EMPTY_PROPOSAL'
  | 'ERR_DECOMP_MISSING_BOUNDARY_REASON'
  | 'ERR_DECOMP_MISSING_EXPECTED_OUTPUTS'
  | 'ERR_DECOMP_CYCLE'
  | 'WARN_OVERSIZED_SINGLE_CARD'

export interface DecompositionIssue {
  readonly severity: 'error' | 'warning'
  readonly code: DecompositionIssueCode
  readonly childIndex?: number
  readonly childTitle?: string
  readonly message: string
}

export interface DecompositionValidationResult {
  readonly valid: boolean
  readonly errors: readonly DecompositionIssue[]
  readonly warnings: readonly DecompositionIssue[]
  readonly oversizedSignals: readonly OversizedCardSignal[]
  readonly effectiveDepth: number
  readonly projectedActiveChildren: number
}

function hasProposalDependencyCycle(children: readonly DecompositionChildProposal[]): boolean {
  const indexByKey = new Map<string, number>()
  children.forEach((child, idx) => {
    const key = child.tempId?.trim() || String(idx)
    indexByKey.set(key, idx)
  })
  const adj = new Map<number, number[]>()
  children.forEach((child, idx) => {
    const deps: number[] = []
    for (const depKey of child.dependsOn ?? []) {
      const targetIdx = indexByKey.get(depKey)
      if (targetIdx !== undefined) {
        deps.push(targetIdx)
      }
    }
    adj.set(idx, deps)
  })

  // 0 = unvisited, 1 = visiting, 2 = done
  const color = new Array<number>(children.length).fill(0)
  const dfs = (u: number): boolean => {
    color[u] = 1
    for (const v of adj.get(u) ?? []) {
      if (color[v] === 1) return true
      if (color[v] === 0 && dfs(v)) return true
    }
    color[u] = 2
    return false
  }
  for (let i = 0; i < children.length; i += 1) {
    if (color[i] === 0 && dfs(i)) return true
  }
  return false
}

/**
 * Bidirectional decomposition validator:
 * - Lower bound: blocks micro-actions, missing boundaryReason, missing expectedOutputs, depth/fanout overflow, and proposal cycles.
 * - Upper bound: flags oversized single-card signals (crossesSubsystems, parallelizableSlices >= 2, estimatedFiles > 10) for planner 4-criteria audit.
 */
export function validateDecompositionProposal(
  repo: WorkRepo,
  input: DecompositionProposalInput,
  policy: ForkGuardPolicy = DEFAULT_FORK_GUARD_POLICY,
): DecompositionValidationResult {
  repo.requireWork(input.parentId)

  const actor = input.actor ?? 'agent:planner'
  const human = isHumanActor(actor)
  const effectiveMaxDepth = human
    ? policy.maxDepth
    : Math.min(policy.maxDepth, policy.maxAutoDepth)
  const effectiveMaxChildren = human
    ? policy.maxActiveChildren
    : Math.min(policy.maxActiveChildren, policy.maxAutoChildrenPerParent)

  const parentDepth = repo.getDepth(input.parentId)
  const effectiveDepth = parentDepth + 1
  const existingActiveChildren = repo.countActiveChildren(input.parentId)
  const projectedActiveChildren = existingActiveChildren + input.children.length

  const errors: DecompositionIssue[] = []
  const warnings: DecompositionIssue[] = []
  const oversizedSignalSet = new Set<OversizedCardSignal>()

  const parentOversized = detectOversizedCardSignals(input.parentMetrics, policy)
  for (const sig of parentOversized) {
    oversizedSignalSet.add(sig)
  }

  if (input.children.length === 0) {
    errors.push({
      severity: 'error',
      code: 'ERR_DECOMP_EMPTY_PROPOSAL',
      message: '拆解提案至少需要包含 1 个有效子任务',
    })
    if (parentOversized.length > 0) {
      warnings.push({
        severity: 'warning',
        code: 'WARN_OVERSIZED_SINGLE_CARD',
        message: `当前单卡存在过胖信号（${parentOversized.join(', ')}），建议按独立交付物拆解`,
      })
    }
  } else {
    if (effectiveDepth > effectiveMaxDepth) {
      errors.push({
        severity: 'error',
        code: 'ERR_FORK_MAX_DEPTH',
        message: `子任务层级 ${effectiveDepth} 超过允许上限 ${effectiveMaxDepth}`,
      })
    }

    if (projectedActiveChildren > effectiveMaxChildren) {
      errors.push({
        severity: 'error',
        code: 'ERR_FORK_MAX_CHILDREN',
        message: `父任务 ${input.parentId} 活跃子任务总数将达到 ${projectedActiveChildren}，超过上限 ${effectiveMaxChildren}`,
      })
    }

    if (input.children.length === 1 && parentOversized.length > 0) {
      warnings.push({
        severity: 'warning',
        code: 'WARN_OVERSIZED_SINGLE_CARD',
        message: `拆解结果仍为单卡且存在过胖信号（${parentOversized.join(', ')}），请确认是否可并行切片`,
      })
    }

    if (hasProposalDependencyCycle(input.children)) {
      errors.push({
        severity: 'error',
        code: 'ERR_DECOMP_CYCLE',
        message: '拆解提案的内部依赖存在环路（dependsOn cycle）',
      })
    }

    input.children.forEach((child, idx) => {
      const title = typeof child.title === 'string' ? child.title.trim() : ''
      const hasValidBoundary =
        typeof child.boundaryReason === 'string' &&
        (WORK_DECOMPOSITION_BOUNDARY_REASONS as readonly string[]).includes(child.boundaryReason)
      const hasExpectedOutputs =
        Array.isArray(child.expectedOutputs) &&
        child.expectedOutputs.some(
          (item) => item && typeof item.title === 'string' && item.title.trim().length > 0,
        )

      if (isMicroActionTitle(title, policy)) {
        errors.push({
          severity: 'error',
          code: 'ERR_FORK_NOT_ATOMIC_WORK',
          childIndex: idx,
          childTitle: title,
          message: `子任务 "${title}" 属于微动作而非独立 Work，应在当前运行内直接完成`,
        })
      }

      if (!hasValidBoundary) {
        errors.push({
          severity: 'error',
          code: 'ERR_DECOMP_MISSING_BOUNDARY_REASON',
          childIndex: idx,
          childTitle: title,
          message: `子任务 "${title}" 缺少合法拆解边界理由（boundaryReason）`,
        })
      }

      if (!hasExpectedOutputs) {
        errors.push({
          severity: 'error',
          code: 'ERR_DECOMP_MISSING_EXPECTED_OUTPUTS',
          childIndex: idx,
          childTitle: title,
          message: `子任务 "${title}" 缺少明确的预期产物声明（expectedOutputs）`,
        })
      }

      const childOversized = detectOversizedCardSignals(
        {
          crossesSubsystems: child.crossesSubsystems,
          parallelizableSlices: child.parallelizableSlices,
          estimatedFiles: child.estimatedFiles,
        },
        policy,
      )
      if (childOversized.length > 0) {
        for (const sig of childOversized) {
          oversizedSignalSet.add(sig)
        }
        warnings.push({
          severity: 'warning',
          code: 'WARN_OVERSIZED_SINGLE_CARD',
          childIndex: idx,
          childTitle: title,
          message: `子任务 "${title}" 存在单卡过胖信号（${childOversized.join(', ')}）`,
        })
      }
    })
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    oversizedSignals: [...oversizedSignalSet],
    effectiveDepth,
    projectedActiveChildren,
  }
}

export function resolveFastTrackChildStatus(
  repo: WorkRepo,
  opts: {
    readonly parentId?: WorkId
    readonly blockedByIds?: readonly WorkId[]
    readonly skipShaping?: boolean
    readonly explicitStatus?: WorkStatus
  },
): WorkStatus {
  if (opts.explicitStatus !== undefined) {
    return opts.explicitStatus
  }
  if (!opts.skipShaping) {
    return 'shaping'
  }
  const hasActiveBlocker = (opts.blockedByIds ?? []).some((blockerId) => {
    const blocker = repo.getWork(blockerId)
    return blocker !== null && !isTerminalWorkStatus(blocker.status)
  })
  if (hasActiveBlocker) {
    return 'blocked'
  }
  if (opts.parentId !== undefined && isParentBlockedByUpstream(repo, opts.parentId)) {
    return 'blocked'
  }
  return 'ready'
}
