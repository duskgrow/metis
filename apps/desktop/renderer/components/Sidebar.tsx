import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Briefcase,
  ChevronDown,
  ChevronRight,
  Filter,
  MessageSquare,
  Plus,
  Settings,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  DesktopSnapshot,
  MessageItem,
  PrimaryTab,
  SessionGroupBy,
  SessionItem,
} from "../bridge/types";
import { useKeyboard } from "../keyboard/context";
import {
  getCommandPrimaryBinding,
  resolveSpacePeekDown,
  resolveSpacePeekHold,
  resolveSpacePeekUp,
  SPACE_PEEK_HOLD_MS,
  type SpacePeekPressState,
} from "../keyboard/registry";
import type { CommandDefinition } from "../keyboard/types";
import { ArchiveConfirmModal } from "./ArchiveConfirmModal";
import { HostScopeHeader } from "./HostScopeHeader";
import {
  SessionContextMenu,
  type ContextMenuState,
} from "./SessionContextMenu";
import { SessionPeekCard, type PeekState } from "./SessionPeekCard";
import { SidebarRow, type RowDragHandlers } from "./SidebarRow";
import { UndoToast, type UndoToastItem } from "./UndoToast";

export interface SidebarProps {
  snapshot: DesktopSnapshot;
  primaryTab: PrimaryTab;
  onSelectTab: (tab: PrimaryTab) => void;
  onSelectSession: (id: string) => void;
  onArchiveToggle: (id: string) => void;
  onPinToggle: (id: string) => void;
  onCreateSession: (hostId: string, project: string) => void;
  onPickProjectFolder?: (hostId: string) => void;
  onFocusComposer?: () => void;
  onOpenSettings: () => void;
  cursorSessionId?: string | null;
  onCursorChange?: (id: string | null) => void;
}

interface SessionGroup {
  key: string;
  label: string;
  items: SessionItem[];
  hostId?: string;
  project?: string;
  hostOffline?: boolean;
}

function hasCompletedTurn(
  session: SessionItem,
  messages: MessageItem[] | undefined,
): boolean {
  const explicit = (session as SessionItem & { hasCompletedTurn?: boolean })
    .hasCompletedTurn;
  return typeof explicit === "boolean"
    ? explicit
    : (messages ?? []).some((m) => m.role === "assistant" && !m.streaming);
}

function groupSessions(
  items: SessionItem[],
  groupBy: SessionGroupBy,
  offlineHosts: ReadonlySet<string>,
): SessionGroup[] {
  if (groupBy === "project") {
    const map = new Map<string, SessionGroup>();
    for (const s of items) {
      const key = `${s.hostId}::${s.project}`,
        g = map.get(key);
      if (g) g.items.push(s);
      else
        map.set(key, {
          key,
          label: `${s.hostName} / ${s.project}`,
          items: [s],
          hostId: s.hostId,
          project: s.project,
          hostOffline: offlineHosts.has(s.hostId),
        });
    }
    return Array.from(map.values());
  }
  return [
    {
      key: "attention",
      label: "待处理",
      items: items.filter(
        (s) => s.status === "approval" || s.status === "question",
      ),
    },
    {
      key: "running",
      label: "运行中",
      items: items.filter((s) => s.status === "running"),
    },
    {
      key: "recent",
      label: "近期活跃",
      items: items
        .filter(
          (s) =>
            s.status !== "approval" &&
            s.status !== "question" &&
            s.status !== "running",
        )
        .sort((a, b) => Number(b.pinned) - Number(a.pinned)),
    },
  ].filter((g) => g.items.length > 0);
}

