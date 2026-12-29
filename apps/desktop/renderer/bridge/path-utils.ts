/**
 * Shared workspace path normalization, git key derivation, worktree root resolution,
 * and local directory opening helpers for Desktop renderer & bridge modules.
 */

import { parseMetisArtifactUri } from "@metis/protocol/work";

export function normalizeWorkspacePath(raw?: string | null): string {
  if (!raw) return "";
  const replaced = raw.trim().replace(/\\/g, "/");
  if (!replaced) return "";
  if (/^\/+$/.test(replaced)) return "/";
  const trimmed = replaced.replace(/\/+$/, "");
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed.toLowerCase()}/`;
  if (/^[A-Za-z]:\//.test(trimmed)) {
    return `${trimmed[0]!.toLowerCase()}${trimmed.slice(1)}`;
  }
  return trimmed;
}

export function workspacePathKey(raw?: string | null): string {
  const norm = normalizeWorkspacePath(raw);
  if (/^[a-z]:\//.test(norm)) return norm.toLowerCase();
  // UNC paths are case-insensitive on Windows (\\Server\Share -> //server/share).
  if (/^\/\/[^/]+\/[^/]+/.test(norm)) return norm.toLowerCase();
  return norm;
}

export function sameWorkspacePath(
  a?: string | null,
  b?: string | null,
): boolean {
  const na = workspacePathKey(a);
  const nb = workspacePathKey(b);
  return Boolean(na && nb && na === nb);
}

export function pathBaseName(raw?: string | null): string {
  const norm = normalizeWorkspacePath(raw);
  if (!norm) return "";
  if (norm === "/" || /^[a-z]:\/$/.test(norm)) return norm;
  const parts = norm.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? norm;
}

/**
 * Normalize an `additionalDirectories` list: trim whitespace, drop empty entries,
 * deduplicate by normalized workspace path key, and exclude any exact match with
 * `primaryCwd`.
 */
export function normalizeAdditionalDirectories(
  dirs: readonly string[] | undefined | null,
  primaryCwd?: string | null,
): string[] {
  if (!Array.isArray(dirs) || dirs.length === 0) return [];
  const primaryKey = primaryCwd ? workspacePathKey(primaryCwd) : "";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = workspacePathKey(trimmed);
    if (!key) continue;
    if (primaryKey && key === primaryKey) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function workspaceGitKey(hostId: string, cwd: string): string {
  return `${hostId}::${workspacePathKey(cwd)}`;
}

export function isLikelyManagedWorktreePath(
  cwd?: string | null,
  managedRoot?: string | null,
): boolean {
  const normCwd = normalizeWorkspacePath(cwd);
  if (!normCwd) return false;
  const normRoot = normalizeWorkspacePath(managedRoot);
  if (normRoot) {
    if (normRoot === "/") return normCwd.startsWith("/") && normCwd.length > 1;
    return normCwd.startsWith(`${normRoot}/`);
  }
  // Matches `<metisHome>/worktrees/<sanitizedRepoName>/<branch-slug>` as well as legacy `/.worktrees/<slug>`
  return (
    /(?:^|\/)worktrees\/[^/]+\/[^/]+(?:\/.*)?$/i.test(normCwd) ||
    /(?:^|\/)\.worktrees\/[^/]+(?:\/.*)?$/i.test(normCwd)
  );
}

const INTERNAL_WORKTREES_CWD_RE = /(?:^|\/)\.metis\/worktrees(?:\/|$)/i;
const INTERNAL_SIDECAR_CWD_RE = /(?:^|\/)\.metis\/work\/sidecar(?:\/|$)/i;
const INTERNAL_CONTROL_CWD_RE =
  /(?:^|\/)\.metis(?:\/(?:work|acp-cwd|acp-overlay|acp-sessions|drafts|host|roles|runtime|artifacts|workspace)(?:\/|$)|$)/i;

function collapsePortableDotSegments(normPath: string): string {
  const raw = normPath.trim().replace(/\\/g, "/");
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

function isEqualOrInsideNormalizedRoot(
  normCandidate: string,
  normRoot: string,
): boolean {
  if (!normCandidate || !normRoot) return false;
  const candKey = workspacePathKey(normCandidate);
  const rootKey = workspacePathKey(normRoot);
  if (!candKey || !rootKey) return false;
  return candKey === rootKey || candKey.startsWith(`${rootKey}/`);
}

/**
 * Returns true if `cwd` points to or inside Metis's transient read-only Sidecar Ask root
 * (`<METIS_HOME>/work/sidecar`). Explicitly excludes `<METIS_HOME>/worktrees/**`.
 */
