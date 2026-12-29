import { ALL_MCP_VERBS, type McpVerb } from '../ports/index.ts'
import { ARTIFACT_KINDS, type ArtifactKind, EDGE_KINDS, WorkKernelError } from '../types.ts'

export const MAX_MCP_TOOLS_LIST_BYTES = 2560

export const WORK_QUERY_V2_OPS = ['show', 'list', 'frontier', 'graph'] as const
export type WorkQueryV2Op = (typeof WORK_QUERY_V2_OPS)[number]

export const WORK_RECALL_V2_OPS = ['search', 'artifact', 'events', 'run'] as const
export type WorkRecallV2Op = (typeof WORK_RECALL_V2_OPS)[number]

export const WORK_SIGNAL_V2_OPS = [
  'stage_ready',
  'needs_input',
  'propose_split',
  'report_blocker',
  'report_artifact',
  'update_spec',
] as const
export type WorkSignalV2Op = (typeof WORK_SIGNAL_V2_OPS)[number]

export const WORK_MUTATE_V2_OPS = ['create', 'update', 'transition', 'edge'] as const
export type WorkMutateV2Op = (typeof WORK_MUTATE_V2_OPS)[number]

export const WORK_MUTATE_AGENT_STATUSES = [
  'shaping',
  'plan_review',
  'ready',
  'active',
  'blocked',
  'review',
] as const
export type WorkMutateAgentStatus = (typeof WORK_MUTATE_AGENT_STATUSES)[number]

export const WORK_SIGNAL_TARGET_STAGES = ['plan_review', 'ready', 'active', 'review'] as const
export type WorkSignalTargetStage = (typeof WORK_SIGNAL_TARGET_STAGES)[number]

export const WORK_REVIEW_VERDICTS = ['approved', 'changes_requested', 'ambiguous'] as const
export type WorkReviewVerdict = (typeof WORK_REVIEW_VERDICTS)[number]

/**
 * Built-in & legacy Work MCP role preset names.
 * Note: New/custom roles do NOT need to be added to this union — pass a
 * capability-driven `WorkToolPolicySpec` or `WorkToolRoleDescriptor` to
 * `resolveWorkToolPolicy` / `getWorkMcpToolDefinitions` / `createWorkMcpServer`.
 */
export type WorkMcpRole =
  | 'orchestrator'
  | 'planner'
  | 'worker'
  | 'explorer'
  | 'reviewer'
  | 'router'
  | 'execute'
  | 'plan'
  | 'ask'
  | 'qa'
  | 'audit'
  | 'auditor'
  | 'hygiene'

export const WORK_MCP_ROLES: readonly WorkMcpRole[] = [
  'orchestrator',
  'planner',
  'worker',
  'explorer',
  'reviewer',
  'router',
  'execute',
  'plan',
  'ask',
  'qa',
  'audit',
  'auditor',
  'hygiene',
]

const WORK_MCP_ROLE_SET: ReadonlySet<string> = new Set<string>(WORK_MCP_ROLES)

export const WRITE_ENABLED_MCP_ROLES: ReadonlySet<WorkMcpRole> = new Set<WorkMcpRole>([
  'orchestrator',
  'router',
  'execute',
])

