import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  buildIsolatedRuntimeEnv,
  resolveMetisDefaultWorkspaceDir,
  resolveMetisHome,
} from "@metis/dsh-adapter";
import { DesktopConfigStore } from "./config-store.js";
import {
  DEFAULT_LOCAL_HEALTH_IDENTITY_TIMEOUT_MS,
  fetchLocalHealthIdentity,
  isPidAlive,
  probeLocalPersistentServer,
  readLocalServerPresence,
  type LocalHealthIdentity,
  type LocalServerPresenceKind,
  type ProbedLocalServer,
} from "./local-persistent-probe.js";

function isPlainNodeBinary(executablePath: string): boolean {
  const base = executablePath.split(/[\\/]/).pop() ?? "";
  return /^node(?:\.exe)?$/i.test(base);
}

export function resolveLocalServerExecutable(options: {
  readonly explicitExecutable?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly currentExecPath?: string;
  readonly isElectronHost?: boolean;
}): { readonly executable: string; readonly useElectronRunAsNode: boolean } {
  const env = options.env ?? process.env;
  const currentExecPath = options.currentExecPath ?? process.execPath;
  const isElectronHost =
    options.isElectronHost ?? typeof process.versions.electron === "string";
  const explicit =
    options.explicitExecutable?.trim() ||
    env.METIS_LOCAL_SERVER_EXECUTABLE?.trim();
  if (explicit) {
    return {
      executable: explicit,
      useElectronRunAsNode: !isPlainNodeBinary(explicit),
    };
  }
  return {
    executable: currentExecPath,
    useElectronRunAsNode: isElectronHost || !isPlainNodeBinary(currentExecPath),
  };
}

export type LocalServerPhase = "stopped" | "starting" | "ready" | "error";

export type LocalServerMode = "embedded-private" | "external-persistent";

export interface LocalServerState {
  readonly phase: LocalServerPhase;
  readonly authenticatedUrl?: string;
  readonly originUrl?: string;
  readonly error?: string;
  readonly pid?: number;
  readonly mode?: LocalServerMode;
  readonly reusedExternal?: boolean;
  readonly nodeId?: string;
  readonly hostName?: string;
  readonly nodeKind?: LocalServerPresenceKind;
}

export interface ManagedLocalNodeOptions {
  readonly serverBinPath: string;
  readonly metisHome?: string;
  readonly ownerDeviceId?: string;
  readonly runtimeExecutable?: string;
  readonly dshInstallDir?: string;
  readonly profileDir?: string;
  readonly authorizedDevicesFile?: string;
  readonly host?: string;
  readonly port?: number;
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly probeTimeoutMs?: number;
  /** Probe `<metisHome>/host/server.json` and reuse a healthy local server before spawning. Default: true. */
  readonly reuseExternalServer?: boolean;
  /** Optional probe override for deterministic tests. */
  readonly probeLocalServer?: (
    metisHome: string,
  ) => Promise<ProbedLocalServer | undefined>;
  /** Optional health identity probe override for deterministic tests. */
  readonly fetchLocalHealth?: (
    originUrl: string,
    timeoutMs: number,
  ) => Promise<LocalHealthIdentity | undefined>;
  /** Optional process liveness override for deterministic fallback-guard tests. */
  readonly isPidAlive?: (pid: number) => boolean;
}

const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const SIGKILL_GRACE_MS = 1_000;

const METIS_LISTENING_REGEX =
  /\[metis-server\]\s+listening:\s*(https?:\/\/\S+)/i;
const DSH_WEB_URL_REGEX = /dsh web:\s*(https?:\/\/\S+)/i;

export function parseLocalServerReadinessLine(
  line: string,
):
  | { readonly originUrl?: string; readonly authenticatedUrl?: string }
  | undefined {
  const metisMatch = METIS_LISTENING_REGEX.exec(line);
  if (metisMatch?.[1]) {
    const raw = metisMatch[1].trim();
    try {
      return { originUrl: new URL(raw).origin };
    } catch {
      return { originUrl: raw.replace(/\/+$/, "") || undefined };
    }
  }
  const dshMatch = DSH_WEB_URL_REGEX.exec(line);
  if (dshMatch?.[1]) {
    const authenticatedUrl = dshMatch[1].trim();
    try {
      return { authenticatedUrl, originUrl: new URL(authenticatedUrl).origin };
    } catch {
      return { authenticatedUrl };
    }
  }
  return undefined;
}

