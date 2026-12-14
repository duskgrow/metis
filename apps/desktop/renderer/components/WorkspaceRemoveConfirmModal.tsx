import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ArrowUpRight, FolderMinus } from "lucide-react";
import { sameWorkspacePath } from "../bridge/path-utils";
import type { HostNode, SessionItem, WorkspaceEntry } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";

export interface WorkspaceSessionStats {
  readonly busySessions: readonly SessionItem[];
  readonly activeIdleSessions: readonly SessionItem[];
  readonly archivedCount: number;
  readonly activeCount: number;
  readonly totalCount: number;
  readonly hasDraft: boolean;
}

export function isBusySessionStatus(status: SessionItem["status"]): boolean {
  return status === "running" || status === "approval" || status === "question";
}

export function matchesWorkspaceSession(
  session: SessionItem,
  hostId: string,
  target: {
    readonly workspaceId?: string;
    readonly cwd?: string;
    readonly project?: string;
  },
): boolean {
  if (session.hostId !== hostId) return false;
  if (
    session.workspaceId &&
    target.workspaceId &&
    session.workspaceId === target.workspaceId
  ) {
    return true;
  }
  if (target.cwd) {
    if (session.cwd && sameWorkspacePath(session.cwd, target.cwd)) {
      return true;
    }
    if (
      session.isWorktree &&
      sameWorkspacePath(session.mainRepoRoot ?? session.repoRoot, target.cwd)
    ) {
      return true;
    }
    if (session.cwd) return false;
  }
  if (
    !session.workspaceId &&
    !session.isWorktree &&
    target.project &&
    session.project === target.project
  ) {
    return true;
  }
  return false;
}

export function computeWorkspaceSessionStats(
  sessions: readonly SessionItem[],
  draftSession: SessionItem | null,
  hostId: string,
  target: {
    readonly workspaceId?: string;
    readonly cwd?: string;
    readonly project?: string;
  },
): WorkspaceSessionStats {
  const busySessions: SessionItem[] = [];
  const activeIdleSessions: SessionItem[] = [];
  let archivedCount = 0;

  for (const s of sessions) {
    if (s.isDraft) continue;
    if (!matchesWorkspaceSession(s, hostId, target)) continue;
    if (s.archived) {
      archivedCount += 1;
    } else if (isBusySessionStatus(s.status)) {
      busySessions.push(s);
    } else {
      activeIdleSessions.push(s);
    }
  }

  const hasDraft = Boolean(
    draftSession && matchesWorkspaceSession(draftSession, hostId, target),
  );

  return {
    busySessions,
    activeIdleSessions,
    archivedCount,
    activeCount: busySessions.length + activeIdleSessions.length,
    totalCount: busySessions.length + activeIdleSessions.length + archivedCount,
    hasDraft,
  };
}

export function resolveHostWorkspaceEntry(
  host: HostNode | undefined,
  hint: {
    readonly workspaceId?: string;
    readonly cwd?: string;
    readonly project?: string;
  },
): WorkspaceEntry | undefined {
  const entries = host?.workspaceEntries?.filter(
    (e) => e.isManagedWorktree !== true,
  );
  if (!entries || entries.length === 0) return undefined;
  if (hint.workspaceId) {
    const byId = entries.find((e) => e.id === hint.workspaceId);
    if (byId) return byId;
  }
  if (hint.cwd) {
    const byCwd = entries.find((e) => sameWorkspacePath(e.cwd, hint.cwd));
    if (byCwd) return byCwd;
  }
  if (hint.project) {
    const byProj = entries.find((e) => e.project === hint.project);
    if (byProj) return byProj;
  }
  return undefined;
}

export type WorkspaceRemoveModalState =
  | {
      readonly kind: "confirm";
      readonly hostId: string;
      readonly hostName: string;
      readonly workspaceId: string;
      readonly project: string;
      readonly cwd?: string;
      readonly activeIdleCount: number;
    }
  | {
      readonly kind: "blocked";
      readonly hostId: string;
      readonly hostName: string;
      readonly project: string;
      readonly cwd?: string;
      readonly busyCount: number;
      readonly firstBusySession?: SessionItem;
    };

