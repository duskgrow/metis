import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowRightLeft,
  ArrowUpRight,
  BookOpen,
  Bot,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileDiff,
  FileText,
  Globe,
  HelpCircle,
  Layers,
  ListTodo,
  Plug,
  Search,
  Settings2,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  formatDurationMs,
  type SubagentPresentationTone,
} from "@metis/client-core/presentation";
import {
  buildSubagentToolViewPayload,
  extractToolBrief,
  extractToolCommand,
  isAnyBuiltinMcpServer,
  isLazyMcpToolName,
  isMetisAgentsMcpServer,
  isMetisConfigMcpServer,
  isMetisSearchMcpServer,
  isMetisTerminalMcpServer,
  isMetisWorkMcpServer,
  isSubagentDelegationToolName,
  isSubagentManagementToolName,
  isSubagentToolName as isProtocolSubagentToolName,
  parseMcpToolCall,
  parseMetisJsonObjectLenient,
  stripMcpSyntheticInputKeys,
  WRITE_LIKE_TOOL_NAMES,
  type MetisToolDiffPreview,
  type MetisToolKind,
  type MetisToolSubagentArtifact,
  type MetisToolSubagentChildSummary,
  type MetisToolSubagentMode,
  type MetisToolSubagentViewPayload,
  type MetisToolViewPayload,
} from "@metis/protocol/runtime";
import {
  isDecisionBriefEnvelope,
  isDeliveryBriefEnvelope,
  isResearchBriefEnvelope,
  isReviewBriefEnvelope,
  isSpecBriefEnvelope,
  parseMetisArtifactUri,
  parseWorkArtifactL2Envelope,
  parseWorkSizingTier,
  type WorkArtifactL2Envelope,
} from "@metis/protocol/work";
import {
  parseInlineCodeFileRef,
  parseUserPathInput,
  pathBaseName,
  type ParsedFileReference,
} from "../bridge/path-utils";
import { parseSemanticQuestionAnswerText } from "../bridge/ask-question-semantics";
import { writeClipboardText } from "../bridge/snapshot-utils";
import {
  deriveDesktopSubagentPresentation,
  projectSubagentStepsFromChildMessages,
  type DesktopSubagentPresentation,
  type ProjectedSubagentProcess,
} from "../bridge/subagent-presentation";
import {
  buildDesktopToolViewPayload,
  classifyDesktopToolKind,
} from "../bridge/tool-call-classifier";
import {
  formatBuiltinMetisWorkStepSummary,
  formatToolDisplayName,
  isBuiltinMetisWorkTool,
  isRedundantToolDisplaySubtitle,
  resolveNormalizedMcpIdentity,
} from "../bridge/tool-display-utils";
import type {
  MessageItem,
  SessionItem,
  SubagentStepPreview,
  ToolCallItem,
  WorkStatus,
} from "../bridge/types";
import { parseAnsiText, stripAnsiText, type AnsiLine } from "./ansi-parser";
import { CodeSurface, renderHighlightedLineTokens } from "./code-surface/CodeSurface";
import { useHighlightedCodeLines } from "./code-surface/lezer-highlighter";
import { CollapsibleSpineBlock } from "./CollapsibleSpineBlock";
import { MarkdownBody } from "./MarkdownBody";
import { useLiveElapsedMs } from "./useLiveElapsedMs";
import { WorkStatusMark } from "./WorkStatusMark";
import { formatSizingTierLabel } from "./WorkArtifactBriefCards";
import {
  WORK_ARTIFACT_KIND_LABEL,
  WORK_AUTONOMY_LABEL,
  WORK_CADENCE_LABEL,
  WORK_RUN_STATUS_LABEL,
  WORK_STATUS_LABEL,
  normalizeWorkStatus,
} from "./work-view-utils";

export interface MatchedSubagentTarget {
  readonly id: string;
  readonly label?: string;
  readonly mode?: "one-shot" | "continuable" | "external" | "unknown";
  readonly status?: SessionItem["status"];
  readonly session?: SessionItem;
}

export interface ToolIoTextSegment {
  readonly text: string;
  readonly ref?: ParsedFileReference;
}

export interface FoldSignal {
  readonly version: number;
  readonly collapsed: boolean;
}

export type ToolRenderIntent =
  | "exploration"
  | "diff"
  | "delete_move"
  | "terminal"
  | "todo"
  | "ask_user"
  | "skill"
  | "mcp"
  | "subagent"
  | "generic";

export interface ExplorationRollupCounts {
  readonly read: number;
  readonly search: number;
  readonly fetch: number;
}

export interface WorkReadRollupCounts {
  readonly query: number;
  readonly recall: number;
}

export interface KnownWorkMeta {
  readonly title: string;
  readonly status?: WorkStatus;
}

export type ToolTimelineGroupEntry =
  | {
      readonly kind: "single";
      readonly tool: ToolCallItem;
      readonly intent: ToolRenderIntent;
      readonly resolvedKind: MetisToolKind;
      readonly matchedSubagent: MatchedSubagentTarget | null;
    }
  | {
      readonly kind: "exploration-rollup";
      readonly id: string;
      readonly tools: readonly ToolCallItem[];
      readonly counts: ExplorationRollupCounts;
      readonly totalDurationMs: number;
      readonly status: "running" | "done";
    }
  | {
      readonly kind: "work-read-rollup";
      readonly id: string;
      readonly tools: readonly ToolCallItem[];
      readonly counts: WorkReadRollupCounts;
      readonly totalDurationMs: number;
      readonly status: "running" | "done";
    };

export interface InlineDiffLine {
  readonly kind: "meta" | "hunk" | "add" | "del" | "ctx";
  readonly text: string;
}

export interface StructuredDiffRow {
  readonly kind: "meta" | "hunk" | "add" | "del" | "ctx";
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly sigil: "+" | "-" | " " | "";
  readonly code: string;
  readonly text: string;
}

type ToolCategoryTone =
  | "read"
  | "edit"
  | "exec"
  | "agent"
  | "web"
  | "error"
  | "neutral";

const SUBAGENT_NON_DRILLDOWN_TOOLS = new Set([
  "manage_subagents",
  "manage_subagent",
  "list_subagents",
  "agent_status",
  "agent_cancel",
]);

function isNonDrilldownSubagentTool(
  tool: Pick<ToolCallItem, "name" | "mcpServer" | "mcpTool">,
): boolean {
  const norm = tool.name.trim().toLowerCase();
  if (SUBAGENT_NON_DRILLDOWN_TOOLS.has(norm) || isSubagentManagementToolName(tool.name)) {
    return true;
  }
  const mcpToolLower = tool.mcpTool?.trim().toLowerCase();
  return Boolean(
    isMetisAgentsMcpServer(tool.mcpServer) &&
      (mcpToolLower === "agent_status" || mcpToolLower === "agent_cancel"),
  );
}

function isMetisAgentsManagementRenderable(tool: ToolCallItem): boolean {
  if (tool.viewPayload?.kind === "subagent") {
    return (
      tool.viewPayload.operation === "status" ||
      tool.viewPayload.operation === "cancel"
    );
  }
  // Never hijack an explicit foreign or shadowed MCP server (commit 35f0886 isolation).
  if (
    tool.viewPayload?.kind === "mcp" &&
    tool.viewPayload.server &&
    !isMetisAgentsMcpServer(tool.viewPayload.server)
  ) {
    return false;
  }
  if (tool.mcpServer && !isMetisAgentsMcpServer(tool.mcpServer)) {
    return false;
  }
  const mcpToolLower = tool.mcpTool?.trim().toLowerCase();
  if (
    isMetisAgentsMcpServer(tool.mcpServer) &&
    (mcpToolLower === "agent_status" || mcpToolLower === "agent_cancel")
  ) {
    return true;
  }
  return (
    (!tool.mcpServer || isMetisAgentsMcpServer(tool.mcpServer)) &&
    /(?:^|[:/._-])(agent_status|agent_cancel)$/i.test(tool.name.trim())
  );
}

function isDelegationSubagentTool(
  tool: Pick<ToolCallItem, "name" | "mcpServer" | "mcpTool">,
): boolean {
  if (isNonDrilldownSubagentTool(tool)) return false;
  if (isSubagentDelegationToolName(tool.name)) return true;
  const mcpToolLower = tool.mcpTool?.trim().toLowerCase();
  return Boolean(
    isMetisAgentsMcpServer(tool.mcpServer) &&
      (mcpToolLower === "agent_spawn" || mcpToolLower === "agent_send"),
  );
}

const TOOL_FILE_PATH_KEYS: readonly string[] = [
  "file_path",
  "filePath",
  "Path",
  "path",
  "TargetFile",
  "target_file",
  "targetFile",
  "AbsolutePath",
  "absolutePath",
  "file",
  "filename",
  "fileName",
  "sourcePath",
  "destPath",
  "old_path",
  "new_path",
  "oldPath",
  "newPath",
];

const TOOL_START_LINE_KEYS: readonly string[] = [
  "StartLine",
  "startLine",
  "start_line",
  "line",
  "offset",
];

const TOOL_END_LINE_KEYS: readonly string[] = [
  "EndLine",
  "endLine",
  "end_line",
];

const JSON_PATH_FIELD_RE =
  /"(file_path|filePath|Path|path|TargetFile|target_file|targetFile|AbsolutePath|absolutePath|file|filename|fileName|sourcePath|destPath|old_path|new_path|oldPath|newPath)"\s*:\s*"([^"\r\n\\]*(?:\\.[^"\r\n\\]*)*)"/g;

const IO_MAX_SCAN_CHARS = 32_768;
const IO_MAX_LINK_MATCHES = 64;
const MAX_INLINE_DIFF_LINES = 240;
const MAX_LCS_CELLS = 16_000;
const DIFF_CTX_FOLD_THRESHOLD = 6;
const DIFF_CTX_KEEP_EDGE = 2;
const TERMINAL_SETTLED_COLLAPSE_LINES = 30;
const TAIL_DISENGAGE_THRESHOLD_PX = 24;

export function isSubagentToolName(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase();
  if (!norm) return false;
  if (
    SUBAGENT_NON_DRILLDOWN_TOOLS.has(norm) ||
    isSubagentManagementToolName(toolName)
  ) {
    return false;
  }
  return isProtocolSubagentToolName(toolName);
}

function tryParseJsonRecord(raw?: string): Record<string, unknown> | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Preview text may be truncated; fall back to raw string matching
  }
  return null;
}

function tryPrettyJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !(
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    )
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object") {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // Not complete valid JSON
  }
  return null;
}

function looksLikeMarkdown(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 6) return false;
  if (/^#{1,3}\s+\S/m.test(trimmed)) return true;
  if (/```[\w-]*/.test(trimmed)) return true;
  if (/\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/.test(trimmed)) return true;
  if (/\*\*[^*\n]{2,}\*\*/.test(trimmed)) return true;
  const bulletLines = trimmed.match(/^(?:[-*]|\d+\.)\s+\S/gm);
  if (bulletLines && bulletLines.length >= 2) return true;
  return false;
}

function toSafeHttpUrl(raw?: string | null): string | null {
  if (!raw) return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.hostname ? parsed.href : null;
  } catch {
    return null;
  }
}

function extractDomainFromUrl(rawUrl?: string, fallback?: string): string {
  if (fallback?.trim()) return fallback.trim();
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl;
  }
}

function extractStringFields(
  rec: Record<string, unknown> | null,
  keys: readonly string[],
): string[] {
  if (!rec) return [];
  const values: string[] = [];
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      values.push(val.trim());
    }
  }
  return values;
}

function resolveSubagentViewPayload(
  tool: ToolCallItem,
): MetisToolSubagentViewPayload | undefined {
  if (tool.viewPayload?.kind === "subagent") {
    return tool.viewPayload;
  }
  return buildSubagentToolViewPayload({
    name: tool.name,
    ...(tool.mcpServer ? { mcpServer: tool.mcpServer } : {}),
    ...(tool.mcpTool ? { mcpTool: tool.mcpTool } : {}),
    status: tool.status,
    summary: tool.summary,
    ...(tool.delegatedChildSessionId || tool.subagentSessionId
      ? {
          delegatedChildSessionId:
            tool.delegatedChildSessionId ?? tool.subagentSessionId,
        }
      : {}),
    ...(tool.inputPreview !== undefined ? { rawInput: tool.inputPreview } : {}),
    ...(tool.outputTail || tool.outputPreview
      ? { fullOutputText: tool.outputTail ?? tool.outputPreview }
      : {}),
  });
}

function isMetisAgentsOperationPayload(
  tool: ToolCallItem,
  payload: MetisToolSubagentViewPayload | undefined,
): boolean {
  if (tool.mcpServer && !isMetisAgentsMcpServer(tool.mcpServer)) {
    return false;
  }
  if (isMetisAgentsMcpServer(tool.mcpServer)) return true;
  if (
    payload &&
    (payload.operation === "spawn" ||
      payload.operation === "send" ||
      payload.operation === "status" ||
      payload.operation === "cancel")
  ) {
    return true;
  }
  return /(?:^|[:/._-])(agent_spawn|agent_send|agent_status|agent_cancel)$/i.test(
    tool.name.trim(),
  );
}

function formatSubagentModeLabel(mode?: MetisToolSubagentMode): string | null {
  if (mode === "continuable") return "可续聊";
  if (mode === "one_shot") return "单轮";
  return null;
}

function classifySubagentStatusToken(
  raw?: string,
): { readonly tone: SubagentPresentationTone; readonly label: string } | null {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return null;
  if (norm === "running" || norm === "in_progress" || norm === "active") {
    return { tone: "running", label: "运行中" };
  }
  if (
    norm === "waiting_permission" ||
    norm === "approval" ||
    norm === "needs_approval"
  ) {
    return { tone: "waiting", label: "等待授权" };
  }
  if (
    norm === "waiting_question" ||
    norm === "question" ||
    norm === "needs_input"
  ) {
    return { tone: "waiting", label: "等待回复" };
  }
  if (norm === "waiting" || norm === "blocked") {
    return { tone: "waiting", label: "待处理" };
  }
  if (norm === "timeout" || norm === "timed_out") {
    return { tone: "error", label: "已超时" };
  }
  if (norm === "error" || norm === "failed") {
    return { tone: "error", label: "出错" };
  }
  if (norm === "cancelled" || norm === "canceled") {
    return { tone: "stopped", label: "已取消" };
  }
  if (norm === "stopped") {
    return { tone: "stopped", label: "已停止" };
  }
  if (norm === "completed" || norm === "done" || norm === "idle") {
    return { tone: "done", label: "已完成" };
  }
  return null;
}

function resolveSubagentChildStatusDisplay(
  status?: string,
  state?: string,
): { readonly tone: SubagentPresentationTone; readonly label: string } {
  return (
    classifySubagentStatusToken(status) ??
    classifySubagentStatusToken(state) ?? {
      tone: "done",
      label: status?.trim() || state?.trim() || "未知",
    }
  );
}

function formatSubagentByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSubagentByteRange(
  offset?: number,
  nextOffset?: number,
  totalBytes?: number,
): string | null {
  if (totalBytes === undefined && offset === undefined && nextOffset === undefined) {
    return null;
  }
  if (
    (totalBytes ?? 0) === 0 &&
    (offset ?? 0) === 0 &&
    (nextOffset ?? 0) === 0
  ) {
    return null;
  }
  if (
    offset !== undefined &&
    nextOffset !== undefined &&
    totalBytes !== undefined
  ) {
    if (offset === 0 && nextOffset >= totalBytes) {
      return formatSubagentByteSize(totalBytes);
    }
    return `${offset.toLocaleString()}–${nextOffset.toLocaleString()} / ${formatSubagentByteSize(totalBytes)}`;
  }
  if (totalBytes !== undefined) {
    return formatSubagentByteSize(totalBytes);
  }
  if (offset !== undefined && nextOffset !== undefined) {
    return `${offset.toLocaleString()}–${nextOffset.toLocaleString()} B`;
  }
  return null;
}

function shortSubagentSessionId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 24) return trimmed;
  return `${trimmed.slice(0, 12)}…${trimmed.slice(-6)}`;
}

function extractSubagentGoalFirstLine(prompt?: string): string | undefined {
  if (!prompt) return undefined;
  const lines = prompt.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Skip bare 6-field brief heading lines like "Goal:" or "目标：" so the header shows real intent
    if (/^(?:#{1,3}\s*)?(?:goal|objective|task|目标|任务)\s*[:：]?\s*$/i.test(line)) {
      continue;
    }
    const stripped = line.replace(/^(?:goal|objective|task|目标|任务)\s*[:：]\s*/i, "").trim();
    if (stripped) return stripped;
  }
  return undefined;
}

function SubagentMicroDot({ tone }: { tone: SubagentPresentationTone }) {
  if (tone === "error") {
    return (
      <AlertCircle
        size={12}
        className="tool-status-danger-icon"
        aria-hidden="true"
      />
    );
  }
  return <span className={`tool-micro-dot is-${tone}`} aria-hidden="true" />;
}

export function matchSubagentChildForTool(
  tool: ToolCallItem,
  parentSession: SessionItem | null | undefined,
  allSessions: readonly SessionItem[],
): MatchedSubagentTarget | null {
  if (!parentSession) return null;
  if (isNonDrilldownSubagentTool(tool)) {
    return null;
  }

  const sessionById = new Map<string, SessionItem>();
  for (const s of allSessions) sessionById.set(s.id, s);

  const candidates = new Map<string, MatchedSubagentTarget>();
  for (const s of allSessions) {
    if (s.parentSessionId === parentSession.id && s.origin === "subagent") {
      candidates.set(s.id, {
        id: s.id,
        label: s.subagentLabel || s.subagentName || s.title,
        mode: s.subagentMode,
        status: s.status,
        session: s,
      });
    }
  }
  if (parentSession.subagentChildren) {
    for (const child of parentSession.subagentChildren) {
      if (candidates.has(child.id)) continue;
      const existing = sessionById.get(child.id);
      if (child.mode === "external" && !existing) continue;
      candidates.set(child.id, {
        id: child.id,
        label:
          existing?.subagentLabel ||
          existing?.subagentName ||
          existing?.title ||
          child.label ||
          child.name,
        mode: existing?.subagentMode ?? child.mode,
        status: existing?.status,
        ...(existing ? { session: existing } : {}),
      });
    }
  }

  // 0. Explicit tool.delegatedChildSessionId / subagentSessionId / originChildSessionId match
  const explicitChildId =
    tool.delegatedChildSessionId?.trim() ||
    tool.subagentSessionId?.trim() ||
    tool.originChildSessionId?.trim();
  if (explicitChildId) {
    const exactCand = candidates.get(explicitChildId);
    if (exactCand) return exactCand;
    const directSession = sessionById.get(explicitChildId);
    if (directSession && directSession.id !== parentSession.id) {
      return {
        id: directSession.id,
        label:
          directSession.subagentLabel ||
          directSession.subagentName ||
          directSession.title,
        mode: directSession.subagentMode,
        status: directSession.status,
        session: directSession,
      };
    }
  }

  const candidateList = Array.from(candidates.values());
  if (candidateList.length === 0) return null;

  const inputRec = tryParseJsonRecord(tool.inputPreview);
  const outputRec = tryParseJsonRecord(tool.outputPreview);
  const subagentPayload = resolveSubagentViewPayload(tool);

  // 1. Direct child session ID match in parsed JSON fields, viewPayload, or raw preview text
  const idFields = [
    ...(subagentPayload?.childSessionId ? [subagentPayload.childSessionId] : []),
    ...extractStringFields(outputRec, [
      "childSessionId",
      "child_session_id",
      "subagentSessionId",
      "subagent_session_id",
      "sessionId",
      "session_id",
      "subagentId",
      "agentId",
      "id",
    ]),
    ...extractStringFields(inputRec, [
      "childSessionId",
      "child_session_id",
      "subagentSessionId",
      "subagent_session_id",
      "sessionId",
      "session_id",
      "subagentId",
      "agentId",
    ]),
  ];
  for (const rawId of idFields) {
    const exact = candidates.get(rawId);
    if (exact) return exact;
  }

  const haystack = [
    tool.outputPreview ?? "",
    tool.inputPreview ?? "",
    tool.summary,
  ]
    .filter(Boolean)
    .join("\n");
  for (const cand of candidateList) {
    if (cand.id.length >= 4 && haystack.includes(cand.id)) {
      return cand;
    }
  }

  if (!isDelegationSubagentTool(tool)) return null;

  // 2. Match by label / name / title / Role (and TypeName as lower-priority fallback)
  const primaryHints = [
    ...(subagentPayload?.role ? [subagentPayload.role] : []),
    ...(subagentPayload?.title ? [subagentPayload.title] : []),
    ...extractStringFields(inputRec, [
      "Role",
      "role",
      "Name",
      "Label",
      "Title",
      "label",
      "name",
      "title",
      "subagent",
      "agent",
      "task",
      "description",
    ]),
    ...extractStringFields(outputRec, [
      "Role",
      "role",
      "Name",
      "Label",
      "Title",
      "label",
      "name",
      "title",
    ]),
    tool.summary,
  ]
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v.length >= 2);

  const typeHints = [
    ...extractStringFields(inputRec, ["TypeName", "typeName"]),
    ...extractStringFields(outputRec, ["TypeName", "typeName"]),
  ]
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v.length >= 2);

  const primaryNamesOf = (cand: MatchedSubagentTarget): string[] => {
    const s = sessionById.get(cand.id);
    return [cand.label, s?.subagentLabel, s?.title]
      .filter((v): v is string => Boolean(v && v.trim()))
      .map((v) => v.trim().toLowerCase());
  };

  const allNamesOf = (cand: MatchedSubagentTarget): string[] => {
    const s = sessionById.get(cand.id);
    return [cand.label, s?.subagentLabel, s?.subagentName, s?.title]
      .filter((v): v is string => Boolean(v && v.trim()))
      .map((v) => v.trim().toLowerCase());
  };

  if (primaryHints.length > 0) {
    for (const cand of candidateList) {
      const names = allNamesOf(cand);
      for (const name of names) {
        if (primaryHints.some((h) => h === name)) return cand;
      }
    }
    for (const cand of candidateList) {
      const names = primaryNamesOf(cand).filter((v) => v.length >= 3);
      for (const name of names) {
        if (
          primaryHints.some(
            (h) =>
              h.includes(name) || (h.length >= 3 && name.includes(h)),
          )
        ) {
          return cand;
        }
      }
    }
    const nameMatches: MatchedSubagentTarget[] = [];
    for (const cand of candidateList) {
      const subName = sessionById
        .get(cand.id)
        ?.subagentName?.trim()
        .toLowerCase();
      if (!subName || subName.length < 3) continue;
      if (
        primaryHints.some(
          (h) =>
            h.includes(subName) || (h.length >= 3 && subName.includes(h)),
        )
      ) {
        nameMatches.push(cand);
      }
    }
    if (nameMatches.length === 1) return nameMatches[0]!;
  }

  if (typeHints.length > 0) {
    const exactTypeMatches = candidateList.filter((cand) => {
      const names = allNamesOf(cand);
      return names.some((name) => typeHints.some((h) => h === name));
    });
    if (exactTypeMatches.length === 1) return exactTypeMatches[0]!;

    const partialTypeMatches = candidateList.filter((cand) => {
      const names = allNamesOf(cand).filter((v) => v.length >= 3);
      return names.some((name) =>
        typeHints.some(
          (h) => h.includes(name) || (h.length >= 3 && name.includes(h)),
        ),
      );
    });
    if (partialTypeMatches.length === 1) return partialTypeMatches[0]!;
  }

  // 3. Unambiguous single-child fallback for subagent tool cards
  if (candidateList.length === 1) {
    return candidateList[0] ?? null;
  }

  return null;
}

export function formatToolDuration(ms: number): string {
  return formatDurationMs(ms, { variant: "detailed" });
}

function isLongToolText(text: string): boolean {
  if (text.length > 800) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > 12) return true;
    }
  }
  return false;
}

function readPositiveIntField(
  rec: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "number" && Number.isInteger(val) && val >= 1) {
      return val;
    }
  }
  return undefined;
}

function parseStructuredPathValue(raw: string): ParsedFileReference | null {
  const inline = parseInlineCodeFileRef(raw);
  if (inline) return inline;
  const trimmed = raw.trim();
  if (!trimmed || !/\s/.test(trimmed)) return null;
  if (
    !trimmed.startsWith("/") &&
    !/^~[/\\]/.test(trimmed) &&
    !/^[A-Za-z]:[/\\]/.test(trimmed) &&
    !/^file:\/\//i.test(trimmed)
  ) {
    return null;
  }
  const parsed = parseUserPathInput(trimmed);
  if (!parsed || parsed.isExplicitDir) return null;
  const base = pathBaseName(parsed.rawPath);
  if (!base || base === "/" || !/[A-Za-z0-9]/.test(base)) return null;
  return {
    rawPath: parsed.rawPath,
    ...(parsed.startLine !== undefined ? { startLine: parsed.startLine } : {}),
    ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
  };
}

function cleanCandidateToken(rawToken: string): string {
  let token = rawToken.trim();
  while (
    token.length > 0 &&
    (token.startsWith("(") ||
      token.startsWith("[") ||
      token.startsWith("{") ||
      token.startsWith('"') ||
      token.startsWith("'") ||
      token.startsWith("`"))
  ) {
    token = token.slice(1);
  }
  while (
    token.length > 0 &&
    (token.endsWith(")") ||
      token.endsWith("]") ||
      token.endsWith("}") ||
      token.endsWith('"') ||
      token.endsWith("'") ||
      token.endsWith("`") ||
      token.endsWith(",") ||
      token.endsWith(";") ||
      token.endsWith(":") ||
      token.endsWith("."))
  ) {
    token = token.slice(0, -1);
  }
  return token;
}

export function extractFirstFileRefFromText(
  text?: string | null,
): ParsedFileReference | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const whole = parseInlineCodeFileRef(trimmed);
  if (whole) return whole;
  for (const rawPart of trimmed.split(/\s+/)) {
    if (!rawPart || rawPart.includes("=")) continue;
    const cleaned = cleanCandidateToken(rawPart);
    if (!cleaned) continue;
    const ref = parseInlineCodeFileRef(cleaned);
    if (ref) return ref;
  }
  return null;
}

export function extractPrimaryToolFileRef(
  tool: Pick<ToolCallItem, "summary" | "inputPreview">,
): ParsedFileReference | null {
  const inputRec = tryParseJsonRecord(tool.inputPreview);
  if (inputRec) {
    for (const key of TOOL_FILE_PATH_KEYS) {
      const val = inputRec[key];
      if (typeof val !== "string" || !val.trim()) continue;
      const parsed = parseStructuredPathValue(val);
      if (!parsed) continue;
      if (parsed.startLine !== undefined) return parsed;
      const startLine = readPositiveIntField(inputRec, TOOL_START_LINE_KEYS);
      const rawEnd = readPositiveIntField(inputRec, TOOL_END_LINE_KEYS);
      const endLine =
        startLine !== undefined && rawEnd !== undefined && rawEnd > startLine
          ? rawEnd
          : undefined;
      return {
        rawPath: parsed.rawPath,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      };
    }
  }
  return extractFirstFileRefFromText(tool.summary);
}

function resolveStructuredFileRef(
  tool: ToolCallItem,
): ParsedFileReference | null {
  if (tool.viewPayload?.kind === "read" && tool.viewPayload.path.trim()) {
    return {
      rawPath: tool.viewPayload.path.trim(),
      ...(tool.viewPayload.startLine !== undefined
        ? { startLine: tool.viewPayload.startLine }
        : {}),
      ...(tool.viewPayload.endLine !== undefined &&
      (tool.viewPayload.startLine === undefined ||
        tool.viewPayload.endLine > tool.viewPayload.startLine)
        ? { endLine: tool.viewPayload.endLine }
        : {}),
    };
  }
  if (tool.viewPayload?.kind === "edit" && tool.viewPayload.path?.trim()) {
    return {
      rawPath: tool.viewPayload.path.trim(),
      ...(tool.viewPayload.newStartLine !== undefined
        ? { startLine: tool.viewPayload.newStartLine }
        : {}),
    };
  }
  if (tool.viewPayload?.kind === "skill" && tool.viewPayload.path?.trim()) {
    return { rawPath: tool.viewPayload.path.trim() };
  }
  const firstLoc = tool.locations?.[0];
  if (firstLoc?.path?.trim()) {
    const startLine =
      firstLoc.line !== undefined && firstLoc.line >= 1
        ? firstLoc.line
        : undefined;
    const endLine =
      startLine !== undefined &&
      firstLoc.endLine !== undefined &&
      firstLoc.endLine > startLine
        ? firstLoc.endLine
        : undefined;
    return {
      rawPath: firstLoc.path.trim(),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }
  if (tool.diff?.path?.trim()) {
    return { rawPath: tool.diff.path.trim() };
  }
  return extractPrimaryToolFileRef(tool);
}

function unescapeJsonString(raw: string): string {
  if (!raw.includes("\\")) return raw;
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\\\/g, "\\");
  }
}

export function tokenizeToolIoFileRefs(text: string): ToolIoTextSegment[] {
  if (!text || text.length > IO_MAX_SCAN_CHARS) {
    return [{ text }];
  }

  interface MatchSpan {
    readonly start: number;
    readonly end: number;
    readonly ref: ParsedFileReference;
  }
  const spans: MatchSpan[] = [];

  JSON_PATH_FIELD_RE.lastIndex = 0;
  let jsonMatch: RegExpExecArray | null;
  while (
    spans.length < IO_MAX_LINK_MATCHES &&
    (jsonMatch = JSON_PATH_FIELD_RE.exec(text)) !== null
  ) {
    const fullMatch = jsonMatch[0];
    const rawValue = jsonMatch[2];
    if (!rawValue) continue;
    const decoded = unescapeJsonString(rawValue);
    const parsed = parseStructuredPathValue(decoded);
    if (!parsed) continue;
    const valueOffsetInMatch = fullMatch.lastIndexOf(rawValue);
    if (valueOffsetInMatch < 0) continue;
    const start = jsonMatch.index + valueOffsetInMatch;
    const end = start + rawValue.length;
    spans.push({ start, end, ref: parsed });
  }

  const overlapsExisting = (start: number, end: number): boolean =>
    spans.some((s) => start < s.end && end > s.start);

  const tokenRe = /[^\s"'`<>|&;()[\]{},]+/g;
  let tokMatch: RegExpExecArray | null;
  while (
    spans.length < IO_MAX_LINK_MATCHES &&
    (tokMatch = tokenRe.exec(text)) !== null
  ) {
    const rawTok = tokMatch[0];
    if (
      !rawTok ||
      rawTok.includes("=") ||
      (!rawTok.includes("/") &&
        !rawTok.includes("\\") &&
        !/^file:/i.test(rawTok))
    ) {
      continue;
    }
    const cleaned = cleanCandidateToken(rawTok);
    if (!cleaned) continue;
    const parsed = parseInlineCodeFileRef(cleaned);
    if (!parsed) continue;
    const relIdx = rawTok.indexOf(cleaned);
    if (relIdx < 0) continue;
    const start = tokMatch.index + relIdx;
    const end = start + cleaned.length;
    if (overlapsExisting(start, end)) continue;
    spans.push({ start, end, ref: parsed });
  }

  if (spans.length === 0) return [{ text }];

  spans.sort((a, b) => a.start - b.start);
  const out: ToolIoTextSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      out.push({ text: text.slice(cursor, span.start) });
    }
    out.push({ text: text.slice(span.start, span.end), ref: span.ref });
    cursor = span.end;
  }
  if (cursor < text.length) {
    out.push({ text: text.slice(cursor) });
  }
  return out;
}

function formatToolFileRefPath(ref: ParsedFileReference): string {
  const lineSuffix =
    ref.startLine !== undefined
      ? ref.endLine !== undefined && ref.endLine !== ref.startLine
        ? `:${ref.startLine}-${ref.endLine}`
        : `:${ref.startLine}`
      : "";
  return `${ref.rawPath}${lineSuffix}`;
}

function formatToolFileRefTitle(ref: ParsedFileReference): string {
  return `打开文件 ${formatToolFileRefPath(ref)}`;
}

function formatReadLineRange(
  startLine?: number,
  endLine?: number,
): string | null {
  if (startLine === undefined || startLine < 1) return null;
  if (endLine !== undefined && endLine > startLine) {
    return `L${startLine}–L${endLine}`;
  }
  return `L${startLine}`;
}

function mapViewPayloadToKind(payload?: MetisToolViewPayload): MetisToolKind | null {
  if (!payload) return null;
  switch (payload.kind) {
    case "read":
      return "read";
    case "search":
      return "search";
    case "edit":
      return "edit";
    case "delete_move":
      return payload.operation === "move" ? "move" : "delete";
    case "execute":
      return "execute";
    case "todo":
      return "todo";
    case "ask_user":
      return "ask_user";
    case "web":
      return "fetch";
    case "skill":
      return "skill";
    case "subagent":
      return "subagent";
    case "mcp":
      return "mcp";
  }
}

export function resolveToolEffectiveKind(tool: ToolCallItem): MetisToolKind {
  if (tool.toolKind && tool.toolKind !== "other") {
    return tool.toolKind;
  }
  const fromPayload = mapViewPayloadToKind(tool.viewPayload);
  if (fromPayload) return fromPayload;
  return classifyDesktopToolKind({
    name: tool.name,
    toolKind: tool.toolKind,
    delegatedChildSessionId: tool.delegatedChildSessionId,
    mcpServer: tool.mcpServer,
  });
}

export function resolveToolDisplayKind(tool: ToolCallItem): MetisToolKind {
  if (tool.viewPayload && tool.viewPayload.kind !== "mcp") {
    const fromPayload = mapViewPayloadToKind(tool.viewPayload);
    if (fromPayload) return fromPayload;
  }
  if (tool.toolKind === "mcp" && tool.diff) {
    return "edit";
  }
  return resolveToolEffectiveKind(tool);
}

export function resolveToolRenderIntent(
  tool: ToolCallItem,
  matchedSubagent: MatchedSubagentTarget | null = null,
): ToolRenderIntent {
  const kind = resolveToolEffectiveKind(tool);
  if (isNonDrilldownSubagentTool(tool)) {
    return kind === "mcp" || Boolean(tool.mcpServer) ? "mcp" : "generic";
  }

  const hasExplicitDelegation = Boolean(
    tool.delegatedChildSessionId ||
      tool.subagentSessionId ||
      tool.subagentProgress ||
      matchedSubagent ||
      isDelegationSubagentTool(tool),
  );
  if (hasExplicitDelegation) {
    return "subagent";
  }

  if (kind === "subagent") {
    return "subagent";
  }

  if (isMetisWorkRenderable(tool)) {
    return "mcp";
  }

  const renderKind =
    kind === "mcp" || Boolean(tool.mcpServer)
      ? resolveToolDisplayKind(tool)
      : kind;

  if (renderKind === "edit") {
    return "diff";
  }
  if (renderKind === "delete" || renderKind === "move") {
    return "delete_move";
  }
  if (renderKind === "execute") {
    return "terminal";
  }
  if (renderKind === "todo") {
    return "todo";
  }
  if (renderKind === "ask_user") {
    return "ask_user";
  }
  if (renderKind === "skill") {
    return "skill";
  }
  if (renderKind === "read" || renderKind === "search" || renderKind === "fetch") {
    return "exploration";
  }
  if (kind === "mcp" || Boolean(tool.mcpServer)) {
    return "mcp";
  }
  return "generic";
}

export function shouldAutoExpandStreamingTool(
  tool: ToolCallItem,
  resolvedKind: MetisToolKind,
): boolean {
  if (tool.status !== "running") return false;
  if (tool.streaming === true) return true;
  if (
    resolvedKind === "subagent" &&
    Boolean(
      tool.delegatedChildSessionId ||
        tool.subagentSessionId ||
        tool.subagentProgress?.recentSteps.length ||
        tool.nestedToolCalls?.length,
    )
  ) {
    return true;
  }
  if (
    (resolvedKind === "edit" || resolvedKind === "execute") &&
    Boolean(tool.viewPayload || tool.outputTail || tool.diff)
  ) {
    return true;
  }
  return false;
}

function resolveEffectiveViewPayload(
  tool: ToolCallItem,
  resolvedKind: MetisToolKind,
): MetisToolViewPayload | undefined {
  if (tool.viewPayload) return tool.viewPayload;
  // On read_file error without an explicit viewPayload, keep raw error text in
  // ToolIoBlock so error diagnostics and inline file references stay clickable.
  if (resolvedKind === "read" && tool.status === "error") {
    return undefined;
  }
  return buildDesktopToolViewPayload({
    name: tool.name,
    toolKind: resolvedKind,
    status: tool.status,
    summary: tool.summary,
    brief: tool.brief,
    inputPreview: tool.inputPreview,
    outputPreview: tool.outputPreview,
    outputTail: tool.outputTail,
    locations: tool.locations,
    diff: tool.diff,
    command: tool.command,
    exitCode: tool.exitCode,
    mcpServer: tool.mcpServer,
    mcpTool: tool.mcpTool,
    ...(tool.mcpSemanticKind ? { mcpSemanticKind: tool.mcpSemanticKind } : {}),
  });
}

