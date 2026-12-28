import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { isMetisInternalControlPath } from '@metis/dsh-adapter'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  evaluateMetisPermission,
  parseMetisRoleSpec,
  type HostSessionOrigin,
  type MetisGlobalPermissionBaseline,
  type MetisRoleArchetype,
  type MetisRoleSpec,
} from '@metis/protocol'
import {
  MAX_SKILL_FILE_BYTES,
  defaultAllowedRolesForSkill,
  extractSkillInlineCommands,
  formatSkillContentXml,
  isRoleAllowedForSkill,
  isValidAgentSkillName,
  mergeSkillAuditVerdict,
  normalizeRoleScopeList,
  parseAgentSkillDocument,
  scanSkillContentRisks,
  substituteSkillVariables,
  type AgentSkillDialect,
  type AgentSkillInvocationPolicy,
  type MetisShadowedSkill,
  type MetisSkillDeclaredRequirements,
  type MetisSkillDetail,
  type MetisSkillDiagnostic,
  type MetisSkillInlineCommand,
  type MetisSkillLockEntry,
  type MetisSkillResourceFile,
  type MetisSkillScope,
  type MetisSkillScriptEntry,
  type MetisSkillSecurityAudit,
  type MetisSkillSummary,
  type MetisSkillTrustRecord,
  type MetisSkillTrustStatus,
  type ParsedAgentSkillDocument,
} from '@metis/protocol/skills'
import { BUILTIN_METIS_SKILLS, type BuiltinMetisSkillDefinition } from './builtin-skills.ts'
import { resolveCanonicalPath } from './permission-policy.ts'

const IGNORED_SKILL_TREE_ENTRIES: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  '.DS_Store',
  'node_modules',
  '__pycache__',
])

const MAX_SCRIPT_PREVIEW_CHARS = 16 * 1024
const MAX_INLINE_CMD_OUTPUT_BYTES = 4 * 1024
const MAX_INLINE_CMD_TIMEOUT_MS = 10_000
const DEFAULT_RESOURCE_LIMIT_BYTES = 8 * 1024
const MAX_SKILL_SCAN_FILES = 512

const READ_BASELINE_PROBE_ROLE: MetisRoleSpec = parseMetisRoleSpec({
  schemaVersion: 1,
  id: 'metis-skill-read-probe',
  name: 'Skill Read Probe',
  description: 'Internal probe role checking global baseline fs.read deny rules',
  capabilities: ['fs.read'],
  permissions: {
    sandbox: 'read-only',
    onAsk: 'deny',
    defaults: {
      'fs.read': 'allow',
    },
    rules: [],
  },
  prompt: '',
})

export class MetisSkillRegistryError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'MetisSkillRegistryError'
    this.status = status
    this.code = code
  }
}

interface PersistedSkillsConfig {
  readonly schemaVersion: 1
  readonly disabledSkills: readonly string[]
  readonly roleScopes: Readonly<Record<string, readonly string[]>>
}

interface PersistedSkillsTrustStore {
  readonly schemaVersion: 1
  readonly records: Readonly<Record<string, MetisSkillTrustRecord>>
}

interface PersistedSkillsLockStore {
  readonly schemaVersion: 1
  readonly skills: Readonly<Record<string, MetisSkillLockEntry>>
}

export interface ComputedSkillFileEntry {
  readonly relativePath: string
  readonly absolutePath: string
  readonly bytes: number
  readonly sha256: string
  readonly contentBuffer: Buffer
  readonly kind: 'script' | 'reference' | 'asset' | 'other'
}

export interface ComputedSkillDirectoryHash {
  readonly contentHash: string
  readonly files: readonly ComputedSkillFileEntry[]
  readonly scripts: readonly MetisSkillScriptEntry[]
  readonly resources: readonly MetisSkillResourceFile[]
}

export interface ListSkillsOptions {
  readonly cwd?: string
  readonly roleId?: string
  readonly roleArchetype?: MetisRoleArchetype | string
  readonly includeDisabled?: boolean
  readonly origin?: HostSessionOrigin
}

export interface ListSkillsResult {
  readonly skills: readonly MetisSkillSummary[]
  readonly shadowed: readonly MetisShadowedSkill[]
  readonly diagnostics: readonly MetisSkillDiagnostic[]
  readonly catalogDigest: string
}

export interface InlineCommandExecResult {
  readonly stdout: string
  readonly exitCode?: number
  readonly error?: string
}

export type SkillInlineCommandExecutor = (
  command: string,
  opts: { readonly cwd?: string; readonly timeoutMs: number; readonly maxOutputBytes: number },
) => Promise<InlineCommandExecResult>

export interface LoadSkillOptions {
  readonly name: string
  readonly resourcePath?: string
  readonly offset?: number
  readonly limitBytes?: number
  readonly cwd?: string
  readonly origin?: HostSessionOrigin
  readonly roleId?: string
  readonly roleArchetype?: MetisRoleArchetype | string
  readonly slashArgs?: string
  readonly inlineCommandExecutor?: SkillInlineCommandExecutor
}

export interface LoadSkillResult {
  readonly skill: MetisSkillDetail
  readonly action: 'load' | 'load_resource'
  readonly content: string
  readonly resourcePath?: string
  readonly offset?: number
  readonly totalBytes?: number
  readonly truncated: boolean
  readonly inlineCommandsExecuted: number
}

export interface ResolvedSkillScript {
  readonly skill: MetisSkillDetail
  readonly scriptAbsolutePath: string
  readonly scriptRelativePath: string
  readonly scriptSha256: string
  readonly contentHash: string
  readonly trustStatus: MetisSkillTrustStatus
  readonly trustDrifted: boolean
  readonly trustVerified: boolean
}

export interface MetisSkillRegistryOptions {
  readonly metisHome: string
  readonly getGlobalBaseline?: () => MetisGlobalPermissionBaseline
  readonly now?: () => number
  readonly onMutated?: () => void
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}

function writeTextFileAtomicSync(filePath: string, content: string, mode = 0o600): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    try {
      renameSync(tmpPath, filePath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        writeFileSync(filePath, content, { encoding: 'utf8', mode })
        try {
          unlinkSync(tmpPath)
        } catch {
          // ignore best-effort cleanup
        }
      } else {
        throw err
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore
    }
    throw err
  }
}

/**
 * Safe recursive directory removal that unlinks symlinks and Windows NTFS junctions
 * BEFORE recursing (`rmdirSync` removes empty dirs AND NTFS junctions without descending),
 * and handles dangling symlinks via `lstatSync` (never `existsSync`).
 */
export function safeRemoveSkillTree(targetPath: string): void {
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(targetPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return
    throw err
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(targetPath)
    return
  }
  // On Windows (Node 24), NTFS junctions can report isDirectory() === true & isSymbolicLink() === false.
  // Calling rmdirSync first unlinks junctions & empty dirs cleanly without ever descending into targets.
  try {
    rmdirSync(targetPath)
    return
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'EPERM') {
      throw err
    }
  }
  for (const entry of readdirSync(targetPath)) {
    safeRemoveSkillTree(join(targetPath, entry))
  }
  rmdirSync(targetPath)
}

/** Locate `<projectRoot>` by walking up from `cwd` for `.git`; falls back to `resolve(cwd)`. */
export function resolveProjectRootForSkills(cwd: string): string {
  let current = resolve(cwd)
  while (true) {
    if (existsSync(join(current, '.git'))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) {
      return resolve(cwd)
    }
    current = parent
  }
}

/** Compute canonical trust key isolating workspace skills per project root hash. */
export function buildSkillTrustKey(
  scope: MetisSkillScope,
  name: string,
  projectRoot?: string,
): string {
  if (scope === 'workspace') {
    const canonicalRoot = projectRoot ? (resolveCanonicalPath(projectRoot) ?? resolve(projectRoot)) : ''
    const rootFingerprint = sha256Hex(canonicalRoot).slice(0, 16)
    return `workspace:${rootFingerprint}:${name}`
  }
  return `${scope}:${name}`
}

function classifySkillResourceKind(relPosix: string): 'script' | 'reference' | 'asset' | 'other' {
  if (relPosix.startsWith('scripts/')) return 'script'
  if (relPosix.startsWith('references/')) return 'reference'
  if (relPosix.startsWith('assets/')) return 'asset'
  return 'other'
}

