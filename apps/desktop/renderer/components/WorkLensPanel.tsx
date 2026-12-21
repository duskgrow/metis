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
  readonly onProposeEvolution?: () => void;
}

function LearningLensStrip({
  view,
  loading,
  onRefresh,
  onSelectWork,
}: {
  readonly view: WorkLearningLensView;
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly onSelectWork: (workId: WorkId) => void;
}) {
  const retentionPct = Math.round(view.stats.averageRetention * 100);
  const totalBase = Math.max(1, view.stats.total);
  const tideBuckets = [
    {
      id: "within24h",
      label: "24h 内",
      count: view.tide.within24h.length,
      tone: "approval",
    },
    {
      id: "within7d",
      label: "7d 内",
      count: view.tide.within7d.length,
      tone: "working",
    },
    {
      id: "within14d",
      label: "14d 内",
      count: view.tide.within14d.length,
      tone: "accent",
    },
    {
      id: "stable",
      label: "稳定",
      count: view.tide.stable.length,
      tone: "online",
    },
  ] as const;

  return (
    <section
      className="work-lens-strip lens-learning"
      aria-label="学习 FSRS 透镜"
      data-testid="work-lens-panel-learning"
    >
      <div className="work-lens-header">
        <div className="work-lens-title-group">
          <Sparkles size={13} className="work-lens-icon tone-accent" />
          <span className="work-lens-title">学习记忆透镜 · FSRS</span>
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
          return (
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
          <span>前置已就绪前沿 ({view.prerequisiteFrontier.length})</span>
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
}: {
  readonly view: WorkLifeLensView;
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly onSelectWork: (workId: WorkId) => void;
}) {
  return (
    <section
      className="work-lens-strip lens-life"
      aria-label="宽容生活节律透镜"
      data-testid="work-lens-panel-life"
    >
      <div className="work-lens-header">
        <div className="work-lens-title-group">
          <Heart size={13} className="work-lens-icon tone-online" />
          <span className="work-lens-title">宽容生活节律</span>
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
          {view.pillarSummary.map((pillar) => (
            <div
              key={pillar.pillar}
              className="work-lens-pillar-pill"
              data-testid={`work-life-pillar-${pillar.pillar}`}
            >
              <span className="work-lens-pillar-name">
                {formatLifePillarLabel(pillar.pillar)}
              </span>
              <span className="work-lens-pillar-stat tnum">
                {pillar.totalRhythms} 项 · 均连胜 {pillar.averageStreak}
              </span>
              {pillar.dueForGentleNudge > 0 && (
                <span className="work-micro-tag status-review tnum">
                  提醒 {pillar.dueForGentleNudge}
                </span>
              )}
            </div>
          ))}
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
  onProposeEvolution,
}: {
  readonly view: WorkEvolutionLensView;
  readonly loading: boolean;
  readonly evolving: boolean;
  readonly onRefresh: () => void;
  readonly onProposeEvolution?: () => void;
}) {
  const unaddressedKeys = new Set(
    view.unaddressedClusters.map((c) => c.patternKey),
  );

  return (
    <section
      className="work-lens-strip lens-evolution"
      aria-label="双环自演化透镜"
      data-testid="work-lens-panel-evolution"
    >
      <div className="work-lens-header">
        <div className="work-lens-title-group">
          <Sprout size={13} className="work-lens-icon tone-degraded" />
          <span className="work-lens-title">双环自演化透镜</span>
          <span className="work-lens-metrics tnum">
            <span className="work-lens-metric">
              聚簇 <strong>{view.stats.clusterCount}</strong>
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
              在研改进项 <strong>{view.stats.openMetaWorkCount}</strong>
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
              title="幂等扫描摩擦聚簇，为尚未追踪的模式生成 MetaWork 改进项"
            >
              <Sprout size={12} />
              <span>
                {evolving ? "生成中…" : "生成改进项 (MetaWork)"}
              </span>
            </button>
          )}
          <button
            type="button"
            className="work-icon-btn"
            disabled={loading || evolving}
            onClick={onRefresh}
            aria-label="刷新自演化透镜"
            title="刷新自演化透镜"
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>
        </div>
      </div>

      {/* Detected FrictionEvent Clusters */}
      {view.clusters.length === 0 ? (
        <div className="work-muted-hint" data-testid="work-evolution-empty">
          近 {view.windowDays} 天内未检测到重复摩擦聚簇，系统运行平稳。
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
      />
    );
  }

  return (
    <EvolutionLensStrip
      view={view}
      loading={loading}
      evolving={evolving}
      onRefresh={onRefresh}
      onProposeEvolution={onProposeEvolution}
    />
  );
}
