import { isSubagentDelegationToolName } from "@metis/protocol/runtime";
import type {
  AssistantBlock,
  MessageItem,
  SubagentProgressSummary,
  SubagentStepPreview,
  ToolCallItem,
} from "./types";

export const SYNTHETIC_SUBAGENT_TOOL_PREFIX = "subagent:";
const MAX_SUBAGENT_RECENT_STEPS = 12;
const MAX_NESTED_TOOL_CALLS = 24;

export interface SettleRunningToolTreeOptions {
  readonly terminalStatus?: "done" | "error";
  readonly nowMs?: number;
}

export interface SettleDelegatedSubagentOptions {
  readonly nowMs?: number;
  readonly elapsedMs?: number;
}

function isValidPositiveTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function earliestValidTimestamp(
  ...values: ReadonlyArray<number | undefined>
): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (!isValidPositiveTimestamp(value)) continue;
    if (best === undefined || value < best) {
      best = value;
    }
  }
  return best;
}

function isSubagentLikeTool(tool: ToolCallItem): boolean {
  return Boolean(
    tool.toolKind === "subagent" ||
      tool.delegatedChildSessionId ||
      tool.subagentSessionId ||
      tool.id.startsWith(SYNTHETIC_SUBAGENT_TOOL_PREFIX) ||
      isSubagentDelegationToolName(tool.name),
  );
}

function settleSubagentProgress(
  progress: SubagentProgressSummary,
  terminalStatus: "done" | "error",
): { readonly progress: SubagentProgressSummary; readonly changed: boolean } {
  const hasRunningRecent = progress.recentSteps.some(
    (step) => step.status === "running",
  );
  if (
    progress.runningSteps <= 0 &&
    progress.activeAction === undefined &&
    !hasRunningRecent
  ) {
    return { progress, changed: false };
  }

  let recentRunningCount = 0;
  const recentSteps: SubagentStepPreview[] = progress.recentSteps.map((step) => {
    if (step.status !== "running") return step;
    recentRunningCount += 1;
    return { ...step, status: terminalStatus };
  });

  const settledRunningCount = Math.max(progress.runningSteps, recentRunningCount);
  const completedSteps =
    terminalStatus === "done"
      ? progress.completedSteps + settledRunningCount
      : progress.completedSteps;
  const failedSteps =
    terminalStatus === "error"
      ? progress.failedSteps + settledRunningCount
      : progress.failedSteps;

  const { activeAction: _dropActive, ...rest } = progress;
  return {
    progress: {
      ...rest,
      completedSteps,
      runningSteps: 0,
      failedSteps,
      recentSteps,
    },
    changed: true,
  };
}

function settleToolItem(
  tool: ToolCallItem,
  terminalStatus: "done" | "error",
  nowMs?: number,
  explicitElapsedMs?: number,
): { readonly tool: ToolCallItem; readonly changed: boolean } {
  let changed = false;

  let nextNested = tool.nestedToolCalls;
  if (tool.nestedToolCalls && tool.nestedToolCalls.length > 0) {
    let nestedChanged = false;
    const mapped = tool.nestedToolCalls.map((child) => {
      const res = settleToolItem(child, terminalStatus, nowMs);
      if (res.changed) nestedChanged = true;
      return res.tool;
    });
    if (nestedChanged) {
      nextNested = mapped;
      changed = true;
    }
  }

  let nextProgress = tool.subagentProgress;
  if (tool.subagentProgress) {
    const res = settleSubagentProgress(tool.subagentProgress, terminalStatus);
    if (res.changed) {
      nextProgress = res.progress;
      changed = true;
    }
  }

  let nextStatus = tool.status;
  let nextDurationMs = tool.durationMs;
  if (tool.status === "running") {
    nextStatus = terminalStatus;
    changed = true;
    if (nextDurationMs <= 0) {
      if (
        typeof explicitElapsedMs === "number" &&
        Number.isFinite(explicitElapsedMs) &&
        explicitElapsedMs > 0
      ) {
        nextDurationMs = Math.round(explicitElapsedMs);
      } else if (
        isValidPositiveTimestamp(tool.startedAtMs) &&
        isValidPositiveTimestamp(nowMs)
      ) {
        nextDurationMs = Math.max(0, Math.round(nowMs - tool.startedAtMs));
      }
    }
  } else if (
    nextDurationMs <= 0 &&
    typeof explicitElapsedMs === "number" &&
    Number.isFinite(explicitElapsedMs) &&
    explicitElapsedMs > 0
  ) {
    nextDurationMs = Math.round(explicitElapsedMs);
    changed = true;
  }

  if (tool.streaming === true) {
    changed = true;
  }

  if (!changed) {
    return { tool, changed: false };
  }

  const { streaming: _dropStreaming, ...rest } = tool;
  return {
    tool: {
      ...rest,
      status: nextStatus,
      durationMs: nextDurationMs,
      ...(nextProgress !== undefined ? { subagentProgress: nextProgress } : {}),
      ...(nextNested !== undefined ? { nestedToolCalls: nextNested } : {}),
    },
    changed: true,
  };
}

