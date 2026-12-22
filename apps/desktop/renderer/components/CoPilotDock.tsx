import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  ArrowUpRight,
  Compass,
  PanelRightClose,
  RefreshCw,
  Send,
  Sparkles,
  Square,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  ConfigurableProviderInfo,
  MessageItem,
  ModelCatalogEntry,
  SessionItem,
  WorkspaceEntry,
} from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import { MarkdownBody } from "./MarkdownBody";
import { EffortPicker, ModelPicker } from "./ModelEffortPicker";
import type { SettingsTab } from "./SettingsModal";
import { resolveCoordinatorSessionId } from "./bridge-view-utils";

export interface CoPilotExternalPrompt {
  readonly text: string;
  readonly seq: number;
}

export interface CoPilotDockProps {
  readonly nodeId: string;
  readonly hostOffline: boolean;
  readonly workspaces: readonly string[];
  readonly hostWorkspaces: readonly WorkspaceEntry[];
  readonly coordinatorSessions: Readonly<Record<string, string>>;
  readonly sessions: readonly SessionItem[];
  readonly messagesBySession: Readonly<Record<string, MessageItem[]>>;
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
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly onOpenSettings?: (tab?: SettingsTab, provider?: string) => void;
  readonly onCoordinatorUpdated?: () => Promise<void> | void;
}

const MIN_DOCK_WIDTH = 310;
const MAX_DOCK_WIDTH = 520;
const DEFAULT_DOCK_WIDTH = 368;

function extractMessageDisplayText(msg: MessageItem): string {
  if (msg.content && msg.content.trim().length > 0) return msg.content;
  const blocks = msg.blocks ?? msg.committedBlocks ?? [];
  const textParts = blocks
    .filter((b): b is { kind: "text"; text: string } => b.kind === "text")
    .map((b) => b.text.trim())
    .filter(Boolean);
  if (textParts.length > 0) return textParts.join("\n\n");
  if (msg.systemContext) {
    return `${msg.systemContext.label}：${msg.systemContext.detail}`;
  }
  return "";
}

