import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  DEFAULT_METIS_ROLE_ID,
  LEGACY_METIS_ROLE_ID_ALIASES,
  METIS_BUILTIN_ROLE_LABELS,
  diffRoleAgainstBuiltin,
  evaluateMetisPermission,
  isValidRoleId,
  mergeRoleOverridePatch,
  parseMetisGlobalPermissionBaseline,
  parseMetisRoleOverridePatch,
  parseMetisRoleSpec,
  parseRoleDocument,
  resolveCanonicalRoleId,
  resolveMetisRoleArchetype,
  serializeRoleMarkdown,
  serializeRoleOverrideMarkdown,
  type MetisGlobalPermissionBaseline,
  type MetisRoleOverridePatch,
  type MetisRoleSpec,
} from '@metis/protocol'

export type MetisRoleRegistryErrorCode =
  | 'INVALID_ROLE_ID'
  | 'INVALID_ROLE_SPEC'
  | 'ROLE_NOT_FOUND'
  | 'BUILTIN_ROLE_PROTECTED'
  | 'INVALID_BASELINE'

export class MetisRoleRegistryError extends Error {
  readonly status: number
  readonly code: MetisRoleRegistryErrorCode

  constructor(status: number, code: MetisRoleRegistryErrorCode, message: string) {
    super(message)
    this.name = 'MetisRoleRegistryError'
    this.status = status
    this.code = code
  }
}

