import {
  METIS_ROLE_SPECIALIST_TEMPLATES,
  getWorkStageBadgeForArchetype,
  resolveMetisRoleArchetype,
} from "@metis/protocol/roles";
import type {
  ExternalEngineInfo,
  MetisCapabilityId,
  MetisDelegationInteraction,
  MetisOnAskPolicy,
  MetisPermissionEffect,
  MetisPermissionRule,
  MetisPermissionRuleMatch,
  MetisRoleArchetype,
  MetisRoleCostTier,
  MetisRoleDelegation,
  MetisRoleDispatchCategory,
  MetisRoleDispatchMetadata,
  MetisRoleSpec,
  MetisRoleSpecialistTemplate,
  MetisSandboxLevel,
  ModelCatalogEntry,
} from "../bridge/types";

export const ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export interface CapabilityMeta {
  readonly id: MetisCapabilityId;
  readonly label: string;
}

export const CORE_CAPABILITIES: readonly CapabilityMeta[] = [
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

export const INTERACTION_WORK_CAPABILITIES: readonly CapabilityMeta[] = [
  { id: "ui.ask_user", label: "向用户提问" },
  { id: "ui.steps", label: "展示进度步骤" },
  { id: "work.read", label: "读取任务" },
  { id: "work.signal", label: "任务状态信号" },
  { id: "work.mutate", label: "变更任务" },
];

export const ALL_RULE_CAPABILITIES: readonly CapabilityMeta[] = [
  ...CORE_CAPABILITIES,
  ...INTERACTION_WORK_CAPABILITIES,
];

const BUILTIN_CAP_SET: ReadonlySet<string> = new Set(ALL_RULE_CAPABILITIES.map((c) => c.id));

export const isBuiltinCapabilityId = (cap: string): boolean => BUILTIN_CAP_SET.has(cap);

export function getCapabilityOptionsForRule(capability: MetisCapabilityId): readonly CapabilityMeta[] {
  return ALL_RULE_CAPABILITIES.some((c) => c.id === capability)
    ? ALL_RULE_CAPABILITIES
    : [...ALL_RULE_CAPABILITIES, { id: capability, label: capability }];
}

export const formatCapabilityLabel = (cap: string): string =>
  ALL_RULE_CAPABILITIES.find((c) => c.id === cap)?.label ?? cap;

export type RoleOriginKind = "builtin" | "builtin-override" | "user";

export function getRoleOriginKind(role: Pick<MetisRoleSpec, "source" | "overridesBuiltin">): RoleOriginKind {
  if (role.source === "builtin") return "builtin";
  if (role.source === "user" && role.overridesBuiltin === true) return "builtin-override";
  return "user";
}

export function formatRoleOriginLabel(kind: RoleOriginKind): string {
  return kind === "builtin" ? "内置" : kind === "builtin-override" ? "内置 · 已自定义" : "自定义";
}

export function formatRoleOverrideModeLabel(
  role: Pick<MetisRoleSpec, "source" | "overridesBuiltin" | "overrideMode" | "extendsBuiltin">,
): string {
  if (role.source === "builtin") return "内置默认";
  if (role.source === "user" && role.overridesBuiltin === true) {
    return role.overrideMode === "patch" || role.extendsBuiltin === true
      ? "增量覆写"
      : "完整覆写";
  }
  return "自定义";
}

export const ROLE_ARCHETYPE_OPTIONS: ReadonlyArray<{
  readonly id: MetisRoleArchetype;
  readonly label: string;
  readonly stageTag: string;
}> = [
  { id: "planner", label: "架构规划 (planner)", stageTag: getWorkStageBadgeForArchetype("planner").label },
  { id: "explorer", label: "探索调研 (explorer)", stageTag: getWorkStageBadgeForArchetype("explorer").label },
  { id: "orchestrator", label: "任务编排 (orchestrator)", stageTag: getWorkStageBadgeForArchetype("orchestrator").label },
  { id: "worker", label: "执行专员 (worker)", stageTag: getWorkStageBadgeForArchetype("worker").label },
  { id: "reviewer", label: "独立审查 (reviewer)", stageTag: getWorkStageBadgeForArchetype("reviewer").label },
];

export const formatRoleArchetypeLabel = (archetype: MetisRoleArchetype): string =>
  ROLE_ARCHETYPE_OPTIONS.find((o) => o.id === archetype)?.label ?? archetype;

export const formatRoleStageTag = (archetype: MetisRoleArchetype): string =>
  getWorkStageBadgeForArchetype(archetype).label;

export const formatRoleStageShortTag = (archetype: MetisRoleArchetype): string =>
  getWorkStageBadgeForArchetype(archetype).shortLabel;

export const formatRoleCostTierShortLabel = (costTier?: MetisRoleCostTier): string =>
  costTier === "low" ? "轻量" : costTier === "high" ? "深度" : costTier === "medium" ? "标准" : "";

/**
 * Provider-neutral coarse model-family detector used for heterogeneous review hints.
 * Never hardcodes vendor lists; derives family from normalized model identifier tokens.
 */
export function detectCoarseModelFamily(modelId?: string | null): string | null {
  if (typeof modelId !== "string") return null;
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return null;
  const tail = trimmed.includes("/") ? trimmed.split("/").pop()! : trimmed;
  if (/^claude\b|claude[-_]/.test(tail)) return "claude";
  if (/^(?:gpt|chatgpt|codex|o1|o3|o4)\b/.test(tail)) return "gpt";
  if (/^gemini\b|gemma\b/.test(tail)) return "gemini";
  if (/^deepseek\b/.test(tail)) return "deepseek";
  if (/^(?:kimi|moonshot)\b/.test(tail)) return "kimi";
  if (/^qwen\b/.test(tail)) return "qwen";
  if (/^llama\b/.test(tail)) return "llama";
  const prefix = tail.split(/[-_.:]/)[0]?.trim();
  return prefix && prefix.length > 0 ? prefix : tail;
}

export interface HeterogeneousReviewerHint {
  readonly sameFamily: boolean;
  readonly reviewerFamily: string | null;
  readonly orchestratorFamily: string | null;
  readonly message: string;
}

/**
 * Evaluate whether `reviewer` and `orchestrator` currently resolve to the same model family
 * (including when both inherit the session default model), returning a gentle provider-neutral
 * cross-family review hint when matched.
 */
export function checkHeterogeneousReviewerHint(
  roles: readonly MetisRoleSpec[],
  defaultModelId?: string | null,
): HeterogeneousReviewerHint | null {
  const reviewer = roles.find((r) => resolveMetisRoleArchetype(r) === "reviewer");
  const orchestrator = roles.find((r) => resolveMetisRoleArchetype(r) === "orchestrator");
  if (!reviewer || !orchestrator) return null;
  const revModel = reviewer.runtime?.preferredModel?.trim() || defaultModelId?.trim() || null;
  const orchModel = orchestrator.runtime?.preferredModel?.trim() || defaultModelId?.trim() || null;
  const revFamily = detectCoarseModelFamily(revModel);
  const orchFamily = detectCoarseModelFamily(orchModel);
  const bothInheritDefault = !reviewer.runtime?.preferredModel?.trim() && !orchestrator.runtime?.preferredModel?.trim();
  if (bothInheritDefault || (revFamily && orchFamily && revFamily === orchFamily)) {
    return {
      sameFamily: true,
      reviewerFamily: revFamily,
      orchestratorFamily: orchFamily,
      message: bothInheritDefault
        ? "当前独立审查与任务编排均跟随默认模型，建议为独立审查选择不同模型族实现异构交叉审查，减少同模型盲区。"
        : `当前独立审查与任务编排处于同一模型族（${revFamily}），建议为独立审查配置不同模型族以打破同分布盲区。`,
    };
  }
  return null;
}

export const ROLE_SPECIALIST_TEMPLATES: readonly MetisRoleSpecialistTemplate[] =
  METIS_ROLE_SPECIALIST_TEMPLATES;

export const ROLE_CATEGORY_OPTIONS: ReadonlyArray<{
  readonly id: MetisRoleDispatchCategory | "";
  readonly label: string;
}> = [
  { id: "", label: "未分类" },
  { id: "coordinator", label: "跨任务幕僚 (coordinator)" },
  { id: "orchestrator", label: "任务编排 (orchestrator)" },
  { id: "planner", label: "架构规划 (planner)" },
  { id: "executor", label: "执行子代理 (executor)" },
  { id: "explorer", label: "探索调研 (explorer)" },
  { id: "advisor", label: "对抗审查 (advisor)" },
  { id: "specialist", label: "专项角色 (specialist)" },
];

export const ROLE_COST_TIER_OPTIONS: ReadonlyArray<{
  readonly id: MetisRoleCostTier | "";
  readonly label: string;
}> = [
  { id: "", label: "默认" },
  { id: "low", label: "低成本 / 快速 (low)" },
  { id: "medium", label: "标准 (medium)" },
  { id: "high", label: "深度推理 (high)" },
];

export const formatRoleCategoryLabel = (category?: MetisRoleDispatchCategory): string =>
  !category
    ? "未分类"
    : (ROLE_CATEGORY_OPTIONS.find((o) => o.id === category)?.label ?? category);

export const formatRoleCostTierLabel = (costTier?: MetisRoleCostTier): string =>
  !costTier
    ? "默认"
    : (ROLE_COST_TIER_OPTIONS.find((o) => o.id === costTier)?.label ?? costTier);

export const SANDBOX_OPTIONS: ReadonlyArray<{ readonly id: MetisSandboxLevel; readonly label: string }> = [
  { id: "read-only", label: "只读" },
  { id: "workspace-write", label: "读写工作区" },
  { id: "unrestricted", label: "无限制" },
];

export const formatSandboxLabel = (sandbox: MetisSandboxLevel): string =>
  sandbox === "read-only" ? "只读" : sandbox === "unrestricted" ? "无限制" : "读写工作区";

export const sandboxPillModifier = (sandbox: MetisSandboxLevel): string =>
  sandbox === "read-only" ? "accent" : sandbox === "unrestricted" ? "danger" : "";

export const ON_ASK_OPTIONS: ReadonlyArray<{ readonly id: MetisOnAskPolicy; readonly label: string }> = [
  { id: "prompt", label: "询问用户" },
  { id: "deny", label: "静默拒绝" },
];

export const formatOnAskLabel = (onAsk?: MetisOnAskPolicy): string =>
  onAsk === "deny" ? "静默拒绝" : "询问用户";

export const EFFECT_OPTIONS: ReadonlyArray<{ readonly id: MetisPermissionEffect; readonly label: string }> = [
  { id: "allow", label: "允许" },
  { id: "ask", label: "询问" },
  { id: "ask_strict", label: "严格确认" },
  { id: "deny", label: "拒绝" },
];

export const formatEffectLabel = (effect: MetisPermissionEffect): string =>
  EFFECT_OPTIONS.find((e) => e.id === effect)?.label ?? effect;

export const effectPillModifier = (effect: MetisPermissionEffect): string =>
  effect === "allow" ? "allow" : effect === "ask" ? "ask" : effect === "ask_strict" ? "strict" : "danger";

export const INTERACTION_OPTIONS: ReadonlyArray<{ readonly id: MetisDelegationInteraction | ""; readonly label: string }> = [
  { id: "", label: "默认" },
  { id: "continuable", label: "可续聊" },
  { id: "one_shot", label: "一次性" },
];

export const formatInteractionLabel = (interaction?: MetisDelegationInteraction): string =>
  interaction === "one_shot" ? "一次性" : interaction === "continuable" ? "可续聊" : "默认";

export const WORK_ROLE_OPTIONS: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: "", label: "未指定" },
  { id: "execute", label: "编码执行 (execute)" },
  { id: "router", label: "路由调度 (router)" },
  { id: "plan", label: "方案规划 (plan)" },
  { id: "worker", label: "独立执行 (worker)" },
  { id: "ask", label: "只读调研 (ask)" },
  { id: "audit", label: "对抗审查 (audit)" },
];

