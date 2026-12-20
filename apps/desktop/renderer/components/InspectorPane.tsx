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
  workspaceGitKey,
  type ParsedFileReference,
} from "../bridge/path-utils";
import type {
  ComposerAttachment,
  DesktopSnapshot,
  InlineDiffComment,
  TurnChangeAnnouncement,
} from "../bridge/types";
import { ArtifactsPane } from "./ArtifactsPane";
import type { FocusedArtifactTarget } from "./artifacts-utils";
import { computeGitStatusFingerprint, DiffView } from "./DiffView";
import {
  buildFocusedFileTarget,
  FilesView,
  type FocusedFileTarget,
} from "./FilesView";

export { buildFocusedFileTarget };
export type { FocusedArtifactTarget, FocusedFileTarget };
export type InspectorTab = "diff" | "files" | "artifacts";

const BASE_INSPECTOR_TABS: readonly InspectorTab[] = ["diff", "files"];

export function resolveVisibleInspectorTabs(
  artifactCount: number,
  activeTab: InspectorTab,
): readonly InspectorTab[] {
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

interface InspectorPaneProps {
  visible?: boolean;
  nodeId: string;
  workspaceId: string;
  sessionId?: string;
  cwd?: string;
  additionalDirectories?: readonly string[];
  isLocalHost?: boolean;
  isDraftSession?: boolean;
  borrowedSessionId?: string;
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
  fullWidth: boolean;
  onToggleFullWidth: () => void;
  onAddAttachment?: (item: ComposerAttachment) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
  onClose: () => void;
}

const MIN_WIDTH = 320;
const MAX_WIDTH = 680;

export function InspectorPane({
  visible = true,
  nodeId,
  workspaceId,
  sessionId,
  cwd,
  additionalDirectories,
  isLocalHost,
  isDraftSession = false,
  borrowedSessionId,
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
  fullWidth,
  onToggleFullWidth,
  onAddAttachment,
  onOpenFile,
  onClose,
}: InspectorPaneProps) {
  const { snapshot } = useMetisBridge();
  const {
    effectiveNodeId,
    effectiveWorkspaceId,
    effectiveCwd,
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

  const effectiveDiffRevision =
    diffRevision ??
    (effectiveNodeId && effectiveCwd
      ? snapshot?.diffRevisionByCwd?.[
          diffRevisionKey(effectiveNodeId, effectiveCwd)
        ]
      : undefined);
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
  const effectiveHost = effectiveNodeId
    ? snapshot?.hosts.find((h) => h.id === effectiveNodeId)
    : undefined;
  const effectiveIsLocalHost =
    isLocalHost ??
    (effectiveHost ? effectiveHost.isLocal : effectiveNodeId === "local-private");
  const effectiveArtifacts: readonly MetisSessionArtifact[] =
    artifacts ?? matchedSession?.artifacts ?? [];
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
  const visibleTabs = resolveVisibleInspectorTabs(
    effectiveArtifactCount,
    activeTab,
  );
  const showArtifactsTab = visibleTabs.includes("artifacts");

  const [width, setWidth] = useState(440);
  const [dragging, setDragging] = useState(false);
  const [diffMounted, setDiffMounted] = useState(activeTab === "diff");
  const [filesMounted, setFilesMounted] = useState(activeTab === "files");
  const [artifactsMounted, setArtifactsMounted] = useState(
    activeTab === "artifacts",
  );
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
    if (e.key === "ArrowLeft" || e.key === "[") {
      e.preventDefault();
      e.stopPropagation();
      selectAndFocusTab(stepInspectorTab(activeTab, "prev", visibleTabs));
      return;
    }
    if (e.key === "ArrowRight" || e.key === "]") {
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
    if (!e.altKey && !e.shiftKey && (e.key === "[" || e.key === "]")) {
      e.preventDefault();
      e.stopPropagation();
      onChangeTab(
        stepInspectorTab(
          activeTab,
          e.key === "[" ? "prev" : "next",
          visibleTabs,
        ),
      );
    }
  };

  useEffect(() => {
    if (activeTab === "diff") setDiffMounted(true);
    else if (activeTab === "files") setFilesMounted(true);
    else if (activeTab === "artifacts") setArtifactsMounted(true);
  }, [activeTab]);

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
    if (!visible) {
      setDragging(false);
      dragStartRef.current = null;
    }
  }, [visible]);

  useEffect(() => {
    if (!dragging || !visible) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (start)
        setWidth(
          Math.min(
            MAX_WIDTH,
            Math.max(MIN_WIDTH, start.width + (start.x - e.clientX)),
          ),
        );
    };
    const onUp = () => {
      setDragging(false);
      dragStartRef.current = null;
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragging, visible]);

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!visible) return;
    e.preventDefault();
    dragStartRef.current = { x: e.clientX, width };
    setDragging(true);
  };

  const effectiveFullWidth = fullWidth && visible;
  const isWide = fullWidth || width >= 540;
  const asideStyle = !visible
    ? { display: "none" }
    : effectiveFullWidth
      ? undefined
      : { width };

  return (
    <>
      {visible && !effectiveFullWidth && (
        <div
          className={`inspector-resizer ${dragging ? "dragging" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧审阅面板宽度"
          onMouseDown={startResize}
        />
      )}

      <aside
        className={`inspector-pane ${effectiveFullWidth ? "full-width" : ""}`}
        style={asideStyle}
        aria-hidden={!visible || undefined}
        data-testid="inspector-pane"
        data-focus-region="inspector"
        tabIndex={-1}
        onKeyDown={handleAsideKeyDown}
        aria-label="右侧 Diff 与文件审阅面板"
      >
        <header className="inspector-header">
          <div className="inspector-header-left">
            <div
              className="inspector-tabs"
              role="tablist"
              aria-label="审阅面板视图"
              onKeyDown={handleTabListKeyDown}
            >
              <button
                ref={diffTabRef}
                type="button"
                role="tab"
                tabIndex={activeTab === "diff" ? 0 : -1}
                aria-selected={activeTab === "diff"}
                className={`inspector-tab ${activeTab === "diff" ? "active" : ""}`}
                onClick={() => onChangeTab("diff")}
              >
                <FileDiff size={13} />
                <span>Diff</span>
                {inlineComments.length > 0 && (
                  <span className="inspector-badge tnum">
                    {inlineComments.length}
                  </span>
                )}
              </button>
              <button
                ref={filesTabRef}
                type="button"
                role="tab"
                tabIndex={activeTab === "files" ? 0 : -1}
                aria-selected={activeTab === "files"}
                className={`inspector-tab ${activeTab === "files" ? "active" : ""}`}
                onClick={() => onChangeTab("files")}
              >
                <FolderTree size={13} />
                <span>Files</span>
              </button>
              {showArtifactsTab && (
                <button
                  ref={artifactsTabRef}
                  type="button"
                  role="tab"
                  tabIndex={activeTab === "artifacts" ? 0 : -1}
                  aria-selected={activeTab === "artifacts"}
                  className={`inspector-tab ${activeTab === "artifacts" ? "active" : ""}`}
                  onClick={() => {
                    onChangeTab("artifacts");
                    if (sessionId) onMarkArtifactsRead?.(sessionId);
                  }}
                  data-testid="inspector-tab-artifacts"
                >
                  <FileText size={13} />
                  <span>文档</span>
                  {effectiveArtifactCount > 0 && (
                    <span className="inspector-badge tnum">
                      {effectiveArtifactCount}
                    </span>
                  )}
                  {effectiveHasUnreadArtifacts && activeTab !== "artifacts" && (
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

          <div className="inspector-actions">
            <button
              type="button"
              className={`inspector-fullwidth-btn ${fullWidth ? "active" : ""}`}
              onClick={onToggleFullWidth}
              aria-label={fullWidth ? "退出全宽审阅" : "进入全宽审阅"}
              title={fullWidth ? "恢复分栏视图" : "展开为全宽代码审阅视图"}
              data-testid="inspector-fullwidth-toggle"
            >
              {fullWidth ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              <span>{fullWidth ? "退出全宽" : "全宽审阅"}</span>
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
        </header>

        <div className="inspector-body">
          {(diffMounted || activeTab === "diff") && (
            <div
              style={{
                display: activeTab === "diff" ? "flex" : "none",
                flex: 1,
                minHeight: 0,
                flexDirection: "column",
              }}
            >
              <DiffView
                nodeId={effectiveNodeId}
                workspaceId={effectiveWorkspaceId}
                sessionId={sessionId}
                cwd={effectiveCwd}
                isDraftSession={isDraftSession}
                wide={isWide}
                active={visible && activeTab === "diff"}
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
                onAddAttachment={onAddAttachment}
              />
            </div>
          )}
          {(filesMounted || activeTab === "files") && (
            <div
              style={{
                display: activeTab === "files" ? "flex" : "none",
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
                borrowedSessionId={borrowedSessionId}
                wide={isWide}
                active={visible && activeTab === "files"}
                diffRevision={effectiveDiffRevision}
                gitStatusFingerprint={effectiveGitStatusFingerprint}
                turnSignal={effectiveTurnSignal}
                focusedFileTarget={focusedFileTarget}
                onAddAttachment={onAddAttachment}
              />
            </div>
          )}
          {(artifactsMounted || activeTab === "artifacts") && (
            <div
              style={{
                display: activeTab === "artifacts" ? "flex" : "none",
                flex: 1,
                minHeight: 0,
                flexDirection: "column",
              }}
            >
              <ArtifactsPane
                sessionId={sessionId}
                artifacts={effectiveArtifacts}
                wide={isWide}
                active={visible && activeTab === "artifacts"}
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
