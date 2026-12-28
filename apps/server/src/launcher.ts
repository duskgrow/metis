import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { mergePathEntries, resolveHostUserShellPath } from "@metis/agent-server";
import {
  AuthorizedDeviceStore,
  generateDeviceKeyPair,
} from "@metis/protocol";
import {
  DSH_TARGET_VERSION,
  applyIsolatedRuntimeEnv,
  initializeMetisDefaultWorkspace,
  loadDshProfileRuntime,
  resolveMetisHome,
  type InitializeMetisDefaultWorkspaceResult,
} from "@metis/dsh-adapter";
import {
  createSighupShutdownHandler,
  ensureServerPresence,
  resolveServerPresenceConfig,
  waitForServerOrigin,
  type MetisNodeKind,
  type ResolvedServerPresenceConfig,
  type ServerPresenceContext,
} from "./presence.js";
import {
  buildApiOnlyPatchContent,
  ensureApiOnlyPatchFile,
  ensureMetisServerProfile,
  resolveServerProfileBundles,
  unlinkMetisProfileLinks,
  type EnsureMetisServerProfileOptions,
} from "./profile.js";

export {
  buildApiOnlyPatchContent,
  ensureApiOnlyPatchFile,
  ensureMetisServerProfile,
  resolveServerProfileBundles,
  unlinkMetisProfileLinks,
  type EnsureMetisServerProfileOptions,
};

export const CLI_DEVICE_FILENAME = "cli-device.json";
export const CLI_DEVICE_TMP_FILENAME = "cli-device.json.tmp";
export const LOCAL_CLI_DEVICE_ID = "metis-local-cli";
export const LOCAL_CLI_DEVICE_LABEL = "Metis Local CLI";

export interface CliDeviceCredential {
  readonly deviceId: string;
  readonly label: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly createdAt: string;
}

export function cliDeviceCredentialPath(metisHome: string): string {
  return join(metisHome, "host", CLI_DEVICE_FILENAME);
}

