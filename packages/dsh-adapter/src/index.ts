export const DSH_TARGET_VERSION = "0.2.2-rc.5" as const;
export const ELECTRON_TARGET_VERSION = "44.11.5" as const;

export const DSH_WEB_UI_DISABLED_ROW_IDS = [
  "web-runtime",
  "modules",
  "client-hmr",
  "harness-dev-context",
] as const;

export const METIS_PROFILE_BUNDLES = {
  server: [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "@metis/agent-base",
    "@metis/agent-server",
  ],
  localPrivate: [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "@metis/agent-base",
    "@metis/agent-server",
  ],
  headless: [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "@metis/agent-base",
    "@metis/agent-server",
  ],
} as const;

export const DSH_UPSTREAM_CONTRACT = {
  packages: [
    "@deepseek-ai/dsh",
    "@deepseek-ai/dsh-app-boot",
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "@deepseek-ai/dsh-host-webserver",
    "@deepseek-ai/dsh-client-connection",
    "@deepseek-ai/dsh-api-gateway",
    "@deepseek-ai/dsh-api-remotes",
    "@deepseek-ai/dsh-bash-local",
    "@deepseek-ai/dsh-sandbox",
    "@deepseek-ai/dsh-shell",
  ],
  referencedRowIds: {
    dshBase: ["system-prompt", "agent-default-model", "skill"],
    dshWebApp: [
      "webserver",
      "connection",
      ...DSH_WEB_UI_DISABLED_ROW_IDS,
      "ui-brand-official",
      "skill-office",
      "ui-skill",
    ],
  },
  connectionMethods: [
    "authenticatedUrl",
    "authorizeIndex",
    "authorizeConnect",
    "admit",
  ],
  clientSubpaths: [
    "@deepseek-ai/dsh-client-connection/client",
    "@deepseek-ai/dsh-api-gateway/client",
    "@deepseek-ai/dsh-api-remotes/client",
  ],
} as const;

export interface HostConnectionLike {
  authenticatedUrl(baseUrl: string): string;
  authorizeIndex(req: unknown, res: unknown): boolean;
  authorizeConnect(req: unknown, res: unknown): void;
}

export function extractProcessLaunchToken(
  connection: HostConnectionLike,
): string {
  const url = new URL(connection.authenticatedUrl("http://127.0.0.1/"));
  const token = url.searchParams.get("token");
  if (!token) {
    throw new Error(
      "dsh-adapter: connection.authenticatedUrl() did not emit a token query parameter",
    );
  }
  return token;
}

export {
  buildShellExecArgv,
  buildShellPathProbeArgv,
  buildUserShellPathProbeArgv,
  classifyShellDialect,
  detectUserShell,
  parseUserShellPathProbeOutput,
  resolveUserShell,
  toUserShellDescriptor,
  type BuildShellExecArgvOptions,
  type DetectUserShellOptions,
  type ResolveUserShellOptions,
  type ResolvedUserShell,
  type UserShellDescriptor,
  type UserShellDialect,
  type UserShellSource,
} from "./user-shell.ts";
export type {
  MetisProjectEnvResolverLike,
  MetisResolvedProjectEnv,
  MetisUserShellExecutorInternals,
} from "./user-shell-executor.ts";
export {
  LEAKED_DSH_ENV_KEYS,
  applyIsolatedRuntimeEnv,
  buildIsolatedRuntimeEnv,
  isMetisInternalControlPath,
  isMetisWorkSidecarPath,
  resolveMetisAcpCwdDir,
  resolveMetisAcpOverlayDir,
  resolveMetisAcpSessionsDir,
  resolveMetisAgentsHome,
  resolveMetisAgyPoliciesDir,
  resolveMetisArtifactsDir,
  resolveMetisDefaultModelConfigPath,
  resolveMetisDefaultWorkspaceDir,
  resolveMetisEnvSettingsPath,
  resolveMetisFastModelConfigPath,
  resolveMetisHome,
  resolveMetisHostConfigDir,
  resolveMetisHostHome,
  resolveMetisRolesDir,
  resolveMetisTempDir,
  resolveMetisTerminalTmpDir,
  resolveMetisWorkScratchDir,
  resolveMetisWorkSidecarDir,
  resolveMetisWorktreesDir,
  type IsolatedRuntimeEnvOptions,
} from "./runtime-env.ts";
export {
  initializeMetisDefaultWorkspace,
  type DefaultWorkspaceRecordLike,
  type InitializeMetisDefaultWorkspaceResult,
  type WorkspaceRegistryLike,
} from "./default-workspace.ts";
export {
  loadDshProfileRuntime,
  probeNativeRuntime,
  type DshProfileRuntime,
  type NativeRuntimeProbeResult,
} from "./runtime-boot.ts";
export { normalizeNodeBaseUrl } from "./dsh-remotes-loader.ts";
export {
  DEFAULT_LONG_POLL_TIMEOUT_HEADROOM_MS,
  DEFAULT_NODE_GET_RETRY_DELAYS_MS,
  DEFAULT_NODE_MAX_GET_RETRIES,
  DEFAULT_NODE_REQUEST_TIMEOUT_MS,
  createSingleFlightCookieRefresh,
  executeResilientNodeFetch,
  parseWaitMs,
  resolveNodeRequestTimeoutMs,
} from "./node-http.ts";
export { isTransientRemoteStreamError } from "./node-streams.ts";
export type {
  CookieHeaderProvider,
  CookieRefreshProvider,
  NodeWebSocketInit,
  WebSocketConstructorLike,
  WebSocketLike,
  WebSocketLikeEventMap,
} from "./deferred-cookie-ws.ts";
export {
  MetisNodeConnectionPool,
  MetisRemoteInvokeError,
  type MetisNodeHandle,
  type MetisRemoteStream,
  type MetisWaterfallHandler,
  type MetisWaterfallMeta,
  type NodeConnectionConfig,
  type NodeConnectionState,
} from "./node-connection-pool.ts";
export {
  NullSkillRegistry,
  type NullSkillCatalogSnapshot,
  type NullSkillProviderControl,
  type NullSkillProviderLike,
  type NullSkillsConfig,
} from "./null-skills.ts";
