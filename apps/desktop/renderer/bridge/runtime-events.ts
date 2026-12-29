import {
  BUILTIN_KNOWN_MCP_SERVERS,
  extractConfigModelAndEffort,
  extractToolBrief,
  isFileModifyingToolName,
  isMetisAgentsMcpServer,
  isRedundantToolBrief,
  isSubagentDelegationToolName,
  isSubagentManagementToolName,
  mergeSubagentToolViewPayload,
  normalizeSubagentMode,
  parseHostSessionSubagentSource,
  sanitizeExternalElicitationUrl,
  type HostEngineProtocol,
  type HostPendingPermissionSummary,
  type HostPendingQuestion,
  type HostSessionConfigOption,
  type HostSessionEventsEngineSummary,
  type HostSessionEventsResponse,
  type HostSessionState,
  type HostSessionSubagentMode,
  type HostSessionTelemetrySummary,
  type HostSessionUsageSummary,
  type HostSubagentChildSummary,
  type HostSubagentTimingSummary,
  type MetisArtifactUpdateEvent,
  type MetisAssistantDeltaEvent,
  type MetisAssistantMessageEvent,
  type MetisCommandReceiptEvent,
  type MetisCompactionEvent,
  type MetisCursorUpdateEvent,
  type MetisMessageAttachment,
  type MetisPermissionRequestEvent,
  type MetisPermissionResolvedEvent,
  type MetisPlanSnapshot,
  type MetisPlanUpdateEvent,
  type MetisQuestionRequestEvent,
  type MetisQuestionResolvedEvent,
  type MetisQuotaUpdateEvent,
  type MetisSessionArtifact,
  type MetisSessionEvent,
  type MetisStateChangeEvent,
  type MetisSubagentEvent,
  type MetisSystemNoticeEvent,
  type MetisThinkingDeltaEvent,
  type MetisToolCallEvent,
  type MetisTurnCompleteEvent,
  type MetisTurnTelemetry,
  type MetisUsageEvent,
  type MetisUserMessageEvent,
  type SlashCommandDescriptor,
} from "@metis/protocol/runtime";
import {
  bumpDiffRevision,
  formatClockTime,
  formatRelativeTime,
} from "./dsh-normalizers";
import { tryExtractChoiceQuestionsFromElicitationSchema } from "./ask-question-semantics";
import {
  formatTokenCount,
  normalizeQuestionItems,
  normalizeQuestionOptions,
} from "./dsh-telemetry";
import {
  clearSessionErrorsOnState,
  recordScopedErrorOnState,
} from "./scoped-error-store";
import { formatUserError } from "./error-messages";
import { buildSafeImageDataUrl } from "./media-attachments";
import {
  isOptimisticUserMessage,
  mergeOptimisticContentParts,
  mergeOptimisticMediaAttachments,
  optimisticMatchesAuthoritative,
} from "./optimistic-matching";
import { pathBaseName } from "./path-utils";
import {
  mapAcpConfigOptionsToMode,
  normalizePermissionMode,
} from "./permission-modes";
import { upsertNodeQuotaSnapshot } from "./quota-store";
import {
  formatBuiltinMetisWorkStepSummary,
  formatToolDisplayName,
  isBuiltinMetisWorkTool,
} from "./tool-display-utils";
import {
  slashCommandsSignature,
  upsertCommandReceiptMessage,
} from "./slash-commands";
import { nextSeqFor } from "./snapshot-utils";
import {
  classifySlashCommandCategory,
  collectDesktopKnownMcpServers,
  enrichToolCallFields,
} from "./tool-call-classifier";
import {
  SYNTHETIC_SUBAGENT_TOOL_PREFIX,
  earliestValidTimestamp,
  mergeSyntheticSubagentCardIntoRealTool,
  settleDelegatedSubagentTool,
  settlePriorNonSubagentTools,
  settleRunningToolTree,
} from "./tool-settlement";
import type {
  AssistantBlock,
  DesktopSnapshot,
  MessageItem,
  MessageMediaAttachment,
  PendingApproval,
  PendingQuestion,
  QueuedMessageItem,
  SessionItem,
  SessionStatus,
  SessionTelemetry,
  SubagentProgressSummary,
  SubagentStepPreview,
  ToolCallItem,
} from "./types";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

const TOOL_PREVIEW_MAX_CHARS = 1200;
const MAX_SUBAGENT_RECENT_STEPS = 12;
const MAX_NESTED_TOOL_CALLS = 24;
const SYNTHETIC_SUBAGENT_PREFIX = SYNTHETIC_SUBAGENT_TOOL_PREFIX;
const SYNTHETIC_SUBAGENT_SUMMARY = "子代理执行中";

export interface ApplyMetisSessionEventsOptions {
  readonly now?: () => number;
  readonly isReplay?: boolean;
  readonly forceCleanRebuild?: boolean;
  readonly suppressRunningState?: boolean;
  readonly onGitRefresh?: (
    hostId: string,
    cwd: string,
    sessionId?: string,
  ) => void;
  readonly onCommandsChanged?: (nodeId: string, sessionId: string) => void;
  readonly onMissingSubagentChildren?: (
    nodeId: string,
    sessionId: string,
    missingChildIds: readonly string[],
  ) => void;
  readonly onPermissionOptions?: (
    requestId: string,
    options: ReadonlyArray<{ readonly optionId: string; readonly kind?: string }>,
  ) => void;
  readonly onPermissionCleared?: (requestId: string) => void;
}

export interface ApplyMetisSessionEventsResult {
  readonly changed: boolean;
  readonly appliedEvents: number;
  readonly lastSeq: number;
  readonly hasMore: boolean;
  readonly truncated: boolean;
}

interface SessionEventRuntimeTrack {
  appliedSeq: number;
  turnStartTs?: number;
  lastEventTs?: number;
  lastTextBlockMessageId?: string;
  lastReasoningBlockMessageId?: string;
  toolStartedAt: Map<string, number>;
  pendingCursorByMessageId: Map<string, string>;
  subagentStepStatusesByParent: Map<
    string,
    Map<string, "running" | "done" | "error">
  >;
  nestedParentByCallId: Map<string, string>;
}

const trackBySnapshot = new WeakMap<
  DesktopSnapshot,
  Map<string, SessionEventRuntimeTrack>
>();

function getSessionTrack(
  state: DesktopSnapshot,
  sessionId: string,
): SessionEventRuntimeTrack {
  let bySession = trackBySnapshot.get(state);
  if (!bySession) {
    bySession = new Map<string, SessionEventRuntimeTrack>();
    trackBySnapshot.set(state, bySession);
  }
  let track = bySession.get(sessionId);
  if (!track) {
    track = {
      appliedSeq: 0,
      toolStartedAt: new Map<string, number>(),
      pendingCursorByMessageId: new Map<string, string>(),
      subagentStepStatusesByParent: new Map(),
      nestedParentByCallId: new Map(),
    };
    bySession.set(sessionId, track);
  }
  return track;
}

export function resetAppliedSessionEventState(
  state: DesktopSnapshot,
  sessionId: string,
): void {
  trackBySnapshot.get(state)?.delete(sessionId);
}

export const resetMetisSessionEventsCursor = resetAppliedSessionEventState;

export function seedAppliedSessionEventSeq(
  state: DesktopSnapshot,
  sessionId: string,
  seq: number,
): void {
  if (!Number.isFinite(seq) || seq <= 0) return;
  const track = getSessionTrack(state, sessionId);
  if (seq > track.appliedSeq) {
    track.appliedSeq = seq;
  }
}

function isCancelledStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const lower = reason.trim().toLowerCase();
  return lower === "cancelled" || lower === "canceled" || lower === "aborted";
}

function mapHostStateToDesktopStatus(state: HostSessionState): SessionStatus {
  if (state === "error") return "idle";
  return state;
}

function narrowSessionSubagentMode(
  raw: HostSessionSubagentMode | unknown,
): SessionItem["subagentMode"] {
  const normalized = normalizeSubagentMode(raw);
  return normalized && normalized !== "external" ? normalized : undefined;
}

function extractAcpDriverId(sessionId: string, provider?: string): string {
  if (provider && provider.startsWith("acp:")) {
    const fromProvider = provider.slice("acp:".length).trim();
    if (fromProvider) return fromProvider;
  }
  const subMatch = /^acp-(.+?)-sub-/.exec(sessionId);
  if (subMatch?.[1]) return subMatch[1];
  const uuidMatch =
    /^acp-(.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(
      sessionId,
    );
  if (uuidMatch?.[1]) return uuidMatch[1];
  if (sessionId.startsWith("acp-")) {
    const seg = sessionId.slice("acp-".length).split("-")[0]?.trim();
    if (seg) return seg;
  }
  return "acp";
}

function toChildSessionId(
  rawChildId: string,
  parentSessionId: string,
  parentProvider: string | undefined,
  protocol: HostEngineProtocol,
): string {
  const trimmed = rawChildId.trim();
  if (protocol !== "acp" && !parentSessionId.startsWith("acp-")) {
    return trimmed;
  }
  if (trimmed.startsWith("acp-")) return trimmed;
  const driverId = extractAcpDriverId(parentSessionId, parentProvider);
  return `acp-${driverId}-sub-${trimmed}`;
}

export { extractConfigModelAndEffort };

export function applyHostUsageToTelemetry(
  telemetry: SessionTelemetry,
  rawUsage: Partial<HostSessionUsageSummary & MetisUsageEvent> | undefined,
): boolean {
  if (!rawUsage) return false;
  let changed = false;
  const used = num(rawUsage.contextUsedTokens);
  const win = num(rawUsage.contextWindowTokens);
  const inp = num(rawUsage.inputTokens);
  const out = num(rawUsage.outputTokens);
  const cacheRead =
    num(rawUsage.cacheReadTokens) ?? num(rawUsage.cachedReadTokens);
  const cacheWrite =
    num(rawUsage.cacheWriteTokens) ?? num(rawUsage.cachedWriteTokens);
  const thought = num(rawUsage.thoughtTokens);
  const rawCostUsd = num(rawUsage.costUsd);
  const rawCurrency = str(rawUsage.costCurrency)?.toUpperCase();
  const explicitCacheHitPct = num(rawUsage.cacheHitPct);
  const sysTok = num(rawUsage.systemTokens);
  const toolsTok = num(rawUsage.toolsTokens);
  const msgTok = num(rawUsage.messageTokens);

  if (used !== undefined && used >= 0) {
    const rounded = Math.round(used);
    if (telemetry.contextUsedTokens !== rounded) {
      telemetry.contextUsedTokens = rounded;
      changed = true;
    }
  }
  if (win !== undefined && win > 0) {
    const rounded = Math.round(win);
    if (telemetry.contextWindow !== rounded) {
      telemetry.contextWindow = rounded;
      changed = true;
    }
  }
  const effUsed = telemetry.contextUsedTokens;
  const effWin = telemetry.contextWindow;
  if (effUsed !== undefined && (effUsed > 0 || used !== undefined)) {
    const nextPct =
      effWin && effWin > 0
        ? Math.min(100, Math.round((effUsed / effWin) * 100))
        : 0;
    const nextTokens =
      effWin && effWin > 0
        ? `${formatTokenCount(effUsed)} / ${formatTokenCount(effWin)}`
        : formatTokenCount(effUsed);
    if (telemetry.contextPct !== nextPct) {
      telemetry.contextPct = nextPct;
      changed = true;
    }
    if (telemetry.contextTokens !== nextTokens) {
      telemetry.contextTokens = nextTokens;
      changed = true;
    }
  }

  if (inp !== undefined && inp >= 0) {
    const rounded = Math.round(inp);
    if (telemetry.uncachedInputTokens !== rounded) {
      telemetry.uncachedInputTokens = rounded;
      changed = true;
    }
  }
  if (out !== undefined && out >= 0) {
    const rounded = Math.round(out);
    if (telemetry.outputTokens !== rounded) {
      telemetry.outputTokens = rounded;
      changed = true;
    }
  }
  if (cacheRead !== undefined && cacheRead >= 0) {
    const rounded = Math.round(cacheRead);
    if (telemetry.cacheReadTokens !== rounded) {
      telemetry.cacheReadTokens = rounded;
      changed = true;
    }
  }
  if (cacheWrite !== undefined && cacheWrite >= 0) {
    const rounded = Math.round(cacheWrite);
    if (telemetry.cacheWriteTokens !== rounded) {
      telemetry.cacheWriteTokens = rounded;
      changed = true;
    }
  }
  if (thought !== undefined && thought >= 0) {
    const rounded = Math.round(thought);
    if (telemetry.thoughtTokens !== rounded) {
      telemetry.thoughtTokens = rounded;
      changed = true;
    }
  }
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
    if (rawCostUsd !== undefined && rawCostUsd >= 0) {
      if (telemetry.costUsd !== rawCostUsd) {
        telemetry.costUsd = rawCostUsd;
        changed = true;
      }
      if (telemetry.costCurrency && telemetry.costCurrency !== "USD") {
        telemetry.costCurrency = "USD";
        changed = true;
      }
    }
  }
  if (explicitCacheHitPct !== undefined && explicitCacheHitPct >= 0) {
    const rounded = Math.min(100, Math.round(explicitCacheHitPct));
    if (telemetry.cacheHitPct !== rounded) {
      telemetry.cacheHitPct = rounded;
      changed = true;
    }
  } else if (
    inp !== undefined ||
    cacheRead !== undefined ||
    cacheWrite !== undefined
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

  if (sysTok !== undefined && sysTok >= 0) {
    const rounded = Math.round(sysTok);
    if (telemetry.systemTokens !== rounded) {
      telemetry.systemTokens = rounded;
      changed = true;
    }
  }
  if (toolsTok !== undefined && toolsTok >= 0) {
    const rounded = Math.round(toolsTok);
    if (telemetry.toolsTokens !== rounded) {
      telemetry.toolsTokens = rounded;
      changed = true;
    }
  }
  if (msgTok !== undefined && msgTok >= 0) {
    const rounded = Math.round(msgTok);
    if (telemetry.messageTokens !== rounded) {
      telemetry.messageTokens = rounded;
      changed = true;
    }
  }

  const tps = num(rawUsage.tokPerSec);
  const ttft = num(rawUsage.ttftMs);
  const llmMs = num(rawUsage.llmMs);
  const toolMs = num(rawUsage.toolMs);
  if (tps !== undefined && tps >= 0 && telemetry.tokPerSec !== tps) {
    telemetry.tokPerSec = tps;
    changed = true;
  }
  if (
    ttft !== undefined &&
    ttft >= 0 &&
    telemetry.ttftMs !== Math.round(ttft)
  ) {
    telemetry.ttftMs = Math.round(ttft);
    changed = true;
  }
  if (
    llmMs !== undefined &&
    llmMs >= 0 &&
    telemetry.llmMs !== Math.round(llmMs)
  ) {
    telemetry.llmMs = Math.round(llmMs);
    changed = true;
  }
  if (
    toolMs !== undefined &&
    toolMs >= 0 &&
    telemetry.toolMs !== Math.round(toolMs)
  ) {
    telemetry.toolMs = Math.round(toolMs);
    changed = true;
  }

  return changed;
}

export function applyHostTelemetryToTelemetry(
  telemetry: SessionTelemetry,
  rawTelemetry: HostSessionTelemetrySummary | undefined,
): boolean {
  if (!rawTelemetry) return false;
  let changed = false;
  const tps = num(rawTelemetry.tokPerSec);
  const ttft = num(rawTelemetry.ttftMs);
  const llmMs = num(rawTelemetry.llmMs);
  const toolMs = num(rawTelemetry.toolMs);
  if (tps !== undefined && tps >= 0 && telemetry.tokPerSec !== tps) {
    telemetry.tokPerSec = tps;
    changed = true;
  }
  if (
    ttft !== undefined &&
    ttft >= 0 &&
    telemetry.ttftMs !== Math.round(ttft)
  ) {
    telemetry.ttftMs = Math.round(ttft);
    changed = true;
  }
  if (
    llmMs !== undefined &&
    llmMs >= 0 &&
    telemetry.llmMs !== Math.round(llmMs)
  ) {
    telemetry.llmMs = Math.round(llmMs);
    changed = true;
  }
  if (
    toolMs !== undefined &&
    toolMs >= 0 &&
    telemetry.toolMs !== Math.round(toolMs)
  ) {
    telemetry.toolMs = Math.round(toolMs);
    changed = true;
  }
  if (rawTelemetry.usage) {
    if (applyHostUsageToTelemetry(telemetry, rawTelemetry.usage)) {
      changed = true;
    }
  }
  return changed;
}

function normalizeMetisMediaAttachments(
  raw: readonly MetisMessageAttachment[] | undefined,
  prefix: string,
): MessageMediaAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: MessageMediaAttachment[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item) continue;
    if (item.type === "image") {
      const mediaType = str(item.mediaType) ?? "image/png";
      const dataUrl = buildSafeImageDataUrl(item.data, mediaType);
      const name = str(item.name);
      const bytes = num(item.bytes);
      const width = num(item.width);
      const height = num(item.height);
      const attachmentId = str(item.attachmentId);
      if (!dataUrl && !attachmentId) continue;
      out.push({
        id: attachmentId ?? `${prefix}-img-${i + 1}`,
        kind: "image",
        mediaType,
        ...(name ? { name } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(item.originalDimensions
          ? {
              originalDimensions: {
                width: item.originalDimensions.width,
                height: item.originalDimensions.height,
              },
            }
          : {}),
        ...(attachmentId ? { attachmentId } : {}),
        ...(dataUrl ? { dataUrl } : {}),
      });
    } else if (item.type === "file") {
      const name = str(item.name) ?? "文件";
      const mediaType = str(item.mediaType);
      const bytes = num(item.bytes);
      const attachmentId = str(item.attachmentId);
      out.push({
        id: attachmentId ?? `${prefix}-file-${i + 1}`,
        kind: "file",
        ...(mediaType ? { mediaType } : {}),
        name,
        ...(bytes !== undefined ? { bytes } : {}),
        ...(attachmentId ? { attachmentId } : {}),
      });
    }
  }
  return out;
}

function formatToolPreview(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    return value.length > 0 ? value.slice(0, TOOL_PREVIEW_MAX_CHARS) : undefined;
  }
  try {
    const serialized = JSON.stringify(value);
    if (!serialized) return undefined;
    return serialized.slice(0, TOOL_PREVIEW_MAX_CHARS);
  } catch {
    return undefined;
  }
}