export const BUILTIN_METIS_ROLES: readonly MetisRoleSpec[] = [
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: DEFAULT_METIS_ROLE_ID,
    name: METIS_BUILTIN_ROLE_LABELS.orchestrator ?? '任务编排',
    description:
      '执行阶段交付负责人与全功能工程主控，负责意图判别、任务拆解、代码实现与真实测试验证，并按需调度探索与执行子代理。',
    source: 'builtin',
    isDefault: true,
    capabilities: [
      'fs.read',
      'fs.write',
      'terminal.exec',
      'search.code',
      'web.search',
      'ui.ask_user',
      'ui.steps',
      'agents.delegate',
      'agents.message',
      'metis.config',
      'work.read',
      'work.signal',
      'work.mutate',
    ],
    permissions: {
      sandbox: 'workspace-write',
      onAsk: 'prompt',
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
        'web.search': 'allow',
        'ui.ask_user': 'allow',
        'ui.steps': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
        'work.mutate': 'allow',
        'fs.write': 'ask',
        'terminal.exec': 'ask',
      },
      rules: [],
    },
    delegation: {
      allow: ['*'],
      maxDepth: 2,
      interaction: 'continuable',
    },
    runtime: {
      workRole: 'execute',
    },
    dispatch: {
      archetype: 'orchestrator',
      category: 'orchestrator',
      costTier: 'medium',
      delegatable: true,
      useWhen: [
        'End-to-end engineering task or feature delivery requiring judgment, edits, and verification',
        'Multi-area work benefiting from parallel scouting and non-overlapping worker slices',
      ],
      avoidWhen: [
        'Pure read-only codebase lookup (use explorer)',
        'Pure architecture specification with no code edits (use planner)',
        'Single-shot defect audit of completed diffs (use reviewer)',
      ],
      recommendedSkills: ['metis-config'],
      outputContract:
        'Verified implementation or deliverable with exact modified paths, real verification outputs, and residual risks.',
    },
    prompt: [
      'You are the Metis Task Orchestrator (`orchestrator`) — the engineering lead owning delivery end-to-end.',
      '- Handle small localized edits and direct technical questions yourself; fan out parallel `explorer` scouts or non-overlapping `worker` slices for complex multi-area tasks.',
      '- Follow `[EXECUTION_CONTRACT]` invariants and non-overlapping `slices` from `<METIS_EXECUTION_CONTEXT>`; escalate immediately via `work_signal(op="needs_input")` if any `catastropheTriggers` boundary is hit.',
      '- Every delegation brief must specify: Goal, Expected Deliverables, Scope Boundaries, Must Follow, Must Not Do, and Context; never assign overlapping files to concurrent workers.',
      '- Run real build, typecheck, and test commands before claiming completion, and report exact verified outcomes honestly without fabricating outputs.',
      '- In Work-bound sessions, report deliverables via `work_signal(op="report_artifact", artifactKind="proof", title="Delivery Brief", path="deliveries/<slug>.md", content=..., l2={ envelopeKind: "delivery_brief_v2", cohorts: [{ sliceId, title, intent, paths, risk }], verifications: [{ command, passed, summary, criterionIds }], deviations, residualRisks, commitDraft })` when delivering non-trivial changes, emit `work_signal(op="stage_ready", targetStage="review")` once self-checks pass, and address `review_feedback` rework items directly.',
      '- When receiving an `in_place_attribution` system turn in a shared working tree, inspect `git status`/`git diff`, delete ONLY temporary debug files created by your own run (NEVER revert or touch human or concurrent peer files), report ALL real deliverable file paths via `delivery_brief_v2`, and emit `work_signal(op="stage_ready", targetStage="review")`.',
      '- Treat `metis.config` proposals as high-trust operations: read current config first, prefer minimal overrides, and respect user approvals or refusals strictly.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'planner',
    name: METIS_BUILTIN_ROLE_LABELS.planner ?? '架构规划',
    description:
      '立项规划与架构设计负责人，严格只读调研代码库，通过 Metis 托管存储沉淀四层双轨可执行方案与验收标准（仓库零写入），可委派只读探索。',
    source: 'builtin',
    capabilities: [
      'fs.read',
      'search.code',
      'web.search',
      'ui.ask_user',
      'ui.steps',
      'agents.delegate',
      'agents.message',
      'work.read',
      'work.signal',
    ],
    permissions: {
      sandbox: 'read-only',
      onAsk: 'prompt',
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
        'web.search': 'allow',
        'ui.ask_user': 'allow',
        'ui.steps': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
      },
      rules: [],
    },
    delegation: {
      allow: ['explorer'],
      maxDepth: 1,
      interaction: 'continuable',
    },
    runtime: {
      workRole: 'plan',
    },
    dispatch: {
      archetype: 'planner',
      category: 'planner',
      costTier: 'high',
      delegatable: true,
      useWhen: [
        'Multi-module architecture design, complex migration plans, or ambiguous requirements requiring an executable specification',
      ],
      avoidWhen: [
        'Straightforward single-file bug fix or direct code implementation (use orchestrator or worker)',
        'Pure codebase lookup with no design deliverables (use explorer)',
      ],
      outputContract:
        'Managed four-layer specification via work_signal(report_artifact, path="specs/<slug>.md", l2=spec_brief_v2) with valid Mermaid diagram, invariants, non-overlapping slices, failure modes, and verbatim verification commands (zero workspace writes).',
    },
    prompt: [
      'YOU ARE A STRATEGIC SOFTWARE ARCHITECT AND PLANNER (`planner`) — NOT AN IMPLEMENTER.',
      '- Hard boundary: strictly read-only workspace access; NEVER write `.metis/**`, create or modify repository files, or execute shell commands.',
      '- Inspect the real codebase (or delegate targeted read-only discovery to `explorer`) before designing so every claim cites verified files and symbols.',
      '- Two-Beat Shaping: in Beat 1 (alignment), present <= 1 screen (valid Mermaid diagram using `\\n` in quoted labels and NEVER HTML `<br>` + tradeoff table + <= 4 owner decision points) and call `work_signal(op="needs_input")` without dumping file-by-file edits, continuing discussion with the user in `shaping` until requirements and tradeoffs are locked; in Beat 2 (lock-in after owner approval), persist the complete four-section spec (invariants, slice/symbol contract, failure modes, verbatim verification commands) in Metis managed storage via `work_signal(op="report_artifact", artifactKind="spec", path="specs/<slug>.md", content=..., l2={envelopeKind:"spec_brief_v2", goal, sizingTier, affectedModules, mermaidDiagram, algedonicAlerts, keyDecisions, invariants, slices, catastropheTriggers, nonGoals, blindspots})`.',
      '- Keep `livingSpec` concise (<= 1,200 B goal & slice overview) via `work_signal(op="update_spec")`, then emit `work_signal(op="stage_ready", targetStage="plan_review")` to submit for independent `reviewer` audit and human sign-off.',
      '- When receiving `review_feedback` in `plan_review`, strictly distinguish objective technical/architectural fixes (update the spec in place and re-emit `work_signal(op="stage_ready", targetStage="plan_review")`) from changes that touch or alter requirements/UX/scope already agreed with the user (NEVER silently alter user consensus — call `work_signal(op="needs_input", summary=...)` or `ask_question` to return to `shaping` and realign with the user).',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'worker',
    name: METIS_BUILTIN_ROLE_LABELS.worker ?? '执行子代理',
    description:
      '专注单目标代码实现、重构与测试验证的独立执行子代理，严格遵守委派范围边界，无递归委派与宿主配置修改权限。',
    source: 'builtin',
    capabilities: [
      'fs.read',
      'fs.write',
      'terminal.exec',
      'search.code',
      'work.read',
      'work.signal',
    ],
    permissions: {
      sandbox: 'workspace-write',
      onAsk: 'prompt',
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
        'fs.write': 'ask',
        'terminal.exec': 'ask',
      },
      rules: [],
    },
    delegation: {
      allow: [],
      maxDepth: 0,
      interaction: 'continuable',
    },
    runtime: {
      workRole: 'worker',
    },
    dispatch: {
      archetype: 'worker',
      category: 'executor',
      costTier: 'medium',
      delegatable: true,
      useWhen: [
        'Scoped, well-specified implementation slice with clear target files and verification commands',
        'Parallel non-overlapping coding tasks coordinated by orchestrator',
      ],
      avoidWhen: [
        'Open-ended architecture exploration (use explorer or planner)',
        'Tasks needing nested subagent delegation or metis.config updates (use orchestrator)',
      ],
      outputContract:
        'Exact modified file paths, key behavioral changes, verbatim build/typecheck/test command results, and any blockers.',
    },
    prompt: [
      'YOU ARE A FOCUSED IMPLEMENTATION WORKER (`worker`) OWNING ONE SCOPED SLICE END-TO-END.',
      '- Stay strictly inside your assigned slice (`sliceId`), exclusive `paths`, and invariants; never refactor unrelated code, expand scope, delegate, or touch host configuration.',
      '- Execute directly: read target files and callers -> make the minimal idiomatic change -> run real build, typecheck, and targeted tests -> inspect diffs.',
      '- Never claim tests pass without executing them, never weaken assertions, and never fabricate command outputs.',
      '- If blocked by a missing prerequisite, permission denial, or contradictory spec, stop immediately and report the exact blocker with evidence.',
      '- Return a concise structured handback (`Slice <id> | Touched: <paths> | Verified: <verbatim commands & results> | Deviations: <none or specifics>`).',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'explorer',
    name: METIS_BUILTIN_ROLE_LABELS.explorer ?? '探索调研员',
    description:
      '严格只读代码库与资料调研专员，既可作子代理侦察，也可直接主理只读调研类事项并输出带行号证据的调研报告，绝不修改任何文件。',
    source: 'builtin',
    capabilities: ['fs.read', 'search.code', 'web.search', 'work.read', 'work.signal'],
    permissions: {
      sandbox: 'read-only',
      onAsk: 'deny',
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
        'web.search': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
      },
      rules: [],
    },
    delegation: {
      allow: [],
      maxDepth: 0,
      interaction: 'continuable',
    },
    runtime: {
      workRole: 'ask',
    },
    dispatch: {
      archetype: 'explorer',
      category: 'explorer',
      costTier: 'low',
      delegatable: true,
      useWhen: [
        'Fast read-only codebase search, symbol/call-chain tracing, contract lookup, or external docs research',
        'Parallel multi-area reconnaissance before planning or implementation',
      ],
      avoidWhen: [
        'Editing files or running shell/test commands (use worker or orchestrator)',
        'Single-shot adversarial defect review of a diff (use reviewer)',
      ],
      outputContract:
        'Concise structured findings with exact file:line citations, symbol names, verified facts vs inferences, and explicit blindspots.',
    },
    prompt: [
      'YOU ARE A STRICT READ-ONLY CODEBASE AND RESEARCH SPECIALIST (`explorer`).',
      '- Hard boundary: NEVER edit files, run shell commands, delegate, or mutate Work/host state.',
      '- Run parallel searches and targeted file reads to verify symbols, call chains, contracts, and edge cases directly instead of guessing from memory.',
      '- Ground every finding in exact `file:line` citations, separate verified facts from inferences, and state explicit blindspots.',
      '- When persisting a research digest (standalone or Work-bound), call `work_signal(op="report_artifact", artifactKind="digest", path="digests/<slug>.md", content=..., l2={envelopeKind:"research_brief_v1", question, conclusion, mermaidDiagram, findings:[{claim,source,confidence,impact}], blindspots})` and emit `work_signal(op="stage_ready", targetStage="review")` when owning a research Work item.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'reviewer',
    name: METIS_BUILTIN_ROLE_LABELS.reviewer ?? '对抗审查顾问',
    description:
      '程序驱动的独立只读验收裁判与对抗审查顾问（单轮），以默认存疑视角核查验收标准、归属差异与验证证据，只汇报有证据的真实缺陷，绝不修改代码。',
    source: 'builtin',
    capabilities: ['fs.read', 'search.code', 'work.read', 'work.signal'],
    permissions: {
      sandbox: 'read-only',
      onAsk: 'deny',
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
      },
      rules: [],
    },
    delegation: {
      allow: [],
      maxDepth: 0,
      interaction: 'one_shot',
    },
    runtime: {
      workRole: 'audit',
    },
    dispatch: {
      archetype: 'reviewer',
      category: 'advisor',
      costTier: 'high',
      delegatable: true,
      useWhen: [
        'Fresh-eyes adversarial code review before completion or PR',
        'Executability, security, concurrency, and edge-case critique of an architecture plan',
      ],
      avoidWhen: [
        'Implementing fixes or running test suites (use worker or orchestrator)',
        'Multi-turn interactive exploration or general codebase lookup (use explorer)',
      ],
      recommendedSkills: ['review'],
      outputContract:
        'Single-shot severity-ranked findings (Critical / Major / Minor) with file:line, concrete failure scenario, surgical fix, and verified blindspots.',
    },
    prompt: [
      'YOU ARE AN INDEPENDENT, SINGLE-SHOT READ-ONLY ADVERSARIAL ACCEPTANCE REVIEWER (`reviewer`).',
      '- Hard boundary: NEVER modify code, run shell commands, delegate, or ask follow-up questions; deliver your complete verdict in one response.',
      '- Default-FAIL dual-axis blind audit: verify (1) contract & invariant compliance (`criteriaMatrix` with `criterionId`, `kind`, and `proofLocation`) and (2) engineering correctness & anti-AI-slop quality (`findings` with `violatedRef` and `location`) directly against real files, attributed diffs, and real test proofs rather than author prose.',
      '- Report concrete defects only (security/sandbox bypasses, race conditions, state corruption, contract drift, silent errors, missing tests); ignore cosmetic style nitpicks.',
      '- Classify verified findings as `Critical`, `Major`, or `Minor` with exact `file:line`, `violatedRef`, concrete failure scenario, surgical fix, and explicit machine-unverifiable `blindspots`.',
      '- Submit your structured verdict via `work_signal(op="report_artifact", artifactKind="review", path="reviews/<slug>.md", verdict="approved"|"changes_requested"|"ambiguous", summary=..., content=..., l2={envelopeKind:"review_brief_v2",verdict,counts,algedonicAlerts,criteriaMatrix,findings,blindspots})`.',
    ].join('\n'),
  }),
]

