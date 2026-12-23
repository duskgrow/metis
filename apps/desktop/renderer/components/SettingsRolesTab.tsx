import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Lock,
  Pencil,
  Plus,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  DesktopSnapshot,
  MetisCapabilityId,
  MetisGlobalPermissionBaseline,
  MetisOnAskPolicy,
  MetisPermissionEffect,
  MetisPermissionRule,
  MetisPermissionRuleMatch,
  MetisRoleDelegation,
  MetisRoleSpec,
  MetisSandboxLevel,
} from "../bridge/types";
import { formatHostStatusShort } from "./host-status-utils";

export interface SettingsRolesTabProps {
  snapshot: DesktopSnapshot;
  nodeId: string;
  onChangeNodeId: (nodeId: string) => void;
  onSubModalOpenChange?: (open: boolean) => void;
}

const ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const EDITABLE_CAPABILITIES: ReadonlyArray<{
  readonly id: MetisCapabilityId;
  readonly label: string;
}> = [
  { id: "fs.read", label: "读取文件" },
  { id: "fs.write", label: "写入文件" },
  { id: "terminal.exec", label: "执行命令" },
  { id: "search.code", label: "代码检索" },
  { id: "web.search", label: "联网搜索" },
  { id: "media.generate_image", label: "图像生成" },
  { id: "agents.delegate", label: "委派子代理" },
  { id: "agents.message", label: "代理通信" },
  { id: "metis.config", label: "修改配置" },
];

export const ALL_RULE_CAPABILITIES: ReadonlyArray<{
  readonly id: MetisCapabilityId;
  readonly label: string;
}> = [
  ...EDITABLE_CAPABILITIES,
  { id: "ui.ask_user", label: "向用户提问" },
  { id: "ui.steps", label: "展示进度步骤" },
  { id: "work.read", label: "读取任务" },
  { id: "work.signal", label: "任务状态信号" },
  { id: "work.mutate", label: "变更任务" },
];

export function getCapabilityOptionsForRule(
  capability: MetisCapabilityId,
): ReadonlyArray<{ readonly id: MetisCapabilityId; readonly label: string }> {
  if (ALL_RULE_CAPABILITIES.some((c) => c.id === capability)) {
    return ALL_RULE_CAPABILITIES;
  }
  return [...ALL_RULE_CAPABILITIES, { id: capability, label: capability }];
}

const SANDBOX_OPTIONS: ReadonlyArray<{
  readonly id: MetisSandboxLevel;
  readonly label: string;
}> = [
  { id: "read-only", label: "只读" },
  { id: "workspace-write", label: "读写工作区" },
  { id: "unrestricted", label: "无限制" },
];

const ON_ASK_OPTIONS: ReadonlyArray<{
  readonly id: MetisOnAskPolicy;
  readonly label: string;
}> = [
  { id: "prompt", label: "询问用户" },
  { id: "deny", label: "自动拒绝" },
];

const EFFECT_OPTIONS: ReadonlyArray<{
  readonly id: MetisPermissionEffect;
  readonly label: string;
}> = [
  { id: "allow", label: "允许" },
  { id: "ask", label: "询问" },
  { id: "ask_strict", label: "严格确认" },
  { id: "deny", label: "拒绝" },
];

export type RuleMatchField =
  | "commands"
  | "paths"
  | "targetRoles"
  | "configOps"
  | "workOps";

type EditableMatchKey =
  | "commands"
  | "paths"
  | "roles"
  | "configOps"
  | "workOps";

const MATCH_FIELD_TO_KEY: Record<RuleMatchField, EditableMatchKey> = {
  commands: "commands",
  paths: "paths",
  targetRoles: "roles",
  configOps: "configOps",
  workOps: "workOps",
};

type MutablePermissionRuleMatch = {
  -readonly [K in keyof MetisPermissionRuleMatch]: MetisPermissionRuleMatch[K];
};

const PROTECTED_CONFIG_WRITE_OPS = [
  "write_role",
  "write_permissions",
  "write_env",
] as const;

function configOpPatternMatches(pattern: string, op: string): boolean {
  const normalizedPattern = pattern.trim().toLowerCase();
  if (!normalizedPattern) return false;
  if (normalizedPattern === "*") return true;
  const escaped = normalizedPattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(op.toLowerCase());
}

/**
 * Defense-in-depth UI check matching server `metis.config` write redline guard:
 * any Global Baseline `metis.config` rule with effect `ask_strict` or `deny`
 * whose `configOps` matches write operations (or all ops when `configOps` is omitted/empty).
 */
export function isProtectedConfigRedlineRule(
  rule: Pick<MetisPermissionRule, "capability" | "effect" | "match">,
): boolean {
  if (rule.capability !== "metis.config") return false;
  if (rule.effect !== "ask_strict" && rule.effect !== "deny") return false;
  const configOps = rule.match?.configOps;
  if (!configOps || configOps.length === 0) return true;
  return configOps.some((pat) =>
    PROTECTED_CONFIG_WRITE_OPS.some((op) => configOpPatternMatches(pat, op)),
  );
}

function clonePermissionMatch(
  match: MetisPermissionRuleMatch | undefined,
): MutablePermissionRuleMatch | undefined {
  if (!match) return undefined;
  return {
    ...(match.scope !== undefined ? { scope: match.scope } : {}),
    ...(match.paths !== undefined ? { paths: [...match.paths] } : {}),
    ...(match.excludePaths !== undefined
      ? { excludePaths: [...match.excludePaths] }
      : {}),
    ...(match.commands !== undefined ? { commands: [...match.commands] } : {}),
    ...(match.network !== undefined ? { network: match.network } : {}),
    ...(match.background !== undefined ? { background: match.background } : {}),
    ...(match.maxTimeoutMs !== undefined
      ? { maxTimeoutMs: match.maxTimeoutMs }
      : {}),
    ...(match.domains !== undefined ? { domains: [...match.domains] } : {}),
    ...(match.mcpServers !== undefined
      ? { mcpServers: [...match.mcpServers] }
      : {}),
    ...(match.mcpTools !== undefined ? { mcpTools: [...match.mcpTools] } : {}),
    ...(match.readOnlyHint !== undefined
      ? { readOnlyHint: match.readOnlyHint }
      : {}),
    ...(match.destructiveHint !== undefined
      ? { destructiveHint: match.destructiveHint }
      : {}),
    ...(match.roles !== undefined ? { roles: [...match.roles] } : {}),
    ...(match.workOps !== undefined ? { workOps: [...match.workOps] } : {}),
    ...(match.configOps !== undefined
      ? { configOps: [...match.configOps] }
      : {}),
  };
}

