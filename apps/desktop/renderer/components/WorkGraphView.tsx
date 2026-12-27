import { useMemo, useState } from "react";
import {
  ArrowRight,
  Code2,
  GitBranch,
  Layers,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import type { WorkGraphResponse, WorkId } from "../bridge/types";
import { MermaidDiagram } from "./MermaidDiagram";
import {
  WorkInteractiveDag,
  type WorkDagViewport,
} from "./WorkInteractiveDag";
import { MetisCheckbox, MetisSelect, type MetisSelectOption } from "./primitives/index";
import { WorkStatusMark } from "./WorkStatusMark";
import {
  WORK_STATUS_LABEL,
  formatWorkAccessibleLabel,
} from "./work-view-utils";

export interface WorkGraphViewProps {
  readonly graph: WorkGraphResponse | null | undefined;
  readonly loading: boolean;
  readonly projectFilter: string;
  readonly projects: readonly string[];
  readonly includeTerminal: boolean;
  readonly direction: "LR" | "TD";
  readonly onChangeProject: (project: string) => void;
  readonly onToggleTerminal: (next: boolean) => void;
  readonly onChangeDirection: (dir: "LR" | "TD") => void;
  readonly onRefresh: () => void;
  readonly onSelectWork: (workId: WorkId) => void;
  readonly onPeekWork?: (workId: WorkId) => void;
  readonly onBackgroundClick?: () => void;
  readonly selectedNodeId?: WorkId | null;
  readonly viewport?: WorkDagViewport;
  readonly onViewportChange?: (next: WorkDagViewport) => void;
  readonly highlightedNodeIds?: readonly WorkId[] | null;
  readonly highlightLabel?: string | null;
  readonly onClearHighlight?: () => void;
  readonly activeWorkIds?: readonly WorkId[] | ReadonlySet<WorkId>;
  readonly blockedWorkIds?: readonly WorkId[] | ReadonlySet<WorkId>;
  readonly hideSidebar?: boolean;
}

export function WorkGraphView({
  graph,
  loading,
  projectFilter,
  projects,
  includeTerminal,
  direction,
  onChangeProject,
  onToggleTerminal,
  onChangeDirection,
  onRefresh,
  onSelectWork,
  onPeekWork,
  onBackgroundClick,
  selectedNodeId = null,
  viewport,
  onViewportChange,
  highlightedNodeIds = null,
  highlightLabel = null,
  onClearHighlight,
  activeWorkIds,
  blockedWorkIds,
  hideSidebar = false,
}: WorkGraphViewProps) {
  const [sourceMode, setSourceMode] = useState(false);

  const readySet = useMemo(
    () => new Set((graph?.readyFrontier ?? []).map((entry) => entry.work.id)),
    [graph?.readyFrontier],
  );

  const works = graph?.works ?? [];
  const edges = graph?.edges ?? [];
  const mermaidCode = graph?.mermaid?.trim() ?? "";

  const projectOptions = useMemo<readonly MetisSelectOption<string>[]>(
    () => [
      { value: "", label: "全部项目" },
      ...projects.map((p) => ({ value: p, label: p })),
    ],
    [projects],
  );

  return (
    <div className="work-graph-view" data-testid="work-graph-view">
      <div className="work-graph-toolbar">
        <div className="work-graph-controls">
          <div className="work-inline-select-wrap">
            <span className="work-toolbar-label">项目范围</span>
            <MetisSelect
              size="xs"
              className="work-select-mini"
              ariaLabel="图谱项目筛选"
              value={projectFilter}
              options={projectOptions}
              onChange={(next) => onChangeProject(next)}
              testId="work-graph-project-filter"
            />
          </div>

          <label className="work-toggle-check">
            <MetisCheckbox
              checked={includeTerminal}
              onChange={(checked) => onToggleTerminal(checked)}
              ariaLabel="含已结束节点"
            />
            <span>含已结束节点</span>
          </label>

          <div className="segmented-mini" role="group" aria-label="图谱方向">
            <button
              type="button"
              className={direction === "LR" ? "active" : ""}
              onClick={() => onChangeDirection("LR")}
            >
              横向 LR
            </button>
            <button
              type="button"
              className={direction === "TD" ? "active" : ""}
              onClick={() => onChangeDirection("TD")}
            >
              纵向 TD
            </button>
          </div>

          {highlightedNodeIds && highlightedNodeIds.length > 0 && (
            <span
              className="work-graph-highlight-chip"
              data-testid="work-graph-highlight-chip"
            >
              <span>
                {highlightLabel ? `${highlightLabel} · ` : ""}
                已高亮 {highlightedNodeIds.length} 项
              </span>
              {onClearHighlight && (
                <button
                  type="button"
                  className="work-graph-highlight-clear"
                  onClick={onClearHighlight}
                  aria-label="清除图谱高亮"
                  title="清除高亮"
                >
                  <X size={11} aria-hidden="true" />
                </button>
              )}
            </span>
          )}
        </div>

        <div className="work-graph-meta mono tnum">
          <span>
            节点 {works.length} · 关系边 {edges.length}
          </span>
          <button
            type="button"
            className={`work-btn work-btn-xs ${
              sourceMode ? "work-btn-accent" : "work-btn-secondary"
            }`}
            aria-pressed={sourceMode}
            onClick={() => setSourceMode((v) => !v)}
            title="切换交互图谱与 Mermaid 源码 / 导出视图"
            data-testid="work-graph-source-toggle"
          >
            <Code2 size={12} aria-hidden="true" />
            <span>源码 / 导出</span>
          </button>
          <button
            type="button"
            className="work-icon-btn"
            onClick={onRefresh}
            disabled={loading}
            aria-label="刷新跨项目图谱"
            title="刷新图谱"
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} />
          </button>
        </div>
      </div>

      <div
        className={`work-graph-layout${hideSidebar ? " is-full-canvas" : ""}`}
      >
        <div className="work-graph-canvas">
          {loading && works.length === 0 && !mermaidCode ? (
            <div className="work-graph-empty">正在生成跨项目关系图谱…</div>
          ) : sourceMode ? (
            mermaidCode ? (
              <div
                className="work-graph-mermaid-wrap"
                data-testid="work-graph-mermaid-source"
              >
                <MermaidDiagram code={mermaidCode} />
              </div>
            ) : (
              <div className="work-graph-empty">
                <GitBranch size={18} />
                <span>当前筛选下暂无可导出的 Mermaid 源码</span>
              </div>
            )
          ) : works.length > 0 ? (
            <WorkInteractiveDag
              works={works}
              edges={edges}
              mode="full"
              direction={direction}
              readyFrontier={graph?.readyFrontier}
              activeWorkIds={activeWorkIds}
              blockedWorkIds={blockedWorkIds}
              selectedNodeId={selectedNodeId}
              highlightedNodeIds={highlightedNodeIds}
              viewport={viewport}
              onViewportChange={onViewportChange}
              onPeekWork={onPeekWork}
              onSelectWork={onSelectWork}
              onBackgroundClick={onBackgroundClick}
            />
          ) : (
            <div className="work-graph-empty">
              <GitBranch size={18} />
              <span>当前筛选下暂无可展示的事项图谱节点</span>
            </div>
          )}
        </div>

        {!hideSidebar && (
          <aside className="work-graph-sidebar" aria-label="图谱节点与待开始事项">
            {graph && graph.readyFrontier.length > 0 && (
              <div className="work-graph-section">
                <div className="work-graph-section-head">
                  <Sparkles size={12} />
                  <span>可立即推进</span>
                  <span className="work-count-chip tnum">
                    {graph.readyFrontier.length}
                  </span>
                </div>
                <div className="work-graph-list">
                  {graph.readyFrontier.map((entry) => {
                    const frontierLabel = formatWorkAccessibleLabel(
                      entry.work.title,
                      entry.work.status,
                    );
                    return (
                      <button
                        key={entry.work.id}
                        type="button"
                        className="work-graph-node-item frontier"
                        onClick={() => onSelectWork(entry.work.id)}
                        title={frontierLabel}
                        aria-label={frontierLabel}
                      >
                        <WorkStatusMark
                          status={entry.work.status}
                          size={12}
                          decorative
                        />
                        <div className="work-graph-node-main">
                          <span className="work-graph-node-title">
                            {entry.work.title}
                          </span>
                          <span className="work-graph-node-sub mono tnum">
                            {entry.work.projectKey ?? "无项目"} · 分值{" "}
                            {entry.computedScore.toFixed(0)}
                            {entry.downstreamBlocksCount > 0
                              ? ` · 阻塞下游 ${entry.downstreamBlocksCount}`
                              : ""}
                          </span>
                        </div>
                        <ArrowRight size={12} className="work-graph-node-arrow" />
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="work-graph-section">
              <div className="work-graph-section-head">
                <Layers size={12} />
                <span>图谱节点列表（点击查看详情）</span>
                <span className="work-count-chip tnum">{works.length}</span>
              </div>
              <div className="work-graph-list">
                {works.map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    className={`work-graph-node-item${
                      selectedNodeId === w.id ? " is-selected" : ""
                    }`}
                    onClick={() =>
                      onPeekWork ? onPeekWork(w.id) : onSelectWork(w.id)
                    }
                    onDoubleClick={() => onSelectWork(w.id)}
                    data-testid={`work-graph-node-${w.id}`}
                  >
                    <WorkStatusMark status={w.status} size={12} decorative />
                    <div className="work-graph-node-main">
                      <span className="work-graph-node-title">{w.title}</span>
                      <span className="work-graph-node-sub mono">
                        {WORK_STATUS_LABEL[w.status]}
                        {w.projectKey ? ` · ${w.projectKey}` : " · 无工作区"}
                        {readySet.has(w.id) ? " · 可立即推进" : ""}
                      </span>
                    </div>
                    <ArrowRight size={12} className="work-graph-node-arrow" />
                  </button>
                ))}
                {works.length === 0 && (
                  <div className="work-muted-hint">暂无节点</div>
                )}
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