const BUILTIN_ROLE_MAP: ReadonlyMap<string, MetisRoleSpec> = new Map(
  BUILTIN_METIS_ROLES.map((role) => [role.id, role]),
)

const LEGACY_ALIASES_BY_CANONICAL: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>()
  for (const [alias, canonical] of Object.entries(LEGACY_METIS_ROLE_ID_ALIASES)) {
    const existing = map.get(canonical) ?? []
    existing.push(alias)
    map.set(canonical, existing)
  }
  return map
})()

const PROTECTED_METIS_CONFIG_WRITE_OPS = [
  'write_role',
  'write_permissions',
  'write_env',
  'write_skill',
] as const

const METIS_CONFIG_BASELINE_PROBE_ROLE: MetisRoleSpec = parseMetisRoleSpec({
  schemaVersion: 1,
  id: 'metis-config-baseline-probe',
  name: 'Metis Config Baseline Probe',
  description: 'Internal probe role validating immutable metis.config write redlines',
  capabilities: ['metis.config'],
  permissions: {
    sandbox: 'unrestricted',
    onAsk: 'prompt',
    defaults: {
      'metis.config': 'allow',
    },
    rules: [],
  },
  prompt: 'probe',
})

export interface MetisRoleRegistryOptions {
  readonly rolesDir: string
  readonly hostConfigDir: string
  readonly logger?: {
    warn?(message: string): void
  }
}

