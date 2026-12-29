import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { METIS_VERSION } from "./version.generated.js";

/** Node lifecycle classes from ADR 0010 — decided by the caller, never guessed. */
export const NODE_KINDS = ["persistent", "private", "ephemeral"] as const;
export type MetisNodeKind = (typeof NODE_KINDS)[number];

export const SERVER_PRESENCE_FILENAME = "server.json";
export const SERVER_PRESENCE_TMP_FILENAME = "server.json.tmp";

/** On-disk presence payload at `<METIS_HOME>/host/server.json` (ADR 0010 §2). */
export interface ServerPresenceFile {
  readonly nodeId: string;
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly kind: MetisNodeKind;
  readonly ownerDeviceId: string | null;
  readonly hubUrl: string | null;
  readonly version: string;
  readonly startedAt: string;
  readonly draining?: boolean;
}

/** Duck-typed cordis root context surface the launcher needs (no dsh imports). */
export interface ServerPresenceContext {
  readonly effect?: (setup: () => (() => void) | void) => unknown;
  readonly get?: (name: string) => unknown;
  readonly webServer?: { readonly getOrigin?: () => string };
}

export interface ServerPresenceConfigSources {
  readonly nodeKind?: MetisNodeKind;
  readonly ownerDeviceId?: string;
  readonly hubUrl?: string;
}

export interface ResolvedServerPresenceConfig {
  readonly kind: MetisNodeKind;
  readonly ownerDeviceId: string | null;
  readonly hubUrl: string | null;
}

/** Coerce a raw flag/env value to a lifecycle kind; unknown values fall back to the default. */
export function resolveNodeKind(raw: string | undefined): MetisNodeKind {
  return raw === "private" || raw === "ephemeral" ? raw : "persistent";
}

/**
 * Resolve presence metadata from explicit caller options with env fallbacks.
 * `ownerDeviceId` is only meaningful for private/ephemeral nodes.
 */
export function resolveServerPresenceConfig(
  sources: ServerPresenceConfigSources,
  env: NodeJS.ProcessEnv,
): ResolvedServerPresenceConfig {
  const kind = sources.nodeKind ?? resolveNodeKind(env.METIS_NODE_KIND);
  return {
    kind,
    ownerDeviceId:
      kind === "persistent"
        ? null
        : (sources.ownerDeviceId ?? env.METIS_OWNER_DEVICE_ID ?? null),
    hubUrl: sources.hubUrl ?? env.METIS_HUB_URL ?? null,
  };
}

