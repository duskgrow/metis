import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ChevronDown,
  CornerUpRight,
  Folder,
  GitBranch,
  GitFork,
  Loader2,
  RotateCcw,
  Search,
  Server,
  Trash2,
  X,
} from "lucide-react";
import { isAcpSessionId } from "../bridge/electron-acp";
import {
  sameWorkspacePath,
  workspaceGitKey,
} from "../bridge/path-utils";
import {
  buildWorkBindingsByHostMap,
  filterTopLevelArchivedSessions,
  isSidebarSessionVisible,
} from "../bridge/session-tree";
import type {
  DesktopSnapshot,
  SessionItem,
  WorkspaceGitWorktreesResult,
} from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";

export function isAcpSession(session: SessionItem): boolean {
  return Boolean(session.engineLabel) || isAcpSessionId(session.id);
}

function findRepoWorktreeBucket(
  worktreesByRepo: Readonly<Record<string, WorkspaceGitWorktreesResult>>,
  hostId: string,
  repoRoot?: string | null,
): WorkspaceGitWorktreesResult | undefined {
  const trimmed = repoRoot?.trim();
  if (!hostId || !trimmed) return undefined;
  const direct = worktreesByRepo[workspaceGitKey(hostId, trimmed)];
  if (direct) return direct;
  const prefix = `${hostId}::`;
  for (const [key, bucket] of Object.entries(worktreesByRepo)) {
    if (!key.startsWith(prefix)) continue;
    if (
      sameWorkspacePath(bucket.repoRoot, trimmed) ||
      bucket.worktrees.some((w) => w.isMain && sameWorkspacePath(w.path, trimmed))
    ) {
      return bucket;
    }
  }
  return undefined;
}

/**
 * Shared archived-session directory/worktree health detector.
 * Consistent across ArchiveView, ConversationPane, and ThreadHeader.
 */
export function isSessionCwdMissing(
  session: SessionItem,
  snapshot: DesktopSnapshot,
): boolean {
  if (session.cwdExists === false) return true;
  if (session.cwdExists === true) return false;

  const cwd = session.cwd?.trim();
  if (cwd) {
    const gitStatus =
      snapshot.gitStatusByCwd[workspaceGitKey(session.hostId, cwd)];
    if (gitStatus?.pathExists === false) return true;
  }

  if (session.isWorktree && cwd) {
    const mainRoot = session.mainRepoRoot?.trim() || session.repoRoot?.trim();
    const bucket = mainRoot
      ? findRepoWorktreeBucket(snapshot.worktreesByRepo, session.hostId, mainRoot)
      : undefined;
    if (bucket) {
      const matched = bucket.worktrees.find((w) => sameWorkspacePath(w.path, cwd));
      if (!matched || matched.pathExists === false) return true;
    }
  }

  if (cwd) {
    const host = snapshot.hosts.find((h) => h.id === session.hostId);
    const matchedEntry = host?.workspaceEntries?.find((e) =>
      sameWorkspacePath(e.cwd, cwd),
    );
    if (matchedEntry?.pathExists === false) return true;
  }

  return false;
}

export interface DeleteAcpSessionsModalProps {
  readonly sessions: readonly SessionItem[];
  readonly title: string;
  readonly onCancel: () => void;
  readonly onConfirm: (
    sessions: readonly SessionItem[],
  ) => Promise<{ ok: boolean; error?: string }>;
}

const MAX_DELETE_PREVIEW = 6;

