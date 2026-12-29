import {
  DEFAULT_METIS_ROLE_ID,
  resolveCanonicalRoleId,
  type MetisRoleSpec,
} from "@metis/protocol/roles";
import { isAcpProvider } from "./electron-acp";
import type {
  DesktopSnapshot,
  ModelCatalogEntry,
  SessionItem,
} from "./types";

const OFF_SET = new Set(["off", "false", "none", "disabled"]);

export interface RolePresetSyncTarget {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
}

export function resolveDefaultRoleId(
  roles: readonly MetisRoleSpec[] | undefined,
): string {
  if (!roles || roles.length === 0) return DEFAULT_METIS_ROLE_ID;
  return (
    roles.find((r) => r.isDefault)?.id ??
    roles.find((r) => r.id === DEFAULT_METIS_ROLE_ID)?.id ??
    DEFAULT_METIS_ROLE_ID
  );
}

export function findRoleSpecById(
  roles: readonly MetisRoleSpec[] | undefined,
  roleId: string | null | undefined,
): MetisRoleSpec | undefined {
  const raw = roleId?.trim();
  if (!raw || !roles || roles.length === 0) return undefined;
  const canonical = resolveCanonicalRoleId(raw);
  return roles.find((r) => r.id === canonical) ?? roles.find((r) => r.id === raw);
}

function resolveCatalogEffort(
  model: ModelCatalogEntry,
  effortByModel: Readonly<Record<string, string>>,
): string | undefined {
  const savedEffort = effortByModel[`${model.provider}/${model.id}`];
  const r = model.reasoning;
  if (r.kind === "none") return undefined;
  if (r.kind === "toggle") {
    return !savedEffort
      ? r.defaultEnabled
        ? "on"
        : "off"
      : OFF_SET.has(savedEffort.toLowerCase())
        ? "off"
        : "on";
  }
  return savedEffort && r.levels.some((l) => l.id === savedEffort)
    ? savedEffort
    : r.defaultLevel;
}

/**
 * Validate and align a candidate reasoning effort against a catalog model's
 * declared capabilities (case-insensitive). Returns the canonical effort ID,
 * falls back to the model's default level when incompatible, or returns
 * `undefined` when the model exposes no reasoning control.
 */
export function alignEffortForModelCatalogEntry(
  model: ModelCatalogEntry | undefined,
  candidateEffort: string | undefined,
): string | undefined {
  const trimmed = candidateEffort?.trim();
  if (!model) return trimmed || undefined;
  const r = model.reasoning;
  if (r.kind === "none") return undefined;
  if (r.kind === "toggle") {
    if (!trimmed) return undefined;
    return OFF_SET.has(trimmed.toLowerCase()) ? "off" : "on";
  }
  if (!trimmed) return undefined;
  const matched = r.levels.find(
    (l) => l.id.toLowerCase() === trimmed.toLowerCase(),
  );
  if (matched) return matched.id;
  return r.defaultLevel ?? r.levels[0]?.id;
}

/**
 * Resolve the host-level fallback default model selection for a node.
 *
 * Strict priority:
 *   1. Host global default (`state.defaultModelByNode[nodeId]`) — matched against
 *      the configured catalog (or preserved directly for `acp:*` during cold boot).
 *   2. First configured model in `state.modelCatalogByNode[nodeId]`.
 *
 * Never reads ephemeral `state.activeProvider` so single-session model switches
 * never pollute new drafts or defaults.
 */
export function resolveDefaultModelSelection(
  state: DesktopSnapshot,
  nodeId: string,
): { provider?: string; model?: string; effort?: string } {
  const catalog = state.modelCatalogByNode[nodeId] ?? [];
  const configured = catalog.filter((m) => m.configured);
  const configuredDefault = state.defaultModelByNode?.[nodeId] ?? null;

  if (configuredDefault) {
    const matched = configured.find(
      (m) =>
        m.provider.toLowerCase() === configuredDefault.provider.toLowerCase() &&
        m.id.toLowerCase() === configuredDefault.model.toLowerCase(),
    );
    if (matched) {
      const aligned = configuredDefault.effort
        ? alignEffortForModelCatalogEntry(matched, configuredDefault.effort)
        : undefined;
      return {
        provider: matched.provider,
        model: matched.id,
        effort: aligned ?? resolveCatalogEffort(matched, state.effortByModel),
      };
    }
    if (isAcpProvider(configuredDefault.provider)) {
      return {
        provider: configuredDefault.provider,
        model: configuredDefault.model,
        ...(configuredDefault.effort ? { effort: configuredDefault.effort } : {}),
      };
    }
  }

  const pick = configured[0];
  if (!pick) {
    if (configuredDefault) {
      return {
        provider: configuredDefault.provider,
        model: configuredDefault.model,
        ...(configuredDefault.effort ? { effort: configuredDefault.effort } : {}),
      };
    }
    return {};
  }
  return {
    provider: pick.provider,
    model: pick.id,
    effort: resolveCatalogEffort(pick, state.effortByModel),
  };
}

