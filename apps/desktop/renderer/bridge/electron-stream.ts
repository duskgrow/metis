import {
  extractToolBrief,
  isFileModifyingToolName,
  isSubagentDelegationToolName,
  mapDshPermissionPreset,
  mergeSubagentToolViewPayload,
  type MetisMcpSemanticKind,
  type MetisToolKind,
} from "@metis/protocol/runtime";
import {
  absorbLeadingSystemContext,
  appendBoundedUtf8Tail,
  applyToolResultToMessages,
  cloneBlocks,
  ensureBlocks,
  extractCommandRunInfo,
  extractContentText,
  extractOpenTurnStart,
  extractTurnChanges,
  mergeAssistantMessageIntoList,
  normalizeApprovalPayload,
  normalizeChatHistory,
  normalizeCommandDoneEvent,
  normalizeQuestionPayload,
  normalizeWireEventMessage,
  stampTurnChangesOnAssistant,
  TOOL_OUTPUT_TAIL_MAX_BYTES,
  type CommandRunInfo,
  type ToolResultApplyOptions,
} from "./dsh-event-normalizers";
import {
  applySubagentProjectionsToSession,
  bumpDiffRevision,
  clearSessionUnreadOnSelect,
  diffRevisionKey,
  extractDshModelSelection,
  formatClockTime,
  formatRelativeTime,
  normalizeMcpStatus,
  stripOfflineWorkspacePathStatus,
} from "./dsh-normalizers";

export { diffRevisionKey };
import {
  applyProjectionChangesToTelemetry,
  applyProjectionsToTelemetry,
  applyRequestContextToTelemetry,
  applyUsageToTelemetry,
  extractActiveQuestionFromProjections,
  extractReasoningDelta,
  extractSessionError,
  extractStreamDelta,
  extractTurnEndError,
} from "./dsh-telemetry";
import {
  mapHostStatus,
  type CoordinatorSnapshot,
  type ElectronStreamBatch,
} from "./electron-ipc-types";
import {
  nextSeqFor,
  reconcileActiveSession,
  type ReconcileActiveSessionResult,
} from "./snapshot-utils";
import {
  clearHostErrorsOnState,
  clearSessionErrorsOnState,
  recordScopedErrorOnState,
} from "./scoped-error-store";
import {
  hasArchivedAncestor,
  propagateArchivedToDescendants,
} from "./session-tree";
import {
  isOptimisticUserMessage,
  mergeOptimisticContentParts,
  mergeOptimisticMediaAttachments,
  optimisticMatchesAuthoritative,
} from "./optimistic-matching";
import {
  commandReceiptsMatch,
  isOptimisticCommandReceipt,
  upsertCommandReceiptMessage,
} from "./slash-commands";
import {
  buildStreamingToolViewPayload,
  extractPartialJsonStrings,
} from "./partial-json-tool-extractor";
import {
  collectDesktopKnownMcpServers,
  enrichToolCallFields,
} from "./tool-call-classifier";
import {
  earliestValidTimestamp,
  mergeSyntheticSubagentCardIntoRealTool,
  settlePriorNonSubagentTools,
  settleRunningToolTree,
  type SettleRunningToolTreeOptions,
} from "./tool-settlement";
import type {
  DesktopSnapshot,
  HostStatus,
  MessageItem,
  MetisToolViewPayload,
  PermissionMode,
  QueuedMessageItem,
  SessionImageLimits,
  SessionItem,
  SubagentProgressSummary,
  SubagentStepPreview,
  ToolCallItem,
  TurnChangeAnnouncement,
  TurnSubagentChangeRef,
  WorkspaceEntry,
} from "./types";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const nowClock = (): string => formatClockTime(Date.now());
const turnStartsByState = new WeakMap<DesktopSnapshot, Map<string, number>>();
const getTurnStarts = (state: DesktopSnapshot): Map<string, number> => {
  let m = turnStartsByState.get(state);
  if (!m) {
    m = new Map();
    turnStartsByState.set(state, m);
  }
  return m;
};
const parentTurnPendingByState = new WeakMap<DesktopSnapshot, Set<string>>();
const getParentTurnPending = (state: DesktopSnapshot): Set<string> => {
  let s = parentTurnPendingByState.get(state);
  if (!s) {
    s = new Set();
    parentTurnPendingByState.set(state, s);
  }
  return s;
};
const syntheticTurnActiveByState = new WeakMap<DesktopSnapshot, Set<string>>();
const getSyntheticTurnActive = (state: DesktopSnapshot): Set<string> => {
  let s = syntheticTurnActiveByState.get(state);
  if (!s) {
    s = new Set();
    syntheticTurnActiveByState.set(state, s);
  }
  return s;
};

interface ToolCallStartRecord {
  serverTime?: number;
  localTime: number;
}
const MAX_TOOL_START_ENTRIES = 500;
const MAX_STREAMING_TOOL_ARGS_CHARS = 128 * 1024;
const MAX_STREAMING_TOOL_ENTRIES = 128;
const MAX_STREAMING_SUBAGENT_STEPS = 12;
const MAX_STREAMING_NESTED_TOOLS = 24;
const SYNTHETIC_DSH_SUBAGENT_PREFIX = "subagent:";
const SYNTHETIC_DSH_SUBAGENT_SUMMARY = "子代理执行中";

interface ActiveStreamingToolCall {
  id: string;
  name: string;
  index?: number;
  argsBuf: string;
  truncated?: boolean;
  toolKind?: string;
  meta?: Rec;
  originChildSessionId?: string;
  delegatedChildSessionId?: string;
  parentToolCallId?: string;
  isSubagent?: boolean;
  mcpServer?: string;
  mcpTool?: string;
  mcpSemanticKind?: string;
}

interface SessionStreamingToolState {
  byId: Map<string, ActiveStreamingToolCall>;
  idByIndex: Map<number, string>;
}

const streamingToolsByState = new WeakMap<
  DesktopSnapshot,
  Map<string, SessionStreamingToolState>
>();

function getStreamingToolState(
  state: DesktopSnapshot,
  sessionId: string,
): SessionStreamingToolState {
  let bySession = streamingToolsByState.get(state);
  if (!bySession) {
    bySession = new Map();
    streamingToolsByState.set(state, bySession);
  }
  let entry = bySession.get(sessionId);
  if (!entry) {
    entry = { byId: new Map(), idByIndex: new Map() };
    bySession.set(sessionId, entry);
  }
  return entry;
}

function clearStreamingToolCallBuffer(
  state: DesktopSnapshot,
  sessionId: string,
  callId: string | undefined,
): void {
  if (!callId) return;
  const entry = streamingToolsByState.get(state)?.get(sessionId);
  if (!entry) return;
  const existing = entry.byId.get(callId);
  if (existing) {
    if (
      existing.index !== undefined &&
      entry.idByIndex.get(existing.index) === callId
    ) {
      entry.idByIndex.delete(existing.index);
    }
    entry.byId.delete(callId);
  }
}

function clearSessionStreamingToolBuffers(
  state: DesktopSnapshot,
  sessionId: string,
): void {
  streamingToolsByState.get(state)?.delete(sessionId);
}
const commandRunsByState = new WeakMap<
  DesktopSnapshot,
  Map<string, CommandRunInfo>
>();
const getCommandRuns = (state: DesktopSnapshot): Map<string, CommandRunInfo> => {
  let m = commandRunsByState.get(state);
  if (!m) {
    m = new Map();
    commandRunsByState.set(state, m);
  }
  return m;
};
function recordCommandRun(
  state: DesktopSnapshot,
  sessionId: string,
  info: CommandRunInfo,
): void {
  const map = getCommandRuns(state);
  const key = `${sessionId}\0${info.commandId}`;
  if (map.size >= MAX_TOOL_START_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, info);
}
function consumeCommandRun(
  state: DesktopSnapshot,
  sessionId: string,
  commandId: string | undefined,
): CommandRunInfo | undefined {
  if (!commandId) return undefined;
  const map = getCommandRuns(state);
  const key = `${sessionId}\0${commandId}`;
  const info = map.get(key);
  if (info) map.delete(key);
  return info;
}
const toolCallStartsByState = new WeakMap<
  DesktopSnapshot,
  Map<string, ToolCallStartRecord>
>();
const getToolCallStarts = (
  state: DesktopSnapshot,
): Map<string, ToolCallStartRecord> => {
  let m = toolCallStartsByState.get(state);
  if (!m) {
    m = new Map();
    toolCallStartsByState.set(state, m);
  }
  return m;
};
function recordToolCallStart(
  state: DesktopSnapshot,
  sessionId: string,
  callId: string,
  serverTime?: number,
  localTime = Date.now(),
): void {
  if (!callId) return;
  const map = getToolCallStarts(state);
  const key = `${sessionId}\0${callId}`;
  const prev = map.get(key);
  if (prev) {
    if (serverTime !== undefined) prev.serverTime = serverTime;
    return;
  }
  if (map.size >= MAX_TOOL_START_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, {
    ...(serverTime !== undefined ? { serverTime } : {}),
    localTime,
  });
}
function consumeToolCallTiming(
  state: DesktopSnapshot,
  sessionId: string,
  callId: string | undefined,
  serverResultTime: number | undefined,
  localResultTime?: number,
): ToolResultApplyOptions | undefined {
  if (!callId) return undefined;
  const map = getToolCallStarts(state);
  const key = `${sessionId}\0${callId}`;
  const rec = map.get(key);
  if (!rec) return undefined;
  map.delete(key);
  if (serverResultTime !== undefined && rec.serverTime !== undefined) {
    return {
      callStartTimes: new Map([[callId, rec.serverTime]]),
      resultTime: serverResultTime,
    };
  }
  return {
    callStartTimes: new Map([[callId, rec.localTime]]),
    resultTime: localResultTime ?? Date.now(),
  };
}
function extractLatestSessionTitle(
  rawList: readonly unknown[],
): string | undefined {
  for (let i = rawList.length - 1; i >= 0; i -= 1) {
    const item = rawList[i];
    if (!isRec(item)) continue;
    const ev = isRec(item.event)
      ? item.event
      : isRec(item.payload)
        ? item.payload
        : item;
    const kind = str(ev.type) ?? str(ev.kind) ?? "";
    if (kind !== "session/title") continue;
    const data = isRec(ev.data) ? ev.data : ev;
    const title = str(data.title) ?? str(ev.title);
    if (title) return title;
  }
  return undefined;
}
function extractPermissionPresetFromProjections(
  payload: Rec,
): PermissionMode | undefined {
  let raw: unknown;
  if (Array.isArray(payload.changes)) {
    for (let i = payload.changes.length - 1; i >= 0; i -= 1) {
      const change = payload.changes[i];
      if (!isRec(change) || change.key !== "permissions") continue;
      raw = change.val !== undefined ? change.val : change.value;
      break;
    }
  }
  if (raw === undefined && isRec(payload.values) && "permissions" in payload.values) {
    raw = payload.values.permissions;
  }
  if (
    raw === undefined &&
    isRec(payload.projections) &&
    isRec(payload.projections.values) &&
    "permissions" in payload.projections.values
  ) {
    raw = payload.projections.values.permissions;
  }
  if (raw === undefined) return undefined;
  const currentValue = isRec(raw) ? raw.currentValue : raw;
  return mapDshPermissionPreset(currentValue);
}

function extractImageLimitsFromValue(
  raw: unknown,
): SessionImageLimits | undefined {
  if (!isRec(raw)) return undefined;
  const maxImageBytes = num(raw.maxImageBytes);
  const maxImagesPerMessage = num(raw.maxImagesPerMessage);
  const maxMessageImageBytes = num(raw.maxMessageImageBytes);
  const maxImagePixels = num(raw.maxImagePixels);
  const maxImageDimension = num(raw.maxImageDimension);
  const mediaTypes = Array.isArray(raw.mediaTypes)
    ? raw.mediaTypes.filter(
        (m): m is string => typeof m === "string" && m.trim().length > 0,
      )
    : undefined;
  if (
    maxImageBytes === undefined &&
    maxImagesPerMessage === undefined &&
    maxMessageImageBytes === undefined &&
    maxImagePixels === undefined &&
    maxImageDimension === undefined &&
    (!mediaTypes || mediaTypes.length === 0)
  ) {
    return undefined;
  }
  return {
    ...(maxImageBytes !== undefined ? { maxImageBytes } : {}),
    ...(maxImagesPerMessage !== undefined ? { maxImagesPerMessage } : {}),
    ...(maxMessageImageBytes !== undefined ? { maxMessageImageBytes } : {}),
    ...(maxImagePixels !== undefined ? { maxImagePixels } : {}),
    ...(maxImageDimension !== undefined ? { maxImageDimension } : {}),
    ...(mediaTypes && mediaTypes.length > 0 ? { mediaTypes } : {}),
  };
}

function extractImageLimitsFromProjections(
  payload: Rec,
): SessionImageLimits | undefined {
  if (Array.isArray(payload.changes)) {
    for (let i = payload.changes.length - 1; i >= 0; i -= 1) {
      const change = payload.changes[i];
      if (!isRec(change)) continue;
      if (change.key === "imageLimits" || change.name === "imageLimits") {
        const parsed = extractImageLimitsFromValue(
          change.val !== undefined ? change.val : change.value,
        );
        if (parsed) return parsed;
      }
    }
  }
  if (isRec(payload.values) && "imageLimits" in payload.values) {
    const parsed = extractImageLimitsFromValue(payload.values.imageLimits);
    if (parsed) return parsed;
  }
  if (
    isRec(payload.projections) &&
    isRec(payload.projections.values) &&
    "imageLimits" in payload.projections.values
  ) {
    const parsed = extractImageLimitsFromValue(
      payload.projections.values.imageLimits,
    );
    if (parsed) return parsed;
  }
  return undefined;
}

function extractTitleFromProjections(payload: Rec): string | undefined {
  if (Array.isArray(payload.changes)) {
    for (let i = payload.changes.length - 1; i >= 0; i -= 1) {
      const change = payload.changes[i];
      if (!isRec(change)) continue;
      if (change.key === "title" || change.key === "sessionTitle") {
        const val = str(change.val) ?? str(change.value);
        if (val) return val;
      }
    }
  }
  if (isRec(payload.values)) {
    const val = str(payload.values.title) ?? str(payload.values.sessionTitle);
    if (val) return val;
  }
  if (isRec(payload.projections) && isRec(payload.projections.values)) {
    const val =
      str(payload.projections.values.title) ??
      str(payload.projections.values.sessionTitle);
    if (val) return val;
  }
  return undefined;
}

const SHELL_GIT_REFRESH_THROTTLE_MS = 1500;
const SHELL_TOOL_NAME_RE =
  /(?:^|[_:/-])(?:bash|shell|sh|zsh|cmd|pwsh|powershell|terminal|exec|run_command|execute_command|command)(?:$|[_:/-])/i;
const shellGitRefreshAtByState = new WeakMap<
  DesktopSnapshot,
  Map<string, number>
>();
const getShellGitRefreshAt = (state: DesktopSnapshot): Map<string, number> => {
  let m = shellGitRefreshAtByState.get(state);
  if (!m) {
    m = new Map();
    shellGitRefreshAtByState.set(state, m);
  }
  return m;
};

export type GitRefreshReason =
  "turn/start" | "turn/end" | "workspace/changes" | "shell/tool_result";

