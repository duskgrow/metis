import { useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  GitCommitHorizontal,
  Layers,
  RotateCcw,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  isDecisionBriefEnvelope,
  isDeliveryBriefEnvelope,
  isResearchBriefEnvelope,
  isReviewBriefEnvelope,
  isSpecBriefEnvelope,
  parseMetisArtifactUri,
  type DecisionBriefL2Envelope,
  type DeliveryBriefL2Envelope,
  type ResearchBriefL2Envelope,
  type ReviewBriefL2Envelope,
  type SpecBriefL2Envelope,
  type WorkArtifactL2Envelope,
} from "@metis/protocol/work";
import {
  parseInlineCodeFileRef,
  type ParsedFileReference,
} from "../bridge/path-utils";
import type {
  WorkArtifactDto,
  WorkExpectedOutputDto,
  WorkSizingTier,
} from "../bridge/types";
import { MermaidDiagram } from "./MermaidDiagram";

function parseFileLocation(location: string): ParsedFileReference {
  const trimmed = location.trim();
  if (parseMetisArtifactUri(trimmed)) {
    return { rawPath: trimmed };
  }
  const match = /^(.+?):(\d+)(?::(\d+))?$/.exec(trimmed);
  if (match && match[1]) {
    const line = Number(match[2]);
    const endLine = match[3] ? Number(match[3]) : undefined;
    return {
      rawPath: match[1],
      ...(Number.isFinite(line) && line > 0 ? { startLine: line } : {}),
      ...(endLine !== undefined && Number.isFinite(endLine) && endLine > line
        ? { endLine }
        : {}),
    };
  }
  return { rawPath: trimmed };
}

function formatManagedUriShortLabel(rawUri: string): string {
  const parsed = parseMetisArtifactUri(rawUri);
  if (!parsed) return rawUri;
  if (parsed.kind === "session_artifact") {
    const parts = parsed.slot.split("/");
    const tail = parts[parts.length - 1] || parsed.slot;
    return `托管文档 · ${tail}`;
  }
  return `托管产物 · #${parsed.artifactId.slice(-8)}`;
}

export function formatSizingTierLabel(tier: WorkSizingTier): string {
  switch (tier) {
    case "atomic":
      return "微改";
    case "milestone":
      return "标准";
    case "epic":
      return "史诗";
  }
}

export interface AlgedonicAlertItem {
  readonly text: string;
  readonly tone?: "danger" | "warn";
}

export function AlgedonicAlertStrip({
  items,
  testId = "work-algedonic-strip",
}: {
  readonly items: readonly AlgedonicAlertItem[];
  readonly testId?: string;
}) {
  if (!items || items.length === 0) return null;
  const hasDanger = items.some((item) => item.tone === "danger");
  return (
    <div
      className={`wk-algedonic-strip ${hasDanger ? "tone-danger" : "tone-warn"}`}
      role="status"
      data-testid={testId}
    >
      <span className="wk-algedonic-icon" aria-hidden="true">
        {hasDanger ? <ShieldAlert size={12} /> : <AlertTriangle size={12} />}
      </span>
      <div className="wk-algedonic-list">
        {items.map((item, idx) => (
          <div
            key={`${item.text}-${idx}`}
            className={`wk-algedonic-item${item.tone === "danger" ? " is-danger" : ""}`}
          >
            {item.text}
          </div>
        ))}
      </div>
    </div>
  );
}

const COHORT_DIST_PALETTE = [
  "var(--metis-accent)",
  "var(--metis-work-ready)",
  "var(--metis-status-online)",
  "var(--metis-work-review)",
  "var(--metis-status-approval)",
  "var(--metis-text-muted)",
] as const;

export interface WorkExpectedOutputsListProps {
  readonly expectedOutputs: readonly WorkExpectedOutputDto[];
  readonly artifacts?: readonly WorkArtifactDto[];
  readonly onOpenFile?: (target: ParsedFileReference) => void;
}

