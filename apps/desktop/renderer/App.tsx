import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, Folder, X } from "lucide-react";
import {
  createDefaultGraphViewportMemory,
  popWorkbenchNavStop,
  pushWorkbenchNavStop,
  selectUnifiedDecisionQueue,
  truncateWorkbenchNavStackTo,
  type GraphViewportMemory,
  type WorkbenchNavStop,
} from "@metis/client-core";
import { parseMetisArtifactUri } from "@metis/protocol/work";
import { useMetisBridge } from "./bridge/context";
import {
  composerDrafts,
  resolveComposerDraftHostId,
  resolveComposerDraftKey,
} from "./bridge/composer-drafts";
import { diffRevisionKey } from "./bridge/dsh-normalizers";
import { isAcpSessionId } from "./bridge/electron-acp";
import {
  collectSubagentDescendantIds,
  computeRootWorkspaceSessionStats,
  isBusySessionStatus,
  isSubtreeBusy,
} from "./bridge/session-tree";
import { workspaceGitKey } from "./bridge/electron-actions";
import {
  isInternalMetisControlCwd,
  pathBaseName,
  sameWorkspacePath,
  type OpenFileReferenceOptions,
  type ParsedFileReference,
} from "./bridge/path-utils";
import {
  emitInfoToast,
  resolveHostTerminalSessionId,
} from "./bridge/snapshot-utils";
import type {
  ActiveWorkspaceContext,
  CanvasMode,
  ComposerAttachment,
  DesktopSnapshot,
  DraftGitConfig,
  HostNode,
  InlineDiffComment,
  PrimaryTab,
  SessionItem,
  SidecarViewportHintDto,
  ThemeMode,
  RendererBridge,
  ThemePreference,
  WorkActionRequest,
  WorkActionResponse,
  WorkArtifactId,
  WorkConflictResolution,
  WorkGlassBoxCardDto,
  WorkHandoffDispatchOptions,
  WorkId,
  WorkRecordDto,
  WorkStatus,
} from "./bridge/types";
import type { DiffCommentPayload } from "./bridge/types-session";
import {
  OPEN_ARTIFACT_EVENT,
  type FocusedArtifactTarget,
  type OpenArtifactEventDetail,
} from "./components/artifacts-utils";
import {
  OPEN_ENGINE_AUTH_EVENT,
  type OpenEngineAuthEventDetail,
} from "./components/auth-display-utils";
import { findNextPendingAttention } from "./components/attention-summary";
import { DeleteConfirmModal } from "./components/ArchiveConfirmModal";
import { ChordHint } from "./components/ChordHint";
import { CommandPalette } from "./components/CommandPalette";
import {
  ConversationPane,
  type FocusedMessageTarget,
  type GoalHandoffRequest,
} from "./components/ConversationPane";
import { computeGitStatusFingerprint } from "./components/DiffView";
import type { ComposerDraftOverride } from "./components/FloatingComposer";
import { GlobalStatusBar } from "./components/GlobalStatusBar";
import {
  buildFocusedFileTarget,
  InspectorPane,
  resolveVisibleInspectorTabs,
  type AvailableTurn,
  type FocusedDiffTarget,
  type FocusedFileTarget,
  type InspectorTab,
} from "./components/InspectorPane";
import { RemoteDirModal } from "./components/RemoteDirModal";
import { installSelectionEnvironment } from "./components/selection-utils";
import {
  ATMOSPHERE_STORAGE_KEY,
  DEFAULT_ATMOSPHERE,
  DEFAULT_FONT_PRESET,
  FONT_PRESET_STORAGE_KEY,
  SettingsModal,
  applyAtmosphereToDocument,
  applyFontPresetToDocument,
  hydrateAppearanceFromStorage,
  readInitialAppearance,
  sanitizeAtmosphere,
  sanitizeFontPreset,
  writeAppearanceStorageItem,
  type DesktopAtmosphere,
  type DesktopFontPreset,
  type HydratedAppearance,
  type SettingsTab,
} from "./components/SettingsModal";

export {
  applyAtmosphereToDocument,
  applyFontPresetToDocument,
  hydrateAppearanceFromStorage,
  readInitialAppearance,
  type DesktopAtmosphere,
  type DesktopFontPreset,
  type HydratedAppearance,
};
import {
  QuickSummonBar,
  type QuickSummonAskPayload,
  type QuickSummonMode,
} from "./components/QuickSummonBar";
import { ShortcutSheet } from "./components/ShortcutSheet";
import {
  SidecarAskPane,
  type SidecarPendingAsk,
} from "./components/SidecarAskPane";
import {
  Sidebar,
  type OpenCreateWorktreeTarget,
  type RequestRemoveWorktreeTarget,
} from "./components/Sidebar";
import { TerminalDock } from "./components/TerminalDock";
import { TopBar } from "./components/TopBar";
import {
  WorkFrictionConfirm,
  type WorkFrictionConfirmResult,
  type WorkFrictionPayload,
} from "./components/WorkFrictionConfirm";
import { WorkStageDrawer } from "./components/WorkGlassCard";
import { WorkbenchRightDock } from "./components/WorkbenchRightDock";
import { WORK_STATUS_LABEL } from "./components/work-view-utils";
import {
  createQueuedCaptureUndoController,
  UndoToast,
  type GenericUndoToastItem,
  type QueuedCaptureUndoController,
} from "./components/UndoToast";
import {
  WorkLedgerView,
  type LedgerTab,
  type WorkInspectorTarget,
  type WorkLedgerAskRequest,
} from "./components/WorkLedgerView";
import { WorktreeCreateModal } from "./components/WorktreeCreateModal";
import { WorktreeRemoveConfirmModal } from "./components/WorktreeRemoveConfirmModal";
import {
  collectHostWorkMap,
  extractWorkWorkspaces,
} from "./components/bridge-view-utils";
import {
  KeyboardProvider,
  useKeyboard,
  useRegisterNodePeek,
} from "./keyboard/context";
import {
  formatBinding,
  getCommandPrimaryBinding,
  SIDECAR_TOGGLE_COMMAND_ID,
  TERMINAL_TOGGLE_COMMAND_ID,
} from "./keyboard/registry";
import type { ApprovalRiskLevel, FocusRegionId } from "./keyboard/types";
import {
  pickNextAttentionSessionId,
  useDesktopCommands,
  useSyncFocusRegions,
} from "./useDesktopCommands";
import "./styles/workbench-panels.css";

interface SettingsTargetState {
  tab: SettingsTab;
  provider?: string;
  nodeId?: string;
  focusEngineId?: string | null;
}

interface ShellProps {
  snapshot: DesktopSnapshot;
  atmosphere: DesktopAtmosphere;
  onChangeAtmosphere: (next: DesktopAtmosphere) => void;
  fontPreset: DesktopFontPreset;
  onChangeFontPreset: (next: DesktopFontPreset) => void;
  cmdOpen: boolean;
  setCmdOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  settingsOpen: boolean;
  setSettingsOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  settingsTarget: SettingsTargetState;
  setSettingsTarget: (
    target:
      | SettingsTargetState
      | ((prev: SettingsTargetState) => SettingsTargetState),
  ) => void;
  composerRef: MutableRefObject<HTMLElement | null>;
  canvasMode: CanvasMode;
  setCanvasMode: (
    next: CanvasMode | ((prev: CanvasMode) => CanvasMode),
  ) => void;
  ledgerTab: LedgerTab;
  setLedgerTab: (
    next: LedgerTab | ((prev: LedgerTab) => LedgerTab),
  ) => void;
  graphViewport: GraphViewportMemory;
  setGraphViewport: (
    next:
      | GraphViewportMemory
      | ((prev: GraphViewportMemory) => GraphViewportMemory),
  ) => void;
  quickSummonOpen: boolean;
  setQuickSummonOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  onCloseQuickSummon: (opts?: { readonly skipRestoreFocus?: boolean }) => void;
  sidecarOpen: boolean;
  setSidecarOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  onCloseSidecar: () => void;
  summonReturnFocusRef: MutableRefObject<HTMLElement | null>;
}

const GIT_FOCUS_REFRESH_THROTTLE_MS = 1500;

function extractDirBasename(dirPath?: string): string | undefined {
  if (!dirPath) return undefined;
  const trimmed = dirPath.trim().replace(/[/\\]+$/, "");
  if (!trimmed) return undefined;
  const parts = trimmed.split(/[/\\]/);
  return parts[parts.length - 1] || undefined;
}

function areInlineDiffCommentsEqual(
  a: readonly InlineDiffComment[],
  b: readonly InlineDiffComment[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ca = a[i]!;
    const cb = b[i]!;
    if (
      ca.id !== cb.id ||
      ca.filePath !== cb.filePath ||
      ca.line !== cb.line ||
      ca.endLine !== cb.endLine ||
      ca.side !== cb.side ||
      ca.body !== cb.body
    ) {
      return false;
    }
  }
  return true;
}

function syncCommentSeq(
  seqRef: MutableRefObject<number>,
  list: readonly InlineDiffComment[],
): void {
  for (const item of list) {
    const match = /^cmt-(\d+)$/.exec(item.id);
    if (match) {
      const num = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(num) && num > seqRef.current) {
        seqRef.current = num;
      }
    }
  }
}

export async function executeGoalScopedHandoff(params: {
  readonly req: GoalHandoffRequest;
  readonly bridge: Pick<
    RendererBridge,
    "createSession" | "bindSessionToWork" | "loadWorkBridge"
  >;
  readonly onPreparedDraft: (handoffPrompt: string) => void;
  readonly onSuccess: (message: string) => void;
  readonly onFailure: (message: string) => void;
  readonly onFocusComposer?: () => void;
}): Promise<boolean> {
  const {
    req,
    bridge,
    onPreparedDraft,
    onSuccess,
    onFailure,
    onFocusComposer,
  } = params;
  const { sourceSession, linkedWork, handoffPrompt } = req;
  const draftGit: DraftGitConfig | undefined =
    sourceSession.isWorktree && sourceSession.cwd
      ? {
          mode: "existing-worktree",
          worktreePath: sourceSession.cwd,
          ...(sourceSession.branch
            ? { worktreeBranch: sourceSession.branch }
            : {}),
          ...(sourceSession.isManagedWorktree !== undefined
            ? { isManagedWorktree: sourceSession.isManagedWorktree }
            : {}),
        }
      : undefined;

  let created: SessionItem | null = null;
  try {
    created = await bridge.createSession(
      sourceSession.hostId,
      sourceSession.project,
      draftGit,
      linkedWork
        ? {
            pendingWorkId: linkedWork.id,
            roleId:
              linkedWork.status === "shaping"
                ? "planner"
                : linkedWork.status === "review"
                  ? "reviewer"
                  : "orchestrator",
          }
        : undefined,
    );
  } catch (err: unknown) {
    onFailure(
      err instanceof Error && err.message
        ? `创建交接新会话失败：${err.message}`
        : "创建交接新会话失败，请检查节点连接后重试",
    );
    return false;
  }

  if (!created) {
    onFailure("创建交接新会话失败，请检查节点连接后重试");
    return false;
  }

  if (
    linkedWork &&
    !created.isDraft &&
    !created.id.startsWith("draft:") &&
    bridge.bindSessionToWork
  ) {
    await bridge.bindSessionToWork(sourceSession.hostId, {
      action: "bind",
      sessionId: created.id,
      workId: linkedWork.id,
    });
    void bridge.loadWorkBridge?.(sourceSession.hostId);
  }

  onPreparedDraft(handoffPrompt);
  onFocusComposer?.();
  onSuccess("已准备目标级交接草稿");
  return true;
}

