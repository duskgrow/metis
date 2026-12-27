import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { NodeHealthSnapshot } from "@metis/protocol";

export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 1_500;
export const DEFAULT_LOCAL_HEALTH_IDENTITY_TIMEOUT_MS = 1_000;

export interface LocalHealthIdentity {
  readonly nodeId?: string;
  readonly name?: string;
  readonly version?: string;
}

/**
 * Fetch `<originUrl>/metis/health` with a short bounded timeout to retrieve the
 * authoritative local `nodeId` and `name` (works for both reused persistent
 * servers and Desktop-managed `embedded-private` instances).
 */
export async function fetchLocalHealthIdentity(
  originUrl: string,
  options?: {
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<LocalHealthIdentity | undefined> {
  const base = originUrl.trim().replace(/\/+$/, "");
  if (!base) return undefined;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOCAL_HEALTH_IDENTITY_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${base}/metis/health`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return undefined;

    const payload = (await res.json()) as Partial<NodeHealthSnapshot>;
    if (!isRecord(payload) || payload.ok !== true) return undefined;

    const nodeId =
      typeof payload.nodeId === "string" && payload.nodeId.trim().length > 0
        ? payload.nodeId.trim()
        : undefined;
    const name =
      typeof payload.name === "string" && payload.name.trim().length > 0
        ? payload.name.trim()
        : undefined;
    const version =
      typeof payload.metisVersion === "string" &&
      payload.metisVersion.trim().length > 0
        ? payload.metisVersion.trim()
        : undefined;

    return {
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(version !== undefined ? { version } : {}),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export type LocalServerPresenceKind = "persistent" | "private" | "ephemeral";

export interface LocalServerPresenceRecord {
  readonly nodeId: string;
  readonly pid: number;
  readonly port: number;
  readonly kind: LocalServerPresenceKind;
  readonly ownerDeviceId: string | null;
  readonly hubUrl: string | null;
  readonly version?: string;
  readonly startedAt?: string;
  readonly bindHost?: string;
}

export interface ProbedLocalServer {
  readonly nodeId: string;
  readonly name?: string;
  readonly pid: number;
  readonly port: number;
  readonly kind: LocalServerPresenceKind;
  readonly originUrl: string;
  readonly hubUrl: string | null;
  readonly version?: string;
}

export interface ProbeLocalPersistentServerOptions {
  readonly metisHome: string;
  readonly timeoutMs?: number;
  readonly currentPid?: number;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly fetchImpl?: typeof fetch;
  readonly readFile?: (path: string, encoding: "utf8") => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidKind(value: unknown): value is LocalServerPresenceKind {
  return value === "persistent" || value === "private" || value === "ephemeral";
}

function isValidPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65_535
  );
}

function isValidPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** Check whether a local OS process is currently alive via signal 0. */
export function isPidAlive(pid: number): boolean {
  if (!isValidPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

/**
 * Resolve a loopback host suitable for connecting to a same-machine Metis server.
 * Wildcard bind addresses (`0.0.0.0`, `::`) or missing values fall back to `127.0.0.1`.
 */
export function resolveLocalProbeHost(bindHost?: unknown): string {
  if (typeof bindHost !== "string") return "127.0.0.1";
  const trimmed = bindHost.trim().toLowerCase();
  if (trimmed === "127.0.0.1" || trimmed === "localhost") return trimmed;
  if (trimmed === "::1" || trimmed === "[::1]") return "[::1]";
  return "127.0.0.1";
}

export function localServerPresencePath(metisHome: string): string {
  return join(metisHome, "host", "server.json");
}

/**
 * Read and validate `<metisHome>/host/server.json`.
 * Returns `undefined` when the file is missing, unreadable, or malformed.
 */
export function readLocalServerPresence(
  metisHome: string,
  readFile: (path: string, encoding: "utf8") => string = (path, encoding) =>
    readFileSync(path, encoding),
): LocalServerPresenceRecord | undefined {
  let rawText: string;
  try {
    rawText = readFile(localServerPresencePath(metisHome), "utf8");
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  if (
    !isValidKind(parsed.kind) ||
    !isValidPort(parsed.port) ||
    !isValidPid(parsed.pid)
  ) {
    return undefined;
  }

  const nodeId = typeof parsed.nodeId === "string" ? parsed.nodeId.trim() : "";
  if (!nodeId) return undefined;

  const ownerDeviceId =
    typeof parsed.ownerDeviceId === "string" && parsed.ownerDeviceId.trim()
      ? parsed.ownerDeviceId.trim()
      : null;
  const hubUrl =
    typeof parsed.hubUrl === "string" && parsed.hubUrl.trim()
      ? parsed.hubUrl.trim()
      : null;
  const version =
    typeof parsed.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : undefined;
  const startedAt =
    typeof parsed.startedAt === "string" && parsed.startedAt.trim()
      ? parsed.startedAt.trim()
      : undefined;
  const bindHost =
    typeof parsed.bindHost === "string" && parsed.bindHost.trim()
      ? parsed.bindHost.trim()
      : undefined;

  return {
    nodeId,
    pid: parsed.pid,
    port: parsed.port,
    kind: parsed.kind,
    ownerDeviceId,
    hubUrl,
    ...(version !== undefined ? { version } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(bindHost !== undefined ? { bindHost } : {}),
  };
}

/**
 * Probe `<metisHome>/host/server.json` for an already-running, healthy local
 * Metis server on the same `METIS_HOME`.
 */
export async function probeLocalPersistentServer(
  options: ProbeLocalPersistentServerOptions,
): Promise<ProbedLocalServer | undefined> {
  const presence = readLocalServerPresence(options.metisHome, options.readFile);
  if (!presence) return undefined;

  const currentPid = options.currentPid ?? process.pid;
  if (presence.pid === currentPid) return undefined;

  const checkPid = options.isPidAlive ?? isPidAlive;
  if (!checkPid(presence.pid)) return undefined;

  const host = resolveLocalProbeHost(presence.bindHost);
  const originUrl = `http://${host}:${String(presence.port)}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${originUrl}/metis/health`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return undefined;

    const payload = (await res.json()) as Partial<NodeHealthSnapshot>;
    if (!isRecord(payload) || payload.ok !== true) return undefined;

    const healthNodeId =
      typeof payload.nodeId === "string" && payload.nodeId.trim().length > 0
        ? payload.nodeId.trim()
        : undefined;
    const healthName =
      typeof payload.name === "string" && payload.name.trim().length > 0
        ? payload.name.trim()
        : undefined;
    const healthVersion =
      typeof payload.metisVersion === "string" &&
      payload.metisVersion.trim().length > 0
        ? payload.metisVersion.trim()
        : undefined;

    return {
      nodeId: healthNodeId ?? presence.nodeId,
      ...(healthName !== undefined ? { name: healthName } : {}),
      pid: presence.pid,
      port: presence.port,
      kind: presence.kind,
      originUrl,
      hubUrl: presence.hubUrl,
      ...(healthVersion ?? presence.version
        ? { version: healthVersion ?? presence.version }
        : {}),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
