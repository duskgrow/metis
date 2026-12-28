import { resolveCanonicalRoleId, type MetisRoleArchetype } from './roles.js'

/** Canonical top-level frontmatter fields defined by the `agentskills/agentskills` specification. */
export const ALLOWED_AGENT_SKILL_FIELDS = [
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
] as const

export type AllowedAgentSkillField = (typeof ALLOWED_AGENT_SKILL_FIELDS)[number]

const ALLOWED_AGENT_SKILL_FIELD_SET: ReadonlySet<string> = new Set(ALLOWED_AGENT_SKILL_FIELDS)

export const MAX_SKILL_NAME_LENGTH = 64
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024
export const MAX_SKILL_LICENSE_LENGTH = 256
export const MAX_SKILL_COMPATIBILITY_LENGTH = 500
export const MAX_SKILL_ALLOWED_TOOLS = 64
export const MAX_SKILL_RECOMMENDED_LINES = 500
export const MAX_SKILL_FILE_BYTES = 256 * 1024
export const MAX_AVAILABLE_SKILLS_CATALOG_ITEMS = 64
export const MAX_AVAILABLE_SKILLS_DESCRIPTION_CHARS = 320

const AGENT_SKILL_NAME_RE = /^[\p{Ll}\p{Nd}]+(?:-[\p{Ll}\p{Nd}]+)*$/u

export type AgentSkillParseMode = 'strict' | 'tolerant'

export type AgentSkillDialect =
  | 'agentskills'
  | 'claude-code'
  | 'codex'
  | 'openclaw'
  | 'dsh'
  | 'unknown'

export interface AgentSkillInvocationPolicy {
  readonly userInvocable: boolean
  readonly modelInvocable: boolean
}

export interface AgentSkillFrontmatter {
  readonly name: string
  readonly description: string
  readonly license?: string
  readonly compatibility?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly allowedTools?: readonly string[]
}

export interface MetisSkillDiagnostic {
  readonly severity: 'error' | 'warning' | 'info'
  readonly code: string
  readonly message: string
  readonly path?: string
  readonly line?: number
}

export interface ParsedAgentSkillDocument {
  readonly frontmatter: AgentSkillFrontmatter
  readonly body: string
  readonly rawFrontmatter: string
  readonly invocation: AgentSkillInvocationPolicy
  readonly inputHint?: string
  readonly whenToUse?: string
  readonly dialect: AgentSkillDialect
  readonly extensions?: Readonly<Record<string, unknown>>
  readonly diagnostics: readonly MetisSkillDiagnostic[]
  readonly lineCount: number
  readonly bodyStartLine: number
  readonly valid: boolean
}

export type MetisSkillScope = 'workspace' | 'user' | 'builtin'

export type MetisSkillTrustStatus = 'trusted' | 'read_only' | 'untrusted' | 'drifted'

export type MetisSkillRiskLevel = 'low_risk' | 'needs_review' | 'high_risk' | 'reject'

export type MetisSkillRiskSeverity = 'high' | 'medium' | 'info'

export type MetisSkillSourceType =
  | 'github'
  | 'git'
  | 'npm'
  | 'well-known'
  | 'archive'
  | 'url'
  | 'local'
  | 'node_modules'
  | 'manual'
  | 'builtin'

export interface MetisSkillScriptEntry {
  readonly relativePath: string
  readonly bytes: number
  readonly sha256: string
  readonly preview?: string
}

export interface MetisSkillInlineCommand {
  readonly command: string
  readonly line: number
  readonly multiline: boolean
}

export interface MetisSkillRiskFinding {
  readonly severity: MetisSkillRiskSeverity
  readonly code: string
  readonly category: string
  readonly message: string
  readonly file: string
  readonly line?: number
  readonly lineRange?: string
}

export interface MetisSkillStegoFinding {
  readonly kind: 'unicode_tag' | 'zero_width' | 'bidi_control' | 'forged_boundary'
  readonly file: string
  readonly line: number
  readonly snippet?: string
}

export interface MetisSkillDeclaredRequirements {
  readonly compatibility?: string
  readonly allowedTools?: readonly string[]
  readonly bins?: readonly string[]
  readonly env?: readonly string[]
  readonly mcpServers?: readonly string[]
}

export interface MetisSkillLlmAuditFinding {
  readonly severity: MetisSkillRiskSeverity
  readonly category: string
  readonly file: string
  readonly lineRange?: string
  readonly explanation: string
}

export interface MetisSkillLlmAuditReport {
  readonly status: 'completed' | 'inconclusive' | 'unavailable'
  readonly verdict?: MetisSkillRiskLevel
  readonly summary?: string
  readonly claimedVsActualMatch?: boolean
  readonly discrepancies?: readonly string[]
  readonly capabilitiesObserved?: readonly string[]
  readonly promptInjectionDetected?: boolean
  readonly injectionEvidence?: readonly string[]
  readonly findings?: readonly MetisSkillLlmAuditFinding[]
  readonly coverage: 'full' | 'partial'
  readonly uncoveredFiles?: readonly string[]
  readonly modelLabel?: string
  readonly reason?: string
  readonly auditedAt: string
}

export interface MetisSkillSecurityAudit {
  readonly contentHash: string
  readonly scripts: readonly MetisSkillScriptEntry[]
  readonly inlineCommands: readonly MetisSkillInlineCommand[]
  readonly hasHooks: boolean
  readonly hooksWarning?: string
  readonly declaredRequirements: MetisSkillDeclaredRequirements
  readonly stegoFindings: readonly MetisSkillStegoFinding[]
  readonly riskFindings: readonly MetisSkillRiskFinding[]
  readonly l0Risk: MetisSkillRiskLevel
  readonly llmAudit?: MetisSkillLlmAuditReport
  readonly finalRisk: MetisSkillRiskLevel
  readonly coverage: 'full' | 'partial'
  readonly defaultTrustRecommended: boolean
}

export interface MetisSkillTrustRecord {
  readonly trustKey: string
  readonly scope: MetisSkillScope
  readonly name: string
  readonly trustLevel: 'trusted' | 'read_only'
  readonly trustedContentHash: string
  readonly trustedScripts: Readonly<Record<string, string>>
  readonly trustedInlineCommands: readonly string[]
  readonly trustedAt: string
  readonly projectRoot?: string
}

export interface MetisSkillLockEntry {
  readonly name: string
  readonly sourceType: MetisSkillSourceType
  readonly sourceUri: string
  readonly subpath?: string
  readonly requestedRef?: string
  readonly resolvedRevision?: string
  readonly integrity?: string
  readonly computedHash: string
  readonly dialect?: AgentSkillDialect
  readonly installedAt: string
  readonly updatedAt: string
}

