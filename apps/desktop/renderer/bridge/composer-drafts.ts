import type { ComposerInlineNode } from "../components/composer-document";
import type { ComposerAttachment, InlineDiffComment } from "./types";

export const NEW_SESSION_DRAFT_KEY = "__new__" as const;
export const COMPOSER_DRAFT_DEBOUNCE_MS = 300;
const LOCAL_STORAGE_PREFIX = "metis:composer-draft:v1:";
const MAX_LOCAL_STORAGE_DRAFTS = 50;

export interface ComposerDraftState {
  readonly text: string;
  readonly attachments: readonly ComposerAttachment[];
  readonly comments: readonly InlineDiffComment[];
  readonly inlineNodes?: Readonly<Record<string, ComposerInlineNode>>;
  readonly updatedAt: number;
}

export interface ComposerDraftIpcEntry {
  readonly schemaVersion?: number;
  readonly hostId: string;
  readonly draftKey: string;
  readonly updatedAt: number;
  readonly text: string;
  readonly attachments: readonly ComposerAttachment[];
  readonly comments: readonly InlineDiffComment[];
  readonly inlineNodes?: Readonly<Record<string, ComposerInlineNode>>;
}

export interface DesktopDraftsIpcApi {
  read(req: {
    readonly hostId: string;
    readonly draftKey: string;
  }): Promise<{
    readonly ok: boolean;
    readonly data?: ComposerDraftIpcEntry | null;
  }>;
  write(req: {
    readonly hostId: string;
    readonly draftKey: string;
    readonly text: string;
    readonly attachments: readonly ComposerAttachment[];
    readonly comments: readonly InlineDiffComment[];
    readonly inlineNodes?: Readonly<Record<string, ComposerInlineNode>>;
    readonly updatedAt?: number;
  }): Promise<{
    readonly ok: boolean;
    readonly data?: { readonly written: boolean };
  }>;
  delete(req: {
    readonly hostId: string;
    readonly draftKey: string;
  }): Promise<{
    readonly ok: boolean;
    readonly data?: { readonly deleted: boolean };
  }>;
  clearHost(req: {
    readonly hostId: string;
  }): Promise<{
    readonly ok: boolean;
    readonly data?: { readonly cleared: number };
  }>;
}

export interface ComposerDraftStorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ComposerDraftManagerOptions {
  readonly ipc?: DesktopDraftsIpcApi | null;
  readonly resolveIpc?: () => DesktopDraftsIpcApi | null;
  readonly storage?: ComposerDraftStorageLike | null;
  readonly debounceMs?: number;
  readonly now?: () => number;
  readonly schedule?: (fn: () => void, delayMs: number) => unknown;
  readonly cancel?: (handle: unknown) => void;
  readonly attachLifecycleListeners?: boolean;
}

export interface SetDraftPartOptions {
  readonly immediate?: boolean;
  readonly isComposing?: boolean;
}

export interface ComposerDraftManager {
  getSync(hostId: string, draftKey: string): ComposerDraftState | null;
  hasLoaded(hostId: string, draftKey: string): boolean;
  hasDirty(hostId: string, draftKey: string): boolean;
  load(hostId: string, draftKey: string): Promise<ComposerDraftState | null>;
  setComposerPart(
    hostId: string,
    draftKey: string,
    patch: {
      readonly text: string;
      readonly attachments: readonly ComposerAttachment[];
      readonly inlineNodes?: Readonly<Record<string, ComposerInlineNode>>;
    },
    opts?: SetDraftPartOptions,
  ): void;
  setCommentsPart(
    hostId: string,
    draftKey: string,
    comments: readonly InlineDiffComment[],
    opts?: { readonly immediate?: boolean },
  ): void;
  setDraft(
    hostId: string,
    draftKey: string,
    draft: {
      readonly text: string;
      readonly attachments: readonly ComposerAttachment[];
      readonly comments: readonly InlineDiffComment[];
      readonly inlineNodes?: Readonly<Record<string, ComposerInlineNode>>;
    },
    opts?: SetDraftPartOptions,
  ): void;
  flush(hostId?: string, draftKey?: string): Promise<void>;
  delete(hostId: string, draftKey: string): Promise<void>;
  clearHost(hostId: string): Promise<void>;
  subscribe(
    hostId: string,
    draftKey: string,
    listener: (entry: ComposerDraftState | null) => void,
  ): () => void;
  reset(): void;
  dispose(): void;
}

