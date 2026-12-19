import {
  sanitizeExternalElicitationUrl,
  type HostPendingQuestion,
  type HostSessionConfigOption,
  type HostSessionEventsResponse,
  type HostSessionState,
  type MetisAssistantDeltaEvent,
  type MetisAssistantMessageEvent,
  type MetisCommandReceiptEvent,
  type MetisCompactionEvent,
  type MetisPermissionRequestEvent,
  type MetisPermissionResolvedEvent,
  type MetisPlanSnapshot,
  type MetisPlanUpdateEvent,
  type MetisQuestionRequestEvent,
  type MetisQuestionResolvedEvent,
  type MetisQuotaUpdateEvent,
  type MetisSessionEvent,
  type MetisStateChangeEvent,
  type MetisSystemNoticeEvent,
  type MetisThinkingDeltaEvent,
  type MetisToolCallEvent,
  type MetisTurnCompleteEvent,
  type MetisTurnTelemetry,
  type MetisUsageEvent,
  type MetisUserMessageEvent,
  type SlashCommandDescriptor,
} from "@metis/protocol/runtime";
import { formatClockTime } from "./dsh-normalizers";
import { formatTokenCount } from "./dsh-telemetry";
import { formatUserError } from "./error-messages";
import {
  isOptimisticUserMessage,
  optimisticMatchesAuthoritative,
} from "./optimistic-matching";
import {
  slashCommandsSignature,
  upsertCommandReceiptMessage,
} from "./slash-commands";
import { upsertNodeQuotaSnapshot } from "./quota-store";
import { nextSeqFor } from "./snapshot-utils";
import type {
  AssistantBlock,
  DesktopSnapshot,
  MessageItem,
  PendingApproval,
  PendingQuestion,
  SessionItem,
  SessionStatus,
  ToolCallItem,
} from "./types";

export interface ApplyMetisSessionEventsResult {
  readonly changed: boolean;
  readonly appliedEvents: number;
  readonly lastSeq: number;
  readonly hasMore: boolean;
  readonly truncated: boolean;
}

function mapHostStateToDesktopStatus(state: HostSessionState): SessionStatus {
  if (state === "error") return "idle";
  return state;
}

function isAssistantTurnMessage(msg: MessageItem | undefined): msg is MessageItem {
  return Boolean(
    msg &&
      msg.role === "assistant" &&
      !msg.receipt &&
      !msg.systemContext &&
      !msg.compaction,
  );
}

function getOrCreateMessageList(
  state: DesktopSnapshot,
  sessionId: string,
): MessageItem[] {
  const existing = state.messagesBySession[sessionId];
  if (existing) return existing;
  const created: MessageItem[] = [];
  state.messagesBySession[sessionId] = created;
  return created;
}

function findAssistantTarget(
  list: readonly MessageItem[],
  messageId?: string,
): MessageItem | undefined {
  if (messageId) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const msg = list[i];
      if (isAssistantTurnMessage(msg) && msg.id === messageId) {
        return msg;
      }
    }
    return undefined;
  }
  const tail = list[list.length - 1];
  if (isAssistantTurnMessage(tail) && tail.streaming) {
    return tail;
  }
  return undefined;
}

function ensureStreamingAssistantMessage(
  state: DesktopSnapshot,
  sessionId: string,
  opts: {
    readonly messageId?: string;
    readonly seq: number;
    readonly timestampMs: number;
  },
): MessageItem {
  const list = getOrCreateMessageList(state, sessionId);
  const existing = findAssistantTarget(list, opts.messageId);
  if (existing) {
    existing.streaming = true;
    if (!existing.blocks) existing.blocks = [];
    return existing;
  }
  const ts = opts.timestampMs > 0 ? opts.timestampMs : Date.now();
  const id = opts.messageId ?? `metis-a-${sessionId}-${opts.seq}`;
  const created: MessageItem = {
    id,
    renderKey: id,
    seq: nextSeqFor(list),
    role: "assistant",
    content: "",
    blocks: [],
    timestamp: formatClockTime(ts),
    createdAt: ts,
    startedAt: ts,
    streaming: true,
  };
  list.push(created);
  return created;
}

function appendDeltaBlock(
  target: MessageItem,
  kind: "text" | "reasoning",
  delta: string,
): boolean {
  if (!delta) return false;
  if (kind === "text") {
    target.content += delta;
  } else {
    target.thinking = (target.thinking ?? "") + delta;
  }
  const blocks: AssistantBlock[] = target.blocks ? [...target.blocks] : [];
  const tail = blocks[blocks.length - 1];
  if (tail && tail.kind === kind) {
    blocks[blocks.length - 1] = { ...tail, text: tail.text + delta };
  } else {
    blocks.push({ kind, text: delta });
  }
  target.blocks = blocks;
  return true;
}

function syncToolArrays(msg: MessageItem, nextTool: ToolCallItem): void {
  const calls = [...(msg.toolCalls ?? msg.tools ?? [])];
  const idx = calls.findIndex((item) => item.id === nextTool.id);
  if (idx >= 0) {
    calls[idx] = { ...nextTool };
  } else {
    calls.push({ ...nextTool });
  }
  msg.toolCalls = calls;
  msg.tools = calls.map((item) => ({ ...item }));
}

