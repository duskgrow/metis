import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Compass,
  PanelRightClose,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import { isAcpProvider, isAcpSessionId } from "../bridge/electron-acp";
import { createMarkdownImageResolver } from "../bridge/markdown-image-resolver";
import type {
  OpenFileReferenceOptions,
  ParsedFileReference,
} from "../bridge/path-utils";
import {
  FALLBACK_METIS_PLATFORM_COMMANDS,
  slashCommandCacheKeyForSession,
} from "../bridge/slash-commands";
import type {
  ConfigurableProviderInfo,
  HostHydrationState,
  MaterializedSessionModelSelection,
  MessageItem,
  ModelCatalogEntry,
  PermissionMode,
  QueuedMessageItem,
  ReadingDensity,
  ScopedErrorEntry,
  SendMessageOptions,
  SendMessageResult,
  SessionItem,
  SlashCommandDescriptor,
  WorkspaceEntry,
} from "../bridge/types";
import { AssistantBlocks, SystemContextRow } from "./AssistantBlocks";
import { AssistantArtifactsBar, ReceiptCard } from "./ConversationPane";
import { DeliverablesCard } from "./DeliverablesCard";
import { FloatingComposer } from "./FloatingComposer";
import { detectPrimaryTextLang, MarkdownBody } from "./MarkdownBody";
import {
  ImageLightbox,
  SessionMediaAttachmentGrid,
  type LightboxImage,
} from "./MediaAttachments";
import { resolveEffort } from "./ModelEffortPicker";
import type { SettingsTab } from "./SettingsModal";
import {
  CompactionDivider,
  CompactionInProgressLine,
  StreamNoticeCard,
} from "./StreamStatusItems";
import {
  prepareUserMessageParts,
  UserMessageContentParts,
} from "./UserMessageContentParts";
import { resolveCoordinatorSessionId } from "./bridge-view-utils";

export interface CoPilotExternalPrompt {
  readonly text: string;
  readonly seq: number;
}

export interface CoPilotDockProps {
  readonly nodeId: string;
  readonly hostName?: string;
  readonly isRemoteHost?: boolean;
  readonly hostOffline: boolean;
  readonly hostOnline?: boolean;
  readonly isLiveMode?: boolean;
  readonly hostHydration?: HostHydrationState;
  readonly hasGlobalError?: boolean;
  readonly readingDensity?: ReadingDensity;
  readonly activeProvider?: string;
  readonly scopedErrors?: readonly ScopedErrorEntry[];
  readonly workspaces: readonly string[];
  readonly hostWorkspaces: readonly WorkspaceEntry[];
  readonly coordinatorSessions: Readonly<Record<string, string>>;
  readonly sessions: readonly SessionItem[];
  readonly messagesBySession: Readonly<Record<string, MessageItem[]>>;
  readonly queuedMessagesBySession?: Readonly<
    Record<string, readonly QueuedMessageItem[]>
  >;
  readonly commandsBySessionKey?: Readonly<
    Record<string, readonly SlashCommandDescriptor[]>
  >;
  readonly models: readonly ModelCatalogEntry[];
  readonly providers: readonly ConfigurableProviderInfo[];
  readonly effortByModel: Readonly<Record<string, string>>;
  readonly pendingCount: number;
  readonly clusterCount: number;
  readonly standaloneCount: number;
  readonly scopeKey: string;
  readonly externalPrompt?: CoPilotExternalPrompt | null;
  readonly onChangeScopeKey: (nextScopeKey: string) => void;
  readonly onClose: () => void;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onOpenFile?: (
    target: ParsedFileReference,
    options?: OpenFileReferenceOptions,
  ) => void;
  readonly onOpenSettings?: (tab?: SettingsTab, provider?: string) => void;
  readonly onOpenModelSettings?: (provider?: string) => void;
  readonly onAbortSession?: (sessionId: string) => void;
  readonly onCoordinatorUpdated?: () => Promise<void> | void;
}

interface PendingCoPilotModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
}

interface EngineSwitchPromptState {
  readonly sessionId: string;
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
  readonly fallbackMessage: string;
}

const MIN_DOCK_WIDTH = 310;
const MAX_DOCK_WIDTH = 520;
const DEFAULT_DOCK_WIDTH = 368;

function scopeMapKey(nodeId: string, scopeKey: string): string {
  return `${nodeId}:${scopeKey}`;
}

function resolveSessionEngineKey(session: SessionItem): string {
  if (isAcpProvider(session.provider)) {
    return session.provider!;
  }
  if (isAcpSessionId(session.id)) {
    const driver = session.id.slice("acp-".length).split("-")[0]?.trim();
    return driver ? `acp:${driver}` : "acp";
  }
  return "dsh";
}

function resolveProviderEngineKey(provider: string): string {
  return isAcpProvider(provider) ? provider : "dsh";
}

function isCrossEngineModelSwitch(
  session: SessionItem,
  targetProvider: string,
): boolean {
  return (
    resolveSessionEngineKey(session) !==
    resolveProviderEngineKey(targetProvider)
  );
}

function findLatestScopedSessionError(
  entries: readonly ScopedErrorEntry[] | undefined,
  sessionId: string,
): string | null {
  if (!entries || entries.length === 0) return null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (
      entry &&
      entry.sessionId === sessionId &&
      (entry.scope === "action" || entry.scope === "session") &&
      entry.message.trim().length > 0
    ) {
      return entry.message;
    }
  }
  return null;
}

function hasAssistantRenderableBody(msg: MessageItem): boolean {
  if (msg.content.trim().length > 0) return true;
  if (msg.thinking && msg.thinking.trim().length > 0) return true;
  if (msg.blocks && msg.blocks.length > 0) return true;
  if (
    (msg.toolCalls && msg.toolCalls.length > 0) ||
    (msg.tools && msg.tools.length > 0)
  ) {
    return true;
  }
  if (msg.mediaAttachments && msg.mediaAttachments.length > 0) return true;
  if (msg.codeSnippet && msg.codeSnippet.trim().length > 0) return true;
  if (msg.deliverables) return true;
  if (msg.artifacts && msg.artifacts.length > 0) return true;
  return false;
}

