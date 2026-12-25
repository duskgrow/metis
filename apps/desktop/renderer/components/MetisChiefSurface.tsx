import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  ChevronRight,
  Compass,
  Maximize2,
  RefreshCw,
  Server,
  Sparkles,
  WifiOff,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  OpenFileReferenceOptions,
  ParsedFileReference,
} from "../bridge/path-utils";
import type {
  AssistantBlock,
  ChiefMessageDto,
  ChiefNodeState,
  ChiefViewportHint,
  DesktopSnapshot,
  MessageItem,
  MetisRoleSpec,
  ReadingDensity,
  SendMessageOptions,
  SendMessageResult,
  SessionItem,
  SessionTelemetry,
  WorkId,
} from "../bridge/types";
import { useKeyboard } from "../keyboard/context";
import { AssistantBlocks } from "./AssistantBlocks";
import {
  FloatingComposer,
  type ComposerDraftOverride,
} from "./FloatingComposer";
import { MarkdownBody } from "./MarkdownBody";
import {
  ChiefApprovalCard,
  ChiefDelegationCard,
  ChiefWorkCard,
  isDelegationActiveStatus,
  statusToneForString,
} from "./MetisChiefInlineCards";
import { MetisChiefMemoryPopover } from "./MetisChiefMemoryPopover";
import { buildRolePresetSaveInput } from "./RunProfileCapsule";
import {
  WorkFrictionConfirm,
  type WorkFrictionConfirmResult,
  type WorkFrictionPayload,
} from "./WorkFrictionConfirm";

export type MetisChiefPresentation = "stage" | "drawer" | "hidden";

export const CHIEF_DRAWER_MIN_WIDTH = 340;
export const CHIEF_DRAWER_MAX_WIDTH = 560;

export interface MetisChiefSurfaceProps {
  readonly snapshot: DesktopSnapshot;
  readonly nodeId: string;
  readonly presentation: MetisChiefPresentation;
  readonly viewportHint: ChiefViewportHint | null;
  readonly viewportContextEnabled: boolean;
  readonly onToggleViewportContext: () => void;
  readonly drawerWidth: number;
  readonly onChangeDrawerWidth: (next: number) => void;
  readonly onExpandToStage: () => void;
  readonly onCloseDrawer: () => void;
  readonly onOpenWork: (workId: WorkId) => void;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onOpenFile?: (
    target: ParsedFileReference,
    options?: OpenFileReferenceOptions,
  ) => void;
  readonly onOpenModelSettings?: (provider?: string) => void;
  readonly onOpenRoleSettings?: () => void;
  readonly onReconnectHost?: (hostId: string) => void;
  readonly composerRef?: MutableRefObject<HTMLElement | null>;
  readonly priorFocusRef?: MutableRefObject<HTMLElement | null>;
  readonly memorySlot?: ReactNode;
  readonly onOpenMemory?: () => void;
  readonly externalPrompt?: { readonly text: string; readonly nonce: number } | null;
}

const EMPTY_CHIEF_TELEMETRY: SessionTelemetry = {
  hostName: "",
  branch: "",
  mcpConnected: 0,
  backgroundJobs: 0,
  tokPerSec: 0,
  cacheHitPct: 0,
  contextPct: 0,
  contextTokens: "0",
};

const FALLBACK_CHIEF_ROLE: MetisRoleSpec = {
  schemaVersion: 1,
  id: "chief",
  name: "Metis",
  description: "常驻跨工作区协作伙伴，统筹全局进展并在需要时委派执行角色。",
  source: "builtin",
  isDefault: false,
  capabilities: ["search.code", "work.read"],
  permissions: {
    sandbox: "read-only",
    onAsk: "prompt",
  },
  prompt: "",
};

const STARTER_PROMPTS: readonly {
  readonly label: string;
  readonly text: string;
}[] = [
  {
    label: "梳理今日推进重点",
    text: "帮我梳理各工作区目前的进展，列出今天最值得优先推进的 2 到 3 件事。",
  },
  {
    label: "检查阻塞与待确认项",
    text: "当前有哪些阻塞项、方案分歧或等待我确认的事项？请按优先级简述。",
  },
  {
    label: "规划一个新事项",
    text: "我想推进一个新想法，帮我拆解清晰的目标、关键约束与验证步骤。",
  },
];

function clampDrawerWidth(raw: number): number {
  const vwCap =
    typeof window !== "undefined" && Number.isFinite(window.innerWidth)
      ? Math.max(CHIEF_DRAWER_MIN_WIDTH, window.innerWidth - 48)
      : CHIEF_DRAWER_MAX_WIDTH;
  const maxAllowed = Math.min(CHIEF_DRAWER_MAX_WIDTH, vwCap);
  return Math.max(CHIEF_DRAWER_MIN_WIDTH, Math.min(maxAllowed, Math.round(raw)));
}

function getDateBucketKey(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "unknown";
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatDateDivider(iso: string, nowMs: number): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "历史记录";
  const d = new Date(ts);
  const now = new Date(nowMs);
  const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const msgKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  if (msgKey === todayKey) return "今天";
  const yesterday = new Date(nowMs - 86_400_000);
  const yKey = `${yesterday.getFullYear()}-${yesterday.getMonth()}-${yesterday.getDate()}`;
  if (msgKey === yKey) return "昨天";
  const month = d.getMonth() + 1;
  const day = d.getDate();
  if (d.getFullYear() === now.getFullYear()) {
    return `${month}月${day}日`;
  }
  return `${d.getFullYear()}年${month}月${day}日`;
}

function formatViewportHintLabel(hint: ChiefViewportHint): string {
  if (hint.workTitle?.trim()) {
    const ws = hint.workspace?.trim();
    return ws ? `事项：${hint.workTitle.trim()} · ${ws}` : `事项：${hint.workTitle.trim()}`;
  }
  const parts: string[] = [];
  if (hint.workspace?.trim()) {
    parts.push(
      hint.branch?.trim()
        ? `${hint.workspace.trim()} (${hint.branch.trim()})`
        : hint.workspace.trim(),
    );
  } else if (hint.sessionTitle?.trim()) {
    parts.push(hint.sessionTitle.trim());
  }
  if (hint.activeFile?.trim()) {
    const file = hint.activeFile.trim();
    const base = file.split(/[/\\]/).pop() || file;
    parts.push(base);
  }
  return parts.join(" · ") || "当前工作台";
}

function viewportHintIdentityKey(hint: ChiefViewportHint | null): string {
  if (!hint) return "";
  return [
    hint.hostId ?? "",
    hint.workspace ?? "",
    hint.branch ?? "",
    hint.sessionId ?? "",
    hint.workId ?? "",
    hint.activeFile ?? "",
  ].join("|");
}

