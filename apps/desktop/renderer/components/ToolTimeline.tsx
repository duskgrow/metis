import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  Wrench,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import {
  parseInlineCodeFileRef,
  parseUserPathInput,
  pathBaseName,
  type ParsedFileReference,
} from "../bridge/path-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type {
  ReadingDensity,
  SessionItem,
  ToolCallItem,
} from "../bridge/types";

interface ToolTimelineProps {
  tools: ToolCallItem[];
  density: ReadingDensity;
  inlineExpanded?: boolean;
  onSelectSession?: (sessionId: string) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
}

export interface MatchedSubagentTarget {
  readonly id: string;
  readonly label?: string;
  readonly mode?: "one-shot" | "continuable" | "external" | "unknown";
  readonly status?: SessionItem["status"];
}

const SUBAGENT_TOOL_EXACT = new Set([
  "subagent",
  "subagents",
  "sub_agent",
  "spawn_subagent",
  "invoke_subagent",
  "run_subagent",
  "call_subagent",
  "delegate",
  "delegate_task",
  "task",
  "agent",
  "spawn_agent",
  "spawnagent",
]);

const SUBAGENT_NON_DRILLDOWN_TOOLS = new Set([
  "manage_subagents",
  "manage_subagent",
  "list_subagents",
]);

export function isSubagentToolName(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase();
  if (!norm) return false;
  if (SUBAGENT_NON_DRILLDOWN_TOOLS.has(norm)) return false;
  if (SUBAGENT_TOOL_EXACT.has(norm)) return true;
  return norm.includes("subagent") || norm.includes("delegate");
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

export function matchSubagentChildForTool(
  tool: ToolCallItem,
  parentSession: SessionItem | null | undefined,
  allSessions: readonly SessionItem[],
): MatchedSubagentTarget | null {
  if (!parentSession) return null;
  if (SUBAGENT_NON_DRILLDOWN_TOOLS.has(tool.name.trim().toLowerCase())) {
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
      });
    }
  }

  // 0. Explicit tool.subagentSessionId / originChildSessionId match (highest priority)
  const explicitChildId =
    tool.subagentSessionId?.trim() || tool.originChildSessionId?.trim();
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
      };
    }
  }

  const candidateList = Array.from(candidates.values());
  if (candidateList.length === 0) return null;

  const inputRec = tryParseJsonRecord(tool.inputPreview);
  const outputRec = tryParseJsonRecord(tool.outputPreview);

  // 1. Direct child session ID match in parsed JSON fields or raw preview text
  const idFields = [
    ...extractStringFields(outputRec, [
      "childSessionId",
      "subagentSessionId",
      "sessionId",
      "subagentId",
      "agentId",
      "id",
    ]),
    ...extractStringFields(inputRec, [
      "childSessionId",
      "subagentSessionId",
      "sessionId",
      "subagentId",
      "agentId",
    ]),
  ];
  for (const rawId of idFields) {
    const exact = candidates.get(rawId);
    if (exact) return exact;
  }

  const haystack = [tool.outputPreview ?? "", tool.inputPreview ?? "", tool.summary]
    .filter(Boolean)
    .join("\n");
  for (const cand of candidateList) {
    if (cand.id.length >= 4 && haystack.includes(cand.id)) {
      return cand;
    }
  }

  if (!isSubagentToolName(tool.name)) return null;

  // 2. Match by label / name / title / Role (and TypeName as lower-priority fallback)
  const primaryHints = [
    ...extractStringFields(inputRec, [
      "Role",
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
    // 2a. Exact match on primary hints against all candidate names
    for (const cand of candidateList) {
      const names = allNamesOf(cand);
      for (const name of names) {
        if (primaryHints.some((h) => h === name)) return cand;
      }
    }
    // 2b. Substring match on primary hints against primary label/title first
    // (avoids matching a shared TypeName like "(research)" on the wrong sibling)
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
    // 2c. Substring match on primary hints against subagentName if unique
    const nameMatches: MatchedSubagentTarget[] = [];
    for (const cand of candidateList) {
      const subName = sessionById.get(cand.id)?.subagentName?.trim().toLowerCase();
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

  // 2d. TypeName fallback only when uniquely identifying a single child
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

function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.max(0, Math.round(ms))}ms`;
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

function ToolStatusIcon({ status }: { status: ToolCallItem["status"] }) {
  if (status === "running") {
    return (
      <Loader2
        size={12}
        className="spin-icon"
        style={{ color: "var(--metis-status-working)", flexShrink: 0 }}
      />
    );
  }
  if (status === "error") {
    return (
      <AlertCircle
        size={12}
        style={{ color: "var(--metis-status-danger)", flexShrink: 0 }}
      />
    );
  }
  return (
    <CheckCircle2
      size={12}
      style={{ color: "var(--metis-status-online)", flexShrink: 0 }}
    />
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
  // Allow quoted/structured absolute or ~/ paths containing spaces (e.g. "/Users/a/My Project/foo.ts")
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

export interface ToolIoTextSegment {
  readonly text: string;
  readonly ref?: ParsedFileReference;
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

  // 1. Structured JSON string fields with known file-path keys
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

  // 2. Conservative path-with-separator tokens (e.g. compiler/grep lines, absolute & ~/ paths)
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

function formatToolFileRefLabel(ref: ParsedFileReference): string {
  const base = pathBaseName(ref.rawPath) || ref.rawPath;
  if (ref.startLine === undefined) return base;
  return ref.endLine !== undefined && ref.endLine !== ref.startLine
    ? `${base}:${ref.startLine}-${ref.endLine}`
    : `${base}:${ref.startLine}`;
}

function formatToolFileRefTitle(ref: ParsedFileReference): string {
  const lineSuffix =
    ref.startLine !== undefined
      ? ref.endLine !== undefined && ref.endLine !== ref.startLine
        ? `:${ref.startLine}-${ref.endLine}`
        : `:${ref.startLine}`
      : "";
  return `打开文件 ${ref.rawPath}${lineSuffix}`;
}

function ToolIoBlock({
  label,
  text,
  onOpenFile,
}: {
  label: string;
  text: string;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [expandedAll, setExpandedAll] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const long = isLongToolText(text);
  const segments = useMemo(
    () => (onOpenFile ? tokenizeToolIoFileRefs(text) : null),
    [text, onOpenFile],
  );

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined)
        window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopy = () => {
    void writeClipboardText(text);
    setCopied(true);
    if (copyTimerRef.current !== undefined)
      window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = undefined;
    }, 1600);
  };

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
            onClick={handleCopy}
            aria-label={`复制 ${label}`}
            title={`复制 ${label}`}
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

export function ToolTimeline({
  tools,
  density,
  inlineExpanded = false,
  onSelectSession,
  onOpenFile,
}: ToolTimelineProps) {
  const { bridge, snapshot } = useMetisBridge();
  const [compactOpen, setCompactOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setCompactOpen(false);
    setManualOpen({});
  }, [density]);

  const activeParentSession = useMemo(() => {
    if (!snapshot?.activeSessionId) return null;
    return (
      snapshot.sessions.find((s) => s.id === snapshot.activeSessionId) ?? null
    );
  }, [snapshot?.activeSessionId, snapshot?.sessions]);

  const openSubagent = (childSessionId: string) => {
    if (onSelectSession) onSelectSession(childSessionId);
    else void bridge.selectSession(childSessionId);
  };

  if (tools.length === 0) return null;

  const totalMs = tools.reduce((sum, item) => sum + item.durationMs, 0);
  const hasRunning = tools.some((item) => item.status === "running");
  const activeTool = hasRunning
    ? [...tools].reverse().find((item) => item.status === "running")
    : undefined;
  const hasError = tools.some((item) => item.status === "error");
  const aggregateStatus: ToolCallItem["status"] = hasRunning
    ? "running"
    : hasError
      ? "error"
      : "done";

  const baseDefaultExpanded = inlineExpanded ? false : density === "detailed";

  const toggleRow = (id: string, currentExpanded: boolean) => {
    setManualOpen((prev) => ({ ...prev, [id]: !currentExpanded }));
  };

  if (density === "compact" && !compactOpen && !inlineExpanded) {
    return (
      <div className="tool-timeline" data-testid="tool-timeline">
        <button
          type="button"
          className="tool-compact-pill mono"
          onClick={() => setCompactOpen(true)}
          aria-expanded={false}
          title="展开调用记录"
        >
          <ToolStatusIcon status={aggregateStatus} />
          <Wrench size={11} />
          <span>{activeTool ? activeTool.name : `${tools.length} 次调用`}</span>
          {!hasRunning && totalMs > 0 && (
            <span className="tnum" style={{ color: "var(--metis-text-muted)" }}>
              {formatDuration(totalMs)}
            </span>
          )}
          <ChevronRight size={12} />
        </button>
      </div>
    );
  }

  return (
    <div
      className={`tool-timeline ${inlineExpanded ? "inline" : ""}`.trim()}
      data-testid="tool-timeline"
    >
      {density === "compact" && !inlineExpanded && (
        <button
          type="button"
          className="tool-compact-pill mono"
          onClick={() => setCompactOpen(false)}
          aria-expanded={true}
          title="收起调用记录"
        >
          <ToolStatusIcon status={aggregateStatus} />
          <span>收起</span>
          <ChevronDown size={12} />
        </button>
      )}

      {tools.map((tool) => {
        const hasDetail = Boolean(tool.inputPreview || tool.outputPreview);
        const defaultExpanded =
          tool.status === "error" ? hasDetail : baseDefaultExpanded;
        const isExpanded = hasDetail
          ? (manualOpen[tool.id] ?? defaultExpanded)
          : false;
        const matchedSubagent = snapshot
          ? matchSubagentChildForTool(
              tool,
              activeParentSession,
              snapshot.sessions,
            )
          : null;
        const primaryFileRef = onOpenFile
          ? extractPrimaryToolFileRef(tool)
          : null;
        return (
          <div
            key={tool.id}
            className={`tool-row-card ${isExpanded ? "open" : ""}`.trim()}
            data-status={tool.status}
          >
            <div className="tool-row-header">
              <button
                type="button"
                className="tool-row-btn mono"
                onClick={() => {
                  if (hasDetail) toggleRow(tool.id, isExpanded);
                }}
                aria-expanded={hasDetail ? isExpanded : undefined}
                disabled={!hasDetail}
              >
                <span className="tool-row-main">
                  <ToolStatusIcon status={tool.status} />
                  <span
                    style={{
                      color: "var(--metis-text-primary)",
                      fontWeight: 500,
                    }}
                  >
                    {tool.name}
                  </span>
                  <span className="tool-row-summary">{tool.summary}</span>
                </span>
                <span className="tool-row-meta tnum">
                  {tool.status === "error" && (
                    <span className="tool-exit-pill mono tnum">
                      {tool.exitCode !== undefined
                        ? `exit ${tool.exitCode}`
                        : "ERR"}
                    </span>
                  )}
                  <span>{formatDuration(tool.durationMs)}</span>
                  {hasDetail &&
                    (isExpanded ? (
                      <ChevronDown size={12} />
                    ) : (
                      <ChevronRight size={12} />
                    ))}
                </span>
              </button>
              {primaryFileRef && onOpenFile && (
                <button
                  type="button"
                  className="tool-file-link-btn mono"
                  onClick={() => onOpenFile(primaryFileRef)}
                  title={formatToolFileRefTitle(primaryFileRef)}
                  aria-label={formatToolFileRefTitle(primaryFileRef)}
                  data-testid="tool-file-link"
                  data-file-ref={primaryFileRef.rawPath}
                >
                  <FileText size={11} aria-hidden="true" />
                  <span>{formatToolFileRefLabel(primaryFileRef)}</span>
                </button>
              )}
              {matchedSubagent && (
                <button
                  type="button"
                  className="tool-subagent-link-btn"
                  onClick={() => openSubagent(matchedSubagent.id)}
                  title={
                    matchedSubagent.label
                      ? `查看子代理「${matchedSubagent.label}」对话`
                      : "查看子代理对话"
                  }
                  data-testid="tool-subagent-drilldown"
                >
                  <Bot size={11} aria-hidden="true" />
                  <span>查看子代理对话</span>
                  <ArrowRight size={11} aria-hidden="true" />
                </button>
              )}
            </div>

            {hasDetail && isExpanded && (
              <div className="tool-row-detail mono">
                {tool.inputPreview && (
                  <ToolIoBlock
                    label="Input"
                    text={tool.inputPreview}
                    onOpenFile={onOpenFile}
                  />
                )}
                {tool.outputPreview && (
                  <ToolIoBlock
                    label="Output"
                    text={tool.outputPreview}
                    onOpenFile={onOpenFile}
                  />
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
