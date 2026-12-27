import type {
  WorkEdgeKind,
  WorkEdgeSource,
  WorkId,
  WorkLiveExecutionState,
  WorkMountId,
  WorkStatus,
} from '@metis/protocol'

export type WorkDagDirection = 'LR' | 'TD'

export interface WorkDagPoint {
  readonly x: number
  readonly y: number
}

export interface WorkDagNodeInput {
  readonly id: WorkId
  readonly title: string
  readonly status: WorkStatus
  readonly projectKey?: string | null
  readonly workspaceMountId?: WorkMountId | null
  readonly priorityScore?: number
  readonly summary?: string
  readonly updatedAt?: string
  readonly liveExecutionState?: WorkLiveExecutionState
  readonly activeLeaseCount?: number
  readonly liveExecution?: { readonly state: WorkLiveExecutionState } | null
  readonly activeLeases?: readonly unknown[]
}

export interface WorkDagEdgeInput {
  readonly fromId: WorkId
  readonly toId: WorkId
  readonly kind: WorkEdgeKind
  readonly reason?: string
  readonly source?: WorkEdgeSource
  readonly createdAt?: string
}

export interface WorkDagLayoutInput {
  readonly works: readonly WorkDagNodeInput[]
  readonly edges: readonly WorkDagEdgeInput[]
  readonly direction?: WorkDagDirection
  readonly readyWorkIds?: readonly WorkId[] | ReadonlySet<WorkId>
  readonly readyFrontier?: readonly { readonly work: { readonly id: WorkId } }[]
  readonly activeWorkIds?: readonly WorkId[] | ReadonlySet<WorkId>
  readonly blockedWorkIds?: readonly WorkId[] | ReadonlySet<WorkId>
  readonly nodeWidth?: number
  readonly nodeHeight?: number
  readonly layerGap?: number
  readonly nodeGap?: number
  readonly clusterPadding?: number
  readonly clusterGap?: number
  readonly clusterHeaderHeight?: number
  readonly canvasPadding?: number
  readonly unassignedClusterLabel?: string
}

export interface WorkDagPositionedNode {
  readonly id: WorkId
  readonly title: string
  readonly status: WorkStatus
  readonly projectKey: string | null
  readonly clusterKey: string
  readonly layer: number
  readonly orderInLayer: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly centerX: number
  readonly centerY: number
  readonly isReadyFrontier: boolean
  readonly hasActiveExecution: boolean
  readonly hasBlockingAttention: boolean
  readonly liveExecutionState?: WorkLiveExecutionState
  readonly activeLeaseCount?: number
}

export interface WorkDagPositionedEdge {
  readonly id: string
  readonly fromId: WorkId
  readonly toId: WorkId
  readonly kind: WorkEdgeKind
  readonly reason?: string
  readonly source?: WorkEdgeSource
  readonly reversedForLayout: boolean
  readonly isCrossCluster: boolean
  readonly path: string
  readonly sourcePoint: WorkDagPoint
  readonly targetPoint: WorkDagPoint
  readonly controlPoint1: WorkDagPoint
  readonly controlPoint2: WorkDagPoint
  readonly labelPoint: WorkDagPoint
}

export interface WorkDagClusterFrame {
  readonly key: string
  readonly projectKey: string | null
  readonly label: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly nodeIds: readonly WorkId[]
  readonly layerSpan: {
    readonly min: number
    readonly max: number
  }
}

export interface WorkDagBounds {
  readonly width: number
  readonly height: number
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
}

export interface WorkDagLayoutResult {
  readonly direction: WorkDagDirection
  readonly nodes: readonly WorkDagPositionedNode[]
  readonly nodesById: Readonly<Record<string, WorkDagPositionedNode>>
  readonly edges: readonly WorkDagPositionedEdge[]
  readonly clusters: readonly WorkDagClusterFrame[]
  readonly layers: readonly (readonly WorkId[])[]
  readonly brokenCycleEdgeIds: readonly string[]
  readonly bounds: WorkDagBounds
}

export interface WorkNeighborhoodOptions {
  readonly includeNeighborInterEdges?: boolean
}

export interface WorkNeighborhoodSubgraph<
  TWork extends WorkDagNodeInput = WorkDagNodeInput,
  TEdge extends WorkDagEdgeInput = WorkDagEdgeInput,
> {
  readonly centerWorkId: WorkId
  readonly found: boolean
  readonly works: readonly TWork[]
  readonly edges: readonly TEdge[]
  readonly upstreamIds: readonly WorkId[]
  readonly downstreamIds: readonly WorkId[]
  readonly neighborIds: readonly WorkId[]
}

export interface WorkReachableOptions {
  readonly edgeKinds?: readonly WorkEdgeKind[]
}

export interface WorkReachableSubgraph {
  readonly focusWorkId: WorkId
  readonly upstreamNodeIds: readonly WorkId[]
  readonly downstreamNodeIds: readonly WorkId[]
  readonly relatedNodeIds: readonly WorkId[]
  readonly upstreamEdgeIds: readonly string[]
  readonly downstreamEdgeIds: readonly string[]
  readonly relatedEdgeIds: readonly string[]
  readonly nodeIdSet: ReadonlySet<WorkId>
  readonly edgeIdSet: ReadonlySet<string>
}

export const UNASSIGNED_WORK_CLUSTER_KEY = '__unassigned__' as const

export const DEFAULT_WORK_DAG_LAYOUT_METRICS = {
  nodeWidth: 224,
  nodeHeight: 74,
  layerGap: 92,
  nodeGap: 22,
  clusterPadding: 20,
  clusterGap: 32,
  clusterHeaderHeight: 34,
  canvasPadding: 28,
  unassignedClusterLabel: '未绑定工作区',
} as const

const EDGE_KIND_PRIORITY: Readonly<Record<WorkEdgeKind, number>> = {
  blocks: 0,
  parent_of: 1,
  supersedes: 2,
  discovered_from: 3,
  contradicts: 4,
  relates_to: 5,
}

const CAUSAL_EDGE_KINDS: ReadonlySet<WorkEdgeKind> = new Set([
  'blocks',
  'parent_of',
  'supersedes',
  'discovered_from',
])

