import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronRight,
  GitCompare,
  HelpCircle,
  ShieldAlert,
  Square,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  OpenFileReferenceOptions,
  ParsedFileReference,
} from "../bridge/path-utils";
import type {
  ApprovalDecision,
  BridgePendingInteractionDto,
  ChiefDelegationSummaryDto,
  ChiefMessageDto,
  DesktopSnapshot,
  PendingApproval,
  PendingQuestion,
  WorkGlassBoxCardDto,
  WorkId,
  WorkRecordDto,
  WorkStatus,
} from "../bridge/types";
import { MarkdownBody } from "./MarkdownBody";
import { WorkStatusMark } from "./WorkStatusMark";
import { formatElapsed } from "./turn-timer-utils";
import { useLiveElapsedMs } from "./useLiveElapsedMs";
import type { WorkFrictionPayload } from "./WorkFrictionConfirm";
import { WORK_STATUS_LABEL, normalizeWorkStatus } from "./work-view-utils";

/** Alias to canonical WORK_STATUS_LABEL SSOT (work-view-utils.ts). */
export const CHIEF_WORK_STATUS_LABELS: Readonly<Record<string, string>> =
  WORK_STATUS_LABEL;

export const CHIEF_DELEGATION_STATUS_LABELS: Readonly<Record<string, string>> = {
  queued: "排队中",
  pending: "准备中",
  running: "执行中",
  approval: "待审批",
  waiting_permission: "待审批",
  question: "待回复",
  waiting_question: "待回复",
  completed: "已完成",
  done: "已完成",
  idle: "已就绪",
  failed: "执行失败",
  error: "执行失败",
  cancelled: "已停止",
  canceled: "已停止",
};

export function isDelegationActiveStatus(raw: string): boolean {
  const s = raw.toLowerCase();
  return (
    s === "queued" ||
    s === "pending" ||
    s === "running" ||
    s === "approval" ||
    s === "waiting_permission" ||
    s === "question" ||
    s === "waiting_question"
  );
}

export function isDelegationTerminalStatus(raw: string): boolean {
  const s = raw.toLowerCase();
  return (
    s === "completed" ||
    s === "done" ||
    s === "failed" ||
    s === "error" ||
    s === "cancelled" ||
    s === "canceled"
  );
}

function isWorkTerminalStatus(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  return s === "done" || s === "superseded" || s === "composted";
}

export type ChiefStatusTone =
  | "working"
  | "approval"
  | "ready"
  | "review"
  | "online"
  | "danger"
  | "idle";

export function statusToneForString(raw: string): ChiefStatusTone {
  const s = raw.trim().toLowerCase();
  if (s === "running" || s === "active" || s === "queued" || s === "pending") {
    return "working";
  }
  if (
    s === "approval" ||
    s === "waiting_permission" ||
    s === "question" ||
    s === "waiting_question"
  ) {
    return "approval";
  }
  if (s === "review") {
    return "review";
  }
  if (s === "ready") {
    return "ready";
  }
  if (s === "blocked" || s === "failed" || s === "error") {
    return "danger";
  }
  if (s === "done" || s === "completed") {
    return "online";
  }
  if (s === "cancelled" || s === "canceled") {
    return "idle";
  }
  return "idle";
}

function isHighRiskValue(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const s = raw.toLowerCase();
  return s === "destructive" || s === "high" || s === "critical";
}

