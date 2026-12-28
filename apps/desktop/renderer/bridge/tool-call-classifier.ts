import {
  BUILTIN_KNOWN_MCP_SERVERS,
  MCP_SYNTHETIC_INPUT_KEYS,
  METIS_WORK_MCP_SERVER,
  MUTATION_SLASH_COMMANDS,
  PATCH_LIKE_TOOL_NAMES,
  WRITE_LIKE_TOOL_NAMES,
  buildSubagentToolViewPayload,
  classifyMcpSemanticKind,
  classifyMetisToolKind,
  extractToolBrief,
  extractToolCommand,
  isBareMetisWorkToolName,
  isLazyMcpToolName,
  isMetisSearchMcpServer,
  isMetisTerminalMcpServer,
  isMetisWorkMcpServer,
  mergeSubagentToolViewPayload,
  parseMcpToolCall,
  parseMetisCommandCategory,
  parseMetisJsonObjectLenient,
  parseMetisMcpSemanticKind,
  parseMetisToolViewPayload,
  stripMcpSyntheticInputKeys,
  stripToolNamespace,
  type MetisCommandCategory,
  type MetisMcpSemanticKind,
  type MetisToolDiffPreview,
  type MetisToolKind,
  type MetisToolLocation,
  type MetisToolViewPayload,
} from "@metis/protocol/runtime";
import { parseAgentSkillFrontmatter } from "@metis/protocol/skills";
import {
  buildStreamingToolViewPayload,
  extractPartialJsonStrings,
  extractPartialNestedJsonStrings,
  inferLanguageFromFilePath,
} from "./partial-json-tool-extractor";
import type { DesktopSnapshot, SessionItem, ToolCallItem } from "./types";

type Rec = Record<string, unknown>;

const MAX_TOOL_LOCATIONS = 8;
const MAX_TOOL_DIFF_CHARS = 8_000;
const MAX_LCS_MATRIX_CELLS = 40_000;

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optStr(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function positiveLineNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const floored = Math.floor(value);
  return floored >= 0 ? floored : undefined;
}

function truncateBoundedText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * Collect deduplicated known MCP server names from session bindings, host MCP
 * catalog/connected servers, and built-in Metis MCP servers for prefix
 * disambiguation (`mcp_<server>_<tool>`).
 */
export function collectDesktopKnownMcpServers(
  state: Pick<DesktopSnapshot, "mcpCatalogByNode" | "mcpServersByNode">,
  nodeId: string | undefined,
  session: Pick<SessionItem, "hostId" | "mcpServerNames"> | undefined,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | undefined): void => {
    const trimmed = optStr(raw);
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  if (session?.mcpServerNames) {
    for (const s of session.mcpServerNames) push(s);
  }
  const effectiveNodeId = nodeId ?? session?.hostId;
  if (effectiveNodeId) {
    const catalogServers = state.mcpCatalogByNode?.[effectiveNodeId]?.servers;
    if (catalogServers) {
      for (const s of catalogServers) push(s.name);
    }
    const connectedServers = state.mcpServersByNode?.[effectiveNodeId];
    if (connectedServers) {
      for (const s of connectedServers) push(s.name);
    }
  }
  for (const s of BUILTIN_KNOWN_MCP_SERVERS) push(s);
  return out;
}

export interface ClassifyDesktopToolKindInput {
  readonly name?: string;
  readonly toolKind?: string;
  readonly isSubagent?: boolean;
  readonly delegatedChildSessionId?: string;
  readonly mcpServer?: string;
}

/**
 * Classify any DSH or ACP tool call into one of the 14 canonical `MetisToolKind`s.
 */
export function classifyDesktopToolKind(
  input: ClassifyDesktopToolKindInput,
): MetisToolKind {
  return classifyMetisToolKind(input);
}

function parseStructuredToolInput(rawInput: unknown): Rec | undefined {
  if (isRecord(rawInput)) return rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) return parsed;
      } catch {
        // Plain text or truncated JSON preview.
      }
    }
  }
  return undefined;
}