export interface EditableRuleRow {
  readonly key: string;
  readonly capability: MetisCapabilityId;
  readonly effect: MetisPermissionEffect;
  readonly matchField: RuleMatchField;
  readonly patternText: string;
  readonly reason: string;
  readonly preservedMatch?: MetisPermissionRuleMatch;
  readonly lockedConfigRedline?: boolean;
}

export interface RoleEditorDraft {
  readonly mode: "create" | "edit";
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly engine: string;
  readonly model: string;
  readonly capabilities: readonly MetisCapabilityId[];
  readonly sandbox: MetisSandboxLevel;
  readonly onAsk: MetisOnAskPolicy;
  readonly delegationAllow: string;
  readonly delegationMaxDepth: number;
  readonly rules: readonly EditableRuleRow[];
  readonly prompt: string;
  readonly preservedRole?: MetisRoleSpec;
}

function formatSandboxLabel(sandbox: MetisSandboxLevel): string {
  if (sandbox === "read-only") return "只读";
  if (sandbox === "unrestricted") return "无限制";
  return "读写工作区";
}

function formatEffectLabel(effect: MetisPermissionEffect): string {
  return EFFECT_OPTIONS.find((e) => e.id === effect)?.label ?? effect;
}

function formatCapabilityLabel(cap: string): string {
  return ALL_RULE_CAPABILITIES.find((c) => c.id === cap)?.label ?? cap;
}

function defaultMatchFieldForCapability(cap: MetisCapabilityId): RuleMatchField {
  if (cap === "terminal.exec") return "commands";
  if (cap === "agents.delegate" || cap === "agents.message") {
    return "targetRoles";
  }
  if (cap === "metis.config") return "configOps";
  if (cap === "work.read" || cap === "work.mutate" || cap === "work.signal") {
    return "workOps";
  }
  return "paths";
}

export function ruleToEditableRow(
  rule: MetisPermissionRule,
  idx: number,
  opts?: { readonly lockProtectedConfigRedline?: boolean },
): EditableRuleRow {
  const m = clonePermissionMatch(rule.match);
  const lockedConfigRedline =
    opts?.lockProtectedConfigRedline && isProtectedConfigRedlineRule(rule)
      ? true
      : undefined;
  if (m?.commands && m.commands.length > 0) {
    return {
      key: `rule-${idx}-${rule.capability}`,
      capability: rule.capability,
      effect: rule.effect,
      matchField: "commands",
      patternText: m.commands.join(", "),
      reason: rule.reason ?? "",
      preservedMatch: m,
      ...(lockedConfigRedline ? { lockedConfigRedline } : {}),
    };
  }
  if (m?.paths && m.paths.length > 0) {
    return {
      key: `rule-${idx}-${rule.capability}`,
      capability: rule.capability,
      effect: rule.effect,
      matchField: "paths",
      patternText: m.paths.join(", "),
      reason: rule.reason ?? "",
      preservedMatch: m,
      ...(lockedConfigRedline ? { lockedConfigRedline } : {}),
    };
  }
  if (m?.roles && m.roles.length > 0) {
    return {
      key: `rule-${idx}-${rule.capability}`,
      capability: rule.capability,
      effect: rule.effect,
      matchField: "targetRoles",
      patternText: m.roles.join(", "),
      reason: rule.reason ?? "",
      preservedMatch: m,
      ...(lockedConfigRedline ? { lockedConfigRedline } : {}),
    };
  }
  if (m?.configOps && m.configOps.length > 0) {
    return {
      key: `rule-${idx}-${rule.capability}`,
      capability: rule.capability,
      effect: rule.effect,
      matchField: "configOps",
      patternText: m.configOps.join(", "),
      reason: rule.reason ?? "",
      preservedMatch: m,
      ...(lockedConfigRedline ? { lockedConfigRedline } : {}),
    };
  }
  if (m?.workOps && m.workOps.length > 0) {
    return {
      key: `rule-${idx}-${rule.capability}`,
      capability: rule.capability,
      effect: rule.effect,
      matchField: "workOps",
      patternText: m.workOps.join(", "),
      reason: rule.reason ?? "",
      preservedMatch: m,
      ...(lockedConfigRedline ? { lockedConfigRedline } : {}),
    };
  }
  return {
    key: `rule-${idx}-${rule.capability}`,
    capability: rule.capability,
    effect: rule.effect,
    matchField: defaultMatchFieldForCapability(rule.capability),
    patternText: "",
    reason: rule.reason ?? "",
    ...(m ? { preservedMatch: m } : {}),
    ...(lockedConfigRedline ? { lockedConfigRedline } : {}),
  };
}

function transitionRuleMatchField(
  row: EditableRuleRow,
  nextMatchField: RuleMatchField,
): EditableRuleRow {
  if (nextMatchField === row.matchField) return row;
  const nextPreserved = clonePermissionMatch(row.preservedMatch);
  let nextPatternText = row.patternText;
  if (nextPreserved) {
    delete nextPreserved[MATCH_FIELD_TO_KEY[row.matchField]];
    const existingForNext = nextPreserved[MATCH_FIELD_TO_KEY[nextMatchField]];
    if (existingForNext && existingForNext.length > 0) {
      nextPatternText = existingForNext.join(", ");
    }
  }
  const hasPreserved =
    nextPreserved !== undefined && Object.keys(nextPreserved).length > 0;
  return {
    ...row,
    matchField: nextMatchField,
    patternText: nextPatternText,
    ...(hasPreserved
      ? { preservedMatch: nextPreserved }
      : { preservedMatch: undefined }),
  };
}

