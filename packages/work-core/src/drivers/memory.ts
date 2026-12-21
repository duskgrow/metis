import type { WorkRepo } from '../ledger/repo.ts'
import type { MemoryHit, MemoryPort, MemoryScope } from '../ports/index.ts'
import { type Artifact, type ArtifactFreshness, WorkKernelError } from '../types.ts'

const ONE_HOP_GRAPH_BOOST = 1.3

export class LedgerMemoryDriver implements MemoryPort {
  readonly id = 'ledger_memory'
  private readonly repo: WorkRepo

  constructor(repo: WorkRepo) {
    this.repo = repo
  }

  async recall(query: string, scope: MemoryScope = {}): Promise<readonly MemoryHit[]> {
    const trimmed = query.trim()
    if (trimmed.length === 0) return []

    const limit = scope.limit ?? 10
    const onlyFresh = scope.onlyFresh !== false
    const includeWorks = scope.includeWorks !== false

    const oneHopIds = scope.workId ? this.repo.getOneHopNeighborIds(scope.workId) : null
    const boostForWork = (workId: Artifact['workId']): number => {
      if (!scope.workId) return 1.0
      if (workId === scope.workId) return ONE_HOP_GRAPH_BOOST
      if (oneHopIds?.has(workId)) return ONE_HOP_GRAPH_BOOST
      return 1.0
    }

    const hits: MemoryHit[] = []

    const artifactHits = this.repo.searchArtifacts(trimmed, {
      projectKey: scope.projectKey,
      kinds: scope.kinds,
      excludeFreshness: onlyFresh ? ['stale', 'superseded'] : [],
      limit: limit * 2,
    })

    for (const hit of artifactHits) {
      hits.push({
        source: 'artifact',
        id: hit.artifact.id,
        workId: hit.artifact.workId,
        title: hit.artifact.title,
        snippet: hit.artifact.l1Summary || hit.artifact.title,
        score: hit.score * boostForWork(hit.artifact.workId),
        freshness: hit.artifact.freshness,
        provenanceRef: `${hit.artifact.id}#sha256:${hit.artifact.contentHash.slice(0, 12)}`,
      })
    }

    if (includeWorks) {
      const workHits = this.repo.searchWorks(trimmed, {
        excludeStatuses: onlyFresh ? ['superseded', 'composted'] : [],
        excludeStale: onlyFresh,
        filterProjectKey: scope.projectKey,
        projectKey: scope.projectKey,
        projectBoost: scope.projectKey ? 1.25 : 1.0,
        limit: limit * 2,
      })

      for (const hit of workHits) {
        const workFreshness: ArtifactFreshness =
          hit.work.status === 'superseded' || hit.work.status === 'composted'
            ? 'superseded'
            : hit.work.traits.stale === true
              ? 'stale'
              : 'fresh'
        if (onlyFresh && workFreshness !== 'fresh') continue
        hits.push({
          source: 'work',
          id: hit.work.id,
          workId: hit.work.id,
          title: hit.work.title,
          snippet: hit.work.summary || hit.work.livingSpec.slice(0, 160) || hit.work.title,
          score: hit.score * boostForWork(hit.work.id),
          freshness: workFreshness,
          provenanceRef: hit.work.id,
        })
      }
    }

    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    return hits.slice(0, limit)
  }

  async emitLesson(artifact: Artifact): Promise<void> {
    if (artifact.kind !== 'lesson') {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `LedgerMemoryDriver.emitLesson requires artifact kind 'lesson', got '${artifact.kind}'`,
      )
    }
    const persisted = this.repo.getArtifact(artifact.id)
    if (!persisted) {
      throw new WorkKernelError(
        'ERR_NOT_FOUND',
        `Lesson artifact must be persisted before emitLesson: ${artifact.id}`,
      )
    }
    this.repo.appendEvent({
      workId: artifact.workId,
      runId: artifact.runId,
      actor: 'memory:ledger',
      type: 'memory.lesson_emitted',
      payload: {
        artifactId: artifact.id,
        contentHash: artifact.contentHash,
        title: artifact.title,
      },
    })
  }
}
