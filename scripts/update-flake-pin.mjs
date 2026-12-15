import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateReleaseTag } from "./publish-release.mjs";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const CHANNELS = new Set(["stable", "nightly"]);
const SYSTEM_ARTIFACTS = new Map([
  ["x86_64-linux", "metis-host-linux-x64.tar.gz"],
  ["aarch64-darwin", "metis-host-darwin-arm64.tar.gz"],
]);
const SRI_SHA256 = /^sha256-[A-Za-z0-9+/]{43}=$/;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function systemForTarballUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`invalid tarball URL: ${value}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`tarball URL must use HTTP(S): ${value}`);
  }
  for (const [system, artifact] of SYSTEM_ARTIFACTS) {
    if (url.pathname.endsWith(`/${artifact}`)) return system;
  }
  throw new Error(`cannot infer Nix system from tarball URL: ${value}`);
}

/** Rewrite only the selected channel's version and supplied per-system hashes. */
export function rewriteFlakePin({ flakeText, channel, version, hashes }) {
  if (!CHANNELS.has(channel)) {
    throw new Error(`unsupported flake channel: ${channel}`);
  }
  if (!validateReleaseTag(version)) {
    throw new Error(`invalid release tag: ${version}`);
  }
  const entries = Object.entries(hashes);
  if (entries.length === 0)
    throw new Error("at least one system hash is required");
  for (const [system, hash] of entries) {
    if (!SYSTEM_ARTIFACTS.has(system)) {
      throw new Error(`unsupported Nix system: ${system}`);
    }
    if (!SRI_SHA256.test(hash)) {
      throw new Error(
        `invalid unpacked-tree SHA256 SRI hash for ${system}: ${hash}`,
      );
    }
  }

  const channelPattern = new RegExp(
    `(^([ \\t]*)${escapeRegExp(channel)} = \\{\\r?\\n)([\\s\\S]*?)(^\\2\\};)`,
    "m",
  );
  let matched = false;
  const updated = flakeText.replace(
    channelPattern,
    (_whole, opening, _indent, body, closing) => {
      matched = true;
      const versionPattern = /^([ \t]*version = ")[^"]*(";)/m;
      if (!versionPattern.test(body)) {
        throw new Error(`missing version entry in ${channel} channel`);
      }
      let nextBody = body.replace(
        versionPattern,
        (_line, prefix, suffix) => `${prefix}${version}${suffix}`,
      );
      for (const [system, hash] of entries) {
        const hashPattern = new RegExp(
          `(^[ \t]*${escapeRegExp(system)} = ")[^"]*(";)`,
          "m",
        );
        if (!hashPattern.test(nextBody)) {
          throw new Error(`missing ${system} hash in ${channel} channel`);
        }
        nextBody = nextBody.replace(
          hashPattern,
          (_line, prefix, suffix) => `${prefix}${hash}${suffix}`,
        );
      }
      return `${opening}${nextBody}${closing}`;
    },
  );
  if (!matched) throw new Error(`could not find ${channel} flake channel`);
  return updated;
}

function runCapture(command, args) {
  const result = spawnSync(command, args, {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return result;
}

export function prefetchUnpackedHash({ url, run = runCapture }) {
  const result = run("nix", [
    "store",
    "prefetch-file",
    "--unpack",
    "--json",
    url,
  ]);
  if (result.status !== 0) {
    throw new Error(
      `failed to prefetch ${url}: ${(result.stderr || "").trim()}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`nix prefetch returned invalid JSON for ${url}`);
  }
  if (!SRI_SHA256.test(parsed.hash ?? "")) {
    throw new Error(
      `nix prefetch returned an invalid SHA256 SRI hash for ${url}`,
    );
  }
  return parsed.hash;
}

function parseArgs(argv) {
  const options = { urls: [], commit: false, push: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--commit" || arg === "--push") {
      options[arg.slice(2)] = true;
      continue;
    }
    if (arg === "--channel" || arg === "--version" || arg === "--url") {
      const value = argv[index + 1];
      if (!value) throw new Error(`${arg} requires a value`);
      index += 1;
      if (arg === "--url") options.urls.push(value);
      else options[arg.slice(2)] = value;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.channel || !options.version || options.urls.length === 0) {
    throw new Error(
      "usage: node scripts/update-flake-pin.mjs --channel <stable|nightly> --version <tag> --url <tarball> [--url <tarball>] [--commit --push]",
    );
  }
  if (options.push && !options.commit) {
    throw new Error("--push requires --commit");
  }
  return options;
}

function runGit(args) {
  const result = runCapture("git", args);
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${(result.stderr || "").trim()}`,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const options = parseArgs(process.argv.slice(2));
  const hashes = {};
  for (const url of options.urls) {
    const system = systemForTarballUrl(url);
    if (hashes[system]) throw new Error(`duplicate tarball for ${system}`);
    const hash = prefetchUnpackedHash({ url });
    hashes[system] = hash;
    console.log(`[update-flake-pin] ${system}: ${hash}`);
  }

  const flakePath = join(rootDir, "flake.nix");
  const before = readFileSync(flakePath, "utf8");
  const after = rewriteFlakePin({
    flakeText: before,
    channel: options.channel,
    version: options.version,
    hashes,
  });
  if (after === before) {
    console.log(`[update-flake-pin] ${options.channel} pin is already current`);
    process.exit(0);
  }

  writeFileSync(flakePath, after, "utf8");
  console.log(`[update-flake-pin] updated ${options.channel} pin in flake.nix`);
  if (options.commit) {
    const subject = `chore(nix): update ${options.channel} flake pin [skip-nightly]`;
    runGit([
      "-c",
      "user.name=github-actions[bot]",
      "-c",
      "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "commit",
      "-m",
      subject,
      "--",
      "flake.nix",
    ]);
    console.log(`[update-flake-pin] committed: ${subject}`);
  }
  if (options.push) {
    runGit(["push", "origin", "HEAD:main"]);
    console.log("[update-flake-pin] pushed main");
  }
}
