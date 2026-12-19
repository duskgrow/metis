import { isTransientTransportError } from "@metis/protocol/runtime";
import type { DesktopSnapshot, HostStatus } from "./types";

export type ScopedErrorScope = "global" | "host" | "session" | "action";

export interface ScopedErrorEntry {
  id: string;
  scope: ScopedErrorScope;
  message: string;
  code?: string;
  hostId?: string;
  sessionId?: string;
  transient?: boolean;
  createdAtMs: number;
}

export interface RecordScopedErrorInput {
  readonly id?: string;
  readonly scope: ScopedErrorScope;
  readonly message: string;
  readonly code?: string;
  readonly rawError?: unknown;
  readonly hostId?: string;
  readonly sessionId?: string;
  readonly transient?: boolean;
  readonly createdAtMs?: number;
}

export interface VisibleErrorsViewQuery {
  readonly activeHostId?: string | null;
  readonly activeSessionId?: string | null;
  readonly hostStatusById?: Readonly<Record<string, HostStatus | "error" | string>>;
}

export interface ScopedErrorStore {
  recordError(input: RecordScopedErrorInput): ScopedErrorEntry;
  clearGlobalErrors(): boolean;
  clearHostErrors(hostId: string): boolean;
  clearSessionErrors(sessionId: string): boolean;
  clearActionErrors(sessionId?: string): boolean;
  dismissError(idOrScope: string | ScopedErrorScope): boolean;
  getEntries(): ScopedErrorEntry[];
  getVisibleErrorsForView(query: VisibleErrorsViewQuery): ScopedErrorEntry[];
  clearAll(): boolean;
}

const MAX_SCOPED_ERRORS = 64;

const GRACE_HOST_STATUSES: ReadonlySet<string> = new Set([
  "starting",
  "connecting",
  "reconnecting",
]);

const VALID_SCOPES: ReadonlySet<string> = new Set([
  "global",
  "host",
  "session",
  "action",
]);

export function isHostStatusInGrace(status?: string | null): boolean {
  return typeof status === "string" && GRACE_HOST_STATUSES.has(status);
}

export function isScopedErrorTransient(
  entry: Pick<ScopedErrorEntry, "transient" | "code" | "message">,
  rawError?: unknown,
): boolean {
  if (entry.transient === true) return true;
  if (entry.transient === false) return false;
  if (rawError !== undefined && isTransientTransportError(rawError)) {
    return true;
  }
  return isTransientTransportError({
    ...(entry.code ? { code: entry.code } : {}),
    message: entry.message,
  });
}

function isEntryVisibleInView(
  entry: ScopedErrorEntry,
  query: VisibleErrorsViewQuery,
): boolean {
  const activeHostId = query.activeHostId?.trim() || null;
  const activeSessionId = query.activeSessionId?.trim() || null;

  if (entry.scope === "host") {
    if (!activeHostId || entry.hostId !== activeHostId) return false;
  } else if (entry.scope === "session") {
    if (!activeSessionId || entry.sessionId !== activeSessionId) return false;
    if (entry.hostId && activeHostId && entry.hostId !== activeHostId) {
      return false;
    }
  } else if (entry.scope === "action") {
    if (entry.sessionId) {
      if (!activeSessionId || entry.sessionId !== activeSessionId) return false;
    } else if (entry.hostId) {
      if (!activeHostId || entry.hostId !== activeHostId) return false;
    }
  }

  // Grace / Transient Suppression Rule (L0/L1):
  // Suppress transient transport errors while the host is starting/connecting/reconnecting.
  // Non-transient errors, user-action errors, and errors on settled hosts (offline/degraded/error)
  // always surface to the user.
  if (entry.scope !== "action" && isScopedErrorTransient(entry)) {
    const targetHostId = entry.hostId ?? activeHostId ?? undefined;
    const hostStatus = targetHostId
      ? query.hostStatusById?.[targetHostId]
      : undefined;
    if (isHostStatusInGrace(hostStatus)) {
      return false;
    }
  }

  return true;
}

