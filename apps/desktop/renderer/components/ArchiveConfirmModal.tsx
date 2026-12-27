import { useEffect } from "react";
import { AlertTriangle } from "lucide-react";
import type { SessionItem } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";

interface ArchiveConfirmModalProps {
  session: SessionItem;
  busySubagentCount?: number;
  onCancel: () => void;
  onConfirm: (session: SessionItem) => void;
}

function statusSentence(
  status: SessionItem["status"],
  busySubagentCount = 0,
): string {
  if (status === "approval") return "当前会话有待审批操作";
  if (status === "question") return "当前会话正在等待输入";
  if (status === "running") {
    return busySubagentCount > 0
      ? `当前会话及其 ${busySubagentCount} 个子代理正在运行`
      : "当前会话正在运行";
  }
  if (busySubagentCount > 0) {
    return `当前会话下仍有 ${busySubagentCount} 个子代理正在运行`;
  }
  return "当前会话正在运行";
}

export function ArchiveConfirmModal({
  session,
  busySubagentCount = 0,
  onCancel,
  onConfirm,
}: ArchiveConfirmModalProps) {
  useRegisterOverlay(true);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel]);

  const metaBase = [session.hostName, session.project]
    .filter(Boolean)
    .join(" · ");
  const metaText = session.branch
    ? metaBase
      ? `${metaBase} (${session.branch})`
      : session.branch
    : metaBase;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="archive-confirm-title"
      data-testid="archive-confirm-modal"
      onClick={onCancel}
    >
      <div
        className="modal-panel archive-confirm-panel"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="archive-confirm-head">
          <span className="archive-confirm-icon" aria-hidden="true">
            <AlertTriangle size={16} />
          </span>
          <div className="archive-confirm-titles">
            <h3 id="archive-confirm-title">停止并删除对话？</h3>
            <p className="archive-confirm-sub">
              {statusSentence(session.status, busySubagentCount)}。
            </p>
          </div>
        </div>

        <div className="archive-confirm-target">
          <div className="archive-confirm-name">{session.title}</div>
          <div className="archive-confirm-meta mono">{metaText}</div>
        </div>

        <p className="archive-confirm-note">
          {busySubagentCount > 0
            ? "删除将先中断当前对话及其子代理任务，并在 5 秒撤销窗口期满后彻底清理记录。"
            : "删除将先中断当前任务，并在 5 秒撤销窗口期满后彻底清理记录。"}
        </p>

        <div className="archive-confirm-actions">
          <button
            type="button"
            className="btn-secondary"
            autoFocus
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="btn-danger"
            onClick={() => onConfirm(session)}
          >
            停止并删除
          </button>
        </div>
      </div>
    </div>
  );
}

export const DeleteConfirmModal = ArchiveConfirmModal;