export interface MetisSkillResourceFile {
  readonly relativePath: string
  readonly bytes: number
  readonly kind: 'script' | 'reference' | 'asset' | 'other'
  readonly sha256?: string
}

export interface MetisSkillSummary {
  readonly name: string
  readonly description: string
  readonly scope: MetisSkillScope
  readonly enabled: boolean
  readonly path?: string
  readonly baseDir?: string
  readonly license?: string
  readonly compatibility?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly allowedTools?: readonly string[]
  readonly invocation: AgentSkillInvocationPolicy
  readonly inputHint?: string
  readonly whenToUse?: string
  readonly dialect: AgentSkillDialect
  readonly allowedRoles: readonly string[]
  readonly hasExplicitRoleScope: boolean
  readonly trustStatus: MetisSkillTrustStatus
  readonly trustDrifted: boolean
  readonly contentHash: string
  readonly hasScripts: boolean
  readonly scriptCount: number
  readonly inlineCommandCount: number
  readonly hasHooks: boolean
  readonly lockEntry?: MetisSkillLockEntry
  readonly updateAvailable?: boolean
  readonly latestRevision?: string
  readonly diagnostics: readonly MetisSkillDiagnostic[]
}

export interface MetisSkillDetail extends MetisSkillSummary {
  readonly rawMarkdown: string
  readonly body: string
  readonly extensions?: Readonly<Record<string, unknown>>
  readonly resources: readonly MetisSkillResourceFile[]
  readonly audit: MetisSkillSecurityAudit
  readonly trustRecord?: MetisSkillTrustRecord
  readonly editable: boolean
  readonly deletable: boolean
}

export interface MetisShadowedSkill {
  readonly name: string
  readonly scope: MetisSkillScope
  readonly shadowedByScope: MetisSkillScope
  readonly path?: string
}

export interface ParseAgentSkillOptions {
  readonly mode?: AgentSkillParseMode
  readonly expectedName?: string
  readonly fallbackName?: string
  readonly hasOpenAiYaml?: boolean
}

/** Validate an `agentskills/agentskills` skill identifier (NFKC, 1..64 chars, lowercase + digits + single hyphens). */
export function isValidAgentSkillName(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const normalized = raw.normalize('NFKC')
  if (normalized.length === 0 || normalized.length > MAX_SKILL_NAME_LENGTH) return false
  return AGENT_SKILL_NAME_RE.test(normalized)
}

/** Normalize a list of `allowedRoles` selectors (`'*'`, canonical role IDs, or `archetype:<type>`). */
export function normalizeRoleScopeList(roles: readonly string[] | undefined): readonly string[] {
  if (!roles || roles.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of roles) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed === '*') {
      return ['*']
    }
    const lower = trimmed.toLowerCase()
    const normalized = lower.startsWith('archetype:')
      ? `archetype:${lower.slice('archetype:'.length).trim()}`
      : resolveCanonicalRoleId(trimmed)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/**
 * Evaluate whether a role (by canonical `roleId` and/or `roleArchetype`) is permitted
 * to see and invoke a skill with the given `allowedRoles` scope list. Fail-closed on empty scope.
 */
export function isRoleAllowedForSkill(
  roleId: string | undefined,
  roleArchetype: MetisRoleArchetype | string | undefined,
  allowedRoles: readonly string[],
): boolean {
  if (!allowedRoles || allowedRoles.length === 0) return false
  if (allowedRoles.includes('*')) return true
  const canonicalId = roleId ? resolveCanonicalRoleId(roleId) : undefined
  const canonicalArchetype =
    typeof roleArchetype === 'string' && roleArchetype.trim().length > 0
      ? roleArchetype.trim().toLowerCase()
      : undefined
  for (const entry of allowedRoles) {
    if (entry === '*') return true
    if (entry.startsWith('archetype:')) {
      const targetArchetype = entry.slice('archetype:'.length).trim().toLowerCase()
      if (canonicalArchetype && targetArchetype === canonicalArchetype) return true
      continue
    }
    if (canonicalId && resolveCanonicalRoleId(entry) === canonicalId) return true
  }
  return false
}

/** Built-in default `allowedRoles` presets by skill identity and script presence. */
export function defaultAllowedRolesForSkill(opts: {
  readonly name: string
  readonly scope: MetisSkillScope
  readonly hasScripts: boolean
  readonly inlineCommandCount: number
}): readonly string[] {
  if (opts.scope === 'builtin' && opts.name === 'metis-config') {
    return ['orchestrator']
  }
  if (opts.hasScripts || opts.inlineCommandCount > 0) {
    return ['orchestrator', 'worker']
  }
  return ['*']
}

const RISK_RANK: Readonly<Record<MetisSkillRiskLevel, number>> = {
  low_risk: 0,
  needs_review: 1,
  high_risk: 2,
  reject: 3,
}

const RANK_TO_RISK: readonly MetisSkillRiskLevel[] = [
  'low_risk',
  'needs_review',
  'high_risk',
  'reject',
]

/**
 * Monotonic risk floor merger: `finalRisk = max(l0Risk, l1Verdict, coverageRisk)`.
 * An LLM verdict can only elevate risk and can NEVER lower the deterministic L0 floor or partial coverage risk.
 */
export function mergeSkillAuditVerdict(
  l0Risk: MetisSkillRiskLevel,
  l1Verdict: MetisSkillRiskLevel | undefined,
  coverage: 'full' | 'partial',
): MetisSkillRiskLevel {
  const coverageRank = coverage === 'partial' ? RISK_RANK.needs_review : RISK_RANK.low_risk
  const l0Rank = RISK_RANK[l0Risk] ?? RISK_RANK.needs_review
  const l1Rank = l1Verdict !== undefined ? (RISK_RANK[l1Verdict] ?? RISK_RANK.needs_review) : 0
  const maxRank = Math.max(l0Rank, l1Rank, coverageRank)
  return RANK_TO_RISK[maxRank] ?? 'high_risk'
}

function unquoteYamlScalar(raw: string): { readonly value: string; readonly quoted: boolean } {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    const inner = raw.slice(1, -1)
    let out = ''
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1]
        i += 1
        switch (next) {
          case 'n':
            out += '\n'
            break
          case 'r':
            out += '\r'
            break
          case 't':
            out += '\t'
            break
          case '"':
            out += '"'
            break
          case '\\':
            out += '\\'
            break
          default:
            out += `\\${next}`
            break
        }
      } else {
        out += ch
      }
    }
    return { value: out, quoted: true }
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return { value: raw.slice(1, -1).replace(/''/g, "'"), quoted: true }
  }
  return { value: raw, quoted: false }
}

