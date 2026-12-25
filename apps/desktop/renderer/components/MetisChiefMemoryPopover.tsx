import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Brain,
  Plus,
  RefreshCw,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  ChiefMemorySnapshot,
  ChiefMemoryUpdateRequest,
  ChiefNodeState,
  WorkId,
} from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";

export interface MetisChiefMemoryPopoverProps {
  readonly nodeId: string;
  readonly chiefState: ChiefNodeState | undefined;
  readonly hostOffline: boolean;
  readonly presentation?: "stage" | "drawer" | "hidden";
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onOpenWork: (workId: WorkId) => void;
  readonly onOpenSession: (sessionId: string) => void;
}

const THREAD_STATUS_LABELS: Readonly<Record<string, string>> = {
  running: "进行中",
  active: "进行中",
  monitoring: "跟进中",
  waiting_host: "等待节点",
  blocked: "待处理",
  review: "待确认",
  done: "已完成",
  idle: "已就绪",
};

function formatShortTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function MetisChiefMemoryPopover({
  nodeId,
  chiefState,
  hostOffline,
  presentation = "stage",
  open: controlledOpen,
  onOpenChange,
  onOpenWork,
  onOpenSession,
}: MetisChiefMemoryPopoverProps) {
  const { bridge } = useMetisBridge();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = presentation !== "hidden" && (isControlled ? controlledOpen : uncontrolledOpen);

  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  useRegisterOverlay(open);

  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const prefInputRef = useRef<HTMLInputElement | null>(null);
  const activeNodeRef = useRef(nodeId);
  activeNodeRef.current = nodeId;
  const fetchSeqRef = useRef(0);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newPref, setNewPref] = useState("");
  const [snapshotOverride, setSnapshotOverride] = useState<{
    readonly nodeId: string;
    readonly baseRef: ChiefMemorySnapshot | undefined;
    readonly snapshot: ChiefMemorySnapshot;
    readonly updatedAt: string | null;
  } | null>(null);

  const thread = chiefState?.thread ?? null;
  const baseMemory = thread?.memorySnapshot;
  const effectiveOverride =
    snapshotOverride &&
    snapshotOverride.nodeId === nodeId &&
    snapshotOverride.baseRef === baseMemory
      ? snapshotOverride
      : null;
  const memory: ChiefMemorySnapshot | undefined =
    effectiveOverride?.snapshot ?? baseMemory;
  const updatedAt = effectiveOverride?.updatedAt ?? thread?.memoryUpdatedAt ?? null;

  const watermarkRatio = Math.max(
    0,
    Math.min(1, Number.isFinite(thread?.contextWatermark) ? thread!.contextWatermark : 0),
  );
  const watermarkPct = Math.round(watermarkRatio * 100);
  const rolloverCount = Math.max(0, thread?.rolloverCount ?? 0);
  const watermarkTone =
    watermarkPct >= 88 ? "danger" : watermarkPct >= 70 ? "working" : "normal";

  const refreshMemory = useCallback(async () => {
    if (!nodeId || hostOffline || !bridge.getChiefMemory) return;
    const seq = ++fetchSeqRef.current;
    const reqNode = nodeId;
    setLoading(true);
    setError(null);
    try {
      const res = await bridge.getChiefMemory(reqNode);
      if (fetchSeqRef.current !== seq || activeNodeRef.current !== reqNode) {
        return;
      }
      if (!res.ok) {
        setError(res.error ?? "读取记忆失败，请稍后重试");
        return;
      }
      if (res.data?.memorySnapshot) {
        setSnapshotOverride({
          nodeId: reqNode,
          baseRef: baseMemory,
          snapshot: res.data.memorySnapshot,
          updatedAt: res.data.memoryUpdatedAt ?? null,
        });
      }
    } finally {
      if (fetchSeqRef.current === seq && activeNodeRef.current === reqNode) {
        setLoading(false);
      }
    }
  }, [baseMemory, bridge, hostOffline, nodeId]);

  // Reset transient state on node change
  const prevNodeRef = useRef(nodeId);
  useEffect(() => {
    if (prevNodeRef.current === nodeId) return;
    prevNodeRef.current = nodeId;
    fetchSeqRef.current += 1;
    setLoading(false);
    setSaving(false);
    setError(null);
    setNewPref("");
    setSnapshotOverride(null);
  }, [nodeId]);

  // Auto-close if host surface becomes hidden
  useEffect(() => {
    if (presentation === "hidden" && open) {
      setOpen(false);
    }
  }, [open, presentation, setOpen]);

  // Fetch latest snapshot whenever opened while online
  const prevOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (justOpened && !hostOffline && bridge.getChiefMemory) {
      void refreshMemory();
    }
    if (!open) {
      setError(null);
    }
  }, [bridge.getChiefMemory, hostOffline, open, refreshMemory]);

  // IME-safe Escape & outside click dismiss
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        anchorRef.current &&
        !anchorRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        requestAnimationFrame(() => {
          triggerRef.current?.focus({ preventScroll: true });
        });
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, setOpen]);

  const runMutation = useCallback(
    async (req: ChiefMemoryUpdateRequest): Promise<boolean> => {
      if (!nodeId || hostOffline || saving) return false;
      if (!bridge.updateChiefMemory) {
        setError("当前环境暂不支持修改记忆");
        return false;
      }
      const reqNode = nodeId;
      setSaving(true);
      setError(null);
      try {
        const res = await bridge.updateChiefMemory(reqNode, req);
        if (activeNodeRef.current !== reqNode) return false;
        if (!res.ok) {
          setError(res.error ?? "保存记忆失败，请稍后重试");
          return false;
        }
        if (res.data?.memorySnapshot) {
          setSnapshotOverride({
            nodeId: reqNode,
            baseRef: baseMemory,
            snapshot: res.data.memorySnapshot,
            updatedAt: res.data.memoryUpdatedAt ?? null,
          });
        }
        return true;
      } finally {
        if (activeNodeRef.current === reqNode) {
          setSaving(false);
        }
      }
    },
    [baseMemory, bridge, hostOffline, nodeId, saving],
  );

  const handleAddPreference = async () => {
    const trimmed = newPref.trim();
    if (!trimmed || hostOffline || saving) return;
    const ok = await runMutation({
      action: "add_preference",
      preference: trimmed,
    });
    if (ok) {
      setNewPref("");
      prefInputRef.current?.focus();
    }
  };

  const canMutate = !hostOffline && !saving && Boolean(bridge.updateChiefMemory);
  const showInitialLoading = loading && !memory;
  const preferences = memory?.userPreferences ?? [];
  const decisions = memory?.activeDecisions ?? [];
  const openThreads = memory?.openThreads ?? [];
  const digest = memory?.recentRolloverDigest?.trim() ?? "";

  return (
    <div className="pop-anchor chief-memory-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`chief-memory-trigger${open ? " active" : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="记忆"
        title="记忆"
        onClick={() => setOpen(!open)}
        data-testid="chief-memory-trigger"
      >
        <Brain size={13} aria-hidden="true" />
        <span className="chief-memory-trigger-label">记忆</span>
      </button>

      {open && (
        <div
          className={`popover-menu drop-down align-right chief-memory-popover${presentation === "drawer" ? " is-drawer" : ""}`}
          role="dialog"
          aria-label="记忆"
          data-testid="chief-memory-popover"
        >
          <div className="chief-memory-head">
            <div className="chief-memory-head-left">
              <Brain size={13} className="chief-memory-head-icon" aria-hidden="true" />
              <span className="chief-memory-title">记忆</span>
              {saving && (
                <span className="chief-memory-status" data-testid="chief-memory-saving">
                  保存中…
                </span>
              )}
              {!saving && loading && memory && (
                <span className="chief-memory-status">同步中…</span>
              )}
              {!saving && !loading && updatedAt && (
                <span className="chief-memory-updated">
                  {formatShortTimestamp(updatedAt)}
                </span>
              )}
            </div>
            <div className="chief-memory-head-actions">
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                disabled={hostOffline || loading || saving || !bridge.getChiefMemory}
                onClick={() => void refreshMemory()}
                aria-label="刷新记忆"
                title="刷新记忆"
                data-testid="chief-memory-refresh"
              >
                <RefreshCw size={12} className={loading ? "chief-spin" : undefined} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={() => {
                  setOpen(false);
                  requestAnimationFrame(() => {
                    triggerRef.current?.focus({ preventScroll: true });
                  });
                }}
                aria-label="关闭记忆弹层"
                title="关闭 (Esc)"
                data-testid="chief-memory-close"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {hostOffline && (
            <div
              className="chief-memory-banner is-offline"
              role="status"
              data-testid="chief-memory-offline"
            >
              <WifiOff size={12} aria-hidden="true" />
              <span>节点离线，当前为只读缓存，恢复连接后可修改。</span>
            </div>
          )}

          {error && (
            <div
              className="chief-memory-banner is-error"
              role="alert"
              data-testid="chief-memory-error"
            >
              <span className="chief-memory-error-text">{error}</span>
              {!hostOffline && bridge.getChiefMemory && !memory && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  onClick={() => void refreshMemory()}
                >
                  重试
                </button>
              )}
              <button
                type="button"
                className="chief-memory-dismiss"
                onClick={() => setError(null)}
                aria-label="关闭错误提示"
              >
                <X size={11} />
              </button>
            </div>
          )}

          {/* Context watermark meter & rollover count */}
          <div className="chief-memory-meter" data-testid="chief-memory-meter">
            <div className="chief-memory-meter-row">
              <span>
                上下文占用{" "}
                <strong className={`mono tnum tone-${watermarkTone}`}>
                  {watermarkPct}%
                </strong>
              </span>
              <span className="chief-memory-rollovers tnum">
                已衔接 {rolloverCount} 次
              </span>
            </div>
            <div
              className="chief-memory-bar-track"
              role="progressbar"
              aria-label="上下文占用"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={watermarkPct}
            >
              <div
                className={`chief-memory-bar-fill tone-${watermarkTone}`}
                style={{ width: `${watermarkPct}%` }}
              />
            </div>
          </div>

          {showInitialLoading ? (
            <div
              className="chief-memory-loading"
              role="status"
              data-testid="chief-memory-loading"
            >
              <div className="chief-skeleton-line wide" />
              <div className="chief-skeleton-line mid" />
              <div className="chief-skeleton-line short" />
            </div>
          ) : (
            <div className="chief-memory-body">
              {/* 1. 长期偏好 */}
              <section className="chief-memory-section" aria-label="长期偏好">
                <div className="chief-memory-section-head">
                  <span className="chief-memory-section-title">长期偏好</span>
                  <span className="chief-memory-count tnum">{preferences.length}</span>
                </div>
                <div className="chief-memory-add-row">
                  <input
                    ref={prefInputRef}
                    type="text"
                    className="chief-memory-input"
                    placeholder={
                      hostOffline ? "离线状态下不可新增" : "新增一条长期偏好…"
                    }
                    value={newPref}
                    disabled={!canMutate}
                    onChange={(e) => setNewPref(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleAddPreference();
                      }
                    }}
                    data-testid="chief-memory-pref-input"
                  />
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-primary"
                    disabled={!canMutate || !newPref.trim()}
                    onClick={() => void handleAddPreference()}
                    aria-label="添加偏好"
                    data-testid="chief-memory-pref-add"
                  >
                    <Plus size={11} aria-hidden="true" />
                    <span>添加</span>
                  </button>
                </div>
                {preferences.length === 0 ? (
                  <div className="chief-memory-empty">暂无记录的长期偏好</div>
                ) : (
                  <ul className="chief-memory-list" data-testid="chief-memory-prefs-list">
                    {preferences.map((pref, idx) => (
                      <li key={`${idx}-${pref}`} className="chief-memory-item">
                        <span className="chief-memory-item-text">{pref}</span>
                        <button
                          type="button"
                          className="chief-memory-remove-btn"
                          disabled={!canMutate}
                          onClick={() =>
                            void runMutation({
                              action: "remove_preference",
                              index: idx,
                            })
                          }
                          aria-label={`移除偏好：${pref}`}
                          title="移除"
                          data-testid={`chief-memory-pref-remove-${idx}`}
                        >
                          <X size={11} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* 2. 近期拍板 */}
              <section className="chief-memory-section" aria-label="近期拍板">
                <div className="chief-memory-section-head">
                  <span className="chief-memory-section-title">近期拍板</span>
                  <span className="chief-memory-count tnum">{decisions.length}</span>
                </div>
                {decisions.length === 0 ? (
                  <div className="chief-memory-empty">暂无近期拍板记录</div>
                ) : (
                  <ul className="chief-memory-list" data-testid="chief-memory-decisions-list">
                    {decisions.map((item, idx) => (
                      <li
                        key={`${idx}-${item.decidedAt}-${item.summary}`}
                        className="chief-memory-item"
                      >
                        <div className="chief-memory-item-main">
                          <span className="chief-memory-item-text">{item.summary}</span>
                          <div className="chief-memory-item-meta">
                            {item.workId && (
                              <button
                                type="button"
                                className="chief-memory-link mono"
                                onClick={() => {
                                  setOpen(false);
                                  onOpenWork(item.workId as WorkId);
                                }}
                              >
                                {item.workId}
                                <ArrowUpRight size={10} aria-hidden="true" />
                              </button>
                            )}
                            {item.decidedAt && (
                              <span>{formatShortTimestamp(item.decidedAt)}</span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="chief-memory-remove-btn"
                          disabled={!canMutate}
                          onClick={() =>
                            void runMutation({
                              action: "remove_decision",
                              index: idx,
                            })
                          }
                          aria-label={`移除拍板：${item.summary}`}
                          title="移除"
                          data-testid={`chief-memory-decision-remove-${idx}`}
                        >
                          <X size={11} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* 3. 在途线索 */}
              <section className="chief-memory-section" aria-label="在途线索">
                <div className="chief-memory-section-head">
                  <span className="chief-memory-section-title">在途线索</span>
                  <span className="chief-memory-count tnum">{openThreads.length}</span>
                </div>
                {openThreads.length === 0 ? (
                  <div className="chief-memory-empty">暂无在途线索</div>
                ) : (
                  <ul className="chief-memory-list" data-testid="chief-memory-threads-list">
                    {openThreads.map((item, idx) => {
                      const statusLabel =
                        THREAD_STATUS_LABELS[item.status] ?? item.status;
                      return (
                        <li
                          key={`${idx}-${item.topic}`}
                          className="chief-memory-item"
                        >
                          <div className="chief-memory-item-main">
                            <span className="chief-memory-item-text">{item.topic}</span>
                            <div className="chief-memory-item-meta">
                              <span>{statusLabel}</span>
                              {item.workspace && (
                                <span className="mono">{item.workspace}</span>
                              )}
                              {item.workId && (
                                <button
                                  type="button"
                                  className="chief-memory-link"
                                  onClick={() => {
                                    setOpen(false);
                                    onOpenWork(item.workId as WorkId);
                                  }}
                                  data-testid={`chief-memory-thread-work-${idx}`}
                                >
                                  事项
                                  <ArrowUpRight size={10} aria-hidden="true" />
                                </button>
                              )}
                              {item.childSessionId && (
                                <button
                                  type="button"
                                  className="chief-memory-link"
                                  onClick={() => {
                                    setOpen(false);
                                    onOpenSession(item.childSessionId!);
                                  }}
                                  data-testid={`chief-memory-thread-session-${idx}`}
                                >
                                  对话
                                  <ArrowUpRight size={10} aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="chief-memory-remove-btn"
                            disabled={!canMutate}
                            onClick={() =>
                              void runMutation({
                                action: "remove_thread",
                                index: idx,
                              })
                            }
                            aria-label={`移除线索：${item.topic}`}
                            title="移除"
                            data-testid={`chief-memory-thread-remove-${idx}`}
                          >
                            <X size={11} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {/* 4. 衔接摘要 */}
              <section className="chief-memory-section" aria-label="衔接摘要">
                <div className="chief-memory-section-head">
                  <span className="chief-memory-section-title">衔接摘要</span>
                  {digest && (
                    <button
                      type="button"
                      className="chief-memory-clear-btn"
                      disabled={!canMutate}
                      onClick={() =>
                        void runMutation({ action: "clear_digest" })
                      }
                      data-testid="chief-memory-clear-digest"
                    >
                      <Trash2 size={11} aria-hidden="true" />
                      <span>清空摘要</span>
                    </button>
                  )}
                </div>
                {digest ? (
                  <p className="chief-memory-digest" data-testid="chief-memory-digest">
                    {digest}
                  </p>
                ) : (
                  <div
                    className="chief-memory-empty"
                    data-testid="chief-memory-digest-empty"
                  >
                    暂无衔接摘要
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
