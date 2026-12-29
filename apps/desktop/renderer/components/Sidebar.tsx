import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Compass,
  Copy,
  FileDiff,
  Filter,
  Folder,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  FolderTree,
  GitBranch,
  GitFork,
  MessageSquare,
  MoreHorizontal,
  Network,
  Plus,
  RotateCcw,
  Send,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import {
  isInternalMetisControlCwd,
  isLikelyManagedWorktreePath,
  normalizeWorkspacePath,
  openLocalDirectory,
  pathBaseName,
  sameWorkspacePath,
  workspaceGitKey,
} from "../bridge/path-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import { isHostConnecting } from "./host-status-utils";
import { buildUnifiedAttentionItems } from "./attention-summary";
import {
  collectHostWorkMap,
  extractWorkWorkspaces,
} from "./bridge-view-utils";
import type {
  ActiveWorkspaceContext,
  CanvasMode,
  DesktopSnapshot,
  DraftGitConfig,
  HostNode,
  MessageItem,
  PrimaryTab,
  SessionGroupBy,
  SessionItem,
  WorkId,
  WorkRecordDto,
  WorkspaceEntry,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "../bridge/types";
import { useKeyboard, useRegisterOverlay } from "../keyboard/context";
import {
  getCommandPrimaryBinding,
  resolveSpacePeekDown,
  resolveSpacePeekHold,
  resolveSpacePeekUp,
  SPACE_PEEK_HOLD_MS,
  type SpacePeekPressState,
} from "../keyboard/registry";
import type { CommandDefinition } from "../keyboard/types";
import {
  buildWorkBindingsByHostMap,
  hasArchivedAncestor,
  isAttachedSubagent,
  isSidebarSessionVisible,
  isSubtreeBusy,
} from "../bridge/session-tree";
import { ArchiveConfirmModal } from "./ArchiveConfirmModal";
import { HostScopeHeader } from "./HostScopeHeader";
import { WorkStatusMark } from "./WorkStatusMark";
import {
  WORK_STATUS_LABEL,
  formatWorkAccessibleLabel,
  formatWorkRoleLabel,
  resolveRecommendedRoleIdForWork,
} from "./work-view-utils";
import {
  SessionContextMenu,
  type ContextMenuState,
} from "./SessionContextMenu";
import { resolveSessionCapabilities } from "./fork-rewind-utils";
import { SessionPeekCard, type PeekState } from "./SessionPeekCard";
import { type SettingsTab } from "./SettingsModal";
import { SidebarRow, type RowDragHandlers } from "./SidebarRow";
import {
  buildSubagentForest,
  computeSubtreeUrgentStatus,
  countSubtreeBusySessions,
  filterForestByQuery,
  flattenVisibleSubagents,
  isSubagentSession,
  matchesSessionQuery,
  selectVisibleSubagentChildren,
  sortSessionsByPriority,
  type SubagentExpandOptions,
  type SubagentForest,
  type SubagentSummary,
  type SubtreeUrgentStatus,
} from "./sidebar-subagent-utils";
import {
  computeWorkspaceSessionStats,
  resolveHostWorkspaceEntry,
  WorkspaceRemoveConfirmModal,
  type WorkspaceRemoveModalState,
} from "./WorkspaceRemoveConfirmModal";

const COLLAPSED_NODES_STORAGE_KEY = "metis:sidebar:collapsed-nodes";
const LIVE_STRIP_MAX_ITEMS = 5;
export const INDEPENDENT_RECENT_VISIBLE_LIMIT = 6;

export function effectiveWorkBinding(
  session: Pick<SessionItem, "id" | "isDraft" | "pendingWorkId" | "workId">,
  hostBindings: Readonly<Record<string, WorkId>>,
): WorkId | undefined {
  if (session.isDraft) {
    return session.pendingWorkId || undefined;
  }
  return hostBindings[session.id] ?? session.workId;
}

export interface IndependentSessionsPartition {
  readonly visible: readonly SessionItem[];
  readonly older: readonly SessionItem[];
  readonly autoExpandOlder: boolean;
}

export function partitionIndependentSessions(
  sessions: readonly SessionItem[],
  forest: SubagentForest,
  opts: {
    readonly activeSessionAncestorIds: ReadonlySet<string>;
    readonly hasFilterQuery: boolean;
    readonly limit?: number;
  },
): IndependentSessionsPartition {
  const limit = opts.limit ?? INDEPENDENT_RECENT_VISIBLE_LIMIT;
  const visible: SessionItem[] = [];
  const older: SessionItem[] = [];
  let recentIdleCount = 0;

  for (const s of sessions) {
    const urgent = computeSubtreeUrgentStatus([s], forest);
    const isActiveOrPending =
      Boolean(s.isDraft) ||
      s.status === "running" ||
      s.status === "approval" ||
      s.status === "question" ||
      urgent === "approval" ||
      urgent === "running";
    if (isActiveOrPending) {
      visible.push(s);
    } else if (recentIdleCount < limit) {
      visible.push(s);
      recentIdleCount += 1;
    } else {
      older.push(s);
    }
  }

  const autoExpandOlder =
    older.length > 0 &&
    (opts.hasFilterQuery ||
      older.some((s) => opts.activeSessionAncestorIds.has(s.id)));

  return { visible, older, autoExpandOlder };
}

export interface SidebarWorkspaceMatchCandidate {
  readonly hostId: string;
  readonly project: string;
  readonly cwd?: string;
  readonly worktreePaths?: readonly string[];
}

export function resolveSidebarWorkspaceKeyForWork(opts: {
  readonly hostId: string;
  readonly work: WorkRecordDto;
  readonly mountCwd?: string | null;
  readonly bridgeWorkspaces?: readonly string[];
  readonly candidates: readonly SidebarWorkspaceMatchCandidate[];
}): string | null {
  const { hostId, work, mountCwd, bridgeWorkspaces, candidates } = opts;
  const hostCandidates = candidates.filter((c) => c.hostId === hostId);
  if (hostCandidates.length === 0) return null;

  // 1. Path-first match: prefer canonical mountCwd against registered workspace cwd or linked worktrees.
  const cleanMountCwd = mountCwd?.trim() || "";
  if (cleanMountCwd) {
    for (const candidate of hostCandidates) {
      if (candidate.cwd && sameWorkspacePath(candidate.cwd, cleanMountCwd)) {
        return `${hostId}::${candidate.project.toLowerCase()}`;
      }
      if (
        candidate.worktreePaths?.some((wtPath) =>
          sameWorkspacePath(wtPath, cleanMountCwd),
        )
      ) {
        return `${hostId}::${candidate.project.toLowerCase()}`;
      }
    }
  }

  // 2. Name match: fall back to work projectKey / traits.workspaces / bridge workspaces.
  const candidateKeys = new Set(
    hostCandidates.map((c) => `${hostId}::${c.project.toLowerCase()}`),
  );
  const candidateNames = new Set<string>();
  for (const name of extractWorkWorkspaces(work)) {
    const trimmed = name.trim();
    if (trimmed) candidateNames.add(trimmed);
  }
  for (const name of bridgeWorkspaces ?? []) {
    const trimmed = name.trim();
    if (trimmed) candidateNames.add(trimmed);
  }
  for (const name of candidateNames) {
    const key = `${hostId}::${name.toLowerCase()}`;
    if (candidateKeys.has(key)) {
      return key;
    }
  }

  // 3. Anti-vanish fallback: unmatched works always stay visible under 「未绑定目录」.
  return null;
}

function getLiveStripPriority(status: SessionItem["status"]): number {
  if (status === "approval") return 0;
  if (status === "question") return 1;
  return 2;
}

export interface OpenCreateWorktreeTarget {
  readonly hostId: string;
  readonly hostName: string;
  readonly isLocalHost: boolean;
  readonly repoName: string;
  readonly repoCwd: string;
}

export interface RequestRemoveWorktreeTarget {
  readonly hostId: string;
  readonly hostName: string;
  readonly repoName: string;
  readonly repoRoot: string;
  readonly worktree: WorkspaceGitWorktreeEntry;
}

export interface SidebarProps {
  snapshot: DesktopSnapshot;
  canvasMode?: CanvasMode;
  primaryTab?: PrimaryTab;
  /** @deprecated Archive view is retired in Wave 3; retained for Wave-2 App.tsx compatibility. */
  archiveViewOpen?: boolean;
  selectedWorkId?: WorkId | null;
  selectedWorkHostId?: string | null;
  /** @deprecated Sidebar always renders the unified workspace hierarchy tree. */
  defaultGroupBy?: SessionGroupBy;
  /** Optional controlled host scope; falls back to local state ("all") when omitted. */
  hostScope?: string;
  onChangeHostScope?: (scope: string) => void;
  onHostScopeChange?: (scope: string) => void;
  /** Optional authoritative decision queue count; falls back to unifiedAttention.totalCount. */
  decisionQueueCount?: number;
  onSelectTab: (tab: PrimaryTab) => void;
  onSelectWorkLedger?: () => void;
  onQuickNewWork?: () => void;
  onQuickDispatch?: () => void;
  onSelectWorkId?: (workId: WorkId, hostId?: string) => void;
  onFocusWorkspaceInGraph?: (projectKey: string) => void;
  focusedGraphProject?: string | null;
  onFocusLiveActivityInGraph?: () => void;
  onCreateWorkSession?: (
    work: WorkRecordDto,
    cwd?: string | null,
    hostIdOverride?: string,
    explicitRoleId?: string | null,
  ) => void | Promise<void>;
  /** @deprecated Capability packs are retired; retained for Wave-2 App.tsx compatibility. */
  onOpenPacks?: () => void;
  /** @deprecated Capability packs are retired; retained for Wave-2 App.tsx compatibility. */
  installedPacksCount?: number;
  /** @deprecated Archive view is retired; retained for Wave-2 App.tsx compatibility. */
  onOpenArchiveView?: () => void;
  onSelectSession: (id: string) => void;
  /** Optional custom session delete callback; defaults to bridge.deleteSession (5s undoable). */
  onDeleteSession?: (id: string) => void;
  /** @deprecated Retained for Wave-2 App.tsx compatibility. */
  onArchiveToggle?: (id: string) => void;
  /** @deprecated Retained for Wave-2 App.tsx compatibility. */
  onDismissUndoArchive?: () => void;
  onCreateSession: (hostId: string, project: string) => void;
  onCreateSessionInWorktree?: (
    hostId: string,
    project: string,
    draftGit: DraftGitConfig,
  ) => void;
  onOpenCreateWorktree?: (target: OpenCreateWorktreeTarget) => void;
  onRequestRemoveWorktree?: (target: RequestRemoveWorktreeTarget) => void;
  onOpenWorkspaceFiles?: (ctx: ActiveWorkspaceContext) => void;
  onOpenWorkspaceDiff?: (ctx: ActiveWorkspaceContext) => void;
  onPickProjectFolder?: (hostId: string) => void;
  onFocusComposer?: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  cursorSessionId?: string | null;
  onCursorChange?: (id: string | null) => void;
}

interface WorktreeTreeNode {
  readonly nodeId: string;
  readonly worktree: WorkspaceGitWorktreeEntry;
  readonly label: string;
  readonly branchLabel: string;
  readonly sessions: SessionItem[];
  readonly draft: SessionItem | null;
  readonly urgentStatus: SubtreeUrgentStatus;
  readonly busyCount: number;
}

interface WorkspaceTreeNode {
  readonly nodeId: string;
  readonly key: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly isLocalHost: boolean;
  readonly hostOffline: boolean;
  readonly project: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly pathMissing?: boolean;
  readonly isGitRepo: boolean;
  readonly isThreeLevel: boolean;
  readonly totalSessionCount: number;
  readonly urgentStatus: SubtreeUrgentStatus;
  readonly flatSessions: SessionItem[];
  readonly flatDraft: SessionItem | null;
  readonly worktrees: WorktreeTreeNode[];
  readonly pendingWorktreeDraft: SessionItem | null;
}

type VisibleTreeNode =
  | {
      readonly kind: "live";
      readonly id: string;
      readonly parentId: null;
      readonly session: SessionItem;
      readonly hostId: string;
      readonly hostName: string;
      readonly isLocalHost: boolean;
      readonly hostOffline: boolean;
      readonly project: string;
      readonly isGitRepo: boolean;
    }
  | {
      readonly kind: "workspace";
      readonly id: string;
      readonly parentId: null;
      readonly firstChildId: string | null;
      readonly isCollapsed: boolean;
      readonly autoSig: string;
      readonly hasChildren: boolean;
      readonly hostId: string;
      readonly hostName: string;
      readonly isLocalHost: boolean;
      readonly hostOffline: boolean;
      readonly project: string;
      readonly cwd?: string;
      readonly isGitRepo: boolean;
    }
  | {
      readonly kind: "work";
      readonly id: string;
      readonly parentId: string;
      readonly firstChildId: string | null;
      readonly isCollapsed: boolean;
      readonly workSessionsKey: string;
      readonly workAutoSig: string;
      readonly hasChildren: boolean;
      readonly work: WorkRecordDto;
      readonly hostId: string;
      readonly hostName: string;
      readonly isLocalHost: boolean;
      readonly hostOffline: boolean;
      readonly project: string;
      readonly repoCwd?: string;
      readonly isGitRepo: boolean;
    }
  | {
      readonly kind: "unmounted";
      readonly id: string;
      readonly parentId: null;
      readonly firstChildId: string | null;
      readonly isCollapsed: boolean;
      readonly autoSig: string;
      readonly hasChildren: boolean;
      readonly hostId: string;
      readonly hostName: string;
      readonly isLocalHost: boolean;
      readonly hostOffline: boolean;
      readonly project: string;
      readonly isGitRepo: boolean;
    }
  | {
      readonly kind: "worktree";
      readonly id: string;
      readonly parentId: string;
      readonly firstChildId: string | null;
      readonly isCollapsed: boolean;
      readonly hasChildren: boolean;
      readonly hostId: string;
      readonly hostName: string;
      readonly isLocalHost: boolean;
      readonly hostOffline: boolean;
      readonly project: string;
      readonly repoCwd?: string;
      readonly isGitRepo: boolean;
      readonly worktree: WorkspaceGitWorktreeEntry;
    }
  | {
      readonly kind: "session";
      readonly id: string;
      readonly parentId: string | null;
      readonly workspaceNodeId?: string;
      readonly worktreeNodeId?: string;
      readonly isDraft: boolean;
      readonly session: SessionItem;
      readonly hasSubagents: boolean;
      readonly isSubagentExpanded: boolean;
      readonly firstSubagentId: string | null;
      readonly hostId: string;
      readonly hostName: string;
      readonly isLocalHost: boolean;
      readonly hostOffline: boolean;
      readonly project: string;
      readonly repoCwd?: string;
      readonly isGitRepo: boolean;
      readonly worktree?: WorkspaceGitWorktreeEntry;
    };

interface WorkspaceGroupMenuState {
  readonly groupKey: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly project: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly pathMissing?: boolean;
  readonly isGitRepo: boolean;
  readonly isLocal: boolean;
  readonly hostOffline: boolean;
  readonly x: number;
  readonly y: number;
}

interface WorktreeRowMenuState {
  readonly nodeId: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly isLocal: boolean;
  readonly hostOffline: boolean;
  readonly repoName: string;
  readonly repoRoot: string;
  readonly worktree: WorkspaceGitWorktreeEntry;
  readonly busyCount: number;
  readonly x: number;
  readonly y: number;
}

interface WorkspaceUndoToastState {
  readonly id: string;
  readonly hostId: string;
  readonly project: string;
  readonly cwd?: string;
  readonly error?: string;
}

function loadCollapsedNodes(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(COLLAPSED_NODES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((x): x is string => typeof x === "string"));
    }
  } catch {
    // Ignore storage read failures in restricted environments
  }
  return new Set();
}

function saveCollapsedNodes(nodes: ReadonlySet<string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      COLLAPSED_NODES_STORAGE_KEY,
      JSON.stringify(Array.from(nodes)),
    );
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

function WorkspaceGroupMenu({
  menu,
  onClose,
  onCreateSession,
  onFocusInGraph,
  onOpenFiles,
  onOpenDiff,
  onOpenCreateWorktree,
  onRemove,
}: {
  menu: WorkspaceGroupMenuState;
  onClose: () => void;
  onCreateSession: () => void;
  onFocusInGraph?: () => void;
  onOpenFiles?: () => void;
  onOpenDiff?: () => void;
  onOpenCreateWorktree?: () => void;
  onRemove: () => void;
}) {
  useRegisterOverlay(true);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
    setPos({
      left: Math.min(Math.max(pad, menu.x), maxLeft),
      top: Math.min(Math.max(pad, menu.y), maxTop),
    });
  }, [menu.x, menu.y]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const canRemove = Boolean(menu.workspaceId) && !menu.hostOffline;
  const removeDisabledReason = menu.hostOffline
    ? "节点离线，重连后可移除"
    : !menu.workspaceId
      ? "未找到对应的已注册工作区记录"
      : undefined;
  const showCreateWorktree = Boolean(
    menu.isGitRepo && menu.cwd && !menu.hostOffline && onOpenCreateWorktree,
  );

  return (
    <div
      ref={menuRef}
      className="session-context-menu workspace-group-menu"
      role="menu"
      aria-label={`项目「${menu.project}」操作菜单`}
      data-testid="workspace-group-menu"
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        className="popover-item"
        disabled={menu.hostOffline}
        title={menu.hostOffline ? "节点离线" : undefined}
        onClick={() => {
          onClose();
          onCreateSession();
        }}
      >
        <span className="menu-item-label">
          <Plus size={13} />
          <span>新建会话</span>
        </span>
      </button>

      {onFocusInGraph && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          data-testid="workspace-menu-focus-graph"
          onClick={() => {
            onClose();
            onFocusInGraph();
          }}
        >
          <span className="menu-item-label">
            <Network size={13} />
            <span>在全局图谱中查看</span>
          </span>
        </button>
      )}

      {onOpenFiles && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          disabled={menu.hostOffline || !menu.cwd}
          title={
            menu.hostOffline
              ? "节点离线"
              : !menu.cwd
                ? "暂无路径信息"
                : undefined
          }
          onClick={() => {
            onClose();
            onOpenFiles();
          }}
        >
          <span className="menu-item-label">
            <FolderTree size={13} />
            <span>浏览文件</span>
          </span>
          <kbd className="kbd mono">O</kbd>
        </button>
      )}

      {menu.isGitRepo && onOpenDiff && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          disabled={menu.hostOffline || !menu.cwd}
          title={
            menu.hostOffline
              ? "节点离线"
              : !menu.cwd
                ? "暂无路径信息"
                : undefined
          }
          onClick={() => {
            onClose();
            onOpenDiff();
          }}
        >
          <span className="menu-item-label">
            <FileDiff size={13} />
            <span>查看 Git Diff</span>
          </span>
        </button>
      )}

      {showCreateWorktree && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          onClick={() => {
            onClose();
            onOpenCreateWorktree?.();
          }}
        >
          <span className="menu-item-label">
            <GitFork size={13} />
            <span>新建 Worktree…</span>
          </span>
        </button>
      )}

      <button
        type="button"
        role="menuitem"
        className="popover-item"
        disabled={!menu.cwd}
        title={menu.cwd ? menu.cwd : "暂无路径信息"}
        onClick={() => {
          onClose();
          if (menu.cwd) void writeClipboardText(menu.cwd);
        }}
      >
        <span className="menu-item-label">
          <Copy size={13} />
          <span>复制路径</span>
        </span>
      </button>

      {menu.isLocal && menu.cwd && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          onClick={() => {
            onClose();
            if (menu.cwd) void openLocalDirectory(menu.cwd);
          }}
        >
          <span className="menu-item-label">
            <FolderOpen size={13} />
            <span>打开目录</span>
          </span>
        </button>
      )}

      <div className="popover-sep" role="separator" />

      <span className="menu-item-tooltip-wrap" title={removeDisabledReason}>
        <button
          type="button"
          role="menuitem"
          className="popover-item workspace-menu-remove-item"
          disabled={!canRemove}
          aria-disabled={!canRemove}
          onClick={() => {
            if (!canRemove) return;
            onClose();
            onRemove();
          }}
        >
          <span className="menu-item-label">
            <FolderMinus size={13} />
            <span>从列表移除</span>
          </span>
        </button>
      </span>
    </div>
  );
}

function WorktreeRowMenu({
  menu,
  onClose,
  onCreateSession,
  onOpenFiles,
  onOpenDiff,
  onRequestRemove,
}: {
  menu: WorktreeRowMenuState;
  onClose: () => void;
  onCreateSession: () => void;
  onOpenFiles?: () => void;
  onOpenDiff?: () => void;
  onRequestRemove?: () => void;
}) {
  useRegisterOverlay(true);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
    setPos({
      left: Math.min(Math.max(pad, menu.x), maxLeft),
      top: Math.min(Math.max(pad, menu.y), maxTop),
    });
  }, [menu.x, menu.y]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const wtPath = menu.worktree.path;
  const label = menu.worktree.isMain
    ? "主仓"
    : menu.worktree.branch || pathBaseName(wtPath) || wtPath;
  const canRemove =
    !menu.worktree.isMain &&
    !menu.hostOffline &&
    menu.busyCount === 0 &&
    Boolean(onRequestRemove);
  const removeDisabledReason = menu.hostOffline
    ? "节点离线，重连后可操作"
    : menu.busyCount > 0
      ? "该 Worktree 有运行中或待处理会话，请先停止"
      : !onRequestRemove
        ? "当前暂不支持移除此 Worktree"
        : undefined;

  return (
    <div
      ref={menuRef}
      className="session-context-menu worktree-row-menu"
      role="menu"
      aria-label={`Worktree「${label}」操作菜单`}
      data-testid="worktree-row-menu"
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        className="popover-item"
        disabled={menu.hostOffline}
        title={menu.hostOffline ? "节点离线" : undefined}
        onClick={() => {
          onClose();
          onCreateSession();
        }}
      >
        <span className="menu-item-label">
          <Plus size={13} />
          <span>
            {menu.worktree.isMain ? "新建会话" : "在此 Worktree 新建会话"}
          </span>
        </span>
      </button>

      {onOpenFiles && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          disabled={menu.hostOffline || !wtPath}
          title={
            menu.hostOffline ? "节点离线" : !wtPath ? "暂无路径信息" : undefined
          }
          onClick={() => {
            onClose();
            onOpenFiles();
          }}
        >
          <span className="menu-item-label">
            <FolderTree size={13} />
            <span>浏览文件</span>
          </span>
          <kbd className="kbd mono">O</kbd>
        </button>
      )}

      {onOpenDiff && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          disabled={menu.hostOffline || !wtPath}
          title={
            menu.hostOffline ? "节点离线" : !wtPath ? "暂无路径信息" : undefined
          }
          onClick={() => {
            onClose();
            onOpenDiff();
          }}
        >
          <span className="menu-item-label">
            <FileDiff size={13} />
            <span>查看 Git Diff</span>
          </span>
        </button>
      )}

      <button
        type="button"
        role="menuitem"
        className="popover-item"
        disabled={!wtPath}
        title={wtPath || "暂无路径信息"}
        onClick={() => {
          onClose();
          if (wtPath) void writeClipboardText(wtPath);
        }}
      >
        <span className="menu-item-label">
          <Copy size={13} />
          <span>复制路径</span>
        </span>
      </button>

      {menu.isLocal && wtPath && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          onClick={() => {
            onClose();
            void openLocalDirectory(wtPath);
          }}
        >
          <span className="menu-item-label">
            <FolderOpen size={13} />
            <span>打开目录</span>
          </span>
        </button>
      )}

      {!menu.worktree.isMain && (
        <>
          <div className="popover-sep" role="separator" />
          <span className="menu-item-tooltip-wrap" title={removeDisabledReason}>
            <button
              type="button"
              role="menuitem"
              className={`popover-item ${canRemove ? "danger" : "workspace-menu-remove-item"}`}
              disabled={!canRemove}
              aria-disabled={!canRemove}
              onClick={() => {
                if (!canRemove) return;
                onClose();
                onRequestRemove?.();
              }}
            >
              <span className="menu-item-label">
                <Trash2 size={13} />
                <span>
                  {menu.worktree.isManaged
                    ? "清理 Worktree…"
                    : "移除 Worktree…"}
                </span>
                {menu.busyCount > 0 && (
                  <span
                    className="menu-item-disabled-tag"
                    style={{
                      fontSize: "11px",
                      color: "var(--metis-text-muted)",
                    }}
                  >
                    (运行中)
                  </span>
                )}
              </span>
            </button>
          </span>
        </>
      )}
    </div>
  );
}