function DesktopWorkspace({
  snapshot,
  atmosphere,
  onChangeAtmosphere,
  fontPreset,
  onChangeFontPreset,
  cmdOpen,
  setCmdOpen,
  settingsOpen,
  setSettingsOpen,
  settingsTarget,
  setSettingsTarget,
  composerRef,
  canvasMode,
  setCanvasMode,
  ledgerTab,
  setLedgerTab,
  graphViewport,
  setGraphViewport,
  quickSummonOpen,
  setQuickSummonOpen,
  onCloseQuickSummon,
  sidecarOpen,
  setSidecarOpen,
  onCloseSidecar,
  summonReturnFocusRef,
}: ShellProps) {
  const { bridge, theme, setTheme } = useMetisBridge();
  const kb = useKeyboard();
  const primaryTab: PrimaryTab =
    canvasMode === "work_ledger" || canvasMode === "work_item"
      ? "work"
      : "sessions";
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [diffOpen, setDiffOpen] = useState(false);
  const [threadWorkDockOpen, setThreadWorkDockOpen] = useState(false);
  const [threadWorkDockRefreshSeq, setThreadWorkDockRefreshSeq] = useState(0);
  const [threadFrictionRequest, setThreadFrictionRequest] = useState<{
    readonly hostId: string;
    readonly payload: WorkFrictionPayload;
  } | null>(null);
  const [threadFrictionBusy, setThreadFrictionBusy] = useState(false);
  const [threadFrictionError, setThreadFrictionError] = useState<string | null>(
    null,
  );
  const diffOpenRef = useRef(diffOpen);
  diffOpenRef.current = diffOpen;
  const threadWorkDockOpenRef = useRef(threadWorkDockOpen);
  threadWorkDockOpenRef.current = threadWorkDockOpen;
  const [inspectorMounted, setInspectorMounted] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("diff");
  const [inspectorFull, setInspectorFull] = useState(false);
  const [focusedFileTarget, setFocusedFileTarget] =
    useState<FocusedFileTarget | null>(null);
  const [focusedDiffTarget, setFocusedDiffTarget] =
    useState<FocusedDiffTarget | null>(null);
  const [focusedArtifactTarget, setFocusedArtifactTarget] =
    useState<FocusedArtifactTarget | null>(null);
  const [focusedWorkArtifact, setFocusedWorkArtifact] = useState<{
    readonly workId: WorkId;
    readonly artifactId: WorkArtifactId;
    readonly nonce: number;
  } | null>(null);
  const [focusedMessageTarget, setFocusedMessageTarget] =
    useState<FocusedMessageTarget | null>(null);
  const [comments, setComments] = useState<InlineDiffComment[]>([]);
  const [incomingAttachment, setIncomingAttachment] = useState<{
    item: ComposerAttachment;
    nonce: number;
  } | null>(null);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [sidecarMounted, setSidecarMounted] = useState(false);
  const [remoteDirHost, setRemoteDirHost] = useState<HostNode | null>(null);
  const [createWorktreeTarget, setCreateWorktreeTarget] =
    useState<OpenCreateWorktreeTarget | null>(null);
  const [removeWorktreeTarget, setRemoveWorktreeTarget] =
    useState<RequestRemoveWorktreeTarget | null>(null);
  const [attentionBanner, setAttentionBanner] = useState<{
    nonce: number;
    leaving: boolean;
  } | null>(null);
  const [workspaceToast, setWorkspaceToast] = useState<{
    project: string;
    nonce: number;
    leaving: boolean;
  } | null>(null);
  const [worktreeNotice, setWorktreeNotice] = useState<{
    id: number;
    message: string;
    tone: "info" | "warn";
    testId?: string;
    actionLabel?: string;
    onAction?: () => void;
  } | null>(null);
  const [selectedWorkId, setSelectedWorkId] = useState<WorkId | null>(null);
  const [selectedWorkHostId, setSelectedWorkHostId] = useState<string | null>(
    null,
  );
  const [hostScope, setHostScope] = useState<"all" | string>("all");
  const [graphHighlightLabel, setGraphHighlightLabel] = useState<string | null>(
    null,
  );
  const [navStack, setNavStack] = useState<readonly WorkbenchNavStop[]>([]);
  const [inspectorOverride, setInspectorOverride] = useState<{
    readonly hostId: string;
    readonly cwd: string;
    readonly project?: string;
  } | null>(null);
  const [quickCaptureFocusNonce, setQuickCaptureFocusNonce] = useState(0);
  const [workExternalRefreshNonce, setWorkExternalRefreshNonce] = useState(0);
  const [quickSummonMode, setQuickSummonMode] = useState<
    QuickSummonMode | undefined
  >(undefined);
  const [quickSummonDraft, setQuickSummonDraft] = useState("");
  const [includeViewport, setIncludeViewport] = useState(true);
  const [pendingSidecarAsk, setPendingSidecarAsk] =
    useState<SidecarPendingAsk | null>(null);
  const [sidecarHeightPx, setSidecarHeightPx] = useState(240);
  const [sidecarNodeIdOverride, setSidecarNodeIdOverride] = useState<
    string | null
  >(null);
  const [sidecarViewportOverride, setSidecarViewportOverride] =
    useState<SidecarViewportHintDto | null>(null);
  const [bottomDockActiveTab, setBottomDockActiveTab] = useState<
    "terminal" | "sidecar"
  >("terminal");
  const [customUndoToast, setCustomUndoToast] =
    useState<GenericUndoToastItem | null>(null);
  const [fastDecisionEnabled, setFastDecisionEnabled] = useState(false);
  const [handoffDraftOverride, setHandoffDraftOverride] =
    useState<ComposerDraftOverride | null>(null);
  const [viewportSize, setViewportSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>(() =>
    typeof window !== "undefined"
      ? { width: window.innerWidth, height: window.innerHeight }
      : { width: 1440, height: 900 },
  );
  const captureUndoControllerRef = useRef<QueuedCaptureUndoController | null>(
    null,
  );
  if (!captureUndoControllerRef.current) {
    captureUndoControllerRef.current = createQueuedCaptureUndoController();
  }
  const sidecarAskSeqRef = useRef(0);
  const handoffSeqRef = useRef(0);
  const navStackRef = useRef<readonly WorkbenchNavStop[]>(navStack);
  navStackRef.current = navStack;
  const graphViewportRef = useRef<GraphViewportMemory>(graphViewport);
  graphViewportRef.current = graphViewport;
  const ledgerTabRef = useRef<LedgerTab>(ledgerTab);
  ledgerTabRef.current = ledgerTab;
  const canvasModeRef = useRef<CanvasMode>(canvasMode);
  canvasModeRef.current = canvasMode;
  const selectedWorkIdRef = useRef<WorkId | null>(selectedWorkId);
  selectedWorkIdRef.current = selectedWorkId;
  const selectedWorkHostIdRef = useRef<string | null>(selectedWorkHostId);
  selectedWorkHostIdRef.current = selectedWorkHostId;
  const [workspaceHighlightNonce, setWorkspaceHighlightNonce] = useState(0);
  const [dismissedUndoId, setDismissedUndoId] = useState<string | null>(null);
  const commentSeqRef = useRef(0);
  const attachmentSeqRef = useRef(0);
  const jumpSeqRef = useRef(0);
  const attentionBannerSeqRef = useRef(0);
  const workspaceToastSeqRef = useRef(0);
  const worktreeNoticeSeqRef = useRef(0);
  const workSessionCreateSeqRef = useRef(0);
  const autoLoadedWorkBridgeHostsRef = useRef<Set<string>>(new Set());
  const recentResolutionRef = useRef<{ sessionId: string; at: number } | null>(
    null,
  );
  const recentClearedPendingRef = useRef<{
    sessionId: string;
    at: number;
  } | null>(null);
  const prevActivePendingRef = useRef<{
    sessionId: string | null;
    approvalId: string | null;
    questionId: string | null;
  }>({ sessionId: null, approvalId: null, questionId: null });

  useEffect(() => {
    if (diffOpen) setInspectorMounted(true);
  }, [diffOpen]);
  useEffect(() => {
    if (terminalOpen) {
      setTerminalMounted(true);
      setBottomDockActiveTab("terminal");
    }
  }, [terminalOpen]);
  useEffect(() => {
    if (sidecarOpen) {
      setSidecarMounted(true);
      setBottomDockActiveTab("sidecar");
    }
  }, [sidecarOpen]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => {
      setViewportSize((prev) =>
        prev.width === window.innerWidth && prev.height === window.innerHeight
          ? prev
          : { width: window.innerWidth, height: window.innerHeight },
      );
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const hiddenSet = useMemo(
    () => new Set(snapshot.hiddenHostIds),
    [snapshot.hiddenHostIds],
  );
  const visibleHosts = useMemo(
    () =>
      snapshot.hosts.filter(
        (h) => !hiddenSet.has(h.id) && h.lifecycle !== "hidden",
      ),
    [snapshot.hosts, hiddenSet],
  );

  // Auto-load Work bridge once per online host (even if user navigates to a Session first)
  // so the unified Sidebar immediately receives Work items & session bindings.
  useEffect(() => {
    if (snapshot.bootStatus === "booting" || !bridge.loadWorkBridge) return;
    const loaded = autoLoadedWorkBridgeHostsRef.current;
    const activeOnlineIds = new Set<string>();
    for (const host of visibleHosts) {
      if (host.status !== "online") {
        loaded.delete(host.id);
        continue;
      }
      activeOnlineIds.add(host.id);
      const workState = snapshot.workByNode?.[host.id];
      const status = workState?.status;
      const needsLoad = !workState || status === "idle";
      if (!needsLoad) {
        loaded.add(host.id);
        continue;
      }
      if (loaded.has(host.id)) continue;
      loaded.add(host.id);
      void bridge.loadWorkBridge(host.id);
    }
    for (const hostId of [...loaded]) {
      if (!activeOnlineIds.has(hostId)) {
        loaded.delete(hostId);
      }
    }
  }, [bridge, snapshot.bootStatus, snapshot.workByNode, visibleHosts]);
  const activeSession =
    snapshot.sessions.find((s) => s.id === snapshot.activeSessionId) ??
    snapshot.draftSession ??
    null;
  const activeWorkspace = snapshot.activeWorkspace ?? null;
  const activeSessionKey = activeSession?.id ?? null;
  const activeContextKey =
    activeSessionKey ??
    (activeWorkspace
      ? `${activeWorkspace.hostId}::${activeWorkspace.worktreePath ?? activeWorkspace.cwd}`
      : null);
  const terminalSessionId = useMemo(
    () =>
      resolveHostTerminalSessionId(
        snapshot.sessions,
        activeSession,
        activeWorkspace,
      ),
    [activeSession, activeWorkspace, snapshot.sessions],
  );
  const decisionQueue = useMemo(
    () => selectUnifiedDecisionQueue(snapshot, hostScope),
    [hostScope, snapshot],
  );
  const fallbackHost =
    visibleHosts.find((h) => h.status === "online") ??
    visibleHosts[0] ??
    snapshot.hosts[0] ??
    null;
  const activeNodeId =
    activeSession?.hostId ?? activeWorkspace?.hostId ?? fallbackHost?.id ?? "";
  const activeDraftHostId = resolveComposerDraftHostId(activeNodeId);
  const activeDraftKey = resolveComposerDraftKey(activeSession?.id);
  const commentsRef = useRef<InlineDiffComment[]>(comments);
  commentsRef.current = comments;
  const activeDraftTargetRef = useRef<{ hostId: string; draftKey: string }>({
    hostId: activeDraftHostId,
    draftKey: activeDraftKey,
  });
  activeDraftTargetRef.current = {
    hostId: activeDraftHostId,
    draftKey: activeDraftKey,
  };
  const prevDraftCommentsTargetRef = useRef<{
    hostId: string;
    draftKey: string;
  } | null>(null);
  const activeHost =
    snapshot.hosts.find((h) => h.id === activeNodeId) ?? fallbackHost;
  const activeHostName = activeSession?.hostName ?? activeHost?.name ?? "本机";
  const activeWorkspaceId =
    activeSession?.project ??
    activeWorkspace?.project ??
    activeHost?.projects[0] ??
    "";
  const activeDraftWorktreePath =
    activeSession?.isDraft &&
    activeSession.draftGit?.mode === "existing-worktree" &&
    activeSession.draftGit.worktreePath
      ? activeSession.draftGit.worktreePath
      : undefined;
  const activeWorkspaceCwd =
    activeDraftWorktreePath ??
    activeSession?.cwd ??
    activeWorkspace?.worktreePath ??
    activeWorkspace?.cwd;
  const activeCwd =
    activeWorkspaceCwd ?? (activeWorkspaceId ? `~/${activeWorkspaceId}` : "~");
  const isActiveNodeLocal = activeHost
    ? activeHost.isLocal || activeHost.kind === "local-private"
    : activeSession
      ? !activeSession.isRemote
      : activeNodeId === "local" || activeNodeId === "";
  const activeContextHostOnline = Boolean(
    activeNodeId &&
      snapshot.hosts.find((h) => h.id === activeNodeId)?.status === "online",
  );
  const selectedWorkEntry = useMemo(() => {
    if (!selectedWorkId) return null;
    if (selectedWorkHostId) {
      const preferred = collectHostWorkMap(
        snapshot.workByNode?.[selectedWorkHostId],
      ).get(selectedWorkId);
      if (preferred) return { hostId: selectedWorkHostId, work: preferred };
    }
    for (const [hostId, hostState] of Object.entries(snapshot.workByNode ?? {})) {
      const hit = collectHostWorkMap(hostState).get(selectedWorkId);
      if (hit) return { hostId, work: hit };
    }
    return null;
  }, [selectedWorkHostId, selectedWorkId, snapshot.workByNode]);
  const selectedWorkRecord = selectedWorkEntry?.work ?? null;
  const selectedWorkCwd = useMemo(() => {
    if (!selectedWorkEntry) return undefined;
    const { hostId, work } = selectedWorkEntry;
    const host = snapshot.hosts.find((h) => h.id === hostId);
    const wsEntries = host?.workspaceEntries ?? [];
    for (const ws of extractWorkWorkspaces(work)) {
      if (ws.startsWith("/") || ws.startsWith("~") || /^[A-Za-z]:[\\/]/.test(ws)) {
        return ws;
      }
      const matched = wsEntries.find(
        (e) => e.project.toLowerCase() === ws.toLowerCase(),
      );
      if (matched?.cwd) return matched.cwd;
    }
    if (work.projectKey) {
      const matched = wsEntries.find(
        (e) => e.project.toLowerCase() === work.projectKey!.toLowerCase(),
      );
      if (matched?.cwd) return matched.cwd;
    }
    return undefined;
  }, [selectedWorkEntry, snapshot.hosts]);

  // Clear sessionless inspector override whenever user enters a Session canvas
  useEffect(() => {
    if (canvasMode === "session" && inspectorOverride !== null) {
      setInspectorOverride(null);
    }
  }, [canvasMode, inspectorOverride]);

  const isSessionCanvas = canvasMode === "session";
  const activeInspectorNodeId = isSessionCanvas
    ? activeNodeId
    : inspectorOverride?.hostId ?? selectedWorkEntry?.hostId ?? activeNodeId;
  const activeInspectorWorkspaceId = isSessionCanvas
    ? activeWorkspaceId
    : inspectorOverride?.project ??
      selectedWorkRecord?.projectKey ??
      activeWorkspaceId;
  const activeInspectorCwd = isSessionCanvas
    ? activeWorkspaceCwd
    : inspectorOverride?.cwd ?? selectedWorkCwd ?? activeWorkspaceCwd;
  const activeInspectorSessionId = isSessionCanvas
    ? activeSession?.id
    : undefined;
  const activeInspectorHost =
    snapshot.hosts.find((h) => h.id === activeInspectorNodeId) ?? activeHost;
  const activeInspectorHostName =
    (isSessionCanvas ? activeSession?.hostName : undefined) ??
    activeInspectorHost?.name ??
    "本机";
  const activeInspectorIsLocalHost = activeInspectorHost
    ? activeInspectorHost.isLocal || activeInspectorHost.kind === "local-private"
    : isActiveNodeLocal;
  const activeInspectorHostOnline = Boolean(
    activeInspectorNodeId &&
      snapshot.hosts.find((h) => h.id === activeInspectorNodeId)?.status ===
        "online",
  );
  const activeInspectorDiffRevision =
    activeInspectorNodeId && activeInspectorCwd?.trim()
      ? snapshot.diffRevisionByCwd?.[
          diffRevisionKey(activeInspectorNodeId, activeInspectorCwd.trim())
        ]
      : undefined;
  const activeInspectorGitStatusFingerprint =
    activeInspectorNodeId && activeInspectorCwd?.trim()
      ? computeGitStatusFingerprint(
          snapshot.gitStatusByCwd[
            workspaceGitKey(activeInspectorNodeId, activeInspectorCwd.trim())
          ],
        )
      : undefined;

  const activeWorkTitle =
    canvasMode === "work_item" ? (selectedWorkRecord?.title ?? null) : null;
  const activeSessionLinkedWork = useMemo(() => {
    if (!activeSession) return null;
    const hostWorkState = snapshot.workByNode?.[activeSession.hostId];
    const boundWorkId = activeSession.isDraft
      ? activeSession.pendingWorkId
      : (hostWorkState?.bridge?.sessionBindings?.[activeSession.id] ??
        activeSession.workId);
    if (!boundWorkId) return null;
    return collectHostWorkMap(hostWorkState).get(boundWorkId) ?? null;
  }, [activeSession, snapshot.workByNode]);

  const gitStatusByCwdRef = useRef(snapshot.gitStatusByCwd);
  gitStatusByCwdRef.current = snapshot.gitStatusByCwd;
  const activeGitTargetRef = useRef<{
    hostId: string;
    cwd: string;
    sessionId?: string;
    online: boolean;
  } | null>(null);
  activeGitTargetRef.current =
    activeNodeId && activeWorkspaceCwd?.trim()
      ? {
          hostId: activeNodeId,
          cwd: activeWorkspaceCwd.trim(),
          ...(activeSession?.id ? { sessionId: activeSession.id } : {}),
          online: activeContextHostOnline,
        }
      : null;
  const lastGitFocusRefreshAtRef = useRef(0);

  useEffect(() => {
    const hostId = activeNodeId;
    const cwd = activeWorkspaceCwd?.trim();
    const sessionId = activeSession?.id;
    if (!hostId || !cwd || !activeContextHostOnline) return;
    const key = workspaceGitKey(hostId, cwd);
    if (gitStatusByCwdRef.current[key]) return;
    lastGitFocusRefreshAtRef.current = Date.now();
    void bridge.refreshWorkspaceGit(hostId, cwd, {
      mode: "head",
      ...(sessionId ? { sessionId } : {}),
    });
  }, [
    activeSession?.id,
    activeNodeId,
    activeWorkspaceCwd,
    activeContextHostOnline,
    bridge,
  ]);

  useEffect(() => {
    const triggerHeadRefresh = () => {
      const target = activeGitTargetRef.current;
      if (!target || !target.online) return;
      const now = Date.now();
      if (
        now - lastGitFocusRefreshAtRef.current <
        GIT_FOCUS_REFRESH_THROTTLE_MS
      )
        return;
      lastGitFocusRefreshAtRef.current = now;
      void bridge.refreshWorkspaceGit(target.hostId, target.cwd, {
        mode: "head",
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      });
    };
    const onFocus = () => triggerHeadRefresh();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") triggerHeadRefresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [bridge]);

  useEffect(() => {
    setFocusedFileTarget(null);
    setFocusedDiffTarget(null);
    setFocusedArtifactTarget(null);
    setFocusedMessageTarget(null);
    setIncomingAttachment(null);
    setAttentionBanner(null);
  }, [activeContextKey]);

  useEffect(() => {
    const prev = prevDraftCommentsTargetRef.current;
    if (
      prev &&
      (prev.hostId !== activeDraftHostId || prev.draftKey !== activeDraftKey)
    ) {
      void composerDrafts.flush(prev.hostId, prev.draftKey);
    }
    prevDraftCommentsTargetRef.current = {
      hostId: activeDraftHostId,
      draftKey: activeDraftKey,
    };

    const cached = composerDrafts.getSync(activeDraftHostId, activeDraftKey);
    const initialComments = cached ? [...cached.comments] : [];
    syncCommentSeq(commentSeqRef, initialComments);
    if (!areInlineDiffCommentsEqual(commentsRef.current, initialComments)) {
      commentsRef.current = initialComments;
      setComments(initialComments);
    }

    let alive = true;
    const unsubscribe = composerDrafts.subscribe(
      activeDraftHostId,
      activeDraftKey,
      (entry) => {
        if (!alive) return;
        const next = entry ? [...entry.comments] : [];
        syncCommentSeq(commentSeqRef, next);
        if (!areInlineDiffCommentsEqual(commentsRef.current, next)) {
          commentsRef.current = next;
          setComments(next);
        }
      },
    );

    if (!composerDrafts.hasLoaded(activeDraftHostId, activeDraftKey)) {
      void composerDrafts
        .load(activeDraftHostId, activeDraftKey)
        .then((loaded) => {
          if (!alive || !loaded) return;
          const next = [...loaded.comments];
          syncCommentSeq(commentSeqRef, next);
          if (!areInlineDiffCommentsEqual(commentsRef.current, next)) {
            commentsRef.current = next;
            setComments(next);
          }
        });
    }

    return () => {
      alive = false;
      unsubscribe();
    };
  }, [activeDraftHostId, activeDraftKey]);

  const activeSessionArtifactCount =
    activeSession?.artifactCount ?? activeSession?.artifacts?.length ?? 0;
  const prevArtifactSessionRef = useRef<{
    sessionKey: string | null;
    count: number;
  }>({ sessionKey: activeSessionKey, count: activeSessionArtifactCount });

  useEffect(() => {
    const prev = prevArtifactSessionRef.current;
    const sessionChanged = prev.sessionKey !== activeSessionKey;
    const droppedToZero = prev.count > 0 && activeSessionArtifactCount === 0;
    prevArtifactSessionRef.current = {
      sessionKey: activeSessionKey,
      count: activeSessionArtifactCount,
    };
    if (
      inspectorTab === "artifacts" &&
      activeSessionArtifactCount === 0 &&
      (sessionChanged || droppedToZero)
    ) {
      setInspectorTab("diff");
    }
  }, [activeSessionKey, activeSessionArtifactCount, inspectorTab]);

  const nextOtherPending = useMemo(
    () =>
      findNextPendingAttention(
        snapshot.sessions,
        snapshot.pendingApprovalsBySession,
        snapshot.pendingQuestionsBySession,
        activeSessionKey,
      ),
    [
      snapshot.sessions,
      snapshot.pendingApprovalsBySession,
      snapshot.pendingQuestionsBySession,
      activeSessionKey,
    ],
  );

  const activeApprovalId = activeSessionKey
    ? (snapshot.pendingApprovalsBySession[activeSessionKey]?.id ?? null)
    : null;
  const activeQuestionId = activeSessionKey
    ? (snapshot.pendingQuestionsBySession[activeSessionKey]?.id ?? null)
    : null;

  useEffect(() => {
    const onResolved = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string }>).detail;
      const sid = detail?.sessionId ?? activeSessionKey;
      if (!sid) return;
      const now = Date.now();
      recentResolutionRef.current = { sessionId: sid, at: now };
      const cleared = recentClearedPendingRef.current;
      if (
        cleared &&
        cleared.sessionId === sid &&
        now - cleared.at < 10_000 &&
        sid === activeSessionKey &&
        activeApprovalId === null &&
        activeQuestionId === null &&
        nextOtherPending
      ) {
        recentClearedPendingRef.current = null;
        recentResolutionRef.current = null;
        attentionBannerSeqRef.current += 1;
        setAttentionBanner({
          nonce: attentionBannerSeqRef.current,
          leaving: false,
        });
      }
    };
    window.addEventListener("metis:attention-resolved", onResolved);
    return () =>
      window.removeEventListener("metis:attention-resolved", onResolved);
  }, [activeSessionKey, activeApprovalId, activeQuestionId, nextOtherPending]);

  useEffect(() => {
    const prev = prevActivePendingRef.current;
    prevActivePendingRef.current = {
      sessionId: activeSessionKey,
      approvalId: activeApprovalId,
      questionId: activeQuestionId,
    };

    if (!activeSessionKey || prev.sessionId !== activeSessionKey) return;

    const approvalCleared =
      prev.approvalId !== null && activeApprovalId === null;
    const questionCleared =
      prev.questionId !== null && activeQuestionId === null;
    if (!approvalCleared && !questionCleared) return;
    if (activeApprovalId !== null || activeQuestionId !== null) return;

    const recent = recentResolutionRef.current;
    const wasUserResolved =
      recent !== null &&
      recent.sessionId === activeSessionKey &&
      Date.now() - recent.at < 10_000;
    if (!wasUserResolved) {
      recentClearedPendingRef.current = {
        sessionId: activeSessionKey,
        at: Date.now(),
      };
      return;
    }
    recentResolutionRef.current = null;
    recentClearedPendingRef.current = null;

    if (nextOtherPending) {
      attentionBannerSeqRef.current += 1;
      setAttentionBanner({
        nonce: attentionBannerSeqRef.current,
        leaving: false,
      });
    }
  }, [activeSessionKey, activeApprovalId, activeQuestionId, nextOtherPending]);

  useEffect(() => {
    if (!nextOtherPending || canvasMode !== "session") {
      setAttentionBanner(null);
    }
  }, [nextOtherPending, canvasMode]);

  useEffect(() => {
    if (!attentionBanner) return;
    const nonce = attentionBanner.nonce;
    const fadeTimer = window.setTimeout(() => {
      setAttentionBanner((cur) =>
        cur && cur.nonce === nonce ? { ...cur, leaving: true } : cur,
      );
    }, 7750);
    const hideTimer = window.setTimeout(() => {
      setAttentionBanner((cur) => (cur && cur.nonce === nonce ? null : cur));
    }, 8000);
    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(hideTimer);
    };
  }, [attentionBanner?.nonce]);

  useEffect(() => {
    if (!workspaceToast) return;
    const nonce = workspaceToast.nonce;
    const fadeTimer = window.setTimeout(() => {
      setWorkspaceToast((cur) =>
        cur && cur.nonce === nonce ? { ...cur, leaving: true } : cur,
      );
    }, 2250);
    const hideTimer = window.setTimeout(() => {
      setWorkspaceToast((cur) => (cur && cur.nonce === nonce ? null : cur));
    }, 2500);
    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(hideTimer);
    };
  }, [workspaceToast?.nonce]);

  useEffect(() => {
    const onInfoToast = (ev: Event) => {
      const msg = (
        ev as CustomEvent<{ readonly message?: string } | undefined>
      ).detail?.message?.trim();
      if (!msg) return;
      setWorktreeNotice({
        id: ++worktreeNoticeSeqRef.current,
        tone: "info",
        message: msg,
      });
    };
    window.addEventListener("metis:info-toast", onInfoToast);
    return () => {
      window.removeEventListener("metis:info-toast", onInfoToast);
    };
  }, []);

  useEffect(() => {
    if (!worktreeNotice) return;
    const id = worktreeNotice.id;
    const ms = worktreeNotice.tone === "warn" ? 7000 : 5000;
    const timer = window.setTimeout(() => {
      setWorktreeNotice((cur) => (cur && cur.id === id ? null : cur));
    }, ms);
    return () => {
      window.clearTimeout(timer);
    };
  }, [worktreeNotice]);
  const availableTurns = useMemo<AvailableTurn[]>(() => {
    if (!activeSession) return [];
    const byTurn = new Map<number, AvailableTurn>();
    const seenSeqs = new Set<number>();
    if (activeSession.turnChanges) {
      for (const entry of activeSession.turnChanges) {
        if (typeof entry.seq === "number" && typeof entry.turn === "number") {
          byTurn.set(entry.turn, {
            seq: entry.seq,
            turn: entry.turn,
            ...(entry.subagentTurns && entry.subagentTurns.length > 0
              ? { subagentTurns: entry.subagentTurns }
              : {}),
            ...(entry.revision !== undefined
              ? { revision: entry.revision }
              : {}),
          });
          seenSeqs.add(entry.seq);
        }
      }
    }
    const sessionMsgs = snapshot.messagesBySession[activeSession.id] ?? [];
    let runningTurn = 0;
    for (const msg of sessionMsgs) {
      if (
        !msg.receipt &&
        !msg.systemContext &&
        !msg.compaction &&
        msg.role === "user"
      )
        runningTurn += 1;
      if (typeof msg.turnChangesSeq === "number") {
        const turn =
          typeof msg.turnNumber === "number"
            ? msg.turnNumber
            : runningTurn > 0
              ? runningTurn
              : 1;
        if (!byTurn.has(turn) && !seenSeqs.has(msg.turnChangesSeq)) {
          byTurn.set(turn, { seq: msg.turnChangesSeq, turn });
          seenSeqs.add(msg.turnChangesSeq);
        }
      }
    }
    return Array.from(byTurn.values()).sort((a, b) => a.turn - b.turn);
  }, [activeSession, snapshot.messagesBySession]);

  const setDiffOpenScoped = useCallback(
    (next: boolean | ((v: boolean) => boolean)) => {
      const resolved =
        typeof next === "function" ? next(diffOpenRef.current) : next;
      diffOpenRef.current = resolved;
      setDiffOpen(resolved);
      if (resolved) {
        threadWorkDockOpenRef.current = false;
        setThreadWorkDockOpen(false);
      } else {
        setInspectorFull(false);
        setInspectorOverride(null);
      }
    },
    [],
  );

  const openThreadWorkDock = useCallback(() => {
    diffOpenRef.current = false;
    setDiffOpen(false);
    setInspectorFull(false);
    setInspectorOverride(null);
    threadWorkDockOpenRef.current = true;
    setThreadWorkDockOpen(true);
  }, []);

  const closeThreadWorkDock = useCallback(() => {
    threadWorkDockOpenRef.current = false;
    setThreadWorkDockOpen(false);
  }, []);

  const toggleThreadWorkDock = useCallback(() => {
    const next = !threadWorkDockOpenRef.current;
    threadWorkDockOpenRef.current = next;
    setThreadWorkDockOpen(next);
    if (next) {
      diffOpenRef.current = false;
      setDiffOpen(false);
      setInspectorFull(false);
      setInspectorOverride(null);
    }
  }, []);

  const switchThreadDockToInspector = useCallback(() => {
    threadWorkDockOpenRef.current = false;
    setThreadWorkDockOpen(false);
    setInspectorTab("diff");
    setDiffOpenScoped(true);
  }, [setDiffOpenScoped]);

  const effectiveOverviewHostId =
    hostScope !== "all" && snapshot.hosts.some((h) => h.id === hostScope)
      ? hostScope
      : activeNodeId;

  const buildCurrentNavStop = useCallback((): WorkbenchNavStop | null => {
    const mode = canvasModeRef.current;
    if (mode === "work_ledger") {
      return {
        layer: "L0_overview",
        hostId: effectiveOverviewHostId,
        ledgerTab: ledgerTabRef.current,
        viewport: graphViewportRef.current,
      };
    }
    if (mode === "work_item" && selectedWorkIdRef.current) {
      return {
        layer: "L2_work",
        hostId:
          selectedWorkHostIdRef.current ??
          selectedWorkEntry?.hostId ??
          effectiveOverviewHostId,
        workId: selectedWorkIdRef.current,
      };
    }
    if (mode === "session" && activeSession) {
      return {
        layer: "L3_session",
        hostId: activeSession.hostId,
        sessionId: activeSession.id,
        workId: activeSessionLinkedWork?.id ?? null,
      };
    }
    return null;
  }, [
    activeSession,
    activeSessionLinkedWork?.id,
    effectiveOverviewHostId,
    selectedWorkEntry?.hostId,
  ]);

  const pushCurrentNavStop = useCallback(() => {
    const stop = buildCurrentNavStop();
    if (!stop) return;
    setNavStack((prev) => {
      const next = pushWorkbenchNavStop(prev, stop);
      navStackRef.current = next;
      return next;
    });
  }, [buildCurrentNavStop]);

  const applyNavStop = useCallback(
    (stop: WorkbenchNavStop) => {
      if (stop.layer === "L0_overview") {
        setLedgerTab(stop.ledgerTab);
        setGraphViewport(stop.viewport);
        if (
          stop.hostId &&
          hostScope !== "all" &&
          stop.hostId !== hostScope &&
          snapshot.hosts.some((h) => h.id === stop.hostId)
        ) {
          setHostScope(stop.hostId);
        }
        setSelectedWorkId(null);
        setSelectedWorkHostId(null);
        setCanvasMode("work_ledger");
        return;
      }
      if (stop.layer === "L2_work") {
        setSelectedWorkId(stop.workId);
        setSelectedWorkHostId(stop.hostId || null);
        setCanvasMode("work_item");
        return;
      }
      setCanvasMode("session");
      void bridge.selectSession(
        stop.sessionId,
        stop.hostId ? { hostId: stop.hostId } : undefined,
      );
    },
    [bridge, hostScope, setCanvasMode, snapshot.hosts],
  );

  const handlePopNavStack = useCallback(() => {
    const popped = popWorkbenchNavStop(navStackRef.current);
    if (popped.stop) {
      navStackRef.current = popped.stack;
      setNavStack(popped.stack);
      applyNavStop(popped.stop);
      return;
    }
    if (canvasModeRef.current === "work_item") {
      setSelectedWorkId(null);
      setSelectedWorkHostId(null);
      setCanvasMode("work_ledger");
    } else if (canvasModeRef.current === "session") {
      setSelectedWorkId(null);
      setSelectedWorkHostId(null);
      setCanvasMode("work_ledger");
    }
  }, [applyNavStop, setCanvasMode]);

  const openWorkLedger = useCallback(() => {
    setSelectedWorkId(null);
    setSelectedWorkHostId(null);
    setCanvasMode("work_ledger");
    if (effectiveOverviewHostId) {
      if (bridge.loadWorkDigest)
        void bridge.loadWorkDigest(effectiveOverviewHostId);
      if (bridge.loadWorkBridge)
        void bridge.loadWorkBridge(effectiveOverviewHostId);
    }
  }, [bridge, effectiveOverviewHostId, setCanvasMode]);

  const handleBackToOverview = useCallback(() => {
    const truncated = truncateWorkbenchNavStackTo(navStackRef.current, {
      layer: "L0_overview",
    });
    if (truncated.stop) {
      navStackRef.current = truncated.stack;
      setNavStack(truncated.stack);
      applyNavStop(truncated.stop);
      return;
    }
    openWorkLedger();
  }, [applyNavStop, openWorkLedger]);

  const handleBackToWorkHome = useCallback(
    (workId: WorkId) => {
      const truncated = truncateWorkbenchNavStackTo(navStackRef.current, {
        layer: "L2_work",
        workId,
      });
      if (truncated.stop) {
        navStackRef.current = truncated.stack;
        setNavStack(truncated.stack);
        applyNavStop(truncated.stop);
        return;
      }
      setSelectedWorkId(workId);
      setSelectedWorkHostId(activeSession?.hostId ?? null);
      setCanvasMode("work_item");
    },
    [activeSession?.hostId, applyNavStop, setCanvasMode],
  );

  const handleFocusProjectInGraph = useCallback(
    (projectKey: string, opts?: { readonly toggle?: boolean; readonly hostId?: string }) => {
      const clean = projectKey.trim();
      const shouldToggleOff =
        Boolean(opts?.toggle) &&
        canvasModeRef.current === "work_ledger" &&
        ledgerTabRef.current === "graph" &&
        graphViewportRef.current.projectFilter.toLowerCase() ===
          clean.toLowerCase();
      const nextProject = shouldToggleOff ? "" : clean;

      if (opts?.hostId && hostScope !== "all" && opts.hostId !== hostScope) {
        setHostScope(opts.hostId);
      }

      if (canvasModeRef.current !== "work_ledger") {
        const truncated = truncateWorkbenchNavStackTo(navStackRef.current, {
          layer: "L0_overview",
        });
        if (truncated.stop && truncated.stop.layer === "L0_overview") {
          navStackRef.current = truncated.stack;
          setNavStack(truncated.stack);
          setGraphViewport({
            ...truncated.stop.viewport,
            projectFilter: nextProject,
            selectedNodeId: null,
          });
        } else {
          setGraphViewport((prev) => ({
            ...prev,
            projectFilter: nextProject,
            selectedNodeId: null,
          }));
        }
      } else {
        setGraphViewport((prev) => ({
          ...prev,
          projectFilter: nextProject,
          selectedNodeId: null,
        }));
      }
      setLedgerTab("graph");
      setSelectedWorkId(null);
      setSelectedWorkHostId(null);
      setCanvasMode("work_ledger");
    },
    [hostScope, setCanvasMode],
  );

  const handleFocusLiveActivityInGraph = useCallback(() => {
    const activeIds = new Set<WorkId>();
    for (const [hostId, hostState] of Object.entries(snapshot.workByNode ?? {})) {
      if (hostScope !== "all" && hostId !== hostScope) continue;
      const bindings = hostState?.bridge?.sessionBindings ?? {};
      for (const s of snapshot.sessions) {
        if (s.archived || s.hostId !== hostId) continue;
        if (
          s.status === "running" ||
          s.status === "approval" ||
          s.status === "question"
        ) {
          const wid = bindings[s.id] ?? s.pendingWorkId;
          if (wid) activeIds.add(wid);
        }
      }
      for (const w of collectHostWorkMap(hostState).values()) {
        if (w.status === "active" || w.status === "blocked") {
          activeIds.add(w.id);
        }
      }
    }
    setGraphHighlightLabel("正在发生");
    setGraphViewport((prev) => ({
      ...prev,
      projectFilter: "",
      selectedNodeId: null,
      highlightedNodeIds: activeIds.size > 0 ? [...activeIds] : undefined,
    }));
    setLedgerTab("graph");
    setSelectedWorkId(null);
    setSelectedWorkHostId(null);
    setCanvasMode("work_ledger");
  }, [hostScope, setCanvasMode, snapshot.sessions, snapshot.workByNode]);

  const handleOpenWorkInspector = useCallback(
    (target: WorkInspectorTarget) => {
      setInspectorOverride({
        hostId: target.hostId,
        cwd: target.cwd,
        ...(target.project ? { project: target.project } : {}),
      });
      setInspectorTab(target.tab ?? "diff");
      setDiffOpenScoped(true);
      requestAnimationFrame(() => kb.focusRegion("inspector"));
    },
    [kb, setDiffOpenScoped],
  );

  const selectPrimaryTab = useCallback(
    (tab: PrimaryTab) => {
      if (tab === "work") {
        setCanvasMode(selectedWorkId ? "work_item" : "work_ledger");
        if (effectiveOverviewHostId) {
          if (bridge.loadWorkDigest)
            void bridge.loadWorkDigest(effectiveOverviewHostId);
          if (bridge.loadWorkBridge)
            void bridge.loadWorkBridge(effectiveOverviewHostId);
        }
      } else {
        if (canvasModeRef.current !== "session") {
          pushCurrentNavStop();
        }
        setCanvasMode("session");
      }
    },
    [
      bridge,
      effectiveOverviewHostId,
      pushCurrentNavStop,
      selectedWorkId,
      setCanvasMode,
    ],
  );
  const handleSelectSidebarTab = useCallback(
    (tab: PrimaryTab) => {
      if (tab === "work") {
        setSelectedWorkId(null);
        setSelectedWorkHostId(null);
        openWorkLedger();
        return;
      }
      selectPrimaryTab("sessions");
    },
    [openWorkLedger, selectPrimaryTab],
  );
  const handleQuickNewWork = useCallback(() => {
    setSelectedWorkId(null);
    setSelectedWorkHostId(null);
    openWorkLedger();
    setQuickCaptureFocusNonce((n) => n + 1);
  }, [openWorkLedger]);
  const handleSelectWorkId = useCallback(
    (workId: WorkId | null, explicitHostId?: string) => {
      const resolvedHostId =
        workId === null
          ? null
          : explicitHostId &&
              snapshot.hosts.some((h) => h.id === explicitHostId)
            ? explicitHostId
            : (() => {
                for (const [hid, hState] of Object.entries(
                  snapshot.workByNode ?? {},
                )) {
                  if (collectHostWorkMap(hState).has(workId)) return hid;
                }
                return effectiveOverviewHostId || null;
              })();
      if (workId !== null) {
        if (
          canvasModeRef.current !== "work_item" ||
          selectedWorkIdRef.current !== workId ||
          selectedWorkHostIdRef.current !== resolvedHostId
        ) {
          pushCurrentNavStop();
        }
      }
      setSelectedWorkId(workId);
      setSelectedWorkHostId(resolvedHostId);
      setCanvasMode(workId ? "work_item" : "work_ledger");
      const targetHostId = resolvedHostId || effectiveOverviewHostId;
      if (targetHostId) {
        if (bridge.loadWorkDigest)
          void bridge.loadWorkDigest(targetHostId);
        if (bridge.loadWorkBridge)
          void bridge.loadWorkBridge(targetHostId);
      }
    },
    [
      bridge,
      effectiveOverviewHostId,
      pushCurrentNavStop,
      setCanvasMode,
      snapshot.hosts,
      snapshot.workByNode,
    ],
  );

  const openSettings = useCallback(
    (tab: SettingsTab = "models", provider?: string) => {
      setCmdOpen(false);
      kb.setShortcutSheetOpen(false);
      setSettingsTarget({ tab, provider, nodeId: undefined, focusEngineId: null });
      setSettingsOpen(true);
    },
    [kb, setCmdOpen, setSettingsOpen, setSettingsTarget],
  );

  useEffect(() => {
    const onOpenEngineAuth = (ev: Event) => {
      const detail = (ev as CustomEvent<OpenEngineAuthEventDetail>).detail;
      const targetEngineId = detail?.engineId?.replace(/^acp:/u, "").trim();
      if (!targetEngineId) return;
      const targetNodeId = detail?.nodeId?.trim() || activeNodeId || undefined;
      setCmdOpen(false);
      kb.setShortcutSheetOpen(false);
      setSettingsTarget({
        tab: "models",
        nodeId: targetNodeId,
        focusEngineId: targetEngineId,
      });
      setSettingsOpen(true);
    };
    window.addEventListener(OPEN_ENGINE_AUTH_EVENT, onOpenEngineAuth);
    return () =>
      window.removeEventListener(OPEN_ENGINE_AUTH_EVENT, onOpenEngineAuth);
  }, [activeNodeId, kb, setCmdOpen, setSettingsOpen, setSettingsTarget]);

  useEffect(() => {
    const onOpenArtifact = (ev: Event) => {
      const detail = (ev as CustomEvent<OpenArtifactEventDetail | undefined>)
        .detail;
      const targetSid = detail?.sessionId?.trim() || activeSession?.id;
      if (
        targetSid &&
        targetSid !== activeSession?.id &&
        snapshot.sessions.some((s) => s.id === targetSid)
      ) {
        selectPrimaryTab("sessions");
        void bridge.selectSession(targetSid);
      }
      jumpSeqRef.current += 1;
      setFocusedArtifactTarget({
        ...(detail?.artifactId ? { artifactId: detail.artifactId } : {}),
        ...(detail?.relativePath ? { relativePath: detail.relativePath } : {}),
        nonce: jumpSeqRef.current,
      });
      setInspectorTab("artifacts");
      setCanvasMode("session");
      setDiffOpenScoped(true);
      if (targetSid) {
        bridge.markArtifactsRead?.(targetSid);
      }
      requestAnimationFrame(() => kb.focusRegion("inspector"));
    };
    window.addEventListener(OPEN_ARTIFACT_EVENT, onOpenArtifact);
    return () =>
      window.removeEventListener(OPEN_ARTIFACT_EVENT, onOpenArtifact);
  }, [activeSession?.id, bridge, kb, selectPrimaryTab, snapshot.sessions]);
  const handleRestoreSession = useCallback(
    async (
      sessionId: string,
    ): Promise<{ ok: boolean; code?: string; error?: string }> => {
      const res = await bridge.restoreSession(sessionId);
      if (res && res.ok === false) {
        return res;
      }
      return { ok: true };
    },
    [bridge],
  );
  const [deleteConfirmSession, setDeleteConfirmSession] =
    useState<SessionItem | null>(null);
  const handleDeleteSession = useCallback(
    async (
      sessionId: string,
      opts?: { readonly force?: boolean },
    ): Promise<{
      ok: boolean;
      code?: string;
      requiresConfirm?: boolean;
      error?: string;
    }> => {
      if (!bridge.deleteSession) {
        return {
          ok: false,
          code: "UNSUPPORTED",
          error: "当前环境不支持删除对话",
        };
      }
      const target =
        snapshot.sessions.find((s) => s.id === sessionId) ?? null;
      if (!opts?.force && target && isSubtreeBusy(snapshot.sessions, sessionId)) {
        setDeleteConfirmSession(target);
        return {
          ok: false,
          code: "SESSION_BUSY",
          requiresConfirm: true,
          error: "会话正在运行，请先停止或确认删除",
        };
      }
      const res = await bridge.deleteSession(
        sessionId,
        opts?.force ? { force: true } : undefined,
      );
      if (res.requiresConfirm && target) {
        setDeleteConfirmSession(target);
      }
      return res;
    },
    [bridge, snapshot.sessions],
  );
  const activeUndoId =
    snapshot.lastPendingDelete?.undoId ??
    snapshot.lastUndoArchive?.undoId ??
    null;
  const handleDismissUndo = useCallback(() => {
    if (activeUndoId) setDismissedUndoId(activeUndoId);
  }, [activeUndoId]);
  const handleUndoDelete = useCallback(
    (undoId?: string) => {
      const targetId = undoId ?? snapshot.lastPendingDelete?.undoId;
      if (targetId) {
        setDismissedUndoId(targetId);
      }
      void bridge.undoDeleteSession?.(targetId);
    },
    [bridge, snapshot.lastPendingDelete?.undoId],
  );
  const handleUndoArchive = useCallback(
    (sessionId?: string) => {
      if (snapshot.lastUndoArchive?.undoId) {
        setDismissedUndoId(snapshot.lastUndoArchive.undoId);
      }
      if (
        bridge.undoArchiveSession &&
        (!sessionId || snapshot.lastUndoArchive?.sessionId === sessionId)
      ) {
        void bridge.undoArchiveSession();
      } else if (sessionId) {
        void bridge.restoreSession(sessionId);
      }
    },
    [bridge, snapshot.lastUndoArchive],
  );
  const toggleSettings = useCallback(() => {
    if (settingsOpen) setSettingsOpen(false);
    else openSettings("models");
  }, [openSettings, setSettingsOpen, settingsOpen]);
  const toggleCommandPalette = useCallback(() => {
    setSettingsOpen(false);
    kb.setShortcutSheetOpen(false);
    setCmdOpen((v) => !v);
  }, [kb, setCmdOpen, setSettingsOpen]);
  const openShortcuts = useCallback(() => {
    setCmdOpen(false);
    setSettingsOpen(false);
    kb.setShortcutSheetOpen(true);
  }, [kb, setCmdOpen, setSettingsOpen]);
  const toggleShortcutSheet = useCallback(() => {
    setCmdOpen(false);
    setSettingsOpen(false);
    kb.setShortcutSheetOpen(!kb.shortcutSheetOpen);
  }, [kb, setCmdOpen, setSettingsOpen]);
  const selectAttentionSession = useCallback(
    (id: string) => {
      pushCurrentNavStop();
      selectPrimaryTab("sessions");
      void bridge.selectSession(id);
      kb.focusRegion("stream");
    },
    [bridge, kb, pushCurrentNavStop, selectPrimaryTab],
  );
  const focusNextAttention = useCallback(() => {
    if (nextOtherPending) {
      setAttentionBanner(null);
      selectAttentionSession(nextOtherPending.sessionId);
      return;
    }
    const id = pickNextAttentionSessionId(snapshot);
    if (id) {
      setAttentionBanner(null);
      selectAttentionSession(id);
    }
  }, [nextOtherPending, selectAttentionSession, snapshot]);

  const attentionShortcut =
    getCommandPrimaryBinding(
      kb.commands,
      "approval.next",
      kb.isMac,
      "mod+shift+a",
    ) ?? formatBinding("mod+shift+a", kb.isMac);

  const applyThemePref = useCallback(
    (pref: ThemePreference) => {
      const resolved: ThemeMode =
        pref === "light" || pref === "dark"
          ? pref
          : window.matchMedia?.("(prefers-color-scheme: light)").matches
            ? "light"
            : "dark";
      setTheme(resolved);
      void bridge.setThemePreference(pref);
    },
    [bridge, setTheme],
  );
  const toggleTheme = useCallback(
    () => applyThemePref(theme === "dark" ? "light" : "dark"),
    [applyThemePref, theme],
  );

  const selectSession = useCallback(
    (id: string, hostId?: string) => {
      workSessionCreateSeqRef.current += 1;
      if (canvasModeRef.current !== "session" || activeSession?.id !== id) {
        pushCurrentNavStop();
      }
      selectPrimaryTab("sessions");
      void bridge.selectSession(id, hostId ? { hostId } : undefined);
    },
    [activeSession?.id, bridge, pushCurrentNavStop, selectPrimaryTab],
  );

  const openExternalFileInput = useCallback(() => {
    jumpSeqRef.current += 1;
    setCanvasMode("session");
    setDiffOpenScoped(true);
    setInspectorTab("files");
    setFocusedFileTarget({
      path: "",
      focusPathInput: true,
      nonce: jumpSeqRef.current,
    });
    requestAnimationFrame(() => kb.focusRegion("inspector"));
  }, [kb, setDiffOpenScoped]);

  useEffect(() => {
    if (!activeNodeId || !bridge.getFastModelConfig) {
      setFastDecisionEnabled(false);
      return;
    }
    let alive = true;
    void bridge
      .getFastModelConfig(activeNodeId)
      .then((res) => {
        if (!alive) return;
        const tier = res?.ok ? res.config?.decision?.tier : undefined;
        setFastDecisionEnabled(Boolean(tier && tier !== "off"));
      })
      .catch(() => {
        if (alive) setFastDecisionEnabled(false);
      });
    return () => {
      alive = false;
    };
  }, [activeNodeId, bridge, settingsOpen]);

  useEffect(() => {
    if (!quickSummonOpen && !sidecarOpen && sidecarViewportOverride !== null) {
      setSidecarViewportOverride(null);
    }
  }, [quickSummonOpen, sidecarOpen, sidecarViewportOverride]);

  useEffect(() => {
    if (snapshot.lastPendingDelete?.undoId || snapshot.lastUndoArchive?.undoId) {
      setCustomUndoToast((prev) => {
        if (prev) captureUndoControllerRef.current?.dismiss(prev.id);
        return null;
      });
    }
  }, [snapshot.lastPendingDelete?.undoId, snapshot.lastUndoArchive?.undoId]);

  const passiveViewportHint = useMemo<SidecarViewportHintDto | null>(() => {
    const workspace =
      activeInspectorWorkspaceId ||
      activeWorkspaceId ||
      selectedWorkRecord?.projectKey ||
      undefined;
    const work = selectedWorkRecord ?? activeSessionLinkedWork;
    const activeFile = focusedFileTarget?.path || focusedDiffTarget?.path || undefined;
    const sessionItem =
      isSessionCanvas && activeSession && !activeSession.isDraft
        ? activeSession
        : null;
    const selectionLabel =
      (activeFile ? pathBaseName(activeFile) : undefined) ||
      work?.title ||
      sessionItem?.title ||
      workspace;
    if (!workspace && !work && !activeFile && !sessionItem) return null;
    return {
      ...(workspace ? { workspace } : {}),
      ...(work ? { workId: work.id, workTitle: work.title } : {}),
      ...(sessionItem
        ? { sessionId: sessionItem.id, sessionTitle: sessionItem.title }
        : {}),
      ...(activeFile ? { activeFile } : {}),
      ...(selectionLabel ? { selectionLabel } : {}),
    };
  }, [
    activeInspectorWorkspaceId,
    activeSession,
    activeSessionLinkedWork,
    activeWorkspaceId,
    focusedDiffTarget?.path,
    focusedFileTarget?.path,
    isSessionCanvas,
    selectedWorkRecord,
  ]);

  const effectiveViewportHint = sidecarViewportOverride ?? passiveViewportHint;

  const openQuickSummon = useCallback(
    (opts?: {
      readonly mode?: QuickSummonMode;
      readonly draft?: string;
      readonly toggle?: boolean;
      readonly viewportOverride?: SidecarViewportHintDto | null;
      readonly hostId?: string;
    }) => {
      if (opts?.toggle && quickSummonOpen) {
        onCloseQuickSummon();
        return;
      }
      if (!quickSummonOpen && typeof document !== "undefined") {
        const activeEl = document.activeElement;
        summonReturnFocusRef.current =
          activeEl && typeof (activeEl as HTMLElement).focus === "function"
            ? (activeEl as HTMLElement)
            : null;
      }
      if (opts?.mode) {
        setQuickSummonMode(opts.mode);
      } else if (!quickSummonOpen) {
        setQuickSummonMode(undefined);
      }
      if (opts?.draft !== undefined) {
        setQuickSummonDraft(opts.draft);
      } else if (!quickSummonOpen) {
        setQuickSummonDraft("");
      }
      if (opts?.viewportOverride !== undefined) {
        setSidecarViewportOverride(opts.viewportOverride);
      }
      if (opts?.hostId) {
        setSidecarNodeIdOverride(opts.hostId);
      }
      setCmdOpen(false);
      setSettingsOpen(false);
      kb.setShortcutSheetOpen(false);
      setQuickSummonOpen(true);
    },
    [
      kb,
      onCloseQuickSummon,
      quickSummonOpen,
      setCmdOpen,
      setQuickSummonOpen,
      setSettingsOpen,
      summonReturnFocusRef,
    ],
  );

  const isCompactHeight = viewportSize.height < 840;
  const bothBottomPanesOpen = terminalOpen && sidecarOpen;
  const sharedBottomDock = isCompactHeight && bothBottomPanesOpen;

  const toggleSidecar = useCallback(() => {
    if (sharedBottomDock && sidecarOpen && bottomDockActiveTab !== "sidecar") {
      setBottomDockActiveTab("sidecar");
      requestAnimationFrame(() => kb.focusRegion("sidecar-ask"));
      return;
    }
    setSidecarOpen((prev) => {
      const next = !prev;
      if (next) {
        setBottomDockActiveTab("sidecar");
        requestAnimationFrame(() => kb.focusRegion("sidecar-ask"));
      }
      return next;
    });
  }, [bottomDockActiveTab, kb, setSidecarOpen, sharedBottomDock, sidecarOpen]);

  const toggleIncludeViewport = useCallback(() => {
    setIncludeViewport((prev) => !prev);
  }, []);

  const handleQuickSummonAsk = useCallback(
    (payload: QuickSummonAskPayload) => {
      if (payload.nodeId) {
        setSidecarNodeIdOverride(payload.nodeId);
      }
      setPendingSidecarAsk({
        id: `ask_${++sidecarAskSeqRef.current}`,
        question: payload.question,
        viewportHint: payload.viewportHint,
        includeViewport: payload.includeViewport,
        ...(payload.attachments && payload.attachments.length > 0
          ? { attachments: payload.attachments }
          : {}),
      });
      setSidecarOpen(true);
      setBottomDockActiveTab("sidecar");
      requestAnimationFrame(() => kb.focusRegion("sidecar-ask"));
    },
    [kb, setSidecarOpen],
  );

  const handleAskMetisFromWork = useCallback(
    (req: WorkLedgerAskRequest) => {
      const targetHostId = req.hostId || effectiveOverviewHostId || activeNodeId;
      const snippet =
        req.quote?.excerpt?.trim() || req.work?.summary?.trim() || undefined;
      const hint: SidecarViewportHintDto | null =
        req.work || req.quote
          ? {
              ...(req.work?.projectKey ? { workspace: req.work.projectKey } : {}),
              ...(req.work
                ? { workId: req.work.id, workTitle: req.work.title }
                : {}),
              ...(req.quote?.filePath
                ? { activeFile: req.quote.filePath }
                : {}),
              selectionLabel:
                req.quote?.label ||
                (req.quote?.filePath ? pathBaseName(req.quote.filePath) : undefined) ||
                req.work?.title ||
                req.work?.projectKey ||
                undefined,
              ...(snippet ? { snippet: snippet.slice(0, 2000) } : {}),
            }
          : null;
      const directPrompt = req.prompt?.trim();
      if (directPrompt) {
        if (targetHostId) setSidecarNodeIdOverride(targetHostId);
        if (hint) setSidecarViewportOverride(hint);
        setPendingSidecarAsk({
          id: `ask_${++sidecarAskSeqRef.current}`,
          question: directPrompt,
          viewportHint: hint ?? effectiveViewportHint,
          includeViewport: true,
        });
        setSidecarOpen(true);
        setBottomDockActiveTab("sidecar");
        requestAnimationFrame(() => kb.focusRegion("sidecar-ask"));
        return;
      }
      openQuickSummon({
        mode: "ask",
        draft: "",
        viewportOverride: hint,
        hostId: targetHostId || undefined,
      });
    },
    [
      activeNodeId,
      effectiveOverviewHostId,
      effectiveViewportHint,
      kb,
      openQuickSummon,
      setSidecarOpen,
    ],
  );

  const handleEmitQuickUndoToast = useCallback(
    (item: GenericUndoToastItem) => {
      setCustomUndoToast((prev) => {
        if (prev && prev.id !== item.id) {
          captureUndoControllerRef.current?.dismiss(prev.id);
        }
        return {
          ...item,
          onUndo: () => {
            item.onUndo();
            setCustomUndoToast(null);
          },
        };
      });
    },
    [],
  );

  useSyncFocusRegions(
    kb.activeRegion,
    [
      sidebarOpen,
      diffOpen,
      terminalOpen,
      quickSummonOpen,
      sidecarOpen,
      canvasMode,
      activeSessionKey,
    ],
    composerRef,
  );
  useDesktopCommands({
    bridge,
    snapshot,
    activeSession,
    activeNodeId,
    activeWorkspaceId,
    primaryTab:
      canvasMode === "work_ledger" || canvasMode === "work_item"
        ? "work"
        : "sessions",
    canvasMode,
    sidebarOpen,
    diffPanelOpen: diffOpen,
    inspectorTab,
    hasInspectorCwd: Boolean(activeInspectorCwd),
    codeWorkspaceEnabled: true,
    terminalOpen,
    hasTerminalSession: Boolean(terminalSessionId),
    sidecarOpen,
    sharedBottomDock,
    bottomDockActiveTab,
    onActivateBottomDockTab: setBottomDockActiveTab,
    composerTextareaRef: composerRef,
    setPrimaryTab: handleSelectSidebarTab,
    onOpenWorkLedger: openWorkLedger,
    onQuickCapture: handleQuickNewWork,
    onToggleQuickSummon: () => openQuickSummon({ toggle: true }),
    onToggleSidecar: toggleSidecar,
    onToggleViewportContext: toggleIncludeViewport,
    onNavBack: handlePopNavStack,
    canNavBack: navStack.length > 0 || canvasMode !== "work_ledger",
    setSidebarOpen,
    setDiffPanelOpen: setDiffOpenScoped,
    setInspectorTab,
    setInspectorFullWidth: setInspectorFull,
    setTerminalOpen,
    toggleCommandPalette,
    openSettings,
    toggleSettings,
    toggleShortcutSheet,
    focusNextAttention,
    openExternalFile: openExternalFileInput,
    onSelectSession: selectSession,
    onToggleTheme: toggleTheme,
  });

  const toggleDiff = () => {
    setDiffOpenScoped((open) => !open);
  };
  const openDiffFile = useCallback((path: string, turnSeq?: number) => {
    jumpSeqRef.current += 1;
    setFocusedDiffTarget({
      path,
      turnSeq: turnSeq ?? null,
      nonce: jumpSeqRef.current,
    });
    setInspectorTab("diff");
    setCanvasMode("session");
    setDiffOpenScoped(true);
  }, [setDiffOpenScoped]);
  const openSessionDiff = useCallback(() => {
    setInspectorTab("diff");
    setCanvasMode("session");
    setDiffOpenScoped(true);
    requestAnimationFrame(() => kb.focusRegion("inspector"));
  }, [kb, setDiffOpenScoped]);
  const openSessionArtifacts = useCallback(() => {
    if (activeSession?.id) {
      bridge.markArtifactsRead?.(activeSession.id);
    }
    setInspectorTab("artifacts");
    setCanvasMode("session");
    setDiffOpenScoped(true);
    requestAnimationFrame(() => kb.focusRegion("inspector"));
  }, [activeSession?.id, bridge, kb, setDiffOpenScoped]);
  const handleMarkArtifactsRead = useCallback(
    (sid: string) => {
      bridge.markArtifactsRead?.(sid);
    },
    [bridge],
  );
  const openSessionFiles = useCallback(() => {
    setInspectorTab("files");
    setCanvasMode("session");
    setDiffOpenScoped(true);
    requestAnimationFrame(() => kb.focusRegion("inspector"));
  }, [kb, setDiffOpenScoped]);
  const handleOpenReferencedFile = useCallback(
    (target: ParsedFileReference, options?: OpenFileReferenceOptions) => {
      const parsedUri = parseMetisArtifactUri(target.rawPath);
      if (parsedUri) {
        jumpSeqRef.current += 1;
        const nonce = jumpSeqRef.current;
        if (parsedUri.kind === "work_artifact") {
          setFocusedWorkArtifact({
            workId: parsedUri.workId,
            artifactId: parsedUri.artifactId,
            nonce,
          });
          if (
            canvasModeRef.current === "session" &&
            activeSessionLinkedWork?.id === parsedUri.workId
          ) {
            openThreadWorkDock();
          } else {
            handleSelectWorkId(parsedUri.workId);
          }
          return;
        }
        const slot = parsedUri.slot;
        const sessionArtifacts = activeSession?.artifacts ?? [];
        const matched = sessionArtifacts.find(
          (a) =>
            a.relativePath === slot ||
            a.relativePath.endsWith(`/${slot}`) ||
            a.name === slot,
        );
        setFocusedArtifactTarget({
          ...(matched ? { artifactId: matched.id } : {}),
          relativePath: matched?.relativePath ?? slot,
          nonce,
        });
        setInspectorTab("artifacts");
        setCanvasMode("session");
        setDiffOpenScoped(true);
        if (activeSession?.id) {
          bridge.markArtifactsRead?.(activeSession.id);
        }
        requestAnimationFrame(() => kb.focusRegion("inspector"));
        return;
      }
      jumpSeqRef.current += 1;
      setCanvasMode("session");
      setDiffOpenScoped(true);
      setInspectorTab("files");
      setFocusedFileTarget(
        buildFocusedFileTarget(
          target,
          activeWorkspaceCwd,
          jumpSeqRef.current,
          options,
        ),
      );
    },
    [
      activeSession?.artifacts,
      activeSession?.id,
      activeSessionLinkedWork?.id,
      activeWorkspaceCwd,
      bridge,
      handleSelectWorkId,
      kb,
      openThreadWorkDock,
      setCanvasMode,
      setDiffOpenScoped,
    ],
  );
  const handleBrowseDirectory = useCallback(
    (dir: string) => {
      const trimmed = dir.trim();
      if (!trimmed) return;
      jumpSeqRef.current += 1;
      setCanvasMode("session");
      setDiffOpenScoped(true);
      setInspectorTab("files");
      setFocusedFileTarget({
        path: "",
        browseDir: trimmed,
        nonce: jumpSeqRef.current,
      });
      requestAnimationFrame(() => kb.focusRegion("inspector"));
    },
    [kb, setDiffOpenScoped],
  );
  const openTerminal = useCallback(() => {
    setTerminalOpen(true);
    requestAnimationFrame(() => kb.focusRegion("terminal"));
  }, [kb]);
  const handleOpenWorkspaceInspector = useCallback(
    (ctx: ActiveWorkspaceContext, tab: InspectorTab) => {
      if (canvasModeRef.current !== "session") {
        const targetCwd = ctx.worktreePath?.trim() || ctx.cwd?.trim();
        if (targetCwd) {
          setInspectorOverride({
            hostId: ctx.hostId,
            cwd: targetCwd,
            ...(ctx.project ? { project: ctx.project } : {}),
          });
          setInspectorTab(tab);
          setDiffOpenScoped(true);
          requestAnimationFrame(() => kb.focusRegion("inspector"));
          return;
        }
      }
      selectPrimaryTab("sessions");
      void bridge.selectWorkspace(ctx, { selectRecentSession: true });
      setInspectorTab(tab);
      setDiffOpenScoped(true);
      requestAnimationFrame(() => kb.focusRegion("inspector"));
    },
    [bridge, kb, selectPrimaryTab, setDiffOpenScoped],
  );
  const handleOpenWorkspaceFiles = useCallback(
    (ctx: ActiveWorkspaceContext) => handleOpenWorkspaceInspector(ctx, "files"),
    [handleOpenWorkspaceInspector],
  );
  const handleOpenWorkspaceDiff = useCallback(
    (ctx: ActiveWorkspaceContext) => handleOpenWorkspaceInspector(ctx, "diff"),
    [handleOpenWorkspaceInspector],
  );
  const applyCommentsUpdate = useCallback(
    (updater: (prev: InlineDiffComment[]) => InlineDiffComment[]) => {
      const next = updater(commentsRef.current);
      commentsRef.current = next;
      setComments(next);
      const target = activeDraftTargetRef.current;
      composerDrafts.setCommentsPart(target.hostId, target.draftKey, next);
    },
    [],
  );
  const addComment = useCallback(
    (c: Omit<InlineDiffComment, "id">) => {
      commentSeqRef.current += 1;
      const id = `cmt-${commentSeqRef.current}`;
      applyCommentsUpdate((p) => [...p, { ...c, id }]);
    },
    [applyCommentsUpdate],
  );
  const removeComment = useCallback(
    (id: string) => {
      applyCommentsUpdate((p) => p.filter((c) => c.id !== id));
    },
    [applyCommentsUpdate],
  );
  const clearComments = useCallback(() => {
    applyCommentsUpdate(() => []);
  }, [applyCommentsUpdate]);
  const handleJumpToAttachment = useCallback(
    (att: ComposerAttachment, specificComment?: DiffCommentPayload) => {
      jumpSeqRef.current += 1;
      const nonce = jumpSeqRef.current;
      if (att.kind === "quote" && att.sourceMessageId) {
        selectPrimaryTab("sessions");
        setFocusedMessageTarget({ messageId: att.sourceMessageId, nonce });
        return;
      }
      if (
        (att.kind === "file_snippet" || att.kind === "file") &&
        att.filePath
      ) {
        setCanvasMode("session");
        setDiffOpenScoped(true);
        setInspectorTab("files");
        setFocusedFileTarget(
          buildFocusedFileTarget(
            {
              rawPath: att.filePath,
              ...(att.startLine !== undefined
                ? { startLine: att.startLine }
                : {}),
              ...(att.endLine !== undefined ? { endLine: att.endLine } : {}),
            },
            activeWorkspaceCwd,
            nonce,
          ),
        );
        return;
      }
      if (att.kind === "diff_snippet" && att.filePath) {
        setCanvasMode("session");
        setDiffOpenScoped(true);
        setInspectorTab("diff");
        setFocusedDiffTarget({
          path: att.filePath,
          line: att.startLine,
          turnSeq: null,
          nonce,
        });
        return;
      }
      if (att.kind === "diff_comments") {
        const target = specificComment ?? att.comments?.[0];
        if (target?.filePath) {
          setCanvasMode("session");
          setDiffOpenScoped(true);
          setInspectorTab("diff");
          setFocusedDiffTarget({
            path: target.filePath,
            line: target.endLine ?? target.line,
            turnSeq: null,
            nonce,
          });
        }
      }
    },
    [activeWorkspaceCwd, selectPrimaryTab, setDiffOpenScoped],
  );
  const addComposerAttachment = useCallback(
    (item: ComposerAttachment) => {
      attachmentSeqRef.current += 1;
      setIncomingAttachment({ item, nonce: attachmentSeqRef.current });
      selectPrimaryTab("sessions");
    },
    [selectPrimaryTab],
  );
  const handleIncomingAttachmentConsumed = useCallback(() => {
    setIncomingAttachment(null);
  }, []);
  const focusComposer = useCallback(() => {
    requestAnimationFrame(() => {
      kb.focusRegion("composer");
      const ta = composerRef.current;
      if (ta && document.activeElement !== ta) {
        ta.focus({ preventScroll: true });
      }
      if (!ta || document.activeElement !== ta) {
        requestAnimationFrame(() => {
          const retryTa = composerRef.current;
          if (retryTa && document.activeElement !== retryTa) {
            kb.focusRegion("composer");
            retryTa.focus({ preventScroll: true });
          }
        });
      }
    });
  }, [composerRef, kb]);
  const notifyWorkspaceSwitch = useCallback((project: string) => {
    const trimmed = project.trim();
    if (!trimmed) return;
    workspaceToastSeqRef.current += 1;
    const nonce = workspaceToastSeqRef.current;
    setWorkspaceHighlightNonce(nonce);
    setWorkspaceToast({ project: trimmed, nonce, leaving: false });
  }, []);
  const sendComments = () => {
    if (comments.length === 0) return;
    setInspectorFull(false);
    selectPrimaryTab("sessions");
    focusComposer();
  };
  const handleSelectWorkspace = useCallback(
    (ctx: ActiveWorkspaceContext) => {
      workSessionCreateSeqRef.current += 1;
      selectPrimaryTab("sessions");
      void bridge.selectWorkspace(ctx, { selectRecentSession: true });
      notifyWorkspaceSwitch(ctx.project);
    },
    [bridge, notifyWorkspaceSwitch, selectPrimaryTab],
  );
  const createSession = useCallback(
    (hostId: string, project: string, initialDraftGit?: DraftGitConfig) => {
      workSessionCreateSeqRef.current += 1;
      if (canvasModeRef.current !== "session") {
        pushCurrentNavStop();
      }
      selectPrimaryTab("sessions");
      void bridge.createSession(hostId, project, initialDraftGit);
      focusComposer();
      if (!initialDraftGit) {
        notifyWorkspaceSwitch(project);
      }
    },
    [
      bridge,
      focusComposer,
      notifyWorkspaceSwitch,
      pushCurrentNavStop,
      selectPrimaryTab,
    ],
  );
  const handleCreateWorkSession = useCallback(
    async (
      work: WorkRecordDto,
      cwd?: string | null,
      hostIdOverride?: string,
      explicitRoleId?: string | null,
    ) => {
      const seq = ++workSessionCreateSeqRef.current;
      const targetHostId =
        hostIdOverride || activeNodeId || snapshot.hosts[0]?.id || "";
      if (!targetHostId) return;
      const targetHost = snapshot.hosts.find((h) => h.id === targetHostId);
      const cleanCwd = cwd?.trim() || "";
      const cleanProject = work.projectKey?.trim() || "";
      const matchedWs =
        targetHost?.workspaceEntries?.find(
          (ws) =>
            (cleanCwd && sameWorkspacePath(ws.cwd, cleanCwd)) ||
            (cleanProject &&
              ws.project.toLowerCase() === cleanProject.toLowerCase()),
        ) ?? undefined;
      const workspaceArg =
        matchedWs?.id || matchedWs?.project || cleanCwd || cleanProject || "";
      const trimmedExplicitRole = explicitRoleId?.trim() || "";
      const recommendedRoleId =
        trimmedExplicitRole ||
        (work.status === "shaping"
          ? "planner"
          : work.status === "review"
            ? "reviewer"
            : "orchestrator");
      if (canvasModeRef.current !== "session") {
        pushCurrentNavStop();
      }
      selectPrimaryTab("sessions");
      const created = await bridge.createSession(
        targetHostId,
        workspaceArg,
        undefined,
        { pendingWorkId: work.id, roleId: recommendedRoleId },
      );
      if (workSessionCreateSeqRef.current !== seq) return;
      focusComposer();
      if (!created) return;
      if (
        !created.isDraft &&
        !created.id.startsWith("draft:") &&
        created.workId !== work.id &&
        bridge.bindSessionToWork
      ) {
        await bridge.bindSessionToWork(targetHostId, {
          action: "bind",
          sessionId: created.id,
          workId: work.id,
        });
        if (workSessionCreateSeqRef.current !== seq) return;
        void bridge.loadWorkBridge?.(targetHostId);
      }
    },
    [
      activeNodeId,
      bridge,
      focusComposer,
      pushCurrentNavStop,
      selectPrimaryTab,
      snapshot.hosts,
    ],
  );
  const handleHandoffWorkDispatch = useCallback(
    async (
      work: WorkRecordDto,
      cwd?: string | null,
      opts?: WorkHandoffDispatchOptions,
      hostIdOverride?: string,
    ) => {
      const targetHostId =
        hostIdOverride ||
        activeSession?.hostId ||
        selectedWorkHostId ||
        activeNodeId ||
        snapshot.hosts[0]?.id ||
        "";
      if (!targetHostId || !bridge.dispatchWork) {
        emitInfoToast("当前节点暂不支持移交执行");
        return;
      }
      const targetHost = snapshot.hosts.find((h) => h.id === targetHostId);
      const rawExplicitCwd = (opts?.cwd ?? "").trim();
      const cleanExplicitCwd =
        rawExplicitCwd && !isInternalMetisControlCwd(rawExplicitCwd)
          ? rawExplicitCwd
          : "";
      const rawCallerCwd = (cwd ?? "").trim();
      const cleanCallerCwd =
        rawCallerCwd && !isInternalMetisControlCwd(rawCallerCwd)
          ? rawCallerCwd
          : "";
      const cleanProject = work.projectKey?.trim() || "";
      const matchedWs =
        !cleanExplicitCwd && !cleanCallerCwd && !work.workspaceMountId && cleanProject
          ? targetHost?.workspaceEntries?.find(
              (ws) =>
                ws.project.toLowerCase() === cleanProject.toLowerCase() &&
                !isInternalMetisControlCwd(ws.cwd),
            )
          : undefined;
      const safeActiveSessionCwd =
        activeSession?.cwd?.trim() && !isInternalMetisControlCwd(activeSession.cwd)
          ? activeSession.cwd.trim()
          : "";
      // When the work already has a mounted workspace, omit cwd unless caller
      // explicitly specified opts.cwd so the server resolves existingMount.rootPath
      // instead of inheriting a retained pre-mount session cwd (e.g. work/scratch
      // or an old repository).
      const effectiveCwd = work.workspaceMountId
        ? cleanExplicitCwd
        : cleanExplicitCwd ||
          cleanCallerCwd ||
          matchedWs?.cwd?.trim() ||
          safeActiveSessionCwd;
      const matchedDispatchWs =
        !cleanProject && effectiveCwd
          ? targetHost?.workspaceEntries?.find((ws) =>
              sameWorkspacePath(ws.cwd, effectiveCwd),
            )
          : undefined;
      const dispatchProjectKey =
        cleanProject || matchedDispatchWs?.project || undefined;
      const res = await bridge.dispatchWork(targetHostId, {
        title: work.title,
        workId: work.id,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        roleId: opts?.roleId ?? "orchestrator",
        ...(opts?.isolation ? { isolation: opts.isolation } : {}),
        ...(opts?.createWorktree !== undefined
          ? { createWorktree: opts.createWorktree }
          : {}),
        ...(opts?.handoffFromSessionId
          ? { handoffFromSessionId: opts.handoffFromSessionId }
          : {}),
        ...(opts?.handoffSummary ? { handoffSummary: opts.handoffSummary } : {}),
        ...(dispatchProjectKey ? { projectKey: dispatchProjectKey } : {}),
      });
      if (!res?.ok || !res.data) {
        emitInfoToast(
          !work.workspaceMountId &&
            !effectiveCwd &&
            res?.code === "ERR_INVALID_INPUT"
            ? "请先为事项关联工作目录后再移交执行"
            : (res?.error ?? "移交执行失败，请稍后重试"),
        );
        return;
      }
      await Promise.allSettled([
        bridge.loadWorkDigest?.(targetHostId),
        bridge.loadWorkBridge?.(targetHostId),
      ]);
      setThreadWorkDockRefreshSeq((n) => n + 1);
      setWorkExternalRefreshNonce((n) => n + 1);
      if (opts?.openSessionAfterDispatch !== false && res.data.sessionId) {
        selectSession(res.data.sessionId, targetHostId);
      }
    },
    [
      activeNodeId,
      activeSession?.cwd,
      activeSession?.hostId,
      bridge,
      selectSession,
      selectedWorkHostId,
      snapshot.hosts,
    ],
  );
  const handleContinueInMainRepo = useCallback(
    (session: SessionItem) => {
      const host = snapshot.hosts.find((h) => h.id === session.hostId);
      const mainRoot =
        session.mainRepoRoot?.trim() || session.repoRoot?.trim();
      const matchedMainWs = mainRoot
        ? (host?.workspaceEntries?.find(
            (e) => !e.isWorktree && sameWorkspacePath(e.cwd, mainRoot),
          ) ??
          host?.workspaceEntries?.find((e) =>
            sameWorkspacePath(e.cwd, mainRoot),
          ))
        : undefined;
      const targetProject =
        matchedMainWs?.project ||
        session.project?.trim() ||
        pathBaseName(mainRoot) ||
        session.project;
      createSession(session.hostId, targetProject, { mode: "local" });
    },
    [createSession, snapshot.hosts],
  );
  const handleCreateSessionInWorktree = useCallback(
    (hostId: string, project: string, draftGit: DraftGitConfig) => {
      createSession(hostId, project, draftGit);
    },
    [createSession],
  );
  const createWorktreeGitStatus = useMemo(() => {
    if (!createWorktreeTarget) return undefined;
    const key = workspaceGitKey(
      createWorktreeTarget.hostId,
      createWorktreeTarget.repoCwd,
    );
    return (
      snapshot.gitStatusByCwd[key] ??
      snapshot.gitStatusByCwd[
        `${createWorktreeTarget.hostId}::${createWorktreeTarget.repoCwd}`
      ]
    );
  }, [createWorktreeTarget, snapshot.gitStatusByCwd]);
  const createWorktreeListResult = useMemo(() => {
    if (!createWorktreeTarget) return undefined;
    const direct =
      snapshot.worktreesByRepo[
        workspaceGitKey(
          createWorktreeTarget.hostId,
          createWorktreeTarget.repoCwd,
        )
      ];
    if (direct) return direct;
    const prefix = `${createWorktreeTarget.hostId}::`;
    for (const [k, bucket] of Object.entries(snapshot.worktreesByRepo)) {
      if (!k.startsWith(prefix)) continue;
      if (sameWorkspacePath(bucket.repoRoot, createWorktreeTarget.repoCwd)) {
        return bucket;
      }
    }
    return undefined;
  }, [createWorktreeTarget, snapshot.worktreesByRepo]);
  const removeWorktreeSessionStats = useMemo(() => {
    if (!removeWorktreeTarget?.worktree.path) {
      return {
        idleCount: 0,
        acpIdleCount: 0,
        busyCount: 0,
        jumpTarget: undefined as SessionItem | undefined,
      };
    }
    const stats = computeRootWorkspaceSessionStats(
      snapshot.sessions,
      (s) =>
        s.hostId === removeWorktreeTarget.hostId &&
        Boolean(s.cwd) &&
        sameWorkspacePath(s.cwd, removeWorktreeTarget.worktree.path),
    );
    const acpIdleCount = stats.activeIdleSessions.filter(
      (s) => Boolean(s.engineLabel) || isAcpSessionId(s.id),
    ).length;
    return {
      idleCount: stats.activeIdleSessions.length,
      acpIdleCount,
      busyCount: stats.busySessions.length,
      jumpTarget: stats.busySessions[0],
    };
  }, [removeWorktreeTarget, snapshot.sessions]);
  const removeWorktreeHostOffline = useMemo(() => {
    if (!removeWorktreeTarget) return false;
    return (
      snapshot.hosts.find((h) => h.id === removeWorktreeTarget.hostId)
        ?.status === "offline"
    );
  }, [removeWorktreeTarget, snapshot.hosts]);
  const removeWorktreeDirtyCount = useMemo(() => {
    if (!removeWorktreeTarget) return undefined;
    const hostPrefix = `${removeWorktreeTarget.hostId}::`;
    for (const [key, bucket] of Object.entries(snapshot.worktreesByRepo)) {
      if (!key.startsWith(hostPrefix)) continue;
      const fresh = bucket.worktrees.find(
        (w) =>
          !w.isMain &&
          sameWorkspacePath(w.path, removeWorktreeTarget.worktree.path),
      );
      if (fresh?.dirtyCount !== undefined) {
        return fresh.dirtyCount;
      }
    }
    if (removeWorktreeTarget.worktree.dirtyCount !== undefined) {
      return removeWorktreeTarget.worktree.dirtyCount;
    }
    const key = workspaceGitKey(
      removeWorktreeTarget.hostId,
      removeWorktreeTarget.worktree.path,
    );
    return snapshot.gitStatusByCwd[key]?.dirtyCount;
  }, [
    removeWorktreeTarget,
    snapshot.worktreesByRepo,
    snapshot.gitStatusByCwd,
  ]);
  const handleProbeRemoveWorktreeStatus = useCallback(() => {
    if (!removeWorktreeTarget || removeWorktreeHostOffline) return;
    void bridge.listWorkspaceWorktrees(
      removeWorktreeTarget.hostId,
      removeWorktreeTarget.repoRoot || removeWorktreeTarget.worktree.path,
      { includeStatus: true, refresh: true },
    );
  }, [bridge, removeWorktreeTarget, removeWorktreeHostOffline]);
  const handleConfirmRemoveWorktree = useCallback(
    async (opts: {
      readonly force: boolean;
      readonly deleteBranch: boolean;
      readonly archiveSessions: boolean;
      readonly allowExternal?: boolean;
    }) => {
      if (!removeWorktreeTarget) {
        return { ok: false, error: "未指定目标 Worktree" };
      }
      const target = removeWorktreeTarget;
      const res = await bridge.removeWorkspaceWorktree(
        target.hostId,
        target.worktree.path,
        {
          ...(target.repoRoot ? { cwd: target.repoRoot } : {}),
          force: opts.force,
          deleteBranch: opts.deleteBranch,
          archiveSessions: opts.archiveSessions,
          allowExternal: opts.allowExternal ?? !target.worktree.isManaged,
        },
      );
      if (res.ok) {
        void bridge.listWorkspaceWorktrees(
          target.hostId,
          target.repoRoot || target.worktree.path,
          { includeStatus: true, refresh: true },
        );
        setRemoveWorktreeTarget(null);
        const label =
          res.branch?.trim() ||
          target.worktree.branch?.trim() ||
          extractDirBasename(target.worktree.path) ||
          target.worktree.path;
        const managed = target.worktree.isManaged !== false;
        const verb = managed ? "已清理 Worktree" : "已移除外部 Worktree";
        if (res.branchDeleteError) {
          setWorktreeNotice({
            id: ++worktreeNoticeSeqRef.current,
            tone: "warn",
            message: `${verb} ${label}，但本地分支保留：${res.branchDeleteError}`,
          });
        } else {
          setWorktreeNotice({
            id: ++worktreeNoticeSeqRef.current,
            tone: "info",
            message: `${verb} ${label}`,
          });
        }
      }
      return {
        ok: res.ok,
        ...(res.error ? { error: res.error } : {}),
        ...(res.code ? { code: res.code } : {}),
        ...(res.dirtyCount !== undefined ? { dirtyCount: res.dirtyCount } : {}),
      };
    },
    [bridge, removeWorktreeTarget],
  );
  const finishWorkspacePick = async (hostId: string, path?: string) => {
    const res = await bridge.createWorkspace(hostId, path);
    if (!res.ok) return;
    const targetProject =
      res.project?.trim() || extractDirBasename(res.cwd ?? path);
    if (targetProject) {
      createSession(hostId, targetProject);
    }
  };
  const pickProjectFolder = (hostId: string) => {
    const host = snapshot.hosts.find((h) => h.id === hostId);
    if (!host) return;
    if (!host.isLocal) {
      setRemoteDirHost(host);
      return;
    }
    void finishWorkspacePick(host.id);
  };
  const selectHost = (hostId: string) => {
    const hit = snapshot.sessions.find(
      (s) => s.hostId === hostId && !s.archived,
    );
    if (hit) {
      selectSession(hit.id);
      return;
    }
    const host = snapshot.hosts.find((h) => h.id === hostId);
    if (host?.projects[0]) createSession(host.id, host.projects[0]);
  };
  const compactContext = () => {
    if (activeSession && !activeSession.isDraft)
      void bridge.sendMessage(activeSession.id, "/compact", { mode: "send" });
  };

  const handleGoalHandoff = useCallback(
    async (req: GoalHandoffRequest) => {
      if (canvasModeRef.current !== "session") {
        pushCurrentNavStop();
      }
      selectPrimaryTab("sessions");
      await executeGoalScopedHandoff({
        req,
        bridge,
        onPreparedDraft: (handoffPrompt) => {
          setHandoffDraftOverride({
            text: handoffPrompt,
            nonce: ++handoffSeqRef.current,
          });
        },
        onFocusComposer: focusComposer,
        onSuccess: (message) => {
          setWorktreeNotice({
            id: ++worktreeNoticeSeqRef.current,
            tone: "info",
            message,
          });
        },
        onFailure: (message) => {
          setWorktreeNotice({
            id: ++worktreeNoticeSeqRef.current,
            tone: "warn",
            message,
          });
        },
      });
    },
    [bridge, focusComposer, pushCurrentNavStop, selectPrimaryTab],
  );

  const showThreadWorkDock =
    canvasMode === "session" &&
    Boolean(activeSessionLinkedWork) &&
    threadWorkDockOpen;

  useEffect(() => {
    if (canvasMode !== "session" || !activeSessionLinkedWork) {
      if (threadWorkDockOpen) setThreadWorkDockOpen(false);
    }
  }, [activeSessionLinkedWork, canvasMode, threadWorkDockOpen]);

  // Register thread Work right-dock at Layer 5 of KeyboardProvider's 9-layer Esc priority stack
  // so modals (Layer 2), QuickSummon (Layer 3), and chords (Layer 4) dismiss first without
  // simultaneously closing two layers on a single Esc.
  useRegisterNodePeek(showThreadWorkDock, closeThreadWorkDock);

  const threadLinkedWorkHostId = activeSession?.hostId ?? activeNodeId;
  const threadLinkedWorkHostState = threadLinkedWorkHostId
    ? snapshot.workByNode?.[threadLinkedWorkHostId]
    : undefined;
  const threadLinkedWorkId = activeSessionLinkedWork?.id;
  const threadLinkedWorkRevision = activeSessionLinkedWork?.revision;
  const threadLinkedWorkStreamRev = threadLinkedWorkHostState?.streamRevision;
  const prevThreadWorkSignalRef = useRef<{
    readonly workKey: string;
    readonly streamRev: number | undefined;
    readonly workRev: number | undefined;
  } | null>(null);
  useEffect(() => {
    if (canvasMode !== "session" || !threadLinkedWorkId) {
      prevThreadWorkSignalRef.current = null;
      return;
    }
    const workKey = `${threadLinkedWorkHostId ?? ""}:${threadLinkedWorkId}`;
    const prev = prevThreadWorkSignalRef.current;
    prevThreadWorkSignalRef.current = {
      workKey,
      streamRev: threadLinkedWorkStreamRev,
      workRev: threadLinkedWorkRevision,
    };
    if (!prev || prev.workKey !== workKey) return;
    const streamAdvanced =
      threadLinkedWorkStreamRev !== undefined &&
      threadLinkedWorkStreamRev !== prev.streamRev;
    const workRevAdvanced =
      threadLinkedWorkRevision !== undefined &&
      threadLinkedWorkRevision !== prev.workRev;
    if (!streamAdvanced && !workRevAdvanced) return;
    const touched = threadLinkedWorkHostState?.lastTouchedWorkIds;
    const touchesLinked =
      workRevAdvanced ||
      threadLinkedWorkHostState?.lastStreamResync === true ||
      !touched ||
      touched.length === 0 ||
      touched.includes(threadLinkedWorkId);
    if (touchesLinked) {
      setThreadWorkDockRefreshSeq((n) => n + 1);
    }
  }, [
    canvasMode,
    threadLinkedWorkHostId,
    threadLinkedWorkHostState?.lastStreamResync,
    threadLinkedWorkHostState?.lastTouchedWorkIds,
    threadLinkedWorkId,
    threadLinkedWorkRevision,
    threadLinkedWorkStreamRev,
  ]);
  const threadLinkedWorkCard = useMemo<WorkGlassBoxCardDto | null>(() => {
    if (!activeSessionLinkedWork) return null;
    const existing =
      threadLinkedWorkHostState?.cardsByWorkId?.[activeSessionLinkedWork.id];
    if (existing) return existing;
    return {
      cardId: `crd_thread_${activeSessionLinkedWork.id}`,
      workId: activeSessionLinkedWork.id,
      kind: activeSessionLinkedWork.status === "review" ? "review" : "decision",
      attentionLevel: "L1",
      createdAt: activeSessionLinkedWork.updatedAt,
      l1: {
        badge: WORK_STATUS_LABEL[activeSessionLinkedWork.status],
        title: activeSessionLinkedWork.title,
        deltaLine: activeSessionLinkedWork.summary || "",
        risk: "low",
        reversible: true,
        intentionalFriction: false,
        confidence: 1,
        actions: [],
      },
      l2: {
        rationale:
          activeSessionLinkedWork.livingSpec ||
          activeSessionLinkedWork.summary ||
          "",
        rejectedOptions: [],
        semanticDiffChunks: [],
        testProofs: [],
        seamfulBlindspots: [],
      },
      l3: {
        artifactRefs: [],
        runIds: [],
        eventSeqRange: [0, 0],
      },
    };
  }, [activeSessionLinkedWork, threadLinkedWorkHostState?.cardsByWorkId]);

  const threadLinkedWorkBoundSessions = useMemo(() => {
    if (!activeSessionLinkedWork || !threadLinkedWorkHostId) return [];
    const bindings = threadLinkedWorkHostState?.bridge?.sessionBindings ?? {};
    return snapshot.sessions.filter(
      (s) =>
        !s.archived &&
        s.hostId === threadLinkedWorkHostId &&
        (bindings[s.id] === activeSessionLinkedWork.id ||
          s.workId === activeSessionLinkedWork.id ||
          s.pendingWorkId === activeSessionLinkedWork.id),
    );
  }, [
    activeSessionLinkedWork,
    snapshot.sessions,
    threadLinkedWorkHostId,
    threadLinkedWorkHostState?.bridge?.sessionBindings,
  ]);

  const threadLinkedWorkHostSessions = useMemo(
    () =>
      threadLinkedWorkHostId
        ? snapshot.sessions.filter((s) => s.hostId === threadLinkedWorkHostId)
        : [],
    [snapshot.sessions, threadLinkedWorkHostId],
  );

  const handleRequestThreadWorkFriction = useCallback(
    (
      action: "approve" | "land_integration" | "compost" | "supersede" | "resolve_conflict",
      work: WorkRecordDto,
      card?: WorkGlassBoxCardDto | null,
      opts?: {
        readonly resolution?: WorkConflictResolution;
        readonly explicitChecklist?: readonly string[];
        readonly reason?: string;
        readonly hostId?: string;
        readonly toStatus?: WorkStatus;
        readonly commitInPlace?: boolean;
        readonly commitPaths?: readonly string[];
        readonly commitMessage?: string;
      },
    ) => {
      const targetHostId = opts?.hostId ?? threadLinkedWorkHostId;
      if (!targetHostId) return;
      const hostWorks = snapshot.workByNode?.[targetHostId]?.works ?? [work];
      setThreadFrictionError(null);
      setThreadFrictionRequest({
        hostId: targetHostId,
        payload: {
          action,
          work,
          ...(card ? { card } : {}),
          ...(opts?.toStatus ? { toStatus: opts.toStatus } : {}),
          ...(opts?.resolution ? { resolution: opts.resolution } : {}),
          ...(opts?.explicitChecklist
            ? { explicitChecklist: opts.explicitChecklist }
            : {}),
          ...(opts?.reason ? { reason: opts.reason } : {}),
          ...(typeof opts?.commitInPlace === "boolean"
            ? { commitInPlace: opts.commitInPlace }
            : {}),
          ...(opts?.commitPaths !== undefined
            ? { commitPaths: opts.commitPaths }
            : {}),
          ...(opts?.commitMessage ? { commitMessage: opts.commitMessage } : {}),
          candidateTargets: hostWorks.filter(
            (w) =>
              w.id !== work.id &&
              w.status !== "composted" &&
              w.status !== "superseded",
          ),
        },
      });
    },
    [snapshot.workByNode, threadLinkedWorkHostId],
  );

  const handleConfirmThreadWorkFriction = useCallback(
    async (result: WorkFrictionConfirmResult) => {
      if (!threadFrictionRequest || !bridge.performWorkAction) return;
      const { hostId, payload } = threadFrictionRequest;
      setThreadFrictionBusy(true);
      setThreadFrictionError(null);
      try {
        const res = await bridge.performWorkAction(hostId, {
          workId: payload.work.id,
          action: payload.action,
          ...(payload.toStatus ? { toStatus: payload.toStatus } : {}),
          ...(typeof payload.commitInPlace === "boolean"
            ? { commitInPlace: payload.commitInPlace }
            : {}),
          ...(payload.commitPaths !== undefined
            ? { commitPaths: payload.commitPaths }
            : {}),
          ...(payload.commitMessage ? { commitMessage: payload.commitMessage } : {}),
          checkedItems: result.checkedItems,
          frictionAck: {
            confirmed: true,
            checkedItems: result.checkedItems,
            ...(result.reason ? { reason: result.reason } : {}),
          },
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.cascade ? { cascade: true } : {}),
          ...(result.targetWorkId ? { targetWorkId: result.targetWorkId } : {}),
          ...(result.resolution ? { resolution: result.resolution } : {}),
        });
        if (!res.ok) {
          setThreadFrictionError(res.error ?? "执行确认操作失败");
          return;
        }
        setThreadFrictionRequest(null);
        await Promise.allSettled([
          bridge.loadWorkDigest?.(hostId),
          bridge.loadWorkBridge?.(hostId),
        ]);
        setThreadWorkDockRefreshSeq((n) => n + 1);
        setWorkExternalRefreshNonce((n) => n + 1);
      } finally {
        setThreadFrictionBusy(false);
      }
    },
    [bridge, threadFrictionRequest],
  );

  const handleThreadDockWorkAction = useCallback(
    async (req: WorkActionRequest): Promise<WorkActionResponse | boolean> => {
      if (!threadLinkedWorkHostId || !bridge.performWorkAction) return false;
      const res = await bridge.performWorkAction(threadLinkedWorkHostId, req);
      if (!res.ok) {
        if (
          res.code === "INTENTIONAL_FRICTION_REQUIRED" &&
          activeSessionLinkedWork &&
          (req.action === "approve" ||
            req.action === "land_integration" ||
            req.action === "compost" ||
            req.action === "supersede" ||
            req.action === "resolve_conflict")
        ) {
          handleRequestThreadWorkFriction(
            req.action,
            activeSessionLinkedWork,
            threadLinkedWorkCard,
            {
              ...(req.resolution ? { resolution: req.resolution } : {}),
              ...(req.toStatus ? { toStatus: req.toStatus } : {}),
              ...(res.requiredChecklist
                ? { explicitChecklist: res.requiredChecklist }
                : {}),
              ...(req.reason ? { reason: req.reason } : {}),
              ...(typeof req.commitInPlace === "boolean"
                ? { commitInPlace: req.commitInPlace }
                : {}),
              ...(req.commitPaths !== undefined
                ? { commitPaths: req.commitPaths }
                : {}),
              ...(req.commitMessage ? { commitMessage: req.commitMessage } : {}),
              hostId: threadLinkedWorkHostId,
            },
          );
        } else {
          setWorktreeNotice({
            id: ++worktreeNoticeSeqRef.current,
            tone: "warn",
            message: res.error ?? "执行操作失败，请稍后重试",
          });
        }
        return false;
      }
      await Promise.allSettled([
        bridge.loadWorkDigest?.(threadLinkedWorkHostId),
        bridge.loadWorkBridge?.(threadLinkedWorkHostId),
      ]);
      setThreadWorkDockRefreshSeq((n) => n + 1);
      setWorkExternalRefreshNonce((n) => n + 1);
      return res.result ?? true;
    },
    [
      activeSessionLinkedWork,
      bridge,
      handleRequestThreadWorkFriction,
      threadLinkedWorkCard,
      threadLinkedWorkHostId,
    ],
  );

  const inspectorVisible =
    diffOpen &&
    !showThreadWorkDock &&
    (canvasMode === "session"
      ? Boolean(activeInspectorCwd) || inspectorTab === "artifacts"
      : Boolean(activeInspectorCwd));
  const rightDockHasWork = Boolean(
    canvasMode === "session" && activeSessionLinkedWork && threadLinkedWorkCard,
  );
  const rightDockHasInspector =
    canvasMode === "session"
      ? Boolean(activeInspectorCwd) ||
        (activeSession?.artifacts?.length ?? 0) > 0 ||
        inspectorTab === "artifacts"
      : Boolean(activeInspectorCwd);
  const rightDockOpen =
    (rightDockHasWork && showThreadWorkDock) ||
    (rightDockHasInspector && inspectorVisible);
  const rightDockActiveMode: "work" | "inspector" =
    rightDockHasWork && showThreadWorkDock ? "work" : "inspector";
  const rightDockVisibleInspectorTabs = resolveVisibleInspectorTabs(
    isSessionCanvas ? (activeSession?.artifacts?.length ?? 0) : 0,
    inspectorTab,
    true,
    isSessionCanvas,
  );
  const effectiveSidecarNodeId =
    sidecarNodeIdOverride ||
    activeInspectorNodeId ||
    activeNodeId ||
    fallbackHost?.id ||
    "";
  const terminalTabShortcut =
    getCommandPrimaryBinding(
      kb.commands,
      TERMINAL_TOGGLE_COMMAND_ID,
      kb.isMac,
      "ctrl+`",
    ) ?? "";
  const sidecarTabShortcut =
    getCommandPrimaryBinding(
      kb.commands,
      SIDECAR_TOGGLE_COMMAND_ID,
      kb.isMac,
      "mod+shift+j",
    ) ?? "";
  const pendingDeleteUndoToast: GenericUndoToastItem | null =
    snapshot.lastPendingDelete &&
    dismissedUndoId !== snapshot.lastPendingDelete.undoId
      ? {
          id: snapshot.lastPendingDelete.undoId,
          label: `已删除对话「${snapshot.lastPendingDelete.title}」`,
          actionLabel: "撤销",
          testId: "delete-undo-toast",
          onUndo: () => handleUndoDelete(snapshot.lastPendingDelete?.undoId),
        }
      : null;
  const archiveUndoToast: GenericUndoToastItem | null =
    snapshot.lastUndoArchive &&
    dismissedUndoId !== snapshot.lastUndoArchive.undoId
      ? {
          id: snapshot.lastUndoArchive.undoId,
          label: `已归档「${snapshot.lastUndoArchive.title}」`,
          actionLabel: "撤销",
          testId: "archive-undo-toast",
          onUndo: () => handleUndoArchive(snapshot.lastUndoArchive?.sessionId),
        }
      : null;
  const activeUndoToast =
    customUndoToast ?? pendingDeleteUndoToast ?? archiveUndoToast;
  const handleDismissActiveUndoToast = useCallback(() => {
    if (customUndoToast) {
      captureUndoControllerRef.current?.dismiss(customUndoToast.id);
      setCustomUndoToast(null);
      return;
    }
    handleDismissUndo();
  }, [customUndoToast, handleDismissUndo]);

  const sidecarVisible =
    sidecarOpen && (!sharedBottomDock || bottomDockActiveTab === "sidecar");
  const sidecarPaneElement = (
    <SidecarAskPane
      open={sidecarOpen}
      visible={sidecarVisible}
      nodeId={effectiveSidecarNodeId}
      bridge={bridge}
      dockPosition="bottom"
      userHeightPx={sidecarHeightPx}
      onChangeUserHeightPx={setSidecarHeightPx}
      viewportHint={effectiveViewportHint}
      includeViewport={includeViewport}
      onToggleIncludeViewport={toggleIncludeViewport}
      pendingAsk={pendingSidecarAsk}
      onPendingAskConsumed={(id) =>
        setPendingSidecarAsk((cur) => (cur?.id === id ? null : cur))
      }
      onClose={onCloseSidecar}
      onOpenModelSettings={() => openSettings("models")}
      onPromoted={(_result, nodeId) => {
        if (nodeId) {
          void bridge.loadWorkDigest?.(nodeId);
          void bridge.loadWorkBridge?.(nodeId);
        }
      }}
      onOpenWorkItem={(workId, nodeId) =>
        handleSelectWorkId(workId as WorkId, nodeId)
      }
    />
  );

  return (
    <div className="metis-shell">
      <TopBar
        snapshot={snapshot}
        activeSession={activeSession}
        activeNodeId={activeNodeId}
        canvasMode={canvasMode}
        activeWorkTitle={activeWorkTitle}
        selectedWorkId={selectedWorkId}
        selectedWorkHostId={selectedWorkHostId}
        hostScope={hostScope}
        focusedProject={
          canvasMode === "work_ledger"
            ? graphViewport.projectFilter || null
            : null
        }
        sidebarOpen={sidebarOpen}
        inspectorFull={inspectorFull}
        diffPanelOpen={diffOpen}
        terminalOpen={terminalOpen}
        quickSummonOpen={quickSummonOpen}
        codeWorkspaceEnabled={true}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        onToggleDiffPanel={toggleDiff}
        onToggleTerminal={() => setTerminalOpen((v) => !v)}
        onOpenQuickSummon={() => openQuickSummon({ toggle: true })}
        onOpenCommandPalette={() => {
          setSettingsOpen(false);
          kb.setShortcutSheetOpen(false);
          setCmdOpen(true);
        }}
        onSelectAttentionSession={selectAttentionSession}
        onSelectAttentionWork={(workId, hostId) =>
          handleSelectWorkId(workId, hostId)
        }
        onSelectWorkLedger={openWorkLedger}
        onChangeHostScope={(scope) => setHostScope(scope)}
        onSelectProject={(project, hostId) =>
          handleFocusProjectInGraph(project, { hostId })
        }
        onSelectWorkId={(workId, hostId) => handleSelectWorkId(workId, hostId)}
        onSelectSession={selectSession}
        onCreateSession={createSession}
        onCreateWorkSession={(work, cwd, hostId) =>
          void handleCreateWorkSession(work, cwd, hostId)
        }
        onQuickNewWork={() => openQuickSummon({ mode: "capture" })}
        onPickProjectFolder={pickProjectFolder}
        onOpenSettings={(tab = "models") => openSettings(tab)}
        onRenameSession={(id, title) => void bridge.renameSession(id, title)}
        onDetachDraftWork={(sessionId) => {
          bridge.setDraftPendingWorkId?.(sessionId, null);
        }}
      />
      <div
        className={`workspace-body ${sidebarOpen ? "" : "sidebar-collapsed"}`}
      >
        {sidebarOpen && (
          <Sidebar
            snapshot={snapshot}
            canvasMode={canvasMode}
            primaryTab={primaryTab}
            selectedWorkId={selectedWorkId}
            selectedWorkHostId={selectedWorkHostId}
            hostScope={hostScope}
            onChangeHostScope={(scope) => setHostScope(scope)}
            decisionQueueCount={decisionQueue.totalCount}
            onSelectTab={handleSelectSidebarTab}
            onSelectWorkLedger={openWorkLedger}
            onQuickNewWork={() => openQuickSummon({ mode: "capture" })}
            onQuickDispatch={() => openQuickSummon({ mode: "dispatch" })}
            onSelectWorkId={handleSelectWorkId}
            onFocusWorkspaceInGraph={(projectKey) =>
              handleFocusProjectInGraph(projectKey, { toggle: true })
            }
            focusedGraphProject={
              canvasMode === "work_ledger"
                ? graphViewport.projectFilter || null
                : null
            }
            onFocusLiveActivityInGraph={handleFocusLiveActivityInGraph}
            onCreateWorkSession={(work, cwd, hostId, explicitRoleId) =>
              void handleCreateWorkSession(work, cwd, hostId, explicitRoleId)
            }
            onSelectSession={selectSession}
            onDeleteSession={(id) => void handleDeleteSession(id)}
            onCreateSession={createSession}
            onCreateSessionInWorktree={handleCreateSessionInWorktree}
            onOpenCreateWorktree={setCreateWorktreeTarget}
            onRequestRemoveWorktree={setRemoveWorktreeTarget}
            onOpenWorkspaceFiles={handleOpenWorkspaceFiles}
            onOpenWorkspaceDiff={handleOpenWorkspaceDiff}
            onPickProjectFolder={pickProjectFolder}
            onFocusComposer={focusComposer}
            onOpenSettings={(tab = "models") => openSettings(tab)}
            cursorSessionId={kb.sidebarCursorId}
            onCursorChange={kb.setSidebarCursorId}
          />
        )}
        <div className="workbench-stage">
          <div className="workbench-upper">
            <div
              className="workbench-canvas-column"
              data-testid="workbench-canvas-column"
            >
              {(canvasMode === "work_ledger" || canvasMode === "work_item") && (
                <WorkLedgerView
                  snapshot={snapshot}
                  selectedWorkId={
                    canvasMode === "work_item" ? selectedWorkId : null
                  }
                  selectedWorkHostId={
                    canvasMode === "work_item" ? selectedWorkHostId : null
                  }
                  hostScope={hostScope}
                  onChangeHostScope={(scope) => setHostScope(scope)}
                  ledgerTab={ledgerTab}
                  onChangeLedgerTab={setLedgerTab}
                  graphViewport={graphViewport}
                  onChangeGraphViewport={setGraphViewport}
                  graphHighlightLabel={graphHighlightLabel}
                  onClearGraphHighlight={() => setGraphHighlightLabel(null)}
                  quickCaptureFocusNonce={quickCaptureFocusNonce}
                  externalRefreshNonce={workExternalRefreshNonce}
                  focusedWorkArtifact={focusedWorkArtifact}
                  onSelectWorkId={handleSelectWorkId}
                  onBackFromWork={handleBackToOverview}
                  onFocusProjectInGraph={(projectKey) =>
                    handleFocusProjectInGraph(projectKey)
                  }
                  onSelectSession={selectSession}
                  onCreateWorkSession={handleCreateWorkSession}
                  onOpenSubagent={selectSession}
                  onOpenWorkInspector={handleOpenWorkInspector}
                  onAskMetis={handleAskMetisFromWork}
                  onOpenFile={handleOpenReferencedFile}
                  onAnswerPendingQuestion={(id, answer, target) =>
                    bridge.respondQuestion(id, answer, target)
                  }
                  onResolvePermission={(id, decision, note, target) =>
                    bridge.respondApproval(id, decision, note, target)
                  }
                  onRespondElicitation={(id, reply, target) =>
                    bridge.respondElicitation?.(id, reply, target)
                  }
                  onReconnectHost={(hostId) => void bridge.reconnectHost(hostId)}
                />
              )}
              {canvasMode === "session" && (
                <ConversationPane
                  snapshot={snapshot}
                  session={activeSession}
                  activeWorkspace={activeWorkspace}
                  sidebarOpen={sidebarOpen}
                  onRenameSession={(id, title) =>
                    void bridge.renameSession(id, title)
                  }
                  onSelectSession={selectSession}
                  onArchiveToggle={(id) => void bridge.toggleArchiveSession(id)}
                  onRestoreSession={handleRestoreSession}
                  onContinueInMainRepo={handleContinueInMainRepo}
                  onDeleteSession={
                    bridge.deleteSession ? handleDeleteSession : undefined
                  }
                  onCreateSession={createSession}
                  onPickProjectFolder={pickProjectFolder}
                  onCompactContext={compactContext}
                  onSendPrompt={(id, text, mode) =>
                    void bridge.sendPrompt(id, text, mode)
                  }
                  onStopRun={(id) => void bridge.stopSession(id)}
                  onRemoveQueued={(sid, itemId) =>
                    void bridge.removeQueuedMessage(sid, itemId)
                  }
                  onResolveApproval={(id, d, n) =>
                    bridge.resolveApproval(id, d, n)
                  }
                  onAnswerQuestion={(id, a) => bridge.answerQuestion(id, a)}
                  onReconnectHost={(hostId) => void bridge.reconnectHost(hostId)}
                  onOpenDiffFile={openDiffFile}
                  onOpenDiff={openSessionDiff}
                  onOpenArtifacts={openSessionArtifacts}
                  onOpenFile={handleOpenReferencedFile}
                  onOpenFiles={openSessionFiles}
                  onBrowseDirectory={handleBrowseDirectory}
                  onOpenTerminal={openTerminal}
                  onOpenSettings={openSettings}
                  diffPanelOpen={diffOpen && inspectorTab === "diff"}
                  artifactsPanelOpen={diffOpen && inspectorTab === "artifacts"}
                  workspaceHighlightNonce={workspaceHighlightNonce}
                  diffComments={comments}
                  diffCommentsCount={comments.length}
                  onClearDiffComments={clearComments}
                  onRemoveDiffComment={removeComment}
                  focusedMessageTarget={focusedMessageTarget}
                  onJumpToAttachment={handleJumpToAttachment}
                  draftOverride={handoffDraftOverride}
                  onDraftConsumed={() => setHandoffDraftOverride(null)}
                  incomingAttachment={incomingAttachment}
                  onIncomingAttachmentConsumed={handleIncomingAttachmentConsumed}
                  composerTextareaRef={composerRef}
                  onFocusComposer={() => kb.focusRegion("composer")}
                  onOpenModelSettings={(provider) =>
                    openSettings("models", provider)
                  }
                  isRegionActive={kb.activeRegion === "stream"}
                  workDockOpen={showThreadWorkDock}
                  onOpenWorkDock={openThreadWorkDock}
                  onToggleWorkDock={toggleThreadWorkDock}
                  onWorkActionCompleted={() => {
                    setThreadWorkDockRefreshSeq((n) => n + 1);
                    setWorkExternalRefreshNonce((n) => n + 1);
                  }}
                  onRequestWorkFriction={handleRequestThreadWorkFriction}
                  onOpenBridge={handleBackToOverview}
                  onOpenWorkHome={handleBackToWorkHome}
                  onSelectWork={(wid) =>
                    handleSelectWorkId(wid, activeSession?.hostId)
                  }
                  onFocusProjectInGraph={(projectKey) =>
                    handleFocusProjectInGraph(projectKey)
                  }
                  onGoalHandoff={handleGoalHandoff}
                  onHandoffWorkDispatch={(work, cwd, opts) =>
                    handleHandoffWorkDispatch(
                      work,
                      cwd,
                      opts,
                      activeSession?.hostId,
                    )
                  }
                />
              )}
            </div>
            <WorkbenchRightDock
              open={rightDockOpen}
              hasWork={rightDockHasWork}
              workStatus={activeSessionLinkedWork?.status}
              activeMode={rightDockActiveMode}
              onChangeMode={(mode) => {
                if (mode === "work") {
                  openThreadWorkDock();
                } else {
                  switchThreadDockToInspector();
                }
              }}
              inspectorTab={inspectorTab}
              onChangeInspectorTab={setInspectorTab}
              visibleInspectorTabs={rightDockVisibleInspectorTabs}
              hasInspector={rightDockHasInspector}
              commentCount={comments.length}
              artifactCount={
                isSessionCanvas ? (activeSession?.artifacts?.length ?? 0) : 0
              }
              hasUnreadArtifacts={
                isSessionCanvas
                  ? Boolean(activeSession?.hasUnreadArtifacts)
                  : false
              }
              fullWidth={inspectorFull}
              onToggleFullWidth={() => setInspectorFull((v) => !v)}
              onExpandWork={
                activeSessionLinkedWork
                  ? () =>
                      handleSelectWorkId(
                        activeSessionLinkedWork.id,
                        threadLinkedWorkHostId,
                      )
                  : undefined
              }
              onClose={() => {
                closeThreadWorkDock();
                setDiffOpen(false);
                setInspectorFull(false);
                setInspectorOverride(null);
              }}
              keepInspectorMounted={inspectorMounted || diffOpen}
              workContent={
                rightDockHasWork &&
                activeSessionLinkedWork &&
                threadLinkedWorkCard ? (
                  <WorkStageDrawer
                    nodeId={threadLinkedWorkHostId}
                    work={activeSessionLinkedWork}
                    card={threadLinkedWorkCard}
                    allWorks={
                      threadLinkedWorkHostState?.works ?? [
                        activeSessionLinkedWork,
                      ]
                    }
                    edges={threadLinkedWorkHostState?.graph?.edges}
                    hostWorkspaces={
                      snapshot.hosts.find((h) => h.id === threadLinkedWorkHostId)
                        ?.workspaceEntries ?? []
                    }
                    activeSession={activeSession}
                    boundSessions={threadLinkedWorkBoundSessions}
                    allSessions={threadLinkedWorkHostSessions}
                    effectiveCwd={activeInspectorCwd}
                    inThread={true}
                    embeddedInRightDock={true}
                    refreshSeq={threadWorkDockRefreshSeq}
                    onClose={closeThreadWorkDock}
                    onOpenHome={(wid) =>
                      handleSelectWorkId(wid, threadLinkedWorkHostId)
                    }
                    onSelectWork={(wid) =>
                      handleSelectWorkId(wid, threadLinkedWorkHostId)
                    }
                    onSelectSession={(sid, hid) =>
                      selectSession(sid, hid || threadLinkedWorkHostId)
                    }
                    onOpenWorkInspector={() => switchThreadDockToInspector()}
                    onQuickAction={handleThreadDockWorkAction}
                    onUpdateWork={async (patch) => {
                      if (!bridge.updateWork || !threadLinkedWorkHostId) return;
                      await bridge.updateWork(threadLinkedWorkHostId, patch);
                      await bridge.loadWorkDigest?.(threadLinkedWorkHostId);
                      setThreadWorkDockRefreshSeq((n) => n + 1);
                    }}
                    onRequestFriction={(action, work, card, opts) => {
                      handleRequestThreadWorkFriction(action, work, card, {
                        ...opts,
                        hostId: threadLinkedWorkHostId,
                      });
                    }}
                    onMountWorkspace={async (workId, op, opts) => {
                      if (!bridge.mountWorkWorkspace || !threadLinkedWorkHostId) {
                        return;
                      }
                      const hostWsEntries =
                        snapshot.hosts.find((h) => h.id === threadLinkedWorkHostId)
                          ?.workspaceEntries ?? [];
                      const cleanPath = opts?.rootPath?.trim() ?? "";
                      const matchedWs =
                        op === "mount" && cleanPath
                          ? hostWsEntries.find((ws) =>
                              sameWorkspacePath(ws.cwd, cleanPath),
                            )
                          : undefined;
                      const res = await bridge.mountWorkWorkspace(
                        threadLinkedWorkHostId,
                        {
                          workId,
                          op,
                          ...(opts?.driver ? { driver: opts.driver } : {}),
                          ...(cleanPath ? { rootPath: cleanPath } : {}),
                          ...(op === "mount" && matchedWs?.project
                            ? { projectKey: matchedWs.project }
                            : {}),
                        },
                      );
                      if (!res.ok) {
                        emitInfoToast(
                          res.error ??
                            (op === "unmount"
                              ? "取消目录关联失败"
                              : "关联工作目录失败"),
                        );
                        return;
                      }
                      if (op === "mount") {
                        const mountedRootPath =
                          res.result?.mount?.rootPath?.trim() || cleanPath;
                        const alreadyRegistered =
                          Boolean(matchedWs) ||
                          (mountedRootPath
                            ? hostWsEntries.some((ws) =>
                                sameWorkspacePath(ws.cwd, mountedRootPath),
                              )
                            : true);
                        if (
                          !alreadyRegistered &&
                          mountedRootPath &&
                          typeof bridge.createWorkspace === "function"
                        ) {
                          await bridge
                            .createWorkspace(
                              threadLinkedWorkHostId,
                              mountedRootPath,
                            )
                            .catch(() => null);
                        }
                      }
                      await Promise.allSettled([
                        bridge.loadWorkDigest?.(threadLinkedWorkHostId),
                        bridge.loadWorkBridge?.(threadLinkedWorkHostId),
                      ]);
                      setThreadWorkDockRefreshSeq((n) => n + 1);
                    }}
                    onInheritHeritage={async (sourceWorkId, targetWorkId) => {
                      if (!bridge.performWorkAction || !threadLinkedWorkHostId) {
                        return;
                      }
                      if (targetWorkId === "__new__" && bridge.createWork) {
                        const created = await bridge.createWork(
                          threadLinkedWorkHostId,
                          {
                            title: `延续：${activeSessionLinkedWork.title}`,
                            projectKey: activeSessionLinkedWork.projectKey,
                            skipDedup: true,
                          },
                        );
                        if (created.ok && created.result?.work) {
                          await bridge.performWorkAction(
                            threadLinkedWorkHostId,
                            {
                              workId: created.result.work.id,
                              action: "inherit",
                              sourceWorkId,
                            },
                          );
                          handleSelectWorkId(
                            created.result.work.id,
                            threadLinkedWorkHostId,
                          );
                        }
                      } else if (targetWorkId !== "__new__") {
                        await bridge.performWorkAction(threadLinkedWorkHostId, {
                          workId: targetWorkId,
                          action: "inherit",
                          sourceWorkId,
                        });
                      }
                      await bridge.loadWorkDigest?.(threadLinkedWorkHostId);
                    }}
                    onOpenAsk={(work, quote) =>
                      handleAskMetisFromWork({
                        work,
                        quote,
                        hostId: threadLinkedWorkHostId,
                      })
                    }
                    onOpenFile={handleOpenReferencedFile}
                    externalFocusedArtifact={
                      focusedWorkArtifact &&
                      focusedWorkArtifact.workId === activeSessionLinkedWork.id
                        ? {
                            artifactId: focusedWorkArtifact.artifactId,
                            nonce: focusedWorkArtifact.nonce,
                          }
                        : null
                    }
                  />
                ) : null
              }
              inspectorContent={
                inspectorMounted || diffOpen ? (
                  <InspectorPane
                    visible={inspectorVisible}
                    embeddedInRightDock={true}
                    hidePrimaryTabs={!rightDockHasWork}
                    nodeId={activeInspectorNodeId}
                    workspaceId={activeInspectorWorkspaceId}
                    sessionId={activeInspectorSessionId}
                    cwd={activeInspectorCwd}
                    additionalDirectories={
                      isSessionCanvas
                        ? activeSession?.additionalDirectories
                        : undefined
                    }
                    isLocalHost={activeInspectorIsLocalHost}
                    isDraftSession={
                      isSessionCanvas ? Boolean(activeSession?.isDraft) : false
                    }
                    hostName={activeInspectorHostName}
                    activeTab={inspectorTab}
                    onChangeTab={setInspectorTab}
                    diffRevision={activeInspectorDiffRevision}
                    gitStatusFingerprint={activeInspectorGitStatusFingerprint}
                    focusedDiffTarget={focusedDiffTarget}
                    focusedFileTarget={focusedFileTarget}
                    focusedArtifactTarget={
                      isSessionCanvas ? focusedArtifactTarget : null
                    }
                    artifacts={
                      isSessionCanvas ? activeSession?.artifacts : undefined
                    }
                    hasUnreadArtifacts={
                      isSessionCanvas
                        ? Boolean(activeSession?.hasUnreadArtifacts)
                        : false
                    }
                    hostOffline={
                      !activeInspectorHostOnline && Boolean(activeInspectorNodeId)
                    }
                    onMarkArtifactsRead={handleMarkArtifactsRead}
                    onReturnFocusToCanvas={() => kb.focusRegion("stream")}
                    availableTurns={isSessionCanvas ? availableTurns : undefined}
                    inlineComments={comments}
                    onAddComment={addComment}
                    onRemoveComment={removeComment}
                    onSendComments={sendComments}
                    onCreateSessionWithComments={(_list, formattedMarkdown) => {
                      const targetHost = activeInspectorNodeId || activeNodeId;
                      const targetProj =
                        activeInspectorWorkspaceId || activeWorkspaceId;
                      if (!targetHost || !targetProj) return;
                      createSession(targetHost, targetProj);
                      addComposerAttachment({
                        id: `review-cmt-${Date.now()}`,
                        kind: "paste",
                        label: "代码审阅意见",
                        content: formattedMarkdown,
                      });
                    }}
                    fullWidth={inspectorFull}
                    onToggleFullWidth={() => setInspectorFull((v) => !v)}
                    onAddAttachment={addComposerAttachment}
                    onOpenFile={handleOpenReferencedFile}
                    codeWorkspaceEnabled={true}
                    onFileSelfEdited={(event) => {
                      if (event.nodeId && event.cwd) {
                        void bridge.refreshWorkspaceGit(event.nodeId, event.cwd, {
                          mode: "head",
                          ...(isSessionCanvas &&
                          activeSession &&
                          !activeSession.isDraft
                            ? { sessionId: activeSession.id }
                            : {}),
                        });
                      }
                      const fileName = pathBaseName(event.path) || event.path;
                      setWorktreeNotice({
                        id: ++worktreeNoticeSeqRef.current,
                        tone: "info",
                        message: isSessionCanvas
                          ? `已保存 ${fileName} 并同步给当前对话`
                          : `已保存 ${fileName}`,
                        testId: "file-self-edit-toast",
                      });
                    }}
                    onClose={() => {
                      setDiffOpen(false);
                      setInspectorFull(false);
                      setInspectorOverride(null);
                    }}
                  />
                ) : null
              }
            />
            {attentionBanner &&
              nextOtherPending &&
              canvasMode === "session" && (
                <div
                  className={`attention-next-toast${attentionBanner.leaving ? " leaving" : ""}`}
                  role="status"
                  aria-live="polite"
                  data-testid="attention-next-toast"
                >
                  <span
                    className={`attention-next-dot ${
                      nextOtherPending.riskLevel === "destructive"
                        ? "destructive"
                        : nextOtherPending.kind === "question"
                          ? "question"
                          : "approval"
                    }`}
                    aria-hidden="true"
                  />
                  <span className="attention-next-copy">
                    <span className="attention-next-count tnum">
                      还有 {nextOtherPending.remainingCount} 个会话待处理
                    </span>
                    <span className="attention-next-sep" aria-hidden="true">
                      ·
                    </span>
                    <span
                      className="attention-next-target"
                      title={`${nextOtherPending.hostName} / ${nextOtherPending.title}`}
                    >
                      下一个：{nextOtherPending.hostName} /{" "}
                      {nextOtherPending.title}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="attention-next-go"
                    onClick={() => {
                      setAttentionBanner(null);
                      selectAttentionSession(nextOtherPending.sessionId);
                    }}
                    data-testid="attention-next-go"
                  >
                    <span>立即前往</span>
                    <kbd className="kbd mono">{attentionShortcut}</kbd>
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm attention-next-close"
                    onClick={() => setAttentionBanner(null)}
                    aria-label="关闭待处理提醒"
                    title="关闭"
                    data-testid="attention-next-close"
                  >
                    <X size={12} />
                  </button>
                </div>
              )}
            {workspaceToast &&
              !attentionBanner &&
              canvasMode === "session" && (
                <div
                  className={`workspace-switch-toast${workspaceToast.leaving ? " leaving" : ""}`}
                  role="status"
                  aria-live="polite"
                  data-testid="workspace-switch-toast"
                >
                  <Folder size={12} className="workspace-switch-toast-icon" />
                  <span className="workspace-switch-toast-text">
                    已切换到工作区{" "}
                    <strong className="mono">{workspaceToast.project}</strong>
                  </span>
                </div>
              )}
          </div>
          <div
            className={`workbench-bottom-dock-slot${sharedBottomDock ? " is-tabbed" : ""}`}
            data-testid="workbench-bottom-dock"
            data-shared-tabs={sharedBottomDock ? "true" : "false"}
          >
            {sharedBottomDock && (
              <div
                className="bottom-dock-switcher"
                role="tablist"
                aria-label="底部面板切换"
                data-testid="bottom-dock-switcher"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={bottomDockActiveTab === "terminal"}
                  className={`bottom-dock-tab${bottomDockActiveTab === "terminal" ? " is-active" : ""}`}
                  data-testid="bottom-dock-tab-terminal"
                  onClick={() => {
                    setBottomDockActiveTab("terminal");
                    requestAnimationFrame(() => kb.focusRegion("terminal"));
                  }}
                >
                  <span>终端</span>
                  {terminalTabShortcut && (
                    <kbd className="qs-kbd mono">{terminalTabShortcut}</kbd>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={bottomDockActiveTab === "sidecar"}
                  className={`bottom-dock-tab${bottomDockActiveTab === "sidecar" ? " is-active" : ""}`}
                  data-testid="bottom-dock-tab-sidecar"
                  onClick={() => {
                    setBottomDockActiveTab("sidecar");
                    requestAnimationFrame(() => kb.focusRegion("sidecar-ask"));
                  }}
                >
                  <span>便签问答</span>
                  {sidecarTabShortcut && (
                    <kbd className="qs-kbd mono">{sidecarTabShortcut}</kbd>
                  )}
                </button>
              </div>
            )}
            {(terminalMounted || terminalOpen) && (
              <TerminalDock
                key={activeNodeId || "local"}
                nodeId={activeNodeId}
                hostName={activeHostName}
                sessionId={terminalSessionId}
                draftRequiresMessage={Boolean(!terminalSessionId)}
                isLiveMode={snapshot.isLiveMode}
                cwd={activeCwd}
                theme={theme}
                visible={
                  terminalOpen &&
                  (!sharedBottomDock || bottomDockActiveTab === "terminal")
                }
                onClose={() => setTerminalOpen(false)}
              />
            )}
            {(sidecarMounted || sidecarOpen) && (
              <div
                className={`bottom-dock-sidecar-wrap${!sidecarVisible ? " is-hidden" : ""}`}
                data-testid="stage-sidecar-slot"
              >
                {sidecarPaneElement}
              </div>
            )}
          </div>
        </div>
      </div>
      <div data-testid="global-statusbar" style={{ flexShrink: 0 }}>
        <GlobalStatusBar
          hosts={visibleHosts}
          activeHost={activeHost}
          activeSession={activeSession}
          sessions={snapshot.sessions}
          inspectorFull={inspectorFull}
          mcpServers={
            activeNodeId ? snapshot.mcpServersByNode[activeNodeId] : undefined
          }
          quotaByNodeSource={snapshot.quotaByNodeSource}
          zoomFactor={snapshot.zoomFactor}
          theme={theme}
          themePreference={snapshot.themePreference}
          pendingChord={kb.pendingChord}
          escStopHint={kb.escStopHint}
          onSelectHost={selectHost}
          onReconnectHost={(hostId) => void bridge.reconnectHost(hostId)}
          onResyncHost={(hostId) => void bridge.resyncHost(hostId)}
          onOpenSettings={() => openSettings("hosts")}
          onResetZoom={() => void bridge.setZoomFactor(1)}
          onToggleTheme={toggleTheme}
          onSelectThemePreference={applyThemePref}
          onOpenShortcuts={openShortcuts}
          onRefreshQuota={(nodeId, sourceKey, mode) =>
            void bridge.refreshQuota(nodeId, sourceKey, mode)
          }
        />
      </div>
      <CommandPalette
        open={cmdOpen}
        snapshot={snapshot}
        theme={theme}
        diffPanelOpen={diffOpen}
        terminalOpen={terminalOpen}
        onClose={() => setCmdOpen(false)}
        onSelectSession={selectSession}
        onSelectWorkId={(workId, hostId) => handleSelectWorkId(workId, hostId)}
        onSelectProject={(projectKey, hostId) =>
          handleFocusProjectInGraph(projectKey, { hostId })
        }
        onSelectWorkspace={handleSelectWorkspace}
        onCreateSession={createSession}
        onToggleDiffPanel={toggleDiff}
        onToggleTerminal={() => setTerminalOpen((v) => !v)}
        onOpenSettings={() => openSettings("models")}
        onToggleTheme={toggleTheme}
        onOpenShortcuts={openShortcuts}
      />
      {settingsOpen && (
        <SettingsModal
          snapshot={snapshot}
          theme={theme}
          onChangeTheme={setTheme}
          atmosphere={atmosphere}
          onChangeAtmosphere={onChangeAtmosphere}
          fontPreset={fontPreset}
          onChangeFontPreset={onChangeFontPreset}
          onReconnectHost={(hostId) => void bridge.reconnectHost(hostId)}
          onClose={() => {
            setSettingsOpen(false);
            setSettingsTarget((prev) => ({ ...prev, focusEngineId: null }));
          }}
          initialTab={settingsTarget.tab}
          initialProvider={settingsTarget.provider}
          initialNodeId={settingsTarget.nodeId ?? (activeNodeId || undefined)}
          initialFocusEngineId={settingsTarget.focusEngineId}
          onFocusEngineHandled={() =>
            setSettingsTarget((prev) =>
              prev.focusEngineId ? { ...prev, focusEngineId: null } : prev,
            )
          }
        />
      )}
      {remoteDirHost && (
        <RemoteDirModal
          nodeId={remoteDirHost.id}
          hostName={remoteDirHost.name}
          onSelectPath={(path) => finishWorkspacePick(remoteDirHost.id, path)}
          onClose={() => setRemoteDirHost(null)}
        />
      )}
      {createWorktreeTarget && (
        <WorktreeCreateModal
          open={true}
          hostId={createWorktreeTarget.hostId}
          hostName={createWorktreeTarget.hostName}
          isLocalHost={createWorktreeTarget.isLocalHost}
          repoName={createWorktreeTarget.repoName}
          repoCwd={createWorktreeTarget.repoCwd}
          gitStatus={createWorktreeGitStatus}
          worktreesResult={createWorktreeListResult}
          bridge={bridge}
          defaultOpenSession={true}
          onClose={() => setCreateWorktreeTarget(null)}
          onCreated={(result) => {
            const target = createWorktreeTarget;
            setCreateWorktreeTarget(null);
            void bridge.listWorkspaceWorktrees(
              target.hostId,
              result.repoRoot || target.repoCwd,
              { includeStatus: true, refresh: true },
            );
            if (result.openSession) {
              handleCreateSessionInWorktree(target.hostId, target.repoName, {
                mode: "existing-worktree",
                worktreePath: result.worktreePath,
                ...(result.branch ? { worktreeBranch: result.branch } : {}),
                isManagedWorktree: true,
              });
            }
          }}
        />
      )}
      {removeWorktreeTarget && (
        <WorktreeRemoveConfirmModal
          hostId={removeWorktreeTarget.hostId}
          hostName={removeWorktreeTarget.hostName}
          worktreePath={removeWorktreeTarget.worktree.path}
          repoRoot={removeWorktreeTarget.repoRoot || undefined}
          branch={
            removeWorktreeTarget.worktree.detached
              ? undefined
              : removeWorktreeTarget.worktree.branch?.trim() || undefined
          }
          isManaged={removeWorktreeTarget.worktree.isManaged}
          pathExists={removeWorktreeTarget.worktree.pathExists}
          dirtyCount={removeWorktreeDirtyCount}
          activeIdleSessionCount={removeWorktreeSessionStats.idleCount}
          activeIdleAcpSessionCount={removeWorktreeSessionStats.acpIdleCount}
          activeBusySessionCount={removeWorktreeSessionStats.busyCount}
          onProbeStatus={
            removeWorktreeHostOffline
              ? undefined
              : handleProbeRemoveWorktreeStatus
          }
          onConfirm={handleConfirmRemoveWorktree}
          onClose={() => setRemoveWorktreeTarget(null)}
          onJumpToBusySession={
            removeWorktreeSessionStats.jumpTarget
              ? () => {
                  const target = removeWorktreeSessionStats.jumpTarget;
                  if (target) selectSession(target.id);
                }
              : undefined
          }
        />
      )}
      {threadFrictionRequest && (
        <WorkFrictionConfirm
          key={`${threadFrictionRequest.hostId}:${threadFrictionRequest.payload.work.id}:${threadFrictionRequest.payload.action}:${threadFrictionRequest.payload.resolution ?? ""}`}
          request={threadFrictionRequest.payload}
          busy={threadFrictionBusy}
          error={threadFrictionError}
          onCancel={() => {
            if (!threadFrictionBusy) setThreadFrictionRequest(null);
          }}
          onConfirm={(res) => void handleConfirmThreadWorkFriction(res)}
        />
      )}
      {worktreeNotice &&
        typeof document !== "undefined" &&
        document.body &&
        createPortal(
          <div
            className="wt-notice-toast"
            role="status"
            aria-live="polite"
            data-testid={worktreeNotice.testId ?? "worktree-remove-notice"}
          >
            {worktreeNotice.tone === "warn" ? (
              <AlertTriangle
                size={13}
                className="wt-notice-toast-icon"
                aria-hidden="true"
              />
            ) : (
              <Check
                size={13}
                className="wt-notice-toast-icon"
                style={{ color: "var(--metis-status-online)" }}
                aria-hidden="true"
              />
            )}
            <span
              className="wt-notice-toast-text"
              title={worktreeNotice.message}
            >
              {worktreeNotice.message}
            </span>
            {worktreeNotice.actionLabel && worktreeNotice.onAction && (
              <button
                type="button"
                className="wt-notice-toast-action"
                onClick={() => {
                  const fn = worktreeNotice.onAction;
                  setWorktreeNotice(null);
                  fn?.();
                }}
                data-testid="work-notice-jump-action"
              >
                {worktreeNotice.actionLabel}
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn-sm wt-notice-toast-close"
              onClick={() => setWorktreeNotice(null)}
              aria-label="关闭提示"
              title="关闭提示"
            >
              <X size={12} />
            </button>
          </div>,
          document.body,
        )}
      {activeUndoToast && (
        <UndoToast
          toast={activeUndoToast}
          onDismiss={handleDismissActiveUndoToast}
          durationMs={
            pendingDeleteUndoToast && activeUndoToast === pendingDeleteUndoToast
              ? 5000
              : undefined
          }
          isMac={kb.isMac}
        />
      )}
      <QuickSummonBar
        open={quickSummonOpen}
        bridge={bridge}
        hosts={visibleHosts.length > 0 ? visibleHosts : snapshot.hosts}
        activeNodeId={effectiveSidecarNodeId}
        activeWorkspace={activeWorkspace}
        worktreesByRepo={snapshot.worktreesByRepo}
        viewportHint={effectiveViewportHint}
        includeViewport={includeViewport}
        onToggleIncludeViewport={toggleIncludeViewport}
        initialMode={quickSummonMode}
        initialDraft={quickSummonDraft}
        fastDecisionEnabled={fastDecisionEnabled}
        returnFocusElRef={summonReturnFocusRef}
        captureUndoController={captureUndoControllerRef.current}
        onClose={onCloseQuickSummon}
        onEmitUndoToast={handleEmitQuickUndoToast}
        onCaptured={({ nodeId }) => {
          if (nodeId) {
            void bridge.loadWorkDigest?.(nodeId);
            void bridge.loadWorkBridge?.(nodeId);
          }
          setWorkExternalRefreshNonce((n) => n + 1);
        }}
        onCaptureUndone={({ nodeId }) => {
          if (nodeId) {
            void bridge.loadWorkDigest?.(nodeId);
            void bridge.loadWorkBridge?.(nodeId);
          }
          setWorkExternalRefreshNonce((n) => n + 1);
        }}
        onCaptureUndoError={({ error }) => {
          setWorktreeNotice({
            id: ++worktreeNoticeSeqRef.current,
            tone: "warn",
            message: error,
          });
        }}
        onCaptureError={({ error }) => {
          setWorktreeNotice({
            id: ++worktreeNoticeSeqRef.current,
            tone: "warn",
            message: error,
          });
        }}
        onDispatched={({ nodeId, response }) => {
          if (nodeId) {
            void bridge.loadWorkDigest?.(nodeId);
            void bridge.loadWorkBridge?.(nodeId);
          }
          setWorkExternalRefreshNonce((n) => n + 1);
          setWorktreeNotice({
            id: ++worktreeNoticeSeqRef.current,
            tone: "info",
            message: `已派发后台任务「${response.work.title}」`,
            testId: "work-dispatch-notice",
            actionLabel: "查看事项",
            onAction: () => handleSelectWorkId(response.work.id, nodeId),
          });
        }}
        onSubmitAsk={handleQuickSummonAsk}
        isMac={kb.isMac}
      />
      {deleteConfirmSession && (
        <DeleteConfirmModal
          session={deleteConfirmSession}
          busySubagentCount={collectSubagentDescendantIds(
            snapshot.sessions,
            deleteConfirmSession.id,
          ).filter((id) => {
            const child = snapshot.sessions.find((s) => s.id === id);
            return child ? isBusySessionStatus(child.status) : false;
          }).length}
          onCancel={() => setDeleteConfirmSession(null)}
          onConfirm={(target) => {
            setDeleteConfirmSession(null);
            void handleDeleteSession(target.id, { force: true });
          }}
        />
      )}
      <ShortcutSheet />
      <ChordHint />
    </div>
  );
}

export function App() {
  const { bridge, snapshot } = useMetisBridge();
  const initialAppearance = useMemo(() => readInitialAppearance(), []);
  const [atmosphere, setAtmosphereState] = useState<DesktopAtmosphere>(
    initialAppearance.atmosphere,
  );
  const [fontPreset, setFontPresetState] = useState<DesktopFontPreset>(
    initialAppearance.fontPreset,
  );
  const userEditedAtmosphereRef = useRef(false);
  const userEditedFontPresetRef = useRef(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<SettingsTargetState>({
    tab: "models",
  });
  const composerRef = useRef<HTMLElement | null>(null);
  const summonReturnFocusRef = useRef<HTMLElement | null>(null);
  const [canvasMode, setCanvasMode] = useState<CanvasMode>("work_ledger");
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>("list");
  const [graphViewport, setGraphViewport] = useState<GraphViewportMemory>(() =>
    createDefaultGraphViewportMemory(),
  );
  const [quickSummonOpen, setQuickSummonOpen] = useState(false);
  const [sidecarOpen, setSidecarOpen] = useState(false);

  useEffect(() => {
    applyAtmosphereToDocument(atmosphere, false);
  }, [atmosphere]);

  useEffect(() => {
    applyFontPresetToDocument(fontPreset);
  }, [fontPreset]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const configApi = window.metisDesktop?.config;
    if (!configApi?.get) return;
    let active = true;
    void configApi
      .get()
      .then((res) => {
        if (!active || !res?.ok || !res.data) return;
        const data = res.data as Record<string, unknown>;
        if (
          !initialAppearance.hasExplicitAtmosphere &&
          !userEditedAtmosphereRef.current
        ) {
          const nextAtmosphere =
            sanitizeAtmosphere(data.atmosphere) ?? DEFAULT_ATMOSPHERE;
          setAtmosphereState(nextAtmosphere);
          applyAtmosphereToDocument(nextAtmosphere, false);
          writeAppearanceStorageItem(
            window.localStorage,
            ATMOSPHERE_STORAGE_KEY,
            nextAtmosphere,
          );
        }
        if (
          !initialAppearance.hasExplicitFontPreset &&
          !userEditedFontPresetRef.current
        ) {
          const nextFontPreset =
            sanitizeFontPreset(data.fontPreset) ?? DEFAULT_FONT_PRESET;
          setFontPresetState(nextFontPreset);
          applyFontPresetToDocument(nextFontPreset);
          writeAppearanceStorageItem(
            window.localStorage,
            FONT_PRESET_STORAGE_KEY,
            nextFontPreset,
          );
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [
    initialAppearance.hasExplicitAtmosphere,
    initialAppearance.hasExplicitFontPreset,
  ]);

  const handleChangeAtmosphere = useCallback((next: DesktopAtmosphere) => {
    userEditedAtmosphereRef.current = true;
    setAtmosphereState(next);
    applyAtmosphereToDocument(next, true);
    if (typeof window !== "undefined") {
      writeAppearanceStorageItem(
        window.localStorage,
        ATMOSPHERE_STORAGE_KEY,
        next,
      );
      void window.metisDesktop?.config
        ?.update({ atmosphere: next })
        .catch(() => undefined);
    }
  }, []);

  const handleChangeFontPreset = useCallback((next: DesktopFontPreset) => {
    userEditedFontPresetRef.current = true;
    setFontPresetState(next);
    applyFontPresetToDocument(next);
    if (typeof window !== "undefined") {
      writeAppearanceStorageItem(
        window.localStorage,
        FONT_PRESET_STORAGE_KEY,
        next,
      );
      void window.metisDesktop?.config
        ?.update({ fontPreset: next })
        .catch(() => undefined);
    }
  }, []);

  const activeSession = snapshot
    ? (snapshot.sessions.find((s) => s.id === snapshot.activeSessionId) ??
      snapshot.draftSession ??
      null)
    : null;
  const isCurrentCanvasStreaming =
    canvasMode === "session" ? activeSession?.status === "running" : false;
  const activeApproval =
    activeSession && !activeSession.archived
      ? (snapshot?.pendingApprovalsBySession[activeSession.id] ?? null)
      : null;
  const activeQuestion =
    activeSession && !activeSession.archived
      ? (snapshot?.pendingQuestionsBySession[activeSession.id] ?? null)
      : null;
  const approvalRisk: ApprovalRiskLevel =
    activeApproval?.riskLevel === "destructive"
      ? "destructive"
      : activeApproval
        ? "standard"
        : "none";
  const closeOverlay = useCallback(() => {
    if (cmdOpen) setCmdOpen(false);
    else if (settingsOpen) setSettingsOpen(false);
  }, [cmdOpen, settingsOpen]);
  const restoreSummonReturnFocus = useCallback(() => {
    const target = summonReturnFocusRef.current;
    if (!target || typeof target.focus !== "function") return;
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      window.requestAnimationFrame(() => {
        target.focus({ preventScroll: true });
      });
    } else {
      target.focus({ preventScroll: true });
    }
  }, []);
  const handleCloseQuickSummon = useCallback(
    (opts?: { readonly skipRestoreFocus?: boolean }) => {
      setQuickSummonOpen(false);
      if (!opts?.skipRestoreFocus) {
        restoreSummonReturnFocus();
      }
    },
    [restoreSummonReturnFocus],
  );
  const handleCloseNodePeek = useCallback(() => {
    setGraphViewport((prev) =>
      prev.selectedNodeId === null ? prev : { ...prev, selectedNodeId: null },
    );
  }, []);
  const handleCloseSidecar = useCallback(() => {
    setSidecarOpen(false);
  }, []);
  const nodePeekOpen =
    canvasMode === "work_ledger" &&
    (ledgerTab === "list" || ledgerTab === "board" || ledgerTab === "graph") &&
    graphViewport.selectedNodeId !== null;
  const onFocusRegion = useCallback((region: FocusRegionId) => {
    if (region === "composer") {
      composerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => installSelectionEnvironment(), []);

  if (!snapshot)
    return (
      <div
        className="metis-shell"
        style={{ alignItems: "center", justifyContent: "center" }}
      >
        <span style={{ color: "var(--metis-text-muted)" }}>
          正在初始化 Metis 工作台…
        </span>
      </div>
    );
  return (
    <KeyboardProvider
      hasOverlay={cmdOpen || settingsOpen}
      quickSummonOpen={quickSummonOpen}
      nodePeekOpen={nodePeekOpen}
      hasPendingApproval={canvasMode === "session" && Boolean(activeApproval)}
      approvalRisk={canvasMode === "session" ? approvalRisk : "none"}
      hasPendingQuestion={canvasMode === "session" && Boolean(activeQuestion)}
      isStreaming={isCurrentCanvasStreaming}
      onCloseOverlay={closeOverlay}
      onCloseQuickSummon={handleCloseQuickSummon}
      onCloseNodePeek={handleCloseNodePeek}
      onCloseSidecar={handleCloseSidecar}
      onStopRun={() => {
        if (canvasMode === "session" && activeSession) {
          void bridge.stopSession(activeSession.id);
        }
      }}
      onFocusRegion={onFocusRegion}
    >
      <DesktopWorkspace
        snapshot={snapshot}
        atmosphere={atmosphere}
        onChangeAtmosphere={handleChangeAtmosphere}
        fontPreset={fontPreset}
        onChangeFontPreset={handleChangeFontPreset}
        cmdOpen={cmdOpen}
        setCmdOpen={setCmdOpen}
        settingsOpen={settingsOpen}
        setSettingsOpen={setSettingsOpen}
        settingsTarget={settingsTarget}
        setSettingsTarget={setSettingsTarget}
        composerRef={composerRef}
        canvasMode={canvasMode}
        setCanvasMode={setCanvasMode}
        ledgerTab={ledgerTab}
        setLedgerTab={setLedgerTab}
        graphViewport={graphViewport}
        setGraphViewport={setGraphViewport}
        quickSummonOpen={quickSummonOpen}
        setQuickSummonOpen={setQuickSummonOpen}
        onCloseQuickSummon={handleCloseQuickSummon}
        sidecarOpen={sidecarOpen}
        setSidecarOpen={setSidecarOpen}
        onCloseSidecar={handleCloseSidecar}
        summonReturnFocusRef={summonReturnFocusRef}
      />
    </KeyboardProvider>
  );
}
