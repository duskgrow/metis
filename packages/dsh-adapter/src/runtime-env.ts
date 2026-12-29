import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Environment variables that could leak host DSH state/sessions or runtime binaries
 * into a Metis process when launched from another DSH terminal or host environment.
 */
export const LEAKED_DSH_ENV_KEYS = [
  "DSH_HOME",
  "DSH_AGENTS_HOME",
  "DSH_PROFILE",
  "DSH_PROFILE_DIR",
  "DSH_SESSION_ID",
  "DSH_WEB_URL",
  "DSH_DATA_DIR",
  "DSH_CONFIG_DIR",
  "DSH_CACHE_DIR",
  "DSH_STATE_DIR",
  "DSH_NODE_EXECUTABLE",
  "DSH_INSTALL_DIR",
  "DSH_SHELL",
] as const;

/** Resolve Metis single state root (`METIS_HOME`, defaulting to `~/.metis`). */
export function resolveMetisHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.METIS_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), ".metis");
}

/** Resolve isolated underlying host runtime home under `METIS_HOME/host`. */
export function resolveMetisHostHome(metisHome: string): string {
  return join(resolve(metisHome), "host");
}

/** Resolve isolated agent configuration root under `METIS_HOME/agents`. */
export function resolveMetisAgentsHome(metisHome: string): string {
  return join(resolve(metisHome), "agents");
}

/** Resolve Metis default workspace directory under `METIS_HOME/workspace`. */
export function resolveMetisDefaultWorkspaceDir(metisHome: string): string {
  return join(resolve(metisHome), "workspace");
}

/** Resolve the private runtime temp directory under `METIS_HOME/tmp`. */
export function resolveMetisTempDir(metisHome: string): string {
  return join(resolve(metisHome), "tmp");
}

/** Resolve Metis managed Git worktrees root under `METIS_HOME/worktrees`. */
export function resolveMetisWorktreesDir(metisHome: string): string {
  return join(resolve(metisHome), "worktrees");
}

function resolveMetisRoot(metisHome?: string): string {
  return metisHome?.trim() ? resolve(metisHome.trim()) : resolveMetisHome();
}

/** Resolve Metis persisted ACP sessions root under `METIS_HOME/acp-sessions`. */
export function resolveMetisAcpSessionsDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "acp-sessions");
}

/** Resolve Metis isolated ACP working directories root under `METIS_HOME/acp-cwd`. */
export function resolveMetisAcpCwdDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "acp-cwd");
}

/** Resolve Metis role definitions root under `METIS_HOME/roles`. */
export function resolveMetisRolesDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "roles");
}

/** Resolve Metis ACP overlay configuration root under `METIS_HOME/acp-overlay`. */
export function resolveMetisAcpOverlayDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "acp-overlay");
}

/** Resolve Metis Agy runtime policy directory under `METIS_HOME/runtime/agy-policies`. */
export function resolveMetisAgyPoliciesDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "runtime", "agy-policies");
}

/** Resolve Metis host configuration directory under `METIS_HOME/host`. */
export function resolveMetisHostConfigDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "host");
}

/** Resolve Metis environment settings file under `METIS_HOME/host/env-settings.json`. */
export function resolveMetisEnvSettingsPath(metisHome?: string): string {
  return join(resolveMetisHostConfigDir(metisHome), "env-settings.json");
}

/** Resolve Metis fast-model configuration file under `METIS_HOME/host/fast-model.json`. */
export function resolveMetisFastModelConfigPath(metisHome?: string): string {
  return join(resolveMetisHostConfigDir(metisHome), "fast-model.json");
}

/** Resolve Metis host default-model configuration file under `METIS_HOME/host/default-model.json`. */
export function resolveMetisDefaultModelConfigPath(metisHome?: string): string {
  return join(resolveMetisHostConfigDir(metisHome), "default-model.json");
}

/** Resolve Metis managed terminal temp directory under `METIS_HOME/tmp/terminal`. */
export function resolveMetisTerminalTmpDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "tmp", "terminal");
}

