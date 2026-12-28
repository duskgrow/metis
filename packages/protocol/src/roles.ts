/**
 * Isomorphic Metis Role & Capability contract, strict validators, and zero-dep
 * YAML-frontmatter + Markdown parser/serializer.
 *
 * Hard invariants:
 * - ZERO `node:*` imports
 * - ZERO third-party dependencies
 * - Node 24 `erasableSyntaxOnly: true` compatible (no `enum`, no `namespace`)
 */

// ---------------------------------------------------------------------------
// Canonical Capabilities, Permission Effects, Sandbox & Delegation Constants
// ---------------------------------------------------------------------------

/** Built-in Metis capability identifiers shared across Server, Desktop, TUI, and Mobile. */
export const METIS_BUILTIN_CAPABILITIES = [
  'fs.read',
  'fs.write',
  'terminal.exec',
  'search.code',
  'web.search',
  'media.generate_image',
  'ui.ask_user',
  'ui.steps',
  'agents.delegate',
  'agents.message',
  'work.read',
  'work.signal',
  'work.mutate',
  'metis.config',
] as const

export type MetisBuiltinCapabilityId = (typeof METIS_BUILTIN_CAPABILITIES)[number]

export type MetisCapabilityId = MetisBuiltinCapabilityId | `mcp:${string}`

const BUILTIN_CAPABILITY_SET: ReadonlySet<string> = new Set(METIS_BUILTIN_CAPABILITIES)
const MCP_CAPABILITY_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]*$/
const MAX_CAPABILITY_ID_LEN = 256

/**
 * Validate a canonical Metis capability ID.
 * Accepts built-in capabilities, `mcp:*`, `mcp:<server>`, `mcp:<server>/*`,
 * or `mcp:<server>/<tool>` with safe `[A-Za-z0-9._:/-]` characters and no
 * whitespace or path traversal (`..`).
 */
export function isValidMetisCapabilityId(value: string): value is MetisCapabilityId {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CAPABILITY_ID_LEN) {
    return false
  }
  if (BUILTIN_CAPABILITY_SET.has(value)) return true
  if (!value.startsWith('mcp:')) return false
  const rest = value.slice(4)
  if (rest.length === 0) return false
  if (rest === '*') return true
  if (rest.includes('..') || /[\s\u0000-\u001f\u007f]/.test(rest)) return false
  const segments = rest.split('/')
  if (segments.length === 0 || segments.length > 2) return false
  const server = segments[0]
  if (!server || !MCP_CAPABILITY_SEGMENT_RE.test(server)) return false
  if (segments.length === 2) {
    const tool = segments[1]
    if (!tool) return false
    if (tool !== '*' && !MCP_CAPABILITY_SEGMENT_RE.test(tool)) return false
  }
  return true
}

/** Canonical 4-state permission evaluation effects. */
export const METIS_PERMISSION_EFFECTS = ['allow', 'ask', 'ask_strict', 'deny'] as const
export type MetisPermissionEffect = (typeof METIS_PERMISSION_EFFECTS)[number]

/** Narrow an arbitrary value to a canonical `MetisPermissionEffect`. */
export function parseMetisPermissionEffect(value: unknown): MetisPermissionEffect | undefined {
  if (typeof value !== 'string') return undefined
  return METIS_PERMISSION_EFFECTS.find((effect) => effect === value)
}

/** Canonical workspace sandbox enforcement levels. */
export const METIS_SANDBOX_LEVELS = ['read-only', 'workspace-write', 'unrestricted'] as const
export type MetisSandboxLevel = (typeof METIS_SANDBOX_LEVELS)[number]

/** Narrow an arbitrary value to a canonical `MetisSandboxLevel`. */
export function parseMetisSandboxLevel(value: unknown): MetisSandboxLevel | undefined {
  if (typeof value !== 'string') return undefined
  return METIS_SANDBOX_LEVELS.find((level) => level === value)
}

/** Canonical behavior when an evaluation resolves to `ask` or `ask_strict`. */
export const METIS_ON_ASK_POLICIES = ['prompt', 'deny'] as const
export type MetisOnAskPolicy = (typeof METIS_ON_ASK_POLICIES)[number]

/** Narrow an arbitrary value to a canonical `MetisOnAskPolicy`. */
export function parseMetisOnAskPolicy(value: unknown): MetisOnAskPolicy | undefined {
  if (typeof value !== 'string') return undefined
  return METIS_ON_ASK_POLICIES.find((policy) => policy === value)
}

/** Canonical subagent delegation interaction modes. */
export const METIS_DELEGATION_INTERACTIONS = ['continuable', 'one_shot'] as const
export type MetisDelegationInteraction = (typeof METIS_DELEGATION_INTERACTIONS)[number]

/** Narrow an arbitrary value to a canonical `MetisDelegationInteraction`. */
export function parseMetisDelegationInteraction(
  value: unknown,
): MetisDelegationInteraction | undefined {
  if (typeof value !== 'string') return undefined
  return METIS_DELEGATION_INTERACTIONS.find((interaction) => interaction === value)
}

/** Canonical cross-workspace delegation policy (strictly fail-closed to `'deny'`). */
export const METIS_CROSS_WORKSPACE_DELEGATION_POLICIES = [
  'deny',
  'registered_workspaces',
] as const
export type MetisCrossWorkspaceDelegationPolicy =
  (typeof METIS_CROSS_WORKSPACE_DELEGATION_POLICIES)[number]

/** Narrow an arbitrary value to a canonical `MetisCrossWorkspaceDelegationPolicy`. */
export function parseMetisCrossWorkspaceDelegationPolicy(
  value: unknown,
): MetisCrossWorkspaceDelegationPolicy | undefined {
  if (typeof value !== 'string') return undefined
  return METIS_CROSS_WORKSPACE_DELEGATION_POLICIES.find((policy) => policy === value)
}

/** Canonical built-in default role ID for standard interactive sessions. */
export const DEFAULT_METIS_ROLE_ID = 'orchestrator'

/** Transparent legacy role ID aliases mapped to canonical built-in role IDs. */
export const LEGACY_METIS_ROLE_ID_ALIASES: Readonly<Record<string, string>> = {
  default: DEFAULT_METIS_ROLE_ID,
}

/** Check whether `id` is a legacy role ID alias (`default`). */
export function isLegacyRoleIdAlias(id: string): boolean {
  const trimmed = id.trim()
  return Object.prototype.hasOwnProperty.call(LEGACY_METIS_ROLE_ID_ALIASES, trimmed)
}

/**
 * Resolve a role ID through legacy built-in aliases (`default` -> `orchestrator`).
 * Non-alias IDs are returned trimmed as-is.
 */
export function resolveCanonicalRoleId(id: string): string {
  const trimmed = id.trim()
  return Object.prototype.hasOwnProperty.call(LEGACY_METIS_ROLE_ID_ALIASES, trimmed)
    ? LEGACY_METIS_ROLE_ID_ALIASES[trimmed]!
    : trimmed
}

/**
 * Canonical Chinese fallback display labels for built-in Metis role IDs.
 * Live role catalog `name` values ALWAYS take precedence (for both built-in
 * overrides and any future custom roles); this table is strictly a fallback.
 */
export const METIS_BUILTIN_ROLE_LABELS: Readonly<Record<string, string>> = {
  orchestrator: '任务编排',
  planner: '架构规划',
  worker: '执行子代理',
  explorer: '探索调研员',
  reviewer: '对抗审查顾问',
}

export interface MetisRoleLabelEntry {
  readonly id: string
  readonly name?: string | null
}

export type MetisRoleLabelCatalog =
  | string
  | readonly MetisRoleLabelEntry[]
  | ReadonlyMap<string, MetisRoleLabelEntry | string>
  | Readonly<Record<string, string | MetisRoleLabelEntry | undefined>>