function normalizeLocationPath(raw: Rec): string | undefined {
  const direct =
    optStr(raw.path) ??
    optStr(raw.filePath) ??
    optStr(raw.file_path) ??
    optStr(raw.target_file) ??
    optStr(raw.targetFile) ??
    optStr(raw.TargetFile) ??
    optStr(raw.AbsolutePath) ??
    optStr(raw.Path) ??
    optStr(raw.filename) ??
    optStr(raw.file);
  if (direct) return direct;
  const uri = optStr(raw.uri);
  if (uri && uri.toLowerCase().startsWith("file://")) {
    try {
      const parsed = new URL(uri);
      const pathname = decodeURIComponent(parsed.pathname);
      return pathname.length > 0 ? pathname : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function extractPatchFilePaths(patchText: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const lines = patchText.split(/\r?\n/);
  for (const line of lines) {
    let candidate: string | undefined;
    const applyPatchMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/.exec(
      line,
    );
    if (applyPatchMatch) {
      candidate = applyPatchMatch[1]?.trim();
    } else if (line.startsWith("+++ ")) {
      const rest = line.slice(4).split("\t")[0]?.trim();
      if (rest && rest !== "/dev/null") {
        candidate = rest.startsWith("b/") ? rest.slice(2) : rest;
      }
    }
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      paths.push(candidate);
    }
  }
  return paths;
}

function extractLocationsFromInputs(
  explicitLocations: unknown,
  rawInput: unknown,
  structuredInput: Rec | undefined,
): MetisToolLocation[] {
  const out: MetisToolLocation[] = [];
  const seenExact = new Set<string>();
  const seenPaths = new Set<string>();

  const pushLoc = (
    path: string | undefined,
    line?: number,
    endLine?: number,
  ): void => {
    if (!path || out.length >= MAX_TOOL_LOCATIONS) return;
    const normalizedEndLine =
      endLine !== undefined && (line === undefined || endLine >= line)
        ? endLine
        : undefined;
    const key = `${path}\0${line ?? ""}\0${normalizedEndLine ?? ""}`;
    if (seenExact.has(key)) return;
    if (line === undefined && normalizedEndLine === undefined && seenPaths.has(path)) {
      return;
    }
    seenExact.add(key);
    seenPaths.add(path);
    out.push({
      path,
      ...(line !== undefined ? { line } : {}),
      ...(normalizedEndLine !== undefined ? { endLine: normalizedEndLine } : {}),
    });
  };

  if (Array.isArray(explicitLocations)) {
    for (const item of explicitLocations) {
      if (typeof item === "string") {
        pushLoc(optStr(item));
      } else if (isRecord(item)) {
        const path = normalizeLocationPath(item);
        const line = positiveLineNumber(
          item.line ?? item.startLine ?? item.start_line,
        );
        const endLine = positiveLineNumber(item.endLine ?? item.end_line);
        pushLoc(path, line, endLine);
      }
    }
    if (out.length > 0) return out;
  }

  if (structuredInput) {
    const primaryPath = normalizeLocationPath(structuredInput);
    if (primaryPath) {
      const line = positiveLineNumber(
        structuredInput.line ??
          structuredInput.start_line ??
          structuredInput.startLine ??
          structuredInput.StartLine,
      );
      const endLine = positiveLineNumber(
        structuredInput.end_line ??
          structuredInput.endLine ??
          structuredInput.EndLine,
      );
      pushLoc(primaryPath, line, endLine);
    }

    for (const key of [
      "source_path",
      "old_path",
      "from",
      "destination_path",
      "new_path",
      "to",
    ] as const) {
      pushLoc(optStr(structuredInput[key]));
    }

    for (const listKey of [
      "paths",
      "files",
      "file_paths",
      "filePaths",
      "targets",
      "SearchPaths",
    ] as const) {
      const list = structuredInput[listKey];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (typeof entry === "string") {
          pushLoc(optStr(entry));
        } else if (isRecord(entry)) {
          const p = normalizeLocationPath(entry);
          const l = positiveLineNumber(
            entry.line ?? entry.startLine ?? entry.start_line,
          );
          const el = positiveLineNumber(entry.endLine ?? entry.end_line);
          pushLoc(p, l, el);
        }
      }
    }

    for (const patchKey of ["patch", "diff", "unified", "input"] as const) {
      const candidate = structuredInput[patchKey];
      if (
        typeof candidate === "string" &&
        (candidate.includes("*** ") || candidate.includes("+++ "))
      ) {
        for (const p of extractPatchFilePaths(candidate)) {
          pushLoc(p);
        }
      }
    }
  } else if (
    typeof rawInput === "string" &&
    (rawInput.includes("*** ") || rawInput.includes("+++ "))
  ) {
    for (const p of extractPatchFilePaths(rawInput)) {
      pushLoc(p);
    }
  }

  return out;
}

function splitTextLines(text: string): string[] {
  if (text.length === 0) return [];
  const parts = text.split(/\r?\n/);
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

function countBeforeAfterDiffLines(
  before: string,
  after: string,
): { readonly added: number; readonly removed: number } {
  const aLines = splitTextLines(before);
  const bLines = splitTextLines(after);
  let start = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (start < minLen && aLines[start] === bLines[start]) {
    start += 1;
  }
  let aEnd = aLines.length - 1;
  let bEnd = bLines.length - 1;
  while (aEnd >= start && bEnd >= start && aLines[aEnd] === bLines[bEnd]) {
    aEnd -= 1;
    bEnd -= 1;
  }
  const m = aEnd - start + 1;
  const n = bEnd - start + 1;
  if (m <= 0) return { added: Math.max(0, n), removed: 0 };
  if (n <= 0) return { added: 0, removed: Math.max(0, m) };

  let unchanged = 0;
  if (m * n <= MAX_LCS_MATRIX_CELLS) {
    let prev = new Uint32Array(n + 1);
    let curr = new Uint32Array(n + 1);
    for (let i = 0; i < m; i += 1) {
      const aLine = aLines[start + i];
      for (let j = 0; j < n; j += 1) {
        if (aLine === bLines[start + j]) {
          curr[j + 1] = prev[j]! + 1;
        } else {
          const up = prev[j + 1]!;
          const left = curr[j]!;
          curr[j + 1] = up >= left ? up : left;
        }
      }
      const swap = prev;
      prev = curr;
      curr = swap;
      curr.fill(0);
    }
    unchanged = prev[n]!;
  } else {
    const counts = new Map<string, number>();
    for (let i = 0; i < m; i += 1) {
      const line = aLines[start + i]!;
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    for (let j = 0; j < n; j += 1) {
      const line = bLines[start + j]!;
      const remaining = counts.get(line) ?? 0;
      if (remaining > 0) {
        unchanged += 1;
        counts.set(line, remaining - 1);
      }
    }
  }

  return {
    added: n - unchanged,
    removed: m - unchanged,
  };
}

function countUnifiedDiffLines(
  unified: string,
): { readonly added: number; readonly removed: number } {
  let added = 0;
  let removed = 0;
  const lines = unified.split(/\r?\n/);
  for (const line of lines) {
    if (
      line.startsWith("+++ ") ||
      line.startsWith("--- ") ||
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("@@ ") ||
      line.startsWith("*** ")
    ) {
      continue;
    }
    if (line.startsWith("+") && line !== "+++") {
      added += 1;
    } else if (line.startsWith("-") && line !== "---") {
      removed += 1;
    }
  }
  return { added, removed };
}

function boundBeforeAfterPreview(
  before: string | undefined,
  after: string | undefined,
): { readonly before?: string; readonly after?: string } {
  if (before !== undefined && after !== undefined) {
    if (before.length + after.length <= MAX_TOOL_DIFF_CHARS) {
      return { before, after };
    }
    const half = Math.floor(MAX_TOOL_DIFF_CHARS / 2);
    let beforeBudget = half;
    let afterBudget = MAX_TOOL_DIFF_CHARS - half;
    if (before.length < beforeBudget) {
      afterBudget += beforeBudget - before.length;
      beforeBudget = before.length;
    } else if (after.length < afterBudget) {
      beforeBudget += afterBudget - after.length;
      afterBudget = after.length;
    }
    return {
      before: truncateBoundedText(before, beforeBudget),
      after: truncateBoundedText(after, afterBudget),
    };
  }
  if (before !== undefined) {
    return { before: truncateBoundedText(before, MAX_TOOL_DIFF_CHARS) };
  }
  if (after !== undefined) {
    return { after: truncateBoundedText(after, MAX_TOOL_DIFF_CHARS) };
  }
  return {};
}

function firstStringField(obj: Rec, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") return val;
  }
  return undefined;
}

function buildDiffPreviewFromRecord(
  rec: Rec,
  fallbackPath?: string,
): MetisToolDiffPreview | undefined {
  const path = normalizeLocationPath(rec) ?? fallbackPath;
  const unifiedRaw = firstStringField(rec, ["unified", "diff", "patch"]);
  const beforeRaw = firstStringField(rec, [
    "before",
    "oldText",
    "old_text",
    "old_string",
    "oldString",
    "old_str",
    "TargetContent",
    "Target",
  ]);
  const afterRaw = firstStringField(rec, [
    "after",
    "newText",
    "new_text",
    "new_string",
    "newString",
    "new_str",
    "ReplacementContent",
    "Replacement",
  ]);
  const explicitAdded = finiteNumber(rec.added);
  const explicitRemoved = finiteNumber(rec.removed);

  if (unifiedRaw !== undefined && unifiedRaw.trim().length > 0) {
    const counts =
      explicitAdded !== undefined && explicitRemoved !== undefined
        ? { added: explicitAdded, removed: explicitRemoved }
        : countUnifiedDiffLines(unifiedRaw);
    const resolvedPath = path ?? extractPatchFilePaths(unifiedRaw)[0];
    return {
      ...(resolvedPath ? { path: resolvedPath } : {}),
      unified: truncateBoundedText(unifiedRaw, MAX_TOOL_DIFF_CHARS),
      added: explicitAdded ?? counts.added,
      removed: explicitRemoved ?? counts.removed,
    };
  }

  if (beforeRaw !== undefined || afterRaw !== undefined) {
    const counts =
      explicitAdded !== undefined && explicitRemoved !== undefined
        ? { added: explicitAdded, removed: explicitRemoved }
        : countBeforeAfterDiffLines(beforeRaw ?? "", afterRaw ?? "");
    const bounded = boundBeforeAfterPreview(beforeRaw, afterRaw);
    return {
      ...(path ? { path } : {}),
      ...(bounded.before !== undefined ? { before: bounded.before } : {}),
      ...(bounded.after !== undefined ? { after: bounded.after } : {}),
      added: explicitAdded ?? counts.added,
      removed: explicitRemoved ?? counts.removed,
    };
  }

  if (explicitAdded !== undefined || explicitRemoved !== undefined) {
    return {
      ...(path ? { path } : {}),
      ...(explicitAdded !== undefined ? { added: explicitAdded } : {}),
      ...(explicitRemoved !== undefined ? { removed: explicitRemoved } : {}),
    };
  }

  return undefined;
}

function extractDiffPreview(options: {
  readonly explicitDiff?: unknown;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly structuredInput?: Rec;
  readonly name?: string;
  readonly toolKind: MetisToolKind;
  readonly mcpTool?: string;
  readonly mcpSemanticKind?: MetisMcpSemanticKind;
  readonly fallbackPath?: string;
}): MetisToolDiffPreview | undefined {
  const {
    explicitDiff,
    rawInput,
    rawOutput,
    structuredInput,
    name,
    toolKind,
    mcpTool,
    mcpSemanticKind,
    fallbackPath,
  } = options;

  if (typeof explicitDiff === "string" && explicitDiff.trim().length > 0) {
    const counts = countUnifiedDiffLines(explicitDiff);
    const path = fallbackPath ?? extractPatchFilePaths(explicitDiff)[0];
    return {
      ...(path ? { path } : {}),
      unified: truncateBoundedText(explicitDiff, MAX_TOOL_DIFF_CHARS),
      added: counts.added,
      removed: counts.removed,
    };
  }
  if (isRecord(explicitDiff)) {
    const built = buildDiffPreviewFromRecord(explicitDiff, fallbackPath);
    if (built) return built;
  }

  const effectiveKind: MetisToolKind = mcpSemanticKind ?? toolKind;
  const effectiveName = mcpTool ?? name;
  const baseName = effectiveName
    ? stripToolNamespace(effectiveName).toLowerCase()
    : undefined;
  const isPatchTool =
    baseName !== undefined && PATCH_LIKE_TOOL_NAMES.has(baseName);
  const isWriteTool =
    baseName !== undefined && WRITE_LIKE_TOOL_NAMES.has(baseName);
  const isEditLike = effectiveKind === "edit" || isPatchTool || isWriteTool;

  if (!isEditLike) return undefined;

  if (
    !structuredInput &&
    typeof rawInput === "string" &&
    (isPatchTool ||
      rawInput.includes("*** Begin Patch") ||
      rawInput.includes("@@ "))
  ) {
    const trimmed = rawInput.trim();
    if (trimmed.length > 0) {
      const counts = countUnifiedDiffLines(rawInput);
      const path = fallbackPath ?? extractPatchFilePaths(rawInput)[0];
      return {
        ...(path ? { path } : {}),
        unified: truncateBoundedText(rawInput, MAX_TOOL_DIFF_CHARS),
        added: counts.added,
        removed: counts.removed,
      };
    }
  }

  if (structuredInput) {
    const inputPath = normalizeLocationPath(structuredInput) ?? fallbackPath;

    const patchField =
      firstStringField(structuredInput, ["unified", "diff", "patch"]) ??
      (isPatchTool ? firstStringField(structuredInput, ["input"]) : undefined);
    if (patchField !== undefined && patchField.trim().length > 0) {
      const counts = countUnifiedDiffLines(patchField);
      const path = inputPath ?? extractPatchFilePaths(patchField)[0];
      return {
        ...(path ? { path } : {}),
        unified: truncateBoundedText(patchField, MAX_TOOL_DIFF_CHARS),
        added: counts.added,
        removed: counts.removed,
      };
    }

    const directEdit = buildDiffPreviewFromRecord(structuredInput, inputPath);
    if (directEdit) return directEdit;

    const rawChunks = Array.isArray(structuredInput.Edits)
      ? structuredInput.Edits
      : Array.isArray(structuredInput.edits)
        ? structuredInput.edits
        : Array.isArray(structuredInput.ReplacementChunks)
          ? structuredInput.ReplacementChunks
          : undefined;
    if (rawChunks && rawChunks.length > 0) {
      const beforeParts: string[] = [];
      const afterParts: string[] = [];
      let totalAdded = 0;
      let totalRemoved = 0;
      let foundChunk = false;
      for (const chunk of rawChunks) {
        if (!isRecord(chunk)) continue;
        const b = firstStringField(chunk, [
          "Target",
          "TargetContent",
          "old_string",
          "oldString",
          "old_str",
          "oldText",
          "before",
        ]);
        const a = firstStringField(chunk, [
          "Replacement",
          "ReplacementContent",
          "new_string",
          "newString",
          "new_str",
          "newText",
          "after",
        ]);
        if (b === undefined && a === undefined) continue;
        foundChunk = true;
        const counts = countBeforeAfterDiffLines(b ?? "", a ?? "");
        totalAdded += counts.added;
        totalRemoved += counts.removed;
        if (b !== undefined) beforeParts.push(b);
        if (a !== undefined) afterParts.push(a);
      }
      if (foundChunk) {
        const combinedBefore =
          beforeParts.length > 0 ? beforeParts.join("\n") : undefined;
        const combinedAfter =
          afterParts.length > 0 ? afterParts.join("\n") : undefined;
        const bounded = boundBeforeAfterPreview(combinedBefore, combinedAfter);
        return {
          ...(inputPath ? { path: inputPath } : {}),
          ...(bounded.before !== undefined ? { before: bounded.before } : {}),
          ...(bounded.after !== undefined ? { after: bounded.after } : {}),
          added: totalAdded,
          removed: totalRemoved,
        };
      }
    }

    const isCreateMode =
      isWriteTool ||
      optStr(structuredInput.command)?.toLowerCase() === "create";
    if (isCreateMode) {
      const contentText = firstStringField(structuredInput, [
        "content",
        "Content",
        "CodeContent",
        "file_text",
        "text",
      ]);
      if (contentText !== undefined) {
        const added = splitTextLines(contentText).length;
        return {
          ...(inputPath ? { path: inputPath } : {}),
          after: truncateBoundedText(contentText, MAX_TOOL_DIFF_CHARS),
          added,
          removed: 0,
        };
      }
    }
  }

  if (
    typeof rawOutput === "string" &&
    (rawOutput.includes("@@ ") || rawOutput.includes("*** Begin Patch"))
  ) {
    const counts = countUnifiedDiffLines(rawOutput);
    if (counts.added > 0 || counts.removed > 0) {
      const path = fallbackPath ?? extractPatchFilePaths(rawOutput)[0];
      return {
        ...(path ? { path } : {}),
        unified: truncateBoundedText(rawOutput, MAX_TOOL_DIFF_CHARS),
        added: counts.added,
        removed: counts.removed,
      };
    }
  }

  return undefined;
}

const MAX_DESKTOP_VIEW_READ_CHARS = 12 * 1024;
const MAX_DESKTOP_VIEW_EXECUTE_CHARS = 16 * 1024;
const MAX_DESKTOP_VIEW_WEB_MARKDOWN_CHARS = 8 * 1024;
const MAX_DESKTOP_VIEW_MCP_RESULT_CHARS = 8 * 1024;
const MAX_DESKTOP_VIEW_SEARCH_GROUPS = 40;
const MAX_DESKTOP_VIEW_SEARCH_MATCHES = 120;
const MAX_DESKTOP_VIEW_MCP_ARGS_KEYS = 20;
const MAX_DESKTOP_VIEW_SKILL_DESC_CHARS = 500;

const GREP_LINE_RE = /^((?:[A-Za-z]:[\\/])?[^:\r\n]+):(\d+)(?::\d+)?:\s?(.*)$/;
const HEADING_LINE_NUM_RE = /^(\d+)[:-](.*)$/;
const FILE_PATH_LIKE_RE =
  /^(?:[A-Za-z]:[\\/]|[./~]|[^\s:]+[\\/][^\s:]+|[^\s:]+\.[A-Za-z0-9]{1,12})$/;
const MARKDOWN_LINK_RE = /\[([^\]\r\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

function parseLenientSingleInput(rawInput: unknown): Rec | undefined {
  const strict = parseStructuredToolInput(rawInput);
  if (strict) return strict;
  if (typeof rawInput === "string") {
    const partial = extractPartialJsonStrings(rawInput);
    const nestedArgs = extractPartialNestedJsonStrings(rawInput);
    const hasPartial = Object.keys(partial).length > 0;
    const hasNested = Object.keys(nestedArgs).length > 0;
    if (hasPartial || hasNested) {
      const out: Rec = { ...partial };
      if (hasNested && out.Arguments === undefined) {
        out.Arguments = { ...nestedArgs };
      }
      return out;
    }
  }
  return undefined;
}

function parseLenientToolInput(
  rawInput: unknown,
  inputPreview?: string,
): Rec | undefined {
  const primary = parseLenientSingleInput(rawInput);
  if (primary) return primary;
  if (inputPreview !== undefined && inputPreview !== rawInput) {
    return parseLenientSingleInput(inputPreview);
  }
  return undefined;
}

function extractTextFromRawOutput(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") return raw.length > 0 ? raw : undefined;
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const block of raw) {
      if (typeof block === "string") {
        if (block.length > 0) parts.push(block);
      } else if (isRecord(block)) {
        if (typeof block.text === "string" && block.text.length > 0) {
          parts.push(block.text);
        } else if (typeof block.content === "string" && block.content.length > 0) {
          parts.push(block.content);
        }
      }
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (isRecord(raw)) {
    if (typeof raw.text === "string" && raw.text.length > 0) return raw.text;
    if (typeof raw.content === "string" && raw.content.length > 0) {
      return raw.content;
    }
    if (Array.isArray(raw.content)) {
      const fromBlocks = extractTextFromRawOutput(raw.content);
      if (fromBlocks) return fromBlocks;
    }
    if (typeof raw.output === "string" && raw.output.length > 0) {
      return raw.output;
    }
    if (typeof raw.stdout === "string" || typeof raw.stderr === "string") {
      const stdout = typeof raw.stdout === "string" ? raw.stdout : "";
      const stderr = typeof raw.stderr === "string" ? raw.stderr : "";
      const joined =
        stdout && stderr
          ? `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`
          : stdout || stderr;
      return joined.length > 0 ? joined : undefined;
    }
  }
  return undefined;
}

function boundHeadWithFlag(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const cleaned = text.includes("\u0000") ? text.replace(/\u0000/g, "") : text;
  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false };
  }
  return { text: cleaned.slice(0, maxChars), truncated: true };
}

function boundTailWithFlag(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const cleaned = text.includes("\u0000") ? text.replace(/\u0000/g, "") : text;
  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false };
  }
  return { text: cleaned.slice(cleaned.length - maxChars), truncated: true };
}

