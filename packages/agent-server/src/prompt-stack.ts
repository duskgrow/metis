import {
  METIS_ROLE_ARCHETYPES,
  resolveCanonicalRoleId,
  resolveMetisRoleArchetype,
  type HostSessionOrigin,
  type MetisRoleArchetype,
  type MetisRoleSpec,
} from '@metis/protocol'

export type ModelPromptTrait = 'gemini' | 'gpt' | 'claude' | 'generic'

export interface MetisPromptSection {
  readonly id: string
  readonly content: string
}

export interface MetisPromptDelegationContext {
  readonly isSubagent?: boolean
  readonly parentRoleId?: string
  readonly parentRoleName?: string
  readonly subagentMode?: 'one_shot' | 'continuable'
  readonly currentDepth?: number
  readonly effectiveMaxDepth?: number
  /** When true, session is bound to a Work OS item and audit/reviewer roles are excluded from delegation. */
  readonly workBound?: boolean
}

export interface ComposeMetisPromptStackInput {
  readonly role: MetisRoleSpec
  readonly availableRoles?: readonly MetisRoleSpec[]
  readonly delegationContext?: MetisPromptDelegationContext
  readonly modelId?: string
  readonly brandName?: string
  readonly origin?: HostSessionOrigin
  readonly includeIdentity?: boolean
}

export interface ComposedMetisPromptStack {
  readonly sections: readonly MetisPromptSection[]
  readonly combinedText: string
}

const GPT_FAMILY_RE = /(?:^|[/_:\s-])(?:gpt|codex|chatgpt|o1|o3|o4)(?:$|[._:\s-])/i
const MAX_DELEGATION_ROSTER_ROLES = 20

/**
 * Detect a coarse model-family behavioral prompt trait without keying on brittle
 * minor release numbers.
 */
export function detectModelPromptTrait(modelId?: string): ModelPromptTrait {
  const normalized = modelId?.trim().toLowerCase()
  if (!normalized) return 'generic'
  if (normalized.includes('claude')) return 'claude'
  if (normalized.includes('gemini') || normalized.includes('gemma')) return 'gemini'
  if (GPT_FAMILY_RE.test(normalized) || normalized.includes('openai/')) return 'gpt'
  return 'generic'
}

const TRAIT_CALIBRATION_DELTAS: Readonly<Record<ModelPromptTrait, string>> = {
  gemini: [
    '<TOOL_CALL_MANDATE>',
    '- Never simulate, fabricate, or narrate tool calls or command outputs in plain text; invoke real tools directly.',
    '- Classify intent, constraints, and permission scope before acting, and ground every conclusion in observed tool results.',
    '</TOOL_CALL_MANDATE>',
  ].join('\n'),
  gpt: [
    'Execution Calibration:',
    '- Lead with the core principle or invariant, define a clear stop condition, and execute cleanly to completion.',
    '- Avoid unnecessary mid-turn check-in questions unless blocked by genuine ambiguity, missing credentials, or a permission boundary.',
  ].join('\n'),
  claude: [
    'Execution Calibration:',
    '- Fan out independent read, search, and verification tool calls in parallel.',
    '- Stop cleanly once verification passes without redundant re-reads or out-of-scope edits.',
  ].join('\n'),
  generic: [
    'Execution Calibration:',
    '- Use real tools for all inspection and verification, respect declared role permissions, and stop once the requested outcome is verified.',
  ].join('\n'),
}

function buildLayer1Identity(brandName: string): string {
  return [
    `You are an agent operating inside ${brandName}, an independent personal multi-machine workbench.`,
    'Respect host and METIS_HOME state boundaries: never write hidden platform configuration or secrets into user repositories.',
    'Glass Box clarity: surface key tradeoffs, assumptions, blindspots, and verification gaps concisely and honestly.',
    'REFUSAL_IS_FINAL: A permission denial or refusal by the user or policy engine is final for that intended action; never work around a refusal with another tool, command, or path—report the block or ask the user instead.',
  ].join('\n')
}

