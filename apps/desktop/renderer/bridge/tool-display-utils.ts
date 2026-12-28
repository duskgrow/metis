import {
  BUILTIN_KNOWN_MCP_SERVERS,
  METIS_WORK_MCP_SERVER,
  isAnyBuiltinMcpServer,
  isBareMetisWorkToolName,
  isLazyMcpToolName,
  isMetisAgentsMcpServer,
  isMetisConfigMcpServer,
  isMetisSearchMcpServer,
  isMetisTerminalMcpServer,
  isMetisWorkMcpServer,
  isRedundantToolBrief,
  parseMcpToolCall,
  parseMetisJsonObjectLenient,
  stripToolNamespace,
  type MetisToolViewPayload,
} from "@metis/protocol/runtime";

export interface ToolDisplayIdentityInput {
  readonly name: string;
  readonly mcpServer?: string;
  readonly mcpTool?: string;
  readonly inputPreview?: string;
  readonly command?: string;
  readonly viewPayload?: MetisToolViewPayload;
}

export interface NormalizedMcpDisplayIdentity {
  readonly server?: string;
  readonly toolName: string;
  readonly isMcp: boolean;
  readonly isBuiltinMetis: boolean;
}

const KNOWN_BUILTIN_TOOL_NAMES: Readonly<Record<string, ReadonlySet<string>>> = {
  "metis-terminal": new Set([
    "run_command",
    "task_output",
    "task_list",
    "task_control",
  ]),
  "metis-search": new Set(["search_files", "search_content"]),
  "metis-config": new Set(["config_read", "config_propose"]),
  "metis-work": new Set([
    "work_query",
    "work_recall",
    "work_mutate",
    "work_signal",
  ]),
  "metis-agents": new Set([
    "agent_spawn",
    "agent_send",
    "agent_status",
    "agent_cancel",
  ]),
};

function normalizeBuiltinServerKey(server: string | undefined): string | undefined {
  const trimmed = server?.trim().toLowerCase();
  if (!trimmed) return undefined;
  const hyphenated = trimmed.replace(/_/g, "-");
  return isAnyBuiltinMcpServer(hyphenated) ? hyphenated : undefined;
}

/**
 * Resolve canonical MCP server/tool display identity without hijacking
 * explicit foreign or shadowed MCP servers (preserving commit 35f0886 isolation).
 *
 * IMPORTANT: Never strip 8-hex prefixes unconditionally here — legitimate AGY
 * hashed built-ins are already canonicalized upstream via opt-in `hashedBuiltinMcpServers`.
 */
export function resolveNormalizedMcpIdentity(
  tool: ToolDisplayIdentityInput,
): NormalizedMcpDisplayIdentity {
  // Explicit foreign server on tool or mcp viewPayload is authoritative and never rewritten.
  const explicitServer =
    tool.mcpServer?.trim() ||
    (tool.viewPayload?.kind === "mcp"
      ? tool.viewPayload.server?.trim()
      : undefined);
  if (explicitServer && !isAnyBuiltinMcpServer(explicitServer)) {
    const rawTool =
      tool.mcpTool?.trim() ||
      (tool.viewPayload?.kind === "mcp" &&
      tool.viewPayload.tool &&
      !isLazyMcpToolName(tool.viewPayload.tool)
        ? tool.viewPayload.tool.trim()
        : undefined) ||
      stripToolNamespace(tool.name) ||
      tool.name;
    return {
      server: explicitServer,
      toolName: rawTool,
      isMcp: true,
      isBuiltinMetis: false,
    };
  }

  if (
    tool.viewPayload?.kind === "mcp" &&
    tool.viewPayload.tool &&
    !isLazyMcpToolName(tool.viewPayload.tool)
  ) {
    const server = explicitServer;
    const canonBuiltin = normalizeBuiltinServerKey(server);
    const resolvedTool = tool.viewPayload.tool.trim();
    return {
      ...(server ? { server: canonBuiltin ?? server } : {}),
      toolName: resolvedTool,
      isMcp: true,
      isBuiltinMetis: Boolean(canonBuiltin),
    };
  }

  const parsed = parseMcpToolCall({
    name: tool.name,
    rawInput: tool.inputPreview,
    explicitServer: tool.mcpServer,
    explicitTool: tool.mcpTool,
    knownMcpServers: BUILTIN_KNOWN_MCP_SERVERS,
  });

  if (
    !explicitServer &&
    !parsed.isMcp &&
    !parsed.mcpServer &&
    isBareMetisWorkToolName(tool.name)
  ) {
    return {
      server: METIS_WORK_MCP_SERVER,
      toolName: tool.name.trim().toLowerCase(),
      isMcp: true,
      isBuiltinMetis: true,
    };
  }

  const server = parsed.mcpServer;
  const canonBuiltin = normalizeBuiltinServerKey(server);
  const resolvedTool = parsed.mcpTool || stripToolNamespace(tool.name) || tool.name;

  return {
    ...(server ? { server: canonBuiltin ?? server } : {}),
    toolName: resolvedTool,
    isMcp: parsed.isMcp || Boolean(server),
    isBuiltinMetis: Boolean(canonBuiltin),
  };
}

