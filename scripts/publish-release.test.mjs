import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeAssetChecksums,
  planExistingNightlyRelease,
  planReleaseCommands,
  renderSha256Sums,
  sha256Of,
  validateReleaseTag,
} from "./publish-release.mjs";

describe("publish-release", () => {
  it("computes sha256 digests (known vector)", () => {
    // sha256("abc") — RFC 6234 test vector.
    assert.equal(
      sha256Of(Buffer.from("abc", "utf8")),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("computes deterministic checksums sorted by asset name", () => {
    const fakeFiles = {
      "dist/release/metis-host-win32-x64.tar.gz": Buffer.from("win"),
      "dist/release/metis-host-linux-x64.tar.gz": Buffer.from("linux"),
    };
    const entries = computeAssetChecksums({
      filePaths: Object.keys(fakeFiles),
      readFile: (p) => fakeFiles[p],
      fileNameOf: (p) => p.split("/").pop(),
    });
    assert.deepEqual(
      entries.map((e) => e.name),
      ["metis-host-linux-x64.tar.gz", "metis-host-win32-x64.tar.gz"],
    );
    assert.equal(entries[0].sha256, sha256Of(Buffer.from("linux")));
    assert.equal(
      renderSha256Sums(entries),
      [
        `${sha256Of(Buffer.from("linux"))}  metis-host-linux-x64.tar.gz`,
        `${sha256Of(Buffer.from("win"))}  metis-host-win32-x64.tar.gz`,
        "",
      ].join("\n"),
    );
  });

  it("accepts only well-formed release tags", () => {
    assert.equal(validateReleaseTag("v0.1.0"), true);
    assert.equal(validateReleaseTag("v0.1.0-nightly.20261215"), true);
    assert.equal(validateReleaseTag("v0.1.0-nightly.20261215.a19b0ed.42.1"), true);
    for (const bad of ["0.1.0", "v0.1", "main", "v0.1.0; rm -rf /"]) {
      assert.equal(validateReleaseTag(bad), false);
    }
  });

  it("plans stable releases and immutable SHA-pinned prerelease nightlies", () => {
    const stable = planReleaseCommands({ tag: "v0.1.0", isNightly: false });
    assert.deepEqual(stable.existsCheck, ["release", "view", "v0.1.0"]);
    assert.ok(stable.create.includes("--verify-tag"));
    assert.ok(stable.create.includes("--generate-notes"));
    assert.ok(!stable.create.includes("--target"));
    assert.ok(!stable.create.includes("--prerelease"));
    assert.deepEqual(stable.upload(["a.tar.gz"]), [
      "release",
      "upload",
      "v0.1.0",
      "--clobber",
      "a.tar.gz",
    ]);

    const target = "a".repeat(40);
    const nightly = planReleaseCommands({
      tag: "v0.1.0-nightly.20261215.a19b0ed.42.1",
      target,
      notes: "Nightly build",
      isNightly: true,
    });
    assert.deepEqual(nightly.create.slice(0, 5), [
      "release",
      "create",
      "v0.1.0-nightly.20261215.a19b0ed.42.1",
      "--target",
      target,
    ]);
    assert.ok(nightly.create.includes("--prerelease"));
    assert.ok(nightly.create.includes("--notes"));
    assert.ok(!nightly.create.includes("--generate-notes"));
    assert.deepEqual(nightly.upload(["a.tar.gz", "SHA256SUMS"]), [
      "release",
      "upload",
      "v0.1.0-nightly.20261215.a19b0ed.42.1",
      "a.tar.gz",
      "SHA256SUMS",
    ]);
    assert.ok(!nightly.upload(["a.tar.gz"]).includes("--clobber"));
    assert.deepEqual(nightly.targetCheck, [
      "release",
      "view",
      "v0.1.0-nightly.20261215.a19b0ed.42.1",
      "--json",
      "targetCommitish",
      "--jq",
      ".targetCommitish",
    ]);
  });

  const tag = "v0.1.0-nightly.20261215.a19b0ed.42.1";
  const target = "a".repeat(40);
  const otherTarget = "b".repeat(40);

  it("skips an existing same-SHA nightly without mutating its assets", () => {
    assert.deepEqual(
      planExistingNightlyRelease({
        tag,
        target,
        existingTarget: target,
      }),
      { action: "skip", commands: [] },
    );
  });

  it("refuses a tag collision on a different commit instead of replacing assets", () => {
    assert.throws(
      () =>
        planExistingNightlyRelease({
          tag,
          target: otherTarget,
          existingTarget: target,
        }),
      /nightly releases are immutable/,
    );
  });
});