export function resolveComposerDraftHostId(
  hostId?: string | null,
): string {
  const trimmed = hostId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "local";
}

export function resolveComposerDraftKey(
  sessionId?: string | null,
): string {
  const trimmed = sessionId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : NEW_SESSION_DRAFT_KEY;
}

export function isComposerDraftEmpty(draft: {
  readonly text: string;
  readonly attachments: readonly unknown[];
  readonly comments: readonly unknown[];
  readonly inlineNodes?: Readonly<Record<string, unknown>>;
}): boolean {
  return (
    draft.text.trim().length === 0 &&
    draft.attachments.length === 0 &&
    draft.comments.length === 0 &&
    (!draft.inlineNodes || Object.keys(draft.inlineNodes).length === 0)
  );
}

function makeCompositeKey(hostId: string, draftKey: string): string {
  return `${hostId}\0${draftKey}`;
}

function makeStorageKey(hostId: string, draftKey: string): string {
  return `${LOCAL_STORAGE_PREFIX}${encodeURIComponent(hostId)}::${encodeURIComponent(draftKey)}`;
}

function resolveWindowDraftsIpc(): DesktopDraftsIpcApi | null {
  if (typeof window === "undefined") return null;
  const desktop = (
    window as unknown as {
      readonly metisDesktop?: { readonly drafts?: DesktopDraftsIpcApi };
    }
  ).metisDesktop;
  const drafts = desktop?.drafts;
  if (
    drafts &&
    typeof drafts.read === "function" &&
    typeof drafts.write === "function" &&
    typeof drafts.delete === "function" &&
    typeof drafts.clearHost === "function"
  ) {
    return drafts;
  }
  return null;
}

function resolveWindowLocalStorage(): ComposerDraftStorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const FORBIDDEN_INLINE_NODE_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function sanitizeLoadedInlineNodes(
  raw: unknown,
): Readonly<Record<string, ComposerInlineNode>> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, ComposerInlineNode> = {};
  let count = 0;
  for (const [key, item] of Object.entries(raw)) {
    if (FORBIDDEN_INLINE_NODE_KEYS.has(key)) continue;
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.kind !== "string") {
      continue;
    }
    if (item.id !== key) continue;
    out[key] = { ...(item as unknown as ComposerInlineNode) };
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function cloneInlineNodes(
  nodes?: Readonly<Record<string, ComposerInlineNode>>,
): Record<string, ComposerInlineNode> | undefined {
  if (!nodes) return undefined;
  const entries = Object.entries(nodes);
  if (entries.length === 0) return undefined;
  const out: Record<string, ComposerInlineNode> = {};
  for (const [key, node] of entries) {
    out[key] = { ...node };
  }
  return out;
}

function sanitizeLoadedDraft(raw: unknown): ComposerDraftState | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.text !== "string") return null;
  const attachments = Array.isArray(raw.attachments)
    ? (raw.attachments.filter(
        (item) => isRecord(item) && typeof item.id === "string" && typeof item.kind === "string",
      ) as ComposerAttachment[])
    : [];
  const comments = Array.isArray(raw.comments)
    ? (raw.comments.filter(
        (item) =>
          isRecord(item) &&
          typeof item.id === "string" &&
          typeof item.filePath === "string" &&
          typeof item.line === "number" &&
          typeof item.body === "string",
      ) as InlineDiffComment[])
    : [];
  const inlineNodes = sanitizeLoadedInlineNodes(raw.inlineNodes);
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : Date.now();
  const state: ComposerDraftState = {
    text: raw.text,
    attachments,
    comments,
    ...(inlineNodes ? { inlineNodes } : {}),
    updatedAt,
  };
  return isComposerDraftEmpty(state) ? null : state;
}

