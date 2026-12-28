import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, Pencil, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { resolveMetisRoleArchetype } from "@metis/protocol/roles";
import { useMetisBridge } from "../bridge/context";
import {
  canonicalizeRolePreferredModelForCatalog,
  findCatalogModelForRoleDraft,
  formatRolePresetModelOptionValue,
  isEngineAffinityCompatibleWithProvider,
  reconcileRoleDraftEffortForModel,
  resolveRolePreferredModelOptionValue,
  resolveRolePresetEffortForModel,
} from "../bridge/role-preset-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  MetisCapabilityId,
  MetisDelegationInteraction,
  MetisGlobalPermissionBaseline,
  MetisPermissionEffect,
  MetisRoleArchetype,
  MetisRoleCostTier,
  MetisRoleSpec,
  ModelCatalogEntry,
} from "../bridge/types";
import { CodeSurface } from "./code-surface/CodeSurface";
import { MetisSelect, type MetisSelectOption } from "./primitives/index";
import { formatHostStatusShort } from "./host-status-utils";
import {
  PermissionRuleList,
  PermissionRuleSummaryList,
  isEssentialConfigRedlineRow,
} from "./PermissionRuleList";
import {
  ALL_RULE_CAPABILITIES,
  CORE_CAPABILITIES,
  EFFECT_OPTIONS,
  INTERACTION_OPTIONS,
  INTERACTION_WORK_CAPABILITIES,
  ON_ASK_OPTIONS,
  ROLE_ARCHETYPE_OPTIONS,
  ROLE_COST_TIER_OPTIONS,
  ROLE_ID_RE,
  ROLE_SPECIALIST_TEMPLATES,
  SANDBOX_OPTIONS,
  applyRuleRowPatch,
  buildEngineOptions,
  checkHeterogeneousReviewerHint,
  createEmptyRoleDraft,
  createRoleDraftFromTemplate,
  draftToRoleSpec,
  editableRowToRule,
  effectPillModifier,
  formatCapabilityLabel,
  formatEffectLabel,
  formatInteractionLabel,
  formatOnAskLabel,
  formatRoleArchetypeLabel,
  formatRoleCostTierLabel,
  formatRoleCountSummary,
  formatRoleOriginLabel,
  formatRoleOverrideModeLabel,
  formatRoleStageTag,
  formatSandboxLabel,
  getCapabilityOptionsForRule,
  getRoleOriginKind,
  groupModelCatalogByProvider,
  isBuiltinCapabilityId,
  isProtectedConfigRedlineRule,
  roleToDraft,
  ruleToEditableRow,
  sandboxPillModifier,
  splitCommaList,
  type CapabilityMeta,
  type EditablePromptOverlayRow,
  type EditableRuleRow,
  type RoleEditorDraft,
  type RoleOriginKind,
  type RuleMatchField,
} from "./role-display-utils";

export {
  ALL_RULE_CAPABILITIES,
  CORE_CAPABILITIES,
  INTERACTION_WORK_CAPABILITIES,
  buildEngineOptions,
  draftToRoleSpec,
  editableRowToRule,
  formatRoleOriginLabel,
  getCapabilityOptionsForRule,
  getRoleOriginKind,
  groupModelCatalogByProvider,
  isProtectedConfigRedlineRule,
  roleToDraft,
  ruleToEditableRow,
  type EditablePromptOverlayRow,
  type EditableRuleRow,
  type RoleEditorDraft,
  type RoleOriginKind,
  type RuleMatchField,
};

export interface SettingsRolesTabProps {
  snapshot: DesktopSnapshot;
  nodeId: string;
  onChangeNodeId: (nodeId: string) => void;
  initialExpandedRoleId?: string | null;
  initialEditingRoleId?: string | null;
}

const CUSTOM_MODEL_SENTINEL = "__custom__";

function RoleSlugChipPicker({
  roles,
  valueText,
  allowWildcard = false,
  inputLabel,
  placeholder,
  onChange,
}: {
  readonly roles: readonly MetisRoleSpec[];
  readonly valueText: string;
  readonly allowWildcard?: boolean;
  readonly inputLabel: string;
  readonly placeholder: string;
  readonly onChange: (nextText: string) => void;
}) {
  const [customInput, setCustomInput] = useState("");
  const tokens = splitCommaList(valueText);
  const tokenSet = new Set(tokens);
  const wildcardOn = allowWildcard && tokenSet.has("*");
  const knownIds = new Set(roles.map((r) => r.id));
  const extraIds = tokens.filter((id) => id !== "*" && !knownIds.has(id));

  const toggle = (targetId: string) => {
    if (allowWildcard && targetId === "*") {
      onChange(wildcardOn ? "" : "*");
      return;
    }
    const next = allowWildcard ? tokens.filter((x) => x !== "*") : [...tokens];
    const idx = next.indexOf(targetId);
    if (idx >= 0) next.splice(idx, 1);
    else next.push(targetId);
    onChange(next.join(", "));
  };

  const addCustom = () => {
    const clean = customInput.trim().toLowerCase();
    if (!clean) return;
    if (!tokenSet.has(clean)) {
      const base = allowWildcard ? tokens.filter((x) => x !== "*") : tokens;
      onChange([...base, clean].join(", "));
    }
    setCustomInput("");
  };

  return (
    <div className="st-field-stack">
      <div className="st-model-chips">
        {allowWildcard && (
          <button
            type="button"
            aria-pressed={wildcardOn}
            className={`st-model-chip ${wildcardOn ? "active" : ""}`}
            onClick={() => toggle("*")}
          >
            {wildcardOn && <Check size={11} />}
            <span>* 全部角色</span>
          </button>
        )}
        {roles.map((r) => {
          const active = !wildcardOn && tokenSet.has(r.id);
          return (
            <button
              key={r.id}
              type="button"
              aria-pressed={active}
              title={r.name}
              className={`st-model-chip mono ${active ? "active" : ""}`}
              onClick={() => toggle(r.id)}
            >
              {active && <Check size={11} />}
              <span>{r.id}</span>
            </button>
          );
        })}
        {extraIds.map((slug) => (
          <button
            key={slug}
            type="button"
            aria-pressed
            className="st-model-chip active mono"
            onClick={() => toggle(slug)}
          >
            <Check size={11} />
            <span>{slug}</span>
          </button>
        ))}
      </div>
      <div className="st-inline-form">
        <input
          type="text"
          className="st-input st-input-grow mono"
          aria-label={inputLabel}
          value={customInput}
          placeholder={placeholder}
          onChange={(e) => setCustomInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" && customInput.trim()) {
              e.preventDefault();
              addCustom();
            }
          }}
        />
        <button type="button" className="st-ghost-btn" disabled={!customInput.trim()} onClick={addCustom}>
          <Plus size={12} />
          <span>添加</span>
        </button>
      </div>
    </div>
  );
}

function CapabilityChips({
  items,
  selected,
  onToggle,
  extraIds = [],
}: {
  readonly items: readonly CapabilityMeta[];
  readonly selected: readonly MetisCapabilityId[];
  readonly onToggle: (capId: MetisCapabilityId) => void;
  readonly extraIds?: readonly MetisCapabilityId[];
}) {
  return (
    <div className="st-model-chips">
      {items.map((cap) => {
        const active = selected.includes(cap.id);
        return (
          <button
            key={cap.id}
            type="button"
            aria-pressed={active}
            title={cap.id}
            className={`st-model-chip ${active ? "active" : ""}`}
            onClick={() => onToggle(cap.id)}
          >
            {active && <Check size={11} />}
            <span>{cap.label}</span>
          </button>
        );
      })}
      {extraIds.map((capId) => (
        <button
          key={capId}
          type="button"
          aria-pressed
          title={`点击移除 ${capId}`}
          className="st-model-chip active mono"
          onClick={() => onToggle(capId)}
        >
          <Check size={11} />
          <span>{capId}</span>
        </button>
      ))}
    </div>
  );
}

function RolePromptViewer({ roleId, prompt }: { readonly roleId: string; readonly prompt: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current); }, []);

  const lineCount = prompt ? prompt.split(/\r?\n/u).length : 0;
  const handleCopy = async () => {
    if (!(await writeClipboardText(prompt))) return;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    setCopied(true);
    timerRef.current = window.setTimeout(() => { timerRef.current = null; setCopied(false); }, 1800);
  };

  return (
    <div className="st-role-block">
      <div className="st-section-head">
        <button
          type="button"
          className="st-hidden-toggle"
          aria-expanded={open}
          data-testid={`role-prompt-toggle-${roleId}`}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span className="tnum">系统提示词（{lineCount} 行 · {prompt.length} 字符）</span>
        </button>
        {prompt && (
          <button type="button" className="st-ghost-btn" aria-label="复制系统提示词" onClick={() => void handleCopy()}>
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        )}
      </div>
      {open && (
        <div className="st-role-prompt-box">
          <CodeSurface
            code={prompt || "(未配置系统提示词)"}
            languageOrPath="markdown"
            showLineNumbers
            testId={`role-prompt-code-${roleId}`}
          />
        </div>
      )}
    </div>
  );
}