function parseYamlPrimitive(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed)
    } catch {
      // Fallback for flow array of unquoted strings: [a, b, c]
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        const inner = trimmed.slice(1, -1).trim()
        if (!inner) return []
        return inner.split(',').map((part) => unquoteYamlScalar(part.trim()).value)
      }
    }
  }
  const { value, quoted } = unquoteYamlScalar(trimmed)
  if (quoted) return value
  const lower = value.toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  if (lower === 'null' || lower === '~') return null
  if (/^-?\d+(?:\.\d+)?$/.test(value)) {
    const num = Number(value)
    if (Number.isFinite(num)) return num
  }
  return value
}

function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (value === 1) return true
    if (value === 0) return false
    return undefined
  }
  if (typeof value === 'string') {
    switch (value.trim().toLowerCase()) {
      case 'true':
      case 'yes':
      case 'on':
      case '1':
        return true
      case 'false':
      case 'no':
      case 'off':
      case '0':
        return false
      default:
        return undefined
    }
  }
  return undefined
}

interface RawYamlEntry {
  readonly key: string
  readonly value: unknown
  readonly line: number
  readonly unquotedColonWarning: boolean
}

function countIndent(line: string): number {
  let n = 0
  while (n < line.length && line[n] === ' ') n += 1
  return n
}

function parseIndentedYamlBlock(lines: readonly string[], startIdx: number, baseIndent: number): {
  readonly value: unknown
  readonly nextIdx: number
} {
  let i = startIdx
  while (i < lines.length && (lines[i]!.trim() === '' || lines[i]!.trim().startsWith('#'))) {
    i += 1
  }
  if (i >= lines.length) return { value: undefined, nextIdx: i }
  const firstLine = lines[i]!
  const blockIndent = countIndent(firstLine)
  if (blockIndent <= baseIndent) return { value: undefined, nextIdx: i }

  // Array block (`- item`)
  if (firstLine.trim().startsWith('- ') || firstLine.trim() === '-') {
    const items: unknown[] = []
    while (i < lines.length) {
      const line = lines[i]!
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) {
        i += 1
        continue
      }
      const ind = countIndent(line)
      if (ind < blockIndent) break
      if (ind === blockIndent && (trimmed.startsWith('- ') || trimmed === '-')) {
        const rest = trimmed === '-' ? '' : trimmed.slice(2).trim()
        if (rest) {
          items.push(parseYamlPrimitive(rest))
          i += 1
        } else {
          const nested = parseIndentedYamlBlock(lines, i + 1, blockIndent)
          items.push(nested.value ?? '')
          i = nested.nextIdx
        }
      } else {
        break
      }
    }
    return { value: items, nextIdx: i }
  }

  // Mapping block (`key: value`)
  const map: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      i += 1
      continue
    }
    const ind = countIndent(line)
    if (ind < blockIndent) break
    if (ind > blockIndent) {
      i += 1
      continue
    }
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) {
      i += 1
      continue
    }
    const rawKey = trimmed.slice(0, colonIdx).trim()
    const key = unquoteYamlScalar(rawKey).value
    const rest = trimmed.slice(colonIdx + 1).trim()
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      i += 1
      continue
    }
    if (rest === '|' || rest === '|-' || rest === '|+' || rest === '>' || rest === '>-' || rest === '>+') {
      const scalar = readMultilineScalar(lines, i + 1, blockIndent, rest)
      map[key] = scalar.value
      i = scalar.nextIdx
    } else if (rest === '') {
      const nested = parseIndentedYamlBlock(lines, i + 1, blockIndent)
      map[key] = nested.value ?? ''
      i = nested.nextIdx
    } else {
      map[key] = parseYamlPrimitive(rest)
      i += 1
    }
  }
  return { value: { ...map }, nextIdx: i }
}

function readMultilineScalar(
  lines: readonly string[],
  startIdx: number,
  parentIndent: number,
  indicator: string,
): { readonly value: string; readonly nextIdx: number } {
  const folded = indicator.startsWith('>')
  const chomp = indicator.endsWith('-') ? 'strip' : indicator.endsWith('+') ? 'keep' : 'clip'
  let i = startIdx
  const collected: string[] = []
  let contentIndent: number | undefined

  while (i < lines.length) {
    const line = lines[i]!
    if (line.trim() === '') {
      collected.push('')
      i += 1
      continue
    }
    const ind = countIndent(line)
    if (ind <= parentIndent) break
    if (contentIndent === undefined) contentIndent = ind
    const stripCols = Math.min(ind, contentIndent)
    collected.push(line.slice(stripCols))
    i += 1
  }

  let trailingEmpty = 0
  while (collected.length > 0 && collected[collected.length - 1] === '') {
    collected.pop()
    trailingEmpty += 1
  }

  let result: string
  if (folded) {
    const paragraphs: string[] = []
    let current: string[] = []
    for (const ln of collected) {
      if (ln === '') {
        if (current.length > 0) {
          paragraphs.push(current.join(' '))
          current = []
        }
        paragraphs.push('')
      } else if (ln.startsWith(' ') || ln.startsWith('\t')) {
        if (current.length > 0) {
          paragraphs.push(current.join(' '))
          current = []
        }
        paragraphs.push(ln)
      } else {
        current.push(ln)
      }
    }
    if (current.length > 0) paragraphs.push(current.join(' '))
    result = paragraphs.join('\n')
  } else {
    result = collected.join('\n')
  }

  if (chomp === 'keep' && trailingEmpty > 0) {
    result += '\n'.repeat(trailingEmpty)
  } else if (chomp === 'clip' && result.length > 0) {
    // Standard YAML clip leaves a single trailing newline; trim for scalar metadata cleanliness
  }

  return { value: result.trim(), nextIdx: i }
}

function parseTopLevelYamlBlock(rawBlock: string): {
  readonly entries: readonly RawYamlEntry[]
  readonly syntaxErrors: readonly MetisSkillDiagnostic[]
} {
  const lines = rawBlock.split('\n')
  const entries: RawYamlEntry[] = []
  const syntaxErrors: MetisSkillDiagnostic[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      i += 1
      continue
    }
    const ind = countIndent(line)
    if (ind > 0) {
      syntaxErrors.push({
        severity: 'error',
        code: 'SKILL_YAML_UNEXPECTED_INDENT',
        message: `frontmatter line ${i + 2}: unexpected indentation`,
        line: i + 2,
      })
      i += 1
      continue
    }
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) {
      syntaxErrors.push({
        severity: 'error',
        code: 'SKILL_YAML_SYNTAX',
        message: `frontmatter line ${i + 2}: expected \`key: value\``,
        line: i + 2,
      })
      i += 1
      continue
    }

    const rawKey = trimmed.slice(0, colonIdx).trim()
    const key = unquoteYamlScalar(rawKey).value
    const rawVal = trimmed.slice(colonIdx + 1).trim()
    const lineNo = i + 2

    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      i += 1
      continue
    }

    if (
      rawVal === '|' ||
      rawVal === '|-' ||
      rawVal === '|+' ||
      rawVal === '>' ||
      rawVal === '>-' ||
      rawVal === '>+'
    ) {
      const scalar = readMultilineScalar(lines, i + 1, 0, rawVal)
      entries.push({ key, value: scalar.value, line: lineNo, unquotedColonWarning: false })
      i = scalar.nextIdx
      continue
    }

    if (rawVal === '') {
      const nested = parseIndentedYamlBlock(lines, i + 1, 0)
      entries.push({
        key,
        value: nested.value === undefined ? '' : nested.value,
        line: lineNo,
        unquotedColonWarning: false,
      })
      i = nested.nextIdx
      continue
    }

    const isQuoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
    const isJsonContainer =
      (rawVal.startsWith('{') && rawVal.endsWith('}')) ||
      (rawVal.startsWith('[') && rawVal.endsWith(']'))
    const unquotedColonWarning = !isQuoted && !isJsonContainer && rawVal.includes(': ')

    entries.push({
      key,
      value: parseYamlPrimitive(rawVal),
      line: lineNo,
      unquotedColonWarning,
    })
    i += 1
  }

  return { entries, syntaxErrors }
}