export class PrivateLocalServerManager extends EventEmitter {
  private child: ChildProcess | undefined;
  private exitingChild: ChildProcess | undefined;
  private childExitPromise: Promise<void> | undefined;
  private state: LocalServerState = { phase: "stopped" };
  private pendingStart: Promise<LocalServerState> | undefined;
  private pendingFinish: ((next: LocalServerState) => void) | undefined;
  private generation = 0;
  private readonly options: ManagedLocalNodeOptions;
  private readonly recentLogs: string[] = [];

  constructor(options: ManagedLocalNodeOptions) {
    super();
    this.options = options;
  }

  getState(): LocalServerState {
    return this.state;
  }
  getRecentLogs(): readonly string[] {
    return this.recentLogs;
  }

  private setState(next: LocalServerState): void {
    this.state = next;
    this.emit("state", next);
  }

  private pushLog(line: string): void {
    this.recentLogs.push(line);
    if (this.recentLogs.length > 200) this.recentLogs.shift();
    this.emit("log", line);
  }

  private resolveMetisHomeDir(): string {
    return this.options.metisHome ?? resolveMetisHome();
  }

  private async probeExternalServer(
    metisHome: string,
  ): Promise<ProbedLocalServer | undefined> {
    if (this.options.reuseExternalServer === false) return undefined;
    const probe =
      this.options.probeLocalServer ??
      ((home: string) =>
        probeLocalPersistentServer({
          metisHome: home,
          timeoutMs: this.options.probeTimeoutMs,
        }));
    try {
      return await probe(metisHome);
    } catch {
      return undefined;
    }
  }

