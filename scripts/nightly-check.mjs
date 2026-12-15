import { appendFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = fileURLToPath(new URL("..", import.meta.url));

/**
 * Date-suffixed nightly version, e.g. base `0.1.0` -> `0.1.0-nightly.20261215`
 * (UTC date of the build). The clock is injectable for deterministic tests.
 */
export function computeNightlyVersion({ baseVersion, now = new Date() }) {
  const date = now.toISOString().slice(0, 10).replaceAll("-", "");
  return `${baseVersion}-nightly.${date}`;
}

/**
 * Decide whether main has new commits since the latest nightly release.
 * The latest nightly release is discovered via the GitHub Releases API and
 * compared by timestamp: publish only when the newest commit on main is newer
 * than that release (or no nightly release exists yet).
 */
export function decideNightlyBuild({
  latestMainCommitIso,
  latestNightlyReleaseIso,
}) {
  if (!latestNightlyReleaseIso) {
    return { shouldPublish: true, reason: "no nightly release yet" };
  }
  const commitTime = Date.parse(latestMainCommitIso);
  const releaseTime = Date.parse(latestNightlyReleaseIso);
  if (Number.isNaN(commitTime)) {
    throw new Error(`invalid main commit timestamp: ${latestMainCommitIso}`);
  }
  if (Number.isNaN(releaseTime)) {
    throw new Error(
      `invalid nightly release timestamp: ${latestNightlyReleaseIso}`,
    );
  }
  if (commitTime > releaseTime) {
    return {
      shouldPublish: true,
      reason: "main has commits newer than the latest nightly release",
    };
  }
  return {
    shouldPublish: false,
    reason: "no commits on main since the latest nightly release",
  };
}

function runCapture(command, args, opts = {}) {
  const res = spawnSync(command, args, { encoding: "utf8", ...opts });
  if (res.error) throw res.error;
  return res;
}

function readLatestMainCommitIso() {
  // The workflow checks out main explicitly; the matching SHA output pins all
  // subsequent build and publish checkouts to this same commit.
  const res = runCapture("git", ["log", "-1", "--format=%cI", "HEAD"], {
    cwd: rootDir,
  });
  if (res.status !== 0) {
    throw new Error(`failed to read HEAD commit: ${(res.stderr || "").trim()}`);
  }
  return res.stdout.trim();
}

function readLatestMainCommitSha() {
  const res = runCapture("git", ["rev-parse", "HEAD"], { cwd: rootDir });
  if (res.status !== 0) {
    throw new Error(`failed to read HEAD SHA: ${(res.stderr || "").trim()}`);
  }
  const sha = res.stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error(`invalid HEAD commit SHA: ${sha}`);
  }
  return sha;
}

function readLatestNightlyReleaseIso(repo) {
  const jq =
    '[.[] | select(.tag_name | test("nightly"; "i"))][0].created_at // ""';
  const res = runCapture("gh", ["api", `repos/${repo}/releases`, "--jq", jq]);
  if (res.status !== 0) {
    throw new Error(
      `failed to query GitHub releases: ${(res.stderr || "").trim()}`,
    );
  }
  return res.stdout.trim();
}

function appendGithubOutput(name, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;
  if (/[\r\n]/.test(value)) {
    throw new Error(`nightly output \`${name}\` must not contain newlines`);
  }
  appendFileSync(outputFile, `${name}=${value}\n`, "utf8");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");
  const forced = process.env.METIS_NIGHTLY_FORCE === "1";

  const baseVersion = JSON.parse(
    readFileSync(join(rootDir, "package.json"), "utf8"),
  ).version;
  const version = computeNightlyVersion({ baseVersion });
  const tag = `v${version}`;

  // Local/CI stub hooks keep the full pipeline dry-runnable without network access.
  const stubbedCommitIso = process.env.METIS_DRY_COMMIT_ISO;
  const stubbedReleaseIso = process.env.METIS_DRY_RELEASE_ISO;
  const latestMainCommitIso = stubbedCommitIso ?? readLatestMainCommitIso();
  const mainSha = process.env.METIS_DRY_COMMIT_SHA ?? readLatestMainCommitSha();
  const latestNightlyReleaseIso =
    stubbedReleaseIso ??
    readLatestNightlyReleaseIso(process.env.GITHUB_REPOSITORY ?? "");
  const decision = forced
    ? { shouldPublish: true, reason: "forced via METIS_NIGHTLY_FORCE=1" }
    : decideNightlyBuild({ latestMainCommitIso, latestNightlyReleaseIso });

  console.log(
    `[nightly-check] latest main commit   : ${mainSha} (${latestMainCommitIso || "<none>"})`,
  );
  console.log(
    `[nightly-check] latest nightly release: ${latestNightlyReleaseIso || "<none>"}`,
  );
  console.log(`[nightly-check] decision              : ${decision.reason}`);
  console.log(`[nightly-check] version              : ${version} (tag ${tag})`);

  if (!dryRun) {
    appendGithubOutput("should_publish", String(decision.shouldPublish));
    appendGithubOutput("sha", mainSha);
    appendGithubOutput("version", version);
    appendGithubOutput("tag", tag);
  }
}
