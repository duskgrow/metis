import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Folder,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTopClose,
  PanelTopOpen,
  Quote,
  RefreshCw,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import {
  findBorrowableSessionId,
  isDraftSessionId,
} from "../bridge/snapshot-utils";
import type {
  ComposerAttachment,
  DesktopSnapshot,
  WorkspaceFileNode,
} from "../bridge/types";
import { formatBinding } from "../keyboard/registry";
import {
  SelectionPopover,
  type SelectionPopoverAction,
} from "./SelectionPopover";
import {
  buildSnippetContent,
  getSelectionRect,
  normalizeCodeLineRange,
} from "./selection-utils";

export interface FocusedFileTarget {
  path: string;
  startLine?: number;
  endLine?: number;
  nonce: number;
}

interface FilesViewProps {
  nodeId: string;
  workspaceId: string;
  sessionId?: string;
  cwd?: string;
  workspaceLabel?: string;
  isDraftSession?: boolean;
  borrowedSessionId?: string;
  wide?: boolean;
  active?: boolean;
  focusedFileTarget?: FocusedFileTarget | null;
  onAddAttachment?: (item: ComposerAttachment) => void;
}

interface SelectionPopoverState {
  mode: "text" | "gutter";
  startLine: number;
  endLine: number;
  rect: DOMRect;
  selectedText?: string;
}

function getBasename(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function formatLineTag(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}–L${endLine}`;
}

function createFileSnippetAttachment(
  filePath: string,
  lines: readonly string[],
  startLine: number,
  endLine: number,
): ComposerAttachment {
  const maxLine = Math.max(1, lines.length);
  const start = Math.max(1, Math.min(startLine, maxLine));
  const end = Math.max(start, Math.min(endLine, maxLine));
  const basename = getBasename(filePath);
  const { content, truncated } = buildSnippetContent(lines, start, end);
  return {
    id: `fs-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "file_snippet",
    label:
      start === end ? `${basename}:${start}` : `${basename}:${start}–${end}`,
    detail:
      start === end ? `${filePath}:${start}` : `${filePath}:${start}-${end}`,
    filePath,
    startLine: start,
    endLine: end,
    content,
    truncated,
  };
}

const MAX_TREE_CACHE_ENTRIES = 24;
const MAX_FILE_CONTENT_CACHE_ENTRIES = 60;

const treeCache = new Map<string, WorkspaceFileNode[]>();
const expandedCache = new Map<string, Record<string, boolean>>();
const fileContentCache = new Map<string, string>();

function setBoundedCache<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  maxEntries: number,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function invalidateScopeFileContentCache(scopeKey: string): void {
  const prefix = `${scopeKey}::`;
  for (const key of Array.from(fileContentCache.keys())) {
    if (key.startsWith(prefix)) {
      fileContentCache.delete(key);
    }
  }
}

const RESIZER_SIZE = 7;
const DEFAULT_TREE_H = 220;
const MIN_TREE_H = 96;
const MIN_VIEWER_H = 120;
const DEFAULT_TREE_W = 240;
const MIN_TREE_W = 150;
const MAX_TREE_W = 480;
const MIN_VIEWER_W = 200;
const KEYBOARD_NUDGE = 20;

function clampTreeSize(
  next: number,
  isWide: boolean,
  containerSize: number,
): number {
  if (isWide) {
    const max =
      containerSize > 0
        ? Math.max(
            MIN_TREE_W,
            Math.min(MAX_TREE_W, containerSize - RESIZER_SIZE - MIN_VIEWER_W),
          )
        : MAX_TREE_W;
    return Math.min(max, Math.max(MIN_TREE_W, Math.round(next)));
  }
  const max =
    containerSize > 0
      ? Math.max(MIN_TREE_H, containerSize - RESIZER_SIZE - MIN_VIEWER_H)
      : Math.max(MIN_TREE_H, Math.round(next));
  return Math.min(max, Math.max(MIN_TREE_H, Math.round(next)));
}

function collectInitialDirs(
  nodes: WorkspaceFileNode[],
  out: Record<string, boolean> = {},
): Record<string, boolean> {
  for (const node of nodes) {
    if (node.kind === "dir" && node.children !== undefined) {
      out[node.path] = true;
      collectInitialDirs(node.children, out);
    }
  }
  return out;
}

function setDirChildren(
  nodes: WorkspaceFileNode[],
  targetPath: string,
  children: WorkspaceFileNode[],
): WorkspaceFileNode[] {
  return nodes.map((node) => {
    if (node.kind !== "dir") return node;
    if (node.path === targetPath) return { ...node, children };
    if (node.children)
      return {
        ...node,
        children: setDirChildren(node.children, targetPath, children),
      };
    return node;
  });
}

function getAncestorDirPaths(filePath: string): string[] {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const parts = normalized.split("/");
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    ancestors.push(parts.slice(0, i).join("/"));
  }
  return ancestors;
}

function findDirNode(
  nodes: readonly WorkspaceFileNode[],
  dirPath: string,
): WorkspaceFileNode | null {
  for (const node of nodes) {
    if (node.kind !== "dir") continue;
    if (node.path === dirPath) return node;
    if (node.children) {
      const hit = findDirNode(node.children, dirPath);
      if (hit) return hit;
    }
  }
  return null;
}

export interface ResolvedFilesWorkspaceContext {
  readonly rawSessionId: string | undefined;
  readonly isDraft: boolean;
  readonly isAcp: boolean;
  readonly effectiveSessionId: string | undefined;
  readonly effectiveNodeId: string;
  readonly effectiveCwd: string | undefined;
  readonly missingWorkspaceContext: boolean;
  readonly hasActiveComposer: boolean;
}

export function resolveFilesWorkspaceContext(params: {
  nodeId?: string;
  sessionId?: string;
  cwd?: string;
  isDraftSession?: boolean;
  borrowedSessionId?: string;
  snapshot?: Pick<
    DesktopSnapshot,
    "activeSessionId" | "activeWorkspace" | "draftSession" | "hosts" | "sessions"
  > | null;
}): ResolvedFilesWorkspaceContext {
  const {
    nodeId,
    sessionId,
    cwd,
    isDraftSession = false,
    borrowedSessionId,
    snapshot,
  } = params;
  const rawSessionId =
    (sessionId ?? snapshot?.activeSessionId ?? "").trim() || undefined;
  const isDraft = Boolean(isDraftSession || isDraftSessionId(rawSessionId));
  const isAcp = Boolean(rawSessionId && rawSessionId.startsWith("acp-"));
  const matchedSession = rawSessionId
    ? snapshot?.sessions.find((s) => s.id === rawSessionId)
    : undefined;
  const resolvedBorrowed = isDraft
    ? (borrowedSessionId?.trim() ||
      (snapshot
        ? findBorrowableSessionId(snapshot.sessions, snapshot.draftSession)
        : undefined))
    : undefined;
  const effectiveSessionId = isDraft
    ? resolvedBorrowed
    : isAcp
      ? undefined
      : rawSessionId;
  const explicitCwd = cwd?.trim() || undefined;
  const activeWs = snapshot?.activeWorkspace ?? null;
  const activeWsCwd =
    activeWs?.worktreePath?.trim() || activeWs?.cwd?.trim() || undefined;
  const effectiveCwd =
    explicitCwd ||
    matchedSession?.cwd?.trim() ||
    (isDraft ? snapshot?.draftSession?.cwd?.trim() : undefined) ||
    activeWsCwd ||
    undefined;
  const preferActiveWorkspaceMeta =
    !rawSessionId && !explicitCwd && Boolean(activeWs);
  const effectiveNodeId =
    (preferActiveWorkspaceMeta ? activeWs?.hostId?.trim() : undefined) ||
    nodeId?.trim() ||
    matchedSession?.hostId?.trim() ||
    (isDraft ? snapshot?.draftSession?.hostId?.trim() : undefined) ||
    activeWs?.hostId?.trim() ||
    snapshot?.hosts[0]?.id ||
    "";
  const missingWorkspaceContext = !effectiveCwd && !effectiveSessionId;
  const hasActiveComposer = Boolean(rawSessionId);
  return {
    rawSessionId,
    isDraft,
    isAcp,
    effectiveSessionId,
    effectiveNodeId,
    effectiveCwd,
    missingWorkspaceContext,
    hasActiveComposer,
  };
}

