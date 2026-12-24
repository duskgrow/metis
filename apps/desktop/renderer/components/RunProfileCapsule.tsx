import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  BookmarkCheck,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Eye,
  Lock,
  RotateCcw,
  Search,
  Settings2,
  Shield,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import type {
  ConfigurableProviderInfo,
  MetisRoleSpec,
  MetisSandboxLevel,
  ModelCatalogEntry,
} from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import { isMacPlatform } from "../keyboard/registry";
import { resolveActiveModelEntry, resolveEffort, resolveSessionEffort } from "./ModelEffortPicker";
import { ProviderGlyph, resolveProviderGlyphKind } from "./ProviderGlyph";
import { formatSandboxLabel } from "./role-display-utils";

const OFF_SET = new Set(["off", "false", "none", "disabled"]);

function fuzzyMatch(haystack: string, needle: string): boolean {
  const q = needle.toLowerCase().trim();
  if (!q) return true;
  const h = haystack.toLowerCase();
  if (h.includes(q)) return true;
  let hi = 0;
  for (const ch of q) {
    const i = h.indexOf(ch, hi);
    if (i === -1) return false;
    hi = i + 1;
  }
  return true;
}

function fmtCtx(n?: number): string | null {
  if (!n || !Number.isFinite(n) || n <= 0) return null;
  return n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : `${Math.round(n / 1000)}K`;
}

function secondaryEffortDescription(label: string, fullLabel?: string): string | null {
  const clean = fullLabel?.trim();
  if (!clean) return null;
  if (clean.toLowerCase() === label.trim().toLowerCase()) return null;
  return clean;
}

function ModelProviderGlyph({
  provider,
  providerName,
}: {
  readonly provider: string;
  readonly providerName: string;
}) {
  const kind = resolveProviderGlyphKind({
    providerId: provider,
    sourceKey: providerName,
  });
  if (kind !== "fallback") {
    return (
      <ProviderGlyph
        providerId={provider}
        sourceKey={providerName}
        size={12}
        className="mep-glyph-icon"
      />
    );
  }
  return (
    <Cpu size={12} strokeWidth={1.7} className="mep-glyph-icon" aria-hidden="true" />
  );
}

/**
 * Find the configured catalog model referenced by a role's `runtime.preferredModel`.
 * Supports bare model IDs (preferring `activeProvider` on ties) as well as `provider/model` form.
 */