function resolveActiveModelFromCatalog(
  models: readonly ModelCatalogEntry[],
  activeProvider?: string,
  activeModel?: string,
): ModelCatalogEntry | null {
  return (
    models.find(
      (m) =>
        m.id === activeModel && (!activeProvider || m.provider === activeProvider),
    ) ??
    models.find((m) => m.id === activeModel) ??
    models.find((m) => m.configured) ??
    models[0] ??
    null
  );
}

function matchesEngineAffinity(
  provider: string,
  engineAffinity: string | null | undefined,
): boolean {
  const affinity = engineAffinity?.trim();
  if (!affinity) return true;
  if (affinity === "dsh") return !isAcpProvider(provider);
  if (isAcpProvider(affinity)) return provider === affinity;
  return provider === affinity || provider === `acp:${affinity}`;
}

/**
 * Find the configured catalog model referenced by a role's `runtime.preferredModel`.
 * Supports `provider/model` form as well as bare model IDs (preferring `engineAffinity`,
 * then `activeProvider` on ties).
 */
export function matchRolePresetModel(
  preferredModel: string | null | undefined,
  models: readonly ModelCatalogEntry[],
  activeProvider?: string,
  engineAffinity?: string | null,
): ModelCatalogEntry | null {
  const raw = preferredModel?.trim();
  if (!raw) return null;
  const configured = models.filter((m) => m.configured);
  const pool = configured.length > 0 ? configured : models;
  const affinity = engineAffinity?.trim();

  // 1. Exact `provider/model` qualification always wins unambiguously (even when model id contains `/`).
  const qualified = pool.find((m) => `${m.provider}/${m.id}` === raw);
  if (qualified && matchesEngineAffinity(qualified.provider, affinity)) {
    return qualified;
  }

  // 2. When explicit engineAffinity is set, restrict bare-ID matching strictly to that engine.
  const searchPool = affinity
    ? pool.filter((m) => matchesEngineAffinity(m.provider, affinity))
    : pool;

  // 3. Prefer activeProvider on bare model ID ties.
  if (activeProvider) {
    const sameProv = searchPool.find(
      (m) => m.provider === activeProvider && m.id === raw,
    );
    if (sameProv) return sameProv;
  }

  // 4. First matching bare model ID in the scoped pool.
  const exactId = searchPool.find((m) => m.id === raw);
  if (exactId) return exactId;

  return null;
}

/**
 * Resolve a role's preset effort strictly against a target model's declared reasoning capability.
 * Returns `undefined` if the model does not support reasoning or does not recognize the preset level.
 */
export function resolveRolePresetEffortForModel(
  roleEffort: string | null | undefined,
  model: ModelCatalogEntry | null,
): string | undefined {
  const raw = roleEffort?.trim();
  if (!raw || !model) return undefined;
  const r = model.reasoning;
  if (r.kind === "none") return undefined;
  if (r.kind === "toggle") {
    return OFF_SET.has(raw.toLowerCase()) ? "off" : "on";
  }
  const matched = r.levels.find((l) => l.id.toLowerCase() === raw.toLowerCase());
  return matched?.id;
}

/**
 * Compute the model + effort selection to auto-sync for `role` in a new or draft session.
 * Returns `null` when the role declares no compatible preset override.
 */