function mapToolBlocks(
  blocks: AssistantBlock[] | undefined,
  mapper: (tool: ToolCallItem) => { readonly tool: ToolCallItem; readonly changed: boolean },
): boolean {
  if (!blocks) return false;
  let changed = false;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const block = blocks[bi];
    if (block?.kind !== "tools") continue;
    let blockChanged = false;
    const nextTools = block.tools.map((tool) => {
      const res = mapper(tool);
      if (res.changed) blockChanged = true;
      return res.tool;
    });
    if (blockChanged) {
      blocks[bi] = { kind: "tools", tools: nextTools };
      changed = true;
    }
  }
  return changed;
}

function mapMessageToolArrays(
  msg: MessageItem,
  mapper: (tool: ToolCallItem) => { readonly tool: ToolCallItem; readonly changed: boolean },
): boolean {
  let changed = false;
  if (msg.toolCalls) {
    let listChanged = false;
    const nextToolCalls = msg.toolCalls.map((tool) => {
      const res = mapper(tool);
      if (res.changed) listChanged = true;
      return res.tool;
    });
    if (listChanged) {
      msg.toolCalls = nextToolCalls;
      if (msg.tools) {
        msg.tools = nextToolCalls.map((t) => ({ ...t }));
      }
      changed = true;
    } else if (msg.tools) {
      let toolsChanged = false;
      const nextTools = msg.tools.map((tool) => {
        const res = mapper(tool);
        if (res.changed) toolsChanged = true;
        return res.tool;
      });
      if (toolsChanged) {
        msg.tools = nextTools;
        changed = true;
      }
    }
  } else if (msg.tools) {
    let toolsChanged = false;
    const nextTools = msg.tools.map((tool) => {
      const res = mapper(tool);
      if (res.changed) toolsChanged = true;
      return res.tool;
    });
    if (toolsChanged) {
      msg.tools = nextTools;
      changed = true;
    }
  }
  return changed;
}

/**
 * Recursively settle all running tools across a message list, including
 * `nestedToolCalls` and `subagentProgress`, while keeping `blocks`,
 * `committedBlocks`, `toolCalls`, and `tools` synchronized.
 */
export function settleRunningToolTree(
  messages: MessageItem[],
  options?: SettleRunningToolTreeOptions,
): boolean {
  const terminalStatus = options?.terminalStatus ?? "done";
  const nowMs = options?.nowMs;
  const settle = (tool: ToolCallItem) =>
    settleToolItem(tool, terminalStatus, nowMs);

  let changed = false;
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    if (mapToolBlocks(msg.blocks, settle)) changed = true;
    if (mapToolBlocks(msg.committedBlocks, settle)) changed = true;
    if (mapMessageToolArrays(msg, settle)) changed = true;
  }
  return changed;
}

