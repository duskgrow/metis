import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { Folder, X } from "lucide-react";
import { useMetisBridge } from "./bridge/context";
import { findBorrowableSessionId } from "./bridge/snapshot-utils";
import type {
  ComposerAttachment,
  DesktopSnapshot,
  HostNode,
  InlineDiffComment,
  PrimaryTab,
  ThemeMode,
  ThemePreference,
} from "./bridge/types";
import type { DiffCommentPayload } from "./bridge/types-session";
import { findNextPendingAttention } from "./components/attention-summary";
import { ChordHint } from "./components/ChordHint";
import { CommandPalette } from "./components/CommandPalette";
import {
  ConversationPane,
  type FocusedMessageTarget,
} from "./components/ConversationPane";
import { GlobalStatusBar } from "./components/GlobalStatusBar";
import {
  InspectorPane,
  type AvailableTurn,
  type FocusedDiffTarget,
  type FocusedFileTarget,
  type InspectorTab,
} from "./components/InspectorPane";
import { RemoteDirModal } from "./components/RemoteDirModal";
import { installSelectionEnvironment } from "./components/selection-utils";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import { ShortcutSheet } from "./components/ShortcutSheet";
import { Sidebar } from "./components/Sidebar";
import { TerminalDock } from "./components/TerminalDock";
import { TopBar } from "./components/TopBar";
import { WorkView } from "./components/WorkView";
import { KeyboardProvider, useKeyboard } from "./keyboard/context";
import { formatBinding, getCommandPrimaryBinding } from "./keyboard/registry";
import type { ApprovalRiskLevel, FocusRegionId } from "./keyboard/types";
import {
  pickNextAttentionSessionId,
  useDesktopCommands,
  useSyncFocusRegions,
} from "./useDesktopCommands";
import "./styles/workbench-panels.css";

interface ShellProps {
  snapshot: DesktopSnapshot;
  cmdOpen: boolean;
  setCmdOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  settingsOpen: boolean;
  setSettingsOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  settingsTarget: { tab: SettingsTab; provider?: string };
  setSettingsTarget: (target: { tab: SettingsTab; provider?: string }) => void;
  composerRef: MutableRefObject<HTMLTextAreaElement | null>;
}

function extractDirBasename(dirPath?: string): string | undefined {
  if (!dirPath) return undefined;
  const trimmed = dirPath.trim().replace(/[/\\]+$/, "");
  if (!trimmed) return undefined;
  const parts = trimmed.split(/[/\\]/);
  return parts[parts.length - 1] || undefined;
}