export function createSighupShutdownHandler(
  shutdown: () => unknown,
  io: {
    readonly error: (line: string) => void;
    readonly exit: (code: number) => void;
  },
): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    if (!pending) {
      pending = Promise.resolve()
        .then(shutdown)
        .then(
          () => io.exit(0),
          (error: unknown) => {
            io.error(
              `[metis-server] SIGHUP shutdown failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            io.exit(1);
          },
        );
    }
    return pending;
  };
}

export function serverPresencePath(metisHome: string): string {
  return join(metisHome, "host", SERVER_PRESENCE_FILENAME);
}

/** Read and validate `<METIS_HOME>/host/server.json`; returns `null` when missing or corrupt. */
export function readServerPresence(metisHome: string): ServerPresenceFile | null {
  const path = serverPresencePath(metisHome);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return null;
    const pid = typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0 ? raw.pid : null;
    const port =
      typeof raw.port === "number" && Number.isSafeInteger(raw.port) && raw.port > 0 && raw.port <= 65535
        ? raw.port
        : null;
    const host =
      typeof raw.host === "string" && raw.host.trim().length > 0
        ? raw.host.trim()
        : "127.0.0.1";
    const nodeId = typeof raw.nodeId === "string" ? raw.nodeId : "";
    if (!pid || !port || !nodeId) return null;
    return {
      nodeId,
      pid,
      host,
      port,
      kind: resolveNodeKind(typeof raw.kind === "string" ? raw.kind : undefined),
      ownerDeviceId: typeof raw.ownerDeviceId === "string" ? raw.ownerDeviceId : null,
      hubUrl: typeof raw.hubUrl === "string" ? raw.hubUrl : null,
      version: typeof raw.version === "string" ? raw.version : "",
      startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
      ...(typeof raw.draining === "boolean" ? { draining: raw.draining } : {}),
    };
  } catch {
    return null;
  }
}

/** Atomically write the presence file (temp file + rename, overwriting any stale file).
 * Returns false without touching the file when another live process owns it. */
export function writeServerPresence(
  metisHome: string,
  payload: ServerPresenceFile,
  options?: { readonly isProcessAlive?: (pid: number) => boolean },
): boolean {
  const existing = readServerPresence(metisHome);
  const isAlive = options?.isProcessAlive ?? isProcessAlivePid;
  if (existing && existing.pid !== payload.pid && isAlive(existing.pid)) {
    return false;
  }
  const hostDir = join(metisHome, "host");
  mkdirSync(hostDir, { recursive: true });
  const tmp = join(hostDir, SERVER_PRESENCE_TMP_FILENAME);
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, join(hostDir, SERVER_PRESENCE_FILENAME));
  return true;
}

/** Best-effort process liveness check shared by presence ownership guards. */
export function isProcessAlivePid(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove the presence file only when it belongs to `expectedPid`; missing files are a no-op. */
export function removeServerPresence(
  metisHome: string,
  expectedPid: number = process.pid,
): boolean {
  const path = serverPresencePath(metisHome);
  if (!existsSync(path)) return false;
  const existing = readServerPresence(metisHome);
  if (!existing || existing.pid !== expectedPid) return false;
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

/**
 * Atomically update the `draining` flag on `<METIS_HOME>/host/server.json`
 * ONLY when the file belongs to `expectedPid`.
 */
export function updateServerPresenceDraining(
  metisHome: string,
  expectedPid: number = process.pid,
  draining: boolean = true,
): boolean {
  const existing = readServerPresence(metisHome);
  if (!existing || existing.pid !== expectedPid) return false;
  return writeServerPresence(metisHome, {
    ...existing,
    draining,
  });
}

/**
 * Remove the presence file on graceful shutdown. The cordis effect disposer
 * runs when the booted fiber is disposed — covering `booted.shutdown`,
 * SIGINT/SIGTERM, and direct `ctx.fiber.dispose()` (smoke/desktop) alike.
 */
export function registerServerPresenceCleanup(
  ctx: ServerPresenceContext,
  metisHome: string,
  expectedPid: number = process.pid,
): void {
  ctx.effect?.(() => () => removeServerPresence(metisHome, expectedPid));
}

function readServerOrigin(ctx: ServerPresenceContext): string | undefined {
  const webServer: { readonly getOrigin?: () => string } | undefined =
    (typeof ctx.get === "function"
      ? (ctx.get("webServer") as
          { readonly getOrigin?: () => string } | undefined)
      : undefined) ?? ctx.webServer;
  if (typeof webServer?.getOrigin !== "function") return undefined;
  try {
    // Throws while the listener has not bound a port yet.
    return webServer.getOrigin() || undefined;
  } catch {
    return undefined;
  }
}

/** Poll until the HTTP server has bound a port, or give up after `timeoutMs`. */
export async function waitForServerOrigin(
  ctx: ServerPresenceContext,
  options: { readonly timeoutMs?: number; readonly pollMs?: number } = {},
): Promise<string | undefined> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollMs = options.pollMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const origin = readServerOrigin(ctx);
    if (origin) return origin;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, pollMs));
  }
}

export interface ServerPresenceEnsureOptions {
  readonly nodeId: string;
  readonly host?: string;
  readonly kind?: MetisNodeKind;
  readonly ownerDeviceId?: string | null;
  readonly hubUrl?: string | null;
  readonly pid?: number;
  readonly version?: string;
  readonly startedAt?: string;
  readonly originTimeoutMs?: number;
  readonly originPollMs?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
}

/**
 * Wait for the HTTP server to listen, write the presence file with the actual
 * bound host and port, and hook its removal to graceful shutdown. Returns `false`
 * (and writes nothing) when no listener origin ever became available or when
 * another live server already owns the presence file.
 */
export async function ensureServerPresence(
  metisHome: string,
  ctx: ServerPresenceContext,
  options: ServerPresenceEnsureOptions,
): Promise<boolean> {
  const origin = await waitForServerOrigin(ctx, {
    timeoutMs: options.originTimeoutMs,
    pollMs: options.originPollMs,
  });
  if (origin === undefined) return false;

  const parsedOrigin = new URL(origin);
  const resolvedHost =
    options.host?.trim() ||
    parsedOrigin.hostname.replace(/^\[|\]$/g, "") ||
    "127.0.0.1";
  const resolvedPort =
    parsedOrigin.port !== ""
      ? Number(parsedOrigin.port)
      : parsedOrigin.protocol === "https:"
        ? 443
        : 80;
  const kind = options.kind ?? "persistent";
  const pid = options.pid ?? process.pid;
  const written = writeServerPresence(
    metisHome,
    {
      nodeId: options.nodeId,
      pid,
      host: resolvedHost,
      port: resolvedPort,
      kind,
      ownerDeviceId:
        kind === "persistent" ? null : (options.ownerDeviceId ?? null),
      hubUrl: options.hubUrl ?? null,
      version: options.version ?? METIS_VERSION,
      startedAt: options.startedAt ?? new Date().toISOString(),
    },
    options.isProcessAlive ? { isProcessAlive: options.isProcessAlive } : undefined,
  );
  if (!written) return false;
  registerServerPresenceCleanup(ctx, metisHome, pid);
  return true;
}
