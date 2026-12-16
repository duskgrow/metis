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
  AlertCircle,
  ChevronRight,
  Copy,
  FileDiff,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTopClose,
  PanelTopOpen,
  Plus,
  Quote,
  RefreshCw,
  Search,
  Send,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import { isDraftSessionId } from "../bridge/snapshot-utils";
import type {
  ComposerAttachment,
  DesktopSnapshot,
  DiffFileEntry,
  InlineDiffComment,
  RendererBridge,
} from "../bridge/types";
import { formatBinding } from "../keyboard/registry";
import {
  SelectionPopover,
  type SelectionPopoverAction,
} from "./SelectionPopover";
import { getSelectionRect } from "./selection-utils";
import {
  compareDiffRowPos,
  extractDiffSelectionSnapshot,
  formatLineRangeTag,
  lineMatchesCommentAnchor,
  stepPrevDiffRowPos,
  type DiffRowPos,
  type DiffSelectionSnapshot,
  type DiffSide,
  type WorkspaceDiffScope,
} from "./diff-selection-utils";

type ExtendedDiffFileEntry = DiffFileEntry & {
  oldPath?: string;
  kind?: "text" | "binary" | "oversized";
  coarse?: boolean;
  fileIndex?: number;
  hunksLoaded?: boolean;
};

type ExtendedInlineDiffComment = InlineDiffComment & {
  endLine?: number;
  side?: DiffSide;
  hunkHeader?: string;
  codeExcerpt?: string;
  scope?: WorkspaceDiffScope;
  baseSha?: string;
  turn?: number;
};

type ExtendedDiffSnippetAttachment = ComposerAttachment & {
  hunkHeader?: string;
  scope?: WorkspaceDiffScope;
  baseSha?: string;
  turn?: number;
  focusText?: string;
};

interface WorkspaceDiffResultShape {
  scope: WorkspaceDiffScope;
  baseSha?: string;
  turn?: number;
  turnSeq?: number;
  isGitRepo?: boolean;
  expired?: boolean;
  truncated?: boolean;
  files: ExtendedDiffFileEntry[];
}

export interface WorkspaceDiffQueryOpts {
  hostId?: string;
  sessionId?: string;
  cwd?: string;
  seq?: number;
  mode: WorkspaceDiffScope;
  path?: string;
  oldPath?: string;
  summaryOnly?: boolean;
  fileIndex?: number;
}

export interface DiffViewProps {
  nodeId: string;
  workspaceId: string;
  sessionId?: string;
  cwd?: string;
  isDraftSession?: boolean;
  wide?: boolean;
  active?: boolean;
  focusedFilePath?: string | null;
  focusedLine?: number | null;
  focusedNonce?: number;
  focusedTurnSeq?: number | null;
  availableTurns?: readonly { seq: number; turn: number }[];
  comments?: readonly InlineDiffComment[];
  /** Compatibility alias for callers still passing inlineComments */
  inlineComments?: readonly InlineDiffComment[];
  onAddComment: (comment: Omit<InlineDiffComment, "id">) => void;
  onRemoveComment: (id: string) => void;
  onSendComments: () => void;
  onAddAttachment?: (item: ComposerAttachment) => void;
}

interface TextPopoverState {
  snapshot: DiffSelectionSnapshot;
  rect: DOMRect;
  selectedText: string;
}

interface GutterDragState {
  filePath: string;
  hunkIdx: number;
  anchorLineIdx: number;
  focusLineIdx: number;
  startedOnAddBtn: boolean;
}

interface CommentComposerState {
  anchorRowKey: string;
  filePath: string;
  startLine: number;
  endLine: number;
  side: DiffSide;
  lineLabel: string;
  hunkHeader: string;
  codeExcerpt: string;
  startPos: DiffRowPos;
  endPos: DiffRowPos;
}

const STATUS_BADGE: Record<DiffFileEntry["status"], string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
};

const RESIZER_SIZE = 7;
const DEFAULT_LIST_H = 200;
const MIN_LIST_H = 96;
const MIN_VIEWER_H = 120;
const DEFAULT_LIST_W = 260;
const MIN_LIST_W = 160;
const MAX_LIST_W = 480;
const MIN_VIEWER_W = 220;
const KEYBOARD_NUDGE = 20;
const FILTER_VISIBLE_THRESHOLD = 8;
export const DIFF_BRACKET_CHORD_TIMEOUT_MS = 600;

export interface ResolvedDiffWorkspaceContext {
  readonly rawSessionId: string;
  readonly isDraft: boolean;
  readonly effectiveSessionId: string;
  readonly effectiveNodeId: string;
  readonly effectiveWorkspaceId: string;
  readonly effectiveCwd: string | undefined;
  readonly isSessionlessWorkspace: boolean;
  readonly missingContext: boolean;
  readonly hasSessionTarget: boolean;
}

export function resolveDiffWorkspaceContext(params: {
  nodeId?: string;
  workspaceId?: string;
  sessionId?: string;
  cwd?: string;
  isDraftSession?: boolean;
  snapshot?: Pick<
    DesktopSnapshot,
    "activeSessionId" | "activeWorkspace" | "draftSession" | "hosts" | "isLiveMode" | "sessions"
  > | null;
}): ResolvedDiffWorkspaceContext {
  const { nodeId, workspaceId, sessionId, cwd, isDraftSession = false, snapshot } =
    params;
  const rawSessionId = (sessionId ?? snapshot?.activeSessionId ?? "").trim();
  const isDraft = Boolean(isDraftSession || isDraftSessionId(rawSessionId));
  const effectiveSessionId = isDraft ? "" : rawSessionId;
  const matchedSession = rawSessionId
    ? snapshot?.sessions.find((s) => s.id === rawSessionId)
    : undefined;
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
  const effectiveWorkspaceId =
    (preferActiveWorkspaceMeta ? activeWs?.project?.trim() : undefined) ||
    workspaceId?.trim() ||
    matchedSession?.project?.trim() ||
    activeWs?.project?.trim() ||
    "";
  const isSessionlessWorkspace =
    !effectiveSessionId && !isDraft && Boolean(effectiveCwd);
  const missingContext =
    Boolean(snapshot?.isLiveMode) && !effectiveSessionId && !effectiveCwd;
  const hasSessionTarget = Boolean(rawSessionId);
  return {
    rawSessionId,
    isDraft,
    effectiveSessionId,
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveCwd,
    isSessionlessWorkspace,
    missingContext,
    hasSessionTarget,
  };
}

