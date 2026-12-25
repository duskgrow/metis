import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Compass,
  Heart,
  RefreshCw,
  Sparkles,
  Sprout,
} from "lucide-react";
import type {
  WorkEvolutionLensView,
  WorkId,
  WorkLearningLensView,
  WorkLensKind,
  WorkLensView,
  WorkLifeLensView,
} from "../bridge/types";
import {
  FRICTION_KIND_LABEL,
  formatLifePillarLabel,
} from "./work-view-utils";

export interface WorkLensPanelProps {
  readonly kind: WorkLensKind;
  readonly loading: boolean;
  readonly unsupported: boolean;
  readonly error: string | null;
  readonly view: WorkLensView | null;
  readonly evolving?: boolean;
  readonly onRefresh: () => void;
  readonly onSelectWork: (workId: WorkId) => void;
  readonly onHighlightWorks?: (workIds: readonly WorkId[], label: string) => void;
  readonly onProposeEvolution?: () => void;
}

function LearningLensStrip({
  view,
  loading,
  onRefresh,
  onSelectWork,
  onHighlightWorks,
}: {
  readonly view: WorkLearningLensView;
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly onSelectWork: (workId: WorkId) => void;
  readonly onHighlightWorks?: (workIds: readonly WorkId[], label: string) => void;
}) {
  const retentionPct = Math.round(view.stats.averageRetention * 100);
  const totalBase = Math.max(1, view.stats.total);
  const tideBuckets = [
    {
      id: "within24h",
      label: "24h 内",
      items: view.tide.within24h,
      count: view.tide.within24h.length,
      tone: "approval",
    },
    {
      id: "within7d",
      label: "7d 内",
      items: view.tide.within7d,
      count: view.tide.within7d.length,
      tone: "working",
    },
    {
      id: "within14d",
      label: "14d 内",
      items: view.tide.within14d,
      count: view.tide.within14d.length,
      tone: "accent",
    },
    {
      id: "stable",
      label: "稳定",
      items: view.tide.stable,
      count: view.tide.stable.length,
      tone: "online",
    },
  ] as const;

  return (
    <section
      className="work-lens-strip lens-learning"
      aria-label="间隔复习视图"
      data-testid="work-lens-panel-learning"
    >
      <div className="work-lens-header">
        <div className="work-lens-title-group">
          <Sparkles size={13} className="work-lens-icon tone-accent" />
          <span className="work-lens-title">间隔复习</span>
          <span className="work-lens-metrics tnum">
            <span
              className={`work-lens-metric ${
                view.stats.dueNowCount > 0 ? "tone-accent" : ""
              }`}
            >
              待复习 <strong>{view.stats.dueNowCount}</strong>
            </span>
            <span className="work-lens-sep">·</span>
            <span className="work-lens-metric">
              平均保持率 <strong>{retentionPct}%</strong>
            </span>
            <span className="work-lens-sep">·</span>
            <span className="work-lens-metric">
              已掌握{" "}
              <strong>
                {view.stats.mastered}/{view.stats.total}
              </strong>
            </span>
          </span>
        </div>

        <button
          type="button"
          className="work-icon-btn"
          disabled={loading}
          onClick={onRefresh}
          aria-label="刷新学习透镜"
          title="刷新学习透镜"
        >
          <RefreshCw size={12} className={loading ? "spin" : ""} />
        </button>
      </div>

      {/* 4-Bucket Decay Tide */}
      <div className="work-lens-tide-grid" data-testid="work-learning-tide">
        {tideBuckets.map((bucket) => {
          const widthPct =
            bucket.count > 0
              ? Math.max(10, Math.round((bucket.count / totalBase) * 100))
              : 0;
          const canHighlight = Boolean(onHighlightWorks && bucket.count > 0);
          return canHighlight ? (
            <button
              key={bucket.id}
              type="button"
              className="work-lens-tide-cell is-clickable"
              data-testid={`work-learning-bucket-${bucket.id}`}
              onClick={() =>
                onHighlightWorks?.(
                  bucket.items.map((item) => item.work.id),
                  `间隔复习 · ${bucket.label}`,
                )
              }
              title={`在图谱中高亮 ${bucket.label} 事项 (${bucket.count})`}
            >
              <div className="work-lens-tide-top">
                <span className="work-lens-tide-label">{bucket.label}</span>
                <span className={`work-lens-tide-count tnum tone-${bucket.tone}`}>
                  {bucket.count}
                </span>
              </div>
              <div className="work-lens-tide-track" aria-hidden="true">
                <div
                  className={`work-lens-tide-fill tone-${bucket.tone}`}
                  style={{ width: `${widthPct}%` }}
                />
              </div>
            </button>
          ) : (
            <div
              key={bucket.id}
              className="work-lens-tide-cell"
              data-testid={`work-learning-bucket-${bucket.id}`}
            >
              <div className="work-lens-tide-top">
                <span className="work-lens-tide-label">{bucket.label}</span>
                <span className={`work-lens-tide-count tnum tone-${bucket.tone}`}>
                  {bucket.count}
                </span>
              </div>
              <div className="work-lens-tide-track" aria-hidden="true">
                <div
                  className={`work-lens-tide-fill tone-${bucket.tone}`}
                  style={{ width: `${widthPct}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Clickable Prerequisite Frontier Chips */}
      <div className="work-lens-subrow" data-testid="work-learning-frontier">
        <span className="work-lens-sub-label">
          <Compass size={11} />
          <span>当前可学主题 ({view.prerequisiteFrontier.length})</span>
        </span>
        {view.prerequisiteFrontier.length === 0 ? (
          <span className="work-muted-hint">
            当前全部学习条目已掌握或等待前置概念完成
          </span>
        ) : (
          <div className="work-lens-chip-list">
            {view.prerequisiteFrontier.slice(0, 6).map((item) => (
              <button
                key={item.work.id}
                type="button"
                className={`work-lens-frontier-chip ${
                  item.isDueNow ? "is-due" : ""
                }`}
                onClick={() => onSelectWork(item.work.id)}
                data-testid={`work-frontier-chip-${item.work.id}`}
                title="点击直达并展开该概念卡片"
              >
                <span className="work-lens-chip-title">{item.work.title}</span>
                <span className="work-lens-chip-meta mono tnum">
                  {Math.round(item.retrievability * 100)}%
                </span>
                <ArrowUpRight size={11} className="work-lens-chip-arrow" />
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function LifeLensStrip({
  view,
  loading,
  onRefresh,
  onSelectWork,
  onHighlightWorks,
}: {
  readonly view: WorkLifeLensView;
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly onSelectWork: (workId: WorkId) => void;
  readonly onHighlightWorks?: (workIds: readonly WorkId[], label: string) => void;
}) {
  return (
    <section
      className="work-lens-strip lens-life"
      aria-label="周期习惯视图"
      data-testid="work-lens-panel-life"
    >
      <div className="work-lens-header">
        <div className="work-lens-title-group">
          <Heart size={13} className="work-lens-icon tone-online" />
          <span className="work-lens-title">周期习惯</span>
          <span className="work-lens-metrics tnum">
            <span
              className={`work-lens-metric ${
                view.stats.dueForGentleNudgeCount > 0 ? "tone-approval" : ""
              }`}
            >
              温和提醒 <strong>{view.stats.dueForGentleNudgeCount}</strong>
            </span>
            <span className="work-lens-sep">·</span>
            <span className="work-lens-metric">
              近 7 日打卡 <strong>{view.stats.totalCheckIns7d}</strong>
            </span>
            <span className="work-lens-sep">·</span>
            <span className="work-lens-metric">
              节律 <strong>{view.stats.totalRhythms}</strong> 项
            </span>
            <span className="work-lens-sep">·</span>
            <span className="work-muted-hint">零逾期债，跳过不惩罚</span>
          </span>
        </div>

        <button
          type="button"
          className="work-icon-btn"
          disabled={loading}
          onClick={onRefresh}
          aria-label="刷新生活节律透镜"
          title="刷新生活节律透镜"
        >
          <RefreshCw size={12} className={loading ? "spin" : ""} />
        </button>
      </div>

      {/* Pillar Balance Pills */}
      {view.pillarSummary.length > 0 && (
        <div className="work-lens-pillars" data-testid="work-life-pillars">
          {view.pillarSummary.map((pillar) => {
            const pillarWorkIds = view.rhythms
              .filter((item) => item.pillar === pillar.pillar)
              .map((item) => item.work.id);
            const canHighlight = Boolean(
              onHighlightWorks && pillarWorkIds.length > 0,
            );
            const label = formatLifePillarLabel(pillar.pillar);
            return canHighlight ? (
              <button
                key={pillar.pillar}
                type="button"
                className="work-lens-pillar-pill is-clickable"
                data-testid={`work-life-pillar-${pillar.pillar}`}
                onClick={() =>
                  onHighlightWorks?.(pillarWorkIds, `周期习惯 · ${label}`)
                }
                title={`在图谱中高亮「${label}」相关事项`}
              >
                <span className="work-lens-pillar-name">{label}</span>
                <span className="work-lens-pillar-stat tnum">
                  {pillar.totalRhythms} 项 · 均连胜 {pillar.averageStreak}
                </span>
                {pillar.dueForGentleNudge > 0 && (
                  <span className="work-micro-tag status-review tnum">
                    提醒 {pillar.dueForGentleNudge}
                  </span>
                )}
              </button>
            ) : (
              <div
                key={pillar.pillar}
                className="work-lens-pillar-pill"
                data-testid={`work-life-pillar-${pillar.pillar}`}
              >
                <span className="work-lens-pillar-name">{label}</span>
                <span className="work-lens-pillar-stat tnum">
                  {pillar.totalRhythms} 项 · 均连胜 {pillar.averageStreak}
                </span>
                {pillar.dueForGentleNudge > 0 && (
                  <span className="work-micro-tag status-review tnum">
                    提醒 {pillar.dueForGentleNudge}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Gentle Nudge Quick-Jump Chips */}
      {view.gentleNudges.length > 0 && (
        <div className="work-lens-subrow" data-testid="work-life-nudges">
          <span className="work-lens-sub-label">
            <Activity size={11} />
            <span>本窗口待打卡 ({view.gentleNudges.length})</span>
          </span>
          <div className="work-lens-chip-list">
            {view.gentleNudges.slice(0, 6).map((item) => (
              <button
                key={item.work.id}
                type="button"
                className="work-lens-frontier-chip"
                onClick={() => onSelectWork(item.work.id)}
                data-testid={`work-life-nudge-${item.work.id}`}
                title="点击定位并展开该节律卡片"
              >
                <span className="work-lens-chip-title">{item.work.title}</span>
                <span className="work-lens-chip-meta mono tnum">
                  连胜 {item.currentStreak} / 最佳 {item.bestStreak}
                </span>
                <ArrowUpRight size={11} className="work-lens-chip-arrow" />
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function EvolutionLensStrip({
  view,
  loading,
  evolving,
  onRefresh,
  onHighlightWorks,
  onProposeEvolution,
}: {
  readonly view: WorkEvolutionLensView;
  readonly loading: boolean;
  readonly evolving: boolean;
  readonly onRefresh: () => void;
  readonly onHighlightWorks?: (workIds: readonly WorkId[], label: string) => void;
  readonly onProposeEvolution?: () => void;
}) {
  const unaddressedKeys = new Set(
    view.unaddressedClusters.map((c) => c.patternKey),
  );

  return (
    <section
      className="work-lens-strip lens-evolution"
      aria-label="流程复盘视图"
      data-testid="work-lens-panel-evolution"
    >
      <div className="work-lens-header">
        <div className="work-lens-title-group">
          <Sprout size={13} className="work-lens-icon tone-degraded" />
          <span className="work-lens-title">流程复盘</span>
          <span className="work-lens-metrics tnum">
            <span className="work-lens-metric">
              重复问题 <strong>{view.stats.clusterCount}</strong>
            </span>
            <span className="work-lens-sep">·</span>
            <span
              className={`work-lens-metric ${
                view.stats.unaddressedClusterCount > 0 ? "tone-degraded" : ""
              }`}
            >
              待转化 <strong>{view.stats.unaddressedClusterCount}</strong>
            </span>
            <span className="work-lens-sep">·</span>
            <span className="work-lens-metric">
              进行中改进项 <strong>{view.stats.openMetaWorkCount}</strong>
            </span>
            <span className="work-lens-sep">·</span>
            <span className="work-muted-hint">
              近 {view.windowDays} 天 / ≥{view.minOccurrences} 次
            </span>
          </span>
        </div>

        <div className="work-lens-header-actions">
          {onProposeEvolution && (
            <button
              type="button"
              className="work-btn work-btn-sm work-btn-primary"
              disabled={evolving || loading || view.clusters.length === 0}
              onClick={onProposeEvolution}
              data-testid="work-evolve-propose-btn"
              title="汇总重复出现的问题，为尚未跟进的模式生成改进事项"
            >
              <Sprout size={12} />
              <span>
                {evolving ? "生成中…" : "生成改进项"}
              </span>
            </button>
          )}
          <button
            type="button"
            className="work-icon-btn"
            disabled={loading || evolving}
            onClick={onRefresh}
            aria-label="刷新流程复盘"
            title="刷新流程复盘"
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>
        </div>
      </div>

      {/* Detected FrictionEvent Clusters */}
      {view.clusters.length === 0 ? (
        <div className="work-muted-hint" data-testid="work-evolution-empty">
          近 {view.windowDays} 天内未检测到重复问题，系统运行平稳。
        </div>
      ) : (
        <div className="work-lens-clusters" data-testid="work-evolution-clusters">
          {view.clusters.map((cluster) => {
            const isUnaddressed = unaddressedKeys.has(cluster.patternKey);
            const shownSeqs = cluster.evidenceEventSeqs.slice(0, 6);
            const extraSeqCount = Math.max(
              0,
              cluster.evidenceEventSeqs.length - shownSeqs.length,
            );
            return (
              <div
                key={cluster.patternKey}
                className="work-lens-cluster-row"
                data-testid={`work-friction-cluster-${cluster.patternKey}`}
              >
                <div className="work-lens-cluster-top">
                  <span className="work-micro-tag tone-degraded">
                    {FRICTION_KIND_LABEL[cluster.kind]}
                  </span>
                  <span className="work-micro-tag tone-muted mono">
                    {cluster.patternKey}
                  </span>
                  <span className="work-micro-tag tnum">
                    {cluster.count} 次
                  </span>
                  <span
                    className={`work-micro-tag ${
                      isUnaddressed ? "status-review" : "status-done"
                    }`}
                  >
                    {isUnaddressed ? "待生成" : "已追踪"}
                  </span>
                  {cluster.projectKey && (
                    <span className="work-micro-tag tone-muted mono">
                      {cluster.projectKey}
                    </span>
                  )}
                  {onHighlightWorks &&
                    view.openMetaWorks.length > 0 && (() => {
                      const matchedIds = view.openMetaWorks
                        .filter(
                          (w) =>
                            !cluster.projectKey ||
                            w.projectKey === cluster.projectKey,
                        )
                        .map((w) => w.id);
                      const targetIds =
                        matchedIds.length > 0
                          ? matchedIds
                          : view.openMetaWorks.map((w) => w.id);
                      return (
                        <button
                          type="button"
                          className="work-btn work-btn-xs work-btn-ghost"
                          onClick={() =>
                            onHighlightWorks(
                              targetIds,
                              `流程复盘 · ${FRICTION_KIND_LABEL[cluster.kind]}`,
                            )
                          }
                          data-testid={`work-friction-highlight-${cluster.patternKey}`}
                        >
                          在图谱中高亮
                        </button>
                      );
                    })()}
                </div>

                <div className="work-lens-cluster-proposal">
                  {cluster.suggestedProposal.title}
                </div>

                <div className="work-lens-cluster-foot">
                  <span className="work-lens-cluster-sample">
                    {cluster.sampleSummary}
                  </span>
                  {shownSeqs.length > 0 && (
                    <div className="work-lens-seq-chips">
                      {shownSeqs.map((seq) => (
                        <span
                          key={seq}
                          className="work-lens-seq-chip mono tnum"
                        >
                          #{seq}
                        </span>
                      ))}
                      {extraSeqCount > 0 && (
                        <span className="work-lens-seq-chip mono tnum">
                          +{extraSeqCount}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function WorkLensPanel({
  kind,
  loading,
  unsupported,
  error,
  view,
  evolving = false,
  onRefresh,
  onSelectWork,
  onHighlightWorks,
  onProposeEvolution,
}: WorkLensPanelProps) {
  if (unsupported) {
    return (
      <div
        className="work-lens-strip work-lens-strip-muted"
        data-testid="work-lens-unsupported"
      >
        <div className="work-lens-header">
          <span className="work-muted-hint">
            当前节点暂不支持领域透镜接口，已展示基础卡片筛选。
          </span>
        </div>
      </div>
    );
  }

  if (loading && (!view || view.lens !== kind)) {
    return (
      <div
        className="work-lens-strip work-lens-strip-muted"
        data-testid="work-lens-loading"
      >
        <div className="work-lens-header">
          <span className="work-lens-title-group">
            <RefreshCw size={12} className="spin work-lens-icon" />
            <span className="work-muted-hint">正在计算领域透镜投影…</span>
          </span>
        </div>
      </div>
    );
  }

  if (error && (!view || view.lens !== kind)) {
    return (
      <div
        className="work-lens-strip work-lens-strip-error"
        data-testid="work-lens-error"
      >
        <div className="work-lens-header">
          <span className="work-lens-title-group">
            <AlertTriangle size={13} className="work-lens-icon tone-danger" />
            <span className="work-lens-error-text">{error}</span>
          </span>
          <button
            type="button"
            className="work-btn work-btn-xs work-btn-secondary"
            onClick={onRefresh}
          >
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!view || view.lens !== kind) {
    return null;
  }

  if (view.lens === "learning") {
    return (
      <LearningLensStrip
        view={view}
        loading={loading}
        onRefresh={onRefresh}
        onSelectWork={onSelectWork}
        onHighlightWorks={onHighlightWorks}
      />
    );
  }

  if (view.lens === "life") {
    return (
      <LifeLensStrip
        view={view}
        loading={loading}
        onRefresh={onRefresh}
        onSelectWork={onSelectWork}
        onHighlightWorks={onHighlightWorks}
      />
    );
  }

  return (
    <EvolutionLensStrip
      view={view}
      loading={loading}
      evolving={evolving}
      onRefresh={onRefresh}
      onHighlightWorks={onHighlightWorks}
      onProposeEvolution={onProposeEvolution}
    />
  );
}
