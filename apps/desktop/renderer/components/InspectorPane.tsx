import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  FileDiff,
  FileText,
  FolderTree,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";
import type { MetisSessionArtifact } from "@metis/protocol/runtime";
import { useMetisBridge } from "../bridge/context";
import { diffRevisionKey } from "../bridge/dsh-normalizers";
import {
  sameWorkspacePath,
  workspaceGitKey,
  type OpenFileReferenceOptions,
  type ParsedFileReference,
} from "../bridge/path-utils";
import type {
  ComposerAttachment,
  DesktopSnapshot,
  InlineDiffComment,
  TurnChangeAnnouncement,
  WorkStatus,
} from "../bridge/types";
import { ArtifactsPane } from "./ArtifactsPane";
import type { FocusedArtifactTarget } from "./artifacts-utils";
import { computeGitStatusFingerprint, DiffView } from "./DiffView";
import {
  buildFocusedFileTarget,
  FilesView,
  type FileSelfEditedEvent,
  type FocusedFileTarget,
} from "./FilesView";
import {
  SegmentedControl,
  type SegmentedControlOption,
} from "./primitives/index";

export { buildFocusedFileTarget };
export type { FileSelfEditedEvent, FocusedArtifactTarget, FocusedFileTarget };
export type InspectorTab = "diff" | "files" | "artifacts";

const BASE_INSPECTOR_TABS: readonly InspectorTab[] = ["diff", "files"];
const ARTIFACTS_ONLY_TABS: readonly InspectorTab[] = ["artifacts"];
const EMPTY_ARTIFACTS: readonly MetisSessionArtifact[] = [];

export function resolveVisibleInspectorTabs(
  artifactCount: number,
  activeTab: InspectorTab,
  codeWorkspaceEnabled = true,
  hasSession = true,
): readonly InspectorTab[] {
  if (!codeWorkspaceEnabled) {
    return hasSession ? ARTIFACTS_ONLY_TABS : [];
  }
  if (!hasSession) {
    return BASE_INSPECTOR_TABS;
  }
  return artifactCount > 0 || activeTab === "artifacts"
    ? (["diff", "files", "artifacts"] as const)
    : BASE_INSPECTOR_TABS;
}

export function stepInspectorTab(
  current: InspectorTab,
  direction: "prev" | "next",
  visibleTabs: readonly InspectorTab[] = BASE_INSPECTOR_TABS,
): InspectorTab {
  const tabs = visibleTabs.length > 0 ? visibleTabs : BASE_INSPECTOR_TABS;
  const idx = tabs.indexOf(current);
  if (idx < 0) return tabs[0] ?? "diff";
  const nextIdx =
    direction === "next"
      ? (idx + 1) % tabs.length
      : (idx - 1 + tabs.length) % tabs.length;
  return tabs[nextIdx] ?? tabs[0] ?? "diff";
}

export function getWorkspaceDisplayLabel(
  cwd?: string,
  workspaceId?: string,
): string {
  const trimmedCwd = cwd?.trim();
  if (trimmedCwd) {
    const cleaned = trimmedCwd.replace(/[/\\]+$/, "");
    if (!cleaned) return "/";
    const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
    const base = idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
    if (base) return base;
  }
  return workspaceId?.trim() || "";
}

export interface ResolvedInspectorWorkspaceContext {
  readonly effectiveNodeId: string;
  readonly effectiveWorkspaceId: string;
  readonly effectiveCwd: string | undefined;
  readonly effectiveHostName: string;
  readonly isRemoteHost: boolean;
  readonly workspaceLabel: string;
  readonly headerIndicator: string;
  readonly headerTooltip: string;
}