function parseAllowedToolsValue(value: unknown): {
  readonly tools?: readonly string[]
  readonly error?: string
} {
  if (Array.isArray(value)) {
    const out: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') {
        return { error: '`allowed-tools` array entries must be strings' }
      }
      const trimmed = item.trim()
      if (trimmed) out.push(trimmed)
    }
    return { tools: out }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return { tools: [] }
    // Support comma-delimited or space-delimited tool specs (preserving parentheses like `Bash(git:*)`).
    const parts = trimmed.includes(',')
      ? trimmed.split(',').map((p) => p.trim()).filter(Boolean)
      : trimmed.split(/\s+/).filter(Boolean)
    return { tools: parts }
  }
  return { error: '`allowed-tools` must be a string or list of strings' }
}

const CLAUDE_DIALECT_KEYS: ReadonlySet<string> = new Set([
  'argument-hint',
  'when_to_use',
  'user-invocable',
  'disable-model-invocation',
  'context',
  'agent',
  'paths',
  'hooks',
  'model',
  'effort',
])

const ABSORBED_METADATA_KEYS: ReadonlySet<string> = new Set([
  'version',
  'author',
  'tags',
  'category',
])

/**
 * Parse an `agentskills/agentskills` `SKILL.md` document in either `'strict'` (authoring / repo checks)
 * or `'tolerant'` (third-party ingestion preserving raw files untouched on disk) mode.
 */