export function DeleteAcpSessionsModal({
  sessions,
  title,
  onCancel,
  onConfirm,
}: DeleteAcpSessionsModalProps) {
  useRegisterOverlay(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    cancelBtnRef.current?.focus();
  }, []);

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

  const previewItems = sessions.slice(0, MAX_DELETE_PREVIEW);
  const remainingCount = Math.max(0, sessions.length - previewItems.length);

  const handleConfirm = async () => {
    if (submitting || sessions.length === 0) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onConfirm(sessions);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setErrorMsg(res.error || "永久删除会话失败，请稍后重试");
        setSubmitting(false);
        return;
      }
      onCancel();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const content = (
    <div
      className="modal-backdrop archive-delete-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="archive-delete-modal-title"
      data-testid="archive-delete-confirm-modal"
      onClick={() => {
        if (!submitting) onCancel();
      }}
    >
      <div
        className="modal-panel archive-delete-panel"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="archive-delete-head">
          <span className="archive-delete-icon" aria-hidden="true">
            <Trash2 size={15} />
          </span>
          <div className="archive-delete-titles">
            <h3 id="archive-delete-modal-title">{title}</h3>
            <p className="archive-delete-sub">
              此操作不可撤销，共 {sessions.length} 条 ACP 会话记录将被永久移除。
            </p>
          </div>
        </div>

        <ul className="archive-delete-preview" aria-label="将被删除的会话列表">
          {previewItems.map((s) => (
            <li key={s.id} className="archive-delete-preview-row">
              <span className="archive-delete-preview-title" title={s.title}>
                {s.title}
              </span>
              <span className="archive-delete-preview-meta mono">
                {s.engineLabel || "ACP"}
                {s.project ? ` · ${s.project}` : ""}
              </span>
            </li>
          ))}
          {remainingCount > 0 && (
            <li className="archive-delete-preview-more tnum">
              以及其余 {remainingCount} 条会话…
            </li>
          )}
        </ul>

        <p className="archive-delete-note">
          仅永久删除 Metis 中的 ACP 会话记录，不影响本地代码与 Git 分支；原生会话不受影响。
        </p>

        {errorMsg && (
          <div className="archive-delete-error" role="alert">
            <AlertCircle size={13} aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
        )}

        <div className="archive-delete-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="btn-secondary"
            disabled={submitting}
            onClick={onCancel}
            data-testid="archive-delete-cancel-btn"
          >
            取消
          </button>
          <button
            type="button"
            className="btn-danger"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            data-testid="archive-delete-confirm-btn"
          >
            {submitting ? (
              <Loader2 size={13} className="spin-icon" aria-hidden="true" />
            ) : (
              <Trash2 size={13} aria-hidden="true" />
            )}
            <span>
              {sessions.length > 1
                ? `永久删除 (${sessions.length})`
                : "永久删除"}
            </span>
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(content, document.body);
  }
  return content;
}

type EngineFilter = "all" | "native" | "acp";
type HealthFilter = "all" | "restorable" | "missing";
type ArchiveGroupBy = "time" | "project";

interface ArchiveViewProps {
  readonly snapshot: DesktopSnapshot;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onRestoreSession: (
    sessionId: string,
  ) => Promise<{ ok: boolean; code?: string; error?: string }>;
  readonly onContinueInMainRepo: (session: SessionItem) => void;
  readonly onDeleteSession?: (
    sessionId: string,
  ) => Promise<{ ok: boolean; code?: string; error?: string }>;
}

interface ArchiveEntry {
  readonly session: SessionItem;
  readonly isAcp: boolean;
  readonly isCwdMissing: boolean;
  readonly hostOffline: boolean;
  readonly sortTs: number;
  readonly subagentCount: number;
}

interface ArchiveGroup {
  readonly key: string;
  readonly label: string;
  readonly kind: "time" | "project";
  readonly items: readonly ArchiveEntry[];
}

function getArchiveTimestamp(s: SessionItem): number {
  return s.archivedAtMs ?? s.updatedAtMs ?? 0;
}

function formatFullDateTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return "";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString();
  }
}

