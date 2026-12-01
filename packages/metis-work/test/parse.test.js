import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { decideWork, formatItem, parseItemText, readItem, storePaths, writeItem } from "../lib/index.js";

process.env["METIS_CONFIG_HOME"] = mkdtempSync(
  join(tmpdir(), "metis-work-parse-config-"),
);

function root() {
  return mkdtempSync(join(tmpdir(), "metis-work-parse-"));
}

function store() {
  return mkdtempSync(join(tmpdir(), "metis-work-parse-store-"));
}

function item(overrides = {}) {
  return {
    schema: 1,
    id: "A-1",
    title: "first",
    area: "harness",
    severity: "P1",
    decision: "proposed",
    owner: "loon",
    opened: "2026-12-01",
    exit: "works",
    check: { kind: "file", path: "proof.txt" },
    evidence: ["README.md"],
    writes: ["src"],
    invalidates: ["src"],
    dependsOn: [],
    ...overrides,
  };
}

test("item files round-trip through the strict TOML subset", () => {
  const text = formatItem(item());
  const parsed = parseItemText(text, "A-1.toml");
  assert.equal(parsed.id, "A-1");
  assert.equal(parsed.decision, "proposed");
  assert.deepEqual(parsed.evidence, ["README.md"]);
  assert.deepEqual(parsed.writes, ["src"]);
  assert.deepEqual(parsed.invalidates, ["src"]);
  assert.deepEqual(parsed.dependsOn, []);
  assert.equal(parsed.check.kind, "file");
});

test("invalidates defaults to writes and an empty write set is allowed", () => {
  const text = `schema = 1
id = "B-1"
title = "docs"
area = "process"
decision = "proposed"
owner = "loon"
opened = "2026-12-01"
evidence = []
writes = []
depends_on = []
`;
  const parsed = parseItemText(text, "B-1.toml");
  assert.deepEqual(parsed.writes, []);
  assert.deepEqual(parsed.invalidates, []);
});

test("wrapped arrays, comments and trailing commas parse", () => {
  const text = `# comment
schema = 1
id = "B-1"
title = "wrapped"
area = "harness"
decision = "proposed"
owner = "loon"
opened = "2026-12-01"
evidence = [
  "a.rs", # first
  "b.rs",
]
writes = ["src"]
depends_on = []
`;
  const parsed = parseItemText(text, "B-1.toml");
  assert.deepEqual(parsed.evidence, ["a.rs", "b.rs"]);
  assert.deepEqual(parsed.invalidates, ["src"]);
});

test("unknown keys and invalid decisions fail closed", () => {
  assert.throws(
    () => parseItemText(`schema = 1\nid = "A-1"\nwat = 1\n`, "A-1.toml"),
    /unknown key/,
  );
  assert.throws(
    () =>
      parseItemText(
        `schema = 1
id = "A-1"
title = "x"
area = "harness"
decision = "done"
owner = "loon"
opened = "2026-12-01"
evidence = []
writes = []
depends_on = []
`,
        "A-1.toml",
      ),
    /invalid decision/,
  );
});

test("decision edits preserve comments, ordering and CRLF", () => {
  const target = root();
  const state = store();
  try {
    const paths = storePaths(target, state);
    mkdirSync(paths.items, { recursive: true });
    const crlf = [
      "# keep me",
      "schema = 1",
      "id = \"A-1\"",
      "title = \"first\"",
      "area = \"harness\"",
      "decision = \"proposed\"",
      "owner = \"loon\"",
      "opened = \"2026-12-01\"",
      "exit = \"works\"",
      "check_kind = \"file\"",
      "check_path = \"proof.txt\"",
      "evidence = [\"README.md\"]",
      "writes = []",
      "depends_on = []",
      "",
    ].join("\r\n");
    writeFileSync(join(paths.items, "A-1.toml"), crlf);
    decideWork(target, "A-1", "accepted", undefined, { storeRoot: state });
    const next = readFileSync(join(paths.items, "A-1.toml"), "utf8");
    assert.match(next, /# keep me/);
    assert.match(next, /decision = "accepted"/);
    assert.match(next, /decided_at = "\d{4}-\d{2}-\d{2}"/);
    assert.equal((next.match(/\r\n/g) ?? []).length, 15);
    assert.equal((next.match(/(?<!\r)\n/g) ?? []).length, 0);
  } finally {
    rmSync(target, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("writeItem and readItem use one store file per item", () => {
  const target = root();
  const state = store();
  try {
    writeItem(target, item({ id: "A-2" }), state);
    assert.equal(readItem(target, "A-2", state)?.id, "A-2");
    assert.equal(readItem(target, "missing", state), null);
  } finally {
    rmSync(target, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});