export interface StreamGuardHooks {
  readonly abortingSessions?: Map<string, number>;
  readonly optimisticRunningUntil?: Map<string, number>;
  readonly now?: () => number;
  readonly onGitRefresh?: (
    hostId: string,
    cwd: string,
    reason: GitRefreshReason,
    sessionId?: string,
  ) => void;
  readonly onSessionRemoved?: (sessionId: string, nodeId?: string) => void;
  readonly onSessionSnapshot?: (sessionId: string) => void;
  readonly onBeforeSessionSnapshotApply?: (
    sessionId: string,
    nodeId: string | undefined,
    incomingMessages: readonly MessageItem[],
    incomingAsOfSeq: number | undefined,
  ) => boolean;
  readonly onSessionSettled?: (
    sessionId: string,
    nodeId: string | undefined,
    reason: "snapshot" | "turn_end" | "status_idle",
    asOfSeq?: number,
  ) => void;
  readonly onSessionRunning?: (
    sessionId: string,
    nodeId: string | undefined,
  ) => void;
  readonly onHostStatusChange?: (nodeId: string, status: HostStatus) => void;
  readonly onActiveSessionTransition?: (
    result: ReconcileActiveSessionResult,
  ) => void;
  readonly onMessagesMutated?: (sessionId: string) => void;
  readonly onDelegationToolActivity?: (
    nodeId: string,
    sessionId: string,
    phase: "call" | "result",
    delegatedChildSessionId?: string,
  ) => void;
}

export interface StreamHooks extends StreamGuardHooks {
  readonly onCoordinator: (coord: CoordinatorSnapshot) => void;
  readonly onHydrateNode: (nodeId: string) => void;
  readonly onRefreshModelsAndSettings: (nodeId: string) => void;
}

function isSessionAborting(
  hooks: StreamGuardHooks | undefined,
  sessionId: string,
): boolean {
  const map = hooks?.abortingSessions;
  if (!map) return false;
  const until = map.get(sessionId);
  if (until === undefined) return false;
  const now = hooks.now ? hooks.now() : Date.now();
  if (now >= until) {
    map.delete(sessionId);
    return false;
  }
  return true;
}

function parseQueuedEntries(
  rawList: unknown,
  queue: "next-turn" | "next-step",
): QueuedMessageItem[] {
  if (!Array.isArray(rawList)) return [];
  const items: QueuedMessageItem[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const raw = rawList[i];
    if (typeof raw === "string") {
      const text = raw.trim();
      if (text) items.push({ id: `${queue}-${i}`, queue, text });
      continue;
    }
    if (!isRec(raw)) continue;
    // DSH next-step inbox can also hold non-user injected additionalContexts; skip those in user queue UI.
    if (
      queue === "next-step" &&
      isRec(raw.source) &&
      typeof raw.source.kind === "string" &&
      raw.source.kind !== "user"
    ) {
      continue;
    }
    const id =
      str(raw.id) ?? str(raw.itemId) ?? str(raw.messageId) ?? `${queue}-${i}`;
    let text =
      typeof raw.text === "string"
        ? raw.text
        : raw.content !== undefined
          ? extractContentText(raw.content).text
          : "";
    text = text.trim();
    if (!text && Array.isArray(raw.content) && raw.content.length > 0) {
      text = "[附件]";
    }
    if (!text) continue;
    const createdAt = num(raw.createdAt) ?? num(raw.time);
    items.push({
      id,
      queue,
      text,
      ...(createdAt !== undefined ? { createdAt } : {}),
    });
  }
  return items;
}

export function extractQueuedMessagesFromProjections(
  projections: unknown,
): QueuedMessageItem[] | null {
  if (!isRec(projections)) return null;
  let hasInbox = false;
  let inboxRaw: unknown;

  if (Array.isArray(projections.changes)) {
    for (const item of projections.changes) {
      if (isRec(item) && item.key === "inbox") {
        hasInbox = true;
        inboxRaw = item.val !== undefined ? item.val : item.value;
      }
    }
  }
  if (!hasInbox && isRec(projections.values) && "inbox" in projections.values) {
    hasInbox = true;
    inboxRaw = projections.values.inbox;
  }
  if (!hasInbox && "inbox" in projections) {
    hasInbox = true;
    inboxRaw = projections.inbox;
  }
  if (!hasInbox) return null;
  if (!isRec(inboxRaw)) return [];

  const nextTurn = parseQueuedEntries(
    inboxRaw["next-turn"] ?? inboxRaw.nextTurn,
    "next-turn",
  );
  const nextStep = parseQueuedEntries(
    inboxRaw["next-step"] ?? inboxRaw.nextStep,
    "next-step",
  );
  return [...nextTurn, ...nextStep];
}

function syncQueuedMessages(
  state: DesktopSnapshot,
  sessionId: string,
  queued: readonly QueuedMessageItem[],
): void {
  const mutable = state as {
    queuedMessagesBySession?: Record<string, readonly QueuedMessageItem[]>;
  };
  if (!mutable.queuedMessagesBySession) mutable.queuedMessagesBySession = {};
  mutable.queuedMessagesBySession[sessionId] = [...queued];
  const session = state.sessions.find((s) => s.id === sessionId);
  if (session) session.queuedCount = queued.length;
}

function pruneMatchedQueuedMessage(
  state: DesktopSnapshot,
  sessionId: string,
  msg: MessageItem,
): void {
  const existing = state.queuedMessagesBySession?.[sessionId];
  if (!existing || existing.length === 0) return;
  const trimmed = msg.content.trim();
  let removed = false;
  const next: QueuedMessageItem[] = [];
  for (const item of existing) {
    if (!removed && item.id === msg.id) {
      removed = true;
      continue;
    }
    if (
      !removed &&
      item.id.startsWith("opt-") &&
      trimmed.length > 0 &&
      item.text.trim() === trimmed
    ) {
      removed = true;
      continue;
    }
    next.push(item);
  }
  if (removed) syncQueuedMessages(state, sessionId, next);
}

function ensureStreamingAssistant(
  state: DesktopSnapshot,
  sessionId: string,
  batchSeq: number,
): MessageItem {
  const list = state.messagesBySession[sessionId] ?? [],
    turnStart = getTurnStarts(state).get(sessionId);
  let target = list[list.length - 1];
  if (
    !target ||
    target.role !== "assistant" ||
    target.receipt ||
    target.systemContext ||
    (target.elapsedMs !== undefined && !target.streaming)
  ) {
    const streamId = `stream-${batchSeq}-${list.length}`;
    target = {
      id: streamId,
      renderKey: streamId,
      mergedIds: [],
      seq: nextSeqFor(list),
      role: "assistant",
      content: "",
      blocks: [],
      committedBlocks: [],
      timestamp: nowClock(),
      createdAt: Date.now(),
      startedAt: turnStart ?? Date.now(),
      streaming: true,
    };
    absorbLeadingSystemContext(list, target);
    list.push(target);
  } else {
    if (!target.renderKey) target.renderKey = target.id;
    if (!target.committedBlocks)
      target.committedBlocks = cloneBlocks(ensureBlocks(target));
    if (!target.blocks) target.blocks = cloneBlocks(target.committedBlocks);
    if (!target.startedAt) target.startedAt = turnStart ?? Date.now();
    target.streaming = true;
  }
  state.messagesBySession[sessionId] = list;
  const session = state.sessions.find((s) => s.id === sessionId);
  if (session && session.status !== "archived") session.status = "running";
  return target;
}

function appendStreamingBlock(
  state: DesktopSnapshot,
  sessionId: string,
  kind: "text" | "reasoning",
  delta: string,
  batchSeq: number,
): void {
  const target = ensureStreamingAssistant(state, sessionId, batchSeq);
  if (kind === "text") target.content += delta;
  else target.thinking = (target.thinking ?? "") + delta;
  const blocks = target.blocks ?? [],
    last = blocks[blocks.length - 1];
  if (last?.kind === kind) last.text += delta;
  else blocks.push({ kind, text: delta });
  target.blocks = blocks;
  if (kind === "text" && delta.trim().length > 0 && blocks.length > 1) {
    settlePriorNonSubagentTools(target, blocks.length - 1, Date.now());
  }
}

function mergeStreamingViewPayload(
  existing: MetisToolViewPayload | undefined,
  incoming: MetisToolViewPayload | undefined,
): MetisToolViewPayload | undefined {
  if (!incoming) return existing;
  if (!existing || existing.kind !== incoming.kind) return incoming;
  if (incoming.kind === "subagent" && existing.kind === "subagent") {
    return mergeSubagentToolViewPayload(existing, incoming);
  }
  if (incoming.kind === "execute" && existing.kind === "execute") {
    const mergedBrief = incoming.brief ?? existing.brief;
    const incomingHasOutput =
      incoming.stdout !== undefined ||
      incoming.stderr !== undefined ||
      incoming.combined !== undefined;
    const existingHasOutput =
      existing.stdout !== undefined ||
      existing.stderr !== undefined ||
      existing.combined !== undefined;
    if (!incomingHasOutput && existingHasOutput) {
      return {
        ...existing,
        command: incoming.command || existing.command,
        ...(mergedBrief !== undefined ? { brief: mergedBrief } : {}),
        ...(incoming.cwd !== undefined ? { cwd: incoming.cwd } : {}),
        ...(incoming.exitCode !== undefined
          ? { exitCode: incoming.exitCode }
          : {}),
      };
    }
    if (mergedBrief !== undefined && incoming.brief === undefined) {
      return { ...incoming, brief: mergedBrief };
    }
  }
  return incoming;
}

function isGenericStreamingSummary(summary: string, toolName: string): boolean {
  const normSummary = summary.trim().toLowerCase();
  const normTool = toolName.trim().toLowerCase();
  return !normSummary || normSummary === "tool" || normSummary === normTool;
}

function mergeStreamingToolItem(
  existing: ToolCallItem,
  incoming: ToolCallItem,
): ToolCallItem {
  const toolKind =
    incoming.toolKind && incoming.toolKind !== "other"
      ? incoming.toolKind
      : (existing.toolKind ?? incoming.toolKind);
  const delegatedChildSessionId =
    incoming.delegatedChildSessionId ?? existing.delegatedChildSessionId;
  const subagentSessionId =
    delegatedChildSessionId ??
    incoming.subagentSessionId ??
    existing.subagentSessionId;
  const originChildSessionId =
    incoming.originChildSessionId ?? existing.originChildSessionId;
  const summary =
    incoming.summary &&
    (!isGenericStreamingSummary(incoming.summary, incoming.name) ||
      isGenericStreamingSummary(existing.summary, existing.name))
      ? incoming.summary
      : existing.summary || incoming.summary;
  const outputTail = incoming.outputTail ?? existing.outputTail;
  const viewPayload = mergeStreamingViewPayload(
    existing.viewPayload,
    incoming.viewPayload,
  );
  const isStreaming =
    incoming.streaming === true ||
    (incoming.streaming !== false &&
      (existing.streaming === true || Boolean(outputTail)));
  const brief = incoming.brief ?? existing.brief;
  const startedAtMs = earliestValidTimestamp(
    existing.startedAtMs,
    incoming.startedAtMs,
  );
  const merged: ToolCallItem = {
    ...existing,
    ...incoming,
    summary,
    ...(brief !== undefined ? { brief } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    status: "running",
    ...(toolKind ? { toolKind } : {}),
    ...(incoming.inputPreview ?? existing.inputPreview
      ? { inputPreview: incoming.inputPreview ?? existing.inputPreview }
      : {}),
    ...(incoming.outputPreview ?? existing.outputPreview
      ? { outputPreview: incoming.outputPreview ?? existing.outputPreview }
      : {}),
    ...(outputTail !== undefined ? { outputTail } : {}),
    ...(viewPayload ? { viewPayload } : {}),
    ...(incoming.locations ?? existing.locations
      ? { locations: incoming.locations ?? existing.locations }
      : {}),
    ...(incoming.diff ?? existing.diff
      ? { diff: incoming.diff ?? existing.diff }
      : {}),
    ...(incoming.command ?? existing.command
      ? { command: incoming.command ?? existing.command }
      : {}),
    ...(incoming.mcpServer ?? existing.mcpServer
      ? { mcpServer: incoming.mcpServer ?? existing.mcpServer }
      : {}),
    ...(incoming.mcpTool ?? existing.mcpTool
      ? { mcpTool: incoming.mcpTool ?? existing.mcpTool }
      : {}),
    ...(incoming.mcpSemanticKind ?? existing.mcpSemanticKind
      ? {
          mcpSemanticKind:
            incoming.mcpSemanticKind ?? existing.mcpSemanticKind,
        }
      : {}),
    ...(incoming.parentToolCallId ?? existing.parentToolCallId
      ? {
          parentToolCallId:
            incoming.parentToolCallId ?? existing.parentToolCallId,
        }
      : {}),
    ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
    ...(subagentSessionId ? { subagentSessionId } : {}),
    ...(originChildSessionId ? { originChildSessionId } : {}),
    ...(incoming.subagentProgress ?? existing.subagentProgress
      ? {
          subagentProgress:
            incoming.subagentProgress ?? existing.subagentProgress,
        }
      : {}),
    ...(incoming.nestedToolCalls ?? existing.nestedToolCalls
      ? {
          nestedToolCalls: incoming.nestedToolCalls ?? existing.nestedToolCalls,
        }
      : {}),
  };
  if (isStreaming) merged.streaming = true;
  else delete merged.streaming;
  return merged;
}

function mergeDshStepIntoSubagentProgress(
  existingProgress: SubagentProgressSummary | undefined,
  step: SubagentStepPreview,
  eventTs: number,
): SubagentProgressSummary {
  const prevRecent = existingProgress?.recentSteps
    ? existingProgress.recentSteps.map((s) => ({ ...s }))
    : [];
  const existingIdx = prevRecent.findIndex((s) => s.id === step.id);
  let completedSteps = existingProgress?.completedSteps ?? 0;
  let runningSteps = existingProgress?.runningSteps ?? 0;
  let failedSteps = existingProgress?.failedSteps ?? 0;
  let totalSteps = existingProgress?.totalSteps ?? 0;

  let nextStep = step;
  if (existingIdx >= 0) {
    const prev = prevRecent[existingIdx]!;
    if (prev.status !== step.status) {
      if (prev.status === "running") runningSteps = Math.max(0, runningSteps - 1);
      else if (prev.status === "done")
        completedSteps = Math.max(0, completedSteps - 1);
      else if (prev.status === "error")
        failedSteps = Math.max(0, failedSteps - 1);
      if (step.status === "running") runningSteps += 1;
      else if (step.status === "done") completedSteps += 1;
      else if (step.status === "error") failedSteps += 1;
    }
    nextStep = {
      ...prev,
      ...step,
      name: step.name && step.name !== "tool" ? step.name : prev.name,
      toolKind: step.toolKind !== "other" ? step.toolKind : prev.toolKind,
      summary:
        step.summary &&
        (isGenericStreamingSummary(prev.summary, prev.name) ||
          !isGenericStreamingSummary(step.summary, step.name))
          ? step.summary
          : prev.summary || step.summary,
    };
    prevRecent[existingIdx] = nextStep;
  } else {
    totalSteps += 1;
    if (step.status === "running") runningSteps += 1;
    else if (step.status === "done") completedSteps += 1;
    else if (step.status === "error") failedSteps += 1;
    prevRecent.push(nextStep);
  }

  const recentSteps =
    prevRecent.length > MAX_STREAMING_SUBAGENT_STEPS
      ? prevRecent.slice(-MAX_STREAMING_SUBAGENT_STEPS)
      : prevRecent;
  const latestSummary = nextStep.summary || nextStep.name;
  let activeAction: string | undefined;
  if (nextStep.status === "running") {
    activeAction = latestSummary;
  } else {
    for (let i = recentSteps.length - 1; i >= 0; i -= 1) {
      const candidate = recentSteps[i]!;
      if (candidate.status === "running") {
        activeAction = candidate.summary || candidate.name;
        break;
      }
    }
  }
  return {
    ...(activeAction ? { activeAction } : {}),
    completedSteps,
    runningSteps,
    failedSteps,
    totalSteps,
    ...(latestSummary ? { latestSummary } : {}),
    lastUpdatedMs: eventTs,
    recentSteps,
  };
}

function mergeDshNestedToolCall(
  existingNested: readonly ToolCallItem[] | undefined,
  incoming: ToolCallItem,
): readonly ToolCallItem[] {
  const list = existingNested ? existingNested.map((t) => ({ ...t })) : [];
  const idx = list.findIndex((t) => t.id === incoming.id);
  if (idx >= 0) {
    list[idx] = mergeStreamingToolItem(list[idx]!, incoming);
  } else {
    list.push({ ...incoming, status: "running" });
  }
  return list.length > MAX_STREAMING_NESTED_TOOLS
    ? list.slice(-MAX_STREAMING_NESTED_TOOLS)
    : list;
}

function findCurrentTurnToolCall(
  list: readonly MessageItem[],
  predicate: (tool: ToolCallItem) => boolean,
): { readonly msg: MessageItem; readonly tool: ToolCallItem } | null {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg) continue;
    if (msg.role === "user") break;
    if (msg.role !== "assistant" || msg.receipt || msg.systemContext) continue;
    if (msg.blocks) {
      for (let bi = msg.blocks.length - 1; bi >= 0; bi -= 1) {
        const blk = msg.blocks[bi];
        if (blk?.kind !== "tools") continue;
        for (let ti = blk.tools.length - 1; ti >= 0; ti -= 1) {
          const t = blk.tools[ti]!;
          if (predicate(t)) return { msg, tool: t };
        }
      }
    }
    const calls = msg.toolCalls ?? msg.tools;
    if (calls) {
      for (let ti = calls.length - 1; ti >= 0; ti -= 1) {
        const t = calls[ti]!;
        if (predicate(t)) return { msg, tool: t };
      }
    }
  }
  return null;
}

