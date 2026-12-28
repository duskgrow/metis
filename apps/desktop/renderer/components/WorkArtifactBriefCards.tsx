import { useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  RotateCcw,
  ShieldAlert,
  X,
} from "lucide-react";
import type {
  DeliveryBriefL2Envelope,
  ReviewBriefL2Envelope,
  SpecBriefL2Envelope,
  WorkArtifactL2Envelope,
} from "@metis/protocol/work";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  WorkArtifactDto,
  WorkExpectedOutputDto,
  WorkSizingTier,
} from "../bridge/types";
import { MermaidDiagram } from "./MermaidDiagram";

function parseFileLocation(location: string): ParsedFileReference {
  const trimmed = location.trim();
  const match = /^(.+?):(\d+)(?::(\d+))?$/.exec(trimmed);
  if (match && match[1]) {
    const line = Number(match[2]);
    const column = match[3] ? Number(match[3]) : undefined;
    return {
      rawPath: match[1],
      ...(Number.isFinite(line) && line > 0 ? { line } : {}),
      ...(column !== undefined && Number.isFinite(column) && column > 0
        ? { column }
        : {}),
    };
  }
  return { rawPath: trimmed };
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
  const producedPaths = new Set<string>();
  for (const art of freshArtifacts) {
    if (art.sourceRef?.startsWith("file:")) {
      const p = art.sourceRef.slice(5).trim().replace(/\\/g, "/");
      if (p) producedPaths.add(p.toLowerCase());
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
    const cleanPath = (out.path?.trim() ?? "").replace(/\\/g, "/");
    if (cleanPath) {
      const normPath = cleanPath.toLowerCase();
      for (const candidate of producedPaths) {
        if (candidate === normPath || candidate.endsWith(`/${normPath}`)) {
          return true;
        }
      }
      return false;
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
                (onOpenFile ? (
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

function SpecBriefView({
  envelope,
  rawExpanded,
  onToggleRaw,
}: {
  readonly envelope: SpecBriefL2Envelope;
  readonly rawExpanded: boolean;
  readonly onToggleRaw: () => void;
}) {
  return (
    <div className="wk-brief-card wk-brief-spec" data-testid="work-brief-spec-card">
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
                  <td className="wk-brief-muted">{d.tradeoff ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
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
          <span>{rawExpanded ? "收起完整执行规格" : "展开完整执行规格"}</span>
        </button>
      </div>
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
  return (
    <div
      className="wk-brief-card wk-brief-delivery"
      data-testid="work-brief-delivery-card"
    >
      <div className="wk-brief-metrics-bar">
        <span className="wk-tag tnum">
          {envelope.filesChanged} 文件
        </span>
        <span className="wk-diff-stat-add mono tnum">+{envelope.insertions}</span>
        <span className="wk-diff-stat-del mono tnum">-{envelope.deletions}</span>
        {envelope.verifications.map((v, idx) => (
          <span
            key={`${v.command}-${idx}`}
            className={`wk-tag ${v.passed ? "tone-ok" : "tone-danger"}`}
            title={v.summary || v.command}
          >
            {v.passed ? (
              <Check size={10} aria-hidden="true" />
            ) : (
              <X size={10} aria-hidden="true" />
            )}
            <span className="mono">{v.command}</span>
          </span>
        ))}
      </div>

      {envelope.cohorts.length > 0 && (
        <div className="wk-brief-cohorts">
          {envelope.cohorts.map((cohort, idx) => (
            <div
              key={`${cohort.title}-${idx}`}
              className="wk-brief-cohort-card"
            >
              <div className="wk-brief-cohort-head">
                <span className="wk-brief-cohort-title">{cohort.title}</span>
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
              <div className="wk-brief-cohort-intent">{cohort.intent}</div>
              {cohort.paths.length > 0 && (
                <div className="wk-brief-path-list">
                  {cohort.paths.slice(0, 8).map((p) =>
                    onOpenFile ? (
                      <button
                        key={p}
                        type="button"
                        className="wk-brief-path-btn mono"
                        onClick={() => onOpenFile({ rawPath: p })}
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

      {envelope.deviations && envelope.deviations.length > 0 && (
        <div className="wk-brief-note-line">
          <span className="wk-brief-note-key">方案偏离：</span>
          <span>{envelope.deviations.join("；")}</span>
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
        <span className="wk-tag tone-danger tnum">致命 {envelope.counts.critical}</span>
        <span className="wk-tag tone-warn tnum">重要 {envelope.counts.major}</span>
        <span className="wk-tag tone-muted tnum">建议 {envelope.counts.minor}</span>
        {envelope.round !== undefined && (
          <span className="wk-brief-muted tnum">
            第 {envelope.round}
            {envelope.maxRounds ? `/${envelope.maxRounds}` : ""} 轮
          </span>
        )}
      </div>

      {envelope.criteriaMatrix.length > 0 && (
        <div className="wk-brief-criteria">
          {envelope.criteriaMatrix.map((row, idx) => (
            <div key={`${row.criterion}-${idx}`} className="wk-brief-criterion-row">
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
              <span className="wk-brief-criterion-text">{row.criterion}</span>
              {row.evidence && (
                <span className="wk-brief-muted">{row.evidence}</span>
              )}
            </div>
          ))}
        </div>
      )}

      {primaryFindings.length > 0 && (
        <div className="wk-brief-findings">
          {primaryFindings.map((f, idx) => (
            <div
              key={`${f.title}-${idx}`}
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
                <span className="wk-brief-finding-title">{f.title}</span>
                {f.location &&
                  (onOpenFile ? (
                    <button
                      type="button"
                      className="wk-brief-path-btn mono"
                      onClick={() => onOpenFile(parseFileLocation(f.location!))}
                    >
                      {f.location}
                    </button>
                  ) : (
                    <code className="wk-brief-path-btn mono">{f.location}</code>
                  ))}
                {onSendBackFinding && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    onClick={() =>
                      onSendBackFinding(
                        `${f.title}${f.location ? ` (${f.location})` : ""}: ${f.fix}`,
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
          ))}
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
                <div key={`${f.title}-${idx}`} className="wk-brief-finding sev-minor">
                  <div className="wk-brief-finding-head">
                    <span className="wk-tag tone-muted">建议</span>
                    <span className="wk-brief-finding-title">{f.title}</span>
                    {f.location && (
                      <code className="wk-brief-path-btn mono">{f.location}</code>
                    )}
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

      {envelope.blindspots && envelope.blindspots.length > 0 && (
        <div className="wk-brief-note-line">
          <span className="wk-brief-note-key">审查盲区：</span>
          <span>{envelope.blindspots.join("；")}</span>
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

export function WorkStructuredBriefCard({
  envelope,
  rawExpanded,
  onToggleRaw,
  onOpenFile,
  onSendBackFinding,
}: WorkStructuredBriefCardProps) {
  switch (envelope.envelopeKind) {
    case "spec_brief_v1":
      return (
        <SpecBriefView
          envelope={envelope}
          rawExpanded={rawExpanded}
          onToggleRaw={onToggleRaw}
        />
      );
    case "delivery_brief_v1":
      return (
        <DeliveryBriefView
          envelope={envelope}
          rawExpanded={rawExpanded}
          onToggleRaw={onToggleRaw}
          onOpenFile={onOpenFile}
        />
      );
    case "review_brief_v1":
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
}