export interface McpToolDefinition {
  readonly name: McpVerb
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

/**
 * Open, capability-driven Work tool visibility and authorization policy.
 * Any built-in or user-defined role compiles into this spec so schema
 * visibility and runtime enforcement share one exact SSOT.
 */
export interface WorkToolPolicySpec {
  /** Optional diagnostic label (built-in preset or custom roleId). */
  readonly profileId?: string
  readonly canRead: boolean
  readonly canSignal: boolean
  readonly canMutate: boolean
  readonly signalOps: readonly WorkSignalV2Op[]
  readonly artifactKinds: readonly ArtifactKind[]
  readonly canWriteReviewArtifact: boolean
  readonly canUpdateSpecInShaping: boolean
  readonly allowedVerbs?: readonly McpVerb[]
}

/**
 * Declarative role descriptor allowing hosts to derive a `WorkToolPolicySpec`
 * dynamically from any role's capabilities, sandbox, and workRole metadata.
 */
export interface WorkToolRoleDescriptor {
  readonly roleId?: string | null
  readonly archetype?: string | null
  readonly workRole?: string | null
  readonly sandbox?: string | null
  readonly capabilities?: readonly string[]
  readonly canRead?: boolean
  readonly canSignal?: boolean
  readonly canMutate?: boolean
  readonly signalOps?: readonly WorkSignalV2Op[]
  readonly artifactKinds?: readonly ArtifactKind[]
  readonly canWriteReviewArtifact?: boolean
  readonly canUpdateSpecInShaping?: boolean
  readonly allowedVerbs?: readonly McpVerb[]
}

export type WorkToolPolicyInput = WorkToolPolicySpec | WorkToolRoleDescriptor | WorkMcpRole | string

const SIGNAL_V2_OP_SET: ReadonlySet<string> = new Set<string>(WORK_SIGNAL_V2_OPS)
const ARTIFACT_KIND_SET: ReadonlySet<string> = new Set<string>(ARTIFACT_KINDS)
const ALL_MCP_VERB_SET: ReadonlySet<string> = new Set<string>(ALL_MCP_VERBS)

const ORCHESTRATOR_POLICY: WorkToolPolicySpec = {
  profileId: 'orchestrator',
  canRead: true,
  canSignal: true,
  canMutate: true,
  signalOps: [
    'stage_ready',
    'needs_input',
    'propose_split',
    'report_blocker',
    'report_artifact',
    'update_spec',
  ],
  artifactKinds: ['spec', 'decision', 'proof', 'note', 'lesson', 'digest'],
  canWriteReviewArtifact: false,
  canUpdateSpecInShaping: true,
}

const PLANNER_POLICY: WorkToolPolicySpec = {
  profileId: 'planner',
  canRead: true,
  canSignal: true,
  canMutate: false,
  signalOps: ['stage_ready', 'needs_input', 'propose_split', 'report_artifact', 'update_spec'],
  artifactKinds: ['spec', 'decision', 'note', 'digest'],
  canWriteReviewArtifact: false,
  canUpdateSpecInShaping: true,
}

const WORKER_POLICY: WorkToolPolicySpec = {
  profileId: 'worker',
  canRead: true,
  canSignal: true,
  canMutate: false,
  signalOps: ['stage_ready', 'needs_input', 'report_blocker', 'report_artifact'],
  artifactKinds: ['proof', 'note', 'decision', 'lesson'],
  canWriteReviewArtifact: false,
  canUpdateSpecInShaping: false,
}

const REVIEWER_POLICY: WorkToolPolicySpec = {
  profileId: 'reviewer',
  canRead: true,
  canSignal: true,
  canMutate: false,
  signalOps: ['stage_ready', 'needs_input', 'report_artifact'],
  artifactKinds: ['review', 'proof', 'note'],
  canWriteReviewArtifact: true,
  canUpdateSpecInShaping: false,
}

const EXPLORER_POLICY: WorkToolPolicySpec = {
  profileId: 'explorer',
  canRead: true,
  canSignal: true,
  canMutate: false,
  signalOps: ['stage_ready', 'needs_input', 'report_artifact'],
  artifactKinds: ['digest', 'note', 'spec'],
  canWriteReviewArtifact: false,
  canUpdateSpecInShaping: false,
}

/** Convenient built-in role presets; custom roles are derived dynamically via `resolveWorkToolPolicy`. */
export const BUILTIN_WORK_TOOL_POLICIES: Readonly<Record<string, WorkToolPolicySpec>> = {
  orchestrator: ORCHESTRATOR_POLICY,
  execute: ORCHESTRATOR_POLICY,
  router: ORCHESTRATOR_POLICY,
  planner: PLANNER_POLICY,
  plan: PLANNER_POLICY,
  worker: WORKER_POLICY,
  reviewer: REVIEWER_POLICY,
  audit: REVIEWER_POLICY,
  auditor: REVIEWER_POLICY,
  explorer: EXPLORER_POLICY,
  ask: EXPLORER_POLICY,
  qa: EXPLORER_POLICY,
  hygiene: EXPLORER_POLICY,
}

export function assertValidWorkMcpRole(role: unknown): WorkMcpRole {
  if (typeof role === 'string' && WORK_MCP_ROLE_SET.has(role)) {
    return role as WorkMcpRole
  }
  throw new WorkKernelError(
    'ERR_INVALID_INPUT',
    `Invalid MCP role '${String(role)}'. Allowed: ${WORK_MCP_ROLES.join(', ')}`,
    { role },
  )
}

export function isReadOnlyMcpRole(role: WorkMcpRole | WorkToolPolicySpec): boolean {
  if (typeof role === 'object' && role !== null) {
    return !role.canMutate
  }
  // Explicit write-allowlist: fails CLOSED to read-only for anything outside WRITE_ENABLED_MCP_ROLES!
  return !WRITE_ENABLED_MCP_ROLES.has(role)
}

function dedupeSignalOps(raw: readonly WorkSignalV2Op[]): readonly WorkSignalV2Op[] {
  const seen = new Set<WorkSignalV2Op>()
  const out: WorkSignalV2Op[] = []
  for (const op of raw) {
    if (SIGNAL_V2_OP_SET.has(op) && !seen.has(op)) {
      seen.add(op)
      out.push(op)
    }
  }
  return out
}

function dedupeArtifactKinds(
  raw: readonly ArtifactKind[],
  canWriteReviewArtifact: boolean,
): readonly ArtifactKind[] {
  const seen = new Set<ArtifactKind>()
  const out: ArtifactKind[] = []
  for (const kind of raw) {
    if (!ARTIFACT_KIND_SET.has(kind)) continue
    if (kind === 'review' && !canWriteReviewArtifact) continue
    if (!seen.has(kind)) {
      seen.add(kind)
      out.push(kind)
    }
  }
  return out
}

function sanitizeAllowedVerbs(raw: readonly McpVerb[] | undefined): readonly McpVerb[] | undefined {
  if (raw === undefined) return undefined
  const seen = new Set<McpVerb>()
  const out: McpVerb[] = []
  for (const verb of raw) {
    if (ALL_MCP_VERB_SET.has(verb) && !seen.has(verb)) {
      seen.add(verb)
      out.push(verb)
    }
  }
  return out
}

function isFullPolicySpec(value: unknown): value is WorkToolPolicySpec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.canRead === 'boolean' &&
    typeof rec.canSignal === 'boolean' &&
    typeof rec.canMutate === 'boolean' &&
    Array.isArray(rec.signalOps) &&
    Array.isArray(rec.artifactKinds) &&
    typeof rec.canWriteReviewArtifact === 'boolean' &&
    typeof rec.canUpdateSpecInShaping === 'boolean'
  )
}