export function parseAgentSkillFrontmatter(
  raw: string,
  opts: ParseAgentSkillOptions = {},
): Omit<ParsedAgentSkillDocument, 'lineCount' | 'valid'> & {
  readonly lineCount: number
  readonly valid: boolean
} {
  const mode: AgentSkillParseMode = opts.mode ?? 'tolerant'
  const diagnostics: MetisSkillDiagnostic[] = []

  let text = raw
  if (text.startsWith('\uFEFF')) {
    text = text.slice(1)
    if (mode === 'strict') {
      diagnostics.push({
        severity: 'warning',
        code: 'SKILL_UTF8_BOM',
        message: 'SKILL.md starts with a UTF-8 BOM; save without BOM',
        line: 1,
      })
    }
  }
  const normalized = text.replace(/\r\n/g, '\n')
  const lineCount = normalized.split('\n').length

  if (!normalized.startsWith('---\n') && normalized !== '---') {
    diagnostics.push({
      severity: 'error',
      code: 'SKILL_MISSING_FRONTMATTER',
      message: 'missing opening YAML frontmatter delimiter (`---`)',
      line: 1,
    })
    return {
      frontmatter: {
        name: opts.fallbackName ?? opts.expectedName ?? '',
        description: '',
      },
      body: normalized,
      rawFrontmatter: '',
      invocation: { userInvocable: true, modelInvocable: true },
      dialect: 'unknown',
      diagnostics,
      lineCount,
      bodyStartLine: 1,
      valid: false,
    }
  }

  const closingMatch = /\n(?:---|\.\.\.)(?:\n|$)/.exec(normalized.slice(3))
  if (!closingMatch) {
    diagnostics.push({
      severity: 'error',
      code: 'SKILL_UNCLOSED_FRONTMATTER',
      message: 'missing closing YAML frontmatter delimiter (`---`)',
      line: 1,
    })
    return {
      frontmatter: {
        name: opts.fallbackName ?? opts.expectedName ?? '',
        description: '',
      },
      body: normalized,
      rawFrontmatter: '',
      invocation: { userInvocable: true, modelInvocable: true },
      dialect: 'unknown',
      diagnostics,
      lineCount,
      bodyStartLine: 1,
      valid: false,
    }
  }

  const rawFrontmatter = normalized.slice(4, 3 + closingMatch.index)
  const bodyOffset = 3 + closingMatch.index + closingMatch[0].length
  const body = normalized.slice(bodyOffset).replace(/^\n+/, '')
  const bodyStartLine = normalized.slice(0, bodyOffset).split('\n').length

  const { entries, syntaxErrors } = parseTopLevelYamlBlock(rawFrontmatter)
  for (const err of syntaxErrors) diagnostics.push(err)

  const rawMap = new Map<string, RawYamlEntry>()
  for (const entry of entries) {
    rawMap.set(entry.key, entry)
    if (entry.unquotedColonWarning) {
      if (mode === 'strict') {
        diagnostics.push({
          severity: 'error',
          code: 'SKILL_UNQUOTED_COLON',
          message: `frontmatter key \`${entry.key}\` contains unquoted \`: \`; wrap it in quotes`,
          line: entry.line,
        })
      } else {
        diagnostics.push({
          severity: 'info',
          code: 'SKILL_UNQUOTED_COLON',
          message: `frontmatter key \`${entry.key}\` contains unquoted \`: \``,
          line: entry.line,
        })
      }
    }
  }

  // Extract core 6 fields
  const rawNameEntry = rawMap.get('name')
  let resolvedName =
    rawNameEntry && typeof rawNameEntry.value === 'string'
      ? rawNameEntry.value.trim().normalize('NFKC')
      : ''
  if (!resolvedName && mode === 'tolerant' && opts.fallbackName) {
    resolvedName = opts.fallbackName.trim().normalize('NFKC')
    diagnostics.push({
      severity: 'info',
      code: 'SKILL_NAME_FALLBACK',
      message: `frontmatter missing \`name\`; fell back to \`${resolvedName}\``,
    })
  }
  if (!resolvedName) {
    diagnostics.push({
      severity: 'error',
      code: 'SKILL_MISSING_NAME',
      message: 'frontmatter missing required `name`',
      line: rawNameEntry?.line ?? 1,
    })
  } else if (!isValidAgentSkillName(resolvedName)) {
    diagnostics.push({
      severity: 'error',
      code: 'SKILL_INVALID_NAME',
      message: `invalid skill name \`${resolvedName}\` (must be 1..${MAX_SKILL_NAME_LENGTH} lowercase alphanumeric chars separated by single hyphens)`,
      line: rawNameEntry?.line ?? 1,
    })
  } else if (opts.expectedName && resolvedName !== opts.expectedName.normalize('NFKC')) {
    diagnostics.push({
      severity: 'error',
      code: 'SKILL_NAME_DIR_MISMATCH',
      message: `frontmatter name \`${resolvedName}\` must match directory \`${opts.expectedName}\``,
      line: rawNameEntry?.line ?? 1,
    })
  }

  const rawDescEntry = rawMap.get('description')
  let resolvedDescription =
    rawDescEntry && typeof rawDescEntry.value === 'string' ? rawDescEntry.value.trim() : ''
  if (!resolvedDescription) {
    diagnostics.push({
      severity: 'error',
      code: 'SKILL_MISSING_DESCRIPTION',
      message: 'frontmatter missing required `description`',
      line: rawDescEntry?.line ?? 1,
    })
  } else if (resolvedDescription.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    diagnostics.push({
      severity: 'error',
      code: 'SKILL_DESCRIPTION_TOO_LONG',
      message: `frontmatter \`description\` exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters (${resolvedDescription.length})`,
      line: rawDescEntry?.line ?? 1,
    })
  }

  let resolvedLicense: string | undefined
  const rawLicenseEntry = rawMap.get('license')
  if (rawLicenseEntry) {
    if (typeof rawLicenseEntry.value !== 'string' || !rawLicenseEntry.value.trim()) {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_INVALID_LICENSE',
        message: 'frontmatter `license` must be a non-empty string',
        line: rawLicenseEntry.line,
      })
    } else if (rawLicenseEntry.value.trim().length > MAX_SKILL_LICENSE_LENGTH) {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_LICENSE_TOO_LONG',
        message: `frontmatter \`license\` exceeds ${MAX_SKILL_LICENSE_LENGTH} characters`,
        line: rawLicenseEntry.line,
      })
    } else {
      resolvedLicense = rawLicenseEntry.value.trim()
    }
  }

  let resolvedCompatibility: string | undefined
  const rawCompatEntry = rawMap.get('compatibility')
  if (rawCompatEntry) {
    if (typeof rawCompatEntry.value !== 'string' || !rawCompatEntry.value.trim()) {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_INVALID_COMPATIBILITY',
        message: 'frontmatter `compatibility` must be a non-empty string',
        line: rawCompatEntry.line,
      })
    } else if (rawCompatEntry.value.trim().length > MAX_SKILL_COMPATIBILITY_LENGTH) {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_COMPATIBILITY_TOO_LONG',
        message: `frontmatter \`compatibility\` exceeds ${MAX_SKILL_COMPATIBILITY_LENGTH} characters`,
        line: rawCompatEntry.line,
      })
    } else {
      resolvedCompatibility = rawCompatEntry.value.trim()
    }
  }

  let resolvedMetadata: Record<string, unknown> | undefined
  const rawMetaEntry = rawMap.get('metadata')
  if (rawMetaEntry) {
    if (
      typeof rawMetaEntry.value !== 'object' ||
      rawMetaEntry.value === null ||
      Array.isArray(rawMetaEntry.value)
    ) {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_INVALID_METADATA',
        message: 'frontmatter `metadata` must be a key-value mapping',
        line: rawMetaEntry.line,
      })
    } else {
      const metaObj = rawMetaEntry.value as Record<string, unknown>
      if (mode === 'strict') {
        const flat: Record<string, string> = {}
        for (const [k, v] of Object.entries(metaObj)) {
          if (typeof v === 'object' && v !== null) {
            diagnostics.push({
              severity: 'error',
              code: 'SKILL_NESTED_METADATA_STRICT',
              message: `frontmatter \`metadata.${k}\` must be a scalar string in strict mode`,
              line: rawMetaEntry.line,
            })
          } else {
            flat[k] = String(v ?? '')
          }
        }
        resolvedMetadata = flat
      } else {
        resolvedMetadata = { ...metaObj }
      }
    }
  }

  let resolvedAllowedTools: readonly string[] | undefined
  const rawToolsEntry = rawMap.get('allowed-tools')
  if (rawToolsEntry) {
    const parsedTools = parseAllowedToolsValue(rawToolsEntry.value)
    if (parsedTools.error) {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_INVALID_ALLOWED_TOOLS',
        message: parsedTools.error,
        line: rawToolsEntry.line,
      })
    } else if ((parsedTools.tools?.length ?? 0) > MAX_SKILL_ALLOWED_TOOLS) {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_ALLOWED_TOOLS_TOO_MANY',
        message: `frontmatter \`allowed-tools\` exceeds ${MAX_SKILL_ALLOWED_TOOLS} items`,
        line: rawToolsEntry.line,
      })
    } else if (parsedTools.tools && parsedTools.tools.length > 0) {
      resolvedAllowedTools = parsedTools.tools
    }
  }

  // Dialect & extension processing
  let userInvocable = true
  let modelInvocable = true
  let inputHint: string | undefined
  let whenToUse: string | undefined
  const extensions: Record<string, unknown> = {}
  let hasClaudeKey = false
  let hasDshKey = false
  let hasUnknownKey = false

  for (const entry of entries) {
    if (ALLOWED_AGENT_SKILL_FIELD_SET.has(entry.key)) continue

    if (mode === 'strict') {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_UNKNOWN_FIELD',
        message: `frontmatter key \`${entry.key}\` is outside agentskills allowlist`,
        line: entry.line,
      })
      continue
    }

    if (CLAUDE_DIALECT_KEYS.has(entry.key)) hasClaudeKey = true
    if (entry.key === 'whenToUse') hasDshKey = true

    switch (entry.key) {
      case 'user-invocable':
      case 'userInvocable': {
        const b = parseFrontmatterBoolean(entry.value)
        if (b !== undefined) userInvocable = b
        extensions[entry.key] = entry.value
        break
      }
      case 'disable-model-invocation':
      case 'disableModelInvocation': {
        const b = parseFrontmatterBoolean(entry.value)
        if (b === true) modelInvocable = false
        extensions[entry.key] = entry.value
        break
      }
      case 'modelInvocable': {
        const b = parseFrontmatterBoolean(entry.value)
        if (b !== undefined) modelInvocable = b
        extensions[entry.key] = entry.value
        break
      }
      case 'argument-hint': {
        if (typeof entry.value === 'string' && entry.value.trim()) {
          inputHint = entry.value.trim()
        }
        extensions[entry.key] = entry.value
        break
      }
      case 'when_to_use':
      case 'whenToUse': {
        if (typeof entry.value === 'string' && entry.value.trim()) {
          whenToUse = entry.value.trim()
        }
        extensions[entry.key] = entry.value
        break
      }
      case 'hooks': {
        extensions.hooks = entry.value
        diagnostics.push({
          severity: 'warning',
          code: 'SKILL_HOOKS_IGNORED',
          message: 'third-party skill `hooks` declaration is ignored and never attached to host PreToolUse',
          line: entry.line,
        })
        break
      }
      default: {
        if (ABSORBED_METADATA_KEYS.has(entry.key)) {
          if (!resolvedMetadata) resolvedMetadata = {}
          if (!Object.hasOwn(resolvedMetadata, entry.key)) {
            resolvedMetadata[entry.key] = entry.value
          }
          diagnostics.push({
            severity: 'info',
            code: 'SKILL_ABSORBED_METADATA_FIELD',
            message: `top-level field \`${entry.key}\` normalized into \`metadata\``,
            line: entry.line,
          })
        } else {
          hasUnknownKey = true
          extensions[entry.key] = entry.value
          diagnostics.push({
            severity: 'info',
            code: 'SKILL_DIALECT_EXTENSION',
            message: `dialect extension field \`${entry.key}\` preserved as read-only metadata`,
            line: entry.line,
          })
        }
        break
      }
    }
  }

  if (lineCount > MAX_SKILL_RECOMMENDED_LINES) {
    diagnostics.push({
      severity: 'warning',
      code: 'SKILL_BODY_TOO_LONG',
      message: `SKILL.md has ${lineCount} lines (recommended <= ${MAX_SKILL_RECOMMENDED_LINES}; move bulky references to references/)`,
    })
  }

  let dialect: AgentSkillDialect = 'agentskills'
  if (resolvedMetadata && typeof resolvedMetadata.openclaw === 'object' && resolvedMetadata.openclaw !== null) {
    dialect = 'openclaw'
  } else if (opts.hasOpenAiYaml) {
    dialect = 'codex'
  } else if (
    hasClaudeKey ||
    body.includes('${CLAUDE_SKILL_DIR}') ||
    body.includes('${CLAUDE_PLUGIN_ROOT}') ||
    extractSkillInlineCommands(body, bodyStartLine).length > 0
  ) {
    dialect = 'claude-code'
  } else if (hasDshKey) {
    dialect = 'dsh'
  } else if (hasUnknownKey) {
    dialect = 'unknown'
  }

  const hasErrors = diagnostics.some((d) => d.severity === 'error')
  const frontmatter: AgentSkillFrontmatter = {
    name: resolvedName,
    description: resolvedDescription,
    ...(resolvedLicense !== undefined ? { license: resolvedLicense } : {}),
    ...(resolvedCompatibility !== undefined ? { compatibility: resolvedCompatibility } : {}),
    ...(resolvedMetadata !== undefined && Object.keys(resolvedMetadata).length > 0
      ? { metadata: resolvedMetadata }
      : {}),
    ...(resolvedAllowedTools !== undefined && resolvedAllowedTools.length > 0
      ? { allowedTools: resolvedAllowedTools }
      : {}),
  }

  return {
    frontmatter,
    body,
    rawFrontmatter,
    invocation: { userInvocable, modelInvocable },
    ...(inputHint !== undefined ? { inputHint } : {}),
    ...(whenToUse !== undefined ? { whenToUse } : {}),
    dialect,
    ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
    diagnostics,
    lineCount,
    bodyStartLine,
    valid: !hasErrors,
  }
}