export function isInternalMetisSidecarCwd(
  cwd?: string | null,
  metisHome?: string | null,
): boolean {
  const norm = collapsePortableDotSegments(normalizeWorkspacePath(cwd));
  if (!norm) return false;
  const normHome = collapsePortableDotSegments(normalizeWorkspacePath(metisHome));
  if (normHome) {
    if (isEqualOrInsideNormalizedRoot(norm, `${normHome}/worktrees`)) {
      return false;
    }
    if (isEqualOrInsideNormalizedRoot(norm, `${normHome}/work/sidecar`)) {
      return true;
    }
  }
  if (INTERNAL_WORKTREES_CWD_RE.test(norm)) return false;
  return INTERNAL_SIDECAR_CWD_RE.test(norm);
}

/**
 * Returns true if `cwd` points to `<METIS_HOME>` itself or any internal
 * subdirectory under `<METIS_HOME>/` (such as `work/chief`, `work/sidecar`,
 * `work/scratch`, `acp-cwd`, `acp-overlay`, `acp-sessions`, `drafts`, `host`)
 * that must never appear as a user workspace node.
 * Explicitly allows `<METIS_HOME>/worktrees/**`.
 */
export function isInternalMetisControlCwd(
  cwd?: string | null,
  metisHome?: string | null,
): boolean {
  const norm = collapsePortableDotSegments(normalizeWorkspacePath(cwd));
  if (!norm) return false;
  const normHome = collapsePortableDotSegments(normalizeWorkspacePath(metisHome));
  if (normHome) {
    if (isEqualOrInsideNormalizedRoot(norm, `${normHome}/worktrees`)) {
      return false;
    }
    if (isEqualOrInsideNormalizedRoot(norm, normHome)) {
      return true;
    }
  }
  if (INTERNAL_WORKTREES_CWD_RE.test(norm)) return false;
  return INTERNAL_CONTROL_CWD_RE.test(norm);
}

export function deriveMainRepoRootFromCommonDir(
  commonDir?: string | null,
  cwd?: string | null,
): string | undefined {
  const trimmed = commonDir?.trim();
  if (!trimmed) return undefined;
  const norm = normalizeWorkspacePath(trimmed);
  if (!norm.endsWith("/.git")) return undefined;
  const candidate = trimmed.replace(/[/\\]+\.git[/\\]*$/, "");
  if (!candidate || sameWorkspacePath(candidate, cwd)) return undefined;
  return candidate;
}

export function resolveMainRepoRootFromGit(
  git:
    | {
        readonly cwd?: string;
        readonly isWorktree?: boolean;
        readonly repoRoot?: string;
        readonly mainRepoRoot?: string;
        readonly commonDir?: string;
      }
    | null
    | undefined,
  fallbackMainRepoRoot?: string | null,
): string | undefined {
  if (!git) {
    return fallbackMainRepoRoot?.trim() || undefined;
  }
  const explicitMain = git.mainRepoRoot?.trim();
  if (explicitMain) {
    if (!git.isWorktree || !sameWorkspacePath(explicitMain, git.cwd)) {
      return explicitMain;
    }
  }
  const repoRoot = git.repoRoot?.trim();
  if (!git.isWorktree) {
    return repoRoot || fallbackMainRepoRoot?.trim() || undefined;
  }
  if (repoRoot && !sameWorkspacePath(repoRoot, git.cwd)) {
    return repoRoot;
  }
  const fromCommon = deriveMainRepoRootFromCommonDir(git.commonDir, git.cwd);
  if (fromCommon) return fromCommon;
  const fb = fallbackMainRepoRoot?.trim();
  if (fb && !sameWorkspacePath(fb, git.cwd)) return fb;
  return undefined;
}

interface OpenPathCapableDesktop {
  readonly workspaces?: {
    readonly openPath?: (localPath: string) => Promise<unknown>;
  };
  readonly shell?: {
    readonly openPath?: (localPath: string) => Promise<unknown>;
  };
}

export async function openLocalDirectory(
  cwd: string,
): Promise<{ ok: boolean; error?: string }> {
  const trimmed = cwd.trim();
  if (!trimmed) {
    return { ok: false, error: "目录路径不能为空" };
  }
  const win =
    typeof globalThis !== "undefined"
      ? (globalThis as unknown as {
          window?: { metisDesktop?: OpenPathCapableDesktop };
        }).window
      : undefined;
  const desktop = win?.metisDesktop;
  const opener = desktop?.workspaces?.openPath ?? desktop?.shell?.openPath;
  if (typeof opener !== "function") {
    return { ok: false, error: "当前环境不支持打开本地目录" };
  }
  try {
    const res = await opener(trimmed);
    if (res && typeof res === "object" && "ok" in res) {
      const rec = res as { ok?: unknown; error?: unknown };
      if (rec.ok === true) return { ok: true };
      const err =
        typeof rec.error === "string" && rec.error.trim()
          ? rec.error.trim()
          : "打开目录失败";
      return { ok: false, error: err };
    }
    if (typeof res === "string") {
      return res.trim() ? { ok: false, error: res.trim() } : { ok: true };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface ParsedFileReference {
  readonly rawPath: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

export interface OpenFileReferenceOptions {
  readonly baseCwd?: string | null;
  readonly baseDir?: string | null;
}

export type ResolvedWorkspaceFileRef =
  | { readonly kind: "workspace"; readonly relativePath: string }
  | { readonly kind: "external"; readonly localPath: string };

const NON_FILE_SCHEME_RE =
  /^(?:https?|mailto|tel|javascript|vbscript|data|blob|about|ftp|ftps|ws|wss|irc|ircs|xmpp|chrome|edge|safari|vscode|vscode-insiders|cursor|obsidian|slack|notion):/i;

const GENERIC_PROTOCOL_SLASHES_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[/\\]/;
const HASH_LINE_RANGE_RE = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;
const COLON_LINE_RANGE_RE = /:(\d+)(?:-(\d+)|:(\d+)(?:-(\d+)(?::\d+)?)?)?$/;

export const RASTER_IMAGE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "avif",
]);

export const IMAGE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...RASTER_IMAGE_FILE_EXTENSIONS,
  "svg",
]);

