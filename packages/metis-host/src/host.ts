import { chmod, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import type {} from "@deepseek-ai/dsh-api-settings-controller";
import {
  composeEntries,
  loadLayeredEnv,
  loadProfileDirectory,
  readProfilePatches,
  reportSkippedBundles,
} from "@deepseek-ai/dsh-app-boot";
import type {} from "@deepseek-ai/dsh-client-connection";
import { isLoopbackHost } from "@deepseek-ai/dsh-host-webserver";
import type {} from "@deepseek-ai/dsh-typert-protocol";
import { runProfile } from "@deepseek-ai/dsh/profile-boot";

import { consumeRestartRecoverySnapshot, replayRestartRecoverySnapshot } from "./host-control.js";

const READY = "METIS_READY";
const HOST_PROTOCOL = 1;
const SHUTDOWN = "METIS_SHUTDOWN";
const MAX_INPUT_BYTES = 1024;
const STATE_ROOT_MARKER = ".metis-state-root";
const BUILTIN_BUNDLE_NAME = "@metis/host-builtin";
const SECURITY_PROTECTED_NAMESPACES = new Set([
  "webserver",
  "connection",
  "credentials",
  "plugin-manager",
  "tool-plugin-manager",
  "typert-loader",
  "metis-host",
]);
const FORBIDDEN_PLUGIN_MANAGER_IDS = new Set([
  "plugin-manager",
  "tool-plugin-manager",
]);
const FORBIDDEN_PLUGIN_MANAGER_PACKAGE = "@deepseek-ai/dsh-plugin-manager";

type RunningProfile = Awaited<ReturnType<typeof runProfile>>;

let running: RunningProfile | undefined;
let stopRequested = false;
let stopping: Promise<void> | undefined;

function redactSecrets(text: string): string {
  return text
    .replace(
      /https?:\/\/[^\s"'`)}\]>]*\/connect\?[^\s"'`)}\]>]*token=[^\s"'`)}\]>]+/giu,
      "[redacted]",
    )
    .replace(
      /(\bauthorization[ \t]*:[ \t]*)(?:(bearer(?:[ \t]+|\\t))[^\s"'`&,;)}\]<>]+|[^\r\n]+)/giu,
      (_, prefix: string, scheme?: string) => scheme ? `${prefix}${scheme}[redacted]` : `${prefix}[redacted]`,
    )
    .replace(
      /(\b(?:set-cookie|cookie)[ \t]*:[ \t]*)[^\r\n]+/giu,
      "$1[redacted]",
    )
    .replace(
      /(\b(?:x-api-key|api-key)(?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?)[^\s"'\\`&,;)}\]<>]+/giu,
      "$1[redacted]",
    )
    .replace(
      /(\bbearer(?:[ \t]+|\\t))[^\s"'\\`&,;)}\]<>]+/giu,
      "$1[redacted]",
    )
    .replace(
      /(\b(?:authUrl|auth_url)(?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?)[^\s"'\\`)}\]>]+/giu,
      "$1[redacted]",
    )
    .replace(
      /(\b(?:token|api_key|apikey)(?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?)[^\s"'\\`&,;)}\]<>]+/giu,
      "$1[redacted]",
    )
    .replace(
      /(\b[A-Za-z][A-Za-z0-9_]*_(?:api_key|token|secret)(?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?)[^\s"'\\`&,;)}\]<>]+/giu,
      "$1[redacted]",
    )
    .replace(/([?&]key=)[^&\s"'\\`)}\]>]+/giu, "$1[redacted]")
    .replace(/AIza[0-9A-Za-z_-]{35}/gu, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{9,}\b/gu, "[redacted]");
}

function formatRedactedError(error: unknown): string {
  return redactSecrets(typeof error === "string" ? error : inspect(error));
}

function writeControl(line: string): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(`${line}\n`, () => resolve());
  });
}

function reportFailure(error: unknown): void {
  console.error(formatRedactedError(error));
  process.exitCode = 1;
  process.stdin.pause();
}

async function stop(): Promise<void> {
  stopRequested = true;
  if (!running) return;
  stopping ??= (async () => {
    // dsh uses this code when disposal fails or times out. Successful disposal
    // reaches the explicit successful exit below.
    await running.shutdown.shutdown(1);
    // A disposed plugin can still own an event-loop handle. Application cleanup
    // is complete, so do not let such a handle extend the Host lifetime.
    process.exit(0);
  })();
  return stopping;
}

function requestStop(): void {
  stopRequested = true;
  if (running) void stop().catch(reportFailure);
}

// stdin is both the command channel and the watchdog lifetime pipe. Install its
// listeners before boot so a parent disappearance during startup is not lost.
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  input += chunk;
  if (Buffer.byteLength(input) > MAX_INPUT_BYTES) {
    input = "";
    console.error("Metis Host control input exceeded its size limit");
    requestStop();
    return;
  }
  let newline = input.indexOf("\n");
  while (newline >= 0) {
    const line = input.slice(0, newline).replace(/\r$/u, "");
    input = input.slice(newline + 1);
    if (line === SHUTDOWN) requestStop();
    newline = input.indexOf("\n");
  }
});
process.stdin.once("end", requestStop);
process.stdin.once("error", (error) => {
  console.error(formatRedactedError(error));
  requestStop();
});
process.stdin.resume();

async function hasDedicatedStateRoot(home: string): Promise<boolean> {
  try {
    const marker = await lstat(join(home, STATE_ROOT_MARKER));
    if (!marker.isFile()) {
      throw new Error("Metis state-root marker is not a regular file");
    }
    if (process.platform !== "win32" && (marker.mode & 0o077) !== 0) {
      throw new Error(
        "Metis state-root marker is accessible by other users",
      );
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

interface ComposedEntry {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly group?: unknown;
  readonly disabled?: unknown;
  readonly config?: unknown;
}

interface RuntimeToolsService {
  get(name: string): unknown;
}

function isJsExprNode(value: unknown): boolean {
  return typeof value === "object" && value !== null && "__jsExpr" in value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  if (isJsExprNode(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isRuntimeToolsService(value: unknown): value is RuntimeToolsService {
  return (
    typeof value === "object"
    && value !== null
    && typeof (value as { readonly get?: unknown }).get === "function"
  );
}

// `disabled: !!js "..."` parses into a truthy `{ __jsExpr }` node that Cordis
// evaluates at runtime. `"enabled"` keeps only entries guaranteed not to be
// disabled, while `"potentially-enabled"` keeps every entry without literal
// `disabled === true` so forbidden or constrained entries fail closed.
function collectEntries(
  entries: readonly unknown[],
  mode: "enabled" | "potentially-enabled",
  out: ComposedEntry[] = [],
): ComposedEntry[] {
  for (const raw of entries) {
    if (!isPlainObject(raw)) {
      throw new Error(
        `Metis Host refuses non-object composed entry ${JSON.stringify(raw)}`,
      );
    }
    const entry: ComposedEntry = raw;
    if (entry.group !== undefined && typeof entry.group !== "boolean") {
      throw new Error(
        `Metis Host refuses non-boolean group flag on entry ${JSON.stringify(entry.id ?? entry.name)}`,
      );
    }
    if (
      entry.group === true
      && entry.config !== undefined
      && !Array.isArray(entry.config)
    ) {
      throw new Error(
        `Metis Host refuses non-array config on group entry ${JSON.stringify(entry.id ?? entry.name)}`,
      );
    }
    const isDisabled = mode === "enabled"
      ? Boolean(entry.disabled)
      : entry.disabled === true;
    if (isDisabled) continue;

    out.push(entry);
    if (entry.group === true && Array.isArray(entry.config)) {
      collectEntries(entry.config, mode, out);
    }
  }
  return out;
}

function isForbiddenPluginManagerModule(name: unknown): boolean {
  if (typeof name !== "string") return false;
  let normalized = name.trim();
  if (/^file:/iu.test(normalized)) {
    try {
      const url = new URL(normalized);
      url.search = "";
      url.hash = "";
      normalized = fileURLToPath(url);
    } catch {
      // Fall back to string normalization for malformed file URLs.
    }
  }
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // Keep raw string when percent-encoding is malformed.
  }
  const posix = normalized.replaceAll("\\", "/").replace(/[?#].*$/u, "");
  if (
    posix === FORBIDDEN_PLUGIN_MANAGER_PACKAGE
    || posix.startsWith(`${FORBIDDEN_PLUGIN_MANAGER_PACKAGE}/`)
  ) {
    return true;
  }
  return (
    posix.includes(`/${FORBIDDEN_PLUGIN_MANAGER_PACKAGE}/`)
    || posix.endsWith(`/${FORBIDDEN_PLUGIN_MANAGER_PACKAGE}`)
    || posix.includes("/@deepseek-ai+dsh-plugin-manager@")
  );
}

function assertLocalSecurityBoundary(
  entries: readonly unknown[],
  expectedCredentialsPath: string,
): void {
  const potentiallyEnabled = collectEntries(entries, "potentially-enabled");
  const enabled = collectEntries(entries, "enabled");

  for (const entry of potentiallyEnabled) {
    if (entry.id !== undefined && typeof entry.id !== "string") {
      throw new Error(
        `Metis Host refuses non-string entry id ${JSON.stringify(entry.id)}`,
      );
    }
    if (entry.name !== undefined && typeof entry.name !== "string") {
      throw new Error(
        `Metis Host refuses non-string entry name on ${JSON.stringify(entry.id ?? entry.name)}`,
      );
    }
    if (
      (entry.id !== undefined
        && FORBIDDEN_PLUGIN_MANAGER_IDS.has(entry.id))
      || isForbiddenPluginManagerModule(entry.name)
    ) {
      throw new Error(
        `Metis Host refuses enabling plugin manager entry ${JSON.stringify(entry.id ?? entry.name)}`,
      );
    }
    if (
      entry.id === "typert-loader"
      || entry.name === "@deepseek-ai/dsh-typert-loader"
    ) {
      if (entry.config !== undefined) {
        if (!isPlainObject(entry.config)) {
          throw new Error(
            `Metis Host refuses non-object config on typert-loader entry ${JSON.stringify(entry.id ?? entry.name)}`,
          );
        }
        const packages = entry.config.packages;
        if (packages !== undefined) {
          if (!Array.isArray(packages)) {
            throw new Error(
              `Metis Host refuses non-array typert-loader.packages on entry ${JSON.stringify(entry.id ?? entry.name)}`,
            );
          }
          for (const pkg of packages) {
            if (typeof pkg !== "string") {
              throw new Error(
                `Metis Host refuses non-string typert-loader package ${JSON.stringify(pkg)}`,
              );
            }
            if (isForbiddenPluginManagerModule(pkg)) {
              throw new Error(
                `Metis Host refuses exposing ${FORBIDDEN_PLUGIN_MANAGER_PACKAGE} via typert-loader`,
              );
            }
          }
        }
      }
    }
  }

  const webserver = enabled.find((entry) => entry.id === "webserver");
  if (!webserver || webserver.name !== "@deepseek-ai/dsh-host-webserver") {
    throw new Error("Metis Host requires an enabled loopback webserver");
  }
  const webservers = potentiallyEnabled.filter(
    (entry) =>
      entry.id === "webserver"
      || entry.name === "@deepseek-ai/dsh-host-webserver",
  );
  for (const server of webservers) {
    const host = isPlainObject(server.config)
      ? server.config.host
      : undefined;
    if (typeof host !== "string" || !isLoopbackHost(host)) {
      throw new Error(
        `Metis Host refuses non-loopback webserver bind address ${JSON.stringify(host)}`,
      );
    }
  }

  const connection = enabled.find((entry) => entry.id === "connection");
  if (
    !connection
    || connection.name !== "@deepseek-ai/dsh-client-connection"
  ) {
    throw new Error("Metis Host requires authenticated client connections");
  }
  const connections = potentiallyEnabled.filter(
    (entry) =>
      entry.id === "connection"
      || entry.name === "@deepseek-ai/dsh-client-connection",
  );
  for (const conn of connections) {
    if (conn.config !== undefined && !isPlainObject(conn.config)) {
      throw new Error(
        `Metis Host refuses non-object connection config on entry ${JSON.stringify(conn.id ?? conn.name)}`,
      );
    }
    const trustedHosts = isPlainObject(conn.config)
      ? conn.config.trustedHosts
      : undefined;
    if (
      trustedHosts !== undefined
      && !(Array.isArray(trustedHosts) && trustedHosts.length === 0)
    ) {
      throw new Error(
        "Metis Host refuses non-empty connection.trustedHosts override",
      );
    }
  }

  const canonicalCredentials = enabled.find(
    (entry) => entry.id === "credentials",
  );
  if (
    !canonicalCredentials
    || canonicalCredentials.name !== "@deepseek-ai/dsh-credentials-local"
  ) {
    throw new Error(
      "Metis Host requires the canonical local credentials plugin",
    );
  }
  const credentialsEntries = potentiallyEnabled.filter(
    (entry) =>
      entry.id === "credentials"
      || entry.name === "@deepseek-ai/dsh-credentials-local",
  );
  const expectedPath = resolve(expectedCredentialsPath);
  for (const credentials of credentialsEntries) {
    const path = isPlainObject(credentials.config)
      ? credentials.config.path
      : undefined;
    if (typeof path !== "string" || resolve(path) !== expectedPath) {
      throw new Error(
        `Metis Host refuses credentials.path override outside ${expectedCredentialsPath}`,
      );
    }
  }
}

function isLegacyGeneratedProfilePatch(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed)) return false;
  return parsed.some((patch) => {
    if (patch === null || typeof patch !== "object") return false;
    const insert = (patch as { readonly insert?: unknown }).insert;
    return (
      Array.isArray(insert)
      && insert.some(
        (entry) =>
          entry !== null
          && typeof entry === "object"
          && (entry as { readonly id?: unknown }).id === "metis-host",
      )
    );
  });
}

async function ensureUserProfilePatch(patchPath: string): Promise<void> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(patchPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!st.isFile()) {
    throw new Error("Metis Host profile patch is not a regular file");
  }
  const existing = await readFile(patchPath, "utf8");
  // Keep host-profile/cordis.patch.yml owned by dsh config-editor and user patches.
  // Reset any generated patch that inserts metis-host so built-in bundle wiring is
  // never duplicated while preserving user-authored patches.
  if (isLegacyGeneratedProfilePatch(existing)) {
    await writeFile(patchPath, "[]\n", { mode: 0o600 });
    if (process.platform !== "win32") await chmod(patchPath, 0o600);
    return;
  }
  if (process.platform !== "win32" && (st.mode & 0o777) !== 0o600) {
    await chmod(patchPath, 0o600);
  }
}

async function writeBuiltinBundle(
  profileDir: string,
  stateRoot: string,
  canonicalHome: string,
  plugin: string,
): Promise<void> {
  const bundleDir = join(
    profileDir,
    "node_modules",
    "@metis",
    "host-builtin",
  );
  await mkdir(bundleDir, { recursive: true });
  await writeFile(
    join(bundleDir, "package.json"),
    `${
      JSON.stringify(
        {
          name: BUILTIN_BUNDLE_NAME,
          version: "0.0.0",
          private: true,
          dsh: { bundle: { patch: "./cordis.patch.yml" } },
        },
        null,
        2,
      )
    }\n`,
  );
  await writeFile(
    join(bundleDir, "cordis.patch.yml"),
    `${
      JSON.stringify(
        [
          {
            id: "credentials",
            config: { path: join(stateRoot, "credentials.yaml") },
          },
          {
            id: "session-persistence-jsonl",
            config: { root: join(stateRoot, "sessions") },
          },
          {
            id: "storage-json",
            config: { root: join(canonicalHome, "storages") },
          },
          {
            id: "session-query-sqlite",
            config: {
              path: join(
                canonicalHome,
                "cache",
                "session-search.sqlite",
              ),
              openAt: "first-search",
            },
          },
          // Metis authenticates providers with API keys only; disable DeepSeek account login.
          { id: "deepseek-account", disabled: true },
          { id: "llm-deepseek-account", disabled: true },
          // Disable runtime plugin/bundle management so neither RPC clients nor
          // agents can mutate the profile or bypass Metis's local security boundary.
          { id: "plugin-manager", disabled: true },
          { id: "tool-plugin-manager", disabled: true },
          {
            insert: [
              {
                id: "webserver",
                name: "@deepseek-ai/dsh-host-webserver",
                config: { host: "127.0.0.1", port: 0 },
              },
              {
                id: "connection",
                name: "@deepseek-ai/dsh-client-connection",
                inject: ["webServer"],
              },
              { id: "workspace", name: "@deepseek-ai/dsh-workspace" },
              {
                id: "file-references",
                name: "@deepseek-ai/dsh-file-reference-local",
              },
              {
                id: "file-uploads",
                name: "@deepseek-ai/dsh-client-file-upload",
              },
              {
                id: "session-stats",
                name: "@deepseek-ai/dsh-session-stats",
              },
              {
                id: "session-controller",
                name: "@deepseek-ai/dsh-api-session-controller",
              },
              {
                id: "settings-controller",
                name: "@deepseek-ai/dsh-api-settings-controller",
              },
              {
                id: "workspace-controller",
                name: "@deepseek-ai/dsh-api-workspace-controller",
              },
              {
                id: "api-remotes",
                name: "@deepseek-ai/dsh-api-remotes",
              },
              {
                id: "api-job-controller",
                name: "@deepseek-ai/dsh-api-job-controller",
              },
              {
                id: "tool-ask-user",
                name: "@deepseek-ai/dsh-tool-ask-user",
                config: { mode: "legacy" },
              },
              {
                id: "metis-host",
                name: plugin,
                config: { stateRoot },
              },
            ],
          },
        ],
        null,
        2,
      )
    }\n`,
  );
}

async function main(): Promise<void> {
  const home = process.env.DSH_HOME;
  if (!home) throw new Error("DSH_HOME is required");

  const resolvedHome = resolve(home);
  await mkdir(resolvedHome, { recursive: true });
  // Rust canonicalizes before acquiring the lock. Resolve identically here so
  // every dsh consumer and Metis profile uses the same physical Host home.
  const canonicalHome = await realpath(resolvedHome);
  process.env.DSH_HOME = canonicalHome;
  // Rust creates this marker only after the explicit home itself has been
  // canonicalized and secured as a dedicated state root. Otherwise retain the
  // fixed layout, where METIS_HOME is the parent of the Host home.
  const stateRoot = (await hasDedicatedStateRoot(canonicalHome))
    ? canonicalHome
    : dirname(canonicalHome);
  const profileDir = join(canonicalHome, "host-profile");
  await mkdir(profileDir, { recursive: true });
  await mkdir(join(stateRoot, "sessions"), { recursive: true });
  await mkdir(join(canonicalHome, "storages"), { recursive: true });
  await mkdir(join(canonicalHome, "cache"), { recursive: true });
  await writeFile(
    join(profileDir, "package.json"),
    `${
      JSON.stringify(
        {
          name: "metis-private-host",
          private: true,
          dsh: {
            profile: {
              bundles: ["@deepseek-ai/dsh-base", BUILTIN_BUNDLE_NAME],
            },
          },
        },
        null,
        2,
      )
    }\n`,
  );

  const plugin = fileURLToPath(new URL("./index.js", import.meta.url));
  // Built-in wiring lives in its own bundle layer so host-profile/cordis.patch.yml
  // belongs to dsh config-editor and persists across restarts.
  await writeBuiltinBundle(profileDir, stateRoot, canonicalHome, plugin);
  await ensureUserProfilePatch(join(profileDir, "cordis.patch.yml"));

  const installAnchor = fileURLToPath(
    new URL("../package.json", import.meta.url),
  );
  const profile = loadProfileDirectory("dsh", profileDir, installAnchor);
  reportSkippedBundles("dsh", profile);
  if (profile.skippedBundles.length > 0) {
    throw new Error(
      `Metis Host failed to load required profile bundles: ${
        profile.skippedBundles
          .map((bundle) => `${bundle.packageName} (${bundle.reason})`)
          .join(", ")
      }`,
    );
  }
  const expectedCredentialsPath = join(stateRoot, "credentials.yaml");
  const effectivePatches = readProfilePatches(
    "dsh",
    {
      name: "metis",
      dir: profile.dir,
      patchPath: profile.patchPath,
      installAnchor,
      startedBundles: profile.layers.map((layer) => layer.packageName),
      cwd: process.cwd(),
      home: canonicalHome,
      overlays: [],
      telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
    },
    profile,
  );
  // Enforce loopback-only binding, authentication, and canonical credentials
  // location before boot so neither host-profile/cordis.patch.yml nor
  // $DSH_HOME/cordis.patch.yml can weaken them.
  assertLocalSecurityBoundary(
    composeEntries([effectivePatches]),
    expectedCredentialsPath,
  );

  running = await runProfile({
    environment: loadLayeredEnv("dsh"),
    profile: "metis",
    resolvedProfile: { profile, installAnchor },
    patchFiles: [],
    args: [],
  });

  if (stopRequested) {
    await stop();
    return;
  }

  try {
    if (!isLoopbackHost(running.ctx.webServer.host)) {
      throw new Error(
        `Metis Host bound a non-loopback address ${JSON.stringify(running.ctx.webServer.host)}`,
      );
    }

    // Verify settings/* does not expose security-critical transport, credentials,
    // or plugin-loading entries for live mutation through config-editor.
    const exposedProtected = running.ctx.settingsController
      .describe()
      .namespaces.filter((descriptor) => SECURITY_PROTECTED_NAMESPACES.has(descriptor.ns));
    if (exposedProtected.length > 0) {
      throw new Error(
        `Metis Host refuses live settings exposure for security-critical entries: ${
          exposedProtected
            .map((entry) => entry.ns)
            .join(", ")
        }`,
      );
    }

    // Verify runtime plugin management and pluginManager/* RPCs remain unavailable
    // so clients and agents cannot mutate profile wiring or bypass local boundaries.
    const exposedPluginManagerRpcs = [
      ...running.ctx.typert.local.list(),
      ...running.ctx.typert.remotes.list(),
    ]
      .filter((descriptor) => descriptor.namespace === "pluginManager")
      .map(
        (descriptor) => `${descriptor.namespace}/${descriptor.method}`,
      );
    if (exposedPluginManagerRpcs.length > 0) {
      throw new Error(
        `Metis Host refuses exposed pluginManager/* RPCs: ${exposedPluginManagerRpcs.join(", ")}`,
      );
    }

    const pluginManagerService: unknown = running.ctx.get(
      "pluginManager",
      false,
    );
    if (pluginManagerService !== undefined) {
      throw new Error("Metis Host refuses active pluginManager service");
    }

    const toolsService: unknown = running.ctx.get("tools");
    if (toolsService !== undefined) {
      if (!isRuntimeToolsService(toolsService)) {
        throw new Error(
          "Metis Host cannot verify tools registry: unexpected tools service shape",
        );
      }
      if (toolsService.get("plugin_manager") !== undefined) {
        throw new Error(
          "Metis Host refuses active plugin_manager tool registration",
        );
      }
    }

    const webUrl = new URL("/", running.ctx.webServer.getOrigin()).href;
    const connectUrl = new URL("/connect", webUrl);
    const authUrl = running.ctx.connection.authenticatedUrl(
      connectUrl.href,
    );

    // Atomically consume and delete any restart-recovery snapshot before
    // signaling ready so a crash or restart cannot loop on the same file.
    const consumedSnapshot = await consumeRestartRecoverySnapshot(stateRoot);
    if (stopRequested) {
      await stop();
      return;
    }

    await writeControl(`${READY}\t${webUrl}\t${authUrl}\t${HOST_PROTOCOL}`);

    // Replay recovered sessions asynchronously after signaling ready so serial
    // `resolveAgent()` calls across multiple sessions cannot exceed the caller's
    // startup-ready timeout.
    if (consumedSnapshot !== null && !stopRequested) {
      void replayRestartRecoverySnapshot(
        running.ctx,
        consumedSnapshot,
        () => stopRequested,
      ).catch((error: unknown) => {
        console.error(
          `[metis] restart recovery replay failed: ${formatRedactedError(error)}`,
        );
      });
    }
  } catch (error) {
    try {
      await running.shutdown.shutdown(1);
    } catch (shutdownError) {
      console.error(formatRedactedError(shutdownError));
    }
    throw error;
  }
}

await main().catch(reportFailure);
