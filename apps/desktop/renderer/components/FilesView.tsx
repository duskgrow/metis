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
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileText,
  Folder,
  FolderMinus,
  FolderOpen,
  FolderSearch,
  Image as ImageIcon,
  Link2,
  Loader2,
  Maximize2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTopClose,
  PanelTopOpen,
  Pencil,
  Quote,
  RefreshCw,
  RotateCcw,
  Save,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import { createMarkdownImageResolver } from "../bridge/markdown-image-resolver";
import {
  dirnamePosixOrHost,
  findContainingAdditionalDirectory,
  isImageFilePath,
  isSvgFilePath,
  normalizeAdditionalDirectories,
  normalizeWorkspacePath,
  openLocalDirectory,
  parseUserPathInput,
  pathBaseName,
  resolveFileRefForWorkspace,
  sameWorkspacePath,
  type OpenFileReferenceOptions,
  type ParsedFileReference,
} from "../bridge/path-utils";
import {
  emitInfoToast,
  isDraftSessionId,
  writeClipboardText,
} from "../bridge/snapshot-utils";
import { buildSafeImageDataUrlFromMedia } from "../bridge/svg-sanitize";
import type {
  ComposerAttachment,
  DesktopSnapshot,
  HostFileListItem,
  HostFileReadData,
  RendererBridge,
  WorkspaceDiffResult,
  WorkspaceFileNode,
  WorkspaceFileReadData,
} from "../bridge/types";
import { formatBinding } from "../keyboard/registry";
import { MarkdownBody } from "./MarkdownBody";
import { ImageLightbox, type LightboxImage } from "./MediaAttachments";
import {
  SelectionPopover,
  type SelectionPopoverAction,
} from "./SelectionPopover";
import {
  buildSnippetContent,
  getSelectionRect,
  MAX_SNIPPET_CHARS,
  normalizeCodeLineRange,
} from "./selection-utils";
import { renderHighlightedLineTokens } from "./code-surface/CodeSurface";
import { useHighlightedCodeLines } from "./code-surface/lezer-highlighter";

export interface FocusedFileTarget {
  path: string;
  startLine?: number;
  endLine?: number;
  external?: boolean;
  browseDir?: string;
  focusPathInput?: boolean;
  nonce: number;
}

function isRootedDirPath(dir: string): boolean {
  return (
    dir === "~" ||
    /^~[/\\]/.test(dir) ||
    dir.startsWith("/") ||
    /^[A-Za-z]:[/\\]/.test(dir) ||
    /^\/\/[^/]+\/[^/]+/.test(dir) ||
    /^\\\\[^\\]+\\[^\\]+/.test(dir) ||
    /^file:/i.test(dir)
  );
}

function resolveEffectiveBaseDir(
  options?: OpenFileReferenceOptions,
): string | undefined {
  const baseCwd = options?.baseCwd?.trim() || "";
  const rawBaseDir = options?.baseDir?.trim() || "";
  const baseDir = rawBaseDir === "." || rawBaseDir === "./" ? "" : rawBaseDir;
  if (baseDir) {
    if (isRootedDirPath(baseDir) || !baseCwd) {
      return baseDir;
    }
    const normCwd = baseCwd.replace(/\\/g, "/");
    const trimmedCwd = normCwd === "/" ? "/" : normCwd.replace(/\/+$/, "");
    const baseDirSlashed = baseDir
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/\/+$/, "");
    if (!baseDirSlashed) return trimmedCwd;
    return trimmedCwd === "/"
      ? `/${baseDirSlashed}`
      : `${trimmedCwd}/${baseDirSlashed}`;
  }
  return baseCwd || undefined;
}

function joinHostWorkspacePath(cwd: string, relativePath: string): string {
  const trimmedCwd = cwd.trim();
  const trimmedRel = relativePath.trim();
  if (!trimmedCwd || !trimmedRel) return "";
  const useBackslash = trimmedCwd.includes("\\") && !trimmedCwd.includes("/");
  const cleanCwd = trimmedCwd.replace(/[/\\]+$/, "");
  const cleanRel = trimmedRel.replace(/^[/\\]+/, "");
  if (useBackslash) {
    return `${cleanCwd}\\${cleanRel.replace(/\//g, "\\")}`;
  }
  return `${cleanCwd}/${cleanRel.replace(/\\/g, "/")}`;
}

export function buildFocusedFileTarget(
  target: ParsedFileReference,
  workspaceCwd: string | undefined,
  nonce: number,
  options?: OpenFileReferenceOptions,
): FocusedFileTarget {
  const effectiveBaseDir = resolveEffectiveBaseDir(options);
  const resolved = resolveFileRefForWorkspace(
    target.rawPath,
    workspaceCwd,
    effectiveBaseDir ? { baseDir: effectiveBaseDir } : undefined,
  );
  if (resolved.kind === "workspace") {
    return {
      path: resolved.relativePath,
      ...(target.startLine !== undefined
        ? { startLine: target.startLine }
        : {}),
      ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
      nonce,
    };
  }
  return {
    path: resolved.localPath,
    external: true,
    ...(target.startLine !== undefined ? { startLine: target.startLine } : {}),
    ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
    nonce,
  };
}

export interface FileSelfEditedEvent {
  readonly path: string;
  readonly cwd: string;
  readonly nodeId: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

interface FilesViewProps {
  nodeId: string;
  workspaceId: string;
  sessionId?: string;
  cwd?: string;
  workspaceLabel?: string;
  additionalDirectories?: readonly string[];
  isLocalHost?: boolean;
  isDraftSession?: boolean;
  wide?: boolean;
  active?: boolean;
  drawerToggleNonce?: number;
  diffRevision?: number;
  gitStatusFingerprint?: string;
  turnSignal?: string;
  focusedFileTarget?: FocusedFileTarget | null;
  onAddAttachment?: (item: ComposerAttachment) => void;
  onFileSelfEdited?: (event: FileSelfEditedEvent) => void;
}

interface ExternalFileViewState {
  readonly scope: string;
  readonly requestedPath: string;
  readonly canonicalPath: string;
  readonly parentDir: string;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly size: number;
  readonly mimeType?: string;
  readonly imageBase64?: string;
  readonly oversized?: boolean;
  readonly maxImageBytes?: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly jumpNonce?: number;
}

interface WorkspaceFileTextMeta {
  readonly truncated: boolean;
  readonly size: number;
  readonly mimeType?: string;
}

interface WorkspaceFileMetaState {
  readonly scope: string;
  readonly path: string;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly size: number;
  readonly mimeType?: string;
  readonly imageBase64?: string;
  readonly oversized?: boolean;
  readonly maxImageBytes?: number;
}

interface ExternalBrowseRoot {
  readonly dir: string;
  readonly parentDir: string | null;
  readonly home: string;
  readonly source: "external" | "additional" | "symlink";
  readonly truncated: boolean;
}

interface SelectionPopoverState {
  mode: "text" | "gutter" | "markdown";
  startLine: number;
  endLine: number;
  rect: DOMRect;
  selectedText?: string;
}

const MAX_EDITABLE_FILE_BYTES = 1024 * 1024 - 64;

export function isWorkspaceFileEditable(params: {
  readonly hasWriteApi: boolean;
  readonly isViewingExternalFile: boolean;
  readonly selectedPath: string | null;
  readonly effectiveCwd: string | undefined;
  readonly hostOffline: boolean;
  readonly loadingFile: boolean;
  readonly fileError: string | null;
  readonly content: string | null;
}): boolean {
  if (!params.hasWriteApi || params.isViewingExternalFile) return false;
  if (!params.selectedPath || !params.effectiveCwd || params.hostOffline) {
    return false;
  }
  if (params.loadingFile || params.fileError !== null || params.content === null) {
    return false;
  }
  if (params.content.includes("\0")) return false;
  if (/(?:^|[/\\])\.git(?:[/\\]|$)/.test(params.selectedPath)) return false;
  const byteLength =
    typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(params.content).byteLength
      : params.content.length;
  return byteLength < MAX_EDITABLE_FILE_BYTES;
}

async function computeUtf8Sha256Hex(text: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof TextEncoder === "undefined") return undefined;
  try {
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return undefined;
  }
}

export function isMarkdownFilePath(
  filePath: string | null | undefined,
): boolean {
  if (!filePath) return false;
  return /\.(?:md|markdown)$/i.test(filePath.trim());
}

function createMarkdownPassageAttachment(
  filePath: string,
  selectedText: string,
): ComposerAttachment {
  const basename = getBasename(filePath);
  const trimmed = selectedText.trim();
  const truncated = trimmed.length > MAX_SNIPPET_CHARS;
  const content = truncated ? trimmed.slice(0, MAX_SNIPPET_CHARS) : trimmed;
  const preview = trimmed.replace(/\s+/g, " ").slice(0, 48);
  return {
    id: `fs-md-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "file_snippet",
    label: `${basename} (节选)`,
    detail: preview ? `${filePath} · ${preview}` : filePath,
    filePath,
    content,
    ...(truncated ? { truncated: true } : {}),
  };
}

function getBasename(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function formatLineTag(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}–L${endLine}`;
}

export function formatFileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function hostEntriesToFileNodes(
  entries: readonly HostFileListItem[],
): WorkspaceFileNode[] {
  return entries.map((entry) => ({
    path: entry.path,
    name: entry.name,
    kind: entry.kind,
    ...(entry.symlink ? { symlink: true } : {}),
    ...(entry.resolvedPath ? { resolvedPath: entry.resolvedPath } : {}),
  }));
}

export function createFileSnippetAttachment(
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
const MAX_FILE_MEDIA_CACHE_ENTRIES = 14;
const MAX_SIGNAL_SCOPE_ENTRIES = 64;
const EXPANDED_DIR_FETCH_CONCURRENCY = 4;

export const FILES_AUTO_REFRESH_DEBOUNCE_MS = 350;
export const FILES_FOCUS_REVALIDATE_COOLDOWN_MS = 1500;
export const FILES_FINGERPRINT_POLL_MS = 4000;

export interface FilesWorkspaceSignalSnapshot {
  readonly diffRevision: number | undefined;
  readonly gitStatusFingerprint: string | undefined;
  readonly turnSignal: string | undefined;
}

export interface FilesCacheStore {
  readonly treeCache: Map<string, WorkspaceFileNode[]>;
  readonly expandedCache: Map<string, Record<string, boolean>>;
  readonly fileContentCache: Map<string, string>;
  readonly fileTextMetaCache: Map<string, WorkspaceFileTextMeta>;
  readonly fileMediaCache: Map<string, WorkspaceFileReadData>;
  readonly staleScopes: Set<string>;
  readonly lastSeenSignals: Map<string, FilesWorkspaceSignalSnapshot>;
  readonly lastKnownFingerprintByScope: Map<string, string>;
}

export function createFilesCacheStore(): FilesCacheStore {
  return {
    treeCache: new Map<string, WorkspaceFileNode[]>(),
    expandedCache: new Map<string, Record<string, boolean>>(),
    fileContentCache: new Map<string, string>(),
    fileTextMetaCache: new Map<string, WorkspaceFileTextMeta>(),
    fileMediaCache: new Map<string, WorkspaceFileReadData>(),
    staleScopes: new Set<string>(),
    lastSeenSignals: new Map<string, FilesWorkspaceSignalSnapshot>(),
    lastKnownFingerprintByScope: new Map<string, string>(),
  };
}

const defaultFilesCacheStore = createFilesCacheStore();
const treeCache = defaultFilesCacheStore.treeCache;
const expandedCache = defaultFilesCacheStore.expandedCache;
const fileContentCache = defaultFilesCacheStore.fileContentCache;
const fileTextMetaCache = defaultFilesCacheStore.fileTextMetaCache;
const fileMediaCache = defaultFilesCacheStore.fileMediaCache;
const staleScopes = defaultFilesCacheStore.staleScopes;
const lastKnownFingerprintByScope =
  defaultFilesCacheStore.lastKnownFingerprintByScope;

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

function invalidateScopeFileContentCache(
  scopeKey: string,
  store: FilesCacheStore = defaultFilesCacheStore,
): void {
  const prefix = `${scopeKey}::`;
  for (const key of Array.from(store.fileContentCache.keys())) {
    if (key.startsWith(prefix)) {
      store.fileContentCache.delete(key);
    }
  }
  if (store.fileTextMetaCache) {
    for (const key of Array.from(store.fileTextMetaCache.keys())) {
      if (key.startsWith(prefix)) {
        store.fileTextMetaCache.delete(key);
      }
    }
  }
  if (store.fileMediaCache) {
    for (const key of Array.from(store.fileMediaCache.keys())) {
      if (key.startsWith(prefix)) {
        store.fileMediaCache.delete(key);
      }
    }
  }
}

function addBoundedSetEntry(
  set: Set<string>,
  key: string,
  maxEntries: number,
): void {
  if (set.has(key)) {
    set.delete(key);
  }
  set.add(key);
  while (set.size > maxEntries) {
    const oldestKey = set.values().next().value;
    if (oldestKey === undefined) break;
    set.delete(oldestKey);
  }
}

export function recordFilesWorkspaceSignal(
  store: FilesCacheStore,
  scopeKey: string,
  signal: FilesWorkspaceSignalSnapshot,
  active: boolean,
): { readonly changed: boolean; readonly shouldSchedule: boolean } {
  const prev = store.lastSeenSignals.get(scopeKey);
  if (!prev) {
    setBoundedCache(
      store.lastSeenSignals,
      scopeKey,
      {
        diffRevision: signal.diffRevision,
        gitStatusFingerprint: signal.gitStatusFingerprint,
        turnSignal: signal.turnSignal,
      },
      MAX_SIGNAL_SCOPE_ENTRIES,
    );
    return { changed: false, shouldSchedule: false };
  }

  const revisionChanged =
    signal.diffRevision !== undefined &&
    signal.diffRevision !== prev.diffRevision;
  const gitChanged =
    signal.gitStatusFingerprint !== undefined &&
    signal.gitStatusFingerprint !== prev.gitStatusFingerprint;
  const turnChanged =
    signal.turnSignal !== undefined && signal.turnSignal !== prev.turnSignal;

  setBoundedCache(
    store.lastSeenSignals,
    scopeKey,
    {
      diffRevision: signal.diffRevision ?? prev.diffRevision,
      gitStatusFingerprint:
        signal.gitStatusFingerprint ?? prev.gitStatusFingerprint,
      turnSignal: signal.turnSignal ?? prev.turnSignal,
    },
    MAX_SIGNAL_SCOPE_ENTRIES,
  );

  if (!revisionChanged && !gitChanged && !turnChanged) {
    return { changed: false, shouldSchedule: false };
  }

  invalidateScopeFileContentCache(scopeKey, store);

  if (!active) {
    addBoundedSetEntry(store.staleScopes, scopeKey, MAX_SIGNAL_SCOPE_ENTRIES);
    return { changed: true, shouldSchedule: false };
  }

  store.staleScopes.delete(scopeKey);
  return { changed: true, shouldSchedule: true };
}

export function shouldRevalidateFilesOnActivate(
  store: FilesCacheStore,
  scopeKey: string,
): boolean {
  return store.staleScopes.has(scopeKey) || store.treeCache.has(scopeKey);
}

type WorkspaceFileNodeWithMeta = WorkspaceFileNode & {
  readonly hasChildren?: boolean;
};

export function areFileTreesEqual(
  prev: readonly WorkspaceFileNode[],
  next: readonly WorkspaceFileNode[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i] as WorkspaceFileNodeWithMeta;
    const b = next[i] as WorkspaceFileNodeWithMeta;
    if (
      a.path !== b.path ||
      a.name !== b.name ||
      a.kind !== b.kind ||
      a.hasChildren !== b.hasChildren ||
      a.externalSymlink !== b.externalSymlink ||
      a.resolvedPath !== b.resolvedPath
    ) {
      return false;
    }
    if (a.children === undefined && b.children === undefined) continue;
    if (a.children === undefined || b.children === undefined) return false;
    if (!areFileTreesEqual(a.children, b.children)) return false;
  }
  return true;
}

function collectExistingDirPaths(
  nodes: readonly WorkspaceFileNode[],
  out: Set<string>,
): void {
  for (const node of nodes) {
    if (node.kind !== "dir") continue;
    out.add(node.path);
    if (node.children) {
      collectExistingDirPaths(node.children, out);
    }
  }
}

export function mergeExpandedDirectories(
  prevExpanded: Readonly<Record<string, boolean>>,
  nextTree: readonly WorkspaceFileNode[],
): Record<string, boolean> {
  const existingDirs = new Set<string>();
  collectExistingDirPaths(nextTree, existingDirs);
  const merged: Record<string, boolean> = {};
  for (const [dirPath, isExpanded] of Object.entries(prevExpanded)) {
    if (isExpanded && existingDirs.has(dirPath)) {
      merged[dirPath] = true;
    }
  }
  return merged;
}

function areExpandedMapsEqual(
  a: Readonly<Record<string, boolean>>,
  b: Readonly<Record<string, boolean>>,
): boolean {
  const aKeys = Object.keys(a).filter((k) => Boolean(a[k]));
  const bKeys = Object.keys(b).filter((k) => Boolean(b[k]));
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!b[key]) return false;
  }
  return true;
}

export function reconcileSilentFileContent(
  prevContent: string | null,
  nextContent: string,
): { readonly changed: boolean; readonly content: string } {
  if (prevContent === nextContent) {
    return { changed: false, content: prevContent };
  }
  return { changed: true, content: nextContent };
}

export type FilesFingerprintProbeResult = Pick<
  WorkspaceDiffResult,
  "isGitRepo" | "fingerprint"
>;