export function WorkExpectedOutputsList({
  expectedOutputs,
  artifacts,
  onOpenFile,
}: WorkExpectedOutputsListProps) {
  if (!expectedOutputs || expectedOutputs.length === 0) return null;

  const freshArtifacts = (artifacts ?? []).filter(
    (art) => !art.freshness || art.freshness === "fresh",
  );
  const freshArtifactIds = new Set<string>(freshArtifacts.map((a) => a.id));
  const producedPaths = new Set<string>();
  for (const art of freshArtifacts) {
    if (art.sourceRef) {
      const trimmedRef = art.sourceRef.trim();
      if (trimmedRef.startsWith("file:")) {
        const p = trimmedRef.slice(5).trim().replace(/\\/g, "/");
        if (p) producedPaths.add(p.toLowerCase());
      } else if (parseMetisArtifactUri(trimmedRef)) {
        producedPaths.add(trimmedRef.toLowerCase());
        const parsedRef = parseMetisArtifactUri(trimmedRef);
        if (parsedRef?.kind === "session_artifact") {
          producedPaths.add(parsedRef.slot.toLowerCase());
        }
      }
    }
    const detailPath =
      typeof art.l2Detail?.path === "string"
        ? art.l2Detail.path.trim().replace(/\\/g, "/")
        : "";
    if (detailPath) producedPaths.add(detailPath.toLowerCase());
    const relPath =
      typeof art.l2Detail?.relativePath === "string"
        ? art.l2Detail.relativePath.trim().replace(/\\/g, "/")
        : "";
    if (relPath) producedPaths.add(relPath.toLowerCase());
  }

  const isOutputProduced = (out: WorkExpectedOutputDto): boolean => {
    const rawPath = out.path?.trim() ?? "";
    if (rawPath) {
      const parsedUri = parseMetisArtifactUri(rawPath);
      if (parsedUri) {
        if (parsedUri.kind === "work_artifact") {
          return (
            freshArtifactIds.has(parsedUri.artifactId) ||
            producedPaths.has(rawPath.toLowerCase())
          );
        }
        if (
          producedPaths.has(rawPath.toLowerCase()) ||
          producedPaths.has(parsedUri.slot.toLowerCase())
        ) {
          return true;
        }
      } else {
        const normPath = rawPath.replace(/\\/g, "/").toLowerCase();
        for (const candidate of producedPaths) {
          if (candidate === normPath || candidate.endsWith(`/${normPath}`)) {
            return true;
          }
        }
        return false;
      }
    }
    const normTitle = out.title.trim().toLowerCase();
    const normKind = out.kind?.trim().toLowerCase() ?? "";
    return freshArtifacts.some(
      (art) =>
        (normTitle.length > 0 && art.title.toLowerCase().includes(normTitle)) ||
        (normKind.length > 0 && art.kind === normKind),
    );
  };

  return (
    <div
      className="wk-expected-outputs"
      data-testid="work-expected-outputs"
      aria-label="预期产出"
    >
      <div className="wk-expected-head">
        <span className="wk-expected-title">预期产出</span>
        <span className="wk-tag tnum">{expectedOutputs.length}</span>
      </div>
      <div className="wk-expected-list">
        {expectedOutputs.map((out, idx) => {
          const cleanPath = out.path?.trim() ?? "";
          const parsedUri = cleanPath ? parseMetisArtifactUri(cleanPath) : null;
          const matched = isOutputProduced(out);
          return (
            <div
              key={`${out.title}-${cleanPath || idx}`}
              className="wk-expected-row"
              data-testid={`work-expected-output-${idx}`}
            >
              <span
                className={`wk-expected-dot${matched ? " is-produced" : ""}`}
                aria-hidden="true"
              />
              <span className="wk-expected-label">{out.title}</span>
              {cleanPath &&
                (parsedUri ? (
                  onOpenFile ? (
                    <button
                      type="button"
                      className="wk-tag accent wk-expected-managed-btn"
                      onClick={() => onOpenFile({ rawPath: cleanPath })}
                      title={cleanPath}
                      data-testid="work-expected-managed-uri"
                    >
                      <Layers size={10} aria-hidden="true" />
                      <span>{formatManagedUriShortLabel(cleanPath)}</span>
                    </button>
                  ) : (
                    <span
                      className="wk-tag accent"
                      title={cleanPath}
                      data-testid="work-expected-managed-uri"
                    >
                      <Layers size={10} aria-hidden="true" />
                      <span>{formatManagedUriShortLabel(cleanPath)}</span>
                    </span>
                  )
                ) : onOpenFile ? (
                  <button
                    type="button"
                    className="wk-expected-path mono"
                    onClick={() => onOpenFile({ rawPath: cleanPath })}
                    title={`打开 ${cleanPath}`}
                  >
                    {cleanPath}
                  </button>
                ) : (
                  <code className="wk-expected-path mono">{cleanPath}</code>
                ))}
              <span
                className={`wk-tag ${matched ? "tone-ok" : "tone-muted"}`}
              >
                {matched ? "已记录" : "待交付"}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface WorkStructuredBriefCardProps {
  readonly envelope: WorkArtifactL2Envelope;
  readonly rawExpanded: boolean;
  readonly onToggleRaw: () => void;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly onSendBackFinding?: (reason: string) => void;
}

export interface SpecBriefViewProps {
  readonly envelope: SpecBriefL2Envelope;
  readonly rawExpanded?: boolean;
  readonly onToggleRaw?: () => void;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly rawToggleLabel?: {
    readonly collapsed: string;
    readonly expanded: string;
  };
  readonly hideRawToggle?: boolean;
  readonly testId?: string;
}

export function SpecBriefView({
  envelope,
  rawExpanded = false,
  onToggleRaw,
  onOpenFile,
  rawToggleLabel,
  hideRawToggle = false,
  testId = "work-brief-spec-card",
}: SpecBriefViewProps) {
  const [contractOpen, setContractOpen] = useState(false);

  const alerts: AlgedonicAlertItem[] = (envelope.algedonicAlerts ?? []).map(
    (text) => ({ text, tone: "warn" }),
  );
  const invariants = envelope.invariants ?? [];
  const triggers = envelope.catastropheTriggers ?? [];
  const slices = envelope.slices ?? [];
  const hasContract =
    invariants.length > 0 || triggers.length > 0 || slices.length > 0;

  return (
    <div className="wk-brief-card wk-brief-spec" data-testid={testId}>
      <AlgedonicAlertStrip items={alerts} />

      <div className="wk-brief-goal-row">
        <p className="wk-brief-goal">{envelope.goal}</p>
        {envelope.sizingTier && (
          <span className="wk-tag accent">
            {formatSizingTierLabel(envelope.sizingTier)}
          </span>
        )}
      </div>

      {envelope.affectedModules.length > 0 && (
        <div className="wk-brief-chips" aria-label="影响模块">
          {envelope.affectedModules.map((mod) => (
            <span key={mod} className="wk-tag mono">
              {mod}
            </span>
          ))}
        </div>
      )}

      {envelope.mermaidDiagram && (
        <div className="wk-brief-diagram">
          <MermaidDiagram code={envelope.mermaidDiagram} />
        </div>
      )}

      {envelope.keyDecisions.length > 0 && (
        <div className="wk-brief-table-wrap">
          <table className="wk-brief-table">
            <thead>
              <tr>
                <th>议题</th>
                <th>定案</th>
                <th>取舍说明</th>
              </tr>
            </thead>
            <tbody>
              {envelope.keyDecisions.map((d, idx) => (
                <tr key={`${d.topic}-${idx}`}>
                  <td className="wk-brief-topic">{d.topic}</td>
                  <td>{d.decision}</td>
                  <td className="wk-brief-muted">
                    <span>{d.tradeoff ?? (d.rejected ? "" : "—")}</span>
                    {d.rejected && (
                      <div className="wk-brief-rejected-note">
                        弃选：{d.rejected}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {hasContract && (
        <div
          className="wk-brief-contract-wrap"
          data-testid="work-spec-contract-drawer"
        >
          <button
            type="button"
            className="wk-brief-drawer-toggle"
            aria-expanded={contractOpen}
            onClick={() => setContractOpen((v) => !v)}
            data-testid="work-spec-contract-toggle"
          >
            <span className="wk-brief-drawer-toggle-left">
              {contractOpen ? (
                <ChevronDown size={11} aria-hidden="true" />
              ) : (
                <ChevronRight size={11} aria-hidden="true" />
              )}
              <span>调度契约（不变量 &amp; 执行切片）</span>
            </span>
            <span className="wk-brief-drawer-scent tnum">
              {[
                invariants.length > 0 ? `${invariants.length} 不变量` : null,
                slices.length > 0 ? `${slices.length} 切片` : null,
                triggers.length > 0 ? `${triggers.length} 熔断` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </button>

          {!contractOpen && slices.length > 0 && (
            <div className="wk-brief-scent-row" aria-label="执行切片导览">
              {slices.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="wk-tag mono wk-brief-scent-chip"
                  onClick={() => setContractOpen(true)}
                  title={`${s.id} ${s.title} · ${s.paths.length} 路径`}
                  data-testid={`work-spec-slice-scent-${s.id}`}
                >
                  #{s.id} · {s.paths.length} 路径
                </button>
              ))}
            </div>
          )}

          {contractOpen && (
            <div
              className="wk-brief-contract-body"
              data-testid="work-spec-contract-body"
            >
              {invariants.length > 0 && (
                <div className="wk-brief-contract-block">
                  <div className="wk-brief-sublabel">核心不变量</div>
                  <ul className="wk-brief-bullet-list">
                    {invariants.map((inv, idx) => (
                      <li key={idx}>{inv}</li>
                    ))}
                  </ul>
                </div>
              )}

              {triggers.length > 0 && (
                <div className="wk-brief-contract-block wk-brief-triggers">
                  <div className="wk-brief-sublabel tone-danger">
                    熔断触发条件
                  </div>
                  <ul className="wk-brief-bullet-list">
                    {triggers.map((trig, idx) => (
                      <li key={idx}>{trig}</li>
                    ))}
                  </ul>
                </div>
              )}

              {slices.length > 0 && (
                <div className="wk-brief-contract-block">
                  <div className="wk-brief-sublabel">执行切片</div>
                  <div className="wk-brief-slices">
                    {slices.map((s) => (
                      <div
                        key={s.id}
                        className="wk-brief-slice-card"
                        data-testid={`work-spec-slice-${s.id}`}
                      >
                        <div className="wk-brief-slice-head">
                          <span className="wk-tag accent mono">
                            #{s.id} · {s.paths.length} 路径
                          </span>
                          <span className="wk-brief-cohort-title">
                            {s.title}
                          </span>
                          {s.archetype && (
                            <span className="wk-tag tone-muted">
                              {s.archetype === "orchestrator" ? "编排" : "执行"}
                            </span>
                          )}
                        </div>
                        <div className="wk-brief-cohort-intent">{s.intent}</div>
                        {s.paths.length > 0 && (
                          <div className="wk-brief-path-list">
                            {s.paths.slice(0, 10).map((p) =>
                              onOpenFile ? (
                                <button
                                  key={p}
                                  type="button"
                                  className="wk-brief-path-btn mono"
                                  onClick={() => onOpenFile(parseFileLocation(p))}
                                >
                                  {p}
                                </button>
                              ) : (
                                <code key={p} className="wk-brief-path-btn mono">
                                  {p}
                                </code>
                              ),
                            )}
                            {s.paths.length > 10 && (
                              <span className="wk-brief-muted tnum">
                                +{s.paths.length - 10} 路径
                              </span>
                            )}
                          </div>
                        )}
                        {s.verification && (
                          <div className="wk-brief-muted mono">
                            验证：{s.verification}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {envelope.nonGoals && envelope.nonGoals.length > 0 && (
        <div className="wk-brief-note-line">
          <span className="wk-brief-note-key">非目标：</span>
          <span>{envelope.nonGoals.join("；")}</span>
        </div>
      )}

      {envelope.blindspots && envelope.blindspots.length > 0 && (
        <div className="wk-brief-note-line">
          <span className="wk-brief-note-key">已知盲区：</span>
          <span>{envelope.blindspots.join("；")}</span>
        </div>
      )}

      {!hideRawToggle && onToggleRaw && (
        <div className="wk-brief-footer">
          <button
            type="button"
            className="work-link-btn wk-brief-raw-toggle"
            onClick={onToggleRaw}
            data-testid="work-brief-toggle-raw"
          >
            {rawExpanded ? (
              <ChevronDown size={11} aria-hidden="true" />
            ) : (
              <ChevronRight size={11} aria-hidden="true" />
            )}
            <FileText size={11} aria-hidden="true" />
            <span>
              {rawExpanded
                ? (rawToggleLabel?.expanded ?? "收起完整执行规格")
                : (rawToggleLabel?.collapsed ?? "展开完整执行规格")}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

function DeliveryBriefView({
  envelope,
  rawExpanded,
  onToggleRaw,
  onOpenFile,
}: {
  readonly envelope: DeliveryBriefL2Envelope;
  readonly rawExpanded: boolean;
  readonly onToggleRaw: () => void;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const [commitBodyOpen, setCommitBodyOpen] = useState(false);

  const alerts: AlgedonicAlertItem[] = [];
  for (const v of envelope.verifications) {
    if (v.unverifiedClaim === true) {
      alerts.push({
        text: `未观测实证：命令「${v.command}」缺少实时执行回执，请复核`,
        tone: "danger",
      });
    }
  }
  for (const alert of envelope.algedonicAlerts ?? []) {
    alerts.push({ text: alert, tone: "warn" });
  }
  for (const dev of envelope.deviations ?? []) {
    alerts.push({ text: `方案偏离：${dev}`, tone: "warn" });
  }

  // Deterministic cohort distribution bar when no Mermaid diagram is supplied
  const useLineWeights = envelope.cohorts.some(
    (c) => (c.insertions ?? 0) + (c.deletions ?? 0) > 0,
  );
  const cohortSegments = envelope.cohorts.map((c, idx) => {
    const weight = useLineWeights
      ? Math.max(1, (c.insertions ?? 0) + (c.deletions ?? 0))
      : Math.max(1, c.paths.length);
    return {
      key: `${c.title}-${idx}`,
      title: c.title,
      weight,
      color: COHORT_DIST_PALETTE[idx % COHORT_DIST_PALETTE.length]!,
      detail: useLineWeights
        ? `+${c.insertions ?? 0}/-${c.deletions ?? 0}`
        : `${c.paths.length} 文件`,
    };
  });
  const totalSegmentWeight = cohortSegments.reduce(
    (acc, seg) => acc + seg.weight,
    0,
  );

  return (
    <div
      className="wk-brief-card wk-brief-delivery"
      data-testid="work-brief-delivery-card"
    >
      <AlgedonicAlertStrip items={alerts} />

      <div className="wk-brief-metrics-bar">
        <span className="wk-tag tnum">{envelope.filesChanged} 文件</span>
        <span className="wk-diff-stat-add mono tnum">
          +{envelope.insertions}
        </span>
        <span className="wk-diff-stat-del mono tnum">
          -{envelope.deletions}
        </span>
        {envelope.verifications.length > 0 && (
          <span className="wk-brief-muted tnum">
            验证 {envelope.verifications.filter((v) => v.passed).length}/
            {envelope.verifications.length} 通过
          </span>
        )}
      </div>

      {envelope.mermaidDiagram ? (
        <div className="wk-brief-diagram">
          <MermaidDiagram code={envelope.mermaidDiagram} />
        </div>
      ) : (
        cohortSegments.length > 0 &&
        totalSegmentWeight > 0 && (
          <div
            className="wk-brief-dist-wrap"
            data-testid="work-delivery-distribution-bar"
            aria-label="模块改动分布"
          >
            <div className="wk-brief-dist-bar" role="img" aria-label="模块改动占比条">
              {cohortSegments.map((seg) => (
                <span
                  key={seg.key}
                  className="wk-brief-dist-seg"
                  style={{
                    width: `${Math.max(4, (seg.weight / totalSegmentWeight) * 100)}%`,
                    backgroundColor: seg.color,
                  }}
                  title={`${seg.title} · ${seg.detail}`}
                />
              ))}
            </div>
            <div className="wk-brief-dist-legend">
              {cohortSegments.map((seg) => (
                <span key={seg.key} className="wk-brief-dist-item">
                  <span
                    className="wk-brief-dist-dot"
                    style={{ backgroundColor: seg.color }}
                    aria-hidden="true"
                  />
                  <span className="wk-brief-dist-name">{seg.title}</span>
                  <span className="wk-brief-muted mono tnum">{seg.detail}</span>
                </span>
              ))}
            </div>
          </div>
        )
      )}

      {envelope.cohorts.length > 0 && (
        <div className="wk-brief-cohorts">
          {envelope.cohorts.map((cohort, idx) => (
            <div
              key={`${cohort.title}-${idx}`}
              className={`wk-brief-cohort-card${
                cohort.risk ? ` risk-${cohort.risk}` : ""
              }`}
            >
              <div className="wk-brief-cohort-head">
                <div className="wk-brief-cohort-head-left">
                  {cohort.sliceId && (
                    <span
                      className="wk-tag accent mono"
                      data-testid={`work-cohort-slice-${cohort.sliceId}`}
                    >
                      #{cohort.sliceId}
                    </span>
                  )}
                  <span className="wk-brief-cohort-title">{cohort.title}</span>
                </div>
                <div className="wk-brief-cohort-head-right">
                  {(cohort.insertions !== undefined ||
                    cohort.deletions !== undefined) && (
                    <span className="wk-brief-cohort-stats mono tnum">
                      <span className="wk-diff-stat-add">
                        +{cohort.insertions ?? 0}
                      </span>
                      <span className="wk-diff-stat-del">
                        -{cohort.deletions ?? 0}
                      </span>
                    </span>
                  )}
                  {cohort.risk && (
                    <span
                      className={`wk-tag ${
                        cohort.risk === "high"
                          ? "tone-danger"
                          : cohort.risk === "medium"
                            ? "tone-warn"
                            : "tone-muted"
                      }`}
                    >
                      {cohort.risk === "high"
                        ? "高风险"
                        : cohort.risk === "medium"
                          ? "中风险"
                          : "低风险"}
                    </span>
                  )}
                </div>
              </div>
              <div className="wk-brief-cohort-intent">{cohort.intent}</div>
              {cohort.paths.length > 0 && (
                <div className="wk-brief-path-list">
                  {cohort.paths.slice(0, 8).map((p) =>
                    onOpenFile ? (
                      <button
                        key={p}
                        type="button"
                        className="wk-brief-path-btn mono"
                        onClick={() => onOpenFile(parseFileLocation(p))}
                      >
                        {p}
                      </button>
                    ) : (
                      <code key={p} className="wk-brief-path-btn mono">
                        {p}
                      </code>
                    ),
                  )}
                  {cohort.paths.length > 8 && (
                    <span className="wk-brief-muted tnum">
                      +{cohort.paths.length - 8} 个文件
                    </span>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {envelope.verifications.length > 0 && (
        <div
          className="wk-brief-verif-list"
          data-testid="work-delivery-verifications"
          aria-label="验证记录"
        >
          {envelope.verifications.map((v, idx) => (
            <div
              key={`${v.command}-${idx}`}
              className={`wk-brief-verif-row${
                v.unverifiedClaim ? " is-unverified" : ""
              }`}
            >
              <span
                className={`wk-tag ${
                  v.unverifiedClaim
                    ? "tone-danger"
                    : v.passed
                      ? "tone-ok"
                      : "tone-danger"
                }`}
                title={v.summary || v.command}
              >
                {v.passed ? (
                  <Check size={10} aria-hidden="true" />
                ) : (
                  <X size={10} aria-hidden="true" />
                )}
                <span className="mono">{v.command}</span>
              </span>
              {v.unverifiedClaim === true && (
                <span
                  className="wk-tag tone-danger"
                  data-testid="work-verification-unverified-badge"
                >
                  <ShieldAlert size={10} aria-hidden="true" />
                  <span>未观测实证</span>
                </span>
              )}
              {v.criterionIds &&
                v.criterionIds.map((cid) => (
                  <span key={cid} className="wk-tag mono">
                    {cid}
                  </span>
                ))}
              {v.summary && (
                <span className="wk-brief-muted">{v.summary}</span>
              )}
            </div>
          ))}
        </div>
      )}

      {envelope.commitDraft && (
        <div
          className="wk-brief-commit-draft"
          data-testid="work-delivery-commit-draft"
        >
          <div className="wk-brief-commit-head">
            <GitCommitHorizontal size={11} aria-hidden="true" />
            <span className="wk-brief-note-key">提交草稿</span>
            <code
              className="wk-brief-commit-subject mono"
              title={envelope.commitDraft.subject}
            >
              {envelope.commitDraft.subject}
            </code>
            {envelope.commitDraft.body && (
              <button
                type="button"
                className="work-link-btn"
                aria-expanded={commitBodyOpen}
                onClick={() => setCommitBodyOpen((v) => !v)}
              >
                {commitBodyOpen ? "收起正文" : "展开正文"}
              </button>
            )}
          </div>
          {commitBodyOpen && envelope.commitDraft.body && (
            <pre className="wk-brief-commit-body mono">
              {envelope.commitDraft.body}
            </pre>
          )}
        </div>
      )}

      {envelope.residualRisks && envelope.residualRisks.length > 0 && (
        <div className="wk-brief-note-line">
          <span className="wk-brief-note-key">残余风险：</span>
          <span>{envelope.residualRisks.join("；")}</span>
        </div>
      )}

      <div className="wk-brief-footer">
        <button
          type="button"
          className="work-link-btn wk-brief-raw-toggle"
          onClick={onToggleRaw}
          data-testid="work-brief-toggle-raw"
        >
          {rawExpanded ? (
            <ChevronDown size={11} aria-hidden="true" />
          ) : (
            <ChevronRight size={11} aria-hidden="true" />
          )}
          <FileText size={11} aria-hidden="true" />
          <span>{rawExpanded ? "收起原始 Diff" : "查看原始 Diff 与运行日志"}</span>
        </button>
      </div>
    </div>
  );
}

function ReviewBriefView({
  envelope,
  rawExpanded,
  onToggleRaw,
  onOpenFile,
  onSendBackFinding,
}: {
  readonly envelope: ReviewBriefL2Envelope;
  readonly rawExpanded: boolean;
  readonly onToggleRaw: () => void;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly onSendBackFinding?: (reason: string) => void;
}) {
  const [showMinor, setShowMinor] = useState(false);

  const verdictMeta =
    envelope.verdict === "approved"
      ? { label: "审查通过", cls: "tone-ok" }
      : envelope.verdict === "changes_requested"
        ? { label: "需退回修改", cls: "tone-danger" }
        : { label: "待人工裁决", cls: "tone-warn" };

  const primaryFindings = envelope.findings.filter(
    (f) => f.severity === "critical" || f.severity === "major",
  );
  const minorFindings = envelope.findings.filter((f) => f.severity === "minor");

  const alerts: AlgedonicAlertItem[] = [
    ...(envelope.algedonicAlerts ?? []).map((text) => ({
      text,
      tone: "warn" as const,
    })),
    ...(envelope.blindspots ?? []).map((text) => ({
      text: `审查盲区：${text}`,
      tone: "warn" as const,
    })),
  ];

  const totalCriteria = envelope.criteriaMatrix.length;
  const verifiedCount = envelope.criteriaMatrix.filter(
    (c) => c.status === "verified",
  ).length;
  const attentionCount = envelope.criteriaMatrix.filter(
    (c) => c.status === "attention",
  ).length;
  const failedCount = envelope.criteriaMatrix.filter(
    (c) => c.status === "failed",
  ).length;

  return (
    <div
      className="wk-brief-card wk-brief-review"
      data-testid="work-brief-review-card"
    >
      <div className="wk-brief-review-head">
        <span
          className={`wk-tag wk-brief-verdict ${verdictMeta.cls}`}
          data-testid="work-review-verdict-stamp"
        >
          {verdictMeta.label}
        </span>
        <span className="wk-tag tone-danger tnum">
          致命 {envelope.counts.critical}
        </span>
        <span className="wk-tag tone-warn tnum">
          重要 {envelope.counts.major}
        </span>
        <span className="wk-tag tone-muted tnum">
          建议 {envelope.counts.minor}
        </span>
        {envelope.round !== undefined && (
          <span className="wk-brief-muted tnum">
            第 {envelope.round}
            {envelope.maxRounds ? `/${envelope.maxRounds}` : ""} 轮
          </span>
        )}
      </div>

      {totalCriteria > 0 && (
        <div
          className="wk-brief-dist-wrap"
          data-testid="work-review-coverage-bar"
          aria-label="验收覆盖率分布"
        >
          <div className="wk-brief-dist-bar" role="img" aria-label="验收覆盖率进度条">
            {verifiedCount > 0 && (
              <span
                className="wk-brief-dist-seg"
                style={{
                  width: `${(verifiedCount / totalCriteria) * 100}%`,
                  backgroundColor: "var(--metis-status-online)",
                }}
                title={`已验证 ${verifiedCount}`}
              />
            )}
            {attentionCount > 0 && (
              <span
                className="wk-brief-dist-seg"
                style={{
                  width: `${(attentionCount / totalCriteria) * 100}%`,
                  backgroundColor: "var(--metis-status-approval)",
                }}
                title={`待确认 ${attentionCount}`}
              />
            )}
            {failedCount > 0 && (
              <span
                className="wk-brief-dist-seg"
                style={{
                  width: `${(failedCount / totalCriteria) * 100}%`,
                  backgroundColor: "var(--metis-status-danger)",
                }}
                title={`未通过 ${failedCount}`}
              />
            )}
          </div>
          <div className="wk-brief-dist-legend tnum">
            <span className="wk-brief-dist-item">
              <span
                className="wk-brief-dist-dot"
                style={{ backgroundColor: "var(--metis-status-online)" }}
                aria-hidden="true"
              />
              <span>已验证 {verifiedCount}</span>
            </span>
            <span className="wk-brief-dist-item">
              <span
                className="wk-brief-dist-dot"
                style={{ backgroundColor: "var(--metis-status-approval)" }}
                aria-hidden="true"
              />
              <span>待确认 {attentionCount}</span>
            </span>
            <span className="wk-brief-dist-item">
              <span
                className="wk-brief-dist-dot"
                style={{ backgroundColor: "var(--metis-status-danger)" }}
                aria-hidden="true"
              />
              <span>未通过 {failedCount}</span>
            </span>
          </div>
        </div>
      )}

      <AlgedonicAlertStrip items={alerts} />

      {envelope.mermaidDiagram && (
        <div className="wk-brief-diagram">
          <MermaidDiagram code={envelope.mermaidDiagram} />
        </div>
      )}

      {envelope.criteriaMatrix.length > 0 && (
        <div className="wk-brief-criteria">
          {envelope.criteriaMatrix.map((row, idx) => {
            const proofLoc = row.proofLocation?.trim();
            const parsedProofUri = proofLoc
              ? parseMetisArtifactUri(proofLoc)
              : null;
            return (
              <div
                key={`${row.criterionId ?? row.criterion}-${idx}`}
                className="wk-brief-criterion-row"
              >
                <span
                  className={`wk-tag ${
                    row.status === "verified"
                      ? "tone-ok"
                      : row.status === "failed"
                        ? "tone-danger"
                        : "tone-warn"
                  }`}
                >
                  {row.status === "verified"
                    ? "已验证"
                    : row.status === "failed"
                      ? "未通过"
                      : "待确认"}
                </span>
                {row.criterionId && (
                  <span
                    className="wk-tag mono"
                    data-testid={`work-review-criterion-${row.criterionId}`}
                  >
                    {row.criterionId}
                  </span>
                )}
                {row.kind === "invariant" && (
                  <span className="wk-tag tone-muted">不变量</span>
                )}
                <span className="wk-brief-criterion-text">{row.criterion}</span>
                {row.evidence && (
                  <span className="wk-brief-muted">{row.evidence}</span>
                )}
                {proofLoc &&
                  (onOpenFile ? (
                    <button
                      type="button"
                      className="wk-brief-path-btn mono"
                      onClick={() => onOpenFile(parseFileLocation(proofLoc))}
                      title={proofLoc}
                      data-testid="work-review-proof-location"
                    >
                      {parsedProofUri
                        ? formatManagedUriShortLabel(proofLoc)
                        : proofLoc}
                    </button>
                  ) : (
                    <code className="wk-brief-path-btn mono">{proofLoc}</code>
                  ))}
              </div>
            );
          })}
        </div>
      )}

      {primaryFindings.length > 0 && (
        <div className="wk-brief-findings">
          {primaryFindings.map((f, idx) => {
            const loc = f.location?.trim();
            const parsedLocUri = loc ? parseMetisArtifactUri(loc) : null;
            return (
              <div
                key={`${f.findingId ?? f.title}-${idx}`}
                className={`wk-brief-finding sev-${f.severity}`}
                data-testid={`work-review-finding-${f.severity}`}
              >
                <div className="wk-brief-finding-head">
                  <span
                    className={`wk-tag ${
                      f.severity === "critical" ? "tone-danger" : "tone-warn"
                    }`}
                  >
                    {f.severity === "critical" ? (
                      <ShieldAlert size={10} aria-hidden="true" />
                    ) : (
                      <AlertTriangle size={10} aria-hidden="true" />
                    )}
                    <span>{f.severity === "critical" ? "致命" : "重要"}</span>
                  </span>
                  {f.violatedRef && (
                    <span
                      className="wk-tag tone-danger mono"
                      data-testid="work-review-violated-ref"
                    >
                      违反 {f.violatedRef}
                    </span>
                  )}
                  <span className="wk-brief-finding-title">{f.title}</span>
                  {loc &&
                    (onOpenFile ? (
                      <button
                        type="button"
                        className="wk-brief-path-btn mono"
                        onClick={() => onOpenFile(parseFileLocation(loc))}
                        title={loc}
                      >
                        {parsedLocUri ? formatManagedUriShortLabel(loc) : loc}
                      </button>
                    ) : (
                      <code className="wk-brief-path-btn mono">{loc}</code>
                    ))}
                  {onSendBackFinding && (
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-secondary"
                      onClick={() =>
                        onSendBackFinding(
                          `${f.title}${loc ? ` (${loc})` : ""}: ${f.fix}`,
                        )
                      }
                    >
                      <RotateCcw size={10} aria-hidden="true" />
                      <span>退回修改</span>
                    </button>
                  )}
                </div>
                <div className="wk-brief-finding-body">
                  <div>
                    <span className="wk-brief-note-key">触发场景：</span>
                    <span>{f.scenario}</span>
                  </div>
                  <div>
                    <span className="wk-brief-note-key">修复建议：</span>
                    <span>{f.fix}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {minorFindings.length > 0 && (
        <div className="wk-brief-minor-wrap">
          <button
            type="button"
            className="work-link-btn"
            onClick={() => setShowMinor((v) => !v)}
          >
            {showMinor ? (
              <ChevronDown size={11} aria-hidden="true" />
            ) : (
              <ChevronRight size={11} aria-hidden="true" />
            )}
            <span>
              {showMinor
                ? `收起 ${minorFindings.length} 条轻微建议`
                : `查看 ${minorFindings.length} 条轻微建议`}
            </span>
          </button>
          {showMinor && (
            <div className="wk-brief-findings">
              {minorFindings.map((f, idx) => (
                <div
                  key={`${f.findingId ?? f.title}-${idx}`}
                  className="wk-brief-finding sev-minor"
                >
                  <div className="wk-brief-finding-head">
                    <span className="wk-tag tone-muted">建议</span>
                    {f.violatedRef && (
                      <span className="wk-tag tone-muted mono">
                        {f.violatedRef}
                      </span>
                    )}
                    <span className="wk-brief-finding-title">{f.title}</span>
                    {f.location &&
                      (onOpenFile ? (
                        <button
                          type="button"
                          className="wk-brief-path-btn mono"
                          onClick={() =>
                            onOpenFile(parseFileLocation(f.location!))
                          }
                        >
                          {f.location}
                        </button>
                      ) : (
                        <code className="wk-brief-path-btn mono">
                          {f.location}
                        </code>
                      ))}
                  </div>
                  <div className="wk-brief-finding-body">
                    <span>{f.fix}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="wk-brief-footer">
        <button
          type="button"
          className="work-link-btn wk-brief-raw-toggle"
          onClick={onToggleRaw}
          data-testid="work-brief-toggle-raw"
        >
          {rawExpanded ? (
            <ChevronDown size={11} aria-hidden="true" />
          ) : (
            <ChevronRight size={11} aria-hidden="true" />
          )}
          <FileText size={11} aria-hidden="true" />
          <span>{rawExpanded ? "收起审查原文" : "查看完整审查原文"}</span>
        </button>
      </div>
    </div>
  );
}

function ResearchBriefView({
  envelope,
  rawExpanded,
  onToggleRaw,
  onOpenFile,
}: {
  readonly envelope: ResearchBriefL2Envelope;
  readonly rawExpanded: boolean;
  readonly onToggleRaw: () => void;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const alerts: AlgedonicAlertItem[] = [
    ...(envelope.algedonicAlerts ?? []).map((text) => ({
      text,
      tone: "warn" as const,
    })),
    ...(envelope.blindspots ?? []).map((text) => ({
      text: `调研盲区：${text}`,
      tone: "warn" as const,
    })),
  ];

  return (
    <div
      className="wk-brief-card wk-brief-research"
      data-testid="work-brief-research-card"
    >
      <AlgedonicAlertStrip items={alerts} />

      <div className="wk-brief-question-row">
        <span className="wk-tag accent">调研问题</span>
        <span className="wk-brief-question-text">{envelope.question}</span>
      </div>

      <div className="wk-brief-bluf-box" data-testid="work-research-conclusion">
        <span className="wk-brief-sublabel">核心结论</span>
        <p className="wk-brief-goal">{envelope.conclusion}</p>
      </div>

      {envelope.mermaidDiagram && (
        <div className="wk-brief-diagram">
          <MermaidDiagram code={envelope.mermaidDiagram} />
        </div>
      )}

      {envelope.findings.length > 0 && (
        <div
          className="wk-brief-table-wrap"
          data-testid="work-research-findings-table"
        >
          <table className="wk-brief-table">
            <thead>
              <tr>
                <th>主张与证据</th>
                <th>来源</th>
                <th>置信度</th>
              </tr>
            </thead>
            <tbody>
              {envelope.findings.map((f, idx) => {
                const src = f.source.trim();
                const parsedUri = parseMetisArtifactUri(src);
                const parsedRef = parsedUri
                  ? { rawPath: src }
                  : parseInlineCodeFileRef(src);
                const confLabel =
                  f.confidence === "high"
                    ? "高"
                    : f.confidence === "medium"
                      ? "中"
                      : "低";
                const confTone =
                  f.confidence === "high"
                    ? "tone-ok"
                    : f.confidence === "medium"
                      ? "tone-warn"
                      : "tone-muted";
                return (
                  <tr key={`${f.claim}-${idx}`}>
                    <td>
                      <div className="wk-brief-criterion-text">{f.claim}</div>
                      {f.impact && (
                        <div className="wk-brief-muted">影响：{f.impact}</div>
                      )}
                    </td>
                    <td>
                      {parsedRef && onOpenFile ? (
                        <button
                          type="button"
                          className="wk-brief-path-btn mono"
                          onClick={() => onOpenFile(parsedRef)}
                          title={src}
                        >
                          {parsedUri ? formatManagedUriShortLabel(src) : src}
                        </button>
                      ) : (
                        <span className="wk-brief-muted mono">{src}</span>
                      )}
                    </td>
                    <td>
                      <span className={`wk-tag ${confTone}`}>{confLabel}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="wk-brief-footer">
        <button
          type="button"
          className="work-link-btn wk-brief-raw-toggle"
          onClick={onToggleRaw}
          data-testid="work-brief-toggle-raw"
        >
          {rawExpanded ? (
            <ChevronDown size={11} aria-hidden="true" />
          ) : (
            <ChevronRight size={11} aria-hidden="true" />
          )}
          <FileText size={11} aria-hidden="true" />
          <span>{rawExpanded ? "收起调研原文" : "查看完整调研原文"}</span>
        </button>
      </div>
    </div>
  );
}

function DecisionBriefView({
  envelope,
  rawExpanded,
  onToggleRaw,
}: {
  readonly envelope: DecisionBriefL2Envelope;
  readonly rawExpanded: boolean;
  readonly onToggleRaw: () => void;
}) {
  const alerts: AlgedonicAlertItem[] = (envelope.algedonicAlerts ?? []).map(
    (text) => ({ text, tone: "warn" }),
  );

  return (
    <div
      className="wk-brief-card wk-brief-decision"
      data-testid="work-brief-decision-card"
    >
      <AlgedonicAlertStrip items={alerts} />

      <div className="wk-brief-note-line">
        <span className="wk-brief-note-key">决策背景：</span>
        <span>{envelope.context}</span>
      </div>

      <div className="wk-brief-bluf-box" data-testid="work-decision-statement">
        <span className="wk-brief-sublabel">最终定案</span>
        <p className="wk-brief-goal">{envelope.decision}</p>
      </div>

      {envelope.consequences.length > 0 && (
        <div className="wk-brief-contract-block">
          <div className="wk-brief-sublabel">影响与后果</div>
          <ul className="wk-brief-bullet-list">
            {envelope.consequences.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      {envelope.alternatives && envelope.alternatives.length > 0 && (
        <div
          className="wk-brief-table-wrap"
          data-testid="work-decision-alternatives-table"
        >
          <table className="wk-brief-table">
            <thead>
              <tr>
                <th>弃选方案</th>
                <th>排除原因</th>
              </tr>
            </thead>
            <tbody>
              {envelope.alternatives.map((alt, idx) => (
                <tr key={`${alt.option}-${idx}`}>
                  <td className="wk-brief-topic">{alt.option}</td>
                  <td className="wk-brief-muted">{alt.reasonRejected}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="wk-brief-footer">
        <button
          type="button"
          className="work-link-btn wk-brief-raw-toggle"
          onClick={onToggleRaw}
          data-testid="work-brief-toggle-raw"
        >
          {rawExpanded ? (
            <ChevronDown size={11} aria-hidden="true" />
          ) : (
            <ChevronRight size={11} aria-hidden="true" />
          )}
          <FileText size={11} aria-hidden="true" />
          <span>{rawExpanded ? "收起决策原文" : "查看完整决策原文"}</span>
        </button>
      </div>
    </div>
  );
}

export function WorkStructuredBriefCard({
  envelope,
  rawExpanded,
  onToggleRaw,
  onOpenFile,
  onSendBackFinding,
}: WorkStructuredBriefCardProps) {
  if (isSpecBriefEnvelope(envelope)) {
    return (
      <SpecBriefView
        envelope={envelope}
        rawExpanded={rawExpanded}
        onToggleRaw={onToggleRaw}
        onOpenFile={onOpenFile}
      />
    );
  }
  if (isDeliveryBriefEnvelope(envelope)) {
    return (
      <DeliveryBriefView
        envelope={envelope}
        rawExpanded={rawExpanded}
        onToggleRaw={onToggleRaw}
        onOpenFile={onOpenFile}
      />
    );
  }
  if (isReviewBriefEnvelope(envelope)) {
    return (
      <ReviewBriefView
        envelope={envelope}
        rawExpanded={rawExpanded}
        onToggleRaw={onToggleRaw}
        onOpenFile={onOpenFile}
        onSendBackFinding={onSendBackFinding}
      />
    );
  }
  if (isResearchBriefEnvelope(envelope)) {
    return (
      <ResearchBriefView
        envelope={envelope}
        rawExpanded={rawExpanded}
        onToggleRaw={onToggleRaw}
        onOpenFile={onOpenFile}
      />
    );
  }
  if (isDecisionBriefEnvelope(envelope)) {
    return (
      <DecisionBriefView
        envelope={envelope}
        rawExpanded={rawExpanded}
        onToggleRaw={onToggleRaw}
      />
    );
  }
  return null;
}