function resolveAssistantLangSample(msg: MessageItem): string {
  if (msg.blocks && msg.blocks.length > 0) {
    const parts: string[] = [];
    for (const blk of msg.blocks) {
      if (blk.kind === "text" && blk.text) parts.push(blk.text);
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return msg.content;
}

function resolveNoticeAuthTarget(
  session: SessionItem,
): { readonly nodeId: string; readonly engineId: string } | null {
  const engineId = session.provider?.startsWith("acp:")
    ? session.provider.slice("acp:".length).trim()
    : session.id.startsWith("acp-")
      ? (session.id.slice("acp-".length).split("-")[0]?.trim() ?? "")
      : "";
  return engineId ? { nodeId: session.hostId, engineId } : null;
}

export function CoPilotDock({
  nodeId,
  hostName,
  isRemoteHost = false,
  hostOffline,
  hostOnline,
  isLiveMode = false,
  hostHydration,
  hasGlobalError = false,
  readingDensity = "standard",
  activeProvider,
  scopedErrors,
  workspaces,
  hostWorkspaces,
  coordinatorSessions,
  sessions,
  messagesBySession,
  queuedMessagesBySession,
  commandsBySessionKey,
  models,
  providers,
  effortByModel,
  pendingCount,
  clusterCount,
  standaloneCount,
  scopeKey,
  externalPrompt = null,
  onChangeScopeKey,
  onClose,
  onOpenSession,
  onOpenFile,
  onOpenSettings,
  onOpenModelSettings,
  onAbortSession,
  onCoordinatorUpdated,
}: CoPilotDockProps) {
  const { bridge, snapshot } = useMetisBridge();
  const handleEnsureSubagentLoaded = useCallback(
    (childSessionId: string) => {
      void bridge.ensureSessionMessagesLoaded?.(childSessionId);
    },
    [bridge],
  );

  const [dockWidth, setDockWidth] = useState(DEFAULT_DOCK_WIDTH);
  const [sending, setSending] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [engineSwitchPrompt, setEngineSwitchPrompt] =
    useState<EngineSwitchPromptState | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(
    null,
  );
  const [localSessionByScope, setLocalSessionByScope] = useState<
    Record<string, string>
  >({});
  const [pendingModelByScope, setPendingModelByScope] = useState<
    Record<string, PendingCoPilotModelSelection>
  >({});
  const [pendingPermissionByScope, setPendingPermissionByScope] = useState<
    Record<string, PermissionMode>
  >({});
  const [pendingRoleByScope, setPendingRoleByScope] = useState<
    Record<string, string>
  >({});

  const mountedRef = useRef(true);
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;
  const scopeKeyRef = useRef(scopeKey);
  const opSeqRef = useRef(0);
  const activeSendOpRef = useRef<number | null>(null);
  const activeRotateOpRef = useRef<number | null>(null);
  const lastExternalSeqRef = useRef(0);
  const streamEndRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const pendingModelByScopeRef = useRef(pendingModelByScope);
  pendingModelByScopeRef.current = pendingModelByScope;
  const pendingPermissionByScopeRef = useRef(pendingPermissionByScope);
  pendingPermissionByScopeRef.current = pendingPermissionByScope;
  const pendingRoleByScopeRef = useRef(pendingRoleByScope);
  pendingRoleByScopeRef.current = pendingRoleByScope;
  const scopedErrorsRef = useRef(scopedErrors);
  scopedErrorsRef.current = scopedErrors;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (dragCleanupRef.current) {
        dragCleanupRef.current();
        dragCleanupRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setEngineSwitchPrompt(null);
    setError(null);
    setLightboxImage(null);
  }, [nodeId]);

  const scopeOptions = useMemo(() => {
    const names = new Set<string>();
    for (const ws of workspaces) {
      if (ws.trim()) names.add(ws.trim());
    }
    for (const entry of hostWorkspaces) {
      if (entry.project.trim()) names.add(entry.project.trim());
    }
    const items: Array<{ readonly key: string; readonly label: string }> = [
      { key: "global", label: "全局规划助手" },
    ];
    for (const name of [...names].sort()) {
      items.push({ key: `workspace:${name}`, label: `${name} 专属规划` });
    }
    return items;
  }, [hostWorkspaces, workspaces]);

  const effectiveScopeKey = scopeOptions.some((o) => o.key === scopeKey)
    ? scopeKey
    : "global";
  scopeKeyRef.current = effectiveScopeKey;
  const activeScopeMapKey = scopeMapKey(nodeId, effectiveScopeKey);

  useEffect(() => {
    opSeqRef.current += 1;
    activeSendOpRef.current = null;
    activeRotateOpRef.current = null;
    setSending(false);
    setRotating(false);
    setError(null);
    setEngineSwitchPrompt(null);
  }, [effectiveScopeKey, nodeId]);

  const activeScopeWorkspaceName = effectiveScopeKey.startsWith("workspace:")
    ? effectiveScopeKey.slice("workspace:".length)
    : null;

  const coordSessionId = useMemo(() => {
    const localOverride = localSessionByScope[activeScopeMapKey];
    if (localOverride) return localOverride;
    return resolveCoordinatorSessionId(
      coordinatorSessions,
      effectiveScopeKey,
      nodeId,
    );
  }, [
    activeScopeMapKey,
    coordinatorSessions,
    effectiveScopeKey,
    localSessionByScope,
    nodeId,
  ]);

  const coordSession = useMemo(
    () =>
      coordSessionId
        ? (sessions.find((s) => s.id === coordSessionId && !s.archived) ?? null)
        : null,
    [coordSessionId, sessions],
  );
  const coordSessionIdRef = useRef<string | null>(coordSession?.id ?? null);
  coordSessionIdRef.current = coordSession?.id ?? null;

  useEffect(() => {
    setEngineSwitchPrompt((cur) =>
      cur && cur.sessionId !== coordSession?.id ? null : cur,
    );
  }, [coordSession?.id]);

  const defaultHostModel = useMemo<PendingCoPilotModelSelection | null>(() => {
    const configured = models.filter((m) => m.configured);
    const pick =
      (activeProvider
        ? configured.find((m) => m.provider === activeProvider)
        : undefined) ??
      configured[0] ??
      models[0] ??
      null;
    if (!pick) {
      return activeProvider ? { provider: activeProvider, model: "" } : null;
    }
    const resolvedEffort = resolveEffort(pick, effortByModel);
    return {
      provider: pick.provider,
      model: pick.id,
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    };
  }, [activeProvider, effortByModel, models]);

  const defaultHostModelRef = useRef(defaultHostModel);
  defaultHostModelRef.current = defaultHostModel;

  const pendingModelForScope =
    pendingModelByScope[activeScopeMapKey] ?? defaultHostModel;
  const pendingPermissionForScope =
    pendingPermissionByScope[activeScopeMapKey] ?? "default";
  const pendingRoleForScope = pendingRoleByScope[activeScopeMapKey];
  const nodeRoles = snapshot?.rolesByNode?.[nodeId];

  const matchedScopeWorkspace = useMemo(() => {
    if (activeScopeWorkspaceName) {
      const matched = hostWorkspaces.find(
        (w) =>
          w.project.toLowerCase() === activeScopeWorkspaceName.toLowerCase() ||
          w.cwd.endsWith(`/${activeScopeWorkspaceName}`) ||
          w.cwd.endsWith(`\\${activeScopeWorkspaceName}`),
      );
      if (matched) return matched;
    }
    return hostWorkspaces[0];
  }, [activeScopeWorkspaceName, hostWorkspaces]);

  const syntheticDraftSession = useMemo<SessionItem>(() => {
    const project =
      activeScopeWorkspaceName ??
      matchedScopeWorkspace?.project ??
      workspaces[0] ??
      hostName ??
      "工作区";
    const cwd = matchedScopeWorkspace?.cwd ?? "";
    const branch = matchedScopeWorkspace?.branch ?? "";
    const provider =
      pendingModelForScope?.provider || activeProvider || undefined;
    const model = pendingModelForScope?.model || undefined;
    const effort = pendingModelForScope?.effort || undefined;
    const resolvedHostName = hostName?.trim() || nodeId || "本机";
    return {
      id: `draft:copilot:${nodeId}:${effectiveScopeKey}`,
      isDraft: true,
      title: "规划助手",
      hostId: nodeId,
      hostName: resolvedHostName,
      isRemote: isRemoteHost,
      project,
      ...(matchedScopeWorkspace?.id
        ? { workspaceId: matchedScopeWorkspace.id }
        : {}),
      cwd,
      branch,
      status: "idle",
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "刚刚",
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      permissionPreset: pendingPermissionForScope,
      ...(pendingRoleForScope ? { roleId: pendingRoleForScope } : {}),
      ...(pendingRoleForScope && nodeRoles
        ? (() => {
            const matched = nodeRoles.find((r) => r.id === pendingRoleForScope);
            return matched ? { roleName: matched.name } : {};
          })()
        : {}),
      telemetry: {
        hostName: resolvedHostName,
        branch,
        mcpConnected: 0,
        backgroundJobs: 0,
        tokPerSec: 0,
        cacheHitPct: 0,
        contextPct: 0,
        contextTokens: "",
      },
    };
  }, [
    activeProvider,
    activeScopeWorkspaceName,
    effectiveScopeKey,
    hostName,
    isRemoteHost,
    matchedScopeWorkspace?.branch,
    matchedScopeWorkspace?.cwd,
    matchedScopeWorkspace?.id,
    matchedScopeWorkspace?.project,
    nodeId,
    pendingModelForScope?.effort,
    pendingModelForScope?.model,
    pendingModelForScope?.provider,
    pendingPermissionForScope,
    pendingRoleForScope,
    nodeRoles,
    workspaces,
  ]);

  const effectiveSession = coordSession ?? syntheticDraftSession;
  const effectiveHostOnline = hostOnline ?? !hostOffline;

  const handleOpenCoPilotFile = useMemo(() => {
    if (!onOpenFile) return undefined;
    const baseCwd = effectiveSession.cwd?.trim() || undefined;
    return (target: ParsedFileReference) => {
      onOpenFile(target, baseCwd ? { baseCwd } : undefined);
    };
  }, [onOpenFile, effectiveSession.cwd]);

  const copilotImageResolver = useMemo(
    () =>
      createMarkdownImageResolver({
        bridge,
        nodeId: effectiveSession.hostId,
        workspaceCwd: effectiveSession.cwd || undefined,
        sessionId: coordSession?.id,
      }),
    [bridge, effectiveSession.hostId, effectiveSession.cwd, coordSession?.id],
  );

  const messages = useMemo(
    () => (coordSession ? (messagesBySession[coordSession.id] ?? []) : []),
    [coordSession, messagesBySession],
  );

  const queuedMessages = useMemo(
    () =>
      coordSession ? (queuedMessagesBySession?.[coordSession.id] ?? []) : [],
    [coordSession, queuedMessagesBySession],
  );

  const availableCommands = useMemo(
    () =>
      commandsBySessionKey?.[
        slashCommandCacheKeyForSession(effectiveSession, activeProvider)
      ] ?? FALLBACK_METIS_PLATFORM_COMMANDS,
    [activeProvider, commandsBySessionKey, effectiveSession],
  );

  const lastMessage = messages[messages.length - 1];
  const scrollSignal = `${messages.length}:${lastMessage?.id ?? ""}:${lastMessage?.content.length ?? 0}:${lastMessage?.blocks?.length ?? 0}:${lastMessage?.toolCalls?.length ?? 0}`;

  useEffect(() => {
    if (typeof streamEndRef.current?.scrollIntoView === "function") {
      streamEndRef.current.scrollIntoView({ block: "end" });
    }
  }, [scrollSignal]);

  const resolveWorkspaceIdForScope = useCallback((): string | undefined => {
    return matchedScopeWorkspace?.id;
  }, [matchedScopeWorkspace?.id]);

  const resolveEffectiveModelSelection = useCallback(
    (
      targetNodeId: string,
      targetScopeKey: string,
      override?: MaterializedSessionModelSelection,
    ): MaterializedSessionModelSelection | undefined => {
      if (
        override &&
        (override.provider?.trim() ||
          override.model?.trim() ||
          override.effort?.trim())
      ) {
        return {
          ...(override.provider?.trim()
            ? { provider: override.provider.trim() }
            : {}),
          ...(override.model?.trim() ? { model: override.model.trim() } : {}),
          ...(override.effort?.trim()
            ? { effort: override.effort.trim() }
            : {}),
        };
      }
      const targetMapKey = scopeMapKey(targetNodeId, targetScopeKey);
      const pending = pendingModelByScopeRef.current[targetMapKey];
      if (pending && (pending.provider || pending.model)) {
        return {
          ...(pending.provider ? { provider: pending.provider } : {}),
          ...(pending.model ? { model: pending.model } : {}),
          ...(pending.effort ? { effort: pending.effort } : {}),
        };
      }
      if (
        coordSession &&
        coordSession.hostId === targetNodeId &&
        (coordSession.provider || coordSession.model)
      ) {
        return {
          ...(coordSession.provider ? { provider: coordSession.provider } : {}),
          ...(coordSession.model ? { model: coordSession.model } : {}),
          ...(coordSession.effort ? { effort: coordSession.effort } : {}),
        };
      }
      const def = defaultHostModelRef.current;
      if (def && (def.provider || def.model)) {
        return {
          ...(def.provider ? { provider: def.provider } : {}),
          ...(def.model ? { model: def.model } : {}),
          ...(def.effort ? { effort: def.effort } : {}),
        };
      }
      return undefined;
    },
    [coordSession],
  );

  const ensureCoordinatorSession = useCallback(
    async (opts?: {
      readonly rotate?: boolean;
      readonly expectedSeq?: number;
      readonly modelSelection?: MaterializedSessionModelSelection;
      readonly suppressErrorState?: boolean;
    }): Promise<{
      readonly sessionId: string | null;
      readonly materialized?: boolean;
      readonly error?: string;
    }> => {
      const targetNodeId = nodeIdRef.current;
      const targetScopeKey = scopeKeyRef.current;
      const targetMapKey = scopeMapKey(targetNodeId, targetScopeKey);
      const expectedSeq = opts?.expectedSeq ?? opSeqRef.current;
      const isStale = (): boolean =>
        !mountedRef.current ||
        nodeIdRef.current !== targetNodeId ||
        scopeKeyRef.current !== targetScopeKey ||
        opSeqRef.current !== expectedSeq;

      if (!targetNodeId || hostOffline) {
        return { sessionId: null, error: "当前节点离线，无法创建规划助手对话" };
      }
      if (
        !opts?.rotate &&
        coordSession &&
        !coordSession.isDraft &&
        !coordSession.id.startsWith("draft:")
      ) {
        return { sessionId: coordSession.id, materialized: false };
      }

      const workspaceId = resolveWorkspaceIdForScope();
      const baseModelSelection = resolveEffectiveModelSelection(
        targetNodeId,
        targetScopeKey,
        opts?.modelSelection,
      );
      const pendingRoleId = pendingRoleByScopeRef.current[targetMapKey];
      const modelSelection = pendingRoleId
        ? { ...(baseModelSelection ?? {}), roleId: pendingRoleId }
        : baseModelSelection;
      let createdSessionId: string | null = null;
      if (bridge.createMaterializedSession) {
        createdSessionId = await bridge.createMaterializedSession(
          targetNodeId,
          workspaceId,
          modelSelection,
        );
      } else {
        const created = await bridge.createSession(targetNodeId, workspaceId);
        createdSessionId =
          created && !created.isDraft && !created.id.startsWith("draft:")
            ? created.id
            : null;
      }
      if (isStale()) return { sessionId: null };
      if (!createdSessionId || createdSessionId.startsWith("draft:")) {
        const errMsg = "无法创建规划助手对话，请检查当前节点连接状态";
        if (!opts?.suppressErrorState) setError(errMsg);
        return { sessionId: null, error: errMsg };
      }

      const pendingPerm = pendingPermissionByScopeRef.current[targetMapKey];
      if (pendingPerm && pendingPerm !== "default") {
        let permRes: { ok: boolean; error?: string } | void;
        try {
          permRes = await bridge.setPermissionMode(
            createdSessionId,
            pendingPerm,
          );
        } catch (err) {
          if (isStale()) return { sessionId: null };
          const errMsg =
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : `无法设置权限模式 (${pendingPerm})，已取消发送`;
          if (!opts?.suppressErrorState) setError(errMsg);
          return { sessionId: null, error: errMsg };
        }
        if (isStale()) return { sessionId: null };
        if (permRes && permRes.ok === false) {
          const errMsg =
            permRes.error ?? `无法设置权限模式 (${pendingPerm})，已取消发送`;
          if (!opts?.suppressErrorState) setError(errMsg);
          return { sessionId: null, error: errMsg };
        }
      }

      if (bridge.setWorkCoordinator) {
        const res = await bridge.setWorkCoordinator(targetNodeId, {
          scopeKey: targetScopeKey,
          sessionId: createdSessionId,
          rotate: opts?.rotate === true,
        });
        if (isStale()) {
          return { sessionId: null };
        }
        if (!res.ok) {
          const errMsg = res.error ?? "绑定规划助手对话失败";
          if (!opts?.suppressErrorState) setError(errMsg);
          return { sessionId: null, error: errMsg };
        }
      }
      setLocalSessionByScope((prev) => ({
        ...prev,
        [targetMapKey]: createdSessionId,
      }));
      void onCoordinatorUpdated?.();
      return { sessionId: createdSessionId, materialized: true };
    },
    [
      bridge,
      coordSession,
      hostOffline,
      onCoordinatorUpdated,
      resolveEffectiveModelSelection,
      resolveWorkspaceIdForScope,
    ],
  );

  const dispatchPrompt = useCallback(
    async (
      rawText: string,
      mode: "send" | "queue" | "steer" = "send",
      opts?: SendMessageOptions,
      source: "composer" | "external" = "external",
    ): Promise<SendMessageResult | void> => {
      const text = rawText.trim();
      const hasStructuredPayload = Boolean(
        opts?.attachments?.length ||
          opts?.contentParts?.length ||
          opts?.resourceLinks?.length,
      );
      if (!text && !hasStructuredPayload) return;
      if (hostOffline) {
        return { ok: false, error: "当前节点离线，重连后可继续发送" };
      }
      const isRotatingNow = rotating || activeRotateOpRef.current !== null;
      const isSendingNow = sending || activeSendOpRef.current !== null;
      if (isSendingNow || isRotatingNow) {
        const busyMsg = isRotatingNow
          ? "正在切换新窗口，请稍候再发"
          : "上一条消息正在发送，请稍候";
        if (source !== "composer" || hasGlobalError) {
          setError(busyMsg);
        }
        return { ok: false, error: busyMsg };
      }
      const targetNodeId = nodeIdRef.current;
      const targetScopeKey = scopeKeyRef.current;
      const seq = (opSeqRef.current += 1);
      const isCurrent = (): boolean =>
        mountedRef.current &&
        nodeIdRef.current === targetNodeId &&
        scopeKeyRef.current === targetScopeKey &&
        opSeqRef.current === seq;
      activeSendOpRef.current = seq;
      setSending(true);
      setError(null);
      setEngineSwitchPrompt(null);
      let justMaterialized = false;
      try {
        const ensured = await ensureCoordinatorSession({
          expectedSeq: seq,
          suppressErrorState: source === "composer" && !hasGlobalError,
        });
        if (!isCurrent()) {
          return undefined;
        }
        if (!ensured.sessionId) {
          const errMsg =
            ensured.error ?? "无法创建规划助手对话，请检查当前节点连接状态";
          if (source !== "composer" || hasGlobalError) {
            setError(errMsg);
          }
          return { ok: false, error: errMsg };
        }
        justMaterialized = ensured.materialized === true;
        if (typeof bridge.sendMessage === "function") {
          const sendRes = await bridge.sendMessage(ensured.sessionId, text, {
            ...opts,
            mode,
          });
          if (!isCurrent()) return undefined;
          if (sendRes && sendRes.ok === false) {
            const errMsg = sendRes.error ?? "发送给规划助手失败";
            if (justMaterialized || source !== "composer" || hasGlobalError) {
              setError(errMsg);
            }
            return { ok: false, error: errMsg };
          }
          return sendRes ?? { ok: true };
        }
        await bridge.sendPrompt(ensured.sessionId, text, mode);
        if (!isCurrent()) return undefined;
        return { ok: true };
      } catch (err) {
        if (isCurrent()) {
          const errMsg =
            err instanceof Error ? err.message : "发送给规划助手失败";
          if (justMaterialized || source !== "composer" || hasGlobalError) {
            setError(errMsg);
          }
          return { ok: false, error: errMsg };
        }
        return undefined;
      } finally {
        if (activeSendOpRef.current === seq) {
          activeSendOpRef.current = null;
          if (mountedRef.current) {
            setSending(false);
          }
        }
      }
    },
    [
      bridge,
      ensureCoordinatorSession,
      hasGlobalError,
      hostOffline,
      rotating,
      sending,
    ],
  );

  // Accept prompt forwarded from Control Room quick capture bar
  useEffect(() => {
    if (!externalPrompt || externalPrompt.seq <= lastExternalSeqRef.current) {
      return;
    }
    lastExternalSeqRef.current = externalPrompt.seq;
    if (externalPrompt.text.trim().length > 0) {
      void dispatchPrompt(externalPrompt.text, "send", undefined, "external");
    }
  }, [dispatchPrompt, externalPrompt]);

  const handleRefreshCleanWindow = useCallback(
    async (modelOverride?: MaterializedSessionModelSelection) => {
      if (
        hostOffline ||
        sending ||
        rotating ||
        activeSendOpRef.current !== null ||
        activeRotateOpRef.current !== null
      ) {
        return;
      }
      const targetNodeId = nodeIdRef.current;
      const targetScopeKey = scopeKeyRef.current;
      const targetMapKey = scopeMapKey(targetNodeId, targetScopeKey);
      const seq = (opSeqRef.current += 1);
      const isCurrent = (): boolean =>
        mountedRef.current &&
        nodeIdRef.current === targetNodeId &&
        scopeKeyRef.current === targetScopeKey &&
        opSeqRef.current === seq;
      activeRotateOpRef.current = seq;
      setRotating(true);
      setError(null);
      setEngineSwitchPrompt(null);
      try {
        const ensured = await ensureCoordinatorSession({
          rotate: true,
          expectedSeq: seq,
          modelSelection: modelOverride,
        });
        if (!isCurrent()) {
          return;
        }
        if (ensured.sessionId) {
          if (modelOverride?.provider && modelOverride?.model) {
            const nextSelection: PendingCoPilotModelSelection = {
              provider: modelOverride.provider,
              model: modelOverride.model,
              ...(modelOverride.effort
                ? { effort: modelOverride.effort }
                : {}),
            };
            pendingModelByScopeRef.current = {
              ...pendingModelByScopeRef.current,
              [targetMapKey]: nextSelection,
            };
            setPendingModelByScope((prev) => ({
              ...prev,
              [targetMapKey]: nextSelection,
            }));
          }
          return;
        }
        if (
          !modelOverride &&
          coordSession &&
          !coordSession.isDraft &&
          !coordSession.id.startsWith("draft:")
        ) {
          if (typeof bridge.sendMessage === "function") {
            const compactRes = await bridge.sendMessage(
              coordSession.id,
              "/compact",
              { mode: "send" },
            );
            if (isCurrent() && compactRes && compactRes.ok === false) {
              setError(compactRes.error ?? ensured.error ?? "刷新窗口失败");
            }
          } else {
            await bridge.sendPrompt(coordSession.id, "/compact", "send");
          }
        }
      } catch (err) {
        if (isCurrent()) {
          setError(err instanceof Error ? err.message : "刷新窗口失败");
        }
      } finally {
        if (activeRotateOpRef.current === seq) {
          activeRotateOpRef.current = null;
          if (mountedRef.current) {
            setRotating(false);
          }
        }
      }
    },
    [
      bridge,
      coordSession,
      ensureCoordinatorSession,
      hostOffline,
      rotating,
      sending,
    ],
  );

  const handleCompactContext = useCallback(async () => {
    if (
      !coordSession ||
      coordSession.isDraft ||
      coordSession.id.startsWith("draft:") ||
      hostOffline
    ) {
      return;
    }
    const targetNodeId = nodeIdRef.current;
    const targetScopeKey = scopeKeyRef.current;
    const seq = opSeqRef.current;
    const isStillSame = (): boolean =>
      mountedRef.current &&
      nodeIdRef.current === targetNodeId &&
      scopeKeyRef.current === targetScopeKey &&
      opSeqRef.current === seq;
    setError(null);
    try {
      if (typeof bridge.sendMessage === "function") {
        const res = await bridge.sendMessage(coordSession.id, "/compact", {
          mode: "send",
        });
        if (isStillSame() && res && res.ok === false) {
          setError(res.error ?? "压缩上下文失败");
        }
      } else {
        await bridge.sendPrompt(coordSession.id, "/compact", "send");
      }
    } catch (err) {
      if (isStillSame()) {
        setError(err instanceof Error ? err.message : "压缩上下文失败");
      }
    }
  }, [bridge, coordSession, hostOffline]);

  const handleSelectModel = useCallback(
    async (
      provider: string,
      model: string,
      effort?: string,
    ): Promise<boolean> => {
      const targetNodeId = nodeIdRef.current;
      const targetScopeKey = scopeKeyRef.current;
      const targetMapKey = scopeMapKey(targetNodeId, targetScopeKey);
      const nextSelection: PendingCoPilotModelSelection = {
        provider,
        model,
        ...(effort ? { effort } : {}),
      };

      // Pre-materialization: strictly update local scope selection.
      // NEVER call bridge.selectModel(..., undefined), which would mutate state.activeSessionId!
      if (!coordSession) {
        setError(null);
        setEngineSwitchPrompt(null);
        pendingModelByScopeRef.current = {
          ...pendingModelByScopeRef.current,
          [targetMapKey]: nextSelection,
        };
        setPendingModelByScope((prev) => ({
          ...prev,
          [targetMapKey]: nextSelection,
        }));
        return true;
      }

      const targetSessionId = coordSession.id;
      const crossEngine = isCrossEngineModelSwitch(coordSession, provider);
      setError(null);
      setEngineSwitchPrompt(null);
      let ok = false;
      let thrownMsg: string | null = null;
      try {
        ok = await bridge.selectModel(
          targetNodeId,
          provider,
          model,
          effort,
          targetSessionId,
        );
      } catch (err) {
        ok = false;
        thrownMsg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : "切换模型失败，请检查当前节点连接状态";
      }
      if (
        !mountedRef.current ||
        nodeIdRef.current !== targetNodeId ||
        scopeKeyRef.current !== targetScopeKey ||
        coordSessionIdRef.current !== targetSessionId
      ) {
        return ok;
      }
      if (ok === false) {
        if (crossEngine) {
          setEngineSwitchPrompt({
            sessionId: targetSessionId,
            provider,
            model,
            ...(effort ? { effort } : {}),
            fallbackMessage: "当前会话无法直接切换底层引擎",
          });
        } else {
          const latestScoped = findLatestScopedSessionError(
            scopedErrorsRef.current,
            targetSessionId,
          );
          setError(
            thrownMsg ??
              latestScoped ??
              "切换模型失败，请检查模型配置或节点连接状态",
          );
        }
        return false;
      }
      pendingModelByScopeRef.current = {
        ...pendingModelByScopeRef.current,
        [targetMapKey]: nextSelection,
      };
      setPendingModelByScope((prev) => ({
        ...prev,
        [targetMapKey]: nextSelection,
      }));
      return true;
    },
    [bridge, coordSession],
  );

  const handlePermissionModeChange = useCallback(
    (mode: PermissionMode) => {
      const targetNodeId = nodeIdRef.current;
      const targetScopeKey = scopeKeyRef.current;
      const targetMapKey = scopeMapKey(targetNodeId, targetScopeKey);
      pendingPermissionByScopeRef.current = {
        ...pendingPermissionByScopeRef.current,
        [targetMapKey]: mode,
      };
      setPendingPermissionByScope((prev) => ({
        ...prev,
        [targetMapKey]: mode,
      }));
      if (coordSession && !coordSession.isDraft) {
        void bridge.setPermissionMode(coordSession.id, mode);
      }
    },
    [bridge, coordSession],
  );

  const handleRoleChange = useCallback((roleId: string) => {
    const targetNodeId = nodeIdRef.current;
    const targetScopeKey = scopeKeyRef.current;
    const targetMapKey = scopeMapKey(targetNodeId, targetScopeKey);
    pendingRoleByScopeRef.current = {
      ...pendingRoleByScopeRef.current,
      [targetMapKey]: roleId,
    };
    setPendingRoleByScope((prev) => ({
      ...prev,
      [targetMapKey]: roleId,
    }));
  }, []);

  const handleStopSession = useCallback(() => {
    if (!coordSession) return;
    if (onAbortSession) {
      onAbortSession(coordSession.id);
    } else {
      void bridge.stopSession(coordSession.id);
    }
  }, [bridge, coordSession, onAbortSession]);

  const effectiveOnOpenModelSettings = useMemo(
    () =>
      onOpenModelSettings ??
      (onOpenSettings
        ? (provider?: string) => onOpenSettings("models", provider)
        : undefined),
    [onOpenModelSettings, onOpenSettings],
  );

  const activeEngineSwitchPrompt =
    engineSwitchPrompt && engineSwitchPrompt.sessionId === coordSession?.id
      ? engineSwitchPrompt
      : null;

  const engineSwitchErrorText = useMemo(() => {
    if (!activeEngineSwitchPrompt) return null;
    return (
      findLatestScopedSessionError(
        scopedErrors,
        activeEngineSwitchPrompt.sessionId,
      ) ?? activeEngineSwitchPrompt.fallbackMessage
    );
  }, [activeEngineSwitchPrompt, scopedErrors]);

  const handleResizeMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = dockWidth;
    const onMove = (moveEv: MouseEvent) => {
      const delta = startX - moveEv.clientX;
      const clamped = Math.max(
        MIN_DOCK_WIDTH,
        Math.min(MAX_DOCK_WIDTH, startW + delta),
      );
      setDockWidth(clamped);
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
  };

  const isZeroWorks =
    clusterCount === 0 && standaloneCount === 0 && pendingCount === 0;
  const starterPrompts = activeScopeWorkspaceName
    ? isZeroWorks
      ? [
          `帮我拆解 ${activeScopeWorkspaceName} 的第一个可执行事项`,
          `基于 ${activeScopeWorkspaceName} 当前状态，规划下一步推进目标`,
          `把 ${activeScopeWorkspaceName} 里的现有对话整理成结构化事项`,
        ]
      : [
          `梳理 ${activeScopeWorkspaceName} 当前需要优先推进的事项`,
          `检查 ${activeScopeWorkspaceName} 是否有未处理的阻塞项`,
          `帮我拆解一个新目标并建立清晰的先后顺序`,
        ]
    : isZeroWorks
      ? [
          "帮我把当前想法拆解成清晰的可执行事项",
          "结合我的工作区，规划接下来最值得推进的目标",
          "把现有独立对话整理成可长期追踪的事项",
        ]
      : [
          "梳理当前最需要我优先处理的阻塞项",
          "总结跨目录关联事项的推进状态",
          "把独立推进中的零散事项排个优先级",
        ];

  const composerPlaceholder = activeScopeWorkspaceName
    ? `向 ${activeScopeWorkspaceName} 规划助手提问或布置整理任务…`
    : "向全局规划助手提问、拆解事项或排定顺序…";

  return (
    <aside
      className="bridge-copilot-dock"
      style={{ width: `${dockWidth}px` }}
      aria-label="规划助手"
      data-testid="bridge-copilot-dock"
    >
      <div
        className="bridge-copilot-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整规划助手宽度"
        onMouseDown={handleResizeMouseDown}
      />

      <div className="bridge-copilot-head">
        <div className="bridge-copilot-title-wrap">
          <Compass
            size={14}
            className="bridge-copilot-icon"
            aria-hidden="true"
          />
          <span className="bridge-copilot-title">规划助手</span>
        </div>

        <div className="bridge-copilot-head-actions">
          <button
            type="button"
            className="bridge-copilot-header-btn"
            disabled={hostOffline || sending || rotating}
            onClick={() => void handleRefreshCleanWindow()}
            title="新开一个干净的规划助手对话窗口"
            aria-label="刷新干净窗口"
            data-testid="copilot-refresh-window-btn"
          >
            <RefreshCw
              size={11}
              className={rotating ? "spin" : ""}
              aria-hidden="true"
            />
            <span>{rotating ? "切换中…" : "刷新干净窗口"}</span>
          </button>
          {coordSession && onOpenSession && (
            <button
              type="button"
              className="bridge-copilot-expand-btn"
              onClick={() => onOpenSession(coordSession.id)}
              title="在完整对话页中打开此规划对话"
              data-testid="copilot-open-full-session"
            >
              <span>放大到对话页</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="work-icon-btn"
            onClick={onClose}
            aria-label="收起规划助手"
            title="收起规划助手"
          >
            <PanelRightClose size={14} />
          </button>
        </div>
      </div>

      {/* Scope selector */}
      <div className="bridge-copilot-scope-bar">
        <select
          className="bridge-copilot-scope-select"
          aria-label="选择规划范围"
          value={effectiveScopeKey}
          onChange={(e) => {
            opSeqRef.current += 1;
            setError(null);
            setEngineSwitchPrompt(null);
            onChangeScopeKey(e.target.value);
          }}
          data-testid="copilot-scope-select"
        >
          {scopeOptions.map((opt) => (
            <option key={opt.key} value={opt.key}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {/* Real Metis conversation stream */}
      <div className="bridge-copilot-stream" data-testid="copilot-stream">
        {messages.length === 0 ? (
          <div className="bridge-copilot-welcome">
            <div className="bridge-copilot-welcome-head">
              <Sparkles size={13} aria-hidden="true" />
              <span>
                {activeScopeWorkspaceName
                  ? `${activeScopeWorkspaceName} 专属规划对话已就绪`
                  : "全局规划助手已就绪"}
              </span>
            </div>
            <p className="bridge-copilot-welcome-desc">
              直接询问跨空间依赖、拆解目标、整理待办优先级，所有改动都会实时同步到左侧控制室。
            </p>
            <div className="bridge-copilot-starters">
              {starterPrompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="bridge-copilot-starter-btn"
                  disabled={hostOffline || sending || rotating}
                  onClick={() =>
                    void dispatchPrompt(prompt, "send", undefined, "external")
                  }
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="bridge-copilot-messages">
            {messages.map((msg) => {
              if (msg.receipt) {
                return (
                  <div key={msg.renderKey ?? msg.id}>
                    <ReceiptCard
                      receipt={msg.receipt}
                      timestamp={msg.timestamp}
                      density={readingDensity}
                    />
                  </div>
                );
              }
              if (msg.compaction) {
                return (
                  <div key={msg.renderKey ?? msg.id}>
                    <CompactionDivider record={msg.compaction} />
                  </div>
                );
              }
              if (msg.systemContext) {
                return (
                  <div key={msg.renderKey ?? msg.id}>
                    {msg.systemContext.severity ? (
                      <StreamNoticeCard
                        note={msg.systemContext}
                        timestamp={msg.timestamp}
                        canRetryCommand={!hostOffline && !sending && !rotating}
                        authTarget={resolveNoticeAuthTarget(effectiveSession)}
                        hostOffline={hostOffline}
                        onRetryCommand={(cmd) =>
                          void dispatchPrompt(cmd, "send", undefined, "external")
                        }
                        onOpenExternalUrl={
                          bridge.openExternalUrl
                            ? (url) => {
                                void bridge.openExternalUrl!(url);
                              }
                            : undefined
                        }
                      />
                    ) : (
                      <SystemContextRow
                        note={msg.systemContext}
                        density={readingDensity}
                      />
                    )}
                  </div>
                );
              }
              if (msg.role === "user") {
                const preparedParts = prepareUserMessageParts(msg);
                const userTextSample = preparedParts.hasStructuredParts
                  ? preparedParts.displayParts
                      .filter(
                        (p): p is { type: "text"; text: string } =>
                          p.type === "text" && p.text.length > 0,
                      )
                      .map((p) => p.text)
                      .join("\n")
                  : msg.content;
                const userLang = detectPrimaryTextLang(userTextSample);
                return (
                  <div key={msg.renderKey ?? msg.id} className="msg-user-wrap">
                    <div className="msg-user-box">
                      <div
                        className="msg-user-card"
                        lang={userLang}
                        data-message-id={msg.id}
                        data-message-role="user"
                      >
                        {preparedParts.hasStructuredParts ? (
                          <>
                            <UserMessageContentParts
                              parts={preparedParts.displayParts}
                              mediaByReceiptId={preparedParts.mediaByReceiptId}
                              hostId={effectiveSession.hostId}
                              sessionId={effectiveSession.id}
                              lang={userLang}
                              loadAttachment={bridge.getSessionAttachment}
                              onOpenLightbox={setLightboxImage}
                              onOpenFile={handleOpenCoPilotFile}
                              onOpenMediaFile={handleOpenCoPilotFile}
                              resolveImageSrc={copilotImageResolver}
                            />
                            {preparedParts.remainingMediaAttachments.length >
                              0 && (
                              <SessionMediaAttachmentGrid
                                attachments={
                                  preparedParts.remainingMediaAttachments
                                }
                                hostId={effectiveSession.hostId}
                                sessionId={effectiveSession.id}
                                loadAttachment={bridge.getSessionAttachment}
                                onOpenLightbox={setLightboxImage}
                                onOpenFile={handleOpenCoPilotFile}
                              />
                            )}
                          </>
                        ) : (
                          <>
                            {msg.mediaAttachments &&
                              msg.mediaAttachments.length > 0 && (
                                <SessionMediaAttachmentGrid
                                  attachments={msg.mediaAttachments}
                                  hostId={effectiveSession.hostId}
                                  sessionId={effectiveSession.id}
                                  loadAttachment={bridge.getSessionAttachment}
                                  onOpenLightbox={setLightboxImage}
                                  onOpenFile={handleOpenCoPilotFile}
                                />
                              )}
                            {msg.content.length > 0 && (
                              <MarkdownBody
                                content={msg.content}
                                compact
                                lang={userLang}
                                onOpenFile={handleOpenCoPilotFile}
                                resolveImageSrc={copilotImageResolver}
                              />
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              }

              const assistantLang = detectPrimaryTextLang(
                resolveAssistantLangSample(msg),
              );
              const showStreamingFallback =
                msg.streaming === true && !hasAssistantRenderableBody(msg);

              return (
                <article
                  key={msg.renderKey ?? msg.id}
                  className="msg-assistant bridge-copilot-assistant-msg"
                  lang={assistantLang}
                  data-message-id={msg.id}
                  data-message-role="assistant"
                >
                  <AssistantBlocks
                    msg={msg}
                    density={readingDensity}
                    messagesBySession={messagesBySession}
                    onSelectSession={onOpenSession}
                    onEnsureSubagentLoaded={handleEnsureSubagentLoaded}
                    onOpenFile={handleOpenCoPilotFile}
                    resolveImageSrc={copilotImageResolver}
                  />
                  {showStreamingFallback && (
                    <span className="work-muted-hint">正在整理回复…</span>
                  )}
                  {msg.mediaAttachments &&
                    msg.mediaAttachments.length > 0 &&
                    coordSession && (
                      <SessionMediaAttachmentGrid
                        attachments={msg.mediaAttachments}
                        hostId={coordSession.hostId}
                        sessionId={coordSession.id}
                        loadAttachment={bridge.getSessionAttachment}
                        onOpenLightbox={setLightboxImage}
                        onOpenFile={handleOpenCoPilotFile}
                      />
                    )}
                  {msg.codeSnippet && !msg.content.includes("```") && (
                    <pre className="msg-code mono">{msg.codeSnippet}</pre>
                  )}
                  {msg.deliverables && (
                    <DeliverablesCard
                      deliverables={msg.deliverables}
                      density={readingDensity}
                    />
                  )}
                  {msg.artifacts &&
                    msg.artifacts.length > 0 &&
                    coordSession && (
                      <AssistantArtifactsBar
                        sessionId={coordSession.id}
                        artifacts={msg.artifacts}
                      />
                    )}
                </article>
              );
            })}
            {coordSession?.activeCompaction && (
              <CompactionInProgressLine active={coordSession.activeCompaction} />
            )}
            <div ref={streamEndRef} />
          </div>
        )}
      </div>

      {activeEngineSwitchPrompt && engineSwitchErrorText && (
        <div
          className="bridge-copilot-engine-banner"
          role="alert"
          data-testid="copilot-engine-switch-banner"
        >
          <div className="bridge-copilot-engine-banner-copy">
            <AlertCircle size={13} aria-hidden="true" />
            <span>{engineSwitchErrorText}</span>
          </div>
          <div className="bridge-copilot-engine-banner-actions">
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={hostOffline || sending || rotating}
              onClick={() =>
                void handleRefreshCleanWindow({
                  provider: activeEngineSwitchPrompt.provider,
                  model: activeEngineSwitchPrompt.model,
                  ...(activeEngineSwitchPrompt.effort
                    ? { effort: activeEngineSwitchPrompt.effort }
                    : {}),
                })
              }
              data-testid="copilot-rotate-with-model-btn"
            >
              <RefreshCw
                size={11}
                className={rotating ? "spin" : ""}
                aria-hidden="true"
              />
              <span>{rotating ? "切换中…" : "用该模型新开干净窗口"}</span>
            </button>
            <button
              type="button"
              className="work-icon-btn"
              aria-label="关闭提示"
              title="关闭提示"
              onClick={() => setEngineSwitchPrompt(null)}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {error && (
        <div
          className="bridge-copilot-error"
          role="alert"
          data-testid="copilot-error-banner"
        >
          <span>{error}</span>
          <button
            type="button"
            className="work-icon-btn"
            aria-label="关闭提示"
            title="关闭提示"
            onClick={() => setError(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Real Metis FloatingComposer (+ ModelPicker, EffortPicker, SessionTelemetryStrip) */}
      <div className="bridge-copilot-composer-wrap">
        <FloatingComposer
          session={effectiveSession}
          disabled={hostOffline}
          isLiveMode={isLiveMode}
          modelsLoaded={hostHydration?.modelsLoaded ?? !isLiveMode}
          hostOnline={effectiveHostOnline}
          hasGlobalError={hasGlobalError}
          placeholder={composerPlaceholder}
          onSend={(text, mode, opts) =>
            dispatchPrompt(text, mode, opts, "composer")
          }
          onStop={handleStopSession}
          queuedMessages={queuedMessages}
          onRemoveQueued={
            coordSession
              ? (itemId) =>
                  void bridge.removeQueuedMessage(coordSession.id, itemId)
              : undefined
          }
          availableCommands={availableCommands}
          onOpenFile={handleOpenCoPilotFile}
          onOpenModelSettings={effectiveOnOpenModelSettings}
          onCompactContext={
            coordSession ? () => void handleCompactContext() : undefined
          }
          activeModels={models}
          configurableProviders={providers}
          effortByModel={effortByModel}
          activeProvider={effectiveSession.provider ?? activeProvider}
          onSelectModel={handleSelectModel}
          onPermissionModeChange={handlePermissionModeChange}
          roles={nodeRoles}
          onSelectRole={handleRoleChange}
          onOpenRoleSettings={
            onOpenSettings ? () => onOpenSettings("roles") : undefined
          }
          onRevokeSessionGrant={
            coordSession && bridge.revokeSessionGrant
              ? (grantId) => bridge.revokeSessionGrant!(coordSession.id, grantId)
              : undefined
          }
          onSetConfigOption={
            coordSession && bridge.setSessionConfigOption
              ? (configId, value) =>
                  bridge.setSessionConfigOption!(
                    coordSession.id,
                    configId,
                    value,
                  )
              : undefined
          }
        />
      </div>

      <ImageLightbox
        item={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />
    </aside>
  );
}
