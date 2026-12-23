import {
  adaptShellToolDefinition,
  detectUserShell,
  isFreshShellToolDefinition,
  toUserShellDescriptor,
  type ResolvedUserShell,
  type ShellToolDefinitionLike,
  type UserShellDescriptor,
} from "./user-shell.ts";

export const name = "metis-user-shell-tool";
export const inject = ["tools"];

interface AgentToolsLike {
  get(name: string, scope?: unknown): ShellToolDefinitionLike | undefined;
  register(definition: ShellToolDefinitionLike): () => void;
  restrict(filter: { readonly deny?: readonly string[] }): () => void;
}

interface AgentLike {
  readonly ctx?: {
    readonly tools?: AgentToolsLike;
  };
}

interface LoggerLike {
  warn?: (...args: unknown[]) => void;
}

interface ShellOverrideResolverLike {
  getResolvedShell?: () => ResolvedUserShell | undefined;
  resolveShell?: () => ResolvedUserShell | undefined;
}

interface UserShellToolContext {
  on(
    event: string,
    listener: (payload: { readonly agent?: AgentLike }) => void,
  ): unknown;
  get?(name: string): unknown;
  readonly logger?: LoggerLike;
}

function getOptionalCtxService<T>(ctx: unknown, key: string): T | undefined {
  if (!ctx || typeof ctx !== "object") return undefined;
  const record = ctx as Record<string, unknown> & {
    get?: (name: string) => unknown;
  };
  if (typeof record.get === "function") {
    try {
      const value = record.get(key);
      if (value !== undefined) return value as T;
    } catch {
      // fall through to plain object check for unit-test mocks
    }
  }
  try {
    return record[key] as T | undefined;
  } catch {
    return undefined;
  }
}

function resolveActiveToolShell(
  ctx: UserShellToolContext,
  fallback: UserShellDescriptor,
): UserShellDescriptor {
  const resolver = getOptionalCtxService<ShellOverrideResolverLike>(
    ctx,
    "metisEnvResolver",
  );
  if (resolver !== undefined) {
    try {
      const resolved =
        resolver.getResolvedShell?.() ?? resolver.resolveShell?.();
      if (resolved !== undefined) {
        return toUserShellDescriptor(resolved);
      }
    } catch {
      // Fall back to detected shell when optional sync resolver is unavailable.
    }
  }
  return fallback;
}

/**
 * Host-plane adapter that exposes the active shell tool under the user's
 * actual shell name/description. The upstream one-shot shell tool definition
 * is cloned per agent (keeping its execute/presenters/output schema) and the
 * original `bash` tool is hidden from that agent's tool view.
 */
export function apply(ctx: UserShellToolContext): void {
  if (process.platform === "win32") return;
  const detectedShell = detectUserShell();

  ctx.on("agent/created", ({ agent }) => {
    const tools = agent?.ctx?.tools;
    if (tools === undefined) return;
    try {
      const source = tools.get("bash", agent) ?? tools.get("pwsh", agent);
      if (source === undefined || !isFreshShellToolDefinition(source)) return;

      const shell = resolveActiveToolShell(ctx, detectedShell);
      tools.register(adaptShellToolDefinition(source, shell));
      if (source.name !== shell.toolName) {
        tools.restrict({ deny: [source.name] });
      }
    } catch (error) {
      const logger = getOptionalCtxService<LoggerLike>(ctx, "logger");
      logger?.warn?.(
        `[metis-user-shell-tool] failed to adapt shell tool: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  });
}
