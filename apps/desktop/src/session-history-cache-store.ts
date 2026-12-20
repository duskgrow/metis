import { createHash, randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { resolveMetisHome } from "./config-store.js";

export const SESSION_HISTORY_CACHE_SCHEMA_VERSION = 2 as const;
export const DEFAULT_MAX_SESSIONS_PER_HOST = 50;
export const DEFAULT_MAX_TOTAL_BYTES = 20 * 1024 * 1024; // 20 MiB

export interface SessionHistoryCacheWatermark {
  readonly lastSeq?: number;
  readonly asOfSeq?: number;
  readonly updatedAtMs?: number;
}

export interface SessionHistoryCacheEntry {
  readonly schemaVersion: number;
  readonly hostId: string;
  readonly sessionId: string;
  readonly protocol: "dsh" | "acp";
  readonly watermark: SessionHistoryCacheWatermark;
  readonly tailMsgId?: string;
  readonly messages: readonly unknown[];
  readonly cachedAtMs: number;
}

export interface SessionHistoryCacheStoreOptions {
  readonly metisHome?: string;
  readonly maxSessionsPerHost?: number;
  readonly maxTotalBytes?: number;
  readonly now?: () => number;
}

interface DiskCacheIndexItem {
  readonly fileName: string;
  readonly filePath: string;
  readonly hostId: string;
  readonly sessionId: string;
  readonly cachedAtMs: number;
  readonly bytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

export function sessionHistoryCacheKeyHash(
  hostId: string,
  sessionId: string,
): string {
  return createHash("sha256")
    .update(`${hostId}\0${sessionId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function sanitizeSessionHistoryCacheEntry(
  raw: unknown,
  expectedHostId?: string,
  expectedSessionId?: string,
): SessionHistoryCacheEntry | null {
  if (!isRecord(raw)) return null;
  if (raw.schemaVersion !== SESSION_HISTORY_CACHE_SCHEMA_VERSION) return null;

  const hostId = nonEmptyString(raw.hostId);
  const sessionId = nonEmptyString(raw.sessionId);
  if (!hostId || !sessionId) return null;
  if (expectedHostId !== undefined && hostId !== expectedHostId) return null;
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId) {
    return null;
  }

  const protocol = raw.protocol;
  if (protocol !== "dsh" && protocol !== "acp") return null;

  if (!isRecord(raw.watermark)) return null;
  const lastSeq = finiteNumber(raw.watermark.lastSeq);
  const asOfSeq = finiteNumber(raw.watermark.asOfSeq);
  const updatedAtMs = finiteNumber(raw.watermark.updatedAtMs);
  const watermark: SessionHistoryCacheWatermark = {
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(asOfSeq !== undefined ? { asOfSeq } : {}),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  };

  if (!Array.isArray(raw.messages)) return null;

  const cachedAtMs = finiteNumber(raw.cachedAtMs);
  if (cachedAtMs === undefined) return null;

  const tailMsgId = nonEmptyString(raw.tailMsgId);
  return {
    schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
    hostId,
    sessionId,
    protocol,
    watermark,
    ...(tailMsgId !== undefined ? { tailMsgId } : {}),
    messages: raw.messages,
    cachedAtMs,
  };
}

/**
 * Persistent, bounded, fail-closed disk cache for committed session message
 * histories stored strictly under `<METIS_HOME>/cache/sessions/`.
 */
export class SessionHistoryCacheStore {
  private readonly dir: string;
  private readonly maxSessionsPerHost: number;
  private readonly maxTotalBytes: number;
  private readonly now: () => number;
  private mutationQueue: Promise<void> = Promise.resolve();
  private diskIndex: Map<string, DiskCacheIndexItem> | null = null;

  constructor(opts?: SessionHistoryCacheStoreOptions) {
    const metisHome = opts?.metisHome ?? resolveMetisHome();
    this.dir = join(metisHome, "cache", "sessions");
    this.maxSessionsPerHost = Math.max(
      1,
      Math.floor(opts?.maxSessionsPerHost ?? DEFAULT_MAX_SESSIONS_PER_HOST),
    );
    this.maxTotalBytes = Math.max(
      1,
      Math.floor(opts?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES),
    );
    this.now = opts?.now ?? (() => Date.now());
  }

  get rootDir(): string {
    return this.dir;
  }

  filePathFor(hostId: string, sessionId: string): string {
    const hash = sessionHistoryCacheKeyHash(hostId, sessionId);
    return join(this.dir, `${hash}.json`);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async safeUnlink(filePath: string): Promise<boolean> {
    try {
      await fsp.unlink(filePath);
      return true;
    } catch {
      return false;
    }
  }

  private async unlinkIfStillInvalidLocked(
    filePath: string,
    hostId: string,
    sessionId: string,
  ): Promise<void> {
    try {
      const text = await fsp.readFile(filePath, "utf8");
      const parsed: unknown = JSON.parse(text);
      if (sanitizeSessionHistoryCacheEntry(parsed, hostId, sessionId)) {
        return;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        return;
      }
    }
    if (await this.safeUnlink(filePath)) {
      this.diskIndex?.delete(filePath);
    }
  }

  async readSession(
    hostId: string,
    sessionId: string,
  ): Promise<SessionHistoryCacheEntry | null> {
    if (!nonEmptyString(hostId) || !nonEmptyString(sessionId)) return null;
    const filePath = this.filePathFor(hostId, sessionId);
    let text: string;
    try {
      text = await fsp.readFile(filePath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (
        code !== "ENOENT" &&
        code !== "EBUSY" &&
        code !== "EPERM" &&
        code !== "EACCES"
      ) {
        await this.enqueue(() =>
          this.unlinkIfStillInvalidLocked(filePath, hostId, sessionId),
        );
      }
      return null;
    }

    try {
      const parsed: unknown = JSON.parse(text);
      const valid = sanitizeSessionHistoryCacheEntry(parsed, hostId, sessionId);
      if (!valid) {
        await this.enqueue(() =>
          this.unlinkIfStillInvalidLocked(filePath, hostId, sessionId),
        );
        return null;
      }
      return valid;
    } catch {
      await this.enqueue(() =>
        this.unlinkIfStillInvalidLocked(filePath, hostId, sessionId),
      );
      return null;
    }
  }

  async writeSession(rawEntry: SessionHistoryCacheEntry): Promise<boolean> {
    const entry = sanitizeSessionHistoryCacheEntry(rawEntry);
    if (!entry) return false;

    const normalized: SessionHistoryCacheEntry = {
      ...entry,
      cachedAtMs: entry.cachedAtMs > 0 ? entry.cachedAtMs : this.now(),
    };

    return this.enqueue(async () => {
      let serialized: string;
      try {
        serialized = JSON.stringify(normalized);
      } catch {
        return false;
      }
      const byteLength = Buffer.byteLength(serialized, "utf8");
      const hash = sessionHistoryCacheKeyHash(
        normalized.hostId,
        normalized.sessionId,
      );
      const fileName = `${hash}.json`;
      const targetPath = join(this.dir, fileName);

      // Fail-closed: if a single entry exceeds the total byte budget, refuse to
      // persist it and delete any stale file for that key.
      if (byteLength > this.maxTotalBytes) {
        await this.safeUnlink(targetPath);
        this.diskIndex?.delete(targetPath);
        return false;
      }

      try {
        await fsp.mkdir(this.dir, { recursive: true });
      } catch {
        return false;
      }

      const tmpPath = join(
        this.dir,
        `${hash}.json.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
      );

      try {
        await fsp.writeFile(tmpPath, serialized, {
          encoding: "utf8",
          mode: 0o600,
        });
        await fsp.rename(tmpPath, targetPath);
      } catch {
        await this.safeUnlink(tmpPath);
        return false;
      }

      const index = await this.ensureDiskIndexLocked();
      index.set(targetPath, {
        fileName,
        filePath: targetPath,
        hostId: normalized.hostId,
        sessionId: normalized.sessionId,
        cachedAtMs: normalized.cachedAtMs,
        bytes: byteLength,
      });

      await this.enforceLimitsLocked(index);
      return true;
    });
  }

  async deleteSession(hostId: string, sessionId: string): Promise<boolean> {
    if (!nonEmptyString(hostId) || !nonEmptyString(sessionId)) return false;
    return this.enqueue(async () => {
      const targetPath = this.filePathFor(hostId, sessionId);
      const removed = await this.safeUnlink(targetPath);
      this.diskIndex?.delete(targetPath);
      return removed;
    });
  }

  async clearHost(hostId: string): Promise<number> {
    if (!nonEmptyString(hostId)) return 0;
    return this.enqueue(async () => {
      const index = await this.ensureDiskIndexLocked();
      let cleared = 0;
      for (const [filePath, item] of [...index.entries()]) {
        if (item.hostId === hostId) {
          if (await this.safeUnlink(filePath)) {
            cleared += 1;
          }
          index.delete(filePath);
        }
      }
      return cleared;
    });
  }

  private async ensureDiskIndexLocked(): Promise<Map<string, DiskCacheIndexItem>> {
    if (this.diskIndex !== null) return this.diskIndex;
    const scanned = await this.scanValidEntriesLocked();
    const map = new Map<string, DiskCacheIndexItem>();
    for (const item of scanned) {
      map.set(item.filePath, item);
    }
    this.diskIndex = map;
    return map;
  }

  private async scanValidEntriesLocked(): Promise<DiskCacheIndexItem[]> {
    let names: string[];
    try {
      names = await fsp.readdir(this.dir);
    } catch {
      return [];
    }

    const valid: DiskCacheIndexItem[] = [];
    for (const fileName of names) {
      if (fileName.includes(".json.tmp.")) {
        await this.safeUnlink(join(this.dir, fileName));
        continue;
      }
      if (!fileName.endsWith(".json")) continue;
      const filePath = join(this.dir, fileName);
      let statSize = 0;
      let text = "";
      try {
        const st = await fsp.lstat(filePath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        statSize = st.size;
        text = await fsp.readFile(filePath, "utf8");
      } catch {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        await this.safeUnlink(filePath);
        continue;
      }

      const entry = sanitizeSessionHistoryCacheEntry(parsed);
      if (!entry) {
        await this.safeUnlink(filePath);
        continue;
      }
      const expectedFileName = `${sessionHistoryCacheKeyHash(entry.hostId, entry.sessionId)}.json`;
      if (fileName !== expectedFileName) {
        await this.safeUnlink(filePath);
        continue;
      }

      valid.push({
        fileName,
        filePath,
        hostId: entry.hostId,
        sessionId: entry.sessionId,
        cachedAtMs: entry.cachedAtMs,
        bytes: statSize,
      });
    }
    return valid;
  }

  private async enforceLimitsLocked(
    index: Map<string, DiskCacheIndexItem>,
  ): Promise<void> {
    const items = [...index.values()];
    if (items.length === 0) return;

    const compareOldestFirst = (
      a: DiskCacheIndexItem,
      b: DiskCacheIndexItem,
    ): number => {
      if (a.cachedAtMs !== b.cachedAtMs) return a.cachedAtMs - b.cachedAtMs;
      return a.fileName.localeCompare(b.fileName);
    };

    const evicted = new Set<string>();

    // 1. Per-host count cap (evict oldest cachedAtMs first)
    const byHost = new Map<string, DiskCacheIndexItem[]>();
    for (const item of items) {
      let list = byHost.get(item.hostId);
      if (!list) {
        list = [];
        byHost.set(item.hostId, list);
      }
      list.push(item);
    }
    for (const hostList of byHost.values()) {
      if (hostList.length <= this.maxSessionsPerHost) continue;
      hostList.sort(compareOldestFirst);
      const excess = hostList.length - this.maxSessionsPerHost;
      for (let i = 0; i < excess; i += 1) {
        const victim = hostList[i]!;
        evicted.add(victim.filePath);
        await this.safeUnlink(victim.filePath);
        index.delete(victim.filePath);
      }
    }

    // 2. Total disk byte budget cap (evict oldest cachedAtMs globally)
    const remaining = items
      .filter((item) => !evicted.has(item.filePath))
      .sort(compareOldestFirst);
    let totalBytes = remaining.reduce((sum, item) => sum + item.bytes, 0);
    for (const victim of remaining) {
      if (totalBytes <= this.maxTotalBytes) break;
      await this.safeUnlink(victim.filePath);
      index.delete(victim.filePath);
      totalBytes -= victim.bytes;
    }
  }
}
