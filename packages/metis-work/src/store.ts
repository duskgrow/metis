/**
 * Store location and configuration.
 *
 * Everything the ledger owns lives under `<state-root>/metis/work/<projectKey>/`,
 * never inside the project. Runtime paths come from the user level and the
 * environment only: a project must not be able to redirect the lease log into a
 * repository, where two machines would then fight over one file.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { WorkError } from "./errors.js";
import { projectKey } from "./git.js";
import { parseToml, type TomlRecord, type TomlValue } from "./toml.js";
import type { PolicyMode, StoreConfig, StoreProject } from "./types.js";

export const DEFAULT_CONFIG: StoreConfig = {
  schema: 1,
  areas: [],
  severities: [],
  budget: "enforced",
  writes: "enforced",
  runnerTimeout: 900,
};

export interface StorePaths {
  readonly directory: string;
  readonly items: string;
  readonly receipts: string;
  readonly cycle: string;
  readonly events: string;
  readonly project: string;
  readonly config: string;
}

export function stateHome(): string {
  if (process.env["METIS_STATE_HOME"] !== undefined) {
    return resolve(process.env["METIS_STATE_HOME"]);
  }
  if (process.env["XDG_STATE_HOME"] !== undefined) {
    return resolve(process.env["XDG_STATE_HOME"]);
  }
  if (process.env["LOCALAPPDATA"] !== undefined) {
    return resolve(process.env["LOCALAPPDATA"]);
  }
  return resolve(homedir(), ".local", "state");
}

export function configHome(): string {
  if (process.env["METIS_CONFIG_HOME"] !== undefined) {
    return resolve(process.env["METIS_CONFIG_HOME"]);
  }
  if (process.env["XDG_CONFIG_HOME"] !== undefined) {
    return resolve(process.env["XDG_CONFIG_HOME"]);
  }
  return resolve(homedir(), ".config");
}

export function storeDirectory(projectRoot: string, override?: string): string {
  return join(
    override ?? stateHome(),
    "metis",
    "work",
    projectKey(projectRoot),
  );
}

export function storePaths(
  projectRoot: string,
  override?: string,
): StorePaths {
  const directory = storeDirectory(projectRoot, override);
  return {
    directory,
    items: join(directory, "items"),
    receipts: join(directory, "receipts"),
    cycle: join(directory, "cycle.toml"),
    events: join(directory, "events.jsonl"),
    project: join(directory, "project.toml"),
    config: join(directory, "config.toml"),
  };
}

export function userConfigPath(): string {
  return join(configHome(), "metis", "work.toml");
}

function readRecord(path: string): TomlRecord | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    return parseToml(text);
  } catch (error: unknown) {
    throw new WorkError(
      "work/ledger-invalid",
      `${path}: ${error instanceof Error ? error.message : String(error)}`,
      { file: path },
    );
  }
}

function stringList(
  record: TomlRecord,
  key: string,
  fallback: readonly string[],
  file: string,
): readonly string[] {
  const value = record[key];
  if (value === undefined) return fallback;
  if (
    !Array.isArray(value)
    || value.some((entry) => typeof entry !== "string")
  ) {
    throw new WorkError(
      "work/ledger-invalid",
      `${file}: ${key} must be an array of strings`,
      { file },
    );
  }
  return value as readonly string[];
}

function mode(
  record: TomlRecord,
  key: string,
  fallback: PolicyMode,
  file: string,
): PolicyMode {
  const value = record[key];
  if (value === undefined) return fallback;
  if (value !== "advisory" && value !== "enforced") {
    throw new WorkError(
      "work/ledger-invalid",
      `${file}: ${key} must be advisory or enforced`,
      { file },
    );
  }
  return value;
}

function count(
  record: TomlRecord,
  key: string,
  fallback: number,
  file: string,
): number {
  const value = record[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new WorkError(
      "work/ledger-invalid",
      `${file}: ${key} must be a positive integer`,
      { file },
    );
  }
  return value;
}

function layer(
  base: StoreConfig,
  record: TomlRecord,
  file: string,
): StoreConfig {
  for (const key of Object.keys(record)) {
    if (
      ![
        "schema",
        "areas",
        "severities",
        "budget",
        "writes",
        "runner_timeout",
      ].includes(key)
    ) {
      throw new WorkError(
        "work/ledger-invalid",
        `${file}: unknown key: ${key}`,
        { file },
      );
    }
  }
  if (record["schema"] !== undefined && record["schema"] !== 1) {
    throw new WorkError("work/ledger-invalid", `${file}: schema must be 1`, {
      file,
    });
  }
  const claimsValue = record["claims"];
  if (
    claimsValue !== undefined
    && claimsValue !== "session"
    && claimsValue !== "lease"
    && claimsValue !== "off"
  ) {
    throw new WorkError(
      "work/ledger-invalid",
      `${file}: claims must be session, lease or off`,
      { file },
    );
  }
  return {
    schema: 1,
    areas: stringList(record, "areas", base.areas, file),
    severities: stringList(record, "severities", base.severities, file),
    budget: mode(record, "budget", base.budget, file),
    writes: mode(record, "writes", base.writes, file),
    runnerTimeout: count(
      record,
      "runner_timeout",
      base.runnerTimeout,
      file,
    ),
  };
}

/** Defaults, then the user level, then the project store. */
export function readConfig(
  projectRoot: string,
  override?: string,
): StoreConfig {
  let value = DEFAULT_CONFIG;
  const user = readRecord(userConfigPath());
  if (user !== null) value = layer(value, user, userConfigPath());
  const paths = storePaths(projectRoot, override);
  const project = readRecord(paths.config);
  if (project !== null) value = layer(value, project, paths.config);
  return value;
}