/** Resolve Metis artifacts directory under `METIS_HOME/artifacts`. */
export function resolveMetisArtifactsDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "artifacts");
}

/** Resolve Metis isolated read-only sidecar directory under `METIS_HOME/work/sidecar`. */
export function resolveMetisWorkSidecarDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "work", "sidecar");
}

/** Resolve Metis fallback scratch directory for zero-workspace Work items under `METIS_HOME/work/scratch`. */
export function resolveMetisWorkScratchDir(metisHome?: string): string {
  return join(resolveMetisRoot(metisHome), "work", "scratch");
}

function canonicalizePathForCompare(target: string): string {
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normalizePathCaseForCompare(target: string): string {
  return process.platform === "win32" ? target.toLowerCase() : target;
}

function isPathEqualOrInside(rootPath: string, candidatePath: string): boolean {
  const rootCmp = normalizePathCaseForCompare(canonicalizePathForCompare(rootPath));
  const candCmp = normalizePathCaseForCompare(canonicalizePathForCompare(candidatePath));
  if (rootCmp === candCmp) return true;
  const rel = relative(rootCmp, candCmp);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

function normalizePortableSlashes(candidatePath: string): string {
  const raw = candidatePath.trim().replace(/\\/g, "/");
  if (!raw) return "";
  let prefix = "";
  let rest = raw;
  const driveMatch = /^([a-zA-Z]:)(\/|$)/.exec(raw);
  if (driveMatch) {
    prefix = `${driveMatch[1]}${driveMatch[2] ? "/" : ""}`;
    rest = raw.slice(prefix.length);
  } else if (raw.startsWith("//")) {
    const uncMatch = /^(\/\/[^/]+\/[^/]+)(\/|$)/.exec(raw);
    if (uncMatch) {
      prefix = `${uncMatch[1]}${uncMatch[2] ? "/" : ""}`;
      rest = raw.slice(prefix.length);
    } else {
      prefix = "//";
      rest = raw.slice(2);
    }
  } else if (raw.startsWith("/")) {
    prefix = "/";
    rest = raw.slice(1);
  }

  const resolved: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") {
        resolved.pop();
      } else if (!prefix) {
        resolved.push("..");
      }
      continue;
    }
    resolved.push(seg);
  }
  const joined = `${prefix}${resolved.join("/")}`;
  if (joined === "/" || /^[a-zA-Z]:\/$/.test(joined)) return joined;
  return joined.replace(/\/+$/, "");
}

const PORTABLE_WORKTREES_SEGMENT_RE = /(?:^|\/)\.metis\/worktrees(?:\/|$)/i;
const PORTABLE_WORK_SIDECAR_RE = /(?:^|\/)\.metis\/work\/sidecar(?:\/|$)/i;
const PORTABLE_METIS_HOME_RE =
  /(?:^|\/)\.metis(?:\/(?:work|acp-cwd|acp-overlay|acp-sessions|drafts|host|roles|runtime|artifacts|workspace)(?:\/|$)|$)/i;

/**
 * Returns true if `candidatePath` is equal to or inside `<METIS_HOME>/work/sidecar`
 * (or a standard remote `.../.metis/work/sidecar` path). Explicitly excludes
 * `<METIS_HOME>/worktrees/**` and keeps `<METIS_HOME>/work/scratch` distinct.
 */
export function isMetisWorkSidecarPath(
  candidatePath: string,
  metisHome?: string,
): boolean {
  const trimmed = candidatePath?.trim();
  if (!trimmed) return false;
  const root = resolveMetisRoot(metisHome);
  const portable = normalizePortableSlashes(trimmed);
  if (
    isPathEqualOrInside(resolveMetisWorktreesDir(root), trimmed) ||
    PORTABLE_WORKTREES_SEGMENT_RE.test(portable)
  ) {
    return false;
  }
  if (isPathEqualOrInside(resolveMetisWorkSidecarDir(root), trimmed)) {
    return true;
  }
  return PORTABLE_WORK_SIDECAR_RE.test(portable);
}