export function resolveRolePresetSyncTarget(params: {
  readonly role: MetisRoleSpec | undefined;
  readonly models: readonly ModelCatalogEntry[];
  readonly activeProvider?: string;
  readonly activeModel?: string;
  readonly effortByModel: Readonly<Record<string, string>>;
}): RolePresetSyncTarget | null {
  const { role, models, activeProvider, activeModel, effortByModel } = params;
  if (!role?.runtime) return null;
  const engineAffinity = role.runtime.engineAffinity?.trim() || undefined;
  const presetModel = matchRolePresetModel(
    role.runtime.preferredModel,
    models,
    activeProvider,
    engineAffinity,
  );
  if (presetModel) {
    const presetEffort =
      resolveRolePresetEffortForModel(role.runtime.effort, presetModel) ??
      resolveCatalogEffort(presetModel, effortByModel);
    return {
      provider: presetModel.provider,
      model: presetModel.id,
      ...(presetEffort !== undefined ? { effort: presetEffort } : {}),
    };
  }

  // Fallback for custom or not-yet-probed model IDs when the target provider is known & configured.
  const rawPreferred = role.runtime.preferredModel?.trim();
  if (rawPreferred) {
    const configured = models.filter((m) => m.configured);
    const pool = configured.length > 0 ? configured : models;
    const rawEffort = role.runtime.effort?.trim() || undefined;
    const slashIdx = rawPreferred.indexOf("/");
    let hasExplicitProviderPrefix = false;
    if (slashIdx > 0) {
      const qualProvider = rawPreferred.slice(0, slashIdx).trim();
      const qualModel = rawPreferred.slice(slashIdx + 1).trim();
      const isKnownCatalogProvider =
        isAcpProvider(qualProvider) ||
        models.some((m) => m.provider === qualProvider);
      if (isKnownCatalogProvider) {
        hasExplicitProviderPrefix = true;
      }
      if (
        qualProvider &&
        qualModel &&
        matchesEngineAffinity(qualProvider, engineAffinity) &&
        (isAcpProvider(qualProvider) || pool.some((m) => m.provider === qualProvider))
      ) {
        return {
          provider: qualProvider,
          model: qualModel,
          ...(rawEffort ? { effort: rawEffort } : {}),
        };
      }
    }
    if (engineAffinity && !hasExplicitProviderPrefix) {
      const affineEntry =
        (activeProvider && matchesEngineAffinity(activeProvider, engineAffinity)
          ? pool.find((m) => m.provider === activeProvider)
          : undefined) ??
        pool.find((m) => matchesEngineAffinity(m.provider, engineAffinity));
      if (affineEntry) {
        return {
          provider: affineEntry.provider,
          model: rawPreferred,
          ...(rawEffort ? { effort: rawEffort } : {}),
        };
      }
      if (isAcpProvider(engineAffinity)) {
        return {
          provider: engineAffinity,
          model: rawPreferred,
          ...(rawEffort ? { effort: rawEffort } : {}),
        };
      }
    }
    // Unprobed/custom bare ACP model: when exactly one ACP provider is present in the
    // catalog, route there instead of silently falling back to the default DSH model.
    if (!engineAffinity && !hasExplicitProviderPrefix && !rawPreferred.includes("/")) {
      const acpProviders = [
        ...new Set(pool.filter((m) => isAcpProvider(m.provider)).map((m) => m.provider)),
      ];
      if (acpProviders.length === 1) {
        return {
          provider: acpProviders[0]!,
          model: rawPreferred,
          ...(rawEffort ? { effort: rawEffort } : {}),
        };
      }
    }
  }

  // If no preferredModel is set, respect explicit engineAffinity when configured.
  if (engineAffinity && !rawPreferred) {
    const configured = models.filter((m) => m.configured);
    const pool = configured.length > 0 ? configured : models;
    const currentEntry = resolveActiveModelFromCatalog(
      pool,
      activeProvider,
      activeModel,
    );
    const affineEntry =
      (currentEntry && matchesEngineAffinity(currentEntry.provider, engineAffinity)
        ? currentEntry
        : undefined) ??
      (activeProvider && matchesEngineAffinity(activeProvider, engineAffinity)
        ? pool.find((m) => m.provider === activeProvider)
        : undefined) ??
      pool.find((m) => matchesEngineAffinity(m.provider, engineAffinity));
    if (affineEntry) {
      const presetEffort =
        resolveRolePresetEffortForModel(role.runtime.effort, affineEntry) ??
        resolveCatalogEffort(affineEntry, effortByModel);
      return {
        provider: affineEntry.provider,
        model: affineEntry.id,
        ...(presetEffort !== undefined ? { effort: presetEffort } : {}),
      };
    }
  }

  if (role.runtime.effort?.trim()) {
    const currentEntry = resolveActiveModelFromCatalog(
      models,
      activeProvider,
      activeModel,
    );
    if (!currentEntry) return null;
    const presetEffort = resolveRolePresetEffortForModel(
      role.runtime.effort,
      currentEntry,
    );
    if (presetEffort !== undefined) {
      return {
        provider: currentEntry.provider,
        model: currentEntry.id,
        effort: presetEffort,
      };
    }
  }
  return null;
}

