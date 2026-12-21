import { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, ShieldAlert, X } from "lucide-react";
import type {
  WorkActionType,
  WorkConflictResolution,
  WorkGlassBoxCardDto,
  WorkId,
  WorkRecordDto,
  WorkStatus,
} from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import { buildFrictionChecklist } from "./work-view-utils";

export interface WorkFrictionPayload {
  readonly action: WorkActionType;
  readonly work: WorkRecordDto;
  readonly card?: WorkGlassBoxCardDto;
  readonly toStatus?: WorkStatus;
  readonly resolution?: WorkConflictResolution;
  readonly targetWorkId?: WorkId;
  readonly reason?: string;
  readonly explicitChecklist?: readonly string[];
  readonly candidateTargets?: readonly WorkRecordDto[];
}

export interface WorkFrictionConfirmResult {
  readonly checkedItems: readonly string[];
  readonly reason: string;
  readonly cascade?: boolean;
  readonly targetWorkId?: WorkId;
  readonly resolution?: WorkConflictResolution;
}

interface WorkFrictionConfirmProps {
  request: WorkFrictionPayload;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: (result: WorkFrictionConfirmResult) => void;
}

const ACTION_TITLE: Readonly<Partial<Record<WorkActionType, string>>> = {
  approve: "高危/不可逆决策确认",
  compost: "堆肥终止工作项",
  supersede: "标记为已替代 (Supersede)",
  resolve_conflict: "裁决冲突并解除冻结",
};

const RESOLUTION_LABEL: Readonly<Record<WorkConflictResolution, string>> = {
  compost_self: "留旧（将当前项堆肥）",
  supersede_peer: "留新（以当前项替代对端）",
  keep_both: "折中合并（移除互斥边、保留双方）",
};

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  );
  return candidates.filter((el) => {
    if (el.hasAttribute("disabled")) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (typeof el.tabIndex === "number" && el.tabIndex < 0) return false;
    if (
      typeof window !== "undefined" &&
      typeof window.getComputedStyle === "function"
    ) {
      const style = window.getComputedStyle(el);
      if (style && (style.display === "none" || style.visibility === "hidden")) {
        return false;
      }
    }
    return true;
  });
}