/**
 * When subsequent assistant prose arrives after an earlier `{ kind: "tools" }`
 * block in the same message, settle earlier running non-subagent tools while
 * preserving genuinely concurrent background subagent delegations.
 */
export function settlePriorNonSubagentTools(
  msg: MessageItem,
  beforeBlockIndex: number,
  nowMs?: number,
): boolean {
  if (!msg.blocks || beforeBlockIndex <= 0) return false;
  const limit = Math.min(beforeBlockIndex, msg.blocks.length);
  const settledById = new Map<string, ToolCallItem>();
  let changed = false;

  for (let bi = 0; bi < limit; bi += 1) {
    const block = msg.blocks[bi];
    if (block?.kind !== "tools") continue;
    let blockChanged = false;
    const nextTools = block.tools.map((tool) => {
      if (isSubagentLikeTool(tool)) return tool;
      const res = settleToolItem(tool, "done", nowMs);
      if (!res.changed) return tool;
      blockChanged = true;
      settledById.set(res.tool.id, res.tool);
      return res.tool;
    });
    if (blockChanged) {
      msg.blocks[bi] = { kind: "tools", tools: nextTools };
      changed = true;
    }
  }

  if (!changed || settledById.size === 0) return false;

  const syncSettled = (tool: ToolCallItem) => {
    const replacement = settledById.get(tool.id);
    if (!replacement) return { tool, changed: false };
    return { tool: { ...replacement }, changed: true };
  };
  mapToolBlocks(msg.committedBlocks, syncSettled);
  mapMessageToolArrays(msg, syncSettled);
  return true;
}

function matchesDelegatedChild(tool: ToolCallItem, childSessionId: string): boolean {
  return (
    tool.delegatedChildSessionId === childSessionId ||
    (tool.subagentSessionId === childSessionId && !tool.originChildSessionId) ||
    tool.id === `${SYNTHETIC_SUBAGENT_TOOL_PREFIX}${childSessionId}`
  );
}

/**
 * Immediately settle any parent delegation `ToolCallItem` associated with
 * `childSessionId` (including its `nestedToolCalls` and `subagentProgress`).
 */
export function settleDelegatedSubagentTool(
  messages: MessageItem[],
  childSessionId: string,
  terminalStatus: "done" | "error",
  options?: SettleDelegatedSubagentOptions,
): boolean {
  if (!childSessionId) return false;
  const settleMatched = (tool: ToolCallItem) => {
    if (!matchesDelegatedChild(tool, childSessionId)) {
      return { tool, changed: false };
    }
    return settleToolItem(
      tool,
      terminalStatus,
      options?.nowMs,
      options?.elapsedMs,
    );
  };

  let changed = false;
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    if (mapToolBlocks(msg.blocks, settleMatched)) changed = true;
    if (mapToolBlocks(msg.committedBlocks, settleMatched)) changed = true;
    if (mapMessageToolArrays(msg, settleMatched)) changed = true;
  }
  return changed;
}

