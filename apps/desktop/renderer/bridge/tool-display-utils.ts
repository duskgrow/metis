import {
  BUILTIN_KNOWN_MCP_SERVERS,
  isAnyBuiltinMcpServer,
  isLazyMcpToolName,
  isMetisAgentsMcpServer,
  isMetisConfigMcpServer,
  isMetisSearchMcpServer,
  isMetisTerminalMcpServer,
  isMetisWorkMcpServer,
  isRedundantToolBrief,
  parseMcpToolCall,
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
