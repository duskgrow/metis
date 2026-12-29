import {
  diffRoleAgainstBuiltin,
  mergeRoleOverridePatch,
  resolveCanonicalRoleId,
} from "@metis/protocol/roles";
import {
  parseSlashCommandLine,
  sanitizeExternalElicitationUrl,
} from "@metis/protocol/runtime";
import { clearSessionUnreadOnSelect } from "./dsh-normalizers";
import { validateWorktreeBranchName } from "./electron-actions";
import { isAcpSessionId } from "./electron-acp";
import {
  splitComposerAttachments,
  toMessageMediaAttachments,
} from "./media-attachments";
import {
  buildBaseWorktreesByRepo,
  buildFixtureSnapshot,
  buildMockEnvSettings,
  DEFAULT_MOCK_PERMISSIONS_BASELINE,
  DEFAULT_MOCK_ROLES,
  DEFAULT_MOCK_SKILLS,
  mockCommandsForSession,
} from "./mock-fixtures";
import { createMockWorkActions } from "./mock-work";
import { createMockFastModelActions } from "./mock-provider-actions";
import {
  APPROVAL_LABEL,
  appendReceiptMessage,
  buildNewSession,
  createMockExtraActions,
  formatSessionMarkdown,
  nextSeqFor,
  recomputeHostCounts,
  slugifyMockWorktreeBranch,
} from "./mock-helpers";
import {
  isLikelyManagedWorktreePath,
  normalizeAdditionalDirectories,
  pathBaseName,
  sameWorkspacePath,
  workspaceGitKey,
} from "./path-utils";
import {
  findRoleSpecById,
  resolveDefaultModelSelection,
  resolveDefaultRoleId,
  resolveRolePresetSyncTarget,
  syncDraftSessionWithRolePreset,
} from "./role-preset-utils";
import {
  effectiveDraftCwd,
  findSlashCommandDescriptor,
  formatSessionCurrentModel,
  formatSessionStatusSummary,
  formatValidPermissionModes,
  isPlanOffArg,
  parseModelCommandArgs,
  parsePermissionModeArg,
  prepareSlashCommandSubmission,
  resolvePlatformCommandName,
  slashCommandCacheKeyForSession,
} from "./slash-commands";
import {
  normalizeDraftGitConfig,
  reconcileActiveSession,
  setWorktreesCacheEntry,
} from "./snapshot-utils";
import {
  collectSubagentDescendantIds,
  findHighestArchivedAncestor,
  isSubtreeBusy,
} from "./session-tree";
import type {
  ActiveWorkspaceContext,
  DesktopSnapshot,
  DraftGitConfig,
  FixtureName,
  MetisRoleSpec,
  PermissionMode,
  RendererBridge,
  SessionItem,
  WorkId,
} from "./types";

function sessionMatchesTargetWorkspace(
  session: SessionItem,
  hostId: string,
  targetCwd: string,
): boolean {
  return (
    session.hostId === hostId &&
    Boolean(session.cwd) &&
    sameWorkspacePath(session.cwd, targetCwd)
  );
}

function sessionOrAncestorMatchesWorkspace(
  sessions: readonly SessionItem[],
  session: SessionItem,
  hostId: string,
  targetCwd: string,
): boolean {
  let cur: SessionItem | undefined = session;
  const visited = new Set<string>();
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    if (sessionMatchesTargetWorkspace(cur, hostId, targetCwd)) return true;
    if (!cur.parentSessionId) break;
    cur = sessions.find((s) => s.id === cur!.parentSessionId);
  }
  return false;
}

