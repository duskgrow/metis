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
import type { SessionItem } from "./types";

export interface SessionRuntimeCapabilities {
  readonly canFork: boolean;
  readonly canDelete: boolean;
  readonly canQueue: boolean;
  readonly canSteer: boolean;
  readonly canRename: boolean;
  readonly canPin: boolean;
  readonly supportsTurnDiff: boolean;
  readonly supportsCompact?: boolean;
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

const DSH_CAPABILITIES: SessionRuntimeCapabilities = {
  canFork: true,
  canDelete: false,
  canQueue: true,
  canSteer: true,
  canRename: true,
  canPin: true,
  supportsTurnDiff: true,
  supportsCompact: true,
};

const ACP_CAPABILITIES: SessionRuntimeCapabilities = {
  canFork: false,
  canDelete: true,
  canQueue: false,
  canSteer: false,
  canRename: false,
  canPin: false,
  supportsTurnDiff: false,
  supportsCompact: false,
};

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
      if (!api.acp?.sessionArchive) {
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
        api.acp?.sessionArchive?.({
          nodeId,
          sessionId: rootId,
          ...(opts?.force ? { force: true } : {}),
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
      if (!api.acp?.sessionRestore) {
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
        api.acp?.sessionRestore?.({ nodeId, sessionId: rootId }),
      );
      return {
        result,
        restoredDescendantIds: isIpcSuccess(result) ? [...descendantIds] : [],
      };
    },
    async deleteTree(nodeId, rootId, descendantIds, opts) {
      const invokeDelete = api.sessions?.delete
        ? () =>
            api.sessions?.delete?.({
              nodeId,
              sessionId: rootId,
              ...(opts?.force ? { force: true } : {}),
            })
        : api.acp?.sessionDelete
          ? () =>
              api.acp?.sessionDelete?.({
                nodeId,
                sessionId: rootId,
                ...(opts?.force ? { force: true } : {}),
              })
          : undefined;
      if (!invokeDelete) {
        return {
          ok: false,
          code: "UNSUPPORTED_METHOD",
          error: "当前宿主暂不支持删除外部引擎会话",
        };
      }
      const result = await safeInvoke(invokeDelete);
      if (isIpcSuccess(result)) {
        acpPoller?.stopPolling(rootId);
        for (const descId of descendantIds) {
          acpPoller?.stopPolling(descId);
        }
      }
      return result;
    },
    async stopSession(nodeId, sessionId) {
      acpPoller?.stopPolling(sessionId);
      const res = await safeInvoke(() =>
        api.acp?.sessionCancel?.({ nodeId, sessionId }),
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
      if (!req.sessionId || !api.acp?.sessionConfig) {
        return { ok: true, data: {} };
      }
      const tasks: Array<Promise<ElectronIpcResult | undefined>> = [];
      if (req.model && req.model !== "default") {
        tasks.push(
          safeInvoke(() =>
            api.acp?.sessionConfig({
              nodeId: req.nodeId,
              sessionId: req.sessionId!,
              configId: "model",
              value: req.model,
            }),
          ),
        );
      }
      if (req.reasoningEffort) {
        tasks.push(
          safeInvoke(() =>
            api.acp?.sessionConfig({
              nodeId: req.nodeId,
              sessionId: req.sessionId!,
              configId: "thought_level",
              value: req.reasoningEffort!,
            }),
          ),
        );
      }
      const results = await Promise.all(tasks);
      const failed = results.find((r) => r && !r.ok);
      return failed ?? results[0] ?? { ok: true, data: {} };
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
