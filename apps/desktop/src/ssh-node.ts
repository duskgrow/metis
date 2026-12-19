import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { unlink } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthorizedDevicesFile } from "@metis/protocol";
import type { ServerPresenceFile } from "@metis/server/dist/presence.js";
import { METIS_VERSION } from "@metis/server/dist/version.generated.js";

export const DEFAULT_RELEASE_BASE_URL =
  "https://github.com/duskgrow/metis/releases/download";
export const DEFAULT_REMOTE_METIS_HOME = "$HOME/.metis";
const REMOTE_FILE_MISSING = 44;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;

export interface SshConnectionOptions {
  readonly host: string;
  readonly user?: string;
  readonly port?: number;
  readonly identityFile?: string;
}

export interface SshDeviceIdentity {
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly publicKeyPem: string;
}

export interface SshExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly signal?: NodeJS.Signals | null;
}

export interface SshForwardRequest {
  readonly localPort: number;
  readonly remotePort: number;
  readonly remoteCommand?: string;
}

export interface SshSessionExit {
  readonly code: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly error?: string;
}

export interface SshForwardSession {
  readonly exited: Promise<SshSessionExit>;
  close(): void;
}

/** All remote decisions depend only on this injectable surface, never on sshd. */
export interface SshRunner {
  execute(
    command: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<SshExecResult>;
  openForward(request: SshForwardRequest): SshForwardSession;
}

export type SshProbeDecision =
  | {
      readonly action: "reuse";
      readonly kind: "persistent";
      readonly nodeId: string;
      readonly remotePort: number;
    }
  | {
      readonly action: "recover";
      readonly kind: "ephemeral";
      readonly nodeId: string;
      readonly remotePort: number;
    }
  | {
      readonly action: "bootstrap";
      readonly reason: "persistent-unauthorized" | "no-live-node";
    };

export interface SshNodeConnection {
  readonly action: "reuse" | "recover" | "bootstrap";
  readonly nodeId: string;
  readonly endpoint: string;
  readonly localPort: number;
  readonly remotePort: number;
  readonly exited: Promise<SshSessionExit>;
  close(): void;
}

export interface ProbeSshNodeOptions {
  readonly runner: SshRunner;
  readonly device: SshDeviceIdentity;
}

export interface ConnectSshNodeOptions extends ProbeSshNodeOptions {
  readonly releaseBaseUrl?: string;
  readonly releaseVersion?: string;
  readonly fetchImpl?: typeof fetch;
  readonly allocateLocalPort?: () => Promise<number>;
  readonly sleep?: (delayMs: number) => Promise<void>;
  readonly startupTimeoutMs?: number;
  readonly now?: () => number;
}

interface RemoteTarget {
  readonly platform: "linux" | "darwin";
  readonly arch: "x64" | "arm64";
}

export interface ReleaseLocation {
  readonly tag: string;
  readonly archiveName: string;
  readonly archiveUrl: string;
  readonly checksumsUrl: string;
}

function shellQuote(value: string): string {
  if (value.includes("\0")) throw new Error("SSH arguments cannot contain NUL");
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function validatePort(
  value: number | undefined,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${label} must be an integer between 1 and 65535`);
  }
  return value;
}

function validateDevice(device: SshDeviceIdentity): void {
  if (!/^[A-Za-z0-9._-]+$/u.test(device.deviceId)) {
    throw new Error(
      "deviceId may contain only letters, digits, dot, underscore, and dash",
    );
  }
  if (!device.publicKeyPem.includes("BEGIN PUBLIC KEY")) {
    throw new Error("A PEM-encoded desktop public key is required");
  }
  if (device.publicKeyPem.includes("\0")) {
    throw new Error("The desktop public key cannot contain NUL");
  }
}

export function validateSshConnection(
  connection: SshConnectionOptions,
): SshConnectionOptions {
  const host = connection.host.trim();
  const user = connection.user?.trim();
  const identityFile = connection.identityFile?.trim();
  if (!host || host.startsWith("-") || /[\s\0]/u.test(host)) {
    throw new Error(
      "SSH host must be a non-empty host name, address, or ssh config alias",
    );
  }
  if (user && (!/^[A-Za-z0-9._-]+$/u.test(user) || user.startsWith("-"))) {
    throw new Error("SSH user contains unsupported characters");
  }
  if (identityFile?.includes("\0")) {
    throw new Error("SSH identity file cannot contain NUL");
  }
  return {
    host,
    ...(user ? { user } : {}),
    ...(connection.port !== undefined
      ? { port: validatePort(connection.port, "SSH port") }
      : {}),
    ...(identityFile ? { identityFile } : {}),
  };
}

export function sshDestination(connection: SshConnectionOptions): string {
  const clean = validateSshConnection(connection);
  return clean.user ? `${clean.user}@${clean.host}` : clean.host;
}

// Leave >= 23 bytes headroom under macOS's 104-byte sockaddr_un.sun_path limit
// so OpenSSH muxserver_listen() can append its 17-byte temporary rename suffix.
const MAX_CONTROL_PATH_BYTES = 80;
const SIGKILL_ESCALATION_MS = 1_000;

/**
 * Deterministic short POSIX Unix domain socket path for SSH ControlMaster
 * multiplexing. Returns `undefined` on Windows where OpenSSH ControlMaster
 * sockets are unsupported. Guarantees path length stays strictly below the
 * ~104-byte macOS/Linux `sockaddr_un.sun_path` limit (including OpenSSH's
 * 17-byte temporary suffix) and isolates sockets per OS UID.
 */
export function sshControlPath(
  connection: SshConnectionOptions,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly tmpDir?: string;
    readonly uid?: number;
  } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return undefined;
  const clean = validateSshConnection(connection);
  const uid =
    options.uid ??
    (typeof process.getuid === "function" ? process.getuid() : 0);
  const key = JSON.stringify({
    uid,
    host: clean.host,
    user: clean.user ?? "",
    port: clean.port ?? 22,
    identityFile: clean.identityFile ?? "",
  });
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 16);
  const filename = `metis-ssh-${digest}.sock`;
  const baseDir = (options.tmpDir ?? tmpdir()).replace(/\/+$/u, "") || "/tmp";
  const candidate = join(baseDir, filename);
  if (Buffer.byteLength(candidate, "utf8") <= MAX_CONTROL_PATH_BYTES) {
    return candidate;
  }
  return `/tmp/${filename}`;
}

function scheduleSigkillEscalation(child: ChildProcess): ReturnType<typeof setTimeout> {
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }
  }, SIGKILL_ESCALATION_MS);
  killTimer.unref?.();
  return killTimer;
}

/**
 * Best-effort teardown of a cached POSIX SSH ControlMaster socket (used after
 * timeout/transport errors, OS sleep/wake, or host removal/shutdown so probes
 * never keep attaching to a half-open ControlPersist master).
 */
export function closeSshControlMaster(
  connection: SshConnectionOptions,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly tmpDir?: string;
  } = {},
): void {
  const controlPath = sshControlPath(connection, options);
  if (!controlPath) return;
  try {
    const dest = sshDestination(connection);
    const child = spawn(
      "ssh",
      [
        "-O",
        "exit",
        "-o",
        "BatchMode=yes",
        "-o",
        `ControlPath=${controlPath}`,
        dest,
      ],
      { stdio: "ignore", windowsHide: true },
    );
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      unlink(controlPath, () => undefined);
    }, 1_500);
    killTimer.unref?.();
    child.once("error", () => {
      clearTimeout(killTimer);
      unlink(controlPath, () => undefined);
    });
    child.once("close", (code) => {
      clearTimeout(killTimer);
      if (code !== 0) {
        unlink(controlPath, () => undefined);
      }
    });
  } catch {
    unlink(controlPath, () => undefined);
  }
}

export function buildBaseSshArgs(connection: SshConnectionOptions): string[] {
  const clean = validateSshConnection(connection);
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "TCPKeepAlive=yes",
  ];
  if (clean.port !== undefined) args.push("-p", String(clean.port));
  if (clean.identityFile) args.push("-i", clean.identityFile);
  return args;
}

export function buildSshExecuteArgs(
  connection: SshConnectionOptions,
  command: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly tmpDir?: string;
  } = {},
): string[] {
  const args = [...buildBaseSshArgs(connection)];
  const controlPath = sshControlPath(connection, options);
  if (controlPath) {
    args.push(
      "-o",
      "ControlMaster=auto",
      "-o",
      "ControlPersist=60",
      "-o",
      `ControlPath=${controlPath}`,
    );
  }
  args.push("-T", sshDestination(connection), command);
  return args;
}

export function buildSshForwardArgs(
  connection: SshConnectionOptions,
  request: SshForwardRequest,
  options: { readonly platform?: NodeJS.Platform } = {},
): string[] {
  const localPort = validatePort(request.localPort, "Local forwarding port")!;
  const remotePort = validatePort(request.remotePort, "Remote node port")!;
  const platform = options.platform ?? process.platform;
  const args = [
    ...buildBaseSshArgs(connection),
    "-o",
    "ExitOnForwardFailure=yes",
  ];
  if (platform !== "win32") {
    // Keep long-lived forwarding tunnels isolated from the probe ControlMaster
    // so closing/reconnecting a forward cannot disrupt or hang multiplexed probes.
    args.push("-o", "ControlMaster=no", "-o", "ControlPath=none");
  }
  args.push("-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`);
  if (request.remoteCommand) {
    // A pty gives the foreground remote server a reliable SIGHUP when sshd
    // loses the session, including an abrupt local network disconnect.
    args.push("-tt");
  } else {
    args.push("-T", "-N");
  }
  args.push(sshDestination(connection));
  if (request.remoteCommand) args.push(request.remoteCommand);
  return args;
}

function sshSpawnError(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return new Error(
      "OpenSSH client not found. Install or enable the system ssh binary (OpenSSH Client on Windows) and try again.",
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

function sessionExitMessage(exit: SshSessionExit): string {
  return (
    exit.error ??
    `SSH session exited (code=${String(exit.code)}, signal=${String(exit.signal ?? null)})`
  );
}

/** Thin production adapter around the user's system OpenSSH client. */
export class SystemSshRunner implements SshRunner {
  private readonly connection: SshConnectionOptions;

  constructor(connection: SshConnectionOptions) {
    this.connection = validateSshConnection(connection);
  }

  execute(
    command: string,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<SshExecResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const args = buildSshExecuteArgs(this.connection, command);
    let child: ChildProcess;
    try {
      child = spawn("ssh", args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      return Promise.reject(sshSpawnError(error));
    }

    return new Promise<SshExecResult>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        callback();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // Process already exited.
        }
        killTimer = scheduleSigkillEscalation(child);
        closeSshControlMaster(this.connection);
      }, timeoutMs);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", (error) => {
        finish(() => reject(sshSpawnError(error)));
      });
      child.once("close", (code, signal) => {
        if (code === 255) {
          closeSshControlMaster(this.connection);
        }
        finish(() => {
          if (timedOut) {
            reject(new Error(`SSH command timed out after ${timeoutMs}ms`));
            return;
          }
          resolve({ stdout, stderr, code, signal });
        });
      });
    });
  }

  openForward(request: SshForwardRequest): SshForwardSession {
    const args = buildSshForwardArgs(this.connection, request);

    let child: ChildProcess;
    try {
      child = spawn("ssh", args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw sshSpawnError(error);
    }

    let stderr = "";
    let closed = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveExit!: (exit: SshSessionExit) => void;
    const exited = new Promise<SshSessionExit>((resolve) => {
      resolveExit = resolve;
    });
    const finish = (exit: SshSessionExit): void => {
      if (settled) return;
      settled = true;
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolveExit(exit);
    };
    child.stderr?.setEncoding("utf8");
    child.stdout?.resume();
    child.stderr?.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4_000);
    });
    child.once("error", (error) => {
      finish({ code: null, signal: null, error: sshSpawnError(error).message });
    });
    child.once("close", (code, signal) => {
      const detail = stderr.trim();
      finish({
        code,
        signal,
        ...(detail ? { error: `SSH session ended: ${detail}` } : {}),
      });
    });

    return {
      exited,
      close(): void {
        if (closed) return;
        closed = true;
        try {
          child.kill();
        } catch {
          // The SSH process already exited.
        }
        if (child.exitCode === null && child.signalCode === null) {
          killTimer = scheduleSigkillEscalation(child);
        }
      },
    };
  }
}

