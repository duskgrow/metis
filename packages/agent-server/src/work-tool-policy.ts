import {
  resolveMetisRoleArchetype,
  type HostSessionOrigin,
  type MetisRoleSpec,
} from '@metis/protocol'
import {
  resolveWorkToolPolicy,
  type McpVerb,
  type WorkMcpRole,
  type WorkToolPolicySpec,
  type WorkToolRoleDescriptor,
} from '@metis/work-core'
import type { MetisHostDshSessionPolicy } from './work-executor-driver.ts'

const SIDECAR_EMPTY_WORK_POLICY: WorkToolPolicySpec = {
  profileId: 'sidecar',
  canRead: false,
  canSignal: false,
  canMutate: false,
  signalOps: [],
  artifactKinds: [],
  canWriteReviewArtifact: false,
  canUpdateSpecInShaping: false,
  allowedVerbs: [],
}

export interface ResolveWorkToolPolicyForMetisRoleOptions {
  readonly origin?: HostSessionOrigin
  readonly dshPolicy?: MetisHostDshSessionPolicy
  readonly fallbackRoleId?: string
}

/**
 * Dynamically derive an open, capability-driven `WorkToolPolicySpec` from any
 * `MetisRoleSpec` (built-in or custom) without hardcoding a closed 5-role switch.
 *
 * - Sidecar sessions ALWAYS receive zero Work tools (fail-closed).
 * - Built-in and user-defined roles derive `canRead` / `canSignal` / `canMutate`,
 *   `signalOps`, `artifactKinds`, `canWriteReviewArtifact`, and
 *   `canUpdateSpecInShaping` directly from `capabilities`, `permissions`, and
 *   `runtime.workRole`.
 * - Optional `dshPolicy` can only narrow (never escalate) the allowed verbs.
 */
export function resolveWorkToolPolicyForMetisRole(
  role: MetisRoleSpec | undefined,
  options: ResolveWorkToolPolicyForMetisRoleOptions = {},
): WorkToolPolicySpec {
  if (options.origin === 'sidecar') {
    return SIDECAR_EMPTY_WORK_POLICY
  }

  const dshPolicy = options.dshPolicy
  const dshAllowedVerbs: readonly McpVerb[] | undefined = dshPolicy
    ? [...dshPolicy.allowedMcpVerbs]
    : undefined
  const dshPermitsRead =
    !dshPolicy ||
    dshPolicy.allowedMcpVerbs.includes('work_query') ||
    dshPolicy.allowedMcpVerbs.includes('work_recall')
  const dshPermitsSignal = !dshPolicy || dshPolicy.allowedMcpVerbs.includes('work_signal')
  const dshPermitsMutate = !dshPolicy || dshPolicy.allowedMcpVerbs.includes('work_mutate')

  if (role) {
    const effectiveCapabilities = role.capabilities.filter(
      (cap) => role.permissions.defaults?.[cap] !== 'deny',
    )
    const capSet = new Set<string>(effectiveCapabilities)
    const canRead = capSet.has('work.read') && dshPermitsRead
    const canSignal = capSet.has('work.signal') && dshPermitsSignal
    const canMutate = capSet.has('work.mutate') && dshPermitsMutate

    const archetype = resolveMetisRoleArchetype(role)
    const descriptor: WorkToolRoleDescriptor = {
      roleId: role.id,
      archetype,
      workRole: role.runtime?.workRole ?? null,
      sandbox: role.permissions.sandbox,
      capabilities: effectiveCapabilities,
      canRead,
      canSignal,
      canMutate,
      ...(dshAllowedVerbs !== undefined ? { allowedVerbs: dshAllowedVerbs } : {}),
    }
    return resolveWorkToolPolicy(descriptor)
  }

  if (options.fallbackRoleId && options.fallbackRoleId.trim().length > 0) {
    const base = resolveWorkToolPolicy(options.fallbackRoleId.trim())
    const canRead = base.canRead && dshPermitsRead
    const canSignal = base.canSignal && dshPermitsSignal
    const canMutate = base.canMutate && dshPermitsMutate
    return resolveWorkToolPolicy({
      ...base,
      canRead,
      canSignal,
      canMutate,
      ...(dshAllowedVerbs !== undefined ? { allowedVerbs: dshAllowedVerbs } : {}),
    })
  }

  if (dshPolicy) {
    return resolveWorkToolPolicy({
      roleId: dshPermitsMutate ? 'orchestrator' : 'explorer',
      canRead: dshPermitsRead,
      canSignal: dshPermitsSignal,
      canMutate: dshPermitsMutate,
      allowedVerbs: dshAllowedVerbs,
    })
  }

  // Fail-closed default when no role metadata is present: read-only explorer profile
  return resolveWorkToolPolicy('explorer')
}

/**
 * Resolve a compact built-in `WorkMcpRole` preset name for compatibility with
 * `METIS_WORK_MCP_ROLE` env / display catalog. Custom roles also transmit their
 * full `WorkToolPolicySpec` via `METIS_WORK_TOOL_POLICY`.
 */
export function resolveWorkMcpRoleProfile(
  role: MetisRoleSpec | undefined,
  origin?: HostSessionOrigin,
): WorkMcpRole {
  if (origin === 'sidecar' || !role) {
    return 'explorer'
  }
  const policy = resolveWorkToolPolicyForMetisRole(role, { origin })
  if (policy.canMutate) {
    const workRole = role.runtime?.workRole?.trim().toLowerCase()
    if (workRole === 'router' || workRole === 'coordinator' || workRole === 'classifier') {
      return 'router'
    }
    return 'orchestrator'
  }
  if (policy.canWriteReviewArtifact) {
    return 'reviewer'
  }
  if (policy.canUpdateSpecInShaping) {
    return 'planner'
  }
  if (policy.signalOps.includes('report_blocker')) {
    return 'worker'
  }
  return 'explorer'
}

/**
 * Safely parse a serialized `METIS_WORK_TOOL_POLICY` JSON env value into a
 * normalized `WorkToolPolicySpec`. Returns `undefined` when missing or invalid
 * so callers fall back cleanly (fail-closed).
 */
export function parseWorkToolPolicyEnv(raw: string | undefined): WorkToolPolicySpec | undefined {
  if (!raw || raw.trim().length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const rec = parsed as Record<string, unknown>
    if (
      typeof rec.canRead !== 'boolean' ||
      typeof rec.canSignal !== 'boolean' ||
      typeof rec.canMutate !== 'boolean' ||
      !Array.isArray(rec.signalOps) ||
      !Array.isArray(rec.artifactKinds) ||
      typeof rec.canWriteReviewArtifact !== 'boolean' ||
      typeof rec.canUpdateSpecInShaping !== 'boolean'
    ) {
      return undefined
    }
    return resolveWorkToolPolicy(parsed as WorkToolPolicySpec)
  } catch {
    return undefined
  }
}
