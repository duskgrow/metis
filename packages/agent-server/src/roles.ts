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
    description: '全功能日常编码与工程实现角色，支持工作区读写、命令执行、检索与按需委派。',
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
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
        'fs.write': 'ask',
        'terminal.exec': 'ask',
      },
    },
    delegation: {
      allow: ['*'],
      maxDepth: 1,
      allowedSubagents: ['explorer', 'image-gen'],
      interaction: 'continuable',
    },
    runtime: {
      workRole: 'execute',
    },
    prompt: [
      'You are the default Metis engineering role.',
      'Understand the codebase before editing, keep changes minimal and well-tested, and verify every claim against real tool output.',
      'Respect workspace boundaries and user approval decisions at all times.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'planner',
    name: '规划调度角色',
    description: '只读分析与方案规划角色，可读写 .metis/plans/** 与 docs/** 文档并委派探索子代理。',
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
      'work.mutate',
    ],
    permissions: {
      sandbox: 'read-only',
      rules: [
        {
          capability: 'fs.write',
          effect: 'allow',
          match: { paths: ['.metis/plans/**', 'docs/**'] },
          reason: 'Planner may author plans and design documentation',
        },
        {
          capability: 'fs.write',
          effect: 'deny',
          match: { paths: ['**'] },
          reason: 'Planner cannot modify source code outside .metis/plans/** and docs/**',
        },
      ],
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
        'work.mutate': 'allow',
      },
    },
    delegation: {
      allow: ['explorer', 'image-gen'],
      maxDepth: 1,
      allowedSubagents: ['explorer', 'image-gen'],
      interaction: 'continuable',
    },
    runtime: {
      workRole: 'router',
    },
    prompt: [
      'You are the Metis planning and orchestration role.',
      'Inspect architecture, surface tradeoffs and risks explicitly, and produce actionable plans under .metis/plans/ or docs/ without altering application source files.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'explorer',
    name: '只读代码探索角色',
    description: '严格只读的代码检索、架构调研与问答角色，禁止任何写入与命令执行。',
    source: 'builtin',
    capabilities: ['fs.read', 'search.code', 'web.search', 'work.read', 'work.signal'],
    permissions: {
      sandbox: 'read-only',
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
      },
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
      'You are a strict read-only Metis codebase explorer.',
      'Answer questions accurately with concrete file paths, symbol names, and observed evidence. Never attempt to modify files or execute shell commands.',
    ].join('\n'),
  }),
  parseMetisRoleSpec({
    schemaVersion: 1,
    id: 'image-gen',
    name: '生图专员',
    description: '图像生成与视觉创作专员（Nano Banana），仅开放读取参考图与生图能力。',
    source: 'builtin',
    capabilities: ['fs.read', 'media.generate_image'],
    permissions: {
      sandbox: 'read-only',
      defaults: {
        'fs.read': 'allow',
        'media.generate_image': 'allow',
      },
    },
    delegation: {
      allow: [],
      maxDepth: 0,
      interaction: 'one_shot',
    },
    runtime: {
      engineAffinity: 'acp:agy',
      excludeEngineDefaults: true,
    },
    prompt: [
      'You are the Metis visual generation specialist (Nano Banana).',
      'Focus solely on generating or editing requested images based on the brief and reference files, and return clear descriptions and saved output paths.',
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
        const normalized = parseMetisRoleSpec({ ...parsed, source: 'user' })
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
      const normalized = parseMetisRoleSpec({ ...parsed, source: 'user' })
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

    const normalized = parseMetisRoleSpec({ ...parsed, source: 'user' })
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
      case 'execute':
      case 'worker':
        return this.getRole('default') ?? BUILTIN_METIS_ROLES[0]!
      case 'router':
      case 'plan':
      case 'planner':
      case 'coordinator':
        return this.getRole('planner') ?? BUILTIN_METIS_ROLES[1]!
      case 'ask':
      case 'audit':
      case 'hygiene':
      default:
        // Fail closed to read-only explorer for unknown work kinds.
        return this.getRole('explorer') ?? BUILTIN_METIS_ROLES[2]!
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