function clampCell(text: string, maxChars = 110): string {
  const collapsed = text.replace(/\s+/g, ' ').replace(/\|/g, '/').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`
}

function extractScopedWriteAllowPaths(role: MetisRoleSpec): readonly string[] {
  const paths: string[] = []
  for (const rule of role.permissions.rules ?? []) {
    if (rule.capability !== 'fs.write' || rule.effect !== 'allow') continue
    for (const p of rule.match?.paths ?? []) {
      const trimmed = p.trim()
      if (trimmed && !paths.includes(trimmed)) paths.push(trimmed)
    }
  }
  return paths
}

function roleCanStaticallyDelegate(role: MetisRoleSpec): boolean {
  if (!role.capabilities.includes('agents.delegate')) return false
  if (role.permissions.defaults?.['agents.delegate'] === 'deny') return false
  if (role.delegation === undefined) return true
  if (role.delegation.allow.length === 0) return false
  if (
    role.delegation.allowedSubagents !== undefined &&
    role.delegation.allowedSubagents.length === 0
  ) {
    return false
  }
  if (role.delegation.maxDepth === 0) return false
  return true
}

/**
 * Return true when `role` is an independent review/audit role reserved for
 * program-driven Work OS review rather than agent-initiated delegation inside
 * Work-bound sessions.
 */
export function isAuditOrReviewerRole(role: MetisRoleSpec): boolean {
  return resolveMetisRoleArchetype(role) === 'reviewer'
}

/**
 * Resolve the exact ordered list of roles that `callerRole` is allowed to
 * delegate to from `availableRoles`.
 *
 * - Enforces `delegation.allow` (supporting `*` and legacy ID alias canonicalization)
 *   and legacy `allowedSubagents` intersection when present.
 * - Excludes roles marked `dispatch.delegatable === false`
 *   and self-delegation unless explicitly named (non-wildcard) in `allow`.
 * - When `options.workBound === true`, structurally excludes audit/reviewer roles
 *   so Work execution sessions rely on independent program-driven review instead.
 */
export function resolveDelegatableRoles(
  callerRole: MetisRoleSpec,
  availableRoles: readonly MetisRoleSpec[],
  options?: { readonly workBound?: boolean },
): readonly MetisRoleSpec[] {
  if (!roleCanStaticallyDelegate(callerRole)) return []

  const rawAllow = callerRole.delegation?.allow ?? ['*']
  const allowHasWildcard = rawAllow.includes('*')
  const explicitAllow = new Set(
    rawAllow.filter((id) => id !== '*').map((id) => resolveCanonicalRoleId(id)),
  )

  const rawSub = callerRole.delegation?.allowedSubagents
  const subHasWildcard = rawSub === undefined || rawSub.includes('*')
  const explicitSub =
    rawSub !== undefined
      ? new Set(rawSub.filter((id) => id !== '*').map((id) => resolveCanonicalRoleId(id)))
      : undefined

  const callerCanonical = resolveCanonicalRoleId(callerRole.id)
  const excludeAuditRoles = options?.workBound === true
  const out: MetisRoleSpec[] = []

  for (const candidate of availableRoles) {
    if (excludeAuditRoles && isAuditOrReviewerRole(candidate)) continue

    const candidateId = resolveCanonicalRoleId(candidate.id)
    const explicitlyNamed = explicitAllow.has(candidateId)
    const allowedByAllow = allowHasWildcard || explicitlyNamed
    const allowedBySub = subHasWildcard || (explicitSub?.has(candidateId) ?? false)
    if (!allowedByAllow || !allowedBySub) continue

    // Prevent downward loops to non-delegatable roles or self via wildcard.
    if (!explicitlyNamed) {
      if (candidate.dispatch?.delegatable === false) continue
      if (candidateId === callerCanonical) continue
    }

    out.push(candidate)
  }

  return out
}

function summarizeRoleAccessAndMode(role: MetisRoleSpec): string {
  const parts: string[] = []
  const scopedWrite = extractScopedWriteAllowPaths(role)
  if (scopedWrite.length > 0) {
    parts.push(`write:${scopedWrite.join(',')}`)
  } else if (role.permissions.sandbox === 'read-only' || !role.capabilities.includes('fs.write')) {
    parts.push('read-only')
  } else {
    parts.push(role.permissions.sandbox)
  }

  if (role.capabilities.includes('terminal.exec')) parts.push('shell')
  if (role.capabilities.includes('web.search')) parts.push('web')
  if (role.capabilities.includes('media.generate_image')) parts.push('image-gen')
  if (role.capabilities.includes('work.mutate')) parts.push('work-write')
  if (role.capabilities.includes('agents.delegate') && (role.delegation?.allow.length ?? 0) > 0) {
    parts.push('can-delegate')
  }

  const mode = role.delegation?.interaction ?? 'continuable'
  parts.push(mode)
  return parts.join(', ')
}

function summarizeRoleModelAndCost(role: MetisRoleSpec): string {
  const parts: string[] = []
  if (role.runtime?.preferredModel) {
    parts.push(role.runtime.preferredModel)
  }
  if (role.runtime?.effort) {
    parts.push(`effort:${role.runtime.effort}`)
  }
  if (role.runtime?.engineAffinity) {
    parts.push(`engine:${role.runtime.engineAffinity}`)
  }
  if (role.dispatch?.costTier) {
    parts.push(`cost:${role.dispatch.costTier}`)
  }
  if (role.dispatch?.recommendedSkills && role.dispatch.recommendedSkills.length > 0) {
    parts.push(`skills:${role.dispatch.recommendedSkills.join(',')}`)
  }
  return parts.length > 0 ? parts.join(' / ') : 'session-default'
}

function summarizeRoleUseWhen(role: MetisRoleSpec): string {
  if (role.dispatch?.useWhen && role.dispatch.useWhen.length > 0) {
    return clampCell(role.dispatch.useWhen.join('; '), 120)
  }
  return clampCell(role.description || role.name, 120)
}

function summarizeRoleAvoidWhen(role: MetisRoleSpec): string {
  if (role.dispatch?.avoidWhen && role.dispatch.avoidWhen.length > 0) {
    return clampCell(role.dispatch.avoidWhen.join('; '), 100)
  }
  const avoids: string[] = []
  if (role.permissions.sandbox === 'read-only' && extractScopedWriteAllowPaths(role).length === 0) {
    avoids.push('file edits or shell execution')
  }
  if (role.delegation?.interaction === 'one_shot') {
    avoids.push('multi-turn follow-up')
  }
  return avoids.length > 0 ? clampCell(avoids.join('; '), 100) : '—'
}

function buildLayer2Role(role: MetisRoleSpec, modelId?: string): string {
  const trait = detectModelPromptTrait(modelId)
  const blocks: string[] = []

  const headerLines = [`# Role: ${role.name} (${role.id})`]
  if (role.description.trim().length > 0) {
    headerLines.push(role.description.trim())
  }
  blocks.push(headerLines.join('\n'))

  const rolePrompt = role.prompt.trim()
  if (rolePrompt.length > 0) {
    blocks.push(rolePrompt)
  }

  const promptAppend = role.promptAppend?.trim()
  if (promptAppend && promptAppend.length > 0) {
    blocks.push(`Additional User Role Instructions:\n${promptAppend}`)
  }

  blocks.push(TRAIT_CALIBRATION_DELTAS[trait])

  const overlays = role.promptOverlays
  if (overlays) {
    const added = new Set<string>()
    const traitOverlay = overlays[trait]?.trim()
    if (traitOverlay) {
      blocks.push(traitOverlay)
      added.add(traitOverlay)
    }
    const trimmedModelId = modelId?.trim()
    if (trimmedModelId && trimmedModelId !== trait) {
      const exactOverlay = overlays[trimmedModelId]?.trim()
      if (exactOverlay && !added.has(exactOverlay)) {
        blocks.push(exactOverlay)
        added.add(exactOverlay)
      }
    }
  }

  return blocks.join('\n\n')
}

