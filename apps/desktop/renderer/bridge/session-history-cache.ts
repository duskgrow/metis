import {
  safeInvoke,
  type ElectronSessionCacheApi,
  type ElectronSessionCacheEntry,
  type ElectronSessionCacheWatermark,
} from "./electron-ipc-types";
import { isOptimisticUserMessage } from "./optimistic-matching";
import { isOptimisticCommandReceipt } from "./slash-commands";
import type { MessageItem, SessionItem } from "./types";

export const SESSION_HISTORY_CACHE_SCHEMA_VERSION = 1 as const;
const DEFAULT_MAX_MEMORY_ENTRIES = 100;

export type SessionHistoryCacheWatermark = ElectronSessionCacheWatermark;

export interface SessionHistoryCacheEntry {
  readonly schemaVersion: number;
  readonly hostId: string;
  readonly sessionId: string;
  readonly protocol: "dsh" | "acp";
  readonly watermark: SessionHistoryCacheWatermark;
  readonly tailMsgId?: string;
  readonly messages: readonly MessageItem[];
  readonly cachedAtMs: number;
}

export interface SessionHistoryCacheAdapter {
  readonly isNoop?: boolean;
  getSync(hostId: string, sessionId: string): SessionHistoryCacheEntry | null;
  get(
    hostId: string,
    sessionId: string,
  ): Promise<SessionHistoryCacheEntry | null>;
  set(entry: SessionHistoryCacheEntry): Promise<void>;
  delete(hostId: string, sessionId: string): Promise<void>;
  clearHost(hostId: string): Promise<void>;
}

export interface ElectronSessionHistoryCacheOptions {
  readonly maxMemoryEntries?: number;
  readonly now?: () => number;
}

export interface BuildSessionHistoryCacheEntryInput {
  readonly hostId: string;
  readonly sessionId: string;
  readonly protocol: "dsh" | "acp";
  readonly messages: readonly MessageItem[];
  readonly lastSeq?: number;
  /** Authoritative server event seq of the latest committed prefix (ACP). */
  readonly committedLastSeq?: number;
  readonly asOfSeq?: number;
  readonly updatedAtMs?: number;
  readonly cachedAtMs?: number;
  readonly now?: () => number;
}

export interface AcpInvalidationCheckInput {
  readonly protocol: "acp";
  readonly cached: SessionHistoryCacheEntry;
  readonly truncated?: boolean;
  readonly resetRequired?: boolean;
  readonly serverLastSeq?: number;
}

export interface DshInvalidationCheckInput {
  readonly protocol: "dsh";
  readonly cached: SessionHistoryCacheEntry;
  readonly incomingMessages: readonly MessageItem[];
  readonly incomingAsOfSeq?: number;
}

export type SessionHistoryInvalidationInput =
  | AcpInvalidationCheckInput
  | DshInvalidationCheckInput;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function hasRunningToolCall(msg: MessageItem): boolean {
  if (msg.role !== "assistant") return false;
  if (msg.toolCalls?.some((t) => t.status === "running")) return true;
  if (msg.tools?.some((t) => t.status === "running")) return true;
  if (msg.blocks) {
    for (const block of msg.blocks) {
      if (block.kind === "tools" && block.tools.some((t) => t.status === "running")) {
        return true;
      }
    }
  }
  return false;
}

function isOptimisticMessage(msg: MessageItem): boolean {
  if (msg.id.startsWith("optimistic-")) return true;
  if ((msg as { readonly _optimistic?: unknown })._optimistic === true) {
    return true;
  }
  if (isOptimisticUserMessage(msg)) return true;
  if (isOptimisticCommandReceipt(msg)) return true;
  return false;
}

function isInFlightStreamingMessage(msg: MessageItem): boolean {
  if (msg.streaming === true) return true;
  if (hasRunningToolCall(msg)) return true;
  return false;
}