export function resolveInspectorWorkspaceContext(params: {
  nodeId?: string;
  workspaceId?: string;
  sessionId?: string;
  cwd?: string;
  hostName?: string;
  snapshot?: Pick<
    DesktopSnapshot,
    "activeWorkspace" | "draftSession" | "hosts" | "sessions"
  > | null;
}): ResolvedInspectorWorkspaceContext {
  const { nodeId, workspaceId, sessionId, cwd, hostName = "", snapshot } =
    params;
  const trimmedSessionId = sessionId?.trim() || "";
  const explicitCwd = cwd?.trim() || undefined;
  const activeWs = snapshot?.activeWorkspace ?? null;
  const activeWsCwd =
    activeWs?.worktreePath?.trim() || activeWs?.cwd?.trim() || undefined;
  const matchedSession = trimmedSessionId
    ? snapshot?.sessions.find((s) => s.id === trimmedSessionId)
    : undefined;
  const effectiveCwd =
    explicitCwd ||
    matchedSession?.cwd?.trim() ||
    activeWsCwd ||
    undefined;
  const preferActiveWorkspaceMeta =
    !trimmedSessionId && !explicitCwd && Boolean(activeWs);
  const effectiveNodeId =
    (preferActiveWorkspaceMeta ? activeWs?.hostId?.trim() : undefined) ||
    nodeId?.trim() ||
    matchedSession?.hostId?.trim() ||
    activeWs?.hostId?.trim() ||
    snapshot?.hosts[0]?.id ||
    "";
  const effectiveWorkspaceId =
    (preferActiveWorkspaceMeta ? activeWs?.project?.trim() : undefined) ||
    workspaceId?.trim() ||
    matchedSession?.project?.trim() ||
    activeWs?.project?.trim() ||
    "";
  const effectiveHost = snapshot?.hosts.find((h) => h.id === effectiveNodeId);
  const effectiveHostName = effectiveHost?.name || hostName;
  const isRemoteHost = Boolean(effectiveHost && !effectiveHost.isLocal);
  const workspaceLabel = getWorkspaceDisplayLabel(
    effectiveCwd,
    effectiveWorkspaceId,
  );
  const headerIndicator = isRemoteHost
    ? workspaceLabel
      ? `${effectiveHostName}/${workspaceLabel}`
      : effectiveHostName
    : workspaceLabel;
  const headerTooltip = effectiveCwd
    ? isRemoteHost && effectiveHostName
      ? `${effectiveHostName} · ${effectiveCwd}`
      : effectiveCwd
    : headerIndicator;
  return {
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveCwd,
    effectiveHostName,
    isRemoteHost,
    workspaceLabel,
    headerIndicator,
    headerTooltip,
  };
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export interface FocusedDiffTarget {
  path: string;
  line?: number;
  turnSeq?: number | null;
  nonce: number;
}

export type AvailableTurn = TurnChangeAnnouncement;

export function computeTurnSignal(
  turns: readonly AvailableTurn[] | undefined,
): string | undefined {
  if (!turns || turns.length === 0) return undefined;
  let latest = turns[0]!;
  for (let i = 1; i < turns.length; i += 1) {
    const candidate = turns[i]!;
    if (candidate.seq >= latest.seq) {
      latest = candidate;
    }
  }
  return `${latest.seq}:${latest.revision ?? 0}`;
}

export interface InspectorPaneProps {
  visible?: boolean;
  /** When true, InspectorPane is hosted inside <WorkbenchRightDock>: removes outer frame/resizer/duplicate header. */
  embeddedInRightDock?: boolean;
  /** When embedded inside an unbound <WorkbenchRightDock> whose 36px top bar already owns [变更|文件|文档]. */
  hidePrimaryTabs?: boolean;
  nodeId: string;
  workspaceId: string;
  sessionId?: string;
  cwd?: string;
  additionalDirectories?: readonly string[];
  isLocalHost?: boolean;
  isDraftSession?: boolean;
  hostName: string;
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  diffRevision?: number;
  gitStatusFingerprint?: string;
  focusedFilePath?: string | null;
  focusedDiffTarget?: FocusedDiffTarget | null;
  focusedFileTarget?: FocusedFileTarget | null;
  focusedArtifactTarget?: FocusedArtifactTarget | null;
  artifacts?: readonly MetisSessionArtifact[];
  hasUnreadArtifacts?: boolean;
  hostOffline?: boolean;
  onMarkArtifactsRead?: (sessionId: string) => void;
  onReturnFocusToCanvas?: () => void;
  availableTurns?: readonly AvailableTurn[];
  inlineComments: InlineDiffComment[];
  onAddComment: (comment: Omit<InlineDiffComment, "id">) => void;
  onRemoveComment: (id: string) => void;
  onSendComments: () => void;
  readonly onCreateSessionWithComments?: (
    comments: readonly InlineDiffComment[],
    formattedMarkdown: string,
  ) => void;
  fullWidth: boolean;
  onToggleFullWidth: () => void;
  onAddAttachment?: (item: ComposerAttachment) => void;
  onOpenFile?: (
    target: ParsedFileReference,
    options?: OpenFileReferenceOptions,
  ) => void;
  onFileSelfEdited?: (event: FileSelfEditedEvent) => void;
  codeWorkspaceEnabled?: boolean;
  workDock?: {
    readonly status: WorkStatus;
    readonly onSwitchToWork: () => void;
  };
  onClose: () => void;
}

const MIN_WIDTH = 320;
const DEFAULT_WIDTH = 440;
const INSPECTOR_WIDTH_STORAGE_KEY = "metis:inspector:width";
const KEYBOARD_RESIZE_STEP = 24;

export function computeInspectorMaxWidth(windowWidth?: number): number {
  const viewport =
    typeof windowWidth === "number" && Number.isFinite(windowWidth)
      ? windowWidth
      : typeof window !== "undefined" && Number.isFinite(window.innerWidth)
        ? window.innerWidth
        : 1280;
  return Math.max(680, Math.min(1120, Math.round(viewport - 400)));
}

function clampInspectorWidth(width: number, windowWidth?: number): number {
  const maxWidth = computeInspectorMaxWidth(windowWidth);
  return Math.min(maxWidth, Math.max(MIN_WIDTH, Math.round(width)));
}

function loadInspectorWidth(): number {
  if (typeof window === "undefined") return DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_WIDTH;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_WIDTH;
    return clampInspectorWidth(parsed);
  } catch {
    return DEFAULT_WIDTH;
  }
}

function saveInspectorWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      INSPECTOR_WIDTH_STORAGE_KEY,
      String(Math.round(width)),
    );
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

export function InspectorPane({
  visible = true,
  embeddedInRightDock = false,
  hidePrimaryTabs = false,
  nodeId,
  workspaceId,
  sessionId,
  cwd,
  additionalDirectories,
  isLocalHost,
  isDraftSession = false,
  hostName,
  activeTab,
  onChangeTab,
  diffRevision,
  gitStatusFingerprint,
  focusedFilePath,
  focusedDiffTarget,
  focusedFileTarget,
  focusedArtifactTarget,
  artifacts,
  hasUnreadArtifacts,
  hostOffline,
  onMarkArtifactsRead,
  onReturnFocusToCanvas,
  availableTurns,
  inlineComments,
  onAddComment,
  onRemoveComment,
  onSendComments,
  onCreateSessionWithComments,
  fullWidth,
  onToggleFullWidth,
  onAddAttachment,
  onOpenFile,
  onFileSelfEdited,
  codeWorkspaceEnabled = true,
  workDock,
  onClose,
}: InspectorPaneProps) {
  const { snapshot } = useMetisBridge();
  const [selfEditRevision, setSelfEditRevision] = useState(0);
  const {
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveCwd,
    isRemoteHost,
    workspaceLabel,
    headerIndicator,
    headerTooltip,
  } = resolveInspectorWorkspaceContext({
    nodeId,
    workspaceId,
    sessionId,
    cwd,
    hostName,
    snapshot,
  });

  const baseDiffRevision =
    diffRevision ??
    (effectiveNodeId && effectiveCwd
      ? snapshot?.diffRevisionByCwd?.[
          diffRevisionKey(effectiveNodeId, effectiveCwd)
        ]
      : undefined);
  const effectiveDiffRevision =
    baseDiffRevision !== undefined || selfEditRevision > 0
      ? (baseDiffRevision ?? 0) + selfEditRevision
      : undefined;
  const effectiveGitStatusFingerprint =
    gitStatusFingerprint ??
    (effectiveNodeId && effectiveCwd
      ? computeGitStatusFingerprint(
          snapshot?.gitStatusByCwd?.[
            workspaceGitKey(effectiveNodeId, effectiveCwd)
          ],
        )
      : undefined);
  const effectiveTurnSignal = computeTurnSignal(availableTurns);

  const matchedSession = sessionId
    ? snapshot?.sessions.find((s) => s.id === sessionId)
    : undefined;
  const effectiveAdditionalDirectories =
    additionalDirectories ?? matchedSession?.additionalDirectories;
  const isCrossDirectoryContext = Boolean(
    matchedSession?.cwd &&
      effectiveCwd &&
      !sameWorkspacePath(matchedSession.cwd, effectiveCwd),
  );
  const showEmbeddedContextTag = Boolean(
    headerIndicator && (isRemoteHost || isCrossDirectoryContext),
  );
  const effectiveHost = effectiveNodeId
    ? snapshot?.hosts.find((h) => h.id === effectiveNodeId)
    : undefined;
  const effectiveIsLocalHost =
    isLocalHost ??
    (effectiveHost ? effectiveHost.isLocal : effectiveNodeId === "local-private");
  const effectiveArtifacts: readonly MetisSessionArtifact[] =
    artifacts ?? matchedSession?.artifacts ?? EMPTY_ARTIFACTS;
  const effectiveArtifactCount =
    effectiveArtifacts.length > 0
      ? effectiveArtifacts.length
      : (matchedSession?.artifactCount ?? 0);
  const effectiveHasUnreadArtifacts =
    hasUnreadArtifacts ?? Boolean(matchedSession?.hasUnreadArtifacts);
  const effectiveHostOffline =
    hostOffline ??
    Boolean(
      effectiveNodeId &&
        snapshot?.hosts.find((h) => h.id === effectiveNodeId)?.status ===
          "offline",
    );
  const hasBoundSession = Boolean(sessionId?.trim());
  const visibleTabs = resolveVisibleInspectorTabs(
    effectiveArtifactCount,
    activeTab,
    codeWorkspaceEnabled,
    hasBoundSession,
  );
  const effectiveActiveTab: InspectorTab = visibleTabs.includes(activeTab)
    ? activeTab
    : (visibleTabs[0] ?? (codeWorkspaceEnabled ? "diff" : "artifacts"));
  const showDiffTab = visibleTabs.includes("diff");
  const showFilesTab = visibleTabs.includes("files");
  const showArtifactsTab = visibleTabs.includes("artifacts");

  const [width, setWidth] = useState<number>(() => loadInspectorWidth());
  const [maxWidth, setMaxWidth] = useState<number>(() =>
    computeInspectorMaxWidth(),
  );
  const [dragging, setDragging] = useState(false);
  const [drawerToggleTick, setDrawerToggleTick] = useState<{
    tab: InspectorTab;
    nonce: number;
  }>({ tab: activeTab, nonce: 0 });
  const [diffMounted, setDiffMounted] = useState(
    codeWorkspaceEnabled && effectiveActiveTab === "diff",
  );
  const [filesMounted, setFilesMounted] = useState(
    codeWorkspaceEnabled && effectiveActiveTab === "files",
  );
  const [artifactsMounted, setArtifactsMounted] = useState(
    showArtifactsTab && effectiveActiveTab === "artifacts",
  );
  const widthRef = useRef(width);
  widthRef.current = width;
  const dragStartRef = useRef<{ x: number; width: number } | null>(null);
  const diffTabRef = useRef<HTMLButtonElement | null>(null);
  const filesTabRef = useRef<HTMLButtonElement | null>(null);
  const artifactsTabRef = useRef<HTMLButtonElement | null>(null);

  const selectAndFocusTab = (tab: InspectorTab) => {
    onChangeTab(tab);
    if (tab === "artifacts" && sessionId) {
      onMarkArtifactsRead?.(sessionId);
    }
    window.requestAnimationFrame(() => {
      const btn =
        tab === "diff"
          ? diffTabRef.current
          : tab === "files"
            ? filesTabRef.current
            : artifactsTabRef.current;
      btn?.focus({ preventScroll: true });
    });
  };

  const handleTabListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      selectAndFocusTab(stepInspectorTab(activeTab, "prev", visibleTabs));
      return;
    }
    if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      selectAndFocusTab(stepInspectorTab(activeTab, "next", visibleTabs));
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      selectAndFocusTab(visibleTabs[0] ?? "diff");
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      selectAndFocusTab(visibleTabs[visibleTabs.length - 1] ?? "files");
    }
  };

  const handleAsideKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey) return;
    if (isEditableKeyboardTarget(e.target)) return;

    if (e.key === "{" || (e.altKey && e.key === "[")) {
      e.preventDefault();
      e.stopPropagation();
      onChangeTab(stepInspectorTab(activeTab, "prev", visibleTabs));
      return;
    }
    if (e.key === "}" || (e.altKey && e.key === "]")) {
      e.preventDefault();
      e.stopPropagation();
      onChangeTab(stepInspectorTab(activeTab, "next", visibleTabs));
      return;
    }
    if (!e.altKey && !e.shiftKey && e.key === "[") {
      e.preventDefault();
      e.stopPropagation();
      setDrawerToggleTick((prev) => ({
        tab: activeTab,
        nonce: prev.nonce + 1,
      }));
    }
  };

  useEffect(() => {
    if (!codeWorkspaceEnabled && hasBoundSession && activeTab !== "artifacts") {
      onChangeTab("artifacts");
    } else if (
      codeWorkspaceEnabled &&
      !hasBoundSession &&
      activeTab === "artifacts"
    ) {
      onChangeTab("diff");
    }
  }, [activeTab, codeWorkspaceEnabled, hasBoundSession, onChangeTab]);

  useEffect(() => {
    if (codeWorkspaceEnabled && effectiveActiveTab === "diff") {
      setDiffMounted(true);
    } else if (codeWorkspaceEnabled && effectiveActiveTab === "files") {
      setFilesMounted(true);
    } else if (showArtifactsTab && effectiveActiveTab === "artifacts") {
      setArtifactsMounted(true);
    }
  }, [codeWorkspaceEnabled, effectiveActiveTab, showArtifactsTab]);

  useEffect(() => {
    if (
      visible &&
      activeTab === "artifacts" &&
      sessionId &&
      effectiveHasUnreadArtifacts
    ) {
      onMarkArtifactsRead?.(sessionId);
    }
  }, [
    visible,
    activeTab,
    sessionId,
    effectiveHasUnreadArtifacts,
    onMarkArtifactsRead,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => {
      setMaxWidth(computeInspectorMaxWidth());
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, []);

  useEffect(() => {
    if (!visible) {
      setDragging(false);
      dragStartRef.current = null;
    }
  }, [visible]);

  useEffect(() => {
    if (!dragging || !visible) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (start) {
        const next = clampInspectorWidth(start.width + (start.x - e.clientX));
        widthRef.current = next;
        setWidth(next);
      }
    };
    const onUp = () => {
      saveInspectorWidth(widthRef.current);
      setDragging(false);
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
  }, [dragging, visible]);

  const effectiveWidth = Math.min(maxWidth, Math.max(MIN_WIDTH, width));

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!visible) return;
    e.preventDefault();
    dragStartRef.current = { x: e.clientX, width: effectiveWidth };
    setDragging(true);
  };

  const handleResizerDoubleClick = () => {
    const next = clampInspectorWidth(DEFAULT_WIDTH);
    widthRef.current = next;
    setWidth(next);
    saveInspectorWidth(next);
  };

  const handleResizerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    let delta = 0;
    if (e.key === "ArrowLeft") delta = KEYBOARD_RESIZE_STEP;
    else if (e.key === "ArrowRight") delta = -KEYBOARD_RESIZE_STEP;
    if (delta === 0) return;
    e.preventDefault();
    const next = clampInspectorWidth(effectiveWidth + delta);
    widthRef.current = next;
    setWidth(next);
    saveInspectorWidth(next);
  };

  const effectiveFullWidth = fullWidth && visible;
  const isWide = effectiveFullWidth || effectiveWidth >= 540;
  const asideStyle = embeddedInRightDock
    ? !visible
      ? { display: "none" }
      : undefined
    : !visible
      ? { display: "none" }
      : effectiveFullWidth
        ? undefined
        : { width: effectiveWidth };

  const embeddedTabOptions: SegmentedControlOption<InspectorTab>[] = [];
  if (showDiffTab) {
    embeddedTabOptions.push({
      value: "diff",
      label: "变更",
      icon: <FileDiff size={12} aria-hidden="true" />,
      ...(inlineComments.length > 0 ? { badge: inlineComments.length } : {}),
      title: "变更 (Diff)",
      testId: "inspector-tab-diff",
    });
  }
  if (showFilesTab) {
    embeddedTabOptions.push({
      value: "files",
      label: "文件",
      icon: <FolderTree size={12} aria-hidden="true" />,
      title: "文件 (Files)",
      testId: "inspector-tab-files",
    });
  }
  if (showArtifactsTab) {
    embeddedTabOptions.push({
      value: "artifacts",
      label: "文档",
      icon: <FileText size={12} aria-hidden="true" />,
      ...(effectiveArtifactCount > 0 ? { badge: effectiveArtifactCount } : {}),
      ...(effectiveHasUnreadArtifacts && effectiveActiveTab !== "artifacts"
        ? { dot: "unread" as const }
        : {}),
      title: "文档 (产物)",
      testId: "inspector-tab-artifacts",
    });
  }

  return (
    <>
      {!embeddedInRightDock && visible && !effectiveFullWidth && (
        <div
          className={`inspector-resizer ${dragging ? "dragging" : ""}`}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="调整右侧审阅面板宽度"
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={maxWidth}
          aria-valuenow={effectiveWidth}
          title="拖拽调整面板宽度，双击恢复默认"
          onMouseDown={startResize}
          onDoubleClick={handleResizerDoubleClick}
          onKeyDown={handleResizerKeyDown}
        />
      )}

      <aside
        className={`inspector-pane${
          embeddedInRightDock ? " is-embedded" : ""
        }${!embeddedInRightDock && effectiveFullWidth ? " full-width" : ""}${
          !embeddedInRightDock && workDock ? " has-work-dock-tabs" : ""
        }`}
        style={asideStyle}
        aria-hidden={!visible || undefined}
        data-testid="inspector-pane"
        data-embedded={embeddedInRightDock ? "true" : undefined}
        data-focus-region={embeddedInRightDock ? undefined : "inspector"}
        tabIndex={embeddedInRightDock ? undefined : -1}
        onKeyDown={handleAsideKeyDown}
        aria-label="右侧审阅面板"
      >
        {!embeddedInRightDock && workDock && (
          <div
            className="wk-dock-tabs-bar"
            role="tablist"
            aria-label="右侧停靠栏视图"
            data-testid="right-dock-tabs-bar"
          >
            <div className="wk-dock-tabs">
              <button
                type="button"
                role="tab"
                aria-selected={false}
                className="wk-dock-tab"
                onClick={workDock.onSwitchToWork}
                data-testid="right-dock-tab-work"
              >
                <span
                  className={`wk-st-dot st-${workDock.status}`}
                  aria-hidden="true"
                />
                <span>事项</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={true}
                className="wk-dock-tab is-active"
                data-testid="right-dock-tab-inspector"
              >
                <span>文件与改动</span>
              </button>
            </div>
            <div className="wk-dock-actions">
              <button
                type="button"
                className={`inspector-fullwidth-btn ${fullWidth ? "active" : ""}`}
                onClick={onToggleFullWidth}
                aria-label={fullWidth ? "退出全宽审阅" : "进入全宽审阅"}
                title={fullWidth ? "恢复分栏视图" : "展开为全宽审阅视图"}
                data-testid="inspector-fullwidth-toggle"
              >
                {fullWidth ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                <span>{fullWidth ? "退出全宽" : "全宽"}</span>
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={onClose}
                aria-label="关闭审阅面板"
                title="关闭审阅面板 (Esc)"
                data-testid="right-dock-close"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}
        {embeddedInRightDock ? (
          !hidePrimaryTabs && embeddedTabOptions.length > 0 ? (
            <div
              className="inspector-embedded-subbar"
              data-testid="inspector-embedded-subbar"
            >
              <SegmentedControl
                size="xs"
                role="tablist"
                ariaLabel="审阅面板视图"
                value={effectiveActiveTab}
                options={embeddedTabOptions}
                onChange={(nextTab) => {
                  onChangeTab(nextTab);
                  if (nextTab === "artifacts" && sessionId) {
                    onMarkArtifactsRead?.(sessionId);
                  }
                }}
              />
              {showEmbeddedContextTag && (
                <span
                  className="inspector-workspace-tag mono"
                  title={headerTooltip}
                  data-testid="inspector-embedded-context-tag"
                >
                  {headerIndicator}
                </span>
              )}
            </div>
          ) : null
        ) : (
        <header className="inspector-header">
          <div className="inspector-header-left">
            <div
              className="inspector-tabs"
              role="tablist"
              aria-label="审阅面板视图"
              onKeyDown={handleTabListKeyDown}
            >
              {showDiffTab && (
                <button
                  ref={diffTabRef}
                  type="button"
                  role="tab"
                  tabIndex={effectiveActiveTab === "diff" ? 0 : -1}
                  aria-selected={effectiveActiveTab === "diff"}
                  className={`inspector-tab ${effectiveActiveTab === "diff" ? "active" : ""}`}
                  onClick={() => onChangeTab("diff")}
                  title="变更 (Diff)"
                  data-testid="inspector-tab-diff"
                >
                  <FileDiff size={13} />
                  <span>变更</span>
                  {inlineComments.length > 0 && (
                    <span className="inspector-badge tnum">
                      {inlineComments.length}
                    </span>
                  )}
                </button>
              )}
              {showFilesTab && (
                <button
                  ref={filesTabRef}
                  type="button"
                  role="tab"
                  tabIndex={effectiveActiveTab === "files" ? 0 : -1}
                  aria-selected={effectiveActiveTab === "files"}
                  className={`inspector-tab ${effectiveActiveTab === "files" ? "active" : ""}`}
                  onClick={() => onChangeTab("files")}
                  title="文件 (Files)"
                  data-testid="inspector-tab-files"
                >
                  <FolderTree size={13} />
                  <span>文件</span>
                </button>
              )}
              {showArtifactsTab && (
                <button
                  ref={artifactsTabRef}
                  type="button"
                  role="tab"
                  tabIndex={effectiveActiveTab === "artifacts" ? 0 : -1}
                  aria-selected={effectiveActiveTab === "artifacts"}
                  className={`inspector-tab ${effectiveActiveTab === "artifacts" ? "active" : ""}`}
                  onClick={() => {
                    onChangeTab("artifacts");
                    if (sessionId) onMarkArtifactsRead?.(sessionId);
                  }}
                  title="文档 (产物)"
                  data-testid="inspector-tab-artifacts"
                >
                  <FileText size={13} />
                  <span>文档</span>
                  {effectiveArtifactCount > 0 && (
                    <span className="inspector-badge tnum">
                      {effectiveArtifactCount}
                    </span>
                  )}
                  {effectiveHasUnreadArtifacts &&
                    effectiveActiveTab !== "artifacts" && (
                      <span
                        className="inspector-tab-unread-dot"
                        aria-hidden="true"
                        data-testid="inspector-tab-artifacts-unread"
                      />
                    )}
                </button>
              )}
            </div>
            {headerIndicator && (
              <span
                className="inspector-workspace-tag mono"
                title={headerTooltip}
                data-testid="inspector-workspace-tag"
              >
                {headerIndicator}
              </span>
            )}
          </div>

          {!workDock && (
            <div className="inspector-actions">
              <button
                type="button"
                className={`inspector-fullwidth-btn ${fullWidth ? "active" : ""}`}
                onClick={onToggleFullWidth}
                aria-label={fullWidth ? "退出全宽审阅" : "进入全宽审阅"}
                title={fullWidth ? "恢复分栏视图" : "展开为全宽审阅视图"}
                data-testid="inspector-fullwidth-toggle"
              >
                {fullWidth ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                <span>{fullWidth ? "退出全宽" : "全宽"}</span>
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={onClose}
                aria-label="关闭审阅面板"
                title="关闭审阅面板"
              >
                <X size={14} />
              </button>
            </div>
          )}
        </header>
        )}

        <div className="inspector-body">
          {codeWorkspaceEnabled && (diffMounted || effectiveActiveTab === "diff") && (
            <div
              style={{
                display: effectiveActiveTab === "diff" ? "flex" : "none",
                flex: 1,
                minHeight: 0,
                flexDirection: "column",
              }}
            >
              <DiffView
                hostId={effectiveNodeId}
                nodeId={effectiveNodeId}
                workspaceId={effectiveWorkspaceId}
                sessionId={sessionId}
                cwd={effectiveCwd}
                isDraftSession={isDraftSession}
                wide={isWide}
                active={visible && effectiveActiveTab === "diff"}
                drawerToggleNonce={
                  drawerToggleTick.tab === "diff" ? drawerToggleTick.nonce : 0
                }
                diffRevision={effectiveDiffRevision}
                gitStatusFingerprint={effectiveGitStatusFingerprint}
                focusedFilePath={
                  focusedDiffTarget?.path ?? focusedFilePath ?? null
                }
                focusedLine={focusedDiffTarget?.line}
                focusedNonce={focusedDiffTarget?.nonce}
                focusedTurnSeq={focusedDiffTarget?.turnSeq}
                availableTurns={availableTurns}
                comments={inlineComments}
                onAddComment={onAddComment}
                onRemoveComment={onRemoveComment}
                onSendComments={onSendComments}
                onCreateSessionWithComments={onCreateSessionWithComments}
                onAddAttachment={onAddAttachment}
              />
            </div>
          )}
          {codeWorkspaceEnabled &&
            (filesMounted || effectiveActiveTab === "files") && (
              <div
                style={{
                  display: effectiveActiveTab === "files" ? "flex" : "none",
                  flex: 1,
                  minHeight: 0,
                  flexDirection: "column",
                }}
              >
                <FilesView
                  nodeId={effectiveNodeId}
                  workspaceId={effectiveWorkspaceId}
                  sessionId={sessionId}
                  cwd={effectiveCwd}
                  workspaceLabel={workspaceLabel}
                  additionalDirectories={effectiveAdditionalDirectories}
                  isLocalHost={effectiveIsLocalHost}
                  isDraftSession={isDraftSession}
                  wide={isWide}
                  active={visible && effectiveActiveTab === "files"}
                  drawerToggleNonce={
                    drawerToggleTick.tab === "files"
                      ? drawerToggleTick.nonce
                      : 0
                  }
                  diffRevision={effectiveDiffRevision}
                  gitStatusFingerprint={effectiveGitStatusFingerprint}
                  turnSignal={effectiveTurnSignal}
                  focusedFileTarget={focusedFileTarget}
                  onAddAttachment={onAddAttachment}
                  onFileSelfEdited={(event) => {
                    setSelfEditRevision((n) => n + 1);
                    onFileSelfEdited?.(event);
                  }}
                />
              </div>
            )}
          {showArtifactsTab &&
            (artifactsMounted || effectiveActiveTab === "artifacts") && (
            <div
              style={{
                display: effectiveActiveTab === "artifacts" ? "flex" : "none",
                flex: 1,
                minHeight: 0,
                flexDirection: "column",
              }}
            >
              <ArtifactsPane
                nodeId={effectiveNodeId}
                cwd={effectiveCwd}
                sessionId={sessionId}
                artifacts={effectiveArtifacts}
                paneWidth={effectiveWidth}
                fullWidth={effectiveFullWidth}
                active={visible && effectiveActiveTab === "artifacts"}
                drawerToggleNonce={
                  drawerToggleTick.tab === "artifacts"
                    ? drawerToggleTick.nonce
                    : 0
                }
                hostOffline={effectiveHostOffline}
                focusedArtifactTarget={focusedArtifactTarget}
                onAddAttachment={onAddAttachment}
                onOpenFile={onOpenFile}
                onReturnFocusToCanvas={onReturnFocusToCanvas}
              />
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