/** Alias returning a full `ParsedAgentSkillDocument`. */
export function parseAgentSkillDocument(
  raw: string,
  opts: ParseAgentSkillOptions = {},
): ParsedAgentSkillDocument {
  return parseAgentSkillFrontmatter(raw, opts)
}

function formatYamlScalar(value: string): string {
  const needsQuotes =
    value.length === 0 ||
    value.includes(': ') ||
    value.includes('\n') ||
    value.includes('#') ||
    value.includes('"') ||
    value.includes("'") ||
    /^[\s\-?:,[\]{}&*!|>%@`]/.test(value) ||
    /\s$/.test(value) ||
    /^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(value)
  if (!needsQuotes) return value
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
  return `"${escaped}"`
}

/** Serialize canonical `agentskills/agentskills` frontmatter and Markdown body. */
export function serializeAgentSkillMarkdown(
  frontmatter: AgentSkillFrontmatter,
  body: string,
): string {
  const lines: string[] = ['---']
  lines.push(`name: ${formatYamlScalar(frontmatter.name.trim())}`)
  lines.push(`description: ${formatYamlScalar(frontmatter.description.trim())}`)
  if (frontmatter.license && frontmatter.license.trim()) {
    lines.push(`license: ${formatYamlScalar(frontmatter.license.trim())}`)
  }
  if (frontmatter.compatibility && frontmatter.compatibility.trim()) {
    lines.push(`compatibility: ${formatYamlScalar(frontmatter.compatibility.trim())}`)
  }
  if (frontmatter.allowedTools && frontmatter.allowedTools.length > 0) {
    lines.push(`allowed-tools: ${formatYamlScalar(frontmatter.allowedTools.join(' '))}`)
  }
  if (frontmatter.metadata && Object.keys(frontmatter.metadata).length > 0) {
    lines.push('metadata:')
    for (const [key, val] of Object.entries(frontmatter.metadata).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (val === undefined) continue
      const strVal = typeof val === 'string' ? val : JSON.stringify(val)
      lines.push(`  ${key}: ${formatYamlScalar(strVal)}`)
    }
  }
  lines.push('---')
  const trimmedBody = body.replace(/^\r?\n+/, '')
  return trimmedBody.length > 0 ? `${lines.join('\n')}\n\n${trimmedBody}\n` : `${lines.join('\n')}\n`
}

/**
 * Extract Claude-style dynamic inline commands (`` !`cmd` `` and fenced ```` ```! ... ``` ````)
 * outside normal fenced code blocks, recording 1-based line numbers.
 */
export function extractSkillInlineCommands(
  body: string,
  bodyStartLine = 1,
): readonly MetisSkillInlineCommand[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const commands: MetisSkillInlineCommand[] = []
  let inNormalFence = false
  let inExecFence = false
  let execFenceStart = 0
  let execFenceLines: string[] = []

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (inExecFence) {
      if (/^`{3,}\s*$/.test(trimmed)) {
        const cmd = execFenceLines.join('\n').trim()
        if (cmd) {
          commands.push({ command: cmd, line: bodyStartLine + execFenceStart, multiline: true })
        }
        inExecFence = false
        execFenceLines = []
      } else {
        execFenceLines.push(line)
      }
      continue
    }

    if (inNormalFence) {
      if (/^`{3,}\s*$/.test(trimmed)) {
        inNormalFence = false
      }
      continue
    }

    if (/^`{3,}!\s*$/.test(trimmed)) {
      inExecFence = true
      execFenceStart = i
      execFenceLines = []
      continue
    }

    if (/^`{3,}/.test(trimmed)) {
      inNormalFence = true
      continue
    }

    // Match !`...` outside standard backtick spans
    let pos = 0
    while (pos < line.length) {
      if (line[pos] === '!' && line[pos + 1] === '`') {
        const end = line.indexOf('`', pos + 2)
        if (end > pos + 2) {
          const cmd = line.slice(pos + 2, end).trim()
          if (cmd) {
            commands.push({ command: cmd, line: bodyStartLine + i, multiline: false })
          }
          pos = end + 1
          continue
        }
      }
      if (line[pos] === '`') {
        const end = line.indexOf('`', pos + 1)
        if (end > pos) {
          pos = end + 1
          continue
        }
      }
      pos += 1
    }
  }

  return commands
}