function resolveCategoryTone(
  kind: MetisToolKind,
  status?: ToolCallItem["status"],
): ToolCategoryTone {
  if (status === "error") return "error";
  switch (kind) {
    case "read":
    case "search":
      return "read";
    case "edit":
    case "delete":
    case "move":
      return "edit";
    case "execute":
      return "exec";
    case "subagent":
    case "think":
    case "ask_user":
      return "agent";
    case "fetch":
    case "mcp":
    case "skill":
      return "web";
    case "todo":
      return "read";
    default:
      return "neutral";
  }
}

export function formatExplorationRollupLabel(
  counts: ExplorationRollupCounts,
  running: boolean,
): string {
  const parts: string[] = [];
  if (counts.read > 0) parts.push(`${counts.read} 个文件`);
  if (counts.search > 0) parts.push(`${counts.search} 次搜索`);
  if (counts.fetch > 0) parts.push(`${counts.fetch} 次抓取`);
  const detail = parts.join("、") || "工作区";
  return running ? `正在探索 ${detail}` : `已探索 ${detail}`;
}

export function formatWorkReadRollupLabel(
  counts: WorkReadRollupCounts,
  running: boolean,
): string {
  if (counts.query > 0 && counts.recall > 0) {
    return running
      ? `正在查阅事项 · ${counts.query} 次查询、${counts.recall} 次记忆检索`
      : `已查阅事项 · ${counts.query} 次查询、${counts.recall} 次记忆检索`;
  }
  if (counts.query > 0) {
    return running
      ? `正在查询事项 · ${counts.query} 步`
      : `已查询事项 · ${counts.query} 步`;
  }
  return running
    ? `正在检索工作记忆 · ${counts.recall} 步`
    : `已检索工作记忆 · ${counts.recall} 步`;
}

export function hasWorkToolStructuredError(tool: ToolCallItem): boolean {
  if (tool.status === "error") return true;
  if (!isMetisWorkRenderable(tool)) return false;
  const resultText =
    (tool.viewPayload?.kind === "mcp" ? tool.viewPayload.resultText : undefined) ??
    tool.outputTail ??
    tool.outputPreview;
  if (!resultText) return false;
  const parsed = parseMetisJsonObjectLenient(resultText).record;
  if (!parsed) return false;
  return Boolean(asStr(parsed.error) || asRec(parsed.error));
}

function classifyWorkReadRollupStep(
  tool: ToolCallItem,
): "query" | "recall" | null {
  if (!isMetisWorkRenderable(tool)) return null;
  if (hasWorkToolStructuredError(tool)) return null;
  const identity = resolveNormalizedMcpIdentity(tool);
  const lower = identity.toolName.trim().toLowerCase();
  if (lower === "work_query") return "query";
  if (lower === "work_recall") return "recall";
  return null;
}

export function groupToolTimelineEntries(
  tools: readonly ToolCallItem[],
  matchSubagent?: (tool: ToolCallItem) => MatchedSubagentTarget | null,
): ToolTimelineGroupEntry[] {
  const entries: ToolTimelineGroupEntry[] = [];
  let idx = 0;

  while (idx < tools.length) {
    const tool = tools[idx]!;
    const matched = matchSubagent ? matchSubagent(tool) : null;
    const resolvedKind = resolveToolDisplayKind(tool);
    const intent = resolveToolRenderIntent(tool, matched);

    const canExplorationRollup =
      intent === "exploration" &&
      tool.status !== "error" &&
      !matched &&
      !tool.delegatedChildSessionId &&
      !tool.subagentSessionId;

    if (canExplorationRollup) {
      const run: ToolCallItem[] = [tool];
      let readCount = resolvedKind === "read" ? 1 : 0;
      let searchCount = resolvedKind === "search" ? 1 : 0;
      let fetchCount = resolvedKind === "fetch" ? 1 : 0;
      let cursor = idx + 1;

      while (cursor < tools.length) {
        const nextTool = tools[cursor]!;
        const nextMatched = matchSubagent ? matchSubagent(nextTool) : null;
        const nextKind = resolveToolDisplayKind(nextTool);
        const nextIntent = resolveToolRenderIntent(nextTool, nextMatched);
        const nextCanRollup =
          nextIntent === "exploration" &&
          nextTool.status !== "error" &&
          !nextMatched &&
          !nextTool.delegatedChildSessionId &&
          !nextTool.subagentSessionId;
        if (!nextCanRollup) break;
        run.push(nextTool);
        if (nextKind === "read") readCount += 1;
        else if (nextKind === "search") searchCount += 1;
        else if (nextKind === "fetch") fetchCount += 1;
        cursor += 1;
      }

      if (run.length === 1) {
        entries.push({
          kind: "single",
          tool,
          intent,
          resolvedKind,
          matchedSubagent: null,
        });
      } else {
        const totalDurationMs = run.reduce(
          (sum, item) => sum + item.durationMs,
          0,
        );
        const running = run.some((item) => item.status === "running");
        entries.push({
          kind: "exploration-rollup",
          id: `rollup:${run[0]!.id}:${run[run.length - 1]!.id}`,
          tools: run,
          counts: { read: readCount, search: searchCount, fetch: fetchCount },
          totalDurationMs,
          status: running ? "running" : "done",
        });
      }
      idx = cursor;
      continue;
    }

    const workReadKind =
      !matched && !tool.delegatedChildSessionId && !tool.subagentSessionId
        ? classifyWorkReadRollupStep(tool)
        : null;

    if (workReadKind !== null) {
      const run: ToolCallItem[] = [tool];
      let queryCount = workReadKind === "query" ? 1 : 0;
      let recallCount = workReadKind === "recall" ? 1 : 0;
      let cursor = idx + 1;

      while (cursor < tools.length) {
        const nextTool = tools[cursor]!;
        const nextMatched = matchSubagent ? matchSubagent(nextTool) : null;
        const nextWorkReadKind =
          !nextMatched &&
          !nextTool.delegatedChildSessionId &&
          !nextTool.subagentSessionId
            ? classifyWorkReadRollupStep(nextTool)
            : null;
        if (nextWorkReadKind === null) break;
        run.push(nextTool);
        if (nextWorkReadKind === "query") queryCount += 1;
        else recallCount += 1;
        cursor += 1;
      }

      if (run.length === 1) {
        entries.push({
          kind: "single",
          tool,
          intent,
          resolvedKind,
          matchedSubagent: null,
        });
      } else {
        const totalDurationMs = run.reduce(
          (sum, item) => sum + item.durationMs,
          0,
        );
        const running = run.some((item) => item.status === "running");
        entries.push({
          kind: "work-read-rollup",
          id: `work-rollup:${run[0]!.id}:${run[run.length - 1]!.id}`,
          tools: run,
          counts: { query: queryCount, recall: recallCount },
          totalDurationMs,
          status: running ? "running" : "done",
        });
      }
      idx = cursor;
      continue;
    }

    entries.push({
      kind: "single",
      tool,
      intent,
      resolvedKind,
      matchedSubagent: matched,
    });
    idx += 1;
  }

  return entries;
}

export function extractDiffStatFallback(tool: ToolCallItem): {
  readonly added?: number;
  readonly removed?: number;
  readonly cleanedSummary?: string;
} {
  const editPayload =
    tool.viewPayload?.kind === "edit" ? tool.viewPayload : undefined;
  const payloadAdded = editPayload?.added ?? tool.diff?.added;
  const payloadRemoved = editPayload?.removed ?? tool.diff?.removed;
  if (payloadAdded !== undefined || payloadRemoved !== undefined) {
    return {
      ...(payloadAdded !== undefined ? { added: payloadAdded } : {}),
      ...(payloadRemoved !== undefined ? { removed: payloadRemoved } : {}),
    };
  }
  const summary = tool.summary?.trim() ?? "";
  const match = /\(\s*\+(\d+)\s+-(\d+)\s*\)\s*$/.exec(summary);
  if (!match) return {};
  const added = Number.parseInt(match[1] ?? "0", 10);
  const removed = Number.parseInt(match[2] ?? "0", 10);
  const cleanedSummary = summary.slice(0, match.index).trim();
  return {
    ...(Number.isFinite(added) ? { added } : {}),
    ...(Number.isFinite(removed) ? { removed } : {}),
    ...(cleanedSummary ? { cleanedSummary } : {}),
  };
}

function splitLinesPreserve(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function buildStructuredDiffLines(
  diff: MetisToolDiffPreview,
): InlineDiffLine[] {
  if (diff.unified && diff.unified.trim().length > 0) {
    const rawLines = diff.unified.split(/\r?\n/);
    const out: InlineDiffLine[] = [];
    for (const line of rawLines) {
      if (out.length >= MAX_INLINE_DIFF_LINES) break;
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("*** ")
      ) {
        out.push({ kind: "meta", text: line });
      } else if (line.startsWith("@@")) {
        out.push({ kind: "hunk", text: line });
      } else if (line.startsWith("+")) {
        out.push({ kind: "add", text: line });
      } else if (line.startsWith("-")) {
        out.push({ kind: "del", text: line });
      } else {
        out.push({ kind: "ctx", text: line });
      }
    }
    return out;
  }

  if (diff.before === undefined && diff.after === undefined) {
    return [];
  }

  const aLines = splitLinesPreserve(diff.before ?? "");
  const bLines = splitLinesPreserve(diff.after ?? "");

  if (aLines.length === 0) {
    return bLines
      .slice(0, MAX_INLINE_DIFF_LINES)
      .map((line) => ({ kind: "add", text: `+${line}` }));
  }
  if (bLines.length === 0) {
    return aLines
      .slice(0, MAX_INLINE_DIFF_LINES)
      .map((line) => ({ kind: "del", text: `-${line}` }));
  }

  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) {
    prefix += 1;
  }
  let aEnd = aLines.length - 1;
  let bEnd = bLines.length - 1;
  while (aEnd >= prefix && bEnd >= prefix && aLines[aEnd] === bLines[bEnd]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const out: InlineDiffLine[] = [];
  const leadStart = Math.max(0, prefix - 2);
  for (let i = leadStart; i < prefix; i += 1) {
    out.push({ kind: "ctx", text: ` ${aLines[i]!}` });
  }

  const aMid = aLines.slice(prefix, aEnd + 1);
  const bMid = bLines.slice(prefix, bEnd + 1);
  const m = aMid.length;
  const n = bMid.length;

  if (m > 0 && n > 0 && m * n <= MAX_LCS_CELLS) {
    const dp: Uint16Array[] = Array.from(
      { length: m + 1 },
      () => new Uint16Array(n + 1),
    );
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) {
          dp[i]![j] = dp[i + 1]![j + 1]! + 1;
        } else {
          const down = dp[i + 1]![j]!;
          const right = dp[i]![j + 1]!;
          dp[i]![j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while ((i < m || j < n) && out.length < MAX_INLINE_DIFF_LINES) {
      if (i < m && j < n && aMid[i] === bMid[j]) {
        out.push({ kind: "ctx", text: ` ${aMid[i]!}` });
        i += 1;
        j += 1;
      } else if (
        i < m &&
        (j >= n || dp[i + 1]![j]! >= dp[i]![j + 1]!)
      ) {
        out.push({ kind: "del", text: `-${aMid[i]!}` });
        i += 1;
      } else {
        out.push({ kind: "add", text: `+${bMid[j]!}` });
        j += 1;
      }
    }
  } else {
    for (const line of aMid) {
      if (out.length >= MAX_INLINE_DIFF_LINES) break;
      out.push({ kind: "del", text: `-${line}` });
    }
    for (const line of bMid) {
      if (out.length >= MAX_INLINE_DIFF_LINES) break;
      out.push({ kind: "add", text: `+${line}` });
    }
  }

  const trailEnd = Math.min(aLines.length, aEnd + 3);
  for (let i = aEnd + 1; i < trailEnd && out.length < MAX_INLINE_DIFF_LINES; i += 1) {
    out.push({ kind: "ctx", text: ` ${aLines[i]!}` });
  }

  return out;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

export function buildDualGutterDiffRows(input: {
  readonly unified?: string;
  readonly before?: string;
  readonly after?: string;
  readonly oldStartLine?: number;
  readonly newStartLine?: number;
}): StructuredDiffRow[] {
  const baseOld =
    input.oldStartLine !== undefined && input.oldStartLine >= 1
      ? Math.floor(input.oldStartLine)
      : 1;
  const baseNew =
    input.newStartLine !== undefined && input.newStartLine >= 1
      ? Math.floor(input.newStartLine)
      : 1;

  if (input.unified && input.unified.trim().length > 0) {
    const rawLines = input.unified.split(/\r?\n/);
    const out: StructuredDiffRow[] = [];
    let oldNo = baseOld;
    let newNo = baseNew;
    let seenHunk = false;

    for (const line of rawLines) {
      if (out.length >= MAX_INLINE_DIFF_LINES) break;
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("*** ")
      ) {
        out.push({
          kind: "meta",
          sigil: "",
          code: line,
          text: line,
        });
        continue;
      }
      if (line.startsWith("@@")) {
        const hunkMatch = HUNK_HEADER_RE.exec(line);
        if (hunkMatch) {
          oldNo = Number.parseInt(hunkMatch[1] ?? "1", 10);
          newNo = Number.parseInt(hunkMatch[2] ?? "1", 10);
          seenHunk = true;
        }
        out.push({
          kind: "hunk",
          sigil: "",
          code: line,
          text: line,
        });
        continue;
      }
      if (line.startsWith("+")) {
        out.push({
          kind: "add",
          newLine: newNo,
          sigil: "+",
          code: line.slice(1),
          text: line,
        });
        newNo += 1;
      } else if (line.startsWith("-")) {
        out.push({
          kind: "del",
          oldLine: oldNo,
          sigil: "-",
          code: line.slice(1),
          text: line,
        });
        oldNo += 1;
      } else if (line.length === 0 && !seenHunk && out.length === 0) {
        continue;
      } else {
        const code = line.startsWith(" ") ? line.slice(1) : line;
        out.push({
          kind: "ctx",
          oldLine: oldNo,
          newLine: newNo,
          sigil: " ",
          code,
          text: line,
        });
        oldNo += 1;
        newNo += 1;
      }
    }
    return out;
  }

  if (input.before === undefined && input.after === undefined) {
    return [];
  }

  const aLines = splitLinesPreserve(input.before ?? "");
  const bLines = splitLinesPreserve(input.after ?? "");

  if (aLines.length === 0) {
    return bLines.slice(0, MAX_INLINE_DIFF_LINES).map((line, idx) => ({
      kind: "add",
      newLine: baseNew + idx,
      sigil: "+",
      code: line,
      text: `+${line}`,
    }));
  }
  if (bLines.length === 0) {
    return aLines.slice(0, MAX_INLINE_DIFF_LINES).map((line, idx) => ({
      kind: "del",
      oldLine: baseOld + idx,
      sigil: "-",
      code: line,
      text: `-${line}`,
    }));
  }

  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) {
    prefix += 1;
  }
  let aEnd = aLines.length - 1;
  let bEnd = bLines.length - 1;
  while (aEnd >= prefix && bEnd >= prefix && aLines[aEnd] === bLines[bEnd]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const out: StructuredDiffRow[] = [];
  const leadStart = Math.max(0, prefix - DIFF_CTX_KEEP_EDGE);
  for (let i = leadStart; i < prefix; i += 1) {
    out.push({
      kind: "ctx",
      oldLine: baseOld + i,
      newLine: baseNew + i,
      sigil: " ",
      code: aLines[i]!,
      text: ` ${aLines[i]!}`,
    });
  }

  const aMid = aLines.slice(prefix, aEnd + 1);
  const bMid = bLines.slice(prefix, bEnd + 1);
  const m = aMid.length;
  const n = bMid.length;
  let oldCursor = baseOld + prefix;
  let newCursor = baseNew + prefix;

  if (m > 0 && n > 0 && m * n <= MAX_LCS_CELLS) {
    const dp: Uint16Array[] = Array.from(
      { length: m + 1 },
      () => new Uint16Array(n + 1),
    );
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) {
          dp[i]![j] = dp[i + 1]![j + 1]! + 1;
        } else {
          const down = dp[i + 1]![j]!;
          const right = dp[i]![j + 1]!;
          dp[i]![j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while ((i < m || j < n) && out.length < MAX_INLINE_DIFF_LINES) {
      if (i < m && j < n && aMid[i] === bMid[j]) {
        out.push({
          kind: "ctx",
          oldLine: oldCursor,
          newLine: newCursor,
          sigil: " ",
          code: aMid[i]!,
          text: ` ${aMid[i]!}`,
        });
        oldCursor += 1;
        newCursor += 1;
        i += 1;
        j += 1;
      } else if (i < m && (j >= n || dp[i + 1]![j]! >= dp[i]![j + 1]!)) {
        out.push({
          kind: "del",
          oldLine: oldCursor,
          sigil: "-",
          code: aMid[i]!,
          text: `-${aMid[i]!}`,
        });
        oldCursor += 1;
        i += 1;
      } else {
        out.push({
          kind: "add",
          newLine: newCursor,
          sigil: "+",
          code: bMid[j]!,
          text: `+${bMid[j]!}`,
        });
        newCursor += 1;
        j += 1;
      }
    }
  } else {
    for (const line of aMid) {
      if (out.length >= MAX_INLINE_DIFF_LINES) break;
      out.push({
        kind: "del",
        oldLine: oldCursor,
        sigil: "-",
        code: line,
        text: `-${line}`,
      });
      oldCursor += 1;
    }
    for (const line of bMid) {
      if (out.length >= MAX_INLINE_DIFF_LINES) break;
      out.push({
        kind: "add",
        newLine: newCursor,
        sigil: "+",
        code: line,
        text: `+${line}`,
      });
      newCursor += 1;
    }
  }

  const trailEnd = Math.min(aLines.length, aEnd + 1 + DIFF_CTX_KEEP_EDGE);
  for (
    let i = aEnd + 1;
    i < trailEnd && out.length < MAX_INLINE_DIFF_LINES;
    i += 1
  ) {
    const offset = i - (aEnd + 1);
    out.push({
      kind: "ctx",
      oldLine: baseOld + i,
      newLine: baseNew + bEnd + 1 + offset,
      sigil: " ",
      code: aLines[i]!,
      text: ` ${aLines[i]!}`,
    });
  }

  return out;
}

export function extractSubagentPresentation(
  tool: ToolCallItem,
  matchedSubagent: MatchedSubagentTarget | null,
  options?: {
    readonly session?: SessionItem | null;
    readonly nowMs?: number;
  },
): {
  readonly title: string;
  readonly goal?: string;
  readonly fullPrompt?: string;
  readonly targetSessionId?: string;
  readonly effectiveStatus: "running" | "done" | "error";
  readonly presentation: DesktopSubagentPresentation;
} {
  const subagentPayload = resolveSubagentViewPayload(tool);
  const inputRec = tryParseJsonRecord(tool.inputPreview);
  const roleHint =
    subagentPayload?.role ||
    extractStringFields(inputRec, [
      "Role",
      "role",
      "Label",
      "label",
      "Name",
      "name",
      "Title",
      "title",
      "TypeName",
      "typeName",
    ])[0] ||
    subagentPayload?.title;
  const goalHint =
    subagentPayload?.prompt ||
    extractStringFields(inputRec, [
      "Prompt",
      "prompt",
      "task",
      "description",
      "goal",
    ])[0];

  const summary = tool.summary?.trim() ?? "";
  let summaryTitle: string | undefined;
  const roleParenMatch = /^(.+?)\s*\([^)]+\)\s*$/.exec(summary);
  if (roleParenMatch?.[1]?.trim()) {
    summaryTitle = roleParenMatch[1].trim();
  }

  const resolvedSession = options?.session ?? matchedSubagent?.session ?? null;

  const title =
    resolvedSession?.subagentLabel?.trim() ||
    resolvedSession?.subagentName?.trim() ||
    matchedSubagent?.label?.trim() ||
    roleHint ||
    summaryTitle ||
    (summary &&
    !/^run\s+/i.test(summary) &&
    summary !== "子代理任务执行中"
      ? summary
      : "子代理");

  const payloadTitleGoal =
    subagentPayload?.title &&
    subagentPayload.title.toLowerCase() !== title.toLowerCase()
      ? subagentPayload.title
      : undefined;
  const firstLineGoal = extractSubagentGoalFirstLine(goalHint);
  const normalizedSummaryGoal =
    summary &&
    summary.toLowerCase() !== title.toLowerCase() &&
    !/^run\s+/i.test(summary) &&
    summary !== "子代理任务执行中"
      ? summary
      : undefined;

  const rawGoal = payloadTitleGoal || firstLineGoal || normalizedSummaryGoal;
  const goal =
    rawGoal && rawGoal.length > 140 ? `${rawGoal.slice(0, 139)}…` : rawGoal;

  const targetSessionId =
    resolvedSession?.id ||
    matchedSubagent?.id ||
    tool.delegatedChildSessionId?.trim() ||
    tool.subagentSessionId?.trim() ||
    subagentPayload?.childSessionId ||
    undefined;

  const presentation = deriveDesktopSubagentPresentation({
    session: resolvedSession,
    tool,
    matchedStatus: matchedSubagent?.status,
    ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });

  const effectiveStatus: "running" | "done" | "error" =
    presentation.isActive
      ? "running"
      : presentation.tone === "error"
        ? "error"
        : "done";

  return {
    title,
    ...(goal ? { goal } : {}),
    ...(goalHint ? { fullPrompt: goalHint } : {}),
    ...(targetSessionId ? { targetSessionId } : {}),
    effectiveStatus,
    presentation,
  };
}

export function formatSubagentProgressSubtitle(
  tool: ToolCallItem,
  toneOrStatus: SubagentPresentationTone | "running" | "done" | "error",
  projectedChild?: ProjectedSubagentProcess | null,
): string {
  const hasProjectedSteps = Boolean(projectedChild && projectedChild.totalSteps > 0);
  const prog = tool.subagentProgress;
  const nestedCount = tool.nestedToolCalls?.length ?? 0;
  const totalSteps = hasProjectedSteps
    ? projectedChild!.totalSteps
    : (prog?.totalSteps ?? nestedCount);
  const failedSteps = hasProjectedSteps
    ? projectedChild!.errorSteps
    : (prog?.failedSteps ??
      tool.nestedToolCalls?.filter((c) => c.status === "error").length ??
      0);

  const resolveActiveAction = (): string | undefined => {
    if (projectedChild?.activeAction?.trim()) {
      return projectedChild.activeAction.trim();
    }
    const progActive = prog?.activeAction?.trim();
    if (progActive) return progActive;
    const activeNested = tool.nestedToolCalls
      ? [...tool.nestedToolCalls].reverse().find((c) => c.status === "running")
      : undefined;
    if (activeNested) {
      if (isBuiltinMetisWorkTool(activeNested)) {
        return formatBuiltinMetisWorkStepSummary(activeNested);
      }
      const nestedBrief =
        activeNested.brief?.trim() &&
        !isRedundantToolDisplaySubtitle(activeNested.brief, activeNested)
          ? activeNested.brief.trim()
          : undefined;
      const nestedSummary =
        activeNested.summary?.trim() &&
        !isRedundantToolDisplaySubtitle(activeNested.summary, activeNested)
          ? activeNested.summary.trim()
          : undefined;
      return nestedBrief || nestedSummary || formatToolDisplayName(activeNested);
    }
    return undefined;
  };

  if (toneOrStatus === "waiting") {
    const active = resolveActiveAction();
    if (active) {
      return totalSteps > 0
        ? `等待处理: ${active} · ${totalSteps} 步`
        : `等待处理: ${active}`;
    }
    return totalSteps > 0 ? `等待处理 · ${totalSteps} 步` : "等待处理";
  }

  if (toneOrStatus === "running") {
    const active = resolveActiveAction();
    if (active) {
      return totalSteps > 0
        ? `正在执行: ${active} · ${totalSteps} 步`
        : `正在执行: ${active}`;
    }
    return totalSteps > 0
      ? `正在执行 · ${totalSteps} 步`
      : "子代理正在执行…";
  }

  if (toneOrStatus === "error") {
    return totalSteps > 0 ? `出错 · ${totalSteps} 步` : "出错";
  }

  if (toneOrStatus === "stopped") {
    return totalSteps > 0 ? `已停止 · ${totalSteps} 步` : "已停止";
  }

  if (totalSteps > 0) {
    return failedSteps > 0
      ? `已完成 · ${totalSteps} 步 · ${failedSteps} 异常`
      : `已完成 · ${totalSteps} 步`;
  }
  return "已完成";
}

function useTransientCopied(): {
  readonly copied: boolean;
  readonly copy: (text: string) => void;
} {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  const copy = useCallback((text: string) => {
    if (!text) return;
    void writeClipboardText(text);
    setCopied(true);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = undefined;
    }, 1600);
  }, []);

  return { copied, copy };
}

function ToolStatusDot({ status }: { status: "running" | "done" | "error" }) {
  if (status === "running") {
    return <span className="tool-micro-dot is-running" aria-hidden="true" />;
  }
  if (status === "error") {
    return (
      <AlertCircle
        size={12}
        className="tool-status-danger-icon"
        aria-hidden="true"
      />
    );
  }
  return null;
}

function KindStrokeIcon({
  kind,
  size = 12,
  status,
}: {
  kind: MetisToolKind;
  size?: number;
  status?: ToolCallItem["status"];
}) {
  const tone = resolveCategoryTone(kind, status);
  const cls = `tool-kind-icon tone-${tone}`;
  switch (kind) {
    case "read":
      return <FileText size={size} className={cls} aria-hidden="true" />;
    case "search":
      return <Search size={size} className={cls} aria-hidden="true" />;
    case "fetch":
      return <Globe size={size} className={cls} aria-hidden="true" />;
    case "edit":
      return <FileDiff size={size} className={cls} aria-hidden="true" />;
    case "delete":
      return <Trash2 size={size} className={cls} aria-hidden="true" />;
    case "move":
      return <ArrowRightLeft size={size} className={cls} aria-hidden="true" />;
    case "execute":
      return <Terminal size={size} className={cls} aria-hidden="true" />;
    case "mcp":
      return <Plug size={size} className={cls} aria-hidden="true" />;
    case "todo":
      return <ListTodo size={size} className={cls} aria-hidden="true" />;
    case "ask_user":
      return <HelpCircle size={size} className={cls} aria-hidden="true" />;
    case "skill":
      return <BookOpen size={size} className={cls} aria-hidden="true" />;
    case "subagent":
      return <Bot size={size} className={cls} aria-hidden="true" />;
    case "think":
      return <Sparkles size={size} className={cls} aria-hidden="true" />;
    default:
      return <Wrench size={size} className={cls} aria-hidden="true" />;
  }
}

export function formatLiveToolDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  return formatDurationMs(ms, { variant: "compact", live: true });
}

function LiveElapsedTimer({
  startedAtMs,
  initialMs = 0,
  active = true,
  now,
}: {
  startedAtMs?: number;
  initialMs?: number;
  active?: boolean;
  now?: () => number;
}) {
  const elapsedMs = useLiveElapsedMs({
    active,
    startedAtMs,
    settledMs: initialMs,
    ...(active && initialMs > 0 ? { minElapsedMs: initialMs } : {}),
    cadence: "tenth",
    ...(now ? { now } : {}),
  });

  return (
    <span
      className="tool-duration tool-live-timer mono tnum"
      data-testid="tool-live-timer"
    >
      {formatLiveToolDuration(elapsedMs)}
    </span>
  );
}

/**
 * Shared capped-height tail-following viewport for live streaming Edit & Execute
 * views. Follows arriving output automatically until the user scrolls up
 * manually (>24px from bottom), surfacing a quiet re-engage button.
 */