function transportError(result: SshExecResult): Error | undefined {
  if (result.code === 255 || result.code === null) {
    const detail = result.stderr.trim();
    return new Error(
      `SSH command failed${detail ? `: ${detail}` : ` (code=${String(result.code)}, signal=${String(result.signal ?? null)})`}`,
    );
  }
  return undefined;
}

function remotePath(suffix: string): string {
  return `"${DEFAULT_REMOTE_METIS_HOME}/${suffix}"`;
}

function persistentPresencePath(): string {
  return remotePath("host/server.json");
}

function ephemeralHome(deviceId: string): string {
  return `${DEFAULT_REMOTE_METIS_HOME}/nodes/ssh-${deviceId}`;
}

function ephemeralPresencePath(deviceId: string): string {
  return `"${ephemeralHome(deviceId)}/host/server.json"`;
}

async function readRemoteJson(
  runner: SshRunner,
  path: string,
): Promise<unknown> {
  const result = await runner.execute(
    `if [ -f ${path} ]; then cat ${path}; else exit ${REMOTE_FILE_MISSING}; fi`,
  );
  const transport = transportError(result);
  if (transport) throw transport;
  if (result.code === REMOTE_FILE_MISSING) return undefined;
  if (result.code !== 0) {
    throw new Error(
      `Unable to read remote file ${path}: ${result.stderr.trim()}`,
    );
  }
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch {
    return undefined;
  }
}