export function readProject(
  projectRoot: string,
  override?: string,
): StoreProject | null {
  const path = storePaths(projectRoot, override).project;
  const record = readRecord(path);
  if (record === null) return null;
  const integration = record["integration"];
  const remote = record["remote"];
  const firstCommit = record["first_commit"];
  const root = record["root"];
  if (typeof root !== "string") {
    throw new WorkError(
      "work/ledger-invalid",
      `${path}: root is required`,
      { file: path },
    );
  }
  return {
    schema: 1,
    root,
    ...(typeof remote === "string" ? { remote } : {}),
    ...(typeof firstCommit === "string" ? { firstCommit } : {}),
    ...(typeof integration === "string" ? { integration } : {}),
  };
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}

function formatRecord(record: Record<string, TomlValue>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") lines.push(`${key} = ${JSON.stringify(value)}`);
    else if (typeof value === "number" || typeof value === "boolean") {
      lines.push(`${key} = ${String(value)}`);
    } else {
      lines.push(
        `${key} = [${value.map((entry) => JSON.stringify(entry)).join(", ")}]`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function writeConfig(
  projectRoot: string,
  config: StoreConfig,
  override?: string,
): void {
  atomicWrite(
    storePaths(projectRoot, override).config,
    formatRecord({
      schema: 1,
      areas: [...config.areas],
      severities: [...config.severities],
      budget: config.budget,
      writes: config.writes,
      runner_timeout: config.runnerTimeout,
    }),
  );
}

export function writeProject(
  projectRoot: string,
  project: StoreProject,
  override?: string,
): void {
  atomicWrite(
    storePaths(projectRoot, override).project,
    formatRecord({
      schema: 1,
      root: project.root,
      ...(project.remote === undefined ? {} : { remote: project.remote }),
      ...(project.firstCommit === undefined
        ? {}
        : { first_commit: project.firstCommit }),
      ...(project.integration === undefined
        ? {}
        : { integration: project.integration }),
    }),
  );
}

/** Create the store skeleton. Idempotent; never overwrites an existing store. */
export function ensureStore(
  projectRoot: string,
  options: { storeRoot?: string; integration?: string } = {},
): StorePaths {
  const paths = storePaths(projectRoot, options.storeRoot);
  mkdirSync(paths.items, { recursive: true });
  mkdirSync(paths.receipts, { recursive: true });
  if (readProject(projectRoot, options.storeRoot) === null) {
    writeProject(
      projectRoot,
      {
        schema: 1,
        root: resolve(projectRoot),
        ...(options.integration === undefined
          ? {}
          : { integration: options.integration }),
      },
      options.storeRoot,
    );
  }
  if (readRecord(paths.config) === null) {
    writeConfig(projectRoot, DEFAULT_CONFIG, options.storeRoot);
  }
  return paths;
}
