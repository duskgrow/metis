import {
  mapDshPermissionPreset,
  normalizeSubagentMode as normalizeProtocolSubagentMode,
  parseHostSessionSubagentSource,
  type HostSessionState,
} from "@metis/protocol/runtime";
import {
  isInternalMetisSidecarCwd,
  isInternalMetisControlCwd,
  isLikelyManagedWorktreePath,
  normalizeWorkspacePath,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
  workspaceGitKey,
} from "./path-utils";
import {
  applyProjectionsToTelemetry,
  extractActiveQuestionFromProjections,
} from "./dsh-telemetry";
import {
  collectSubagentDescendantIds,
  propagateArchivedToDescendants,
} from "./session-tree";
import type {
  DesktopSnapshot,
  DiffFileEntry,
  DiffHunk,
  DiffLine,
  HostNode,
  McpServerSummary,
  SchemaFieldDescriptor,
  SchemaSelectOption,
  SessionItem,
  SettingsNamespaceSchema,
  WorkspaceDiffResult,
  WorkspaceDiffScope,
  WorkspaceEntry,
  WorkspaceFileNode,
  WorkspaceFileReadData,
  WorkspaceFilesSearchResult,
  WorkspaceGitStatus,
} from "./types";

export {
  extractCredentialRefs,
  normalizeConfigurableProviders,
  normalizeModelCatalog,
  validateApiKeyValue,
} from "./dsh-model-normalizers";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const pathBase = (p: string): string => pathBaseName(p) || p;

export const DEFAULT_SESSION_TITLE = "新会话";

export function diffRevisionKey(nodeId: string, cwd: string): string {
  return workspaceGitKey(nodeId, cwd);
}

export function bumpDiffRevision(
  state: DesktopSnapshot,
  nodeId: string | undefined,
  cwd: string | undefined,
): boolean {
  const nid = nodeId?.trim();
  const trimmedCwd = cwd?.trim();
  if (!nid || !trimmedCwd) return false;
  const key = diffRevisionKey(nid, trimmedCwd);
  if (!state.diffRevisionByCwd) state.diffRevisionByCwd = {};
  state.diffRevisionByCwd[key] = (state.diffRevisionByCwd[key] ?? 0) + 1;
  return true;
}

export function clearSessionUnreadOnSelect(
  sessions: readonly SessionItem[],
  target: SessionItem | null | undefined,
): void {
  if (!target) return;
  target.unread = false;
  if (target.origin === "subagent") return;
  const descendantIds = collectSubagentDescendantIds(sessions, target.id);
  if (descendantIds.length === 0) return;
  const descSet = new Set(descendantIds);
  for (const s of sessions) {
    if (
      descSet.has(s.id) &&
      !s.archived &&
      s.status !== "running" &&
      s.status !== "approval" &&
      s.status !== "question"
    ) {
      s.unread = false;
    }
  }
}

export interface NormalizedWorkspaceData {
  readonly projects: string[];
  readonly entries: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly path: string;
  }>;
  readonly bySessionId: Map<
    string,
    { id: string; title: string; path: string }
  >;
  readonly byPath: Map<string, { id: string; title: string; path: string }>;
  readonly archivedIds: Set<string>;
  readonly pinnedIds: Set<string>;
}