function parsePresence(raw: unknown): ServerPresenceFile | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return undefined;
  const value = raw as Partial<ServerPresenceFile>;
  if (
    typeof value.nodeId !== "string" ||
    !value.nodeId ||
    !Number.isInteger(value.pid) ||
    (value.pid ?? 0) <= 0 ||
    !Number.isInteger(value.port) ||
    (value.port ?? 0) < 1 ||
    (value.port ?? 0) > 65_535 ||
    !["persistent", "private", "ephemeral"].includes(value.kind ?? "") ||
    !(
      value.ownerDeviceId === null || typeof value.ownerDeviceId === "string"
    ) ||
    !(value.hubUrl === null || typeof value.hubUrl === "string") ||
    typeof value.version !== "string" ||
    typeof value.startedAt !== "string"
  ) {
    return undefined;
  }
  return value as ServerPresenceFile;
}

async function readPresence(
  runner: SshRunner,
  path: string,
): Promise<ServerPresenceFile | undefined> {
  return parsePresence(await readRemoteJson(runner, path));
}

async function isRemotePidAlive(
  runner: SshRunner,
  pid: number,
): Promise<boolean> {
  const result = await runner.execute(`kill -0 ${pid} 2>/dev/null`);
  const transport = transportError(result);
  if (transport) throw transport;
  return result.code === 0;
}