function writeUpdatedToolOnMessage(
  msg: MessageItem,
  updated: ToolCallItem,
  previousId?: string,
): void {
  const matchId = (id: string): boolean =>
    id === updated.id || (previousId !== undefined && id === previousId);

  const calls = [...(msg.toolCalls ?? msg.tools ?? [])];
  const idx = calls.findIndex((t) => matchId(t.id));
  if (idx >= 0) {
    calls[idx] = { ...updated };
    if (previousId && previousId !== updated.id) {
      const dupIdx = calls.findIndex((t, i) => i !== idx && t.id === updated.id);
      if (dupIdx >= 0) calls.splice(dupIdx, 1);
    }
  } else {
    calls.push({ ...updated });
  }
  msg.toolCalls = calls;
  msg.tools = calls.map((t) => ({ ...t }));

  const patchBlockList = (
    blocks: MessageItem["blocks"],
    appendIfMissing: boolean,
  ): MessageItem["blocks"] => {
    if (!blocks) {
      return appendIfMissing
        ? [{ kind: "tools", tools: [{ ...updated }] }]
        : undefined;
    }
    let replaced = false;
    for (let bi = blocks.length - 1; bi >= 0; bi -= 1) {
      const blk = blocks[bi];
      if (!blk || blk.kind !== "tools") continue;
      const ti = blk.tools.findIndex((t) => matchId(t.id));
      if (ti >= 0) {
        blk.tools[ti] = { ...updated };
        replaced = true;
        break;
      }
    }
    if (!replaced && appendIfMissing) {
      const last = blocks[blocks.length - 1];
      if (last?.kind === "tools") {
        last.tools.push({ ...updated });
      } else {
        blocks.push({ kind: "tools", tools: [{ ...updated }] });
      }
    }
    return blocks;
  };

  msg.blocks = patchBlockList(msg.blocks, true);
  if (msg.committedBlocks) {
    msg.committedBlocks = patchBlockList(msg.committedBlocks, false);
  }
}

function appendStreamingToolCall(
  state: DesktopSnapshot,
  sessionId: string,
  tool: ToolCallItem,
  batchSeq: number,
  eventTime?: number,
): void {
  const effectiveStartTs = earliestValidTimestamp(
    tool.startedAtMs,
    eventTime,
    Date.now(),
  );
  const stampedTool: ToolCallItem =
    effectiveStartTs !== undefined && tool.startedAtMs !== effectiveStartTs
      ? { ...tool, startedAtMs: effectiveStartTs }
      : tool;
  recordToolCallStart(state, sessionId, stampedTool.id, undefined, effectiveStartTs);
  const existingList = state.messagesBySession[sessionId] ?? [];
  const effectiveOriginChildId =
    stampedTool.originChildSessionId &&
    stampedTool.originChildSessionId !== sessionId
      ? stampedTool.originChildSessionId
      : undefined;
  const effectiveParentCallId = stampedTool.parentToolCallId;

  const existingTopLevel = findCurrentTurnToolCall(
    existingList,
    (t) => t.id === stampedTool.id,
  );

  // Route DSH live subagent-originated tool calls (`originChildSessionId` /
  // `parentToolCallId`) cleanly into the parent delegation's `subagentProgress`
  // and `nestedToolCalls` instead of leaking flat rows into parent `{ kind: "tools" }`.
  if (!existingTopLevel && (effectiveOriginChildId || effectiveParentCallId)) {
    let matchedBy: "parentToolCallId" | "originChildId" | undefined;
    let parentHit = effectiveParentCallId
      ? findCurrentTurnToolCall(
          existingList,
          (t) => t.id === effectiveParentCallId,
        )
      : null;
    if (parentHit) {
      matchedBy = "parentToolCallId";
    } else if (effectiveOriginChildId) {
      const syntheticId = `${SYNTHETIC_DSH_SUBAGENT_PREFIX}${effectiveOriginChildId}`;
      parentHit = findCurrentTurnToolCall(
        existingList,
        (t) =>
          t.delegatedChildSessionId === effectiveOriginChildId ||
          (t.subagentSessionId === effectiveOriginChildId &&
            !t.originChildSessionId) ||
          t.id === syntheticId,
      );
      if (parentHit) matchedBy = "originChildId";
    }

    if (parentHit || effectiveOriginChildId) {
      const parentMsg =
        parentHit?.msg ?? ensureStreamingAssistant(state, sessionId, batchSeq);
      const parentTool: ToolCallItem = parentHit?.tool ?? {
        id: `${SYNTHETIC_DSH_SUBAGENT_PREFIX}${effectiveOriginChildId!}`,
        name: "subagent",
        toolKind: "subagent",
        delegatedChildSessionId: effectiveOriginChildId!,
        subagentSessionId: effectiveOriginChildId!,
        status: "running",
        durationMs: 0,
        ...(effectiveStartTs !== undefined
          ? { startedAtMs: effectiveStartTs }
          : {}),
        summary: SYNTHETIC_DSH_SUBAGENT_SUMMARY,
      };
      const step: SubagentStepPreview = {
        id: stampedTool.id,
        name: stampedTool.name,
        toolKind: stampedTool.toolKind ?? "other",
        summary: stampedTool.summary || stampedTool.name,
        status: stampedTool.status,
      };
      const nextProgress = mergeDshStepIntoSubagentProgress(
        parentTool.subagentProgress,
        step,
        effectiveStartTs ?? Date.now(),
      );
      const nextNested = mergeDshNestedToolCall(
        parentTool.nestedToolCalls,
        stampedTool,
      );
      const boundChildId =
        parentTool.delegatedChildSessionId ??
        (matchedBy === "parentToolCallId" ? effectiveOriginChildId : undefined);
      const updatedParent: ToolCallItem = {
        ...parentTool,
        ...(boundChildId
          ? {
              delegatedChildSessionId: boundChildId,
              subagentSessionId: boundChildId,
            }
          : {}),
        subagentProgress: nextProgress,
        ...(nextNested ? { nestedToolCalls: nextNested } : {}),
      };
      writeUpdatedToolOnMessage(parentMsg, updatedParent);
      return;
    }
  }

  // Scenario 2a: upgrade synthetic `subagent:<childId>` placeholder in-place when
  // the real delegation tool call arrives for that child session.
  const delegatedId = stampedTool.delegatedChildSessionId;
  if (!existingTopLevel && delegatedId) {
    const syntheticId = `${SYNTHETIC_DSH_SUBAGENT_PREFIX}${delegatedId}`;
    const syntheticHit =
      syntheticId !== stampedTool.id
        ? findCurrentTurnToolCall(existingList, (t) => t.id === syntheticId)
        : null;
    if (syntheticHit) {
      const upgraded = mergeStreamingToolItem(
        {
          ...syntheticHit.tool,
          id: stampedTool.id,
          name: stampedTool.name,
          summary: stampedTool.summary,
        },
        stampedTool,
      );
      writeUpdatedToolOnMessage(syntheticHit.msg, upgraded, syntheticId);
      return;
    }
  }

  const target =
    existingTopLevel?.msg ?? ensureStreamingAssistant(state, sessionId, batchSeq);
  const nextTool = existingTopLevel
    ? mergeStreamingToolItem(existingTopLevel.tool, stampedTool)
    : { ...stampedTool, status: "running" as const };
  writeUpdatedToolOnMessage(target, nextTool);

  // Scenario 2b: real delegation already existed without delegatedChildSessionId,
  // a synthetic `subagent:<childId>` placeholder was created, and now the real
  // delegation bound its childId — merge synthetic progress/nested into real tool.
  if (nextTool.delegatedChildSessionId) {
    mergeSyntheticSubagentCardIntoRealTool(
      state.messagesBySession[sessionId] ?? [],
      nextTool.id,
      nextTool.delegatedChildSessionId,
    );
  }
}

function applyToolOutputDeltaToItem(
  item: ToolCallItem,
  channel: "stdout" | "stderr" | "log",
  chunk: string,
): ToolCallItem {
  const nextTail = appendBoundedUtf8Tail(
    item.outputTail,
    chunk,
    TOOL_OUTPUT_TAIL_MAX_BYTES,
  );
  const prevView =
    item.viewPayload?.kind === "execute" ? item.viewPayload : undefined;
  const command =
    prevView?.command || item.command || item.summary || item.name;
  const nextStdout =
    channel === "stderr"
      ? prevView?.stdout
      : appendBoundedUtf8Tail(
          prevView?.stdout,
          chunk,
          TOOL_OUTPUT_TAIL_MAX_BYTES,
        );
  const nextStderr =
    channel === "stderr"
      ? appendBoundedUtf8Tail(
          prevView?.stderr,
          chunk,
          TOOL_OUTPUT_TAIL_MAX_BYTES,
        )
      : prevView?.stderr;
  const nextCombined = appendBoundedUtf8Tail(
    prevView?.combined ?? item.outputTail,
    chunk,
    TOOL_OUTPUT_TAIL_MAX_BYTES,
  );
  const truncated =
    prevView?.truncated === true ||
    nextTail.truncated ||
    nextCombined.truncated ||
    (typeof nextStdout === "object" && nextStdout !== null && nextStdout.truncated) ||
    (typeof nextStderr === "object" && nextStderr !== null && nextStderr.truncated);

  const stdoutText =
    typeof nextStdout === "object" && nextStdout !== null
      ? nextStdout.text
      : nextStdout;
  const stderrText =
    typeof nextStderr === "object" && nextStderr !== null
      ? nextStderr.text
      : nextStderr;

  const preservedBrief = prevView?.brief ?? item.brief;
  const nextViewPayload: MetisToolViewPayload = {
    kind: "execute",
    command,
    ...(preservedBrief ? { brief: preservedBrief } : {}),
    ...(prevView?.cwd ? { cwd: prevView.cwd } : {}),
    ...(stdoutText !== undefined ? { stdout: stdoutText } : {}),
    ...(stderrText !== undefined ? { stderr: stderrText } : {}),
    combined: nextCombined.text,
    ...(prevView?.exitCode !== undefined
      ? { exitCode: prevView.exitCode }
      : item.exitCode !== undefined
        ? { exitCode: item.exitCode }
        : {}),
    ...(truncated ? { truncated: true } : {}),
  };

  return {
    ...item,
    outputTail: nextTail.text,
    streaming: true,
    viewPayload: nextViewPayload,
  };
}

function appendStreamingToolOutput(
  state: DesktopSnapshot,
  sessionId: string,
  callId: string,
  channel: "stdout" | "stderr" | "log",
  text: string,
): boolean {
  const list = state.messagesBySession[sessionId];
  if (!list || list.length === 0) return false;

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg) continue;
    if (msg.role === "user") break;
    if (msg.role !== "assistant" || msg.receipt || msg.systemContext) continue;

    let updated = false;
    const patchList = (items: ToolCallItem[] | undefined): boolean => {
      if (!items) return false;
      for (let ti = items.length - 1; ti >= 0; ti -= 1) {
        const tc = items[ti]!;
        if (tc.id === callId) {
          items[ti] = applyToolOutputDeltaToItem(tc, channel, text);
          return true;
        }
        if (tc.nestedToolCalls && tc.nestedToolCalls.length > 0) {
          const ni = tc.nestedToolCalls.findIndex((n) => n.id === callId);
          if (ni >= 0) {
            const nextNested = tc.nestedToolCalls.map((n) => ({ ...n }));
            nextNested[ni] = applyToolOutputDeltaToItem(
              nextNested[ni]!,
              channel,
              text,
            );
            items[ti] = { ...tc, nestedToolCalls: nextNested };
            return true;
          }
        }
      }
      return false;
    };

    if (msg.toolCalls && patchList(msg.toolCalls)) {
      updated = true;
      if (msg.tools) msg.tools = msg.toolCalls.map((t) => ({ ...t }));
    } else if (msg.tools && patchList(msg.tools)) {
      updated = true;
    }

    const patchBlocks = (blocks: MessageItem["blocks"]): boolean => {
      if (!blocks) return false;
      let hit = false;
      for (let bi = blocks.length - 1; bi >= 0; bi -= 1) {
        const blk = blocks[bi];
        if (blk?.kind !== "tools") continue;
        if (patchList(blk.tools)) {
          hit = true;
          break;
        }
      }
      return hit;
    };

    if (patchBlocks(msg.blocks)) updated = true;
    if (patchBlocks(msg.committedBlocks)) updated = true;

    if (updated) return true;
  }
  return false;
}

function appendErrorNotice(
  state: DesktopSnapshot,
  sessionId: string,
  errMsg: string,
  batchSeq: number,
): void {
  const list = state.messagesBySession[sessionId] ?? [],
    content = `执行失败：${errMsg}`;
  const last = list[list.length - 1];
  if (last && last.role === "assistant" && last.content === content) return;
  list.push({
    id: `err-${batchSeq}-${list.length}`,
    seq: nextSeqFor(list),
    role: "assistant",
    content,
    timestamp: nowClock(),
    createdAt: Date.now(),
  });
  state.messagesBySession[sessionId] = list;
}

export const markStepEnded = (
  state: DesktopSnapshot,
  sessionId: string,
): void => {
  clearSessionStreamingToolBuffers(state, sessionId);
  for (const m of state.messagesBySession[sessionId] ?? []) m.streaming = false;
};

function finishStreaming(
  state: DesktopSnapshot,
  sessionId: string,
  opts?: SettleRunningToolTreeOptions,
): void {
  markStepEnded(state, sessionId);
  settleRunningToolTree(state.messagesBySession[sessionId] ?? [], opts);
  const session = state.sessions.find((s) => s.id === sessionId);
  if (session && session.status === "running") session.status = "idle";
}

function recordTurnElapsed(
  state: DesktopSnapshot,
  sessionId: string,
  rawEndTime: unknown,
): void {
  const starts = getTurnStarts(state),
    endTime = num(rawEndTime) ?? Date.now(),
    list = state.messagesBySession[sessionId] ?? [];
  let target: MessageItem | undefined;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m && m.role === "assistant" && !m.receipt && !m.systemContext) {
      target = m;
      break;
    }
  }
  const startTime = starts.get(sessionId) ?? target?.startedAt;
  if (target && startTime !== undefined)
    target.elapsedMs = Math.max(0, Math.round(endTime - startTime));
  starts.delete(sessionId);
}