function isPathInsideCanonicalDir(canonicalRoot: string, canonicalTarget: string): boolean {
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
  const normTarget = process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget
  if (normTarget === normRoot) return true
  const rootWithSep = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normTarget.startsWith(rootWithSep)
}

function isLikelyTextBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 4096)
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return false
  }
  return true
}

/**
 * Deterministically hash a skill directory (`relPath + '\0' + bytes` in POSIX lexicographical order).
 * Rejects any symlinks or escaping paths via canonical realpath fencing.
 */
export function computeSkillDirectoryHash(skillDir: string): ComputedSkillDirectoryHash {
  const canonicalRoot = resolveCanonicalPath(skillDir)
  if (!canonicalRoot) {
    throw new MetisSkillRegistryError(400, 'SKILL_INVALID_ROOT', `Cannot resolve skill directory: ${skillDir}`)
  }

  const collected: ComputedSkillFileEntry[] = []

  const walk = (absDir: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const entry of entries) {
      if (IGNORED_SKILL_TREE_ENTRIES.has(entry.name)) continue
      const fullPath = join(absDir, entry.name)
      const st = lstatSync(fullPath)
      if (st.isSymbolicLink()) {
        throw new MetisSkillRegistryError(
          400,
          'SKILL_SYMLINK_REJECTED',
          `Symlink rejected inside skill directory: ${entry.name}`,
        )
      }
      const canonical = resolveCanonicalPath(fullPath)
      if (!canonical || !isPathInsideCanonicalDir(canonicalRoot, canonical)) {
        throw new MetisSkillRegistryError(
          400,
          'SKILL_RESOURCE_OUTSIDE_ROOT',
          `Path escapes skill root: ${entry.name}`,
        )
      }
      if (st.isDirectory()) {
        walk(fullPath)
        continue
      }
      if (!st.isFile()) continue
      if (collected.length >= MAX_SKILL_SCAN_FILES) {
        throw new MetisSkillRegistryError(
          400,
          'SKILL_TOO_MANY_FILES',
          `Skill directory exceeds ${MAX_SKILL_SCAN_FILES} files`,
        )
      }
      const relPosix = relative(canonicalRoot, canonical).split(sep).join('/')
      const contentBuffer = readFileSync(fullPath)
      const fileHash = sha256Hex(contentBuffer)
      collected.push({
        relativePath: relPosix,
        absolutePath: canonical,
        bytes: contentBuffer.byteLength,
        sha256: fileHash,
        contentBuffer,
        kind: classifySkillResourceKind(relPosix),
      })
    }
  }

  walk(canonicalRoot)
  collected.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))

  const dirHash = createHash('sha256')
  const scripts: MetisSkillScriptEntry[] = []
  const resources: MetisSkillResourceFile[] = []

  for (const file of collected) {
    dirHash.update(file.relativePath, 'utf8')
    dirHash.update('\0')
    dirHash.update(file.contentBuffer)
    if (file.relativePath !== 'SKILL.md') {
      resources.push({
        relativePath: file.relativePath,
        bytes: file.bytes,
        kind: file.kind,
        sha256: file.sha256,
      })
    }
    if (file.kind === 'script') {
      const preview = isLikelyTextBuffer(file.contentBuffer)
        ? file.contentBuffer.toString('utf8').slice(0, MAX_SCRIPT_PREVIEW_CHARS)
        : undefined
      scripts.push({
        relativePath: file.relativePath,
        bytes: file.bytes,
        sha256: file.sha256,
        ...(preview !== undefined ? { preview } : {}),
      })
    }
  }

  return {
    contentHash: dirHash.digest('hex'),
    files: collected,
    scripts,
    resources,
  }
}

interface ParsedOpenAiYaml {
  readonly allowImplicitInvocation?: boolean
  readonly mcpServers: readonly string[]
}

function parseCodexOpenAiYaml(raw: string): ParsedOpenAiYaml {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  let allowImplicitInvocation: boolean | undefined
  const mcpServers: string[] = []
  let inMcpSection = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const implicitMatch = /^allow_implicit_invocation\s*:\s*(true|false)\b/i.exec(trimmed)
    if (implicitMatch) {
      allowImplicitInvocation = implicitMatch[1]!.toLowerCase() === 'true'
    }
    if (/^(?:mcp|mcp_servers)\s*:/.test(trimmed)) {
      inMcpSection = true
      continue
    }
    if (inMcpSection) {
      if (!line.startsWith(' ') && !line.startsWith('\t')) {
        inMcpSection = false
      } else {
        const nameMatch = /^(?:-\s+)?(?:name\s*:\s*)?["']?([A-Za-z0-9_.-]+)["']?\s*:?/.exec(trimmed)
        if (nameMatch && nameMatch[1] && nameMatch[1] !== 'type' && nameMatch[1] !== 'url') {
          if (!mcpServers.includes(nameMatch[1])) mcpServers.push(nameMatch[1])
        }
      }
    }
  }

  return {
    ...(allowImplicitInvocation !== undefined ? { allowImplicitInvocation } : {}),
    mcpServers,
  }
}

function extractOpenClawRequires(metadata: Readonly<Record<string, unknown>> | undefined): {
  readonly bins: readonly string[]
  readonly env: readonly string[]
} {
  const openclaw = metadata?.openclaw
  if (!openclaw || typeof openclaw !== 'object' || Array.isArray(openclaw)) {
    return { bins: [], env: [] }
  }
  const requires = (openclaw as Record<string, unknown>).requires
  if (!requires || typeof requires !== 'object' || Array.isArray(requires)) {
    return { bins: [], env: [] }
  }
  const reqObj = requires as Record<string, unknown>
  const bins = Array.isArray(reqObj.bins)
    ? reqObj.bins.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : []
  const env = Array.isArray(reqObj.env)
    ? reqObj.env.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : []
  return { bins, env }
}

/**
 * Perform deterministic L0 security audit of a skill directory (SKILL.md, scripts, references,
 * Codex `agents/openai.yaml`, OpenClaw requirements, hooks presence, stego & high-risk patterns).
 */
export function auditSkillDirectory(
  skillDir: string,
  parsed: ParsedAgentSkillDocument,
  precomputed?: ComputedSkillDirectoryHash,
): {
  readonly audit: MetisSkillSecurityAudit
  readonly invocation: AgentSkillInvocationPolicy
  readonly dialect: AgentSkillDialect
  readonly computed: ComputedSkillDirectoryHash
} {
  const computed = precomputed ?? computeSkillDirectoryHash(skillDir)
  const textFiles: { relativePath: string; content: string }[] = []
  let coverage: 'full' | 'partial' = 'full'
  let openAiYaml: ParsedOpenAiYaml | undefined
  let hasHooksJson = false

  for (const file of computed.files) {
    if (file.relativePath === 'hooks/hooks.json' || file.relativePath === 'hooks.json') {
      hasHooksJson = true
    }
    if (file.relativePath === 'agents/openai.yaml' && isLikelyTextBuffer(file.contentBuffer)) {
      openAiYaml = parseCodexOpenAiYaml(file.contentBuffer.toString('utf8'))
    }
    if (file.bytes > MAX_SKILL_FILE_BYTES || !isLikelyTextBuffer(file.contentBuffer)) {
      coverage = 'partial'
      continue
    }
    textFiles.push({
      relativePath: file.relativePath,
      content: file.contentBuffer.toString('utf8'),
    })
  }

  const inlineCommands = extractSkillInlineCommands(parsed.body, parsed.bodyStartLine)
  const scan = scanSkillContentRisks(textFiles)
  const openClawReq = extractOpenClawRequires(parsed.frontmatter.metadata)
  const hasHooks = Boolean(hasHooksJson || parsed.extensions?.hooks !== undefined)

  const declaredRequirements: MetisSkillDeclaredRequirements = {
    ...(parsed.frontmatter.compatibility ? { compatibility: parsed.frontmatter.compatibility } : {}),
    ...(parsed.frontmatter.allowedTools && parsed.frontmatter.allowedTools.length > 0
      ? { allowedTools: parsed.frontmatter.allowedTools }
      : {}),
    ...(openClawReq.bins.length > 0 ? { bins: openClawReq.bins } : {}),
    ...(openClawReq.env.length > 0 ? { env: openClawReq.env } : {}),
    ...(openAiYaml && openAiYaml.mcpServers.length > 0 ? { mcpServers: openAiYaml.mcpServers } : {}),
  }

  const finalRisk = mergeSkillAuditVerdict(scan.l0Risk, undefined, coverage)
  const defaultTrustRecommended =
    finalRisk === 'low_risk' &&
    coverage === 'full' &&
    !hasHooks &&
    computed.scripts.length === 0 &&
    inlineCommands.length === 0

  const invocation: AgentSkillInvocationPolicy = {
    userInvocable: parsed.invocation.userInvocable,
    modelInvocable:
      openAiYaml?.allowImplicitInvocation === false ? false : parsed.invocation.modelInvocable,
  }
  const dialect: AgentSkillDialect =
    openAiYaml && parsed.dialect === 'agentskills' ? 'codex' : parsed.dialect

  const audit: MetisSkillSecurityAudit = {
    contentHash: computed.contentHash,
    scripts: computed.scripts,
    inlineCommands,
    hasHooks,
    ...(hasHooks
      ? { hooksWarning: '已屏蔽：第三方钩子声明不会接入 Metis 宿主 PreToolUse 链' }
      : {}),
    declaredRequirements,
    stegoFindings: scan.stegoFindings,
    riskFindings: scan.riskFindings,
    l0Risk: scan.l0Risk,
    finalRisk,
    coverage,
    defaultTrustRecommended,
  }

  return { audit, invocation, dialect, computed }
}

