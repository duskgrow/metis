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
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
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
import { normalizeWorkspacePath } from "../bridge/path-utils";
import { isDraftSessionId, writeClipboardText } from "../bridge/snapshot-utils";
import type {
  ComposerAttachment,
  DesktopSnapshot,
  DiffFileEntry,
  DiffHunk,
  DiffLine,
  InlineDiffComment,
  RendererBridge,
  TurnChangeAnnouncement,
  TurnSubagentChangeRef,
  WorkspaceGitStatus,
} from "../bridge/types";
import { formatBinding } from "../keyboard/registry";
import {
  SelectionPopover,
  type SelectionPopoverAction,
} from "./SelectionPopover";
import { MetisSelect } from "./primitives/index";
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
import { renderHighlightedLineTokens } from "./code-surface/CodeSurface";
import { useHighlightedCodeLines } from "./code-surface/lezer-highlighter";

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
  fingerprint?: string;
  fingerprintOnly?: boolean;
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
  fingerprintOnly?: boolean;
  fileIndex?: number;
  subagentTurns?: readonly TurnSubagentChangeRef[];
  sourceSessionId?: string;
  sourceTurnSeq?: number;
  sourceFileIndex?: number;
}

export interface DiffViewProps {
  hostId?: string;
  nodeId: string;
  workspaceId: string;
  sessionId?: string;
  cwd?: string;
  isDraftSession?: boolean;
  wide?: boolean;
  active?: boolean;
  drawerToggleNonce?: number;
  diffRevision?: number;
  gitStatusFingerprint?: string;
  focusedFilePath?: string | null;
  focusedLine?: number | null;
  focusedNonce?: number;
  focusedTurnSeq?: number | null;
  availableTurns?: readonly TurnChangeAnnouncement[];
  comments?: readonly InlineDiffComment[];
  /** Compatibility alias for callers still passing inlineComments */
  inlineComments?: readonly InlineDiffComment[];
  onAddComment: (comment: Omit<InlineDiffComment, "id">) => void;
  onRemoveComment: (id: string) => void;
  onSendComments: () => void;
  onCreateSessionWithComments?: (
    comments: readonly InlineDiffComment[],
    formattedMarkdown: string,
  ) => void;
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
const DIFF_LIST_COLLAPSED_STORAGE_KEY = "metis:inspector:diff-list-collapsed";
const DIFF_LIST_WIDTH_STORAGE_KEY = "metis:inspector:diff-list-width";
export const DIFF_BRACKET_CHORD_TIMEOUT_MS = 600;
export const DIFF_AUTO_REFRESH_DEBOUNCE_MS = 350;
export const DIFF_FINGERPRINT_POLL_MS = 4000;

function loadDiffListCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(DIFF_LIST_COLLAPSED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function saveDiffListCollapsed(collapsed: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DIFF_LIST_COLLAPSED_STORAGE_KEY,
      collapsed ? "true" : "false",
    );
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

function loadDiffListWidth(): number {
  if (typeof window === "undefined") return persistedListWidth;
  try {
    const raw = window.localStorage.getItem(DIFF_LIST_WIDTH_STORAGE_KEY);
    if (!raw) return persistedListWidth;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return persistedListWidth;
    return Math.min(MAX_LIST_W, Math.max(MIN_LIST_W, Math.round(parsed)));
  } catch {
    return persistedListWidth;
  }
}

function saveDiffListWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DIFF_LIST_WIDTH_STORAGE_KEY,
      String(Math.round(width)),
    );
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

export function computeGitStatusFingerprint(
  status: WorkspaceGitStatus | null | undefined,
): string | undefined {
  if (!status) return undefined;
  return [
    status.headSha ?? "",
    status.branch ?? "",
    status.dirtyCount ?? "",
    status.stagedCount ?? "",
    status.unstagedCount ?? "",
    status.untrackedCount ?? "",
    status.refreshedAt ?? "",
  ].join("|");
}

export function getDiffFileEntryKey(
  file: Pick<DiffFileEntry, "entryKey" | "path">,
): string {
  return file.entryKey ?? file.path;
}

export function findDiffFileByKeyOrPath<
  T extends Pick<DiffFileEntry, "entryKey" | "path">,
>(files: readonly T[], keyOrPath: string | null | undefined): T | null {
  if (!keyOrPath) return null;
  const exact = files.find((f) => getDiffFileEntryKey(f) === keyOrPath);
  if (exact) return exact;
  return files.find((f) => f.path === keyOrPath) ?? null;
}

export interface DiffFileSourceBadge {
  readonly kind: "worktree" | "subagent";
  readonly text: string;
  readonly title: string;
}

export function getDiffFileSourceBadge(
  file: Pick<
    DiffFileEntry,
    "sourceSessionId" | "sourceLabel" | "sourceCwd" | "isolatedCwd"
  >,
): DiffFileSourceBadge | null {
  if (!file.sourceSessionId && !file.sourceLabel && !file.isolatedCwd) {
    return null;
  }
  const kind = file.isolatedCwd ? "worktree" : "subagent";
  const prefix = file.isolatedCwd ? "Worktree" : "子代理";
  const label = file.sourceLabel?.trim();
  const text = label ? `${prefix} · ${label}` : prefix;
  const titleParts = [text];
  if (file.sourceCwd?.trim()) {
    titleParts.push(file.sourceCwd.trim());
  }
  return {
    kind,
    text,
    title: titleParts.join(" — "),
  };
}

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
  hostId?: string;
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
  const {
    hostId,
    nodeId,
    workspaceId,
    sessionId,
    cwd,
    isDraftSession = false,
    snapshot,
  } = params;
  const explicitSessionId = sessionId?.trim() || "";
  const explicitCwd = cwd?.trim() || undefined;
  // When explicit cwd is provided without an explicit sessionId, keep rawSessionId empty
  // and never fall back to an unrelated background snapshot.activeSessionId.
  const rawSessionId =
    explicitSessionId ||
    (explicitCwd ? "" : (snapshot?.activeSessionId ?? "").trim());
  const isDraft = Boolean(isDraftSession || isDraftSessionId(rawSessionId));
  const effectiveSessionId = isDraft ? "" : rawSessionId;
  const matchedSession = rawSessionId
    ? snapshot?.sessions.find((s) => s.id === rawSessionId)
    : undefined;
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
    hostId?.trim() ||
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
  const hasBoundSession = Boolean(
    rawSessionId &&
      (!snapshot ||
        matchedSession ||
        (isDraft &&
          (!snapshot.draftSession || snapshot.draftSession.id === rawSessionId))),
  );
  const hasSessionTarget = Boolean(
    hasBoundSession || (isDraft && Boolean(snapshot?.draftSession)),
  );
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

export function buildWorkingTreeSummaryKey(params: {
  readonly nodeId: string;
  readonly cwd?: string;
  readonly sessionId?: string;
}): string {
  const normalizedCwd = normalizeWorkspacePath(params.cwd);
  if (normalizedCwd) {
    return `${params.nodeId}::wt::${normalizedCwd}`;
  }
  return `${params.nodeId}::wt-session::${params.sessionId ?? ""}`;
}

export function buildTurnSummaryKey(params: {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly turnSeq: number | null | undefined;
}): string {
  return `${params.nodeId}::turn::${params.sessionId}::${params.turnSeq ?? ""}`;
}

export function buildDiffSummaryKey(params: {
  readonly mode: WorkspaceDiffScope;
  readonly nodeId: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly turnSeq?: number | null;
}): string {
  if (params.mode === "working-tree") {
    return buildWorkingTreeSummaryKey({
      nodeId: params.nodeId,
      cwd: params.cwd,
      sessionId: params.sessionId,
    });
  }
  return buildTurnSummaryKey({
    nodeId: params.nodeId,
    sessionId: params.sessionId ?? "",
    turnSeq: params.turnSeq,
  });
}

export function formatInlineDiffCommentsMarkdown(
  comments: readonly InlineDiffComment[],
): string {
  if (comments.length === 0) return "";
  const lines: string[] = ["## 代码评审意见", ""];
  comments.forEach((c, idx) => {
    const ext = c as ExtendedInlineDiffComment;
    const lineTag =
      ext.endLine !== undefined && ext.endLine !== c.line
        ? `${c.line}-${ext.endLine}`
        : `${c.line}`;
    const sideTag = ext.side === "old" ? " (旧)" : "";
    lines.push(`${idx + 1}. \`${c.filePath}:${lineTag}\`${sideTag}`);
    lines.push(`   ${c.body.trim()}`);
    if (ext.codeExcerpt?.trim()) {
      lines.push("   ```");
      for (const excerptLine of ext.codeExcerpt.trimEnd().split("\n")) {
        lines.push(`   ${excerptLine}`);
      }
      lines.push("   ```");
    }
  });
  return lines.join("\n");
}

export function buildDiffQueryOpts(params: {
  hostId?: string;
  sessionId?: string;
  cwd?: string;
  mode: WorkspaceDiffScope;
  turnSeq?: number | null;
  summaryOnly?: boolean;
  fingerprintOnly?: boolean;
  path?: string;
  oldPath?: string;
  fileIndex?: number;
  subagentTurns?: readonly TurnSubagentChangeRef[];
  sourceSessionId?: string;
  sourceTurnSeq?: number;
  sourceFileIndex?: number;
}): WorkspaceDiffQueryOpts {
  const {
    hostId,
    sessionId,
    cwd,
    mode,
    turnSeq,
    summaryOnly,
    fingerprintOnly,
    path,
    oldPath,
    fileIndex,
    subagentTurns,
    sourceSessionId,
    sourceTurnSeq,
    sourceFileIndex,
  } = params;
  return {
    ...(hostId ? { hostId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(mode === "working-tree" && cwd ? { cwd } : {}),
    mode,
    ...(mode === "turn" && turnSeq != null ? { seq: turnSeq } : {}),
    ...(summaryOnly ? { summaryOnly: true } : {}),
    ...(fingerprintOnly ? { fingerprintOnly: true } : {}),
    ...(path ? { path } : {}),
    ...(oldPath ? { oldPath } : {}),
    ...(fileIndex !== undefined ? { fileIndex } : {}),
    ...(mode === "turn" && subagentTurns && subagentTurns.length > 0
      ? { subagentTurns }
      : {}),
    ...(mode === "turn" && sourceSessionId ? { sourceSessionId } : {}),
    ...(mode === "turn" && sourceTurnSeq !== undefined
      ? { sourceTurnSeq }
      : {}),
    ...(mode === "turn" && sourceFileIndex !== undefined
      ? { sourceFileIndex }
      : {}),
  };
}

export function stepDiffFilePath(
  files: readonly { path: string; entryKey?: string }[],
  currentKeyOrPath: string | null,
  direction: "next" | "prev",
  opts?: { wrap?: boolean },
): string | null {
  if (files.length === 0) return null;
  const wrap = opts?.wrap ?? true;
  if (currentKeyOrPath === null) {
    const picked = direction === "next" ? files[0] : files[files.length - 1];
    return picked ? getDiffFileEntryKey(picked) : null;
  }
  let currentIdx = files.findIndex(
    (f) => getDiffFileEntryKey(f) === currentKeyOrPath,
  );
  if (currentIdx < 0) {
    currentIdx = files.findIndex((f) => f.path === currentKeyOrPath);
  }
  if (currentIdx < 0) {
    const picked = direction === "next" ? files[0] : files[files.length - 1];
    return picked ? getDiffFileEntryKey(picked) : null;
  }
  if (direction === "next") {
    const nextIdx = wrap
      ? (currentIdx + 1) % files.length
      : Math.min(files.length - 1, currentIdx + 1);
    const nextFile = files[nextIdx];
    return nextFile ? getDiffFileEntryKey(nextFile) : null;
  }
  const prevIdx = wrap
    ? (currentIdx - 1 + files.length) % files.length
    : Math.max(0, currentIdx - 1);
  const prevFile = files[prevIdx];
  return prevFile ? getDiffFileEntryKey(prevFile) : null;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

const MAX_SUMMARY_CACHE_ENTRIES = 32;
const MAX_FILE_DETAIL_CACHE_ENTRIES = 160;

export interface WorkingTreeSignalSnapshot {
  readonly diffRevision: number | undefined;
  readonly gitStatusFingerprint: string | undefined;
  readonly latestTurnSeq: number | null;
}

export interface DiffCacheStore {
  readonly summaryCache: Map<string, WorkspaceDiffResultShape>;
  readonly fileDetailCache: Map<string, ExtendedDiffFileEntry>;
  readonly staleWorkingTreeKeys: Set<string>;
  readonly staleTurnKeys: Set<string>;
  readonly lastSeenWorkingTreeSignals: Map<string, WorkingTreeSignalSnapshot>;
  readonly lastSeenTurnRevisionByKey: Map<string, number>;
}

export function createDiffCacheStore(): DiffCacheStore {
  return {
    summaryCache: new Map<string, WorkspaceDiffResultShape>(),
    fileDetailCache: new Map<string, ExtendedDiffFileEntry>(),
    staleWorkingTreeKeys: new Set<string>(),
    staleTurnKeys: new Set<string>(),
    lastSeenWorkingTreeSignals: new Map<string, WorkingTreeSignalSnapshot>(),
    lastSeenTurnRevisionByKey: new Map<string, number>(),
  };
}

const defaultDiffCacheStore = createDiffCacheStore();
const summaryCache = defaultDiffCacheStore.summaryCache;
const fileDetailCache = defaultDiffCacheStore.fileDetailCache;
const staleWorkingTreeKeys = defaultDiffCacheStore.staleWorkingTreeKeys;
const staleTurnKeys = defaultDiffCacheStore.staleTurnKeys;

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

export function invalidateCacheForSummaryKey(
  summaryKey: string,
  store: DiffCacheStore = defaultDiffCacheStore,
): void {
  store.summaryCache.delete(summaryKey);
  store.staleWorkingTreeKeys.delete(summaryKey);
  store.staleTurnKeys.delete(summaryKey);
  const prefix = `${summaryKey}::`;
  for (const key of Array.from(store.fileDetailCache.keys())) {
    if (key.startsWith(prefix)) {
      store.fileDetailCache.delete(key);
    }
  }
}

export function areDiffSummariesEquivalent(
  prev: Pick<
    WorkspaceDiffResultShape,
    | "scope"
    | "baseSha"
    | "turn"
    | "turnSeq"
    | "isGitRepo"
    | "expired"
    | "truncated"
    | "fingerprint"
    | "files"
  >,
  next: Pick<
    WorkspaceDiffResultShape,
    | "scope"
    | "baseSha"
    | "turn"
    | "turnSeq"
    | "isGitRepo"
    | "expired"
    | "truncated"
    | "fingerprint"
    | "files"
  >,
): boolean {
  if (prev.scope !== next.scope) return false;
  if ((prev.baseSha ?? "") !== (next.baseSha ?? "")) return false;
  if (prev.turn !== next.turn || prev.turnSeq !== next.turnSeq) return false;
  if (prev.isGitRepo !== next.isGitRepo) return false;
  if (prev.expired !== next.expired) return false;
  if (prev.truncated !== next.truncated) return false;
  const prevFp = prev.fingerprint?.trim() ?? "";
  const nextFp = next.fingerprint?.trim() ?? "";
  if (prevFp || nextFp) {
    if (prevFp !== nextFp) return false;
  }
  if (prev.files.length !== next.files.length) return false;
  for (let i = 0; i < prev.files.length; i += 1) {
    const a = prev.files[i]!;
    const b = next.files[i]!;
    if (
      getDiffFileEntryKey(a) !== getDiffFileEntryKey(b) ||
      a.path !== b.path ||
      (a.oldPath ?? "") !== (b.oldPath ?? "") ||
      a.status !== b.status ||
      a.added !== b.added ||
      a.removed !== b.removed ||
      a.kind !== b.kind ||
      a.fileIndex !== b.fileIndex ||
      a.sourceSessionId !== b.sourceSessionId ||
      a.sourceLabel !== b.sourceLabel ||
      a.sourceCwd !== b.sourceCwd ||
      a.sourceTurnSeq !== b.sourceTurnSeq ||
      a.sourceFileIndex !== b.sourceFileIndex ||
      a.isolatedCwd !== b.isolatedCwd
    ) {
      return false;
    }
  }
  return true;
}

export function shouldRevalidateAfterFingerprintProbe(
  cached:
    | Pick<
        WorkspaceDiffResultShape,
        | "scope"
        | "fingerprint"
        | "baseSha"
        | "turn"
        | "turnSeq"
        | "isGitRepo"
        | "expired"
        | "truncated"
        | "files"
      >
    | null
    | undefined,
  probe: Pick<
    WorkspaceDiffResultShape,
    | "scope"
    | "fingerprint"
    | "fingerprintOnly"
    | "baseSha"
    | "turn"
    | "turnSeq"
    | "isGitRepo"
    | "expired"
    | "truncated"
    | "files"
  >,
): boolean {
  if (!cached) return true;
  const probeFp = probe.fingerprint?.trim();
  const cachedFp = cached.fingerprint?.trim();
  if (probeFp) {
    return probeFp !== cachedFp;
  }
  if (probe.fingerprintOnly === true) {
    if (
      probe.isGitRepo !== undefined &&
      probe.isGitRepo !== cached.isGitRepo
    ) {
      return true;
    }
    if (probe.baseSha !== undefined && probe.baseSha !== cached.baseSha) {
      return true;
    }
    return false;
  }
  return !areDiffSummariesEquivalent(cached, probe);
}

export type WorkingTreeSignalAction =
  | "noop"
  | "mark-stale"
  | "schedule-revalidate";

export function recordWorkingTreeSignal(
  store: DiffCacheStore,
  params: {
    workingTreeSummaryKey: string;
    active: boolean;
    effectiveMode: WorkspaceDiffScope;
    diffRevision: number | undefined;
    gitStatusFingerprint: string | undefined;
    latestTurnSeq: number | null;
  },
): WorkingTreeSignalAction {
  const {
    workingTreeSummaryKey,
    active,
    effectiveMode,
    diffRevision,
    gitStatusFingerprint,
    latestTurnSeq,
  } = params;
  const nextSignal: WorkingTreeSignalSnapshot = {
    diffRevision,
    gitStatusFingerprint,
    latestTurnSeq,
  };
  const prevSignal = store.lastSeenWorkingTreeSignals.get(
    workingTreeSummaryKey,
  );
  store.lastSeenWorkingTreeSignals.set(workingTreeSummaryKey, nextSignal);

  if (!prevSignal) {
    return "noop";
  }

  const revisionChanged =
    diffRevision !== undefined && diffRevision !== prevSignal.diffRevision;
  const gitChanged =
    gitStatusFingerprint !== undefined &&
    gitStatusFingerprint !== prevSignal.gitStatusFingerprint;
  const turnAdvanced =
    latestTurnSeq !== null &&
    (prevSignal.latestTurnSeq === null ||
      latestTurnSeq > prevSignal.latestTurnSeq);

  if (!revisionChanged && !gitChanged && !turnAdvanced) {
    return "noop";
  }

  if (!active || effectiveMode !== "working-tree") {
    store.staleWorkingTreeKeys.add(workingTreeSummaryKey);
    return "mark-stale";
  }

  store.staleWorkingTreeKeys.delete(workingTreeSummaryKey);
  return "schedule-revalidate";
}

export function shouldRevalidateOnActivate(
  store: DiffCacheStore,
  params: {
    summaryKey: string;
    effectiveMode: WorkspaceDiffScope;
  },
): boolean {
  const { summaryKey, effectiveMode } = params;
  if (effectiveMode === "working-tree") {
    return (
      store.staleWorkingTreeKeys.has(summaryKey) ||
      store.summaryCache.has(summaryKey)
    );
  }
  return store.staleTurnKeys.has(summaryKey);
}

export type TurnRevisionAction =
  | "noop"
  | "mark-stale"
  | "revalidate-now";

export function checkTurnRevisionInvalidation(
  store: DiffCacheStore,
  params: {
    turnSummaryKey: string;
    revision: number | undefined;
    active: boolean;
  },
): TurnRevisionAction {
  const { turnSummaryKey, revision, active } = params;
  if (revision === undefined) return "noop";
  const prev = store.lastSeenTurnRevisionByKey.get(turnSummaryKey);
  if (prev === undefined) {
    store.lastSeenTurnRevisionByKey.set(turnSummaryKey, revision);
    return "noop";
  }
  if (revision <= prev) return "noop";
  store.lastSeenTurnRevisionByKey.set(turnSummaryKey, revision);
  if (!active) {
    invalidateCacheForSummaryKey(turnSummaryKey, store);
    store.staleTurnKeys.add(turnSummaryKey);
    return "mark-stale";
  }
  store.staleTurnKeys.delete(turnSummaryKey);
  return "revalidate-now";
}

export interface DiffReconcilePlan {
  readonly skipped: boolean;
  readonly invalidatedDetailKeys: readonly string[];
  readonly nextSelectedKey: string | null;
  readonly shouldRefetchSelectedDetail: boolean;
}

export function planDiffSummaryReconciliation(params: {
  summaryKey: string;
  prevSummary: WorkspaceDiffResultShape | null | undefined;
  nextSummary: WorkspaceDiffResultShape;
  selectedKey: string | null;
  cachedDetailKeys: readonly string[];
}): DiffReconcilePlan {
  const {
    summaryKey,
    prevSummary,
    nextSummary,
    selectedKey,
    cachedDetailKeys,
  } = params;

  if (prevSummary && areDiffSummariesEquivalent(prevSummary, nextSummary)) {
    return {
      skipped: true,
      invalidatedDetailKeys: [],
      nextSelectedKey: selectedKey,
      shouldRefetchSelectedDetail: false,
    };
  }

  const prevByKey = new Map<string, ExtendedDiffFileEntry>();
  if (prevSummary) {
    for (const f of prevSummary.files) {
      prevByKey.set(getDiffFileEntryKey(f), f);
    }
  }
  const nextByKey = new Map<string, ExtendedDiffFileEntry>();
  for (const f of nextSummary.files) {
    nextByKey.set(getDiffFileEntryKey(f), f);
  }

  const fingerprintChanged = Boolean(
    prevSummary &&
      ((prevSummary.fingerprint ?? "") !== (nextSummary.fingerprint ?? "") ||
        (prevSummary.baseSha ?? "") !== (nextSummary.baseSha ?? "")),
  );

  const prefix = `${summaryKey}::`;
  const invalidated: string[] = [];
  const invalidatedSet = new Set<string>();

  for (const fullKey of cachedDetailKeys) {
    if (!fullKey.startsWith(prefix)) continue;
    const entryKey = fullKey.slice(prefix.length);
    const nextFile = nextByKey.get(entryKey);
    const prevFile = prevByKey.get(entryKey);
    if (!nextFile) {
      invalidated.push(fullKey);
      invalidatedSet.add(fullKey);
      continue;
    }
    const statsChanged =
      !prevFile ||
      prevFile.path !== nextFile.path ||
      (prevFile.oldPath ?? "") !== (nextFile.oldPath ?? "") ||
      prevFile.status !== nextFile.status ||
      prevFile.added !== nextFile.added ||
      prevFile.removed !== nextFile.removed ||
      prevFile.kind !== nextFile.kind ||
      prevFile.fileIndex !== nextFile.fileIndex ||
      prevFile.sourceSessionId !== nextFile.sourceSessionId ||
      prevFile.sourceTurnSeq !== nextFile.sourceTurnSeq ||
      prevFile.sourceFileIndex !== nextFile.sourceFileIndex;
    if (statsChanged || fingerprintChanged) {
      invalidated.push(fullKey);
      invalidatedSet.add(fullKey);
    }
  }

  let nextSelectedKey: string | null = selectedKey;
  let matchedSelected: ExtendedDiffFileEntry | null = null;
  if (selectedKey) {
    matchedSelected = findDiffFileByKeyOrPath(nextSummary.files, selectedKey);
    if (matchedSelected) {
      nextSelectedKey = getDiffFileEntryKey(matchedSelected);
    } else {
      nextSelectedKey = null;
    }
  }

  const selectedDetailKey = nextSelectedKey
    ? `${summaryKey}::${nextSelectedKey}`
    : null;
  const selectedDetailInvalidated =
    selectedDetailKey !== null &&
    (invalidatedSet.has(selectedDetailKey) ||
      (matchedSelected !== null &&
        (!prevByKey.has(nextSelectedKey!) || fingerprintChanged)));
  const shouldRefetchSelectedDetail = Boolean(
    matchedSelected &&
      !isFileDetailReady(matchedSelected) &&
      selectedDetailInvalidated,
  );

  return {
    skipped: false,
    invalidatedDetailKeys: invalidated,
    nextSelectedKey,
    shouldRefetchSelectedDetail,
  };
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
    fingerprint: raw?.fingerprint,
    fingerprintOnly: raw?.fingerprintOnly,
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
  const entryKey = cardEl.dataset.diffEntryKey;
  const filePath = cardEl.dataset.diffFile;
  if (!filePath && !entryKey) return null;
  const file =
    (entryKey
      ? visibleFiles.find((f) => getDiffFileEntryKey(f) === entryKey)
      : undefined) ??
    (filePath ? visibleFiles.find((f) => f.path === filePath) : undefined);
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

function hydrateDetailFromSummary(
  matched: ExtendedDiffFileEntry,
  summaryEntry: ExtendedDiffFileEntry | null,
): ExtendedDiffFileEntry {
  return {
    ...matched,
    ...(summaryEntry?.oldPath && !matched.oldPath
      ? { oldPath: summaryEntry.oldPath }
      : {}),
    ...(summaryEntry?.fileIndex !== undefined &&
    matched.fileIndex === undefined
      ? { fileIndex: summaryEntry.fileIndex }
      : {}),
    ...(summaryEntry?.entryKey && !matched.entryKey
      ? { entryKey: summaryEntry.entryKey }
      : {}),
    ...(summaryEntry?.sourceSessionId && !matched.sourceSessionId
      ? { sourceSessionId: summaryEntry.sourceSessionId }
      : {}),
    ...(summaryEntry?.sourceLabel && !matched.sourceLabel
      ? { sourceLabel: summaryEntry.sourceLabel }
      : {}),
    ...(summaryEntry?.sourceCwd && !matched.sourceCwd
      ? { sourceCwd: summaryEntry.sourceCwd }
      : {}),
    ...(summaryEntry?.sourceTurnSeq !== undefined &&
    matched.sourceTurnSeq === undefined
      ? { sourceTurnSeq: summaryEntry.sourceTurnSeq }
      : {}),
    ...(summaryEntry?.sourceFileIndex !== undefined &&
    matched.sourceFileIndex === undefined
      ? { sourceFileIndex: summaryEntry.sourceFileIndex }
      : {}),
    ...(summaryEntry?.isolatedCwd !== undefined &&
    matched.isolatedCwd === undefined
      ? { isolatedCwd: summaryEntry.isolatedCwd }
      : {}),
    hunksLoaded: true,
  };
}

export interface DiffHunkCodeStreams {
  readonly newCode: string;
  readonly oldCode: string;
  readonly hasNewLines: boolean;
  readonly hasDelLines: boolean;
  readonly newLineIndexByRow: readonly number[];
  readonly oldLineIndexByRow: readonly number[];
}

/**
 * Splits a diff hunk's stripped source lines into contiguous new-side
 * (`context` + `add`) and old-side (`context` + `del`) code streams so Lezer
 * keeps multi-line strings, template literals, and block comments coherent
 * across both sides of a hunk.
 */
export function buildDiffHunkCodeStreams(
  lines: readonly Pick<DiffLine, "type" | "content">[],
): DiffHunkCodeStreams {
  const newLines: string[] = [];
  const oldLines: string[] = [];
  const newLineIndexByRow: number[] = new Array(lines.length).fill(-1);
  const oldLineIndexByRow: number[] = new Array(lines.length).fill(-1);
  let hasDelLines = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.type !== "del") {
      newLineIndexByRow[i] = newLines.length;
      newLines.push(line.content);
    } else {
      hasDelLines = true;
    }
    if (line.type !== "add") {
      oldLineIndexByRow[i] = oldLines.length;
      oldLines.push(line.content);
    }
  }

  return {
    newCode: newLines.join("\n"),
    oldCode: oldLines.join("\n"),
    hasNewLines: newLines.length > 0,
    hasDelLines,
    newLineIndexByRow,
    oldLineIndexByRow,
  };
}

interface DiffHunkSectionProps {
  readonly file: ExtendedDiffFileEntry;
  readonly hunk: DiffHunk;
  readonly hIdx: number;
  readonly isHunkCollapsed: boolean;
  readonly activeComments: readonly ExtendedInlineDiffComment[];
  readonly composer: CommentComposerState | null;
  readonly draftBody: string;
  readonly flashRowKey: string | null;
  readonly isRowRangeSelected: (
    filePath: string,
    hunkIdx: number,
    lineIdx: number,
  ) => boolean;
  readonly onToggleHunk: (hunkIdx: number, altKey: boolean) => void;
  readonly onRowMouseEnter: (
    filePath: string,
    hunkIdx: number,
    lineIdx: number,
  ) => void;
  readonly onStartGutterDrag: (
    e: ReactMouseEvent<HTMLElement>,
    filePath: string,
    hunkIdx: number,
    lineIdx: number,
    startedOnAddBtn: boolean,
  ) => void;
  readonly onAddBtnKeyboardClick: (
    e: ReactMouseEvent<HTMLButtonElement>,
    file: ExtendedDiffFileEntry,
    hunkIdx: number,
    lineIdx: number,
  ) => void;
  readonly onRemoveComment: (id: string) => void;
  readonly onDraftBodyChange: (next: string) => void;
  readonly onInputKey: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onCancelComposer: () => void;
  readonly onSubmitComment: () => void;
}

function DiffHunkSection({
  file,
  hunk,
  hIdx,
  isHunkCollapsed,
  activeComments,
  composer,
  draftBody,
  flashRowKey,
  isRowRangeSelected,
  onToggleHunk,
  onRowMouseEnter,
  onStartGutterDrag,
  onAddBtnKeyboardClick,
  onRemoveComment,
  onDraftBodyChange,
  onInputKey,
  onCancelComposer,
  onSubmitComment,
}: DiffHunkSectionProps) {
  const streams = useMemo(
    () => buildDiffHunkCodeStreams(hunk.lines),
    [hunk.lines],
  );
  const langTarget = file.path || file.oldPath;
  const highlightNew = !isHunkCollapsed && streams.hasNewLines;
  const highlightOld = !isHunkCollapsed && streams.hasDelLines;
  const { lines: newHighlightedLines } = useHighlightedCodeLines(
    highlightNew ? streams.newCode : "",
    langTarget,
    highlightNew,
  );
  const { lines: oldHighlightedLines } = useHighlightedCodeLines(
    highlightOld ? streams.oldCode : "",
    langTarget,
    highlightOld,
  );

  return (
    <div className={`diff-hunk${isHunkCollapsed ? " collapsed" : ""}`}>
      <button
        type="button"
        className={`diff-hunk-head mono${isHunkCollapsed ? " collapsed" : ""}`}
        onClick={(e) => onToggleHunk(hIdx, e.altKey)}
        aria-expanded={!isHunkCollapsed}
        title={
          isHunkCollapsed
            ? "展开变更块（Alt+点击全部切换）"
            : "折叠变更块（Alt+点击全部切换）"
        }
        data-testid={`diff-hunk-toggle-${hIdx}`}
      >
        <span className="diff-hunk-chevron" aria-hidden="true">
          {isHunkCollapsed ? (
            <ChevronRight size={12} />
          ) : (
            <ChevronDown size={12} />
          )}
        </span>
        <span className="diff-hunk-header-text">{hunk.header}</span>
        {isHunkCollapsed && (
          <span className="diff-hunk-collapsed-cue tnum">
            … {hunk.lines.length} 行
          </span>
        )}
      </button>
      {!isHunkCollapsed &&
        hunk.lines.map((line, lIdx) => {
          const rowKey = `${file.path}:${hIdx}:${lIdx}`;
          const anchorLine = line.newLine ?? line.oldLine ?? 1;
          const lineComments = activeComments.filter(
            (c) =>
              c.filePath === file.path && lineMatchesCommentAnchor(line, c),
          );
          const sig =
            line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
          const rangeSelected = isRowRangeSelected(file.path, hIdx, lIdx);
          const flashing = flashRowKey === rowKey;
          const tokenLine =
            line.type === "del"
              ? oldHighlightedLines[streams.oldLineIndexByRow[lIdx] ?? -1]
              : newHighlightedLines[streams.newLineIndexByRow[lIdx] ?? -1];

          return (
            <div key={rowKey} className="diff-line-group">
              <div
                className={`diff-line mono ${line.type}${rangeSelected ? " range-selected" : ""}${flashing ? " diff-line-flash" : ""}`}
                data-diff-file={file.path}
                data-hunk-idx={hIdx}
                data-line-idx={lIdx}
                onMouseEnter={() => onRowMouseEnter(file.path, hIdx, lIdx)}
              >
                <button
                  type="button"
                  className="diff-line-add-btn"
                  aria-label={`在第 ${anchorLine} 行添加批注`}
                  title="点击或拖拽添加行内批注"
                  onMouseDown={(e) =>
                    onStartGutterDrag(e, file.path, hIdx, lIdx, true)
                  }
                  onClick={(e) => onAddBtnKeyboardClick(e, file, hIdx, lIdx)}
                >
                  <Plus size={12} />
                </button>
                <span
                  className="diff-ln tnum"
                  title="拖拽行号范围添加批注"
                  onMouseDown={(e) =>
                    onStartGutterDrag(e, file.path, hIdx, lIdx, false)
                  }
                >
                  {line.oldLine ?? ""}
                </span>
                <span
                  className="diff-ln tnum"
                  title="拖拽行号范围添加批注"
                  onMouseDown={(e) =>
                    onStartGutterDrag(e, file.path, hIdx, lIdx, false)
                  }
                >
                  {line.newLine ?? ""}
                </span>
                <span className="diff-sig">{sig}</span>
                <span className="diff-code">
                  {renderHighlightedLineTokens(tokenLine, line.content)}
                </span>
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
                    onChange={(e) => onDraftBodyChange(e.target.value)}
                    onKeyDown={onInputKey}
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
                      onClick={onCancelComposer}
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
                      onClick={onSubmitComment}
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
  );
}

export function DiffView({
  hostId,
  nodeId,
  workspaceId,
  sessionId,
  cwd,
  isDraftSession = false,
  wide = false,
  active = true,
  drawerToggleNonce = 0,
  diffRevision,
  gitStatusFingerprint,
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
  onCreateSessionWithComments,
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
    hostId,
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
  const [listWidth, setListWidth] = useState<number>(() => loadDiffListWidth());
  const [listCollapsed, setListCollapsed] = useState<boolean>(() =>
    loadDiffListCollapsed(),
  );
  const [collapsedHunks, setCollapsedHunks] = useState<Set<number>>(
    () => new Set(),
  );
  const [dragging, setDragging] = useState(false);

  const listWidthRef = useRef(listWidth);
  listWidthRef.current = listWidth;
  const lastDrawerToggleNonceRef = useRef(drawerToggleNonce);

  const [composer, setComposer] = useState<CommentComposerState | null>(null);
  const [draftBody, setDraftBody] = useState("");
  const [copiedComments, setCopiedComments] = useState(false);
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
  const copiedCommentsTimerRef = useRef<number | null>(null);
  const pendingBracketRef = useRef<{
    key: "[" | "]";
    timer: number;
  } | null>(null);
  const handledFocusKeyRef = useRef<string | null>(null);
  const selectedPathRef = useRef<string | null>(selectedPath);
  const manualRefreshSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const debounceTimerRef = useRef<number | null>(null);
  const summaryFetchInFlightRef = useRef(false);
  const revalidationInFlightKeyRef = useRef<string | null>(null);
  const pendingSilentRevalidateKeyRef = useRef<string | null>(null);
  const fingerprintProbeInFlightRef = useRef(false);
  const prevActiveRef = useRef(active);
  const prevEffectiveModeRef = useRef<WorkspaceDiffScope>(effectiveMode);

  const [docVisible, setDocVisible] = useState<boolean>(() =>
    typeof document !== "undefined"
      ? document.visibilityState === "visible"
      : true,
  );
  const [windowFocused, setWindowFocused] = useState<boolean>(() =>
    typeof document !== "undefined" && typeof document.hasFocus === "function"
      ? document.hasFocus()
      : true,
  );

  composerRef.current = composer;
  selectedPathRef.current = selectedPath;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (copiedCommentsTimerRef.current !== null) {
        window.clearTimeout(copiedCommentsTimerRef.current);
        copiedCommentsTimerRef.current = null;
      }
    };
  }, []);

  const clearPendingBracket = useCallback(() => {
    if (pendingBracketRef.current !== null) {
      window.clearTimeout(pendingBracketRef.current.timer);
      pendingBracketRef.current = null;
    }
  }, []);

  useEffect(() => clearPendingBracket, [clearPendingBracket]);

  const normalizedCwd = normalizeWorkspacePath(effectiveCwd);
  const workingTreeSummaryKey = buildWorkingTreeSummaryKey({
    nodeId: effectiveNodeId,
    cwd: normalizedCwd || effectiveCwd,
    sessionId: effectiveSessionId,
  });
  const turnSessionScopeKey = `${effectiveNodeId}::${effectiveSessionId}`;
  const prevWorkingTreeScopeRef = useRef<string>(workingTreeSummaryKey);
  const prevTurnSessionScopeRef = useRef<string>(turnSessionScopeKey);
  const prevTurnScopeEffectiveModeRef =
    useRef<WorkspaceDiffScope>(effectiveMode);

  // Reset working-tree state ONLY when (effectiveNodeId, normalizedCwd) changes so
  // switching sessions inside the same worktree preserves selectedPath and detailState.
  useEffect(() => {
    if (prevWorkingTreeScopeRef.current === workingTreeSummaryKey) return;
    prevWorkingTreeScopeRef.current = workingTreeSummaryKey;
    prevTurnSessionScopeRef.current = turnSessionScopeKey;
    prevTurnScopeEffectiveModeRef.current =
      focusedTurnSeq != null && allowTurnMode ? "turn" : "working-tree";
    clearPendingBracket();
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setPopover(null);
    setComposer(null);
    setDraftBody("");
    gutterDragRef.current = null;
    setGutterDrag(null);
    setFlashRowKey(null);
    setFileFilter("");
    setDragging(false);
    dragStartRef.current = null;
    setCollapsedHunks(new Set());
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
    workingTreeSummaryKey,
    turnSessionScopeKey,
    focusedFilePath,
    focusedTurnSeq,
    allowTurnMode,
    clearPendingBracket,
  ]);

  // Keep mode === "turn" strictly bound to (effectiveSessionId, effectiveTurnSeq):
  // when switching sessions inside the same worktree, reset turn-mode state without
  // wiping working-tree selection or detail state.
  useEffect(() => {
    const prevEffectiveMode = prevTurnScopeEffectiveModeRef.current;
    prevTurnScopeEffectiveModeRef.current = effectiveMode;
    if (prevTurnSessionScopeRef.current === turnSessionScopeKey) return;
    prevTurnSessionScopeRef.current = turnSessionScopeKey;
    if (prevEffectiveMode !== "turn" && effectiveMode !== "turn") {
      if (focusedTurnSeq == null) {
        setSelectedTurnSeq(null);
      }
      return;
    }
    clearPendingBracket();
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setPopover(null);
    setComposer(null);
    setDraftBody("");
    gutterDragRef.current = null;
    setGutterDrag(null);
    setFlashRowKey(null);
    setCollapsedHunks(new Set());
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
    turnSessionScopeKey,
    effectiveMode,
    focusedFilePath,
    focusedTurnSeq,
    allowTurnMode,
    clearPendingBracket,
  ]);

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

  const currentTurnEntry = useMemo(
    () =>
      effectiveMode === "turn" && effectiveTurnSeq != null
        ? (turns.find((t) => t.seq === effectiveTurnSeq) ?? null)
        : null,
    [effectiveMode, effectiveTurnSeq, turns],
  );
  const currentTurnSubagentTurns = currentTurnEntry?.subagentTurns;
  const currentTurnRevision = currentTurnEntry?.revision;

  const summaryKey = buildDiffSummaryKey({
    mode: effectiveMode,
    nodeId: effectiveNodeId,
    cwd: normalizedCwd || effectiveCwd,
    sessionId: effectiveSessionId,
    turnSeq: effectiveTurnSeq,
  });

  // Instant 0ms cache lookup for summary
  const result = useMemo<WorkspaceDiffResultShape | null>(() => {
    if (summaryState?.key === summaryKey) return summaryState.result;
    return lruGet(summaryCache, summaryKey) ?? null;
  }, [summaryState, summaryKey]);

  const files = result?.files ?? [];
  const summaryFilesRef = useRef<readonly ExtendedDiffFileEntry[]>(files);
  summaryFilesRef.current = files;
  const resultRef = useRef<WorkspaceDiffResultShape | null>(result);
  resultRef.current = result;

  const selectedSummaryFile = useMemo(
    () => findDiffFileByKeyOrPath(files, selectedPath),
    [files, selectedPath],
  );

  const resolvedSelectedKey = selectedSummaryFile
    ? getDiffFileEntryKey(selectedSummaryFile)
    : selectedPath;
  const detailKey = resolvedSelectedKey
    ? `${summaryKey}::${resolvedSelectedKey}`
    : null;

  const pendingFocusedTurnSwitch =
    allowTurnMode &&
    focusedTurnSeq != null &&
    focusedFilePath != null &&
    (selectedPath === focusedFilePath ||
      selectedSummaryFile?.path === focusedFilePath) &&
    (effectiveMode !== "turn" || effectiveTurnSeq !== focusedTurnSeq);

  // Instant 0ms cache lookup for selected file detail
  const activeFileDetail = useMemo<ExtendedDiffFileEntry | null>(() => {
    if (!detailKey) return null;
    if (detailState?.key === detailKey) return detailState.file;
    return lruGet(fileDetailCache, detailKey) ?? null;
  }, [detailState, detailKey]);

  const activeFileRef = useRef<ExtendedDiffFileEntry | null>(activeFileDetail);
  activeFileRef.current = activeFileDetail;

  const queryContextRef = useRef({
    bridge,
    active,
    missingContext,
    isDraft,
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveSessionId,
    effectiveCwd,
    effectiveMode,
    effectiveTurnSeq,
    summaryKey,
    subagentTurns: currentTurnSubagentTurns,
  });
  queryContextRef.current = {
    bridge,
    active,
    missingContext,
    isDraft,
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveSessionId,
    effectiveCwd,
    effectiveMode,
    effectiveTurnSeq,
    summaryKey,
    subagentTurns: currentTurnSubagentTurns,
  };

  const runSilentRevalidation = useCallback((expectedSummaryKey?: string) => {
    const ctx = queryContextRef.current;
    if (!mountedRef.current || !ctx.active || ctx.missingContext) return;
    if ((ctx.isDraft || !ctx.effectiveSessionId) && ctx.effectiveMode === "turn") {
      return;
    }
    const targetSummaryKey = ctx.summaryKey;
    if (expectedSummaryKey && expectedSummaryKey !== targetSummaryKey) return;

    if (
      summaryFetchInFlightRef.current ||
      revalidationInFlightKeyRef.current === targetSummaryKey
    ) {
      pendingSilentRevalidateKeyRef.current = targetSummaryKey;
      return;
    }

    revalidationInFlightKeyRef.current = targetSummaryKey;
    staleWorkingTreeKeys.delete(targetSummaryKey);
    staleTurnKeys.delete(targetSummaryKey);
    const capturedManualSeq = manualRefreshSeqRef.current;
    const capturedSubagentTurns = ctx.subagentTurns;

    void fetchWorkspaceDiff(
      ctx.bridge,
      ctx.effectiveNodeId,
      ctx.effectiveWorkspaceId,
      buildDiffQueryOpts({
        hostId: ctx.effectiveNodeId,
        sessionId: ctx.effectiveSessionId || undefined,
        cwd: ctx.effectiveCwd,
        mode: ctx.effectiveMode,
        turnSeq: ctx.effectiveTurnSeq,
        summaryOnly: true,
        subagentTurns: capturedSubagentTurns,
      }),
    )
      .then((res) => {
        if (
          !mountedRef.current ||
          queryContextRef.current.summaryKey !== targetSummaryKey ||
          manualRefreshSeqRef.current !== capturedManualSeq
        ) {
          return;
        }

        const prevSummary =
          summaryCache.get(targetSummaryKey) ?? resultRef.current;
        const plan = planDiffSummaryReconciliation({
          summaryKey: targetSummaryKey,
          prevSummary,
          nextSummary: res,
          selectedKey: selectedPathRef.current,
          cachedDetailKeys: Array.from(fileDetailCache.keys()),
        });

        if (plan.skipped) {
          if (!summaryCache.has(targetSummaryKey)) {
            lruSet(
              summaryCache,
              targetSummaryKey,
              res,
              MAX_SUMMARY_CACHE_ENTRIES,
            );
          }
          return;
        }

        for (const staleKey of plan.invalidatedDetailKeys) {
          fileDetailCache.delete(staleKey);
        }

        lruSet(summaryCache, targetSummaryKey, res, MAX_SUMMARY_CACHE_ENTRIES);

        for (const file of res.files) {
          if (isFileDetailReady(file)) {
            const entryKey = getDiffFileEntryKey(file);
            const hydrated: ExtendedDiffFileEntry = {
              ...file,
              hunksLoaded: true,
            };
            const fullKey = `${targetSummaryKey}::${entryKey}`;
            lruSet(
              fileDetailCache,
              fullKey,
              hydrated,
              MAX_FILE_DETAIL_CACHE_ENTRIES,
            );
            if (plan.nextSelectedKey === entryKey) {
              setDetailState({ key: fullKey, file: hydrated });
              setFileDetailError(null);
            }
          }
        }

        setSummaryState({ key: targetSummaryKey, result: res });
        setSummaryError(null);

        if (plan.nextSelectedKey !== selectedPathRef.current) {
          setSelectedPath(plan.nextSelectedKey);
        }

        if (plan.shouldRefetchSelectedDetail && plan.nextSelectedKey) {
          const matchedEntry = findDiffFileByKeyOrPath(
            res.files,
            plan.nextSelectedKey,
          );
          if (matchedEntry) {
            const targetEntryKey = getDiffFileEntryKey(matchedEntry);
            const targetDetailKey = `${targetSummaryKey}::${targetEntryKey}`;
            void fetchWorkspaceDiff(
              ctx.bridge,
              ctx.effectiveNodeId,
              ctx.effectiveWorkspaceId,
              buildDiffQueryOpts({
                hostId: ctx.effectiveNodeId,
                sessionId: ctx.effectiveSessionId || undefined,
                cwd: ctx.effectiveCwd,
                mode: ctx.effectiveMode,
                turnSeq: ctx.effectiveTurnSeq,
                path: matchedEntry.path,
                oldPath: matchedEntry.oldPath,
                fileIndex: matchedEntry.fileIndex,
                subagentTurns: capturedSubagentTurns,
                sourceSessionId: matchedEntry.sourceSessionId,
                sourceTurnSeq: matchedEntry.sourceTurnSeq,
                sourceFileIndex: matchedEntry.sourceFileIndex,
              }),
            )
              .then((detailRes) => {
                if (
                  !mountedRef.current ||
                  queryContextRef.current.summaryKey !== targetSummaryKey ||
                  manualRefreshSeqRef.current !== capturedManualSeq
                ) {
                  return;
                }
                const currentSel = selectedPathRef.current;
                if (
                  currentSel !== targetEntryKey &&
                  currentSel !== matchedEntry.path
                ) {
                  return;
                }
                const detailMatched =
                  findDiffFileByKeyOrPath(detailRes.files, targetEntryKey) ??
                  detailRes.files.find((f) => f.path === matchedEntry.path) ??
                  detailRes.files[0] ??
                  null;
                if (detailMatched) {
                  const hydrated = hydrateDetailFromSummary(
                    detailMatched,
                    matchedEntry,
                  );
                  lruSet(
                    fileDetailCache,
                    targetDetailKey,
                    hydrated,
                    MAX_FILE_DETAIL_CACHE_ENTRIES,
                  );
                  setDetailState({ key: targetDetailKey, file: hydrated });
                  setFileDetailError(null);
                }
              })
              .catch(() => {
                // Keep existing visible detail on transient background failure
              });
          }
        }
      })
      .catch(() => {
        // Keep currently rendered summary intact on transient background error
      })
      .finally(() => {
        if (revalidationInFlightKeyRef.current === targetSummaryKey) {
          revalidationInFlightKeyRef.current = null;
        }
        const pendingKey = pendingSilentRevalidateKeyRef.current;
        if (
          pendingKey &&
          pendingKey === queryContextRef.current.summaryKey &&
          mountedRef.current &&
          queryContextRef.current.active
        ) {
          pendingSilentRevalidateKeyRef.current = null;
          if (debounceTimerRef.current !== null) {
            window.clearTimeout(debounceTimerRef.current);
          }
          debounceTimerRef.current = window.setTimeout(() => {
            debounceTimerRef.current = null;
            if (mountedRef.current) {
              runSilentRevalidation(pendingKey);
            }
          }, DIFF_AUTO_REFRESH_DEBOUNCE_MS);
        }
      });
  }, []);

  const scheduleSilentRevalidation = useCallback(
    (expectedSummaryKey: string) => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        runSilentRevalidation(expectedSummaryKey);
      }, DIFF_AUTO_REFRESH_DEBOUNCE_MS);
    },
    [runSilentRevalidation],
  );

  // Event-driven working-tree auto-refresh (diffRevision, gitStatusFingerprint, latestTurnSeq)
  useEffect(() => {
    if (missingContext) return;
    const action = recordWorkingTreeSignal(defaultDiffCacheStore, {
      workingTreeSummaryKey,
      active,
      effectiveMode,
      diffRevision,
      gitStatusFingerprint,
      latestTurnSeq,
    });
    if (action === "schedule-revalidate") {
      scheduleSilentRevalidation(workingTreeSummaryKey);
    }
  }, [
    missingContext,
    workingTreeSummaryKey,
    active,
    effectiveMode,
    diffRevision,
    gitStatusFingerprint,
    latestTurnSeq,
    scheduleSilentRevalidation,
  ]);

  // Turn mode revision watching (e.g. async DSH subagent completes and attaches changes)
  useEffect(() => {
    if (missingContext || effectiveMode !== "turn" || effectiveTurnSeq == null) {
      return;
    }
    const action = checkTurnRevisionInvalidation(defaultDiffCacheStore, {
      turnSummaryKey: summaryKey,
      revision: currentTurnRevision,
      active,
    });
    if (action === "revalidate-now") {
      runSilentRevalidation(summaryKey);
    }
  }, [
    missingContext,
    effectiveMode,
    effectiveTurnSeq,
    summaryKey,
    currentTurnRevision,
    active,
    runSilentRevalidation,
  ]);

  // Cancel pending debounced revalidation when hidden or mode/scope changes
  useEffect(() => {
    if (!active && debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, [active, summaryKey]);

  // Trigger silent revalidation when becoming visible (active false -> true) or returning to working-tree
  useEffect(() => {
    const becameActive = !prevActiveRef.current && active;
    const switchedToWorkingTree =
      prevEffectiveModeRef.current !== "working-tree" &&
      effectiveMode === "working-tree";
    prevActiveRef.current = active;
    prevEffectiveModeRef.current = effectiveMode;

    if (!active || missingContext) return;
    if (
      (becameActive || switchedToWorkingTree) &&
      shouldRevalidateOnActivate(defaultDiffCacheStore, {
        summaryKey,
        effectiveMode,
      })
    ) {
      runSilentRevalidation(summaryKey);
    }
  }, [
    active,
    effectiveMode,
    missingContext,
    summaryKey,
    runSilentRevalidation,
  ]);

  // Track window focus & document visibility; silently revalidate on return when active
  useEffect(() => {
    const onFocus = () => {
      setWindowFocused(true);
      const ctx = queryContextRef.current;
      if (
        ctx.active &&
        !ctx.missingContext &&
        ctx.effectiveMode === "working-tree" &&
        shouldRevalidateOnActivate(defaultDiffCacheStore, {
          summaryKey: ctx.summaryKey,
          effectiveMode: ctx.effectiveMode,
        })
      ) {
        runSilentRevalidation(ctx.summaryKey);
      }
    };
    const onBlur = () => {
      setWindowFocused(false);
    };
    const onVisibilityChange = () => {
      const visible = document.visibilityState === "visible";
      setDocVisible(visible);
      if (!visible) return;
      const ctx = queryContextRef.current;
      if (
        ctx.active &&
        !ctx.missingContext &&
        ctx.effectiveMode === "working-tree" &&
        shouldRevalidateOnActivate(defaultDiffCacheStore, {
          summaryKey: ctx.summaryKey,
          effectiveMode: ctx.effectiveMode,
        })
      ) {
        runSilentRevalidation(ctx.summaryKey);
      }
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [runSilentRevalidation]);

  // Lightweight periodic fingerprint polling ONLY while visible, active, focused, and in working-tree mode
  useEffect(() => {
    if (
      !active ||
      effectiveMode !== "working-tree" ||
      missingContext ||
      !docVisible ||
      !windowFocused
    ) {
      return;
    }

    const timer = window.setInterval(() => {
      const ctx = queryContextRef.current;
      if (
        !mountedRef.current ||
        !ctx.active ||
        ctx.effectiveMode !== "working-tree" ||
        ctx.missingContext
      ) {
        return;
      }
      if (
        summaryFetchInFlightRef.current ||
        revalidationInFlightKeyRef.current !== null ||
        fingerprintProbeInFlightRef.current
      ) {
        return;
      }

      const probeSummaryKey = ctx.summaryKey;
      fingerprintProbeInFlightRef.current = true;

      void fetchWorkspaceDiff(
        ctx.bridge,
        ctx.effectiveNodeId,
        ctx.effectiveWorkspaceId,
        buildDiffQueryOpts({
          hostId: ctx.effectiveNodeId,
          sessionId: ctx.effectiveSessionId || undefined,
          cwd: ctx.effectiveCwd,
          mode: "working-tree",
          fingerprintOnly: true,
        }),
      )
        .then((probe) => {
          if (
            !mountedRef.current ||
            queryContextRef.current.summaryKey !== probeSummaryKey ||
            !queryContextRef.current.active
          ) {
            return;
          }
          const cached =
            summaryCache.get(probeSummaryKey) ?? resultRef.current;
          if (shouldRevalidateAfterFingerprintProbe(cached, probe)) {
            runSilentRevalidation(probeSummaryKey);
          }
        })
        .catch(() => {
          // Ignore transient fingerprint probe failures
        })
        .finally(() => {
          fingerprintProbeInFlightRef.current = false;
        });
    }, DIFF_FINGERPRINT_POLL_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    active,
    effectiveMode,
    missingContext,
    docVisible,
    windowFocused,
    summaryKey,
    runSilentRevalidation,
  ]);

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

    // Do not start network summary fetches while DiffView is hidden
    if (!active) {
      return;
    }

    let alive = true;
    const capturedRefreshSeq = manualRefreshSeqRef.current;
    summaryFetchInFlightRef.current = true;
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
        subagentTurns: currentTurnSubagentTurns,
      }),
    )
      .then((res) => {
        if (!alive) return;
        staleWorkingTreeKeys.delete(summaryKey);
        staleTurnKeys.delete(summaryKey);
        lruSet(summaryCache, summaryKey, res, MAX_SUMMARY_CACHE_ENTRIES);
        for (const file of res.files) {
          if (isFileDetailReady(file)) {
            const entryKey = getDiffFileEntryKey(file);
            const hydrated: ExtendedDiffFileEntry = {
              ...file,
              hunksLoaded: true,
            };
            const fullKey = `${summaryKey}::${entryKey}`;
            lruSet(
              fileDetailCache,
              fullKey,
              hydrated,
              MAX_FILE_DETAIL_CACHE_ENTRIES,
            );
            if (
              selectedPathRef.current === entryKey ||
              selectedPathRef.current === file.path
            ) {
              setDetailState({
                key: fullKey,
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
          !findDiffFileByKeyOrPath(res.files, selectedPathRef.current)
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
      })
      .finally(() => {
        summaryFetchInFlightRef.current = false;
        const pendingKey = pendingSilentRevalidateKeyRef.current;
        if (
          pendingKey &&
          pendingKey === queryContextRef.current.summaryKey &&
          mountedRef.current &&
          queryContextRef.current.active
        ) {
          pendingSilentRevalidateKeyRef.current = null;
          scheduleSilentRevalidation(pendingKey);
        }
      });

    return () => {
      alive = false;
      summaryFetchInFlightRef.current = false;
    };
  }, [
    active,
    bridge,
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveSessionId,
    effectiveCwd,
    isDraft,
    effectiveMode,
    effectiveTurnSeq,
    currentTurnSubagentTurns,
    summaryKey,
    missingContext,
    refreshTick,
    scheduleSilentRevalidation,
  ]);

  // On-demand single-file detail fetch (with instant cache hydration)
  useEffect(() => {
    if (
      missingContext ||
      !resolvedSelectedKey ||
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

    if (!active) {
      return;
    }

    const freshSummary = summaryCache.get(summaryKey);
    const summaryEntry = findDiffFileByKeyOrPath(
      freshSummary?.files ?? summaryFilesRef.current,
      resolvedSelectedKey,
    );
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

    const targetPath = summaryEntry?.path ?? resolvedSelectedKey;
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
        path: targetPath,
        oldPath: summaryEntry?.oldPath,
        fileIndex: summaryEntry?.fileIndex,
        subagentTurns: currentTurnSubagentTurns,
        sourceSessionId: summaryEntry?.sourceSessionId,
        sourceTurnSeq: summaryEntry?.sourceTurnSeq,
        sourceFileIndex: summaryEntry?.sourceFileIndex,
      }),
    )
      .then((res) => {
        if (!alive) return;
        const matched =
          findDiffFileByKeyOrPath(res.files, resolvedSelectedKey) ??
          res.files.find((f) => f.path === targetPath) ??
          res.files[0] ??
          null;
        if (matched) {
          const hydrated = hydrateDetailFromSummary(matched, summaryEntry);
          lruSet(
            fileDetailCache,
            detailKey,
            hydrated,
            MAX_FILE_DETAIL_CACHE_ENTRIES,
          );
          setDetailState({ key: detailKey, file: hydrated });
        } else {
          const latestSummaryEntry = findDiffFileByKeyOrPath(
            summaryFilesRef.current,
            resolvedSelectedKey,
          );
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
    active,
    bridge,
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveSessionId,
    effectiveCwd,
    isDraft,
    effectiveMode,
    effectiveTurnSeq,
    currentTurnSubagentTurns,
    summaryKey,
    resolvedSelectedKey,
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
    setCollapsedHunks(new Set());
    if (
      scrollRef.current &&
      focusedFilePath !== selectedPath &&
      focusedFilePath !== selectedSummaryFile?.path
    ) {
      scrollRef.current.scrollTop = 0;
    }
  }, [detailKey, focusedFilePath, selectedPath, selectedSummaryFile?.path]);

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
        (f.oldPath ? f.oldPath.toLowerCase().includes(q) : false) ||
        (f.sourceLabel ? f.sourceLabel.toLowerCase().includes(q) : false),
    );
  }, [files, fileFilter]);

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
      !activeFileDetail ||
      (activeFileDetail.path !== focusedFilePath &&
        getDiffFileEntryKey(activeFileDetail) !== focusedFilePath)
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
    if (
      !cardEl ||
      (cardEl.dataset.diffFile !== focusedFilePath &&
        cardEl.dataset.diffEntryKey !== focusedFilePath)
    ) {
      return;
    }

    if (focusedLine != null) {
      const matchPos = findMatchingRowForLine(activeFileDetail, focusedLine);
      if (matchPos && collapsedHunks.has(matchPos.hunkIdx)) {
        setCollapsedHunks((prev) => {
          if (!prev.has(matchPos.hunkIdx)) return prev;
          const next = new Set(prev);
          next.delete(matchPos.hunkIdx);
          return next;
        });
        return;
      }
    }

    handledFocusKeyRef.current = focusKey;

    // Keep the focused file visible in the file list
    const listEl = listRef.current;
    if (listEl) {
      const listButtons = listEl.querySelectorAll<HTMLButtonElement>(
        "button[data-diff-list-path]",
      );
      for (const btn of listButtons) {
        if (
          btn.dataset.diffListKey === focusedFilePath ||
          btn.dataset.diffListPath === focusedFilePath
        ) {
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
    collapsedHunks,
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
        listWidthRef.current = next;
        setListWidth(next);
      } else {
        persistedListHeight = next;
        setListHeight(next);
      }
    };
    const onUp = () => {
      if (dragStartRef.current?.wide) {
        saveDiffListWidth(listWidthRef.current);
      }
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
      listWidthRef.current = DEFAULT_LIST_W;
      setListWidth(DEFAULT_LIST_W);
      saveDiffListWidth(DEFAULT_LIST_W);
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
      listWidthRef.current = next;
      setListWidth(next);
      saveDiffListWidth(next);
    } else {
      persistedListHeight = next;
      setListHeight(next);
    }
  };

  const handleToggleList = useCallback(() => {
    setDragging(false);
    dragStartRef.current = null;
    setListCollapsed((prev) => {
      const next = !prev;
      saveDiffListCollapsed(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (drawerToggleNonce === lastDrawerToggleNonceRef.current) return;
    lastDrawerToggleNonceRef.current = drawerToggleNonce;
    if (drawerToggleNonce > 0 && active && selectedPathRef.current !== null) {
      handleToggleList();
    }
  }, [drawerToggleNonce, active, handleToggleList]);

  const handleToggleAllHunks = useCallback(() => {
    const file = activeFileRef.current;
    if (!file || file.hunks.length === 0) return;
    setCollapsedHunks((prev) => {
      const allCollapsed = file.hunks.every((_, idx) => prev.has(idx));
      if (allCollapsed) return new Set();
      return new Set(file.hunks.map((_, idx) => idx));
    });
  }, []);

  const handleToggleHunk = useCallback(
    (hunkIdx: number, altKey: boolean) => {
      if (altKey) {
        handleToggleAllHunks();
        return;
      }
      setCollapsedHunks((prev) => {
        const next = new Set(prev);
        if (next.has(hunkIdx)) {
          next.delete(hunkIdx);
        } else {
          next.add(hunkIdx);
        }
        return next;
      });
    },
    [handleToggleAllHunks],
  );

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
          if (
            btn.dataset.diffListKey === prevPath ||
            btn.dataset.diffListPath === prevPath
          ) {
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

  const handleCopyComments = () => {
    const markdown = formatInlineDiffCommentsMarkdown(activeComments);
    if (!markdown) return;
    void writeClipboardText(markdown);
    setCopiedComments(true);
    if (copiedCommentsTimerRef.current !== null) {
      window.clearTimeout(copiedCommentsTimerRef.current);
    }
    copiedCommentsTimerRef.current = window.setTimeout(() => {
      copiedCommentsTimerRef.current = null;
      setCopiedComments(false);
    }, 1600);
  };

  const handleCreateSessionWithComments = () => {
    if (!onCreateSessionWithComments || activeComments.length === 0) return;
    const markdown = formatInlineDiffCommentsMarkdown(activeComments);
    setPopover(null);
    gutterDragRef.current = null;
    setGutterDrag(null);
    onCreateSessionWithComments(activeComments, markdown);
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
    (targetKey: string, opts?: { focusButton?: boolean }) => {
      setSelectedPath(targetKey);
      window.requestAnimationFrame(() => {
        const listEl = listRef.current;
        if (listEl && listEl.isConnected) {
          const buttons = listEl.querySelectorAll<HTMLButtonElement>(
            "button[data-diff-list-path]",
          );
          for (const btn of buttons) {
            if (
              btn.dataset.diffListKey === targetKey ||
              btn.dataset.diffListPath === targetKey
            ) {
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
          resolvedSelectedKey,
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

    if (e.key === "[" && !e.shiftKey && selectedPath !== null) {
      e.preventDefault();
      e.stopPropagation();
      clearPendingBracket();
      handleToggleList();
      return;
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
        resolvedSelectedKey,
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
      setSelectedPath(null);
      setFileFilter("");
    }
    setMode("turn");
    if (targetSeq != null) {
      setSelectedTurnSeq(targetSeq);
    }
  };

  const handleManualRefresh = () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    pendingSilentRevalidateKeyRef.current = null;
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
    const fileEntryKey = getDiffFileEntryKey(file);
    return (
      <article
        className="diff-file-card"
        data-diff-file={file.path}
        data-diff-entry-key={fileEntryKey}
      >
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
            <DiffHunkSection
              key={`${file.path}-h${hIdx}`}
              file={file}
              hunk={hunk}
              hIdx={hIdx}
              isHunkCollapsed={collapsedHunks.has(hIdx)}
              activeComments={activeComments}
              composer={composer}
              draftBody={draftBody}
              flashRowKey={flashRowKey}
              isRowRangeSelected={isRowRangeSelected}
              onToggleHunk={handleToggleHunk}
              onRowMouseEnter={handleRowMouseEnter}
              onStartGutterDrag={startGutterDrag}
              onAddBtnKeyboardClick={handleAddBtnKeyboardClick}
              onRemoveComment={onRemoveComment}
              onDraftBodyChange={setDraftBody}
              onInputKey={handleInputKey}
              onCancelComposer={() => {
                setComposer(null);
                setDraftBody("");
                viewerRef.current?.focus({ preventScroll: true });
              }}
              onSubmitComment={submitComment}
            />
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
    const headerSourceBadge = headerFile
      ? getDiffFileSourceBadge(headerFile)
      : null;
    const selectedFileCommentCount = headerFile
      ? activeComments.filter((c) => c.filePath === headerFile.path).length
      : selectedPath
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
                const entryKey = getDiffFileEntryKey(file);
                const commentCount = activeComments.filter(
                  (c) => c.filePath === file.path,
                ).length;
                const isSelected = resolvedSelectedKey === entryKey;
                const displayPath = formatDisplayPath(file);
                const sourceBadge = getDiffFileSourceBadge(file);
                const buttonTitle = sourceBadge
                  ? `${displayPath} (${sourceBadge.title})`
                  : displayPath;
                return (
                  <button
                    key={entryKey}
                    type="button"
                    role="listitem"
                    className={`diff-file-btn mono ${isSelected ? "active" : ""}`}
                    data-diff-list-key={entryKey}
                    data-diff-list-path={file.path}
                    onClick={() => setSelectedPath(entryKey)}
                    title={buttonTitle}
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
                      {sourceBadge && (
                        <span
                          className={`diff-source-badge ${sourceBadge.kind}`}
                          title={sourceBadge.title}
                          data-testid="diff-file-source-badge"
                        >
                          {sourceBadge.text}
                        </span>
                      )}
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
                    title={listCollapsed ? "展开文件列表 ([)" : "收起文件列表 ([)"}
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
                  {headerSourceBadge && (
                    <span
                      className={`diff-source-badge ${headerSourceBadge.kind}`}
                      title={headerSourceBadge.title}
                      data-testid="diff-viewer-source-badge"
                    >
                      {headerSourceBadge.text}
                    </span>
                  )}
                </div>
                <div className="diff-viewer-head-actions">
                  {activeFileDetail &&
                    activeFileDetail.kind !== "binary" &&
                    activeFileDetail.kind !== "oversized" &&
                    activeFileDetail.hunks.length > 0 && (() => {
                      const allHunksCollapsed = activeFileDetail.hunks.every(
                        (_, idx) => collapsedHunks.has(idx),
                      );
                      return (
                        <button
                          type="button"
                          className="inspector-quiet-btn"
                          onClick={handleToggleAllHunks}
                          title={
                            allHunksCollapsed
                              ? "展开全部变更块（Alt+点击任意块头也可切换）"
                              : "折叠全部变更块（Alt+点击任意块头也可切换）"
                          }
                          aria-label={allHunksCollapsed ? "全部展开" : "全部折叠"}
                          data-testid="diff-hunks-fold-all"
                        >
                          {allHunksCollapsed ? (
                            <ChevronsUpDown size={12} aria-hidden="true" />
                          ) : (
                            <ChevronsDownUp size={12} aria-hidden="true" />
                          )}
                          <span>{allHunksCollapsed ? "全部展开" : "全部折叠"}</span>
                        </button>
                      );
                    })()}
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
                <MetisSelect
                  size="xs"
                  variant="inline"
                  className="diff-turn-select mono"
                  ariaLabel="选择回合"
                  value={effectiveTurnSeq !== null ? String(effectiveTurnSeq) : ""}
                  options={turns.map((t) => ({
                    value: String(t.seq),
                    label: `回合 #${t.turn}`,
                  }))}
                  matchTriggerWidth={false}
                  minMenuWidth={112}
                  onChange={(nextVal) => {
                    const nextSeq = Number.parseInt(nextVal, 10);
                    if (Number.isInteger(nextSeq)) switchToTurnMode(nextSeq);
                  }}
                  testId="diff-turn-select"
                />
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

          {activeComments.length > 0 && hasSessionTarget && (
            <button
              type="button"
              className="btn-primary diff-batch-send-btn"
              onClick={handleSendComments}
              data-testid="diff-batch-send"
            >
              <Send size={12} />
              <span className="tnum">发送至对话 ({activeComments.length})</span>
            </button>
          )}

          {activeComments.length > 0 && !hasSessionTarget && (
            <>
              <button
                type="button"
                className="btn-secondary diff-batch-copy-btn"
                onClick={handleCopyComments}
                data-testid="diff-batch-copy"
              >
                <Copy size={12} />
                <span className="tnum">
                  {copiedComments
                    ? "已复制评审意见"
                    : `复制评审意见 (${activeComments.length})`}
                </span>
              </button>
              {onCreateSessionWithComments && (
                <button
                  type="button"
                  className="btn-primary diff-batch-send-btn"
                  onClick={handleCreateSessionWithComments}
                  data-testid="diff-batch-new-session"
                >
                  <MessageSquarePlus size={12} />
                  <span className="tnum">
                    带着意见新建对话 ({activeComments.length})
                  </span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {renderBody()}
    </div>
  );
}