function compareCodePoint(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function roundCoord(value: number): number {
  return Math.round(value * 10) / 10
}

function formatNum(value: number): string {
  const rounded = roundCoord(value)
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

function normalizeProjectKey(projectKey: string | null | undefined): string | null {
  if (typeof projectKey !== 'string') return null
  const trimmed = projectKey.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toIdSet(
  input: readonly WorkId[] | ReadonlySet<WorkId> | undefined,
): Set<WorkId> {
  if (!input) return new Set()
  return input instanceof Set ? new Set(input) : new Set(input)
}

function clampMetric(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, value)
}

/**
 * Canonical deterministic edge identifier shared between layout results and reachability queries.
 */
export function formatWorkDagEdgeId(
  fromId: WorkId,
  toId: WorkId,
  kind: WorkEdgeKind,
): string {
  return `${fromId}->${toId}:${kind}`
}

interface CanonicalEdge {
  readonly id: string
  readonly fromId: WorkId
  readonly toId: WorkId
  readonly kind: WorkEdgeKind
  readonly reason?: string
  readonly source?: WorkEdgeSource
}

interface RawEdgeGeometry {
  readonly edge: CanonicalEdge
  readonly reversedForLayout: boolean
  readonly isCrossCluster: boolean
  readonly sourcePoint: WorkDagPoint
  readonly targetPoint: WorkDagPoint
  readonly controlPoint1: WorkDagPoint
  readonly controlPoint2: WorkDagPoint
}

function canReach(
  adjacency: ReadonlyMap<WorkId, readonly WorkId[]>,
  start: WorkId,
  target: WorkId,
): boolean {
  if (start === target) return true
  const visited = new Set<WorkId>([start])
  const queue: WorkId[] = [start]
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    if (cur === undefined) continue
    const neighbors = adjacency.get(cur)
    if (!neighbors) continue
    for (const next of neighbors) {
      if (next === target) return true
      if (!visited.has(next)) {
        visited.add(next)
        queue.push(next)
      }
    }
  }
  return false
}

function buildAcyclicEdgeSet(
  nodeIds: readonly WorkId[],
  edges: readonly CanonicalEdge[],
): {
  readonly dagEdges: readonly CanonicalEdge[]
  readonly reversedEdgeIds: ReadonlySet<string>
} {
  const reversedEdgeIds = new Set<string>()
  const causalEdges: CanonicalEdge[] = []
  const weakEdges: CanonicalEdge[] = []

  for (const edge of edges) {
    if (edge.fromId === edge.toId) {
      reversedEdgeIds.add(edge.id)
      continue
    }
    if (CAUSAL_EDGE_KINDS.has(edge.kind)) {
      causalEdges.push(edge)
    } else {
      weakEdges.push(edge)
    }
  }

  // Pass 1: Deterministic 3-color DFS on causal edges to break causal-only cycles.
  const causalOutgoing = new Map<WorkId, CanonicalEdge[]>()
  const causalInDegree = new Map<WorkId, number>()
  for (const id of nodeIds) {
    causalOutgoing.set(id, [])
    causalInDegree.set(id, 0)
  }
  for (const edge of causalEdges) {
    causalOutgoing.get(edge.fromId)?.push(edge)
    causalInDegree.set(edge.toId, (causalInDegree.get(edge.toId) ?? 0) + 1)
  }
  for (const list of causalOutgoing.values()) {
    list.sort((a, b) => {
      const kindDiff = EDGE_KIND_PRIORITY[a.kind] - EDGE_KIND_PRIORITY[b.kind]
      if (kindDiff !== 0) return kindDiff
      return compareCodePoint(a.toId, b.toId)
    })
  }

  // Visit roots (lowest causal in-degree) first for predictable cycle cut points.
  const dfsStartOrder = [...nodeIds].sort((a, b) => {
    const inDiff = (causalInDegree.get(a) ?? 0) - (causalInDegree.get(b) ?? 0)
    if (inDiff !== 0) return inDiff
    return compareCodePoint(a, b)
  })

  // 0 = unvisited, 1 = on stack, 2 = completed
  const color = new Map<WorkId, number>()
  for (const id of nodeIds) color.set(id, 0)

  const visitIterative = (startId: WorkId): void => {
    const stack: Array<{ readonly id: WorkId; nextIdx: number }> = [
      { id: startId, nextIdx: 0 },
    ]
    color.set(startId, 1)

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      if (!frame) break
      const outgoing = causalOutgoing.get(frame.id) ?? []
      if (frame.nextIdx >= outgoing.length) {
        color.set(frame.id, 2)
        stack.pop()
        continue
      }
      const edge = outgoing[frame.nextIdx]
      frame.nextIdx += 1
      if (!edge) continue
      const targetColor = color.get(edge.toId) ?? 0
      if (targetColor === 1) {
        reversedEdgeIds.add(edge.id)
      } else if (targetColor === 0) {
        color.set(edge.toId, 1)
        stack.push({ id: edge.toId, nextIdx: 0 })
      }
    }
  }

  for (const id of dfsStartOrder) {
    if ((color.get(id) ?? 0) === 0) {
      visitIterative(id)
    }
  }

  const dagEdges: CanonicalEdge[] = []
  const dagAdj = new Map<WorkId, WorkId[]>()
  for (const id of nodeIds) dagAdj.set(id, [])

  for (const edge of causalEdges) {
    if (reversedEdgeIds.has(edge.id)) continue
    dagEdges.push(edge)
    dagAdj.get(edge.fromId)?.push(edge.toId)
  }

  // Pass 2: Add weak edges (`contradicts`, `relates_to`) only when they do not introduce a cycle.
  const sortedWeak = [...weakEdges].sort((a, b) => {
    const kindDiff = EDGE_KIND_PRIORITY[a.kind] - EDGE_KIND_PRIORITY[b.kind]
    if (kindDiff !== 0) return kindDiff
    const fromDiff = compareCodePoint(a.fromId, b.fromId)
    if (fromDiff !== 0) return fromDiff
    return compareCodePoint(a.toId, b.toId)
  })

  for (const edge of sortedWeak) {
    if (canReach(dagAdj, edge.toId, edge.fromId)) {
      reversedEdgeIds.add(edge.id)
      continue
    }
    dagEdges.push(edge)
    dagAdj.get(edge.fromId)?.push(edge.toId)
  }

  return { dagEdges, reversedEdgeIds }
}