function cloneDraftState(state: ComposerDraftState): ComposerDraftState {
  const clonedNodes = cloneInlineNodes(state.inlineNodes);
  return {
    text: state.text,
    attachments: [...state.attachments],
    comments: [...state.comments],
    ...(clonedNodes ? { inlineNodes: clonedNodes } : {}),
    updatedAt: state.updatedAt,
  };
}

export function createComposerDraftManager(
  opts?: ComposerDraftManagerOptions,
): ComposerDraftManager {
  const debounceMs = Math.max(
    0,
    Math.floor(opts?.debounceMs ?? COMPOSER_DRAFT_DEBOUNCE_MS),
  );
  const now = opts?.now ?? (() => Date.now());
  const schedule =
    opts?.schedule ??
    ((fn: () => void, delayMs: number): unknown => setTimeout(fn, delayMs));
  const cancel =
    opts?.cancel ??
    ((handle: unknown): void => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });

  const getIpc = (): DesktopDraftsIpcApi | null => {
    if (opts && "ipc" in opts) return opts.ipc ?? null;
    if (opts?.resolveIpc) return opts.resolveIpc();
    return resolveWindowDraftsIpc();
  };

  const getStorage = (): ComposerDraftStorageLike | null => {
    if (opts && "storage" in opts) return opts.storage ?? null;
    return resolveWindowLocalStorage();
  };

  const memory = new Map<string, ComposerDraftState>();
  const loadedKeys = new Set<string>();
  const dirtyKeys = new Map<
    string,
    { readonly hostId: string; readonly draftKey: string; readonly op: "write" | "delete" }
  >();
  const debounceTimers = new Map<string, unknown>();
  const inFlightLoads = new Map<string, Promise<ComposerDraftState | null>>();
  const loadMutations = new Map<
    string,
    { composer: boolean; comments: boolean; invalidated: boolean }
  >();
  const keyVersion = new Map<string, number>();
  const hostClearEpoch = new Map<string, number>();
  const listeners = new Map<
    string,
    Set<(entry: ComposerDraftState | null) => void>
  >();

  const bumpVersion = (key: string): number => {
    const next = (keyVersion.get(key) ?? 0) + 1;
    keyVersion.set(key, next);
    return next;
  };

  const notify = (key: string, value: ComposerDraftState | null): void => {
    const set = listeners.get(key);
    if (!set || set.size === 0) return;
    const snapshot = value ? cloneDraftState(value) : null;
    for (const fn of [...set]) {
      try {
        fn(snapshot);
      } catch {
        // Isolate listener failures.
      }
    }
  };

  const clearTimer = (key: string): void => {
    const handle = debounceTimers.get(key);
    if (handle !== undefined) {
      cancel(handle);
      debounceTimers.delete(key);
    }
  };

  const readFromLocalStorage = (
    hostId: string,
    draftKey: string,
  ): ComposerDraftState | null => {
    const storage = getStorage();
    if (!storage) return null;
    const sKey = makeStorageKey(hostId, draftKey);
    try {
      const raw = storage.getItem(sKey);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      const valid = sanitizeLoadedDraft(parsed);
      if (!valid) {
        storage.removeItem(sKey);
        return null;
      }
      return valid;
    } catch {
      return null;
    }
  };

  const writeToLocalStorage = (
    hostId: string,
    draftKey: string,
    entry: ComposerDraftState,
  ): void => {
    const storage = getStorage();
    if (!storage) return;
    const sKey = makeStorageKey(hostId, draftKey);
    try {
      // Bound total stored entries in browser fallback mode.
      const existingKeys: Array<{ key: string; updatedAt: number }> = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (!k || !k.startsWith(LOCAL_STORAGE_PREFIX) || k === sKey) continue;
        let updatedAt = 0;
        try {
          const parsed: unknown = JSON.parse(storage.getItem(k) ?? "");
          if (isRecord(parsed) && typeof parsed.updatedAt === "number") {
            updatedAt = parsed.updatedAt;
          }
        } catch {
          updatedAt = 0;
        }
        existingKeys.push({ key: k, updatedAt });
      }
      if (existingKeys.length >= MAX_LOCAL_STORAGE_DRAFTS) {
        existingKeys.sort((a, b) => a.updatedAt - b.updatedAt);
        const excess = existingKeys.length - MAX_LOCAL_STORAGE_DRAFTS + 1;
        for (let i = 0; i < excess; i += 1) {
          storage.removeItem(existingKeys[i]!.key);
        }
      }
      storage.setItem(
        sKey,
        JSON.stringify({
          schemaVersion: 1,
          hostId,
          draftKey,
          updatedAt: entry.updatedAt,
          text: entry.text,
          attachments: entry.attachments,
          comments: entry.comments,
          ...(entry.inlineNodes && Object.keys(entry.inlineNodes).length > 0
            ? { inlineNodes: entry.inlineNodes }
            : {}),
        }),
      );
    } catch {
      // QuotaExceededError or private browsing: in-memory cache still preserves the draft.
    }
  };

  const deleteFromLocalStorage = (hostId: string, draftKey: string): void => {
    const storage = getStorage();
    if (!storage) return;
    try {
      storage.removeItem(makeStorageKey(hostId, draftKey));
    } catch {
      // Ignore storage errors.
    }
  };

  const clearHostFromLocalStorage = (hostId: string): void => {
    const storage = getStorage();
    if (!storage) return;
    const prefix = `${LOCAL_STORAGE_PREFIX}${encodeURIComponent(hostId)}::`;
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k && k.startsWith(prefix)) toRemove.push(k);
      }
      for (const k of toRemove) {
        storage.removeItem(k);
      }
    } catch {
      // Ignore storage errors.
    }
  };

  const persistKeyNow = async (
    hostId: string,
    draftKey: string,
    op: "write" | "delete",
  ): Promise<void> => {
    const key = makeCompositeKey(hostId, draftKey);
    const ipc = getIpc();
    const current = memory.get(key);

    if (op === "delete" || !current || isComposerDraftEmpty(current)) {
      if (ipc) {
        try {
          await ipc.delete({ hostId, draftKey });
        } catch {
          // Ignore best-effort IPC failures.
        }
      } else {
        deleteFromLocalStorage(hostId, draftKey);
      }
      return;
    }

    if (ipc) {
      try {
        await ipc.write({
          hostId,
          draftKey,
          text: current.text,
          attachments: current.attachments,
          comments: current.comments,
          ...(current.inlineNodes && Object.keys(current.inlineNodes).length > 0
            ? { inlineNodes: current.inlineNodes }
            : {}),
          updatedAt: current.updatedAt,
        });
      } catch {
        // Ignore best-effort IPC failures.
      }
    } else {
      writeToLocalStorage(hostId, draftKey, current);
    }
  };

  const scheduleOrFlushKey = (
    hostId: string,
    draftKey: string,
    op: "write" | "delete",
    optsArg?: SetDraftPartOptions,
  ): void => {
    const key = makeCompositeKey(hostId, draftKey);
    dirtyKeys.set(key, { hostId, draftKey, op });
    clearTimer(key);

    // Never hit disk while actively composing CJK IME text; keep state in memory
    // and defer disk persistence until composition ends or an explicit flush occurs.
    if (optsArg?.isComposing) {
      return;
    }

    if (optsArg?.immediate || debounceMs === 0) {
      dirtyKeys.delete(key);
      void persistKeyNow(hostId, draftKey, op);
      return;
    }

    const handle = schedule(() => {
      debounceTimers.delete(key);
      const pending = dirtyKeys.get(key);
      if (!pending) return;
      dirtyKeys.delete(key);
      void persistKeyNow(pending.hostId, pending.draftKey, pending.op);
    }, debounceMs);
    debounceTimers.set(key, handle);
  };

  const getSync = (
    rawHostId: string,
    rawDraftKey: string,
  ): ComposerDraftState | null => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const key = makeCompositeKey(hostId, draftKey);
    const cached = memory.get(key);
    if (cached) return cloneDraftState(cached);

    // In browser fallback mode (no Electron IPC), hydrate synchronously from localStorage.
    if (!loadedKeys.has(key) && !getIpc()) {
      const fromStorage = readFromLocalStorage(hostId, draftKey);
      loadedKeys.add(key);
      if (fromStorage) {
        memory.set(key, fromStorage);
        return cloneDraftState(fromStorage);
      }
    }
    return null;
  };

  const hasLoaded = (rawHostId: string, rawDraftKey: string): boolean => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const key = makeCompositeKey(hostId, draftKey);
    return loadedKeys.has(key);
  };

  const hasDirty = (rawHostId: string, rawDraftKey: string): boolean => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const key = makeCompositeKey(hostId, draftKey);
    return dirtyKeys.has(key);
  };

  const load = async (
    rawHostId: string,
    rawDraftKey: string,
  ): Promise<ComposerDraftState | null> => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const key = makeCompositeKey(hostId, draftKey);

    if (loadedKeys.has(key)) {
      const hit = memory.get(key);
      return hit ? cloneDraftState(hit) : null;
    }

    const existingFlight = inFlightLoads.get(key);
    if (existingFlight) return existingFlight;

    const ipc = getIpc();
    if (!ipc) {
      const fromStorage = readFromLocalStorage(hostId, draftKey);
      loadedKeys.add(key);
      if (fromStorage) {
        memory.set(key, fromStorage);
        return cloneDraftState(fromStorage);
      }
      return null;
    }

    const startHostEpoch = hostClearEpoch.get(hostId) ?? 0;
    const mutationTracker = {
      composer: false,
      comments: false,
      invalidated: false,
    };
    loadMutations.set(key, mutationTracker);

    const task = (async (): Promise<ComposerDraftState | null> => {
      let rawEntry: ComposerDraftIpcEntry | null = null;
      try {
        const res = await ipc.read({ hostId, draftKey });
        if (res?.ok && res.data) {
          rawEntry = res.data;
        }
      } catch {
        rawEntry = null;
      }

      if (
        (hostClearEpoch.get(hostId) ?? 0) !== startHostEpoch ||
        mutationTracker.invalidated
      ) {
        const cur = memory.get(key);
        return cur ? cloneDraftState(cur) : null;
      }

      const diskEntry = sanitizeLoadedDraft(rawEntry);
      loadedKeys.add(key);

      if (!diskEntry) {
        const cur = memory.get(key);
        return cur ? cloneDraftState(cur) : null;
      }

      const localCur = memory.get(key);
      let merged: ComposerDraftState;
      if (mutationTracker.composer && mutationTracker.comments) {
        // Both parts were mutated locally while loading; local wins completely.
        return localCur ? cloneDraftState(localCur) : null;
      } else if (mutationTracker.composer) {
        // Keep locally edited text/inlineNodes/attachments, merge comments from disk.
        const localNodes = cloneInlineNodes(localCur?.inlineNodes);
        merged = {
          text: localCur?.text ?? "",
          attachments: localCur ? [...localCur.attachments] : [],
          ...(localNodes ? { inlineNodes: localNodes } : {}),
          comments: [...diskEntry.comments],
          updatedAt: Math.max(localCur?.updatedAt ?? 0, diskEntry.updatedAt),
        };
      } else if (mutationTracker.comments) {
        // Keep locally edited comments, merge text/inlineNodes/attachments from disk.
        const diskNodes = cloneInlineNodes(diskEntry.inlineNodes);
        merged = {
          text: diskEntry.text,
          attachments: [...diskEntry.attachments],
          ...(diskNodes ? { inlineNodes: diskNodes } : {}),
          comments: localCur ? [...localCur.comments] : [],
          updatedAt: Math.max(localCur?.updatedAt ?? 0, diskEntry.updatedAt),
        };
      } else {
        merged = diskEntry;
      }

      if (isComposerDraftEmpty(merged)) {
        memory.delete(key);
        return null;
      }

      memory.set(key, merged);
      notify(key, merged);

      // If a partial local mutation occurred during load, persist the merged result.
      if (mutationTracker.composer || mutationTracker.comments) {
        scheduleOrFlushKey(hostId, draftKey, "write");
      }
      return cloneDraftState(merged);
    })().finally(() => {
      if (inFlightLoads.get(key) === task) {
        inFlightLoads.delete(key);
      }
      if (loadMutations.get(key) === mutationTracker) {
        loadMutations.delete(key);
      }
    });

    inFlightLoads.set(key, task);
    return task;
  };

  const applyUpdate = (
    rawHostId: string,
    rawDraftKey: string,
    next: ComposerDraftState,
    part: "composer" | "comments" | "all",
    optsArg?: SetDraftPartOptions,
  ): void => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const key = makeCompositeKey(hostId, draftKey);

    const tracker = loadMutations.get(key);
    if (tracker) {
      if (part === "composer" || part === "all") tracker.composer = true;
      if (part === "comments" || part === "all") tracker.comments = true;
    }

    const hadEntry = memory.has(key) || dirtyKeys.has(key);
    const empty = isComposerDraftEmpty(next);
    if (empty) {
      if (!hadEntry) {
        return;
      }
      bumpVersion(key);
      memory.delete(key);
      loadedKeys.add(key);
      scheduleOrFlushKey(hostId, draftKey, "delete", optsArg);
      notify(key, null);
      return;
    }

    bumpVersion(key);
    const cloned = cloneDraftState(next);
    memory.set(key, cloned);
    if (part === "all") {
      loadedKeys.add(key);
    }
    scheduleOrFlushKey(hostId, draftKey, "write", optsArg);
    notify(key, cloned);
  };

  const setComposerPart = (
    rawHostId: string,
    rawDraftKey: string,
    patch: {
      readonly text: string;
      readonly attachments: readonly ComposerAttachment[];
      readonly inlineNodes?: Readonly<Record<string, ComposerInlineNode>>;
    },
    optsArg?: SetDraftPartOptions,
  ): void => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const key = makeCompositeKey(hostId, draftKey);
    const prev = memory.get(key);
    const nextNodes = cloneInlineNodes(patch.inlineNodes);
    applyUpdate(
      hostId,
      draftKey,
      {
        text: patch.text,
        attachments: [...patch.attachments],
        ...(nextNodes ? { inlineNodes: nextNodes } : {}),
        comments: prev ? [...prev.comments] : [],
        updatedAt: now(),
      },
      "composer",
      optsArg,
    );
  };

  const setCommentsPart = (
    rawHostId: string,
    rawDraftKey: string,
    comments: readonly InlineDiffComment[],
    optsArg?: { readonly immediate?: boolean },
  ): void => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const key = makeCompositeKey(hostId, draftKey);
    const prev = memory.get(key);
    const prevNodes = cloneInlineNodes(prev?.inlineNodes);
    applyUpdate(
      hostId,
      draftKey,
      {
        text: prev?.text ?? "",
        attachments: prev ? [...prev.attachments] : [],
        ...(prevNodes ? { inlineNodes: prevNodes } : {}),
        comments: [...comments],
        updatedAt: now(),
      },
      "comments",
      optsArg,
    );
  };

  const setDraft = (
    rawHostId: string,
    rawDraftKey: string,
    draft: {
      readonly text: string;
      readonly attachments: readonly ComposerAttachment[];
      readonly comments: readonly InlineDiffComment[];
      readonly inlineNodes?: Readonly<Record<string, ComposerInlineNode>>;
    },
    optsArg?: SetDraftPartOptions,
  ): void => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const nextNodes = cloneInlineNodes(draft.inlineNodes);
    applyUpdate(
      hostId,
      draftKey,
      {
        text: draft.text,
        attachments: [...draft.attachments],
        ...(nextNodes ? { inlineNodes: nextNodes } : {}),
        comments: [...draft.comments],
        updatedAt: now(),
      },
      "all",
      optsArg,
    );
  };

  const flush = async (
    rawHostId?: string,
    rawDraftKey?: string,
  ): Promise<void> => {
    if (rawHostId !== undefined && rawDraftKey !== undefined) {
      const hostId = resolveComposerDraftHostId(rawHostId);
      const draftKey = resolveComposerDraftKey(rawDraftKey);
      const key = makeCompositeKey(hostId, draftKey);
      clearTimer(key);
      const pending = dirtyKeys.get(key);
      if (!pending) return;
      dirtyKeys.delete(key);
      await persistKeyNow(pending.hostId, pending.draftKey, pending.op);
      return;
    }

    const entries = [...dirtyKeys.entries()];
    if (entries.length === 0) return;
    const tasks: Promise<void>[] = [];
    for (const [key, pending] of entries) {
      clearTimer(key);
      dirtyKeys.delete(key);
      tasks.push(persistKeyNow(pending.hostId, pending.draftKey, pending.op));
    }
    await Promise.all(tasks);
  };

  const del = async (
    rawHostId: string,
    rawDraftKey: string,
  ): Promise<void> => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const key = makeCompositeKey(hostId, draftKey);

    clearTimer(key);
    dirtyKeys.delete(key);
    bumpVersion(key);
    const tracker = loadMutations.get(key);
    if (tracker) tracker.invalidated = true;

    memory.delete(key);
    loadedKeys.add(key);
    notify(key, null);

    const ipc = getIpc();
    if (ipc) {
      try {
        await ipc.delete({ hostId, draftKey });
      } catch {
        // Ignore best-effort IPC failures.
      }
    } else {
      deleteFromLocalStorage(hostId, draftKey);
    }
  };

  const clearHost = async (rawHostId: string): Promise<void> => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    hostClearEpoch.set(hostId, (hostClearEpoch.get(hostId) ?? 0) + 1);
    const prefix = `${hostId}\0`;

    for (const key of [...memory.keys()]) {
      if (key.startsWith(prefix)) {
        clearTimer(key);
        dirtyKeys.delete(key);
        memory.delete(key);
        loadedKeys.delete(key);
        bumpVersion(key);
        const tracker = loadMutations.get(key);
        if (tracker) tracker.invalidated = true;
        notify(key, null);
      }
    }
    for (const key of [...dirtyKeys.keys()]) {
      if (key.startsWith(prefix)) {
        clearTimer(key);
        dirtyKeys.delete(key);
      }
    }
    for (const key of [...loadedKeys]) {
      if (key.startsWith(prefix)) {
        loadedKeys.delete(key);
      }
    }

    const ipc = getIpc();
    if (ipc) {
      try {
        await ipc.clearHost({ hostId });
      } catch {
        // Ignore best-effort IPC failures.
      }
    } else {
      clearHostFromLocalStorage(hostId);
    }
  };

  const subscribe = (
    rawHostId: string,
    rawDraftKey: string,
    listener: (entry: ComposerDraftState | null) => void,
  ): (() => void) => {
    const hostId = resolveComposerDraftHostId(rawHostId);
    const draftKey = resolveComposerDraftKey(rawDraftKey);
    const key = makeCompositeKey(hostId, draftKey);
    let set = listeners.get(key);
    if (!set) {
      set = new Set();
      listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const cur = listeners.get(key);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) listeners.delete(key);
    };
  };

  const reset = (): void => {
    for (const key of [...debounceTimers.keys()]) {
      clearTimer(key);
    }
    memory.clear();
    loadedKeys.clear();
    dirtyKeys.clear();
    inFlightLoads.clear();
    loadMutations.clear();
    keyVersion.clear();
    hostClearEpoch.clear();
    listeners.clear();
  };

  const onBeforeUnload = (): void => {
    void flush();
  };
  const onVisibilityChange = (): void => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      void flush();
    }
  };

  const shouldAttach =
    opts?.attachLifecycleListeners !== false && typeof window !== "undefined";
  if (shouldAttach) {
    window.addEventListener("beforeunload", onBeforeUnload);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
  }

  const dispose = (): void => {
    if (shouldAttach && typeof window !== "undefined") {
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    }
    for (const key of [...debounceTimers.keys()]) {
      clearTimer(key);
    }
  };

  return {
    getSync,
    hasLoaded,
    hasDirty,
    load,
    setComposerPart,
    setCommentsPart,
    setDraft,
    flush,
    delete: del,
    clearHost,
    subscribe,
    reset,
    dispose,
  };
}

export const composerDrafts: ComposerDraftManager = createComposerDraftManager();
