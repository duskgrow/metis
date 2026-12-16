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
  Loader2,
  Wrench,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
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

function ToolIoBlock({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const [expandedAll, setExpandedAll] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const long = isLongToolText(text);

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
        {text}
      </pre>
    </div>
  );
}

export function ToolTimeline({
  tools,
  density,
  inlineExpanded = false,
  onSelectSession,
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
                  <ToolIoBlock label="Input" text={tool.inputPreview} />
                )}
                {tool.outputPreview && (
                  <ToolIoBlock label="Output" text={tool.outputPreview} />
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
