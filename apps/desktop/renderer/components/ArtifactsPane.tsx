import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FileCode2,
  FileText,
  Image as ImageIcon,
  List,
  ListTree,
  PanelLeftClose,
  PanelLeftOpen,
  Quote,
  RefreshCw,
  Search,
  WifiOff,
  X,
} from "lucide-react";
import type {
  MetisSessionArtifact,
  MetisSessionArtifactContent,
} from "@metis/protocol/runtime";
import { useMetisBridge } from "../bridge/context";
import { createMarkdownImageResolver } from "../bridge/markdown-image-resolver";
import {
  dirnamePosixOrHost,
  resolveFileRefForWorkspace,
  type OpenFileReferenceOptions,
  type ParsedFileReference,
} from "../bridge/path-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type { ComposerAttachment } from "../bridge/types";
import { formatBinding } from "../keyboard/registry";
import {
  collectAllSectionIds,
  findSectionPathIds,
  parseMarkdownOutline,
  type MarkdownSection,
} from "./artifacts-outline";
import {
  buildArtifactComposerAttachment,
  buildSafeImageDataUrl,
  formatArtifactBytes,
  formatArtifactKindLabel,
  getArtifactDisplayTitle,
  sortArtifactsByRecency,
  type FocusedArtifactTarget,
} from "./artifacts-utils";
import { MarkdownBody } from "./MarkdownBody";
import {
  PromoteArtifactPopover,
  buildDefaultSessionArtifactPromotePath,
} from "./PromoteArtifactPopover";
import {
  SelectionPopover,
  type SelectionPopoverAction,
} from "./SelectionPopover";
import { getSelectionRect, MAX_SNIPPET_CHARS } from "./selection-utils";

export type ArtifactsViewState =
  | "empty"
  | "loading"
  | "ready"
  | "offline"
  | "error";

export type ArtifactsDrawerTab = "docs" | "toc";

export interface ArtifactsPaneProps {
  nodeId?: string;
  cwd?: string;
  sessionId?: string;
  artifacts: readonly MetisSessionArtifact[];
  /** Actual numeric inspector pane width (px). */
  paneWidth?: number;
  /** Whether the inspector is currently in full-width mode. */
  fullWidth?: boolean;
  /**
   * @deprecated Legacy width switch retained solely for backwards-compatible
   * callers/tests that do not pass `paneWidth`/`fullWidth`.
   */
  wide?: boolean;
  active: boolean;
  /** Incremented by InspectorPane when `[` is pressed while Inspector has focus. */
  drawerToggleNonce?: number;
  hostOffline?: boolean;
  focusedArtifactTarget?: FocusedArtifactTarget | null;
  onAddAttachment?: (item: ComposerAttachment) => void;
  onOpenFile?: (
    target: ParsedFileReference,
    options?: OpenFileReferenceOptions,
  ) => void;
  onReturnFocusToCanvas?: () => void;
  /** Optional initial content for deterministic tests / pre-hydrated previews. */
  initialContent?: MetisSessionArtifactContent | null;
  /** Optional initial error message for deterministic tests. */
  initialError?: string | null;
  /** Optional initial drawer open state for deterministic tests. */
  initialDrawerOpen?: boolean;
}

const MAX_CACHED_ARTIFACTS = 32;
const DOCKED_DRAWER_MIN_PANE_WIDTH = 640;
const DEFAULT_DRAWER_WIDTH = 220;
const MIN_DRAWER_WIDTH = 160;
const MAX_DRAWER_WIDTH = 380;
const MIN_READER_WIDTH = 240;
const DRAWER_RESIZER_SIZE = 7;
const KEYBOARD_NUDGE = 16;
const DOC_FILTER_THRESHOLD = 5;

const DRAWER_OPEN_STORAGE_KEY = "metis:inspector:artifacts-drawer-open";
const DRAWER_WIDTH_STORAGE_KEY = "metis:inspector:artifacts-drawer-width";

interface TextSelectionState {
  readonly text: string;
  readonly rect: DOMRect;
}

function clampDrawerWidth(width: number, containerWidth = 0): number {
  const maxByContainer =
    containerWidth > 0
      ? Math.max(
          MIN_DRAWER_WIDTH,
          Math.min(
            MAX_DRAWER_WIDTH,
            containerWidth - DRAWER_RESIZER_SIZE - MIN_READER_WIDTH,
          ),
        )
      : MAX_DRAWER_WIDTH;
  return Math.min(maxByContainer, Math.max(MIN_DRAWER_WIDTH, Math.round(width)));
}

function loadDrawerOpen(fallback: boolean): boolean {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(DRAWER_OPEN_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Ignore storage read failures in restricted environments
  }
  return fallback;
}

function saveDrawerOpen(open: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DRAWER_OPEN_STORAGE_KEY, open ? "true" : "false");
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

function loadDrawerWidth(): number {
  if (typeof window === "undefined") return DEFAULT_DRAWER_WIDTH;
  try {
    const raw = window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_DRAWER_WIDTH;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_DRAWER_WIDTH;
    return clampDrawerWidth(parsed);
  } catch {
    return DEFAULT_DRAWER_WIDTH;
  }
}

function saveDrawerWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DRAWER_WIDTH_STORAGE_KEY,
      String(Math.round(width)),
    );
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

function putBoundedArtifactCache(
  cache: Map<string, MetisSessionArtifactContent>,
  key: string,
  value: MetisSessionArtifactContent,
): void {
  cache.delete(key);
  while (cache.size >= MAX_CACHED_ARTIFACTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, value);
}