interface WorkspaceRemoveConfirmModalProps {
  modal: WorkspaceRemoveModalState;
  onCancel: () => void;
  onConfirm?: (
    target: Extract<WorkspaceRemoveModalState, { kind: "confirm" }>,
  ) => Promise<void> | void;
  onJumpToSession?: (session: SessionItem) => void;
}

function busyStatusLabel(status: SessionItem["status"]): string {
  if (status === "approval") return "待审批";
  if (status === "question") return "待提问";
  return "运行中";
}

export function WorkspaceRemoveConfirmModal({
  modal,
  onCancel,
  onConfirm,
  onJumpToSession,
}: WorkspaceRemoveConfirmModalProps) {
  useRegisterOverlay(true);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!submitting) onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel, submitting]);

  const handleConfirm = async () => {
    if (modal.kind !== "confirm" || !onConfirm || submitting) return;
    setSubmitting(true);
    try {
      await onConfirm(modal);
    } finally {
      setSubmitting(false);
    }
  };

  const modalContent = (
    <div
      className="modal-backdrop ws-remove-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ws-remove-confirm-title"
      data-testid="workspace-remove-confirm-modal"
      onClick={() => {
        if (!submitting) onCancel();
      }}
    >
      <div
        className="modal-panel archive-confirm-panel ws-remove-panel"
        onClick={(e) => e.stopPropagation()}
      >
        {modal.kind === "confirm" ? (
          <>
            <div className="archive-confirm-head">
              <span
                className="archive-confirm-icon ws-remove-icon-neutral"
                aria-hidden="true"
              >
                <FolderMinus size={16} />
              </span>
              <div className="archive-confirm-titles">
                <h3 id="ws-remove-confirm-title">
                  从列表移除「{modal.project}」？
                </h3>
                <p className="archive-confirm-sub">
                  仅取消 Metis 注册记录，不会删除硬盘上的任何代码或文件。
                </p>
              </div>
            </div>

            <div className="archive-confirm-target">
              <div className="archive-confirm-name">
                {modal.hostName} / {modal.project}
              </div>
              {modal.cwd && (
                <div className="archive-confirm-meta mono" title={modal.cwd}>
                  {modal.cwd}
                </div>
              )}
            </div>

            <p className="archive-confirm-note">
              该工作区下有 {modal.activeIdleCount} 条空闲活跃会话，移除时将一并归档（随时可在已归档区恢复）。
            </p>

            <div className="archive-confirm-actions">
              <button
                type="button"
                className="btn-secondary"
                autoFocus
                disabled={submitting}
                onClick={onCancel}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={submitting}
                onClick={() => void handleConfirm()}
              >
                {submitting
                  ? "正在移除…"
                  : `移除并归档 ${modal.activeIdleCount} 条会话`}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="archive-confirm-head">
              <span
                className="archive-confirm-icon ws-remove-icon-warn"
                aria-hidden="true"
              >
                <AlertCircle size={16} />
              </span>
              <div className="archive-confirm-titles">
                <h3 id="ws-remove-confirm-title">
                  暂无法从列表移除「{modal.project}」
                </h3>
                <p className="archive-confirm-sub">
                  仍有 {modal.busyCount} 条会话正在运行或等待处理，请先停止后再移除。
                </p>
              </div>
            </div>

            {modal.firstBusySession && (
              <div className="archive-confirm-target">
                <div className="archive-confirm-name">
                  {modal.firstBusySession.title}
                </div>
                <div className="archive-confirm-meta mono">
                  {modal.hostName} · {modal.project} ·{" "}
                  {busyStatusLabel(modal.firstBusySession.status)}
                </div>
              </div>
            )}

            <p className="archive-confirm-note">
              从列表移除仅取消 Metis 注册记录，不会删除硬盘上的任何代码或文件。
            </p>

            <div className="archive-confirm-actions">
              <button
                type="button"
                className="btn-secondary"
                autoFocus
                onClick={onCancel}
              >
                知道了
              </button>
              {modal.firstBusySession && onJumpToSession && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => {
                    const target = modal.firstBusySession;
                    onCancel();
                    if (target) onJumpToSession(target);
                  }}
                >
                  <span>前往运行中会话</span>
                  <ArrowUpRight size={13} />
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