/**
 * Format a catalog entry's option value for role preset storage:
 * - Always qualifies external ACP entries (`acp:<driver>/<model>`) so presets survive restarts
 *   even before an ACP engine's model list is probed (and never saves bare `"default"`).
 * - Keeps unique DSH model IDs bare (`id`), qualifying as `provider/id` when multiple providers
 *   expose the same bare model ID.
 */
export function formatRolePresetModelOptionValue(
  entry: Pick<ModelCatalogEntry, "provider" | "id">,
  catalog: readonly ModelCatalogEntry[],
): string {
  if (isAcpProvider(entry.provider)) {
    return `${entry.provider}/${entry.id}`;
  }
  const duplicateCount = catalog.reduce(
    (count, item) => (item.id === entry.id ? count + 1 : count),
    0,
  );
  return duplicateCount > 1 ? `${entry.provider}/${entry.id}` : entry.id;
}

/**
 * Canonicalize a saved role `preferredModel` before persisting it. Legacy bare ACP
 * model IDs (e.g. `gemini-4-neon`) become `acp:<driver>/<model>` when the catalog
 * identifies their owner, so presets survive restarts and unprobed engine catalogs.
 */
export function canonicalizeRolePreferredModelForCatalog(
  preferredModel: string | null | undefined,
  catalog: readonly ModelCatalogEntry[],
  engineAffinity?: string | null,
): string {
  const raw = preferredModel?.trim() ?? "";
  if (!raw) return "";
  const matched = findCatalogModelForRoleDraft(raw, catalog, engineAffinity);
  if (!matched) return raw;
  return formatRolePresetModelOptionValue(matched, catalog);
}

/**
 * Resolve a saved `runtime.preferredModel` string to the corresponding `<option>` value
 * in `SettingsRolesTab` (or `null` if it should use custom text input).
 */
export function resolveRolePreferredModelOptionValue(
  preferredModel: string | null | undefined,
  catalog: readonly ModelCatalogEntry[],
  engineAffinity?: string | null,
): string | null {
  const raw = preferredModel?.trim();
  if (!raw) return "";
  const affinity = engineAffinity?.trim();
  const exactQualified = catalog.find((m) => `${m.provider}/${m.id}` === raw);
  if (exactQualified && matchesEngineAffinity(exactQualified.provider, affinity)) {
    return formatRolePresetModelOptionValue(exactQualified, catalog);
  }
  const scopedCatalog = affinity
    ? catalog.filter((m) => matchesEngineAffinity(m.provider, affinity))
    : catalog;
  const exactId = scopedCatalog.find((m) => m.id === raw);
  if (exactId) {
    return formatRolePresetModelOptionValue(exactId, catalog);
  }
  return null;
}

/**
 * Return true if `engineAffinity` is compatible with `provider`.
 */
export function isEngineAffinityCompatibleWithProvider(
  engineAffinity: string | null | undefined,
  provider: string | null | undefined,
): boolean {
  const targetProvider = provider?.trim();
  if (!targetProvider) return true;
  return matchesEngineAffinity(targetProvider, engineAffinity);
}

/**
 * Find the catalog entry corresponding to a role editor draft's model selection
 * (searching the full catalog regardless of configured flag so the Roles UI can
 * render exact provider-declared reasoning capabilities for any listed model).
 */
export function findCatalogModelForRoleDraft(
  preferredModel: string | null | undefined,
  catalog: readonly ModelCatalogEntry[],
  engineAffinity?: string | null,
): ModelCatalogEntry | null {
  const raw = preferredModel?.trim();
  if (!raw || catalog.length === 0) return null;
  const affinity = engineAffinity?.trim();
  const exactQualified = catalog.find((m) => `${m.provider}/${m.id}` === raw);
  if (exactQualified && matchesEngineAffinity(exactQualified.provider, affinity)) {
    return exactQualified;
  }
  const scoped = affinity
    ? catalog.filter((m) => matchesEngineAffinity(m.provider, affinity))
    : catalog;
  return scoped.find((m) => m.id === raw) ?? null;
}

