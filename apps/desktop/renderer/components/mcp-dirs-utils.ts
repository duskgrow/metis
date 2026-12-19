import type {
  HostEngineCapabilities,
  HostEngineMcpBudgetState,
  HostMcpCatalogResponse,
  HostMcpServerSummary,
} from "@metis/protocol/runtime";
import {
  normalizeAdditionalDirectories,
  pathBaseName,
} from "../bridge/path-utils";
import type { ExternalEngineInfo, SessionItem } from "../bridge/types";

export { normalizeAdditionalDirectories };

/**
 * Format a directory path into a concise basename for chips and pills.
 */
export function formatDirBasename(dirPath: string): string {
  const base = pathBaseName(dirPath);
  if (base) return base;
  return dirPath.trim();
}

/**
 * Determine whether the `+` attach menu should expose `附加参考目录…`.
 * Strictly gated to Draft sessions (non-archived, non-subagent) whose resolved
 * engine advertises `supportsAdditionalDirectories === true` while host is online.
 */
export function canAttachAdditionalDirectories(
  session:
    | Pick<SessionItem, "isDraft" | "archived" | "origin">
    | null
    | undefined,
  capabilities?:
    | Pick<HostEngineCapabilities, "supportsAdditionalDirectories">
    | null,
  hostOnline = true,
): boolean {
  if (!session || !session.isDraft) return false;
  if (session.archived || session.origin === "subagent") return false;
  if (hostOnline === false) return false;
  return capabilities?.supportsAdditionalDirectories === true;
}

/**
 * Determine whether an external engine card should display the collapsible
 * `附加 MCP 工具` section.
 * Hidden when the host has 0 configured MCP servers OR the engine supports
 * neither stdio nor HTTP/SSE MCP.
 */
export function shouldShowEngineMcpSection(
  servers: readonly HostMcpServerSummary[] | undefined | null,
  capabilities?:
    | Pick<HostEngineCapabilities, "supportsStdioMcp" | "supportsHttpMcp">
    | null,
): boolean {
  if (!Array.isArray(servers) || servers.length === 0) return false;
  if (!capabilities) return false;
  return Boolean(capabilities.supportsStdioMcp || capabilities.supportsHttpMcp);
}

/**
 * Resolve an engine's effective MCP budget cap and default server names from
 * the host MCP catalog response, falling back to fields on `ExternalEngineInfo`.
 */
export function resolveEngineMcpState(
  catalog: HostMcpCatalogResponse | undefined,
  engine: Pick<
    ExternalEngineInfo,
    "id" | "maxMcpSchemaBytes" | "defaultMcpServerNames"
  >,
): HostEngineMcpBudgetState {
  const catalogEntry =
    catalog?.engines?.[`acp:${engine.id}`] ?? catalog?.engines?.[engine.id];
  const maxMcpSchemaBytes =
    catalogEntry?.maxMcpSchemaBytes ?? engine.maxMcpSchemaBytes;
  const defaultServerNames =
    catalogEntry?.defaultServerNames ?? engine.defaultMcpServerNames ?? [];
  return {
    ...(maxMcpSchemaBytes !== undefined ? { maxMcpSchemaBytes } : {}),
    defaultServerNames,
  };
}