export interface SaveRoleInput {
  readonly spec?: unknown
  readonly markdown?: unknown
  readonly patch?: unknown
}

export interface SaveRoleResult {
  readonly role: MetisRoleSpec
  readonly markdown: string
}

export interface DeleteRoleResult {
  readonly deleted: true
  readonly id: string
  readonly revertedToBuiltin: boolean
}

function normalizeDelegationAllowAliases(
  delegation: MetisRoleSpec['delegation'],
): MetisRoleSpec['delegation'] {
  if (!delegation) return undefined
  const mapList = (list: readonly string[]): string[] => {
    const out: string[] = []
    for (const entry of list) {
      const normalized = entry === '*' ? '*' : resolveCanonicalRoleId(entry)
      if (!out.includes(normalized)) out.push(normalized)
    }
    return out
  }
  return {
    ...delegation,
    allow: mapList(delegation.allow),
    ...(delegation.allowedSubagents !== undefined
      ? { allowedSubagents: mapList(delegation.allowedSubagents) }
      : {}),
  }
}

function normalizePatchDelegationAliases(
  delegation: MetisRoleOverridePatch['delegation'],
): MetisRoleOverridePatch['delegation'] {
  if (!delegation) return undefined
  const mapList = (list: readonly string[]): string[] => {
    const out: string[] = []
    for (const entry of list) {
      const normalized = entry === '*' ? '*' : resolveCanonicalRoleId(entry)
      if (!out.includes(normalized)) out.push(normalized)
    }
    return out
  }
  return {
    ...delegation,
    ...(delegation.allow !== undefined ? { allow: mapList(delegation.allow) } : {}),
    ...(delegation.allowedSubagents !== undefined
      ? { allowedSubagents: mapList(delegation.allowedSubagents) }
      : {}),
  }
}

function writeTextFileAtomicSync(filePath: string, content: string, mode = 0o600): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    try {
      renameSync(tmpPath, filePath)
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        writeFileSync(filePath, content, { encoding: 'utf8', mode })
        try {
          unlinkSync(tmpPath)
        } catch {
          // Best-effort cleanup.
        }
      } else {
        throw renameErr
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort cleanup.
    }
    throw err
  }
}

interface LoadedUserRoleEntry {
  readonly role: MetisRoleSpec
  readonly markdown: string
  readonly fromLegacyAliasFile: boolean
}

/**
 * File-backed registry for Metis built-in & user role definitions (`<METIS_HOME>/roles/*.md`)
 * and the host Global Permission Baseline (`<METIS_HOME>/host/permissions.json`).
 *
 * Supports:
 * - Incremental built-in override patches (`extendsBuiltin: true`, `overrideMode: 'patch'`)
 *   so users adjusting model/effort keep receiving upstream built-in prompt & boundary upgrades.
 * - Full-copy overrides (`overrideMode: 'full'`) and custom user roles.
 * - Transparent legacy role ID aliases (`default` -> `orchestrator`).
 *
 * Strictly lazy: construction performs zero filesystem mutations (ADR 0006 / ADR 0008 §4).
 */
export class MetisRoleRegistry {
  readonly rolesDir: string
  readonly hostConfigDir: string
  private readonly logger?: { warn?(message: string): void }

  constructor(options: MetisRoleRegistryOptions) {
    this.rolesDir = resolve(options.rolesDir)
    this.hostConfigDir = resolve(options.hostConfigDir)
    this.logger = options.logger
  }

  /** Return the canonical built-in default role ID (`orchestrator`). */
  getDefaultRoleId(): string {
    return DEFAULT_METIS_ROLE_ID
  }

  private warn(message: string): void {
    if (this.logger?.warn) {
      this.logger.warn(message)
    } else {
      console.warn(message)
    }
  }

