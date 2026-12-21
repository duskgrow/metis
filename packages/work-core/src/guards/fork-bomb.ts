import type { WorkRepo } from '../ledger/repo.ts'
import {
  type EdgeKind,
  type ForkGuardCode,
  type GuardOverride,
  isActiveWorkStatus,
  isTerminalWorkStatus,
  type RunId,
  type WorkId,
  WorkKernelError,
  type WorkStatus,
} from '../types.ts'

export interface ForkGuardPolicy {
  readonly maxDepth: number
  readonly maxActiveChildren: number
  readonly maxBlockingSpawnsPerRun: number
  readonly rollingWaveMaxReadyFrontier: number
  readonly minTitleLength: number
  readonly microActionPatterns: readonly RegExp[]
}

export const DEFAULT_FORK_GUARD_POLICY: ForkGuardPolicy = {
  maxDepth: 3,
  maxActiveChildren: 8,
  maxBlockingSpawnsPerRun: 3,
  rollingWaveMaxReadyFrontier: 12,
  minTitleLength: 4,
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

  const subtreeHeight =
    shouldCheckDepth && input.childId !== undefined
      ? repo.getSubtreeHeight(input.childId)
      : 0

  for (const parentId of allParentIds) {
    // Guard 1: Max nesting depth (root = 0, maxDepth = 3), accounting for attached subtree height
    if (shouldCheckDepth) {
      const parentDepth = repo.getDepth(parentId)
      const nextDepth = parentDepth + 1 + subtreeHeight
      if (nextDepth > policy.maxDepth) {
        recordOrThrow(
          'ERR_FORK_MAX_DEPTH',
          `Nesting depth ${nextDepth} exceeds maxDepth ${policy.maxDepth} under parent ${parentId}`,
          {
            parentId,
            childId: input.childId ?? null,
            parentDepth,
            subtreeHeight,
            nextDepth,
            maxDepth: policy.maxDepth,
          },
        )
      }
    }

    // Guard 2: Max active children under the same parent
    if (shouldCheckActiveChildren) {
      const activeChildren = repo.countActiveChildren(parentId)
      if (activeChildren >= policy.maxActiveChildren) {
        recordOrThrow(
          'ERR_FORK_MAX_CHILDREN',
          `Parent ${parentId} already has ${activeChildren} active children (limit ${policy.maxActiveChildren})`,
          {
            parentId,
            activeChildren,
            maxActiveChildren: policy.maxActiveChildren,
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