export function createMockBridge(fixture: FixtureName): RendererBridge {
  const state = buildFixtureSnapshot(fixture);
  state.diffRevisionByCwd = {};
  const hydrationTarget =
    fixture === "hydrating" ? buildFixtureSnapshot("normal") : null;
  const mockSkillsByNode = new Map<string, import("./types").MetisSkillDetail[]>();
  const getMockSkillsForNode = (nodeId: string): import("./types").MetisSkillDetail[] => {
    let list = mockSkillsByNode.get(nodeId);
    if (!list) {
      list = DEFAULT_MOCK_SKILLS.map((s) => ({ ...s, allowedRoles: [...s.allowedRoles] }));
      mockSkillsByNode.set(nodeId, list);
    }
    return list;
  };
  const listeners = new Set<(snapshot: DesktopSnapshot) => void>();
  let seqCounter = 100;
  const nextId = (prefix: string): string => `${prefix}-${++seqCounter}`;
  let hydrationTimer: ReturnType<typeof setTimeout> | undefined;
  let hydrationApplied = false;

  interface MockPendingDelete {
    readonly undoId: string;
    readonly sessionId: string;
    readonly hostId: string;
    readonly title: string;
    readonly affectedIds: readonly string[];
    readonly force?: boolean;
    readonly expiresAtMs: number;
    readonly wasActive: boolean;
    readonly previousActiveSessionId: string | null;
    readonly removedSessions: readonly { readonly index: number; readonly session: SessionItem }[];
    readonly removedSubagentChildrenByParent: ReadonlyMap<
      string,
      readonly NonNullable<SessionItem["subagentChildren"]>[number][]
    >;
    timer?: ReturnType<typeof setTimeout>;
  }
  const mockPendingDeletes = new Map<string, MockPendingDelete>();

  const syncMockPendingDeleteState = (): void => {
    const ids = new Set<string>();
    let latest: MockPendingDelete | undefined;
    for (const rec of mockPendingDeletes.values()) {
      for (const sid of rec.affectedIds) ids.add(sid);
      latest = rec;
    }
    state.pendingDeleteSessionIds = ids.size > 0 ? Array.from(ids) : [];
    state.lastPendingDelete = latest
      ? {
          undoId: latest.undoId,
          sessionId: latest.sessionId,
          hostId: latest.hostId,
          title: latest.title,
          affectedSessionIds: [...latest.affectedIds],
          ...(latest.force ? { force: true } : {}),
          expiresAtMs: latest.expiresAtMs,
          wasActive: latest.wasActive,
          previousActiveSessionId: latest.previousActiveSessionId,
        }
      : null;
  };

  const commitMockPendingDelete = (rec: MockPendingDelete): void => {
    if (rec.timer !== undefined) {
      clearTimeout(rec.timer);
      rec.timer = undefined;
    }
    mockPendingDeletes.delete(rec.undoId);
    for (const id of rec.affectedIds) {
      delete state.messagesBySession[id];
      delete state.pendingApprovalsBySession[id];
      delete state.pendingQuestionsBySession[id];
      if (state.queuedMessagesBySession) {
        delete state.queuedMessagesBySession[id];
      }
    }
    if (
      state.lastUndoArchive &&
      rec.affectedIds.includes(state.lastUndoArchive.sessionId)
    ) {
      state.lastUndoArchive = null;
    }
    syncMockPendingDeleteState();
    emit();
  };

  const emit = (): void => {
    recomputeHostCounts(state);
    const copy = structuredClone(state);
    listeners.forEach((fn) => fn(copy));
  };

  // Simulate the real Electron bridge: first a synchronous empty snapshot is
  // rendered (no active session), then host hydration asynchronously emits a
  // populated snapshot. This exercises the null -> session transition that
  // SSR snapshot tests and static fixtures never render.
  const scheduleHydration = (): void => {
    if (!hydrationTarget || hydrationApplied || hydrationTimer !== undefined) return;
    hydrationTimer = setTimeout(() => {
      hydrationTimer = undefined;
      hydrationApplied = true;
      Object.assign(state, hydrationTarget);
      emit();
    }, 150);
  };

  const ensureCommandsForSession = (session: SessionItem): void => {
    if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
    const key = slashCommandCacheKeyForSession(session, state.activeProvider);
    state.commandsBySessionKey[key] = [
      ...mockCommandsForSession(session, state.activeProvider),
    ];
  };

  const worktreesByRepo = buildBaseWorktreesByRepo();
  const extra = createMockExtraActions(state, emit, worktreesByRepo);
  const fastModelActions = createMockFastModelActions(state, emit);
  const mockWork = createMockWorkActions(fixture, state, emit);

  const bridge: RendererBridge = {
    ...extra,
    ...fastModelActions,
    ...mockWork,
    async getWorkspaceDiff(nodeId, workspaceId, opts) {
      if (opts?.fingerprintOnly) {
        const scope =
          opts?.mode ?? (opts?.seq !== undefined ? "turn" : "working-tree");
        return {
          scope,
          baseSha: "mock123",
          ...(scope === "turn" && opts?.seq !== undefined
            ? { turnSeq: opts.seq }
            : {}),
          isGitRepo: true,
          fingerprint: "mock-fingerprint",
          fingerprintOnly: true,
          files: [],
        };
      }
      const res = await extra.getWorkspaceDiff(nodeId, workspaceId, opts);
      if (res.scope === "working-tree" && !res.fingerprint) {
        return { ...res, fingerprint: "mock-fingerprint" };
      }
      return res;
    },
    async getSnapshot() {
      return structuredClone(state);
    },
    async refreshLiveState() {
      emit();
    },
    async connectSshNode() {
      return { ok: false, error: "预览模式不支持 SSH 连接" };
    },
    async selectSession(sessionId, _opts) {
      if (state.draftSession) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      state.activeSessionId = sessionId;
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        clearSessionUnreadOnSelect(state.sessions, target);
        state.activeWorkspace = {
          hostId: target.hostId,
          project: target.project,
          cwd: target.cwd,
        };
        ensureCommandsForSession(target);
      }
      emit();
    },
    async selectWorkspace(ctx: ActiveWorkspaceContext, opts) {
      const nextWorkspace: ActiveWorkspaceContext = {
        hostId: ctx.hostId,
        project: ctx.project,
        cwd: ctx.cwd,
        ...(ctx.worktreePath ? { worktreePath: ctx.worktreePath } : {}),
      };
      const targetCwd = ctx.worktreePath || ctx.cwd;
      if (opts?.selectRecentSession !== false) {
        const currentActive = state.activeSessionId
          ? state.sessions.find((s) => s.id === state.activeSessionId)
          : undefined;
        if (
          currentActive &&
          !currentActive.archived &&
          sessionOrAncestorMatchesWorkspace(
            state.sessions,
            currentActive,
            ctx.hostId,
            targetCwd,
          )
        ) {
          state.activeWorkspace = nextWorkspace;
          emit();
          if (ctx.hostId && targetCwd) {
            void extra.refreshWorkspaceGit(ctx.hostId, targetCwd, {
              mode: "head",
              sessionId: currentActive.id,
            });
          }
          return;
        }
        const matching = state.sessions.filter(
          (s) =>
            !s.archived &&
            !s.isDraft &&
            s.origin !== "subagent" &&
            sessionMatchesTargetWorkspace(s, ctx.hostId, targetCwd),
        );
        if (matching.length > 0) {
          const best = [...matching].sort(
            (a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0),
          )[0]!;
          state.activeWorkspace = nextWorkspace;
          await bridge.selectSession(best.id);
          if (ctx.worktreePath) {
            state.activeWorkspace = nextWorkspace;
            emit();
          }
          return;
        }
      }
      if (state.draftSession) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      state.activeSessionId = "";
      state.activeWorkspace = nextWorkspace;
      emit();
      if (ctx.hostId && targetCwd) {
        void extra.refreshWorkspaceGit(ctx.hostId, targetCwd, { mode: "head" });
      }
    },
    async createSession(nodeId, workspaceId = "", initialDraftGit, opts) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0];
      if (!host) return null;
      const ref =
        (workspaceId ?? "").trim() ||
        host.workspaceEntries?.[0]?.id ||
        host.projects[0] ||
        "metis";
      const entry = host.workspaceEntries?.find(
        (e) => e.id === ref || e.project === ref || e.cwd === ref,
      );
      const draftId = `draft:${host.id}:${entry?.id ?? ref}`;
      const prevDraft = state.draftSession;
      const base = buildNewSession(draftId, host, ref);
      const baseGit = base.cwd
        ? state.gitStatusByCwd[workspaceGitKey(host.id, base.cwd)]
        : undefined;
      const mainRepoRoot =
        entry?.mainRepoRoot ??
        baseGit?.mainRepoRoot ??
        (!baseGit?.isWorktree ? baseGit?.repoRoot : undefined);
      const draftGit = normalizeDraftGitConfig(initialDraftGit);
      const pendingWorkId =
        opts?.pendingWorkId && opts.pendingWorkId.trim().length > 0
          ? opts.pendingWorkId
          : undefined;
      const hostRoles = state.rolesByNode?.[host.id] ?? [];
      const initialRoleId = opts?.roleId?.trim()
        ? resolveCanonicalRoleId(opts.roleId.trim())
        : prevDraft && prevDraft.hostId === host.id && prevDraft.roleId?.trim()
          ? resolveCanonicalRoleId(prevDraft.roleId.trim())
          : hostRoles.length > 0
            ? resolveDefaultRoleId(hostRoles)
            : undefined;
      const matchedRole = findRoleSpecById(hostRoles, initialRoleId);
      const resolvedRoleId = matchedRole?.id ?? initialRoleId;
      const initialOnAsk =
        opts?.onAsk ??
        (prevDraft && prevDraft.hostId === host.id ? prevDraft.onAsk : undefined);
      const defaultModel = resolveDefaultModelSelection(state, host.id);
      const fallbackModel = {
        provider: defaultModel.provider ?? base.provider,
        model: defaultModel.model ?? base.model,
        effort: defaultModel.effort ?? base.effort,
      };
      const rolePreset = resolveRolePresetSyncTarget({
        role: matchedRole,
        models: state.modelCatalogByNode[host.id] ?? [],
        activeProvider: fallbackModel.provider,
        activeModel: fallbackModel.model,
        effortByModel: state.effortByModel,
      });
      const effectiveModel = rolePreset ?? fallbackModel;
      const draft: SessionItem = {
        ...base,
        ...(mainRepoRoot ? { mainRepoRoot } : {}),
        isDraft: true,
        draftModelOverridden: false,
        ...(pendingWorkId ? { pendingWorkId } : {}),
        ...(resolvedRoleId ? { roleId: resolvedRoleId } : {}),
        ...(matchedRole?.name ? { roleName: matchedRole.name } : {}),
        ...(initialOnAsk ? { onAsk: initialOnAsk } : {}),
        title: "新会话",
        updatedLabel: "草稿",
        draftGit,
        ...(effectiveModel.provider ? { provider: effectiveModel.provider } : {}),
        ...(effectiveModel.model ? { model: effectiveModel.model } : {}),
        ...(effectiveModel.effort ? { effort: effectiveModel.effort } : {}),
        permissionPreset:
          prevDraft && prevDraft.hostId === host.id
            ? (prevDraft.permissionPreset ?? base.permissionPreset)
            : base.permissionPreset,
      };
      if (prevDraft && prevDraft.id !== draftId) {
        delete state.messagesBySession[prevDraft.id];
      }
      state.draftSession = draft;
      state.activeSessionId = null;
      state.activeWorkspace = {
        hostId: draft.hostId,
        project: draft.project,
        cwd: draft.cwd,
        ...(draftGit.mode === "existing-worktree" && draftGit.worktreePath
          ? { worktreePath: draftGit.worktreePath }
          : {}),
      };
      state.messagesBySession[draftId] = [];
      ensureCommandsForSession(draft);
      emit();
      return structuredClone(draft);
    },
    async createMaterializedSession(nodeId, workspaceId = "", modelSelection) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0];
      if (!host) return null;
      const ref =
        (workspaceId ?? "").trim() ||
        host.workspaceEntries?.[0]?.id ||
        host.projects[0] ||
        "metis";
      const realId = `ses_${++seqCounter}`;
      const base = buildNewSession(realId, host, ref);
      const selectedProvider = modelSelection?.provider?.trim() || undefined;
      const selectedModel = modelSelection?.model?.trim() || undefined;
      const selectedEffort = modelSelection?.effort?.trim() || undefined;
      const selectedRoleId = modelSelection?.roleId?.trim() || undefined;
      const selectedOnAsk = modelSelection?.onAsk;
      const hostRoles = state.rolesByNode?.[host.id] ?? [];
      const effectiveRoleIdForPreset = selectedRoleId
        ? resolveCanonicalRoleId(selectedRoleId)
        : resolveDefaultRoleId(hostRoles);
      const matchedRole = findRoleSpecById(hostRoles, effectiveRoleIdForPreset);
      const rolePreset =
        !selectedProvider && !selectedModel
          ? resolveRolePresetSyncTarget({
              role: matchedRole,
              models: state.modelCatalogByNode[host.id] ?? [],
              activeProvider: base.provider ?? state.activeProvider,
              activeModel: base.model,
              effortByModel: state.effortByModel,
            })
          : null;
      const defaultProvider = rolePreset?.provider ?? base.provider;
      const defaultModel = rolePreset?.model ?? base.model;
      const defaultEffort = rolePreset ? rolePreset.effort : base.effort;
      const providerChanged =
        selectedProvider !== undefined && selectedProvider !== defaultProvider;
      const nextProvider = selectedProvider ?? defaultProvider;
      const nextModel =
        selectedModel ?? (providerChanged ? undefined : defaultModel);
      const providerOrModelChanged =
        providerChanged ||
        (selectedModel !== undefined && selectedModel !== defaultModel);
      const nextEffort =
        selectedEffort ?? (providerOrModelChanged ? undefined : defaultEffort);
      const {
        provider: _baseProvider,
        model: _baseModel,
        effort: _baseEffort,
        ...baseRest
      } = base;
      const materialized: SessionItem = {
        ...baseRest,
        id: realId,
        title: "Metis",
        updatedLabel: "刚刚",
        updatedAtMs: Date.now(),
        ...(nextProvider ? { provider: nextProvider } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextEffort ? { effort: nextEffort } : {}),
        ...(selectedRoleId ? { roleId: selectedRoleId } : {}),
        ...(matchedRole?.name ? { roleName: matchedRole.name } : {}),
        ...(selectedOnAsk ? { onAsk: selectedOnAsk } : {}),
        ...(nextProvider?.startsWith("acp:")
          ? { engineLabel: nextProvider.slice("acp:".length) }
          : {}),
      };
      state.sessions.unshift(materialized);
      state.messagesBySession[realId] = [];
      ensureCommandsForSession(materialized);
      emit();
      return realId;
    },
    setDraftGitConfig(config) {
      if (!state.draftSession) return;
      const next = normalizeDraftGitConfig(config);
      (state.draftSession as { draftGit?: DraftGitConfig }).draftGit = next;
      state.activeWorkspace = {
        hostId: state.draftSession.hostId,
        project: state.draftSession.project,
        cwd: state.draftSession.cwd,
        ...(next.mode === "existing-worktree" && next.worktreePath
          ? { worktreePath: next.worktreePath }
          : {}),
      };
      ensureCommandsForSession(state.draftSession);
      emit();
    },
    setDraftAdditionalDirectories(sessionId, dirs) {
      if (!state.draftSession || state.draftSession.id !== sessionId) return;
      const primaryCwd = effectiveDraftCwd(state.draftSession) || state.draftSession.cwd;
      const normalized = normalizeAdditionalDirectories(dirs, primaryCwd);
      state.draftSession.draftAdditionalDirectories =
        normalized.length > 0 ? normalized : undefined;
      emit();
    },
    setDraftRole(sessionId, roleId) {
      if (!state.draftSession || state.draftSession.id !== sessionId) return;
      const trimmed = roleId.trim();
      if (!trimmed) return;
      const canonical = resolveCanonicalRoleId(trimmed);
      const hostRoles = state.rolesByNode?.[state.draftSession.hostId] ?? [];
      const matched = findRoleSpecById(hostRoles, canonical);
      state.draftSession.roleId = matched?.id ?? canonical;
      state.draftSession.roleName = matched?.name ?? trimmed;
      state.draftSession.draftModelOverridden = false;
      const fallbackDefaults = resolveDefaultModelSelection(
        state,
        state.draftSession.hostId,
      );
      const rolePreset = resolveRolePresetSyncTarget({
        role: matched,
        models: state.modelCatalogByNode[state.draftSession.hostId] ?? [],
        activeProvider: fallbackDefaults.provider,
        activeModel: fallbackDefaults.model,
        effortByModel: state.effortByModel,
      });
      const nextTarget = rolePreset ?? fallbackDefaults;
      if (nextTarget.provider || nextTarget.model) {
        state.draftSession.provider = nextTarget.provider;
        state.draftSession.model = nextTarget.model;
        state.draftSession.effort = nextTarget.effort;
      }
      emit();
    },
    setDraftPendingWorkId(sessionId, workId) {
      if (!state.draftSession || state.draftSession.id !== sessionId) return;
      if (workId && workId.trim()) {
        state.draftSession = {
          ...state.draftSession,
          pendingWorkId: workId.trim() as WorkId,
        };
      } else {
        const { pendingWorkId: _drop, ...rest } = state.draftSession;
        state.draftSession = rest;
      }
      emit();
    },
    async renameSession(sessionId, title) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target && title.trim()) {
        target.title = title.trim();
        emit();
      }
    },
    async toggleArchiveSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      if (target.archived) await bridge.restoreSession(sessionId);
      else await bridge.archiveSession(sessionId, { force: true });
    },
    async archiveSession(sessionId, opts) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return { ok: false };
      if (!opts?.force && isSubtreeBusy(state.sessions, sessionId)) {
        return { ok: false, requiresConfirm: true };
      }
      const descendantIds = collectSubagentDescendantIds(
        state.sessions,
        sessionId,
      );
      const affectedSet = new Set<string>([sessionId, ...descendantIds]);
      const prevActiveId = state.activeSessionId;
      const prevSessions = [...state.sessions];
      const archivedAtMs = Date.now();
      for (const s of state.sessions) {
        if (!affectedSet.has(s.id)) continue;
        const mutable = s as {
          archived: boolean;
          status: SessionItem["status"];
          archivedAtMs?: number;
        };
        mutable.archived = true;
        mutable.status = "archived";
        mutable.archivedAtMs = archivedAtMs;
        s.elapsed = undefined;
        if (s.telemetry) {
          (s.telemetry as { backgroundJobs: number }).backgroundJobs = 0;
        }
      }
      for (const id of affectedSet) {
        delete state.pendingApprovalsBySession[id];
        delete state.pendingQuestionsBySession[id];
        if (state.queuedMessagesBySession) {
          delete state.queuedMessagesBySession[id];
        }
      }
      const undoId = nextId("undo");
      state.lastUndoArchive = {
        undoId,
        sessionId,
        title: target.title,
        wasActive: Boolean(prevActiveId && affectedSet.has(prevActiveId)),
        previousActiveSessionId: prevActiveId,
      };
      const transition = reconcileActiveSession(state, {
        affectedSessionIds: affectedSet,
        prevSessions,
      });
      if (transition.changed && transition.nextActiveSession) {
        clearSessionUnreadOnSelect(state.sessions, transition.nextActiveSession);
      }
      emit();
      return { ok: true, undoId };
    },
    async restoreSession(sessionId) {
      const initialTarget = state.sessions.find((s) => s.id === sessionId);
      const rootTarget =
        findHighestArchivedAncestor(state.sessions, sessionId) ?? initialTarget;
      if (!rootTarget) {
        return {
          ok: false,
          code: "SESSION_NOT_FOUND",
          error: "未找到对应会话",
        };
      }
      const rootId = rootTarget.id;
      if (isAcpSessionId(rootId) && rootTarget.cwdExists === false) {
        return {
          ok: false,
          code: "CWD_MISSING",
          error: "原目录或 Worktree 已不存在，无法恢复",
        };
      }
      const descendantIds = collectSubagentDescendantIds(state.sessions, rootId);
      const affectedSet = new Set<string>([rootId, ...descendantIds]);
      const matchingUndo =
        state.lastUndoArchive &&
        (state.lastUndoArchive.sessionId === rootId ||
          state.lastUndoArchive.sessionId === sessionId)
          ? state.lastUndoArchive
          : null;
      const shouldActivate =
        Boolean(matchingUndo?.wasActive) ||
        (state.activeSessionId === null && !state.draftSession);
      const nowMs = Date.now();
      for (const s of state.sessions) {
        if (!affectedSet.has(s.id)) continue;
        const mutable = s as {
          archived: boolean;
          status: SessionItem["status"];
          archivedAtMs?: number;
          cwdExists?: boolean;
          updatedAtMs?: number;
        };
        mutable.archived = false;
        mutable.status = "idle";
        mutable.archivedAtMs = undefined;
        if (isAcpSessionId(rootId)) {
          mutable.cwdExists = true;
        }
        mutable.updatedAtMs = nowMs;
      }
      if (matchingUndo) state.lastUndoArchive = null;
      const activateTarget =
        (matchingUndo?.previousActiveSessionId &&
        affectedSet.has(matchingUndo.previousActiveSessionId)
          ? state.sessions.find(
              (s) => s.id === matchingUndo.previousActiveSessionId,
            )
          : undefined) ??
        initialTarget ??
        rootTarget;
      if (shouldActivate && activateTarget) {
        if (state.draftSession) {
          delete state.messagesBySession[state.draftSession.id];
          state.draftSession = null;
        }
        state.activeSessionId = activateTarget.id;
        clearSessionUnreadOnSelect(state.sessions, activateTarget);
      }
      emit();
      return { ok: true };
    },
    async deleteSession(sessionId, opts) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) {
        return {
          ok: false,
          code: "SESSION_NOT_FOUND",
          error: "未找到对应会话",
        };
      }
      if (!opts?.force && isSubtreeBusy(state.sessions, sessionId)) {
        return {
          ok: false,
          code: "SESSION_BUSY",
          requiresConfirm: true,
          error: "会话正在运行，请先停止或确认删除",
        };
      }
      const descendantIds = collectSubagentDescendantIds(
        state.sessions,
        sessionId,
      );
      const affectedIds = [sessionId, ...descendantIds];
      const affectedSet = new Set<string>(affectedIds);
      const prevSessions = [...state.sessions];
      const forceStopRunning = Boolean(
        opts?.force && isSubtreeBusy(state.sessions, sessionId),
      );
      const removedSessions: Array<{ readonly index: number; readonly session: SessionItem }> = [];
      const removedSubagentChildrenByParent = new Map<
        string,
        readonly NonNullable<SessionItem["subagentChildren"]>[number][]
      >();

      prevSessions.forEach((sess, index) => {
        if (affectedSet.has(sess.id)) {
          const isBusy =
            sess.status === "running" ||
            sess.status === "approval" ||
            sess.status === "question";
          if (forceStopRunning && isBusy) {
            delete state.pendingApprovalsBySession[sess.id];
            delete state.pendingQuestionsBySession[sess.id];
            removedSessions.push({
              index,
              session: { ...sess, status: "idle" },
            });
          } else {
            removedSessions.push({ index, session: sess });
          }
        } else if (sess.subagentChildren?.some((c) => affectedSet.has(c.id))) {
          removedSubagentChildrenByParent.set(
            sess.id,
            sess.subagentChildren.filter((c) => affectedSet.has(c.id)),
          );
        }
      });

      const previousActiveSessionId = state.activeSessionId;
      const wasActive = Boolean(
        previousActiveSessionId && affectedSet.has(previousActiveSessionId),
      );

      state.sessions = prevSessions
        .filter((s) => !affectedSet.has(s.id))
        .map((s) => {
          if (!s.subagentChildren?.some((c) => affectedSet.has(c.id))) {
            return s;
          }
          return {
            ...s,
            subagentChildren: s.subagentChildren.filter(
              (c) => !affectedSet.has(c.id),
            ),
          };
        });

      const transition = reconcileActiveSession(state, {
        affectedSessionIds: affectedSet,
        prevSessions,
      });
      if (transition.changed && transition.nextActiveSession) {
        clearSessionUnreadOnSelect(state.sessions, transition.nextActiveSession);
      }

      if (opts?.immediate === true) {
        for (const id of affectedSet) {
          delete state.messagesBySession[id];
          delete state.pendingApprovalsBySession[id];
          delete state.pendingQuestionsBySession[id];
          if (state.queuedMessagesBySession) {
            delete state.queuedMessagesBySession[id];
          }
        }
        if (
          state.lastUndoArchive &&
          affectedSet.has(state.lastUndoArchive.sessionId)
        ) {
          state.lastUndoArchive = null;
        }
        emit();
        return { ok: true };
      }

      const undoId = nextId("del");
      const rec: MockPendingDelete = {
        undoId,
        sessionId,
        hostId: target.hostId,
        title: target.title || "未命名对话",
        affectedIds,
        ...(opts?.force ? { force: true } : {}),
        expiresAtMs: Date.now() + 5_000,
        wasActive,
        previousActiveSessionId,
        removedSessions,
        removedSubagentChildrenByParent,
      };
      mockPendingDeletes.set(undoId, rec);
      rec.timer = setTimeout(() => commitMockPendingDelete(rec), 5_000);
      rec.timer.unref?.();
      syncMockPendingDeleteState();
      emit();
      return { ok: true, undoId };
    },
    async undoDeleteSession(undoId) {
      const targetUndoId = undoId ?? state.lastPendingDelete?.undoId;
      if (!targetUndoId) return false;
      const rec = mockPendingDeletes.get(targetUndoId);
      if (!rec) return false;
      if (rec.timer !== undefined) {
        clearTimeout(rec.timer);
        rec.timer = undefined;
      }
      mockPendingDeletes.delete(targetUndoId);
      const existingIds = new Set(state.sessions.map((s) => s.id));
      const nextSessions = [...state.sessions];
      for (const { index, session } of [...rec.removedSessions].sort(
        (a, b) => a.index - b.index,
      )) {
        if (existingIds.has(session.id)) continue;
        nextSessions.splice(Math.max(0, Math.min(index, nextSessions.length)), 0, session);
        existingIds.add(session.id);
      }
      for (let i = 0; i < nextSessions.length; i += 1) {
        const sess = nextSessions[i]!;
        const restoredChildren = rec.removedSubagentChildrenByParent.get(sess.id);
        if (!restoredChildren || restoredChildren.length === 0) continue;
        const prevChildren = sess.subagentChildren ?? [];
        const childIds = new Set(prevChildren.map((c) => c.id));
        nextSessions[i] = {
          ...sess,
          subagentChildren: [
            ...prevChildren,
            ...restoredChildren.filter((c) => !childIds.has(c.id)),
          ],
        };
      }
      state.sessions = nextSessions;
      if (rec.wasActive) {
        state.activeSessionId = rec.sessionId;
      }
      syncMockPendingDeleteState();
      emit();
      return true;
    },
    async flushPendingDeletes() {
      for (const rec of Array.from(mockPendingDeletes.values())) {
        commitMockPendingDelete(rec);
      }
    },
    async undoArchiveSession() {
      const sid = state.lastUndoArchive?.sessionId;
      if (!sid) return;
      await bridge.restoreSession(sid);
    },
    async togglePinSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      target.pinned = !target.pinned;
      emit();
    },
    async reorderSessionInWorkspace(workspaceId, fromSessionId, toSessionId) {
      if (fromSessionId === toSessionId) return;
      const inWs = (s: SessionItem) =>
        s.project === workspaceId || s.cwd === workspaceId;
      const fromIdx = state.sessions.findIndex(
        (s) => s.id === fromSessionId && inWs(s),
      );
      const toIdx = state.sessions.findIndex(
        (s) => s.id === toSessionId && inWs(s),
      );
      if (fromIdx < 0 || toIdx < 0) return;
      const [moved] = state.sessions.splice(fromIdx, 1);
      if (!moved) return;
      state.sessions.splice(toIdx, 0, moved);
      emit();
    },
    async forkSession(sessionId, opts) {
      const src = state.sessions.find((s) => s.id === sessionId);
      if (!src) return null;
      const id = nextId("s-fork");
      const cloned: SessionItem = {
        ...structuredClone(src),
        id,
        title: opts?.title?.trim() || `${src.title} (分支)`,
        status: "idle",
        unread: false,
        pinned: false,
        archived: false,
        elapsed: undefined,
        updatedLabel: "刚刚",
        parentSessionId: src.id,
        forkedFromSessionId: src.id,
        forkedAtSeq: opts?.atSeq,
        ...(opts?.cursorId ? { forkedAtCursorId: opts.cursorId } : {}),
        draftPrefill: opts?.prefillDraft,
      };
      const srcMessages = state.messagesBySession[sessionId] ?? [];
      const atSeq = opts?.atSeq;
      const cursorId = opts?.cursorId;
      let slicedMessages = srcMessages;
      if (cursorId) {
        const idx = srcMessages.findIndex((m) => m.cursorId === cursorId);
        if (idx >= 0) slicedMessages = srcMessages.slice(0, idx + 1);
      } else if (atSeq !== undefined) {
        slicedMessages = srcMessages.filter((m) => m.seq <= atSeq);
      }
      state.messagesBySession[id] = structuredClone(slicedMessages);
      const srcIdx = state.sessions.findIndex((s) => s.id === sessionId);
      state.sessions.splice(srcIdx >= 0 ? srcIdx + 1 : 0, 0, cloned);
      if (state.draftSession) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      state.activeSessionId = id;
      emit();
      return structuredClone(cloned);
    },
    async rewindSession(sessionId, opts) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) {
        return {
          ok: false,
          supported: false,
          sessionId,
          message: "未找到目标会话",
        };
      }
      const list = state.messagesBySession[sessionId] ?? [];
      let cutIdx = -1;
      if (opts?.cursorId) {
        cutIdx = list.findIndex((m) => m.cursorId === opts.cursorId);
      }
      if (cutIdx < 0 && opts?.messageId) {
        cutIdx = list.findIndex((m) => m.id === opts.messageId);
      }
      if (cutIdx >= 0) {
        state.messagesBySession[sessionId] = list.slice(0, cutIdx + 1);
      }
      target.plan = null;
      const tail = state.messagesBySession[sessionId]?.at(-1);
      if (tail?.cursorId) target.latestCursorId = tail.cursorId;
      else if (opts?.cursorId) target.latestCursorId = opts.cursorId;
      else delete target.latestCursorId;
      emit();
      return {
        ok: true,
        supported: true,
        sessionId,
        ...(target.latestCursorId ? { cursorId: target.latestCursorId } : {}),
        rewindsFiles: Boolean(target.capabilities?.rewindsFiles),
      };
    },
    async stopRun(sessionId) {
      await bridge.stopSession(sessionId);
    },
    async stopSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      delete state.pendingApprovalsBySession[sessionId];
      delete state.pendingQuestionsBySession[sessionId];
      state.queuedMessagesBySession[sessionId] = [];
      if (target) {
        target.status = "idle";
        target.elapsed = undefined;
        target.queuedCount = 0;
      }
      for (const msg of state.messagesBySession[sessionId] ?? []) {
        if (msg.streaming) msg.streaming = false;
        for (const tc of msg.toolCalls ?? msg.tools ?? [])
          if (tc.status === "running") tc.status = "done";
        if (msg.tools && msg.toolCalls)
          msg.tools = msg.toolCalls.map((t) => ({ ...t }));
      }
      emit();
    },
    async removeQueuedMessage(sessionId, itemId) {
      const prev = state.queuedMessagesBySession[sessionId] ?? [];
      const next = prev.filter((item) => item.id !== itemId);
      state.queuedMessagesBySession[sessionId] = next;
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        target.queuedCount = next.length;
        if (next.length === 0) {
          target.queuePaused = false;
          target.queuePausedReason = undefined;
        }
      }
      emit();
    },
    async resumeQueuedMessages(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        target.queuePaused = false;
        target.queuePausedReason = undefined;
      }
      emit();
    },
    async sendPrompt(sessionId, text, mode) {
      await bridge.sendMessage(sessionId, text, { mode });
    },
    async setPermissionMode(sessionId, mode) {
      if (state.draftSession?.id === sessionId) {
        state.draftSession.permissionPreset = mode;
        emit();
        return { ok: true };
      }
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return { ok: false, error: "未找到目标会话" };
      if (target.archived) {
        return {
          ok: false,
          error: "该会话已归档，请先恢复后再修改权限模式",
        };
      }
      target.permissionPreset = mode;
      emit();
      return { ok: true };
    },
    async sendMessage(sessionId, content, opts) {
      const draft =
        state.draftSession?.id === sessionId ? state.draftSession : null;
      if (!draft) {
        const existingSession = state.sessions.find((s) => s.id === sessionId);
        if (existingSession?.archived) {
          const error = "该会话已归档，请先恢复后再发送消息";
          state.lastError = error;
          emit();
          return { ok: false, error };
        }
      }
      const trimmed = content.trim();
      const incomingContentParts =
        opts?.contentParts && opts.contentParts.length > 0
          ? structuredClone(opts.contentParts)
          : undefined;
      if (
        !trimmed &&
        (!opts?.attachments || opts.attachments.length === 0) &&
        !incomingContentParts
      )
        return;

      const parsedSlash = incomingContentParts
        ? undefined
        : parseSlashCommandLine(content);
      const sessionBefore =
        draft ?? state.sessions.find((s) => s.id === sessionId);
      const attachments =
        opts?.attachments && opts.attachments.length > 0
          ? structuredClone(opts.attachments)
          : undefined;
      if (parsedSlash && sessionBefore) {
        if (sessionBefore.origin === "subagent") {
          const error =
            sessionBefore.subagentMode === "one-shot"
              ? "该子代理为一次性任务，仅支持只读查看"
              : "子代理会话暂不支持斜杠命令";
          state.lastError = error;
          emit();
          return { ok: false, error };
        }
        ensureCommandsForSession(sessionBefore);
        const cacheKey = slashCommandCacheKeyForSession(
          sessionBefore,
          state.activeProvider,
        );
        const available = state.commandsBySessionKey?.[cacheKey] ?? [];
        const matchedCmd = findSlashCommandDescriptor(
          available,
          parsedSlash.name,
        );
        if (!matchedCmd) {
          const error = `未找到命令 /${parsedSlash.rawName}，可输入 / 查看当前可用命令`;
          state.lastError = error;
          emit();
          return { ok: false, error };
        }
        const prepared = prepareSlashCommandSubmission(
          parsedSlash,
          matchedCmd,
          attachments,
        );
        if (!prepared.ok) {
          state.lastError = prepared.error;
          emit();
          return { ok: false, error: prepared.error };
        }
        const platformCmd = resolvePlatformCommandName(matchedCmd.name);
        if (
          platformCmd === "plan" &&
          (!parsedSlash.args || isPlanOffArg(parsedSlash.args))
        ) {
          const nextMode: PermissionMode = parsedSlash.args
            ? "default"
            : "plan";
          const detail = parsedSlash.args
            ? "已退出计划模式，恢复默认权限模式（default）"
            : "已切入计划模式（plan）";
          sessionBefore.permissionPreset = nextMode;
          state.lastError = null;
          appendReceiptMessage(state, sessionBefore.id, nextId("cmd"), detail, {
            kind: "command",
            decision: "success",
            status: "success",
            title: "/plan",
            commandName: "plan",
            commandLine: parsedSlash.line,
            detail,
            hostLabel: sessionBefore.hostName,
            cwd: effectiveDraftCwd(sessionBefore) || sessionBefore.cwd,
          });
          emit();
          return { ok: true };
        }
        if (platformCmd === "permission") {
          if (!parsedSlash.args) {
            const current = sessionBefore.permissionPreset ?? "default";
            const detail = `当前权限模式：${current}（可选：${formatValidPermissionModes()}）`;
            state.lastError = null;
            appendReceiptMessage(
              state,
              sessionBefore.id,
              nextId("cmd"),
              detail,
              {
                kind: "command",
                decision: "success",
                status: "success",
                title: "/permission",
                commandName: "permission",
                commandLine: parsedSlash.line,
                detail,
                hostLabel: sessionBefore.hostName,
                cwd: effectiveDraftCwd(sessionBefore) || sessionBefore.cwd,
              },
            );
            emit();
            return { ok: true };
          }
          const nextMode = parsePermissionModeArg(parsedSlash.args);
          if (!nextMode) {
            const error = `无效的权限模式「${parsedSlash.args}」，可选值：${formatValidPermissionModes()}`;
            state.lastError = error;
            emit();
            return { ok: false, error };
          }
          sessionBefore.permissionPreset = nextMode;
          state.lastError = null;
          const detail = `权限模式已切换为 ${nextMode}`;
          appendReceiptMessage(state, sessionBefore.id, nextId("cmd"), detail, {
            kind: "command",
            decision: "success",
            status: "success",
            title: "/permission",
            commandName: "permission",
            commandLine: parsedSlash.line,
            detail,
            hostLabel: sessionBefore.hostName,
            cwd: effectiveDraftCwd(sessionBefore) || sessionBefore.cwd,
          });
          emit();
          return { ok: true };
        }
        if (draft && platformCmd === "compact") {
          const error = "当前尚无会话内容可压缩";
          state.lastError = error;
          emit();
          return { ok: false, error };
        }
        if (platformCmd === "status") {
          const detail = formatSessionStatusSummary(
            sessionBefore,
            state.activeProvider,
          );
          state.lastError = null;
          appendReceiptMessage(state, sessionBefore.id, nextId("cmd"), detail, {
            kind: "command",
            decision: "success",
            status: "success",
            title: "/status",
            commandName: "status",
            commandLine: parsedSlash.line,
            detail,
            hostLabel: sessionBefore.hostName,
            cwd: effectiveDraftCwd(sessionBefore) || sessionBefore.cwd,
          });
          emit();
          return { ok: true };
        }
        if (platformCmd === "model") {
          if (!parsedSlash.args) {
            const detail = formatSessionCurrentModel(
              sessionBefore,
              state.activeProvider,
            );
            state.lastError = null;
            appendReceiptMessage(
              state,
              sessionBefore.id,
              nextId("cmd"),
              detail,
              {
                kind: "command",
                decision: "success",
                status: "success",
                title: "/model",
                commandName: "model",
                commandLine: parsedSlash.line,
                detail,
                hostLabel: sessionBefore.hostName,
                cwd: effectiveDraftCwd(sessionBefore) || sessionBefore.cwd,
              },
            );
            emit();
            return { ok: true };
          }
          const targetProvider = sessionBefore.provider ?? state.activeProvider;
          const targetIsAcp = Boolean(targetProvider?.startsWith("acp:"));
          const parsedModel = parseModelCommandArgs(parsedSlash.args, {
            isAcp: targetIsAcp,
            ...(targetIsAcp && targetProvider ? { engineId: targetProvider } : {}),
          });
          if (!parsedModel) {
            const error = "用法：/model [provider/]model [effort]";
            state.lastError = error;
            emit();
            return { ok: false, error };
          }
          const prevProvider = sessionBefore.provider;
          const prevModel = sessionBefore.model;
          if (parsedModel.provider) sessionBefore.provider = parsedModel.provider;
          if (parsedModel.model) sessionBefore.model = parsedModel.model;
          if (parsedModel.effort) sessionBefore.effort = parsedModel.effort;
          else if (
            parsedModel.model &&
            (sessionBefore.provider !== prevProvider ||
              sessionBefore.model !== prevModel)
          ) {
            sessionBefore.effort = undefined;
          }
          const effectiveProvider =
            sessionBefore.provider ?? state.activeProvider;
          const modelLabel = sessionBefore.model
            ? effectiveProvider && !effectiveProvider.startsWith("acp:")
              ? `${effectiveProvider}/${sessionBefore.model}`
              : sessionBefore.model
            : "当前模型";
          const effortText = parsedModel.effort
            ? `（推理强度：${parsedModel.effort}）`
            : "";
          const detail = draft
            ? `已切换草稿模型为 ${modelLabel}${effortText}`
            : `已切换模型为 ${modelLabel}${effortText}`;
          state.lastError = null;
          appendReceiptMessage(state, sessionBefore.id, nextId("cmd"), detail, {
            kind: "command",
            decision: "success",
            status: "success",
            title: "/model",
            commandName: "model",
            commandLine: parsedSlash.line,
            detail,
            hostLabel: sessionBefore.hostName,
            cwd: effectiveDraftCwd(sessionBefore) || sessionBefore.cwd,
          });
          emit();
          return { ok: true };
        }
      }

      let targetSessionId = sessionId;
      if (draft) {
        const realId = nextId("s");
        const {
          isDraft: _dropDraft,
          pendingWorkId: draftPendingWorkId,
          draftPrefill: _dropPrefill,
          draftGit,
          draftAdditionalDirectories,
          workspaceId: prevWorkspaceId,
          ...rest
        } = draft;
        const isExistingWorktreeMode = draftGit?.mode === "existing-worktree";
        const isWorktreeMode =
          draftGit?.mode === "worktree" && Boolean(draft.cwd.trim());
        const customBranchName = draftGit?.branchName?.trim();
        if (isExistingWorktreeMode && !draftGit?.worktreePath?.trim()) {
          const error = "请选择有效的 Worktree";
          state.lastError = error;
          draft.draftPrefill = content;
          emit();
          return { ok: false, error };
        }
        if (isWorktreeMode && customBranchName) {
          const branchErr = validateWorktreeBranchName(customBranchName);
          if (branchErr) {
            state.lastError = branchErr;
            draft.draftPrefill = content;
            emit();
            return;
          }
        }
        const draftGitStatus = draft.cwd.trim()
          ? state.gitStatusByCwd[workspaceGitKey(draft.hostId, draft.cwd.trim())]
          : undefined;
        const existingTargetCwd = isExistingWorktreeMode
          ? draftGit!.worktreePath!.trim()
          : "";
        const targetGitStatus = existingTargetCwd
          ? state.gitStatusByCwd[
              workspaceGitKey(draft.hostId, existingTargetCwd)
            ]
          : undefined;
        const mainRepoRoot =
          draft.mainRepoRoot?.trim() ||
          draftGitStatus?.mainRepoRoot?.trim() ||
          (draft.isWorktree ? draft.repoRoot?.trim() : draft.repoRoot?.trim()) ||
          targetGitStatus?.mainRepoRoot?.trim() ||
          draft.cwd;
        const host = state.hosts.find((h) => h.id === draft.hostId);
        const mainWs = host?.workspaceEntries?.find(
          (e) => !e.isWorktree && sameWorkspacePath(e.cwd, mainRepoRoot),
        );
        const mainProjectName =
          mainWs?.project || draft.project || pathBaseName(mainRepoRoot);
        const cleanRepoRoot = mainRepoRoot.replace(/[/\\]+$/, "");
        const repoKey = workspaceGitKey(draft.hostId, mainRepoRoot);
        const mainGit = state.gitStatusByCwd[repoKey];
        let wtPath = rest.cwd;
        let wtBranch = rest.branch;
        let wtIsManaged = true;

        if (isExistingWorktreeMode) {
          wtPath = existingTargetCwd;
          const existingBucket = worktreesByRepo[repoKey];
          const existingEntry = existingBucket?.worktrees.find((w) =>
            sameWorkspacePath(w.path, wtPath),
          );
          wtBranch =
            draftGit?.worktreeBranch?.trim() ||
            targetGitStatus?.branch?.trim() ||
            existingEntry?.branch?.trim() ||
            "";
          wtIsManaged =
            draftGit?.isManagedWorktree ??
            existingEntry?.isManaged ??
            isLikelyManagedWorktreePath(wtPath, existingBucket?.managedRoot);
          const targetGitKey = workspaceGitKey(draft.hostId, wtPath);
          if (targetGitStatus) {
            state.gitStatusByCwd[targetGitKey] = {
              ...targetGitStatus,
              isWorktree: true,
              mainRepoRoot: targetGitStatus.mainRepoRoot || mainRepoRoot,
              refreshedAt: Date.now(),
            };
          } else {
            state.gitStatusByCwd[targetGitKey] = {
              cwd: wtPath,
              pathExists: true,
              isGitRepo: true,
              repoRoot: mainRepoRoot,
              mainRepoRoot,
              isWorktree: true,
              branch: wtBranch,
              detached: false,
              headSha: existingEntry?.headSha ?? "wt00001",
              mergeState: null,
              dirtyCount: existingEntry?.dirtyCount ?? 0,
              ...(wtBranch
                ? {
                    branches: [
                      {
                        name: wtBranch,
                        current: true,
                        headSha: existingEntry?.headSha ?? "wt00001",
                      },
                    ],
                  }
                : {}),
              refreshedAt: Date.now(),
            };
          }
        } else if (isWorktreeMode) {
          wtBranch = customBranchName || `metis/wt-${seqCounter}`;
          const bucket =
            worktreesByRepo[repoKey] ??
            (worktreesByRepo[repoKey] = {
              repoRoot: mainRepoRoot,
              managedRoot: `${cleanRepoRoot}/.worktrees`,
              worktrees: [
                {
                  path: mainRepoRoot,
                  branch: mainGit?.branch ?? draft.branch ?? "main",
                  headSha: mainGit?.headSha ?? "0000001",
                  detached: mainGit?.detached ?? false,
                  isMain: true,
                  isManaged: false,
                  pathExists: true,
                  dirtyCount: mainGit?.dirtyCount ?? 0,
                  prunable: false,
                },
              ],
            });
          const baseSlug = slugifyMockWorktreeBranch(
            wtBranch,
            `wt-${seqCounter}`,
          );
          let candidateSlug = baseSlug;
          let suffix = 2;
          while (
            bucket.worktrees.some((w) =>
              sameWorkspacePath(
                w.path,
                `${bucket.managedRoot}/${candidateSlug}`,
              ),
            )
          ) {
            candidateSlug = `${baseSlug}-${suffix}`;
            suffix += 1;
          }
          wtPath = `${bucket.managedRoot}/${candidateSlug}`;
          state.gitStatusByCwd[workspaceGitKey(draft.hostId, wtPath)] = {
            cwd: wtPath,
            pathExists: true,
            isGitRepo: true,
            repoRoot: mainRepoRoot,
            mainRepoRoot,
            isWorktree: true,
            branch: wtBranch,
            detached: false,
            headSha: "wt00001",
            mergeState: null,
            dirtyCount: 0,
            branches: [{ name: wtBranch, current: true, headSha: "wt00001" }],
            refreshedAt: Date.now(),
          };
          if (
            mainGit?.branches &&
            !mainGit.branches.some((b) => b.name === wtBranch)
          ) {
            state.gitStatusByCwd[repoKey] = {
              ...mainGit,
              branches: [
                ...mainGit.branches,
                { name: wtBranch, current: false, headSha: "wt00001" },
              ],
            };
          }
          bucket.worktrees.push({
            path: wtPath,
            branch: wtBranch,
            headSha: "wt00001",
            detached: false,
            isMain: false,
            isManaged: true,
            pathExists: true,
            dirtyCount: 0,
            prunable: false,
          });
          setWorktreesCacheEntry(state, draft.hostId, {
            repoRoot: bucket.repoRoot,
            managedRoot: bucket.managedRoot,
            worktrees: bucket.worktrees,
            refreshedAt: Date.now(),
          });
        }
        const isAnyWorktreeMode = isWorktreeMode || isExistingWorktreeMode;
        const effectiveAdditionalDirs = normalizeAdditionalDirectories(
          draftAdditionalDirectories,
          isAnyWorktreeMode ? wtPath : rest.cwd,
        );
        const materialized: SessionItem = {
          ...rest,
          ...(effectiveAdditionalDirs.length > 0
            ? { additionalDirectories: effectiveAdditionalDirs }
            : {}),
          ...(isAnyWorktreeMode
            ? {
                project: mainProjectName,
                cwd: wtPath,
                branch: wtBranch,
                isWorktree: true,
                isManagedWorktree: wtIsManaged,
                repoRoot: mainRepoRoot,
                mainRepoRoot,
                ...(wtBranch ? { baselineBranch: wtBranch } : {}),
                telemetry: { ...rest.telemetry, branch: wtBranch },
              }
            : {
                ...(prevWorkspaceId ? { workspaceId: prevWorkspaceId } : {}),
                ...(!rest.isWorktree && rest.branch
                  ? { baselineBranch: rest.branch }
                  : {}),
              }),
          id: realId,
          ...(draftPendingWorkId
            ? (() => {
                const linkedWork = state.workByNode?.[draft.hostId]?.works?.find(
                  (w) => w.id === draftPendingWorkId,
                );
                return {
                  workId: draftPendingWorkId,
                  workContextMeta: {
                    workId: draftPendingWorkId,
                    injected: true,
                    deliveryMode: "injected_execution_context" as const,
                    injectedRevision: linkedWork?.revision ?? 1,
                    currentWorkRevision: linkedWork?.revision ?? 1,
                    ...(linkedWork?.status
                      ? {
                          currentStage: linkedWork.status,
                          deliveredStage: linkedWork.status,
                        }
                      : {}),
                    lastDeliveryKind: "work_snapshot" as const,
                    stale: false,
                    byteLength: 512,
                    sections: [
                      "WORK_HEADER",
                      ...(linkedWork?.livingSpec?.trim() ? ["LIVING_SPEC"] : []),
                      ...(linkedWork && linkedWork.acceptance.length > 0
                        ? ["ACCEPTANCE_AND_OUTPUTS"]
                        : []),
                      "STAGE_DIRECTIVE",
                    ],
                    artifactCount:
                      state.workByNode?.[draft.hostId]?.cardsByWorkId?.[
                        draftPendingWorkId
                      ]?.l3.artifactRefs.length ?? 0,
                    blockerCount: 0,
                    updatedAtMs: Date.now(),
                  },
                };
              })()
            : {}),
          title: trimmed ? trimmed.slice(0, 36) : `${mainProjectName} 新会话`,
          updatedLabel: "刚刚",
        };
        state.sessions.unshift(materialized);
        ensureCommandsForSession(materialized);
        const draftExistingMsgs = state.messagesBySession[draft.id];
        if (draftExistingMsgs && draftExistingMsgs.length > 0) {
          state.messagesBySession[realId] = draftExistingMsgs;
        }
        delete state.messagesBySession[draft.id];
        state.draftSession = null;
        state.activeSessionId = realId;
        state.activeWorkspace = {
          hostId: materialized.hostId,
          project: materialized.project,
          cwd: materialized.cwd,
          ...(materialized.isWorktree ? { worktreePath: materialized.cwd } : {}),
        };
        if (draftPendingWorkId && bridge.bindSessionToWork) {
          void bridge
            .bindSessionToWork(materialized.hostId, {
              action: "bind",
              sessionId: realId,
              workId: draftPendingWorkId,
            })
            .then(() => bridge.loadWorkBridge?.(materialized.hostId));
        }
        targetSessionId = realId;
      }
      const mode = opts?.mode ?? "send";
      const session = state.sessions.find((s) => s.id === targetSessionId);

      if (parsedSlash && session) {
        ensureCommandsForSession(session);
        const cacheKey = slashCommandCacheKeyForSession(
          session,
          state.activeProvider,
        );
        const available = state.commandsBySessionKey?.[cacheKey] ?? [];
        const matchedCmd = findSlashCommandDescriptor(
          available,
          parsedSlash.name,
        );
        if (matchedCmd) {
          const platformCmd = resolvePlatformCommandName(matchedCmd.name);
          if (platformCmd === "compact") {
            state.lastError = null;
            const detail = "已完成上下文压缩并保留关键约束";
            appendReceiptMessage(state, session.id, nextId("cmd"), detail, {
              kind: "command",
              decision: "success",
              status: "success",
              title: "/compact",
              commandName: "compact",
              commandLine: parsedSlash.line,
              detail,
              hostLabel: session.hostName,
              cwd: session.cwd,
            });
            emit();
            return { ok: true };
          }
          if (platformCmd === "plan" && parsedSlash.args) {
            session.permissionPreset = "plan";
            state.lastError = null;
          } else if (matchedCmd.executionKind === "action") {
            state.lastError = null;
            const detail = parsedSlash.args
              ? `已执行 /${matchedCmd.name} ${parsedSlash.args}`
              : `已执行 /${matchedCmd.name}`;
            appendReceiptMessage(state, session.id, nextId("cmd"), detail, {
              kind: "command",
              decision: "success",
              status: "success",
              title: `/${matchedCmd.name}`,
              commandName: matchedCmd.name,
              commandLine: parsedSlash.line,
              detail,
              hostLabel: session.hostName,
              cwd: session.cwd,
            });
            emit();
            return { ok: true };
          }
        }
      }
      const isBusy = Boolean(
        session &&
        (session.status === "running" ||
          session.status === "approval" ||
          session.status === "question"),
      );
      if (isBusy || mode === "queue") {
        const prev = state.queuedMessagesBySession[targetSessionId] ?? [];
        const next = [
          ...prev,
          {
            id: nextId("q"),
            queue: (mode === "steer" ? "next-step" : "next-turn") as
              "next-turn" | "next-step",
            text: trimmed || "[附件]",
            createdAt: Date.now(),
          },
        ];
        state.queuedMessagesBySession[targetSessionId] = next;
        if (session) {
          session.updatedLabel = "刚刚";
          session.queuedCount = next.length;
        }
        emit();
        return;
      }
      const { contextAttachments, mediaAttachments: mediaComposerAttachments } =
        splitComposerAttachments(attachments);
      const mockMediaAttachments = toMessageMediaAttachments(
        mediaComposerAttachments,
      );
      const list = state.messagesBySession[targetSessionId] ?? [];
      list.push({
        id: nextId("m"),
        seq: nextSeqFor(list),
        role: "user",
        content:
          mode === "steer"
            ? trimmed
              ? `[即时纠偏] ${trimmed}`
              : "[即时纠偏]"
            : trimmed,
        timestamp: "刚刚",
        mode,
        ...(contextAttachments.length > 0
          ? { attachments: contextAttachments }
          : {}),
        ...(mockMediaAttachments.length > 0 && !incomingContentParts
          ? { mediaAttachments: mockMediaAttachments }
          : {}),
        ...(incomingContentParts && incomingContentParts.length > 0
          ? { contentParts: incomingContentParts }
          : {}),
      });
      state.messagesBySession[targetSessionId] = list;
      if (session) {
        session.updatedLabel = "刚刚";
        if (opts?.model) session.model = opts.model;
        if (opts?.roleId) {
          session.roleId = opts.roleId;
          const hit = (state.rolesByNode?.[session.hostId] ?? []).find(
            (r) => r.id === opts.roleId,
          );
          if (hit) session.roleName = hit.name;
        }
        if (opts?.onAsk) session.onAsk = opts.onAsk;
        if (
          opts?.permissionPreset &&
          !(
            parsedSlash &&
            resolvePlatformCommandName(parsedSlash.name) === "plan" &&
            parsedSlash.args
          )
        ) {
          session.permissionPreset = opts.permissionPreset as PermissionMode;
        }
        if (opts?.effort) session.effort = opts.effort;
      }
      emit();
    },
    async resolveApproval(id, decision, note) {
      return await bridge.respondApproval(
        id,
        decision === "allow" ? "allow_once" : "deny",
        note,
      );
    },
    async respondApproval(itemId, decision, redirectNote, target) {
      const explicitSid = target?.sessionId?.trim() || undefined;
      const ap = explicitSid
        ? state.pendingApprovalsBySession[explicitSid]?.id === itemId
          ? state.pendingApprovalsBySession[explicitSid]
          : Object.values(state.pendingApprovalsBySession).find(
              (item) => item.id === itemId && item.sessionId === explicitSid,
            )
        : Object.values(state.pendingApprovalsBySession).find(
            (item) => item.id === itemId,
          );
      const targetSid = ap?.sessionId ?? explicitSid;
      if (!targetSid) return false;
      const targetSession = state.sessions.find((s) => s.id === targetSid);
      if (!ap && !targetSession) return false;
      if (ap) {
        delete state.pendingApprovalsBySession[ap.sessionId];
      }
      if (targetSession) {
        targetSession.status = state.pendingQuestionsBySession[targetSid]
          ? "question"
          : "idle";
      }
      const note = redirectNote?.trim();
      appendReceiptMessage(
        state,
        targetSid,
        nextId("m-ap"),
        `审计回执：${APPROVAL_LABEL[decision]}${note ? `（补充指引：${note}）` : ""}。`,
        {
          kind: "approval",
          decision: APPROVAL_LABEL[decision],
          detail: note || ap?.command,
          hostLabel: ap?.hostName ?? targetSession?.hostName ?? "local-mac",
          cwd: ap?.cwd ?? targetSession?.cwd,
        },
      );
      emit();
      return true;
    },
    async answerQuestion(id, answer) {
      return await bridge.respondQuestion(id, answer);
    },
    async respondElicitation(itemId, reply, target) {
      const explicitSid = target?.sessionId?.trim() || undefined;
      const q = explicitSid
        ? state.pendingQuestionsBySession[explicitSid]?.id === itemId
          ? state.pendingQuestionsBySession[explicitSid]
          : Object.values(state.pendingQuestionsBySession).find(
              (item) => item.id === itemId && item.sessionId === explicitSid,
            )
        : Object.values(state.pendingQuestionsBySession).find(
            (item) => item.id === itemId,
          );
      const targetSid = q?.sessionId ?? explicitSid;
      if (!targetSid) return false;
      const targetSession = state.sessions.find((s) => s.id === targetSid);
      if (!q && !targetSession) return false;
      if (q) {
        delete state.pendingQuestionsBySession[q.sessionId];
      }
      if (targetSession) {
        targetSession.status = state.pendingApprovalsBySession[targetSid]
          ? "approval"
          : "idle";
      }
      const label =
        reply.action === "accept"
          ? "已提交"
          : reply.action === "decline"
            ? "已拒绝"
            : "已取消";
      appendReceiptMessage(
        state,
        targetSid,
        nextId("m-q"),
        `审计回执：${label}交互请求${q ? `「${q.title ?? q.prompt}」` : ""}。`,
        {
          kind: "question",
          decision: reply.action,
          detail: q?.prompt,
          hostLabel: targetSession?.hostName ?? "local-mac",
          cwd: targetSession?.cwd,
        },
      );
      emit();
      return true;
    },
    async respondQuestion(itemId, answer, target) {
      const explicitSid = target?.sessionId?.trim() || undefined;
      const q = explicitSid
        ? state.pendingQuestionsBySession[explicitSid]?.id === itemId
          ? state.pendingQuestionsBySession[explicitSid]
          : Object.values(state.pendingQuestionsBySession).find(
              (item) => item.id === itemId && item.sessionId === explicitSid,
            )
        : Object.values(state.pendingQuestionsBySession).find(
            (item) => item.id === itemId,
          );
      const targetSid = q?.sessionId ?? explicitSid;
      if (!targetSid) return false;
      const targetSession = state.sessions.find((s) => s.id === targetSid);
      if (!q && !targetSession) return false;
      if (q) {
        delete state.pendingQuestionsBySession[q.sessionId];
      }
      if (targetSession) {
        targetSession.status = state.pendingApprovalsBySession[targetSid]
          ? "approval"
          : "idle";
      }
      appendReceiptMessage(
        state,
        targetSid,
        nextId("m-q"),
        `审计回执：已确认问题答复「${answer}」，将继续按该策略推进。`,
        {
          kind: "question",
          decision: answer,
          detail: q?.prompt,
          hostLabel: targetSession?.hostName ?? "local-mac",
          cwd: targetSession?.cwd,
        },
      );
      emit();
      return true;
    },
    async setSessionConfigOption(sessionId, configId, value) {
      const target =
        state.draftSession?.id === sessionId
          ? state.draftSession
          : state.sessions.find((s) => s.id === sessionId);
      if (!target) return { ok: false, error: "未找到对应会话" };
      if (target.configOptions) {
        target.configOptions = target.configOptions.map((opt) =>
          opt.id === configId ? { ...opt, currentValue: value } : opt,
        );
        emit();
      }
      return { ok: true };
    },
    async listRoles(nodeId) {
      if (!state.rolesByNode) state.rolesByNode = {};
      if (!state.rolesByNode[nodeId]) {
        state.rolesByNode[nodeId] = DEFAULT_MOCK_ROLES.map((r) => ({ ...r }));
      }
      const roles = state.rolesByNode[nodeId]!.map((r) => ({ ...r }));
      return { ok: true, roles, supported: true };
    },
    async saveRole(nodeId, input) {
      if (!state.rolesByNode) state.rolesByNode = {};
      const existing =
        state.rolesByNode[nodeId] ?? DEFAULT_MOCK_ROLES.map((r) => ({ ...r }));

      let saved: MetisRoleSpec;
      if (input.patch) {
        const canonicalId = resolveCanonicalRoleId(input.patch.id);
        const builtin = DEFAULT_MOCK_ROLES.find((r) => r.id === canonicalId);
        if (!builtin) {
          return { ok: false, error: `无法对非内置角色 ${canonicalId} 应用增量覆写` };
        }
        saved = mergeRoleOverridePatch(builtin, {
          ...input.patch,
          id: canonicalId,
        });
      } else if (input.spec) {
        const { overridesBuiltin: _ignored, ...restSpec } = input.spec;
        void _ignored;
        const canonicalId = resolveCanonicalRoleId(restSpec.id);
        const builtin = DEFAULT_MOCK_ROLES.find((r) => r.id === canonicalId);
        if (builtin && restSpec.extendsBuiltin === true) {
          const minimalPatch = diffRoleAgainstBuiltin(builtin, {
            ...restSpec,
            id: canonicalId,
            source: "user",
            overridesBuiltin: true,
            overrideMode: "patch",
            extendsBuiltin: true,
            prompt: builtin.prompt,
          });
          saved = mergeRoleOverridePatch(builtin, minimalPatch);
        } else {
          saved = {
            ...restSpec,
            id: canonicalId,
            source: "user",
            ...(builtin?.isDefault ? { isDefault: true } : {}),
            ...(builtin ? { overridesBuiltin: true, overrideMode: "full" as const } : {}),
          };
        }
      } else {
        return { ok: false, error: "缺少角色配置" };
      }

      const idx = existing.findIndex((r) => r.id === saved.id);
      state.rolesByNode[nodeId] =
        idx >= 0
          ? existing.map((r, i) => (i === idx ? saved : r))
          : [...existing, saved];
      syncDraftSessionWithRolePreset(state, nodeId, {
        roleId: saved.id,
        force: true,
      });
      emit();
      return { ok: true, role: saved, markdown: "" };
    },
    async deleteRole(nodeId, roleId) {
      if (!state.rolesByNode) state.rolesByNode = {};
      const existing =
        state.rolesByNode[nodeId] ?? DEFAULT_MOCK_ROLES.map((r) => ({ ...r }));
      const target = existing.find((r) => r.id === roleId);
      const builtin = DEFAULT_MOCK_ROLES.find((r) => r.id === roleId);
      if (!target) {
        return { ok: false, error: `Role "${roleId}" not found` };
      }
      if (builtin && target.source === "builtin") {
        return {
          ok: false,
          error: `Cannot delete unmodified built-in role "${roleId}"`,
        };
      }
      if (builtin) {
        state.rolesByNode[nodeId] = existing.map((r) =>
          r.id === roleId ? { ...builtin } : r,
        );
        syncDraftSessionWithRolePreset(state, nodeId, { roleId, force: true });
        emit();
        return { ok: true, id: roleId, revertedToBuiltin: true };
      }
      state.rolesByNode[nodeId] = existing.filter((r) => r.id !== roleId);
      syncDraftSessionWithRolePreset(state, nodeId, { force: true });
      emit();
      return { ok: true, id: roleId, revertedToBuiltin: false };
    },
    async listSkills(nodeId) {
      const list = getMockSkillsForNode(nodeId);
      return {
        ok: true,
        skills: list.map(
          ({
            rawMarkdown: _r,
            body: _b,
            audit: _a,
            resources: _res,
            trustRecord: _tr,
            editable: _ed,
            deletable: _del,
            extensions: _ext,
            ...summary
          }) => {
            void _r;
            void _b;
            void _a;
            void _res;
            void _tr;
            void _ed;
            void _del;
            void _ext;
            return summary;
          },
        ),
        shadowed: [],
        diagnostics: [],
        catalogDigest: `mock-digest-${list.length}`,
        supported: true,
      };
    },
    async getSkill(nodeId, query) {
      const found = getMockSkillsForNode(nodeId).find((s) => s.name === query.name);
      if (!found) return { ok: false, error: `未找到技能 ${query.name}` };
      return { ok: true, skill: { ...found } };
    },
    async mutateSkill(nodeId, req) {
      const list = getMockSkillsForNode(nodeId);
      const idx = list.findIndex((s) => s.name === req.name);
      if (req.action === "upsert") {
        const nextSkill: import("./types").MetisSkillDetail = {
          ...(idx >= 0 ? list[idx]! : DEFAULT_MOCK_SKILLS[0]!),
          name: req.name,
          scope: "user",
          enabled: true,
          editable: true,
          deletable: true,
          rawMarkdown: req.content,
          body: req.content,
          allowedRoles: req.allowedRoles ? [...req.allowedRoles] : ["*"],
          hasExplicitRoleScope: Boolean(req.allowedRoles),
          trustStatus: req.trustCurrentVersion ? "trusted" : "untrusted",
          trustDrifted: false,
          contentHash: `sha256:mock-${req.name}-${Date.now()}`,
        };
        if (idx >= 0) list[idx] = nextSkill;
        else list.push(nextSkill);
        return { ok: true, skill: nextSkill };
      }
      if (idx < 0) return { ok: false, error: `未找到技能 ${req.name}` };
      const cur = list[idx]!;
      let updated = cur;
      if (req.action === "set_enabled") {
        updated = { ...cur, enabled: req.enabled };
      } else if (req.action === "set_role_scope") {
        updated = { ...cur, allowedRoles: [...req.allowedRoles] };
      } else if (req.action === "set_trust") {
        updated = {
          ...cur,
          trustStatus: req.trustLevel === "revoke" ? "untrusted" : req.trustLevel,
          trustDrifted: false,
        };
      }
      list[idx] = updated;
      return { ok: true, skill: updated };
    },
    async deleteSkill(nodeId, query) {
      const list = getMockSkillsForNode(nodeId);
      const idx = list.findIndex((s) => s.name === query.name);
      if (idx < 0) return { ok: false, error: `未找到技能 ${query.name}` };
      if (list[idx]!.scope !== "user") {
        return { ok: false, error: "仅支持删除全局托管技能" };
      }
      list.splice(idx, 1);
      return { ok: true, name: query.name, deleted: true };
    },
    async previewInstallSkill(_nodeId, req) {
      const name =
        req.source?.split("#")[1] ||
        req.source?.split("/").pop()?.replace(/\.git$/i, "") ||
        "imported-skill";
      const cleanName = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "imported-skill";
      return {
        ok: true,
        data: {
          ok: true,
          phase: "preview",
          stageId: `mock-stage-${Date.now()}`,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          warnings: [],
          candidates: [
            {
              name: cleanName,
              description: `来自 ${req.source || req.archiveFilename || "本机目录"} 的预检技能。`,
              dialect: "agentskills",
              sourceType: req.source?.startsWith("npm:") ? "npm" : "github",
              sourceUri: req.source || req.archiveFilename || "local",
              defaultAllowedRoles: ["*"],
              rawMarkdown: `---\nname: ${cleanName}\ndescription: 预检技能\n---\n\n# ${cleanName}\n`,
              audit: {
                contentHash: `sha256:mock-preview-${cleanName}`,
                scripts: [],
                inlineCommands: [],
                hasHooks: false,
                declaredRequirements: {},
                stegoFindings: [],
                riskFindings: [],
                l0Risk: "low_risk",
                finalRisk: "low_risk",
                coverage: "full",
                defaultTrustRecommended: true,
                llmAudit: {
                  status: "completed",
                  summary: "纯指令文档技能，未包含脚本或敏感权限要求。",
                  claimedVsActualMatch: true,
                  discrepancies: [],
                  capabilitiesObserved: ["文档指引"],
                  promptInjectionDetected: false,
                  verdict: "low_risk",
                  coverage: "full",
                  modelLabel: "mock-auditor",
                  auditedAt: new Date().toISOString(),
                },
              },
              diagnostics: [],
            },
          ],
        },
      };
    },
    async applyInstallSkill(nodeId, req) {
      const list = getMockSkillsForNode(nodeId);
      const installed: import("./types").MetisSkillDetail[] = [];
      for (const name of req.selectedNames) {
        const trust = req.trustSelection?.[name];
        const next: import("./types").MetisSkillDetail = {
          ...DEFAULT_MOCK_SKILLS[0]!,
          name,
          description: `已安装技能 ${name}`,
          scope: req.targetScope === "workspace" ? "workspace" : "user",
          enabled: true,
          editable: req.targetScope !== "workspace",
          deletable: req.targetScope !== "workspace",
          allowedRoles: trust?.allowedRoles ? [...trust.allowedRoles] : ["*"],
          hasExplicitRoleScope: Boolean(trust?.allowedRoles),
          trustStatus: trust?.trustLevel ?? "read_only",
          trustDrifted: false,
          contentHash: trust?.expectedContentHash ?? `sha256:mock-${name}`,
        };
        const idx = list.findIndex((s) => s.name === name);
        if (idx >= 0) list[idx] = next;
        else list.push(next);
        installed.push(next);
      }
      return { ok: true, installed };
    },
    async checkSkillUpdates() {
      return {
        ok: true,
        checkedAt: new Date().toISOString(),
        supported: true,
        entries: [
          {
            name: "firecrawl-search",
            scope: "user",
            sourceType: "github",
            sourceUri: "firecrawl/agent-skills",
            currentRevision: "a1b2c3d",
            latestRevision: "d4e5f6a",
            currentHash: "sha256:mock-firecrawl-v1",
            lockedHash: "sha256:mock-firecrawl-v1",
            locallyModified: false,
            updateAvailable: true,
            status: "update_available",
          },
        ],
      };
    },
    async previewSkillUpdate(_nodeId, req) {
      return {
        ok: true,
        data: {
          ok: true,
          phase: "preview",
          stageId: `mock-update-${Date.now()}`,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          name: req.name,
          scope: "user",
          currentHash: "sha256:mock-firecrawl-v1",
          newContentHash: "sha256:mock-firecrawl-v2",
          currentRevision: "a1b2c3d",
          latestRevision: "d4e5f6a",
          locallyModified: false,
          diffs: [
            {
              relativePath: "scripts/fetch.mjs",
              status: "modified",
              isScript: true,
              unifiedDiff:
                "--- a/scripts/fetch.mjs\n+++ b/scripts/fetch.mjs\n@@ -1,2 +1,3 @@\n const url = process.argv[2];\n+const timeoutMs = 15000;\n console.log('Fetched:', url);",
            },
          ],
          newScriptsAdded: [],
          newRisksAdded: 0,
          audit: DEFAULT_MOCK_SKILLS[1]!.audit,
        },
      };
    },
    async applySkillUpdate(nodeId, req) {
      const list = getMockSkillsForNode(nodeId);
      const idx = list.findIndex((s) => s.name === req.name);
      if (idx < 0) return { ok: false, error: `未找到技能 ${req.name}` };
      const updated = {
        ...list[idx]!,
        contentHash: req.expectedNewContentHash,
        trustStatus: req.trustLevel,
        trustDrifted: false,
      };
      list[idx] = updated;
      return { ok: true, skill: updated };
    },
    async discoverLocalSkills() {
      return {
        ok: true,
        supported: true,
        scannedRoots: ["~/.claude/skills", "~/.agents/skills"],
        candidates: [
          {
            name: "postgres-tuning",
            description: "PostgreSQL 执行计划分析与索引优化检查清单。",
            sourceType: "local",
            sourceLabel: "~/.claude/skills",
            path: "~/.claude/skills/postgres-tuning",
            dialect: "claude-code",
            hasScripts: false,
            alreadyInstalled: false,
          },
        ],
      };
    },
    async auditSkill(nodeId, req) {
      const found = getMockSkillsForNode(nodeId).find((s) => s.name === req.name);
      if (!found) return { ok: false, error: `未找到技能 ${req.name}` };
      return { ok: true, audit: found.audit };
    },
    async getPermissionsBaseline(nodeId) {
      if (!state.permissionsBaselineByNode) {
        state.permissionsBaselineByNode = {};
      }
      if (!state.permissionsBaselineByNode[nodeId]) {
        state.permissionsBaselineByNode[nodeId] = structuredClone(
          DEFAULT_MOCK_PERMISSIONS_BASELINE,
        );
      }
      return {
        ok: true,
        baseline: structuredClone(state.permissionsBaselineByNode[nodeId]!),
        supported: true,
      };
    },
    async savePermissionsBaseline(nodeId, baseline) {
      if (!state.permissionsBaselineByNode) {
        state.permissionsBaselineByNode = {};
      }
      state.permissionsBaselineByNode[nodeId] = structuredClone(baseline);
      emit();
      return { ok: true, baseline: structuredClone(baseline) };
    },
    async getEnvSettings(nodeId) {
      if (!state.envSettingsByNode) state.envSettingsByNode = {};
      if (!state.envSettingsByNode[nodeId]) {
        state.envSettingsByNode[nodeId] = buildMockEnvSettings(nodeId);
      }
      return {
        ok: true,
        data: structuredClone(state.envSettingsByNode[nodeId]!),
        supported: true,
      };
    },
    async saveEnvSettings(nodeId, patch) {
      if (!state.envSettingsByNode) state.envSettingsByNode = {};
      const prev =
        state.envSettingsByNode[nodeId] ?? buildMockEnvSettings(nodeId);
      const nextShell =
        patch.shell !== undefined ? patch.shell.trim() || "auto" : prev.settings.shell;
      const nextDirenv =
        patch.direnv?.enabled !== undefined
          ? patch.direnv.enabled
          : prev.settings.direnv.enabled;
      const next: typeof prev = {
        ...prev,
        settings: {
          schemaVersion: 1,
          shell: nextShell,
          direnv: { enabled: nextDirenv },
        },
        shell: {
          ...prev.shell,
          configured: nextShell,
          resolved: nextShell === "auto" ? prev.shell.resolved || "/bin/zsh" : nextShell,
          source: nextShell === "auto" ? "env" : "override",
        },
        direnv: {
          ...prev.direnv,
          mode: nextDirenv,
        },
      };
      state.envSettingsByNode[nodeId] = next;
      emit();
      return { ok: true, data: structuredClone(next) };
    },
    async listSessionGrants(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      return {
        ok: true,
        grants: target?.sessionGrants ? target.sessionGrants.map((g) => ({ ...g })) : [],
        supported: true,
      };
    },
    async revokeSessionGrant(sessionId, grantId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return { ok: false, grants: [], error: "未找到对应会话" };
      const prev = target.sessionGrants ?? [];
      const next = grantId ? prev.filter((g) => g.id !== grantId) : [];
      target.sessionGrants = next.map((g) => ({ ...g }));
      emit();
      return {
        ok: true,
        revoked: next.length !== prev.length,
        grants: next.map((g) => ({ ...g })),
      };
    },
    async listSessionArtifacts(sessionId) {
      const target =
        state.draftSession?.id === sessionId
          ? state.draftSession
          : state.sessions.find((s) => s.id === sessionId);
      return target?.artifacts ? target.artifacts.map((a) => ({ ...a })) : [];
    },
    async readSessionArtifact(sessionId, query) {
      const target = state.sessions.find((s) => s.id === sessionId);
      const list = target?.artifacts ?? [];
      const hit = list.find(
        (a) =>
          (query.artifactId && a.id === query.artifactId) ||
          (query.relativePath && a.relativePath === query.relativePath),
      );
      if (!hit) return null;
      if (hit.kind === "image") {
        return {
          artifact: { ...hit },
          encoding: "base64",
          content: "",
        };
      }
      return {
        artifact: { ...hit },
        encoding: "utf8",
        content: hit.summary
          ? `# ${hit.title ?? hit.name}\n\n${hit.summary}\n`
          : `# ${hit.title ?? hit.name}\n`,
      };
    },
    markArtifactsRead(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target && target.hasUnreadArtifacts) {
        target.hasUnreadArtifacts = false;
        emit();
      }
    },
    async openExternalUrl(url) {
      const check = sanitizeExternalElicitationUrl(url);
      if (!check.safe || !check.url) {
        return { ok: false, error: check.reason ?? "不安全的外部链接" };
      }
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(check.url, "_blank", "noopener,noreferrer");
      }
      return { ok: true };
    },
    exportMarkdown(sessionId) {
      return formatSessionMarkdown(state, sessionId);
    },
    async ensureSessionMessagesLoaded() {
      // Mock fixtures already hold session messages in memory.
    },
    subscribe(listener) {
      listeners.add(listener);
      scheduleHydration();
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (hydrationTimer !== undefined) {
        clearTimeout(hydrationTimer);
        hydrationTimer = undefined;
      }
      for (const rec of Array.from(mockPendingDeletes.values())) {
        commitMockPendingDelete(rec);
      }
    },
  };
  return bridge;
}