function parseInputRecord(rawInput: unknown): Rec | null {
  if (isRec(rawInput)) return rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRec(parsed)) return parsed;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function formatSubagentToolSummary(
  toolName: string,
  rawInput: unknown,
  isSubagentTool?: boolean,
): string | undefined {
  const outerRec = parseInputRecord(rawInput);
  if (!outerRec) return undefined;
  const nestedArgs = parseInputRecord(
    outerRec.Arguments ?? outerRec.arguments ?? outerRec.args,
  );
  const inputRec = nestedArgs ?? outerRec;
  const isSubagent =
    Boolean(isSubagentTool) || isSubagentDelegationToolName(toolName);
  const role = str(inputRec.Role) ?? str(inputRec.role);
  const typeName = str(inputRec.TypeName) ?? str(inputRec.typeName);
  if (role && typeName) {
    return role.toLowerCase() === typeName.toLowerCase()
      ? role
      : `${role} (${typeName})`;
  }
  if (role) return role;
  if (isSubagent) {
    const label =
      str(inputRec.Label) ??
      str(inputRec.label) ??
      str(inputRec.Name) ??
      str(inputRec.name) ??
      str(inputRec.Title) ??
      str(inputRec.title);
    if (label && typeName) {
      return label.toLowerCase() === typeName.toLowerCase()
        ? label
        : `${label} (${typeName})`;
    }
    if (label) return label;
    if (typeName) return typeName;
  }
  return undefined;
}

function isGenericToolSummary(
  summary: string,
  toolName: string,
  mcpServer?: string,
  mcpTool?: string,
): boolean {
  const normSummary = summary.trim().toLowerCase();
  if (!normSummary || normSummary === "tool") return true;
  return isRedundantToolBrief(summary, {
    name: toolName,
    ...(mcpServer ? { mcpServer } : {}),
    ...(mcpTool ? { mcpTool } : {}),
  });
}

function upsertSubagentChildEntry(
  parent: SessionItem,
  entry: {
    readonly id: string;
    readonly mode: HostSessionSubagentMode;
    readonly createdAt?: number;
    readonly label?: string;
    readonly name?: string;
  },
): boolean {
  const list = parent.subagentChildren ? [...parent.subagentChildren] : [];
  const idx = list.findIndex((c) => c.id === entry.id);
  const nextEntry =
    idx >= 0
      ? (() => {
          const prev = list[idx]!;
          return {
            id: entry.id,
            mode: prev.mode !== "unknown" ? prev.mode : entry.mode,
            ...(prev.createdAt !== undefined
              ? { createdAt: prev.createdAt }
              : entry.createdAt !== undefined
                ? { createdAt: entry.createdAt }
                : {}),
            ...(entry.label
              ? { label: entry.label }
              : prev.label
                ? { label: prev.label }
                : {}),
            ...(entry.name
              ? { name: entry.name }
              : prev.name
                ? { name: prev.name }
                : {}),
          };
        })()
      : {
          id: entry.id,
          mode: entry.mode,
          ...(entry.createdAt !== undefined
            ? { createdAt: entry.createdAt }
            : {}),
          ...(entry.label ? { label: entry.label } : {}),
          ...(entry.name ? { name: entry.name } : {}),
        };
  if (idx >= 0) {
    if (JSON.stringify(list[idx]) === JSON.stringify(nextEntry)) return false;
    list[idx] = nextEntry;
  } else {
    list.push(nextEntry);
  }
  parent.subagentChildren = list;
  return true;
}

function isAssistantTurnMessage(
  msg: MessageItem | undefined,
): msg is MessageItem {
  return Boolean(
    msg &&
      msg.role === "assistant" &&
      !msg.receipt &&
      !msg.systemContext &&
      !msg.compaction,
  );
}

function settleStreamingAssistants(
  list: readonly MessageItem[],
  endTs?: number,
  track?: SessionEventRuntimeTrack,
): boolean {
  let changed = false;
  for (const m of list) {
    if (!isAssistantTurnMessage(m)) continue;
    if (!m.streaming) continue;
    m.streaming = false;
    changed = true;
    if (
      m.elapsedMs === undefined &&
      typeof m.startedAt === "number" &&
      Number.isFinite(m.startedAt) &&
      typeof endTs === "number" &&
      Number.isFinite(endTs) &&
      endTs > 0
    ) {
      m.elapsedMs = Math.max(0, Math.round(endTs - m.startedAt));
    }
  }
  if (changed && track) {
    track.lastTextBlockMessageId = undefined;
    track.lastReasoningBlockMessageId = undefined;
  }
  return changed;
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

function recordMergedMessageId(
  target: MessageItem,
  messageId: string | undefined,
): boolean {
  if (!messageId || target.id === messageId) return false;
  if (target.mergedIds?.includes(messageId)) return false;
  const mergedIds = new Set(target.mergedIds ?? []);
  mergedIds.add(target.id);
  mergedIds.add(messageId);
  target.mergedIds = [...mergedIds];
  return true;
}

function findAssistantTarget(
  list: readonly MessageItem[],
  messageId?: string,
): MessageItem | undefined {
  if (messageId) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const msg = list[i];
      if (!msg) continue;
      if (msg.role === "user") break;
      if (
        isAssistantTurnMessage(msg) &&
        (msg.id === messageId || msg.mergedIds?.includes(messageId))
      ) {
        return msg;
      }
    }
    const tail = list[list.length - 1];
    if (isAssistantTurnMessage(tail) && tail.streaming) {
      recordMergedMessageId(tail, messageId);
      return tail;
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
  track: SessionEventRuntimeTrack,
  opts: {
    readonly messageId?: string;
    readonly seq: number;
    readonly timestampMs: number;
    readonly nowMs: number;
  },
): MessageItem {
  const list = getOrCreateMessageList(state, sessionId);
  const eventTs = opts.timestampMs > 0 ? opts.timestampMs : undefined;
  const existing = findAssistantTarget(list, opts.messageId);
  if (existing) {
    existing.streaming = true;
    if (opts.messageId) {
      const pendingCursor = track.pendingCursorByMessageId.get(opts.messageId);
      if (pendingCursor) {
        existing.cursorId = pendingCursor;
        track.pendingCursorByMessageId.delete(opts.messageId);
      }
    }
    if (
      existing.startedAt === undefined &&
      (track.turnStartTs !== undefined || eventTs !== undefined)
    ) {
      existing.startedAt = track.turnStartTs ?? eventTs;
    }
    if (!existing.blocks) existing.blocks = [];
    return existing;
  }
  settleStreamingAssistants(list, eventTs, track);
  track.lastTextBlockMessageId = undefined;
  track.lastReasoningBlockMessageId = undefined;
  const createdAt = eventTs ?? opts.nowMs;
  const startedAt = track.turnStartTs ?? eventTs ?? createdAt;
  const id = opts.messageId ?? `metis-a-${sessionId}-${opts.seq}`;
  const pendingCursor =
    (opts.messageId
      ? track.pendingCursorByMessageId.get(opts.messageId)
      : undefined) ?? track.pendingCursorByMessageId.get(id);
  if (pendingCursor) {
    if (opts.messageId) track.pendingCursorByMessageId.delete(opts.messageId);
    track.pendingCursorByMessageId.delete(id);
  }
  const created: MessageItem = {
    id,
    renderKey: id,
    seq: nextSeqFor(list),
    role: "assistant",
    content: "",
    blocks: [],
    timestamp: formatClockTime(createdAt),
    createdAt,
    startedAt,
    ...(pendingCursor ? { cursorId: pendingCursor } : {}),
    streaming: true,
  };
  list.push(created);
  return created;
}

function countTrailingNewlines(text: string): number {
  let count = 0;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      count += 1;
    } else if (ch === 13) {
      continue;
    } else {
      break;
    }
  }
  return count;
}

function countLeadingNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      count += 1;
    } else if (ch === 13) {
      continue;
    } else {
      break;
    }
  }
  return count;
}

function joinDistinctMessageChunk(
  prevText: string,
  nextText: string,
  minNewlines: number,
): string {
  if (!prevText) return nextText;
  if (!nextText) return prevText;
  const existing =
    countTrailingNewlines(prevText) + countLeadingNewlines(nextText);
  const needed = Math.max(0, minNewlines - existing);
  return needed > 0
    ? `${prevText}${"\n".repeat(needed)}${nextText}`
    : `${prevText}${nextText}`;
}

function collectBlockText(blocks: readonly AssistantBlock[]): string {
  let out = "";
  for (const blk of blocks) {
    if (blk.kind !== "text" || !blk.text) continue;
    out = out ? joinDistinctMessageChunk(out, blk.text, 2) : blk.text;
  }
  return out;
}

function collectBlockReasoning(
  blocks: readonly AssistantBlock[],
): string | undefined {
  let out = "";
  for (const blk of blocks) {
    if (blk.kind !== "reasoning" || !blk.text) continue;
    out = out ? joinDistinctMessageChunk(out, blk.text, 1) : blk.text;
  }
  return out || undefined;
}

function appendDeltaBlock(
  target: MessageItem,
  kind: "text" | "reasoning",
  delta: string,
  track: SessionEventRuntimeTrack,
  messageId?: string,
): boolean {
  if (!delta) return false;
  const blocks: AssistantBlock[] = target.blocks ? [...target.blocks] : [];
  const tail = blocks[blocks.length - 1];
  if (tail && tail.kind === kind) {
    const prevMessageId =
      kind === "text"
        ? track.lastTextBlockMessageId
        : track.lastReasoningBlockMessageId;
    const isDistinctMessage = Boolean(
      prevMessageId && messageId && prevMessageId !== messageId,
    );
    const nextText = isDistinctMessage
      ? joinDistinctMessageChunk(tail.text, delta, kind === "text" ? 2 : 1)
      : tail.text + delta;
    blocks[blocks.length - 1] = { ...tail, text: nextText };
  } else {
    blocks.push({ kind, text: delta });
  }
  target.blocks = blocks;
  if (kind === "text") {
    target.content = collectBlockText(blocks);
    track.lastTextBlockMessageId = messageId;
    track.lastReasoningBlockMessageId = undefined;
  } else {
    target.thinking = collectBlockReasoning(blocks);
    track.lastReasoningBlockMessageId = messageId;
    track.lastTextBlockMessageId = undefined;
  }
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

function replaceToolInArrays(
  msg: MessageItem,
  prevId: string,
  nextTool: ToolCallItem,
): void {
  const calls = [...(msg.toolCalls ?? msg.tools ?? [])];
  const nextIdx = calls.findIndex((item) => item.id === nextTool.id);
  const prevIdx =
    prevId !== nextTool.id
      ? calls.findIndex((item) => item.id === prevId)
      : -1;
  if (prevIdx >= 0) {
    calls[prevIdx] = { ...nextTool };
    if (nextIdx >= 0 && nextIdx !== prevIdx) {
      calls.splice(nextIdx, 1);
    }
  } else if (nextIdx >= 0) {
    calls[nextIdx] = { ...nextTool };
  } else {
    calls.push({ ...nextTool });
  }
  msg.toolCalls = calls;
  msg.tools = calls.map((item) => ({ ...item }));
}

function removeToolFromMessage(msg: MessageItem, toolId: string): void {
  if (msg.blocks) {
    const nextBlocks: AssistantBlock[] = [];
    for (const blk of msg.blocks) {
      if (blk.kind !== "tools") {
        nextBlocks.push(blk);
        continue;
      }
      const filtered = blk.tools.filter((t) => t.id !== toolId);
      if (filtered.length > 0) {
        nextBlocks.push({ kind: "tools", tools: filtered });
      }
    }
    msg.blocks = nextBlocks;
  }
  if (msg.toolCalls) {
    msg.toolCalls = msg.toolCalls.filter((t) => t.id !== toolId);
  }
  if (msg.tools) {
    msg.tools = msg.tools.filter((t) => t.id !== toolId);
  }
}

interface LocatedToolCall {
  readonly message: MessageItem;
  readonly existingTool: ToolCallItem;
  readonly blockIdx: number;
  readonly toolIdx: number;
}

function findMessageWithToolCall(
  list: readonly MessageItem[],
  callId: string,
): LocatedToolCall | null {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg) continue;
    // Tool call IDs are only unique within the current turn; stop at the
    // latest committed user message so an old turn cannot be mutated.
    if (msg.role === "user") break;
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
            existingTool: block.tools[ti]!,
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

function findToolCallInCurrentTurn(
  list: readonly MessageItem[],
  predicate: (tool: ToolCallItem) => boolean,
): LocatedToolCall | null {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg) continue;
    if (msg.role === "user") break;
    if (!isAssistantTurnMessage(msg)) continue;
    const blocks = msg.blocks;
    if (blocks) {
      for (let bi = blocks.length - 1; bi >= 0; bi -= 1) {
        const block = blocks[bi];
        if (block?.kind !== "tools") continue;
        for (let ti = block.tools.length - 1; ti >= 0; ti -= 1) {
          const tool = block.tools[ti]!;
          if (predicate(tool)) {
            return {
              message: msg,
              existingTool: tool,
              blockIdx: bi,
              toolIdx: ti,
            };
          }
        }
      }
    }
    const arrayList = msg.toolCalls ?? msg.tools;
    if (arrayList) {
      for (let ti = arrayList.length - 1; ti >= 0; ti -= 1) {
        const tool = arrayList[ti]!;
        if (predicate(tool)) {
          return {
            message: msg,
            existingTool: tool,
            blockIdx: -1,
            toolIdx: -1,
          };
        }
      }
    }
  }
  return null;
}

function findParentDelegationToolCall(
  list: readonly MessageItem[],
  opts: {
    readonly originChildId?: string;
    readonly parentToolCallId?: string;
  },
): {
  readonly located: LocatedToolCall;
  readonly matchedBy: "parentToolCallId" | "originChildId";
} | null {
  if (opts.parentToolCallId) {
    const byParentId = findMessageWithToolCall(list, opts.parentToolCallId);
    if (byParentId) {
      return { located: byParentId, matchedBy: "parentToolCallId" };
    }
  }
  if (opts.originChildId) {
    const childId = opts.originChildId;
    const syntheticId = `${SYNTHETIC_SUBAGENT_PREFIX}${childId}`;
    const byChild = findToolCallInCurrentTurn(
      list,
      (t) =>
        t.delegatedChildSessionId === childId ||
        (t.subagentSessionId === childId && !t.originChildSessionId) ||
        t.id === syntheticId,
    );
    if (byChild) {
      return { located: byChild, matchedBy: "originChildId" };
    }
  }
  return null;
}

function writeToolToMessage(
  target: MessageItem,
  nextTool: ToolCallItem,
  track: SessionEventRuntimeTrack,
  located?: {
    readonly blockIdx: number;
    readonly toolIdx: number;
    readonly previousId?: string;
  },
): void {
  const blocks: AssistantBlock[] = target.blocks ? [...target.blocks] : [];
  if (located && located.blockIdx >= 0 && located.toolIdx >= 0) {
    const block = blocks[located.blockIdx];
    if (block?.kind === "tools") {
      const nextTools = [...block.tools];
      nextTools[located.toolIdx] = nextTool;
      blocks[located.blockIdx] = { kind: "tools", tools: nextTools };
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
      track.lastTextBlockMessageId = undefined;
      track.lastReasoningBlockMessageId = undefined;
    }
  }
  target.blocks = blocks;
  if (located?.previousId && located.previousId !== nextTool.id) {
    replaceToolInArrays(target, located.previousId, nextTool);
  } else {
    syncToolArrays(target, nextTool);
  }
}

function progressKeyForParent(tool: Pick<ToolCallItem, "id" | "delegatedChildSessionId">): string {
  return tool.delegatedChildSessionId
    ? `child:${tool.delegatedChildSessionId}`
    : `call:${tool.id}`;
}

function migrateProgressStepMap(
  track: SessionEventRuntimeTrack,
  fromKey: string,
  toKey: string,
): void {
  if (fromKey === toKey) return;
  const fromMap = track.subagentStepStatusesByParent.get(fromKey);
  if (!fromMap) return;
  let toMap = track.subagentStepStatusesByParent.get(toKey);
  if (!toMap) {
    toMap = new Map(fromMap);
    track.subagentStepStatusesByParent.set(toKey, toMap);
  } else {
    for (const [k, v] of fromMap) {
      if (!toMap.has(k)) toMap.set(k, v);
    }
  }
  track.subagentStepStatusesByParent.delete(fromKey);
}