/**
 * Returns true if `candidatePath` points to `<METIS_HOME>` itself or any
 * internal subdirectory under `<METIS_HOME>/` (such as `work/chief`,
 * `work/sidecar`, `work/scratch`, `acp-cwd`, `acp-overlay`, `acp-sessions`,
 * `drafts`, `host`, etc.) that must never be surfaced as a user workspace.
 *
 * Explicitly allows `<METIS_HOME>/worktrees/**`, which are user-managed Git
 * worktrees merged under their main repository workspace.
 */
export function isMetisInternalControlPath(
  candidatePath: string,
  metisHome?: string,
): boolean {
  const trimmed = candidatePath?.trim();
  if (!trimmed) return false;
  const root = resolveMetisRoot(metisHome);
  const portable = normalizePortableSlashes(trimmed);
  if (
    isPathEqualOrInside(resolveMetisWorktreesDir(root), trimmed) ||
    PORTABLE_WORKTREES_SEGMENT_RE.test(portable)
  ) {
    return false;
  }
  if (isPathEqualOrInside(root, trimmed)) {
    return true;
  }
  return PORTABLE_METIS_HOME_RE.test(portable);
}

export interface IsolatedRuntimeEnvOptions {
  readonly metisHome: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly dshInstallDir?: string;
  readonly agentsHome?: string;
}

/**
 * Build a sanitized process environment for the embedded runtime so Metis
 * never reads or mutates the host machine's `~/.dsh` or `~/.agents` state
 * (even when launched from inside another DSH session). Parent temp-directory
 * overrides are intentionally ignored in favor of `<METIS_HOME>/tmp`.
 */
export function buildIsolatedRuntimeEnv(
  options: IsolatedRuntimeEnvOptions,
): NodeJS.ProcessEnv {
  const metisHome = resolve(options.metisHome);
  const hostHome = resolveMetisHostHome(metisHome);
  const agentsHome = options.agentsHome
    ? resolve(options.agentsHome)
    : resolveMetisAgentsHome(metisHome);

  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };
  for (const key of LEAKED_DSH_ENV_KEYS) {
    delete env[key];
  }
  env.METIS_HOME = metisHome;
  env.DSH_HOME = hostHome;
  env.DSH_AGENTS_HOME = agentsHome;
  const tempDir = resolveMetisTempDir(metisHome);
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  env.TMPDIR = tempDir;
  env.TEMP = tempDir;
  env.TMP = tempDir;
  if (options.dshInstallDir) {
    env.DSH_INSTALL_DIR = options.dshInstallDir;
  }
  return env;
}

/** Apply isolated runtime environment variables in-place to `targetEnv` (default: `process.env`). */
export function applyIsolatedRuntimeEnv(
  options: Omit<IsolatedRuntimeEnvOptions, "baseEnv">,
  targetEnv: NodeJS.ProcessEnv = process.env,
): {
  readonly metisHome: string;
  readonly hostHome: string;
  readonly agentsHome: string;
} {
  const next = buildIsolatedRuntimeEnv({ ...options, baseEnv: targetEnv });
  for (const key of LEAKED_DSH_ENV_KEYS) {
    delete targetEnv[key];
  }
  targetEnv.METIS_HOME = next.METIS_HOME;
  targetEnv.DSH_HOME = next.DSH_HOME;
  targetEnv.DSH_AGENTS_HOME = next.DSH_AGENTS_HOME;
  targetEnv.TMPDIR = next.TMPDIR;
  targetEnv.TEMP = next.TEMP;
  targetEnv.TMP = next.TMP;
  if (next.DSH_INSTALL_DIR) {
    targetEnv.DSH_INSTALL_DIR = next.DSH_INSTALL_DIR;
  }
  return {
    metisHome: next.METIS_HOME!,
    hostHome: next.DSH_HOME!,
    agentsHome: next.DSH_AGENTS_HOME!,
  };
}
