import {
  MCP_SYNTHETIC_INPUT_KEYS,
  METIS_WORK_MCP_SERVER,
  buildSubagentToolViewPayload,
  classifyMcpSemanticKind,
  classifyMetisToolKind,
  extractToolBrief,
  isBareMetisWorkToolName,
  isLazyMcpToolName,
  isMetisWorkMcpServer,
  parseMcpToolCall,
  parseMetisToolViewPayload,
  stripMcpSyntheticInputKeys,
  stripToolNamespace,
  type MetisToolKind,
  type MetisToolViewPayload,
} from "@metis/protocol/runtime";

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const LAZY_MCP_ARGS_KEYS: ReadonlySet<string> = new Set([
  "Arguments",
  "arguments",
  "args",
  "input",
]);

const LAZY_MCP_WRAPPER_KEYS: ReadonlySet<string> = new Set([
  "ServerName",
  "serverName",
  "server_name",
  "ToolName",
  "toolName",
  "tool_name",
  "Arguments",
  "arguments",
]);

const HEX_4_RE = /^[0-9a-fA-F]{4}$/;
const MAX_LCS_CELLS = 40_000;
export const MAX_PARTIAL_JSON_SCAN_CHARS = 256 * 1024;
const MAX_EXTRACTED_FIELDS = 256;

const LANGUAGE_BY_EXT: Readonly<Record<string, string>> = {
  ts: "typescript",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  md: "markdown",
  mdx: "markdown",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "fish",
  ps1: "powershell",
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  dockerfile: "dockerfile",
};

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function skipWs(input: string, index: number): number {
  let i = index;
  const len = input.length;
  while (i < len && isWhitespace(input.charCodeAt(i))) {
    i += 1;
  }
  return i;
}

interface ReadStringResult {
  readonly value: string;
  readonly nextIndex: number;
  readonly closed: boolean;
}