function mergeStepIntoSubagentProgress(
  track: SessionEventRuntimeTrack,
  parentKey: string,
  existingProgress: SubagentProgressSummary | undefined,
  step: SubagentStepPreview,
  eventTs: number,
): SubagentProgressSummary {
  let stepMap = track.subagentStepStatusesByParent.get(parentKey);
  if (!stepMap) {
    stepMap = new Map<string, "running" | "done" | "error">();
    if (existingProgress) {
      for (const s of existingProgress.recentSteps) {
        stepMap.set(s.id, s.status);
      }
    }
    track.subagentStepStatusesByParent.set(parentKey, stepMap);
  }

  let completedSteps = existingProgress?.completedSteps ?? 0;
  let runningSteps = existingProgress?.runningSteps ?? 0;
  let failedSteps = existingProgress?.failedSteps ?? 0;
  let totalSteps = existingProgress?.totalSteps ?? 0;

  const prevStatus = stepMap.get(step.id);
  if (prevStatus !== undefined) {
    if (prevStatus === "running") runningSteps = Math.max(0, runningSteps - 1);
    else if (prevStatus === "done")
      completedSteps = Math.max(0, completedSteps - 1);
    else if (prevStatus === "error") failedSteps = Math.max(0, failedSteps - 1);
  } else {
    totalSteps += 1;
  }

  if (step.status === "running") runningSteps += 1;
  else if (step.status === "done") completedSteps += 1;
  else if (step.status === "error") failedSteps += 1;

  stepMap.set(step.id, step.status);

  const prevRecent = existingProgress?.recentSteps
    ? existingProgress.recentSteps.map((s) => ({ ...s }))
    : [];
  const existingIdx = prevRecent.findIndex((s) => s.id === step.id);
  let nextStep = step;
  if (existingIdx >= 0) {
    const prev = prevRecent[existingIdx]!;
    nextStep = {
      ...prev,
      ...step,
      name: step.name && step.name !== "tool" ? step.name : prev.name,
      toolKind: step.toolKind !== "other" ? step.toolKind : prev.toolKind,
      ...(step.mcpServer ?? prev.mcpServer
        ? { mcpServer: step.mcpServer ?? prev.mcpServer }
        : {}),
      ...(step.mcpTool ?? prev.mcpTool
        ? { mcpTool: step.mcpTool ?? prev.mcpTool }
        : {}),
      summary:
        step.summary &&
        (isGenericToolSummary(
          prev.summary,
          prev.name,
          prev.mcpServer,
          prev.mcpTool,
        ) ||
          !isGenericToolSummary(
            step.summary,
            step.name,
            step.mcpServer,
            step.mcpTool,
          ))
          ? step.summary
          : prev.summary || step.summary,
      ...(step.durationMs !== undefined
        ? { durationMs: step.durationMs }
        : prev.durationMs !== undefined
          ? { durationMs: prev.durationMs }
          : {}),
    };
    prevRecent[existingIdx] = nextStep;
  } else {
    prevRecent.push(nextStep);
  }

  const recentSteps =
    prevRecent.length > MAX_SUBAGENT_RECENT_STEPS
      ? prevRecent.slice(-MAX_SUBAGENT_RECENT_STEPS)
      : prevRecent;

  const formatStepDisplay = (s: SubagentStepPreview): string =>
    s.summary && !isGenericToolSummary(s.summary, s.name, s.mcpServer, s.mcpTool)
      ? s.summary
      : formatToolDisplayName({
          name: s.name,
          ...(s.mcpServer ? { mcpServer: s.mcpServer } : {}),
          ...(s.mcpTool ? { mcpTool: s.mcpTool } : {}),
        });

  const latestSummary = formatStepDisplay(nextStep);
  let activeAction: string | undefined;
  if (nextStep.status === "running") {
    activeAction = latestSummary;
  } else {
    for (let i = recentSteps.length - 1; i >= 0; i -= 1) {
      const candidate = recentSteps[i]!;
      if (candidate.status === "running") {
        activeAction = formatStepDisplay(candidate);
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

function mergeNestedToolCall(
  existingNested: readonly ToolCallItem[] | undefined,
  incoming: ToolCallItem,
): readonly ToolCallItem[] {
  const list = existingNested ? existingNested.map((t) => ({ ...t })) : [];
  const idx = list.findIndex((t) => t.id === incoming.id);
  if (idx >= 0) {
    const prev = list[idx]!;
    const mergedKind =
      incoming.toolKind && incoming.toolKind !== "other"
        ? incoming.toolKind
        : (prev.toolKind ?? incoming.toolKind);
    const mergedOutputTail = incoming.outputTail ?? prev.outputTail;
    const mergedViewPayload =
      incoming.viewPayload?.kind === "subagent" &&
      prev.viewPayload?.kind === "subagent"
        ? mergeSubagentToolViewPayload(prev.viewPayload, incoming.viewPayload)
        : (incoming.viewPayload ?? prev.viewPayload);
    const mergedStreaming =
      incoming.status === "running"
        ? incoming.streaming !== undefined
          ? incoming.streaming
          : prev.streaming
        : undefined;
    const mergedStartedAtMs = earliestValidTimestamp(
      prev.startedAtMs,
      incoming.startedAtMs,
    );
    const mergedBrief = incoming.brief ?? prev.brief;
    const nextItem: ToolCallItem = {
      ...prev,
      ...incoming,
      name:
        incoming.name && incoming.name !== "tool" ? incoming.name : prev.name,
      ...(mergedKind ? { toolKind: mergedKind } : {}),
      ...(mergedBrief !== undefined ? { brief: mergedBrief } : {}),
      ...(mergedStartedAtMs !== undefined
        ? { startedAtMs: mergedStartedAtMs }
        : {}),
      summary:
        incoming.summary &&
        (isGenericToolSummary(
          prev.summary,
          prev.name,
          prev.mcpServer,
          prev.mcpTool,
        ) ||
          !isGenericToolSummary(
            incoming.summary,
            incoming.name,
            incoming.mcpServer,
            incoming.mcpTool,
          ))
          ? incoming.summary
          : prev.summary || incoming.summary,
      ...(incoming.inputPreview !== undefined
        ? { inputPreview: incoming.inputPreview }
        : prev.inputPreview !== undefined
          ? { inputPreview: prev.inputPreview }
          : {}),
      ...(incoming.outputPreview !== undefined
        ? { outputPreview: incoming.outputPreview }
        : prev.outputPreview !== undefined
          ? { outputPreview: prev.outputPreview }
          : {}),
      ...(mergedOutputTail !== undefined ? { outputTail: mergedOutputTail } : {}),
      ...(mergedViewPayload ? { viewPayload: mergedViewPayload } : {}),
      ...(incoming.locations ?? prev.locations
        ? { locations: incoming.locations ?? prev.locations }
        : {}),
      ...(incoming.diff ?? prev.diff
        ? { diff: incoming.diff ?? prev.diff }
        : {}),
      ...(incoming.command ?? prev.command
        ? { command: incoming.command ?? prev.command }
        : {}),
      ...(incoming.mcpServer ?? prev.mcpServer
        ? { mcpServer: incoming.mcpServer ?? prev.mcpServer }
        : {}),
      ...(incoming.mcpTool ?? prev.mcpTool
        ? { mcpTool: incoming.mcpTool ?? prev.mcpTool }
        : {}),
      ...(incoming.mcpSemanticKind ?? prev.mcpSemanticKind
        ? { mcpSemanticKind: incoming.mcpSemanticKind ?? prev.mcpSemanticKind }
        : {}),
    };
    if (mergedStreaming === true) nextItem.streaming = true;
    else delete nextItem.streaming;
    list[idx] = nextItem;
  } else {
    list.push(incoming);
  }
  return list.length > MAX_NESTED_TOOL_CALLS
    ? list.slice(-MAX_NESTED_TOOL_CALLS)
    : list;
}

function mergeProgressSummaries(
  track: SessionEventRuntimeTrack,
  targetKey: string,
  primary: SubagentProgressSummary | undefined,
  secondary: SubagentProgressSummary | undefined,
): SubagentProgressSummary | undefined {
  if (!primary) return secondary;
  if (!secondary) return primary;
  let merged = primary;
  for (const step of secondary.recentSteps) {
    merged = mergeStepIntoSubagentProgress(
      track,
      targetKey,
      merged,
      step,
      secondary.lastUpdatedMs ?? primary.lastUpdatedMs ?? 0,
    );
  }
  return merged;
}

function extractTrailingOptimisticUsers(
  list: readonly MessageItem[] | undefined,
): MessageItem[] {
  if (!list || list.length === 0) return [];
  const out: MessageItem[] = [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i]!;
    if (!isOptimisticUserMessage(m)) break;
    out.unshift(m);
  }
  return out;
}

function restoreUnmatchedOptimisticUsers(
  state: DesktopSnapshot,
  sessionId: string,
  optimistic: readonly MessageItem[],
  opts?: {
    readonly excludeUserIds?: ReadonlySet<string>;
  },
): boolean {
  if (optimistic.length === 0) return false;
  const list = getOrCreateMessageList(state, sessionId);
  let restored = false;
  const usedCandidateIndices = new Set<number>();
  for (const opt of optimistic) {
    let matchedIdx = -1;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (!m || m.role !== "user" || usedCandidateIndices.has(i)) continue;
      if (opts?.excludeUserIds?.has(m.id)) continue;
      if (optimisticMatchesAuthoritative(opt, m)) {
        matchedIdx = i;
        break;
      }
    }
    const matchedMsg = matchedIdx >= 0 ? list[matchedIdx] : undefined;
    if (matchedMsg) {
      usedCandidateIndices.add(matchedIdx);
      if (!matchedMsg.renderKey) {
        matchedMsg.renderKey = opt.renderKey ?? opt.id;
        restored = true;
      }
      if (opt.attachments && !matchedMsg.attachments) {
        matchedMsg.attachments = opt.attachments;
        restored = true;
      }
      const mergedMedia = mergeOptimisticMediaAttachments(
        opt.mediaAttachments,
        matchedMsg.mediaAttachments,
      );
      if (mergedMedia && mergedMedia.length > 0) {
        const changedMedia =
          !matchedMsg.mediaAttachments ||
          mergedMedia.length !== matchedMsg.mediaAttachments.length ||
          mergedMedia.some(
            (m, idx) =>
              m.dataUrl !== matchedMsg.mediaAttachments?.[idx]?.dataUrl,
          );
        if (changedMedia) {
          matchedMsg.mediaAttachments = mergedMedia;
          restored = true;
        }
      }
      const mergedParts = mergeOptimisticContentParts(
        opt.contentParts,
        matchedMsg.contentParts,
      );
      if (mergedParts && mergedParts.length > 0) {
        const changedParts =
          !matchedMsg.contentParts ||
          mergedParts.length !== matchedMsg.contentParts.length ||
          mergedParts.some((p, idx) => {
            const existing = matchedMsg.contentParts?.[idx];
            if (!existing || existing.type !== p.type) return true;
            if (p.type === "image" && existing.type === "image") {
              return p.previewUrl !== existing.previewUrl;
            }
            return false;
          });
        if (changedParts) {
          matchedMsg.contentParts = mergedParts;
          restored = true;
        }
      }
    } else {
      list.push({
        ...opt,
        seq: nextSeqFor(list),
      });
      restored = true;
    }
  }
  return restored;
}

interface BatchApplyContext {
  readonly state: DesktopSnapshot;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly session: SessionItem | undefined;
  readonly track: SessionEventRuntimeTrack;
  readonly nowMs: number;
  readonly isHistoricalReplay: boolean;
  readonly isErrorReplay: boolean;
  readonly opts?: ApplyMetisSessionEventsOptions;
  settledLiveThisBatch: boolean;
  permissionRequestedThisBatch: boolean;
  questionRequestedThisBatch: boolean;
  sawCompactionStartedThisBatch: boolean;
  lastStopReason?: string;
  usageDurationMs?: number;
}

function recordLiveSettlement(
  ctx: BatchApplyContext,
  eventTs: number | undefined,
  stopReason: string | undefined,
): void {
  const { state, session, nodeId, sessionId, nowMs, opts } = ctx;
  if (!session || session.archived) return;
  ctx.settledLiveThisBatch = true;
  bumpDiffRevision(state, session.hostId || nodeId, session.cwd);
  if (
    sessionId !== state.activeSessionId &&
    !isCancelledStopReason(stopReason)
  ) {
    session.unread = true;
    const ts = eventTs && eventTs > 0 ? eventTs : nowMs;
    (session as { updatedAtMs?: number }).updatedAtMs = ts;
    session.updatedLabel = formatRelativeTime(ts, ts);
  }
  if (session.hostId && session.cwd) {
    opts?.onGitRefresh?.(session.hostId, session.cwd, sessionId);
  }
}

function applyUserMessageEvent(
  ctx: BatchApplyContext,
  event: MetisUserMessageEvent,
): boolean {
  const { state, sessionId, track, nowMs } = ctx;
  const list = getOrCreateMessageList(state, sessionId);
  const stableId =
    event.subagentRole === "delegated_task"
      ? event.id
        ? `metis-sm-u-${sessionId}-${event.id}`
        : `metis-sm-u-${sessionId}-${event.seq}`
      : (event.id ?? `metis-u-${sessionId}-${event.seq}`);
  const mediaAttachments = normalizeMetisMediaAttachments(
    event.attachments,
    stableId,
  );
  const contentParts =
    event.contentParts && event.contentParts.length > 0
      ? event.contentParts.map((part) => ({ ...part }))
      : undefined;
  if (!event.text && mediaAttachments.length === 0 && !contentParts?.length)
    return false;
  const eventTs = event.timestampMs > 0 ? event.timestampMs : undefined;
  const ts = eventTs ?? nowMs;

  if (event.subagentRole === "delegated_task" && event.isChunk) {
    const tail = list[list.length - 1];
    if (
      tail &&
      tail.role === "user" &&
      !tail.systemContext &&
      (event.id
        ? tail.id === stableId
        : tail.id.startsWith(`metis-sm-u-${sessionId}-`))
    ) {
      if (track.turnStartTs === undefined) {
        track.turnStartTs = ts;
      }
      tail.content += event.text;
      if (mediaAttachments.length > 0) {
        tail.mediaAttachments = [
          ...(tail.mediaAttachments ?? []),
          ...mediaAttachments,
        ];
      }
      return true;
    }
    if (event.id) {
      const existingMsg = list.find(
        (m) => m.id === stableId && m.role === "user",
      );
      if (existingMsg) {
        if (track.turnStartTs === undefined) {
          track.turnStartTs = ts;
        }
        existingMsg.content += event.text;
        return true;
      }
    }
    settleStreamingAssistants(list, eventTs, track);
    settleRunningToolTree(list, { terminalStatus: "done", nowMs: ts });
    track.turnStartTs = ts;
    track.lastTextBlockMessageId = undefined;
    track.lastReasoningBlockMessageId = undefined;
    list.push({
      id: stableId,
      seq: nextSeqFor(list),
      role: "user",
      content: event.text,
      ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
      ...(contentParts ? { contentParts } : {}),
      timestamp: formatClockTime(ts),
      createdAt: ts,
      ...(event.mode !== undefined ? { mode: event.mode } : {}),
    });
    return true;
  }

  if (list.some((m) => m.id === stableId)) return false;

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
    if (
      optimisticMatchesAuthoritative(candidate, {
        content: event.text,
        ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
        ...(contentParts ? { contentParts } : {}),
      })
    ) {
      const priorMessages = list.slice(0, i);
      settleStreamingAssistants(priorMessages, eventTs, track);
      settleRunningToolTree(priorMessages, {
        terminalStatus: "done",
        nowMs: ts,
      });
      track.turnStartTs = eventTs ?? candidate.createdAt ?? nowMs;
      track.lastTextBlockMessageId = undefined;
      track.lastReasoningBlockMessageId = undefined;
      candidate.renderKey = candidate.renderKey ?? candidate.id;
      candidate.id = stableId;
      candidate.createdAt = ts;
      candidate.timestamp = formatClockTime(ts);
      if (event.mode !== undefined) candidate.mode = event.mode;
      const mergedMedia = mergeOptimisticMediaAttachments(
        candidate.mediaAttachments,
        mediaAttachments.length > 0 ? mediaAttachments : undefined,
      );
      if (mergedMedia && mergedMedia.length > 0) {
        candidate.mediaAttachments = mergedMedia;
      }
      const mergedParts = mergeOptimisticContentParts(
        candidate.contentParts,
        contentParts,
      );
      if (mergedParts && mergedParts.length > 0) {
        candidate.contentParts = mergedParts;
      }
      const pendingCursor =
        (event.id ? track.pendingCursorByMessageId.get(event.id) : undefined) ??
        track.pendingCursorByMessageId.get(stableId);
      if (pendingCursor) {
        candidate.cursorId = pendingCursor;
        if (event.id) track.pendingCursorByMessageId.delete(event.id);
        track.pendingCursorByMessageId.delete(stableId);
      }
      return true;
    }
    break;
  }

  settleStreamingAssistants(list, eventTs, track);
  settleRunningToolTree(list, { terminalStatus: "done", nowMs: ts });
  track.turnStartTs = ts;
  track.lastTextBlockMessageId = undefined;
  track.lastReasoningBlockMessageId = undefined;

  const pendingCursor =
    (event.id ? track.pendingCursorByMessageId.get(event.id) : undefined) ??
    track.pendingCursorByMessageId.get(stableId);
  if (pendingCursor) {
    if (event.id) track.pendingCursorByMessageId.delete(event.id);
    track.pendingCursorByMessageId.delete(stableId);
  }

  list.push({
    id: stableId,
    seq: nextSeqFor(list),
    role: "user",
    content: event.text,
    ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
    ...(contentParts ? { contentParts } : {}),
    timestamp: formatClockTime(ts),
    createdAt: ts,
    ...(event.mode !== undefined ? { mode: event.mode } : {}),
    ...(pendingCursor ? { cursorId: pendingCursor } : {}),
  });
  return true;
}

function applyAssistantDeltaEvent(
  ctx: BatchApplyContext,
  event: MetisAssistantDeltaEvent,
): boolean {
  if (!event.text) return false;
  if (event.text.trim().length === 0) {
    const list = ctx.state.messagesBySession[ctx.sessionId];
    const tail = list?.[list.length - 1];
    if (!isAssistantTurnMessage(tail) || !tail.streaming) {
      return false;
    }
    let changed = false;
    if (event.messageId) {
      if (recordMergedMessageId(tail, event.messageId)) {
        changed = true;
      }
      const pendingCursor = ctx.track.pendingCursorByMessageId.get(
        event.messageId,
      );
      if (pendingCursor) {
        tail.cursorId = pendingCursor;
        ctx.track.pendingCursorByMessageId.delete(event.messageId);
        changed = true;
      }
    }
    const tailBlock = tail.blocks?.[tail.blocks.length - 1];
    const isDistinctMessage = Boolean(
      ctx.track.lastTextBlockMessageId &&
        event.messageId &&
        ctx.track.lastTextBlockMessageId !== event.messageId,
    );
    if (
      tailBlock?.kind === "text" &&
      tailBlock.text.trim().length > 0 &&
      !isDistinctMessage
    ) {
      appendDeltaBlock(tail, "text", event.text, ctx.track, event.messageId);
      changed = true;
    }
    return changed;
  }
  const target = ensureStreamingAssistantMessage(
    ctx.state,
    ctx.sessionId,
    ctx.track,
    {
      messageId: event.messageId,
      seq: event.seq,
      timestampMs: event.timestampMs,
      nowMs: ctx.nowMs,
    },
  );
  appendDeltaBlock(target, "text", event.text, ctx.track, event.messageId);
  if (target.blocks && target.blocks.length > 1) {
    settlePriorNonSubagentTools(
      target,
      target.blocks.length - 1,
      event.timestampMs > 0 ? event.timestampMs : ctx.nowMs,
    );
  }
  if (
    ctx.session &&
    !ctx.session.archived &&
    !ctx.opts?.suppressRunningState
  ) {
    ctx.session.status = "running";
  }
  return true;
}

function applyThinkingDeltaEvent(
  ctx: BatchApplyContext,
  event: MetisThinkingDeltaEvent,
): boolean {
  if (!event.text) return false;
  if (event.text.trim().length === 0) {
    const list = ctx.state.messagesBySession[ctx.sessionId];
    const tail = list?.[list.length - 1];
    if (!isAssistantTurnMessage(tail) || !tail.streaming) {
      return false;
    }
    let changed = false;
    if (event.messageId) {
      if (recordMergedMessageId(tail, event.messageId)) {
        changed = true;
      }
      const pendingCursor = ctx.track.pendingCursorByMessageId.get(
        event.messageId,
      );
      if (pendingCursor) {
        tail.cursorId = pendingCursor;
        ctx.track.pendingCursorByMessageId.delete(event.messageId);
        changed = true;
      }
    }
    const tailBlock = tail.blocks?.[tail.blocks.length - 1];
    const isDistinctMessage = Boolean(
      ctx.track.lastReasoningBlockMessageId &&
        event.messageId &&
        ctx.track.lastReasoningBlockMessageId !== event.messageId,
    );
    if (
      tailBlock?.kind === "reasoning" &&
      tailBlock.text.trim().length > 0 &&
      !isDistinctMessage
    ) {
      appendDeltaBlock(
        tail,
        "reasoning",
        event.text,
        ctx.track,
        event.messageId,
      );
      changed = true;
    }
    return changed;
  }
  const target = ensureStreamingAssistantMessage(
    ctx.state,
    ctx.sessionId,
    ctx.track,
    {
      messageId: event.messageId,
      seq: event.seq,
      timestampMs: event.timestampMs,
      nowMs: ctx.nowMs,
    },
  );
  appendDeltaBlock(target, "reasoning", event.text, ctx.track, event.messageId);
  if (
    ctx.session &&
    !ctx.session.archived &&
    !ctx.opts?.suppressRunningState
  ) {
    ctx.session.status = "running";
  }
  return true;
}

function applyAssistantMessageEvent(
  ctx: BatchApplyContext,
  event: MetisAssistantMessageEvent,
): boolean {
  const { state, sessionId, track, nowMs } = ctx;
  const list = getOrCreateMessageList(state, sessionId);
  const eventTs = event.timestampMs > 0 ? event.timestampMs : undefined;
  const ts = eventTs ?? nowMs;

  if (event.subagentRole === "child_reply") {
    if (!event.text) return false;
    const target = ensureStreamingAssistantMessage(state, sessionId, track, {
      seq: event.seq,
      timestampMs: event.timestampMs,
      nowMs,
    });
    const replyKey = event.id
      ? `metis-sm-a-${sessionId}-${event.id}`
      : undefined;
    if (replyKey && target.mergedIds?.includes(replyKey)) {
      return false;
    }
    appendDeltaBlock(target, "text", event.text, track, replyKey);
    if (event.text.trim().length > 0 && target.blocks && target.blocks.length > 1) {
      settlePriorNonSubagentTools(target, target.blocks.length - 1, ts);
    }
    if (replyKey) {
      recordMergedMessageId(target, replyKey);
    }
    return true;
  }

  const stableId = event.id ?? `metis-a-${sessionId}-${event.seq}`;
  let target: MessageItem | undefined;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg) continue;
    if (msg.role === "user") break;
    if (
      isAssistantTurnMessage(msg) &&
      (msg.id === stableId || (event.id && msg.mergedIds?.includes(event.id)))
    ) {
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
      recordMergedMessageId(target, event.id);
      target.id = event.id;
    }
    const blocks: AssistantBlock[] = target.blocks ? [...target.blocks] : [];
    if (event.thinking !== undefined) {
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
      target.thinking = collectBlockReasoning(blocks) ?? event.thinking;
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
      const tailBlock = blocks[blocks.length - 1];
      if (tailBlock?.kind === "text") {
        blocks[blocks.length - 1] = { kind: "text", text: event.text };
      } else {
        blocks.push({ kind: "text", text: event.text });
      }
      target.content = collectBlockText(blocks);
    }
    target.blocks = blocks;
    if (event.text.trim().length > 0 && blocks.length > 1) {
      settlePriorNonSubagentTools(target, blocks.length - 1, ts);
    }
    if (event.turnNumber !== undefined) target.turnNumber = event.turnNumber;
    const pendingCursor =
      (event.id ? track.pendingCursorByMessageId.get(event.id) : undefined) ??
      track.pendingCursorByMessageId.get(stableId);
    if (pendingCursor) {
      target.cursorId = pendingCursor;
      if (event.id) track.pendingCursorByMessageId.delete(event.id);
      track.pendingCursorByMessageId.delete(stableId);
    }
    target.streaming = false;
    track.lastTextBlockMessageId = undefined;
    track.lastReasoningBlockMessageId = undefined;
    if (
      eventTs !== undefined &&
      target.startedAt !== undefined &&
      eventTs >= target.startedAt
    ) {
      target.elapsedMs = Math.max(0, Math.round(eventTs - target.startedAt));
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
  const pendingCursor =
    (event.id ? track.pendingCursorByMessageId.get(event.id) : undefined) ??
    track.pendingCursorByMessageId.get(stableId);
  if (pendingCursor) {
    if (event.id) track.pendingCursorByMessageId.delete(event.id);
    track.pendingCursorByMessageId.delete(stableId);
  }
  track.lastTextBlockMessageId = undefined;
  track.lastReasoningBlockMessageId = undefined;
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
    ...(pendingCursor ? { cursorId: pendingCursor } : {}),
    streaming: false,
  });
  return true;
}