function normalizePolicySpec(spec: WorkToolPolicySpec): WorkToolPolicySpec {
  const canSignal = spec.canSignal
  const canWriteReviewArtifact = canSignal && spec.canWriteReviewArtifact
  const canUpdateSpecInShaping = canSignal && spec.canUpdateSpecInShaping
  const rawSignalOps = canSignal ? dedupeSignalOps(spec.signalOps) : []
  const signalOps = canUpdateSpecInShaping
    ? rawSignalOps
    : rawSignalOps.filter((op) => op !== 'update_spec')
  const artifactKinds =
    canSignal && signalOps.includes('report_artifact')
      ? dedupeArtifactKinds(spec.artifactKinds, canWriteReviewArtifact)
      : []
  const allowedVerbs = sanitizeAllowedVerbs(spec.allowedVerbs)

  return {
    ...(spec.profileId ? { profileId: spec.profileId } : {}),
    canRead: spec.canRead,
    canSignal: canSignal && signalOps.length > 0,
    canMutate: spec.canMutate,
    signalOps,
    artifactKinds,
    canWriteReviewArtifact,
    canUpdateSpecInShaping,
    ...(allowedVerbs !== undefined ? { allowedVerbs } : {}),
  }
}

/**
 * Resolve an open, capability-driven `WorkToolPolicySpec` from:
 * - an explicit `WorkToolPolicySpec`,
 * - a declarative `WorkToolRoleDescriptor` (`{ roleId, workRole, sandbox, capabilities, ... }`), or
 * - a built-in/legacy preset string (unknown strings fail CLOSED to read-only explorer defaults).
 */
