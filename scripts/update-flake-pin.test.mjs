import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  flakePinCommitSubject,
  planFlakePinPullRequest,
  prefetchUnpackedHash,
  rewriteFlakePin,
  systemForTarballUrl,
} from "./update-flake-pin.mjs";

const oldLinuxHash = `sha256-${"A".repeat(43)}=`;
const oldDarwinHash = `sha256-${"B".repeat(43)}=`;
const newLinuxHash = `sha256-${"C".repeat(43)}=`;
const newDarwinHash = `sha256-${"D".repeat(43)}=`;
const flake = `{
  outputs = { self }: let
    metisHostChannels = {
      stable = {
        version = "v0.1.0";
        hash = {
          x86_64-linux = "${oldLinuxHash}";
          aarch64-darwin = "${oldDarwinHash}";
        };
      };
      nightly = {
        version = "v0.1.0-nightly.20261215";
        hash = {
          x86_64-linux = "${oldLinuxHash}";
          aarch64-darwin = "${oldDarwinHash}";
        };
      };
    };
  in {
    owner = "duskgrow";
    repo = "metis";
  };
}
`;

describe("update-flake-pin", () => {
  it("maps published tarball URLs to their Nix systems", () => {
    const base = "https://github.com/duskgrow/metis/releases/download/v0.1.0";
    assert.equal(
      systemForTarballUrl(`${base}/metis-host-linux-x64.tar.gz`),
      "x86_64-linux",
    );
    assert.equal(
      systemForTarballUrl(`${base}/metis-host-darwin-arm64.tar.gz`),
      "aarch64-darwin",
    );
    assert.throws(
      () => systemForTarballUrl(`${base}/metis-host-win32-x64.tar.gz`),
      /cannot infer Nix system/,
    );
  });

  it("rewrites only the selected channel and supplied system hashes", () => {
    const updated = rewriteFlakePin({
      flakeText: flake,
      channel: "nightly",
      version: "v0.1.0-nightly.20261216",
      hashes: {
        "x86_64-linux": newLinuxHash,
        "aarch64-darwin": newDarwinHash,
      },
    });
    assert.equal(
      updated,
      flake
        .replace(
          'version = "v0.1.0-nightly.20261215"',
          'version = "v0.1.0-nightly.20261216"',
        )
        .replace(
          `nightly = {\n        version = "v0.1.0-nightly.20261216";\n        hash = {\n          x86_64-linux = "${oldLinuxHash}";\n          aarch64-darwin = "${oldDarwinHash}";`,
          `nightly = {\n        version = "v0.1.0-nightly.20261216";\n        hash = {\n          x86_64-linux = "${newLinuxHash}";\n          aarch64-darwin = "${newDarwinHash}";`,
        ),
    );
    assert.match(updated, /owner = "duskgrow"/);
    assert.match(updated, /repo = "metis"/);
  });

  it("supports a single-system update and is idempotent", () => {
    const options = {
      flakeText: flake,
      channel: "stable",
      version: "v0.2.0",
      hashes: { "x86_64-linux": newLinuxHash },
    };
    const updated = rewriteFlakePin(options);
    assert.match(updated, /version = "v0.2.0"/);
    assert.match(
      updated,
      new RegExp(`x86_64-linux = "${newLinuxHash.replaceAll("+", "\\+")}"`),
    );
    assert.equal(
      rewriteFlakePin({ ...options, flakeText: updated }),
      updated,
    );
  });

  it("rejects malformed pins instead of writing invalid Nix", () => {
    assert.throws(
      () =>
        rewriteFlakePin({
          flakeText: flake,
          channel: "nightly",
          version: "v0.1.0-nightly.20261216",
          hashes: { "x86_64-linux": "not-an-sri-hash" },
        }),
      /invalid unpacked-tree SHA256 SRI hash/,
    );
    assert.throws(
      () =>
        rewriteFlakePin({
          flakeText: flake,
          channel: "other",
          version: "v0.1.0",
          hashes: { "x86_64-linux": newLinuxHash },
        }),
      /unsupported flake channel/,
    );
  });

  it("plans a squash-merged PR that carries the skip-nightly marker", () => {
    const plan = planFlakePinPullRequest({
      channel: "nightly",
      version: "v0.1.0-nightly.20261215.a19b0ed.42.1",
      branch: "chore/nix-nightly-pin-123-1",
    });
    assert.equal(
      plan.subject,
      "chore(nix): update nightly flake pin [skip-nightly]",
    );
    assert.equal(plan.subject, flakePinCommitSubject("nightly"));
    assert.match(plan.body, /v0\.1\.0-nightly\.20261215\.a19b0ed\.42\.1/);
    assert.match(plan.body, /\[skip-nightly\]/);
    assert.deepEqual(plan.create.slice(0, 8), [
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      "chore/nix-nightly-pin-123-1",
      "--title",
      plan.subject,
    ]);
    assert.ok(plan.create.includes("--body"));
    assert.deepEqual(plan.merge, [
      "pr",
      "merge",
      "chore/nix-nightly-pin-123-1",
      "--squash",
      "--subject",
      plan.subject,
    ]);
    assert.throws(
      () =>
        planFlakePinPullRequest({
          channel: "nightly",
          version: "v0.1.0-nightly.20261215.a19b0ed.42.1",
          branch: "",
        }),
      /invalid branch name/,
    );
  });

  it("uses nix store prefetch-file with --unpack and parses its JSON", () => {
    const url = "https://example.com/metis-host-linux-x64.tar.gz";
    let invocation;
    const hash = prefetchUnpackedHash({
      url,
      run: (command, args) => {
        invocation = { command, args };
        return {
          status: 0,
          stdout: JSON.stringify({ hash: newLinuxHash }),
          stderr: "",
        };
      },
    });
    assert.equal(hash, newLinuxHash);
    assert.deepEqual(invocation, {
      command: "nix",
      args: ["store", "prefetch-file", "--unpack", "--json", url],
    });
  });
});