async function isRemoteHealthy(
  runner: SshRunner,
  port: number,
): Promise<boolean> {
  const url = `http://127.0.0.1:${port}/metis/health`;
  const command = [
    "if command -v curl >/dev/null 2>&1; then",
    `curl -fsS --max-time 3 ${shellQuote(url)};`,
    "elif command -v wget >/dev/null 2>&1; then",
    `wget -qO- -T 3 ${shellQuote(url)};`,
    "else exit 69; fi",
  ].join(" ");
  const result = await runner.execute(command, { timeoutMs: 5_000 });
  const transport = transportError(result);
  if (transport) throw transport;
  return result.code === 0;
}

async function isDesktopAuthorized(
  runner: SshRunner,
  device: SshDeviceIdentity,
): Promise<boolean> {
  const raw = await readRemoteJson(
    runner,
    remotePath("authorized_devices.json"),
  );
  if (typeof raw !== "object" || raw === null) return false;
  const file = raw as Partial<AuthorizedDevicesFile>;
  if (file.version !== 1 || !Array.isArray(file.devices)) return false;
  const publicKey = device.publicKeyPem.trim();
  return file.devices.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      entry.deviceId === device.deviceId &&
      entry.revokedAt === undefined &&
      typeof entry.publicKeyPem === "string" &&
      entry.publicKeyPem.trim() === publicKey,
  );
}