function maxPositiveSeq(messages: readonly MessageItem[]): number | undefined {
  let max = 0;
  for (const m of messages) {
    if (typeof m.seq === "number" && Number.isFinite(m.seq) && m.seq > max) {
      max = m.seq;
    }
  }
  return max > 0 ? max : undefined;
}

function cloneMessageForCache(msg: MessageItem): MessageItem {
  const cloned = structuredClone(msg);
  if (cloned.streaming !== undefined) {
    delete cloned.streaming;
  }
  if ("_optimistic" in cloned) {
    delete (cloned as { _optimistic?: unknown })._optimistic;
  }
  return cloned;
}

/**
 * Consistency Invariant 1: Immutable Committed Prefix Only.
 * Strips streaming/in-flight assistant messages (truncating at the first
 * in-flight message so only the committed prefix survives) and strips any
 * optimistic temporary user/command messages.
 */
export function extractCommittedMessagesForCache(
  messages: readonly MessageItem[],
): MessageItem[] {
  const committed: MessageItem[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (isInFlightStreamingMessage(msg)) {
      // Stop at the first streaming/in-flight turn so we strictly preserve
      // an immutable committed prefix.
      break;
    }
    if (isOptimisticMessage(msg)) {
      continue;
    }
    committed.push(cloneMessageForCache(msg));
  }
  return committed;
}

/**
 * Builds a schema-v1 `SessionHistoryCacheEntry` whose `watermark` and
 * `tailMsgId` are derived strictly from the immutable committed prefix.
 */