/**
 * Return true when `tool` resolves to one of the 4 built-in `metis-work` verbs
 * (either via canonical/authorized MCP identity or bare DSH native name),
 * while strictly excluding explicit foreign/shadowed MCP servers.
 */
export function isBuiltinMetisWorkTool(tool: ToolDisplayIdentityInput): boolean {
  const identity = resolveNormalizedMcpIdentity(tool);
  if (!identity.isBuiltinMetis || !isMetisWorkMcpServer(identity.server)) {
    return false;
  }
  return Boolean(
    KNOWN_BUILTIN_TOOL_NAMES["metis-work"]?.has(
      identity.toolName.trim().toLowerCase(),
    ),
  );
}

/**
 * Format a concise single-line Chinese action summary (`动词 · 副标题`) for a
 * built-in `metis-work` step across subagent previews and live progress cues,
 * intentionally ignoring synthetic English `toolSummary` / `brief` text.
 */
export function formatBuiltinMetisWorkStepSummary(
  tool: ToolDisplayIdentityInput,
): string {
  const verb = formatToolDisplayName(tool);
  const identity = resolveNormalizedMcpIdentity(tool);
  const args = extractWorkToolArgsForDisplay(tool);
  const sub = resolveWorkToolDisplaySubtitle(identity.toolName, args);
  return sub && sub.trim().toLowerCase() !== verb.trim().toLowerCase()
    ? `${verb} · ${sub}`
    : verb;
}

/**
 * Extract structured argument record for display helpers from `viewPayload.args`
 * or leniently parsed `inputPreview` (unwrapping lazy `call_mcp_tool` envelopes).
 */
export function extractWorkToolArgsForDisplay(
  tool: ToolDisplayIdentityInput,
): Readonly<Record<string, unknown>> | undefined {
  if (tool.viewPayload?.kind === "mcp" && tool.viewPayload.args) {
    return tool.viewPayload.args;
  }
  if (!tool.inputPreview) return undefined;
  const rawRec = parseMetisJsonObjectLenient(tool.inputPreview).record;
  if (!rawRec) return undefined;
  if (isLazyMcpToolName(tool.name)) {
    const parsed = parseMcpToolCall({
      name: tool.name,
      structuredInput: rawRec,
      explicitServer: tool.mcpServer,
      explicitTool: tool.mcpTool,
      knownMcpServers: BUILTIN_KNOWN_MCP_SERVERS,
    });
    return parsed.unwrappedInput ?? rawRec;
  }
  return rawRec;
}

/**
 * Return true when `candidate` (typically model-injected ACP `toolSummary` stored
 * in `tool.brief`) should be ignored on built-in `metis-work` tools so Work rows
 * and pills render stable structured Chinese semantics without English flicker.
 */