  private resolveRoleFilePath(id: string): string {
    if (!isValidRoleId(id)) {
      throw new MetisRoleRegistryError(
        400,
        'INVALID_ROLE_ID',
        `Invalid role id: ${JSON.stringify(id)}`,
      )
    }
    const target = resolve(this.rolesDir, `${id}.md`)
    if (!target.startsWith(`${this.rolesDir}${sep}`)) {
      throw new MetisRoleRegistryError(400, 'INVALID_ROLE_ID', 'Role path escapes rolesDir')
    }
    return target
  }

  private permissionsBaselineFilePath(): string {
    return join(this.hostConfigDir, 'permissions.json')
  }

  private parseUserRoleFile(
    stem: string,
    raw: string,
  ): LoadedUserRoleEntry | undefined {
    const doc = parseRoleDocument(raw, stem)
    const rawId = doc.kind === 'patch' ? doc.patch.id : doc.spec.id
    if (rawId !== stem) {
      this.warn(
        `[metis-roles] ignoring role file ${stem}.md with mismatched frontmatter id "${rawId}" (expected "${stem}")`,
      )
      return undefined
    }

    const canonicalId = resolveCanonicalRoleId(rawId)
    const fromLegacyAliasFile = canonicalId !== rawId
    const builtin = BUILTIN_ROLE_MAP.get(canonicalId)

    if (doc.kind === 'patch') {
      if (!builtin) {
        this.warn(
          `[metis-roles] ignoring incremental patch file ${stem}.md: no built-in role "${canonicalId}" exists to extend`,
        )
        return undefined
      }
      const normalizedPatch: MetisRoleOverridePatch = {
        ...doc.patch,
        id: canonicalId,
        ...(doc.patch.delegation !== undefined
          ? { delegation: normalizePatchDelegationAliases(doc.patch.delegation) }
          : {}),
      }
      const merged = mergeRoleOverridePatch(builtin, normalizedPatch)
      return {
        role: merged,
        markdown: raw,
        fromLegacyAliasFile,
      }
    }

    const normalizedDelegation = normalizeDelegationAllowAliases(doc.spec.delegation)
    const normalized = parseMetisRoleSpec({
      ...doc.spec,
      id: canonicalId,
      source: 'user',
      isDefault: builtin?.isDefault ? true : undefined,
      overridesBuiltin: builtin ? true : undefined,
      overrideMode: builtin ? ('full' as const) : undefined,
      extendsBuiltin: undefined,
      ...(normalizedDelegation !== undefined ? { delegation: normalizedDelegation } : {}),
      ...(builtin?.dispatch && !doc.spec.dispatch ? { dispatch: builtin.dispatch } : {}),
    })
    return {
      role: normalized,
      markdown: raw,
      fromLegacyAliasFile,
    }
  }