function applyToolCallEvent(
  ctx: BatchApplyContext,
  event: MetisToolCallEvent,
): boolean {
  const { state, session, nodeId, sessionId, track, nowMs, isHistoricalReplay } =
    ctx;
  const knownMcpServers = collectDesktopKnownMcpServers(state, nodeId, session);
  const hashedBuiltinMcpServers =
    event.protocol === "acp" &&
    extractAcpDriverId(sessionId, session?.provider) === "agy"
      ? BUILTIN_KNOWN_MCP_SERVERS
      : undefined;
  const list = getOrCreateMessageList(state, sessionId);
  const found = findMessageWithToolCall(list, event.callId);

  const normalizedOriginChildId = event.originChildSessionId
    ? toChildSessionId(
        event.originChildSessionId,
        sessionId,
        session?.provider,
        event.protocol,
      )
    : undefined;
  const explicitOriginChildId =
    normalizedOriginChildId && normalizedOriginChildId !== sessionId
      ? normalizedOriginChildId
      : undefined;

  const effectiveHintName =
    str(event.name) && str(event.name) !== "tool"
      ? str(event.name)
      : found?.existingTool?.name;
  const effectiveHintMcpServer =
    str(event.mcpServer) ?? found?.existingTool?.mcpServer;
  const effectiveHintMcpTool =
    str(event.mcpTool) ?? found?.existingTool?.mcpTool;
  const effectiveHintMcpToolLower = effectiveHintMcpTool?.trim().toLowerCase();
  const isMetisDelegationToolHint = Boolean(
    (isMetisAgentsMcpServer(effectiveHintMcpServer) &&
      (effectiveHintMcpToolLower === "agent_spawn" ||
        effectiveHintMcpToolLower === "agent_send")) ||
      ((!effectiveHintMcpServer || isMetisAgentsMcpServer(effectiveHintMcpServer)) &&
        effectiveHintName &&
        /(?:^|[:/._-])(agent_spawn|agent_send)$/i.test(effectiveHintName.trim())),
  );
  const resolveToolChildSessionId = (rawId: string | undefined): string | undefined => {
    const trimmed = str(rawId);
    if (!trimmed) return undefined;
    if (
      isMetisDelegationToolHint ||
      state.sessions.some((s) => s.id === trimmed) ||
      session?.subagentChildren?.some((c) => c.id === trimmed)
    ) {
      return trimmed;
    }
    return toChildSessionId(
      trimmed,
      sessionId,
      session?.provider,
      event.protocol,
    );
  };

  const normalizedDelegatedChildId = resolveToolChildSessionId(
    event.delegatedChildSessionId,
  );
  const normalizedLegacyChildId = resolveToolChildSessionId(
    event.childSessionId,
  );

  const isUpdatingExistingDelegation = Boolean(
    found?.existingTool &&
      !explicitOriginChildId &&
      (found.existingTool.toolKind === "subagent" ||
        Boolean(found.existingTool.delegatedChildSessionId) ||
        Boolean(
          found.existingTool.subagentSessionId &&
            !found.existingTool.originChildSessionId,
        )),
  );

  const effectiveOriginChildId: string | undefined =
    explicitOriginChildId ??
    (!normalizedDelegatedChildId &&
    !event.isSubagent &&
    !isUpdatingExistingDelegation &&
    normalizedLegacyChildId &&
    normalizedLegacyChildId !== sessionId
      ? normalizedLegacyChildId
      : undefined);

  const effectiveParentToolCallId =
    str(event.parentToolCallId) ?? track.nestedParentByCallId.get(event.callId);

  const eventTs = event.timestampMs > 0 ? event.timestampMs : nowMs;
  const eventStartedAtMs =
    typeof event.startedAtMs === "number" &&
    Number.isFinite(event.startedAtMs) &&
    event.startedAtMs > 0
      ? event.startedAtMs
      : undefined;

  // Check whether this tool call belongs inside a parent delegation / nested parent tool call
  // rather than being appended as a flat row in parent `{ kind: "tools" }`.
  const parentMatch =
    !found && (effectiveOriginChildId || effectiveParentToolCallId)
      ? findParentDelegationToolCall(list, {
          ...(effectiveOriginChildId
            ? { originChildId: effectiveOriginChildId }
            : {}),
          ...(effectiveParentToolCallId
            ? { parentToolCallId: effectiveParentToolCallId }
            : {}),
        })
      : null;

  const shouldRouteIntoParent = Boolean(
    !found && (effectiveOriginChildId || parentMatch),
  );

  if (shouldRouteIntoParent) {
    const incomingName = str(event.name);
    const incomingSummary = str(event.summary);
    const childName = incomingName ?? incomingSummary ?? "tool";
    const childSummary = incomingSummary ?? childName;

    const childInputPreview =
      event.inputPreview ?? formatToolPreview(event.rawInput);
    const childOutputPreview =
      event.outputPreview ?? formatToolPreview(event.rawOutput);
    const childOutputTail =
      typeof event.outputTail === "string" && event.outputTail.length > 0
        ? event.outputTail
        : undefined;

    let parentLocated = parentMatch?.located ?? null;
    let parentMsg: MessageItem;
    let parentTool: ToolCallItem;

    if (parentLocated) {
      parentMsg = parentLocated.message;
      parentTool = parentLocated.existingTool;
    } else {
      const originId = effectiveOriginChildId!;
      const syntheticId = `${SYNTHETIC_SUBAGENT_PREFIX}${originId}`;
      const synthStartedAtMs = earliestValidTimestamp(eventStartedAtMs, eventTs);
      parentMsg = ensureStreamingAssistantMessage(state, sessionId, track, {
        seq: event.seq,
        timestampMs: event.timestampMs,
        nowMs,
      });
      parentTool = {
        id: syntheticId,
        name: "subagent",
        toolKind: "subagent",
        delegatedChildSessionId: originId,
        subagentSessionId: originId,
        status: "running",
        durationMs: 0,
        ...(synthStartedAtMs !== undefined
          ? { startedAtMs: synthStartedAtMs }
          : {}),
        summary: SYNTHETIC_SUBAGENT_SUMMARY,
      };
    }

    const prevParentKey = progressKeyForParent(parentTool);
    const boundDelegatedChildId =
      parentTool.delegatedChildSessionId ??
      (parentMatch?.matchedBy === "parentToolCallId"
        ? effectiveOriginChildId
        : undefined);
    const nextParentKey = boundDelegatedChildId
      ? `child:${boundDelegatedChildId}`
      : prevParentKey;
    migrateProgressStepMap(track, prevParentKey, nextParentKey);

    const prevChildStatus =
      track.subagentStepStatusesByParent.get(nextParentKey)?.get(event.callId) ??
      parentTool.subagentProgress?.recentSteps.find((s) => s.id === event.callId)
        ?.status;
    const prevNestedTool = parentTool.nestedToolCalls?.find(
      (t) => t.id === event.callId,
    );

    const childStartedAtMs = earliestValidTimestamp(
      prevNestedTool?.startedAtMs,
      eventStartedAtMs,
      track.toolStartedAt.get(event.callId),
      eventTs,
    );
    let childDurationMs = event.durationMs;
    if (event.status === "running") {
      if (childStartedAtMs !== undefined) {
        const trackedStart = track.toolStartedAt.get(event.callId);
        if (trackedStart === undefined || childStartedAtMs < trackedStart) {
          track.toolStartedAt.set(event.callId, childStartedAtMs);
        }
      }
    } else if (childDurationMs === undefined) {
      const started = earliestValidTimestamp(
        prevNestedTool?.startedAtMs,
        eventStartedAtMs,
        track.toolStartedAt.get(event.callId),
      );
      if (started !== undefined) {
        childDurationMs = Math.max(0, eventTs - started);
        track.toolStartedAt.delete(event.callId);
      }
    } else {
      track.toolStartedAt.delete(event.callId);
    }

    const childEnriched = enrichToolCallFields({
      name: childName,
      toolKind: str(event.toolKind),
      status: event.status,
      summary: childSummary,
      ...(event.brief ? { brief: event.brief } : {}),
      isSubagent: false,
      ...(effectiveOriginChildId
        ? { originChildSessionId: effectiveOriginChildId }
        : {}),
      ...(effectiveParentToolCallId
        ? { parentToolCallId: effectiveParentToolCallId }
        : {}),
      rawInput: event.rawInput,
      rawOutput: event.rawOutput,
      inputPreview: childInputPreview,
      outputPreview: childOutputPreview,
      ...(childOutputTail !== undefined ? { outputTail: childOutputTail } : {}),
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
      locations: event.locations,
      diff: event.diff,
      viewPayload: event.viewPayload,
      command: event.command,
      mcpServer: event.mcpServer,
      mcpTool: event.mcpTool,
      ...(event.mcpSemanticKind
        ? { mcpSemanticKind: event.mcpSemanticKind }
        : {}),
      knownMcpServers,
      ...(hashedBuiltinMcpServers ? { hashedBuiltinMcpServers } : {}),
      existing: prevNestedTool,
    });

    const childBrief =
      childEnriched.brief ??
      (childEnriched.viewPayload?.kind === "execute"
        ? childEnriched.viewPayload.brief
        : undefined) ??
      extractToolBrief({
        explicitBrief: event.brief,
        structuredInput: parseInputRecord(event.rawInput) ?? undefined,
        summary: childSummary,
        command: childEnriched.command,
        name: childName,
        ...(childEnriched.mcpServer
          ? { mcpServer: childEnriched.mcpServer }
          : {}),
        ...(childEnriched.mcpTool ? { mcpTool: childEnriched.mcpTool } : {}),
      }) ??
      prevNestedTool?.brief;

    const childWorkIdentity = {
      name: childName,
      ...(childEnriched.mcpServer ? { mcpServer: childEnriched.mcpServer } : {}),
      ...(childEnriched.mcpTool ? { mcpTool: childEnriched.mcpTool } : {}),
      ...(childEnriched.viewPayload
        ? { viewPayload: childEnriched.viewPayload }
        : {}),
      ...(childInputPreview ? { inputPreview: childInputPreview } : {}),
    };

    const stepPreview: SubagentStepPreview = {
      id: event.callId,
      name: childName,
      toolKind: childEnriched.toolKind,
      summary: isBuiltinMetisWorkTool(childWorkIdentity)
        ? formatBuiltinMetisWorkStepSummary(childWorkIdentity)
        : (childBrief ??
            (!isGenericToolSummary(
              childSummary,
              childName,
              childEnriched.mcpServer,
              childEnriched.mcpTool,
            )
              ? childSummary
              : formatToolDisplayName({
                  name: childName,
                  ...(childEnriched.mcpServer
                    ? { mcpServer: childEnriched.mcpServer }
                    : {}),
                  ...(childEnriched.mcpTool
                    ? { mcpTool: childEnriched.mcpTool }
                    : {}),
                }))),
      status: event.status,
      ...(childDurationMs !== undefined ? { durationMs: childDurationMs } : {}),
      ...(childEnriched.mcpServer
        ? { mcpServer: childEnriched.mcpServer }
        : {}),
      ...(childEnriched.mcpTool ? { mcpTool: childEnriched.mcpTool } : {}),
    };
    const nextProgress = mergeStepIntoSubagentProgress(
      track,
      nextParentKey,
      parentTool.subagentProgress,
      stepPreview,
      eventTs,
    );
    const mergedStep = nextProgress.recentSteps.find(
      (s) => s.id === event.callId,
    );

    if (effectiveParentToolCallId) {
      track.nestedParentByCallId.set(event.callId, parentTool.id);
    }
    const childToolItem: ToolCallItem = {
      id: event.callId,
      name: childName,
      summary: childSummary,
      ...(childBrief !== undefined ? { brief: childBrief } : {}),
      ...(childStartedAtMs !== undefined
        ? { startedAtMs: childStartedAtMs }
        : {}),
      status: event.status,
      durationMs: childDurationMs ?? 0,
      ...(childInputPreview !== undefined
        ? { inputPreview: childInputPreview }
        : {}),
      ...(childOutputPreview !== undefined
        ? { outputPreview: childOutputPreview }
        : {}),
      ...(childOutputTail !== undefined
        ? { outputTail: childOutputTail }
        : prevNestedTool?.outputTail !== undefined
          ? { outputTail: prevNestedTool.outputTail }
          : {}),
      ...(event.status === "running" && event.streaming === true
        ? { streaming: true }
        : {}),
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
      toolKind: childEnriched.toolKind,
      ...(childEnriched.locations
        ? { locations: childEnriched.locations }
        : {}),
      ...(childEnriched.diff ? { diff: childEnriched.diff } : {}),
      ...(childEnriched.viewPayload
        ? { viewPayload: childEnriched.viewPayload }
        : {}),
      ...(childEnriched.command ? { command: childEnriched.command } : {}),
      ...(childEnriched.mcpServer
        ? { mcpServer: childEnriched.mcpServer }
        : {}),
      ...(childEnriched.mcpTool ? { mcpTool: childEnriched.mcpTool } : {}),
      ...(childEnriched.mcpSemanticKind
        ? { mcpSemanticKind: childEnriched.mcpSemanticKind }
        : {}),
      ...(childEnriched.parentToolCallId
        ? { parentToolCallId: childEnriched.parentToolCallId }
        : {}),
      ...(childEnriched.originChildSessionId
        ? { originChildSessionId: childEnriched.originChildSessionId }
        : {}),
    };
    const nextNested = mergeNestedToolCall(
      parentTool.nestedToolCalls,
      childToolItem,
    );

    const updatedParent: ToolCallItem = {
      ...parentTool,
      ...(boundDelegatedChildId
        ? {
            delegatedChildSessionId: boundDelegatedChildId,
            subagentSessionId: boundDelegatedChildId,
          }
        : {}),
      subagentProgress: nextProgress,
      ...(nextNested ? { nestedToolCalls: nextNested } : {}),
    };

    writeToolToMessage(
      parentMsg,
      updatedParent,
      track,
      parentLocated
        ? {
            blockIdx: parentLocated.blockIdx,
            toolIdx: parentLocated.toolIdx,
          }
        : undefined,
    );

    const newlyCompleted = event.status === "done" && prevChildStatus !== "done";
    const resolvedChildKind =
      mergedStep?.toolKind ?? prevNestedTool?.toolKind ?? childEnriched.toolKind;
    const resolvedChildName =
      mergedStep?.name ?? prevNestedTool?.name ?? childName;
    const resolvedChildMcpServer =
      childEnriched.mcpServer ?? prevNestedTool?.mcpServer;
    const resolvedChildMcpTool =
      childEnriched.mcpTool ?? prevNestedTool?.mcpTool;
    const resolvedChildMcpSemanticKind =
      childEnriched.mcpSemanticKind ?? prevNestedTool?.mcpSemanticKind;
    if (
      !isHistoricalReplay &&
      newlyCompleted &&
      isFileModifyingToolName(resolvedChildName, resolvedChildKind, {
        ...(resolvedChildMcpServer ? { mcpServer: resolvedChildMcpServer } : {}),
        ...(resolvedChildMcpTool ? { mcpTool: resolvedChildMcpTool } : {}),
        ...(resolvedChildMcpSemanticKind
          ? { mcpSemanticKind: resolvedChildMcpSemanticKind }
          : {}),
      })
    ) {
      bumpDiffRevision(state, session?.hostId || nodeId, session?.cwd);
    }

    if (
      event.status === "running" &&
      session &&
      !session.archived &&
      !ctx.opts?.suppressRunningState
    ) {
      session.status = "running";
    }
    return true;
  }

  const effectiveDelegatedChildId =
    normalizedDelegatedChildId ??
    (event.isSubagent || isUpdatingExistingDelegation
      ? normalizedLegacyChildId
      : undefined) ??
    found?.existingTool?.delegatedChildSessionId;

  const isGenuineDelegation = Boolean(
    effectiveDelegatedChildId || event.isSubagent === true,
  );

  // If a synthetic `subagent:<childId>` placeholder was created earlier before the
  // real delegation call arrived (or bound its childSessionId), upgrade/merge in-place
  // so there are never duplicate delegation cards for the same child.
  const syntheticId = effectiveDelegatedChildId
    ? `${SYNTHETIC_SUBAGENT_PREFIX}${effectiveDelegatedChildId}`
    : undefined;
  const syntheticLocated =
    isGenuineDelegation && syntheticId && syntheticId !== event.callId
      ? findMessageWithToolCall(list, syntheticId)
      : null;

  const upgradingSyntheticInPlace = Boolean(!found && syntheticLocated);
  const primaryLocated = found ?? syntheticLocated;
  const target =
    primaryLocated?.message ??
    ensureStreamingAssistantMessage(state, sessionId, track, {
      seq: event.seq,
      timestampMs: event.timestampMs,
      nowMs,
    });
  const existing = primaryLocated?.existingTool;

  const incomingName = str(event.name);
  const incomingSummary = str(event.summary);
  const name = upgradingSyntheticInPlace
    ? (incomingName && incomingName !== "tool"
        ? incomingName
        : incomingSummary ?? existing?.name ?? "subagent")
    : existing
      ? incomingName && incomingName !== "tool"
        ? incomingName
        : existing.name && existing.name !== "tool"
          ? existing.name
          : (incomingSummary ?? existing.name ?? "tool")
      : (incomingName ?? incomingSummary ?? "tool");

  const subagentSummary = formatSubagentToolSummary(
    name,
    event.rawInput,
    isGenuineDelegation,
  );
  let summary: string;
  if (subagentSummary) {
    summary = subagentSummary;
  } else if (upgradingSyntheticInPlace) {
    summary = incomingSummary ?? name;
  } else if (existing) {
    if (
      incomingSummary &&
      (existing.summary === SYNTHETIC_SUBAGENT_SUMMARY ||
        isGenericToolSummary(
          existing.summary,
          existing.name,
          existing.mcpServer,
          existing.mcpTool,
        ) ||
        !isGenericToolSummary(
          incomingSummary,
          name,
          event.mcpServer ?? existing.mcpServer,
          event.mcpTool ?? existing.mcpTool,
        ))
    ) {
      summary = incomingSummary;
    } else {
      summary = existing.summary || incomingSummary || name;
    }
  } else {
    summary = incomingSummary ?? name;
  }

  const startedAtMs = earliestValidTimestamp(
    existing?.startedAtMs,
    found && syntheticLocated ? syntheticLocated.existingTool.startedAtMs : undefined,
    eventStartedAtMs,
    track.toolStartedAt.get(event.callId),
    eventTs,
  );
  let durationMs = event.durationMs ?? existing?.durationMs ?? 0;
  if (event.status === "running") {
    if (startedAtMs !== undefined) {
      const trackedStart = track.toolStartedAt.get(event.callId);
      if (trackedStart === undefined || startedAtMs < trackedStart) {
        track.toolStartedAt.set(event.callId, startedAtMs);
      }
    }
  } else if (event.durationMs === undefined) {
    const started = earliestValidTimestamp(
      existing?.startedAtMs,
      eventStartedAtMs,
      track.toolStartedAt.get(event.callId),
    );
    if (started !== undefined) {
      durationMs = Math.max(0, eventTs - started);
      track.toolStartedAt.delete(event.callId);
    }
  } else {
    track.toolStartedAt.delete(event.callId);
  }

  const inputPreview =
    event.inputPreview ??
    formatToolPreview(event.rawInput) ??
    existing?.inputPreview;
  const outputPreview =
    event.outputPreview ??
    formatToolPreview(event.rawOutput) ??
    existing?.outputPreview;
  const outputTail =
    typeof event.outputTail === "string" && event.outputTail.length > 0
      ? event.outputTail
      : existing?.outputTail;
  const effectiveExitCode =
    event.exitCode !== undefined ? event.exitCode : existing?.exitCode;

  const enriched = enrichToolCallFields({
    name,
    toolKind: str(event.toolKind),
    status: event.status,
    summary,
    ...(event.brief ? { brief: event.brief } : {}),
    isSubagent: isGenuineDelegation ? true : event.isSubagent,
    ...(effectiveDelegatedChildId
      ? { delegatedChildSessionId: effectiveDelegatedChildId }
      : {}),
    ...(effectiveParentToolCallId
      ? { parentToolCallId: effectiveParentToolCallId }
      : {}),
    rawInput: event.rawInput,
    rawOutput: event.rawOutput,
    inputPreview,
    outputPreview,
    ...(outputTail !== undefined ? { outputTail } : {}),
    ...(effectiveExitCode !== undefined ? { exitCode: effectiveExitCode } : {}),
    locations: event.locations,
    diff: event.diff,
    viewPayload: event.viewPayload,
    command: event.command,
    mcpServer: event.mcpServer,
    mcpTool: event.mcpTool,
    ...(event.mcpSemanticKind
      ? { mcpSemanticKind: event.mcpSemanticKind }
      : {}),
    knownMcpServers,
    ...(hashedBuiltinMcpServers ? { hashedBuiltinMcpServers } : {}),
    existing,
  });

  const brief =
    enriched.brief ??
    (enriched.viewPayload?.kind === "execute"
      ? enriched.viewPayload.brief
      : undefined) ??
    extractToolBrief({
      explicitBrief: event.brief,
      structuredInput: parseInputRecord(event.rawInput) ?? undefined,
      summary,
      command: enriched.command,
      name,
      ...(enriched.mcpServer ? { mcpServer: enriched.mcpServer } : {}),
      ...(enriched.mcpTool ? { mcpTool: enriched.mcpTool } : {}),
    }) ??
    existing?.brief;

  const delegatedChildSessionId =
    enriched.delegatedChildSessionId ?? effectiveDelegatedChildId;
  const subagentSessionId =
    delegatedChildSessionId ?? existing?.subagentSessionId;

  const nextProgressKey = delegatedChildSessionId
    ? `child:${delegatedChildSessionId}`
    : `call:${event.callId}`;
  if (existing) {
    migrateProgressStepMap(track, progressKeyForParent(existing), nextProgressKey);
  }
  if (syntheticLocated && found) {
    migrateProgressStepMap(
      track,
      progressKeyForParent(syntheticLocated.existingTool),
      nextProgressKey,
    );
  }

  const absorbedProgress =
    found && syntheticLocated
      ? mergeProgressSummaries(
          track,
          nextProgressKey,
          existing?.subagentProgress,
          syntheticLocated.existingTool.subagentProgress,
        )
      : existing?.subagentProgress;

  let absorbedNested = existing?.nestedToolCalls;
  if (found && syntheticLocated?.existingTool.nestedToolCalls) {
    for (const nestedItem of syntheticLocated.existingTool.nestedToolCalls) {
      absorbedNested = mergeNestedToolCall(absorbedNested, nestedItem);
    }
  }

  const isToolStreaming =
    event.status === "running"
      ? event.streaming !== undefined
        ? event.streaming === true
        : existing?.streaming === true
      : false;
  const baseExisting: Partial<ToolCallItem> = existing ? { ...existing } : {};
  delete baseExisting.streaming;

  const nextTool: ToolCallItem = {
    ...baseExisting,
    id: event.callId,
    name,
    summary,
    ...(brief !== undefined ? { brief } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    status: event.status,
    durationMs,
    toolKind: enriched.toolKind,
    ...(inputPreview !== undefined ? { inputPreview } : {}),
    ...(outputPreview !== undefined ? { outputPreview } : {}),
    ...(outputTail !== undefined ? { outputTail } : {}),
    ...(isToolStreaming ? { streaming: true } : {}),
    ...(effectiveExitCode !== undefined ? { exitCode: effectiveExitCode } : {}),
    ...(enriched.locations ? { locations: enriched.locations } : {}),
    ...(enriched.diff ? { diff: enriched.diff } : {}),
    ...(enriched.viewPayload ? { viewPayload: enriched.viewPayload } : {}),
    ...(enriched.command ? { command: enriched.command } : {}),
    ...(enriched.mcpServer ? { mcpServer: enriched.mcpServer } : {}),
    ...(enriched.mcpTool ? { mcpTool: enriched.mcpTool } : {}),
    ...(enriched.mcpSemanticKind
      ? { mcpSemanticKind: enriched.mcpSemanticKind }
      : {}),
    ...(enriched.parentToolCallId
      ? { parentToolCallId: enriched.parentToolCallId }
      : {}),
    ...(delegatedChildSessionId !== undefined
      ? { delegatedChildSessionId }
      : {}),
    ...(subagentSessionId !== undefined ? { subagentSessionId } : {}),
    ...(absorbedProgress ? { subagentProgress: absorbedProgress } : {}),
    ...(absorbedNested ? { nestedToolCalls: absorbedNested } : {}),
  };

  writeToolToMessage(
    target,
    nextTool,
    track,
    primaryLocated
      ? {
          blockIdx: primaryLocated.blockIdx,
          toolIdx: primaryLocated.toolIdx,
          ...(upgradingSyntheticInPlace && syntheticId
            ? { previousId: syntheticId }
            : {}),
        }
      : undefined,
  );

  // Scenario 2b: real delegation existed earlier without childId, then a synthetic
  // placeholder was created, and now the real delegation bound childId — remove synthetic duplicate.
  if (found && syntheticLocated && syntheticId) {
    removeToolFromMessage(syntheticLocated.message, syntheticId);
  }

  const newlyCompleted =
    event.status === "done" && existing?.status !== "done";
  if (
    !isHistoricalReplay &&
    newlyCompleted &&
    isFileModifyingToolName(nextTool.name, enriched.toolKind, {
      ...(enriched.mcpServer ? { mcpServer: enriched.mcpServer } : {}),
      ...(enriched.mcpTool ? { mcpTool: enriched.mcpTool } : {}),
      ...(enriched.mcpSemanticKind
        ? { mcpSemanticKind: enriched.mcpSemanticKind }
        : {}),
    })
  ) {
    bumpDiffRevision(state, session?.hostId || nodeId, session?.cwd);
  }

  if (
    event.status === "running" &&
    session &&
    !session.archived &&
    !ctx.opts?.suppressRunningState
  ) {
    session.status = "running";
  }
  return true;
}

function applyPermissionRequestEvent(
  ctx: BatchApplyContext,
  event: MetisPermissionRequestEvent,
): boolean {
  const { state, session, nodeId, sessionId, opts } = ctx;
  const host = state.hosts.find((h) => h.id === nodeId);
  const toolName = event.toolName ?? event.title ?? "command";
  const command = event.command ?? event.title ?? toolName;
  if (Array.isArray(event.options) && event.options.length > 0) {
    opts?.onPermissionOptions?.(event.requestId, event.options);
  }
  const isStrict = event.strict === true;
  const approval: PendingApproval = {
    id: event.requestId,
    sessionId,
    hostName: session?.hostName ?? host?.name ?? nodeId,
    cwd: session?.cwd ?? "",
    toolName,
    command,
    riskLevel: event.risk === "high" || isStrict ? "destructive" : "write",
    reason: event.title ?? `请求执行 ${toolName}`,
    ...(isStrict ? { strict: true } : {}),
    ...(event.capability ? { capability: event.capability } : {}),
    ...(event.diffPreview ? { diffPreview: event.diffPreview } : {}),
  };
  state.pendingApprovalsBySession[sessionId] = approval;
  ctx.permissionRequestedThisBatch = true;
  if (session && !session.archived) {
    session.status = "approval";
  }
  return true;
}

function applyPermissionResolvedEvent(
  ctx: BatchApplyContext,
  event: MetisPermissionResolvedEvent,
): boolean {
  const { state, session, sessionId, opts } = ctx;
  let changed = false;
  const existing = state.pendingApprovalsBySession[sessionId];
  opts?.onPermissionCleared?.(event.requestId);
  if (existing && existing.id === event.requestId) {
    delete state.pendingApprovalsBySession[sessionId];
    ctx.permissionRequestedThisBatch = false;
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
      : ctx.opts?.suppressRunningState
        ? "idle"
        : "running";
    changed = true;
  }
  return changed;
}

function applyCommandReceiptEvent(
  ctx: BatchApplyContext,
  event: MetisCommandReceiptEvent,
): boolean {
  const { state, session, nodeId, sessionId, nowMs } = ctx;
  const list = getOrCreateMessageList(state, sessionId);
  const host = state.hosts.find((h) => h.id === nodeId);
  const ts = event.timestampMs > 0 ? event.timestampMs : nowMs;
  const commandName = event.name.trim().replace(/^\/+/, "");
  const rawArgs = (event.commandArgs ?? event.args)?.trim();
  const commandArgs = rawArgs ? rawArgs : undefined;
  const commandCategory =
    event.commandCategory ?? classifySlashCommandCategory(commandName);
  const commandLine = commandArgs
    ? `/${commandName} ${commandArgs}`
    : `/${commandName}`;
  const detail =
    event.text?.trim() ||
    (event.status === "running"
      ? `正在执行 /${commandName}...`
      : `已执行 /${commandName}`);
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
      title: `/${commandName}`,
      detail,
      hostLabel: session?.hostName ?? host?.name ?? "",
      ...(session?.cwd ? { cwd: session.cwd } : {}),
      ...(event.commandId ? { commandId: event.commandId } : {}),
      commandName,
      ...(commandArgs ? { commandArgs } : {}),
      commandCategory,
      commandLine,
    },
  };
  return upsertCommandReceiptMessage(list, msg);
}