function parseReadFileContent(rawText: string): {
  readonly content: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly totalLines?: number;
} {
  let working = rawText;
  let headerStart: number | undefined;
  let headerEnd: number | undefined;
  let totalLines: number | undefined;

  const firstNewline = working.indexOf("\n");
  const firstLine = (firstNewline >= 0 ? working.slice(0, firstNewline) : working).trim();
  const headerMatch =
    /^(?:Showing\s+)?lines?\s+(\d+)\s*[-–to]+\s*(\d+)(?:\s+of\s+(\d+))?/i.exec(
      firstLine,
    );
  if (headerMatch) {
    headerStart = Number.parseInt(headerMatch[1]!, 10);
    headerEnd = Number.parseInt(headerMatch[2]!, 10);
    if (headerMatch[3]) totalLines = Number.parseInt(headerMatch[3], 10);
    working = firstNewline >= 0 ? working.slice(firstNewline + 1) : "";
  }

  const lines = working.split(/\r?\n/);
  const inspectLines =
    lines.length > 1 && lines[lines.length - 1] === ""
      ? lines.slice(0, -1)
      : lines;

  let nonEmptyCount = 0;
  let matchedCount = 0;
  let monotonicCount = 0;
  let firstNum: number | undefined;
  let prevNum: number | undefined;
  const stripped: string[] = [];

  for (const line of inspectLines) {
    if (line.length === 0) {
      stripped.push("");
      continue;
    }
    nonEmptyCount += 1;
    const match = /^\s*(\d+)(?:→|: |\t)(.*)$/.exec(line);
    if (match) {
      const n = Number.parseInt(match[1]!, 10);
      if (firstNum === undefined) firstNum = n;
      if (prevNum === undefined || n >= prevNum) monotonicCount += 1;
      prevNum = n;
      matchedCount += 1;
      stripped.push(match[2] ?? "");
    } else {
      stripped.push(line);
    }
  }

  const isNumbered =
    nonEmptyCount > 0 &&
    ((nonEmptyCount === 1 &&
      matchedCount === 1 &&
      /^\s*\d+(?:→|: |\t)/.test(inspectLines[0] ?? "")) ||
      (matchedCount >= 2 &&
        matchedCount / nonEmptyCount >= 0.8 &&
        monotonicCount >= matchedCount - 2));

  if (isNumbered) {
    return {
      content: stripped.join("\n"),
      ...(headerStart !== undefined
        ? { startLine: headerStart }
        : firstNum !== undefined
          ? { startLine: firstNum }
          : {}),
      ...(headerEnd !== undefined
        ? { endLine: headerEnd }
        : prevNum !== undefined
          ? { endLine: prevNum }
          : {}),
      ...(totalLines !== undefined ? { totalLines } : {}),
    };
  }

  return {
    content: working,
    ...(headerStart !== undefined ? { startLine: headerStart } : {}),
    ...(headerEnd !== undefined ? { endLine: headerEnd } : {}),
    ...(totalLines !== undefined ? { totalLines } : {}),
  };
}

function parseSearchViewResults(
  rawOutput: unknown,
  fullOutputText: string | undefined,
): {
  readonly groups: readonly {
    readonly path: string;
    readonly matches: readonly { readonly line?: number; readonly text: string }[];
  }[];
  readonly totalMatches: number;
  readonly totalFiles: number;
  readonly truncated: boolean;
  readonly query?: string;
  readonly scope?: string;
} {
  const byFile = new Map<
    string,
    Array<{ readonly line?: number; readonly text: string }>
  >();
  let totalMatches = 0;
  let structuredTotalMatches: number | undefined;
  let structuredQuery: string | undefined;
  let structuredScope: string | undefined;
  let structuredTruncated = false;

  const addFileOnly = (path: string): void => {
    const cleaned = path.trim();
    if (!cleaned) return;
    if (!byFile.has(cleaned)) byFile.set(cleaned, []);
  };

  const addMatch = (
    path: string,
    line: number | undefined,
    text: string,
  ): void => {
    const cleaned = path.trim();
    if (!cleaned) return;
    let list = byFile.get(cleaned);
    if (!list) {
      list = [];
      byFile.set(cleaned, list);
    }
    list.push({
      ...(line !== undefined && line >= 1 ? { line } : {}),
      text,
    });
    totalMatches += 1;
  };

  const ingestStructured = (source: unknown): boolean => {
    let items: unknown[] | undefined;
    let recognizedRecord = false;
    if (Array.isArray(source)) {
      items = source;
    } else if (isRecord(source)) {
      structuredQuery ??= optStr(source.query) ?? optStr(source.pattern);
      structuredScope ??= optStr(source.scope) ?? optStr(source.path);
      const declaredTotal = finiteNumber(
        source.totalMatches ?? source.total_matches,
      );
      if (declaredTotal !== undefined && declaredTotal >= 0) {
        structuredTotalMatches = Math.max(
          structuredTotalMatches ?? 0,
          Math.floor(declaredTotal),
        );
      }
      if (source.truncated === true) {
        structuredTruncated = true;
      }
      for (const key of [
        "groups",
        "matches",
        "results",
        "hits",
        "items",
        "entries",
        "files",
      ] as const) {
        if (Array.isArray(source[key])) {
          items = source[key] as unknown[];
          recognizedRecord = true;
          break;
        }
      }
    }
    if (!items) return false;
    if (items.length === 0) return recognizedRecord;
    let parsedAny = recognizedRecord;
    for (const item of items) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (!trimmed) continue;
        const m = GREP_LINE_RE.exec(trimmed);
        if (m) {
          addMatch(m[1]!, Number.parseInt(m[2]!, 10), m[3] ?? "");
        } else {
          addFileOnly(trimmed);
        }
        parsedAny = true;
      } else if (isRecord(item)) {
        const path =
          normalizeLocationPath(item) ??
          optStr(item.file) ??
          optStr(item.filename);
        if (!path) continue;
        if (Array.isArray(item.matches)) {
          addFileOnly(path);
          for (const sub of item.matches) {
            if (isRecord(sub)) {
              const line = positiveLineNumber(
                sub.line ?? sub.lineNumber ?? sub.line_number,
              );
              const text =
                firstStringField(sub, [
                  "text",
                  "content",
                  "match",
                  "lineText",
                  "line_text",
                  "snippet",
                ]) ?? "";
              addMatch(path, line, text);
            } else if (typeof sub === "string") {
              addMatch(path, undefined, sub);
            }
          }
          parsedAny = true;
          continue;
        }
        const line = positiveLineNumber(
          item.line ?? item.lineNumber ?? item.line_number,
        );
        const text = firstStringField(item, [
          "text",
          "content",
          "match",
          "lineText",
          "line_text",
          "snippet",
        ]);
        if (text !== undefined) {
          addMatch(path, line, text);
        } else {
          addFileOnly(path);
        }
        parsedAny = true;
      }
    }
    return parsedAny;
  };

  let parsedStructured = false;
  if (rawOutput !== undefined && typeof rawOutput !== "string") {
    const unwrapped = parseMetisJsonObjectLenient(rawOutput);
    if (unwrapped.truncated) structuredTruncated = true;
    parsedStructured = ingestStructured(unwrapped.record ?? rawOutput);
  }
  if (!parsedStructured && fullOutputText) {
    const lenientObj = parseMetisJsonObjectLenient(fullOutputText);
    if (lenientObj.record) {
      if (lenientObj.truncated) structuredTruncated = true;
      parsedStructured = ingestStructured(lenientObj.record);
    } else {
      const trimmed = fullOutputText.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        try {
          parsedStructured = ingestStructured(JSON.parse(trimmed) as unknown);
        } catch {
          // Fall through to line-based parsing.
        }
      }
    }
  }
  if (!parsedStructured && fullOutputText) {
    const lines = fullOutputText.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!line || line === "--") continue;
      const match = GREP_LINE_RE.exec(line);
      if (match) {
        const filePath = match[1]!.trim();
        if (
          filePath.length > 0 &&
          !filePath.startsWith("http://") &&
          !filePath.startsWith("https://")
        ) {
          addMatch(filePath, Number.parseInt(match[2]!, 10), match[3] ?? "");
        }
      }
    }
    if (byFile.size === 0) {
      let currentFile: string | undefined;
      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        if (!line || line === "--") {
          currentFile = undefined;
          continue;
        }
        const numMatch = currentFile ? HEADING_LINE_NUM_RE.exec(line) : null;
        if (numMatch && currentFile) {
          addMatch(
            currentFile,
            Number.parseInt(numMatch[1]!, 10),
            numMatch[2] ?? "",
          );
        } else if (FILE_PATH_LIKE_RE.test(line.trim())) {
          currentFile = line.trim();
        } else {
          currentFile = undefined;
        }
      }
    }
    if (byFile.size === 0) {
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || /^(?:found|total|showing|matched)\s+\d+/i.test(line)) {
          continue;
        }
        if (FILE_PATH_LIKE_RE.test(line)) {
          addFileOnly(line);
        }
      }
    }
  }

  const totalFiles = byFile.size;
  const groups: Array<{
    readonly path: string;
    readonly matches: readonly { readonly line?: number; readonly text: string }[];
  }> = [];
  let emittedMatches = 0;
  let truncated = false;
  for (const [path, fileMatches] of byFile.entries()) {
    if (groups.length >= MAX_DESKTOP_VIEW_SEARCH_GROUPS) {
      truncated = true;
      break;
    }
    const kept: Array<{ readonly line?: number; readonly text: string }> = [];
    for (const m of fileMatches) {
      if (emittedMatches >= MAX_DESKTOP_VIEW_SEARCH_MATCHES) {
        truncated = true;
        break;
      }
      kept.push(m);
      emittedMatches += 1;
    }
    groups.push({ path, matches: kept });
  }
  const effectiveTotalMatches =
    totalMatches > 0 && structuredTotalMatches !== undefined
      ? Math.max(totalMatches, structuredTotalMatches)
      : totalMatches;
  const effectiveTotalFiles =
    totalMatches === 0 && structuredTotalMatches !== undefined
      ? Math.max(totalFiles, structuredTotalMatches)
      : totalFiles;

  return {
    groups,
    totalMatches: effectiveTotalMatches,
    totalFiles: effectiveTotalFiles,
    truncated: truncated || structuredTruncated,
    ...(structuredQuery ? { query: structuredQuery } : {}),
    ...(structuredScope ? { scope: structuredScope } : {}),
  };
}

function normalizeTodoItemStatus(
  rawStatus: unknown,
  completedFlag?: unknown,
): "pending" | "in_progress" | "completed" | "cancelled" {
  if (typeof rawStatus === "string") {
    switch (rawStatus.trim().toLowerCase()) {
      case "in_progress":
      case "in-progress":
      case "inprogress":
      case "running":
      case "active":
      case "doing":
      case "working":
        return "in_progress";
      case "completed":
      case "done":
      case "finished":
      case "complete":
      case "checked":
        return "completed";
      case "cancelled":
      case "canceled":
      case "skipped":
      case "aborted":
      case "dropped":
      case "failed":
        return "cancelled";
      case "pending":
      default:
        return "pending";
    }
  }
  if (completedFlag === true) return "completed";
  return "pending";
}