export function isWorkSyntheticBriefNoise(
  tool: ToolDisplayIdentityInput,
  candidate: string | undefined,
): boolean {
  return Boolean(candidate?.trim() && isBuiltinMetisWorkTool(tool));
}

/** Map a canonical built-in Metis MCP `(server, tool)` pair to a crisp Chinese display verb. */
export function resolveBuiltinMetisToolLabel(
  server: string | undefined,
  toolName: string | undefined,
): string | undefined {
  if (!server || !toolName) return undefined;
  const toolLower = stripToolNamespace(toolName).trim().toLowerCase();

  if (isMetisTerminalMcpServer(server)) {
    switch (toolLower) {
      case "run_command":
        return "执行命令";
      case "task_output":
        return "读取任务输出";
      case "task_list":
        return "查看终端任务";
      case "task_control":
        return "控制终端任务";
      default:
        return undefined;
    }
  }

  if (isMetisSearchMcpServer(server)) {
    switch (toolLower) {
      case "search_files":
        return "查找文件";
      case "search_content":
        return "搜索内容";
      default:
        return undefined;
    }
  }

  if (isMetisConfigMcpServer(server)) {
    switch (toolLower) {
      case "config_read":
        return "读取配置";
      case "config_propose":
        return "更新配置";
      default:
        return undefined;
    }
  }

  if (isMetisWorkMcpServer(server)) {
    switch (toolLower) {
      case "work_query":
        return "查询事项";
      case "work_recall":
        return "检索工作记忆";
      case "work_mutate":
        return "更新事项";
      case "work_signal":
        return "发送事项信号";
      default:
        return undefined;
    }
  }

  if (isMetisAgentsMcpServer(server)) {
    switch (toolLower) {
      case "agent_spawn":
        return "委派子代理";
      case "agent_send":
        return "续聊子代理";
      case "agent_status":
        return "查询子代理";
      case "agent_cancel":
        return "取消子代理";
      default:
        return undefined;
    }
  }

  return undefined;
}

/**
 * Format a concise human-readable display name for any tool call across
 * compact timeline pills, subagent step rows, trace headers, and approvals.
 */
export function formatToolDisplayName(tool: ToolDisplayIdentityInput): string {
  const identity = resolveNormalizedMcpIdentity(tool);
  if (identity.isBuiltinMetis) {
    if (
      isMetisWorkMcpServer(identity.server) &&
      KNOWN_BUILTIN_TOOL_NAMES["metis-work"]?.has(
        identity.toolName.trim().toLowerCase(),
      )
    ) {
      const args = extractWorkToolArgsForDisplay(tool);
      return resolveWorkToolActionVerb(identity.toolName, args);
    }
    const builtinLabel = resolveBuiltinMetisToolLabel(
      identity.server,
      identity.toolName,
    );
    if (builtinLabel) return builtinLabel;
  }
  if (identity.isMcp && identity.server) {
    return `${identity.server} / ${identity.toolName}`;
  }
  return stripToolNamespace(tool.name).trim() || tool.name;
}

const SLASH_MCP_SERVER_RE = /^[A-Za-z0-9._-]+$/;
const SLASH_MCP_TOOL_RE = /^[A-Za-z0-9_-]+$/;