function syncAvailableCommands(
  state: DesktopSnapshot,
  nodeId: string,
  sessionId: string,
  commands: readonly SlashCommandDescriptor[],
  opts?: ApplyMetisSessionEventsOptions,
): boolean {
  if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
  const prev = state.commandsBySessionKey[sessionId];
  if (prev && slashCommandsSignature(prev) === slashCommandsSignature(commands)) {
    return false;
  }
  state.commandsBySessionKey[sessionId] = [...commands];
  opts?.onCommandsChanged?.(nodeId, sessionId);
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
      if (
        !session.archived ||
        session.status !== "archived" ||
        session.hostState !== "archived"
      ) {
        session.archived = true;
        session.status = "archived";
        session.hostState = "archived";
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
      if (session.hostState !== patch.state) {
        session.hostState = patch.state;
        changed = true;
      }
      if (patch.state === "running" && session.lastTurnError !== undefined) {
        delete session.lastTurnError;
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
  const modelChanged =
    patch.model !== undefined &&
    session.model !== undefined &&
    session.model.toLowerCase() !== patch.model.toLowerCase();
  if (patch.model !== undefined && session.model !== patch.model) {
    session.model = patch.model;
    changed = true;
  }
  if (patch.effort !== undefined && session.effort !== patch.effort) {
    session.effort = patch.effort;
    changed = true;
  } else if (
    modelChanged &&
    patch.effort === undefined &&
    session.effort !== undefined
  ) {
    session.effort = undefined;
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

function applyStateChangeEvent(
  ctx: BatchApplyContext,
  event: MetisStateChangeEvent,
): boolean {
  const { state, session, sessionId, track, nowMs, isHistoricalReplay } = ctx;
  const eventTs = event.timestampMs > 0 ? event.timestampMs : undefined;
  let changed = false;

  if (event.state === "idle" || event.state === "error") {
    const list = state.messagesBySession[sessionId] ?? [];
    const hadStreaming = list.some(
      (m) => isAssistantTurnMessage(m) && Boolean(m.streaming),
    );
    const wasRunning = Boolean(
      session &&
        !session.archived &&
        (session.status === "running" ||
          session.status === "approval" ||
          hadStreaming),
    );
    if (settleStreamingAssistants(list, eventTs, track)) changed = true;
    if (
      settleRunningToolTree(list, {
        terminalStatus: event.state === "error" ? "error" : "done",
        nowMs: eventTs ?? nowMs,
      })
    ) {
      changed = true;
    }
    if (eventTs !== undefined) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const msg = list[i];
        if (isAssistantTurnMessage(msg)) {
          if (
            msg.elapsedMs === undefined &&
            msg.startedAt !== undefined &&
            eventTs >= msg.startedAt
          ) {
            msg.elapsedMs = Math.max(0, Math.round(eventTs - msg.startedAt));
            changed = true;
          }
          break;
        }
      }
    }
    track.turnStartTs = undefined;
    track.lastTextBlockMessageId = undefined;
    track.lastReasoningBlockMessageId = undefined;
    if (applyStateChangeFields(session, event)) changed = true;
    if (session?.origin === "subagent" && session.parentSessionId) {
      const parentList = state.messagesBySession[session.parentSessionId];
      if (parentList && parentList.length > 0) {
        if (
          settleDelegatedSubagentTool(
            parentList,
            sessionId,
            event.state === "error" ? "error" : "done",
            { nowMs: eventTs ?? nowMs },
          )
        ) {
          changed = true;
        }
      }
    }
    if (!isHistoricalReplay && wasRunning) {
      recordLiveSettlement(ctx, eventTs, ctx.lastStopReason);
      changed = true;
    }
    return changed;
  }

  if (event.state === "running") {
    if (track.turnStartTs === undefined) {
      if (eventTs !== undefined) {
        track.turnStartTs = eventTs;
      } else if (!isHistoricalReplay) {
        track.turnStartTs = nowMs;
      }
    }
    if (ctx.opts?.suppressRunningState) {
      return applyStateChangeFields(session, { ...event, state: undefined }) || changed;
    }
  }

  return applyStateChangeFields(session, event) || changed;
}

function applyUsageEvent(
  ctx: BatchApplyContext,
  event: MetisUsageEvent,
): boolean {
  if (event.stopReason) {
    ctx.lastStopReason = event.stopReason;
  }
  if (event.durationMs !== undefined && event.durationMs > 0) {
    ctx.usageDurationMs = Math.round(event.durationMs);
  }
  if (!ctx.session) return false;
  return applyHostUsageToTelemetry(ctx.session.telemetry, event);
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
  ctx: BatchApplyContext,
  event: MetisTurnCompleteEvent,
): boolean {
  const {
    state,
    session,
    sessionId,
    track,
    isHistoricalReplay,
    isErrorReplay,
  } = ctx;
  if (event.stopReason) {
    ctx.lastStopReason = event.stopReason;
  }
  let changed = false;
  const list = state.messagesBySession[sessionId] ?? [];
  const hadStreaming = list.some(
    (m) => isAssistantTurnMessage(m) && Boolean(m.streaming),
  );
  const wasRunning = Boolean(
    session &&
      !session.archived &&
      (session.status === "running" ||
        session.status === "approval" ||
        hadStreaming),
  );
  const settledStatus: ToolCallItem["status"] = event.error ? "error" : "done";
  const eventTs = event.timestampMs > 0 ? event.timestampMs : undefined;
  for (const msg of list) {
    if (msg.streaming) {
      msg.streaming = false;
      changed = true;
    }
  }
  if (
    settleRunningToolTree(list, {
      terminalStatus: settledStatus,
      nowMs: eventTs ?? ctx.nowMs,
    })
  ) {
    changed = true;
  }

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (isAssistantTurnMessage(msg)) {
      if (msg.startedAt !== undefined && eventTs !== undefined) {
        msg.elapsedMs = Math.max(0, Math.round(eventTs - msg.startedAt));
        changed = true;
      }
      break;
    }
  }

  track.turnStartTs = undefined;
  track.lastTextBlockMessageId = undefined;
  track.lastReasoningBlockMessageId = undefined;

  if (
    session &&
    !session.archived &&
    (session.status === "running" || session.status === "approval")
  ) {
    session.status = "idle";
    session.telemetry.backgroundJobs = 0;
    changed = true;
  }

  if (session && session.activeCompaction != null) {
    session.activeCompaction = null;
    changed = true;
  }
  ctx.sawCompactionStartedThisBatch = false;

  const existingApproval = state.pendingApprovalsBySession[sessionId];
  if (existingApproval) {
    delete state.pendingApprovalsBySession[sessionId];
    ctx.opts?.onPermissionCleared?.(existingApproval.id);
    ctx.permissionRequestedThisBatch = false;
    changed = true;
  }

  if (!isHistoricalReplay && wasRunning) {
    recordLiveSettlement(ctx, eventTs, event.stopReason ?? ctx.lastStopReason);
    changed = true;
  }

  if (event.error) {
    if (session && !session.archived) {
      if (session.hostState !== "error") {
        session.hostState = "error";
        changed = true;
      }
      if (session.lastTurnError !== event.error) {
        session.lastTurnError = event.error;
        changed = true;
      }
    }
    if (!isErrorReplay) {
      const formatted = formatUserError(event.error);
      recordScopedErrorOnState(state, {
        scope: "session",
        hostId: ctx.nodeId,
        sessionId,
        message: formatted,
        rawError: event.error,
      });
      changed = true;
    }
  } else {
    if (session && !session.archived) {
      if (session.hostState === "error" || session.hostState === "running") {
        session.hostState = "idle";
        changed = true;
      }
      if (session.lastTurnError !== undefined) {
        delete session.lastTurnError;
        changed = true;
      }
    }
    if (clearSessionErrorsOnState(state, sessionId, { includeAction: true })) {
      changed = true;
    }
  }

  if (session?.origin === "subagent" && session.parentSessionId) {
    const parentList = state.messagesBySession[session.parentSessionId];
    if (parentList && parentList.length > 0) {
      if (
        settleDelegatedSubagentTool(
          parentList,
          sessionId,
          settledStatus,
          { nowMs: eventTs ?? ctx.nowMs },
        )
      ) {
        changed = true;
      }
    }
  }

  return changed;
}

function applySystemNoticeEvent(
  ctx: BatchApplyContext,
  event: MetisSystemNoticeEvent,
): boolean {
  const { state, sessionId, track, nowMs, isErrorReplay } = ctx;
  const eventTs = event.timestampMs > 0 ? event.timestampMs : undefined;
  const ts = eventTs ?? nowMs;

  if (event.label === "ineligible") {
    if (!isErrorReplay) {
      recordScopedErrorOnState(state, {
        scope: "session",
        hostId: ctx.nodeId,
        sessionId,
        message:
          event.detail.trim() ||
          "当前账号暂无该外部引擎使用资格，请在「设置 → 模型 → 外部智能体引擎」查看详情。",
        transient: false,
      });
      return true;
    }
    return false;
  }

  const list = getOrCreateMessageList(state, sessionId);
  const stableId = event.id
    ? `sys-${sessionId}-${event.id}`
    : `sys-${sessionId}-${event.seq}`;

  if (event.isChunk) {
    const tail = list[list.length - 1];
    if (
      tail &&
      tail.systemContext &&
      (event.id ? tail.id === stableId : tail.id.startsWith(`sys-${sessionId}-`))
    ) {
      tail.content += event.detail;
      tail.systemContext = {
        ...tail.systemContext,
        detail: tail.systemContext.detail + event.detail,
      };
      return true;
    }
  } else if (list.some((m) => m.id === stableId)) {
    return false;
  }

  settleStreamingAssistants(list, eventTs, track);
  track.turnStartTs = eventTs;
  track.lastTextBlockMessageId = undefined;
  track.lastReasoningBlockMessageId = undefined;

  const displayLabel =
    event.subagentRole === "system" && event.label === "system"
      ? "子代理通知"
      : event.label;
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
      label: displayLabel,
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
  ctx: BatchApplyContext,
  event: MetisCompactionEvent,
): boolean {
  const { state, session, sessionId, nowMs } = ctx;
  const ts = event.timestampMs > 0 ? event.timestampMs : nowMs;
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
    ctx.sawCompactionStartedThisBatch = true;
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

  ctx.sawCompactionStartedThisBatch = false;
  let changed = false;
  if (session && session.activeCompaction != null) {
    session.activeCompaction = null;
    changed = true;
  }

  const list = getOrCreateMessageList(state, sessionId);
  const eventTs = event.timestampMs > 0 ? event.timestampMs : undefined;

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
    settleStreamingAssistants(list, eventTs, ctx.track);
    ctx.track.lastTextBlockMessageId = undefined;
    ctx.track.lastReasoningBlockMessageId = undefined;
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
  settleStreamingAssistants(list, eventTs, ctx.track);
  ctx.track.lastTextBlockMessageId = undefined;
  ctx.track.lastReasoningBlockMessageId = undefined;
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
  ctx: BatchApplyContext,
  event: MetisQuotaUpdateEvent,
): boolean {
  return upsertNodeQuotaSnapshot(ctx.state, ctx.nodeId, event.quota);
}

function findUnlinkedDelegationToolForSubagent(
  list: readonly MessageItem[],
  childId: string,
  title: string | undefined,
  description: string | undefined,
): ToolCallItem | undefined {
  const syntheticId = `${SYNTHETIC_SUBAGENT_PREFIX}${childId}`;
  const alreadyLinked = findToolCallInCurrentTurn(
    list,
    (t) =>
      t.id !== syntheticId &&
      (t.delegatedChildSessionId === childId ||
        (t.subagentSessionId === childId && !t.originChildSessionId)),
  );
  if (alreadyLinked) return alreadyLinked.existingTool;

  const candidates: ToolCallItem[] = [];
  const seenIds = new Set<string>();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg) continue;
    if (msg.role === "user") break;
    if (!isAssistantTurnMessage(msg)) continue;
    const allTools: ToolCallItem[] = [];
    if (msg.blocks) {
      for (const blk of msg.blocks) {
        if (blk.kind === "tools") allTools.push(...blk.tools);
      }
    }
    if (allTools.length === 0 && (msg.toolCalls ?? msg.tools)) {
      allTools.push(...(msg.toolCalls ?? msg.tools ?? []));
    }
    for (const tool of allTools) {
      if (!tool.id || seenIds.has(tool.id)) continue;
      seenIds.add(tool.id);
      if (tool.id.startsWith(SYNTHETIC_SUBAGENT_PREFIX)) continue;
      if (tool.delegatedChildSessionId || tool.subagentSessionId) continue;
      const mcpToolLower = tool.mcpTool?.trim().toLowerCase();
      if (
        isSubagentManagementToolName(tool.name) ||
        (isMetisAgentsMcpServer(tool.mcpServer) &&
          (mcpToolLower === "agent_status" || mcpToolLower === "agent_cancel"))
      ) {
        continue;
      }
      if (
        tool.toolKind === "subagent" ||
        isSubagentDelegationToolName(tool.name) ||
        (isMetisAgentsMcpServer(tool.mcpServer) &&
          (mcpToolLower === "agent_spawn" || mcpToolLower === "agent_send"))
      ) {
        candidates.push(tool);
      }
    }
  }

  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  const hints = [title, description]
    .map((h) => h?.trim().toLowerCase())
    .filter((h): h is string => Boolean(h && h.length > 0));
  if (hints.length > 0) {
    const matched = candidates.filter((tool) => {
      const hay = `${tool.summary}\n${tool.inputPreview ?? ""}`.toLowerCase();
      return hints.some((hint) => hay.includes(hint));
    });
    if (matched.length === 1) return matched[0];
  }
  return undefined;
}