export function buildFilesRequestOpts(
  hostId?: string,
  cwd?: string,
): { hostId?: string; cwd?: string } {
  return {
    ...(hostId ? { hostId } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

export interface VisibleFileTreeRow {
  readonly node: WorkspaceFileNode;
  readonly path: string;
  readonly kind: WorkspaceFileNode["kind"];
  readonly depth: number;
  readonly parentPath: string | null;
  readonly isExpanded: boolean;
  readonly firstChildPath: string | null;
}

export function flattenVisibleFileTree(
  nodes: readonly WorkspaceFileNode[],
  expanded: Readonly<Record<string, boolean>>,
  depth = 0,
  parentPath: string | null = null,
): VisibleFileTreeRow[] {
  const rows: VisibleFileTreeRow[] = [];
  for (const node of nodes) {
    const isDir = node.kind === "dir";
    const isExpanded = isDir && Boolean(expanded[node.path]);
    const children = isDir && isExpanded && node.children ? node.children : [];
    const firstChildPath = children.length > 0 ? (children[0]?.path ?? null) : null;
    rows.push({
      node,
      path: node.path,
      kind: node.kind,
      depth,
      parentPath,
      isExpanded,
      firstChildPath,
    });
    if (children.length > 0) {
      rows.push(...flattenVisibleFileTree(children, expanded, depth + 1, node.path));
    }
  }
  return rows;
}

export type FileTreeNavAction =
  | { readonly type: "focus"; readonly path: string }
  | { readonly type: "expand"; readonly node: WorkspaceFileNode }
  | { readonly type: "collapse"; readonly node: WorkspaceFileNode }
  | { readonly type: "toggle"; readonly node: WorkspaceFileNode }
  | { readonly type: "open"; readonly path: string };

export function resolveFileTreeKeyAction(
  rows: readonly VisibleFileTreeRow[],
  cursorPath: string | null,
  key: string,
): FileTreeNavAction | null {
  if (rows.length === 0) return null;
  const currentIdx = cursorPath
    ? rows.findIndex((row) => row.path === cursorPath)
    : -1;

  if (key === "j" || key === "ArrowDown") {
    if (currentIdx < 0) return { type: "focus", path: rows[0]!.path };
    const nextIdx = Math.min(rows.length - 1, currentIdx + 1);
    return { type: "focus", path: rows[nextIdx]!.path };
  }

  if (key === "k" || key === "ArrowUp") {
    if (currentIdx < 0) return { type: "focus", path: rows[rows.length - 1]!.path };
    const prevIdx = Math.max(0, currentIdx - 1);
    return { type: "focus", path: rows[prevIdx]!.path };
  }

  if (key === "l" || key === "ArrowRight") {
    if (currentIdx < 0) return { type: "focus", path: rows[0]!.path };
    const row = rows[currentIdx]!;
    if (row.kind === "dir") {
      if (!row.isExpanded) return { type: "expand", node: row.node };
      if (row.firstChildPath) return { type: "focus", path: row.firstChildPath };
      return null;
    }
    return { type: "open", path: row.path };
  }

  if (key === "h" || key === "ArrowLeft") {
    if (currentIdx < 0) return { type: "focus", path: rows[0]!.path };
    const row = rows[currentIdx]!;
    if (row.kind === "dir" && row.isExpanded) {
      return { type: "collapse", node: row.node };
    }
    if (row.parentPath) {
      return { type: "focus", path: row.parentPath };
    }
    return null;
  }

  if (key === "Enter") {
    if (currentIdx < 0) return { type: "focus", path: rows[0]!.path };
    const row = rows[currentIdx]!;
    if (row.kind === "dir") return { type: "toggle", node: row.node };
    return { type: "open", path: row.path };
  }

  return null;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

interface TreeRowsProps {
  nodes: WorkspaceFileNode[];
  depth: number;
  expanded: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  selectedPath: string | null;
  focusedPath: string | null;
  onFocusNode: (path: string) => void;
  onToggleDir: (node: WorkspaceFileNode) => void;
  onSelectFile: (path: string) => void;
}

function TreeRows({
  nodes,
  depth,
  expanded,
  loadingDirs,
  selectedPath,
  focusedPath,
  onFocusNode,
  onToggleDir,
  onSelectFile,
}: TreeRowsProps) {
  return (
    <>
      {nodes.map((node) => {
        const isDir = node.kind === "dir";
        const isOpen = Boolean(expanded[node.path]);
        const isLoading = Boolean(loadingDirs[node.path]);
        const isSelected = !isDir && selectedPath === node.path;
        const isFocused = focusedPath === node.path;
        return (
          <div key={node.path}>
            <button
              type="button"
              role="treeitem"
              aria-expanded={isDir ? isOpen : undefined}
              aria-selected={isSelected}
              className={`files-node-btn ${isSelected ? "active" : ""} ${isFocused ? "cursor" : ""}`}
              style={{ paddingLeft: 8 + depth * 14 }}
              onFocus={() => onFocusNode(node.path)}
              onClick={() => {
                onFocusNode(node.path);
                if (isDir) onToggleDir(node);
                else onSelectFile(node.path);
              }}
              title={node.path}
              data-tree-path={node.path}
              data-file-path={isDir ? undefined : node.path}
            >
              {isDir ? (
                <>
                  {isLoading ? (
                    <Loader2 size={12} style={{ flexShrink: 0 }} />
                  ) : isOpen ? (
                    <ChevronDown size={12} style={{ flexShrink: 0 }} />
                  ) : (
                    <ChevronRight size={12} style={{ flexShrink: 0 }} />
                  )}
                  <Folder
                    size={13}
                    style={{ flexShrink: 0, color: "var(--metis-text-muted)" }}
                  />
                </>
              ) : (
                <>
                  <span style={{ width: 12, flexShrink: 0 }} />
                  <FileText
                    size={13}
                    style={{ flexShrink: 0, color: "var(--metis-text-muted)" }}
                  />
                </>
              )}
              <span className="diff-file-path mono">{node.name}</span>
            </button>
            {isDir && isOpen && node.children && node.children.length > 0 && (
              <TreeRows
                nodes={node.children}
                depth={depth + 1}
                expanded={expanded}
                loadingDirs={loadingDirs}
                selectedPath={selectedPath}
                focusedPath={focusedPath}
                onFocusNode={onFocusNode}
                onToggleDir={onToggleDir}
                onSelectFile={onSelectFile}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

export function FilesView({
  nodeId,
  sessionId,
  cwd,
  workspaceLabel,
  isDraftSession = false,
  borrowedSessionId,
  wide = false,
  active = true,
  focusedFileTarget,
  onAddAttachment,
}: FilesViewProps) {
  const { bridge, snapshot } = useMetisBridge();
  const {
    effectiveSessionId,
    effectiveNodeId,
    effectiveCwd,
    missingWorkspaceContext,
    hasActiveComposer,
  } = resolveFilesWorkspaceContext({
    nodeId,
    sessionId,
    cwd,
    isDraftSession,
    borrowedSessionId,
    snapshot,
  });
  const canQuoteToChat = Boolean(onAddAttachment && hasActiveComposer);
  const scopeKey = `${effectiveNodeId}::${effectiveCwd ?? ""}::${effectiveSessionId ?? ""}`;
  const [tree, setTree] = useState<WorkspaceFileNode[]>(() =>
    !missingWorkspaceContext ? (treeCache.get(scopeKey) ?? []) : [],
  );
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    if (missingWorkspaceContext) return {};
    const cachedNodes = treeCache.get(scopeKey);
    if (!cachedNodes) return {};
    return {
      ...(expandedCache.get(scopeKey) ?? collectInitialDirs(cachedNodes)),
    };
  });
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [selectedState, setSelectedState] = useState<{
    scope: string;
    path: string;
  } | null>(null);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [loadedFilePath, setLoadedFilePath] = useState<string | null>(null);
  const [loadingTree, setLoadingTree] = useState<boolean>(
    () => !missingWorkspaceContext && !treeCache.has(scopeKey),
  );
  const [refreshingTree, setRefreshingTree] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [refreshingFile, setRefreshingFile] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [fileReloadTick, setFileReloadTick] = useState(0);
  const [treeHeight, setTreeHeight] = useState(DEFAULT_TREE_H);
  const [treeWidth, setTreeWidth] = useState(DEFAULT_TREE_W);
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [lineRange, setLineRange] = useState<{
    anchor: number;
    focus: number;
  } | null>(null);
  const [flashLineRange, setFlashLineRange] = useState<{
    start: number;
    end: number;
  } | null>(null);
  const [popover, setPopover] = useState<SelectionPopoverState | null>(null);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const codeScrollRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{
    wide: boolean;
    startPos: number;
    startSize: number;
    containerSize: number;
  } | null>(null);
  const restoreFocusRafRef = useRef<number | null>(null);
  const draggingGutterRef = useRef(false);
  const selectingTextRef = useRef(false);
  const lineRangeRef = useRef<{ anchor: number; focus: number } | null>(null);
  const prevScopeKeyRef = useRef<string>(scopeKey);
  const scopeKeyRef = useRef<string>(scopeKey);
  scopeKeyRef.current = scopeKey;
  const handledReloadTickRef = useRef<number>(0);
  const handledFileReloadTickRef = useRef<number>(0);
  const focusedFileTargetRef = useRef<FocusedFileTarget | null | undefined>(
    focusedFileTarget,
  );
  focusedFileTargetRef.current = focusedFileTarget;
  const treeStateRef = useRef<WorkspaceFileNode[]>(tree);
  treeStateRef.current = tree;
  const loadedFileRef = useRef<{ path: string | null; hasContent: boolean }>({
    path: loadedFilePath,
    hasContent: content !== null,
  });
  loadedFileRef.current = {
    path: loadedFilePath,
    hasContent: content !== null,
  };
  const handledJumpNonceRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const flashRafRef = useRef<number | null>(null);

  const selectedPath =
    selectedState && selectedState.scope === scopeKey
      ? selectedState.path
      : null;
  const lines = useMemo(
    () => (content !== null ? content.split("\n") : []),
    [content],
  );
  const visibleRows = useMemo(
    () => flattenVisibleFileTree(tree, expanded),
    [tree, expanded],
  );

  const focusTreeNodeByPath = useCallback((targetPath: string) => {
    setFocusedPath(targetPath);
    const treeEl = treeRef.current;
    if (!treeEl || !treeEl.isConnected) return;
    const buttons = treeEl.querySelectorAll<HTMLButtonElement>(
      "button[data-tree-path]",
    );
    for (const btn of buttons) {
      if (btn.dataset.treePath === targetPath) {
        btn.focus({ preventScroll: true });
        btn.scrollIntoView({ block: "nearest", behavior: "smooth" });
        break;
      }
    }
  }, []);

  const clearFlashState = useCallback(() => {
    if (flashTimerRef.current !== undefined) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = undefined;
    }
    if (flashRafRef.current !== null) {
      window.cancelAnimationFrame(flashRafRef.current);
      flashRafRef.current = null;
    }
    setFlashLineRange(null);
  }, []);

  const clearSelectionState = useCallback(() => {
    draggingGutterRef.current = false;
    selectingTextRef.current = false;
    lineRangeRef.current = null;
    setLineRange(null);
    setPopover(null);
    clearFlashState();
  }, [clearFlashState]);

  const dismissPopover = useCallback(() => {
    setPopover(null);
  }, []);

  const handleSelectFile = useCallback(
    (path: string) => {
      setSelectedState({ scope: scopeKey, path });
    },
    [scopeKey],
  );

  const handleRefreshTree = useCallback(() => {
    treeCache.delete(scopeKey);
    expandedCache.delete(scopeKey);
    invalidateScopeFileContentCache(scopeKey);
    setReloadTick((n) => n + 1);
  }, [scopeKey]);

  const handleRefreshFile = useCallback(() => {
    if (!selectedPath) return;
    fileContentCache.delete(`${scopeKey}::${selectedPath}`);
    setFileReloadTick((n) => n + 1);
  }, [scopeKey, selectedPath]);

  const handleToggleTree = useCallback(() => {
    setDragging(false);
    dragStartRef.current = null;
    setTreeCollapsed((prev) => !prev);
  }, []);

  const closePreview = useCallback(() => {
    const prevPath = selectedPath;
    clearSelectionState();
    setDragging(false);
    dragStartRef.current = null;
    setTreeCollapsed(false);
    setSelectedState(null);
    if (restoreFocusRafRef.current !== null) {
      window.cancelAnimationFrame(restoreFocusRafRef.current);
    }
    restoreFocusRafRef.current = window.requestAnimationFrame(() => {
      restoreFocusRafRef.current = null;
      const treeEl = treeRef.current;
      if (!treeEl || !treeEl.isConnected) return;
      let targetBtn: HTMLButtonElement | null = null;
      if (prevPath) {
        const buttons = treeEl.querySelectorAll<HTMLButtonElement>(
          "button[data-file-path]",
        );
        for (const btn of buttons) {
          if (btn.dataset.filePath === prevPath) {
            targetBtn = btn;
            break;
          }
        }
      }
      if (!targetBtn) {
        targetBtn = treeEl.querySelector<HTMLButtonElement>(
          "button.files-node-btn",
        );
      }
      if (targetBtn) {
        targetBtn.focus({ preventScroll: true });
      } else {
        treeEl.focus({ preventScroll: true });
      }
    });
  }, [selectedPath, clearSelectionState]);

  useEffect(() => {
    clearSelectionState();
    if (selectedPath === null) {
      setTreeCollapsed(false);
    }
  }, [selectedPath, scopeKey, clearSelectionState]);

  useEffect(
    () => () => {
      if (restoreFocusRafRef.current !== null) {
        window.cancelAnimationFrame(restoreFocusRafRef.current);
      }
      if (flashTimerRef.current !== undefined) {
        window.clearTimeout(flashTimerRef.current);
      }
      if (flashRafRef.current !== null) {
        window.cancelAnimationFrame(flashRafRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    handledJumpNonceRef.current = null;
    setSelectedState(null);
    setFocusedPath(null);
    setTreeCollapsed(false);
    setContent(null);
    setLoadedFilePath(null);
    setFileError(null);
    setDragging(false);
    dragStartRef.current = null;
  }, [scopeKey]);

  useEffect(() => {
    setDragging(false);
    dragStartRef.current = null;
  }, [wide]);

  useEffect(() => {
    if (active) return;
    draggingGutterRef.current = false;
    selectingTextRef.current = false;
    setDragging(false);
    dragStartRef.current = null;
    setPopover(null);
  }, [active]);

  useEffect(() => {
    if (missingWorkspaceContext) {
      setTree([]);
      setExpanded({});
      setLoadingDirs({});
      setSelectedState(null);
      setFocusedPath(null);
      setContent(null);
      setLoadedFilePath(null);
      setTreeError(null);
      setLoadingTree(false);
      setRefreshingTree(false);
      return;
    }
    const isManualRefresh = reloadTick !== handledReloadTickRef.current;
    if (isManualRefresh) {
      handledReloadTickRef.current = reloadTick;
    } else {
      const cachedNodes = treeCache.get(scopeKey);
      if (cachedNodes) {
        setBoundedCache(
          treeCache,
          scopeKey,
          cachedNodes,
          MAX_TREE_CACHE_ENTRIES,
        );
        const restoredExpanded = {
          ...(expandedCache.get(scopeKey) ?? collectInitialDirs(cachedNodes)),
        };
        const jumpPath = focusedFileTargetRef.current?.path;
        if (jumpPath) {
          for (const dir of getAncestorDirPaths(jumpPath)) {
            restoredExpanded[dir] = true;
          }
        }
        setBoundedCache(
          expandedCache,
          scopeKey,
          restoredExpanded,
          MAX_TREE_CACHE_ENTRIES,
        );
        setTree(cachedNodes);
        setExpanded(restoredExpanded);
        setLoadingDirs({});
        setTreeError(null);
        setLoadingTree(false);
        setRefreshingTree(false);
        return;
      }
    }
    let alive = true;
    const keepVisibleWhileRefreshing =
      isManualRefresh && treeStateRef.current.length > 0;
    if (keepVisibleWhileRefreshing) {
      setRefreshingTree(true);
    } else {
      setTree([]);
      setExpanded({});
      setLoadingTree(true);
    }
    setTreeError(null);
    setLoadingDirs({});
    void bridge
      .getWorkspaceFiles(
        effectiveNodeId,
        "",
        effectiveSessionId,
        buildFilesRequestOpts(effectiveNodeId, effectiveCwd),
      )
      .then((nodes) => {
        if (!alive) return;
        setBoundedCache(treeCache, scopeKey, nodes, MAX_TREE_CACHE_ENTRIES);
        setTree(nodes);
        const initialExpanded = collectInitialDirs(nodes);
        const jumpPath = focusedFileTargetRef.current?.path;
        if (jumpPath) {
          for (const dir of getAncestorDirPaths(jumpPath)) {
            initialExpanded[dir] = true;
          }
        }
        setBoundedCache(
          expandedCache,
          scopeKey,
          initialExpanded,
          MAX_TREE_CACHE_ENTRIES,
        );
        setExpanded(initialExpanded);
        setLoadingTree(false);
        setRefreshingTree(false);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        if (!keepVisibleWhileRefreshing) {
          setTree([]);
          setExpanded({});
          setSelectedState(null);
          setLoadedFilePath(null);
        }
        setTreeError(
          err instanceof Error && err.message
            ? err.message
            : "加载工作区文件列表失败",
        );
        setLoadingTree(false);
        setRefreshingTree(false);
      });
    return () => {
      alive = false;
    };
  }, [
    bridge,
    effectiveNodeId,
    effectiveSessionId,
    effectiveCwd,
    scopeKey,
    missingWorkspaceContext,
    reloadTick,
  ]);

  useEffect(() => {
    if (!selectedPath || missingWorkspaceContext) {
      setContent(null);
      setLoadedFilePath(null);
      setFileError(null);
      setLoadingFile(false);
      setRefreshingFile(false);
      return;
    }
    const contentKey = `${scopeKey}::${selectedPath}`;
    const isManualRefresh = fileReloadTick !== handledFileReloadTickRef.current;
    if (isManualRefresh) {
      handledFileReloadTickRef.current = fileReloadTick;
      fileContentCache.delete(contentKey);
    } else {
      const cachedText = fileContentCache.get(contentKey);
      if (cachedText !== undefined) {
        setBoundedCache(
          fileContentCache,
          contentKey,
          cachedText,
          MAX_FILE_CONTENT_CACHE_ENTRIES,
        );
        setContent(cachedText);
        setLoadedFilePath(selectedPath);
        setFileError(null);
        setLoadingFile(false);
        setRefreshingFile(false);
        return;
      }
    }
    let alive = true;
    const keepContentWhileRefreshing =
      isManualRefresh &&
      loadedFileRef.current.path === selectedPath &&
      loadedFileRef.current.hasContent;
    if (keepContentWhileRefreshing) {
      setRefreshingFile(true);
    } else {
      setLoadingFile(true);
    }
    setFileError(null);
    void bridge
      .readWorkspaceFile(
        effectiveNodeId,
        selectedPath,
        effectiveSessionId,
        buildFilesRequestOpts(effectiveNodeId, effectiveCwd),
      )
      .then((text) => {
        if (!alive) return;
        if (text !== null) {
          setBoundedCache(
            fileContentCache,
            contentKey,
            text,
            MAX_FILE_CONTENT_CACHE_ENTRIES,
          );
        }
        setContent(text);
        setLoadedFilePath(selectedPath);
        setLoadingFile(false);
        setRefreshingFile(false);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setContent(null);
        setLoadedFilePath(null);
        setFileError(
          err instanceof Error && err.message
            ? err.message
            : "读取文件内容失败",
        );
        setLoadingFile(false);
        setRefreshingFile(false);
      });
    return () => {
      alive = false;
    };
  }, [
    bridge,
    effectiveNodeId,
    effectiveCwd,
    selectedPath,
    effectiveSessionId,
    scopeKey,
    missingWorkspaceContext,
    fileReloadTick,
  ]);

  useEffect(() => {
    if (!focusedFileTarget?.path || missingWorkspaceContext) return;
    const targetPath = focusedFileTarget.path;
    setSelectedState({ scope: scopeKey, path: targetPath });
    setFocusedPath(targetPath);
    const ancestors = getAncestorDirPaths(targetPath);
    if (ancestors.length === 0) return;
    setExpanded((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const dir of ancestors) {
        if (!next[dir]) {
          next[dir] = true;
          changed = true;
        }
      }
      if (!changed) return prev;
      setBoundedCache(expandedCache, scopeKey, next, MAX_TREE_CACHE_ENTRIES);
      return next;
    });
  }, [
    focusedFileTarget?.path,
    focusedFileTarget?.nonce,
    scopeKey,
    missingWorkspaceContext,
  ]);

  useEffect(() => {
    if (!focusedFileTarget?.path || loadingTree || missingWorkspaceContext)
      return;
    const ancestors = getAncestorDirPaths(focusedFileTarget.path);
    if (ancestors.length === 0) return;
    let alive = true;
    const requestScopeKey = scopeKey;
    const loadMissingAncestors = async () => {
      let currentNodes: WorkspaceFileNode[] = treeStateRef.current;
      for (const dirPath of ancestors) {
        if (!alive) return;
        const dirNode = findDirNode(currentNodes, dirPath);
        if (!dirNode) break;
        if (dirNode.children !== undefined) continue;
        try {
          const children = await bridge.getWorkspaceFiles(
            effectiveNodeId,
            dirPath,
            effectiveSessionId,
            buildFilesRequestOpts(effectiveNodeId, effectiveCwd),
          );
          if (!alive) return;
          currentNodes = setDirChildren(currentNodes, dirPath, children);
          setTree((prev) => {
            const next = setDirChildren(prev, dirPath, children);
            setBoundedCache(
              treeCache,
              requestScopeKey,
              next,
              MAX_TREE_CACHE_ENTRIES,
            );
            return next;
          });
        } catch {
          break;
        }
      }
    };
    void loadMissingAncestors();
    return () => {
      alive = false;
    };
  }, [
    bridge,
    effectiveNodeId,
    effectiveSessionId,
    effectiveCwd,
    scopeKey,
    focusedFileTarget?.path,
    focusedFileTarget?.nonce,
    loadingTree,
    missingWorkspaceContext,
  ]);

  useEffect(() => {
    if (!active || !focusedFileTarget || loadingFile || content === null)
      return;
    if (loadedFilePath !== focusedFileTarget.path) return;
    if (handledJumpNonceRef.current === focusedFileTarget.nonce) return;
    handledJumpNonceRef.current = focusedFileTarget.nonce;

    if (
      typeof focusedFileTarget.startLine !== "number" ||
      focusedFileTarget.startLine < 1
    ) {
      if (codeScrollRef.current) codeScrollRef.current.scrollTop = 0;
      return;
    }

    const maxLine = Math.max(1, lines.length);
    const start = Math.max(1, Math.min(focusedFileTarget.startLine, maxLine));
    const rawEnd =
      typeof focusedFileTarget.endLine === "number"
        ? focusedFileTarget.endLine
        : start;
    const end = Math.max(start, Math.min(rawEnd, maxLine));

    clearFlashState();
    flashRafRef.current = window.requestAnimationFrame(() => {
      flashRafRef.current = null;
      const scrollEl = codeScrollRef.current;
      const rowEl = scrollEl?.querySelector<HTMLElement>(
        `[data-line-number="${start}"]`,
      );
      rowEl?.scrollIntoView({ behavior: "smooth", block: "center" });
      setFlashLineRange({ start, end });
      flashTimerRef.current = window.setTimeout(() => {
        setFlashLineRange(null);
        flashTimerRef.current = undefined;
      }, 1500);
    });
  }, [
    active,
    focusedFileTarget,
    loadingFile,
    content,
    loadedFilePath,
    lines.length,
    clearFlashState,
  ]);

  useEffect(() => {
    if (!active || !dragging || !selectedPath) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const delta = (start.wide ? e.clientX : e.clientY) - start.startPos;
      const next = clampTreeSize(
        start.startSize + delta,
        start.wide,
        start.containerSize,
      );
      if (start.wide) setTreeWidth(next);
      else setTreeHeight(next);
    };
    const onUp = () => {
      setDragging(false);
      dragStartRef.current = null;
    };
    document.body.style.cursor = wide ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
    return () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
    };
  }, [active, dragging, wide, selectedPath]);

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const shellRect = shellRef.current?.getBoundingClientRect();
    const treeRect = treeRef.current?.getBoundingClientRect();
    const measuredTree = wide
      ? treeRect && treeRect.width > 0
        ? treeRect.width
        : treeWidth
      : treeRect && treeRect.height > 0
        ? treeRect.height
        : treeHeight;
    const measuredContainer = wide
      ? (shellRect?.width ?? 0)
      : (shellRect?.height ?? 0);
    dragStartRef.current = {
      wide,
      startPos: wide ? e.clientX : e.clientY,
      startSize: measuredTree,
      containerSize: measuredContainer,
    };
    setDragging(true);
  };

  const handleResizerDoubleClick = () => {
    if (wide) setTreeWidth(DEFAULT_TREE_W);
    else setTreeHeight(DEFAULT_TREE_H);
  };

  const handleResizerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    let delta = 0;
    if (wide) {
      if (e.key === "ArrowLeft") delta = -KEYBOARD_NUDGE;
      else if (e.key === "ArrowRight") delta = KEYBOARD_NUDGE;
    } else {
      if (e.key === "ArrowUp") delta = -KEYBOARD_NUDGE;
      else if (e.key === "ArrowDown") delta = KEYBOARD_NUDGE;
    }
    if (delta === 0) return;
    e.preventDefault();
    const shellRect = shellRef.current?.getBoundingClientRect();
    const treeRect = treeRef.current?.getBoundingClientRect();
    const current = wide
      ? treeRect && treeRect.width > 0
        ? treeRect.width
        : treeWidth
      : treeRect && treeRect.height > 0
        ? treeRect.height
        : treeHeight;
    const containerSize = wide
      ? (shellRect?.width ?? 0)
      : (shellRect?.height ?? 0);
    const next = clampTreeSize(current + delta, wide, containerSize);
    if (wide) setTreeWidth(next);
    else setTreeHeight(next);
  };

  const syncTextSelection = useCallback(() => {
    if (draggingGutterRef.current) return;
    const scrollEl = codeScrollRef.current;
    if (!scrollEl || !selectedPath || content === null) {
      setPopover((prev) => (prev?.mode === "text" ? null : prev));
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setPopover((prev) => (prev?.mode === "text" ? null : prev));
      return;
    }
    const range = sel.getRangeAt(0);
    if (
      !scrollEl.contains(range.startContainer) ||
      !scrollEl.contains(range.endContainer)
    ) {
      setPopover((prev) => (prev?.mode === "text" ? null : prev));
      return;
    }
    const normalized = normalizeCodeLineRange(range, "data-line-number");
    if (!normalized) {
      setPopover((prev) => (prev?.mode === "text" ? null : prev));
      return;
    }
    const rect = getSelectionRect(range);
    if (!rect) {
      setPopover((prev) => (prev?.mode === "text" ? null : prev));
      return;
    }
    lineRangeRef.current = null;
    setLineRange(null);
    setPopover({
      mode: "text",
      startLine: normalized.startLine,
      endLine: normalized.endLine,
      rect,
      selectedText: sel.toString(),
    });
  }, [selectedPath, content]);

  useEffect(() => {
    if (!active || !selectedPath) return;
    const onWindowMouseUp = () => {
      if (draggingGutterRef.current) {
        draggingGutterRef.current = false;
        const current = lineRangeRef.current;
        const scrollEl = codeScrollRef.current;
        if (!current || !scrollEl) return;
        const startLine = Math.min(current.anchor, current.focus);
        const endLine = Math.max(current.anchor, current.focus);
        const bounds = scrollEl.getBoundingClientRect();
        let anchorRect: DOMRect | null = null;
        for (let ln = endLine; ln >= startLine; ln -= 1) {
          const rowEl = scrollEl.querySelector<HTMLElement>(
            `[data-line-number="${ln}"]`,
          );
          if (!rowEl) continue;
          const r = rowEl.getBoundingClientRect();
          if (r.bottom > bounds.top && r.top < bounds.bottom) {
            anchorRect = r;
            break;
          }
        }
        if (!anchorRect) {
          const fallbackEl =
            scrollEl.querySelector<HTMLElement>(
              `[data-line-number="${endLine}"]`,
            ) ??
            scrollEl.querySelector<HTMLElement>(
              `[data-line-number="${startLine}"]`,
            );
          if (fallbackEl) anchorRect = fallbackEl.getBoundingClientRect();
        }
        if (anchorRect) {
          setPopover({ mode: "gutter", startLine, endLine, rect: anchorRect });
        }
        return;
      }
      if (selectingTextRef.current) {
        selectingTextRef.current = false;
        syncTextSelection();
      }
    };
    const onWindowBlur = () => {
      draggingGutterRef.current = false;
      selectingTextRef.current = false;
    };
    window.addEventListener("mouseup", onWindowMouseUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("mouseup", onWindowMouseUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [active, selectedPath, syncTextSelection]);

  // First Esc clears active gutter lineRange before SelectionPopover or closePreview consumes it.
  useEffect(() => {
    if (!active || !lineRange) return;
    const onEscape = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape" || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      clearSelectionState();
    };
    window.addEventListener("keydown", onEscape, true);
    return () => {
      window.removeEventListener("keydown", onEscape, true);
    };
  }, [active, lineRange, clearSelectionState]);

  useEffect(() => {
    if (!active || !selectedPath || content === null || !canQuoteToChat || !onAddAttachment)
      return;
    const onQuoteSelection = (e: Event) => {
      if (e.defaultPrevented) return;
      if (lineRangeRef.current) {
        const startLine = Math.min(
          lineRangeRef.current.anchor,
          lineRangeRef.current.focus,
        );
        const endLine = Math.max(
          lineRangeRef.current.anchor,
          lineRangeRef.current.focus,
        );
        e.preventDefault();
        onAddAttachment(
          createFileSnippetAttachment(selectedPath, lines, startLine, endLine),
        );
        window.getSelection()?.removeAllRanges();
        clearSelectionState();
        return;
      }
      const scrollEl = codeScrollRef.current;
      const sel = window.getSelection();
      if (!scrollEl || !sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (
        !scrollEl.contains(range.startContainer) ||
        !scrollEl.contains(range.endContainer)
      )
        return;
      const normalized = normalizeCodeLineRange(range, "data-line-number");
      if (!normalized) return;
      e.preventDefault();
      onAddAttachment(
        createFileSnippetAttachment(
          selectedPath,
          lines,
          normalized.startLine,
          normalized.endLine,
        ),
      );
      sel.removeAllRanges();
      clearSelectionState();
    };
    window.addEventListener("metis:quote-selection", onQuoteSelection);
    return () => {
      window.removeEventListener("metis:quote-selection", onQuoteSelection);
    };
  }, [
    active,
    selectedPath,
    content,
    lines,
    canQuoteToChat,
    onAddAttachment,
    clearSelectionState,
  ]);

  const handleCodeMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest(".files-line-no"))
      return;
    clearFlashState();
    if (lineRangeRef.current !== null) {
      lineRangeRef.current = null;
      setLineRange(null);
      setPopover(null);
    }
    selectingTextRef.current = true;
  };

  const handleCodeMouseUp = () => {
    if (draggingGutterRef.current) return;
    selectingTextRef.current = false;
    syncTextSelection();
  };

  const handleGutterMouseDown = (
    e: ReactMouseEvent<HTMLSpanElement>,
    lineNo: number,
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    window.getSelection()?.removeAllRanges();
    clearFlashState();
    setPopover(null);
    viewerRef.current?.focus({ preventScroll: true });
    const prev = lineRangeRef.current;
    const next =
      e.shiftKey && prev
        ? { anchor: prev.anchor, focus: lineNo }
        : { anchor: lineNo, focus: lineNo };
    lineRangeRef.current = next;
    setLineRange(next);
    draggingGutterRef.current = true;
  };

  const handleRowMouseEnter = (lineNo: number) => {
    if (!draggingGutterRef.current) return;
    const prev = lineRangeRef.current;
    if (!prev || prev.focus === lineNo) return;
    const next = { anchor: prev.anchor, focus: lineNo };
    lineRangeRef.current = next;
    setLineRange(next);
  };

  const handleQuoteWholeFile = () => {
    if (!selectedPath || !canQuoteToChat || !onAddAttachment) return;
    onAddAttachment({
      id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: "file",
      label: selectedPath,
      filePath: selectedPath,
    });
  };

  const collapseDir = useCallback(
    (dirNode: WorkspaceFileNode) => {
      const requestScopeKey = scopeKey;
      setExpanded((prev) => {
        if (!prev[dirNode.path]) return prev;
        const next = { ...prev, [dirNode.path]: false };
        setBoundedCache(
          expandedCache,
          requestScopeKey,
          next,
          MAX_TREE_CACHE_ENTRIES,
        );
        return next;
      });
    },
    [scopeKey],
  );

  const expandDir = useCallback(
    (dirNode: WorkspaceFileNode) => {
      const requestScopeKey = scopeKey;
      setExpanded((prev) => {
        const next = { ...prev, [dirNode.path]: true };
        setBoundedCache(
          expandedCache,
          requestScopeKey,
          next,
          MAX_TREE_CACHE_ENTRIES,
        );
        return next;
      });
      if (dirNode.children !== undefined || loadingDirs[dirNode.path]) return;
      setLoadingDirs((prev) => ({ ...prev, [dirNode.path]: true }));
      void bridge
        .getWorkspaceFiles(
          effectiveNodeId,
          dirNode.path,
          effectiveSessionId,
          buildFilesRequestOpts(effectiveNodeId, effectiveCwd),
        )
        .then((children) => {
          const cachedBase = treeCache.get(requestScopeKey);
          if (cachedBase) {
            setBoundedCache(
              treeCache,
              requestScopeKey,
              setDirChildren(cachedBase, dirNode.path, children),
              MAX_TREE_CACHE_ENTRIES,
            );
          }
          if (scopeKeyRef.current !== requestScopeKey) return;
          setTree((prev) => {
            const next = setDirChildren(prev, dirNode.path, children);
            setBoundedCache(
              treeCache,
              requestScopeKey,
              next,
              MAX_TREE_CACHE_ENTRIES,
            );
            return next;
          });
        })
        .catch((err: unknown) => {
          if (scopeKeyRef.current !== requestScopeKey) return;
          setExpanded((prev) => {
            const next = { ...prev, [dirNode.path]: false };
            setBoundedCache(
              expandedCache,
              requestScopeKey,
              next,
              MAX_TREE_CACHE_ENTRIES,
            );
            return next;
          });
          setTreeError(
            err instanceof Error && err.message
              ? err.message
              : `加载目录 ${dirNode.path} 失败`,
          );
        })
        .finally(() => {
          if (scopeKeyRef.current !== requestScopeKey) return;
          setLoadingDirs((prev) => {
            const next = { ...prev };
            delete next[dirNode.path];
            return next;
          });
        });
    },
    [bridge, effectiveNodeId, effectiveSessionId, effectiveCwd, loadingDirs, scopeKey],
  );

  const handleToggleDir = useCallback(
    (dirNode: WorkspaceFileNode) => {
      if (expanded[dirNode.path]) {
        collapseDir(dirNode);
      } else {
        expandDir(dirNode);
      }
    },
    [expanded, collapseDir, expandDir],
  );

  const handleShellKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === "Escape" && selectedPath) {
      e.preventDefault();
      e.stopPropagation();
      if (lineRangeRef.current !== null || popover !== null) {
        clearSelectionState();
        return;
      }
      closePreview();
      return;
    }

    if (e.shiftKey) return;
    if (isEditableKeyboardTarget(e.target)) return;
    if (e.target instanceof Element && e.target.closest(".files-resizer")) return;
    if (selectedPath !== null && treeCollapsed) return;

    const targetEl = e.target instanceof HTMLElement ? e.target : null;
    const isNonTreeButton = Boolean(
      targetEl?.closest("button:not(.files-node-btn)"),
    );
    if (e.key === "Enter" && isNonTreeButton) return;

    const treeItemPath =
      targetEl?.closest<HTMLButtonElement>("button.files-node-btn")?.dataset
        .treePath ?? null;
    const currentCursor = treeItemPath ?? focusedPath ?? selectedPath;
    const action = resolveFileTreeKeyAction(visibleRows, currentCursor, e.key);
    if (!action) return;

    e.preventDefault();
    e.stopPropagation();
    switch (action.type) {
      case "focus":
        focusTreeNodeByPath(action.path);
        break;
      case "expand":
        setFocusedPath(action.node.path);
        expandDir(action.node);
        break;
      case "collapse":
        setFocusedPath(action.node.path);
        collapseDir(action.node);
        break;
      case "toggle":
        setFocusedPath(action.node.path);
        handleToggleDir(action.node);
        break;
      case "open":
        setFocusedPath(action.path);
        handleSelectFile(action.path);
        break;
    }
  };

  if (missingWorkspaceContext) {
    return (
      <div
        className="empty-state"
        data-testid="files-empty-workspace"
        style={{ color: "var(--metis-text-muted)" }}
      >
        选择工作区或会话后可浏览文件
      </div>
    );
  }
  if (loadingTree)
    return (
      <div className="empty-state" style={{ color: "var(--metis-text-muted)" }}>
        加载文件树…
      </div>
    );
  if (treeError && tree.length === 0) {
    return (
      <div
        className="empty-state"
        style={{
          color: "var(--metis-text-muted)",
          display: "flex",
          flexDirection: "column",
          gap: 10,
          alignItems: "center",
        }}
      >
        <span>{treeError}</span>
        <button
          type="button"
          className="btn-secondary"
          onClick={handleRefreshTree}
        >
          <RefreshCw size={12} />
          <span>重试</span>
        </button>
      </div>
    );
  }
  if (tree.length === 0) {
    return (
      <div
        className="empty-state"
        style={{
          color: "var(--metis-text-muted)",
          display: "flex",
          flexDirection: "column",
          gap: 10,
          alignItems: "center",
        }}
      >
        <span>工作区为空</span>
        <button
          type="button"
          className="btn-secondary"
          onClick={handleRefreshTree}
        >
          <RefreshCw size={12} />
          <span>刷新</span>
        </button>
      </div>
    );
  }

  const isSolo = selectedPath === null;
  const isTreeHidden = !isSolo && treeCollapsed;
  const shellClass = ["files-shell", wide ? "wide" : "", isSolo ? "solo" : ""]
    .filter(Boolean)
    .join(" ");
  const treeStyle = isTreeHidden
    ? { display: "none" as const }
    : isSolo
      ? undefined
      : wide
        ? { width: treeWidth }
        : { height: treeHeight };
  const normalizedLineRange = lineRange
    ? {
        start: Math.min(lineRange.anchor, lineRange.focus),
        end: Math.max(lineRange.anchor, lineRange.focus),
      }
    : null;
  const quoteShortcut = formatBinding("mod+.");

  const popoverActions: SelectionPopoverAction[] = [];
  if (popover && selectedPath && content !== null) {
    const lineTag = formatLineTag(popover.startLine, popover.endLine);
    if (popover.mode === "text") {
      if (canQuoteToChat && onAddAttachment) {
        popoverActions.push({
          id: "quote",
          label: `引用到对话 (${lineTag})`,
          shortcut: quoteShortcut,
          icon: <Quote size={12} />,
          primary: true,
          onSelect: () => {
            onAddAttachment(
              createFileSnippetAttachment(
                selectedPath,
                lines,
                popover.startLine,
                popover.endLine,
              ),
            );
            window.getSelection()?.removeAllRanges();
            clearSelectionState();
          },
        });
      }
      popoverActions.push({
        id: "copy",
        label: "复制",
        icon: <Copy size={12} />,
        primary: !canQuoteToChat,
        onSelect: () => {
          const text =
            popover.selectedText ?? window.getSelection()?.toString() ?? "";
          if (text) void navigator.clipboard?.writeText(text).catch(() => {});
          dismissPopover();
        },
      });
    } else {
      if (canQuoteToChat && onAddAttachment) {
        popoverActions.push({
          id: "quote",
          label: `引用 ${lineTag} 到对话`,
          shortcut: quoteShortcut,
          icon: <Quote size={12} />,
          primary: true,
          onSelect: () => {
            onAddAttachment(
              createFileSnippetAttachment(
                selectedPath,
                lines,
                popover.startLine,
                popover.endLine,
              ),
            );
            clearSelectionState();
          },
        });
      }
      popoverActions.push({
        id: "copy",
        label: "复制行",
        icon: <Copy size={12} />,
        primary: !canQuoteToChat,
        onSelect: () => {
          const text = lines
            .slice(popover.startLine - 1, popover.endLine)
            .join("\n");
          void navigator.clipboard?.writeText(text).catch(() => {});
          dismissPopover();
        },
      });
    }
  }

  return (
    <div
      ref={shellRef}
      className={shellClass}
      data-testid="files-view"
      onKeyDown={handleShellKeyDown}
    >
      <div
        ref={treeRef}
        className="files-tree"
        style={treeStyle}
        role="tree"
        aria-label="工作区文件树"
        data-focus-primary={active && !isTreeHidden ? "true" : undefined}
        tabIndex={-1}
      >
        <div
          style={{
            height: 28,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            padding: "0 4px 4px 8px",
            marginBottom: 4,
            borderBottom: "1px solid var(--metis-border-subtle)",
            flexShrink: 0,
          }}
        >
          <span
            style={{
              fontSize: 11,
              fontWeight: 500,
              color: "var(--metis-text-muted)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={effectiveCwd || workspaceLabel || "工作区文件"}
          >
            工作区文件
          </span>
          <button
            type="button"
            className="icon-btn icon-btn-sm files-viewer-close"
            onClick={handleRefreshTree}
            disabled={loadingTree || refreshingTree}
            aria-label="刷新文件树"
            title="刷新文件树"
            data-testid="files-tree-refresh"
          >
            <RefreshCw size={12} />
          </button>
        </div>
        {treeError && (
          <div
            style={{
              padding: "6px 8px",
              fontSize: 11.5,
              color: "var(--metis-danger, var(--metis-text-muted))",
            }}
          >
            {treeError}
          </div>
        )}
        <TreeRows
          nodes={tree}
          depth={0}
          expanded={expanded}
          loadingDirs={loadingDirs}
          selectedPath={selectedPath}
          focusedPath={focusedPath}
          onFocusNode={setFocusedPath}
          onToggleDir={handleToggleDir}
          onSelectFile={handleSelectFile}
        />
      </div>
      {selectedPath !== null && (
        <>
          {!isTreeHidden && (
            <div
              className={`files-resizer ${dragging ? "dragging" : ""}`}
              role="separator"
              tabIndex={0}
              aria-orientation={wide ? "vertical" : "horizontal"}
              aria-label={wide ? "调整文件树宽度" : "调整文件树高度"}
              aria-valuemin={wide ? MIN_TREE_W : MIN_TREE_H}
              aria-valuenow={Math.round(wide ? treeWidth : treeHeight)}
              title={
                wide
                  ? "拖拽调整宽度，双击恢复默认"
                  : "拖拽调整高度，双击恢复默认"
              }
              data-testid="files-resizer"
              onMouseDown={startResize}
              onDoubleClick={handleResizerDoubleClick}
              onKeyDown={handleResizerKeyDown}
            />
          )}
          <div
            ref={viewerRef}
            className="files-viewer"
            tabIndex={-1}
            onKeyUp={syncTextSelection}
          >
            <div className="files-viewer-head mono">
              <div className="files-viewer-title">
                <button
                  type="button"
                  className={`icon-btn icon-btn-sm files-tree-toggle${treeCollapsed ? " active" : ""}`}
                  onClick={handleToggleTree}
                  aria-label={treeCollapsed ? "展开文件树" : "收起文件树"}
                  title={treeCollapsed ? "展开文件树" : "收起文件树"}
                  aria-pressed={treeCollapsed}
                  data-testid="files-tree-toggle"
                >
                  {wide ? (
                    treeCollapsed ? (
                      <PanelLeftOpen size={13} />
                    ) : (
                      <PanelLeftClose size={13} />
                    )
                  ) : treeCollapsed ? (
                    <PanelTopOpen size={13} />
                  ) : (
                    <PanelTopClose size={13} />
                  )}
                </button>
                <span className="diff-file-path" title={selectedPath}>
                  {selectedPath}
                </span>
              </div>
              <div className="files-viewer-head-actions">
                {!loadingFile && content !== null && (
                  <span
                    className="tnum"
                    style={{ color: "var(--metis-text-muted)", flexShrink: 0 }}
                  >
                    {lines.length} 行
                  </span>
                )}
                <button
                  type="button"
                  className="icon-btn icon-btn-sm files-viewer-close"
                  onClick={handleRefreshFile}
                  disabled={loadingFile || refreshingFile}
                  aria-label="重新读取文件"
                  title="重新读取文件"
                  data-testid="files-viewer-refresh"
                >
                  <RefreshCw size={12} />
                </button>
                {onAddAttachment && (
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm files-viewer-close"
                    onClick={handleQuoteWholeFile}
                    disabled={!canQuoteToChat}
                    aria-label="引用整个文件到对话"
                    title={
                      canQuoteToChat
                        ? "引用整个文件到对话"
                        : "选择或新建会话后可引用到对话"
                    }
                    data-testid="files-quote-whole-file"
                  >
                    <Quote size={12} />
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn icon-btn-sm files-viewer-close"
                  onClick={closePreview}
                  aria-label="关闭文件预览"
                  title="关闭文件预览 (Esc)"
                  data-testid="files-preview-close"
                >
                  <X size={13} />
                </button>
              </div>
            </div>
            <div
              ref={codeScrollRef}
              className="files-code-scroll"
              data-select-scope="files"
              data-select-all-root="true"
              onMouseDown={handleCodeMouseDown}
              onMouseUp={handleCodeMouseUp}
              onScroll={dismissPopover}
            >
              {loadingFile ? (
                <div
                  className="empty-state"
                  style={{ color: "var(--metis-text-muted)" }}
                >
                  读取中…
                </div>
              ) : fileError ? (
                <div
                  className="empty-state"
                  style={{
                    color: "var(--metis-text-muted)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                    alignItems: "center",
                  }}
                >
                  <span>{fileError}</span>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={handleRefreshFile}
                  >
                    <RefreshCw size={12} />
                    <span>重试</span>
                  </button>
                </div>
              ) : content === null ? (
                <div
                  className="empty-state"
                  style={{ color: "var(--metis-text-muted)" }}
                >
                  无法读取该文件内容
                </div>
              ) : (
                lines.map((line, idx) => {
                  const lineNo = idx + 1;
                  const isRowSelected =
                    (normalizedLineRange !== null &&
                      lineNo >= normalizedLineRange.start &&
                      lineNo <= normalizedLineRange.end) ||
                    (flashLineRange !== null &&
                      lineNo >= flashLineRange.start &&
                      lineNo <= flashLineRange.end);
                  return (
                    <div
                      key={idx}
                      className={`files-code-row mono${isRowSelected ? " selected" : ""}`}
                      data-line-number={lineNo}
                      onMouseEnter={() => handleRowMouseEnter(lineNo)}
                    >
                      <span
                        className="files-line-no tnum"
                        role="button"
                        tabIndex={-1}
                        aria-label={`选择第 ${lineNo} 行`}
                        onMouseDown={(e) => handleGutterMouseDown(e, lineNo)}
                      >
                        {lineNo}
                      </span>
                      <span className="files-line-text">{line || " "}</span>
                    </div>
                  );
                })
              )}
            </div>
            <SelectionPopover
              rect={active ? (popover?.rect ?? null) : null}
              boundsRect={
                active && popover
                  ? (codeScrollRef.current?.getBoundingClientRect() ?? null)
                  : null
              }
              actions={popoverActions}
              onDismiss={dismissPopover}
              testId="files-selection-popover"
            />
          </div>
        </>
      )}
    </div>
  );
}