function WorkspaceUndoToast({
  toast,
  onUndo,
  onDismiss,
}: {
  toast: WorkspaceUndoToastState;
  onUndo: (item: WorkspaceUndoToastState) => void;
  onDismiss: () => void;
}) {
  useEffect(() => {
    const timer = window.setTimeout(onDismiss, 5000);
    return () => window.clearTimeout(timer);
  }, [toast.id, onDismiss]);

  return (
    <div
      className="undo-toast"
      role="status"
      aria-live="polite"
      data-testid="workspace-undo-toast"
    >
      <span className="undo-toast-text">
        {toast.error ? (
          toast.error
        ) : (
          <>
            已从列表移除「
            <span className="undo-toast-title">{toast.project}</span>
            」（文件未受影响）
          </>
        )}
      </span>
      {!toast.error && toast.cwd && (
        <>
          <span className="undo-toast-dot" aria-hidden="true">
            ·
          </span>
          <button
            type="button"
            className="undo-toast-action"
            onClick={() => onUndo(toast)}
          >
            <RotateCcw size={12} />
            <span>撤销</span>
          </button>
        </>
      )}
      <button
        type="button"
        className="icon-btn icon-btn-sm undo-toast-close"
        onClick={onDismiss}
        aria-label="关闭提示"
      >
        <X size={12} />
      </button>
    </div>
  );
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

function buildWorkspaceContext(
  ws: Pick<WorkspaceTreeNode, "hostId" | "project" | "cwd" | "flatSessions" | "worktrees">,
): ActiveWorkspaceContext | null {
  const cwd =
    ws.cwd?.trim() ||
    ws.flatSessions[0]?.cwd?.trim() ||
    ws.worktrees[0]?.worktree.path?.trim() ||
    "";
  if (!cwd) return null;
  return {
    hostId: ws.hostId,
    project: ws.project,
    cwd,
  };
}

function buildWorktreeContext(
  ws: Pick<WorkspaceTreeNode, "hostId" | "project" | "cwd">,
  wt: Pick<WorktreeTreeNode, "worktree">,
): ActiveWorkspaceContext | null {
  const wtPath = wt.worktree.path?.trim() || "";
  const repoCwd = ws.cwd?.trim() || wtPath;
  if (!repoCwd) return null;
  return {
    hostId: ws.hostId,
    project: ws.project,
    cwd: repoCwd,
    ...(wtPath ? { worktreePath: wtPath } : {}),
  };
}

function doesActiveWorkspaceMatchNode(
  activeWorkspace: ActiveWorkspaceContext | null,
  ws: WorkspaceTreeNode,
): boolean {
  if (!activeWorkspace || activeWorkspace.hostId !== ws.hostId) return false;
  if (ws.cwd && activeWorkspace.cwd && sameWorkspacePath(ws.cwd, activeWorkspace.cwd)) {
    return true;
  }
  const targetPath = activeWorkspace.worktreePath || activeWorkspace.cwd;
  if (
    targetPath &&
    ws.worktrees.some((wt) => sameWorkspacePath(wt.worktree.path, targetPath))
  ) {
    return true;
  }
  return !ws.cwd && ws.project === activeWorkspace.project;
}

function doesActiveWorkspaceMatchWorktree(
  activeWorkspace: ActiveWorkspaceContext | null,
  ws: WorkspaceTreeNode,
  wt: WorktreeTreeNode,
): boolean {
  if (!activeWorkspace || activeWorkspace.hostId !== ws.hostId) return false;
  if (activeWorkspace.worktreePath) {
    return sameWorkspacePath(wt.worktree.path, activeWorkspace.worktreePath);
  }
  if (
    !wt.worktree.isMain &&
    activeWorkspace.cwd &&
    sameWorkspacePath(wt.worktree.path, activeWorkspace.cwd)
  ) {
    return true;
  }
  return false;
}

function findWorktreeBucketForWorkspace(
  worktreesByRepo: Readonly<Record<string, WorkspaceGitWorktreesResult>>,
  hostId: string,
  cwd?: string,
): WorkspaceGitWorktreesResult | undefined {
  if (!cwd) return undefined;
  const direct = worktreesByRepo[workspaceGitKey(hostId, cwd)];
  if (direct) return direct;
  const prefix = `${hostId}::`;
  for (const [k, bucket] of Object.entries(worktreesByRepo)) {
    if (!k.startsWith(prefix)) continue;
    if (
      sameWorkspacePath(bucket.repoRoot, cwd) ||
      bucket.worktrees.some((w) => w.isMain && sameWorkspacePath(w.path, cwd))
    ) {
      return bucket;
    }
  }
  return undefined;
}

function filterMainWorkspaceEntries(
  host: HostNode,
  worktreesByRepo: Readonly<Record<string, WorkspaceGitWorktreesResult>>,
): WorkspaceEntry[] {
  const raw = (host.workspaceEntries ?? []).filter(
    (entry) =>
      entry.isManagedWorktree !== true && !isInternalMetisControlCwd(entry.cwd),
  );
  if (raw.length === 0) return [];
  const primaryCwds = new Set<string>();
  for (const entry of raw) {
    if (entry.isWorktree !== true && entry.cwd) {
      const norm = normalizeWorkspacePath(entry.cwd);
      if (norm) primaryCwds.add(norm);
    }
  }
  if (primaryCwds.size === 0) return raw;

  return raw.filter((entry) => {
    if (entry.isWorktree !== true) return true;
    const mainRoot = entry.mainRepoRoot?.trim();
    if (mainRoot && primaryCwds.has(normalizeWorkspacePath(mainRoot))) {
      return false;
    }
    if (entry.cwd) {
      for (const cwd of primaryCwds) {
        const bucket = worktreesByRepo[workspaceGitKey(host.id, cwd)];
        if (
          bucket?.worktrees.some(
            (wt) => !wt.isMain && sameWorkspacePath(wt.path, entry.cwd),
          )
        ) {
          return false;
        }
      }
    }
    return true;
  });
}

interface WorkspaceAccumulator {
  readonly key: string;
  readonly nodeId: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly isLocalHost: boolean;
  readonly hostOffline: boolean;
  readonly project: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly entry?: WorkspaceEntry;
  readonly sessions: SessionItem[];
  draft: SessionItem | null;
}

interface ProjectTreeBuildResult {
  readonly workspaces: WorkspaceTreeNode[];
  readonly unmatchedSessions: SessionItem[];
}

function buildProjectTree(
  items: readonly SessionItem[],
  draftSession: SessionItem | null,
  offlineHosts: ReadonlySet<string>,
  scopedHosts: readonly HostNode[],
  worktreesByRepo: Readonly<Record<string, WorkspaceGitWorktreesResult>>,
  gitStatusByCwd: Readonly<Record<string, WorkspaceGitStatus>>,
  searchQuery: string,
  forest: SubagentForest,
  matchedWorkWsKeys?: ReadonlySet<string>,
): ProjectTreeBuildResult {
  const hostById = new Map<string, HostNode>();
  const accumulators = new Map<string, WorkspaceAccumulator>();
  const accsByHost = new Map<string, WorkspaceAccumulator[]>();

  const registerAccumulator = (acc: WorkspaceAccumulator) => {
    accumulators.set(acc.key, acc);
    const list = accsByHost.get(acc.hostId) ?? [];
    list.push(acc);
    accsByHost.set(acc.hostId, list);
  };

  for (const host of scopedHosts) {
    hostById.set(host.id, host);
    const mainEntries = filterMainWorkspaceEntries(host, worktreesByRepo);
    if (mainEntries.length > 0) {
      for (const entry of mainEntries) {
        const normCwd = normalizeWorkspacePath(entry.cwd);
        const key = `${host.id}::ws::${entry.id}`;
        const nodeId = `ws::${host.id}::${normCwd || entry.project}`;
        registerAccumulator({
          key,
          nodeId,
          hostId: host.id,
          hostName: host.name,
          isLocalHost: Boolean(host.isLocal),
          hostOffline: offlineHosts.has(host.id),
          project: entry.project,
          workspaceId: entry.id,
          cwd: entry.cwd,
          entry,
          sessions: [],
          draft: null,
        });
      }
    } else if (host.workspaceEntries === undefined && host.projects.length > 0) {
      for (const proj of host.projects) {
        const key = `${host.id}::${proj}`;
        const nodeId = `ws::${host.id}::${proj}`;
        registerAccumulator({
          key,
          nodeId,
          hostId: host.id,
          hostName: host.name,
          isLocalHost: Boolean(host.isLocal),
          hostOffline: offlineHosts.has(host.id),
          project: proj,
          sessions: [],
          draft: null,
        });
      }
    }
  }

  // Strict workspace whitelist: sessions match ONLY explicitly registered workspaces
  // and NEVER synthesize top-level workspace nodes from arbitrary session cwds.
  const findRegisteredAccForSession = (
    s: SessionItem,
  ): WorkspaceAccumulator | null => {
    if (s.origin === "sidecar" || isInternalMetisControlCwd(s.cwd)) {
      return null;
    }
    const hostAccs = accsByHost.get(s.hostId) ?? [];
    if (hostAccs.length === 0) return null;
    if (s.workspaceId) {
      const byId = hostAccs.find((a) => a.workspaceId === s.workspaceId);
      if (byId) return byId;
    }
    const mainRoot = s.isWorktree
      ? s.mainRepoRoot || s.repoRoot
      : undefined;
    if (mainRoot) {
      const byMain = hostAccs.find(
        (a) => a.cwd && sameWorkspacePath(a.cwd, mainRoot),
      );
      if (byMain) return byMain;
    }
    if (s.cwd) {
      const byCwd = hostAccs.find(
        (a) => a.cwd && sameWorkspacePath(a.cwd, s.cwd),
      );
      if (byCwd) return byCwd;
      const byWtBucket = hostAccs.find((a) => {
        const bucket = findWorktreeBucketForWorkspace(
          worktreesByRepo,
          s.hostId,
          a.cwd,
        );
        return Boolean(
          bucket?.worktrees.some((wt) => sameWorkspacePath(wt.path, s.cwd)),
        );
      });
      if (byWtBucket) return byWtBucket;
    }
    if (s.project) {
      const host = hostById.get(s.hostId);
      const byProj = hostAccs.find(
        (a) =>
          a.project === s.project &&
          (host?.workspaceEntries === undefined || !a.cwd || !s.cwd),
      );
      if (byProj) return byProj;
    }
    return null;
  };

  const unmatchedRaw: SessionItem[] = [];
  for (const s of items) {
    if (s.origin === "sidecar" || isInternalMetisControlCwd(s.cwd)) {
      continue;
    }
    const acc = findRegisteredAccForSession(s);
    if (acc) {
      acc.sessions.push(s);
    } else {
      unmatchedRaw.push(s);
    }
  }

  if (draftSession) {
    const acc = findRegisteredAccForSession(draftSession);
    if (acc) acc.draft = draftSession;
  }

  const q = searchQuery.trim().toLowerCase();
  const result: WorkspaceTreeNode[] = [];

  for (const acc of accumulators.values()) {
    const bucket = findWorktreeBucketForWorkspace(
      worktreesByRepo,
      acc.hostId,
      acc.cwd,
    );
    const gitStatus = acc.cwd
      ? gitStatusByCwd[workspaceGitKey(acc.hostId, acc.cwd)]
      : undefined;

    const wtByNormPath = new Map<string, WorkspaceGitWorktreeEntry>();
    if (bucket) {
      for (const wt of bucket.worktrees) {
        const norm = normalizeWorkspacePath(wt.path);
        if (norm) wtByNormPath.set(norm, wt);
      }
    }

    // Merge session-inferred worktrees only when live discovery hasn't populated a bucket yet
    if (!bucket) {
      for (const s of acc.sessions) {
        if (s.isWorktree && s.cwd) {
          const norm = normalizeWorkspacePath(s.cwd);
          if (norm && !wtByNormPath.has(norm)) {
            wtByNormPath.set(norm, {
              path: s.cwd,
              branch: s.branch || "",
              detached: false,
              isMain: false,
              isManaged: Boolean(
                s.isManagedWorktree || isLikelyManagedWorktreePath(s.cwd),
              ),
              pathExists: true,
            });
          }
        }
      }
    }

    // Merge existing-worktree draft target if not yet discovered
    const draft = acc.draft;
    const draftMode = draft
      ? (draft.draftGit?.mode ??
        (draft.isWorktree ? "existing-worktree" : "local"))
      : null;
    if (draft && draftMode === "existing-worktree") {
      const targetPath =
        draft.draftGit?.worktreePath?.trim() || draft.cwd?.trim();
      if (targetPath) {
        const norm = normalizeWorkspacePath(targetPath);
        if (norm && !wtByNormPath.has(norm)) {
          wtByNormPath.set(norm, {
            path: targetPath,
            branch: draft.draftGit?.worktreeBranch?.trim() || draft.branch || "",
            detached: false,
            isMain: false,
            isManaged: Boolean(
              draft.draftGit?.isManagedWorktree ??
                isLikelyManagedWorktreePath(targetPath, bucket?.managedRoot),
            ),
            pathExists: true,
          });
        }
      }
    }

    const allWts = Array.from(wtByNormPath.values());
    const discoveredMain = allWts.find((w) => w.isMain);
    const linkedCandidates = allWts.filter((w) => !w.isMain);

    const sessionsByWtNorm = new Map<string, SessionItem[]>();
    const mainSessions: SessionItem[] = [];
    for (const s of acc.sessions) {
      let matchedNorm: string | null = null;
      if (s.cwd) {
        const norm = normalizeWorkspacePath(s.cwd);
        if (
          linkedCandidates.some(
            (wt) => normalizeWorkspacePath(wt.path) === norm,
          )
        ) {
          matchedNorm = norm;
        }
      }
      if (matchedNorm) {
        const list = sessionsByWtNorm.get(matchedNorm) ?? [];
        list.push(s);
        sessionsByWtNorm.set(matchedNorm, list);
      } else {
        mainSessions.push(s);
      }
    }

    let draftLinkedNorm: string | null = null;
    let mainDraft: SessionItem | null = null;
    let pendingWorktreeDraft: SessionItem | null = null;
    if (draft) {
      if (draftMode === "worktree") {
        pendingWorktreeDraft = draft;
      } else if (draftMode === "existing-worktree") {
        const targetPath =
          draft.draftGit?.worktreePath?.trim() || draft.cwd?.trim();
        const norm = targetPath ? normalizeWorkspacePath(targetPath) : "";
        if (
          norm &&
          linkedCandidates.some(
            (wt) => normalizeWorkspacePath(wt.path) === norm,
          )
        ) {
          draftLinkedNorm = norm;
        } else {
          mainDraft = draft;
        }
      } else {
        mainDraft = draft;
      }
    }

    // Keep linked worktrees that exist on disk or have active sessions/draft
    const activeLinkedWts = linkedCandidates.filter((wt) => {
      const norm = normalizeWorkspacePath(wt.path);
      const wtSessions = sessionsByWtNorm.get(norm) ?? [];
      const hasDraft = draftLinkedNorm === norm;
      return wt.pathExists !== false || wtSessions.length > 0 || hasDraft;
    });

    const isThreeLevel = activeLinkedWts.length > 0;
    const isGitRepo = Boolean(
      acc.entry?.isGitRepo ||
        gitStatus?.isGitRepo ||
        bucket ||
        isThreeLevel ||
        acc.sessions.some((s) => Boolean(s.branch || s.isWorktree)),
    );

    const wsMatchesQuery =
      !q ||
      acc.project.toLowerCase().includes(q) ||
      (acc.cwd?.toLowerCase().includes(q) ?? false) ||
      acc.hostName.toLowerCase().includes(q);
    const anyWtMatchesQuery =
      !q ||
      activeLinkedWts.some(
        (wt) =>
          wt.branch.toLowerCase().includes(q) ||
          wt.path.toLowerCase().includes(q),
      );
    const anySessionMatches = acc.sessions.length > 0;
    const anyWorkMatches =
      !q ||
      (matchedWorkWsKeys?.has(`${acc.hostId}::${acc.project.toLowerCase()}`) ??
        false);

    if (
      q &&
      !wsMatchesQuery &&
      !anyWtMatchesQuery &&
      !anySessionMatches &&
      !anyWorkMatches
    ) {
      continue;
    }

    let worktreeNodes: WorktreeTreeNode[] = [];
    if (isThreeLevel) {
      const mainPath = discoveredMain?.path || acc.cwd || "";
      const mainBranch =
        discoveredMain?.branch ||
        gitStatus?.branch ||
        acc.entry?.branch ||
        mainSessions[0]?.branch ||
        "";
      const mainEntry: WorkspaceGitWorktreeEntry = discoveredMain ?? {
        path: mainPath,
        branch: mainBranch,
        headSha: gitStatus?.headSha,
        detached: Boolean(gitStatus?.detached),
        isMain: true,
        isManaged: false,
        pathExists: acc.entry?.pathExists !== false,
      };
      const mainBranchLabel =
        mainEntry.branch ||
        (mainEntry.detached && mainEntry.headSha
          ? mainEntry.headSha.slice(0, 7)
          : "");

      const sortedMainSessions = sortSessionsByPriority(mainSessions, forest);
      const mainNode: WorktreeTreeNode = {
        nodeId: `wt::${acc.hostId}::${normalizeWorkspacePath(mainEntry.path) || `${acc.project}::main`}`,
        worktree: mainEntry,
        label: "主仓",
        branchLabel: mainBranchLabel,
        sessions: sortedMainSessions,
        draft: mainDraft,
        urgentStatus: computeSubtreeUrgentStatus(sortedMainSessions, forest),
        busyCount: countSubtreeBusySessions(sortedMainSessions, forest),
      };

      const managedNodes: WorktreeTreeNode[] = [];
      const externalNodes: WorktreeTreeNode[] = [];
      for (const wt of activeLinkedWts) {
        const norm = normalizeWorkspacePath(wt.path);
        const wtSessions = sortSessionsByPriority(
          sessionsByWtNorm.get(norm) ?? [],
          forest,
        );
        const wtDraft = draftLinkedNorm === norm ? draft : null;
        const wtNode: WorktreeTreeNode = {
          nodeId: `wt::${acc.hostId}::${norm}`,
          worktree: wt,
          label: wt.branch || pathBaseName(wt.path) || wt.path,
          branchLabel: "",
          sessions: wtSessions,
          draft: wtDraft,
          urgentStatus: computeSubtreeUrgentStatus(wtSessions, forest),
          busyCount: countSubtreeBusySessions(wtSessions, forest),
        };
        if (wt.isManaged) managedNodes.push(wtNode);
        else externalNodes.push(wtNode);
      }

      const allNodes = [mainNode, ...managedNodes, ...externalNodes];
      worktreeNodes =
        q && !wsMatchesQuery
          ? allNodes.filter(
              (n) =>
                n.sessions.length > 0 ||
                n.worktree.branch.toLowerCase().includes(q) ||
                n.worktree.path.toLowerCase().includes(q),
            )
          : allNodes;
    }

    const sortedFlatSessions = isThreeLevel
      ? []
      : sortSessionsByPriority(acc.sessions, forest);

    result.push({
      nodeId: acc.nodeId,
      key: acc.key,
      hostId: acc.hostId,
      hostName: acc.hostName,
      isLocalHost: acc.isLocalHost,
      hostOffline: acc.hostOffline,
      project: acc.project,
      workspaceId: acc.workspaceId,
      cwd: acc.cwd,
      pathMissing:
        !acc.hostOffline && acc.entry?.pathExists === false ? true : undefined,
      isGitRepo,
      isThreeLevel,
      totalSessionCount: acc.sessions.length,
      urgentStatus: computeSubtreeUrgentStatus(acc.sessions, forest),
      flatSessions: sortedFlatSessions,
      flatDraft: isThreeLevel ? null : mainDraft,
      worktrees: worktreeNodes,
      pendingWorktreeDraft,
    });
  }

  return {
    workspaces: result,
    unmatchedSessions: sortSessionsByPriority(unmatchedRaw, forest),
  };
}

export function Sidebar({
  snapshot,
  canvasMode,
  primaryTab = "sessions",
  archiveViewOpen = false,
  selectedWorkId = null,
  selectedWorkHostId = null,
  defaultGroupBy = "project",
  hostScope: controlledHostScope,
  onChangeHostScope,
  onHostScopeChange,
  decisionQueueCount,
  onSelectTab,
  onSelectWorkLedger,
  onQuickNewWork,
  onQuickDispatch,
  onSelectWorkId,
  onFocusWorkspaceInGraph,
  focusedGraphProject = null,
  onFocusLiveActivityInGraph,
  onCreateWorkSession,
  onOpenPacks,
  installedPacksCount,
  onOpenArchiveView,
  onSelectSession,
  onDeleteSession,
  onArchiveToggle,
  onDismissUndoArchive,
  onCreateSession,
  onCreateSessionInWorktree,
  onOpenCreateWorktree,
  onRequestRemoveWorktree,
  onOpenWorkspaceFiles,
  onOpenWorkspaceDiff,
  onPickProjectFolder,
  onFocusComposer,
  onOpenSettings,
  cursorSessionId,
  onCursorChange,
}: SidebarProps) {
  void archiveViewOpen;
  void defaultGroupBy;
  void onOpenPacks;
  void installedPacksCount;
  void onOpenArchiveView;
  void onArchiveToggle;
  const { bridge } = useMetisBridge();
  const kb = useKeyboard();
  const [localHostScope, setLocalHostScope] = useState("all");
  const hostScope = controlledHostScope ?? localHostScope;
  const handleHostScopeChange = useCallback(
    (nextScope: string) => {
      setLocalHostScope(nextScope);
      onChangeHostScope?.(nextScope);
      onHostScopeChange?.(nextScope);
    },
    [onChangeHostScope, onHostScopeChange],
  );
  const [quickNewOpen, setQuickNewOpen] = useState(false);
  useRegisterOverlay(quickNewOpen);
  const quickNewRef = useRef<HTMLDivElement>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [localCursorId, setLocalCursorId] = useState<string | null>(null);
  const [focusedTreeNodeId, setFocusedTreeNodeId] = useState<string | null>(
    null,
  );
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(() =>
    loadCollapsedNodes(),
  );
  const [workspaceExpandOverrides, setWorkspaceExpandOverrides] = useState<
    Readonly<Record<string, { readonly open: boolean; readonly sig: string }>>
  >({});
  const [workSessionsOverrides, setWorkSessionsOverrides] = useState<
    Readonly<Record<string, { readonly open: boolean; readonly sig: string }>>
  >({});
  const [workReviewsOverrides, setWorkReviewsOverrides] = useState<
    Readonly<Record<string, { readonly open: boolean; readonly sig: string }>>
  >({});
  const [unmountedExpandOverride, setUnmountedExpandOverride] = useState<{
    readonly open: boolean;
    readonly sig: string;
  } | null>(null);
  const [unmatchedExpandOverride, setUnmatchedExpandOverride] = useState<{
    readonly open: boolean;
    readonly sig: string;
  } | null>(null);
  const [olderSessionsOverrides, setOlderSessionsOverrides] = useState<
    Readonly<Record<string, { readonly open: boolean; readonly sig: string }>>
  >({});
  const [subagentExpandOverrides, setSubagentExpandOverrides] = useState<
    Record<string, boolean>
  >({});
  const [doneWorkGroupOverrides, setDoneWorkGroupOverrides] = useState<
    Readonly<Record<string, { readonly open: boolean; readonly sig: string }>>
  >({});
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [groupMenu, setGroupMenu] = useState<WorkspaceGroupMenuState | null>(
    null,
  );
  const [worktreeMenu, setWorktreeMenu] = useState<WorktreeRowMenuState | null>(
    null,
  );
  const [peek, setPeek] = useState<PeekState | null>(null);
  const [archiveConfirm, setArchiveConfirm] = useState<SessionItem | null>(
    null,
  );
  const [workspaceRemoveModal, setWorkspaceRemoveModal] =
    useState<WorkspaceRemoveModalState | null>(null);
  const [workspaceToast, setWorkspaceToast] =
    useState<WorkspaceUndoToastState | null>(null);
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
  const lastDiscoveredKeyRef = useRef<string | null>(null);
  const lastAutoExpandedWorkSelectionRef = useRef<string>("");
  const workspaceAutoSigRef = useRef<Map<string, string>>(new Map());
  const unmountedAutoSigRef = useRef<string>("");

  const updateCollapsedNodes = useCallback(
    (updater: (prev: Set<string>) => Set<string>) => {
      setCollapsedNodes((prev) => {
        const next = updater(prev);
        saveCollapsedNodes(next);
        return next;
      });
    },
    [],
  );

  const setWorkspaceExpanded = useCallback(
    (wsNodeId: string, autoSig: string, open: boolean) => {
      setWorkspaceExpandOverrides((prev) => ({
        ...prev,
        [wsNodeId]: { open, sig: autoSig },
      }));
    },
    [],
  );

  const toggleWorkspaceExpanded = useCallback(
    (
      wsNodeId: string,
      autoSig: string,
      currentExpanded: boolean,
      batchTargets?: ReadonlyArray<{
        readonly nodeId: string;
        readonly autoSig: string;
      }>,
    ) => {
      const nextOpen = !currentExpanded;
      setWorkspaceExpandOverrides((prev) => {
        const next = { ...prev };
        if (batchTargets && batchTargets.length > 0) {
          for (const target of batchTargets) {
            next[target.nodeId] = { open: nextOpen, sig: target.autoSig };
          }
        } else {
          next[wsNodeId] = { open: nextOpen, sig: autoSig };
        }
        return next;
      });
    },
    [],
  );

  const setWorkSessionsExpanded = useCallback(
    (workKey: string, autoSig: string, open: boolean) => {
      setWorkSessionsOverrides((prev) => ({
        ...prev,
        [workKey]: { open, sig: autoSig },
      }));
    },
    [],
  );

  const toggleWorkSessions = useCallback(
    (workKey: string, autoSig: string, currentExpanded: boolean) => {
      setWorkSessionsOverrides((prev) => ({
        ...prev,
        [workKey]: { open: !currentExpanded, sig: autoSig },
      }));
    },
    [],
  );

  const setUnmountedExpanded = useCallback(
    (autoSig: string, open: boolean) => {
      setUnmountedExpandOverride({ open, sig: autoSig });
    },
    [],
  );

  const toggleUnmountedExpanded = useCallback(
    (autoSig: string, currentExpanded: boolean) => {
      setUnmountedExpandOverride({ open: !currentExpanded, sig: autoSig });
    },
    [],
  );

  const expandNodeIds = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      const wsIds: string[] = [];
      const otherIds: string[] = [];
      let expandUnmounted = false;
      for (const id of ids) {
        if (id.startsWith("ws::")) wsIds.push(id);
        else if (id === "unmounted::works") expandUnmounted = true;
        else otherIds.push(id);
      }
      if (wsIds.length > 0) {
        setWorkspaceExpandOverrides((prev) => {
          const next = { ...prev };
          for (const id of wsIds) {
            next[id] = {
              open: true,
              sig: workspaceAutoSigRef.current.get(id) ?? "",
            };
          }
          return next;
        });
      }
      if (expandUnmounted) {
        setUnmountedExpandOverride({
          open: true,
          sig: unmountedAutoSigRef.current,
        });
      }
      if (otherIds.length > 0) {
        updateCollapsedNodes((prev) => {
          let changed = false;
          for (const id of otherIds) {
            if (prev.has(id)) {
              changed = true;
              break;
            }
          }
          if (!changed) return prev;
          const next = new Set(prev);
          for (const id of otherIds) next.delete(id);
          return next;
        });
      }
    },
    [updateCollapsedNodes],
  );

  const toggleNodeCollapsed = useCallback(
    (nodeId: string, siblingIds?: readonly string[]) => {
      updateCollapsedNodes((prev) => {
        const next = new Set(prev);
        const shouldExpand = prev.has(nodeId);
        if (siblingIds && siblingIds.length > 0) {
          for (const id of siblingIds) {
            if (shouldExpand) next.delete(id);
            else next.add(id);
          }
        } else {
          if (shouldExpand) next.delete(nodeId);
          else next.add(nodeId);
        }
        return next;
      });
    },
    [updateCollapsedNodes],
  );

  const toggleDoneWorkGroup = useCallback(
    (groupKey: string, autoSig: string, currentExpanded: boolean) => {
      setDoneWorkGroupOverrides((prev) => ({
        ...prev,
        [groupKey]: { open: !currentExpanded, sig: autoSig },
      }));
    },
    [],
  );

  const toggleOlderSessionsGroup = useCallback(
    (groupKey: string, autoSig: string, currentExpanded: boolean) => {
      setOlderSessionsOverrides((prev) => ({
        ...prev,
        [groupKey]: { open: !currentExpanded, sig: autoSig },
      }));
    },
    [],
  );

  const toggleUnmatchedExpanded = useCallback(
    (autoSig: string, currentExpanded: boolean) => {
      setUnmatchedExpandOverride({ open: !currentExpanded, sig: autoSig });
    },
    [],
  );

  const setNodeCollapsed = useCallback(
    (nodeId: string, collapsed: boolean) => {
      updateCollapsedNodes((prev) => {
        if (prev.has(nodeId) === collapsed) return prev;
        const next = new Set(prev);
        if (collapsed) next.add(nodeId);
        else next.delete(nodeId);
        return next;
      });
    },
    [updateCollapsedNodes],
  );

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

  const handleSelectWorkspace = useCallback(
    (ctx: ActiveWorkspaceContext) => {
      onSelectTab("sessions");
      void bridge.selectWorkspace(ctx, { selectRecentSession: true });
    },
    [bridge, onSelectTab],
  );

  const handleOpenWorkspaceFiles = useCallback(
    (ctx: ActiveWorkspaceContext) => {
      onSelectTab("sessions");
      if (onOpenWorkspaceFiles) {
        onOpenWorkspaceFiles(ctx);
        return;
      }
      void bridge.selectWorkspace(ctx, { selectRecentSession: false });
    },
    [bridge, onOpenWorkspaceFiles, onSelectTab],
  );

  const handleOpenWorkspaceDiff = useCallback(
    (ctx: ActiveWorkspaceContext) => {
      onSelectTab("sessions");
      if (onOpenWorkspaceDiff) {
        onOpenWorkspaceDiff(ctx);
        return;
      }
      void bridge.selectWorkspace(ctx, { selectRecentSession: false });
    },
    [bridge, onOpenWorkspaceDiff, onSelectTab],
  );

  const createSessionInWorktree = useCallback(
    (hostId: string, project: string, draftGit: DraftGitConfig) => {
      if (onCreateSessionInWorktree) {
        onCreateSessionInWorktree(hostId, project, draftGit);
        return;
      }
      onSelectTab("sessions");
      void bridge.createSession(hostId, project, draftGit);
      onFocusComposer?.();
    },
    [bridge, onCreateSessionInWorktree, onFocusComposer, onSelectTab],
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
      const shouldCloseHold = Boolean(
        prev?.openedOnDown &&
          (prev.holdMode || Date.now() - prev.downAt >= SPACE_PEEK_HOLD_MS),
      );
      setPeek((c) => {
        if (!c) return null;
        if (c.source === "hover") return null;
        if (shouldCloseHold && c.session.id === prev?.sessionId) return null;
        return c;
      });
    };

    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
      clearSpacePressState();
    };
  }, [clearSpacePressState]);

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
  const scopedHosts = useMemo(
    () =>
      effectiveScope === "all"
        ? visibleHosts
        : visibleHosts.filter((h) => h.id === effectiveScope),
    [visibleHosts, effectiveScope],
  );

  // Trigger gentle worktree discovery when `按项目` view is active and online hosts change
  const visibleOnlineHostIdsKey = useMemo(
    () =>
      visibleHosts
        .filter((h) => h.status === "online")
        .map((h) => h.id)
        .sort()
        .join(","),
    [visibleHosts],
  );

  useEffect(() => {
    if (!visibleOnlineHostIdsKey) return;
    if (lastDiscoveredKeyRef.current === visibleOnlineHostIdsKey) return;
    lastDiscoveredKeyRef.current = visibleOnlineHostIdsKey;
    const ids = visibleOnlineHostIdsKey.split(",").filter(Boolean);
    if (ids.length > 0) {
      void bridge.discoverHostWorktrees?.(ids);
    }
  }, [visibleOnlineHostIdsKey, bridge]);

  const registeredWorkspaceCount = useMemo(
    () =>
      visibleHosts.reduce(
        (sum, host) =>
          sum +
          filterMainWorkspaceEntries(host, snapshot.worktreesByRepo).length,
        0,
      ),
    [visibleHosts, snapshot.worktreesByRepo],
  );
  const offlineHosts = useMemo(
    () =>
      new Set(
        snapshot.hosts.filter((h) => h.status === "offline").map((h) => h.id),
      ),
    [snapshot.hosts],
  );
  const allSessionsById = useMemo(
    () => new Map(snapshot.sessions.map((s) => [s.id, s])),
    [snapshot.sessions],
  );
  const activeSessionAncestorIds = useMemo(() => {
    const ids = new Set<string>();
    let curId: string | null | undefined = snapshot.activeSessionId;
    while (curId && !ids.has(curId)) {
      ids.add(curId);
      curId = allSessionsById.get(curId)?.parentSessionId;
    }
    return ids;
  }, [allSessionsById, snapshot.activeSessionId]);
  const effectiveCanvasMode: CanvasMode =
    canvasMode ??
    (primaryTab === "work"
      ? selectedWorkId
        ? "work_item"
        : "work_ledger"
      : "session");
  const isSessionCanvasActive = effectiveCanvasMode === "session";
  const trimmedFilterQuery = filterText.trim().toLowerCase();
  const hasFilterQuery = trimmedFilterQuery.length > 0;
  const pendingDeleteSet = useMemo(
    () => new Set(snapshot.pendingDeleteSessionIds ?? []),
    [snapshot.pendingDeleteSessionIds],
  );
  const workBindingsByHost = useMemo(
    () => buildWorkBindingsByHostMap(snapshot.workByNode),
    [snapshot.workByNode],
  );
  const allVisibleSessions = useMemo(
    () =>
      snapshot.sessions.filter(
        (s) =>
          !hiddenHostSet.has(s.hostId) &&
          !pendingDeleteSet.has(s.id) &&
          isSidebarSessionVisible(s, allSessionsById, workBindingsByHost),
      ),
    [
      snapshot.sessions,
      hiddenHostSet,
      pendingDeleteSet,
      allSessionsById,
      workBindingsByHost,
    ],
  );
  const scopedSessions = useMemo(
    () =>
      snapshot.sessions.filter(
        (s) =>
          !pendingDeleteSet.has(s.id) &&
          (effectiveScope === "all"
            ? !hiddenHostSet.has(s.hostId)
            : s.hostId === effectiveScope),
      ),
    [snapshot.sessions, pendingDeleteSet, effectiveScope, hiddenHostSet],
  );
  const scopedVisibleSessions = useMemo(
    () =>
      scopedSessions.filter((s) =>
        isSidebarSessionVisible(s, allSessionsById, workBindingsByHost),
      ),
    [scopedSessions, allSessionsById, workBindingsByHost],
  );

  const scopedActiveSessions = useMemo(
    () =>
      scopedVisibleSessions.filter(
        (s) => !s.archived && !hasArchivedAncestor(scopedSessions, s.id),
      ),
    [scopedVisibleSessions, scopedSessions],
  );

  const fullActiveForest = useMemo(
    () =>
      buildSubagentForest(scopedActiveSessions, {
        sessionErrorsBySession: snapshot.sessionErrorsBySession,
      }),
    [scopedActiveSessions, snapshot.sessionErrorsBySession],
  );

  const filteredActive = useMemo(
    () => filterForestByQuery(fullActiveForest, filterText),
    [fullActiveForest, filterText],
  );
  const activeForest = filteredActive.forest;
  const filterMatchedParents = filteredActive.filterMatchedParents;
  const activeSessions = filteredActive.keptSessions;

  const subagentExpandOpts = useMemo<SubagentExpandOptions>(
    () => ({
      activeSessionId: snapshot.activeSessionId,
      manualOverrides: subagentExpandOverrides,
      filterMatchedParents,
    }),
    [snapshot.activeSessionId, subagentExpandOverrides, filterMatchedParents],
  );

  const subagentStateRef = useRef({
    activeForest,
    subagentExpandOpts,
  });
  subagentStateRef.current = {
    activeForest,
    subagentExpandOpts,
  };

  const toggleSubagentExpanded = useCallback(
    (sessionId: string) => {
      dismissPeek();
      const { activeForest: forest, subagentExpandOpts: opts } =
        subagentStateRef.current;
      const selection = selectVisibleSubagentChildren(sessionId, forest, opts);
      const hasVisible = selection.visibleChildren.length > 0;
      setSubagentExpandOverrides((prev) => ({
        ...prev,
        [sessionId]: !hasVisible,
      }));
    },
    [dismissPeek],
  );

  const setSubagentExpanded = useCallback(
    (sessionId: string, expanded: boolean) => {
      setSubagentExpandOverrides((prev) => {
        if (prev[sessionId] === expanded) return prev;
        return { ...prev, [sessionId]: expanded };
      });
    },
    [],
  );
  const visibleNonArchivedCount = useMemo(
    () => allVisibleSessions.filter((s) => !s.archived).length,
    [allVisibleSessions],
  );
  const visibleTotalCount = useMemo(
    () => allVisibleSessions.length,
    [allVisibleSessions],
  );
  const hasFilterOrScope =
    filterText.trim().length > 0 || effectiveScope !== "all";
  const hiddenByFilterCount = hasFilterOrScope
    ? Math.max(0, visibleNonArchivedCount - activeSessions.length)
    : 0;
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

  const matchedWorkWsKeys = useMemo(() => {
    const q = trimmedFilterQuery;
    if (!q) return undefined;
    const keys = new Set<string>();
    for (const host of scopedHosts) {
      const hostState = snapshot.workByNode?.[host.id];
      if (!hostState || hostState.status !== "ready") continue;
      const bindings = hostState.bridge?.sessionBindings ?? {};
      const hostRootSessions = activeForest.rootSessions.filter(
        (s) => !s.archived && s.hostId === host.id,
      );
      const mountByWorkId = new Map<WorkId, string | null>();
      const bridgeWorkspacesByWorkId = new Map<WorkId, readonly string[]>();
      if (hostState.bridge) {
        for (const c of hostState.bridge.connectedClusters) {
          for (const n of c.nodes) {
            mountByWorkId.set(n.work.id, n.mount?.rootPath ?? null);
            bridgeWorkspacesByWorkId.set(n.work.id, n.workspaces ?? []);
          }
        }
        for (const n of hostState.bridge.standaloneWorks) {
          mountByWorkId.set(n.work.id, n.mount?.rootPath ?? null);
          bridgeWorkspacesByWorkId.set(n.work.id, n.workspaces ?? []);
        }
      }
      const mainEntries = filterMainWorkspaceEntries(
        host,
        snapshot.worktreesByRepo,
      );
      const hostCandidates: SidebarWorkspaceMatchCandidate[] =
        mainEntries.length > 0
          ? mainEntries.map((entry) => {
              const bucket = entry.cwd
                ? snapshot.worktreesByRepo[workspaceGitKey(host.id, entry.cwd)]
                : undefined;
              return {
                hostId: host.id,
                project: entry.project,
                cwd: entry.cwd,
                worktreePaths: bucket?.worktrees.map((wt) => wt.path),
              };
            })
          : host.workspaceEntries === undefined
            ? host.projects.map((project) => ({
                hostId: host.id,
                project,
              }))
            : [];

      for (const work of collectHostWorkMap(hostState).values()) {
        if (work.status === "composted" || work.status === "superseded") {
          continue;
        }
        const mountCwd = mountByWorkId.get(work.id) ?? null;
        const bridgeWorkspaces = bridgeWorkspacesByWorkId.get(work.id);
        const resolvedWsKey = resolveSidebarWorkspaceKeyForWork({
          hostId: host.id,
          work,
          mountCwd,
          bridgeWorkspaces,
          candidates: hostCandidates,
        });
        if (!resolvedWsKey) continue;
        const workspaces = extractWorkWorkspaces(work);
        const boundMatch = hostRootSessions.some(
          (s) => effectiveWorkBinding(s, bindings) === work.id,
        );
        const workHay =
          `${work.title} ${work.summary} ${WORK_STATUS_LABEL[work.status]} ${workspaces.join(" ")} ${(bridgeWorkspaces ?? []).join(" ")} ${mountCwd ?? ""}`.toLowerCase();
        if (workHay.includes(q) || boundMatch) {
          keys.add(resolvedWsKey);
        }
      }
    }
    return keys;
  }, [
    activeForest.rootSessions,
    scopedHosts,
    snapshot.workByNode,
    snapshot.worktreesByRepo,
    trimmedFilterQuery,
  ]);

  const projectTreeResult = useMemo(
    () =>
      buildProjectTree(
        activeForest.rootSessions,
        visibleDraftSession,
        offlineHosts,
        scopedHosts,
        snapshot.worktreesByRepo,
        snapshot.gitStatusByCwd,
        filterText,
        activeForest,
        matchedWorkWsKeys,
      ),
    [
      activeForest,
      visibleDraftSession,
      offlineHosts,
      scopedHosts,
      snapshot.worktreesByRepo,
      snapshot.gitStatusByCwd,
      filterText,
      matchedWorkWsKeys,
    ],
  );
  const projectTree = projectTreeResult.workspaces;

  const workTreeIndex = useMemo(() => {
    const hasBridgeByHost = new Map<string, boolean>();
    const bindingsByHost = new Map<string, Readonly<Record<string, WorkId>>>();
    const allBoundSessionIdsByHost = new Map<string, ReadonlySet<string>>();
    const worksByHostAndWs = new Map<
      string,
      Array<{
        readonly work: WorkRecordDto;
        readonly workspaces: readonly string[];
        readonly mountCwd: string | null;
        readonly boundSessions: readonly SessionItem[];
        readonly searchMatchedSelf: boolean;
      }>
    >();
    const unmountedWorks: Array<{
      readonly hostId: string;
      readonly hostName: string;
      readonly hostOffline: boolean;
      readonly work: WorkRecordDto;
      readonly mountCwd: string | null;
      readonly boundSessions: SessionItem[];
      readonly searchMatchedSelf: boolean;
    }> = [];

    const needle = trimmedFilterQuery;
    const statusOrder: Readonly<Record<string, number>> = {
      blocked: 0,
      plan_review: 1,
      review: 2,
      active: 3,
      ready: 4,
      shaping: 5,
      done: 6,
    };

    const sessionMatchesSpecific = (s: SessionItem, q: string): boolean =>
      s.title.toLowerCase().includes(q) ||
      s.branch.toLowerCase().includes(q) ||
      (s.subagentLabel?.toLowerCase().includes(q) ?? false) ||
      (s.subagentName?.toLowerCase().includes(q) ?? false) ||
      (activeForest.childrenByParent.get(s.id) ?? []).some((sub) =>
        sessionMatchesSpecific(sub, q),
      );

    const sortWorks = <T extends { readonly work: WorkRecordDto }>(list: T[]) =>
      list.sort((a, b) => {
        const ra = statusOrder[a.work.status] ?? 9;
        const rb = statusOrder[b.work.status] ?? 9;
        if (ra !== rb) return ra - rb;
        return b.work.updatedAt.localeCompare(a.work.updatedAt);
      });

    const renderedWsCandidates: SidebarWorkspaceMatchCandidate[] =
      projectTree.map((ws) => {
        const wtPaths = new Set<string>();
        for (const wt of ws.worktrees) {
          if (wt.worktree.path) wtPaths.add(wt.worktree.path);
        }
        if (ws.cwd) {
          const bucket =
            snapshot.worktreesByRepo[workspaceGitKey(ws.hostId, ws.cwd)];
          for (const wt of bucket?.worktrees ?? []) {
            if (wt.path) wtPaths.add(wt.path);
          }
        }
        return {
          hostId: ws.hostId,
          project: ws.project,
          cwd: ws.cwd,
          worktreePaths: wtPaths.size > 0 ? [...wtPaths] : undefined,
        };
      });
    const renderedProjectByKey = new Map<string, string>(
      projectTree.map((ws) => [
        `${ws.hostId}::${ws.project.toLowerCase()}`,
        ws.project,
      ]),
    );

    for (const host of scopedHosts) {
      const hostState = snapshot.workByNode?.[host.id];
      if (!hostState || hostState.status !== "ready") continue;
      const workMap = collectHostWorkMap(hostState);
      const hasBridge = Boolean(hostState.bridge) || workMap.size > 0;
      if (!hasBridge) continue;
      hasBridgeByHost.set(host.id, true);
      const bindings = hostState.bridge?.sessionBindings ?? {};
      bindingsByHost.set(host.id, bindings);
      const renderedWorkIds = new Set<WorkId>();

      const mountByWorkId = new Map<WorkId, string | null>();
      const bridgeWorkspacesByWorkId = new Map<WorkId, readonly string[]>();
      if (hostState.bridge) {
        for (const c of hostState.bridge.connectedClusters) {
          for (const n of c.nodes) {
            mountByWorkId.set(n.work.id, n.mount?.rootPath ?? null);
            bridgeWorkspacesByWorkId.set(n.work.id, n.workspaces ?? []);
          }
        }
        for (const n of hostState.bridge.standaloneWorks) {
          mountByWorkId.set(n.work.id, n.mount?.rootPath ?? null);
          bridgeWorkspacesByWorkId.set(n.work.id, n.workspaces ?? []);
        }
      }

      const hostSessions = activeForest.rootSessions.filter(
        (s) => !s.archived && s.hostId === host.id,
      );
      const hostPendingDraft =
        visibleDraftSession &&
        visibleDraftSession.hostId === host.id &&
        visibleDraftSession.pendingWorkId
          ? visibleDraftSession
          : null;

      for (const work of workMap.values()) {
        if (work.status === "composted" || work.status === "superseded") {
          continue;
        }
        const workspaces = extractWorkWorkspaces(work);
        const mountCwd = mountByWorkId.get(work.id) ?? null;
        const bridgeWorkspaces = bridgeWorkspacesByWorkId.get(work.id);
        const primaryWsKey = resolveSidebarWorkspaceKeyForWork({
          hostId: host.id,
          work,
          mountCwd,
          bridgeWorkspaces,
          candidates: renderedWsCandidates,
        });
        const persistedBound = hostSessions.filter(
          (s) => effectiveWorkBinding(s, bindings) === work.id,
        );
        const boundSessions =
          hostPendingDraft && hostPendingDraft.pendingWorkId === work.id
            ? [hostPendingDraft, ...persistedBound]
            : persistedBound;
        let searchMatchedSelf = false;
        if (needle) {
          const boundMatch = persistedBound.length > 0;
          const workOwnHay =
            `${work.title} ${work.summary} ${WORK_STATUS_LABEL[work.status]}`.toLowerCase();
          const matchedProjectLabel = primaryWsKey
            ? (renderedProjectByKey.get(primaryWsKey) ?? "")
            : "";
          const workWsHay = [
            ...workspaces,
            ...(bridgeWorkspaces ?? []),
            ...(mountCwd ? [mountCwd] : []),
            ...(matchedProjectLabel ? [matchedProjectLabel] : []),
          ]
            .join(" ")
            .toLowerCase();
          if (
            !workOwnHay.includes(needle) &&
            !workWsHay.includes(needle) &&
            !boundMatch
          ) {
            continue;
          }
          searchMatchedSelf =
            workOwnHay.includes(needle) ||
            persistedBound.some((s) => sessionMatchesSpecific(s, needle));
        }
        if (!primaryWsKey) {
          renderedWorkIds.add(work.id);
          unmountedWorks.push({
            hostId: host.id,
            hostName: host.name,
            hostOffline: offlineHosts.has(host.id),
            work,
            mountCwd,
            boundSessions,
            searchMatchedSelf,
          });
          continue;
        }
        renderedWorkIds.add(work.id);
        const bucket = worksByHostAndWs.get(primaryWsKey) ?? [];
        bucket.push({
          work,
          workspaces,
          mountCwd,
          boundSessions,
          searchMatchedSelf,
        });
        worksByHostAndWs.set(primaryWsKey, bucket);
      }
      const hostBoundSessionIds = new Set<string>();
      for (const [sid, wid] of Object.entries(bindings)) {
        if (workMap.has(wid)) {
          hostBoundSessionIds.add(sid);
        }
      }
      for (const s of hostSessions) {
        const effWorkId = effectiveWorkBinding(s, bindings);
        if (effWorkId && workMap.has(effWorkId)) {
          hostBoundSessionIds.add(s.id);
          continue;
        }
        if (
          s.roleId === "reviewer" &&
          (Boolean(effWorkId) ||
            Boolean(s.workId) ||
            s.title.trim().startsWith("[审查]"))
        ) {
          hostBoundSessionIds.add(s.id);
        }
      }
      if (
        hostPendingDraft?.pendingWorkId &&
        renderedWorkIds.has(hostPendingDraft.pendingWorkId)
      ) {
        hostBoundSessionIds.add(hostPendingDraft.id);
      }
      allBoundSessionIdsByHost.set(host.id, hostBoundSessionIds);
    }

    for (const bucket of worksByHostAndWs.values()) {
      sortWorks(bucket);
    }
    sortWorks(unmountedWorks);

    return {
      hasBridgeByHost,
      bindingsByHost,
      allBoundSessionIdsByHost,
      worksByHostAndWs,
      unmountedWorks,
    };
  }, [
    activeForest.childrenByParent,
    activeForest.rootSessions,
    offlineHosts,
    projectTree,
    scopedHosts,
    snapshot.workByNode,
    snapshot.worktreesByRepo,
    trimmedFilterQuery,
    visibleDraftSession,
  ]);

  const resolveDoneWorkGroupState = useCallback(
    (
      groupKey: string,
      doneRows: ReadonlyArray<{
        readonly work: WorkRecordDto;
        readonly boundSessions: readonly SessionItem[];
        readonly searchMatchedSelf: boolean;
      }>,
    ): { readonly autoSig: string; readonly isExpanded: boolean } => {
      const hasSearchDoneHit =
        hasFilterQuery && doneRows.some((entry) => entry.searchMatchedSelf);
      const hasSelectedDone = doneRows.some(
        (entry) =>
          (effectiveCanvasMode === "work_item" &&
            selectedWorkId === entry.work.id) ||
          (isSessionCanvasActive &&
            entry.boundSessions.some((s) => activeSessionAncestorIds.has(s.id))),
      );
      const autoSig = hasSearchDoneHit
        ? `search:${trimmedFilterQuery}`
        : hasSelectedDone
          ? `sel:${effectiveCanvasMode === "work_item" ? (selectedWorkId ?? "") : (snapshot.activeSessionId ?? "")}`
          : "";
      const override = doneWorkGroupOverrides[groupKey];
      const isExpanded =
        override && override.sig === autoSig ? override.open : Boolean(autoSig);
      return { autoSig, isExpanded };
    },
    [
      activeSessionAncestorIds,
      doneWorkGroupOverrides,
      effectiveCanvasMode,
      hasFilterQuery,
      isSessionCanvasActive,
      selectedWorkId,
      snapshot.activeSessionId,
      trimmedFilterQuery,
    ],
  );

  const resolveWorkSessionsState = useCallback(
    (
      workKey: string,
      work: WorkRecordDto,
      boundSessions: readonly SessionItem[],
    ): { readonly autoSig: string; readonly isExpanded: boolean } => {
      if (boundSessions.length === 0) {
        return { autoSig: "", isExpanded: false };
      }
      const boundDraft = boundSessions.find((s) => Boolean(s.isDraft));
      const hasSearchBoundHit =
        hasFilterQuery &&
        boundSessions.some(
          (s) => !s.isDraft && matchesSessionQuery(s, trimmedFilterQuery),
        );
      const hasActiveBoundSession =
        isSessionCanvasActive &&
        boundSessions.some((s) => activeSessionAncestorIds.has(s.id));
      const hasAttentionOrBlocked =
        work.status === "blocked" ||
        computeSubtreeUrgentStatus(
          boundSessions.filter((s) => !s.isDraft),
          activeForest,
        ) === "approval";
      const autoSig = hasSearchBoundHit
        ? `search:${trimmedFilterQuery}`
        : boundDraft
          ? `draft:${boundDraft.id}`
          : hasActiveBoundSession
            ? `sel:${snapshot.activeSessionId ?? ""}`
            : hasAttentionOrBlocked
              ? `urgent:${work.id}`
              : "";
      const override = workSessionsOverrides[workKey];
      const isExpanded =
        override && override.sig === autoSig ? override.open : Boolean(autoSig);
      return { autoSig, isExpanded };
    },
    [
      activeForest,
      activeSessionAncestorIds,
      hasFilterQuery,
      isSessionCanvasActive,
      snapshot.activeSessionId,
      trimmedFilterQuery,
      workSessionsOverrides,
    ],
  );

  const resolveWorkReviewsState = useCallback(
    (
      reviewsKey: string,
      completedReviews: readonly SessionItem[],
    ): { readonly autoSig: string; readonly isExpanded: boolean } => {
      if (completedReviews.length === 0) {
        return { autoSig: "", isExpanded: false };
      }
      const hasSearchHit =
        hasFilterQuery &&
        completedReviews.some((s) => matchesSessionQuery(s, trimmedFilterQuery));
      const hasActiveReview =
        isSessionCanvasActive &&
        completedReviews.some((s) => activeSessionAncestorIds.has(s.id));
      const autoSig = hasSearchHit
        ? `search:${trimmedFilterQuery}`
        : hasActiveReview
          ? `sel:${snapshot.activeSessionId ?? ""}`
          : "";
      const override = workReviewsOverrides[reviewsKey];
      const isExpanded =
        override && override.sig === autoSig ? override.open : Boolean(autoSig);
      return { autoSig, isExpanded };
    },
    [
      activeSessionAncestorIds,
      hasFilterQuery,
      isSessionCanvasActive,
      snapshot.activeSessionId,
      trimmedFilterQuery,
      workReviewsOverrides,
    ],
  );

  const resolveOlderSessionsState = useCallback(
    (
      groupKey: string,
      partition: IndependentSessionsPartition,
    ): { readonly autoSig: string; readonly isExpanded: boolean } => {
      if (partition.older.length === 0) {
        return { autoSig: "", isExpanded: false };
      }
      const autoSig = hasFilterQuery
        ? `search:${trimmedFilterQuery}`
        : partition.autoExpandOlder
          ? `sel:${snapshot.activeSessionId ?? ""}`
          : "";
      const override = olderSessionsOverrides[groupKey];
      const isExpanded =
        override && override.sig === autoSig ? override.open : Boolean(autoSig);
      return { autoSig, isExpanded };
    },
    [
      hasFilterQuery,
      olderSessionsOverrides,
      snapshot.activeSessionId,
      trimmedFilterQuery,
    ],
  );

  const liveStrip = useMemo(() => {
    const candidates = activeSessions.filter(
      (s) =>
        !s.isDraft &&
        (s.status === "approval" ||
          s.status === "question" ||
          s.status === "running"),
    );
    if (candidates.length === 0) {
      return {
        all: [] as SessionItem[],
        visible: [] as SessionItem[],
        totalCount: 0,
      };
    }
    const sorted = [...candidates].sort((a, b) => {
      const pa = getLiveStripPriority(a.status);
      const pb = getLiveStripPriority(b.status);
      if (pa !== pb) return pa - pb;
      const ua = a.updatedAtMs ?? 0;
      const ub = b.updatedAtMs ?? 0;
      if (ua !== ub) return ub - ua;
      return a.id.localeCompare(b.id);
    });
    return {
      all: sorted,
      visible: sorted.slice(0, LIVE_STRIP_MAX_ITEMS),
      totalCount: sorted.length,
    };
  }, [activeSessions]);

  const isOwnedAuditReviewerSession = (s: SessionItem): boolean =>
    s.roleId === "reviewer" &&
    (Boolean(s.workId) || s.title.trim().startsWith("[审查]"));

  const unmatchedSessions = useMemo(
    () =>
      projectTreeResult.unmatchedSessions.filter(
        (s) =>
          !workTreeIndex.allBoundSessionIdsByHost.get(s.hostId)?.has(s.id) &&
          !isOwnedAuditReviewerSession(s),
      ),
    [
      projectTreeResult.unmatchedSessions,
      workTreeIndex.allBoundSessionIdsByHost,
    ],
  );
  const unmatchedSessionIdSet = useMemo(
    () => new Set(unmatchedSessions.map((s) => s.id)),
    [unmatchedSessions],
  );
  const unmatchedGroupState = useMemo(() => {
    const hasActiveSession =
      isSessionCanvasActive &&
      Boolean(snapshot.activeSessionId) &&
      unmatchedSessions.some((s) => activeSessionAncestorIds.has(s.id));
    const autoSig =
      unmatchedSessions.length === 0
        ? ""
        : hasFilterQuery
          ? `search:${trimmedFilterQuery}`
          : hasActiveSession
            ? `session:${snapshot.activeSessionId ?? ""}`
            : "";
    const isExpanded =
      unmatchedExpandOverride && unmatchedExpandOverride.sig === autoSig
        ? unmatchedExpandOverride.open
        : Boolean(autoSig);
    return { autoSig, isExpanded };
  }, [
    activeSessionAncestorIds,
    hasFilterQuery,
    isSessionCanvasActive,
    snapshot.activeSessionId,
    trimmedFilterQuery,
    unmatchedExpandOverride,
    unmatchedSessions,
  ]);

  const unmountedGroupState = useMemo(() => {
    const items = workTreeIndex.unmountedWorks;
    const hasBoundDraft = items.some((entry) =>
      entry.boundSessions.some((s) => Boolean(s.isDraft)),
    );
    const hasSelectedWork =
      effectiveCanvasMode === "work_item" &&
      Boolean(selectedWorkId) &&
      items.some((entry) => entry.work.id === selectedWorkId);
    const hasActiveSession =
      isSessionCanvasActive &&
      Boolean(snapshot.activeSessionId) &&
      items.some((entry) =>
        entry.boundSessions.some((s) => activeSessionAncestorIds.has(s.id)),
      );
    const autoSig =
      items.length === 0
        ? ""
        : hasFilterQuery
          ? `search:${trimmedFilterQuery}`
          : hasBoundDraft
            ? `draft:${visibleDraftSession?.id ?? ""}`
            : hasSelectedWork
              ? `work:${selectedWorkId ?? ""}`
              : hasActiveSession
                ? `session:${snapshot.activeSessionId ?? ""}`
                : "";
    const isExpanded =
      unmountedExpandOverride && unmountedExpandOverride.sig === autoSig
        ? unmountedExpandOverride.open
        : Boolean(autoSig);
    return { autoSig, isExpanded };
  }, [
    activeSessionAncestorIds,
    effectiveCanvasMode,
    hasFilterQuery,
    isSessionCanvasActive,
    selectedWorkId,
    snapshot.activeSessionId,
    trimmedFilterQuery,
    unmountedExpandOverride,
    visibleDraftSession?.id,
    workTreeIndex.unmountedWorks,
  ]);
  unmountedAutoSigRef.current = unmountedGroupState.autoSig;

  const workspaceRenderModels = useMemo(() => {
    const autoSigMap = new Map<string, string>();
    const models = projectTree.map((ws) => {
      const hostBindings = workTreeIndex.bindingsByHost.get(ws.hostId) ?? {};
      const wsWorkEntries =
        workTreeIndex.worksByHostAndWs.get(
          `${ws.hostId}::${ws.project.toLowerCase()}`,
        ) ?? [];
      const hostRootSessions = activeForest.rootSessions.filter(
        (s) => !s.archived && s.hostId === ws.hostId,
      );
      const claimedBoundSessionIds = new Set<string>(
        workTreeIndex.allBoundSessionIdsByHost.get(ws.hostId),
      );
      const wsWorkRows = wsWorkEntries.map((entry) => {
        const persistedBound = hostRootSessions.filter(
          (s) => effectiveWorkBinding(s, hostBindings) === entry.work.id,
        );
        const bound =
          visibleDraftSession &&
          visibleDraftSession.hostId === ws.hostId &&
          visibleDraftSession.pendingWorkId === entry.work.id
            ? [visibleDraftSession, ...persistedBound]
            : persistedBound;
        for (const s of bound) claimedBoundSessionIds.add(s.id);
        return { ...entry, boundSessions: bound };
      });
      const effectiveFlatDraft =
        ws.flatDraft && !claimedBoundSessionIds.has(ws.flatDraft.id)
          ? ws.flatDraft
          : null;
      const effectivePendingWtDraft =
        ws.pendingWorktreeDraft &&
        !claimedBoundSessionIds.has(ws.pendingWorktreeDraft.id)
          ? ws.pendingWorktreeDraft
          : null;
      const unboundFlatSessions = ws.flatSessions.filter(
        (s) =>
          !claimedBoundSessionIds.has(s.id) &&
          !isOwnedAuditReviewerSession(s),
      );
      const unboundFlatPartition = partitionIndependentSessions(
        unboundFlatSessions,
        activeForest,
        { activeSessionAncestorIds, hasFilterQuery },
      );
      const unboundFlatOlderKey = `older-sessions::${ws.key}`;
      const unboundFlatOlderState = resolveOlderSessionsState(
        unboundFlatOlderKey,
        unboundFlatPartition,
      );
      const threeLevelUnboundSessions = ws.isThreeLevel
        ? sortSessionsByPriority(
            ws.worktrees.flatMap((wt) =>
              wt.sessions.filter(
                (s) =>
                  !claimedBoundSessionIds.has(s.id) &&
                  !isOwnedAuditReviewerSession(s),
              ),
            ),
            activeForest,
          )
        : [];
      const threeLevelUnboundPartition = partitionIndependentSessions(
        threeLevelUnboundSessions,
        activeForest,
        { activeSessionAncestorIds, hasFilterQuery },
      );
      const threeLevelUnboundOlderKey = `older-sessions-wt::${ws.key}`;
      const threeLevelUnboundOlderState = resolveOlderSessionsState(
        threeLevelUnboundOlderKey,
        threeLevelUnboundPartition,
      );
      const effectiveWtDrafts = ws.isThreeLevel
        ? ws.worktrees
            .map((wt) =>
              wt.draft && !claimedBoundSessionIds.has(wt.draft.id)
                ? wt.draft
                : null,
            )
            .filter((d): d is SessionItem => d !== null)
        : [];
      const unboundNonDraftSessionCount = ws.isThreeLevel
        ? threeLevelUnboundSessions.length
        : unboundFlatSessions.length;
      const unboundWorktreeSessionsCount = ws.isThreeLevel
        ? threeLevelUnboundSessions.length +
          effectiveWtDrafts.length +
          (effectivePendingWtDraft ? 1 : 0)
        : unboundFlatSessions.length +
          (effectiveFlatDraft ? 1 : 0) +
          (effectivePendingWtDraft ? 1 : 0);
      const wsVisibleSessionCount =
        wsWorkRows.reduce(
          (acc, row) =>
            acc + row.boundSessions.filter((s) => !s.isDraft).length,
          0,
        ) + unboundNonDraftSessionCount;

      const allWsSessions = [
        ...wsWorkRows.flatMap((row) =>
          row.boundSessions.filter((s) => !s.isDraft),
        ),
        ...(ws.isThreeLevel
          ? ws.worktrees.flatMap((wt) => wt.sessions)
          : ws.flatSessions),
      ];
      const rawUrgent = computeSubtreeUrgentStatus(allWsSessions, activeForest);
      const peripheralUrgent: "approval" | "running" | null =
        rawUrgent === "approval" || rawUrgent === "running" ? rawUrgent : null;

      const hasDraftInWs = Boolean(
        effectiveFlatDraft ||
          effectivePendingWtDraft ||
          effectiveWtDrafts.length > 0 ||
          wsWorkRows.some((row) =>
            row.boundSessions.some((s) => Boolean(s.isDraft)),
          ),
      );
      const hasSelectedWorkInWs =
        effectiveCanvasMode === "work_item" &&
        Boolean(selectedWorkId) &&
        wsWorkRows.some((entry) => entry.work.id === selectedWorkId);
      const hasActiveSessionInWs =
        isSessionCanvasActive &&
        Boolean(snapshot.activeSessionId) &&
        (wsWorkRows.some((entry) =>
          entry.boundSessions.some((s) => activeSessionAncestorIds.has(s.id)),
        ) ||
          ws.flatSessions.some((s) => activeSessionAncestorIds.has(s.id)) ||
          ws.worktrees.some((wt) =>
            wt.sessions.some((s) => activeSessionAncestorIds.has(s.id)),
          ));

      const wsAutoSig = hasFilterQuery
        ? `search:${trimmedFilterQuery}`
        : hasDraftInWs
          ? `draft:${visibleDraftSession?.id ?? ""}`
          : hasSelectedWorkInWs
            ? `work:${selectedWorkId ?? ""}`
            : hasActiveSessionInWs
              ? `session:${snapshot.activeSessionId ?? ""}`
              : "";
      autoSigMap.set(ws.nodeId, wsAutoSig);
      const wsOverride = workspaceExpandOverrides[ws.nodeId];
      const isExpanded =
        wsOverride && wsOverride.sig === wsAutoSig
          ? wsOverride.open
          : Boolean(wsAutoSig);

      const activeWorkRows = wsWorkRows.filter(
        (entry) => entry.work.status !== "done",
      );
      const doneWorkRows = wsWorkRows.filter(
        (entry) => entry.work.status === "done",
      );
      const doneGroupKey = `done-works::${ws.key}`;
      const doneState = resolveDoneWorkGroupState(doneGroupKey, doneWorkRows);
      const unboundNodeKey = `unbound::${ws.key}`;
      const isUnboundCollapsed =
        !hasFilterQuery && collapsedNodes.has(unboundNodeKey);

      return {
        ws,
        wsAutoSig,
        isExpanded,
        wsWorkRows,
        activeWorkRows,
        doneWorkRows,
        doneGroupKey,
        doneState,
        claimedBoundSessionIds,
        effectiveFlatDraft,
        effectivePendingWtDraft,
        effectiveWtDrafts,
        unboundFlatSessions,
        unboundFlatPartition,
        unboundFlatOlderKey,
        unboundFlatOlderState,
        threeLevelUnboundPartition,
        threeLevelUnboundOlderKey,
        threeLevelUnboundOlderState,
        unboundNonDraftSessionCount,
        unboundWorktreeSessionsCount,
        wsVisibleSessionCount,
        unboundNodeKey,
        isUnboundCollapsed,
        peripheralUrgent,
      };
    });
    workspaceAutoSigRef.current = autoSigMap;
    return models;
  }, [
    activeForest,
    activeSessionAncestorIds,
    collapsedNodes,
    effectiveCanvasMode,
    hasFilterQuery,
    isSessionCanvasActive,
    projectTree,
    resolveDoneWorkGroupState,
    resolveOlderSessionsState,
    selectedWorkId,
    snapshot.activeSessionId,
    trimmedFilterQuery,
    visibleDraftSession,
    workTreeIndex.allBoundSessionIdsByHost,
    workTreeIndex.bindingsByHost,
    workTreeIndex.worksByHostAndWs,
    workspaceExpandOverrides,
  ]);

  const projectTreeRef = useRef(projectTree);
  projectTreeRef.current = projectTree;

  const getWorkspaceSessionExpandIds = useCallback(
    (ws: WorkspaceTreeNode): string[] => {
      if (!ws.isThreeLevel) return [ws.nodeId];
      const mainWt = ws.worktrees.find((wt) => wt.worktree.isMain);
      return mainWt ? [ws.nodeId, mainWt.nodeId] : [ws.nodeId];
    },
    [],
  );

  const draftId = visibleDraftSession?.id;
  const draftHostId = visibleDraftSession?.hostId;
  const draftProject = visibleDraftSession?.project;
  const draftCwd = visibleDraftSession?.cwd;
  const draftGitMode = visibleDraftSession?.draftGit?.mode;
  const draftWorktreePath = visibleDraftSession?.draftGit?.worktreePath;

  useEffect(() => {
    if (!draftId) return;
    const toExpand: string[] = [];
    for (const ws of projectTreeRef.current) {
      if (
        ws.flatDraft?.id === draftId ||
        ws.pendingWorktreeDraft?.id === draftId
      ) {
        toExpand.push(ws.nodeId);
        break;
      }
      const ownerWt = ws.worktrees.find((wt) => wt.draft?.id === draftId);
      if (ownerWt) {
        toExpand.push(ws.nodeId, ownerWt.nodeId);
        break;
      }
    }
    if (toExpand.length > 0) {
      expandNodeIds(toExpand);
    }
  }, [
    draftId,
    draftHostId,
    draftProject,
    draftCwd,
    draftGitMode,
    draftWorktreePath,
    expandNodeIds,
  ]);

  useEffect(() => {
    const selectionKey =
      effectiveCanvasMode === "work_item" && selectedWorkId
        ? `work:${selectedWorkId}`
        : isSessionCanvasActive && snapshot.activeSessionId
          ? `session:${snapshot.activeSessionId}`
          : "";
    if (selectionKey === lastAutoExpandedWorkSelectionRef.current) {
      return;
    }
    lastAutoExpandedWorkSelectionRef.current = selectionKey;
    // Clear stale selection-scoped dismissals when navigating to another work/session
    setDoneWorkGroupOverrides((prev) => {
      let changed = false;
      const next: Record<
        string,
        { readonly open: boolean; readonly sig: string }
      > = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.sig.startsWith("sel:")) {
          changed = true;
          continue;
        }
        next[k] = v;
      }
      return changed ? next : prev;
    });
    setWorkSessionsOverrides((prev) => {
      let changed = false;
      const next: Record<
        string,
        { readonly open: boolean; readonly sig: string }
      > = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.sig.startsWith("sel:")) {
          changed = true;
          continue;
        }
        next[k] = v;
      }
      return changed ? next : prev;
    });
    setWorkspaceExpandOverrides((prev) => {
      let changed = false;
      const next: Record<
        string,
        { readonly open: boolean; readonly sig: string }
      > = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.sig.startsWith("work:") || v.sig.startsWith("session:")) {
          changed = true;
          continue;
        }
        next[k] = v;
      }
      return changed ? next : prev;
    });
  }, [
    effectiveCanvasMode,
    isSessionCanvasActive,
    selectedWorkId,
    snapshot.activeSessionId,
  ]);

  const visibleTreeNodes = useMemo((): VisibleTreeNode[] => {
    const nodes: VisibleTreeNode[] = [];

    for (const s of liveStrip.visible) {
      const host = visibleHosts.find((h) => h.id === s.hostId);
      nodes.push({
        kind: "live",
        id: `live::${s.id}`,
        parentId: null,
        session: s,
        hostId: s.hostId,
        hostName: host?.name ?? s.hostName,
        isLocalHost: host ? Boolean(host.isLocal) : !s.isRemote,
        hostOffline: offlineHosts.has(s.hostId),
        project: s.project,
        isGitRepo: Boolean(s.branch || s.isWorktree),
      });
    }

    const pushSessionAndSubagents = (
      s: SessionItem,
      parentId: string,
      meta: {
        workspaceNodeId?: string;
        hostId: string;
        hostName: string;
        isLocalHost: boolean;
        hostOffline: boolean;
        project: string;
        repoCwd?: string;
        isGitRepo: boolean;
        isDraft: boolean;
        worktree?: WorkspaceGitWorktreeEntry;
        worktreeNodeId?: string;
      },
    ) => {
      const summary = meta.isDraft
        ? undefined
        : activeForest.summaryByParent.get(s.id);
      const hasSubagents = Boolean(summary && summary.total > 0);
      const selection = hasSubagents
        ? selectVisibleSubagentChildren(s.id, activeForest, subagentExpandOpts)
        : null;
      const isExpanded = Boolean(
        selection && selection.visibleChildren.length > 0,
      );
      nodes.push({
        kind: "session",
        id: s.id,
        parentId,
        workspaceNodeId: meta.workspaceNodeId,
        worktreeNodeId: meta.worktreeNodeId,
        isDraft: meta.isDraft,
        session: s,
        hasSubagents,
        isSubagentExpanded: isExpanded,
        firstSubagentId: selection?.visibleChildren[0]?.id ?? null,
        hostId: meta.hostId,
        hostName: meta.hostName,
        isLocalHost: meta.isLocalHost,
        hostOffline: meta.hostOffline,
        project: meta.project,
        repoCwd: meta.repoCwd,
        isGitRepo: meta.isGitRepo,
        worktree: meta.worktree,
      });

      if (isExpanded) {
        for (const sub of flattenVisibleSubagents(
          s.id,
          activeForest,
          subagentExpandOpts,
        )) {
          const subSelection = sub.hasChildren
            ? selectVisibleSubagentChildren(
                sub.session.id,
                activeForest,
                subagentExpandOpts,
              )
            : null;
          nodes.push({
            kind: "session",
            id: sub.session.id,
            parentId: sub.parentId,
            workspaceNodeId: meta.workspaceNodeId,
            worktreeNodeId: meta.worktreeNodeId,
            isDraft: false,
            session: sub.session,
            hasSubagents: sub.hasChildren,
            isSubagentExpanded: sub.isExpanded,
            firstSubagentId: subSelection?.visibleChildren[0]?.id ?? null,
            hostId: meta.hostId,
            hostName: meta.hostName,
            isLocalHost: meta.isLocalHost,
            hostOffline: meta.hostOffline,
            project: meta.project,
            repoCwd: meta.repoCwd,
            isGitRepo: meta.isGitRepo,
            worktree: meta.worktree,
          });
        }
      }
    };

    for (const model of workspaceRenderModels) {
      const {
        ws,
        wsAutoSig,
        isExpanded,
        wsWorkRows,
        activeWorkRows,
        doneWorkRows,
        doneState,
        claimedBoundSessionIds,
        effectiveFlatDraft,
        effectivePendingWtDraft,
        effectiveWtDrafts,
        unboundFlatPartition,
        unboundFlatOlderState,
        threeLevelUnboundPartition,
        threeLevelUnboundOlderState,
        unboundWorktreeSessionsCount,
        isUnboundCollapsed,
      } = model;
      const wsCollapsed = !isExpanded;
      const visibleWorks = doneState.isExpanded
        ? [...activeWorkRows, ...doneWorkRows]
        : activeWorkRows;
      const visibleFlatIndependent = unboundFlatOlderState.isExpanded
        ? [...unboundFlatPartition.visible, ...unboundFlatPartition.older]
        : unboundFlatPartition.visible;
      const visibleThreeLevelIndependent =
        threeLevelUnboundOlderState.isExpanded
          ? [
              ...threeLevelUnboundPartition.visible,
              ...threeLevelUnboundPartition.older,
            ]
          : threeLevelUnboundPartition.visible;
      const wsChildrenIds: string[] = [];
      for (const entry of visibleWorks) {
        wsChildrenIds.push(`work::${ws.hostId}::${entry.work.id}`);
      }
      if (wsWorkRows.length > 0) {
        if (unboundWorktreeSessionsCount > 0 && !isUnboundCollapsed) {
          if (ws.isThreeLevel) {
            for (const d of effectiveWtDrafts) wsChildrenIds.push(d.id);
            if (effectivePendingWtDraft) {
              wsChildrenIds.push(effectivePendingWtDraft.id);
            }
            for (const s of visibleThreeLevelIndependent) {
              wsChildrenIds.push(s.id);
            }
          } else {
            if (effectivePendingWtDraft) {
              wsChildrenIds.push(effectivePendingWtDraft.id);
            }
            if (effectiveFlatDraft) wsChildrenIds.push(effectiveFlatDraft.id);
            for (const s of visibleFlatIndependent) wsChildrenIds.push(s.id);
          }
        }
      } else if (ws.isThreeLevel) {
        for (const wt of ws.worktrees) wsChildrenIds.push(wt.nodeId);
        if (effectivePendingWtDraft) {
          wsChildrenIds.push(effectivePendingWtDraft.id);
        }
      } else {
        if (effectivePendingWtDraft) {
          wsChildrenIds.push(effectivePendingWtDraft.id);
        }
        if (effectiveFlatDraft) wsChildrenIds.push(effectiveFlatDraft.id);
        for (const s of visibleFlatIndependent) wsChildrenIds.push(s.id);
      }

      nodes.push({
        kind: "workspace",
        id: ws.nodeId,
        parentId: null,
        firstChildId: !wsCollapsed ? (wsChildrenIds[0] ?? null) : null,
        isCollapsed: wsCollapsed,
        autoSig: wsAutoSig,
        hasChildren:
          wsWorkRows.length > 0 ||
          unboundWorktreeSessionsCount > 0 ||
          ws.isThreeLevel,
        hostId: ws.hostId,
        hostName: ws.hostName,
        isLocalHost: ws.isLocalHost,
        hostOffline: ws.hostOffline,
        project: ws.project,
        cwd: ws.cwd,
        isGitRepo: ws.isGitRepo,
      });

      if (wsCollapsed) continue;

      const wsMeta = {
        workspaceNodeId: ws.nodeId,
        hostId: ws.hostId,
        hostName: ws.hostName,
        isLocalHost: ws.isLocalHost,
        hostOffline: ws.hostOffline,
        project: ws.project,
        repoCwd: ws.cwd,
        isGitRepo: ws.isGitRepo,
      };

      for (const entry of visibleWorks) {
        const workNodeId = `work::${ws.hostId}::${entry.work.id}`;
        const workSessionsKey = `work-sessions::${ws.hostId}::${entry.work.id}`;
        const workReviewsKey = `work-reviews::${ws.hostId}::${entry.work.id}`;
        const sessState = resolveWorkSessionsState(
          workSessionsKey,
          entry.work,
          entry.boundSessions,
        );
        const primaryAndActive = entry.boundSessions.filter(
          (s) =>
            s.isDraft ||
            s.roleId !== "reviewer" ||
            s.status === "running" ||
            s.status === "approval" ||
            s.status === "question",
        );
        const completedReviews = entry.boundSessions.filter(
          (s) =>
            !s.isDraft &&
            s.roleId === "reviewer" &&
            s.status !== "running" &&
            s.status !== "approval" &&
            s.status !== "question",
        );
        const reviewsState = resolveWorkReviewsState(
          workReviewsKey,
          completedReviews,
        );
        const visibleChildSessions = reviewsState.isExpanded
          ? [...primaryAndActive, ...completedReviews]
          : primaryAndActive;
        nodes.push({
          kind: "work",
          id: workNodeId,
          parentId: ws.nodeId,
          firstChildId: sessState.isExpanded
            ? (visibleChildSessions[0]?.id ?? null)
            : null,
          isCollapsed: !sessState.isExpanded,
          workSessionsKey,
          workAutoSig: sessState.autoSig,
          hasChildren: entry.boundSessions.length > 0,
          work: entry.work,
          hostId: ws.hostId,
          hostName: ws.hostName,
          isLocalHost: ws.isLocalHost,
          hostOffline: ws.hostOffline,
          project: ws.project,
          repoCwd: ws.cwd,
          isGitRepo: ws.isGitRepo,
        });
        if (sessState.isExpanded) {
          for (const s of visibleChildSessions) {
            pushSessionAndSubagents(s, workNodeId, {
              ...wsMeta,
              isDraft: Boolean(s.isDraft),
            });
          }
        }
      }

      if (wsWorkRows.length > 0) {
        if (unboundWorktreeSessionsCount > 0 && !isUnboundCollapsed) {
          if (ws.isThreeLevel) {
            for (const d of effectiveWtDrafts) {
              pushSessionAndSubagents(d, ws.nodeId, {
                ...wsMeta,
                isDraft: true,
              });
            }
            if (effectivePendingWtDraft) {
              pushSessionAndSubagents(effectivePendingWtDraft, ws.nodeId, {
                ...wsMeta,
                isDraft: true,
              });
            }
            for (const s of visibleThreeLevelIndependent) {
              pushSessionAndSubagents(s, ws.nodeId, {
                ...wsMeta,
                isDraft: false,
              });
            }
          } else {
            if (effectivePendingWtDraft) {
              pushSessionAndSubagents(effectivePendingWtDraft, ws.nodeId, {
                ...wsMeta,
                isDraft: true,
              });
            }
            if (effectiveFlatDraft) {
              pushSessionAndSubagents(effectiveFlatDraft, ws.nodeId, {
                ...wsMeta,
                isDraft: true,
              });
            }
            for (const s of visibleFlatIndependent) {
              pushSessionAndSubagents(s, ws.nodeId, {
                ...wsMeta,
                isDraft: false,
              });
            }
          }
        }
      } else if (ws.isThreeLevel) {
        for (const wt of ws.worktrees) {
          const wtUnbound = wt.sessions.filter(
            (s) => !claimedBoundSessionIds.has(s.id),
          );
          const wtDraft =
            wt.draft && !claimedBoundSessionIds.has(wt.draft.id)
              ? wt.draft
              : null;
          const wtPart = partitionIndependentSessions(wtUnbound, activeForest, {
            activeSessionAncestorIds,
            hasFilterQuery,
          });
          const wtOlderState = resolveOlderSessionsState(
            `older-wt::${wt.nodeId}`,
            wtPart,
          );
          const wtVisible = wtOlderState.isExpanded
            ? [...wtPart.visible, ...wtPart.older]
            : wtPart.visible;
          const wtCollapsed = !hasFilterQuery && collapsedNodes.has(wt.nodeId);
          const wtChildrenIds: string[] = [];
          if (wtDraft) wtChildrenIds.push(wtDraft.id);
          for (const s of wtVisible) wtChildrenIds.push(s.id);
          nodes.push({
            kind: "worktree",
            id: wt.nodeId,
            parentId: ws.nodeId,
            firstChildId: !wtCollapsed ? (wtChildrenIds[0] ?? null) : null,
            isCollapsed: wtCollapsed,
            hasChildren: wtChildrenIds.length > 0,
            hostId: ws.hostId,
            hostName: ws.hostName,
            isLocalHost: ws.isLocalHost,
            hostOffline: ws.hostOffline,
            project: ws.project,
            repoCwd: ws.cwd,
            isGitRepo: ws.isGitRepo,
            worktree: wt.worktree,
          });
          if (wtCollapsed) continue;
          if (wtDraft) {
            pushSessionAndSubagents(wtDraft, wt.nodeId, {
              ...wsMeta,
              isDraft: true,
              worktree: wt.worktree,
              worktreeNodeId: wt.nodeId,
            });
          }
          for (const s of wtVisible) {
            pushSessionAndSubagents(s, wt.nodeId, {
              ...wsMeta,
              isDraft: false,
              worktree: wt.worktree,
              worktreeNodeId: wt.nodeId,
            });
          }
        }
        if (effectivePendingWtDraft) {
          pushSessionAndSubagents(effectivePendingWtDraft, ws.nodeId, {
            ...wsMeta,
            isDraft: true,
          });
        }
      } else {
        if (effectivePendingWtDraft) {
          pushSessionAndSubagents(effectivePendingWtDraft, ws.nodeId, {
            ...wsMeta,
            isDraft: true,
          });
        }
        if (effectiveFlatDraft) {
          pushSessionAndSubagents(effectiveFlatDraft, ws.nodeId, {
            ...wsMeta,
            isDraft: true,
          });
        }
        for (const s of visibleFlatIndependent) {
          pushSessionAndSubagents(s, ws.nodeId, {
            ...wsMeta,
            isDraft: false,
          });
        }
      }
    }

    if (workTreeIndex.unmountedWorks.length > 0) {
      const activeUnmounted = workTreeIndex.unmountedWorks.filter(
        (entry) => entry.work.status !== "done",
      );
      const doneUnmounted = workTreeIndex.unmountedWorks.filter(
        (entry) => entry.work.status === "done",
      );
      const doneState = resolveDoneWorkGroupState(
        "done-works::unmounted",
        doneUnmounted,
      );
      const visibleUnmounted = doneState.isExpanded
        ? [...activeUnmounted, ...doneUnmounted]
        : activeUnmounted;
      const firstUnmounted = visibleUnmounted[0];
      nodes.push({
        kind: "unmounted",
        id: "unmounted::works",
        parentId: null,
        firstChildId:
          unmountedGroupState.isExpanded && firstUnmounted
            ? `work::${firstUnmounted.hostId}::${firstUnmounted.work.id}`
            : null,
        isCollapsed: !unmountedGroupState.isExpanded,
        autoSig: unmountedGroupState.autoSig,
        hasChildren: workTreeIndex.unmountedWorks.length > 0,
        hostId: workTreeIndex.unmountedWorks[0]!.hostId,
        hostName: workTreeIndex.unmountedWorks[0]!.hostName,
        isLocalHost: true,
        hostOffline: false,
        project: "",
        isGitRepo: false,
      });

      if (unmountedGroupState.isExpanded) {
        for (const entry of visibleUnmounted) {
          const workNodeId = `work::${entry.hostId}::${entry.work.id}`;
          const workSessionsKey = `work-sessions::${entry.hostId}::${entry.work.id}`;
          const workReviewsKey = `work-reviews::${entry.hostId}::${entry.work.id}`;
          const sessState = resolveWorkSessionsState(
            workSessionsKey,
            entry.work,
            entry.boundSessions,
          );
          const primaryAndActive = entry.boundSessions.filter(
            (s) =>
              s.isDraft ||
              s.roleId !== "reviewer" ||
              s.status === "running" ||
              s.status === "approval" ||
              s.status === "question",
          );
          const completedReviews = entry.boundSessions.filter(
            (s) =>
              !s.isDraft &&
              s.roleId === "reviewer" &&
              s.status !== "running" &&
              s.status !== "approval" &&
              s.status !== "question",
          );
          const reviewsState = resolveWorkReviewsState(
            workReviewsKey,
            completedReviews,
          );
          const visibleChildSessions = reviewsState.isExpanded
            ? [...primaryAndActive, ...completedReviews]
            : primaryAndActive;
          nodes.push({
            kind: "work",
            id: workNodeId,
            parentId: "unmounted::works",
            firstChildId: sessState.isExpanded
              ? (visibleChildSessions[0]?.id ?? null)
              : null,
            isCollapsed: !sessState.isExpanded,
            workSessionsKey,
            workAutoSig: sessState.autoSig,
            hasChildren: entry.boundSessions.length > 0,
            work: entry.work,
            hostId: entry.hostId,
            hostName: entry.hostName,
            isLocalHost: true,
            hostOffline: entry.hostOffline,
            project: "",
            isGitRepo: false,
          });
          if (sessState.isExpanded) {
            for (const s of visibleChildSessions) {
              pushSessionAndSubagents(s, workNodeId, {
                hostId: entry.hostId,
                hostName: entry.hostName,
                isLocalHost: true,
                hostOffline: entry.hostOffline,
                project: s.project,
                isGitRepo: Boolean(s.branch || s.isWorktree),
                isDraft: Boolean(s.isDraft),
              });
            }
          }
        }
      }
    }

    if (unmatchedSessions.length > 0 && unmatchedGroupState.isExpanded) {
      for (const s of unmatchedSessions) {
        const host = visibleHosts.find((h) => h.id === s.hostId);
        pushSessionAndSubagents(s, "unmatched::sessions", {
          hostId: s.hostId,
          hostName: host?.name ?? s.hostName,
          isLocalHost: host ? Boolean(host.isLocal) : !s.isRemote,
          hostOffline: offlineHosts.has(s.hostId),
          project: s.project,
          isGitRepo: Boolean(s.branch || s.isWorktree),
          isDraft: false,
        });
      }
    }

    return nodes;
  }, [
    activeForest,
    activeSessionAncestorIds,
    collapsedNodes,
    hasFilterQuery,
    liveStrip.visible,
    offlineHosts,
    resolveDoneWorkGroupState,
    resolveOlderSessionsState,
    resolveWorkReviewsState,
    resolveWorkSessionsState,
    subagentExpandOpts,
    unmatchedGroupState.isExpanded,
    unmatchedSessions,
    unmountedGroupState.autoSig,
    unmountedGroupState.isExpanded,
    visibleHosts,
    workTreeIndex.unmountedWorks,
    workspaceRenderModels,
  ]);

  const orderedIds = useMemo(
    () =>
      visibleTreeNodes
        .filter((n) => n.kind === "session")
        .map((n) => n.id),
    [visibleTreeNodes],
  );

  const visibleSessionById = useMemo(() => {
    const map = new Map<string, SessionItem>();
    for (const node of visibleTreeNodes) {
      if (node.kind === "session" && !node.isDraft) {
        map.set(node.id, node.session);
      } else if (node.kind === "live") {
        map.set(node.session.id, node.session);
      }
    }
    return map;
  }, [visibleTreeNodes]);

  const hasVisibleRunningSession = useMemo(() => {
    for (const s of visibleSessionById.values()) {
      if (s.status === "running") return true;
    }
    return false;
  }, [visibleSessionById]);

  const [liveNowMs, setLiveNowMs] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!hasVisibleRunningSession) {
      setLiveNowMs(undefined);
      return;
    }
    let timerId: number | null = null;
    let disposed = false;
    let lastNow = Date.now();
    setLiveNowMs(lastNow);
    const schedule = (delayMs: number) => {
      timerId = window.setTimeout(() => {
        if (disposed) return;
        const now = Date.now();
        const effectiveNow = Math.max(now, lastNow + delayMs);
        lastNow = effectiveNow;
        setLiveNowMs(effectiveNow);
        const driftAligned = 1000 - (effectiveNow % 1000);
        schedule(driftAligned > 0 ? driftAligned : 1000);
      }, delayMs);
    };
    const initialDelay = 1000 - (lastNow % 1000);
    schedule(initialDelay > 0 ? initialDelay : 1000);
    return () => {
      disposed = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [hasVisibleRunningSession]);

  const resolvedPeek = useMemo<PeekState | null>(() => {
    if (!peek) return null;
    if (
      contextMenu ||
      groupMenu ||
      worktreeMenu ||
      archiveConfirm ||
      workspaceRemoveModal
    ) {
      return null;
    }
    if (
      peek.source === "hover" &&
      peek.session.id === snapshot.activeSessionId
    ) {
      return null;
    }
    const liveSession = visibleSessionById.get(peek.session.id);
    if (!liveSession) return null;
    return liveSession === peek.session
      ? peek
      : { ...peek, session: liveSession };
  }, [
    peek,
    contextMenu,
    groupMenu,
    worktreeMenu,
    archiveConfirm,
    workspaceRemoveModal,
    snapshot.activeSessionId,
    visibleSessionById,
  ]);

  peekRef.current = resolvedPeek;

  useEffect(() => {
    if (!resolvedPeek) return;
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
  }, [resolvedPeek, dismissPeek]);

  useEffect(() => {
    dismissPeek();
  }, [effectiveScope, filterText, primaryTab, dismissPeek]);

  useEffect(() => {
    if (!peek) return;
    const isVisible =
      visibleSessionById.has(peek.session.id) &&
      orderedIds.includes(peek.session.id);
    if (
      !isVisible ||
      (peek.source === "hover" &&
        peek.session.id === snapshot.activeSessionId) ||
      Boolean(archiveConfirm) ||
      Boolean(workspaceRemoveModal)
    ) {
      dismissPeek();
    }
  }, [
    peek,
    visibleSessionById,
    orderedIds,
    snapshot.activeSessionId,
    archiveConfirm,
    workspaceRemoveModal,
    dismissPeek,
  ]);

  const activeTreeFocusId = useMemo(() => {
    if (
      focusedTreeNodeId &&
      visibleTreeNodes.some((n) => n.id === focusedTreeNodeId)
    ) {
      return focusedTreeNodeId;
    }
    if (
      effectiveCursorId &&
      visibleTreeNodes.some((n) => n.id === effectiveCursorId)
    ) {
      return effectiveCursorId;
    }
    return null;
  }, [focusedTreeNodeId, effectiveCursorId, visibleTreeNodes]);

  const primaryFocusId = useMemo(() => {
    return (
      activeTreeFocusId ??
      (snapshot.activeSessionId &&
      visibleTreeNodes.some((n) => n.id === snapshot.activeSessionId)
        ? snapshot.activeSessionId
        : null) ??
      (visibleDraftSession &&
      visibleTreeNodes.some((n) => n.id === visibleDraftSession.id)
        ? visibleDraftSession.id
        : null) ??
      visibleTreeNodes[0]?.id ??
      null
    );
  }, [
    activeTreeFocusId,
    snapshot.activeSessionId,
    visibleDraftSession,
    visibleTreeNodes,
  ]);

  useEffect(() => {
    if (snapshot.activeSessionId === null && visibleDraftSession) {
      setCursor(visibleDraftSession.id);
      setFocusedTreeNodeId(visibleDraftSession.id);
    }
  }, [snapshot.activeSessionId, visibleDraftSession?.id, setCursor]);

  const handleWorkspaceRowClick = useCallback(
    (
      ws: WorkspaceTreeNode,
      wsCtx: ActiveWorkspaceContext | null,
      wsAutoSig: string,
      isWsExpanded: boolean,
    ) => {
      setFocusedTreeNodeId(ws.nodeId);
      if (effectiveCanvasMode === "work_ledger") {
        if (onFocusWorkspaceInGraph) {
          onFocusWorkspaceInGraph(ws.project);
          return;
        }
        dismissPeek();
        toggleWorkspaceExpanded(ws.nodeId, wsAutoSig, isWsExpanded);
        return;
      }
      dismissPeek();
      toggleWorkspaceExpanded(ws.nodeId, wsAutoSig, isWsExpanded);
      if (wsCtx) {
        void bridge.selectWorkspace(wsCtx, { selectRecentSession: false });
      }
    },
    [
      bridge,
      dismissPeek,
      effectiveCanvasMode,
      onFocusWorkspaceInGraph,
      toggleWorkspaceExpanded,
    ],
  );

  const focusTreeNodeById = useCallback(
    (nodeId: string) => {
      const node = visibleTreeNodes.find((n) => n.id === nodeId);
      setFocusedTreeNodeId(nodeId);
      if (node?.kind === "session") {
        setCursor(node.id);
      } else if (node?.kind === "live") {
        setCursor(node.session.id);
      }
      const el =
        node?.kind === "session"
          ? (listRef.current?.querySelector<HTMLElement>(
              `.session-row[data-session-id="${CSS.escape(nodeId)}"]`,
            ) ??
            listRef.current?.querySelector<HTMLElement>(
              `[data-session-id="${CSS.escape(nodeId)}"]`,
            ))
          : listRef.current?.querySelector<HTMLElement>(
              `[data-tree-node-id="${CSS.escape(nodeId)}"]`,
            );
      el?.focus();
      el?.scrollIntoView({ block: "nearest" });
    },
    [visibleTreeNodes, setCursor],
  );

  const moveCursor = useCallback(
    (currentId: string, delta: 1 | -1) => {
      if (visibleTreeNodes.length === 0) return;
      const idx = visibleTreeNodes.findIndex((n) => n.id === currentId);
      const nextNode =
        visibleTreeNodes[
          idx === -1
            ? 0
            : (idx + delta + visibleTreeNodes.length) % visibleTreeNodes.length
        ];
      if (!nextNode) return;
      focusTreeNodeById(nextNode.id);
    },
    [visibleTreeNodes, focusTreeNodeById],
  );

  const runDelete = useCallback(
    async (s: SessionItem, force = false) => {
      dismissPeek();
      if (!force && isSubtreeBusy(snapshot.sessions, s.id)) {
        setArchiveConfirm(s);
        return;
      }
      setArchiveConfirm(null);
      if (onDeleteSession && !force) {
        onDeleteSession(s.id);
        setWorkspaceToast(null);
        return;
      }
      if (bridge.deleteSession) {
        const res = await bridge.deleteSession(
          s.id,
          force ? { force: true } : undefined,
        );
        if (res.requiresConfirm) {
          dismissPeek();
          setArchiveConfirm(s);
          return;
        }
        if (res.ok) setWorkspaceToast(null);
        return;
      }
      const res = await bridge.archiveSession(
        s.id,
        force ? { force: true } : undefined,
      );
      if (res.requiresConfirm) {
        dismissPeek();
        setArchiveConfirm(s);
        return;
      }
      if (res.ok) setWorkspaceToast(null);
    },
    [bridge, dismissPeek, onDeleteSession, snapshot.sessions],
  );

  const handleRegisterSessionWorkspace = useCallback(
    (s: SessionItem) => {
      if (!s.cwd || isInternalMetisControlCwd(s.cwd)) return;
      void bridge.createWorkspace(s.hostId, s.cwd);
    },
    [bridge],
  );

  const restoreSession = useCallback(
    (sid: string) => {
      dismissPeek();
      void bridge.restoreSession(sid);
    },
    [bridge, dismissPeek],
  );

  const openWorkspaceGroupMenu = useCallback(
    (ws: WorkspaceTreeNode, x: number, y: number) => {
      dismissPeek();
      setContextMenu(null);
      setWorktreeMenu(null);
      const host = snapshot.hosts.find((h) => h.id === ws.hostId);
      const entry = resolveHostWorkspaceEntry(host, {
        workspaceId: ws.workspaceId,
        cwd: ws.cwd,
        project: ws.project,
      });
      setGroupMenu({
        groupKey: ws.key,
        hostId: ws.hostId,
        hostName: host?.name ?? ws.hostName,
        project: entry?.project ?? ws.project,
        workspaceId: entry?.id ?? ws.workspaceId,
        cwd: entry?.cwd ?? ws.cwd,
        pathMissing: host?.status === "online" && entry?.pathExists === false,
        isGitRepo: ws.isGitRepo,
        isLocal: Boolean(host?.isLocal ?? ws.isLocalHost),
        hostOffline: host?.status === "offline" || ws.hostOffline,
        x,
        y,
      });
    },
    [dismissPeek, snapshot.hosts],
  );

  const openWorktreeRowMenu = useCallback(
    (ws: WorkspaceTreeNode, wt: WorktreeTreeNode, x: number, y: number) => {
      dismissPeek();
      setContextMenu(null);
      setGroupMenu(null);
      const host = snapshot.hosts.find((h) => h.id === ws.hostId);
      const bucket =
        findWorktreeBucketForWorkspace(
          snapshot.worktreesByRepo,
          ws.hostId,
          ws.cwd,
        ) ??
        Object.entries(snapshot.worktreesByRepo).find(
          ([k, b]) =>
            k.startsWith(`${ws.hostId}::`) &&
            b.worktrees.some((w) => sameWorkspacePath(w.path, wt.worktree.path)),
        )?.[1];
      setWorktreeMenu({
        nodeId: wt.nodeId,
        hostId: ws.hostId,
        hostName: host?.name ?? ws.hostName,
        isLocal: Boolean(host?.isLocal ?? ws.isLocalHost),
        hostOffline: host?.status === "offline" || ws.hostOffline,
        repoName: ws.project,
        repoRoot: ws.cwd || bucket?.repoRoot || wt.worktree.path,
        worktree: wt.worktree,
        busyCount: wt.busyCount,
        x,
        y,
      });
    },
    [dismissPeek, snapshot.hosts, snapshot.worktreesByRepo],
  );

  const handleRequestRemoveWorkspace = useCallback(
    async (menu: WorkspaceGroupMenuState) => {
      if (!menu.workspaceId || menu.hostOffline) return;
      const stats = computeWorkspaceSessionStats(
        snapshot.sessions,
        snapshot.draftSession,
        menu.hostId,
        {
          workspaceId: menu.workspaceId,
          cwd: menu.cwd,
          project: menu.project,
        },
      );
      if (stats.busySessions.length > 0) {
        dismissPeek();
        setWorkspaceRemoveModal({
          kind: "blocked",
          hostId: menu.hostId,
          hostName: menu.hostName,
          project: menu.project,
          cwd: menu.cwd,
          busyCount: stats.busySessions.length,
          firstBusySession: stats.busySessions[0],
        });
        return;
      }
      if (stats.activeIdleSessions.length > 0) {
        dismissPeek();
        setWorkspaceRemoveModal({
          kind: "confirm",
          hostId: menu.hostId,
          hostName: menu.hostName,
          workspaceId: menu.workspaceId,
          project: menu.project,
          cwd: menu.cwd,
          activeIdleCount: stats.activeIdleSessions.length,
        });
        return;
      }
      const res = await bridge.deleteWorkspace(menu.hostId, menu.workspaceId);
      onDismissUndoArchive?.();
      if (!res.ok) {
        setWorkspaceToast({
          id: `${menu.workspaceId}-${Date.now()}`,
          hostId: menu.hostId,
          project: menu.project,
          error: res.error || `从列表移除「${menu.project}」失败`,
        });
        return;
      }
      setWorkspaceToast({
        id: `${menu.workspaceId}-${Date.now()}`,
        hostId: menu.hostId,
        project: menu.project,
        ...(menu.cwd && !menu.pathMissing ? { cwd: menu.cwd } : {}),
      });
    },
    [
      bridge,
      dismissPeek,
      onDismissUndoArchive,
      snapshot.sessions,
      snapshot.draftSession,
    ],
  );

  const handleConfirmRemoveWorkspace = useCallback(
    async (target: Extract<WorkspaceRemoveModalState, { kind: "confirm" }>) => {
      const res = await bridge.deleteWorkspace(
        target.hostId,
        target.workspaceId,
        { archiveActiveSessions: true },
      );
      setWorkspaceRemoveModal(null);
      if (!res.ok) {
        onDismissUndoArchive?.();
        setWorkspaceToast({
          id: `${target.workspaceId}-${Date.now()}`,
          hostId: target.hostId,
          project: target.project,
          error: res.error || `从列表移除「${target.project}」失败`,
        });
      }
    },
    [bridge, onDismissUndoArchive],
  );

  const handleUndoWorkspaceRemove = useCallback(
    (item: WorkspaceUndoToastState) => {
      setWorkspaceToast((cur) => (cur?.id === item.id ? null : cur));
      if (!item.cwd) return;
      void bridge.createWorkspace(item.hostId, item.cwd);
    },
    [bridge],
  );

  const handleManageWorkspaces = useCallback(() => {
    onOpenSettings("workspaces");
  }, [onOpenSettings]);

  const focusSessionRowById = useCallback(
    (sessionId: string) => {
      setFocusedTreeNodeId(sessionId);
      setCursor(sessionId);
      const el = listRef.current?.querySelector<HTMLElement>(
        `[data-session-id="${CSS.escape(sessionId)}"]`,
      );
      el?.focus();
      el?.scrollIntoView({ block: "nearest" });
    },
    [setCursor],
  );

  const sidebarCmdRef = useRef({
    snapshot,
    visibleDraftSession,
    projectTree,
    activeForest,
    orderedIds,
    visibleTreeNodes,
    activeTreeFocusId,
    effectiveCursorId,
    renamingId,
    moveCursor,
    setCursor,
    focusTreeNodeById,
    focusSessionRowById,
    toggleNodeCollapsed,
    setNodeCollapsed,
    setWorkspaceExpanded,
    toggleWorkspaceExpanded,
    setWorkSessionsExpanded,
    toggleWorkSessions,
    setUnmountedExpanded,
    toggleUnmountedExpanded,
    expandNodeIds,
    toggleSubagentExpanded,
    setSubagentExpanded,
    getWorkspaceSessionExpandIds,
    onSelectSession,
    onSelectWorkId,
    handleWorkspaceRowClick,
    handleSelectWorkspace,
    handleOpenWorkspaceFiles,
    hasOpenWorkspaceFiles: Boolean(onOpenWorkspaceFiles),
    onCreateSession,
    createSessionInWorktree,
    onOpenCreateWorktree,
    onFocusComposer,
    onSelectTab,
    runDelete,
    restoreSession,
    bridge,
    offlineHosts,
  });
  sidebarCmdRef.current = {
    snapshot,
    visibleDraftSession,
    projectTree,
    activeForest,
    orderedIds,
    visibleTreeNodes,
    activeTreeFocusId,
    effectiveCursorId,
    renamingId,
    moveCursor,
    setCursor,
    focusTreeNodeById,
    focusSessionRowById,
    toggleNodeCollapsed,
    setNodeCollapsed,
    setWorkspaceExpanded,
    toggleWorkspaceExpanded,
    setWorkSessionsExpanded,
    toggleWorkSessions,
    setUnmountedExpanded,
    toggleUnmountedExpanded,
    expandNodeIds,
    toggleSubagentExpanded,
    setSubagentExpanded,
    getWorkspaceSessionExpandIds,
    onSelectSession,
    onSelectWorkId,
    handleWorkspaceRowClick,
    handleSelectWorkspace,
    handleOpenWorkspaceFiles,
    hasOpenWorkspaceFiles: Boolean(onOpenWorkspaceFiles),
    onCreateSession,
    createSessionInWorktree,
    onOpenCreateWorktree,
    onFocusComposer,
    onSelectTab,
    runDelete,
    restoreSession,
    bridge,
    offlineHosts,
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

    const getFocusedTreeHeaderId = (): string | null => {
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLElement &&
        activeEl.matches("[data-tree-node-id]")
      ) {
        return activeEl.dataset.treeNodeId ?? null;
      }
      return null;
    };

    const isSessionRowFocused = (): boolean => getFocusedSessionId() !== null;
    const isTreeHeaderFocused = (): boolean =>
      getFocusedTreeHeaderId() !== null;

    const resolveFocusedTreeNode = (): VisibleTreeNode | null => {
      const s = sidebarCmdRef.current;
      const focusedId =
        getFocusedTreeHeaderId() ??
        getFocusedSessionId() ??
        s.activeTreeFocusId ??
        s.effectiveCursorId ??
        s.snapshot.activeSessionId ??
        s.visibleDraftSession?.id ??
        s.visibleTreeNodes[0]?.id ??
        null;
      if (!focusedId) return null;
      return s.visibleTreeNodes.find((n) => n.id === focusedId) ?? null;
    };

    const resolveWorkspaceContextFromTreeNode = (
      node: VisibleTreeNode | null,
    ): ActiveWorkspaceContext | null => {
      if (!node) return null;
      const s = sidebarCmdRef.current;
      if (node.kind === "workspace") {
        const ws = s.projectTree.find((item) => item.nodeId === node.id);
        if (ws) return buildWorkspaceContext(ws);
        return node.cwd
          ? { hostId: node.hostId, project: node.project, cwd: node.cwd }
          : null;
      }
      if (node.kind === "worktree") {
        const ws = s.projectTree.find((item) => item.nodeId === node.parentId);
        const repoCwd = ws?.cwd || node.repoCwd || node.worktree.path;
        if (!repoCwd) return null;
        return {
          hostId: node.hostId,
          project: node.project,
          cwd: repoCwd,
          ...(node.worktree.path ? { worktreePath: node.worktree.path } : {}),
        };
      }
      return null;
    };

    const resolveTargetSession = (): SessionItem | null => {
      // Never run session-level shortcuts when a Workspace/Worktree header is focused
      if (isTreeHeaderFocused()) return null;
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

    const resolveNewSessionContext = (): {
      hostId: string;
      project: string;
      expandIds: string[];
      draftGit?: DraftGitConfig;
    } | null => {
      const s = sidebarCmdRef.current;
      const node = resolveFocusedTreeNode();
      if (!node || node.hostOffline || node.kind === "unmounted" || !node.project) {
        return null;
      }
      if (node.kind === "live") {
        return {
          hostId: node.hostId,
          project: node.project,
          expandIds: [],
        };
      }
      if (node.kind === "work") {
        return {
          hostId: node.hostId,
          project: node.project,
          expandIds: [node.parentId],
        };
      }
      if (node.kind === "worktree") {
        return {
          hostId: node.hostId,
          project: node.project,
          expandIds: [node.parentId, node.id],
          draftGit: node.worktree.isMain
            ? { mode: "local" }
            : {
                mode: "existing-worktree",
                worktreePath: node.worktree.path,
                worktreeBranch: node.worktree.branch || undefined,
                isManagedWorktree: node.worktree.isManaged,
              },
        };
      }
      if (node.kind === "session" && node.worktree) {
        const parentWtId = node.worktreeNodeId ?? node.parentId;
        const parentWsId = node.workspaceNodeId;
        const expandIds = [
          ...(parentWsId ? [parentWsId] : []),
          ...(parentWtId ? [parentWtId] : []),
        ];
        return {
          hostId: node.hostId,
          project: node.project,
          expandIds,
          draftGit: node.worktree.isMain
            ? { mode: "local" }
            : {
                mode: "existing-worktree",
                worktreePath: node.worktree.path,
                worktreeBranch: node.worktree.branch || undefined,
                isManagedWorktree: node.worktree.isManaged,
              },
        };
      }
      if (node.kind === "workspace") {
        const ws = s.projectTree.find((item) => item.nodeId === node.id);
        return {
          hostId: node.hostId,
          project: node.project,
          expandIds: ws ? s.getWorkspaceSessionExpandIds(ws) : [node.id],
        };
      }
      return {
        hostId: node.hostId,
        project: node.project,
        expandIds: node.workspaceNodeId
          ? [node.workspaceNodeId]
          : node.parentId
            ? [node.parentId]
            : [],
      };
    };

    const resolveNewWorktreeTarget = (): OpenCreateWorktreeTarget | null => {
      const s = sidebarCmdRef.current;
      if (!s.onOpenCreateWorktree) return null;
      const node = resolveFocusedTreeNode();
      if (
        !node ||
        node.hostOffline ||
        !node.isGitRepo ||
        node.kind === "live" ||
        node.kind === "unmounted"
      ) {
        return null;
      }
      const repoCwd = node.kind === "workspace" ? node.cwd : node.repoCwd;
      if (!repoCwd) return null;
      return {
        hostId: node.hostId,
        hostName: node.hostName,
        isLocalHost: node.isLocalHost,
        repoName: node.project,
        repoCwd,
      };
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
        title: "下一个项目或会话",
        category: "导航",
        defaultBindings: ["j", "arrowdown"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: true,
        when: (ctx) => {
          if (!canRunRowAction(ctx)) return false;
          return sidebarCmdRef.current.visibleTreeNodes.length > 0;
        },
        run: () => {
          const s = sidebarCmdRef.current;
          const curId =
            getFocusedTreeHeaderId() ??
            getFocusedSessionId() ??
            s.activeTreeFocusId ??
            s.effectiveCursorId ??
            s.snapshot.activeSessionId ??
            s.visibleDraftSession?.id ??
            s.visibleTreeNodes[0]?.id;
          if (!curId) return;
          dismissPeek();
          s.moveCursor(curId, 1);
        },
      },
      {
        id: "sidebar.cursor-up",
        title: "上一个项目或会话",
        category: "导航",
        defaultBindings: ["k", "arrowup"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: true,
        when: (ctx) => {
          if (!canRunRowAction(ctx)) return false;
          return sidebarCmdRef.current.visibleTreeNodes.length > 0;
        },
        run: () => {
          const s = sidebarCmdRef.current;
          const curId =
            getFocusedTreeHeaderId() ??
            getFocusedSessionId() ??
            s.activeTreeFocusId ??
            s.effectiveCursorId ??
            s.snapshot.activeSessionId ??
            s.visibleDraftSession?.id ??
            s.visibleTreeNodes[0]?.id;
          if (!curId) return;
          dismissPeek();
          s.moveCursor(curId, -1);
        },
      },
      {
        id: "sidebar.tree-right",
        title: "展开节点或进入子项",
        category: "导航",
        defaultBindings: ["l", "arrowright"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) => {
          if (!canRunRowAction(ctx)) return false;
          return Boolean(resolveFocusedTreeNode());
        },
        run: () => {
          const s = sidebarCmdRef.current;
          const node = resolveFocusedTreeNode();
          if (!node) return;
          if (node.kind === "workspace") {
            if (node.isCollapsed) {
              s.setWorkspaceExpanded(node.id, node.autoSig, true);
            } else if (node.firstChildId) {
              dismissPeek();
              s.focusTreeNodeById(node.firstChildId);
            }
            return;
          }
          if (node.kind === "unmounted") {
            if (node.isCollapsed) {
              s.setUnmountedExpanded(node.autoSig, true);
            } else if (node.firstChildId) {
              dismissPeek();
              s.focusTreeNodeById(node.firstChildId);
            }
            return;
          }
          if (node.kind === "work") {
            if (node.hasChildren && node.isCollapsed) {
              s.setWorkSessionsExpanded(
                node.workSessionsKey,
                node.workAutoSig,
                true,
              );
            } else if (node.firstChildId) {
              dismissPeek();
              s.focusTreeNodeById(node.firstChildId);
            }
            return;
          }
          if (node.kind === "worktree") {
            if (node.isCollapsed) {
              if (node.hasChildren) {
                s.setNodeCollapsed(node.id, false);
              }
            } else if (node.firstChildId) {
              dismissPeek();
              s.focusTreeNodeById(node.firstChildId);
            }
            return;
          }
          if (node.kind === "session" && node.hasSubagents) {
            if (!node.isSubagentExpanded) {
              dismissPeek();
              s.setSubagentExpanded(node.id, true);
            } else if (node.firstSubagentId) {
              dismissPeek();
              s.focusTreeNodeById(node.firstSubagentId);
            }
          }
        },
      },
      {
        id: "sidebar.tree-left",
        title: "折叠节点或返回父级",
        category: "导航",
        defaultBindings: ["h", "arrowleft"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) => {
          if (!canRunRowAction(ctx)) return false;
          return Boolean(resolveFocusedTreeNode());
        },
        run: () => {
          const s = sidebarCmdRef.current;
          const node = resolveFocusedTreeNode();
          if (!node) return;
          if (node.kind === "workspace" && !node.isCollapsed) {
            dismissPeek();
            s.setWorkspaceExpanded(node.id, node.autoSig, false);
            return;
          }
          if (node.kind === "unmounted" && !node.isCollapsed) {
            dismissPeek();
            s.setUnmountedExpanded(node.autoSig, false);
            return;
          }
          if (node.kind === "work") {
            if (node.hasChildren && !node.isCollapsed) {
              dismissPeek();
              s.setWorkSessionsExpanded(
                node.workSessionsKey,
                node.workAutoSig,
                false,
              );
              return;
            }
            if (node.parentId) {
              dismissPeek();
              s.focusTreeNodeById(node.parentId);
            }
            return;
          }
          if (node.kind === "worktree" && node.hasChildren && !node.isCollapsed) {
            dismissPeek();
            s.setNodeCollapsed(node.id, true);
            return;
          }
          if (
            node.kind === "session" &&
            node.hasSubagents &&
            node.isSubagentExpanded
          ) {
            dismissPeek();
            s.setSubagentExpanded(node.id, false);
            return;
          }
          if (node.parentId) {
            dismissPeek();
            s.focusTreeNodeById(node.parentId);
          }
        },
      },
      {
        id: "sidebar.open-session",
        title: "打开焦点会话或激活工作区",
        category: "会话",
        defaultBindings: ["enter"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) =>
          canRunRowAction(ctx) &&
          (isSessionRowFocused() || isTreeHeaderFocused()),
        run: () => {
          const s = sidebarCmdRef.current;
          if (isTreeHeaderFocused()) {
            const node = resolveFocusedTreeNode();
            if (!node) return;
            if (node.kind === "live") {
              dismissPeek();
              s.setCursor(node.session.id);
              s.onSelectSession(node.session.id);
              return;
            }
            if (node.kind === "work") {
              dismissPeek();
              s.onSelectWorkId?.(node.work.id, node.hostId);
              return;
            }
            if (node.kind === "unmounted") {
              dismissPeek();
              s.toggleUnmountedExpanded(node.autoSig, !node.isCollapsed);
              return;
            }
            if (node.kind === "workspace") {
              const ws = s.projectTree.find((item) => item.nodeId === node.id);
              const wsCtx = resolveWorkspaceContextFromTreeNode(node);
              if (ws) {
                s.handleWorkspaceRowClick(
                  ws,
                  wsCtx,
                  node.autoSig,
                  !node.isCollapsed,
                );
              }
              return;
            }
            const wsCtx = resolveWorkspaceContextFromTreeNode(node);
            if (wsCtx) {
              dismissPeek();
              s.handleSelectWorkspace(wsCtx);
            }
            return;
          }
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
        id: "sidebar.open-workspace-files",
        title: "浏览当前工作区文件",
        category: "导航",
        defaultBindings: ["o"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) => {
          if (
            !sidebarCmdRef.current.hasOpenWorkspaceFiles ||
            !canRunRowAction(ctx) ||
            !isTreeHeaderFocused()
          )
            return false;
          const node = resolveFocusedTreeNode();
          return Boolean(
            node &&
              !node.hostOffline &&
              (node.kind === "workspace" || node.kind === "worktree") &&
              resolveWorkspaceContextFromTreeNode(node),
          );
        },
        run: () => {
          const node = resolveFocusedTreeNode();
          if (!node || node.hostOffline) return;
          const wsCtx = resolveWorkspaceContextFromTreeNode(node);
          if (!wsCtx) return;
          dismissPeek();
          sidebarCmdRef.current.handleOpenWorkspaceFiles(wsCtx);
        },
      },
      {
        id: "sidebar.peek",
        title: "预览焦点会话 (Peek) 或切换折叠",
        category: "会话",
        defaultBindings: ["space"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) =>
          canRunRowAction(ctx) &&
          ((isSessionRowFocused() && Boolean(resolveTargetSession())) ||
            isTreeHeaderFocused()),
        run: () => {
          const s = sidebarCmdRef.current;
          if (isTreeHeaderFocused()) {
            const node = resolveFocusedTreeNode();
            if (!node) return;
            if (node.kind === "workspace") {
              dismissPeek();
              s.toggleWorkspaceExpanded(
                node.id,
                node.autoSig,
                !node.isCollapsed,
              );
            } else if (node.kind === "unmounted") {
              dismissPeek();
              s.toggleUnmountedExpanded(node.autoSig, !node.isCollapsed);
            } else if (node.kind === "work" && node.hasChildren) {
              dismissPeek();
              s.toggleWorkSessions(
                node.workSessionsKey,
                node.workAutoSig,
                !node.isCollapsed,
              );
            } else if (node.kind === "worktree" && node.hasChildren) {
              dismissPeek();
              s.toggleNodeCollapsed(node.id);
            }
            return;
          }
          const target = resolveTargetSession();
          if (!target) return;
          const targetSummary = s.activeForest.summaryByParent.get(target.id);
          if (targetSummary && targetSummary.total > 0) {
            dismissPeek();
            s.toggleSubagentExpanded(target.id);
            return;
          }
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
          const activeEl = document.activeElement;
          const focusedRowEl =
            activeEl instanceof HTMLElement &&
            listRef.current?.contains(activeEl) &&
            activeEl.dataset.sessionId === target.id
              ? activeEl
              : null;
          const rowEl =
            focusedRowEl ??
            listRef.current?.querySelector<HTMLElement>(
              `.session-row[data-session-id="${CSS.escape(target.id)}"]`,
            ) ??
            listRef.current?.querySelector<HTMLElement>(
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
        id: "sidebar.new-session",
        title: "在当前焦点环境新建会话",
        category: "会话",
        defaultBindings: ["n"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) =>
          canRunRowAction(ctx) && Boolean(resolveNewSessionContext()),
        run: () => {
          const target = resolveNewSessionContext();
          if (!target) return;
          const s = sidebarCmdRef.current;
          dismissPeek();
          if (target.expandIds.length > 0) {
            s.expandNodeIds(target.expandIds);
          }
          if (target.draftGit) {
            s.createSessionInWorktree(
              target.hostId,
              target.project,
              target.draftGit,
            );
          } else {
            s.onCreateSession(target.hostId, target.project);
          }
        },
      },
      {
        id: "sidebar.new-worktree",
        title: "在当前工作区新建 Worktree",
        category: "会话",
        defaultBindings: ["w"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) =>
          canRunRowAction(ctx) && Boolean(resolveNewWorktreeTarget()),
        run: () => {
          const target = resolveNewWorktreeTarget();
          if (!target) return;
          dismissPeek();
          sidebarCmdRef.current.onOpenCreateWorktree?.(target);
        },
      },
      {
        id: "sidebar.archive",
        title: "删除焦点对话",
        category: "会话",
        defaultBindings: ["e"],
        regions: ["sidebar"],
        paletteHidden: true,
        allowRepeat: false,
        when: (ctx) => {
          if (!canRunRowAction(ctx)) return false;
          const target = resolveTargetSession();
          if (!target) return false;
          if (
            !target.archived &&
            isAttachedSubagent(sidebarCmdRef.current.snapshot.sessions, target)
          ) {
            return false;
          }
          return true;
        },
        run: () => {
          const target = resolveTargetSession();
          if (!target) return;
          if (
            !target.archived &&
            isAttachedSubagent(sidebarCmdRef.current.snapshot.sessions, target)
          ) {
            return;
          }
          dismissPeek();
          if (target.archived) sidebarCmdRef.current.restoreSession(target.id);
          else void sidebarCmdRef.current.runDelete(target);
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
        when: (ctx) => {
          if (!canRunRowAction(ctx)) return false;
          const target = resolveTargetSession();
          if (!target || target.archived || isSubagentSession(target)) {
            return false;
          }
          return resolveSessionCapabilities(target, sidebarCmdRef.current.snapshot)
            .canFork;
        },
        run: () => {
          const target = resolveTargetSession();
          if (!target || target.archived || isSubagentSession(target)) return;
          const s = sidebarCmdRef.current;
          if (
            resolveSessionCapabilities(target, s.snapshot).canFork &&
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
        when: (ctx) => {
          if (!canRunRowAction(ctx)) return false;
          const target = resolveTargetSession();
          return Boolean(target && !target.archived && !isSubagentSession(target));
        },
        run: () => {
          const target = resolveTargetSession();
          if (!target || target.archived || isSubagentSession(target)) return;
          dismissPeek();
          setRenamingId(target.id);
        },
      },
    ];

    return kb.registerCommands(cmds);
  }, [kb.registerCommands, dismissPeek]);

  useEffect(() => {
    if (!quickNewOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        quickNewRef.current &&
        !quickNewRef.current.contains(e.target as Node)
      ) {
        setQuickNewOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setQuickNewOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [quickNewOpen]);

  const filterKey =
    getCommandPrimaryBinding(kb.commands, "sidebar.filter", kb.isMac, "/") ??
    "/";
  const overviewChordKey =
    getCommandPrimaryBinding(kb.commands, "work.open-ledger", kb.isMac, "g m") ??
    getCommandPrimaryBinding(kb.commands, "chord.work", kb.isMac, "g m") ??
    "g m";
  const newSessionKey =
    getCommandPrimaryBinding(kb.commands, "session.new", kb.isMac, "mod+n") ??
    (kb.isMac ? "⌘N" : "Ctrl+N");
  const settingsKey =
    getCommandPrimaryBinding(kb.commands, "app.settings", kb.isMac, "mod+,") ??
    "";
  const handleClearFilterAndScope = () => {
    setFilterText("");
    setFilterOpen(false);
    handleHostScopeChange("all");
  };

  const handleEmptyCreate = () => {
    const target =
      visibleHosts.find((h) => h.id === effectiveScope) ??
      visibleHosts.find((h) => h.status === "online") ??
      visibleHosts[0];
    if (!target) return;
    const defaultProj = target.workspaceEntries
      ? filterMainWorkspaceEntries(target, snapshot.worktreesByRepo)[0]?.project
      : target.projects[0];
    if (defaultProj) onCreateSession(target.id, defaultProj);
    else if (onPickProjectFolder) onPickProjectFolder(target.id);
    else void bridge.createWorkspace(target.id);
  };

  const handleQuickNewSession = () => {
    const preferredHostId =
      effectiveScope !== "all"
        ? effectiveScope
        : snapshot.activeWorkspace?.hostId;
    const target =
      (preferredHostId
        ? visibleHosts.find(
            (h) => h.id === preferredHostId && h.status !== "offline",
          )
        : undefined) ??
      visibleHosts.find((h) => h.status === "online") ??
      visibleHosts[0];
    if (!target) return;
    const preferredProj =
      snapshot.activeWorkspace?.hostId === target.id
        ? snapshot.activeWorkspace.project
        : undefined;
    const defaultProj =
      preferredProj ||
      (target.workspaceEntries
        ? filterMainWorkspaceEntries(target, snapshot.worktreesByRepo)[0]
            ?.project
        : target.projects[0]);
    if (defaultProj) onCreateSession(target.id, defaultProj);
    else if (onPickProjectFolder) onPickProjectFolder(target.id);
    else void bridge.createWorkspace(target.id);
  };

  const handleQuickNewWork = () => {
    if (onQuickNewWork) {
      onQuickNewWork();
    } else {
      onSelectTab("work");
    }
  };

  const handleQuickDispatch = () => {
    if (onQuickDispatch) {
      onQuickDispatch();
    } else if (onQuickNewWork) {
      onQuickNewWork();
    } else {
      onSelectTab("work");
    }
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

  const renderRow = (
    s: SessionItem,
    allowDrag: boolean,
    inWorktreeSubnode = false,
    subagentDepth = 0,
    subagentSummary?: SubagentSummary,
    subagentExpanded = false,
  ) => {
    const isDraft = Boolean(s.isDraft);
    const isRowCursor = activeTreeFocusId === s.id;

    if (isDraft) {
      return (
        <SidebarRow
          key={s.id}
          session={s}
          active={
            isSessionCanvasActive &&
            snapshot.activeSessionId === null
          }
          isCursor={isRowCursor}
          isPrimaryFocus={primaryFocusId === s.id}
          isPeeking={false}
          groupBy="project"
          inWorktreeSubnode={inWorktreeSubnode}
          isRenaming={false}
          draggable={false}
          isDragOver={false}
          onSelect={() => {
            setFocusedTreeNodeId(s.id);
            setCursor(s.id);
            onSelectTab("sessions");
            onFocusComposer?.();
          }}
          onFocusRow={(id) => {
            setFocusedTreeNodeId(id);
            setCursor(id);
          }}
          onRequestDelete={() => {}}
          onStartRename={() => {}}
          onCommitRename={() => {}}
          onCancelRename={() => {}}
          onOpenContextMenu={() => {}}
          onShowPeek={() => {}}
          onHidePeek={() => {}}
          drag={noopDrag}
        />
      );
    }

    const canDrag = allowDrag && subagentDepth === 0;

    return (
      <SidebarRow
        key={s.id}
        session={s}
        active={
          isSessionCanvasActive &&
          s.id === snapshot.activeSessionId
        }
        isCursor={isRowCursor}
        isPrimaryFocus={primaryFocusId === s.id}
        isPeeking={resolvedPeek?.session.id === s.id}
        groupBy="project"
        inWorktreeSubnode={inWorktreeSubnode}
        subagentSummary={subagentSummary}
        subagentExpanded={subagentExpanded}
        onToggleSubagents={toggleSubagentExpanded}
        subagentDepth={subagentDepth}
        isSubagentError={activeForest.errorSessionIds.has(s.id)}
        isRenaming={renamingId === s.id}
        draggable={canDrag}
        isDragOver={canDrag && dragOverId === s.id}
        onSelect={(id) => {
          setFocusedTreeNodeId(id);
          setCursor(id);
          onSelectSession(id);
        }}
        onFocusRow={(id) => {
          setFocusedTreeNodeId(id);
          setCursor(id);
        }}
        onRequestDelete={(item) => void runDelete(item)}
        onRestore={(item) => restoreSession(item.id)}
        liveNowMs={s.status === "running" ? liveNowMs : undefined}
        onFork={(item) => {
          if (
            resolveSessionCapabilities(item, snapshot).canFork &&
            hasCompletedTurn(item, snapshot.messagesBySession[item.id])
          )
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
          setGroupMenu(null);
          setWorktreeMenu(null);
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
          if (
            contextMenu ||
            groupMenu ||
            worktreeMenu ||
            archiveConfirm ||
            workspaceRemoveModal
          ) {
            return;
          }
          if (source === "hover") {
            if (item.id === snapshot.activeSessionId) return;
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
        drag={canDrag ? projectDrag : noopDrag}
      />
    );
  };

  const renderSessionWithSubagents = (
    s: SessionItem,
    allowDrag: boolean,
    inWorktreeSubnode = false,
    depth = 0,
  ): ReactNode => {
    const isDraft = Boolean(s.isDraft);
    const summary = isDraft ? undefined : activeForest.summaryByParent.get(s.id);
    const hasSubagents = Boolean(summary && summary.total > 0);
    const selection = hasSubagents
      ? selectVisibleSubagentChildren(s.id, activeForest, subagentExpandOpts)
      : null;
    const visibleChildren = selection?.visibleChildren ?? [];
    const expanded = visibleChildren.length > 0;
    const isPeekMode = Boolean(selection?.isPeekMode);
    const hiddenCount = selection?.hiddenCount ?? 0;

    if (!hasSubagents) {
      return renderRow(s, allowDrag, inWorktreeSubnode, depth);
    }

    const allDirectCount = activeForest.childrenByParent.get(s.id)?.length ?? 0;

    return (
      <div key={s.id} className="session-lineage-group">
        {renderRow(s, allowDrag, inWorktreeSubnode, depth, summary, expanded)}
        {expanded && (
          <div
            className={`subagent-tree-children${isPeekMode ? " is-peek" : ""}${depth >= 2 ? " is-depth-capped" : ""}`}
            role="group"
            data-testid={`subagent-children-${s.id}`}
            data-subagent-peek={isPeekMode ? "true" : undefined}
          >
            {visibleChildren.map((child) =>
              renderSessionWithSubagents(
                child,
                false,
                inWorktreeSubnode,
                depth + 1,
              ),
            )}
            {isPeekMode && hiddenCount > 0 && (
              <button
                type="button"
                tabIndex={-1}
                className="subagent-peek-more-btn"
                data-testid={`subagent-peek-more-${s.id}`}
                title={`展开全部 ${allDirectCount} 个子代理`}
                aria-label={`查看其余 ${hiddenCount} 个子代理，展开全部`}
                onClick={(e) => {
                  e.stopPropagation();
                  dismissPeek();
                  setSubagentExpanded(s.id, true);
                }}
              >
                <ChevronDown
                  size={10}
                  className="subagent-peek-more-icon"
                  aria-hidden="true"
                />
                <span className="tnum">查看其余 {hiddenCount} 个</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const isWorkspaceOnlyActive = Boolean(
    isSessionCanvasActive &&
      snapshot.activeWorkspace &&
      !snapshot.activeSessionId &&
      !snapshot.draftSession,
  );

  const isMainListEmpty =
    projectTree.length === 0 &&
    workTreeIndex.unmountedWorks.length === 0 &&
    unmatchedSessions.length === 0 &&
    liveStrip.totalCount === 0;
  const allWorkspaceBatchTargets = useMemo(
    () =>
      workspaceRenderModels.map((m) => ({
        nodeId: m.ws.nodeId,
        autoSig: m.wsAutoSig,
      })),
    [workspaceRenderModels],
  );
  const isSidebarHydrating = useMemo(() => {
    if (snapshot.bootStatus === "booting") return true;
    if (!snapshot.isLiveMode) return false;
    const activeHosts = snapshot.hosts.filter((h) => h.lifecycle !== "hidden");
    const targetHosts =
      effectiveScope === "all"
        ? activeHosts
        : activeHosts.filter((h) => h.id === effectiveScope);
    if (targetHosts.length === 0) return false;
    return targetHosts.some((h) => {
      if (isHostConnecting(h.status)) return true;
      if (h.status !== "online") return false;
      if (snapshot.hostHydrationByNode === undefined) return false;
      const hyd = snapshot.hostHydrationByNode[h.id];
      return !hyd || hyd.tier1 === "idle" || hyd.tier1 === "loading";
    });
  }, [
    snapshot.bootStatus,
    snapshot.isLiveMode,
    snapshot.hosts,
    snapshot.hostHydrationByNode,
    effectiveScope,
  ]);

  const unifiedAttention = useMemo(
    () => buildUnifiedAttentionItems(snapshot),
    [snapshot],
  );
  const pendingBadgeCount =
    decisionQueueCount !== undefined
      ? decisionQueueCount
      : unifiedAttention.totalCount;
  const isOverviewActive = effectiveCanvasMode === "work_ledger";

  const openSessionContextMenu = useCallback(
    (item: SessionItem, x: number, y: number) => {
      dismissPeek();
      setGroupMenu(null);
      setWorktreeMenu(null);
      setContextMenu({
        session: item,
        x,
        y,
        hasCompletedTurn: hasCompletedTurn(
          item,
          snapshot.messagesBySession[item.id],
        ),
      });
    },
    [dismissPeek, snapshot.messagesBySession],
  );

  const renderWorkNode = (opts: {
    readonly work: WorkRecordDto;
    readonly hostId: string;
    readonly hostOffline: boolean;
    readonly boundSessions: readonly SessionItem[];
    readonly workspaces?: readonly string[];
    readonly mountCwd?: string | null;
    readonly wsCwd?: string;
  }) => {
    const {
      work,
      hostId,
      hostOffline,
      boundSessions,
      workspaces = [],
      mountCwd = null,
      wsCwd,
    } = opts;
    const isActiveWork =
      effectiveCanvasMode === "work_item" &&
      selectedWorkId === work.id &&
      (!selectedWorkHostId || selectedWorkHostId === hostId);
    const isDoneWork = work.status === "done";
    const accessibleLabel = formatWorkAccessibleLabel(work.title, work.status);
    const workNodeId = `work::${hostId}::${work.id}`;
    const workSessionsKey = `work-sessions::${hostId}::${work.id}`;
    const workReviewsKey = `work-reviews::${hostId}::${work.id}`;
    const hasBoundSessions = boundSessions.length > 0;
    const { autoSig: workAutoSig, isExpanded: isSessionsExpanded } =
      resolveWorkSessionsState(workSessionsKey, work, boundSessions);
    const primaryAndActiveSessions = boundSessions.filter(
      (s) =>
        s.isDraft ||
        s.roleId !== "reviewer" ||
        s.status === "running" ||
        s.status === "approval" ||
        s.status === "question",
    );
    const completedReviewSessions = boundSessions.filter(
      (s) =>
        !s.isDraft &&
        s.roleId === "reviewer" &&
        s.status !== "running" &&
        s.status !== "approval" &&
        s.status !== "question",
    );
    const { autoSig: workReviewsAutoSig, isExpanded: isReviewsExpanded } =
      resolveWorkReviewsState(workReviewsKey, completedReviewSessions);
    const isWorkCursor = activeTreeFocusId === workNodeId;
    const boundUrgent = hasBoundSessions
      ? computeSubtreeUrgentStatus(boundSessions, activeForest)
      : null;

    return (
      <div key={work.id} className="sidebar-work-node">
        <div
          className={`sidebar-work-row status-${work.status}${isDoneWork ? " is-done" : ""}${isActiveWork ? " active" : ""}${isWorkCursor ? " cursor" : ""}`}
          data-testid={`sidebar-work-row-${work.id}`}
          data-work-id={work.id}
          data-work-status={work.status}
          data-sessions-expanded={
            hasBoundSessions ? String(isSessionsExpanded) : undefined
          }
        >
          {hasBoundSessions ? (
            <button
              type="button"
              tabIndex={-1}
              className="sidebar-work-chevron"
              data-testid={`sidebar-work-toggle-${work.id}`}
              aria-expanded={isSessionsExpanded}
              aria-label={
                isSessionsExpanded
                  ? `收起「${work.title}」的关联会话`
                  : `展开「${work.title}」的关联会话`
              }
              title={isSessionsExpanded ? "收起关联会话" : "展开关联会话"}
              onClick={(e) => {
                e.stopPropagation();
                dismissPeek();
                toggleWorkSessions(
                  workSessionsKey,
                  workAutoSig,
                  isSessionsExpanded,
                );
              }}
            >
              {isSessionsExpanded ? (
                <ChevronDown size={11} aria-hidden="true" />
              ) : (
                <ChevronRight size={11} aria-hidden="true" />
              )}
            </button>
          ) : (
            <span
              className="sidebar-work-chevron is-empty"
              aria-hidden="true"
            />
          )}
          <button
            type="button"
            className="sidebar-work-main"
            data-tree-node-id={workNodeId}
            data-tree-node-kind="work"
            data-focus-primary={
              primaryFocusId === workNodeId ? "true" : undefined
            }
            onFocus={() => setFocusedTreeNodeId(workNodeId)}
            onClick={() => {
              setFocusedTreeNodeId(workNodeId);
              onSelectWorkId?.(work.id, hostId);
            }}
            title={accessibleLabel}
            aria-label={accessibleLabel}
          >
            <WorkStatusMark status={work.status} size={12} decorative />
            <span className="sidebar-work-title">{work.title}</span>
            {workspaces.length > 1 && (
              <span
                className="sidebar-work-xws tnum"
                title={`关联空间：${workspaces.join("、")}`}
              >
                +{workspaces.length - 1}
              </span>
            )}
          </button>
          {hasBoundSessions && (
            <span className="sidebar-work-meta">
              {!isSessionsExpanded &&
                (boundUrgent === "approval" || boundUrgent === "running") && (
                  <span
                    className={`status-dot ${
                      boundUrgent === "approval"
                        ? "dot-approval"
                        : "dot-working"
                    } tree-collapsed-dot`}
                    aria-hidden="true"
                  />
                )}
              <span
                className="sidebar-work-session-count tnum"
                data-testid={`sidebar-work-session-count-${work.id}`}
                title={`${boundSessions.length} 个关联会话`}
              >
                {boundSessions.length}
              </span>
            </span>
          )}
          {onCreateWorkSession &&
            (() => {
              const hostRoles = snapshot.rolesByNode?.[hostId];
              const recommendedRoleId = resolveRecommendedRoleIdForWork(
                work,
                hostRoles,
              );
              const recommendedRoleLabel = formatWorkRoleLabel(
                recommendedRoleId,
                hostRoles,
              );
              const createSessionLabel = `在此事项下新建对话（默认：${recommendedRoleLabel}，发送前可在输入栏切换）`;
              return (
                <button
                  type="button"
                  className="icon-btn sidebar-work-add-btn"
                  disabled={hostOffline}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCreateWorkSession(work, mountCwd ?? wsCwd ?? null, hostId);
                  }}
                  aria-label={createSessionLabel}
                  title={hostOffline ? "节点离线" : createSessionLabel}
                  data-testid={`sidebar-work-add-session-${work.id}`}
                >
                  <Plus size={11} />
                </button>
              );
            })()}
        </div>
        {hasBoundSessions && isSessionsExpanded && (
          <div
            className="sidebar-work-sessions"
            role="group"
            data-testid={`sidebar-work-sessions-${work.id}`}
          >
            {primaryAndActiveSessions.map((s) =>
              s.isDraft
                ? renderRow(s, false, false)
                : renderSessionWithSubagents(s, true, false),
            )}
            {completedReviewSessions.length > 0 && (
              <div
                className="sidebar-work-reviews-group"
                data-testid={`sidebar-work-reviews-group-${work.id}`}
              >
                <button
                  type="button"
                  className="sidebar-work-reviews-toggle"
                  aria-expanded={isReviewsExpanded}
                  data-testid={`sidebar-work-reviews-toggle-${work.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    dismissPeek();
                    setWorkReviewsOverrides((prev) => ({
                      ...prev,
                      [workReviewsKey]: {
                        open: !isReviewsExpanded,
                        sig: workReviewsAutoSig,
                      },
                    }));
                  }}
                >
                  {isReviewsExpanded ? (
                    <ChevronDown size={10} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={10} aria-hidden="true" />
                  )}
                  <span className="sidebar-work-reviews-label">
                    审查记录 ({completedReviewSessions.length})
                  </span>
                </button>
                {isReviewsExpanded && (
                  <div
                    className="sidebar-work-reviews-list"
                    role="group"
                    data-testid={`sidebar-work-reviews-list-${work.id}`}
                  >
                    {completedReviewSessions.map((s) =>
                      renderSessionWithSubagents(s, true, false),
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      className="sidebar"
      data-testid="sidebar"
      data-focus-region="sidebar"
    >
      <div
        className="sidebar-header-chrome"
        data-testid="sidebar-header-chrome"
      >
        <div
          className="sidebar-pinned-nav"
          role="navigation"
          aria-label="主导航"
          ref={quickNewRef}
        >
          <div className="sidebar-pinned-row">
            <button
              type="button"
              className={`sidebar-bridge-entry sidebar-overview-entry ${isOverviewActive ? "active" : ""}`}
              aria-current={isOverviewActive ? "page" : undefined}
              data-focus-primary={!primaryFocusId ? "true" : undefined}
              onClick={() => {
                if (onSelectWorkLedger) onSelectWorkLedger();
                else onSelectTab("work");
              }}
              data-testid="sidebar-nav-overview"
              title={`全局总览 (${overviewChordKey})`}
            >
              <span className="sidebar-bridge-entry-left">
                <Compass
                  size={13}
                  className="sidebar-bridge-icon"
                  aria-hidden="true"
                />
                <span>全局总览</span>
              </span>
              <span className="sidebar-entry-right">
                {pendingBadgeCount > 0 ? (
                  <span
                    className="sidebar-work-badge tnum"
                    data-testid="sidebar-overview-badge"
                    title={`${pendingBadgeCount} 项待处理`}
                  >
                    {pendingBadgeCount}
                  </span>
                ) : (
                  <kbd
                    className="sidebar-chord-hint sidebar-overview-hint mono"
                    data-testid="sidebar-overview-hint"
                  >
                    {overviewChordKey}
                  </kbd>
                )}
              </span>
            </button>
            <button
              type="button"
              className={`icon-btn sidebar-filter-toggle ${filterOpen ? "active" : ""}`}
              data-testid="sidebar-filter-toggle"
              aria-expanded={filterOpen}
              aria-pressed={filterOpen}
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
            <div className="pop-anchor">
              <button
                type="button"
                className={`icon-btn sidebar-quick-new-btn ${quickNewOpen ? "active" : ""}`}
                aria-expanded={quickNewOpen}
                aria-haspopup="menu"
                aria-label="快速新建"
                title="新建独立对话、记一笔事项或派发后台任务"
                data-testid="sidebar-quick-new"
                onClick={() => setQuickNewOpen((v) => !v)}
              >
                <Plus size={14} />
              </button>
              {quickNewOpen && (
                <div
                  className="popover-menu drop-down align-right sidebar-quick-new-menu"
                  role="menu"
                  aria-label="快速新建菜单"
                  data-testid="sidebar-quick-new-menu"
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="popover-item"
                    data-testid="sidebar-quick-new-session"
                    onClick={() => {
                      setQuickNewOpen(false);
                      handleQuickNewSession();
                    }}
                  >
                    <span className="menu-item-label">
                      <MessageSquare size={13} aria-hidden="true" />
                      <span>新建独立对话</span>
                    </span>
                    {newSessionKey && (
                      <kbd className="kbd mono">{newSessionKey}</kbd>
                    )}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="popover-item"
                    data-testid="sidebar-quick-new-work"
                    onClick={() => {
                      setQuickNewOpen(false);
                      handleQuickNewWork();
                    }}
                  >
                    <span className="menu-item-label">
                      <BookOpen size={13} aria-hidden="true" />
                      <span>记一笔事项</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="popover-item"
                    data-testid="sidebar-quick-dispatch"
                    onClick={() => {
                      setQuickNewOpen(false);
                      handleQuickDispatch();
                    }}
                  >
                    <span className="menu-item-label">
                      <Send size={13} aria-hidden="true" />
                      <span>派发后台任务</span>
                    </span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
        {visibleHosts.length > 1 && (
          <HostScopeHeader
            hosts={snapshot.hosts}
            hostScope={effectiveScope}
            onChangeHostScope={handleHostScopeChange}
            onCreateSession={onCreateSession}
            hiddenHostIds={snapshot.hiddenHostIds}
            onUnhideHost={(id) => void bridge.unhideHost(id)}
            onManageWorkspaces={handleManageWorkspaces}
            actionMode="workspace"
          />
        )}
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
      </div>
      <div
        className="session-scroll"
        ref={listRef}
        onMouseLeave={() => dismissPeek(undefined, "hover")}
        onScroll={() => {
          dismissPeek();
          setContextMenu(null);
          setGroupMenu(null);
          setWorktreeMenu(null);
        }}
      >
        {isMainListEmpty ? (
          isSidebarHydrating ? (
            <div
              className="sidebar-loading-skeleton"
              role="status"
              aria-live="polite"
              aria-label="正在同步工作区与会话…"
              data-testid="sidebar-loading-skeleton"
            >
              {[0, 1, 2, 3].map((idx) => (
                <div
                  key={idx}
                  className="sidebar-skeleton-row"
                  aria-hidden="true"
                >
                  <span
                    className="sidebar-skeleton-line primary"
                    style={{ width: `${72 - idx * 7}%` }}
                  />
                  <span
                    className="sidebar-skeleton-line secondary"
                    style={{ width: `${46 + (idx % 2) * 14}%` }}
                  />
                </div>
              ))}
            </div>
          ) : hiddenByFilterCount > 0 ? (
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
          ) : hasFilterOrScope &&
            (visibleTotalCount > 0 || registeredWorkspaceCount > 0) ? (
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
          <>
            {liveStrip.totalCount > 0 && (
              <div
                className="sidebar-live-strip"
                data-testid="sidebar-live-strip"
                role="region"
                aria-label="正在发生"
              >
                <div className="sidebar-live-head">
                  <span className="sidebar-live-label">正在发生</span>
                  <span className="sidebar-live-count tnum">
                    {liveStrip.totalCount}
                  </span>
                </div>
                <div className="sidebar-live-list">
                  {liveStrip.visible.map((s) => {
                    const liveNodeId = `live::${s.id}`;
                    const isAttention =
                      s.status === "approval" || s.status === "question";
                    const isLiveActive =
                      isSessionCanvasActive &&
                      s.id === snapshot.activeSessionId;
                    const isLiveCursor = activeTreeFocusId === liveNodeId;
                    const statusLabel =
                      s.status === "approval"
                        ? "待审批"
                        : s.status === "question"
                          ? "待回复"
                          : s.elapsed || "运行中";
                    return (
                      <div
                        key={s.id}
                        role="button"
                        tabIndex={0}
                        className={`sidebar-live-row${isLiveActive ? " active" : ""}${isLiveCursor ? " cursor" : ""}${isAttention ? " is-attention" : " is-running"}`}
                        data-session-id={s.id}
                        data-tree-node-id={liveNodeId}
                        data-tree-node-kind="live"
                        data-live-strip-row="true"
                        data-live-status={s.status}
                        data-focus-primary={
                          primaryFocusId === liveNodeId ? "true" : undefined
                        }
                        title={`${s.title} · ${statusLabel}`}
                        onFocus={() => {
                          setFocusedTreeNodeId(liveNodeId);
                          setCursor(s.id);
                        }}
                        onClick={() => {
                          setFocusedTreeNodeId(liveNodeId);
                          setCursor(s.id);
                          onSelectSession(s.id);
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openSessionContextMenu(s, e.clientX, e.clientY);
                        }}
                      >
                        <span
                          className={`status-dot ${
                            isAttention
                              ? "dot-approval"
                              : "dot-working pulse-dot"
                          } sidebar-live-dot`}
                          aria-hidden="true"
                        />
                        <span className="sidebar-live-title">{s.title}</span>
                        <span
                          className={`sidebar-live-metric mono ${
                            isAttention ? "metric-approval" : "metric-working"
                          }`}
                        >
                          {statusLabel}
                        </span>
                      </div>
                    );
                  })}
                  {liveStrip.totalCount > LIVE_STRIP_MAX_ITEMS && (
                    <button
                      type="button"
                      className="sidebar-live-more"
                      data-testid="sidebar-live-strip-more"
                      onClick={() => {
                        if (onFocusLiveActivityInGraph) {
                          onFocusLiveActivityInGraph();
                        } else if (onSelectWorkLedger) {
                          onSelectWorkLedger();
                        } else {
                          onSelectTab("work");
                        }
                      }}
                    >
                      <span>查看全部 ({liveStrip.totalCount})</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {workspaceRenderModels.map((model) => {
              const {
                ws,
                wsAutoSig,
                isExpanded,
                wsWorkRows,
                activeWorkRows,
                doneWorkRows,
                doneGroupKey,
                doneState,
                claimedBoundSessionIds,
                effectiveFlatDraft,
                effectivePendingWtDraft,
                effectiveWtDrafts,
                unboundFlatPartition,
                unboundFlatOlderKey,
                unboundFlatOlderState,
                threeLevelUnboundPartition,
                threeLevelUnboundOlderKey,
                threeLevelUnboundOlderState,
                unboundWorktreeSessionsCount,
                wsVisibleSessionCount,
                unboundNodeKey,
                isUnboundCollapsed,
                peripheralUrgent,
              } = model;
              const isCollapsed = !isExpanded;
              const isMenuOpen = groupMenu?.groupKey === ws.key;
              const isWsCursor = activeTreeFocusId === ws.nodeId;
              const wsCtx = buildWorkspaceContext(ws);
              const matchesActiveWs = doesActiveWorkspaceMatchNode(
                snapshot.activeWorkspace,
                ws,
              );
              const matchesSpecificWt = Boolean(
                ws.isThreeLevel &&
                  snapshot.activeWorkspace?.worktreePath &&
                  ws.worktrees.some((wt) =>
                    doesActiveWorkspaceMatchWorktree(
                      snapshot.activeWorkspace,
                      ws,
                      wt,
                    ),
                  ),
              );
              const isWsActive =
                isWorkspaceOnlyActive &&
                matchesActiveWs &&
                (!matchesSpecificWt || isCollapsed);
              const isWsCollapsedContext =
                !isWsActive && isCollapsed && matchesActiveWs;
              const isGraphFocused = Boolean(
                effectiveCanvasMode === "work_ledger" &&
                  focusedGraphProject &&
                  focusedGraphProject.toLowerCase() ===
                    ws.project.toLowerCase(),
              );
              const isEmptyFlat =
                !ws.isThreeLevel &&
                wsWorkRows.length === 0 &&
                unboundWorktreeSessionsCount === 0;
              const siblingWtIds = ws.worktrees
                .filter(
                  (w) =>
                    w.sessions.some((s) => !claimedBoundSessionIds.has(s.id)) ||
                    Boolean(w.draft && !claimedBoundSessionIds.has(w.draft.id)),
                )
                .map((w) => w.nodeId);
              const pendingBranchLabel =
                effectivePendingWtDraft?.draftGit?.branchName?.trim() ||
                "新 Worktree";

              return (
                <div
                  key={ws.key}
                  className={`session-group ws-tree-group${isEmptyFlat ? " is-empty" : ""}${ws.hostOffline ? " is-offline" : ""}`}
                  data-empty-workspace={
                    wsVisibleSessionCount === 0 && wsWorkRows.length === 0
                      ? "true"
                      : undefined
                  }
                  data-workspace-id={ws.workspaceId}
                >
                  <div
                    className={`ws-tree-header${isWsActive ? " active" : ""}${isGraphFocused ? " is-graph-focused" : ""}${isWsCollapsedContext ? " has-active-context" : ""}${isMenuOpen ? " menu-open" : ""}${isWsCursor ? " cursor" : ""}`}
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    data-tree-node-id={ws.nodeId}
                    data-tree-node-kind="workspace"
                    data-workspace-project={ws.project}
                    data-active-workspace={matchesActiveWs ? "true" : undefined}
                    data-graph-focused={isGraphFocused ? "true" : undefined}
                    data-focus-primary={
                      primaryFocusId === ws.nodeId ? "true" : undefined
                    }
                    title={ws.cwd || ws.project}
                    onFocus={() => setFocusedTreeNodeId(ws.nodeId)}
                    onClick={() =>
                      handleWorkspaceRowClick(ws, wsCtx, wsAutoSig, isExpanded)
                    }
                    onDoubleClick={() => {
                      if (
                        effectiveCanvasMode !== "work_ledger" &&
                        onFocusWorkspaceInGraph
                      ) {
                        onFocusWorkspaceInGraph(ws.project);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openWorkspaceGroupMenu(ws, e.clientX, e.clientY);
                    }}
                  >
                    <button
                      type="button"
                      tabIndex={-1}
                      className="ws-tree-chevron"
                      aria-label={
                        isCollapsed
                          ? `展开 ${ws.project}`
                          : `折叠 ${ws.project}`
                      }
                      title={
                        isCollapsed
                          ? "展开 (Alt+点击 批量展开)"
                          : "折叠 (Alt+点击 批量折叠)"
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        dismissPeek();
                        setFocusedTreeNodeId(ws.nodeId);
                        toggleWorkspaceExpanded(
                          ws.nodeId,
                          wsAutoSig,
                          isExpanded,
                          e.altKey ? allWorkspaceBatchTargets : undefined,
                        );
                      }}
                    >
                      {isCollapsed ? (
                        <ChevronRight size={12} />
                      ) : (
                        <ChevronDown size={12} />
                      )}
                    </button>
                    <span className="ws-tree-icon" aria-hidden="true">
                      {ws.isGitRepo ? (
                        <GitBranch size={13} />
                      ) : (
                        <Folder size={13} />
                      )}
                    </span>
                    <span className="ws-tree-name">{ws.project}</span>
                    {!ws.isLocalHost && (
                      <span className="ws-host-pill" title={ws.hostName}>
                        {ws.hostName}
                      </span>
                    )}
                    <span className="ws-tree-meta">
                      {isCollapsed && peripheralUrgent && (
                        <span
                          className={`status-dot ${
                            peripheralUrgent === "approval"
                              ? "dot-approval"
                              : "dot-working"
                          } tree-collapsed-dot`}
                          data-testid={`ws-peripheral-dot-${ws.project}`}
                          title={
                            peripheralUrgent === "approval"
                              ? "有待处理会话"
                              : "有运行中会话"
                          }
                          aria-hidden="true"
                        />
                      )}
                      {wsVisibleSessionCount > 0 && (
                        <span className="ws-tree-count tnum">
                          {wsVisibleSessionCount}
                        </span>
                      )}
                    </span>
                    <div
                      className="ws-tree-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {wsCtx && onOpenWorkspaceFiles && (
                        <button
                          type="button"
                          className="icon-btn ws-tree-action group-files-btn"
                          disabled={ws.hostOffline}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenWorkspaceFiles(wsCtx);
                          }}
                          aria-label={`浏览 ${ws.project} 工作区文件`}
                          title={
                            ws.hostOffline ? "节点离线" : "浏览工作区文件 (O)"
                          }
                        >
                          <FolderTree size={12} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn ws-tree-action group-more-btn"
                        aria-expanded={isMenuOpen}
                        aria-haspopup="menu"
                        aria-label={`项目 ${ws.project} 更多操作`}
                        title="项目操作"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isMenuOpen) {
                            setGroupMenu(null);
                            return;
                          }
                          const rect = e.currentTarget.getBoundingClientRect();
                          openWorkspaceGroupMenu(
                            ws,
                            rect.left,
                            rect.bottom + 4,
                          );
                        }}
                      >
                        <MoreHorizontal size={12} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn ws-tree-action group-add-btn"
                        disabled={ws.hostOffline}
                        onClick={(e) => {
                          e.stopPropagation();
                          expandNodeIds(getWorkspaceSessionExpandIds(ws));
                          onCreateSession(ws.hostId, ws.project);
                        }}
                        aria-label={`在 ${ws.project} 新建会话`}
                        title={ws.hostOffline ? "节点离线" : "新建会话"}
                      >
                        <Plus size={12} />
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <>
                      {wsWorkRows.length > 0 && (
                        <div
                          className="sidebar-ws-works"
                          role="group"
                          data-testid={`sidebar-ws-works-${ws.project}`}
                        >
                          {activeWorkRows.map((entry) =>
                            renderWorkNode({
                              work: entry.work,
                              hostId: ws.hostId,
                              hostOffline: ws.hostOffline,
                              boundSessions: entry.boundSessions,
                              workspaces: entry.workspaces,
                              mountCwd: entry.mountCwd,
                              wsCwd: ws.cwd,
                            }),
                          )}
                          {doneWorkRows.length > 0 && (
                            <div
                              className="sidebar-done-works"
                              data-testid={`sidebar-done-works-${ws.project}`}
                            >
                              <button
                                type="button"
                                className="sidebar-done-works-toggle"
                                aria-expanded={doneState.isExpanded}
                                onClick={() =>
                                  toggleDoneWorkGroup(
                                    doneGroupKey,
                                    doneState.autoSig,
                                    doneState.isExpanded,
                                  )
                                }
                                data-testid={`sidebar-done-works-toggle-${ws.project}`}
                              >
                                {doneState.isExpanded ? (
                                  <ChevronDown size={11} aria-hidden="true" />
                                ) : (
                                  <ChevronRight size={11} aria-hidden="true" />
                                )}
                                <WorkStatusMark
                                  status="done"
                                  size={11}
                                  decorative
                                  className="sidebar-done-works-icon"
                                />
                                <span>已完成 ({doneWorkRows.length})</span>
                              </button>
                              {doneState.isExpanded && (
                                <div
                                  className="sidebar-done-works-list"
                                  role="group"
                                  data-testid={`sidebar-done-works-list-${ws.project}`}
                                >
                                  {doneWorkRows.map((entry) =>
                                    renderWorkNode({
                                      work: entry.work,
                                      hostId: ws.hostId,
                                      hostOffline: ws.hostOffline,
                                      boundSessions: entry.boundSessions,
                                      workspaces: entry.workspaces,
                                      mountCwd: entry.mountCwd,
                                      wsCwd: ws.cwd,
                                    }),
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {wsWorkRows.length > 0 ? (
                        <>
                          {ws.isThreeLevel && (() => {
                            const isolatedWorktrees = ws.worktrees.filter(
                              (wt) => !wt.worktree.isMain,
                            );
                            if (isolatedWorktrees.length === 0) return null;
                            const isolatedNodeKey = `${ws.nodeId}:isolated`;
                            const isIsolatedCollapsed =
                              collapsedNodes.has(isolatedNodeKey);
                            return (
                              <div
                                className="sidebar-unbound-section sidebar-isolated-section"
                                data-testid={`sidebar-ws-isolated-${ws.project}`}
                              >
                                <button
                                  type="button"
                                  className="sidebar-unbound-head"
                                  aria-expanded={!isIsolatedCollapsed}
                                  onClick={() =>
                                    toggleNodeCollapsed(isolatedNodeKey)
                                  }
                                >
                                  {isIsolatedCollapsed ? (
                                    <ChevronRight size={11} aria-hidden="true" />
                                  ) : (
                                    <ChevronDown size={11} aria-hidden="true" />
                                  )}
                                  <GitFork size={11} aria-hidden="true" />
                                  <span>隔离环境</span>
                                  <span className="sidebar-unbound-count tnum">
                                    {isolatedWorktrees.length}
                                  </span>
                                </button>
                                {!isIsolatedCollapsed && (
                                  <div className="tree-children" role="group">
                                    {isolatedWorktrees.map((wt) => {
                                      const wtCtx = buildWorktreeContext(ws, wt);
                                      const isWtActive =
                                        isWorkspaceOnlyActive &&
                                        doesActiveWorkspaceMatchWorktree(
                                          snapshot.activeWorkspace,
                                          ws,
                                          wt,
                                        );
                                      const isExternal = !wt.worktree.isManaged;
                                      return (
                                        <div
                                          key={wt.nodeId}
                                          className={`wt-tree-row${isWtActive ? " active" : ""}`}
                                          role="button"
                                          tabIndex={0}
                                          data-tree-node-id={wt.nodeId}
                                          data-tree-node-kind="worktree"
                                          data-worktree-managed={
                                            wt.worktree.isManaged
                                              ? "true"
                                              : undefined
                                          }
                                          title={wt.worktree.path || wt.label}
                                          onClick={() => {
                                            setFocusedTreeNodeId(wt.nodeId);
                                            if (wtCtx) {
                                              handleSelectWorkspace(wtCtx);
                                            }
                                          }}
                                          onContextMenu={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            openWorktreeRowMenu(
                                              ws,
                                              wt,
                                              e.clientX,
                                              e.clientY,
                                            );
                                          }}
                                        >
                                          <span
                                            className={`wt-tree-icon${
                                              wt.worktree.isManaged
                                                ? " is-managed"
                                                : " is-external"
                                            }`}
                                            aria-hidden="true"
                                          >
                                            <GitFork size={12} />
                                          </span>
                                          <span className="wt-tree-label mono">
                                            {wt.label}
                                          </span>
                                          {isExternal && (
                                            <span
                                              className="wt-external-tag"
                                              title={`外部 Worktree · ${wt.worktree.path}`}
                                            >
                                              外部
                                            </span>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                          {unboundWorktreeSessionsCount > 0 && (
                            <div
                              className="sidebar-unbound-section"
                              data-testid={`sidebar-unbound-sessions-${ws.project}`}
                            >
                              <button
                                type="button"
                                className="sidebar-unbound-head"
                                aria-expanded={!isUnboundCollapsed}
                                onClick={() =>
                                  toggleNodeCollapsed(unboundNodeKey)
                                }
                              >
                                {isUnboundCollapsed ? (
                                  <ChevronRight size={11} aria-hidden="true" />
                                ) : (
                                  <ChevronDown size={11} aria-hidden="true" />
                                )}
                                <span>独立对话</span>
                                <span className="sidebar-unbound-count tnum">
                                  {unboundWorktreeSessionsCount}
                                </span>
                              </button>
                              {!isUnboundCollapsed &&
                                (ws.isThreeLevel ? (
                                  <div className="tree-children" role="group">
                                    {effectiveWtDrafts.map((d) =>
                                      renderRow(d, false, true),
                                    )}
                                    {effectivePendingWtDraft &&
                                      renderRow(
                                        effectivePendingWtDraft,
                                        false,
                                        true,
                                      )}
                                    {threeLevelUnboundPartition.visible.map((s) =>
                                      renderSessionWithSubagents(s, true, true),
                                    )}
                                    {threeLevelUnboundPartition.older.length > 0 && (
                                      <div
                                        className="sidebar-older-sessions"
                                        data-testid={`sidebar-older-sessions-${ws.project}`}
                                      >
                                        <button
                                          type="button"
                                          className="sidebar-older-toggle"
                                          aria-expanded={
                                            threeLevelUnboundOlderState.isExpanded
                                          }
                                          data-testid={`sidebar-older-sessions-toggle-${ws.project}`}
                                          onClick={() =>
                                            toggleOlderSessionsGroup(
                                              threeLevelUnboundOlderKey,
                                              threeLevelUnboundOlderState.autoSig,
                                              threeLevelUnboundOlderState.isExpanded,
                                            )
                                          }
                                        >
                                          {threeLevelUnboundOlderState.isExpanded ? (
                                            <ChevronDown size={11} aria-hidden="true" />
                                          ) : (
                                            <ChevronRight size={11} aria-hidden="true" />
                                          )}
                                          <span>
                                            更早对话 ({threeLevelUnboundPartition.older.length})
                                          </span>
                                        </button>
                                        {threeLevelUnboundOlderState.isExpanded && (
                                          <div
                                            className="sidebar-older-list"
                                            role="group"
                                            data-testid={`sidebar-older-sessions-list-${ws.project}`}
                                          >
                                            {threeLevelUnboundPartition.older.map((s) =>
                                              renderSessionWithSubagents(
                                                s,
                                                true,
                                                true,
                                              ),
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <div className="ws-flat-sessions">
                                    {effectivePendingWtDraft &&
                                      renderRow(
                                        effectivePendingWtDraft,
                                        false,
                                        true,
                                      )}
                                    {effectiveFlatDraft &&
                                      renderRow(effectiveFlatDraft, false, false)}
                                    {unboundFlatPartition.visible.map((s) =>
                                      renderSessionWithSubagents(
                                        s,
                                        true,
                                        false,
                                      ),
                                    )}
                                    {unboundFlatPartition.older.length > 0 && (
                                      <div
                                        className="sidebar-older-sessions"
                                        data-testid={`sidebar-older-sessions-${ws.project}`}
                                      >
                                        <button
                                          type="button"
                                          className="sidebar-older-toggle"
                                          aria-expanded={
                                            unboundFlatOlderState.isExpanded
                                          }
                                          data-testid={`sidebar-older-sessions-toggle-${ws.project}`}
                                          onClick={() =>
                                            toggleOlderSessionsGroup(
                                              unboundFlatOlderKey,
                                              unboundFlatOlderState.autoSig,
                                              unboundFlatOlderState.isExpanded,
                                            )
                                          }
                                        >
                                          {unboundFlatOlderState.isExpanded ? (
                                            <ChevronDown size={11} aria-hidden="true" />
                                          ) : (
                                            <ChevronRight size={11} aria-hidden="true" />
                                          )}
                                          <span>
                                            更早对话 ({unboundFlatPartition.older.length})
                                          </span>
                                        </button>
                                        {unboundFlatOlderState.isExpanded && (
                                          <div
                                            className="sidebar-older-list"
                                            role="group"
                                            data-testid={`sidebar-older-sessions-list-${ws.project}`}
                                          >
                                            {unboundFlatPartition.older.map((s) =>
                                              renderSessionWithSubagents(
                                                s,
                                                true,
                                                false,
                                              ),
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                ))}
                            </div>
                          )}
                        </>
                      ) : ws.isThreeLevel ? (
                        <div className="tree-children" role="group">
                          {ws.worktrees.map((wt) => {
                            const wtUnboundSessions = wt.sessions.filter(
                              (s) => !claimedBoundSessionIds.has(s.id),
                            );
                            const wtDraft =
                              wt.draft && !claimedBoundSessionIds.has(wt.draft.id)
                                ? wt.draft
                                : null;
                            const wtPart = partitionIndependentSessions(
                              wtUnboundSessions,
                              activeForest,
                              { activeSessionAncestorIds, hasFilterQuery },
                            );
                            const wtOlderKey = `older-wt::${wt.nodeId}`;
                            const wtOlderState = resolveOlderSessionsState(
                              wtOlderKey,
                              wtPart,
                            );
                            const wtHasChildren =
                              wtUnboundSessions.length > 0 || Boolean(wtDraft);
                            const wtCollapsed =
                              wtHasChildren && collapsedNodes.has(wt.nodeId);
                            const isWtMenuOpen =
                              worktreeMenu?.nodeId === wt.nodeId;
                            const isWtCursor = activeTreeFocusId === wt.nodeId;
                            const wtCtx = buildWorktreeContext(ws, wt);
                            const isWtActive =
                              isWorkspaceOnlyActive &&
                              doesActiveWorkspaceMatchWorktree(
                                snapshot.activeWorkspace,
                                ws,
                                wt,
                              );
                            const isExternal =
                              !wt.worktree.isMain && !wt.worktree.isManaged;

                            return (
                              <div
                                key={wt.nodeId}
                                className="wt-tree-branch"
                                data-worktree-main={
                                  wt.worktree.isMain ? "true" : undefined
                                }
                                data-worktree-managed={
                                  wt.worktree.isManaged ? "true" : undefined
                                }
                              >
                                <div
                                  className={`wt-tree-row${isWtActive ? " active" : ""}${isWtMenuOpen ? " menu-open" : ""}${isWtCursor ? " cursor" : ""}`}
                                  role="button"
                                  tabIndex={0}
                                  aria-expanded={
                                    wtHasChildren ? !wtCollapsed : undefined
                                  }
                                  data-tree-node-id={wt.nodeId}
                                  data-tree-node-kind="worktree"
                                  data-focus-primary={
                                    primaryFocusId === wt.nodeId
                                      ? "true"
                                      : undefined
                                  }
                                  title={wt.worktree.path || wt.label}
                                  onFocus={() => setFocusedTreeNodeId(wt.nodeId)}
                                  onClick={() => {
                                    setFocusedTreeNodeId(wt.nodeId);
                                    if (wtCtx) handleSelectWorkspace(wtCtx);
                                  }}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    openWorktreeRowMenu(
                                      ws,
                                      wt,
                                      e.clientX,
                                      e.clientY,
                                    );
                                  }}
                                >
                                  {wtHasChildren ? (
                                    <button
                                      type="button"
                                      tabIndex={-1}
                                      className="wt-tree-chevron"
                                      aria-label={
                                        wtCollapsed
                                          ? `展开 ${wt.label}`
                                          : `折叠 ${wt.label}`
                                      }
                                      title={wtCollapsed ? "展开" : "折叠"}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        dismissPeek();
                                        setFocusedTreeNodeId(wt.nodeId);
                                        toggleNodeCollapsed(
                                          wt.nodeId,
                                          e.altKey ? siblingWtIds : undefined,
                                        );
                                      }}
                                    >
                                      {wtCollapsed ? (
                                        <ChevronRight size={11} />
                                      ) : (
                                        <ChevronDown size={11} />
                                      )}
                                    </button>
                                  ) : (
                                    <span
                                      className="wt-tree-chevron is-empty"
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span
                                    className={`wt-tree-icon${wt.worktree.isMain ? " is-main" : wt.worktree.isManaged ? " is-managed" : " is-external"}`}
                                    aria-hidden="true"
                                  >
                                    {wt.worktree.isMain ? (
                                      <Folder size={12} />
                                    ) : (
                                      <GitFork size={12} />
                                    )}
                                  </span>
                                  <span
                                    className={`wt-tree-label${!wt.worktree.isMain ? " mono" : ""}`}
                                  >
                                    {wt.label}
                                  </span>
                                  {wt.worktree.isMain && wt.branchLabel && (
                                    <span
                                      className="wt-main-branch mono"
                                      title={wt.branchLabel}
                                    >
                                      {wt.branchLabel}
                                    </span>
                                  )}
                                  {isExternal && (
                                    <span
                                      className="wt-external-tag"
                                      title={`外部 Worktree · ${wt.worktree.path}`}
                                    >
                                      外部
                                    </span>
                                  )}
                                  <span className="wt-tree-meta">
                                    {wtCollapsed &&
                                      (wt.urgentStatus === "approval" ||
                                        wt.urgentStatus === "running") && (
                                        <span
                                          className={`status-dot ${
                                            wt.urgentStatus === "approval"
                                              ? "dot-approval"
                                              : "dot-working"
                                          } tree-collapsed-dot`}
                                          title={
                                            wt.urgentStatus === "approval"
                                              ? "有待处理会话"
                                              : "有运行中会话"
                                          }
                                          aria-hidden="true"
                                        />
                                      )}
                                    {wtUnboundSessions.length > 0 && (
                                      <span className="wt-tree-count tnum">
                                        {wtUnboundSessions.length}
                                      </span>
                                    )}
                                  </span>
                                  <div
                                    className="wt-tree-actions"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    {wtCtx && onOpenWorkspaceFiles && (
                                      <button
                                        type="button"
                                        className="icon-btn group-files-btn"
                                        disabled={ws.hostOffline}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleOpenWorkspaceFiles(wtCtx);
                                        }}
                                        aria-label={`浏览 ${wt.label} 工作区文件`}
                                        title={
                                          ws.hostOffline
                                            ? "节点离线"
                                            : "浏览工作区文件 (O)"
                                        }
                                      >
                                        <FolderTree size={12} />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="icon-btn group-more-btn"
                                      aria-expanded={isWtMenuOpen}
                                      aria-haspopup="menu"
                                      aria-label={`Worktree ${wt.label} 更多操作`}
                                      title="Worktree 操作"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        if (isWtMenuOpen) {
                                          setWorktreeMenu(null);
                                          return;
                                        }
                                        const rect =
                                          e.currentTarget.getBoundingClientRect();
                                        openWorktreeRowMenu(
                                          ws,
                                          wt,
                                          rect.left,
                                          rect.bottom + 4,
                                        );
                                      }}
                                    >
                                      <MoreHorizontal size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className="icon-btn group-add-btn"
                                      disabled={ws.hostOffline}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        expandNodeIds([ws.nodeId, wt.nodeId]);
                                        createSessionInWorktree(
                                          ws.hostId,
                                          ws.project,
                                          wt.worktree.isMain
                                            ? { mode: "local" }
                                            : {
                                                mode: "existing-worktree",
                                                worktreePath: wt.worktree.path,
                                                worktreeBranch:
                                                  wt.worktree.branch ||
                                                  undefined,
                                                isManagedWorktree:
                                                  wt.worktree.isManaged,
                                              },
                                        );
                                      }}
                                      aria-label={`在 ${wt.label} 新建会话`}
                                      title={
                                        ws.hostOffline
                                          ? "节点离线"
                                          : wt.worktree.isMain
                                            ? "在主仓新建会话"
                                            : "在此 Worktree 新建会话"
                                      }
                                    >
                                      <Plus size={12} />
                                    </button>
                                  </div>
                                </div>

                                {wtHasChildren && !wtCollapsed && (
                                  <div className="tree-wt-sessions">
                                    {wtDraft && renderRow(wtDraft, false, true)}
                                    {wtPart.visible.map((s) =>
                                      renderSessionWithSubagents(s, true, true),
                                    )}
                                    {wtPart.older.length > 0 && (
                                      <div className="sidebar-older-sessions">
                                        <button
                                          type="button"
                                          className="sidebar-older-toggle"
                                          aria-expanded={wtOlderState.isExpanded}
                                          onClick={() =>
                                            toggleOlderSessionsGroup(
                                              wtOlderKey,
                                              wtOlderState.autoSig,
                                              wtOlderState.isExpanded,
                                            )
                                          }
                                        >
                                          {wtOlderState.isExpanded ? (
                                            <ChevronDown size={11} aria-hidden="true" />
                                          ) : (
                                            <ChevronRight size={11} aria-hidden="true" />
                                          )}
                                          <span>
                                            更早对话 ({wtPart.older.length})
                                          </span>
                                        </button>
                                        {wtOlderState.isExpanded && (
                                          <div
                                            className="sidebar-older-list"
                                            role="group"
                                          >
                                            {wtPart.older.map((s) =>
                                              renderSessionWithSubagents(
                                                s,
                                                true,
                                                true,
                                              ),
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                          {effectivePendingWtDraft && (
                            <div className="wt-pending-slot">
                              <div className="wt-pending-header">
                                <GitFork
                                  size={11}
                                  className="wt-pending-icon"
                                  aria-hidden="true"
                                />
                                <span className="wt-pending-label mono">
                                  + {pendingBranchLabel}
                                </span>
                              </div>
                              <div className="tree-wt-sessions">
                                {renderRow(effectivePendingWtDraft, false, true)}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : isEmptyFlat ? (
                        <div className="session-group-empty-hint">
                          <span>暂无会话</span>
                          {wsCtx && onOpenWorkspaceFiles && !ws.hostOffline && (
                            <>
                              <span
                                className="session-group-empty-sep"
                                aria-hidden="true"
                              >
                                ·
                              </span>
                              <button
                                type="button"
                                className="session-group-empty-link"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenWorkspaceFiles(wsCtx);
                                }}
                              >
                                浏览文件
                              </button>
                            </>
                          )}
                          {!ws.hostOffline && (
                            <>
                              <span
                                className="session-group-empty-sep"
                                aria-hidden="true"
                              >
                                ·
                              </span>
                              <button
                                type="button"
                                className="session-group-empty-link"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  expandNodeIds(
                                    getWorkspaceSessionExpandIds(ws),
                                  );
                                  onCreateSession(ws.hostId, ws.project);
                                }}
                              >
                                新建会话
                              </button>
                            </>
                          )}
                        </div>
                      ) : (
                        <div className="ws-flat-sessions">
                          {effectivePendingWtDraft && (
                            <div className="wt-pending-slot">
                              <div className="wt-pending-header">
                                <GitFork
                                  size={11}
                                  className="wt-pending-icon"
                                  aria-hidden="true"
                                />
                                <span className="wt-pending-label mono">
                                  + {pendingBranchLabel}
                                </span>
                              </div>
                              {renderRow(effectivePendingWtDraft, false, true)}
                            </div>
                          )}
                          {effectiveFlatDraft &&
                            renderRow(effectiveFlatDraft, false, false)}
                          {unboundFlatPartition.visible.map((s) =>
                            renderSessionWithSubagents(s, true, false),
                          )}
                          {unboundFlatPartition.older.length > 0 && (
                            <div
                              className="sidebar-older-sessions"
                              data-testid={`sidebar-older-sessions-${ws.project}`}
                            >
                              <button
                                type="button"
                                className="sidebar-older-toggle"
                                aria-expanded={unboundFlatOlderState.isExpanded}
                                data-testid={`sidebar-older-sessions-toggle-${ws.project}`}
                                onClick={() =>
                                  toggleOlderSessionsGroup(
                                    unboundFlatOlderKey,
                                    unboundFlatOlderState.autoSig,
                                    unboundFlatOlderState.isExpanded,
                                  )
                                }
                              >
                                {unboundFlatOlderState.isExpanded ? (
                                  <ChevronDown size={11} aria-hidden="true" />
                                ) : (
                                  <ChevronRight size={11} aria-hidden="true" />
                                )}
                                <span>
                                  更早对话 ({unboundFlatPartition.older.length})
                                </span>
                              </button>
                              {unboundFlatOlderState.isExpanded && (
                                <div
                                  className="sidebar-older-list"
                                  role="group"
                                  data-testid={`sidebar-older-sessions-list-${ws.project}`}
                                >
                                  {unboundFlatPartition.older.map((s) =>
                                    renderSessionWithSubagents(s, true, false),
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}

            {workTreeIndex.unmountedWorks.length > 0 && (() => {
              const isUnmountedExpanded = unmountedGroupState.isExpanded;
              const isUnmountedCursor =
                activeTreeFocusId === "unmounted::works";
              const activeUnmounted = workTreeIndex.unmountedWorks.filter(
                (entry) => entry.work.status !== "done",
              );
              const doneUnmounted = workTreeIndex.unmountedWorks.filter(
                (entry) => entry.work.status === "done",
              );
              const doneGroupKey = "done-works::unmounted";
              const {
                autoSig: doneAutoSig,
                isExpanded: isDoneExpanded,
              } = resolveDoneWorkGroupState(doneGroupKey, doneUnmounted);

              return (
                <div
                  className="session-group ws-tree-group sidebar-unmounted-group"
                  data-testid="sidebar-unmounted-works-group"
                >
                  <button
                    type="button"
                    className={`ws-tree-header sidebar-unmounted-header${isUnmountedCursor ? " cursor" : ""}`}
                    aria-expanded={isUnmountedExpanded}
                    data-testid="sidebar-unmounted-works-toggle"
                    data-tree-node-id="unmounted::works"
                    data-tree-node-kind="unmounted"
                    data-focus-primary={
                      primaryFocusId === "unmounted::works" ? "true" : undefined
                    }
                    onFocus={() => setFocusedTreeNodeId("unmounted::works")}
                    onClick={() =>
                      toggleUnmountedExpanded(
                        unmountedGroupState.autoSig,
                        isUnmountedExpanded,
                      )
                    }
                  >
                    <span className="ws-tree-chevron" aria-hidden="true">
                      {isUnmountedExpanded ? (
                        <ChevronDown size={12} />
                      ) : (
                        <ChevronRight size={12} />
                      )}
                    </span>
                    <span className="ws-tree-icon" aria-hidden="true">
                      <CircleDashed size={13} />
                    </span>
                    <span className="ws-tree-name">未绑定目录</span>
                    <span className="ws-tree-meta">
                      <span className="ws-tree-count tnum">
                        {workTreeIndex.unmountedWorks.length}
                      </span>
                    </span>
                  </button>
                  {isUnmountedExpanded && (
                    <div className="sidebar-ws-works" role="group">
                      {activeUnmounted.map((entry) =>
                        renderWorkNode({
                          work: entry.work,
                          hostId: entry.hostId,
                          hostOffline: entry.hostOffline,
                          mountCwd: entry.mountCwd,
                          boundSessions: entry.boundSessions,
                        }),
                      )}
                      {doneUnmounted.length > 0 && (
                        <div
                          className="sidebar-done-works"
                          data-testid="sidebar-done-works-unmounted"
                        >
                          <button
                            type="button"
                            className="sidebar-done-works-toggle"
                            aria-expanded={isDoneExpanded}
                            onClick={() =>
                              toggleDoneWorkGroup(
                                doneGroupKey,
                                doneAutoSig,
                                isDoneExpanded,
                              )
                            }
                            data-testid="sidebar-done-works-toggle-unmounted"
                          >
                            {isDoneExpanded ? (
                              <ChevronDown size={11} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={11} aria-hidden="true" />
                            )}
                            <WorkStatusMark
                              status="done"
                              size={11}
                              decorative
                              className="sidebar-done-works-icon"
                            />
                            <span>已完成 ({doneUnmounted.length})</span>
                          </button>
                          {isDoneExpanded && (
                            <div
                              className="sidebar-done-works-list"
                              role="group"
                              data-testid="sidebar-done-works-list-unmounted"
                            >
                              {doneUnmounted.map((entry) =>
                                renderWorkNode({
                                  work: entry.work,
                                  hostId: entry.hostId,
                                  hostOffline: entry.hostOffline,
                                  mountCwd: entry.mountCwd,
                                  boundSessions: entry.boundSessions,
                                }),
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}
            {unmatchedSessions.length > 0 && (
              <div
                className="session-group ws-tree-group sidebar-unmatched-group"
                data-testid="sidebar-unmatched-sessions-group"
              >
                <button
                  type="button"
                  className="ws-tree-header sidebar-unmatched-header"
                  aria-expanded={unmatchedGroupState.isExpanded}
                  data-testid="sidebar-unmatched-sessions-toggle"
                  onClick={() =>
                    toggleUnmatchedExpanded(
                      unmatchedGroupState.autoSig,
                      unmatchedGroupState.isExpanded,
                    )
                  }
                >
                  <span className="ws-tree-chevron" aria-hidden="true">
                    {unmatchedGroupState.isExpanded ? (
                      <ChevronDown size={12} />
                    ) : (
                      <ChevronRight size={12} />
                    )}
                  </span>
                  <span className="ws-tree-icon" aria-hidden="true">
                    <Folder size={13} />
                  </span>
                  <span className="ws-tree-name">
                    未归属目录对话 ({unmatchedSessions.length})
                  </span>
                </button>
                {unmatchedGroupState.isExpanded && (
                  <div
                    className="ws-flat-sessions sidebar-unmatched-list"
                    role="group"
                    data-testid="sidebar-unmatched-sessions-list"
                  >
                    {unmatchedSessions.map((s) =>
                      renderSessionWithSubagents(s, false, false),
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      <div className="sidebar-footer">
        <button
          type="button"
          className="settings-trigger"
          onClick={() => onOpenSettings()}
          data-testid="unified-settings-trigger"
          aria-label="打开设置"
          title={settingsKey ? `设置 (${settingsKey})` : "设置"}
        >
          <Settings size={13} />
          <span>设置</span>
        </button>
        {registeredWorkspaceCount === 0 && (
          <button
            type="button"
            className="settings-trigger sidebar-add-workspace-trigger"
            data-testid="sidebar-footer-add-workspace"
            onClick={() => {
              const targetHost =
                visibleHosts.find((h) => h.id === effectiveScope) ??
                visibleHosts.find((h) => h.status === "online") ??
                visibleHosts[0];
              if (!targetHost) return;
              if (onPickProjectFolder) onPickProjectFolder(targetHost.id);
              else void bridge.createWorkspace(targetHost.id);
            }}
            aria-label="添加工作区"
            title="添加一个工作区文件夹"
          >
            <FolderPlus size={13} />
            <span>添加工作区</span>
          </button>
        )}
      </div>
      {contextMenu && (
        <SessionContextMenu
          menu={contextMenu}
          capabilities={resolveSessionCapabilities(
            contextMenu.session,
            snapshot,
          )}
          isAttachedSubagent={isAttachedSubagent(
            snapshot.sessions,
            contextMenu.session,
          )}
          onClose={() => setContextMenu(null)}
          onRename={(s) => setRenamingId(s.id)}
          onFork={(s) => void bridge.forkSession(s.id)}
          onStopRun={(s) => void bridge.stopSession(s.id)}
          onDelete={(s) => void runDelete(s)}
          onRestore={(s) => restoreSession(s.id)}
          onRegisterWorkspace={
            unmatchedSessionIdSet.has(contextMenu.session.id)
              ? handleRegisterSessionWorkspace
              : undefined
          }
          onJumpToParent={
            contextMenu.session.parentSessionId &&
            snapshot.sessions.some(
              (item) => item.id === contextMenu.session.parentSessionId,
            )
              ? (parentId) => {
                  onSelectTab("sessions");
                  setCursor(parentId);
                  setFocusedTreeNodeId(parentId);
                  onSelectSession(parentId);
                }
              : undefined
          }
        />
      )}
      {groupMenu && (
        <WorkspaceGroupMenu
          menu={groupMenu}
          onClose={() => setGroupMenu(null)}
          onCreateSession={() => {
            const ws = projectTree.find((n) => n.key === groupMenu.groupKey);
            if (ws) expandNodeIds(getWorkspaceSessionExpandIds(ws));
            onCreateSession(groupMenu.hostId, groupMenu.project);
          }}
          onFocusInGraph={() => {
            if (onFocusWorkspaceInGraph) {
              onFocusWorkspaceInGraph(groupMenu.project);
            } else if (onSelectWorkLedger) {
              onSelectWorkLedger();
            } else {
              onSelectTab("work");
            }
          }}
          onOpenFiles={
            onOpenWorkspaceFiles && groupMenu.cwd
              ? () =>
                  handleOpenWorkspaceFiles({
                    hostId: groupMenu.hostId,
                    project: groupMenu.project,
                    cwd: groupMenu.cwd!,
                  })
              : undefined
          }
          onOpenDiff={
            onOpenWorkspaceDiff && groupMenu.isGitRepo && groupMenu.cwd
              ? () =>
                  handleOpenWorkspaceDiff({
                    hostId: groupMenu.hostId,
                    project: groupMenu.project,
                    cwd: groupMenu.cwd!,
                  })
              : undefined
          }
          onOpenCreateWorktree={
            onOpenCreateWorktree && groupMenu.cwd
              ? () =>
                  onOpenCreateWorktree({
                    hostId: groupMenu.hostId,
                    hostName: groupMenu.hostName,
                    isLocalHost: groupMenu.isLocal,
                    repoName: groupMenu.project,
                    repoCwd: groupMenu.cwd!,
                  })
              : undefined
          }
          onRemove={() => void handleRequestRemoveWorkspace(groupMenu)}
        />
      )}
      {worktreeMenu && (
        <WorktreeRowMenu
          menu={worktreeMenu}
          onClose={() => setWorktreeMenu(null)}
          onCreateSession={() => {
            const ws = projectTree.find(
              (n) =>
                n.hostId === worktreeMenu.hostId &&
                n.project === worktreeMenu.repoName,
            );
            expandNodeIds([
              ...(ws ? [ws.nodeId] : []),
              worktreeMenu.nodeId,
            ]);
            createSessionInWorktree(
              worktreeMenu.hostId,
              worktreeMenu.repoName,
              worktreeMenu.worktree.isMain
                ? { mode: "local" }
                : {
                    mode: "existing-worktree",
                    worktreePath: worktreeMenu.worktree.path,
                    worktreeBranch: worktreeMenu.worktree.branch || undefined,
                    isManagedWorktree: worktreeMenu.worktree.isManaged,
                  },
            );
          }}
          onOpenFiles={
            onOpenWorkspaceFiles && worktreeMenu.worktree.path
              ? () =>
                  handleOpenWorkspaceFiles({
                    hostId: worktreeMenu.hostId,
                    project: worktreeMenu.repoName,
                    cwd: worktreeMenu.repoRoot || worktreeMenu.worktree.path,
                    worktreePath: worktreeMenu.worktree.path,
                  })
              : undefined
          }
          onOpenDiff={
            onOpenWorkspaceDiff && worktreeMenu.worktree.path
              ? () =>
                  handleOpenWorkspaceDiff({
                    hostId: worktreeMenu.hostId,
                    project: worktreeMenu.repoName,
                    cwd: worktreeMenu.repoRoot || worktreeMenu.worktree.path,
                    worktreePath: worktreeMenu.worktree.path,
                  })
              : undefined
          }
          onRequestRemove={
            onRequestRemoveWorktree
              ? () =>
                  onRequestRemoveWorktree({
                    hostId: worktreeMenu.hostId,
                    hostName: worktreeMenu.hostName,
                    repoName: worktreeMenu.repoName,
                    repoRoot: worktreeMenu.repoRoot,
                    worktree: worktreeMenu.worktree,
                  })
              : undefined
          }
        />
      )}
      {resolvedPeek && (
        <SessionPeekCard
          peek={resolvedPeek}
          messages={snapshot.messagesBySession[resolvedPeek.session.id] ?? []}
        />
      )}
      {archiveConfirm && (
        <ArchiveConfirmModal
          session={archiveConfirm}
          busySubagentCount={
            activeForest.summaryByParent.get(archiveConfirm.id)?.busyCount ?? 0
          }
          onCancel={() => setArchiveConfirm(null)}
          onConfirm={(s) => void runDelete(s, true)}
        />
      )}
      {workspaceRemoveModal && (
        <WorkspaceRemoveConfirmModal
          modal={workspaceRemoveModal}
          onCancel={() => setWorkspaceRemoveModal(null)}
          onConfirm={handleConfirmRemoveWorkspace}
          onJumpToSession={(session) => {
            onSelectTab("sessions");
            setCursor(session.id);
            setFocusedTreeNodeId(session.id);
            onSelectSession(session.id);
          }}
        />
      )}
      {workspaceToast && (
        <WorkspaceUndoToast
          toast={workspaceToast}
          onUndo={handleUndoWorkspaceRemove}
          onDismiss={() => setWorkspaceToast(null)}
        />
      )}
    </aside>
  );
}