export function Sidebar({
  snapshot,
  primaryTab,
  onSelectTab,
  onSelectSession,
  onPinToggle,
  onCreateSession,
  onPickProjectFolder,
  onFocusComposer,
  onOpenSettings,
  cursorSessionId,
  onCursorChange,
}: SidebarProps) {
  const { bridge } = useMetisBridge();
  const kb = useKeyboard();
  const [hostScope, setHostScope] = useState("all");
  const [groupBy, setGroupBy] = useState<SessionGroupBy>("status");
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [localCursorId, setLocalCursorId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [peek, setPeek] = useState<PeekState | null>(null);
  const [archiveConfirm, setArchiveConfirm] = useState<SessionItem | null>(
    null,
  );
  const [undoToast, setUndoToast] = useState<UndoToastItem | null>(null);
  const [dragSrc, setDragSrc] = useState<{
    id: string;
    hostId: string;
    project: string;
  } | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const peekRef = useRef<PeekState | null>(null);
  const spacePressRef = useRef<SpacePeekPressState | null>(null);
  const spaceHoldTimerRef = useRef<number | null>(null);

  peekRef.current = peek;

  const clearSpacePressState = useCallback(() => {
    if (spaceHoldTimerRef.current !== null) {
      window.clearTimeout(spaceHoldTimerRef.current);
      spaceHoldTimerRef.current = null;
    }
    spacePressRef.current = null;
  }, []);

  const dismissPeek = useCallback(
    (sessionId?: string, onlySource?: "hover" | "keyboard") => {
      if (onlySource !== "hover") {
        clearSpacePressState();
      }
      setPeek((current) => {
        if (!current) return null;
        if (sessionId && current.session.id !== sessionId) return current;
        if (onlySource && current.source !== onlySource) return current;
        return null;
      });
    },
    [clearSpacePressState],
  );

  const effectiveCursorId =
    cursorSessionId !== undefined ? cursorSessionId : localCursorId;
  const setCursor = useCallback(
    (id: string | null) => {
      setLocalCursorId(id);
      onCursorChange?.(id);
    },
    [onCursorChange],
  );

  useEffect(() => {
    const isSpaceKey = (e: KeyboardEvent): boolean =>
      e.key === " " || e.code === "Space" || e.key === "Spacebar";

    const onKeyUp = (e: KeyboardEvent) => {
      if (!isSpaceKey(e) || !spacePressRef.current) return;
      if (spaceHoldTimerRef.current !== null) {
        window.clearTimeout(spaceHoldTimerRef.current);
        spaceHoldTimerRef.current = null;
      }
      const res = resolveSpacePeekUp(
        spacePressRef.current,
        Date.now(),
        SPACE_PEEK_HOLD_MS,
      );
      spacePressRef.current = res.press;
      if (res.action === "close") {
        setPeek(null);
      }
    };

    const onWindowBlur = () => {
      const prev = spacePressRef.current;
      clearSpacePressState();
      if (
        prev?.openedOnDown &&
        (prev.holdMode || Date.now() - prev.downAt >= SPACE_PEEK_HOLD_MS)
      ) {
        setPeek((c) => (c?.session.id === prev.sessionId ? null : c));
      }
    };

    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
      clearSpacePressState();
    };
  }, [clearSpacePressState]);

  useEffect(() => {
    if (!peek) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dismissPeek();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [peek, dismissPeek]);

  const hiddenHostSet = useMemo(
    () => new Set(snapshot.hiddenHostIds),
    [snapshot.hiddenHostIds],
  );
  const visibleHosts = useMemo(
    () =>
      snapshot.hosts.filter(
        (h) => !hiddenHostSet.has(h.id) && h.lifecycle !== "hidden",
      ),
    [snapshot.hosts, hiddenHostSet],
  );
  const effectiveScope =
    hostScope !== "all" && visibleHosts.some((h) => h.id === hostScope)
      ? hostScope
      : "all";
  const offlineHosts = useMemo(
    () =>
      new Set(
        snapshot.hosts.filter((h) => h.status === "offline").map((h) => h.id),
      ),
    [snapshot.hosts],
  );
  const filtered = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return snapshot.sessions.filter(
      (s) =>
        (effectiveScope === "all"
          ? !hiddenHostSet.has(s.hostId)
          : s.hostId === effectiveScope) &&
        (!q ||
          s.title.toLowerCase().includes(q) ||
          s.project.toLowerCase().includes(q) ||
          s.hostName.toLowerCase().includes(q) ||
          s.branch.toLowerCase().includes(q)),
    );
  }, [snapshot.sessions, effectiveScope, hiddenHostSet, filterText]);

  const activeSessions = filtered.filter((s) => !s.archived);
  const archivedSessions = filtered.filter((s) => s.archived);
  const visibleNonArchivedCount = useMemo(
    () =>
      snapshot.sessions.filter(
        (s) => !s.archived && !hiddenHostSet.has(s.hostId),
      ).length,
    [snapshot.sessions, hiddenHostSet],
  );
  const visibleTotalCount = useMemo(
    () => snapshot.sessions.filter((s) => !hiddenHostSet.has(s.hostId)).length,
    [snapshot.sessions, hiddenHostSet],
  );
  const hasFilterOrScope =
    filterText.trim().length > 0 || effectiveScope !== "all";
  const hiddenByFilterCount = hasFilterOrScope
    ? Math.max(0, visibleNonArchivedCount - activeSessions.length)
    : 0;
  const showArchived = archivedOpen || filterText.trim().length > 0;
  const visibleDraftSession = useMemo(() => {
    const draft = snapshot.draftSession;
    if (!draft) return null;
    if (filterText.trim() !== "") return null;
    if (effectiveScope === "all") {
      if (hiddenHostSet.has(draft.hostId)) return null;
    } else if (effectiveScope !== draft.hostId) {
      return null;
    }
    return draft;
  }, [snapshot.draftSession, filterText, effectiveScope, hiddenHostSet]);

  const grouped = useMemo(
    () => groupSessions(activeSessions, groupBy, offlineHosts),
    [activeSessions, groupBy, offlineHosts],
  );
  const orderedIds = useMemo(
    () => [
      ...(visibleDraftSession ? [visibleDraftSession.id] : []),
      ...grouped.flatMap((g) => g.items.map((s) => s.id)),
      ...(showArchived ? archivedSessions.map((s) => s.id) : []),
    ],
    [visibleDraftSession, grouped, showArchived, archivedSessions],
  );
  const primaryFocusId =
    (effectiveCursorId && orderedIds.includes(effectiveCursorId)
      ? effectiveCursorId
      : null) ??
    snapshot.activeSessionId ??
    visibleDraftSession?.id ??
    orderedIds[0] ??
    null;

  useEffect(() => {
    if (snapshot.activeSessionId === null && visibleDraftSession) {
      setCursor(visibleDraftSession.id);
    }
  }, [snapshot.activeSessionId, visibleDraftSession?.id, setCursor]);

  const moveCursor = useCallback(
    (currentId: string, delta: 1 | -1) => {
      if (orderedIds.length === 0) return;
      const idx = orderedIds.indexOf(currentId);
      const nextId =
        orderedIds[
          idx === -1 ? 0 : (idx + delta + orderedIds.length) % orderedIds.length
        ];
      if (!nextId) return;
      setCursor(nextId);
      listRef.current
        ?.querySelector<HTMLElement>(
          `[data-session-id="${CSS.escape(nextId)}"]`,
        )
        ?.focus();
    },
    [orderedIds, setCursor],
  );

  const runArchive = useCallback(
    async (s: SessionItem, force = false) => {
      if (
        (s.status === "running" ||
          s.status === "approval" ||
          s.status === "question") &&
        !force
      ) {
        setArchiveConfirm(s);
        return;
      }
      setArchiveConfirm(null);
      const res = await bridge.archiveSession(
        s.id,
        force ? { force: true } : undefined,
      );
      if (res.requiresConfirm) {
        setArchiveConfirm(s);
        return;
      }
      if (res.ok)
        setUndoToast({
          id: res.undoId ?? `${s.id}-${Date.now()}`,
          sessionId: s.id,
          title: s.title,
        });
    },
    [bridge],
  );

  const restoreSession = useCallback(
    (sid: string) => {
      setUndoToast((c) => (c?.sessionId === sid ? null : c));
      void bridge.restoreSession(sid);
    },
    [bridge],
  );

  const sidebarCmdRef = useRef({
    snapshot,
    visibleDraftSession,
    orderedIds,
    effectiveCursorId,
    renamingId,
    moveCursor,
    setCursor,
    onSelectSession,
    onFocusComposer,
    onSelectTab,
    runArchive,
    restoreSession,
    onPinToggle,
    bridge,
  });
  sidebarCmdRef.current = {
    snapshot,
    visibleDraftSession,
    orderedIds,
    effectiveCursorId,
    renamingId,
    moveCursor,
    setCursor,
    onSelectSession,
    onFocusComposer,
    onSelectTab,
    runArchive,
    restoreSession,
    onPinToggle,
    bridge,
  };

  useEffect(() => {
    const getFocusedSessionId = (): string | null => {
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLElement &&
        activeEl.matches("[data-session-id]")
      ) {
        return activeEl.dataset.sessionId ?? null;
      }
      return null;
    };

    const isSessionRowFocused = (): boolean => getFocusedSessionId() !== null;

    const resolveTargetSession = (): SessionItem | null => {
      const s = sidebarCmdRef.current;
      const id =
        getFocusedSessionId() ??
        s.effectiveCursorId ??
        s.snapshot.activeSessionId ??
        s.orderedIds[0] ??
        null;
      if (!id) return null;
      if (
        s.visibleDraftSession?.id === id ||
        s.snapshot.draftSession?.id === id
      )
        return null;
      return s.snapshot.sessions.find((item) => item.id === id) ?? null;
    };

    const canRunRowAction = (ctx: {
      region: string;
      hasOverlay: boolean;
      isTextInput: boolean;
    }) =>
      ctx.region === "sidebar" &&
      !ctx.hasOverlay &&
      !ctx.isTextInput &&
      !sidebarCmdRef.current.renamingId;

    const cmds: CommandDefinition[] = [
      {
        id: "sidebar.filter",
        title: "筛选侧栏会话",
        category: "导航",
        keywords: ["filter", "search", "sidebar", "筛选", "搜索", "侧栏"],
        defaultBindings: ["/"],
        regions: ["sidebar"],
        when: (ctx) => !ctx.hasOverlay && !ctx.isTextInput,
        run: () => {
          setFilterOpen(true);
          requestAnimationFrame(() => filterRef.current?.focus());
        },
      },
      {
        id: "sidebar.cursor-down",
        title: "下一个会话",
        category: "导航",
        defaultBindings: ["j", "arrowdown"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: true,
        when: (ctx) =>
          canRunRowAction(ctx) && sidebarCmdRef.current.orderedIds.length > 0,
        run: () => {
          const s = sidebarCmdRef.current;
          const curId =
            getFocusedSessionId() ??
            s.effectiveCursorId ??
            s.snapshot.activeSessionId ??
            s.visibleDraftSession?.id ??
            s.orderedIds[0];
          if (!curId) return;
          dismissPeek();
          s.moveCursor(curId, 1);
        },
      },
      {
        id: "sidebar.cursor-up",
        title: "上一个会话",
        category: "导航",
        defaultBindings: ["k", "arrowup"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: true,
        when: (ctx) =>
          canRunRowAction(ctx) && sidebarCmdRef.current.orderedIds.length > 0,
        run: () => {
          const s = sidebarCmdRef.current;
          const curId =
            getFocusedSessionId() ??
            s.effectiveCursorId ??
            s.snapshot.activeSessionId ??
            s.visibleDraftSession?.id ??
            s.orderedIds[0];
          if (!curId) return;
          dismissPeek();
          s.moveCursor(curId, -1);
        },
      },
      {
        id: "sidebar.open-session",
        title: "打开焦点会话",
        category: "会话",
        defaultBindings: ["enter"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) => canRunRowAction(ctx) && isSessionRowFocused(),
        run: () => {
          const s = sidebarCmdRef.current;
          const focusedId = getFocusedSessionId();
          if (
            focusedId &&
            (s.visibleDraftSession?.id === focusedId ||
              s.snapshot.draftSession?.id === focusedId)
          ) {
            dismissPeek();
            s.setCursor(focusedId);
            s.onSelectTab("sessions");
            s.onFocusComposer?.();
            return;
          }
          const target = resolveTargetSession();
          if (!target) return;
          dismissPeek();
          s.setCursor(target.id);
          s.onSelectSession(target.id);
        },
      },
      {
        id: "sidebar.peek",
        title: "预览焦点会话 (Peek)",
        category: "会话",
        defaultBindings: ["space"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) =>
          canRunRowAction(ctx) &&
          isSessionRowFocused() &&
          Boolean(resolveTargetSession()),
        run: () => {
          const target = resolveTargetSession();
          if (!target) return;
          const now = Date.now();
          const currentId = peekRef.current?.session.id ?? null;
          const res = resolveSpacePeekDown(currentId, target.id, now);
          if (spaceHoldTimerRef.current !== null) {
            window.clearTimeout(spaceHoldTimerRef.current);
            spaceHoldTimerRef.current = null;
          }
          spacePressRef.current = res.press;
          if (res.action === "close") {
            setPeek(null);
            return;
          }
          const rowEl = listRef.current?.querySelector<HTMLElement>(
            `[data-session-id="${CSS.escape(target.id)}"]`,
          );
          const rect = rowEl?.getBoundingClientRect();
          if (!rect) {
            spacePressRef.current = null;
            return;
          }
          setPeek({
            session: target,
            top: rect.top,
            left: rect.right + 10,
            source: "keyboard",
            holdMode: false,
          });
          spaceHoldTimerRef.current = window.setTimeout(() => {
            spaceHoldTimerRef.current = null;
            const updated = resolveSpacePeekHold(
              spacePressRef.current,
              Date.now(),
              SPACE_PEEK_HOLD_MS,
            );
            spacePressRef.current = updated;
            if (updated?.holdMode) {
              setPeek((c) =>
                c &&
                c.session.id === updated.sessionId &&
                c.source === "keyboard"
                  ? { ...c, holdMode: true }
                  : c,
              );
            }
          }, SPACE_PEEK_HOLD_MS);
        },
      },
      {
        id: "sidebar.archive",
        title: "归档 / 恢复焦点会话",
        category: "会话",
        defaultBindings: ["e"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) => canRunRowAction(ctx) && Boolean(resolveTargetSession()),
        run: () => {
          const target = resolveTargetSession();
          if (!target) return;
          dismissPeek();
          if (target.archived) sidebarCmdRef.current.restoreSession(target.id);
          else void sidebarCmdRef.current.runArchive(target);
        },
      },
      {
        id: "sidebar.pin",
        title: "置顶 / 取消置顶焦点会话",
        category: "会话",
        defaultBindings: ["p"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) => canRunRowAction(ctx) && Boolean(resolveTargetSession()),
        run: () => {
          const target = resolveTargetSession();
          if (!target) return;
          sidebarCmdRef.current.onPinToggle(target.id);
        },
      },
      {
        id: "sidebar.fork",
        title: "分叉焦点会话",
        category: "会话",
        defaultBindings: ["f"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) => canRunRowAction(ctx) && Boolean(resolveTargetSession()),
        run: () => {
          const target = resolveTargetSession();
          if (!target) return;
          const s = sidebarCmdRef.current;
          if (
            hasCompletedTurn(target, s.snapshot.messagesBySession[target.id])
          ) {
            void s.bridge.forkSession(target.id);
          }
        },
      },
      {
        id: "sidebar.rename",
        title: "重命名焦点会话",
        category: "会话",
        defaultBindings: ["f2"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) => canRunRowAction(ctx) && Boolean(resolveTargetSession()),
        run: () => {
          const target = resolveTargetSession();
          if (!target) return;
          dismissPeek();
          setRenamingId(target.id);
        },
      },
    ];

    return kb.registerCommands(cmds);
  }, [kb.registerCommands, dismissPeek]);

  const filterKey =
    getCommandPrimaryBinding(kb.commands, "sidebar.filter", kb.isMac, "/") ??
    "/";
  const settingsKey =
    getCommandPrimaryBinding(kb.commands, "app.settings", kb.isMac, "mod+,") ??
    "";
  const handleClearFilterAndScope = () => {
    setFilterText("");
    setFilterOpen(false);
    setHostScope("all");
  };

  const handleEmptyCreate = () => {
    const target =
      visibleHosts.find((h) => h.id === effectiveScope) ??
      visibleHosts.find((h) => h.status === "online") ??
      visibleHosts[0];
    if (!target) return;
    if (target.projects[0]) onCreateSession(target.id, target.projects[0]);
    else if (onPickProjectFolder) onPickProjectFolder(target.id);
    else void bridge.createWorkspace(target.id);
  };

  const sameWs = (s: SessionItem) =>
    Boolean(
      dragSrc &&
      dragSrc.id !== s.id &&
      dragSrc.hostId === s.hostId &&
      dragSrc.project === s.project,
    );
  const projectDrag: RowDragHandlers = {
    onStart: (s, e) => {
      setDragSrc({ id: s.id, hostId: s.hostId, project: s.project });
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", s.id);
    },
    onOver: (s, e) => {
      if (!sameWs(s)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (dragOverId !== s.id) setDragOverId(s.id);
    },
    onLeave: (sid) => setDragOverId((c) => (c === sid ? null : c)),
    onDrop: (s, e) => {
      e.preventDefault();
      if (dragSrc && sameWs(s))
        void bridge.reorderSessionInWorkspace(s.project, dragSrc.id, s.id);
      setDragSrc(null);
      setDragOverId(null);
    },
    onEnd: () => {
      setDragSrc(null);
      setDragOverId(null);
    },
  };
  const noopDrag: RowDragHandlers = {
    onStart: () => {},
    onOver: () => {},
    onLeave: () => {},
    onDrop: () => {},
    onEnd: () => {},
  };

  const renderRow = (s: SessionItem, allowDrag: boolean) => (
    <SidebarRow
      key={s.id}
      session={s}
      active={s.id === snapshot.activeSessionId}
      isCursor={effectiveCursorId === s.id}
      isPrimaryFocus={primaryFocusId === s.id}
      isPeeking={peek?.session.id === s.id}
      groupBy={groupBy}
      isRenaming={renamingId === s.id}
      draggable={allowDrag}
      isDragOver={allowDrag && dragOverId === s.id}
      onSelect={(id) => {
        setCursor(id);
        onSelectSession(id);
      }}
      onFocusRow={setCursor}
      onMoveCursor={(d) => moveCursor(s.id, d)}
      onRequestArchive={(item) => void runArchive(item)}
      onRestore={(item) => restoreSession(item.id)}
      onPinToggle={onPinToggle}
      onFork={(item) => {
        if (hasCompletedTurn(item, snapshot.messagesBySession[item.id]))
          void bridge.forkSession(item.id);
      }}
      onStartRename={(id) => {
        dismissPeek();
        setRenamingId(id);
      }}
      onCommitRename={(id, title) => {
        setRenamingId(null);
        void bridge.renameSession(id, title);
      }}
      onCancelRename={() => setRenamingId(null)}
      onOpenContextMenu={(item, x, y) => {
        dismissPeek();
        setContextMenu({
          session: item,
          x,
          y,
          hasCompletedTurn: hasCompletedTurn(
            item,
            snapshot.messagesBySession[item.id],
          ),
        });
      }}
      onShowPeek={(item, rect, source) => {
        if (source === "hover") {
          setPeek((c) =>
            c && c.source === "keyboard"
              ? c
              : { session: item, top: rect.top, left: rect.right + 10, source },
          );
          return;
        }
        setPeek({
          session: item,
          top: rect.top,
          left: rect.right + 10,
          source,
        });
      }}
      onHidePeek={(sid, onlySource) => dismissPeek(sid, onlySource)}
      drag={allowDrag ? projectDrag : noopDrag}
    />
  );

  return (
    <aside
      className="sidebar"
      data-testid="sidebar"
      data-focus-region="sidebar"
    >
      <div className="sidebar-tabs" role="tablist" aria-label="一级视图">
        <button
          type="button"
          role="tab"
          aria-selected={primaryTab === "sessions"}
          className={`sidebar-tab ${primaryTab === "sessions" ? "active" : ""}`}
          onClick={() => onSelectTab("sessions")}
        >
          <MessageSquare size={13} />
          <span>会话</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={primaryTab === "work"}
          className={`sidebar-tab ${primaryTab === "work" ? "active" : ""}`}
          onClick={() => onSelectTab("work")}
        >
          <Briefcase size={13} />
          <span>Work</span>
        </button>
      </div>
      <HostScopeHeader
        hosts={snapshot.hosts}
        hostScope={effectiveScope}
        onChangeHostScope={setHostScope}
        onCreateSession={onCreateSession}
        hiddenHostIds={snapshot.hiddenHostIds}
        onUnhideHost={(id) => void bridge.unhideHost(id)}
      />
      <div className="sidebar-controls">
        <div className="segmented-mini" role="group" aria-label="会话分组方式">
          <button
            type="button"
            className={groupBy === "status" ? "active" : ""}
            onClick={() => setGroupBy("status")}
          >
            按状态
          </button>
          <button
            type="button"
            className={groupBy === "project" ? "active" : ""}
            onClick={() => setGroupBy("project")}
          >
            按项目
          </button>
        </div>
        <button
          type="button"
          className={`icon-btn icon-btn-sm ${filterOpen ? "active" : ""}`}
          onClick={() => {
            setFilterOpen((v) => !v);
            if (!filterOpen)
              requestAnimationFrame(() => filterRef.current?.focus());
          }}
          aria-label="筛选会话"
          title={`筛选 (${filterKey})`}
        >
          <Filter size={13} />
        </button>
      </div>
      {filterOpen && (
        <div className="sidebar-filter-box">
          <input
            ref={filterRef}
            type="text"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (filterText) setFilterText("");
                else setFilterOpen(false);
              }
            }}
            placeholder="筛选会话、项目或分支…"
            className="sidebar-filter-input"
            aria-label="筛选会话"
          />
          {filterText && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={() => setFilterText("")}
              aria-label="清空筛选"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}
      <div
        className="session-scroll"
        ref={listRef}
        onScroll={() => {
          dismissPeek();
          setContextMenu(null);
        }}
      >
        {visibleDraftSession && (
          <div
            className="draft-session-section"
            data-testid="draft-session-section"
          >
            <SidebarRow
              key={visibleDraftSession.id}
              session={visibleDraftSession}
              active={snapshot.activeSessionId === null}
              isCursor={effectiveCursorId === visibleDraftSession.id}
              isPrimaryFocus={primaryFocusId === visibleDraftSession.id}
              isPeeking={false}
              groupBy={groupBy}
              isRenaming={false}
              draggable={false}
              isDragOver={false}
              onSelect={() => {
                setCursor(visibleDraftSession.id);
                onSelectTab("sessions");
                onFocusComposer?.();
              }}
              onFocusRow={setCursor}
              onMoveCursor={(d) => moveCursor(visibleDraftSession.id, d)}
              onRequestArchive={() => {}}
              onRestore={() => {}}
              onPinToggle={() => {}}
              onStartRename={() => {}}
              onCommitRename={() => {}}
              onCancelRename={() => {}}
              onOpenContextMenu={() => {}}
              onShowPeek={() => {}}
              onHidePeek={() => {}}
              drag={noopDrag}
            />
          </div>
        )}
        {activeSessions.length === 0 ? (
          hiddenByFilterCount > 0 ? (
            <div className="sidebar-empty" data-empty-kind="filtered">
              <span className="sidebar-empty-icon" aria-hidden="true">
                <Filter size={15} />
              </span>
              <span className="sidebar-empty-title">
                当前条件隐藏了 {hiddenByFilterCount} 条会话
              </span>
              <span className="sidebar-empty-desc">
                调整筛选关键词或切换节点范围即可恢复显示
              </span>
              <button
                type="button"
                className="sidebar-empty-btn"
                onClick={handleClearFilterAndScope}
              >
                清除筛选并查看全部节点
              </button>
            </div>
          ) : archivedSessions.length > 0 ? (
            <div
              className="sidebar-empty sidebar-empty-compact"
              data-empty-kind="archived-only"
            >
              <span className="sidebar-empty-title">
                当前无活跃会话 · 已归档 {archivedSessions.length} 条
              </span>
              <div className="sidebar-empty-actions">
                <button
                  type="button"
                  className="sidebar-empty-btn"
                  onClick={() => setArchivedOpen((v) => !v)}
                >
                  {showArchived ? "收起已归档" : "展开已归档"}
                </button>
                <button
                  type="button"
                  className="sidebar-empty-btn sidebar-empty-btn-primary"
                  onClick={handleEmptyCreate}
                >
                  <Plus size={12} />
                  <span>新建会话</span>
                </button>
              </div>
            </div>
          ) : hasFilterOrScope && visibleTotalCount > 0 ? (
            <div className="sidebar-empty" data-empty-kind="filtered">
              <span className="sidebar-empty-icon" aria-hidden="true">
                <Filter size={15} />
              </span>
              <span className="sidebar-empty-title">当前条件未匹配到会话</span>
              <button
                type="button"
                className="sidebar-empty-btn"
                onClick={handleClearFilterAndScope}
              >
                清除筛选并查看全部节点
              </button>
            </div>
          ) : (
            <div className="sidebar-empty" data-empty-kind="zero">
              <span className="sidebar-empty-icon" aria-hidden="true">
                <MessageSquare size={16} />
              </span>
              <span className="sidebar-empty-title">暂无会话</span>
              <span className="sidebar-empty-desc">
                在当前节点发起新会话以开始协作
              </span>
              <button
                type="button"
                className="sidebar-empty-btn sidebar-empty-btn-primary"
                onClick={handleEmptyCreate}
              >
                <Plus size={12} />
                <span>新建会话</span>
              </button>
            </div>
          )
        ) : (
          grouped.map((g) => (
            <div key={g.key} className="session-group">
              <div className="session-group-head">
                <span className="session-group-title">{g.label}</span>
                <span className="session-group-right">
                  <span className="tnum">{g.items.length}</span>
                  {groupBy === "project" && g.hostId && g.project && (
                    <button
                      type="button"
                      className="icon-btn group-add-btn"
                      disabled={g.hostOffline}
                      onClick={() => {
                        if (g.hostId && g.project)
                          onCreateSession(g.hostId, g.project);
                      }}
                      aria-label={`在 ${g.label} 新建会话`}
                      title={g.hostOffline ? "节点离线" : "新建会话"}
                    >
                      <Plus size={12} />
                    </button>
                  )}
                </span>
              </div>
              {g.items.map((s) => renderRow(s, groupBy === "project"))}
            </div>
          ))
        )}
        {archivedSessions.length > 0 && (
          <div className="archived-section" data-testid="archived-section">
            <button
              type="button"
              className="archived-toggle"
              aria-expanded={showArchived}
              onClick={() => setArchivedOpen((v) => !v)}
            >
              {showArchived ? (
                <ChevronDown size={13} />
              ) : (
                <ChevronRight size={13} />
              )}
              <span>已归档 ({archivedSessions.length})</span>
            </button>
            {showArchived && (
              <div className="archived-list">
                {archivedSessions.map((s) => renderRow(s, false))}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="sidebar-footer">
        <button
          type="button"
          className="settings-trigger"
          onClick={onOpenSettings}
          data-testid="unified-settings-trigger"
          aria-label="打开设置"
          title={settingsKey ? `设置 (${settingsKey})` : "设置"}
        >
          <Settings size={13} />
          <span>设置</span>
        </button>
      </div>
      {contextMenu && (
        <SessionContextMenu
          menu={contextMenu}
          onClose={() => setContextMenu(null)}
          onRename={(s) => setRenamingId(s.id)}
          onTogglePin={(s) => onPinToggle(s.id)}
          onFork={(s) => void bridge.forkSession(s.id)}
          onStopRun={(s) => void bridge.stopSession(s.id)}
          onArchive={(s) => void runArchive(s)}
          onRestore={(s) => restoreSession(s.id)}
        />
      )}
      {peek && !contextMenu && (
        <SessionPeekCard
          peek={peek}
          messages={snapshot.messagesBySession[peek.session.id] ?? []}
        />
      )}
      {archiveConfirm && (
        <ArchiveConfirmModal
          session={archiveConfirm}
          onCancel={() => setArchiveConfirm(null)}
          onConfirm={(s) => void runArchive(s, true)}
        />
      )}
      {undoToast && (
        <UndoToast
          toast={undoToast}
          onUndo={restoreSession}
          onDismiss={() => setUndoToast(null)}
        />
      )}
    </aside>
  );
}