export function resolveWorkToolPolicy(input: WorkToolPolicyInput): WorkToolPolicySpec {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (Object.prototype.hasOwnProperty.call(BUILTIN_WORK_TOOL_POLICIES, trimmed)) {
      return BUILTIN_WORK_TOOL_POLICIES[trimmed]!
    }
    // Fail-closed default for unknown role IDs: read-only explorer profile (no mutate, no review verdict, no spec update)
    return {
      ...EXPLORER_POLICY,
      profileId: trimmed || 'unknown',
    }
  }

  if (isFullPolicySpec(input)) {
    return normalizePolicySpec(input)
  }

  const desc = input as WorkToolRoleDescriptor
  const roleId = typeof desc.roleId === 'string' && desc.roleId.trim().length > 0 ? desc.roleId.trim() : undefined
  const archetypeNorm =
    typeof desc.archetype === 'string' && desc.archetype.trim().length > 0
      ? desc.archetype.trim().toLowerCase()
      : undefined
  const workRoleNorm =
    typeof desc.workRole === 'string' && desc.workRole.trim().length > 0
      ? desc.workRole.trim().toLowerCase()
      : undefined
  const sandboxNorm =
    typeof desc.sandbox === 'string' && desc.sandbox.trim().length > 0
      ? desc.sandbox.trim().toLowerCase()
      : undefined

  const preset =
    archetypeNorm && Object.prototype.hasOwnProperty.call(BUILTIN_WORK_TOOL_POLICIES, archetypeNorm)
      ? BUILTIN_WORK_TOOL_POLICIES[archetypeNorm]!
      : roleId && Object.prototype.hasOwnProperty.call(BUILTIN_WORK_TOOL_POLICIES, roleId)
        ? BUILTIN_WORK_TOOL_POLICIES[roleId]!
        : workRoleNorm && Object.prototype.hasOwnProperty.call(BUILTIN_WORK_TOOL_POLICIES, workRoleNorm)
          ? BUILTIN_WORK_TOOL_POLICIES[workRoleNorm]!
          : undefined

  const hasCapabilities = Array.isArray(desc.capabilities)
  const capSet = hasCapabilities ? new Set(desc.capabilities!.map((c) => c.trim())) : undefined

  const canRead =
    desc.canRead ?? (capSet !== undefined ? capSet.has('work.read') : (preset?.canRead ?? true))
  const canSignal =
    desc.canSignal ??
    (capSet !== undefined ? capSet.has('work.signal') : (preset?.canSignal ?? true))
  // Strictly fail-closed on work.mutate: never grant mutation unless explicitly requested or in capabilities/preset
  const canMutate =
    desc.canMutate ??
    (capSet !== undefined ? capSet.has('work.mutate') : (preset?.canMutate ?? false))

  // Explicit `dispatch.archetype` strictly preempts legacy `runtime.workRole` so cloned or
  // re-typed roles never suffer a policy split-brain with stale `workRole` metadata.
  const isAuditRole =
    archetypeNorm !== undefined
      ? archetypeNorm === 'reviewer'
      : workRoleNorm === 'audit' || workRoleNorm === 'auditor' || workRoleNorm === 'reviewer'
  const isPlanRole =
    archetypeNorm !== undefined
      ? archetypeNorm === 'planner'
      : workRoleNorm === 'plan' || workRoleNorm === 'planner'
  const isWriteSandbox = sandboxNorm === 'workspace-write' || sandboxNorm === 'unrestricted'

  const canWriteReviewArtifact =
    desc.canWriteReviewArtifact ??
    (isAuditRole ? true : preset !== undefined ? preset.canWriteReviewArtifact : false)

  const canUpdateSpecInShaping =
    desc.canUpdateSpecInShaping ??
    (canMutate || isPlanRole ? true : preset !== undefined ? preset.canUpdateSpecInShaping : false)

  let derivedSignalOps: readonly WorkSignalV2Op[]
  if (desc.signalOps !== undefined) {
    derivedSignalOps = desc.signalOps
  } else if (!canSignal) {
    derivedSignalOps = []
  } else if (
    preset !== undefined &&
    !hasCapabilities &&
    archetypeNorm === undefined &&
    workRoleNorm === undefined &&
    sandboxNorm === undefined
  ) {
    derivedSignalOps = preset.signalOps
  } else {
    const ops: WorkSignalV2Op[] = ['stage_ready', 'needs_input']
    if (canMutate || isPlanRole || preset?.signalOps.includes('propose_split')) {
      ops.push('propose_split')
    }
    if (canMutate || isWriteSandbox || preset?.signalOps.includes('report_blocker')) {
      ops.push('report_blocker')
    }
    ops.push('report_artifact')
    if (canUpdateSpecInShaping) {
      ops.push('update_spec')
    }
    derivedSignalOps = ops
  }

  let derivedArtifactKinds: readonly ArtifactKind[]
  if (desc.artifactKinds !== undefined) {
    derivedArtifactKinds = desc.artifactKinds
  } else if (canWriteReviewArtifact) {
    derivedArtifactKinds = REVIEWER_POLICY.artifactKinds
  } else if (preset !== undefined && preset.canMutate === canMutate) {
    derivedArtifactKinds = preset.artifactKinds
  } else if (canMutate) {
    derivedArtifactKinds = ORCHESTRATOR_POLICY.artifactKinds
  } else if (isPlanRole) {
    derivedArtifactKinds = PLANNER_POLICY.artifactKinds
  } else if (isWriteSandbox) {
    derivedArtifactKinds = WORKER_POLICY.artifactKinds
  } else {
    derivedArtifactKinds = EXPLORER_POLICY.artifactKinds
  }

  return normalizePolicySpec({
    profileId: roleId ?? archetypeNorm ?? workRoleNorm ?? preset?.profileId ?? 'custom',
    canRead,
    canSignal,
    canMutate,
    signalOps: derivedSignalOps,
    artifactKinds: derivedArtifactKinds,
    canWriteReviewArtifact,
    canUpdateSpecInShaping,
    allowedVerbs: desc.allowedVerbs,
  })
}

