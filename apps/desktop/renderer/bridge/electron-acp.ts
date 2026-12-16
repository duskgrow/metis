import { formatClockTime, formatRelativeTime } from "./dsh-normalizers";
import { safeInvoke, type ElectronDesktopApi } from "./electron-ipc-types";
import { nextSeqFor } from "./snapshot-utils";
import type {
  AssistantBlock,
  DesktopSnapshot,
  ExternalEngineInfo,
  HostNode,
  MessageItem,
  ModelCatalogEntry,
  PendingApproval,
  SessionItem,
  ToolCallItem,
} from "./types";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

export const isAcpProvider = (provider?: string): boolean =>
  Boolean(provider && provider.startsWith("acp:"));
export const acpDriverIdFromProvider = (provider: string): string =>
  provider.slice("acp:".length);
export const isAcpSessionId = (sessionId?: string | null): boolean =>
  Boolean(sessionId && sessionId.startsWith("acp-"));

export function buildExternalModelEntries(
  engines: readonly ExternalEngineInfo[],
): ModelCatalogEntry[] {
  const entries: ModelCatalogEntry[] = [];
  for (const engine of engines) {
    if (!engine.enabled || engine.status !== "ready") continue;
    const provider = `acp:${engine.id}`;
    const models =
      engine.models && engine.models.length > 0
        ? engine.models
        : [{ id: "default", displayName: `${engine.displayName} (Default)` }];
    for (const m of models) {
      const efforts = m.efforts ?? [];
      entries.push({
        id: m.id,
        provider,
        providerName: engine.displayName,
        displayName: m.displayName,
        contextWindow: m.contextWindow,
        supportsTools: true,
        supportsVision: true,
        reasoning:
          efforts.length > 1
            ? {
                kind: "levels",
                levels: efforts.map((e) => ({ id: e.id, label: e.label })),
                ...(m.defaultEffort ? { defaultLevel: m.defaultEffort } : {}),
              }
            : { kind: "none" },
        configured: true,
      });
    }
  }
  return entries;
}

import {
  isLikelyManagedWorktreePath,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
} from "./path-utils";