function DesktopWorkspace({
  snapshot,
  cmdOpen,
  setCmdOpen,
  settingsOpen,
  setSettingsOpen,
  settingsTarget,
  setSettingsTarget,
  composerRef,
}: ShellProps) {
  const { bridge, theme, setTheme } = useMetisBridge();
  const kb = useKeyboard();
  const [primaryTab, setPrimaryTab] = useState<PrimaryTab>("sessions");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [diffOpen, setDiffOpen] = useState(false);
  const [inspectorMounted, setInspectorMounted] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("diff");
  const [inspectorFull, setInspectorFull] = useState(false);
  const [focusedFileTarget, setFocusedFileTarget] =
    useState<FocusedFileTarget | null>(null);
  const [focusedDiffTarget, setFocusedDiffTarget] =
    useState<FocusedDiffTarget | null>(null);
  const [focusedMessageTarget, setFocusedMessageTarget] =
    useState<FocusedMessageTarget | null>(null);
  const [comments, setComments] = useState<InlineDiffComment[]>([]);
  const [incomingAttachment, setIncomingAttachment] = useState<{
    item: ComposerAttachment;
    nonce: number;
  } | null>(null);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [remoteDirHost, setRemoteDirHost] = useState<HostNode | null>(null);
  const [attentionBanner, setAttentionBanner] = useState<{
    nonce: number;
    leaving: boolean;
  } | null>(null);
  const [workspaceToast, setWorkspaceToast] = useState<{
    project: string;
    nonce: number;
    leaving: boolean;
  } | null>(null);
  const [workspaceHighlightNonce, setWorkspaceHighlightNonce] = useState(0);
  const commentSeqRef = useRef(0);
  const attachmentSeqRef = useRef(0);
  const jumpSeqRef = useRef(0);
  const attentionBannerSeqRef = useRef(0);
  const workspaceToastSeqRef = useRef(0);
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
    if (terminalOpen) setTerminalMounted(true);
  }, [terminalOpen]);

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
  const activeSession =
    snapshot.sessions.find((s) => s.id === snapshot.activeSessionId) ??
    snapshot.draftSession ??
    null;
  const activeSessionKey = activeSession?.id ?? null;
  const borrowedSessionId = useMemo(
    () =>
      activeSession?.isDraft
        ? findBorrowableSessionId(snapshot.sessions, activeSession)
        : undefined,
    [activeSession, snapshot.sessions],
  );
  const fallbackHost =
    visibleHosts.find((h) => h.status === "online") ??
    visibleHosts[0] ??
    snapshot.hosts[0] ??
    null;
  const activeNodeId = activeSession?.hostId ?? fallbackHost?.id ?? "";
  const activeHost =
    snapshot.hosts.find((h) => h.id === activeNodeId) ?? fallbackHost;
  const activeHostName = activeSession?.hostName ?? activeHost?.name ?? "本机";
  const activeWorkspaceId =
    activeSession?.project ?? activeHost?.projects[0] ?? "";
  const activeCwd =
    activeSession?.cwd ?? (activeWorkspaceId ? `~/${activeWorkspaceId}` : "~");

  useEffect(() => {
    setFocusedFileTarget(null);
    setFocusedDiffTarget(null);
    setFocusedMessageTarget(null);
    setComments([]);
    setIncomingAttachment(null);
    setAttentionBanner(null);
  }, [activeSessionKey]);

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
    if (!nextOtherPending || primaryTab !== "sessions") {
      setAttentionBanner(null);
    }
  }, [nextOtherPending, primaryTab]);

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
  const availableTurns = useMemo<AvailableTurn[]>(() => {
    if (!activeSession) return [];
    const byTurn = new Map<number, AvailableTurn>();
    const seenSeqs = new Set<number>();
    if (activeSession.turnChanges) {
      for (const entry of activeSession.turnChanges) {
        if (typeof entry.seq === "number" && typeof entry.turn === "number") {
          byTurn.set(entry.turn, { seq: entry.seq, turn: entry.turn });
          seenSeqs.add(entry.seq);
        }
      }
    }
    const sessionMsgs = snapshot.messagesBySession[activeSession.id] ?? [];
    let runningTurn = 0;
    for (const msg of sessionMsgs) {
      if (!msg.receipt && !msg.systemContext && msg.role === "user")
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

  const openSettings = useCallback(
    (tab: SettingsTab = "models", provider?: string) => {
      setCmdOpen(false);
      kb.setShortcutSheetOpen(false);
      setSettingsTarget({ tab, provider });
      setSettingsOpen(true);
    },
    [kb, setCmdOpen, setSettingsOpen, setSettingsTarget],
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
      setPrimaryTab("sessions");
      void bridge.selectSession(id);
      kb.focusRegion("stream");
    },
    [bridge, kb],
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

  useSyncFocusRegions(
    kb.activeRegion,
    [sidebarOpen, diffOpen, terminalOpen, primaryTab, activeSessionKey],
    composerRef,
  );
  useDesktopCommands({
    bridge,
    snapshot,
    activeSession,
    activeNodeId,
    activeWorkspaceId,
    primaryTab,
    sidebarOpen,
    diffPanelOpen: diffOpen,
    terminalOpen,
    composerTextareaRef: composerRef,
    setPrimaryTab,
    setSidebarOpen,
    setDiffPanelOpen: setDiffOpen,
    setInspectorFullWidth: setInspectorFull,
    setTerminalOpen,
    toggleCommandPalette,
    openSettings,
    toggleSettings,
    toggleShortcutSheet,
    focusNextAttention,
    onToggleTheme: toggleTheme,
  });

  const toggleDiff = () =>
    setDiffOpen((open) => {
      if (open) setInspectorFull(false);
      return !open;
    });
  const openDiffFile = useCallback((path: string, turnSeq?: number) => {
    jumpSeqRef.current += 1;
    setFocusedDiffTarget({
      path,
      turnSeq: turnSeq ?? null,
      nonce: jumpSeqRef.current,
    });
    setInspectorTab("diff");
    setDiffOpen(true);
  }, []);
  const openSessionDiff = useCallback(() => {
    setInspectorTab("diff");
    setDiffOpen(true);
    kb.focusRegion("inspector");
  }, [kb]);
  const addComment = useCallback((c: Omit<InlineDiffComment, "id">) => {
    commentSeqRef.current += 1;
    setComments((p) => [...p, { ...c, id: `cmt-${commentSeqRef.current}` }]);
  }, []);
  const removeComment = useCallback((id: string) => {
    setComments((p) => p.filter((c) => c.id !== id));
  }, []);
  const handleJumpToAttachment = useCallback(
    (att: ComposerAttachment, specificComment?: DiffCommentPayload) => {
      jumpSeqRef.current += 1;
      const nonce = jumpSeqRef.current;
      if (att.kind === "quote" && att.sourceMessageId) {
        setPrimaryTab("sessions");
        setFocusedMessageTarget({ messageId: att.sourceMessageId, nonce });
        return;
      }
      if (
        (att.kind === "file_snippet" || att.kind === "file") &&
        att.filePath
      ) {
        setDiffOpen(true);
        setInspectorTab("files");
        setFocusedFileTarget({
          path: att.filePath,
          startLine: att.startLine,
          endLine: att.endLine,
          nonce,
        });
        return;
      }
      if (att.kind === "diff_snippet" && att.filePath) {
        setDiffOpen(true);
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
          setDiffOpen(true);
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
    [],
  );
  const addComposerAttachment = useCallback((item: ComposerAttachment) => {
    attachmentSeqRef.current += 1;
    setIncomingAttachment({ item, nonce: attachmentSeqRef.current });
    setPrimaryTab("sessions");
  }, []);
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
    setPrimaryTab("sessions");
    focusComposer();
  };
  const selectSession = (id: string) => {
    setPrimaryTab("sessions");
    void bridge.selectSession(id);
  };
  const createSession = useCallback(
    (hostId: string, project: string) => {
      setPrimaryTab("sessions");
      void bridge.createSession(hostId, project);
      focusComposer();
      notifyWorkspaceSwitch(project);
    },
    [bridge, focusComposer, notifyWorkspaceSwitch],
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

  return (
    <div className="metis-shell">
      <TopBar
        snapshot={snapshot}
        activeSession={activeSession}
        primaryTab={primaryTab}
        sidebarOpen={sidebarOpen}
        inspectorFull={inspectorFull}
        diffPanelOpen={diffOpen}
        terminalOpen={terminalOpen}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        onToggleDiffPanel={toggleDiff}
        onToggleTerminal={() => setTerminalOpen((v) => !v)}
        onOpenCommandPalette={() => {
          setSettingsOpen(false);
          kb.setShortcutSheetOpen(false);
          setCmdOpen(true);
        }}
        onSelectAttentionSession={selectAttentionSession}
      />
      <div
        className={`workspace-body ${sidebarOpen ? "" : "sidebar-collapsed"}`}
      >
        {sidebarOpen && (
          <Sidebar
            snapshot={snapshot}
            primaryTab={primaryTab}
            onSelectTab={setPrimaryTab}
            onSelectSession={selectSession}
            onArchiveToggle={(id) => void bridge.toggleArchiveSession(id)}
            onPinToggle={(id) => void bridge.togglePinSession(id)}
            onCreateSession={createSession}
            onPickProjectFolder={pickProjectFolder}
            onFocusComposer={focusComposer}
            onOpenSettings={() => openSettings("models")}
            cursorSessionId={kb.sidebarCursorId}
            onCursorChange={kb.setSidebarCursorId}
          />
        )}
        <div className="workbench-stage">
          <div className="workbench-upper">
            {primaryTab === "work" ? (
              <WorkView snapshot={snapshot} />
            ) : (
              <ConversationPane
                snapshot={snapshot}
                session={activeSession}
                sidebarOpen={sidebarOpen}
                onRenameSession={(id, title) =>
                  void bridge.renameSession(id, title)
                }
                onArchiveToggle={(id) => void bridge.toggleArchiveSession(id)}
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
                diffPanelOpen={diffOpen && inspectorTab === "diff"}
                workspaceHighlightNonce={workspaceHighlightNonce}
                diffComments={comments}
                diffCommentsCount={comments.length}
                onClearDiffComments={() => setComments([])}
                onRemoveDiffComment={removeComment}
                focusedMessageTarget={focusedMessageTarget}
                onJumpToAttachment={handleJumpToAttachment}
                incomingAttachment={incomingAttachment}
                onIncomingAttachmentConsumed={handleIncomingAttachmentConsumed}
                composerTextareaRef={composerRef}
                onFocusComposer={() => kb.focusRegion("composer")}
                onOpenModelSettings={(provider) =>
                  openSettings("models", provider)
                }
                isRegionActive={kb.activeRegion === "stream"}
              />
            )}
            {(inspectorMounted || diffOpen) && (
              <InspectorPane
                visible={diffOpen}
                nodeId={activeNodeId}
                workspaceId={activeWorkspaceId}
                sessionId={activeSession?.id}
                cwd={activeSession?.cwd}
                isDraftSession={Boolean(activeSession?.isDraft)}
                borrowedSessionId={borrowedSessionId}
                hostName={activeHostName}
                activeTab={inspectorTab}
                onChangeTab={setInspectorTab}
                focusedDiffTarget={focusedDiffTarget}
                focusedFileTarget={focusedFileTarget}
                availableTurns={availableTurns}
                inlineComments={comments}
                onAddComment={addComment}
                onRemoveComment={removeComment}
                onSendComments={sendComments}
                fullWidth={inspectorFull}
                onToggleFullWidth={() => setInspectorFull((v) => !v)}
                onAddAttachment={addComposerAttachment}
                onClose={() => {
                  setDiffOpen(false);
                  setInspectorFull(false);
                }}
              />
            )}
            {attentionBanner &&
              nextOtherPending &&
              primaryTab === "sessions" && (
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
              primaryTab === "sessions" && (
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
          {(terminalMounted || terminalOpen) && (
            <TerminalDock
              key={activeNodeId || "local"}
              nodeId={activeNodeId}
              hostName={activeHostName}
              sessionId={
                activeSession?.isDraft ? borrowedSessionId : activeSession?.id
              }
              draftRequiresMessage={Boolean(
                activeSession?.isDraft && !borrowedSessionId,
              )}
              cwd={activeCwd}
              theme={theme}
              visible={terminalOpen}
              onClose={() => setTerminalOpen(false)}
            />
          )}
        </div>
      </div>
      <div data-testid="global-statusbar" style={{ flexShrink: 0 }}>
        <GlobalStatusBar
          hosts={visibleHosts}
          activeHost={activeHost}
          activeSession={activeSession}
          inspectorFull={inspectorFull}
          mcpServers={
            activeNodeId ? snapshot.mcpServersByNode[activeNodeId] : undefined
          }
          zoomFactor={snapshot.zoomFactor}
          theme={theme}
          themePreference={snapshot.themePreference}
          pendingChord={kb.pendingChord}
          escStopHint={kb.escStopHint}
          onSelectHost={selectHost}
          onReconnectHost={(hostId) => void bridge.reconnectHost(hostId)}
          onOpenSettings={() => openSettings("hosts")}
          onResetZoom={() => void bridge.setZoomFactor(1)}
          onToggleTheme={toggleTheme}
          onSelectThemePreference={applyThemePref}
          onOpenShortcuts={openShortcuts}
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
          onReconnectHost={(hostId) => void bridge.reconnectHost(hostId)}
          onCopyPublicKey={() => bridge.copyPublicKey()}
          onClose={() => setSettingsOpen(false)}
          initialTab={settingsTarget.tab}
          initialProvider={settingsTarget.provider}
          initialNodeId={activeNodeId || undefined}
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
      <ShortcutSheet />
      <ChordHint />
    </div>
  );
}

export function App() {
  const { bridge, snapshot } = useMetisBridge();
  const [cmdOpen, setCmdOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<{
    tab: SettingsTab;
    provider?: string;
  }>({ tab: "models" });
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const activeSession = snapshot
    ? (snapshot.sessions.find((s) => s.id === snapshot.activeSessionId) ??
      snapshot.draftSession ??
      null)
    : null;
  const activeApproval = activeSession
    ? (snapshot?.pendingApprovalsBySession[activeSession.id] ?? null)
    : null;
  const activeQuestion = activeSession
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
  const onFocusRegion = useCallback((region: FocusRegionId) => {
    if (region === "composer")
      composerRef.current?.focus({ preventScroll: true });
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
      hasPendingApproval={Boolean(activeApproval)}
      approvalRisk={approvalRisk}
      hasPendingQuestion={Boolean(activeQuestion)}
      isStreaming={activeSession?.status === "running"}
      onCloseOverlay={closeOverlay}
      onStopRun={() => {
        if (activeSession) void bridge.stopSession(activeSession.id);
      }}
      onFocusRegion={onFocusRegion}
    >
      <DesktopWorkspace
        snapshot={snapshot}
        cmdOpen={cmdOpen}
        setCmdOpen={setCmdOpen}
        settingsOpen={settingsOpen}
        setSettingsOpen={setSettingsOpen}
        settingsTarget={settingsTarget}
        setSettingsTarget={setSettingsTarget}
        composerRef={composerRef}
      />
    </KeyboardProvider>
  );
}
