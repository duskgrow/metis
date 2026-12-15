import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const DEFAULT_ASSET_DIR = join(rootDir, "dist", "release");
const SHA_SUMS_FILE = "SHA256SUMS";

export function sha256Of(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** Deterministic checksum entries (sorted by file name) for release assets. */
export function computeAssetChecksums({
  filePaths,
  readFile = readFileSync,
  fileNameOf = basename,
}) {
  return [...filePaths].sort().map((filePath) => {
    const name = fileNameOf(filePath);
    return { filePath, name, sha256: sha256Of(readFile(filePath)) };
  });
}

/** Render `<sha256>  <name>` lines, the format `sha256sum -c` verifies. */
export function renderSha256Sums(entries) {
  return `${entries.map((entry) => `${entry.sha256}  ${entry.name}`).join("\n")}\n`;
}

export function validateReleaseTag(tag) {
  return /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(tag);
}

/** Sorted `*.tar.gz` files directly inside an asset directory. */
export function listArchiveAssets(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".tar.gz"))
    .map((name) => join(dir, name))
    .sort();
}

/**
 * Plan the `gh release` invocation.
 * - Nightly uploads are immutable and never use `--clobber`.
 * - The release is created with `--target` (nightly, tag does not exist yet)
 *   or `--verify-tag` (stable, tag pushed via git).
 */
export function planReleaseCommands({ tag, target, notes, isNightly }) {
  const createArgs = ["release", "create", tag];
  if (target) {
    createArgs.push("--target", target);
  } else {
    createArgs.push("--verify-tag");
  }
  if (isNightly) createArgs.push("--prerelease");
  createArgs.push("--title", tag);
  if (notes) {
    createArgs.push("--notes", notes);
  } else if (!isNightly) {
    createArgs.push("--generate-notes");
  }
  return {
    existsCheck: ["release", "view", tag],
    targetCheck: [
      "release",
      "view",
      tag,
      "--json",
      "targetCommitish",
      "--jq",
      ".targetCommitish",
    ],
    create: createArgs,
    upload: (assetPaths) => [
      "release",
      "upload",
      tag,
      ...(!isNightly ? ["--clobber"] : []),
      ...assetPaths,
    ],
  };
}

/**
 * An existing nightly tag must never be mutated. Re-running the same target is
 * an idempotent skip; a different target means a tag collision and is refused.
 */
export function planExistingNightlyRelease({ tag, target, existingTarget }) {
  const sameTarget = existingTarget.toLowerCase() === target.toLowerCase();
  if (sameTarget) return { action: "skip", commands: [] };
  throw new Error(
    `[publish-release] ${tag} already targets ${existingTarget || "<unknown>"}, not ${target}; nightly releases are immutable`,
  );
}

function runGh(args, { allowFailure = false } = {}) {
  const res = spawnSync("gh", args, { stdio: "inherit" });
  if (res.error) throw res.error;
  if (!allowFailure && res.status !== 0) {
    throw new Error(`gh ${args.join(" ")} failed (status ${res.status})`);
  }
  return res.status;
}

function runGhCapture(args) {
  const res = spawnSync("gh", args, { encoding: "utf8" });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `gh ${args.join(" ")} failed: ${(res.stderr || "").trim()}`,
    );
  }
  return res.stdout.trim();
}

function getArg(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const assetDir = resolve(getArg(argv, "--dir") ?? DEFAULT_ASSET_DIR);
  const tag = getArg(argv, "--tag") ?? process.env.METIS_RELEASE_TAG;
  const target = getArg(argv, "--target");
  const notes = getArg(argv, "--notes");

  if (!tag) {
    console.error("[publish-release] missing --tag (or METIS_RELEASE_TAG)");
    process.exit(1);
  }
  if (!validateReleaseTag(tag)) {
    console.error(`[publish-release] invalid release tag \`${tag}\``);
    process.exit(1);
  }

  const isNightly = tag.includes("nightly");
  if (isNightly && (!target || !/^[0-9a-f]{40}$/i.test(target))) {
    console.error(
      "[publish-release] nightly releases require --target <full commit SHA>",
    );
    process.exit(1);
  }
  if (argv.includes("--force") || process.env.METIS_RELEASE_FORCE === "1") {
    console.error(
      "[publish-release] nightly releases are immutable; --force is no longer supported",
    );
    process.exit(1);
  }

  const assetPaths = listArchiveAssets(assetDir);
  if (assetPaths.length === 0) {
    console.error(`[publish-release] no *.tar.gz assets found in ${assetDir}`);
    process.exit(1);
  }

  const checksumsPath = join(assetDir, SHA_SUMS_FILE);
  const checksumsContent = renderSha256Sums(
    computeAssetChecksums({ filePaths: assetPaths }),
  );
  if (dryRun) {
    console.log(`[publish-release] would write ${checksumsPath}`);
  } else {
    writeFileSync(checksumsPath, checksumsContent, "utf8");
    console.log(`[publish-release] wrote ${checksumsPath}`);
  }

  const uploadPaths = [...assetPaths, checksumsPath];
  const plan = planReleaseCommands({
    tag,
    target,
    notes,
    isNightly,
  });

  if (dryRun) {
    console.log(
      `[publish-release] would run: gh ${plan.existsCheck.join(" ")}`,
    );
    console.log(
      `[publish-release] release missing -> gh ${[...plan.create, ...uploadPaths].join(" ")}`,
    );
    if (isNightly) {
      console.log(
        "[publish-release] existing release with matching target -> skip; different target -> refuse (immutable)",
      );
    } else {
      console.log(
        `[publish-release] release exists  -> gh ${plan.upload(uploadPaths).join(" ")}`,
      );
    }
    for (const entry of computeAssetChecksums({ filePaths: assetPaths })) {
      console.log(`[publish-release]   ${entry.sha256}  ${entry.name}`);
    }
    process.exit(0);
  }

  if (runGh(plan.existsCheck, { allowFailure: true }) === 0) {
    if (!isNightly) {
      runGh(plan.upload(uploadPaths));
    } else {
      const existingTarget = runGhCapture(plan.targetCheck);
      const existingPlan = planExistingNightlyRelease({
        tag,
        target,
        existingTarget,
      });
      if (existingPlan.action === "skip") {
        console.log(
          `[publish-release] ${tag} already targets ${target}; skipping immutable nightly`,
        );
        process.exit(0);
      }
    }
  } else {
    runGh([...plan.create, ...uploadPaths]);
  }
}