function findMessageWithToolCall(
  list: readonly MessageItem[],
  callId: string,
): {
  readonly message: MessageItem;
  readonly existingTool?: ToolCallItem;
  readonly blockIdx: number;
  readonly toolIdx: number;
} | null {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!isAssistantTurnMessage(msg)) continue;
    const blocks = msg.blocks;
    if (blocks) {
      for (let bi = blocks.length - 1; bi >= 0; bi -= 1) {
        const block = blocks[bi];
        if (block?.kind !== "tools") continue;
        const ti = block.tools.findIndex((t) => t.id === callId);
        if (ti >= 0) {
          return {
            message: msg,
            existingTool: block.tools[ti],
            blockIdx: bi,
            toolIdx: ti,
          };
        }
      }
    }
    const existingFromArray = (msg.toolCalls ?? msg.tools)?.find(
      (t) => t.id === callId,
    );
    if (existingFromArray) {
      return {
        message: msg,
        existingTool: existingFromArray,
        blockIdx: -1,
        toolIdx: -1,
      };
    }
  }
  return null;
}

function applyUserMessageEvent(
  state: DesktopSnapshot,
  sessionId: string,
  event: MetisUserMessageEvent,
): boolean {
  const list = getOrCreateMessageList(state, sessionId);
  const stableId = event.id ?? `metis-u-${sessionId}-${event.seq}`;
  if (list.some((m) => m.id === stableId)) return false;

  const ts = event.timestampMs > 0 ? event.timestampMs : Date.now();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const candidate = list[i];
    if (!candidate) continue;
    if (candidate.role !== "user") {
      if (
        !candidate.streaming &&
        !candidate.receipt &&
        !candidate.systemContext &&
        !candidate.compaction
      ) {
        break;
      }
      continue;
    }
    if (!isOptimisticUserMessage(candidate)) break;
    if (optimisticMatchesAuthoritative(candidate, { content: event.text })) {
      candidate.renderKey = candidate.renderKey ?? candidate.id;
      candidate.id = stableId;
      candidate.createdAt = ts;
      candidate.timestamp = formatClockTime(ts);
      if (event.mode !== undefined) candidate.mode = event.mode;
      return true;
    }
    break;
  }

  const tail = list[list.length - 1];
  if (isAssistantTurnMessage(tail) && tail.streaming) {
    tail.streaming = false;
  }

  list.push({
    id: stableId,
    seq: nextSeqFor(list),
    role: "user",
    content: event.text,
    timestamp: formatClockTime(ts),
    createdAt: ts,
    ...(event.mode !== undefined ? { mode: event.mode } : {}),
  });
  return true;
}

function applyAssistantDeltaEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  sessionId: string,
  event: MetisAssistantDeltaEvent,
): boolean {
  if (!event.text) return false;
  const target = ensureStreamingAssistantMessage(state, sessionId, {
    messageId: event.messageId,
    seq: event.seq,
    timestampMs: event.timestampMs,
  });
  appendDeltaBlock(target, "text", event.text);
  if (session && !session.archived) {
    session.status = "running";
  }
  return true;
}

function applyThinkingDeltaEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  sessionId: string,
  event: MetisThinkingDeltaEvent,
): boolean {
  if (!event.text) return false;
  const target = ensureStreamingAssistantMessage(state, sessionId, {
    messageId: event.messageId,
    seq: event.seq,
    timestampMs: event.timestampMs,
  });
  appendDeltaBlock(target, "reasoning", event.text);
  if (session && !session.archived) {
    session.status = "running";
  }
  return true;
}

const appliedSeqBySnapshot = new WeakMap<
  DesktopSnapshot,
  Map<string, number>
>();

function getAppliedSeqMap(state: DesktopSnapshot): Map<string, number> {
  let map = appliedSeqBySnapshot.get(state);
  if (!map) {
    map = new Map<string, number>();
    appliedSeqBySnapshot.set(state, map);
  }
  return map;
}

export function resetMetisSessionEventsCursor(
  state: DesktopSnapshot,
  sessionId: string,
): void {
  appliedSeqBySnapshot.get(state)?.delete(sessionId);
}

function applyAssistantMessageEvent(
  state: DesktopSnapshot,
  sessionId: string,
  event: MetisAssistantMessageEvent,
): boolean {
  const list = getOrCreateMessageList(state, sessionId);
  const ts = event.timestampMs > 0 ? event.timestampMs : Date.now();
  const stableId = event.id ?? `metis-a-${sessionId}-${event.seq}`;
  let target: MessageItem | undefined;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (isAssistantTurnMessage(msg) && msg.id === stableId) {
      target = msg;
      break;
    }
  }
  if (!target) {
    const tail = list[list.length - 1];
    if (isAssistantTurnMessage(tail) && tail.streaming) {
      target = tail;
    }
  }

  if (target) {
    target.renderKey = target.renderKey ?? target.id;
    if (event.id && target.id !== event.id) {
      const mergedIds = new Set(target.mergedIds ?? []);
      mergedIds.add(target.id);
      mergedIds.add(event.id);
      target.mergedIds = [...mergedIds];
      target.id = event.id;
    }
    const blocks: AssistantBlock[] = target.blocks ? [...target.blocks] : [];
    if (event.thinking !== undefined) {
      target.thinking = event.thinking;
      const lastReasoningIdx = blocks.findLastIndex(
        (b) => b.kind === "reasoning",
      );
      const nextReasoning: AssistantBlock = {
        kind: "reasoning",
        text: event.thinking,
        ...(event.reasoningTokens !== undefined
          ? { reasoningTokens: event.reasoningTokens }
          : {}),
      };
      if (lastReasoningIdx >= 0) {
        blocks[lastReasoningIdx] = nextReasoning;
      } else if (event.thinking) {
        blocks.unshift(nextReasoning);
      }
    } else if (event.reasoningTokens !== undefined) {
      const lastReasoningIdx = blocks.findLastIndex(
        (b) => b.kind === "reasoning",
      );
      if (lastReasoningIdx >= 0) {
        const existingReasoning = blocks[lastReasoningIdx]!;
        if (existingReasoning.kind === "reasoning") {
          blocks[lastReasoningIdx] = {
            ...existingReasoning,
            reasoningTokens: event.reasoningTokens,
          };
        }
      }
    }

    if (event.text.length > 0) {
      target.content = event.text;
      const tailBlock = blocks[blocks.length - 1];
      if (tailBlock?.kind === "text") {
        blocks[blocks.length - 1] = { kind: "text", text: event.text };
      } else {
        blocks.push({ kind: "text", text: event.text });
      }
    }
    target.blocks = blocks;
    if (event.turnNumber !== undefined) target.turnNumber = event.turnNumber;
    target.streaming = false;
    if (target.startedAt !== undefined && ts >= target.startedAt) {
      target.elapsedMs = Math.max(0, Math.round(ts - target.startedAt));
    }
    return true;
  }

  const blocks: AssistantBlock[] = [];
  if (event.thinking) {
    blocks.push({
      kind: "reasoning",
      text: event.thinking,
      ...(event.reasoningTokens !== undefined
        ? { reasoningTokens: event.reasoningTokens }
        : {}),
    });
  }
  if (event.text) {
    blocks.push({ kind: "text", text: event.text });
  }
  list.push({
    id: stableId,
    renderKey: stableId,
    seq: nextSeqFor(list),
    role: "assistant",
    content: event.text,
    ...(event.thinking !== undefined ? { thinking: event.thinking } : {}),
    blocks,
    timestamp: formatClockTime(ts),
    createdAt: ts,
    ...(event.turnNumber !== undefined ? { turnNumber: event.turnNumber } : {}),
    streaming: false,
  });
  return true;
}

function applyToolCallEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  sessionId: string,
  event: MetisToolCallEvent,
): boolean {
  const list = getOrCreateMessageList(state, sessionId);
  const found = findMessageWithToolCall(list, event.callId);
  const target =
    found?.message ??
    ensureStreamingAssistantMessage(state, sessionId, {
      seq: event.seq,
      timestampMs: event.timestampMs,
    });
  const existing = found?.existingTool;

  const nextTool: ToolCallItem = {
    ...(existing ?? {}),
    id: event.callId,
    name: event.name || existing?.name || "tool",
    summary: event.summary ?? existing?.summary ?? event.name,
    status: event.status,
    durationMs: event.durationMs ?? existing?.durationMs ?? 0,
    ...(event.inputPreview !== undefined
      ? { inputPreview: event.inputPreview }
      : existing?.inputPreview !== undefined
        ? { inputPreview: existing.inputPreview }
        : {}),
    ...(event.outputPreview !== undefined
      ? { outputPreview: event.outputPreview }
      : existing?.outputPreview !== undefined
        ? { outputPreview: existing.outputPreview }
        : {}),
    ...(event.exitCode !== undefined
      ? { exitCode: event.exitCode }
      : existing?.exitCode !== undefined
        ? { exitCode: existing.exitCode }
        : {}),
    ...(event.childSessionId !== undefined
      ? { subagentSessionId: event.childSessionId }
      : existing?.subagentSessionId !== undefined
        ? { subagentSessionId: existing.subagentSessionId }
        : {}),
  };

  const blocks: AssistantBlock[] = target.blocks ? [...target.blocks] : [];
  if (found && found.blockIdx >= 0 && found.toolIdx >= 0) {
    const block = blocks[found.blockIdx];
    if (block?.kind === "tools") {
      const nextTools = [...block.tools];
      nextTools[found.toolIdx] = nextTool;
      blocks[found.blockIdx] = { kind: "tools", tools: nextTools };
    }
  } else {
    const tail = blocks[blocks.length - 1];
    if (tail?.kind === "tools") {
      blocks[blocks.length - 1] = {
        kind: "tools",
        tools: [...tail.tools, nextTool],
      };
    } else {
      blocks.push({ kind: "tools", tools: [nextTool] });
    }
  }
  target.blocks = blocks;
  syncToolArrays(target, nextTool);

  if (event.status === "running" && session && !session.archived) {
    session.status = "running";
  }
  return true;
}

function applyPermissionRequestEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  nodeId: string,
  sessionId: string,
  event: MetisPermissionRequestEvent,
): boolean {
  const host = state.hosts.find((h) => h.id === nodeId);
  const toolName = event.toolName ?? event.title ?? "command";
  const command = event.command ?? event.title ?? toolName;
  const approval: PendingApproval = {
    id: event.requestId,
    sessionId,
    hostName: session?.hostName ?? host?.name ?? nodeId,
    cwd: session?.cwd ?? "",
    toolName,
    command,
    riskLevel: event.risk === "high" ? "destructive" : "write",
    reason: event.title ?? `请求执行 ${toolName}`,
  };
  state.pendingApprovalsBySession[sessionId] = approval;
  if (session && !session.archived) {
    session.status = "approval";
  }
  return true;
}

function applyPermissionResolvedEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  sessionId: string,
  event: MetisPermissionResolvedEvent,
): boolean {
  let changed = false;
  const existing = state.pendingApprovalsBySession[sessionId];
  if (existing && existing.id === event.requestId) {
    delete state.pendingApprovalsBySession[sessionId];
    changed = true;
  }
  if (
    session &&
    !session.archived &&
    session.status === "approval" &&
    !state.pendingApprovalsBySession[sessionId]
  ) {
    session.status = state.pendingQuestionsBySession[sessionId]
      ? "question"
      : "running";
    changed = true;
  }
  return changed;
}

function applyCommandReceiptEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  nodeId: string,
  sessionId: string,
  event: MetisCommandReceiptEvent,
): boolean {
  const list = getOrCreateMessageList(state, sessionId);
  const host = state.hosts.find((h) => h.id === nodeId);
  const ts = event.timestampMs > 0 ? event.timestampMs : Date.now();
  const commandLine = event.args
    ? `/${event.name} ${event.args}`
    : `/${event.name}`;
  const detail =
    event.text?.trim() ||
    (event.status === "running"
      ? `正在执行 /${event.name}...`
      : `已执行 /${event.name}`);
  const id = event.commandId
    ? `cmd-${event.commandId}`
    : `cmd-${sessionId}-${event.seq}`;

  const msg: MessageItem = {
    id,
    seq: nextSeqFor(list),
    role: "assistant",
    content: detail,
    timestamp: formatClockTime(ts),
    createdAt: ts,
    receipt: {
      kind: "command",
      decision: event.status,
      status: event.status === "error" ? "error" : "success",
      title: `/${event.name}`,
      detail,
      hostLabel: session?.hostName ?? host?.name ?? "",
      ...(session?.cwd ? { cwd: session.cwd } : {}),
      ...(event.commandId ? { commandId: event.commandId } : {}),
      commandName: event.name,
      commandLine,
    },
  };
  return upsertCommandReceiptMessage(list, msg);
}

function syncAvailableCommands(
  state: DesktopSnapshot,
  sessionId: string,
  commands: readonly SlashCommandDescriptor[],
): boolean {
  if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
  const prev = state.commandsBySessionKey[sessionId];
  if (prev && slashCommandsSignature(prev) === slashCommandsSignature(commands)) {
    return false;
  }
  state.commandsBySessionKey[sessionId] = [...commands];
  return true;
}

function applyStateChangeFields(
  session: SessionItem | undefined,
  patch: {
    readonly state?: HostSessionState;
    readonly permissionMode?: MetisStateChangeEvent["permissionMode"];
    readonly model?: string;
    readonly effort?: string;
    readonly title?: string;
    readonly configOptions?: readonly HostSessionConfigOption[];
  },
): boolean {
  if (!session) return false;
  let changed = false;
  if (patch.state !== undefined) {
    if (patch.state === "archived") {
      if (!session.archived || session.status !== "archived") {
        session.archived = true;
        session.status = "archived";
        session.telemetry.backgroundJobs = 0;
        changed = true;
      }
      if (session.activeCompaction != null) {
        session.activeCompaction = null;
        changed = true;
      }
    } else if (!session.archived) {
      const nextStatus = mapHostStateToDesktopStatus(patch.state);
      if (session.status !== nextStatus) {
        session.status = nextStatus;
        changed = true;
      }
      const nextBg =
        nextStatus === "running"
          ? Math.max(1, session.telemetry.backgroundJobs)
          : 0;
      if (session.telemetry.backgroundJobs !== nextBg) {
        session.telemetry.backgroundJobs = nextBg;
        changed = true;
      }
      if (patch.state === "error" && session.activeCompaction != null) {
        session.activeCompaction = null;
        changed = true;
      }
    }
  }
  if (
    patch.permissionMode !== undefined &&
    session.permissionPreset !== patch.permissionMode
  ) {
    session.permissionPreset = patch.permissionMode;
    changed = true;
  }
  if (patch.model !== undefined && session.model !== patch.model) {
    session.model = patch.model;
    changed = true;
  }
  if (patch.effort !== undefined && session.effort !== patch.effort) {
    session.effort = patch.effort;
    changed = true;
  }
  if (patch.title !== undefined && session.title !== patch.title) {
    session.title = patch.title;
    changed = true;
  }
  if (patch.configOptions !== undefined) {
    if (
      JSON.stringify(session.configOptions ?? null) !==
      JSON.stringify(patch.configOptions)
    ) {
      session.configOptions = patch.configOptions;
      changed = true;
    }
  }
  return changed;
}

