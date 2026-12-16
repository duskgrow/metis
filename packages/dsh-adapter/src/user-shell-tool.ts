import {
  adaptShellToolDefinition,
  detectUserShell,
  isFreshShellToolDefinition,
  type ShellToolDefinitionLike,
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

interface UserShellToolContext {
  on(
    event: string,
    listener: (payload: { readonly agent?: AgentLike }) => void,
  ): unknown;
  readonly logger?: {
    warn(...args: unknown[]): void;
  };
}

/**
 * Host-plane adapter that exposes the active shell tool under the user's
 * actual shell name/description. The upstream one-shot shell tool definition
 * is cloned per agent (keeping its execute/presenters/output schema) and the
 * original `bash` tool is hidden from that agent's tool view.
 */
export function apply(ctx: UserShellToolContext): void {
  if (process.platform === "win32") return;
  const shell = detectUserShell();

  ctx.on("agent/created", ({ agent }) => {
    const tools = agent?.ctx?.tools;
    if (tools === undefined) return;
    try {
      const source = tools.get("bash", agent) ?? tools.get("pwsh", agent);
      if (source === undefined || !isFreshShellToolDefinition(source)) return;

      tools.register(adaptShellToolDefinition(source, shell));
      if (source.name !== shell.toolName) {
        tools.restrict({ deny: [source.name] });
      }
    } catch (error) {
      ctx.logger?.warn(
        `[metis-user-shell-tool] failed to adapt shell tool: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  });
}