function extractTodoItemsFromSource(
  source: unknown,
):
  | Array<{
      readonly id?: string;
      readonly content: string;
      readonly status: "pending" | "in_progress" | "completed" | "cancelled";
      readonly priority?: string;
    }>
  | undefined {
  let obj: unknown = source;
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}"))
    ) {
      try {
        obj = JSON.parse(trimmed) as unknown;
      } catch {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  let rawList: unknown[] | undefined;
  if (Array.isArray(obj)) {
    rawList = obj;
  } else if (isRecord(obj)) {
    for (const key of [
      "todos",
      "items",
      "steps",
      "tasks",
      "entries",
      "checklist",
      "plan",
    ] as const) {
      if (Array.isArray(obj[key])) {
        rawList = obj[key] as unknown[];
        break;
      }
    }
    if (!rawList) {
      const singleContent =
        optStr(obj.content) ??
        optStr(obj.subject) ??
        optStr(obj.title) ??
        optStr(obj.text);
      if (singleContent) {
        const id = optStr(obj.id) ?? optStr(obj.taskId) ?? optStr(obj.task_id);
        const priority = optStr(obj.priority);
        return [
          {
            ...(id ? { id } : {}),
            content: singleContent,
            status: normalizeTodoItemStatus(obj.status, obj.completed ?? obj.done),
            ...(priority ? { priority } : {}),
          },
        ];
      }
    }
  }
  if (!rawList) return undefined;
  const out: Array<{
    readonly id?: string;
    readonly content: string;
    readonly status: "pending" | "in_progress" | "completed" | "cancelled";
    readonly priority?: string;
  }> = [];
  for (const item of rawList) {
    if (out.length >= 100) break;
    if (typeof item === "string") {
      const text = item.trim();
      if (text) out.push({ content: text, status: "pending" });
      continue;
    }
    if (!isRecord(item)) continue;
    const content =
      optStr(item.content) ??
      optStr(item.title) ??
      optStr(item.subject) ??
      optStr(item.text) ??
      optStr(item.task) ??
      optStr(item.description);
    if (!content) continue;
    const id = optStr(item.id) ?? optStr(item.taskId) ?? optStr(item.task_id);
    const priority = optStr(item.priority);
    out.push({
      ...(id ? { id } : {}),
      content,
      status: normalizeTodoItemStatus(item.status, item.completed ?? item.done),
      ...(priority ? { priority } : {}),
    });
  }
  return out;
}

function formatAnswerValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => formatAnswerValue(item))
      .filter((item): item is string => item !== undefined);
    return parts.length > 0 ? parts.join(", ") : undefined;
  }
  if (isRecord(value)) {
    const direct =
      formatAnswerValue(value.answer) ??
      formatAnswerValue(value.value) ??
      formatAnswerValue(value.label);
    if (direct) return direct;
    const selectedText = formatAnswerValue(value.selected);
    const customText = formatAnswerValue(value.custom);
    if (selectedText && customText) {
      return `${selectedText} · ${customText}`;
    }
    return selectedText ?? customText;
  }
  return undefined;
}

function parseAskUserQuestions(
  structuredInput: Rec | undefined,
  rawOutput: unknown,
  fullOutputText: string | undefined,
): Array<{
  readonly question: string;
  readonly options?: readonly string[];
  readonly optionDescriptions?: Readonly<Record<string, string>>;
  readonly answer?: string;
}> {
  const rawQuestions: Array<{
    readonly id?: string;
    readonly question: string;
    readonly options?: readonly string[];
    readonly optionDescriptions?: Readonly<Record<string, string>>;
  }> = [];
  const extractOptions = (
    rawOpts: unknown,
  ): {
    readonly options?: string[];
    readonly optionDescriptions?: Record<string, string>;
  } => {
    if (!Array.isArray(rawOpts)) return {};
    const opts: string[] = [];
    const descriptions: Record<string, string> = {};
    let descCount = 0;
    for (const opt of rawOpts) {
      if (typeof opt === "string") {
        const s = opt.trim();
        if (s) opts.push(s);
      } else if (isRecord(opt)) {
        const label =
          optStr(opt.label) ??
          optStr(opt.name) ??
          optStr(opt.value) ??
          optStr(opt.text);
        if (!label) continue;
        opts.push(label);
        const desc = optStr(opt.description) ?? optStr(opt.detail);
        if (desc && !(label in descriptions)) {
          descriptions[label] = desc;
          descCount += 1;
        }
      }
    }
    return {
      ...(opts.length > 0 ? { options: opts } : {}),
      ...(descCount > 0 ? { optionDescriptions: descriptions } : {}),
    };
  };
  if (structuredInput) {
    if (Array.isArray(structuredInput.questions)) {
      for (const item of structuredInput.questions) {
        if (typeof item === "string") {
          const q = item.trim();
          if (q) rawQuestions.push({ question: q });
        } else if (isRecord(item)) {
          const q =
            optStr(item.question) ??
            optStr(item.prompt) ??
            optStr(item.text) ??
            optStr(item.message) ??
            optStr(item.header);
          if (!q) continue;
          const id = optStr(item.id) ?? optStr(item.questionId);
          const { options, optionDescriptions } = extractOptions(
            item.options ?? item.choices,
          );
          rawQuestions.push({
            ...(id ? { id } : {}),
            question: q,
            ...(options ? { options } : {}),
            ...(optionDescriptions ? { optionDescriptions } : {}),
          });
        }
      }
    } else {
      const singleQ =
        optStr(structuredInput.question) ??
        optStr(structuredInput.prompt) ??
        optStr(structuredInput.message) ??
        optStr(structuredInput.text);
      if (singleQ) {
        const id =
          optStr(structuredInput.id) ?? optStr(structuredInput.questionId);
        const { options, optionDescriptions } = extractOptions(
          structuredInput.options ?? structuredInput.choices,
        );
        rawQuestions.push({
          ...(id ? { id } : {}),
          question: singleQ,
          ...(options ? { options } : {}),
          ...(optionDescriptions ? { optionDescriptions } : {}),
        });
      }
    }
  }
  if (rawQuestions.length === 0) return [];

  let parsedOut: unknown = rawOutput;
  if (parsedOut === undefined && fullOutputText) {
    const trimmed = fullOutputText.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        parsedOut = JSON.parse(trimmed) as unknown;
      } catch {
        parsedOut = trimmed;
      }
    } else {
      parsedOut = trimmed;
    }
  } else if (typeof parsedOut === "string") {
    const trimmed = parsedOut.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        parsedOut = JSON.parse(trimmed) as unknown;
      } catch {
        // Keep string answer.
      }
    }
  }

  const answerById = new Map<string, string>();
  const answerMap = new Map<string, string>();
  const indexedAnswers: Array<string | undefined> = [];
  let singleAnswer: string | undefined;

  const ingestAnswerContainer = (container: unknown): void => {
    if (Array.isArray(container)) {
      container.forEach((item, idx) => {
        if (isRecord(item)) {
          const explicitVal =
            item.answer ?? item.answers ?? item.value ?? item.response;
          const ans = formatAnswerValue(
            explicitVal !== undefined ? explicitVal : item,
          );
          if (!ans) return;
          const itemId = optStr(item.id) ?? optStr(item.questionId);
          const itemQuestion = optStr(item.question);
          if (itemId) answerById.set(itemId, ans);
          if (itemQuestion) answerMap.set(itemQuestion, ans);
          if (indexedAnswers[idx] === undefined) indexedAnswers[idx] = ans;
        } else {
          const ans = formatAnswerValue(item);
          if (ans) indexedAnswers[idx] = ans;
        }
      });
    } else if (isRecord(container)) {
      if (container.answers !== undefined) {
        ingestAnswerContainer(container.answers);
        return;
      }
      if (container.responses !== undefined) {
        ingestAnswerContainer(container.responses);
        return;
      }
      if (container.answer !== undefined) {
        singleAnswer = formatAnswerValue(container.answer);
        return;
      }
      if (container.selected !== undefined || container.custom !== undefined) {
        const directAns = formatAnswerValue(container);
        if (directAns) {
          const itemId = optStr(container.id) ?? optStr(container.questionId);
          if (itemId) answerById.set(itemId, directAns);
          else singleAnswer = directAns;
        }
        return;
      }
      for (const [key, val] of Object.entries(container)) {
        const ans = formatAnswerValue(val);
        if (!ans) continue;
        const trimmedKey = key.trim();
        answerMap.set(trimmedKey, ans);
        answerById.set(trimmedKey, ans);
        const idx = Number.parseInt(key, 10);
        if (Number.isFinite(idx) && String(idx) === trimmedKey && idx >= 0) {
          indexedAnswers[idx] = ans;
        }
      }
    } else {
      singleAnswer = formatAnswerValue(container);
    }
  };

  if (parsedOut !== undefined) ingestAnswerContainer(parsedOut);

  return rawQuestions.map((q, idx) => {
    const answer =
      (q.id ? (answerById.get(q.id) ?? answerMap.get(q.id)) : undefined) ??
      answerMap.get(q.question) ??
      indexedAnswers[idx] ??
      (rawQuestions.length === 1 ? singleAnswer : undefined);
    return {
      question: q.question,
      ...(q.options ? { options: q.options } : {}),
      ...(q.optionDescriptions
        ? { optionDescriptions: q.optionDescriptions }
        : {}),
      ...(answer ? { answer } : {}),
    };
  });
}

function sanitizeSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.hostname ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function parseWebSearchResults(
  rawOutput: unknown,
  fullOutputText: string | undefined,
): Array<{
  readonly title: string;
  readonly url: string;
  readonly domain?: string;
  readonly snippet?: string;
}> {
  const results: Array<{
    readonly title: string;
    readonly url: string;
    readonly domain?: string;
    readonly snippet?: string;
  }> = [];
  const seenUrls = new Set<string>();

  const pushResult = (
    rawUrl: unknown,
    rawTitle?: unknown,
    rawDomain?: unknown,
    rawSnippet?: unknown,
  ): void => {
    if (results.length >= 30) return;
    const url = sanitizeSafeHttpUrl(rawUrl);
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    const title = optStr(rawTitle) ?? url;
    let domain = optStr(rawDomain);
    if (!domain) {
      try {
        domain = new URL(url).hostname;
      } catch {
        domain = undefined;
      }
    }
    const snippet = optStr(rawSnippet);
    results.push({
      title,
      url,
      ...(domain ? { domain } : {}),
      ...(snippet ? { snippet } : {}),
    });
  };

  const ingestStructured = (source: unknown): void => {
    let list: unknown[] | undefined;
    if (Array.isArray(source)) {
      list = source;
    } else if (isRecord(source)) {
      for (const key of [
        "results",
        "items",
        "organic",
        "links",
        "hits",
        "sources",
      ] as const) {
        if (Array.isArray(source[key])) {
          list = source[key] as unknown[];
          break;
        }
      }
    }
    if (!list) return;
    for (const item of list) {
      if (!isRecord(item)) continue;
      pushResult(
        item.url ?? item.href ?? item.link,
        item.title ?? item.name,
        item.domain ?? item.host ?? item.source,
        item.snippet ?? item.description ?? item.summary ?? item.content,
      );
    }
  };

  if (rawOutput !== undefined && typeof rawOutput !== "string") {
    ingestStructured(rawOutput);
  }
  if (results.length === 0 && fullOutputText) {
    const trimmed = fullOutputText.trim();
    if (
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}"))
    ) {
      try {
        ingestStructured(JSON.parse(trimmed) as unknown);
      } catch {
        // Fall through to markdown link parsing.
      }
    }
  }
  if (results.length === 0 && fullOutputText) {
    const lines = fullOutputText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      MARKDOWN_LINK_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = MARKDOWN_LINK_RE.exec(line)) !== null) {
        const title = match[1]?.trim();
        const url = match[2]?.trim();
        const afterLink = line
          .slice(match.index + match[0].length)
          .replace(/^\s*[-—:]\s*/, "")
          .trim();
        const nextLine = lines[i + 1]?.trim() ?? "";
        const snippet =
          afterLink.length > 0
            ? afterLink
            : nextLine.length > 0 &&
                !nextLine.startsWith("-") &&
                !nextLine.startsWith("[") &&
                !nextLine.startsWith("#")
              ? nextLine
              : undefined;
        pushResult(url, title, undefined, snippet);
      }
    }
  }
  return results;
}

function parseSkillFrontmatter(text: string): {
  readonly name?: string;
  readonly description?: string;
} {
  const parsed = parseAgentSkillFrontmatter(text);
  return {
    ...(parsed.frontmatter.name ? { name: parsed.frontmatter.name } : {}),
    ...(parsed.frontmatter.description
      ? { description: parsed.frontmatter.description }
      : {}),
  };
}