export function normalizeAcpSessionSummary(
  raw: unknown,
  host: HostNode,
): SessionItem | null {
  if (!isRec(raw)) return null;
  const id = str(raw.sessionId);
  const driverId = str(raw.driverId);
  if (!id || !driverId) return null;
  const cwd = str(raw.cwd) ?? "";
  const matchedHostWs = cwd
    ? host.workspaceEntries?.find((e) => sameWorkspacePath(e.cwd, cwd))
    : undefined;
  const isWorktree =
    raw.isWorktree === true || matchedHostWs?.isWorktree === true
      ? true
      : undefined;
  const rawRepoRoot = str(raw.repoRoot);
  const rawMainRepoRoot = str(raw.mainRepoRoot);
  const mainRepoRoot = isWorktree
    ? resolveMainRepoRootFromGit(
        {
          cwd,
          isWorktree: true,
          repoRoot: rawRepoRoot,
          mainRepoRoot: rawMainRepoRoot,
        },
        matchedHostWs?.mainRepoRoot,
      )
    : (rawMainRepoRoot ?? rawRepoRoot);
  const repoRoot = isWorktree ? mainRepoRoot : rawRepoRoot;
  const isManagedWorktree = isWorktree
    ? matchedHostWs?.isManagedWorktree ||
      isLikelyManagedWorktreePath(cwd) ||
      undefined
    : undefined;
  const mainHostWs =
    isWorktree && mainRepoRoot
      ? (host.workspaceEntries?.find(
          (e) => !e.isWorktree && sameWorkspacePath(e.cwd, mainRepoRoot),
        ) ??
        host.workspaceEntries?.find((e) =>
          sameWorkspacePath(e.cwd, mainRepoRoot),
        ))
      : undefined;
  const project =
    isWorktree && mainRepoRoot
      ? mainHostWs?.project || pathBaseName(mainRepoRoot) || pathBaseName(cwd) || cwd || "workspace"
      : (!matchedHostWs?.isWorktree && matchedHostWs?.project) ||
        pathBaseName(cwd) ||
        cwd ||
        "workspace";
  const archived = raw.archived === true;
  const archivedAtMs = num(raw.archivedAtMs);
  const cwdExists =
    typeof raw.cwdExists === "boolean"
      ? raw.cwdExists
      : matchedHostWs?.pathExists;
  const updatedAtMs = num(raw.lastActivityMs) ?? num(raw.createdAtMs);
  const engineLabel = str(raw.driverName) ?? driverId;
  const branch = str(raw.branch) ?? "";
  const rawState = str(raw.state);
  const pendingPerms = Array.isArray(raw.pendingPermissions)
    ? raw.pendingPermissions
    : [];
  const status: SessionItem["status"] = archived
    ? "archived"
    : pendingPerms.length > 0
      ? "approval"
      : rawState === "running"
        ? "running"
        : "idle";

  const configOptions = Array.isArray(raw.configOptions)
    ? raw.configOptions
    : [];
  const modelOpt = configOptions.find((o) => isRec(o) && str(o.id) === "model");
  const effortOpt = configOptions.find(
    (o) => isRec(o) && str(o.id) === "thought_level",
  );
  const model =
    (isRec(modelOpt) ? str(modelOpt.currentValue) : undefined) ??
    str(raw.model);
  const effort =
    (isRec(effortOpt) ? str(effortOpt.currentValue) : undefined) ??
    str(raw.thoughtLevel);
  const usage = isRec(raw.usage) ? raw.usage : undefined;
  const used = num(usage?.contextUsedTokens) ?? 0;
  const size = num(usage?.contextWindowTokens) ?? 0;
  const contextPct =
    size > 0 ? Math.min(100, Math.round((used / size) * 100)) : 0;

  return {
    id,
    title: str(raw.title) ?? `${driverId} 会话`,
    hostId: host.id,
    hostName: host.name,
    isRemote: !host.isLocal,
    project,
    cwd,
    branch,
    ...(isWorktree !== undefined ? { isWorktree } : {}),
    ...(isManagedWorktree !== undefined ? { isManagedWorktree } : {}),
    ...(repoRoot ? { repoRoot } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    status,
    unread: false,
    pinned: false,
    archived,
    updatedLabel: formatRelativeTime(updatedAtMs ?? Date.now()),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    ...(archived && archivedAtMs !== undefined ? { archivedAtMs } : {}),
    ...(cwdExists !== undefined ? { cwdExists } : {}),
    engineLabel,
    provider: `acp:${driverId}`,
    model,
    effort,
    telemetry: {
      hostName: host.name,
      branch,
      mcpConnected: 0,
      backgroundJobs: status === "running" ? 1 : 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct,
      contextTokens:
        used > 0 && size > 0
          ? `${Math.round(used / 1000)}k / ${Math.round(size / 1000)}k`
          : "",
      ...(used > 0 ? { contextUsedTokens: used } : {}),
      ...(size > 0 ? { contextWindow: size } : {}),
    },
  };
}

export interface AcpPollerDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly onGitRefresh?: (
    hostId: string,
    cwd: string,
    sessionId?: string,
  ) => void;
}

export interface AcpSessionPoller {
  startPolling(nodeId: string, sessionId: string): void;
  stopPolling(sessionId: string): void;
  pollOnce(nodeId: string, sessionId: string): Promise<void>;
  resolvePermissionOptionId(
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
  ): string | undefined;
  clearPermissionOptions?(requestId: string): void;
  dispose(): void;
}

