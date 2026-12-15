import { appendFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
export const SKIP_NIGHTLY_MARKER = "[skip-nightly]";

/**
 * Immutable nightly version derived from the UTC date, source commit, and
 * workflow build id, e.g. base `0.1.0` -> `0.1.0-nightly.20261215.a19b0ed.42.1`.
 * The source commit and build id are known before the build starts, so the
 * version never depends on the later flake-pin commit. The clock is injectable
 * for deterministic tests.
 */
export function computeNightlyVersion({ baseVersion, now = new Date(), sha, buildId }) {
  if (!/^[0-9a-f]{40}$/i.test(sha ?? "")) {
    throw new Error(`invalid source commit SHA for nightly version: ${sha ?? ""}`);
  }
  if (!/^[0-9A-Za-z][0-9A-Za-z.-]*$/.test(buildId ?? "")) {
    throw new Error(`invalid nightly build id: ${buildId ?? ""}`);
  }
  const date = now.toISOString().slice(0, 10).replaceAll("-", "");
  return `${baseVersion}-nightly.${date}.${sha.slice(0, 7).toLowerCase()}.${buildId}`;
}

/**
 * Decide whether main has new commits since the latest nightly release.
 * The latest nightly release is discovered via the GitHub Releases API and
 * compared by timestamp: publish only when the newest commit on main without
 * the skip marker is newer than that release (or no nightly release exists).
 * Versions are immutable; forcing a build creates a new tag instead of
 * replacing an existing release's assets.
 */
export function decideNightlyBuild({
  latestMainCommitIso,
  latestNightlyReleaseIso,
}) {
  if (!latestNightlyReleaseIso) {
    return { shouldPublish: true, reason: "no nightly release yet" };
  }
  if (!latestMainCommitIso) {
    return {
      shouldPublish: false,
      reason: `no commits without ${SKIP_NIGHTLY_MARKER}`,
    };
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
      reason: "main has new work newer than the latest nightly release",
    };
  }
  return {
    shouldPublish: false,
    reason: "no new work on main since the latest nightly release",
  };
}

function runCapture(command, args, opts = {}) {
  const res = spawnSync(command, args, { encoding: "utf8", ...opts });
  if (res.error) throw res.error;
  return res;
}

export function parseMainCommitLog(output) {
  return output.split("\x1e").flatMap((record) => {
    const value = record.trim();
    if (!value) return [];
    const separator = value.indexOf("\x1f");
    if (separator < 0) throw new Error("malformed git log record");
    return [
      {
        committedAt: value.slice(0, separator).trim(),
        message: value.slice(separator + 1).trim(),
      },
    ];
  });
}

export function decideNightlyBuildFromCommits({
  commits,
  latestNightlyReleaseIso,
}) {
  const latestWorkCommit = commits.find(
    (commit) => !commit.message.includes(SKIP_NIGHTLY_MARKER),
  );
  return decideNightlyBuild({
    latestMainCommitIso: latestWorkCommit?.committedAt ?? "",
    latestNightlyReleaseIso,
  });
}

export function readMainCommits({ run = runCapture, cwd = rootDir } = {}) {
  // Unit separators keep multiline commit bodies intact; record separators
  // delimit commits. The newest non-marker commit drives the publish decision.
  const res = run("git", ["log", "--format=%cI%x1f%B%x1e", "HEAD"], { cwd });
  if (res.status !== 0) {
    throw new Error(
      `failed to read main history: ${(res.stderr || "").trim()}`,
    );
  }
  return parseMainCommitLog(res.stdout);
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

  // Local/CI stub hooks keep the full pipeline dry-runnable without network access.
  const stubbedCommitIso = process.env.METIS_DRY_COMMIT_ISO;
  const stubbedReleaseIso = process.env.METIS_DRY_RELEASE_ISO;
  const mainCommits =
    stubbedCommitIso !== undefined
      ? [{ committedAt: stubbedCommitIso, message: "" }]
      : readMainCommits();
  const latestMainCommitIso =
    mainCommits.find((commit) => !commit.message.includes(SKIP_NIGHTLY_MARKER))
      ?.committedAt ?? "";
  const mainSha = process.env.METIS_DRY_COMMIT_SHA ?? readLatestMainCommitSha();
  const buildId =
    process.env.METIS_NIGHTLY_BUILD_ID ??
    (process.env.GITHUB_RUN_NUMBER
      ? `${process.env.GITHUB_RUN_NUMBER}.${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`
      : "0");
  const version = computeNightlyVersion({
    baseVersion,
    sha: mainSha,
    buildId,
  });
  const tag = `v${version}`;
  const latestNightlyReleaseIso =
    stubbedReleaseIso ??
    readLatestNightlyReleaseIso(process.env.GITHUB_REPOSITORY ?? "");
  const decision = forced
    ? { shouldPublish: true, reason: "forced via METIS_NIGHTLY_FORCE=1" }
    : decideNightlyBuildFromCommits({
        commits: mainCommits,
        latestNightlyReleaseIso,
      });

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