export function getAllowedVerbsForPolicy(
  policy: WorkToolPolicySpec,
  explicitAllowedVerbs?: readonly McpVerb[],
): readonly McpVerb[] {
  const baseVerbs: McpVerb[] = []
  if (policy.canRead) baseVerbs.push('work_query')
  if (policy.canMutate) baseVerbs.push('work_mutate')
  if (policy.canRead) baseVerbs.push('work_recall')
  if (policy.canSignal && policy.signalOps.length > 0) baseVerbs.push('work_signal')

  let verbs = baseVerbs
  if (policy.allowedVerbs !== undefined) {
    const policySet = new Set<McpVerb>(policy.allowedVerbs)
    verbs = verbs.filter((v) => policySet.has(v))
  }
  if (explicitAllowedVerbs !== undefined) {
    const explicitSet = new Set<McpVerb>(explicitAllowedVerbs)
    verbs = verbs.filter((v) => explicitSet.has(v))
  }
  return verbs
}

function buildWorkQueryTool(): McpToolDefinition {
  return {
    name: 'work_query',
    description: 'Query work, list, frontier, or graph.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: [...WORK_QUERY_V2_OPS] },
        workId: { type: 'string' },
        status: { type: 'array', items: { type: 'string' } },
        project: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['op'],
    },
  }
}

function buildWorkMutateTool(): McpToolDefinition {
  return {
    name: 'work_mutate',
    description: 'Mutate work/edges.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: [...WORK_MUTATE_V2_OPS] },
        workId: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        livingSpec: { type: 'string' },
        status: { type: 'string', enum: [...WORK_MUTATE_AGENT_STATUSES] },
        acceptance: { type: 'array', items: { type: 'string' } },
        parentId: { type: 'string' },
        toWorkId: { type: 'string' },
        edgeKind: { type: 'string', enum: [...EDGE_KINDS] },
        remove: { type: 'boolean' },
        reason: { type: 'string' },
        rev: { type: 'integer' },
      },
      required: ['op'],
    },
  }
}

function buildWorkRecallTool(): McpToolDefinition {
  return {
    name: 'work_recall',
    description: 'Recall memory/artifact/events/run.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: [...WORK_RECALL_V2_OPS] },
        workId: { type: 'string' },
        targetId: { type: 'string' },
        query: { type: 'string' },
        layer: { type: 'string', enum: ['l1', 'l2', 'l3'] },
        afterSeq: { type: 'integer' },
        maxBytes: { type: 'integer' },
        limit: { type: 'integer' },
      },
      required: ['op'],
    },
  }
}