function ensureStreamingAssistant(
  state: DesktopSnapshot,
  sessionId: string,
): MessageItem {
  const list = state.messagesBySession[sessionId] ?? [];
  state.messagesBySession[sessionId] = list;
  const last = list[list.length - 1];
  if (last && last.role === "assistant" && last.streaming) {
    return last;
  }
  const msg: MessageItem = {
    id: `acp-a-${Date.now()}-${list.length}`,
    seq: nextSeqFor(list),
    role: "assistant",
    content: "",
    thinking: "",
    blocks: [],
    timestamp: formatClockTime(Date.now()),
    createdAt: Date.now(),
    startedAt: Date.now(),
    streaming: true,
  };
  list.push(msg);
  return msg;
}

function appendTextBlock(
  msg: MessageItem,
  kind: "text" | "reasoning",
  chunk: string,
): void {
  if (!chunk) return;
  if (kind === "text") msg.content += chunk;
  else msg.thinking = (msg.thinking ?? "") + chunk;
  const blocks: AssistantBlock[] = msg.blocks ? [...msg.blocks] : [];
  const tail = blocks[blocks.length - 1];
  if (tail && tail.kind === kind) {
    blocks[blocks.length - 1] = { ...tail, text: tail.text + chunk };
  } else {
    blocks.push({ kind, text: chunk });
  }
  msg.blocks = blocks;
}

function upsertToolCall(msg: MessageItem, rawTool: Rec): void {
  const id = str(rawTool.toolCallId) ?? "tool";
  const name = str(rawTool.name) ?? str(rawTool.title) ?? "tool";
  const title = str(rawTool.title) ?? name;
  const rawStatus = str(rawTool.status);
  const status: ToolCallItem["status"] =
    rawStatus === "completed"
      ? "done"
      : rawStatus === "failed" || rawStatus === "cancelled"
        ? "error"
        : "running";

  const blocks: AssistantBlock[] = msg.blocks ? [...msg.blocks] : [];
  const tail = blocks[blocks.length - 1];
  const toolItem: ToolCallItem = {
    id,
    name,
    summary: title,
    status,
    durationMs: 0,
    ...(rawTool.rawInput !== undefined
      ? { inputPreview: JSON.stringify(rawTool.rawInput).slice(0, 200) }
      : {}),
    ...(rawTool.rawOutput !== undefined
      ? { outputPreview: JSON.stringify(rawTool.rawOutput).slice(0, 200) }
      : {}),
  };

  // Update existing tool anywhere in blocks, or append to trailing tools block
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i];
    if (b && b.kind === "tools") {
      const idx = b.tools.findIndex((t) => t.id === id);
      if (idx !== -1) {
        const nextTools = [...b.tools];
        nextTools[idx] = { ...nextTools[idx]!, ...toolItem };
        blocks[i] = { kind: "tools", tools: nextTools };
        msg.blocks = blocks;
        return;
      }
    }
  }
  if (tail && tail.kind === "tools") {
    blocks[blocks.length - 1] = {
      kind: "tools",
      tools: [...tail.tools, toolItem],
    };
  } else {
    blocks.push({ kind: "tools", tools: [toolItem] });
  }
  msg.blocks = blocks;
}