function formatStreamingToolSummary(
  name: string,
  partialFields: Readonly<Record<string, string>>,
  viewPayload: MetisToolViewPayload | undefined,
): string {
  const desc =
    str(partialFields.description) ??
    str(partialFields.toolSummary) ??
    str(partialFields.ToolSummary) ??
    str(partialFields.tool_summary);
  const cmd =
    str(partialFields.command) ??
    str(partialFields.cmd) ??
    str(partialFields.CommandLine) ??
    (viewPayload?.kind === "execute" ? str(viewPayload.command) : undefined);
  const target =
    str(partialFields.file_path) ??
    str(partialFields.path) ??
    str(partialFields.target_file) ??
    str(partialFields.TargetFile) ??
    str(partialFields.pattern) ??
    str(partialFields.query) ??
    str(partialFields.url) ??
    str(partialFields.skill) ??
    (viewPayload?.kind === "edit" ? str(viewPayload.path) : undefined) ??
    (viewPayload?.kind === "read" ? str(viewPayload.path) : undefined) ??
    (viewPayload?.kind === "skill" ? str(viewPayload.name) : undefined);
  if (desc && cmd) return `${desc} · ${cmd.slice(0, 72)}`;
  if (cmd) return cmd.slice(0, 110);
  if (target) return target.slice(0, 110);
  if (desc) return desc.slice(0, 110);
  if (viewPayload?.kind === "mcp") {
    return viewPayload.server
      ? `${viewPayload.server} / ${viewPayload.tool}`
      : viewPayload.tool;
  }
  return name;
}

function extractToolCallFromStream(
  state: DesktopSnapshot,
  sessionId: string,
  payload: unknown,
): ToolCallItem | null {
  if (!isRec(payload)) return null;
  const inner = isRec(payload.frame) ? payload.frame : payload;
  const candidate = isRec(inner.tool)
    ? inner.tool
    : isRec(inner.chunk)
      ? inner.chunk
      : inner;
  const t = str(candidate.type);
  if (
    t !== "tool-call" &&
    t !== "tool_use" &&
    t !== "toolCall" &&
    t !== "tool-call-delta"
  )
    return null;

  const session = state.sessions.find((s) => s.id === sessionId);
  const knownMcpServers = collectDesktopKnownMcpServers(
    state,
    session?.hostId,
    session,
  );

  if (t === "tool-call-delta") {
    const streamState = getStreamingToolState(state, sessionId);
    const rawIndex = num(candidate.index) ?? num(inner.index);
    const rawId =
      str(candidate.id) ?? str(candidate.callId) ?? str(candidate.toolCallId);
    const resolvedId =
      rawId ??
      (rawIndex !== undefined ? streamState.idByIndex.get(rawIndex) : undefined);
    if (!resolvedId) return null;

    const existing = streamState.byId.get(resolvedId);
    const rawName = str(candidate.name) ?? str(candidate.toolName);
    const resolvedName = rawName ?? existing?.name;
    if (!resolvedName) return null;

    if (rawIndex !== undefined) {
      streamState.idByIndex.set(rawIndex, resolvedId);
    }

    let entry = existing;
    if (!entry) {
      if (streamState.byId.size >= MAX_STREAMING_TOOL_ENTRIES) {
        const oldestKey = streamState.byId.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = streamState.byId.get(oldestKey);
          if (
            oldest?.index !== undefined &&
            streamState.idByIndex.get(oldest.index) === oldestKey
          ) {
            streamState.idByIndex.delete(oldest.index);
          }
          streamState.byId.delete(oldestKey);
        }
      }
      entry = {
        id: resolvedId,
        name: resolvedName,
        ...(rawIndex !== undefined ? { index: rawIndex } : {}),
        argsBuf: "",
      };
      streamState.byId.set(resolvedId, entry);
    } else {
      entry.name = resolvedName;
      if (rawIndex !== undefined) entry.index = rawIndex;
    }

    const meta = isRec(candidate.meta)
      ? candidate.meta
      : isRec(candidate._meta)
        ? candidate._meta
        : entry.meta;
    if (meta) entry.meta = meta;

    const rawToolKind = str(candidate.toolKind) ?? str(candidate.kind);
    if (rawToolKind) entry.toolKind = rawToolKind;

    const rawOriginChildId =
      str(candidate.originChildSessionId) ??
      str(meta?.originChildSessionId) ??
      entry.originChildSessionId;
    if (rawOriginChildId) entry.originChildSessionId = rawOriginChildId;

    const rawDelegatedChildId = rawOriginChildId
      ? undefined
      : (str(candidate.delegatedChildSessionId) ??
        str(meta?.delegatedChildSessionId) ??
        str(meta?.childSessionId) ??
        str(candidate.childSessionId) ??
        entry.delegatedChildSessionId);
    if (rawDelegatedChildId) entry.delegatedChildSessionId = rawDelegatedChildId;

    const parentToolCallId =
      str(candidate.parentToolCallId) ?? entry.parentToolCallId;
    if (parentToolCallId) entry.parentToolCallId = parentToolCallId;

    const mcpServer = str(candidate.mcpServer) ?? entry.mcpServer;
    if (mcpServer) entry.mcpServer = mcpServer;
    const mcpTool = str(candidate.mcpTool) ?? entry.mcpTool;
    if (mcpTool) entry.mcpTool = mcpTool;
    const mcpSemanticKind =
      str(candidate.mcpSemanticKind) ?? entry.mcpSemanticKind;
    if (mcpSemanticKind) entry.mcpSemanticKind = mcpSemanticKind;

    const isSubagent = rawOriginChildId
      ? false
      : candidate.isSubagent === true ||
        meta?.isSubagent === true ||
        Boolean(rawDelegatedChildId) ||
        entry.isSubagent === true;
    entry.isSubagent = isSubagent;

    // Accumulate raw arguments delta incrementally (capped safely at 128 KB).
    const rawDelta =
      typeof candidate.argumentsDelta === "string"
        ? candidate.argumentsDelta
        : typeof candidate.inputDelta === "string"
          ? candidate.inputDelta
          : typeof candidate.partialJson === "string"
            ? candidate.partialJson
            : undefined;
    let structuredInputObj: Rec | undefined;

    if (rawDelta !== undefined) {
      if (rawDelta.length > 0 && !entry.truncated) {
        const remaining = MAX_STREAMING_TOOL_ARGS_CHARS - entry.argsBuf.length;
        if (remaining > 0) {
          if (rawDelta.length <= remaining) {
            entry.argsBuf += rawDelta;
          } else {
            entry.argsBuf += rawDelta.slice(0, remaining);
            entry.truncated = true;
          }
        } else {
          entry.truncated = true;
        }
      }
    } else {
      const rawIn =
        candidate.input !== undefined ? candidate.input : candidate.arguments;
      if (typeof rawIn === "string" && rawIn.length > 0) {
        if (!entry.truncated) {
          if (entry.argsBuf.length > 0 && rawIn.startsWith(entry.argsBuf)) {
            entry.argsBuf = rawIn.slice(0, MAX_STREAMING_TOOL_ARGS_CHARS);
            if (rawIn.length > MAX_STREAMING_TOOL_ARGS_CHARS) {
              entry.truncated = true;
            }
          } else {
            const remaining =
              MAX_STREAMING_TOOL_ARGS_CHARS - entry.argsBuf.length;
            if (remaining > 0) {
              if (rawIn.length <= remaining) {
                entry.argsBuf += rawIn;
              } else {
                entry.argsBuf += rawIn.slice(0, remaining);
                entry.truncated = true;
              }
            } else {
              entry.truncated = true;
            }
          }
        }
      } else if (isRec(rawIn)) {
        structuredInputObj = rawIn;
        if (entry.argsBuf.length === 0) {
          try {
            const serialized = JSON.stringify(rawIn);
            entry.argsBuf = serialized.slice(0, MAX_STREAMING_TOOL_ARGS_CHARS);
            if (serialized.length > MAX_STREAMING_TOOL_ARGS_CHARS) {
              entry.truncated = true;
            }
          } catch {
            /* ignore */
          }
        }
      }
    }

    const effectiveRawIn =
      structuredInputObj ?? (entry.argsBuf.length > 0 ? entry.argsBuf : undefined);
    const partialFields =
      entry.argsBuf.length > 0 ? extractPartialJsonStrings(entry.argsBuf) : {};

    const explicitBrief = str(candidate.brief) ?? str(meta?.brief);
    const enriched = enrichToolCallFields({
      name: resolvedName,
      toolKind: entry.toolKind,
      status: "running",
      ...(explicitBrief ? { brief: explicitBrief } : {}),
      isSubagent,
      ...(rawDelegatedChildId
        ? { delegatedChildSessionId: rawDelegatedChildId }
        : {}),
      ...(rawOriginChildId ? { originChildSessionId: rawOriginChildId } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      rawInput: effectiveRawIn,
      ...(entry.argsBuf.length > 0
        ? { inputPreview: entry.argsBuf.slice(0, 4000) }
        : {}),
      locations: candidate.locations,
      diff: candidate.diff,
      viewPayload: candidate.viewPayload ?? meta?.viewPayload,
      command: candidate.command,
      ...(mcpServer ? { mcpServer } : {}),
      ...(mcpTool ? { mcpTool } : {}),
      ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
      knownMcpServers,
      ...(meta ? { meta } : {}),
    });

    const rawStreamingViewPayload =
      (entry.argsBuf.length > 0
        ? buildStreamingToolViewPayload(
            resolvedName,
            entry.argsBuf,
            enriched.toolKind,
            {
              ...(enriched.mcpServer ? { mcpServer: enriched.mcpServer } : {}),
              ...(enriched.mcpTool ? { mcpTool: enriched.mcpTool } : {}),
              ...(enriched.mcpSemanticKind
                ? { mcpSemanticKind: enriched.mcpSemanticKind }
                : {}),
              knownMcpServers,
            },
          )
        : undefined) ?? enriched.viewPayload;

    const streamingCommand =
      enriched.command ??
      (rawStreamingViewPayload?.kind === "execute"
        ? rawStreamingViewPayload.command
        : undefined);

    const streamingBrief =
      enriched.brief ??
      (rawStreamingViewPayload?.kind === "execute"
        ? rawStreamingViewPayload.brief
        : undefined) ??
      extractToolBrief({
        explicitBrief,
        structuredInput: partialFields,
        command: streamingCommand,
        name: resolvedName,
      });

    const streamingViewPayload: MetisToolViewPayload | undefined =
      rawStreamingViewPayload?.kind === "execute" &&
      !rawStreamingViewPayload.brief &&
      streamingBrief
        ? { ...rawStreamingViewPayload, brief: streamingBrief }
        : rawStreamingViewPayload;

    const streamingDiff =
      enriched.diff ??
      (streamingViewPayload?.kind === "edit"
        ? {
            ...(streamingViewPayload.path
              ? { path: streamingViewPayload.path }
              : {}),
            ...(streamingViewPayload.unified !== undefined
              ? { unified: streamingViewPayload.unified }
              : {}),
            ...(streamingViewPayload.before !== undefined
              ? { before: streamingViewPayload.before }
              : {}),
            ...(streamingViewPayload.after !== undefined
              ? { after: streamingViewPayload.after }
              : {}),
            ...(streamingViewPayload.added !== undefined
              ? { added: streamingViewPayload.added }
              : {}),
            ...(streamingViewPayload.removed !== undefined
              ? { removed: streamingViewPayload.removed }
              : {}),
          }
        : undefined);

    const streamingPath =
      streamingViewPayload?.kind === "edit" ||
      streamingViewPayload?.kind === "read" ||
      streamingViewPayload?.kind === "skill"
        ? streamingViewPayload.path
        : undefined;
    const streamingLocations =
      enriched.locations ??
      (streamingPath ? [{ path: streamingPath }] : undefined);

    const summary = formatStreamingToolSummary(
      resolvedName,
      partialFields,
      streamingViewPayload,
    );

    const explicitStartedAtMs = earliestValidTimestamp(
      num(candidate.startedAtMs),
      num(candidate.startedAt),
      num(meta?.startedAtMs),
    );

    return {
      id: resolvedId,
      name: resolvedName,
      summary,
      ...(streamingBrief ? { brief: streamingBrief } : {}),
      ...(explicitStartedAtMs !== undefined
        ? { startedAtMs: explicitStartedAtMs }
        : {}),
      status: "running",
      streaming: true,
      durationMs: 0,
      ...(entry.argsBuf.length > 0
        ? { inputPreview: entry.argsBuf.slice(0, 4000) }
        : {}),
      toolKind: enriched.toolKind,
      ...(streamingLocations ? { locations: streamingLocations } : {}),
      ...(streamingDiff ? { diff: streamingDiff } : {}),
      ...(streamingViewPayload ? { viewPayload: streamingViewPayload } : {}),
      ...(streamingCommand ? { command: streamingCommand } : {}),
      ...(enriched.mcpServer ? { mcpServer: enriched.mcpServer } : {}),
      ...(enriched.mcpTool ? { mcpTool: enriched.mcpTool } : {}),
      ...(enriched.mcpSemanticKind
        ? { mcpSemanticKind: enriched.mcpSemanticKind }
        : {}),
      ...(enriched.parentToolCallId
        ? { parentToolCallId: enriched.parentToolCallId }
        : {}),
      ...(enriched.delegatedChildSessionId
        ? {
            delegatedChildSessionId: enriched.delegatedChildSessionId,
            subagentSessionId: enriched.delegatedChildSessionId,
          }
        : {}),
      ...(enriched.originChildSessionId
        ? { originChildSessionId: enriched.originChildSessionId }
        : {}),
    };
  }

  const fullTool =
    extractContentText([candidate], { knownMcpServers }).tools[0] ?? null;
  if (fullTool) {
    clearStreamingToolCallBuffer(state, sessionId, fullTool.id);
  }
  return fullTool;
}

function isAssistantTurn(msg: MessageItem): boolean {
  return msg.role === "assistant" && !msg.receipt && !msg.systemContext;
}

function collectWireIds(msg: MessageItem): string[] {
  const ids: string[] = [];
  if (msg.id && !msg.id.startsWith("stream-")) ids.push(msg.id);
  if (msg.mergedIds) {
    for (const id of msg.mergedIds) {
      if (id && !id.startsWith("stream-")) ids.push(id);
    }
  }
  return ids;
}

function computeUserTurnOrdinals(list: readonly MessageItem[]): number[] {
  const ordinals: number[] = [];
  let userCount = 0;
  for (const m of list) {
    if (m.role === "user" && !m.receipt && !m.systemContext) userCount += 1;
    ordinals.push(userCount);
  }
  return ordinals;
}

function preserveSnapshotRenderKeys(
  prevMsgs: readonly MessageItem[] | undefined,
  nextMsgs: MessageItem[],
): void {
  if (!prevMsgs || prevMsgs.length === 0 || nextMsgs.length === 0) return;
  const usedPrev = new Set<number>();
  const matchedNext = new Set<number>();

  for (let ni = 0; ni < nextMsgs.length; ni += 1) {
    const next = nextMsgs[ni]!;
    const nextIds = new Set(collectWireIds(next));
    if (nextIds.size === 0) continue;
    const pi = prevMsgs.findIndex((prev, idx) => {
      if (usedPrev.has(idx)) return false;
      if (
        prev.role !== next.role ||
        Boolean(prev.receipt) !== Boolean(next.receipt) ||
        Boolean(prev.systemContext) !== Boolean(next.systemContext)
      )
        return false;
      return collectWireIds(prev).some((id) => nextIds.has(id));
    });
    if (pi >= 0) {
      const prev = prevMsgs[pi]!;
      next.renderKey = prev.renderKey ?? prev.id;
      if (prev.startedAt !== undefined && next.startedAt === undefined)
        next.startedAt = prev.startedAt;
      usedPrev.add(pi);
      matchedNext.add(ni);
    }
  }

  const prevOrdinals = computeUserTurnOrdinals(prevMsgs);
  const nextOrdinals = computeUserTurnOrdinals(nextMsgs);
  for (let ni = 0; ni < nextMsgs.length; ni += 1) {
    if (matchedNext.has(ni)) continue;
    const next = nextMsgs[ni]!;
    if (!isAssistantTurn(next)) continue;
    const ord = nextOrdinals[ni];
    let pi = prevMsgs.findIndex(
      (prev, idx) =>
        !usedPrev.has(idx) &&
        isAssistantTurn(prev) &&
        prevOrdinals[idx] === ord,
    );
    if (pi < 0 && next.seq > 0) {
      pi = prevMsgs.findIndex(
        (prev, idx) =>
          !usedPrev.has(idx) && isAssistantTurn(prev) && prev.seq === next.seq,
      );
    }
    if (pi >= 0) {
      const prev = prevMsgs[pi]!;
      next.renderKey = prev.renderKey ?? prev.id;
      if (prev.startedAt !== undefined && next.startedAt === undefined)
        next.startedAt = prev.startedAt;
      usedPrev.add(pi);
      matchedNext.add(ni);
    }
  }
}