function mergeSubagentProgressPure(
  primary: SubagentProgressSummary | undefined,
  secondary: SubagentProgressSummary | undefined,
): SubagentProgressSummary | undefined {
  if (!primary) {
    return secondary
      ? { ...secondary, recentSteps: secondary.recentSteps.map((s) => ({ ...s })) }
      : undefined;
  }
  if (!secondary) {
    return { ...primary, recentSteps: primary.recentSteps.map((s) => ({ ...s })) };
  }

  const stepMap = new Map<string, SubagentStepPreview>();
  for (const step of secondary.recentSteps) {
    stepMap.set(step.id, { ...step });
  }
  for (const step of primary.recentSteps) {
    const prev = stepMap.get(step.id);
    if (!prev) {
      stepMap.set(step.id, { ...step });
    } else {
      const status =
        prev.status !== "running" && step.status === "running"
          ? prev.status
          : step.status;
      stepMap.set(step.id, {
        ...prev,
        ...step,
        status,
        name: step.name && step.name !== "tool" ? step.name : prev.name,
        toolKind: step.toolKind !== "other" ? step.toolKind : prev.toolKind,
        summary: step.summary || prev.summary,
        ...(step.durationMs !== undefined
          ? { durationMs: step.durationMs }
          : prev.durationMs !== undefined
            ? { durationMs: prev.durationMs }
            : {}),
      });
    }
  }

  const allSteps = [...stepMap.values()];
  const recentSteps =
    allSteps.length > MAX_SUBAGENT_RECENT_STEPS
      ? allSteps.slice(-MAX_SUBAGENT_RECENT_STEPS)
      : allSteps;

  const primaryTruncated = primary.totalSteps > primary.recentSteps.length;
  const secondaryTruncated = secondary.totalSteps > secondary.recentSteps.length;

  let completedSteps = 0;
  let runningSteps = 0;
  let failedSteps = 0;
  let totalSteps = 0;

  if (!primaryTruncated && !secondaryTruncated) {
    totalSteps = allSteps.length;
    for (const step of allSteps) {
      if (step.status === "done") completedSteps += 1;
      else if (step.status === "running") runningSteps += 1;
      else if (step.status === "error") failedSteps += 1;
    }
  } else {
    const primaryIds = new Set(primary.recentSteps.map((s) => s.id));
    let overlapCount = 0;
    let overlapDone = 0;
    let overlapRunning = 0;
    let overlapFailed = 0;
    for (const step of secondary.recentSteps) {
      if (!primaryIds.has(step.id)) continue;
      overlapCount += 1;
      if (step.status === "done") overlapDone += 1;
      else if (step.status === "running") overlapRunning += 1;
      else if (step.status === "error") overlapFailed += 1;
    }
    totalSteps = Math.max(
      allSteps.length,
      primary.totalSteps + secondary.totalSteps - overlapCount,
    );
    completedSteps = Math.max(
      0,
      primary.completedSteps + secondary.completedSteps - overlapDone,
    );
    runningSteps = Math.max(
      0,
      primary.runningSteps + secondary.runningSteps - overlapRunning,
    );
    failedSteps = Math.max(
      0,
      primary.failedSteps + secondary.failedSteps - overlapFailed,
    );
  }

  let activeAction: string | undefined;
  for (let i = recentSteps.length - 1; i >= 0; i -= 1) {
    const candidate = recentSteps[i]!;
    if (candidate.status === "running") {
      activeAction = candidate.summary || candidate.name;
      break;
    }
  }
  const tailStep = recentSteps[recentSteps.length - 1];
  const latestSummary = tailStep
    ? tailStep.summary || tailStep.name
    : (primary.latestSummary ?? secondary.latestSummary);
  const lastUpdatedMs =
    primary.lastUpdatedMs !== undefined && secondary.lastUpdatedMs !== undefined
      ? Math.max(primary.lastUpdatedMs, secondary.lastUpdatedMs)
      : (primary.lastUpdatedMs ?? secondary.lastUpdatedMs);

  return {
    ...(activeAction ? { activeAction } : {}),
    completedSteps,
    runningSteps,
    failedSteps,
    totalSteps,
    ...(latestSummary ? { latestSummary } : {}),
    ...(lastUpdatedMs !== undefined ? { lastUpdatedMs } : {}),
    recentSteps,
  };
}