function applySubagentEvent(
  ctx: BatchApplyContext,
  event: MetisSubagentEvent,
): boolean {
  const { state, session, nodeId, sessionId, track, nowMs, isHistoricalReplay } =
    ctx;
  const payloadRec = isRec(event.payload) ? event.payload : undefined;
  const explicitMetisChildId = payloadRec
    ? str(payloadRec.childMetisSessionId)
    : undefined;
  const rawChildId = explicitMetisChildId ?? str(event.childSessionId);
  if (!rawChildId) return false;

  const childId =
    explicitMetisChildId || event.source === "metis-delegation"
      ? rawChildId
      : toChildSessionId(
          rawChildId,
          sessionId,
          session?.provider,
          event.protocol,
        );
  const title = str(event.title);
  const description = str(event.description);
  const eventErrorMessage =
    str(event.errorMessage) ??
    (payloadRec ? str(payloadRec.errorMessage) ?? str(payloadRec.error) : undefined);
  const eventCwd = str(event.cwd);
  const payloadModel =
    str(event.model) ?? (payloadRec ? str(payloadRec.model) : undefined);
  const payloadEffort =
    str(event.effort) ??
    (payloadRec
      ? (str(payloadRec.thoughtLevel) ??
        str(payloadRec.reasoningEffort) ??
        str(payloadRec.effort))
      : undefined);
  const payloadUsage: HostSessionUsageSummary | undefined =
    event.usage ??
    (payloadRec && isRec(payloadRec.usage)
      ? (payloadRec.usage as HostSessionUsageSummary)
      : undefined);
  const payloadEngine = payloadRec ? str(payloadRec.engine) : undefined;
  const payloadTiming =
    payloadRec &&
    isRec(payloadRec.subagentTiming) &&
    typeof payloadRec.subagentTiming.settledMs === "number" &&
    Number.isFinite(payloadRec.subagentTiming.settledMs)
      ? cloneSubagentTiming(
          payloadRec.subagentTiming as unknown as HostSubagentTimingSummary,
        )
      : undefined;
  const eventSubagentMode = narrowSessionSubagentMode(
    event.subagentMode ?? payloadRec?.subagentMode ?? payloadRec?.mode,
  );
  const eventSubagentSource = parseHostSessionSubagentSource(
    event.source ?? payloadRec?.source,
  );
  const childStatus: SessionStatus = event.state
    ? mapHostStateToDesktopStatus(event.state)
    : "idle";
  const childHostState: HostSessionState = event.state ?? "idle";
  const ts = event.timestampMs > 0 ? event.timestampMs : nowMs;
  const driverId =
    event.protocol === "acp"
      ? extractAcpDriverId(sessionId, session?.provider)
      : undefined;
  const resolvedChildProvider = payloadEngine
    ? payloadEngine
    : session?.provider
      ? session.provider
      : driverId
        ? `acp:${driverId}`
        : undefined;
  const resolvedChildEngineLabel = payloadEngine
    ? payloadEngine.startsWith("acp:")
      ? payloadEngine.slice("acp:".length)
      : payloadEngine
    : (session?.engineLabel ?? driverId);
  const host = state.hosts.find((h) => h.id === nodeId);

  const deriveFallbackTiming = (
    prev: SessionItem["subagentTiming"],
  ): SessionItem["subagentTiming"] => {
    if (payloadTiming) return payloadTiming;
    if (
      event.state === "running" ||
      event.state === "approval" ||
      event.state === "question"
    ) {
      if (prev?.active) {
        return {
          settledMs: prev.settledMs,
          active: {
            since: prev.active.since,
            through: Math.max(prev.active.through, ts),
          },
        };
      }
      return {
        settledMs: prev?.settledMs ?? 0,
        active: { since: ts, through: ts },
      };
    }
    if (event.state === "idle" || event.state === "error") {
      if (prev?.active) {
        const delta = Math.max(0, ts - prev.active.since);
        return {
          settledMs: prev.settledMs + delta,
          lastTurnCompleted: event.state === "idle",
        };
      }
      const payloadElapsedMs = payloadRec
        ? (num(payloadRec.durationMs) ?? num(payloadRec.elapsedMs))
        : undefined;
      if (payloadElapsedMs !== undefined && payloadElapsedMs >= 0) {
        return {
          settledMs: Math.max(prev?.settledMs ?? 0, Math.round(payloadElapsedMs)),
          lastTurnCompleted: event.state === "idle",
        };
      }
    }
    return prev;
  };

  const existingChild = state.sessions.find((s) => s.id === childId);
  if (existingChild) {
    const prevChildStatus = existingChild.status;
    existingChild.origin = "subagent";
    existingChild.parentSessionId = sessionId;
    if (eventSubagentMode) {
      existingChild.subagentMode = eventSubagentMode;
    } else if (!existingChild.subagentMode) {
      existingChild.subagentMode = "one-shot";
    }
    if (eventSubagentSource) {
      existingChild.subagentSource = eventSubagentSource;
    }
    if (event.canCancel !== undefined) {
      existingChild.subagentCanCancel = event.canCancel;
    }
    if (title) {
      existingChild.subagentLabel = title;
      existingChild.title = title;
    }
    if (description) {
      existingChild.subagentName = description;
      if (!existingChild.title || existingChild.title === "Subagent") {
        existingChild.title = description;
      }
    }
    if (eventCwd && !existingChild.cwd) {
      existingChild.cwd = eventCwd;
    }
    if (payloadModel) {
      existingChild.model = payloadModel;
    } else if (!existingChild.model && session?.model) {
      existingChild.model = session.model;
    }
    if (payloadEffort) {
      existingChild.effort = payloadEffort;
    }
    if (payloadUsage) {
      applyHostUsageToTelemetry(existingChild.telemetry, payloadUsage);
    }
    const nextExistingTiming = deriveFallbackTiming(existingChild.subagentTiming);
    if (nextExistingTiming) {
      existingChild.subagentTiming = nextExistingTiming;
    }
    if (resolvedChildProvider && !existingChild.provider) {
      existingChild.provider = resolvedChildProvider;
    }
    if (resolvedChildEngineLabel && !existingChild.engineLabel) {
      (existingChild as { engineLabel?: string }).engineLabel =
        resolvedChildEngineLabel;
    }
    if (event.state !== undefined && !existingChild.archived) {
      existingChild.status = childStatus;
      existingChild.hostState = event.state;
      if (event.state === "running") {
        delete existingChild.lastTurnError;
      } else if (eventErrorMessage) {
        existingChild.lastTurnError = eventErrorMessage;
      } else if (event.state === "idle") {
        delete existingChild.lastTurnError;
      }
      existingChild.telemetry.backgroundJobs =
        childStatus === "running" ? 1 : 0;
      if (
        !isHistoricalReplay &&
        childStatus === "idle" &&
        (prevChildStatus === "running" ||
          prevChildStatus === "approval" ||
          prevChildStatus === "question")
      ) {
        const childHost = existingChild.hostId || session?.hostId || nodeId;
        const childCwd = existingChild.cwd || eventCwd;
        bumpDiffRevision(state, childHost, childCwd);
        if (session?.cwd && session.cwd !== childCwd) {
          bumpDiffRevision(state, session.hostId || nodeId, session.cwd);
        }
      }
    } else if (eventErrorMessage) {
      existingChild.lastTurnError = eventErrorMessage;
    }
    existingChild.updatedLabel = formatRelativeTime(ts, nowMs);
    (existingChild as { updatedAtMs?: number }).updatedAtMs = Math.max(
      existingChild.updatedAtMs ?? 0,
      ts,
    );
  } else {
    const childCwd = eventCwd ?? session?.cwd ?? "";
    const childProject =
      session?.project ??
      (childCwd ? pathBaseName(childCwd) || childCwd : "workspace");
    const childModel = payloadModel ?? session?.model;
    const childEffort =
      payloadEffort ??
      (!payloadModel || payloadModel === session?.model
        ? session?.effort
        : undefined);
    const childTelemetry: SessionTelemetry = {
      hostName: session?.hostName ?? host?.name ?? "",
      branch: session?.branch ?? "",
      mcpConnected: session?.telemetry.mcpConnected ?? 0,
      backgroundJobs: childStatus === "running" ? 1 : 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    };
    if (payloadUsage) {
      applyHostUsageToTelemetry(childTelemetry, payloadUsage);
    }
    const childSession: SessionItem = {
      id: childId,
      title: title || description || "Subagent",
      hostId: session?.hostId ?? nodeId,
      hostName: session?.hostName ?? host?.name ?? "",
      isRemote: session?.isRemote ?? (host ? !host.isLocal : false),
      project: childProject,
      cwd: childCwd,
      branch: session?.branch ?? "",
      ...(session?.isWorktree !== undefined
        ? { isWorktree: session.isWorktree }
        : {}),
      ...(session?.isManagedWorktree !== undefined
        ? { isManagedWorktree: session.isManagedWorktree }
        : {}),
      ...(session?.repoRoot ? { repoRoot: session.repoRoot } : {}),
      ...(session?.mainRepoRoot ? { mainRepoRoot: session.mainRepoRoot } : {}),
      origin: "subagent",
      parentSessionId: sessionId,
      subagentMode: eventSubagentMode ?? "one-shot",
      ...(eventSubagentSource ? { subagentSource: eventSubagentSource } : {}),
      ...(title ? { subagentLabel: title } : {}),
      ...(description ? { subagentName: description } : {}),
      ...(event.canCancel !== undefined
        ? { subagentCanCancel: event.canCancel }
        : {}),
      ...(deriveFallbackTiming(undefined)
        ? { subagentTiming: deriveFallbackTiming(undefined) }
        : {}),
      status: session?.archived ? "archived" : childStatus,
      hostState: session?.archived ? "archived" : childHostState,
      ...(eventErrorMessage ? { lastTurnError: eventErrorMessage } : {}),
      unread: false,
      pinned: false,
      archived: Boolean(session?.archived),
      ...(session?.archivedAtMs !== undefined
        ? { archivedAtMs: session.archivedAtMs }
        : {}),
      updatedLabel: formatRelativeTime(ts, nowMs),
      updatedAtMs: ts,
      ...(resolvedChildEngineLabel
        ? { engineLabel: resolvedChildEngineLabel }
        : {}),
      ...(resolvedChildProvider ? { provider: resolvedChildProvider } : {}),
      ...(childModel ? { model: childModel } : {}),
      ...(childEffort ? { effort: childEffort } : {}),
      telemetry: childTelemetry,
    };
    state.sessions.push(childSession);
  }

  if (session) {
    upsertSubagentChildEntry(session, {
      id: childId,
      mode: existingChild?.subagentMode ?? eventSubagentMode ?? event.subagentMode ?? "one-shot",
      createdAt: ts,
      ...(title ? { label: title } : {}),
      ...(description ? { name: description } : {}),
    });
  }

  // Link matching real parent delegation tool call & merge any synthetic duplicate card.
  const parentMessages = state.messagesBySession[sessionId];
  if (parentMessages && parentMessages.length > 0) {
    const matchedRealTool = findUnlinkedDelegationToolForSubagent(
      parentMessages,
      childId,
      title,
      description,
    );
    if (matchedRealTool) {
      migrateProgressStepMap(track, `call:${matchedRealTool.id}`, `child:${childId}`);
      mergeSyntheticSubagentCardIntoRealTool(
        parentMessages,
        matchedRealTool.id,
        childId,
      );
    }

    if (event.state === "idle" || event.state === "error") {
      const payloadElapsedMs = payloadRec
        ? (num(payloadRec.durationMs) ?? num(payloadRec.elapsedMs))
        : undefined;
      settleDelegatedSubagentTool(
        parentMessages,
        childId,
        event.state === "error" ? "error" : "done",
        {
          nowMs: ts,
          ...(payloadElapsedMs !== undefined
            ? { elapsedMs: payloadElapsedMs }
            : {}),
        },
      );
    }
  }

  if (event.state === "idle" || event.state === "error") {
    const childMessages = state.messagesBySession[childId];
    if (childMessages && childMessages.length > 0) {
      for (const msg of childMessages) {
        if (msg.streaming) msg.streaming = false;
      }
      settleRunningToolTree(childMessages, {
        terminalStatus: event.state === "error" ? "error" : "done",
        nowMs: ts,
      });
    }
  }
  return true;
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
    | "header"
    | "detail"
    | "message"
    | "prompt"
    | "multiSelect"
    | "options"
    | "questions"
    | "url"
    | "schema"
    | "awaitingExternal"
    | "source"
  >,
): PendingQuestion {
  let questions = normalizeQuestionItems(raw.questions, raw.requestId);
  const topOptions = normalizeQuestionOptions(raw.options);
  let mode = raw.mode;
  let acpFieldMap: PendingQuestion["acpFieldMap"];
  if (
    mode === "form" &&
    raw.schema &&
    questions.length === 0 &&
    topOptions.length === 0
  ) {
    const extracted = tryExtractChoiceQuestionsFromElicitationSchema(
      raw.schema,
      raw.message ?? raw.prompt ?? raw.title,
    );
    if (extracted) {
      questions = extracted.questions;
      acpFieldMap = extracted.acpFieldMap;
      mode = "choice";
    }
  }
  const firstQuestion = questions[0];
  const options =
    topOptions.length > 0 ? topOptions : (firstQuestion?.options ?? []);
  const header = raw.header ?? firstQuestion?.header;
  const detail = raw.detail ?? firstQuestion?.detail;
  const multiSelect = Boolean(raw.multiSelect ?? firstQuestion?.multiSelect);
  return {
    id: raw.requestId,
    sessionId,
    prompt: raw.prompt ?? firstQuestion?.question ?? raw.message ?? raw.title ?? "",
    options,
    ...(questions.length > 0 ? { questions } : {}),
    ...(header ? { header } : {}),
    ...(detail ? { detail } : {}),
    ...(multiSelect ? { multiSelect: true } : {}),
    mode,
    ...(raw.title ? { title: raw.title } : {}),
    ...(raw.message !== undefined ? { message: raw.message } : {}),
    ...(raw.schema ? { schema: raw.schema } : {}),
    ...(acpFieldMap && acpFieldMap.length > 0 ? { acpFieldMap } : {}),
    ...(raw.url ? { url: raw.url } : {}),
    ...(raw.source ? { source: raw.source } : {}),
    ...(raw.awaitingExternal !== undefined
      ? { awaitingExternal: raw.awaitingExternal }
      : {}),
  };
}