function boundMcpArgs(
  structuredInput: Rec | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (!structuredInput) return undefined;
  const cleaned = stripMcpSyntheticInputKeys(structuredInput);
  if (!cleaned) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, val] of Object.entries(cleaned)) {
    if (count >= MAX_DESKTOP_VIEW_MCP_ARGS_KEYS) break;
    if (
      !key ||
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype" ||
      MCP_SYNTHETIC_INPUT_KEYS.has(key)
    ) {
      continue;
    }
    if (val === undefined) continue;
    out[key] = val;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

export interface BuildDesktopToolViewPayloadInput {
  readonly name: string;
  readonly toolKind: MetisToolKind;
  readonly status?: "running" | "done" | "error";
  readonly summary?: string;
  readonly brief?: string;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly inputPreview?: string;
  readonly outputPreview?: string;
  readonly outputTail?: string;
  readonly explicitDiff?: unknown;
  readonly explicitViewPayload?: unknown;
  readonly locations?: readonly MetisToolLocation[];
  readonly diff?: MetisToolDiffPreview;
  readonly command?: string;
  readonly cwd?: string;
  readonly exitCode?: number;
  readonly mcpServer?: string;
  readonly mcpTool?: string;
  readonly mcpSemanticKind?: MetisMcpSemanticKind;
  readonly delegatedChildSessionId?: string;
  readonly knownMcpServers?: readonly string[];
  readonly hashedBuiltinMcpServers?: readonly string[];
}

function isRichMcpSemanticPayload(
  payload: MetisToolViewPayload,
  ctx: {
    readonly structuredInput?: Rec;
    readonly rawOutput?: unknown;
    readonly fullOutputText?: string;
    readonly toolName?: string;
    readonly mcpServer?: string;
  },
): boolean {
  switch (payload.kind) {
    case "read":
      return payload.path.trim().length > 0 && payload.content.length > 0;
    case "search":
      return (
        payload.groups.length > 0 ||
        (isMetisSearchMcpServer(ctx.mcpServer) &&
          Boolean(payload.query || payload.scope))
      );
    case "edit":
      return (
        (typeof payload.unified === "string" && payload.unified.length > 0) ||
        payload.before !== undefined ||
        payload.after !== undefined
      );
    case "delete_move":
      return payload.entries.length > 0;
    case "execute":
      return payload.command.trim().length > 0;
    case "todo":
      return payload.items.length > 0;
    case "ask_user":
      return payload.questions.length > 0;
    case "web":
      return (
        (typeof payload.url === "string" && payload.url.trim().length > 0) ||
        Boolean(payload.results && payload.results.length > 0) ||
        (typeof payload.markdown === "string" &&
          payload.markdown.trim().length > 0)
      );
    case "skill": {
      const trimmedName = payload.name.trim();
      if (trimmedName.length === 0) return false;
      const normalizedToolName = ctx.toolName
        ? stripToolNamespace(ctx.toolName).toLowerCase()
        : undefined;
      return Boolean(
        payload.path ||
          payload.description ||
          (ctx.structuredInput &&
            (optStr(ctx.structuredInput.skill) ||
              optStr(ctx.structuredInput.name) ||
              optStr(ctx.structuredInput.skillName) ||
              optStr(ctx.structuredInput.skill_name) ||
              optStr(ctx.structuredInput.id))) ||
          (isRecord(ctx.rawOutput) &&
            (optStr(ctx.rawOutput.name) ||
              optStr(ctx.rawOutput.skillName) ||
              optStr(ctx.rawOutput.skill))) ||
          (ctx.fullOutputText &&
            parseSkillFrontmatter(ctx.fullOutputText).name) ||
          (normalizedToolName !== undefined &&
            trimmedName.toLowerCase() !== normalizedToolName),
      );
    }
    case "subagent":
      return true;
    case "mcp":
      return false;
  }
}

function buildSemanticDesktopToolViewPayload(params: {
  readonly targetKind: MetisToolKind;
  readonly name: string;
  readonly status?: "running" | "done" | "error";
  readonly summary?: string;
  readonly brief?: string;
  readonly effectiveRawInput: unknown;
  readonly rawInputTextFallback?: unknown;
  readonly structuredInput?: Rec;
  readonly rawOutput?: unknown;
  readonly outputPreview?: string;
  readonly outputTail?: string;
  readonly fullOutputText?: string;
  readonly explicitDiff?: unknown;
  readonly locations: readonly MetisToolLocation[];
  readonly diff?: MetisToolDiffPreview;
  readonly isMcpSemanticProjection?: boolean;
  readonly command?: string;
  readonly cwd?: string;
  readonly exitCode?: number;
  readonly mcpServer?: string;
  readonly mcpTool?: string;
  readonly mcpSemanticKind?: MetisMcpSemanticKind;
  readonly delegatedChildSessionId?: string;
}): MetisToolViewPayload | undefined {
  const {
    targetKind,
    name,
    status,
    summary,
    brief,
    effectiveRawInput,
    rawInputTextFallback,
    structuredInput,
    rawOutput,
    outputPreview,
    outputTail,
    fullOutputText,
    explicitDiff,
    locations,
    diff,
    command,
    exitCode,
    mcpServer,
    mcpTool,
    mcpSemanticKind,
    delegatedChildSessionId,
  } = params;

  switch (targetKind) {
    case "read": {
      const path =
        locations[0]?.path ??
        (structuredInput ? normalizeLocationPath(structuredInput) : undefined);
      if (!path) return undefined;
      const rawReadText =
        (typeof outputTail === "string" && outputTail.length > 0
          ? outputTail
          : undefined) ??
        (isRecord(rawOutput) && typeof rawOutput.content === "string"
          ? rawOutput.content
          : undefined) ??
        fullOutputText ??
        "";
      const parsed = parseReadFileContent(rawReadText);
      const bounded = boundHeadWithFlag(
        parsed.content,
        MAX_DESKTOP_VIEW_READ_CHARS,
      );
      const inputStart =
        locations[0]?.line ??
        (structuredInput
          ? positiveLineNumber(
              structuredInput.startLine ??
                structuredInput.start_line ??
                structuredInput.StartLine ??
                structuredInput.from_line ??
                structuredInput.fromLine ??
                structuredInput.line ??
                structuredInput.offset,
            )
          : undefined);
      const normalizedInputStart = inputStart === 0 ? 1 : inputStart;
      const startLine = normalizedInputStart ?? parsed.startLine;
      const inputLimit = structuredInput
        ? positiveLineNumber(
            structuredInput.limit ??
              structuredInput.line_count ??
              structuredInput.num_lines,
          )
        : undefined;
      const rawEnd =
        locations[0]?.endLine ??
        (structuredInput
          ? positiveLineNumber(
              structuredInput.endLine ??
                structuredInput.end_line ??
                structuredInput.EndLine ??
                structuredInput.to_line ??
                structuredInput.toLine,
            )
          : undefined) ??
        parsed.endLine ??
        (startLine !== undefined && inputLimit !== undefined && inputLimit > 0
          ? startLine + inputLimit - 1
          : undefined);
      const endLine =
        rawEnd !== undefined && (startLine === undefined || rawEnd >= startLine)
          ? rawEnd
          : undefined;
      const totalLines =
        (isRecord(rawOutput)
          ? positiveLineNumber(
              rawOutput.totalLines ??
                rawOutput.total_lines ??
                rawOutput.lineCount,
            )
          : undefined) ?? parsed.totalLines;
      const language =
        (isRecord(rawOutput) ? optStr(rawOutput.language) : undefined) ??
        (structuredInput ? optStr(structuredInput.language) : undefined) ??
        inferLanguageFromFilePath(path);

      return parseMetisToolViewPayload({
        kind: "read",
        path,
        ...(startLine !== undefined && startLine >= 1 ? { startLine } : {}),
        ...(endLine !== undefined && endLine >= 1 ? { endLine } : {}),
        ...(totalLines !== undefined ? { totalLines } : {}),
        ...(language ? { language } : {}),
        content: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
    }

    case "search": {
      const parsed = parseSearchViewResults(rawOutput, fullOutputText);
      const query =
        (structuredInput
          ? (optStr(structuredInput.query) ??
            optStr(structuredInput.Query) ??
            optStr(structuredInput.pattern) ??
            optStr(structuredInput.Pattern) ??
            optStr(structuredInput.regex) ??
            optStr(structuredInput.search) ??
            optStr(structuredInput.term) ??
            optStr(structuredInput.glob) ??
            optStr(structuredInput.text))
          : undefined) ?? parsed.query;
      const scope =
        (structuredInput
          ? (optStr(structuredInput.path) ??
            optStr(structuredInput.SearchPath) ??
            optStr(structuredInput.SearchDirectory) ??
            optStr(structuredInput.directory) ??
            optStr(structuredInput.dir) ??
            optStr(structuredInput.cwd) ??
            optStr(structuredInput.root) ??
            optStr(structuredInput.scope) ??
            optStr(structuredInput.include))
          : undefined) ??
        locations[0]?.path ??
        parsed.scope;
      if (!query && !scope && parsed.groups.length === 0) return undefined;
      return parseMetisToolViewPayload({
        kind: "search",
        ...(query ? { query } : {}),
        ...(scope ? { scope } : {}),
        totalMatches: parsed.totalMatches,
        totalFiles: parsed.totalFiles,
        groups: parsed.groups,
        ...(parsed.truncated ? { truncated: true } : {}),
      });
    }

    case "edit": {
      const resolvedDiff =
        diff ??
        extractDiffPreview({
          explicitDiff,
          rawInput: effectiveRawInput,
          rawOutput: rawOutput ?? fullOutputText,
          structuredInput,
          name,
          toolKind: targetKind,
          mcpTool,
          mcpSemanticKind,
          fallbackPath: locations[0]?.path,
        });
      if (resolvedDiff) {
        const path = resolvedDiff.path ?? locations[0]?.path;
        return parseMetisToolViewPayload({
          kind: "edit",
          ...(path ? { path } : {}),
          ...(locations[0]?.line !== undefined
            ? { oldStartLine: locations[0].line, newStartLine: locations[0].line }
            : {}),
          ...(resolvedDiff.added !== undefined
            ? { added: resolvedDiff.added }
            : {}),
          ...(resolvedDiff.removed !== undefined
            ? { removed: resolvedDiff.removed }
            : {}),
          ...(resolvedDiff.unified !== undefined
            ? { unified: resolvedDiff.unified }
            : {}),
          ...(resolvedDiff.before !== undefined
            ? { before: resolvedDiff.before }
            : {}),
          ...(resolvedDiff.after !== undefined
            ? { after: resolvedDiff.after }
            : {}),
        });
      }
      if (typeof effectiveRawInput === "string") {
        const streamed = buildStreamingToolViewPayload(
          mcpTool ?? name,
          effectiveRawInput,
          "edit",
        );
        if (streamed) return streamed;
      }
      const fallbackPath =
        locations[0]?.path ??
        (structuredInput ? normalizeLocationPath(structuredInput) : undefined);
      if (fallbackPath) {
        return parseMetisToolViewPayload({
          kind: "edit",
          path: fallbackPath,
        });
      }
      return undefined;
    }

    case "delete":
    case "move": {
      const operation: "delete" | "move" =
        targetKind === "move" ? "move" : "delete";
      const entries: Array<{
        readonly path: string;
        readonly targetPath?: string;
      }> = [];
      const seen = new Set<string>();
      const pushEntry = (
        path: string | undefined,
        targetPath?: string,
      ): void => {
        if (!path || entries.length >= 64) return;
        const key = `${path}\0${targetPath ?? ""}`;
        if (seen.has(key)) return;
        seen.add(key);
        entries.push({
          path,
          ...(targetPath ? { targetPath } : {}),
        });
      };

      if (structuredInput) {
        if (operation === "move") {
          const src =
            optStr(structuredInput.source_path) ??
            optStr(structuredInput.sourcePath) ??
            optStr(structuredInput.old_path) ??
            optStr(structuredInput.oldPath) ??
            optStr(structuredInput.from) ??
            optStr(structuredInput.source) ??
            optStr(structuredInput.src) ??
            normalizeLocationPath(structuredInput);
          const dst =
            optStr(structuredInput.destination_path) ??
            optStr(structuredInput.destinationPath) ??
            optStr(structuredInput.new_path) ??
            optStr(structuredInput.newPath) ??
            optStr(structuredInput.to) ??
            optStr(structuredInput.destination) ??
            optStr(structuredInput.dest) ??
            optStr(structuredInput.targetPath) ??
            optStr(structuredInput.target_path) ??
            optStr(structuredInput.target);
          if (src) pushEntry(src, dst);
        } else {
          pushEntry(normalizeLocationPath(structuredInput));
        }

        for (const listKey of [
          "entries",
          "moves",
          "renames",
          "paths",
          "files",
          "targets",
        ] as const) {
          const rawList = structuredInput[listKey];
          if (!Array.isArray(rawList)) continue;
          for (const item of rawList) {
            if (typeof item === "string") {
              pushEntry(optStr(item));
            } else if (isRecord(item)) {
              const p =
                optStr(item.source_path) ??
                optStr(item.old_path) ??
                optStr(item.from) ??
                optStr(item.source) ??
                normalizeLocationPath(item);
              const t =
                operation === "move"
                  ? (optStr(item.destination_path) ??
                    optStr(item.new_path) ??
                    optStr(item.to) ??
                    optStr(item.destination) ??
                    optStr(item.targetPath) ??
                    optStr(item.target_path))
                  : undefined;
              pushEntry(p, t);
            }
          }
        }
      }

      if (entries.length === 0) {
        if (operation === "move" && locations.length >= 2) {
          pushEntry(locations[0]!.path, locations[1]!.path);
        } else {
          for (const loc of locations) {
            pushEntry(loc.path);
          }
        }
      }
      if (entries.length === 0) return undefined;
      return parseMetisToolViewPayload({
        kind: "delete_move",
        operation,
        entries,
      });
    }

    case "execute": {
      const isMetisTerminalEnvelope = (value: unknown): value is Rec =>
        isRecord(value) &&
        (value.taskId !== undefined ||
          value.task_id !== undefined ||
          value.output !== undefined ||
          value.outputTail !== undefined ||
          value.stdout !== undefined ||
          value.stderr !== undefined ||
          value.exitCode !== undefined ||
          value.exit_code !== undefined);

      let metisTerminalRec: Rec | undefined;
      let metisTerminalTruncated = false;
      if (isMetisTerminalMcpServer(mcpServer)) {
        const parsedRaw = parseMetisJsonObjectLenient(rawOutput);
        if (parsedRaw.record && isMetisTerminalEnvelope(parsedRaw.record)) {
          metisTerminalRec = parsedRaw.record;
          if (parsedRaw.truncated) metisTerminalTruncated = true;
        } else {
          for (const candidate of [fullOutputText, outputPreview]) {
            if (!candidate) continue;
            const parsed = parseMetisJsonObjectLenient(candidate);
            if (parsed.record && isMetisTerminalEnvelope(parsed.record)) {
              metisTerminalRec = parsed.record;
              if (parsed.truncated) metisTerminalTruncated = true;
              break;
            }
          }
        }
      }

      const isMetisTerminalRunCommand =
        isMetisTerminalMcpServer(mcpServer) &&
        mcpTool?.trim().toLowerCase() === "run_command";
      const extractedCommand =
        command ??
        extractToolCommand({
          structuredInput,
          toolKind: "execute",
        }) ??
        (isMetisTerminalRunCommand && metisTerminalRec
          ? optStr(metisTerminalRec.command)
          : undefined);
      const resolvedCommand = params.isMcpSemanticProjection
        ? extractedCommand
        : (extractedCommand ?? summary ?? name);
      if (!resolvedCommand) return undefined;

      const cwd =
        params.cwd ??
        (structuredInput
          ? (optStr(structuredInput.cwd) ??
            optStr(structuredInput.Cwd) ??
            optStr(structuredInput.workdir) ??
            optStr(structuredInput.working_directory) ??
            optStr(structuredInput.workingDirectory) ??
            optStr(structuredInput.dir))
          : undefined) ??
        (metisTerminalRec ? optStr(metisTerminalRec.cwd) : undefined);
      const outputSource =
        metisTerminalRec ?? (isRecord(rawOutput) ? rawOutput : undefined);
      const resolvedExitCode =
        exitCode ??
        (outputSource
          ? finiteNumber(
              outputSource.exitCode ??
                outputSource.exit_code ??
                outputSource.code,
            )
          : undefined);

      let stdout: string | undefined;
      let stderr: string | undefined;
      let combined: string | undefined;
      let wasTruncated =
        metisTerminalRec?.truncated === true || metisTerminalTruncated;

      if (
        outputSource &&
        (typeof outputSource.stdout === "string" ||
          typeof outputSource.stderr === "string")
      ) {
        if (
          typeof outputSource.stdout === "string" &&
          outputSource.stdout.length > 0
        ) {
          const b = boundTailWithFlag(
            outputSource.stdout,
            MAX_DESKTOP_VIEW_EXECUTE_CHARS,
          );
          stdout = b.text;
          if (b.truncated) wasTruncated = true;
        }
        if (
          typeof outputSource.stderr === "string" &&
          outputSource.stderr.length > 0
        ) {
          const b = boundTailWithFlag(
            outputSource.stderr,
            MAX_DESKTOP_VIEW_EXECUTE_CHARS,
          );
          stderr = b.text;
          if (b.truncated) wasTruncated = true;
        }
        if (
          !metisTerminalRec &&
          typeof outputTail === "string" &&
          outputTail.length > 0
        ) {
          const b = boundTailWithFlag(
            outputTail,
            MAX_DESKTOP_VIEW_EXECUTE_CHARS,
          );
          combined = b.text;
          if (b.truncated) wasTruncated = true;
        }
      } else if (
        metisTerminalRec &&
        (typeof metisTerminalRec.output === "string" ||
          typeof metisTerminalRec.outputTail === "string")
      ) {
        const rawTermText =
          typeof metisTerminalRec.output === "string"
            ? metisTerminalRec.output
            : (metisTerminalRec.outputTail as string);
        if (rawTermText.length > 0) {
          const b = boundTailWithFlag(
            rawTermText,
            MAX_DESKTOP_VIEW_EXECUTE_CHARS,
          );
          combined = b.text;
          if (b.truncated) wasTruncated = true;
        }
      } else if (
        !metisTerminalRec &&
        fullOutputText !== undefined &&
        fullOutputText.length > 0
      ) {
        const b = boundTailWithFlag(
          fullOutputText,
          MAX_DESKTOP_VIEW_EXECUTE_CHARS,
        );
        combined = b.text;
        if (b.truncated) wasTruncated = true;
      }

      const resolvedBrief = extractToolBrief({
        explicitBrief: brief,
        structuredInput,
        summary,
        command: resolvedCommand,
        name,
        ...(mcpServer ? { mcpServer } : {}),
        ...(mcpTool ? { mcpTool } : {}),
      });

      return parseMetisToolViewPayload({
        kind: "execute",
        command: resolvedCommand,
        ...(resolvedBrief ? { brief: resolvedBrief } : {}),
        ...(cwd ? { cwd } : {}),
        ...(stdout !== undefined ? { stdout } : {}),
        ...(stderr !== undefined ? { stderr } : {}),
        ...(combined !== undefined ? { combined } : {}),
        ...(resolvedExitCode !== undefined
          ? { exitCode: resolvedExitCode }
          : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      });
    }

    case "todo": {
      const items =
        extractTodoItemsFromSource(structuredInput) ??
        extractTodoItemsFromSource(rawOutput) ??
        extractTodoItemsFromSource(fullOutputText);
      if (items === undefined) return undefined;
      return parseMetisToolViewPayload({
        kind: "todo",
        items,
      });
    }

    case "ask_user": {
      const questions = parseAskUserQuestions(
        structuredInput,
        rawOutput,
        fullOutputText,
      );
      if (questions.length === 0) return undefined;
      return parseMetisToolViewPayload({
        kind: "ask_user",
        questions,
      });
    }

    case "fetch": {
      const baseName = stripToolNamespace(mcpTool ?? name).toLowerCase();
      const query = structuredInput
        ? (optStr(structuredInput.query) ??
          optStr(structuredInput.Query) ??
          optStr(structuredInput.q) ??
          optStr(structuredInput.search_query))
        : undefined;
      const url = sanitizeSafeHttpUrl(
        structuredInput
          ? (structuredInput.url ??
            structuredInput.Url ??
            structuredInput.uri ??
            structuredInput.href ??
            structuredInput.link)
          : undefined,
      );
      const parsedResults = parseWebSearchResults(rawOutput, fullOutputText);
      const isSearchMode =
        baseName.includes("search") ||
        (query !== undefined && url === undefined) ||
        (parsedResults.length > 0 && url === undefined);
      const mode: "search" | "fetch" = isSearchMode ? "search" : "fetch";

      let markdown: string | undefined;
      let wasTruncated = false;
      if (mode === "fetch" || parsedResults.length === 0) {
        const rawMarkdown =
          isRecord(rawOutput) && typeof rawOutput.markdown === "string"
            ? rawOutput.markdown
            : fullOutputText;
        if (rawMarkdown !== undefined && rawMarkdown.trim().length > 0) {
          const b = boundHeadWithFlag(
            rawMarkdown,
            MAX_DESKTOP_VIEW_WEB_MARKDOWN_CHARS,
          );
          markdown = b.text;
          if (b.truncated) wasTruncated = true;
        }
      }
      if (!query && !url && parsedResults.length === 0 && markdown === undefined) {
        return undefined;
      }
      return parseMetisToolViewPayload({
        kind: "web",
        mode,
        ...(query ? { query } : {}),
        ...(url ? { url } : {}),
        ...(mode === "search" && parsedResults.length > 0
          ? { results: parsedResults }
          : {}),
        ...(markdown !== undefined ? { markdown } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      });
    }

    case "skill": {
      const parsedOutRec = isRecord(rawOutput)
        ? rawOutput
        : fullOutputText
          ? parseMetisJsonObjectLenient(fullOutputText).record
          : undefined;
      const frontmatter = fullOutputText
        ? parseSkillFrontmatter(fullOutputText)
        : {};
      const toolLeaf = stripToolNamespace(mcpTool ?? name).toLowerCase();
      const rawAction = parsedOutRec ? optStr(parsedOutRec.action) : undefined;
      const action: "load" | "run" =
        rawAction === "run" ||
        toolLeaf === "skill_run" ||
        Boolean(structuredInput && optStr(structuredInput.script))
          ? "run"
          : "load";
      const path =
        (structuredInput
          ? (optStr(structuredInput.path) ??
            optStr(structuredInput.skillPath) ??
            optStr(structuredInput.skill_path) ??
            normalizeLocationPath(structuredInput))
          : undefined) ??
        (parsedOutRec
          ? (optStr(parsedOutRec.path) ?? optStr(parsedOutRec.skillPath))
          : undefined) ??
        locations[0]?.path;
      let pathDerivedName: string | undefined;
      if (path) {
        const parts = path.split(/[\\/]/).filter(Boolean);
        const last = parts[parts.length - 1];
        if (last && last.toLowerCase() === "skill.md" && parts.length >= 2) {
          pathDerivedName = parts[parts.length - 2];
        } else if (last) {
          pathDerivedName = last.replace(/\.md$/i, "");
        }
      }
      const explicitSkillName =
        (structuredInput
          ? (optStr(structuredInput.skill) ??
            optStr(structuredInput.name) ??
            optStr(structuredInput.skillName) ??
            optStr(structuredInput.skill_name) ??
            optStr(structuredInput.id))
          : undefined) ??
        (parsedOutRec
          ? (optStr(parsedOutRec.name) ??
            optStr(parsedOutRec.skillName) ??
            optStr(parsedOutRec.skill))
          : undefined) ??
        frontmatter.name ??
        pathDerivedName;
      const skillName = params.isMcpSemanticProjection
        ? explicitSkillName
        : (explicitSkillName ?? summary ?? name);
      if (!skillName) return undefined;
      const rawDesc =
        (structuredInput ? optStr(structuredInput.description) : undefined) ??
        (parsedOutRec
          ? (optStr(parsedOutRec.description) ?? optStr(parsedOutRec.summary))
          : undefined) ??
        frontmatter.description;
      const description = rawDesc
        ? truncateBoundedText(rawDesc, MAX_DESKTOP_VIEW_SKILL_DESC_CHARS)
        : undefined;
      const scopeRaw = parsedOutRec ? optStr(parsedOutRec.scope) : undefined;
      const scope =
        scopeRaw === "workspace" || scopeRaw === "user" || scopeRaw === "builtin"
          ? scopeRaw
          : undefined;
      const resourcePath =
        (structuredInput
          ? (optStr(structuredInput.resource_path) ??
            optStr(structuredInput.resourcePath))
          : undefined) ??
        (parsedOutRec ? optStr(parsedOutRec.resourcePath) : undefined);
      const resources =
        parsedOutRec && Array.isArray(parsedOutRec.resources)
          ? parsedOutRec.resources
              .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
              .slice(0, 16)
          : undefined;
      const inlineCommandsExecuted =
        parsedOutRec &&
        typeof parsedOutRec.inlineCommandsExecuted === "number" &&
        Number.isFinite(parsedOutRec.inlineCommandsExecuted)
          ? Math.max(0, Math.floor(parsedOutRec.inlineCommandsExecuted))
          : undefined;
      const script =
        (structuredInput
          ? (optStr(structuredInput.script) ?? optStr(structuredInput.script_path))
          : undefined) ??
        (parsedOutRec ? optStr(parsedOutRec.script) : undefined);
      const rawArgs =
        (structuredInput && Array.isArray(structuredInput.args)
          ? structuredInput.args
          : undefined) ??
        (parsedOutRec && Array.isArray(parsedOutRec.args)
          ? parsedOutRec.args
          : undefined);
      const args = rawArgs
        ? rawArgs.map((a) => String(a)).slice(0, 16)
        : undefined;
      const trustStatus = parsedOutRec ? optStr(parsedOutRec.trustStatus) : undefined;
      const runExitCode =
        parsedOutRec &&
        typeof parsedOutRec.exitCode === "number" &&
        Number.isFinite(parsedOutRec.exitCode)
          ? parsedOutRec.exitCode
          : undefined;
      const runStdout =
        action === "run"
          ? (parsedOutRec && typeof parsedOutRec.stdout === "string"
              ? parsedOutRec.stdout
              : parsedOutRec && typeof parsedOutRec.output === "string"
                ? parsedOutRec.output
                : fullOutputText)
          : undefined;
      const runStderr =
        action === "run"
          ? (parsedOutRec && typeof parsedOutRec.stderr === "string"
              ? parsedOutRec.stderr
              : typeof parsedOutRec?.error === "string"
                ? parsedOutRec.error
                : undefined)
          : undefined;
      const truncated = parsedOutRec?.truncated === true ? true : undefined;

      return parseMetisToolViewPayload({
        kind: "skill",
        ...(action !== "load" ? { action } : {}),
        name: skillName,
        ...(path ? { path } : {}),
        ...(description ? { description } : {}),
        ...(scope ? { scope } : {}),
        ...(resourcePath ? { resourcePath } : {}),
        ...(resources && resources.length > 0 ? { resources } : {}),
        ...(inlineCommandsExecuted !== undefined ? { inlineCommandsExecuted } : {}),
        ...(script ? { script } : {}),
        ...(args && args.length > 0 ? { args } : {}),
        ...(trustStatus ? { trustStatus } : {}),
        ...(runExitCode !== undefined ? { exitCode: runExitCode } : {}),
        ...(runStdout ? { stdout: runStdout } : {}),
        ...(runStderr ? { stderr: runStderr } : {}),
        ...(truncated ? { truncated } : {}),
      });
    }

    case "subagent": {
      const subagentRawInput =
        typeof rawInputTextFallback === "string"
          ? rawInputTextFallback
          : effectiveRawInput;
      return buildSubagentToolViewPayload({
        name,
        ...(mcpServer ? { mcpServer } : {}),
        ...(mcpTool ? { mcpTool } : {}),
        ...(status ? { status } : {}),
        ...(summary ? { summary } : {}),
        ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
        ...(structuredInput ? { structuredInput } : {}),
        ...(subagentRawInput !== undefined ? { rawInput: subagentRawInput } : {}),
        ...(rawOutput !== undefined ? { rawOutput } : {}),
        ...(fullOutputText !== undefined ? { fullOutputText } : {}),
      });
    }

    default:
      return undefined;
  }
}

/**
 * Build a bounded canonical `MetisToolViewPayload` across all 11 view kinds
 * (`read`, `search`, `edit`, `delete_move`, `execute`, `todo`, `ask_user`,
 * `web`, `skill`, `subagent`, `mcp`) for both DSH live WS frames and legacy un-updated
 * servers whose `inputPreview` may be 500-char `"…"`-truncated JSON.
 */
export function buildDesktopToolViewPayload(
  input: BuildDesktopToolViewPayloadInput,
): MetisToolViewPayload | undefined {
  if (input.explicitViewPayload !== undefined) {
    const parsed = parseMetisToolViewPayload(input.explicitViewPayload);
    if (parsed) return parsed;
  }

  const {
    name,
    toolKind,
    summary,
    brief,
    rawInput,
    rawOutput,
    inputPreview,
    outputPreview,
    outputTail,
    explicitDiff,
    locations = [],
    diff,
    command,
    cwd,
    exitCode,
    mcpServer,
    mcpTool,
    mcpSemanticKind,
    delegatedChildSessionId,
    knownMcpServers,
    hashedBuiltinMcpServers,
  } = input;

  const effectiveRawInput = rawInput !== undefined ? rawInput : inputPreview;
  const rawStructuredInput = parseLenientToolInput(rawInput, inputPreview);
  const parsedMcp =
    toolKind === "mcp" ||
    mcpServer !== undefined ||
    mcpTool !== undefined ||
    isLazyMcpToolName(name)
      ? parseMcpToolCall({
          name,
          rawInput: effectiveRawInput,
          structuredInput: rawStructuredInput,
          explicitServer: mcpServer,
          explicitTool: mcpTool,
          knownMcpServers,
          ...(hashedBuiltinMcpServers ? { hashedBuiltinMcpServers } : {}),
        })
      : undefined;
  const isBareWorkTool =
    !parsedMcp?.isMcp &&
    !parsedMcp?.mcpServer &&
    !mcpServer &&
    isBareMetisWorkToolName(name);
  const resolvedMcpServer =
    parsedMcp?.mcpServer ??
    mcpServer ??
    (isBareWorkTool ? METIS_WORK_MCP_SERVER : undefined);
  const resolvedMcpTool =
    parsedMcp?.mcpTool ??
    mcpTool ??
    (isBareWorkTool ? name.trim().toLowerCase() : undefined);
  const effectiveToolKind: MetisToolKind = isBareWorkTool ? "mcp" : toolKind;
  const structuredInput = parsedMcp?.isLazyCall
    ? parsedMcp.unwrappedInput
    : (parsedMcp?.unwrappedInput ?? rawStructuredInput);
  const effectiveExtractionRawInput = parsedMcp?.isLazyCall
    ? parsedMcp.unwrappedInput
    : (parsedMcp?.unwrappedInput ?? effectiveRawInput);
  const effectiveBrief = brief ?? parsedMcp?.toolSummary;

  const fullOutputText =
    (typeof outputTail === "string" && outputTail.length > 0
      ? outputTail
      : undefined) ??
    extractTextFromRawOutput(rawOutput) ??
    (typeof outputPreview === "string" && outputPreview.length > 0
      ? outputPreview
      : undefined);

  if (effectiveToolKind === "mcp") {
    const resolvedSemanticKind: MetisMcpSemanticKind | undefined =
      mcpSemanticKind ??
      parsedMcp?.explicitSemanticKind ??
      classifyMcpSemanticKind({
        mcpServer: resolvedMcpServer,
        mcpTool: resolvedMcpTool,
        isLazyCall: parsedMcp?.isLazyCall,
        annotations: parsedMcp?.annotations,
      });

    if (resolvedSemanticKind && !isMetisWorkMcpServer(resolvedMcpServer)) {
      const extractedCmd =
        command ??
        (resolvedSemanticKind === "execute"
          ? extractToolCommand({
              structuredInput,
              toolKind: "execute",
            })
          : undefined);
      const semanticPayload = buildSemanticDesktopToolViewPayload({
        targetKind: resolvedSemanticKind,
        name: resolvedMcpTool ?? name,
        status: input.status,
        summary,
        brief: effectiveBrief,
        effectiveRawInput: effectiveExtractionRawInput,
        rawInputTextFallback: effectiveRawInput,
        structuredInput,
        rawOutput,
        outputPreview,
        outputTail,
        fullOutputText,
        explicitDiff,
        locations,
        diff,
        command: extractedCmd,
        cwd,
        exitCode,
        mcpServer: resolvedMcpServer,
        mcpTool: resolvedMcpTool,
        mcpSemanticKind: resolvedSemanticKind,
        ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
        isMcpSemanticProjection: true,
      });
      if (
        semanticPayload &&
        isRichMcpSemanticPayload(semanticPayload, {
          structuredInput,
          rawOutput,
          fullOutputText,
          toolName: resolvedMcpTool ?? name,
          mcpServer: resolvedMcpServer,
        })
      ) {
        return semanticPayload;
      }
    }

    const resolvedTool = resolvedMcpTool ?? (stripToolNamespace(name) || name);
    const args = boundMcpArgs(structuredInput);
    let resultText: string | undefined;
    let wasTruncated = false;
    if (fullOutputText !== undefined && fullOutputText.length > 0) {
      const b = boundHeadWithFlag(
        fullOutputText,
        MAX_DESKTOP_VIEW_MCP_RESULT_CHARS,
      );
      resultText = b.text;
      if (b.truncated) wasTruncated = true;
    }
    return parseMetisToolViewPayload({
      kind: "mcp",
      ...(resolvedMcpServer ? { server: resolvedMcpServer } : {}),
      tool: resolvedTool,
      ...(args ? { args } : {}),
      ...(resultText !== undefined ? { resultText } : {}),
      ...(wasTruncated ? { truncated: true } : {}),
    });
  }

  return buildSemanticDesktopToolViewPayload({
    targetKind: toolKind,
    name,
    status: input.status,
    summary,
    brief: effectiveBrief,
    effectiveRawInput: effectiveExtractionRawInput,
    rawInputTextFallback: effectiveRawInput,
    structuredInput,
    rawOutput,
    outputPreview,
    outputTail,
    fullOutputText,
    explicitDiff,
    locations,
    diff,
    command,
    cwd,
    exitCode,
    mcpServer: resolvedMcpServer,
    mcpTool: resolvedMcpTool,
    mcpSemanticKind,
    ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
  });
}

export interface EnrichToolCallFieldsInput {
  readonly name?: string;
  readonly toolKind?: string;
  readonly status?: "running" | "done" | "error";
  readonly summary?: string;
  readonly brief?: string;
  readonly isSubagent?: boolean;
  readonly delegatedChildSessionId?: string;
  readonly originChildSessionId?: string;
  readonly parentToolCallId?: string;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly inputPreview?: string;
  readonly outputPreview?: string;
  readonly outputTail?: string;
  readonly exitCode?: number;
  readonly locations?: unknown;
  readonly diff?: unknown;
  readonly viewPayload?: unknown;
  readonly command?: unknown;
  readonly mcpServer?: string;
  readonly mcpTool?: string;
  readonly mcpSemanticKind?: MetisMcpSemanticKind | (string & {});
  readonly knownMcpServers?: readonly string[];
  readonly hashedBuiltinMcpServers?: readonly string[];
  readonly meta?: Rec;
  readonly existing?: Pick<
    ToolCallItem,
    | "toolKind"
    | "brief"
    | "locations"
    | "diff"
    | "viewPayload"
    | "outputTail"
    | "command"
    | "mcpServer"
    | "mcpTool"
    | "mcpSemanticKind"
    | "parentToolCallId"
    | "delegatedChildSessionId"
    | "originChildSessionId"
  >;
}

export interface EnrichedToolCallFields {
  readonly toolKind: MetisToolKind;
  readonly brief?: string;
  readonly locations?: readonly MetisToolLocation[];
  readonly diff?: MetisToolDiffPreview;
  readonly viewPayload?: MetisToolViewPayload;
  readonly command?: string;
  readonly mcpServer?: string;
  readonly mcpTool?: string;
  readonly mcpSemanticKind?: MetisMcpSemanticKind;
  readonly parentToolCallId?: string;
  readonly delegatedChildSessionId?: string;
  readonly originChildSessionId?: string;
}

function mergeMcpToolViewPayload(
  existing: Extract<MetisToolViewPayload, { kind: "mcp" }>,
  built: Extract<MetisToolViewPayload, { kind: "mcp" }>,
): Extract<MetisToolViewPayload, { kind: "mcp" }> {
  const mergedServer = built.server ?? existing.server;
  const mergedTool =
    built.tool && !isLazyMcpToolName(built.tool)
      ? built.tool
      : existing.tool || built.tool;
  const mergedArgs =
    built.args && Object.keys(built.args).length > 0
      ? built.args
      : (existing.args ?? built.args);
  const mergedResultText =
    built.resultText !== undefined && built.resultText.length > 0
      ? built.resultText
      : (existing.resultText ?? built.resultText);
  const mergedTruncated = built.truncated ?? existing.truncated;
  return {
    kind: "mcp",
    ...(mergedServer !== undefined ? { server: mergedServer } : {}),
    tool: mergedTool,
    ...(mergedArgs !== undefined ? { args: mergedArgs } : {}),
    ...(mergedResultText !== undefined ? { resultText: mergedResultText } : {}),
    ...(mergedTruncated !== undefined ? { truncated: mergedTruncated } : {}),
  };
}

function mergeViewPayloadWithExisting(
  built: MetisToolViewPayload | undefined,
  existing: MetisToolViewPayload | undefined,
  hasExplicitServerPayload: boolean,
): MetisToolViewPayload | undefined {
  if (hasExplicitServerPayload && built) {
    if (built.kind === "subagent" && existing?.kind === "subagent") {
      return mergeSubagentToolViewPayload(existing, built);
    }
    if (built.kind === "mcp" && existing?.kind === "mcp") {
      return mergeMcpToolViewPayload(existing, built);
    }
    if (
      built.kind === "execute" &&
      existing?.kind === "execute" &&
      built.brief === undefined &&
      existing.brief !== undefined
    ) {
      return { ...built, brief: existing.brief };
    }
    return built;
  }
  if (!built) return existing;
  if (
    !hasExplicitServerPayload &&
    built.kind === "mcp" &&
    existing &&
    existing.kind !== "mcp"
  ) {
    return existing;
  }
  if (!existing || existing.kind !== built.kind) return built;

  if (built.kind === "subagent" && existing.kind === "subagent") {
    return mergeSubagentToolViewPayload(existing, built);
  }
  if (built.kind === "mcp" && existing.kind === "mcp") {
    return mergeMcpToolViewPayload(existing, built);
  }

  if (built.kind === "execute" && existing.kind === "execute") {
    const mergedBrief = built.brief ?? existing.brief;
    const builtHasOutput =
      built.stdout !== undefined ||
      built.stderr !== undefined ||
      built.combined !== undefined;
    const existingHasOutput =
      existing.stdout !== undefined ||
      existing.stderr !== undefined ||
      existing.combined !== undefined;
    if (!builtHasOutput && existingHasOutput) {
      return {
        ...existing,
        command: built.command || existing.command,
        ...(mergedBrief !== undefined ? { brief: mergedBrief } : {}),
        ...(built.cwd !== undefined ? { cwd: built.cwd } : {}),
        ...(built.exitCode !== undefined ? { exitCode: built.exitCode } : {}),
      };
    }
    if (mergedBrief !== undefined && built.brief === undefined) {
      return { ...built, brief: mergedBrief };
    }
  }
  if (built.kind === "search" && existing.kind === "search") {
    const mergedQuery = built.query ?? existing.query;
    const mergedScope = built.scope ?? existing.scope;
    if (
      (mergedQuery !== undefined && built.query === undefined) ||
      (mergedScope !== undefined && built.scope === undefined)
    ) {
      return {
        ...built,
        ...(mergedQuery !== undefined ? { query: mergedQuery } : {}),
        ...(mergedScope !== undefined ? { scope: mergedScope } : {}),
      };
    }
  }
  if (
    built.kind === "read" &&
    existing.kind === "read" &&
    built.content.length === 0 &&
    existing.content.length > 0
  ) {
    return existing;
  }
  return built;
}

/**
 * Enrich a tool call with canonical Protocol v2 structured metadata.
 * Preserves server-supplied fields when present, and derives missing fields
 * cleanly from raw inputs/outputs/meta for DSH live WS frames and legacy servers.
 */
export function enrichToolCallFields(
  input: EnrichToolCallFieldsInput,
): EnrichedToolCallFields {
  const meta = input.meta;
  const claudeCodeMeta =
    meta && isRecord(meta.claudeCode) ? meta.claudeCode : undefined;
  const existing = input.existing;

  const originChildSessionId =
    optStr(input.originChildSessionId) ??
    (meta ? optStr(meta.originChildSessionId) : undefined) ??
    existing?.originChildSessionId;

  const delegatedChildSessionId = originChildSessionId
    ? undefined
    : (optStr(input.delegatedChildSessionId) ??
      (meta
        ? (optStr(meta.delegatedChildSessionId) ?? optStr(meta.childSessionId))
        : undefined) ??
      existing?.delegatedChildSessionId);

  const parentToolCallId =
    optStr(input.parentToolCallId) ??
    (meta ? optStr(meta.parentToolCallId) : undefined) ??
    (claudeCodeMeta ? optStr(claudeCodeMeta.parentToolUseId) : undefined) ??
    existing?.parentToolCallId;

  const effectiveRawInput =
    input.rawInput !== undefined ? input.rawInput : input.inputPreview;
  const structuredInput = parseLenientToolInput(
    input.rawInput,
    input.inputPreview,
  );

  const parsedMcp = parseMcpToolCall({
    name: input.name,
    rawInput: effectiveRawInput,
    structuredInput,
    explicitServer: input.mcpServer,
    explicitTool: input.mcpTool,
    meta,
    knownMcpServers: input.knownMcpServers,
    ...(input.hashedBuiltinMcpServers
      ? { hashedBuiltinMcpServers: input.hashedBuiltinMcpServers }
      : {}),
  });
  const isBareWorkTool =
    !parsedMcp.isMcp &&
    !parsedMcp.mcpServer &&
    !input.mcpServer &&
    !existing?.mcpServer &&
    isBareMetisWorkToolName(input.name);
  const mcpServer =
    parsedMcp.mcpServer ??
    existing?.mcpServer ??
    (isBareWorkTool ? METIS_WORK_MCP_SERVER : undefined);
  const mcpTool =
    parsedMcp.mcpTool ??
    existing?.mcpTool ??
    (isBareWorkTool && input.name ? input.name.trim().toLowerCase() : undefined);

  const classifiedKind = classifyDesktopToolKind({
    name: input.name,
    toolKind: input.toolKind,
    isSubagent:
      input.isSubagent === true ||
      (!originChildSessionId && meta?.isSubagent === true),
    delegatedChildSessionId,
    mcpServer,
  });
  const toolKind: MetisToolKind =
    classifiedKind !== "other"
      ? classifiedKind
      : (existing?.toolKind ?? "other");

  const explicitSemanticKind =
    parseMetisMcpSemanticKind(input.mcpSemanticKind) ??
    parsedMcp.explicitSemanticKind;
  const mcpSemanticKind: MetisMcpSemanticKind | undefined =
    toolKind === "mcp"
      ? (explicitSemanticKind ??
        classifyMcpSemanticKind({
          mcpServer,
          mcpTool,
          rawKind: input.toolKind,
          isLazyCall: parsedMcp.isLazyCall,
          annotations: parsedMcp.annotations,
          explicitSemanticKind,
        }) ??
        existing?.mcpSemanticKind)
      : undefined;

  const effectiveInput = parsedMcp.isLazyCall
    ? parsedMcp.unwrappedInput
    : (parsedMcp.unwrappedInput ?? structuredInput);
  const effectiveExtractionRawInput = parsedMcp.isLazyCall
    ? parsedMcp.unwrappedInput
    : (parsedMcp.unwrappedInput ?? effectiveRawInput);

  const extractedLocations = extractLocationsFromInputs(
    input.locations ?? meta?.locations,
    effectiveExtractionRawInput,
    effectiveInput,
  );
  const locations: MetisToolLocation[] | undefined =
    extractedLocations.length > 0
      ? extractedLocations
      : existing?.locations
        ? [...existing.locations]
        : undefined;

  const extractedDiff = isMetisWorkMcpServer(mcpServer)
    ? undefined
    : extractDiffPreview({
        explicitDiff: input.diff ?? meta?.diff,
        rawInput: effectiveExtractionRawInput,
        rawOutput:
          input.rawOutput !== undefined
            ? input.rawOutput
            : (input.outputTail ?? input.outputPreview),
        structuredInput: effectiveInput,
        name: input.name,
        toolKind,
        mcpTool,
        mcpSemanticKind,
        fallbackPath: locations?.[0]?.path,
      });
  const diff = isMetisWorkMcpServer(mcpServer)
    ? undefined
    : (extractedDiff ?? existing?.diff);

  let finalLocations = locations;
  if (diff?.path) {
    const baseLocs = finalLocations ? [...finalLocations] : [];
    if (
      baseLocs.length < MAX_TOOL_LOCATIONS &&
      !baseLocs.some((loc) => loc.path === diff.path)
    ) {
      baseLocs.push({ path: diff.path });
      finalLocations = baseLocs;
    }
  }

  const command =
    extractToolCommand({
      explicitCommand: input.command ?? meta?.command,
      structuredInput: effectiveInput,
      toolKind: mcpSemanticKind ?? toolKind,
    }) ?? existing?.command;

  const rawExplicitViewPayload = input.viewPayload ?? meta?.viewPayload;
  const parsedExplicitViewPayload =
    rawExplicitViewPayload !== undefined
      ? parseMetisToolViewPayload(rawExplicitViewPayload)
      : undefined;
  const explicitBrief =
    optStr(input.brief) ??
    (meta ? optStr(meta.brief) : undefined) ??
    parsedMcp.toolSummary ??
    (parsedExplicitViewPayload?.kind === "execute"
      ? parsedExplicitViewPayload.brief
      : undefined);
  const briefStructuredInput =
    structuredInput && effectiveInput && structuredInput !== effectiveInput
      ? { ...effectiveInput, ...structuredInput }
      : (structuredInput ?? effectiveInput);
  const briefSummary =
    input.summary &&
    mcpTool &&
    input.summary.trim().toLowerCase() === mcpTool.trim().toLowerCase()
      ? undefined
      : input.summary;
  const brief =
    extractToolBrief({
      explicitBrief,
      structuredInput: briefStructuredInput,
      summary: briefSummary,
      command,
      name: input.name,
      ...(mcpServer ? { mcpServer } : {}),
      ...(mcpTool ? { mcpTool } : {}),
    }) ?? existing?.brief;

  const isStatelessLazyMcpFallback = Boolean(
    parsedExplicitViewPayload?.kind === "mcp" &&
      isLazyMcpToolName(parsedExplicitViewPayload.tool) &&
      !parsedExplicitViewPayload.server &&
      (existing?.viewPayload?.kind === "subagent" ||
        Boolean(existing?.mcpServer && existing?.mcpTool)),
  );
  const useExplicitViewPayload =
    parsedExplicitViewPayload !== undefined && !isStatelessLazyMcpFallback;
  const fallbackExplicitResultText =
    isStatelessLazyMcpFallback && parsedExplicitViewPayload?.kind === "mcp"
      ? parsedExplicitViewPayload.resultText
      : undefined;

  const builtViewPayload =
    useExplicitViewPayload
      ? parsedExplicitViewPayload
      : buildDesktopToolViewPayload({
      name: input.name ?? "tool",
      toolKind,
      status: input.status,
      summary: input.summary,
      ...(brief ? { brief } : {}),
      rawInput: input.rawInput,
      rawOutput: input.rawOutput,
      inputPreview: input.inputPreview,
      outputPreview: input.outputPreview,
      outputTail:
        input.outputTail ?? fallbackExplicitResultText ?? existing?.outputTail,
      explicitDiff: input.diff ?? meta?.diff,
      locations: finalLocations,
      diff,
      command,
      exitCode: input.exitCode,
      mcpServer,
      mcpTool,
      ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
      ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
      ...(input.knownMcpServers ? { knownMcpServers: input.knownMcpServers } : {}),
      ...(input.hashedBuiltinMcpServers
        ? { hashedBuiltinMcpServers: input.hashedBuiltinMcpServers }
        : {}),
    });
  let viewPayload = mergeViewPayloadWithExisting(
    builtViewPayload,
    existing?.viewPayload,
    useExplicitViewPayload,
  );
  if (viewPayload?.kind === "execute" && !viewPayload.brief && brief) {
    viewPayload = { ...viewPayload, brief };
  }

  return {
    toolKind,
    ...(brief ? { brief } : {}),
    ...(finalLocations && finalLocations.length > 0
      ? { locations: finalLocations }
      : {}),
    ...(diff ? { diff } : {}),
    ...(viewPayload ? { viewPayload } : {}),
    ...(command ? { command } : {}),
    ...(mcpServer ? { mcpServer } : {}),
    ...(mcpTool ? { mcpTool } : {}),
    ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
    ...(parentToolCallId ? { parentToolCallId } : {}),
    ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
    ...(originChildSessionId ? { originChildSessionId } : {}),
  };
}

/**
 * Classify a slash command name into a canonical `MetisCommandCategory`.
 */
export function classifySlashCommandCategory(
  commandName: string,
): MetisCommandCategory {
  const normalized = commandName.trim().replace(/^\/+/, "").toLowerCase();
  return MUTATION_SLASH_COMMANDS.has(normalized) ? "mutation" : "query";
}

export interface ParsedSlashCommandInvocation {
  readonly commandName: string;
  readonly commandArgs?: string;
  readonly commandCategory: MetisCommandCategory;
}

/**
 * Parse a slash command line or bare command invocation into canonical
 * `commandName`, optional `commandArgs`, and `commandCategory`.
 */
export function parseSlashCommandInvocation(
  input: string,
  explicitCategory?: unknown,
): ParsedSlashCommandInvocation {
  const trimmed = input.trim();
  if (!trimmed) {
    return {
      commandName: "",
      commandCategory: parseMetisCommandCategory(explicitCategory) ?? "query",
    };
  }
  const withoutSlash = trimmed.replace(/^\/+/, "");
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(withoutSlash);
  if (!match?.[1]) {
    return {
      commandName: "",
      commandCategory: parseMetisCommandCategory(explicitCategory) ?? "query",
    };
  }
  const commandName = match[1].trim().toLowerCase();
  const rawArgs = match[2]?.trim();
  const commandCategory =
    parseMetisCommandCategory(explicitCategory) ??
    classifySlashCommandCategory(commandName);
  return {
    commandName,
    ...(rawArgs ? { commandArgs: rawArgs } : {}),
    commandCategory,
  };
}