export function buildSessionHistoryCacheEntry(
  input: BuildSessionHistoryCacheEntryInput,
): SessionHistoryCacheEntry {
  const committed = extractCommittedMessagesForCache(input.messages);
  const wasStripped = committed.length < input.messages.length;
  const committedMaxSeq = maxPositiveSeq(committed);
  const tailMsg =
    committed.length > 0 ? committed[committed.length - 1] : undefined;
  const tailMsgId = tailMsg?.id;

  let watermark: SessionHistoryCacheWatermark;
  if (input.protocol === "acp") {
    const rawLastSeq = finiteNum(input.lastSeq);
    const committedLastSeq = finiteNum(input.committedLastSeq);
    const lastSeq = wasStripped
      ? (committedLastSeq ?? committedMaxSeq)
      : (rawLastSeq ?? committedMaxSeq);
    const updatedAtMs = wasStripped
      ? finiteNum(tailMsg?.createdAt)
      : finiteNum(input.updatedAtMs);
    watermark = {
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    };
  } else {
    const rawAsOfSeq = finiteNum(input.asOfSeq);
    const asOfSeq = wasStripped
      ? committedMaxSeq
      : rawAsOfSeq !== undefined && committedMaxSeq !== undefined
        ? Math.max(rawAsOfSeq, committedMaxSeq)
        : (rawAsOfSeq ?? committedMaxSeq);
    const updatedAtMs = wasStripped
      ? finiteNum(tailMsg?.createdAt)
      : finiteNum(input.updatedAtMs);
    watermark = {
      ...(asOfSeq !== undefined ? { asOfSeq } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    };
  }

  const cachedAtMs =
    finiteNum(input.cachedAtMs) ?? (input.now ? input.now() : Date.now());

  return {
    schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
    hostId: input.hostId,
    sessionId: input.sessionId,
    protocol: input.protocol,
    watermark,
    ...(tailMsgId ? { tailMsgId } : {}),
    messages: committed,
    cachedAtMs,
  };
}

/**
 * Consistency Invariant 2: Watermark Freshness Check.
 * - ACP: fresh iff `session.status === 'idle'` AND both `lastSeq` values exist
 *   and match exactly.
 * - DSH: fresh iff `session.status === 'idle'`, at least one watermark signal
 *   (`asOfSeq` or `updatedAtMs`) is comparable on both sides, and every
 *   comparable signal matches.
 */
export function isCacheWatermarkFresh(
  cached: SessionHistoryCacheEntry | null | undefined,
  session:
    | Pick<SessionItem, "status" | "lastSeq" | "asOfSeq" | "updatedAtMs">
    | null
    | undefined,
): boolean {
  if (!cached || !session) return false;
  if (session.status !== "idle") return false;

  if (cached.protocol === "acp") {
    const sessionLastSeq = finiteNum(session.lastSeq);
    const cachedLastSeq = finiteNum(cached.watermark.lastSeq);
    return (
      sessionLastSeq !== undefined &&
      cachedLastSeq !== undefined &&
      sessionLastSeq === cachedLastSeq
    );
  }

  const sessionAsOf = finiteNum(session.asOfSeq);
  const cachedAsOf = finiteNum(cached.watermark.asOfSeq);
  const hasBothAsOf = sessionAsOf !== undefined && cachedAsOf !== undefined;
  if (hasBothAsOf && sessionAsOf !== cachedAsOf) return false;

  const sessionUpdated = finiteNum(session.updatedAtMs);
  const cachedUpdated = finiteNum(cached.watermark.updatedAtMs);
  const hasBothUpdated =
    sessionUpdated !== undefined && cachedUpdated !== undefined;
  if (hasBothUpdated && sessionUpdated !== cachedUpdated) return false;

  return hasBothAsOf || hasBothUpdated;
}

/**
 * Consistency Invariant 3: Fail-Closed Invalidation Sentinel.
 * - ACP: returns `true` if `truncated === true` / `resetRequired === true` OR
 *   `serverLastSeq < cached.watermark.lastSeq`.
 * - DSH: returns `true` if incoming authoritative snapshot's tail seq
 *   regressed (`nextLastSeq < cachedLastSeq`), OR same tail `seq` has a
 *   conflicting `tailMsgId`, OR cache is non-empty while authoritative
 *   snapshot is empty.
 */
export function shouldInvalidateCachedHistory(
  input: SessionHistoryInvalidationInput,
): boolean {
  if (input.protocol === "acp") {
    if (input.truncated === true || input.resetRequired === true) return true;
    const serverLastSeq = finiteNum(input.serverLastSeq);
    const cachedLastSeq = finiteNum(input.cached.watermark.lastSeq);
    if (
      serverLastSeq !== undefined &&
      cachedLastSeq !== undefined &&
      serverLastSeq < cachedLastSeq
    ) {
      return true;
    }
    return false;
  }

  const cachedCommitted = input.cached.messages;
  const incomingCommitted = extractCommittedMessagesForCache(
    input.incomingMessages,
  );
  if (cachedCommitted.length > 0 && incomingCommitted.length === 0) {
    return true;
  }

  const cachedLastSeq =
    maxPositiveSeq(cachedCommitted) ?? finiteNum(input.cached.watermark.asOfSeq);
  const nextLastSeq =
    maxPositiveSeq(incomingCommitted) ?? finiteNum(input.incomingAsOfSeq);

  if (cachedLastSeq !== undefined && nextLastSeq !== undefined) {
    if (nextLastSeq < cachedLastSeq) return true;
    if (nextLastSeq === cachedLastSeq) {
      const cachedTailId =
        input.cached.tailMsgId ??
        cachedCommitted[cachedCommitted.length - 1]?.id;
      let incomingTail: MessageItem | undefined;
      for (let i = incomingCommitted.length - 1; i >= 0; i -= 1) {
        const candidate = incomingCommitted[i]!;
        if (candidate.seq === nextLastSeq) {
          incomingTail = candidate;
          break;
        }
      }
      if (!incomingTail) {
        incomingTail = incomingCommitted[incomingCommitted.length - 1];
      }
      if (
        cachedTailId &&
        incomingTail &&
        incomingTail.id !== cachedTailId &&
        !incomingTail.mergedIds?.includes(cachedTailId)
      ) {
        return true;
      }
    }
  }

  return false;
}

function isValidCachedMessage(raw: unknown): raw is MessageItem {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.id === "string" &&
    raw.id.length > 0 &&
    (raw.role === "user" || raw.role === "assistant") &&
    typeof raw.content === "string" &&
    typeof raw.seq === "number" &&
    Number.isFinite(raw.seq)
  );
}

