/**
 * Shared workspace path normalization, git key derivation, worktree root resolution,
 * and local directory opening helpers for Desktop renderer & bridge modules.
 */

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