  private async waitForPromiseWithTimeout(
    promise: Promise<void>,
    timeoutMs: number,
  ): Promise<boolean> {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
        }),
      ]);
      return !timedOut;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async terminateChildAndWait(
    child: ChildProcess | undefined,
    exitPromise: Promise<void> | undefined,
    timeoutMs: number,
  ): Promise<void> {
    if (!child || !exitPromise) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill();
    } catch {
      /* already exited */
    }
    const exited = await this.waitForPromiseWithTimeout(exitPromise, timeoutMs);
    if (!exited && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
      await this.waitForPromiseWithTimeout(
        exitPromise,
        Math.min(SIGKILL_GRACE_MS, timeoutMs),
      );
    }
  }

  private buildExternalReadyState(probed: ProbedLocalServer): LocalServerState {
    return {
      phase: "ready",
      originUrl: probed.originUrl,
      pid: probed.pid,
      mode: "external-persistent",
      reusedExternal: true,
      nodeId: probed.nodeId,
      ...(probed.name ? { hostName: probed.name } : {}),
      nodeKind: probed.kind,
    };
  }

  async start(): Promise<LocalServerState> {
    if (
      this.state.phase === "ready" &&
      (this.child || this.state.reusedExternal)
    ) {
      return this.state;
    }
    if (this.pendingStart) return this.pendingStart;

    const prevChild = this.child ?? this.exitingChild;
    const prevExit = this.childExitPromise;
    this.child = undefined;

    this.generation += 1;
    const generation = this.generation;
    const host = this.options.host ?? "127.0.0.1";
    const port = this.options.port ?? 0;
    const timeoutMs = this.options.startupTimeoutMs ?? 30_000;
    const stopTimeoutMs = this.options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    const metisHome = this.resolveMetisHomeDir();

    let settled = false;
    let resolveStart!: (state: LocalServerState) => void;
    const promise = new Promise<LocalServerState>((resolve) => {
      resolveStart = resolve;
    });
    this.pendingStart = promise;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let spawnedChild: ChildProcess | undefined;

    const finish = (next: LocalServerState): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (this.pendingStart === promise) this.pendingStart = undefined;
      if (this.pendingFinish === finish) this.pendingFinish = undefined;
      if (generation !== this.generation) {
        resolveStart(this.state);
        return;
      }
      if (
        spawnedChild &&
        this.child === spawnedChild &&
        next.phase !== "ready"
      ) {
        this.child = undefined;
      }
      this.setState(next);
      resolveStart(next);
    };
    this.pendingFinish = finish;

    this.setState({ phase: "starting" });
    if (generation !== this.generation) {
      finish(this.state);
      return promise;
    }

    void (async () => {
      if (prevChild && prevExit) {
        await this.terminateChildAndWait(prevChild, prevExit, stopTimeoutMs);
        if (generation !== this.generation) {
          finish(this.state);
          return;
        }
      }

      const probed = await this.probeExternalServer(metisHome);
      if (generation !== this.generation) {
        finish(this.state);
        return;
      }
      if (probed) {
        this.pushLog(
          `[metis-desktop] reusing running local ${probed.kind} server (${probed.originUrl}, pid=${String(probed.pid)}, nodeId=${probed.nodeId})`,
        );
        finish(this.buildExternalReadyState(probed));
        this.emit("external-probe-complete", probed);
        return;
      }
      this.emit("external-probe-complete", undefined);

      // Never spawn a second server on a METIS_HOME whose recorded server is
      // still alive but just failed /metis/health (slow boot, transient stall,
      // concurrent restart): the embedded private server would clobber the
      // live server's presence, profile links, and shared SQLite state.
      const persistedPresence = readLocalServerPresence(metisHome);
      const checkPidAlive = this.options.isPidAlive ?? isPidAlive;
      if (
        persistedPresence &&
        persistedPresence.pid !== process.pid &&
        checkPidAlive(persistedPresence.pid)
      ) {
        const message = `Local Metis server (pid ${String(persistedPresence.pid)}) is alive but did not answer /metis/health; refusing to spawn a second server on the same METIS_HOME`;
        this.pushLog(`[metis-desktop] ${message}`);
        finish({
          phase: "error",
          error: message,
          pid: persistedPresence.pid,
          nodeId: persistedPresence.nodeId,
          nodeKind: persistedPresence.kind,
        });
        return;
      }

      const runtime = resolveLocalServerExecutable({
        explicitExecutable: this.options.runtimeExecutable,
        env: process.env,
      });
      const ownerDeviceId =
        this.options.ownerDeviceId ??
        new DesktopConfigStore(
          process.env.METIS_DESKTOP_CONFIG ||
            join(metisHome, "desktop-config.json"),
        ).loadOrInit().deviceId;
      const cliArgs = [
        this.options.serverBinPath,
        "start",
        "--host",
        host,
        "--port",
        String(port),
        "--node-kind",
        "private",
        "--owner-device-id",
        ownerDeviceId,
      ];
      if (this.options.profileDir)
        cliArgs.push("--profile-dir", this.options.profileDir);
      if (this.options.dshInstallDir)
        cliArgs.push("--dsh-dir", this.options.dshInstallDir);

      const defaultWorkspaceDir = resolveMetisDefaultWorkspaceDir(metisHome);
      mkdirSync(defaultWorkspaceDir, { recursive: true });
      const isolatedEnv = buildIsolatedRuntimeEnv({
        metisHome,
        baseEnv: process.env,
        dshInstallDir: this.options.dshInstallDir,
      });
      const spawnEnv: NodeJS.ProcessEnv = {
        ...isolatedEnv,
        METIS_LOCAL_PRIVATE: "1",
        ...(this.options.authorizedDevicesFile
          ? {
              METIS_AUTHORIZED_DEVICES_FILE: this.options.authorizedDevicesFile,
            }
          : {}),
      };
      // A managed private server is window-local; never inherit a host/service
      // Hub or node configuration from the launching shell.
      for (const key of [
        "METIS_HUB_URL",
        "METIS_HUB_TOKEN",
        "METIS_HUB_HOST",
        "METIS_HUB_PORT",
        "METIS_HUB_DISABLE_AUTH",
        "METIS_NODE_ID",
        "METIS_NODE_NAME",
        "METIS_NODE_KIND",
        "METIS_BIND_HOST",
        "METIS_BIND_PORT",
        "METIS_OWNER_DEVICE_ID",
        "METIS_PUBLIC_URL",
        "METIS_API_ONLY",
        "METIS_SERVER_HEADLESS",
        "METIS_LEGACY_WEB_UI",
        "METIS_DEVICE_ID",
        "METIS_VERSION",
      ]) {
        delete spawnEnv[key];
      }
      if (runtime.useElectronRunAsNode) spawnEnv.ELECTRON_RUN_AS_NODE = "1";
      else delete spawnEnv.ELECTRON_RUN_AS_NODE;

      if (generation !== this.generation) {
        finish(this.state);
        return;
      }

      const child = spawn(runtime.executable, cliArgs, {
        cwd: defaultWorkspaceDir,
        env: spawnEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      spawnedChild = child;
      this.child = child;

      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      const markExited = (): void => {
        if (this.exitingChild === child) {
          this.exitingChild = undefined;
          this.childExitPromise = undefined;
        }
        resolveExit();
      };
      this.exitingChild = child;
      this.childExitPromise = exitPromise;

      timer = setTimeout(() => {
        if (generation !== this.generation) return;
        if (this.child === child) this.child = undefined;
        try {
          child.kill();
        } catch {
          /* already exited */
        }
        finish({
          phase: "error",
          error: `Local private server timed out after ${timeoutMs}ms`,
          pid: child.pid,
          mode: "embedded-private",
          reusedExternal: false,
        });
      }, timeoutMs);

      let readinessDetected = false;
      const inspectLine = (line: string): void => {
        if (!line) return;
        this.pushLog(line);
        if (generation !== this.generation || readinessDetected || settled) return;
        const ready = parseLocalServerReadinessLine(line);
        if (ready) {
          readinessDetected = true;
          const baseReady: LocalServerState = {
            phase: "ready",
            ...(ready.authenticatedUrl !== undefined
              ? { authenticatedUrl: ready.authenticatedUrl }
              : {}),
            ...(ready.originUrl !== undefined
              ? { originUrl: ready.originUrl }
              : {}),
            pid: child.pid,
            mode: "embedded-private",
            reusedExternal: false,
          };
          if (!ready.originUrl) {
            finish(baseReady);
            return;
          }
          const healthTimeoutMs = Math.min(
            DEFAULT_LOCAL_HEALTH_IDENTITY_TIMEOUT_MS,
            this.options.probeTimeoutMs ?? DEFAULT_LOCAL_HEALTH_IDENTITY_TIMEOUT_MS,
          );
          const fetchHealth =
            this.options.fetchLocalHealth ??
            ((url: string, ms: number) =>
              fetchLocalHealthIdentity(url, { timeoutMs: ms }));
          void Promise.resolve(fetchHealth(ready.originUrl, healthTimeoutMs))
            .catch(() => undefined)
            .then((health) => {
              if (generation !== this.generation || settled) return;
              finish({
                ...baseReady,
                ...(health?.nodeId ? { nodeId: health.nodeId } : {}),
                ...(health?.name ? { hostName: health.name } : {}),
              });
            });
        }
      };

      const wire = (stream: NodeJS.ReadableStream | null): void => {
        let buf = "";
        stream?.setEncoding("utf8");
        stream?.on("data", (chunk: string) => {
          buf += chunk;
          const lines = buf.split(/\r?\n/u);
          buf = lines.pop() ?? "";
          for (const line of lines) inspectLine(line);
        });
      };
      wire(child.stdout);
      wire(child.stderr);

      child.once("error", (error) => {
        markExited();
        if (this.child === child) this.child = undefined;
        finish({
          phase: "error",
          error: error.message,
          mode: "embedded-private",
          reusedExternal: false,
        });
      });
      child.once("exit", (code, signal) => {
        markExited();
        if (this.child === child) this.child = undefined;
        if (generation !== this.generation) {
          finish(this.state);
          return;
        }
        if (!settled) {
          const tail = this.recentLogs.slice(-5).join("\n");
          finish({
            phase: "error",
            error: `Local server exited early (code=${String(code)}, signal=${String(signal)})${tail ? `\n${tail}` : ""}`,
            mode: "embedded-private",
            reusedExternal: false,
          });
        } else if (this.state.phase === "ready") {
          this.setState({
            phase: "error",
            error: `Local server exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
            mode: "embedded-private",
            reusedExternal: false,
          });
        }
      });
    })().catch((error: unknown) => {
      finish({
        phase: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    });

    return promise;
  }

  /**
   * Re-probe `<metisHome>/host/server.json` when reusing an external local server
   * (updating to a new port if it restarted, or falling back to spawning an embedded
   * server if it stopped), or start the local server when not yet ready.
   */
  async reconnect(): Promise<LocalServerState> {
    if (this.pendingStart) return this.pendingStart;
    if (this.state.phase === "ready" && this.state.reusedExternal) {
      const generation = this.generation;
      const metisHome = this.resolveMetisHomeDir();
      const probed = await this.probeExternalServer(metisHome);
      if (generation !== this.generation) return this.state;
      if (probed) {
        const next = this.buildExternalReadyState(probed);
        if (
          next.originUrl !== this.state.originUrl ||
          next.pid !== this.state.pid ||
          next.nodeId !== this.state.nodeId ||
          next.hostName !== this.state.hostName ||
          next.nodeKind !== this.state.nodeKind
        ) {
          this.setState(next);
        }
        return this.state;
      }
      this.state = { phase: "stopped" };
      return this.start();
    }
    return this.start();
  }

  /**
   * Verify that a reused external local server is still alive and reachable.
   * Updates state in place if the external server restarted on a new port, or
   * transitions to `error` if it is no longer reachable.
   */
  async checkExternalLiveness(): Promise<LocalServerState> {
    if (
      this.pendingStart ||
      this.state.phase !== "ready" ||
      !this.state.reusedExternal
    ) {
      return this.state;
    }
    const generation = this.generation;
    const probed = await this.probeExternalServer(this.resolveMetisHomeDir());
    if (
      generation !== this.generation ||
      this.pendingStart ||
      this.state.phase !== "ready" ||
      !this.state.reusedExternal
    ) {
      return this.state;
    }
    if (probed) {
      const next = this.buildExternalReadyState(probed);
      if (
        next.originUrl !== this.state.originUrl ||
        next.pid !== this.state.pid ||
        next.nodeId !== this.state.nodeId ||
        next.nodeKind !== this.state.nodeKind
      ) {
        this.setState(next);
      }
      return this.state;
    }
    this.setState({
      phase: "error",
      error: "External local Metis server is no longer reachable",
      mode: "external-persistent",
      reusedExternal: true,
    });
    return this.state;
  }

  /** Stop any managed embedded child and wait for it to exit before restarting. */
  async restart(stopTimeoutMs?: number): Promise<LocalServerState> {
    await this.stopAndWait(stopTimeoutMs);
    return this.start();
  }

  /**
   * Stop any managed embedded child and wait up to `timeoutMs` for its `exit`
   * event (escalating to `SIGKILL` if still alive). External reused servers are
   * never terminated and their `server.json` is never modified.
   */
  async stopAndWait(
    timeoutMs = this.options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
  ): Promise<void> {
    const child = this.child ?? this.exitingChild;
    const exitPromise = this.childExitPromise;
    this.stop();
    await this.terminateChildAndWait(child, exitPromise, timeoutMs);
  }

  stop(): void {
    this.generation += 1;
    const child = this.child;
    const finish = this.pendingFinish;
    this.child = undefined;
    this.pendingStart = undefined;
    this.pendingFinish = undefined;
    this.setState({ phase: "stopped" });
    finish?.(this.state);
    if (!child) return;
    try {
      child.kill();
    } catch {
      /* already exited */
    }
  }
}