export function shouldRevalidateFilesAfterFingerprintProbe(
  lastFingerprint: string | undefined,
  probe: FilesFingerprintProbeResult | null | undefined,
): boolean {
  if (!probe || probe.isGitRepo !== true) return false;
  const probeFp = probe.fingerprint?.trim();
  if (!probeFp) return false;
  const prevFp = lastFingerprint?.trim();
  if (!prevFp) {
    return false;
  }
  return probeFp !== prevFp;
}

export function isFileNotFoundError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "object") {
    const rec = err as { code?: unknown; status?: unknown; message?: unknown };
    if (rec.status === 404) return true;
    if (
      typeof rec.code === "string" &&
      /^(ENOENT|NOT_FOUND|FILE_NOT_FOUND)$/i.test(rec.code)
    ) {
      return true;
    }
  }
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : typeof err === "object" &&
            "message" in err &&
            typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message
          : "";
  if (/\b(?:NODE|SESSION|GIT|BRANCH|WORKTREE)_NOT_FOUND\b/i.test(msg)) {
    return false;
  }
  return /\b404\b|\bENOENT\b|\b(?:FILE_)?NOT_FOUND\b|no such file|文件不存在/i.test(
    msg,
  );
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
const FILES_TREE_COLLAPSED_STORAGE_KEY = "metis:inspector:files-tree-collapsed";
const FILES_TREE_WIDTH_STORAGE_KEY = "metis:inspector:files-tree-width";

function loadFilesTreeCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return (
      window.localStorage.getItem(FILES_TREE_COLLAPSED_STORAGE_KEY) === "true"
    );
  } catch {
    return false;
  }
}

function saveFilesTreeCollapsed(collapsed: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      FILES_TREE_COLLAPSED_STORAGE_KEY,
      collapsed ? "true" : "false",
    );
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

function loadFilesTreeWidth(): number {
  if (typeof window === "undefined") return DEFAULT_TREE_W;
  try {
    const raw = window.localStorage.getItem(FILES_TREE_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_TREE_W;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_TREE_W;
    return Math.min(MAX_TREE_W, Math.max(MIN_TREE_W, Math.round(parsed)));
  } catch {
    return DEFAULT_TREE_W;
  }
}

function saveFilesTreeWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      FILES_TREE_WIDTH_STORAGE_KEY,
      String(Math.round(width)),
    );
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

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

export interface FilesSilentRevalidationPlan {
  readonly expandedPaths: string[];
  readonly filePathToRead: string | null;
  readonly waitForJumpNonce: number | null;
}

