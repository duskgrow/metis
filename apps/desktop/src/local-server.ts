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

export interface LocalServerState {
  readonly phase: LocalServerPhase;
  readonly authenticatedUrl?: string;
  readonly originUrl?: string;
  readonly error?: string;
  readonly pid?: number;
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
}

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

  async start(): Promise<LocalServerState> {
    if (this.state.phase === "ready" && this.child) return this.state;
    if (this.pendingStart) return this.pendingStart;
    if (this.child) this.stop();

    const host = this.options.host ?? "127.0.0.1";
    const port = this.options.port ?? 0;
    const timeoutMs = this.options.startupTimeoutMs ?? 30_000;
    const runtime = resolveLocalServerExecutable({
      explicitExecutable: this.options.runtimeExecutable,
      env: process.env,
    });
    const metisHome = this.options.metisHome ?? resolveMetisHome();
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

    this.generation += 1;
    const generation = this.generation;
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
        ? { METIS_AUTHORIZED_DEVICES_FILE: this.options.authorizedDevicesFile }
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

    const child = spawn(runtime.executable, cliArgs, {
      cwd: defaultWorkspaceDir,
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;

    let settled = false;
    let resolveStart!: (state: LocalServerState) => void;
    const promise = new Promise<LocalServerState>((resolve) => {
      resolveStart = resolve;
    });
    this.pendingStart = promise;

    const finish = (next: LocalServerState): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (this.pendingStart === promise) this.pendingStart = undefined;
      if (this.pendingFinish === finish) this.pendingFinish = undefined;
      if (generation !== this.generation) {
        resolveStart(this.state);
        return;
      }
      if (this.child === child && next.phase !== "ready") this.child = undefined;
      this.setState(next);
      resolveStart(next);
    };
    this.pendingFinish = finish;

    const timer = setTimeout(() => {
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
      });
    }, timeoutMs);

    const inspectLine = (line: string): void => {
      if (!line) return;
      this.pushLog(line);
      if (generation !== this.generation) return;
      const ready = parseLocalServerReadinessLine(line);
      if (ready) {
        finish({
          phase: "ready",
          ...(ready.authenticatedUrl !== undefined
            ? { authenticatedUrl: ready.authenticatedUrl }
            : {}),
          ...(ready.originUrl !== undefined
            ? { originUrl: ready.originUrl }
            : {}),
          pid: child.pid,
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
      if (this.child === child) this.child = undefined;
      finish({ phase: "error", error: error.message });
    });
    child.once("exit", (code, signal) => {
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
        });
      } else if (this.state.phase === "ready") {
        this.setState({
          phase: "error",
          error: `Local server exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        });
      }
    });
    this.setState({ phase: "starting" });
    return promise;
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