export function createAcpSessionPoller(deps: AcpPollerDeps): AcpSessionPoller {
  const { api, state, emit, onGitRefresh } = deps;
  const lastSeqBySession = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setInterval>>();
  const pollGeneration = new Map<string, number>();
  const permOptionsByRequest = new Map<
    string,
    ReadonlyArray<{ readonly optionId: string; readonly kind?: string }>
  >();

  const applyEventEnvelope = (sessionId: string, env: Rec): boolean => {
    const seq = num(env.seq);
    if (seq !== undefined) {
      const prev = lastSeqBySession.get(sessionId) ?? 0;
      if (seq <= prev) return false;
      lastSeqBySession.set(sessionId, seq);
    }
    const ev = isRec(env.event) ? env.event : null;
    if (!ev) return false;
    const kind = str(ev.kind);
    const session = state.sessions.find((s) => s.id === sessionId);

    if (kind === "message_chunk" && str(ev.role) === "user") {
      const text = typeof ev.text === "string" ? ev.text : "";
      if (!text) return false;
      const list = state.messagesBySession[sessionId] ?? [];
      state.messagesBySession[sessionId] = list;
      const stableId =
        seq !== undefined
          ? `acp-u-${sessionId}-${seq}`
          : `acp-u-${sessionId}-${list.length}`;
      if (list.some((m) => m.id === stableId)) return false;
      const trimmedText = text.trim();
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const candidate = list[i];
        if (!candidate) continue;
        if (candidate.role !== "user") {
          if (!candidate.streaming) break;
          continue;
        }
        if (candidate.id.startsWith("acp-u-")) break;
        const candidateTrimmed = candidate.content.trim();
        const matchesExact = candidateTrimmed === trimmedText;
        const matchesAttachmentPrompt =
          Boolean(candidate.attachments?.length) &&
          candidateTrimmed.length > 0 &&
          trimmedText.includes(candidateTrimmed);
        if (matchesExact || matchesAttachmentPrompt) {
          candidate.renderKey = candidate.renderKey ?? candidate.id;
          candidate.id = stableId;
          return true;
        }
        break;
      }
      const tail = list[list.length - 1];
      if (tail && tail.role === "assistant" && tail.streaming) {
        tail.streaming = false;
      }
      const ts = num(env.timestamp) ?? Date.now();
      list.push({
        id: stableId,
        seq: nextSeqFor(list),
        role: "user",
        content: text,
        timestamp: formatClockTime(ts),
        createdAt: ts,
      });
      return true;
    }
    if (kind === "message_chunk" && str(ev.role) === "assistant") {
      const msg = ensureStreamingAssistant(state, sessionId);
      appendTextBlock(msg, "text", typeof ev.text === "string" ? ev.text : "");
      if (session && !session.archived) session.status = "running";
      return true;
    }
    if (kind === "thought_chunk") {
      const msg = ensureStreamingAssistant(state, sessionId);
      appendTextBlock(
        msg,
        "reasoning",
        typeof ev.text === "string" ? ev.text : "",
      );
      if (session && !session.archived) session.status = "running";
      return true;
    }
    if (kind === "tool_call" && isRec(ev.tool)) {
      const msg = ensureStreamingAssistant(state, sessionId);
      upsertToolCall(msg, ev.tool);
      return true;
    }
    if (kind === "session_info" && session && str(ev.title)) {
      session.title = str(ev.title)!;
      return true;
    }
    if (kind === "usage" && session && isRec(ev.usage)) {
      const u = ev.usage;
      const used = num(u.contextUsedTokens);
      const size = num(u.contextWindowTokens);
      const inp = num(u.inputTokens);
      const out = num(u.outputTokens);
      const cacheRead = num(u.cachedReadTokens);
      const cacheWrite = num(u.cachedWriteTokens);
      if (used !== undefined) session.telemetry.contextUsedTokens = used;
      if (size !== undefined) session.telemetry.contextWindow = size;
      if (used !== undefined && size !== undefined && size > 0) {
        session.telemetry.contextPct = Math.min(
          100,
          Math.round((used / size) * 100),
        );
        session.telemetry.contextTokens = `${Math.round(used / 1000)}k / ${Math.round(size / 1000)}k`;
      }
      if (inp !== undefined) session.telemetry.uncachedInputTokens = inp;
      if (out !== undefined) session.telemetry.outputTokens = out;
      if (cacheRead !== undefined)
        session.telemetry.cacheReadTokens = cacheRead;
      if (cacheWrite !== undefined)
        session.telemetry.cacheWriteTokens = cacheWrite;
      if (cacheRead !== undefined && inp !== undefined && inp + cacheRead > 0) {
        session.telemetry.cacheHitPct = Math.round(
          (cacheRead / (inp + cacheRead)) * 100,
        );
      }
      return true;
    }
    if (kind === "state_update" && session) {
      const st = str(ev.state);
      if (st === "idle") {
        const list = state.messagesBySession[sessionId] ?? [];
        const last = list[list.length - 1];
        const wasRunning =
          session.status === "running" ||
          session.status === "approval" ||
          Boolean(last && last.role === "assistant" && last.streaming);
        if (!session.archived) session.status = "idle";
        session.telemetry.backgroundJobs = 0;
        if (last && last.role === "assistant" && last.streaming) {
          last.streaming = false;
          if (last.startedAt)
            last.elapsedMs = Math.max(0, Date.now() - last.startedAt);
        }
        if (
          !session.archived &&
          str(ev.stopReason) === "error" &&
          isRec(ev.error) &&
          str(ev.error.message)
        ) {
          state.lastError = str(ev.error.message)!;
        }
        stopPolling(sessionId);
        if (wasRunning && session.hostId && session.cwd) {
          onGitRefresh?.(session.hostId, session.cwd, sessionId);
        }
      } else if (st === "running") {
        if (!session.archived) {
          session.status = "running";
          session.telemetry.backgroundJobs = 1;
        }
      } else if (st === "requires_action") {
        if (!session.archived) {
          session.status = "approval";
        }
      }
      return true;
    }
    if (kind === "ineligible_detected") {
      state.lastError =
        str(ev.reason) ??
        "当前账号暂无该外部引擎使用资格，请在「设置 → 模型 → 外部智能体引擎」查看详情。";
      return true;
    }
    return false;
  };

  const syncPendingPermissions = (
    sessionId: string,
    rawSession: Rec,
  ): boolean => {
    const perms = Array.isArray(rawSession.pendingPermissions)
      ? rawSession.pendingPermissions
      : [];
    const session = state.sessions.find((s) => s.id === sessionId);
    const existing = state.pendingApprovalsBySession[sessionId];
    if (session?.archived || rawSession.archived === true) {
      if (existing) {
        delete state.pendingApprovalsBySession[sessionId];
        permOptionsByRequest.delete(existing.id);
        return true;
      }
      return false;
    }
    if (perms.length > 0 && isRec(perms[0])) {
      const first = perms[0];
      const reqId = str(first.requestId);
      if (reqId) {
        const rawOpts = Array.isArray(first.options) ? first.options : [];
        permOptionsByRequest.set(
          reqId,
          rawOpts
            .filter(isRec)
            .map((o) => ({
              optionId: str(o.optionId) ?? "",
              kind: str(o.kind),
            }))
            .filter((o) => o.optionId.length > 0),
        );
      }
      if (reqId && existing?.id !== reqId) {
        if (existing?.id) permOptionsByRequest.delete(existing.id);
        const approval: PendingApproval = {
          id: reqId,
          sessionId,
          hostName: session?.hostName ?? "",
          cwd: session?.cwd ?? "",
          toolName: str(first.title) ?? "ACP 工具调用",
          command: str(first.title) ?? "请求执行操作",
          riskLevel: "write",
          reason: "外部引擎请求权限确认",
        };
        state.pendingApprovalsBySession[sessionId] = approval;
        if (session) session.status = "approval";
        return true;
      }
    } else if (existing) {
      delete state.pendingApprovalsBySession[sessionId];
      permOptionsByRequest.delete(existing.id);
      if (session && session.status === "approval") {
        session.status =
          str(rawSession.state) === "running" ? "running" : "idle";
      }
      return true;
    }
    return false;
  };

  const pollOnce = async (nodeId: string, sessionId: string): Promise<void> => {
    if (!api.acp?.sessionEvents) return;
    const gen = pollGeneration.get(sessionId) ?? 0;
    const sinceSeq = lastSeqBySession.get(sessionId) ?? 0;
    const res = await safeInvoke(() =>
      api.acp?.sessionEvents({ nodeId, sessionId, sinceSeq }),
    );
    if ((pollGeneration.get(sessionId) ?? 0) !== gen) return;
    if (!res?.ok || !isRec(res.data)) return;
    let changed = false;
    const events = Array.isArray(res.data.events) ? res.data.events : [];
    for (const env of events) {
      if (isRec(env) && applyEventEnvelope(sessionId, env)) changed = true;
    }
    if (isRec(res.data.session)) {
      if (syncPendingPermissions(sessionId, res.data.session)) changed = true;
      const rawSess = res.data.session;
      const sess = state.sessions.find((s) => s.id === sessionId);
      if (sess && isRec(rawSess.lastTelemetry)) {
        const tps = num(rawSess.lastTelemetry.estimatedTokPerSec);
        const ttft = num(rawSess.lastTelemetry.ttftMs);
        const toolMs = num(rawSess.lastTelemetry.toolDurationMs);
        if (tps !== undefined && sess.telemetry.tokPerSec !== tps) {
          sess.telemetry.tokPerSec = tps;
          changed = true;
        }
        if (ttft !== undefined && sess.telemetry.ttftMs !== ttft) {
          sess.telemetry.ttftMs = ttft;
          changed = true;
        }
        if (toolMs !== undefined && sess.telemetry.toolMs !== toolMs) {
          sess.telemetry.toolMs = toolMs;
          changed = true;
        }
      }
      const rawState = str(rawSess.state);
      const isArchived = Boolean(sess?.archived || rawSess.archived === true);
      if (isArchived || rawState === "idle" || rawState === "closed") {
        const list = state.messagesBySession[sessionId] ?? [];
        const last = list[list.length - 1];
        if (last && last.role === "assistant" && last.streaming) {
          last.streaming = false;
          changed = true;
        }
      }
      if (sess && isArchived) {
        if (sess.status !== "archived") {
          sess.status = "archived";
          changed = true;
        }
        if (sess.telemetry.backgroundJobs !== 0) {
          sess.telemetry.backgroundJobs = 0;
          changed = true;
        }
      } else if (rawState === "idle" && sess?.status === "running") {
        sess.status = "idle";
        sess.telemetry.backgroundJobs = 0;
        stopPolling(sessionId);
        changed = true;
        if (sess.hostId && sess.cwd) {
          onGitRefresh?.(sess.hostId, sess.cwd, sessionId);
        }
      }
    }
    if (changed) emit();
  };

  const stopPolling = (sessionId: string): void => {
    pollGeneration.set(sessionId, (pollGeneration.get(sessionId) ?? 0) + 1);
    const t = timers.get(sessionId);
    if (t) {
      clearInterval(t);
      timers.delete(sessionId);
    }
  };

  const startPolling = (nodeId: string, sessionId: string): void => {
    stopPolling(sessionId);
    void pollOnce(nodeId, sessionId);
    const timer = setInterval(() => {
      void pollOnce(nodeId, sessionId);
    }, 250);
    timers.set(sessionId, timer);
  };

  const resolvePermissionOptionId = (
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
  ): string | undefined => {
    const opts = permOptionsByRequest.get(requestId) ?? [];
    if (decision === "deny") {
      return opts.find((o) => /reject|deny/i.test(o.kind ?? o.optionId))
        ?.optionId;
    }
    if (decision === "allow_session") {
      return (
        opts.find((o) => /always|session/i.test(o.kind ?? o.optionId))
          ?.optionId ??
        opts.find((o) => /allow/i.test(o.kind ?? o.optionId))?.optionId ??
        opts[0]?.optionId ??
        "allow_once"
      );
    }
    return (
      opts.find((o) => /allow_once|once/i.test(o.kind ?? o.optionId))
        ?.optionId ??
      opts.find((o) => /allow/i.test(o.kind ?? o.optionId))?.optionId ??
      opts[0]?.optionId ??
      "allow_once"
    );
  };

  const clearPermissionOptions = (requestId: string): void => {
    permOptionsByRequest.delete(requestId);
  };

  return {
    startPolling,
    stopPolling,
    pollOnce,
    resolvePermissionOptionId,
    clearPermissionOptions,
    dispose() {
      for (const sid of timers.keys()) {
        pollGeneration.set(sid, (pollGeneration.get(sid) ?? 0) + 1);
      }
      for (const t of timers.values()) clearInterval(t);
      timers.clear();
      permOptionsByRequest.clear();
    },
  };
}