function buildArtifactPassageAttachment(
  artifact: MetisSessionArtifact,
  selectedText: string,
): ComposerAttachment {
  const displayTitle = getArtifactDisplayTitle(artifact);
  const safePath = artifact.relativePath || artifact.name;
  const trimmed = selectedText.trim();
  const truncated = trimmed.length > MAX_SNIPPET_CHARS;
  const content = truncated ? trimmed.slice(0, MAX_SNIPPET_CHARS) : trimmed;
  const preview = trimmed.replace(/\s+/g, " ").slice(0, 48);
  return {
    id: `artifact-quote-${artifact.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "file_snippet",
    label: `${displayTitle} (节选)`,
    detail: preview ? `产物 · ${safePath} · ${preview}` : `产物 · ${safePath}`,
    filePath: safePath,
    content,
    ...(truncated ? { truncated: true } : {}),
  };
}

function ArtifactKindIcon({ kind }: { kind: MetisSessionArtifact["kind"] }) {
  if (kind === "image") return <ImageIcon size={13} aria-hidden="true" />;
  if (kind === "markdown") return <FileText size={13} aria-hidden="true" />;
  return <FileCode2 size={13} aria-hidden="true" />;
}

function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function resolveArtifactImageMatch(
  rawSrc: string,
  activeArtifactBaseDir: string | null,
  imageArtifactsByPath: ReadonlyMap<string, MetisSessionArtifact>,
): MetisSessionArtifact | null {
  const rawCleanSrc =
    rawSrc.trim().split(/[?#]/, 1)[0]?.replace(/\\/g, "/") ?? "";
  if (!rawCleanSrc) return null;
  let cleanSrc = rawCleanSrc;
  if (rawCleanSrc.includes("%")) {
    try {
      cleanSrc = decodeURIComponent(rawCleanSrc).replace(/\\/g, "/");
    } catch {
      cleanSrc = rawCleanSrc;
    }
  }
  const resolved = resolveFileRefForWorkspace(
    cleanSrc,
    undefined,
    activeArtifactBaseDir ? { baseDir: activeArtifactBaseDir } : undefined,
  );
  if (resolved.kind !== "workspace") return null;
  return (
    imageArtifactsByPath.get(resolved.relativePath) ??
    imageArtifactsByPath.get(cleanSrc.replace(/^(?:\.\/)+/, "")) ??
    null
  );
}

/**
 * Inline Markdown renderer for collapsible heading text so nested inline code
 * inside bold (`**`code`**`), CJK bold emphasis, and LaTeX render consistently
 * without block wrappers or nested clickable buttons inside headings.
 */
export function renderHeadingInline(rawTitle: string): ReactNode {
  return <MarkdownBody content={rawTitle} compact inline />;
}

interface HeadingTagProps {
  level: MarkdownSection["level"];
  id: string;
  children: ReactNode;
}

function HeadingTag({ level, id, children }: HeadingTagProps) {
  if (level === 1) {
    return (
      <h1 id={id} className="artifacts-heading">
        {children}
      </h1>
    );
  }
  if (level === 2) {
    return (
      <h2 id={id} className="artifacts-heading">
        {children}
      </h2>
    );
  }
  if (level === 3) {
    return (
      <h3 id={id} className="artifacts-heading">
        {children}
      </h3>
    );
  }
  return (
    <h4 id={id} className="artifacts-heading">
      {children}
    </h4>
  );
}

interface MarkdownSectionViewProps {
  section: MarkdownSection;
  collapsedIds: ReadonlySet<string>;
  onToggleSection: (id: string, altKey: boolean) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
  resolveImageSrc?: (rawSrc: string) => Promise<string | null>;
}

function MarkdownSectionView({
  section,
  collapsedIds,
  onToggleSection,
  onOpenFile,
  resolveImageSrc,
}: MarkdownSectionViewProps) {
  const isCollapsed = collapsedIds.has(section.id);
  const headingDomId = `artifact-heading-${section.id}`;
  return (
    <section
      className={`artifacts-section level-${section.level}${isCollapsed ? " collapsed" : ""}`}
      data-section-id={section.id}
      data-section-level={section.level}
    >
      <div className={`artifacts-heading-row level-${section.level}`}>
        <button
          type="button"
          className={`artifacts-fold-btn${isCollapsed ? " collapsed" : ""}`}
          onClick={(e) => onToggleSection(section.id, e.altKey)}
          aria-expanded={!isCollapsed}
          aria-label={
            isCollapsed
              ? `展开章节：${section.title}`
              : `折叠章节：${section.title}`
          }
          title={
            isCollapsed
              ? "展开章节（Alt+点击全部展开/折叠）"
              : "折叠章节（Alt+点击全部折叠/展开）"
          }
          data-non-selectable="true"
          data-testid={`artifact-section-toggle-${section.id}`}
        >
          {isCollapsed ? (
            <ChevronRight size={12} aria-hidden="true" />
          ) : (
            <ChevronDown size={12} aria-hidden="true" />
          )}
        </button>
        <HeadingTag level={section.level} id={headingDomId}>
          {renderHeadingInline(section.rawTitle)}
        </HeadingTag>
        {isCollapsed && (
          <button
            type="button"
            className="artifacts-collapsed-cue"
            onClick={(e) => onToggleSection(section.id, e.altKey)}
            aria-label={`展开章节：${section.title}`}
            title="点击展开章节"
            data-non-selectable="true"
          >
            …
          </button>
        )}
      </div>
      {!isCollapsed && (
        <>
          {section.bodyMarkdown && (
            <div className="artifacts-section-body">
              <MarkdownBody
                content={section.bodyMarkdown}
                onOpenFile={onOpenFile}
                resolveImageSrc={resolveImageSrc}
              />
            </div>
          )}
          {section.children.length > 0 && (
            <div className="artifacts-section-children">
              {section.children.map((child) => (
                <MarkdownSectionView
                  key={child.id}
                  section={child}
                  collapsedIds={collapsedIds}
                  onToggleSection={onToggleSection}
                  onOpenFile={onOpenFile}
                  resolveImageSrc={resolveImageSrc}
                />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function ArtifactsPane({
  nodeId,
  cwd,
  sessionId,
  artifacts,
  paneWidth,
  fullWidth = false,
  wide,
  active,
  drawerToggleNonce = 0,
  hostOffline = false,
  focusedArtifactTarget,
  onAddAttachment,
  onOpenFile,
  onReturnFocusToCanvas,
  initialContent,
  initialError,
  initialDrawerOpen,
}: ArtifactsPaneProps) {
  const { bridge, snapshot } = useMetisBridge();
  const matchedSession = sessionId
    ? snapshot?.sessions.find((s) => s.id === sessionId)
    : undefined;
  const effectiveNodeId =
    nodeId?.trim() ||
    matchedSession?.hostId?.trim() ||
    snapshot?.activeWorkspace?.hostId?.trim() ||
    snapshot?.hosts[0]?.id ||
    "";
  const effectiveCwd =
    cwd?.trim() ||
    matchedSession?.cwd?.trim() ||
    snapshot?.activeWorkspace?.worktreePath?.trim() ||
    snapshot?.activeWorkspace?.cwd?.trim() ||
    undefined;
  const sortedArtifacts = useMemo(
    () => sortArtifactsByRecency(artifacts),
    [artifacts],
  );

  // Determine whether drawer docks inline or overlays the reader when opened.
  // NEVER auto-opens the drawer when paneWidth grows.
  const usesLegacyWideProp =
    paneWidth === undefined && fullWidth === false && wide !== undefined;
  const isDockedLayout = Boolean(
    fullWidth ||
      (paneWidth !== undefined
        ? paneWidth >= DOCKED_DRAWER_MIN_PANE_WIDTH
        : wide),
  );
  const isOverlayLayout = !isDockedLayout;

  const [selectedId, setSelectedId] = useState<string | null>(() => {
    if (focusedArtifactTarget?.artifactId) {
      return focusedArtifactTarget.artifactId;
    }
    if (focusedArtifactTarget?.relativePath) {
      const hit = sortedArtifacts.find(
        (a) => a.relativePath === focusedArtifactTarget.relativePath,
      );
      if (hit) return hit.id;
    }
    return sortedArtifacts[0]?.id ?? null;
  });
  const [content, setContent] = useState<MetisSessionArtifactContent | null>(
    initialContent ?? null,
  );
  const [loading, setLoading] = useState<boolean>(
    () =>
      !initialContent &&
      !initialError &&
      !hostOffline &&
      sortedArtifacts.length > 0,
  );
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [updatedPulse, setUpdatedPulse] = useState(false);

  // User-controlled drawer state (default closed in production; persisted in localStorage)
  const [drawerOpen, setDrawerOpen] = useState<boolean>(() => {
    if (initialDrawerOpen !== undefined) return initialDrawerOpen;
    const legacyFallback = usesLegacyWideProp && wide === true;
    return loadDrawerOpen(legacyFallback);
  });
  const [drawerWidth, setDrawerWidth] = useState<number>(() =>
    loadDrawerWidth(),
  );
  const [draggingDrawer, setDraggingDrawer] = useState(false);
  const [drawerTabOverride, setDrawerTabOverride] =
    useState<ArtifactsDrawerTab | null>(null);
  const [docFilter, setDocFilter] = useState("");
  const [docMenuOpen, setDocMenuOpen] = useState(false);

  // Section collapse + active TOC tracking
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(
    () => new Set(),
  );
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);

  // Local text selection popover state
  const [selectionState, setSelectionState] =
    useState<TextSelectionState | null>(null);

  const cacheRef = useRef<Map<string, MetisSessionArtifactContent>>(new Map());
  const seenRevisionRef = useRef<Map<string, string>>(new Map());
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef<string | undefined>(sessionId);
  activeSessionIdRef.current = sessionId;
  const splitRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const docListRef = useRef<HTMLElement | null>(null);
  const docMenuRef = useRef<HTMLDivElement | null>(null);
  const readerScrollRef = useRef<HTMLDivElement | null>(null);
  const docBodyRef = useRef<HTMLDivElement | null>(null);
  const drawerWidthRef = useRef(drawerWidth);
  drawerWidthRef.current = drawerWidth;
  const dragStartRef = useRef<{
    startX: number;
    startWidth: number;
    containerWidth: number;
  } | null>(null);
  const selectingTextRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const updatedTimerRef = useRef<number | null>(null);
  const lastToggleNonceRef = useRef(drawerToggleNonce);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (updatedTimerRef.current !== null) {
        window.clearTimeout(updatedTimerRef.current);
      }
    };
  }, []);

  const toggleDrawer = useCallback(() => {
    setDraggingDrawer(false);
    dragStartRef.current = null;
    setDrawerOpen((prev) => {
      const next = !prev;
      saveDrawerOpen(next);
      return next;
    });
  }, []);

  const closeOverlayDrawerIfNeeded = useCallback(() => {
    if (isOverlayLayout) {
      setDrawerOpen(false);
      saveDrawerOpen(false);
    }
  }, [isOverlayLayout]);

  // Respond to InspectorPane `[` toggle signal when focus was on the outer <aside>
  useEffect(() => {
    if (drawerToggleNonce === lastToggleNonceRef.current) return;
    lastToggleNonceRef.current = drawerToggleNonce;
    if (drawerToggleNonce > 0 && active) {
      toggleDrawer();
    }
  }, [drawerToggleNonce, active, toggleDrawer]);

  // Sync focused target when explicitly opened from ThreadHeader / Scheme B / `/artifact`.
  useEffect(() => {
    if (!focusedArtifactTarget) return;
    if (focusedArtifactTarget.artifactId) {
      const exists = sortedArtifacts.some(
        (a) => a.id === focusedArtifactTarget.artifactId,
      );
      if (exists) {
        setSelectedId(focusedArtifactTarget.artifactId);
        return;
      }
    }
    if (focusedArtifactTarget.relativePath) {
      const hit = sortedArtifacts.find(
        (a) => a.relativePath === focusedArtifactTarget.relativePath,
      );
      if (hit) {
        setSelectedId(hit.id);
      }
    }
  }, [
    focusedArtifactTarget?.artifactId,
    focusedArtifactTarget?.relativePath,
    focusedArtifactTarget?.nonce,
    sortedArtifacts,
  ]);

  // Keep selectedId valid when artifact list changes or session switches.
  useEffect(() => {
    if (sortedArtifacts.length === 0) {
      reqSeqRef.current += 1;
      setSelectedId(null);
      setContent(null);
      setError(null);
      setLoading(false);
      return;
    }
    setSelectedId((prev) =>
      prev && sortedArtifacts.some((a) => a.id === prev)
        ? prev
        : (sortedArtifacts[0]?.id ?? null),
    );
  }, [sessionId, sortedArtifacts]);

  const activeArtifact = useMemo(
    () =>
      (selectedId
        ? sortedArtifacts.find((a) => a.id === selectedId)
        : undefined) ??
      sortedArtifacts[0] ??
      null,
    [selectedId, sortedArtifacts],
  );
  const activeArtifactIdRef = useRef<string | null>(activeArtifact?.id ?? null);
  activeArtifactIdRef.current = activeArtifact?.id ?? null;

  const activeArtifactBaseDir = useMemo(() => {
    const rawPath = activeArtifact?.relativePath?.trim();
    if (!rawPath) return null;
    return dirnamePosixOrHost(rawPath) || null;
  }, [activeArtifact?.relativePath]);

  const handleOpenArtifactFile = useMemo(() => {
    if (!onOpenFile) return undefined;
    return (target: ParsedFileReference) => {
      onOpenFile(target, {
        ...(effectiveCwd ? { baseCwd: effectiveCwd } : {}),
        ...(activeArtifactBaseDir ? { baseDir: activeArtifactBaseDir } : {}),
      });
    };
  }, [onOpenFile, effectiveCwd, activeArtifactBaseDir]);

  const imageArtifactsSignature = useMemo(() => {
    const parts: string[] = [];
    for (const art of sortedArtifacts) {
      if (art.kind !== "image") continue;
      parts.push(`${art.id}\0${art.relativePath}\0${art.revision}`);
    }
    return parts.join("\n");
  }, [sortedArtifacts]);

  const sortedArtifactsRef = useRef(sortedArtifacts);
  sortedArtifactsRef.current = sortedArtifacts;

  const markdownImageResolver = useMemo(() => {
    const workspaceResolver = createMarkdownImageResolver({
      bridge,
      nodeId: effectiveNodeId,
      workspaceCwd: effectiveCwd,
      baseDir: activeArtifactBaseDir,
      sessionId,
    });
    const imageArtifactsByPath = new Map<string, MetisSessionArtifact>();
    for (const art of sortedArtifactsRef.current) {
      if (art.kind !== "image") continue;
      const norm = art.relativePath
        .replace(/\\/g, "/")
        .replace(/^(?:\.\/)+/, "");
      if (norm) imageArtifactsByPath.set(norm, art);
    }
    return async (rawSrc: string): Promise<string | null> => {
      const fromWorkspace = await workspaceResolver(rawSrc);
      if (fromWorkspace) return fromWorkspace;
      if (
        !sessionId ||
        imageArtifactsByPath.size === 0 ||
        typeof bridge.readSessionArtifact !== "function"
      ) {
        return null;
      }
      const matched = resolveArtifactImageMatch(
        rawSrc,
        activeArtifactBaseDir,
        imageArtifactsByPath,
      );
      if (!matched) return null;
      try {
        const res = await bridge.readSessionArtifact(sessionId, {
          artifactId: matched.id,
          relativePath: matched.relativePath,
        });
        if (!res) return null;
        return buildSafeImageDataUrl(res.artifact.mimeType, res.content);
      } catch {
        return null;
      }
    };
  }, [
    bridge,
    effectiveNodeId,
    effectiveCwd,
    activeArtifactBaseDir,
    sessionId,
    imageArtifactsSignature,
  ]);

  const effectiveContent = useMemo(
    () =>
      content &&
      activeArtifact &&
      content.artifact.id === activeArtifact.id &&
      (!sessionId || content.artifact.sessionId === sessionId)
        ? content
        : null,
    [content, activeArtifact, sessionId],
  );

  const isMarkdownDoc =
    activeArtifact?.kind === "markdown" && effectiveContent !== null;
  const parsedDoc = useMemo(
    () =>
      isMarkdownDoc && effectiveContent
        ? parseMarkdownOutline(effectiveContent.content)
        : null,
    [isMarkdownDoc, effectiveContent],
  );
  const allSectionIds = useMemo(
    () => (parsedDoc ? collectAllSectionIds(parsedDoc.sections) : []),
    [parsedDoc],
  );

  // Auto-default drawer tab: `toc` when only 1 doc (and markdown), `docs` when multiple
  const defaultDrawerTab: ArtifactsDrawerTab =
    sortedArtifacts.length <= 1 && activeArtifact?.kind === "markdown"
      ? "toc"
      : "docs";
  const effectiveDrawerTab: ArtifactsDrawerTab =
    activeArtifact?.kind !== "markdown"
      ? "docs"
      : (drawerTabOverride ?? defaultDrawerTab);

  // Filtered artifacts for drawer list when > 5 docs
  const filteredArtifacts = useMemo(() => {
    const q = docFilter.trim().toLowerCase();
    if (!q) return sortedArtifacts;
    return sortedArtifacts.filter((item) => {
      const title = getArtifactDisplayTitle(item).toLowerCase();
      return (
        title.includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.relativePath.toLowerCase().includes(q)
      );
    });
  }, [sortedArtifacts, docFilter]);

  // Reset per-document transient UI state on artifact or session change
  useEffect(() => {
    if (updatedTimerRef.current !== null) {
      window.clearTimeout(updatedTimerRef.current);
      updatedTimerRef.current = null;
    }
    setUpdatedPulse(false);
    setCollapsedSections(new Set());
    setActiveHeadingId(null);
    setSelectionState(null);
    setDocMenuOpen(false);
    if (readerScrollRef.current) {
      readerScrollRef.current.scrollTop = 0;
    }
  }, [sessionId, activeArtifact?.id]);

  // Reset manual drawer tab override when session changes
  useEffect(() => {
    setDrawerTabOverride(null);
    setDocFilter("");
  }, [sessionId]);

  // Close breadcrumb doc popover on outside click
  useEffect(() => {
    if (!docMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const container = docMenuRef.current;
      if (container && e.target instanceof Node && container.contains(e.target)) {
        return;
      }
      setDocMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [docMenuOpen]);

  // Draggable docked drawer resizer mouse tracking
  useEffect(() => {
    if (!draggingDrawer || !drawerOpen || !isDockedLayout) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const next = clampDrawerWidth(
        start.startWidth + (e.clientX - start.startX),
        start.containerWidth,
      );
      drawerWidthRef.current = next;
      setDrawerWidth(next);
    };
    const onUp = () => {
      saveDrawerWidth(drawerWidthRef.current);
      setDraggingDrawer(false);
      dragStartRef.current = null;
    };
    document.body.style.cursor = "col-resize";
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
  }, [draggingDrawer, drawerOpen, isDockedLayout]);

  // Track active heading in TOC as user scrolls
  useEffect(() => {
    if (!active || !parsedDoc || parsedDoc.toc.length === 0) {
      setActiveHeadingId(null);
      return;
    }
    const scrollEl = readerScrollRef.current;
    if (!scrollEl) return;

    const updateActiveFromScroll = () => {
      const containerTop = scrollEl.getBoundingClientRect().top;
      const headings = scrollEl.querySelectorAll<HTMLElement>(
        ".artifacts-section[data-section-id]",
      );
      let current: string | null = parsedDoc.toc[0]?.id ?? null;
      for (const el of headings) {
        const rect = el.getBoundingClientRect();
        if (rect.top - containerTop <= 36) {
          const id = el.dataset.sectionId;
          if (id) current = id;
        } else {
          break;
        }
      }
      setActiveHeadingId(current);
    };

    updateActiveFromScroll();

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver === "function") {
      observer = new IntersectionObserver(
        () => {
          updateActiveFromScroll();
        },
        {
          root: scrollEl,
          rootMargin: "0px 0px -75% 0px",
          threshold: [0, 1],
        },
      );
      const sections = scrollEl.querySelectorAll<HTMLElement>(
        ".artifacts-section[data-section-id]",
      );
      for (const el of sections) {
        observer.observe(el);
      }
    }

    scrollEl.addEventListener("scroll", updateActiveFromScroll, {
      passive: true,
    });
    return () => {
      observer?.disconnect();
      scrollEl.removeEventListener("scroll", updateActiveFromScroll);
    };
  }, [active, parsedDoc, collapsedSections]);

  const loadArtifactContent = useCallback(
    async (
      targetSessionId: string,
      artifact: MetisSessionArtifact,
      opts?: { readonly preserveScroll?: boolean; readonly force?: boolean },
    ) => {
      const mySeq = ++reqSeqRef.current;
      const cacheKey = `${targetSessionId}:${artifact.id}`;
      const cached = cacheRef.current.get(cacheKey);
      if (cached) {
        putBoundedArtifactCache(cacheRef.current, cacheKey, cached);
      }
      const isRevisionFresh =
        cached && cached.artifact.revision === artifact.revision;

      if (hostOffline) {
        if (cached) {
          setContent(cached);
          setError(null);
          setLoading(false);
        } else {
          setContent(null);
          setError(null);
          setLoading(false);
        }
        return;
      }

      if (isRevisionFresh && !opts?.force) {
        setContent(cached);
        setError(null);
        setLoading(false);
        return;
      }

      const prevScrollTop = opts?.preserveScroll
        ? (readerScrollRef.current?.scrollTop ?? 0)
        : 0;
      if (!cached) {
        setLoading(true);
      }
      setError(null);

      try {
        const result = await bridge.readSessionArtifact?.(targetSessionId, {
          artifactId: artifact.id,
          relativePath: artifact.relativePath,
        });
        if (
          !mountedRef.current ||
          reqSeqRef.current !== mySeq ||
          activeSessionIdRef.current !== targetSessionId ||
          activeArtifactIdRef.current !== artifact.id
        ) {
          return;
        }
        if (result) {
          putBoundedArtifactCache(cacheRef.current, cacheKey, result);
          setContent(result);
          setError(null);
          if (opts?.preserveScroll) {
            window.requestAnimationFrame(() => {
              if (readerScrollRef.current) {
                readerScrollRef.current.scrollTop = prevScrollTop;
              }
            });
          }
        } else {
          setContent(null);
          setError("未找到该产物文档或内容不可用");
        }
      } catch (err) {
        if (
          !mountedRef.current ||
          reqSeqRef.current !== mySeq ||
          activeSessionIdRef.current !== targetSessionId ||
          activeArtifactIdRef.current !== artifact.id
        ) {
          return;
        }
        const message =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "读取产物文档失败";
        setError(message);
      } finally {
        if (
          mountedRef.current &&
          reqSeqRef.current === mySeq &&
          activeSessionIdRef.current === targetSessionId
        ) {
          setLoading(false);
        }
      }
    },
    [bridge, hostOffline],
  );

  // Trigger content fetch when active artifact or its revision changes.
  useEffect(() => {
    if (!active || !sessionId || !activeArtifact) return;
    const revKey = `${sessionId}:${activeArtifact.id}`;
    const prevRev = seenRevisionRef.current.get(revKey);
    const isRevisionUpdate =
      prevRev !== undefined && prevRev !== activeArtifact.revision;
    seenRevisionRef.current.set(revKey, activeArtifact.revision);

    if (isRevisionUpdate) {
      setUpdatedPulse(true);
      if (updatedTimerRef.current !== null) {
        window.clearTimeout(updatedTimerRef.current);
      }
      updatedTimerRef.current = window.setTimeout(() => {
        setUpdatedPulse(false);
        updatedTimerRef.current = null;
      }, 2600);
    }

    void loadArtifactContent(sessionId, activeArtifact, {
      preserveScroll: isRevisionUpdate,
    });
  }, [
    active,
    sessionId,
    activeArtifact?.id,
    activeArtifact?.revision,
    hostOffline,
    loadArtifactContent,
  ]);

  // Text selection sync inside the document body (excludes toolbar chrome)
  const syncTextSelection = useCallback(() => {
    const bodyEl = docBodyRef.current;
    if (!bodyEl || !activeArtifact || bodyEl.getClientRects().length === 0) {
      setSelectionState(null);
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionState(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (
      !bodyEl.contains(range.startContainer) ||
      !bodyEl.contains(range.endContainer)
    ) {
      setSelectionState(null);
      return;
    }
    const text = sel.toString();
    if (!text.trim()) {
      setSelectionState(null);
      return;
    }
    const rect = getSelectionRect(range);
    if (!rect) {
      setSelectionState(null);
      return;
    }
    setSelectionState({ text, rect });
  }, [activeArtifact]);

  useEffect(() => {
    if (!active) {
      setSelectionState(null);
      selectingTextRef.current = false;
      return;
    }
    const onWindowMouseUp = () => {
      if (selectingTextRef.current) {
        selectingTextRef.current = false;
        syncTextSelection();
      }
    };
    const onWindowBlur = () => {
      selectingTextRef.current = false;
    };
    window.addEventListener("mouseup", onWindowMouseUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("mouseup", onWindowMouseUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [active, syncTextSelection]);

  useEffect(() => {
    if (!selectionState) return;
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setSelectionState(null);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [selectionState]);

  // Global Mod+. quote-selection listener for ArtifactsPane
  useEffect(() => {
    if (!active || !onAddAttachment || !activeArtifact) return;
    const onQuoteSelection = (e: Event) => {
      if (e.defaultPrevented) return;
      const bodyEl = docBodyRef.current;
      if (!bodyEl || bodyEl.getClientRects().length === 0) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (
        !bodyEl.contains(range.startContainer) ||
        !bodyEl.contains(range.endContainer)
      ) {
        return;
      }
      const text = sel.toString();
      if (!text.trim()) return;
      e.preventDefault();
      onAddAttachment(buildArtifactPassageAttachment(activeArtifact, text));
      sel.removeAllRanges();
      setSelectionState(null);
    };
    window.addEventListener("metis:quote-selection", onQuoteSelection);
    return () => {
      window.removeEventListener("metis:quote-selection", onQuoteSelection);
    };
  }, [active, onAddAttachment, activeArtifact]);

  const handleRefresh = useCallback(async () => {
    if (!sessionId || hostOffline || refreshing) return;
    const refreshSessionId = sessionId;
    setRefreshing(true);
    try {
      const updated = await bridge.listSessionArtifacts?.(refreshSessionId);
      if (
        !mountedRef.current ||
        activeSessionIdRef.current !== refreshSessionId
      ) {
        return;
      }
      const nextTarget =
        (activeArtifact
          ? updated?.find((a) => a.id === activeArtifact.id)
          : undefined) ??
        activeArtifact ??
        updated?.[0];
      if (nextTarget) {
        await loadArtifactContent(refreshSessionId, nextTarget, {
          preserveScroll: true,
          force: true,
        });
      }
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }, [
    sessionId,
    hostOffline,
    refreshing,
    bridge,
    activeArtifact,
    loadArtifactContent,
  ]);

  const handleCopy = useCallback(() => {
    if (!activeArtifact) return;
    const textToCopy =
      activeArtifact.kind === "image"
        ? activeArtifact.relativePath
        : (effectiveContent?.content ?? activeArtifact.relativePath);
    void writeClipboardText(textToCopy);
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1500);
  }, [activeArtifact, effectiveContent]);

  const handleCite = useCallback(() => {
    if (!activeArtifact || !onAddAttachment) return;
    onAddAttachment(
      buildArtifactComposerAttachment(activeArtifact, effectiveContent),
    );
  }, [activeArtifact, effectiveContent, onAddAttachment]);

  const allCollapsed =
    allSectionIds.length > 0 &&
    allSectionIds.every((id) => collapsedSections.has(id));

  const handleToggleAllSections = useCallback(() => {
    if (allSectionIds.length === 0) return;
    setCollapsedSections((prev) => {
      const isAllCollapsed = allSectionIds.every((id) => prev.has(id));
      return isAllCollapsed ? new Set() : new Set(allSectionIds);
    });
  }, [allSectionIds]);

  const handleToggleSection = useCallback(
    (sectionId: string, altKey: boolean) => {
      if (altKey) {
        handleToggleAllSections();
        return;
      }
      setCollapsedSections((prev) => {
        const next = new Set(prev);
        if (next.has(sectionId)) {
          next.delete(sectionId);
        } else {
          next.add(sectionId);
        }
        return next;
      });
    },
    [handleToggleAllSections],
  );

  const handleSelectTocHeading = useCallback(
    (sectionId: string) => {
      if (parsedDoc) {
        const pathIds = findSectionPathIds(parsedDoc.sections, sectionId);
        if (pathIds.length > 0) {
          setCollapsedSections((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const id of pathIds) {
              if (next.delete(id)) changed = true;
            }
            return changed ? next : prev;
          });
        }
      }
      setActiveHeadingId(sectionId);
      closeOverlayDrawerIfNeeded();
      window.requestAnimationFrame(() => {
        const scrollEl = readerScrollRef.current;
        if (!scrollEl) return;
        const target = scrollEl.querySelector<HTMLElement>(
          `.artifacts-section[data-section-id="${escapeCssAttrValue(sectionId)}"]`,
        );
        target?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    },
    [parsedDoc, closeOverlayDrawerIfNeeded],
  );

  const handleSelectArtifact = useCallback(
    (artifactId: string) => {
      setSelectedId(artifactId);
      setDocMenuOpen(false);
      closeOverlayDrawerIfNeeded();
    },
    [closeOverlayDrawerIfNeeded],
  );

  const stepSelection = useCallback(
    (delta: 1 | -1) => {
      const list =
        filteredArtifacts.length > 0 ? filteredArtifacts : sortedArtifacts;
      if (list.length <= 1) return;
      const curIdx = activeArtifact
        ? list.findIndex((a) => a.id === activeArtifact.id)
        : 0;
      const nextIdx = (curIdx + delta + list.length) % list.length;
      const next = list[nextIdx];
      if (next) {
        setSelectedId(next.id);
        window.requestAnimationFrame(() => {
          const listEl = docListRef.current;
          if (!listEl) return;
          const btn = listEl.querySelector<HTMLButtonElement>(
            `button[data-testid="artifact-list-item-${escapeCssAttrValue(next.id)}"]`,
          );
          btn?.focus({ preventScroll: true });
          btn?.scrollIntoView({ block: "nearest" });
        });
      }
    },
    [filteredArtifacts, sortedArtifacts, activeArtifact],
  );

  const startDrawerResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !isDockedLayout) return;
    e.preventDefault();
    const splitRect = splitRef.current?.getBoundingClientRect();
    const drawerRect = drawerRef.current?.getBoundingClientRect();
    dragStartRef.current = {
      startX: e.clientX,
      startWidth:
        drawerRect && drawerRect.width > 0 ? drawerRect.width : drawerWidth,
      containerWidth: splitRect?.width ?? 0,
    };
    setDraggingDrawer(true);
  };

  const handleDrawerResizerDoubleClick = () => {
    drawerWidthRef.current = DEFAULT_DRAWER_WIDTH;
    setDrawerWidth(DEFAULT_DRAWER_WIDTH);
    saveDrawerWidth(DEFAULT_DRAWER_WIDTH);
  };

  const handleDrawerResizerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    let delta = 0;
    if (e.key === "ArrowLeft") delta = -KEYBOARD_NUDGE;
    else if (e.key === "ArrowRight") delta = KEYBOARD_NUDGE;
    if (delta === 0) return;
    e.preventDefault();
    e.stopPropagation();
    const containerWidth = splitRef.current?.getBoundingClientRect().width ?? 0;
    const next = clampDrawerWidth(drawerWidth + delta, containerWidth);
    drawerWidthRef.current = next;
    setDrawerWidth(next);
    saveDrawerWidth(next);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key === "Escape") {
      if (docMenuOpen) {
        e.preventDefault();
        e.stopPropagation();
        setDocMenuOpen(false);
        return;
      }
      if (selectionState) {
        e.preventDefault();
        e.stopPropagation();
        setSelectionState(null);
        window.getSelection()?.removeAllRanges();
        return;
      }
      if (drawerOpen && isOverlayLayout) {
        e.preventDefault();
        e.stopPropagation();
        setDrawerOpen(false);
        saveDrawerOpen(false);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onReturnFocusToCanvas?.();
      return;
    }

    if (isEditableTarget(e.target)) return;
    if (
      e.target instanceof Element &&
      e.target.closest(".artifacts-resizer")
    ) {
      return;
    }

    if (!e.shiftKey && e.key === "[") {
      e.preventDefault();
      e.stopPropagation();
      toggleDrawer();
      return;
    }

    // Scope j/k/ArrowDown/ArrowUp switching STRICTLY to when `.artifacts-list` has focus
    // so arrow keys scroll the document smoothly when reading!
    const isDocsListFocused =
      docListRef.current !== null &&
      e.target instanceof Node &&
      docListRef.current.contains(e.target);

    if (isDocsListFocused && !e.shiftKey) {
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        stepSelection(1);
        return;
      }
      if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        stepSelection(-1);
      }
    }
  };

  const handleDocMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    selectingTextRef.current = true;
  };

  const handleDocMouseUp = () => {
    selectingTextRef.current = false;
    syncTextSelection();
  };

  const handleReaderScroll = () => {
    if (selectionState) {
      syncTextSelection();
    }
  };

  if (sortedArtifacts.length === 0) {
    return (
      <div
        className="artifacts-shell"
        data-testid="artifacts-pane"
        data-artifacts-state="empty"
        data-focus-primary={active ? "true" : undefined}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="diff-state-box" data-testid="artifacts-empty-state">
          <div className="diff-state-icon" aria-hidden="true">
            <FileText size={15} />
          </div>
          <div className="diff-state-title">当前会话暂无产物文档</div>
          <div className="diff-state-desc">
            代理生成的实施计划、调研报告或图表将自动汇总至此，支持安全只读预览与引用。
          </div>
        </div>
      </div>
    );
  }

  const displayTitle = activeArtifact
    ? getArtifactDisplayTitle(activeArtifact)
    : "";
  const activeMetaTooltip = activeArtifact
    ? `${activeArtifact.relativePath} · ${formatArtifactKindLabel(activeArtifact.kind)} · ${formatArtifactBytes(activeArtifact.bytes)}`
    : "";

  const viewState: ArtifactsViewState = loading
    ? "loading"
    : error
      ? "error"
      : hostOffline && !effectiveContent
        ? "offline"
        : "ready";

  const quoteShortcut = formatBinding("mod+.");
  const popoverActions: SelectionPopoverAction[] = [];
  if (selectionState && activeArtifact) {
    if (onAddAttachment) {
      popoverActions.push({
        id: "quote",
        label: "引用选中片段",
        shortcut: quoteShortcut,
        icon: <Quote size={12} />,
        primary: true,
        onSelect: () => {
          onAddAttachment(
            buildArtifactPassageAttachment(activeArtifact, selectionState.text),
          );
          window.getSelection()?.removeAllRanges();
          setSelectionState(null);
        },
      });
    }
    popoverActions.push({
      id: "copy",
      label: "复制",
      icon: <Copy size={12} />,
      primary: !onAddAttachment,
      onSelect: () => {
        void writeClipboardText(selectionState.text);
        setSelectionState(null);
      },
    });
  }

  const renderReaderBody = () => {
    if (viewState === "loading") {
      return (
        <div
          className="artifacts-skeleton"
          role="status"
          aria-live="polite"
          data-testid="artifacts-loading-state"
        >
          <span className="metis-skeleton-bar" style={{ width: "44%" }} />
          <span className="metis-skeleton-bar" style={{ width: "86%" }} />
          <span className="metis-skeleton-bar" style={{ width: "74%" }} />
          <span className="metis-skeleton-bar" style={{ width: "62%" }} />
        </div>
      );
    }

    if (viewState === "error") {
      return (
        <div
          className="diff-state-box"
          role="alert"
          data-testid="artifacts-error-state"
        >
          <div className="diff-state-icon danger" aria-hidden="true">
            <AlertCircle size={15} />
          </div>
          <div className="diff-state-title">无法加载产物文档</div>
          <div className="diff-state-desc">{error}</div>
          <button
            type="button"
            className="btn-secondary diff-state-action"
            disabled={hostOffline}
            onClick={() => {
              if (sessionId && activeArtifact) {
                void loadArtifactContent(sessionId, activeArtifact, {
                  force: true,
                });
              }
            }}
            data-testid="artifacts-retry-btn"
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>重试</span>
          </button>
        </div>
      );
    }

    if (viewState === "offline") {
      return (
        <div
          className="diff-state-box"
          role="status"
          data-testid="artifacts-offline-state"
        >
          <div className="diff-state-icon" aria-hidden="true">
            <WifiOff size={15} />
          </div>
          <div className="diff-state-title">主机已离线</div>
          <div className="diff-state-desc">
            当前产物尚未缓存在本地，恢复主机连接后可重新读取。
          </div>
        </div>
      );
    }

    if (!effectiveContent || !activeArtifact) {
      return null;
    }

    if (activeArtifact.kind === "image") {
      const dataUrl = buildSafeImageDataUrl(
        effectiveContent.artifact.mimeType,
        effectiveContent.content,
      );
      if (!dataUrl) {
        return (
          <div
            className="diff-state-box"
            role="alert"
            data-testid="artifacts-unsafe-image-state"
          >
            <div className="diff-state-icon danger" aria-hidden="true">
              <AlertCircle size={15} />
            </div>
            <div className="diff-state-title">无法安全预览此图片格式</div>
            <div className="diff-state-desc">
              仅支持安全封装的 PNG / JPEG / WebP / GIF / SVG 图片预览。
            </div>
          </div>
        );
      }
      return (
        <div className="artifacts-doc-container artifacts-doc-wide">
          <div
            className="artifacts-image-stage"
            data-testid="artifacts-image-view"
          >
            <img
              className="artifacts-image-preview"
              src={dataUrl}
              alt={displayTitle}
            />
          </div>
        </div>
      );
    }

    if (activeArtifact.kind === "markdown" && parsedDoc) {
      const hasStructuredSections = parsedDoc.sections.length > 0;
      return (
        <div
          ref={docBodyRef}
          className="artifacts-doc-container artifacts-markdown-view"
          data-testid="artifacts-markdown-view"
          data-selectable="true"
          data-select-all-root="true"
          onMouseDown={handleDocMouseDown}
          onMouseUp={handleDocMouseUp}
          onKeyUp={syncTextSelection}
        >
          {hasStructuredSections ? (
            <>
              {parsedDoc.preambleMarkdown && (
                <div className="artifacts-doc-preamble">
                  <MarkdownBody
                    content={parsedDoc.preambleMarkdown}
                    onOpenFile={handleOpenArtifactFile}
                    resolveImageSrc={markdownImageResolver}
                  />
                </div>
              )}
              {parsedDoc.sections.map((section) => (
                <MarkdownSectionView
                  key={section.id}
                  section={section}
                  collapsedIds={collapsedSections}
                  onToggleSection={handleToggleSection}
                  onOpenFile={handleOpenArtifactFile}
                  resolveImageSrc={markdownImageResolver}
                />
              ))}
            </>
          ) : (
            <MarkdownBody
              content={effectiveContent.content}
              onOpenFile={handleOpenArtifactFile}
              resolveImageSrc={markdownImageResolver}
            />
          )}
        </div>
      );
    }

    return (
      <div
        ref={docBodyRef}
        className="artifacts-doc-container artifacts-doc-wide"
        data-select-all-root="true"
        onMouseDown={handleDocMouseDown}
        onMouseUp={handleDocMouseUp}
        onKeyUp={syncTextSelection}
      >
        <pre
          className="artifacts-text-pre mono"
          data-testid="artifacts-text-view"
          data-selectable="true"
        >
          {effectiveContent.content}
        </pre>
      </div>
    );
  };

  const hasMultipleDocs = sortedArtifacts.length > 1;
  const canShowTocTab = activeArtifact?.kind === "markdown";
  const hasFoldableSections = Boolean(
    isMarkdownDoc && parsedDoc && allSectionIds.length > 0,
  );

  return (
    <div
      className="artifacts-shell"
      data-testid="artifacts-pane"
      data-artifacts-state={viewState}
      data-focus-primary={active ? "true" : undefined}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {/* Clean single-row sticky breadcrumb bar */}
      <div className="artifacts-toolbar" data-non-selectable="true">
        <div className="artifacts-toolbar-main">
          <button
            type="button"
            className={`icon-btn icon-btn-sm artifacts-drawer-toggle${drawerOpen ? " active" : ""}`}
            onClick={toggleDrawer}
            aria-label={drawerOpen ? "收起文档侧栏" : "展开文档侧栏"}
            aria-pressed={drawerOpen}
            title="切换侧栏 ([)"
            data-testid="artifacts-drawer-toggle"
          >
            {drawerOpen ? (
              <PanelLeftClose size={13} aria-hidden="true" />
            ) : (
              <PanelLeftOpen size={13} aria-hidden="true" />
            )}
          </button>

          {activeArtifact && (
            <div ref={docMenuRef} className="artifacts-breadcrumb-picker">
              <button
                type="button"
                className={`artifacts-breadcrumb-trigger${hasMultipleDocs ? " interactive" : ""}${docMenuOpen ? " open" : ""}`}
                onClick={() => {
                  if (hasMultipleDocs) setDocMenuOpen((prev) => !prev);
                }}
                aria-haspopup={hasMultipleDocs ? "listbox" : undefined}
                aria-expanded={hasMultipleDocs ? docMenuOpen : undefined}
                aria-label="选择产物文档"
                title={activeMetaTooltip}
                data-testid="artifacts-select"
              >
                <span className="artifacts-breadcrumb-icon">
                  <ArtifactKindIcon kind={activeArtifact.kind} />
                </span>
                <span className="artifacts-breadcrumb-title">
                  {displayTitle}
                </span>
                {hasMultipleDocs && (
                  <ChevronDown
                    size={12}
                    className="artifacts-breadcrumb-caret"
                    aria-hidden="true"
                  />
                )}
              </button>

              {docMenuOpen && hasMultipleDocs && (
                <div
                  className="artifacts-doc-popover"
                  role="listbox"
                  aria-label="切换产物文档"
                  data-testid="artifacts-doc-popover"
                >
                  {sortedArtifacts.map((item) => {
                    const isSelected = activeArtifact.id === item.id;
                    const title = getArtifactDisplayTitle(item);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`artifacts-doc-popover-item${isSelected ? " active" : ""}`}
                        onClick={() => handleSelectArtifact(item.id)}
                        title={item.relativePath}
                      >
                        <span className="artifacts-list-item-icon">
                          <ArtifactKindIcon kind={item.kind} />
                        </span>
                        <span className="artifacts-list-item-copy">
                          <span className="artifacts-list-item-title">
                            {title}
                          </span>
                          <span className="artifacts-list-item-sub mono">
                            {item.relativePath} · {formatArtifactBytes(item.bytes)}
                          </span>
                        </span>
                        {isSelected && (
                          <Check
                            size={12}
                            className="artifacts-doc-popover-check"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {updatedPulse && (
            <span
              className="artifacts-updated-badge"
              role="status"
              data-testid="artifact-updated-pill"
            >
              已更新
            </span>
          )}
        </div>

        <div className="artifacts-toolbar-actions">
          {hasFoldableSections && (
            <button
              type="button"
              className="artifacts-tool-btn"
              onClick={handleToggleAllSections}
              title={
                allCollapsed
                  ? "展开所有章节（Alt+点击任意标题也可切换）"
                  : "折叠所有章节（Alt+点击任意标题也可切换）"
              }
              aria-label={allCollapsed ? "全部展开" : "全部折叠"}
              data-testid="artifact-action-fold-all"
            >
              {allCollapsed ? (
                <ChevronsUpDown size={12} aria-hidden="true" />
              ) : (
                <ChevronsDownUp size={12} aria-hidden="true" />
              )}
              <span>{allCollapsed ? "全部展开" : "全部折叠"}</span>
            </button>
          )}
          {activeArtifact &&
            (activeArtifact.kind === "markdown" ||
              activeArtifact.kind === "text") &&
            effectiveCwd &&
            sessionId &&
            effectiveNodeId && (
              <PromoteArtifactPopover
                nodeId={effectiveNodeId}
                cwd={effectiveCwd}
                workId={matchedSession?.workId}
                sessionId={sessionId}
                sessionArtifactId={activeArtifact.id}
                defaultTargetPath={buildDefaultSessionArtifactPromotePath({
                  relativePath: activeArtifact.relativePath,
                  name: activeArtifact.name,
                  kind: activeArtifact.kind,
                })}
                triggerClassName="artifacts-tool-btn"
                disabled={hostOffline}
                testId="artifact-action-promote"
                onOpenFile={onOpenFile}
              />
            )}
          {onAddAttachment && activeArtifact && (
            <button
              type="button"
              className="artifacts-tool-btn"
              onClick={handleCite}
              title="引用全文到当前输入区（划词可引用选中片段）"
              aria-label="引用当前产物全文"
              data-testid="artifact-action-cite"
            >
              <Quote size={12} aria-hidden="true" />
              <span>引用全文</span>
            </button>
          )}
          {activeArtifact && (
            <button
              type="button"
              className={`artifacts-tool-btn${copied ? " copied" : ""}`}
              onClick={handleCopy}
              title={
                activeArtifact.kind === "image" ? "复制相对路径" : "复制文档内容"
              }
              aria-label={
                activeArtifact.kind === "image" ? "复制相对路径" : "复制内容"
              }
              data-testid="artifact-action-copy"
            >
              {copied ? (
                <Check size={12} aria-hidden="true" />
              ) : (
                <Copy size={12} aria-hidden="true" />
              )}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm artifacts-refresh-btn"
            disabled={hostOffline || refreshing}
            onClick={() => void handleRefresh()}
            title={hostOffline ? "主机离线，暂无法刷新" : "刷新产物列表与内容"}
            aria-label="刷新产物"
            data-testid="artifact-action-refresh"
          >
            <RefreshCw
              size={12}
              className={refreshing ? "spin-slow" : undefined}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {hostOffline && effectiveContent && (
        <div
          className="artifacts-offline-bar"
          role="status"
          data-testid="artifacts-offline-banner"
        >
          <WifiOff size={12} aria-hidden="true" />
          <span>主机已离线 · 显示已缓存内容</span>
        </div>
      )}

      <div
        ref={splitRef}
        className={`artifacts-split ${isDockedLayout ? "docked" : "overlay-capable"}`}
      >
        {drawerOpen && isOverlayLayout && (
          <div
            className="artifacts-drawer-backdrop"
            aria-hidden="true"
            data-testid="artifacts-drawer-backdrop"
            onClick={() => {
              setDrawerOpen(false);
              saveDrawerOpen(false);
            }}
          />
        )}

        {drawerOpen && (
          <aside
            ref={drawerRef}
            className={`artifacts-drawer ${isDockedLayout ? "docked" : "overlay"}`}
            style={isDockedLayout ? { width: drawerWidth } : undefined}
            aria-label="文档导航侧栏"
            data-testid="artifacts-list"
            data-non-selectable="true"
          >
            <div className="artifacts-drawer-header">
              <div
                className="artifacts-drawer-tabs"
                role="tablist"
                aria-label="文档侧栏视图"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveDrawerTab === "docs"}
                  className={`artifacts-drawer-tab${effectiveDrawerTab === "docs" ? " active" : ""}`}
                  onClick={() => setDrawerTabOverride("docs")}
                  data-testid="artifacts-drawer-tab-docs"
                >
                  <List size={11} aria-hidden="true" />
                  <span>文档列表</span>
                  <span className="artifacts-drawer-count tnum">
                    {sortedArtifacts.length}
                  </span>
                </button>
                {canShowTocTab && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveDrawerTab === "toc"}
                    className={`artifacts-drawer-tab${effectiveDrawerTab === "toc" ? " active" : ""}`}
                    onClick={() => setDrawerTabOverride("toc")}
                    data-testid="artifacts-drawer-tab-toc"
                  >
                    <ListTree size={11} aria-hidden="true" />
                    <span>大纲</span>
                  </button>
                )}
              </div>
              {isOverlayLayout && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  onClick={() => {
                    setDrawerOpen(false);
                    saveDrawerOpen(false);
                  }}
                  aria-label="收起侧栏"
                  title="收起侧栏 (Esc)"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>

            {effectiveDrawerTab === "docs" ? (
              <div className="artifacts-drawer-panel">
                {sortedArtifacts.length > DOC_FILTER_THRESHOLD && (
                  <div className="artifacts-drawer-filter">
                    <div className="diff-file-filter-box">
                      <Search
                        size={12}
                        style={{
                          color: "var(--metis-text-muted)",
                          flexShrink: 0,
                        }}
                      />
                      <input
                        type="text"
                        className="diff-file-filter-input"
                        value={docFilter}
                        onChange={(e) => setDocFilter(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) {
                            return;
                          }
                          if (e.key === "Escape" && docFilter) {
                            e.preventDefault();
                            e.stopPropagation();
                            setDocFilter("");
                          }
                        }}
                        placeholder="筛选文档…"
                        aria-label="筛选产物文档"
                        data-testid="artifacts-filter-input"
                      />
                      {docFilter && (
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={() => setDocFilter("")}
                          aria-label="清空文档筛选"
                          title="清空筛选"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <nav
                  ref={docListRef}
                  className="artifacts-list"
                  aria-label="产物文档列表"
                  tabIndex={-1}
                  data-testid="artifacts-docs-nav"
                >
                  {filteredArtifacts.length === 0 ? (
                    <div className="artifacts-drawer-empty">无匹配文档</div>
                  ) : (
                    filteredArtifacts.map((item) => {
                      const isSelected = activeArtifact?.id === item.id;
                      const title = getArtifactDisplayTitle(item);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`artifacts-list-item${isSelected ? " active" : ""}`}
                          aria-current={isSelected ? "true" : undefined}
                          onClick={() => handleSelectArtifact(item.id)}
                          title={item.relativePath}
                          data-testid={`artifact-list-item-${item.id}`}
                        >
                          <span className="artifacts-list-item-icon">
                            <ArtifactKindIcon kind={item.kind} />
                          </span>
                          <span className="artifacts-list-item-copy">
                            <span className="artifacts-list-item-title">
                              {title}
                            </span>
                            <span className="artifacts-list-item-sub mono">
                              {item.relativePath} ·{" "}
                              {formatArtifactBytes(item.bytes)}
                            </span>
                          </span>
                        </button>
                      );
                    })
                  )}
                </nav>
              </div>
            ) : (
              <nav
                className="artifacts-toc"
                aria-label="本文大纲"
                data-testid="artifacts-toc"
              >
                {parsedDoc && parsedDoc.toc.length > 0 ? (
                  parsedDoc.toc.map((entry) => {
                    const isActive = activeHeadingId === entry.id;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        className={`artifacts-toc-item level-${entry.level}${isActive ? " active" : ""}`}
                        aria-current={isActive ? "location" : undefined}
                        onClick={() => handleSelectTocHeading(entry.id)}
                        title={entry.title}
                        data-testid={`artifact-toc-item-${entry.id}`}
                      >
                        <span className="artifacts-toc-label">
                          {entry.title}
                        </span>
                      </button>
                    );
                  })
                ) : (
                  <div className="artifacts-drawer-empty">
                    当前文档暂无章节标题
                  </div>
                )}
              </nav>
            )}
          </aside>
        )}

        {drawerOpen && isDockedLayout && (
          <div
            className={`artifacts-resizer${draggingDrawer ? " dragging" : ""}`}
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="调整文档侧栏宽度"
            aria-valuemin={MIN_DRAWER_WIDTH}
            aria-valuemax={MAX_DRAWER_WIDTH}
            aria-valuenow={Math.round(drawerWidth)}
            title="拖拽调整宽度，双击恢复默认"
            data-testid="artifacts-resizer"
            onMouseDown={startDrawerResize}
            onDoubleClick={handleDrawerResizerDoubleClick}
            onKeyDown={handleDrawerResizerKeyDown}
          />
        )}

        <div
          ref={readerScrollRef}
          className="artifacts-reader"
          data-testid="artifacts-reader"
          data-select-scope="artifact"
          onScroll={handleReaderScroll}
        >
          {effectiveContent?.truncated && (
            <div
              className="artifacts-doc-container artifacts-truncated-note"
              role="status"
              data-non-selectable="true"
            >
              内容已按安全预览上限截断显示
            </div>
          )}
          {renderReaderBody()}
        </div>

        {active && selectionState && (
          <SelectionPopover
            rect={selectionState.rect}
            boundsRect={readerScrollRef.current?.getBoundingClientRect() ?? null}
            actions={popoverActions}
            onDismiss={() => setSelectionState(null)}
            testId="artifacts-selection-popover"
          />
        )}
      </div>
    </div>
  );
}