function applyQuestionRequestEvent(
  ctx: BatchApplyContext,
  event: MetisQuestionRequestEvent,
): boolean {
  const { state, session, sessionId } = ctx;
  if (session?.archived) return false;
  const nextQuestion = toDesktopPendingQuestion(sessionId, event);
  const existing = state.pendingQuestionsBySession[sessionId];
  const existingComparable = existing
    ? { ...existing, receivedAtMs: undefined }
    : null;
  const changedQuestion =
    JSON.stringify(existingComparable) !== JSON.stringify(nextQuestion);
  if (changedQuestion) {
    state.pendingQuestionsBySession[sessionId] = nextQuestion;
  }
  ctx.questionRequestedThisBatch = true;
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
  ctx: BatchApplyContext,
  event: MetisQuestionResolvedEvent,
): boolean {
  const { state, session, sessionId } = ctx;
  let changed = false;
  const existing = state.pendingQuestionsBySession[sessionId];
  if (existing && existing.id === event.requestId) {
    delete state.pendingQuestionsBySession[sessionId];
    ctx.questionRequestedThisBatch = false;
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
      : ctx.opts?.suppressRunningState
        ? "idle"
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
    const existingComparable = existing
      ? { ...existing, receivedAtMs: undefined }
      : null;
    let changed = false;
    if (JSON.stringify(existingComparable) !== JSON.stringify(nextQuestion)) {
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

function applyCursorUpdateEvent(
  ctx: BatchApplyContext,
  event: MetisCursorUpdateEvent,
): boolean {
  const cursorId = str(event.cursorId);
  if (!cursorId) return false;
  const { state, session, sessionId, track } = ctx;
  let changed = false;

  if (session && session.latestCursorId !== cursorId) {
    session.latestCursorId = cursorId;
    changed = true;
  }

  const list = state.messagesBySession[sessionId];
  const rawMessageId = str(event.messageId);
  let target: MessageItem | undefined;

  if (list && list.length > 0) {
    if (rawMessageId) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const msg = list[i];
        if (!msg) continue;
        if (
          msg.id === rawMessageId ||
          msg.mergedIds?.includes(rawMessageId) ||
          msg.renderKey === rawMessageId
        ) {
          target = msg;
          break;
        }
      }
    } else {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const msg = list[i];
        if (!msg || msg.receipt || msg.systemContext || msg.compaction) {
          continue;
        }
        target = msg;
        break;
      }
    }
  }

  if (target) {
    if (target.cursorId !== cursorId) {
      target.cursorId = cursorId;
      changed = true;
    }
  } else if (rawMessageId) {
    if (
      !track.pendingCursorByMessageId.has(rawMessageId) &&
      track.pendingCursorByMessageId.size >= 256
    ) {
      const oldestKey = track.pendingCursorByMessageId.keys().next().value;
      if (oldestKey !== undefined) {
        track.pendingCursorByMessageId.delete(oldestKey);
      }
    }
    track.pendingCursorByMessageId.set(rawMessageId, cursorId);
  }

  return changed;
}

function artifactsSignature(
  list: readonly MetisSessionArtifact[] | undefined,
): string {
  if (!list || list.length === 0) return "";
  return list
    .map(
      (a) =>
        `${a.id}:${a.revision}:${a.updatedAtMs}:${a.bytes}:${a.title ?? ""}:${a.relativePath}`,
    )
    .join("|");
}

function attachArtifactsToLatestAssistantMessage(
  state: DesktopSnapshot,
  sessionId: string,
  incoming: readonly MetisSessionArtifact[],
): boolean {
  if (incoming.length === 0) return false;
  const list = state.messagesBySession[sessionId];
  if (!list || list.length === 0) return false;
  let target: MessageItem | undefined;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const candidate = list[i];
    if (isAssistantTurnMessage(candidate)) {
      target = candidate;
      break;
    }
  }
  if (!target) return false;
  const prev = target.artifacts ?? [];
  const next = prev.map((item) => ({ ...item }));
  let changed = false;
  for (const art of incoming) {
    const idx = next.findIndex((existing) => existing.id === art.id);
    if (idx >= 0) {
      const existing = next[idx]!;
      if (
        existing.revision !== art.revision ||
        existing.updatedAtMs !== art.updatedAtMs ||
        existing.bytes !== art.bytes ||
        existing.title !== art.title ||
        existing.relativePath !== art.relativePath
      ) {
        next[idx] = { ...art };
        changed = true;
      }
    } else {
      next.push({ ...art });
      changed = true;
    }
  }
  if (!changed) return false;
  target.artifacts = next;
  return true;
}

function applyArtifactUpdateEvent(
  ctx: BatchApplyContext,
  event: MetisArtifactUpdateEvent,
): boolean {
  const { state, session, sessionId, opts } = ctx;
  const prevArtifacts = session?.artifacts ?? [];
  const prevById = new Map<string, MetisSessionArtifact>(
    prevArtifacts.map((a) => [a.id, a]),
  );
  const nextArtifacts = event.artifacts.map((a) => ({ ...a }));

  let changedArtifacts: MetisSessionArtifact[];
  if (event.changedIds && event.changedIds.length > 0) {
    const changedSet = new Set(event.changedIds);
    changedArtifacts = nextArtifacts.filter((a) => changedSet.has(a.id));
  } else {
    changedArtifacts = nextArtifacts.filter((a) => {
      const prev = prevById.get(a.id);
      return !prev || prev.revision !== a.revision;
    });
  }

  let changed = false;
  if (session) {
    if (
      artifactsSignature(session.artifacts) !==
      artifactsSignature(nextArtifacts)
    ) {
      session.artifacts = nextArtifacts;
      changed = true;
    }
    if (session.artifactCount !== nextArtifacts.length) {
      session.artifactCount = nextArtifacts.length;
      changed = true;
    }
    if (
      changedArtifacts.length > 0 &&
      opts?.isReplay !== true &&
      !session.archived &&
      !session.hasUnreadArtifacts
    ) {
      session.hasUnreadArtifacts = true;
      changed = true;
    }
  }

  if (
    changedArtifacts.length > 0 &&
    attachArtifactsToLatestAssistantMessage(state, sessionId, changedArtifacts)
  ) {
    changed = true;
  }

  return changed;
}

function applySingleMetisSessionEvent(
  ctx: BatchApplyContext,
  event: MetisSessionEvent,
): boolean {
  switch (event.kind) {
    case "user_message":
      return applyUserMessageEvent(ctx, event);
    case "assistant_delta":
      return applyAssistantDeltaEvent(ctx, event);
    case "thinking_delta":
      return applyThinkingDeltaEvent(ctx, event);
    case "assistant_message":
      return applyAssistantMessageEvent(ctx, event);
    case "tool_call":
      return applyToolCallEvent(ctx, event);
    case "permission_request":
      return applyPermissionRequestEvent(ctx, event);
    case "permission_resolved":
      return applyPermissionResolvedEvent(ctx, event);
    case "question_request":
      return applyQuestionRequestEvent(ctx, event);
    case "question_resolved":
      return applyQuestionResolvedEvent(ctx, event);
    case "command_receipt":
      return applyCommandReceiptEvent(ctx, event);
    case "available_commands":
      return syncAvailableCommands(
        ctx.state,
        ctx.nodeId,
        ctx.sessionId,
        event.commands,
        ctx.opts,
      );
    case "state_change":
      return applyStateChangeEvent(ctx, event);
    case "usage":
      return applyUsageEvent(ctx, event);
    case "turn_complete":
      return applyTurnCompleteEvent(ctx, event);
    case "system_notice":
      return applySystemNoticeEvent(ctx, event);
    case "compaction_update":
      return applyCompactionUpdateEvent(ctx, event);
    case "quota_update":
      return applyQuotaUpdateEvent(ctx, event);
    case "plan_update":
      return applyPlanUpdateEvent(ctx.session, event);
    case "subagent":
      return applySubagentEvent(ctx, event);
    case "cursor_update":
      return applyCursorUpdateEvent(ctx, event);
    case "artifact_update":
      return applyArtifactUpdateEvent(ctx, event);
  }
}

function syncPendingPermissionsFromResponse(
  ctx: BatchApplyContext,
  pendingPermissions: readonly HostPendingPermissionSummary[] | undefined,
  effectiveState: HostSessionState | undefined,
  isArchived: boolean,
): boolean {
  if (pendingPermissions === undefined) return false;
  const { state, session, nodeId, sessionId, opts } = ctx;
  const existing = state.pendingApprovalsBySession[sessionId];

  if (isArchived) {
    if (existing) {
      delete state.pendingApprovalsBySession[sessionId];
      opts?.onPermissionCleared?.(existing.id);
      return true;
    }
    return false;
  }

  if (pendingPermissions.length > 0) {
    const first = pendingPermissions[0]!;
    if (Array.isArray(first.options) && first.options.length > 0) {
      opts?.onPermissionOptions?.(first.requestId, first.options);
    }
    if (existing?.id !== first.requestId) {
      if (existing?.id) {
        opts?.onPermissionCleared?.(existing.id);
      }
      const host = state.hosts.find((h) => h.id === nodeId);
      const isStrict = first.strict === true;
      state.pendingApprovalsBySession[sessionId] = {
        id: first.requestId,
        sessionId,
        hostName: session?.hostName ?? host?.name ?? nodeId,
        cwd: session?.cwd ?? "",
        toolName: first.toolName || first.title || "工具调用",
        command:
          first.command ?? first.title ?? first.toolName ?? "请求执行操作",
        riskLevel: isStrict ? "destructive" : "write",
        reason: first.reason ?? first.title ?? "外部引擎请求权限确认",
        ...(isStrict ? { strict: true } : {}),
        ...(first.capability ? { capability: first.capability } : {}),
        ...(first.diffPreview ? { diffPreview: first.diffPreview } : {}),
      };
      if (session) session.status = "approval";
      return true;
    }
    return false;
  }

  if (existing) {
    delete state.pendingApprovalsBySession[sessionId];
    opts?.onPermissionCleared?.(existing.id);
    if (session && session.status === "approval") {
      session.status =
        effectiveState === "running" && !ctx.opts?.suppressRunningState
          ? "running"
          : "idle";
    }
    return true;
  }
  return false;
}

function syncResponseEngineMetadata(
  state: DesktopSnapshot,
  nodeId: string,
  engine: HostSessionEventsEngineSummary | undefined,
): boolean {
  if (!engine) return false;
  let changed = false;
  if (engine.quota) {
    if (
      upsertNodeQuotaSnapshot(state, nodeId, engine.quota, {
        onlyIfNewer: true,
      })
    ) {
      changed = true;
    }
  }
  const enginesList = state.externalEnginesByNode?.[nodeId];
  if (enginesList && enginesList.length > 0) {
    const normalizedId = engine.engineId.replace(/^acp:/u, "").trim();
    const idx = enginesList.findIndex(
      (e) => e.id === normalizedId || `acp:${e.id}` === engine.engineId,
    );
    if (idx >= 0) {
      const prev = enginesList[idx]!;
      let next = prev;
      if (
        engine.tier &&
        JSON.stringify(prev.tier) !== JSON.stringify(engine.tier)
      ) {
        next = { ...next, tier: { ...engine.tier } };
      }
      if (engine.displayName && prev.displayName !== engine.displayName) {
        next = { ...next, displayName: engine.displayName };
      }
      if (
        engine.capabilities &&
        JSON.stringify(prev.capabilities) !== JSON.stringify(engine.capabilities)
      ) {
        next = { ...next, capabilities: { ...engine.capabilities } };
      }
      if (
        engine.authStatus &&
        JSON.stringify(prev.authStatus) !== JSON.stringify(engine.authStatus)
      ) {
        let nextEngineStatus = next.status;
        if (
          engine.authStatus.state === "unauthenticated" &&
          (next.status === "ready" || next.status === "installed")
        ) {
          nextEngineStatus = "auth_required";
        } else if (
          (engine.authStatus.state === "authenticated" ||
            engine.authStatus.state === "not_required") &&
          next.status === "auth_required"
        ) {
          nextEngineStatus = next.enabled ? "ready" : "installed";
        }
        next = {
          ...next,
          status: nextEngineStatus,
          authStatus: {
            ...engine.authStatus,
            accounts: engine.authStatus.accounts.map((a) => ({ ...a })),
            authMethods: engine.authStatus.authMethods.map((m) => ({
              ...m,
              ...(m.args ? { args: [...m.args] } : {}),
            })),
          },
          ...(engine.authStatus.authMethods.length > 0
            ? {
                authMethods: engine.authStatus.authMethods.map((m) => ({
                  ...m,
                  ...(m.args ? { args: [...m.args] } : {}),
                })),
              }
            : {}),
        };
      }
      if (next !== prev) {
        const copy = [...enginesList];
        copy[idx] = next;
        state.externalEnginesByNode[nodeId] = copy;
        changed = true;
      }
    }
  }
  return changed;
}

function cloneSubagentTiming(
  timing: HostSubagentTimingSummary,
): NonNullable<SessionItem["subagentTiming"]> {
  return {
    settledMs: timing.settledMs,
    ...(timing.active
      ? { active: { since: timing.active.since, through: timing.active.through } }
      : {}),
    ...(timing.lastTurnCompleted !== undefined
      ? { lastTurnCompleted: timing.lastTurnCompleted }
      : {}),
  };
}

