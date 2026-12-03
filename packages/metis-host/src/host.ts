import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import {
  composeEntries,
  loadLayeredEnv,
  loadProfileDirectory,
  readProfilePatches,
  reportSkippedBundles,
} from "@deepseek-ai/dsh-app-boot";
import type {} from "@deepseek-ai/dsh-client-connection";
import { isLoopbackHost } from "@deepseek-ai/dsh-host-webserver";
import { runProfile } from "@deepseek-ai/dsh/profile-boot";

const READY = "METIS_READY";
const HOST_PROTOCOL = 1;
const SHUTDOWN = "METIS_SHUTDOWN";
const MAX_INPUT_BYTES = 1024;
const STATE_ROOT_MARKER = ".metis-state-root";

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
    .replace(/(\bbearer(?:[ \t]+|\\t))[^\s"'\\`&,;)}\]<>]+/giu, "$1[redacted]")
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
      throw new Error("Metis state-root marker is accessible by other users");
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

interface ComposedEntry {
  readonly id?: string;
  readonly name?: string;
  readonly group?: boolean;
  readonly disabled?: boolean;
  readonly config?: unknown;
}

function collectEnabledEntries(
  entries: readonly ComposedEntry[],
  out: ComposedEntry[] = [],
): ComposedEntry[] {
  for (const entry of entries) {
    if (entry.disabled) continue;
    out.push(entry);
    if (entry.group && Array.isArray(entry.config)) {
      collectEnabledEntries(entry.config as readonly ComposedEntry[], out);
    }
  }
  return out;
}

function assertLocalSecurityBoundary(
  entries: readonly ComposedEntry[],
  expectedCredentialsPath: string,
): void {
  const enabled = collectEnabledEntries(entries);

  const webserver = enabled.find((entry) => entry.id === "webserver");
  if (!webserver || webserver.name !== "@deepseek-ai/dsh-host-webserver") {
    throw new Error("Metis Host requires an enabled loopback webserver");
  }
  const webservers = enabled.filter(
    (entry) => entry.id === "webserver" || entry.name === "@deepseek-ai/dsh-host-webserver",
  );
  for (const server of webservers) {
    const host = server.config !== null && typeof server.config === "object"
      ? (server.config as { readonly host?: unknown }).host
      : undefined;
    if (typeof host !== "string" || !isLoopbackHost(host)) {
      throw new Error(
        `Metis Host refuses non-loopback webserver bind address ${JSON.stringify(host)}`,
      );
    }
  }

  const connection = enabled.find((entry) => entry.id === "connection");
  if (!connection || connection.name !== "@deepseek-ai/dsh-client-connection") {
    throw new Error("Metis Host requires authenticated client connections");
  }
  const connections = enabled.filter(
    (entry) => entry.id === "connection" || entry.name === "@deepseek-ai/dsh-client-connection",
  );
  for (const conn of connections) {
    const trustedHosts = conn.config !== null && typeof conn.config === "object"
      ? (conn.config as { readonly trustedHosts?: unknown }).trustedHosts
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

  const canonicalCredentials = enabled.find((entry) => entry.id === "credentials");
  if (
    !canonicalCredentials
    || canonicalCredentials.name !== "@deepseek-ai/dsh-credentials-local"
  ) {
    throw new Error("Metis Host requires the canonical local credentials plugin");
  }
  const credentialsEntries = enabled.filter(
    (entry) => entry.id === "credentials" || entry.name === "@deepseek-ai/dsh-credentials-local",
  );
  const expectedPath = resolve(expectedCredentialsPath);
  for (const credentials of credentialsEntries) {
    const path = credentials.config !== null && typeof credentials.config === "object"
      ? (credentials.config as { readonly path?: unknown }).path
      : undefined;
    if (typeof path !== "string" || resolve(path) !== expectedPath) {
      throw new Error(
        `Metis Host refuses credentials.path override outside ${expectedCredentialsPath}`,
      );
    }
  }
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
          dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } },
        },
        null,
        2,
      )
    }\n`,
  );

  const plugin = fileURLToPath(new URL("./index.js", import.meta.url));
  // Built-in wiring is source-owned and regenerated on every boot. User
  // overrides belong in $DSH_HOME/cordis.patch.yml, which dsh applies later.
  await writeFile(
    join(profileDir, "cordis.patch.yml"),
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
                id: "session-controller",
                name: "@deepseek-ai/dsh-api-session-controller",
              },
              {
                id: "api-remotes",
                name: "@deepseek-ai/dsh-api-remotes",
              },
              { id: "metis-host", name: plugin },
            ],
          },
        ],
        null,
        2,
      )
    }\n`,
  );

  const installAnchor = fileURLToPath(new URL("../package.json", import.meta.url));
  const profile = loadProfileDirectory("dsh", profileDir, installAnchor);
  reportSkippedBundles("dsh", profile);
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
  // location before boot so $DSH_HOME/cordis.patch.yml cannot weaken them.
  assertLocalSecurityBoundary(
    composeEntries([effectivePatches]) as readonly ComposedEntry[],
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

  if (!isLoopbackHost(running.ctx.webServer.host)) {
    const host = running.ctx.webServer.host;
    await running.shutdown.shutdown(1);
    throw new Error(`Metis Host bound a non-loopback address ${JSON.stringify(host)}`);
  }

  const webUrl = new URL("/", running.ctx.webServer.getOrigin()).href;
  const connectUrl = new URL("/connect", webUrl);
  const authUrl = running.ctx.connection.authenticatedUrl(connectUrl.href);
  await writeControl(`${READY}\t${webUrl}\t${authUrl}\t${HOST_PROTOCOL}`);
}

await main().catch(reportFailure);