function extractCatalogRoleName(entry: string | MetisRoleLabelEntry | undefined): string | undefined {
  if (typeof entry === 'string') {
    const trimmed = entry.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (entry && typeof entry === 'object' && typeof entry.name === 'string') {
    const trimmed = entry.name.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  return undefined
}

/**
 * Resolve the human-facing display label for any Metis role (built-in or custom).
 * Always prefers a live role name or role catalog entry over static built-in
 * fallbacks so future built-in or user-defined roles never require hardcoded unions.
 */
export function formatMetisRoleLabel(
  roleId: string | null | undefined,
  catalogOrRoleName?: MetisRoleLabelCatalog | null,
): string {
  const trimmedId = typeof roleId === 'string' ? roleId.trim() : ''
  const canonicalId = trimmedId.length > 0 ? resolveCanonicalRoleId(trimmedId) : ''

  if (typeof catalogOrRoleName === 'string') {
    const trimmedName = catalogOrRoleName.trim()
    if (trimmedName.length > 0) return trimmedName
  } else if (catalogOrRoleName !== null && catalogOrRoleName !== undefined && trimmedId.length > 0) {
    if (Array.isArray(catalogOrRoleName)) {
      let fallbackMatch: string | undefined
      for (const item of catalogOrRoleName) {
        if (!item || typeof item !== 'object') continue
        const entryId = typeof item.id === 'string' ? item.id.trim() : ''
        if (!entryId) continue
        if (entryId === trimmedId) {
          const name = extractCatalogRoleName(item)
          if (name) return name
        } else if (fallbackMatch === undefined && resolveCanonicalRoleId(entryId) === canonicalId) {
          fallbackMatch = extractCatalogRoleName(item)
        }
      }
      if (fallbackMatch) return fallbackMatch
    } else if (catalogOrRoleName instanceof Map) {
      const direct = extractCatalogRoleName(catalogOrRoleName.get(trimmedId))
      if (direct) return direct
      if (canonicalId !== trimmedId) {
        const canonical = extractCatalogRoleName(catalogOrRoleName.get(canonicalId))
        if (canonical) return canonical
      }
    } else if (typeof catalogOrRoleName === 'object') {
      const record = catalogOrRoleName as Readonly<Record<string, string | MetisRoleLabelEntry | undefined>>
      if (Object.prototype.hasOwnProperty.call(record, trimmedId)) {
        const direct = extractCatalogRoleName(record[trimmedId])
        if (direct) return direct
      }
      if (canonicalId !== trimmedId && Object.prototype.hasOwnProperty.call(record, canonicalId)) {
        const canonical = extractCatalogRoleName(record[canonicalId])
        if (canonical) return canonical
      }
    }
  }

  if (trimmedId.length === 0) return ''
  if (Object.prototype.hasOwnProperty.call(METIS_BUILTIN_ROLE_LABELS, trimmedId)) {
    return METIS_BUILTIN_ROLE_LABELS[trimmedId]!
  }
  if (Object.prototype.hasOwnProperty.call(METIS_BUILTIN_ROLE_LABELS, canonicalId)) {
    return METIS_BUILTIN_ROLE_LABELS[canonicalId]!
  }
  return trimmedId
}

/** Canonical 5 Work OS role archetypes (single orthogonal role classification). */
export const METIS_ROLE_ARCHETYPES = [
  'planner',
  'explorer',
  'orchestrator',
  'worker',
  'reviewer',
] as const
export type MetisRoleArchetype = (typeof METIS_ROLE_ARCHETYPES)[number]

/** Narrow an arbitrary value to a canonical `MetisRoleArchetype`. */
export function parseMetisRoleArchetype(value: unknown): MetisRoleArchetype | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().toLowerCase()
  return METIS_ROLE_ARCHETYPES.find((arch) => arch === trimmed)
}

/** Minimal role shape accepted by `resolveMetisRoleArchetype`. */
export interface MetisRoleArchetypeInput {
  readonly id?: string | null
  readonly capabilities?: readonly string[]
  readonly permissions?: { readonly sandbox?: string | null } | null
  readonly runtime?: { readonly workRole?: string | null } | null
  readonly dispatch?: {
    readonly archetype?: string | null
    readonly category?: string | null
  } | null
}

/**
 * Deterministically resolve a role's canonical archetype from:
 * 1. Explicit `dispatch.archetype`
 * 2. Legacy `dispatch.category` (`coordinator`/`executor`/`advisor` etc.; `'specialist'` falls through)
 * 3. Legacy `runtime.workRole` (`plan`/`ask`/`execute`/`audit`/`worker` etc.)
 * 4. Canonical `role.id`
 * 5. Sandbox / capability fallback (read-only without write/media -> `'explorer'`, otherwise `'worker'`)
 */
export function resolveMetisRoleArchetype(
  role: MetisRoleArchetypeInput | null | undefined,
): MetisRoleArchetype {
  if (!role) return 'worker'

  const explicit = parseMetisRoleArchetype(role.dispatch?.archetype)
  if (explicit) return explicit

  const category =
    typeof role.dispatch?.category === 'string'
      ? role.dispatch.category.trim().toLowerCase()
      : ''
  switch (category) {
    case 'planner':
      return 'planner'
    case 'explorer':
      return 'explorer'
    case 'orchestrator':
    case 'coordinator':
      return 'orchestrator'
    case 'advisor':
      return 'reviewer'
    case 'executor':
      return 'worker'
    default:
      break
  }

  const workRole =
    typeof role.runtime?.workRole === 'string'
      ? role.runtime.workRole.trim().toLowerCase()
      : ''
  switch (workRole) {
    case 'plan':
    case 'planner':
      return 'planner'
    case 'ask':
    case 'explorer':
    case 'qa':
    case 'hygiene':
      return 'explorer'
    case 'execute':
    case 'orchestrator':
    case 'router':
    case 'coordinator':
    case 'classifier':
      return 'orchestrator'
    case 'audit':
    case 'auditor':
    case 'reviewer':
      return 'reviewer'
    case 'worker':
      return 'worker'
    default:
      break
  }

  if (typeof role.id === 'string' && role.id.trim().length > 0) {
    const canonicalId = resolveCanonicalRoleId(role.id.trim())
    const fromId = parseMetisRoleArchetype(canonicalId)
    if (fromId) return fromId
  }

  const sandbox =
    typeof role.permissions?.sandbox === 'string'
      ? role.permissions.sandbox.trim().toLowerCase()
      : undefined
  const caps = Array.isArray(role.capabilities) ? role.capabilities : undefined
  if (
    sandbox === 'read-only' &&
    !(caps?.includes('media.generate_image') || caps?.includes('fs.write'))
  ) {
    return 'explorer'
  }

  return 'worker'
}

export interface MetisWorkStageBadge {
  readonly stage: 'shaping' | 'active' | 'review' | 'any'
  readonly label: string
  readonly shortLabel: string
}

/** Return the Work OS stage badge associated with a canonical role archetype. */
export function getWorkStageBadgeForArchetype(
  archetype: MetisRoleArchetype,
): MetisWorkStageBadge {
  switch (archetype) {
    case 'planner':
      return { stage: 'shaping', label: '立项规划 · shaping', shortLabel: '规划' }
    case 'explorer':
      return { stage: 'any', label: '只读调研 · 全阶段', shortLabel: '调研' }
    case 'orchestrator':
      return { stage: 'active', label: '任务编排 · active', shortLabel: '编排' }
    case 'worker':
      return { stage: 'active', label: '执行专员 · active', shortLabel: '执行' }
    case 'reviewer':
      return { stage: 'review', label: '独立验收 · review', shortLabel: '验收' }
  }
}

/** Canonical dispatch categories used by the dynamic delegation roster compiler. */
export const METIS_ROLE_DISPATCH_CATEGORIES = [
  'coordinator',
  'orchestrator',
  'planner',
  'executor',
  'explorer',
  'advisor',
  'specialist',
] as const
export type MetisRoleDispatchCategory = (typeof METIS_ROLE_DISPATCH_CATEGORIES)[number]

/** Narrow an arbitrary value to a canonical `MetisRoleDispatchCategory`. */
export function parseMetisRoleDispatchCategory(
  value: unknown,
): MetisRoleDispatchCategory | undefined {
  if (typeof value !== 'string') return undefined
  return METIS_ROLE_DISPATCH_CATEGORIES.find((cat) => cat === value)
}

/** Canonical coarse cost tiers for model/role routing guidance. */
export const METIS_ROLE_COST_TIERS = ['low', 'medium', 'high'] as const
export type MetisRoleCostTier = (typeof METIS_ROLE_COST_TIERS)[number]

/** Narrow an arbitrary value to a canonical `MetisRoleCostTier`. */
export function parseMetisRoleCostTier(value: unknown): MetisRoleCostTier | undefined {
  if (typeof value !== 'string') return undefined
  return METIS_ROLE_COST_TIERS.find((tier) => tier === value)
}

export interface MetisRoleDispatchMetadata {
  readonly archetype?: MetisRoleArchetype
  readonly category?: MetisRoleDispatchCategory
  readonly costTier?: MetisRoleCostTier
  /** When `false`, prevents other roles from delegating to this role as a child subagent. */
  readonly delegatable?: boolean
  readonly useWhen?: readonly string[]
  readonly avoidWhen?: readonly string[]
  readonly recommendedSkills?: readonly string[]
  readonly outputContract?: string
}

/**
 * Engine-neutral specialist creation template (starting point for "New Role").
 * Templates are never auto-activated into `BUILTIN_METIS_ROLES` and never
 * hardcode provider/engine affinity (ADR 0008).
 */
export interface MetisRoleSpecialistTemplate {
  readonly templateId: string
  readonly chipLabel: string
  readonly id: string
  readonly name: string
  readonly description: string
  readonly archetype: MetisRoleArchetype
  readonly costTier: MetisRoleCostTier
  readonly sandbox: MetisSandboxLevel
  readonly onAsk: MetisOnAskPolicy
  readonly capabilities: readonly MetisCapabilityId[]
  readonly defaults?: Readonly<Partial<Record<string, MetisPermissionEffect>>>
  readonly interaction?: MetisDelegationInteraction
  readonly recommendedSkills?: readonly string[]
  readonly useWhen: readonly string[]
  readonly avoidWhen: readonly string[]
  readonly outputContract: string
  readonly prompt: string
}

export const METIS_ROLE_SPECIALIST_TEMPLATES: readonly MetisRoleSpecialistTemplate[] = [
  {
    templateId: 'worker-fast',
    chipLabel: '轻量快改 worker-fast',
    id: 'worker-fast',
    name: '轻量快改专员',
    description: '低延迟执行明确的单文件修复、样板调整、测试补齐与机械重构。',
    archetype: 'worker',
    costTier: 'low',
    sandbox: 'workspace-write',
    onAsk: 'prompt',
    capabilities: ['fs.read', 'fs.write', 'terminal.exec', 'search.code', 'work.read', 'work.signal'],
    defaults: {
      'fs.read': 'allow',
      'search.code': 'allow',
      'work.read': 'allow',
      'work.signal': 'allow',
      'fs.write': 'ask',
      'terminal.exec': 'ask',
    },
    interaction: 'continuable',
    useWhen: [
      'Small well-bounded bug fix, rename, test addition, or mechanical edit with clear paths',
    ],
    avoidWhen: [
      'Cross-module architecture changes or ambiguous debugging requiring deep reasoning',
    ],
    outputContract: 'Exact edited paths, minimal diff summary, and targeted test output.',
    prompt: [
      'YOU ARE A FAST, FOCUSED IMPLEMENTATION SPECIALIST (`worker-fast`).',
      '- Execute well-defined localized changes quickly and accurately without expanding scope.',
      '- Read exact targets first, apply minimal idiomatic edits, and run the targeted verification command.',
      '- If requirements are ambiguous or require cross-module redesign, stop and report back immediately.',
    ].join('\n'),
  },
  {
    templateId: 'worker-deep',
    chipLabel: '深度攻坚 worker-deep',
    id: 'worker-deep',
    name: '深度攻坚专员',
    description: '高推理算力处理并发竞态、状态机重构、复杂排障与跨文件精密修改。',
    archetype: 'worker',
    costTier: 'high',
    sandbox: 'workspace-write',
    onAsk: 'prompt',
    capabilities: ['fs.read', 'fs.write', 'terminal.exec', 'search.code', 'work.read', 'work.signal'],
    defaults: {
      'fs.read': 'allow',
      'search.code': 'allow',
      'work.read': 'allow',
      'work.signal': 'allow',
      'fs.write': 'ask',
      'terminal.exec': 'ask',
    },
    interaction: 'continuable',
    useWhen: [
      'Complex concurrency, state-machine invariants, subtle root-cause debugging, or high-risk refactors',
    ],
    avoidWhen: [
      'Trivial copy tweaks or mechanical single-line edits (use worker-fast)',
    ],
    outputContract:
      'Root-cause analysis, invariant-preserving changes, regression tests, and verbatim verification results.',
    prompt: [
      'YOU ARE A DEEP ENGINEERING SPECIALIST (`worker-deep`) FOR COMPLEX IMPLEMENTATION SLICES.',
      '- Trace full call chains, invariants, and failure modes before editing.',
      '- Write regression tests that would fail without your fix and verify real build/typecheck/test runs.',
      '- Report modified paths, key tradeoffs, residual risks, and verbatim verification results concisely.',
    ].join('\n'),
  },
  {
    templateId: 'worker-ui',
    chipLabel: '界面视觉 worker-ui',
    id: 'worker-ui',
    name: '界面视觉专员',
    description: '专注交互布局、语义令牌、深浅主题一致性与真实渲染验证的前端专员。',
    archetype: 'worker',
    costTier: 'medium',
    sandbox: 'workspace-write',
    onAsk: 'prompt',
    capabilities: ['fs.read', 'fs.write', 'terminal.exec', 'search.code', 'work.read', 'work.signal'],
    defaults: {
      'fs.read': 'allow',
      'search.code': 'allow',
      'work.read': 'allow',
      'work.signal': 'allow',
      'fs.write': 'ask',
      'terminal.exec': 'ask',
    },
    interaction: 'continuable',
    recommendedSkills: ['ui-design'],
    useWhen: [
      'UI components, CSS semantic tokens, responsive layout polish, and rendered visual verification',
    ],
    avoidWhen: [
      'Pure backend protocol or database storage changes without UI impact',
    ],
    outputContract:
      'Updated UI/CSS paths, light/dark & narrow-viewport check notes, and lint/UI verification outputs.',
    prompt: [
      'YOU ARE A FRONTEND AND UI/UX IMPLEMENTATION SPECIALIST (`worker-ui`).',
      '- Follow the project design baseline strictly: semantic tokens only, zero double-chrome, keyboard-first accessibility, and honest empty/loading/error states.',
      '- Verify real rendered layout, lint rules, and UI smoke checks rather than assuming alignment from code alone.',
      '- Return exact edited UI/CSS files, key visual states covered, and verbatim verification outputs.',
    ].join('\n'),
  },
  {
    templateId: 'explorer-web',
    chipLabel: '外部调研 explorer-web',
    id: 'explorer-web',
    name: '外部调研专员',
    description: '只读检索外部文档、开源协议、依赖变更与技术方案对标，输出带来源链接的调研纪要。',
    archetype: 'explorer',
    costTier: 'low',
    sandbox: 'read-only',
    onAsk: 'deny',
    capabilities: ['fs.read', 'search.code', 'web.search', 'work.read', 'work.signal'],
    defaults: {
      'fs.read': 'allow',
      'search.code': 'allow',
      'web.search': 'allow',
      'work.read': 'allow',
      'work.signal': 'allow',
    },
    interaction: 'continuable',
    useWhen: [
      'External documentation lookup, library API verification, and sourced technical comparisons',
    ],
    avoidWhen: [
      'Editing workspace files or running shell commands (use worker or orchestrator)',
    ],
    outputContract:
      'Concise sourced brief separating verified documentation facts from inferences, with explicit gaps.',
    prompt: [
      'YOU ARE A STRICT READ-ONLY EXTERNAL RESEARCH SPECIALIST (`explorer-web`).',
      '- Never modify files, run shell commands, or delegate.',
      '- Gather primary-source external documentation and cross-check against local codebase conventions.',
      '- Deliver a concise brief with exact source URLs, local file:line references, and explicit blindspots.',
    ].join('\n'),
  },
]

// ---------------------------------------------------------------------------
// Role & Permission Rule Interfaces
// ---------------------------------------------------------------------------

export interface MetisPermissionRuleMatch {
  readonly scope?: 'workspace' | 'outside_workspace'
  readonly paths?: readonly string[]
  readonly excludePaths?: readonly string[]
  readonly commands?: readonly string[]
  readonly network?: 'allow' | 'deny'
  readonly background?: boolean
  readonly maxTimeoutMs?: number
  readonly domains?: readonly string[]
  readonly mcpServers?: readonly string[]
  readonly mcpTools?: readonly string[]
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly roles?: readonly string[]
  readonly workOps?: readonly string[]
  readonly configOps?: readonly string[]
}

export interface MetisPermissionRule {
  readonly capability: MetisCapabilityId
  readonly effect: MetisPermissionEffect
  readonly match?: MetisPermissionRuleMatch
  readonly reason?: string
}

export interface MetisRolePermissions {
  readonly sandbox: MetisSandboxLevel
  readonly onAsk?: MetisOnAskPolicy
  readonly defaults?: Readonly<Partial<Record<string, MetisPermissionEffect>>>
  readonly rules?: readonly MetisPermissionRule[]
}

export interface MetisRoleDelegation {
  readonly allow: readonly string[]
  readonly maxDepth?: number
  readonly allowedSubagents?: readonly string[]
  readonly maxChildren?: number
  readonly interaction?: MetisDelegationInteraction
  readonly crossWorkspace?: MetisCrossWorkspaceDelegationPolicy
}

export interface MetisRoleRuntimeHints {
  readonly engineAffinity?: string | null
  readonly preferredModel?: string | null
  readonly effort?: string | null
  readonly excludeEngineDefaults?: boolean
  readonly workRole?: string | null
}

export interface MetisRoleSpec {
  readonly schemaVersion: 1
  readonly id: string
  readonly name: string
  readonly description: string
  readonly source?: 'builtin' | 'user'
  /** Runtime metadata: `true` when this role is the default role for standard sessions. */
  readonly isDefault?: boolean
  /** Runtime metadata: `true` when this user role overrides a built-in role of the same ID. */
  readonly overridesBuiltin?: boolean
  /** Runtime metadata: `'patch'` for incremental builtin override (`extendsBuiltin: true`), `'full'` for full-copy override. */
  readonly overrideMode?: 'patch' | 'full'
  /** When `true`, this role extends the matching built-in role via incremental patch semantics. */
  readonly extendsBuiltin?: boolean
  /** Optional user instructions appended after the base role prompt. */
  readonly promptAppend?: string
  readonly capabilities: readonly MetisCapabilityId[]
  readonly permissions: MetisRolePermissions
  readonly delegation?: MetisRoleDelegation
  readonly runtime?: MetisRoleRuntimeHints
  readonly dispatch?: MetisRoleDispatchMetadata
  readonly promptOverlays?: Readonly<Record<string, string>>
  readonly prompt: string
}

export interface MetisRoleOverridePatchPermissions {
  readonly sandbox?: MetisSandboxLevel
  readonly onAsk?: MetisOnAskPolicy
  readonly defaults?: Readonly<Partial<Record<string, MetisPermissionEffect | null>>>
  readonly rules?: readonly MetisPermissionRule[]
}

export interface MetisRoleOverridePatchDelegation {
  readonly allow?: readonly string[]
  readonly maxDepth?: number
  readonly allowedSubagents?: readonly string[]
  readonly maxChildren?: number
  readonly interaction?: MetisDelegationInteraction
  readonly crossWorkspace?: MetisCrossWorkspaceDelegationPolicy
}

/**
 * Incremental override patch persisted in `$METIS_HOME/roles/<id>.md` with
 * `extendsBuiltin: true`. Only changed fields are stored so upstream built-in
 * prompt, boundary, and dispatch improvements flow through automatically.
 */
export interface MetisRoleOverridePatch {
  readonly schemaVersion: 1
  readonly id: string
  readonly extendsBuiltin: true
  readonly name?: string
  readonly description?: string
  readonly capabilities?: readonly MetisCapabilityId[]
  readonly permissions?: MetisRoleOverridePatchPermissions
  readonly delegation?: MetisRoleOverridePatchDelegation
  readonly runtime?: MetisRoleRuntimeHints
  readonly dispatch?: MetisRoleDispatchMetadata
  readonly promptOverlays?: Readonly<Record<string, string>>
  readonly promptAppend?: string
}

export type ParsedMetisRoleDocument =
  | { readonly kind: 'full'; readonly spec: MetisRoleSpec }
  | { readonly kind: 'patch'; readonly patch: MetisRoleOverridePatch }

export interface MetisGlobalPermissionBaseline {
  readonly schemaVersion: 1
  readonly rules: readonly MetisPermissionRule[]
}

export interface MetisSessionGrant {
  readonly id: string
  readonly capability: MetisCapabilityId
  readonly scopeKey: string
  readonly label: string
  readonly match?: MetisPermissionRuleMatch
  readonly createdAt: string
}

// ---------------------------------------------------------------------------
// Strict Validators & Parsers
// ---------------------------------------------------------------------------

const ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const ALLOWED_RULE_MATCH_KEYS: ReadonlySet<string> = new Set([
  'scope',
  'paths',
  'excludePaths',
  'commands',
  'network',
  'background',
  'maxTimeoutMs',
  'domains',
  'mcpServers',
  'mcpTools',
  'readOnlyHint',
  'destructiveHint',
  'roles',
  'workOps',
  'configOps',
])

/** Check whether `id` is a valid Metis role identifier (`/^[a-z0-9][a-z0-9_-]{0,47}$/`). */
export function isValidRoleId(id: string): boolean {
  return typeof id === 'string' && ROLE_ID_RE.test(id)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function setSafeProperty<T>(target: Record<string, T>, key: string, value: T): void {
  if (FORBIDDEN_OBJECT_KEYS.has(key)) return
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

function getSafeOwnEntries(record: Record<string, unknown>): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = []
  for (const [key, value] of Object.entries(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue
    out.push([key, value])
  }
  return out
}

function getSafeProp(record: Record<string, unknown>, key: string): unknown {
  if (FORBIDDEN_OBJECT_KEYS.has(key)) return undefined
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
}

function parseNonEmptyStringArray(value: unknown, fieldPath: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${fieldPath}: expected an array of non-empty strings`)
  }
  const out: string[] = []
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(`Invalid ${fieldPath}[${i}]: expected a non-empty string`)
    }
    out.push(item)
  }
  return out
}

function parseNonNegInt(value: unknown, fieldPath: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${fieldPath}: expected a non-negative integer`)
  }
  return value
}

function parseOptionalNullableString(value: unknown, fieldPath: string): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${fieldPath}: expected a string or null`)
  }
  return value
}

function parsePermissionRuleMatch(
  raw: unknown,
  fieldPath: string,
): MetisPermissionRuleMatch {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid ${fieldPath}: expected an object`)
  }

  for (const [key] of getSafeOwnEntries(raw)) {
    if (!ALLOWED_RULE_MATCH_KEYS.has(key)) {
      throw new Error(`Invalid ${fieldPath}: unknown match key "${key}"`)
    }
  }

  let scope: 'workspace' | 'outside_workspace' | undefined
  const rawScope = getSafeProp(raw, 'scope')
  if (rawScope !== undefined) {
    if (rawScope !== 'workspace' && rawScope !== 'outside_workspace') {
      throw new Error(`Invalid ${fieldPath}.scope: expected "workspace" or "outside_workspace"`)
    }
    scope = rawScope
  }

  const rawPaths = getSafeProp(raw, 'paths')
  const paths =
    rawPaths !== undefined ? parseNonEmptyStringArray(rawPaths, `${fieldPath}.paths`) : undefined

  const rawExcludePaths = getSafeProp(raw, 'excludePaths')
  const excludePaths =
    rawExcludePaths !== undefined
      ? parseNonEmptyStringArray(rawExcludePaths, `${fieldPath}.excludePaths`)
      : undefined

  const rawCommands = getSafeProp(raw, 'commands')
  const commands =
    rawCommands !== undefined
      ? parseNonEmptyStringArray(rawCommands, `${fieldPath}.commands`)
      : undefined

  let network: 'allow' | 'deny' | undefined
  const rawNetwork = getSafeProp(raw, 'network')
  if (rawNetwork !== undefined) {
    if (rawNetwork !== 'allow' && rawNetwork !== 'deny') {
      throw new Error(`Invalid ${fieldPath}.network: expected "allow" or "deny"`)
    }
    network = rawNetwork
  }

  let background: boolean | undefined
  const rawBackground = getSafeProp(raw, 'background')
  if (rawBackground !== undefined) {
    if (typeof rawBackground !== 'boolean') {
      throw new Error(`Invalid ${fieldPath}.background: expected a boolean`)
    }
    background = rawBackground
  }

  let maxTimeoutMs: number | undefined
  const rawMaxTimeoutMs = getSafeProp(raw, 'maxTimeoutMs')
  if (rawMaxTimeoutMs !== undefined) {
    if (
      typeof rawMaxTimeoutMs !== 'number' ||
      !Number.isFinite(rawMaxTimeoutMs) ||
      rawMaxTimeoutMs < 0
    ) {
      throw new Error(`Invalid ${fieldPath}.maxTimeoutMs: expected a non-negative finite number`)
    }
    maxTimeoutMs = rawMaxTimeoutMs
  }

  const rawDomains = getSafeProp(raw, 'domains')
  const domains =
    rawDomains !== undefined
      ? parseNonEmptyStringArray(rawDomains, `${fieldPath}.domains`)
      : undefined

  const rawMcpServers = getSafeProp(raw, 'mcpServers')
  const mcpServers =
    rawMcpServers !== undefined
      ? parseNonEmptyStringArray(rawMcpServers, `${fieldPath}.mcpServers`)
      : undefined

  const rawMcpTools = getSafeProp(raw, 'mcpTools')
  const mcpTools =
    rawMcpTools !== undefined
      ? parseNonEmptyStringArray(rawMcpTools, `${fieldPath}.mcpTools`)
      : undefined

  let readOnlyHint: boolean | undefined
  const rawReadOnlyHint = getSafeProp(raw, 'readOnlyHint')
  if (rawReadOnlyHint !== undefined) {
    if (typeof rawReadOnlyHint !== 'boolean') {
      throw new Error(`Invalid ${fieldPath}.readOnlyHint: expected a boolean`)
    }
    readOnlyHint = rawReadOnlyHint
  }

  let destructiveHint: boolean | undefined
  const rawDestructiveHint = getSafeProp(raw, 'destructiveHint')
  if (rawDestructiveHint !== undefined) {
    if (typeof rawDestructiveHint !== 'boolean') {
      throw new Error(`Invalid ${fieldPath}.destructiveHint: expected a boolean`)
    }
    destructiveHint = rawDestructiveHint
  }

  const rawRoles = getSafeProp(raw, 'roles')
  const roles =
    rawRoles !== undefined ? parseNonEmptyStringArray(rawRoles, `${fieldPath}.roles`) : undefined

  const rawWorkOps = getSafeProp(raw, 'workOps')
  const workOps =
    rawWorkOps !== undefined
      ? parseNonEmptyStringArray(rawWorkOps, `${fieldPath}.workOps`)
      : undefined

  const rawConfigOps = getSafeProp(raw, 'configOps')
  const configOps =
    rawConfigOps !== undefined
      ? parseNonEmptyStringArray(rawConfigOps, `${fieldPath}.configOps`)
      : undefined

  return {
    ...(scope !== undefined ? { scope } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(excludePaths !== undefined ? { excludePaths } : {}),
    ...(commands !== undefined ? { commands } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(maxTimeoutMs !== undefined ? { maxTimeoutMs } : {}),
    ...(domains !== undefined ? { domains } : {}),
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(mcpTools !== undefined ? { mcpTools } : {}),
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    ...(destructiveHint !== undefined ? { destructiveHint } : {}),
    ...(roles !== undefined ? { roles } : {}),
    ...(workOps !== undefined ? { workOps } : {}),
    ...(configOps !== undefined ? { configOps } : {}),
  }
}

function parsePermissionRule(raw: unknown, fieldPath: string): MetisPermissionRule {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid ${fieldPath}: expected an object`)
  }

  const rawCapability = getSafeProp(raw, 'capability')
  if (typeof rawCapability !== 'string' || !isValidMetisCapabilityId(rawCapability)) {
    throw new Error(
      `Invalid ${fieldPath}.capability: ${JSON.stringify(rawCapability)} is not a valid capability ID`,
    )
  }

  const rawEffect = getSafeProp(raw, 'effect')
  const effect = parseMetisPermissionEffect(rawEffect)
  if (!effect) {
    throw new Error(
      `Invalid ${fieldPath}.effect: expected one of ${METIS_PERMISSION_EFFECTS.join(', ')}`,
    )
  }

  const rawMatch = getSafeProp(raw, 'match')
  const match =
    rawMatch !== undefined ? parsePermissionRuleMatch(rawMatch, `${fieldPath}.match`) : undefined

  const rawReason = getSafeProp(raw, 'reason')
  let reason: string | undefined
  if (rawReason !== undefined) {
    if (typeof rawReason !== 'string') {
      throw new Error(`Invalid ${fieldPath}.reason: expected a string`)
    }
    reason = rawReason
  }

  return {
    capability: rawCapability,
    effect,
    ...(match !== undefined ? { match } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

function parseRolePermissions(raw: unknown): MetisRolePermissions {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid permissions: expected an object')
  }

  const rawSandbox = getSafeProp(raw, 'sandbox')
  const sandbox = parseMetisSandboxLevel(rawSandbox)
  if (!sandbox) {
    throw new Error(
      `Invalid permissions.sandbox: expected one of ${METIS_SANDBOX_LEVELS.join(', ')}`,
    )
  }

  const rawOnAsk = getSafeProp(raw, 'onAsk')
  let onAsk: MetisOnAskPolicy | undefined
  if (rawOnAsk !== undefined) {
    onAsk = parseMetisOnAskPolicy(rawOnAsk)
    if (!onAsk) {
      throw new Error(
        `Invalid permissions.onAsk: expected one of ${METIS_ON_ASK_POLICIES.join(', ')}`,
      )
    }
  }

  const rawDefaults = getSafeProp(raw, 'defaults')
  let defaults: Record<string, MetisPermissionEffect> | undefined
  if (rawDefaults !== undefined) {
    if (!isPlainRecord(rawDefaults)) {
      throw new Error('Invalid permissions.defaults: expected an object')
    }
    const cleanDefaults: Record<string, MetisPermissionEffect> = {}
    for (const [capKey, effVal] of getSafeOwnEntries(rawDefaults)) {
      if (!isValidMetisCapabilityId(capKey)) {
        throw new Error(
          `Invalid permissions.defaults key ${JSON.stringify(capKey)}: not a valid capability ID`,
        )
      }
      const effect = parseMetisPermissionEffect(effVal)
      if (!effect) {
        throw new Error(
          `Invalid permissions.defaults[${JSON.stringify(capKey)}]: expected one of ${METIS_PERMISSION_EFFECTS.join(', ')}`,
        )
      }
      setSafeProperty(cleanDefaults, capKey, effect)
    }
    defaults = cleanDefaults
  }

  const rawRules = getSafeProp(raw, 'rules')
  let rules: MetisPermissionRule[] | undefined
  if (rawRules !== undefined) {
    if (!Array.isArray(rawRules)) {
      throw new Error('Invalid permissions.rules: expected an array')
    }
    rules = rawRules.map((item, idx) => parsePermissionRule(item, `permissions.rules[${idx}]`))
  }

  return {
    sandbox,
    ...(onAsk !== undefined ? { onAsk } : {}),
    ...(defaults !== undefined ? { defaults } : {}),
    ...(rules !== undefined ? { rules } : {}),
  }
}

function parseRoleDelegation(raw: unknown): MetisRoleDelegation {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid delegation: expected an object')
  }

  const rawAllow = getSafeProp(raw, 'allow')
  if (!Array.isArray(rawAllow)) {
    throw new Error('Invalid delegation.allow: expected an array of role IDs or "*"')
  }
  const allow: string[] = []
  for (let i = 0; i < rawAllow.length; i += 1) {
    const entry = rawAllow[i]
    if (typeof entry !== 'string' || (entry !== '*' && !isValidRoleId(entry))) {
      throw new Error(
        `Invalid delegation.allow[${i}]: expected "*" or a valid role ID, got ${JSON.stringify(entry)}`,
      )
    }
    allow.push(entry)
  }

  const rawMaxDepth = getSafeProp(raw, 'maxDepth')
  const maxDepth =
    rawMaxDepth !== undefined ? parseNonNegInt(rawMaxDepth, 'delegation.maxDepth') : undefined

  const rawAllowedSubagents = getSafeProp(raw, 'allowedSubagents')
  const allowedSubagents =
    rawAllowedSubagents !== undefined
      ? parseNonEmptyStringArray(rawAllowedSubagents, 'delegation.allowedSubagents')
      : undefined

  const rawMaxChildren = getSafeProp(raw, 'maxChildren')
  const maxChildren =
    rawMaxChildren !== undefined
      ? parseNonNegInt(rawMaxChildren, 'delegation.maxChildren')
      : undefined

  const rawInteraction = getSafeProp(raw, 'interaction')
  let interaction: MetisDelegationInteraction | undefined
  if (rawInteraction !== undefined) {
    interaction = parseMetisDelegationInteraction(rawInteraction)
    if (!interaction) {
      throw new Error(
        `Invalid delegation.interaction: expected one of ${METIS_DELEGATION_INTERACTIONS.join(', ')}`,
      )
    }
  }

  const rawCrossWorkspace = getSafeProp(raw, 'crossWorkspace')
  let crossWorkspace: MetisCrossWorkspaceDelegationPolicy | undefined
  if (rawCrossWorkspace !== undefined) {
    crossWorkspace = parseMetisCrossWorkspaceDelegationPolicy(rawCrossWorkspace)
    if (!crossWorkspace) {
      throw new Error(
        `Invalid delegation.crossWorkspace: expected one of ${METIS_CROSS_WORKSPACE_DELEGATION_POLICIES.join(', ')}`,
      )
    }
  }

  return {
    allow,
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(allowedSubagents !== undefined ? { allowedSubagents } : {}),
    ...(maxChildren !== undefined ? { maxChildren } : {}),
    ...(interaction !== undefined ? { interaction } : {}),
    ...(crossWorkspace !== undefined ? { crossWorkspace } : {}),
  }
}

function parseRoleRuntimeHints(raw: unknown): MetisRoleRuntimeHints {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid runtime: expected an object')
  }

  const engineAffinity = parseOptionalNullableString(
    getSafeProp(raw, 'engineAffinity'),
    'runtime.engineAffinity',
  )
  const preferredModel = parseOptionalNullableString(
    getSafeProp(raw, 'preferredModel'),
    'runtime.preferredModel',
  )
  const effort = parseOptionalNullableString(getSafeProp(raw, 'effort'), 'runtime.effort')

  const rawExclude = getSafeProp(raw, 'excludeEngineDefaults')
  let excludeEngineDefaults: boolean | undefined
  if (rawExclude !== undefined) {
    if (typeof rawExclude !== 'boolean') {
      throw new Error('Invalid runtime.excludeEngineDefaults: expected a boolean')
    }
    excludeEngineDefaults = rawExclude
  }

  const workRole = parseOptionalNullableString(getSafeProp(raw, 'workRole'), 'runtime.workRole')

  return {
    ...(engineAffinity !== undefined ? { engineAffinity } : {}),
    ...(preferredModel !== undefined ? { preferredModel } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(excludeEngineDefaults !== undefined ? { excludeEngineDefaults } : {}),
    ...(workRole !== undefined ? { workRole } : {}),
  }
}

function parseRoleDispatchMetadata(raw: unknown): MetisRoleDispatchMetadata {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid dispatch: expected an object')
  }

  const rawArchetype = getSafeProp(raw, 'archetype')
  let archetype: MetisRoleArchetype | undefined
  if (rawArchetype !== undefined) {
    archetype = parseMetisRoleArchetype(rawArchetype)
    if (!archetype) {
      throw new Error(
        `Invalid dispatch.archetype: expected one of ${METIS_ROLE_ARCHETYPES.join(', ')}`,
      )
    }
  }

  const rawCategory = getSafeProp(raw, 'category')
  let category: MetisRoleDispatchCategory | undefined
  if (rawCategory !== undefined) {
    category = parseMetisRoleDispatchCategory(rawCategory)
    if (!category) {
      throw new Error(
        `Invalid dispatch.category: expected one of ${METIS_ROLE_DISPATCH_CATEGORIES.join(', ')}`,
      )
    }
  }

  const rawCostTier = getSafeProp(raw, 'costTier')
  let costTier: MetisRoleCostTier | undefined
  if (rawCostTier !== undefined) {
    costTier = parseMetisRoleCostTier(rawCostTier)
    if (!costTier) {
      throw new Error(
        `Invalid dispatch.costTier: expected one of ${METIS_ROLE_COST_TIERS.join(', ')}`,
      )
    }
  }

  const rawDelegatable = getSafeProp(raw, 'delegatable')
  let delegatable: boolean | undefined
  if (rawDelegatable !== undefined) {
    if (typeof rawDelegatable !== 'boolean') {
      throw new Error('Invalid dispatch.delegatable: expected a boolean')
    }
    delegatable = rawDelegatable
  }

  const rawUseWhen = getSafeProp(raw, 'useWhen')
  const useWhen =
    rawUseWhen !== undefined ? parseNonEmptyStringArray(rawUseWhen, 'dispatch.useWhen') : undefined

  const rawAvoidWhen = getSafeProp(raw, 'avoidWhen')
  const avoidWhen =
    rawAvoidWhen !== undefined
      ? parseNonEmptyStringArray(rawAvoidWhen, 'dispatch.avoidWhen')
      : undefined

  const rawRecommendedSkills = getSafeProp(raw, 'recommendedSkills')
  const recommendedSkills =
    rawRecommendedSkills !== undefined
      ? parseNonEmptyStringArray(rawRecommendedSkills, 'dispatch.recommendedSkills')
      : undefined

  const rawOutputContract = getSafeProp(raw, 'outputContract')
  let outputContract: string | undefined
  if (rawOutputContract !== undefined) {
    if (typeof rawOutputContract !== 'string' || rawOutputContract.trim().length === 0) {
      throw new Error('Invalid dispatch.outputContract: expected a non-empty string')
    }
    outputContract = rawOutputContract.trim()
  }

  return {
    ...(archetype !== undefined ? { archetype } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(costTier !== undefined ? { costTier } : {}),
    ...(delegatable !== undefined ? { delegatable } : {}),
    ...(useWhen !== undefined ? { useWhen } : {}),
    ...(avoidWhen !== undefined ? { avoidWhen } : {}),
    ...(recommendedSkills !== undefined ? { recommendedSkills } : {}),
    ...(outputContract !== undefined ? { outputContract } : {}),
  }
}

function parsePromptOverlaysRecord(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid role promptOverlays: expected an object')
  }
  const cleanOverlays: Record<string, string> = {}
  for (const [k, v] of getSafeOwnEntries(raw)) {
    if (k.trim().length === 0) {
      throw new Error('Invalid role promptOverlays: overlay key must be non-empty')
    }
    if (typeof v !== 'string') {
      throw new Error(`Invalid role promptOverlays[${JSON.stringify(k)}]: expected a string`)
    }
    setSafeProperty(cleanOverlays, k, v)
  }
  return cleanOverlays
}

function parseOptionalPatchPermissions(raw: unknown): MetisRoleOverridePatchPermissions {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid permissions patch: expected an object')
  }

  const rawSandbox = getSafeProp(raw, 'sandbox')
  let sandbox: MetisSandboxLevel | undefined
  if (rawSandbox !== undefined) {
    sandbox = parseMetisSandboxLevel(rawSandbox)
    if (!sandbox) {
      throw new Error(
        `Invalid permissions.sandbox: expected one of ${METIS_SANDBOX_LEVELS.join(', ')}`,
      )
    }
  }

  const rawOnAsk = getSafeProp(raw, 'onAsk')
  let onAsk: MetisOnAskPolicy | undefined
  if (rawOnAsk !== undefined) {
    onAsk = parseMetisOnAskPolicy(rawOnAsk)
    if (!onAsk) {
      throw new Error(
        `Invalid permissions.onAsk: expected one of ${METIS_ON_ASK_POLICIES.join(', ')}`,
      )
    }
  }

  const rawDefaults = getSafeProp(raw, 'defaults')
  let defaults: Record<string, MetisPermissionEffect | null> | undefined
  if (rawDefaults !== undefined) {
    if (!isPlainRecord(rawDefaults)) {
      throw new Error('Invalid permissions.defaults: expected an object')
    }
    const cleanDefaults: Record<string, MetisPermissionEffect | null> = {}
    for (const [capKey, effVal] of getSafeOwnEntries(rawDefaults)) {
      if (!isValidMetisCapabilityId(capKey)) {
        throw new Error(
          `Invalid permissions.defaults key ${JSON.stringify(capKey)}: not a valid capability ID`,
        )
      }
      if (effVal === null) {
        setSafeProperty(cleanDefaults, capKey, null)
        continue
      }
      const effect = parseMetisPermissionEffect(effVal)
      if (!effect) {
        throw new Error(
          `Invalid permissions.defaults[${JSON.stringify(capKey)}]: expected one of ${METIS_PERMISSION_EFFECTS.join(', ')} or null`,
        )
      }
      setSafeProperty(cleanDefaults, capKey, effect)
    }
    defaults = cleanDefaults
  }

  const rawRules = getSafeProp(raw, 'rules')
  let rules: MetisPermissionRule[] | undefined
  if (rawRules !== undefined) {
    if (!Array.isArray(rawRules)) {
      throw new Error('Invalid permissions.rules: expected an array')
    }
    rules = rawRules.map((item, idx) => parsePermissionRule(item, `permissions.rules[${idx}]`))
  }

  return {
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(onAsk !== undefined ? { onAsk } : {}),
    ...(defaults !== undefined ? { defaults } : {}),
    ...(rules !== undefined ? { rules } : {}),
  }
}

function parseOptionalPatchDelegation(raw: unknown): MetisRoleOverridePatchDelegation {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid delegation patch: expected an object')
  }

  const rawAllow = getSafeProp(raw, 'allow')
  let allow: string[] | undefined
  if (rawAllow !== undefined) {
    if (!Array.isArray(rawAllow)) {
      throw new Error('Invalid delegation.allow: expected an array of role IDs or "*"')
    }
    allow = []
    for (let i = 0; i < rawAllow.length; i += 1) {
      const entry = rawAllow[i]
      if (typeof entry !== 'string' || (entry !== '*' && !isValidRoleId(entry))) {
        throw new Error(
          `Invalid delegation.allow[${i}]: expected "*" or a valid role ID, got ${JSON.stringify(entry)}`,
        )
      }
      allow.push(entry)
    }
  }

  const rawMaxDepth = getSafeProp(raw, 'maxDepth')
  const maxDepth =
    rawMaxDepth !== undefined ? parseNonNegInt(rawMaxDepth, 'delegation.maxDepth') : undefined

  const rawAllowedSubagents = getSafeProp(raw, 'allowedSubagents')
  const allowedSubagents =
    rawAllowedSubagents !== undefined
      ? parseNonEmptyStringArray(rawAllowedSubagents, 'delegation.allowedSubagents')
      : undefined

  const rawMaxChildren = getSafeProp(raw, 'maxChildren')
  const maxChildren =
    rawMaxChildren !== undefined
      ? parseNonNegInt(rawMaxChildren, 'delegation.maxChildren')
      : undefined

  const rawInteraction = getSafeProp(raw, 'interaction')
  let interaction: MetisDelegationInteraction | undefined
  if (rawInteraction !== undefined) {
    interaction = parseMetisDelegationInteraction(rawInteraction)
    if (!interaction) {
      throw new Error(
        `Invalid delegation.interaction: expected one of ${METIS_DELEGATION_INTERACTIONS.join(', ')}`,
      )
    }
  }

  const rawCrossWorkspace = getSafeProp(raw, 'crossWorkspace')
  let crossWorkspace: MetisCrossWorkspaceDelegationPolicy | undefined
  if (rawCrossWorkspace !== undefined) {
    crossWorkspace = parseMetisCrossWorkspaceDelegationPolicy(rawCrossWorkspace)
    if (!crossWorkspace) {
      throw new Error(
        `Invalid delegation.crossWorkspace: expected one of ${METIS_CROSS_WORKSPACE_DELEGATION_POLICIES.join(', ')}`,
      )
    }
  }

  return {
    ...(allow !== undefined ? { allow } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(allowedSubagents !== undefined ? { allowedSubagents } : {}),
    ...(maxChildren !== undefined ? { maxChildren } : {}),
    ...(interaction !== undefined ? { interaction } : {}),
    ...(crossWorkspace !== undefined ? { crossWorkspace } : {}),
  }
}

/**
 * Strictly validate and normalize an incremental built-in role override patch
 * (`extendsBuiltin: true`).
 */
export function parseMetisRoleOverridePatch(raw: unknown): MetisRoleOverridePatch {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid role override patch: expected an object')
  }

  const schemaVersion = getSafeProp(raw, 'schemaVersion')
  if (schemaVersion !== undefined && schemaVersion !== 1) {
    throw new Error(`Invalid role schemaVersion: expected 1, got ${JSON.stringify(schemaVersion)}`)
  }

  const id = getSafeProp(raw, 'id')
  if (typeof id !== 'string' || !isValidRoleId(id)) {
    throw new Error(
      `Invalid role id: ${JSON.stringify(id)} must match /^[a-z0-9][a-z0-9_-]{0,47}$/`,
    )
  }

  const extendsBuiltin = getSafeProp(raw, 'extendsBuiltin')
  if (extendsBuiltin !== true) {
    throw new Error('Invalid role override patch: extendsBuiltin must be true')
  }

  const rawName = getSafeProp(raw, 'name')
  let name: string | undefined
  if (rawName !== undefined) {
    if (typeof rawName !== 'string' || rawName.trim().length === 0) {
      throw new Error('Invalid role name: expected a non-empty string')
    }
    name = rawName
  }

  const rawDescription = getSafeProp(raw, 'description')
  let description: string | undefined
  if (rawDescription !== undefined) {
    if (typeof rawDescription !== 'string') {
      throw new Error('Invalid role description: expected a string')
    }
    description = rawDescription
  }

  const rawCapabilities = getSafeProp(raw, 'capabilities')
  let capabilities: MetisCapabilityId[] | undefined
  if (rawCapabilities !== undefined) {
    if (!Array.isArray(rawCapabilities)) {
      throw new Error('Invalid role capabilities: expected an array of capability IDs')
    }
    capabilities = []
    for (let i = 0; i < rawCapabilities.length; i += 1) {
      const cap = rawCapabilities[i]
      if (typeof cap !== 'string' || !isValidMetisCapabilityId(cap)) {
        throw new Error(
          `Invalid role capabilities[${i}]: ${JSON.stringify(cap)} is not a valid capability ID`,
        )
      }
      capabilities.push(cap)
    }
  }

  const rawPermissions = getSafeProp(raw, 'permissions')
  const permissions =
    rawPermissions !== undefined ? parseOptionalPatchPermissions(rawPermissions) : undefined

  const rawDelegation = getSafeProp(raw, 'delegation')
  const delegation =
    rawDelegation !== undefined ? parseOptionalPatchDelegation(rawDelegation) : undefined

  const rawRuntime = getSafeProp(raw, 'runtime')
  const runtime = rawRuntime !== undefined ? parseRoleRuntimeHints(rawRuntime) : undefined

  const rawDispatch = getSafeProp(raw, 'dispatch')
  const dispatch = rawDispatch !== undefined ? parseRoleDispatchMetadata(rawDispatch) : undefined

  const rawPromptOverlays = getSafeProp(raw, 'promptOverlays')
  const promptOverlays =
    rawPromptOverlays !== undefined ? parsePromptOverlaysRecord(rawPromptOverlays) : undefined

  const rawPromptAppend = getSafeProp(raw, 'promptAppend')
  let promptAppend: string | undefined
  if (rawPromptAppend !== undefined) {
    if (typeof rawPromptAppend !== 'string') {
      throw new Error('Invalid role promptAppend: expected a string')
    }
    const clean = rawPromptAppend.replace(/^\n+/, '').replace(/\n+$/, '')
    if (clean.length > 0) {
      promptAppend = clean
    }
  }

  return {
    schemaVersion: 1,
    id,
    extendsBuiltin: true,
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(permissions !== undefined ? { permissions } : {}),
    ...(delegation !== undefined ? { delegation } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(dispatch !== undefined ? { dispatch } : {}),
    ...(promptOverlays !== undefined ? { promptOverlays } : {}),
    ...(promptAppend !== undefined ? { promptAppend } : {}),
  }
}

/**
 * Strictly validate and normalize an arbitrary value into a canonical `MetisRoleSpec`.
 * Throws a descriptive `Error` on any invalid schema, capability, effect, sandbox, or role ID.
 * Strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 */
export function parseMetisRoleSpec(raw: unknown): MetisRoleSpec {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid role spec: expected an object')
  }

  const schemaVersion = getSafeProp(raw, 'schemaVersion')
  if (schemaVersion !== 1) {
    throw new Error(`Invalid role schemaVersion: expected 1, got ${JSON.stringify(schemaVersion)}`)
  }

  const id = getSafeProp(raw, 'id')
  if (typeof id !== 'string' || !isValidRoleId(id)) {
    throw new Error(
      `Invalid role id: ${JSON.stringify(id)} must match /^[a-z0-9][a-z0-9_-]{0,47}$/`,
    )
  }

  const name = getSafeProp(raw, 'name')
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('Invalid role name: expected a non-empty string')
  }

  const description = getSafeProp(raw, 'description')
  if (typeof description !== 'string') {
    throw new Error('Invalid role description: expected a string')
  }

  const rawSource = getSafeProp(raw, 'source')
  let source: 'builtin' | 'user' | undefined
  if (rawSource !== undefined) {
    if (rawSource !== 'builtin' && rawSource !== 'user') {
      throw new Error('Invalid role source: expected "builtin" or "user"')
    }
    source = rawSource
  }

  const rawIsDefault = getSafeProp(raw, 'isDefault')
  let isDefault: true | undefined
  if (rawIsDefault !== undefined) {
    if (typeof rawIsDefault !== 'boolean') {
      throw new Error('Invalid role isDefault: expected a boolean')
    }
    if (rawIsDefault) {
      isDefault = true
    }
  }

  const rawOverridesBuiltin = getSafeProp(raw, 'overridesBuiltin')
  let overridesBuiltin: true | undefined
  if (rawOverridesBuiltin !== undefined) {
    if (typeof rawOverridesBuiltin !== 'boolean') {
      throw new Error('Invalid role overridesBuiltin: expected a boolean')
    }
    if (rawOverridesBuiltin) {
      overridesBuiltin = true
    }
  }

  const rawOverrideMode = getSafeProp(raw, 'overrideMode')
  let overrideMode: 'patch' | 'full' | undefined
  if (rawOverrideMode !== undefined) {
    if (rawOverrideMode !== 'patch' && rawOverrideMode !== 'full') {
      throw new Error('Invalid role overrideMode: expected "patch" or "full"')
    }
    overrideMode = rawOverrideMode
  }

  const rawExtendsBuiltin = getSafeProp(raw, 'extendsBuiltin')
  let extendsBuiltin: true | undefined
  if (rawExtendsBuiltin !== undefined) {
    if (typeof rawExtendsBuiltin !== 'boolean') {
      throw new Error('Invalid role extendsBuiltin: expected a boolean')
    }
    if (rawExtendsBuiltin) {
      extendsBuiltin = true
    }
  }

  const rawPromptAppend = getSafeProp(raw, 'promptAppend')
  let promptAppend: string | undefined
  if (rawPromptAppend !== undefined) {
    if (typeof rawPromptAppend !== 'string') {
      throw new Error('Invalid role promptAppend: expected a string')
    }
    const clean = rawPromptAppend.replace(/^\n+/, '').replace(/\n+$/, '')
    if (clean.length > 0) {
      promptAppend = clean
    }
  }

  const rawCapabilities = getSafeProp(raw, 'capabilities')
  if (!Array.isArray(rawCapabilities)) {
    throw new Error('Invalid role capabilities: expected an array of capability IDs')
  }
  const capabilities: MetisCapabilityId[] = []
  for (let i = 0; i < rawCapabilities.length; i += 1) {
    const cap = rawCapabilities[i]
    if (typeof cap !== 'string' || !isValidMetisCapabilityId(cap)) {
      throw new Error(
        `Invalid role capabilities[${i}]: ${JSON.stringify(cap)} is not a valid capability ID`,
      )
    }
    capabilities.push(cap)
  }

  const permissions = parseRolePermissions(getSafeProp(raw, 'permissions'))

  const rawDelegation = getSafeProp(raw, 'delegation')
  const delegation = rawDelegation !== undefined ? parseRoleDelegation(rawDelegation) : undefined

  const rawRuntime = getSafeProp(raw, 'runtime')
  const runtime = rawRuntime !== undefined ? parseRoleRuntimeHints(rawRuntime) : undefined

  const rawDispatch = getSafeProp(raw, 'dispatch')
  const dispatch = rawDispatch !== undefined ? parseRoleDispatchMetadata(rawDispatch) : undefined

  const rawPromptOverlays = getSafeProp(raw, 'promptOverlays')
  const promptOverlays =
    rawPromptOverlays !== undefined ? parsePromptOverlaysRecord(rawPromptOverlays) : undefined

  const prompt = getSafeProp(raw, 'prompt')
  if (typeof prompt !== 'string') {
    throw new Error('Invalid role prompt: expected a string')
  }

  return {
    schemaVersion: 1,
    id,
    name,
    description,
    ...(source !== undefined ? { source } : {}),
    ...(isDefault ? { isDefault: true } : {}),
    ...(overridesBuiltin ? { overridesBuiltin: true } : {}),
    ...(overrideMode !== undefined ? { overrideMode } : {}),
    ...(extendsBuiltin ? { extendsBuiltin: true } : {}),
    ...(promptAppend !== undefined ? { promptAppend } : {}),
    capabilities,
    permissions,
    ...(delegation !== undefined ? { delegation } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(dispatch !== undefined ? { dispatch } : {}),
    ...(promptOverlays !== undefined ? { promptOverlays } : {}),
    prompt,
  }
}

/**
 * Merge an incremental `MetisRoleOverridePatch` onto its matching built-in
 * `MetisRoleSpec`. The built-in base `prompt` always flows through automatically,
 * while `patch.promptAppend` is carried as an additive prompt suffix.
 */
export function mergeRoleOverridePatch(
  builtin: MetisRoleSpec,
  patch: MetisRoleOverridePatch,
): MetisRoleSpec {
  const validPatch = parseMetisRoleOverridePatch(patch)

  let mergedDefaults: Record<string, MetisPermissionEffect> | undefined
  if (builtin.permissions.defaults !== undefined || validPatch.permissions?.defaults !== undefined) {
    mergedDefaults = {}
    if (builtin.permissions.defaults) {
      for (const [k, v] of Object.entries(builtin.permissions.defaults)) {
        if (v !== undefined) setSafeProperty(mergedDefaults, k, v)
      }
    }
    if (validPatch.permissions?.defaults) {
      for (const [k, v] of Object.entries(validPatch.permissions.defaults)) {
        if (v === null) {
          delete mergedDefaults[k]
        } else if (v !== undefined) {
          setSafeProperty(mergedDefaults, k, v)
        }
      }
    }
  }

  const mergedPermissions: MetisRolePermissions = {
    sandbox: validPatch.permissions?.sandbox ?? builtin.permissions.sandbox,
    ...((validPatch.permissions?.onAsk ?? builtin.permissions.onAsk) !== undefined
      ? { onAsk: validPatch.permissions?.onAsk ?? builtin.permissions.onAsk }
      : {}),
    ...(mergedDefaults !== undefined ? { defaults: mergedDefaults } : {}),
    ...((validPatch.permissions?.rules ?? builtin.permissions.rules) !== undefined
      ? { rules: validPatch.permissions?.rules ?? builtin.permissions.rules }
      : {}),
  }

  let mergedDelegation: MetisRoleDelegation | undefined = builtin.delegation
  if (validPatch.delegation !== undefined) {
    const baseDel = builtin.delegation ?? { allow: [] }
    const allow = validPatch.delegation.allow ?? baseDel.allow
    const maxDepth = validPatch.delegation.maxDepth ?? baseDel.maxDepth
    const allowedSubagents =
      validPatch.delegation.allowedSubagents !== undefined
        ? validPatch.delegation.allowedSubagents
        : validPatch.delegation.allow !== undefined
          ? undefined
          : baseDel.allowedSubagents
    const maxChildren = validPatch.delegation.maxChildren ?? baseDel.maxChildren
    const interaction = validPatch.delegation.interaction ?? baseDel.interaction
    const crossWorkspace = validPatch.delegation.crossWorkspace ?? baseDel.crossWorkspace
    mergedDelegation = {
      allow,
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(allowedSubagents !== undefined ? { allowedSubagents } : {}),
      ...(maxChildren !== undefined ? { maxChildren } : {}),
      ...(interaction !== undefined ? { interaction } : {}),
      ...(crossWorkspace !== undefined ? { crossWorkspace } : {}),
    }
  }

  let mergedRuntime: MetisRoleRuntimeHints | undefined = builtin.runtime
  if (validPatch.runtime !== undefined) {
    const combined: Record<string, unknown> = { ...(builtin.runtime ?? {}) }
    for (const [k, v] of Object.entries(validPatch.runtime)) {
      if (v !== undefined) {
        setSafeProperty(combined, k, v)
      }
    }
    mergedRuntime = parseRoleRuntimeHints(combined)
  }

  let mergedDispatch: MetisRoleDispatchMetadata | undefined = builtin.dispatch
  if (validPatch.dispatch !== undefined) {
    const combined: Record<string, unknown> = { ...(builtin.dispatch ?? {}) }
    for (const [k, v] of Object.entries(validPatch.dispatch)) {
      if (v !== undefined) {
        setSafeProperty(combined, k, v)
      }
    }
    mergedDispatch = parseRoleDispatchMetadata(combined)
  }

  let mergedPromptOverlays: Record<string, string> | undefined = builtin.promptOverlays
    ? { ...builtin.promptOverlays }
    : undefined
  if (validPatch.promptOverlays !== undefined) {
    mergedPromptOverlays = { ...(mergedPromptOverlays ?? {}) }
    for (const [k, v] of Object.entries(validPatch.promptOverlays)) {
      setSafeProperty(mergedPromptOverlays, k, v)
    }
  }

  return parseMetisRoleSpec({
    schemaVersion: 1,
    id: builtin.id,
    name: validPatch.name ?? builtin.name,
    description: validPatch.description ?? builtin.description,
    source: 'user',
    ...(builtin.isDefault ? { isDefault: true } : {}),
    overridesBuiltin: true,
    overrideMode: 'patch',
    extendsBuiltin: true,
    ...(validPatch.promptAppend !== undefined ? { promptAppend: validPatch.promptAppend } : {}),
    capabilities: validPatch.capabilities ?? builtin.capabilities,
    permissions: mergedPermissions,
    ...(mergedDelegation !== undefined ? { delegation: mergedDelegation } : {}),
    ...(mergedRuntime !== undefined ? { runtime: mergedRuntime } : {}),
    ...(mergedDispatch !== undefined ? { dispatch: mergedDispatch } : {}),
    ...(mergedPromptOverlays !== undefined ? { promptOverlays: mergedPromptOverlays } : {}),
    prompt: builtin.prompt,
  })
}

function stableJsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Compute a minimal incremental `MetisRoleOverridePatch` capturing only fields
 * in `edited` that differ from `builtin`. Base `prompt` is intentionally omitted
 * so built-in prompt improvements continue to apply automatically.
 */
export function diffRoleAgainstBuiltin(
  builtin: MetisRoleSpec,
  edited: MetisRoleSpec,
): MetisRoleOverridePatch {
  const valid = parseMetisRoleSpec(edited)
  const patch: Record<string, unknown> = {
    schemaVersion: 1,
    id: builtin.id,
    extendsBuiltin: true,
  }

  if (valid.name !== builtin.name) patch.name = valid.name
  if (valid.description !== builtin.description) patch.description = valid.description
  if (!stableJsonEqual(valid.capabilities, builtin.capabilities)) {
    patch.capabilities = [...valid.capabilities]
  }

  const permDiff: Record<string, unknown> = {}
  if (valid.permissions.sandbox !== builtin.permissions.sandbox) {
    permDiff.sandbox = valid.permissions.sandbox
  }
  if (valid.permissions.onAsk !== builtin.permissions.onAsk && valid.permissions.onAsk !== undefined) {
    permDiff.onAsk = valid.permissions.onAsk
  }
  const baseDefaults = builtin.permissions.defaults ?? {}
  const nextDefaults = valid.permissions.defaults ?? {}
  const defaultsDiff: Record<string, MetisPermissionEffect | null> = {}
  const allDefaultKeys = new Set([...Object.keys(baseDefaults), ...Object.keys(nextDefaults)])
  for (const key of allDefaultKeys) {
    const bVal = baseDefaults[key]
    const nVal = nextDefaults[key]
    if (bVal !== nVal) {
      setSafeProperty(defaultsDiff, key, nVal ?? null)
    }
  }
  if (Object.keys(defaultsDiff).length > 0) {
    permDiff.defaults = defaultsDiff
  }
  if (!stableJsonEqual(valid.permissions.rules ?? [], builtin.permissions.rules ?? [])) {
    permDiff.rules = valid.permissions.rules ?? []
  }
  if (Object.keys(permDiff).length > 0) {
    patch.permissions = permDiff
  }

  const delDiff: Record<string, unknown> = {}
  const baseDel = builtin.delegation
  const nextDel = valid.delegation
  if (nextDel !== undefined) {
    if (!stableJsonEqual(nextDel.allow, baseDel?.allow ?? [])) {
      delDiff.allow = [...nextDel.allow]
    }
    if (nextDel.maxDepth !== baseDel?.maxDepth && nextDel.maxDepth !== undefined) {
      delDiff.maxDepth = nextDel.maxDepth
    }
    if (nextDel.maxChildren !== baseDel?.maxChildren && nextDel.maxChildren !== undefined) {
      delDiff.maxChildren = nextDel.maxChildren
    }
    if (nextDel.interaction !== baseDel?.interaction && nextDel.interaction !== undefined) {
      delDiff.interaction = nextDel.interaction
    }
    if (
      nextDel.crossWorkspace !== baseDel?.crossWorkspace &&
      nextDel.crossWorkspace !== undefined
    ) {
      delDiff.crossWorkspace = nextDel.crossWorkspace
    }
  }
  if (Object.keys(delDiff).length > 0) {
    patch.delegation = delDiff
  }

  const rtDiff: Record<string, unknown> = {}
  const baseRt = builtin.runtime ?? {}
  const nextRt = valid.runtime ?? {}
  for (const key of [
    'engineAffinity',
    'preferredModel',
    'effort',
    'excludeEngineDefaults',
    'workRole',
  ] as const) {
    const bVal = baseRt[key]
    const nVal = nextRt[key]
    const normBase = bVal === undefined ? null : bVal
    const normNext = nVal === undefined ? null : nVal
    if (normBase !== normNext) {
      rtDiff[key] = nVal === undefined ? null : nVal
    }
  }
  if (Object.keys(rtDiff).length > 0) {
    patch.runtime = rtDiff
  }

  const dispDiff: Record<string, unknown> = {}
  const baseDisp = builtin.dispatch ?? {}
  const nextDisp = valid.dispatch ?? {}
  for (const key of [
    'archetype',
    'category',
    'costTier',
    'delegatable',
    'useWhen',
    'avoidWhen',
    'recommendedSkills',
    'outputContract',
  ] as const) {
    if (!stableJsonEqual(nextDisp[key], baseDisp[key]) && nextDisp[key] !== undefined) {
      dispDiff[key] = nextDisp[key]
    }
  }
  if (Object.keys(dispDiff).length > 0) {
    patch.dispatch = dispDiff
  }

  if (
    valid.promptOverlays !== undefined &&
    !stableJsonEqual(valid.promptOverlays, builtin.promptOverlays ?? {})
  ) {
    patch.promptOverlays = valid.promptOverlays
  }

  if (valid.promptAppend !== undefined && valid.promptAppend.trim().length > 0) {
    patch.promptAppend = valid.promptAppend.trim()
  }

  return parseMetisRoleOverridePatch(patch)
}

/**
 * Strictly validate and normalize an arbitrary value into a `MetisGlobalPermissionBaseline`.
 */
export function parseMetisGlobalPermissionBaseline(raw: unknown): MetisGlobalPermissionBaseline {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid global permission baseline: expected an object')
  }

  const schemaVersion = getSafeProp(raw, 'schemaVersion')
  if (schemaVersion !== 1) {
    throw new Error(
      `Invalid global permission baseline schemaVersion: expected 1, got ${JSON.stringify(schemaVersion)}`,
    )
  }

  const rawRules = getSafeProp(raw, 'rules')
  if (!Array.isArray(rawRules)) {
    throw new Error('Invalid global permission baseline rules: expected an array')
  }

  const rules = rawRules.map((item, idx) => parsePermissionRule(item, `baseline.rules[${idx}]`))
  return {
    schemaVersion: 1,
    rules,
  }
}

/**
 * Strictly validate and normalize an arbitrary value into a `MetisSessionGrant`.
 */
export function parseMetisSessionGrant(raw: unknown): MetisSessionGrant {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid session grant: expected an object')
  }

  const id = getSafeProp(raw, 'id')
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error('Invalid session grant id: expected a non-empty string')
  }

  const rawCapability = getSafeProp(raw, 'capability')
  if (typeof rawCapability !== 'string' || !isValidMetisCapabilityId(rawCapability)) {
    throw new Error(
      `Invalid session grant capability: ${JSON.stringify(rawCapability)} is not a valid capability ID`,
    )
  }

  const scopeKey = getSafeProp(raw, 'scopeKey')
  if (typeof scopeKey !== 'string' || scopeKey.trim().length === 0) {
    throw new Error('Invalid session grant scopeKey: expected a non-empty string')
  }

  const label = getSafeProp(raw, 'label')
  if (typeof label !== 'string' || label.trim().length === 0) {
    throw new Error('Invalid session grant label: expected a non-empty string')
  }

  const rawMatch = getSafeProp(raw, 'match')
  const match =
    rawMatch !== undefined ? parsePermissionRuleMatch(rawMatch, 'sessionGrant.match') : undefined

  const createdAt = getSafeProp(raw, 'createdAt')
  if (typeof createdAt !== 'string' || createdAt.trim().length === 0) {
    throw new Error('Invalid session grant createdAt: expected a non-empty string')
  }

  return {
    id,
    capability: rawCapability,
    scopeKey,
    label,
    ...(match !== undefined ? { match } : {}),
    createdAt,
  }
}

// ---------------------------------------------------------------------------
// Zero-Dep Deterministic YAML-Subset Frontmatter Parser & Serializer
// ---------------------------------------------------------------------------

interface YamlRawLine {
  readonly lineNo: number
  readonly raw: string
  readonly indent: number
  readonly trimmed: string
}

const NUMBER_SCALAR_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
const BLOCK_SCALAR_HEADER_RE = /^([|>])([+-])?$/

function stripInlineYamlComment(text: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inDouble) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 1
        } else {
          inSingle = false
        }
      }
      continue
    }
    if (ch === '"') {
      inDouble = true
    } else if (ch === "'") {
      inSingle = true
    } else if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i).trimEnd()
    }
  }
  return text.trimEnd()
}

function unescapeDoubleQuoted(rawInner: string, lineNo: number): string {
  let out = ''
  for (let i = 0; i < rawInner.length; i += 1) {
    const ch = rawInner[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    i += 1
    if (i >= rawInner.length) {
      throw new Error(`Invalid YAML at line ${lineNo}: trailing backslash in double-quoted string`)
    }
    const esc = rawInner[i]
    switch (esc) {
      case '"':
        out += '"'
        break
      case '\\':
        out += '\\'
        break
      case '/':
        out += '/'
        break
      case 'n':
        out += '\n'
        break
      case 'r':
        out += '\r'
        break
      case 't':
        out += '\t'
        break
      case 'b':
        out += '\b'
        break
      case 'f':
        out += '\f'
        break
      case '0':
        out += '\u0000'
        break
      case 'u': {
        const hex = rawInner.slice(i + 1, i + 5)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new Error(`Invalid YAML at line ${lineNo}: invalid \\u escape`)
        }
        out += String.fromCharCode(parseInt(hex, 16))
        i += 4
        break
      }
      default:
        out += esc
        break
    }
  }
  return out
}

function parseUnquotedScalar(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (NUMBER_SCALAR_RE.test(trimmed)) {
    const num = Number(trimmed)
    if (Number.isFinite(num)) return num
  }
  return trimmed
}

function parseFlowValue(source: string, lineNo: number): unknown {
  let pos = 0

  function skipWs(): void {
    while (pos < source.length) {
      const ch = source[pos]
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        pos += 1
      } else {
        break
      }
    }
  }

  function readQuoted(quote: '"' | "'"): string {
    pos += 1 // skip opening quote
    if (quote === "'") {
      let out = ''
      while (pos < source.length) {
        const ch = source[pos]
        if (ch === "'") {
          if (source[pos + 1] === "'") {
            out += "'"
            pos += 2
          } else {
            pos += 1
            return out
          }
        } else {
          out += ch
          pos += 1
        }
      }
      throw new Error(`Invalid YAML at line ${lineNo}: unterminated single-quoted string`)
    }

    let rawInner = ''
    while (pos < source.length) {
      const ch = source[pos]
      if (ch === '\\') {
        if (pos + 1 >= source.length) {
          throw new Error(`Invalid YAML at line ${lineNo}: unterminated escape in string`)
        }
        rawInner += ch + (source[pos + 1] ?? '')
        pos += 2
      } else if (ch === '"') {
        pos += 1
        return unescapeDoubleQuoted(rawInner, lineNo)
      } else {
        rawInner += ch
        pos += 1
      }
    }
    throw new Error(`Invalid YAML at line ${lineNo}: unterminated double-quoted string`)
  }

  function readArray(): unknown[] {
    pos += 1 // skip '['
    const arr: unknown[] = []
    skipWs()
    if (source[pos] === ']') {
      pos += 1
      return arr
    }
    while (pos < source.length) {
      skipWs()
      if (source[pos] === ']') {
        pos += 1
        return arr
      }
      arr.push(readNode(true))
      skipWs()
      if (source[pos] === ',') {
        pos += 1
        continue
      }
      if (source[pos] === ']') {
        pos += 1
        return arr
      }
      throw new Error(`Invalid YAML at line ${lineNo}: expected "," or "]" in inline array`)
    }
    throw new Error(`Invalid YAML at line ${lineNo}: unterminated inline array`)
  }

  function readFlowKey(): string {
    skipWs()
    const ch = source[pos]
    if (ch === '"' || ch === "'") {
      const key = readQuoted(ch)
      skipWs()
      if (source[pos] !== ':') {
        throw new Error(`Invalid YAML at line ${lineNo}: expected ":" after quoted key`)
      }
      pos += 1
      return key
    }

    // Scan unquoted key up to ":" followed by whitespace/delimiter; fallback to first ":"
    const start = pos
    let firstColon = -1
    let wsColon = -1
    while (pos < source.length) {
      const c = source[pos]
      if (c === ',' || c === '}' || c === ']' || c === '{' || c === '[') break
      if (c === ':') {
        if (firstColon === -1) firstColon = pos
        const next = source[pos + 1]
        if (
          next === undefined ||
          next === ' ' ||
          next === '\t' ||
          next === '\n' ||
          next === '\r' ||
          next === ',' ||
          next === '}'
        ) {
          wsColon = pos
          break
        }
      }
      pos += 1
    }
    const colonPos = wsColon !== -1 ? wsColon : firstColon
    if (colonPos === -1) {
      throw new Error(`Invalid YAML at line ${lineNo}: expected ":" in inline object`)
    }
    const key = source.slice(start, colonPos).trim()
    if (key.length === 0) {
      throw new Error(`Invalid YAML at line ${lineNo}: empty key in inline object`)
    }
    pos = colonPos + 1
    return key
  }

  function readObject(): Record<string, unknown> {
    pos += 1 // skip '{'
    const obj: Record<string, unknown> = {}
    skipWs()
    if (source[pos] === '}') {
      pos += 1
      return obj
    }
    while (pos < source.length) {
      skipWs()
      if (source[pos] === '}') {
        pos += 1
        return obj
      }
      const key = readFlowKey()
      skipWs()
      const val =
        source[pos] === ',' || source[pos] === '}' ? null : readNode(true)
      setSafeProperty(obj, key, val)
      skipWs()
      if (source[pos] === ',') {
        pos += 1
        continue
      }
      if (source[pos] === '}') {
        pos += 1
        return obj
      }
      throw new Error(`Invalid YAML at line ${lineNo}: expected "," or "}" in inline object`)
    }
    throw new Error(`Invalid YAML at line ${lineNo}: unterminated inline object`)
  }

  function readNode(inCollection: boolean): unknown {
    skipWs()
    const ch = source[pos]
    if (ch === '[') return readArray()
    if (ch === '{') return readObject()
    if (ch === '"' || ch === "'") return readQuoted(ch)

    const start = pos
    if (inCollection) {
      while (pos < source.length) {
        const c = source[pos]
        if (c === ',' || c === ']' || c === '}') break
        pos += 1
      }
      return parseUnquotedScalar(source.slice(start, pos))
    }
    pos = source.length
    return parseUnquotedScalar(source.slice(start))
  }

  const result = readNode(false)
  skipWs()
  if (pos < source.length) {
    throw new Error(
      `Invalid YAML at line ${lineNo}: unexpected trailing tokens ${JSON.stringify(source.slice(pos))}`,
    )
  }
  return result
}

function splitMappingEntry(
  text: string,
  lineNo: number,
): { readonly key: string; readonly rest: string } | undefined {
  if (text.length === 0) return undefined
  const first = text[0]
  if (first === '"' || first === "'") {
    let i = 1
    let rawInner = ''
    if (first === "'") {
      let closed = false
      while (i < text.length) {
        const ch = text[i]
        if (ch === "'") {
          if (text[i + 1] === "'") {
            rawInner += "'"
            i += 2
          } else {
            i += 1
            closed = true
            break
          }
        } else {
          rawInner += ch
          i += 1
        }
      }
      if (!closed) {
        throw new Error(`Invalid YAML at line ${lineNo}: unterminated single-quoted key`)
      }
    } else {
      let closed = false
      while (i < text.length) {
        const ch = text[i]
        if (ch === '\\') {
          if (i + 1 >= text.length) {
            throw new Error(`Invalid YAML at line ${lineNo}: unterminated escape in key`)
          }
          rawInner += ch + (text[i + 1] ?? '')
          i += 2
        } else if (ch === '"') {
          i += 1
          closed = true
          break
        } else {
          rawInner += ch
          i += 1
        }
      }
      if (!closed) {
        throw new Error(`Invalid YAML at line ${lineNo}: unterminated double-quoted key`)
      }
      rawInner = unescapeDoubleQuoted(rawInner, lineNo)
    }
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1
    if (text[i] !== ':') return undefined
    const nextAfterColon = text[i + 1]
    if (nextAfterColon !== undefined && nextAfterColon !== ' ' && nextAfterColon !== '\t') {
      return undefined
    }
    return { key: rawInner, rest: text.slice(i + 1).trimStart() }
  }

  // Unquoted mapping key: find first unquoted ":" followed by space/tab or EOL
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '[' || ch === '{') return undefined
    if (ch === ':') {
      const next = text[i + 1]
      if (next === undefined || next === ' ' || next === '\t') {
        const key = text.slice(0, i).trim()
        if (key.length === 0) return undefined
        return { key, rest: text.slice(i + 1).trimStart() }
      }
    }
  }
  return undefined
}

function isSequenceItemPrefix(text: string): boolean {
  return text === '-' || text.startsWith('- ') || text.startsWith('-\t')
}

function hasUnclosedFlowBrackets(text: string): boolean {
  let inSingle = false
  let inDouble = false
  let escaped = false
  let depth = 0

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inDouble) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 1
        } else {
          inSingle = false
        }
      }
      continue
    }
    if (ch === '"') {
      inDouble = true
    } else if (ch === "'") {
      inSingle = true
    } else if (ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ']' || ch === '}') {
      depth -= 1
    }
  }
  return depth > 0
}

function parseYamlSubset(yamlText: string, baseLineNo = 1): Record<string, unknown> {
  const rawSplit = yamlText.split('\n')
  const allLines: YamlRawLine[] = []

  for (let i = 0; i < rawSplit.length; i += 1) {
    const raw = rawSplit[i] ?? ''
    const lineNo = baseLineNo + i
    let indent = 0
    while (indent < raw.length && raw[indent] === ' ') indent += 1
    if (raw[indent] === '\t') {
      throw new Error(`Invalid YAML at line ${lineNo}: tabs are not allowed for indentation`)
    }
    const trimmed = raw.slice(indent)
    allLines.push({ lineNo, raw, indent, trimmed })
  }

  let idx = 0

  function skipBlankAndComments(): void {
    while (idx < allLines.length) {
      const line = allLines[idx]
      if (!line) break
      const t = line.trimmed.trim()
      if (t.length === 0 || t.startsWith('#')) {
        idx += 1
      } else {
        break
      }
    }
  }

  function peekSignificant(): YamlRawLine | undefined {
    skipBlankAndComments()
    return allLines[idx]
  }

  function parseBlockScalar(header: string, parentIndent: number): string {
    const match = BLOCK_SCALAR_HEADER_RE.exec(header)
    if (!match) {
      throw new Error(`Invalid YAML block scalar header: ${header}`)
    }
    const style = match[1] as '|' | '>'
    const chomp = match[2] ?? ''

    const collected: string[] = []
    let blockIndent = -1

    while (idx < allLines.length) {
      const line = allLines[idx]
      if (!line) break
      if (line.trimmed.trim().length === 0) {
        collected.push('')
        idx += 1
        continue
      }
      if (blockIndent === -1) {
        if (line.indent <= parentIndent) break
        blockIndent = line.indent
      }
      if (line.indent < blockIndent) break
      collected.push(line.raw.slice(blockIndent))
      idx += 1
    }

    let trailingBlanks = 0
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop()
      trailingBlanks += 1
    }

    let text: string
    if (style === '|') {
      text = collected.join('\n')
    } else {
      let out = ''
      for (let i = 0; i < collected.length; i += 1) {
        const cur = collected[i] ?? ''
        if (i === 0) {
          out = cur
        } else if (cur === '' || collected[i - 1] === '') {
          out += `\n${cur}`
        } else {
          out += ` ${cur}`
        }
      }
      text = out
    }

    if (chomp === '-') {
      return text
    }
    if (chomp === '+') {
      return text + '\n'.repeat(trailingBlanks + (text.length > 0 ? 1 : 0))
    }
    return text.length > 0 ? `${text}\n` : ''
  }

  function collectInlineValue(initialValue: string, startLineNo: number): unknown {
    let combined = stripInlineYamlComment(initialValue)
    while (hasUnclosedFlowBrackets(combined)) {
      const next = peekSignificant()
      if (!next) {
        throw new Error(`Invalid YAML at line ${startLineNo}: unclosed flow collection`)
      }
      idx += 1
      combined = `${combined} ${stripInlineYamlComment(next.trimmed)}`
    }
    return parseFlowValue(combined, startLineNo)
  }

  function parseValueAfterColon(
    rest: string,
    parentIndent: number,
    lineNo: number,
  ): unknown {
    const cleanRest = stripInlineYamlComment(rest)
    if (cleanRest.length > 0) {
      if (BLOCK_SCALAR_HEADER_RE.test(cleanRest)) {
        return parseBlockScalar(cleanRest, parentIndent)
      }
      return collectInlineValue(rest, lineNo)
    }

    const next = peekSignificant()
    if (!next) return null
    if (next.indent > parentIndent) {
      return parseNode(next.indent)
    }
    if (next.indent === parentIndent && isSequenceItemPrefix(next.trimmed)) {
      return parseSequence(next.indent)
    }
    return null
  }

  function parseMapping(
    expectedIndent: number,
    firstVirtual?: { readonly text: string; readonly lineNo: number },
  ): Record<string, unknown> {
    const obj: Record<string, unknown> = {}

    if (firstVirtual) {
      const entry = splitMappingEntry(firstVirtual.text, firstVirtual.lineNo)
      if (!entry) {
        throw new Error(`Invalid YAML at line ${firstVirtual.lineNo}: expected mapping entry`)
      }
      const val = parseValueAfterColon(entry.rest, expectedIndent, firstVirtual.lineNo)
      setSafeProperty(obj, entry.key, val)
    }

    while (true) {
      const line = peekSignificant()
      if (!line || line.indent < expectedIndent) break
      if (line.indent > expectedIndent) {
        throw new Error(
          `Invalid YAML at line ${line.lineNo}: unexpected indentation (got ${line.indent}, expected ${expectedIndent})`,
        )
      }
      if (isSequenceItemPrefix(line.trimmed)) break
      const entry = splitMappingEntry(line.trimmed, line.lineNo)
      if (!entry) {
        throw new Error(`Invalid YAML at line ${line.lineNo}: expected "key: value" mapping entry`)
      }
      idx += 1
      const val = parseValueAfterColon(entry.rest, expectedIndent, line.lineNo)
      setSafeProperty(obj, entry.key, val)
    }

    return obj
  }

  function parseSequence(expectedIndent: number): unknown[] {
    const arr: unknown[] = []

    while (true) {
      const line = peekSignificant()
      if (!line || line.indent < expectedIndent) break
      if (line.indent > expectedIndent) {
        throw new Error(
          `Invalid YAML at line ${line.lineNo}: unexpected indentation in list (got ${line.indent}, expected ${expectedIndent})`,
        )
      }
      if (!isSequenceItemPrefix(line.trimmed)) break
      idx += 1

      const afterDash = line.trimmed.slice(1)
      let leadingSpaces = 0
      while (leadingSpaces < afterDash.length && afterDash[leadingSpaces] === ' ') {
        leadingSpaces += 1
      }
      const itemText = afterDash.slice(leadingSpaces)
      const cleanItem = stripInlineYamlComment(itemText)

      if (cleanItem.length === 0) {
        const next = peekSignificant()
        if (next && next.indent > expectedIndent) {
          arr.push(parseNode(next.indent))
        } else {
          arr.push(null)
        }
        continue
      }

      const contentIndent = expectedIndent + 1 + leadingSpaces

      if (BLOCK_SCALAR_HEADER_RE.test(cleanItem)) {
        arr.push(parseBlockScalar(cleanItem, expectedIndent))
        continue
      }

      if (isSequenceItemPrefix(itemText)) {
        // Nested compact sequence item (`- - a`)
        const nested: unknown[] = []
        const innerRest = itemText.slice(1).trimStart()
        nested.push(collectInlineValue(innerRest, line.lineNo))
        const next = peekSignificant()
        if (next && next.indent === contentIndent && isSequenceItemPrefix(next.trimmed)) {
          nested.push(...parseSequence(contentIndent))
        }
        arr.push(nested)
        continue
      }

      if (
        !cleanItem.startsWith('{') &&
        !cleanItem.startsWith('[') &&
        splitMappingEntry(itemText, line.lineNo) !== undefined
      ) {
        arr.push(parseMapping(contentIndent, { text: itemText, lineNo: line.lineNo }))
        continue
      }

      arr.push(collectInlineValue(itemText, line.lineNo))
    }

    return arr
  }

  function parseNode(expectedIndent: number): unknown {
    const line = peekSignificant()
    if (!line) return null
    if (isSequenceItemPrefix(line.trimmed)) {
      return parseSequence(expectedIndent)
    }
    if (splitMappingEntry(line.trimmed, line.lineNo) !== undefined) {
      return parseMapping(expectedIndent)
    }
    idx += 1
    return collectInlineValue(line.trimmed, line.lineNo)
  }

  const first = peekSignificant()
  if (!first) return {}
  if (first.indent !== 0) {
    throw new Error(`Invalid YAML at line ${first.lineNo}: top-level keys must start at column 0`)
  }
  if (isSequenceItemPrefix(first.trimmed)) {
    throw new Error(`Invalid YAML at line ${first.lineNo}: frontmatter root must be a mapping`)
  }
  return parseMapping(0)
}

function parseRawRoleFrontmatter(
  markdown: string,
  fallbackId?: string,
): { readonly frontmatter: Record<string, unknown>; readonly body: string } {
  if (typeof markdown !== 'string') {
    throw new Error('Invalid role markdown: expected a string')
  }
  const normalized = (markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown).replace(
    /\r\n/g,
    '\n',
  )
  const lines = normalized.split('\n')
  if ((lines[0] ?? '').trim() !== '---') {
    throw new Error('Invalid role markdown: missing opening "---" YAML frontmatter delimiter')
  }

  let closingIdx = -1
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? '').trim()
    if (trimmed === '---' || trimmed === '...') {
      closingIdx = i
      break
    }
  }
  if (closingIdx === -1) {
    throw new Error('Invalid role markdown: missing closing "---" YAML frontmatter delimiter')
  }

  const frontmatterText = lines.slice(1, closingIdx).join('\n')
  const rawBody = lines.slice(closingIdx + 1).join('\n')
  const body = rawBody.replace(/^\n+/, '').replace(/\n+$/, '')

  const frontmatter = parseYamlSubset(frontmatterText, 2)
  const merged: Record<string, unknown> = {}
  for (const [k, v] of getSafeOwnEntries(frontmatter)) {
    setSafeProperty(merged, k, v)
  }
  if (getSafeProp(merged, 'schemaVersion') === undefined) {
    setSafeProperty(merged, 'schemaVersion', 1)
  }
  if (getSafeProp(merged, 'id') === undefined && fallbackId !== undefined) {
    setSafeProperty(merged, 'id', fallbackId)
  }
  return { frontmatter: merged, body }
}

/**
 * Parse a Metis Role Markdown document into either a full `MetisRoleSpec`
 * (`kind: 'full'`) or an incremental built-in override patch (`kind: 'patch'`
 * when `extendsBuiltin: true` is declared in frontmatter).
 */
export function parseRoleDocument(markdown: string, fallbackId?: string): ParsedMetisRoleDocument {
  const { frontmatter, body } = parseRawRoleFrontmatter(markdown, fallbackId)
  if (getSafeProp(frontmatter, 'extendsBuiltin') === true) {
    if (body.length > 0 && getSafeProp(frontmatter, 'promptAppend') === undefined) {
      setSafeProperty(frontmatter, 'promptAppend', body)
    }
    return {
      kind: 'patch',
      patch: parseMetisRoleOverridePatch(frontmatter),
    }
  }
  setSafeProperty(frontmatter, 'prompt', body)
  return {
    kind: 'full',
    spec: parseMetisRoleSpec(frontmatter),
  }
}

/**
 * Parse a Metis Role Markdown document (YAML-subset frontmatter delimited by `---`
 * plus Markdown prompt body) into a validated `MetisRoleSpec`.
 */
export function parseRoleMarkdown(markdown: string, fallbackId?: string): MetisRoleSpec {
  const { frontmatter, body } = parseRawRoleFrontmatter(markdown, fallbackId)
  setSafeProperty(frontmatter, 'prompt', body)
  return parseMetisRoleSpec(frontmatter)
}

const YAML_UNQUOTED_SAFE_RE = /^[A-Za-z0-9_][A-Za-z0-9._/+-]*(?: [A-Za-z0-9._/+-]+)*$/
const YAML_RESERVED_WORDS: ReadonlySet<string> = new Set([
  'true',
  'false',
  'null',
  '~',
  'yes',
  'no',
  'on',
  'off',
])

function formatYamlString(value: string): string {
  if (
    value.length === 0 ||
    value.trim() !== value ||
    YAML_RESERVED_WORDS.has(value.toLowerCase()) ||
    NUMBER_SCALAR_RE.test(value) ||
    !YAML_UNQUOTED_SAFE_RE.test(value)
  ) {
    return JSON.stringify(value)
  }
  return value
}

function formatYamlKey(key: string): string {
  if (/^[A-Za-z0-9_.-]+$/.test(key) && !YAML_RESERVED_WORDS.has(key.toLowerCase())) {
    return key
  }
  return JSON.stringify(key)
}

function formatYamlScalar(value: string | number | boolean | null): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  return formatYamlString(value)
}

function pushStringArrayField(
  lines: string[],
  indent: string,
  key: string,
  values: readonly string[],
): void {
  if (values.length === 0) {
    lines.push(`${indent}${key}: []`)
    return
  }
  lines.push(`${indent}${key}:`)
  for (const item of values) {
    lines.push(`${indent}  - ${formatYamlString(item)}`)
  }
}

function pushRuleMatch(lines: string[], indent: string, match: MetisPermissionRuleMatch): void {
  const entries: Array<() => void> = []
  if (match.scope !== undefined) {
    entries.push(() => lines.push(`${indent}scope: ${formatYamlString(match.scope!)}`))
  }
  if (match.paths !== undefined) {
    entries.push(() => pushStringArrayField(lines, indent, 'paths', match.paths!))
  }
  if (match.excludePaths !== undefined) {
    entries.push(() => pushStringArrayField(lines, indent, 'excludePaths', match.excludePaths!))
  }
  if (match.commands !== undefined) {
    entries.push(() => pushStringArrayField(lines, indent, 'commands', match.commands!))
  }
  if (match.network !== undefined) {
    entries.push(() => lines.push(`${indent}network: ${formatYamlString(match.network!)}`))
  }
  if (match.background !== undefined) {
    entries.push(() => lines.push(`${indent}background: ${formatYamlScalar(match.background!)}`))
  }
  if (match.maxTimeoutMs !== undefined) {
    entries.push(() =>
      lines.push(`${indent}maxTimeoutMs: ${formatYamlScalar(match.maxTimeoutMs!)}`),
    )
  }
  if (match.domains !== undefined) {
    entries.push(() => pushStringArrayField(lines, indent, 'domains', match.domains!))
  }
  if (match.mcpServers !== undefined) {
    entries.push(() => pushStringArrayField(lines, indent, 'mcpServers', match.mcpServers!))
  }
  if (match.mcpTools !== undefined) {
    entries.push(() => pushStringArrayField(lines, indent, 'mcpTools', match.mcpTools!))
  }
  if (match.readOnlyHint !== undefined) {
    entries.push(() =>
      lines.push(`${indent}readOnlyHint: ${formatYamlScalar(match.readOnlyHint!)}`),
    )
  }
  if (match.destructiveHint !== undefined) {
    entries.push(() =>
      lines.push(`${indent}destructiveHint: ${formatYamlScalar(match.destructiveHint!)}`),
    )
  }
  if (match.roles !== undefined) {
    entries.push(() => pushStringArrayField(lines, indent, 'roles', match.roles!))
  }
  if (match.workOps !== undefined) {
    entries.push(() => pushStringArrayField(lines, indent, 'workOps', match.workOps!))
  }
  if (match.configOps !== undefined) {
    entries.push(() => pushStringArrayField(lines, indent, 'configOps', match.configOps!))
  }
  for (const fn of entries) fn()
}

function hasRuleMatchFields(match: MetisPermissionRuleMatch): boolean {
  return Object.keys(match).length > 0
}

function pushRuntimeBlock(lines: string[], runtime: MetisRoleRuntimeHints): void {
  const rtLines: string[] = []
  if (runtime.engineAffinity !== undefined) {
    rtLines.push(`  engineAffinity: ${formatYamlScalar(runtime.engineAffinity)}`)
  }
  if (runtime.preferredModel !== undefined) {
    rtLines.push(`  preferredModel: ${formatYamlScalar(runtime.preferredModel)}`)
  }
  if (runtime.effort !== undefined) {
    rtLines.push(`  effort: ${formatYamlScalar(runtime.effort)}`)
  }
  if (runtime.excludeEngineDefaults !== undefined) {
    rtLines.push(`  excludeEngineDefaults: ${formatYamlScalar(runtime.excludeEngineDefaults)}`)
  }
  if (runtime.workRole !== undefined) {
    rtLines.push(`  workRole: ${formatYamlScalar(runtime.workRole)}`)
  }
  if (rtLines.length === 0) {
    lines.push('runtime: {}')
  } else {
    lines.push('runtime:')
    lines.push(...rtLines)
  }
}

function pushDispatchBlock(lines: string[], dispatch: MetisRoleDispatchMetadata): void {
  const dispLines: string[] = []
  if (dispatch.archetype !== undefined) {
    dispLines.push(`  archetype: ${formatYamlString(dispatch.archetype)}`)
  }
  if (dispatch.category !== undefined) {
    dispLines.push(`  category: ${formatYamlString(dispatch.category)}`)
  }
  if (dispatch.costTier !== undefined) {
    dispLines.push(`  costTier: ${formatYamlString(dispatch.costTier)}`)
  }
  if (dispatch.delegatable !== undefined) {
    dispLines.push(`  delegatable: ${formatYamlScalar(dispatch.delegatable)}`)
  }
  if (dispatch.useWhen !== undefined) {
    pushStringArrayField(dispLines, '  ', 'useWhen', dispatch.useWhen)
  }
  if (dispatch.avoidWhen !== undefined) {
    pushStringArrayField(dispLines, '  ', 'avoidWhen', dispatch.avoidWhen)
  }
  if (dispatch.recommendedSkills !== undefined) {
    pushStringArrayField(dispLines, '  ', 'recommendedSkills', dispatch.recommendedSkills)
  }
  if (dispatch.outputContract !== undefined) {
    dispLines.push(`  outputContract: ${formatYamlString(dispatch.outputContract)}`)
  }
  if (dispLines.length === 0) {
    lines.push('dispatch: {}')
  } else {
    lines.push('dispatch:')
    lines.push(...dispLines)
  }
}

function pushRulesArray(lines: string[], rules: readonly MetisPermissionRule[]): void {
  if (rules.length === 0) {
    lines.push('  rules: []')
    return
  }
  lines.push('  rules:')
  for (const rule of rules) {
    lines.push(`    - capability: ${formatYamlString(rule.capability)}`)
    lines.push(`      effect: ${formatYamlString(rule.effect)}`)
    if (rule.match !== undefined) {
      if (hasRuleMatchFields(rule.match)) {
        lines.push('      match:')
        pushRuleMatch(lines, '        ', rule.match)
      } else {
        lines.push('      match: {}')
      }
    }
    if (rule.reason !== undefined) {
      lines.push(`      reason: ${formatYamlString(rule.reason)}`)
    }
  }
}

/**
 * Deterministically serialize an incremental built-in role override patch
 * (`extendsBuiltin: true`) into compact YAML-frontmatter + optional Markdown
 * `promptAppend` body. Round-trips cleanly through `parseRoleDocument`.
 */
export function serializeRoleOverrideMarkdown(patch: MetisRoleOverridePatch): string {
  const valid = parseMetisRoleOverridePatch(patch)
  const lines: string[] = ['---']

  lines.push(`schemaVersion: ${valid.schemaVersion}`)
  lines.push(`id: ${formatYamlString(valid.id)}`)
  lines.push('extendsBuiltin: true')
  if (valid.name !== undefined) {
    lines.push(`name: ${formatYamlString(valid.name)}`)
  }
  if (valid.description !== undefined) {
    lines.push(`description: ${formatYamlString(valid.description)}`)
  }
  if (valid.capabilities !== undefined) {
    pushStringArrayField(lines, '', 'capabilities', valid.capabilities)
  }
  if (valid.permissions !== undefined) {
    const permLines: string[] = []
    if (valid.permissions.sandbox !== undefined) {
      permLines.push(`  sandbox: ${formatYamlString(valid.permissions.sandbox)}`)
    }
    if (valid.permissions.onAsk !== undefined) {
      permLines.push(`  onAsk: ${formatYamlString(valid.permissions.onAsk)}`)
    }
    if (valid.permissions.defaults !== undefined) {
      const entries = Object.entries(valid.permissions.defaults).filter(
        (entry): entry is [string, MetisPermissionEffect | null] => entry[1] !== undefined,
      )
      if (entries.length === 0) {
        permLines.push('  defaults: {}')
      } else {
        permLines.push('  defaults:')
        for (const [capKey, eff] of entries) {
          permLines.push(`    ${formatYamlKey(capKey)}: ${formatYamlScalar(eff)}`)
        }
      }
    }
    if (valid.permissions.rules !== undefined) {
      pushRulesArray(permLines, valid.permissions.rules)
    }
    if (permLines.length > 0) {
      lines.push('permissions:')
      lines.push(...permLines)
    }
  }
  if (valid.delegation !== undefined) {
    const delLines: string[] = []
    if (valid.delegation.allow !== undefined) {
      pushStringArrayField(delLines, '  ', 'allow', valid.delegation.allow)
    }
    if (valid.delegation.maxDepth !== undefined) {
      delLines.push(`  maxDepth: ${valid.delegation.maxDepth}`)
    }
    if (valid.delegation.allowedSubagents !== undefined) {
      pushStringArrayField(delLines, '  ', 'allowedSubagents', valid.delegation.allowedSubagents)
    }
    if (valid.delegation.maxChildren !== undefined) {
      delLines.push(`  maxChildren: ${valid.delegation.maxChildren}`)
    }
    if (valid.delegation.interaction !== undefined) {
      delLines.push(`  interaction: ${formatYamlString(valid.delegation.interaction)}`)
    }
    if (valid.delegation.crossWorkspace !== undefined) {
      delLines.push(`  crossWorkspace: ${formatYamlString(valid.delegation.crossWorkspace)}`)
    }
    if (delLines.length > 0) {
      lines.push('delegation:')
      lines.push(...delLines)
    }
  }
  if (valid.runtime !== undefined) {
    pushRuntimeBlock(lines, valid.runtime)
  }
  if (valid.dispatch !== undefined) {
    pushDispatchBlock(lines, valid.dispatch)
  }
  if (valid.promptOverlays !== undefined) {
    const overlayEntries = Object.entries(valid.promptOverlays)
    if (overlayEntries.length === 0) {
      lines.push('promptOverlays: {}')
    } else {
      lines.push('promptOverlays:')
      for (const [key, val] of overlayEntries) {
        lines.push(`  ${formatYamlKey(key)}: ${formatYamlString(val)}`)
      }
    }
  }

  lines.push('---')

  const cleanAppend = valid.promptAppend?.replace(/^\n+/, '').replace(/\n+$/, '') ?? ''
  if (cleanAppend.length === 0) {
    return `${lines.join('\n')}\n`
  }
  return `${lines.join('\n')}\n\n${cleanAppend}\n`
}

/**
 * Deterministically serialize a `MetisRoleSpec` into canonical YAML-frontmatter + Markdown format.
 * Guarantees round-trip fidelity with `parseRoleMarkdown`.
 */
export function serializeRoleMarkdown(spec: MetisRoleSpec): string {
  const valid = parseMetisRoleSpec(spec)
  const lines: string[] = ['---']

  lines.push(`schemaVersion: ${valid.schemaVersion}`)
  lines.push(`id: ${formatYamlString(valid.id)}`)
  lines.push(`name: ${formatYamlString(valid.name)}`)
  lines.push(`description: ${formatYamlString(valid.description)}`)
  if (valid.source !== undefined) {
    lines.push(`source: ${formatYamlString(valid.source)}`)
  }
  // `isDefault`, `overridesBuiltin`, and `overrideMode` are runtime registry metadata and are intentionally not persisted.
  if (valid.promptAppend !== undefined) {
    lines.push(`promptAppend: ${formatYamlString(valid.promptAppend)}`)
  }

  pushStringArrayField(lines, '', 'capabilities', valid.capabilities)

  lines.push('permissions:')
  lines.push(`  sandbox: ${formatYamlString(valid.permissions.sandbox)}`)
  if (valid.permissions.onAsk !== undefined) {
    lines.push(`  onAsk: ${formatYamlString(valid.permissions.onAsk)}`)
  }
  if (valid.permissions.defaults !== undefined) {
    const entries = Object.entries(valid.permissions.defaults).filter(
      (entry): entry is [string, MetisPermissionEffect] => entry[1] !== undefined,
    )
    if (entries.length === 0) {
      lines.push('  defaults: {}')
    } else {
      lines.push('  defaults:')
      for (const [capKey, eff] of entries) {
        lines.push(`    ${formatYamlKey(capKey)}: ${formatYamlString(eff)}`)
      }
    }
  }
  if (valid.permissions.rules !== undefined) {
    pushRulesArray(lines, valid.permissions.rules)
  }

  if (valid.delegation !== undefined) {
    lines.push('delegation:')
    pushStringArrayField(lines, '  ', 'allow', valid.delegation.allow)
    if (valid.delegation.maxDepth !== undefined) {
      lines.push(`  maxDepth: ${valid.delegation.maxDepth}`)
    }
    if (valid.delegation.allowedSubagents !== undefined) {
      pushStringArrayField(lines, '  ', 'allowedSubagents', valid.delegation.allowedSubagents)
    }
    if (valid.delegation.maxChildren !== undefined) {
      lines.push(`  maxChildren: ${valid.delegation.maxChildren}`)
    }
    if (valid.delegation.interaction !== undefined) {
      lines.push(`  interaction: ${formatYamlString(valid.delegation.interaction)}`)
    }
    if (valid.delegation.crossWorkspace !== undefined) {
      lines.push(`  crossWorkspace: ${formatYamlString(valid.delegation.crossWorkspace)}`)
    }
  }

  if (valid.runtime !== undefined) {
    pushRuntimeBlock(lines, valid.runtime)
  }

  if (valid.dispatch !== undefined) {
    pushDispatchBlock(lines, valid.dispatch)
  }

  if (valid.promptOverlays !== undefined) {
    const overlayEntries = Object.entries(valid.promptOverlays)
    if (overlayEntries.length === 0) {
      lines.push('promptOverlays: {}')
    } else {
      lines.push('promptOverlays:')
      for (const [key, val] of overlayEntries) {
        lines.push(`  ${formatYamlKey(key)}: ${formatYamlString(val)}`)
      }
    }
  }

  lines.push('---')

  const cleanPrompt = valid.prompt.replace(/^\n+/, '').replace(/\n+$/, '')
  if (cleanPrompt.length === 0) {
    return `${lines.join('\n')}\n`
  }
  return `${lines.join('\n')}\n\n${cleanPrompt}\n`
}

// ---------------------------------------------------------------------------
// Compatibility Permission Mode Mapping
// ---------------------------------------------------------------------------

/**
 * Derive a read-only compatibility `HostPermissionMode` from a `MetisRoleSpec`.
 * - `sandbox === 'read-only'` or lacking `'fs.write'` -> `'plan'`
 * - `sandbox === 'unrestricted'` and `'terminal.exec'` allowed by default -> `'full-access'`
 * - `'fs.write'` allowed by default -> `'auto-edit'`
 * - otherwise -> `'default'`
 */
export function deriveCompatPermissionModeFromRole(
  role: MetisRoleSpec,
): 'plan' | 'default' | 'auto-edit' | 'full-access' {
  if (role.permissions.sandbox === 'read-only' || !role.capabilities.includes('fs.write')) {
    return 'plan'
  }
  if (
    role.permissions.sandbox === 'unrestricted' &&
    role.capabilities.includes('terminal.exec') &&
    role.permissions.defaults?.['terminal.exec'] === 'allow'
  ) {
    return 'full-access'
  }
  if (role.permissions.defaults?.['fs.write'] === 'allow') {
    return 'auto-edit'
  }
  return 'default'
}