function applyUsageEvent(
  session: SessionItem | undefined,
  event: MetisUsageEvent,
): boolean {
  if (!session) return false;
  let changed = false;
  const telemetry = session.telemetry;
  if (
    event.contextUsedTokens !== undefined &&
    Number.isFinite(event.contextUsedTokens) &&
    event.contextUsedTokens >= 0
  ) {
    const used = Math.round(event.contextUsedTokens);
    if (telemetry.contextUsedTokens !== used) {
      telemetry.contextUsedTokens = used;
      changed = true;
    }
  }
  if (
    event.contextWindowTokens !== undefined &&
    Number.isFinite(event.contextWindowTokens) &&
    event.contextWindowTokens > 0
  ) {
    const win = Math.round(event.contextWindowTokens);
    if (telemetry.contextWindow !== win) {
      telemetry.contextWindow = win;
      changed = true;
    }
  }
  if (
    event.inputTokens !== undefined &&
    Number.isFinite(event.inputTokens) &&
    event.inputTokens >= 0
  ) {
    const inp = Math.round(event.inputTokens);
    if (telemetry.uncachedInputTokens !== inp) {
      telemetry.uncachedInputTokens = inp;
      changed = true;
    }
  }
  if (
    event.outputTokens !== undefined &&
    Number.isFinite(event.outputTokens) &&
    event.outputTokens >= 0
  ) {
    const out = Math.round(event.outputTokens);
    if (telemetry.outputTokens !== out) {
      telemetry.outputTokens = out;
      changed = true;
    }
  }
  if (
    event.cachedReadTokens !== undefined &&
    Number.isFinite(event.cachedReadTokens) &&
    event.cachedReadTokens >= 0
  ) {
    const cachedRead = Math.round(event.cachedReadTokens);
    if (telemetry.cacheReadTokens !== cachedRead) {
      telemetry.cacheReadTokens = cachedRead;
      changed = true;
    }
  }
  if (
    event.cachedWriteTokens !== undefined &&
    Number.isFinite(event.cachedWriteTokens) &&
    event.cachedWriteTokens >= 0
  ) {
    const cachedWrite = Math.round(event.cachedWriteTokens);
    if (telemetry.cacheWriteTokens !== cachedWrite) {
      telemetry.cacheWriteTokens = cachedWrite;
      changed = true;
    }
  }
  if (
    event.thoughtTokens !== undefined &&
    Number.isFinite(event.thoughtTokens) &&
    event.thoughtTokens >= 0
  ) {
    const thought = Math.round(event.thoughtTokens);
    if (telemetry.thoughtTokens !== thought) {
      telemetry.thoughtTokens = thought;
      changed = true;
    }
  }
  if (
    event.inputTokens !== undefined ||
    event.cachedReadTokens !== undefined ||
    event.cachedWriteTokens !== undefined
  ) {
    const totalIn =
      (telemetry.uncachedInputTokens ?? 0) +
      (telemetry.cacheReadTokens ?? 0) +
      (telemetry.cacheWriteTokens ?? 0);
    const nextCachePct =
      totalIn > 0
        ? Math.round(((telemetry.cacheReadTokens ?? 0) / totalIn) * 100)
        : 0;
    if (telemetry.cacheHitPct !== nextCachePct) {
      telemetry.cacheHitPct = nextCachePct;
      changed = true;
    }
  }

  const rawCurrency =
    typeof event.costCurrency === "string" && event.costCurrency.trim().length > 0
      ? event.costCurrency.trim().toUpperCase()
      : undefined;
  if (rawCurrency && rawCurrency !== "USD") {
    if (telemetry.costCurrency !== rawCurrency) {
      telemetry.costCurrency = rawCurrency;
      changed = true;
    }
    if (telemetry.costUsd !== undefined) {
      delete telemetry.costUsd;
      changed = true;
    }
  } else {
    if (rawCurrency === "USD" && telemetry.costCurrency !== "USD") {
      telemetry.costCurrency = "USD";
      changed = true;
    }
    if (
      event.costUsd !== undefined &&
      Number.isFinite(event.costUsd) &&
      event.costUsd >= 0
    ) {
      if (telemetry.costUsd !== event.costUsd) {
        telemetry.costUsd = event.costUsd;
        changed = true;
      }
      if (telemetry.costCurrency && telemetry.costCurrency !== "USD") {
        telemetry.costCurrency = "USD";
        changed = true;
      }
    }
  }

  const used = telemetry.contextUsedTokens;
  const win = telemetry.contextWindow;
  if (used !== undefined) {
    const nextPct =
      win && win > 0 ? Math.min(100, Math.round((used / win) * 100)) : 0;
    const nextTokens =
      win && win > 0
        ? `${formatTokenCount(used)} / ${formatTokenCount(win)}`
        : formatTokenCount(used);
    if (telemetry.contextPct !== nextPct) {
      telemetry.contextPct = nextPct;
      changed = true;
    }
    if (telemetry.contextTokens !== nextTokens) {
      telemetry.contextTokens = nextTokens;
      changed = true;
    }
  }
  return changed;
}

function applyTurnTelemetry(
  session: SessionItem | undefined,
  turnTelemetry: MetisTurnTelemetry,
): boolean {
  if (!session) return false;
  let changed = false;
  const telemetry = session.telemetry;
  if (
    turnTelemetry.tokPerSec !== undefined &&
    Number.isFinite(turnTelemetry.tokPerSec) &&
    turnTelemetry.tokPerSec >= 0 &&
    telemetry.tokPerSec !== turnTelemetry.tokPerSec
  ) {
    telemetry.tokPerSec = turnTelemetry.tokPerSec;
    changed = true;
  }
  if (
    turnTelemetry.ttftMs !== undefined &&
    Number.isFinite(turnTelemetry.ttftMs) &&
    turnTelemetry.ttftMs >= 0
  ) {
    const rounded = Math.round(turnTelemetry.ttftMs);
    if (telemetry.ttftMs !== rounded) {
      telemetry.ttftMs = rounded;
      changed = true;
    }
  }
  if (
    turnTelemetry.llmMs !== undefined &&
    Number.isFinite(turnTelemetry.llmMs) &&
    turnTelemetry.llmMs >= 0
  ) {
    const rounded = Math.round(turnTelemetry.llmMs);
    if (telemetry.llmMs !== rounded) {
      telemetry.llmMs = rounded;
      changed = true;
    }
  }
  if (
    turnTelemetry.toolMs !== undefined &&
    Number.isFinite(turnTelemetry.toolMs) &&
    turnTelemetry.toolMs >= 0
  ) {
    const rounded = Math.round(turnTelemetry.toolMs);
    if (telemetry.toolMs !== rounded) {
      telemetry.toolMs = rounded;
      changed = true;
    }
  }
  if (
    turnTelemetry.totalMs !== undefined &&
    Number.isFinite(turnTelemetry.totalMs) &&
    turnTelemetry.totalMs >= 0
  ) {
    const rounded = Math.round(turnTelemetry.totalMs);
    if (telemetry.totalMs !== rounded) {
      telemetry.totalMs = rounded;
      changed = true;
    }
  }
  if (
    turnTelemetry.thinkingMs !== undefined &&
    Number.isFinite(turnTelemetry.thinkingMs) &&
    turnTelemetry.thinkingMs >= 0
  ) {
    const rounded = Math.round(turnTelemetry.thinkingMs);
    if (telemetry.thinkingMs !== rounded) {
      telemetry.thinkingMs = rounded;
      changed = true;
    }
  }
  if (
    turnTelemetry.outputTokens !== undefined &&
    Number.isFinite(turnTelemetry.outputTokens) &&
    turnTelemetry.outputTokens >= 0
  ) {
    const rounded = Math.round(turnTelemetry.outputTokens);
    if (telemetry.outputTokens !== rounded) {
      telemetry.outputTokens = rounded;
      changed = true;
    }
  }
  return changed;
}

function applyTurnCompleteEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  sessionId: string,
  event: MetisTurnCompleteEvent,
): boolean {
  let changed = false;
  const list = state.messagesBySession[sessionId] ?? [];
  const settledStatus: ToolCallItem["status"] = event.error ? "error" : "done";
  for (const msg of list) {
    if (msg.streaming) {
      msg.streaming = false;
      changed = true;
    }
    if (msg.blocks) {
      for (let bi = 0; bi < msg.blocks.length; bi += 1) {
        const block = msg.blocks[bi];
        if (block?.kind !== "tools") continue;
        if (block.tools.some((t) => t.status === "running")) {
          msg.blocks[bi] = {
            kind: "tools",
            tools: block.tools.map((t) =>
              t.status === "running" ? { ...t, status: settledStatus } : t,
            ),
          };
          changed = true;
        }
      }
    }
    if (msg.toolCalls?.some((t) => t.status === "running")) {
      msg.toolCalls = msg.toolCalls.map((t) =>
        t.status === "running" ? { ...t, status: settledStatus } : t,
      );
      changed = true;
    }
    if (msg.tools?.some((t) => t.status === "running")) {
      msg.tools = msg.tools.map((t) =>
        t.status === "running" ? { ...t, status: settledStatus } : t,
      );
      changed = true;
    }
  }

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (isAssistantTurnMessage(msg)) {
      if (msg.startedAt !== undefined) {
        const endTs = event.timestampMs > 0 ? event.timestampMs : Date.now();
        msg.elapsedMs = Math.max(0, Math.round(endTs - msg.startedAt));
        changed = true;
      }
      break;
    }
  }

  if (session && !session.archived && session.status === "running") {
    session.status = "idle";
    session.telemetry.backgroundJobs = 0;
    changed = true;
  }

  if (session && session.activeCompaction != null) {
    session.activeCompaction = null;
    changed = true;
  }

  if (state.pendingApprovalsBySession[sessionId]) {
    delete state.pendingApprovalsBySession[sessionId];
    changed = true;
  }

  if (event.error) {
    const formatted = formatUserError(event.error);
    state.lastError = formatted;
    if (!state.sessionErrorsBySession) state.sessionErrorsBySession = {};
    state.sessionErrorsBySession[sessionId] = formatted;
    changed = true;
  } else if (state.sessionErrorsBySession?.[sessionId]) {
    delete state.sessionErrorsBySession[sessionId];
    changed = true;
  }

  return changed;
}

function applySystemNoticeEvent(
  state: DesktopSnapshot,
  sessionId: string,
  event: MetisSystemNoticeEvent,
): boolean {
  const list = getOrCreateMessageList(state, sessionId);
  const stableId = `sys-${sessionId}-${event.seq}`;
  if (list.some((m) => m.id === stableId)) return false;
  const ts = event.timestampMs > 0 ? event.timestampMs : Date.now();
  const checkedUrl = event.actionUrl
    ? sanitizeExternalElicitationUrl(event.actionUrl)
    : undefined;
  const safeActionUrl =
    checkedUrl?.safe && checkedUrl.url ? checkedUrl.url : undefined;
  list.push({
    id: stableId,
    seq: nextSeqFor(list),
    role: "user",
    content: event.detail,
    systemContext: {
      label: event.label,
      detail: event.detail,
      ...(event.form ? { form: event.form } : {}),
      ...(event.severity ? { severity: event.severity } : {}),
      ...(event.title ? { title: event.title } : {}),
      ...(event.code ? { code: event.code } : {}),
      ...(safeActionUrl ? { actionUrl: safeActionUrl } : {}),
    },
    timestamp: formatClockTime(ts),
    createdAt: ts,
  });
  return true;
}

function applyCompactionUpdateEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  sessionId: string,
  event: MetisCompactionEvent,
): boolean {
  const ts = event.timestampMs > 0 ? event.timestampMs : Date.now();
  const beforeTokens =
    event.beforeTokens !== undefined &&
    Number.isFinite(event.beforeTokens) &&
    event.beforeTokens >= 0
      ? Math.round(event.beforeTokens)
      : undefined;
  const afterTokens =
    event.afterTokens !== undefined &&
    Number.isFinite(event.afterTokens) &&
    event.afterTokens >= 0
      ? Math.round(event.afterTokens)
      : undefined;

  if (event.status === "started") {
    if (!session) return false;
    const nextActive = {
      ...(event.compactionId ? { compactionId: event.compactionId } : {}),
      ...(beforeTokens !== undefined ? { beforeTokens } : {}),
      startedAtMs: ts,
    };
    if (
      JSON.stringify(session.activeCompaction ?? null) ===
      JSON.stringify(nextActive)
    ) {
      return false;
    }
    session.activeCompaction = nextActive;
    return true;
  }

  let changed = false;
  if (session && session.activeCompaction != null) {
    session.activeCompaction = null;
    changed = true;
  }

  const list = getOrCreateMessageList(state, sessionId);

  if (event.status === "completed") {
    const stableId = event.compactionId
      ? `compact-${sessionId}-${event.compactionId}`
      : `compact-${sessionId}-${event.seq}`;
    const alreadyExists = list.some(
      (m) =>
        m.id === stableId ||
        Boolean(
          event.compactionId &&
            m.compaction?.compactionId === event.compactionId,
        ),
    );
    if (alreadyExists) return changed;
    const summary = event.summary?.trim() || undefined;
    list.push({
      id: stableId,
      seq: nextSeqFor(list),
      role: "user",
      content: summary ?? "",
      compaction: {
        ...(event.compactionId ? { compactionId: event.compactionId } : {}),
        ...(beforeTokens !== undefined ? { beforeTokens } : {}),
        ...(afterTokens !== undefined ? { afterTokens } : {}),
        ...(summary ? { summary } : {}),
      },
      timestamp: formatClockTime(ts),
      createdAt: ts,
    });
    return true;
  }

  // status === "failed" -> downgrade to warning notice with /compact retry action
  const stableId = event.compactionId
    ? `compact-err-${sessionId}-${event.compactionId}`
    : `compact-err-${sessionId}-${event.seq}`;
  if (list.some((m) => m.id === stableId)) return changed;
  const detail =
    event.errorMessage?.trim() || "上下文压缩未完成，可稍后重试 /compact。";
  list.push({
    id: stableId,
    seq: nextSeqFor(list),
    role: "user",
    content: detail,
    systemContext: {
      label: "上下文压缩失败",
      title: "上下文压缩失败",
      detail,
      severity: "warning",
      code: "COMPACTION_FAILED",
      retryCommand: "/compact",
    },
    timestamp: formatClockTime(ts),
    createdAt: ts,
  });
  return true;
}

