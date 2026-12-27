import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  UNASSIGNED_WORK_CLUSTER_KEY,
  computeWorkDagLayout,
  computeWorkReachableSubgraph,
  extractWorkNeighborhoodSubgraph,
  formatWorkDagEdgeId,
  type WorkDagEdgeInput,
  type WorkDagNodeInput,
  type WorkEdgeKind,
  type WorkEdgeSource,
  type WorkId,
} from '../dist/index.js'

function makeWork(
  id: WorkId,
  overrides: Partial<Omit<WorkDagNodeInput, 'id'>> = {},
): WorkDagNodeInput {
  return {
    id,
    title: `Work ${id}`,
    status: 'ready',
    projectKey: 'metis',
    ...overrides,
  }
}

function makeEdge(
  fromId: WorkId,
  toId: WorkId,
  kind: WorkEdgeKind = 'blocks',
  reason?: string,
  source?: WorkEdgeSource,
): WorkDagEdgeInput {
  return {
    fromId,
    toId,
    kind,
    ...(reason !== undefined ? { reason } : {}),
    ...(source !== undefined ? { source } : {}),
  }
}

function assertRectsDoNotOverlap(
  a: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  b: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  label: string,
): void {
  const separated =
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  assert.equal(separated, true, `Expected non-overlapping rects (${label})`)
}