/**
 * Reconcile a role editor draft's `effort` against a newly selected catalog model's
 * declared reasoning capabilities: preserves compatible effort (normalized to canonical id),
 * and clears incompatible effort to `""` (follow model default).
 */
export function reconcileRoleDraftEffortForModel(
  currentEffort: string | null | undefined,
  model: ModelCatalogEntry | null,
): string {
  const raw = currentEffort?.trim() ?? "";
  if (!raw) return "";
  if (!model) return raw;
  return resolveRolePresetEffortForModel(raw, model) ?? "";
}

/**
 * Check whether a model/effort tuple equals the resolved role preset for a draft session.
 */
export function isMatchingRolePresetSelection(params: {
  readonly role: MetisRoleSpec | undefined;
  readonly models: readonly ModelCatalogEntry[];
  readonly activeProvider?: string;
  readonly activeModel?: string;
  readonly effortByModel: Readonly<Record<string, string>>;
  readonly selection: {
    readonly provider?: string;
    readonly model?: string;
    readonly effort?: string;
  };
}): boolean {
  const preset = resolveRolePresetSyncTarget({
    role: params.role,
    models: params.models,
    activeProvider: params.activeProvider,
    activeModel: params.activeModel,
    effortByModel: params.effortByModel,
  });
  if (!preset) return false;
  return (
    preset.provider === params.selection.provider &&
    preset.model === params.selection.model &&
    (preset.effort ?? undefined) === (params.selection.effort ?? undefined)
  );
}

/**
 * Synchronize an open draft session's model/provider/effort with its role's saved preset.
 * Returns `true` if `state.draftSession` was modified.
 */
export function syncDraftSessionWithRolePreset(
  state: DesktopSnapshot,
  nodeId: string,
  opts?: {
    readonly roleId?: string;
    readonly force?: boolean;
  },
): boolean {
  const draft = state.draftSession;
  if (!draft || draft.hostId !== nodeId) return false;
  const hostRoles = state.rolesByNode?.[nodeId] ?? [];
  if (hostRoles.length === 0) return false;
  const targetRoleId = draft.roleId?.trim()
    ? resolveCanonicalRoleId(draft.roleId.trim())
    : resolveDefaultRoleId(hostRoles);
  if (opts?.roleId && resolveCanonicalRoleId(opts.roleId) !== targetRoleId) {
    return false;
  }
  if (!opts?.force && draft.draftModelOverridden === true) {
    return false;
  }
  const matchedRole = findRoleSpecById(hostRoles, targetRoleId);
  if (!matchedRole) return false;

  let changed = false;
  if (!draft.roleId) {
    draft.roleId = matchedRole.id;
    changed = true;
  }
  if (draft.roleName !== matchedRole.name) {
    draft.roleName = matchedRole.name;
    changed = true;
  }

  const fallbackDefaults = resolveDefaultModelSelection(state, nodeId);
  const preset = resolveRolePresetSyncTarget({
    role: matchedRole,
    models: state.modelCatalogByNode[nodeId] ?? [],
    activeProvider: fallbackDefaults.provider,
    activeModel: fallbackDefaults.model,
    effortByModel: state.effortByModel,
  });
  if (!preset) {
    const configuredDefault = state.defaultModelByNode?.[nodeId] ?? null;
    if (!configuredDefault) return changed;
    if (
      (fallbackDefaults.provider || fallbackDefaults.model) &&
      (draft.provider !== fallbackDefaults.provider ||
        draft.model !== fallbackDefaults.model ||
        draft.effort !== fallbackDefaults.effort)
    ) {
      draft.provider = fallbackDefaults.provider;
      draft.model = fallbackDefaults.model;
      draft.effort = fallbackDefaults.effort;
      draft.draftModelOverridden = false;
      changed = true;
    }
    return changed;
  }

  if (
    draft.provider !== preset.provider ||
    draft.model !== preset.model ||
    draft.effort !== preset.effort
  ) {
    draft.provider = preset.provider;
    draft.model = preset.model;
    draft.effort = preset.effort;
    draft.draftModelOverridden = false;
    changed = true;
  }
  return changed;
}

export type DraftRoleSyncResult = {
  readonly draft: SessionItem;
  readonly changed: boolean;
};