function assignLongestPathLayers(
  nodeIds: readonly WorkId[],
  dagEdges: readonly CanonicalEdge[],
): Map<WorkId, number> {
  const inDegree = new Map<WorkId, number>()
  const outgoing = new Map<WorkId, WorkId[]>()
  for (const id of nodeIds) {
    inDegree.set(id, 0)
    outgoing.set(id, [])
  }
  for (const edge of dagEdges) {
    outgoing.get(edge.fromId)?.push(edge.toId)
    inDegree.set(edge.toId, (inDegree.get(edge.toId) ?? 0) + 1)
  }

  // Deterministic Kahn topological order.
  const ready: WorkId[] = []
  for (const id of nodeIds) {
    if ((inDegree.get(id) ?? 0) === 0) {
      ready.push(id)
    }
  }
  ready.sort(compareCodePoint)

  const layerById = new Map<WorkId, number>()
  for (const id of nodeIds) layerById.set(id, 0)

  const processed = new Set<WorkId>()
  while (ready.length > 0) {
    const cur = ready.shift()
    if (cur === undefined) break
    processed.add(cur)
    const curLayer = layerById.get(cur) ?? 0
    const nextIds = outgoing.get(cur) ?? []
    for (const nextId of nextIds) {
      const candidateLayer = curLayer + 1
      if (candidateLayer > (layerById.get(nextId) ?? 0)) {
        layerById.set(nextId, candidateLayer)
      }
      const remaining = (inDegree.get(nextId) ?? 1) - 1
      inDegree.set(nextId, remaining)
      if (remaining === 0) {
        ready.push(nextId)
        ready.sort(compareCodePoint)
      }
    }
  }

  // Defensive fallback (should be unreachable because dagEdges is acyclic).
  for (const id of nodeIds) {
    if (!processed.has(id) && !layerById.has(id)) {
      layerById.set(id, 0)
    }
  }

  return layerById
}

function buildCubicPath(
  source: WorkDagPoint,
  c1: WorkDagPoint,
  c2: WorkDagPoint,
  target: WorkDagPoint,
): string {
  return `M ${formatNum(source.x)} ${formatNum(source.y)} C ${formatNum(c1.x)} ${formatNum(c1.y)}, ${formatNum(c2.x)} ${formatNum(c2.y)}, ${formatNum(target.x)} ${formatNum(target.y)}`
}

function evaluateCubicMidpoint(
  p0: WorkDagPoint,
  p1: WorkDagPoint,
  p2: WorkDagPoint,
  p3: WorkDagPoint,
): WorkDagPoint {
  return {
    x: roundCoord(0.125 * p0.x + 0.375 * p1.x + 0.375 * p2.x + 0.125 * p3.x),
    y: roundCoord(0.125 * p0.y + 0.375 * p1.y + 0.375 * p2.y + 0.125 * p3.y),
  }
}

/**
 * Deterministic, zero-dependency layered SVG DAG layout engine for Metis Work OS.
 *
 * Guarantees:
 * - Cycle-safe longest-path layering (never throws or loops infinitely on cyclic graphs)
 * - Barycentric crossing minimization across layers
 * - Non-overlapping Project Cluster Frames
 * - Bit-for-bit deterministic coordinates & cubic Bézier SVG edge paths across repeated runs
 */
