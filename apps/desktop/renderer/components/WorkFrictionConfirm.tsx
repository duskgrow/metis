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
import { MetisCheckbox, MetisSelect } from "./primitives/index";
import { buildFrictionChecklist } from "./work-view-utils";

export interface WorkFrictionPayload {
  readonly action: WorkActionType;
  readonly work: WorkRecordDto;
  readonly batchWorks?: readonly WorkRecordDto[];
  readonly card?: WorkGlassBoxCardDto;
  readonly toStatus?: WorkStatus;
  readonly resolution?: WorkConflictResolution;
  readonly targetWorkId?: WorkId;
  readonly reason?: string;
  readonly note?: string;
  readonly explicitChecklist?: readonly string[];
  readonly candidateTargets?: readonly WorkRecordDto[];
  readonly commitInPlace?: boolean;
  readonly commitPaths?: readonly string[];
  readonly commitMessage?: string;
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
  approve: "确认重要决策",
  land_integration: "确认合入主分支",
  redirect: "确认调整方向",
  compost: "放弃并归档工作项",
  supersede: "替换为新方案",
  resolve_conflict: "解决分歧",
};

const RESOLUTION_LABEL: Readonly<Record<WorkConflictResolution, string>> = {
  compost_self: "保留原方案（放弃并归档当前项）",
  supersede_peer: "采用当前方案（替换对方方案）",
  keep_both: "保留双方（解除分歧标记）",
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
      if (
        style &&
        (style.display === "none" || style.visibility === "hidden")
      ) {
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

  const batchWorks =
    request.batchWorks && request.batchWorks.length > 1
      ? request.batchWorks
      : null;
  const modalTitle = batchWorks
    ? request.action === "compost"
      ? `批量放弃并归档 (${batchWorks.length} 项)`
      : `${ACTION_TITLE[request.action] ?? "确认重要操作"} (${batchWorks.length} 项)`
    : (ACTION_TITLE[request.action] ?? "确认重要操作");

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
              {modalTitle}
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
            {batchWorks ? (
              <span
                className="work-friction-target-title"
                title={batchWorks.map((w) => w.title).join(" / ")}
              >
                {`已选 ${batchWorks.length} 项：${batchWorks
                  .slice(0, 3)
                  .map((w) => w.title)
                  .join("、")}${batchWorks.length > 3 ? " 等" : ""}`}
              </span>
            ) : (
              <span
                className="work-friction-target-title"
                title={request.work.id}
              >
                {request.work.title}
              </span>
            )}
          </div>

          {request.card && !request.card.l1.reversible && (
            <div className="work-friction-warning">
              <AlertTriangle size={13} />
              <span>该操作影响范围较大且无法自动撤销，请逐条核对以下确认项。</span>
            </div>
          )}

          {request.action === "resolve_conflict" && (
            <div className="work-form-field">
              <label className="work-form-label" htmlFor="work-conflict-res">
                分歧处理方式
              </label>
              <div
                id="work-conflict-res"
                className="work-radio-group"
                role="radiogroup"
                aria-label="分歧处理方式"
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
              <label
                className="work-form-label"
                htmlFor="work-supersede-target"
              >
                选择替代后的新事项
              </label>
              <MetisSelect
                id="work-supersede-target"
                className="work-select-input"
                aria-label="选择替代后的新事项"
                size="sm"
                disabled={(request.candidateTargets ?? []).length === 0}
                value={targetWorkId}
                options={
                  (request.candidateTargets ?? []).length === 0
                    ? [{ value: "", label: "暂无可选替代项（请先创建新事项）" }]
                    : (request.candidateTargets ?? []).map((cand) => ({
                        value: cand.id,
                        label: cand.title,
                      }))
                }
                onChange={(nextId) => setTargetWorkId(nextId)}
              />
            </div>
          )}

          <div className="work-friction-checklist">
            <div className="work-form-label">
              必选确认清单 ({checkedItems.length}/{checklist.length})
            </div>
            {checklist.map((item, idx) => {
              const checked = checkedMap[item] === true;
              return (
                <MetisCheckbox
                  key={item}
                  className={`work-check-row ${checked ? "checked" : ""}`}
                  align="top"
                  checked={checked}
                  onChange={() => toggleItem(item)}
                  data-testid={`work-friction-checkbox-${idx}`}
                  label={item}
                />
              );
            })}
          </div>

          {request.action === "compost" && (
            <MetisCheckbox
              className="work-check-row subtle"
              align="top"
              checked={cascade}
              onChange={(checked) => setCascade(checked)}
              label="同时放弃并归档所有未完成的子事项"
            />
          )}

          <div className="work-form-field">
            <label className="work-form-label" htmlFor="work-friction-reason">
              决策说明（可选，记录至历史记录）
            </label>
            <input
              id="work-friction-reason"
              type="text"
              className="work-text-input"
              placeholder="例如：旧方案已由新方案替代，相关说明已整理归档"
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