function readLenientJsonString(
  input: string,
  openQuoteIndex: number,
): ReadStringResult {
  const len = input.length;
  let i = openQuoteIndex + 1;
  let out = "";

  while (i < len) {
    const ch = input[i]!;
    if (ch === '"') {
      return { value: out, nextIndex: i + 1, closed: true };
    }
    if (ch === "\\") {
      if (i + 1 >= len) {
        // Lone trailing backslash at chunk boundary: stop before it.
        return { value: out, nextIndex: len, closed: false };
      }
      const esc = input[i + 1]!;
      switch (esc) {
        case '"':
          out += '"';
          i += 2;
          break;
        case "\\":
          out += "\\";
          i += 2;
          break;
        case "/":
          out += "/";
          i += 2;
          break;
        case "b":
          out += "\b";
          i += 2;
          break;
        case "f":
          out += "\f";
          i += 2;
          break;
        case "n":
          out += "\n";
          i += 2;
          break;
        case "r":
          out += "\r";
          i += 2;
          break;
        case "t":
          out += "\t";
          i += 2;
          break;
        case "u": {
          if (i + 6 > len) {
            // Incomplete \uXXXX escape at chunk boundary: stop before \u.
            return { value: out, nextIndex: len, closed: false };
          }
          const hex = input.slice(i + 2, i + 6);
          if (!HEX_4_RE.test(hex)) {
            if (i + 6 >= len) {
              return { value: out, nextIndex: len, closed: false };
            }
            out += "\\u";
            i += 2;
            break;
          }
          const codeUnit = Number.parseInt(hex, 16);
          // Avoid emitting an unpaired high surrogate right at a chunk boundary.
          if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            if (i + 6 >= len) {
              return { value: out, nextIndex: len, closed: false };
            }
            if (input[i + 6] === "\\") {
              if (i + 12 > len) {
                return { value: out, nextIndex: len, closed: false };
              }
              if (input[i + 7] === "u") {
                const lowHex = input.slice(i + 8, i + 12);
                if (HEX_4_RE.test(lowHex)) {
                  const lowUnit = Number.parseInt(lowHex, 16);
                  if (lowUnit >= 0xdc00 && lowUnit <= 0xdfff) {
                    out += String.fromCharCode(codeUnit, lowUnit);
                    i += 12;
                    break;
                  }
                }
              }
            }
          }
          out += String.fromCharCode(codeUnit);
          i += 6;
          break;
        }
        default:
          out += esc;
          i += 2;
          break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }

  return { value: out, nextIndex: len, closed: false };
}

function skipBalancedContainer(
  input: string,
  startIndex: number,
): { readonly nextIndex: number; readonly closed: boolean } {
  const len = input.length;
  let i = startIndex;
  let depth = 0;
  let inString = false;

  while (i < len) {
    const ch = input[i]!;
    if (inString) {
      if (ch === "\\") {
        if (i + 1 >= len) {
          return { nextIndex: len, closed: false };
        }
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      i += 1;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth -= 1;
      i += 1;
      if (depth <= 0) {
        return { nextIndex: i, closed: true };
      }
      continue;
    }
    i += 1;
  }

  return { nextIndex: len, closed: false };
}

/**
 * Leniently scan an incomplete or truncated JSON object (such as live DSH
 * `tool-call-delta` `argumentsDelta` buffers or old-server 500-char `"…"`-truncated
 * JSON previews) and extract all top-level string fields, including the trailing
 * field whose closing quote/brace has not yet arrived.
 *
 * Properly decodes JSON escapes (`\n`, `\r`, `\t`, `\"`, `\\`, `\/`, `\uXXXX`)
 * and safely stops before any incomplete trailing escape sequence.
 */
export function extractPartialJsonStrings(
  partialJson: string,
): Readonly<Record<string, string>> {
  if (typeof partialJson !== "string" || partialJson.length === 0) {
    return {};
  }

  let input =
    partialJson.length > MAX_PARTIAL_JSON_SCAN_CHARS
      ? partialJson.slice(0, MAX_PARTIAL_JSON_SCAN_CHARS)
      : partialJson;
  const trimmedEnd = input.trimEnd();
  // Strip legacy 500-char preview truncation ellipsis ("…") when the object is unclosed.
  if (!trimmedEnd.endsWith("}") && trimmedEnd.endsWith("…")) {
    input = trimmedEnd.slice(0, -1);
  }

  let i = skipWs(input, 0);
  const len = input.length;
  if (i >= len || input[i] !== "{") {
    return {};
  }
  i += 1;

  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  let fieldCount = 0;

  while (i < len && fieldCount < MAX_EXTRACTED_FIELDS) {
    i = skipWs(input, i);
    while (i < len && input[i] === ",") {
      i = skipWs(input, i + 1);
    }
    if (i >= len || input[i] === "}") {
      break;
    }
    if (input[i] !== '"') {
      break;
    }

    const keyRes = readLenientJsonString(input, i);
    if (!keyRes.closed) {
      break;
    }
    const key = keyRes.value;
    i = skipWs(input, keyRes.nextIndex);
    if (i >= len || input[i] !== ":") {
      break;
    }
    i = skipWs(input, i + 1);
    if (i >= len) {
      break;
    }

    const ch = input[i]!;
    if (ch === '"') {
      const valRes = readLenientJsonString(input, i);
      if (key.length > 0 && !FORBIDDEN_KEYS.has(key)) {
        if (!(key in out)) fieldCount += 1;
        out[key] = valRes.value;
      }
      if (!valRes.closed) {
        break;
      }
      i = valRes.nextIndex;
      continue;
    }

    if (ch === "{" || ch === "[") {
      const skipped = skipBalancedContainer(input, i);
      if (!skipped.closed) {
        break;
      }
      i = skipped.nextIndex;
      continue;
    }

    // Primitive value (number, boolean, null): skip to next delimiter.
    while (
      i < len &&
      input[i] !== "," &&
      input[i] !== "}" &&
      !isWhitespace(input.charCodeAt(i))
    ) {
      i += 1;
    }
  }

  return { ...out };
}

/**
 * Leniently scan an incomplete or truncated JSON object and extract top-level
 * string fields from the first nested object (or stringified JSON object) whose
 * property name is in `targetKeys` (e.g. `call_mcp_tool`'s `"Arguments": { ... }`).
 */
export function extractPartialNestedJsonStrings(
  partialJson: string,
  targetKeys: ReadonlySet<string> = LAZY_MCP_ARGS_KEYS,
): Readonly<Record<string, string>> {
  if (typeof partialJson !== "string" || partialJson.length === 0) {
    return {};
  }

  let input =
    partialJson.length > MAX_PARTIAL_JSON_SCAN_CHARS
      ? partialJson.slice(0, MAX_PARTIAL_JSON_SCAN_CHARS)
      : partialJson;
  const trimmedEnd = input.trimEnd();
  if (!trimmedEnd.endsWith("}") && trimmedEnd.endsWith("…")) {
    input = trimmedEnd.slice(0, -1);
  }

  let i = skipWs(input, 0);
  const len = input.length;
  if (i >= len || input[i] !== "{") {
    return {};
  }
  i += 1;

  let fieldCount = 0;
  while (i < len && fieldCount < MAX_EXTRACTED_FIELDS) {
    i = skipWs(input, i);
    while (i < len && input[i] === ",") {
      i = skipWs(input, i + 1);
    }
    if (i >= len || input[i] === "}") {
      break;
    }
    if (input[i] !== '"') {
      break;
    }

    const keyRes = readLenientJsonString(input, i);
    if (!keyRes.closed) {
      break;
    }
    const key = keyRes.value;
    fieldCount += 1;
    i = skipWs(input, keyRes.nextIndex);
    if (i >= len || input[i] !== ":") {
      break;
    }
    i = skipWs(input, i + 1);
    if (i >= len) {
      break;
    }

    const ch = input[i]!;
    if (targetKeys.has(key)) {
      if (ch === "{") {
        return extractPartialJsonStrings(input.slice(i));
      }
      if (ch === '"') {
        const valRes = readLenientJsonString(input, i);
        const decoded = valRes.value.trimStart();
        if (decoded.startsWith("{")) {
          return extractPartialJsonStrings(decoded);
        }
        if (!valRes.closed) break;
        i = valRes.nextIndex;
        continue;
      }
    }

    if (ch === '"') {
      const valRes = readLenientJsonString(input, i);
      if (!valRes.closed) break;
      i = valRes.nextIndex;
      continue;
    }
    if (ch === "{" || ch === "[") {
      const skipped = skipBalancedContainer(input, i);
      if (!skipped.closed) break;
      i = skipped.nextIndex;
      continue;
    }
    while (
      i < len &&
      input[i] !== "," &&
      input[i] !== "}" &&
      !isWhitespace(input.charCodeAt(i))
    ) {
      i += 1;
    }
  }

  return {};
}

function firstNonEmpty(
  fields: Readonly<Record<string, string>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const raw = fields[key];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function firstDefined(
  fields: Readonly<Record<string, string>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      const raw = fields[key];
      if (typeof raw === "string") return raw;
    }
  }
  return undefined;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const parts = text.split(/\r?\n/);
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

function countBeforeAfterLines(
  before: string,
  after: string,
): { readonly added: number; readonly removed: number } {
  const aLines = splitLines(before);
  const bLines = splitLines(after);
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
  if (m * n <= MAX_LCS_CELLS) {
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

function countUnifiedLines(
  unified: string,
): { readonly added: number; readonly removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of unified.split(/\r?\n/)) {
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

function extractFirstPatchPath(patchText: string): string | undefined {
  for (const line of patchText.split(/\r?\n/)) {
    const applyPatchMatch =
      /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/.exec(line);
    if (applyPatchMatch?.[1]) {
      const candidate = applyPatchMatch[1].trim();
      if (candidate.length > 0) return candidate;
    }
    if (line.startsWith("+++ ")) {
      const rest = line.slice(4).split("\t")[0]?.trim();
      if (rest && rest !== "/dev/null") {
        return rest.startsWith("b/") ? rest.slice(2) : rest;
      }
    }
  }
  return undefined;
}

export function inferLanguageFromFilePath(path: string): string | undefined {
  const normalized = path.trim().replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  if (!base) return undefined;
  if (base === "dockerfile" || base.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return undefined;
  const ext = base.slice(dotIdx + 1);
  return LANGUAGE_BY_EXT[ext];
}

function deriveSkillNameFromPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const parts = path.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (last && last.toLowerCase() === "skill.md" && parts.length >= 2) {
    return parts[parts.length - 2];
  }
  if (last) {
    return last.replace(/\.md$/i, "");
  }
  return undefined;
}

export interface BuildStreamingToolViewPayloadOptions {
  readonly mcpServer?: string;
  readonly mcpTool?: string;
  readonly mcpSemanticKind?: MetisToolKind;
  readonly knownMcpServers?: readonly string[];
}

function buildStreamingEditPayload(
  lowerToolName: string,
  fields: Readonly<Record<string, string>>,
  path: string | undefined,
  rawPartialJson: string | undefined,
  requireContentOrDiff: boolean,
): MetisToolViewPayload | undefined {
  const isPatchTool = lowerToolName === "apply_patch" || lowerToolName === "patch";
  let unified = firstDefined(fields, ["unified", "diff", "patch"]);
  if (unified === undefined && isPatchTool) {
    unified = firstDefined(fields, ["input"]);
  }
  if (
    unified === undefined &&
    rawPartialJson !== undefined &&
    !rawPartialJson.trimStart().startsWith("{")
  ) {
    const trimmedStart = rawPartialJson.trimStart();
    if (
      isPatchTool ||
      trimmedStart.startsWith("*** ") ||
      trimmedStart.startsWith("diff --git ") ||
      trimmedStart.startsWith("--- ") ||
      trimmedStart.includes("@@ ")
    ) {
      const trimmedEnd = rawPartialJson.trimEnd();
      unified =
        !trimmedEnd.endsWith("*** End Patch") && trimmedEnd.endsWith("…")
          ? trimmedEnd.slice(0, -1)
          : rawPartialJson;
    }
  }

  if (unified !== undefined && unified.trim().length > 0) {
    const counts = countUnifiedLines(unified);
    const resolvedPath = path ?? extractFirstPatchPath(unified);
    if (requireContentOrDiff && !resolvedPath) return undefined;
    return parseMetisToolViewPayload({
      kind: "edit",
      ...(resolvedPath ? { path: resolvedPath } : {}),
      unified,
      added: counts.added,
      removed: counts.removed,
    });
  }

  const before = firstDefined(fields, [
    "before",
    "old_str",
    "old_string",
    "oldString",
    "oldText",
    "old_text",
    "TargetContent",
    "Target",
  ]);
  const after = firstDefined(fields, [
    "after",
    "new_str",
    "new_string",
    "newString",
    "newText",
    "new_text",
    "ReplacementContent",
    "Replacement",
  ]);
  if (before !== undefined || after !== undefined) {
    if (requireContentOrDiff && !path) return undefined;
    const counts =
      before !== undefined && after !== undefined
        ? countBeforeAfterLines(before, after)
        : after !== undefined
          ? { added: splitLines(after).length, removed: 0 }
          : { added: 0, removed: splitLines(before!).length };
    return parseMetisToolViewPayload({
      kind: "edit",
      ...(path ? { path } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      added: counts.added,
      removed: counts.removed,
    });
  }

  const content = firstDefined(fields, [
    "content",
    "Content",
    "CodeContent",
    "file_text",
    "text",
  ]);
  if (content !== undefined) {
    if (requireContentOrDiff && !path) return undefined;
    const added = splitLines(content).length;
    return parseMetisToolViewPayload({
      kind: "edit",
      ...(path ? { path } : {}),
      after: content,
      added,
      removed: 0,
    });
  }

  if (!requireContentOrDiff && path) {
    return parseMetisToolViewPayload({
      kind: "edit",
      path,
    });
  }
  return undefined;
}

/**
 * Synthesize a progressive `MetisToolViewPayload` directly from an incomplete
 * streaming JSON argument buffer (or truncated old-server preview).
 */
export function buildStreamingToolViewPayload(
  name: string,
  partialJson: string,
  toolKind?: MetisToolKind,
  opts?: BuildStreamingToolViewPayloadOptions,
): MetisToolViewPayload | undefined {
  if (typeof partialJson !== "string" || partialJson.trim().length === 0) {
    return undefined;
  }

  const strippedName = stripToolNamespace(name);
  const lowerName = strippedName.toLowerCase();
  const isLazyMcp = isLazyMcpToolName(name);
  const isBareWorkTool =
    !opts?.mcpServer && !opts?.mcpTool && isBareMetisWorkToolName(name);
  const effectiveMcpServer =
    opts?.mcpServer ?? (isBareWorkTool ? METIS_WORK_MCP_SERVER : undefined);
  const effectiveMcpTool =
    opts?.mcpTool ?? (isBareWorkTool ? name.trim().toLowerCase() : undefined);
  const effectiveKind: MetisToolKind = isMetisWorkMcpServer(effectiveMcpServer)
    ? "mcp"
    : toolKind && toolKind !== "other"
      ? toolKind
      : classifyMetisToolKind({
          name,
          ...(effectiveMcpServer ? { mcpServer: effectiveMcpServer } : {}),
        });

  const topFields = extractPartialJsonStrings(partialJson);
  const nestedArgFields = isLazyMcp
    ? extractPartialNestedJsonStrings(partialJson, LAZY_MCP_ARGS_KEYS)
    : undefined;
  const fields = nestedArgFields ?? topFields;
  const path = firstNonEmpty(fields, [
    "path",
    "file_path",
    "filePath",
    "target_file",
    "targetFile",
    "TargetFile",
    "AbsolutePath",
    "Path",
    "filename",
    "file",
  ]);

  switch (effectiveKind) {
    case "edit":
      return buildStreamingEditPayload(lowerName, fields, path, partialJson, false);

    case "execute": {
      const command = firstNonEmpty(fields, [
        "command",
        "cmd",
        "CommandLine",
        "command_line",
        "script",
        "code",
      ]);
      if (!command) return undefined;
      const brief = extractToolBrief({
        structuredInput: fields,
        command,
        name,
      });
      const cwd = firstNonEmpty(fields, [
        "cwd",
        "Cwd",
        "workdir",
        "working_directory",
        "workingDirectory",
        "dir",
      ]);
      return parseMetisToolViewPayload({
        kind: "execute",
        command,
        ...(brief ? { brief } : {}),
        ...(cwd ? { cwd } : {}),
      });
    }

    case "read": {
      if (!path) return undefined;
      const language =
        firstNonEmpty(fields, ["language"]) ?? inferLanguageFromFilePath(path);
      return parseMetisToolViewPayload({
        kind: "read",
        path,
        ...(language ? { language } : {}),
        content: "",
      });
    }

    case "search": {
      const query = firstNonEmpty(fields, [
        "query",
        "Query",
        "pattern",
        "Pattern",
        "regex",
        "search",
        "term",
        "glob",
        "text",
      ]);
      const scope = firstNonEmpty(fields, [
        "path",
        "SearchPath",
        "SearchDirectory",
        "directory",
        "dir",
        "cwd",
        "root",
        "scope",
        "include",
      ]);
      if (!query && !scope) return undefined;
      return parseMetisToolViewPayload({
        kind: "search",
        ...(query ? { query } : {}),
        ...(scope ? { scope } : {}),
        groups: [],
      });
    }

    case "fetch": {
      const query = firstNonEmpty(fields, [
        "query",
        "Query",
        "q",
        "search_query",
      ]);
      const url = firstNonEmpty(fields, ["url", "Url", "uri", "href", "link"]);
      if (!query && !url) return undefined;
      const mode: "search" | "fetch" =
        lowerName.includes("search") || (query !== undefined && url === undefined)
          ? "search"
          : "fetch";
      return parseMetisToolViewPayload({
        kind: "web",
        mode,
        ...(query ? { query } : {}),
        ...(url ? { url } : {}),
      });
    }

    case "skill": {
      const skillPath =
        firstNonEmpty(fields, ["skillPath", "skill_path"]) ?? path;
      const skillName =
        firstNonEmpty(fields, [
          "skill",
          "name",
          "skillName",
          "skill_name",
          "id",
        ]) ?? deriveSkillNameFromPath(skillPath);
      if (!skillName) return undefined;
      const description = firstNonEmpty(fields, ["description"]);
      return parseMetisToolViewPayload({
        kind: "skill",
        name: skillName,
        ...(skillPath ? { path: skillPath } : {}),
        ...(description ? { description } : {}),
      });
    }

    case "delete":
    case "move": {
      const operation: "delete" | "move" =
        effectiveKind === "move" ? "move" : "delete";
      const src =
        operation === "move"
          ? (firstNonEmpty(fields, [
              "source_path",
              "sourcePath",
              "old_path",
              "oldPath",
              "from",
              "source",
              "src",
            ]) ?? path)
          : path;
      if (!src) return undefined;
      const targetPath =
        operation === "move"
          ? firstNonEmpty(fields, [
              "destination_path",
              "destinationPath",
              "new_path",
              "newPath",
              "to",
              "destination",
              "dest",
              "targetPath",
              "target_path",
              "target",
            ])
          : undefined;
      return parseMetisToolViewPayload({
        kind: "delete_move",
        operation,
        entries: [{ path: src, ...(targetPath ? { targetPath } : {}) }],
      });
    }

    case "mcp": {
      const structuredOuter: Record<string, unknown> = { ...topFields };
      if (nestedArgFields && Object.keys(nestedArgFields).length > 0) {
        structuredOuter.Arguments = nestedArgFields;
      }
      const parsedMcp = parseMcpToolCall({
        name,
        structuredInput: structuredOuter,
        explicitServer: effectiveMcpServer,
        explicitTool: effectiveMcpTool,
        knownMcpServers: opts?.knownMcpServers,
      });
      const resolvedServer = parsedMcp.mcpServer ?? effectiveMcpServer;
      const resolvedTool = parsedMcp.mcpTool ?? effectiveMcpTool;
      const effectiveSemanticKind: MetisToolKind | undefined =
        opts?.mcpSemanticKind ??
        classifyMcpSemanticKind({
          mcpServer: resolvedServer,
          mcpTool: resolvedTool,
          isLazyCall: parsedMcp.isLazyCall,
          annotations: parsedMcp.annotations,
          explicitSemanticKind: parsedMcp.explicitSemanticKind,
        });

      if (
        effectiveSemanticKind === "edit" &&
        !isMetisWorkMcpServer(resolvedServer)
      ) {
        const editToolLower = (resolvedTool ?? strippedName).trim().toLowerCase();
        const editPayload = buildStreamingEditPayload(
          editToolLower,
          fields,
          path,
          undefined,
          true,
        );
        if (editPayload) return editPayload;
      }

      if (effectiveSemanticKind === "subagent") {
        const subagentPayload = buildSubagentToolViewPayload({
          name: resolvedTool ?? name,
          ...(resolvedServer ? { mcpServer: resolvedServer } : {}),
          ...(resolvedTool ? { mcpTool: resolvedTool } : {}),
          status: "running",
          rawInput: partialJson,
        });
        if (subagentPayload) return subagentPayload;
      }

      const rawDisplaySource = isLazyMcp ? (nestedArgFields ?? {}) : topFields;
      const strippedArgs = stripMcpSyntheticInputKeys(rawDisplaySource) ?? {};
      const cleanedArgs: Record<string, unknown> = {};
      let argCount = 0;
      for (const [k, v] of Object.entries(strippedArgs)) {
        if (MCP_SYNTHETIC_INPUT_KEYS.has(k)) continue;
        if (isLazyMcp && LAZY_MCP_WRAPPER_KEYS.has(k)) continue;
        cleanedArgs[k] = v;
        argCount += 1;
      }
      const displayTool =
        resolvedTool || (isLazyMcp ? strippedName || name : strippedName || name);
      return parseMetisToolViewPayload({
        kind: "mcp",
        ...(resolvedServer ? { server: resolvedServer } : {}),
        tool: displayTool,
        ...(argCount > 0 ? { args: cleanedArgs } : {}),
      });
    }

    case "subagent": {
      return buildSubagentToolViewPayload({
        name: opts?.mcpTool ?? name,
        ...(opts?.mcpServer ? { mcpServer: opts.mcpServer } : {}),
        ...(opts?.mcpTool ? { mcpTool: opts.mcpTool } : {}),
        status: "running",
        rawInput: partialJson,
      });
    }

    default:
      return undefined;
  }
}