export function computeWorkDagLayout(input: WorkDagLayoutInput): WorkDagLayoutResult {
  const direction: WorkDagDirection = input.direction === 'TD' ? 'TD' : 'LR'
  const nodeWidth = clampMetric(
    input.nodeWidth,
    DEFAULT_WORK_DAG_LAYOUT_METRICS.nodeWidth,
    40,
  )
  const nodeHeight = clampMetric(
    input.nodeHeight,
    DEFAULT_WORK_DAG_LAYOUT_METRICS.nodeHeight,
    24,
  )
  const layerGap = clampMetric(
    input.layerGap,
    DEFAULT_WORK_DAG_LAYOUT_METRICS.layerGap,
    16,
  )
  const nodeGap = clampMetric(
    input.nodeGap,
    DEFAULT_WORK_DAG_LAYOUT_METRICS.nodeGap,
    8,
  )
  const clusterPadding = clampMetric(
    input.clusterPadding,
    DEFAULT_WORK_DAG_LAYOUT_METRICS.clusterPadding,
    8,
  )
  const clusterGap = clampMetric(
    input.clusterGap,
    DEFAULT_WORK_DAG_LAYOUT_METRICS.clusterGap,
    12,
  )
  const clusterHeaderHeight = clampMetric(
    input.clusterHeaderHeight,
    DEFAULT_WORK_DAG_LAYOUT_METRICS.clusterHeaderHeight,
    16,
  )
  const canvasPadding = clampMetric(
    input.canvasPadding,
    DEFAULT_WORK_DAG_LAYOUT_METRICS.canvasPadding,
    8,
  )
  const unassignedClusterLabel =
    input.unassignedClusterLabel ?? DEFAULT_WORK_DAG_LAYOUT_METRICS.unassignedClusterLabel

  // Deduplicate and canonicalize nodes by WorkId for permutation-invariant determinism.
  const workMap = new Map<WorkId, WorkDagNodeInput>()
  for (const work of input.works) {
    if (!workMap.has(work.id)) {
      workMap.set(work.id, work)
    }
  }
  const canonicalNodeIds = Array.from(workMap.keys()).sort(compareCodePoint)

  if (canonicalNodeIds.length === 0) {
    return {
      direction,
      nodes: [],
      nodesById: {},
      edges: [],
      clusters: [],
      layers: [],
      brokenCycleEdgeIds: [],
      bounds: { width: 0, height: 0, minX: 0, minY: 0, maxX: 0, maxY: 0 },
    }
  }

  const readySet = toIdSet(input.readyWorkIds)
  if (input.readyFrontier) {
    for (const entry of input.readyFrontier) {
      readySet.add(entry.work.id)
    }
  }
  const hasExplicitActiveWorkIds = input.activeWorkIds !== undefined
  const activeSet = toIdSet(input.activeWorkIds)
  const blockedSet = toIdSet(input.blockedWorkIds)

  // Deduplicate and canonicalize edges whose endpoints exist in workMap.
  const edgeMap = new Map<string, CanonicalEdge>()
  for (const edge of input.edges) {
    if (!workMap.has(edge.fromId) || !workMap.has(edge.toId)) continue
    const id = formatWorkDagEdgeId(edge.fromId, edge.toId, edge.kind)
    if (!edgeMap.has(id)) {
      edgeMap.set(id, {
        id,
        fromId: edge.fromId,
        toId: edge.toId,
        kind: edge.kind,
        ...(edge.reason !== undefined ? { reason: edge.reason } : {}),
        ...(edge.source !== undefined ? { source: edge.source } : {}),
      })
    }
  }
  const canonicalEdges = Array.from(edgeMap.values()).sort((a, b) => {
    const fromDiff = compareCodePoint(a.fromId, b.fromId)
    if (fromDiff !== 0) return fromDiff
    const toDiff = compareCodePoint(a.toId, b.toId)
    if (toDiff !== 0) return toDiff
    return EDGE_KIND_PRIORITY[a.kind] - EDGE_KIND_PRIORITY[b.kind]
  })

  // Step 1: Cycle-safe DAG extraction + longest-path layering.
  const { dagEdges, reversedEdgeIds } = buildAcyclicEdgeSet(
    canonicalNodeIds,
    canonicalEdges,
  )
  const layerById = assignLongestPathLayers(canonicalNodeIds, dagEdges)
  let maxLayer = 0
  for (const layer of layerById.values()) {
    if (layer > maxLayer) maxLayer = layer
  }

  // Step 2: Group nodes by project cluster key.
  const clusterKeyByNode = new Map<WorkId, string>()
  const clusterNodesMap = new Map<string, WorkId[]>()
  for (const id of canonicalNodeIds) {
    const work = workMap.get(id)
    const projectKey = normalizeProjectKey(work?.projectKey)
    const clusterKey = projectKey ?? UNASSIGNED_WORK_CLUSTER_KEY
    clusterKeyByNode.set(id, clusterKey)
    const bucket = clusterNodesMap.get(clusterKey)
    if (bucket) {
      bucket.push(id)
    } else {
      clusterNodesMap.set(clusterKey, [id])
    }
  }

  // Deterministic cluster order: named projects sorted by code point, unassigned last.
  const clusterKeys = Array.from(clusterNodesMap.keys()).sort((a, b) => {
    if (a === UNASSIGNED_WORK_CLUSTER_KEY && b !== UNASSIGNED_WORK_CLUSTER_KEY) return 1
    if (b === UNASSIGNED_WORK_CLUSTER_KEY && a !== UNASSIGNED_WORK_CLUSTER_KEY) return -1
    return compareCodePoint(a, b)
  })

  // Partition nodes into `(clusterKey, layer)` cells.
  const clusterLayerBuckets = new Map<string, Map<number, WorkId[]>>()
  for (const clusterKey of clusterKeys) {
    const byLayer = new Map<number, WorkId[]>()
    const members = clusterNodesMap.get(clusterKey) ?? []
    for (const id of members) {
      const layer = layerById.get(id) ?? 0
      const list = byLayer.get(layer)
      if (list) {
        list.push(id)
      } else {
        byLayer.set(layer, [id])
      }
    }
    for (const list of byLayer.values()) {
      list.sort(compareCodePoint)
    }
    clusterLayerBuckets.set(clusterKey, byLayer)
  }

  // Build adjacency maps for barycentric crossing minimization (using DAG edges).
  const parentsByNode = new Map<WorkId, WorkId[]>()
  const childrenByNode = new Map<WorkId, WorkId[]>()
  for (const id of canonicalNodeIds) {
    parentsByNode.set(id, [])
    childrenByNode.set(id, [])
  }
  for (const edge of dagEdges) {
    parentsByNode.get(edge.toId)?.push(edge.fromId)
    childrenByNode.get(edge.fromId)?.push(edge.toId)
  }

  // Step 3: Barycentric crossing minimization across layers (4 alternating sweeps).
  const globalOrderByNode = new Map<WorkId, number>()
  const recomputeGlobalOrder = (): void => {
    for (let layer = 0; layer <= maxLayer; layer += 1) {
      let rank = 0
      for (const clusterKey of clusterKeys) {
        const list = clusterLayerBuckets.get(clusterKey)?.get(layer)
        if (!list) continue
        for (const id of list) {
          globalOrderByNode.set(id, rank)
          rank += 1
        }
      }
    }
  }
  recomputeGlobalOrder()

  const sortLayerByBarycenter = (layer: number, directionSweep: 'forward' | 'backward'): void => {
    const adjacentLayer = directionSweep === 'forward' ? layer - 1 : layer + 1
    for (const clusterKey of clusterKeys) {
      const list = clusterLayerBuckets.get(clusterKey)?.get(layer)
      if (!list || list.length <= 1) continue

      const scored = list.map((id, currentIdx) => {
        const neighbors =
          directionSweep === 'forward'
            ? (parentsByNode.get(id) ?? [])
            : (childrenByNode.get(id) ?? [])
        const directNeighbors = neighbors.filter(
          (nId) => (layerById.get(nId) ?? -1) === adjacentLayer,
        )
        const effectiveNeighbors =
          directNeighbors.length > 0 ? directNeighbors : neighbors
        let barycenter: number
        if (effectiveNeighbors.length > 0) {
          let sum = 0
          for (const nId of effectiveNeighbors) {
            sum += globalOrderByNode.get(nId) ?? 0
          }
          barycenter = sum / effectiveNeighbors.length
        } else {
          barycenter = globalOrderByNode.get(id) ?? currentIdx
        }
        return { id, barycenter, currentIdx }
      })

      scored.sort((a, b) => {
        if (a.barycenter !== b.barycenter) return a.barycenter - b.barycenter
        if (a.currentIdx !== b.currentIdx) return a.currentIdx - b.currentIdx
        return compareCodePoint(a.id, b.id)
      })

      for (let i = 0; i < scored.length; i += 1) {
        const entry = scored[i]
        if (entry) list[i] = entry.id
      }
    }
    recomputeGlobalOrder()
  }

  for (let pass = 0; pass < 4; pass += 1) {
    for (let layer = 1; layer <= maxLayer; layer += 1) {
      sortLayerByBarycenter(layer, 'forward')
    }
    for (let layer = maxLayer - 1; layer >= 0; layer -= 1) {
      sortLayerByBarycenter(layer, 'backward')
    }
  }

  // Collect canonical per-layer node lists (in final cross-axis visual order).
  const layers: WorkId[][] = []
  const orderInLayerByNode = new Map<WorkId, number>()
  for (let layer = 0; layer <= maxLayer; layer += 1) {
    const layerIds: WorkId[] = []
    for (const clusterKey of clusterKeys) {
      const bucket = clusterLayerBuckets.get(clusterKey)?.get(layer)
      if (!bucket) continue
      for (const id of bucket) {
        orderInLayerByNode.set(id, layerIds.length)
        layerIds.push(id)
      }
    }
    layers.push(layerIds)
  }

  // Step 4: Assign non-overlapping swimlane coordinates for clusters and nodes.
  interface MutableNodePos {
    readonly id: WorkId
    readonly work: WorkDagNodeInput
    readonly projectKey: string | null
    readonly clusterKey: string
    readonly layer: number
    readonly orderInLayer: number
    x: number
    y: number
  }

  interface MutableClusterBox {
    readonly key: string
    readonly projectKey: string | null
    readonly label: string
    x: number
    y: number
    readonly width: number
    readonly height: number
    readonly nodeIds: readonly WorkId[]
    readonly layerSpan: { readonly min: number; readonly max: number }
  }

  const mutableNodes = new Map<WorkId, MutableNodePos>()
  const mutableClusters: MutableClusterBox[] = []

  if (direction === 'LR') {
    const layerOriginX = (layer: number): number =>
      canvasPadding + clusterPadding + layer * (nodeWidth + layerGap)

    let cursorY = canvasPadding
    for (const clusterKey of clusterKeys) {
      const byLayer = clusterLayerBuckets.get(clusterKey)
      if (!byLayer) continue

      let minLayer = Number.POSITIVE_INFINITY
      let maxClusterLayer = Number.NEGATIVE_INFINITY
      let maxColumnSize = 1
      const clusterNodeIds: WorkId[] = []

      for (const [layer, ids] of byLayer.entries()) {
        if (ids.length === 0) continue
        if (layer < minLayer) minLayer = layer
        if (layer > maxClusterLayer) maxClusterLayer = layer
        if (ids.length > maxColumnSize) maxColumnSize = ids.length
      }

      const contentHeight =
        maxColumnSize * nodeHeight + Math.max(0, maxColumnSize - 1) * nodeGap
      const clusterHeight = clusterHeaderHeight + clusterPadding * 2 + contentHeight
      const clusterX = layerOriginX(minLayer) - clusterPadding
      const clusterRight =
        layerOriginX(maxClusterLayer) + nodeWidth + clusterPadding
      const clusterWidth = clusterRight - clusterX

      for (let layer = minLayer; layer <= maxClusterLayer; layer += 1) {
        const ids = byLayer.get(layer)
        if (!ids || ids.length === 0) continue
        const colHeight =
          ids.length * nodeHeight + Math.max(0, ids.length - 1) * nodeGap
        const colStartY =
          cursorY +
          clusterHeaderHeight +
          clusterPadding +
          (contentHeight - colHeight) / 2

        for (let idx = 0; idx < ids.length; idx += 1) {
          const id = ids[idx]
          if (id === undefined) continue
          const work = workMap.get(id)
          if (!work) continue
          clusterNodeIds.push(id)
          mutableNodes.set(id, {
            id,
            work,
            projectKey: normalizeProjectKey(work.projectKey),
            clusterKey,
            layer,
            orderInLayer: orderInLayerByNode.get(id) ?? idx,
            x: roundCoord(layerOriginX(layer)),
            y: roundCoord(colStartY + idx * (nodeHeight + nodeGap)),
          })
        }
      }

      const projectKey =
        clusterKey === UNASSIGNED_WORK_CLUSTER_KEY ? null : clusterKey
      mutableClusters.push({
        key: clusterKey,
        projectKey,
        label: projectKey ?? unassignedClusterLabel,
        x: roundCoord(clusterX),
        y: roundCoord(cursorY),
        width: roundCoord(clusterWidth),
        height: roundCoord(clusterHeight),
        nodeIds: clusterNodeIds,
        layerSpan: { min: minLayer, max: maxClusterLayer },
      })

      cursorY += clusterHeight + clusterGap
    }
  } else {
    // TD (top-down): layers advance along Y, clusters occupy disjoint X swimlanes.
    const layerOriginY = (layer: number): number =>
      canvasPadding +
      clusterHeaderHeight +
      clusterPadding +
      layer * (nodeHeight + layerGap)

    let cursorX = canvasPadding
    for (const clusterKey of clusterKeys) {
      const byLayer = clusterLayerBuckets.get(clusterKey)
      if (!byLayer) continue

      let minLayer = Number.POSITIVE_INFINITY
      let maxClusterLayer = Number.NEGATIVE_INFINITY
      let maxRowSize = 1
      const clusterNodeIds: WorkId[] = []

      for (const [layer, ids] of byLayer.entries()) {
        if (ids.length === 0) continue
        if (layer < minLayer) minLayer = layer
        if (layer > maxClusterLayer) maxClusterLayer = layer
        if (ids.length > maxRowSize) maxRowSize = ids.length
      }

      const contentWidth =
        maxRowSize * nodeWidth + Math.max(0, maxRowSize - 1) * nodeGap
      const clusterWidth = clusterPadding * 2 + contentWidth
      const clusterY = layerOriginY(minLayer) - clusterHeaderHeight - clusterPadding
      const clusterBottom =
        layerOriginY(maxClusterLayer) + nodeHeight + clusterPadding
      const clusterHeight = clusterBottom - clusterY

      for (let layer = minLayer; layer <= maxClusterLayer; layer += 1) {
        const ids = byLayer.get(layer)
        if (!ids || ids.length === 0) continue
        const rowWidth =
          ids.length * nodeWidth + Math.max(0, ids.length - 1) * nodeGap
        const rowStartX =
          cursorX + clusterPadding + (contentWidth - rowWidth) / 2

        for (let idx = 0; idx < ids.length; idx += 1) {
          const id = ids[idx]
          if (id === undefined) continue
          const work = workMap.get(id)
          if (!work) continue
          clusterNodeIds.push(id)
          mutableNodes.set(id, {
            id,
            work,
            projectKey: normalizeProjectKey(work.projectKey),
            clusterKey,
            layer,
            orderInLayer: orderInLayerByNode.get(id) ?? idx,
            x: roundCoord(rowStartX + idx * (nodeWidth + nodeGap)),
            y: roundCoord(layerOriginY(layer)),
          })
        }
      }

      const projectKey =
        clusterKey === UNASSIGNED_WORK_CLUSTER_KEY ? null : clusterKey
      mutableClusters.push({
        key: clusterKey,
        projectKey,
        label: projectKey ?? unassignedClusterLabel,
        x: roundCoord(cursorX),
        y: roundCoord(clusterY),
        width: roundCoord(clusterWidth),
        height: roundCoord(clusterHeight),
        nodeIds: clusterNodeIds,
        layerSpan: { min: minLayer, max: maxClusterLayer },
      })

      cursorX += clusterWidth + clusterGap
    }
  }

  // Step 5: Compute cubic Bézier edge geometries (with parallel multi-edge spreading).
  const pairGroups = new Map<string, CanonicalEdge[]>()
  for (const edge of canonicalEdges) {
    const pairKey = `${edge.fromId}\0${edge.toId}`
    const group = pairGroups.get(pairKey)
    if (group) {
      group.push(edge)
    } else {
      pairGroups.set(pairKey, [edge])
    }
  }

  const rawEdges: RawEdgeGeometry[] = []
  for (const edge of canonicalEdges) {
    const fromNode = mutableNodes.get(edge.fromId)
    const toNode = mutableNodes.get(edge.toId)
    if (!fromNode || !toNode) continue

    const pairKey = `${edge.fromId}\0${edge.toId}`
    const siblings = pairGroups.get(pairKey) ?? [edge]
    const siblingIdx = siblings.indexOf(edge)
    const parallelOffset = (siblingIdx - (siblings.length - 1) / 2) * 10
    const reversedForLayout = reversedEdgeIds.has(edge.id)
    const isCrossCluster = fromNode.clusterKey !== toNode.clusterKey

    const fromCenterX = fromNode.x + nodeWidth / 2
    const fromCenterY = fromNode.y + nodeHeight / 2
    const toCenterX = toNode.x + nodeWidth / 2
    const toCenterY = toNode.y + nodeHeight / 2

    let sourcePoint: WorkDagPoint
    let targetPoint: WorkDagPoint
    let controlPoint1: WorkDagPoint
    let controlPoint2: WorkDagPoint

    if (edge.fromId === edge.toId) {
      // Self-loop on top-right corner of the node.
      const loopOffset = 28 + Math.abs(parallelOffset)
      sourcePoint = { x: fromNode.x + nodeWidth * 0.72, y: fromNode.y }
      targetPoint = { x: fromNode.x + nodeWidth, y: fromNode.y + nodeHeight * 0.35 }
      controlPoint1 = { x: sourcePoint.x + loopOffset, y: fromNode.y - loopOffset }
      controlPoint2 = { x: fromNode.x + nodeWidth + loopOffset, y: targetPoint.y - loopOffset * 0.5 }
    } else if (reversedForLayout) {
      // Cycle-breaking back-edge: arch outside nodes for visual clarity.
      if (direction === 'LR') {
        const archHeight = Math.max(
          36,
          Math.min(104, Math.abs(fromCenterX - toCenterX) * 0.24 + 28),
        ) + Math.abs(parallelOffset)
        const topY = Math.min(fromNode.y, toNode.y)
        sourcePoint = { x: fromCenterX + parallelOffset * 0.5, y: fromNode.y }
        targetPoint = { x: toCenterX + parallelOffset * 0.5, y: toNode.y }
        controlPoint1 = { x: sourcePoint.x, y: topY - archHeight }
        controlPoint2 = { x: targetPoint.x, y: topY - archHeight }
      } else {
        const archWidth = Math.max(
          36,
          Math.min(104, Math.abs(fromCenterY - toCenterY) * 0.24 + 28),
        ) + Math.abs(parallelOffset)
        const rightX = Math.max(fromNode.x + nodeWidth, toNode.x + nodeWidth)
        sourcePoint = { x: fromNode.x + nodeWidth, y: fromCenterY + parallelOffset * 0.5 }
        targetPoint = { x: toNode.x + nodeWidth, y: toCenterY + parallelOffset * 0.5 }
        controlPoint1 = { x: rightX + archWidth, y: sourcePoint.y }
        controlPoint2 = { x: rightX + archWidth, y: targetPoint.y }
      }
    } else if (direction === 'LR') {
      sourcePoint = { x: fromNode.x + nodeWidth, y: fromCenterY + parallelOffset }
      targetPoint = { x: toNode.x, y: toCenterY + parallelOffset }
      const span = Math.max(40, Math.abs(targetPoint.x - sourcePoint.x) * 0.45)
      controlPoint1 = { x: sourcePoint.x + span, y: sourcePoint.y }
      controlPoint2 = { x: targetPoint.x - span, y: targetPoint.y }
    } else {
      sourcePoint = { x: fromCenterX + parallelOffset, y: fromNode.y + nodeHeight }
      targetPoint = { x: toCenterX + parallelOffset, y: toNode.y }
      const span = Math.max(36, Math.abs(targetPoint.y - sourcePoint.y) * 0.45)
      controlPoint1 = { x: sourcePoint.x, y: sourcePoint.y + span }
      controlPoint2 = { x: targetPoint.x, y: targetPoint.y - span }
    }

    rawEdges.push({
      edge,
      reversedForLayout,
      isCrossCluster,
      sourcePoint,
      targetPoint,
      controlPoint1,
      controlPoint2,
    })
  }

  // Step 6: Compute bounds and normalize so all nodes, clusters, and arched back-edges
  // stay comfortably inside `[canvasPadding, width - canvasPadding] x [canvasPadding, height - canvasPadding]`.
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  const includeRect = (x: number, y: number, w: number, h: number): void => {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x + w > maxX) maxX = x + w
    if (y + h > maxY) maxY = y + h
  }

  const includePoint = (pt: WorkDagPoint): void => {
    if (pt.x < minX) minX = pt.x
    if (pt.y < minY) minY = pt.y
    if (pt.x > maxX) maxX = pt.x
    if (pt.y > maxY) maxY = pt.y
  }

  for (const cluster of mutableClusters) {
    includeRect(cluster.x, cluster.y, cluster.width, cluster.height)
  }
  for (const node of mutableNodes.values()) {
    includeRect(node.x, node.y, nodeWidth, nodeHeight)
  }
  for (const raw of rawEdges) {
    includePoint(raw.sourcePoint)
    includePoint(raw.targetPoint)
    includePoint(raw.controlPoint1)
    includePoint(raw.controlPoint2)
  }

  const shiftX = minX < canvasPadding ? roundCoord(canvasPadding - minX) : 0
  const shiftY = minY < canvasPadding ? roundCoord(canvasPadding - minY) : 0

  const shiftPoint = (pt: WorkDagPoint): WorkDagPoint => ({
    x: roundCoord(pt.x + shiftX),
    y: roundCoord(pt.y + shiftY),
  })

  const positionedNodes: WorkDagPositionedNode[] = []
  const nodesById: Record<string, WorkDagPositionedNode> = {}

  for (const id of canonicalNodeIds) {
    const raw = mutableNodes.get(id)
    if (!raw) continue
    const x = roundCoord(raw.x + shiftX)
    const y = roundCoord(raw.y + shiftY)
    const liveExecutionState = raw.work.liveExecutionState ?? raw.work.liveExecution?.state
    const activeLeaseCount =
      typeof raw.work.activeLeaseCount === 'number' && Number.isFinite(raw.work.activeLeaseCount)
        ? Math.max(0, Math.floor(raw.work.activeLeaseCount))
        : Array.isArray(raw.work.activeLeases)
          ? raw.work.activeLeases.length
          : undefined
    const positioned: WorkDagPositionedNode = {
      id: raw.id,
      title: raw.work.title,
      status: raw.work.status,
      projectKey: raw.projectKey,
      clusterKey: raw.clusterKey,
      layer: raw.layer,
      orderInLayer: raw.orderInLayer,
      x,
      y,
      width: nodeWidth,
      height: nodeHeight,
      centerX: roundCoord(x + nodeWidth / 2),
      centerY: roundCoord(y + nodeHeight / 2),
      isReadyFrontier: readySet.has(raw.id),
      hasActiveExecution: hasExplicitActiveWorkIds
        ? activeSet.has(raw.id)
        : raw.work.status === 'active',
      hasBlockingAttention: blockedSet.has(raw.id) || raw.work.status === 'blocked',
      ...(liveExecutionState !== undefined ? { liveExecutionState } : {}),
      ...(activeLeaseCount !== undefined ? { activeLeaseCount } : {}),
    }
    positionedNodes.push(positioned)
    nodesById[positioned.id] = positioned
  }

  const positionedClusters: WorkDagClusterFrame[] = mutableClusters.map((c) => ({
    key: c.key,
    projectKey: c.projectKey,
    label: c.label,
    x: roundCoord(c.x + shiftX),
    y: roundCoord(c.y + shiftY),
    width: c.width,
    height: c.height,
    nodeIds: c.nodeIds,
    layerSpan: c.layerSpan,
  }))

  const positionedEdges: WorkDagPositionedEdge[] = rawEdges.map((raw) => {
    const sourcePoint = shiftPoint(raw.sourcePoint)
    const targetPoint = shiftPoint(raw.targetPoint)
    const controlPoint1 = shiftPoint(raw.controlPoint1)
    const controlPoint2 = shiftPoint(raw.controlPoint2)
    return {
      id: raw.edge.id,
      fromId: raw.edge.fromId,
      toId: raw.edge.toId,
      kind: raw.edge.kind,
      ...(raw.edge.reason !== undefined ? { reason: raw.edge.reason } : {}),
      ...(raw.edge.source !== undefined ? { source: raw.edge.source } : {}),
      reversedForLayout: raw.reversedForLayout,
      isCrossCluster: raw.isCrossCluster,
      path: buildCubicPath(sourcePoint, controlPoint1, controlPoint2, targetPoint),
      sourcePoint,
      targetPoint,
      controlPoint1,
      controlPoint2,
      labelPoint: evaluateCubicMidpoint(
        sourcePoint,
        controlPoint1,
        controlPoint2,
        targetPoint,
      ),
    }
  })

  const finalMinX = roundCoord(minX + shiftX)
  const finalMinY = roundCoord(minY + shiftY)
  const finalMaxX = roundCoord(maxX + shiftX)
  const finalMaxY = roundCoord(maxY + shiftY)

  return {
    direction,
    nodes: positionedNodes,
    nodesById,
    edges: positionedEdges,
    clusters: positionedClusters,
    layers,
    brokenCycleEdgeIds: Array.from(reversedEdgeIds).sort(compareCodePoint),
    bounds: {
      width: roundCoord(finalMaxX + canvasPadding),
      height: roundCoord(finalMaxY + canvasPadding),
      minX: finalMinX,
      minY: finalMinY,
      maxX: finalMaxX,
      maxY: finalMaxY,
    },
  }
}