function buildWorkSignalTool(policy: WorkToolPolicySpec): McpToolDefinition {
  const props: Record<string, unknown> = {
    op: { type: 'string', enum: [...policy.signalOps] },
    workId: { type: 'string' },
    summary: { type: 'string' },
  }

  if (policy.signalOps.includes('stage_ready')) {
    props.targetStage = { type: 'string', enum: [...WORK_SIGNAL_TARGET_STAGES] }
  }
  if (policy.signalOps.includes('report_artifact') && policy.artifactKinds.length > 0) {
    props.artifactKind = { type: 'string', enum: [...policy.artifactKinds] }
    props.title = { type: 'string' }
    props.path = { type: 'string' }
    props.content = { type: 'string' }
    props.l2 = { type: 'object' }
    if (policy.canWriteReviewArtifact) {
      props.verdict = { type: 'string', enum: [...WORK_REVIEW_VERDICTS] }
    }
  }
  if (policy.signalOps.includes('report_blocker')) {
    props.blockerWorkId = { type: 'string' }
    props.nonBlocking = { type: 'boolean' }
  }
  if (policy.signalOps.includes('propose_split')) {
    props.children = {
      type: 'array',
      items: { type: 'object' },
    }
  }
  if (policy.signalOps.includes('update_spec')) {
    props.livingSpec = { type: 'string' }
    props.acceptance = { type: 'array', items: { type: 'string' } }
    props.expectedOutputs = { type: 'array', items: { type: 'object' } }
  }

  return {
    name: 'work_signal',
    description: 'Emit work signal or artifact.',
    inputSchema: {
      type: 'object',
      properties: props,
      required: ['op'],
    },
  }
}

function resolveStrictToolPolicyInput(
  roleOrPolicy: WorkToolPolicyInput,
): WorkToolPolicySpec {
  if (typeof roleOrPolicy === 'string') {
    // Preserve fail-closed strictness when a caller passes a raw string role preset
    const validated = assertValidWorkMcpRole(roleOrPolicy)
    return resolveWorkToolPolicy(validated)
  }
  return resolveWorkToolPolicy(roleOrPolicy)
}

/**
 * Generate the flat, self-describing, policy-trimmed Work MCP tool catalog.
 * Single SSOT consumed by MCP stdio server, ACP capability shim, and DSH native tools.
 */
export function getWorkMcpToolDefinitions(
  roleOrPolicy: WorkToolPolicyInput = 'orchestrator',
  allowedVerbs?: readonly McpVerb[],
): readonly McpToolDefinition[] {
  const policy = resolveStrictToolPolicyInput(roleOrPolicy)
  const effectiveVerbs = getAllowedVerbsForPolicy(policy, allowedVerbs)
  const tools: McpToolDefinition[] = []
  for (const verb of effectiveVerbs) {
    switch (verb) {
      case 'work_query':
        tools.push(buildWorkQueryTool())
        break
      case 'work_mutate':
        tools.push(buildWorkMutateTool())
        break
      case 'work_recall':
        tools.push(buildWorkRecallTool())
        break
      case 'work_signal':
        tools.push(buildWorkSignalTool(policy))
        break
    }
  }
  return tools
}

export interface MeasureWorkMcpToolsBytesOptions {
  readonly format?: 'mcp_envelope' | 'tools_array'
  readonly allowedVerbs?: readonly McpVerb[]
}

/**
 * Unified UTF-8 byte budget measurement for Work MCP tools.
 * - `format: 'mcp_envelope'` (default): measures `JSON.stringify({ tools })` (MCP `tools/list` result)
 * - `format: 'tools_array'`: measures `JSON.stringify(tools)` (raw array)
 */
export function measureWorkMcpToolsBytes(
  roleOrPolicy: WorkToolPolicyInput = 'orchestrator',
  opts: MeasureWorkMcpToolsBytesOptions = {},
): number {
  const tools = getWorkMcpToolDefinitions(roleOrPolicy, opts.allowedVerbs)
  const payload = opts.format === 'tools_array' ? tools : { tools }
  return Buffer.byteLength(JSON.stringify(payload), 'utf8')
}

/** Backward-compatible wrapper measuring the MCP `{"tools":[...]}` envelope. */
export function getWorkMcpToolsByteSize(
  roleOrPolicy: WorkToolPolicyInput = 'execute',
  allowedVerbs?: readonly McpVerb[],
): number {
  return measureWorkMcpToolsBytes(roleOrPolicy, { format: 'mcp_envelope', allowedVerbs })
}

/** Default full 4-verb orchestrator catalog (SSOT). */
export const WORK_MCP_TOOLS: readonly McpToolDefinition[] = getWorkMcpToolDefinitions('orchestrator')
export const WORK_MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = WORK_MCP_TOOLS
