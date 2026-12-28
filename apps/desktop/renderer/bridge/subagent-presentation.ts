import {
  deriveSubagentPresentation,
  type SubagentPresentation,
  type SubagentPresentationTone,
} from "@metis/client-core/presentation";
import {
  classifyMetisToolKind,
  mergeSubagentToolViewPayload,
  type HostSessionState,
} from "@metis/protocol/runtime";
import {
  formatBuiltinMetisWorkStepSummary,
  formatToolDisplayName,
  isBuiltinMetisWorkTool,
  isRedundantToolDisplaySubtitle,
} from "./tool-display-utils";
import type {
  MessageItem,
  SessionItem,
  SubagentStepPreview,
  ToolCallItem,
} from "./types";

export type { SubagentPresentation, SubagentPresentationTone };

export interface DeriveDesktopSubagentPresentationOptions {
  /** Authoritative child `SessionItem`, if available in desktop snapshot. */
  readonly session?: SessionItem | null;
  /** Parent delegation `ToolCallItem`, used as fallback when child session is unavailable or untimed. */
  readonly tool?: ToolCallItem | null;
  /** Lightweight matched status fallback when a `MatchedSubagentTarget` lacks a full `SessionItem`. */
  readonly matchedStatus?: SessionItem["status"];
  /** Optional external error string (e.g. `sessionErrorsBySession[session.id]`). */
  readonly errorMessage?: string;
  /** Injectable wall-clock timestamp in ms (defaults to `Date.now()`). */
  readonly nowMs?: number;
}

export interface DesktopSubagentPresentation extends SubagentPresentation {
  /**
   * Effective continuous epoch ms origin suitable for `useLiveElapsedMs({ active, startedAtMs })`.
   * Accounts for prior settled time (`active.since - settledMs`) so live `now() - startedAtMs`
   * matches `settledMs + (now() - active.since)` identically across every view.
   */
  readonly startedAtMs?: number;
  /** Minimum elapsed ms floor while active (from `subagentTiming.active.through`), preventing clock regression. */
  readonly minElapsedMs?: number;
  /** Prior settled ms base (used when `startedAtMs` is unavailable and timer falls back to mount origin). */
  readonly settledBaseMs: number;
  /** Fallback preformatted elapsed string (e.g. legacy fixture `session.elapsed`) when numeric timing is absent. */
  readonly fallbackElapsedLabel?: string;
  /** Fine-grained waiting subtype when `tone === 'waiting'`. */
  readonly waitingKind?: "approval" | "question";
}

export interface ProjectedSubagentProcess {
  /** Chronologically ordered, ID-deduplicated full child tool calls from `messagesBySession[childId]`. */
  readonly steps: readonly ToolCallItem[];
  /** Compact step preview list matching `SubagentStepPreview` for UI step rows. */
  readonly stepPreviews: readonly SubagentStepPreview[];
  readonly totalSteps: number;
  readonly completedSteps: number;
  readonly runningSteps: number;
  readonly errorSteps: number;
  /** Latest running tool's human-readable brief/summary, or latest streaming thinking cue. */
  readonly activeAction?: string;
  /** Concise preview of the child's final completed assistant prose message, if available. */
  readonly finalSummary?: string;
  /** Whether any child assistant message is currently streaming. */
  readonly hasStreamingMessage: boolean;
}

const MAX_ACTIVE_ACTION_CHARS = 120;
const MAX_FINAL_SUMMARY_CHARS = 600;