export function getFileExtension(filePath?: string | null): string {
  if (!filePath) return "";
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  const clean = trimmed.split(/[?#]/, 1)[0] ?? "";
  const norm = clean.replace(/\\/g, "/");
  const lastSlash = norm.lastIndexOf("/");
  const base = lastSlash >= 0 ? norm.slice(lastSlash + 1) : norm;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "";
  return base.slice(dotIdx + 1).toLowerCase();
}

export function isSvgFilePath(filePath?: string | null): boolean {
  return getFileExtension(filePath) === "svg";
}

export function isRasterImageFilePath(filePath?: string | null): boolean {
  return RASTER_IMAGE_FILE_EXTENSIONS.has(getFileExtension(filePath));
}

export function isImageFilePath(filePath?: string | null): boolean {
  return IMAGE_FILE_EXTENSIONS.has(getFileExtension(filePath));
}

/**
 * Return the parent directory of a POSIX or Windows file path (relative or absolute).
 * Returns `""` for root-level relative files (e.g. `"README.md"` -> `""`).
 */
export function dirnamePosixOrHost(filePath: string): string {
  if (typeof filePath !== "string") return "";
  const trimmed = filePath.trim();
  if (!trimmed) return "";

  const preferBackslash = trimmed.includes("\\") && !trimmed.includes("/");
  const slashed = trimmed.replace(/\\/g, "/");

  if (/^\/+$/.test(slashed)) return "/";
  if (/^[A-Za-z]:\/?$/.test(slashed)) {
    return preferBackslash
      ? `${slashed.slice(0, 2)}\\`
      : `${slashed.slice(0, 2)}/`;
  }
  if (slashed === "~" || slashed === "~/") return "~";

  const uncMatch = /^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/.exec(slashed);
  if (uncMatch) {
    const uncRoot = uncMatch[1]!;
    const rest = (uncMatch[2] ?? "").replace(/\/+$/, "");
    if (!rest) {
      return preferBackslash ? uncRoot.replace(/\//g, "\\") : uncRoot;
    }
    const idx = rest.lastIndexOf("/");
    const parent = idx >= 0 ? `${uncRoot}/${rest.slice(0, idx)}` : uncRoot;
    return preferBackslash ? parent.replace(/\//g, "\\") : parent;
  }

  const withoutTrailing = slashed.replace(/\/+$/, "");
  if (!withoutTrailing) return "/";

  const driveMatch = /^([A-Za-z]:)\/(.*)$/.exec(withoutTrailing);
  if (driveMatch) {
    const drive = driveMatch[1]!;
    const rest = driveMatch[2]!;
    const idx = rest.lastIndexOf("/");
    const parent = idx >= 0 ? `${drive}/${rest.slice(0, idx)}` : `${drive}/`;
    return preferBackslash ? parent.replace(/\//g, "\\") : parent;
  }

  if (withoutTrailing.startsWith("/")) {
    const idx = withoutTrailing.lastIndexOf("/");
    return idx <= 0 ? "/" : withoutTrailing.slice(0, idx);
  }

  const withoutDotSlash = withoutTrailing.replace(/^(?:\.\/)+/, "");
  const idx = withoutDotSlash.lastIndexOf("/");
  if (idx < 0) return "";
  const parent = withoutDotSlash.slice(0, idx);
  if (!parent || parent === ".") return "";
  return preferBackslash ? parent.replace(/\//g, "\\") : parent;
}

export interface ResolveFileRefOptions {
  /**
   * Base directory for resolving RELATIVE paths (e.g. directory of the currently previewed
   * `.md` file, an external `.md` file's parentDir, an artifact directory, or a Work item's cwd).
   * Can be either a workspace-relative dir (like `"docs/guides"`) or an absolute path
   * (like `"/Users/me/notes"` or `"/repo/docs"`).
   * When omitted, relative paths resolve against `workspaceCwd` (existing behavior).
   */
  readonly baseDir?: string | null;
}

const BARE_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonl",
  "jsonc",
  "md",
  "mdx",
  "txt",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "xml",
  "svg",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "py",
  "pyi",
  "rs",
  "go",
  "java",
  "kt",
  "kts",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "cs",
  "rb",
  "php",
  "swift",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "bat",
  "cmd",
  "sql",
  "graphql",
  "gql",
  "proto",
  "prisma",
  "vue",
  "svelte",
  "astro",
  "lua",
  "zig",
  "dart",
  "ex",
  "exs",
  "erl",
  "hs",
  "ml",
  "mli",
  "tex",
  "csv",
  "tsv",
  "lock",
  "diff",
  "patch",
  "wasm",
  "nix",
  "tf",
  "tfvars",
  "hcl",
  "gradle",
  "cmake",
  "plist",
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "ico",
  "avif",
]);

const KNOWN_EXTENSIONLESS_FILENAMES = new Set([
  "makefile",
  "dockerfile",
  "containerfile",
  "procfile",
  "justfile",
  "brewfile",
  "gemfile",
  "rakefile",
  "vagrantfile",
  "jenkinsfile",
  "license",
  "licence",
  "changelog",
  "contributing",
  "readme",
  "codeowners",
  "authors",
  "notice",
]);

const KNOWN_DOTFILES = new Set([
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".npmrc",
  ".nvmrc",
  ".yarnrc",
  ".node-version",
  ".python-version",
  ".ruby-version",
  ".tool-versions",
  ".editorconfig",
  ".prettierrc",
  ".prettierignore",
  ".eslintrc",
  ".eslintignore",
  ".dockerignore",
  ".env",
  ".env.local",
  ".env.example",
  ".env.development",
  ".env.production",
  ".env.test",
  ".envrc",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
  ".gitconfig",
  ".vimrc",
  ".tmux.conf",
]);

const KNOWN_EXTENSIONLESS_SYSTEM_FILES = new Set([
  "hosts",
  "config",
  "authorized_keys",
  "known_hosts",
  "fstab",
  "crontab",
  "passwd",
  "group",
]);

const JS_BUILTIN_STEMS = new Set([
  "console",
  "process",
  "window",
  "document",
  "global",
  "globalthis",
  "math",
  "object",
  "array",
  "string",
  "number",
  "boolean",
  "promise",
  "json",
  "date",
  "regexp",
  "error",
  "buffer",
  "symbol",
  "reflect",
  "proxy",
  "intl",
  "url",
  "map",
  "set",
  "weakmap",
  "weakset",
]);

function safeDecodePercent(raw: string): string {
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%[0-9A-Fa-f]{2}/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function decodeFileUrlToPath(raw: string): string | null {
  if (!/^file:/i.test(raw)) return null;
  let rest = raw.slice(5);
  if (rest.startsWith("//")) {
    rest = rest.slice(2);
    const slashIdx = rest.indexOf("/");
    if (slashIdx < 0) return null;
    const host = rest.slice(0, slashIdx);
    const pathPart = safeDecodePercent(rest.slice(slashIdx));
    if (!host || host.toLowerCase() === "localhost") {
      if (/^\/[A-Za-z]:\//.test(pathPart)) {
        return pathPart.slice(1);
      }
      return pathPart;
    }
    // Non-standard `file://C:/path` emitted by some tools
    if (/^[A-Za-z]:$/.test(host)) {
      return `${host}${pathPart}`;
    }
    return `//${host}${pathPart}`;
  }
  const pathPart = safeDecodePercent(rest);
  if (/^\/[A-Za-z]:\//.test(pathPart)) {
    return pathPart.slice(1);
  }
  return pathPart.startsWith("/") ? pathPart : null;
}

function normalizeLineRange(
  rawStart: number,
  rawEnd?: number,
): { startLine?: number; endLine?: number } {
  if (!Number.isInteger(rawStart) || rawStart < 1) return {};
  if (rawEnd !== undefined && Number.isInteger(rawEnd) && rawEnd >= 1) {
    if (rawEnd === rawStart) return { startLine: rawStart };
    return rawEnd > rawStart
      ? { startLine: rawStart, endLine: rawEnd }
      : { startLine: rawEnd, endLine: rawStart };
  }
  return { startLine: rawStart };
}

function splitPathAndLineSuffix(
  input: string,
  allowNonLineHash: boolean,
): { pathPart: string; startLine?: number; endLine?: number } {
  let working = input;
  let startLine: number | undefined;
  let endLine: number | undefined;

  const hashIdx = working.indexOf("#");
  if (hashIdx >= 0) {
    const hashPart = working.slice(hashIdx);
    const lineMatch = HASH_LINE_RANGE_RE.exec(hashPart);
    if (lineMatch) {
      const range = normalizeLineRange(
        Number.parseInt(lineMatch[1]!, 10),
        lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : undefined,
      );
      startLine = range.startLine;
      endLine = range.endLine;
      working = working.slice(0, hashIdx);
    } else if (allowNonLineHash) {
      working = working.slice(0, hashIdx);
    }
  }

  if (startLine === undefined) {
    const colonMatch = COLON_LINE_RANGE_RE.exec(working);
    if (colonMatch) {
      const candidatePath = working.slice(0, colonMatch.index);
      // Do not consume Windows drive letter alone (e.g. `C:10`)
      if (candidatePath.length > 0 && !/^[A-Za-z]$/.test(candidatePath)) {
        const parsedStart = Number.parseInt(colonMatch[1]!, 10);
        const parsedEnd = colonMatch[2]
          ? Number.parseInt(colonMatch[2], 10)
          : colonMatch[4]
            ? Number.parseInt(colonMatch[4], 10)
            : undefined;
        const range = normalizeLineRange(parsedStart, parsedEnd);
        if (range.startLine !== undefined) {
          startLine = range.startLine;
          endLine = range.endLine;
          working = candidatePath;
        }
      }
    }
  }

  return {
    pathPart: working,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Parse a Markdown link `href` into a local/workspace file reference with optional
 * line range (`#L10`, `#L10-L20`, `#L10-20`, `:10`, `:10-20`, `:10:5`).
 *
 * Returns `null` for non-file URLs (`http://`, `https://`, `mailto:`, `#anchor`,
 * `javascript:`, `data:`, etc.).
 */
export function parseFileReferenceHref(
  href: string,
): ParsedFileReference | null {
  if (typeof href !== "string") return null;
  const trimmed = href.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;
  if (trimmed.startsWith("#") || trimmed.startsWith("?")) return null;
  if (parseMetisArtifactUri(trimmed)) {
    return { rawPath: trimmed };
  }

  // Strip ASCII whitespace/control before protocol check so obfuscated schemes cannot bypass.
  const schemeProbe = trimmed.replace(/[\u0000-\u0020]+/g, "");
  if (NON_FILE_SCHEME_RE.test(schemeProbe)) return null;
  if (
    GENERIC_PROTOCOL_SLASHES_RE.test(schemeProbe) &&
    !/^file:\/\//i.test(schemeProbe)
  ) {
    return null;
  }

  const { pathPart, startLine, endLine } = splitPathAndLineSuffix(
    trimmed,
    true,
  );
  if (!pathPart) return null;

  let rawPath: string;
  if (/^file:/i.test(pathPart)) {
    const decoded = decodeFileUrlToPath(pathPart);
    if (!decoded) return null;
    // Handle `file:///path/file.ts:42` where `:42` may remain after URL decoding
    const nested = splitPathAndLineSuffix(decoded, false);
    rawPath = nested.pathPart;
    if (startLine === undefined && nested.startLine !== undefined) {
      return {
        rawPath,
        startLine: nested.startLine,
        ...(nested.endLine !== undefined ? { endLine: nested.endLine } : {}),
      };
    }
  } else {
    // Reject arbitrary `scheme:opaque` URIs that aren't Windows drive paths
    const colonIdx = pathPart.indexOf(":");
    if (colonIdx >= 0 && !WINDOWS_DRIVE_RE.test(pathPart)) {
      return null;
    }
    rawPath = safeDecodePercent(pathPart);
  }

  if (!rawPath || hasControlChars(rawPath)) return null;
  if (rawPath === "." || rawPath === "..") return null;
  if (rawPath.endsWith("/") || rawPath.endsWith("\\")) return null;

  return {
    rawPath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function isValidInlineFileBasename(
  basename: string,
  hasDirSeparator: boolean,
  isExplicitRootedPath = false,
): boolean {
  if (!basename || basename === "." || basename === "..") return false;
  const lower = basename.toLowerCase();
  if (KNOWN_EXTENSIONLESS_FILENAMES.has(lower)) return true;
  if (KNOWN_DOTFILES.has(lower)) return true;
  if (isExplicitRootedPath && hasDirSeparator) {
    if (KNOWN_EXTENSIONLESS_SYSTEM_FILES.has(lower)) return true;
    if (/^\.[A-Za-z0-9][A-Za-z0-9._-]*$/.test(basename)) return true;
  }

  const dotIdx = basename.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === basename.length - 1) return false;

  const stem = basename.slice(0, dotIdx);
  const ext = basename.slice(dotIdx + 1);
  // Extension must be 1..12 alphanumeric chars and include at least one letter (rejects `1.2.3`, `127.0.0.1`)
  if (!/^[A-Za-z0-9]{1,12}$/.test(ext) || !/[A-Za-z]/.test(ext)) return false;

  if (hasDirSeparator) {
    return true;
  }

  // Bare filename (no slash): require well-known file extension and avoid JS global property access
  if (stem.startsWith("-")) return false;
  if (/^\d+(?:\.\d+)*$/.test(stem)) return false;
  if (JS_BUILTIN_STEMS.has(stem.toLowerCase())) return false;
  return BARE_FILE_EXTENSIONS.has(ext.toLowerCase());
}

/**
 * Conservative detector for inline-code file citations such as:
 * `` `src/foo/bar.ts` ``, `` `apps/desktop/renderer/App.tsx:42` ``,
 * `` `package.json` ``, `` `/abs/path/file.ts#L10-L20` ``.
 *
 * Avoids false positives on plain words, numbers, CLI flags (`--foo`),
 * shell commands with spaces, URLs, version strings (`1.2.3`), and JS
 * property accesses (`el.scrollTop`, `console.log`, `process.env`).
 */
export function parseInlineCodeFileRef(
  text: string,
): ParsedFileReference | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 320) return null;
  if (parseMetisArtifactUri(trimmed)) {
    return { rawPath: trimmed };
  }
  // Reject whitespace, control chars, shell/code operators, quotes, brackets
  if (/[\s"'`<>|&;$=*?!()[\]{}]/.test(trimmed)) return null;
  if (trimmed.startsWith("-") || trimmed.startsWith("#")) return null;
  if (trimmed.startsWith("//")) return null;

  const schemeProbe = trimmed;
  if (NON_FILE_SCHEME_RE.test(schemeProbe)) return null;
  if (
    GENERIC_PROTOCOL_SLASHES_RE.test(schemeProbe) &&
    !/^file:\/\//i.test(schemeProbe)
  ) {
    return null;
  }

  const { pathPart, startLine, endLine } = splitPathAndLineSuffix(
    trimmed,
    false,
  );
  if (!pathPart || pathPart.includes("#")) return null;

  let rawPath: string;
  if (/^file:/i.test(pathPart)) {
    const decoded = decodeFileUrlToPath(pathPart);
    if (!decoded) return null;
    rawPath = decoded;
  } else {
    const colonIdx = pathPart.indexOf(":");
    if (colonIdx >= 0 && !WINDOWS_DRIVE_RE.test(pathPart)) {
      return null;
    }
    rawPath = pathPart;
  }

  if (!rawPath || rawPath === "." || rawPath === "..") return null;
  if (rawPath.endsWith("/") || rawPath.endsWith("\\")) return null;

  const normalized = rawPath.replace(/\\/g, "/");
  const hasDirSeparator = normalized.includes("/");
  const lastSlash = normalized.lastIndexOf("/");
  const basename = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const isExplicitRootedPath =
    (normalized.startsWith("/") && !normalized.startsWith("//")) ||
    normalized.startsWith("~/") ||
    WINDOWS_DRIVE_RE.test(rawPath);

  if (!isValidInlineFileBasename(basename, hasDirSeparator, isExplicitRootedPath)) {
    // Allow explicit `file://` URLs with a non-empty basename even without extension
    if (!/^file:/i.test(trimmed)) return null;
  }

  // Reject single-segment relative paths with invalid characters like `foo@bar.ts` (email-like)
  if (!hasDirSeparator && rawPath.includes("@")) return null;

  return {
    rawPath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function isAbsoluteFilePath(p: string): boolean {
  return (
    p.startsWith("/") ||
    WINDOWS_DRIVE_RE.test(p) ||
    /^\/\/[^/]+\/[^/]+/.test(p) ||
    /^\\\\[^\\]+\\[^\\]+/.test(p)
  );
}

function collapsePathSegments(rawPath: string): {
  root: string;
  segments: string[];
  isAbsolute: boolean;
} {
  const slashed = rawPath.replace(/\\/g, "/");
  let root = "";
  let rest = slashed;
  let isAbsolute = false;

  const winMatch = /^([A-Za-z]:)\/(.*)$/.exec(slashed);
  if (winMatch) {
    root = `${winMatch[1]!}/`;
    rest = winMatch[2]!;
    isAbsolute = true;
  } else if (/^\/\/[^/]+\/[^/]+/.test(slashed)) {
    const uncMatch = /^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/.exec(slashed);
    root = `${uncMatch![1]!}/`;
    rest = uncMatch![2] ?? "";
    isAbsolute = true;
  } else if (slashed.startsWith("/")) {
    root = "/";
    rest = slashed.slice(1);
    isAbsolute = true;
  }

  const out: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        out.pop();
      } else if (!isAbsolute) {
        out.push("..");
      }
    } else {
      out.push(part);
    }
  }

  return { root, segments: out, isAbsolute };
}

function formatCollapsedPath(parsed: {
  root: string;
  segments: string[];
  isAbsolute: boolean;
}): string {
  if (!parsed.isAbsolute) {
    return parsed.segments.join("/");
  }
  if (parsed.segments.length === 0) return parsed.root;
  return `${parsed.root}${parsed.segments.join("/")}`;
}

function resolveAbsoluteAgainstWorkspace(
  collapsedAbs: string,
  trimmedCwd: string,
): ResolvedWorkspaceFileRef {
  if (trimmedCwd) {
    const cwdNorm = formatCollapsedPath(collapsePathSegments(trimmedCwd));
    const cwdKey = workspacePathKey(cwdNorm);
    const absKey = workspacePathKey(collapsedAbs);
    const prefix = cwdKey.endsWith("/") ? cwdKey : `${cwdKey}/`;
    if (cwdKey && absKey.startsWith(prefix)) {
      const sliceStart = cwdNorm.endsWith("/")
        ? cwdNorm.length
        : cwdNorm.length + 1;
      const relativePath = collapsedAbs.slice(sliceStart);
      if (relativePath) {
        return { kind: "workspace", relativePath };
      }
    }
  }
  return { kind: "external", localPath: collapsedAbs };
}

function joinDirAndRelativePath(dirSlashed: string, relSlashed: string): string {
  const cleanedDir = dirSlashed.replace(/\/+$/, "");
  if (!cleanedDir) return `/${relSlashed}`;
  return `${cleanedDir}/${relSlashed}`;
}

/**
 * Resolve a file reference path against an optional workspace root (`workspaceCwd`)
 * and optional `options.baseDir` (for relative references such as links inside a nested
 * or external Markdown document).
 * - Decodes `file://` URLs once (without double-decoding non-`file://` paths).
 * - Normalizes slashes & `.` / `..` segments.
 * - Maps paths inside `workspaceCwd` to workspace-relative POSIX paths (for `FilesView`).
 * - Returns `{ kind: "external", localPath }` for absolute paths or `../` traversals outside `workspaceCwd`.
 */
export function resolveFileRefForWorkspace(
  rawPath: string,
  workspaceCwd?: string,
  options?: ResolveFileRefOptions,
): ResolvedWorkspaceFileRef {
  let working = rawPath.trim();
  if (/^file:/i.test(working)) {
    const decoded = decodeFileUrlToPath(working);
    if (decoded) working = decoded;
  }

  const trimmedCwd = workspaceCwd?.trim() ?? "";

  if (working === "~" || /^~[/\\]/.test(working)) {
    return { kind: "external", localPath: working };
  }

  if (isAbsoluteFilePath(working)) {
    const collapsedAbs = formatCollapsedPath(collapsePathSegments(working));
    return resolveAbsoluteAgainstWorkspace(collapsedAbs, trimmedCwd);
  }

  // Relative path: resolve against `options.baseDir` when provided, else `workspaceCwd`.
  const relSlashed = working.replace(/\\/g, "/");
  let trimmedBaseDir = options?.baseDir?.trim() ?? "";
  if (trimmedBaseDir && /^file:/i.test(trimmedBaseDir)) {
    const decodedBase = decodeFileUrlToPath(trimmedBaseDir);
    if (decodedBase) trimmedBaseDir = decodedBase;
  }
  if (trimmedBaseDir === "." || trimmedBaseDir === "./") {
    trimmedBaseDir = "";
  }

  if (trimmedBaseDir) {
    if (trimmedBaseDir === "~" || /^~[/\\]/.test(trimmedBaseDir)) {
      const baseAfterTilde =
        trimmedBaseDir === "~"
          ? ""
          : trimmedBaseDir.slice(2).replace(/\\/g, "/").replace(/\/+$/, "");
      const combined = baseAfterTilde
        ? `${baseAfterTilde}/${relSlashed}`
        : relSlashed;
      const collapsed = formatCollapsedPath(collapsePathSegments(combined));
      return {
        kind: "external",
        localPath: collapsed ? `~/${collapsed}` : "~",
      };
    }

    if (isAbsoluteFilePath(trimmedBaseDir)) {
      const baseSlashed = trimmedBaseDir.replace(/\\/g, "/");
      const joined = joinDirAndRelativePath(baseSlashed, relSlashed);
      const collapsedAbs = formatCollapsedPath(collapsePathSegments(joined));
      return resolveAbsoluteAgainstWorkspace(collapsedAbs, trimmedCwd);
    }
  }

  const effectiveRel = trimmedBaseDir
    ? `${trimmedBaseDir.replace(/\\/g, "/").replace(/\/+$/, "")}/${relSlashed}`
    : relSlashed;

  if (trimmedCwd) {
    const cwdSlashed = trimmedCwd.replace(/\\/g, "/");
    const joined = joinDirAndRelativePath(cwdSlashed, effectiveRel);
    const collapsedAbs = formatCollapsedPath(collapsePathSegments(joined));
    return resolveAbsoluteAgainstWorkspace(collapsedAbs, trimmedCwd);
  }

  const collapsedRel = collapsePathSegments(effectiveRel);
  const relStr = formatCollapsedPath(collapsedRel);
  if (collapsedRel.segments[0] === "..") {
    return { kind: "external", localPath: relStr };
  }
  return { kind: "workspace", relativePath: relStr };
}

/**
 * Given a file name or path and a list of workspace-relative POSIX file paths,
 * return the exact workspace path match or the unique basename match (or null).
 */
export function resolveUniqueWorkspaceFilePath(
  nameOrPath: string,
  workspaceFiles: readonly string[],
): string | null {
  const trimmed = nameOrPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!trimmed || workspaceFiles.length === 0) return null;
  if (workspaceFiles.includes(trimmed)) return trimmed;
  if (trimmed.includes("/")) return null;
  let match: string | null = null;
  for (const wf of workspaceFiles) {
    const idx = wf.lastIndexOf("/");
    const base = idx >= 0 ? wf.slice(idx + 1) : wf;
    if (base === trimmed) {
      if (match !== null) return null; // ambiguous
      match = wf;
    }
  }
  return match;
}

export interface ParsedUserPathInput extends ParsedFileReference {
  readonly isExplicitDir: boolean;
}

/**
 * Parse user-typed or pasted path input from the FilesView "打开路径" bar.
 * Unlike `parseInlineCodeFileRef`, accepts paths with spaces, quoted paths,
 * `~`, directories with trailing slashes, `file://` URLs, and `:line` / `#L10-L20`.
 */
export function parseUserPathInput(raw: string): ParsedUserPathInput | null {
  if (typeof raw !== "string") return null;
  let working = raw.trim();
  if (!working || hasControlChars(working)) return null;

  // Strip a single matching pair of outer quotes or backticks.
  if (
    working.length >= 2 &&
    ((working.startsWith('"') && working.endsWith('"')) ||
      (working.startsWith("'") && working.endsWith("'")) ||
      (working.startsWith("`") && working.endsWith("`")))
  ) {
    working = working.slice(1, -1).trim();
  }
  if (!working || hasControlChars(working)) return null;

  // Reject non-file URL schemes (http:, https:, javascript:, data:, etc.)
  const schemeProbe = working.replace(/[\u0000-\u0020]+/g, "");
  if (NON_FILE_SCHEME_RE.test(schemeProbe)) return null;
  if (
    GENERIC_PROTOCOL_SLASHES_RE.test(schemeProbe) &&
    !/^file:\/\//i.test(schemeProbe)
  ) {
    return null;
  }

  if (working === "~" || working === "~/" || working === "~\\") {
    return { rawPath: "~", isExplicitDir: true };
  }

  const { pathPart, startLine, endLine } = splitPathAndLineSuffix(
    working,
    false,
  );
  if (!pathPart) return null;

  let rawPath: string;
  let finalStart = startLine;
  let finalEnd = endLine;

  if (/^file:/i.test(pathPart)) {
    const decoded = decodeFileUrlToPath(pathPart);
    if (!decoded) return null;
    const nested = splitPathAndLineSuffix(decoded, false);
    rawPath = nested.pathPart;
    if (finalStart === undefined && nested.startLine !== undefined) {
      finalStart = nested.startLine;
      finalEnd = nested.endLine;
    }
  } else {
    const colonIdx = pathPart.indexOf(":");
    if (colonIdx >= 0 && !WINDOWS_DRIVE_RE.test(pathPart)) {
      return null;
    }
    rawPath = pathPart;
  }

  if (!rawPath || hasControlChars(rawPath)) return null;
  const isRoot =
    rawPath === "/" ||
    /^[A-Za-z]:[/\\]$/.test(rawPath) ||
    rawPath === "~";
  const isExplicitDir =
    isRoot || rawPath.endsWith("/") || rawPath.endsWith("\\");

  return {
    rawPath,
    ...(finalStart !== undefined ? { startLine: finalStart } : {}),
    ...(finalEnd !== undefined ? { endLine: finalEnd } : {}),
    isExplicitDir,
  };
}

/**
 * If `targetPath` is equal to or inside one of `additionalDirectories`, return
 * the longest matching directory entry (or `null` if none match).
 */
export function findContainingAdditionalDirectory(
  targetPath: string,
  additionalDirectories?: readonly string[] | null,
): string | null {
  if (!targetPath || !additionalDirectories || additionalDirectories.length === 0) {
    return null;
  }
  const targetKey = workspacePathKey(targetPath);
  if (!targetKey) return null;
  let bestMatch: string | null = null;
  let bestLen = -1;
  for (const dir of additionalDirectories) {
    const dirKey = workspacePathKey(dir);
    if (!dirKey) continue;
    const prefix = dirKey.endsWith("/") ? dirKey : `${dirKey}/`;
    if (targetKey === dirKey || targetKey.startsWith(prefix)) {
      if (dirKey.length > bestLen) {
        bestLen = dirKey.length;
        bestMatch = dir;
      }
    }
  }
  return bestMatch;
}
