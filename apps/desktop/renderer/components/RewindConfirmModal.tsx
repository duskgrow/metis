import { useEffect } from "react";
import { AlertTriangle, GitFork, Info } from "lucide-react";
import { useRegisterOverlay } from "../keyboard/context";

export interface RewindConfirmModalProps {
  sessionTitle: string;
  removedTurnCount: number;
  firstRemovedSnippet?: string;
  rewindsFiles: boolean;
  canFork: boolean;
  submitting?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirmRewind: () => void;
  onForkInstead?: () => void;
}

export function RewindConfirmModal({
  sessionTitle,
  removedTurnCount,
  firstRemovedSnippet,
  rewindsFiles,
  canFork,
  submitting = false,
  error = null,
  onCancel,
  onConfirmRewind,
  onForkInstead,
}: RewindConfirmModalProps) {
  useRegisterOverlay(true);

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

  const turnSummary =
    removedTurnCount > 0
      ? `将永久移除后续 ${removedTurnCount} 轮对话，且无法撤销。`
      : "将重置该检查点之后的会话上下文，且无法撤销。";

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rewind-confirm-title"
      data-testid="rewind-confirm-modal"
      onClick={() => {
        if (!submitting) onCancel();
      }}
    >
      <div
        className="modal-panel archive-confirm-panel rewind-confirm-panel"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="archive-confirm-head">
          <span
            className={`archive-confirm-icon ${
              rewindsFiles ? "rewind-icon-danger" : "rewind-icon-warn"
            }`}
            aria-hidden="true"
          >
            <AlertTriangle size={16} />
          </span>
          <div className="archive-confirm-titles">
            <h3 id="rewind-confirm-title">确认回退到此处？</h3>
            <p className="archive-confirm-sub">{turnSummary}</p>
          </div>
        </div>

        <div className="archive-confirm-target">
          <div className="archive-confirm-name">{sessionTitle}</div>
          {firstRemovedSnippet && (
            <div
              className="rewind-removed-snippet"
              data-testid="rewind-removed-snippet"
            >
              <span className="rewind-removed-label">首条将被移除：</span>
              <span className="rewind-removed-text">{firstRemovedSnippet}</span>
            </div>
          )}
        </div>

        {rewindsFiles ? (
          <div
            className="rewind-boundary-callout is-danger"
            role="note"
            data-testid="rewind-files-warning"
          >
            <AlertTriangle size={14} aria-hidden="true" />
            <div>
              <div className="rewind-boundary-title">同时回滚工作区文件改动</div>
              <div className="rewind-boundary-desc">
                引擎会将该检查点之后对工作区文件所做的修改一并回滚。
              </div>
            </div>
          </div>
        ) : (
          <div
            className="rewind-boundary-callout is-info"
            role="note"
            data-testid="rewind-files-note"
          >
            <Info size={14} aria-hidden="true" />
            <div>
              <div className="rewind-boundary-title">
                仅回退对话上下文，不会自动撤销已修改的磁盘文件
              </div>
            </div>
          </div>
        )}

        {error && (
          <div
            className="rewind-confirm-error"
            role="alert"
            data-testid="rewind-confirm-error"
          >
            {error}
          </div>
        )}

        <div className="rewind-confirm-actions">
          {canFork && onForkInstead ? (
            <button
              type="button"
              className="btn-secondary rewind-fork-alt-btn"
              data-testid="rewind-fork-instead-btn"
              disabled={submitting}
              onClick={onForkInstead}
            >
              <GitFork size={12} aria-hidden="true" />
              <span>改为无损分叉</span>
            </button>
          ) : (
            <span />
          )}
          <div className="rewind-confirm-primary-group">
            <button
              type="button"
              className="btn-secondary"
              autoFocus
              data-testid="rewind-confirm-cancel"
              disabled={submitting}
              onClick={onCancel}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-danger"
              data-testid="rewind-confirm-submit"
              disabled={submitting}
              onClick={onConfirmRewind}
            >
              {submitting ? "回退中…" : "确认回退"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