describe('work-dag-layout', () => {
  it('handles empty graphs cleanly', () => {
    const layout = computeWorkDagLayout({ works: [], edges: [] })
    assert.deepEqual(layout.nodes, [])
    assert.deepEqual(layout.edges, [])
    assert.deepEqual(layout.clusters, [])
    assert.deepEqual(layout.layers, [])
    assert.deepEqual(layout.brokenCycleEdgeIds, [])
    assert.deepEqual(layout.bounds, {
      width: 0,
      height: 0,
      minX: 0,
      minY: 0,
      maxX: 0,
      maxY: 0,
    })
  })

  it('produces bit-for-bit deterministic coordinates across repeated runs and shuffled inputs', () => {
    const works: WorkDagNodeInput[] = [
      makeWork('wrk_a', { projectKey: 'metis', status: 'active' }),
      makeWork('wrk_b', { projectKey: 'metis', status: 'ready' }),
      makeWork('wrk_c', { projectKey: 'metis', status: 'blocked' }),
      makeWork('wrk_d', { projectKey: 'notes', status: 'shaping' }),
      makeWork('wrk_e', { projectKey: null, status: 'ready' }),
    ]
    const edges: WorkDagEdgeInput[] = [
      makeEdge('wrk_a', 'wrk_b', 'blocks'),
      makeEdge('wrk_a', 'wrk_c', 'parent_of'),
      makeEdge('wrk_b', 'wrk_c', 'supersedes'),
      makeEdge('wrk_b', 'wrk_d', 'discovered_from'),
      makeEdge('wrk_c', 'wrk_d', 'contradicts', 'API divergence'),
      makeEdge('wrk_d', 'wrk_e', 'relates_to'),
    ]

    const first = computeWorkDagLayout({
      works,
      edges,
      direction: 'LR',
      readyWorkIds: ['wrk_b', 'wrk_e'],
    })
    const second = computeWorkDagLayout({
      works,
      edges,
      direction: 'LR',
      readyWorkIds: ['wrk_b', 'wrk_e'],
    })
    const shuffled = computeWorkDagLayout({
      works: [works[4]!, works[2]!, works[0]!, works[3]!, works[1]!],
      edges: [edges[5]!, edges[3]!, edges[1]!, edges[4]!, edges[0]!, edges[2]!],
      direction: 'LR',
      readyWorkIds: ['wrk_e', 'wrk_b'],
    })

    assert.deepEqual(second, first)
    assert.deepEqual(shuffled, first)

    // Longest-path layers: a(0) -> b(1) -> c(2) -> d(3) -> e(4)
    assert.equal(first.nodesById.wrk_a?.layer, 0)
    assert.equal(first.nodesById.wrk_b?.layer, 1)
    assert.equal(first.nodesById.wrk_c?.layer, 2)
    assert.equal(first.nodesById.wrk_d?.layer, 3)
    assert.equal(first.nodesById.wrk_e?.layer, 4)

    // Every edge produces a valid cubic Bézier SVG path (`M ... C ...`).
    assert.equal(first.edges.length, 6)
    for (const edge of first.edges) {
      assert.match(
        edge.path,
        /^M -?\d+(\.\d+)? -?\d+(\.\d+)? C -?\d+(\.\d+)? -?\d+(\.\d+)?, -?\d+(\.\d+)? -?\d+(\.\d+)?, -?\d+(\.\d+)? -?\d+(\.\d+)?$/,
      )
      assert.equal(edge.reversedForLayout, false)
    }

    // Flags propagate accurately.
    assert.equal(first.nodesById.wrk_b?.isReadyFrontier, true)
    assert.equal(first.nodesById.wrk_a?.hasActiveExecution, true)
    assert.equal(first.nodesById.wrk_c?.hasBlockingAttention, true)
  })

  it('breaks pure causal cycles, mixed causal+weak cycles, and self-loops deterministically', () => {
    const pureCycle = computeWorkDagLayout({
      works: [makeWork('wrk_1'), makeWork('wrk_2'), makeWork('wrk_3')],
      edges: [
        makeEdge('wrk_1', 'wrk_2', 'blocks'),
        makeEdge('wrk_2', 'wrk_3', 'blocks'),
        makeEdge('wrk_3', 'wrk_1', 'blocks'),
        makeEdge('wrk_2', 'wrk_2', 'relates_to'),
        makeEdge('wrk_1', 'wrk_missing', 'blocks'),
      ],
      direction: 'LR',
    })

    // Dangling edge ignored; 3 cycle edges + 1 self-loop remain.
    assert.equal(pureCycle.edges.length, 4)
    assert.equal(pureCycle.brokenCycleEdgeIds.length, 2)
    assert.ok(pureCycle.brokenCycleEdgeIds.includes(formatWorkDagEdgeId('wrk_3', 'wrk_1', 'blocks')))
    assert.ok(pureCycle.brokenCycleEdgeIds.includes(formatWorkDagEdgeId('wrk_2', 'wrk_2', 'relates_to')))
    assert.equal(pureCycle.nodesById.wrk_1?.layer, 0)
    assert.equal(pureCycle.nodesById.wrk_2?.layer, 1)
    assert.equal(pureCycle.nodesById.wrk_3?.layer, 2)

    // Back-edges must still stay inside non-negative canvas bounds.
    assert.ok(pureCycle.bounds.minX >= 0)
    assert.ok(pureCycle.bounds.minY >= 0)
    assert.ok(pureCycle.bounds.width > 0)
    assert.ok(pureCycle.bounds.height > 0)
    for (const node of pureCycle.nodes) {
      assert.ok(Number.isFinite(node.x) && node.x >= 0)
      assert.ok(Number.isFinite(node.y) && node.y >= 0)
    }

    // Mixed causal + weak cycle: causal edges stay forward, weak edge is broken.
    const mixedCycle = computeWorkDagLayout({
      works: [makeWork('wrk_a'), makeWork('wrk_b'), makeWork('wrk_c')],
      edges: [
        makeEdge('wrk_a', 'wrk_b', 'blocks'),
        makeEdge('wrk_b', 'wrk_c', 'blocks'),
        makeEdge('wrk_c', 'wrk_a', 'relates_to'),
      ],
      direction: 'TD',
    })
    assert.deepEqual(mixedCycle.brokenCycleEdgeIds, [
      formatWorkDagEdgeId('wrk_c', 'wrk_a', 'relates_to'),
    ])
    assert.equal(mixedCycle.nodesById.wrk_a?.layer, 0)
    assert.equal(mixedCycle.nodesById.wrk_b?.layer, 1)
    assert.equal(mixedCycle.nodesById.wrk_c?.layer, 2)
  })

  it('reduces edge crossings via barycentric sweeps', () => {
    // Layer 0: wrk_a (index 0), wrk_b (index 1)
    // Layer 1 initially alphabetical: wrk_c (index 0), wrk_d (index 1)
    // Edges cross if alphabetical: a -> d and b -> c.
    // Barycentric sweep must place wrk_d above wrk_c so crossings drop to 0.
    const layout = computeWorkDagLayout({
      works: [
        makeWork('wrk_a'),
        makeWork('wrk_b'),
        makeWork('wrk_c'),
        makeWork('wrk_d'),
      ],
      edges: [
        makeEdge('wrk_a', 'wrk_d', 'blocks'),
        makeEdge('wrk_b', 'wrk_c', 'blocks'),
      ],
      direction: 'LR',
    })

    const a = layout.nodesById.wrk_a!
    const b = layout.nodesById.wrk_b!
    const c = layout.nodesById.wrk_c!
    const d = layout.nodesById.wrk_d!

    assert.ok(a.y < b.y)
    assert.ok(d.y < c.y, `Expected wrk_d (${d.y}) above wrk_c (${c.y}) to eliminate crossing`)
    assert.deepEqual(layout.layers[1], ['wrk_d', 'wrk_c'])
  })

  it('supports LR and TD directions with non-overlapping Project Cluster Frames', () => {
    const works: WorkDagNodeInput[] = [
      makeWork('wrk_m1', { projectKey: 'metis' }),
      makeWork('wrk_m2', { projectKey: 'metis' }),
      makeWork('wrk_n1', { projectKey: 'notes' }),
      makeWork('wrk_u1', { projectKey: null }),
    ]
    const edges: WorkDagEdgeInput[] = [
      makeEdge('wrk_m1', 'wrk_m2', 'blocks'),
      makeEdge('wrk_m2', 'wrk_n1', 'discovered_from'),
      makeEdge('wrk_m1', 'wrk_u1', 'relates_to'),
    ]

    for (const direction of ['LR', 'TD'] as const) {
      const layout = computeWorkDagLayout({ works, edges, direction })
      assert.equal(layout.direction, direction)
      assert.equal(layout.clusters.length, 3)

      // Named clusters sorted alphabetically, unassigned cluster last.
      assert.deepEqual(
        layout.clusters.map((c) => c.key),
        ['metis', 'notes', UNASSIGNED_WORK_CLUSTER_KEY],
      )

      // Every node sits strictly inside its cluster frame.
      const clusterByKey = new Map(layout.clusters.map((c) => [c.key, c]))
      for (const node of layout.nodes) {
        const cluster = clusterByKey.get(node.clusterKey)
        assert.ok(cluster, `Missing cluster for ${node.id}`)
        assert.ok(node.x >= cluster.x)
        assert.ok(node.x + node.width <= cluster.x + cluster.width)
        assert.ok(node.y >= cluster.y)
        assert.ok(node.y + node.height <= cluster.y + cluster.height)
      }

      // No two clusters overlap.
      for (let i = 0; i < layout.clusters.length; i += 1) {
        for (let j = i + 1; j < layout.clusters.length; j += 1) {
          assertRectsDoNotOverlap(
            layout.clusters[i]!,
            layout.clusters[j]!,
            `${direction} cluster ${layout.clusters[i]!.key} vs ${layout.clusters[j]!.key}`,
          )
        }
      }

      // No two nodes overlap.
      for (let i = 0; i < layout.nodes.length; i += 1) {
        for (let j = i + 1; j < layout.nodes.length; j += 1) {
          assertRectsDoNotOverlap(
            layout.nodes[i]!,
            layout.nodes[j]!,
            `${direction} node ${layout.nodes[i]!.id} vs ${layout.nodes[j]!.id}`,
          )
        }
      }

      // Directional progression invariant for forward edges.
      const m1 = layout.nodesById.wrk_m1!
      const m2 = layout.nodesById.wrk_m2!
      const n1 = layout.nodesById.wrk_n1!
      if (direction === 'LR') {
        assert.ok(m1.x < m2.x && m2.x < n1.x)
      } else {
        assert.ok(m1.y < m2.y && m2.y < n1.y)
      }

      // Cross-cluster edge detection.
      const crossEdge = layout.edges.find(
        (e) => e.fromId === 'wrk_m2' && e.toId === 'wrk_n1',
      )
      const intraEdge = layout.edges.find(
        (e) => e.fromId === 'wrk_m1' && e.toId === 'wrk_m2',
      )
      assert.equal(crossEdge?.isCrossCluster, true)
      assert.equal(intraEdge?.isCrossCluster, false)
    }
  })

  it('extracts deterministic 1-hop neighborhood subgraphs for L2 WorkItemHomeView', () => {
    const works: WorkDagNodeInput[] = [
      makeWork('wrk_root'),
      makeWork('wrk_up'),
      makeWork('wrk_center'),
      makeWork('wrk_down1'),
      makeWork('wrk_down2'),
      makeWork('wrk_far'),
    ]
    const edges: WorkDagEdgeInput[] = [
      makeEdge('wrk_root', 'wrk_up', 'blocks'),
      makeEdge('wrk_up', 'wrk_center', 'blocks'),
      makeEdge('wrk_center', 'wrk_down1', 'blocks'),
      makeEdge('wrk_center', 'wrk_down2', 'contradicts'),
      makeEdge('wrk_down1', 'wrk_down2', 'relates_to'),
      makeEdge('wrk_down1', 'wrk_far', 'blocks'),
    ]

    const hood = extractWorkNeighborhoodSubgraph(works, edges, 'wrk_center')
    assert.equal(hood.found, true)
    assert.deepEqual(
      hood.works.map((w) => w.id),
      ['wrk_up', 'wrk_center', 'wrk_down1', 'wrk_down2'],
    )
    assert.deepEqual(hood.upstreamIds, ['wrk_up'])
    assert.deepEqual(hood.downstreamIds, ['wrk_down1', 'wrk_down2'])
    assert.deepEqual(hood.neighborIds, ['wrk_down1', 'wrk_down2', 'wrk_up'])
    // Strict 1-hop incident edges exclude neighbor-to-neighbor edge by default.
    assert.equal(hood.edges.length, 3)

    const hoodWithInter = extractWorkNeighborhoodSubgraph(works, edges, 'wrk_center', {
      includeNeighborInterEdges: true,
    })
    assert.equal(hoodWithInter.edges.length, 4)

    const missing = extractWorkNeighborhoodSubgraph(works, edges, 'wrk_missing')
    assert.equal(missing.found, false)
    assert.deepEqual(missing.works, [])
    assert.deepEqual(missing.edges, [])
  })

  it('computes cycle-safe upstream & downstream reachable causal chains matching layout edge IDs', () => {
    const edges: WorkDagEdgeInput[] = [
      makeEdge('wrk_1', 'wrk_2', 'blocks'),
      makeEdge('wrk_2', 'wrk_3', 'blocks'),
      makeEdge('wrk_3', 'wrk_4', 'parent_of'),
      makeEdge('wrk_4', 'wrk_5', 'blocks'),
      makeEdge('wrk_side_a', 'wrk_side_b', 'blocks'),
      makeEdge('wrk_3', 'wrk_6', 'relates_to'),
    ]

    const chain = computeWorkReachableSubgraph(edges, 'wrk_3')
    assert.deepEqual(chain.upstreamNodeIds, ['wrk_1', 'wrk_2'])
    assert.deepEqual(chain.downstreamNodeIds, ['wrk_4', 'wrk_5', 'wrk_6'])
    assert.deepEqual(chain.relatedNodeIds, [
      'wrk_1',
      'wrk_2',
      'wrk_3',
      'wrk_4',
      'wrk_5',
      'wrk_6',
    ])
    assert.equal(chain.nodeIdSet.has('wrk_side_a'), false)
    assert.equal(chain.nodeIdSet.has('wrk_side_b'), false)
    assert.ok(chain.edgeIdSet.has(formatWorkDagEdgeId('wrk_1', 'wrk_2', 'blocks')))
    assert.ok(chain.edgeIdSet.has(formatWorkDagEdgeId('wrk_4', 'wrk_5', 'blocks')))

    // Filtered to causal `blocks` only excludes `parent_of` and `relates_to`.
    const blocksOnly = computeWorkReachableSubgraph(edges, 'wrk_3', {
      edgeKinds: ['blocks'],
    })
    assert.deepEqual(blocksOnly.upstreamNodeIds, ['wrk_1', 'wrk_2'])
    assert.deepEqual(blocksOnly.downstreamNodeIds, [])

    // Cycle safety on A -> B -> C -> A.
    const cyclicEdges: WorkDagEdgeInput[] = [
      makeEdge('wrk_a', 'wrk_b', 'blocks'),
      makeEdge('wrk_b', 'wrk_c', 'blocks'),
      makeEdge('wrk_c', 'wrk_a', 'blocks'),
    ]
    const cyclicReach = computeWorkReachableSubgraph(cyclicEdges, 'wrk_b')
    assert.deepEqual(cyclicReach.upstreamNodeIds, ['wrk_a', 'wrk_c'])
    assert.deepEqual(cyclicReach.downstreamNodeIds, ['wrk_a', 'wrk_c'])
    assert.deepEqual(cyclicReach.relatedNodeIds, ['wrk_a', 'wrk_b', 'wrk_c'])
  })

  it('derives hasActiveExecution strictly from activeWorkIds when explicitly provided', () => {
    const works: WorkDagNodeInput[] = [
      makeWork('wrk_idle_active', { status: 'active' }),
      makeWork('wrk_running_active', { status: 'active' }),
      makeWork('wrk_running_ready', { status: 'ready' }),
    ]

    // Explicitly passing an empty Set prevents idle `status === 'active'` works from pulsing.
    const emptyActive = computeWorkDagLayout({
      works,
      edges: [],
      activeWorkIds: new Set<WorkId>(),
    })
    assert.equal(emptyActive.nodesById.wrk_idle_active?.hasActiveExecution, false)
    assert.equal(emptyActive.nodesById.wrk_running_active?.hasActiveExecution, false)
    assert.equal(emptyActive.nodesById.wrk_running_ready?.hasActiveExecution, false)

    // Explicitly passing activeWorkIds marks only the listed works as actively executing.
    const selectiveActive = computeWorkDagLayout({
      works,
      edges: [],
      activeWorkIds: new Set<WorkId>(['wrk_running_active', 'wrk_running_ready']),
    })
    assert.equal(selectiveActive.nodesById.wrk_idle_active?.hasActiveExecution, false)
    assert.equal(selectiveActive.nodesById.wrk_running_active?.hasActiveExecution, true)
    assert.equal(selectiveActive.nodesById.wrk_running_ready?.hasActiveExecution, true)

    // Omitting activeWorkIds falls back to `status === 'active'`.
    const fallbackActive = computeWorkDagLayout({
      works,
      edges: [],
    })
    assert.equal(fallbackActive.nodesById.wrk_idle_active?.hasActiveExecution, true)
    assert.equal(fallbackActive.nodesById.wrk_running_active?.hasActiveExecution, true)
    assert.equal(fallbackActive.nodesById.wrk_running_ready?.hasActiveExecution, false)
  })

  it('preserves edge provenance source and node liveExecutionState / activeLeaseCount through layout and neighborhood extraction', () => {
    const works: WorkDagNodeInput[] = [
      makeWork('wrk_plan', {
        status: 'active',
        liveExecutionState: 'running',
        activeLeaseCount: 2,
      }),
      makeWork('wrk_dto', {
        status: 'review',
        liveExecution: { state: 'auditing' },
        activeLeases: [{ id: 'lse_1' }],
      }),
      makeWork('wrk_plain', {
        status: 'ready',
      }),
    ]
    const edges: WorkDagEdgeInput[] = [
      makeEdge('wrk_plan', 'wrk_dto', 'blocks', 'Planner DAG', 'planner'),
      makeEdge('wrk_dto', 'wrk_plain', 'blocks', 'Hotspot serialization', 'hotspot'),
      makeEdge('wrk_plan', 'wrk_plain', 'discovered_from', 'Runtime finding'),
    ]

    const layout = computeWorkDagLayout({ works, edges, direction: 'LR' })

    const planNode = layout.nodesById.wrk_plan
    assert.equal(planNode?.liveExecutionState, 'running')
    assert.equal(planNode?.activeLeaseCount, 2)

    const dtoNode = layout.nodesById.wrk_dto
    assert.equal(dtoNode?.liveExecutionState, 'auditing')
    assert.equal(dtoNode?.activeLeaseCount, 1)

    const plainNode = layout.nodesById.wrk_plain
    assert.equal('liveExecutionState' in (plainNode ?? {}), false)
    assert.equal('activeLeaseCount' in (plainNode ?? {}), false)

    const plannerEdge = layout.edges.find((e) => e.fromId === 'wrk_plan' && e.toId === 'wrk_dto')
    assert.equal(plannerEdge?.source, 'planner')
    const hotspotEdge = layout.edges.find((e) => e.fromId === 'wrk_dto' && e.toId === 'wrk_plain')
    assert.equal(hotspotEdge?.source, 'hotspot')
    const plainEdge = layout.edges.find((e) => e.fromId === 'wrk_plan' && e.toId === 'wrk_plain')
    assert.equal('source' in (plainEdge ?? {}), false)

    const hood = extractWorkNeighborhoodSubgraph(works, edges, 'wrk_dto')
    assert.equal(hood.found, true)
    assert.equal(
      hood.edges.find((e) => e.fromId === 'wrk_plan' && e.toId === 'wrk_dto')?.source,
      'planner',
    )
    assert.equal(
      hood.edges.find((e) => e.fromId === 'wrk_dto' && e.toId === 'wrk_plain')?.source,
      'hotspot',
    )
  })
})
