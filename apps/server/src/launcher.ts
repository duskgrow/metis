import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DSH_TARGET_VERSION,
  applyIsolatedRuntimeEnv,
  initializeMetisDefaultWorkspace,
  loadDshProfileRuntime,
  resolveMetisHome,
  type InitializeMetisDefaultWorkspaceResult,
} from "@metis/dsh-adapter";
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

/**
 * Boot a Metis Server instance backed by an isolated underlying runtime under
 * `$METIS_HOME/host` so host `~/.dsh` and `~/.agents` are never touched.
 */
export async function startMetisServer(options: MetisServerLaunchOptions = {}) {
  const metisHome = options.metisHome
    ? resolve(options.metisHome)
    : resolveMetisHome();
  const dshInstallDir = options.dshInstallDir ?? process.env.DSH_INSTALL_DIR;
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

  const profileDir = ensureMetisServerProfile(
    options.profileDir ?? join(isolated.hostHome, "profile"),
    { headless },
  );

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

  await bootstrapServerDefaultWorkspace(booted.ctx, isolated.metisHome);

  return booted;
}
