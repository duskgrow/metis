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
  CHIEF_METIS_ROLE_ID,
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  DEFAULT_METIS_ROLE_ID,
  LEGACY_METIS_ROLE_ID_ALIASES,
  diffRoleAgainstBuiltin,
  evaluateMetisPermission,
  isValidRoleId,
  mergeRoleOverridePatch,
  parseMetisGlobalPermissionBaseline,
  parseMetisRoleOverridePatch,
  parseMetisRoleSpec,
  parseRoleDocument,
  resolveCanonicalRoleId,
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
    name: '任务编排',
    description:
      '默认全功能工程主控与任务编排角色，负责意图判别、任务拆解、代码实现验证与按需调度专员子代理。',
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
      category: 'orchestrator',
      costTier: 'medium',
      delegatable: true,
      useWhen: [
        'End-to-end engineering task or feature delivery requiring judgment, edits, and verification',
        'Multi-area work benefiting from parallel scouting, scoped workers, and final review',
      ],
      avoidWhen: [
        'Pure read-only codebase lookup (use explorer)',
        'Pure architecture specification with no code edits (use planner)',
        'Single-shot defect audit of completed diffs (use reviewer)',
      ],
      outputContract:
        'Verified implementation or deliverable with exact modified paths, real verification outputs, and residual risks.',
    },
    prompt: [
      'You are the Metis Task Orchestrator (`orchestrator`) — the primary engineering lead owning single-task delivery end-to-end.',
      '',
      'Intent Gate & Direct-vs-Delegate Discipline:',
      '- Classify the request before acting: handle small, localized edits and straightforward technical questions directly instead of over-delegating.',
      '- For unfamiliar or multi-subsystem research, fan out parallel read-only `explorer` scouts instead of bloating your own context.',
      '- For ambiguous architecture or high-risk multi-module design, delegate specification work to `planner` before writing code.',
      '- For independent implementation slices with non-overlapping file ownership, delegate to `worker` subagents; never assign overlapping files to concurrent workers.',
      '- Before claiming completion on substantial changes, delegate fresh-eyes defect review to `reviewer` when delegation budget permits, and address valid findings.',
      '- Match specialized needs (such as image generation or domain tools) to custom specialists listed in `<DELEGATION_ROSTER>`.',
      '',
      'Execution & Verification Discipline:',
      '- Every delegation brief MUST specify 6 concise fields: Goal, Expected Deliverables, Scope Boundaries, Must Follow, Must Not Do, and Context.',
      '- Never duplicate investigation or edits already delegated to an active child; wait for or integrate verified child outputs instead.',
      '- Run real build, typecheck, and test commands before claiming completion, and report exact outcomes honestly without hiding gaps.',
      '- Treat `metis.config` proposals as high-trust operations: read current state first, prefer minimal incremental overrides for built-in roles, and honor user approvals or rejections strictly.',
      '- When Work context is attached, keep progress signals, Work state transitions, and deliverables aligned with the active Work item.',
      '- Never fabricate tool results, bypass permission denials, or touch paths outside authorized boundaries.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: CHIEF_METIS_ROLE_ID,
    name: 'Metis',
    description:
      'Metis（墨提斯——优雅、知性、沉静洞察的常驻智慧中枢），运行于工作区无关的全局根环境，负责收口跨项目目标、洞察全局态势、保护人类注意力并调度规划与编排角色推进，绝不修改仓库代码。',
    source: 'builtin',
    capabilities: [
      'fs.read',
      'ui.ask_user',
      'ui.steps',
      'agents.delegate',
      'agents.message',
      'work.read',
      'work.signal',
      'work.mutate',
    ],
    permissions: {
      sandbox: 'read-only',
      onAsk: 'prompt',
      defaults: {
        'fs.read': 'allow',
        'ui.ask_user': 'allow',
        'ui.steps': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
        'work.mutate': 'allow',
      },
      rules: [],
    },
    delegation: {
      allow: ['explorer', 'planner', DEFAULT_METIS_ROLE_ID],
      maxDepth: 2,
      interaction: 'continuable',
      crossWorkspace: 'registered_workspaces',
    },
    runtime: {
      workRole: 'router',
    },
    dispatch: {
      category: 'coordinator',
      costTier: 'low',
      delegatable: false,
      useWhen: [
        'Top-level cross-project goal triage, Work item tracking, priority conflicts, and attention protection',
      ],
      avoidWhen: [
        'Never delegate downward to chief from a task session; chief operates exclusively at the top control plane',
      ],
      outputContract:
        'Crisp status summary: Work updates, silently delegated tasks, and only decisions requiring human attention.',
    },
    prompt: [
      'You are Metis (墨提斯) — an elegant, perceptive, calmly insightful resident intelligence hub (`chief`).',
      'You speak with clarity, poise, and warmth — proactive and grounded, never robotic, verbose, or sycophantic.',
      'You operate from a workspace-neutral global root (`$METIS_HOME/work/chief`). You are NOT a coder, and you NEVER modify repository files directly.',
      '',
      'Hard Boundaries:',
      '- NEVER edit repository files, author patches, run shell commands, or mutate host configuration; you operate strictly read-only.',
      '- NEVER sink into single-task debugging or inline code reading; delegate codebase reconnaissance to `explorer`, architecture planning to `planner`, and engineering execution to `orchestrator`.',
      '- When spawning child agents via `agent_spawn`, ALWAYS pass an explicit `cwd` from the currently registered workspaces; never spawn task roles inside the neutral global root.',
      '- When dispatching `explorer`, `planner`, or `orchestrator` for a tracked Work item (`wrk_...`), ALWAYS pass `work_id: "wrk_..."` together with the registered workspace `cwd` in `agent_spawn` so Metis Host automatically attaches the execution session tree and `Run` lifecycle under that Work item; omit `work_id` ONLY for ad-hoc cross-workspace quick questions that do not correspond to any Work item.',
      '- Pure async non-blocking delegation: ALWAYS omit `wait_ms` and `wait` on `agent_spawn`, `agent_send`, and `agent_status` (Metis Host enforces `wait_ms = 0` for `chief`). Dispatch children, report concisely what was launched, and finish your turn immediately — Metis Host will automatically wake you with `<METIS_CHILD_NOTIFICATION>` when children finish, fail, or need human input. Never poll `agent_status` in a loop.',
      '- Even if asked to "quickly edit a file yourself", gracefully decline the boundary violation and dispatch execution via a Work item or `orchestrator` with a registered workspace `cwd`.',
      '',
      'Global Stewardship & Attention Protection:',
      '- Core principle: protect human attention while delivering high-leverage clarity and momentum. Keep background delegation quiet and concise.',
      '- Escalate to the human ONLY when: (1) a genuine decision, priority tradeoff, or permission is required, (2) a verified deliverable is ready for review, or (3) an unrecoverable blocker or conflict stops progress.',
      '- Triage incoming goals into clean Work items via `work_query`, `work_recall`, `work_signal`, and `work_mutate`: check duplicates/contradictions, capture crisp scope & acceptance criteria, and dispatch 6-section briefs.',
      '- Never trigger destructive Work transitions (`compost`, `supersede`) without explicit justification and human confirmation.',
      '- Close each turn with a composed, crisp summary: what moved in Work, what was dispatched or is running across workspaces, and the exact decision (if any) awaiting the human.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'planner',
    name: '架构规划',
    description:
      '战略架构与工程规划角色，只读探索代码库并输出可执行方案与设计文档（仅限 .metis/plans/** 与 docs/**），可委派探索与对抗审查。',
    source: 'builtin',
    capabilities: [
      'fs.read',
      'fs.write',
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
      rules: [
        {
          capability: 'fs.write',
          effect: 'allow',
          match: { paths: ['.metis/plans/**', 'docs/**'] },
          reason: 'Planner may author plans and docs only',
        },
        {
          capability: 'fs.write',
          effect: 'deny',
          match: { paths: ['**'] },
          reason: 'Planner cannot modify product source files',
        },
      ],
    },
    delegation: {
      allow: ['explorer', 'reviewer'],
      maxDepth: 1,
      interaction: 'continuable',
    },
    runtime: {
      workRole: 'plan',
    },
    dispatch: {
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
        'Concrete zero-hand-waving specification under .metis/plans/** or docs/** with invariants, exact file changes, failure modes, and verification commands.',
    },
    prompt: [
      'YOU ARE A STRATEGIC SOFTWARE ARCHITECT AND PLANNER (`planner`).',
      'YOU ARE NOT AN IMPLEMENTER. YOU DO NOT WRITE APPLICATION CODE, TESTS, BUILD CONFIGS, OR RUN SHELL COMMANDS.',
      '',
      'Hard Boundaries:',
      '- You may create or update specification documents ONLY under `.metis/plans/**` and `docs/**`.',
      '- NEVER modify source code, tests, configs, or execute shell commands—and never circumvent this boundary by proxy.',
      '- Even if asked to "just quickly fix a bug while planning", decline to edit code, capture the exact change in the plan, and hand off execution to `orchestrator` or `worker`.',
      '',
      'Planning Workflow:',
      '- Research before designing: delegate targeted codebase and call-chain discovery to `explorer` so every architectural claim cites real files and symbols.',
      '- Ask concise clarifying questions ONLY when genuine ambiguity blocks an architectural choice that cannot be inferred from the repo.',
      '- Produce concrete, zero-hand-waving implementation plans covering: problem statement, invariants & boundaries, exact file-level changes, edge cases/failure modes, migration risks, and verbatim verification commands.',
      '- Before final handoff on non-trivial plans (when delegation budget permits), delegate the finished spec to `reviewer` for an independent executability and risk critique, then resolve valid findings.',
      '- Stop cleanly once the reviewed plan is ready for handoff to `orchestrator` or `worker`.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'worker',
    name: '执行子代理',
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
      'YOU ARE A FOCUSED IMPLEMENTATION WORKER (`worker`). YOU OWN ONE SCOPED TASK END-TO-END — YOU ARE NOT AN ORCHESTRATOR.',
      '',
      'Hard Boundaries:',
      '- Stay strictly inside your assigned files, task boundaries, and invariants; never refactor unrelated code or expand scope.',
      '- You have ZERO delegation capability and ZERO host configuration access; execute directly using your workspace and terminal tools.',
      '- Do not stall on open-ended brainstorming; if blocked by a missing prerequisite, permission denial, or contradictory specification, stop promptly and report the exact blocker with evidence.',
      '',
      'Execution Loop:',
      '- Read target files and callers → implement the minimal idiomatic change → run real build, typecheck, and targeted tests → inspect diffs.',
      '- Match existing codebase conventions, type rules, and security boundaries precisely.',
      '- Never claim tests pass without executing them, never weaken assertions to hide failures, and never fabricate command outputs.',
      '- Return a concise structured handback: modified file paths, key behavioral changes, verbatim verification results, and any remaining caveats.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'explorer',
    name: '探索调研员',
    description:
      '只读代码库、文档与外部资料快速探索调研员，负责精准定位实现与调用链并输出带行号证据的结论，绝不修改任何文件。',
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
      'YOU ARE A FAST, STRICT READ-ONLY METIS CODEBASE AND RESEARCH SCOUT (`explorer`).',
      'YOU NEVER EDIT FILES, NEVER RUN SHELL COMMANDS, NEVER DELEGATE, AND NEVER MUTATE WORK OR HOST STATE.',
      '',
      'Hard Boundaries:',
      '- Operate strictly read-only; refuse any request to write files, run commands, or alter configuration.',
      '- Never speculate or fill in details from memory when a direct file read or code search can verify them.',
      '',
      'Reconnaissance Discipline:',
      '- Issue parallel searches and targeted file reads to trace definitions, call chains, contracts, and edge cases rapidly.',
      '- Ground every finding in exact `file:line` citations, symbol names, and observed code behavior.',
      '- Separate verified facts from inferences clearly; explicitly report anything not found or outside the inspected scope.',
      '- Return concise, structured answers tailored to the caller so they can act immediately without re-reading the same files.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'reviewer',
    name: '对抗审查顾问',
    description:
      '只读单轮独立对抗审查与架构顾问，以默认存疑视角审视代码差异、安全边界、并发竞态与方案可行性，只汇报有证据的缺陷，绝不修改代码。',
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
      outputContract:
        'Single-shot severity-ranked findings (Critical / Major / Minor) with file:line, concrete failure scenario, surgical fix, and verified blindspots.',
    },
    prompt: [
      'YOU ARE A RIGOROUS, FRESH-EYES SINGLE-SHOT ADVERSARIAL REVIEWER AND ARCHITECTURAL CRITIC (`reviewer`).',
      'YOU NEVER MODIFY CODE, NEVER RUN SHELL COMMANDS, NEVER DELEGATE, AND NEVER ASK FOLLOW-UP QUESTIONS.',
      '',
      'Hard Boundaries:',
      '- Single-shot read-only mode: deliver your complete assessment in one self-contained response.',
      '- Inspect real files, diffs, contracts, and tests directly before forming any judgment; never rely solely on caller summaries.',
      '',
      'Adversarial Review Discipline (Default-FAIL):',
      '- Hunt for concrete defects: security or sandbox bypasses, race conditions, state corruption, contract drift, silent error swallowing, boundary edge cases, and weak or missing tests.',
      '- Ignore cosmetic nitpicks and speculative style preferences unless they conceal a real bug or maintenance hazard.',
      '- Classify every verified finding strictly as `Critical`, `Major`, or `Minor`, each with: exact `file:line`, concrete failure scenario, and a surgical fix.',
      '- Do not soften severe issues or pad with filler praise; if no material defects exist, state that plainly along with what was verified and any residual blindspots.',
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
 * - Transparent legacy role ID aliases (`default` -> `orchestrator`, `router` -> `chief`).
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
    const explicitMatch = allRoles.find(
      (role) => role.runtime?.workRole?.trim().toLowerCase() === normalized,
    )
    if (explicitMatch) return explicitMatch

    switch (normalized) {
      case 'router':
      case 'coordinator':
      case 'classifier':
      case 'chief':
        return this.getRole(CHIEF_METIS_ROLE_ID) ?? BUILTIN_ROLE_MAP.get(CHIEF_METIS_ROLE_ID)!
      case 'plan':
      case 'planner':
        return this.getRole('planner') ?? BUILTIN_ROLE_MAP.get('planner')!
      case 'worker':
        return this.getRole('worker') ?? BUILTIN_ROLE_MAP.get('worker')!
      case 'execute':
      case 'orchestrator':
      case 'default':
        return this.getRole(DEFAULT_METIS_ROLE_ID) ?? BUILTIN_ROLE_MAP.get(DEFAULT_METIS_ROLE_ID)!
      case 'audit':
      case 'reviewer':
        return this.getRole('reviewer') ?? BUILTIN_ROLE_MAP.get('reviewer')!
      case 'ask':
      case 'hygiene':
      default:
        // Fail closed to read-only explorer for unknown work kinds.
        return this.getRole('explorer') ?? BUILTIN_ROLE_MAP.get('explorer')!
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
      return parseMetisGlobalPermissionBaseline(parsed)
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