function isPositiveFiniteMs(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function resolveAuthoritativeSessionState(session: SessionItem): {
  readonly state: HostSessionState | string;
  readonly archived: boolean;
  readonly waitingKind?: "approval" | "question";
} {
  if (session.archived || session.status === "archived" || session.hostState === "archived") {
    return { state: "archived", archived: true };
  }
  if (session.status === "approval" || session.status === "question") {
    return {
      state: session.status,
      archived: false,
      waitingKind: session.status,
    };
  }
  if (session.hostState === "approval" || session.hostState === "question") {
    return {
      state: session.hostState,
      archived: false,
      waitingKind: session.hostState,
    };
  }
  if (session.status === "running") {
    return { state: "running", archived: false };
  }
  if (session.hostState) {
    return { state: session.hostState, archived: false };
  }
  return { state: session.status, archived: false };
}

function mapToolStatusToState(status: ToolCallItem["status"]): HostSessionState {
  if (status === "error") return "error";
  if (status === "running") return "running";
  return "idle";
}

/**
 * Single cross-view SSOT for Desktop subagent status tone, label, active flag, and elapsed timing.
 *
 * Precedence:
 * 1. When `session` is present, its canonical state (`hostState` / `status`, `archived`, `lastTurnError`,
 *    `subagentTiming`) is authoritative — stale `tool.status === 'running'` or stale
 *    `subagentProgress.runningSteps > 0` never overrides a settled child session.
 * 2. When `session` is absent but `matchedStatus` is known, `matchedStatus` takes precedence over
 *    stale `tool.status === 'running'`.
 * 3. Only when neither `session` nor `matchedStatus` is available does `tool.status` determine state.
 */
export function deriveDesktopSubagentPresentation(
  options: DeriveDesktopSubagentPresentationOptions,
): DesktopSubagentPresentation {
  const { session, tool, matchedStatus, errorMessage, nowMs } = options;

  let resolvedState: HostSessionState | string | undefined;
  let archived = false;
  let waitingKind: "approval" | "question" | undefined;
  let resolvedErrorMessage: string | undefined;

  if (session) {
    const auth = resolveAuthoritativeSessionState(session);
    resolvedState = auth.state;
    archived = auth.archived;
    waitingKind = auth.waitingKind;
    resolvedErrorMessage =
      session.lastTurnError?.trim() || errorMessage?.trim() || undefined;
  } else if (matchedStatus) {
    if (matchedStatus === "archived") {
      resolvedState = "archived";
      archived = true;
    } else if (matchedStatus === "approval" || matchedStatus === "question") {
      resolvedState = matchedStatus;
      waitingKind = matchedStatus;
    } else if (matchedStatus === "running") {
      resolvedState = "running";
    } else {
      resolvedState = tool?.status === "error" ? "error" : "idle";
    }
    resolvedErrorMessage = errorMessage?.trim() || undefined;
  } else if (tool) {
    resolvedState = mapToolStatusToState(tool.status);
    resolvedErrorMessage = errorMessage?.trim() || undefined;
  } else {
    resolvedState = "idle";
    resolvedErrorMessage = errorMessage?.trim() || undefined;
  }

  const timing = session?.subagentTiming;
  const sessionTotalMs = isPositiveFiniteMs(session?.telemetry?.totalMs)
    ? session.telemetry.totalMs
    : undefined;
  const toolDurationMs = isPositiveFiniteMs(tool?.durationMs)
    ? tool.durationMs
    : undefined;
  const toolStartedAtMs = isPositiveFiniteMs(tool?.startedAtMs)
    ? tool.startedAtMs
    : undefined;

  const base = deriveSubagentPresentation({
    state: resolvedState,
    archived,
    errorMessage: resolvedErrorMessage,
    subagentTiming: timing,
    fallbackDurationMs: sessionTotalMs ?? toolDurationMs,
    fallbackStartedAtMs: toolStartedAtMs,
    nowMs,
  });

  // Compute canonical live timer origin & floor so `useLiveElapsedMs` produces the
  // exact same elapsed ms across Sidebar, Parent Card, SubagentInstrumentBar, and Control Room.
  const settledBaseMs =
    timing && Number.isFinite(timing.settledMs)
      ? Math.max(0, Math.round(timing.settledMs))
      : 0;

  let startedAtMs: number | undefined;
  let minElapsedMs: number | undefined;

  if (timing?.active && isPositiveFiniteMs(timing.active.since)) {
    const since = timing.active.since;
    const through = isPositiveFiniteMs(timing.active.through)
      ? Math.max(timing.active.through, since)
      : since;
    // Continuous effective origin: `now - (since - settledBaseMs) === settledBaseMs + (now - since)`
    const continuousOrigin = since - settledBaseMs;
    startedAtMs = continuousOrigin > 0 ? continuousOrigin : since;
    minElapsedMs = Math.round(settledBaseMs + Math.max(0, through - since));
  } else if (toolStartedAtMs !== undefined) {
    startedAtMs = toolStartedAtMs;
  }

  const fallbackElapsedLabel = session?.elapsed?.trim() || undefined;

  return {
    ...base,
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(minElapsedMs !== undefined ? { minElapsedMs } : {}),
    settledBaseMs,
    ...(fallbackElapsedLabel ? { fallbackElapsedLabel } : {}),
    ...(base.tone === "waiting" && waitingKind ? { waitingKind } : {}),
  };
}

function collapseInlineText(raw: string, maxChars: number): string | undefined {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

function mergeProjectedToolCall(
  prev: ToolCallItem,
  next: ToolCallItem,
): ToolCallItem {
  return {
    ...prev,
    ...next,
    brief: next.brief ?? prev.brief,
    command: next.command ?? prev.command,
    startedAtMs: next.startedAtMs ?? prev.startedAtMs,
    viewPayload:
      next.viewPayload?.kind === "subagent" &&
      prev.viewPayload?.kind === "subagent"
        ? mergeSubagentToolViewPayload(prev.viewPayload, next.viewPayload)
        : (next.viewPayload ?? prev.viewPayload),
    diff: next.diff ?? prev.diff,
    locations: next.locations ?? prev.locations,
    outputPreview: next.outputPreview ?? prev.outputPreview,
    outputTail: next.outputTail ?? prev.outputTail,
    inputPreview: next.inputPreview ?? prev.inputPreview,
    toolKind: next.toolKind ?? prev.toolKind,
  };
}

function extractMessageToolCalls(msg: MessageItem): readonly ToolCallItem[] {
  const collected: ToolCallItem[] = [];
  const seenInMsg = new Set<string>();

  if (msg.blocks && msg.blocks.length > 0) {
    for (const block of msg.blocks) {
      if (block.kind !== "tools") continue;
      for (const tool of block.tools) {
        collected.push(tool);
        seenInMsg.add(tool.id);
      }
    }
  }

  const fallbackLists = [msg.toolCalls, msg.tools];
  for (const list of fallbackLists) {
    if (!list || list.length === 0) continue;
    for (const tool of list) {
      if (seenInMsg.has(tool.id)) continue;
      collected.push(tool);
      seenInMsg.add(tool.id);
    }
  }

  return collected;
}

function extractAssistantProse(msg: MessageItem): string {
  if (msg.blocks && msg.blocks.length > 0) {
    const parts: string[] = [];
    for (const block of msg.blocks) {
      if (block.kind === "text" && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
    if (parts.length > 0) {
      return parts.join("\n\n");
    }
  }
  return msg.content?.trim() ?? "";
}

function extractLatestThinkingCue(msg: MessageItem): string | undefined {
  let raw: string | undefined;
  if (msg.blocks && msg.blocks.length > 0) {
    for (let i = msg.blocks.length - 1; i >= 0; i -= 1) {
      const blk = msg.blocks[i];
      if (blk?.kind === "reasoning" && blk.text.trim()) {
        raw = blk.text;
        break;
      }
    }
  }
  if (!raw && msg.thinking?.trim()) {
    raw = msg.thinking;
  }
  if (!raw) return undefined;
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, "").trim())
    .filter(Boolean);
  const candidate = lines.at(-1) ?? raw;
  return collapseInlineText(candidate, MAX_ACTIVE_ACTION_CHARS);
}

function resolveToolStepSummary(tool: ToolCallItem): string {
  if (isBuiltinMetisWorkTool(tool)) {
    const combined = formatBuiltinMetisWorkStepSummary(tool);
    return collapseInlineText(combined, MAX_ACTIVE_ACTION_CHARS) ?? combined;
  }
  const brief =
    tool.brief && !isRedundantToolDisplaySubtitle(tool.brief, tool)
      ? collapseInlineText(tool.brief, MAX_ACTIVE_ACTION_CHARS)
      : undefined;
  const summary =
    tool.summary && !isRedundantToolDisplaySubtitle(tool.summary, tool)
      ? collapseInlineText(tool.summary, MAX_ACTIVE_ACTION_CHARS)
      : undefined;
  return (
    brief ??
    summary ??
    collapseInlineText(tool.command ?? "", MAX_ACTIVE_ACTION_CHARS) ??
    formatToolDisplayName(tool)
  );
}

/**
 * Project canonical subagent step timeline, step counters, active action cue, and final
 * assistant summary directly from the child session's messages (`messagesBySession[childId]`),
 * ensuring 1:1 parity between the external parent card and the internal child session view.
 */
export function projectSubagentStepsFromChildMessages(
  childMessages: readonly MessageItem[] | undefined,
): ProjectedSubagentProcess {
  if (!childMessages || childMessages.length === 0) {
    return {
      steps: [],
      stepPreviews: [],
      totalSteps: 0,
      completedSteps: 0,
      runningSteps: 0,
      errorSteps: 0,
      hasStreamingMessage: false,
    };
  }

  const orderedIds: string[] = [];
  const byId = new Map<string, ToolCallItem>();
  let hasStreamingMessage = false;

  for (const msg of childMessages) {
    if (!msg || msg.role !== "assistant" || msg.receipt) continue;
    if (msg.streaming === true) {
      hasStreamingMessage = true;
    }
    const msgTools = extractMessageToolCalls(msg);
    for (const tool of msgTools) {
      const prev = byId.get(tool.id);
      if (prev) {
        byId.set(tool.id, mergeProjectedToolCall(prev, tool));
      } else {
        orderedIds.push(tool.id);
        byId.set(tool.id, tool);
      }
    }
  }

  const steps: ToolCallItem[] = [];
  const stepPreviews: SubagentStepPreview[] = [];
  let completedSteps = 0;
  let runningSteps = 0;
  let errorSteps = 0;

  for (const id of orderedIds) {
    const tool = byId.get(id)!;
    steps.push(tool);
    if (tool.status === "running") runningSteps += 1;
    else if (tool.status === "error") errorSteps += 1;
    else completedSteps += 1;

    const toolKind =
      tool.toolKind ??
      classifyMetisToolKind({
        name: tool.name,
        mcpServer: tool.mcpServer,
        delegatedChildSessionId:
          tool.delegatedChildSessionId ?? tool.subagentSessionId,
      });

    stepPreviews.push({
      id: tool.id,
      name: tool.name,
      toolKind,
      summary: resolveToolStepSummary(tool),
      status: tool.status,
      ...(tool.durationMs > 0 ? { durationMs: tool.durationMs } : {}),
      ...(tool.mcpServer ? { mcpServer: tool.mcpServer } : {}),
      ...(tool.mcpTool ? { mcpTool: tool.mcpTool } : {}),
    });
  }

  let activeAction: string | undefined;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (step.status === "running") {
      activeAction = resolveToolStepSummary(step);
      break;
    }
  }
  if (!activeAction && hasStreamingMessage) {
    for (let i = childMessages.length - 1; i >= 0; i -= 1) {
      const msg = childMessages[i];
      if (!msg || msg.role !== "assistant" || msg.receipt) continue;
      if (msg.streaming) {
        activeAction = extractLatestThinkingCue(msg);
        if (activeAction) break;
      }
    }
  }

  let finalSummary: string | undefined;
  for (let i = childMessages.length - 1; i >= 0; i -= 1) {
    const msg = childMessages[i];
    if (!msg || msg.role !== "assistant" || msg.receipt) continue;
    if (msg.streaming === true) continue;
    const prose = extractAssistantProse(msg);
    if (prose) {
      finalSummary =
        prose.length > MAX_FINAL_SUMMARY_CHARS
          ? `${prose.slice(0, MAX_FINAL_SUMMARY_CHARS - 1)}…`
          : prose;
      break;
    }
  }

  return {
    steps,
    stepPreviews,
    totalSteps: steps.length,
    completedSteps,
    runningSteps,
    errorSteps,
    ...(activeAction ? { activeAction } : {}),
    ...(finalSummary ? { finalSummary } : {}),
    hasStreamingMessage,
  };
}