function pickNonEmptyString(...values: readonly unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function buildFallbackWorkRecord(
  workId: WorkId,
  title: string,
  statusRaw: string,
  workspace: string,
  createdAt: string,
): WorkRecordDto {
  const status: WorkStatus = normalizeWorkStatus(statusRaw) ?? "review";
  return {
    id: workId,
    title,
    summary: "",
    livingSpec: "",
    status,
    cadence: "once",
    cadenceState: {},
    autonomy: "observe",
    prototypeMode: false,
    workspaceMountId: null,
    projectKey: workspace || null,
    acceptance: [],
    anchors: [],
    traits: {},
    priorityScore: 0,
    ttlAt: null,
    revision: 1,
    createdAt,
    updatedAt: createdAt,
  };
}

function findLiveWork(
  snapshot: DesktopSnapshot,
  nodeId: string,
  workId: WorkId | null,
): { readonly work?: WorkRecordDto; readonly card?: WorkGlassBoxCardDto } {
  if (!workId || !nodeId) return {};
  const hostWork = snapshot.workByNode?.[nodeId];
  if (!hostWork) return {};
  const work = hostWork.works?.find((w) => w.id === workId);
  const card = hostWork.cardsByWorkId?.[workId];
  return { work, card };
}

function findLiveApproval(
  snapshot: DesktopSnapshot,
  approvalId: string,
  sessionId: string | undefined,
): PendingApproval | undefined {
  if (!approvalId) return undefined;
  if (sessionId) {
    const direct = snapshot.pendingApprovalsBySession[sessionId];
    if (direct && direct.id === approvalId) return direct;
  }
  return Object.values(snapshot.pendingApprovalsBySession).find(
    (item) =>
      item.id === approvalId &&
      (!sessionId || item.sessionId === sessionId),
  );
}

function findLiveQuestion(
  snapshot: DesktopSnapshot,
  questionId: string,
  sessionId: string | undefined,
): PendingQuestion | undefined {
  if (!questionId) return undefined;
  if (sessionId) {
    const direct = snapshot.pendingQuestionsBySession[sessionId];
    if (direct && direct.id === questionId) return direct;
  }
  return Object.values(snapshot.pendingQuestionsBySession).find(
    (item) =>
      item.id === questionId &&
      (!sessionId || item.sessionId === sessionId),
  );
}

function findLiveConflictPending(
  snapshot: DesktopSnapshot,
  nodeId: string,
  workId: WorkId | null,
  pendingId: string,
): BridgePendingInteractionDto | undefined {
  const pendingList = snapshot.workByNode?.[nodeId]?.bridge?.pendingInteractions;
  if (!pendingList) return undefined;
  if (pendingId) {
    const byId = pendingList.find(
      (item) => item.kind === "work_conflict" && item.id === pendingId,
    );
    if (byId) return byId;
  }
  if (workId) {
    return pendingList.find(
      (item) => item.kind === "work_conflict" && item.source.workId === workId,
    );
  }
  return undefined;
}

interface ParsedQuestionOption {
  readonly key: string;
  readonly label: string;
  readonly detail?: string;
}

function parseMetaOptions(raw: unknown): readonly ParsedQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedQuestionOption[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item === "string" && item.trim()) {
      out.push({ key: String(i + 1), label: item.trim() });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    if (!label) continue;
    const key =
      typeof rec.key === "string" && rec.key.trim()
        ? rec.key.trim()
        : String(i + 1);
    const detail =
      typeof rec.detail === "string" && rec.detail.trim()
        ? rec.detail.trim()
        : undefined;
    out.push({ key, label, ...(detail ? { detail } : {}) });
  }
  return out;
}

export interface ChiefWorkCardProps {
  readonly msg: ChiefMessageDto;
  readonly snapshot: DesktopSnapshot;
  readonly nodeId: string;
  readonly hostOffline: boolean;
  readonly resolvedStatus?: string;
  readonly onWorkStatusChanged?: (workId: WorkId, nextStatus: string) => void;
  readonly onOpenWork: (workId: WorkId) => void;
  readonly onRequestFriction?: (payload: WorkFrictionPayload) => void;
}