/** ADR 0010 §3, evaluated strictly in persistent -> own ephemeral -> bootstrap order. */
export async function probeSshNode(
  options: ProbeSshNodeOptions,
): Promise<SshProbeDecision> {
  validateDevice(options.device);
  const { runner, device } = options;
  const persistent = await readPresence(runner, persistentPresencePath());
  let persistentUnauthorized = false;
  if (
    persistent?.kind === "persistent" &&
    (await isRemotePidAlive(runner, persistent.pid)) &&
    (await isRemoteHealthy(runner, persistent.port))
  ) {
    if (await isDesktopAuthorized(runner, device)) {
      return {
        action: "reuse",
        kind: "persistent",
        nodeId: persistent.nodeId,
        remotePort: persistent.port,
      };
    }
    persistentUnauthorized = true;
  }

  const own = await readPresence(
    runner,
    ephemeralPresencePath(device.deviceId),
  );
  if (
    own?.kind === "ephemeral" &&
    own.ownerDeviceId === device.deviceId &&
    (await isRemotePidAlive(runner, own.pid))
  ) {
    return {
      action: "recover",
      kind: "ephemeral",
      nodeId: own.nodeId,
      remotePort: own.port,
    };
  }

  return {
    action: "bootstrap",
    reason: persistentUnauthorized ? "persistent-unauthorized" : "no-live-node",
  };
}

export function releaseTagForVersion(version: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(version)) {
    throw new Error("Release version contains unsupported characters");
  }
  return `v${version.replace(/^v/u, "")}`;
}

export function resolveReleaseLocation(options: {
  readonly version: string;
  readonly baseUrl?: string;
  readonly platform: "linux" | "darwin";
  readonly arch: "x64" | "arm64";
}): ReleaseLocation {
  const tag = releaseTagForVersion(options.version);
  const archiveName = `metis-host-${options.platform}-${options.arch}.tar.gz`;
  const base = (options.baseUrl ?? DEFAULT_RELEASE_BASE_URL).replace(
    /\/+$/u,
    "",
  );
  const releaseBase = `${base}/${tag}`;
  return {
    tag,
    archiveName,
    archiveUrl: `${releaseBase}/${archiveName}`,
    checksumsUrl: `${releaseBase}/SHA256SUMS`,
  };
}

export function checksumForAsset(
  checksums: string,
  archiveName: string,
): string | undefined {
  for (const line of checksums.split(/\r?\n/u)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/u.exec(line.trim());
    if (!match?.[1] || !match[2]) continue;
    const name = match[2].trim();
    if (name === archiveName || name.endsWith(`/${archiveName}`)) {
      return match[1].toLowerCase();
    }
  }
  return undefined;
}