function buildLayer2BRuntimeBoundaries(
  role: MetisRoleSpec,
  availableRoles?: readonly MetisRoleSpec[],
  delegationContext?: MetisPromptDelegationContext,
  origin?: HostSessionOrigin,
): string {
  const blocks: string[] = []

  // 1. Live runtime self-awareness & hard capability snapshot
  const scopedWrite = extractScopedWriteAllowPaths(role)
  const canWriteAll = role.capabilities.includes('fs.write') && role.permissions.sandbox !== 'read-only'
  const canExec =
    role.capabilities.includes('terminal.exec') &&
    role.permissions.defaults?.['terminal.exec'] !== 'deny'
  const canMutateWork =
    role.capabilities.includes('work.mutate') &&
    role.permissions.defaults?.['work.mutate'] !== 'deny'
  const canConfig =
    role.capabilities.includes('metis.config') &&
    role.permissions.defaults?.['metis.config'] !== 'deny'

  const staticCanDelegate = roleCanStaticallyDelegate(role)
  const currentDepth = Math.max(0, delegationContext?.currentDepth ?? 0)
  const effectiveMaxDepth =
    delegationContext?.effectiveMaxDepth ?? role.delegation?.maxDepth ?? (staticCanDelegate ? 2 : 0)
  const remainingDepth = staticCanDelegate ? Math.max(0, effectiveMaxDepth - currentDepth) : 0

  const writeSummary =
    scopedWrite.length > 0
      ? `scoped (${scopedWrite.join(', ')}) ONLY; all other paths DENIED`
      : canWriteAll
        ? `${role.permissions.sandbox} (${role.permissions.defaults?.['fs.write'] ?? 'ask'})`
        : 'DENIED (read-only)'

  const activeArchetype = resolveMetisRoleArchetype(role)
  const boundaryLines: string[] = [
    '<ROLE_BOUNDARIES>',
    `- Active Role: \`${role.id}\` (${role.name}) [archetype=${activeArchetype}]`,
    `- Filesystem Write: ${writeSummary} | onAsk: ${role.permissions.onAsk ?? 'prompt'}`,
    `- Terminal Exec: ${canExec ? `enabled (${role.permissions.defaults?.['terminal.exec'] ?? 'ask'})` : 'DENIED'} | Work Mutate: ${canMutateWork ? 'enabled' : 'DENIED'} | Metis Config: ${canConfig ? 'enabled (ask_strict)' : 'DENIED'}`,
    `- Delegation Budget: depth ${currentDepth}/${effectiveMaxDepth} (remaining=${remainingDepth})`,
  ]

  if (scopedWrite.length > 0) {
    boundaryLines.push(
      `- Boundary Rule: NEVER write outside ${scopedWrite.join(', ')}. If product code changes are requested, record them in the plan and hand off execution to \`orchestrator\` or \`worker\`.`,
    )
  } else if (!canWriteAll) {
    boundaryLines.push(
      '- Boundary Rule: Strictly read-only workspace access. NEVER attempt file edits or shell commands; route code implementation to `orchestrator` (if permitted) or report back cleanly.',
    )
  }
  boundaryLines.push('</ROLE_BOUNDARIES>')
  blocks.push(boundaryLines.join('\n'))

  // 2. Delegated Subagent Envelope (applies to BOTH one_shot and continuable children)
  if (delegationContext?.isSubagent) {
    const mode = delegationContext.subagentMode ?? role.delegation?.interaction ?? 'one_shot'
    const parentLabel = delegationContext.parentRoleId
      ? delegationContext.parentRoleName
        ? `\`${delegationContext.parentRoleId}\` (${delegationContext.parentRoleName})`
        : `\`${delegationContext.parentRoleId}\``
      : 'parent session'
    const subagentLines: string[] = [
      '<DELEGATED_SUBAGENT>',
      `- You are executing as a delegated child subagent (\`${role.id}\`) spawned by ${parentLabel} (mode=${mode}, depth=${currentDepth}/${effectiveMaxDepth}).`,
      '- Stay strictly inside the delegated task scope and invariants; do not expand scope or perform unrelated refactors.',
      '- Keep your final handback concise, evidence-grounded, and structured (parent tool responses truncate cleanly around 8.5 KiB).',
    ]
    if (mode === 'one_shot') {
      subagentLines.push(
        '- Single-shot execution: complete the task autonomously and deliver the final result directly without asking follow-up questions or negotiating.',
      )
    } else {
      subagentLines.push(
        '- Continuable execution: deliver a complete result for this turn; if genuinely blocked by a missing requirement or denial, stop and report the exact blocker to the parent rather than guessing.',
      )
    }
    subagentLines.push('</DELEGATED_SUBAGENT>')
    blocks.push(subagentLines.join('\n'))
  }

  // 3. Dynamic Delegation Roster OR Depth-Exhausted Guard
  if (staticCanDelegate && remainingDepth === 0) {
    blocks.push(
      [
        '<DELEGATION_BUDGET_EXHAUSTED>',
        `Remaining delegation depth is 0 (depth ${currentDepth}/${effectiveMaxDepth}). Delegation tools are unavailable in this session; complete the task directly within your own role boundaries without attempting to spawn subagents.`,
        '</DELEGATION_BUDGET_EXHAUSTED>',
      ].join('\n'),
    )
  } else if (staticCanDelegate && remainingDepth > 0 && availableRoles && availableRoles.length > 0) {
    const delegatable = resolveDelegatableRoles(role, availableRoles, {
      workBound: delegationContext?.workBound === true,
    })
    if (delegatable.length > 0) {
      const visible = delegatable.slice(0, MAX_DELEGATION_ROSTER_ROLES)
      const grouped = new Map<MetisRoleArchetype, MetisRoleSpec[]>()
      for (const archetype of METIS_ROLE_ARCHETYPES) {
        grouped.set(archetype, [])
      }
      for (const candidate of visible) {
        const arch = resolveMetisRoleArchetype(candidate)
        grouped.get(arch)!.push(candidate)
      }
      const rosterLines: string[] = [
        '<DELEGATION_ROSTER>',
        `Available child roles you may spawn via \`agent_spawn\` (remaining depth: ${remainingDepth}, grouped by archetype):`,
        '| Archetype | Role ID | Name | Access & Mode | Model / Cost / Skills | Use When | Avoid When |',
        '| --- | --- | --- | --- | --- | --- | --- |',
      ]
      for (const archetype of METIS_ROLE_ARCHETYPES) {
        const members = grouped.get(archetype) ?? []
        for (const candidate of members) {
          rosterLines.push(
            `| \`${archetype}\` | \`${candidate.id}\` | ${clampCell(candidate.name, 28)} | ${clampCell(summarizeRoleAccessAndMode(candidate), 64)} | ${clampCell(summarizeRoleModelAndCost(candidate), 64)} | ${summarizeRoleUseWhen(candidate)} | ${summarizeRoleAvoidWhen(candidate)} |`,
          )
        }
      }
      if (delegatable.length > visible.length) {
        rosterLines.push(
          `(${delegatable.length - visible.length} additional roles omitted for budget; inspect via config_read if available.)`,
        )
      }
      rosterLines.push(
        'Dispatch Rules:',
        '- `agent_spawn` / `agent_send` default to async (`notify_on_complete: true`, omit `wait_ms` by default) and `mode: "one_shot"` (pass `mode: "continuable"` for follow-up via `agent_send`; pass `output_path` to mirror child file artifacts). Always pass a concise 6-field brief: Goal, Expected Deliverables, Scope Boundaries, Must Follow, Must Not Do, Context.',
        '- Optional in-turn join: only pass `wait_ms` (soft non-cancelling wait, up to 120000 ms) on `agent_spawn`/`agent_send`, or fan out in parallel then block on `agent_status({ wait_ms })` / `agent_status({ child_session_id, wait_ms, offset })` when you genuinely need the result in the same turn. Reserve `wait: true` + `timeout_ms` for hard-timeout cancellation. Never busy-poll in a loop with `wait_ms: 0`.',
        '- Completion discipline: never claim completion or push/report done while any delegated child you spawned is still `running`. For true long-running background tasks, tell the human it is running in the background and stop your turn — Metis Host will automatically wake you with a `<METIS_CHILD_NOTIFICATION>` when background children finish or need approval.',
      )
      rosterLines.push('</DELEGATION_ROSTER>')
      blocks.push(rosterLines.join('\n'))
    }
  }

  if (origin !== 'sidecar') {
    const artifactLines: string[] = [
      '<ARTIFACT_PROTOCOL>',
      '- Persist specs, digests, deliveries, and reviews via `work_signal(op="report_artifact", path="<logical-slot>", content=..., l2=...)` (e.g. `specs/<slug>.md`) and cite them via `metis://` URIs.',
      '- NEVER write `.metis/**` into any repository or guess host state paths.',
      '</ARTIFACT_PROTOCOL>',
    ]
    blocks.push(artifactLines.join('\n'))

    const skillLines: string[] = [
      '<SKILL_PROTOCOL>',
      '- Authoritative skills for your role appear in `<available_skills>` inside `<METIS_EXECUTION_CONTEXT>`; ignore any legacy engine `<skills>` blocks.',
      '- Call `skill_load({ name, resource_path? })` on demand before applying a relevant skill or reading its `references/` files.',
      '- Call `skill_run({ name, script, args? })` for bundled `scripts/*` of allowed skills (trusted scripts run directly without shell expansion).',
    ]
    const recommended = role.dispatch?.recommendedSkills
    if (recommended && recommended.length > 0) {
      skillLines.push(`- Recommended Skills for this role: ${recommended.join(', ')}`)
    }
    skillLines.push('</SKILL_PROTOCOL>')
    blocks.push(skillLines.join('\n'))
  }

  return blocks.join('\n\n')
}