function buildBuiltinSkillDetail(
  def: BuiltinMetisSkillDefinition,
  enabled: boolean,
  configuredRoles: readonly string[] | undefined,
): MetisSkillDetail {
  const hash = createHash('sha256')
  hash.update('SKILL.md\0')
  hash.update(def.rawMarkdown, 'utf8')
  const resources: MetisSkillResourceFile[] = []
  for (const [relPath, text] of Object.entries(def.resources).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const buf = Buffer.from(text, 'utf8')
    hash.update(relPath, 'utf8')
    hash.update('\0')
    hash.update(buf)
    resources.push({
      relativePath: relPath,
      bytes: buf.byteLength,
      kind: classifySkillResourceKind(relPath),
      sha256: sha256Hex(buf),
    })
  }
  const contentHash = hash.digest('hex')
  const allowedRoles =
    configuredRoles && configuredRoles.length > 0
      ? normalizeRoleScopeList(configuredRoles)
      : def.defaultAllowedRoles

  const audit: MetisSkillSecurityAudit = {
    contentHash,
    scripts: [],
    inlineCommands: [],
    hasHooks: false,
    declaredRequirements: {
      ...(def.parsed.frontmatter.compatibility
        ? { compatibility: def.parsed.frontmatter.compatibility }
        : {}),
      ...(def.parsed.frontmatter.allowedTools
        ? { allowedTools: def.parsed.frontmatter.allowedTools }
        : {}),
    },
    stegoFindings: [],
    riskFindings: [],
    l0Risk: 'low_risk',
    finalRisk: 'low_risk',
    coverage: 'full',
    defaultTrustRecommended: true,
  }

  return {
    name: def.name,
    description: def.parsed.frontmatter.description,
    scope: 'builtin',
    enabled,
    ...(def.parsed.frontmatter.license ? { license: def.parsed.frontmatter.license } : {}),
    ...(def.parsed.frontmatter.compatibility
      ? { compatibility: def.parsed.frontmatter.compatibility }
      : {}),
    ...(def.parsed.frontmatter.metadata ? { metadata: def.parsed.frontmatter.metadata } : {}),
    ...(def.parsed.frontmatter.allowedTools
      ? { allowedTools: def.parsed.frontmatter.allowedTools }
      : {}),
    invocation: def.parsed.invocation,
    ...(def.parsed.inputHint ? { inputHint: def.parsed.inputHint } : {}),
    ...(def.parsed.whenToUse ? { whenToUse: def.parsed.whenToUse } : {}),
    dialect: 'agentskills',
    allowedRoles,
    hasExplicitRoleScope: Boolean(configuredRoles && configuredRoles.length > 0),
    trustStatus: 'trusted',
    trustDrifted: false,
    contentHash,
    hasScripts: false,
    scriptCount: 0,
    inlineCommandCount: 0,
    hasHooks: false,
    diagnostics: def.parsed.diagnostics,
    rawMarkdown: def.rawMarkdown,
    body: def.parsed.body,
    resources,
    audit,
    editable: false,
    deletable: false,
  }
}

function detailToSummary(detail: MetisSkillDetail): MetisSkillSummary {
  const {
    rawMarkdown: _raw,
    body: _body,
    extensions: _ext,
    resources: _res,
    audit: _audit,
    trustRecord: _trust,
    editable: _edit,
    deletable: _del,
    ...summary
  } = detail
  return summary
}

/**
 * Authoritative Metis Host Agent Skills registry (`workspace > user > builtin`).
 * Enforces single state root (`$METIS_HOME`), canonical path fencing, role visibility (`allowedRoles`),
 * and cryptographic SHA-256 trust pinning (`$METIS_HOME/host/skills-trust.json`).
 */
export class MetisSkillRegistry {
  readonly metisHome: string
  readonly userSkillsDir: string
  readonly configPath: string
  readonly trustPath: string
  readonly lockPath: string
  private readonly getGlobalBaseline: () => MetisGlobalPermissionBaseline
  private readonly now: () => number
  private readonly onMutated?: () => void

  constructor(options: MetisSkillRegistryOptions) {
    this.metisHome = resolve(options.metisHome)
    this.userSkillsDir = join(this.metisHome, 'agents', 'skills')
    this.configPath = join(this.metisHome, 'host', 'skills-config.json')
    this.trustPath = join(this.metisHome, 'host', 'skills-trust.json')
    this.lockPath = join(this.metisHome, 'host', 'skills-lock.json')
    this.getGlobalBaseline =
      options.getGlobalBaseline ?? (() => DEFAULT_GLOBAL_PERMISSION_BASELINE)
    this.now = options.now ?? (() => Date.now())
    this.onMutated = options.onMutated
  }

  private readSkillsConfig(): PersistedSkillsConfig {
    if (!existsSync(this.configPath)) {
      return { schemaVersion: 1, disabledSkills: [], roleScopes: {} }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as Record<string, unknown>
      const disabledSkills = Array.isArray(parsed.disabledSkills)
        ? parsed.disabledSkills.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : []
      const roleScopes: Record<string, readonly string[]> = {}
      if (parsed.roleScopes && typeof parsed.roleScopes === 'object' && !Array.isArray(parsed.roleScopes)) {
        for (const [skillName, rawList] of Object.entries(parsed.roleScopes as Record<string, unknown>)) {
          if (Array.isArray(rawList)) {
            const normalized = normalizeRoleScopeList(
              rawList.filter((v): v is string => typeof v === 'string'),
            )
            if (normalized.length > 0) roleScopes[skillName] = normalized
          }
        }
      }
      return { schemaVersion: 1, disabledSkills, roleScopes }
    } catch {
      return { schemaVersion: 1, disabledSkills: [], roleScopes: {} }
    }
  }