/**
 * Merge an incoming authoritative session snapshot with existing in-memory
 * messages without truncating earlier history when the snapshot only covers a
 * trailing window (higher starting `seq`), and without dropping trailing
 * unconfirmed optimistic user messages.
 */
export function mergeSnapshotMessages(
  prevMsgs: readonly MessageItem[] | undefined,
  nextMsgs: MessageItem[],
): MessageItem[] {
  if (!prevMsgs || prevMsgs.length === 0) return nextMsgs;
  if (nextMsgs.length === 0) return [...prevMsgs];

  let firstNextSeq = Number.POSITIVE_INFINITY;
  const nextIds = new Set<string>();
  const prevIds = new Set(prevMsgs.map((m) => m.id));
  let lastKnownNextIndex = -1;
  for (let i = 0; i < nextMsgs.length; i += 1) {
    const m = nextMsgs[i]!;
    nextIds.add(m.id);
    if (prevIds.has(m.id)) lastKnownNextIndex = i;
    if (m.seq > 0 && m.seq < firstNextSeq) {
      firstNextSeq = m.seq;
    }
  }

  const earlierPrefix: MessageItem[] = [];
  if (Number.isFinite(firstNextSeq)) {
    for (const prev of prevMsgs) {
      if (isOptimisticUserMessage(prev) || isOptimisticCommandReceipt(prev)) {
        continue;
      }
      if (prev.seq > 0 && prev.seq < firstNextSeq && !nextIds.has(prev.id)) {
        earlierPrefix.push(prev);
      }
    }
  }

  const optimisticTrailing: MessageItem[] = [];
  for (let i = prevMsgs.length - 1; i >= 0; i -= 1) {
    const prev = prevMsgs[i]!;
    if (!isOptimisticUserMessage(prev) && !isOptimisticCommandReceipt(prev)) {
      break;
    }
    optimisticTrailing.unshift(prev);
  }

  const trailingOptimistic: MessageItem[] = [];
  const usedCandidateIndices = new Set<number>();
  const minCandidateIndex = lastKnownNextIndex + 1;
  for (const opt of optimisticTrailing) {
    if (isOptimisticCommandReceipt(opt)) {
      let matchedIndex = -1;
      for (let i = nextMsgs.length - 1; i >= minCandidateIndex; i -= 1) {
        const candidate = nextMsgs[i];
        if (
          !candidate ||
          candidate.receipt?.kind !== "command" ||
          prevIds.has(candidate.id) ||
          usedCandidateIndices.has(i)
        ) {
          continue;
        }
        if (commandReceiptsMatch(opt, candidate)) {
          matchedIndex = i;
          break;
        }
      }
      if (matchedIndex >= 0) {
        usedCandidateIndices.add(matchedIndex);
        const candidate = nextMsgs[matchedIndex]!;
        if (!candidate.renderKey) {
          candidate.renderKey = opt.renderKey ?? opt.id;
        }
      } else {
        trailingOptimistic.push(opt);
      }
      continue;
    }
    let matchedIndex = -1;
    for (let i = nextMsgs.length - 1; i >= minCandidateIndex; i -= 1) {
      const candidate = nextMsgs[i];
      if (
        !candidate ||
        candidate.role !== "user" ||
        prevIds.has(candidate.id) ||
        usedCandidateIndices.has(i)
      ) {
        continue;
      }
      if (optimisticMatchesAuthoritative(opt, candidate)) {
        matchedIndex = i;
        break;
      }
    }
    if (matchedIndex >= 0) {
      usedCandidateIndices.add(matchedIndex);
      const candidate = nextMsgs[matchedIndex]!;
      if (!candidate.renderKey) {
        candidate.renderKey = opt.renderKey ?? opt.id;
      }
      if (opt.attachments && !candidate.attachments) {
        candidate.attachments = [...opt.attachments];
      }
      const mergedMedia = mergeOptimisticMediaAttachments(
        opt.mediaAttachments,
        candidate.mediaAttachments,
      );
      if (mergedMedia && mergedMedia.length > 0) {
        candidate.mediaAttachments = mergedMedia;
      }
      const mergedParts = mergeOptimisticContentParts(
        opt.contentParts,
        candidate.contentParts,
      );
      if (mergedParts && mergedParts.length > 0) {
        candidate.contentParts = mergedParts;
      }
    } else {
      trailingOptimistic.push(opt);
    }
  }

  if (earlierPrefix.length === 0 && trailingOptimistic.length === 0) {
    return nextMsgs;
  }
  return [...earlierPrefix, ...nextMsgs, ...trailingOptimistic];
}

function isCancelledTurnEndPayload(payload: Rec | null | undefined): boolean {
  if (!payload) return false;
  const sources: Rec[] = [payload];
  if (isRec(payload.data)) sources.push(payload.data);
  for (const src of sources) {
    if (src.aborted === true || src.cancelled === true || src.canceled === true) {
      return true;
    }
    for (const key of ["reason", "stopReason", "status", "outcome"] as const) {
      const val = str(src[key])?.toLowerCase();
      if (val === "aborted" || val === "cancelled" || val === "canceled") {
        return true;
      }
    }
  }
  return false;
}

function markTurnCompletedUnread(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  nowMs: number,
): void {
  if (!session || session.archived) return;
  if (session.id !== state.activeSessionId) {
    session.unread = true;
  }
  (session as { updatedAtMs?: number }).updatedAtMs = nowMs;
  session.updatedLabel = formatRelativeTime(nowMs, nowMs);
}

function mergeParentTurnChanges(
  prev: readonly TurnChangeAnnouncement[] | undefined,
  incoming: readonly TurnChangeAnnouncement[],
): TurnChangeAnnouncement[] {
  const prevByTurn = new Map<number, TurnChangeAnnouncement>();
  if (prev) {
    for (const entry of prev) {
      prevByTurn.set(entry.turn, entry);
    }
  }
  const incomingTurns = new Set<number>();
  const out: TurnChangeAnnouncement[] = [];
  for (const item of incoming) {
    incomingTurns.add(item.turn);
    const existing = prevByTurn.get(item.turn);
    if (existing) {
      const hasSubs = Boolean(
        existing.subagentTurns && existing.subagentTurns.length > 0,
      );
      const rev =
        hasSubs || existing.revision !== undefined
          ? existing.seq !== item.seq
            ? (existing.revision ?? 0) + 1
            : existing.revision
          : undefined;
      out.push({
        seq: item.seq,
        turn: item.turn,
        ...(hasSubs
          ? { subagentTurns: existing.subagentTurns!.map((r) => ({ ...r })) }
          : {}),
        ...(rev !== undefined ? { revision: rev } : {}),
      });
    } else {
      out.push({ seq: item.seq, turn: item.turn });
    }
  }
  if (prev) {
    for (const entry of prev) {
      if (
        entry.seq < 0 &&
        entry.subagentTurns &&
        entry.subagentTurns.length > 0 &&
        !incomingTurns.has(entry.turn)
      ) {
        out.push({
          ...entry,
          subagentTurns: entry.subagentTurns.map((r) => ({ ...r })),
        });
      }
    }
  }
  out.sort((a, b) => a.turn - b.turn);
  return out;
}

function upsertParentOwnTurnChange(
  state: DesktopSnapshot,
  session: SessionItem,
  evSeq: number,
  turn: number,
): void {
  const list: TurnChangeAnnouncement[] = session.turnChanges
    ? session.turnChanges.map((entry) => ({
        ...entry,
        ...(entry.subagentTurns
          ? { subagentTurns: entry.subagentTurns.map((r) => ({ ...r })) }
          : {}),
      }))
    : [];
  const pendingSet = getParentTurnPending(state);
  const syntheticActive = getSyntheticTurnActive(state);
  let target = list.find((entry) => entry.turn === turn);
  if (!target && syntheticActive.has(session.id) && list.length > 0) {
    list.sort((a, b) => a.turn - b.turn);
    const tail = list[list.length - 1];
    if (tail && tail.seq < 0) {
      target = tail;
    }
  }
  if (target) {
    target.seq = evSeq;
    target.turn = turn;
    if (
      (target.subagentTurns && target.subagentTurns.length > 0) ||
      target.revision !== undefined
    ) {
      target.revision = (target.revision ?? 0) + 1;
    }
  } else {
    list.push({ seq: evSeq, turn });
  }
  list.sort((a, b) => a.turn - b.turn);
  session.turnChanges = list;
  pendingSet.delete(session.id);
  syntheticActive.delete(session.id);
}

function rollupSubagentTurnChange(
  state: DesktopSnapshot,
  child: SessionItem,
  childSeq: number,
  hooks?: StreamGuardHooks,
): boolean {
  if (child.origin !== "subagent" || !child.parentSessionId) return false;
  const childLabel = child.subagentLabel || child.title || undefined;
  const childCwd = child.cwd?.trim() || undefined;
  const ref: TurnSubagentChangeRef = {
    sessionId: child.id,
    seq: childSeq,
    ...(childLabel ? { label: childLabel } : {}),
    ...(childCwd ? { cwd: childCwd } : {}),
  };
  let anyChanged = false;
  const visited = new Set<string>([child.id]);
  let curParentId: string | undefined = child.parentSessionId.trim();
  while (curParentId && !visited.has(curParentId)) {
    visited.add(curParentId);
    const parent = state.sessions.find((s) => s.id === curParentId);
    if (!parent) break;
    const list: TurnChangeAnnouncement[] = parent.turnChanges
      ? parent.turnChanges.map((entry) => ({
          ...entry,
          ...(entry.subagentTurns
            ? { subagentTurns: entry.subagentTurns.map((r) => ({ ...r })) }
            : {}),
        }))
      : [];

    let matchedEntry: TurnChangeAnnouncement | undefined;
    let matchedIdx = -1;
    for (const entry of list) {
      if (!entry.subagentTurns) continue;
      const idx = entry.subagentTurns.findIndex(
        (r) => r.sessionId === child.id && r.seq === childSeq,
      );
      if (idx >= 0) {
        matchedEntry = entry;
        matchedIdx = idx;
        break;
      }
    }

    let parentUpdated = false;
    if (matchedEntry && matchedIdx >= 0 && matchedEntry.subagentTurns) {
      const prevRef = matchedEntry.subagentTurns[matchedIdx]!;
      if (prevRef.label !== ref.label || prevRef.cwd !== ref.cwd) {
        matchedEntry.subagentTurns[matchedIdx] = ref;
        matchedEntry.revision = (matchedEntry.revision ?? 0) + 1;
        parentUpdated = true;
      }
    } else {
      const pendingSet = getParentTurnPending(state);
      const syntheticActive = getSyntheticTurnActive(state);
      const needsNewTurnEntry = list.length === 0 || pendingSet.has(parent.id);
      if (needsNewTurnEntry) {
        const maxTurn = list.reduce((m, e) => Math.max(m, e.turn), 0);
        const nextTurn = maxTurn + 1;
        const targetEntry: TurnChangeAnnouncement = {
          seq: -nextTurn,
          turn: nextTurn,
          subagentTurns: [ref],
          revision: 1,
        };
        list.push(targetEntry);
        pendingSet.delete(parent.id);
        syntheticActive.add(parent.id);
        stampTurnChangesOnAssistant(
          state.messagesBySession[parent.id] ?? [],
          targetEntry.seq,
          targetEntry.turn,
        );
        hooks?.onMessagesMutated?.(parent.id);
      } else {
        list.sort((a, b) => a.turn - b.turn);
        const targetEntry = list[list.length - 1]!;
        targetEntry.subagentTurns = targetEntry.subagentTurns
          ? [...targetEntry.subagentTurns, ref]
          : [ref];
        targetEntry.revision = (targetEntry.revision ?? 0) + 1;
      }
      parentUpdated = true;
    }

    if (parentUpdated) {
      list.sort((a, b) => a.turn - b.turn);
      parent.turnChanges = list;
      anyChanged = true;
      bumpDiffRevision(state, child.hostId || parent.hostId, childCwd);
      bumpDiffRevision(state, parent.hostId || child.hostId, parent.cwd);
    }

    if (parent.origin !== "subagent") break;
    curParentId = parent.parentSessionId?.trim();
  }
  return anyChanged;
}