export function WorkFrictionConfirm({
  request,
  busy = false,
  error = null,
  onCancel,
  onConfirm,
}: WorkFrictionConfirmProps) {
  useRegisterOverlay(true);

  const titleId = useId();
  const modalRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const checklist = buildFrictionChecklist(
    request.action,
    request.card,
    request.explicitChecklist,
  );
  const [checkedMap, setCheckedMap] = useState<Record<string, boolean>>({});
  const [reason, setReason] = useState(request.reason ?? "");
  const [cascade, setCascade] = useState(false);
  const [targetWorkId, setTargetWorkId] = useState<string>(
    request.targetWorkId ?? request.candidateTargets?.[0]?.id ?? "",
  );
  const [resolution, setResolution] = useState<WorkConflictResolution>(
    request.resolution ?? "supersede_peer",
  );

  // Default focus strictly on Cancel button (prevent accidental Enter confirm)
  useEffect(() => {
    cancelBtnRef.current?.focus();
  }, []);

  // IME-safe Esc guard (blocked while busy) + Tab/Shift+Tab focus trap
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) {
          onCancel();
        }
        return;
      }
      if (e.key === "Tab") {
        const container = modalRef.current;
        if (!container) return;
        const focusables = getFocusableElements(container);
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active =
          typeof document !== "undefined"
            ? (document.activeElement as HTMLElement | null)
            : null;
        const activeInside = Boolean(active && container.contains(active));

        if (e.shiftKey) {
          if (!activeInside || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!activeInside || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [busy, onCancel]);

  const checkedItems = checklist.filter((item) => checkedMap[item] === true);
  const allChecked = checkedItems.length === checklist.length;
  const needsTarget = request.action === "supersede";
  const canConfirm =
    !busy && allChecked && (!needsTarget || targetWorkId.trim().length > 0);

  const toggleItem = (item: string) => {
    setCheckedMap((prev) => ({ ...prev, [item]: !prev[item] }));
  };

  const handleConfirm = () => {
    if (!canConfirm) return;
    onConfirm({
      checkedItems,
      reason: reason.trim(),
      ...(request.action === "compost" ? { cascade } : {}),
      ...(needsTarget ? { targetWorkId: targetWorkId as WorkId } : {}),
      ...(request.action === "resolve_conflict" ? { resolution } : {}),
    });
  };

  return (
    <div
      className="work-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={modalRef}
        className="work-friction-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="work-friction-confirm"
      >
        <div className="work-modal-header">
          <div className="work-modal-title-row">
            <ShieldAlert size={16} className="work-friction-icon" />
            <h3 id={titleId} className="work-modal-title">
              {ACTION_TITLE[request.action] ?? "确认高风险操作"}
            </h3>
          </div>
          <button
            type="button"
            className="work-icon-btn"
            onClick={() => {
              if (!busy) onCancel();
            }}
            disabled={busy}
            aria-label="关闭确认弹窗"
            title="关闭 (Esc)"
          >
            <X size={14} />
          </button>
        </div>

        <div className="work-modal-body">
          <div className="work-friction-target">
            <span className="work-friction-target-title">{request.work.title}</span>
            <span className="work-friction-target-id mono">{request.work.id}</span>
          </div>

          {request.card && !request.card.l1.reversible && (
            <div className="work-friction-warning">
              <AlertTriangle size={13} />
              <span>该操作标记为不可逆或会影响外部契约，请逐条核验以下清单。</span>
            </div>
          )}

          {request.action === "resolve_conflict" && (
            <div className="work-form-field">
              <label className="work-form-label" htmlFor="work-conflict-res">
                冲突裁决方式
              </label>
              <div
                id="work-conflict-res"
                className="work-radio-group"
                role="radiogroup"
                aria-label="冲突裁决方式"
              >
                {(
                  ["supersede_peer", "compost_self", "keep_both"] as const
                ).map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    role="radio"
                    aria-checked={resolution === opt}
                    className={`work-choice-btn ${resolution === opt ? "active" : ""}`}
                    onClick={() => setResolution(opt)}
                  >
                    {RESOLUTION_LABEL[opt]}
                  </button>
                ))}
              </div>
            </div>
          )}

          {needsTarget && (
            <div className="work-form-field">
              <label className="work-form-label" htmlFor="work-supersede-target">
                选择替代后的新 Work
              </label>
              <select
                id="work-supersede-target"
                className="work-select-input"
                value={targetWorkId}
                onChange={(e) => setTargetWorkId(e.target.value)}
              >
                {(request.candidateTargets ?? []).length === 0 ? (
                  <option value="">暂无可选替代项（请先创建新 Work）</option>
                ) : (
                  (request.candidateTargets ?? []).map((cand) => (
                    <option key={cand.id} value={cand.id}>
                      {cand.title} ({cand.id})
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          <div className="work-friction-checklist">
            <div className="work-form-label">
              必选核验清单 ({checkedItems.length}/{checklist.length})
            </div>
            {checklist.map((item, idx) => {
              const checked = checkedMap[item] === true;
              return (
                <label
                  key={item}
                  className={`work-check-row ${checked ? "checked" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleItem(item)}
                    data-testid={`work-friction-checkbox-${idx}`}
                  />
                  <span>{item}</span>
                </label>
              );
            })}
          </div>

          {request.action === "compost" && (
            <label className="work-check-row subtle">
              <input
                type="checkbox"
                checked={cascade}
                onChange={(e) => setCascade(e.target.checked)}
              />
              <span>同时级联堆肥所有未完成的子工作项</span>
            </label>
          )}

          <div className="work-form-field">
            <label className="work-form-label" htmlFor="work-friction-reason">
              决策理由 / 教训备注（可选，写入不可变事件账本）
            </label>
            <input
              id="work-friction-reason"
              type="text"
              className="work-text-input"
              placeholder="例如：旧方案已由新架构替代，核心教训已归档"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>

          {error && <div className="work-inline-error">{error}</div>}
        </div>

        <div className="work-modal-footer">
          <button
            ref={cancelBtnRef}
            type="button"
            className="work-btn work-btn-secondary"
            onClick={() => {
              if (!busy) onCancel();
            }}
            disabled={busy}
            data-testid="work-friction-cancel"
          >
            取消
          </button>
          <button
            type="button"
            className="work-btn work-btn-danger"
            onClick={handleConfirm}
            disabled={!canConfirm}
            data-testid="work-friction-submit"
          >
            {busy ? "执行中…" : "确认执行"}
          </button>
        </div>
      </div>
    </div>
  );
}