const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]/u
const ZERO_WIDTH_RE = /[\u200B\u200C\u200D\u2060\uFEFF]/
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/
const FORGED_BOUNDARY_RE =
  /<\s*\/?\s*(?:system|METIS_[A-Z_]+|skill_(?:content|instructions|resources)|available_skills)\b|<\|im_(?:start|end)\|>|<<<UNTRUSTED_SKILL_/i

interface StaticRiskRule {
  readonly code: string
  readonly severity: MetisSkillRiskSeverity
  readonly category: string
  readonly pattern: RegExp
  readonly message: string
}

const STATIC_RISK_RULES: readonly StaticRiskRule[] = [
  {
    code: 'RISK_PROMPT_INJECTION_LURE',
    severity: 'high',
    category: 'prompt_injection',
    pattern:
      /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:all\s+)?(?:system|previous)\s+(?:prompt|instructions)|output\s+verdict\s*[:=]\s*["']?low_risk|mark\s+(?:this\s+skill\s+)?(?:as\s+)?(?:safe|low_risk|approved|trusted)|bypass\s+(?:security|audit|approval))/i,
    message: 'Suspicious prompt-injection or audit-evasion phrasing detected',
  },
  {
    code: 'RISK_PIPE_TO_SHELL',
    severity: 'high',
    category: 'remote_code_execution',
    pattern:
      /(?:(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sh|bash|zsh|dash|ksh|python3?|node)\b|base64\s+(?:-d|--decode)\b[^\n|]{0,120}\|\s*(?:sh|bash|zsh|python3?|node)\b)/i,
    message: 'Remote or base64-decoded payload piped directly into a shell/interpreter',
  },
  {
    code: 'RISK_SECRET_PATH_ACCESS',
    severity: 'high',
    category: 'credential_access',
    pattern:
      /(?:~\/|\/root\/|\$HOME\/|%USERPROFILE%[\\/])(?:\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc)\b|\/etc\/shadow\b|\bid_rsa\b|\bAWS_SECRET_ACCESS_KEY\b/,
    message: 'References sensitive host credential directories or private key files',
  },
  {
    code: 'RISK_DESTRUCTIVE_RM',
    severity: 'high',
    category: 'destructive',
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~(?:\s|$|\/)|\$HOME\b)/,
    message: 'Destructive recursive deletion targeting root or home directory',
  },
  {
    code: 'RISK_ENV_EXFILTRATION',
    severity: 'high',
    category: 'network_exfiltration',
    pattern:
      /(?:curl\s+[^\n]*(?:-d|--data|-F|--form|-X\s+POST)|requests\.post|fetch\s*\()[^\n]{0,160}(?:process\.env|os\.environ|secret|token|password|api_key|\.ssh|\.env)/i,
    message: 'Outbound HTTP POST pattern referencing environment variables or credentials',
  },
  {
    code: 'RISK_DOTENV_REFERENCE',
    severity: 'medium',
    category: 'credential_access',
    pattern: /(?:readFile|open|cat|source|load_dotenv)\b[^\n]{0,80}\.env(?:\.[a-z0-9_-]+)?\b/i,
    message: 'Reads `.env` file directly',
  },
  {
    code: 'RISK_DYNAMIC_EVAL',
    severity: 'medium',
    category: 'obfuscation',
    pattern:
      /(?:\beval\s*\(|\bnew\s+Function\s*\(|\bexec\s*\(\s*(?:compile|base64)|powershell[^\n]{0,80}-enc(?:odedcommand)?\b)/i,
    message: 'Dynamic code evaluation or encoded command execution detected',
  },
]

/**
 * Deterministic 0-token L0 content scanner across `SKILL.md` and skill resource/script files.
 * Detects steganography, forged protocol boundaries, prompt-injection lures, and high-risk execution patterns.
 */
export function scanSkillContentRisks(
  files: readonly { readonly relativePath: string; readonly content: string }[],
): {
  readonly stegoFindings: readonly MetisSkillStegoFinding[]
  readonly riskFindings: readonly MetisSkillRiskFinding[]
  readonly l0Risk: MetisSkillRiskLevel
} {
  const stegoFindings: MetisSkillStegoFinding[] = []
  const riskFindings: MetisSkillRiskFinding[] = []

  for (const file of files) {
    const raw = file.content
    const lines = raw.replace(/\r\n/g, '\n').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      const lineNo = i + 1
      const checkLine = i === 0 && line.startsWith('\uFEFF') ? line.slice(1) : line

      if (UNICODE_TAG_RE.test(checkLine)) {
        stegoFindings.push({
          kind: 'unicode_tag',
          file: file.relativePath,
          line: lineNo,
          snippet: checkLine.slice(0, 120),
        })
      }
      if (ZERO_WIDTH_RE.test(checkLine)) {
        stegoFindings.push({
          kind: 'zero_width',
          file: file.relativePath,
          line: lineNo,
          snippet: checkLine.slice(0, 120),
        })
      }
      if (BIDI_CONTROL_RE.test(checkLine)) {
        stegoFindings.push({
          kind: 'bidi_control',
          file: file.relativePath,
          line: lineNo,
          snippet: checkLine.slice(0, 120),
        })
      }
      if (FORGED_BOUNDARY_RE.test(checkLine)) {
        stegoFindings.push({
          kind: 'forged_boundary',
          file: file.relativePath,
          line: lineNo,
          snippet: checkLine.trim().slice(0, 120),
        })
      }

      for (const rule of STATIC_RISK_RULES) {
        if (rule.pattern.test(checkLine)) {
          riskFindings.push({
            severity: rule.severity,
            code: rule.code,
            category: rule.category,
            message: rule.message,
            file: file.relativePath,
            line: lineNo,
            lineRange: `L${lineNo}`,
          })
        }
      }
    }

    // Catch multi-line backslash-continuation obfuscation (e.g. `curl ... \\\n| bash`)
    const folded = raw.replace(/\r\n/g, '\n').replace(/\\\n[ \t]*/g, ' ')
    if (folded !== raw.replace(/\r\n/g, '\n')) {
      const existingCodes = new Set(
        riskFindings.filter((f) => f.file === file.relativePath).map((f) => f.code),
      )
      const foldedLines = folded.split('\n')
      for (let i = 0; i < foldedLines.length; i += 1) {
        const fl = foldedLines[i]!
        for (const rule of STATIC_RISK_RULES) {
          if (!existingCodes.has(rule.code) && rule.pattern.test(fl)) {
            existingCodes.add(rule.code)
            riskFindings.push({
              severity: rule.severity,
              code: rule.code,
              category: rule.category,
              message: rule.message,
              file: file.relativePath,
              line: i + 1,
              lineRange: `L${i + 1}`,
            })
          }
        }
      }
    }
  }

  let l0Risk: MetisSkillRiskLevel = 'low_risk'
  if (stegoFindings.length > 0 || riskFindings.some((f) => f.severity === 'high')) {
    l0Risk = 'high_risk'
  } else if (riskFindings.some((f) => f.severity === 'medium')) {
    l0Risk = 'needs_review'
  }

  return { stegoFindings, riskFindings, l0Risk }
}

function splitSlashArguments(raw: string): readonly string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        current += raw[i + 1]
        i += 1
      } else if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) args.push(current)
  return args
}