function formatRolloverLabel(msg: ChiefMessageDto): string {
  const toModel =
    typeof msg.meta.toModel === "string" ? msg.meta.toModel.trim() : "";
  const toEngine =
    typeof msg.meta.toEngine === "string" ? msg.meta.toEngine.trim() : "";
  const modelLabel = toModel || toEngine;
  if (modelLabel) {
    return `✦ 已衔接上下文 · ${modelLabel}`;
  }
  const text = msg.contentMd.trim();
  if (text) return `✦ ${text.replace(/^✦\s*/u, "")}`;
  return "✦ 已衔接上下文";
}

function asAssistantBlocks(raw: readonly unknown[]): AssistantBlock[] {
  const out: AssistantBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.kind === "text" && typeof rec.text === "string") {
      out.push({ kind: "text", text: rec.text });
    } else if (rec.kind === "reasoning" && typeof rec.text === "string") {
      out.push({
        kind: "reasoning",
        text: rec.text,
        ...(typeof rec.reasoningTokens === "number"
          ? { reasoningTokens: rec.reasoningTokens }
          : {}),
      });
    } else if (rec.kind === "tools" && Array.isArray(rec.tools)) {
      out.push(rec as AssistantBlock);
    } else if (rec.kind === "system_context" && rec.note && typeof rec.note === "object") {
      out.push(rec as AssistantBlock);
    }
  }
  return out;
}

function chiefMessageToAssistantItem(msg: ChiefMessageDto): MessageItem {
  const parsedBlocks = asAssistantBlocks(msg.blocks);
  return {
    id: msg.id,
    seq: msg.seq,
    role: "assistant",
    content: msg.contentMd,
    timestamp: msg.createdAt,
    ...(parsedBlocks.length > 0 ? { blocks: parsedBlocks } : {}),
  };
}

export type ChiefSurfaceViewState =
  | "unsupported"
  | "loading"
  | "empty"
  | "ready"
  | "offline"
  | "error";

export function resolveChiefSurfaceViewState(params: {
  readonly chiefState: ChiefNodeState | undefined;
  readonly hostOffline: boolean;
  readonly isBooting?: boolean;
}): ChiefSurfaceViewState {
  const { chiefState, hostOffline, isBooting = false } = params;
  if (chiefState?.supported === false) return "unsupported";
  if (hostOffline) return "offline";
  const hasHistory =
    (chiefState?.messages.length ?? 0) > 0 || Boolean(chiefState?.liveTurn);
  if (
    !chiefState ||
    chiefState.hydration === "idle" ||
    (chiefState.hydration === "loading" && !hasHistory) ||
    (chiefState.latestSeq > 0 &&
      !hasHistory &&
      chiefState.hydration !== "error" &&
      !chiefState.error) ||
    (isBooting && !hasHistory)
  ) {
    return "loading";
  }
  if (chiefState.hydration === "error" && !hasHistory) return "error";
  if (
    !hasHistory &&
    chiefState.error &&
    (chiefState.status === "error" || chiefState.latestSeq > 0)
  ) {
    return "error";
  }
  if (!hasHistory) return "empty";
  return "ready";
}