export const formatWorkRoleLabel = (workRole?: string | null): string =>
  !workRole ? "未指定" : (WORK_ROLE_OPTIONS.find((o) => o.id === workRole)?.label ?? workRole);

export function formatRoleCountSummary(role: MetisRoleSpec): string {
  const caps = role.capabilities.length;
  const rules = role.permissions.rules?.length ?? 0;
  return rules > 0 ? `${caps} 项能力 · ${rules} 规则` : `${caps} 项能力`;
}

export function buildEngineOptions(
  externalEngines: readonly ExternalEngineInfo[],
  currentEngine?: string,
): ReadonlyArray<{ readonly id: string; readonly label: string }> {
  const out: Array<{ readonly id: string; readonly label: string }> = [
    { id: "", label: "跟随默认引擎" },
    { id: "dsh", label: "DSH 原生引擎" },
  ];
  const seen = new Set<string>(["", "dsh"]);
  for (const eng of externalEngines) {
    const key = eng.id.startsWith("acp:") ? eng.id : `acp:${eng.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: key, label: `${eng.displayName || eng.id} (${key})` });
  }
  const trimmed = currentEngine?.trim();
  if (trimmed && !seen.has(trimmed)) out.push({ id: trimmed, label: `${trimmed}（当前配置）` });
  return out;
}

export interface ModelProviderGroup {
  readonly provider: string;
  readonly providerName: string;
  readonly models: readonly ModelCatalogEntry[];
}

export function groupModelCatalogByProvider(catalog: readonly ModelCatalogEntry[]): readonly ModelProviderGroup[] {
  const map = new Map<string, { provider: string; providerName: string; models: ModelCatalogEntry[] }>();
  for (const entry of catalog) {
    let group = map.get(entry.provider);
    if (!group) {
      group = { provider: entry.provider, providerName: entry.providerName || entry.provider, models: [] };
      map.set(entry.provider, group);
    }
    group.models.push(entry);
  }
  return [...map.values()];
}

// ---------------------------------------------------------------------------
// Permission Rules & Protected Config Redline Helpers
// ---------------------------------------------------------------------------

export type RuleMatchField = "commands" | "paths" | "targetRoles" | "configOps" | "workOps";
type EditableMatchKey = "commands" | "paths" | "roles" | "configOps" | "workOps";

export const MATCH_FIELD_OPTIONS: ReadonlyArray<{
  readonly id: RuleMatchField;
  readonly label: string;
  readonly placeholder: string;
}> = [
  { id: "commands", label: "命令匹配", placeholder: "例如：pnpm test*, git status*" },
  { id: "paths", label: "路径匹配", placeholder: "例如：docs/**, packages/protocol/**" },
  { id: "targetRoles", label: "目标角色", placeholder: "例如：explorer, reviewer" },
  { id: "configOps", label: "配置操作", placeholder: "例如：write_role, write_env" },
  { id: "workOps", label: "任务操作", placeholder: "例如：create, transition" },
];

const MATCH_FIELD_TO_KEY: Record<RuleMatchField, EditableMatchKey> = {
  commands: "commands",
  paths: "paths",
  targetRoles: "roles",
  configOps: "configOps",
  workOps: "workOps",
};

type MutablePermissionRuleMatch = { -readonly [K in keyof MetisPermissionRuleMatch]: MetisPermissionRuleMatch[K] };
const PROTECTED_CONFIG_WRITE_OPS = ["write_role", "write_permissions", "write_env", "write_skill"] as const;

function configOpPatternMatches(pattern: string, op: string): boolean {
  const norm = pattern.trim().toLowerCase();
  if (!norm) return false;
  if (norm === "*") return true;
  const escaped = norm.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(op.toLowerCase());
}

/** Matches server `metis.config` write redline guard: `ask_strict`/`deny` on write ops or all ops. */
export function isProtectedConfigRedlineRule(
  rule: Pick<MetisPermissionRule, "capability" | "effect" | "match">,
): boolean {
  if (rule.capability !== "metis.config") return false;
  if (rule.effect !== "ask_strict" && rule.effect !== "deny") return false;
  const ops = rule.match?.configOps;
  if (!ops || ops.length === 0) return true;
  return ops.some((pat) => PROTECTED_CONFIG_WRITE_OPS.some((op) => configOpPatternMatches(pat, op)));
}

function clonePermissionMatch(match: MetisPermissionRuleMatch | undefined): MutablePermissionRuleMatch | undefined {
  if (!match) return undefined;
  return {
    ...(match.scope !== undefined ? { scope: match.scope } : {}),
    ...(match.paths !== undefined ? { paths: [...match.paths] } : {}),
    ...(match.excludePaths !== undefined ? { excludePaths: [...match.excludePaths] } : {}),
    ...(match.commands !== undefined ? { commands: [...match.commands] } : {}),
    ...(match.network !== undefined ? { network: match.network } : {}),
    ...(match.background !== undefined ? { background: match.background } : {}),
    ...(match.maxTimeoutMs !== undefined ? { maxTimeoutMs: match.maxTimeoutMs } : {}),
    ...(match.domains !== undefined ? { domains: [...match.domains] } : {}),
    ...(match.mcpServers !== undefined ? { mcpServers: [...match.mcpServers] } : {}),
    ...(match.mcpTools !== undefined ? { mcpTools: [...match.mcpTools] } : {}),
    ...(match.readOnlyHint !== undefined ? { readOnlyHint: match.readOnlyHint } : {}),
    ...(match.destructiveHint !== undefined ? { destructiveHint: match.destructiveHint } : {}),
    ...(match.roles !== undefined ? { roles: [...match.roles] } : {}),
    ...(match.workOps !== undefined ? { workOps: [...match.workOps] } : {}),
    ...(match.configOps !== undefined ? { configOps: [...match.configOps] } : {}),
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

export function defaultMatchFieldForCapability(cap: MetisCapabilityId): RuleMatchField {
  if (cap === "terminal.exec") return "commands";
  if (cap === "agents.delegate" || cap === "agents.message") return "targetRoles";
  if (cap === "metis.config") return "configOps";
  if (cap === "work.read" || cap === "work.mutate" || cap === "work.signal") return "workOps";
  return "paths";
}

export function ruleToEditableRow(
  rule: MetisPermissionRule,
  idx: number,
  opts?: { readonly lockProtectedConfigRedline?: boolean },
): EditableRuleRow {
  const m = clonePermissionMatch(rule.match);
  const locked = opts?.lockProtectedConfigRedline && isProtectedConfigRedlineRule(rule) ? true : undefined;
  const base = {
    key: `rule-${idx}-${rule.capability}`,
    capability: rule.capability,
    effect: rule.effect,
    reason: rule.reason ?? "",
    ...(m ? { preservedMatch: m } : {}),
    ...(locked ? { lockedConfigRedline: locked } : {}),
  };
  const primaryChecks: ReadonlyArray<readonly [RuleMatchField, readonly string[] | undefined]> = [
    ["commands", m?.commands],
    ["paths", m?.paths],
    ["targetRoles", m?.roles],
    ["configOps", m?.configOps],
    ["workOps", m?.workOps],
  ];
  for (const [field, arr] of primaryChecks) {
    if (arr && arr.length > 0) return { ...base, matchField: field, patternText: arr.join(", ") };
  }
  return { ...base, matchField: defaultMatchFieldForCapability(rule.capability), patternText: "" };
}

export function transitionRuleMatchField(row: EditableRuleRow, nextMatchField: RuleMatchField): EditableRuleRow {
  if (nextMatchField === row.matchField) return row;
  const nextPreserved = clonePermissionMatch(row.preservedMatch);
  let nextPatternText = row.patternText;
  if (nextPreserved) {
    delete nextPreserved[MATCH_FIELD_TO_KEY[row.matchField]];
    const existing = nextPreserved[MATCH_FIELD_TO_KEY[nextMatchField]];
    if (existing && existing.length > 0) nextPatternText = existing.join(", ");
  }
  const hasPreserved = nextPreserved !== undefined && Object.keys(nextPreserved).length > 0;
  return {
    ...row,
    matchField: nextMatchField,
    patternText: nextPatternText,
    ...(hasPreserved ? { preservedMatch: nextPreserved } : { preservedMatch: undefined }),
  };
}

export function applyRuleRowPatch(row: EditableRuleRow, patch: Partial<EditableRuleRow>): EditableRuleRow {
  const switched = patch.matchField !== undefined && patch.matchField !== row.matchField;
  const base = switched ? transitionRuleMatchField(row, patch.matchField!) : row;
  return {
    ...base,
    ...patch,
    ...(switched && patch.patternText === undefined ? { patternText: base.patternText } : {}),
    ...(switched && patch.preservedMatch === undefined ? { preservedMatch: base.preservedMatch } : {}),
  };
}

export const splitCommaList = (value: string): string[] =>
  value.split(/[,，\n]/u).map((s) => s.trim()).filter(Boolean);

export function editableRowToRule(row: EditableRuleRow): MetisPermissionRule {
  const nextMatch: MutablePermissionRuleMatch = clonePermissionMatch(row.preservedMatch) ?? {};
  const items = splitCommaList(row.patternText);
  const activeKey = MATCH_FIELD_TO_KEY[row.matchField];
  if (items.length > 0) nextMatch[activeKey] = items;
  else delete nextMatch[activeKey];
  const hasMatch = Object.keys(nextMatch).length > 0;
  const reason = row.reason.trim();
  return {
    capability: row.capability,
    effect: row.effect,
    ...(hasMatch ? { match: nextMatch } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function formatRuleMatchSummary(rule: MetisPermissionRule): string {
  const m = rule.match;
  if (!m) return "全部目标";
  const parts: string[] = [];
  if (m.commands?.length) parts.push(`命令: ${m.commands.join(", ")}`);
  if (m.paths?.length) parts.push(`路径: ${m.paths.join(", ")}`);
  if (m.excludePaths?.length) parts.push(`排除: ${m.excludePaths.join(", ")}`);
  if (m.roles?.length) parts.push(`角色: ${m.roles.join(", ")}`);
  if (m.configOps?.length) parts.push(`配置: ${m.configOps.join(", ")}`);
  if (m.workOps?.length) parts.push(`任务: ${m.workOps.join(", ")}`);
  if (m.domains?.length) parts.push(`域名: ${m.domains.join(", ")}`);
  if (m.mcpServers?.length) parts.push(`MCP: ${m.mcpServers.join(", ")}`);
  if (m.mcpTools?.length) parts.push(`工具: ${m.mcpTools.join(", ")}`);
  if (m.scope) parts.push(m.scope === "workspace" ? "工作区内" : "工作区外");
  if (m.network) parts.push(m.network === "allow" ? "允许联网" : "禁止联网");
  return parts.length > 0 ? parts.join(" · ") : "全部目标";
}

export function formatPreservedMatchExtras(row: EditableRuleRow): string | null {
  const m = row.preservedMatch;
  if (!m) return null;
  const activeKey = MATCH_FIELD_TO_KEY[row.matchField];
  const extras: string[] = [];
  if (activeKey !== "commands" && m.commands?.length) extras.push(`命令: ${m.commands.join(", ")}`);
  if (activeKey !== "paths" && m.paths?.length) extras.push(`路径: ${m.paths.join(", ")}`);
  if (m.excludePaths?.length) extras.push(`排除路径: ${m.excludePaths.join(", ")}`);
  if (activeKey !== "roles" && m.roles?.length) extras.push(`角色: ${m.roles.join(", ")}`);
  if (activeKey !== "configOps" && m.configOps?.length) extras.push(`配置: ${m.configOps.join(", ")}`);
  if (activeKey !== "workOps" && m.workOps?.length) extras.push(`任务: ${m.workOps.join(", ")}`);
  if (m.scope) extras.push(m.scope === "workspace" ? "工作区内" : "工作区外");
  if (m.domains?.length) extras.push(`域名: ${m.domains.join(", ")}`);
  if (m.mcpServers?.length) extras.push(`MCP: ${m.mcpServers.join(", ")}`);
  if (m.mcpTools?.length) extras.push(`MCP 工具: ${m.mcpTools.join(", ")}`);
  if (m.network) extras.push(`网络: ${m.network}`);
  if (m.background !== undefined) extras.push(`后台: ${m.background ? "是" : "否"}`);
  if (m.maxTimeoutMs !== undefined) extras.push(`超时 ≤ ${m.maxTimeoutMs}ms`);
  if (m.readOnlyHint !== undefined) extras.push(`只读提示: ${m.readOnlyHint ? "是" : "否"}`);
  if (m.destructiveHint !== undefined) extras.push(`破坏性提示: ${m.destructiveHint ? "是" : "否"}`);
  return extras.length > 0 ? extras.join(" · ") : null;
}

// ---------------------------------------------------------------------------
// Role Editor Draft <-> MetisRoleSpec Serialization (Zero Silent Field Loss)
// ---------------------------------------------------------------------------

export interface EditablePromptOverlayRow {
  readonly key: string;
  readonly target: string;
  readonly prompt: string;
}

export interface RoleEditorDraft {
  readonly mode: "create" | "edit";
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly engine: string;
  readonly model: string;
  /** Legacy `runtime.workRole` kept as hidden lossless passthrough when editing existing roles. */
  readonly workRole: string;
  readonly effort: string;
  readonly excludeEngineDefaults: boolean;
  readonly capabilities: readonly MetisCapabilityId[];
  readonly sandbox: MetisSandboxLevel;
  readonly onAsk: MetisOnAskPolicy;
  readonly defaults: Readonly<Record<string, MetisPermissionEffect>>;
  readonly delegationAllow: string;
  readonly delegationMaxDepth: number;
  readonly delegationMaxChildren: string;
  readonly delegationInteraction: MetisDelegationInteraction | "";
  readonly delegationAllowedSubagents: string;
  readonly rules: readonly EditableRuleRow[];
  readonly promptOverlays: readonly EditablePromptOverlayRow[];
  readonly extendsBuiltin: boolean;
  readonly promptAppend: string;
  readonly dispatchArchetype: MetisRoleArchetype;
  /** Legacy `dispatch.category` kept as hidden lossless passthrough for existing roles. */
  readonly dispatchCategory: MetisRoleDispatchCategory | "";
  readonly dispatchCostTier: MetisRoleCostTier | "";
  readonly dispatchDelegatable: boolean;
  readonly dispatchRecommendedSkills: string;
  readonly dispatchUseWhen: string;
  readonly dispatchAvoidWhen: string;
  readonly dispatchOutputContract: string;
  readonly prompt: string;
  readonly preservedRole?: MetisRoleSpec;
}

const stringArraysEqual = (a?: readonly string[], b?: readonly string[]): boolean =>
  !a && !b ? true : Boolean(a && b && a.length === b.length && a.every((v, i) => v === b[i]));

export const splitLineList = (value: string): string[] =>
  value
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .filter(Boolean);

export function createEmptyRoleDraft(): RoleEditorDraft {
  return {
    mode: "create",
    id: "",
    name: "",
    description: "",
    engine: "",
    model: "",
    workRole: "",
    effort: "",
    excludeEngineDefaults: false,
    capabilities: ["fs.read", "fs.write", "terminal.exec", "search.code", "work.read", "work.signal"],
    sandbox: "workspace-write",
    onAsk: "prompt",
    defaults: {},
    delegationAllow: "",
    delegationMaxDepth: 0,
    delegationMaxChildren: "",
    delegationInteraction: "",
    delegationAllowedSubagents: "",
    rules: [],
    promptOverlays: [],
    extendsBuiltin: false,
    promptAppend: "",
    dispatchArchetype: "worker",
    dispatchCategory: "",
    dispatchCostTier: "medium",
    dispatchDelegatable: true,
    dispatchRecommendedSkills: "",
    dispatchUseWhen: "",
    dispatchAvoidWhen: "",
    dispatchOutputContract: "",
    prompt: "",
  };
}

export function createRoleDraftFromTemplate(
  template: MetisRoleSpecialistTemplate,
): RoleEditorDraft {
  const defaults: Record<string, MetisPermissionEffect> = {};
  for (const [k, v] of Object.entries(template.defaults ?? {})) {
    if (v) defaults[k] = v;
  }
  return {
    mode: "create",
    id: template.id,
    name: template.name,
    description: template.description,
    engine: "",
    model: "",
    workRole: "",
    effort: "",
    excludeEngineDefaults: false,
    capabilities: [...template.capabilities],
    sandbox: template.sandbox,
    onAsk: template.onAsk,
    defaults,
    delegationAllow: "",
    delegationMaxDepth: 0,
    delegationMaxChildren: "",
    delegationInteraction: template.interaction ?? "",
    delegationAllowedSubagents: "",
    rules: [],
    promptOverlays: [],
    extendsBuiltin: false,
    promptAppend: "",
    dispatchArchetype: template.archetype,
    dispatchCategory: "",
    dispatchCostTier: template.costTier,
    dispatchDelegatable: true,
    dispatchRecommendedSkills: (template.recommendedSkills ?? []).join(", "),
    dispatchUseWhen: template.useWhen.join("\n"),
    dispatchAvoidWhen: template.avoidWhen.join("\n"),
    dispatchOutputContract: template.outputContract,
    prompt: template.prompt,
  };
}

export function roleToDraft(role: MetisRoleSpec, mode: "create" | "edit"): RoleEditorDraft {
  const defaults: Record<string, MetisPermissionEffect> = {};
  for (const [k, v] of Object.entries(role.permissions.defaults ?? {})) {
    if (v) defaults[k] = v;
  }
  const isBuiltinOrPatch =
    mode === "edit" &&
    (role.source === "builtin" ||
      (role.overridesBuiltin === true &&
        (role.overrideMode === "patch" || role.extendsBuiltin === true)));
  return {
    mode,
    id: mode === "create" ? `${role.id.replace(/[^a-z0-9_-]/g, "")}-custom`.slice(0, 48) : role.id,
    name: mode === "create" ? `${role.name}（副本）` : role.name,
    description: role.description,
    engine: role.runtime?.engineAffinity ?? "",
    model: role.runtime?.preferredModel ?? "",
    // Cloned / newly created roles rely exclusively on `dispatch.archetype`; keep legacy
    // `runtime.workRole` only for lossless round-trip of unchanged existing roles.
    workRole: mode === "create" ? "" : (role.runtime?.workRole ?? ""),
    effort: role.runtime?.effort ?? "",
    excludeEngineDefaults: Boolean(role.runtime?.excludeEngineDefaults),
    capabilities: [...role.capabilities],
    sandbox: role.permissions.sandbox,
    onAsk: role.permissions.onAsk ?? "prompt",
    defaults,
    delegationAllow: (role.delegation?.allow ?? []).join(", "),
    delegationMaxDepth: role.delegation?.maxDepth ?? 0,
    delegationMaxChildren:
      role.delegation?.maxChildren !== undefined ? String(role.delegation.maxChildren) : "",
    delegationInteraction: role.delegation?.interaction ?? "",
    delegationAllowedSubagents: (role.delegation?.allowedSubagents ?? []).join(", "),
    rules: (role.permissions.rules ?? []).map((r, idx) => ruleToEditableRow(r, idx)),
    promptOverlays: Object.entries(role.promptOverlays ?? {}).map(([target, prompt], idx) => ({
      key: `overlay-${idx}-${target}`,
      target,
      prompt,
    })),
    extendsBuiltin: isBuiltinOrPatch,
    promptAppend: role.promptAppend ?? "",
    dispatchArchetype: resolveMetisRoleArchetype(role),
    dispatchCategory: role.dispatch?.category ?? "",
    dispatchCostTier: role.dispatch?.costTier ?? "",
    dispatchDelegatable: role.dispatch?.delegatable !== false,
    dispatchRecommendedSkills: (role.dispatch?.recommendedSkills ?? []).join(", "),
    dispatchUseWhen: (role.dispatch?.useWhen ?? []).join("\n"),
    dispatchAvoidWhen: (role.dispatch?.avoidWhen ?? []).join("\n"),
    dispatchOutputContract: role.dispatch?.outputContract ?? "",
    prompt: role.prompt,
    preservedRole: structuredClone(role),
  };
}

export function draftToRoleSpec(draft: RoleEditorDraft): MetisRoleSpec {
  const id = draft.id.trim().toLowerCase();
  const preserved = draft.preservedRole;
  const maxDepth = Number.isFinite(draft.delegationMaxDepth)
    ? Math.max(0, Math.min(8, Math.trunc(draft.delegationMaxDepth)))
    : 0;
  const allowList = splitCommaList(draft.delegationAllow);
  const subagentsList = splitCommaList(draft.delegationAllowedSubagents);
  const maxChildrenRaw = draft.delegationMaxChildren.trim();
  const maxChildren =
    maxChildrenRaw !== "" && Number.isFinite(Number(maxChildrenRaw))
      ? Math.max(0, Math.trunc(Number(maxChildrenRaw)))
      : undefined;
  const interaction =
    draft.delegationInteraction === "continuable" || draft.delegationInteraction === "one_shot"
      ? draft.delegationInteraction
      : undefined;

  const rules = draft.rules.map(editableRowToRule);
  const defaultsEntries = Object.entries(draft.defaults).filter(
    (entry): entry is [string, MetisPermissionEffect] => Boolean(entry[1]),
  );
  const defaultsObj = defaultsEntries.length > 0 ? Object.fromEntries(defaultsEntries) : undefined;

  const preservedDel = preserved?.delegation;
  let delegation: MetisRoleDelegation | undefined;
  if (
    allowList.length > 0 || maxDepth > 0 || subagentsList.length > 0 ||
    maxChildren !== undefined || interaction !== undefined || preservedDel !== undefined
  ) {
    let allowedSubagents: readonly string[] | undefined;
    if (preservedDel?.allowedSubagents !== undefined) {
      if (stringArraysEqual(subagentsList, preservedDel.allowedSubagents)) {
        const allowChanged = !stringArraysEqual(allowList, preservedDel.allow);
        if (!allowChanged || allowList.includes("*")) allowedSubagents = [...preservedDel.allowedSubagents];
        else if (allowList.length > 0) allowedSubagents = [...allowList];
      } else if (subagentsList.length > 0) {
        allowedSubagents = [...subagentsList];
      }
    } else if (subagentsList.length > 0) {
      allowedSubagents = [...subagentsList];
    }
    delegation = {
      allow: allowList,
      maxDepth,
      ...(allowedSubagents !== undefined ? { allowedSubagents } : {}),
      ...(maxChildren !== undefined ? { maxChildren } : {}),
      ...(interaction !== undefined ? { interaction } : {}),
    };
  }

  const preservedArchetype = preserved ? resolveMetisRoleArchetype(preserved) : undefined;
  const archetypeChanged =
    preservedArchetype !== undefined && draft.dispatchArchetype !== preservedArchetype;
  const preserveLegacyWorkRole =
    draft.mode === "edit" && !archetypeChanged && draft.workRole.trim().length > 0;

  const runtimeObj: {
    engineAffinity?: string | null;
    preferredModel?: string | null;
    effort?: string | null;
    excludeEngineDefaults?: boolean;
    workRole?: string | null;
  } = {
    ...(draft.engine.trim() ? { engineAffinity: draft.engine.trim() } : {}),
    ...(draft.model.trim() ? { preferredModel: draft.model.trim() } : {}),
    ...(draft.effort.trim() ? { effort: draft.effort.trim() } : {}),
    ...(draft.excludeEngineDefaults ? { excludeEngineDefaults: true } : {}),
    ...(preserveLegacyWorkRole ? { workRole: draft.workRole.trim() } : {}),
  };

  const cleanOverlays: Record<string, string> = {};
  for (const row of draft.promptOverlays) {
    const key = row.target.trim();
    if (key) cleanOverlays[key] = row.prompt;
  }

  const useWhen = splitLineList(draft.dispatchUseWhen);
  const avoidWhen = splitLineList(draft.dispatchAvoidWhen);
  const recommendedSkills = splitCommaList(draft.dispatchRecommendedSkills);
  const outputContract = draft.dispatchOutputContract.trim();
  const shouldEmitArchetype =
    draft.mode === "create" ||
    Boolean(preserved?.dispatch?.archetype) ||
    archetypeChanged ||
    Boolean(preserved?.dispatch);
  const hasDispatchFields = Boolean(
    shouldEmitArchetype ||
      draft.dispatchCategory ||
      draft.dispatchCostTier ||
      draft.dispatchDelegatable === false ||
      recommendedSkills.length > 0 ||
      useWhen.length > 0 ||
      avoidWhen.length > 0 ||
      outputContract ||
      preserved?.dispatch,
  );
  const dispatch: MetisRoleDispatchMetadata | undefined = hasDispatchFields
    ? {
        ...(shouldEmitArchetype ? { archetype: draft.dispatchArchetype } : {}),
        ...(draft.dispatchCategory ? { category: draft.dispatchCategory } : {}),
        ...(draft.dispatchCostTier ? { costTier: draft.dispatchCostTier } : {}),
        delegatable: draft.dispatchDelegatable,
        ...(recommendedSkills.length > 0 ? { recommendedSkills } : {}),
        ...(useWhen.length > 0 ? { useWhen } : {}),
        ...(avoidWhen.length > 0 ? { avoidWhen } : {}),
        ...(outputContract ? { outputContract } : {}),
      }
    : undefined;

  const overridesBuiltin =
    preserved !== undefined &&
    id === preserved.id &&
    (preserved.source === "builtin" || preserved.overridesBuiltin === true);
  const extendsBuiltin = overridesBuiltin && draft.extendsBuiltin === true;
  const promptAppend = draft.promptAppend.trim();

  return {
    schemaVersion: 1,
    id,
    name: draft.name.trim(),
    description: draft.description.trim(),
    source: "user",
    ...(preserved?.isDefault && overridesBuiltin ? { isDefault: true } : {}),
    ...(overridesBuiltin
      ? {
          overridesBuiltin: true,
          overrideMode: extendsBuiltin ? ("patch" as const) : ("full" as const),
          ...(extendsBuiltin ? { extendsBuiltin: true } : {}),
        }
      : {}),
    capabilities: [...draft.capabilities],
    permissions: {
      sandbox: draft.sandbox,
      onAsk: draft.onAsk,
      ...(defaultsObj !== undefined ? { defaults: defaultsObj } : {}),
      ...(rules.length > 0 ? { rules } : {}),
    },
    ...(delegation !== undefined ? { delegation } : {}),
    ...(Object.keys(runtimeObj).length > 0 ? { runtime: runtimeObj } : {}),
    ...(dispatch !== undefined ? { dispatch } : {}),
    ...(Object.keys(cleanOverlays).length > 0 ? { promptOverlays: cleanOverlays } : {}),
    ...(promptAppend ? { promptAppend } : {}),
    prompt: extendsBuiltin && preserved ? preserved.prompt : draft.prompt,
  };
}