function mergeNestedToolListsPure(
  primary: readonly ToolCallItem[] | undefined,
  secondary: readonly ToolCallItem[] | undefined,
): readonly ToolCallItem[] | undefined {
  if (!primary?.length && !secondary?.length) return undefined;
  const byId = new Map<string, ToolCallItem>();
  for (const item of secondary ?? []) {
    byId.set(item.id, { ...item });
  }
  for (const item of primary ?? []) {
    const prev = byId.get(item.id);
    if (!prev) {
      byId.set(item.id, { ...item });
      continue;
    }
    const status =
      prev.status !== "running" && item.status === "running"
        ? prev.status
        : item.status;
    const startedAtMs = earliestValidTimestamp(prev.startedAtMs, item.startedAtMs);
    const merged: ToolCallItem = {
      ...prev,
      ...item,
      status,
      name: item.name && item.name !== "tool" ? item.name : prev.name,
      summary: item.summary || prev.summary,
      ...(item.brief ?? prev.brief ? { brief: item.brief ?? prev.brief } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(item.toolKind && item.toolKind !== "other"
        ? { toolKind: item.toolKind }
        : prev.toolKind
          ? { toolKind: prev.toolKind }
          : {}),
      ...(item.inputPreview ?? prev.inputPreview
        ? { inputPreview: item.inputPreview ?? prev.inputPreview }
        : {}),
      ...(item.outputPreview ?? prev.outputPreview
        ? { outputPreview: item.outputPreview ?? prev.outputPreview }
        : {}),
      ...(item.outputTail ?? prev.outputTail
        ? { outputTail: item.outputTail ?? prev.outputTail }
        : {}),
      ...(item.viewPayload ?? prev.viewPayload
        ? { viewPayload: item.viewPayload ?? prev.viewPayload }
        : {}),
      ...(item.locations ?? prev.locations
        ? { locations: item.locations ?? prev.locations }
        : {}),
      ...(item.diff ?? prev.diff ? { diff: item.diff ?? prev.diff } : {}),
      ...(item.command ?? prev.command
        ? { command: item.command ?? prev.command }
        : {}),
      ...(item.mcpServer ?? prev.mcpServer
        ? { mcpServer: item.mcpServer ?? prev.mcpServer }
        : {}),
      ...(item.mcpTool ?? prev.mcpTool
        ? { mcpTool: item.mcpTool ?? prev.mcpTool }
        : {}),
    };
    if (status !== "running") delete merged.streaming;
    byId.set(item.id, merged);
  }
  const mergedList = [...byId.values()];
  return mergedList.length > MAX_NESTED_TOOL_CALLS
    ? mergedList.slice(-MAX_NESTED_TOOL_CALLS)
    : mergedList;
}

function findToolInMessages(
  messages: readonly MessageItem[],
  toolId: string,
): { readonly msg: MessageItem; readonly tool: ToolCallItem } | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant") continue;
    if (msg.blocks) {
      for (let bi = msg.blocks.length - 1; bi >= 0; bi -= 1) {
        const block = msg.blocks[bi];
        if (block?.kind !== "tools") continue;
        for (let ti = block.tools.length - 1; ti >= 0; ti -= 1) {
          const tool = block.tools[ti]!;
          if (tool.id === toolId) return { msg, tool };
        }
      }
    }
    const list = msg.toolCalls ?? msg.tools;
    if (list) {
      for (let ti = list.length - 1; ti >= 0; ti -= 1) {
        const tool = list[ti]!;
        if (tool.id === toolId) return { msg, tool };
      }
    }
  }
  return null;
}

function removeToolByIdFromMessage(msg: MessageItem, toolId: string): boolean {
  let removed = false;
  const filterBlocks = (
    blocks: AssistantBlock[] | undefined,
  ): AssistantBlock[] | undefined => {
    if (!blocks) return blocks;
    let blockChanged = false;
    const next: AssistantBlock[] = [];
    for (const blk of blocks) {
      if (blk.kind !== "tools") {
        next.push(blk);
        continue;
      }
      const filtered = blk.tools.filter((t) => t.id !== toolId);
      if (filtered.length !== blk.tools.length) {
        blockChanged = true;
      }
      if (filtered.length > 0) {
        next.push({ kind: "tools", tools: filtered });
      }
    }
    if (blockChanged) {
      removed = true;
      return next;
    }
    return blocks;
  };

  msg.blocks = filterBlocks(msg.blocks);
  msg.committedBlocks = filterBlocks(msg.committedBlocks);

  if (msg.toolCalls) {
    const filtered = msg.toolCalls.filter((t) => t.id !== toolId);
    if (filtered.length !== msg.toolCalls.length) {
      msg.toolCalls = filtered;
      removed = true;
    }
  }
  if (msg.tools) {
    const filtered = msg.tools.filter((t) => t.id !== toolId);
    if (filtered.length !== msg.tools.length) {
      msg.tools = filtered;
      removed = true;
    }
  }
  return removed;
}