async function detectRemoteTarget(runner: SshRunner): Promise<RemoteTarget> {
  const result = await runner.execute("uname -s && uname -m");
  const transport = transportError(result);
  if (transport) throw transport;
  const lines = result.stdout.trim().split(/\r?\n/u);
  if (result.code !== 0 || lines.length < 2) {
    throw new Error(
      `Unable to detect remote platform: ${result.stderr.trim()}`,
    );
  }
  const rawPlatform = lines[0]?.trim();
  const rawArch = lines[1]?.trim();
  const platform =
    rawPlatform === "Linux"
      ? "linux"
      : rawPlatform === "Darwin"
        ? "darwin"
        : undefined;
  const arch = ["x86_64", "amd64"].includes(rawArch ?? "")
    ? "x64"
    : ["arm64", "aarch64"].includes(rawArch ?? "")
      ? "arm64"
      : undefined;
  if (platform === "linux" && arch === "x64") return { platform, arch };
  if (platform === "darwin" && arch === "arm64") return { platform, arch };
  throw new Error(
    `Unsupported SSH remote target ${rawPlatform ?? "unknown"}/${rawArch ?? "unknown"}; SSH bootstrap has published host artifacts only for Linux x64 and macOS arm64. Use a supported remote target`,
  );
}

function remoteDownloadCommand(
  url: string,
  output?: string,
  timeoutSec = 30,
): string {
  const curlOutput = output ? ` -o ${output}` : "";
  const wgetOutput = output ? ` -O ${output}` : " -qO-";
  return [
    "if command -v curl >/dev/null 2>&1; then",
    `curl -fsSL --max-time ${timeoutSec}${curlOutput} ${shellQuote(url)};`,
    "elif command -v wget >/dev/null 2>&1; then",
    `wget${output ? " -q" : ""}${wgetOutput} -T ${timeoutSec} ${shellQuote(url)};`,
    "else echo 'curl or wget is required on the remote host' >&2; exit 69; fi",
  ].join(" ");
}

async function ensureRemoteRuntime(
  runner: SshRunner,
  version: string,
  baseUrl: string | undefined,
): Promise<{ readonly target: RemoteTarget; readonly executable: string }> {
  releaseTagForVersion(version);
  const target = await detectRemoteTarget(runner);
  const runtimeDir = `${DEFAULT_REMOTE_METIS_HOME}/runtime/${version}`;
  const executable = `${runtimeDir}/bin/metis`;
  const cached = await runner.execute(`test -x "${executable}"`);
  const transport = transportError(cached);
  if (transport) throw transport;
  if (cached.code === 0) return { target, executable };

  const release = resolveReleaseLocation({
    version,
    baseUrl,
    platform: target.platform,
    arch: target.arch,
  });
  const sumsResult = await runner.execute(
    remoteDownloadCommand(release.checksumsUrl),
    {
      timeoutMs: 40_000,
    },
  );
  const sumsTransport = transportError(sumsResult);
  if (sumsTransport) throw sumsTransport;
  if (sumsResult.code !== 0) {
    throw new Error(
      `Unable to download SHA256SUMS: ${sumsResult.stderr.trim()}`,
    );
  }
  const expected = checksumForAsset(sumsResult.stdout, release.archiveName);
  if (!expected) {
    throw new Error(`SHA256SUMS does not contain ${release.archiveName}`);
  }

  const staging = `${DEFAULT_REMOTE_METIS_HOME}/runtime/.ssh-bootstrap-${version}-$$`;
  const archive = `"${staging}/archive.tar.gz"`;
  const unpacked = `"${staging}/unpacked"`;
  const packageDir = `"${staging}/unpacked/metis-host-${target.platform}-${target.arch}"`;
  const install = [
    "set -eu",
    `staging="${staging}"`,
    `archive=${archive}`,
    `trap 'rm -rf "$staging"' EXIT HUP INT TERM`,
    'mkdir -p "$staging"',
    remoteDownloadCommand(release.archiveUrl, '"$archive"', 300),
    'if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$archive")"',
    'elif command -v shasum >/dev/null 2>&1; then actual="$(shasum -a 256 "$archive")"',
    "else echo 'sha256sum or shasum is required on the remote host' >&2; exit 69; fi",
    'actual="${actual%% *}"',
    `[ "$actual" = ${shellQuote(expected)} ] || { echo "Metis archive checksum mismatch: expected ${expected}, got $actual" >&2; exit 1; }`,
    `mkdir ${unpacked}`,
    `tar -xzf "$archive" -C ${unpacked}`,
    `test -x ${packageDir}/bin/metis`,
    `if [ -x "${executable}" ]; then exit 0; fi`,
    `[ ! -e "${runtimeDir}" ] || { echo 'Incomplete remote runtime cache exists: ${runtimeDir}' >&2; exit 1; }`,
    'mkdir -p "$HOME/.metis/runtime"',
    `mv ${packageDir} "${runtimeDir}"`,
  ].join("; ");
  const installed = await runner.execute(install, { timeoutMs: 320_000 });
  const installTransport = transportError(installed);
  if (installTransport) throw installTransport;
  if (installed.code !== 0) {
    throw new Error(
      `Remote runtime bootstrap failed: ${installed.stderr.trim()}`,
    );
  }
  return { target, executable };
}