/**
 * Extracts the deterministic 1-hop neighborhood subgraph centered on `centerWorkId`
 * for the L2 `WorkItemHomeView` interactive neighborhood canvas.
 */
export function extractWorkNeighborhoodSubgraph<
  TWork extends WorkDagNodeInput,
  TEdge extends WorkDagEdgeInput,
>(
  works: readonly TWork[],
  edges: readonly TEdge[],
  centerWorkId: WorkId,
  options?: WorkNeighborhoodOptions,
): WorkNeighborhoodSubgraph<TWork, TEdge> {
  const workById = new Map<WorkId, TWork>()
  for (const work of works) {
    if (!workById.has(work.id)) {
      workById.set(work.id, work)
    }
  }

  if (!workById.has(centerWorkId)) {
    return {
      centerWorkId,
      found: false,
      works: [],
      edges: [],
      upstreamIds: [],
      downstreamIds: [],
      neighborIds: [],
    }
  }

  const upstreamSet = new Set<WorkId>()
  const downstreamSet = new Set<WorkId>()
  const includedNodeIds = new Set<WorkId>([centerWorkId])
  const incidentEdges: TEdge[] = []
  const seenIncidentEdgeIds = new Set<string>()

  for (const edge of edges) {
    if (!workById.has(edge.fromId) || !workById.has(edge.toId)) continue
    if (edge.fromId !== centerWorkId && edge.toId !== centerWorkId) continue

    const edgeId = formatWorkDagEdgeId(edge.fromId, edge.toId, edge.kind)
    if (!seenIncidentEdgeIds.has(edgeId)) {
      seenIncidentEdgeIds.add(edgeId)
      incidentEdges.push(edge)
    }

    if (edge.toId === centerWorkId && edge.fromId !== centerWorkId) {
      upstreamSet.add(edge.fromId)
      includedNodeIds.add(edge.fromId)
    }
    if (edge.fromId === centerWorkId && edge.toId !== centerWorkId) {
      downstreamSet.add(edge.toId)
      includedNodeIds.add(edge.toId)
    }
  }

  const finalEdges = [...incidentEdges]
  if (options?.includeNeighborInterEdges) {
    for (const edge of edges) {
      if (!includedNodeIds.has(edge.fromId) || !includedNodeIds.has(edge.toId)) continue
      const edgeId = formatWorkDagEdgeId(edge.fromId, edge.toId, edge.kind)
      if (!seenIncidentEdgeIds.has(edgeId)) {
        seenIncidentEdgeIds.add(edgeId)
        finalEdges.push(edge)
      }
    }
  }

  const upstreamIds = Array.from(upstreamSet).sort(compareCodePoint)
  const downstreamIds = Array.from(downstreamSet).sort(compareCodePoint)
  const neighborSet = new Set<WorkId>([...upstreamIds, ...downstreamIds])
  const neighborIds = Array.from(neighborSet).sort(compareCodePoint)

  const filteredWorks: TWork[] = []
  const seenWorkIds = new Set<WorkId>()
  for (const work of works) {
    if (includedNodeIds.has(work.id) && !seenWorkIds.has(work.id)) {
      seenWorkIds.add(work.id)
      filteredWorks.push(work)
    }
  }

  return {
    centerWorkId,
    found: true,
    works: filteredWorks,
    edges: finalEdges,
    upstreamIds,
    downstreamIds,
    neighborIds,
  }
}