/** Format a raw approval `toolName` for permission banners and attention summaries. */
export function formatApprovalToolName(rawToolName: string): string {
  const trimmed = rawToolName.trim();
  if (!trimmed) return "";
  // Support `"metis-terminal / run_command — <summary>"` emitted by ACP permission views
  const dashSplit = trimmed.split(/\s+—\s+/);
  const head = dashSplit[0]?.trim() ?? trimmed;
  const tail = dashSplit.length > 1 ? dashSplit.slice(1).join(" — ").trim() : "";

  // Slash-formatted MCP names like `"metis-config/config_propose"` or `"metis-config / config_propose"`.
  // Guard strictly against file paths (`roles/reviewer.md`, `apps/desktop/foo.ts`), URLs (`https://...`),
  // free-form titles with spaces, and `mcp/<server>/<tool>` (handled by `parseMcpToolCall` below).
  const firstSlash = head.indexOf("/");
  const lastSlash = head.lastIndexOf("/");
  if (
    firstSlash > 0 &&
    firstSlash === lastSlash &&
    firstSlash < head.length - 1 &&
    !head.toLowerCase().startsWith("mcp/")
  ) {
    const rawSrv = head.slice(0, firstSlash).trim();
    const rawTool = head.slice(firstSlash + 1).trim();
    if (SLASH_MCP_SERVER_RE.test(rawSrv) && SLASH_MCP_TOOL_RE.test(rawTool)) {
      const canonSrv = normalizeBuiltinServerKey(rawSrv);
      if (
        canonSrv &&
        KNOWN_BUILTIN_TOOL_NAMES[canonSrv]?.has(rawTool.toLowerCase())
      ) {
        const label = resolveBuiltinMetisToolLabel(canonSrv, rawTool);
        if (label) return tail ? `${label} · ${tail}` : label;
      }
      const base = `${rawSrv} / ${rawTool}`;
      return tail ? `${base} · ${tail}` : base;
    }
  }
  const identity = resolveNormalizedMcpIdentity({ name: head });
  const formatted = identity.isMcp
    ? formatToolDisplayName({ name: head })
    : head.replace(/^(?:default_api|functions|tools):/i, "").trim() || head;
  return tail ? `${formatted} · ${tail}` : formatted;
}

/**
 * Returns `true` when `subtitle` merely duplicates the displayed tool identity
 * (e.g. `Run mcp_metis-config_config_read`, `metis-config / config_read`, or bare `config_read`).
 */
export function isRedundantToolDisplaySubtitle(
  subtitle: string | undefined,
  tool: ToolDisplayIdentityInput,
): boolean {
  if (!subtitle || !subtitle.trim()) return true;
  const identity = resolveNormalizedMcpIdentity(tool);
  if (
    isRedundantToolBrief(subtitle, {
      name: tool.name,
      ...(tool.command ? { command: tool.command } : {}),
      ...(identity.server ? { mcpServer: identity.server } : {}),
      ...(identity.toolName ? { mcpTool: identity.toolName } : {}),
    })
  ) {
    return true;
  }
  if (identity.isBuiltinMetis) {
    const builtinLabel = resolveBuiltinMetisToolLabel(
      identity.server,
      identity.toolName,
    );
    if (
      builtinLabel &&
      subtitle.trim().toLowerCase() === builtinLabel.toLowerCase()
    ) {
      return true;
    }
  }
  return false;
}

export interface NormalizedWorkToolDisplayArgs {
  readonly op?: string;
  readonly workId?: string;
  readonly title?: string;
  readonly path?: string;
  readonly targetStage?: string;
  readonly verdict?: string;
  readonly query?: string;
  readonly targetId?: string;
  readonly summary?: string;
  readonly artifactKind?: string;
  readonly status?: string;
  readonly nonBlocking?: boolean;
}

function asNonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asRecObj(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Extract canonical display fields from Work tool arguments, supporting both
 * flat V2 top-level arguments (`title`, `path`, `targetStage`, `verdict`,
 * `query`, `targetId`, `summary`, `workId`, `artifactKind`, `status`) and
 * legacy nested `data.*` / `payload.*` envelopes.
 */
export function extractWorkToolDisplayArgs(
  args: Readonly<Record<string, unknown>> | undefined,
): NormalizedWorkToolDisplayArgs {
  if (!args) return {};
  const data = asRecObj(args.data);
  const payload = asRecObj(args.payload);

  const pickStr = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const top = asNonEmptyStr(args[k]);
      if (top) return top;
    }
    for (const k of keys) {
      const fromData = data ? asNonEmptyStr(data[k]) : undefined;
      if (fromData) return fromData;
    }
    for (const k of keys) {
      const fromPayload = payload ? asNonEmptyStr(payload[k]) : undefined;
      if (fromPayload) return fromPayload;
    }
    return undefined;
  };

  const rawNonBlocking =
    typeof args.nonBlocking === "boolean"
      ? args.nonBlocking
      : typeof payload?.nonBlocking === "boolean"
        ? payload.nonBlocking
        : typeof data?.nonBlocking === "boolean"
          ? data.nonBlocking
          : undefined;

  const op = pickStr("op");
  const workId = pickStr("workId", "id");
  const title = pickStr("title");
  const path = pickStr("path");
  const targetStage = pickStr("targetStage", "toStatus");
  const verdict = pickStr("verdict");
  const query = pickStr("query", "q");
  const targetId = pickStr("targetId", "artifactId", "runId");
  const summary = pickStr("summary", "reason");
  const artifactKind = pickStr("artifactKind", "kind");
  const status = pickStr("status");

  return {
    ...(op ? { op } : {}),
    ...(workId ? { workId } : {}),
    ...(title ? { title } : {}),
    ...(path ? { path } : {}),
    ...(targetStage ? { targetStage } : {}),
    ...(verdict ? { verdict } : {}),
    ...(query ? { query } : {}),
    ...(targetId ? { targetId } : {}),
    ...(summary ? { summary } : {}),
    ...(artifactKind ? { artifactKind } : {}),
    ...(status ? { status } : {}),
    ...(rawNonBlocking !== undefined ? { nonBlocking: rawNonBlocking } : {}),
  };
}

/**
 * Resolve a concise Chinese action verb for built-in Work tools (`work_query`,
 * `work_recall`, `work_mutate`, `work_signal`) across both V2 flat args and V1 legacy args.
 */
export function resolveWorkToolActionVerb(
  toolName: string,
  args?: Readonly<Record<string, unknown>>,
): string {
  const canonicalTool = stripToolNamespace(toolName).trim().toLowerCase();
  const parsed = extractWorkToolDisplayArgs(args);
  const normOp = parsed.op?.toLowerCase();

  if (canonicalTool === "work_query") {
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

  if (canonicalTool === "work_recall") {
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

  if (canonicalTool === "work_mutate") {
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

  if (canonicalTool === "work_signal") {
    switch (normOp) {
      case "stage_ready":
        return "宣告阶段就绪";
      case "needs_input":
        return "请求人工拍板";
      case "propose_split":
        return "提交拆解提案";
      case "report_blocker":
        return parsed.nonBlocking ? "登记跟进发现" : "上报外部阻塞";
      case "report_artifact":
        return parsed.artifactKind?.toLowerCase() === "review"
          ? "提交审查结论"
          : "登记阶段产物";
      case "update_spec":
        return "更新立项方案";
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

/**
 * Extract the best short human-facing subtitle from flat or legacy Work tool args.
 */
export function resolveWorkToolDisplaySubtitle(
  toolName: string,
  args?: Readonly<Record<string, unknown>>,
): string | undefined {
  const canonicalTool = stripToolNamespace(toolName).trim().toLowerCase();
  const parsed = extractWorkToolDisplayArgs(args);

  if (canonicalTool === "work_recall") {
    return parsed.query ?? parsed.targetId ?? parsed.workId;
  }
  if (canonicalTool === "work_signal") {
    if (parsed.op?.toLowerCase() === "report_artifact") {
      return (
        parsed.title ??
        parsed.path ??
        parsed.verdict ??
        parsed.summary ??
        parsed.workId
      );
    }
    if (parsed.op?.toLowerCase() === "stage_ready") {
      return parsed.summary ?? parsed.targetStage ?? parsed.workId;
    }
    return (
      parsed.summary ??
      parsed.title ??
      parsed.path ??
      parsed.targetStage ??
      parsed.verdict ??
      parsed.workId
    );
  }
  return (
    parsed.title ??
    parsed.path ??
    parsed.targetStage ??
    parsed.status ??
    parsed.verdict ??
    parsed.query ??
    parsed.targetId ??
    parsed.summary ??
    parsed.workId
  );
}