export function matchRolePresetModel(
  preferredModel: string | null | undefined,
  models: readonly ModelCatalogEntry[],
  activeProvider?: string,
): ModelCatalogEntry | null {
  const raw = preferredModel?.trim();
  if (!raw) return null;
  const configured = models.filter((m) => m.configured);
  const pool = configured.length > 0 ? configured : models;
  if (activeProvider) {
    const sameProv = pool.find((m) => m.provider === activeProvider && m.id === raw);
    if (sameProv) return sameProv;
  }
  const exactId = pool.find((m) => m.id === raw);
  if (exactId) return exactId;
  const qualified = pool.find((m) => `${m.provider}/${m.id}` === raw);
  if (qualified) return qualified;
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

export interface RolePresetSyncTarget {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
}

/**
 * Compute the model + effort selection to auto-sync when switching to `role` in a draft composer.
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
  const presetModel = matchRolePresetModel(role.runtime.preferredModel, models, activeProvider);
  if (presetModel) {
    const presetEffort =
      resolveRolePresetEffortForModel(role.runtime.effort, presetModel) ??
      resolveEffort(presetModel, effortByModel);
    return {
      provider: presetModel.provider,
      model: presetModel.id,
      ...(presetEffort !== undefined ? { effort: presetEffort } : {}),
    };
  }
  if (role.runtime.effort?.trim()) {
    const currentEntry = resolveActiveModelEntry(models, activeProvider, activeModel);
    if (!currentEntry) return null;
    const presetEffort = resolveRolePresetEffortForModel(role.runtime.effort, currentEntry);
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

export interface ProfilePresetDiff {
  readonly hasRolePreset: boolean;
  readonly isOverridden: boolean;
  readonly differsFromSavedPreset: boolean;
  readonly resetTarget: RolePresetSyncTarget | null;
}

export function evaluateProfilePresetDiff(params: {
  readonly role: MetisRoleSpec | undefined;
  readonly activeEntry: ModelCatalogEntry | null;
  readonly activeEffort: string | undefined;
  readonly models: readonly ModelCatalogEntry[];
  readonly activeProvider?: string;
  readonly effortByModel: Readonly<Record<string, string>>;
}): ProfilePresetDiff {
  const { role, activeEntry, activeEffort, models, activeProvider, effortByModel } = params;
  const savedModel = role?.runtime?.preferredModel?.trim() || "";
  const savedEffort = role?.runtime?.effort?.trim() || "";
  const hasRolePreset = Boolean(savedModel || savedEffort);

  const presetModelEntry = matchRolePresetModel(savedModel, models, activeProvider);
  const modelOverridden = Boolean(
    savedModel &&
      activeEntry &&
      activeEntry.id !== savedModel &&
      `${activeEntry.provider}/${activeEntry.id}` !== savedModel,
  );
  const targetForEffort = presetModelEntry ?? activeEntry;
  const resolvedSavedEffort = resolveRolePresetEffortForModel(savedEffort, targetForEffort);
  const effortOverridden = Boolean(
    savedEffort &&
      resolvedSavedEffort !== undefined &&
      activeEffort !== undefined &&
      resolvedSavedEffort.toLowerCase() !== activeEffort.toLowerCase(),
  );
  const isOverridden = modelOverridden || effortOverridden;

  const currentModelId = activeEntry?.id ?? "";
  const currentEffortId = activeEffort ?? "";
  const differsFromSavedPreset = Boolean(
    activeEntry &&
      (savedModel !== currentModelId ||
        (activeEntry.reasoning.kind !== "none" && savedEffort !== currentEffortId)),
  );

  const resetTarget = isOverridden
    ? resolveRolePresetSyncTarget({
        role,
        models,
        activeProvider,
        activeModel: activeEntry?.id,
        effortByModel,
      })
    : null;

  return {
    hasRolePreset,
    isOverridden,
    differsFromSavedPreset,
    resetTarget,
  };
}

/**
 * Build a lossless `bridge.saveRole` payload for saving the active model/effort
 * as the role's default:
 * - Unmodified built-ins and existing incremental (`patch`) overrides stay incremental
 *   (`extendsBuiltin: true`) while preserving all prior overrides such as `promptAppend`.
 * - Legacy full built-in overrides and custom user roles preserve their custom prompt/fields.
 * - Switching to a non-reasoning model (`effort === undefined`) clears any stale `runtime.effort`.
 */
export function buildRolePresetSaveInput(
  role: MetisRoleSpec,
  preset: { readonly preferredModel: string; readonly effort?: string },
): { readonly spec: MetisRoleSpec } {
  const isUnmodifiedBuiltin = role.source === "builtin";
  const isIncrementalOverride =
    role.overridesBuiltin === true &&
    (role.overrideMode === "patch" || role.extendsBuiltin === true);
  const { effort: _prevEffort, ...restRuntime } = role.runtime ?? {};
  void _prevEffort;
  const nextRuntime = {
    ...restRuntime,
    preferredModel: preset.preferredModel,
    ...(preset.effort !== undefined ? { effort: preset.effort } : {}),
  };
  return {
    spec: {
      ...role,
      ...(isUnmodifiedBuiltin || isIncrementalOverride
        ? { extendsBuiltin: true, overrideMode: "patch" as const }
        : {}),
      runtime: nextRuntime,
    },
  };
}

export interface RunProfileCapsuleProps {
  readonly roles: readonly MetisRoleSpec[];
  readonly activeRoleId: string;
  readonly roleDisplayName: string;
  readonly isRoleLocked: boolean;
  readonly rolePulse?: boolean;
  readonly models: readonly ModelCatalogEntry[];
  readonly providers: readonly ConfigurableProviderInfo[];
  readonly activeProvider?: string;
  readonly activeModel?: string;
  readonly effortByModel: Readonly<Record<string, string>>;
  readonly activeEffort?: string;
  readonly disabled?: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelectRole: (roleId: string) => void;
  readonly onSelectModel: (provider: string, model: string, effort?: string) => void;
  readonly onSaveRolePreset?: (
    role: MetisRoleSpec,
    preset: { readonly preferredModel: string; readonly effort?: string },
  ) => Promise<{ readonly ok: boolean; readonly error?: string }> | { readonly ok: boolean; readonly error?: string };
  readonly onOpenRoleSettings?: () => void;
  readonly onOpenModelSettings?: (provider?: string) => void;
  readonly onReturnFocus?: () => void;
}

export function RunProfileCapsule({
  roles,
  activeRoleId,
  roleDisplayName,
  isRoleLocked,
  rolePulse = false,
  models,
  providers,
  activeProvider,
  activeModel,
  effortByModel,
  activeEffort,
  disabled = false,
  open,
  onOpenChange,
  onSelectRole,
  onSelectModel,
  onSaveRolePreset,
  onOpenRoleSettings,
  onOpenModelSettings,
  onReturnFocus,
}: RunProfileCapsuleProps) {
  const [query, setQuery] = useState("");
  const [showUnconf, setShowUnconf] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetSavedFlash, setPresetSavedFlash] = useState(false);
  const [presetSaveError, setPresetSaveError] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onReturnFocusRef = useRef(onReturnFocus);
  onReturnFocusRef.current = onReturnFocus;

  useRegisterOverlay(open);

  useEffect(
    () => () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    },
    [],
  );

  const activeRole = useMemo(
    () => roles.find((r) => r.id === activeRoleId),
    [roles, activeRoleId],
  );
  const activeSandbox: MetisSandboxLevel =
    activeRole?.permissions.sandbox ?? "workspace-write";
  const sandboxLabel = formatSandboxLabel(activeSandbox);

  const activeEntry = useMemo(
    () => resolveActiveModelEntry(models, activeProvider, activeModel),
    [models, activeModel, activeProvider],
  );
  const resolvedEff = activeEntry ? resolveSessionEffort(activeEntry, activeEffort) : undefined;

  const effortChipLabel = useMemo(() => {
    if (!activeEntry || activeEntry.reasoning.kind === "none") return null;
    if (activeEntry.reasoning.kind === "toggle") {
      const isOn = resolvedEff
        ? !OFF_SET.has(resolvedEff.toLowerCase())
        : activeEntry.reasoning.defaultEnabled;
      return isOn ? (activeEntry.reasoning.label ?? "thinking") : "off";
    }
    const lvl = resolvedEff
      ? activeEntry.reasoning.levels.find((l) => l.id === resolvedEff)
      : undefined;
    return lvl?.label ?? "default";
  }, [activeEntry, resolvedEff]);

  const presetDiff = useMemo(
    () =>
      evaluateProfilePresetDiff({
        role: activeRole,
        activeEntry,
        activeEffort: resolvedEff,
        models,
        activeProvider,
        effortByModel,
      }),
    [activeRole, activeEntry, resolvedEff, models, activeProvider, effortByModel],
  );

  const groupedModels = useMemo(() => {
    const list: Array<{
      readonly provider: string;
      readonly providerName: string;
      readonly items: ModelCatalogEntry[];
    }> = [];
    const map = new Map<
      string,
      { provider: string; providerName: string; items: ModelCatalogEntry[] }
    >();
    for (const m of models) {
      if (
        !m.configured ||
        !fuzzyMatch(`${m.displayName} ${m.id} ${m.providerName} ${m.provider}`, query)
      ) {
        continue;
      }
      let g = map.get(m.provider);
      if (!g) {
        g = { provider: m.provider, providerName: m.providerName, items: [] };
        map.set(m.provider, g);
        list.push(g);
      }
      g.items.push(m);
    }
    return list;
  }, [models, query]);

  const unconfiguredProviders = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ readonly provider: string; readonly displayName: string }> = [];
    for (const p of providers) {
      if (p.hasKey || seen.has(p.provider)) continue;
      if (
        fuzzyMatch(
          `${p.displayName} ${p.provider} ${(p.models ?? []).map((m) => `${m.id} ${m.name ?? ""}`).join(" ")}`,
          query,
        )
      ) {
        seen.add(p.provider);
        out.push({ provider: p.provider, displayName: p.displayName });
      }
    }
    for (const m of models) {
      if (m.configured || seen.has(m.provider)) continue;
      if (fuzzyMatch(`${m.providerName} ${m.provider} ${m.displayName} ${m.id}`, query)) {
        seen.add(m.provider);
        out.push({ provider: m.provider, displayName: m.providerName });
      }
    }
    return out;
  }, [providers, models, query]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    setQuery("");
    setPresetSaveError(null);
    const timer = window.setTimeout(() => {
      if (searchRef.current && models.length > 0) {
        popoverRef.current?.focus();
      } else {
        popoverRef.current?.focus();
      }
    }, 0);
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onOpenChangeRef.current(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      if (
        document.querySelector(".modal-backdrop") ||
        (e.target instanceof Element &&
          e.target.closest('[role="dialog"][aria-modal="true"]'))
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onOpenChangeRef.current(false);
      onReturnFocusRef.current?.();
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, models.length]);

  const closeAndFocus = () => {
    onOpenChange(false);
    window.setTimeout(() => onReturnFocus?.(), 0);
  };

  const handleSelectModelEntry = (entry: ModelCatalogEntry) => {
    const sameModel =
      activeEntry !== null &&
      activeEntry.provider === entry.provider &&
      activeEntry.id === entry.id;
    const nextEff = sameModel
      ? resolveSessionEffort(entry, activeEffort)
      : (resolveRolePresetEffortForModel(activeRole?.runtime?.effort, entry) ??
        resolveEffort(entry, effortByModel));
    onSelectModel(entry.provider, entry.id, nextEff);
  };

  const handleSaveAsRoleDefault = async () => {
    if (!onSaveRolePreset || !activeRole || !activeEntry || savingPreset) return;
    setSavingPreset(true);
    setPresetSaveError(null);
    try {
      const res = await onSaveRolePreset(activeRole, {
        preferredModel: activeEntry.id,
        ...(resolvedEff !== undefined ? { effort: resolvedEff } : {}),
      });
      if (!res.ok) {
        setPresetSaveError(res.error ?? "保存角色默认失败");
        return;
      }
      setPresetSavedFlash(true);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => {
        flashTimerRef.current = null;
        setPresetSavedFlash(false);
      }, 1800);
    } finally {
      setSavingPreset(false);
    }
  };

  const handleResetToRolePreset = () => {
    if (!presetDiff.resetTarget) return;
    onSelectModel(
      presetDiff.resetTarget.provider,
      presetDiff.resetTarget.model,
      presetDiff.resetTarget.effort,
    );
  };

  const onPopoverKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeAndFocus();
    }
  };

  const shortcutEffort = isMacPlatform() ? "⌘⇧E" : "Ctrl+Shift+E";
  const hasSemanticDot =
    activeSandbox === "read-only" || activeSandbox === "unrestricted";
  const modelShortLabel = activeEntry?.displayName ?? (models.length === 0 ? "配置模型" : "选择模型");

  const triggerTitleParts = [
    `角色：${roleDisplayName}（${sandboxLabel}${isRoleLocked ? " · 已锁定" : " · ⇧Tab 切换"}）`,
    activeEntry ? `模型：${activeEntry.providerName} · ${activeEntry.displayName}` : "未配置模型",
  ];
  if (effortChipLabel) {
    triggerTitleParts.push(`思考力度：${effortChipLabel}（${shortcutEffort}）`);
  }
  if (presetDiff.isOverridden) {
    triggerTitleParts.push("已临时覆盖角色默认配置");
  }
  const triggerTitle = triggerTitleParts.join(" · ");

  const showFooter = Boolean(
    activeRole &&
      (presetDiff.isOverridden ||
        (onSaveRolePreset && activeEntry && presetDiff.differsFromSavedPreset) ||
        presetSavedFlash ||
        presetSaveError),
  );

  return (
    <div className="pop-anchor run-profile-anchor" ref={rootRef}>
      <button
        type="button"
        className={`composer-chip run-profile-capsule${isRoleLocked ? " is-role-locked" : ""}${rolePulse ? " role-pulse" : ""}${activeSandbox === "unrestricted" ? " is-unrestricted" : ""}${presetDiff.isOverridden ? " is-overridden" : ""}`}
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
        title={triggerTitle}
        aria-label={triggerTitle}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="run-profile-trigger"
        data-role-id={activeRoleId}
        data-role-locked={isRoleLocked ? "true" : "false"}
        data-model-id={activeEntry?.id ?? ""}
        data-effort={resolvedEff ?? ""}
        data-profile-overridden={presetDiff.isOverridden ? "true" : "false"}
      >
        {hasSemanticDot ? (
          <span
            className={`role-chip-dot sandbox-${activeSandbox}`}
            aria-hidden="true"
          />
        ) : (
          <Shield size={12} className="role-chip-icon" aria-hidden="true" />
        )}
        <span className="rpc-role" data-testid="run-profile-role-label">
          {roleDisplayName}
        </span>
        {isRoleLocked && (
          <Lock size={10} className="role-chip-lock" aria-hidden="true" />
        )}
        <span className="rpc-sep" aria-hidden="true">
          ·
        </span>
        <span className="rpc-model" data-testid="run-profile-model-label">
          {modelShortLabel}
        </span>
        {effortChipLabel && (
          <>
            <span className="rpc-sep rpc-effort-sep" aria-hidden="true">
              ·
            </span>
            <span className="rpc-effort" data-testid="run-profile-effort-label">
              {effortChipLabel}
            </span>
          </>
        )}
        {presetDiff.isOverridden && (
          <span
            className="rpc-override-dot"
            aria-hidden="true"
            title="已临时覆盖角色默认"
          />
        )}
        <ChevronDown size={11} className="mep-chevron" aria-hidden="true" />
      </button>

      {open && (
        <div
          ref={popoverRef}
          tabIndex={-1}
          role="dialog"
          aria-label="运行配置：角色、模型与思考力度"
          className="popover-menu align-right run-profile-popover"
          data-testid="run-profile-popover"
          onKeyDown={onPopoverKeyDown}
        >
          {/* Section 1: Role */}
          <div className="rpc-section">
            <div className="rpc-section-head">
              <div className="rpc-section-title-group">
                <span className="rpc-section-title">角色</span>
                {!isRoleLocked && roles.length > 1 && (
                  <span className="kbd mono">⇧Tab</span>
                )}
                {isRoleLocked && (
                  <span className="rpc-locked-tag">
                    <Lock size={10} aria-hidden="true" />
                    <span>已锁定</span>
                  </span>
                )}
              </div>
              {onOpenRoleSettings && (
                <button
                  type="button"
                  className="rpc-head-link"
                  data-testid="role-picker-manage"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenRoleSettings();
                  }}
                >
                  <Settings2 size={11} aria-hidden="true" />
                  <span>管理角色</span>
                </button>
              )}
            </div>

            {!isRoleLocked ? (
              <div
                className="rpc-role-list"
                role="listbox"
                aria-label="选择会话角色"
                data-testid="role-picker-list"
              >
                {roles.map((role) => {
                  const selected = role.id === activeRoleId;
                  const presetHint = [
                    role.runtime?.preferredModel?.trim(),
                    role.runtime?.effort?.trim(),
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <button
                      key={role.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`popover-item role-option rpc-role-option${selected ? " is-selected" : ""}`}
                      data-testid={`role-option-${role.id}`}
                      onClick={() => onSelectRole(role.id)}
                    >
                      <span className="role-option-main">
                        <span className="role-option-head">
                          <span className="role-option-label">{role.name}</span>
                          <span
                            className={`role-sandbox-badge sandbox-${role.permissions.sandbox}`}
                          >
                            {formatSandboxLabel(role.permissions.sandbox)}
                          </span>
                          {presetHint && (
                            <span className="rpc-role-preset mono" title={`预设：${presetHint}`}>
                              {presetHint}
                            </span>
                          )}
                        </span>
                        {role.description && (
                          <span className="role-option-desc rpc-role-desc">
                            {role.description}
                          </span>
                        )}
                      </span>
                      {selected && (
                        <Check
                          size={12}
                          className="effort-option-check"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="rpc-role-locked-card" data-testid="role-locked-summary">
                <div className="rpc-role-locked-top">
                  <span className="role-option-label">{roleDisplayName}</span>
                  <span className={`role-sandbox-badge sandbox-${activeSandbox}`}>
                    {sandboxLabel}
                  </span>
                </div>
                {activeRole?.description && (
                  <p className="rpc-role-locked-desc">{activeRole.description}</p>
                )}
                <span className="rpc-role-locked-hint">
                  角色在会话创建时锁定；仍可随时切换下方模型与思考力度
                </span>
              </div>
            )}
          </div>

          <div className="popover-sep" />

          {/* Section 2: Model */}
          <div className="rpc-section">
            <div className="rpc-section-head">
              <span className="rpc-section-title">模型</span>
              {onOpenModelSettings && (
                <button
                  type="button"
                  className="rpc-head-link"
                  data-testid="run-profile-manage-models"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenModelSettings(activeEntry?.provider ?? activeProvider);
                  }}
                >
                  <SlidersHorizontal size={11} aria-hidden="true" />
                  <span>模型设置</span>
                </button>
              )}
            </div>

            {models.length === 0 ? (
              <div className="rpc-empty-models">
                <span className="rpc-empty-text">尚未配置可用模型</span>
                {onOpenModelSettings && (
                  <button
                    type="button"
                    className="btn-secondary st-btn-sm"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenModelSettings();
                    }}
                  >
                    前往配置密钥 →
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="model-search-box rpc-search">
                  <Search size={12} className="mep-glyph-icon" aria-hidden="true" />
                  <input
                    ref={searchRef}
                    type="text"
                    className="model-search-input"
                    data-testid="run-profile-model-search"
                    placeholder="搜索模型或提供商…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>
                <div
                  className="rpc-model-list"
                  role="listbox"
                  aria-label="选择模型"
                  data-testid="run-profile-model-list"
                >
                  {groupedModels.map((g) => (
                    <div key={g.provider} className="rpc-group">
                      <div className="rpc-group-head">
                        <ModelProviderGlyph
                          provider={g.provider}
                          providerName={g.providerName}
                        />
                        <span>{g.providerName}</span>
                      </div>
                      {g.items.map((m) => {
                        const selected =
                          activeEntry !== null &&
                          activeEntry.provider === m.provider &&
                          activeEntry.id === m.id;
                        const ctx = fmtCtx(m.contextWindow);
                        return (
                          <button
                            key={`${m.provider}/${m.id}`}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className={`popover-item rpc-model-item${selected ? " is-selected" : ""}`}
                            data-testid={`run-profile-model-option-${m.provider}/${m.id}`}
                            onClick={() => handleSelectModelEntry(m)}
                          >
                            <span className="mep-row-main">
                              <span className="mep-row-name">{m.displayName}</span>
                            </span>
                            <span className="mep-row-meta mono">
                              {m.supportsTools === false && (
                                <span className="mep-warn-tag">无工具</span>
                              )}
                              {m.supportsVision && (
                                <span title="支持视觉">
                                  <Eye size={11} aria-label="支持视觉" />
                                </span>
                              )}
                              {m.reasoning.kind !== "none" && (
                                <span title="支持思考推理">
                                  <Sparkles size={11} aria-label="支持思考推理" />
                                </span>
                              )}
                              {ctx && <span>{ctx}</span>}
                              {selected && (
                                <Check
                                  size={12}
                                  className="effort-option-check"
                                  aria-hidden="true"
                                />
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                  {groupedModels.length === 0 && (
                    <div className="rpc-empty-text" style={{ padding: "8px 10px" }}>
                      未找到匹配的模型
                    </div>
                  )}
                  {unconfiguredProviders.length > 0 && (
                    <div>
                      <button
                        type="button"
                        className="mep-unconf-toggle"
                        onClick={() => setShowUnconf((v) => !v)}
                        aria-expanded={showUnconf}
                      >
                        <span className="mep-row-main">
                          {showUnconf ? (
                            <ChevronDown size={11} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={11} aria-hidden="true" />
                          )}
                          <span>未配置密钥的提供商 ({unconfiguredProviders.length})</span>
                        </span>
                      </button>
                      {showUnconf &&
                        unconfiguredProviders.map((p) => (
                          <div key={p.provider} className="mep-unconf-row">
                            <span>{p.displayName}</span>
                            {onOpenModelSettings && (
                              <button
                                type="button"
                                className="mep-cfg-btn"
                                onClick={() => {
                                  onOpenChange(false);
                                  onOpenModelSettings(p.provider);
                                }}
                              >
                                配置密钥 →
                              </button>
                            )}
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Section 3: Reasoning Effort (dynamic from model capability) */}
          {activeEntry && activeEntry.reasoning.kind !== "none" && (
            <>
              <div className="popover-sep" />
              <div className="rpc-section" data-testid="run-profile-effort-section">
                <div className="rpc-section-head">
                  <div className="rpc-section-title-group">
                    <span className="rpc-section-title">思考力度</span>
                    <span className="kbd mono">{shortcutEffort}</span>
                  </div>
                </div>

                {activeEntry.reasoning.kind === "toggle" ? (
                  (() => {
                    const isOn = resolvedEff
                      ? !OFF_SET.has(resolvedEff.toLowerCase())
                      : activeEntry.reasoning.defaultEnabled;
                    const toggleLabel = activeEntry.reasoning.label ?? "thinking";
                    return (
                      <div
                        className="rpc-effort-pills"
                        role="group"
                        aria-label="思考开关"
                      >
                        <button
                          type="button"
                          className={`rpc-effort-pill${!isOn ? " active" : ""}`}
                          aria-pressed={!isOn}
                          data-testid="run-profile-effort-option-off"
                          onClick={() =>
                            onSelectModel(activeEntry.provider, activeEntry.id, "off")
                          }
                        >
                          关闭
                        </button>
                        <button
                          type="button"
                          className={`rpc-effort-pill${isOn ? " active" : ""}`}
                          aria-pressed={isOn}
                          data-testid="run-profile-effort-option-on"
                          onClick={() =>
                            onSelectModel(activeEntry.provider, activeEntry.id, "on")
                          }
                        >
                          <Sparkles size={11} aria-hidden="true" />
                          <span>{toggleLabel}</span>
                        </button>
                      </div>
                    );
                  })()
                ) : (
                  <div
                    className="rpc-effort-pills"
                    role="group"
                    aria-label="思考力度等级"
                  >
                    {activeEntry.reasoning.levels.map((lvl) => {
                      const selected = resolvedEff === lvl.id;
                      const isDef = activeEntry.reasoning.kind === "levels" &&
                        activeEntry.reasoning.defaultLevel === lvl.id;
                      const desc = secondaryEffortDescription(lvl.label, lvl.fullLabel);
                      return (
                        <button
                          key={lvl.id}
                          type="button"
                          className={`rpc-effort-pill${selected ? " active" : ""}`}
                          aria-pressed={selected}
                          title={desc ?? (isDef ? `${lvl.label}（默认）` : lvl.label)}
                          data-testid={`run-profile-effort-option-${lvl.id}`}
                          onClick={() =>
                            onSelectModel(activeEntry.provider, activeEntry.id, lvl.id)
                          }
                        >
                          <span>{lvl.label}</span>
                          {isDef && <span className="rpc-effort-default-dot" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}

          {/* Section 4: Preset Quick Actions */}
          {showFooter && activeRole && (
            <>
              <div className="popover-sep" />
              <div className="rpc-footer">
                <div className="rpc-footer-actions">
                  {presetDiff.isOverridden && presetDiff.resetTarget && (
                    <button
                      type="button"
                      className="rpc-footer-btn"
                      data-testid="run-profile-reset-preset"
                      onClick={handleResetToRolePreset}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      <span>恢复角色默认</span>
                    </button>
                  )}
                  {onSaveRolePreset && activeEntry && (presetDiff.differsFromSavedPreset || presetSavedFlash) && (
                    <button
                      type="button"
                      className={`rpc-footer-btn rpc-footer-btn-primary${presetSavedFlash ? " is-saved" : ""}`}
                      disabled={savingPreset}
                      data-testid="run-profile-save-preset"
                      onClick={() => void handleSaveAsRoleDefault()}
                    >
                      {presetSavedFlash ? (
                        <Check size={11} aria-hidden="true" />
                      ) : (
                        <BookmarkCheck size={11} aria-hidden="true" />
                      )}
                      <span>
                        {savingPreset
                          ? "保存中…"
                          : presetSavedFlash
                            ? "已存为角色默认"
                            : `存为「${activeRole.name}」默认`}
                      </span>
                    </button>
                  )}
                </div>
                {presetSaveError && (
                  <div className="rpc-footer-error" role="alert">
                    {presetSaveError}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