function applyQuotaUpdateEvent(
  state: DesktopSnapshot,
  nodeId: string,
  event: MetisQuotaUpdateEvent,
): boolean {
  return upsertNodeQuotaSnapshot(state, nodeId, event.quota);
}

function applyPlanSnapshot(
  session: SessionItem | undefined,
  nextPlan: MetisPlanSnapshot | null,
): boolean {
  if (!session) return false;
  const normalized: MetisPlanSnapshot | null =
    nextPlan && nextPlan.entries.length > 0 ? nextPlan : null;
  if (JSON.stringify(session.plan ?? null) === JSON.stringify(normalized)) {
    return false;
  }
  session.plan = normalized;
  return true;
}

function applyPlanUpdateEvent(
  session: SessionItem | undefined,
  event: MetisPlanUpdateEvent,
): boolean {
  if (event.removed === true || event.plan === null || event.entries.length === 0) {
    return applyPlanSnapshot(session, null);
  }
  const snapshot: MetisPlanSnapshot = event.plan ?? {
    ...(event.planId ? { planId: event.planId } : {}),
    entries: event.entries,
    updatedAtMs: event.timestampMs,
  };
  return applyPlanSnapshot(session, snapshot);
}

function toDesktopPendingQuestion(
  sessionId: string,
  raw: Pick<
    HostPendingQuestion,
    | "requestId"
    | "mode"
    | "title"
    | "message"
    | "prompt"
    | "url"
    | "schema"
    | "awaitingExternal"
    | "source"
  >,
): PendingQuestion {
  return {
    id: raw.requestId,
    sessionId,
    prompt: raw.prompt ?? raw.message ?? raw.title ?? "",
    options: [],
    mode: raw.mode,
    ...(raw.title ? { title: raw.title } : {}),
    ...(raw.message !== undefined ? { message: raw.message } : {}),
    ...(raw.schema ? { schema: raw.schema } : {}),
    ...(raw.url ? { url: raw.url } : {}),
    ...(raw.source ? { source: raw.source } : {}),
    ...(raw.awaitingExternal !== undefined
      ? { awaitingExternal: raw.awaitingExternal }
      : {}),
  };
}

function applyQuestionRequestEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  sessionId: string,
  event: MetisQuestionRequestEvent,
): boolean {
  if (session?.archived) return false;
  const nextQuestion = toDesktopPendingQuestion(sessionId, event);
  const existing = state.pendingQuestionsBySession[sessionId];
  const changedQuestion =
    JSON.stringify(existing ?? null) !== JSON.stringify(nextQuestion);
  if (changedQuestion) {
    state.pendingQuestionsBySession[sessionId] = nextQuestion;
  }
  let changedStatus = false;
  if (
    session &&
    !session.archived &&
    !state.pendingApprovalsBySession[sessionId] &&
    session.status !== "question"
  ) {
    session.status = "question";
    changedStatus = true;
  }
  return changedQuestion || changedStatus;
}

function applyQuestionResolvedEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  sessionId: string,
  event: MetisQuestionResolvedEvent,
): boolean {
  let changed = false;
  const existing = state.pendingQuestionsBySession[sessionId];
  if (existing && existing.id === event.requestId) {
    delete state.pendingQuestionsBySession[sessionId];
    changed = true;
  }
  if (
    session &&
    !session.archived &&
    session.status === "question" &&
    !state.pendingQuestionsBySession[sessionId]
  ) {
    session.status = state.pendingApprovalsBySession[sessionId]
      ? "approval"
      : "running";
    changed = true;
  }
  return changed;
}

function syncResponsePendingQuestions(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  sessionId: string,
  pendingQuestions: readonly HostPendingQuestion[],
): boolean {
  const existing = state.pendingQuestionsBySession[sessionId];
  if (session?.archived) {
    if (existing) {
      delete state.pendingQuestionsBySession[sessionId];
      return true;
    }
    return false;
  }
  const first = pendingQuestions[0];
  if (first) {
    const nextQuestion = toDesktopPendingQuestion(sessionId, first);
    let changed = false;
    if (JSON.stringify(existing ?? null) !== JSON.stringify(nextQuestion)) {
      state.pendingQuestionsBySession[sessionId] = nextQuestion;
      changed = true;
    }
    if (
      session &&
      !state.pendingApprovalsBySession[sessionId] &&
      session.status !== "question"
    ) {
      session.status = "question";
      changed = true;
    }
    return changed;
  }
  if (existing && (existing.source === "acp" || existing.mode === "form" || existing.mode === "url")) {
    delete state.pendingQuestionsBySession[sessionId];
    if (session && session.status === "question") {
      session.status = state.pendingApprovalsBySession[sessionId]
        ? "approval"
        : "idle";
    }
    return true;
  }
  return false;
}