function applySessionSnapshot(
  state: DesktopSnapshot,
  sessionId: string,
  rawPayload: Rec,
  hooks?: StreamGuardHooks,
  nodeId?: string,
): void {
  const payload = isRec(rawPayload.snapshot) ? rawPayload.snapshot : rawPayload;
  const session = state.sessions.find((s) => s.id === sessionId);
  const resolvedNodeId = nodeId ?? session?.hostId;
  const aborting = isSessionAborting(hooks, sessionId);
  const rawHistory =
    payload.records ?? payload.messages ?? payload.events ?? payload;
  const incomingAsOfSeq =
    num(payload.asOfSeq) ??
    num(payload.lastSeq) ??
    num(rawPayload.asOfSeq) ??
    num(rawPayload.lastSeq);
  const snapshotRunning =
    typeof payload.running === "boolean"
      ? payload.running && !aborting
      : Boolean(session?.status === "running" && !aborting);
  const knownMcpServers = collectDesktopKnownMcpServers(
    state,
    resolvedNodeId,
    session,
  );
  const msgs = normalizeChatHistory(rawHistory, session?.telemetry, {
    isRunning: snapshotRunning,
    knownMcpServers,
  });
  if (snapshotRunning) {
    const openTurnStart =
      extractOpenTurnStart(rawHistory) ??
      (() => {
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          const m = msgs[i];
          if (!m || m.receipt) continue;
          if (m.role === "user" || m.systemContext) break;
          if (m.role === "assistant" && m.elapsedMs === undefined) {
            return m.startedAt;
          }
        }
        return undefined;
      })();
    if (openTurnStart !== undefined) {
      getTurnStarts(state).set(sessionId, openTurnStart);
    }
    for (const m of msgs) {
      if (m.role !== "assistant") continue;
      for (const tc of m.toolCalls ?? m.tools ?? []) {
        if (tc.status === "running") {
          recordToolCallStart(state, sessionId, tc.id, m.createdAt);
        }
      }
    }
  } else {
    getTurnStarts(state).delete(sessionId);
    clearSessionStreamingToolBuffers(state, sessionId);
  }
  const cacheInvalidated =
    hooks?.onBeforeSessionSnapshotApply?.(
      sessionId,
      resolvedNodeId,
      msgs,
      incomingAsOfSeq,
    ) === true;
  if (cacheInvalidated) {
    state.messagesBySession[sessionId] = msgs;
    hooks?.onMessagesMutated?.(sessionId);
  } else if (msgs.length > 0 || !state.messagesBySession[sessionId]) {
    const merged = mergeSnapshotMessages(state.messagesBySession[sessionId], msgs);
    preserveSnapshotRenderKeys(state.messagesBySession[sessionId], merged);
    state.messagesBySession[sessionId] = merged;
    hooks?.onMessagesMutated?.(sessionId);
  }
  if (session) {
    const maxMsgSeq = (state.messagesBySession[sessionId] ?? []).reduce(
      (max, m) => (m.seq > max && !m.streaming ? m.seq : max),
      0,
    );
    const nextAsOfSeq =
      incomingAsOfSeq ?? (maxMsgSeq > 0 ? maxMsgSeq : undefined);
    if (nextAsOfSeq !== undefined) {
      (session as { asOfSeq?: number }).asOfSeq = nextAsOfSeq;
    }
    const rawList = Array.isArray(rawHistory)
      ? rawHistory
      : isRec(rawHistory)
        ? Array.isArray(rawHistory.records)
          ? rawHistory.records
          : Array.isArray(rawHistory.events)
            ? rawHistory.events
            : Array.isArray(rawHistory.messages)
              ? rawHistory.messages
              : []
        : [];
    const changes = extractTurnChanges(rawList);
    if (changes.length > 0) {
      session.turnChanges = mergeParentTurnChanges(
        session.turnChanges,
        changes,
      );
      if (session.origin === "subagent" && session.parentSessionId) {
        for (const ch of changes) {
          rollupSubagentTurnChange(state, session, ch.seq);
        }
      }
    }
    const projValues =
      isRec(payload.projections) && isRec(payload.projections.values)
        ? payload.projections.values
        : null;
    const title =
      str(projValues?.title) ??
      str(projValues?.sessionTitle) ??
      str(payload.title) ??
      extractLatestSessionTitle(rawList);
    if (title) session.title = title;
    const permissionPreset = extractPermissionPresetFromProjections(payload);
    if (permissionPreset) session.permissionPreset = permissionPreset;
    if (typeof payload.running === "boolean" && !session.archived) {
      if (payload.running) {
        if (!aborting) session.status = "running";
      } else {
        hooks?.abortingSessions?.delete(sessionId);
        hooks?.optimisticRunningUntil?.delete(sessionId);
        session.status = "idle";
      }
    }
    if (isRec(payload.projections) && isRec(payload.projections.values)) {
      applyProjectionsToTelemetry(
        session.telemetry,
        payload.projections.values,
      );
      applySubagentProjectionsToSession(session, payload.projections.values);
    }
    const imageLimits = extractImageLimitsFromProjections(payload);
    if (imageLimits) session.imageLimits = imageLimits;
    const modelSel = extractDshModelSelection(projValues, payload, {
      preferLastUsed:
        session.origin === "subagent" && session.subagentMode !== "continuable",
    });
    if (modelSel.provider) session.provider = modelSel.provider;
    if (modelSel.model) session.model = modelSel.model;
    if (modelSel.effort) session.effort = modelSel.effort;
  }
  clearSessionErrorsOnState(state, sessionId);
  if (!state.historyStatusBySession) state.historyStatusBySession = {};
  state.historyStatusBySession[sessionId] = "ready";
  hooks?.onSessionSnapshot?.(sessionId);
  hooks?.onSessionSettled?.(sessionId, resolvedNodeId, "snapshot", incomingAsOfSeq);
  if (snapshotRunning) {
    hooks?.onSessionRunning?.(sessionId, resolvedNodeId);
  }
  const queued = extractQueuedMessagesFromProjections(
    payload.projections ?? payload,
  );
  if (queued !== null && (!aborting || queued.length === 0)) {
    syncQueuedMessages(state, sessionId, queued);
  }
  const hostName = session?.hostName ?? "";
  if (!state.pendingApprovalsBySession) state.pendingApprovalsBySession = {};
  if (!state.pendingQuestionsBySession) state.pendingQuestionsBySession = {};
  if ("pendingApproval" in payload) {
    if (payload.pendingApproval && !aborting) {
      const ap = normalizeApprovalPayload(
        hostName,
        sessionId,
        payload.pendingApproval,
      );
      if (ap) {
        ap.receivedAtMs = Date.now();
        state.pendingApprovalsBySession[ap.sessionId] = ap;
      }
    } else if (!payload.pendingApproval) {
      delete state.pendingApprovalsBySession[sessionId];
    }
  } else if (payload.running === false) {
    delete state.pendingApprovalsBySession[sessionId];
  }
  if ("pendingQuestion" in payload) {
    if (payload.pendingQuestion && !aborting) {
      const q = normalizeQuestionPayload(sessionId, payload.pendingQuestion);
      if (q) {
        q.receivedAtMs = Date.now();
        state.pendingQuestionsBySession[q.sessionId] = q;
      }
    } else if (!payload.pendingQuestion) {
      delete state.pendingQuestionsBySession[sessionId];
    }
  } else {
    const projectedQ = extractActiveQuestionFromProjections(sessionId, payload);
    if (projectedQ.present) {
      if (projectedQ.question && !aborting && !session?.archived) {
        const existing = state.pendingQuestionsBySession[projectedQ.question.sessionId];
        const existingComparable = existing
          ? { ...existing, receivedAtMs: undefined }
          : null;
        if (JSON.stringify(existingComparable) !== JSON.stringify(projectedQ.question)) {
          projectedQ.question.receivedAtMs =
            existing?.id === projectedQ.question.id && existing.receivedAtMs !== undefined
              ? existing.receivedAtMs
              : Date.now();
          state.pendingQuestionsBySession[projectedQ.question.sessionId] = projectedQ.question;
        }
      } else if (!projectedQ.question) {
        const existing = state.pendingQuestionsBySession[sessionId];
        if (existing && existing.source !== "acp") {
          delete state.pendingQuestionsBySession[sessionId];
        }
      }
    }
  }
  if (session && !session.archived && !aborting) {
    if (state.pendingApprovalsBySession[sessionId]) session.status = "approval";
    else if (state.pendingQuestionsBySession[sessionId])
      session.status = "question";
  }
}

function upsertWireMessage(
  state: DesktopSnapshot,
  sessionId: string,
  msg: MessageItem,
): void {
  const list = state.messagesBySession[sessionId] ?? [];
  const existingIdx = list.findIndex(
    (m) => m.id === msg.id || Boolean(m.mergedIds?.includes(msg.id)),
  );
  if (existingIdx >= 0) {
    const existing = list[existingIdx]!;
    if (isAssistantTurn(existing)) return;
    list[existingIdx] = {
      ...msg,
      renderKey: existing.renderKey ?? existing.id,
    };
  } else {
    const last = list[list.length - 1];
    if (
      msg.role === "user" &&
      last?.role === "user" &&
      last.id.startsWith("u-") &&
      optimisticMatchesAuthoritative(last, msg)
    ) {
      const mergedMedia = mergeOptimisticMediaAttachments(
        last.mediaAttachments,
        msg.mediaAttachments,
      );
      const mergedParts = mergeOptimisticContentParts(
        last.contentParts,
        msg.contentParts,
      );
      list[list.length - 1] = {
        ...msg,
        renderKey: last.renderKey ?? last.id,
        ...(last.attachments && !msg.attachments
          ? { attachments: [...last.attachments] }
          : {}),
        ...(mergedMedia && mergedMedia.length > 0
          ? { mediaAttachments: mergedMedia }
          : {}),
        ...(mergedParts && mergedParts.length > 0
          ? { contentParts: mergedParts }
          : {}),
      };
    } else if (msg.role === "assistant") {
      mergeAssistantMessageIntoList(list, msg);
    } else {
      list.push(msg);
    }
  }
  state.messagesBySession[sessionId] = list;
}

function stampReasoningTokens(
  state: DesktopSnapshot,
  sessionId: string,
  usage: Rec,
): boolean {
  const rt = num(usage.reasoningTokens);
  if (rt === undefined || rt <= 0) return false;
  const list = state.messagesBySession[sessionId] ?? [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.role !== "assistant" || m.receipt || m.systemContext) continue;
    const blocks = m.blocks;
    if (!blocks) return false;
    for (let j = blocks.length - 1; j >= 0; j -= 1) {
      const blk = blocks[j];
      if (blk?.kind === "reasoning") {
        blk.reasoningTokens = (blk.reasoningTokens ?? 0) + Math.round(rt);
        return true;
      }
    }
    return false;
  }
  return false;
}

function applyStreamChunk(
  state: DesktopSnapshot,
  sessionId: string,
  payload: unknown,
  batchSeq: number,
  eventTime?: number,
): boolean {
  if (isRec(payload)) {
    const inner = isRec(payload.frame) ? payload.frame : payload;
    if (str(inner.deltaKind) === "tool-output") {
      const callId = str(inner.callId) ?? str(inner.toolCallId);
      const text =
        typeof inner.text === "string"
          ? inner.text
          : typeof inner.data === "string"
            ? inner.data
            : "";
      const channel: "stdout" | "stderr" | "log" =
        inner.channel === "stderr" || inner.channel === "log"
          ? inner.channel
          : "stdout";
      if (!callId || text.length === 0) return false;
      return appendStreamingToolOutput(state, sessionId, callId, channel, text);
    }
  }
  let hit = false;
  if (isRec(payload)) {
    const u = isRec(payload.usage)
      ? payload.usage
      : isRec(payload.chunk) && isRec(payload.chunk.usage)
        ? payload.chunk.usage
        : null;
    const session = u
      ? state.sessions.find((s) => s.id === sessionId)
      : undefined;
    if (u && session && applyUsageToTelemetry(session.telemetry, u)) hit = true;
    if (u && stampReasoningTokens(state, sessionId, u)) hit = true;
  }
  const tool = extractToolCallFromStream(state, sessionId, payload);
  if (tool) {
    appendStreamingToolCall(state, sessionId, tool, batchSeq, eventTime);
    hit = true;
  }
  const reasoning = extractReasoningDelta(payload);
  if (reasoning) {
    appendStreamingBlock(state, sessionId, "reasoning", reasoning, batchSeq);
    hit = true;
  }
  const delta = extractStreamDelta(payload);
  if (delta) {
    appendStreamingBlock(state, sessionId, "text", delta, batchSeq);
    hit = true;
  }
  return hit;
}

interface ResolvedToolResultInfo {
  readonly name?: string;
  readonly toolKind?: MetisToolKind;
  readonly mcpServer?: string;
  readonly mcpTool?: string;
  readonly mcpSemanticKind?: MetisMcpSemanticKind;
  readonly delegatedChildSessionId?: string;
}

function resolveToolResultInfo(
  state: DesktopSnapshot,
  sessionId: string,
  payload: Rec,
  callId: string | undefined,
): ResolvedToolResultInfo {
  const data = isRec(payload.data) ? payload.data : payload;
  const toolMsg = isRec(data.message) ? data.message : null;
  let matchedTool: ToolCallItem | undefined;
  if (callId) {
    const msgs = state.messagesBySession[sessionId] ?? [];
    for (let i = msgs.length - 1; i >= 0 && !matchedTool; i--) {
      const m = msgs[i];
      if (!m) continue;
      for (const tc of m.toolCalls ?? m.tools ?? []) {
        if (tc.id === callId) {
          matchedTool = tc;
          break;
        }
        const nestedHit = tc.nestedToolCalls?.find((nt) => nt.id === callId);
        if (nestedHit) {
          matchedTool = nestedHit;
          break;
        }
      }
      if (!matchedTool && m.blocks) {
        for (const blk of m.blocks) {
          if (blk.kind !== "tools") continue;
          for (const tc of blk.tools) {
            if (tc.id === callId) {
              matchedTool = tc;
              break;
            }
            const nestedHit = tc.nestedToolCalls?.find(
              (nt) => nt.id === callId,
            );
            if (nestedHit) {
              matchedTool = nestedHit;
              break;
            }
          }
          if (matchedTool) break;
        }
      }
    }
  }
  const name =
    matchedTool?.name ??
    str(toolMsg?.toolName) ??
    str(toolMsg?.name) ??
    str(data.toolName) ??
    str(data.name) ??
    str(payload.toolName) ??
    str(payload.name);
  return {
    ...(name ? { name } : {}),
    ...(matchedTool?.toolKind ? { toolKind: matchedTool.toolKind } : {}),
    ...(matchedTool?.mcpServer ? { mcpServer: matchedTool.mcpServer } : {}),
    ...(matchedTool?.mcpTool ? { mcpTool: matchedTool.mcpTool } : {}),
    ...(matchedTool?.mcpSemanticKind
      ? { mcpSemanticKind: matchedTool.mcpSemanticKind }
      : {}),
    ...(matchedTool?.delegatedChildSessionId
      ? { delegatedChildSessionId: matchedTool.delegatedChildSessionId }
      : {}),
  };
}

function triggerGitRefresh(
  state: DesktopSnapshot,
  session: SessionItem | undefined,
  reason: GitRefreshReason,
  hooks: StreamGuardHooks | undefined,
  sessionId: string,
): void {
  if (!session || !session.hostId || !session.cwd || !hooks?.onGitRefresh) {
    return;
  }
  if (reason === "shell/tool_result") {
    const map = getShellGitRefreshAt(state);
    const key = `${session.hostId}::${session.cwd}`;
    const now = hooks.now ? hooks.now() : Date.now();
    const prev = map.get(key);
    if (prev !== undefined && now - prev < SHELL_GIT_REFRESH_THROTTLE_MS) {
      return;
    }
    map.set(key, now);
  }
  hooks.onGitRefresh(session.hostId, session.cwd, reason, sessionId);
}