function sanitizeReadEntry(
  raw: ElectronSessionCacheEntry | null | undefined,
  expectedHostId: string,
  expectedSessionId: string,
): SessionHistoryCacheEntry | null {
  if (!raw || !isRecord(raw)) return null;
  if (raw.schemaVersion !== SESSION_HISTORY_CACHE_SCHEMA_VERSION) return null;
  if (raw.hostId !== expectedHostId || raw.sessionId !== expectedSessionId) {
    return null;
  }
  if (raw.protocol !== "dsh" && raw.protocol !== "acp") return null;
  if (!isRecord(raw.watermark) || !Array.isArray(raw.messages)) return null;
  const cachedAtMs = finiteNum(raw.cachedAtMs);
  if (cachedAtMs === undefined) return null;

  const validMessages: MessageItem[] = [];
  for (const item of raw.messages) {
    if (!isValidCachedMessage(item)) return null;
    validMessages.push(item);
  }
  const committed = extractCommittedMessagesForCache(validMessages);
  const lastSeq = finiteNum(raw.watermark.lastSeq);
  const asOfSeq = finiteNum(raw.watermark.asOfSeq);
  const updatedAtMs = finiteNum(raw.watermark.updatedAtMs);
  const tailMsgId =
    committed.length < validMessages.length
      ? committed[committed.length - 1]?.id
      : (nonEmptyStr(raw.tailMsgId) ?? committed[committed.length - 1]?.id);

  return {
    schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
    hostId: raw.hostId,
    sessionId: raw.sessionId,
    protocol: raw.protocol,
    watermark: {
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      ...(asOfSeq !== undefined ? { asOfSeq } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    },
    ...(tailMsgId ? { tailMsgId } : {}),
    messages: committed,
    cachedAtMs,
  };
}

export function createNoopSessionHistoryCache(): SessionHistoryCacheAdapter {
  return {
    isNoop: true,
    getSync: () => null,
    get: async () => null,
    set: async () => undefined,
    delete: async () => undefined,
    clearHost: async () => undefined,
  };
}

export function createElectronSessionHistoryCache(
  cacheApi: ElectronSessionCacheApi,
  opts?: ElectronSessionHistoryCacheOptions,
): SessionHistoryCacheAdapter {
  const maxMemoryEntries = Math.max(
    1,
    Math.floor(opts?.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES),
  );
  const now = opts?.now ?? (() => Date.now());
  const memoryLru = new Map<string, SessionHistoryCacheEntry>();
  const inFlightReads = new Map<
    string,
    Promise<SessionHistoryCacheEntry | null>
  >();
  const keyVersion = new Map<string, number>();
  const hostClearEpoch = new Map<string, number>();

  const cacheKey = (hostId: string, sessionId: string): string =>
    `${hostId}\0${sessionId}`;

  const bumpKeyVersion = (key: string): number => {
    const next = (keyVersion.get(key) ?? 0) + 1;
    keyVersion.set(key, next);
    return next;
  };

  const putMemory = (key: string, entry: SessionHistoryCacheEntry): void => {
    memoryLru.delete(key);
    while (memoryLru.size >= maxMemoryEntries) {
      const oldest = memoryLru.keys().next().value;
      if (oldest === undefined) break;
      memoryLru.delete(oldest);
    }
    memoryLru.set(key, entry);
  };

  const getSync = (
    hostId: string,
    sessionId: string,
  ): SessionHistoryCacheEntry | null => {
    if (!hostId || !sessionId) return null;
    const key = cacheKey(hostId, sessionId);
    const hit = memoryLru.get(key);
    if (!hit) return null;
    // Refresh LRU recency
    memoryLru.delete(key);
    memoryLru.set(key, hit);
    return hit;
  };

  const get = async (
    hostId: string,
    sessionId: string,
  ): Promise<SessionHistoryCacheEntry | null> => {
    if (!hostId || !sessionId) return null;
    const syncHit = getSync(hostId, sessionId);
    if (syncHit) return syncHit;

    const key = cacheKey(hostId, sessionId);
    const existingFlight = inFlightReads.get(key);
    if (existingFlight) return existingFlight;

    const readKeyVer = keyVersion.get(key) ?? 0;
    const readHostEpoch = hostClearEpoch.get(hostId) ?? 0;

    const task = (async (): Promise<SessionHistoryCacheEntry | null> => {
      const res = await safeInvoke(() =>
        cacheApi.readSession({ hostId, sessionId }),
      );
      if (
        (keyVersion.get(key) ?? 0) !== readKeyVer ||
        (hostClearEpoch.get(hostId) ?? 0) !== readHostEpoch
      ) {
        return getSync(hostId, sessionId);
      }
      if (!res?.ok || !res.data) return null;
      const sanitized = sanitizeReadEntry(res.data, hostId, sessionId);
      if (!sanitized) {
        void safeInvoke(() => cacheApi.deleteSession({ hostId, sessionId }));
        return null;
      }
      putMemory(key, sanitized);
      return sanitized;
    })().finally(() => {
      if (inFlightReads.get(key) === task) {
        inFlightReads.delete(key);
      }
    });

    inFlightReads.set(key, task);
    return task;
  };

  const set = async (rawEntry: SessionHistoryCacheEntry): Promise<void> => {
    if (!rawEntry.hostId || !rawEntry.sessionId) return;
    const entry = buildSessionHistoryCacheEntry({
      hostId: rawEntry.hostId,
      sessionId: rawEntry.sessionId,
      protocol: rawEntry.protocol,
      messages: rawEntry.messages,
      lastSeq: rawEntry.watermark.lastSeq,
      asOfSeq: rawEntry.watermark.asOfSeq,
      updatedAtMs: rawEntry.watermark.updatedAtMs,
      cachedAtMs: finiteNum(rawEntry.cachedAtMs) ?? now(),
      now,
    });
    const key = cacheKey(entry.hostId, entry.sessionId);
    bumpKeyVersion(key);
    putMemory(key, entry);
    await safeInvoke(() =>
      cacheApi.writeSession({
        schemaVersion: entry.schemaVersion,
        hostId: entry.hostId,
        sessionId: entry.sessionId,
        protocol: entry.protocol,
        watermark: entry.watermark,
        ...(entry.tailMsgId ? { tailMsgId: entry.tailMsgId } : {}),
        messages: entry.messages,
        cachedAtMs: entry.cachedAtMs,
      }),
    );
  };

  const del = async (hostId: string, sessionId: string): Promise<void> => {
    if (!hostId || !sessionId) return;
    const key = cacheKey(hostId, sessionId);
    bumpKeyVersion(key);
    memoryLru.delete(key);
    await safeInvoke(() => cacheApi.deleteSession({ hostId, sessionId }));
  };

  const clearHost = async (hostId: string): Promise<void> => {
    if (!hostId) return;
    hostClearEpoch.set(hostId, (hostClearEpoch.get(hostId) ?? 0) + 1);
    const prefix = `${hostId}\0`;
    for (const key of Array.from(memoryLru.keys())) {
      if (key.startsWith(prefix)) {
        memoryLru.delete(key);
        bumpKeyVersion(key);
      }
    }
    await safeInvoke(() => cacheApi.clearHost({ hostId }));
  };

  return {
    isNoop: false,
    getSync,
    get,
    set,
    delete: del,
    clearHost,
  };
}
