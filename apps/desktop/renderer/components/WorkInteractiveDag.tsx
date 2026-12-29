import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  GitBranch,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
} from "lucide-react";
import {
  computeWorkDagLayout,
  computeWorkReachableSubgraph,
  extractWorkNeighborhoodSubgraph,
  formatWorkDagEdgeId,
  type WorkDagDirection,
  type WorkDagEdgeInput,
  type WorkDagNodeInput,
  type WorkDagPositionedEdge,
  type WorkDagPositionedNode,
} from "@metis/client-core";
import type {
  WorkEdgeKind,
  WorkEdgeSource,
  WorkId,
  WorkLiveExecutionDto,
  WorkStatus,
} from "../bridge/types";
import {
  WORK_LIVE_EXECUTION_LABEL,
  WORK_STATUS_LABEL,
  formatWorkAccessibleLabel,
  formatWorkEdgeSourceLabel,
} from "./work-view-utils";

export interface WorkDagViewport {
  readonly panX: number;
  readonly panY: number;
  readonly zoom: number;
}

export const WORK_DAG_MIN_ZOOM = 0.35;
export const WORK_DAG_MAX_ZOOM = 2.0;

export function clampWorkDagZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.round(Math.min(WORK_DAG_MAX_ZOOM, Math.max(WORK_DAG_MIN_ZOOM, zoom)) * 100) / 100;
}

const DEFAULT_VIEWPORT: WorkDagViewport = { panX: 0, panY: 0, zoom: 1 };

const EDGE_KIND_LABEL: Readonly<Record<WorkEdgeKind, string>> = {
  blocks: "阻塞",
  contradicts: "分歧",
  parent_of: "包含",
  relates_to: "关联",
  supersedes: "替代",
  discovered_from: "衍生",
};

const EDGE_KIND_SHOW_PILL: ReadonlySet<WorkEdgeKind> = new Set([
  "contradicts",
  "supersedes",
]);