export function applySessionEvent(
  state: DesktopSnapshot,
  sessionId: string,
  rawPayload: Rec,
  batchSeq: number,
  hooks?: StreamGuardHooks,
  eventTimestamp?: number,
): boolean {
  const payload = isRec(rawPayload.event) ? rawPayload.event : rawPayload,
    kind = str(payload.type) ?? str(payload.kind) ?? "";
  const session = state.sessions.find((x) => x.id === sessionId);
  const aborting = isSessionAborting(hooks, sessionId);
  if (kind === "command/run") {
    const runInfo = extractCommandRunInfo(rawPayload);
    if (runInfo) recordCommandRun(state, sessionId, runInfo);
    return false;
  }
  if (kind === "command/done") {
    const data = isRec(payload.data) ? payload.data : payload;
    const cmdId = str(data.commandId) ?? str(payload.commandId);
    const runInfo = consumeCommandRun(state, sessionId, cmdId);
    const list = state.messagesBySession[sessionId] ?? [];
    const cmdMsg = normalizeCommandDoneEvent(
      rawPayload,
      nextSeqFor(list),
      runInfo,
      session?.hostName ?? "",
      session?.cwd,
    );
    if (!cmdMsg) return false;
    const nextMsg: MessageItem = {
      ...cmdMsg,
      timestamp: cmdMsg.timestamp || nowClock(),
    };
    const applied = upsertCommandReceiptMessage(list, nextMsg);
    state.messagesBySession[sessionId] = list;
    if (applied) hooks?.onMessagesMutated?.(sessionId);
    return applied;
  }
  if (kind === "session/title") {
    const data = isRec(payload.data) ? payload.data : payload;
    const nextTitle = str(data.title) ?? str(payload.title);
    if (session && nextTitle && session.title !== nextTitle) {
      session.title = nextTitle;
      return true;
    }
    return false;
  }
  if (kind === "workspace/changes") {
    const data = isRec(payload.data) ? payload.data : payload;
    const evSeq = num(payload.seq) ?? num(rawPayload.seq) ?? num(data.seq);
    const turn = num(data.turn) ?? num(payload.turn);
    if (evSeq !== undefined && turn !== undefined) {
      if (session) {
        upsertParentOwnTurnChange(state, session, evSeq, turn);
        bumpDiffRevision(state, session.hostId, session.cwd);
        if (session.origin === "subagent" && session.parentSessionId) {
          rollupSubagentTurnChange(state, session, evSeq, hooks);
        }
      }
      stampTurnChangesOnAssistant(
        state.messagesBySession[sessionId] ?? [],
        evSeq,
        turn,
      );
      hooks?.onMessagesMutated?.(sessionId);
      triggerGitRefresh(state, session, "workspace/changes", hooks, sessionId);
      return true;
    }
    const bumped = bumpDiffRevision(state, session?.hostId, session?.cwd);
    triggerGitRefresh(state, session, "workspace/changes", hooks, sessionId);
    return bumped;
  }
  if (kind === "assistant-stream" || isRec(payload.frame)) {
    const sub = isRec(payload.frame) ? payload.frame : payload,
      subType = str(sub.type) ?? "";
    if (subType === "start") {
      if (aborting) return false;
      if (session && !session.archived) {
        session.status = "running";
        return true;
      }
      return false;
    }
    if (subType === "end") {
      markStepEnded(state, sessionId);
      hooks?.onMessagesMutated?.(sessionId);
      const err = extractTurnEndError({ type: "turn/end", data: sub });
      if (err) {
        recordScopedErrorOnState(state, {
          scope: "session",
          hostId: session?.hostId,
          sessionId,
          message: err,
          rawError: sub,
        });
        appendErrorNotice(state, sessionId, err, batchSeq);
      }
      return true;
    }
    if (aborting) return false;
    const hit = applyStreamChunk(state, sessionId, sub, batchSeq, eventTimestamp);
    if (hit) {
      hooks?.onMessagesMutated?.(sessionId);
      clearSessionErrorsOnState(state, sessionId, { includeAction: true });
    }
    return hit;
  }
  if (
    kind === "text-delta" ||
    kind === "delta" ||
    kind === "assistant-delta" ||
    kind === "chunk"
  ) {
    if (aborting) return false;
    const hit = applyStreamChunk(
      state,
      sessionId,
      payload,
      batchSeq,
      eventTimestamp,
    );
    if (hit) {
      hooks?.onMessagesMutated?.(sessionId);
      clearSessionErrorsOnState(state, sessionId, { includeAction: true });
    }
    return hit;
  }
  if (kind === "model/selection" || kind === "request/header") {
    if (!session) return false;
    const data = isRec(payload.data) ? payload.data : payload;
    const nextProvider = str(data.provider) ?? str(payload.provider);
    const nextModel = str(data.model) ?? str(payload.model);
    const nextEffort =
      str(data.reasoningEffort) ??
      str(data.effort) ??
      str(payload.reasoningEffort) ??
      str(payload.effort);
    let updated = false;
    const modelChanged = Boolean(
      (nextProvider && session.provider !== nextProvider) ||
        (nextModel && session.model !== nextModel),
    );
    if (nextProvider && session.provider !== nextProvider) {
      session.provider = nextProvider;
      updated = true;
    }
    if (nextModel && session.model !== nextModel) {
      session.model = nextModel;
      updated = true;
    }
    if (nextEffort && session.effort !== nextEffort) {
      session.effort = nextEffort;
      updated = true;
    } else if (!nextEffort && session.effort !== undefined && modelChanged) {
      const targetEntry = (state.modelCatalogByNode[session.hostId] ?? []).find(
        (m) =>
          m.id === session.model &&
          (!session.provider || m.provider === session.provider),
      );
      const fallbackEffort =
        targetEntry?.reasoning.kind === "levels"
          ? targetEntry.reasoning.defaultLevel
          : targetEntry?.reasoning.kind === "toggle"
            ? targetEntry.reasoning.defaultEnabled
              ? "on"
              : "off"
            : undefined;
      if (session.effort !== fallbackEffort) {
        session.effort = fallbackEffort;
        updated = true;
      }
    }
    if (
      kind === "request/header" &&
      applyRequestContextToTelemetry(session.telemetry, data)
    ) {
      updated = true;
    }
    return updated;
  }
  if (kind === "request/context")
    return session
      ? applyRequestContextToTelemetry(
          session.telemetry,
          payload.data ?? payload,
        )
      : false;
  if (kind === "turn/start") {
    hooks?.abortingSessions?.delete(sessionId);
    const cleared = clearSessionErrorsOnState(state, sessionId, {
      includeAction: true,
    });
    getTurnStarts(state).set(sessionId, num(payload.time) ?? Date.now());
    getParentTurnPending(state).add(sessionId);
    getSyntheticTurnActive(state).delete(sessionId);
    if (
      session &&
      !session.isWorktree &&
      !session.baselineBranch &&
      session.branch
    ) {
      (session as { baselineBranch?: string }).baselineBranch = session.branch;
    }
    triggerGitRefresh(state, session, "turn/start", hooks, sessionId);
    if (session && !session.archived) {
      session.status = "running";
      hooks?.onSessionRunning?.(sessionId, session.hostId);
      return true;
    }
    return cleared;
  }
  if (kind === "running") {
    if (aborting) return false;
    getTurnStarts(state).set(sessionId, num(payload.time) ?? Date.now());
    if (session && !session.archived) {
      session.status = "running";
      session.hostState = "running";
      delete session.lastTurnError;
      hooks?.onSessionRunning?.(sessionId, session.hostId);
      return true;
    }
    return false;
  }
  if (kind === "turn/end" || kind === "completed" || kind === "finish") {
    hooks?.abortingSessions?.delete(sessionId);
    hooks?.optimisticRunningUntil?.delete(sessionId);
    if (state.pendingApprovalsBySession) {
      delete state.pendingApprovalsBySession[sessionId];
    }
    if (state.pendingQuestionsBySession) {
      delete state.pendingQuestionsBySession[sessionId];
    }
    const err = extractTurnEndError(payload);
    const doneTs =
      num(payload.time) ??
      eventTimestamp ??
      (hooks?.now ? hooks.now() : Date.now());
    recordTurnElapsed(state, sessionId, payload.time);
    finishStreaming(state, sessionId, {
      terminalStatus: err ? "error" : "done",
      nowMs: doneTs,
    });
    hooks?.onMessagesMutated?.(sessionId);
    if (
      session &&
      !session.archived &&
      !aborting &&
      !isCancelledTurnEndPayload(payload)
    ) {
      markTurnCompletedUnread(state, session, doneTs);
    }
    bumpDiffRevision(state, session?.hostId, session?.cwd);
    if (err) {
      if (session && !session.archived) {
        session.hostState = "error";
        session.lastTurnError = err;
      }
      recordScopedErrorOnState(state, {
        scope: "session",
        hostId: session?.hostId,
        sessionId,
        message: err,
        rawError: payload,
      });
      appendErrorNotice(state, sessionId, err, batchSeq);
    } else {
      if (session && !session.archived) {
        session.hostState = "idle";
        delete session.lastTurnError;
      }
      clearSessionErrorsOnState(state, sessionId, { includeAction: true });
    }
    triggerGitRefresh(state, session, "turn/end", hooks, sessionId);
    hooks?.onSessionSettled?.(sessionId, session?.hostId, "turn_end");
    return true;
  }
  if (kind === "tool/call") {
    if (aborting) return false;
    const data = isRec(payload.data) ? payload.data : payload;
    const knownMcpServers = collectDesktopKnownMcpServers(
      state,
      session?.hostId,
      session,
    );
    const tool = extractContentText([{ ...data, type: "tool-call" }], {
      knownMcpServers,
    }).tools[0];
    if (!tool) return false;
    clearStreamingToolCallBuffer(state, sessionId, tool.id);
    const serverTime = num(payload.time) ?? num(rawPayload.time) ?? num(data.time);
    appendStreamingToolCall(
      state,
      sessionId,
      tool,
      batchSeq,
      serverTime ?? eventTimestamp,
    );
    hooks?.onMessagesMutated?.(sessionId);
    if (
      session?.hostId &&
      (isSubagentDelegationToolName(tool.name) ||
        (tool.mcpServer?.trim().toLowerCase() === "metis-agents" &&
          Boolean(tool.mcpTool && isSubagentDelegationToolName(tool.mcpTool))))
    ) {
      hooks?.onDelegationToolActivity?.(
        session.hostId,
        sessionId,
        "call",
        tool.delegatedChildSessionId,
      );
    }
    return true;
  }
  if (kind === "tool/result" || kind === "tool_result") {
    const data = isRec(payload.data) ? payload.data : payload;
    const toolMsg = isRec(data.message) ? data.message : null;
    const callId =
      str(toolMsg?.toolCallId) ??
      str(isRec(toolMsg?.source) ? toolMsg.source.callId : undefined) ??
      str(data.toolCallId) ??
      str(data.callId) ??
      str(data.id);
    clearStreamingToolCallBuffer(state, sessionId, callId);
    const serverResultTime =
      num(payload.time) ??
      num(rawPayload.time) ??
      num(data.time) ??
      num(toolMsg?.time);
    const timingOpts = consumeToolCallTiming(
      state,
      sessionId,
      callId,
      serverResultTime,
      eventTimestamp,
    );
    const knownMcpServers = collectDesktopKnownMcpServers(
      state,
      session?.hostId,
      session,
    );
    const applied = applyToolResultToMessages(
      state.messagesBySession[sessionId] ?? [],
      payload,
      {
        ...timingOpts,
        knownMcpServers,
      },
    );
    if (applied) hooks?.onMessagesMutated?.(sessionId);
    const toolInfo = resolveToolResultInfo(state, sessionId, payload, callId);
    if (
      session?.hostId &&
      (toolInfo.delegatedChildSessionId ||
        (toolInfo.name && isSubagentDelegationToolName(toolInfo.name)) ||
        (toolInfo.mcpServer?.trim().toLowerCase() === "metis-agents" &&
          Boolean(
            toolInfo.mcpTool && isSubagentDelegationToolName(toolInfo.mcpTool),
          )))
    ) {
      hooks?.onDelegationToolActivity?.(
        session.hostId,
        sessionId,
        "result",
        toolInfo.delegatedChildSessionId,
      );
    }
    let diffBumped = false;
    if (
      toolInfo.name &&
      isFileModifyingToolName(toolInfo.name, toolInfo.toolKind, {
        ...(toolInfo.mcpServer ? { mcpServer: toolInfo.mcpServer } : {}),
        ...(toolInfo.mcpTool ? { mcpTool: toolInfo.mcpTool } : {}),
        ...(toolInfo.mcpSemanticKind
          ? { mcpSemanticKind: toolInfo.mcpSemanticKind }
          : {}),
      })
    ) {
      diffBumped = bumpDiffRevision(state, session?.hostId, session?.cwd);
    }
    const shellTriggerName = toolInfo.mcpTool ?? toolInfo.name;
    if (
      toolInfo.mcpSemanticKind === "execute" ||
      (shellTriggerName &&
        !toolInfo.mcpServer &&
        SHELL_TOOL_NAME_RE.test(shellTriggerName))
    ) {
      triggerGitRefresh(state, session, "shell/tool_result", hooks, sessionId);
    }
    return applied || diffBumped;
  }
  const usage =
    isRec(payload.data) && isRec(payload.data.usage)
      ? payload.data.usage
      : isRec(payload.usage)
        ? payload.usage
        : null;
  const usageChanged = Boolean(
    usage && session && applyUsageToTelemetry(session.telemetry, usage),
  );
  const knownMcpServersForWire = collectDesktopKnownMcpServers(
    state,
    session?.hostId,
    session,
  );
  const msg = normalizeWireEventMessage(
    rawPayload,
    nextSeqFor(state.messagesBySession[sessionId] ?? []),
    { knownMcpServers: knownMcpServersForWire },
  );
  if (msg) {
    if (msg.role === "assistant") {
      const serverTime =
        num(payload.time) ?? num(rawPayload.time) ?? msg.createdAt;
      for (const tc of msg.toolCalls ?? msg.tools ?? []) {
        clearStreamingToolCallBuffer(state, sessionId, tc.id);
        recordToolCallStart(
          state,
          sessionId,
          tc.id,
          serverTime,
          eventTimestamp ?? Date.now(),
        );
      }
    }
    upsertWireMessage(state, sessionId, {
      ...msg,
      timestamp: msg.timestamp || nowClock(),
    });
    hooks?.onMessagesMutated?.(sessionId);
    if (msg.role === "user") {
      pruneMatchedQueuedMessage(state, sessionId, msg);
    }
    return true;
  }
  const stamped = Boolean(
    usage && stampReasoningTokens(state, sessionId, usage),
  );
  if (stamped) hooks?.onMessagesMutated?.(sessionId);
  return usageChanged || stamped;
}