function splitCommaList(value: string): string[] {
  return value
    .split(/[,，\n]/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function editableRowToRule(row: EditableRuleRow): MetisPermissionRule {
  const nextMatch: MutablePermissionRuleMatch =
    clonePermissionMatch(row.preservedMatch) ?? {};
  const items = splitCommaList(row.patternText);
  const activeKey = MATCH_FIELD_TO_KEY[row.matchField];
  if (items.length > 0) {
    nextMatch[activeKey] = items;
  } else {
    delete nextMatch[activeKey];
  }
  const hasMatch = Object.keys(nextMatch).length > 0;
  const reason = row.reason.trim();
  return {
    capability: row.capability,
    effect: row.effect,
    ...(hasMatch ? { match: nextMatch } : {}),
    ...(reason ? { reason } : {}),
  };
}

function formatRuleMatchSummary(rule: MetisPermissionRule): string {
  const m = rule.match;
  if (!m) return "全部目标";
  const parts: string[] = [];
  if (m.commands?.length) parts.push(`命令: ${m.commands.join(", ")}`);
  if (m.paths?.length) parts.push(`路径: ${m.paths.join(", ")}`);
  if (m.excludePaths?.length) parts.push(`排除: ${m.excludePaths.join(", ")}`);
  if (m.roles?.length) parts.push(`目标角色: ${m.roles.join(", ")}`);
  if (m.configOps?.length) parts.push(`配置项: ${m.configOps.join(", ")}`);
  if (m.workOps?.length) parts.push(`任务操作: ${m.workOps.join(", ")}`);
  if (m.domains?.length) parts.push(`域名: ${m.domains.join(", ")}`);
  if (m.mcpServers?.length) parts.push(`MCP: ${m.mcpServers.join(", ")}`);
  if (m.mcpTools?.length) parts.push(`MCP 工具: ${m.mcpTools.join(", ")}`);
  if (m.scope) {
    parts.push(m.scope === "workspace" ? "工作区内" : "工作区外");
  }
  return parts.length > 0 ? parts.join(" · ") : "全部目标";
}

function stringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function createEmptyDraft(): RoleEditorDraft {
  return {
    mode: "create",
    id: "",
    name: "",
    description: "",
    engine: "",
    model: "",
    capabilities: ["fs.read", "fs.write", "terminal.exec", "search.code"],
    sandbox: "workspace-write",
    onAsk: "prompt",
    delegationAllow: "",
    delegationMaxDepth: 1,
    rules: [],
    prompt: "",
  };
}

export function roleToDraft(
  role: MetisRoleSpec,
  mode: "create" | "edit",
): RoleEditorDraft {
  const suggestedId =
    mode === "create"
      ? `${role.id.replace(/[^a-z0-9_-]/g, "")}-custom`.slice(0, 48)
      : role.id;
  return {
    mode,
    id: suggestedId,
    name: mode === "create" ? `${role.name}（副本）` : role.name,
    description: role.description,
    engine: role.runtime?.engineAffinity ?? "",
    model: role.runtime?.preferredModel ?? "",
    capabilities: [...role.capabilities],
    sandbox: role.permissions.sandbox,
    onAsk: role.permissions.onAsk ?? "prompt",
    delegationAllow: (role.delegation?.allow ?? []).join(", "),
    delegationMaxDepth: role.delegation?.maxDepth ?? 0,
    rules: (role.permissions.rules ?? []).map((r, idx) =>
      ruleToEditableRow(r, idx),
    ),
    prompt: role.prompt,
    preservedRole: structuredClone(role),
  };
}

export function draftToRoleSpec(draft: RoleEditorDraft): MetisRoleSpec {
  const id = draft.id.trim().toLowerCase();
  const name = draft.name.trim();
  const description = draft.description.trim();
  const preserved = draft.preservedRole;

  const maxDepth = Number.isFinite(draft.delegationMaxDepth)
    ? Math.max(0, Math.min(8, Math.trunc(draft.delegationMaxDepth)))
    : 0;
  const allowList = splitCommaList(draft.delegationAllow);
  const rules = draft.rules.map(editableRowToRule);

  const preservedDefaults = preserved?.permissions.defaults
    ? { ...preserved.permissions.defaults }
    : undefined;

  const preservedDelegation = preserved?.delegation;
  let delegation: MetisRoleDelegation | undefined;
  if (
    allowList.length > 0 ||
    maxDepth > 0 ||
    preservedDelegation !== undefined
  ) {
    let allowedSubagents: readonly string[] | undefined;
    if (preservedDelegation?.allowedSubagents !== undefined) {
      const allowChanged = !stringArraysEqual(
        allowList,
        preservedDelegation.allow,
      );
      if (!allowChanged || allowList.includes("*")) {
        allowedSubagents = [...preservedDelegation.allowedSubagents];
      } else if (allowList.length > 0) {
        allowedSubagents = [...allowList];
      }
    }
    delegation = {
      allow: allowList,
      maxDepth,
      ...(allowedSubagents !== undefined ? { allowedSubagents } : {}),
      ...(preservedDelegation?.maxChildren !== undefined
        ? { maxChildren: preservedDelegation.maxChildren }
        : {}),
      ...(preservedDelegation?.interaction !== undefined
        ? { interaction: preservedDelegation.interaction }
        : {}),
    };
  }

  const preservedRuntime = preserved?.runtime;
  const engineTrimmed = draft.engine.trim();
  const modelTrimmed = draft.model.trim();
  const runtimeObj: {
    engineAffinity?: string | null;
    preferredModel?: string | null;
    effort?: string | null;
    excludeEngineDefaults?: boolean;
    workRole?: string | null;
  } = {
    ...(engineTrimmed ? { engineAffinity: engineTrimmed } : {}),
    ...(modelTrimmed ? { preferredModel: modelTrimmed } : {}),
    ...(preservedRuntime?.effort !== undefined
      ? { effort: preservedRuntime.effort }
      : {}),
    ...(preservedRuntime?.excludeEngineDefaults !== undefined
      ? { excludeEngineDefaults: preservedRuntime.excludeEngineDefaults }
      : {}),
    ...(preservedRuntime?.workRole !== undefined
      ? { workRole: preservedRuntime.workRole }
      : {}),
  };
  const hasRuntime = Object.keys(runtimeObj).length > 0;

  const promptOverlays = preserved?.promptOverlays
    ? { ...preserved.promptOverlays }
    : undefined;

  return {
    schemaVersion: 1,
    id,
    name,
    description,
    source: "user",
    capabilities: [...draft.capabilities],
    permissions: {
      sandbox: draft.sandbox,
      onAsk: draft.onAsk,
      ...(preservedDefaults !== undefined
        ? { defaults: preservedDefaults }
        : {}),
      ...(rules.length > 0 ? { rules } : {}),
    },
    ...(delegation !== undefined ? { delegation } : {}),
    ...(hasRuntime ? { runtime: runtimeObj } : {}),
    ...(promptOverlays !== undefined ? { promptOverlays } : {}),
    prompt: draft.prompt,
  };
}

export function SettingsRolesTab({
  snapshot,
  nodeId,
  onChangeNodeId,
  onSubModalOpenChange,
}: SettingsRolesTabProps) {
  const { bridge } = useMetisBridge();
  const host = snapshot.hosts.find((h) => h.id === nodeId);
  const hostOffline = Boolean(host && host.status !== "online");

  const [loading, setLoading] = useState(false);
  const [supported, setSupported] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [editor, setEditor] = useState<RoleEditorDraft | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [savingRole, setSavingRole] = useState(false);
  const [savedRoleMessage, setSavedRoleMessage] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const roles = snapshot.rolesByNode?.[nodeId] ?? [];
  const baseline = snapshot.permissionsBaselineByNode?.[nodeId];

  const [baselineDirty, setBaselineDirty] = useState(false);
  const [baselineRows, setBaselineRows] = useState<EditableRuleRow[]>(() =>
    baseline
      ? baseline.rules.map((rule, idx) =>
          ruleToEditableRow(rule, idx, { lockProtectedConfigRedline: true }),
        )
      : [],
  );
  const [savingBaseline, setSavingBaseline] = useState(false);
  const [baselineSaved, setBaselineSaved] = useState(false);
  const [baselineError, setBaselineError] = useState<string | null>(null);

  const roleSavedTimerRef = useRef<number | null>(null);
  const baselineSavedTimerRef = useRef<number | null>(null);

  const clearRoleSavedTimer = () => {
    if (roleSavedTimerRef.current !== null) {
      window.clearTimeout(roleSavedTimerRef.current);
      roleSavedTimerRef.current = null;
    }
  };

  const clearBaselineSavedTimer = () => {
    if (baselineSavedTimerRef.current !== null) {
      window.clearTimeout(baselineSavedTimerRef.current);
      baselineSavedTimerRef.current = null;
    }
  };

  useEffect(() => {
    onSubModalOpenChange?.(editor !== null);
  }, [editor, onSubModalOpenChange]);

  useEffect(() => {
    return () => {
      onSubModalOpenChange?.(false);
      clearRoleSavedTimer();
      clearBaselineSavedTimer();
    };
  }, [onSubModalOpenChange]);

  useEffect(() => {
    if (!editor) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setEditor(null);
      setEditorError(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [editor]);

  useEffect(() => {
    clearRoleSavedTimer();
    clearBaselineSavedTimer();
    setEditor(null);
    setEditorError(null);
    setConfirmDeleteId(null);
    setSavedRoleMessage(null);
    setBaselineDirty(false);
    setBaselineError(null);
    setBaselineSaved(false);
    if (hostOffline) {
      setLoading(false);
      setLoadError(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setLoadError(null);
    void Promise.all([
      bridge.listRoles?.(nodeId),
      bridge.getPermissionsBaseline?.(nodeId),
    ])
      .then(([rolesRes, baseRes]) => {
        if (!alive) return;
        const unsupported =
          rolesRes?.supported === false || baseRes?.supported === false;
        setSupported(!unsupported);
        if (rolesRes && !rolesRes.ok) {
          setLoadError(rolesRes.error ?? "加载角色列表失败");
        } else if (baseRes && !baseRes.ok) {
          setLoadError(baseRes.error ?? "加载全局权限基线失败");
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [bridge, nodeId, hostOffline]);

  useEffect(() => {
    if (!baselineDirty) {
      setBaselineRows(
        baseline
          ? baseline.rules.map((rule, idx) =>
              ruleToEditableRow(rule, idx, { lockProtectedConfigRedline: true }),
            )
          : [],
      );
    }
  }, [baseline, baselineDirty]);

  const engineOptions = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [
      { id: "", label: "跟随默认引擎" },
      { id: "dsh", label: "DSH 原生引擎" },
    ];
    const seen = new Set(["", "dsh"]);
    for (const eng of snapshot.externalEnginesByNode?.[nodeId] ?? []) {
      const key = eng.id.startsWith("acp:") ? eng.id : `acp:${eng.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: key, label: `${eng.displayName || eng.id} (${key})` });
    }
    if (!seen.has("acp:agy")) {
      out.push({ id: "acp:agy", label: "Agy (acp:agy)" });
    }
    if (editor?.engine && !seen.has(editor.engine)) {
      out.push({ id: editor.engine, label: editor.engine });
    }
    return out;
  }, [snapshot.externalEnginesByNode, nodeId, editor?.engine]);

  const modelSuggestions = useMemo(
    () => (snapshot.modelCatalogByNode[nodeId] ?? []).map((m) => m.id),
    [snapshot.modelCatalogByNode, nodeId],
  );

  const toggleCapability = (cap: MetisCapabilityId) => {
    setEditor((prev) => {
      if (!prev) return prev;
      const has = prev.capabilities.includes(cap);
      return {
        ...prev,
        capabilities: has
          ? prev.capabilities.filter((c) => c !== cap)
          : [...prev.capabilities, cap],
      };
    });
  };

  const addRoleRule = () => {
    setEditor((prev) => {
      if (!prev) return prev;
      const next: EditableRuleRow = {
        key: `rule-new-${Date.now()}-${prev.rules.length}`,
        capability: "terminal.exec",
        effect: "ask_strict",
        matchField: "commands",
        patternText: "",
        reason: "",
      };
      return { ...prev, rules: [...prev.rules, next] };
    });
  };

  const updateRoleRule = (
    key: string,
    patch: Partial<EditableRuleRow>,
  ) => {
    setEditor((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        rules: prev.rules.map((r) => {
          if (r.key !== key) return r;
          const base =
            patch.matchField !== undefined && patch.matchField !== r.matchField
              ? transitionRuleMatchField(r, patch.matchField)
              : r;
          return {
            ...base,
            ...patch,
            ...(patch.matchField !== undefined &&
            patch.matchField !== r.matchField &&
            patch.patternText === undefined
              ? { patternText: base.patternText }
              : {}),
            ...(patch.matchField !== undefined &&
            patch.matchField !== r.matchField &&
            patch.preservedMatch === undefined
              ? { preservedMatch: base.preservedMatch }
              : {}),
          };
        }),
      };
    });
  };

  const removeRoleRule = (key: string) => {
    setEditor((prev) => {
      if (!prev) return prev;
      return { ...prev, rules: prev.rules.filter((r) => r.key !== key) };
    });
  };

  const handleSaveRole = async () => {
    if (!editor || savingRole || !bridge.saveRole) return;
    const id = editor.id.trim().toLowerCase();
    const name = editor.name.trim();
    const description = editor.description.trim();
    if (!ROLE_ID_RE.test(id)) {
      setEditorError(
        "角色 ID 需为小写字母或数字开头，仅允许小写字母、数字、- 与 _（最长 48 位）",
      );
      return;
    }
    if (!name) {
      setEditorError("请填写角色名称");
      return;
    }
    if (!description) {
      setEditorError("请填写角色简短说明");
      return;
    }
    if (editor.capabilities.length === 0) {
      setEditorError("请至少勾选 1 项允许的能力");
      return;
    }
    const spec = draftToRoleSpec(editor);

    clearRoleSavedTimer();
    setSavingRole(true);
    setEditorError(null);
    try {
      const res = await bridge.saveRole(nodeId, { spec });
      if (!res.ok) {
        setEditorError(res.error ?? "保存角色失败");
        return;
      }
      setEditor(null);
      setSavedRoleMessage(`已保存角色「${name}」`);
      clearRoleSavedTimer();
      roleSavedTimerRef.current = window.setTimeout(() => {
        roleSavedTimerRef.current = null;
        setSavedRoleMessage(null);
      }, 2200);
    } finally {
      setSavingRole(false);
    }
  };

  const handleDeleteRole = async (roleId: string) => {
    if (!bridge.deleteRole || deletingId) return;
    setDeletingId(roleId);
    setEditorError(null);
    try {
      const res = await bridge.deleteRole(nodeId, roleId);
      if (!res.ok) {
        setLoadError(res.error ?? "删除角色失败");
      } else {
        setConfirmDeleteId(null);
        if (editor?.id === roleId) setEditor(null);
      }
    } finally {
      setDeletingId(null);
    }
  };

  const addBaselineRule = () => {
    clearBaselineSavedTimer();
    setBaselineDirty(true);
    setBaselineSaved(false);
    setBaselineRows((prev) => [
      ...prev,
      {
        key: `base-new-${Date.now()}-${prev.length}`,
        capability: "terminal.exec",
        effect: "ask_strict",
        matchField: "commands",
        patternText: "",
        reason: "",
      },
    ]);
  };

  const updateBaselineRule = (
    key: string,
    patch: Partial<EditableRuleRow>,
  ) => {
    const target = baselineRows.find((r) => r.key === key);
    if (target?.lockedConfigRedline) {
      if (
        (patch.effect !== undefined &&
          patch.effect !== "ask_strict" &&
          patch.effect !== "deny") ||
        patch.capability !== undefined ||
        patch.matchField !== undefined ||
        patch.patternText !== undefined
      ) {
        return;
      }
    }
    clearBaselineSavedTimer();
    setBaselineDirty(true);
    setBaselineSaved(false);
    setBaselineRows((prev) =>
      prev.map((r) => {
        if (r.key !== key) return r;
        if (r.lockedConfigRedline) {
          return { ...r, ...patch };
        }
        const base =
          patch.matchField !== undefined && patch.matchField !== r.matchField
            ? transitionRuleMatchField(r, patch.matchField)
            : r;
        return {
          ...base,
          ...patch,
          ...(patch.matchField !== undefined &&
          patch.matchField !== r.matchField &&
          patch.patternText === undefined
            ? { patternText: base.patternText }
            : {}),
          ...(patch.matchField !== undefined &&
          patch.matchField !== r.matchField &&
          patch.preservedMatch === undefined
            ? { preservedMatch: base.preservedMatch }
            : {}),
        };
      }),
    );
  };

  const removeBaselineRule = (key: string) => {
    const target = baselineRows.find((r) => r.key === key);
    if (target?.lockedConfigRedline) return;
    clearBaselineSavedTimer();
    setBaselineDirty(true);
    setBaselineSaved(false);
    setBaselineRows((prev) => prev.filter((r) => r.key !== key));
  };

  const handleSaveBaseline = async () => {
    if (!bridge.savePermissionsBaseline || savingBaseline) return;
    clearBaselineSavedTimer();
    setSavingBaseline(true);
    setBaselineError(null);
    setBaselineSaved(false);
    try {
      const nextBaseline: MetisGlobalPermissionBaseline = {
        schemaVersion: 1,
        rules: baselineRows.map(editableRowToRule),
      };
      const res = await bridge.savePermissionsBaseline(nodeId, nextBaseline);
      if (!res.ok) {
        setBaselineError(res.error ?? "保存全局权限基线失败");
        return;
      }
      setBaselineDirty(false);
      setBaselineSaved(true);
      clearBaselineSavedTimer();
      baselineSavedTimerRef.current = window.setTimeout(() => {
        baselineSavedTimerRef.current = null;
        setBaselineSaved(false);
      }, 2000);
    } finally {
      setSavingBaseline(false);
    }
  };

  return (
    <div className="st-roles-root" data-testid="settings-roles-tab">
      <div className="st-hint-banner">
        按角色管理智能体的能力边界、沙箱等级与四态权限规则；全局权限基线对本节点所有会话强制生效，拒绝与严格确认红线不可被单次会话绕过。
      </div>

      {snapshot.hosts.length > 1 && (
        <section className="st-section">
          <div className="st-row st-row-top">
            <span className="st-row-label">目标节点</span>
            <select
              className="st-select"
              aria-label="目标节点"
              value={nodeId}
              onChange={(e) => onChangeNodeId(e.target.value)}
            >
              {snapshot.hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name} ({formatHostStatusShort(h.status)})
                </option>
              ))}
            </select>
          </div>
        </section>
      )}

      {hostOffline && (
        <div className="st-error" role="status">
          当前节点处于离线状态，恢复连接后可编辑角色与全局权限基线。
        </div>
      )}

      {!hostOffline && !supported && (
        <div className="st-hint-banner" role="status">
          当前远端节点版本过旧，暂不支持角色与全局权限基线配置。
        </div>
      )}

      {loadError && (
        <div className="st-error" role="alert">
          {loadError}
        </div>
      )}

      {/* Section 1: Roles */}
      <section className="st-section" data-testid="settings-roles-section">
        <div className="st-section-head">
          <span className="st-section-title">角色配置 ({roles.length})</span>
          <div className="st-row-ctrl">
            {savedRoleMessage && (
              <span className="st-saved-badge" role="status">
                <Check size={12} />
                <span>{savedRoleMessage}</span>
              </span>
            )}
            <button
              type="button"
              className="btn-secondary st-btn-sm"
              disabled={hostOffline || !supported}
              data-testid="roles-new-btn"
              onClick={() => {
                setEditorError(null);
                setEditor(createEmptyDraft());
              }}
            >
              <Plus size={12} />
              <span>新建角色</span>
            </button>
          </div>
        </div>

        {loading && roles.length === 0 ? (
          <div className="st-muted">正在读取节点角色列表…</div>
        ) : roles.length === 0 ? (
          <div className="st-muted">当前节点暂无可用角色配置。</div>
        ) : (
          <div className="st-list">
            {roles.map((role) => {
              const isBuiltin = role.source === "builtin";
              return (
                <div
                  key={role.id}
                  className="st-row align-start"
                  data-testid={`settings-role-row-${role.id}`}
                >
                  <div className="st-row-meta">
                    <div className="st-row-ctrl st-role-title-row">
                      <span className="st-row-label">{role.name}</span>
                      <code className="st-role-id mono">{role.id}</code>
                      <span className="st-pill">
                        {isBuiltin ? "内置" : "自定义"}
                      </span>
                      <span
                        className={`st-pill st-sandbox-pill sandbox-${role.permissions.sandbox}`}
                      >
                        {formatSandboxLabel(role.permissions.sandbox)}
                      </span>
                    </div>
                    <span className="st-row-desc">{role.description}</span>
                  </div>
                  <div className="st-row-ctrl">
                    <button
                      type="button"
                      className="st-ghost-btn"
                      disabled={hostOffline || !supported}
                      title="基于此角色克隆自定义副本"
                      data-testid={`role-clone-${role.id}`}
                      onClick={() => {
                        setEditorError(null);
                        setEditor(roleToDraft(role, "create"));
                      }}
                    >
                      <Copy size={12} />
                      <span>克隆</span>
                    </button>
                    {!isBuiltin && (
                      <>
                        <button
                          type="button"
                          className="st-ghost-btn"
                          disabled={hostOffline || !supported}
                          data-testid={`role-edit-${role.id}`}
                          onClick={() => {
                            setEditorError(null);
                            setEditor(roleToDraft(role, "edit"));
                          }}
                        >
                          <Pencil size={12} />
                          <span>编辑</span>
                        </button>
                        {confirmDeleteId === role.id ? (
                          <>
                            <button
                              type="button"
                              className="btn-danger st-btn-sm"
                              disabled={deletingId === role.id}
                              onClick={() => void handleDeleteRole(role.id)}
                            >
                              {deletingId === role.id ? "删除中…" : "确认删除"}
                            </button>
                            <button
                              type="button"
                              className="st-ghost-btn"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="st-ghost-btn danger"
                            disabled={hostOffline || !supported}
                            aria-label={`删除角色 ${role.name}`}
                            data-testid={`role-delete-${role.id}`}
                            onClick={() => setConfirmDeleteId(role.id)}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {editor && (
          <div className="st-role-editor" data-testid="role-editor-form">
            <div className="st-role-editor-head">
              <span className="st-section-title">
                {editor.mode === "create"
                  ? "新建自定义角色"
                  : `编辑角色 · ${editor.id}`}
              </span>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label="关闭角色编辑器"
                onClick={() => {
                  setEditor(null);
                  setEditorError(null);
                }}
              >
                <X size={13} />
              </button>
            </div>

            <div className="st-role-grid-2">
              <label className="st-field">
                <span className="st-field-label">角色 ID (slug)</span>
                <input
                  type="text"
                  className="st-input st-field-grow mono"
                  value={editor.id}
                  disabled={editor.mode === "edit"}
                  placeholder="例如：frontend-reviewer"
                  onChange={(e) =>
                    setEditor((p) => (p ? { ...p, id: e.target.value } : p))
                  }
                />
              </label>
              <label className="st-field">
                <span className="st-field-label">显示名称</span>
                <input
                  type="text"
                  className="st-input st-field-grow"
                  value={editor.name}
                  placeholder="例如：前端审阅专员"
                  onChange={(e) =>
                    setEditor((p) => (p ? { ...p, name: e.target.value } : p))
                  }
                />
              </label>
            </div>

            <label className="st-field">
              <span className="st-field-label">简短描述</span>
              <input
                type="text"
                className="st-input st-field-grow"
                value={editor.description}
                placeholder="一句话说明此角色的职责与权限边界"
                onChange={(e) =>
                  setEditor((p) =>
                    p ? { ...p, description: e.target.value } : p,
                  )
                }
              />
            </label>

            <div className="st-role-grid-2">
              <label className="st-field">
                <span className="st-field-label">优先引擎（可选）</span>
                <select
                  className="st-select st-field-grow"
                  value={editor.engine}
                  onChange={(e) =>
                    setEditor((p) => (p ? { ...p, engine: e.target.value } : p))
                  }
                >
                  {engineOptions.map((opt) => (
                    <option key={opt.id || "default"} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="st-field">
                <span className="st-field-label">优先模型（可选）</span>
                <input
                  type="text"
                  className="st-input st-field-grow mono"
                  list="metis-role-model-suggestions"
                  value={editor.model}
                  placeholder="留空跟随会话模型"
                  onChange={(e) =>
                    setEditor((p) => (p ? { ...p, model: e.target.value } : p))
                  }
                />
                <datalist id="metis-role-model-suggestions">
                  {modelSuggestions.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </label>
            </div>

            <div className="st-field">
              <span className="st-field-label">开放能力</span>
              <div className="st-cap-grid">
                {EDITABLE_CAPABILITIES.map((cap) => {
                  const checked = editor.capabilities.includes(cap.id);
                  return (
                    <label
                      key={cap.id}
                      className={`st-cap-check ${checked ? "active" : ""}`}
                      title={cap.id}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleCapability(cap.id)}
                      />
                      <span>{cap.label}</span>
                      <code className="st-cap-code mono">{cap.id}</code>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="st-role-grid-2">
              <div className="st-field">
                <span className="st-field-label">工作区沙箱</span>
                <div className="st-seg" role="group" aria-label="工作区沙箱">
                  {SANDBOX_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={editor.sandbox === opt.id ? "active" : ""}
                      onClick={() =>
                        setEditor((p) => (p ? { ...p, sandbox: opt.id } : p))
                      }
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="st-field">
                <span className="st-field-label">触发询问时</span>
                <div className="st-seg" role="group" aria-label="触发询问时策略">
                  {ON_ASK_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={editor.onAsk === opt.id ? "active" : ""}
                      onClick={() =>
                        setEditor((p) => (p ? { ...p, onAsk: opt.id } : p))
                      }
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="st-role-grid-2">
              <label className="st-field">
                <span className="st-field-label">
                  允许委派的目标角色（逗号分隔，* 表示全部）
                </span>
                <input
                  type="text"
                  className="st-input st-field-grow mono"
                  value={editor.delegationAllow}
                  placeholder="例如：planner, explorer, image-gen 或 *"
                  onChange={(e) =>
                    setEditor((p) =>
                      p ? { ...p, delegationAllow: e.target.value } : p,
                    )
                  }
                />
              </label>
              <label className="st-field">
                <span className="st-field-label">最大委派深度</span>
                <input
                  type="number"
                  className="st-input st-input-num mono"
                  min={0}
                  max={8}
                  value={editor.delegationMaxDepth}
                  onChange={(e) =>
                    setEditor((p) =>
                      p
                        ? {
                            ...p,
                            delegationMaxDepth: Number(e.target.value) || 0,
                          }
                        : p,
                    )
                  }
                />
              </label>
            </div>

            <div className="st-field">
              <div className="st-section-head">
                <span className="st-field-label">四态权限规则</span>
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={addRoleRule}
                >
                  <Plus size={12} />
                  <span>添加规则</span>
                </button>
              </div>
              {editor.rules.length === 0 ? (
                <div className="st-muted">
                  暂无自定义覆盖规则，将遵循角色沙箱与全局基线。
                </div>
              ) : (
                <div className="st-rules-editor-list">
                  {editor.rules.map((rule) => (
                    <div key={rule.key} className="st-rule-edit-card">
                      <div className="st-rule-edit-top">
                        <select
                          className="st-select st-rule-cap-select"
                          aria-label="规则能力"
                          value={rule.capability}
                          onChange={(e) => {
                            const nextCap = e.target.value as MetisCapabilityId;
                            updateRoleRule(rule.key, {
                              capability: nextCap,
                              matchField: defaultMatchFieldForCapability(nextCap),
                            });
                          }}
                        >
                          {getCapabilityOptionsForRule(rule.capability).map(
                            (c) => (
                              <option key={c.id} value={c.id}>
                                {c.label === c.id
                                  ? c.id
                                  : `${c.label} (${c.id})`}
                              </option>
                            ),
                          )}
                        </select>
                        <div className="st-seg st-effect-seg" role="group" aria-label="权限效果">
                          {EFFECT_OPTIONS.map((eff) => (
                            <button
                              key={eff.id}
                              type="button"
                              className={`eff-${eff.id} ${rule.effect === eff.id ? "active" : ""}`}
                              onClick={() =>
                                updateRoleRule(rule.key, { effect: eff.id })
                              }
                            >
                              {eff.label}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          aria-label="移除规则"
                          onClick={() => removeRoleRule(rule.key)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                      <div className="st-rule-edit-bottom">
                        <select
                          className="st-select st-rule-match-select"
                          aria-label="匹配类型"
                          value={rule.matchField}
                          onChange={(e) =>
                            updateRoleRule(rule.key, {
                              matchField: e.target.value as RuleMatchField,
                            })
                          }
                        >
                          <option value="commands">命令匹配</option>
                          <option value="paths">路径匹配</option>
                          <option value="targetRoles">目标角色</option>
                          <option value="configOps">配置操作</option>
                          <option value="workOps">任务操作</option>
                        </select>
                        <input
                          type="text"
                          className="st-input st-input-grow mono"
                          aria-label="匹配模式"
                          value={rule.patternText}
                          placeholder="逗号分隔，例如：pnpm test*, src/**"
                          onChange={(e) =>
                            updateRoleRule(rule.key, {
                              patternText: e.target.value,
                            })
                          }
                        />
                        <input
                          type="text"
                          className="st-input st-input-grow"
                          aria-label="规则说明"
                          value={rule.reason}
                          placeholder="说明（可选）"
                          onChange={(e) =>
                            updateRoleRule(rule.key, { reason: e.target.value })
                          }
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <label className="st-field">
              <span className="st-field-label">系统提示词 (Markdown)</span>
              <textarea
                className="st-textarea mono"
                rows={5}
                value={editor.prompt}
                placeholder="定义此角色的工作方式、边界约束与输出规范…"
                onChange={(e) =>
                  setEditor((p) => (p ? { ...p, prompt: e.target.value } : p))
                }
              />
            </label>

            {editorError && (
              <div className="st-error" role="alert">
                {editorError}
              </div>
            )}

            <div className="st-role-editor-actions">
              <button
                type="button"
                className="btn-secondary st-btn-sm"
                onClick={() => {
                  setEditor(null);
                  setEditorError(null);
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-primary st-btn-sm"
                disabled={savingRole}
                data-testid="role-editor-save"
                onClick={() => void handleSaveRole()}
              >
                {savingRole ? "保存中…" : "保存角色"}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Section 2: Global Permission Baseline */}
      <section className="st-section" data-testid="settings-baseline-section">
        <div className="st-section-head">
          <span className="st-section-title">
            全局权限基线 ({baselineRows.length})
          </span>
          <div className="st-row-ctrl">
            {baselineSaved && (
              <span className="st-saved-badge" role="status">
                <Check size={12} />
                <span>已保存</span>
              </span>
            )}
            <button
              type="button"
              className="st-ghost-btn"
              disabled={hostOffline || !supported}
              data-testid="baseline-add-rule-btn"
              onClick={addBaselineRule}
            >
              <Plus size={12} />
              <span>添加红线规则</span>
            </button>
            <button
              type="button"
              className="btn-primary st-btn-sm"
              disabled={hostOffline || !supported || !baselineDirty || savingBaseline}
              data-testid="baseline-save-btn"
              onClick={() => void handleSaveBaseline()}
            >
              {savingBaseline ? "保存中…" : "保存基线"}
            </button>
          </div>
        </div>

        {baselineError && (
          <div className="st-error" role="alert">
            {baselineError}
          </div>
        )}

        {baselineRows.length === 0 ? (
          <div className="st-muted">暂无全局基线规则。</div>
        ) : (
          <div className="st-rules-editor-list">
            {baselineRows.map((row) => {
              const previewRule = editableRowToRule(row);
              const isRedline =
                row.effect === "deny" || row.effect === "ask_strict";
              const isProtectedRedline =
                Boolean(row.lockedConfigRedline) ||
                isProtectedConfigRedlineRule(previewRule);
              const lockConfigFields = Boolean(row.lockedConfigRedline);
              return (
                <div
                  key={row.key}
                  className={`st-rule-edit-card ${isRedline ? "redline" : ""}`}
                  data-protected-redline={isProtectedRedline ? "true" : undefined}
                >
                  <div className="st-rule-edit-top">
                    <span
                      className={`st-pill st-effect-badge eff-${row.effect}`}
                    >
                      {isRedline && <ShieldAlert size={11} aria-hidden="true" />}
                      <span>{formatEffectLabel(row.effect)}</span>
                    </span>
                    {isProtectedRedline && (
                      <span
                        className="st-pill st-redline-lock-badge"
                        data-testid="baseline-protected-redline-badge"
                        title="内置配置写入安全红线不可删除，且不可降级到严格确认以下"
                      >
                        <Lock size={10} aria-hidden="true" />
                        <span>安全红线</span>
                      </span>
                    )}
                    <select
                      className="st-select st-rule-cap-select"
                      aria-label="基线规则能力"
                      disabled={hostOffline || !supported || lockConfigFields}
                      value={row.capability}
                      onChange={(e) => {
                        const nextCap = e.target.value as MetisCapabilityId;
                        updateBaselineRule(row.key, {
                          capability: nextCap,
                          matchField: defaultMatchFieldForCapability(nextCap),
                        });
                      }}
                    >
                      {getCapabilityOptionsForRule(row.capability).map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label === c.id ? c.id : `${c.label} (${c.id})`}
                        </option>
                      ))}
                    </select>
                    <div
                      className="st-seg st-effect-seg"
                      role="group"
                      aria-label="基线权限效果"
                    >
                      {EFFECT_OPTIONS.map((eff) => {
                        const effectBlocked =
                          isProtectedRedline &&
                          (eff.id === "allow" || eff.id === "ask");
                        return (
                          <button
                            key={eff.id}
                            type="button"
                            disabled={
                              hostOffline || !supported || effectBlocked
                            }
                            title={
                              effectBlocked
                                ? "安全红线不可降级到严格确认以下"
                                : undefined
                            }
                            className={`eff-${eff.id} ${row.effect === eff.id ? "active" : ""}`}
                            onClick={() =>
                              updateBaselineRule(row.key, { effect: eff.id })
                            }
                          >
                            {eff.label}
                          </button>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      disabled={
                        hostOffline || !supported || isProtectedRedline
                      }
                      title={
                        isProtectedRedline
                          ? "安全红线规则不可删除"
                          : undefined
                      }
                      aria-label={`移除基线规则 ${formatCapabilityLabel(row.capability)}`}
                      onClick={() => removeBaselineRule(row.key)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                  <div className="st-rule-edit-bottom">
                    <select
                      className="st-select st-rule-match-select"
                      aria-label="基线匹配类型"
                      disabled={hostOffline || !supported || lockConfigFields}
                      value={row.matchField}
                      onChange={(e) =>
                        updateBaselineRule(row.key, {
                          matchField: e.target.value as RuleMatchField,
                        })
                      }
                    >
                      <option value="commands">命令匹配</option>
                      <option value="paths">路径匹配</option>
                      <option value="targetRoles">目标角色</option>
                      <option value="configOps">配置操作</option>
                      <option value="workOps">任务操作</option>
                    </select>
                    <input
                      type="text"
                      className="st-input st-input-grow mono"
                      aria-label="基线匹配模式"
                      disabled={hostOffline || !supported || lockConfigFields}
                      value={row.patternText}
                      placeholder={formatRuleMatchSummary(previewRule)}
                      onChange={(e) =>
                        updateBaselineRule(row.key, {
                          patternText: e.target.value,
                        })
                      }
                    />
                    <input
                      type="text"
                      className="st-input st-input-grow"
                      aria-label="基线规则说明"
                      disabled={hostOffline || !supported}
                      value={row.reason}
                      placeholder="规则说明（可选）"
                      onChange={(e) =>
                        updateBaselineRule(row.key, { reason: e.target.value })
                      }
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