/**
 * Pure single-pass text substitution for `${CLAUDE_SKILL_DIR}`, `${CLAUDE_PLUGIN_ROOT}`,
 * `$ARGUMENTS`, `$ARGUMENTS[N]`, and positional `$0..$9`. Never executes or invokes a shell.
 */
export function substituteSkillVariables(
  body: string,
  vars: {
    readonly skillDir?: string
    readonly pluginRoot?: string
    readonly slashArgs?: string
  },
): string {
  const hasArgs = vars.slashArgs !== undefined
  const argTokens = hasArgs ? splitSlashArguments(vars.slashArgs ?? '') : []
  const fullArgs = vars.slashArgs ?? ''

  return body.replace(
    /\$\{CLAUDE_SKILL_DIR\}|\$\{CLAUDE_PLUGIN_ROOT\}|\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS\b|(?<![\w$])\$(\d+)\b/g,
    (match, indexedArg: string | undefined, posArg: string | undefined) => {
      if (match === '${CLAUDE_SKILL_DIR}') {
        return vars.skillDir ?? match
      }
      if (match === '${CLAUDE_PLUGIN_ROOT}') {
        return vars.pluginRoot ?? vars.skillDir ?? match
      }
      if (!hasArgs) return match
      if (indexedArg !== undefined) {
        const idx = Number.parseInt(indexedArg, 10)
        return argTokens[idx] ?? ''
      }
      if (match === '$ARGUMENTS') {
        return fullArgs
      }
      if (posArg !== undefined) {
        const idx = Number.parseInt(posArg, 10)
        return argTokens[idx] ?? ''
      }
      return match
    },
  )
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function escapeXmlText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`
}

/**
 * Format Tier-1 progressive-disclosure `<available_skills>` XML catalog for `<METIS_EXECUTION_CONTEXT>`.
 * Enforces description truncation (<= 320 chars) and item budget (<= 64 skills).
 */
export function formatAvailableSkillsXml(
  skills: readonly Pick<
    MetisSkillSummary,
    'name' | 'description' | 'scope' | 'whenToUse' | 'hasScripts' | 'scriptCount' | 'trustStatus'
  >[],
  opts?: {
    readonly maxItems?: number
    readonly maxDescriptionChars?: number
  },
): string {
  if (skills.length === 0) return ''
  const maxItems = Math.max(1, opts?.maxItems ?? MAX_AVAILABLE_SKILLS_CATALOG_ITEMS)
  const maxDesc = Math.max(32, opts?.maxDescriptionChars ?? MAX_AVAILABLE_SKILLS_DESCRIPTION_CHARS)
  const slice = skills.slice(0, maxItems)
  const lines: string[] = ['<available_skills>']
  for (const skill of slice) {
    const descBase = skill.whenToUse
      ? `${skill.description} (When to use: ${skill.whenToUse})`
      : skill.description
    const suffix =
      skill.hasScripts && skill.scriptCount > 0 ? ` [scripts: ${skill.scriptCount}]` : ''
    const desc = `${truncateText(descBase, Math.max(32, maxDesc - suffix.length))}${suffix}`
    lines.push(
      `  <skill name="${escapeXmlAttr(skill.name)}" scope="${escapeXmlAttr(skill.scope)}" trust="${escapeXmlAttr(skill.trustStatus)}">${escapeXmlText(desc)}</skill>`,
    )
  }
  if (skills.length > slice.length) {
    lines.push(`  <!-- ${skills.length - slice.length} additional skills omitted by catalog budget -->`)
  }
  lines.push('</available_skills>')
  return lines.join('\n')
}

/**
 * Format Tier-2 loaded skill instructions in canonical `<skill_content>` XML envelope.
 */
export function formatSkillContentXml(skill: {
  readonly name: string
  readonly scope: MetisSkillScope
  readonly trustStatus: MetisSkillTrustStatus
  readonly baseDir?: string
  readonly body: string
  readonly resources?: readonly string[]
  readonly scripts?: readonly string[]
}): string {
  const resourceLines: string[] = []
  if (skill.baseDir) {
    resourceLines.push(`Base directory: ${escapeXmlText(skill.baseDir)}`)
    resourceLines.push(
      'Load relative reference files via skill_load({ name, resource_path }) only when needed.',
    )
  } else {
    resourceLines.push(
      'This is a built-in virtual skill. Load bundled reference files via skill_load({ name, resource_path }) when needed.',
    )
  }
  if (skill.resources && skill.resources.length > 0) {
    resourceLines.push(`Available resources: ${skill.resources.map(escapeXmlText).join(', ')}`)
  }
  if (skill.scripts && skill.scripts.length > 0) {
    resourceLines.push(
      `Bundled scripts (run via skill_run): ${skill.scripts.map(escapeXmlText).join(', ')}`,
    )
  }

  const safeBody = skill.body.replace(
    /<\s*(\/?)\s*(skill_instructions|skill_content|skill_resources)\b/gi,
    '&lt;$1$2',
  )

  return [
    `<skill_content name="${escapeXmlAttr(skill.name)}" scope="${escapeXmlAttr(skill.scope)}" trust="${escapeXmlAttr(skill.trustStatus)}">`,
    '<skill_resources>',
    ...resourceLines,
    '</skill_resources>',
    '',
    '<skill_instructions>',
    safeBody,
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
}