export function LiveStreamingViewport({
  active,
  contentKey,
  className,
  children,
}: {
  active: boolean;
  contentKey: string | number;
  className?: string;
  children: ReactNode;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const programmaticScrollRef = useRef(false);
  const [tailFollow, setTailFollow] = useState(true);

  useEffect(() => {
    if (!active) {
      setTailFollow(true);
    }
  }, [active]);

  useEffect(() => {
    if (!active || !tailFollow) return;
    const el = viewportRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    const raf =
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(() => {
            programmaticScrollRef.current = false;
          })
        : null;
    return () => {
      if (raf !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(raf);
      }
      programmaticScrollRef.current = false;
    };
  }, [active, contentKey, tailFollow]);

  const handleScroll = useCallback(() => {
    if (!active || programmaticScrollRef.current) return;
    const el = viewportRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > TAIL_DISENGAGE_THRESHOLD_PX) {
      setTailFollow(false);
    } else if (distanceFromBottom <= 8) {
      setTailFollow(true);
    }
  }, [active]);

  const handleFollowResume = useCallback(() => {
    setTailFollow(true);
    const el = viewportRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    if (typeof window !== "undefined") {
      window.setTimeout(() => {
        programmaticScrollRef.current = false;
      }, 220);
    }
  }, []);

  return (
    <div
      className={`tool-live-viewport-wrap ${active ? "is-streaming" : ""}`.trim()}
      data-live-streaming={active ? "true" : undefined}
    >
      <div
        ref={viewportRef}
        className={`tool-live-viewport ${className ?? ""}`.trim()}
        onScroll={handleScroll}
      >
        {children}
      </div>
      {active && !tailFollow && (
        <button
          type="button"
          className="tool-live-follow-btn"
          data-testid="tool-live-follow-btn"
          onClick={handleFollowResume}
        >
          <span>跟随输出</span>
          <ArrowDown size={11} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function renderHighlightedSearchMatchText(
  text: string,
  query?: string,
): ReactNode {
  const needle = query?.trim() ?? "";
  if (!needle) return text;
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  let matchIdx = lowerText.indexOf(lowerNeedle);
  if (matchIdx === -1) return text;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let partIdx = 0;
  while (matchIdx !== -1) {
    if (matchIdx > cursor) {
      nodes.push(
        <Fragment key={`t-${partIdx}`}>{text.slice(cursor, matchIdx)}</Fragment>,
      );
      partIdx += 1;
    }
    nodes.push(
      <mark key={`m-${partIdx}`} className="metis-code-match">
        {text.slice(matchIdx, matchIdx + needle.length)}
      </mark>,
    );
    partIdx += 1;
    cursor = matchIdx + needle.length;
    matchIdx = lowerText.indexOf(lowerNeedle, cursor);
  }
  if (cursor < text.length) {
    nodes.push(<Fragment key={`t-${partIdx}`}>{text.slice(cursor)}</Fragment>);
  }
  return nodes;
}

export function ToolIoBlock({
  label,
  text,
  onOpenFile,
}: {
  label: string;
  text: string;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const { copied, copy } = useTransientCopied();
  const [expandedAll, setExpandedAll] = useState(false);
  const long = isLongToolText(text);
  const segments = useMemo(
    () => (onOpenFile ? tokenizeToolIoFileRefs(text) : null),
    [text, onOpenFile],
  );

  return (
    <div className="tool-io-block">
      <div className="tool-io-head">
        <span className="tool-io-label">{label}</span>
        <span className="tool-io-actions">
          {long && (
            <button
              type="button"
              className="tool-io-action-btn"
              onClick={() => setExpandedAll((v) => !v)}
            >
              {expandedAll ? "收起限高" : "展开全部"}
            </button>
          )}
          <button
            type="button"
            className={`tool-io-action-btn ${copied ? "copied" : ""}`.trim()}
            onClick={() => copy(text)}
            aria-label={`复制${label}`}
            title={`复制${label}`}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </span>
      </div>
      <pre className={`tool-io-pre ${expandedAll ? "expanded" : ""}`.trim()}>
        {segments && onOpenFile
          ? segments.map((seg, i) =>
              seg.ref ? (
                <button
                  key={i}
                  type="button"
                  className="tool-io-file-link mono"
                  title={formatToolFileRefTitle(seg.ref)}
                  data-file-ref={seg.ref.rawPath}
                  onClick={() => onOpenFile(seg.ref!)}
                >
                  {seg.text}
                </button>
              ) : (
                seg.text
              ),
            )
          : text}
      </pre>
    </div>
  );
}

function StructuredKvTable({
  label = "参数",
  args,
  onOpenFile,
}: {
  label?: string;
  args: Readonly<Record<string, unknown>>;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const { copied, copy } = useTransientCopied();
  const entries = useMemo(() => Object.entries(args), [args]);

  if (entries.length === 0) return null;

  return (
    <div className="tool-kv-section" data-testid="tool-kv-table">
      <div className="tool-io-head">
        <span className="tool-io-label">{label}</span>
        <span className="tool-io-actions">
          <button
            type="button"
            className={`tool-io-action-btn ${copied ? "copied" : ""}`.trim()}
            onClick={() => copy(JSON.stringify(args, null, 2))}
            aria-label={`复制${label}`}
            title={`复制${label}`}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </span>
      </div>
      <div className="tool-kv-table">
        {entries.map(([key, val]) => {
          const isNested = val !== null && typeof val === "object";
          const strVal = typeof val === "string" ? val : null;
          const fileRef =
            strVal && onOpenFile ? parseStructuredPathValue(strVal) : null;

          return (
            <Fragment key={key}>
              <span className="tool-kv-key mono">{key}</span>
              <div className="tool-kv-val">
                {isNested ? (
                  <CodeSurface
                    code={JSON.stringify(val, null, 2)}
                    languageOrPath="json"
                    maxCollapsedLines={10}
                    testId="tool-kv-nested-json"
                  />
                ) : fileRef && onOpenFile ? (
                  <button
                    type="button"
                    className="tool-io-file-link mono"
                    title={formatToolFileRefTitle(fileRef)}
                    data-file-ref={fileRef.rawPath}
                    onClick={() => onOpenFile(fileRef)}
                  >
                    {strVal}
                  </button>
                ) : strVal !== null &&
                  (strVal.includes("\n") || strVal.length > 160) ? (
                  <pre className="tool-kv-pre mono">{strVal}</pre>
                ) : (
                  <span className="tool-kv-scalar mono">
                    {strVal !== null ? strVal : String(val)}
                  </span>
                )}
              </div>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

function SmartResultViewer({
  label = "结果",
  text,
  onOpenFile,
}: {
  label?: string;
  text: string;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const { copied, copy } = useTransientCopied();
  const prettyJson = useMemo(() => tryPrettyJson(text), [text]);
  const isMarkdown = useMemo(
    () => (prettyJson === null ? looksLikeMarkdown(text) : false),
    [prettyJson, text],
  );

  if (prettyJson !== null) {
    return (
      <div className="tool-smart-result" data-testid="tool-smart-json">
        <div className="tool-io-head">
          <span className="tool-io-label">{label}</span>
          <span className="tool-io-actions">
            <button
              type="button"
              className={`tool-io-action-btn ${copied ? "copied" : ""}`.trim()}
              onClick={() => copy(prettyJson)}
              aria-label={`复制${label}`}
              title={`复制${label}`}
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
          </span>
        </div>
        <CodeSurface
          code={prettyJson}
          languageOrPath="json"
          maxCollapsedLines={24}
          testId="tool-smart-json-code"
        />
      </div>
    );
  }

  if (isMarkdown) {
    return (
      <div className="tool-smart-result" data-testid="tool-smart-markdown">
        <div className="tool-io-head">
          <span className="tool-io-label">{label}</span>
          <span className="tool-io-actions">
            <button
              type="button"
              className={`tool-io-action-btn ${copied ? "copied" : ""}`.trim()}
              onClick={() => copy(text)}
              aria-label={`复制${label}`}
              title={`复制${label}`}
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
          </span>
        </div>
        <div className="tool-smart-markdown-body">
          <MarkdownBody content={text} compact onOpenFile={onOpenFile} />
        </div>
      </div>
    );
  }

  return <ToolIoBlock label={label} text={text} onOpenFile={onOpenFile} />;
}

function StructuredFallbackIo({
  tool,
  onOpenFile,
}: {
  tool: ToolCallItem;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const inputRecord = useMemo(() => {
    const rawRec =
      tryParseJsonRecord(tool.inputPreview) ??
      parseMetisJsonObjectLenient(tool.inputPreview).record;
    if (!rawRec) return undefined;
    const parsed = parseMcpToolCall({
      name: tool.name,
      structuredInput: rawRec,
      explicitServer: tool.mcpServer,
      explicitTool: tool.mcpTool,
    });
    const candidate = parsed.isLazyCall ? parsed.unwrappedInput : rawRec;
    return stripMcpSyntheticInputKeys(candidate) ?? {};
  }, [tool.inputPreview, tool.name, tool.mcpServer, tool.mcpTool]);
  const outputText = tool.outputTail || tool.outputPreview;

  return (
    <>
      {inputRecord && Object.keys(inputRecord).length > 0 ? (
        <StructuredKvTable
          label="参数"
          args={inputRecord}
          onOpenFile={onOpenFile}
        />
      ) : inputRecord === undefined && tool.inputPreview ? (
        <ToolIoBlock
          label="参数"
          text={tool.inputPreview}
          onOpenFile={onOpenFile}
        />
      ) : null}
      {outputText ? (
        <SmartResultViewer
          label={tool.status === "error" ? "错误" : "结果"}
          text={outputText}
          onOpenFile={onOpenFile}
        />
      ) : null}
    </>
  );
}

type DiffRenderSegment =
  | { readonly type: "row"; readonly row: StructuredDiffRow; readonly index: number }
  | {
      readonly type: "fold";
      readonly id: string;
      readonly startIndex: number;
      readonly count: number;
      readonly rows: readonly StructuredDiffRow[];
    };

function buildDiffRenderSegments(
  rows: readonly StructuredDiffRow[],
  expandedFolds: Readonly<Record<string, boolean>>,
  streaming: boolean,
): DiffRenderSegment[] {
  const segments: DiffRenderSegment[] = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i]!;
    if (streaming || row.kind !== "ctx") {
      segments.push({ type: "row", row, index: i });
      i += 1;
      continue;
    }

    let j = i;
    while (j < rows.length && rows[j]!.kind === "ctx") {
      j += 1;
    }
    const runLen = j - i;
    if (runLen <= DIFF_CTX_FOLD_THRESHOLD) {
      for (let k = i; k < j; k += 1) {
        segments.push({ type: "row", row: rows[k]!, index: k });
      }
      i = j;
      continue;
    }

    const foldId = `fold-${i}-${j}`;
    if (expandedFolds[foldId]) {
      for (let k = i; k < j; k += 1) {
        segments.push({ type: "row", row: rows[k]!, index: k });
      }
    } else {
      for (let k = i; k < i + DIFF_CTX_KEEP_EDGE; k += 1) {
        segments.push({ type: "row", row: rows[k]!, index: k });
      }
      const hiddenStart = i + DIFF_CTX_KEEP_EDGE;
      const hiddenEnd = j - DIFF_CTX_KEEP_EDGE;
      segments.push({
        type: "fold",
        id: foldId,
        startIndex: hiddenStart,
        count: hiddenEnd - hiddenStart,
        rows: rows.slice(hiddenStart, hiddenEnd),
      });
      for (let k = hiddenEnd; k < j; k += 1) {
        segments.push({ type: "row", row: rows[k]!, index: k });
      }
    }
    i = j;
  }
  return segments;
}

export function HighlightedDiffView({
  rows,
  languageOrPath,
  streaming = false,
}: {
  rows: readonly StructuredDiffRow[];
  languageOrPath?: string;
  streaming?: boolean;
}) {
  const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>(
    {},
  );
  const codeBlockForLezer = useMemo(
    () =>
      rows
        .map((r) =>
          r.kind === "add" || r.kind === "del" || r.kind === "ctx"
            ? r.code
            : "",
        )
        .join("\n"),
    [rows],
  );
  const { lines: highlightedLines } = useHighlightedCodeLines(
    codeBlockForLezer,
    languageOrPath,
    rows.length > 0,
  );
  const segments = useMemo(
    () => buildDiffRenderSegments(rows, expandedFolds, streaming),
    [rows, expandedFolds, streaming],
  );

  const lastRowIndex = rows.length - 1;

  return (
    <div
      className="tool-diff-code mono"
      data-testid="tool-diff-lines"
      data-streaming={streaming ? "true" : undefined}
    >
      {segments.map((seg) => {
        if (seg.type === "fold") {
          return (
            <button
              key={seg.id}
              type="button"
              className="tool-diff-fold-btn"
              data-testid="tool-diff-fold-btn"
              onClick={() =>
                setExpandedFolds((prev) => ({ ...prev, [seg.id]: true }))
              }
            >
              展开 {seg.count} 行未变更上下文
            </button>
          );
        }

        const { row, index } = seg;
        if (row.kind === "meta" || row.kind === "hunk") {
          return (
            <div key={index} className={`tool-diff-meta-row is-${row.kind}`}>
              {row.text || " "}
            </div>
          );
        }

        const isStreamingTail = streaming && index === lastRowIndex;
        return (
          <div
            key={index}
            className={`tool-diff-row is-${row.kind}${isStreamingTail ? " streaming-active" : ""}`}
          >
            <span className="tool-diff-gutter is-old tnum" aria-hidden="true">
              {row.oldLine ?? ""}
            </span>
            <span className="tool-diff-gutter is-new tnum" aria-hidden="true">
              {row.newLine ?? ""}
            </span>
            <span className="tool-diff-sigil" aria-hidden="true">
              {row.sigil}
            </span>
            <span className="tool-diff-text">
              {renderHighlightedLineTokens(highlightedLines[index], row.code)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function AnsiLinesBlock({
  lines,
  isStderr = false,
  onOpenFile,
}: {
  lines: readonly AnsiLine[];
  isStderr?: boolean;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  return (
    <div
      className={`tool-ansi-output mono ${isStderr ? "tool-ansi-stderr-rail" : ""}`.trim()}
      data-testid={isStderr ? "tool-ansi-stderr" : "tool-ansi-stdout"}
    >
      {lines.map((line, lineIdx) => (
        <div key={lineIdx} className="tool-ansi-line">
          {line.length === 0
            ? " "
            : line.map((span, spanIdx) => {
                const classes = ["tool-ansi-span"];
                if (span.bold) classes.push("is-bold");
                if (span.dim) classes.push("is-dim");
                if (span.italic) classes.push("is-italic");
                if (span.underline) classes.push("is-underline");

                const style =
                  span.fg || span.bg
                    ? {
                        ...(span.fg ? { color: span.fg } : {}),
                        ...(span.bg ? { backgroundColor: span.bg } : {}),
                      }
                    : undefined;

                const segments = onOpenFile
                  ? tokenizeToolIoFileRefs(span.text)
                  : null;
                const hasFileRef = Boolean(segments?.some((s) => s.ref));

                const content =
                  hasFileRef && segments && onOpenFile
                    ? segments.map((seg, segIdx) =>
                        seg.ref ? (
                          <button
                            key={segIdx}
                            type="button"
                            className="tool-io-file-link mono"
                            title={formatToolFileRefTitle(seg.ref)}
                            data-file-ref={seg.ref.rawPath}
                            onClick={() => onOpenFile(seg.ref!)}
                          >
                            {seg.text}
                          </button>
                        ) : (
                          <Fragment key={segIdx}>{seg.text}</Fragment>
                        ),
                      )
                    : span.text;

                if (classes.length === 1 && !style) {
                  return <Fragment key={spanIdx}>{content}</Fragment>;
                }

                return (
                  <span
                    key={spanIdx}
                    className={classes.join(" ")}
                    style={style}
                  >
                    {content}
                  </span>
                );
              })}
        </div>
      ))}
    </div>
  );
}

function diffVerb(
  tool: ToolCallItem,
  isStreaming: boolean,
  hasBeforeOrUnified: boolean,
): string {
  const lower = (tool.mcpTool ?? tool.name).trim().toLowerCase();
  const isWriteLike = WRITE_LIKE_TOOL_NAMES.has(lower) || !hasBeforeOrUnified;
  if (isStreaming) {
    return isWriteLike ? "正在写入" : "正在修改";
  }
  return isWriteLike ? "写入" : "修改";
}

function extractExplicitTerminalCommand(
  tool: ToolCallItem,
  payload: Extract<MetisToolViewPayload, { kind: "execute" }> | undefined,
  parsedInput: Record<string, unknown> | null,
): string | undefined {
  if (tool.viewPayload?.kind === "execute" && tool.viewPayload.command.trim()) {
    return tool.viewPayload.command.trim();
  }
  if (tool.command?.trim()) return tool.command.trim();
  const fromInput = extractToolCommand({
    structuredInput: parsedInput ?? undefined,
    toolKind: "execute",
    maxChars: Number.MAX_SAFE_INTEGER,
  });
  if (fromInput) return fromInput;
  if (payload?.command?.trim()) {
    const candidate = payload.command.trim();
    const explicitBrief = tool.brief?.trim() || payload.brief?.trim();
    if (
      candidate !== tool.name &&
      (!explicitBrief || candidate !== explicitBrief)
    ) {
      return candidate;
    }
  }
  return undefined;
}

function parseMcpDisplay(tool: ToolCallItem): {
  readonly server?: string;
  readonly toolName: string;
} {
  const identity = resolveNormalizedMcpIdentity(tool);
  return {
    ...(identity.server ? { server: identity.server } : {}),
    toolName: identity.toolName,
  };
}

function McpOriginBadge({
  server,
  toolName,
}: {
  server?: string;
  toolName?: string;
}) {
  const trimmed = server?.trim();
  if (!trimmed || isAnyBuiltinMcpServer(trimmed)) return null;
  const title = toolName?.trim()
    ? `MCP · ${trimmed} / ${toolName.trim()}`
    : `MCP · ${trimmed}`;
  return (
    <span
      className="tool-mcp-origin-badge mono"
      data-testid="tool-mcp-origin-badge"
      title={title}
    >
      {trimmed}
    </span>
  );
}

export interface ToolCardCommonProps {
  tool: ToolCallItem;
  resolvedKind: MetisToolKind;
  isExpanded: boolean;
  onToggle: () => void;
  onOpenFile?: (target: ParsedFileReference) => void;
  nested?: boolean;
}

/* ---------------------------------------------------------------------------
 * 1. Read Semantic View
 * ------------------------------------------------------------------------- */
export function ReadToolView({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
  nested = false,
}: Omit<ToolCardCommonProps, "resolvedKind">) {
  const { copied, copy } = useTransientCopied();
  const payload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, "read");
    return p?.kind === "read" ? p : undefined;
  }, [tool]);

  const fileRef = resolveStructuredFileRef(tool);
  const displayPath =
    payload?.path ||
    (fileRef ? fileRef.rawPath : "") ||
    tool.summary?.trim() ||
    tool.name;
  const lineRangeLabel = formatReadLineRange(
    payload?.startLine ?? fileRef?.startLine,
    payload?.endLine ?? fileRef?.endLine,
  );
  const hasCodeContent = Boolean(
    payload && payload.content.length > 0 && tool.status !== "error",
  );
  const hasDetail = Boolean(
    hasCodeContent || tool.inputPreview || tool.outputPreview || tool.outputTail,
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      allowSticky={!nested}
      className={`tool-spine-item tool-intent-exploration tool-kind-read ${nested ? "is-nested" : ""}`.trim()}
      headerClassName="tool-spine-head"
      bodyClassName="tool-spine-indent"
      testId="tool-card-exploration"
      dataToolKind="read"
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <>
          <button
            type="button"
            className="tool-spine-lead"
            data-stream-nav-item="true"
            data-stream-disclosure={hasDetail ? "true" : undefined}
            aria-expanded={hasDetail ? open : undefined}
            disabled={!hasDetail}
            title={stuck ? "点击回到顶部" : undefined}
            onClick={onHeaderClick}
          >
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind="read" size={12} status={tool.status} />
            <span className="tool-verb">读取</span>
          </button>

          {fileRef && onOpenFile ? (
            <button
              type="button"
              className="tool-inline-file-link mono"
              data-testid="tool-file-link"
              data-file-ref={fileRef.rawPath}
              title={formatToolFileRefTitle(fileRef)}
              aria-label={formatToolFileRefTitle(fileRef)}
              onClick={(e) => {
                e.stopPropagation();
                onOpenFile(fileRef);
              }}
            >
              {displayPath}
            </button>
          ) : (
            <button
              type="button"
              className="tool-spine-subject mono"
              tabIndex={-1}
              disabled={!hasDetail}
              title={stuck ? "点击回到顶部" : undefined}
              onClick={onHeaderClick}
            >
              {displayPath}
            </button>
          )}

          {lineRangeLabel && (
            <span className="tool-inline-metric mono tnum">{lineRangeLabel}</span>
          )}
          <McpOriginBadge server={tool.mcpServer} toolName={tool.mcpTool} />

          <button
            type="button"
            className="tool-spine-tail"
            tabIndex={-1}
            disabled={!hasDetail}
            title={stuck ? "点击回到顶部" : undefined}
            onClick={onHeaderClick}
          >
            {tool.status === "error" && (
              <span className="tool-exit-inline mono tnum">
                {tool.exitCode !== undefined ? `exit ${tool.exitCode}` : "ERR"}
              </span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration mono tnum">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </button>
        </>
      )}
    >
      {hasCodeContent && payload ? (
        <>
          <div className="tool-inline-actions">
            {payload.truncated && (
              <span className="tool-inline-hint">已截断预览</span>
            )}
            <button
              type="button"
              className={`tool-io-action-btn ${copied ? "copied" : ""}`.trim()}
              onClick={() => copy(payload.content)}
              aria-label="复制文件内容"
              title="复制文件内容"
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
            {onOpenFile && (
              <button
                type="button"
                className="tool-io-action-btn"
                onClick={() =>
                  onOpenFile({
                    rawPath: payload.path,
                    ...(payload.startLine !== undefined
                      ? { startLine: payload.startLine }
                      : {}),
                    ...(payload.endLine !== undefined
                      ? { endLine: payload.endLine }
                      : {}),
                  })
                }
              >
                <span>在右侧打开</span>
                <ArrowUpRight size={11} aria-hidden="true" />
              </button>
            )}
          </div>
          <CodeSurface
            code={payload.content}
            languageOrPath={payload.language || payload.path}
            startLine={payload.startLine ?? 1}
            showLineNumbers
            maxCollapsedLines={40}
            onOpenFile={
              onOpenFile
                ? (line) =>
                    onOpenFile({
                      rawPath: payload.path,
                      ...(line !== undefined ? { startLine: line } : {}),
                    })
                : undefined
            }
            testId="tool-read-code-surface"
          />
        </>
      ) : (
        <StructuredFallbackIo tool={tool} onOpenFile={onOpenFile} />
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 2. Search Semantic View
 * ------------------------------------------------------------------------- */
function SearchToolView({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
  nested = false,
}: Omit<ToolCardCommonProps, "resolvedKind">) {
  const payload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, "search");
    return p?.kind === "search" ? p : undefined;
  }, [tool]);

  const query = payload?.query?.trim();
  const totalFiles = payload?.totalFiles ?? payload?.groups.length ?? 0;
  const totalMatches =
    payload?.totalMatches ??
    payload?.groups.reduce((acc, g) => acc + g.matches.length, 0) ??
    0;
  const countMetric =
    totalMatches > 0 || totalFiles > 0
      ? totalMatches > 0
        ? `${totalMatches} 处 · ${Math.max(1, totalFiles)} 文件`
        : `${totalFiles} 个文件`
      : null;

  const searchIdentity = useMemo(
    () => resolveNormalizedMcpIdentity(tool),
    [tool],
  );
  const searchVerb = (() => {
    if (isMetisSearchMcpServer(searchIdentity.server)) {
      const lower = searchIdentity.toolName.trim().toLowerCase();
      if (lower === "search_files") return "查找文件";
      if (lower === "search_content") return "搜索内容";
    }
    return "搜索";
  })();
  const fallbackSearchSubject =
    (tool.brief && !isRedundantToolDisplaySubtitle(tool.brief, tool)
      ? tool.brief.trim()
      : undefined) ??
    (tool.summary && !isRedundantToolDisplaySubtitle(tool.summary, tool)
      ? tool.summary.trim()
      : undefined);
  const subjectText = query
    ? `“${query}”`
    : payload?.scope || fallbackSearchSubject || "";
  const hasGroups = Boolean(payload && payload.groups.length > 0);
  const hasDetail = Boolean(
    hasGroups ||
      (payload && tool.status === "done") ||
      tool.inputPreview ||
      tool.outputPreview,
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      allowSticky={!nested}
      className={`tool-spine-item tool-intent-exploration tool-kind-search ${nested ? "is-nested" : ""}`.trim()}
      bodyClassName="tool-spine-indent"
      testId="tool-card-exploration"
      dataToolKind="search"
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind="search" size={12} status={tool.status} />
            <span className="tool-verb">{searchVerb}</span>
            {subjectText && (
              <span className="tool-search-query mono">{subjectText}</span>
            )}
            {payload?.scope && query && (
              <span className="tool-inline-hint mono">{payload.scope}</span>
            )}
            <McpOriginBadge server={tool.mcpServer} toolName={tool.mcpTool} />
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {countMetric && (
              <span className="tool-inline-metric">{countMetric}</span>
            )}
            {tool.status === "error" && (
              <span className="tool-exit-inline">
                {tool.exitCode !== undefined ? `exit ${tool.exitCode}` : "ERR"}
              </span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {hasGroups && payload ? (
        <div className="tool-search-groups" data-testid="tool-search-groups">
          {payload.groups.map((group) => (
            <div key={group.path} className="tool-search-group">
              <div className="tool-search-file-head">
                {onOpenFile ? (
                  <button
                    type="button"
                    className="tool-search-file-link mono"
                    data-testid="tool-file-link"
                    data-file-ref={group.path}
                    title={`打开文件 ${group.path}`}
                    onClick={() => onOpenFile({ rawPath: group.path })}
                  >
                    {group.path}
                  </button>
                ) : (
                  <span className="tool-search-file-name mono">
                    {group.path}
                  </span>
                )}
                {group.matches.length > 0 && (
                  <span className="tool-inline-hint mono tnum">
                    {group.matches.length}
                  </span>
                )}
              </div>
              {group.matches.length > 0 && (
                <div className="tool-search-matches">
                  {group.matches.map((m, idx) => {
                    const rowInner = (
                      <>
                        {m.line !== undefined && (
                          <span className="tool-search-line-no mono tnum">
                            L{m.line}
                          </span>
                        )}
                        <span className="tool-search-match-text mono">
                          {renderHighlightedSearchMatchText(m.text, query)}
                        </span>
                      </>
                    );
                    return onOpenFile ? (
                      <button
                        key={`${group.path}:${m.line ?? idx}:${idx}`}
                        type="button"
                        className="tool-search-match-row is-clickable"
                        onClick={() =>
                          onOpenFile({
                            rawPath: group.path,
                            ...(m.line !== undefined && m.line >= 1
                              ? { startLine: m.line }
                              : {}),
                          })
                        }
                      >
                        {rowInner}
                      </button>
                    ) : (
                      <div
                        key={`${group.path}:${m.line ?? idx}:${idx}`}
                        className="tool-search-match-row"
                      >
                        {rowInner}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))}
          {payload.truncated && (
            <div className="tool-inline-hint">仅展示部分匹配结果</div>
          )}
        </div>
      ) : payload &&
        payload.groups.length === 0 &&
        tool.status === "done" ? (
        <div className="tool-empty-note">未找到匹配结果</div>
      ) : (
        <StructuredFallbackIo tool={tool} onOpenFile={onOpenFile} />
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 9. Web / Fetch Semantic View
 * ------------------------------------------------------------------------- */
function WebToolView({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
  nested = false,
}: Omit<ToolCardCommonProps, "resolvedKind">) {
  const payload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, "fetch");
    return p?.kind === "web" ? p : undefined;
  }, [tool]);

  const isSearchMode = payload?.mode === "search";
  const verb = isSearchMode ? "检索" : "抓取";
  const safeResults = useMemo(
    () =>
      (payload?.results ?? []).map((item) => {
        const safeUrl = toSafeHttpUrl(item.url);
        return {
          ...item,
          safeUrl,
          displayDomain: extractDomainFromUrl(safeUrl ?? undefined, item.domain),
        };
      }),
    [payload?.results],
  );
  const subjectText = isSearchMode
    ? payload?.query
      ? `“${payload.query}”`
      : tool.summary?.trim() || tool.name
    : payload?.url
      ? extractDomainFromUrl(payload.url)
      : tool.summary?.trim() || tool.name;
  const countMetric =
    isSearchMode && safeResults.length > 0
      ? `${safeResults.length} 条结果`
      : null;
  const hasDetail = Boolean(
    safeResults.length > 0 ||
      payload?.markdown ||
      tool.inputPreview ||
      tool.outputPreview,
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      allowSticky={!nested}
      className={`tool-spine-item tool-intent-exploration tool-kind-web ${nested ? "is-nested" : ""}`.trim()}
      bodyClassName="tool-spine-indent"
      testId="tool-card-exploration"
      dataToolKind="fetch"
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind="fetch" size={12} status={tool.status} />
            <span className="tool-verb">{verb}</span>
            <span className="tool-web-subject mono" title={payload?.url}>
              {subjectText}
            </span>
            <McpOriginBadge server={tool.mcpServer} toolName={tool.mcpTool} />
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {countMetric && (
              <span className="tool-inline-metric">{countMetric}</span>
            )}
            {tool.status === "error" && (
              <span className="tool-exit-inline">
                {tool.exitCode !== undefined ? `exit ${tool.exitCode}` : "ERR"}
              </span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {isSearchMode && safeResults.length > 0 ? (
        <div className="tool-web-results" data-testid="tool-web-results">
          {safeResults.map((item, idx) => (
            <div key={`${item.url}-${idx}`} className="tool-web-result-item">
              {item.safeUrl ? (
                <a
                  href={item.safeUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="tool-web-result-link"
                >
                  <span className="tool-web-result-title">{item.title}</span>
                  <ExternalLink
                    size={10}
                    className="tool-web-result-ext"
                    aria-hidden="true"
                  />
                </a>
              ) : (
                <span className="tool-web-result-title">{item.title}</span>
              )}
              {item.displayDomain && (
                <span className="tool-web-result-domain mono">
                  {item.displayDomain}
                </span>
              )}
              {item.snippet && (
                <p className="tool-web-result-snippet">{item.snippet}</p>
              )}
            </div>
          ))}
        </div>
      ) : payload?.markdown ? (
        <div className="tool-web-markdown" data-testid="tool-web-markdown">
          <MarkdownBody
            content={payload.markdown}
            compact
            onOpenFile={onOpenFile}
          />
          {payload.truncated && (
            <div className="tool-inline-hint">内容已截断</div>
          )}
        </div>
      ) : (
        <StructuredFallbackIo tool={tool} onOpenFile={onOpenFile} />
      )}
    </CollapsibleSpineBlock>
  );
}

export function SingleExplorationRow({
  tool,
  resolvedKind,
  isExpanded,
  onToggle,
  onOpenFile,
  nested = false,
}: ToolCardCommonProps) {
  if (resolvedKind === "search" || tool.viewPayload?.kind === "search") {
    return (
      <SearchToolView
        tool={tool}
        isExpanded={isExpanded}
        onToggle={onToggle}
        onOpenFile={onOpenFile}
        nested={nested}
      />
    );
  }
  if (resolvedKind === "fetch" || tool.viewPayload?.kind === "web") {
    return (
      <WebToolView
        tool={tool}
        isExpanded={isExpanded}
        onToggle={onToggle}
        onOpenFile={onOpenFile}
        nested={nested}
      />
    );
  }
  return (
    <ReadToolView
      tool={tool}
      isExpanded={isExpanded}
      onToggle={onToggle}
      onOpenFile={onOpenFile}
      nested={nested}
    />
  );
}

export function ExplorationRollupRow({
  entry,
  isExpanded,
  onToggle,
  stepExpandedMap,
  onToggleStep,
  onOpenFile,
}: {
  entry: Extract<ToolTimelineGroupEntry, { kind: "exploration-rollup" }>;
  isExpanded: boolean;
  onToggle: () => void;
  stepExpandedMap: Record<string, boolean>;
  onToggleStep: (toolId: string, currentExpanded: boolean) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const isRunning = entry.status === "running";
  const label = formatExplorationRollupLabel(entry.counts, isRunning);

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      className="tool-spine-item tool-exploration-rollup"
      bodyClassName="tool-spine-indent tool-rollup-steps"
      testId="tool-exploration-rollup"
      dataStatus={entry.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-rollup-trigger"
          data-stream-nav-item="true"
          data-stream-disclosure="true"
          aria-expanded={open}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-rollup-main">
            {inlineChevron}
            {isRunning ? (
              <span className="tool-micro-dot is-running" aria-hidden="true" />
            ) : (
              <Search
                size={12}
                className="tool-kind-icon tone-read"
                aria-hidden="true"
              />
            )}
            <span className="tool-rollup-label">{label}</span>
          </span>
          <span className="tool-rollup-meta mono tnum">
            {!isRunning && entry.totalDurationMs > 0
              ? formatToolDuration(entry.totalDurationMs)
              : null}
          </span>
        </button>
      )}
    >
      {entry.tools.map((step) => {
        const stepKind = resolveToolDisplayKind(step);
        const stepExpanded =
          stepExpandedMap[step.id] ??
          shouldAutoExpandStreamingTool(step, stepKind);
        return (
          <SingleExplorationRow
            key={step.id}
            tool={step}
            resolvedKind={stepKind}
            isExpanded={stepExpanded}
            onToggle={() => onToggleStep(step.id, stepExpanded)}
            onOpenFile={onOpenFile}
            nested
          />
        );
      })}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 3. Edit / Write / Patch Semantic View (Zero-Card + Live Tail-Follow + Lezer)
 * ------------------------------------------------------------------------- */
export function DiffToolCard({
  tool,
  resolvedKind,
  isExpanded,
  onToggle,
  onOpenFile,
}: ToolCardCommonProps) {
  const { copied, copy } = useTransientCopied();
  const editPayload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, "edit");
    return p?.kind === "edit" ? p : undefined;
  }, [tool]);

  const diffInput = useMemo(() => {
    const unified = editPayload?.unified ?? tool.diff?.unified;
    const before = editPayload?.before ?? tool.diff?.before;
    const after = editPayload?.after ?? tool.diff?.after;
    return {
      unified,
      before,
      after,
      oldStartLine: editPayload?.oldStartLine,
      newStartLine: editPayload?.newStartLine,
    };
  }, [editPayload, tool.diff]);

  const dualRows = useMemo(
    () => buildDualGutterDiffRows(diffInput),
    [diffInput],
  );

  const fileRef = resolveStructuredFileRef(tool);
  const fallbackStat = extractDiffStatFallback(tool);
  const added = fallbackStat.added;
  const removed = fallbackStat.removed;
  const hasDelta =
    (added !== undefined && added > 0) ||
    (removed !== undefined && removed > 0);
  const displayPath =
    editPayload?.path?.trim() ||
    tool.diff?.path?.trim() ||
    (fileRef ? formatToolFileRefPath(fileRef) : "") ||
    fallbackStat.cleanedSummary ||
    tool.summary?.trim() ||
    tool.name;

  const isStreamingEdit = Boolean(
    tool.streaming ||
      (tool.status === "running" &&
        (diffInput.after !== undefined || diffInput.unified !== undefined)),
  );
  const isPureWriteStream = Boolean(
    isStreamingEdit &&
      diffInput.after !== undefined &&
      !diffInput.before &&
      !diffInput.unified,
  );
  const hasBeforeOrUnified = Boolean(diffInput.before || diffInput.unified);
  const verb = diffVerb(tool, isStreamingEdit, hasBeforeOrUnified);
  const hasDetail = Boolean(
    dualRows.length > 0 ||
      isPureWriteStream ||
      tool.inputPreview ||
      tool.outputPreview,
  );

  const copyPayload =
    diffInput.unified ||
    diffInput.after ||
    (dualRows.length > 0
      ? dualRows.map((r) => r.text).join("\n")
      : tool.outputPreview || tool.inputPreview || "");

  const streamContentKey = `${diffInput.after?.length ?? 0}:${diffInput.unified?.length ?? 0}:${dualRows.length}`;

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className={`tool-spine-item tool-intent-diff ${isStreamingEdit ? "is-streaming" : ""}`.trim()}
      headerClassName="tool-spine-head"
      bodyClassName="tool-spine-indent tool-diff-surface"
      testId="tool-card-diff"
      dataToolKind={resolvedKind}
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <>
          <button
            type="button"
            className="tool-spine-lead"
            data-stream-nav-item="true"
            data-stream-disclosure={hasDetail ? "true" : undefined}
            aria-expanded={hasDetail ? open : undefined}
            disabled={!hasDetail}
            title={stuck ? "点击回到顶部" : undefined}
            onClick={onHeaderClick}
          >
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind={resolvedKind} size={12} status={tool.status} />
            <span className="tool-verb">{verb}</span>
          </button>

          {fileRef && onOpenFile ? (
            <button
              type="button"
              className="tool-inline-file-link mono"
              data-testid="tool-file-link"
              data-file-ref={fileRef.rawPath}
              title={formatToolFileRefTitle(fileRef)}
              aria-label={formatToolFileRefTitle(fileRef)}
              onClick={(e) => {
                e.stopPropagation();
                onOpenFile(fileRef);
              }}
            >
              {displayPath}
            </button>
          ) : (
            <button
              type="button"
              className="tool-spine-subject mono"
              tabIndex={-1}
              disabled={!hasDetail}
              title={stuck ? "点击回到顶部" : undefined}
              onClick={onHeaderClick}
            >
              {displayPath}
            </button>
          )}

          <McpOriginBadge server={tool.mcpServer} toolName={tool.mcpTool} />

          <button
            type="button"
            className="tool-spine-tail"
            tabIndex={-1}
            disabled={!hasDetail}
            title={stuck ? "点击回到顶部" : undefined}
            onClick={onHeaderClick}
          >
            {hasDelta && (
              <span className="tool-diff-delta mono tnum">
                {added !== undefined && added > 0 && (
                  <span className="tool-diff-add">+{added}</span>
                )}
                {removed !== undefined && removed > 0 && (
                  <span className="tool-diff-del">-{removed}</span>
                )}
              </span>
            )}
            {tool.status === "error" && (
              <span className="tool-exit-inline mono tnum">
                {tool.exitCode !== undefined ? `exit ${tool.exitCode}` : "ERR"}
              </span>
            )}
            {tool.status === "running" ? (
              <LiveElapsedTimer
                active={true}
                startedAtMs={tool.startedAtMs}
                initialMs={tool.durationMs}
              />
            ) : (
              tool.durationMs > 0 && (
                <span className="tool-duration mono tnum">
                  {formatToolDuration(tool.durationMs)}
                </span>
              )
            )}
          </button>
        </>
      )}
    >
      <div className="tool-inline-actions">
        {editPayload?.truncated && (
          <span className="tool-inline-hint">差异内容已截断</span>
        )}
        {copyPayload && (
          <button
            type="button"
            className={`tool-io-action-btn ${copied ? "copied" : ""}`.trim()}
            onClick={() => copy(copyPayload)}
            aria-label="复制变更内容"
            title="复制变更内容"
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        )}
        {fileRef && onOpenFile && (
          <button
            type="button"
            className="tool-io-action-btn"
            onClick={() => onOpenFile(fileRef)}
          >
            <span>查看文件</span>
            <ArrowUpRight size={11} aria-hidden="true" />
          </button>
        )}
      </div>

      {isPureWriteStream ? (
        <LiveStreamingViewport active={true} contentKey={streamContentKey}>
          <CodeSurface
            code={diffInput.after ?? ""}
            languageOrPath={displayPath}
            startLine={diffInput.newStartLine ?? 1}
            showLineNumbers
            streaming
            onOpenFile={
              fileRef && onOpenFile
                ? (line) =>
                    onOpenFile({
                      rawPath: fileRef.rawPath,
                      ...(line !== undefined ? { startLine: line } : {}),
                    })
                : undefined
            }
            testId="tool-edit-streaming-code"
          />
        </LiveStreamingViewport>
      ) : dualRows.length > 0 ? (
        isStreamingEdit ? (
          <LiveStreamingViewport active={true} contentKey={streamContentKey}>
            <HighlightedDiffView
              rows={dualRows}
              languageOrPath={displayPath}
              streaming
            />
          </LiveStreamingViewport>
        ) : (
          <HighlightedDiffView
            rows={dualRows}
            languageOrPath={displayPath}
          />
        )
      ) : (
        <StructuredFallbackIo tool={tool} onOpenFile={onOpenFile} />
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 4. Delete / Move Semantic View
 * ------------------------------------------------------------------------- */
export function DeleteMoveToolCard({
  tool,
  resolvedKind,
  isExpanded,
  onToggle,
  onOpenFile,
}: ToolCardCommonProps) {
  const payload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, resolvedKind);
    return p?.kind === "delete_move" ? p : undefined;
  }, [tool, resolvedKind]);

  const operation: "delete" | "move" =
    payload?.operation ?? (resolvedKind === "move" ? "move" : "delete");
  const verb = operation === "move" ? "移动" : "删除";
  const entries = payload?.entries ?? [];
  const firstEntry = entries[0];
  const primarySubject = firstEntry
    ? operation === "move" && firstEntry.targetPath
      ? `${firstEntry.path} → ${firstEntry.targetPath}`
      : firstEntry.path
    : tool.summary?.trim() || tool.name;
  const extraCount = entries.length > 1 ? entries.length - 1 : 0;
  const hasDetail = Boolean(
    entries.length > 0 || tool.inputPreview || tool.outputPreview,
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-delete-move"
      bodyClassName="tool-spine-indent"
      testId="tool-card-delete-move"
      dataToolKind={operation}
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind={operation} size={12} status={tool.status} />
            <span className="tool-verb">{verb}</span>
            <span className="tool-delete-move-subject mono">{primarySubject}</span>
            {extraCount > 0 && (
              <span className="tool-inline-hint tnum">等 {entries.length} 项</span>
            )}
            <McpOriginBadge server={tool.mcpServer} toolName={tool.mcpTool} />
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {tool.status === "error" && (
              <span className="tool-exit-inline">
                {tool.exitCode !== undefined ? `exit ${tool.exitCode}` : "ERR"}
              </span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {entries.length > 0 ? (
        <div
          className="tool-delete-move-list mono"
          data-testid="tool-delete-move-list"
        >
          {entries.map((entry, idx) => (
            <div key={`${entry.path}-${idx}`} className="tool-delete-move-row">
              <span
                className={`tool-delete-move-path ${operation === "delete" ? "is-deleted" : ""}`.trim()}
              >
                {entry.path}
              </span>
              {operation === "move" && entry.targetPath && (
                <>
                  <span className="tool-delete-move-arrow" aria-hidden="true">
                    →
                  </span>
                  {onOpenFile ? (
                    <button
                      type="button"
                      className="tool-inline-file-link mono"
                      data-testid="tool-file-link"
                      data-file-ref={entry.targetPath}
                      onClick={() =>
                        onOpenFile({ rawPath: entry.targetPath! })
                      }
                    >
                      {entry.targetPath}
                    </button>
                  ) : (
                    <span className="tool-delete-move-path">
                      {entry.targetPath}
                    </span>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      ) : (
        <StructuredFallbackIo tool={tool} onOpenFile={onOpenFile} />
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 5. Execute Semantic View (Zero-Card + ANSI SGR + Live Tail-Follow)
 * ------------------------------------------------------------------------- */
export function TerminalToolCard({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
  now,
}: Omit<ToolCardCommonProps, "resolvedKind"> & {
  now?: () => number;
}) {
  const copyCmd = useTransientCopied();
  const copyOut = useTransientCopied();
  const [expandedAllOutput, setExpandedAllOutput] = useState(false);

  const payload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, "execute");
    return p?.kind === "execute" ? p : undefined;
  }, [tool]);

  const parsedInput = useMemo(
    () =>
      tryParseJsonRecord(tool.inputPreview) ??
      parseMetisJsonObjectLenient(tool.inputPreview).record ??
      null,
    [tool.inputPreview],
  );
  const metisTerminalEnvelope = useMemo(() => {
    if (!isMetisTerminalMcpServer(tool.mcpServer)) return undefined;
    for (const candidate of [tool.outputTail, tool.outputPreview]) {
      if (!candidate) continue;
      const parsed = parseMetisJsonObjectLenient(candidate).record;
      if (
        parsed &&
        (parsed.taskId !== undefined ||
          parsed.task_id !== undefined ||
          parsed.output !== undefined ||
          parsed.outputTail !== undefined ||
          parsed.stdout !== undefined ||
          parsed.stderr !== undefined ||
          parsed.exitCode !== undefined ||
          parsed.exit_code !== undefined ||
          parsed.totalBytes !== undefined)
      ) {
        return parsed;
      }
    }
    return undefined;
  }, [tool.mcpServer, tool.outputTail, tool.outputPreview]);
  const explicitCommandText = useMemo(
    () => extractExplicitTerminalCommand(tool, payload, parsedInput),
    [tool, payload, parsedInput],
  );
  const briefText = useMemo(() => {
    const explicitBrief =
      tool.brief?.trim() || (payload?.brief?.trim() || undefined);
    return extractToolBrief({
      explicitBrief,
      structuredInput: parsedInput ?? undefined,
      ...(explicitCommandText ? { summary: tool.summary } : {}),
      command: explicitCommandText,
      name: tool.name,
      ...(tool.mcpServer ? { mcpServer: tool.mcpServer } : {}),
      ...(tool.mcpTool ? { mcpTool: tool.mcpTool } : {}),
    });
  }, [
    tool.brief,
    payload?.brief,
    parsedInput,
    explicitCommandText,
    tool.summary,
    tool.name,
    tool.mcpServer,
    tool.mcpTool,
  ]);
  const nonRedundantSummary =
    tool.summary && !isRedundantToolDisplaySubtitle(tool.summary, tool)
      ? tool.summary.trim()
      : "";
  const commandText =
    explicitCommandText ?? (briefText ? "" : nonRedundantSummary);
  const isStreamingExec = Boolean(tool.streaming || tool.status === "running");

  const hasSplitStreams = Boolean(
    payload &&
      payload.stdout !== undefined &&
      payload.stdout.length > 0 &&
      payload.stderr !== undefined &&
      payload.stderr.length > 0,
  );
  const hasOnlyStderr = Boolean(
    payload &&
      (!payload.stdout || payload.stdout.length === 0) &&
      payload.stderr !== undefined &&
      payload.stderr.length > 0,
  );

  const primaryRawOutput = hasSplitStreams
    ? (payload?.stdout ?? "")
    : hasOnlyStderr
      ? ""
      : payload?.stdout !== undefined
        ? payload.stdout
        : payload?.combined !== undefined
          ? payload.combined
          : metisTerminalEnvelope
            ? typeof metisTerminalEnvelope.output === "string"
              ? metisTerminalEnvelope.output
              : typeof metisTerminalEnvelope.outputTail === "string"
                ? metisTerminalEnvelope.outputTail
                : ""
            : (tool.outputTail ?? tool.outputPreview ?? "");
  const stderrRawOutput =
    hasSplitStreams || hasOnlyStderr ? (payload?.stderr ?? "") : "";

  const stdoutLines = useMemo(
    () => (primaryRawOutput ? parseAnsiText(primaryRawOutput) : []),
    [primaryRawOutput],
  );
  const stderrLines = useMemo(
    () => (stderrRawOutput ? parseAnsiText(stderrRawOutput) : []),
    [stderrRawOutput],
  );

  const totalLineCount = stdoutLines.length + stderrLines.length;
  const shouldCollapseSettled =
    !isStreamingExec &&
    !expandedAllOutput &&
    totalLineCount > TERMINAL_SETTLED_COLLAPSE_LINES;

  const visibleStdoutLines = shouldCollapseSettled
    ? stdoutLines.slice(0, TERMINAL_SETTLED_COLLAPSE_LINES)
    : stdoutLines;
  const remainingBudget = shouldCollapseSettled
    ? Math.max(0, TERMINAL_SETTLED_COLLAPSE_LINES - visibleStdoutLines.length)
    : stderrLines.length;
  const visibleStderrLines = shouldCollapseSettled
    ? stderrLines.slice(0, remainingBudget)
    : stderrLines;
  const hiddenLineCount = shouldCollapseSettled
    ? totalLineCount - visibleStdoutLines.length - visibleStderrLines.length
    : 0;

  const rawCombinedForCopy = useMemo(() => {
    if (hasSplitStreams) {
      return stripAnsiText(`${primaryRawOutput}\n${stderrRawOutput}`);
    }
    if (hasOnlyStderr) {
      return stripAnsiText(stderrRawOutput);
    }
    return primaryRawOutput ? stripAnsiText(primaryRawOutput) : "";
  }, [hasSplitStreams, hasOnlyStderr, primaryRawOutput, stderrRawOutput]);

  const effectiveExitCode = tool.exitCode ?? payload?.exitCode;
  const termEnvelopeStatus =
    typeof metisTerminalEnvelope?.status === "string"
      ? metisTerminalEnvelope.status.trim().toLowerCase()
      : undefined;
  const termEnvelopeSignal =
    typeof metisTerminalEnvelope?.signal === "string"
      ? metisTerminalEnvelope.signal.trim()
      : undefined;
  const isBackgroundRunning = Boolean(
    termEnvelopeStatus === "running" ||
      (parsedInput?.background === true &&
        tool.status === "done" &&
        termEnvelopeStatus === undefined &&
        effectiveExitCode === undefined),
  );
  const bgTaskId =
    typeof metisTerminalEnvelope?.taskId === "string"
      ? metisTerminalEnvelope.taskId.trim()
      : undefined;
  const nonZeroExit =
    effectiveExitCode !== undefined && effectiveExitCode !== 0
      ? `exit ${effectiveExitCode}`
      : termEnvelopeStatus === "timed_out" || termEnvelopeStatus === "timeout"
        ? "已超时"
        : termEnvelopeStatus === "killed" ||
            termEnvelopeStatus === "cancelled" ||
            termEnvelopeStatus === "canceled"
          ? termEnvelopeSignal
            ? `已终止 (${termEnvelopeSignal})`
            : "已终止"
          : termEnvelopeStatus === "failed" ||
              termEnvelopeStatus === "error" ||
              tool.status === "error"
            ? "ERR"
            : null;
  const hasOutput = stdoutLines.length > 0 || stderrLines.length > 0;
  const hasDetail = Boolean(
    hasOutput ||
      commandText ||
      tool.outputPreview ||
      tool.inputPreview ||
      tool.command ||
      payload,
  );
  const streamContentKey = `${primaryRawOutput.length}:${stderrRawOutput.length}:${totalLineCount}`;

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className={`tool-spine-item tool-intent-terminal ${isStreamingExec ? "is-streaming" : ""}`.trim()}
      bodyClassName="tool-spine-indent tool-terminal-surface"
      testId="tool-card-terminal"
      dataToolKind="execute"
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind="execute" size={12} status={tool.status} />
            {briefText ? (
              <span
                className="tool-terminal-brief"
                data-testid="tool-terminal-brief"
                title={commandText || briefText}
              >
                {briefText}
              </span>
            ) : commandText ? (
              <span
                className="tool-terminal-cmd mono"
                data-testid="tool-terminal-cmd"
                title={commandText}
              >
                <span className="tool-terminal-prompt">$</span> {commandText}
              </span>
            ) : (
              <span className="tool-verb" title={tool.name}>
                {formatToolDisplayName(tool)}
              </span>
            )}
            <McpOriginBadge server={tool.mcpServer} toolName={tool.mcpTool} />
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {isBackgroundRunning && !nonZeroExit && (
              <span className="tool-inline-metric">后台运行</span>
            )}
            {nonZeroExit ? (
              <span className="tool-exit-inline">{nonZeroExit}</span>
            ) : tool.status === "done" && !isBackgroundRunning ? (
              <Check
                size={11}
                className="tool-status-done-icon"
                aria-hidden="true"
              />
            ) : null}
            {tool.status === "running" ? (
              <LiveElapsedTimer
                active={true}
                startedAtMs={tool.startedAtMs}
                initialMs={tool.durationMs}
                now={now}
              />
            ) : (
              tool.durationMs > 0 && (
                <span className="tool-duration">
                  {formatToolDuration(tool.durationMs)}
                </span>
              )
            )}
          </span>
        </button>
      )}
    >
      {commandText && (
        <div
          className="tool-terminal-command-block mono"
          data-testid="tool-terminal-full-command"
        >
          <span
            className="tool-terminal-prompt tool-terminal-command-prompt"
            aria-hidden="true"
          >
            $
          </span>
          <pre className="tool-terminal-command-pre">{commandText}</pre>
        </div>
      )}

      <div className="tool-inline-actions">
        {payload?.cwd && (
          <span className="tool-inline-hint mono" title={payload.cwd}>
            {payload.cwd}
          </span>
        )}
        {payload?.truncated && (
          <span className="tool-inline-hint">已保留尾部输出</span>
        )}
        {commandText && (
          <button
            type="button"
            className={`tool-io-action-btn ${copyCmd.copied ? "copied" : ""}`.trim()}
            onClick={() => copyCmd.copy(commandText)}
            aria-label="复制命令"
            title="复制命令"
          >
            {copyCmd.copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copyCmd.copied ? "已复制命令" : "复制命令"}</span>
          </button>
        )}
        {rawCombinedForCopy && (
          <button
            type="button"
            className={`tool-io-action-btn ${copyOut.copied ? "copied" : ""}`.trim()}
            onClick={() => copyOut.copy(rawCombinedForCopy)}
            aria-label="复制输出"
            title="复制输出"
          >
            {copyOut.copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copyOut.copied ? "已复制输出" : "复制输出"}</span>
          </button>
        )}
      </div>

      {hasOutput ? (
        <>
          <LiveStreamingViewport
            active={isStreamingExec}
            contentKey={streamContentKey}
            className="tool-terminal-viewport"
          >
            {visibleStdoutLines.length > 0 && (
              <AnsiLinesBlock
                lines={visibleStdoutLines}
                onOpenFile={onOpenFile}
              />
            )}
            {visibleStderrLines.length > 0 && (
              <AnsiLinesBlock
                lines={visibleStderrLines}
                isStderr
                onOpenFile={onOpenFile}
              />
            )}
          </LiveStreamingViewport>
          {!isStreamingExec &&
            totalLineCount > TERMINAL_SETTLED_COLLAPSE_LINES && (
              <button
                type="button"
                className="metis-code-surface-toggle"
                data-testid="tool-terminal-collapse-toggle"
                onClick={() => setExpandedAllOutput((v) => !v)}
                aria-expanded={expandedAllOutput}
              >
                {expandedAllOutput
                  ? "收起多余行"
                  : `展开其余 ${hiddenLineCount} 行`}
              </button>
            )}
        </>
      ) : (
        <div className="tool-terminal-empty mono">
          {tool.status === "running"
            ? "正在执行命令…"
            : isBackgroundRunning
              ? bgTaskId
                ? `命令已在后台启动（任务 ${bgTaskId.slice(0, 8)}，暂无输出）`
                : "命令已在后台启动（暂无输出）"
              : "（无输出）"}
        </div>
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 6. Subagent Borderless Delegation Row + Expandable Child Steps
 * ------------------------------------------------------------------------- */
function SubagentStepItem({
  step,
  nestedTool,
  onOpenFile,
}: {
  step: SubagentStepPreview;
  nestedTool?: ToolCallItem;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const [open, setOpen] = useState(false);
  const nestedPayload = useMemo(() => {
    if (!nestedTool) return undefined;
    return resolveEffectiveViewPayload(
      nestedTool,
      resolveToolDisplayKind(nestedTool),
    );
  }, [nestedTool]);
  const nestedExecLines = useMemo(() => {
    if (nestedPayload?.kind !== "execute") return [];
    let raw =
      nestedPayload.combined ??
      nestedPayload.stdout ??
      nestedPayload.stderr;
    if (raw === undefined) {
      const candidate = nestedTool?.outputTail ?? nestedTool?.outputPreview ?? "";
      if (candidate && isMetisTerminalMcpServer(nestedTool?.mcpServer)) {
        const env = parseMetisJsonObjectLenient(candidate).record;
        if (
          env &&
          (env.taskId !== undefined ||
            env.task_id !== undefined ||
            env.output !== undefined ||
            env.outputTail !== undefined ||
            env.exitCode !== undefined ||
            env.exit_code !== undefined)
        ) {
          raw =
            typeof env.output === "string"
              ? env.output
              : typeof env.outputTail === "string"
                ? env.outputTail
                : "";
        } else {
          raw = candidate;
        }
      } else {
        raw = candidate;
      }
    }
    return raw ? parseAnsiText(raw) : [];
  }, [
    nestedPayload,
    nestedTool?.mcpServer,
    nestedTool?.outputPreview,
    nestedTool?.outputTail,
  ]);
  const nestedDiffRows = useMemo(() => {
    if (nestedPayload?.kind !== "edit") return [];
    return buildDualGutterDiffRows(nestedPayload);
  }, [nestedPayload]);

  const canExpand = Boolean(
    nestedTool &&
      (nestedTool.viewPayload ||
        nestedTool.diff ||
        nestedTool.inputPreview ||
        nestedTool.outputPreview ||
        nestedTool.outputTail),
  );

  const stepIdentityInput = useMemo(
    () => ({
      name: step.name,
      ...(step.mcpServer ?? nestedTool?.mcpServer
        ? { mcpServer: step.mcpServer ?? nestedTool?.mcpServer }
        : {}),
      ...(step.mcpTool ?? nestedTool?.mcpTool
        ? { mcpTool: step.mcpTool ?? nestedTool?.mcpTool }
        : {}),
      ...(nestedTool?.inputPreview
        ? { inputPreview: nestedTool.inputPreview }
        : {}),
      ...(nestedTool?.viewPayload
        ? { viewPayload: nestedTool.viewPayload }
        : {}),
    }),
    [
      step.name,
      step.mcpServer,
      step.mcpTool,
      nestedTool?.mcpServer,
      nestedTool?.mcpTool,
      nestedTool?.inputPreview,
      nestedTool?.viewPayload,
    ],
  );
  const stepDisplayName = useMemo(
    () => formatToolDisplayName(stepIdentityInput),
    [stepIdentityInput],
  );
  const showStepSummary = Boolean(
    step.summary &&
      step.summary.trim().toLowerCase() !==
        stepDisplayName.trim().toLowerCase() &&
      !isRedundantToolDisplaySubtitle(step.summary, stepIdentityInput),
  );

  const rowContent = (
    <>
      {canExpand ? (
        <ChevronRight
          size={11}
          className={`tool-chevron ${open ? "open" : ""}`}
          aria-hidden="true"
        />
      ) : null}
      {step.status === "running" ? (
        <span className="tool-micro-dot is-running" aria-hidden="true" />
      ) : step.status === "error" ? (
        <AlertCircle
          size={11}
          className="tool-status-danger-icon"
          aria-hidden="true"
        />
      ) : (
        <span className="tool-micro-dot is-done" aria-hidden="true" />
      )}
      <KindStrokeIcon kind={step.toolKind} size={11} status={step.status} />
      <span className="tool-subagent-step-name mono" title={step.name}>
        {stepDisplayName}
      </span>
      {showStepSummary && (
        <span className="tool-subagent-step-summary">{step.summary}</span>
      )}
      {step.durationMs !== undefined &&
        step.durationMs > 0 &&
        step.status !== "running" && (
          <span className="tool-duration mono tnum">
            {formatToolDuration(step.durationMs)}
          </span>
        )}
    </>
  );

  return (
    <div className="tool-subagent-step-wrap" data-status={step.status}>
      {canExpand ? (
        <button
          type="button"
          className="tool-subagent-step-row tool-subagent-step-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {rowContent}
        </button>
      ) : (
        <div className="tool-subagent-step-row">{rowContent}</div>
      )}
      {canExpand && open && nestedTool && (
        <div className="tool-spine-indent tool-subagent-step-detail">
          {nestedPayload?.kind === "read" && nestedPayload.content ? (
            <CodeSurface
              code={nestedPayload.content}
              languageOrPath={nestedPayload.language || nestedPayload.path}
              startLine={nestedPayload.startLine ?? 1}
              showLineNumbers
              maxCollapsedLines={16}
              onOpenFile={
                onOpenFile
                  ? (line) =>
                      onOpenFile({
                        rawPath: nestedPayload.path,
                        ...(line !== undefined ? { startLine: line } : {}),
                      })
                  : undefined
              }
            />
          ) : nestedPayload?.kind === "edit" && nestedDiffRows.length > 0 ? (
            <HighlightedDiffView
              rows={nestedDiffRows}
              languageOrPath={nestedPayload.path}
            />
          ) : nestedPayload?.kind === "execute" && nestedExecLines.length > 0 ? (
            <AnsiLinesBlock
              lines={nestedExecLines}
              onOpenFile={onOpenFile}
            />
          ) : nestedPayload?.kind === "search" ? (
            nestedPayload.groups.length > 0 ? (
              <div className="tool-search-groups">
                {nestedPayload.groups.map((group) => (
                  <div key={group.path} className="tool-search-group">
                    <div className="tool-search-file-head">
                      {onOpenFile ? (
                        <button
                          type="button"
                          className="tool-search-file-link mono"
                          data-testid="tool-file-link"
                          data-file-ref={group.path}
                          title={`打开文件 ${group.path}`}
                          onClick={() => onOpenFile({ rawPath: group.path })}
                        >
                          {group.path}
                        </button>
                      ) : (
                        <span className="tool-search-file-name mono">
                          {group.path}
                        </span>
                      )}
                      {group.matches.length > 0 && (
                        <span className="tool-inline-hint mono tnum">
                          {group.matches.length}
                        </span>
                      )}
                    </div>
                    {group.matches.length > 0 && (
                      <div className="tool-search-matches">
                        {group.matches.slice(0, 6).map((m, idx) => (
                          <div
                            key={`${group.path}:${m.line ?? idx}:${idx}`}
                            className="tool-search-match-row"
                          >
                            {m.line !== undefined && (
                              <span className="tool-search-line-no mono tnum">
                                L{m.line}
                              </span>
                            )}
                            <span className="tool-search-match-text mono">
                              {renderHighlightedSearchMatchText(
                                m.text,
                                nestedPayload.query,
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : nestedTool.status === "done" ? (
              <div className="tool-empty-note">未找到匹配结果</div>
            ) : nestedTool.status === "running" ? (
              <div className="tool-empty-note">搜索中…</div>
            ) : (
              <StructuredFallbackIo tool={nestedTool} onOpenFile={onOpenFile} />
            )
          ) : nestedPayload?.kind === "subagent" && nestedPayload.reply ? (
            <SubagentReplyViewer
              label="子代理回复"
              text={nestedPayload.reply}
              onOpenFile={onOpenFile}
            />
          ) : (
            <StructuredFallbackIo tool={nestedTool} onOpenFile={onOpenFile} />
          )}
        </div>
      )}
    </div>
  );
}

function SubagentReplyViewer({
  label = "结果摘要",
  text,
  onOpenFile,
}: {
  label?: string;
  text: string;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const { copied, copy } = useTransientCopied();
  const prettyJson = useMemo(() => tryPrettyJson(text), [text]);

  if (prettyJson !== null) {
    return (
      <SmartResultViewer label={label} text={text} onOpenFile={onOpenFile} />
    );
  }

  return (
    <div className="tool-smart-result" data-testid="tool-subagent-reply">
      <div className="tool-io-head">
        <span className="tool-io-label">{label}</span>
        <span className="tool-io-actions">
          <button
            type="button"
            className={`tool-io-action-btn ${copied ? "copied" : ""}`.trim()}
            onClick={() => copy(text)}
            aria-label={`复制${label}`}
            title={`复制${label}`}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </span>
      </div>
      <div className="tool-smart-markdown-body">
        <MarkdownBody content={text} compact onOpenFile={onOpenFile} />
      </div>
    </div>
  );
}

function SubagentArtifactsSection({
  artifacts,
  copiedToPath,
  onOpenFile,
}: {
  artifacts?: readonly MetisToolSubagentArtifact[];
  copiedToPath?: string;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const hasArtifacts = Boolean(artifacts && artifacts.length > 0);
  if (!hasArtifacts && !copiedToPath) return null;

  const copiedFileRef =
    copiedToPath && onOpenFile ? parseStructuredPathValue(copiedToPath) : null;

  return (
    <div className="tool-subagent-artifacts" data-testid="tool-subagent-artifacts">
      {hasArtifacts && artifacts && (
        <div className="tool-subagent-artifact-group">
          <span className="tool-io-label">产物</span>
          <div className="tool-subagent-artifact-list">
            {artifacts.map((art, idx) => {
              const ref = onOpenFile ? parseStructuredPathValue(art.path) : null;
              const metaParts = [
                art.kind || art.mimeType || null,
                art.bytes !== undefined ? formatSubagentByteSize(art.bytes) : null,
              ].filter(Boolean);
              return (
                <div
                  key={`${art.path}-${idx}`}
                  className="tool-subagent-artifact-row"
                >
                  {ref && onOpenFile ? (
                    <button
                      type="button"
                      className="tool-io-file-link mono"
                      data-file-ref={ref.rawPath}
                      title={formatToolFileRefTitle(ref)}
                      onClick={() => onOpenFile(ref)}
                    >
                      {art.name || art.path}
                    </button>
                  ) : (
                    <span className="tool-subagent-artifact-path mono">
                      {art.name || art.path}
                    </span>
                  )}
                  {metaParts.length > 0 && (
                    <span className="tool-subagent-artifact-meta mono tnum">
                      {metaParts.join(" · ")}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {copiedToPath && (
        <div className="tool-subagent-copied-row">
          <span className="tool-io-label">已镜像至</span>
          {copiedFileRef && onOpenFile ? (
            <button
              type="button"
              className="tool-io-file-link mono"
              data-file-ref={copiedFileRef.rawPath}
              title={formatToolFileRefTitle(copiedFileRef)}
              onClick={() => onOpenFile(copiedFileRef)}
            >
              {copiedToPath}
            </button>
          ) : (
            <span className="tool-subagent-artifact-path mono">
              {copiedToPath}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function SubagentWarningsSection({
  warnings,
}: {
  warnings?: readonly string[];
}) {
  if (!warnings || warnings.length === 0) return null;
  return (
    <div className="tool-subagent-warnings" data-testid="tool-subagent-warnings">
      {warnings.map((warn, idx) => (
        <div key={`${idx}-${warn.slice(0, 24)}`} className="tool-subagent-warning-row">
          <AlertCircle size={11} aria-hidden="true" />
          <span>{warn}</span>
        </div>
      ))}
    </div>
  );
}

function SubagentDelegationMetaRow({
  payload,
  onOpenFile,
}: {
  payload?: MetisToolSubagentViewPayload;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  if (!payload) return null;
  const modeLabel = formatSubagentModeLabel(payload.mode);
  const waitLabel =
    payload.wait === true
      ? payload.timeoutMs
        ? `同步等待（超时 ${formatToolDuration(payload.timeoutMs)}）`
        : "同步等待"
      : payload.waitMs !== undefined && payload.waitMs > 0
        ? `软等待 ${formatToolDuration(payload.waitMs)}`
        : payload.operation === "spawn" && payload.notifyOnComplete !== false
          ? "异步派发"
          : null;
  const items: string[] = [];
  if (payload.role) items.push(`角色 ${payload.role}`);
  if (modeLabel) items.push(modeLabel);
  if (payload.engine) items.push(payload.engine);
  if (payload.model) items.push(payload.model);
  if (waitLabel) items.push(waitLabel);

  const outputPathRef =
    payload.outputPath && onOpenFile
      ? parseStructuredPathValue(payload.outputPath)
      : null;

  if (items.length === 0 && !payload.cwd && !payload.outputPath) return null;

  return (
    <div className="tool-subagent-meta-row" data-testid="tool-subagent-meta">
      {items.map((item, idx) => (
        <span key={`${item}-${idx}`} className="tool-subagent-meta-pair">
          {idx > 0 && (
            <span className="tool-subagent-meta-sep" aria-hidden="true">
              ·
            </span>
          )}
          <span className="tool-subagent-meta-item mono tnum">{item}</span>
        </span>
      ))}
      {payload.cwd && (
        <span className="tool-subagent-meta-pair">
          {items.length > 0 && (
            <span className="tool-subagent-meta-sep" aria-hidden="true">
              ·
            </span>
          )}
          <span
            className="tool-subagent-meta-item mono"
            title={`工作目录：${payload.cwd}`}
          >
            {pathBaseName(payload.cwd) || payload.cwd}
          </span>
        </span>
      )}
      {payload.outputPath && (
        <span className="tool-subagent-meta-pair">
          {(items.length > 0 || payload.cwd) && (
            <span className="tool-subagent-meta-sep" aria-hidden="true">
              ·
            </span>
          )}
          {outputPathRef && onOpenFile ? (
            <button
              type="button"
              className="tool-io-file-link mono"
              data-file-ref={outputPathRef.rawPath}
              title={`输出镜像：${payload.outputPath}`}
              onClick={() => onOpenFile(outputPathRef)}
            >
              {pathBaseName(payload.outputPath) || payload.outputPath}
            </button>
          ) : (
            <span className="tool-subagent-meta-item mono">
              {payload.outputPath}
            </span>
          )}
        </span>
      )}
    </div>
  );
}

export function SubagentDelegationBlock({
  tool,
  matchedSubagent,
  matchedSubagentSession,
  childMessages,
  isExpanded,
  onToggle,
  onOpenSubagentSession,
  onEnsureSubagentLoaded,
  onOpenFile,
  now = Date.now,
}: {
  tool: ToolCallItem;
  matchedSubagent: MatchedSubagentTarget | null;
  matchedSubagentSession?: SessionItem | null;
  childMessages?: readonly MessageItem[];
  isExpanded: boolean;
  onToggle: () => void;
  onOpenSubagentSession?: (childSessionId: string) => void;
  onEnsureSubagentLoaded?: (childSessionId: string) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
  now?: () => number;
}) {
  const resolvedSession =
    matchedSubagentSession ?? matchedSubagent?.session ?? null;
  const subagentPayload = useMemo(
    () => resolveSubagentViewPayload(tool),
    [tool],
  );
  const isMetisAgents = isMetisAgentsOperationPayload(tool, subagentPayload);
  const pres = extractSubagentPresentation(tool, matchedSubagent, {
    session: resolvedSession,
    nowMs: now(),
  });
  const canonical = pres.presentation;

  const liveElapsedMs = useLiveElapsedMs({
    active: canonical.isActive,
    startedAtMs: canonical.startedAtMs,
    settledMs: canonical.isActive
      ? canonical.settledBaseMs
      : canonical.elapsedMs,
    minElapsedMs: canonical.minElapsedMs,
    cadence: "second",
    now,
  });

  const requestedLoadForRef = useRef<string | null>(null);
  useEffect(() => {
    const targetId = pres.targetSessionId;
    if (!targetId || !onEnsureSubagentLoaded) return;
    const needsLiveStream = canonical.isActive;
    const needsSettledHydration =
      isExpanded && (!childMessages || childMessages.length === 0);
    if (!needsLiveStream && !needsSettledHydration) return;
    const requestKey = `${targetId}:${needsLiveStream ? "live" : "settled"}`;
    if (requestedLoadForRef.current === requestKey) return;
    requestedLoadForRef.current = requestKey;
    onEnsureSubagentLoaded(targetId);
  }, [
    isExpanded,
    canonical.isActive,
    pres.targetSessionId,
    childMessages,
    onEnsureSubagentLoaded,
  ]);

  const projectedChild = useMemo(
    () => projectSubagentStepsFromChildMessages(childMessages),
    [childMessages],
  );
  const hasProjectedChildSteps = projectedChild.steps.length > 0;

  const progressSubtitle = formatSubagentProgressSubtitle(
    tool,
    canonical.tone,
    hasProjectedChildSteps ? projectedChild : null,
  );

  const nestedById = useMemo(() => {
    const map = new Map<string, ToolCallItem>();
    const source = hasProjectedChildSteps
      ? projectedChild.steps
      : (tool.nestedToolCalls ?? []);
    for (const item of source) {
      map.set(item.id, item);
    }
    return map;
  }, [hasProjectedChildSteps, projectedChild.steps, tool.nestedToolCalls]);

  const peekSteps: readonly SubagentStepPreview[] = useMemo(() => {
    if (hasProjectedChildSteps) {
      return projectedChild.stepPreviews;
    }
    if (tool.subagentProgress?.recentSteps.length) {
      return tool.subagentProgress.recentSteps;
    }
    if (tool.nestedToolCalls?.length) {
      return tool.nestedToolCalls.map((item) => ({
        id: item.id,
        name: item.name,
        toolKind: resolveToolDisplayKind(item),
        summary: isBuiltinMetisWorkTool(item)
          ? formatBuiltinMetisWorkStepSummary(item)
          : (item.brief?.trim() || item.summary),
        status: item.status,
        durationMs: item.durationMs,
      }));
    }
    return [];
  }, [
    hasProjectedChildSteps,
    projectedChild.stepPreviews,
    tool.subagentProgress?.recentSteps,
    tool.nestedToolCalls,
  ]);

  const totalSteps = hasProjectedChildSteps
    ? projectedChild.totalSteps
    : (tool.subagentProgress?.totalSteps ?? tool.nestedToolCalls?.length ?? 0);

  const elapsedDisplay =
    liveElapsedMs > 0
      ? formatDurationMs(liveElapsedMs, {
          variant: "compact",
          live: canonical.isActive,
        })
      : canonical.fallbackElapsedLabel || (canonical.isActive ? "0s" : null);

  const compactMetrics = [
    totalSteps > 0 ? `${totalSteps} 步` : null,
    elapsedDisplay,
  ]
    .filter(Boolean)
    .join(" · ");

  const outcomeExcerpt = useMemo(() => {
    if (canonical.isActive) return null;
    if (projectedChild.finalSummary) {
      return projectedChild.finalSummary;
    }
    if (subagentPayload?.reply?.trim()) {
      return subagentPayload.reply.trim();
    }
    // For metis-agents JSON envelopes without a reply (e.g. async dispatch returning
    // { status: "running", mode: "one_shot" }), never dump the raw JSON envelope.
    if (isMetisAgents) {
      return null;
    }
    if (!tool.outputPreview?.trim()) return null;
    const trimmed = tool.outputPreview.trim();
    return trimmed.length > 600 ? `${trimmed.slice(0, 599)}…` : trimmed;
  }, [
    canonical.isActive,
    projectedChild.finalSummary,
    subagentPayload?.reply,
    isMetisAgents,
    tool.outputPreview,
  ]);

  const effectiveDelegationError = useMemo(() => {
    if (subagentPayload?.error?.trim()) return subagentPayload.error.trim();
    if (tool.status === "error") {
      const raw = (tool.outputTail ?? tool.outputPreview)?.trim();
      if (raw) return raw;
    }
    return undefined;
  }, [subagentPayload?.error, tool.status, tool.outputTail, tool.outputPreview]);

  const dispatchStatusNote = useMemo(() => {
    if (!isMetisAgents || !subagentPayload) return null;
    if (outcomeExcerpt || effectiveDelegationError) return null;
    const childStat = subagentPayload.childStatus?.toLowerCase();
    if (childStat === "running") {
      if (subagentPayload.elapsedMs !== undefined && subagentPayload.elapsedMs > 0) {
        return `软等待 ${formatToolDuration(subagentPayload.elapsedMs)} 后仍在后台运行`;
      }
      const modeLabel = formatSubagentModeLabel(subagentPayload.mode);
      const notifyHint =
        subagentPayload.notifyOnComplete === false ? "" : "，完成后将自动回传";
      return modeLabel
        ? `已派发后台执行（${modeLabel}）${notifyHint}`
        : `已派发后台执行${notifyHint}`;
    }
    if (childStat === "cancelled" || childStat === "canceled") {
      return "子代理已取消";
    }
    return null;
  }, [isMetisAgents, subagentPayload, outcomeExcerpt, effectiveDelegationError]);

  const replyRangeNote = useMemo(() => {
    if (!subagentPayload) return null;
    if (
      subagentPayload.totalReplyBytes === undefined &&
      !subagentPayload.hasMore &&
      !subagentPayload.truncated
    ) {
      return null;
    }
    const showRange = Boolean(
      subagentPayload.hasMore ||
        subagentPayload.truncated ||
        (subagentPayload.offset !== undefined && subagentPayload.offset > 0),
    );
    if (!showRange) return null;
    const rangeStr = formatSubagentByteRange(
      subagentPayload.offset,
      subagentPayload.nextOffset,
      subagentPayload.totalReplyBytes,
    );
    const parts = [
      rangeStr ? `回复区间 ${rangeStr}` : null,
      subagentPayload.hasMore ? "还有后续" : null,
      subagentPayload.truncated ? "已截断" : null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(" · ") : null;
  }, [subagentPayload]);

  const hasStructuredSubagentDetail = Boolean(
    isMetisAgents ||
      effectiveDelegationError ||
      dispatchStatusNote ||
      subagentPayload?.artifacts?.length ||
      subagentPayload?.copiedToPath ||
      subagentPayload?.warnings?.length,
  );

  const hasDetail = Boolean(
    peekSteps.length > 0 ||
      pres.fullPrompt ||
      outcomeExcerpt ||
      hasStructuredSubagentDetail ||
      tool.inputPreview ||
      tool.outputPreview ||
      pres.targetSessionId,
  );

  const waitingChildHydration = Boolean(
    isExpanded &&
      pres.targetSessionId &&
      (!childMessages || childMessages.length === 0) &&
      peekSteps.length === 0 &&
      !pres.fullPrompt &&
      !outcomeExcerpt &&
      !dispatchStatusNote &&
      !subagentPayload?.error &&
      !tool.inputPreview &&
      !tool.outputPreview,
  );

  const promptSectionLabel =
    subagentPayload?.operation === "send" ? "追问消息" : "委派任务";

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-subagent-block"
      headerClassName="tool-subagent-head"
      bodyClassName="tool-spine-indent tool-subagent-peek"
      testId="tool-card-subagent"
      bodyTestId="tool-subagent-peek"
      dataToolKind="subagent"
      dataStatus={pres.effectiveStatus}
      dataSubagentTone={canonical.tone}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <>
          <button
            type="button"
            className="tool-subagent-trigger"
            data-stream-nav-item="true"
            data-stream-disclosure={hasDetail ? "true" : undefined}
            aria-expanded={hasDetail ? open : undefined}
            disabled={!hasDetail}
            title={stuck ? "点击回到顶部" : undefined}
            onClick={onHeaderClick}
          >
            <span className="tool-subagent-topline">
              {inlineChevron}
              <KindStrokeIcon
                kind="subagent"
                size={12}
                status={pres.effectiveStatus}
              />
              <SubagentMicroDot tone={canonical.tone} />
              <span className="tool-subagent-title">{pres.title}</span>
              {subagentPayload?.operation === "send" && (
                <span className="tool-subagent-op-cue">续聊</span>
              )}
              <span
                className={`tool-subagent-status-text is-${canonical.tone}`}
                data-testid="tool-subagent-status"
              >
                {canonical.label}
              </span>
              {pres.goal && (
                <span className="tool-subagent-goal">{pres.goal}</span>
              )}
            </span>
            <span className="tool-subagent-subtitle tnum">
              {progressSubtitle}
            </span>
          </button>

          <span className="tool-subagent-right">
            {compactMetrics && (
              <span
                className="tool-duration mono tnum"
                data-testid="tool-subagent-metrics"
              >
                {compactMetrics}
              </span>
            )}
            {pres.targetSessionId && onOpenSubagentSession && (
              <button
                type="button"
                className="tool-subagent-link-btn"
                data-testid="tool-subagent-drilldown"
                title={`进入子会话「${pres.title}」`}
                aria-label={`进入子会话「${pres.title}」`}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenSubagentSession(pres.targetSessionId!);
                }}
              >
                <span>进入</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            )}
          </span>
        </>
      )}
    >
      <SubagentDelegationMetaRow
        payload={subagentPayload}
        onOpenFile={onOpenFile}
      />

      {pres.fullPrompt && (
        <div className="tool-subagent-prompt">
          <span className="tool-io-label">{promptSectionLabel}</span>
          <div className="tool-subagent-prompt-text">
            {pres.fullPrompt.length > 320
              ? `${pres.fullPrompt.slice(0, 319)}…`
              : pres.fullPrompt}
          </div>
        </div>
      )}

      {peekSteps.length > 0 && (
        <div className="tool-subagent-steps">
          {peekSteps.map((step) => (
            <SubagentStepItem
              key={step.id}
              step={step}
              nestedTool={nestedById.get(step.id)}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      )}

      {effectiveDelegationError && (
        <div className="tool-subagent-error" data-testid="tool-subagent-error">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{effectiveDelegationError}</span>
        </div>
      )}

      {outcomeExcerpt && (
        <div className="tool-subagent-outcome">
          <SubagentReplyViewer
            label="结果摘要"
            text={outcomeExcerpt}
            onOpenFile={onOpenFile}
          />
          {replyRangeNote && (
            <div className="tool-inline-hint mono tnum">{replyRangeNote}</div>
          )}
        </div>
      )}

      {dispatchStatusNote && (
        <div className="tool-subagent-note" data-testid="tool-subagent-note">
          {dispatchStatusNote}
        </div>
      )}

      <SubagentArtifactsSection
        artifacts={subagentPayload?.artifacts}
        copiedToPath={subagentPayload?.copiedToPath}
        onOpenFile={onOpenFile}
      />

      <SubagentWarningsSection warnings={subagentPayload?.warnings} />

      {waitingChildHydration && (
        <div className="tool-subagent-loading">正在加载子代理过程…</div>
      )}

      {!waitingChildHydration &&
        !hasStructuredSubagentDetail &&
        peekSteps.length === 0 &&
        !pres.fullPrompt &&
        !outcomeExcerpt && (
          <StructuredFallbackIo tool={tool} onOpenFile={onOpenFile} />
        )}

      {pres.targetSessionId &&
        onOpenSubagentSession &&
        peekSteps.length > 0 && (
          <div className="tool-subagent-footer">
            <button
              type="button"
              className="tool-subagent-footer-link"
              onClick={() => onOpenSubagentSession(pres.targetSessionId!)}
            >
              <span>查看完整子会话</span>
              <ArrowUpRight size={11} aria-hidden="true" />
            </button>
          </div>
        )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 6b. Subagent Management Semantic View (agent_status / agent_cancel)
 * ------------------------------------------------------------------------- */
export function SubagentManagementCard({
  tool,
  isExpanded,
  onToggle,
  sessions,
  onOpenSubagentSession,
  onOpenFile,
}: {
  tool: ToolCallItem;
  isExpanded: boolean;
  onToggle: () => void;
  sessions?: readonly SessionItem[];
  onOpenSubagentSession?: (childSessionId: string) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const payload = useMemo(() => resolveSubagentViewPayload(tool), [tool]);
  const { server, toolName } = parseMcpDisplay(tool);
  const effectiveServer =
    server ?? (isMetisAgentsMcpServer(tool.mcpServer) ? "metis-agents" : undefined);
  const operation =
    payload?.operation === "cancel" ||
    /(?:^|[:/._-])agent_cancel$/i.test(tool.mcpTool ?? tool.name)
      ? "cancel"
      : "status";
  const badgeToolName =
    effectiveServer === "metis-agents"
      ? operation === "cancel"
        ? "agent_cancel"
        : "agent_status"
      : (tool.mcpTool ?? toolName);

  const sessionById = useMemo(() => {
    const map = new Map<string, SessionItem>();
    for (const s of sessions ?? []) {
      map.set(s.id, s);
    }
    return map;
  }, [sessions]);

  const isListMode =
    operation === "status" &&
    (payload?.children !== undefined || !payload?.childSessionId);

  const singleChildId = payload?.childSessionId;
  const singleSession = singleChildId ? sessionById.get(singleChildId) : undefined;
  const singleRole =
    payload?.role ||
    singleSession?.subagentName?.trim() ||
    undefined;
  const singleTitle =
    payload?.title ||
    singleSession?.subagentLabel?.trim() ||
    singleSession?.title?.trim() ||
    undefined;
  const singleTargetLabel = (() => {
    if (singleRole && singleTitle && singleRole.toLowerCase() !== singleTitle.toLowerCase()) {
      return `${singleRole} · ${singleTitle}`;
    }
    if (singleTitle) return singleTitle;
    if (singleRole) return singleRole;
    if (singleChildId) return shortSubagentSessionId(singleChildId);
    return undefined;
  })();

  const actionVerb = (() => {
    if (operation === "cancel") return "取消子代理";
    if (isListMode) {
      return tool.status === "running" && payload?.waitMs
        ? "等待子代理完成"
        : "查询子代理";
    }
    return tool.status === "running" && payload?.waitMs
      ? "等待子代理"
      : "查看子代理";
  })();

  const singleStatusInfo =
    payload?.childStatus || payload?.childState
      ? resolveSubagentChildStatusDisplay(payload.childStatus, payload.childState)
      : null;

  const effectiveError = useMemo(() => {
    if (payload?.error?.trim()) return payload.error.trim();
    if (tool.status === "error") {
      const raw = (tool.outputTail ?? tool.outputPreview)?.trim();
      if (raw) return raw;
    }
    return undefined;
  }, [payload?.error, tool.status, tool.outputTail, tool.outputPreview]);

  const listSummary = useMemo(() => {
    if (!isListMode) return undefined;
    const list = payload?.children;
    if (!list) {
      if (tool.status === "running") {
        return payload?.waitMs
          ? `等待更新（最长 ${formatToolDuration(payload.waitMs)}）`
          : "查询中…";
      }
      if (effectiveError) return effectiveError;
      return tool.brief && !isRedundantToolDisplaySubtitle(tool.brief, tool)
        ? tool.brief.trim()
        : undefined;
    }
    const total = payload.totalChildren ?? list.length;
    if (total === 0) {
      return payload.includeCompleted === false ? "暂无运行中子代理" : "暂无子代理";
    }
    let runningCount = 0;
    let waitingCount = 0;
    let errorCount = 0;
    let stoppedCount = 0;
    let doneCount = 0;
    for (const child of list) {
      const info = resolveSubagentChildStatusDisplay(child.status, child.state);
      if (info.tone === "running") runningCount += 1;
      else if (info.tone === "waiting") waitingCount += 1;
      else if (info.tone === "error") errorCount += 1;
      else if (info.tone === "stopped") stoppedCount += 1;
      else doneCount += 1;
    }
    const breakdown: string[] = [];
    if (waitingCount > 0) breakdown.push(`${waitingCount} 待处理`);
    if (runningCount > 0) breakdown.push(`${runningCount} 运行中`);
    if (errorCount > 0) breakdown.push(`${errorCount} 异常`);
    if (stoppedCount > 0) breakdown.push(`${stoppedCount} 已停止`);
    if (
      doneCount > 0 &&
      runningCount === 0 &&
      waitingCount === 0 &&
      errorCount === 0 &&
      stoppedCount === 0 &&
      list.length === total
    ) {
      breakdown.push("全部已完成");
    } else if (doneCount > 0) {
      breakdown.push(`${doneCount} 已完成`);
    }
    return breakdown.length > 0
      ? `共 ${total} 个 · ${breakdown.join(" · ")}`
      : `共 ${total} 个`;
  }, [isListMode, payload, tool.status, tool.brief, effectiveError]);

  const headerSubject = useMemo(() => {
    if (isListMode) return listSummary;
    const parts: string[] = [];
    if (singleTargetLabel) parts.push(singleTargetLabel);
    if (operation === "cancel") {
      if (tool.status === "error" || effectiveError) {
        parts.push("取消失败");
      } else if (tool.status === "running") {
        parts.push("正在取消…");
      } else {
        parts.push("已取消");
      }
    } else if (tool.status === "error" || effectiveError) {
      parts.push("查询失败");
    } else if (singleStatusInfo) {
      parts.push(singleStatusInfo.label);
    } else if (tool.status === "running") {
      parts.push(
        payload?.waitMs
          ? `等待 ${formatToolDuration(payload.waitMs)}`
          : "查询中…",
      );
    }
    return (
      parts.join(" · ") ||
      (tool.brief && !isRedundantToolDisplaySubtitle(tool.brief, tool)
        ? tool.brief.trim()
        : undefined)
    );
  }, [
    isListMode,
    listSummary,
    singleTargetLabel,
    operation,
    tool.status,
    tool.brief,
    effectiveError,
    payload?.waitMs,
    singleStatusInfo,
  ]);

  const singleRangeCompact = useMemo(() => {
    if (isListMode || operation !== "status" || !payload) return null;
    return formatSubagentByteRange(
      payload.offset,
      payload.nextOffset,
      payload.totalReplyBytes,
    );
  }, [isListMode, operation, payload]);

  const queryMetaItems = useMemo(() => {
    if (!payload) return [];
    const items: string[] = [];
    if (isListMode && payload.includeCompleted === true) {
      items.push("包含已完成");
    }
    if (payload.waitMs !== undefined && payload.waitMs > 0) {
      items.push(`最长等待 ${formatToolDuration(payload.waitMs)}`);
    }
    if (!isListMode && payload.limitBytes !== undefined) {
      items.push(`单次上限 ${formatSubagentByteSize(payload.limitBytes)}`);
    }
    return items;
  }, [payload, isListMode]);

  const hasDetail = Boolean(
    payload?.children !== undefined ||
      payload?.reply ||
      effectiveError ||
      payload?.artifacts?.length ||
      payload?.copiedToPath ||
      payload?.warnings?.length ||
      singleChildId ||
      queryMetaItems.length > 0 ||
      tool.status === "running" ||
      tool.status === "error",
  );

  const renderRosterRow = (child: MetisToolSubagentChildSummary) => {
    const info = resolveSubagentChildStatusDisplay(child.status, child.state);
    const matched = sessionById.get(child.childSessionId);
    const rowRole = child.role || matched?.subagentName?.trim();
    const rowTitle =
      child.title ||
      matched?.subagentLabel?.trim() ||
      matched?.title?.trim() ||
      shortSubagentSessionId(child.childSessionId);
    const modeLabel = formatSubagentModeLabel(child.mode);
    const metaParts = [
      modeLabel,
      child.engine || null,
      child.elapsedMs !== undefined && child.elapsedMs > 0
        ? formatToolDuration(child.elapsedMs)
        : null,
    ].filter(Boolean);

    return (
      <div
        key={child.childSessionId}
        className="tool-subagent-roster-row"
        data-testid="tool-subagent-roster-row"
        data-child-id={child.childSessionId}
      >
        <span className="tool-subagent-roster-main">
          <SubagentMicroDot tone={info.tone} />
          {rowRole && (
            <span className="tool-subagent-roster-role mono">{rowRole}</span>
          )}
          <span className="tool-subagent-roster-title" title={rowTitle}>
            {rowTitle}
          </span>
          <span className={`tool-subagent-status-text is-${info.tone}`}>
            {info.label}
          </span>
          {child.unconsumed && (
            <span className="tool-subagent-unconsumed">未读</span>
          )}
        </span>
        <span className="tool-subagent-roster-right">
          {metaParts.length > 0 && (
            <span className="tool-subagent-roster-meta mono tnum">
              {metaParts.join(" · ")}
            </span>
          )}
          {onOpenSubagentSession && (
            <button
              type="button"
              className="tool-subagent-link-btn"
              data-testid="tool-subagent-roster-open"
              title={`进入子会话「${rowTitle}」`}
              aria-label={`进入子会话「${rowTitle}」`}
              onClick={() => onOpenSubagentSession(child.childSessionId)}
            >
              <span>进入</span>
              <ArrowUpRight size={11} aria-hidden="true" />
            </button>
          )}
        </span>
      </div>
    );
  };

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-subagent-mgmt"
      headerClassName="tool-spine-head"
      bodyClassName="tool-spine-indent tool-subagent-mgmt-body"
      testId="tool-card-subagent-mgmt"
      bodyTestId="tool-subagent-mgmt-body"
      dataToolKind="subagent"
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <>
          <button
            type="button"
            className="tool-spine-row-btn"
            data-stream-nav-item="true"
            data-stream-disclosure={hasDetail ? "true" : undefined}
            aria-expanded={hasDetail ? open : undefined}
            disabled={!hasDetail}
            title={stuck ? "点击回到顶部" : undefined}
            onClick={onHeaderClick}
          >
            <span className="tool-spine-row-main">
              {inlineChevron}
              <ToolStatusDot status={tool.status} />
              <KindStrokeIcon kind="subagent" size={12} status={tool.status} />
              <span className="tool-verb">{actionVerb}</span>
              {headerSubject && (
                <span className="tool-subagent-mgmt-subject">
                  {headerSubject}
                </span>
              )}
              {effectiveServer && (
                <McpOriginBadge
                  server={effectiveServer}
                  toolName={badgeToolName}
                />
              )}
            </span>
            <span className="tool-spine-row-meta mono tnum">
              {singleRangeCompact && (
                <span className="tool-subagent-range-inline">
                  {singleRangeCompact}
                </span>
              )}
              {tool.status === "error" && (
                <span className="tool-exit-inline">ERR</span>
              )}
              {tool.status !== "running" && tool.durationMs > 0 && (
                <span className="tool-duration">
                  {formatToolDuration(tool.durationMs)}
                </span>
              )}
            </span>
          </button>
          {!isListMode &&
            singleChildId &&
            onOpenSubagentSession &&
            (tool.status !== "error" || sessionById.has(singleChildId)) && (
            <button
              type="button"
              className="tool-subagent-link-btn"
              data-testid="tool-subagent-mgmt-open"
              title={`进入子会话「${singleTargetLabel || singleChildId}」`}
              aria-label={`进入子会话「${singleTargetLabel || singleChildId}」`}
              onClick={(e) => {
                e.stopPropagation();
                onOpenSubagentSession(singleChildId);
              }}
            >
              <span>进入</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          )}
        </>
      )}
    >
      {queryMetaItems.length > 0 && (
        <div className="tool-subagent-meta-row" data-testid="tool-subagent-query-meta">
          {queryMetaItems.map((item, idx) => (
            <span key={`${item}-${idx}`} className="tool-subagent-meta-pair">
              {idx > 0 && (
                <span className="tool-subagent-meta-sep" aria-hidden="true">
                  ·
                </span>
              )}
              <span className="tool-subagent-meta-item mono tnum">{item}</span>
            </span>
          ))}
        </div>
      )}

      {effectiveError && (
        <div className="tool-subagent-error" data-testid="tool-subagent-error">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{effectiveError}</span>
        </div>
      )}

      {isListMode && payload?.children !== undefined && (
        <>
          {payload.children.length === 0 ? (
            <div className="tool-subagent-note" data-testid="tool-subagent-roster-empty">
              {payload.includeCompleted === false
                ? "当前没有运行中的子代理"
                : "当前没有子代理记录"}
            </div>
          ) : (
            <div className="tool-subagent-roster" data-testid="tool-subagent-roster">
              {payload.children.map(renderRosterRow)}
            </div>
          )}
          {(payload.truncated ||
            (payload.totalChildren !== undefined &&
              payload.totalChildren > payload.children.length)) && (
            <div className="tool-inline-hint mono tnum">
              已显示 {payload.children.length} /{" "}
              {payload.totalChildren ?? payload.children.length} 个子代理（列表已截断）
            </div>
          )}
        </>
      )}

      {isListMode && payload?.children === undefined && !effectiveError && (
        <div className="tool-subagent-note">
          {tool.status === "running"
            ? payload?.waitMs
              ? "正在等待子代理状态更新…"
              : "正在查询子代理列表…"
            : tool.status === "error"
              ? "子代理查询失败"
              : "未返回子代理列表"}
        </div>
      )}

      {!isListMode && operation === "status" && (
        <>
          {singleChildId && (() => {
            const singleMetaNodes: ReactNode[] = [];
            if (singleStatusInfo) {
              singleMetaNodes.push(
                <Fragment key="status">
                  <SubagentMicroDot tone={singleStatusInfo.tone} />
                  <span
                    className={`tool-subagent-status-text is-${singleStatusInfo.tone}`}
                  >
                    {singleStatusInfo.label}
                  </span>
                </Fragment>,
              );
            }
            if (singleRole) {
              singleMetaNodes.push(
                <span key="role" className="tool-subagent-meta-item mono">
                  角色 {singleRole}
                </span>,
              );
            }
            const modeText = formatSubagentModeLabel(payload?.mode);
            if (modeText) {
              singleMetaNodes.push(
                <span key="mode" className="tool-subagent-meta-item">
                  {modeText}
                </span>,
              );
            }
            if (payload?.engine) {
              singleMetaNodes.push(
                <span key="engine" className="tool-subagent-meta-item mono">
                  {payload.engine}
                </span>,
              );
            }
            if (payload?.elapsedMs !== undefined && payload.elapsedMs > 0) {
              singleMetaNodes.push(
                <span key="elapsed" className="tool-subagent-meta-item mono tnum">
                  耗时 {formatToolDuration(payload.elapsedMs)}
                </span>,
              );
            }
            if (singleRangeCompact) {
              singleMetaNodes.push(
                <span key="range" className="tool-subagent-meta-item mono tnum">
                  回复 {singleRangeCompact}
                  {payload?.hasMore ? "（还有后续）" : ""}
                </span>,
              );
            }
            if (singleMetaNodes.length === 0) return null;
            return (
              <div
                className="tool-subagent-meta-row"
                data-testid="tool-subagent-single-meta"
              >
                {singleMetaNodes.map((node, idx) => (
                  <span key={idx} className="tool-subagent-meta-pair">
                    {idx > 0 && (
                      <span className="tool-subagent-meta-sep" aria-hidden="true">
                        ·
                      </span>
                    )}
                    {node}
                  </span>
                ))}
              </div>
            );
          })()}

          {payload?.reply ? (
            <SubagentReplyViewer
              label="子代理回复"
              text={payload.reply}
              onOpenFile={onOpenFile}
            />
          ) : !effectiveError ? (
            <div className="tool-subagent-note">
              {tool.status === "running"
                ? payload?.waitMs
                  ? "正在等待子代理返回…"
                  : "正在读取子代理状态…"
                : tool.status === "error"
                  ? "读取子代理状态失败"
                  : singleStatusInfo?.tone === "running"
                    ? "子代理仍在后台执行中"
                    : "暂无文本回复"}
            </div>
          ) : null}

          <SubagentArtifactsSection
            artifacts={payload?.artifacts}
            copiedToPath={payload?.copiedToPath}
            onOpenFile={onOpenFile}
          />

          <SubagentWarningsSection warnings={payload?.warnings} />

          {payload?.truncated && !payload.hasMore && (
            <div className="tool-inline-hint">回复内容已截断</div>
          )}
        </>
      )}

      {operation === "cancel" && !effectiveError && (
        <div className="tool-subagent-note" data-testid="tool-subagent-cancel-note">
          {tool.status === "running"
            ? `正在向子代理 ${singleTargetLabel || ""} 发送取消指令…`
            : tool.status === "error"
              ? `取消子代理${singleTargetLabel ? `「${singleTargetLabel}」` : ""}失败`
              : `已取消子代理${singleTargetLabel ? `「${singleTargetLabel}」` : ""}`}
        </div>
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 7. Todo / Plan Semantic View
 * ------------------------------------------------------------------------- */
export function TodoToolCard({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
}: Omit<ToolCardCommonProps, "resolvedKind">) {
  const payload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, "todo");
    return p?.kind === "todo" ? p : undefined;
  }, [tool]);

  const items = payload?.items ?? [];
  const completedCount = items.filter((it) => it.status === "completed").length;
  const totalCount = items.length;
  const progressLabel =
    totalCount > 0
      ? `${completedCount}/${totalCount} 已完成`
      : tool.summary?.trim() || "空清单";
  const hasDetail = Boolean(
    totalCount > 0 || tool.inputPreview || tool.outputPreview,
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-todo"
      bodyClassName="tool-spine-indent"
      testId="tool-card-todo"
      dataToolKind="todo"
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind="todo" size={12} status={tool.status} />
            <span className="tool-verb">更新计划</span>
            <span className="tool-inline-metric mono tnum">{progressLabel}</span>
            <McpOriginBadge server={tool.mcpServer} toolName={tool.mcpTool} />
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {tool.status === "error" && (
              <span className="tool-exit-inline">
                {tool.exitCode !== undefined ? `exit ${tool.exitCode}` : "ERR"}
              </span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {items.length > 0 ? (
        <ul className="tool-todo-list" data-testid="tool-todo-list">
          {items.map((item, idx) => {
            const glyph =
              item.status === "completed"
                ? "✓"
                : item.status === "in_progress"
                  ? "◉"
                  : item.status === "cancelled"
                    ? "×"
                    : "○";
            return (
              <li
                key={item.id ?? idx}
                className={`tool-todo-item is-${item.status}`}
              >
                <span
                  className={`tool-todo-glyph is-${item.status}`}
                  aria-hidden="true"
                >
                  {glyph}
                </span>
                <span className="tool-todo-text">{item.content}</span>
              </li>
            );
          })}
        </ul>
      ) : (
        <StructuredFallbackIo tool={tool} onOpenFile={onOpenFile} />
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 8. AskUser Semantic View
 * ------------------------------------------------------------------------- */
function extractFallbackOptionDescriptions(
  inputPreview: string | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  const rec = tryParseJsonRecord(inputPreview);
  if (!rec) return map;
  const ingestOpts = (rawOpts: unknown): void => {
    if (!Array.isArray(rawOpts)) return;
    for (const opt of rawOpts) {
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) continue;
      const o = opt as Record<string, unknown>;
      const label =
        typeof o.label === "string" && o.label.trim()
          ? o.label.trim()
          : typeof o.name === "string" && o.name.trim()
            ? o.name.trim()
            : undefined;
      const desc =
        typeof o.description === "string" && o.description.trim()
          ? o.description.trim()
          : typeof o.detail === "string" && o.detail.trim()
            ? o.detail.trim()
            : undefined;
      if (label && desc && !map.has(label)) {
        map.set(label, desc);
      }
    }
  };
  if (Array.isArray(rec.questions)) {
    for (const q of rec.questions) {
      if (q && typeof q === "object" && !Array.isArray(q)) {
        const qRec = q as Record<string, unknown>;
        ingestOpts(qRec.options ?? qRec.choices);
      }
    }
  } else {
    ingestOpts(rec.options ?? rec.choices);
  }
  return map;
}

function matchSelectedAskUserOptions(
  options: readonly string[],
  answer: string | undefined,
): { readonly selectedSet: Set<string>; readonly customAnswer?: string } {
  const selectedSet = new Set<string>();
  const trimmed = answer?.trim();
  if (!trimmed) return { selectedSet };
  if (options.includes(trimmed)) {
    selectedSet.add(trimmed);
    return { selectedSet };
  }
  const majorSegments = trimmed
    .split(" · ")
    .map((s) => s.trim())
    .filter(Boolean);
  const unmatchedSegments: string[] = [];
  for (const seg of majorSegments) {
    if (options.includes(seg)) {
      selectedSet.add(seg);
      continue;
    }
    const commaParts = seg
      .split(/,\s*/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (commaParts.length > 1 && commaParts.every((p) => options.includes(p))) {
      for (const p of commaParts) selectedSet.add(p);
      continue;
    }
    unmatchedSegments.push(seg);
  }
  const customAnswer =
    unmatchedSegments.length > 0 ? unmatchedSegments.join(" · ") : undefined;
  return { selectedSet, ...(customAnswer ? { customAnswer } : {}) };
}

export function AskUserToolCard({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
}: Omit<ToolCardCommonProps, "resolvedKind">) {
  const payload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, "ask_user");
    return p?.kind === "ask_user" ? p : undefined;
  }, [tool]);

  const fallbackDescriptions = useMemo(
    () => extractFallbackOptionDescriptions(tool.inputPreview),
    [tool.inputPreview],
  );

  const questions = payload?.questions ?? [];
  const firstQuestion = questions[0]?.question ?? tool.summary?.trim() ?? "";
  const answered =
    questions.some(
      (q) =>
        Boolean(q.answer?.trim()) ||
        Boolean(q.selected && q.selected.length > 0) ||
        Boolean(q.custom?.trim()),
    ) || tool.status === "done";
  const statusLabel = answered ? "已回复" : "待回复";
  const hasDetail = Boolean(
    questions.length > 0 || tool.inputPreview || tool.outputPreview,
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-ask-user"
      bodyClassName="tool-spine-indent"
      testId="tool-card-ask-user"
      dataToolKind="ask_user"
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind="ask_user" size={12} status={tool.status} />
            <span className="tool-verb">询问用户</span>
            {firstQuestion && (
              <span className="tool-row-summary">{firstQuestion}</span>
            )}
            <McpOriginBadge server={tool.mcpServer} toolName={tool.mcpTool} />
          </span>
          <span className="tool-spine-row-meta mono tnum">
            <span className={`tool-qa-status ${answered ? "is-answered" : "is-pending"}`}>
              {statusLabel}
            </span>
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {questions.length > 0 ? (
        <div className="tool-qa-list" data-testid="tool-ask-user-qa">
          {questions.map((q, idx) => {
            const opts = q.options ?? [];
            const descLookup = (opt: string): string | undefined =>
              q.optionDescriptions?.[opt] ?? fallbackDescriptions.get(opt);
            const hasOptionDescriptions = opts.some((opt) =>
              Boolean(descLookup(opt)),
            );

            // Prefer structured { selected, custom, answerKind } from viewPayload;
            // fall back to semantic text parser, then legacy " · " splitter.
            const hasStructuredFields =
              (q.selected !== undefined && q.selected.length > 0) ||
              Boolean(q.custom?.trim()) ||
              q.answerKind !== undefined;

            let selectedList: readonly string[] = [];
            let customAnswer: string | undefined;
            let resolvedKind = q.answerKind;

            if (hasStructuredFields) {
              selectedList = q.selected ?? [];
              customAnswer = q.custom?.trim() || undefined;
              if (!resolvedKind) {
                resolvedKind =
                  selectedList.length > 0 && customAnswer
                    ? "preset_with_supplement"
                    : selectedList.length > 0
                      ? "preset_only"
                      : customAnswer
                        ? "custom_only"
                        : undefined;
              }
            } else if (q.answer?.trim()) {
              const semantic = parseSemanticQuestionAnswerText(q.answer);
              if (semantic && semantic.kind !== "empty") {
                selectedList = semantic.selected;
                customAnswer = semantic.custom;
                resolvedKind = semantic.kind;
              } else {
                const legacy = matchSelectedAskUserOptions(opts, q.answer);
                selectedList = Array.from(legacy.selectedSet);
                customAnswer = legacy.customAnswer;
                resolvedKind =
                  selectedList.length > 0 && customAnswer
                    ? "preset_with_supplement"
                    : selectedList.length > 0
                      ? "preset_only"
                      : customAnswer
                        ? "custom_only"
                        : undefined;
              }
            }

            const selectedSet = new Set(selectedList);
            const hasAnyAnswer =
              selectedList.length > 0 ||
              Boolean(customAnswer) ||
              Boolean(q.answer?.trim());
            const showRichOptions =
              opts.length > 0 && (hasAnyAnswer || hasOptionDescriptions);
            const customTagLabel =
              resolvedKind === "preset_with_supplement" ||
              (selectedList.length > 0 && Boolean(customAnswer))
                ? "补充说明"
                : "自定义回答";

            return (
              <div
                key={idx}
                className="tool-qa-item"
                data-answer-kind={resolvedKind}
              >
                <div className="tool-qa-question">
                  <span className="tool-qa-tag">问题</span>
                  <span className="tool-qa-text">{q.question}</span>
                </div>
                {opts.length > 0 && !showRichOptions && (
                  <div className="tool-qa-options" data-testid="tool-ask-user-options">
                    选项：{opts.join(" · ")}
                  </div>
                )}
                {showRichOptions && (
                  <div
                    className="tool-qa-option-list"
                    data-testid="tool-ask-user-options"
                  >
                    {opts.map((opt) => {
                      const isSelected = selectedSet.has(opt);
                      const desc = descLookup(opt);
                      return (
                        <div
                          key={opt}
                          className={`tool-qa-option-row${isSelected ? " is-selected" : ""}`}
                          data-selected={isSelected ? "true" : "false"}
                        >
                          <span className="tool-qa-option-mark" aria-hidden="true">
                            {isSelected ? <Check size={11} /> : "○"}
                          </span>
                          <span className="tool-qa-option-copy">
                            <span className="tool-qa-option-label">{opt}</span>
                            {desc && (
                              <span className="tool-qa-option-desc">{desc}</span>
                            )}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
                {hasAnyAnswer ? (
                  <div className="tool-qa-receipt">
                    {selectedList.length > 0 && (
                      <div
                        className="tool-qa-answer is-selected-row"
                        data-testid="tool-ask-user-selected-chips"
                      >
                        <span className="tool-qa-tag is-answer">已选</span>
                        <div className="tool-qa-chip-list">
                          {selectedList.map((sel) => (
                            <span key={sel} className="tool-qa-selected-chip">
                              <Check size={10} aria-hidden="true" />
                              <span>{sel}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {customAnswer && (
                      <div
                        className="tool-qa-answer is-custom-row"
                        data-testid="tool-ask-user-custom"
                      >
                        <span className="tool-qa-tag is-answer">
                          {customTagLabel}
                        </span>
                        <span className="tool-qa-answer-text">
                          {customAnswer}
                        </span>
                      </div>
                    )}
                    {selectedList.length === 0 && !customAnswer && q.answer && (
                      <div className="tool-qa-answer">
                        <span className="tool-qa-tag is-answer">回复</span>
                        <span className="tool-qa-answer-text">{q.answer}</span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="tool-qa-pending">等待用户回复…</div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <StructuredFallbackIo tool={tool} onOpenFile={onOpenFile} />
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 10. Skill Semantic View (skill_load metadata & skill_run script execution)
 *     NEVER dumps raw 500-line SKILL.md into the chat stream.
 * ------------------------------------------------------------------------- */
function formatSkillScopeText(
  scope: "workspace" | "user" | "builtin" | undefined,
): string | undefined {
  if (scope === "workspace") return "工作区";
  if (scope === "user") return "全局";
  if (scope === "builtin") return "内置";
  return undefined;
}

function formatSkillTrustText(status: string | undefined): string | undefined {
  if (status === "trusted") return "已信任";
  if (status === "builtin") return "内置";
  if (status === "read_only") return "仅只读";
  if (status === "drifted") return "已变更";
  if (status === "untrusted") return "待信任";
  return undefined;
}

export function SkillToolCard({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
}: Omit<ToolCardCommonProps, "resolvedKind">) {
  const payload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, "skill");
    return p?.kind === "skill" ? p : undefined;
  }, [tool]);

  const isRun =
    payload?.action === "run" ||
    (tool.mcpTool ?? tool.name).trim().toLowerCase().endsWith("skill_run");
  const skillName = payload?.name || tool.summary?.trim() || tool.name;
  const skillPath = payload?.path || tool.locations?.[0]?.path;
  const skillDesc = payload?.description;
  const scopeLabel = formatSkillScopeText(payload?.scope);
  const trustLabel = formatSkillTrustText(payload?.trustStatus);
  const scriptPath = payload?.script;
  const scriptArgs = payload?.args;
  const runOutput =
    [payload?.stdout, payload?.stderr].filter(Boolean).join("\n") || undefined;
  const effectiveExitCode = payload?.exitCode ?? tool.exitCode;
  const resourcePath = payload?.resourcePath;
  const resources = payload?.resources;
  const inlineCommandsExecuted = payload?.inlineCommandsExecuted;

  const verb = isRun
    ? "运行技能脚本"
    : resourcePath
      ? "读取技能参考"
      : "加载技能";
  const hasDetail = Boolean(
    skillName ||
      skillPath ||
      skillDesc ||
      scriptPath ||
      runOutput ||
      resourcePath ||
      (resources && resources.length > 0),
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-skill"
      bodyClassName="tool-spine-indent"
      testId="tool-card-skill"
      dataToolKind="skill"
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon
              kind={isRun ? "execute" : "skill"}
              size={12}
              status={tool.status}
            />
            <span className="tool-verb">{verb}</span>
            <span className="tool-skill-name mono">{skillName}</span>
            {isRun && scriptPath && (
              <span className="tool-brief mono is-truncate">{scriptPath}</span>
            )}
            {!isRun && resourcePath && (
              <span className="tool-brief mono is-truncate">{resourcePath}</span>
            )}
            {!isRun && scopeLabel && (
              <span className="tool-brief">· {scopeLabel}</span>
            )}
            {isRun && trustLabel && (
              <span className="tool-brief">· {trustLabel}</span>
            )}
            <McpOriginBadge server={tool.mcpServer} toolName={tool.mcpTool} />
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {(tool.status === "error" ||
              (effectiveExitCode !== undefined && effectiveExitCode !== 0)) && (
              <span className="tool-exit-inline">
                {effectiveExitCode !== undefined
                  ? `exit ${effectiveExitCode}`
                  : "ERR"}
              </span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {isRun ? (
        <div
          className="tool-terminal-surface"
          data-testid="tool-skill-run-surface"
        >
          <div className="tool-skill-meta" data-testid="tool-skill-meta">
            <div className="tool-skill-row">
              <span className="tool-skill-key">脚本</span>
              <span className="tool-skill-val mono">
                {skillName}/{scriptPath ?? "scripts/"}
              </span>
            </div>
            {scriptArgs && scriptArgs.length > 0 && (
              <div className="tool-skill-row">
                <span className="tool-skill-key">参数</span>
                <span className="tool-skill-val mono">
                  {scriptArgs.join(" ")}
                </span>
              </div>
            )}
            {trustLabel && (
              <div className="tool-skill-row">
                <span className="tool-skill-key">信任状态</span>
                <span className="tool-skill-val">{trustLabel}</span>
              </div>
            )}
          </div>
          {runOutput && (
            <pre className="tool-terminal-pre mono">{runOutput}</pre>
          )}
          {payload?.truncated && (
            <div className="tool-truncation-note">输出已按体积上限截断</div>
          )}
        </div>
      ) : (
        <div className="tool-skill-meta" data-testid="tool-skill-meta">
          <div className="tool-skill-row">
            <span className="tool-skill-key">技能名</span>
            <span className="tool-skill-val mono">
              {skillName}
              {scopeLabel ? `（${scopeLabel}）` : ""}
            </span>
          </div>
          {resourcePath && (
            <div className="tool-skill-row">
              <span className="tool-skill-key">参考文件</span>
              <span className="tool-skill-val mono">{resourcePath}</span>
            </div>
          )}
          {skillDesc && (
            <div className="tool-skill-row">
              <span className="tool-skill-key">说明</span>
              <span className="tool-skill-val">{skillDesc}</span>
            </div>
          )}
          {skillPath && (
            <div className="tool-skill-row">
              <span className="tool-skill-key">路径</span>
              {onOpenFile ? (
                <button
                  type="button"
                  className="tool-inline-file-link mono"
                  data-testid="tool-file-link"
                  data-file-ref={skillPath}
                  title={`打开文件 ${skillPath}`}
                  onClick={() => onOpenFile({ rawPath: skillPath })}
                >
                  {skillPath}
                </button>
              ) : (
                <span className="tool-skill-val mono">{skillPath}</span>
              )}
            </div>
          )}
          {resources && resources.length > 0 && (
            <div className="tool-skill-row">
              <span className="tool-skill-key">配套文件</span>
              <span className="tool-skill-val mono">
                {resources.join(", ")}
              </span>
            </div>
          )}
          {inlineCommandsExecuted !== undefined && inlineCommandsExecuted > 0 && (
            <div className="tool-skill-row">
              <span className="tool-skill-key">预处理命令</span>
              <span className="tool-skill-val tnum">
                已执行 {inlineCommandsExecuted} 条受信行内命令
              </span>
            </div>
          )}
        </div>
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 10b. Built-in Metis MCP Semantic Cards
 *      (metis-terminal tasks / metis-config / metis-work)
 * ------------------------------------------------------------------------- */
type BuiltinMcpRec = Record<string, unknown>;

function asRec(value: unknown): BuiltinMcpRec | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as BuiltinMcpRec)
    : undefined;
}

function asStr(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asRawStr(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function shortOpaqueId(id: string | undefined, maxLen = 10): string | undefined {
  if (!id) return undefined;
  const trimmed = id.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function extractBuiltinMcpCardData(tool: ToolCallItem): {
  readonly server?: string;
  readonly toolName: string;
  readonly args?: BuiltinMcpRec;
  readonly resultObj?: BuiltinMcpRec;
  readonly resultText?: string;
  readonly errorMessage?: string;
  readonly truncated: boolean;
  readonly nonRedundantBrief?: string;
} {
  const identity = resolveNormalizedMcpIdentity(tool);
  const payload = tool.viewPayload?.kind === "mcp" ? tool.viewPayload : undefined;

  let args: BuiltinMcpRec | undefined;
  if (payload?.args) {
    args = stripMcpSyntheticInputKeys(payload.args);
  } else {
    const rawRec =
      tryParseJsonRecord(tool.inputPreview) ??
      parseMetisJsonObjectLenient(tool.inputPreview).record;
    if (rawRec) {
      const parsed = parseMcpToolCall({
        name: tool.name,
        structuredInput: rawRec,
        explicitServer: tool.mcpServer,
        explicitTool: tool.mcpTool,
      });
      const candidate = parsed.isLazyCall ? parsed.unwrappedInput : rawRec;
      args = stripMcpSyntheticInputKeys(candidate);
    }
  }

  const resultText =
    payload?.resultText ?? tool.outputTail ?? tool.outputPreview;
  const parsedResult = resultText
    ? parseMetisJsonObjectLenient(resultText)
    : { truncated: false };
  const resultObj = parsedResult.record;
  const structuredError = (() => {
    const direct = asStr(resultObj?.error);
    if (direct) return direct;
    const errRec = asRec(resultObj?.error);
    if (errRec) {
      const msg = asStr(errRec.message);
      const code = asStr(errRec.code);
      if (msg && code) return `${code}: ${msg}`;
      return msg ?? code;
    }
    return undefined;
  })();
  const errorMessage =
    structuredError ??
    (tool.status === "error" && resultText?.trim()
      ? resultText.trim()
      : undefined);
  const truncated = Boolean(
    payload?.truncated || parsedResult.truncated || resultObj?.truncated === true,
  );
  const nonRedundantBrief =
    tool.brief && !isRedundantToolDisplaySubtitle(tool.brief, tool)
      ? tool.brief.trim()
      : undefined;

  return {
    ...(identity.server ? { server: identity.server } : {}),
    toolName: identity.toolName.trim().toLowerCase(),
    ...(args ? { args } : {}),
    ...(resultObj ? { resultObj } : {}),
    ...(resultText ? { resultText } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    truncated,
    ...(nonRedundantBrief ? { nonRedundantBrief } : {}),
  };
}

function isMetisTerminalTaskRenderable(tool: ToolCallItem): boolean {
  const identity = resolveNormalizedMcpIdentity(tool);
  if (!identity.isBuiltinMetis || !isMetisTerminalMcpServer(identity.server)) {
    return false;
  }
  const lower = identity.toolName.trim().toLowerCase();
  return (
    lower === "task_output" ||
    lower === "task_list" ||
    lower === "task_control"
  );
}

function isMetisConfigRenderable(tool: ToolCallItem): boolean {
  const identity = resolveNormalizedMcpIdentity(tool);
  if (!identity.isBuiltinMetis || !isMetisConfigMcpServer(identity.server)) {
    return false;
  }
  const lower = identity.toolName.trim().toLowerCase();
  return lower === "config_read" || lower === "config_propose";
}

function isMetisWorkRenderable(tool: ToolCallItem): boolean {
  const identity = resolveNormalizedMcpIdentity(tool);
  if (!identity.isBuiltinMetis || !isMetisWorkMcpServer(identity.server)) {
    return false;
  }
  const lower = identity.toolName.trim().toLowerCase();
  return (
    lower === "work_query" ||
    lower === "work_recall" ||
    lower === "work_mutate" ||
    lower === "work_signal"
  );
}

function mapTerminalTaskStatus(
  status: string | undefined,
  exitCode: number | undefined,
  signal: string | undefined,
): { readonly label: string; readonly tone: "running" | "done" | "error" | "stopped" } {
  const norm = status?.trim().toLowerCase();
  if (norm === "running") return { label: "运行中", tone: "running" };
  if (norm === "killed" || norm === "cancelled" || norm === "canceled") {
    return {
      label: signal ? `已终止 (${signal})` : "已终止",
      tone: "stopped",
    };
  }
  if (norm === "timed_out" || norm === "timeout") {
    return { label: "已超时", tone: "error" };
  }
  if (norm === "failed" || norm === "error") {
    return {
      label: exitCode !== undefined ? `exit ${exitCode}` : "失败",
      tone: "error",
    };
  }
  if (exitCode !== undefined && exitCode !== 0) {
    return { label: `exit ${exitCode}`, tone: "error" };
  }
  if (norm === "completed" || norm === "done" || norm === "exited") {
    return { label: "已完成", tone: "done" };
  }
  return { label: status ?? "已完成", tone: "done" };
}

export function MetisTerminalTaskCard({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
}: Omit<ToolCardCommonProps, "resolvedKind">) {
  const copyOut = useTransientCopied();
  const [expandedAllOutput, setExpandedAllOutput] = useState(false);

  const data = useMemo(() => extractBuiltinMcpCardData(tool), [tool]);
  const { toolName, args, resultObj, resultText, errorMessage, truncated, nonRedundantBrief } = data;

  const rawOutputText =
    toolName === "task_output"
      ? (asRawStr(resultObj?.output) ?? "")
      : "";
  const outputLines = useMemo(
    () => (rawOutputText ? parseAnsiText(rawOutputText) : []),
    [rawOutputText],
  );
  const shouldCollapseOutput =
    !expandedAllOutput && outputLines.length > TERMINAL_SETTLED_COLLAPSE_LINES;
  const visibleOutputLines = shouldCollapseOutput
    ? outputLines.slice(0, TERMINAL_SETTLED_COLLAPSE_LINES)
    : outputLines;
  const hiddenOutputLines = shouldCollapseOutput
    ? outputLines.length - visibleOutputLines.length
    : 0;

  const taskListItems = useMemo(() => {
    if (toolName !== "task_list" || !Array.isArray(resultObj?.tasks)) return [];
    const items: Array<{
      readonly taskId: string;
      readonly status: string;
      readonly command: string;
      readonly cwd?: string;
      readonly pid?: number;
      readonly exitCode?: number;
      readonly signal?: string;
      readonly totalBytes?: number;
      readonly background?: boolean;
      readonly envStale?: boolean;
    }> = [];
    for (const raw of resultObj.tasks) {
      const rec = asRec(raw);
      if (!rec) continue;
      const taskId = asStr(rec.taskId) ?? asStr(rec.task_id) ?? "";
      if (!taskId) continue;
      const status = asStr(rec.status) ?? "completed";
      const command = asStr(rec.command) ?? taskId;
      const cwd = asStr(rec.cwd);
      const pid = asNum(rec.pid);
      const exitCode = asNum(rec.exitCode ?? rec.exit_code);
      const signal = asStr(rec.signal);
      const totalBytes = asNum(rec.totalBytes ?? rec.total_bytes);
      const background = asBool(rec.background);
      const envStale = asBool(rec.envStale ?? rec.env_stale);
      items.push({
        taskId,
        status,
        command,
        ...(cwd ? { cwd } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(signal ? { signal } : {}),
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        ...(background !== undefined ? { background } : {}),
        ...(envStale !== undefined ? { envStale } : {}),
      });
    }
    return items;
  }, [toolName, resultObj]);

  const taskId =
    asStr(resultObj?.taskId) ??
    asStr(resultObj?.task_id) ??
    asStr(args?.task_id) ??
    asStr(args?.taskId);
  const taskCommand = asStr(resultObj?.command);
  const taskCwd = asStr(resultObj?.cwd);
  const taskStatus = asStr(resultObj?.status);
  const taskExitCode = asNum(resultObj?.exitCode ?? resultObj?.exit_code);
  const taskSignal = asStr(resultObj?.signal);
  const controlAction = (
    asStr(resultObj?.action) ??
    asStr(args?.action) ??
    ""
  ).toLowerCase();
  const controlInput = asRawStr(args?.input);

  const actionVerb = (() => {
    if (toolName === "task_list") return "查看终端任务";
    if (toolName === "task_control") {
      if (controlAction === "kill") return "终止终端任务";
      if (controlAction === "send_input") return "发送终端输入";
      return "控制终端任务";
    }
    return "读取任务输出";
  })();

  const byteRangeText =
    toolName === "task_output"
      ? formatSubagentByteRange(
          asNum(resultObj?.offset),
          asNum(resultObj?.nextOffset ?? resultObj?.next_offset),
          asNum(resultObj?.totalBytes ?? resultObj?.total_bytes),
        )
      : null;

  const taskStatusInfo =
    taskStatus || taskExitCode !== undefined || taskSignal
      ? mapTerminalTaskStatus(taskStatus, taskExitCode, taskSignal)
      : null;

  const headerSubject = (() => {
    if (toolName === "task_list") {
      if (!resultObj) {
        return tool.status === "running"
          ? "查询中…"
          : errorMessage || nonRedundantBrief;
      }
      const total = taskListItems.length;
      if (total === 0) return "暂无终端任务";
      const runningCount = taskListItems.filter(
        (t) => t.status.toLowerCase() === "running",
      ).length;
      return runningCount > 0
        ? `共 ${total} 个任务 · ${runningCount} 运行中`
        : `共 ${total} 个任务`;
    }
    if (toolName === "task_control") {
      const parts: string[] = [];
      if (nonRedundantBrief) parts.push(nonRedundantBrief);
      else if (taskId) parts.push(`#${shortOpaqueId(taskId, 8)}`);
      if (errorMessage) parts.push("操作失败");
      else if (tool.status === "running") parts.push("执行中…");
      else if (controlAction === "kill") {
        parts.push(taskSignal ? `已终止 (${taskSignal})` : "已终止");
      } else if (controlAction === "send_input") {
        parts.push("已发送");
      } else if (taskStatusInfo) {
        parts.push(taskStatusInfo.label);
      }
      return parts.join(" · ") || undefined;
    }
    // task_output
    return (
      nonRedundantBrief ??
      taskCommand ??
      (taskId ? `任务 ${shortOpaqueId(taskId, 8)}` : undefined)
    );
  })();

  const hasDetail = Boolean(
    errorMessage ||
      outputLines.length > 0 ||
      toolName === "task_list" ||
      taskCommand ||
      taskId ||
      controlInput !== undefined ||
      resultText,
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-metis-mcp tool-intent-terminal-task"
      bodyClassName="tool-spine-indent tool-metis-mcp-body"
      testId="tool-card-terminal-task"
      dataToolKind="execute"
      dataStatus={errorMessage ? "error" : tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={errorMessage ? "error" : tool.status} />
            <Terminal
              size={12}
              className={`tool-kind-icon ${tool.status === "error" || errorMessage ? "tone-error" : "tone-exec"}`}
              aria-hidden="true"
            />
            <span className="tool-verb">{actionVerb}</span>
            {headerSubject && (
              <span
                className={`tool-metis-subject ${toolName === "task_output" && !nonRedundantBrief && taskCommand ? "mono" : ""}`.trim()}
                title={headerSubject}
              >
                {headerSubject}
              </span>
            )}
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {byteRangeText && (
              <span className="tool-metis-range-inline">{byteRangeText}</span>
            )}
            {toolName === "task_output" && taskStatusInfo && (
              <span
                className={`tool-metis-status-text is-${taskStatusInfo.tone}`}
              >
                {taskStatusInfo.label}
              </span>
            )}
            {(tool.status === "error" || Boolean(errorMessage)) && (
              <span className="tool-exit-inline">ERR</span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {errorMessage && (
        <div className="tool-metis-error-row" role="alert">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      {toolName === "task_list" && resultObj && (
        taskListItems.length > 0 ? (
          <div className="tool-metis-roster" data-testid="tool-terminal-task-list">
            {taskListItems.slice(0, 24).map((item) => {
              const info = mapTerminalTaskStatus(
                item.status,
                item.exitCode,
                item.signal,
              );
              return (
                <div key={item.taskId} className="tool-metis-roster-row">
                  <span className="tool-metis-roster-main">
                    <span
                      className={`tool-micro-dot is-${info.tone === "running" ? "running" : info.tone === "error" ? "error" : "done"}`}
                      aria-hidden="true"
                    />
                    <span
                      className="tool-metis-roster-title mono"
                      title={item.command}
                    >
                      {item.command}
                    </span>
                    {item.background && (
                      <span className="tool-metis-inline-tag">后台</span>
                    )}
                    {item.envStale && (
                      <span className="tool-metis-inline-tag is-warn">
                        环境已变更
                      </span>
                    )}
                  </span>
                  <span className="tool-metis-roster-right mono tnum">
                    <span className="tool-metis-roster-meta">
                      {[
                        item.pid !== undefined ? `PID ${item.pid}` : null,
                        item.totalBytes !== undefined && item.totalBytes > 0
                          ? formatSubagentByteSize(item.totalBytes)
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                    <span
                      className={`tool-metis-status-text is-${info.tone}`}
                    >
                      {info.label}
                    </span>
                  </span>
                </div>
              );
            })}
            {taskListItems.length > 24 && (
              <div className="tool-inline-hint">
                仅展示前 24 个任务（共 {taskListItems.length} 个）
              </div>
            )}
          </div>
        ) : (
          <div className="tool-empty-note">当前会话暂无终端任务</div>
        )
      )}

      {toolName === "task_output" && (
        <>
          {((taskCommand && headerSubject !== taskCommand) ||
            taskCwd ||
            asBool(resultObj?.hasMore ?? resultObj?.has_more) ||
            truncated ||
            rawOutputText) && (
            <div className="tool-inline-actions">
              {taskCommand && headerSubject !== taskCommand && (
                <span
                  className="tool-inline-hint mono"
                  title={taskCommand}
                >
                  $ {taskCommand}
                </span>
              )}
              {taskCwd && (
                <span className="tool-inline-hint mono" title={taskCwd}>
                  {taskCwd}
                </span>
              )}
              {asBool(resultObj?.hasMore ?? resultObj?.has_more) && (
                <span className="tool-inline-hint">还有更多输出</span>
              )}
              {truncated && (
                <span className="tool-inline-hint">已截断</span>
              )}
              {rawOutputText && (
                <button
                  type="button"
                  className={`tool-io-action-btn ${copyOut.copied ? "copied" : ""}`.trim()}
                  onClick={() => copyOut.copy(stripAnsiText(rawOutputText))}
                >
                  {copyOut.copied ? <Check size={11} /> : <Copy size={11} />}
                  <span>{copyOut.copied ? "已复制" : "复制输出"}</span>
                </button>
              )}
            </div>
          )}
          {outputLines.length > 0 ? (
            <>
              <div className="tool-terminal-viewport">
                <AnsiLinesBlock
                  lines={visibleOutputLines}
                  onOpenFile={onOpenFile}
                />
              </div>
              {outputLines.length > TERMINAL_SETTLED_COLLAPSE_LINES && (
                <button
                  type="button"
                  className="metis-code-surface-toggle"
                  onClick={() => setExpandedAllOutput((v) => !v)}
                  aria-expanded={expandedAllOutput}
                >
                  {expandedAllOutput
                    ? "收起多余行"
                    : `展开其余 ${hiddenOutputLines} 行`}
                </button>
              )}
            </>
          ) : !errorMessage ? (
            <div className="tool-terminal-empty mono">
              {tool.status === "running"
                ? "正在等待任务输出…"
                : "（暂无新输出）"}
            </div>
          ) : null}
        </>
      )}

      {toolName === "task_control" && (
        <>
          <div className="tool-metis-kv-strip mono">
            {taskId && (
              <span>
                <span className="tool-metis-kv-k">任务</span>{" "}
                <span title={taskId}>{shortOpaqueId(taskId, 12)}</span>
              </span>
            )}
            {controlAction && (
              <span>
                <span className="tool-metis-kv-k">动作</span>{" "}
                <span>
                  {controlAction === "kill"
                    ? "终止进程"
                    : controlAction === "send_input"
                      ? "写入标准输入"
                      : controlAction}
                </span>
              </span>
            )}
            {taskStatusInfo && (
              <span className={`tool-metis-status-text is-${taskStatusInfo.tone}`}>
                {taskStatusInfo.label}
              </span>
            )}
          </div>
          {controlAction === "send_input" && controlInput !== undefined && (
            <ToolIoBlock
              label="标准输入"
              text={controlInput}
              onOpenFile={onOpenFile}
            />
          )}
        </>
      )}

      {!resultObj && !errorMessage && resultText && (
        <SmartResultViewer
          label={tool.status === "error" ? "错误" : "结果"}
          text={resultText}
          onOpenFile={onOpenFile}
        />
      )}
    </CollapsibleSpineBlock>
  );
}

function formatConfigTargetLabel(
  target: string | undefined,
  roleId?: string,
): string {
  switch (target?.trim().toLowerCase()) {
    case "roles":
      return "角色列表";
    case "role":
      return roleId ? `角色 ${roleId}` : "角色配置";
    case "permissions":
      return "权限基线";
    case "env":
      return "运行环境";
    default:
      return target || "配置";
  }
}

function formatPermissionEffectLabel(effect: string | undefined): {
  readonly label: string;
  readonly tone: "done" | "waiting" | "error" | "muted";
} {
  switch (effect?.trim().toLowerCase()) {
    case "allow":
      return { label: "允许", tone: "done" };
    case "ask":
      return { label: "确认", tone: "waiting" };
    case "ask_strict":
      return { label: "严格确认", tone: "waiting" };
    case "deny":
      return { label: "拒绝", tone: "error" };
    default:
      return { label: effect || "—", tone: "muted" };
  }
}

function asStrArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
  return items.length > 0 ? items : undefined;
}

function formatPermissionRuleMatch(rule: BuiltinMcpRec): string {
  const parts: string[] = [];
  const cap = asStr(rule.capability);
  if (cap) parts.push(cap);
  const match = asRec(rule.match);
  if (match) {
    const scope = asStr(match.scope);
    if (scope) {
      parts.push(
        scope === "workspace"
          ? "工作区内"
          : scope === "outside_workspace"
            ? "工作区外"
            : scope,
      );
    }
    const configOps = asStrArray(match.configOps);
    if (configOps) parts.push(configOps.join(", "));
    const workOps = asStrArray(match.workOps);
    if (workOps) parts.push(workOps.join(", "));
    const mcpServers = asStrArray(match.mcpServers);
    if (mcpServers) parts.push(`mcp:${mcpServers.join(", ")}`);
    const mcpTools = asStrArray(match.mcpTools);
    if (mcpTools) parts.push(`tool:${mcpTools.join(", ")}`);
    const commands = asStrArray(match.commands);
    if (commands) parts.push(`cmd:${commands.join(", ")}`);
    const paths = asStrArray(match.paths);
    if (paths) parts.push(`path:${paths.join(", ")}`);
    const excludePaths = asStrArray(match.excludePaths);
    if (excludePaths) parts.push(`!path:${excludePaths.join(", ")}`);
    const domains = asStrArray(match.domains);
    if (domains) parts.push(`domain:${domains.join(", ")}`);
    const roles = asStrArray(match.roles);
    if (roles) parts.push(`role:${roles.join(", ")}`);
    const network = asStr(match.network);
    if (network) parts.push(`net:${network}`);
    const bg = asBool(match.background);
    if (bg !== undefined) parts.push(bg ? "background" : "foreground");
    const ro = asBool(match.readOnlyHint);
    if (ro === true) parts.push("readOnly");
    const destr = asBool(match.destructiveHint);
    if (destr === true) parts.push("destructive");
  }
  return parts.join(" · ") || "*";
}

function inferConfigDiffLanguage(targetLabel: string | undefined): string {
  if (!targetLabel) return "config.md";
  if (targetLabel.endsWith(".json") || targetLabel.includes("permissions") || targetLabel.includes("env")) {
    return "config.json";
  }
  return targetLabel.endsWith(".md") ? targetLabel : "role.md";
}

export function MetisConfigCard({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
}: Omit<ToolCardCommonProps, "resolvedKind">) {
  const copyMd = useTransientCopied();
  const data = useMemo(() => extractBuiltinMcpCardData(tool), [tool]);
  const { toolName, args, resultObj, resultText, errorMessage, truncated, nonRedundantBrief } = data;

  const isPropose = toolName === "config_propose";
  const target = (
    asStr(resultObj?.target) ??
    asStr(args?.target) ??
    ""
  ).toLowerCase();
  const action = (
    asStr(resultObj?.action) ??
    asStr(args?.action) ??
    "upsert"
  ).toLowerCase();
  const roleObj = asRec(resultObj?.role);
  const roleId =
    asStr(roleObj?.id) ??
    asStr(args?.role_id) ??
    asStr(args?.roleId);
  const targetLabel =
    asStr(resultObj?.targetLabel) ?? formatConfigTargetLabel(target, roleId);
  const proposeSummary = asStr(resultObj?.summary) ?? asStr(args?.summary);
  const diffText = isPropose ? asRawStr(resultObj?.diff) : undefined;
  const diffRows = useMemo(
    () => (diffText ? buildDualGutterDiffRows({ unified: diffText }) : []),
    [diffText],
  );
  const diffStats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const row of diffRows) {
      if (row.kind === "add") added += 1;
      else if (row.kind === "del") removed += 1;
    }
    return { added, removed };
  }, [diffRows]);

  const rolesList = useMemo(() => {
    if (isPropose || target !== "roles" || !Array.isArray(resultObj?.roles)) {
      return [];
    }
    return resultObj.roles
      .map((item) => asRec(item))
      .filter((item): item is BuiltinMcpRec => Boolean(item && asStr(item.id)));
  }, [isPropose, target, resultObj]);

  const permissionRules = useMemo(() => {
    if (isPropose || target !== "permissions") return [];
    const baseline = asRec(resultObj?.baseline);
    const rules = baseline?.rules ?? resultObj?.rules;
    if (!Array.isArray(rules)) return [];
    return rules
      .map((item) => asRec(item))
      .filter((item): item is BuiltinMcpRec => Boolean(item));
  }, [isPropose, target, resultObj]);

  const envShell = !isPropose && target === "env" ? asRec(resultObj?.shell) : undefined;
  const envDirenv = !isPropose && target === "env" ? asRec(resultObj?.direnv) : undefined;
  const envCwd = !isPropose && target === "env" ? asStr(resultObj?.cwd) : undefined;
  const roleMarkdown = !isPropose && target === "role" ? asRawStr(resultObj?.markdown) : undefined;

  const actionVerb = isPropose
    ? action === "delete"
      ? "删除配置"
      : "更新配置"
    : "读取配置";

  const headerSubject = (() => {
    if (isPropose) {
      if (proposeSummary && targetLabel && proposeSummary !== targetLabel) {
        return `${targetLabel} · ${proposeSummary}`;
      }
      return proposeSummary ?? targetLabel ?? nonRedundantBrief;
    }
    const base = formatConfigTargetLabel(target, roleId);
    if (
      nonRedundantBrief &&
      nonRedundantBrief.toLowerCase() !== base.toLowerCase() &&
      nonRedundantBrief.toLowerCase() !== target
    ) {
      return `${base} · ${nonRedundantBrief}`;
    }
    return base;
  })();

  const headerMetric = (() => {
    if (isPropose) {
      if (errorMessage) return null;
      if (asBool(resultObj?.revertedToBuiltin)) return "已恢复默认";
      if (asBool(resultObj?.applied)) return "已应用";
      if (tool.status === "running") return "等待确认";
      return null;
    }
    if (target === "roles") {
      const total = asNum(resultObj?.totalRoles) ?? rolesList.length;
      return total > 0 ? `${total} 个角色` : null;
    }
    if (target === "permissions") {
      const total = asNum(resultObj?.totalRules) ?? permissionRules.length;
      return total > 0 ? `${total} 条规则` : null;
    }
    if (target === "env" && envShell) {
      const dialect = asStr(envShell.dialect) ?? asStr(envShell.resolved);
      const direnvMode = asStr(envDirenv?.mode);
      return [dialect, direnvMode ? `direnv:${direnvMode}` : null]
        .filter(Boolean)
        .join(" · ") || null;
    }
    if (target === "role" && roleObj) {
      return asStr(roleObj.name) ?? null;
    }
    return null;
  })();

  const hasDetail = Boolean(
    errorMessage ||
      diffRows.length > 0 ||
      rolesList.length > 0 ||
      roleObj ||
      roleMarkdown ||
      permissionRules.length > 0 ||
      envShell ||
      envDirenv ||
      (args && Object.keys(args).length > 0) ||
      resultText,
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-metis-mcp tool-intent-config"
      bodyClassName="tool-spine-indent tool-metis-mcp-body"
      testId="tool-card-config"
      dataToolKind="mcp"
      dataStatus={errorMessage ? "error" : tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={errorMessage ? "error" : tool.status} />
            <Settings2
              size={12}
              className={`tool-kind-icon ${tool.status === "error" || errorMessage ? "tone-error" : "tone-mcp"}`}
              aria-hidden="true"
            />
            <span className="tool-verb">{actionVerb}</span>
            {headerSubject && (
              <span className="tool-metis-subject" title={headerSubject}>
                {headerSubject}
              </span>
            )}
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {isPropose && (diffStats.added > 0 || diffStats.removed > 0) && (
              <span className="tool-diff-delta mono tnum">
                {diffStats.added > 0 && (
                  <span className="tool-diff-add">+{diffStats.added}</span>
                )}
                {diffStats.removed > 0 && (
                  <span className="tool-diff-del">-{diffStats.removed}</span>
                )}
              </span>
            )}
            {headerMetric && (
              <span className="tool-inline-metric">{headerMetric}</span>
            )}
            {(tool.status === "error" || Boolean(errorMessage)) && (
              <span className="tool-exit-inline">ERR</span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {errorMessage && (
        <div className="tool-metis-error-row" role="alert">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      {!isPropose && target === "roles" && resultObj && (
        rolesList.length > 0 ? (
          <div className="tool-metis-roster" data-testid="tool-config-roles">
            {rolesList.slice(0, 24).map((role) => {
              const id = asStr(role.id)!;
              const name = asStr(role.name);
              const sandbox = asStr(role.sandbox);
              const model = asStr(role.model) ?? asStr(role.engine);
              const caps = Array.isArray(role.capabilities)
                ? role.capabilities.length
                : undefined;
              const sourceTag = asBool(role.isDefault)
                ? "默认"
                : asBool(role.overridesBuiltin)
                  ? "覆盖内置"
                  : asBool(role.builtin)
                    ? "内置"
                    : "自定义";
              return (
                <div key={id} className="tool-metis-roster-row">
                  <span className="tool-metis-roster-main">
                    <span className="tool-metis-roster-key mono">{id}</span>
                    {name && name !== id && (
                      <span className="tool-metis-roster-title">{name}</span>
                    )}
                    <span className="tool-metis-inline-tag">{sourceTag}</span>
                  </span>
                  <span className="tool-metis-roster-right mono tnum">
                    <span className="tool-metis-roster-meta">
                      {[
                        sandbox,
                        model,
                        caps !== undefined ? `${caps} 项能力` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                </div>
              );
            })}
            {truncated && (
              <div className="tool-inline-hint">角色列表已截断</div>
            )}
          </div>
        ) : (
          <div className="tool-empty-note">暂无角色配置</div>
        )
      )}

      {!isPropose && target === "role" && roleObj && (
        <div className="tool-metis-section" data-testid="tool-config-role">
          <div className="tool-metis-kv-strip mono">
            {asStr(roleObj.id) && (
              <span>
                <span className="tool-metis-kv-k">ID</span> {asStr(roleObj.id)}
              </span>
            )}
            {asStr(roleObj.name) && (
              <span>
                <span className="tool-metis-kv-k">名称</span>{" "}
                {asStr(roleObj.name)}
              </span>
            )}
            {asStr(asRec(roleObj.permissions)?.sandbox) && (
              <span>
                <span className="tool-metis-kv-k">沙箱</span>{" "}
                {asStr(asRec(roleObj.permissions)?.sandbox)}
              </span>
            )}
            {asStr(asRec(roleObj.runtime)?.preferredModel) && (
              <span>
                <span className="tool-metis-kv-k">模型</span>{" "}
                {asStr(asRec(roleObj.runtime)?.preferredModel)}
              </span>
            )}
            {Array.isArray(roleObj.capabilities) && (
              <span>
                <span className="tool-metis-kv-k">能力</span>{" "}
                {roleObj.capabilities.join(", ")}
              </span>
            )}
          </div>
          {asStr(roleObj.description) && (
            <div className="tool-metis-desc">{asStr(roleObj.description)}</div>
          )}
          {roleMarkdown && (
            <div className="tool-io-block">
              <div className="tool-io-head">
                <span className="tool-io-label">角色定义</span>
                <button
                  type="button"
                  className={`tool-io-action-btn ${copyMd.copied ? "copied" : ""}`.trim()}
                  onClick={() => copyMd.copy(roleMarkdown)}
                >
                  {copyMd.copied ? <Check size={11} /> : <Copy size={11} />}
                  <span>{copyMd.copied ? "已复制" : "复制"}</span>
                </button>
              </div>
              <pre className="tool-io-pre mono">
                {roleMarkdown.length > 2400
                  ? `${roleMarkdown.slice(0, 2400)}\n…`
                  : roleMarkdown}
              </pre>
            </div>
          )}
          {truncated && (
            <div className="tool-inline-hint">角色内容已截断</div>
          )}
        </div>
      )}

      {!isPropose && target === "permissions" && resultObj && (
        permissionRules.length > 0 ? (
          <div className="tool-metis-roster" data-testid="tool-config-permissions">
            {permissionRules.slice(0, 24).map((rule, idx) => {
              const eff = formatPermissionEffectLabel(asStr(rule.effect));
              const matchText = formatPermissionRuleMatch(rule);
              const reason = asStr(rule.reason);
              return (
                <div
                  key={`${asStr(rule.id) ?? idx}:${matchText}`}
                  className="tool-metis-roster-row"
                >
                  <span className="tool-metis-roster-main">
                    <span
                      className={`tool-metis-status-text is-${eff.tone} mono`}
                    >
                      {eff.label}
                    </span>
                    <span
                      className="tool-metis-roster-title mono"
                      title={matchText}
                    >
                      {matchText}
                    </span>
                  </span>
                  {reason && (
                    <span className="tool-metis-roster-meta" title={reason}>
                      {reason}
                    </span>
                  )}
                </div>
              );
            })}
            {truncated && (
              <div className="tool-inline-hint">权限规则列表已截断</div>
            )}
          </div>
        ) : (
          <div className="tool-empty-note">当前无全局权限规则</div>
        )
      )}

      {!isPropose && target === "env" && (envShell || envDirenv) && (
        <div className="tool-metis-section" data-testid="tool-config-env">
          {envShell && (
            <div className="tool-metis-kv-strip mono">
              <span>
                <span className="tool-metis-kv-k">Shell</span>{" "}
                {asStr(envShell.resolved) ?? asStr(envShell.configured) ?? "auto"}
              </span>
              {asStr(envShell.dialect) && (
                <span>
                  <span className="tool-metis-kv-k">方言</span>{" "}
                  {asStr(envShell.dialect)}
                </span>
              )}
              {asStr(envShell.source) && (
                <span>
                  <span className="tool-metis-kv-k">来源</span>{" "}
                  {asStr(envShell.source)}
                </span>
              )}
            </div>
          )}
          {envDirenv && (
            <div className="tool-metis-kv-strip mono">
              <span>
                <span className="tool-metis-kv-k">direnv</span>{" "}
                {asStr(envDirenv.mode) ??
                  (asBool(envDirenv.available) ? "available" : "unavailable")}
              </span>
              {asStr(envDirenv.version) && (
                <span>v{asStr(envDirenv.version)}</span>
              )}
              {asBool(envDirenv.activeForCwd) && (
                <span className="tool-metis-status-text is-done">
                  当前目录已生效
                </span>
              )}
              {asBool(envDirenv.blockedForCwd) && (
                <span className="tool-metis-status-text is-waiting">
                  .envrc 待放行
                </span>
              )}
              {asNum(envDirenv.watchedCount) !== undefined && (
                <span>监听 {asNum(envDirenv.watchedCount)} 项</span>
              )}
            </div>
          )}
          {envCwd && (
            <div className="tool-inline-hint mono" title={envCwd}>
              cwd: {envCwd}
            </div>
          )}
          {asStr(envDirenv?.error) && (
            <div className="tool-metis-error-row">
              <AlertCircle size={12} aria-hidden="true" />
              <span>{asStr(envDirenv?.error)}</span>
            </div>
          )}
        </div>
      )}

      {isPropose && (
        <>
          {proposeSummary &&
            (!headerSubject || !headerSubject.includes(proposeSummary)) && (
              <div className="tool-metis-desc">{proposeSummary}</div>
            )}
          {diffRows.length > 0 ? (
            <HighlightedDiffView
              rows={diffRows}
              languageOrPath={inferConfigDiffLanguage(targetLabel)}
            />
          ) : !errorMessage && args && Object.keys(args).length > 0 ? (
            <StructuredKvTable
              label="变更参数"
              args={args}
              onOpenFile={onOpenFile}
            />
          ) : null}
          {truncated && (
            <div className="tool-inline-hint">配置差异已截断</div>
          )}
        </>
      )}

      {!isPropose &&
        !errorMessage &&
        !rolesList.length &&
        !roleObj &&
        !permissionRules.length &&
        !envShell &&
        !envDirenv &&
        resultText && (
          <SmartResultViewer
            label="结果"
            text={resultText}
            onOpenFile={onOpenFile}
          />
        )}
    </CollapsibleSpineBlock>
  );
}

type WorkToolStatusTone =
  | "work-shaping"
  | "work-plan_review"
  | "work-ready"
  | "work-active"
  | "work-review"
  | "work-blocked"
  | "work-done"
  | "work-superseded"
  | "work-composted";

function lookupWorkStatusLabel(status: string | undefined): {
  readonly status: WorkStatus;
  readonly label: string;
  readonly tone: WorkToolStatusTone;
} | undefined {
  const normalized = normalizeWorkStatus(status);
  if (!normalized) return undefined;
  return {
    status: normalized,
    label: WORK_STATUS_LABEL[normalized],
    tone: `work-${normalized}`,
  };
}

function extractWorkEventKind(ev: BuiltinMcpRec): string | undefined {
  return asStr(ev.type) ?? asStr(ev.kind);
}

function extractWorkEventSummary(ev: BuiltinMcpRec): string | undefined {
  const payload = asRec(ev.payload);
  return (
    asStr(ev.summary) ??
    asStr(ev.message) ??
    asStr(payload?.summary) ??
    asStr(payload?.reason) ??
    asStr(payload?.message) ??
    asStr(payload?.title) ??
    asStr(payload?.toStatus)
  );
}

const WORK_VERDICT_LABEL: Readonly<Record<string, string>> = {
  approved: "通过",
  changes_requested: "需修改",
  ambiguous: "待人工裁决",
};

const WORK_TARGET_STAGE_LABEL: Readonly<Record<string, string>> = {
  shaping: "立项",
  plan_review: "方案评审",
  ready: "就绪",
  active: "执行",
  review: "验收",
  done: "完成",
  blocked: "受阻",
};

export function resolveWorkOpVerb(
  toolName: string,
  op: string | undefined,
  args?: BuiltinMcpRec | null,
): string {
  const normOp = op?.trim().toLowerCase();
  const payloadRec = asRec(args?.payload);
  if (toolName === "work_query") {
    switch (normOp) {
      case "show":
      case "get":
        return "查看事项详情";
      case "list":
        return "查询事项列表";
      case "ready":
      case "frontier":
        return "查询待推进事项";
      case "digest":
        return "获取事项摘要";
      case "graph":
        return "查询依赖图谱";
      case "status":
      case "counts":
        return "统计事项状态";
      case "subs":
      case "subscriptions":
        return "查看事项订阅";
      default:
        return "查询事项";
    }
  }
  if (toolName === "work_recall") {
    switch (normOp) {
      case "artifact":
      case "read_artifact":
        return "读取事项产物";
      case "events":
      case "timeline":
        return "查看事项事件";
      case "run":
      case "run_log":
        return "查看运行记录";
      default:
        return "检索工作记忆";
    }
  }
  if (toolName === "work_mutate") {
    switch (normOp) {
      case "create":
        return "创建事项";
      case "update":
        return "更新事项";
      case "transition":
        return "切换事项状态";
      case "edge":
      case "link":
        return "更新事项关联";
      case "unlink":
        return "解除事项关联";
      case "supersede":
        return "替换事项";
      case "compost":
        return "归档放弃事项";
      case "inherit":
        return "继承事项上下文";
      case "artifact":
      case "record_artifact":
        return "记录事项产物";
      case "mount":
        return "挂载工作区";
      case "handback":
        return "交还事项控制权";
      default:
        return "更新事项";
    }
  }
  if (toolName === "work_signal") {
    switch (normOp) {
      // V2 flat ops
      case "stage_ready":
        return "宣告阶段就绪";
      case "needs_input":
        return "请求人工拍板";
      case "propose_split":
        return "提交拆解提案";
      case "report_blocker": {
        const isNonBlocking =
          asBool(args?.nonBlocking) === true ||
          asBool(payloadRec?.nonBlocking) === true;
        return isNonBlocking ? "登记跟进发现" : "上报外部阻塞";
      }
      case "report_artifact": {
        const artifactKind = (
          asStr(args?.artifactKind) ??
          asStr(payloadRec?.artifactKind) ??
          ""
        )
          .trim()
          .toLowerCase();
        return artifactKind === "review" ? "提交审查结论" : "登记阶段产物";
      }
      case "update_spec":
        return "更新立项方案";
      // V1 history fallback
      case "human_action":
        return "请求人工处理";
      case "friction":
        return "上报推进阻碍";
      case "andon":
        return "拉响异常警报";
      case "review_rating":
        return "提交复盘评分";
      case "ack_read":
        return "确认已读信号";
      default:
        return "发送事项信号";
    }
  }
  return "事项操作";
}

const WORK_EDGE_KIND_LABEL: Readonly<Record<string, string>> = {
  parent_of: "子事项",
  blocks: "阻塞",
  supersedes: "取代",
  contradicts: "冲突",
  discovered_from: "发现自",
  relates_to: "关联",
};

const WORK_BOUNDARY_REASON_LABEL: Readonly<Record<string, string>> = {
  cross_workspace: "跨工作区",
  independent_deliverable: "独立交付",
  external_gate: "外部卡点",
  multi_milestone: "跨里程碑",
};

const WORK_SPEC_FIELD_LABEL: Readonly<Record<string, string>> = {
  livingSpec: "方案说明",
  acceptance: "验收标准",
  expectedOutputs: "预期产出",
};

const WORK_EVENT_TYPE_LABEL: Readonly<Record<string, string>> = {
  "signal.stage_ready": "阶段就绪",
  "signal.needs_input": "请求拍板",
  "signal.propose_split": "拆解提案",
  "signal.report_blocker": "阻塞/发现上报",
  "signal.report_artifact": "登记产物",
  "signal.update_spec": "更新方案",
  "signal.human_action": "请求人工处理",
  human_action: "请求人工处理",
  "friction.recorded": "推进阻碍",
  "andon.raised": "异常警报",
  "work.status_changed": "状态流转",
  "work.created": "创建事项",
  "work.updated": "更新事项",
  "work.edge_added": "新增关联",
  "work.edge_removed": "解除关联",
  "work.artifact_recorded": "记录产物",
  "run.started": "开始运行",
  "run.completed": "运行完成",
  "run.failed": "运行失败",
  "run.handback": "交还控制权",
};

function formatWorkEdgeKindLabel(kind: string | undefined): string {
  if (!kind) return "关联";
  const key = kind.trim().toLowerCase();
  return WORK_EDGE_KIND_LABEL[key] ?? kind;
}

function formatWorkEventTypeLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const key = trimmed.toLowerCase();
  if (WORK_EVENT_TYPE_LABEL[key]) return WORK_EVENT_TYPE_LABEL[key];
  const stripped = trimmed.replace(/^(?:signal|work|run)\./i, "").trim();
  return stripped || trimmed;
}

function formatWorkArtifactKindLabel(kind: string | undefined): string | undefined {
  if (!kind) return undefined;
  const key = kind.trim().toLowerCase() as keyof typeof WORK_ARTIFACT_KIND_LABEL;
  return WORK_ARTIFACT_KIND_LABEL[key] ?? kind;
}

function formatWorkBoundaryReasonLabel(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const key = reason.trim().toLowerCase();
  return WORK_BOUNDARY_REASON_LABEL[key] ?? reason;
}

function formatWorkRunStatusLabelLocal(status: string | undefined): string | undefined {
  if (!status) return undefined;
  const key = status.trim().toLowerCase();
  return WORK_RUN_STATUS_LABEL[key] ?? status;
}

function sanitizeWorkArtifactPathCandidate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (parseMetisArtifactUri(trimmed)) return trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return undefined;
  if (trimmed.toLowerCase().startsWith("file:")) {
    const stripped = trimmed.slice(5).trim();
    if (
      !stripped ||
      stripped.startsWith("//") ||
      /^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(stripped)
    ) {
      return undefined;
    }
    return stripped;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function formatWorkArtifactRefActionLabel(
  rawRef: string,
  kind?: string,
): string {
  const parsed = parseMetisArtifactUri(rawRef);
  if (!parsed) return rawRef;
  if (
    kind === "spec" ||
    (parsed.kind === "session_artifact" &&
      (parsed.slot.startsWith("plans/") || parsed.slot.includes("/plans/")))
  ) {
    return "查看托管方案";
  }
  return "查看托管产物";
}

export function resolveWorkArtifactFilePath(
  artifactRec?: BuiltinMcpRec,
  args?: BuiltinMcpRec,
): string | undefined {
  const payloadRec = asRec(args?.payload);
  const l2Rec = asRec(artifactRec?.l2Detail);
  const rawSourceRef = asStr(artifactRec?.sourceRef);
  const fromSourceRef =
    rawSourceRef &&
    (rawSourceRef.trim().toLowerCase().startsWith("file:") ||
      Boolean(parseMetisArtifactUri(rawSourceRef)))
      ? sanitizeWorkArtifactPathCandidate(rawSourceRef)
      : undefined;
  return (
    sanitizeWorkArtifactPathCandidate(asStr(args?.path)) ??
    sanitizeWorkArtifactPathCandidate(asStr(payloadRec?.path)) ??
    sanitizeWorkArtifactPathCandidate(asStr(l2Rec?.path)) ??
    sanitizeWorkArtifactPathCandidate(asStr(l2Rec?.relativePath)) ??
    sanitizeWorkArtifactPathCandidate(asStr(artifactRec?.path)) ??
    fromSourceRef
  );
}

function truncateWorkPreviewText(text: string, maxChars = 900): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function formatWorkListFilterSubject(args?: BuiltinMcpRec): string | undefined {
  if (!args) return undefined;
  const parts: string[] = [];
  const project = asStr(args.project) ?? asStr(args.projectKey);
  if (project) parts.push(project);
  const rawStatuses = Array.isArray(args.status)
    ? args.status
    : typeof args.status === "string" && args.status.trim()
      ? [args.status]
      : undefined;
  if (rawStatuses && rawStatuses.length > 0) {
    const labels: string[] = [];
    for (const s of rawStatuses) {
      if (typeof s !== "string") continue;
      const st = lookupWorkStatusLabel(s);
      labels.push(st?.label ?? s.trim());
    }
    if (labels.length > 0) parts.push(labels.join("、"));
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function extractWorkCardHeaderSubject(opts: {
  readonly toolName?: string;
  readonly op?: string;
  readonly args?: BuiltinMcpRec;
  readonly resultObj?: BuiltinMcpRec;
  readonly singleWork?: BuiltinMcpRec;
  readonly artifactRec?: BuiltinMcpRec;
  readonly eventRecSummary?: string;
  readonly knownWorksById?: ReadonlyMap<string, KnownWorkMeta>;
  readonly boundWorkId?: string;
}): string | undefined {
  const {
    toolName,
    op,
    args,
    resultObj,
    singleWork,
    artifactRec,
    eventRecSummary,
    knownWorksById,
    boundWorkId,
  } = opts;
  const normTool = toolName?.trim().toLowerCase();
  const normOp = (op ?? asStr(args?.op))?.trim().toLowerCase();
  const argsDataRec = asRec(args?.data);
  const argsPayloadRec = asRec(args?.payload);

  // List / frontier queries show only structured filter criteria (never synthetic English toolSummary)
  if (
    normTool === "work_query" &&
    (normOp === "list" || normOp === "frontier" || normOp === "ready")
  ) {
    return formatWorkListFilterSubject(args);
  }

  const queryText =
    asStr(resultObj?.query) ?? asStr(args?.query) ?? asStr(args?.q);
  if (queryText) return `“${queryText}”`;

  const artifactL2Rec = asRec(artifactRec?.l2Detail);
  const rawVerdict = (
    asStr(args?.verdict) ??
    asStr(argsPayloadRec?.verdict) ??
    asStr(resultObj?.verdict) ??
    asStr(artifactL2Rec?.verdict) ??
    ""
  )
    .trim()
    .toLowerCase();
  const verdictLabel = rawVerdict
    ? WORK_VERDICT_LABEL[rawVerdict] ?? rawVerdict
    : undefined;

  const rawTargetStage = (
    asStr(args?.targetStage) ??
    asStr(argsPayloadRec?.targetStage) ??
    (normTool === "work_mutate" && normOp === "transition"
      ? (asStr(args?.status) ?? asStr(argsDataRec?.status))
      : undefined) ??
    ""
  )
    .trim()
    .toLowerCase();
  const targetStageLabel = rawTargetStage
    ? WORK_TARGET_STAGE_LABEL[rawTargetStage] ??
      lookupWorkStatusLabel(rawTargetStage)?.label ??
      rawTargetStage
    : undefined;

  const argWorkId =
    asStr(args?.workId) ??
    asStr(args?.work_id) ??
    asStr(args?.id) ??
    asStr(argsDataRec?.workId) ??
    asStr(argsDataRec?.id);
  const singleWorkId = singleWork ? asStr(singleWork.id) : undefined;
  const implicitBoundId =
    !argWorkId &&
    !singleWorkId &&
    boundWorkId &&
    (normOp === "show" ||
      normOp === "get" ||
      normOp === "graph" ||
      normOp === "update_spec")
      ? boundWorkId
      : undefined;
  const effectiveWorkId = argWorkId ?? singleWorkId ?? implicitBoundId;
  const knownWorkTitle = effectiveWorkId
    ? knownWorksById?.get(effectiveWorkId)?.title
    : undefined;

  const singleWorkTitle = singleWork ? asStr(singleWork.title) : undefined;
  const flatTitle =
    asStr(args?.title) ??
    asStr(argsDataRec?.title) ??
    asStr(argsPayloadRec?.title) ??
    (artifactRec ? asStr(artifactRec.title) : undefined) ??
    singleWorkTitle ??
    knownWorkTitle;
  const flatPath = resolveWorkArtifactFilePath(artifactRec, args);
  const flatSummary =
    asStr(args?.summary) ??
    asStr(argsPayloadRec?.summary) ??
    eventRecSummary;
  const flatTargetId =
    asStr(args?.targetId) ??
    asStr(args?.artifactId) ??
    asStr(argsPayloadRec?.targetId);

  if (normTool === "work_recall" && normOp === "artifact") {
    const artTitle = artifactRec ? asStr(artifactRec.title) : undefined;
    if (artTitle && flatPath && artTitle !== flatPath) {
      return `${artTitle} (${flatPath})`;
    }
    return artTitle ?? flatPath ?? shortOpaqueId(flatTargetId, 16);
  }

  if (normTool === "work_recall" && normOp === "run") {
    const runRec = asRec(resultObj?.run);
    const runSummary = runRec ? asStr(runRec.summary) : undefined;
    const runId = (runRec ? asStr(runRec.id) : undefined) ?? flatTargetId;
    return runSummary ?? shortOpaqueId(runId, 16);
  }

  if (normTool === "work_signal" && normOp === "propose_split") {
    if (flatSummary) return flatSummary;
    const rawChildren = Array.isArray(args?.children)
      ? args.children
      : Array.isArray(argsPayloadRec?.children)
        ? argsPayloadRec.children
        : undefined;
    if (rawChildren && rawChildren.length > 0) {
      return `${rawChildren.length} 个子事项`;
    }
  }

  if (verdictLabel) {
    return flatSummary ? `${verdictLabel} · ${flatSummary}` : verdictLabel;
  }
  if (targetStageLabel) {
    const detail =
      normTool === "work_mutate" && normOp === "transition"
        ? (singleWorkTitle ?? knownWorkTitle ?? flatSummary)
        : flatSummary;
    return detail ? `→ ${targetStageLabel} · ${detail}` : `→ ${targetStageLabel}`;
  }
  if (flatTitle && flatPath && flatTitle !== flatPath) {
    return `${flatTitle} (${flatPath})`;
  }
  if (flatTitle) return flatTitle;
  if (flatPath) return flatPath;
  if (flatSummary) return flatSummary;
  if (flatTargetId) return shortOpaqueId(flatTargetId, 16);
  if (effectiveWorkId) return shortOpaqueId(effectiveWorkId, 16);
  return undefined;
}

function WorkL2EnvelopeCompactView({
  envelope,
  onOpenFile,
}: {
  envelope: WorkArtifactL2Envelope;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  if (isSpecBriefEnvelope(envelope)) {
    const tierLabel = envelope.sizingTier
      ? formatSizingTierLabel(envelope.sizingTier)
      : undefined;
    return (
      <div className="tool-work-l2-brief" data-testid="tool-work-l2-brief">
        <div className="tool-metis-kv-strip mono">
          <span className="tool-metis-inline-tag">方案摘要</span>
          {tierLabel && (
            <span>
              <span className="tool-metis-kv-k">体量</span> {tierLabel}
            </span>
          )}
          {envelope.keyDecisions.length > 0 && (
            <span>
              <span className="tool-metis-kv-k">决策</span>{" "}
              {envelope.keyDecisions.length} 项
            </span>
          )}
          {envelope.slices && envelope.slices.length > 0 && (
            <span>
              <span className="tool-metis-kv-k">切片</span>{" "}
              {envelope.slices.length} 组
            </span>
          )}
          {envelope.affectedModules.length > 0 && (
            <span>
              <span className="tool-metis-kv-k">模块</span>{" "}
              {envelope.affectedModules.length} 个
            </span>
          )}
        </div>
        <div className="tool-metis-desc">{envelope.goal}</div>
        {envelope.keyDecisions.length > 0 && (
          <div className="tool-work-checklist">
            {envelope.keyDecisions.slice(0, 3).map((d, i) => (
              <div key={`${d.topic}-${i}`} className="tool-work-check-row">
                <span className="tool-metis-kv-k">{d.topic}：</span>
                <span>{d.decision}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (isDeliveryBriefEnvelope(envelope)) {
    const passedCount = envelope.verifications.filter((v) => v.passed).length;
    const totalVerifs = envelope.verifications.length;
    const unverifiedCount = envelope.verifications.filter(
      (v) => v.unverifiedClaim === true,
    ).length;
    return (
      <div className="tool-work-l2-brief" data-testid="tool-work-l2-brief">
        <div className="tool-metis-kv-strip mono">
          <span className="tool-metis-inline-tag">交付摘要</span>
          {envelope.filesChanged > 0 && (
            <span>
              {envelope.filesChanged} 个文件
              {(envelope.insertions > 0 || envelope.deletions > 0) && (
                <>
                  {" "}
                  +{envelope.insertions} -{envelope.deletions}
                </>
              )}
            </span>
          )}
          {envelope.cohorts.length > 0 && (
            <span>
              <span className="tool-metis-kv-k">批次</span>{" "}
              {envelope.cohorts.length} 组
            </span>
          )}
          {totalVerifs > 0 && (
            <span
              className={`tool-metis-status-text ${passedCount === totalVerifs && unverifiedCount === 0 ? "is-done" : "is-error"}`}
            >
              验证 {passedCount}/{totalVerifs} 通过
            </span>
          )}
          {unverifiedCount > 0 && (
            <span className="tool-metis-status-text is-error">
              未观测实证 {unverifiedCount}
            </span>
          )}
        </div>
        {envelope.cohorts.length > 0 && (
          <div className="tool-work-checklist">
            {envelope.cohorts.slice(0, 4).map((c, i) => (
              <div key={`${c.title}-${i}`} className="tool-work-check-row">
                {c.sliceId && (
                  <span className="tool-metis-inline-tag mono">
                    #{c.sliceId}
                  </span>
                )}
                <span className="tool-metis-roster-key">{c.title}</span>
                <span className="tool-metis-kv-k">·</span>
                <span>{c.intent}</span>
              </div>
            ))}
          </div>
        )}
        {envelope.verifications.length > 0 && (
          <div className="tool-work-checklist mono">
            {envelope.verifications.slice(0, 4).map((v, i) => (
              <div key={`${v.command}-${i}`} className="tool-work-check-row">
                <span
                  className={`tool-metis-status-text ${v.passed && !v.unverifiedClaim ? "is-done" : "is-error"}`}
                >
                  {v.passed ? "✓" : "✕"}
                </span>
                <span>{v.command}</span>
                {v.unverifiedClaim === true && (
                  <span className="tool-metis-status-text is-error">
                    未观测实证
                  </span>
                )}
                {v.summary && (
                  <span className="tool-metis-kv-k">· {v.summary}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (isReviewBriefEnvelope(envelope)) {
    const verdictLabel =
      WORK_VERDICT_LABEL[envelope.verdict] ?? envelope.verdict;
    const verdictTone =
      envelope.verdict === "approved"
        ? "is-done"
        : envelope.verdict === "changes_requested"
          ? "is-error"
          : "is-waiting";
    return (
      <div className="tool-work-l2-brief" data-testid="tool-work-l2-brief">
        <div className="tool-metis-kv-strip mono">
          <span className="tool-metis-inline-tag">审查结论</span>
          <span className={`tool-metis-status-text ${verdictTone}`}>
            {verdictLabel}
          </span>
          <span>
            <span className="tool-metis-kv-k">严重</span>{" "}
            {envelope.counts.critical}
            {" · "}
            <span className="tool-metis-kv-k">重要</span> {envelope.counts.major}
            {" · "}
            <span className="tool-metis-kv-k">轻微</span> {envelope.counts.minor}
          </span>
          {envelope.criteriaMatrix.length > 0 && (
            <span>
              <span className="tool-metis-kv-k">验收项</span>{" "}
              {
                envelope.criteriaMatrix.filter((c) => c.status === "verified")
                  .length
              }
              /{envelope.criteriaMatrix.length}
            </span>
          )}
        </div>
        {envelope.findings.length > 0 && (
          <div className="tool-work-checklist">
            {envelope.findings.slice(0, 4).map((f, i) => (
              <div key={`${f.title}-${i}`} className="tool-work-check-row">
                <span
                  className={`tool-metis-inline-tag ${f.severity === "critical" || f.severity === "major" ? "is-warn" : ""}`}
                >
                  {f.severity === "critical"
                    ? "严重"
                    : f.severity === "major"
                      ? "重要"
                      : "轻微"}
                </span>
                {f.violatedRef && (
                  <span className="tool-metis-inline-tag is-warn mono">
                    违反 {f.violatedRef}
                  </span>
                )}
                <span>{f.title}</span>
                {f.location &&
                  (() => {
                    const trimmedLoc = f.location.trim();
                    const parsedUri = parseMetisArtifactUri(trimmedLoc);
                    const parsedLocation = parsedUri
                      ? { rawPath: trimmedLoc }
                      : !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmedLoc)
                        ? parseInlineCodeFileRef(trimmedLoc)
                        : null;
                    if (parsedLocation && onOpenFile) {
                      return (
                        <button
                          type="button"
                          className="tool-inline-file-link mono"
                          data-testid="tool-file-link"
                          data-file-ref={f.location}
                          title={f.location}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenFile(parsedLocation);
                          }}
                        >
                          {parsedUri
                            ? formatWorkArtifactRefActionLabel(trimmedLoc)
                            : f.location}
                        </button>
                      );
                    }
                    return (
                      <span className="tool-metis-roster-meta mono">
                        {f.location}
                      </span>
                    );
                  })()}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (isResearchBriefEnvelope(envelope)) {
    return (
      <div className="tool-work-l2-brief" data-testid="tool-work-l2-brief">
        <div className="tool-metis-kv-strip mono">
          <span className="tool-metis-inline-tag">调研简报</span>
          {envelope.findings.length > 0 && (
            <span>
              <span className="tool-metis-kv-k">证据</span>{" "}
              {envelope.findings.length} 条
            </span>
          )}
        </div>
        <div className="tool-metis-desc">{envelope.conclusion}</div>
        {envelope.findings.length > 0 && (
          <div className="tool-work-checklist">
            {envelope.findings.slice(0, 3).map((f, i) => (
              <div key={`${f.claim}-${i}`} className="tool-work-check-row">
                <span className="tool-metis-inline-tag">
                  {f.confidence === "high"
                    ? "高"
                    : f.confidence === "medium"
                      ? "中"
                      : "低"}
                </span>
                <span>{f.claim}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (isDecisionBriefEnvelope(envelope)) {
    return (
      <div className="tool-work-l2-brief" data-testid="tool-work-l2-brief">
        <div className="tool-metis-kv-strip mono">
          <span className="tool-metis-inline-tag">决策记录</span>
          {envelope.consequences.length > 0 && (
            <span>
              <span className="tool-metis-kv-k">影响</span>{" "}
              {envelope.consequences.length} 项
            </span>
          )}
          {envelope.alternatives && envelope.alternatives.length > 0 && (
            <span>
              <span className="tool-metis-kv-k">弃选</span>{" "}
              {envelope.alternatives.length} 项
            </span>
          )}
        </div>
        <div className="tool-metis-desc">{envelope.decision}</div>
      </div>
    );
  }

  return null;
}

export interface MetisWorkCardProps
  extends Omit<ToolCardCommonProps, "resolvedKind"> {
  readonly onOpenWork?: (workId: string) => void;
  readonly knownWorksById?: ReadonlyMap<string, KnownWorkMeta>;
  readonly boundWorkId?: string;
}

export function MetisWorkCard({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
  onOpenWork,
  knownWorksById,
  boundWorkId,
}: MetisWorkCardProps) {
  const data = useMemo(() => extractBuiltinMcpCardData(tool), [tool]);
  const { toolName, args, resultObj, resultText, errorMessage, truncated } = data;

  const op = asStr(args?.op);
  const normOp = op?.trim().toLowerCase();
  const actionVerb = resolveWorkOpVerb(toolName, op, args);
  const argsPayloadRec = asRec(args?.payload);
  const eventRec = asRec(resultObj?.event);
  const eventPayloadRec = asRec(eventRec?.payload);

  const workList = useMemo(() => {
    const rawArr = Array.isArray(resultObj?.works)
      ? resultObj.works
      : Array.isArray(resultObj?.frontier)
        ? resultObj.frontier
        : Array.isArray(resultObj?.items)
          ? resultObj.items
          : undefined;
    if (!rawArr) return undefined;
    const rows: Array<{
      readonly id: string;
      readonly title: string;
      readonly status?: string;
      readonly priority?: string;
    }> = [];
    for (const item of rawArr) {
      const rec = asRec(item);
      if (!rec) continue;
      const workRec = asRec(rec.work) ?? rec;
      const id = asStr(workRec.id) ?? asStr(rec.workId) ?? "";
      const title = asStr(workRec.title) ?? asStr(rec.title) ?? id;
      if (!title) continue;
      const status = asStr(workRec.status) ?? asStr(rec.status);
      const priority = asStr(workRec.priority);
      rows.push({
        id: id || title,
        title,
        ...(status ? { status } : {}),
        ...(priority ? { priority } : {}),
      });
    }
    return rows;
  }, [resultObj]);

  const singleWork = asRec(resultObj?.work);
  const progressRec = asRec(resultObj?.progress);
  const progressTotal =
    typeof progressRec?.total === "number" && Number.isFinite(progressRec.total)
      ? progressRec.total
      : 0;
  const progressDone =
    typeof progressRec?.done === "number" && Number.isFinite(progressRec.done)
      ? progressRec.done
      : 0;

  const recallHits = useMemo(() => {
    if (!Array.isArray(resultObj?.hits)) return undefined;
    const hits: Array<{
      readonly id: string;
      readonly workId?: string;
      readonly title: string;
      readonly source?: string;
      readonly snippet?: string;
      readonly freshness?: string;
    }> = [];
    for (const item of resultObj.hits) {
      const rec = asRec(item);
      if (!rec) continue;
      const workId = asStr(rec.workId);
      const id = asStr(rec.id) ?? workId ?? String(hits.length);
      const title = asStr(rec.title) ?? workId ?? "记忆条目";
      const source = asStr(rec.source);
      const snippet = asStr(rec.snippet) ?? asStr(rec.summary);
      const freshness = asStr(rec.freshness);
      hits.push({
        id,
        ...(workId ? { workId } : {}),
        title,
        ...(source ? { source } : {}),
        ...(snippet ? { snippet } : {}),
        ...(freshness ? { freshness } : {}),
      });
    }
    return hits;
  }, [resultObj]);

  const edgesList = useMemo(() => {
    const rawList: BuiltinMcpRec[] = [];
    if (Array.isArray(resultObj?.edges)) {
      for (const item of resultObj.edges) {
        const rec = asRec(item);
        if (rec) rawList.push(rec);
      }
    } else if (asRec(resultObj?.edge)) {
      rawList.push(asRec(resultObj?.edge)!);
    }
    const out: Array<{
      readonly fromId: string;
      readonly toId: string;
      readonly kind: string;
      readonly reason?: string;
    }> = [];
    for (const rec of rawList) {
      const fromId = asStr(rec.fromId) ?? asStr(rec.from_id);
      const toId = asStr(rec.toId) ?? asStr(rec.to_id);
      if (!fromId || !toId) continue;
      const kind = asStr(rec.kind) ?? "relates_to";
      const reason = asStr(rec.reason);
      out.push({
        fromId,
        toId,
        kind,
        ...(reason ? { reason } : {}),
      });
    }
    return out.length > 0 ? out : undefined;
  }, [resultObj]);

  const showArtifacts = useMemo(() => {
    if (!Array.isArray(resultObj?.artifacts)) return undefined;
    const rows: Array<{
      readonly id: string;
      readonly kind?: string;
      readonly title: string;
      readonly freshness?: string;
      readonly filePath?: string;
    }> = [];
    for (const item of resultObj.artifacts) {
      const rec = asRec(item);
      if (!rec) continue;
      const id = asStr(rec.id) ?? String(rows.length);
      const title = asStr(rec.title) ?? id;
      const kind = asStr(rec.kind);
      const freshness = asStr(rec.freshness);
      const filePath = resolveWorkArtifactFilePath(rec);
      rows.push({
        id,
        title,
        ...(kind ? { kind } : {}),
        ...(freshness ? { freshness } : {}),
        ...(filePath ? { filePath } : {}),
      });
    }
    return rows.length > 0 ? rows : undefined;
  }, [resultObj]);

  const showRuns = useMemo(() => {
    if (!Array.isArray(resultObj?.runs)) return undefined;
    const rows: Array<{
      readonly id: string;
      readonly status?: string;
      readonly stage?: string;
      readonly stopReason?: string;
      readonly summary?: string;
    }> = [];
    for (const item of resultObj.runs) {
      const rec = asRec(item);
      if (!rec) continue;
      const id = asStr(rec.id);
      if (!id) continue;
      const status = asStr(rec.status);
      const stage = asStr(rec.stage);
      const stopReason = asStr(rec.stopReason);
      const summary = asStr(rec.summary);
      rows.push({
        id,
        ...(status ? { status } : {}),
        ...(stage ? { stage } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(summary ? { summary } : {}),
      });
    }
    return rows.length > 0 ? rows : undefined;
  }, [resultObj]);

  const unlockedWorks = useMemo(() => {
    if (!Array.isArray(resultObj?.unlockedWorks)) return undefined;
    const rows: Array<{
      readonly id: string;
      readonly title: string;
      readonly status?: string;
    }> = [];
    for (const item of resultObj.unlockedWorks) {
      const rec = asRec(item);
      if (!rec) continue;
      const id = asStr(rec.id);
      const title = asStr(rec.title) ?? id;
      if (!id || !title) continue;
      const status = asStr(rec.status);
      rows.push({
        id,
        title,
        ...(status ? { status } : {}),
      });
    }
    return rows.length > 0 ? rows : undefined;
  }, [resultObj]);

  const splitChildren = useMemo(() => {
    if (toolName !== "work_signal" || normOp !== "propose_split") return undefined;
    const raw = Array.isArray(args?.children)
      ? args.children
      : Array.isArray(eventPayloadRec?.children)
        ? eventPayloadRec.children
        : Array.isArray(argsPayloadRec?.children)
          ? argsPayloadRec.children
          : undefined;
    if (!raw || raw.length === 0) return undefined;
    const rows: Array<{
      readonly title: string;
      readonly boundaryReason?: string;
      readonly expectedOutputsCount: number;
      readonly dependsOn: readonly string[];
    }> = [];
    for (const item of raw) {
      const rec = asRec(item);
      if (!rec) continue;
      const title = asStr(rec.title);
      if (!title) continue;
      const boundaryReason = asStr(rec.boundaryReason);
      const expectedOutputsCount = Array.isArray(rec.expectedOutputs)
        ? rec.expectedOutputs.length
        : 0;
      const dependsOn = Array.isArray(rec.dependsOn)
        ? rec.dependsOn
            .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            .map((d) => d.trim())
        : [];
      rows.push({
        title,
        ...(boundaryReason ? { boundaryReason } : {}),
        expectedOutputsCount,
        dependsOn,
      });
    }
    return rows.length > 0 ? rows : undefined;
  }, [toolName, normOp, args, argsPayloadRec, eventPayloadRec]);

  const updateSpecInfo = useMemo(() => {
    if (toolName !== "work_signal" || normOp !== "update_spec") return undefined;
    const rawUpdated = Array.isArray(eventPayloadRec?.updatedFields)
      ? eventPayloadRec.updatedFields.filter(
          (f): f is string => typeof f === "string" && f.trim().length > 0,
        )
      : [];
    const livingSpec =
      asStr(args?.livingSpec) ??
      asStr(argsPayloadRec?.livingSpec) ??
      asStr(singleWork?.livingSpec);
    const rawAcceptance = Array.isArray(args?.acceptance)
      ? args.acceptance
      : Array.isArray(argsPayloadRec?.acceptance)
        ? argsPayloadRec.acceptance
        : Array.isArray(singleWork?.acceptance)
          ? singleWork.acceptance
          : undefined;
    const acceptance = rawAcceptance
      ? rawAcceptance
          .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
          .map((a) => a.trim())
      : undefined;
    const rawOutputs = Array.isArray(args?.expectedOutputs)
      ? args.expectedOutputs
      : Array.isArray(argsPayloadRec?.expectedOutputs)
        ? argsPayloadRec.expectedOutputs
        : Array.isArray(singleWork?.expectedOutputs)
          ? singleWork.expectedOutputs
          : undefined;
    const expectedOutputs: Array<{ readonly title: string; readonly path?: string }> = [];
    if (rawOutputs) {
      for (const item of rawOutputs) {
        const rec = asRec(item);
        if (!rec) continue;
        const title = asStr(rec.title) ?? asStr(rec.path);
        if (!title) continue;
        const path = sanitizeWorkArtifactPathCandidate(asStr(rec.path));
        expectedOutputs.push({ title, ...(path ? { path } : {}) });
      }
    }
    const fields =
      rawUpdated.length > 0
        ? rawUpdated
        : [
            ...(livingSpec ? ["livingSpec"] : []),
            ...(acceptance && acceptance.length > 0 ? ["acceptance"] : []),
            ...(expectedOutputs.length > 0 ? ["expectedOutputs"] : []),
          ];
    if (
      fields.length === 0 &&
      !livingSpec &&
      (!acceptance || acceptance.length === 0) &&
      expectedOutputs.length === 0
    ) {
      return undefined;
    }
    return {
      fields,
      livingSpec,
      acceptance,
      expectedOutputs: expectedOutputs.length > 0 ? expectedOutputs : undefined,
    };
  }, [toolName, normOp, args, argsPayloadRec, eventPayloadRec, singleWork]);

  const countsMap = asRec(resultObj?.counts);
  const removedEdge =
    asBool(resultObj?.removed) === true &&
    (asStr(resultObj?.fromId) || asStr(resultObj?.toId))
      ? {
          fromId: asStr(resultObj?.fromId),
          kind: asStr(resultObj?.kind) ?? "relates_to",
          toId: asStr(resultObj?.toId),
        }
      : undefined;
  const createDeduplicated =
    toolName === "work_mutate" &&
    normOp === "create" &&
    asStr(resultObj?.action)?.toLowerCase() === "deduplicated";

  // Normalize flat L1 `work_recall(artifact, layer="l1")` object as `artifactRec`
  const artifactRec =
    asRec(resultObj?.artifact) ??
    (resultObj && asStr(resultObj.id)?.startsWith("art_")
      ? resultObj
      : undefined);
  const artifactFilePath = resolveWorkArtifactFilePath(artifactRec, args);
  const artifactL2Raw =
    asRec(artifactRec?.l2Detail) ??
    asRec(args?.l2) ??
    asRec(args?.l2Detail) ??
    asRec(argsPayloadRec?.l2);
  const parsedL2Envelope = useMemo(
    () => (artifactL2Raw ? parseWorkArtifactL2Envelope(artifactL2Raw) : null),
    [artifactL2Raw],
  );
  const remainingL2Record = useMemo(() => {
    if (!artifactL2Raw || parsedL2Envelope) return undefined;
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(artifactL2Raw)) {
      if (
        k === "summary" ||
        k === "path" ||
        k === "relativePath" ||
        k === "verdict" ||
        k === "envelopeKind" ||
        v === undefined ||
        v === null
      ) {
        continue;
      }
      out[k] = v;
      count += 1;
    }
    return count > 0 ? out : undefined;
  }, [artifactL2Raw, parsedL2Envelope]);

  const casRec = asRec(resultObj?.cas);
  const casContent =
    typeof casRec?.content === "string" && casRec.content.length > 0
      ? casRec.content
      : undefined;
  const casTruncated = casRec?.truncated === true;

  const runRec =
    toolName === "work_recall" && normOp === "run"
      ? asRec(resultObj?.run)
      : undefined;

  const eventRecSummary = eventRec ? extractWorkEventSummary(eventRec) : undefined;
  const eventsArr =
    toolName === "work_recall" && Array.isArray(resultObj?.events)
      ? resultObj.events
          .map((e) => asRec(e))
          .filter((e): e is BuiltinMcpRec => Boolean(e))
      : undefined;

  const headerSubject = extractWorkCardHeaderSubject({
    toolName,
    op,
    args,
    resultObj,
    singleWork,
    artifactRec,
    eventRecSummary,
    knownWorksById,
    boundWorkId,
  });

  // Short-receipt signals (`stage_ready`, `needs_input`, `report_blocker`, V1 signals):
  // Only expand when there is meaningful extra structure beyond the header (no `signal.*` echo!).
  const isReceiptSignalOp =
    toolName === "work_signal" &&
    normOp !== "report_artifact" &&
    normOp !== "propose_split" &&
    normOp !== "update_spec";
  const signalFromStage = asStr(eventPayloadRec?.fromStage);
  const signalTargetStage =
    asStr(args?.targetStage) ??
    asStr(argsPayloadRec?.targetStage) ??
    asStr(eventPayloadRec?.targetStage);
  const signalBlockerWorkId =
    asStr(args?.blockerWorkId) ??
    asStr(argsPayloadRec?.blockerWorkId) ??
    asStr(eventPayloadRec?.blockerWorkId);
  const signalDetailSummary =
    asStr(args?.summary) ??
    asStr(argsPayloadRec?.summary) ??
    eventRecSummary;
  const signalHasLongSummary = Boolean(
    signalDetailSummary &&
      (signalDetailSummary.length > 72 || signalDetailSummary.includes("\n")),
  );
  const signalHasStageDiff = Boolean(
    signalFromStage && signalTargetStage && signalFromStage !== signalTargetStage,
  );
  const hasSignalExtraDetail = Boolean(
    isReceiptSignalOp &&
      (signalHasLongSummary || signalBlockerWorkId || signalHasStageDiff),
  );
  const isSuppressedShortReceiptSignal = Boolean(
    isReceiptSignalOp && !errorMessage && !hasSignalExtraDetail && (eventRec || resultObj),
  );

  // Extract singleWork subfields for `work_query(show | graph)` and `work_mutate`
  const workAcceptance = useMemo(() => {
    if (updateSpecInfo?.acceptance) return updateSpecInfo.acceptance;
    if (!Array.isArray(singleWork?.acceptance)) return undefined;
    const list = singleWork.acceptance
      .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      .map((a) => a.trim());
    return list.length > 0 ? list : undefined;
  }, [singleWork, updateSpecInfo]);

  const workExpectedOutputs = useMemo(() => {
    if (updateSpecInfo?.expectedOutputs) return updateSpecInfo.expectedOutputs;
    if (!Array.isArray(singleWork?.expectedOutputs)) return undefined;
    const list: Array<{ readonly title: string; readonly path?: string }> = [];
    for (const item of singleWork.expectedOutputs) {
      const rec = asRec(item);
      if (!rec) continue;
      const title = asStr(rec.title) ?? asStr(rec.path);
      if (!title) continue;
      const path = sanitizeWorkArtifactPathCandidate(asStr(rec.path));
      list.push({ title, ...(path ? { path } : {}) });
    }
    return list.length > 0 ? list : undefined;
  }, [singleWork, updateSpecInfo]);

  const artifactVerdict = (
    asStr(args?.verdict) ??
    asStr(argsPayloadRec?.verdict) ??
    asStr(artifactL2Raw?.verdict) ??
    asStr(eventPayloadRec?.verdict) ??
    ""
  )
    .trim()
    .toLowerCase();

  const showArtifactCard = Boolean(
    artifactRec ||
      (toolName === "work_signal" &&
        normOp === "report_artifact" &&
        (artifactFilePath || parsedL2Envelope || remainingL2Record || artifactVerdict)),
  );

  const headerMetric = (() => {
    if (errorMessage) return null;
    if (workList !== undefined) return `${workList.length} 项`;
    if (recallHits !== undefined) return `${recallHits.length} 条记忆`;
    if (eventsArr !== undefined) return `${eventsArr.length} 条事件`;
    if (toolName === "work_query" && normOp === "graph") {
      const count = Array.isArray(resultObj?.edges) ? resultObj.edges.length : 0;
      return `${count} 条关联`;
    }
    if (splitChildren && splitChildren.length > 0) {
      return `${splitChildren.length} 个子事项`;
    }
    if (unlockedWorks && unlockedWorks.length > 0) {
      return `已解锁 ${unlockedWorks.length} 项`;
    }
    if (createDeduplicated) return "复用既有事项";
    if (removedEdge) return "已解除关联";
    if (singleWork && asStr(singleWork.status)) {
      const st = lookupWorkStatusLabel(asStr(singleWork.status));
      const base = st?.label ?? asStr(singleWork.status)!;
      return progressTotal > 0 ? `${base} · ${progressDone}/${progressTotal}` : base;
    }
    if (countsMap) {
      let sum = 0;
      for (const v of Object.values(countsMap)) {
        if (typeof v === "number" && Number.isFinite(v)) sum += v;
      }
      return sum > 0 ? `共 ${sum} 项` : null;
    }
    return null;
  })();

  const renderWorkLink = (
    workId: string | undefined,
    label?: string,
    linkOpts?: { readonly mono?: boolean; readonly maxLen?: number },
  ): ReactNode => {
    const cleanId = workId?.trim();
    if (!cleanId) return null;
    const displayText =
      label?.trim() ||
      knownWorksById?.get(cleanId)?.title ||
      shortOpaqueId(cleanId, linkOpts?.maxLen ?? 16) ||
      cleanId;
    if (onOpenWork && cleanId.startsWith("wrk_")) {
      return (
        <button
          type="button"
          className={`tool-work-link${linkOpts?.mono ? " mono" : ""}`}
          data-testid="tool-work-link"
          data-work-id={cleanId}
          title={`查看事项 ${cleanId}`}
          onClick={(e) => {
            e.stopPropagation();
            onOpenWork(cleanId);
          }}
        >
          {displayText}
        </button>
      );
    }
    return (
      <span className={linkOpts?.mono ? "mono" : undefined} title={cleanId}>
        {displayText}
      </span>
    );
  };

  const renderedStructured = Boolean(
    workList !== undefined ||
      recallHits !== undefined ||
      singleWork ||
      countsMap ||
      edgesList ||
      removedEdge ||
      showArtifactCard ||
      casContent ||
      runRec ||
      eventsArr !== undefined ||
      splitChildren ||
      updateSpecInfo ||
      unlockedWorks ||
      hasSignalExtraDetail,
  );

  const hasDetail = isSuppressedShortReceiptSignal
    ? false
    : Boolean(
        errorMessage ||
          renderedStructured ||
          resultText ||
          (args && Object.keys(args).length > 0 && tool.status === "running" && !isReceiptSignalOp),
      );

  const artifactL1Summary = asStr(artifactRec?.l1Summary);
  const showArtifactL1Summary = Boolean(
    artifactL1Summary &&
      artifactL1Summary !== headerSubject &&
      !headerSubject?.includes(artifactL1Summary) &&
      (!parsedL2Envelope ||
        (isSpecBriefEnvelope(parsedL2Envelope) &&
          artifactL1Summary !== parsedL2Envelope.goal)),
  );

  const workSizingTier = parseWorkSizingTier(singleWork?.sizingTier);
  const workAutonomy = asStr(singleWork?.autonomy);
  const workCadence = asStr(singleWork?.cadence);
  const workProjectKey = asStr(singleWork?.projectKey);
  const workRevision =
    typeof singleWork?.revision === "number" && Number.isFinite(singleWork.revision)
      ? singleWork.revision
      : undefined;
  const workLivingSpec = updateSpecInfo?.livingSpec ?? asStr(singleWork?.livingSpec);
  const workSummaryText = asStr(singleWork?.summary) ?? asStr(singleWork?.description);
  const splitValidationValid = asBool(asRec(resultObj?.validation)?.valid);

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-metis-mcp tool-intent-work"
      bodyClassName="tool-spine-indent tool-metis-mcp-body"
      testId="tool-card-work"
      dataToolKind="mcp"
      dataStatus={errorMessage ? "error" : tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={errorMessage ? "error" : tool.status} />
            <Layers
              size={12}
              className={`tool-kind-icon ${tool.status === "error" || errorMessage ? "tone-error" : "tone-mcp"}`}
              aria-hidden="true"
            />
            <span className="tool-verb">{actionVerb}</span>
            {headerSubject && (
              <span className="tool-metis-subject" title={headerSubject}>
                {headerSubject}
              </span>
            )}
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {headerMetric && (
              <span className="tool-inline-metric">{headerMetric}</span>
            )}
            {(tool.status === "error" || Boolean(errorMessage)) && (
              <span className="tool-exit-inline">ERR</span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {errorMessage && (
        <div className="tool-metis-error-row" role="alert">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      {workList !== undefined &&
        (workList.length > 0 ? (
          <div className="tool-metis-roster" data-testid="tool-work-list">
            {workList.slice(0, 24).map((item) => {
              const st = lookupWorkStatusLabel(item.status);
              const isLinkable = Boolean(onOpenWork && item.id.startsWith("wrk_"));
              return (
                <div key={item.id} className="tool-metis-roster-row">
                  <span className="tool-metis-roster-main">
                    {st ? (
                      <WorkStatusMark
                        status={st.status}
                        size={12}
                        pulse={false}
                        decorative
                      />
                    ) : (
                      <span
                        className="tool-micro-dot is-done"
                        aria-hidden="true"
                      />
                    )}
                    {isLinkable ? (
                      <button
                        type="button"
                        className="tool-work-link tool-metis-roster-title"
                        data-testid="tool-work-link"
                        data-work-id={item.id}
                        title={item.title}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenWork?.(item.id);
                        }}
                      >
                        {item.title}
                      </button>
                    ) : (
                      <span
                        className="tool-metis-roster-title"
                        title={item.title}
                      >
                        {item.title}
                      </span>
                    )}
                    <span className="tool-metis-roster-meta mono">
                      {shortOpaqueId(item.id, 12)}
                    </span>
                  </span>
                  <span className="tool-metis-roster-right mono">
                    {st ? (
                      <span className={`tool-metis-status-text is-${st.tone}`}>
                        {st.label}
                      </span>
                    ) : item.status ? (
                      <span className="tool-metis-status-text is-muted">
                        {item.status}
                      </span>
                    ) : null}
                  </span>
                </div>
              );
            })}
            {workList.length > 24 && (
              <div className="tool-inline-hint">
                仅展示前 24 项（共 {workList.length} 项）
              </div>
            )}
          </div>
        ) : (
          <div className="tool-empty-note">暂无匹配事项</div>
        ))}

      {updateSpecInfo && (
        <div className="tool-metis-kv-strip" data-testid="tool-work-update-spec">
          <span className="tool-metis-kv-k">已更新</span>
          <span>
            {updateSpecInfo.fields
              .map((f) => {
                const label = WORK_SPEC_FIELD_LABEL[f] ?? f;
                if (f === "acceptance" && updateSpecInfo.acceptance) {
                  return `${label} ${updateSpecInfo.acceptance.length} 条`;
                }
                if (f === "expectedOutputs" && updateSpecInfo.expectedOutputs) {
                  return `${label} ${updateSpecInfo.expectedOutputs.length} 项`;
                }
                return label;
              })
              .join(" · ")}
          </span>
        </div>
      )}

      {singleWork && (
        <div className="tool-metis-section" data-testid="tool-work-detail">
          <div className="tool-metis-kv-strip mono">
            {asStr(singleWork.id) && (
              <span>
                {renderWorkLink(
                  asStr(singleWork.id),
                  `#${shortOpaqueId(asStr(singleWork.id), 16)}`,
                  { mono: true },
                )}
              </span>
            )}
            {asStr(singleWork.status) &&
              (() => {
                const rawStatus = asStr(singleWork.status)!;
                const st = lookupWorkStatusLabel(rawStatus);
                return (
                  <span className="tool-metis-status-inline">
                    {st && (
                      <WorkStatusMark
                        status={st.status}
                        size={12}
                        pulse={false}
                        decorative
                      />
                    )}
                    <span
                      className={`tool-metis-status-text is-${st?.tone ?? "muted"}`}
                    >
                      {st?.label ?? rawStatus}
                    </span>
                  </span>
                );
              })()}
            {createDeduplicated && (
              <span className="tool-metis-inline-tag">复用既有事项</span>
            )}
            {workSizingTier && (
              <span>
                <span className="tool-metis-kv-k">体量</span>{" "}
                {formatSizingTierLabel(workSizingTier)}
              </span>
            )}
            {workAutonomy && (
              <span>
                <span className="tool-metis-kv-k">推进</span>{" "}
                {WORK_AUTONOMY_LABEL[
                  workAutonomy as keyof typeof WORK_AUTONOMY_LABEL
                ] ?? workAutonomy}
              </span>
            )}
            {workCadence && (
              <span>
                <span className="tool-metis-kv-k">节律</span>{" "}
                {WORK_CADENCE_LABEL[
                  workCadence as keyof typeof WORK_CADENCE_LABEL
                ] ?? workCadence}
              </span>
            )}
            {workProjectKey && (
              <span>
                <span className="tool-metis-kv-k">项目</span> {workProjectKey}
              </span>
            )}
            {workRevision !== undefined && (
              <span className="tool-metis-kv-k">v{workRevision}</span>
            )}
            {progressTotal > 0 && (
              <span>
                <span className="tool-metis-kv-k">子事项</span> {progressDone}/
                {progressTotal}
              </span>
            )}
            {asStr(singleWork.priority) && (
              <span>
                <span className="tool-metis-kv-k">优先级</span>{" "}
                {asStr(singleWork.priority)}
              </span>
            )}
          </div>
          {workSummaryText && (
            <div className="tool-metis-desc">{workSummaryText}</div>
          )}
          {workLivingSpec && (
            <div className="tool-work-spec-preview" data-testid="tool-work-living-spec">
              <MarkdownBody
                content={truncateWorkPreviewText(workLivingSpec, 900)}
                compact
                onOpenFile={onOpenFile}
              />
            </div>
          )}
        </div>
      )}

      {!singleWork && updateSpecInfo?.livingSpec && (
        <div className="tool-work-spec-preview" data-testid="tool-work-living-spec">
          <MarkdownBody
            content={truncateWorkPreviewText(updateSpecInfo.livingSpec, 900)}
            compact
            onOpenFile={onOpenFile}
          />
        </div>
      )}

      {workAcceptance && workAcceptance.length > 0 && (
        <div className="tool-metis-section" data-testid="tool-work-acceptance">
          <div className="tool-metis-kv-k mono">
            验收标准 ({workAcceptance.length})
          </div>
          <div className="tool-work-checklist">
            {workAcceptance.slice(0, 6).map((criterion, idx) => (
              <div key={idx} className="tool-work-check-row">
                <span className="tool-metis-kv-k mono tnum">{idx + 1}.</span>
                <span>{criterion}</span>
              </div>
            ))}
            {workAcceptance.length > 6 && (
              <div className="tool-inline-hint">
                其余 {workAcceptance.length - 6} 条验收标准
              </div>
            )}
          </div>
        </div>
      )}

      {workExpectedOutputs && workExpectedOutputs.length > 0 && (
        <div
          className="tool-metis-section"
          data-testid="tool-work-expected-outputs"
        >
          <div className="tool-metis-kv-k mono">
            预期产出 ({workExpectedOutputs.length})
          </div>
          <div className="tool-work-checklist">
            {workExpectedOutputs.slice(0, 6).map((out, idx) => (
              <div key={`${out.title}-${idx}`} className="tool-work-check-row">
                <span>{out.title}</span>
                {out.path &&
                  (onOpenFile ? (
                    <button
                      type="button"
                      className="tool-inline-file-link mono"
                      data-testid="tool-file-link"
                      data-file-ref={out.path}
                      title={out.path}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenFile({ rawPath: out.path! });
                      }}
                    >
                      {formatWorkArtifactRefActionLabel(out.path)}
                    </button>
                  ) : (
                    <span className="tool-metis-roster-meta mono">
                      {out.path}
                    </span>
                  ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {edgesList && (
        <div className="tool-metis-roster" data-testid="tool-work-edges">
          {edgesList.slice(0, 16).map((edge, idx) => (
            <div
              key={`${edge.fromId}-${edge.kind}-${edge.toId}-${idx}`}
              className="tool-work-edge-row"
            >
              {renderWorkLink(
                edge.fromId,
                knownWorksById?.get(edge.fromId)?.title ??
                  shortOpaqueId(edge.fromId, 14),
                { mono: !knownWorksById?.has(edge.fromId) },
              )}
              <span className="tool-metis-inline-tag">
                —{formatWorkEdgeKindLabel(edge.kind)}→
              </span>
              {renderWorkLink(
                edge.toId,
                knownWorksById?.get(edge.toId)?.title ??
                  shortOpaqueId(edge.toId, 14),
                { mono: !knownWorksById?.has(edge.toId) },
              )}
              {edge.reason && (
                <span className="tool-metis-roster-meta" title={edge.reason}>
                  · {edge.reason}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {removedEdge && (
        <div className="tool-work-edge-row">
          <span className="tool-metis-kv-k">已解除关联</span>
          {renderWorkLink(removedEdge.fromId, undefined, { mono: true })}
          <span className="tool-metis-inline-tag">
            —{formatWorkEdgeKindLabel(removedEdge.kind)}→
          </span>
          {renderWorkLink(removedEdge.toId, undefined, { mono: true })}
        </div>
      )}

      {unlockedWorks && (
        <div className="tool-metis-section" data-testid="tool-work-unlocked">
          <div className="tool-metis-kv-k mono">
            已解锁下游 ({unlockedWorks.length})
          </div>
          <div className="tool-metis-roster">
            {unlockedWorks.slice(0, 12).map((w) => {
              const st = lookupWorkStatusLabel(w.status);
              return (
                <div key={w.id} className="tool-metis-roster-row">
                  <span className="tool-metis-roster-main">
                    {renderWorkLink(w.id, w.title)}
                    <span className="tool-metis-roster-meta mono">
                      {shortOpaqueId(w.id, 12)}
                    </span>
                  </span>
                  {st && (
                    <span className={`tool-metis-status-text is-${st.tone}`}>
                      {st.label}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {showArtifacts && (
        <div className="tool-metis-section" data-testid="tool-work-artifacts">
          <div className="tool-metis-kv-k mono">
            关联产物 ({showArtifacts.length})
          </div>
          <div className="tool-metis-roster">
            {showArtifacts.slice(0, 8).map((art) => (
              <div key={art.id} className="tool-metis-roster-row">
                <span className="tool-metis-roster-main">
                  {art.kind && (
                    <span className="tool-metis-inline-tag">
                      {formatWorkArtifactKindLabel(art.kind)}
                    </span>
                  )}
                  <span className="tool-metis-roster-title" title={art.title}>
                    {art.title}
                  </span>
                  {art.filePath && onOpenFile && (
                    <button
                      type="button"
                      className="tool-inline-file-link mono"
                      data-testid="tool-file-link"
                      data-file-ref={art.filePath}
                      title={art.filePath}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenFile({ rawPath: art.filePath! });
                      }}
                    >
                      {formatWorkArtifactRefActionLabel(art.filePath, art.kind)}
                    </button>
                  )}
                </span>
                {art.freshness && art.freshness !== "fresh" && (
                  <span className="tool-metis-inline-tag is-warn">
                    {art.freshness}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {showRuns && (
        <div className="tool-metis-section" data-testid="tool-work-runs">
          <div className="tool-metis-kv-k mono">
            最近运行 ({showRuns.length})
          </div>
          <div className="tool-metis-roster">
            {showRuns.slice(0, 4).map((run) => (
              <div key={run.id} className="tool-metis-roster-row">
                <span className="tool-metis-roster-main">
                  <span className="tool-metis-roster-key mono">
                    #{shortOpaqueId(run.id, 12)}
                  </span>
                  {run.stage && (
                    <span className="tool-metis-inline-tag">
                      {lookupWorkStatusLabel(run.stage)?.label ?? run.stage}
                    </span>
                  )}
                  {run.summary && (
                    <span className="tool-metis-roster-title" title={run.summary}>
                      {run.summary}
                    </span>
                  )}
                </span>
                {run.status && (
                  <span className="tool-metis-roster-meta mono">
                    {formatWorkRunStatusLabelLocal(run.status)}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {splitChildren && (
        <div
          className="tool-metis-section"
          data-testid="tool-work-split-children"
        >
          <div className="tool-metis-kv-strip mono">
            <span className="tool-metis-kv-k">
              拆解提案 ({splitChildren.length} 个子事项)
            </span>
            {splitValidationValid === true && (
              <span className="tool-metis-status-text is-done">校验通过</span>
            )}
          </div>
          <div className="tool-metis-roster">
            {splitChildren.slice(0, 16).map((ch, idx) => (
              <div key={`${ch.title}-${idx}`} className="tool-work-split-row">
                <span className="tool-metis-roster-main">
                  <span className="tool-metis-kv-k mono tnum">{idx + 1}.</span>
                  <span className="tool-metis-roster-title" title={ch.title}>
                    {ch.title}
                  </span>
                  {ch.boundaryReason && (
                    <span className="tool-metis-inline-tag">
                      {formatWorkBoundaryReasonLabel(ch.boundaryReason)}
                    </span>
                  )}
                </span>
                <span className="tool-metis-roster-right mono">
                  {ch.expectedOutputsCount > 0 && (
                    <span className="tool-metis-roster-meta">
                      {ch.expectedOutputsCount} 项产出
                    </span>
                  )}
                  {ch.dependsOn.length > 0 && (
                    <span className="tool-metis-roster-meta">
                      依赖 {ch.dependsOn.join(", ")}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {countsMap && (
        <div className="tool-metis-kv-strip mono" data-testid="tool-work-counts">
          {Object.entries(countsMap).map(([k, v]) => {
            if (typeof v !== "number" || !Number.isFinite(v)) return null;
            const label = lookupWorkStatusLabel(k)?.label ?? k;
            return (
              <span key={k}>
                <span className="tool-metis-kv-k">{label}</span> {v}
              </span>
            );
          })}
        </div>
      )}

      {recallHits !== undefined &&
        (recallHits.length > 0 ? (
          <div className="tool-metis-roster" data-testid="tool-work-recall-hits">
            {recallHits.slice(0, 16).map((hit) => (
              <div key={hit.id} className="tool-metis-hit-item">
                <div className="tool-metis-roster-row">
                  <span className="tool-metis-roster-main">
                    {hit.workId && hit.workId.startsWith("wrk_") && onOpenWork ? (
                      renderWorkLink(hit.workId, hit.title)
                    ) : (
                      <span className="tool-metis-roster-title">{hit.title}</span>
                    )}
                    {hit.source && (
                      <span className="tool-metis-inline-tag mono">
                        {hit.source}
                      </span>
                    )}
                  </span>
                  {hit.freshness && (
                    <span className="tool-metis-roster-meta mono">
                      {hit.freshness}
                    </span>
                  )}
                </div>
                {hit.snippet && (
                  <div className="tool-metis-hit-snippet">{hit.snippet}</div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="tool-empty-note">未找到相关工作记忆</div>
        ))}

      {showArtifactCard && (
        <div className="tool-metis-section" data-testid="tool-work-artifact">
          <div className="tool-metis-kv-strip mono">
            {(asStr(artifactRec?.kind) ?? asStr(args?.artifactKind)) && (
              <span className="tool-metis-inline-tag">
                {formatWorkArtifactKindLabel(
                  asStr(artifactRec?.kind) ?? asStr(args?.artifactKind),
                )}
              </span>
            )}
            {artifactVerdict && (
              <span
                className={`tool-metis-status-text ${
                  artifactVerdict === "approved"
                    ? "is-done"
                    : artifactVerdict === "changes_requested"
                      ? "is-error"
                      : "is-waiting"
                }`}
              >
                {WORK_VERDICT_LABEL[artifactVerdict] ?? artifactVerdict}
              </span>
            )}
            {asStr(artifactRec?.title) &&
              asStr(artifactRec?.title) !== artifactFilePath && (
                <span>{asStr(artifactRec?.title)}</span>
              )}
            {asStr(artifactRec?.freshness) &&
              asStr(artifactRec?.freshness) !== "fresh" && (
                <span className="tool-metis-inline-tag is-warn">
                  {asStr(artifactRec?.freshness)}
                </span>
              )}
            {artifactFilePath &&
              (onOpenFile ? (
                <button
                  type="button"
                  className="tool-inline-file-link mono"
                  data-testid="tool-file-link"
                  data-file-ref={artifactFilePath}
                  title={artifactFilePath}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenFile({ rawPath: artifactFilePath });
                  }}
                >
                  {formatWorkArtifactRefActionLabel(
                    artifactFilePath,
                    asStr(artifactRec?.kind) ?? asStr(args?.artifactKind),
                  )}
                </button>
              ) : (
                <span className="tool-metis-roster-meta mono">
                  {artifactFilePath}
                </span>
              ))}
          </div>
          {showArtifactL1Summary && (
            <div className="tool-metis-desc">{artifactL1Summary}</div>
          )}
          {parsedL2Envelope && (
            <WorkL2EnvelopeCompactView
              envelope={parsedL2Envelope}
              onOpenFile={onOpenFile}
            />
          )}
          {remainingL2Record && (
            <StructuredKvTable
              label="结构化摘要"
              args={remainingL2Record}
              onOpenFile={onOpenFile}
            />
          )}
        </div>
      )}

      {casContent && (
        <div className="tool-metis-section" data-testid="tool-work-cas-content">
          <SmartResultViewer
            label="产物正文"
            text={casContent}
            onOpenFile={onOpenFile}
          />
          {casTruncated && (
            <div className="tool-inline-hint">产物正文已截断</div>
          )}
        </div>
      )}

      {hasSignalExtraDetail && (
        <div
          className="tool-metis-section"
          data-testid="tool-work-signal-detail"
        >
          {(signalHasStageDiff || signalBlockerWorkId) && (
            <div className="tool-metis-kv-strip mono">
              {signalHasStageDiff && (
                <span>
                  {lookupWorkStatusLabel(signalFromStage)?.label ??
                    signalFromStage}{" "}
                  →{" "}
                  {WORK_TARGET_STAGE_LABEL[signalTargetStage!.toLowerCase()] ??
                    lookupWorkStatusLabel(signalTargetStage)?.label ??
                    signalTargetStage}
                </span>
              )}
              {signalBlockerWorkId && (
                <span>
                  <span className="tool-metis-kv-k">关联事项</span>{" "}
                  {renderWorkLink(signalBlockerWorkId)}
                </span>
              )}
            </div>
          )}
          {signalHasLongSummary && signalDetailSummary && (
            <div className="tool-metis-desc">{signalDetailSummary}</div>
          )}
        </div>
      )}

      {runRec && (
        <div className="tool-metis-section" data-testid="tool-work-run">
          <div className="tool-metis-kv-strip mono">
            {asStr(runRec.id) && (
              <span className="tool-metis-roster-key">
                #{shortOpaqueId(asStr(runRec.id), 14)}
              </span>
            )}
            {asStr(runRec.stage) && (
              <span className="tool-metis-inline-tag">
                {lookupWorkStatusLabel(asStr(runRec.stage))?.label ??
                  asStr(runRec.stage)}
              </span>
            )}
            {asStr(runRec.status) && (
              <span className="tool-metis-status-text">
                {formatWorkRunStatusLabelLocal(asStr(runRec.status))}
              </span>
            )}
            {asStr(runRec.stopReason) && (
              <span className="tool-metis-kv-k">{asStr(runRec.stopReason)}</span>
            )}
          </div>
          {asStr(runRec.summary) && (
            <div className="tool-metis-desc">{asStr(runRec.summary)}</div>
          )}
        </div>
      )}

      {eventsArr !== undefined &&
        (eventsArr.length > 0 ? (
          <div className="tool-metis-roster" data-testid="tool-work-events">
            {eventsArr.slice(0, 16).map((ev, idx) => {
              const evKind = formatWorkEventTypeLabel(extractWorkEventKind(ev));
              const evSummary = extractWorkEventSummary(ev);
              return (
                <div
                  key={asStr(ev.id) ?? idx}
                  className="tool-metis-roster-row"
                >
                  <span className="tool-metis-roster-main">
                    {evKind && (
                      <span className="tool-metis-roster-key">{evKind}</span>
                    )}
                    <span className="tool-metis-roster-title">
                      {evSummary ?? (evKind ? "" : "—")}
                    </span>
                  </span>
                  {asStr(ev.actor) && (
                    <span className="tool-metis-roster-meta mono">
                      {asStr(ev.actor)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="tool-empty-note">暂无事件记录</div>
        ))}

      {!renderedStructured &&
        !isSuppressedShortReceiptSignal &&
        !errorMessage &&
        resultText && (
          <SmartResultViewer
            label={tool.status === "error" ? "错误" : "结果"}
            text={resultText}
            onOpenFile={onOpenFile}
          />
        )}

      {!renderedStructured &&
        !isSuppressedShortReceiptSignal &&
        !errorMessage &&
        !resultText &&
        args &&
        Object.keys(args).length > 0 && (
          <StructuredKvTable
            label="参数"
            args={args}
            onOpenFile={onOpenFile}
          />
        )}

      {truncated && !casTruncated && (
        <div className="tool-inline-hint">结果已截断</div>
      )}
    </CollapsibleSpineBlock>
  );
}

export function WorkReadRollupRow({
  entry,
  isExpanded,
  onToggle,
  stepExpandedMap,
  onToggleStep,
  defaultStepExpanded = false,
  onOpenFile,
  onOpenWork,
  knownWorksById,
  boundWorkId,
}: {
  entry: Extract<ToolTimelineGroupEntry, { kind: "work-read-rollup" }>;
  isExpanded: boolean;
  onToggle: () => void;
  stepExpandedMap: Record<string, boolean>;
  onToggleStep: (toolId: string, currentExpanded: boolean) => void;
  defaultStepExpanded?: boolean;
  onOpenFile?: (target: ParsedFileReference) => void;
  onOpenWork?: (workId: string) => void;
  knownWorksById?: ReadonlyMap<string, KnownWorkMeta>;
  boundWorkId?: string;
}) {
  const isRunning = entry.status === "running";
  const label = formatWorkReadRollupLabel(entry.counts, isRunning);

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      className="tool-spine-item tool-work-read-rollup"
      bodyClassName="tool-spine-indent tool-rollup-steps"
      testId="tool-work-read-rollup"
      dataStatus={entry.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-rollup-trigger"
          data-stream-nav-item="true"
          data-stream-disclosure="true"
          aria-expanded={open}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-rollup-main">
            {inlineChevron}
            {isRunning ? (
              <span className="tool-micro-dot is-running" aria-hidden="true" />
            ) : (
              <Layers
                size={12}
                className="tool-kind-icon tone-mcp"
                aria-hidden="true"
              />
            )}
            <span className="tool-rollup-label">{label}</span>
          </span>
          <span className="tool-rollup-meta mono tnum">
            {!isRunning && entry.totalDurationMs > 0
              ? formatToolDuration(entry.totalDurationMs)
              : null}
          </span>
        </button>
      )}
    >
      {entry.tools.map((step) => {
        const stepExpanded =
          stepExpandedMap[step.id] ??
          (defaultStepExpanded || hasWorkToolStructuredError(step));
        return (
          <MetisWorkCard
            key={step.id}
            tool={step}
            isExpanded={stepExpanded}
            onToggle={() => onToggleStep(step.id, stepExpanded)}
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            knownWorksById={knownWorksById}
            boundWorkId={boundWorkId}
          />
        );
      })}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 11a. MCP Semantic View (Structured KV Table + Smart Result Viewer)
 * ------------------------------------------------------------------------- */
export function McpToolCard({
  tool,
  isExpanded,
  onToggle,
  onOpenFile,
}: Omit<ToolCardCommonProps, "resolvedKind">) {
  const payload = useMemo(() => {
    const p = resolveEffectiveViewPayload(tool, "mcp");
    return p?.kind === "mcp" ? p : undefined;
  }, [tool]);

  const { server, toolName } = parseMcpDisplay(tool);
  const iconKind: MetisToolKind = tool.mcpSemanticKind ?? "mcp";
  const subtitle = tool.brief?.trim() || tool.summary?.trim() || "";
  const showSubtitle = !isRedundantToolDisplaySubtitle(subtitle, tool);

  const argsRecord = useMemo(() => {
    if (payload?.args) {
      return stripMcpSyntheticInputKeys(payload.args);
    }
    const rawRec =
      tryParseJsonRecord(tool.inputPreview) ??
      parseMetisJsonObjectLenient(tool.inputPreview).record;
    if (!rawRec) return undefined;
    const parsed = parseMcpToolCall({
      name: tool.name,
      structuredInput: rawRec,
      explicitServer: tool.mcpServer,
      explicitTool: tool.mcpTool,
    });
    const candidate = parsed.isLazyCall ? parsed.unwrappedInput : rawRec;
    return (
      stripMcpSyntheticInputKeys(candidate) ??
      (parsed.isLazyCall ? {} : undefined)
    );
  }, [payload?.args, tool.inputPreview, tool.name, tool.mcpServer, tool.mcpTool]);
  const resultText =
    payload?.resultText ?? tool.outputTail ?? tool.outputPreview;
  const hasArgs = Boolean(argsRecord && Object.keys(argsRecord).length > 0);
  const hasRawFallbackInput = Boolean(
    tool.inputPreview && argsRecord === undefined,
  );
  const hasDetail = Boolean(hasArgs || hasRawFallbackInput || resultText);

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-mcp"
      bodyClassName="tool-spine-indent"
      testId="tool-card-mcp"
      dataToolKind="mcp"
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <button
          type="button"
          className="tool-spine-row-btn"
          data-stream-nav-item="true"
          data-stream-disclosure={hasDetail ? "true" : undefined}
          aria-expanded={hasDetail ? open : undefined}
          disabled={!hasDetail}
          title={stuck ? "点击回到顶部" : undefined}
          onClick={onHeaderClick}
        >
          <span className="tool-spine-row-main">
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind={iconKind} size={12} status={tool.status} />
            <span className="tool-mcp-ident mono">
              {server && <span className="tool-mcp-server">{server} / </span>}
              <span className="tool-mcp-tool">{toolName}</span>
            </span>
            {showSubtitle && (
              <span className="tool-row-summary">{subtitle}</span>
            )}
          </span>
          <span className="tool-spine-row-meta mono tnum">
            {tool.status === "error" && (
              <span className="tool-exit-inline">
                {tool.exitCode !== undefined ? `exit ${tool.exitCode}` : "ERR"}
              </span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </span>
        </button>
      )}
    >
      {hasArgs && argsRecord ? (
        <StructuredKvTable
          label="参数"
          args={argsRecord}
          onOpenFile={onOpenFile}
        />
      ) : hasRawFallbackInput && tool.inputPreview ? (
        <ToolIoBlock
          label="参数"
          text={tool.inputPreview}
          onOpenFile={onOpenFile}
        />
      ) : null}
      {resultText ? (
        <SmartResultViewer
          label={tool.status === "error" ? "错误" : "结果"}
          text={resultText}
          onOpenFile={onOpenFile}
        />
      ) : null}
      {payload?.truncated && (
        <div className="tool-inline-hint">结果已截断</div>
      )}
    </CollapsibleSpineBlock>
  );
}

/* ---------------------------------------------------------------------------
 * 11b. Generic / Other Semantic Fallback View
 * ------------------------------------------------------------------------- */
export function GenericToolCard({
  tool,
  resolvedKind,
  isExpanded,
  onToggle,
  onOpenFile,
}: ToolCardCommonProps) {
  const hasDetail = Boolean(
    tool.inputPreview || tool.outputPreview || tool.outputTail,
  );
  const fileRef = onOpenFile ? resolveStructuredFileRef(tool) : null;
  const displayName = useMemo(() => formatToolDisplayName(tool), [tool]);
  const showSummary = Boolean(
    tool.summary &&
      tool.summary.trim().toLowerCase() !== displayName.trim().toLowerCase() &&
      !isRedundantToolDisplaySubtitle(tool.summary, tool),
  );

  return (
    <CollapsibleSpineBlock
      open={isExpanded}
      onToggle={onToggle}
      canToggle={hasDetail}
      className="tool-spine-item tool-intent-generic"
      headerClassName="tool-spine-head"
      bodyClassName="tool-spine-indent"
      testId="tool-card-generic"
      dataToolKind={resolvedKind}
      dataStatus={tool.status}
      renderHeader={({ open, stuck, onHeaderClick, inlineChevron }) => (
        <>
          <button
            type="button"
            className="tool-spine-lead"
            data-stream-nav-item="true"
            data-stream-disclosure={hasDetail ? "true" : undefined}
            aria-expanded={hasDetail ? open : undefined}
            disabled={!hasDetail}
            title={stuck ? "点击回到顶部" : tool.name}
            onClick={onHeaderClick}
          >
            {inlineChevron}
            <ToolStatusDot status={tool.status} />
            <KindStrokeIcon kind={resolvedKind} size={12} status={tool.status} />
            <span className="tool-generic-name mono">{displayName}</span>
          </button>

          {showSummary && (
            <button
              type="button"
              className="tool-spine-subject"
              tabIndex={-1}
              disabled={!hasDetail}
              title={stuck ? "点击回到顶部" : undefined}
              onClick={onHeaderClick}
            >
              {tool.summary}
            </button>
          )}

          {fileRef && onOpenFile && (
            <button
              type="button"
              className="tool-inline-file-link mono"
              data-testid="tool-file-link"
              data-file-ref={fileRef.rawPath}
              title={formatToolFileRefTitle(fileRef)}
              aria-label={formatToolFileRefTitle(fileRef)}
              onClick={(e) => {
                e.stopPropagation();
                onOpenFile(fileRef);
              }}
            >
              {formatToolFileRefPath(fileRef)}
            </button>
          )}

          <button
            type="button"
            className="tool-spine-tail"
            tabIndex={-1}
            disabled={!hasDetail}
            title={stuck ? "点击回到顶部" : undefined}
            onClick={onHeaderClick}
          >
            {tool.status === "error" && (
              <span className="tool-exit-inline mono tnum">
                {tool.exitCode !== undefined ? `exit ${tool.exitCode}` : "ERR"}
              </span>
            )}
            {tool.status !== "running" && tool.durationMs > 0 && (
              <span className="tool-duration mono tnum">
                {formatToolDuration(tool.durationMs)}
              </span>
            )}
          </button>
        </>
      )}
    >
      <StructuredFallbackIo tool={tool} onOpenFile={onOpenFile} />
    </CollapsibleSpineBlock>
  );
}

export function ToolCallCardDispatcher({
  entry,
  isExpanded,
  onToggle,
  sessions,
  matchedSubagentSession,
  childMessages,
  onOpenSubagentSession,
  onEnsureSubagentLoaded,
  onOpenFile,
  onOpenWork,
  knownWorksById,
  boundWorkId,
}: {
  entry: Extract<ToolTimelineGroupEntry, { kind: "single" }>;
  isExpanded: boolean;
  onToggle: () => void;
  sessions?: readonly SessionItem[];
  matchedSubagentSession?: SessionItem | null;
  childMessages?: readonly MessageItem[];
  onOpenSubagentSession?: (childSessionId: string) => void;
  onEnsureSubagentLoaded?: (childSessionId: string) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
  onOpenWork?: (workId: string) => void;
  knownWorksById?: ReadonlyMap<string, KnownWorkMeta>;
  boundWorkId?: string;
}) {
  const { tool, intent, resolvedKind, matchedSubagent } = entry;
  switch (intent) {
    case "exploration":
      return (
        <SingleExplorationRow
          tool={tool}
          resolvedKind={resolvedKind}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
        />
      );
    case "diff":
      return (
        <DiffToolCard
          tool={tool}
          resolvedKind={resolvedKind}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
        />
      );
    case "delete_move":
      return (
        <DeleteMoveToolCard
          tool={tool}
          resolvedKind={resolvedKind}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
        />
      );
    case "terminal":
      return (
        <TerminalToolCard
          tool={tool}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
        />
      );
    case "todo":
      return (
        <TodoToolCard
          tool={tool}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
        />
      );
    case "ask_user":
      return (
        <AskUserToolCard
          tool={tool}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
        />
      );
    case "skill":
      return (
        <SkillToolCard
          tool={tool}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
        />
      );
    case "mcp":
      if (isMetisAgentsManagementRenderable(tool)) {
        return (
          <SubagentManagementCard
            tool={tool}
            isExpanded={isExpanded}
            onToggle={onToggle}
            sessions={sessions}
            onOpenSubagentSession={onOpenSubagentSession}
            onOpenFile={onOpenFile}
          />
        );
      }
      if (isMetisTerminalTaskRenderable(tool)) {
        return (
          <MetisTerminalTaskCard
            tool={tool}
            isExpanded={isExpanded}
            onToggle={onToggle}
            onOpenFile={onOpenFile}
          />
        );
      }
      if (isMetisConfigRenderable(tool)) {
        return (
          <MetisConfigCard
            tool={tool}
            isExpanded={isExpanded}
            onToggle={onToggle}
            onOpenFile={onOpenFile}
          />
        );
      }
      if (isMetisWorkRenderable(tool)) {
        return (
          <MetisWorkCard
            tool={tool}
            isExpanded={isExpanded}
            onToggle={onToggle}
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            knownWorksById={knownWorksById}
            boundWorkId={boundWorkId}
          />
        );
      }
      return (
        <McpToolCard
          tool={tool}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
        />
      );
    case "subagent":
      return (
        <SubagentDelegationBlock
          tool={tool}
          matchedSubagent={matchedSubagent}
          matchedSubagentSession={matchedSubagentSession}
          childMessages={childMessages}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenSubagentSession={onOpenSubagentSession}
          onEnsureSubagentLoaded={onEnsureSubagentLoaded}
          onOpenFile={onOpenFile}
        />
      );
    default:
      if (isMetisAgentsManagementRenderable(tool)) {
        return (
          <SubagentManagementCard
            tool={tool}
            isExpanded={isExpanded}
            onToggle={onToggle}
            sessions={sessions}
            onOpenSubagentSession={onOpenSubagentSession}
            onOpenFile={onOpenFile}
          />
        );
      }
      if (isMetisTerminalTaskRenderable(tool)) {
        return (
          <MetisTerminalTaskCard
            tool={tool}
            isExpanded={isExpanded}
            onToggle={onToggle}
            onOpenFile={onOpenFile}
          />
        );
      }
      if (isMetisConfigRenderable(tool)) {
        return (
          <MetisConfigCard
            tool={tool}
            isExpanded={isExpanded}
            onToggle={onToggle}
            onOpenFile={onOpenFile}
          />
        );
      }
      if (isMetisWorkRenderable(tool)) {
        return (
          <MetisWorkCard
            tool={tool}
            isExpanded={isExpanded}
            onToggle={onToggle}
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            knownWorksById={knownWorksById}
            boundWorkId={boundWorkId}
          />
        );
      }
      return (
        <GenericToolCard
          tool={tool}
          resolvedKind={resolvedKind}
          isExpanded={isExpanded}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
        />
      );
  }
}