export function readCliDeviceCredential(metisHome: string): CliDeviceCredential | null {
  const credPath = cliDeviceCredentialPath(metisHome);
  if (!existsSync(credPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(credPath, "utf8")) as Record<string, unknown>;
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.deviceId !== "string" ||
      !raw.deviceId.trim() ||
      typeof raw.publicKeyPem !== "string" ||
      !raw.publicKeyPem.includes("BEGIN PUBLIC KEY") ||
      typeof raw.privateKeyPem !== "string" ||
      !raw.privateKeyPem.includes("BEGIN PRIVATE KEY")
    ) {
      return null;
    }
    return {
      deviceId: raw.deviceId.trim(),
      label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : LOCAL_CLI_DEVICE_LABEL,
      publicKeyPem: raw.publicKeyPem,
      privateKeyPem: raw.privateKeyPem,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * Idempotently generate and register the local headless CLI Ed25519 credential
 * at `<METIS_HOME>/host/cli-device.json` (`0o600`) in `AuthorizedDeviceStore`
 * without any dependency on `desktop-config.json`.
 */
export function ensureCliDeviceCredential(
  metisHome: string,
  authorizedDevicesFile?: string,
): CliDeviceCredential {
  const hostDir = join(metisHome, "host");
  mkdirSync(hostDir, { recursive: true });
  const existing = readCliDeviceCredential(metisHome);
  let cred: CliDeviceCredential;
  if (existing) {
    cred = existing;
  } else {
    const pair = generateDeviceKeyPair();
    cred = {
      deviceId: LOCAL_CLI_DEVICE_ID,
      label: LOCAL_CLI_DEVICE_LABEL,
      publicKeyPem: pair.publicKeyPem,
      privateKeyPem: pair.privateKeyPem,
      createdAt: new Date().toISOString(),
    };
    const tmpPath = join(hostDir, CLI_DEVICE_TMP_FILENAME);
    writeFileSync(tmpPath, `${JSON.stringify(cred, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, cliDeviceCredentialPath(metisHome));
  }

  const devicesPath = authorizedDevicesFile ?? join(metisHome, "authorized_devices.json");
  const store = new AuthorizedDeviceStore(devicesPath);
  const existingAuth = store.findActive(cred.deviceId);
  if (!existingAuth || existingAuth.publicKeyPem.trim() !== cred.publicKeyPem.trim()) {
    store.addOrUpdate({
      deviceId: cred.deviceId,
      label: cred.label,
      publicKeyPem: cred.publicKeyPem,
      addedAt: Date.now(),
    });
  }
  return cred;
}

export interface MetisServerLaunchOptions {
  readonly metisHome?: string;
  readonly profileDir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly publicUrl?: string;
  readonly trustedHosts?: readonly string[];
  readonly openBrowser?: boolean;
  readonly headless?: boolean;
  readonly dshInstallDir?: string;
  readonly nodeId?: string;
  readonly nodeName?: string;
  readonly nodeKind?: MetisNodeKind;
  readonly ownerDeviceId?: string;
  readonly hubUrl?: string;
  readonly hubToken?: string;
  readonly authorizedDevicesFile?: string;
  readonly patchFiles?: readonly string[];
}

export interface DefaultWorkspaceBootstrapLogger {
  readonly log: (line: string) => void;
  readonly warn: (line: string) => void;
}

/**
 * Ensure a clean `METIS_HOME` registers `<METIS_HOME>/workspace` as its default
 * workspace right after runtime boot, without touching existing users'
 * workspaces or historical sessions.
 */
export async function bootstrapServerDefaultWorkspace(
  ctx: unknown,
  metisHome: string,
  logger: DefaultWorkspaceBootstrapLogger = {
    log: (line) => console.log(line),
    warn: (line) => console.warn(line),
  },
): Promise<InitializeMetisDefaultWorkspaceResult | undefined> {
  try {
    const result = await initializeMetisDefaultWorkspace(ctx, metisHome);
    if (result.status === "initialized") {
      logger.log(
        `[metis-server] initialized default workspace: ${result.workspace?.path ?? result.defaultDir}`,
      );
    }
    return result;
  } catch (error) {
    logger.warn(
      `[metis-server] failed to initialize default workspace: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export const DEFAULT_SHELL_PATH_STARTUP_GRACE_MS = 500;

export interface BackgroundShellPathHydrationOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveShellPath?: () => Promise<string | undefined>;
  readonly now?: () => number;
}

export interface BackgroundShellPathHydrationHandle {
  /** Resolves with the merged PATH once the background probe completes (or `undefined` on win32/error). */
  readonly settled: Promise<string | undefined>;
  /**
   * Wait up to `graceMs` (measured from probe start) for the shell PATH probe
   * to complete. Returns `true` if it finished within the grace window, or
   * `false` if startup proceeded while hydration continues in the background.
   */
  readonly waitWithGrace: (graceMs?: number) => Promise<boolean>;
}

/**
 * Start probing the user's login interactive shell `PATH` in the background and
 * safely merge any discovered entries into `env.PATH` whenever it resolves
 * without clobbering existing entries.
 */
export function startBackgroundShellPathHydration(
  options: BackgroundShellPathHydrationOptions = {},
): BackgroundShellPathHydrationHandle {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const resolveShellPath = options.resolveShellPath ?? resolveHostUserShellPath;

  if (platform === "win32") {
    const settled = Promise.resolve<string | undefined>(undefined);
    return {
      settled,
      waitWithGrace: async () => true,
    };
  }

  const startedAt = now();
  let completed = false;
  const settled = Promise.resolve()
    .then(() => resolveShellPath())
    .catch(() => undefined)
    .then((userShellPath) => {
      completed = true;
      const mergedPath = mergePathEntries(userShellPath, env.PATH);
      if (mergedPath) {
        env.PATH = mergedPath;
      }
      return mergedPath;
    });

  const waitWithGrace = async (
    graceMs = DEFAULT_SHELL_PATH_STARTUP_GRACE_MS,
  ): Promise<boolean> => {
    if (completed) return true;
    const elapsed = Math.max(0, now() - startedAt);
    const remaining = Math.max(0, Math.floor(graceMs) - elapsed);
    if (remaining <= 0) {
      return completed;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        settled.then(() => undefined),
        new Promise<void>((resolveWait) => {
          timer = setTimeout(resolveWait, remaining);
          timer.unref?.();
        }),
      ]);
      return completed;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return { settled, waitWithGrace };
}

export interface FinalizeServerReadinessOptions {
  readonly metisHome: string;
  readonly ctx: ServerPresenceContext;
  readonly nodeId: string;
  readonly presence: ResolvedServerPresenceConfig;
  readonly authorizedDevicesFile?: string;
  readonly logger?: DefaultWorkspaceBootstrapLogger;
  readonly ensurePresence?: typeof ensureServerPresence;
  readonly ensureCliDevice?: typeof ensureCliDeviceCredential;
  readonly bootstrapWorkspace?: typeof bootstrapServerDefaultWorkspace;
  readonly resolveOrigin?: (
    ctx: ServerPresenceContext,
  ) => Promise<string | undefined>;
}

/**
 * Complete post-boot readiness steps (presence file write + clean-home default
 * workspace bootstrap) BEFORE emitting `[metis-server] listening: <origin>` so
 * clients (Desktop / CLI / smoke tests) never race against uninitialized state.
 */
export async function finalizeServerReadiness(
  options: FinalizeServerReadinessOptions,
): Promise<{ readonly originUrl?: string; readonly presenceWritten: boolean }> {
  const logger = options.logger ?? {
    log: (line) => console.log(line),
    warn: (line) => console.warn(line),
  };
  const ensurePresenceFn = options.ensurePresence ?? ensureServerPresence;
  const ensureCliDeviceFn = options.ensureCliDevice ?? ensureCliDeviceCredential;
  const bootstrapWorkspaceFn =
    options.bootstrapWorkspace ?? bootstrapServerDefaultWorkspace;
  const resolveOriginFn =
    options.resolveOrigin ?? ((ctx) => waitForServerOrigin(ctx));

  try {
    ensureCliDeviceFn(options.metisHome, options.authorizedDevicesFile);
  } catch (error) {
    logger.warn(
      `[metis-server] cli-device: failed to ensure local CLI credential: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let presenceWritten = false;
  try {
    presenceWritten = await ensurePresenceFn(options.metisHome, options.ctx, {
      nodeId: options.nodeId,
      kind: options.presence.kind,
      ownerDeviceId: options.presence.ownerDeviceId,
      hubUrl: options.presence.hubUrl,
    });
    if (!presenceWritten) {
      logger.warn(
        "[metis-server] presence: skipped presence file (listener origin unavailable or another live server owns it)",
      );
    }
  } catch (error) {
    logger.warn(
      `[metis-server] presence: failed to write presence file: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  await bootstrapWorkspaceFn(options.ctx, options.metisHome, logger);

  const originUrl = await resolveOriginFn(options.ctx).catch(() => undefined);
  if (originUrl) {
    logger.log(`[metis-server] listening: ${originUrl}`);
  }
  return { originUrl, presenceWritten };
}

/**
 * Boot a Metis Server instance backed by an isolated underlying runtime under
 * `$METIS_HOME/host` so host `~/.dsh` and `~/.agents` are never touched.
 */
export async function startMetisServer(options: MetisServerLaunchOptions = {}) {
  const metisHome = options.metisHome
    ? resolve(options.metisHome)
    : resolveMetisHome();
  const dshInstallDir = options.dshInstallDir ?? process.env.DSH_INSTALL_DIR;
  process.env.METIS_VERSION = (await import("./version.generated.js")).METIS_VERSION;

  // ADR 0010: kind is decided by the caller (with env fallback), never guessed.
  // nodeId mirrors @metis/agent-server's own fallback so both report one id.
  const nodeId =
    options.nodeId ||
    process.env.METIS_NODE_ID ||
    hostname()
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-");
  const presence = resolveServerPresenceConfig(options, process.env);
  const headless =
    options.headless ??
    !(
      process.env.METIS_LEGACY_WEB_UI === "1" ||
      process.env.METIS_SERVER_HEADLESS === "0"
    );

  // Enforce strict product state isolation before loading runtime env or profiles.
  const isolated = applyIsolatedRuntimeEnv({ metisHome, dshInstallDir });
  mkdirSync(isolated.hostHome, { recursive: true });
  mkdirSync(isolated.agentsHome, { recursive: true });
  // Ensure local CLI Ed25519 device credential exists & is authorized before listen
  // (headless server friendly; zero dependency on desktop-config.json).
  ensureCliDeviceCredential(isolated.metisHome, options.authorizedDevicesFile);

  // Hydrate process PATH from the user's login interactive shell concurrently
  // with profile preparation & runtime module load, bounded by a short startup
  // grace window so slow shells (oh-my-zsh/nvm/conda) never stall boot by 3-10s.
  const shellPathHydration = startBackgroundShellPathHydration();

  const profileDir = ensureMetisServerProfile(
    options.profileDir ?? join(isolated.hostHome, "profile"),
    { headless },
  );

  // Defer the `[metis-server] listening:` readiness announcement until
  // `finalizeServerReadiness` has written server.json and bootstrapped the
  // default workspace.
  process.env.METIS_DEFER_LISTENING_LOG = "1";
  if (headless) {
    process.env.METIS_API_ONLY = "1";
  }
  if (options.nodeId) process.env.METIS_NODE_ID = options.nodeId;
  if (options.nodeName) process.env.METIS_NODE_NAME = options.nodeName;
  if (options.hubUrl) process.env.METIS_HUB_URL = options.hubUrl;
  if (options.hubToken) process.env.METIS_HUB_TOKEN = options.hubToken;
  if (options.authorizedDevicesFile) {
    process.env.METIS_AUTHORIZED_DEVICES_FILE = options.authorizedDevicesFile;
  }

  const runtime = await loadDshProfileRuntime(dshInstallDir);

  const profile = runtime.loadProfileDirectory(
    "metis-server",
    profileDir,
    runtime.installAnchor,
  );
  runtime.reportSkippedBundles("metis-server", profile);

  const patchFiles = [...(options.patchFiles ?? [])];
  if (headless) {
    const profilePatch = readFileSync(
      join(profileDir, "cordis.patch.yml"),
      "utf8",
    );
    if (profilePatch !== buildApiOnlyPatchContent()) {
      patchFiles.unshift(ensureApiOnlyPatchFile(profileDir));
    }
  }

  const webArgs: string[] = [];
  if (!options.openBrowser || headless) webArgs.push("--no-open");
  if (options.host) webArgs.push("--host", options.host);
  if (options.port !== undefined) webArgs.push("--port", String(options.port));
  if (options.publicUrl) webArgs.push("--public-url", options.publicUrl);
  for (const th of options.trustedHosts ?? []) {
    webArgs.push("--trusted-host", th);
  }

  await shellPathHydration.waitWithGrace(DEFAULT_SHELL_PATH_STARTUP_GRACE_MS);

  console.log(
    `[metis-server] booting runtime (baseline ${DSH_TARGET_VERSION}, mode=${headless ? "headless" : "full"})`,
  );
  console.log(
    `[metis-server] state root: ${isolated.metisHome} (isolated host dir: ${isolated.hostHome})`,
  );
  console.log(`[metis-server] profile dir: ${profileDir}`);

  const booted = await runtime.runProfile({
    environment: runtime.loadLayeredEnv("metis-server"),
    profile: "metis-server",
    resolvedProfile: {
      profile,
      installAnchor: runtime.installAnchor,
    },
    patchFiles,
    args: webArgs,
  });

  if (presence.kind === "ephemeral") {
    const shutdown = booted.shutdown as
      { readonly shutdown?: (code: number) => unknown } | undefined;
    if (typeof shutdown?.shutdown === "function") {
      process.once(
        "SIGHUP",
        createSighupShutdownHandler(() => shutdown.shutdown!(0), {
          error: (line) => console.error(line),
          exit: (code) => process.exit(code),
        }),
      );
    }
  }

  // ADR 0010: announce this node once presence & default workspace are ready.
  await finalizeServerReadiness({
    metisHome: isolated.metisHome,
    ctx: booted.ctx as ServerPresenceContext,
    nodeId,
    presence,
    authorizedDevicesFile: options.authorizedDevicesFile,
  });

  return booted;
}