function RoleInspectBody({
  role,
  heterogeneousHint,
  readOnly,
  confirmingAction,
  busyDeleting,
  busyConverting,
  onRequestConfirm,
  onCancelConfirm,
  onConfirmAction,
  onConvertToIncremental,
  onClone,
  onEdit,
}: {
  readonly role: MetisRoleSpec;
  readonly heterogeneousHint?: string | null;
  readonly readOnly: boolean;
  readonly confirmingAction: boolean;
  readonly busyDeleting: boolean;
  readonly busyConverting: boolean;
  readonly onRequestConfirm: () => void;
  readonly onCancelConfirm: () => void;
  readonly onConfirmAction: () => void;
  readonly onConvertToIncremental: () => void;
  readonly onClone: () => void;
  readonly onEdit: () => void;
}) {
  const origin = getRoleOriginKind(role);
  const isLegacyFullOverride =
    origin === "builtin-override" &&
    role.overrideMode !== "patch" &&
    role.extendsBuiltin !== true;
  const defaultsEntries = Object.entries(role.permissions.defaults ?? {}).filter(
    (entry): entry is [string, MetisPermissionEffect] => Boolean(entry[1]),
  );
  const rules = role.permissions.rules ?? [];
  const overlayEntries = Object.entries(role.promptOverlays ?? {});
  const del = role.delegation;
  const hasDelegation = Boolean(
    del && (del.allow.length > 0 || (del.maxDepth ?? 0) > 0 || (del.allowedSubagents?.length ?? 0) > 0 ||
      del.maxChildren !== undefined || del.interaction !== undefined),
  );

  const resolvedArchetype = resolveMetisRoleArchetype(role);
  const runtimeRows: ReadonlyArray<{ k: string; v: string; cls?: string }> = [
    { k: "角色原型", v: `${formatRoleArchetypeLabel(resolvedArchetype)} · ${formatRoleStageTag(resolvedArchetype)}` },
    { k: "沙箱", v: formatSandboxLabel(role.permissions.sandbox) },
    { k: "询问策略", v: formatOnAskLabel(role.permissions.onAsk) },
    { k: "引擎亲和性", v: role.runtime?.engineAffinity || "跟随默认", cls: role.runtime?.engineAffinity ? "mono" : "st-muted" },
    { k: "偏好模型", v: role.runtime?.preferredModel || "跟随会话", cls: role.runtime?.preferredModel ? "mono" : "st-muted" },
    { k: "推理力度", v: role.runtime?.effort || "跟随默认", cls: role.runtime?.effort ? "mono" : "st-muted" },
    { k: "排除引擎默认", v: role.runtime?.excludeEngineDefaults ? "是" : "否" },
  ];

  return (
    <div className="st-role-inspect" data-testid={`role-inspect-${role.id}`}>
      {heterogeneousHint && (
        <div
          className="st-hint-banner"
          role="note"
          data-testid="reviewer-heterogeneous-hint"
        >
          <span>{heterogeneousHint}</span>
        </div>
      )}
      <div className="st-role-block">
        <div className="st-role-subhead">运行边界</div>
        <div className="st-role-kv-grid">
          {runtimeRows.map((row) => (
            <div key={row.k} className="st-role-kv">
              <span className="st-role-kv-k">{row.k}</span>
              <span className={`st-role-kv-v ${row.cls ?? ""}`}>{row.v}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="st-role-block">
        <div className="st-role-subhead tnum">开放能力 ({role.capabilities.length})</div>
        {role.capabilities.length === 0 ? (
          <div className="st-muted">未开放任何能力</div>
        ) : (
          <div className="st-role-tag-wrap">
            {role.capabilities.map((capId) => (
              <span key={capId} className={`st-pill ${isBuiltinCapabilityId(capId) ? "" : "mono"}`} title={capId}>
                {formatCapabilityLabel(capId)}
              </span>
            ))}
          </div>
        )}
      </div>

      {defaultsEntries.length > 0 && (
        <div className="st-role-block">
          <div className="st-role-subhead tnum">默认权限 ({defaultsEntries.length})</div>
          <div className="st-role-tag-wrap">
            {defaultsEntries.map(([capId, eff]) => (
              <span key={capId} className={`st-pill ${effectPillModifier(eff)}`} title={`${capId}: ${eff}`}>
                <span>{formatCapabilityLabel(capId)}</span>
                <span>·</span>
                <span>{formatEffectLabel(eff)}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {hasDelegation && del && (
        <div className="st-role-block">
          <div className="st-role-subhead">子代理委派</div>
          <div className="st-role-kv-grid">
            <div className="st-role-kv">
              <span className="st-role-kv-k">允许目标</span>
              <span className="st-role-kv-v mono">{del.allow.length > 0 ? del.allow.join(", ") : "禁止委派"}</span>
            </div>
            <div className="st-role-kv">
              <span className="st-role-kv-k">最大深度</span>
              <span className="st-role-kv-v tnum">{del.maxDepth ?? 0}</span>
            </div>
            {del.allowedSubagents && del.allowedSubagents.length > 0 && (
              <div className="st-role-kv">
                <span className="st-role-kv-k">限定子代理</span>
                <span className="st-role-kv-v mono">{del.allowedSubagents.join(", ")}</span>
              </div>
            )}
            {del.maxChildren !== undefined && (
              <div className="st-role-kv">
                <span className="st-role-kv-k">最大子代理数</span>
                <span className="st-role-kv-v tnum">{del.maxChildren}</span>
              </div>
            )}
            {del.interaction && (
              <div className="st-role-kv">
                <span className="st-role-kv-k">交互模式</span>
                <span className="st-role-kv-v">{formatInteractionLabel(del.interaction)}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {rules.length > 0 && (
        <div className="st-role-block">
          <div className="st-role-subhead tnum">权限覆盖规则 ({rules.length})</div>
          <PermissionRuleSummaryList rules={rules} />
        </div>
      )}

      {overlayEntries.length > 0 && (
        <div className="st-role-block">
          <div className="st-role-subhead tnum">模型族提示词覆盖 ({overlayEntries.length})</div>
          <div className="st-list">
            {overlayEntries.map(([target, text]) => (
              <div key={target} className="st-row align-start">
                <code className="st-role-slug mono">{target}</code>
                <span className="st-row-desc st-role-overlay-preview">{text}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {role.dispatch && (
        <div className="st-role-block">
          <div className="st-role-subhead">委派发现与路由元信息</div>
          <div className="st-role-kv-grid">
            {role.dispatch.costTier && (
              <div className="st-role-kv">
                <span className="st-role-kv-k">成本档位</span>
                <span className="st-role-kv-v">{formatRoleCostTierLabel(role.dispatch.costTier)}</span>
              </div>
            )}
            <div className="st-role-kv">
              <span className="st-role-kv-k">允许被委派</span>
              <span className="st-role-kv-v">{role.dispatch.delegatable === false ? "否（仅主对话）" : "是"}</span>
            </div>
            {role.dispatch.recommendedSkills && role.dispatch.recommendedSkills.length > 0 && (
              <div className="st-role-kv">
                <span className="st-role-kv-k">推荐技能</span>
                <span className="st-role-kv-v mono">{role.dispatch.recommendedSkills.join(", ")}</span>
              </div>
            )}
            {role.dispatch.outputContract && (
              <div className="st-role-kv">
                <span className="st-role-kv-k">交付契约</span>
                <span className="st-role-kv-v">{role.dispatch.outputContract}</span>
              </div>
            )}
          </div>
          {role.dispatch.useWhen && role.dispatch.useWhen.length > 0 && (
            <div className="st-muted" style={{ marginTop: 4 }}>
              适用场景：{role.dispatch.useWhen.join("；")}
            </div>
          )}
          {role.dispatch.avoidWhen && role.dispatch.avoidWhen.length > 0 && (
            <div className="st-muted" style={{ marginTop: 2 }}>
              不适用：{role.dispatch.avoidWhen.join("；")}
            </div>
          )}
        </div>
      )}

      {role.promptAppend && (
        <div className="st-role-block">
          <div className="st-role-subhead">增量追加指令 (promptAppend)</div>
          <div className="st-role-prompt-box">
            <CodeSurface
              code={role.promptAppend}
              languageOrPath="markdown"
              showLineNumbers
              testId={`role-prompt-append-${role.id}`}
            />
          </div>
        </div>
      )}

      <RolePromptViewer roleId={role.id} prompt={role.prompt} />

      <div className="st-provider-actions">
        <div className="st-row-ctrl">
          {origin === "builtin" ? (
            <span className="st-muted">内置默认定义</span>
          ) : confirmingAction ? (
            <>
              <button type="button" className="st-ghost-btn" disabled={busyDeleting} onClick={onCancelConfirm}>取消</button>
              <button
                type="button"
                className="btn-danger st-btn-sm"
                disabled={busyDeleting}
                data-testid={origin === "builtin-override" ? "role-confirm-reset-btn" : `role-confirm-delete-${role.id}`}
                onClick={onConfirmAction}
              >
                {busyDeleting
                  ? origin === "builtin-override" ? "恢复中…" : "删除中…"
                  : origin === "builtin-override" ? "确认恢复默认" : "确认删除"}
              </button>
            </>
          ) : origin === "builtin-override" ? (
            <>
              <button
                type="button"
                className="st-ghost-btn danger"
                disabled={readOnly || busyConverting}
                data-testid="role-reset-builtin-btn"
                onClick={onRequestConfirm}
              >
                <RotateCcw size={12} />
                <span>恢复默认</span>
              </button>
              {isLegacyFullOverride && (
                <button
                  type="button"
                  className="st-ghost-btn"
                  disabled={readOnly || busyConverting}
                  data-testid="role-convert-patch-btn"
                  onClick={onConvertToIncremental}
                >
                  <span>{busyConverting ? "转换中…" : "转为增量覆写"}</span>
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className="st-ghost-btn danger"
              disabled={readOnly}
              data-testid={`role-delete-${role.id}`}
              onClick={onRequestConfirm}
            >
              <Trash2 size={12} />
              <span>删除角色</span>
            </button>
          )}
        </div>
        <div className="st-row-ctrl">
          <button
            type="button"
            className="st-ghost-btn"
            disabled={readOnly}
            data-testid={`role-clone-${role.id}`}
            onClick={onClone}
          >
            <Copy size={12} />
            <span>克隆副本</span>
          </button>
          <button
            type="button"
            className="btn-secondary st-btn-sm"
            disabled={readOnly}
            data-testid="role-edit-btn"
            onClick={onEdit}
          >
            <Pencil size={12} />
            <span>{origin === "builtin" ? "自定义覆盖" : "编辑"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function RoleFormBody({
  draft,
  isOverridingUnmodifiedBuiltin,
  roles,
  availableSkillNames,
  externalEngines,
  modelCatalog,
  saving,
  error,
  onChangeDraft,
  onCancel,
  onSave,
}: {
  readonly draft: RoleEditorDraft;
  readonly isOverridingUnmodifiedBuiltin: boolean;
  readonly roles: readonly MetisRoleSpec[];
  readonly availableSkillNames?: readonly string[];
  readonly externalEngines: readonly ExternalEngineInfo[];
  readonly modelCatalog: readonly ModelCatalogEntry[];
  readonly saving: boolean;
  readonly error: string | null;
  readonly onChangeDraft: (next: RoleEditorDraft) => void;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}) {
  const catalogGroups = useMemo(() => groupModelCatalogByProvider(modelCatalog), [modelCatalog]);
  const resolvedModelOptionValue = useMemo(
    () =>
      resolveRolePreferredModelOptionValue(
        draft.model,
        modelCatalog,
        draft.engine,
      ),
    [draft.engine, draft.model, modelCatalog],
  );
  const engineOptions = useMemo(() => buildEngineOptions(externalEngines, draft.engine), [externalEngines, draft.engine]);

  const [interactionCapsOpen, setInteractionCapsOpen] = useState(false);
  const [runtimeOpen, setRuntimeOpen] = useState(true);
  const [delegationOpen, setDelegationOpen] = useState(() =>
    Boolean(
      splitCommaList(draft.delegationAllow).length > 0 || draft.delegationMaxDepth > 0 ||
        draft.delegationMaxChildren.trim() !== "" || draft.delegationInteraction !== "" ||
        splitCommaList(draft.delegationAllowedSubagents).length > 0,
    ),
  );
  const [permsOpen, setPermsOpen] = useState(() => Boolean(Object.keys(draft.defaults).length > 0 || draft.rules.length > 0));
  const [dispatchOpen, setDispatchOpen] = useState(() =>
    Boolean(
      draft.dispatchCostTier ||
        draft.dispatchDelegatable === false ||
        draft.dispatchRecommendedSkills.trim() ||
        draft.dispatchUseWhen.trim() ||
        draft.dispatchAvoidWhen.trim() ||
        draft.dispatchOutputContract.trim(),
    ),
  );
  const [overlaysOpen, setOverlaysOpen] = useState(() => draft.promptOverlays.length > 0);
  const [customModelMode, setCustomModelMode] = useState(() =>
    Boolean(draft.model.trim() && resolvedModelOptionValue === null),
  );
  const selectedCatalogModel = useMemo(
    () =>
      customModelMode
        ? null
        : findCatalogModelForRoleDraft(draft.model, modelCatalog, draft.engine),
    [customModelMode, draft.engine, draft.model, modelCatalog],
  );
  const [newRuleKey, setNewRuleKey] = useState<string | null>(null);
  const isEditingBuiltin =
    draft.mode === "edit" &&
    Boolean(
      draft.preservedRole &&
        (draft.preservedRole.source === "builtin" ||
          draft.preservedRole.overridesBuiltin === true),
    );

  const toggleCap = (capId: MetisCapabilityId) => {
    const has = draft.capabilities.includes(capId);
    onChangeDraft({
      ...draft,
      capabilities: has ? draft.capabilities.filter((c) => c !== capId) : [...draft.capabilities, capId],
    });
  };

  const extraCaps = draft.capabilities.filter((c) => !isBuiltinCapabilityId(c));
  const activeInteractionCount = INTERACTION_WORK_CAPABILITIES.filter((c) => draft.capabilities.includes(c.id)).length;
  const modelSelectValue = customModelMode
    ? CUSTOM_MODEL_SENTINEL
    : draft.model && resolvedModelOptionValue !== null
      ? resolvedModelOptionValue
      : draft.model
        ? CUSTOM_MODEL_SENTINEL
        : "";
  const defaultCapIds = useMemo(
    () => [...new Set<string>([...draft.capabilities, ...Object.keys(draft.defaults)])],
    [draft.capabilities, draft.defaults],
  );

  const setCapabilityDefault = (capId: string, effectRaw: string) => {
    const next = { ...draft.defaults };
    if (!effectRaw) delete next[capId];
    else next[capId] = effectRaw as MetisPermissionEffect;
    onChangeDraft({ ...draft, defaults: next });
  };

  const addRoleRule = () => {
    const key = `rule-new-${Date.now()}-${draft.rules.length}`;
    setNewRuleKey(key);
    onChangeDraft({
      ...draft,
      rules: [
        ...draft.rules,
        { key, capability: "terminal.exec", effect: "ask_strict", matchField: "commands", patternText: "", reason: "" },
      ],
    });
  };

  return (
    <div className="st-role-form" data-testid="role-editor-form">
      {isEditingBuiltin && (
        <div className="st-hint-banner" role="status" data-testid="role-builtin-override-hint">
          <div className="st-section-head">
            <span>
              {draft.extendsBuiltin
                ? "增量覆写模式：仅保存变更字段与追加指令，内置主提示词将随 Metis 自动升级。"
                : isOverridingUnmodifiedBuiltin
                  ? "完整覆写模式：将冻结并替换该内置角色的完整定义；原始内置定义保留，可随时一键恢复默认。"
                  : "当前为完整覆写模式，内置提示词升级不会自动生效；可切换为增量覆写以恢复自动继承。"}
            </span>
            <button
              type="button"
              className="st-ghost-btn"
              data-testid="role-toggle-override-mode"
              onClick={() =>
                onChangeDraft({ ...draft, extendsBuiltin: !draft.extendsBuiltin })
              }
            >
              <span>{draft.extendsBuiltin ? "解锁完整提示词覆写" : "切换为增量覆写"}</span>
            </button>
          </div>
        </div>
      )}

      <div className="st-field-grid">
        {draft.mode === "create" && (
          <>
            <label className="st-field-label" htmlFor="role-id-input">角色 ID</label>
            <input
              id="role-id-input"
              type="text"
              className="st-input st-field-grow mono"
              value={draft.id}
              placeholder="小写 slug，例如 frontend-reviewer"
              onChange={(e) => onChangeDraft({ ...draft, id: e.target.value })}
            />
          </>
        )}
        <label className="st-field-label" htmlFor={`role-name-${draft.id}`}>名称</label>
        <input
          id={`role-name-${draft.id}`}
          type="text"
          className="st-input st-field-grow"
          value={draft.name}
          placeholder="例如：前端审阅专员"
          onChange={(e) => onChangeDraft({ ...draft, name: e.target.value })}
        />
        <label className="st-field-label" htmlFor={`role-desc-${draft.id}`}>说明</label>
        <input
          id={`role-desc-${draft.id}`}
          type="text"
          className="st-input st-field-grow"
          value={draft.description}
          placeholder="一句话说明职责与权限边界"
          onChange={(e) => onChangeDraft({ ...draft, description: e.target.value })}
        />
        <label className="st-field-label" htmlFor={`role-arch-${draft.id}`}>角色原型</label>
        <div className="st-role-archetype-row">
          <MetisSelect
            id={`role-arch-${draft.id}`}
            className="st-select st-field-grow"
            aria-label="角色原型"
            data-testid="role-archetype-select"
            size="sm"
            value={draft.dispatchArchetype}
            options={ROLE_ARCHETYPE_OPTIONS.map((opt) => ({
              value: opt.id as MetisRoleArchetype,
              label: opt.label,
            }))}
            onChange={(nextArch) =>
              onChangeDraft({ ...draft, dispatchArchetype: nextArch as MetisRoleArchetype })
            }
          />
          <span className="st-pill accent st-role-stage-badge" data-testid="role-archetype-stage-badge">
            {formatRoleStageTag(draft.dispatchArchetype)}
          </span>
        </div>
        <span className="st-field-label">沙箱</span>
        <div className="st-seg" role="group" aria-label="工作区沙箱">
          {SANDBOX_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={draft.sandbox === opt.id ? "active" : ""}
              onClick={() => onChangeDraft({ ...draft, sandbox: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <span className="st-field-label">询问策略</span>
        <div className="st-seg" role="group" aria-label="触发询问时策略">
          {ON_ASK_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={draft.onAsk === opt.id ? "active" : ""}
              onClick={() => onChangeDraft({ ...draft, onAsk: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="st-role-block">
        <div className="st-role-subhead tnum">开放能力 ({draft.capabilities.length})</div>
        <CapabilityChips items={CORE_CAPABILITIES} selected={draft.capabilities} extraIds={extraCaps} onToggle={toggleCap} />
        <button
          type="button"
          className="st-hidden-toggle"
          aria-expanded={interactionCapsOpen}
          onClick={() => setInteractionCapsOpen((v) => !v)}
        >
          {interactionCapsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span className="tnum">交互与任务能力 ({activeInteractionCount}/{INTERACTION_WORK_CAPABILITIES.length})</span>
        </button>
        {interactionCapsOpen && (
          <CapabilityChips items={INTERACTION_WORK_CAPABILITIES} selected={draft.capabilities} onToggle={toggleCap} />
        )}
      </div>

      {isEditingBuiltin && draft.extendsBuiltin ? (
        <div className="st-role-block">
          <label className="st-role-subhead" htmlFor={`role-prompt-append-${draft.id}`}>
            追加指令 (promptAppend · 增量覆写)
          </label>
          <textarea
            id={`role-prompt-append-${draft.id}`}
            className="st-textarea mono"
            rows={4}
            data-testid="role-prompt-append-input"
            value={draft.promptAppend}
            placeholder="留空则完全沿用内置提示词；填写后将自动追加到内置提示词末尾…"
            onChange={(e) => onChangeDraft({ ...draft, promptAppend: e.target.value })}
          />
          {draft.preservedRole?.prompt && (
            <RolePromptViewer roleId={`${draft.id}-base`} prompt={draft.preservedRole.prompt} />
          )}
        </div>
      ) : (
        <div className="st-role-block">
          <label className="st-role-subhead" htmlFor={`role-prompt-${draft.id}`}>系统提示词 (Markdown)</label>
          <textarea
            id={`role-prompt-${draft.id}`}
            className="st-textarea mono"
            rows={5}
            value={draft.prompt}
            placeholder="定义此角色的工作方式、边界约束与输出规范…"
            onChange={(e) => onChangeDraft({ ...draft, prompt: e.target.value })}
          />
        </div>
      )}

      <div className="st-role-disclosure">
        <button type="button" className="st-hidden-toggle" aria-expanded={runtimeOpen} onClick={() => setRuntimeOpen((v) => !v)}>
          {runtimeOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>引擎、模型与运行偏好</span>
        </button>
        {runtimeOpen && (
          <div className="st-field-grid">
            <label className="st-field-label" htmlFor={`role-eng-${draft.id}`}>引擎亲和性</label>
            <MetisSelect
              id={`role-eng-${draft.id}`}
              className="st-select st-field-grow"
              aria-label="引擎亲和性"
              size="sm"
              value={draft.engine}
              options={engineOptions.map((opt) => ({
                value: opt.id,
                label: opt.label,
              }))}
              onChange={(nextEngine) => {
                const nextModelEntry = customModelMode
                  ? null
                  : findCatalogModelForRoleDraft(draft.model, modelCatalog, nextEngine);
                const nextEffort = nextModelEntry
                  ? reconcileRoleDraftEffortForModel(draft.effort, nextModelEntry)
                  : draft.effort;
                onChangeDraft({ ...draft, engine: nextEngine, effort: nextEffort });
              }}
            />

            <label className="st-field-label" htmlFor={`role-mod-${draft.id}`}>偏好模型</label>
            <div className="st-field-stack">
              <MetisSelect
                id={`role-mod-${draft.id}`}
                className="st-select st-field-grow"
                aria-label="偏好模型"
                data-testid={`role-preferred-model-${draft.id}`}
                size="sm"
                searchable
                value={modelSelectValue}
                options={[
                  { value: "", label: "跟随会话模型" },
                  ...catalogGroups.flatMap<MetisSelectOption>((group) =>
                    group.models.map((m) => ({
                      value: formatRolePresetModelOptionValue(m, modelCatalog),
                      label: `${m.displayName} (${m.id})`,
                      group: group.providerName,
                      keywords: `${group.provider} ${group.providerName} ${m.id} ${m.displayName}`,
                    })),
                  ),
                  { value: CUSTOM_MODEL_SENTINEL, label: "自定义模型 ID…" },
                ]}
                onChange={(nextVal) => {
                  if (nextVal === CUSTOM_MODEL_SENTINEL) {
                    setCustomModelMode(true);
                  } else {
                    setCustomModelMode(false);
                    const nextModel = nextVal;
                    const nextEntry = findCatalogModelForRoleDraft(nextModel, modelCatalog);
                    const nextEngine =
                      nextEntry &&
                      draft.engine &&
                      !isEngineAffinityCompatibleWithProvider(draft.engine, nextEntry.provider)
                        ? ""
                        : draft.engine;
                    const nextEffort = nextModel
                      ? reconcileRoleDraftEffortForModel(draft.effort, nextEntry)
                      : draft.effort;
                    onChangeDraft({
                      ...draft,
                      engine: nextEngine,
                      model: nextModel,
                      effort: nextEffort,
                    });
                  }
                }}
              />
              {modelSelectValue === CUSTOM_MODEL_SENTINEL && (
                <input
                  type="text"
                  className="st-input st-field-grow mono"
                  aria-label="自定义偏好模型 ID"
                  value={draft.model}
                  placeholder="输入自定义模型 ID，例如 provider/model-id"
                  onChange={(e) => onChangeDraft({ ...draft, model: e.target.value })}
                />
              )}
            </div>

            <label className="st-field-label" htmlFor={`role-eff-${draft.id}`}>推理力度</label>
            {selectedCatalogModel ? (
              <div className="st-field-stack" data-testid="role-effort-dynamic">
                {selectedCatalogModel.reasoning.kind === "none" ? (
                  <div className="st-row-inline">
                    <span className="st-muted">当前模型不支持推理力度调节</span>
                    {draft.effort.trim() && (
                      <button
                        type="button"
                        className="st-btn st-btn-sm"
                        onClick={() => onChangeDraft({ ...draft, effort: "" })}
                      >
                        清除无效值「{draft.effort}」
                      </button>
                    )}
                  </div>
                ) : selectedCatalogModel.reasoning.kind === "toggle" ? (
                  <>
                    <div
                      id={`role-eff-${draft.id}`}
                      className="st-seg"
                      role="group"
                      aria-label="推理力度"
                    >
                      {[
                        { id: "", label: "跟随默认" },
                        {
                          id: "on",
                          label: `开启${selectedCatalogModel.reasoning.label ? ` (${selectedCatalogModel.reasoning.label})` : ""}`,
                        },
                        { id: "off", label: "关闭" },
                      ].map((opt) => {
                        const normalized = draft.effort.trim()
                          ? resolveRolePresetEffortForModel(draft.effort, selectedCatalogModel) ?? ""
                          : "";
                        const active = draft.effort.trim() === ""
                          ? opt.id === ""
                          : normalized === opt.id;
                        return (
                          <button
                            key={opt.id || "default"}
                            type="button"
                            className={active ? "active" : ""}
                            onClick={() => onChangeDraft({ ...draft, effort: opt.id })}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                    {draft.effort.trim() &&
                      resolveRolePresetEffortForModel(draft.effort, selectedCatalogModel) === undefined && (
                        <span className="st-field-warn">
                          已存值「{draft.effort}」不受此模型支持，请重选或选择「跟随默认」
                        </span>
                      )}
                  </>
                ) : (
                  <>
                    {selectedCatalogModel.reasoning.levels.length <= 5 ? (
                      <div
                        id={`role-eff-${draft.id}`}
                        className="st-seg"
                        role="group"
                        aria-label="推理力度"
                      >
                        <button
                          type="button"
                          className={draft.effort.trim() === "" ? "active" : ""}
                          onClick={() => onChangeDraft({ ...draft, effort: "" })}
                        >
                          跟随默认
                        </button>
                        {selectedCatalogModel.reasoning.levels.map((lvl) => {
                          const matched =
                            draft.effort.trim().toLowerCase() === lvl.id.toLowerCase();
                          return (
                            <button
                              key={lvl.id}
                              type="button"
                              className={matched ? "active" : ""}
                              title={lvl.fullLabel ?? lvl.id}
                              onClick={() => onChangeDraft({ ...draft, effort: lvl.id })}
                            >
                              {lvl.label}
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <MetisSelect
                        id={`role-eff-${draft.id}`}
                        className="st-select st-field-grow"
                        aria-label="推理力度"
                        size="sm"
                        value={
                          resolveRolePresetEffortForModel(draft.effort, selectedCatalogModel) ?? ""
                        }
                        options={[
                          { value: "", label: "跟随默认" },
                          ...selectedCatalogModel.reasoning.levels.map((lvl) => ({
                            value: lvl.id,
                            label:
                              lvl.fullLabel && lvl.fullLabel !== lvl.label
                                ? `${lvl.label} (${lvl.fullLabel})`
                                : lvl.label,
                          })),
                        ]}
                        onChange={(nextEffort) => onChangeDraft({ ...draft, effort: nextEffort })}
                      />
                    )}
                    {draft.effort.trim() &&
                      resolveRolePresetEffortForModel(draft.effort, selectedCatalogModel) === undefined && (
                        <div className="st-row-inline">
                          <span className="st-field-warn">
                            已存值「{draft.effort}」不被 {selectedCatalogModel.displayName} 支持
                          </span>
                          <button
                            type="button"
                            className="st-btn st-btn-sm"
                            onClick={() => onChangeDraft({ ...draft, effort: "" })}
                          >
                            重置为默认
                          </button>
                        </div>
                      )}
                  </>
                )}
              </div>
            ) : (
              <input
                id={`role-eff-${draft.id}`}
                type="text"
                className="st-input st-field-grow mono"
                value={draft.effort}
                placeholder="留空跟随目标模型默认（选取目录模型后可按能力点选）"
                onChange={(e) => onChangeDraft({ ...draft, effort: e.target.value })}
              />
            )}

            <span className="st-field-label">默认组件</span>
            <div>
              <button
                type="button"
                aria-pressed={draft.excludeEngineDefaults}
                className={`st-model-chip ${draft.excludeEngineDefaults ? "active" : ""}`}
                onClick={() => onChangeDraft({ ...draft, excludeEngineDefaults: !draft.excludeEngineDefaults })}
              >
                {draft.excludeEngineDefaults && <Check size={11} />}
                <span>排除引擎默认组件</span>
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="st-role-disclosure">
        <button type="button" className="st-hidden-toggle" aria-expanded={delegationOpen} onClick={() => setDelegationOpen((v) => !v)}>
          {delegationOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>子代理委派</span>
        </button>
        {delegationOpen && (
          <div className="st-field-grid">
            <span className="st-field-label">允许委派</span>
            <RoleSlugChipPicker
              roles={roles}
              valueText={draft.delegationAllow}
              allowWildcard
              inputLabel="添加自定义委派目标角色 ID"
              placeholder="添加自定义角色 ID（回车添加）"
              onChange={(v) => onChangeDraft({ ...draft, delegationAllow: v })}
            />

            <span className="st-field-label">深度与上限</span>
            <div className="st-inline-form">
              <label className="st-muted" htmlFor={`role-depth-${draft.id}`}>最大深度</label>
              <input
                id={`role-depth-${draft.id}`}
                type="number"
                className="st-input st-input-num tnum"
                min={0}
                max={8}
                value={draft.delegationMaxDepth}
                onChange={(e) => onChangeDraft({ ...draft, delegationMaxDepth: Number(e.target.value) || 0 })}
              />
              <label className="st-muted" htmlFor={`role-child-${draft.id}`}>最大子代理数</label>
              <input
                id={`role-child-${draft.id}`}
                type="number"
                className="st-input st-input-num tnum"
                min={0}
                max={64}
                placeholder="不限"
                value={draft.delegationMaxChildren}
                onChange={(e) => onChangeDraft({ ...draft, delegationMaxChildren: e.target.value })}
              />
            </div>

            <span className="st-field-label">交互模式</span>
            <div className="st-seg" role="group" aria-label="子代理交互模式">
              {INTERACTION_OPTIONS.map((opt) => (
                <button
                  key={opt.id || "default"}
                  type="button"
                  className={draft.delegationInteraction === opt.id ? "active" : ""}
                  onClick={() => onChangeDraft({ ...draft, delegationInteraction: opt.id as MetisDelegationInteraction | "" })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="st-role-disclosure">
        <button type="button" className="st-hidden-toggle" aria-expanded={dispatchOpen} onClick={() => setDispatchOpen((v) => !v)}>
          {dispatchOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>委派发现与路由元信息 (dispatch)</span>
        </button>
        {dispatchOpen && (
          <div className="st-field-grid">
            <label className="st-field-label" htmlFor={`role-cost-${draft.id}`}>成本档位</label>
            <MetisSelect
              id={`role-cost-${draft.id}`}
              className="st-select st-field-grow"
              aria-label="成本档位"
              size="sm"
              value={draft.dispatchCostTier}
              options={ROLE_COST_TIER_OPTIONS.map((opt) => ({
                value: opt.id as MetisRoleCostTier | "",
                label: opt.label,
              }))}
              onChange={(nextCost) =>
                onChangeDraft({ ...draft, dispatchCostTier: nextCost })
              }
            />

            <label className="st-field-label" htmlFor={`role-skills-${draft.id}`}>推荐技能</label>
            <div className="st-field-stack">
              <input
                id={`role-skills-${draft.id}`}
                type="text"
                className="st-input st-field-grow mono"
                value={draft.dispatchRecommendedSkills}
                placeholder="逗号分隔，例如 ui-design, review"
                onChange={(e) =>
                  onChangeDraft({ ...draft, dispatchRecommendedSkills: e.target.value })
                }
              />
              {availableSkillNames && availableSkillNames.length > 0 && (
                <div className="st-role-skill-chips" data-testid={`role-skill-suggestions-${draft.id}`}>
                  {availableSkillNames.map((skillName) => {
                    const selectedList = splitCommaList(draft.dispatchRecommendedSkills);
                    const active = selectedList.includes(skillName);
                    return (
                      <button
                        key={skillName}
                        type="button"
                        aria-pressed={active}
                        className={`st-model-chip ${active ? "active" : ""}`}
                        onClick={() => {
                          const next = active
                            ? selectedList.filter((s) => s !== skillName)
                            : [...selectedList, skillName];
                          onChangeDraft({
                            ...draft,
                            dispatchRecommendedSkills: next.join(", "),
                          });
                        }}
                      >
                        {active && <Check size={11} />}
                        <span>{skillName}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <span className="st-field-label">允许被委派</span>
            <div>
              <button
                type="button"
                aria-pressed={draft.dispatchDelegatable}
                className={`st-model-chip ${draft.dispatchDelegatable ? "active" : ""}`}
                onClick={() =>
                  onChangeDraft({ ...draft, dispatchDelegatable: !draft.dispatchDelegatable })
                }
              >
                {draft.dispatchDelegatable && <Check size={11} />}
                <span>{draft.dispatchDelegatable ? "可被上游角色作为子代理委派" : "仅作为主对话角色（禁止被委派）"}</span>
              </button>
            </div>

            <label className="st-field-label" htmlFor={`role-usewhen-${draft.id}`}>适用场景</label>
            <textarea
              id={`role-usewhen-${draft.id}`}
              className="st-textarea"
              rows={2}
              value={draft.dispatchUseWhen}
              placeholder="每行一条：说明何时应该委派此角色…"
              onChange={(e) => onChangeDraft({ ...draft, dispatchUseWhen: e.target.value })}
            />

            <label className="st-field-label" htmlFor={`role-avoidwhen-${draft.id}`}>不适用场景</label>
            <textarea
              id={`role-avoidwhen-${draft.id}`}
              className="st-textarea"
              rows={2}
              value={draft.dispatchAvoidWhen}
              placeholder="每行一条：说明何时不应委派此角色…"
              onChange={(e) => onChangeDraft({ ...draft, dispatchAvoidWhen: e.target.value })}
            />

            <label className="st-field-label" htmlFor={`role-contract-${draft.id}`}>交付契约</label>
            <input
              id={`role-contract-${draft.id}`}
              type="text"
              className="st-input st-field-grow"
              value={draft.dispatchOutputContract}
              placeholder="例如：带 file:line 引用的结构化调研报告"
              onChange={(e) => onChangeDraft({ ...draft, dispatchOutputContract: e.target.value })}
            />
          </div>
        )}
      </div>

      <div className="st-role-disclosure">
        <button type="button" className="st-hidden-toggle" aria-expanded={permsOpen} onClick={() => setPermsOpen((v) => !v)}>
          {permsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span className="tnum">能力默认权限与覆盖规则（{Object.keys(draft.defaults).length} 默认 · {draft.rules.length} 规则）</span>
        </button>
        {permsOpen && (
          <div className="st-field-stack">
            {defaultCapIds.length > 0 && (
              <div className="st-role-block">
                <div className="st-role-subhead">能力默认权限 (permissions.defaults)</div>
                <div className="st-defaults-grid">
                  {defaultCapIds.map((capId) => (
                    <div key={capId} className="st-default-row">
                      <span className="st-default-label" title={capId}>{formatCapabilityLabel(capId)}</span>
                      <MetisSelect
                        className="st-select st-default-select"
                        aria-label={`${formatCapabilityLabel(capId)} 默认权限`}
                        size="xs"
                        minMenuWidth={128}
                        value={draft.defaults[capId] ?? ""}
                        options={[
                          { value: "", label: "继承默认" },
                          ...EFFECT_OPTIONS.map((eff) => ({
                            value: eff.id,
                            label: eff.label,
                          })),
                        ]}
                        onChange={(nextVal) => setCapabilityDefault(capId, nextVal)}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="st-role-block">
              <div className="st-section-head">
                <span className="st-role-subhead">权限覆盖规则 ({draft.rules.length})</span>
                <button type="button" className="st-ghost-btn" onClick={addRoleRule}>
                  <Plus size={12} />
                  <span>添加规则</span>
                </button>
              </div>
              <PermissionRuleList
                rows={draft.rules}
                emptyText="暂无自定义覆盖规则，将遵循角色沙箱与全局基线。"
                autoExpandKey={newRuleKey}
                ariaPrefix="角色规则"
                onUpdate={(key, patch) =>
                  onChangeDraft({
                    ...draft,
                    rules: draft.rules.map((r) => (r.key === key ? applyRuleRowPatch(r, patch) : r)),
                  })
                }
                onRemove={(key) => onChangeDraft({ ...draft, rules: draft.rules.filter((r) => r.key !== key) })}
              />
            </div>
          </div>
        )}
      </div>

      <div className="st-role-disclosure">
        <button type="button" className="st-hidden-toggle" aria-expanded={overlaysOpen} onClick={() => setOverlaysOpen((v) => !v)}>
          {overlaysOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span className="tnum">模型族提示词覆盖 ({draft.promptOverlays.length})</span>
        </button>
        {overlaysOpen && (
          <div className="st-field-stack">
            <div className="st-section-head">
              <span className="st-muted">按模型族或引擎追加针对性提示词（如 claude / gpt / gemini）。</span>
              <button
                type="button"
                className="st-ghost-btn"
                onClick={() =>
                  onChangeDraft({
                    ...draft,
                    promptOverlays: [
                      ...draft.promptOverlays,
                      { key: `overlay-new-${Date.now()}-${draft.promptOverlays.length}`, target: "", prompt: "" },
                    ],
                  })
                }
              >
                <Plus size={12} />
                <span>添加覆盖</span>
              </button>
            </div>
            {draft.promptOverlays.length === 0 ? (
              <div className="st-muted">暂无模型族提示词覆盖。</div>
            ) : (
              <div className="st-list">
                {draft.promptOverlays.map((ov) => (
                  <div key={ov.key} className="st-role-overlay-edit">
                    <div className="st-inline-form">
                      <input
                        type="text"
                        className="st-input st-input-grow mono"
                        aria-label="模型族或引擎标识"
                        value={ov.target}
                        placeholder="例如：claude / gpt / gemini"
                        onChange={(e) =>
                          onChangeDraft({
                            ...draft,
                            promptOverlays: draft.promptOverlays.map((r) =>
                              r.key === ov.key ? { ...r, target: e.target.value } : r,
                            ),
                          })
                        }
                      />
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        aria-label="移除模型族覆盖"
                        onClick={() =>
                          onChangeDraft({
                            ...draft,
                            promptOverlays: draft.promptOverlays.filter((r) => r.key !== ov.key),
                          })
                        }
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                    <textarea
                      className="st-textarea mono"
                      rows={2}
                      aria-label="附加提示词内容"
                      value={ov.prompt}
                      placeholder="附加给该模型族的提示词…"
                      onChange={(e) =>
                        onChangeDraft({
                          ...draft,
                          promptOverlays: draft.promptOverlays.map((r) =>
                            r.key === ov.key ? { ...r, prompt: e.target.value } : r,
                          ),
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="st-action-bar">
        <div>{error && <span className="st-error" role="alert">{error}</span>}</div>
        <div className="st-row-ctrl">
          <button type="button" className="btn-secondary st-btn-sm" disabled={saving} onClick={onCancel}>取消</button>
          <button
            type="button"
            className="btn-primary st-btn-sm"
            disabled={saving}
            data-testid="role-editor-save"
            onClick={onSave}
          >
            {saving ? "保存中…" : isOverridingUnmodifiedBuiltin ? "保存覆盖" : "保存角色"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function SettingsRolesTab({
  snapshot,
  nodeId,
  onChangeNodeId,
  initialExpandedRoleId,
  initialEditingRoleId,
}: SettingsRolesTabProps) {
  const { bridge } = useMetisBridge();
  const host = snapshot.hosts.find((h) => h.id === nodeId);
  const hostOffline = Boolean(host && host.status !== "online");
  const roles = useMemo(() => snapshot.rolesByNode?.[nodeId] ?? [], [snapshot.rolesByNode, nodeId]);
  const baseline = snapshot.permissionsBaselineByNode?.[nodeId];
  const externalEngines = useMemo(() => snapshot.externalEnginesByNode?.[nodeId] ?? [], [snapshot.externalEnginesByNode, nodeId]);
  const modelCatalog = useMemo(() => snapshot.modelCatalogByNode[nodeId] ?? [], [snapshot.modelCatalogByNode, nodeId]);

  const [loading, setLoading] = useState(false);
  const [supported, setSupported] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expandedRoleId, setExpandedRoleId] = useState<string | null>(
    () => initialExpandedRoleId ?? initialEditingRoleId ?? null,
  );
  const [editingDraft, setEditingDraft] = useState<RoleEditorDraft | null>(() => {
    if (!initialEditingRoleId) return null;
    const target = roles.find((r) => r.id === initialEditingRoleId);
    return target ? roleToDraft(target, "edit") : null;
  });
  const [createDraft, setCreateDraft] = useState<RoleEditorDraft | null>(null);
  const [createSourceName, setCreateSourceName] = useState<string | null>(null);
  const [createDraftNonce, setCreateDraftNonce] = useState(0);
  const [formError, setFormError] = useState<string | null>(null);
  const [savingRole, setSavingRole] = useState(false);
  const [savedRoleMessage, setSavedRoleMessage] = useState<string | null>(null);
  const [confirmActionRoleId, setConfirmActionRoleId] = useState<string | null>(null);
  const [deletingRoleId, setDeletingRoleId] = useState<string | null>(null);
  const [convertingRoleId, setConvertingRoleId] = useState<string | null>(null);
  const [availableSkillNames, setAvailableSkillNames] = useState<readonly string[]>([]);

  const mapBaseline = (b?: MetisGlobalPermissionBaseline) =>
    b ? b.rules.map((rule, idx) => ruleToEditableRow(rule, idx, { lockProtectedConfigRedline: true })) : [];
  const [baselineDirty, setBaselineDirty] = useState(false);
  const [baselineRows, setBaselineRows] = useState<EditableRuleRow[]>(() => mapBaseline(baseline));
  const [newBaselineRuleKey, setNewBaselineRuleKey] = useState<string | null>(null);
  const [savingBaseline, setSavingBaseline] = useState(false);
  const [baselineSaved, setBaselineSaved] = useState(false);
  const [baselineError, setBaselineError] = useState<string | null>(null);

  const roleTimerRef = useRef<number | null>(null);
  const baseTimerRef = useRef<number | null>(null);
  const prevNodeIdRef = useRef<string>(nodeId);
  const clearRoleTimer = () => { if (roleTimerRef.current !== null) { window.clearTimeout(roleTimerRef.current); roleTimerRef.current = null; } };
  const clearBaseTimer = () => { if (baseTimerRef.current !== null) { window.clearTimeout(baseTimerRef.current); baseTimerRef.current = null; } };

  useEffect(() => () => { clearRoleTimer(); clearBaseTimer(); }, []);

  useEffect(() => {
    if (prevNodeIdRef.current !== nodeId) {
      prevNodeIdRef.current = nodeId;
      clearRoleTimer();
      clearBaseTimer();
      setExpandedRoleId(null);
      setEditingDraft(null);
      setCreateDraft(null);
      setCreateSourceName(null);
      setFormError(null);
      setConfirmActionRoleId(null);
      setSavedRoleMessage(null);
      setBaselineDirty(false);
      setBaselineError(null);
      setBaselineSaved(false);
    }
    if (hostOffline) { setLoading(false); setLoadError(null); return; }
    let alive = true;
    setLoading(true);
    setLoadError(null);
    const activeWsCwd =
      (snapshot.activeWorkspace?.hostId === nodeId
        ? snapshot.activeWorkspace.cwd
        : undefined) ??
      snapshot.sessions.find((s) => s.id === snapshot.activeSessionId && s.hostId === nodeId)?.cwd ??
      host?.workspaceEntries?.[0]?.cwd ??
      host?.projects?.[0];
    void Promise.all([
      bridge.listRoles?.(nodeId),
      bridge.getPermissionsBaseline?.(nodeId),
      bridge.listSkills?.(nodeId, { cwd: activeWsCwd }),
    ])
      .then(([rolesRes, baseRes, skillsRes]) => {
        if (!alive) return;
        setSupported(!(rolesRes?.supported === false || baseRes?.supported === false));
        if (rolesRes && !rolesRes.ok) setLoadError(rolesRes.error ?? "加载角色列表失败");
        else if (baseRes && !baseRes.ok) setLoadError(baseRes.error ?? "加载全局权限基线失败");
        if (skillsRes?.ok && Array.isArray(skillsRes.skills)) {
          setAvailableSkillNames(skillsRes.skills.filter((s) => s.enabled).map((s) => s.name));
        } else {
          setAvailableSkillNames([]);
        }
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [bridge, nodeId, hostOffline, host, snapshot.activeSessionId, snapshot.activeWorkspace, snapshot.sessions]);

  useEffect(() => {
    if (!baselineDirty) setBaselineRows(mapBaseline(baseline));
  }, [baseline, baselineDirty]);

  const readOnly = hostOffline || !supported;

  const flashRoleMessage = (msg: string) => {
    clearRoleTimer();
    setSavedRoleMessage(msg);
    roleTimerRef.current = window.setTimeout(() => { roleTimerRef.current = null; setSavedRoleMessage(null); }, 2200);
  };

  const handleSaveRoleDraft = async (rawDraft: RoleEditorDraft, isCreate: boolean) => {
    if (savingRole || !bridge.saveRole) return;
    const id = rawDraft.id.trim().toLowerCase();
    const name = rawDraft.name.trim();
    if (!ROLE_ID_RE.test(id)) {
      setFormError("角色 ID 需为小写字母或数字开头，仅允许小写字母、数字、- 与 _（最长 48 位）");
      return;
    }
    if (!name) { setFormError("请填写角色名称"); return; }
    if (!rawDraft.description.trim()) { setFormError("请填写角色说明"); return; }
    if (rawDraft.capabilities.length === 0) { setFormError("请至少勾选 1 项开放能力"); return; }

    const canonicalModel = canonicalizeRolePreferredModelForCatalog(
      rawDraft.model,
      modelCatalog,
      rawDraft.engine.trim() || undefined,
    );
    const draft =
      canonicalModel === rawDraft.model ? rawDraft : { ...rawDraft, model: canonicalModel };

    setSavingRole(true);
    setFormError(null);
    try {
      const res = await bridge.saveRole(nodeId, { spec: draftToRoleSpec(draft) });
      if (!res.ok) { setFormError(res.error ?? "保存角色失败"); return; }
      if (isCreate) {
        setCreateDraft(null);
        setCreateSourceName(null);
        setExpandedRoleId(id);
      } else {
        setEditingDraft(null);
      }
      flashRoleMessage(`已保存角色「${name}」`);
    } finally {
      setSavingRole(false);
    }
  };

  const handleConvertToIncremental = async (role: MetisRoleSpec) => {
    if (!bridge.saveRole || convertingRoleId) return;
    setConvertingRoleId(role.id);
    setLoadError(null);
    try {
      const res = await bridge.saveRole(nodeId, {
        spec: {
          ...role,
          extendsBuiltin: true,
          overrideMode: "patch",
        },
      });
      if (!res.ok) {
        setLoadError(res.error ?? "转为增量覆写失败");
        return;
      }
      flashRoleMessage(`已将「${role.name}」转为增量覆写`);
    } finally {
      setConvertingRoleId(null);
    }
  };

  const handleDeleteOrResetRole = async (role: MetisRoleSpec) => {
    if (!bridge.deleteRole || deletingRoleId) return;
    const isOverride = getRoleOriginKind(role) === "builtin-override";
    setDeletingRoleId(role.id);
    setLoadError(null);
    try {
      const res = await bridge.deleteRole(nodeId, role.id);
      if (!res.ok) { setLoadError(res.error ?? (isOverride ? "恢复默认失败" : "删除角色失败")); return; }
      setConfirmActionRoleId(null);
      if (editingDraft?.id === role.id) setEditingDraft(null);
      if (!isOverride && expandedRoleId === role.id) setExpandedRoleId(null);
      flashRoleMessage(isOverride ? `已恢复「${role.name}」为内置默认` : `已删除角色「${role.name}」`);
    } finally {
      setDeletingRoleId(null);
    }
  };

  const addBaselineRule = () => {
    clearBaseTimer();
    const key = `base-new-${Date.now()}-${baselineRows.length}`;
    setNewBaselineRuleKey(key);
    setBaselineDirty(true);
    setBaselineSaved(false);
    setBaselineRows((prev) => [
      ...prev,
      { key, capability: "terminal.exec", effect: "ask_strict", matchField: "commands", patternText: "", reason: "" },
    ]);
  };

  const updateBaselineRule = (key: string, patch: Partial<EditableRuleRow>) => {
    const isEssential = isEssentialConfigRedlineRow(baselineRows, key);
    if (
      isEssential &&
      ((patch.effect !== undefined && patch.effect !== "ask_strict" && patch.effect !== "deny") ||
        patch.capability !== undefined || patch.matchField !== undefined || patch.patternText !== undefined)
    ) {
      return;
    }
    clearBaseTimer();
    setBaselineDirty(true);
    setBaselineSaved(false);
    setBaselineRows((prev) =>
      prev.map((r) => (r.key !== key ? r : isEssential ? { ...r, ...patch } : applyRuleRowPatch(r, patch))),
    );
  };

  const removeBaselineRule = (key: string) => {
    if (isEssentialConfigRedlineRow(baselineRows, key)) return;
    clearBaseTimer();
    setBaselineDirty(true);
    setBaselineSaved(false);
    setBaselineRows((prev) => prev.filter((r) => r.key !== key));
  };

  const handleSaveBaseline = async () => {
    if (!bridge.savePermissionsBaseline || savingBaseline) return;
    clearBaseTimer();
    setSavingBaseline(true);
    setBaselineError(null);
    setBaselineSaved(false);
    try {
      const nextBaseline: MetisGlobalPermissionBaseline = { schemaVersion: 1, rules: baselineRows.map(editableRowToRule) };
      const res = await bridge.savePermissionsBaseline(nodeId, nextBaseline);
      if (!res.ok) { setBaselineError(res.error ?? "保存全局权限基线失败"); return; }
      setBaselineDirty(false);
      setBaselineSaved(true);
      baseTimerRef.current = window.setTimeout(() => { baseTimerRef.current = null; setBaselineSaved(false); }, 2000);
    } finally {
      setSavingBaseline(false);
    }
  };

  return (
    <>
      <div className="st-hint-banner" data-testid="settings-roles-tab">
        按角色管理智能体的能力边界、沙箱等级与四态权限规则；全局权限基线对本节点所有会话强制生效，拒绝与严格确认红线不可被单次会话绕过。
      </div>

      {snapshot.hosts.length > 1 && (
        <section className="st-section">
          <div className="st-row st-row-top">
            <span className="st-row-label">目标节点</span>
            <MetisSelect
              className="st-select"
              aria-label="目标节点"
              size="sm"
              value={nodeId}
              options={snapshot.hosts.map((h) => ({
                value: h.id,
                label: `${h.name} (${formatHostStatusShort(h.status)})`,
              }))}
              onChange={(nextNodeId) => onChangeNodeId(nextNodeId)}
            />
          </div>
        </section>
      )}

      {hostOffline && (
        <div className="st-hint-banner" role="status">
          当前节点处于离线状态，恢复连接后可编辑角色与全局权限基线。
        </div>
      )}
      {!hostOffline && !supported && (
        <div className="st-hint-banner" role="status">
          当前远端节点版本过旧，暂不支持角色与全局权限基线配置。
        </div>
      )}
      {loadError && <div className="st-error" role="alert">{loadError}</div>}

      <section className="st-section" data-testid="settings-roles-section">
        <div className="st-section-head">
          <span className="st-section-title tnum">角色配置 ({roles.length})</span>
          <div className="st-row-ctrl">
            {savedRoleMessage && (
              <span className="st-saved-badge" role="status">
                <Check size={12} />
                <span>{savedRoleMessage}</span>
              </span>
            )}
            <button
              type="button"
              className="btn-primary st-btn-sm"
              disabled={readOnly}
              data-testid="roles-new-btn"
              onClick={() => {
                setFormError(null);
                setEditingDraft(null);
                setConfirmActionRoleId(null);
                if (createDraft && !createSourceName) setCreateDraft(null);
                else {
                  setCreateSourceName(null);
                  setCreateDraftNonce((n) => n + 1);
                  setCreateDraft(createEmptyRoleDraft());
                }
              }}
            >
              <Plus size={12} />
              <span>新建角色</span>
            </button>
          </div>
        </div>

        {createDraft && (
          <div className="st-custom-card" data-testid="role-create-card">
            <div className="st-section-head">
              <span className="st-row-label">
                {createSourceName ? `克隆角色 · 基于 ${createSourceName}` : "新建自定义角色"}
              </span>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label="关闭新建角色表单"
                onClick={() => { setCreateDraft(null); setCreateSourceName(null); setFormError(null); }}
              >
                <X size={13} />
              </button>
            </div>
            {!createSourceName && (
              <div className="st-role-template-bar" data-testid="role-template-bar">
                <span className="st-role-template-label">从专员模板创建</span>
                <div className="st-role-template-chips">
                  {ROLE_SPECIALIST_TEMPLATES.map((tpl) => {
                    const active = createDraft.id === tpl.id && createDraft.name === tpl.name;
                    return (
                      <button
                        key={tpl.templateId}
                        type="button"
                        className={`st-model-chip ${active ? "active" : ""}`}
                        data-testid={`role-template-chip-${tpl.templateId}`}
                        onClick={() => {
                          setFormError(null);
                          setCreateDraftNonce((n) => n + 1);
                          setCreateDraft(createRoleDraftFromTemplate(tpl));
                        }}
                      >
                        <span>{tpl.chipLabel}</span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className={`st-model-chip ${createDraft.id === "" && createDraft.name === "" ? "active" : ""}`}
                    data-testid="role-template-chip-blank"
                    onClick={() => {
                      setFormError(null);
                      setCreateDraftNonce((n) => n + 1);
                      setCreateDraft(createEmptyRoleDraft());
                    }}
                  >
                    <span>空白自定义</span>
                  </button>
                </div>
              </div>
            )}
            <RoleFormBody
              key={`create:${nodeId}:${createDraftNonce}`}
              draft={createDraft}
              isOverridingUnmodifiedBuiltin={false}
              roles={roles}
              availableSkillNames={availableSkillNames}
              externalEngines={externalEngines}
              modelCatalog={modelCatalog}
              saving={savingRole}
              error={formError}
              onChangeDraft={setCreateDraft}
              onCancel={() => { setCreateDraft(null); setCreateSourceName(null); setFormError(null); }}
              onSave={() => void handleSaveRoleDraft(createDraft, true)}
            />
          </div>
        )}

        {loading && roles.length === 0 ? (
          <div className="st-muted">正在读取节点角色列表…</div>
        ) : roles.length === 0 ? (
          <div className="st-muted">当前节点暂无可用角色配置。</div>
        ) : (
          <div className="st-provider-list">
            {roles.map((role) => {
              const expanded = expandedRoleId === role.id;
              const origin = getRoleOriginKind(role);
              const isEditingThis = expanded && editingDraft !== null && editingDraft.id === role.id;
              return (
                <div
                  key={role.id}
                  className={`st-provider-card ${expanded ? "expanded" : ""}`}
                  data-testid={`settings-role-card-${role.id}`}
                >
                  <button
                    type="button"
                    className="st-provider-head st-role-head"
                    aria-expanded={expanded}
                    data-testid={`settings-role-row-${role.id}`}
                    onClick={() => {
                      setConfirmActionRoleId(null);
                      setFormError(null);
                      setExpandedRoleId(expanded ? null : role.id);
                      setEditingDraft(null);
                    }}
                  >
                    <span className="st-role-head-top">
                      <span className="st-role-head-main">
                        {expanded ? <ChevronDown size={13} className="st-role-chevron" /> : <ChevronRight size={13} className="st-role-chevron" />}
                        <span className="st-row-label">{role.name}</span>
                        <code className="st-role-slug mono">{role.id}</code>
                        {role.isDefault && (
                          <span className="st-pill accent" data-testid={`role-default-badge-${role.id}`}>
                            默认
                          </span>
                        )}
                        <span
                          className={`st-pill ${origin === "builtin-override" ? (role.overrideMode === "patch" || role.extendsBuiltin ? "accent" : "ask") : ""}`}
                          data-testid={`role-origin-${role.id}`}
                        >
                          {formatRoleOverrideModeLabel(role)}
                        </span>
                      </span>
                      <span className="st-row-ctrl">
                        <span className="st-pill" data-testid={`role-stage-pill-${role.id}`}>
                          {formatRoleStageTag(resolveMetisRoleArchetype(role))}
                        </span>
                        <span className={`st-pill ${sandboxPillModifier(role.permissions.sandbox)}`}>
                          {formatSandboxLabel(role.permissions.sandbox)}
                        </span>
                        <span className="st-muted tnum">{formatRoleCountSummary(role)}</span>
                      </span>
                    </span>
                    {role.description && <span className="st-role-head-desc">{role.description}</span>}
                  </button>

                  {expanded && (
                    <div className="st-provider-body">
                      {isEditingThis && editingDraft ? (
                        <RoleFormBody
                          key={`edit:${nodeId}:${role.id}`}
                          draft={editingDraft}
                          isOverridingUnmodifiedBuiltin={origin === "builtin"}
                          roles={roles}
                          availableSkillNames={availableSkillNames}
                          externalEngines={externalEngines}
                          modelCatalog={modelCatalog}
                          saving={savingRole}
                          error={formError}
                          onChangeDraft={setEditingDraft}
                          onCancel={() => { setEditingDraft(null); setFormError(null); }}
                          onSave={() => void handleSaveRoleDraft(editingDraft, false)}
                        />
                      ) : (
                        <RoleInspectBody
                          role={role}
                          heterogeneousHint={
                            resolveMetisRoleArchetype(role) === "reviewer"
                              ? checkHeterogeneousReviewerHint(roles)?.message ?? null
                              : null
                          }
                          readOnly={readOnly}
                          confirmingAction={confirmActionRoleId === role.id}
                          busyDeleting={deletingRoleId === role.id}
                          busyConverting={convertingRoleId === role.id}
                          onRequestConfirm={() => setConfirmActionRoleId(role.id)}
                          onCancelConfirm={() => setConfirmActionRoleId(null)}
                          onConfirmAction={() => void handleDeleteOrResetRole(role)}
                          onConvertToIncremental={() => void handleConvertToIncremental(role)}
                          onClone={() => {
                            setFormError(null);
                            setEditingDraft(null);
                            setConfirmActionRoleId(null);
                            setCreateSourceName(role.name);
                            setCreateDraftNonce((n) => n + 1);
                            setCreateDraft(roleToDraft(role, "create"));
                          }}
                          onEdit={() => {
                            setFormError(null);
                            setCreateDraft(null);
                            setCreateSourceName(null);
                            setConfirmActionRoleId(null);
                            setEditingDraft(roleToDraft(role, "edit"));
                          }}
                        />
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="st-section" data-testid="settings-baseline-section">
        <div className="st-section-head">
          <span className="st-section-title tnum">全局权限基线 ({baselineRows.length})</span>
          <button type="button" className="st-ghost-btn" disabled={readOnly} data-testid="baseline-add-rule-btn" onClick={addBaselineRule}>
            <Plus size={12} />
            <span>添加红线规则</span>
          </button>
        </div>

        {baselineError && <div className="st-error" role="alert">{baselineError}</div>}

        <PermissionRuleList
          rows={baselineRows}
          readOnly={readOnly}
          showProtectedLock
          emptyText="暂无全局基线规则。"
          autoExpandKey={newBaselineRuleKey}
          ariaPrefix="基线规则"
          onUpdate={updateBaselineRule}
          onRemove={removeBaselineRule}
        />

        <div className="st-action-bar">
          <div>
            {readOnly ? <span className="st-muted">只读</span>
              : baselineSaved ? <span className="st-saved-badge" role="status"><Check size={12} /><span>已保存</span></span>
              : baselineDirty ? <span className="st-muted">未保存</span>
              : <span className="st-muted">已同步</span>}
          </div>
          <div className="st-row-ctrl">
            <button
              type="button"
              className="btn-secondary st-btn-sm"
              disabled={readOnly || !baselineDirty || savingBaseline}
              onClick={() => {
                clearBaseTimer();
                setBaselineRows(mapBaseline(baseline));
                setBaselineDirty(false);
                setBaselineError(null);
                setBaselineSaved(false);
              }}
            >
              <RotateCcw size={12} />
              <span>重置</span>
            </button>
            <button
              type="button"
              className="btn-primary st-btn-sm"
              disabled={readOnly || !baselineDirty || savingBaseline}
              data-testid="baseline-save-btn"
              onClick={() => void handleSaveBaseline()}
            >
              {savingBaseline ? "保存中…" : "保存基线"}
            </button>
          </div>
        </div>
      </section>
    </>
  );
}