function applySingleMetisSessionEvent(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  nodeId: string,
  sessionId: string,
  event: MetisSessionEvent,
): boolean {
  switch (event.kind) {
    case "user_message":
      return applyUserMessageEvent(state, sessionId, event);
    case "assistant_delta":
      return applyAssistantDeltaEvent(state, session, sessionId, event);
    case "thinking_delta":
      return applyThinkingDeltaEvent(state, session, sessionId, event);
    case "assistant_message":
      return applyAssistantMessageEvent(state, sessionId, event);
    case "tool_call":
      return applyToolCallEvent(state, session, sessionId, event);
    case "permission_request":
      return applyPermissionRequestEvent(
        state,
        session,
        nodeId,
        sessionId,
        event,
      );
    case "permission_resolved":
      return applyPermissionResolvedEvent(state, session, sessionId, event);
    case "question_request":
      return applyQuestionRequestEvent(state, session, sessionId, event);
    case "question_resolved":
      return applyQuestionResolvedEvent(state, session, sessionId, event);
    case "command_receipt":
      return applyCommandReceiptEvent(state, session, nodeId, sessionId, event);
    case "available_commands":
      return syncAvailableCommands(state, sessionId, event.commands);
    case "state_change":
      return applyStateChangeFields(session, event);
    case "usage":
      return applyUsageEvent(session, event);
    case "turn_complete":
      return applyTurnCompleteEvent(state, session, sessionId, event);
    case "system_notice":
      return applySystemNoticeEvent(state, sessionId, event);
    case "compaction_update":
      return applyCompactionUpdateEvent(state, session, sessionId, event);
    case "quota_update":
      return applyQuotaUpdateEvent(state, nodeId, event);
    case "plan_update":
      return applyPlanUpdateEvent(session, event);
  }
}

/**
 * Consume a unified `HostSessionEventsResponse` (`MetisSessionEvent` envelope)
 * from any host runtime engine (`dsh`, `acp`, or future `rpc` engines) and
 * reconcile it into Desktop's `DesktopSnapshot` state.
 */
export function applyMetisSessionEventsToDesktopState(
  state: DesktopSnapshot,
  nodeId: string,
  response: HostSessionEventsResponse,
): ApplyMetisSessionEventsResult {
  const sessionId = response.sessionId;
  const session = state.sessions.find((s) => s.id === sessionId);
  const appliedMap = getAppliedSeqMap(state);
  const truncated = response.truncated === true;
  const prevAppliedSeq = truncated ? 0 : (appliedMap.get(sessionId) ?? 0);
  let maxBatchSeq = prevAppliedSeq;
  let changed = false;
  let appliedEvents = 0;

  for (const event of response.events) {
    if (!truncated && event.seq <= prevAppliedSeq) continue;
    if (
      applySingleMetisSessionEvent(state, session, nodeId, sessionId, event)
    ) {
      changed = true;
      appliedEvents += 1;
    }
    if (event.seq > maxBatchSeq) {
      maxBatchSeq = event.seq;
    }
  }

  if (truncated) {
    appliedMap.set(sessionId, maxBatchSeq);
  } else if (maxBatchSeq > prevAppliedSeq) {
    appliedMap.set(sessionId, maxBatchSeq);
  }

  if (
    applyStateChangeFields(session, {
      state: response.state,
      permissionMode: response.permissionMode,
      model: response.model,
      effort: response.effort,
      title: response.title,
      ...(response.configOptions !== undefined
        ? { configOptions: response.configOptions }
        : {}),
    })
  ) {
    changed = true;
  }

  if (
    response.plan !== undefined &&
    applyPlanSnapshot(session, response.plan)
  ) {
    changed = true;
  }

  if (
    response.pendingQuestions !== undefined &&
    syncResponsePendingQuestions(
      state,
      session,
      sessionId,
      response.pendingQuestions,
    )
  ) {
    changed = true;
  } else if (
    response.pendingQuestions === undefined &&
    (response.state === "idle" ||
      response.state === "archived" ||
      response.state === "error") &&
    syncResponsePendingQuestions(state, session, sessionId, [])
  ) {
    changed = true;
  }

  if (
    response.state === "idle" ||
    response.state === "archived" ||
    response.state === "error"
  ) {
    if (state.pendingApprovalsBySession[sessionId]) {
      delete state.pendingApprovalsBySession[sessionId];
      changed = true;
    }
    const list = state.messagesBySession[sessionId];
    if (list) {
      for (const msg of list) {
        if (msg.streaming) {
          msg.streaming = false;
          changed = true;
        }
      }
    }
  }

  if (
    response.availableCommands !== undefined &&
    syncAvailableCommands(state, sessionId, response.availableCommands)
  ) {
    changed = true;
  }

  if (
    response.turnTelemetry !== undefined &&
    applyTurnTelemetry(session, response.turnTelemetry)
  ) {
    changed = true;
  }

  if (
    response.quota !== undefined &&
    upsertNodeQuotaSnapshot(state, nodeId, response.quota, {
      onlyIfNewer: true,
    })
  ) {
    changed = true;
  }

  return {
    changed,
    appliedEvents,
    lastSeq: response.lastSeq,
    hasMore: response.hasMore,
    truncated,
  };
}