export function MetisChiefSurface({
  snapshot,
  nodeId,
  presentation,
  viewportHint,
  viewportContextEnabled,
  onToggleViewportContext,
  drawerWidth,
  onChangeDrawerWidth,
  onExpandToStage,
  onCloseDrawer,
  onOpenWork,
  onOpenSession,
  onOpenFile,
  onOpenModelSettings,
  onOpenRoleSettings,
  onReconnectHost,
  composerRef,
  priorFocusRef,
  memorySlot,
  onOpenMemory,
  externalPrompt = null,
}: MetisChiefSurfaceProps) {
  const { bridge } = useMetisBridge();
  const kb = useKeyboard();
  const surfaceRef = useRef<HTMLElement | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const localComposerRef = useRef<HTMLElement | null>(null);
  const effectiveComposerRef = composerRef ?? localComposerRef;
  const scrollTopByModeRef = useRef<{ stage: number; drawer: number }>({
    stage: 0,
    drawer: 0,
  });
  const prevPresentationRef = useRef<MetisChiefPresentation>(presentation);
  const autoLoadedNodeRef = useRef<string | null>(null);
  const lastExternalPromptNonceRef = useRef(0);
  const sendSeqRef = useRef(0);

  const [dismissedHintKey, setDismissedHintKey] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [resolvedApprovalIds, setResolvedApprovalIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [resolvedApprovalLabels, setResolvedApprovalLabels] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [seenLivePendingIds, setSeenLivePendingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [workStatusById, setWorkStatusById] = useState<Readonly<Record<string, string>>>(
    () => ({}),
  );
  const [frictionRequest, setFrictionRequest] = useState<WorkFrictionPayload | null>(
    null,
  );
  const [frictionBusy, setFrictionBusy] = useState(false);
  const [frictionError, setFrictionError] = useState<string | null>(null);
  const [draftOverride, setDraftOverride] =
    useState<ComposerDraftOverride | null>(null);
  const [isResizing, setIsResizing] = useState(false);
  const [liveThinkingOpen, setLiveThinkingOpen] = useState(false);
  const liveThinkingPanelId = useId();
  const [pendingConfigSelection, setPendingConfigSelection] = useState<{
    readonly provider: string;
    readonly model: string;
    readonly effort?: string;
  } | null>(null);
  const resizeOriginRef = useRef<{ x: number; width: number } | null>(null);

  const activeHost = useMemo(
    () => snapshot.hosts.find((h) => h.id === nodeId) ?? null,
    [nodeId, snapshot.hosts],
  );
  const hostOffline = Boolean(activeHost && activeHost.status === "offline");
  const hostOnline = activeHost ? activeHost.status === "online" : false;
  const chiefState = nodeId ? snapshot.chiefByNode?.[nodeId] : undefined;
  const thread = chiefState?.thread ?? null;
  const messages = chiefState?.messages ?? [];
  const liveTurn = chiefState?.liveTurn ?? null;
  const liveTurnId = liveTurn?.turnId ?? null;
  const liveThinkingText = liveTurn?.thinking?.trim() ? liveTurn.thinking : "";
  const activeDelegations = chiefState?.activeDelegations ?? [];
  const visibleActiveDelegations = useMemo(
    () => activeDelegations.filter((d) => isDelegationActiveStatus(d.status)),
    [activeDelegations],
  );
  const readingDensity: ReadingDensity = snapshot.defaultDensity ?? "standard";

  const viewState = resolveChiefSurfaceViewState({
    chiefState,
    hostOffline,
    isBooting: snapshot.bootStatus === "booting",
  });

  // Reset node-scoped transient UI only when nodeId changes
  const prevNodeIdRef = useRef(nodeId);
  useEffect(() => {
    if (prevNodeIdRef.current === nodeId) return;
    prevNodeIdRef.current = nodeId;
    setInlineNotice(null);
    setPendingConfigSelection(null);
    setLoadingOlder(false);
    setMemoryOpen(false);
    setLiveThinkingOpen(false);
    setFrictionRequest(null);
    setFrictionBusy(false);
    setFrictionError(null);
    setResolvedApprovalIds(new Set());
    setResolvedApprovalLabels(new Map());
    setSeenLivePendingIds(new Set());
    setWorkStatusById({});
    autoLoadedNodeRef.current = null;
  }, [nodeId]);

  useEffect(() => {
    setLiveThinkingOpen(false);
  }, [liveTurnId]);

  // Clear optimistic pending selection once server thread updates
  useEffect(() => {
    if (!pendingConfigSelection || !thread) return;
    if (
      thread.activeModel === pendingConfigSelection.model &&
      (!pendingConfigSelection.provider ||
        thread.activeProvider === pendingConfigSelection.provider)
    ) {
      setPendingConfigSelection(null);
    }
  }, [pendingConfigSelection, thread]);

  // Auto-load Chief state + latest timeline page once per online host
  useEffect(() => {
    if (!nodeId || !hostOnline) return;
    if (chiefState?.supported === false) return;
    if (
      chiefState &&
      (chiefState.hydration === "ready" ||
        chiefState.hydration === "loading" ||
        chiefState.hydration === "error")
    ) {
      return;
    }
    if (autoLoadedNodeRef.current === nodeId) return;
    autoLoadedNodeRef.current = nodeId;
    void bridge.loadChiefState?.(nodeId);
    void bridge.loadChiefTimeline?.(nodeId, { limit: 60 });
  }, [bridge, chiefState, hostOnline, nodeId]);

  // Honor external prompt injections (e.g. "问 Metis" from WorkLedgerView quick bar)
  useEffect(() => {
    if (!externalPrompt || externalPrompt.nonce <= lastExternalPromptNonceRef.current) {
      return;
    }
    lastExternalPromptNonceRef.current = externalPrompt.nonce;
    if (externalPrompt.text.trim()) {
      setDraftOverride({
        text: externalPrompt.text,
        nonce: externalPrompt.nonce,
      });
    }
  }, [externalPrompt]);

  // Preserve scroll position when hiding/showing across session switches
  useLayoutEffect(() => {
    const prev = prevPresentationRef.current;
    prevPresentationRef.current = presentation;
    const el = streamRef.current;
    if (!el) return;
    if (prev !== "hidden" && presentation === "hidden") {
      scrollTopByModeRef.current[prev] = el.scrollTop;
      return;
    }
    if (presentation !== "hidden") {
      const saved = scrollTopByModeRef.current[presentation];
      if (saved > 0 && Math.abs(el.scrollTop - saved) > 2) {
        el.scrollTop = saved;
      }
    }
  }, [presentation]);

  // Keep reading focus smooth when drawer opens
  useEffect(() => {
    if (presentation !== "drawer") return;
    const el = effectiveComposerRef.current;
    if (!el || hostOffline || viewState === "unsupported") return;
    const raf = requestAnimationFrame(() => {
      el.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [effectiveComposerRef, hostOffline, presentation, viewState]);

  // Layered IME-safe Escape inside drawer: blur composer first, then close & restore focus
  useEffect(() => {
    if (presentation !== "drawer") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      if (
        kb.hasOverlay ||
        kb.shortcutSheetOpen ||
        kb.pendingChord ||
        memoryOpen ||
        frictionRequest
      ) {
        return;
      }
      if (
        document.querySelector(
          ".modal-backdrop, .work-modal-backdrop, .work-drawer-backdrop, .media-lightbox-backdrop, .md-mermaid-lightbox-backdrop, .artifacts-drawer-backdrop, .popover-menu, .session-context-menu, .rpc-popover, .chief-memory-popover",
        )
      ) {
        return;
      }
      const root = surfaceRef.current;
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl?.closest?.('[data-focus-region="terminal"]')) {
        return;
      }
      const isTextControl = Boolean(
        activeEl &&
          (activeEl.tagName === "TEXTAREA" ||
            activeEl.tagName === "INPUT" ||
            activeEl.tagName === "SELECT" ||
            activeEl.isContentEditable),
      );
      if (isTextControl && (!root || !root.contains(activeEl))) {
        return;
      }
      if (activeEl?.closest?.(".chief-card-inline-input")) {
        return;
      }
      const focusInsideComposer = Boolean(
        root &&
          activeEl &&
          root.contains(activeEl) &&
          activeEl.closest?.(".composer-card"),
      );
      if (focusInsideComposer) {
        e.preventDefault();
        e.stopPropagation();
        activeEl?.blur();
        streamRef.current?.focus({ preventScroll: true });
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const prior = priorFocusRef?.current ?? null;
      onCloseDrawer();
      if (prior && typeof prior.focus === "function" && prior.isConnected) {
        requestAnimationFrame(() => prior.focus({ preventScroll: true }));
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    frictionRequest,
    kb.hasOverlay,
    kb.pendingChord,
    kb.shortcutSheetOpen,
    memoryOpen,
    onCloseDrawer,
    presentation,
    priorFocusRef,
  ]);

  const hintKey = viewportHintIdentityKey(viewportHint);
  const showViewportPill = Boolean(
    presentation === "drawer" &&
      viewportHint &&
      viewportContextEnabled &&
      dismissedHintKey !== hintKey,
  );
  const effectiveViewportHint = showViewportPill ? viewportHint : null;

  // Reset dismissal only when the user actually navigates to a new foreground target
  const prevHintKeyRef = useRef(hintKey);
  useEffect(() => {
    if (prevHintKeyRef.current !== hintKey) {
      prevHintKeyRef.current = hintKey;
      setDismissedHintKey(null);
    }
  }, [hintKey]);

  const models = nodeId ? (snapshot.modelCatalogByNode[nodeId] ?? []) : [];
  const providers = nodeId ? (snapshot.providersByNode[nodeId] ?? []) : [];
  const hostHydration = nodeId ? snapshot.hostHydrationByNode?.[nodeId] : undefined;

  const realChiefRole = useMemo(
    () => (snapshot.rolesByNode?.[nodeId] ?? []).find((r) => r.id === "chief"),
    [nodeId, snapshot.rolesByNode],
  );

  // Display Metis as the locked role name (never exposing legacy labels)
  const chiefDisplayRoles = useMemo<readonly MetisRoleSpec[]>(() => {
    const base = realChiefRole ?? FALLBACK_CHIEF_ROLE;
    return [{ ...base, id: "chief", name: "Metis" }];
  }, [realChiefRole]);

  const activeProvider =
    pendingConfigSelection?.provider ??
    thread?.activeProvider ??
    snapshot.activeProvider ??
    undefined;
  const activeModel =
    pendingConfigSelection?.model ?? thread?.activeModel ?? undefined;
  const activeEffort =
    pendingConfigSelection?.effort ?? thread?.activeEffort ?? undefined;

  const isRunning =
    chiefState?.status === "running" || chiefState?.status === "rolling_over";

  // Stable synthetic SessionItem keyed by nodeId so composer drafts survive engine rollovers
  const chiefSession = useMemo<SessionItem>(
    () => ({
      id: `chief:${nodeId || "default"}`,
      title: "Metis",
      hostId: nodeId,
      hostName: activeHost?.name ?? "本机",
      isRemote: Boolean(activeHost && !activeHost.isLocal),
      project: "",
      cwd: "",
      branch: "",
      status: isRunning ? "running" : "idle",
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "",
      telemetry: EMPTY_CHIEF_TELEMETRY,
      roleId: "chief",
      roleName: "Metis",
      ...(activeProvider ? { provider: activeProvider } : {}),
      ...(activeModel ? { model: activeModel } : {}),
      ...(activeEffort ? { effort: activeEffort } : {}),
    }),
    [
      activeEffort,
      activeHost,
      activeModel,
      activeProvider,
      isRunning,
      nodeId,
    ],
  );

  const handleRetryLoad = useCallback(() => {
    if (!nodeId) return;
    setInlineNotice(null);
    autoLoadedNodeRef.current = nodeId;
    void bridge.loadChiefState?.(nodeId);
    void bridge.loadChiefTimeline?.(nodeId, { limit: 60 });
  }, [bridge, nodeId]);

  const handleLoadOlder = useCallback(async () => {
    if (!nodeId || loadingOlder || !bridge.loadChiefTimeline) return;
    const earliestSeq = messages[0]?.seq;
    if (typeof earliestSeq !== "number" || earliestSeq <= 1) return;
    const reqNode = nodeId;
    setLoadingOlder(true);
    try {
      await bridge.loadChiefTimeline(reqNode, {
        beforeSeq: earliestSeq,
        limit: 60,
      });
    } finally {
      if (prevNodeIdRef.current === reqNode) {
        setLoadingOlder(false);
      }
    }
  }, [bridge, loadingOlder, messages, nodeId]);

  const handleSend = useCallback(
    async (
      text: string,
      mode: "send" | "queue" | "steer",
      opts?: SendMessageOptions,
    ): Promise<SendMessageResult | void> => {
      if (!nodeId || !bridge.sendChiefMessage) {
        return { ok: false, error: "当前环境暂不支持发送消息至 Metis" };
      }
      if (hostOffline) {
        return { ok: false, error: "当前节点离线，仅支持只读查看历史记录" };
      }
      const reqNode = nodeId;
      setInlineNotice(null);
      const idempotencyKey = `chief-ui-${Date.now()}-${++sendSeqRef.current}`;
      const promptAttachments: Array<
        | {
            readonly type: "image";
            readonly mediaType: string;
            readonly data: string;
            readonly name?: string;
          }
        | {
            readonly type: "file";
            readonly mediaType: string;
            readonly data: string;
            readonly name: string;
          }
      > = [];
      for (const att of opts?.attachments ?? []) {
        if (att.kind === "image" && att.dataBase64) {
          promptAttachments.push({
            type: "image",
            mediaType: att.mediaType || "image/png",
            data: att.dataBase64,
            ...(att.fileName ?? att.label
              ? { name: att.fileName ?? att.label }
              : {}),
          });
        } else if (att.kind === "uploaded_file" && att.dataBase64) {
          promptAttachments.push({
            type: "file",
            mediaType: att.mediaType || "application/octet-stream",
            data: att.dataBase64,
            name: att.fileName ?? att.label ?? "file",
          });
        }
      }
      const res = await bridge.sendChiefMessage(reqNode, {
        text,
        idempotencyKey,
        ...(mode === "queue" || mode === "steer" ? { mode } : {}),
        ...(effectiveViewportHint ? { viewportHint: effectiveViewportHint } : {}),
        ...(promptAttachments.length > 0 ? { attachments: promptAttachments } : {}),
        ...(opts?.resourceLinks ? { resourceLinks: opts.resourceLinks } : {}),
        ...(opts?.contentParts ? { contentParts: opts.contentParts } : {}),
      });
      if (prevNodeIdRef.current !== reqNode) {
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      }
      if (!res.ok) {
        setInlineNotice(res.error ?? "发送失败，请稍后重试");
        return { ok: false, error: res.error };
      }
      requestAnimationFrame(() => {
        if (prevNodeIdRef.current !== reqNode) return;
        const el = streamRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
      return { ok: true };
    },
    [bridge, effectiveViewportHint, hostOffline, nodeId],
  );

  const handleStop = useCallback(() => {
    if (!nodeId) return;
    void bridge.cancelChief?.(nodeId);
  }, [bridge, nodeId]);

  const backingSessionId = thread?.activeSessionId ?? null;
  const chiefQueuedMessages = useMemo(() => {
    if (chiefState?.queuedMessages && chiefState.queuedMessages.length > 0) {
      return chiefState.queuedMessages;
    }
    if (backingSessionId) {
      const backingQueued = snapshot.queuedMessagesBySession?.[backingSessionId];
      if (backingQueued && backingQueued.length > 0) return backingQueued;
    }
    return snapshot.queuedMessagesBySession?.[chiefSession.id] ?? [];
  }, [
    backingSessionId,
    chiefSession.id,
    chiefState?.queuedMessages,
    snapshot.queuedMessagesBySession,
  ]);

  const handleRemoveQueued = useCallback(
    (itemId: string) => {
      if (!itemId) return;
      const targetSid = backingSessionId ?? chiefSession.id;
      void bridge.removeQueuedMessage(targetSid, itemId);
    },
    [backingSessionId, bridge, chiefSession.id],
  );

  const handleSelectModel = useCallback(
    async (provider: string, model: string, effort?: string): Promise<boolean> => {
      if (!nodeId || !bridge.updateChiefConfig) return false;
      if (hostOffline) {
        setInlineNotice("当前节点离线，无法切换模型");
        return false;
      }
      const reqNode = nodeId;
      setInlineNotice(null);
      setPendingConfigSelection({ provider, model, effort });
      const res = await bridge.updateChiefConfig(reqNode, {
        provider,
        model,
        ...(effort !== undefined ? { effort } : {}),
      });
      if (prevNodeIdRef.current !== reqNode) return res.ok;
      if (!res.ok) {
        setPendingConfigSelection(null);
        setInlineNotice(res.error ?? "模型切换失败，请稍后重试");
        return false;
      }
      return true;
    },
    [bridge, hostOffline, nodeId],
  );

  const handleSaveRolePreset = useCallback(
    async (
      displayRole: MetisRoleSpec,
      preset: {
        readonly preferredModel: string;
        readonly effort?: string;
        readonly provider?: string;
      },
    ) => {
      if (!nodeId || !bridge.saveRole) {
        return { ok: false, error: "当前节点不支持保存角色默认配置" };
      }
      const targetRole = realChiefRole ?? displayRole;
      const payload = buildRolePresetSaveInput(targetRole, preset);
      const res = await bridge.saveRole(nodeId, payload);
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    },
    [bridge, nodeId, realChiefRole],
  );

  const handleMarkSeenLivePending = useCallback((id: string) => {
    if (!id) return;
    setSeenLivePendingIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const handleMarkApprovalResolved = useCallback((id: string, label: string) => {
    if (!id) return;
    setResolvedApprovalIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    setResolvedApprovalLabels((prev) => {
      if (prev.get(id) === label) return prev;
      const next = new Map(prev);
      next.set(id, label);
      return next;
    });
  }, []);

  const handleWorkStatusChanged = useCallback((workId: WorkId, nextStatus: string) => {
    setWorkStatusById((prev) =>
      prev[workId] === nextStatus ? prev : { ...prev, [workId]: nextStatus },
    );
  }, []);

  const handleRequestFriction = useCallback((payload: WorkFrictionPayload) => {
    setFrictionError(null);
    setFrictionRequest(payload);
  }, []);

  const handleConfirmFriction = useCallback(
    async (result: WorkFrictionConfirmResult) => {
      if (!frictionRequest || !nodeId || !bridge.performWorkAction) {
        setFrictionError("当前环境暂不支持执行该确认操作");
        return;
      }
      const reqNode = nodeId;
      const effectiveNote =
        frictionRequest.action === "redirect"
          ? result.reason || frictionRequest.note
          : frictionRequest.note;
      setFrictionBusy(true);
      setFrictionError(null);
      try {
        const res = await bridge.performWorkAction(reqNode, {
          workId: frictionRequest.work.id,
          action: frictionRequest.action,
          ...(frictionRequest.toStatus ? { toStatus: frictionRequest.toStatus } : {}),
          ...(effectiveNote ? { note: effectiveNote } : {}),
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
        if (prevNodeIdRef.current !== reqNode) return;
        if (!res.ok) {
          setFrictionError(res.error ?? "执行确认操作失败");
          return;
        }
        const fallbackStatus =
          frictionRequest.action === "compost"
            ? "composted"
            : frictionRequest.action === "supersede"
              ? "superseded"
              : frictionRequest.action === "resolve_conflict" ||
                  frictionRequest.action === "redirect"
                ? "ready"
                : "done";
        const nextStatus = res.result?.work?.status ?? fallbackStatus;
        handleWorkStatusChanged(frictionRequest.work.id, nextStatus);
        if (frictionRequest.action === "resolve_conflict") {
          handleMarkApprovalResolved(`conflict:${frictionRequest.work.id}`, "已解决");
          const matchingConflict =
            snapshot.workByNode?.[reqNode]?.bridge?.pendingInteractions.find(
              (p) =>
                p.kind === "work_conflict" &&
                p.source.workId === frictionRequest.work.id,
            );
          if (matchingConflict) {
            handleMarkApprovalResolved(matchingConflict.id, "已解决");
          }
        }
        setFrictionRequest(null);
        void bridge.loadWorkDigest?.(reqNode);
        void bridge.loadWorkBridge?.(reqNode);
      } finally {
        if (prevNodeIdRef.current === reqNode) {
          setFrictionBusy(false);
        }
      }
    },
    [
      bridge,
      frictionRequest,
      handleMarkApprovalResolved,
      handleWorkStatusChanged,
      nodeId,
      snapshot.workByNode,
    ],
  );

  const handleResizePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      resizeOriginRef.current = { x: e.clientX, width: drawerWidth };
      setIsResizing(true);
      e.currentTarget.setPointerCapture?.(e.pointerId);
    },
    [drawerWidth],
  );

  const handleResizePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!isResizing || !resizeOriginRef.current) return;
      const delta = resizeOriginRef.current.x - e.clientX;
      onChangeDrawerWidth(clampDrawerWidth(resizeOriginRef.current.width + delta));
    },
    [isResizing, onChangeDrawerWidth],
  );

  const handleResizePointerUp = useCallback(() => {
    if (!isResizing) return;
    setIsResizing(false);
    resizeOriginRef.current = null;
  }, [isResizing]);

  const handleStarterPrompt = useCallback((text: string) => {
    setDraftOverride((prev) => ({
      text,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    requestAnimationFrame(() => effectiveComposerRef.current?.focus());
  }, [effectiveComposerRef]);

  const isHidden = presentation === "hidden";
  const isDrawer = presentation === "drawer";
  const isStage = presentation === "stage";
  const nowMs = Date.now();
  const hasStreamError =
    Boolean(chiefState?.error) && messages.length > 0 && viewState === "ready";
  const composerDisabled =
    hostOffline || viewState === "unsupported" || viewState === "loading";

  const statusTone =
    hostOffline
      ? "offline"
      : viewState === "error" || viewState === "unsupported"
        ? "degraded"
        : isRunning
          ? "working"
          : (chiefState?.pendingAttentionCount ?? 0) > 0
            ? "approval"
            : "online";

  const renderMessage = (msg: ChiefMessageDto, prevMsg: ChiefMessageDto | null) => {
    const curBucket = getDateBucketKey(msg.createdAt);
    const prevBucket = prevMsg ? getDateBucketKey(prevMsg.createdAt) : null;
    const showDateDivider = prevBucket !== null && curBucket !== prevBucket;

    const dividerEl = showDateDivider ? (
      <div
        className="chief-date-divider"
        role="separator"
        aria-label={formatDateDivider(msg.createdAt, nowMs)}
        data-testid="chief-date-divider"
      >
        <span>{formatDateDivider(msg.createdAt, nowMs)}</span>
      </div>
    ) : null;

    if (msg.kind === "rollover_marker") {
      return (
        <div key={msg.id} className="chief-entry">
          {dividerEl}
          <div
            className="chief-rollover-marker"
            role="separator"
            data-testid="chief-rollover-marker"
          >
            <span>{formatRolloverLabel(msg)}</span>
          </div>
        </div>
      );
    }

    if (msg.kind === "work_card") {
      const workId =
        typeof msg.meta.workId === "string" && msg.meta.workId.trim()
          ? (msg.meta.workId.trim() as WorkId)
          : undefined;
      return (
        <div key={msg.id} className="chief-entry">
          {dividerEl}
          <ChiefWorkCard
            msg={msg}
            snapshot={snapshot}
            nodeId={nodeId}
            hostOffline={hostOffline}
            resolvedStatus={workId ? workStatusById[workId] : undefined}
            onWorkStatusChanged={handleWorkStatusChanged}
            onOpenWork={onOpenWork}
            onRequestFriction={handleRequestFriction}
          />
        </div>
      );
    }

    if (msg.kind === "delegation_card") {
      return (
        <div key={msg.id} className="chief-entry">
          {dividerEl}
          <ChiefDelegationCard
            msg={msg}
            snapshot={snapshot}
            nodeId={nodeId}
            hostOffline={hostOffline}
            activeDelegations={activeDelegations}
            onOpenSession={onOpenSession}
          />
        </div>
      );
    }

    if (msg.kind === "approval_card") {
      return (
        <div key={msg.id} className="chief-entry">
          {dividerEl}
          <ChiefApprovalCard
            msg={msg}
            snapshot={snapshot}
            nodeId={nodeId}
            hostOffline={hostOffline}
            resolvedIds={resolvedApprovalIds}
            resolvedLabels={resolvedApprovalLabels}
            seenLivePendingIds={seenLivePendingIds}
            onMarkSeenLivePending={handleMarkSeenLivePending}
            onMarkResolved={handleMarkApprovalResolved}
            onOpenSession={onOpenSession}
            onOpenWork={onOpenWork}
            onOpenFile={onOpenFile}
            onRequestFriction={handleRequestFriction}
          />
        </div>
      );
    }

    if (msg.role === "user" || msg.kind === "user") {
      const hint = msg.meta.viewportHint as ChiefViewportHint | undefined;
      return (
        <div key={msg.id} className="chief-entry">
          {dividerEl}
          <article className="chief-msg chief-msg-user" data-testid="chief-msg-user">
            {hint && (
              <div className="chief-msg-context-tag">
                <span>{formatViewportHintLabel(hint)}</span>
              </div>
            )}
            <div className="chief-user-bubble" data-selectable="true">
              <MarkdownBody
                content={msg.contentMd}
                onOpenFile={onOpenFile}
              />
            </div>
          </article>
        </div>
      );
    }

    // Assistant / editorial message
    const assistantItem = chiefMessageToAssistantItem(msg);
    return (
      <div key={msg.id} className="chief-entry">
        {dividerEl}
        <article
          className="chief-msg chief-msg-assistant"
          data-testid="chief-msg-assistant"
          data-selectable="true"
        >
          {assistantItem.blocks && assistantItem.blocks.length > 0 ? (
            <AssistantBlocks
              msg={assistantItem}
              density={readingDensity}
              onSelectSession={onOpenSession}
              onOpenFile={onOpenFile}
            />
          ) : (
            <MarkdownBody
              content={msg.contentMd}
              onOpenFile={onOpenFile}
            />
          )}
        </article>
      </div>
    );
  };

  return (
    <section
      ref={surfaceRef}
      className={`metis-chief-surface ${isStage ? "main-pane is-stage" : ""} ${isDrawer ? "is-drawer" : ""} ${isHidden ? "is-hidden" : ""} ${isResizing ? "is-resizing" : ""}`.trim()}
      style={
        isHidden
          ? { display: "none" }
          : isDrawer
            ? { width: `${clampDrawerWidth(drawerWidth)}px` }
            : undefined
      }
      aria-hidden={isHidden ? true : undefined}
      aria-label="Metis"
      data-testid={isStage ? "main-pane" : "metis-chief-surface"}
      data-chief-surface="true"
      data-presentation={presentation}
      data-chief-state={viewState}
      data-focus-region={isStage ? "stream" : undefined}
    >
      {isDrawer && (
        <div
          className="chief-drawer-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整 Metis 抽屉宽度"
          aria-valuemin={CHIEF_DRAWER_MIN_WIDTH}
          aria-valuemax={CHIEF_DRAWER_MAX_WIDTH}
          aria-valuenow={clampDrawerWidth(drawerWidth)}
          tabIndex={0}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              onChangeDrawerWidth(clampDrawerWidth(drawerWidth + 24));
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              onChangeDrawerWidth(clampDrawerWidth(drawerWidth - 24));
            }
          }}
          data-testid="chief-drawer-resize-handle"
        />
      )}

      {/* Single Restrained Surface Header */}
      <header className={`chief-header ${isDrawer ? "is-drawer" : "is-stage"}`}>
        <div className="chief-header-left">
          <span className={`chief-identity-dot tone-${statusTone}`} aria-hidden="true" />
          <span className="chief-identity-title">Metis</span>
          {activeHost && !activeHost.isLocal && (
            <span className="chief-host-tag" title={activeHost.name}>
              <Server size={10} aria-hidden="true" />
              <span>{activeHost.name}</span>
            </span>
          )}
          {chiefState?.status === "rolling_over" && !liveTurn && (
            <span className="chief-status-label" data-testid="chief-status-running">
              正在衔接上下文…
            </span>
          )}
        </div>

        <div className="chief-header-right">
          {memorySlot ?? (
            <MetisChiefMemoryPopover
              nodeId={nodeId}
              chiefState={chiefState}
              hostOffline={hostOffline}
              presentation={presentation}
              open={memoryOpen}
              onOpenChange={(next) => {
                setMemoryOpen(next);
                if (next) onOpenMemory?.();
              }}
              onOpenWork={onOpenWork}
              onOpenSession={onOpenSession}
            />
          )}
          {isDrawer && (
            <>
              <button
                type="button"
                className="chief-expand-btn"
                onClick={onExpandToStage}
                aria-label="展开主舞台"
                title="展开主舞台 (g m)"
                data-testid="chief-expand-stage-btn"
              >
                <Maximize2 size={12} aria-hidden="true" />
                <span>展开主舞台</span>
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={() => {
                  const prior = priorFocusRef?.current ?? null;
                  onCloseDrawer();
                  if (prior && typeof prior.focus === "function" && prior.isConnected) {
                    requestAnimationFrame(() => prior.focus({ preventScroll: true }));
                  }
                }}
                aria-label="收起 Metis 抽屉"
                title="收起 (Esc)"
                data-testid="chief-drawer-close-btn"
              >
                <X size={14} />
              </button>
            </>
          )}
        </div>
      </header>

      {/* Calm Offline / Reconnecting Strip (keeps cached timeline read-only) */}
      {hostOffline && (
        <div
          className="chief-strip-banner is-offline"
          role="status"
          data-testid="chief-offline-banner"
        >
          <span className="chief-strip-copy">
            <WifiOff size={13} aria-hidden="true" />
            <span>
              节点「{activeHost?.name ?? nodeId}」暂不可达，以下记录以只读缓存保留，恢复连接后自动同步。
            </span>
          </span>
          {onReconnectHost && nodeId && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              onClick={() => onReconnectHost(nodeId)}
              data-testid="chief-reconnect-btn"
            >
              <RefreshCw size={11} aria-hidden="true" />
              <span>重新连接</span>
            </button>
          )}
        </div>
      )}

      {/* Inline Error Retry Notice when history already exists */}
      {hasStreamError && (
        <div
          className="chief-strip-banner is-error"
          role="alert"
          data-testid="chief-inline-error"
        >
          <span className="chief-strip-copy">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{chiefState?.error ?? "同步对话记录时遇到异常。"}</span>
          </span>
          <button
            type="button"
            className="work-btn work-btn-xs work-btn-secondary"
            onClick={handleRetryLoad}
            data-testid="chief-retry-btn"
          >
            <RefreshCw size={11} aria-hidden="true" />
            <span>重试</span>
          </button>
        </div>
      )}

      {inlineNotice && !hasStreamError && (
        <div className="chief-strip-banner is-notice" role="status">
          <span className="chief-strip-copy">{inlineNotice}</span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            onClick={() => setInlineNotice(null)}
            aria-label="关闭提示"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Single Primary Scroll Stream */}
      <div
        ref={streamRef}
        className="chief-stream"
        tabIndex={-1}
        data-select-scope="conversation"
        data-testid="chief-stream"
        onScroll={(e) => {
          if (presentation !== "hidden") {
            scrollTopByModeRef.current[presentation] = e.currentTarget.scrollTop;
          }
        }}
      >
        <div className={`chief-column ${isStage ? "is-stage" : "is-drawer"}`}>
          {viewState === "unsupported" ? (
            <div
              className="chief-state-panel"
              data-testid="chief-unsupported-state"
            >
              <Server size={20} className="chief-state-icon" aria-hidden="true" />
              <h2 className="chief-state-title">当前节点暂不支持 Metis</h2>
              <p className="chief-state-desc">
                远端节点「{activeHost?.name ?? nodeId}」的宿主版本尚未包含 Metis 连续对话能力，升级宿主服务后即可开启。
              </p>
            </div>
          ) : viewState === "loading" ? (
            <div
              className="chief-loading-skeleton"
              role="status"
              aria-live="polite"
              aria-label="正在同步 Metis 对话…"
              data-testid="chief-loading-state"
            >
              <div className="chief-skeleton-line wide" />
              <div className="chief-skeleton-line mid" />
              <div className="chief-skeleton-block" />
              <div className="chief-skeleton-line short" />
            </div>
          ) : viewState === "error" ? (
            <div className="chief-state-panel" data-testid="chief-error-state">
              <AlertTriangle
                size={20}
                className="chief-state-icon tone-danger"
                aria-hidden="true"
              />
              <h2 className="chief-state-title">未能载入 Metis 对话</h2>
              <p className="chief-state-desc">
                {chiefState?.error ?? "与节点同步状态时发生异常，请重试。"}
              </p>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                onClick={handleRetryLoad}
                data-testid="chief-error-retry-btn"
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>重新载入</span>
              </button>
            </div>
          ) : viewState === "offline" && messages.length === 0 ? (
            <div className="chief-state-panel" data-testid="chief-offline-empty">
              <WifiOff size={20} className="chief-state-icon" aria-hidden="true" />
              <h2 className="chief-state-title">暂无离线缓存记录</h2>
              <p className="chief-state-desc">
                当前节点离线，连接恢复后会自动拉取最近的对话与事项脉络。
              </p>
            </div>
          ) : viewState === "empty" ? (
            <div className="chief-empty-welcome" data-testid="chief-empty-state">
              <div className="chief-welcome-emblem" aria-hidden="true">
                <Compass size={20} />
              </div>
              <h1 className="chief-welcome-title">我是 Metis（墨提斯）</h1>
              <p className="chief-welcome-desc">
                我会陪你理清跨工作区的脉络、跟踪长期事项，并在需要动手时将任务交给对应角色处理。随时说说你现在想推进什么。
              </p>
              <div className="chief-starter-grid">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    className="chief-starter-btn"
                    onClick={() => handleStarterPrompt(item.text)}
                    data-testid="chief-starter-prompt"
                  >
                    <Sparkles size={12} className="chief-starter-icon" aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              {chiefState?.hasMoreBefore && (
                <div className="chief-load-older-wrap">
                  <button
                    type="button"
                    className="chief-load-older-btn"
                    disabled={loadingOlder || hostOffline}
                    onClick={() => void handleLoadOlder()}
                    data-testid="chief-load-older-btn"
                  >
                    {loadingOlder ? "载入中…" : "加载更早对话"}
                  </button>
                </div>
              )}

              <div className="chief-messages">
                {messages.map((msg, idx) =>
                  renderMessage(msg, idx > 0 ? messages[idx - 1]! : null),
                )}
              </div>

              {liveTurn ? (
                <article
                  className="chief-msg chief-msg-assistant is-streaming"
                  data-testid="chief-live-turn"
                >
                  {liveTurn.contentMd.trim().length > 0 ? (
                    <>
                      {liveThinkingText && liveThinkingOpen && (
                        <div
                          id={liveThinkingPanelId}
                          className="chief-live-thinking-panel"
                          data-testid="chief-live-thinking-content"
                        >
                          <div className="chief-live-thinking-head">
                            <button
                              type="button"
                              className="chief-thinking-toggle is-open"
                              aria-expanded={true}
                              aria-controls={liveThinkingPanelId}
                              title="收起思考内容"
                              onClick={() => setLiveThinkingOpen(false)}
                              data-testid="chief-live-thinking-toggle"
                            >
                              <span>收起思路</span>
                              <ChevronRight
                                size={11}
                                className="chief-thinking-toggle-chevron"
                                aria-hidden="true"
                              />
                            </button>
                          </div>
                          <MarkdownBody
                            content={liveThinkingText}
                            compact
                            streaming={liveTurn.status === "running"}
                            onOpenFile={onOpenFile}
                          />
                        </div>
                      )}
                      <MarkdownBody
                        content={liveTurn.contentMd}
                        streaming={liveTurn.status === "running"}
                        onOpenFile={onOpenFile}
                      />
                    </>
                  ) : (
                    <>
                      <div
                        className="chief-live-status"
                        data-testid="chief-live-status"
                      >
                        <span className="chief-live-dot" aria-hidden="true" />
                        <span className="chief-live-status-text">
                          {liveTurn.status === "rolling_over"
                            ? "正在平稳衔接上下文…"
                            : liveTurn.status === "awaiting_approval"
                              ? "等待你的确认…"
                              : "正在整理思路…"}
                        </span>
                        {liveThinkingText && (
                          <button
                            type="button"
                            className={`chief-thinking-toggle${liveThinkingOpen ? " is-open" : ""}`}
                            aria-expanded={liveThinkingOpen}
                            aria-controls={
                              liveThinkingOpen ? liveThinkingPanelId : undefined
                            }
                            title={
                              liveThinkingOpen ? "收起思考内容" : "展开查看思考内容"
                            }
                            onClick={() => setLiveThinkingOpen((prev) => !prev)}
                            data-testid="chief-live-thinking-toggle"
                          >
                            <span>
                              {liveThinkingOpen ? "收起思路" : "查看思路"}
                            </span>
                            <ChevronRight
                              size={11}
                              className="chief-thinking-toggle-chevron"
                              aria-hidden="true"
                            />
                          </button>
                        )}
                      </div>
                      {liveThinkingText && liveThinkingOpen && (
                        <div
                          id={liveThinkingPanelId}
                          className="chief-live-thinking-panel"
                          data-testid="chief-live-thinking-content"
                        >
                          <MarkdownBody
                            content={liveThinkingText}
                            compact
                            streaming={liveTurn.status === "running"}
                            onOpenFile={onOpenFile}
                          />
                        </div>
                      )}
                    </>
                  )}
                </article>
              ) : (
                chiefState?.status === "running" && (
                  <article
                    className="chief-msg chief-msg-assistant is-streaming"
                    data-testid="chief-live-turn"
                  >
                    <div
                      className="chief-live-status"
                      data-testid="chief-live-status"
                    >
                      <span className="chief-live-dot" aria-hidden="true" />
                      <span className="chief-live-status-text">
                        正在整理思路…
                      </span>
                    </div>
                  </article>
                )
              )}

              {isStage && visibleActiveDelegations.length > 0 && (
                <div
                  className="chief-delegations-strip"
                  aria-label="进行中的委派"
                  data-testid="chief-active-delegations"
                >
                  <span className="chief-delegations-label">进行中</span>
                  <div className="chief-delegations-list">
                    {visibleActiveDelegations.map((d) => {
                      const chipTone = statusToneForString(d.status);
                      const chipPulsing = chipTone === "working";
                      return (
                        <button
                          key={d.childSessionId}
                          type="button"
                          className="chief-delegation-chip"
                          onClick={() => onOpenSession(d.childSessionId)}
                        >
                          <span
                            className={`chief-card-dot tone-${chipTone}${chipPulsing ? " is-pulsing" : ""}`}
                            aria-hidden="true"
                          />
                          <span>{d.title || d.roleName || d.childSessionId}</span>
                          {d.workspace && (
                            <span className="chief-delegation-ws mono">
                              {d.workspace}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Composer Dock with Dismissible Foreground Viewport Context Pill */}
      <div className={`chief-composer-dock ${isStage ? "is-stage" : "is-drawer"}`}>
        <div className={`chief-composer-inner ${isStage ? "is-stage" : "is-drawer"}`}>
          {showViewportPill && viewportHint && (
            <div
              className="chief-viewport-pill"
              role="status"
              data-testid="chief-viewport-pill"
            >
              <span className="chief-viewport-pill-text">
                当前视野：{formatViewportHintLabel(viewportHint)}
              </span>
              <button
                type="button"
                className="chief-viewport-pill-dismiss"
                onClick={() => {
                  setDismissedHintKey(hintKey);
                }}
                aria-label="本轮不附带当前视野"
                title="本轮不附带当前视野（按 Mod+Shift+C 切换全局视野附带）"
                data-testid="chief-viewport-pill-dismiss"
              >
                <X size={11} />
              </button>
            </div>
          )}

          <FloatingComposer
            session={chiefSession}
            disabled={composerDisabled}
            isLiveMode={snapshot.isLiveMode}
            modelsLoaded={hostHydration?.modelsLoaded ?? true}
            hostOnline={!hostOffline}
            hasGlobalError={Boolean(snapshot.lastError)}
            onSend={handleSend}
            onStop={handleStop}
            queuedMessages={chiefQueuedMessages}
            onRemoveQueued={handleRemoveQueued}
            draftOverride={draftOverride}
            onDraftConsumed={() => setDraftOverride(null)}
            onOpenFile={onOpenFile}
            availableCommands={[]}
            textareaRef={effectiveComposerRef}
            onOpenModelSettings={onOpenModelSettings}
            activeModels={models}
            configurableProviders={providers}
            effortByModel={snapshot.effortByModel}
            activeProvider={activeProvider}
            onSelectModel={handleSelectModel}
            placeholder={
              hostOffline
                ? "节点离线，恢复连接后可继续对话…"
                : isDrawer
                  ? "与 Metis 对话…（Esc 收起）"
                  : "与 Metis 说说你想推进的事…"
            }
            roles={chiefDisplayRoles}
            onSaveRolePreset={bridge.saveRole ? handleSaveRolePreset : undefined}
            onOpenRoleSettings={onOpenRoleSettings}
          />
        </div>
      </div>

      {frictionRequest && (
        <WorkFrictionConfirm
          key={`${frictionRequest.work.id}:${frictionRequest.action}`}
          request={frictionRequest}
          busy={frictionBusy}
          error={frictionError}
          onCancel={() => {
            if (!frictionBusy) {
              setFrictionRequest(null);
              setFrictionError(null);
            }
          }}
          onConfirm={(res) => void handleConfirmFriction(res)}
        />
      )}
    </section>
  );
}
