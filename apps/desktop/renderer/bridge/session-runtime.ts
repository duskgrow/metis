import {
  isAcpProvider,
  isAcpSessionId,
  type AcpSessionPoller,
} from "./electron-acp";
import {
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import type {
  ExternalEngineInfo,
  HostRuntimeEngineDescriptor,
  SessionItem,
} from "./types";

export interface SessionRuntimeCapabilities {
  readonly canFork: boolean;
  readonly canCursorFork: boolean;
  readonly canRewind: boolean;
  readonly rewindsFiles: boolean;
  readonly canDelete: boolean;
  readonly canQueue: boolean;
  readonly canSteer: boolean;
  readonly canRename: boolean;
  readonly canPin: boolean;
  readonly supportsTurnDiff: boolean;
  readonly supportsCompact?: boolean;
  readonly supportsAdditionalDirectories?: boolean;
  readonly supportsStdioMcp?: boolean;
  readonly supportsHttpMcp?: boolean;
}

export interface SessionRuntimeArchiveResult {
  readonly result: ElectronIpcResult | undefined;
  /** Additional descendant IDs explicitly archived alongside `rootId`. */
  readonly archivedDescendantIds: readonly string[];
}

export interface SessionRuntimeRestoreResult {
  readonly result: ElectronIpcResult | undefined;
  /** Descendant IDs confirmed restored alongside `rootId`. */
  readonly restoredDescendantIds: readonly string[];
}

function isIpcSuccess(res: ElectronIpcResult | undefined): boolean {
  if (!res?.ok) return false;
  const data = res.data;
  if (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    (data as { ok?: unknown }).ok === false
  ) {
    return false;
  }
  return true;
}

function isGoneOrUnsupported(res: ElectronIpcResult | undefined): boolean {
  if (!res) return false;
  return (
    res.code === "SESSION_NOT_FOUND" ||
    res.code === "NOT_FOUND" ||
    res.code === "UNSUPPORTED_METHOD"
  );
}

export interface SessionRuntimeSelectModelRequest {
  readonly nodeId: string;
  readonly sessionId?: string;
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

/**
 * Unified client-side runtime adapter interface abstracting built-in Metis
 * sessions (DSH), standard ACP external engines (agy / opencode / codex-acp /
 * claude-agent-acp), and future native RPC CLI engines (`pi --mode rpc`,
 * `codex app-server`).
 *
 * Higher-level session lifecycle actions (tree archive/restore/delete, busy
 * checks, worktree cleanup, stop, model switching, follow/unfollow) delegate to
 * this contract instead of branching on engine-specific prefixes.
 */
export interface SessionRuntimeAdapter {
  readonly id: string;
  readonly capabilities: SessionRuntimeCapabilities;
  ownsSession(sessionId: string, session?: SessionItem): boolean;
  ownsProvider(provider?: string): boolean;
  archiveTree(
    nodeId: string,
    rootId: string,
    descendantIds: readonly string[],
    opts?: { readonly force?: boolean },
  ): Promise<SessionRuntimeArchiveResult>;
  restoreTree(
    nodeId: string,
    rootId: string,
    descendantIds: readonly string[],
  ): Promise<SessionRuntimeRestoreResult>;
  deleteTree?(
    nodeId: string,
    rootId: string,
    descendantIds: readonly string[],
    opts?: { readonly force?: boolean },
  ): Promise<ElectronIpcResult | undefined>;
  stopSession(
    nodeId: string,
    sessionId: string,
    session?: SessionItem,
  ): Promise<ElectronIpcResult | undefined>;
  selectModel(
    req: SessionRuntimeSelectModelRequest,
  ): Promise<ElectronIpcResult | undefined>;
  stopTracking?(sessionIds: readonly string[]): void;
}

export interface SessionRuntimeRegistry {
  register(adapter: SessionRuntimeAdapter): void;
  list(): readonly SessionRuntimeAdapter[];
  getById(id: string): SessionRuntimeAdapter | undefined;
  adapterForSession(
    sessionId: string,
    session?: SessionItem,
  ): SessionRuntimeAdapter;
  adapterForProvider(provider?: string): SessionRuntimeAdapter;
}

export interface DefaultSessionRuntimeDeps {
  readonly api: ElectronDesktopApi;
  readonly acpPoller?: AcpSessionPoller;
}

function isDeleteUnsupportedOnRemote(
  res: ElectronIpcResult | undefined,
): boolean {
  if (!res) return true;
  if (
    res.code === "UNSUPPORTED_OPERATION" ||
    res.code === "UNSUPPORTED_METHOD" ||
    res.code === "NOT_IMPLEMENTED" ||
    res.code === "METHOD_NOT_ALLOWED"
  ) {
    return true;
  }
  const msg = `${res.error ?? ""} ${
    typeof res.data === "object" && res.data !== null
      ? String((res.data as Record<string, unknown>).code ?? "") +
        " " +
        String((res.data as Record<string, unknown>).error ?? "")
      : ""
  }`;
  return /\b(?:405|501|UNSUPPORTED_OPERATION|UNSUPPORTED_METHOD|METHOD_NOT_ALLOWED|NOT_IMPLEMENTED)\b|暂不支持永久删除/i.test(
    msg,
  );
}

export const DSH_CAPABILITIES: SessionRuntimeCapabilities = {
  canFork: true,
  canCursorFork: true,
  canRewind: false,
  rewindsFiles: false,
  canDelete: true,
  canQueue: true,
  canSteer: true,
  canRename: true,
  canPin: true,
  supportsTurnDiff: true,
  supportsCompact: true,
  supportsAdditionalDirectories: false,
  supportsStdioMcp: false,
  supportsHttpMcp: false,
};

export const ACP_CAPABILITIES: SessionRuntimeCapabilities = {
  canFork: false,
  canCursorFork: false,
  canRewind: false,
  rewindsFiles: false,
  canDelete: true,
  canQueue: true,
  canSteer: false,
  canRename: false,
  canPin: false,
  supportsTurnDiff: false,
  supportsCompact: false,
  supportsAdditionalDirectories: false,
  supportsStdioMcp: false,
  supportsHttpMcp: false,
};

function extractAcpEngineDriverId(session: SessionItem): string | undefined {
  if (session.provider && isAcpProvider(session.provider)) {
    const id = session.provider.slice("acp:".length).trim();
    if (id) return id;
  }
  if (session.id.startsWith("acp-")) {
    const raw = session.id.slice("acp-".length);
    const dashIdx = raw.indexOf("-");
    const id = (dashIdx > 0 ? raw.slice(0, dashIdx) : raw).trim();
    if (id) return id;
  }
  if (session.id.startsWith("acp:")) {
    const raw = session.id.slice("acp:".length);
    const sepIdx = raw.search(/[-:]/u);
    const id = (sepIdx > 0 ? raw.slice(0, sepIdx) : raw).trim();
    if (id) return id;
  }
  return undefined;
}

/**
 * Capability-driven resolver for a session's runtime operations.
 * Reads `session.capabilities` first, then falls back to `runtimeEngines` and
 * `externalEngines` descriptors on the session's host node.
 * DSH defaults to `canFork: true, canCursorFork: true, canRewind: false`.
 */
export function resolveSessionRuntimeCapabilities(
  session: SessionItem | null | undefined,
  externalEngines?: readonly ExternalEngineInfo[],
  runtimeEngines?: readonly HostRuntimeEngineDescriptor[],
): SessionRuntimeCapabilities {
  if (!session) return DSH_CAPABILITIES;
  const isAcp =
    isAcpSessionId(session.id) ||
    session.id.startsWith("acp:") ||
    isAcpProvider(session.provider);
  const sessCaps = session.capabilities;

  if (!isAcp) {
    const dshRuntimeEngine = runtimeEngines?.find(
      (e) => e.engineId === "dsh" || e.protocol === "dsh",
    );
    const dshRtCaps = dshRuntimeEngine?.capabilities;
    return {
      canFork: sessCaps?.supportsFork ?? DSH_CAPABILITIES.canFork,
      canCursorFork:
        sessCaps?.supportsCursorFork ?? DSH_CAPABILITIES.canCursorFork,
      canRewind: sessCaps?.supportsRewind ?? DSH_CAPABILITIES.canRewind,
      rewindsFiles: sessCaps?.rewindsFiles ?? DSH_CAPABILITIES.rewindsFiles,
      canDelete: sessCaps?.supportsDelete ?? DSH_CAPABILITIES.canDelete,
      canQueue:
        sessCaps?.supportsQueue ??
        dshRtCaps?.supportsQueue ??
        DSH_CAPABILITIES.canQueue,
      canSteer:
        sessCaps?.supportsSteer ??
        dshRtCaps?.supportsSteer ??
        DSH_CAPABILITIES.canSteer,
      canRename: DSH_CAPABILITIES.canRename,
      canPin: DSH_CAPABILITIES.canPin,
      supportsTurnDiff:
        sessCaps?.supportsTurnDiff ?? DSH_CAPABILITIES.supportsTurnDiff,
      supportsCompact:
        sessCaps?.supportsCompact ?? DSH_CAPABILITIES.supportsCompact,
      supportsAdditionalDirectories: Boolean(
        sessCaps?.supportsAdditionalDirectories ??
          dshRtCaps?.supportsAdditionalDirectories ??
          DSH_CAPABILITIES.supportsAdditionalDirectories,
      ),
      supportsStdioMcp: Boolean(
        sessCaps?.supportsStdioMcp ??
          dshRtCaps?.supportsStdioMcp ??
          DSH_CAPABILITIES.supportsStdioMcp,
      ),
      supportsHttpMcp: Boolean(
        sessCaps?.supportsHttpMcp ??
          dshRtCaps?.supportsHttpMcp ??
          DSH_CAPABILITIES.supportsHttpMcp,
      ),
    };
  }

  const driverId = extractAcpEngineDriverId(session);
  const runtimeEngine = driverId
    ? runtimeEngines?.find(
        (e) =>
          e.engineId === session.provider ||
          e.engineId === `acp:${driverId}` ||
          e.engineId === driverId,
      )
    : undefined;
  const externalEngine = driverId
    ? externalEngines?.find(
        (e) => e.id === driverId || `acp:${e.id}` === session.provider,
      )
    : undefined;
  const rtCaps = runtimeEngine?.capabilities;
  const extCaps = externalEngine?.capabilities;

  return {
    canFork: Boolean(
      sessCaps?.supportsFork ??
        rtCaps?.supportsFork ??
        extCaps?.supportsFork ??
        ACP_CAPABILITIES.canFork,
    ),
    canCursorFork: Boolean(
      sessCaps?.supportsCursorFork ??
        rtCaps?.supportsCursorFork ??
        extCaps?.supportsCursorFork ??
        ACP_CAPABILITIES.canCursorFork,
    ),
    canRewind: Boolean(
      sessCaps?.supportsRewind ??
        rtCaps?.supportsRewind ??
        extCaps?.supportsRewind ??
        ACP_CAPABILITIES.canRewind,
    ),
    rewindsFiles: Boolean(
      sessCaps?.rewindsFiles ??
        rtCaps?.rewindsFiles ??
        extCaps?.rewindsFiles ??
        ACP_CAPABILITIES.rewindsFiles,
    ),
    canDelete: Boolean(
      sessCaps?.supportsDelete ??
        rtCaps?.supportsDelete ??
        ACP_CAPABILITIES.canDelete,
    ),
    canQueue: Boolean(
      sessCaps?.supportsQueue ??
        rtCaps?.supportsQueue ??
        ACP_CAPABILITIES.canQueue,
    ),
    canSteer: Boolean(
      sessCaps?.supportsSteer ??
        rtCaps?.supportsSteer ??
        ACP_CAPABILITIES.canSteer,
    ),
    canRename: ACP_CAPABILITIES.canRename,
    canPin: ACP_CAPABILITIES.canPin,
    supportsTurnDiff: Boolean(
      sessCaps?.supportsTurnDiff ??
        rtCaps?.supportsTurnDiff ??
        ACP_CAPABILITIES.supportsTurnDiff,
    ),
    supportsCompact: Boolean(
      sessCaps?.supportsCompact ??
        rtCaps?.supportsCompact ??
        ACP_CAPABILITIES.supportsCompact,
    ),
    supportsAdditionalDirectories: Boolean(
      sessCaps?.supportsAdditionalDirectories ??
        rtCaps?.supportsAdditionalDirectories ??
        extCaps?.supportsAdditionalDirectories ??
        ACP_CAPABILITIES.supportsAdditionalDirectories,
    ),
    supportsStdioMcp: Boolean(
      sessCaps?.supportsStdioMcp ??
        rtCaps?.supportsStdioMcp ??
        extCaps?.supportsStdioMcp ??
        ACP_CAPABILITIES.supportsStdioMcp,
    ),
    supportsHttpMcp: Boolean(
      sessCaps?.supportsHttpMcp ??
        rtCaps?.supportsHttpMcp ??
        extCaps?.supportsHttpMcp ??
        ACP_CAPABILITIES.supportsHttpMcp,
    ),
  };
}

export function createDshSessionRuntimeAdapter(
  deps: DefaultSessionRuntimeDeps,
): SessionRuntimeAdapter {
  const { api } = deps;
  return {
    id: "dsh",
    capabilities: DSH_CAPABILITIES,
    ownsSession(sessionId, session) {
      return !isAcpSessionId(sessionId) && !isAcpProvider(session?.provider);
    },
    ownsProvider(provider) {
      return !isAcpProvider(provider);
    },
    async archiveTree(nodeId, rootId, descendantIds, opts) {
      const result = await safeInvoke(() =>
        api.sessions?.archive({
          nodeId,
          sessionId: rootId,
          ...(opts?.force ? { stopActivity: true } : {}),
        }),
      );
      if (!isIpcSuccess(result)) {
        return { result, archivedDescendantIds: [] };
      }
      const archivedDescendantIds: string[] = [];
      for (const descId of descendantIds) {
        const childRes = await safeInvoke(() =>
          api.sessions?.archive({
            nodeId,
            sessionId: descId,
            ...(opts?.force ? { stopActivity: true } : {}),
          }),
        );
        // Already-disposed one-shot DSH subagent sessions may report not-found;
        // only treat confirmed success or explicit gone/unsupported as archived.
        if (isIpcSuccess(childRes) || isGoneOrUnsupported(childRes)) {
          archivedDescendantIds.push(descId);
        }
      }
      return { result, archivedDescendantIds };
    },
    async restoreTree(nodeId, rootId, descendantIds) {
      const result = await safeInvoke(() =>
        api.sessions?.restore({ nodeId, sessionId: rootId }),
      );
      if (!isIpcSuccess(result)) {
        return { result, restoredDescendantIds: [] };
      }
      const restoredDescendantIds: string[] = [];
      for (const descId of descendantIds) {
        const childRes = await safeInvoke(() =>
          api.sessions?.restore({ nodeId, sessionId: descId }),
        );
        if (isIpcSuccess(childRes)) {
          restoredDescendantIds.push(descId);
        }
      }
      return { result, restoredDescendantIds };
    },
    async deleteTree(nodeId, rootId, descendantIds, opts) {
      if (api.sessions?.delete) {
        const result = await safeInvoke(() =>
          api.sessions?.delete?.({
            nodeId,
            sessionId: rootId,
            ...(opts?.force ? { force: true } : {}),
          }),
        );
        if (isIpcSuccess(result)) {
          return result;
        }
        if (!isDeleteUnsupportedOnRemote(result)) {
          return result;
        }
      }
      // Graceful fallback for older remote metis-server nodes that return 405/501/UNSUPPORTED_OPERATION:
      // archive the session tree remotely and report success so the renderer hides it cleanly.
      const fallback = await this.archiveTree(nodeId, rootId, descendantIds, opts);
      if (!isIpcSuccess(fallback.result)) {
        return fallback.result;
      }
      return {
        ok: true,
        data: {
          ok: true,
          fallbackArchived: true,
          affectedSessionIds: [rootId, ...fallback.archivedDescendantIds],
        },
      };
    },
    async stopSession(nodeId, sessionId, session) {
      const isSubagent = session?.origin === "subagent";
      const stopReq = {
        nodeId,
        sessionId,
        ...(isSubagent ? { isSubagent: true } : {}),
      };
      const res = await safeInvoke(() => api.sessions?.stop(stopReq));
      if (res?.ok) return res;
      const abortRes = await safeInvoke(() => api.chat?.abort(stopReq));
      return abortRes?.ok ? abortRes : (abortRes ?? res);
    },
    async selectModel(req) {
      return safeInvoke(() =>
        api.models?.select({
          nodeId: req.nodeId,
          provider: req.provider,
          model: req.model,
          ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
          ...(req.sessionId ? { sessionId: req.sessionId } : {}),
        }),
      );
    },
  };
}

export function createAcpSessionRuntimeAdapter(
  deps: DefaultSessionRuntimeDeps,
): SessionRuntimeAdapter {
  const { api, acpPoller } = deps;
  return {
    id: "acp",
    capabilities: ACP_CAPABILITIES,
    ownsSession(sessionId, session) {
      return isAcpSessionId(sessionId) || isAcpProvider(session?.provider);
    },
    ownsProvider(provider) {
      return isAcpProvider(provider);
    },
    async archiveTree(nodeId, rootId, descendantIds, opts) {
      if (!api.sessions?.archive) {
        return {
          result: {
            ok: false,
            code: "UNSUPPORTED_METHOD",
            error: "当前宿主暂不支持归档外部引擎会话",
          },
          archivedDescendantIds: [],
        };
      }
      const result = await safeInvoke(() =>
        api.sessions?.archive({
          nodeId,
          sessionId: rootId,
          ...(opts?.force ? { stopActivity: true, force: true } : {}),
        }),
      );
      const succeeded = isIpcSuccess(result);
      if (succeeded) {
        acpPoller?.stopPolling(rootId);
        for (const descId of descendantIds) {
          acpPoller?.stopPolling(descId);
        }
      }
      return {
        result,
        archivedDescendantIds: succeeded ? [...descendantIds] : [],
      };
    },
    async restoreTree(nodeId, rootId, descendantIds) {
      if (!api.sessions?.restore) {
        return {
          result: {
            ok: false,
            code: "UNSUPPORTED_METHOD",
            error: "当前宿主暂不支持恢复外部引擎会话",
          },
          restoredDescendantIds: [],
        };
      }
      const result = await safeInvoke(() =>
        api.sessions?.restore({ nodeId, sessionId: rootId }),
      );
      return {
        result,
        restoredDescendantIds: isIpcSuccess(result) ? [...descendantIds] : [],
      };
    },
    async deleteTree(nodeId, rootId, descendantIds, opts) {
      if (!api.sessions?.delete) {
        return {
          ok: false,
          code: "UNSUPPORTED_METHOD",
          error: "当前宿主暂不支持删除外部引擎会话",
        };
      }
      const result = await safeInvoke(() =>
        api.sessions?.delete?.({
          nodeId,
          sessionId: rootId,
          ...(opts?.force ? { force: true } : {}),
        }),
      );
      if (isIpcSuccess(result)) {
        acpPoller?.stopPolling(rootId);
        for (const descId of descendantIds) {
          acpPoller?.stopPolling(descId);
        }
      }
      return result;
    },
    async stopSession(nodeId, sessionId, session) {
      acpPoller?.stopPolling(sessionId);
      const isSubagent = session?.origin === "subagent";
      const res = await safeInvoke(() =>
        api.sessions?.stop({
          nodeId,
          sessionId,
          ...(isSubagent ? { isSubagent: true } : {}),
        }),
      );
      // Cancellation produces terminal events (failed tool call, idle/cancelled
      // state) after the HTTP call returns; resume polling so they are consumed
      // promptly instead of arriving after the user's next prompt.
      if (res?.ok) {
        acpPoller?.startPolling(nodeId, sessionId);
      }
      return res;
    },
    async selectModel(req) {
      if (!req.sessionId || !api.models?.select) {
        return { ok: true, data: {} };
      }
      const effectiveModel =
        req.model && req.model !== "default" ? req.model : undefined;
      if (!effectiveModel && !req.reasoningEffort) {
        return { ok: true, data: {} };
      }
      return safeInvoke(() =>
        api.models?.select({
          nodeId: req.nodeId,
          sessionId: req.sessionId!,
          provider: req.provider,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(req.reasoningEffort
            ? { reasoningEffort: req.reasoningEffort }
            : {}),
        }),
      );
    },
    stopTracking(sessionIds) {
      for (const id of sessionIds) {
        acpPoller?.stopPolling(id);
      }
    },
  };
}

export function createSessionRuntimeRegistry(
  adapters: readonly SessionRuntimeAdapter[],
  fallbackAdapter: SessionRuntimeAdapter,
): SessionRuntimeRegistry {
  const registered = [...adapters];
  return {
    register(adapter) {
      const idx = registered.findIndex((a) => a.id === adapter.id);
      if (idx >= 0) registered[idx] = adapter;
      else registered.push(adapter);
    },
    list() {
      return [...registered];
    },
    getById(id) {
      return registered.find((a) => a.id === id);
    },
    adapterForSession(sessionId, session) {
      for (const adapter of registered) {
        if (adapter.id === fallbackAdapter.id) continue;
        if (adapter.ownsSession(sessionId, session)) return adapter;
      }
      return fallbackAdapter;
    },
    adapterForProvider(provider) {
      for (const adapter of registered) {
        if (adapter.id === fallbackAdapter.id) continue;
        if (adapter.ownsProvider(provider)) return adapter;
      }
      return fallbackAdapter;
    },
  };
}

export function createDefaultSessionRuntimeRegistry(
  deps: DefaultSessionRuntimeDeps,
): SessionRuntimeRegistry {
  const dsh = createDshSessionRuntimeAdapter(deps);
  const acp = createAcpSessionRuntimeAdapter(deps);
  // Register specialized external adapters ahead of the default DSH adapter so
  // new engines (`pi`, `codex`, etc.) automatically intercept their owned sessions/providers.
  return createSessionRuntimeRegistry([acp, dsh], dsh);
}