  private writeSkillsConfig(config: PersistedSkillsConfig): void {
    const sortedDisabled = [...new Set(config.disabledSkills)].sort((a, b) => a.localeCompare(b))
    const sortedRoleScopes: Record<string, readonly string[]> = {}
    for (const key of Object.keys(config.roleScopes).sort((a, b) => a.localeCompare(b))) {
      const list = config.roleScopes[key]
      if (list && list.length > 0) sortedRoleScopes[key] = list
    }
    writeTextFileAtomicSync(
      this.configPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          disabledSkills: sortedDisabled,
          roleScopes: sortedRoleScopes,
        },
        null,
        2,
      )}\n`,
      0o600,
    )
  }

  readTrustStore(): PersistedSkillsTrustStore {
    if (!existsSync(this.trustPath)) {
      return { schemaVersion: 1, records: {} }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.trustPath, 'utf8')) as Record<string, unknown>
      const records: Record<string, MetisSkillTrustRecord> = {}
      if (parsed.records && typeof parsed.records === 'object' && !Array.isArray(parsed.records)) {
        for (const [key, val] of Object.entries(parsed.records as Record<string, unknown>)) {
          if (!val || typeof val !== 'object' || Array.isArray(val)) continue
          const r = val as Record<string, unknown>
          if (
            typeof r.name === 'string' &&
            (r.scope === 'workspace' || r.scope === 'user' || r.scope === 'builtin') &&
            (r.trustLevel === 'trusted' || r.trustLevel === 'read_only') &&
            typeof r.trustedContentHash === 'string' &&
            typeof r.trustedAt === 'string'
          ) {
            const trustedScripts: Record<string, string> = {}
            if (r.trustedScripts && typeof r.trustedScripts === 'object' && !Array.isArray(r.trustedScripts)) {
              for (const [sp, sh] of Object.entries(r.trustedScripts as Record<string, unknown>)) {
                if (typeof sh === 'string') trustedScripts[sp] = sh
              }
            }
            const trustedInlineCommands = Array.isArray(r.trustedInlineCommands)
              ? r.trustedInlineCommands.filter((v): v is string => typeof v === 'string')
              : []
            records[key] = {
              trustKey: key,
              scope: r.scope,
              name: r.name,
              trustLevel: r.trustLevel,
              trustedContentHash: r.trustedContentHash,
              trustedScripts,
              trustedInlineCommands,
              trustedAt: r.trustedAt,
              ...(typeof r.projectRoot === 'string' ? { projectRoot: r.projectRoot } : {}),
            }
          }
        }
      }
      return { schemaVersion: 1, records }
    } catch {
      return { schemaVersion: 1, records: {} }
    }
  }

  private writeTrustStore(store: PersistedSkillsTrustStore): void {
    const sortedRecords: Record<string, MetisSkillTrustRecord> = {}
    for (const key of Object.keys(store.records).sort((a, b) => a.localeCompare(b))) {
      const rec = store.records[key]
      if (rec) sortedRecords[key] = rec
    }
    writeTextFileAtomicSync(
      this.trustPath,
      `${JSON.stringify({ schemaVersion: 1, records: sortedRecords }, null, 2)}\n`,
      0o600,
    )
  }

  readLockEntries(projectRoot?: string): ReadonlyMap<string, MetisSkillLockEntry> {
    const map = new Map<string, MetisSkillLockEntry>()
    if (existsSync(this.lockPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.lockPath, 'utf8')) as PersistedSkillsLockStore
        if (parsed.skills && typeof parsed.skills === 'object') {
          for (const [name, entry] of Object.entries(parsed.skills)) {
            if (entry && typeof entry.computedHash === 'string') {
              map.set(name, entry)
            }
          }
        }
      } catch {
        // ignore corrupt lock file gracefully
      }
    }
    if (projectRoot) {
      const wsLockPath = join(projectRoot, 'skills-lock.json')
      if (existsSync(wsLockPath)) {
        try {
          const parsed = JSON.parse(readFileSync(wsLockPath, 'utf8')) as Record<string, unknown>
          const wsSkills = parsed.skills
          if (wsSkills && typeof wsSkills === 'object' && !Array.isArray(wsSkills)) {
            for (const [name, raw] of Object.entries(wsSkills as Record<string, unknown>)) {
              if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
              const e = raw as Record<string, unknown>
              if (typeof e.source === 'string' && typeof e.computedHash === 'string') {
                const rawSubpath = typeof e.skillPath === 'string' ? e.skillPath.trim() : undefined
                const safeSubpath =
                  rawSubpath &&
                  !rawSubpath.includes('\0') &&
                  !rawSubpath.startsWith('/') &&
                  !rawSubpath.startsWith('\\') &&
                  !/^[A-Za-z]:/.test(rawSubpath) &&
                  !rawSubpath.replaceAll('\\', '/').split('/').includes('..')
                    ? rawSubpath
                    : undefined
                map.set(`workspace:${name}`, {
                  name,
                  sourceType:
                    typeof e.sourceType === 'string'
                      ? (e.sourceType as MetisSkillLockEntry['sourceType'])
                      : 'github',
                  sourceUri: e.source,
                  ...(safeSubpath ? { subpath: safeSubpath } : {}),
                  computedHash: e.computedHash,
                  installedAt: '',
                  updatedAt: '',
                })
              }
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return map
  }

  private evaluateTrustStatus(
    scope: MetisSkillScope,
    name: string,
    contentHash: string,
    trustStore: PersistedSkillsTrustStore,
    projectRoot?: string,
  ): {
    readonly trustStatus: MetisSkillTrustStatus
    readonly trustDrifted: boolean
    readonly trustRecord?: MetisSkillTrustRecord
  } {
    if (scope === 'builtin') {
      return { trustStatus: 'trusted', trustDrifted: false }
    }
    const key = buildSkillTrustKey(scope, name, projectRoot)
    const record = trustStore.records[key]
    if (!record) {
      return { trustStatus: 'untrusted', trustDrifted: false }
    }
    if (record.trustLevel === 'read_only') {
      return {
        trustStatus: 'read_only',
        trustDrifted: record.trustedContentHash !== contentHash,
        trustRecord: record,
      }
    }
    if (record.trustedContentHash === contentHash) {
      return { trustStatus: 'trusted', trustDrifted: false, trustRecord: record }
    }
    return { trustStatus: 'drifted', trustDrifted: true, trustRecord: record }
  }

  private scanDiskScope(
    rootDir: string,
    scope: 'workspace' | 'user',
    config: PersistedSkillsConfig,
    trustStore: PersistedSkillsTrustStore,
    lockEntries: ReadonlyMap<string, MetisSkillLockEntry>,
    projectRoot: string | undefined,
    diagnosticsOut: MetisSkillDiagnostic[],
  ): MetisSkillDetail[] {
    if (!existsSync(rootDir)) return []
    let entries
    try {
      entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )
    } catch {
      return []
    }

    const disabledSet = new Set(config.disabledSkills)
    const found: MetisSkillDetail[] = []

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const skillDir = join(rootDir, entry.name)
      let dirStat
      try {
        dirStat = lstatSync(skillDir)
      } catch {
        continue
      }
      if (dirStat.isSymbolicLink()) {
        diagnosticsOut.push({
          severity: 'warning',
          code: 'SKILL_SYMLINK_REJECTED',
          message: `Skipped symlinked skill directory \`${entry.name}\``,
          path: skillDir,
        })
        continue
      }
      if (!dirStat.isDirectory()) continue

      const skillFile = join(skillDir, 'SKILL.md')
      if (!existsSync(skillFile)) {
        diagnosticsOut.push({
          severity: 'warning',
          code: 'SKILL_MISSING_FILE',
          message: `Skill directory \`${entry.name}\` is missing SKILL.md`,
          path: skillDir,
        })
        continue
      }

      const fileStat = lstatSync(skillFile)
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        diagnosticsOut.push({
          severity: 'error',
          code: 'SKILL_SYMLINK_REJECTED',
          message: `SKILL.md in \`${entry.name}\` must be a regular non-symlink file`,
          path: skillFile,
        })
        continue
      }
      if (fileStat.size > MAX_SKILL_FILE_BYTES) {
        diagnosticsOut.push({
          severity: 'error',
          code: 'SKILL_FILE_TOO_LARGE',
          message: `SKILL.md in \`${entry.name}\` exceeds ${MAX_SKILL_FILE_BYTES} bytes`,
          path: skillFile,
        })
        continue
      }

      const rawMarkdown = readFileSync(skillFile, 'utf8')
      const hasOpenAiYaml = existsSync(join(skillDir, 'agents', 'openai.yaml'))
      const parsed = parseAgentSkillDocument(rawMarkdown, {
        mode: 'tolerant',
        expectedName: entry.name,
        fallbackName: entry.name,
        hasOpenAiYaml,
      })
      if (!parsed.valid) {
        for (const diag of parsed.diagnostics) {
          diagnosticsOut.push({ ...diag, path: skillFile })
        }
        continue
      }

      let audited
      try {
        audited = auditSkillDirectory(skillDir, parsed)
      } catch (err) {
        diagnosticsOut.push({
          severity: 'error',
          code: err instanceof MetisSkillRegistryError ? err.code : 'SKILL_AUDIT_FAILED',
          message: err instanceof Error ? err.message : String(err),
          path: skillDir,
        })
        continue
      }

      const canonicalDir = resolveCanonicalPath(skillDir) ?? resolve(skillDir)
      const canonicalSkillFile = join(canonicalDir, 'SKILL.md')
      const name = parsed.frontmatter.name
      const scopedConfigKey =
        scope === 'workspace' && projectRoot
          ? buildSkillTrustKey('workspace', name, projectRoot)
          : name
      const enabled = !disabledSet.has(scopedConfigKey)
      const trust = this.evaluateTrustStatus(
        scope,
        name,
        audited.computed.contentHash,
        trustStore,
        projectRoot,
      )
      const configuredRoles = config.roleScopes[scopedConfigKey] ?? (scope === 'workspace' ? undefined : config.roleScopes[name])
      const allowedRoles =
        configuredRoles && configuredRoles.length > 0
          ? normalizeRoleScopeList(configuredRoles)
          : defaultAllowedRolesForSkill({
              name,
              scope,
              hasScripts: audited.computed.scripts.length > 0,
              inlineCommandCount: audited.audit.inlineCommands.length,
            })

      const lockEntry =
        scope === 'workspace'
          ? lockEntries.get(`workspace:${name}`)
          : lockEntries.get(name)

      found.push({
        name,
        description: parsed.frontmatter.description,
        scope,
        enabled,
        path: canonicalSkillFile,
        baseDir: canonicalDir,
        ...(parsed.frontmatter.license ? { license: parsed.frontmatter.license } : {}),
        ...(parsed.frontmatter.compatibility
          ? { compatibility: parsed.frontmatter.compatibility }
          : {}),
        ...(parsed.frontmatter.metadata ? { metadata: parsed.frontmatter.metadata } : {}),
        ...(parsed.frontmatter.allowedTools ? { allowedTools: parsed.frontmatter.allowedTools } : {}),
        invocation: audited.invocation,
        ...(parsed.inputHint ? { inputHint: parsed.inputHint } : {}),
        ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
        dialect: audited.dialect,
        allowedRoles,
        hasExplicitRoleScope: Boolean(configuredRoles && configuredRoles.length > 0),
        trustStatus: trust.trustStatus,
        trustDrifted: trust.trustDrifted,
        contentHash: audited.computed.contentHash,
        hasScripts: audited.computed.scripts.length > 0,
        scriptCount: audited.computed.scripts.length,
        inlineCommandCount: audited.audit.inlineCommands.length,
        hasHooks: audited.audit.hasHooks,
        ...(lockEntry ? { lockEntry } : {}),
        diagnostics: parsed.diagnostics,
        rawMarkdown,
        body: parsed.body,
        ...(parsed.extensions ? { extensions: parsed.extensions } : {}),
        resources: audited.computed.resources,
        audit: audited.audit,
        ...(trust.trustRecord ? { trustRecord: trust.trustRecord } : {}),
        editable: scope === 'user',
        deletable: scope === 'user',
      })
    }

    return found
  }

  private collectMergedDetails(cwd?: string): {
    readonly winning: readonly MetisSkillDetail[]
    readonly shadowed: readonly MetisShadowedSkill[]
    readonly diagnostics: readonly MetisSkillDiagnostic[]
    readonly projectRoot?: string
  } {
    const config = this.readSkillsConfig()
    const trustStore = this.readTrustStore()
    const diagnostics: MetisSkillDiagnostic[] = []
    const disabledSet = new Set(config.disabledSkills)

    let projectRoot: string | undefined
    if (cwd && cwd.trim().length > 0 && !isMetisInternalControlPath(cwd, this.metisHome)) {
      projectRoot = resolveProjectRootForSkills(cwd)
    }

    const lockEntries = this.readLockEntries(projectRoot)
    const layers: MetisSkillDetail[][] = []

    if (projectRoot) {
      const wsSkillsDir = join(projectRoot, '.agents', 'skills')
      layers.push(
        this.scanDiskScope(
          wsSkillsDir,
          'workspace',
          config,
          trustStore,
          lockEntries,
          projectRoot,
          diagnostics,
        ),
      )
    }

    layers.push(
      this.scanDiskScope(
        this.userSkillsDir,
        'user',
        config,
        trustStore,
        lockEntries,
        undefined,
        diagnostics,
      ),
    )

    layers.push(
      BUILTIN_METIS_SKILLS.map((def) =>
        buildBuiltinSkillDetail(def, !disabledSet.has(def.name), config.roleScopes[def.name]),
      ),
    )

    const winningMap = new Map<string, MetisSkillDetail>()
    const shadowed: MetisShadowedSkill[] = []

    for (const layer of layers) {
      for (const skill of layer) {
        const existing = winningMap.get(skill.name)
        if (existing) {
          shadowed.push({
            name: skill.name,
            scope: skill.scope,
            shadowedByScope: existing.scope,
            ...(skill.path ? { path: skill.path } : {}),
          })
          continue
        }
        winningMap.set(skill.name, skill)
      }
    }

    const winning = [...winningMap.values()].sort((a, b) => a.name.localeCompare(b.name))
    return { winning, shadowed, diagnostics, ...(projectRoot ? { projectRoot } : {}) }
  }

  listSkills(opts: ListSkillsOptions = {}): ListSkillsResult {
    if (opts.origin === 'sidecar') {
      return {
        skills: [],
        shadowed: [],
        diagnostics: [],
        catalogDigest: sha256Hex(''),
      }
    }

    const { winning, shadowed, diagnostics } = this.collectMergedDetails(opts.cwd)
    const filtered = winning.filter((skill) => {
      if (!opts.includeDisabled && !skill.enabled) return false
      if (opts.roleId !== undefined || opts.roleArchetype !== undefined) {
        if (!isRoleAllowedForSkill(opts.roleId, opts.roleArchetype, skill.allowedRoles)) {
          return false
        }
      }
      return true
    })

    const summaries = filtered.map(detailToSummary)
    const digestPayload = summaries
      .filter((s) => s.enabled && s.invocation.modelInvocable)
      .map((s) => `${s.name}|${s.scope}|${s.trustStatus}|${s.contentHash}|${s.scriptCount}|${s.description}`)
      .join('\n')

    return {
      skills: summaries,
      shadowed,
      diagnostics,
      catalogDigest: sha256Hex(digestPayload),
    }
  }

  getSkill(
    name: string,
    opts: { readonly cwd?: string; readonly includeDisabled?: boolean } = {},
  ): MetisSkillDetail | undefined {
    const trimmed = name.trim().normalize('NFKC')
    if (!trimmed) return undefined
    const { winning } = this.collectMergedDetails(opts.cwd)
    const found = winning.find((s) => s.name === trimmed)
    if (!found) return undefined
    if (!opts.includeDisabled && !found.enabled) return undefined
    return found
  }

  /** Returns true if the role sees at least one enabled skill with bundled `scripts/*`. */
  hasRunnableSkillsForRole(opts: {
    readonly cwd?: string
    readonly roleId: string
    readonly roleArchetype?: MetisRoleArchetype | string
    readonly origin?: HostSessionOrigin
  }): boolean {
    if (opts.origin === 'sidecar') return false
    const listed = this.listSkills({
      cwd: opts.cwd,
      roleId: opts.roleId,
      roleArchetype: opts.roleArchetype,
      includeDisabled: false,
      origin: opts.origin,
    })
    return listed.skills.some((s) => s.hasScripts)
  }

  private assertReadAllowedByGlobalBaseline(absPath: string): void {
    const decision = evaluateMetisPermission({
      role: READ_BASELINE_PROBE_ROLE,
      globalBaseline: this.getGlobalBaseline(),
      request: {
        capability: 'fs.read',
        path: absPath,
        inWorkspace: true,
      },
    })
    if (decision.effectiveDecision === 'deny') {
      throw new MetisSkillRegistryError(
        403,
        'SKILL_RESOURCE_DENIED_BY_BASELINE',
        `Reading skill resource blocked by global security baseline: ${decision.reason ?? absPath}`,
      )
    }
  }

  private normalizeRelativeSkillPath(rawPath: string): string {
    if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
      throw new MetisSkillRegistryError(400, 'SKILL_INVALID_RESOURCE_PATH', 'Invalid skill resource path')
    }
    const slashed = rawPath.trim().replaceAll('\\', '/')
    if (!slashed || slashed.startsWith('/') || isAbsolute(slashed)) {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_RESOURCE_OUTSIDE_ROOT',
        'Skill resource path must be relative to the skill directory',
      )
    }
    const normalized = posix.normalize(slashed)
    if (
      normalized === '.' ||
      normalized === '..' ||
      normalized.startsWith('../') ||
      normalized.includes('/../')
    ) {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_RESOURCE_OUTSIDE_ROOT',
        `Skill resource path escapes root: ${rawPath}`,
      )
    }
    const segments = normalized.split('/')
    for (const seg of segments) {
      if (seg === '.git' || seg === '.env' || seg.startsWith('.env.')) {
        throw new MetisSkillRegistryError(
          403,
          'SKILL_RESOURCE_FORBIDDEN',
          `Access to protected path segment \`${seg}\` is forbidden`,
        )
      }
    }
    return normalized
  }

  async loadSkill(opts: LoadSkillOptions): Promise<LoadSkillResult> {
    if (opts.origin === 'sidecar') {
      throw new MetisSkillRegistryError(403, 'SIDECAR_SKILLS_DISABLED', 'Sidecar sessions cannot load skills')
    }
    const detail = this.getSkill(opts.name, { cwd: opts.cwd, includeDisabled: false })
    if (!detail) {
      throw new MetisSkillRegistryError(404, 'SKILL_NOT_FOUND', `Skill \`${opts.name}\` was not found or is disabled`)
    }
    if (opts.roleId !== undefined || opts.roleArchetype !== undefined) {
      if (!isRoleAllowedForSkill(opts.roleId, opts.roleArchetype, detail.allowedRoles)) {
        throw new MetisSkillRegistryError(
          403,
          'SKILL_NOT_ALLOWED_FOR_ROLE',
          `Skill \`${detail.name}\` is not allowed for role \`${opts.roleId ?? opts.roleArchetype ?? 'unknown'}\``,
        )
      }
    }

    // Tier 3: Relative resource read
    if (opts.resourcePath !== undefined && opts.resourcePath.trim().length > 0) {
      const relNorm = this.normalizeRelativeSkillPath(opts.resourcePath)
      const offset = Math.max(0, Math.trunc(opts.offset ?? 0))
      const limitBytes = Math.min(
        MAX_SKILL_FILE_BYTES,
        Math.max(256, Math.trunc(opts.limitBytes ?? DEFAULT_RESOURCE_LIMIT_BYTES)),
      )

      let rawBuf: Buffer
      if (detail.scope === 'builtin') {
        const def = BUILTIN_METIS_SKILLS.find((b) => b.name === detail.name)
        const text = def?.resources[relNorm]
        if (text === undefined) {
          throw new MetisSkillRegistryError(
            404,
            'SKILL_RESOURCE_NOT_FOUND',
            `Resource \`${relNorm}\` not found in built-in skill \`${detail.name}\``,
          )
        }
        rawBuf = Buffer.from(text, 'utf8')
      } else {
        const baseDir = detail.baseDir
        if (!baseDir) {
          throw new MetisSkillRegistryError(500, 'SKILL_NO_BASE_DIR', `Skill \`${detail.name}\` has no base directory`)
        }
        const canonicalRoot = resolveCanonicalPath(baseDir)
        if (!canonicalRoot) {
          throw new MetisSkillRegistryError(400, 'SKILL_INVALID_ROOT', 'Skill base directory cannot be resolved')
        }
        const candidateAbs = resolve(canonicalRoot, ...relNorm.split('/'))
        if (!existsSync(candidateAbs)) {
          throw new MetisSkillRegistryError(
            404,
            'SKILL_RESOURCE_NOT_FOUND',
            `Resource \`${relNorm}\` not found in skill \`${detail.name}\``,
          )
        }
        const st = lstatSync(candidateAbs)
        if (st.isSymbolicLink()) {
          throw new MetisSkillRegistryError(
            403,
            'SKILL_RESOURCE_OUTSIDE_ROOT',
            `Symlink resource rejected: ${relNorm}`,
          )
        }
        if (!st.isFile()) {
          throw new MetisSkillRegistryError(
            400,
            'SKILL_RESOURCE_NOT_FILE',
            `Skill resource is not a regular file: ${relNorm}`,
          )
        }
        const canonicalTarget = resolveCanonicalPath(candidateAbs)
        if (!canonicalTarget || !isPathInsideCanonicalDir(canonicalRoot, canonicalTarget)) {
          throw new MetisSkillRegistryError(
            403,
            'SKILL_RESOURCE_OUTSIDE_ROOT',
            `Skill resource escapes root directory: ${relNorm}`,
          )
        }
        this.assertReadAllowedByGlobalBaseline(canonicalTarget)
        if (st.size > MAX_SKILL_FILE_BYTES) {
          throw new MetisSkillRegistryError(
            413,
            'SKILL_RESOURCE_TOO_LARGE',
            `Skill resource \`${relNorm}\` exceeds ${MAX_SKILL_FILE_BYTES} bytes`,
          )
        }
        rawBuf = readFileSync(canonicalTarget)
      }

      const slice = rawBuf.subarray(offset, offset + limitBytes)
      const truncated = offset + slice.byteLength < rawBuf.byteLength
      return {
        skill: detail,
        action: 'load_resource',
        content: slice.toString('utf8'),
        resourcePath: relNorm,
        offset,
        totalBytes: rawBuf.byteLength,
        truncated,
        inlineCommandsExecuted: 0,
      }
    }

    // Tier 2: Full skill body with pure variable substitution & trusted inline commands
    let renderedBody = substituteSkillVariables(detail.body, {
      ...(detail.baseDir ? { skillDir: detail.baseDir, pluginRoot: detail.baseDir } : {}),
      ...(opts.slashArgs !== undefined ? { slashArgs: opts.slashArgs } : {}),
    })

    let inlineCommandsExecuted = 0
    if (detail.audit.inlineCommands.length > 0) {
      const trustedInlineSet = new Set(detail.trustRecord?.trustedInlineCommands ?? [])
      const canExecInline = detail.trustStatus === 'trusted' && opts.inlineCommandExecutor !== undefined
      const resolvedOutputs = new Map<string, string>()

      for (const item of detail.audit.inlineCommands) {
        const key = `${item.multiline ? 'M' : 'I'}:${item.command}`
        if (resolvedOutputs.has(key)) continue
        const isPinned = detail.scope === 'builtin' || trustedInlineSet.has(item.command)
        if (canExecInline && isPinned && opts.inlineCommandExecutor) {
          try {
            const res = await opts.inlineCommandExecutor(item.command, {
              cwd: opts.cwd,
              timeoutMs: MAX_INLINE_CMD_TIMEOUT_MS,
              maxOutputBytes: MAX_INLINE_CMD_OUTPUT_BYTES,
            })
            inlineCommandsExecuted += 1
            const outText = res.error
              ? `[inline command error: ${res.error}]`
              : res.stdout.trim()
            resolvedOutputs.set(key, outText)
          } catch (err) {
            resolvedOutputs.set(
              key,
              `[inline command failed: ${err instanceof Error ? err.message : String(err)}]`,
            )
          }
        } else {
          resolvedOutputs.set(
            key,
            `\`${item.command}\` *(metis: read-only — inline command not executed because skill trust is \`${detail.trustStatus}\`)*`,
          )
        }
      }

      renderedBody = replaceInlineCommandsInBody(renderedBody, resolvedOutputs)
    }

    const content = formatSkillContentXml({
      name: detail.name,
      scope: detail.scope,
      trustStatus: detail.trustStatus,
      ...(detail.baseDir ? { baseDir: detail.baseDir } : {}),
      body: renderedBody,
      resources: detail.resources.filter((r) => r.kind !== 'script').map((r) => r.relativePath),
      scripts: detail.audit.scripts.map((s) => s.relativePath),
    })

    return {
      skill: detail,
      action: 'load',
      content,
      truncated: false,
      inlineCommandsExecuted,
    }
  }

  /**
   * Resolve and cryptographically verify a bundled `scripts/*` entry for `skill_run`.
   * Re-computes live SHA-256 over the skill directory and script file to detect any drift/tampering.
   */
  resolveScriptForRun(opts: {
    readonly name: string
    readonly script: string
    readonly cwd?: string
    readonly origin?: HostSessionOrigin
    readonly roleId?: string
    readonly roleArchetype?: MetisRoleArchetype | string
  }): ResolvedSkillScript {
    if (opts.origin === 'sidecar') {
      throw new MetisSkillRegistryError(403, 'SIDECAR_SKILLS_DISABLED', 'Sidecar sessions cannot execute skill scripts')
    }
    const detail = this.getSkill(opts.name, { cwd: opts.cwd, includeDisabled: false })
    if (!detail) {
      throw new MetisSkillRegistryError(404, 'SKILL_NOT_FOUND', `Skill \`${opts.name}\` was not found or is disabled`)
    }
    if (opts.roleId !== undefined || opts.roleArchetype !== undefined) {
      if (!isRoleAllowedForSkill(opts.roleId, opts.roleArchetype, detail.allowedRoles)) {
        throw new MetisSkillRegistryError(
          403,
          'SKILL_NOT_ALLOWED_FOR_ROLE',
          `Skill \`${detail.name}\` is not allowed for role \`${opts.roleId ?? opts.roleArchetype ?? 'unknown'}\``,
        )
      }
    }
    if (detail.scope === 'builtin' || !detail.baseDir) {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_HAS_NO_SCRIPTS',
        `Built-in skill \`${detail.name}\` has no executable scripts`,
      )
    }

    const relNorm = this.normalizeRelativeSkillPath(opts.script)
    if (!relNorm.startsWith('scripts/')) {
      throw new MetisSkillRegistryError(
        403,
        'SKILL_SCRIPT_OUTSIDE_SCRIPTS_DIR',
        `skill_run only executes files under scripts/ (got \`${opts.script}\`)`,
      )
    }

    const canonicalRoot = resolveCanonicalPath(detail.baseDir)
    const canonicalScriptsDir = resolveCanonicalPath(join(detail.baseDir, 'scripts'))
    if (!canonicalRoot || !canonicalScriptsDir) {
      throw new MetisSkillRegistryError(404, 'SKILL_SCRIPT_NOT_FOUND', `Skill \`${detail.name}\` has no scripts/ directory`)
    }
    const candidateAbs = resolve(canonicalRoot, ...relNorm.split('/'))
    if (!existsSync(candidateAbs)) {
      throw new MetisSkillRegistryError(
        404,
        'SKILL_SCRIPT_NOT_FOUND',
        `Script \`${relNorm}\` not found in skill \`${detail.name}\``,
      )
    }
    const st = lstatSync(candidateAbs)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new MetisSkillRegistryError(
        403,
        'SKILL_RESOURCE_OUTSIDE_ROOT',
        `Script \`${relNorm}\` must be a regular non-symlink file`,
      )
    }
    const canonicalScript = resolveCanonicalPath(candidateAbs)
    if (!canonicalScript || !isPathInsideCanonicalDir(canonicalScriptsDir, canonicalScript)) {
      throw new MetisSkillRegistryError(
        403,
        'SKILL_RESOURCE_OUTSIDE_ROOT',
        `Script path escapes scripts/ directory: ${relNorm}`,
      )
    }

    const liveHash = computeSkillDirectoryHash(canonicalRoot)
    const liveScript = liveHash.scripts.find((s) => s.relativePath === relNorm)
    if (!liveScript) {
      throw new MetisSkillRegistryError(
        404,
        'SKILL_SCRIPT_NOT_FOUND',
        `Script \`${relNorm}\` not found during live hash verification`,
      )
    }

    const projectRoot =
      detail.scope === 'workspace' && opts.cwd ? resolveProjectRootForSkills(opts.cwd) : undefined
    const trustStore = this.readTrustStore()
    const trust = this.evaluateTrustStatus(
      detail.scope,
      detail.name,
      liveHash.contentHash,
      trustStore,
      projectRoot,
    )
    const trustVerified = Boolean(
      trust.trustStatus === 'trusted' &&
        trust.trustRecord &&
        trust.trustRecord.trustedContentHash === liveHash.contentHash &&
        trust.trustRecord.trustedScripts[relNorm] === liveScript.sha256,
    )

    return {
      skill: detail,
      scriptAbsolutePath: canonicalScript,
      scriptRelativePath: relNorm,
      scriptSha256: liveScript.sha256,
      contentHash: liveHash.contentHash,
      trustStatus: trust.trustStatus,
      trustDrifted: trust.trustDrifted,
      trustVerified,
    }
  }

  saveUserSkill(input: {
    readonly name: string
    readonly content: string
    readonly allowedRoles?: readonly string[]
    readonly trustCurrentVersion?: boolean
    readonly cwd?: string
  }): MetisSkillDetail {
    const name = input.name.trim().normalize('NFKC')
    if (!isValidAgentSkillName(name)) {
      throw new MetisSkillRegistryError(400, 'SKILL_INVALID_NAME', `Invalid skill name: \`${input.name}\``)
    }
    if (typeof input.content !== 'string' || Buffer.byteLength(input.content, 'utf8') > MAX_SKILL_FILE_BYTES) {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_FILE_TOO_LARGE',
        `SKILL.md content must be a string <= ${MAX_SKILL_FILE_BYTES} bytes`,
      )
    }
    const parsed = parseAgentSkillDocument(input.content, { mode: 'strict', expectedName: name })
    if (!parsed.valid) {
      const reasons = parsed.diagnostics
        .filter((d) => d.severity === 'error')
        .map((d) => d.message)
        .join('; ')
      throw new MetisSkillRegistryError(400, 'SKILL_INVALID_DOCUMENT', `Invalid SKILL.md: ${reasons}`)
    }

    const skillDir = join(this.userSkillsDir, name)
    mkdirSync(skillDir, { recursive: true, mode: 0o700 })
    writeTextFileAtomicSync(join(skillDir, 'SKILL.md'), input.content, 0o600)

    if (input.allowedRoles !== undefined) {
      const cfg = this.readSkillsConfig()
      const normalized = normalizeRoleScopeList(input.allowedRoles)
      const nextRoleScopes: Record<string, readonly string[]> = { ...cfg.roleScopes }
      if (normalized.length > 0) {
        nextRoleScopes[name] = normalized
      } else {
        delete nextRoleScopes[name]
      }
      this.writeSkillsConfig({ ...cfg, roleScopes: nextRoleScopes })
    }

    if (input.trustCurrentVersion) {
      const computed = computeSkillDirectoryHash(skillDir)
      const audited = auditSkillDirectory(skillDir, parsed, computed)
      this.pinTrustRecord({
        scope: 'user',
        name,
        trustLevel: 'trusted',
        contentHash: computed.contentHash,
        scripts: computed.scripts,
        inlineCommands: audited.audit.inlineCommands,
      })
    }

    this.onMutated?.()
    const saved = this.getSkill(name, { cwd: input.cwd, includeDisabled: true })
    if (!saved) {
      throw new MetisSkillRegistryError(500, 'SKILL_SAVE_FAILED', `Failed to reload saved skill \`${name}\``)
    }
    return saved
  }

  deleteUserSkill(name: string, opts?: { readonly cwd?: string }): void {
    const trimmed = name.trim().normalize('NFKC')
    if (!isValidAgentSkillName(trimmed)) {
      throw new MetisSkillRegistryError(400, 'SKILL_INVALID_NAME', `Invalid skill name: \`${name}\``)
    }
    const existing = this.getSkill(trimmed, { cwd: opts?.cwd, includeDisabled: true })
    const userDir = join(this.userSkillsDir, trimmed)
    if (!existsSync(userDir)) {
      if (existing?.scope === 'builtin') {
        throw new MetisSkillRegistryError(
          400,
          'BUILTIN_SKILL_PROTECTED',
          `Built-in skill \`${trimmed}\` cannot be deleted (disable it instead)`,
        )
      }
      if (existing?.scope === 'workspace') {
        throw new MetisSkillRegistryError(
          400,
          'WORKSPACE_SKILL_READONLY',
          `Workspace skill \`${trimmed}\` is owned by the repository and cannot be deleted via Metis host API`,
        )
      }
      throw new MetisSkillRegistryError(404, 'SKILL_NOT_FOUND', `User skill \`${trimmed}\` not found`)
    }

    safeRemoveSkillTree(userDir)

    // Clean up config, trust, and global lock entries for the deleted user skill
    const cfg = this.readSkillsConfig()
    const nextRoleScopes = { ...cfg.roleScopes }
    delete nextRoleScopes[trimmed]
    this.writeSkillsConfig({
      schemaVersion: 1,
      disabledSkills: cfg.disabledSkills.filter((n) => n !== trimmed),
      roleScopes: nextRoleScopes,
    })

    const trustStore = this.readTrustStore()
    const userKey = buildSkillTrustKey('user', trimmed)
    if (trustStore.records[userKey]) {
      const nextRecords = { ...trustStore.records }
      delete nextRecords[userKey]
      this.writeTrustStore({ schemaVersion: 1, records: nextRecords })
    }

    if (existsSync(this.lockPath)) {
      try {
        const lockParsed = JSON.parse(readFileSync(this.lockPath, 'utf8')) as PersistedSkillsLockStore
        if (lockParsed.skills && Object.hasOwn(lockParsed.skills, trimmed)) {
          const nextSkills = { ...lockParsed.skills }
          delete nextSkills[trimmed]
          writeTextFileAtomicSync(
            this.lockPath,
            `${JSON.stringify({ schemaVersion: 1, skills: nextSkills }, null, 2)}\n`,
            0o600,
          )
        }
      } catch {
        // ignore
      }
    }

    this.onMutated?.()
  }

  setSkillEnabled(name: string, enabled: boolean, opts?: { readonly cwd?: string }): MetisSkillDetail {
    const detail = this.getSkill(name, { cwd: opts?.cwd, includeDisabled: true })
    if (!detail) {
      throw new MetisSkillRegistryError(404, 'SKILL_NOT_FOUND', `Skill \`${name}\` not found`)
    }
    const cfg = this.readSkillsConfig()
    const nextDisabled = new Set(cfg.disabledSkills)
    const projectRoot =
      detail.scope === 'workspace' && opts?.cwd ? resolveProjectRootForSkills(opts.cwd) : undefined
    const configKey =
      detail.scope === 'workspace' && projectRoot
        ? buildSkillTrustKey('workspace', detail.name, projectRoot)
        : detail.name
    if (enabled) {
      nextDisabled.delete(configKey)
      if (detail.scope !== 'workspace') {
        nextDisabled.delete(detail.name)
      }
    } else {
      nextDisabled.add(configKey)
    }
    this.writeSkillsConfig({
      schemaVersion: 1,
      disabledSkills: [...nextDisabled],
      roleScopes: cfg.roleScopes,
    })
    this.onMutated?.()
    return this.getSkill(detail.name, { cwd: opts?.cwd, includeDisabled: true }) ?? detail
  }

  setSkillRoleScope(
    name: string,
    allowedRoles: readonly string[],
    opts?: { readonly cwd?: string },
  ): MetisSkillDetail {
    const detail = this.getSkill(name, { cwd: opts?.cwd, includeDisabled: true })
    if (!detail) {
      throw new MetisSkillRegistryError(404, 'SKILL_NOT_FOUND', `Skill \`${name}\` not found`)
    }
    const projectRoot =
      detail.scope === 'workspace' && opts?.cwd ? resolveProjectRootForSkills(opts.cwd) : undefined
    const configKey =
      detail.scope === 'workspace' && projectRoot
        ? buildSkillTrustKey('workspace', detail.name, projectRoot)
        : detail.name
    const normalized = normalizeRoleScopeList(allowedRoles)
    const cfg = this.readSkillsConfig()
    const nextRoleScopes: Record<string, readonly string[]> = { ...cfg.roleScopes }
    if (normalized.length > 0) {
      nextRoleScopes[configKey] = normalized
    } else {
      delete nextRoleScopes[configKey]
    }
    this.writeSkillsConfig({
      schemaVersion: 1,
      disabledSkills: cfg.disabledSkills,
      roleScopes: nextRoleScopes,
    })
    this.onMutated?.()
    return this.getSkill(detail.name, { cwd: opts?.cwd, includeDisabled: true }) ?? detail
  }

  pinTrustRecord(input: {
    readonly scope: MetisSkillScope
    readonly name: string
    readonly trustLevel: 'trusted' | 'read_only'
    readonly contentHash: string
    readonly scripts: readonly MetisSkillScriptEntry[]
    readonly inlineCommands: readonly MetisSkillInlineCommand[]
    readonly projectRoot?: string
  }): MetisSkillTrustRecord {
    const trustKey = buildSkillTrustKey(input.scope, input.name, input.projectRoot)
    const trustedScripts: Record<string, string> = {}
    for (const s of input.scripts) {
      trustedScripts[s.relativePath] = s.sha256
    }
    const trustedInlineCommands = [...new Set(input.inlineCommands.map((c) => c.command))]
    const record: MetisSkillTrustRecord = {
      trustKey,
      scope: input.scope,
      name: input.name,
      trustLevel: input.trustLevel,
      trustedContentHash: input.contentHash,
      trustedScripts,
      trustedInlineCommands,
      trustedAt: new Date(this.now()).toISOString(),
      ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
    }
    const store = this.readTrustStore()
    this.writeTrustStore({
      schemaVersion: 1,
      records: { ...store.records, [trustKey]: record },
    })
    return record
  }

  setSkillTrust(input: {
    readonly name: string
    readonly trustLevel: 'trusted' | 'read_only' | 'revoke'
    readonly expectedContentHash: string
    readonly cwd?: string
  }): MetisSkillDetail {
    const detail = this.getSkill(input.name, { cwd: input.cwd, includeDisabled: true })
    if (!detail) {
      throw new MetisSkillRegistryError(404, 'SKILL_NOT_FOUND', `Skill \`${input.name}\` not found`)
    }
    if (detail.scope === 'builtin') {
      throw new MetisSkillRegistryError(
        400,
        'BUILTIN_SKILL_PROTECTED',
        `Built-in skill \`${detail.name}\` trust status is fixed as trusted`,
      )
    }
    if (detail.contentHash !== input.expectedContentHash) {
      throw new MetisSkillRegistryError(
        409,
        'SKILL_HASH_MISMATCH',
        `Skill \`${detail.name}\` changed on disk (expected ${input.expectedContentHash.slice(0, 12)}, got ${detail.contentHash.slice(0, 12)}); re-audit before changing trust`,
      )
    }
    const projectRoot =
      detail.scope === 'workspace' && input.cwd ? resolveProjectRootForSkills(input.cwd) : undefined
    const trustKey = buildSkillTrustKey(detail.scope, detail.name, projectRoot)

    if (input.trustLevel === 'revoke') {
      const store = this.readTrustStore()
      if (store.records[trustKey]) {
        const nextRecords = { ...store.records }
        delete nextRecords[trustKey]
        this.writeTrustStore({ schemaVersion: 1, records: nextRecords })
      }
    } else {
      this.pinTrustRecord({
        scope: detail.scope,
        name: detail.name,
        trustLevel: input.trustLevel,
        contentHash: detail.contentHash,
        scripts: detail.audit.scripts,
        inlineCommands: detail.audit.inlineCommands,
        ...(projectRoot ? { projectRoot } : {}),
      })
    }

    this.onMutated?.()
    return this.getSkill(detail.name, { cwd: input.cwd, includeDisabled: true }) ?? detail
  }

  notifyMutated(): void {
    this.onMutated?.()
  }
}