async function authorizeEphemeralNode(
  runner: SshRunner,
  device: SshDeviceIdentity,
  now: number,
): Promise<void> {
  const home = ephemeralHome(device.deviceId);
  const devices: AuthorizedDevicesFile = {
    version: 1,
    devices: [
      {
        deviceId: device.deviceId,
        label: device.deviceLabel,
        publicKeyPem: device.publicKeyPem,
        addedAt: now,
      },
    ],
  };
  const command = [
    "set -eu",
    "umask 077",
    `mkdir -p "${home}/host"`,
    `printf '%s\\n' ${shellQuote(JSON.stringify(devices, null, 2))} > "${home}/authorized_devices.json"`,
    `rm -f "${home}/host/server.json"`,
  ].join("; ");
  const result = await runner.execute(command);
  const transport = transportError(result);
  if (transport) throw transport;
  if (result.code !== 0) {
    throw new Error(
      `Unable to authorize the desktop on the remote node: ${result.stderr.trim()}`,
    );
  }
}

async function allocateRemotePort(
  runner: SshRunner,
  executable: string,
): Promise<number> {
  const runtimeNode = `"${executable.replace(/\/bin\/metis$/u, "/runtime/node")}"`;
  const script =
    'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});';
  const result = await runner.execute(
    `${runtimeNode} -e ${shellQuote(script)}`,
  );
  const transport = transportError(result);
  if (transport) throw transport;
  const port = Number(result.stdout.trim().split(/\r?\n/u).at(-1));
  if (
    result.code !== 0 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error(
      `Unable to allocate a remote loopback port: ${result.stderr.trim()}`,
    );
  }
  return port;
}

function serverCommand(
  executable: string,
  deviceId: string,
  remotePort: number,
): string {
  const home = ephemeralHome(deviceId);
  return [
    `export METIS_HOME="${home}"`,
    "export METIS_NODE_KIND=ephemeral",
    `export METIS_OWNER_DEVICE_ID=${shellQuote(deviceId)}`,
    `exec "${executable}" server --host 127.0.0.1 --port ${remotePort} --node-kind ephemeral --owner-device-id ${shellQuote(deviceId)}`,
  ].join("; ");
}

export async function allocateFreeLocalPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo | null;
      if (!address) {
        server.close();
        reject(new Error("Unable to allocate a local forwarding port"));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

async function raceSession<T>(
  operation: Promise<T>,
  session: SshForwardSession,
): Promise<T> {
  return Promise.race([
    operation,
    session.exited.then((exit) => {
      throw new Error(sessionExitMessage(exit));
    }),
  ]);
}

async function waitForValue<T>(
  session: SshForwardSession,
  operation: () => Promise<T | undefined>,
  timeoutMs: number,
  sleep: (delayMs: number) => Promise<void>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await raceSession(operation(), session);
    if (value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`SSH node did not become ready within ${timeoutMs}ms`);
    }
    await raceSession(sleep(200), session);
  }
}