function formatRowTime(s: SessionItem, ts: number): string {
  if (!ts || !Number.isFinite(ts)) return s.updatedLabel || "";
  const now = Date.now();
  const diff = Math.max(0, now - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  const d = new Date(ts);
  const nowYear = new Date(now).getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() === nowYear
    ? `${m}-${day}`
    : `${d.getFullYear()}-${m}-${day}`;
}

export function ArchiveView({
  snapshot,
  onOpenSession,
  onRestoreSession,
  onContinueInMainRepo,
  onDeleteSession,
}: ArchiveViewProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState("all");
  const [engineFilter, setEngineFilter] = useState<EngineFilter>("all");
  const [healthFilter, setHealthFilter] = useState<HealthFilter>("all");
  const [groupBy, setGroupBy] = useState<ArchiveGroupBy>("time");
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{
    title: string;
    sessions: readonly SessionItem[];
  } | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(null);

  useRegisterOverlay(bulkMenuOpen);

  const rootRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const bulkMenuRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const hiddenHostSet = useMemo(() => {
    const hidden = new Set(snapshot.hiddenHostIds);
    for (const h of snapshot.hosts) {
      if (h.lifecycle === "hidden") hidden.add(h.id);
    }
    return hidden;
  }, [snapshot.hiddenHostIds, snapshot.hosts]);

  const offlineHostSet = useMemo(
    () =>
      new Set(
        snapshot.hosts.filter((h) => h.status === "offline").map((h) => h.id),
      ),
    [snapshot.hosts],
  );

  const allEntries = useMemo<readonly ArchiveEntry[]>(() => {
    const allSessionsById = new Map(snapshot.sessions.map((s) => [s.id, s]));
    const workBindingsByHost = buildWorkBindingsByHostMap(snapshot.workByNode);
    const visibleSessions = snapshot.sessions.filter(
      (s) =>
        !hiddenHostSet.has(s.hostId) &&
        isSidebarSessionVisible(s, allSessionsById, workBindingsByHost),
    );
    const { entries: topLevelArchived, subagentCountByRootId } =
      filterTopLevelArchivedSessions(visibleSessions);
    const entries: ArchiveEntry[] = topLevelArchived.map((s) => ({
      session: s,
      isAcp: isAcpSession(s),
      isCwdMissing: isSessionCwdMissing(s, snapshot),
      hostOffline: offlineHostSet.has(s.hostId),
      sortTs: getArchiveTimestamp(s),
      subagentCount: subagentCountByRootId.get(s.id) ?? 0,
    }));
    entries.sort((a, b) => {
      if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs;
      return a.session.id.localeCompare(b.session.id);
    });
    return entries;
  }, [hiddenHostSet, offlineHostSet, snapshot]);

  const projectOptions = useMemo(() => {
    const set = new Set<string>();
    for (const e of allEntries) {
      const p = e.session.project?.trim();
      if (p) set.add(p);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [allEntries]);

  const hasAnyMissingCwd = useMemo(
    () => allEntries.some((e) => e.isCwdMissing),
    [allEntries],
  );

  const acpEntries = useMemo(
    () => allEntries.filter((e) => e.isAcp && !e.hostOffline),
    [allEntries],
  );
  const missingAcpEntries = useMemo(
    () => acpEntries.filter((e) => e.isCwdMissing),
    [acpEntries],
  );

  useEffect(() => {
    if (bulkMenuOpen && acpEntries.length === 0) {
      setBulkMenuOpen(false);
    }
  }, [acpEntries.length, bulkMenuOpen]);

  // Reset stale project/health filters when underlying data changes
  useEffect(() => {
    if (projectFilter !== "all" && !projectOptions.includes(projectFilter)) {
      setProjectFilter("all");
    }
  }, [projectFilter, projectOptions]);

  useEffect(() => {
    if (!hasAnyMissingCwd && healthFilter !== "all") {
      setHealthFilter("all");
    }
  }, [hasAnyMissingCwd, healthFilter]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allEntries.filter((e) => {
      const s = e.session;
      if (projectFilter !== "all" && s.project !== projectFilter) return false;
      if (engineFilter === "native" && e.isAcp) return false;
      if (engineFilter === "acp" && !e.isAcp) return false;
      if (healthFilter === "restorable" && e.isCwdMissing) return false;
      if (healthFilter === "missing" && !e.isCwdMissing) return false;
      if (q) {
        const match =
          s.title.toLowerCase().includes(q) ||
          s.project.toLowerCase().includes(q) ||
          (s.branch || "").toLowerCase().includes(q) ||
          (s.hostName || "").toLowerCase().includes(q) ||
          (s.engineLabel || "").toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });
  }, [allEntries, engineFilter, healthFilter, projectFilter, searchQuery]);

  const groups = useMemo<readonly ArchiveGroup[]>(() => {
    if (filteredEntries.length === 0) return [];
    if (groupBy === "project") {
      const map = new Map<string, ArchiveEntry[]>();
      for (const e of filteredEntries) {
        const key = e.session.project?.trim() || "未分配工作区";
        const list = map.get(key) ?? [];
        list.push(e);
        map.set(key, list);
      }
      const result: ArchiveGroup[] = Array.from(map.entries()).map(
        ([label, items]) => ({
          key: `project::${label}`,
          label,
          kind: "project",
          items,
        }),
      );
      result.sort((a, b) => {
        const tsA = a.items[0]?.sortTs ?? 0;
        const tsB = b.items[0]?.sortTs ?? 0;
        if (tsB !== tsA) return tsB - tsA;
        return a.label.localeCompare(b.label);
      });
      return result;
    }

    const now = new Date();
    const startOfToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    ).getTime();
    const startOfWeek = startOfToday - 6 * 86_400_000;

    const today: ArchiveEntry[] = [];
    const thisWeek: ArchiveEntry[] = [];
    const earlier: ArchiveEntry[] = [];

    for (const e of filteredEntries) {
      if (e.sortTs >= startOfToday) today.push(e);
      else if (e.sortTs >= startOfWeek) thisWeek.push(e);
      else earlier.push(e);
    }

    const out: ArchiveGroup[] = [];
    if (today.length > 0) {
      out.push({ key: "time::today", label: "今天", kind: "time", items: today });
    }
    if (thisWeek.length > 0) {
      out.push({
        key: "time::week",
        label: "本周",
        kind: "time",
        items: thisWeek,
      });
    }
    if (earlier.length > 0) {
      out.push({
        key: "time::earlier",
        label: "更早",
        kind: "time",
        items: earlier,
      });
    }
    return out;
  }, [filteredEntries, groupBy]);

  const orderedIds = useMemo(
    () => groups.flatMap((g) => g.items.map((e) => e.session.id)),
    [groups],
  );

  const activeFocusId = useMemo(() => {
    if (focusedSessionId && orderedIds.includes(focusedSessionId)) {
      return focusedSessionId;
    }
    return orderedIds[0] ?? null;
  }, [focusedSessionId, orderedIds]);

  const hasActiveFilters =
    searchQuery.trim().length > 0 ||
    projectFilter !== "all" ||
    engineFilter !== "all" ||
    healthFilter !== "all";

  const resetFilters = useCallback(() => {
    setSearchQuery("");
    setProjectFilter("all");
    setEngineFilter("all");
    setHealthFilter("all");
  }, []);

  // Close bulk dropdown on outside click or Escape
  useEffect(() => {
    if (!bulkMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        bulkMenuRef.current &&
        !bulkMenuRef.current.contains(e.target as Node)
      ) {
        setBulkMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setBulkMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [bulkMenuOpen]);

  // '/' focuses the archive search box when inside ArchiveView
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (deleteTarget || bulkMenuOpen) return;
      if (document.querySelector(".modal-backdrop")) return;
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl.tagName === "INPUT" ||
          activeEl.tagName === "TEXTAREA" ||
          activeEl.tagName === "SELECT" ||
          (activeEl as HTMLElement).isContentEditable)
      ) {
        return;
      }
      if (!searchInputRef.current) return;
      e.preventDefault();
      searchInputRef.current.focus();
      searchInputRef.current.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [bulkMenuOpen, deleteTarget]);

  const handleRestore = useCallback(
    async (sessionId: string) => {
      if (restoringId) return;
      setActionError(null);
      setRestoringId(sessionId);
      try {
        const res = await onRestoreSession(sessionId);
        if (!res.ok) {
          setActionError(
            res.error ||
              (res.code === "CWD_MISSING"
                ? "原目录或 Worktree 已清理，无法恢复原会话"
                : "恢复会话失败"),
          );
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setRestoringId(null);
      }
    },
    [onRestoreSession, restoringId],
  );

  const handleConfirmDeleteBatch = useCallback(
    async (
      targets: readonly SessionItem[],
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!onDeleteSession) {
        return { ok: false, error: "当前环境不支持永久删除会话" };
      }
      let firstError: string | undefined;
      for (const s of targets) {
        const res = await onDeleteSession(s.id);
        if (!res.ok && !firstError) {
          firstError = res.error || "部分会话删除失败";
        }
      }
      if (firstError) return { ok: false, error: firstError };
      return { ok: true };
    },
    [onDeleteSession],
  );

  const focusRowByIndex = useCallback(
    (index: number) => {
      const targetId = orderedIds[index];
      if (!targetId) return;
      setFocusedSessionId(targetId);
      const el = rowRefs.current.get(targetId);
      el?.focus({ preventScroll: false });
      el?.scrollIntoView({ block: "nearest" });
    },
    [orderedIds],
  );

  const handleRowKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>, sessionId: string) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const idx = orderedIds.indexOf(sessionId);
        if (idx >= 0 && idx + 1 < orderedIds.length) {
          focusRowByIndex(idx + 1);
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const idx = orderedIds.indexOf(sessionId);
        if (idx > 0) {
          focusRowByIndex(idx - 1);
        }
      } else if (e.key === "Home") {
        e.preventDefault();
        if (orderedIds.length > 0) focusRowByIndex(0);
      } else if (e.key === "End") {
        e.preventDefault();
        if (orderedIds.length > 0) focusRowByIndex(orderedIds.length - 1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        onOpenSession(sessionId);
      }
    },
    [focusRowByIndex, onOpenSession, orderedIds],
  );

  return (
    <section
      ref={rootRef}
      className="main-pane archive-view"
      data-testid="main-pane"
      data-archive-view="true"
    >
      <header className="archive-header">
        <div className="archive-head-left">
          <Archive size={15} className="archive-head-icon" aria-hidden="true" />
          <h1 className="archive-head-title">已归档会话</h1>
          <span
            className="archive-count-pill tnum"
            data-testid="archive-total-count"
          >
            {hasActiveFilters
              ? `${filteredEntries.length} / ${allEntries.length}`
              : allEntries.length}
          </span>
        </div>

        {acpEntries.length > 0 && onDeleteSession && (
          <div className="pop-anchor" ref={bulkMenuRef}>
            <button
              type="button"
              className={`archive-bulk-trigger ${bulkMenuOpen ? "open" : ""}`}
              aria-expanded={bulkMenuOpen}
              aria-haspopup="menu"
              onClick={() => setBulkMenuOpen((v) => !v)}
              data-testid="archive-bulk-trigger"
            >
              <span>批量清理</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            {bulkMenuOpen && (
              <div
                className="popover-menu drop-down align-right archive-bulk-menu"
                role="menu"
                aria-label="批量清理 ACP 已归档会话"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="popover-item"
                  disabled={missingAcpEntries.length === 0}
                  onClick={() => {
                    setBulkMenuOpen(false);
                    setDeleteTarget({
                      title: `清理已失效的 ACP 历史 (${missingAcpEntries.length})`,
                      sessions: missingAcpEntries.map((e) => e.session),
                    });
                  }}
                  data-testid="archive-bulk-clean-missing"
                >
                  <span>清理已失效的 ACP 历史</span>
                  <span className="archive-menu-count tnum">
                    {missingAcpEntries.length}
                  </span>
                </button>
                <div className="popover-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="popover-item archive-menu-danger"
                  onClick={() => {
                    setBulkMenuOpen(false);
                    setDeleteTarget({
                      title: `清空全部已归档 ACP 会话 (${acpEntries.length})`,
                      sessions: acpEntries.map((e) => e.session),
                    });
                  }}
                  data-testid="archive-bulk-clean-all-acp"
                >
                  <span>清空全部已归档 ACP 会话</span>
                  <span className="archive-menu-count tnum">
                    {acpEntries.length}
                  </span>
                </button>
              </div>
            )}
          </div>
        )}
      </header>

      {allEntries.length > 0 && (
        <div className="archive-toolbar" role="region" aria-label="筛选与分组">
          <div className="archive-toolbar-filters">
            <label className="archive-search-box">
              <Search
                size={13}
                className="archive-search-icon"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                className="archive-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    if (searchQuery) setSearchQuery("");
                    else e.currentTarget.blur();
                  } else if (e.key === "ArrowDown" && orderedIds.length > 0) {
                    e.preventDefault();
                    focusRowByIndex(0);
                  }
                }}
                placeholder="搜索标题、工作区、分支…"
                aria-label="搜索已归档会话"
                data-testid="archive-search-input"
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="archive-search-clear"
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                  aria-label="清除搜索"
                >
                  <X size={12} />
                </button>
              ) : (
                <kbd className="archive-search-kbd mono" aria-hidden="true">
                  /
                </kbd>
              )}
            </label>

            {projectOptions.length > 1 && (
              <div className="archive-select-wrap">
                <Folder
                  size={12}
                  className="archive-select-icon"
                  aria-hidden="true"
                />
                <select
                  className="archive-select"
                  value={projectFilter}
                  onChange={(e) => setProjectFilter(e.target.value)}
                  aria-label="按工作区筛选"
                  data-testid="archive-project-filter"
                >
                  <option value="all">全部工作区</option>
                  {projectOptions.map((proj) => (
                    <option key={proj} value={proj}>
                      {proj}
                    </option>
                  ))}
                </select>
                <ChevronDown
                  size={11}
                  className="archive-select-caret"
                  aria-hidden="true"
                />
              </div>
            )}

            <div
              className="archive-segment"
              role="group"
              aria-label="按引擎筛选"
              data-testid="archive-engine-filter"
            >
              {(
                [
                  ["all", "全部"],
                  ["native", "原生"],
                  ["acp", "ACP"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`archive-seg-btn ${engineFilter === key ? "active" : ""}`}
                  aria-pressed={engineFilter === key}
                  onClick={() => setEngineFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            {hasAnyMissingCwd && (
              <div
                className="archive-segment"
                role="group"
                aria-label="按目录状态筛选"
                data-testid="archive-health-filter"
              >
                {(
                  [
                    ["all", "全部状态"],
                    ["restorable", "可恢复"],
                    ["missing", "目录已清理"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`archive-seg-btn ${healthFilter === key ? "active" : ""}`}
                    aria-pressed={healthFilter === key}
                    onClick={() => setHealthFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div
            className="archive-segment archive-group-toggle"
            role="group"
            aria-label="分组方式"
            data-testid="archive-group-toggle"
          >
            <button
              type="button"
              className={`archive-seg-btn ${groupBy === "time" ? "active" : ""}`}
              aria-pressed={groupBy === "time"}
              onClick={() => setGroupBy("time")}
            >
              按时间
            </button>
            <button
              type="button"
              className={`archive-seg-btn ${groupBy === "project" ? "active" : ""}`}
              aria-pressed={groupBy === "project"}
              onClick={() => setGroupBy("project")}
            >
              按工作区
            </button>
          </div>
        </div>
      )}

      {actionError && (
        <div
          className="archive-error-banner"
          role="alert"
          data-testid="archive-error-banner"
        >
          <span className="archive-error-copy">
            <AlertCircle size={13} aria-hidden="true" />
            <span>{actionError}</span>
          </span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            onClick={() => setActionError(null)}
            aria-label="关闭错误提示"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {allEntries.length === 0 ? (
        <div className="empty-state archive-empty" data-testid="archive-empty">
          <Archive
            size={22}
            className="archive-empty-icon"
            aria-hidden="true"
          />
          <div className="archive-empty-title">暂无已归档会话</div>
          <div className="archive-empty-desc">
            归档的对话与清理 Worktree 保留的历史会收纳在此
          </div>
        </div>
      ) : filteredEntries.length === 0 ? (
        <div
          className="empty-state archive-empty"
          data-testid="archive-filtered-empty"
        >
          <Search
            size={20}
            className="archive-empty-icon"
            aria-hidden="true"
          />
          <div className="archive-empty-title">没有匹配的已归档会话</div>
          <button
            type="button"
            className="btn-secondary"
            onClick={resetFilters}
            data-testid="archive-reset-filters-btn"
          >
            重置筛选
          </button>
        </div>
      ) : (
        <div className="archive-scroll">
          <div
            className="archive-column"
            role="list"
            aria-label="已归档会话列表"
          >
            {groups.map((group) => (
              <div key={group.key} className="archive-group">
                <div className="archive-group-header">
                  {group.kind === "project" && (
                    <Folder size={12} aria-hidden="true" />
                  )}
                  <span className="archive-group-label">{group.label}</span>
                  <span className="archive-group-count tnum">
                    {group.items.length}
                  </span>
                </div>

                <div className="archive-group-rows">
                  {group.items.map((entry) => {
                    const s = entry.session;
                    const isRestoring = restoringId === s.id;
                    const timeLabel = formatRowTime(s, entry.sortTs);
                    const fullTimeTooltip = entry.sortTs
                      ? formatFullDateTime(entry.sortTs)
                      : s.updatedLabel;

                    return (
                      <div
                        key={s.id}
                        ref={(el) => {
                          if (el) rowRefs.current.set(s.id, el);
                          else rowRefs.current.delete(s.id);
                        }}
                        role="listitem"
                        tabIndex={activeFocusId === s.id ? 0 : -1}
                        className={`archive-row ${entry.isCwdMissing ? "is-missing" : ""}`}
                        data-testid="archive-row"
                        data-session-id={s.id}
                        onClick={() => onOpenSession(s.id)}
                        onFocus={() => setFocusedSessionId(s.id)}
                        onKeyDown={(e) => handleRowKeyDown(e, s.id)}
                      >
                        <div className="archive-row-main">
                          <div className="archive-row-title-line">
                            <span
                              className="archive-row-title"
                              title={s.title}
                            >
                              {s.title}
                            </span>
                            {entry.isAcp && (
                              <span
                                className="archive-engine-pill mono"
                                title={`外部引擎 ${s.engineLabel || "ACP"}`}
                              >
                                {s.engineLabel || "ACP"}
                              </span>
                            )}
                            {entry.subagentCount > 0 && (
                              <span
                                className="archive-engine-pill"
                                title={`包含 ${entry.subagentCount} 个已一并归档的子代理会话`}
                                data-testid="archive-subagent-count-pill"
                              >
                                含 {entry.subagentCount} 个子代理
                              </span>
                            )}
                            {entry.isCwdMissing && (
                              <span
                                className="archive-missing-pill"
                                title="原目录或 Worktree 已清理，仅支持只读回看"
                              >
                                <AlertTriangle size={10} aria-hidden="true" />
                                <span>目录已清理</span>
                              </span>
                            )}
                          </div>

                          <div className="archive-row-meta">
                            {s.project && (
                              <span className="archive-meta-item">
                                <Folder size={11} aria-hidden="true" />
                                <span className="archive-meta-project">
                                  {s.project}
                                </span>
                              </span>
                            )}
                            {s.branch && (
                              <>
                                {s.project && (
                                  <span
                                    className="archive-meta-sep"
                                    aria-hidden="true"
                                  >
                                    ·
                                  </span>
                                )}
                                <span
                                  className="archive-meta-item archive-meta-branch mono"
                                  title={
                                    s.isWorktree
                                      ? `Worktree 分支 ${s.branch}`
                                      : `分支 ${s.branch}`
                                  }
                                >
                                  {s.isWorktree ? (
                                    <GitFork size={11} aria-hidden="true" />
                                  ) : (
                                    <GitBranch size={11} aria-hidden="true" />
                                  )}
                                  <span>{s.branch}</span>
                                </span>
                              </>
                            )}
                            {s.isRemote && s.hostName && (
                              <>
                                <span
                                  className="archive-meta-sep"
                                  aria-hidden="true"
                                >
                                  ·
                                </span>
                                <span className="archive-host-pill">
                                  <Server size={10} aria-hidden="true" />
                                  <span>{s.hostName}</span>
                                </span>
                              </>
                            )}
                            {timeLabel && (
                              <>
                                <span
                                  className="archive-meta-sep"
                                  aria-hidden="true"
                                >
                                  ·
                                </span>
                                <span
                                  className="archive-meta-time tnum"
                                  title={fullTimeTooltip || undefined}
                                >
                                  {timeLabel}
                                </span>
                              </>
                            )}
                          </div>
                        </div>

                        <div
                          className="archive-row-actions"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {entry.isCwdMissing ? (
                            <button
                              type="button"
                              className="archive-action-btn"
                              disabled={entry.hostOffline}
                              title={
                                entry.hostOffline
                                  ? "节点离线，重连后可在主仓新建会话"
                                  : "在主仓新建草稿会话继续"
                              }
                              onClick={() => onContinueInMainRepo(s)}
                              data-testid="archive-row-continue-btn"
                            >
                              <CornerUpRight size={12} aria-hidden="true" />
                              <span>在主仓继续</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="archive-action-btn"
                              disabled={entry.hostOffline || isRestoring}
                              title={
                                entry.hostOffline
                                  ? "节点离线，重连后可恢复会话"
                                  : "恢复会话到侧边栏"
                              }
                              onClick={() => void handleRestore(s.id)}
                              data-testid="archive-row-restore-btn"
                            >
                              {isRestoring ? (
                                <Loader2
                                  size={12}
                                  className="spin-icon"
                                  aria-hidden="true"
                                />
                              ) : (
                                <RotateCcw size={12} aria-hidden="true" />
                              )}
                              <span>恢复</span>
                            </button>
                          )}

                          {entry.isAcp && onDeleteSession && (
                            <button
                              type="button"
                              className="archive-delete-btn"
                              disabled={entry.hostOffline}
                              aria-label="永久删除会话"
                              title={
                                entry.hostOffline
                                  ? "主机离线，暂无法删除"
                                  : "永久删除此 ACP 会话记录"
                              }
                              onClick={() =>
                                setDeleteTarget({
                                  title: "永久删除此 ACP 会话？",
                                  sessions: [s],
                                })
                              }
                              data-testid="archive-row-delete-btn"
                            >
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {deleteTarget && (
        <DeleteAcpSessionsModal
          title={deleteTarget.title}
          sessions={deleteTarget.sessions}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={handleConfirmDeleteBatch}
        />
      )}
    </section>
  );
}