export function formatClockTime(value: unknown): string {
  const ts =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Date.parse(value)
        : NaN;
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatRelativeTime(value: unknown, nowMs = Date.now()): string {
  const ts =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Date.parse(value)
        : NaN;
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

export function normalizeWorkspaces(raw: unknown): NormalizedWorkspaceData {
  const rec = isRec(raw) ? raw : {};
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray(rec.items)
      ? rec.items
      : Array.isArray(rec.workspaces)
        ? rec.workspaces
        : [];
  const archivedIds = new Set<string>(
    (Array.isArray(rec.archivedSessionIds)
      ? rec.archivedSessionIds
      : []
    ).filter((x): x is string => typeof x === "string"),
  );
  const pinnedIds = new Set<string>(
    (Array.isArray(rec.pinnedSessionIds) ? rec.pinnedSessionIds : []).filter(
      (x): x is string => typeof x === "string",
    ),
  );
  const projects: string[] = [];
  const entries: Array<{ id: string; title: string; path: string }> = [];
  const bySessionId = new Map<
    string,
    { id: string; title: string; path: string }
  >();
  const byPath = new Map<string, { id: string; title: string; path: string }>();
  for (const item of items) {
    if (!isRec(item)) continue;
    const id = str(item.workspaceId) ?? str(item.id);
    const wsPath = str(item.path) ?? str(item.cwd) ?? "";
    if (wsPath && isInternalMetisControlCwd(wsPath)) continue;
    const title =
      str(item.title) ??
      str(item.name) ??
      (wsPath ? pathBase(wsPath) : (id ?? ""));
    if (!id && !title) continue;
    const entry = { id: id ?? title, title, path: wsPath };
    entries.push(entry);
    if (!projects.includes(title)) projects.push(title);
    if (wsPath) byPath.set(wsPath, entry);
    if (Array.isArray(item.sessionIds)) {
      for (const sid of item.sessionIds)
        if (typeof sid === "string") bySessionId.set(sid, entry);
    }
  }
  return { projects, entries, bySessionId, byPath, archivedIds, pinnedIds };
}

export function buildWorkspaceEntries(
  wsData: NormalizedWorkspaceData,
  prevEntries?: readonly WorkspaceEntry[],
  isOnline = true,
  gitContext?: {
    readonly hostId: string;
    readonly gitStatusByCwd: Readonly<Record<string, WorkspaceGitStatus>>;
  },
): WorkspaceEntry[] {
  const prevById = new Map<string, WorkspaceEntry>();
  const prevByCwd = new Map<string, WorkspaceEntry>();
  if (prevEntries) {
    for (const prev of prevEntries) {
      prevById.set(prev.id, prev);
      const norm = normalizeWorkspacePath(prev.cwd);
      if (norm) prevByCwd.set(norm, prev);
    }
  }
  return wsData.entries.map((entry) => {
    const normPath = normalizeWorkspacePath(entry.path);
    const prev =
      prevById.get(entry.id) ?? (normPath ? prevByCwd.get(normPath) : undefined);
    const cachedGit =
      gitContext && entry.path
        ? gitContext.gitStatusByCwd[workspaceGitKey(gitContext.hostId, entry.path)]
        : undefined;
    const isGitRepo = cachedGit?.isGitRepo ?? prev?.isGitRepo;
    const isWorktree = cachedGit?.isWorktree ?? prev?.isWorktree;
    const mainRepoRoot = isWorktree
      ? resolveMainRepoRootFromGit(cachedGit, prev?.mainRepoRoot)
      : (cachedGit?.mainRepoRoot ?? prev?.mainRepoRoot);
    const isManagedWorktree =
      prev?.isManagedWorktree ??
      (isWorktree && isLikelyManagedWorktreePath(entry.path) ? true : undefined);
    const pathExists = isOnline
      ? (cachedGit?.pathExists ?? prev?.pathExists)
      : undefined;
    const branch =
      cachedGit?.isGitRepo && cachedGit.branch
        ? cachedGit.branch
        : prev?.branch;
    return {
      id: entry.id,
      project: entry.title,
      cwd: entry.path,
      ...(pathExists !== undefined ? { pathExists } : {}),
      ...(isGitRepo !== undefined ? { isGitRepo } : {}),
      ...(isWorktree !== undefined ? { isWorktree } : {}),
      ...(mainRepoRoot ? { mainRepoRoot } : {}),
      ...(isManagedWorktree !== undefined ? { isManagedWorktree } : {}),
      ...(branch !== undefined ? { branch } : {}),
    };
  });
}

export function stripOfflineWorkspacePathStatus(
  entries: readonly WorkspaceEntry[] | undefined,
): readonly WorkspaceEntry[] | undefined {
  if (!entries) return undefined;
  return entries.map((entry) => {
    if (entry.pathExists === undefined) return { ...entry };
    const { pathExists: _drop, ...rest } = entry;
    return rest;
  });
}

function normalizeSessionSubagentMode(
  raw: unknown,
): "one-shot" | "continuable" | "unknown" | undefined {
  const mode = normalizeProtocolSubagentMode(raw);
  return mode && mode !== "external" ? mode : undefined;
}

function normalizeSubagentChildMode(
  raw: unknown,
): "one-shot" | "continuable" | "external" | "unknown" {
  return normalizeProtocolSubagentMode(raw) ?? "unknown";
}

export function parseSubagentTiming(
  raw: unknown,
): SessionItem["subagentTiming"] {
  if (!isRec(raw)) return undefined;
  const settledMs = num(raw.settledMs);
  let active: { since: number; through: number } | undefined;
  if (isRec(raw.active)) {
    const since = num(raw.active.since);
    const through = num(raw.active.through);
    if (since !== undefined && through !== undefined) {
      active = { since, through };
    }
  }
  const lastTurnCompleted =
    typeof raw.lastTurnCompleted === "boolean"
      ? raw.lastTurnCompleted
      : undefined;
  if (
    settledMs === undefined &&
    active === undefined &&
    lastTurnCompleted === undefined
  ) {
    return undefined;
  }
  return {
    settledMs: settledMs ?? 0,
    ...(active ? { active } : {}),
    ...(lastTurnCompleted !== undefined ? { lastTurnCompleted } : {}),
  };
}

export function parseSubagentCatalog(
  raw: unknown,
): SessionItem["subagentChildren"] {
  type ChildEntry = NonNullable<SessionItem["subagentChildren"]>[number];
  const parseEntry = (item: unknown, fallbackId?: string): ChildEntry | null => {
    if (!isRec(item)) return null;
    const id =
      str(item.id) ??
      str(item.childSessionId) ??
      str(item.sessionId) ??
      fallbackId;
    if (!id) return null;
    const createdAt =
      num(item.createdAt) ??
      (typeof item.createdAt === "string"
        ? (() => {
            const parsed = Date.parse(item.createdAt);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
          })()
        : undefined);
    const mode = normalizeSubagentChildMode(item.mode);
    const label = str(item.label);
    const name = str(item.name);
    return {
      id,
      ...(createdAt !== undefined ? { createdAt } : {}),
      mode,
      ...(label ? { label } : {}),
      ...(name ? { name } : {}),
    };
  };

  const list = Array.isArray(raw)
    ? raw
    : isRec(raw)
      ? Array.isArray(raw.children)
        ? raw.children
        : Array.isArray(raw.items)
          ? raw.items
          : Array.isArray(raw.entries)
            ? raw.entries
            : Array.isArray(raw.subagents)
              ? raw.subagents
              : null
      : null;

  const out: ChildEntry[] = [];
  if (list) {
    for (const item of list) {
      const entry = parseEntry(item);
      if (entry) out.push(entry);
    }
  } else if (isRec(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      if (!key.trim() || !isRec(val)) continue;
      const entry = parseEntry(val, key.trim());
      if (entry) out.push(entry);
    }
  }
  return out.length > 0 ? out : undefined;
}

export function extractDshModelSelection(
  proj: Rec | null | undefined,
  fallback?: Rec | null,
  opts?: { readonly preferLastUsed?: boolean },
): {
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
} {
  const modelSel =
    proj && isRec(proj.modelSelection) ? proj.modelSelection : null;
  const lastUsedSel =
    modelSel && isRec(modelSel.lastUsed) ? modelSel.lastUsed : null;
  const nextSel = modelSel && isRec(modelSel.next) ? modelSel.next : null;
  const hasModelOrProvider = (rec: Rec | null): rec is Rec =>
    Boolean(rec && (str(rec.model) || str(rec.provider)));
  const activeSel = opts?.preferLastUsed
    ? hasModelOrProvider(lastUsedSel)
      ? lastUsedSel
      : hasModelOrProvider(nextSel)
        ? nextSel
        : modelSel
    : hasModelOrProvider(nextSel)
      ? nextSel
      : hasModelOrProvider(lastUsedSel)
        ? lastUsedSel
        : modelSel;
  const projModelObj = proj && isRec(proj.model) ? proj.model : null;
  const fbModelObj = fallback && isRec(fallback.model) ? fallback.model : null;

  const provider =
    str(activeSel?.provider) ??
    str(fallback?.provider) ??
    str(projModelObj?.provider) ??
    str(fbModelObj?.provider);
  const model =
    str(activeSel?.model) ??
    str(fallback?.model) ??
    str(projModelObj?.model) ??
    str(fbModelObj?.model);
  const effort =
    str(activeSel?.reasoningEffort) ??
    str(activeSel?.effort) ??
    str(fallback?.reasoningEffort) ??
    str(fallback?.effort) ??
    str(projModelObj?.reasoningEffort) ??
    str(projModelObj?.effort) ??
    str(fbModelObj?.reasoningEffort) ??
    str(fbModelObj?.effort);

  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function applySubagentProjectionsToSession(
  session: SessionItem,
  proj: Rec,
): boolean {
  let changed = false;
  if (isRec(proj.subagent)) {
    const mode = normalizeSessionSubagentMode(proj.subagent.mode);
    if (mode && session.subagentMode !== mode) {
      session.subagentMode = mode;
      changed = true;
    }
    const label = str(proj.subagent.label);
    if (label && session.subagentLabel !== label) {
      session.subagentLabel = label;
      if (
        session.origin === "subagent" &&
        (!session.title || session.title === DEFAULT_SESSION_TITLE)
      ) {
        session.title = label;
      }
      changed = true;
    }
    const name = str(proj.subagent.name);
    if (name && session.subagentName !== name) {
      session.subagentName = name;
      changed = true;
    }
  }
  if ("subagentTiming" in proj) {
    const timing = parseSubagentTiming(proj.subagentTiming);
    if (timing) {
      session.subagentTiming = timing;
      changed = true;
    }
  }
  if ("subagentCatalog" in proj) {
    const children = parseSubagentCatalog(proj.subagentCatalog);
    if (children) {
      session.subagentChildren = children;
      changed = true;
    }
  }
  return changed;
}

export function normalizeSessions(
  raw: unknown,
  host: HostNode,
  ws: NormalizedWorkspaceData,
): SessionItem[] {
  const rec = isRec(raw) ? raw : {};
  const rows = Array.isArray(raw)
    ? raw
    : Array.isArray(rec.sessions)
      ? rec.sessions
      : Array.isArray(rec.items)
        ? rec.items
        : [];
  const entries: Array<{
    item: SessionItem;
    explicitTitle: string | undefined;
    ownSubagentLabel: string | undefined;
    hasMatchedWorkspace: boolean;
  }> = [];
  for (const row of rows) {
    if (!isRec(row)) continue;
    const id = str(row.sessionId) ?? str(row.id);
    if (!id) continue;
    const proj =
      isRec(row.projections) && isRec(row.projections.values)
        ? row.projections.values
        : {};
    const rawCwdForOrigin = str(row.cwd) ?? str(proj.cwd);
    const rawParentForOrigin = str(row.parentSessionId);
    const origin: SessionItem["origin"] =
      row.origin === "subagent"
        ? "subagent"
        : row.origin === "sidecar" ||
            (!rawParentForOrigin &&
              isInternalMetisSidecarCwd(rawCwdForOrigin))
          ? "sidecar"
          : undefined;
    const projSub = isRec(proj.subagent) ? proj.subagent : null;
    const subagentMode = normalizeSessionSubagentMode(
      projSub?.mode ?? row.subagentMode,
    );
    const subagentSource =
      parseHostSessionSubagentSource(row.subagentSource) ??
      (origin === "subagent" ? "dsh-native" : undefined);
    const subagentLabel = str(projSub?.label) ?? str(row.subagentLabel);
    const subagentName = str(projSub?.name) ?? str(row.subagentName);
    const subagentTiming = parseSubagentTiming(proj.subagentTiming);
    const subagentChildren = parseSubagentCatalog(proj.subagentCatalog);
    const agentPreset = str(row.agentPreset) ?? str(proj.agentPreset);
    const permissionPreset = mapDshPermissionPreset(
      isRec(proj.permissions)
        ? proj.permissions.currentValue
        : row.permissionPreset,
    );
    const agentAvailable =
      typeof row.agentAvailable === "boolean" ? row.agentAvailable : undefined;
    const blank = typeof row.blank === "boolean" ? row.blank : undefined;
    const cwd = str(row.cwd) ?? str(proj.cwd) ?? "";
    const matchedWs =
      ws.bySessionId.get(id) ??
      (cwd
        ? (ws.byPath.get(cwd) ??
          ws.entries.find((e) => sameWorkspacePath(e.path, cwd)))
        : undefined);
    const effectiveCwd = cwd || matchedWs?.path || "";
    const matchedHostWs = effectiveCwd
      ? host.workspaceEntries?.find((e) => sameWorkspacePath(e.cwd, effectiveCwd))
      : undefined;
    const hasMatchedWorkspace = Boolean(matchedWs || matchedHostWs);
    const isWorktree =
      row.isWorktree === true ||
      proj.isWorktree === true ||
      matchedHostWs?.isWorktree === true
        ? true
        : undefined;
    const rawRepoRoot = str(row.repoRoot) ?? str(proj.repoRoot);
    const rawMainRepoRoot = str(row.mainRepoRoot) ?? str(proj.mainRepoRoot);
    const mainRepoRoot = isWorktree
      ? resolveMainRepoRootFromGit(
          {
            cwd: effectiveCwd,
            isWorktree: true,
            repoRoot: rawRepoRoot,
            mainRepoRoot: rawMainRepoRoot,
          },
          matchedHostWs?.mainRepoRoot,
        )
      : (rawMainRepoRoot ?? rawRepoRoot);
    const repoRoot = isWorktree ? mainRepoRoot : rawRepoRoot;
    const isManagedWorktree = isWorktree
      ? matchedHostWs?.isManagedWorktree ||
        isLikelyManagedWorktreePath(effectiveCwd) ||
        undefined
      : undefined;
    const mainHostWs =
      isWorktree && mainRepoRoot
        ? (host.workspaceEntries?.find(
            (e) => !e.isWorktree && sameWorkspacePath(e.cwd, mainRepoRoot),
          ) ??
          host.workspaceEntries?.find((e) =>
            sameWorkspacePath(e.cwd, mainRepoRoot),
          ))
        : undefined;
    const mainRawWs =
      isWorktree && mainRepoRoot
        ? ws.entries.find((e) => sameWorkspacePath(e.path, mainRepoRoot))
        : undefined;
    const project =
      isWorktree && mainRepoRoot
        ? (mainHostWs?.project ??
          mainRawWs?.title ??
          pathBaseName(mainRepoRoot) ??
          matchedWs?.title ??
          host.name)
        : (matchedWs?.title ?? (effectiveCwd ? pathBase(effectiveCwd) : host.name));
    const explicitTitle =
      str(row.title) ?? str(proj.title) ?? str(proj.sessionTitle);
    const title = explicitTitle ?? DEFAULT_SESSION_TITLE;
    const archived = ws.archivedIds.has(id) || row.archived === true;
    const pinned = ws.pinnedIds.has(id) || row.pinned === true;
    const running = row.running === true || row.status === "running";
    const hasErrorState = row.state === "error" || row.status === "error";
    const activeProjQuestion =
      !archived && Object.keys(proj).length > 0
        ? extractActiveQuestionFromProjections(id, { values: proj }).question
        : null;
    const hostState: HostSessionState = archived
      ? "archived"
      : activeProjQuestion
        ? "question"
        : running
          ? "running"
          : hasErrorState
            ? "error"
            : "idle";
    const lastTurnError = str(row.errorMessage) ?? str(row.lastError);
    const branch =
      str(row.branch) ?? str(proj.gitBranch) ?? str(proj.branch) ?? "";
    const modelSel = extractDshModelSelection(proj, row, {
      preferLastUsed: origin === "subagent" && subagentMode !== "continuable",
    });
    const provider = modelSel.provider;
    const model = modelSel.model;
    const effort = modelSel.effort;
    const updatedAtMs =
      typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt)
        ? row.updatedAt
        : typeof row.updatedAt === "string"
          ? (() => {
              const parsed = Date.parse(row.updatedAt);
              return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
            })()
          : undefined;
    const cwdExists =
      typeof matchedHostWs?.pathExists === "boolean"
        ? matchedHostWs.pathExists
        : undefined;
    const asOfSeq = num(row.asOfSeq) ?? num(row.lastSeq);
    const parentSessionId =
      str(row.parentSessionId) ?? str(projSub?.parentSessionId);
    const workId = str(row.workId) as SessionItem["workId"] | undefined;
    const rawWorkContextMeta = isRec(row.workContextMeta)
      ? row.workContextMeta
      : undefined;
    const workContextMeta: SessionItem["workContextMeta"] =
      rawWorkContextMeta &&
      typeof rawWorkContextMeta.workId === "string" &&
      typeof rawWorkContextMeta.injected === "boolean" &&
      typeof rawWorkContextMeta.deliveryMode === "string" &&
      typeof rawWorkContextMeta.injectedRevision === "number" &&
      typeof rawWorkContextMeta.byteLength === "number" &&
      Array.isArray(rawWorkContextMeta.sections) &&
      typeof rawWorkContextMeta.artifactCount === "number" &&
      typeof rawWorkContextMeta.blockerCount === "number"
        ? {
            ...(rawWorkContextMeta as unknown as NonNullable<
              SessionItem["workContextMeta"]
            >),
            sections: rawWorkContextMeta.sections.filter(
              (s): s is string => typeof s === "string",
            ),
          }
        : undefined;
    const item: SessionItem = {
      id,
      ...(workId ? { workId } : {}),
      ...(workContextMeta ? { workContextMeta } : {}),
      title,
      hostId: host.id,
      hostName: host.name,
      isRemote: !host.isLocal,
      project,
      workspaceId: matchedWs?.id,
      cwd: effectiveCwd,
      branch,
      ...(isWorktree !== undefined ? { isWorktree } : {}),
      ...(isManagedWorktree !== undefined ? { isManagedWorktree } : {}),
      ...(repoRoot ? { repoRoot } : {}),
      ...(mainRepoRoot ? { mainRepoRoot } : {}),
      ...(!isWorktree && branch ? { baselineBranch: branch } : {}),
      status: archived
        ? "archived"
        : activeProjQuestion
          ? "question"
          : running
            ? "running"
            : "idle",
      hostState,
      ...(lastTurnError ? { lastTurnError } : {}),
      unread: false,
      pinned,
      archived,
      updatedLabel: formatRelativeTime(row.updatedAt),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      ...(asOfSeq !== undefined ? { asOfSeq } : {}),
      ...(cwdExists !== undefined ? { cwdExists } : {}),
      parentSessionId,
      ...(origin ? { origin } : {}),
      ...(subagentMode ? { subagentMode } : {}),
      ...(subagentSource ? { subagentSource } : {}),
      ...(subagentLabel ? { subagentLabel } : {}),
      ...(subagentName ? { subagentName } : {}),
      ...(subagentTiming ? { subagentTiming } : {}),
      ...(subagentChildren ? { subagentChildren } : {}),
      ...(agentPreset ? { agentPreset } : {}),
      ...(permissionPreset ? { permissionPreset } : {}),
      ...(agentAvailable !== undefined ? { agentAvailable } : {}),
      ...(blank !== undefined ? { blank } : {}),
      provider,
      model,
      effort,
      telemetry: {
        hostName: host.name,
        branch,
        mcpConnected: 0,
        backgroundJobs: running ? 1 : 0,
        tokPerSec: 0,
        cacheHitPct: 0,
        contextPct: 0,
        contextTokens: "",
      },
    };
    if (Object.keys(proj).length > 0) {
      applyProjectionsToTelemetry(item.telemetry, proj);
    }
    entries.push({
      item,
      explicitTitle,
      ownSubagentLabel: subagentLabel,
      hasMatchedWorkspace,
    });
  }

  // Second pass: cross-reference parent subagentChildren catalog, title fallback, and workspace inheritance.
  const metaById = new Map(entries.map((e) => [e.item.id, e]));
  const catalogByChildId = new Map<
    string,
    {
      parentId: string;
      entry: NonNullable<SessionItem["subagentChildren"]>[number];
    }
  >();
  for (const { item } of entries) {
    if (!item.subagentChildren) continue;
    for (const child of item.subagentChildren) {
      catalogByChildId.set(child.id, { parentId: item.id, entry: child });
    }
  }

  for (const entry of entries) {
    const { item } = entry;
    if (item.origin !== "subagent") continue;

    const cat = catalogByChildId.get(item.id);
    if (!item.parentSessionId && cat?.parentId) {
      item.parentSessionId = cat.parentId;
    }
    if (cat) {
      if (cat.entry.name && !item.subagentName) {
        item.subagentName = cat.entry.name;
      }
      if (cat.entry.label && !item.subagentLabel) {
        item.subagentLabel = cat.entry.label;
      }
      if (
        !item.subagentMode &&
        cat.entry.mode &&
        cat.entry.mode !== "external"
      ) {
        item.subagentMode = cat.entry.mode;
      }
    }

    item.title =
      entry.explicitTitle ||
      entry.ownSubagentLabel ||
      cat?.entry.label ||
      cat?.entry.name ||
      item.subagentName ||
      DEFAULT_SESSION_TITLE;

    if (!entry.hasMatchedWorkspace && item.parentSessionId) {
      let ancestorId: string | undefined = item.parentSessionId;
      const visited = new Set<string>([item.id]);
      let resolvedAncestor: SessionItem | undefined;
      while (ancestorId && !visited.has(ancestorId)) {
        visited.add(ancestorId);
        const ancMeta = metaById.get(ancestorId);
        if (!ancMeta) break;
        resolvedAncestor = ancMeta.item;
        if (ancMeta.hasMatchedWorkspace) break;
        ancestorId = ancMeta.item.parentSessionId;
      }
      if (resolvedAncestor) {
        if (resolvedAncestor.project) item.project = resolvedAncestor.project;
        if (resolvedAncestor.cwd) item.cwd = resolvedAncestor.cwd;
        if (!item.workspaceId && resolvedAncestor.workspaceId) {
          item.workspaceId = resolvedAncestor.workspaceId;
        }
      }
    }
  }

  const items = entries.map((e) => e.item);
  propagateArchivedToDescendants(items);
  return items;
}

function extractLocalizedText(v: unknown): string | undefined {
  const direct = str(v);
  if (direct) return direct;
  if (!isRec(v)) return undefined;
  const preferred = str(v["zh-CN"]) ?? str(v.zh) ?? str(v[""]) ?? str(v.en);
  if (preferred) return preferred;
  for (const val of Object.values(v)) {
    const candidate = str(val);
    if (candidate) return candidate;
  }
  return undefined;
}

interface SchemasteryEnv {
  readonly refs: Rec | null;
}

function resolveRef(
  node: unknown,
  env: SchemasteryEnv,
  visited: Set<string>,
): Rec | null {
  if (typeof node === "number" || typeof node === "string") {
    if (!env.refs) return null;
    const refId = String(node);
    if (visited.has(refId)) return null;
    const target = env.refs[refId];
    if (!isRec(target)) return null;
    visited.add(refId);
    return target;
  }
  return isRec(node) ? node : null;
}

function mergeSchemaMeta(outer: Rec, inner: Rec): Rec {
  const merged: Rec = { ...inner };
  for (const key of [
    "title",
    "description",
    "default",
    "role",
    "secret",
    "min",
    "max",
    "step",
    "required",
  ]) {
    if (outer[key] !== undefined && merged[key] === undefined)
      merged[key] = outer[key];
  }
  return merged;
}

function collectObjectDict(
  node: Rec,
  env: SchemasteryEnv,
  visited: Set<string>,
): Rec {
  const rawType = str(node.type);
  if (rawType === "intersect" && Array.isArray(node.list)) {
    const merged: Rec = {};
    for (const branchRef of node.list) {
      const branch = resolveRef(branchRef, env, new Set(visited));
      if (!branch) continue;
      Object.assign(merged, collectObjectDict(branch, env, new Set(visited)));
    }
    return merged;
  }
  if (
    (rawType === "transform" || rawType === "lazy") &&
    node.inner !== undefined
  ) {
    const inner = resolveRef(node.inner, env, new Set(visited));
    return inner ? collectObjectDict(inner, env, new Set(visited)) : {};
  }
  if (isRec(node.dict)) return node.dict;
  if (isRec(node.properties)) return node.properties;
  return {};
}

function isNullishConst(node: Rec): boolean {
  return (
    node.type === "const" && (node.value === null || node.value === undefined)
  );
}

function schemasteryToField(
  key: string,
  rawNode: unknown,
  env: SchemasteryEnv,
  secretKeys: ReadonlySet<string>,
  prefix: string,
  visited: Set<string>,
  inheritedMeta: Rec = {},
): SchemaFieldDescriptor | null {
  const node = resolveRef(rawNode, env, visited);
  if (!node) return null;
  const meta = mergeSchemaMeta(
    inheritedMeta,
    isRec(node.meta) ? node.meta : {},
  );
  const fullPath = prefix ? `${prefix}.${key}` : key;
  const rawType =
    str(node.type) ??
    (isRec(node.dict) || isRec(node.properties) ? "object" : "string");
  const isSecret =
    secretKeys.has(fullPath) || meta.role === "secret" || meta.secret === true;
  const label = extractLocalizedText(meta.title) ?? key;
  const description = extractLocalizedText(meta.description);
  const base = {
    key,
    label,
    description,
    defaultValue: meta.default,
    required: meta.required === true ? true : undefined,
  };

  if (isSecret) return { ...base, type: "secret" };

  if (
    (rawType === "transform" || rawType === "lazy") &&
    node.inner !== undefined
  ) {
    return schemasteryToField(
      key,
      node.inner,
      env,
      secretKeys,
      prefix,
      new Set(visited),
      meta,
    );
  }

  if (rawType === "boolean") return { ...base, type: "boolean" };

  if (
    rawType === "number" ||
    rawType === "natural" ||
    rawType === "integer" ||
    rawType === "percent"
  ) {
    const min =
      num(meta.min) ??
      (rawType === "natural" || rawType === "percent" ? 0 : undefined);
    const max = num(meta.max) ?? (rawType === "percent" ? 1 : undefined);
    const step =
      num(meta.step) ??
      (rawType === "natural" || rawType === "integer"
        ? 1
        : rawType === "percent"
          ? 0.01
          : undefined);
    return { ...base, type: "number", min, max, step };
  }

  if (rawType === "union" && Array.isArray(node.list)) {
    const branches = node.list
      .map((item) => resolveRef(item, env, new Set(visited)))
      .filter((item): item is Rec => item !== null);
    const nonNull = branches.filter((b) => !isNullishConst(b));
    const constOptions: SchemaSelectOption[] = nonNull
      .filter(
        (b) =>
          b.type === "const" &&
          (typeof b.value === "string" || typeof b.value === "number"),
      )
      .map((b) => ({
        value: String(b.value),
        label:
          extractLocalizedText(
            isRec(b.meta) ? b.meta.description : undefined,
          ) ?? String(b.value),
      }));
    if (constOptions.length > 0 && constOptions.length === nonNull.length) {
      return { ...base, type: "select", options: constOptions };
    }
    if (nonNull.length === 1) {
      return schemasteryToField(
        key,
        nonNull[0],
        env,
        secretKeys,
        prefix,
        new Set(visited),
        meta,
      );
    }
    if (constOptions.length > 0) {
      return { ...base, type: "select", options: constOptions };
    }
  }

  if (rawType === "intersect" && Array.isArray(node.list)) {
    const mergedDict = collectObjectDict(node, env, new Set(visited));
    const fields = Object.entries(mergedDict)
      .map(([k, v]) =>
        schemasteryToField(k, v, env, secretKeys, fullPath, new Set(visited)),
      )
      .filter((f): f is SchemaFieldDescriptor => f !== null);
    return { ...base, type: "object", fields };
  }

  if (rawType === "array") {
    const inner = resolveRef(node.inner, env, new Set(visited));
    const innerType = inner ? str(inner.type) : undefined;
    const isNumItem =
      innerType === "number" ||
      innerType === "natural" ||
      innerType === "integer" ||
      innerType === "percent";
    return {
      ...base,
      type: "array",
      itemType: isNumItem ? "number" : "string",
    };
  }

  if (rawType === "dict") {
    return { ...base, type: "object" };
  }

  if (rawType === "object" && (isRec(node.dict) || isRec(node.properties))) {
    const dict = isRec(node.dict) ? node.dict : (node.properties as Rec);
    const fields = Object.entries(dict)
      .map(([k, v]) =>
        schemasteryToField(k, v, env, secretKeys, fullPath, new Set(visited)),
      )
      .filter((f): f is SchemaFieldDescriptor => f !== null);
    return { ...base, type: "object", fields };
  }

  return { ...base, type: "string" };
}

const EXCLUDED_NAMESPACES = new Set([
  "locale",
  "agent-default-model",
  "permission",
  "agent-preset-registry",
]);

const HOST_NAMESPACE_META: Readonly<
  Record<string, { readonly title: string; readonly description: string }>
> = {
  "mcp-manager": {
    title: "MCP 工具服务",
    description: "配置当前节点挂载的外部 MCP 工具服务器",
  },
  "bash-sandbox": {
    title: "命令执行沙箱",
    description: "限制 Agent 执行终端命令的超时与输出上限",
  },
  "pwsh-sandbox": {
    title: "PowerShell 沙箱",
    description: "限制 Windows PowerShell 命令执行的超时与输出上限",
  },
  "agent-loop": {
    title: "运行轮次与限制",
    description: "控制单轮对话的最大步数与运行策略",
  },
  subagent: { title: "子智能体", description: "限制并发子任务数量与嵌套层级" },
  "subagent-model-selection-settings": {
    title: "子智能体模型选择",
    description: "配置子任务默认使用的模型与切换策略",
  },
  web: {
    title: "联网搜索与抓取",
    description: "配置默认网页搜索与正文抓取服务",
  },
  "web-deepseek-api": {
    title: "网页抓取服务 (DeepSeek)",
    description: "配置 DeepSeek 网页正文抓取接口参数",
  },
  "web-search-deepseek": {
    title: "联网搜索服务 (DeepSeek)",
    description: "配置 DeepSeek 网页搜索接口与结果上限",
  },
  "session-log-deepseek": {
    title: "会话日志归档",
    description: "控制当前节点历史会话日志的记录与保留策略",
  },
};

function isExcludedNamespace(ns: string, view: Rec, schemaMeta: Rec): boolean {
  if (view.autoGenerate === false || schemaMeta.autoGenerate === false)
    return true;
  if (isRec(view.meta) && view.meta.autoGenerate === false) return true;
  if (EXCLUDED_NAMESPACES.has(ns)) return true;
  return ns.startsWith("ui-") || ns.startsWith("llm-");
}

export function normalizeSettingsDescribe(
  raw: unknown,
): SettingsNamespaceSchema[] {
  const list =
    isRec(raw) && Array.isArray(raw.namespaces)
      ? raw.namespaces
      : Array.isArray(raw)
        ? raw
        : [];
  const writable =
    isRec(raw) && typeof raw.writable === "boolean" ? raw.writable : undefined;
  const out: SettingsNamespaceSchema[] = [];
  for (const view of list) {
    if (!isRec(view)) continue;
    const ns = str(view.ns) ?? str(view.namespace);
    if (!ns) continue;
    const rawSchema = isRec(view.schema) ? view.schema : {};
    const isEnvelope =
      (typeof rawSchema.uid === "number" ||
        typeof rawSchema.uid === "string") &&
      isRec(rawSchema.refs);
    const env: SchemasteryEnv = {
      refs: isEnvelope ? (rawSchema.refs as Rec) : null,
    };
    const rootVisited = new Set<string>();
    const rootNode = isEnvelope
      ? (resolveRef(rawSchema.uid, env, rootVisited) ?? {})
      : rawSchema;
    const meta = isRec(rootNode.meta) ? rootNode.meta : {};
    if (isExcludedNamespace(ns, view, meta)) continue;
    const secretKeys = new Set<string>();
    const secretStates: Record<string, boolean> = {};
    if (Array.isArray(view.secrets)) {
      for (const s of view.secrets) {
        if (isRec(s) && Array.isArray(s.path)) {
          const keyPath = s.path.map(String).join(".");
          secretKeys.add(keyPath);
          secretStates[keyPath] = s.set === true;
        }
      }
    }
    const dict = collectObjectDict(rootNode, env, new Set(rootVisited));
    const fields = Object.entries(dict)
      .map(([k, v]) =>
        schemasteryToField(k, v, env, secretKeys, "", new Set(rootVisited)),
      )
      .filter((f): f is SchemaFieldDescriptor => f !== null);
    const mapped = HOST_NAMESPACE_META[ns];
    const revision = num(view.revision);
    out.push({
      namespace: ns,
      title: mapped?.title ?? extractLocalizedText(meta.title) ?? ns,
      description:
        mapped?.description ?? extractLocalizedText(meta.description) ?? "",
      fields,
      values: isRec(view.value) ? { ...view.value } : {},
      ...(revision !== undefined ? { revision } : {}),
      ...(writable !== undefined ? { writable } : {}),
      ...(Object.keys(secretStates).length > 0 ? { secretStates } : {}),
    });
  }
  return out;
}

export function normalizeWorkspaceFiles(
  raw: unknown,
  opts?: { readonly preserveOrder?: boolean },
): WorkspaceFileNode[] {
  if (Array.isArray(raw)) return raw as WorkspaceFileNode[];
  if (!isRec(raw) || !Array.isArray(raw.entries)) return [];
  const basePath =
    typeof raw.path === "string" ? raw.path.replace(/^\/+|\/+$/g, "") : "";
  const out: WorkspaceFileNode[] = [];
  for (const entry of raw.entries) {
    if (!isRec(entry)) continue;
    const name = str(entry.name);
    if (!name) continue;
    const entryType = str(entry.type);
    if (entryType !== "directory" && entryType !== "file") continue;
    const rawEntryPath = str(entry.path)
      ?.replace(/\\/g, "/")
      .replace(/^\.\/+/, "")
      .replace(/^\/+|\/+$/g, "");
    const path = rawEntryPath || (basePath ? `${basePath}/${name}` : name);
    const externalSymlink = entry.externalSymlink === true;
    const resolvedPath = str(entry.resolvedPath);
    out.push({
      path,
      name,
      kind: entryType === "directory" ? "dir" : "file",
      ...(externalSymlink ? { externalSymlink: true } : {}),
      ...(resolvedPath ? { resolvedPath } : {}),
    });
  }
  if (!opts?.preserveOrder) {
    out.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
  }
  return out;
}

export function normalizeWorkspaceFilesResponse(
  raw: unknown,
  opts?: { readonly preserveOrder?: boolean },
): WorkspaceFilesSearchResult {
  const entries = normalizeWorkspaceFiles(raw, opts);
  const truncated = isRec(raw) && raw.truncated === true;
  return { entries, truncated };
}

export function normalizeWorkspaceFileText(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (isRec(raw) && typeof raw.text === "string") return raw.text;
  return null;
}

export function normalizeWorkspaceFileDetail(
  raw: unknown,
  fallbackPath: string,
): WorkspaceFileReadData | null {
  if (typeof raw === "string") {
    return {
      path: fallbackPath,
      text: raw,
      binary: false,
      truncated: false,
      size: raw.length,
    };
  }
  if (!isRec(raw)) return null;
  const resolvedPath = str(raw.path) ?? fallbackPath;
  const text = typeof raw.text === "string" ? raw.text : null;
  const binary = raw.binary === true;
  const truncated = raw.truncated === true;
  const size = num(raw.size) ?? (text !== null ? text.length : 0);
  const totalLines = num(raw.totalLines);
  const lines = num(raw.lines);
  const startLine = num(raw.startLine);
  const endLine = num(raw.endLine);
  const eof = typeof raw.eof === "boolean" ? raw.eof : undefined;
  const mtimeMs = num(raw.mtimeMs);
  const mimeType = str(raw.mimeType);
  const imageBase64 =
    typeof raw.imageBase64 === "string" && raw.imageBase64.length > 0
      ? raw.imageBase64
      : undefined;
  const oversized =
    typeof raw.oversized === "boolean" ? raw.oversized : undefined;
  const maxImageBytes = num(raw.maxImageBytes);
  return {
    path: resolvedPath,
    text,
    binary,
    truncated,
    ...(totalLines !== undefined ? { totalLines } : {}),
    ...(lines !== undefined ? { lines } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(eof !== undefined ? { eof } : {}),
    size,
    ...(mtimeMs !== undefined ? { mtimeMs } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(imageBase64 ? { imageBase64 } : {}),
    ...(oversized !== undefined ? { oversized } : {}),
    ...(maxImageBytes !== undefined ? { maxImageBytes } : {}),
  };
}

function normalizeDiffLines(
  rawLines: unknown,
  oldStart: number,
  newStart: number,
): DiffLine[] {
  if (!Array.isArray(rawLines)) return [];
  const lines: DiffLine[] = [];
  let oldCursor = oldStart;
  let newCursor = newStart;
  for (const item of rawLines) {
    if (typeof item === "string") {
      if (item.startsWith("+")) {
        lines.push({ type: "add", newLine: newCursor, content: item.slice(1) });
        newCursor += 1;
      } else if (item.startsWith("-")) {
        lines.push({ type: "del", oldLine: oldCursor, content: item.slice(1) });
        oldCursor += 1;
      } else if (item.startsWith(" ")) {
        lines.push({
          type: "context",
          oldLine: oldCursor,
          newLine: newCursor,
          content: item.slice(1),
        });
        oldCursor += 1;
        newCursor += 1;
      } else if (item === "") {
        lines.push({
          type: "context",
          oldLine: oldCursor,
          newLine: newCursor,
          content: "",
        });
        oldCursor += 1;
        newCursor += 1;
      } else if (item.startsWith("\\")) {
        continue;
      } else {
        lines.push({
          type: "context",
          oldLine: oldCursor,
          newLine: newCursor,
          content: item,
        });
        oldCursor += 1;
        newCursor += 1;
      }
      continue;
    }
    if (!isRec(item)) continue;
    const rawType = item.type;
    if (rawType !== "add" && rawType !== "del" && rawType !== "context")
      continue;
    const content = typeof item.content === "string" ? item.content : "";
    if (rawType === "add") {
      const newLine = num(item.newLine) ?? newCursor;
      newCursor = newLine + 1;
      lines.push({ type: "add", newLine, content });
    } else if (rawType === "del") {
      const oldLine = num(item.oldLine) ?? oldCursor;
      oldCursor = oldLine + 1;
      lines.push({ type: "del", oldLine, content });
    } else {
      const oldLine = num(item.oldLine) ?? oldCursor;
      const newLine = num(item.newLine) ?? newCursor;
      oldCursor = oldLine + 1;
      newCursor = newLine + 1;
      lines.push({ type: "context", oldLine, newLine, content });
    }
  }
  return lines;
}

function normalizeDiffHunks(rawHunks: unknown): DiffHunk[] {
  if (!Array.isArray(rawHunks)) return [];
  const hunks: DiffHunk[] = [];
  for (const rawHunk of rawHunks) {
    if (!isRec(rawHunk)) continue;
    const oldStart = num(rawHunk.oldStart) ?? 0;
    const oldLines = num(rawHunk.oldLines) ?? 0;
    const newStart = num(rawHunk.newStart) ?? 0;
    const newLines = num(rawHunk.newLines) ?? 0;
    const header =
      str(rawHunk.header) ??
      `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`;
    const lines = normalizeDiffLines(rawHunk.lines, oldStart, newStart);
    hunks.push({ header, oldStart, oldLines, newStart, newLines, lines });
  }
  return hunks;
}

function normalizeDiffFileEntry(raw: unknown): DiffFileEntry | null {
  if (!isRec(raw)) return null;
  const path = str(raw.path) ?? str(raw.display);
  if (!path) return null;
  const oldPath = str(raw.oldPath);
  const diffObj = isRec(raw.diff) ? raw.diff : null;
  const rawKind = str(raw.kind) ?? (diffObj ? str(diffObj.kind) : undefined);
  const kind: DiffFileEntry["kind"] =
    rawKind === "text" || rawKind === "binary" || rawKind === "oversized"
      ? rawKind
      : undefined;
  const coarse =
    typeof raw.coarse === "boolean"
      ? raw.coarse
      : diffObj && typeof diffObj.coarse === "boolean"
        ? diffObj.coarse
        : undefined;
  const fileIndex = num(raw.fileIndex);
  const hunks = normalizeDiffHunks(
    Array.isArray(raw.hunks) ? raw.hunks : diffObj?.hunks,
  );
  const hunksLoaded =
    typeof raw.hunksLoaded === "boolean"
      ? raw.hunksLoaded
      : diffObj !== null ||
        hunks.length > 0 ||
        kind === "binary" ||
        kind === "oversized";
  let hunkAdded = 0;
  let hunkRemoved = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.type === "add") hunkAdded += 1;
      else if (l.type === "del") hunkRemoved += 1;
    }
  }
  const added = num(raw.added) ?? hunkAdded;
  const removed = num(raw.removed) ?? num(raw.deleted) ?? hunkRemoved;
  const rawStatus = str(raw.status);
  let status: DiffFileEntry["status"];
  if (
    rawStatus === "modified" ||
    rawStatus === "added" ||
    rawStatus === "deleted" ||
    rawStatus === "renamed"
  ) {
    status = rawStatus;
  } else if (diffObj && ("before" in diffObj || "after" in diffObj)) {
    status = !diffObj.before
      ? "added"
      : !diffObj.after
        ? "deleted"
        : "modified";
  } else if ("before" in raw || "after" in raw) {
    status = !raw.before ? "added" : !raw.after ? "deleted" : "modified";
  } else if (oldPath && oldPath !== path) {
    status = "renamed";
  } else if (added > 0 && removed === 0 && raw.isNew === true) {
    status = "added";
  } else {
    status = "modified";
  }
  const entryKey = str(raw.entryKey);
  const sourceSessionId = str(raw.sourceSessionId);
  const sourceLabel = str(raw.sourceLabel);
  const sourceCwd = str(raw.sourceCwd);
  const sourceTurnSeq = num(raw.sourceTurnSeq);
  const sourceFileIndex = num(raw.sourceFileIndex);
  const isolatedCwd =
    typeof raw.isolatedCwd === "boolean" ? raw.isolatedCwd : undefined;
  return {
    path,
    ...(oldPath ? { oldPath } : {}),
    status,
    added,
    removed,
    ...(kind ? { kind } : {}),
    ...(coarse !== undefined ? { coarse } : {}),
    ...(fileIndex !== undefined ? { fileIndex } : {}),
    ...(entryKey ? { entryKey } : {}),
    ...(sourceSessionId ? { sourceSessionId } : {}),
    ...(sourceLabel ? { sourceLabel } : {}),
    ...(sourceCwd ? { sourceCwd } : {}),
    ...(sourceTurnSeq !== undefined ? { sourceTurnSeq } : {}),
    ...(sourceFileIndex !== undefined ? { sourceFileIndex } : {}),
    ...(isolatedCwd !== undefined ? { isolatedCwd } : {}),
    hunksLoaded,
    hunks,
  };
}

export function normalizeWorkspaceDiff(raw: unknown): WorkspaceDiffResult {
  if (Array.isArray(raw)) {
    const files: DiffFileEntry[] = [];
    for (const item of raw) {
      const normalized = normalizeDiffFileEntry(item);
      if (normalized) files.push(normalized);
    }
    return { scope: "working-tree", isGitRepo: true, files };
  }
  if (!isRec(raw)) {
    return { scope: "working-tree", files: [] };
  }
  const scope: WorkspaceDiffScope =
    raw.scope === "turn"
      ? "turn"
      : raw.scope === "working-tree"
        ? "working-tree"
        : num(raw.turn) !== undefined ||
            num(raw.turnSeq) !== undefined ||
            typeof raw.expired === "boolean"
          ? "turn"
          : "working-tree";
  const baseSha = str(raw.baseSha);
  const turn = num(raw.turn);
  const turnSeq =
    num(raw.turnSeq) ?? (scope === "turn" ? num(raw.seq) : undefined);
  const isGitRepo =
    typeof raw.isGitRepo === "boolean" ? raw.isGitRepo : undefined;
  const expired = typeof raw.expired === "boolean" ? raw.expired : undefined;
  const truncated =
    typeof raw.truncated === "boolean" ? raw.truncated : undefined;
  const fingerprint = str(raw.fingerprint);
  const fingerprintOnly =
    typeof raw.fingerprintOnly === "boolean" ? raw.fingerprintOnly : undefined;
  const files: DiffFileEntry[] = [];
  if (Array.isArray(raw.files)) {
    for (const item of raw.files) {
      const normalized = normalizeDiffFileEntry(item);
      if (normalized) files.push(normalized);
    }
  }
  return {
    scope,
    ...(baseSha ? { baseSha } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(turnSeq !== undefined ? { turnSeq } : {}),
    ...(isGitRepo !== undefined ? { isGitRepo } : {}),
    ...(expired !== undefined ? { expired } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(fingerprintOnly !== undefined ? { fingerprintOnly } : {}),
    files,
  };
}

export function normalizeMcpStatus(raw: unknown): McpServerSummary[] {
  const rows = Array.isArray(raw)
    ? raw
    : isRec(raw) && Array.isArray(raw.servers)
      ? raw.servers
      : [];
  const out: McpServerSummary[] = [];
  for (const row of rows) {
    if (!isRec(row)) continue;
    const name = str(row.name);
    if (!name) continue;
    const stObj = isRec(row.status) ? row.status : {};
    const rawState = str(row.status) ?? str(stObj.state) ?? "stopped";
    const status: McpServerSummary["status"] =
      rawState === "connected" || rawState === "ready"
        ? "connected"
        : rawState === "connecting" ||
            rawState === "reconnecting" ||
            rawState === "starting"
          ? "connecting"
          : rawState === "failed" || rawState === "error"
            ? "error"
            : "stopped";
    const toolsCount =
      num(row.toolsCount) ??
      num(stObj.toolsCount) ??
      (Array.isArray(stObj.tools) ? stObj.tools.length : undefined);
    const error = str(stObj.lastError) ?? str(stObj.error) ?? str(row.error);
    out.push({ name, status, toolsCount, error });
  }
  return out;
}