/**
 * Merge any duplicate synthetic `subagent:<childSessionId>` card's
 * `subagentProgress`, `nestedToolCalls`, and `startedAtMs` onto the real
 * delegation `ToolCallItem`, link `delegatedChildSessionId`/`subagentSessionId`,
 * and remove the synthetic duplicate from `blocks`, `committedBlocks`,
 * `toolCalls`, and `tools`.
 */
export function mergeSyntheticSubagentCardIntoRealTool(
  messages: MessageItem[],
  realToolId: string,
  childSessionId: string,
): boolean {
  if (!realToolId || !childSessionId) return false;
  const syntheticId = `${SYNTHETIC_SUBAGENT_TOOL_PREFIX}${childSessionId}`;
  if (realToolId === syntheticId) return false;

  const realHit = findToolInMessages(messages, realToolId);
  if (!realHit) return false;

  const syntheticHit = findToolInMessages(messages, syntheticId);
  const realTool = realHit.tool;

  if (!syntheticHit) {
    if (
      realTool.delegatedChildSessionId === childSessionId &&
      realTool.subagentSessionId === childSessionId &&
      realTool.toolKind === "subagent"
    ) {
      return false;
    }
    const linked: ToolCallItem = {
      ...realTool,
      toolKind: "subagent",
      delegatedChildSessionId: childSessionId,
      subagentSessionId: childSessionId,
    };
    const replace = (t: ToolCallItem) =>
      t.id === realToolId
        ? { tool: { ...linked }, changed: true }
        : { tool: t, changed: false };
    mapToolBlocks(realHit.msg.blocks, replace);
    mapToolBlocks(realHit.msg.committedBlocks, replace);
    mapMessageToolArrays(realHit.msg, replace);
    return true;
  }

  const syntheticTool = syntheticHit.tool;
  const mergedProgress = mergeSubagentProgressPure(
    realTool.subagentProgress,
    syntheticTool.subagentProgress,
  );
  const mergedNested = mergeNestedToolListsPure(
    realTool.nestedToolCalls,
    syntheticTool.nestedToolCalls,
  );
  const mergedStartedAtMs = earliestValidTimestamp(
    realTool.startedAtMs,
    syntheticTool.startedAtMs,
  );

  const mergedRealTool: ToolCallItem = {
    ...realTool,
    toolKind: "subagent",
    delegatedChildSessionId: childSessionId,
    subagentSessionId: childSessionId,
    ...(mergedStartedAtMs !== undefined ? { startedAtMs: mergedStartedAtMs } : {}),
    ...(mergedProgress ? { subagentProgress: mergedProgress } : {}),
    ...(mergedNested ? { nestedToolCalls: mergedNested } : {}),
  };

  const replaceReal = (t: ToolCallItem) =>
    t.id === realToolId
      ? { tool: { ...mergedRealTool }, changed: true }
      : { tool: t, changed: false };
  mapToolBlocks(realHit.msg.blocks, replaceReal);
  mapToolBlocks(realHit.msg.committedBlocks, replaceReal);
  mapMessageToolArrays(realHit.msg, replaceReal);

  // Remove synthetic card from every message in which it may appear (usually syntheticHit.msg)
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    removeToolByIdFromMessage(msg, syntheticId);
  }
  return true;
}