function truncateLabel(raw: string, maxChars: number): string {
  const clean = raw.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function resolveStatusFillVar(status: WorkStatus): string {
  return `var(--metis-work-${status.replace(/_/g, "-")})`;
}

export type WorkInteractiveDagNodeInput = WorkDagNodeInput & {
  readonly liveExecution?: WorkLiveExecutionDto | null;
};

export type WorkInteractiveDagEdgeInput = WorkDagEdgeInput & {
  readonly source?: WorkEdgeSource | string;
};

export interface WorkInteractiveDagProps {
  readonly works: readonly WorkInteractiveDagNodeInput[];
  readonly edges: readonly WorkInteractiveDagEdgeInput[];
  readonly mode?: "full" | "neighborhood";
  readonly centerWorkId?: WorkId;
  readonly direction?: WorkDagDirection;
  readonly readyWorkIds?: readonly WorkId[] | ReadonlySet<WorkId>;
  readonly readyFrontier?: readonly { readonly work: { readonly id: WorkId } }[];
  readonly activeWorkIds?: readonly WorkId[] | ReadonlySet<WorkId>;
  readonly blockedWorkIds?: readonly WorkId[] | ReadonlySet<WorkId>;
  readonly selectedNodeId?: WorkId | null;
  readonly highlightedNodeIds?: readonly WorkId[] | null;
  readonly viewport?: WorkDagViewport;
  readonly defaultViewport?: WorkDagViewport;
  readonly onViewportChange?: (next: WorkDagViewport) => void;
  readonly onPeekWork?: (workId: WorkId) => void;
  readonly onSelectWork?: (workId: WorkId) => void;
  readonly onBackgroundClick?: () => void;
  readonly emptyMessage?: string;
  readonly className?: string;
  readonly testId?: string;
}

interface DragState {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly originPanX: number;
  readonly originPanY: number;
  moved: boolean;
}

function findNextKeyboardNode(
  nodes: readonly WorkDagPositionedNode[],
  current: WorkDagPositionedNode,
  key: "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown",
): WorkDagPositionedNode | null {
  if (nodes.length <= 1) return null;
  const dxSign = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
  const dySign = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;

  let best: WorkDagPositionedNode | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const candidate of nodes) {
    if (candidate.id === current.id) continue;
    const dx = candidate.centerX - current.centerX;
    const dy = candidate.centerY - current.centerY;
    const primary = dxSign !== 0 ? dx * dxSign : dy * dySign;
    if (primary <= 4) continue;
    const secondary = Math.abs(dxSign !== 0 ? dy : dx);
    const score = primary + secondary * 2.2;
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  if (best) return best;

  // Fallback to deterministic linear wrapping across nodes sorted by (layer, orderInLayer)
  const ordered = [...nodes].sort(
    (a, b) => a.layer - b.layer || a.orderInLayer - b.orderInLayer,
  );
  const idx = ordered.findIndex((n) => n.id === current.id);
  if (idx === -1) return ordered[0] ?? null;
  const step = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
  return ordered[(idx + step + ordered.length) % ordered.length] ?? null;
}

export function WorkInteractiveDag({
  works,
  edges,
  mode = "full",
  centerWorkId,
  direction = "LR",
  readyWorkIds,
  readyFrontier,
  activeWorkIds,
  blockedWorkIds,
  selectedNodeId = null,
  highlightedNodeIds = null,
  viewport,
  defaultViewport,
  onViewportChange,
  onPeekWork,
  onSelectWork,
  onBackgroundClick,
  emptyMessage,
  className = "",
  testId = "work-interactive-dag",
}: WorkInteractiveDagProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const nodeRefs = useRef<Map<WorkId, SVGGElement>>(new Map());
  const dragRef = useRef<DragState | null>(null);
  const suppressNextClickRef = useRef(false);
  const autoFittedRef = useRef(false);

  const [internalViewport, setInternalViewport] = useState<WorkDagViewport>(
    () => defaultViewport ?? DEFAULT_VIEWPORT,
  );
  const [hoveredWorkId, setHoveredWorkId] = useState<WorkId | null>(null);
  const [focusedWorkId, setFocusedWorkId] = useState<WorkId | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const currentViewport = viewport ?? internalViewport;
  const currentViewportRef = useRef(currentViewport);
  currentViewportRef.current = currentViewport;

  const commitViewport = useCallback(
    (next: WorkDagViewport) => {
      const normalized: WorkDagViewport = {
        panX: Math.round(next.panX * 10) / 10,
        panY: Math.round(next.panY * 10) / 10,
        zoom: clampWorkDagZoom(next.zoom),
      };
      if (viewport === undefined) {
        setInternalViewport(normalized);
      }
      onViewportChange?.(normalized);
    },
    [onViewportChange, viewport],
  );

  const effectiveGraph = useMemo(() => {
    if (mode === "neighborhood" && centerWorkId) {
      const sub = extractWorkNeighborhoodSubgraph(works, edges, centerWorkId, {
        includeNeighborInterEdges: true,
      });
      return {
        works: sub.works,
        edges: sub.edges,
        found: sub.found,
      };
    }
    return { works, edges, found: works.length > 0 };
  }, [centerWorkId, edges, mode, works]);

  const edgeSourceById = useMemo(() => {
    const map = new Map<string, string>();
    for (const edge of edges) {
      if (edge.source) {
        map.set(
          formatWorkDagEdgeId(edge.fromId, edge.toId, edge.kind),
          edge.source,
        );
      }
    }
    return map;
  }, [edges]);

  const liveExecutionByWorkId = useMemo(() => {
    const map = new Map<WorkId, WorkLiveExecutionDto>();
    for (const w of works) {
      if (w.liveExecution) {
        map.set(w.id, w.liveExecution);
      }
    }
    return map;
  }, [works]);

  const layout = useMemo(() => {
    const isNeighborhood = mode === "neighborhood";
    return computeWorkDagLayout({
      works: effectiveGraph.works,
      edges: effectiveGraph.edges,
      direction,
      readyWorkIds,
      readyFrontier,
      activeWorkIds,
      blockedWorkIds,
      ...(isNeighborhood
        ? {
            nodeWidth: 196,
            nodeHeight: 62,
            layerGap: 68,
            nodeGap: 16,
            clusterPadding: 14,
            clusterGap: 20,
            clusterHeaderHeight: 26,
            canvasPadding: 18,
          }
        : {}),
    });
  }, [
    activeWorkIds,
    blockedWorkIds,
    direction,
    effectiveGraph.edges,
    effectiveGraph.works,
    mode,
    readyFrontier,
    readyWorkIds,
  ]);

  const causalFocusId = hoveredWorkId ?? focusedWorkId;

  const reachable = useMemo(() => {
    if (!causalFocusId) return null;
    return computeWorkReachableSubgraph(effectiveGraph.edges, causalFocusId);
  }, [causalFocusId, effectiveGraph.edges]);

  const externalHighlightSet = useMemo(() => {
    if (!highlightedNodeIds || highlightedNodeIds.length === 0) return null;
    return new Set<WorkId>(highlightedNodeIds);
  }, [highlightedNodeIds]);

  const externalHighlightEdgeIds = useMemo(() => {
    if (!externalHighlightSet) return null;
    const set = new Set<string>();
    for (const edge of effectiveGraph.edges) {
      if (
        externalHighlightSet.has(edge.fromId) &&
        externalHighlightSet.has(edge.toId)
      ) {
        set.add(formatWorkDagEdgeId(edge.fromId, edge.toId, edge.kind));
      }
    }
    return set;
  }, [effectiveGraph.edges, externalHighlightSet]);

  useEffect(() => {
    if (hoveredWorkId && !layout.nodesById[hoveredWorkId]) {
      setHoveredWorkId(null);
    }
    if (focusedWorkId && !layout.nodesById[focusedWorkId]) {
      setFocusedWorkId(null);
    }
  }, [focusedWorkId, hoveredWorkId, layout.nodesById]);

  const handleFitToView = useCallback(() => {
    const el = containerRef.current;
    const boundsW = Math.max(1, layout.bounds.width);
    const boundsH = Math.max(1, layout.bounds.height);
    const viewW = el?.clientWidth || 840;
    const viewH = el?.clientHeight || 460;
    const scaleX = (viewW - 24) / boundsW;
    const scaleY = (viewH - 24) / boundsH;
    const nextZoom = clampWorkDagZoom(Math.min(1, scaleX, scaleY));
    const panX = (viewW - boundsW * nextZoom) / 2;
    const panY = (viewH - boundsH * nextZoom) / 2;
    commitViewport({ panX, panY, zoom: nextZoom });
  }, [commitViewport, layout.bounds.height, layout.bounds.width]);

  const handleResetZoom = useCallback(() => {
    commitViewport(DEFAULT_VIEWPORT);
  }, [commitViewport]);

  const handleStepZoom = useCallback(
    (delta: number) => {
      const cur = currentViewportRef.current;
      const nextZoom = clampWorkDagZoom(cur.zoom + delta);
      if (nextZoom === cur.zoom) return;
      const el = containerRef.current;
      const cx = (el?.clientWidth || 720) / 2;
      const cy = (el?.clientHeight || 420) / 2;
      const ratio = nextZoom / cur.zoom;
      commitViewport({
        panX: cx - (cx - cur.panX) * ratio,
        panY: cy - (cy - cur.panY) * ratio,
        zoom: nextZoom,
      });
    },
    [commitViewport],
  );

  const hasNodes = layout.nodes.length > 0;

  // Auto-fit once on initial mount when SVG 1:1 graph bounds exceed container viewport
  // and viewport is still at pristine default (so nodes are never clipped off-screen).
  useEffect(() => {
    if (autoFittedRef.current || !hasNodes) return;
    const el = containerRef.current;
    if (!el) return;
    const viewW = el.clientWidth;
    const viewH = el.clientHeight;
    if (viewW <= 0 || viewH <= 0) return;
    autoFittedRef.current = true;
    const cur = currentViewportRef.current;
    const isPristineDefault =
      cur.panX === DEFAULT_VIEWPORT.panX &&
      cur.panY === DEFAULT_VIEWPORT.panY &&
      cur.zoom === DEFAULT_VIEWPORT.zoom;
    if (!isPristineDefault) return;
    const boundsW = Math.max(1, layout.bounds.width);
    const boundsH = Math.max(1, layout.bounds.height);
    if (boundsW > viewW - 24 || boundsH > viewH - 24) {
      handleFitToView();
    }
  }, [handleFitToView, hasNodes, layout.bounds.height, layout.bounds.width]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !hasNodes) return;
    const onWheel = (e: WheelEvent) => {
      if (mode === "neighborhood" && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const cur = currentViewportRef.current;
      const factor = e.deltaY < 0 ? 1.1 : 0.9;
      const nextZoom = clampWorkDagZoom(cur.zoom * factor);
      if (nextZoom === cur.zoom) return;

      const rect = containerRef.current?.getBoundingClientRect?.();
      const cursorX = rect ? e.clientX - rect.left : 360;
      const cursorY = rect ? e.clientY - rect.top : 220;
      const ratio = nextZoom / cur.zoom;
      commitViewport({
        panX: cursorX - (cursorX - cur.panX) * ratio,
        panY: cursorY - (cursorY - cur.panY) * ratio,
        zoom: nextZoom,
      });
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      svg.removeEventListener("wheel", onWheel);
    };
  }, [commitViewport, hasNodes, mode]);

  const handleBackgroundPointerDown = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      if (e.button !== 0) return;
      const target = e.target as Element | null;
      if (target?.closest?.("[data-work-id]")) return;
      suppressNextClickRef.current = false;
      const cur = currentViewportRef.current;
      dragRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        originPanX: cur.panX,
        originPanY: cur.panY,
        moved: false,
      };
      setIsDragging(true);
      if (typeof e.currentTarget.setPointerCapture === "function") {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore capture failures in synthetic environments
        }
      }
    },
    [],
  );

  const handleBackgroundPointerMove = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const dx = e.clientX - drag.startClientX;
      const dy = e.clientY - drag.startClientY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        drag.moved = true;
      }
      if (!drag.moved) return;
      commitViewport({
        panX: drag.originPanX + dx,
        panY: drag.originPanY + dy,
        zoom: currentViewportRef.current.zoom,
      });
    },
    [commitViewport],
  );

  const handleBackgroundPointerUp = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const wasMoved = drag.moved;
      dragRef.current = null;
      setIsDragging(false);
      if (wasMoved) {
        suppressNextClickRef.current = true;
      }
      if (typeof e.currentTarget.releasePointerCapture === "function") {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // Ignore release failures in synthetic environments
        }
      }
    },
    [],
  );

  const handleSvgBackgroundClick = useCallback(
    (e: ReactMouseEvent<SVGSVGElement>) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      const target = e.target as Element | null;
      if (target?.closest?.("[data-work-id]")) return;
      if (dragRef.current?.moved) return;
      onBackgroundClick?.();
    },
    [onBackgroundClick],
  );

  const handleNodeClick = useCallback(
    (e: ReactMouseEvent<SVGGElement>, nodeId: WorkId) => {
      e.stopPropagation();
      suppressNextClickRef.current = false;
      if (mode === "neighborhood") {
        if (nodeId !== centerWorkId) {
          onSelectWork?.(nodeId);
        } else {
          onPeekWork?.(nodeId);
        }
        return;
      }
      if (onPeekWork) {
        onPeekWork(nodeId);
      } else {
        onSelectWork?.(nodeId);
      }
    },
    [centerWorkId, mode, onPeekWork, onSelectWork],
  );

  const handleNodeDoubleClick = useCallback(
    (e: ReactMouseEvent<SVGGElement>, nodeId: WorkId) => {
      e.stopPropagation();
      onSelectWork?.(nodeId);
    },
    [onSelectWork],
  );

  const handleNodeKeyDown = useCallback(
    (e: ReactKeyboardEvent<SVGGElement>, node: WorkDagPositionedNode) => {
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
      if (e.key === " " || e.key === "Spacebar") {
        e.preventDefault();
        e.stopPropagation();
        if (onPeekWork) onPeekWork(node.id);
        else onSelectWork?.(node.id);
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        onSelectWork?.(node.id);
        return;
      }
      if (
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown"
      ) {
        e.preventDefault();
        e.stopPropagation();
        const next = findNextKeyboardNode(layout.nodes, node, e.key);
        if (next) {
          const nextEl = nodeRefs.current.get(next.id);
          nextEl?.focus?.();
          setFocusedWorkId(next.id);
        }
      }
    },
    [layout.nodes, onPeekWork, onSelectWork],
  );

  if (layout.nodes.length === 0) {
    return (
      <div
        className={`work-dag-empty ${className}`.trim()}
        data-testid={testId}
        data-dag-mode={mode}
      >
        <GitBranch size={18} aria-hidden="true" />
        <span>
          {emptyMessage ??
            (mode === "neighborhood"
              ? "当前事项暂无上下游关联"
              : "当前筛选下暂无可展示的事项节点")}
        </span>
      </div>
    );
  }

  const showClusters =
    mode === "full" || layout.clusters.length > 1;
  const zoomPct = Math.round(currentViewport.zoom * 100);
  const markerPrefix = mode === "neighborhood" ? "metis-dag-nb" : "metis-dag-full";

  const isNodeHighlighted = (nodeId: WorkId): boolean => {
    if (reachable) return reachable.nodeIdSet.has(nodeId);
    if (externalHighlightSet) return externalHighlightSet.has(nodeId);
    return false;
  };

  const isNodeDimmed = (nodeId: WorkId): boolean => {
    if (reachable) return !reachable.nodeIdSet.has(nodeId);
    if (externalHighlightSet) return !externalHighlightSet.has(nodeId);
    return false;
  };

  const isEdgeHighlighted = (edge: WorkDagPositionedEdge): boolean => {
    if (reachable) return reachable.edgeIdSet.has(edge.id);
    if (externalHighlightEdgeIds) return externalHighlightEdgeIds.has(edge.id);
    return false;
  };

  const isEdgeDimmed = (edge: WorkDagPositionedEdge): boolean => {
    if (reachable) return !reachable.edgeIdSet.has(edge.id);
    if (externalHighlightSet) {
      return (
        !externalHighlightSet.has(edge.fromId) &&
        !externalHighlightSet.has(edge.toId)
      );
    }
    return false;
  };

  return (
    <div
      ref={containerRef}
      className={`work-dag-surface is-${mode}${isDragging ? " is-dragging" : ""}${className ? ` ${className}` : ""}`}
      data-testid={testId}
      data-dag-mode={mode}
      data-dag-direction={direction}
      data-dag-zoom={String(currentViewport.zoom)}
      data-dag-pan-x={String(currentViewport.panX)}
      data-dag-pan-y={String(currentViewport.panY)}
      data-causal-focus={causalFocusId ?? undefined}
    >
      <svg
        ref={svgRef}
        className="work-dag-svg"
        role="img"
        aria-label={
          mode === "neighborhood"
            ? "当前事项的一跳关联子图"
            : "跨项目事项因果图谱"
        }
        width="100%"
        height="100%"
        onPointerDown={handleBackgroundPointerDown}
        onPointerMove={handleBackgroundPointerMove}
        onPointerUp={handleBackgroundPointerUp}
        onPointerCancel={handleBackgroundPointerUp}
        onClick={handleSvgBackgroundClick}
      >
        <defs>
          {(
            [
              "blocks",
              "contradicts",
              "parent_of",
              "relates_to",
              "supersedes",
              "discovered_from",
            ] as const
          ).map((kind) => (
            <marker
              key={kind}
              id={`${markerPrefix}-arrow-${kind}`}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path
                d="M 1 1.5 L 9 5 L 1 8.5 z"
                className={`work-dag-arrow-fill kind-${kind}`}
              />
            </marker>
          ))}
        </defs>

        <g
          className="work-dag-viewport-layer"
          data-testid={`${testId}-viewport`}
          transform={`translate(${currentViewport.panX} ${currentViewport.panY}) scale(${currentViewport.zoom})`}
        >
          {/* Layer 1: Project Cluster Frames */}
          {showClusters && (
            <g className="work-dag-clusters">
              {layout.clusters.map((cluster) => (
                <g
                  key={cluster.key}
                  className="work-dag-cluster"
                  data-cluster-key={cluster.key}
                  data-testid={`work-dag-cluster-${cluster.key}`}
                >
                  <rect
                    className="work-dag-cluster-frame"
                    x={cluster.x}
                    y={cluster.y}
                    width={cluster.width}
                    height={cluster.height}
                    rx={10}
                    ry={10}
                  />
                  <text
                    className="work-dag-cluster-label"
                    x={cluster.x + 12}
                    y={cluster.y + 20}
                  >
                    {truncateLabel(cluster.label, 28)} ({cluster.nodeIds.length})
                  </text>
                </g>
              ))}
            </g>
          )}

          {/* Layer 2: Directed Edges */}
          <g className="work-dag-edges">
            {layout.edges.map((edge) => {
              const highlighted = isEdgeHighlighted(edge);
              const dimmed = isEdgeDimmed(edge);
              const edgeSource = edgeSourceById.get(edge.id);
              const sourceLabel = formatWorkEdgeSourceLabel(edgeSource);
              const isAutoProvenance = Boolean(
                edgeSource && edgeSource !== "human" && sourceLabel,
              );
              const showPill =
                EDGE_KIND_SHOW_PILL.has(edge.kind) || highlighted;
              const pillText =
                highlighted && isAutoProvenance
                  ? `${EDGE_KIND_LABEL[edge.kind]} · ${sourceLabel}`
                  : EDGE_KIND_LABEL[edge.kind];
              const pillWidth = Math.max(36, pillText.length * 10 + 12);
              return (
                <g
                  key={edge.id}
                  className={`work-dag-edge kind-${edge.kind}${
                    highlighted ? " is-highlighted" : ""
                  }${dimmed ? " is-dimmed" : ""}${
                    edge.isCrossCluster ? " is-cross-cluster" : ""
                  }`}
                  data-edge-id={edge.id}
                  data-edge-kind={edge.kind}
                  data-edge-source={edgeSource || undefined}
                  data-dimmed={dimmed ? "true" : undefined}
                  data-highlighted={highlighted ? "true" : undefined}
                >
                  <title>
                    {`${EDGE_KIND_LABEL[edge.kind]}${
                      sourceLabel ? `（${sourceLabel}）` : ""
                    }${edge.reason ? `：${edge.reason}` : ""}`}
                  </title>
                  <path
                    className={`work-dag-edge-path kind-${edge.kind}`}
                    d={edge.path}
                    fill="none"
                    markerEnd={`url(#${markerPrefix}-arrow-${edge.kind})`}
                  />
                  {showPill && (
                    <g
                      className={`work-dag-edge-badge kind-${edge.kind}`}
                      transform={`translate(${edge.labelPoint.x} ${edge.labelPoint.y})`}
                    >
                      <rect
                        x={-pillWidth / 2}
                        y={-9}
                        width={pillWidth}
                        height={18}
                        rx={4}
                      />
                      <text textAnchor="middle" dominantBaseline="central" y={0.5}>
                        {pillText}
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </g>

          {/* Layer 3: Interactive Work Nodes */}
          <g className="work-dag-nodes">
            {layout.nodes.map((node) => {
              const isSelected = selectedNodeId === node.id;
              const isCenter =
                mode === "neighborhood" && centerWorkId === node.id;
              const highlighted = isNodeHighlighted(node.id);
              const dimmed = isNodeDimmed(node.id);
              const isPulsing =
                node.hasActiveExecution || node.hasBlockingAttention;
              const accessibleLabel = formatWorkAccessibleLabel(
                node.title,
                node.status,
              );
              const titleChars = mode === "neighborhood" ? 18 : 22;
              const liveExec = liveExecutionByWorkId.get(node.id);
              const liveState = liveExec?.state;
              const liveLabel =
                liveState &&
                liveState !== "idle" &&
                liveState !== "awaiting_human"
                  ? WORK_LIVE_EXECUTION_LABEL[liveState]
                  : null;
              const subMeta = [
                liveLabel ?? WORK_STATUS_LABEL[node.status],
                node.isReadyFrontier
                  ? "可立即推进"
                  : (node.projectKey ?? "未绑定目录"),
              ].join(" · ");

              return (
                <g
                  key={node.id}
                  ref={(el) => {
                    if (el) nodeRefs.current.set(node.id, el);
                    else nodeRefs.current.delete(node.id);
                  }}
                  role="button"
                  tabIndex={0}
                  aria-label={accessibleLabel}
                  aria-pressed={isSelected || isCenter}
                  className={`work-dag-node status-${node.status}${
                    node.isReadyFrontier ? " is-ready-frontier" : ""
                  }${node.hasActiveExecution ? " is-active-execution" : ""}${
                    node.hasBlockingAttention ? " is-blocking-attention" : ""
                  }${isSelected ? " is-selected" : ""}${
                    isCenter ? " is-center" : ""
                  }${highlighted ? " is-highlighted" : ""}${
                    dimmed ? " is-dimmed" : ""
                  }`}
                  transform={`translate(${node.x} ${node.y})`}
                  data-work-id={node.id}
                  data-testid={`work-dag-node-${node.id}`}
                  data-status={node.status}
                  data-live-execution={
                    liveState && liveState !== "idle" ? liveState : undefined
                  }
                  data-ready-frontier={node.isReadyFrontier ? "true" : undefined}
                  data-active-execution={
                    node.hasActiveExecution ? "true" : undefined
                  }
                  data-blocking-attention={
                    node.hasBlockingAttention ? "true" : undefined
                  }
                  data-center-node={isCenter ? "true" : undefined}
                  data-dimmed={dimmed ? "true" : undefined}
                  data-highlighted={highlighted ? "true" : undefined}
                  onMouseEnter={() => setHoveredWorkId(node.id)}
                  onMouseLeave={() =>
                    setHoveredWorkId((cur) => (cur === node.id ? null : cur))
                  }
                  onFocus={() => setFocusedWorkId(node.id)}
                  onBlur={() =>
                    setFocusedWorkId((cur) => (cur === node.id ? null : cur))
                  }
                  onClick={(e) => handleNodeClick(e, node.id)}
                  onDoubleClick={(e) => handleNodeDoubleClick(e, node.id)}
                  onKeyDown={(e) => handleNodeKeyDown(e, node)}
                >
                  <title>{accessibleLabel}</title>

                  {/* Ready-frontier subtle outer aura */}
                  {node.isReadyFrontier && (
                    <rect
                      className="work-dag-node-frontier-ring"
                      x={-2}
                      y={-2}
                      width={node.width + 4}
                      height={node.height + 4}
                      rx={10}
                      ry={10}
                    />
                  )}

                  {/* Main card background */}
                  <rect
                    className="work-dag-node-card"
                    x={0}
                    y={0}
                    width={node.width}
                    height={node.height}
                    rx={8}
                    ry={8}
                  />

                  {/* Left status rail */}
                  <rect
                    className="work-dag-node-rail"
                    x={0}
                    y={6}
                    width={3}
                    height={node.height - 12}
                    rx={1.5}
                    fill={resolveStatusFillVar(node.status)}
                  />

                  {/* Status dot (+ pulse halo for active/blocked) */}
                  {isPulsing && (
                    <circle
                      className={`work-dag-node-pulse ${
                        node.hasBlockingAttention ? "is-blocked" : "is-running"
                      }`}
                      cx={18}
                      cy={22}
                      r={6.5}
                    />
                  )}
                  <circle
                    className="work-dag-node-dot"
                    cx={18}
                    cy={22}
                    r={4}
                    fill={resolveStatusFillVar(node.status)}
                  />

                  {/* Title */}
                  <text
                    className="work-dag-node-title"
                    x={30}
                    y={26}
                  >
                    {truncateLabel(node.title, titleChars)}
                  </text>

                  {/* Sub-meta line */}
                  <text
                    className="work-dag-node-sub"
                    x={16}
                    y={node.height - 16}
                  >
                    {truncateLabel(subMeta, titleChars + 4)}
                  </text>

                  {/* Ready Frontier star badge */}
                  {node.isReadyFrontier && (
                    <g
                      className="work-dag-node-ready-pill"
                      transform={`translate(${node.width - 14} 16)`}
                    >
                      <circle cx={0} cy={0} r={4} />
                    </g>
                  )}
                </g>
              );
            })}
          </g>
        </g>
      </svg>

      {/* Floating Zoom & Viewport Controls */}
      {mode === "full" && (
        <div
          className="work-dag-controls"
          role="toolbar"
          aria-label="图谱视口控制"
          data-testid="work-dag-viewport-controls"
        >
          <button
            type="button"
            className="work-dag-ctrl-btn"
            onClick={() => handleStepZoom(-0.15)}
            disabled={currentViewport.zoom <= WORK_DAG_MIN_ZOOM}
            aria-label="缩小图谱"
            title="缩小"
          >
            <Minus size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="work-dag-ctrl-btn work-dag-ctrl-pct mono tnum"
            onClick={handleResetZoom}
            aria-label="重置缩放为 100%"
            title="重置为 100%"
            data-testid="work-dag-reset-btn"
          >
            {zoomPct}%
          </button>
          <button
            type="button"
            className="work-dag-ctrl-btn"
            onClick={() => handleStepZoom(0.15)}
            disabled={currentViewport.zoom >= WORK_DAG_MAX_ZOOM}
            aria-label="放大图谱"
            title="放大"
          >
            <Plus size={12} aria-hidden="true" />
          </button>
          <span className="work-dag-ctrl-sep" aria-hidden="true" />
          <button
            type="button"
            className="work-dag-ctrl-btn work-dag-ctrl-text"
            onClick={handleFitToView}
            title="适应窗口"
            data-testid="work-dag-fit-btn"
          >
            <Maximize2 size={11} aria-hidden="true" />
            <span>适应窗口</span>
          </button>
          <button
            type="button"
            className="work-dag-ctrl-btn work-dag-ctrl-text"
            onClick={handleResetZoom}
            title="100% 复位"
          >
            <RotateCcw size={11} aria-hidden="true" />
            <span>100%</span>
          </button>
        </div>
      )}
    </div>
  );
}