function cloneSubagentChildren(
  children: readonly HostSubagentChildSummary[],
): NonNullable<SessionItem["subagentChildren"]> {
  return children.map((child) => ({
    id: child.id,
    mode: child.mode,
    ...(child.createdAt !== undefined ? { createdAt: child.createdAt } : {}),
    ...(child.label ? { label: child.label } : {}),
    ...(child.name ? { name: child.name } : {}),
  }));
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
  opts?: ApplyMetisSessionEventsOptions,
): ApplyMetisSessionEventsResult {
  const sessionId = response.sessionId;
  const session = state.sessions.find((s) => s.id === sessionId);
  const track = getSessionTrack(state, sessionId);
  const nowMs = opts?.now ? opts.now() : Date.now();
  const truncated = response.truncated === true;
  const prevAppliedSeq = truncated ? 0 : track.appliedSeq;

  const wasBusyBeforeBatch = Boolean(
    session &&
      !session.archived &&
      (session.status === "running" ||
        session.status === "approval" ||
        session.status === "question"),
  );
  const needsCleanRebuild = truncated || opts?.forceCleanRebuild === true;
  const isHistoricalReplay =
    opts?.isReplay ??
    (needsCleanRebuild || (prevAppliedSeq === 0 && !wasBusyBeforeBatch));
  const isErrorReplay = opts?.isReplay ?? (truncated || prevAppliedSeq === 0);

  let changed = false;
  const existingList = state.messagesBySession[sessionId];
  const preExistingUserIds = existingList
    ? new Set(
        existingList
          .filter((m) => m.role === "user")
          .map((m) => m.id),
      )
    : undefined;
  let deferredOptimistic: MessageItem[] = [];
  if (response.events.length > 0) {
    deferredOptimistic = extractTrailingOptimisticUsers(existingList);
    if (deferredOptimistic.length > 0 && existingList) {
      state.messagesBySession[sessionId] = existingList.slice(
        0,
        existingList.length - deferredOptimistic.length,
      );
    }
  }
  if (truncated || (needsCleanRebuild && response.events.length > 0)) {
    track.appliedSeq = 0;
    track.turnStartTs = undefined;
    track.lastEventTs = undefined;
    track.lastTextBlockMessageId = undefined;
    track.lastReasoningBlockMessageId = undefined;
    track.toolStartedAt.clear();
    track.pendingCursorByMessageId.clear();
    track.subagentStepStatusesByParent.clear();
    track.nestedParentByCallId.clear();
    state.messagesBySession[sessionId] = [];
    if (session && session.activeCompaction != null) {
      session.activeCompaction = null;
    }
    if (truncated && session) {
      if (session.plan != null) session.plan = null;
      if (session.latestCursorId !== undefined) {
        delete session.latestCursorId;
      }
    }
    const existingApproval = state.pendingApprovalsBySession[sessionId];
    if (existingApproval) {
      opts?.onPermissionCleared?.(existingApproval.id);
      delete state.pendingApprovalsBySession[sessionId];
    }
    changed = true;
  }

  const ctx: BatchApplyContext = {
    state,
    nodeId,
    sessionId,
    session,
    track,
    nowMs,
    isHistoricalReplay,
    isErrorReplay,
    opts,
    settledLiveThisBatch: false,
    permissionRequestedThisBatch: false,
    questionRequestedThisBatch: false,
    sawCompactionStartedThisBatch: false,
    lastStopReason:
      response.lastTelemetry?.stopReason ??
      response.session?.lastTelemetry?.stopReason,
  };

  let maxBatchSeq = prevAppliedSeq;
  let appliedEvents = 0;

  for (const event of response.events) {
    if (
      !truncated &&
      (event.seq < prevAppliedSeq ||
        (event.seq === prevAppliedSeq &&
          !(event.kind === "subagent" && event.source === "metis-delegation")))
    ) {
      continue;
    }
    if (event.timestampMs > 0) {
      track.lastEventTs = event.timestampMs;
    }
    if (applySingleMetisSessionEvent(ctx, event)) {
      changed = true;
      appliedEvents += 1;
    }
    if (event.seq > maxBatchSeq) {
      maxBatchSeq = event.seq;
    }
  }

  if (deferredOptimistic.length > 0) {
    if (
      restoreUnmatchedOptimisticUsers(
        state,
        sessionId,
        deferredOptimistic,
        needsCleanRebuild ? undefined : { excludeUserIds: preExistingUserIds },
      )
    ) {
      changed = true;
    }
  }

  if (truncated) {
    track.appliedSeq = maxBatchSeq;
  } else if (maxBatchSeq > prevAppliedSeq) {
    track.appliedSeq = maxBatchSeq;
  }

  if (syncResponseEngineMetadata(state, nodeId, response.engine)) {
    changed = true;
  }

  const respSession = response.session;
  const isArchived = Boolean(session?.archived || respSession?.archived === true);
  const effectiveState =
    response.state ??
    respSession?.state ??
    (isArchived ? ("archived" as const) : undefined);

  const pendingPermissions =
    response.pendingPermissions ?? respSession?.pendingPermissions;
  if (
    syncPendingPermissionsFromResponse(
      ctx,
      pendingPermissions,
      effectiveState,
      isArchived,
    )
  ) {
    changed = true;
  }

  const nextPlan =
    response.plan !== undefined ? response.plan : respSession?.plan;
  if (nextPlan !== undefined && applyPlanSnapshot(session, nextPlan)) {
    changed = true;
  }

  const pendingQuestions =
    response.pendingQuestions ?? respSession?.pendingQuestions;
  if (
    pendingQuestions !== undefined &&
    syncResponsePendingQuestions(state, session, sessionId, pendingQuestions)
  ) {
    changed = true;
  } else if (
    pendingQuestions === undefined &&
    (effectiveState === "idle" ||
      effectiveState === "archived" ||
      effectiveState === "error") &&
    syncResponsePendingQuestions(state, session, sessionId, [])
  ) {
    changed = true;
  }

  const availableCommands =
    response.availableCommands ?? respSession?.availableCommands;
  if (
    availableCommands !== undefined &&
    syncAvailableCommands(state, nodeId, sessionId, availableCommands, opts)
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

  const configOptions = response.configOptions ?? respSession?.configOptions;
  const configMeta = extractConfigModelAndEffort(configOptions);
  const effectiveModel =
    response.model ?? configMeta.model ?? respSession?.model;
  const effectiveEffort =
    response.effort ?? configMeta.effort ?? respSession?.effort;
  const effectivePermissionMode =
    normalizePermissionMode(response.permissionMode) ??
    normalizePermissionMode(respSession?.permissionMode) ??
    mapAcpConfigOptionsToMode(configOptions);
  const effectiveTitle = response.title ?? respSession?.title;

  if (session) {
    if (respSession?.archived === true && !session.archived) {
      session.archived = true;
      session.status = "archived";
      session.telemetry.backgroundJobs = 0;
      if (session.activeCompaction != null) {
        session.activeCompaction = null;
      }
      if (respSession.archivedAtMs !== undefined) {
        (session as { archivedAtMs?: number }).archivedAtMs =
          respSession.archivedAtMs;
      }
      changed = true;
    }

    const nextTiming = response.subagentTiming ?? respSession?.subagentTiming;
    if (nextTiming) {
      const clonedTiming = cloneSubagentTiming(nextTiming);
      if (
        JSON.stringify(session.subagentTiming) !== JSON.stringify(clonedTiming)
      ) {
        session.subagentTiming = clonedTiming;
        changed = true;
      }
    }

    const nextChildren =
      response.subagentChildren ?? respSession?.subagentChildren;
    if (nextChildren && nextChildren.length > 0) {
      const clonedChildren = cloneSubagentChildren(nextChildren);
      if (
        JSON.stringify(session.subagentChildren) !==
        JSON.stringify(clonedChildren)
      ) {
        session.subagentChildren = clonedChildren;
        changed = true;
      }
      if (opts?.onMissingSubagentChildren) {
        const missingIds: string[] = [];
        for (const child of clonedChildren) {
          if (child.mode === "external") continue;
          if (!state.sessions.some((s) => s.id === child.id)) {
            missingIds.push(child.id);
          }
        }
        if (missingIds.length > 0) {
          opts.onMissingSubagentChildren(nodeId, sessionId, missingIds);
        }
      }
    }

    const nextLabel = str(response.subagentLabel ?? respSession?.subagentLabel);
    if (nextLabel && session.subagentLabel !== nextLabel) {
      session.subagentLabel = nextLabel;
      changed = true;
    }

    const nextSource = parseHostSessionSubagentSource(
      respSession?.subagentSource,
    );
    if (nextSource && session.subagentSource !== nextSource) {
      session.subagentSource = nextSource;
      changed = true;
    }

    const nextName = str(response.subagentName ?? respSession?.subagentName);
    if (nextName && session.subagentName !== nextName) {
      session.subagentName = nextName;
      changed = true;
    }

    const nextCanCancel =
      response.subagentCanCancel ?? respSession?.subagentCanCancel;
    if (
      nextCanCancel !== undefined &&
      session.subagentCanCancel !== nextCanCancel
    ) {
      session.subagentCanCancel = nextCanCancel;
      changed = true;
    }

    const nextLastTelemetry =
      response.lastTelemetry ?? respSession?.lastTelemetry;
    if (
      nextLastTelemetry &&
      applyHostTelemetryToTelemetry(session.telemetry, nextLastTelemetry)
    ) {
      changed = true;
    }

    const nextUsage = response.usage ?? respSession?.usage;
    if (nextUsage && applyHostUsageToTelemetry(session.telemetry, nextUsage)) {
      changed = true;
    }

    const nextCapabilities =
      response.capabilities ?? respSession?.capabilities;
    if (
      nextCapabilities &&
      JSON.stringify(session.capabilities) !== JSON.stringify(nextCapabilities)
    ) {
      session.capabilities = { ...nextCapabilities };
      changed = true;
    }

    if (
      respSession?.forkedFromSessionId &&
      session.forkedFromSessionId !== respSession.forkedFromSessionId
    ) {
      session.forkedFromSessionId = respSession.forkedFromSessionId;
      changed = true;
    }
    if (
      respSession?.forkedAtSeq !== undefined &&
      session.forkedAtSeq !== respSession.forkedAtSeq
    ) {
      session.forkedAtSeq = respSession.forkedAtSeq;
      changed = true;
    }
    if (
      respSession?.forkedAtCursorId &&
      session.forkedAtCursorId !== respSession.forkedAtCursorId
    ) {
      session.forkedAtCursorId = respSession.forkedAtCursorId;
      changed = true;
    }
    if (respSession?.roleId && session.roleId !== respSession.roleId) {
      session.roleId = respSession.roleId;
      changed = true;
    }
    if (respSession?.roleName && session.roleName !== respSession.roleName) {
      session.roleName = respSession.roleName;
      changed = true;
    }
    if (respSession?.onAsk && session.onAsk !== respSession.onAsk) {
      session.onAsk = respSession.onAsk;
      changed = true;
    }
    if (
      respSession?.delegationDepth !== undefined &&
      session.delegationDepth !== respSession.delegationDepth
    ) {
      session.delegationDepth = respSession.delegationDepth;
      changed = true;
    }
    if (
      respSession?.sessionGrants !== undefined &&
      JSON.stringify(session.sessionGrants ?? []) !==
        JSON.stringify(respSession.sessionGrants)
    ) {
      session.sessionGrants = respSession.sessionGrants.map((g) => ({ ...g }));
      changed = true;
    }
    if (
      respSession?.latestCursorId &&
      session.latestCursorId !== respSession.latestCursorId
    ) {
      session.latestCursorId = respSession.latestCursorId;
      changed = true;
    }
    if (
      respSession?.additionalDirectories &&
      JSON.stringify(session.additionalDirectories ?? []) !==
        JSON.stringify(respSession.additionalDirectories)
    ) {
      (session as { additionalDirectories?: readonly string[] }).additionalDirectories =
        respSession.additionalDirectories.length > 0
          ? [...respSession.additionalDirectories]
          : undefined;
      changed = true;
    }
    if (
      respSession?.mcpServerNames &&
      JSON.stringify(session.mcpServerNames ?? []) !==
        JSON.stringify(respSession.mcpServerNames)
    ) {
      (session as { mcpServerNames?: readonly string[] }).mcpServerNames =
        respSession.mcpServerNames.length > 0
          ? [...respSession.mcpServerNames]
          : undefined;
      changed = true;
    }

    const nextArtifacts = response.artifacts ?? respSession?.artifacts;
    const nextArtifactCount =
      response.artifactCount ?? respSession?.artifactCount;
    if (nextArtifacts !== undefined) {
      const clonedArtifacts = nextArtifacts.map((a) => ({ ...a }));
      if (
        artifactsSignature(session.artifacts) !==
        artifactsSignature(clonedArtifacts)
      ) {
        session.artifacts = clonedArtifacts;
        changed = true;
      }
      const effectiveCount = nextArtifactCount ?? clonedArtifacts.length;
      if (session.artifactCount !== effectiveCount) {
        session.artifactCount = effectiveCount;
        changed = true;
      }
    } else if (
      nextArtifactCount !== undefined &&
      session.artifactCount !== nextArtifactCount
    ) {
      session.artifactCount = nextArtifactCount;
      changed = true;
    }

    const hasActiveApproval =
      !isArchived &&
      Boolean(state.pendingApprovalsBySession[sessionId]) &&
      ((pendingPermissions !== undefined && pendingPermissions.length > 0) ||
        ctx.permissionRequestedThisBatch);
    const hasActiveQuestion =
      !isArchived &&
      Boolean(state.pendingQuestionsBySession[sessionId]) &&
      ((pendingQuestions !== undefined && pendingQuestions.length > 0) ||
        ctx.questionRequestedThisBatch);
    const effectiveStateForFields = hasActiveApproval
      ? ("approval" as const)
      : hasActiveQuestion
        ? ("question" as const)
        : opts?.suppressRunningState && effectiveState === "running"
          ? ("idle" as const)
          : effectiveState;

    if (
      applyStateChangeFields(session, {
        state: effectiveStateForFields,
        permissionMode: effectivePermissionMode,
        model: effectiveModel,
        effort: effectiveEffort,
        title: effectiveTitle,
        ...(configOptions !== undefined ? { configOptions } : {}),
      })
    ) {
      changed = true;
    }
  }

  const nextQueuedMessages =
    response.queuedMessages ?? respSession?.queuedMessages;
  if (nextQueuedMessages !== undefined) {
    const mutable = state as {
      queuedMessagesBySession?: Record<string, readonly QueuedMessageItem[]>;
    };
    if (!mutable.queuedMessagesBySession) mutable.queuedMessagesBySession = {};
    const prevQueued = mutable.queuedMessagesBySession[sessionId] ?? [];
    const normalizedQueued: QueuedMessageItem[] = nextQueuedMessages.map(
      (item) => ({
        id: item.id,
        queue: item.queue,
        text: item.text,
        createdAt: item.createdAt,
      }),
    );
    const sameQueue =
      prevQueued.length === normalizedQueued.length &&
      prevQueued.every((item, idx) => {
        const next = normalizedQueued[idx];
        return (
          next !== undefined &&
          item.id === next.id &&
          item.queue === next.queue &&
          item.text === next.text
        );
      });
    if (!sameQueue) {
      mutable.queuedMessagesBySession[sessionId] = normalizedQueued;
      changed = true;
    }
    if (session && session.queuedCount !== normalizedQueued.length) {
      session.queuedCount = normalizedQueued.length;
      changed = true;
    }
  } else {
    const nextQueuedCount = response.queuedCount ?? respSession?.queuedCount;
    if (
      session &&
      nextQueuedCount !== undefined &&
      session.queuedCount !== nextQueuedCount
    ) {
      session.queuedCount = nextQueuedCount;
      changed = true;
    }
  }
  const nextQueuePaused =
    response.queuePaused ?? respSession?.queuePaused;
  const nextQueuePausedReason =
    response.queuePausedReason ?? respSession?.queuePausedReason;
  if (session && nextQueuePaused !== undefined) {
    if (session.queuePaused !== nextQueuePaused) {
      session.queuePaused = nextQueuePaused;
      changed = true;
    }
    const resolvedReason = nextQueuePaused ? nextQueuePausedReason : undefined;
    if (session.queuePausedReason !== resolvedReason) {
      session.queuePausedReason = resolvedReason;
      changed = true;
    }
  } else if (
    session &&
    session.queuePaused &&
    ((session.queuedCount ?? 0) === 0 || respSession?.queuedCount !== undefined)
  ) {
    session.queuePaused = false;
    session.queuePausedReason = undefined;
    changed = true;
  }

  const effectiveTiming =
    response.subagentTiming ??
    respSession?.subagentTiming ??
    session?.subagentTiming;
  const effectiveTelemetry =
    response.lastTelemetry ?? respSession?.lastTelemetry;
  const telemetryDurationMs =
    effectiveTelemetry?.durationMs ?? ctx.usageDurationMs;
  const list = state.messagesBySession[sessionId] ?? [];
  const isSettledState =
    isArchived || effectiveState === "idle" || effectiveState === "error";

  if (isSettledState) {
    track.turnStartTs = undefined;
    track.lastTextBlockMessageId = undefined;
    track.lastReasoningBlockMessageId = undefined;
    if (
      pendingPermissions === undefined &&
      !ctx.permissionRequestedThisBatch &&
      state.pendingApprovalsBySession[sessionId]
    ) {
      opts?.onPermissionCleared?.(
        state.pendingApprovalsBySession[sessionId]!.id,
      );
      delete state.pendingApprovalsBySession[sessionId];
      changed = true;
    }
    if (
      session &&
      session.activeCompaction != null &&
      (isArchived ||
        effectiveState === "error" ||
        (wasBusyBeforeBatch && !ctx.sawCompactionStartedThisBatch))
    ) {
      session.activeCompaction = null;
      changed = true;
    }
    const fallbackEndTs = track.lastEventTs ?? respSession?.lastActivityMs;
    if (settleStreamingAssistants(list, fallbackEndTs, track)) {
      changed = true;
    }
    if (
      settleRunningToolTree(list, {
        terminalStatus: effectiveState === "error" ? "error" : "done",
        nowMs: fallbackEndTs ?? nowMs,
      })
    ) {
      changed = true;
    }
    let finalAssistant: MessageItem | undefined;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (isAssistantTurnMessage(m)) {
        finalAssistant = m;
        break;
      }
    }
    if (finalAssistant) {
      const validTelemetryDuration =
        telemetryDurationMs !== undefined && telemetryDurationMs > 0
          ? Math.round(telemetryDurationMs)
          : undefined;
      const validSubagentSettledMs =
        effectiveTiming && effectiveTiming.settledMs > 0
          ? Math.round(effectiveTiming.settledMs)
          : undefined;
      const isSubagentSess =
        session?.origin === "subagent" || respSession?.origin === "subagent";
      const fallbackDuration =
        validTelemetryDuration ??
        (isSubagentSess ? validSubagentSettledMs : undefined);
      if (
        fallbackDuration !== undefined &&
        (finalAssistant.elapsedMs === undefined ||
          finalAssistant.elapsedMs === 0)
      ) {
        finalAssistant.elapsedMs = fallbackDuration;
        changed = true;
      }
    }
    if (
      session &&
      !isArchived &&
      wasBusyBeforeBatch &&
      !ctx.settledLiveThisBatch &&
      !isHistoricalReplay
    ) {
      const stopReason = effectiveTelemetry?.stopReason ?? ctx.lastStopReason;
      recordLiveSettlement(
        ctx,
        track.lastEventTs ?? respSession?.lastActivityMs,
        stopReason,
      );
      changed = true;
    }
  } else if (effectiveState === "running") {
    const activeSince = effectiveTiming?.active?.since;
    if (
      typeof activeSince === "number" &&
      Number.isFinite(activeSince) &&
      activeSince > 0
    ) {
      track.turnStartTs = activeSince;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const m = list[i];
        if (!m || m.receipt) continue;
        if (m.role === "user" || m.systemContext) break;
        if (m.role === "assistant") {
          if (
            (m.streaming || m.elapsedMs === undefined) &&
            m.startedAt !== activeSince
          ) {
            m.startedAt = activeSince;
            changed = true;
          }
          break;
        }
      }
    }
  }

  if (
    session &&
    typeof response.lastSeq === "number" &&
    Number.isFinite(response.lastSeq)
  ) {
    const nextLastSeq = Math.max(response.lastSeq, maxBatchSeq);
    if (session.lastSeq !== nextLastSeq) {
      (session as { lastSeq?: number }).lastSeq = nextLastSeq;
    }
  }
  return {
    changed,
    appliedEvents,
    lastSeq: response.lastSeq,
    hasMore: response.hasMore,
    truncated,
  };
}