export function applyElectronStreamBatch(
  batch: ElectronStreamBatch,
  state: DesktopSnapshot,
  hooks: StreamHooks,
): boolean {
  let changed = false;
  for (const ev of batch.events) {
    const p = isRec(ev.payload) ? ev.payload : null;
    if (ev.type === "workbench:snapshot" && p && Array.isArray(p.nodes)) {
      hooks.onCoordinator(ev.payload as CoordinatorSnapshot);
      continue;
    }
    if (
      ev.type === "view.zoom" &&
      p &&
      typeof p.zoomFactor === "number" &&
      Number.isFinite(p.zoomFactor)
    ) {
      state.zoomFactor = p.zoomFactor;
      changed = true;
      continue;
    }
    if (
      (ev.type === "node.state" || ev.type === "node.status") &&
      ev.nodeId &&
      p
    ) {
      const raw = str(p.state) ?? str(p.status),
        host = raw ? state.hosts.find((h) => h.id === ev.nodeId) : undefined;
      if (host && raw) {
        const nextStatus = mapHostStatus(raw),
          prevStatus = host.status,
          becameOnline = prevStatus !== "online" && nextStatus === "online";
        host.status = nextStatus;
        if (nextStatus !== "online" && host.workspaceEntries) {
          (
            host as { workspaceEntries?: readonly WorkspaceEntry[] }
          ).workspaceEntries = stripOfflineWorkspacePathStatus(
            host.workspaceEntries,
          );
        }
        changed = true;
        if (nextStatus === "online") {
          clearHostErrorsOnState(state, ev.nodeId);
        }
        if (prevStatus !== nextStatus) {
          hooks.onHostStatusChange?.(ev.nodeId, nextStatus);
        }
        if (becameOnline && host.lifecycle !== "hidden")
          hooks.onHydrateNode(ev.nodeId);
      }
      continue;
    }
    if (
      (ev.type === "settings.updated" || ev.type === "models.updated") &&
      ev.nodeId
    ) {
      hooks.onRefreshModelsAndSettings(ev.nodeId);
      continue;
    }
    if ((ev.type === "mcp.status" || ev.type === "mcp.updated") && ev.nodeId) {
      const servers = normalizeMcpStatus(ev.payload);
      if (servers.length > 0) {
        state.mcpServersByNode[ev.nodeId] = servers;
        changed = true;
      }
      continue;
    }
    if (ev.type === "terminal.data" || ev.type === "terminal.exit") {
      const tid = ev.terminalId ?? (p ? str(p.terminalId) : undefined),
        tab = tid ? state.terminals.find((t) => t.id === tid) : undefined;
      if (tab) {
        tab.status = ev.type === "terminal.exit" ? "exited" : "open";
        changed = true;
      }
      continue;
    }
    if (
      ev.type === "session.added" ||
      ev.type === "session.created" ||
      ev.type === "session.removed" ||
      ev.type === "session.deleted"
    ) {
      if (ev.type === "session.removed" || ev.type === "session.deleted") {
        const removedSid = ev.sessionId ?? (p ? str(p.sessionId) : undefined);
        if (removedSid) {
          const existingSession = state.sessions.find(
            (s) => s.id === removedSid,
          );
          if (
            ev.type === "session.removed" &&
            existingSession?.origin === "subagent"
          ) {
            const wasSubRunning = existingSession.status === "running";
            const subAborting = isSessionAborting(hooks, removedSid);
            if (
              !existingSession.archived &&
              !hasArchivedAncestor(state.sessions, removedSid)
            ) {
              existingSession.status = "idle";
              if (wasSubRunning && !subAborting) {
                const doneTs =
                  ev.timestamp ?? (hooks.now ? hooks.now() : Date.now());
                markTurnCompletedUnread(state, existingSession, doneTs);
                bumpDiffRevision(
                  state,
                  existingSession.hostId,
                  existingSession.cwd,
                );
              }
            }
            existingSession.agentAvailable = false;
            existingSession.telemetry.backgroundJobs = 0;
            finishStreaming(state, removedSid);
            hooks.onMessagesMutated?.(removedSid);
            hooks.abortingSessions?.delete(removedSid);
            hooks.optimisticRunningUntil?.delete(removedSid);
            changed = true;
            if (ev.nodeId) hooks.onHydrateNode(ev.nodeId);
            continue;
          }
          const removedHostId = ev.nodeId ?? existingSession?.hostId;
          const prevSessions = [...state.sessions];
          const prevLen = state.sessions.length;
          state.sessions = state.sessions.filter((s) => s.id !== removedSid);
          if (state.sessions.length !== prevLen) {
            changed = true;
          }
          if (state.messagesBySession?.[removedSid]) {
            delete state.messagesBySession[removedSid];
            hooks.onMessagesMutated?.(removedSid);
            changed = true;
          }
          clearSessionStreamingToolBuffers(state, removedSid);
          if (clearSessionErrorsOnState(state, removedSid, { includeAction: true })) {
            changed = true;
          }
          if (state.historyStatusBySession?.[removedSid]) {
            delete state.historyStatusBySession[removedSid];
            changed = true;
          }
          if (state.pendingApprovalsBySession?.[removedSid]) {
            delete state.pendingApprovalsBySession[removedSid];
            changed = true;
          }
          if (state.pendingQuestionsBySession?.[removedSid]) {
            delete state.pendingQuestionsBySession[removedSid];
            changed = true;
          }
          if (state.queuedMessagesBySession?.[removedSid]) {
            delete state.queuedMessagesBySession[removedSid];
            changed = true;
          }
          if (state.commandsBySessionKey?.[removedSid]) {
            delete state.commandsBySessionKey[removedSid];
            changed = true;
          }
          if (state.lastUndoArchive?.sessionId === removedSid) {
            state.lastUndoArchive = null;
            changed = true;
          }
          hooks.abortingSessions?.delete(removedSid);
          hooks.optimisticRunningUntil?.delete(removedSid);
          hooks.onSessionRemoved?.(removedSid, removedHostId);
          const transition = reconcileActiveSession(state, {
            affectedSessionIds: new Set([removedSid]),
            prevSessions,
          });
          if (transition.changed) {
            if (transition.nextActiveSession) {
              clearSessionUnreadOnSelect(
                state.sessions,
                transition.nextActiveSession,
              );
            }
            changed = true;
            hooks.onActiveSessionTransition?.(transition);
          }
        }
      }
      if (ev.nodeId) hooks.onHydrateNode(ev.nodeId);
      continue;
    }
    const sid =
      ev.sessionId ??
      (p ? str(p.sessionId) : undefined) ??
      (Array.isArray(ev.payload) && typeof ev.payload[0] === "string"
        ? ev.payload[0]
        : undefined);
    if (ev.type === "conversation.error" || ev.type === "session.error") {
      const errMsg = extractSessionError(ev.payload);
      if (sid) {
        const errSession = state.sessions.find((s) => s.id === sid);
        hooks.abortingSessions?.delete(sid);
        hooks.optimisticRunningUntil?.delete(sid);
        finishStreaming(state, sid);
        hooks.onMessagesMutated?.(sid);
        recordScopedErrorOnState(state, {
          scope: "session",
          hostId: ev.nodeId ?? errSession?.hostId,
          sessionId: sid,
          message: errMsg,
          rawError: ev.payload,
        });
        if (
          !(state.messagesBySession[sid] && state.messagesBySession[sid]!.length > 0)
        ) {
          if (!state.historyStatusBySession) state.historyStatusBySession = {};
          state.historyStatusBySession[sid] = "error";
        }
        if (!(p && p.source === "session.follow")) {
          appendErrorNotice(state, sid, errMsg, batch.seq);
        }
      } else {
        recordScopedErrorOnState(state, {
          scope: "global",
          hostId: ev.nodeId,
          message: errMsg,
          rawError: ev.payload,
        });
      }
      changed = true;
      continue;
    }
    if (!sid) continue;
    const session = state.sessions.find((s) => s.id === sid),
      hostName =
        session?.hostName ??
        state.hosts.find((h) => h.id === ev.nodeId)?.name ??
        "";
    const aborting = isSessionAborting(hooks, sid);
    if (ev.type === "session.snapshot" && p) {
      applySessionSnapshot(state, sid, p, hooks, ev.nodeId);
      changed = true;
    } else if (ev.type === "session.projections" && p) {
      if (
        session &&
        (Array.isArray(p.changes)
          ? applyProjectionChangesToTelemetry(session.telemetry, p.changes)
          : isRec(p.values)
            ? applyProjectionsToTelemetry(session.telemetry, p.values)
            : false)
      ) {
        changed = true;
      }
      if (session) {
        let projPatch: Rec | null = null;
        if (isRec(p.values)) {
          projPatch = p.values;
        } else if (Array.isArray(p.changes)) {
          const collected: Rec = {};
          for (const ch of p.changes) {
            if (!isRec(ch)) continue;
            const key = str(ch.key) ?? str(ch.name);
            if (
              key === "subagent" ||
              key === "subagentTiming" ||
              key === "subagentCatalog" ||
              key === "modelSelection" ||
              key === "model"
            ) {
              collected[key] = ch.val !== undefined ? ch.val : ch.value;
            }
          }
          if (Object.keys(collected).length > 0) projPatch = collected;
        }
        if (projPatch) {
          if (applySubagentProjectionsToSession(session, projPatch)) {
            changed = true;
          }
          if ("modelSelection" in projPatch || "model" in projPatch) {
            const modelSel = extractDshModelSelection(projPatch, undefined, {
              preferLastUsed:
                session.origin === "subagent" &&
                session.subagentMode !== "continuable",
            });
            if (modelSel.provider && session.provider !== modelSel.provider) {
              session.provider = modelSel.provider;
              changed = true;
            }
            if (modelSel.model && session.model !== modelSel.model) {
              session.model = modelSel.model;
              changed = true;
            }
            if (modelSel.effort && session.effort !== modelSel.effort) {
              session.effort = modelSel.effort;
              changed = true;
            }
          }
        }
      }
      const nextTitle = extractTitleFromProjections(p);
      if (session && nextTitle && session.title !== nextTitle) {
        session.title = nextTitle;
        changed = true;
      }
      const nextPermissionPreset = extractPermissionPresetFromProjections(p);
      if (
        session &&
        nextPermissionPreset &&
        session.permissionPreset !== nextPermissionPreset
      ) {
        session.permissionPreset = nextPermissionPreset;
        changed = true;
      }
      const nextImageLimits = extractImageLimitsFromProjections(p);
      if (
        session &&
        nextImageLimits &&
        JSON.stringify(session.imageLimits) !== JSON.stringify(nextImageLimits)
      ) {
        session.imageLimits = nextImageLimits;
        changed = true;
      }
      const queued = extractQueuedMessagesFromProjections(p);
      if (queued !== null && (!aborting || queued.length === 0)) {
        syncQueuedMessages(state, sid, queued);
        changed = true;
      }
      const projectedQ = extractActiveQuestionFromProjections(sid, p);
      if (projectedQ.present) {
        if (!state.pendingQuestionsBySession) state.pendingQuestionsBySession = {};
        if (projectedQ.question && !aborting && !session?.archived) {
          const existing = state.pendingQuestionsBySession[projectedQ.question.sessionId];
          const existingComparable = existing
            ? { ...existing, receivedAtMs: undefined }
            : null;
          if (JSON.stringify(existingComparable) !== JSON.stringify(projectedQ.question)) {
            projectedQ.question.receivedAtMs =
              existing?.id === projectedQ.question.id && existing.receivedAtMs !== undefined
                ? existing.receivedAtMs
                : hooks.now
                  ? hooks.now()
                  : Date.now();
            state.pendingQuestionsBySession[projectedQ.question.sessionId] =
              projectedQ.question;
            changed = true;
          }
          if (
            session &&
            !session.archived &&
            !state.pendingApprovalsBySession?.[sid] &&
            session.status !== "question"
          ) {
            session.status = "question";
            changed = true;
          }
        } else if (!projectedQ.question) {
          const existing = state.pendingQuestionsBySession[sid];
          if (existing && existing.source !== "acp") {
            delete state.pendingQuestionsBySession[sid];
            if (session && session.status === "question") {
              session.status = state.pendingApprovalsBySession?.[sid]
                ? "approval"
                : aborting
                  ? "idle"
                  : "running";
            }
            changed = true;
          }
        }
      }
    } else if (
      ev.type === "session.status" &&
      p &&
      typeof p.running === "boolean" &&
      session
    ) {
      if (!p.running) {
        const wasRunning = session.status === "running";
        hooks.abortingSessions?.delete(sid);
        hooks.optimisticRunningUntil?.delete(sid);
        if (
          session.status !== "archived" &&
          session.status !== "approval" &&
          session.status !== "question"
        ) {
          finishStreaming(state, sid);
          hooks.onMessagesMutated?.(sid);
          if (wasRunning && !aborting) {
            const doneTs =
              ev.timestamp ?? (hooks.now ? hooks.now() : Date.now());
            markTurnCompletedUnread(state, session, doneTs);
            bumpDiffRevision(state, session.hostId, session.cwd);
          }
          hooks.onSessionSettled?.(sid, ev.nodeId ?? session.hostId, "status_idle");
          changed = true;
        }
      } else if (
        !aborting &&
        session.status !== "archived" &&
        session.status !== "approval" &&
        session.status !== "question"
      ) {
        session.status = "running";
        hooks.onSessionRunning?.(sid, ev.nodeId ?? session.hostId);
        changed = true;
      }
    } else if (ev.type === "assistant.stepEnd") {
      markStepEnded(state, sid);
      hooks.onMessagesMutated?.(sid);
      const err = p ? extractTurnEndError({ type: "turn/end", data: p }) : null;
      if (err) {
        recordScopedErrorOnState(state, {
          scope: "session",
          hostId: ev.nodeId ?? session?.hostId,
          sessionId: sid,
          message: err,
          rawError: p,
        });
        appendErrorNotice(state, sid, err, batch.seq);
      }
      changed = true;
    } else if (ev.type === "session.event" && p) {
      if (applySessionEvent(state, sid, p, batch.seq, hooks, ev.timestamp))
        changed = true;
    } else if (ev.type === "workspace/changes" && p) {
      if (
        applySessionEvent(
          state,
          sid,
          { ...p, type: "workspace/changes" },
          batch.seq,
          hooks,
          ev.timestamp,
        )
      )
        changed = true;
    } else if (
      ev.type === "conversation.delta" ||
      ev.type === "chat.delta" ||
      ev.type === "session.delta"
    ) {
      if (
        !aborting &&
        applyStreamChunk(state, sid, ev.payload, batch.seq, ev.timestamp)
      ) {
        hooks.onMessagesMutated?.(sid);
        clearSessionErrorsOnState(state, sid, { includeAction: true });
        hooks.onSessionRunning?.(sid, ev.nodeId ?? session?.hostId);
        changed = true;
      }
    } else if (ev.type === "conversation.message" && p) {
      if (
        applySessionEvent(
          state,
          sid,
          { ...p, type: "message" },
          batch.seq,
          hooks,
          ev.timestamp,
        )
      )
        changed = true;
    } else if (
      ev.type === "conversation.completed" ||
      ev.type === "chat.done" ||
      ev.type === "session.done"
    ) {
      hooks.abortingSessions?.delete(sid);
      hooks.optimisticRunningUntil?.delete(sid);
      if (state.pendingApprovalsBySession) {
        delete state.pendingApprovalsBySession[sid];
      }
      if (state.pendingQuestionsBySession) {
        delete state.pendingQuestionsBySession[sid];
      }
      recordTurnElapsed(state, sid, p?.time);
      finishStreaming(state, sid);
      hooks.onMessagesMutated?.(sid);
      if (
        session &&
        !session.archived &&
        !aborting &&
        !isCancelledTurnEndPayload(p)
      ) {
        const doneTs =
          num(p?.time) ??
          ev.timestamp ??
          (hooks.now ? hooks.now() : Date.now());
        markTurnCompletedUnread(state, session, doneTs);
      }
      bumpDiffRevision(state, session?.hostId, session?.cwd);
      const err = p ? extractTurnEndError({ type: "turn/end", data: p }) : null;
      if (err) {
        recordScopedErrorOnState(state, {
          scope: "session",
          hostId: ev.nodeId ?? session?.hostId,
          sessionId: sid,
          message: err,
          rawError: p,
        });
        appendErrorNotice(state, sid, err, batch.seq);
      } else {
        clearSessionErrorsOnState(state, sid, { includeAction: true });
      }
      triggerGitRefresh(state, session, "turn/end", hooks, sid);
      hooks.onSessionSettled?.(sid, ev.nodeId ?? session?.hostId, "turn_end");
      changed = true;
    } else if (ev.type === "approval.requested") {
      if (!aborting) {
        const ap = normalizeApprovalPayload(hostName, sid, ev.payload);
        if (ap) {
          ap.receivedAtMs = hooks.now ? hooks.now() : Date.now();
          if (!state.pendingApprovalsBySession)
            state.pendingApprovalsBySession = {};
          state.pendingApprovalsBySession[ap.sessionId] = ap;
          if (session && !session.archived) session.status = "approval";
          changed = true;
        }
      }
    } else if (ev.type === "approval.resolved") {
      const resolvedId = p
        ? (str(p.approvalId) ?? str(p.callId) ?? str(p.id))
        : undefined;
      if (
        state.pendingApprovalsBySession?.[sid] &&
        (!resolvedId || state.pendingApprovalsBySession[sid]?.id === resolvedId)
      ) {
        delete state.pendingApprovalsBySession[sid];
      }
      if (session && session.status === "approval") {
        const outcome = p ? str(p.outcome) : undefined;
        if (state.pendingQuestionsBySession?.[sid]) {
          session.status = "question";
        } else if (outcome === "cancelled" || aborting) {
          session.status = "idle";
        } else {
          session.status = "running";
        }
      }
      changed = true;
    } else if (ev.type === "question.requested") {
      if (!aborting) {
        const q = normalizeQuestionPayload(sid, ev.payload);
        if (q) {
          q.receivedAtMs = hooks.now ? hooks.now() : Date.now();
          if (!state.pendingQuestionsBySession)
            state.pendingQuestionsBySession = {};
          state.pendingQuestionsBySession[q.sessionId] = q;
          if (session && !session.archived) session.status = "question";
          changed = true;
        }
      }
    } else if (ev.type === "question.resolved") {
      const resolvedId = p
        ? (str(p.questionId) ?? str(p.callId) ?? str(p.id))
        : undefined;
      if (
        state.pendingQuestionsBySession?.[sid] &&
        (!resolvedId || state.pendingQuestionsBySession[sid]?.id === resolvedId)
      ) {
        delete state.pendingQuestionsBySession[sid];
      }
      if (session && session.status === "question") {
        const outcome = p ? str(p.outcome) : undefined;
        if (state.pendingApprovalsBySession?.[sid]) {
          session.status = "approval";
        } else if (outcome === "cancelled" || aborting) {
          session.status = "idle";
        } else {
          session.status = "running";
        }
      }
      changed = true;
    }
  }
  if (changed && propagateArchivedToDescendants(state.sessions)) {
    changed = true;
  }
  return changed;
}
