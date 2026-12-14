import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  GitFork,
  Loader2,
  Trash2,
} from "lucide-react";
import { useRegisterOverlay } from "../keyboard/context";
import "../styles/settings.css";

export interface WorktreeRemoveConfirmModalProps {
  readonly hostId: string;
  readonly hostName: string;
  readonly worktreePath: string;
  readonly repoRoot?: string;
  readonly branch?: string;
  readonly isManaged?: boolean;
  readonly pathExists?: boolean;
  readonly dirtyCount?: number;
  readonly activeIdleSessionCount: number;
  readonly activeIdleAcpSessionCount?: number;
  readonly activeBusySessionCount: number;
  readonly onProbeStatus?: () => void;
  readonly onConfirm: (opts: {
    readonly force: boolean;
    readonly deleteBranch: boolean;
    readonly archiveSessions: boolean;
    readonly allowExternal?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly error?: string;
    readonly code?: string;
    readonly dirtyCount?: number;
  }>;
  readonly onClose: () => void;
  readonly onJumpToBusySession?: () => void;
}

export function WorktreeRemoveConfirmModal({
  hostName,
  worktreePath,
  repoRoot,
  branch,
  isManaged = true,
  pathExists,
  dirtyCount,
  activeIdleSessionCount,
  activeBusySessionCount,
  onProbeStatus,
  onConfirm,
  onClose,
  onJumpToBusySession,
}: WorktreeRemoveConfirmModalProps) {
  useRegisterOverlay(true);

  const managed = isManaged !== false;
  const isBlocked = activeBusySessionCount > 0;
  const trimmedBranch = branch?.trim() ?? "";
  const hasNamedBranch = trimmedBranch.length > 0;
  const displayBranch = hasNamedBranch ? trimmedBranch : "detached HEAD";

  const [escalatedDirty, setEscalatedDirty] = useState(false);
  const [escalatedDirtyCount, setEscalatedDirtyCount] = useState<
    number | undefined
  >(undefined);
  const [externalConfirmed, setExternalConfirmed] = useState(false);
  const [forceConfirmed, setForceConfirmed] = useState(false);
  const [archiveSessions, setArchiveSessions] = useState(true);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const probedPathRef = useRef<string | null>(null);
  const onProbeStatusRef = useRef(onProbeStatus);
  onProbeStatusRef.current = onProbeStatus;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setExternalConfirmed(false);
    setForceConfirmed(false);
    setEscalatedDirty(false);
    setEscalatedDirtyCount(undefined);
    setErrorMsg(null);
    probedPathRef.current = null;
  }, [worktreePath, isManaged]);

  useEffect(() => {
    if (isBlocked || dirtyCount !== undefined || pathExists === false) return;
    if (!onProbeStatusRef.current) return;
    if (probedPathRef.current === worktreePath) return;
    probedPathRef.current = worktreePath;
    onProbeStatusRef.current();
  }, [isBlocked, dirtyCount, pathExists, worktreePath]);

  useEffect(() => {
    cancelBtnRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!submitting) onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, submitting]);

  const effectiveDirtyCount =
    escalatedDirtyCount !== undefined ? escalatedDirtyCount : dirtyCount;
  const isDirty =
    escalatedDirty ||
    (effectiveDirtyCount !== undefined && effectiveDirtyCount > 0);

  const handleConfirm = async () => {
    if (isBlocked || submitting) return;
    if (!managed && !externalConfirmed) return;
    if (isDirty && !forceConfirmed) return;

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onConfirm({
        force: isDirty,
        deleteBranch: hasNamedBranch ? deleteBranch : false,
        archiveSessions: activeIdleSessionCount > 0 ? archiveSessions : false,
        allowExternal: !managed,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        if (res.code === "DIRTY_WORKTREE" && !isDirty) {
          const nextDirty =
            typeof res.dirtyCount === "number" && res.dirtyCount > 0
              ? res.dirtyCount
              : undefined;
          setEscalatedDirty(true);
          setEscalatedDirtyCount(nextDirty);
          setForceConfirmed(false);
          setErrorMsg(
            nextDirty !== undefined
              ? `检测到 ${nextDirty} 项未提交改动，请勾选下方强制${managed ? "清理" : "移除"}后再次确认`
              : `检测到未提交改动，请勾选下方强制${managed ? "清理" : "移除"}后再次确认`,
          );
          return;
        }
        setErrorMsg(
          res.error?.trim() ||
            (managed
              ? "清理 Worktree 失败，请稍后重试"
              : "移除外部 Worktree 失败，请稍后重试"),
        );
        return;
      }
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message.trim() : "";
      setErrorMsg(
        msg ||
          (managed
            ? "清理 Worktree 失败，请稍后重试"
            : "移除外部 Worktree 失败，请稍后重试"),
      );
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const dirtyCountText =
    effectiveDirtyCount && effectiveDirtyCount > 0
      ? `${effectiveDirtyCount} 项`
      : "";

  const modalContent = (
    <div
      className="modal-backdrop wt-remove-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wt-remove-confirm-title"
      data-testid="worktree-remove-confirm-modal"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="modal-panel wt-remove-modal"
        onClick={(e) => e.stopPropagation()}
      >
        {isBlocked ? (
          <>
            <div className="wt-remove-head">
              <span
                className="wt-remove-icon is-warn"
                aria-hidden="true"
              >
                <AlertCircle size={16} />
              </span>
              <div className="wt-remove-titles">
                <h3 id="wt-remove-confirm-title">
                  {managed ? "暂无法清理托管 Worktree" : "暂无法移除外部 Worktree"}
                </h3>
                <p className="wt-remove-sub">
                  该 Worktree 下仍有 {activeBusySessionCount}{" "}
                  条正在运行或待处理的会话，请先停止后再{managed ? "清理" : "移除"}。
                </p>
              </div>
            </div>

            <div className="wt-remove-card">
              <div className="wt-remove-card-row">
                <span className="wt-remove-branch mono" title={displayBranch}>
                  <GitFork size={11} className="wt-remove-branch-icon" />
                  <span className="wt-remove-branch-text">{displayBranch}</span>
                </span>
                <span className="wt-remove-card-tags">
                  {hostName && (
                    <span className="wt-remove-host-badge" title={hostName}>
                      {hostName}
                    </span>
                  )}
                </span>
              </div>
              <div
                className="wt-remove-path mono"
                data-selectable="true"
                title={repoRoot ? `所属仓库：${repoRoot}` : worktreePath}
              >
                {worktreePath}
              </div>
            </div>

            <div className="wt-remove-actions">
              <button
                ref={cancelBtnRef}
                type="button"
                className="btn-secondary"
                autoFocus
                onClick={onClose}
                data-testid="wt-remove-dismiss-btn"
              >
                知道了
              </button>
              {onJumpToBusySession && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => {
                    onClose();
                    onJumpToBusySession();
                  }}
                  data-testid="wt-remove-jump-busy-btn"
                >
                  <span>前往运行中会话</span>
                  <ArrowUpRight size={13} />
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="wt-remove-head">
              <span
                className={`wt-remove-icon ${isDirty || !managed ? "is-warn" : "is-danger"}`}
                aria-hidden="true"
              >
                {isDirty || !managed ? (
                  <AlertTriangle size={16} />
                ) : (
                  <Trash2 size={15} />
                )}
              </span>
              <div className="wt-remove-titles">
                <h3 id="wt-remove-confirm-title">
                  {managed ? "清理托管 Worktree？" : "移除外部 Worktree？"}
                </h3>
                <p className="wt-remove-sub">
                  {managed
                    ? "将从磁盘移除该隔离目录，主仓库代码与提交记录不受影响。"
                    : "将对该外部目录执行 git worktree remove，主仓库代码与提交记录不受影响。"}
                </p>
              </div>
            </div>

            <div className="wt-remove-card">
              <div className="wt-remove-card-row">
                <span className="wt-remove-branch mono" title={displayBranch}>
                  <GitFork size={11} className="wt-remove-branch-icon" />
                  <span className="wt-remove-branch-text">{displayBranch}</span>
                </span>
                <span className="wt-remove-card-tags">
                  {!managed && (
                    <span
                      className="wt-remove-status is-external"
                      data-testid="wt-remove-external-badge"
                    >
                      外部
                    </span>
                  )}
                  {hostName && (
                    <span className="wt-remove-host-badge" title={hostName}>
                      {hostName}
                    </span>
                  )}
                  {isDirty ? (
                    <span
                      className="wt-remove-status is-dirty tnum"
                      data-testid="wt-remove-dirty-badge"
                    >
                      {dirtyCountText
                        ? `有 ${dirtyCountText}未提交改动`
                        : "存在未提交改动"}
                    </span>
                  ) : effectiveDirtyCount === 0 ? (
                    <span className="wt-remove-status is-clean">干净</span>
                  ) : null}
                </span>
              </div>
              <div
                className="wt-remove-path mono"
                data-selectable="true"
                title={repoRoot ? `所属仓库：${repoRoot}` : worktreePath}
              >
                {worktreePath}
              </div>
            </div>

            {!managed && (
              <div
                className="wt-remove-external-box"
                role="alert"
                data-testid="wt-remove-external-guard"
              >
                <div className="wt-remove-external-head">
                  <AlertTriangle
                    size={13}
                    className="wt-remove-dirty-icon"
                    aria-hidden="true"
                  />
                  <div className="wt-remove-external-copy">
                    <div className="wt-remove-external-title">
                      外部 Worktree（非 Metis 托管）
                    </div>
                    <p className="wt-remove-external-desc">
                      该目录位于{" "}
                      <code className="wt-remove-inline-code mono">
                        ~/.metis/worktrees/
                      </code>{" "}
                      之外（可能通过{" "}
                      <code className="wt-remove-inline-code mono">
                        git worktree add
                      </code>{" "}
                      或其他工具手动创建）。确认后将直接对该磁盘路径执行{" "}
                      <code className="wt-remove-inline-code mono">
                        git worktree remove
                      </code>
                      。
                    </p>
                  </div>
                </div>
                <label className="wt-remove-check-row is-force">
                  <input
                    type="checkbox"
                    checked={externalConfirmed}
                    disabled={submitting}
                    onChange={(e) => setExternalConfirmed(e.target.checked)}
                    data-testid="wt-remove-external-checkbox"
                  />
                  <span>我确认删除此外部 Worktree 目录</span>
                </label>
              </div>
            )}

            {isDirty && (
              <div
                className="wt-remove-dirty-box"
                role="alert"
                data-testid="wt-remove-dirty-guard"
              >
                <div className="wt-remove-dirty-head">
                  <AlertTriangle
                    size={13}
                    className="wt-remove-dirty-icon"
                    aria-hidden="true"
                  />
                  <span>
                    {dirtyCountText
                      ? `检测到 ${dirtyCountText}未提交改动，强制清理将永久丢弃这些未提交文件。`
                      : "检测到未提交改动，强制清理将永久丢弃这些未提交文件。"}
                  </span>
                </div>
                <label className="wt-remove-check-row is-force">
                  <input
                    type="checkbox"
                    checked={forceConfirmed}
                    disabled={submitting}
                    onChange={(e) => {
                      setForceConfirmed(e.target.checked);
                      if (e.target.checked && escalatedDirty) {
                        setErrorMsg(null);
                      }
                    }}
                    data-testid="wt-remove-force-checkbox"
                  />
                  <span>
                    {dirtyCountText
                      ? `我确认丢弃这 ${dirtyCountText}未提交改动并强制移除`
                      : "我确认丢弃未提交改动并强制移除"}
                  </span>
                </label>
              </div>
            )}

            {(activeIdleSessionCount > 0 || hasNamedBranch) && (
              <div className="wt-remove-options">
                {activeIdleSessionCount > 0 && (
                  <label className="wt-remove-option">
                    <input
                      type="checkbox"
                      checked={archiveSessions}
                      disabled={submitting}
                      onChange={(e) => setArchiveSessions(e.target.checked)}
                      data-testid="wt-remove-archive-checkbox"
                    />
                    <span className="wt-remove-option-copy">
                      <span className="wt-remove-option-title">
                        同时归档此 Worktree 下的 {activeIdleSessionCount}{" "}
                        条空闲会话
                      </span>
                      <span className="wt-remove-option-hint">
                        目录清理后避免残留失效入口，对话记录仍保留在「已归档」中可随时回看
                      </span>
                    </span>
                  </label>
                )}

                {hasNamedBranch && (
                  <label className="wt-remove-option">
                    <input
                      type="checkbox"
                      checked={deleteBranch}
                      disabled={submitting}
                      onChange={(e) => setDeleteBranch(e.target.checked)}
                      data-testid="wt-remove-delete-branch-checkbox"
                    />
                    <span className="wt-remove-option-copy">
                      <span className="wt-remove-option-title">
                        同时尝试删除本地分支{" "}
                        <code className="wt-remove-inline-code mono">
                          {trimmedBranch}
                        </code>
                      </span>
                      <span className="wt-remove-option-hint">
                        仅分支已合并或勾选强制清理时生效，默认保留本地分支
                      </span>
                    </span>
                  </label>
                )}
              </div>
            )}

            {errorMsg && (
              <div
                className="wt-remove-error"
                role="alert"
                data-testid="wt-remove-error"
              >
                <AlertCircle
                  size={13}
                  className="wt-remove-error-icon"
                  aria-hidden="true"
                />
                <span>{errorMsg}</span>
              </div>
            )}

            <div className="wt-remove-actions">
              <button
                ref={cancelBtnRef}
                type="button"
                className="btn-secondary"
                autoFocus
                disabled={submitting}
                onClick={onClose}
                data-testid="wt-remove-cancel-btn"
              >
                取消
              </button>
              <button
                type="button"
                className="btn-danger"
                disabled={
                  submitting ||
                  (!managed && !externalConfirmed) ||
                  (isDirty && !forceConfirmed)
                }
                onClick={() => void handleConfirm()}
                data-testid="wt-remove-confirm-btn"
              >
                {submitting && <Loader2 size={13} className="spin-icon" />}
                <span>
                  {submitting
                    ? managed
                      ? "清理中…"
                      : "移除中…"
                    : isDirty
                      ? managed
                        ? "强制清理 Worktree"
                        : "强制移除外部 Worktree"
                      : managed
                        ? "清理 Worktree"
                        : "移除外部 Worktree"}
                </span>
              </button>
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