export function CoPilotDock({
  nodeId,
  hostOffline,
  workspaces,
  hostWorkspaces,
  coordinatorSessions,
  sessions,
  messagesBySession,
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
  onCoordinatorUpdated,
}: CoPilotDockProps) {
  const { bridge } = useMetisBridge();

  const [dockWidth, setDockWidth] = useState(DEFAULT_DOCK_WIDTH);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [contextPopOpen, setContextPopOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localSessionByScope, setLocalSessionByScope] = useState<
    Record<string, string>
  >({});

  useRegisterOverlay(contextPopOpen);

  const mountedRef = useRef(true);
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;
  const scopeKeyRef = useRef(scopeKey);
  const opSeqRef = useRef(0);
  const lastExternalSeqRef = useRef(0);
  const contextPopRef = useRef<HTMLDivElement | null>(null);
  const streamEndRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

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
    setLocalSessionByScope({});
    setContextPopOpen(false);
  }, [nodeId]);

  useEffect(() => {
    if (!contextPopOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        contextPopRef.current &&
        !contextPopRef.current.contains(e.target as Node)
      ) {
        setContextPopOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setContextPopOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [contextPopOpen]);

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

  useEffect(() => {
    opSeqRef.current += 1;
    setSending(false);
    setRotating(false);
    setError(null);
  }, [effectiveScopeKey, nodeId]);

  const activeScopeWorkspaceName = effectiveScopeKey.startsWith("workspace:")
    ? effectiveScopeKey.slice("workspace:".length)
    : null;

  const coordSessionId = useMemo(() => {
    const localOverride = localSessionByScope[effectiveScopeKey];
    if (localOverride) return localOverride;
    return resolveCoordinatorSessionId(
      coordinatorSessions,
      effectiveScopeKey,
      nodeId,
    );
  }, [coordinatorSessions, effectiveScopeKey, localSessionByScope, nodeId]);

  const coordSession = useMemo(
    () =>
      coordSessionId
        ? (sessions.find((s) => s.id === coordSessionId && !s.archived) ?? null)
        : null,
    [coordSessionId, sessions],
  );

  const messages = useMemo(
    () => (coordSession ? (messagesBySession[coordSession.id] ?? []) : []),
    [coordSession, messagesBySession],
  );

  const visibleMessages = useMemo(
    () =>
      messages.filter((m) => {
        if (m.receipt) return false;
        return extractMessageDisplayText(m).length > 0 || m.streaming === true;
      }),
    [messages],
  );

  useEffect(() => {
    if (typeof streamEndRef.current?.scrollIntoView === "function") {
      streamEndRef.current.scrollIntoView({ block: "end" });
    }
  }, [visibleMessages.length]);

  const resolveWorkspaceIdForScope = useCallback((): string | undefined => {
    if (activeScopeWorkspaceName) {
      const matched = hostWorkspaces.find(
        (w) =>
          w.project.toLowerCase() === activeScopeWorkspaceName.toLowerCase() ||
          w.cwd.endsWith(`/${activeScopeWorkspaceName}`) ||
          w.cwd.endsWith(`\\${activeScopeWorkspaceName}`),
      );
      if (matched) return matched.id;
    }
    return hostWorkspaces[0]?.id;
  }, [activeScopeWorkspaceName, hostWorkspaces]);

  const ensureCoordinatorSession = useCallback(
    async (opts?: {
      readonly rotate?: boolean;
      readonly expectedSeq?: number;
    }): Promise<string | null> => {
      const targetNodeId = nodeIdRef.current;
      const targetScopeKey = scopeKeyRef.current;
      const expectedSeq = opts?.expectedSeq ?? opSeqRef.current;
      const isStale = (): boolean =>
        !mountedRef.current ||
        nodeIdRef.current !== targetNodeId ||
        scopeKeyRef.current !== targetScopeKey ||
        opSeqRef.current !== expectedSeq;

      if (!targetNodeId || hostOffline) return null;
      if (
        !opts?.rotate &&
        coordSession &&
        !coordSession.isDraft &&
        !coordSession.id.startsWith("draft:")
      ) {
        return coordSession.id;
      }
      const workspaceId = resolveWorkspaceIdForScope();
      let createdSessionId: string | null = null;
      if (bridge.createMaterializedSession) {
        createdSessionId = await bridge.createMaterializedSession(
          targetNodeId,
          workspaceId,
        );
      } else {
        const created = await bridge.createSession(targetNodeId, workspaceId);
        createdSessionId =
          created && !created.isDraft && !created.id.startsWith("draft:")
            ? created.id
            : null;
      }
      if (isStale()) return null;
      if (!createdSessionId || createdSessionId.startsWith("draft:")) {
        setError("无法创建规划助手对话，请检查当前节点连接状态");
        return null;
      }
      if (bridge.setWorkCoordinator) {
        const res = await bridge.setWorkCoordinator(targetNodeId, {
          scopeKey: targetScopeKey,
          sessionId: createdSessionId,
          rotate: opts?.rotate === true,
        });
        if (isStale()) {
          return null;
        }
        if (!res.ok) {
          setError(res.error ?? "绑定规划助手对话失败");
          return null;
        }
      }
      setLocalSessionByScope((prev) => ({
        ...prev,
        [targetScopeKey]: createdSessionId,
      }));
      void onCoordinatorUpdated?.();
      return createdSessionId;
    },
    [
      bridge,
      coordSession,
      hostOffline,
      onCoordinatorUpdated,
      resolveWorkspaceIdForScope,
    ],
  );

  const dispatchPrompt = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || hostOffline || sending) return;
      const targetNodeId = nodeIdRef.current;
      const targetScopeKey = scopeKeyRef.current;
      const seq = (opSeqRef.current += 1);
      const isCurrent = (): boolean =>
        mountedRef.current &&
        nodeIdRef.current === targetNodeId &&
        scopeKeyRef.current === targetScopeKey &&
        opSeqRef.current === seq;
      setSending(true);
      setError(null);
      try {
        const sid = await ensureCoordinatorSession({ expectedSeq: seq });
        if (!isCurrent()) {
          return;
        }
        if (!sid) return;
        await bridge.sendPrompt(sid, text, "send");
        if (isCurrent()) {
          setDraft("");
        }
      } catch (err) {
        if (isCurrent()) {
          setError(err instanceof Error ? err.message : "发送给规划助手失败");
        }
      } finally {
        if (isCurrent()) {
          setSending(false);
        }
      }
    },
    [bridge, ensureCoordinatorSession, hostOffline, sending],
  );

  // Accept prompt forwarded from Control Room quick capture bar
  useEffect(() => {
    if (!externalPrompt || externalPrompt.seq <= lastExternalSeqRef.current) {
      return;
    }
    lastExternalSeqRef.current = externalPrompt.seq;
    if (externalPrompt.text.trim().length > 0) {
      void dispatchPrompt(externalPrompt.text);
    }
  }, [dispatchPrompt, externalPrompt]);

  const handleRefreshCleanWindow = async () => {
    if (hostOffline || rotating) return;
    const targetNodeId = nodeIdRef.current;
    const targetScopeKey = scopeKeyRef.current;
    const seq = (opSeqRef.current += 1);
    const isCurrent = (): boolean =>
      mountedRef.current &&
      nodeIdRef.current === targetNodeId &&
      scopeKeyRef.current === targetScopeKey &&
      opSeqRef.current === seq;
    setRotating(true);
    setError(null);
    setContextPopOpen(false);
    try {
      const sid = await ensureCoordinatorSession({
        rotate: true,
        expectedSeq: seq,
      });
      if (!isCurrent()) {
        return;
      }
      if (!sid && coordSession && !coordSession.id.startsWith("draft:")) {
        await bridge.sendPrompt(coordSession.id, "/compact", "send");
      }
    } catch (err) {
      if (isCurrent()) {
        setError(err instanceof Error ? err.message : "刷新窗口失败");
      }
    } finally {
      if (isCurrent()) {
        setRotating(false);
      }
    }
  };

  const handleCompactContext = async () => {
    if (!coordSession || coordSession.id.startsWith("draft:") || hostOffline) {
      return;
    }
    const targetNodeId = nodeIdRef.current;
    const targetScopeKey = scopeKeyRef.current;
    const seq = opSeqRef.current;
    setContextPopOpen(false);
    setError(null);
    try {
      await bridge.sendPrompt(coordSession.id, "/compact", "send");
    } catch (err) {
      if (
        mountedRef.current &&
        nodeIdRef.current === targetNodeId &&
        scopeKeyRef.current === targetScopeKey &&
        opSeqRef.current === seq
      ) {
        setError(err instanceof Error ? err.message : "压缩上下文失败");
      }
    }
  };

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

  const isRunning = coordSession?.status === "running";
  const ctxPct = Math.round(
    Math.min(100, Math.max(0, coordSession?.telemetry.contextPct ?? 0)),
  );
  const ctxTone =
    ctxPct >= 90 ? "danger" : ctxPct >= 70 ? "warn" : "normal";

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
          <Compass size={14} className="bridge-copilot-icon" aria-hidden="true" />
          <span className="bridge-copilot-title">规划助手</span>
        </div>

        <div className="bridge-copilot-head-actions">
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

        {/* Context telemetry pill + anchored popover */}
        <div className="bridge-copilot-ctx-anchor" ref={contextPopRef}>
          <button
            type="button"
            className={`bridge-copilot-ctx-pill mono tnum is-${ctxTone}`}
            aria-expanded={contextPopOpen}
            onClick={() => setContextPopOpen((v) => !v)}
            data-testid="copilot-context-trigger"
          >
            <span>上下文 {ctxPct}%</span>
          </button>

          {contextPopOpen && (
            <div
              className="bridge-copilot-ctx-popover"
              role="dialog"
              aria-label="规划助手上下文状态"
              data-testid="copilot-context-popover"
            >
              <div className="bridge-copilot-ctx-title">已注入态势概览</div>
              <div className="bridge-copilot-ctx-row">
                <span>当前范围</span>
                <span className="mono">
                  {activeScopeWorkspaceName ?? "全局跨空间"}
                </span>
              </div>
              <div className="bridge-copilot-ctx-row">
                <span>待处理项</span>
                <span className="mono tnum">{pendingCount} 项</span>
              </div>
              <div className="bridge-copilot-ctx-row">
                <span>关联事项簇 / 独立项</span>
                <span className="mono tnum">
                  {clusterCount} / {standaloneCount}
                </span>
              </div>
              <div className="bridge-copilot-ctx-row">
                <span>当前对话</span>
                <span className="mono">
                  {coordSession ? coordSession.id.slice(0, 14) : "尚未创建"}
                </span>
              </div>
              {coordSession?.telemetry.contextTokens && (
                <div className="bridge-copilot-ctx-row">
                  <span>窗口占用</span>
                  <span className="mono tnum">
                    {coordSession.telemetry.contextTokens} ({ctxPct}%)
                  </span>
                </div>
              )}

              <div className="bridge-copilot-ctx-actions">
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-primary"
                  disabled={hostOffline || rotating}
                  onClick={() => void handleRefreshCleanWindow()}
                  data-testid="copilot-refresh-window-btn"
                >
                  <RefreshCw size={11} className={rotating ? "spin" : ""} />
                  <span>{rotating ? "切换中…" : "刷新干净窗口"}</span>
                </button>
                {coordSession && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    disabled={hostOffline || rotating}
                    onClick={() => void handleCompactContext()}
                  >
                    <span>压缩当前上下文</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Real Model & Effort metadata strip */}
      <div className="bridge-copilot-model-bar">
        <ModelPicker
          models={models}
          providers={providers}
          activeProvider={coordSession?.provider}
          activeModel={coordSession?.model}
          effortByModel={effortByModel}
          activeEffort={coordSession?.effort}
          disabled={hostOffline}
          onSelectModel={(provider, model, effort) => {
            void bridge.selectModel(
              nodeId,
              provider,
              model,
              effort,
              coordSession?.id,
            );
          }}
          onOpenModelSettings={(provider) =>
            onOpenSettings?.("models", provider)
          }
        />
        <EffortPicker
          models={models}
          activeProvider={coordSession?.provider}
          activeModel={coordSession?.model}
          activeEffort={coordSession?.effort}
          disabled={hostOffline}
          onSelectModel={(provider, model, effort) => {
            void bridge.selectModel(
              nodeId,
              provider,
              model,
              effort,
              coordSession?.id,
            );
          }}
        />
      </div>

      {/* Real conversation stream */}
      <div className="bridge-copilot-stream" data-testid="copilot-stream">
        {visibleMessages.length === 0 ? (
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
                  disabled={hostOffline || sending}
                  onClick={() => void dispatchPrompt(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="bridge-copilot-messages">
            {visibleMessages.map((msg) => {
              const body = extractMessageDisplayText(msg);
              const isUser = msg.role === "user";
              return (
                <div
                  key={msg.renderKey ?? msg.id}
                  className={`bridge-copilot-msg ${isUser ? "is-user" : "is-assistant"}`}
                >
                  <div className="bridge-copilot-msg-role">
                    <span>{isUser ? "你" : "规划助手"}</span>
                    {msg.timestamp && (
                      <span className="mono tnum">{msg.timestamp}</span>
                    )}
                  </div>
                  <div className="bridge-copilot-msg-body">
                    {body ? (
                      <MarkdownBody
                        content={body}
                        compact
                        streaming={msg.streaming}
                        onOpenFile={onOpenFile}
                      />
                    ) : (
                      <span className="work-muted-hint">正在整理回复…</span>
                    )}
                  </div>
                </div>
              );
            })}
            <div ref={streamEndRef} />
          </div>
        )}
      </div>

      {error && <div className="bridge-copilot-error">{error}</div>}

      {/* Composer */}
      <div className="bridge-copilot-composer-wrap">
        <div className="bridge-copilot-composer">
          <textarea
            className="bridge-copilot-input"
            rows={2}
            placeholder={
              activeScopeWorkspaceName
                ? `向 ${activeScopeWorkspaceName} 规划助手提问或布置整理任务…`
                : "向全局规划助手提问、拆解事项或排定顺序…"
            }
            value={draft}
            disabled={hostOffline || sending}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void dispatchPrompt(draft);
              }
            }}
            data-testid="copilot-composer-input"
          />
          <div className="bridge-copilot-composer-foot">
            <span className="bridge-copilot-hint">
              Enter 发送 · Shift+Enter 换行
            </span>
            {isRunning && coordSession ? (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-danger"
                onClick={() => void bridge.stopSession(coordSession.id)}
              >
                <Square size={10} aria-hidden="true" />
                <span>停止</span>
              </button>
            ) : (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={hostOffline || sending || !draft.trim()}
                onClick={() => void dispatchPrompt(draft)}
                data-testid="copilot-composer-send"
              >
                <Send size={11} aria-hidden="true" />
                <span>{sending ? "发送中…" : "发送"}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