export function buildDiffQueryOpts(params: {
  hostId?: string;
  sessionId?: string;
  cwd?: string;
  mode: WorkspaceDiffScope;
  turnSeq?: number | null;
  summaryOnly?: boolean;
  path?: string;
  oldPath?: string;
  fileIndex?: number;
}): WorkspaceDiffQueryOpts {
  const {
    hostId,
    sessionId,
    cwd,
    mode,
    turnSeq,
    summaryOnly,
    path,
    oldPath,
    fileIndex,
  } = params;
  return {
    ...(hostId ? { hostId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(mode === "working-tree" && cwd ? { cwd } : {}),
    mode,
    ...(mode === "turn" && turnSeq != null ? { seq: turnSeq } : {}),
    ...(summaryOnly ? { summaryOnly: true } : {}),
    ...(path ? { path } : {}),
    ...(oldPath ? { oldPath } : {}),
    ...(fileIndex !== undefined ? { fileIndex } : {}),
  };
}

export function stepDiffFilePath(
  files: readonly { path: string }[],
  currentPath: string | null,
  direction: "next" | "prev",
  opts?: { wrap?: boolean },
): string | null {
  if (files.length === 0) return null;
  const wrap = opts?.wrap ?? true;
  if (currentPath === null) {
    return direction === "next"
      ? (files[0]?.path ?? null)
      : (files[files.length - 1]?.path ?? null);
  }
  const currentIdx = files.findIndex((f) => f.path === currentPath);
  if (currentIdx < 0) {
    return direction === "next"
      ? (files[0]?.path ?? null)
      : (files[files.length - 1]?.path ?? null);
  }
  if (direction === "next") {
    const nextIdx = wrap
      ? (currentIdx + 1) % files.length
      : Math.min(files.length - 1, currentIdx + 1);
    return files[nextIdx]?.path ?? null;
  }
  const prevIdx = wrap
    ? (currentIdx - 1 + files.length) % files.length
    : Math.max(0, currentIdx - 1);
  return files[prevIdx]?.path ?? null;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

const MAX_SUMMARY_CACHE_ENTRIES = 32;
const MAX_FILE_DETAIL_CACHE_ENTRIES = 160;

const summaryCache = new Map<string, WorkspaceDiffResultShape>();
const fileDetailCache = new Map<string, ExtendedDiffFileEntry>();
const lastSeenTurnSeqBySession = new Map<string, number>();

let persistedListHeight = DEFAULT_LIST_H;
let persistedListWidth = DEFAULT_LIST_W;

function lruGet<T>(cache: Map<string, T>, key: string): T | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function lruSet<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  maxEntries: number,
): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function invalidateCacheForSummaryKey(summaryKey: string): void {
  summaryCache.delete(summaryKey);
  const prefix = `${summaryKey}::`;
  for (const key of Array.from(fileDetailCache.keys())) {
    if (key.startsWith(prefix)) {
      fileDetailCache.delete(key);
    }
  }
}

function isFileDetailReady(file: ExtendedDiffFileEntry): boolean {
  if (file.kind === "binary" || file.kind === "oversized") return true;
  if (file.hunksLoaded === true) return true;
  if (file.hunksLoaded === false) return false;
  return file.hunks.length > 0 || (file.added === 0 && file.removed === 0);
}

function clampListSize(
  next: number,
  isWide: boolean,
  containerSize: number,
): number {
  if (isWide) {
    const max =
      containerSize > 0
        ? Math.max(
            MIN_LIST_W,
            Math.min(MAX_LIST_W, containerSize - RESIZER_SIZE - MIN_VIEWER_W),
          )
        : MAX_LIST_W;
    return Math.min(max, Math.max(MIN_LIST_W, Math.round(next)));
  }
  const max =
    containerSize > 0
      ? Math.max(MIN_LIST_H, containerSize - RESIZER_SIZE - MIN_VIEWER_H)
      : Math.max(MIN_LIST_H, Math.round(next));
  return Math.min(max, Math.max(MIN_LIST_H, Math.round(next)));
}

type FlexibleGetWorkspaceDiff = (
  nodeId: string,
  workspaceId?: string,
  opts?: WorkspaceDiffQueryOpts,
) => Promise<WorkspaceDiffResultShape | ExtendedDiffFileEntry[]>;

async function fetchWorkspaceDiff(
  bridge: RendererBridge,
  nodeId: string,
  workspaceId: string,
  opts: WorkspaceDiffQueryOpts,
): Promise<WorkspaceDiffResultShape> {
  const fn = bridge.getWorkspaceDiff as unknown as FlexibleGetWorkspaceDiff;
  const raw = await fn(nodeId, workspaceId, opts);
  if (Array.isArray(raw)) {
    return { scope: opts.mode, isGitRepo: true, files: raw };
  }
  return {
    scope: raw?.scope ?? opts.mode,
    baseSha: raw?.baseSha,
    turn: raw?.turn,
    turnSeq: raw?.turnSeq,
    isGitRepo: raw?.isGitRepo,
    expired: raw?.expired,
    truncated: raw?.truncated,
    files: Array.isArray(raw?.files) ? raw.files : [],
  };
}

function getBasename(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function splitDisplayPath(filePath: string): { dir: string; name: string } {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (idx < 0) return { dir: "", name: filePath };
  return {
    dir: filePath.slice(0, idx + 1),
    name: filePath.slice(idx + 1),
  };
}

function formatDisplayPath(
  file: Pick<ExtendedDiffFileEntry, "path" | "oldPath">,
): string {
  return file.oldPath && file.oldPath !== file.path
    ? `${file.oldPath} → ${file.path}`
    : file.path;
}

function renderFormattedPath(
  file: Pick<ExtendedDiffFileEntry, "path" | "oldPath">,
) {
  const next = splitDisplayPath(file.path);
  if (file.oldPath && file.oldPath !== file.path) {
    const prev = splitDisplayPath(file.oldPath);
    const prefix =
      prev.dir === next.dir
        ? `${next.dir}${prev.name} → `
        : `${file.oldPath} → ${next.dir}`;
    return (
      <>
        <span className="diff-path-dir">{prefix}</span>
        <span className="diff-path-name">{next.name}</span>
      </>
    );
  }
  return (
    <>
      {next.dir && <span className="diff-path-dir">{next.dir}</span>}
      <span className="diff-path-name">{next.name}</span>
    </>
  );
}

function toElement(node: Node | null): Element | null {
  if (!node) return null;
  if (node instanceof Element) return node;
  return node.parentElement;
}

function parseRowPos(rowEl: Element | null): DiffRowPos | null {
  if (!rowEl) return null;
  const hRaw = rowEl.getAttribute("data-hunk-idx");
  const lRaw = rowEl.getAttribute("data-line-idx");
  if (hRaw === null || lRaw === null) return null;
  const hunkIdx = Number.parseInt(hRaw, 10);
  const lineIdx = Number.parseInt(lRaw, 10);
  if (!Number.isInteger(hunkIdx) || hunkIdx < 0) return null;
  if (!Number.isInteger(lineIdx) || lineIdx < 0) return null;
  return { hunkIdx, lineIdx };
}

function isRangeEndAtRowStart(
  endContainer: Node,
  endOffset: number,
  rowEl: HTMLElement,
): boolean {
  if (endOffset === 0) return true;
  if (endContainer === rowEl) {
    const codeEl = rowEl.querySelector(".diff-code");
    if (codeEl) {
      const codeIdx = Array.prototype.indexOf.call(rowEl.childNodes, codeEl);
      if (codeIdx >= 0 && endOffset <= codeIdx) return true;
    }
  }
  return false;
}

function rowIntersectsRange(rowEl: HTMLElement, range: Range): boolean {
  const target = rowEl.querySelector(".diff-code") ?? rowEl;
  try {
    const startCmp = range.comparePoint(target, 0);
    const endCmp = range.comparePoint(target, target.childNodes.length);
    return startCmp <= 0 && endCmp >= 0;
  } catch {
    return false;
  }
}

function resolveDiffSelectionFromDom(
  scrollEl: HTMLElement,
  visibleFiles: readonly ExtendedDiffFileEntry[],
): {
  snapshot: DiffSelectionSnapshot;
  rect: DOMRect;
  selectedText: string;
} | null {
  if (scrollEl.getClientRects().length === 0) return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (
    !scrollEl.contains(range.startContainer) ||
    !scrollEl.contains(range.endContainer)
  ) {
    return null;
  }

  const startEl = toElement(range.startContainer);
  const endEl = toElement(range.endContainer);
  if (
    startEl?.closest(".diff-comment-box, .diff-comment-chip") ||
    endEl?.closest(".diff-comment-box, .diff-comment-chip")
  ) {
    return null;
  }

  const startCard =
    startEl?.closest<HTMLElement>(".diff-file-card[data-diff-file]") ?? null;
  const endCard =
    endEl?.closest<HTMLElement>(".diff-file-card[data-diff-file]") ?? null;

  let cardEl: HTMLElement | null = null;
  if (startCard && endCard) {
    if (startCard !== endCard) return null;
    cardEl = startCard;
  } else if (!startCard && !endCard) {
    const cards = scrollEl.querySelectorAll<HTMLElement>(
      ".diff-file-card[data-diff-file]",
    );
    if (cards.length === 1) {
      cardEl = cards[0] ?? null;
    } else {
      return null;
    }
  } else {
    return null;
  }

  if (!cardEl) return null;
  const filePath = cardEl.dataset.diffFile;
  if (!filePath) return null;
  const file = visibleFiles.find((f) => f.path === filePath);
  if (!file || file.hunks.length === 0) return null;

  const directStartRow =
    startEl?.closest<HTMLElement>(".diff-line[data-hunk-idx][data-line-idx]") ??
    null;
  const directEndRow =
    endEl?.closest<HTMLElement>(".diff-line[data-hunk-idx][data-line-idx]") ??
    null;

  let startPos =
    directStartRow && cardEl.contains(directStartRow)
      ? parseRowPos(directStartRow)
      : null;
  let endPos =
    directEndRow && cardEl.contains(directEndRow)
      ? parseRowPos(directEndRow)
      : null;
  const endInsideRow = Boolean(endPos && directEndRow);

  if (!startPos || !endPos) {
    const allRows = Array.from(
      cardEl.querySelectorAll<HTMLElement>(
        ".diff-line[data-hunk-idx][data-line-idx]",
      ),
    );
    if (!startPos) {
      for (const row of allRows) {
        if (rowIntersectsRange(row, range)) {
          startPos = parseRowPos(row);
          if (startPos) break;
        }
      }
    }
    if (!endPos) {
      for (let i = allRows.length - 1; i >= 0; i -= 1) {
        const row = allRows[i]!;
        if (rowIntersectsRange(row, range)) {
          endPos = parseRowPos(row);
          if (endPos) break;
        }
      }
    }
  }

  if (!startPos || !endPos) return null;

  // Chromium triple-click off-by-one: endContainer lands at offset 0 of the next diff row.
  if (
    endInsideRow &&
    directEndRow &&
    compareDiffRowPos(endPos, startPos) > 0 &&
    isRangeEndAtRowStart(range.endContainer, range.endOffset, directEndRow)
  ) {
    const stepped = stepPrevDiffRowPos(file, endPos);
    if (stepped) endPos = stepped;
  }

  const selectedText = sel.toString();
  const snapshot = extractDiffSelectionSnapshot(
    file,
    startPos,
    endPos,
    selectedText,
  );
  if (!snapshot) return null;

  const rect = getSelectionRect(range);
  if (!rect) return null;

  return { snapshot, rect, selectedText };
}

function createDiffSnippetAttachment(
  snapshot: DiffSelectionSnapshot,
  meta: { scope: WorkspaceDiffScope; baseSha?: string; turn?: number },
): ExtendedDiffSnippetAttachment {
  const basename = getBasename(snapshot.filePath);
  const rangePart =
    snapshot.startLine === snapshot.endLine
      ? `${snapshot.startLine}`
      : `${snapshot.startLine}–${snapshot.endLine}`;
  const sidePrefix = snapshot.side === "old" ? "旧 " : "";
  const label = `${basename}:${sidePrefix}${rangePart}`;
  const detail = snapshot.focusText
    ? `${snapshot.filePath} (${snapshot.lineLabel}) · ${snapshot.focusText}`
    : `${snapshot.filePath} (${snapshot.lineLabel})`;

  return {
    id: `ds-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "diff_snippet",
    label,
    detail,
    filePath: snapshot.filePath,
    startLine: snapshot.startLine,
    endLine: snapshot.endLine,
    side: snapshot.side,
    ...(snapshot.hunkHeader ? { hunkHeader: snapshot.hunkHeader } : {}),
    scope: meta.scope,
    ...(meta.baseSha ? { baseSha: meta.baseSha } : {}),
    ...(meta.turn !== undefined ? { turn: meta.turn } : {}),
    content: snapshot.content,
    ...(snapshot.focusText ? { focusText: snapshot.focusText } : {}),
    ...(snapshot.truncated ? { truncated: true } : {}),
  };
}

function createComposerFromSnapshot(
  snapshot: DiffSelectionSnapshot,
): CommentComposerState {
  return {
    anchorRowKey: `${snapshot.filePath}:${snapshot.endPos.hunkIdx}:${snapshot.endPos.lineIdx}`,
    filePath: snapshot.filePath,
    startLine: snapshot.startLine,
    endLine: snapshot.endLine,
    side: snapshot.side,
    lineLabel: snapshot.lineLabel,
    hunkHeader: snapshot.hunkHeader,
    codeExcerpt: snapshot.content,
    startPos: snapshot.startPos,
    endPos: snapshot.endPos,
  };
}

function findMatchingRowForLine(
  file: ExtendedDiffFileEntry,
  targetLine: number,
): DiffRowPos | null {
  let oldMatch: DiffRowPos | null = null;
  for (let hIdx = 0; hIdx < file.hunks.length; hIdx += 1) {
    const hunk = file.hunks[hIdx];
    if (!hunk) continue;
    for (let lIdx = 0; lIdx < hunk.lines.length; lIdx += 1) {
      const line = hunk.lines[lIdx];
      if (!line) continue;
      if (line.newLine === targetLine) return { hunkIdx: hIdx, lineIdx: lIdx };
      if (!oldMatch && line.oldLine === targetLine)
        oldMatch = { hunkIdx: hIdx, lineIdx: lIdx };
    }
  }
  return oldMatch;
}

export function DiffView({
  nodeId,
  workspaceId,
  sessionId,
  cwd,
  isDraftSession = false,
  wide = false,
  active = true,
  focusedFilePath,
  focusedLine,
  focusedNonce,
  focusedTurnSeq,
  availableTurns,
  comments,
  inlineComments,
  onAddComment,
  onRemoveComment,
  onSendComments,
  onAddAttachment,
}: DiffViewProps) {
  const { bridge, snapshot } = useMetisBridge();
  const {
    isDraft,
    effectiveSessionId,
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveCwd,
    missingContext,
    hasSessionTarget,
  } = resolveDiffWorkspaceContext({
    nodeId,
    workspaceId,
    sessionId,
    cwd,
    isDraftSession,
    snapshot,
  });
  const canQuoteToChat = Boolean(onAddAttachment && hasSessionTarget);
  const activeComments = (comments ??
    inlineComments ??
    []) as readonly ExtendedInlineDiffComment[];
  const turns = availableTurns ?? [];
  const latestTurnSeq = turns.length > 0 ? turns[turns.length - 1]!.seq : null;
  const allowTurnMode = Boolean(effectiveSessionId) || turns.length > 0;

  const [mode, setMode] = useState<WorkspaceDiffScope>(
    focusedTurnSeq != null && allowTurnMode ? "turn" : "working-tree",
  );
  const effectiveMode: WorkspaceDiffScope = !allowTurnMode
    ? "working-tree"
    : mode;
  const [selectedTurnSeq, setSelectedTurnSeq] = useState<number | null>(
    focusedTurnSeq ?? null,
  );
  const [refreshTick, setRefreshTick] = useState(0);
  const [fileRetryTick, setFileRetryTick] = useState(0);

  const [selectedPath, setSelectedPath] = useState<string | null>(
    focusedFilePath ?? null,
  );
  const [fileFilter, setFileFilter] = useState("");

  const [summaryState, setSummaryState] = useState<{
    key: string;
    result: WorkspaceDiffResultShape;
  } | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [detailState, setDetailState] = useState<{
    key: string;
    file: ExtendedDiffFileEntry | null;
  } | null>(null);
  const [loadingFileDetail, setLoadingFileDetail] = useState(false);
  const [fileDetailError, setFileDetailError] = useState<string | null>(null);

  const [listHeight, setListHeight] = useState(persistedListHeight);
  const [listWidth, setListWidth] = useState(persistedListWidth);
  const [listCollapsed, setListCollapsed] = useState(false);
  const [dragging, setDragging] = useState(false);

  const [composer, setComposer] = useState<CommentComposerState | null>(null);
  const [draftBody, setDraftBody] = useState("");
  const [popover, setPopover] = useState<TextPopoverState | null>(null);
  const [gutterDrag, setGutterDrag] = useState<GutterDragState | null>(null);
  const [flashRowKey, setFlashRowKey] = useState<string | null>(null);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const splitRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{
    wide: boolean;
    startPos: number;
    startSize: number;
    containerSize: number;
  } | null>(null);
  const restoreFocusRafRef = useRef<number | null>(null);
  const gutterDragRef = useRef<GutterDragState | null>(null);
  const selectingTextRef = useRef(false);
  const composerRef = useRef<CommentComposerState | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const pendingBracketRef = useRef<{
    key: "[" | "]";
    timer: number;
  } | null>(null);
  const handledFocusKeyRef = useRef<string | null>(null);
  const selectedPathRef = useRef<string | null>(selectedPath);
  const manualRefreshSeqRef = useRef(0);

  composerRef.current = composer;
  selectedPathRef.current = selectedPath;

  const clearPendingBracket = useCallback(() => {
    if (pendingBracketRef.current !== null) {
      window.clearTimeout(pendingBracketRef.current.timer);
      pendingBracketRef.current = null;
    }
  }, []);

  useEffect(() => clearPendingBracket, [clearPendingBracket]);

  const sessionScopeKey = `${effectiveNodeId}::${effectiveWorkspaceId}::${effectiveSessionId}::${effectiveCwd ?? ""}`;
  const prevScopeSessionRef = useRef<string>(sessionScopeKey);

  // Reset transient selection/turn state when switching node/workspace/session/cwd
  useEffect(() => {
    if (prevScopeSessionRef.current === sessionScopeKey) return;
    prevScopeSessionRef.current = sessionScopeKey;
    clearPendingBracket();
    setPopover(null);
    setComposer(null);
    setDraftBody("");
    gutterDragRef.current = null;
    setGutterDrag(null);
    setFlashRowKey(null);
    setFileFilter("");
    setDragging(false);
    dragStartRef.current = null;
    setListCollapsed(false);
    setSummaryState(null);
    setDetailState(null);
    setSummaryError(null);
    setFileDetailError(null);
    setSelectedPath(focusedFilePath ?? null);
    if (focusedTurnSeq != null && allowTurnMode) {
      setMode("turn");
      setSelectedTurnSeq(focusedTurnSeq);
    } else {
      setMode("working-tree");
      setSelectedTurnSeq(null);
    }
  }, [
    sessionScopeKey,
    focusedFilePath,
    focusedTurnSeq,
    allowTurnMode,
    clearPendingBracket,
  ]);

  // Automatically invalidate working-tree cache whenever latestTurnSeq advances
  useEffect(() => {
    const prev = lastSeenTurnSeqBySession.get(sessionScopeKey);
    if (prev === undefined) {
      lastSeenTurnSeqBySession.set(sessionScopeKey, latestTurnSeq ?? -1);
      return;
    }
    if (latestTurnSeq != null && latestTurnSeq > prev) {
      lastSeenTurnSeqBySession.set(sessionScopeKey, latestTurnSeq);
      invalidateCacheForSummaryKey(`${sessionScopeKey}::working-tree::`);
      if (effectiveMode === "working-tree") {
        manualRefreshSeqRef.current += 1;
        setRefreshTick((n) => n + 1);
      }
    }
  }, [sessionScopeKey, latestTurnSeq, effectiveMode]);

  // Switch automatically to turn mode when focusedTurnSeq is triggered
  useEffect(() => {
    if (focusedTurnSeq == null || !allowTurnMode) return;
    setMode("turn");
    setSelectedTurnSeq(focusedTurnSeq);
  }, [focusedTurnSeq, focusedNonce, allowTurnMode]);

  // Sync focused file selection when deep-linking via focusedFilePath
  useEffect(() => {
    if (!focusedFilePath) return;
    setSelectedPath(focusedFilePath);
    setFileFilter("");
  }, [focusedFilePath, focusedNonce]);

  const effectiveTurnSeq = useMemo(() => {
    if (effectiveMode !== "turn") return null;
    if (
      selectedTurnSeq != null &&
      (turns.length === 0 ||
        selectedTurnSeq === focusedTurnSeq ||
        turns.some((t) => t.seq === selectedTurnSeq))
    ) {
      return selectedTurnSeq;
    }
    return latestTurnSeq;
  }, [effectiveMode, selectedTurnSeq, turns, focusedTurnSeq, latestTurnSeq]);

  const summaryKey = `${sessionScopeKey}::${effectiveMode}::${effectiveTurnSeq ?? ""}`;
  const detailKey = selectedPath ? `${summaryKey}::${selectedPath}` : null;

  const pendingFocusedTurnSwitch =
    allowTurnMode &&
    focusedTurnSeq != null &&
    focusedFilePath != null &&
    selectedPath === focusedFilePath &&
    (effectiveMode !== "turn" || effectiveTurnSeq !== focusedTurnSeq);

  // Instant 0ms cache lookup for summary
  const result = useMemo<WorkspaceDiffResultShape | null>(() => {
    if (summaryState?.key === summaryKey) return summaryState.result;
    return lruGet(summaryCache, summaryKey) ?? null;
  }, [summaryState, summaryKey]);

  const files = result?.files ?? [];
  const summaryFilesRef = useRef<readonly ExtendedDiffFileEntry[]>(files);
  summaryFilesRef.current = files;

  // Instant 0ms cache lookup for selected file detail
  const activeFileDetail = useMemo<ExtendedDiffFileEntry | null>(() => {
    if (!detailKey) return null;
    if (detailState?.key === detailKey) return detailState.file;
    return lruGet(fileDetailCache, detailKey) ?? null;
  }, [detailState, detailKey]);

  const activeFileRef = useRef<ExtendedDiffFileEntry | null>(activeFileDetail);
  activeFileRef.current = activeFileDetail;

  // Summary-first fetching (with instant cache hydration)
  useEffect(() => {
    if (missingContext) {
      setSummaryState(null);
      setLoadingSummary(false);
      setSummaryError(null);
      return;
    }

    if ((isDraft || !effectiveSessionId) && effectiveMode === "turn") {
      setSummaryState({
        key: summaryKey,
        result: { scope: "turn", files: [] },
      });
      setLoadingSummary(false);
      setSummaryError(null);
      return;
    }

    const cached = lruGet(summaryCache, summaryKey);
    if (cached) {
      setSummaryState((prev) =>
        prev?.key === summaryKey && prev.result === cached
          ? prev
          : { key: summaryKey, result: cached },
      );
      setLoadingSummary(false);
      setSummaryError(null);
      return;
    }

    let alive = true;
    const capturedRefreshSeq = manualRefreshSeqRef.current;
    setLoadingSummary(true);
    setSummaryError(null);
    setPopover(null);

    void fetchWorkspaceDiff(
      bridge,
      effectiveNodeId,
      effectiveWorkspaceId,
      buildDiffQueryOpts({
        hostId: effectiveNodeId,
        sessionId: effectiveSessionId || undefined,
        cwd: effectiveCwd,
        mode: effectiveMode,
        turnSeq: effectiveTurnSeq,
        summaryOnly: true,
      }),
    )
      .then((res) => {
        if (!alive) return;
        lruSet(summaryCache, summaryKey, res, MAX_SUMMARY_CACHE_ENTRIES);
        for (const file of res.files) {
          if (isFileDetailReady(file)) {
            const hydrated: ExtendedDiffFileEntry = {
              ...file,
              hunksLoaded: true,
            };
            lruSet(
              fileDetailCache,
              `${summaryKey}::${file.path}`,
              hydrated,
              MAX_FILE_DETAIL_CACHE_ENTRIES,
            );
            if (selectedPathRef.current === file.path) {
              setDetailState({
                key: `${summaryKey}::${file.path}`,
                file: hydrated,
              });
              setLoadingFileDetail(false);
              setFileDetailError(null);
            }
          }
        }
        setSummaryState({ key: summaryKey, result: res });
        setLoadingSummary(false);
        if (
          capturedRefreshSeq > 0 &&
          selectedPathRef.current &&
          !res.files.some((f) => f.path === selectedPathRef.current)
        ) {
          setSelectedPath(null);
        }
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setSummaryError(
          err instanceof Error && err.message ? err.message : "加载 Diff 失败",
        );
        setLoadingSummary(false);
      });

    return () => {
      alive = false;
    };
  }, [
    bridge,
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveSessionId,
    effectiveCwd,
    isDraft,
    effectiveMode,
    effectiveTurnSeq,
    summaryKey,
    missingContext,
    refreshTick,
  ]);

  // On-demand single-file detail fetch (with instant cache hydration)
  useEffect(() => {
    if (
      missingContext ||
      !selectedPath ||
      !detailKey ||
      pendingFocusedTurnSwitch ||
      ((isDraft || !effectiveSessionId) && effectiveMode === "turn")
    ) {
      setLoadingFileDetail(false);
      setFileDetailError(null);
      return;
    }

    const cached = lruGet(fileDetailCache, detailKey);
    if (cached) {
      setDetailState((prev) =>
        prev?.key === detailKey && prev.file === cached
          ? prev
          : { key: detailKey, file: cached },
      );
      setLoadingFileDetail(false);
      setFileDetailError(null);
      return;
    }

    const freshSummary = summaryCache.get(summaryKey);
    const summaryEntry =
      freshSummary?.files.find((f) => f.path === selectedPath) ?? null;
    if (summaryEntry && isFileDetailReady(summaryEntry)) {
      const hydrated: ExtendedDiffFileEntry = {
        ...summaryEntry,
        hunksLoaded: true,
      };
      lruSet(
        fileDetailCache,
        detailKey,
        hydrated,
        MAX_FILE_DETAIL_CACHE_ENTRIES,
      );
      setDetailState({ key: detailKey, file: hydrated });
      setLoadingFileDetail(false);
      setFileDetailError(null);
      return;
    }

    let alive = true;
    setLoadingFileDetail(true);
    setFileDetailError(null);

    void fetchWorkspaceDiff(
      bridge,
      effectiveNodeId,
      effectiveWorkspaceId,
      buildDiffQueryOpts({
        hostId: effectiveNodeId,
        sessionId: effectiveSessionId || undefined,
        cwd: effectiveCwd,
        mode: effectiveMode,
        turnSeq: effectiveTurnSeq,
        path: selectedPath,
        oldPath: summaryEntry?.oldPath,
        fileIndex: summaryEntry?.fileIndex,
      }),
    )
      .then((res) => {
        if (!alive) return;
        const matched =
          res.files.find((f) => f.path === selectedPath) ??
          res.files[0] ??
          null;
        if (matched) {
          const hydrated: ExtendedDiffFileEntry = {
            ...matched,
            ...(summaryEntry?.oldPath && !matched.oldPath
              ? { oldPath: summaryEntry.oldPath }
              : {}),
            ...(summaryEntry?.fileIndex !== undefined &&
            matched.fileIndex === undefined
              ? { fileIndex: summaryEntry.fileIndex }
              : {}),
            hunksLoaded: true,
          };
          lruSet(
            fileDetailCache,
            detailKey,
            hydrated,
            MAX_FILE_DETAIL_CACHE_ENTRIES,
          );
          setDetailState({ key: detailKey, file: hydrated });
        } else {
          const latestSummaryEntry =
            summaryFilesRef.current.find((f) => f.path === selectedPath) ??
            null;
          if (latestSummaryEntry) {
            const hydrated: ExtendedDiffFileEntry = {
              ...latestSummaryEntry,
              hunks: [],
              hunksLoaded: true,
            };
            lruSet(
              fileDetailCache,
              detailKey,
              hydrated,
              MAX_FILE_DETAIL_CACHE_ENTRIES,
            );
            setDetailState({ key: detailKey, file: hydrated });
          } else {
            setDetailState({ key: detailKey, file: null });
          }
        }
        setLoadingFileDetail(false);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setFileDetailError(
          err instanceof Error && err.message
            ? err.message
            : "加载文件 Diff 失败",
        );
        setLoadingFileDetail(false);
      });

    return () => {
      alive = false;
    };
  }, [
    bridge,
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveSessionId,
    effectiveCwd,
    isDraft,
    effectiveMode,
    effectiveTurnSeq,
    summaryKey,
    selectedPath,
    detailKey,
    pendingFocusedTurnSwitch,
    missingContext,
    refreshTick,
    fileRetryTick,
  ]);

  // Clear viewer transient state when switching selected file or scope
  useEffect(() => {
    setPopover(null);
    setComposer(null);
    setDraftBody("");
    gutterDragRef.current = null;
    setGutterDrag(null);
    setFlashRowKey(null);
    if (scrollRef.current && focusedFilePath !== selectedPath) {
      scrollRef.current.scrollTop = 0;
    }
  }, [detailKey, focusedFilePath, selectedPath]);

  const totals = useMemo(
    () =>
      files.reduce(
        (acc, f) => ({
          added: acc.added + f.added,
          removed: acc.removed + f.removed,
        }),
        { added: 0, removed: 0 },
      ),
    [files],
  );

  const filteredFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    if (!q) return files;
    return files.filter(
      (f) =>
        f.path.toLowerCase().includes(q) ||
        (f.oldPath ? f.oldPath.toLowerCase().includes(q) : false),
    );
  }, [files, fileFilter]);

  const selectedSummaryFile = useMemo(
    () =>
      selectedPath
        ? (files.find((f) => f.path === selectedPath) ?? null)
        : null,
    [files, selectedPath],
  );

  const diffMeta = useMemo(
    () => ({
      scope: result?.scope ?? effectiveMode,
      baseSha: result?.baseSha,
      turn:
        result?.turn ??
        (effectiveMode === "turn"
          ? turns.find((t) => t.seq === effectiveTurnSeq)?.turn
          : undefined),
    }),
    [result, effectiveMode, turns, effectiveTurnSeq],
  );
  const diffMetaRef = useRef(diffMeta);
  diffMetaRef.current = diffMeta;

  // Scroll focused file & line into view and pulse highlight once file hunks are loaded
  useEffect(() => {
    if (
      loadingFileDetail ||
      pendingFocusedTurnSwitch ||
      !focusedFilePath ||
      selectedPath !== focusedFilePath ||
      !activeFileDetail ||
      activeFileDetail.path !== focusedFilePath
    ) {
      return;
    }
    const focusKey = `${summaryKey}::${focusedFilePath}::${focusedLine ?? ""}::${focusedNonce ?? 0}`;
    if (handledFocusKeyRef.current === focusKey) return;

    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const cardEl = scrollEl.querySelector<HTMLElement>(
      ".diff-file-card[data-diff-file]",
    );
    if (!cardEl || cardEl.dataset.diffFile !== focusedFilePath) return;

    handledFocusKeyRef.current = focusKey;

    // Keep the focused file visible in the file list
    const listEl = listRef.current;
    if (listEl) {
      const listButtons = listEl.querySelectorAll<HTMLButtonElement>(
        "button[data-diff-list-path]",
      );
      for (const btn of listButtons) {
        if (btn.dataset.diffListPath === focusedFilePath) {
          btn.scrollIntoView({ block: "nearest" });
          break;
        }
      }
    }

    if (focusedLine != null) {
      const matchPos = findMatchingRowForLine(activeFileDetail, focusedLine);
      if (matchPos) {
        const rowEl = cardEl.querySelector<HTMLElement>(
          `.diff-line[data-hunk-idx="${matchPos.hunkIdx}"][data-line-idx="${matchPos.lineIdx}"]`,
        );
        if (rowEl) {
          rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
          const rowKey = `${activeFileDetail.path}:${matchPos.hunkIdx}:${matchPos.lineIdx}`;
          if (flashTimerRef.current !== null)
            window.clearTimeout(flashTimerRef.current);
          setFlashRowKey(null);
          window.requestAnimationFrame(() => {
            setFlashRowKey(rowKey);
            flashTimerRef.current = window.setTimeout(() => {
              setFlashRowKey((prev) => (prev === rowKey ? null : prev));
              flashTimerRef.current = null;
            }, 1500);
          });
          return;
        }
      }
    }

    cardEl.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [
    loadingFileDetail,
    pendingFocusedTurnSwitch,
    summaryKey,
    selectedPath,
    focusedFilePath,
    focusedLine,
    focusedNonce,
    activeFileDetail,
  ]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null)
        window.clearTimeout(flashTimerRef.current);
      if (restoreFocusRafRef.current !== null) {
        window.cancelAnimationFrame(restoreFocusRafRef.current);
      }
    };
  }, []);

  // Draggable splitter mouse tracking (parity with FilesView)
  useEffect(() => {
    if (!dragging || !selectedPath) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const delta = (start.wide ? e.clientX : e.clientY) - start.startPos;
      const next = clampListSize(
        start.startSize + delta,
        start.wide,
        start.containerSize,
      );
      if (start.wide) {
        persistedListWidth = next;
        setListWidth(next);
      } else {
        persistedListHeight = next;
        setListHeight(next);
      }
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
  }, [dragging, wide, selectedPath]);

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const splitRect = splitRef.current?.getBoundingClientRect();
    const listRect = listRef.current?.getBoundingClientRect();
    const measuredList = wide
      ? listRect && listRect.width > 0
        ? listRect.width
        : listWidth
      : listRect && listRect.height > 0
        ? listRect.height
        : listHeight;
    const measuredContainer = wide
      ? (splitRect?.width ?? 0)
      : (splitRect?.height ?? 0);
    dragStartRef.current = {
      wide,
      startPos: wide ? e.clientX : e.clientY,
      startSize: measuredList,
      containerSize: measuredContainer,
    };
    setDragging(true);
  };

  const handleResizerDoubleClick = () => {
    if (wide) {
      persistedListWidth = DEFAULT_LIST_W;
      setListWidth(DEFAULT_LIST_W);
    } else {
      persistedListHeight = DEFAULT_LIST_H;
      setListHeight(DEFAULT_LIST_H);
    }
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
    const splitRect = splitRef.current?.getBoundingClientRect();
    const listRect = listRef.current?.getBoundingClientRect();
    const current = wide
      ? listRect && listRect.width > 0
        ? listRect.width
        : listWidth
      : listRect && listRect.height > 0
        ? listRect.height
        : listHeight;
    const containerSize = wide
      ? (splitRect?.width ?? 0)
      : (splitRect?.height ?? 0);
    const next = clampListSize(current + delta, wide, containerSize);
    if (wide) {
      persistedListWidth = next;
      setListWidth(next);
    } else {
      persistedListHeight = next;
      setListHeight(next);
    }
  };

  useEffect(() => {
    if (selectedPath === null) {
      setListCollapsed(false);
    }
  }, [selectedPath]);

  const handleToggleList = useCallback(() => {
    setDragging(false);
    dragStartRef.current = null;
    setListCollapsed((prev) => !prev);
  }, []);

  const closePreview = useCallback(() => {
    const prevPath = selectedPathRef.current;
    setPopover(null);
    setComposer(null);
    setDraftBody("");
    gutterDragRef.current = null;
    setGutterDrag(null);
    setFlashRowKey(null);
    setDragging(false);
    dragStartRef.current = null;
    setListCollapsed(false);
    window.getSelection()?.removeAllRanges();
    setSelectedPath(null);

    if (restoreFocusRafRef.current !== null) {
      window.cancelAnimationFrame(restoreFocusRafRef.current);
    }
    restoreFocusRafRef.current = window.requestAnimationFrame(() => {
      restoreFocusRafRef.current = null;
      const listEl = listRef.current;
      if (!listEl || !listEl.isConnected) return;
      let targetBtn: HTMLButtonElement | null = null;
      if (prevPath) {
        const buttons = listEl.querySelectorAll<HTMLButtonElement>(
          "button[data-diff-list-path]",
        );
        for (const btn of buttons) {
          if (btn.dataset.diffListPath === prevPath) {
            targetBtn = btn;
            break;
          }
        }
      }
      if (!targetBtn) {
        targetBtn = listEl.querySelector<HTMLButtonElement>(
          "button.diff-file-btn",
        );
      }
      if (targetBtn) {
        targetBtn.focus({ preventScroll: true });
      } else {
        listEl.focus({ preventScroll: true });
      }
    });
  }, []);

  const syncTextSelection = useCallback(() => {
    if (gutterDragRef.current) return;
    const scrollEl = scrollRef.current;
    const currentFile = activeFileRef.current;
    if (!scrollEl || !currentFile) {
      setPopover(null);
      return;
    }
    const resolved = resolveDiffSelectionFromDom(scrollEl, [currentFile]);
    if (!resolved) {
      setPopover(null);
      return;
    }
    setPopover(resolved);
  }, []);

  // Window mouseup / blur handler for both gutter drags and text selection drags
  useEffect(() => {
    const onWindowMouseUp = () => {
      const drag = gutterDragRef.current;
      if (drag) {
        gutterDragRef.current = null;
        setGutterDrag(null);
        const file =
          activeFileRef.current && activeFileRef.current.path === drag.filePath
            ? activeFileRef.current
            : null;
        if (!file) return;
        const minIdx = Math.min(drag.anchorLineIdx, drag.focusLineIdx);
        const maxIdx = Math.max(drag.anchorLineIdx, drag.focusLineIdx);
        const snap = extractDiffSelectionSnapshot(
          file,
          { hunkIdx: drag.hunkIdx, lineIdx: minIdx },
          { hunkIdx: drag.hunkIdx, lineIdx: maxIdx },
        );
        if (!snap) return;

        const nextComposer = createComposerFromSnapshot(snap);
        const current = composerRef.current;
        if (
          drag.startedOnAddBtn &&
          minIdx === maxIdx &&
          current &&
          current.anchorRowKey === nextComposer.anchorRowKey &&
          current.startPos.hunkIdx === nextComposer.startPos.hunkIdx &&
          current.startPos.lineIdx === nextComposer.startPos.lineIdx &&
          current.endPos.hunkIdx === nextComposer.endPos.hunkIdx &&
          current.endPos.lineIdx === nextComposer.endPos.lineIdx
        ) {
          setComposer(null);
          setDraftBody("");
          return;
        }

        setComposer(nextComposer);
        setDraftBody("");
        return;
      }

      if (selectingTextRef.current) {
        selectingTextRef.current = false;
        syncTextSelection();
      }
    };

    const onWindowBlur = () => {
      gutterDragRef.current = null;
      setGutterDrag(null);
      selectingTextRef.current = false;
    };

    window.addEventListener("mouseup", onWindowMouseUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("mouseup", onWindowMouseUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [syncTextSelection]);

  // Dismiss text popover if browser selection collapses
  useEffect(() => {
    if (!popover) return;
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setPopover(null);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [popover]);

  // Mod+. global quote-selection listener (safe when DiffView is hidden via CSS)
  useEffect(() => {
    if (!canQuoteToChat || !onAddAttachment) return;
    const onQuoteSelection = (e: Event) => {
      if (e.defaultPrevented) return;
      const scrollEl = scrollRef.current;
      const currentFile = activeFileRef.current;
      if (!scrollEl || !currentFile || scrollEl.getClientRects().length === 0)
        return;
      const resolved = resolveDiffSelectionFromDom(scrollEl, [currentFile]);
      if (!resolved) return;
      e.preventDefault();
      onAddAttachment(
        createDiffSnippetAttachment(resolved.snapshot, diffMetaRef.current),
      );
      window.getSelection()?.removeAllRanges();
      setPopover(null);
    };
    window.addEventListener("metis:quote-selection", onQuoteSelection);
    return () => {
      window.removeEventListener("metis:quote-selection", onQuoteSelection);
    };
  }, [canQuoteToChat, onAddAttachment]);

  const commitActiveCommentDraft = (refocusViewer: boolean): boolean => {
    if (!composer) return false;
    const clean = draftBody.trim();
    if (!clean) return false;
    const payload: Omit<ExtendedInlineDiffComment, "id"> = {
      filePath: composer.filePath,
      line: composer.startLine,
      ...(composer.endLine !== composer.startLine
        ? { endLine: composer.endLine }
        : {}),
      side: composer.side,
      ...(composer.hunkHeader ? { hunkHeader: composer.hunkHeader } : {}),
      ...(composer.codeExcerpt ? { codeExcerpt: composer.codeExcerpt } : {}),
      scope: diffMeta.scope,
      ...(diffMeta.baseSha ? { baseSha: diffMeta.baseSha } : {}),
      ...(diffMeta.turn !== undefined ? { turn: diffMeta.turn } : {}),
      body: clean,
    };
    onAddComment(payload);
    setDraftBody("");
    setComposer(null);
    if (refocusViewer) viewerRef.current?.focus({ preventScroll: true });
    return true;
  };

  const submitComment = () => {
    commitActiveCommentDraft(true);
  };

  const handleSendComments = () => {
    if (!commitActiveCommentDraft(false)) {
      setComposer(null);
      setDraftBody("");
    }
    setPopover(null);
    gutterDragRef.current = null;
    setGutterDrag(null);
    onSendComments();
  };

  const handleInputKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setComposer(null);
      setDraftBody("");
      viewerRef.current?.focus({ preventScroll: true });
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitComment();
    }
  };

  const handleFilterKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" && fileFilter) {
      e.preventDefault();
      e.stopPropagation();
      setFileFilter("");
    }
  };

  const jumpToDiffFile = useCallback(
    (targetPath: string, opts?: { focusButton?: boolean }) => {
      setSelectedPath(targetPath);
      window.requestAnimationFrame(() => {
        const listEl = listRef.current;
        if (listEl && listEl.isConnected) {
          const buttons = listEl.querySelectorAll<HTMLButtonElement>(
            "button[data-diff-list-path]",
          );
          for (const btn of buttons) {
            if (btn.dataset.diffListPath === targetPath) {
              btn.scrollIntoView({ block: "nearest", behavior: "smooth" });
              if (opts?.focusButton) {
                btn.focus({ preventScroll: true });
              }
              break;
            }
          }
        }
        if (!opts?.focusButton && scrollRef.current) {
          scrollRef.current.scrollTop = 0;
        }
      });
    },
    [],
  );

  // Keyboard navigation inside .diff-shell:
  // - ]f / [f: jump to next / previous changed file (600ms two-key sequence)
  // - j / ArrowDown / k / ArrowUp when file list is focused: step changed files
  // - Layered Esc (IME-safe, does not leak to KeyboardProvider)
  const handleShellKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.metaKey || e.ctrlKey || e.altKey) {
      clearPendingBracket();
      return;
    }

    if (e.key === "Escape") {
      clearPendingBracket();
      if (composerRef.current !== null) {
        e.preventDefault();
        e.stopPropagation();
        setComposer(null);
        setDraftBody("");
        viewerRef.current?.focus({ preventScroll: true });
        return;
      }

      if (popover !== null || gutterDragRef.current !== null) {
        e.preventDefault();
        e.stopPropagation();
        gutterDragRef.current = null;
        setGutterDrag(null);
        setPopover(null);
        window.getSelection()?.removeAllRanges();
        return;
      }

      if (selectedPath !== null) {
        e.preventDefault();
        e.stopPropagation();
        closePreview();
      }
      return;
    }

    if (isEditableKeyboardTarget(e.target)) {
      clearPendingBracket();
      return;
    }
    if (e.target instanceof Element && e.target.closest(".diff-resizer")) {
      clearPendingBracket();
      return;
    }

    const navigableFiles = filteredFiles.length > 0 ? filteredFiles : files;
    const isListFocused =
      (listRef.current !== null &&
        e.target instanceof Node &&
        listRef.current.contains(e.target)) ||
      (selectedPath === null &&
        (e.target === splitRef.current || e.target === shellRef.current));

    if (pendingBracketRef.current !== null) {
      const pending = pendingBracketRef.current.key;
      clearPendingBracket();
      if (e.key === "f" && !e.shiftKey && navigableFiles.length > 0) {
        const nextPath = stepDiffFilePath(
          navigableFiles,
          selectedPath,
          pending === "]" ? "next" : "prev",
          { wrap: true },
        );
        if (nextPath) {
          e.preventDefault();
          e.stopPropagation();
          jumpToDiffFile(nextPath, { focusButton: isListFocused });
        }
        return;
      }
    }

    if ((e.key === "[" || e.key === "]") && !e.shiftKey && navigableFiles.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      const bracketKey = e.key;
      const timer = window.setTimeout(() => {
        pendingBracketRef.current = null;
      }, DIFF_BRACKET_CHORD_TIMEOUT_MS);
      pendingBracketRef.current = { key: bracketKey, timer };
      return;
    }

    if (
      isListFocused &&
      !e.shiftKey &&
      navigableFiles.length > 0 &&
      (e.key === "j" ||
        e.key === "ArrowDown" ||
        e.key === "k" ||
        e.key === "ArrowUp")
    ) {
      const direction =
        e.key === "j" || e.key === "ArrowDown" ? "next" : "prev";
      const targetPath = stepDiffFilePath(
        navigableFiles,
        selectedPath,
        direction,
        { wrap: false },
      );
      if (targetPath) {
        e.preventDefault();
        e.stopPropagation();
        jumpToDiffFile(targetPath, { focusButton: true });
      }
    }
  };

  const startGutterDrag = (
    e: ReactMouseEvent<HTMLElement>,
    filePath: string,
    hunkIdx: number,
    lineIdx: number,
    startedOnAddBtn: boolean,
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    window.getSelection()?.removeAllRanges();
    setPopover(null);
    viewerRef.current?.focus({ preventScroll: true });
    const next: GutterDragState = {
      filePath,
      hunkIdx,
      anchorLineIdx: lineIdx,
      focusLineIdx: lineIdx,
      startedOnAddBtn,
    };
    gutterDragRef.current = next;
    setGutterDrag(next);
  };

  const handleAddBtnKeyboardClick = (
    e: ReactMouseEvent<HTMLButtonElement>,
    file: ExtendedDiffFileEntry,
    hunkIdx: number,
    lineIdx: number,
  ) => {
    // Mouse clicks are already handled by onMouseDown + window mouseup to support drag-to-range.
    if (e.detail !== 0) return;
    const snap = extractDiffSelectionSnapshot(
      file,
      { hunkIdx, lineIdx },
      { hunkIdx, lineIdx },
    );
    if (!snap) return;
    const nextComposer = createComposerFromSnapshot(snap);
    if (composer?.anchorRowKey === nextComposer.anchorRowKey) {
      setComposer(null);
      setDraftBody("");
    } else {
      setComposer(nextComposer);
      setDraftBody("");
    }
  };

  const handleRowMouseEnter = (
    filePath: string,
    hunkIdx: number,
    lineIdx: number,
  ) => {
    const drag = gutterDragRef.current;
    if (!drag) return;
    if (drag.filePath !== filePath || drag.hunkIdx !== hunkIdx) return;
    if (drag.focusLineIdx === lineIdx) return;
    const next: GutterDragState = { ...drag, focusLineIdx: lineIdx };
    gutterDragRef.current = next;
    setGutterDrag(next);
  };

  const handleScrollAreaMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (
      e.target instanceof Element &&
      e.target.closest(".diff-line-add-btn, .diff-ln")
    )
      return;
    selectingTextRef.current = true;
  };

  const handleScrollAreaMouseUp = () => {
    if (gutterDragRef.current) return;
    selectingTextRef.current = false;
    syncTextSelection();
  };

  const handleScrollAreaKeyUp = () => {
    if (gutterDragRef.current) return;
    syncTextSelection();
  };

  const handleScrollAreaScroll = () => {
    if (!popover) return;
    syncTextSelection();
  };

  const switchToWorkingTreeMode = () => {
    if (mode !== "working-tree") {
      setListCollapsed(false);
      setSelectedPath(null);
      setFileFilter("");
      setMode("working-tree");
    }
  };

  const switchToTurnMode = (seq?: number | null) => {
    if (!allowTurnMode) return;
    const targetSeq =
      seq != null
        ? seq
        : selectedTurnSeq == null && latestTurnSeq != null
          ? latestTurnSeq
          : selectedTurnSeq;
    if (effectiveMode !== "turn" || targetSeq !== selectedTurnSeq) {
      setListCollapsed(false);
      setSelectedPath(null);
      setFileFilter("");
    }
    setMode("turn");
    if (targetSeq != null) {
      setSelectedTurnSeq(targetSeq);
    }
  };

  const handleManualRefresh = () => {
    manualRefreshSeqRef.current += 1;
    invalidateCacheForSummaryKey(summaryKey);
    setSummaryError(null);
    setFileDetailError(null);
    setRefreshTick((n) => n + 1);
  };

  const handleRetrySelectedFile = () => {
    if (!detailKey) return;
    fileDetailCache.delete(detailKey);
    setFileDetailError(null);
    setFileRetryTick((n) => n + 1);
  };

  const isRowRangeSelected = (
    filePath: string,
    hunkIdx: number,
    lineIdx: number,
  ): boolean => {
    if (
      gutterDrag &&
      gutterDrag.filePath === filePath &&
      gutterDrag.hunkIdx === hunkIdx
    ) {
      const minIdx = Math.min(
        gutterDrag.anchorLineIdx,
        gutterDrag.focusLineIdx,
      );
      const maxIdx = Math.max(
        gutterDrag.anchorLineIdx,
        gutterDrag.focusLineIdx,
      );
      return lineIdx >= minIdx && lineIdx <= maxIdx;
    }
    if (composer && composer.filePath === filePath) {
      const pos: DiffRowPos = { hunkIdx, lineIdx };
      return (
        compareDiffRowPos(pos, composer.startPos) >= 0 &&
        compareDiffRowPos(pos, composer.endPos) <= 0
      );
    }
    return false;
  };

  const quoteShortcut = formatBinding("mod+.");
  const popoverActions: SelectionPopoverAction[] = [];
  if (popover) {
    const snap = popover.snapshot;
    if (canQuoteToChat && onAddAttachment) {
      popoverActions.push({
        id: "quote",
        label: `引用到对话 (${snap.lineLabel})`,
        shortcut: quoteShortcut,
        icon: <Quote size={12} />,
        primary: true,
        onSelect: () => {
          onAddAttachment(createDiffSnippetAttachment(snap, diffMeta));
          window.getSelection()?.removeAllRanges();
          setPopover(null);
        },
      });
    }
    popoverActions.push({
      id: "comment",
      label: "添加批注",
      icon: <MessageSquarePlus size={12} />,
      onSelect: () => {
        setComposer(createComposerFromSnapshot(snap));
        setDraftBody("");
        window.getSelection()?.removeAllRanges();
        setPopover(null);
      },
    });
    popoverActions.push({
      id: "copy",
      label: "复制",
      icon: <Copy size={12} />,
      onSelect: () => {
        const text = popover.selectedText || snap.content;
        if (text) void navigator.clipboard?.writeText(text).catch(() => {});
        setPopover(null);
      },
    });
  }

  const activeTurnEntry =
    turns.find((t) => t.seq === effectiveTurnSeq) ??
    turns[turns.length - 1] ??
    null;
  const showScopeSwitcher =
    allowTurnMode && (turns.length > 0 || effectiveMode === "turn");
  const isSummaryPending =
    !missingContext && (loadingSummary || (result === null && !summaryError));
  const isDetailResolved =
    detailKey !== null &&
    (activeFileDetail !== null ||
      detailState?.key === detailKey ||
      fileDetailError !== null);
  const isDetailPending =
    selectedPath !== null &&
    !pendingFocusedTurnSwitch &&
    (loadingFileDetail || !isDetailResolved);
  const isRefreshing = loadingSummary || loadingFileDetail;

  const renderViewerBody = () => {
    if (
      (isDetailPending || pendingFocusedTurnSwitch) &&
      !activeFileDetail &&
      !fileDetailError
    ) {
      return (
        <div
          className="empty-state diff-state-box"
          data-testid="diff-file-loading"
        >
          加载文件 Diff…
        </div>
      );
    }

    if (fileDetailError) {
      return (
        <div
          className="empty-state diff-state-box"
          data-testid="diff-file-error"
        >
          <span>{fileDetailError}</span>
          <button
            type="button"
            className="btn-secondary"
            onClick={handleRetrySelectedFile}
          >
            <RefreshCw size={12} />
            <span>重试</span>
          </button>
        </div>
      );
    }

    if (!activeFileDetail) {
      return (
        <div className="empty-state diff-state-box">未找到该文件的变更内容</div>
      );
    }

    const file = activeFileDetail;
    return (
      <article className="diff-file-card" data-diff-file={file.path}>
        {file.kind === "binary" ? (
          <div className="diff-file-placeholder">
            二进制文件，暂不支持行内预览
          </div>
        ) : file.kind === "oversized" ? (
          <div className="diff-file-placeholder">
            文件变更过大，已略过行内预览
          </div>
        ) : file.hunks.length === 0 ? (
          <div className="diff-file-placeholder">无行内差异内容</div>
        ) : (
          file.hunks.map((hunk, hIdx) => (
            <div key={`${file.path}-h${hIdx}`} className="diff-hunk">
              <div className="diff-hunk-head mono">{hunk.header}</div>
              {hunk.lines.map((line, lIdx) => {
                const rowKey = `${file.path}:${hIdx}:${lIdx}`;
                const anchorLine = line.newLine ?? line.oldLine ?? 1;
                const lineComments = activeComments.filter(
                  (c) =>
                    c.filePath === file.path &&
                    lineMatchesCommentAnchor(line, c),
                );
                const sig =
                  line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
                const rangeSelected = isRowRangeSelected(file.path, hIdx, lIdx);
                const flashing = flashRowKey === rowKey;
                return (
                  <div key={rowKey} className="diff-line-group">
                    <div
                      className={`diff-line mono ${line.type}${rangeSelected ? " range-selected" : ""}${flashing ? " diff-line-flash" : ""}`}
                      data-diff-file={file.path}
                      data-hunk-idx={hIdx}
                      data-line-idx={lIdx}
                      onMouseEnter={() =>
                        handleRowMouseEnter(file.path, hIdx, lIdx)
                      }
                    >
                      <button
                        type="button"
                        className="diff-line-add-btn"
                        aria-label={`在第 ${anchorLine} 行添加批注`}
                        title="点击或拖拽添加行内批注"
                        onMouseDown={(e) =>
                          startGutterDrag(e, file.path, hIdx, lIdx, true)
                        }
                        onClick={(e) =>
                          handleAddBtnKeyboardClick(e, file, hIdx, lIdx)
                        }
                      >
                        <Plus size={12} />
                      </button>
                      <span
                        className="diff-ln tnum"
                        title="拖拽行号范围添加批注"
                        onMouseDown={(e) =>
                          startGutterDrag(e, file.path, hIdx, lIdx, false)
                        }
                      >
                        {line.oldLine ?? ""}
                      </span>
                      <span
                        className="diff-ln tnum"
                        title="拖拽行号范围添加批注"
                        onMouseDown={(e) =>
                          startGutterDrag(e, file.path, hIdx, lIdx, false)
                        }
                      >
                        {line.newLine ?? ""}
                      </span>
                      <span className="diff-sig">{sig}</span>
                      <span className="diff-code">{line.content || " "}</span>
                    </div>

                    {lineComments.map((c) => (
                      <div
                        key={c.id}
                        className="diff-comment-chip"
                        data-testid="diff-comment-chip"
                      >
                        <div className="diff-comment-body">
                          <span className="diff-comment-loc mono">
                            <MessageSquarePlus
                              size={11}
                              style={{ verticalAlign: "-1px", marginRight: 4 }}
                            />
                            {formatLineRangeTag(c.line, c.endLine, c.side)}
                          </span>
                          <span>{c.body}</span>
                        </div>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          aria-label="删除行内批注"
                          onClick={() => onRemoveComment(c.id)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ))}

                    {composer?.anchorRowKey === rowKey && (
                      <div
                        className="diff-comment-box"
                        data-testid="diff-comment-composer"
                      >
                        <div className="diff-comment-box-head">
                          <span className="diff-comment-loc mono">
                            <MessageSquarePlus
                              size={11}
                              style={{ verticalAlign: "-1px", marginRight: 4 }}
                            />
                            {composer.lineLabel}
                          </span>
                          <span className="mono">
                            {getBasename(composer.filePath)}
                          </span>
                        </div>
                        <textarea
                          className="diff-comment-input"
                          autoFocus
                          value={draftBody}
                          onChange={(e) => setDraftBody(e.target.value)}
                          onKeyDown={handleInputKey}
                          placeholder={`添加行内批注 (${composer.filePath} ${composer.lineLabel})，Enter 保存…`}
                        />
                        <div className="diff-comment-actions">
                          <button
                            type="button"
                            className="btn-secondary"
                            style={{
                              height: 24,
                              padding: "0 8px",
                              fontSize: 11.5,
                            }}
                            onClick={() => {
                              setComposer(null);
                              setDraftBody("");
                              viewerRef.current?.focus({ preventScroll: true });
                            }}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="btn-primary"
                            style={{
                              height: 24,
                              padding: "0 9px",
                              fontSize: 11.5,
                            }}
                            disabled={!draftBody.trim()}
                            onClick={submitComment}
                          >
                            添加批注
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </article>
    );
  };

  const renderBody = () => {
    if (missingContext) {
      return (
        <div
          className="empty-state diff-state-box"
          data-testid="diff-no-workspace-state"
        >
          <span className="diff-state-icon" aria-hidden="true">
            <FileDiff size={15} />
          </span>
          <span className="diff-state-title">未选择工作区</span>
          <span className="diff-state-desc">
            选择工作区或会话后可查看工作区未提交变更
          </span>
        </div>
      );
    }

    if (isSummaryPending && !result) {
      return <div className="empty-state diff-state-box">加载 Diff…</div>;
    }

    if (summaryError) {
      return (
        <div
          className="empty-state diff-state-box"
          data-testid="diff-error-state"
        >
          <span className="diff-state-icon danger" aria-hidden="true">
            <AlertCircle size={15} />
          </span>
          <span className="diff-state-title">加载变更失败</span>
          <span className="diff-state-desc">{summaryError}</span>
          <button
            type="button"
            className="btn-secondary diff-state-action"
            onClick={handleManualRefresh}
          >
            <RefreshCw size={12} />
            <span>重试</span>
          </button>
        </div>
      );
    }

    if (effectiveMode === "turn" && result?.expired) {
      return (
        <div
          className="empty-state diff-state-box"
          data-testid="diff-expired-state"
        >
          <span className="diff-state-icon" aria-hidden="true">
            <FileDiff size={15} />
          </span>
          <span className="diff-state-title">回合变更快照已过期</span>
          <span className="diff-state-desc">
            该回合变更快照已过期（节点已重启），可切换查看工作区未提交变更
          </span>
          <button
            type="button"
            className="btn-secondary diff-state-action"
            onClick={switchToWorkingTreeMode}
          >
            查看工作区未提交变更
          </button>
        </div>
      );
    }

    if (effectiveMode === "working-tree" && result?.isGitRepo === false) {
      return (
        <div
          className="empty-state diff-state-box"
          data-testid="diff-non-git-state"
        >
          <span className="diff-state-icon" aria-hidden="true">
            <FileDiff size={15} />
          </span>
          <span className="diff-state-title">当前目录非 Git 仓库</span>
          <span className="diff-state-desc">
            初始化 Git 后可在此审阅工作区未提交变更
          </span>
          {turns.length > 0 && (
            <button
              type="button"
              className="btn-secondary diff-state-action"
              onClick={() => switchToTurnMode()}
            >
              查看回合变更
            </button>
          )}
        </div>
      );
    }

    if (files.length === 0) {
      return (
        <div
          className="empty-state diff-state-box"
          data-testid="diff-empty-state"
        >
          <span className="diff-state-icon" aria-hidden="true">
            <FileDiff size={15} />
          </span>
          {effectiveMode === "working-tree" ? (
            <>
              <span className="diff-state-title">工作区干净</span>
              <span className="diff-state-desc">暂无未提交变更</span>
              {turns.length > 0 && (
                <button
                  type="button"
                  className="btn-secondary diff-state-action"
                  onClick={() => switchToTurnMode()}
                >
                  查看回合变更
                </button>
              )}
            </>
          ) : isDraft ? (
            <>
              <span className="diff-state-title">尚未产生代码变更</span>
              <span className="diff-state-desc">
                当前为新会话草稿，发送消息后可查看回合变更
              </span>
            </>
          ) : (
            <>
              <span className="diff-state-title">该回合无文件变更</span>
              <span className="diff-state-desc">
                可切换至工作区查看当前未提交改动
              </span>
              <button
                type="button"
                className="btn-secondary diff-state-action"
                onClick={switchToWorkingTreeMode}
              >
                查看工作区
              </button>
            </>
          )}
        </div>
      );
    }

    const isSolo = selectedPath === null;
    const isListHidden = !isSolo && listCollapsed;
    const splitClass = ["diff-split", wide ? "wide" : "", isSolo ? "solo" : ""]
      .filter(Boolean)
      .join(" ");
    const listStyle = isListHidden
      ? { display: "none" as const }
      : isSolo
        ? undefined
        : wide
          ? { width: listWidth }
          : { height: listHeight };
    const headerFile = activeFileDetail ?? selectedSummaryFile;
    const selectedFileCommentCount = selectedPath
      ? activeComments.filter((c) => c.filePath === selectedPath).length
      : 0;

    return (
      <div ref={splitRef} className={splitClass}>
        <div
          ref={listRef}
          className="diff-file-list"
          style={listStyle}
          tabIndex={-1}
          data-focus-primary={active && !isListHidden ? "true" : undefined}
          aria-label="变更文件列表"
        >
          {files.length > FILTER_VISIBLE_THRESHOLD && (
            <div className="diff-file-filter">
              <div className="diff-file-filter-box">
                <Search
                  size={12}
                  style={{ color: "var(--metis-text-muted)", flexShrink: 0 }}
                />
                <input
                  type="text"
                  className="diff-file-filter-input"
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                  onKeyDown={handleFilterKeyDown}
                  placeholder="筛选变更文件…"
                  aria-label="筛选变更文件"
                  data-testid="diff-file-filter-input"
                />
                {fileFilter && (
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    onClick={() => setFileFilter("")}
                    aria-label="清空文件筛选"
                    title="清空筛选"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>
          )}

          <div
            className="diff-file-list-scroll"
            role="list"
            aria-label="变更文件"
          >
            {filteredFiles.length === 0 ? (
              <div className="diff-file-filter-empty">
                <span>无匹配变更文件</span>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
                  onClick={() => setFileFilter("")}
                >
                  清空筛选
                </button>
              </div>
            ) : (
              filteredFiles.map((file) => {
                const commentCount = activeComments.filter(
                  (c) => c.filePath === file.path,
                ).length;
                const active = selectedPath === file.path;
                const displayPath = formatDisplayPath(file);
                return (
                  <button
                    key={file.path}
                    type="button"
                    role="listitem"
                    className={`diff-file-btn mono ${active ? "active" : ""}`}
                    data-diff-list-path={file.path}
                    onClick={() => setSelectedPath(file.path)}
                    title={displayPath}
                  >
                    <span className="diff-file-name">
                      <span
                        className={`deliverables-badge ${file.status === "renamed" ? "modified" : file.status}`}
                      >
                        {STATUS_BADGE[file.status]}
                      </span>
                      <span className="diff-file-path">
                        {renderFormattedPath(file)}
                      </span>
                    </span>
                    <span className="diff-file-stats mono tnum">
                      {commentCount > 0 && (
                        <span className="inspector-badge">{commentCount}</span>
                      )}
                      <span className="stat-add">+{file.added}</span>
                      <span className="stat-del">-{file.removed}</span>
                      <ChevronRight size={12} className="diff-file-chevron" />
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {selectedPath !== null && (
          <>
            {!isListHidden && (
              <div
                className={`diff-resizer ${dragging ? "dragging" : ""}`}
                role="separator"
                tabIndex={0}
                aria-orientation={wide ? "vertical" : "horizontal"}
                aria-label={
                  wide ? "调整变更文件列表宽度" : "调整变更文件列表高度"
                }
                aria-valuemin={wide ? MIN_LIST_W : MIN_LIST_H}
                aria-valuenow={Math.round(wide ? listWidth : listHeight)}
                title={
                  wide
                    ? "拖拽调整宽度，双击恢复默认"
                    : "拖拽调整高度，双击恢复默认"
                }
                data-testid="diff-resizer"
                onMouseDown={startResize}
                onDoubleClick={handleResizerDoubleClick}
                onKeyDown={handleResizerKeyDown}
              />
            )}
            <div
              ref={viewerRef}
              className="diff-viewer"
              tabIndex={-1}
              data-testid="diff-viewer"
            >
              <div className="diff-viewer-head mono">
                <div className="diff-viewer-title">
                  <button
                    type="button"
                    className={`icon-btn icon-btn-sm diff-list-toggle${listCollapsed ? " active" : ""}`}
                    onClick={handleToggleList}
                    aria-label={listCollapsed ? "展开文件列表" : "收起文件列表"}
                    title={listCollapsed ? "展开文件列表" : "收起文件列表"}
                    aria-pressed={listCollapsed}
                    data-testid="diff-list-toggle"
                  >
                    {wide ? (
                      listCollapsed ? (
                        <PanelLeftOpen size={13} />
                      ) : (
                        <PanelLeftClose size={13} />
                      )
                    ) : listCollapsed ? (
                      <PanelTopOpen size={13} />
                    ) : (
                      <PanelTopClose size={13} />
                    )}
                  </button>
                  {headerFile && (
                    <span
                      className={`deliverables-badge ${headerFile.status === "renamed" ? "modified" : headerFile.status}`}
                    >
                      {STATUS_BADGE[headerFile.status]}
                    </span>
                  )}
                  <span
                    className="diff-file-path"
                    title={
                      headerFile ? formatDisplayPath(headerFile) : selectedPath
                    }
                  >
                    {headerFile
                      ? renderFormattedPath(headerFile)
                      : renderFormattedPath({ path: selectedPath })}
                  </span>
                </div>
                <div className="diff-viewer-head-actions">
                  {selectedFileCommentCount > 0 && (
                    <span
                      className="inspector-badge tnum"
                      title={`${selectedFileCommentCount} 条行内批注`}
                    >
                      {selectedFileCommentCount}
                    </span>
                  )}
                  {headerFile && (
                    <span className="diff-file-stats mono tnum">
                      <span className="stat-add">+{headerFile.added}</span>
                      <span className="stat-del">-{headerFile.removed}</span>
                    </span>
                  )}
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm diff-viewer-close"
                    onClick={closePreview}
                    aria-label="关闭 Diff 预览"
                    title="关闭 Diff 预览 (Esc)"
                    data-testid="diff-preview-close"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>

              <div
                ref={scrollRef}
                className="diff-hunks-scroll"
                data-select-scope="diff"
                data-select-all-root="true"
                onMouseDown={handleScrollAreaMouseDown}
                onMouseUp={handleScrollAreaMouseUp}
                onKeyUp={handleScrollAreaKeyUp}
                onScroll={handleScrollAreaScroll}
              >
                {renderViewerBody()}
              </div>

              <SelectionPopover
                rect={popover?.rect ?? null}
                boundsRect={
                  popover
                    ? (scrollRef.current?.getBoundingClientRect() ?? null)
                    : null
                }
                actions={popoverActions}
                onDismiss={() => setPopover(null)}
                testId="diff-selection-popover"
              />
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div
      ref={shellRef}
      className="diff-shell"
      data-testid="diff-view"
      tabIndex={-1}
      onKeyDown={handleShellKeyDown}
    >
      <div className="diff-toolbar">
        <div className="diff-summary-meta">
          {showScopeSwitcher && (
            <div
              className="diff-scope-switch"
              role="group"
              aria-label="Diff 范围"
            >
              <button
                type="button"
                className={`diff-scope-btn ${effectiveMode === "working-tree" ? "active" : ""}`}
                onClick={switchToWorkingTreeMode}
                title={
                  result?.baseSha
                    ? `工作区未提交变更 (基准 ${result.baseSha.slice(0, 7)})`
                    : "工作区未提交变更"
                }
                data-testid="diff-scope-working-tree"
              >
                <span>工作区</span>
              </button>
              {turns.length > 1 && effectiveMode === "turn" ? (
                <select
                  className="diff-turn-select mono"
                  aria-label="选择回合"
                  value={effectiveTurnSeq ?? ""}
                  onChange={(e) => {
                    const nextSeq = Number.parseInt(e.target.value, 10);
                    if (Number.isInteger(nextSeq)) switchToTurnMode(nextSeq);
                  }}
                  data-testid="diff-turn-select"
                >
                  {turns.map((t) => (
                    <option key={t.seq} value={t.seq}>
                      回合 #{t.turn}
                    </option>
                  ))}
                </select>
              ) : (
                <button
                  type="button"
                  className={`diff-scope-btn ${effectiveMode === "turn" ? "active" : ""}`}
                  onClick={() => switchToTurnMode()}
                  data-testid="diff-scope-turn"
                >
                  <span>
                    {activeTurnEntry
                      ? `回合 #${activeTurnEntry.turn}`
                      : result?.turn !== undefined
                        ? `回合 #${result.turn}`
                        : "回合变更"}
                  </span>
                </button>
              )}
            </div>
          )}

          {files.length > 0 && (
            <>
              <span className="diff-summary-count tnum">
                变更 ({files.length})
              </span>
              <span className="diff-summary-stats mono tnum">
                <span className="stat-add">+{totals.added}</span>
                <span className="stat-del">-{totals.removed}</span>
              </span>
            </>
          )}

          {effectiveMode === "working-tree" && result?.baseSha && (
            <span
              className="diff-base-sha mono"
              title={`基于提交 ${result.baseSha}`}
            >
              {result.baseSha.slice(0, 7)}
            </span>
          )}

          {result?.truncated && (
            <span
              className="diff-truncated-tag"
              title="变更较大，已截断部分内容"
            >
              已截断
            </span>
          )}
        </div>

        <div className="diff-toolbar-actions">
          <button
            type="button"
            className="icon-btn icon-btn-sm diff-refresh-btn"
            onClick={handleManualRefresh}
            disabled={isRefreshing || missingContext}
            title="刷新 Diff"
            aria-label="刷新 Diff"
            data-testid="diff-refresh-btn"
          >
            <RefreshCw size={12} className={isRefreshing ? "spin-icon" : ""} />
          </button>

          {activeComments.length > 0 && (
            <button
              type="button"
              className="btn-primary diff-batch-send-btn"
              onClick={handleSendComments}
              data-testid="diff-batch-send"
            >
              <Send size={12} />
              <span className="tnum">带入对话 ({activeComments.length})</span>
            </button>
          )}
        </div>
      </div>

      {renderBody()}
    </div>
  );
}