export function ChiefWorkCard({
  msg,
  snapshot,
  nodeId,
  hostOffline,
  resolvedStatus,
  onWorkStatusChanged,
  onOpenWork,
  onRequestFriction,
}: ChiefWorkCardProps) {
  const { bridge } = useMetisBridge();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localStatus, setLocalStatus] = useState<string | null>(null);
  const [redirectOpen, setRedirectOpen] = useState(false);
  const [redirectNote, setRedirectNote] = useState("");
  const redirectInputRef = useRef<HTMLInputElement | null>(null);

  const workId =
    typeof msg.meta.workId === "string" && msg.meta.workId.trim()
      ? (msg.meta.workId.trim() as WorkId)
      : null;
  const { work: liveWork, card: liveCard } = useMemo(
    () => findLiveWork(snapshot, nodeId, workId),
    [nodeId, snapshot, workId],
  );

  const title =
    liveWork?.title ||
    (typeof msg.meta.title === "string" && msg.meta.title.trim()
      ? msg.meta.title.trim()
      : msg.contentMd.trim() || "关联事项");
  const workspace =
    liveWork?.projectKey ||
    (typeof msg.meta.workspace === "string" ? msg.meta.workspace.trim() : "");
  const statusRaw =
    resolvedStatus ??
    localStatus ??
    liveWork?.status ??
    (typeof msg.meta.status === "string" ? msg.meta.status : "active");
  const normalizedStatus = normalizeWorkStatus(statusRaw);
  const statusLabel = normalizedStatus
    ? WORK_STATUS_LABEL[normalizedStatus]
    : statusRaw;
  const tone = statusToneForString(statusRaw);
  const isTerminal = isWorkTerminalStatus(statusRaw);
  const isConflict =
    liveCard?.kind === "conflict" ||
    msg.meta.kind === "conflict" ||
    msg.meta.alertKind === "conflict";
  const requiresFrictionForApprove =
    isConflict ||
    msg.meta.requiresConfirmation === true ||
    isHighRiskValue(msg.meta.riskLevel) ||
    Boolean(liveCard?.l1.intentionalFriction) ||
    Boolean(
      liveCard?.l1.actions.some(
        (a) =>
          a.id === "approve" &&
          Array.isArray(a.requiresChecklist) &&
          a.requiresChecklist.length > 0,
      ),
    );

  useEffect(() => {
    if (redirectOpen) {
      redirectInputRef.current?.focus();
    }
  }, [redirectOpen]);

  const openFriction = (
    action: "approve" | "redirect" | "resolve_conflict",
    opts?: {
      readonly reason?: string;
      readonly note?: string;
      readonly explicitChecklist?: readonly string[];
    },
  ) => {
    if (!workId || !onRequestFriction) return false;
    const record =
      liveWork ??
      buildFallbackWorkRecord(workId, title, statusRaw, workspace, msg.createdAt);
    onRequestFriction({
      action,
      work: record,
      ...(liveCard ? { card: liveCard } : {}),
      ...(opts?.reason ? { reason: opts.reason } : {}),
      ...(opts?.note ? { note: opts.note } : {}),
      ...(opts?.explicitChecklist
        ? { explicitChecklist: opts.explicitChecklist }
        : {}),
    });
    return true;
  };

  const handleApprove = async () => {
    if (!workId || hostOffline || busy) return;
    setError(null);

    if (requiresFrictionForApprove) {
      const opened = openFriction(
        isConflict ? "resolve_conflict" : "approve",
      );
      if (opened) return;
    }

    if (!bridge.performWorkAction) {
      setError("当前环境暂不支持直接更新事项状态");
      return;
    }

    setBusy(true);
    try {
      const res = await bridge.performWorkAction(nodeId, {
        workId,
        action: "approve",
      });
      if (!res.ok) {
        if (res.code === "INTENTIONAL_FRICTION_REQUIRED") {
          const opened = openFriction(
            isConflict ? "resolve_conflict" : "approve",
            { explicitChecklist: res.requiredChecklist },
          );
          if (opened) return;
        }
        setError(res.error ?? "批准完成失败，请稍后重试");
        return;
      }
      const nextStatus = res.result?.work?.status ?? "done";
      setLocalStatus(nextStatus);
      onWorkStatusChanged?.(workId, nextStatus);
      void bridge.loadWorkDigest?.(nodeId);
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitRedirect = async () => {
    if (!workId || hostOffline || busy) return;
    const note = redirectNote.trim();
    if (!note) {
      setError("请先填写调整方向说明");
      return;
    }
    if (!bridge.performWorkAction) {
      setError("当前环境暂不支持直接更新事项方向");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const res = await bridge.performWorkAction(nodeId, {
        workId,
        action: "redirect",
        note,
        reason: note,
      });
      if (!res.ok) {
        if (res.code === "INTENTIONAL_FRICTION_REQUIRED") {
          const opened = openFriction("redirect", {
            reason: note,
            note,
            explicitChecklist: res.requiredChecklist,
          });
          if (opened) {
            setRedirectOpen(false);
            return;
          }
        }
        setError(res.error ?? "提交方向调整失败，请稍后重试");
        return;
      }
      const nextStatus = res.result?.work?.status ?? "ready";
      setLocalStatus(nextStatus);
      setRedirectNote("");
      setRedirectOpen(false);
      onWorkStatusChanged?.(workId, nextStatus);
      void bridge.loadWorkDigest?.(nodeId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`chief-inline-card chief-work-card tone-${tone}`}
      data-testid="chief-work-card"
      data-work-id={workId ?? undefined}
      data-work-status={statusRaw}
    >
      <div className="chief-card-main">
        <div className="chief-card-top">
          {normalizedStatus ? (
            <WorkStatusMark status={normalizedStatus} size={12} decorative />
          ) : (
            <span className={`chief-card-dot tone-${tone}`} aria-hidden="true" />
          )}
          <span className="chief-card-title">{title}</span>
          <span className={`chief-card-state tone-${tone}`}>{statusLabel}</span>
          {workspace && (
            <span className="chief-card-workspace mono">{workspace}</span>
          )}
        </div>

        {redirectOpen && (
          <div className="chief-card-inline-form">
            <input
              ref={redirectInputRef}
              type="text"
              className="chief-card-inline-input"
              placeholder="输入新的推进方向或补充约束…"
              value={redirectNote}
              disabled={busy || hostOffline}
              onChange={(e) => {
                setRedirectNote(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setRedirectOpen(false);
                  setError(null);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  void handleSubmitRedirect();
                }
              }}
              data-testid="chief-work-redirect-input"
            />
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={busy || hostOffline || !redirectNote.trim()}
              onClick={() => void handleSubmitRedirect()}
              data-testid="chief-work-redirect-submit"
            >
              确认
            </button>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-ghost"
              disabled={busy}
              onClick={() => {
                setRedirectOpen(false);
                setError(null);
              }}
              data-testid="chief-work-redirect-cancel"
            >
              取消
            </button>
          </div>
        )}

        {error && (
          <div className="chief-card-error" role="alert" data-testid="chief-work-error">
            {error}
          </div>
        )}

        <div className="chief-card-actions">
          <button
            type="button"
            className="chief-inline-link-btn"
            disabled={!workId}
            onClick={() => workId && onOpenWork(workId)}
            data-testid="chief-work-open-detail"
          >
            <span>查看详情</span>
            <ArrowUpRight size={12} aria-hidden="true" />
          </button>

          {workId && !isTerminal && (
            <>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={hostOffline || busy}
                onClick={() => void handleApprove()}
                data-testid="chief-work-approve"
              >
                {requiresFrictionForApprove ? "复核并批准" : "批准完成"}
              </button>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={hostOffline || busy}
                onClick={() => {
                  setRedirectOpen((v) => !v);
                  setError(null);
                }}
                data-testid="chief-work-redirect"
              >
                调整方向
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export interface ChiefDelegationCardProps {
  readonly msg: ChiefMessageDto;
  readonly snapshot: DesktopSnapshot;
  readonly nodeId: string;
  readonly hostOffline: boolean;
  readonly activeDelegations?: readonly ChiefDelegationSummaryDto[];
  readonly onOpenSession: (sessionId: string) => void;
  readonly now?: () => number;
}

export function ChiefDelegationCard({
  msg,
  snapshot,
  nodeId,
  hostOffline,
  activeDelegations = [],
  onOpenSession,
  now = Date.now,
}: ChiefDelegationCardProps) {
  const { bridge } = useMetisBridge();
  const [stopping, setStopping] = useState(false);
  const [localCancelled, setLocalCancelled] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const childSessionId =
    typeof msg.meta.childSessionId === "string"
      ? msg.meta.childSessionId.trim()
      : "";

  const liveDelegation = useMemo(
    () =>
      childSessionId
        ? activeDelegations.find((d) => d.childSessionId === childSessionId)
        : undefined,
    [activeDelegations, childSessionId],
  );
  const liveSession = useMemo(
    () =>
      childSessionId
        ? snapshot.sessions.find((s) => s.id === childSessionId)
        : undefined,
    [childSessionId, snapshot.sessions],
  );

  const title =
    liveDelegation?.title ||
    (typeof msg.meta.title === "string" && msg.meta.title.trim()
      ? msg.meta.title.trim()
      : msg.contentMd.split("\n")[0]?.trim() || "委派任务");
  const roleName =
    liveDelegation?.roleName ||
    (typeof msg.meta.roleName === "string" && msg.meta.roleName.trim()
      ? msg.meta.roleName.trim()
      : liveSession?.roleName || "执行角色");
  const workspace =
    liveDelegation?.workspace ||
    (typeof msg.meta.workspace === "string" ? msg.meta.workspace.trim() : "") ||
    liveSession?.project ||
    "";
  const branch =
    (typeof msg.meta.branch === "string" ? msg.meta.branch.trim() : "") ||
    liveSession?.branch ||
    "";

  const persistedStatus =
    typeof msg.meta.status === "string" && msg.meta.status.trim()
      ? msg.meta.status.trim()
      : "running";
  const liveActiveStatus =
    liveDelegation && isDelegationActiveStatus(liveDelegation.status)
      ? liveDelegation.status
      : undefined;
  const statusRaw = localCancelled
    ? "cancelled"
    : liveActiveStatus ??
      (isDelegationTerminalStatus(persistedStatus)
        ? persistedStatus
        : liveDelegation?.status ?? persistedStatus);
  const statusLabel = CHIEF_DELEGATION_STATUS_LABELS[statusRaw] ?? statusRaw;
  const tone = statusToneForString(statusRaw);
  const isRunning = isDelegationActiveStatus(statusRaw);

  const brief =
    localCancelled
      ? "已停止执行"
      : liveDelegation?.summary ||
        (typeof msg.meta.toolBrief === "string" && msg.meta.toolBrief.trim()
          ? msg.meta.toolBrief.trim()
          : typeof msg.meta.summary === "string"
            ? msg.meta.summary.trim()
            : "");

  const metaStartedAtMs =
    typeof msg.meta.startedAtMs === "number" &&
    Number.isFinite(msg.meta.startedAtMs) &&
    msg.meta.startedAtMs > 0
      ? msg.meta.startedAtMs
      : undefined;
  const parsedCreatedAt = Date.parse(msg.createdAt);
  const startedAtMs =
    liveDelegation?.startedAtMs ??
    metaStartedAtMs ??
    (Number.isFinite(parsedCreatedAt) && parsedCreatedAt > 0
      ? parsedCreatedAt
      : undefined);
  const settledMs =
    typeof msg.meta.durationMs === "number" &&
    Number.isFinite(msg.meta.durationMs) &&
    msg.meta.durationMs >= 0
      ? msg.meta.durationMs
      : undefined;

  const elapsedMs = useLiveElapsedMs({
    active: isRunning,
    startedAtMs,
    settledMs,
    cadence: "second",
    now,
  });

  const showTimer = isRunning || (settledMs !== undefined && settledMs > 0);
  const targetLabel =
    workspace && branch ? `${workspace} (${branch})` : workspace || branch;

  const handleStop = async () => {
    if (!childSessionId || !isRunning || hostOffline || stopping) return;
    if (!bridge.cancelChief) {
      setError("当前环境暂不支持停止委派任务");
      return;
    }
    setError(null);
    setStopping(true);
    try {
      const res = await bridge.cancelChief(nodeId, { childSessionId });
      if (!res.ok) {
        setError(res.error ?? "停止委派失败，请稍后重试");
        return;
      }
      setLocalCancelled(true);
    } finally {
      setStopping(false);
    }
  };

  return (
    <div
      className={`chief-inline-card chief-delegation-card tone-${tone}`}
      data-testid="chief-delegation-card"
      data-child-session-id={childSessionId || undefined}
      data-delegation-status={statusRaw}
    >
      <div className="chief-card-main">
        <div className="chief-card-top">
          <span
            className={`chief-card-dot tone-${tone}${isRunning ? " is-pulsing" : ""}`}
            aria-hidden="true"
          />
          <span className="chief-card-title">{title}</span>
          <span className="chief-card-role">{roleName}</span>
          <span className={`chief-card-state tone-${tone}`}>{statusLabel}</span>
          {showTimer && (
            <span
              className="chief-card-timer mono tnum"
              data-testid="chief-delegation-timer"
            >
              {formatElapsed(elapsedMs, { live: isRunning })}
            </span>
          )}
        </div>

        {(targetLabel || brief) && (
          <div className="chief-card-meta">
            {targetLabel && (
              <span className="chief-card-workspace mono">{targetLabel}</span>
            )}
            {targetLabel && brief && <span aria-hidden="true">·</span>}
            {brief && <span className="chief-card-summary">{brief}</span>}
          </div>
        )}

        {error && (
          <div
            className="chief-card-error"
            role="alert"
            data-testid="chief-delegation-error"
          >
            {error}
          </div>
        )}

        <div className="chief-card-actions">
          <button
            type="button"
            className="chief-inline-link-btn"
            disabled={!childSessionId}
            onClick={() => childSessionId && onOpenSession(childSessionId)}
            data-testid="chief-delegation-open"
          >
            <span>查看过程</span>
            <ChevronRight size={12} aria-hidden="true" />
          </button>

          {childSessionId && isRunning && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-danger-ghost"
              disabled={hostOffline || stopping}
              onClick={() => void handleStop()}
              data-testid="chief-delegation-stop"
            >
              <Square size={10} aria-hidden="true" />
              <span>{stopping ? "停止中…" : "停止"}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export interface ChiefApprovalCardProps {
  readonly msg: ChiefMessageDto;
  readonly snapshot: DesktopSnapshot;
  readonly nodeId: string;
  readonly hostOffline: boolean;
  readonly resolvedIds: ReadonlySet<string>;
  readonly resolvedLabels: ReadonlyMap<string, string>;
  readonly seenLivePendingIds: ReadonlySet<string>;
  readonly onMarkSeenLivePending: (id: string) => void;
  readonly onMarkResolved: (id: string, label: string) => void;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onOpenWork: (workId: WorkId) => void;
  readonly onOpenFile?: (
    target: ParsedFileReference,
    options?: OpenFileReferenceOptions,
  ) => void;
  readonly onRequestFriction?: (payload: WorkFrictionPayload) => void;
}

const DECISION_LABEL: Readonly<Record<ApprovalDecision, string>> = {
  allow_once: "已允许一次",
  allow_session: "已本会话允许",
  deny: "已拒绝",
};

export function ChiefApprovalCard({
  msg,
  snapshot,
  nodeId,
  hostOffline,
  resolvedIds,
  resolvedLabels,
  seenLivePendingIds,
  onMarkSeenLivePending,
  onMarkResolved,
  onOpenSession,
  onOpenWork,
  onOpenFile,
  onRequestFriction,
}: ChiefApprovalCardProps) {
  const { bridge } = useMetisBridge();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [highRiskHint, setHighRiskHint] = useState(false);
  const [selectedAnswer, setSelectedAnswer] = useState<string>("");
  const [customAnswer, setCustomAnswer] = useState<string>("");

  const sessionId = pickNonEmptyString(
    msg.meta.sessionId,
    msg.meta.childSessionId,
    msg.meta.backingSessionId,
    msg.backingSessionId,
  );
  const workId =
    typeof msg.meta.workId === "string" && msg.meta.workId.trim()
      ? (msg.meta.workId.trim() as WorkId)
      : null;

  const rawApprovalId =
    typeof msg.meta.approvalId === "string"
      ? msg.meta.approvalId.trim()
      : typeof msg.meta.requestId === "string"
        ? msg.meta.requestId.trim()
        : "";
  const rawQuestionId =
    typeof msg.meta.questionId === "string"
      ? msg.meta.questionId.trim()
      : rawApprovalId;
  const rawPendingId =
    typeof msg.meta.pendingId === "string" ? msg.meta.pendingId.trim() : "";

  const liveApproval = useMemo(
    () => findLiveApproval(snapshot, rawApprovalId, sessionId),
    [rawApprovalId, sessionId, snapshot],
  );
  const liveQuestion = useMemo(
    () => findLiveQuestion(snapshot, rawQuestionId, sessionId),
    [rawQuestionId, sessionId, snapshot],
  );
  const liveConflict = useMemo(
    () => findLiveConflictPending(snapshot, nodeId, workId, rawPendingId),
    [nodeId, rawPendingId, snapshot, workId],
  );
  const { work: liveWork, card: liveWorkCard } = useMemo(
    () => findLiveWork(snapshot, nodeId, workId),
    [nodeId, snapshot, workId],
  );

  const explicitKind =
    pickNonEmptyString(
      msg.meta.cardKind,
      msg.meta.interactionKind,
      msg.meta.alertKind,
    ) ?? "";
  const looksLikeQuestionMeta = Boolean(
    (msg.meta.mode || pickNonEmptyString(msg.meta.questionId)) &&
      !msg.meta.toolName &&
      !msg.meta.command,
  );
  const subtype: "approval" | "question" | "conflict" =
    explicitKind === "conflict" || Boolean(liveConflict)
      ? "conflict"
      : explicitKind === "question" ||
          looksLikeQuestionMeta ||
          Boolean(liveQuestion)
        ? "question"
        : "approval";

  const trackingId =
    subtype === "conflict"
      ? liveConflict?.id ?? (rawPendingId || (workId ? `conflict:${workId}` : msg.id))
      : subtype === "question"
        ? liveQuestion?.id ?? rawQuestionId
        : liveApproval?.id ?? rawApprovalId;

  const hasLiveRecord =
    subtype === "conflict"
      ? Boolean(liveConflict)
      : subtype === "question"
        ? Boolean(liveQuestion)
        : Boolean(liveApproval);

  useEffect(() => {
    if (trackingId && hasLiveRecord) {
      onMarkSeenLivePending(trackingId);
    }
  }, [hasLiveRecord, onMarkSeenLivePending, trackingId]);

  const conflictResolvedByWorkState =
    subtype === "conflict" &&
    Boolean(liveWork) &&
    liveWork!.status !== "blocked";

  const resolvedExternally =
    Boolean(trackingId) &&
    !hasLiveRecord &&
    seenLivePendingIds.has(trackingId);

  const isResolved =
    Boolean(msg.meta.resolved) ||
    (Boolean(trackingId) && resolvedIds.has(trackingId)) ||
    resolvedExternally ||
    conflictResolvedByWorkState;

  const resolvedLabel =
    (trackingId ? resolvedLabels.get(trackingId) : undefined) ??
    (typeof msg.meta.resolutionLabel === "string" &&
    msg.meta.resolutionLabel.trim()
      ? msg.meta.resolutionLabel.trim()
      : subtype === "question"
        ? "已回复"
        : subtype === "conflict"
          ? "已解决"
          : "已处理");

  const title =
    typeof msg.meta.title === "string" && msg.meta.title.trim()
      ? msg.meta.title.trim()
      : subtype === "question"
        ? liveQuestion?.prompt ?? "等待你的回复"
        : subtype === "conflict"
          ? liveConflict?.prompt ?? "存在方案分歧"
          : "等待确认操作";

  const command =
    liveApproval?.command ||
    (typeof msg.meta.command === "string" ? msg.meta.command.trim() : "");
  const effectiveRiskLevel =
    liveApproval?.riskLevel ??
    (typeof msg.meta.riskLevel === "string"
      ? msg.meta.riskLevel
      : typeof msg.meta.risk === "string"
        ? msg.meta.risk
        : undefined);
  const isHighRisk =
    subtype === "approval" &&
    (isHighRiskValue(effectiveRiskLevel) ||
      Boolean(liveApproval?.strict) ||
      msg.meta.strict === true);

  const questionOptions = useMemo<readonly ParsedQuestionOption[]>(() => {
    if (liveQuestion?.options && liveQuestion.options.length > 0) {
      return liveQuestion.options.map((opt, idx) => ({
        key: opt.key || String(idx + 1),
        label: opt.label,
        ...(opt.detail ? { detail: opt.detail } : {}),
      }));
    }
    return parseMetaOptions(msg.meta.options);
  }, [liveQuestion, msg.meta.options]);

  const effectiveSessionId =
    sessionId ?? liveApproval?.sessionId ?? liveQuestion?.sessionId;

  const handleApprovalDecision = async (decision: ApprovalDecision) => {
    if (!trackingId || hostOffline || busyAction || isResolved) return;
    if (isHighRisk && decision === "allow_session") return;
    setError(null);
    setBusyAction(decision);
    try {
      const ok = await bridge.respondApproval(trackingId, decision, undefined, {
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(nodeId ? { nodeId } : {}),
      });
      if (!ok) {
        setError("处理审批失败，可能已被其他窗口处理");
        return;
      }
      setHighRiskHint(false);
      onMarkResolved(trackingId, DECISION_LABEL[decision]);
    } finally {
      setBusyAction(null);
    }
  };

  const handleHighRiskKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (!isHighRisk || isResolved || hostOffline || busyAction) return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && e.shiftKey) {
      const targetEl = e.target as HTMLElement | null;
      const allowedTarget =
        e.target === e.currentTarget ||
        Boolean(
          targetEl &&
            typeof targetEl.closest === "function" &&
            targetEl.closest('[data-testid="chief-approval-allow"]'),
        );
      if (!allowedTarget) return;
      e.preventDefault();
      e.stopPropagation();
      void handleApprovalDecision("allow_once");
    }
  };

  const handleAnswerSubmit = async (answerOverride?: string) => {
    if (!trackingId || hostOffline || busyAction || isResolved) return;
    const answer = (answerOverride ?? (customAnswer.trim() || selectedAnswer)).trim();
    if (!answer) {
      setError("请选择一项或输入回复内容");
      return;
    }
    setError(null);
    setBusyAction("answer");
    try {
      const ok = await bridge.respondQuestion(trackingId, answer, {
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(nodeId ? { nodeId } : {}),
      });
      if (!ok) {
        setError("提交回复失败，可能已被其他窗口处理");
        return;
      }
      onMarkResolved(trackingId, `已回复：${answer}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleConflictAction = (
    resolution: "supersede_peer" | "compost_self" | "keep_both",
  ) => {
    if (!workId || hostOffline || isResolved) return;
    if (!onRequestFriction) {
      setError("请进入事项详情处理方案分歧");
      return;
    }
    const record =
      liveWork ??
      buildFallbackWorkRecord(workId, title, "blocked", "", msg.createdAt);
    const peerWorkId =
      typeof msg.meta.peerWorkId === "string" && msg.meta.peerWorkId.trim()
        ? (msg.meta.peerWorkId.trim() as WorkId)
        : liveConflict?.payload.kind === "compare"
          ? liveConflict.payload.peerWorkId
          : undefined;
    const explicitChecklist = liveConflict?.actions.find(
      (a) => a.style === "primary" || a.requiresConfirmation,
    )?.requiredChecklist;
    onRequestFriction({
      action: "resolve_conflict",
      work: record,
      ...(liveWorkCard ? { card: liveWorkCard } : {}),
      resolution,
      ...(peerWorkId ? { targetWorkId: peerWorkId } : {}),
      ...(explicitChecklist ? { explicitChecklist } : {}),
    });
  };

  const peerWorkTitle =
    (typeof msg.meta.peerWorkTitle === "string" &&
      msg.meta.peerWorkTitle.trim()) ||
    (liveConflict?.payload.kind === "compare"
      ? liveConflict.payload.peerWorkTitle
      : undefined) ||
    "既有方案";
  const conflictReason =
    (typeof msg.meta.conflictReason === "string" &&
      msg.meta.conflictReason.trim()) ||
    (liveConflict?.payload.kind === "compare"
      ? liveConflict.payload.conflictReason
      : undefined);

  const tone = isResolved
    ? "online"
    : subtype === "conflict" || isHighRisk
      ? "danger"
      : "approval";

  return (
    <div
      className={`chief-inline-card chief-approval-card tone-${tone}${isHighRisk && !isResolved ? " is-danger" : ""}${isResolved ? " is-resolved" : ""}`}
      data-testid="chief-approval-card"
      data-card-subtype={subtype}
      data-risk-level={isHighRisk ? "destructive" : effectiveRiskLevel ?? "low"}
      data-resolved={isResolved ? "true" : "false"}
      tabIndex={isHighRisk && !isResolved ? -1 : undefined}
      onKeyDown={handleHighRiskKeyDown}
    >
      <div className="chief-approval-head">
        {subtype === "conflict" ? (
          <GitCompare
            size={13}
            className={`chief-approval-icon tone-${tone}`}
            aria-hidden="true"
          />
        ) : subtype === "question" ? (
          <HelpCircle
            size={13}
            className={`chief-approval-icon tone-${tone}`}
            aria-hidden="true"
          />
        ) : (
          <ShieldAlert
            size={13}
            className={`chief-approval-icon tone-${tone}`}
            aria-hidden="true"
          />
        )}
        <span className="chief-card-title">{title}</span>
        {isHighRisk && !isResolved && (
          <span className="chief-card-risk" data-testid="chief-approval-risk-tag">
            高风险
          </span>
        )}
        {isResolved && (
          <span
            className="chief-card-resolved"
            data-testid="chief-approval-resolved"
          >
            <Check size={11} aria-hidden="true" />
            <span>{resolvedLabel}</span>
          </span>
        )}
      </div>

      {subtype === "approval" && (command || msg.contentMd.trim()) && (
        <div className="chief-approval-body">
          {command ? (
            <code className="chief-approval-cmd mono">{command}</code>
          ) : (
            <MarkdownBody
              content={msg.contentMd}
              compact
              onOpenFile={onOpenFile}
            />
          )}
        </div>
      )}

      {subtype === "conflict" && (
        <div className="chief-approval-body chief-conflict-meta">
          <span>
            当前方案 vs <strong>{peerWorkTitle}</strong>
          </span>
          {conflictReason && <p className="chief-conflict-reason">{conflictReason}</p>}
        </div>
      )}

      {subtype === "question" &&
        (!isResolved ||
          (msg.contentMd.trim().length > 0 &&
            msg.contentMd.trim() !== title)) && (
          <div className="chief-approval-body chief-question-body">
            {msg.contentMd.trim().length > 0 &&
              msg.contentMd.trim() !== title && (
                <div
                  className="chief-question-prompt"
                  data-testid="chief-question-prompt"
                >
                  <MarkdownBody
                    content={msg.contentMd}
                    compact
                    onOpenFile={onOpenFile}
                  />
                </div>
              )}
            {!isResolved && (
              <>
                {questionOptions.length > 0 && (
                  <div
                    className="chief-question-options"
                    role="radiogroup"
                    aria-label="可选项"
                  >
                    {questionOptions.map((opt) => {
                      const selected = selectedAnswer === opt.label;
                      return (
                        <button
                          key={`${opt.key}-${opt.label}`}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          className={`chief-question-opt${selected ? " is-selected" : ""}`}
                          disabled={hostOffline || busyAction !== null}
                          onClick={() => {
                            setSelectedAnswer(opt.label);
                            setCustomAnswer("");
                            setError(null);
                          }}
                          data-testid="chief-question-option"
                        >
                          <span className="chief-question-opt-label">{opt.label}</span>
                          {opt.detail && (
                            <span className="chief-question-opt-detail">{opt.detail}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
                <input
                  type="text"
                  className="chief-card-inline-input"
                  placeholder={
                    questionOptions.length > 0
                      ? "或输入自定义回复…"
                      : "输入回复内容…"
                  }
                  value={customAnswer}
                  disabled={hostOffline || busyAction !== null}
                  onChange={(e) => {
                    setCustomAnswer(e.target.value);
                    if (e.target.value.trim()) setSelectedAnswer("");
                    if (error) setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleAnswerSubmit();
                    }
                  }}
                  data-testid="chief-question-input"
                />
              </>
            )}
          </div>
        )}

      {isHighRisk && !isResolved && (
        <div
          className={`chief-high-risk-hint${highRiskHint ? " is-emphasized" : ""}`}
          data-testid="chief-high-risk-hint"
        >
          <AlertTriangle size={11} aria-hidden="true" />
          <span>高风险操作，须按 Shift+Enter 确认执行（默认偏向拒绝）。</span>
        </div>
      )}

      {error && (
        <div className="chief-card-error" role="alert" data-testid="chief-approval-error">
          {error}
        </div>
      )}

      <div className="chief-approval-actions">
        {!isResolved && subtype === "approval" && trackingId && (
          isHighRisk ? (
            <>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={hostOffline || busyAction !== null}
                onClick={() => void handleApprovalDecision("deny")}
                data-testid="chief-approval-deny"
              >
                拒绝
              </button>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-danger-soft"
                disabled={hostOffline || busyAction !== null}
                onClick={() => {
                  setHighRiskHint(true);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    setHighRiskHint(true);
                  }
                }}
                data-testid="chief-approval-allow"
              >
                确认执行 (Shift+Enter)
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={hostOffline || busyAction !== null}
                onClick={() => void handleApprovalDecision("allow_once")}
                data-testid="chief-approval-allow"
              >
                允许一次
              </button>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={hostOffline || busyAction !== null}
                onClick={() => void handleApprovalDecision("deny")}
                data-testid="chief-approval-deny"
              >
                拒绝
              </button>
            </>
          )
        )}

        {!isResolved && subtype === "question" && trackingId && (
          <button
            type="button"
            className="work-btn work-btn-xs work-btn-primary"
            disabled={
              hostOffline ||
              busyAction !== null ||
              !(customAnswer.trim() || selectedAnswer.trim())
            }
            onClick={() => void handleAnswerSubmit()}
            data-testid="chief-question-submit"
          >
            提交回复
          </button>
        )}

        {!isResolved && subtype === "conflict" && workId && (
          <>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={hostOffline}
              onClick={() => handleConflictAction("supersede_peer")}
              data-testid="chief-conflict-supersede"
            >
              采用当前方案
            </button>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={hostOffline}
              onClick={() => handleConflictAction("compost_self")}
              data-testid="chief-conflict-compost"
            >
              保留原方案
            </button>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-ghost"
              disabled={hostOffline}
              onClick={() => handleConflictAction("keep_both")}
              data-testid="chief-conflict-keep-both"
            >
              保留双方
            </button>
          </>
        )}

        {effectiveSessionId && (
          <button
            type="button"
            className="work-btn work-btn-xs work-btn-ghost"
            onClick={() => onOpenSession(effectiveSessionId)}
            data-testid="chief-approval-open-session"
          >
            查看对话
          </button>
        )}
        {workId && (
          <button
            type="button"
            className="work-btn work-btn-xs work-btn-ghost"
            onClick={() => onOpenWork(workId)}
            data-testid="chief-approval-open-work"
          >
            查看事项
          </button>
        )}
      </div>
    </div>
  );
}
