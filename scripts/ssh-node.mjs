#!/usr/bin/env node
import { readFileSync } from "node:fs";
import {
  DEFAULT_RELEASE_BASE_URL,
  DesktopConfigStore,
  SystemSshRunner,
  connectSshNode,
  probeSshNode,
  validateSshConnection,
} from "../apps/desktop/dist/main.js";
import { METIS_VERSION } from "../apps/server/dist/version.generated.js";

const HELP = `Metis SSH node bootstrap (ADR 0010)

Usage:
  node scripts/ssh-node.mjs --host <host> [options]
  node scripts/ssh-node.mjs --host <host> --dry-run --probe-only

Options:
  --host <host>              SSH host, address, or ~/.ssh/config alias
  --user <user>              Optional remote user
  --port <port>              Optional SSH port (not the Metis node port)
  --identity-file <path>     Optional local SSH identity file
  --device-id <id>           Desktop device ID (default: desktop config)
  --public-key-file <path>   PEM public key for a device-id override
  --config <path>            Desktop config (default: METIS_DESKTOP_CONFIG or METIS_HOME)
  --release-base <url>       Release download base (env: METIS_RELEASE_BASE_URL)
  --release-version <v>      Host release version (default: built Metis version)
  --probe-only               Print the probe decision; do not forward or bootstrap
  --dry-run                  Print the plan without loading identity or running SSH
  -h, --help                 Show this help

Real runs use the system ssh binary, ~/.ssh/config, and ssh-agent. The returned
node listens on a random remote loopback port and is exposed on a random local
loopback port. Keep this process alive: closing its SSH session stops a newly
bootstrapped ephemeral server. Remote bootstrap targets are Linux x64 and macOS arm64.
`;

function flag(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function connectionFrom(argv) {
  const rawPort = flag(argv, "--port");
  return validateSshConnection({
    host: flag(argv, "--host") ?? "",
    user: flag(argv, "--user"),
    port: rawPort === undefined ? undefined : Number(rawPort),
    identityFile: flag(argv, "--identity-file"),
  });
}

function printPlan(connection, deviceId, version, releaseBase) {
  const destination = `${connection.user ? `${connection.user}@` : ""}${connection.host}`;
  console.log(
    `SSH node dry run for ${destination}${connection.port ? ` (ssh port ${connection.port})` : ""}`,
  );
  console.log(
    "No identity files, remote files, network, or SSH processes are touched.",
  );
  console.log(`Device: ${deviceId}`);
  console.log("Probe order:");
  console.log(
    "  1. ~/.metis/host/server.json: live healthy persistent + this key authorized -> reuse",
  );
  console.log(
    `  2. ~/.metis/nodes/ssh-${deviceId}/host/server.json: live own ephemeral -> recover`,
  );
  console.log(
    "  3. private, foreign, missing, dead, or unhealthy candidates -> bootstrap",
  );
  console.log("Bootstrap plan:");
  console.log(`  Release base: ${releaseBase}`);
  console.log(
    `  Cache: ~/.metis/runtime/${version}/ (download and SHA-256 verify only when absent)`,
  );
  console.log(`  State: ~/.metis/nodes/ssh-${deviceId}/`);
  console.log(
    "  Authorize this desktop key in that state's authorized_devices.json",
  );
  console.log(
    `  Start: bin/metis server --host 127.0.0.1 --port <random> --node-kind ephemeral --owner-device-id ${deviceId}`,
  );
  console.log(
    "  Forward: ssh -L 127.0.0.1:<local-port>:127.0.0.1:<remote-port>",
  );
  console.log(
    "  Lifeline: foreground server + -L share one SSH session; SIGHUP disposes presence",
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h") || argv.length === 0) {
    console.log(HELP);
    return;
  }
  const connection = connectionFrom(argv);
  const version =
    flag(argv, "--release-version") ??
    process.env.METIS_RELEASE_VERSION ??
    METIS_VERSION;
  const releaseBase =
    flag(argv, "--release-base") ??
    process.env.METIS_RELEASE_BASE_URL ??
    DEFAULT_RELEASE_BASE_URL;
  const probeOnly = argv.includes("--probe-only");
  const dryRun = argv.includes("--dry-run");
  if (dryRun) {
    printPlan(
      connection,
      flag(argv, "--device-id") ?? "desktop-local",
      version,
      releaseBase,
    );
    return;
  }

  const store = new DesktopConfigStore(
    flag(argv, "--config") ?? process.env.METIS_DESKTOP_CONFIG ?? undefined,
  );
  const config = store.loadOrInit();
  const deviceId = flag(argv, "--device-id") ?? config.deviceId;
  const publicKeyFile = flag(argv, "--public-key-file");
  if (deviceId !== config.deviceId && !publicKeyFile) {
    throw new Error(
      "--device-id overriding the desktop config also requires --public-key-file",
    );
  }
  const device = {
    deviceId,
    deviceLabel: config.deviceLabel,
    publicKeyPem: publicKeyFile
      ? readFileSync(publicKeyFile, "utf8")
      : config.publicKeyPem,
  };
  const runner = new SystemSshRunner(connection);
  if (probeOnly) {
    console.log(
      JSON.stringify(await probeSshNode({ runner, device }), null, 2),
    );
    return;
  }

  const node = await connectSshNode({
    runner,
    device,
    releaseBaseUrl: releaseBase,
    releaseVersion: version,
  });
  console.log(
    JSON.stringify(
      {
        action: node.action,
        nodeId: node.nodeId,
        endpoint: node.endpoint,
        remotePort: node.remotePort,
      },
      null,
      2,
    ),
  );
  console.log("SSH node is ready. Press Ctrl+C to close the session.");

  let stopping = false;
  const stop = () => {
    stopping = true;
    node.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const exit = await node.exited;
  if (!stopping) {
    console.error(
      `SSH session ended unexpectedly: ${exit.error ?? `code=${String(exit.code)}`}`,
    );
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(
    `[ssh-node] ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