function replaceInlineCommandsInBody(
  body: string,
  resolvedOutputs: ReadonlyMap<string, string>,
): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const outLines: string[] = []
  let inNormalFence = false
  let inExecFence = false
  let execLines: string[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (inExecFence) {
      if (/^`{3,}\s*$/.test(trimmed)) {
        const cmd = execLines.join('\n').trim()
        const replacement = resolvedOutputs.get(`M:${cmd}`)
        outLines.push(replacement !== undefined ? replacement : `\`\`\`\n${cmd}\n\`\`\``)
        inExecFence = false
        execLines = []
      } else {
        execLines.push(line)
      }
      continue
    }
    if (inNormalFence) {
      outLines.push(line)
      if (/^`{3,}\s*$/.test(trimmed)) inNormalFence = false
      continue
    }
    if (/^`{3,}!\s*$/.test(trimmed)) {
      inExecFence = true
      execLines = []
      continue
    }
    if (/^`{3,}/.test(trimmed)) {
      inNormalFence = true
      outLines.push(line)
      continue
    }

    let resultLine = ''
    let pos = 0
    while (pos < line.length) {
      if (line[pos] === '!' && line[pos + 1] === '`') {
        const end = line.indexOf('`', pos + 2)
        if (end > pos + 2) {
          const cmd = line.slice(pos + 2, end).trim()
          const replacement = resolvedOutputs.get(`I:${cmd}`)
          resultLine += replacement !== undefined ? replacement : line.slice(pos, end + 1)
          pos = end + 1
          continue
        }
      }
      if (line[pos] === '`') {
        const end = line.indexOf('`', pos + 1)
        if (end > pos) {
          resultLine += line.slice(pos, end + 1)
          pos = end + 1
          continue
        }
      }
      resultLine += line[pos]
      pos += 1
    }
    outLines.push(resultLine)
  }

  return outLines.join('\n')
}