/** Probe, optionally bootstrap, then expose the node over a local SSH forward. */
export async function connectSshNode(
  options: ConnectSshNodeOptions,
): Promise<SshNodeConnection> {
  validateDevice(options.device);
  const decision = await probeSshNode(options);
  const version = options.releaseVersion ?? METIS_VERSION;
  const sleep =
    options.sleep ??
    ((delayMs: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  let remotePort: number;
  let nodeId: string;
  let remoteCommand: string | undefined;

  if (decision.action === "bootstrap") {
    const runtime = await ensureRemoteRuntime(
      options.runner,
      version,
      options.releaseBaseUrl ?? process.env.METIS_RELEASE_BASE_URL,
    );
    await authorizeEphemeralNode(
      options.runner,
      options.device,
      (options.now ?? Date.now)(),
    );
    remotePort = await allocateRemotePort(options.runner, runtime.executable);
    nodeId = `ssh-${options.device.deviceId}`;
    remoteCommand = serverCommand(
      runtime.executable,
      options.device.deviceId,
      remotePort,
    );
  } else {
    remotePort = decision.remotePort;
    nodeId = decision.nodeId;
  }

  const localPort = await (
    options.allocateLocalPort ?? allocateFreeLocalPort
  )();
  validatePort(localPort, "Local forwarding port");
  const session = options.runner.openForward({
    localPort,
    remotePort,
    ...(remoteCommand ? { remoteCommand } : {}),
  });
  try {
    if (decision.action === "bootstrap") {
      await waitForValue(
        session,
        async () => {
          const own = await readPresence(
            options.runner,
            ephemeralPresencePath(options.device.deviceId),
          );
          if (
            own?.kind === "ephemeral" &&
            own.ownerDeviceId === options.device.deviceId &&
            own.port === remotePort &&
            (await isRemotePidAlive(options.runner, own.pid))
          ) {
            nodeId = own.nodeId;
            return own;
          }
          return undefined;
        },
        timeoutMs,
        sleep,
      );
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    const endpoint = `http://127.0.0.1:${localPort}`;
    await waitForValue(
      session,
      async () => {
        try {
          const response = await fetchImpl(`${endpoint}/metis/health`, {
            signal: AbortSignal.timeout(2_000),
          });
          return response.ok ? true : undefined;
        } catch {
          return undefined;
        }
      },
      timeoutMs,
      sleep,
    );
    return {
      action: decision.action,
      nodeId,
      endpoint,
      localPort,
      remotePort,
      exited: session.exited,
      close: () => session.close(),
    };
  } catch (error) {
    session.close();
    throw error;
  }
}

/** Stable bookmark id for replacing a prior forward to the same SSH destination. */
export function sshDirectNodeId(connection: SshConnectionOptions): string {
  const clean = validateSshConnection(connection);
  const digest = createHash("sha256")
    .update(
      JSON.stringify({ host: clean.host, user: clean.user, port: clean.port }),
    )
    .digest("hex")
    .slice(0, 16);
  return `ssh-${digest}`;
}

/**
 * Recover connection parameters for legacy SSH bookmarks that only persisted
 * id/name/url. Bookmark names use the `SSH [user@]host` format; a non-default
 * port can be recovered by matching the stable bookmark hash.
 */
export function recoverSshConnectionFromBookmark(bookmark: {
  readonly id: string;
  readonly name: string;
}): SshConnectionOptions | undefined {
  if (!bookmark.id.startsWith("ssh-") || !bookmark.name.startsWith("SSH ")) {
    return undefined;
  }
  const destination = bookmark.name.slice(4).trim();
  if (!destination) return undefined;
  const at = destination.lastIndexOf("@");
  const user = at > 0 ? destination.slice(0, at) : undefined;
  const host = at > 0 ? destination.slice(at + 1) : destination;
  try {
    const base = validateSshConnection({
      host,
      ...(user ? { user } : {}),
    });
    if (sshDirectNodeId(base) === bookmark.id) return base;
    for (let port = 1; port <= 65_535; port += 1) {
      const candidate = validateSshConnection({ ...base, port });
      if (sshDirectNodeId(candidate) === bookmark.id) return candidate;
    }
  } catch {
    // Invalid legacy destination text.
  }
  return undefined;
}