/**
 * Computes the complete cycle-safe upstream & downstream reachable subgraph from `workId`
 * for L0 hover causal-chain highlighting.
 */
export function computeWorkReachableSubgraph(
  edges: readonly WorkDagEdgeInput[],
  workId: WorkId,
  options?: WorkReachableOptions,
): WorkReachableSubgraph {
  const allowedKinds =
    options?.edgeKinds && options.edgeKinds.length > 0
      ? new Set<WorkEdgeKind>(options.edgeKinds)
      : null

  const incomingByNode = new Map<WorkId, Array<{ readonly id: string; readonly fromId: WorkId }>>()
  const outgoingByNode = new Map<WorkId, Array<{ readonly id: string; readonly toId: WorkId }>>()
  const seenEdges = new Set<string>()

  for (const edge of edges) {
    if (allowedKinds && !allowedKinds.has(edge.kind)) continue
    const edgeId = formatWorkDagEdgeId(edge.fromId, edge.toId, edge.kind)
    if (seenEdges.has(edgeId)) continue
    seenEdges.add(edgeId)

    const inList = incomingByNode.get(edge.toId)
    if (inList) {
      inList.push({ id: edgeId, fromId: edge.fromId })
    } else {
      incomingByNode.set(edge.toId, [{ id: edgeId, fromId: edge.fromId }])
    }

    const outList = outgoingByNode.get(edge.fromId)
    if (outList) {
      outList.push({ id: edgeId, toId: edge.toId })
    } else {
      outgoingByNode.set(edge.fromId, [{ id: edgeId, toId: edge.toId }])
    }
  }

  // BFS upstream (reverse edges).
  const upstreamNodeSet = new Set<WorkId>()
  const upstreamEdgeSet = new Set<string>()
  const visitedUp = new Set<WorkId>([workId])
  const upQueue: WorkId[] = [workId]

  for (let head = 0; head < upQueue.length; head += 1) {
    const cur = upQueue[head]
    if (cur === undefined) continue
    const incoming = incomingByNode.get(cur)
    if (!incoming) continue
    for (const edge of incoming) {
      upstreamEdgeSet.add(edge.id)
      if (!visitedUp.has(edge.fromId)) {
        visitedUp.add(edge.fromId)
        upstreamNodeSet.add(edge.fromId)
        upQueue.push(edge.fromId)
      }
    }
  }

  // BFS downstream (forward edges).
  const downstreamNodeSet = new Set<WorkId>()
  const downstreamEdgeSet = new Set<string>()
  const visitedDown = new Set<WorkId>([workId])
  const downQueue: WorkId[] = [workId]

  for (let head = 0; head < downQueue.length; head += 1) {
    const cur = downQueue[head]
    if (cur === undefined) continue
    const outgoing = outgoingByNode.get(cur)
    if (!outgoing) continue
    for (const edge of outgoing) {
      downstreamEdgeSet.add(edge.id)
      if (!visitedDown.has(edge.toId)) {
        visitedDown.add(edge.toId)
        downstreamNodeSet.add(edge.toId)
        downQueue.push(edge.toId)
      }
    }
  }

  const upstreamNodeIds = Array.from(upstreamNodeSet).sort(compareCodePoint)
  const downstreamNodeIds = Array.from(downstreamNodeSet).sort(compareCodePoint)
  const nodeIdSet = new Set<WorkId>([workId, ...upstreamNodeIds, ...downstreamNodeIds])
  const relatedNodeIds = Array.from(nodeIdSet).sort(compareCodePoint)

  const upstreamEdgeIds = Array.from(upstreamEdgeSet).sort(compareCodePoint)
  const downstreamEdgeIds = Array.from(downstreamEdgeSet).sort(compareCodePoint)
  const edgeIdSet = new Set<string>([...upstreamEdgeIds, ...downstreamEdgeIds])
  const relatedEdgeIds = Array.from(edgeIdSet).sort(compareCodePoint)

  return {
    focusWorkId: workId,
    upstreamNodeIds,
    downstreamNodeIds,
    relatedNodeIds,
    upstreamEdgeIds,
    downstreamEdgeIds,
    relatedEdgeIds,
    nodeIdSet,
    edgeIdSet,
  }
}