export function planFilesSilentRevalidation(params: {
  readonly expanded: Readonly<Record<string, boolean>>;
  readonly selectedPath: string | null;
  readonly focusedFileTarget?: FocusedFileTarget | null;
  readonly handledJumpNonce?: number | null;
}): FilesSilentRevalidationPlan {
  const { expanded, selectedPath, focusedFileTarget, handledJumpNonce } =
    params;
  const expandedSet = new Set<string>();
  for (const [dirPath, isOpen] of Object.entries(expanded)) {
    if (isOpen && dirPath.trim()) {
      expandedSet.add(dirPath);
    }
  }

  const hasPendingJump = Boolean(
    focusedFileTarget?.path &&
      !focusedFileTarget.external &&
      !focusedFileTarget.browseDir &&
      !focusedFileTarget.focusPathInput &&
      handledJumpNonce !== focusedFileTarget.nonce,
  );
  if (hasPendingJump && focusedFileTarget) {
    for (const ancestor of getAncestorDirPaths(focusedFileTarget.path)) {
      expandedSet.add(ancestor);
    }
    if (focusedFileTarget.path !== selectedPath) {
      return {
        expandedPaths: Array.from(expandedSet),
        filePathToRead: null,
        waitForJumpNonce: null,
      };
    }
    return {
      expandedPaths: Array.from(expandedSet),
      filePathToRead: selectedPath,
      waitForJumpNonce: focusedFileTarget.nonce,
    };
  }

  return {
    expandedPaths: Array.from(expandedSet),
    filePathToRead: selectedPath,
    waitForJumpNonce: null,
  };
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
  hostId?: string;
  nodeId?: string;
  sessionId?: string;
  cwd?: string;
  isDraftSession?: boolean;
  snapshot?: Pick<
    DesktopSnapshot,
    "activeSessionId" | "activeWorkspace" | "draftSession" | "hosts" | "sessions"
  > | null;
}): ResolvedFilesWorkspaceContext {
  const {
    hostId,
    nodeId,
    sessionId,
    cwd,
    isDraftSession = false,
    snapshot,
  } = params;
  const explicitSessionId = sessionId?.trim() || undefined;
  const explicitCwd = cwd?.trim() || undefined;
  // When an explicit cwd is provided without an explicit sessionId, never fall back
  // to an unrelated background snapshot.activeSessionId.
  const rawSessionId =
    explicitSessionId ??
    (explicitCwd ? undefined : snapshot?.activeSessionId?.trim() || undefined);
  const isDraft = Boolean(isDraftSession || isDraftSessionId(rawSessionId));
  const isAcp = Boolean(rawSessionId && rawSessionId.startsWith("acp-"));
  const matchedSession = rawSessionId
    ? snapshot?.sessions.find((s) => s.id === rawSessionId)
    : undefined;
  const isSubagent = matchedSession?.origin === "subagent";
  const effectiveSessionId =
    isDraft || isSubagent || isAcp ? undefined : rawSessionId;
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
  const missingWorkspaceContext = !effectiveCwd && !effectiveSessionId;
  const hasBoundSession = Boolean(
    rawSessionId &&
      (!snapshot ||
        matchedSession ||
        (isDraft &&
          (!snapshot.draftSession || snapshot.draftSession.id === rawSessionId))),
  );
  const hasActiveComposer = Boolean(
    hasBoundSession || (isDraft && Boolean(snapshot?.draftSession)),
  );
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

export function buildFilesWorkspaceScopeKey(params: {
  readonly nodeId: string;
  readonly cwd?: string;
  readonly sessionId?: string;
}): string {
  const normalizedCwd = normalizeWorkspacePath(params.cwd);
  if (normalizedCwd) {
    return `${params.nodeId}::cwd::${normalizedCwd}`;
  }
  return `${params.nodeId}::session::${params.sessionId ?? ""}`;
}

export function buildFilesRequestOpts(
  hostId?: string,
  cwd?: string,
  includeExternalSymlinks?: boolean,
): { hostId?: string; cwd?: string; includeExternalSymlinks?: boolean } {
  return {
    ...(hostId ? { hostId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(includeExternalSymlinks ? { includeExternalSymlinks: true } : {}),
  };
}

function getPathDepth(dirPath: string): number {
  const normalized = dirPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return 0;
  return normalized.split("/").length;
}

export async function fetchTreeWithExpandedDirs(params: {
  bridge: Pick<RendererBridge, "getWorkspaceFiles">;
  nodeId: string;
  sessionId: string | undefined;
  cwd: string | undefined;
  expandedPaths: readonly string[];
  isStale: () => boolean;
  concurrency?: number;
}): Promise<WorkspaceFileNode[] | null> {
  const {
    bridge,
    nodeId,
    sessionId,
    cwd,
    expandedPaths,
    isStale,
    concurrency = EXPANDED_DIR_FETCH_CONCURRENCY,
  } = params;
  const opts = buildFilesRequestOpts(nodeId, cwd, true);
  let mergedTree = await bridge.getWorkspaceFiles(nodeId, "", sessionId, opts);
  if (isStale()) return null;

  if (expandedPaths.length === 0) return mergedTree;

  const byDepth = new Map<number, string[]>();
  const seen = new Set<string>();
  for (const rawPath of expandedPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    const depth = getPathDepth(trimmed);
    if (depth <= 0) continue;
    const bucket = byDepth.get(depth);
    if (bucket) {
      bucket.push(trimmed);
    } else {
      byDepth.set(depth, [trimmed]);
    }
  }

  const sortedDepths = Array.from(byDepth.keys()).sort((a, b) => a - b);
  for (const depth of sortedDepths) {
    if (isStale()) return null;
    const candidates = (byDepth.get(depth) ?? []).filter((dirPath) => {
      const node = findDirNode(mergedTree, dirPath);
      return node !== null && node.children === undefined;
    });
    if (candidates.length === 0) continue;

    const fetchedEntries: Array<{
      path: string;
      children: WorkspaceFileNode[];
    }> = [];
    let cursor = 0;
    const workerCount = Math.min(Math.max(1, concurrency), candidates.length);
    const workers: Promise<void>[] = [];

    for (let w = 0; w < workerCount; w += 1) {
      workers.push(
        (async () => {
          while (!isStale()) {
            const idx = cursor;
            cursor += 1;
            if (idx >= candidates.length) break;
            const dirPath = candidates[idx]!;
            try {
              const children = await bridge.getWorkspaceFiles(
                nodeId,
                dirPath,
                sessionId,
                opts,
              );
              if (isStale()) return;
              fetchedEntries.push({ path: dirPath, children });
            } catch {
              // Ignore individual directory fetch failure (e.g. removed mid-refresh)
            }
          }
        })(),
      );
    }

    await Promise.all(workers);
    if (isStale()) return null;

    for (const entry of fetchedEntries) {
      mergedTree = setDirChildren(mergedTree, entry.path, entry.children);
    }
  }

  return mergedTree;
}

function preserveNewlyExpandedChildren(
  nextNodes: WorkspaceFileNode[],
  prevNodes: readonly WorkspaceFileNode[],
  currentExpanded: Readonly<Record<string, boolean>>,
  fetchedDirs: ReadonlySet<string>,
): WorkspaceFileNode[] {
  let changed = false;
  const result = nextNodes.map((node) => {
    if (node.kind !== "dir") return node;
    if (node.children !== undefined) {
      const updatedChildren = preserveNewlyExpandedChildren(
        node.children,
        prevNodes,
        currentExpanded,
        fetchedDirs,
      );
      if (updatedChildren !== node.children) {
        changed = true;
        return { ...node, children: updatedChildren };
      }
      return node;
    }
    if (!fetchedDirs.has(node.path) && currentExpanded[node.path]) {
      const prevDir = findDirNode(prevNodes, node.path);
      if (prevDir?.children !== undefined) {
        changed = true;
        return { ...node, children: prevDir.children };
      }
    }
    return node;
  });
  return changed ? result : nextNodes;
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

async function readWorkspaceFileWithMedia(
  bridge: Pick<RendererBridge, "readWorkspaceFile" | "readWorkspaceFileDetail">,
  nodeId: string,
  filePath: string,
  sessionId: string | undefined,
  cwd: string | undefined,
): Promise<WorkspaceFileReadData | null> {
  const reqOpts = buildFilesRequestOpts(nodeId, cwd);
  if (typeof bridge.readWorkspaceFileDetail === "function") {
    return bridge.readWorkspaceFileDetail(nodeId, filePath, sessionId, {
      ...reqOpts,
      includeMedia: true,
    });
  }
  const text = await bridge.readWorkspaceFile(
    nodeId,
    filePath,
    sessionId,
    reqOpts,
  );
  if (text === null) return null;
  const byteSize =
    typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(text).byteLength
      : text.length;
  return {
    path: filePath,
    text,
    binary: false,
    truncated: false,
    size: byteSize,
    ...(isSvgFilePath(filePath) ? { mimeType: "image/svg+xml" } : {}),
  };
}

const IMAGE_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

function nextImageZoomStep(current: number, direction: 1 | -1): number {
  if (direction > 0) {
    for (const step of IMAGE_ZOOM_STEPS) {
      if (step > current + 0.01) return step;
    }
    return IMAGE_ZOOM_STEPS[IMAGE_ZOOM_STEPS.length - 1]!;
  }
  for (let i = IMAGE_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const step = IMAGE_ZOOM_STEPS[i]!;
    if (step < current - 0.01) return step;
  }
  return IMAGE_ZOOM_STEPS[0]!;
}

interface FilesImagePreviewProps {
  readonly src: string;
  readonly alt: string;
  readonly fileName: string;
  readonly fileSize: number;
  readonly mimeType?: string;
  readonly onOpenLightbox: (item: LightboxImage) => void;
}

function FilesImagePreview({
  src,
  alt,
  fileName,
  fileSize,
  mimeType,
  onOpenLightbox,
}: FilesImagePreviewProps) {
  const [zoomMode, setZoomMode] = useState<"fit" | "manual">("fit");
  const [zoomScale, setZoomScale] = useState(1);
  const [naturalDims, setNaturalDims] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(null);

  useEffect(() => {
    setZoomMode("fit");
    setZoomScale(1);
    setNaturalDims(null);
  }, [src]);

  const handleOpenLightbox = () => {
    onOpenLightbox({
      src,
      name: fileName,
      ...(naturalDims
        ? { width: naturalDims.width, height: naturalDims.height }
        : {}),
      ...(fileSize > 0 ? { bytes: fileSize } : {}),
      ...(mimeType ? { mediaType: mimeType } : {}),
    });
  };

  const handleStepZoom = (direction: 1 | -1) => {
    setZoomMode("manual");
    setZoomScale((prev) =>
      zoomMode === "fit"
        ? nextImageZoomStep(1, direction)
        : nextImageZoomStep(prev, direction),
    );
  };

  const imgStyle =
    zoomMode === "fit"
      ? undefined
      : naturalDims && naturalDims.width > 0 && naturalDims.height > 0
        ? {
            width: Math.max(1, Math.round(naturalDims.width * zoomScale)),
            height: Math.max(1, Math.round(naturalDims.height * zoomScale)),
          }
        : {
            width: `${Math.round(zoomScale * 100)}%`,
          };

  const metaParts: string[] = [];
  if (naturalDims && naturalDims.width > 0 && naturalDims.height > 0) {
    metaParts.push(`${naturalDims.width} × ${naturalDims.height}`);
  }
  if (fileSize > 0) {
    metaParts.push(formatFileBytes(fileSize));
  }
  if (mimeType) {
    metaParts.push(mimeType);
  }

  const canZoomOut =
    zoomMode === "fit" || zoomScale > IMAGE_ZOOM_STEPS[0]! + 0.01;
  const canZoomIn =
    zoomMode === "fit" ||
    zoomScale < IMAGE_ZOOM_STEPS[IMAGE_ZOOM_STEPS.length - 1]! - 0.01;

  return (
    <div className="files-image-viewer" data-testid="files-image-preview">
      <div className="files-image-toolbar" role="toolbar" aria-label="图片缩放控制">
        <div className="files-image-toolbar-group">
          <button
            type="button"
            className={`inspector-quiet-btn${zoomMode === "fit" ? " active" : ""}`}
            onClick={() => {
              setZoomMode("fit");
              setZoomScale(1);
            }}
            data-testid="files-image-zoom-fit"
          >
            <span>适应</span>
          </button>
          <button
            type="button"
            className={`inspector-quiet-btn${zoomMode === "manual" && Math.abs(zoomScale - 1) < 0.01 ? " active" : ""}`}
            onClick={() => {
              setZoomMode("manual");
              setZoomScale(1);
            }}
            data-testid="files-image-zoom-100"
          >
            <span className="tnum">100%</span>
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm files-viewer-close"
            onClick={() => handleStepZoom(-1)}
            disabled={!canZoomOut}
            aria-label="缩小"
            title="缩小"
            data-testid="files-image-zoom-out"
          >
            <ZoomOut size={12} aria-hidden="true" />
          </button>
          <span
            className="files-image-zoom-label mono tnum"
            data-testid="files-image-zoom-percent"
          >
            {zoomMode === "fit" ? "适应" : `${Math.round(zoomScale * 100)}%`}
          </span>
          <button
            type="button"
            className="icon-btn icon-btn-sm files-viewer-close"
            onClick={() => handleStepZoom(1)}
            disabled={!canZoomIn}
            aria-label="放大"
            title="放大"
            data-testid="files-image-zoom-in"
          >
            <ZoomIn size={12} aria-hidden="true" />
          </button>
        </div>
        <button
          type="button"
          className="inspector-quiet-btn"
          onClick={handleOpenLightbox}
          aria-label="全屏查看大图"
          title="全屏查看大图"
          data-testid="files-image-lightbox-btn"
        >
          <Maximize2 size={12} aria-hidden="true" />
          <span>查看大图</span>
        </button>
      </div>
      <div className={`files-image-stage${zoomMode === "fit" ? " is-fit" : ""}`}>
        <div className="files-image-canvas">
          <button
            type="button"
            className="files-image-click-wrap"
            onClick={handleOpenLightbox}
            aria-label={`全屏查看大图 ${fileName}`}
            title="点击查看大图"
          >
            <img
              src={src}
              alt={alt}
              className={`files-image-img${zoomMode === "fit" ? " is-fit" : ""}`}
              style={imgStyle}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalDims({
                    width: img.naturalWidth,
                    height: img.naturalHeight,
                  });
                }
              }}
            />
          </button>
        </div>
      </div>
      {metaParts.length > 0 && (
        <div className="files-image-meta mono tnum" data-testid="files-image-meta">
          {metaParts.join(" · ")}
        </div>
      )}
    </div>
  );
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
  onSelectFile: (node: WorkspaceFileNode) => void;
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
        const isExternalLink = Boolean(node.externalSymlink);
        const isSymlink = isExternalLink || Boolean(node.symlink);
        const isSelected =
          !isDir &&
          (selectedPath === node.path ||
            (Boolean(node.resolvedPath) && selectedPath === node.resolvedPath));
        const isFocused = focusedPath === node.path;
        const tooltip =
          isSymlink && node.resolvedPath
            ? `${node.path} → ${node.resolvedPath}`
            : node.path;
        return (
          <div key={node.path}>
            <button
              type="button"
              role="treeitem"
              aria-expanded={isDir && !isExternalLink ? isOpen : undefined}
              aria-selected={isSelected}
              className={`files-node-btn ${isSelected ? "active" : ""} ${isFocused ? "cursor" : ""}${isExternalLink ? " external-symlink" : ""}`}
              style={{ paddingLeft: 8 + depth * 14 }}
              onFocus={() => onFocusNode(node.path)}
              onClick={() => {
                onFocusNode(node.path);
                if (isDir) onToggleDir(node);
                else onSelectFile(node);
              }}
              title={tooltip}
              data-tree-path={node.path}
              data-file-path={isDir ? undefined : node.path}
              data-external-symlink={isExternalLink ? "true" : undefined}
            >
              {isDir ? (
                <>
                  {isExternalLink ? (
                    <ExternalLink
                      size={11}
                      style={{ flexShrink: 0, color: "var(--metis-accent)" }}
                      aria-hidden="true"
                    />
                  ) : isLoading ? (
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
                  {isImageFilePath(node.name) ? (
                    <ImageIcon
                      size={13}
                      style={{ flexShrink: 0, color: "var(--metis-text-muted)" }}
                      aria-hidden="true"
                    />
                  ) : (
                    <FileText
                      size={13}
                      style={{ flexShrink: 0, color: "var(--metis-text-muted)" }}
                      aria-hidden="true"
                    />
                  )}
                </>
              )}
              <span className="diff-file-path mono">{node.name}</span>
              {isSymlink && (
                <Link2
                  size={11}
                  className="files-symlink-glyph"
                  aria-hidden="true"
                />
              )}
            </button>
            {isDir &&
              !isExternalLink &&
              isOpen &&
              node.children &&
              node.children.length > 0 && (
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
  workspaceId,
  sessionId,
  cwd,
  workspaceLabel,
  additionalDirectories,
  isLocalHost,
  isDraftSession = false,
  wide = false,
  active = true,
  drawerToggleNonce = 0,
  diffRevision,
  gitStatusFingerprint,
  turnSignal,
  focusedFileTarget,
  onAddAttachment,
  onFileSelfEdited,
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
    snapshot,
  });
  const matchedHost = effectiveNodeId
    ? snapshot?.hosts.find((h) => h.id === effectiveNodeId)
    : undefined;
  const effectiveIsLocalHost =
    isLocalHost ??
    (matchedHost ? matchedHost.isLocal : effectiveNodeId === "local-private");
  const normalizedAdditionalDirs = useMemo(
    () => normalizeAdditionalDirectories(additionalDirectories, effectiveCwd),
    [additionalDirectories, effectiveCwd],
  );
  const canQuoteToChat = Boolean(onAddAttachment && hasActiveComposer);
  const scopeKey = buildFilesWorkspaceScopeKey({
    nodeId: effectiveNodeId,
    cwd: effectiveCwd,
    sessionId: effectiveSessionId,
  });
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
  const [externalFile, setExternalFile] =
    useState<ExternalFileViewState | null>(null);
  const [localWorkspaceJump, setLocalWorkspaceJump] = useState<{
    readonly scope: string;
    readonly path: string;
    readonly startLine?: number;
    readonly endLine?: number;
    readonly nonce: number;
  } | null>(null);
  const [browseRoot, setBrowseRoot] = useState<ExternalBrowseRoot | null>(null);
  const [externalTree, setExternalTree] = useState<WorkspaceFileNode[]>([]);
  const [externalExpanded, setExternalExpanded] = useState<
    Record<string, boolean>
  >({});
  const [externalLoadingDirs, setExternalLoadingDirs] = useState<
    Record<string, boolean>
  >({});
  const [loadingExternalTree, setLoadingExternalTree] = useState(false);
  const [externalTreeError, setExternalTreeError] = useState<string | null>(
    null,
  );
  const [pathBarOpen, setPathBarOpen] = useState(false);
  const [pathInput, setPathInput] = useState("");
  const [pathInputError, setPathInputError] = useState<string | null>(null);
  const [pathInputBusy, setPathInputBusy] = useState(false);
  const [copiedExternalPath, setCopiedExternalPath] = useState(false);
  const [externalActionError, setExternalActionError] = useState<string | null>(
    null,
  );
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [workspaceFileMeta, setWorkspaceFileMeta] =
    useState<WorkspaceFileMetaState | null>(null);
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
  const [treeWidth, setTreeWidth] = useState<number>(() =>
    loadFilesTreeWidth(),
  );
  const [treeCollapsed, setTreeCollapsed] = useState<boolean>(() =>
    loadFilesTreeCollapsed(),
  );
  const [markdownViewMode, setMarkdownViewMode] = useState<
    "preview" | "source"
  >("preview");
  const [svgViewMode, setSvgViewMode] = useState<"preview" | "source">(
    "preview",
  );
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);
  const [isEditingFile, setIsEditingFile] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [editBaseline, setEditBaseline] = useState("");
  const [editVersion, setEditVersion] = useState<{
    readonly path: string;
    readonly mtimeMs?: number;
    readonly sha256?: string;
  } | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [editConflict, setEditConflict] = useState<{
    readonly currentMtimeMs?: number;
    readonly currentSha256?: string;
    readonly message: string;
  } | null>(null);
  const [pendingDirtyNav, setPendingDirtyNav] = useState<
    | { readonly kind: "select-file"; readonly path: string }
    | {
        readonly kind: "open-external";
        readonly path: string;
        readonly opts?: {
          readonly startLine?: number;
          readonly endLine?: number;
          readonly jumpNonce?: number;
          readonly isRefresh?: boolean;
        };
      }
    | { readonly kind: "close-preview" }
    | null
  >(null);
  const isEditingRef = useRef(false);
  isEditingRef.current = isEditingFile;
  const isEditDirtyRef = useRef(false);
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const treeWidthRef = useRef(treeWidth);
  treeWidthRef.current = treeWidth;
  const lastDrawerToggleNonceRef = useRef(drawerToggleNonce);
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
  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const externalFileReqSeqRef = useRef(0);
  const externalDirReqSeqRef = useRef(0);
  const localJumpNonceRef = useRef(1_000_000);
  const copyExtTimerRef = useRef<number | null>(null);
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
  const expandedRef = useRef<Record<string, boolean>>(expanded);
  expandedRef.current = expanded;
  const contentRef = useRef<string | null>(content);
  contentRef.current = content;
  const loadedFileRef = useRef<{ path: string | null; hasContent: boolean }>({
    path: loadedFilePath,
    hasContent: content !== null || workspaceFileMeta !== null,
  });
  loadedFileRef.current = {
    path: loadedFilePath,
    hasContent: content !== null || workspaceFileMeta !== null,
  };
  const handledJumpNonceRef = useRef<number | null>(null);
  const handledTargetActionNonceRef = useRef<number | null>(null);
  const pendingJumpRevalidationNonceRef = useRef<number | null>(null);
  const [pendingJumpRevalidationNonce, setPendingJumpRevalidationNonce] =
    useState<number | null>(null);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const flashRafRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const prevActiveRef = useRef(active);
  const treeFetchInFlightRef = useRef(false);
  const fileFetchInFlightRef = useRef(false);
  const silentRevalidateInFlightRef = useRef(false);
  const pendingSilentRevalidateScopeRef = useRef<string | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const lastFocusRevalidateAtRef = useRef<number>(0);
  const fingerprintProbeInFlightRef = useRef(false);
  const treeRefreshGenRef = useRef(0);
  const fileRefreshGenRef = useRef(0);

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

  const activeExternalFile =
    externalFile && externalFile.scope === scopeKey ? externalFile : null;
  const isViewingExternalFile = activeExternalFile !== null;
  const isViewingExternalFileRef = useRef<boolean>(isViewingExternalFile);
  isViewingExternalFileRef.current = isViewingExternalFile;

  const selectedPath =
    selectedState && selectedState.scope === scopeKey
      ? selectedState.path
      : null;
  const selectedPathRef = useRef<string | null>(selectedPath);
  selectedPathRef.current = selectedPath;

  const activeViewerPath = isViewingExternalFile
    ? activeExternalFile.canonicalPath || activeExternalFile.requestedPath
    : selectedPath;
  const isBrowsingExternalDir = browseRoot !== null;
  const activeTreeNodes = isBrowsingExternalDir ? externalTree : tree;
  const activeExpanded = isBrowsingExternalDir ? externalExpanded : expanded;
  const activeLoadingDirs = isBrowsingExternalDir
    ? externalLoadingDirs
    : loadingDirs;

  const queryContextRef = useRef({
    bridge,
    active,
    missingWorkspaceContext,
    effectiveNodeId,
    workspaceId,
    effectiveSessionId,
    effectiveCwd,
    scopeKey,
  });
  queryContextRef.current = {
    bridge,
    active,
    missingWorkspaceContext,
    effectiveNodeId,
    workspaceId,
    effectiveSessionId,
    effectiveCwd,
    scopeKey,
  };
  const activeWorkspaceFileMeta =
    !isViewingExternalFile &&
    workspaceFileMeta &&
    workspaceFileMeta.scope === scopeKey &&
    workspaceFileMeta.path === selectedPath
      ? workspaceFileMeta
      : null;
  const activeFileBinary = isViewingExternalFile
    ? activeExternalFile.binary
    : Boolean(activeWorkspaceFileMeta?.binary);
  const activeFileOversized = isViewingExternalFile
    ? Boolean(activeExternalFile.oversized)
    : Boolean(activeWorkspaceFileMeta?.oversized);
  const activeFileSize = isViewingExternalFile
    ? activeExternalFile.size
    : (activeWorkspaceFileMeta?.size ?? 0);
  const activeFileMaxImageBytes = isViewingExternalFile
    ? activeExternalFile.maxImageBytes
    : activeWorkspaceFileMeta?.maxImageBytes;
  const activeFileMimeType = isViewingExternalFile
    ? activeExternalFile.mimeType
    : activeWorkspaceFileMeta?.mimeType;
  const activeFileImageBase64 = isViewingExternalFile
    ? activeExternalFile.imageBase64
    : activeWorkspaceFileMeta?.imageBase64;
  const activeFileTruncated = isViewingExternalFile
    ? activeExternalFile.truncated
    : Boolean(activeWorkspaceFileMeta?.truncated);
  const lines = useMemo(
    () => (content !== null ? content.split("\n") : []),
    [content],
  );
  const isMarkdownFile = isMarkdownFilePath(activeViewerPath);
  const canRenderMarkdownPreview =
    isMarkdownFile &&
    !loadingFile &&
    !fileError &&
    !activeFileBinary &&
    !activeFileOversized &&
    content !== null;
  const isMarkdownPreview =
    !isEditingFile && canRenderMarkdownPreview && markdownViewMode === "preview";
  const isSvgFile =
    isSvgFilePath(activeViewerPath) ||
    activeFileMimeType?.toLowerCase() === "image/svg+xml";
  const canRenderSvgPreview =
    isSvgFile &&
    !loadingFile &&
    !fileError &&
    !activeFileBinary &&
    !activeFileOversized &&
    content !== null;
  const isSvgPreview =
    !isEditingFile && canRenderSvgPreview && svgViewMode === "preview";
  const isRasterImageCandidate =
    !loadingFile &&
    !fileError &&
    !activeFileOversized &&
    activeFileBinary &&
    Boolean(activeFileMimeType) &&
    activeFileMimeType?.toLowerCase() !== "image/svg+xml" &&
    Boolean(activeFileImageBase64);
  const rasterImageDataUrl = useMemo(() => {
    if (
      !isRasterImageCandidate ||
      !activeFileMimeType ||
      !activeFileImageBase64
    ) {
      return null;
    }
    return buildSafeImageDataUrlFromMedia(
      activeFileMimeType,
      activeFileImageBase64,
    );
  }, [isRasterImageCandidate, activeFileMimeType, activeFileImageBase64]);
  const svgImageDataUrl = useMemo(() => {
    if (!isSvgPreview || content === null) return null;
    return buildSafeImageDataUrlFromMedia("image/svg+xml", content);
  }, [isSvgPreview, content]);
  const isImagePreviewActive = Boolean(rasterImageDataUrl) || isSvgPreview;
  const isOversizedImage = !loadingFile && !fileError && activeFileOversized;
  const isNonPreviewableBinary =
    !loadingFile &&
    !fileError &&
    !activeFileOversized &&
    activeFileBinary &&
    !rasterImageDataUrl;
  const activeMarkdownBaseDir = useMemo(() => {
    if (!activeViewerPath) return null;
    if (isViewingExternalFile) {
      return (
        activeExternalFile.parentDir ||
        dirnamePosixOrHost(activeViewerPath) ||
        null
      );
    }
    return dirnamePosixOrHost(activeViewerPath) || null;
  }, [activeViewerPath, isViewingExternalFile, activeExternalFile?.parentDir]);
  const markdownImageResolver = useMemo(
    () =>
      createMarkdownImageResolver({
        bridge,
        nodeId: effectiveNodeId,
        workspaceCwd: effectiveCwd,
        baseDir: activeMarkdownBaseDir,
        sessionId: effectiveSessionId,
      }),
    [
      bridge,
      effectiveNodeId,
      effectiveCwd,
      activeMarkdownBaseDir,
      effectiveSessionId,
    ],
  );
  const shouldHighlightSource =
    !isEditingFile &&
    content !== null &&
    !loadingFile &&
    !fileError &&
    !activeFileBinary &&
    !activeFileOversized &&
    !isMarkdownPreview &&
    !isSvgPreview;
  const { lines: highlightedLines } = useHighlightedCodeLines(
    shouldHighlightSource ? (content ?? "") : "",
    activeViewerPath,
    shouldHighlightSource,
  );
  const visibleRows = useMemo(
    () => flattenVisibleFileTree(activeTreeNodes, activeExpanded),
    [activeTreeNodes, activeExpanded],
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

  const openExternalBrowseDir = useCallback(
    async (
      dirPath: string,
      source: "external" | "additional" | "symlink" = "external",
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!bridge.listHostFiles) {
        const error = "当前宿主暂不支持外部目录浏览";
        setExternalTreeError(error);
        return { ok: false, error };
      }
      const reqSeq = ++externalDirReqSeqRef.current;
      const targetScope = scopeKeyRef.current;
      setTreeCollapsed(false);
      saveFilesTreeCollapsed(false);
      setLoadingExternalTree(true);
      setExternalTreeError(null);
      try {
        const res = await bridge.listHostFiles(effectiveNodeId, dirPath);
        if (
          !mountedRef.current ||
          externalDirReqSeqRef.current !== reqSeq ||
          scopeKeyRef.current !== targetScope
        ) {
          return { ok: false };
        }
        if (!res.ok || !res.listing) {
          const error = res.error || "加载外部目录失败";
          setExternalTreeError(error);
          setLoadingExternalTree(false);
          return { ok: false, error };
        }
        setBrowseRoot({
          dir: res.listing.dir,
          parentDir: res.listing.parentDir,
          home: res.listing.home,
          source,
          truncated: res.listing.truncated,
        });
        setExternalTree(hostEntriesToFileNodes(res.listing.entries));
        setExternalExpanded({});
        setExternalLoadingDirs({});
        setExternalTreeError(null);
        setLoadingExternalTree(false);
        return { ok: true };
      } catch (err) {
        if (
          !mountedRef.current ||
          externalDirReqSeqRef.current !== reqSeq ||
          scopeKeyRef.current !== targetScope
        ) {
          return { ok: false };
        }
        const error =
          err instanceof Error && err.message ? err.message : "加载外部目录失败";
        setExternalTreeError(error);
        setLoadingExternalTree(false);
        return { ok: false, error };
      }
    },
    [bridge, effectiveNodeId],
  );

  const returnToWorkspace = useCallback(() => {
    externalDirReqSeqRef.current += 1;
    setBrowseRoot(null);
    setExternalTree([]);
    setExternalExpanded({});
    setExternalLoadingDirs({});
    setLoadingExternalTree(false);
    setExternalTreeError(null);
  }, []);

  const applyLoadedExternalFile = useCallback(
    (
      requestedPath: string,
      file: HostFileReadData,
      opts?: {
        readonly startLine?: number;
        readonly endLine?: number;
        readonly jumpNonce?: number;
      },
    ) => {
      const targetScope = scopeKeyRef.current;
      fileRefreshGenRef.current += 1;
      setSelectedState(null);
      setWorkspaceFileMeta(null);
      setExternalActionError(null);
      setExternalFile({
        scope: targetScope,
        requestedPath,
        canonicalPath: file.path,
        parentDir: file.parentDir,
        binary: file.binary,
        truncated: file.truncated,
        size: file.size,
        ...(file.mimeType ? { mimeType: file.mimeType } : {}),
        ...(file.imageBase64 ? { imageBase64: file.imageBase64 } : {}),
        ...(file.oversized ? { oversized: true } : {}),
        ...(file.maxImageBytes !== undefined
          ? { maxImageBytes: file.maxImageBytes }
          : {}),
        ...(opts?.startLine !== undefined ? { startLine: opts.startLine } : {}),
        ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
        ...(opts?.jumpNonce !== undefined ? { jumpNonce: opts.jumpNonce } : {}),
      });
      setContent(file.binary || file.oversized ? null : file.text);
      setLoadedFilePath(file.path);
      setFileError(null);
      setLoadingFile(false);
      setRefreshingFile(false);
    },
    [],
  );

  const executeOpenExternalFile = useCallback(
    async (
      targetPath: string,
      opts?: {
        readonly startLine?: number;
        readonly endLine?: number;
        readonly jumpNonce?: number;
        readonly isRefresh?: boolean;
      },
    ): Promise<void> => {
      const targetScope = scopeKeyRef.current;
      const reqSeq = ++externalFileReqSeqRef.current;
      fileRefreshGenRef.current += 1;
      setSelectedState(null);
      setWorkspaceFileMeta(null);
      setExternalActionError(null);
      setExternalFile((prev) => {
        const keepMeta =
          opts?.isRefresh &&
          prev &&
          prev.scope === targetScope &&
          (prev.canonicalPath === targetPath ||
            prev.requestedPath === targetPath);
        return {
          scope: targetScope,
          requestedPath: targetPath,
          canonicalPath: keepMeta ? prev.canonicalPath : targetPath,
          parentDir: keepMeta ? prev.parentDir : "",
          binary: keepMeta ? prev.binary : false,
          truncated: keepMeta ? prev.truncated : false,
          size: keepMeta ? prev.size : 0,
          ...(keepMeta && prev.mimeType ? { mimeType: prev.mimeType } : {}),
          ...(keepMeta && prev.imageBase64
            ? { imageBase64: prev.imageBase64 }
            : {}),
          ...(keepMeta && prev.oversized ? { oversized: true } : {}),
          ...(keepMeta && prev.maxImageBytes !== undefined
            ? { maxImageBytes: prev.maxImageBytes }
            : {}),
          ...(opts?.startLine !== undefined
            ? { startLine: opts.startLine }
            : {}),
          ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
          ...(opts?.jumpNonce !== undefined
            ? { jumpNonce: opts.jumpNonce }
            : {}),
        };
      });
      if (opts?.isRefresh) {
        setRefreshingFile(true);
      } else {
        setContent(null);
        setLoadedFilePath(null);
        setLoadingFile(true);
      }
      setFileError(null);

      if (!bridge.readHostFile) {
        setLoadingFile(false);
        setRefreshingFile(false);
        setFileError("当前宿主暂不支持外部文件预览");
        return;
      }

      try {
        const res = await bridge.readHostFile(effectiveNodeId, targetPath, {
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          includeMedia: true,
        });
        if (
          !mountedRef.current ||
          externalFileReqSeqRef.current !== reqSeq ||
          scopeKeyRef.current !== targetScope
        ) {
          return;
        }
        if (!res.ok || !res.file) {
          setContent(null);
          setLoadedFilePath(null);
          setFileError(res.error || "读取外部文件失败");
          setLoadingFile(false);
          setRefreshingFile(false);
          return;
        }
        applyLoadedExternalFile(targetPath, res.file, opts);
      } catch (err) {
        if (
          !mountedRef.current ||
          externalFileReqSeqRef.current !== reqSeq ||
          scopeKeyRef.current !== targetScope
        ) {
          return;
        }
        setContent(null);
        setLoadedFilePath(null);
        setFileError(
          err instanceof Error && err.message ? err.message : "读取外部文件失败",
        );
        setLoadingFile(false);
        setRefreshingFile(false);
      }
    },
    [bridge, effectiveNodeId, effectiveCwd, applyLoadedExternalFile],
  );

  const openExternalFile = useCallback(
    async (
      targetPath: string,
      opts?: {
        readonly startLine?: number;
        readonly endLine?: number;
        readonly jumpNonce?: number;
        readonly isRefresh?: boolean;
        readonly force?: boolean;
      },
    ): Promise<void> => {
      if (!opts?.isRefresh && !opts?.force && isEditDirtyRef.current) {
        setPendingDirtyNav({
          kind: "open-external",
          path: targetPath,
          opts,
        });
        return;
      }
      await executeOpenExternalFile(targetPath, opts);
    },
    [executeOpenExternalFile],
  );

  const executeSelectFile = useCallback(
    (path: string) => {
      externalFileReqSeqRef.current += 1;
      setExternalFile(null);
      setLocalWorkspaceJump(null);
      setExternalActionError(null);
      setSelectedState({ scope: scopeKey, path });
    },
    [scopeKey],
  );

  const handleSelectFile = useCallback(
    (path: string, opts?: { readonly force?: boolean }) => {
      if (
        !opts?.force &&
        isEditDirtyRef.current &&
        (isViewingExternalFileRef.current || path !== selectedPathRef.current)
      ) {
        setPendingDirtyNav({ kind: "select-file", path });
        return;
      }
      executeSelectFile(path);
    },
    [executeSelectFile],
  );

  const handleSelectTreeFileNode = useCallback(
    (node: WorkspaceFileNode) => {
      if (browseRoot !== null) {
        void openExternalFile(node.resolvedPath ?? node.path);
        return;
      }
      if (node.externalSymlink && node.resolvedPath) {
        void openExternalFile(node.resolvedPath);
        return;
      }
      handleSelectFile(node.path);
    },
    [browseRoot, openExternalFile, handleSelectFile],
  );

  const handleRefreshTree = useCallback(() => {
    if (browseRoot !== null) {
      void openExternalBrowseDir(browseRoot.dir, browseRoot.source);
      return;
    }
    treeRefreshGenRef.current += 1;
    fileRefreshGenRef.current += 1;
    pendingSilentRevalidateScopeRef.current = null;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    treeCache.delete(scopeKey);
    expandedCache.delete(scopeKey);
    staleScopes.delete(scopeKey);
    invalidateScopeFileContentCache(scopeKey);
    setReloadTick((n) => n + 1);
    if (
      !isEditDirtyRef.current &&
      selectedPathRef.current &&
      !isViewingExternalFileRef.current
    ) {
      setFileReloadTick((n) => n + 1);
    }
  }, [browseRoot, openExternalBrowseDir, scopeKey]);

  const activeHostOffline = Boolean(
    effectiveNodeId &&
      snapshot?.hosts.find((h) => h.id === effectiveNodeId)?.status === "offline",
  );
  const canEditFile = isWorkspaceFileEditable({
    hasWriteApi: typeof bridge.writeWorkspaceFile === "function",
    isViewingExternalFile,
    selectedPath,
    effectiveCwd,
    hostOffline: activeHostOffline,
    loadingFile,
    fileError,
    content: activeFileBinary || activeFileOversized ? null : content,
  });
  const isEditDirty = isEditingFile && editDraft !== editBaseline;
  isEditDirtyRef.current = isEditDirty;

  useEffect(() => {
    if (!isEditDirty && pendingDirtyNav !== null) {
      setPendingDirtyNav(null);
    }
  }, [isEditDirty, pendingDirtyNav]);

  const exitEditMode = useCallback(() => {
    isEditDirtyRef.current = false;
    setIsEditingFile(false);
    setEditError(null);
    setEditConflict(null);
    setPendingDirtyNav(null);
  }, []);

  const enterEditMode = useCallback(() => {
    if (!canEditFile || !selectedPath || content === null) return;
    clearSelectionState();
    const initialText = content;
    setEditBaseline(initialText);
    setEditDraft(initialText);
    setEditError(null);
    setEditConflict(null);
    setPendingDirtyNav(null);
    setIsEditingFile(true);
    const capturedPath = selectedPath;
    const capturedScope = scopeKeyRef.current;
    if (editVersion?.path !== capturedPath) {
      setEditVersion(null);
      void computeUtf8Sha256Hex(initialText).then((sha256) => {
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== capturedScope ||
          selectedPathRef.current !== capturedPath
        ) {
          return;
        }
        if (sha256) {
          setEditVersion((cur) =>
            cur && cur.path === capturedPath ? cur : { path: capturedPath, sha256 },
          );
        }
      });
    }
    window.requestAnimationFrame(() => {
      editorTextareaRef.current?.focus({ preventScroll: true });
    });
  }, [canEditFile, selectedPath, content, clearSelectionState, editVersion?.path]);

  const handleRevertEdit = useCallback(() => {
    setEditDraft(editBaseline);
    setEditError(null);
    setEditConflict(null);
    setPendingDirtyNav(null);
  }, [editBaseline]);

  const handleSaveEdit = useCallback(
    async (opts?: { readonly forceOverwrite?: boolean }) => {
      if (
        !bridge.writeWorkspaceFile ||
        !selectedPath ||
        !effectiveCwd ||
        savingEdit
      ) {
        return;
      }
      setSavingEdit(true);
      setEditError(null);
      const capturedScope = scopeKeyRef.current;
      const capturedPath = selectedPath;
      const nextContent = editDraft;
      let expectedMtimeMs: number | undefined;
      let expectedSha256: string | undefined;
      if (opts?.forceOverwrite) {
        expectedMtimeMs = editConflict?.currentMtimeMs;
        expectedSha256 = editConflict?.currentSha256;
      } else if (editVersion?.path === capturedPath) {
        expectedMtimeMs = editVersion.mtimeMs;
        expectedSha256 = editVersion.sha256;
      } else {
        expectedSha256 = await computeUtf8Sha256Hex(editBaseline);
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== capturedScope ||
          selectedPathRef.current !== capturedPath
        ) {
          if (mountedRef.current) setSavingEdit(false);
          return;
        }
      }

      try {
        const res = await bridge.writeWorkspaceFile(
          effectiveNodeId,
          {
            cwd: effectiveCwd,
            path: capturedPath,
            content: nextContent,
            ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
            ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
          },
          {
            hostId: effectiveNodeId,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          },
        );
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== capturedScope ||
          selectedPathRef.current !== capturedPath
        ) {
          return;
        }
        if (!res.ok || !res.result) {
          if (res.code === "FILE_CONFLICT") {
            setEditConflict({
              ...(res.currentMtimeMs !== undefined
                ? { currentMtimeMs: res.currentMtimeMs }
                : {}),
              ...(res.currentSha256 !== undefined
                ? { currentSha256: res.currentSha256 }
                : {}),
              message:
                res.error || "文件已被外部修改，请刷新后再保存或强制覆盖",
            });
            setEditError(null);
          } else {
            setEditConflict(null);
            setEditError(res.error || "保存文件失败");
          }
          return;
        }

        const contentKey = `${capturedScope}::${capturedPath}`;
        fileMediaCache.delete(contentKey);
        const updatedTextMeta: WorkspaceFileTextMeta = {
          truncated: false,
          size: res.result.sizeBytes,
          ...(isSvgFilePath(capturedPath) ? { mimeType: "image/svg+xml" } : {}),
        };
        setBoundedCache(
          fileContentCache,
          contentKey,
          nextContent,
          MAX_FILE_CONTENT_CACHE_ENTRIES,
        );
        setBoundedCache(
          fileTextMetaCache,
          contentKey,
          updatedTextMeta,
          MAX_FILE_CONTENT_CACHE_ENTRIES,
        );
        setContent(nextContent);
        setWorkspaceFileMeta({
          scope: capturedScope,
          path: capturedPath,
          binary: false,
          truncated: false,
          size: res.result.sizeBytes,
          ...(updatedTextMeta.mimeType
            ? { mimeType: updatedTextMeta.mimeType }
            : {}),
        });
        setLoadedFilePath(capturedPath);
        setEditBaseline(nextContent);
        setEditDraft(nextContent);
        setEditVersion({
          path: capturedPath,
          mtimeMs: res.result.mtimeMs,
          sha256: res.result.sha256,
        });
        setEditConflict(null);
        setEditError(null);
        setPendingDirtyNav(null);
        emitInfoToast(`已保存 ${getBasename(capturedPath)}，改动已同步`);
        onFileSelfEdited?.({
          path: capturedPath,
          cwd: effectiveCwd,
          nodeId: effectiveNodeId,
          sizeBytes: res.result.sizeBytes,
          mtimeMs: res.result.mtimeMs,
          sha256: res.result.sha256,
        });
      } catch (err) {
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== capturedScope ||
          selectedPathRef.current !== capturedPath
        ) {
          return;
        }
        setEditError(
          err instanceof Error && err.message ? err.message : "保存文件失败",
        );
      } finally {
        if (mountedRef.current) {
          setSavingEdit(false);
        }
      }
    },
    [
      bridge,
      selectedPath,
      effectiveCwd,
      effectiveNodeId,
      effectiveSessionId,
      savingEdit,
      editDraft,
      editBaseline,
      editVersion,
      editConflict,
      onFileSelfEdited,
    ],
  );

  const handleRefreshFile = useCallback(
    (opts?: { readonly force?: boolean }) => {
      if (!opts?.force && isEditDirtyRef.current) return;
      if (activeExternalFile) {
        void openExternalFile(
          activeExternalFile.canonicalPath || activeExternalFile.requestedPath,
          { isRefresh: true, force: true },
        );
        return;
      }
      if (!selectedPath) return;
      fileRefreshGenRef.current += 1;
      const key = `${scopeKey}::${selectedPath}`;
      fileContentCache.delete(key);
      fileTextMetaCache.delete(key);
      fileMediaCache.delete(key);
      setFileReloadTick((n) => n + 1);
    },
    [activeExternalFile, openExternalFile, scopeKey, selectedPath],
  );

  const handleSubmitPathInput = useCallback(async () => {
    const parsed = parseUserPathInput(pathInput);
    if (!parsed) {
      setPathInputError("请输入有效的文件或目录路径（支持绝对路径、~/ 或 file://）");
      return;
    }
    const targetScope = scopeKeyRef.current;
    setPathInputError(null);
    setPathInputBusy(true);
    try {
      // If the path resolves cleanly inside the active workspace, open as a workspace file.
      if (!parsed.isExplicitDir && effectiveCwd) {
        const resolved = resolveFileRefForWorkspace(
          parsed.rawPath,
          effectiveCwd,
        );
        if (resolved.kind === "workspace") {
          setPathBarOpen(false);
          setPathInput("");
          returnToWorkspace();
          handleSelectFile(resolved.relativePath);
          if (parsed.startLine !== undefined) {
            localJumpNonceRef.current += 1;
            setLocalWorkspaceJump({
              scope: scopeKey,
              path: resolved.relativePath,
              startLine: parsed.startLine,
              ...(parsed.endLine !== undefined
                ? { endLine: parsed.endLine }
                : {}),
              nonce: localJumpNonceRef.current,
            });
          } else {
            setLocalWorkspaceJump(null);
          }
          return;
        }
      }

      if (parsed.isExplicitDir) {
        const dirRes = await openExternalBrowseDir(parsed.rawPath, "external");
        if (!mountedRef.current || scopeKeyRef.current !== targetScope) {
          return;
        }
        if (dirRes.ok) {
          setPathBarOpen(false);
          setPathInput("");
        } else if (dirRes.error) {
          setPathInputError(dirRes.error);
        }
        return;
      }

      if (!bridge.readHostFile) {
        setPathInputError("当前宿主暂不支持外部文件预览");
        return;
      }

      const reqSeq = ++externalFileReqSeqRef.current;
      const fileRes = await bridge.readHostFile(
        effectiveNodeId,
        parsed.rawPath,
        {
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          includeMedia: true,
        },
      );
      if (
        !mountedRef.current ||
        scopeKeyRef.current !== targetScope ||
        externalFileReqSeqRef.current !== reqSeq
      ) {
        return;
      }
      if (fileRes.ok && fileRes.file) {
        localJumpNonceRef.current += 1;
        applyLoadedExternalFile(parsed.rawPath, fileRes.file, {
          ...(parsed.startLine !== undefined
            ? { startLine: parsed.startLine }
            : {}),
          ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
          jumpNonce: localJumpNonceRef.current,
        });
        setPathBarOpen(false);
        setPathInput("");
        return;
      }

      if (fileRes.code === "NOT_A_FILE") {
        const dirRes = await openExternalBrowseDir(parsed.rawPath, "external");
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== targetScope ||
          externalFileReqSeqRef.current !== reqSeq
        ) {
          return;
        }
        if (dirRes.ok) {
          setPathBarOpen(false);
          setPathInput("");
          return;
        }
        if (dirRes.error) {
          setPathInputError(dirRes.error);
          return;
        }
        return;
      }

      setPathInputError(fileRes.error || "无法打开该路径");
    } finally {
      if (mountedRef.current) setPathInputBusy(false);
    }
  }, [
    pathInput,
    effectiveCwd,
    effectiveNodeId,
    scopeKey,
    bridge,
    returnToWorkspace,
    handleSelectFile,
    openExternalBrowseDir,
    applyLoadedExternalFile,
  ]);

  const handlePickLocalFile = useCallback(async () => {
    if (!effectiveIsLocalHost || !bridge.pickFile) return;
    const targetScope = scopeKeyRef.current;
    setPathInputError(null);
    const res = await bridge.pickFile(effectiveNodeId, {
      defaultPath: browseRoot?.dir ?? effectiveCwd,
      title: "选择要预览的文件",
    });
    if (!mountedRef.current || scopeKeyRef.current !== targetScope) {
      return;
    }
    if (!res.ok) {
      if (res.error) setPathInputError(res.error);
      return;
    }
    if (!res.path) return;
    if (effectiveCwd) {
      const resolved = resolveFileRefForWorkspace(res.path, effectiveCwd);
      if (resolved.kind === "workspace") {
        returnToWorkspace();
        handleSelectFile(resolved.relativePath);
        setPathBarOpen(false);
        setPathInput("");
        return;
      }
    }
    setPathBarOpen(false);
    setPathInput("");
    void openExternalFile(res.path);
  }, [
    effectiveIsLocalHost,
    bridge,
    effectiveNodeId,
    browseRoot?.dir,
    effectiveCwd,
    returnToWorkspace,
    handleSelectFile,
    openExternalFile,
  ]);

  const handleCopyExternalPath = useCallback((targetPath: string) => {
    void writeClipboardText(targetPath);
    setCopiedExternalPath(true);
    if (copyExtTimerRef.current !== null) {
      window.clearTimeout(copyExtTimerRef.current);
    }
    copyExtTimerRef.current = window.setTimeout(() => {
      setCopiedExternalPath(false);
      copyExtTimerRef.current = null;
    }, 1500);
  }, []);

  const handleOpenExternalWithSystemApp = useCallback(
    async (canonicalPath: string) => {
      if (!effectiveIsLocalHost || !canonicalPath.trim()) return;
      setExternalActionError(null);
      const res = await openLocalDirectory(canonicalPath);
      if (!res.ok && mountedRef.current) {
        setExternalActionError(res.error || "无法用系统应用打开该文件");
      }
    },
    [effectiveIsLocalHost],
  );

  const runSilentRevalidation = useCallback((expectedScopeKey?: string) => {
    const ctx = queryContextRef.current;
    if (!mountedRef.current || !ctx.active || ctx.missingWorkspaceContext) {
      return;
    }
    const targetScopeKey = ctx.scopeKey;
    if (expectedScopeKey && expectedScopeKey !== targetScopeKey) return;

    if (
      treeFetchInFlightRef.current ||
      fileFetchInFlightRef.current ||
      silentRevalidateInFlightRef.current
    ) {
      pendingSilentRevalidateScopeRef.current = targetScopeKey;
      return;
    }

    silentRevalidateInFlightRef.current = true;
    staleScopes.delete(targetScopeKey);

    const capturedTreeGen = treeRefreshGenRef.current;
    const capturedFileGen = fileRefreshGenRef.current;
    const plan = planFilesSilentRevalidation({
      expanded: expandedRef.current,
      selectedPath: isViewingExternalFileRef.current
        ? null
        : selectedPathRef.current,
      focusedFileTarget: focusedFileTargetRef.current,
      handledJumpNonce: handledJumpNonceRef.current,
    });
    const capturedSelectedPath = isViewingExternalFileRef.current
      ? null
      : plan.filePathToRead;
    const initialExpandedPaths = plan.expandedPaths;
    const waitJumpNonce = plan.waitForJumpNonce;
    const fetchedDirs = new Set<string>(initialExpandedPaths);

    if (waitJumpNonce !== null) {
      pendingJumpRevalidationNonceRef.current = waitJumpNonce;
      setPendingJumpRevalidationNonce(waitJumpNonce);
    }

    const isTreeStale = () =>
      !mountedRef.current ||
      queryContextRef.current.scopeKey !== targetScopeKey ||
      treeRefreshGenRef.current !== capturedTreeGen;

    const isFileStale = () =>
      !mountedRef.current ||
      queryContextRef.current.scopeKey !== targetScopeKey ||
      fileRefreshGenRef.current !== capturedFileGen ||
      selectedPathRef.current !== capturedSelectedPath;

    invalidateScopeFileContentCache(targetScopeKey);

    const treeTask = fetchTreeWithExpandedDirs({
      bridge: ctx.bridge,
      nodeId: ctx.effectiveNodeId,
      sessionId: ctx.effectiveSessionId,
      cwd: ctx.effectiveCwd,
      expandedPaths: initialExpandedPaths,
      isStale: isTreeStale,
    })
      .then((mergedTree) => {
        if (!mergedTree || isTreeStale()) return;
        const hydratedTree = preserveNewlyExpandedChildren(
          mergedTree,
          treeStateRef.current,
          expandedRef.current,
          fetchedDirs,
        );
        const nextExpanded = mergeExpandedDirectories(
          expandedRef.current,
          hydratedTree,
        );

        setBoundedCache(
          treeCache,
          targetScopeKey,
          hydratedTree,
          MAX_TREE_CACHE_ENTRIES,
        );
        setBoundedCache(
          expandedCache,
          targetScopeKey,
          nextExpanded,
          MAX_TREE_CACHE_ENTRIES,
        );

        if (!areFileTreesEqual(treeStateRef.current, hydratedTree)) {
          setTree(hydratedTree);
        }
        if (!areExpandedMapsEqual(expandedRef.current, nextExpanded)) {
          setExpanded(nextExpanded);
        }
        setTreeError(null);
      })
      .catch(() => {
        // Keep existing visible tree intact on transient silent revalidation failure
      });

    const fileTask =
      capturedSelectedPath && !isEditingRef.current
        ? readWorkspaceFileWithMedia(
            ctx.bridge,
            ctx.effectiveNodeId,
            capturedSelectedPath,
            ctx.effectiveSessionId,
            ctx.effectiveCwd,
          )
            .then((detail) => {
              if (isFileStale() || isEditingRef.current || detail === null) {
                return;
              }
              const contentKey = `${targetScopeKey}::${capturedSelectedPath}`;
              if (detail.binary || detail.oversized) {
                fileContentCache.delete(contentKey);
                fileTextMetaCache.delete(contentKey);
                setBoundedCache(
                  fileMediaCache,
                  contentKey,
                  detail,
                  MAX_FILE_MEDIA_CACHE_ENTRIES,
                );
                setContent(null);
                setWorkspaceFileMeta({
                  scope: targetScopeKey,
                  path: capturedSelectedPath,
                  binary: detail.binary,
                  truncated: detail.truncated,
                  size: detail.size,
                  ...(detail.mimeType ? { mimeType: detail.mimeType } : {}),
                  ...(detail.imageBase64
                    ? { imageBase64: detail.imageBase64 }
                    : {}),
                  ...(detail.oversized ? { oversized: true } : {}),
                  ...(detail.maxImageBytes !== undefined
                    ? { maxImageBytes: detail.maxImageBytes }
                    : {}),
                });
                setLoadedFilePath(capturedSelectedPath);
                setFileError(null);
                setPopover(null);
                return;
              }
              if (detail.text === null) {
                return;
              }
              const nextText = detail.text;
              fileMediaCache.delete(contentKey);
              setBoundedCache(
                fileContentCache,
                contentKey,
                nextText,
                MAX_FILE_CONTENT_CACHE_ENTRIES,
              );
              setBoundedCache(
                fileTextMetaCache,
                contentKey,
                {
                  truncated: detail.truncated,
                  size: detail.size,
                  ...(detail.mimeType ? { mimeType: detail.mimeType } : {}),
                },
                MAX_FILE_CONTENT_CACHE_ENTRIES,
              );
              setWorkspaceFileMeta({
                scope: targetScopeKey,
                path: capturedSelectedPath,
                binary: false,
                truncated: detail.truncated,
                size: detail.size,
                ...(detail.mimeType ? { mimeType: detail.mimeType } : {}),
              });
              const reconciled = reconcileSilentFileContent(
                contentRef.current,
                nextText,
              );
              if (!reconciled.changed) {
                setFileError(null);
                return;
              }
              setContent(reconciled.content);
              setLoadedFilePath(capturedSelectedPath);
              setFileError(null);
              setPopover(null);
              const currentRange = lineRangeRef.current;
              if (currentRange) {
                const newLineCount = Math.max(
                  1,
                  reconciled.content.split("\n").length,
                );
                const clampedAnchor = Math.max(
                  1,
                  Math.min(currentRange.anchor, newLineCount),
                );
                const clampedFocus = Math.max(
                  1,
                  Math.min(currentRange.focus, newLineCount),
                );
                if (
                  clampedAnchor !== currentRange.anchor ||
                  clampedFocus !== currentRange.focus
                ) {
                  const clamped = { anchor: clampedAnchor, focus: clampedFocus };
                  lineRangeRef.current = clamped;
                  setLineRange(clamped);
                }
              }
            })
            .catch((err: unknown) => {
              if (isFileStale()) return;
              if (isFileNotFoundError(err)) {
                setContent(null);
                setWorkspaceFileMeta(null);
                setLoadedFilePath(null);
                setPopover(null);
                setFileError(
                  err instanceof Error && err.message
                    ? err.message
                    : "文件已被删除或不存在",
                );
              }
            })
            .finally(() => {
              if (waitJumpNonce !== null) {
                if (pendingJumpRevalidationNonceRef.current === waitJumpNonce) {
                  pendingJumpRevalidationNonceRef.current = null;
                }
                setPendingJumpRevalidationNonce((cur) =>
                  cur === waitJumpNonce ? null : cur,
                );
              }
            })
        : Promise.resolve();

    void Promise.all([treeTask, fileTask]).finally(() => {
      silentRevalidateInFlightRef.current = false;
      const pendingScope = pendingSilentRevalidateScopeRef.current;
      if (
        pendingScope &&
        pendingScope === queryContextRef.current.scopeKey &&
        mountedRef.current &&
        queryContextRef.current.active &&
        !treeFetchInFlightRef.current &&
        !fileFetchInFlightRef.current
      ) {
        pendingSilentRevalidateScopeRef.current = null;
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
        }
        debounceTimerRef.current = window.setTimeout(() => {
          debounceTimerRef.current = null;
          if (mountedRef.current) {
            runSilentRevalidation(pendingScope);
          }
        }, FILES_AUTO_REFRESH_DEBOUNCE_MS);
      }
    });
  }, []);

  const scheduleSilentRevalidation = useCallback(
    (expectedScopeKey: string) => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        runSilentRevalidation(expectedScopeKey);
      }, FILES_AUTO_REFRESH_DEBOUNCE_MS);
    },
    [runSilentRevalidation],
  );

  const handleToggleTree = useCallback(() => {
    setDragging(false);
    dragStartRef.current = null;
    setTreeCollapsed((prev) => {
      const next = !prev;
      saveFilesTreeCollapsed(next);
      return next;
    });
  }, []);

  const handleCollapseAllDirs = useCallback(() => {
    if (browseRoot !== null) {
      setExternalExpanded({});
      return;
    }
    setExpanded({});
    setBoundedCache(expandedCache, scopeKey, {}, MAX_TREE_CACHE_ENTRIES);
  }, [browseRoot, scopeKey]);

  const handleMarkdownOpenFile = useCallback(
    (ref: ParsedFileReference) => {
      const nextNonce = ++localJumpNonceRef.current;
      const target = buildFocusedFileTarget(ref, effectiveCwd, nextNonce, {
        baseDir: activeMarkdownBaseDir,
      });
      if (target.external) {
        void openExternalFile(target.path, {
          ...(target.startLine !== undefined
            ? { startLine: target.startLine }
            : {}),
          ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
          jumpNonce: target.nonce,
        });
        return;
      }
      handleSelectFile(target.path);
      setLocalWorkspaceJump({
        scope: scopeKey,
        path: target.path,
        ...(target.startLine !== undefined
          ? { startLine: target.startLine }
          : {}),
        ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
        nonce: target.nonce,
      });
    },
    [
      effectiveCwd,
      activeMarkdownBaseDir,
      openExternalFile,
      handleSelectFile,
      scopeKey,
    ],
  );

  const executeClosePreview = useCallback(() => {
    const prevPath = activeViewerPath;
    externalFileReqSeqRef.current += 1;
    clearSelectionState();
    setDragging(false);
    dragStartRef.current = null;
    setSelectedState(null);
    setWorkspaceFileMeta(null);
    setExternalFile(null);
    setLocalWorkspaceJump(null);
    setExternalActionError(null);
    setLightboxImage(null);
    setContent(null);
    setLoadedFilePath(null);
    setFileError(null);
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
  }, [activeViewerPath, clearSelectionState]);

  const closePreview = useCallback(
    (opts?: { readonly force?: boolean }) => {
      if (!opts?.force && isEditDirtyRef.current) {
        setPendingDirtyNav({ kind: "close-preview" });
        return;
      }
      executeClosePreview();
    },
    [executeClosePreview],
  );

  const confirmPendingDirtyNavigation = useCallback(() => {
    const nav = pendingDirtyNav;
    if (!nav) return;
    setPendingDirtyNav(null);
    isEditDirtyRef.current = false;
    setIsEditingFile(false);
    setEditError(null);
    setEditConflict(null);
    if (nav.kind === "select-file") {
      executeSelectFile(nav.path);
    } else if (nav.kind === "open-external") {
      void executeOpenExternalFile(nav.path, nav.opts);
    } else if (nav.kind === "close-preview") {
      executeClosePreview();
    }
  }, [
    executeClosePreview,
    executeOpenExternalFile,
    executeSelectFile,
    pendingDirtyNav,
  ]);

  useEffect(() => {
    if (drawerToggleNonce === lastDrawerToggleNonceRef.current) return;
    lastDrawerToggleNonceRef.current = drawerToggleNonce;
    if (drawerToggleNonce > 0 && active && activeViewerPath !== null) {
      handleToggleTree();
    }
  }, [drawerToggleNonce, active, activeViewerPath, handleToggleTree]);

  useEffect(() => {
    clearSelectionState();
    isEditDirtyRef.current = false;
    setIsEditingFile(false);
    setEditError(null);
    setEditConflict(null);
    setEditVersion(null);
    setPendingDirtyNav(null);
    setSavingEdit(false);
    setLightboxImage(null);
  }, [activeViewerPath, scopeKey, isViewingExternalFile, clearSelectionState]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (restoreFocusRafRef.current !== null) {
        window.cancelAnimationFrame(restoreFocusRafRef.current);
      }
      if (flashTimerRef.current !== undefined) {
        window.clearTimeout(flashTimerRef.current);
      }
      if (flashRafRef.current !== null) {
        window.cancelAnimationFrame(flashRafRef.current);
      }
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (copyExtTimerRef.current !== null) {
        window.clearTimeout(copyExtTimerRef.current);
        copyExtTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOpenPathEvent = () => {
      setTreeCollapsed(false);
      saveFilesTreeCollapsed(false);
      setPathBarOpen(true);
      setPathInputError(null);
      window.requestAnimationFrame(() => {
        pathInputRef.current?.focus({ preventScroll: true });
        pathInputRef.current?.select();
      });
    };
    window.addEventListener("metis:files-open-path", onOpenPathEvent);
    return () => {
      window.removeEventListener("metis:files-open-path", onOpenPathEvent);
    };
  }, []);

  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    treeRefreshGenRef.current += 1;
    fileRefreshGenRef.current += 1;
    externalFileReqSeqRef.current += 1;
    externalDirReqSeqRef.current += 1;
    pendingSilentRevalidateScopeRef.current = null;
    pendingJumpRevalidationNonceRef.current = null;
    setPendingJumpRevalidationNonce(null);
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    handledJumpNonceRef.current = null;
    handledTargetActionNonceRef.current = null;
    selectedPathRef.current = null;
    contentRef.current = null;
    setSelectedState(null);
    setWorkspaceFileMeta(null);
    setExternalFile(null);
    setLocalWorkspaceJump(null);
    setExternalActionError(null);
    setLightboxImage(null);
    setBrowseRoot(null);
    setExternalTree([]);
    setExternalExpanded({});
    setExternalLoadingDirs({});
    setLoadingExternalTree(false);
    setExternalTreeError(null);
    setFocusedPath(null);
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
    pendingJumpRevalidationNonceRef.current = null;
    setPendingJumpRevalidationNonce(null);
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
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
      if (!isViewingExternalFileRef.current) {
        setContent(null);
        setWorkspaceFileMeta(null);
        setLoadedFilePath(null);
      }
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
        const ft = focusedFileTargetRef.current;
        const jumpPath =
          ft && !ft.external && !ft.browseDir && !ft.focusPathInput
            ? ft.path
            : undefined;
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
        treeStateRef.current = cachedNodes;
        expandedRef.current = restoredExpanded;
        setTree(cachedNodes);
        setExpanded(restoredExpanded);
        setLoadingDirs({});
        setTreeError(null);
        setLoadingTree(false);
        setRefreshingTree(false);
        return;
      }
      if (!active) {
        setRefreshingTree(false);
        return;
      }
    }
    let alive = true;
    const keepVisibleWhileRefreshing =
      isManualRefresh && treeStateRef.current.length > 0;
    const expandedPathsToFetch = keepVisibleWhileRefreshing
      ? Object.keys(expandedRef.current).filter((p) => expandedRef.current[p])
      : [];
    const fetchedDirs = new Set<string>(expandedPathsToFetch);
    treeFetchInFlightRef.current = true;
    staleScopes.delete(scopeKey);
    if (keepVisibleWhileRefreshing) {
      setRefreshingTree(true);
    } else {
      treeStateRef.current = [];
      expandedRef.current = {};
      setTree([]);
      setExpanded({});
      setLoadingTree(true);
    }
    setTreeError(null);
    setLoadingDirs({});

    const loadPromise = keepVisibleWhileRefreshing
      ? fetchTreeWithExpandedDirs({
          bridge,
          nodeId: effectiveNodeId,
          sessionId: effectiveSessionId,
          cwd: effectiveCwd,
          expandedPaths: expandedPathsToFetch,
          isStale: () => !alive,
        })
      : bridge.getWorkspaceFiles(
          effectiveNodeId,
          "",
          effectiveSessionId,
          buildFilesRequestOpts(effectiveNodeId, effectiveCwd, true),
        );

    void loadPromise
      .then((nodes) => {
        if (!alive || !nodes) return;
        staleScopes.delete(scopeKey);
        const finalTree = keepVisibleWhileRefreshing
          ? preserveNewlyExpandedChildren(
              nodes,
              treeStateRef.current,
              expandedRef.current,
              fetchedDirs,
            )
          : nodes;
        const nextExpanded = keepVisibleWhileRefreshing
          ? mergeExpandedDirectories(expandedRef.current, finalTree)
          : collectInitialDirs(finalTree);
        if (!keepVisibleWhileRefreshing) {
          const ft = focusedFileTargetRef.current;
          const jumpPath =
            ft && !ft.external && !ft.browseDir && !ft.focusPathInput
              ? ft.path
              : undefined;
          if (jumpPath) {
            for (const dir of getAncestorDirPaths(jumpPath)) {
              nextExpanded[dir] = true;
            }
          }
        }
        setBoundedCache(treeCache, scopeKey, finalTree, MAX_TREE_CACHE_ENTRIES);
        setTree(finalTree);
        setBoundedCache(
          expandedCache,
          scopeKey,
          nextExpanded,
          MAX_TREE_CACHE_ENTRIES,
        );
        setExpanded(nextExpanded);
        setLoadingTree(false);
        setRefreshingTree(false);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        if (!keepVisibleWhileRefreshing) {
          setTree([]);
          setExpanded({});
          setSelectedState(null);
          if (!isViewingExternalFileRef.current) {
            setLoadedFilePath(null);
          }
        }
        setTreeError(
          err instanceof Error && err.message
            ? err.message
            : "加载工作区文件列表失败",
        );
        setLoadingTree(false);
        setRefreshingTree(false);
      })
      .finally(() => {
        if (!alive) return;
        treeFetchInFlightRef.current = false;
        const pendingScope = pendingSilentRevalidateScopeRef.current;
        if (
          pendingScope &&
          pendingScope === queryContextRef.current.scopeKey &&
          mountedRef.current &&
          queryContextRef.current.active &&
          !fileFetchInFlightRef.current &&
          !silentRevalidateInFlightRef.current
        ) {
          pendingSilentRevalidateScopeRef.current = null;
          scheduleSilentRevalidation(pendingScope);
        }
      });
    return () => {
      alive = false;
      treeFetchInFlightRef.current = false;
    };
  }, [
    active,
    bridge,
    effectiveNodeId,
    effectiveSessionId,
    effectiveCwd,
    scopeKey,
    missingWorkspaceContext,
    reloadTick,
    scheduleSilentRevalidation,
  ]);

  useEffect(() => {
    if (isViewingExternalFile) return;
    if (!selectedPath || missingWorkspaceContext) {
      setContent(null);
      setWorkspaceFileMeta(null);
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
      fileTextMetaCache.delete(contentKey);
      fileMediaCache.delete(contentKey);
    } else {
      const cachedMedia = fileMediaCache.get(contentKey);
      if (cachedMedia) {
        setBoundedCache(
          fileMediaCache,
          contentKey,
          cachedMedia,
          MAX_FILE_MEDIA_CACHE_ENTRIES,
        );
        setContent(null);
        setWorkspaceFileMeta({
          scope: scopeKey,
          path: selectedPath,
          binary: cachedMedia.binary,
          truncated: cachedMedia.truncated,
          size: cachedMedia.size,
          ...(cachedMedia.mimeType ? { mimeType: cachedMedia.mimeType } : {}),
          ...(cachedMedia.imageBase64
            ? { imageBase64: cachedMedia.imageBase64 }
            : {}),
          ...(cachedMedia.oversized ? { oversized: true } : {}),
          ...(cachedMedia.maxImageBytes !== undefined
            ? { maxImageBytes: cachedMedia.maxImageBytes }
            : {}),
        });
        setLoadedFilePath(selectedPath);
        setFileError(null);
        setLoadingFile(false);
        setRefreshingFile(false);
        return;
      }
      const cachedText = fileContentCache.get(contentKey);
      if (cachedText !== undefined) {
        setBoundedCache(
          fileContentCache,
          contentKey,
          cachedText,
          MAX_FILE_CONTENT_CACHE_ENTRIES,
        );
        const cachedMeta = fileTextMetaCache.get(contentKey);
        const fallbackSize =
          cachedMeta?.size ??
          (typeof TextEncoder !== "undefined"
            ? new TextEncoder().encode(cachedText).byteLength
            : cachedText.length);
        const fallbackMime =
          cachedMeta?.mimeType ??
          (isSvgFilePath(selectedPath) ? "image/svg+xml" : undefined);
        setContent(cachedText);
        setWorkspaceFileMeta({
          scope: scopeKey,
          path: selectedPath,
          binary: false,
          truncated: Boolean(cachedMeta?.truncated),
          size: fallbackSize,
          ...(fallbackMime ? { mimeType: fallbackMime } : {}),
        });
        setLoadedFilePath(selectedPath);
        setFileError(null);
        setLoadingFile(false);
        setRefreshingFile(false);
        return;
      }
    }
    let alive = true;
    fileFetchInFlightRef.current = true;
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
    void readWorkspaceFileWithMedia(
      bridge,
      effectiveNodeId,
      selectedPath,
      effectiveSessionId,
      effectiveCwd,
    )
      .then((detail) => {
        if (!alive) return;
        if (detail === null) {
          setContent(null);
          setWorkspaceFileMeta(null);
          setLoadedFilePath(selectedPath);
          setLoadingFile(false);
          setRefreshingFile(false);
          return;
        }
        if (detail.binary || detail.oversized) {
          fileContentCache.delete(contentKey);
          fileTextMetaCache.delete(contentKey);
          setBoundedCache(
            fileMediaCache,
            contentKey,
            detail,
            MAX_FILE_MEDIA_CACHE_ENTRIES,
          );
          setContent(null);
          setWorkspaceFileMeta({
            scope: scopeKey,
            path: selectedPath,
            binary: detail.binary,
            truncated: detail.truncated,
            size: detail.size,
            ...(detail.mimeType ? { mimeType: detail.mimeType } : {}),
            ...(detail.imageBase64 ? { imageBase64: detail.imageBase64 } : {}),
            ...(detail.oversized ? { oversized: true } : {}),
            ...(detail.maxImageBytes !== undefined
              ? { maxImageBytes: detail.maxImageBytes }
              : {}),
          });
          setLoadedFilePath(selectedPath);
          setLoadingFile(false);
          setRefreshingFile(false);
          return;
        }
        if (detail.text === null) {
          setContent(null);
          setWorkspaceFileMeta(null);
          setLoadedFilePath(selectedPath);
          setLoadingFile(false);
          setRefreshingFile(false);
          return;
        }
        fileMediaCache.delete(contentKey);
        setBoundedCache(
          fileContentCache,
          contentKey,
          detail.text,
          MAX_FILE_CONTENT_CACHE_ENTRIES,
        );
        setBoundedCache(
          fileTextMetaCache,
          contentKey,
          {
            truncated: detail.truncated,
            size: detail.size,
            ...(detail.mimeType ? { mimeType: detail.mimeType } : {}),
          },
          MAX_FILE_CONTENT_CACHE_ENTRIES,
        );
        setContent(detail.text);
        setWorkspaceFileMeta({
          scope: scopeKey,
          path: selectedPath,
          binary: false,
          truncated: detail.truncated,
          size: detail.size,
          ...(detail.mimeType ? { mimeType: detail.mimeType } : {}),
        });
        setLoadedFilePath(selectedPath);
        setLoadingFile(false);
        setRefreshingFile(false);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setContent(null);
        setWorkspaceFileMeta(null);
        setLoadedFilePath(null);
        setFileError(
          err instanceof Error && err.message
            ? err.message
            : "读取文件内容失败",
        );
        setLoadingFile(false);
        setRefreshingFile(false);
      })
      .finally(() => {
        if (!alive) return;
        fileFetchInFlightRef.current = false;
        const pendingScope = pendingSilentRevalidateScopeRef.current;
        if (
          pendingScope &&
          pendingScope === queryContextRef.current.scopeKey &&
          mountedRef.current &&
          queryContextRef.current.active &&
          !treeFetchInFlightRef.current &&
          !silentRevalidateInFlightRef.current
        ) {
          pendingSilentRevalidateScopeRef.current = null;
          scheduleSilentRevalidation(pendingScope);
        }
      });
    return () => {
      alive = false;
      fileFetchInFlightRef.current = false;
    };
  }, [
    bridge,
    effectiveNodeId,
    effectiveCwd,
    selectedPath,
    effectiveSessionId,
    scopeKey,
    missingWorkspaceContext,
    isViewingExternalFile,
    fileReloadTick,
    scheduleSilentRevalidation,
  ]);

  // Event-driven workspace auto-refresh (diffRevision, gitStatusFingerprint, turnSignal)
  useEffect(() => {
    if (missingWorkspaceContext) return;
    const res = recordFilesWorkspaceSignal(
      defaultFilesCacheStore,
      scopeKey,
      {
        diffRevision,
        gitStatusFingerprint,
        turnSignal,
      },
      active,
    );
    if (res.shouldSchedule) {
      scheduleSilentRevalidation(scopeKey);
    }
  }, [
    missingWorkspaceContext,
    scopeKey,
    active,
    diffRevision,
    gitStatusFingerprint,
    turnSignal,
    scheduleSilentRevalidation,
  ]);

  // Trigger silent revalidation when becoming visible (active false -> true)
  // or when switching back into an already-stale scope while active
  useEffect(() => {
    const becameActive = !prevActiveRef.current && active;
    prevActiveRef.current = active;
    if (!active || missingWorkspaceContext) return;
    if (becameActive) {
      if (shouldRevalidateFilesOnActivate(defaultFilesCacheStore, scopeKey)) {
        staleScopes.delete(scopeKey);
        runSilentRevalidation(scopeKey);
      }
      return;
    }
    if (staleScopes.has(scopeKey)) {
      staleScopes.delete(scopeKey);
      runSilentRevalidation(scopeKey);
    }
  }, [active, missingWorkspaceContext, scopeKey, runSilentRevalidation]);

  // Window focus & document visibilitychange silent revalidation (1500ms cooldown)
  useEffect(() => {
    const maybeRevalidateOnReturn = () => {
      const ctx = queryContextRef.current;
      if (!ctx.active || ctx.missingWorkspaceContext) return;
      const now = Date.now();
      if (
        now - lastFocusRevalidateAtRef.current <
        FILES_FOCUS_REVALIDATE_COOLDOWN_MS
      ) {
        return;
      }
      lastFocusRevalidateAtRef.current = now;
      runSilentRevalidation(ctx.scopeKey);
    };
    const onFocus = () => {
      setWindowFocused(true);
      maybeRevalidateOnReturn();
    };
    const onBlur = () => {
      setWindowFocused(false);
    };
    const onVisibilityChange = () => {
      const visible = document.visibilityState === "visible";
      setDocVisible(visible);
      if (visible) {
        maybeRevalidateOnReturn();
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

  // Lightweight periodic fingerprintOnly probe ONLY while active, visible, and window focused
  useEffect(() => {
    if (!active || missingWorkspaceContext || !docVisible || !windowFocused) {
      return;
    }

    const timer = window.setInterval(() => {
      const ctx = queryContextRef.current;
      if (!mountedRef.current || !ctx.active || ctx.missingWorkspaceContext) {
        return;
      }
      if (
        treeFetchInFlightRef.current ||
        fileFetchInFlightRef.current ||
        silentRevalidateInFlightRef.current ||
        fingerprintProbeInFlightRef.current
      ) {
        return;
      }

      const probeScopeKey = ctx.scopeKey;
      fingerprintProbeInFlightRef.current = true;

      void ctx.bridge
        .getWorkspaceDiff(ctx.effectiveNodeId, ctx.workspaceId, {
          ...(ctx.effectiveNodeId ? { hostId: ctx.effectiveNodeId } : {}),
          ...(ctx.effectiveSessionId
            ? { sessionId: ctx.effectiveSessionId }
            : {}),
          ...(ctx.effectiveCwd ? { cwd: ctx.effectiveCwd } : {}),
          mode: "working-tree",
          fingerprintOnly: true,
        })
        .then((probe) => {
          if (
            !mountedRef.current ||
            queryContextRef.current.scopeKey !== probeScopeKey ||
            !queryContextRef.current.active
          ) {
            return;
          }
          if (!probe || typeof probe !== "object" || Array.isArray(probe)) {
            return;
          }
          const lastFp = lastKnownFingerprintByScope.get(probeScopeKey);
          const shouldRevalidate = shouldRevalidateFilesAfterFingerprintProbe(
            lastFp,
            probe,
          );
          if (probe.isGitRepo === true && probe.fingerprint?.trim()) {
            setBoundedCache(
              lastKnownFingerprintByScope,
              probeScopeKey,
              probe.fingerprint.trim(),
              MAX_SIGNAL_SCOPE_ENTRIES,
            );
          }
          if (shouldRevalidate) {
            runSilentRevalidation(probeScopeKey);
          }
        })
        .catch(() => {
          // Gracefully ignore transient probe failures or non-git repos
        })
        .finally(() => {
          fingerprintProbeInFlightRef.current = false;
        });
    }, FILES_FINGERPRINT_POLL_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    active,
    missingWorkspaceContext,
    docVisible,
    windowFocused,
    scopeKey,
    runSilentRevalidation,
  ]);

  useEffect(() => {
    if (!focusedFileTarget) return;
    if (focusedFileTarget.focusPathInput) {
      if (handledTargetActionNonceRef.current === focusedFileTarget.nonce) {
        return;
      }
      handledTargetActionNonceRef.current = focusedFileTarget.nonce;
      setTreeCollapsed(false);
      setPathBarOpen(true);
      setPathInputError(null);
      window.requestAnimationFrame(() => {
        pathInputRef.current?.focus({ preventScroll: true });
        pathInputRef.current?.select();
      });
      return;
    }
    if (focusedFileTarget.browseDir) {
      if (handledTargetActionNonceRef.current === focusedFileTarget.nonce) {
        return;
      }
      handledTargetActionNonceRef.current = focusedFileTarget.nonce;
      const isAdditional = normalizedAdditionalDirs.some((d) =>
        sameWorkspacePath(d, focusedFileTarget.browseDir),
      );
      void openExternalBrowseDir(
        focusedFileTarget.browseDir,
        isAdditional ? "additional" : "external",
      );
      return;
    }
    if (focusedFileTarget.external && focusedFileTarget.path) {
      if (handledTargetActionNonceRef.current === focusedFileTarget.nonce) {
        return;
      }
      handledTargetActionNonceRef.current = focusedFileTarget.nonce;
      void openExternalFile(focusedFileTarget.path, {
        ...(focusedFileTarget.startLine !== undefined
          ? { startLine: focusedFileTarget.startLine }
          : {}),
        ...(focusedFileTarget.endLine !== undefined
          ? { endLine: focusedFileTarget.endLine }
          : {}),
        jumpNonce: focusedFileTarget.nonce,
      });
      return;
    }
    if (!focusedFileTarget.path || missingWorkspaceContext) return;
    if (handledTargetActionNonceRef.current === focusedFileTarget.nonce) {
      return;
    }
    handledTargetActionNonceRef.current = focusedFileTarget.nonce;
    const targetPath = focusedFileTarget.path;
    if (
      isEditDirtyRef.current &&
      (isViewingExternalFileRef.current || targetPath !== selectedPathRef.current)
    ) {
      setPendingDirtyNav({ kind: "select-file", path: targetPath });
      return;
    }
    externalFileReqSeqRef.current += 1;
    setExternalFile(null);
    setLocalWorkspaceJump(null);
    setExternalActionError(null);
    returnToWorkspace();
    setSelectedState({ scope: scopeKey, path: targetPath });
    setFocusedPath(targetPath);
    const ancestors = getAncestorDirPaths(targetPath);
    if (ancestors.length > 0) {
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
    }
    if (
      active &&
      handledJumpNonceRef.current !== focusedFileTarget.nonce &&
      debounceTimerRef.current !== null
    ) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
      runSilentRevalidation(scopeKey);
    }
  }, [
    active,
    focusedFileTarget,
    scopeKey,
    missingWorkspaceContext,
    normalizedAdditionalDirs,
    openExternalBrowseDir,
    openExternalFile,
    returnToWorkspace,
    runSilentRevalidation,
  ]);

  useEffect(() => {
    if (
      !focusedFileTarget?.path ||
      focusedFileTarget.external ||
      focusedFileTarget.browseDir ||
      focusedFileTarget.focusPathInput ||
      loadingTree ||
      missingWorkspaceContext
    )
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
            buildFilesRequestOpts(effectiveNodeId, effectiveCwd, true),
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
    focusedFileTarget?.external,
    focusedFileTarget?.browseDir,
    focusedFileTarget?.focusPathInput,
    focusedFileTarget?.nonce,
    loadingTree,
    missingWorkspaceContext,
    tree,
  ]);

  useEffect(() => {
    if (!active || loadingFile || content === null || !loadedFilePath) return;

    let jumpNonce: number | undefined;
    let jumpStartLine: number | undefined;
    let jumpEndLine: number | undefined;

    if (
      activeExternalFile &&
      activeExternalFile.jumpNonce !== undefined &&
      loadedFilePath === activeExternalFile.canonicalPath
    ) {
      jumpNonce = activeExternalFile.jumpNonce;
      jumpStartLine = activeExternalFile.startLine;
      jumpEndLine = activeExternalFile.endLine;
    } else if (
      localWorkspaceJump &&
      localWorkspaceJump.scope === scopeKey &&
      loadedFilePath === localWorkspaceJump.path
    ) {
      jumpNonce = localWorkspaceJump.nonce;
      jumpStartLine = localWorkspaceJump.startLine;
      jumpEndLine = localWorkspaceJump.endLine;
    } else if (
      focusedFileTarget &&
      !focusedFileTarget.external &&
      !focusedFileTarget.browseDir &&
      !focusedFileTarget.focusPathInput &&
      loadedFilePath === focusedFileTarget.path
    ) {
      jumpNonce = focusedFileTarget.nonce;
      jumpStartLine = focusedFileTarget.startLine;
      jumpEndLine = focusedFileTarget.endLine;
    } else {
      return;
    }

    if (handledJumpNonceRef.current === jumpNonce) return;
    if (
      pendingJumpRevalidationNonce === jumpNonce ||
      pendingJumpRevalidationNonceRef.current === jumpNonce
    ) {
      return;
    }
    if (
      typeof jumpStartLine === "number" &&
      jumpStartLine >= 1 &&
      isMarkdownFilePath(loadedFilePath) &&
      markdownViewMode === "preview"
    ) {
      setMarkdownViewMode("source");
      return;
    }
    if (
      typeof jumpStartLine === "number" &&
      jumpStartLine >= 1 &&
      isSvgFilePath(loadedFilePath) &&
      svgViewMode === "preview"
    ) {
      setSvgViewMode("source");
      return;
    }

    handledJumpNonceRef.current = jumpNonce;

    if (typeof jumpStartLine !== "number" || jumpStartLine < 1) {
      if (codeScrollRef.current) codeScrollRef.current.scrollTop = 0;
      return;
    }

    const maxLine = Math.max(1, lines.length);
    const start = Math.max(1, Math.min(jumpStartLine, maxLine));
    const rawEnd = typeof jumpEndLine === "number" ? jumpEndLine : start;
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
    activeExternalFile,
    localWorkspaceJump,
    scopeKey,
    focusedFileTarget,
    loadingFile,
    content,
    loadedFilePath,
    lines.length,
    pendingJumpRevalidationNonce,
    markdownViewMode,
    svgViewMode,
    clearFlashState,
  ]);

  useEffect(() => {
    if (!active || !dragging || !activeViewerPath) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const delta = (start.wide ? e.clientX : e.clientY) - start.startPos;
      const next = clampTreeSize(
        start.startSize + delta,
        start.wide,
        start.containerSize,
      );
      if (start.wide) {
        treeWidthRef.current = next;
        setTreeWidth(next);
      } else {
        setTreeHeight(next);
      }
    };
    const onUp = () => {
      if (dragStartRef.current?.wide) {
        saveFilesTreeWidth(treeWidthRef.current);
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
  }, [active, dragging, wide, activeViewerPath]);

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
    if (wide) {
      treeWidthRef.current = DEFAULT_TREE_W;
      setTreeWidth(DEFAULT_TREE_W);
      saveFilesTreeWidth(DEFAULT_TREE_W);
    } else {
      setTreeHeight(DEFAULT_TREE_H);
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
    if (wide) {
      treeWidthRef.current = next;
      setTreeWidth(next);
      saveFilesTreeWidth(next);
    } else {
      setTreeHeight(next);
    }
  };

  const syncTextSelection = useCallback(() => {
    if (draggingGutterRef.current) return;
    if (isImagePreviewActive || activeFileBinary || activeFileOversized) {
      setPopover(null);
      return;
    }
    const scrollEl = codeScrollRef.current;
    if (!scrollEl || !activeViewerPath || content === null) {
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
      if (isMarkdownFilePath(activeViewerPath) && markdownViewMode === "preview") {
        const selectedText = sel.toString();
        if (!selectedText.trim()) {
          setPopover((prev) => (prev?.mode === "markdown" ? null : prev));
          return;
        }
        const rect = getSelectionRect(range);
        if (!rect) {
          setPopover((prev) => (prev?.mode === "markdown" ? null : prev));
          return;
        }
        lineRangeRef.current = null;
        setLineRange(null);
        setPopover({
          mode: "markdown",
          startLine: 1,
          endLine: 1,
          rect,
          selectedText,
        });
        return;
      }
      setPopover((prev) =>
        prev?.mode === "text" || prev?.mode === "markdown" ? null : prev,
      );
      return;
    }
    const rect = getSelectionRect(range);
    if (!rect) {
      setPopover((prev) =>
        prev?.mode === "text" || prev?.mode === "markdown" ? null : prev,
      );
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
  }, [
    activeViewerPath,
    content,
    markdownViewMode,
    isImagePreviewActive,
    activeFileBinary,
    activeFileOversized,
  ]);

  useEffect(() => {
    if (!active || !activeViewerPath) return;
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
  }, [active, activeViewerPath, syncTextSelection]);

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
    if (!active || !activeViewerPath || content === null || !canQuoteToChat || !onAddAttachment)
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
          createFileSnippetAttachment(activeViewerPath, lines, startLine, endLine),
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
      if (!normalized) {
        if (
          isMarkdownFilePath(activeViewerPath) &&
          markdownViewMode === "preview"
        ) {
          const text = sel.toString();
          if (!text.trim()) return;
          e.preventDefault();
          onAddAttachment(
            createMarkdownPassageAttachment(activeViewerPath, text),
          );
          sel.removeAllRanges();
          clearSelectionState();
        }
        return;
      }
      e.preventDefault();
      onAddAttachment(
        createFileSnippetAttachment(
          activeViewerPath,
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
    activeViewerPath,
    content,
    lines,
    markdownViewMode,
    canQuoteToChat,
    onAddAttachment,
    clearSelectionState,
  ]);

  const handleCodeMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (isImagePreviewActive || activeFileBinary || activeFileOversized) return;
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
    if (isImagePreviewActive || activeFileBinary || activeFileOversized) return;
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
    if (!activeViewerPath || !canQuoteToChat || !onAddAttachment) return;
    onAddAttachment({
      id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: "file",
      label: isViewingExternalFile
        ? getBasename(activeViewerPath)
        : activeViewerPath,
      detail: activeViewerPath,
      filePath: activeViewerPath,
    });
  };

  const collapseDir = useCallback(
    (dirNode: WorkspaceFileNode) => {
      if (browseRoot !== null) {
        setExternalExpanded((prev) =>
          prev[dirNode.path] ? { ...prev, [dirNode.path]: false } : prev,
        );
        return;
      }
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
    [browseRoot, scopeKey],
  );

  const expandDir = useCallback(
    (dirNode: WorkspaceFileNode) => {
      // External symlink directory inside workspace tree -> switch browse root safely (no cycle risk)
      if (browseRoot === null && dirNode.externalSymlink && dirNode.resolvedPath) {
        void openExternalBrowseDir(dirNode.resolvedPath, "symlink");
        return;
      }
      if (browseRoot !== null) {
        setExternalExpanded((prev) => ({ ...prev, [dirNode.path]: true }));
        if (
          dirNode.children !== undefined ||
          externalLoadingDirs[dirNode.path] ||
          !bridge.listHostFiles
        ) {
          return;
        }
        const requestDirSeq = externalDirReqSeqRef.current;
        setExternalLoadingDirs((prev) => ({ ...prev, [dirNode.path]: true }));
        void bridge
          .listHostFiles(effectiveNodeId, dirNode.resolvedPath ?? dirNode.path)
          .then((res) => {
            if (
              !mountedRef.current ||
              externalDirReqSeqRef.current !== requestDirSeq
            ) {
              return;
            }
            if (!res.ok || !res.listing) {
              setExternalExpanded((prev) => ({
                ...prev,
                [dirNode.path]: false,
              }));
              setExternalTreeError(res.error || `加载目录 ${dirNode.name} 失败`);
              return;
            }
            const children = hostEntriesToFileNodes(res.listing.entries);
            setExternalTree((prev) =>
              setDirChildren(prev, dirNode.path, children),
            );
          })
          .catch((err: unknown) => {
            if (
              !mountedRef.current ||
              externalDirReqSeqRef.current !== requestDirSeq
            ) {
              return;
            }
            setExternalExpanded((prev) => ({ ...prev, [dirNode.path]: false }));
            setExternalTreeError(
              err instanceof Error && err.message
                ? err.message
                : `加载目录 ${dirNode.name} 失败`,
            );
          })
          .finally(() => {
            if (
              !mountedRef.current ||
              externalDirReqSeqRef.current !== requestDirSeq
            ) {
              return;
            }
            setExternalLoadingDirs((prev) => {
              const next = { ...prev };
              delete next[dirNode.path];
              return next;
            });
          });
        return;
      }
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
          buildFilesRequestOpts(effectiveNodeId, effectiveCwd, true),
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
    [
      browseRoot,
      openExternalBrowseDir,
      externalLoadingDirs,
      bridge,
      effectiveNodeId,
      effectiveSessionId,
      effectiveCwd,
      loadingDirs,
      scopeKey,
    ],
  );

  const handleToggleDir = useCallback(
    (dirNode: WorkspaceFileNode) => {
      if (browseRoot === null && dirNode.externalSymlink && dirNode.resolvedPath) {
        void openExternalBrowseDir(dirNode.resolvedPath, "symlink");
        return;
      }
      if (activeExpanded[dirNode.path]) {
        collapseDir(dirNode);
      } else {
        expandDir(dirNode);
      }
    },
    [browseRoot, openExternalBrowseDir, activeExpanded, collapseDir, expandDir],
  );

  const handleShellKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === "Escape" && pathBarOpen) {
      e.preventDefault();
      e.stopPropagation();
      setPathBarOpen(false);
      setPathInputError(null);
      treeRef.current?.focus({ preventScroll: true });
      return;
    }

    if (e.key === "Escape" && activeViewerPath) {
      if (lightboxImage !== null) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (isEditingFile) {
        if (!isEditDirty) {
          exitEditMode();
        }
        return;
      }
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
    if (e.key === "[" && activeViewerPath !== null) {
      e.preventDefault();
      e.stopPropagation();
      handleToggleTree();
      return;
    }
    if (activeViewerPath !== null && treeCollapsed) return;

    const targetEl = e.target instanceof HTMLElement ? e.target : null;
    const isNonTreeButton = Boolean(
      targetEl?.closest("button:not(.files-node-btn)"),
    );
    if (e.key === "Enter" && isNonTreeButton) return;

    const treeItemPath =
      targetEl?.closest<HTMLButtonElement>("button.files-node-btn")?.dataset
        .treePath ?? null;
    const currentCursor = treeItemPath ?? focusedPath ?? activeViewerPath;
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
      case "open": {
        setFocusedPath(action.path);
        const matchedRow = visibleRows.find((r) => r.path === action.path);
        if (matchedRow) {
          handleSelectTreeFileNode(matchedRow.node);
        } else {
          handleSelectFile(action.path);
        }
        break;
      }
    }
  };

  const canOpenExternalPath = Boolean(effectiveNodeId && bridge.readHostFile);

  if (
    missingWorkspaceContext &&
    !isViewingExternalFile &&
    !isBrowsingExternalDir &&
    !pathBarOpen
  ) {
    return (
      <div
        className="empty-state"
        data-testid="files-empty-workspace"
        style={{
          color: "var(--metis-text-muted)",
          display: "flex",
          flexDirection: "column",
          gap: 10,
          alignItems: "center",
        }}
      >
        <span>选择工作区或会话后可浏览文件</span>
        {canOpenExternalPath && (
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setPathBarOpen(true);
              setPathInputError(null);
              window.requestAnimationFrame(() =>
                pathInputRef.current?.focus({ preventScroll: true }),
              );
            }}
            data-testid="files-empty-open-path"
          >
            <FolderSearch size={12} aria-hidden="true" />
            <span>打开外部路径…</span>
          </button>
        )}
      </div>
    );
  }

  const isSolo = activeViewerPath === null;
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
  const containingAdditionalDir = isViewingExternalFile
    ? findContainingAdditionalDirectory(
        activeExternalFile.canonicalPath || activeExternalFile.requestedPath,
        normalizedAdditionalDirs,
      )
    : null;

  const popoverActions: SelectionPopoverAction[] = [];
  if (popover && activeViewerPath && content !== null) {
    if (popover.mode === "markdown") {
      const selectedPassage = popover.selectedText ?? "";
      if (canQuoteToChat && onAddAttachment && selectedPassage.trim()) {
        popoverActions.push({
          id: "quote",
          label: "引用选中片段",
          shortcut: quoteShortcut,
          icon: <Quote size={12} />,
          primary: true,
          onSelect: () => {
            onAddAttachment(
              createMarkdownPassageAttachment(activeViewerPath, selectedPassage),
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
          if (text) void writeClipboardText(text);
          dismissPopover();
        },
      });
    } else if (popover.mode === "text") {
      const lineTag = formatLineTag(popover.startLine, popover.endLine);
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
                activeViewerPath,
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
      const lineTag = formatLineTag(popover.startLine, popover.endLine);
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
                activeViewerPath,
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

  const activeTreeError = isBrowsingExternalDir ? externalTreeError : treeError;
  const isTreeLoadingNow = isBrowsingExternalDir
    ? loadingExternalTree
    : loadingTree;
  const hasAnyExpandedDir = Object.values(activeExpanded).some(Boolean);
  const workspaceRootName =
    workspaceLabel?.trim() ||
    (effectiveCwd ? pathBaseName(effectiveCwd) : "") ||
    "当前目录";
  const hasTreeRows =
    !(isTreeLoadingNow && activeTreeNodes.length === 0) &&
    !(!isBrowsingExternalDir && missingWorkspaceContext) &&
    activeTreeNodes.length > 0;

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
        role="region"
        aria-label={isBrowsingExternalDir ? "外部目录文件面板" : "工作区文件面板"}
        data-focus-primary={active && !isTreeHidden ? "true" : undefined}
        tabIndex={-1}
      >
        <div className="files-tree-header">
          <span
            className="files-tree-header-brand"
            title={
              isBrowsingExternalDir
                ? browseRoot.dir
                : effectiveCwd || workspaceRootName
            }
          >
            <Folder
              size={12}
              className="files-tree-header-icon"
              aria-hidden="true"
            />
            <span className="files-tree-header-title mono">
              {isBrowsingExternalDir
                ? browseRoot.source === "additional"
                  ? `附加目录 · ${pathBaseName(browseRoot.dir) || browseRoot.dir}`
                  : `外部目录 · ${pathBaseName(browseRoot.dir) || browseRoot.dir}`
                : workspaceRootName}
            </span>
          </span>
          <div className="files-tree-header-actions">
            {canOpenExternalPath && (
              <button
                type="button"
                className={`files-open-path-btn inspector-quiet-btn${pathBarOpen ? " active" : ""}`}
                onClick={() => {
                  setPathBarOpen((open) => {
                    const next = !open;
                    setPathInputError(null);
                    if (next) {
                      window.requestAnimationFrame(() => {
                        pathInputRef.current?.focus({ preventScroll: true });
                        pathInputRef.current?.select();
                      });
                    }
                    return next;
                  });
                }}
                aria-expanded={pathBarOpen}
                aria-label="打开外部文件或目录路径"
                title="打开外部文件或目录路径"
                data-testid="files-open-path-trigger"
              >
                <FolderSearch size={11} aria-hidden="true" />
                <span>打开路径</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn-sm files-viewer-close"
              onClick={handleCollapseAllDirs}
              disabled={!hasAnyExpandedDir}
              aria-label="全部收起目录"
              title="全部收起目录"
              data-testid="files-collapse-all-dirs"
            >
              <FolderMinus size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm files-viewer-close"
              onClick={handleRefreshTree}
              disabled={isTreeLoadingNow || refreshingTree}
              aria-label="刷新文件树"
              title="刷新文件树"
              data-testid="files-tree-refresh"
            >
              <RefreshCw size={12} aria-hidden="true" />
            </button>
          </div>
        </div>

        {pathBarOpen && (
          <form
            className="files-path-bar"
            data-testid="files-path-bar"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSubmitPathInput();
            }}
          >
            <div className="files-path-bar-row">
              <input
                ref={pathInputRef}
                type="text"
                className="files-path-input mono"
                value={pathInput}
                onChange={(e) => {
                  setPathInput(e.target.value);
                  if (pathInputError) setPathInputError(null);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setPathBarOpen(false);
                    setPathInputError(null);
                  }
                }}
                placeholder="输入绝对路径、~/... 或 file:// (:行号)"
                aria-label="外部文件或目录路径"
                disabled={pathInputBusy}
                data-testid="files-path-input"
              />
              <button
                type="submit"
                className="files-path-submit-btn"
                disabled={pathInputBusy || !pathInput.trim()}
                data-testid="files-path-submit"
              >
                {pathInputBusy ? (
                  <Loader2 size={11} className="spin-icon" aria-hidden="true" />
                ) : (
                  <span>打开</span>
                )}
              </button>
            </div>
            <div className="files-path-bar-footer">
              {effectiveIsLocalHost && bridge.pickFile ? (
                <button
                  type="button"
                  className="files-pick-file-btn"
                  onClick={() => void handlePickLocalFile()}
                  disabled={pathInputBusy}
                  data-testid="files-pick-file-btn"
                >
                  <FolderOpen size={11} aria-hidden="true" />
                  <span>选择文件…</span>
                </button>
              ) : (
                <span className="files-path-hint">支持 ~ 与 :行号</span>
              )}
              <button
                type="button"
                className="files-path-cancel-btn"
                onClick={() => {
                  setPathBarOpen(false);
                  setPathInputError(null);
                }}
              >
                取消
              </button>
            </div>
            {pathInputError && (
              <div
                className="files-path-error"
                role="alert"
                data-testid="files-path-error"
              >
                {pathInputError}
              </div>
            )}
          </form>
        )}

        {normalizedAdditionalDirs.length > 0 && (
          <div
            className="files-root-switcher"
            role="group"
            aria-label="目录根切换"
            data-testid="files-root-switcher"
          >
            <button
              type="button"
              className={`files-root-chip${!isBrowsingExternalDir ? " active" : ""}`}
              onClick={returnToWorkspace}
              title={effectiveCwd || workspaceLabel || "当前工作区"}
              data-testid="files-root-chip-workspace"
            >
              <span>工作区</span>
            </button>
            {normalizedAdditionalDirs.map((dir) => {
              const isSelectedRoot = Boolean(
                isBrowsingExternalDir && sameWorkspacePath(browseRoot.dir, dir),
              );
              return (
                <button
                  key={dir}
                  type="button"
                  className={`files-root-chip mono${isSelectedRoot ? " active" : ""}`}
                  onClick={() => void openExternalBrowseDir(dir, "additional")}
                  title={dir}
                  data-testid="files-root-chip-additional"
                  data-dir-path={dir}
                >
                  <span>{pathBaseName(dir) || dir}</span>
                </button>
              );
            })}
          </div>
        )}

        {isBrowsingExternalDir && (
          <div
            className="files-browse-root-bar"
            data-testid="files-external-dir-bar"
          >
            <div className="files-browse-root-path mono" title={browseRoot.dir}>
              {browseRoot.dir}
            </div>
            <div className="files-browse-root-actions">
              {browseRoot.parentDir && (
                <button
                  type="button"
                  className="files-mini-btn"
                  onClick={() =>
                    void openExternalBrowseDir(
                      browseRoot.parentDir!,
                      "external",
                    )
                  }
                  aria-label="前往上级目录"
                  title={`上级目录：${browseRoot.parentDir}`}
                  data-testid="files-external-dir-up"
                >
                  <ArrowUp size={11} aria-hidden="true" />
                  <span>..</span>
                </button>
              )}
              {!missingWorkspaceContext && (
                <button
                  type="button"
                  className="files-mini-btn accent"
                  onClick={returnToWorkspace}
                  title="返回当前项目工作区文件树"
                  data-testid="files-return-workspace"
                >
                  <ArrowLeft size={11} aria-hidden="true" />
                  <span>返回工作区</span>
                </button>
              )}
            </div>
          </div>
        )}

        {activeTreeError && (
          <div
            role="alert"
            style={{
              padding: "6px 10px",
              fontSize: 11.5,
              color: "var(--metis-status-danger, var(--metis-text-muted))",
              borderBottom: "1px solid var(--metis-border-hairline)",
              flexShrink: 0,
            }}
          >
            {activeTreeError}
          </div>
        )}

        <div
          className="files-tree-scroll"
          role={hasTreeRows ? "tree" : undefined}
          aria-label={
            hasTreeRows
              ? isBrowsingExternalDir
                ? "外部目录文件树"
                : "工作区文件树"
              : undefined
          }
        >
          {isTreeLoadingNow && activeTreeNodes.length === 0 ? (
            <div
              className="empty-state"
              style={{ color: "var(--metis-text-muted)", padding: "18px 8px" }}
            >
              加载文件树…
            </div>
          ) : !isBrowsingExternalDir && missingWorkspaceContext ? (
            <div
              className="empty-state"
              style={{ color: "var(--metis-text-muted)", padding: "18px 8px" }}
            >
              未绑定工作区，可在上方输入外部路径浏览
            </div>
          ) : activeTreeNodes.length === 0 ? (
            <div
              className="empty-state"
              style={{
                color: "var(--metis-text-muted)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
                alignItems: "center",
                padding: "18px 8px",
              }}
            >
              <span>{isBrowsingExternalDir ? "目录为空" : "工作区为空"}</span>
              <button
                type="button"
                className="btn-secondary"
                onClick={handleRefreshTree}
              >
                <RefreshCw size={12} />
                <span>刷新</span>
              </button>
            </div>
          ) : (
            <TreeRows
              nodes={activeTreeNodes}
              depth={0}
              expanded={activeExpanded}
              loadingDirs={activeLoadingDirs}
              selectedPath={activeViewerPath}
              focusedPath={focusedPath}
              onFocusNode={setFocusedPath}
              onToggleDir={handleToggleDir}
              onSelectFile={handleSelectTreeFileNode}
            />
          )}
        </div>
      </div>
      {activeViewerPath !== null && (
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
                  title={treeCollapsed ? "展开文件树 ([)" : "收起文件树 ([)"}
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
                <span className="diff-file-path" title={activeViewerPath}>
                  {isViewingExternalFile
                    ? getBasename(activeViewerPath)
                    : activeViewerPath}
                </span>
              </div>
              <div className="files-viewer-head-actions">
                {canEditFile && !isEditingFile && (
                  <button
                    type="button"
                    className="inspector-quiet-btn"
                    onClick={enterEditMode}
                    aria-label="直接编辑当前文件"
                    title="直接编辑并在保存后同步到改动视图"
                    data-testid="files-edit-btn"
                  >
                    <Pencil size={12} aria-hidden="true" />
                    <span>直接编辑</span>
                  </button>
                )}
                {canRenderMarkdownPreview && !isEditingFile && (
                  <button
                    type="button"
                    className={`inspector-quiet-btn${isMarkdownPreview ? " active" : ""}`}
                    onClick={() => {
                      clearSelectionState();
                      setMarkdownViewMode((prev) =>
                        prev === "preview" ? "source" : "preview",
                      );
                    }}
                    aria-label={
                      isMarkdownPreview
                        ? "切换为 Markdown 源码"
                        : "切换为 Markdown 预览"
                    }
                    title={
                      isMarkdownPreview
                        ? "查看源码与行号"
                        : "切换为 Markdown 阅读预览"
                    }
                    data-testid="files-markdown-mode-toggle"
                  >
                    {isMarkdownPreview ? (
                      <>
                        <Code2 size={12} aria-hidden="true" />
                        <span>源码</span>
                      </>
                    ) : (
                      <>
                        <Eye size={12} aria-hidden="true" />
                        <span>预览</span>
                      </>
                    )}
                  </button>
                )}
                {canRenderSvgPreview && !isEditingFile && (
                  <button
                    type="button"
                    className={`inspector-quiet-btn${isSvgPreview ? " active" : ""}`}
                    onClick={() => {
                      clearSelectionState();
                      setSvgViewMode((prev) =>
                        prev === "preview" ? "source" : "preview",
                      );
                    }}
                    aria-label={
                      isSvgPreview ? "切换为 SVG 源码" : "切换为 SVG 预览"
                    }
                    title={
                      isSvgPreview ? "查看 XML 源码与行号" : "切换为 SVG 图像预览"
                    }
                    data-testid="files-svg-mode-toggle"
                  >
                    {isSvgPreview ? (
                      <>
                        <Code2 size={12} aria-hidden="true" />
                        <span>源码</span>
                      </>
                    ) : (
                      <>
                        <Eye size={12} aria-hidden="true" />
                        <span>预览</span>
                      </>
                    )}
                  </button>
                )}
                {!loadingFile &&
                  content !== null &&
                  !isMarkdownPreview &&
                  !isImagePreviewActive &&
                  !activeFileBinary &&
                  !activeFileOversized && (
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
                  onClick={() => handleRefreshFile()}
                  disabled={loadingFile || refreshingFile || isEditDirty}
                  aria-label={
                    isEditDirty ? "请先保存或还原当前修改" : "重新读取文件"
                  }
                  title={
                    isEditDirty ? "请先保存或还原当前修改" : "重新读取文件"
                  }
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
                  onClick={() => closePreview()}
                  aria-label="关闭文件预览"
                  title="关闭文件预览 (Esc)"
                  data-testid="files-preview-close"
                >
                  <X size={13} />
                </button>
              </div>
            </div>

            {isEditingFile && (
              <div
                className={`files-edit-bar${isEditDirty ? " dirty" : ""}`}
                data-testid="files-edit-bar"
              >
                <div className="files-edit-bar-status">
                  <span
                    className={`files-edit-dot${isEditDirty ? " dirty" : ""}`}
                    aria-hidden="true"
                  />
                  <span>{isEditDirty ? "已修改" : "直接编辑中"}</span>
                </div>
                <div className="files-edit-bar-actions">
                  {isEditDirty && (
                    <>
                      <button
                        type="button"
                        className="files-edit-save-btn"
                        onClick={() => void handleSaveEdit()}
                        disabled={savingEdit}
                        data-testid="files-edit-save-btn"
                      >
                        {savingEdit ? (
                          <Loader2
                            size={11}
                            className="spin-icon"
                            aria-hidden="true"
                          />
                        ) : (
                          <Save size={11} aria-hidden="true" />
                        )}
                        <span>{savingEdit ? "保存中…" : "保存并同步"}</span>
                      </button>
                      <button
                        type="button"
                        className="files-mini-btn"
                        onClick={handleRevertEdit}
                        disabled={savingEdit}
                        data-testid="files-edit-revert-btn"
                      >
                        <RotateCcw size={11} aria-hidden="true" />
                        <span>还原</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="files-mini-btn"
                    onClick={exitEditMode}
                    disabled={savingEdit}
                    data-testid="files-edit-exit-btn"
                  >
                    <span>{isEditDirty ? "放弃并退出" : "退出编辑"}</span>
                  </button>
                </div>
              </div>
            )}

            {isEditingFile && isEditDirty && pendingDirtyNav && (
              <div
                className="files-edit-dirty-guard-banner"
                role="alert"
                data-testid="files-edit-dirty-guard-banner"
              >
                <span className="files-edit-dirty-guard-text">
                  当前文件有未保存修改，确定放弃并切换吗？
                </span>
                <div className="files-edit-dirty-guard-actions">
                  <button
                    type="button"
                    className="files-mini-btn"
                    onClick={() => setPendingDirtyNav(null)}
                    disabled={savingEdit}
                    data-testid="files-edit-dirty-keep-btn"
                  >
                    <span>继续编辑</span>
                  </button>
                  <button
                    type="button"
                    className="files-edit-overwrite-btn"
                    onClick={confirmPendingDirtyNavigation}
                    disabled={savingEdit}
                    data-testid="files-edit-dirty-discard-btn"
                  >
                    <span>放弃修改并切换</span>
                  </button>
                </div>
              </div>
            )}

            {isEditingFile && editConflict && (
              <div
                className="files-edit-conflict-banner"
                role="alert"
                data-testid="files-edit-conflict-banner"
              >
                <span className="files-edit-conflict-text">
                  {editConflict.message}
                </span>
                <div className="files-edit-conflict-actions">
                  <button
                    type="button"
                    className="files-mini-btn"
                    onClick={() => {
                      exitEditMode();
                      handleRefreshFile({ force: true });
                    }}
                    disabled={savingEdit}
                    data-testid="files-edit-conflict-refresh-btn"
                  >
                    <RefreshCw size={11} aria-hidden="true" />
                    <span>刷新文件</span>
                  </button>
                  <button
                    type="button"
                    className="files-edit-overwrite-btn"
                    onClick={() => void handleSaveEdit({ forceOverwrite: true })}
                    disabled={savingEdit}
                    data-testid="files-edit-conflict-overwrite-btn"
                  >
                    <span>强制覆盖</span>
                  </button>
                </div>
              </div>
            )}

            {isEditingFile && editError && !editConflict && (
              <div
                className="files-edit-error-banner"
                role="alert"
                data-testid="files-edit-error-banner"
              >
                {editError}
              </div>
            )}

            {isViewingExternalFile && (
              <div
                className="files-external-banner"
                data-testid="files-external-banner"
              >
                <div className="files-external-banner-main">
                  <span
                    className="files-external-badge"
                    data-testid="files-external-badge"
                  >
                    {containingAdditionalDir ? "附加目录" : "外部文件"}
                  </span>
                  <span
                    className="files-external-path mono"
                    title={activeViewerPath}
                    data-testid="files-external-path"
                  >
                    {activeViewerPath}
                  </span>
                </div>
                <div className="files-external-banner-actions">
                  <button
                    type="button"
                    className={`files-mini-btn${copiedExternalPath ? " copied" : ""}`}
                    onClick={() => handleCopyExternalPath(activeViewerPath)}
                    aria-label="复制完整路径"
                    title="复制完整路径"
                    data-testid="files-external-copy-path"
                  >
                    {copiedExternalPath ? (
                      <Check size={11} aria-hidden="true" />
                    ) : (
                      <Copy size={11} aria-hidden="true" />
                    )}
                    <span>{copiedExternalPath ? "已复制" : "复制路径"}</span>
                  </button>
                  {activeExternalFile.parentDir && bridge.listHostFiles && (
                    <button
                      type="button"
                      className="files-mini-btn"
                      onClick={() =>
                        void openExternalBrowseDir(
                          activeExternalFile.parentDir,
                          containingAdditionalDir ? "additional" : "external",
                        )
                      }
                      title={`浏览目录：${activeExternalFile.parentDir}`}
                      data-testid="files-external-browse-dir"
                    >
                      <FolderOpen size={11} aria-hidden="true" />
                      <span>查看所在目录</span>
                    </button>
                  )}
                  {effectiveIsLocalHost && (
                    <button
                      type="button"
                      className="files-mini-btn"
                      onClick={() =>
                        void handleOpenExternalWithSystemApp(activeViewerPath)
                      }
                      title="使用本机默认系统应用打开此文件"
                      data-testid="files-external-open-os"
                    >
                      <ExternalLink size={11} aria-hidden="true" />
                      <span>用系统应用打开</span>
                    </button>
                  )}
                </div>
                {externalActionError && (
                  <div className="files-external-action-error" role="alert">
                    {externalActionError}
                  </div>
                )}
              </div>
            )}

            {activeFileTruncated && !activeFileBinary && !activeFileOversized && (
              <div
                className="files-truncated-bar"
                role="status"
                data-testid={
                  isViewingExternalFile
                    ? "files-external-truncated"
                    : "files-workspace-truncated"
                }
              >
                文件体积较大（{formatFileBytes(activeFileSize)}），已按预览上限截断显示
              </div>
            )}

            <div
              ref={codeScrollRef}
              className={`files-code-scroll${isMarkdownPreview ? " markdown-preview" : ""}${isImagePreviewActive ? " image-preview" : ""}`}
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
                    onClick={() => handleRefreshFile()}
                  >
                    <RefreshCw size={12} />
                    <span>重试</span>
                  </button>
                </div>
              ) : isOversizedImage ? (
                <div
                  className="empty-state files-image-fallback"
                  data-testid="files-image-oversized"
                >
                  <span>
                    图片过大（{formatFileBytes(activeFileSize)}
                    {activeFileMaxImageBytes
                      ? `，超过 ${formatFileBytes(activeFileMaxImageBytes)} 预览上限`
                      : "，超过预览上限"}
                    ）
                  </span>
                  <div className="files-image-fallback-actions">
                    {isViewingExternalFile &&
                      activeExternalFile.parentDir &&
                      bridge.listHostFiles && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() =>
                            void openExternalBrowseDir(
                              activeExternalFile.parentDir,
                              containingAdditionalDir ? "additional" : "external",
                            )
                          }
                        >
                          <FolderOpen size={12} />
                          <span>查看所在目录</span>
                        </button>
                      )}
                    {effectiveIsLocalHost &&
                      (isViewingExternalFile ||
                        (effectiveCwd && selectedPath)) && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => {
                            const localTarget = isViewingExternalFile
                              ? activeViewerPath
                              : effectiveCwd && selectedPath
                                ? joinHostWorkspacePath(
                                    effectiveCwd,
                                    selectedPath,
                                  )
                                : "";
                            if (localTarget) {
                              void handleOpenExternalWithSystemApp(localTarget);
                            }
                          }}
                        >
                          <ExternalLink size={12} />
                          <span>用系统应用打开</span>
                        </button>
                      )}
                  </div>
                </div>
              ) : rasterImageDataUrl ? (
                <FilesImagePreview
                  src={rasterImageDataUrl}
                  alt={getBasename(activeViewerPath)}
                  fileName={getBasename(activeViewerPath)}
                  fileSize={activeFileSize}
                  mimeType={activeFileMimeType}
                  onOpenLightbox={setLightboxImage}
                />
              ) : isNonPreviewableBinary ? (
                <div
                  className="empty-state files-image-fallback"
                  data-testid={
                    isViewingExternalFile
                      ? "files-external-binary"
                      : "files-binary-notice"
                  }
                >
                  <span>
                    二进制文件，无法以文本预览（{formatFileBytes(activeFileSize)}）
                  </span>
                  <div className="files-image-fallback-actions">
                    {isViewingExternalFile &&
                      activeExternalFile.parentDir &&
                      bridge.listHostFiles && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() =>
                            void openExternalBrowseDir(
                              activeExternalFile.parentDir,
                              containingAdditionalDir ? "additional" : "external",
                            )
                          }
                        >
                          <FolderOpen size={12} />
                          <span>查看所在目录</span>
                        </button>
                      )}
                    {effectiveIsLocalHost &&
                      (isViewingExternalFile ||
                        (effectiveCwd && selectedPath)) && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => {
                            const localTarget = isViewingExternalFile
                              ? activeViewerPath
                              : effectiveCwd && selectedPath
                                ? joinHostWorkspacePath(
                                    effectiveCwd,
                                    selectedPath,
                                  )
                                : "";
                            if (localTarget) {
                              void handleOpenExternalWithSystemApp(localTarget);
                            }
                          }}
                        >
                          <ExternalLink size={12} />
                          <span>用系统应用打开</span>
                        </button>
                      )}
                  </div>
                </div>
              ) : content === null ? (
                <div
                  className="empty-state"
                  style={{ color: "var(--metis-text-muted)" }}
                >
                  无法读取该文件内容
                </div>
              ) : isEditingFile ? (
                <div className="files-editor-wrap" data-testid="files-editor-wrap">
                  <textarea
                    ref={editorTextareaRef}
                    className="files-editor-textarea mono"
                    value={editDraft}
                    onChange={(e) => {
                      setEditDraft(e.target.value);
                      if (editError) setEditError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                        e.preventDefault();
                        e.stopPropagation();
                        if (isEditDirty && !savingEdit) {
                          void handleSaveEdit();
                        }
                        return;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!isEditDirty) {
                          exitEditMode();
                        }
                      }
                    }}
                    spellCheck={false}
                    aria-label="直接编辑文件内容"
                    data-testid="files-edit-textarea"
                  />
                </div>
              ) : isSvgPreview ? (
                svgImageDataUrl ? (
                  <FilesImagePreview
                    src={svgImageDataUrl}
                    alt={getBasename(activeViewerPath)}
                    fileName={getBasename(activeViewerPath)}
                    fileSize={activeFileSize}
                    mimeType="image/svg+xml"
                    onOpenLightbox={setLightboxImage}
                  />
                ) : (
                  <div
                    className="empty-state files-image-fallback"
                    data-testid="files-svg-invalid"
                  >
                    <span>该 SVG 内容无效或无法安全预览</span>
                    <div className="files-image-fallback-actions">
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setSvgViewMode("source")}
                        data-testid="files-svg-fallback-source"
                      >
                        <Code2 size={12} />
                        <span>查看源码</span>
                      </button>
                    </div>
                  </div>
                )
              ) : isMarkdownPreview ? (
                <div
                  className="files-markdown-body"
                  data-testid="files-markdown-preview"
                  data-selectable="true"
                >
                  <MarkdownBody
                    content={content}
                    onOpenFile={handleMarkdownOpenFile}
                    resolveImageSrc={markdownImageResolver}
                  />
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
                      <span className="files-line-text">
                        {renderHighlightedLineTokens(highlightedLines[idx], line)}
                      </span>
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
      <ImageLightbox
        item={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />
    </div>
  );
}