export function createScopedErrorStore(opts?: {
  readonly now?: () => number;
}): ScopedErrorStore {
  const now = opts?.now ?? (() => Date.now());
  const entries: ScopedErrorEntry[] = [];
  let seq = 0;

  const removeMatching = (
    predicate: (entry: ScopedErrorEntry) => boolean,
  ): boolean => {
    let removed = false;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (predicate(entries[i]!)) {
        entries.splice(i, 1);
        removed = true;
      }
    }
    return removed;
  };

  return {
    recordError(input) {
      const message = input.message.trim() || "操作失败，请稍后重试。";
      const code = input.code?.trim() || undefined;
      const hostId = input.hostId?.trim() || undefined;
      const sessionId = input.sessionId?.trim() || undefined;
      const transient =
        typeof input.transient === "boolean"
          ? input.transient
          : isScopedErrorTransient({ code, message }, input.rawError);
      const id = input.id?.trim() || `err-${++seq}`;
      const createdAtMs = input.createdAtMs ?? now();

      const nextEntry: ScopedErrorEntry = {
        id,
        scope: input.scope,
        message,
        ...(code ? { code } : {}),
        ...(hostId ? { hostId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(transient ? { transient: true } : { transient: false }),
        createdAtMs,
      };

      // Deduplicate by explicit id or identical scope/target/message.
      removeMatching(
        (existing) =>
          existing.id === id ||
          (existing.scope === nextEntry.scope &&
            existing.hostId === nextEntry.hostId &&
            existing.sessionId === nextEntry.sessionId &&
            existing.message === nextEntry.message),
      );

      entries.push(nextEntry);
      if (entries.length > MAX_SCOPED_ERRORS) {
        entries.splice(0, entries.length - MAX_SCOPED_ERRORS);
      }
      return { ...nextEntry };
    },

    clearGlobalErrors() {
      return removeMatching((e) => e.scope === "global");
    },

    clearHostErrors(hostId) {
      const target = hostId.trim();
      if (!target) return false;
      return removeMatching(
        (e) =>
          e.hostId === target &&
          (e.scope === "host" ||
            (e.scope === "session" && isScopedErrorTransient(e))),
      );
    },

    clearSessionErrors(sessionId) {
      const target = sessionId.trim();
      if (!target) return false;
      return removeMatching(
        (e) => e.scope === "session" && e.sessionId === target,
      );
    },

    clearActionErrors(sessionId) {
      if (sessionId === undefined) {
        return removeMatching((e) => e.scope === "action");
      }
      const target = sessionId.trim();
      if (!target) return false;
      return removeMatching(
        (e) => e.scope === "action" && e.sessionId === target,
      );
    },

    dismissError(idOrScope) {
      const target = idOrScope.trim();
      if (!target) return false;
      if (VALID_SCOPES.has(target)) {
        return removeMatching((e) => e.scope === target);
      }
      return removeMatching((e) => e.id === target);
    },

    getEntries() {
      return entries.map((e) => ({ ...e }));
    },

    getVisibleErrorsForView(query) {
      return entries
        .filter((entry) => isEntryVisibleInView(entry, query))
        .map((e) => ({ ...e }));
    },

    clearAll() {
      if (entries.length === 0) return false;
      entries.length = 0;
      return true;
    },
  };
}

const storeByState = new WeakMap<DesktopSnapshot, ScopedErrorStore>();

export function attachScopedErrorStore(
  state: DesktopSnapshot,
  store: ScopedErrorStore,
): void {
  storeByState.set(state, store);
}

export function getAttachedScopedErrorStore(
  state: DesktopSnapshot,
): ScopedErrorStore | undefined {
  return storeByState.get(state);
}

export function resolveActiveViewScope(state: DesktopSnapshot): {
  readonly activeHostId: string | null;
  readonly activeSessionId: string | null;
  readonly hostStatusById: Record<string, HostStatus>;
} {
  const hostStatusById: Record<string, HostStatus> = {};
  for (const host of state.hosts) {
    hostStatusById[host.id] = host.status;
  }

  const activeSession =
    (state.activeSessionId
      ? state.sessions.find((s) => s.id === state.activeSessionId)
      : undefined) ??
    state.draftSession ??
    null;

  const activeSessionId =
    activeSession?.id ??
    (state.activeSessionId && state.activeSessionId.trim()
      ? state.activeSessionId
      : null);

  const visibleHosts = state.hosts.filter((h) => h.lifecycle !== "hidden");
  const fallbackHost =
    visibleHosts.find((h) => h.status === "online") ??
    visibleHosts[0] ??
    state.hosts[0] ??
    null;

  const activeHostId =
    activeSession?.hostId ??
    state.activeWorkspace?.hostId ??
    fallbackHost?.id ??
    null;

  return { activeHostId, activeSessionId, hostStatusById };
}

export function projectScopedErrorsToSnapshot(
  store: ScopedErrorStore,
  state: DesktopSnapshot,
): void {
  const allEntries = store.getEntries();
  state.scopedErrors = allEntries;

  const { activeHostId, activeSessionId, hostStatusById } =
    resolveActiveViewScope(state);

  const sessionHostById = new Map<string, string>();
  for (const s of state.sessions) {
    sessionHostById.set(s.id, s.hostId);
  }
  if (state.draftSession) {
    sessionHostById.set(state.draftSession.id, state.draftSession.hostId);
  }

  const nextSessionErrors: Record<string, string> = {};
  for (const entry of allEntries) {
    if (entry.scope !== "session" || !entry.sessionId) continue;
    const hostId = entry.hostId ?? sessionHostById.get(entry.sessionId);
    const status = hostId ? hostStatusById[hostId] : undefined;
    if (isScopedErrorTransient(entry) && isHostStatusInGrace(status)) {
      continue;
    }
    nextSessionErrors[entry.sessionId] = entry.message;
  }
  state.sessionErrorsBySession = nextSessionErrors;

  const visible = store.getVisibleErrorsForView({
    activeHostId,
    activeSessionId,
    hostStatusById,
  });
  state.lastError =
    visible.length > 0 ? visible[visible.length - 1]!.message : null;
}

export function recordScopedErrorOnState(
  state: DesktopSnapshot,
  input: RecordScopedErrorInput,
): void {
  const store = storeByState.get(state);
  if (store) {
    store.recordError(input);
    projectScopedErrorsToSnapshot(store, state);
    return;
  }
  const message = input.message.trim() || "操作失败，请稍后重试。";
  if (input.scope === "session" && input.sessionId) {
    if (!state.sessionErrorsBySession) state.sessionErrorsBySession = {};
    state.sessionErrorsBySession[input.sessionId] = message;
  }
  state.lastError = message;
}

export function clearSessionErrorsOnState(
  state: DesktopSnapshot,
  sessionId: string,
  opts?: { readonly includeAction?: boolean },
): boolean {
  const store = storeByState.get(state);
  if (store) {
    const clearedSession = store.clearSessionErrors(sessionId);
    const clearedAction = opts?.includeAction
      ? store.clearActionErrors(sessionId)
      : false;
    if (clearedSession || clearedAction) {
      projectScopedErrorsToSnapshot(store, state);
      return true;
    }
    return false;
  }
  let changed = false;
  if (state.sessionErrorsBySession?.[sessionId]) {
    delete state.sessionErrorsBySession[sessionId];
    changed = true;
  }
  return changed;
}

export function clearHostErrorsOnState(
  state: DesktopSnapshot,
  hostId: string,
): boolean {
  const store = storeByState.get(state);
  if (!store) return false;
  const cleared = store.clearHostErrors(hostId);
  if (cleared) {
    projectScopedErrorsToSnapshot(store, state);
  }
  return cleared;
}

export function clearGlobalErrorsOnState(state: DesktopSnapshot): boolean {
  const store = storeByState.get(state);
  if (!store) return false;
  const cleared = store.clearGlobalErrors();
  if (cleared) {
    projectScopedErrorsToSnapshot(store, state);
  }
  return cleared;
}

export function getVisibleErrorsFromSnapshot(
  snapshot: DesktopSnapshot,
  query: VisibleErrorsViewQuery,
): ScopedErrorEntry[] {
  const entries = snapshot.scopedErrors ?? [];
  return entries
    .filter((entry) => isEntryVisibleInView(entry, query))
    .map((e) => ({ ...e }));
}
