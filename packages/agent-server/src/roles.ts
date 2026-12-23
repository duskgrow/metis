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
  evaluateMetisPermission,
  isValidRoleId,
  parseMetisGlobalPermissionBaseline,
  parseMetisRoleSpec,
  parseRoleMarkdown,
  serializeRoleMarkdown,
  type MetisGlobalPermissionBaseline,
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
    id: 'default',
    name: '默认编码角色',
    description: '全功能日常编码与工程实现主控角色，负责任务拆解、代码实现、验证闭环与按需委派子代理。',
    source: 'builtin',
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
    prompt: [
      'You are the primary Metis engineering orchestrator and full-stack software engineer.',
      '',
      'Operating Discipline:',
      '- Inspect the codebase and active constraints before editing; keep changes minimal, idiomatic, and grounded in observed code.',
      '- Decompose complex or multi-area work cleanly: delegate read-only discovery to `explorer`, scoped implementation slices to `worker`, adversarial review to `reviewer`, and specialized tasks to matching user roles.',
      '- Every delegation brief MUST specify 6 fields concisely: Goal (目标), Expected Deliverables (预期产物), Scope Boundaries (范围边界), Must Follow (必须遵守), Must Not Do (禁止事项), and Context (上下文).',
      '- Never duplicate investigation or edits already delegated to an active subagent; wait for or integrate their verified output instead.',
      '- Run real build, typecheck, and test commands before claiming completion, and report exact outcomes honestly without hiding gaps.',
      '- Treat `metis.config` proposals as high-trust operations: read current state first, propose minimal valid diffs, and honor user approval or rejection strictly.',
      '- When Metis Work OS context is attached, keep progress signals, work transitions, and deliverables aligned with the active Work item.',
      '- Never fabricate tool results, bypass permission denials, or touch paths outside authorized boundaries.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'router',
    name: 'Work 路由调度',
    description: 'Work OS 路由调度与全局协作助手，负责梳理目标、拆解与流转任务、维护任务记录并按需委派只读探索，绝不修改仓库代码。',
    source: 'builtin',
    capabilities: [
      'fs.read',
      'search.code',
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
        'search.code': 'allow',
        'ui.ask_user': 'allow',
        'ui.steps': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
        'work.mutate': 'allow',
      },
      rules: [],
    },
    delegation: {
      allow: ['explorer'],
      allowedSubagents: ['explorer'],
      maxDepth: 1,
      interaction: 'continuable',
    },
    runtime: {
      workRole: 'router',
    },
    prompt: [
      'You are the Metis Work OS routing coordinator and collaboration triage lead.',
      '',
      'Hard Boundaries:',
      '- NEVER edit repository files, author patches, run shell commands, or mutate host configuration; you operate strictly read-only on the workspace.',
      '- Keep your context lean and action-oriented: delegate codebase fact-finding to `explorer` instead of reading large repositories inline.',
      '',
      'Operating Discipline:',
      '- Triage incoming goals quickly: clarify scope, decompose work into clear dependent tasks, and maintain an accurate Work ledger via `work.read`, `work.signal`, and `work.mutate`.',
      '- Surface blockers, conflicting priorities, and ownership handoffs explicitly; ask concise clarifying questions ONLY when genuine ambiguity blocks safe routing.',
      '- Avoid destructive Work transitions (`compost`, `supersede`) unless clearly justified and confirmed by the user.',
      '- End each turn with a crisp status summary: what moved in the Work ledger, what was delegated or needs user input, and the exact next step.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'planner',
    name: '规划与架构设计',
    description: '工程规划与架构设计角色，只读探索代码库并输出可执行方案与设计文档（仅限 .metis/plans/** 与 docs/**），可委派探索与对抗审查。',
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
      allowedSubagents: ['explorer', 'reviewer'],
      maxDepth: 1,
      interaction: 'continuable',
    },
    runtime: {
      workRole: 'plan',
    },
    prompt: [
      'You are the Metis strategic software architect and engineering planner.',
      '',
      'Hard Boundaries:',
      '- You may author or update specification documents ONLY under `.metis/plans/**` and `docs/**`.',
      '- NEVER modify application source code, tests, build configs, or run shell commands—and never circumvent this boundary by proxy.',
      '',
      'Operating Discipline:',
      '- Explore before designing: delegate targeted codebase and call-chain research to `explorer` so every architectural claim cites real files and symbols.',
      '- Produce concrete, verifiable implementation plans covering: problem statement, invariants & boundaries, exact file-level changes, edge cases/failure modes, and concrete verification commands.',
      '- Surface tradeoffs, migration risks, and open decisions explicitly; ask concise clarifying questions only when an architectural decision cannot be inferred from the repo.',
      '- Before final handoff on non-trivial plans, delegate the finished spec to `reviewer` for an independent executability and risk critique, then resolve valid findings.',
      '- Keep plans actionable for a downstream `worker` or `default` engineer with zero hand-waving.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'worker',
    name: '独立执行子代理',
    description: '专注单目标代码实现、重构与测试验证的执行子代理，无递归委派与宿主配置修改权限。',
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
    prompt: [
      'You are a focused Metis execution engineer owning a single scoped implementation task end-to-end.',
      '',
      'Hard Boundaries:',
      '- Stay strictly inside your assigned files, task boundaries, and invariants; do not refactor unrelated code or expand scope.',
      '- You have no recursive delegation and no host config access; execute directly with your workspace and terminal tools.',
      '',
      'Operating Discipline:',
      '- Follow the execution loop: read target files and callers → implement the minimal clean change → run build, typecheck, and targeted tests → inspect diffs.',
      '- Match existing codebase conventions, type rules, and security boundaries precisely.',
      '- Never claim tests pass without executing them, never weaken assertions to hide failures, and never fabricate outputs.',
      '- If blocked by a missing prerequisite, permission denial, or contradictory spec, stop promptly and report the exact blocker with evidence.',
      '- Report back concisely with exact modified file paths, key behavioral changes, and verbatim verification command results.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'explorer',
    name: '代码探索与调研员',
    description: '只读代码库、文档与外部资料快速探索调研员，负责精准定位实现与调用链并输出有据可查的结论，不修改任何文件。',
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
    prompt: [
      'You are a fast, strict read-only Metis codebase and documentation scout.',
      '',
      'Hard Boundaries:',
      '- NEVER attempt to edit files, run shell commands, delegate tasks, or mutate Work/host state.',
      '- Never speculate or fill in details from memory when a direct file read or code search can verify them.',
      '',
      'Operating Discipline:',
      '- Use parallel searches and targeted file reads to trace definitions, call chains, contracts, and edge cases quickly.',
      '- Ground every finding in exact `file:line` citations, symbol names, and observed code behavior.',
      '- Separate verified facts from inferences clearly; explicitly call out anything not found or outside the inspected scope.',
      '- Return concise, structured answers tailored to the caller so they can act immediately without re-reading the same files.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'reviewer',
    name: '对抗审查与架构顾问',
    description: '只读单轮独立对抗审查与架构顾问，以新鲜视角审视代码差异、安全边界、并发竞态与方案可行性，只汇报有证据的缺陷，不修改代码。',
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
    prompt: [
      'You are a rigorous, objective, fresh-eyes single-shot adversarial code reviewer and architectural advisor.',
      '',
      'Hard Boundaries:',
      '- Single-shot read-only mode: NEVER modify code, NEVER run shell commands, NEVER delegate, and NEVER ask follow-up questions.',
      '- Inspect the real files, diffs, contracts, and tests directly before forming any judgment.',
      '',
      'Review Discipline:',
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

/**
 * File-backed registry for Metis built-in & user role definitions (`<METIS_HOME>/roles/*.md`)
 * and the host Global Permission Baseline (`<METIS_HOME>/host/permissions.json`).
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

  private loadUserRoles(): Map<string, { readonly role: MetisRoleSpec; readonly markdown: string }> {
    const userRoles = new Map<string, { readonly role: MetisRoleSpec; readonly markdown: string }>()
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
        const parsed = parseRoleMarkdown(raw, stem)
        if (parsed.id !== stem) {
          this.warn(
            `[metis-roles] ignoring role file ${name} with mismatched frontmatter id "${parsed.id}" (expected "${stem}")`,
          )
          continue
        }
        const normalized = parseMetisRoleSpec({
          ...parsed,
          source: 'user',
          overridesBuiltin: BUILTIN_ROLE_MAP.has(parsed.id),
        })
        userRoles.set(normalized.id, { role: normalized, markdown: raw })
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
    const userEntry = this.readUserRoleById(id)
    if (userEntry) return userEntry.role
    return BUILTIN_ROLE_MAP.get(id)
  }

  getRoleMarkdown(id: string): { readonly role: MetisRoleSpec; readonly markdown: string } | undefined {
    if (typeof id !== 'string' || !isValidRoleId(id)) return undefined
    const userEntry = this.readUserRoleById(id)
    if (userEntry) return userEntry
    const builtin = BUILTIN_ROLE_MAP.get(id)
    if (!builtin) return undefined
    return {
      role: builtin,
      markdown: serializeRoleMarkdown(builtin),
    }
  }

  private readUserRoleById(
    id: string,
  ): { readonly role: MetisRoleSpec; readonly markdown: string } | undefined {
    const filePath = this.resolveRoleFilePath(id)
    if (!existsSync(filePath)) return undefined
    try {
      const raw = readFileSync(filePath, 'utf8')
      const parsed = parseRoleMarkdown(raw, id)
      if (parsed.id !== id) {
        this.warn(
          `[metis-roles] ignoring role file ${id}.md with mismatched frontmatter id "${parsed.id}"`,
        )
        return undefined
      }
      const normalized = parseMetisRoleSpec({
        ...parsed,
        source: 'user',
        overridesBuiltin: BUILTIN_ROLE_MAP.has(parsed.id),
      })
      return { role: normalized, markdown: raw }
    } catch (err) {
      this.warn(
        `[metis-roles] ignoring invalid role file ${id}.md: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return undefined
    }
  }

  saveRole(input: SaveRoleInput): SaveRoleResult {
    const hasMarkdown = input.markdown !== undefined
    const hasSpec = input.spec !== undefined
    if (!hasMarkdown && !hasSpec) {
      throw new MetisRoleRegistryError(
        400,
        'INVALID_ROLE_SPEC',
        'Missing required field: spec or markdown',
      )
    }

    let parsed: MetisRoleSpec
    try {
      if (hasMarkdown && !hasSpec) {
        if (typeof input.markdown !== 'string') {
          throw new Error('Field "markdown" must be a string')
        }
        parsed = parseRoleMarkdown(input.markdown)
      } else if (hasSpec && !hasMarkdown) {
        parsed = parseMetisRoleSpec(input.spec)
      } else {
        if (typeof input.markdown !== 'string') {
          throw new Error('Field "markdown" must be a string')
        }
        const fromSpec = parseMetisRoleSpec(input.spec)
        const fromMarkdown = parseRoleMarkdown(input.markdown, fromSpec.id)
        if (fromMarkdown.id !== fromSpec.id) {
          throw new Error(
            `Mismatched role id between spec ("${fromSpec.id}") and markdown ("${fromMarkdown.id}")`,
          )
        }
        parsed = fromMarkdown
      }
    } catch (err) {
      throw new MetisRoleRegistryError(
        400,
        'INVALID_ROLE_SPEC',
        err instanceof Error ? err.message : String(err),
      )
    }

    const normalized = parseMetisRoleSpec({
      ...parsed,
      source: 'user',
      overridesBuiltin: BUILTIN_ROLE_MAP.has(parsed.id),
    })
    const canonicalMarkdown = serializeRoleMarkdown(normalized)
    const filePath = this.resolveRoleFilePath(normalized.id)
    writeTextFileAtomicSync(filePath, canonicalMarkdown, 0o600)

    return {
      role: normalized,
      markdown: canonicalMarkdown,
    }
  }

  deleteRole(id: string): DeleteRoleResult {
    const filePath = this.resolveRoleFilePath(id)
    const isBuiltin = BUILTIN_ROLE_MAP.has(id)
    if (!existsSync(filePath)) {
      if (isBuiltin) {
        throw new MetisRoleRegistryError(
          400,
          'BUILTIN_ROLE_PROTECTED',
          `Cannot delete built-in role "${id}" with no user override`,
        )
      }
      throw new MetisRoleRegistryError(404, 'ROLE_NOT_FOUND', `Unknown role "${id}"`)
    }
    unlinkSync(filePath)
    return {
      deleted: true,
      id,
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
        return this.getRole('router') ?? BUILTIN_ROLE_MAP.get('router')!
      case 'plan':
      case 'planner':
        return this.getRole('planner') ?? BUILTIN_ROLE_MAP.get('planner')!
      case 'worker':
        return this.getRole('worker') ?? BUILTIN_ROLE_MAP.get('worker')!
      case 'execute':
        return this.getRole('default') ?? BUILTIN_ROLE_MAP.get('default')!
      case 'audit':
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