/**
 * Compose Metis' static, engine-neutral System Prompt stack:
 * - Layer 1 (`metis-identity`): identity, METIS_HOME boundary, Glass Box, REFUSAL_IS_FINAL
 * - Layer 2A (`metis-role`): role spec prompt + promptAppend + model-family trait delta + promptOverlays
 * - Layer 2B (`metis-runtime-boundaries`): live `<ROLE_BOUNDARIES>`, `<DELEGATED_SUBAGENT>`, and `<DELEGATION_ROSTER>`
 *
 * Volatile Work OS context is NEVER placed in System Prompt; it is delivered
 * dynamically via the `<METIS_EXECUTION_CONTEXT>` wire channel to preserve
 * KV prefix caching and keep ACP/DSH behavior isomorphic.
 */
export function composeMetisPromptStack(
  input: ComposeMetisPromptStackInput,
): ComposedMetisPromptStack {
  const brandName = input.brandName?.trim() || 'Metis'
  const includeIdentity = input.includeIdentity !== false
  const sections: MetisPromptSection[] = []

  if (includeIdentity) {
    sections.push({
      id: 'metis-identity',
      content: buildLayer1Identity(brandName),
    })
  }

  sections.push({
    id: 'metis-role',
    content: buildLayer2Role(input.role, input.modelId),
  })

  const boundaries = buildLayer2BRuntimeBoundaries(
    input.role,
    input.availableRoles,
    input.delegationContext,
    input.origin,
  )
  if (boundaries.length > 0) {
    sections.push({
      id: 'metis-runtime-boundaries',
      content: boundaries,
    })
  }

  return {
    sections,
    combinedText: sections.map((section) => section.content).join('\n\n'),
  }
}