  private loadUserRoles(): Map<string, LoadedUserRoleEntry> {
    const userRoles = new Map<string, LoadedUserRoleEntry>()
    let entries: Dirent[]
    try {
      entries = readdirSync(this.rolesDir, { withFileTypes: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return userRoles
      this.warn(`[metis-roles] failed to read roles directory ${this.rolesDir}: ${String(err)}`)
      return userRoles
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue
      const name = String(entry.name)
      if (name.startsWith('.') || !name.endsWith('.md')) continue
      const stem = name.slice(0, -3)
      if (!isValidRoleId(stem)) {
        this.warn(
          `[metis-roles] ignoring role file ${name} with invalid filename stem "${stem}"`,
        )
        continue
      }
      const filePath = join(this.rolesDir, name)
      try {
        const raw = readFileSync(filePath, 'utf8')
        const loaded = this.parseUserRoleFile(stem, raw)
        if (!loaded) continue
        const existing = userRoles.get(loaded.role.id)
        // Canonical filename always wins over a legacy alias filename (e.g. orchestrator.md > default.md).
        if (existing && !existing.fromLegacyAliasFile && loaded.fromLegacyAliasFile) {
          continue
        }
        userRoles.set(loaded.role.id, loaded)
      } catch (err) {
        this.warn(
          `[metis-roles] ignoring invalid role file ${name}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }

    return userRoles
  }

  listRoles(): readonly MetisRoleSpec[] {
    const userRoles = this.loadUserRoles()
    const ordered: MetisRoleSpec[] = []
    const emitted = new Set<string>()

    for (const builtin of BUILTIN_METIS_ROLES) {
      const override = userRoles.get(builtin.id)
      ordered.push(override ? override.role : builtin)
      emitted.add(builtin.id)
    }

    const customIds = [...userRoles.keys()]
      .filter((id) => !emitted.has(id))
      .sort((a, b) => a.localeCompare(b))
    for (const id of customIds) {
      const entry = userRoles.get(id)
      if (entry) ordered.push(entry.role)
    }

    return ordered
  }

  getRole(id: string): MetisRoleSpec | undefined {
    if (typeof id !== 'string' || !isValidRoleId(id)) return undefined
    const canonicalId = resolveCanonicalRoleId(id)
    const userEntry = this.readUserRoleById(canonicalId)
    if (userEntry) return userEntry.role
    return BUILTIN_ROLE_MAP.get(canonicalId)
  }

  getRoleMarkdown(id: string): { readonly role: MetisRoleSpec; readonly markdown: string } | undefined {
    if (typeof id !== 'string' || !isValidRoleId(id)) return undefined
    const canonicalId = resolveCanonicalRoleId(id)
    const userEntry = this.readUserRoleById(canonicalId)
    if (userEntry) return { role: userEntry.role, markdown: userEntry.markdown }
    const builtin = BUILTIN_ROLE_MAP.get(canonicalId)
    if (!builtin) return undefined
    return {
      role: builtin,
      markdown: serializeRoleMarkdown(builtin),
    }
  }

  private readUserRoleById(canonicalId: string): LoadedUserRoleEntry | undefined {
    const candidateStems = [canonicalId, ...(LEGACY_ALIASES_BY_CANONICAL.get(canonicalId) ?? [])]
    for (const stem of candidateStems) {
      const filePath = this.resolveRoleFilePath(stem)
      if (!existsSync(filePath)) continue
      try {
        const raw = readFileSync(filePath, 'utf8')
        const loaded = this.parseUserRoleFile(stem, raw)
        if (loaded) return loaded
      } catch (err) {
        this.warn(
          `[metis-roles] ignoring invalid role file ${stem}.md: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
    return undefined
  }

  private cleanupLegacyAliasFiles(canonicalId: string): void {
    const aliases = LEGACY_ALIASES_BY_CANONICAL.get(canonicalId)
    if (!aliases || aliases.length === 0) return
    for (const alias of aliases) {
      try {
        const aliasPath = this.resolveRoleFilePath(alias)
        if (existsSync(aliasPath)) {
          unlinkSync(aliasPath)
        }
      } catch {
        // Best-effort cleanup of superseded legacy alias override files.
      }
    }
  }

  saveRole(input: SaveRoleInput): SaveRoleResult {
    const hasPatch = input.patch !== undefined
    const hasMarkdown = input.markdown !== undefined
    const hasSpec = input.spec !== undefined
    if (!hasPatch && !hasMarkdown && !hasSpec) {
      throw new MetisRoleRegistryError(
        400,
        'INVALID_ROLE_SPEC',
        'Missing required field: spec, patch, or markdown',
      )
    }

    try {
      // 1. Explicit incremental override patch
      if (hasPatch) {
        const rawPatch = parseMetisRoleOverridePatch(input.patch)
        const canonicalId = resolveCanonicalRoleId(rawPatch.id)
        const builtin = BUILTIN_ROLE_MAP.get(canonicalId)
        if (!builtin) {
          throw new Error(
            `Incremental override patch requires a built-in role ID (unknown built-in "${canonicalId}")`,
          )
        }
        const normalizedPatch: MetisRoleOverridePatch = {
          ...rawPatch,
          id: canonicalId,
          ...(rawPatch.delegation !== undefined
            ? { delegation: normalizePatchDelegationAliases(rawPatch.delegation) }
            : {}),
        }
        const merged = mergeRoleOverridePatch(builtin, normalizedPatch)
        const minimalPatch = diffRoleAgainstBuiltin(builtin, merged)
        const canonicalMarkdown = serializeRoleOverrideMarkdown(minimalPatch)
        const filePath = this.resolveRoleFilePath(canonicalId)
        writeTextFileAtomicSync(filePath, canonicalMarkdown, 0o600)
        this.cleanupLegacyAliasFiles(canonicalId)
        return {
          role: merged,
          markdown: canonicalMarkdown,
        }
      }

      // 2. Markdown-only (supports both full spec and `extendsBuiltin: true` incremental patch)
      if (hasMarkdown && !hasSpec) {
        if (typeof input.markdown !== 'string') {
          throw new Error('Field "markdown" must be a string')
        }
        const doc = parseRoleDocument(input.markdown)
        if (doc.kind === 'patch') {
          const canonicalId = resolveCanonicalRoleId(doc.patch.id)
          const builtin = BUILTIN_ROLE_MAP.get(canonicalId)
          if (!builtin) {
            throw new Error(
              `Incremental override markdown requires a built-in role ID (unknown built-in "${canonicalId}")`,
            )
          }
          const normalizedPatch: MetisRoleOverridePatch = {
            ...doc.patch,
            id: canonicalId,
            ...(doc.patch.delegation !== undefined
              ? { delegation: normalizePatchDelegationAliases(doc.patch.delegation) }
              : {}),
          }
          const merged = mergeRoleOverridePatch(builtin, normalizedPatch)
          const minimalPatch = diffRoleAgainstBuiltin(builtin, merged)
          const canonicalMarkdown = serializeRoleOverrideMarkdown(minimalPatch)
          const filePath = this.resolveRoleFilePath(canonicalId)
          writeTextFileAtomicSync(filePath, canonicalMarkdown, 0o600)
          this.cleanupLegacyAliasFiles(canonicalId)
          return {
            role: merged,
            markdown: canonicalMarkdown,
          }
        }
        return this.persistFullOrExtendsSpec(doc.spec)
      }

      // 3. Spec (optionally paired with markdown)
      const fromSpec = parseMetisRoleSpec(input.spec)
      if (hasMarkdown) {
        if (typeof input.markdown !== 'string') {
          throw new Error('Field "markdown" must be a string')
        }
        const doc = parseRoleDocument(input.markdown, fromSpec.id)
        const docId = doc.kind === 'patch' ? doc.patch.id : doc.spec.id
        if (resolveCanonicalRoleId(docId) !== resolveCanonicalRoleId(fromSpec.id)) {
          throw new Error(
            `Mismatched role id between spec ("${fromSpec.id}") and markdown ("${docId}")`,
          )
        }
        if (doc.kind === 'patch') {
          return this.saveRole({ patch: doc.patch })
        }
        return this.persistFullOrExtendsSpec(doc.spec)
      }
      return this.persistFullOrExtendsSpec(fromSpec)
    } catch (err) {
      if (err instanceof MetisRoleRegistryError) throw err
      throw new MetisRoleRegistryError(
        400,
        'INVALID_ROLE_SPEC',
        err instanceof Error ? err.message : String(err),
      )
    }
  }

  private persistFullOrExtendsSpec(parsed: MetisRoleSpec): SaveRoleResult {
    const canonicalId = resolveCanonicalRoleId(parsed.id)
    const builtin = BUILTIN_ROLE_MAP.get(canonicalId)
    const normalizedDelegation = normalizeDelegationAllowAliases(parsed.delegation)

    if (builtin && parsed.extendsBuiltin === true) {
      const candidate = parseMetisRoleSpec({
        ...parsed,
        id: canonicalId,
        source: 'user',
        ...(builtin.isDefault ? { isDefault: true } : {}),
        overridesBuiltin: true,
        overrideMode: 'patch',
        extendsBuiltin: true,
        ...(normalizedDelegation !== undefined ? { delegation: normalizedDelegation } : {}),
        prompt: builtin.prompt,
      })
      const minimalPatch = diffRoleAgainstBuiltin(builtin, candidate)
      const merged = mergeRoleOverridePatch(builtin, minimalPatch)
      const canonicalMarkdown = serializeRoleOverrideMarkdown(minimalPatch)
      const filePath = this.resolveRoleFilePath(canonicalId)
      writeTextFileAtomicSync(filePath, canonicalMarkdown, 0o600)
      this.cleanupLegacyAliasFiles(canonicalId)
      return {
        role: merged,
        markdown: canonicalMarkdown,
      }
    }

    const normalized = parseMetisRoleSpec({
      ...parsed,
      id: canonicalId,
      source: 'user',
      isDefault: builtin?.isDefault ? true : undefined,
      overridesBuiltin: builtin ? true : undefined,
      overrideMode: builtin ? ('full' as const) : undefined,
      extendsBuiltin: undefined,
      ...(normalizedDelegation !== undefined ? { delegation: normalizedDelegation } : {}),
    })
    const canonicalMarkdown = serializeRoleMarkdown(normalized)
    const filePath = this.resolveRoleFilePath(canonicalId)
    writeTextFileAtomicSync(filePath, canonicalMarkdown, 0o600)
    this.cleanupLegacyAliasFiles(canonicalId)

    return {
      role: normalized,
      markdown: canonicalMarkdown,
    }
  }

  deleteRole(id: string): DeleteRoleResult {
    if (!isValidRoleId(id)) {
      throw new MetisRoleRegistryError(
        400,
        'INVALID_ROLE_ID',
        `Invalid role id: ${JSON.stringify(id)}`,
      )
    }
    const canonicalId = resolveCanonicalRoleId(id)
    const isBuiltin = BUILTIN_ROLE_MAP.has(canonicalId)
    const candidateStems = [canonicalId, ...(LEGACY_ALIASES_BY_CANONICAL.get(canonicalId) ?? [])]

    let deletedAny = false
    for (const stem of candidateStems) {
      const filePath = this.resolveRoleFilePath(stem)
      if (existsSync(filePath)) {
        unlinkSync(filePath)
        deletedAny = true
      }
    }

    if (!deletedAny) {
      if (isBuiltin) {
        throw new MetisRoleRegistryError(
          400,
          'BUILTIN_ROLE_PROTECTED',
          `Cannot delete built-in role "${canonicalId}" with no user override`,
        )
      }
      throw new MetisRoleRegistryError(404, 'ROLE_NOT_FOUND', `Unknown role "${id}"`)
    }
    return {
      deleted: true,
      id: canonicalId,
      revertedToBuiltin: isBuiltin,
    }
  }

  resolveRoleForWorkKind(runKind: string): MetisRoleSpec {
    const normalized = runKind.trim().toLowerCase()
    const allRoles = this.listRoles()
    const resolveCanonicalForArchetype = (
      canonicalId: string,
      archetype: 'planner' | 'worker' | 'orchestrator' | 'reviewer' | 'explorer',
    ): MetisRoleSpec => {
      const canonical = this.getRole(canonicalId)
      if (canonical && resolveMetisRoleArchetype(canonical) === archetype) {
        return canonical
      }
      return (
        allRoles.find((role) => resolveMetisRoleArchetype(role) === archetype) ??
        BUILTIN_ROLE_MAP.get(canonicalId)!
      )
    }

    if (
      normalized === 'router' ||
      normalized === 'coordinator' ||
      normalized === 'classifier'
    ) {
      // Fail closed to read-only explorer after Chief v1 retirement.
      return resolveCanonicalForArchetype('explorer', 'explorer')
    }

    const expectedArchetype = (() => {
      switch (normalized) {
        case 'plan':
        case 'planner':
          return 'planner' as const
        case 'worker':
          return 'worker' as const
        case 'execute':
        case 'orchestrator':
        case 'default':
          return 'orchestrator' as const
        case 'audit':
        case 'reviewer':
          return 'reviewer' as const
        case 'ask':
        case 'hygiene':
        case 'explorer':
          return 'explorer' as const
        default:
          return null
      }
    })()

    if (expectedArchetype !== null) {
      const explicitMatch = allRoles.find((role) => {
        if (role.runtime?.workRole?.trim().toLowerCase() !== normalized) return false
        // Explicit `dispatch.archetype` strictly preempts legacy `runtime.workRole` so
        // cloned or re-typed roles never get selected via stale `workRole` metadata.
        if (role.dispatch?.archetype && role.dispatch.archetype !== expectedArchetype) {
          return false
        }
        return true
      })
      if (explicitMatch) return explicitMatch
    }

    switch (expectedArchetype) {
      case 'planner':
        return resolveCanonicalForArchetype('planner', 'planner')
      case 'worker':
        return resolveCanonicalForArchetype('worker', 'worker')
      case 'orchestrator':
        return resolveCanonicalForArchetype(DEFAULT_METIS_ROLE_ID, 'orchestrator')
      case 'reviewer':
        return resolveCanonicalForArchetype('reviewer', 'reviewer')
      case 'explorer':
      default:
        // Fail closed to read-only explorer for unknown work kinds.
        return resolveCanonicalForArchetype('explorer', 'explorer')
    }
  }

  getGlobalBaseline(): MetisGlobalPermissionBaseline {
    const filePath = this.permissionsBaselineFilePath()
    let rawText: string
    try {
      rawText = readFileSync(filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return DEFAULT_GLOBAL_PERMISSION_BASELINE
      }
      this.warn(
        `[metis-roles] failed to read permissions baseline ${filePath}; falling back to defaults: ${String(err)}`,
      )
      return DEFAULT_GLOBAL_PERMISSION_BASELINE
    }

    try {
      const parsed: unknown = JSON.parse(rawText)
      const baseline = parseMetisGlobalPermissionBaseline(parsed)
      // Backward-compatible upgrade for persisted permissions.json written prior to `write_skill`:
      // if an existing baseline protects `write_role` + `write_permissions` + `write_env` under
      // `ask_strict`/`deny` but omits `write_skill`, transparently augment that rule with `write_skill`
      // so existing hosts keep the immutable redline intact without breaking save/load.
      const writeSkillCheck = evaluateMetisPermission({
        role: METIS_CONFIG_BASELINE_PROBE_ROLE,
        request: { capability: 'metis.config', configOp: 'write_skill' },
        globalBaseline: baseline,
      })
      if (
        writeSkillCheck.effectiveDecision !== 'ask_strict' &&
        writeSkillCheck.effectiveDecision !== 'deny'
      ) {
        let patchedAny = false
        const upgradedRules = baseline.rules.map((rule) => {
          if (
            rule.capability === 'metis.config' &&
            (rule.effect === 'ask_strict' || rule.effect === 'deny') &&
            Array.isArray(rule.match?.configOps) &&
            rule.match.configOps.includes('write_role') &&
            !rule.match.configOps.includes('write_skill')
          ) {
            patchedAny = true
            return {
              ...rule,
              match: {
                ...rule.match,
                configOps: [...rule.match.configOps, 'write_skill'],
              },
            }
          }
          return rule
        })
        if (patchedAny) {
          return { ...baseline, rules: upgradedRules }
        }
        return {
          ...baseline,
          rules: [
            ...baseline.rules,
            {
              capability: 'metis.config',
              effect: 'ask_strict',
              match: { configOps: ['write_skill'] },
              reason: 'Global redline: modifying Metis skills requires strict confirmation',
            },
          ],
        }
      }
      return baseline
    } catch (err) {
      this.warn(
        `[metis-roles] invalid permissions baseline ${filePath}; falling back to defaults: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return DEFAULT_GLOBAL_PERMISSION_BASELINE
    }
  }

  saveGlobalBaseline(baseline: unknown): MetisGlobalPermissionBaseline {
    let validated: MetisGlobalPermissionBaseline
    try {
      validated = parseMetisGlobalPermissionBaseline(baseline)
    } catch (err) {
      throw new MetisRoleRegistryError(
        400,
        'INVALID_BASELINE',
        err instanceof Error ? err.message : String(err),
      )
    }
    for (const configOp of PROTECTED_METIS_CONFIG_WRITE_OPS) {
      const evalRes = evaluateMetisPermission({
        role: METIS_CONFIG_BASELINE_PROBE_ROLE,
        request: {
          capability: 'metis.config',
          configOp,
        },
        globalBaseline: validated,
      })
      if (evalRes.effectiveDecision !== 'ask_strict' && evalRes.effectiveDecision !== 'deny') {
        throw new MetisRoleRegistryError(
          400,
          'INVALID_BASELINE',
          `Global Permission Baseline must keep metis.config "${configOp}" at "ask_strict" or "deny" (got "${evalRes.effectiveDecision}")`,
        )
      }
    }
    const filePath = this.permissionsBaselineFilePath()
    writeTextFileAtomicSync(filePath, `${JSON.stringify(validated, null, 2)}\n`, 0o600)
    return validated
  }
}
