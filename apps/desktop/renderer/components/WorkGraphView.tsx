import { useMemo } from "react";
import {
  ArrowRight,
  GitBranch,
  Layers,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type { WorkGraphResponse, WorkId } from "../bridge/types";
import { MermaidDiagram } from "./MermaidDiagram";
import { WorkStatusMark } from "./WorkStatusMark";
import {
  WORK_STATUS_LABEL,
  formatWorkAccessibleLabel,
} from "./work-view-utils";

interface WorkGraphViewProps {
  graph: WorkGraphResponse | null | undefined;
  loading: boolean;
  projectFilter: string;
  projects: readonly string[];
  includeTerminal: boolean;
  direction: "LR" | "TD";
  onChangeProject: (project: string) => void;
  onToggleTerminal: (next: boolean) => void;
  onChangeDirection: (dir: "LR" | "TD") => void;
  onRefresh: () => void;
  onSelectWork: (workId: WorkId) => void;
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
}: WorkGraphViewProps) {
  const readySet = useMemo(
    () => new Set((graph?.readyFrontier ?? []).map((entry) => entry.work.id)),
    [graph?.readyFrontier],
  );

  const mermaidCode = graph?.mermaid?.trim() ?? "";

  return (
    <div className="work-graph-view" data-testid="work-graph-view">
      <div className="work-graph-toolbar">
        <div className="work-graph-controls">
          <label className="work-inline-select-wrap">
            <span className="work-toolbar-label">项目范围</span>
            <select
              className="work-select-mini"
              aria-label="图谱项目筛选"
              value={projectFilter}
              onChange={(e) => onChangeProject(e.target.value)}
            >
              <option value="">全部项目</option>
              {projects.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>

          <label className="work-toggle-check">
            <input
              type="checkbox"
              checked={includeTerminal}
              onChange={(e) => onToggleTerminal(e.target.checked)}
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
        </div>

        <div className="work-graph-meta mono tnum">
          <span>
            节点 {graph?.works.length ?? 0} · 关系边 {graph?.edges.length ?? 0}
          </span>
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

      <div className="work-graph-layout">
        <div className="work-graph-canvas">
          {loading && !mermaidCode ? (
            <div className="work-graph-empty">正在生成跨项目关系图谱…</div>
          ) : mermaidCode ? (
            <MermaidDiagram code={mermaidCode} />
          ) : (
            <div className="work-graph-empty">
              <GitBranch size={18} />
              <span>当前筛选下暂无可展示的 Work 图谱节点</span>
            </div>
          )}
        </div>

        <aside className="work-graph-sidebar" aria-label="图谱节点与待开始事项">
          {graph && graph.readyFrontier.length > 0 && (
            <div className="work-graph-section">
              <div className="work-graph-section-head">
                <Sparkles size={12} />
                <span>待开始事项</span>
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
              <span className="work-count-chip tnum">
                {graph?.works.length ?? 0}
              </span>
            </div>
            <div className="work-graph-list">
              {(graph?.works ?? []).map((w) => (
                <button
                  key={w.id}
                  type="button"
                  className="work-graph-node-item"
                  onClick={() => onSelectWork(w.id)}
                  data-testid={`work-graph-node-${w.id}`}
                >
                  <WorkStatusMark status={w.status} size={12} decorative />
                  <div className="work-graph-node-main">
                    <span className="work-graph-node-title">{w.title}</span>
                    <span className="work-graph-node-sub mono">
                      {WORK_STATUS_LABEL[w.status]}
                      {w.projectKey ? ` · ${w.projectKey}` : " · 无工作区"}
                      {readySet.has(w.id) ? " · 前沿" : ""}
                    </span>
                  </div>
                  <ArrowRight size={12} className="work-graph-node-arrow" />
                </button>
              ))}
              {(!graph || graph.works.length === 0) && (
                <div className="work-muted-hint">暂无节点</div>
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
