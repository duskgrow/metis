import { execFile } from 'node:child_process'
import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { lookup as defaultDnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  RuntimeLocalSkillCandidate,
  RuntimeSkillAuditRequest,
  RuntimeSkillAuditResponse,
  RuntimeSkillCheckUpdatesRequest,
  RuntimeSkillCheckUpdatesResponse,
  RuntimeSkillDiscoverLocalRequest,
  RuntimeSkillDiscoverLocalResponse,
  RuntimeSkillInstallApplyRequest,
  RuntimeSkillInstallApplyResponse,
  RuntimeSkillInstallPreviewCandidate,
  RuntimeSkillInstallPreviewRequest,
  RuntimeSkillInstallPreviewResponse,
  RuntimeSkillUpdateApplyRequest,
  RuntimeSkillUpdateApplyResponse,
  RuntimeSkillUpdateFileDiff,
  RuntimeSkillUpdatePreviewRequest,
  RuntimeSkillUpdatePreviewResponse,
  RuntimeSkillUpdateStatusEntry,
} from '@metis/protocol'
import {
  MAX_SKILL_FILE_BYTES,
  defaultAllowedRolesForSkill,
  isValidAgentSkillName,
  parseAgentSkillDocument,
  type AgentSkillDialect,
  type MetisSkillDetail,
  type MetisSkillDiagnostic,
  type MetisSkillLockEntry,
  type MetisSkillScope,
  type MetisSkillSecurityAudit,
  type MetisSkillSourceType,
} from '@metis/protocol/skills'
import { classifyIpAddress, type DnsLookupFn } from './fast-decision-service.ts'
import { resolveCanonicalPath } from './permission-policy.ts'
import {
  MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES,
  SkillArchiveError,
  extractSkillArchiveBuffer,
  extractTarGzBuffer,
  writeArchiveEntriesToDir,
  type ExtractedArchiveEntry,
} from './skill-archive.ts'
import { MetisSkillLlmAuditor, type SkillAuditInputFile } from './skill-auditor.ts'
import {
  MetisSkillRegistry,
  MetisSkillRegistryError,
  auditSkillDirectory,
  computeSkillDirectoryHash,
  resolveProjectRootForSkills,
  safeRemoveSkillTree,
} from './skills.ts'

const STAGE_TTL_MS = 10 * 60 * 1000
const MAX_ACTIVE_STAGES = 16
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024
const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

export type ParsedExternalSkillSource =
  | {
      readonly kind: 'github'
      readonly owner: string
      readonly repo: string
      readonly requestedRef?: string
      readonly subpath?: string
      readonly skillFilter?: string
      readonly canonicalUri: string
    }
  | {
      readonly kind: 'git'
      readonly repoUrl: string
      readonly requestedRef?: string
      readonly subpath?: string
      readonly skillFilter?: string
      readonly canonicalUri: string
    }
  | {
      readonly kind: 'npm'
      readonly packageName: string
      readonly requestedRange?: string
      readonly canonicalUri: string
    }
  | {
      readonly kind: 'archive'
      readonly url: string
      readonly canonicalUri: string
    }
  | {
      readonly kind: 'skill_url'
      readonly url: string
      readonly canonicalUri: string
    }
  | {
      readonly kind: 'well_known'
      readonly origin: string
      readonly canonicalUri: string
    }

export type ExecGitFn = (
  args: readonly string[],
  opts: { readonly cwd?: string; readonly timeoutMs?: number },
) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>

export interface MetisSkillPackageManagerOptions {
  readonly registry: MetisSkillRegistry
  readonly metisHome: string
  readonly auditor?: MetisSkillLlmAuditor
  readonly fetchImpl?: typeof fetch
  readonly execGitImpl?: ExecGitFn
  readonly dnsLookup?: DnsLookupFn
  readonly now?: () => number
  readonly randomBytes?: (size: number) => Buffer
  readonly homeDir?: string
}

interface StagedSkillEntry {
  readonly candidate: RuntimeSkillInstallPreviewCandidate
  readonly stagedDir: string
  readonly contentHash: string
  readonly audit: MetisSkillSecurityAudit
}

interface ActiveInstallStage {
  readonly stageId: string
  readonly kind: 'install'
  readonly createdAtMs: number
  readonly expiresAtMs: number
  readonly stageRoot: string
  readonly entriesByName: ReadonlyMap<string, StagedSkillEntry>
}

interface ActiveUpdateStage {
  readonly stageId: string
  readonly kind: 'update'
  readonly createdAtMs: number
  readonly expiresAtMs: number
  readonly stageRoot: string
  readonly name: string
  readonly scope: MetisSkillScope
  readonly projectRoot?: string
  readonly stagedDir: string
  readonly newContentHash: string
  readonly latestRevision?: string
  readonly integrity?: string
  readonly dialect: AgentSkillDialect
  readonly lockEntry: MetisSkillLockEntry
  readonly locallyModified: boolean
  readonly audit: MetisSkillSecurityAudit
}

type ActiveStage = ActiveInstallStage | ActiveUpdateStage

interface PersistedLockFile {
  readonly schemaVersion: 1
  readonly skills: Record<string, MetisSkillLockEntry>
}

function defaultExecGit(
  args: readonly string[],
  opts: { readonly cwd?: string; readonly timeoutMs?: number },
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'protocol.file.allow=never',
        '-c',
        'protocol.ext.allow=never',
        '-c',
        'http.followRedirects=false',
        '-c',
        'core.symlinks=false',
        '-c',
        'core.fsmonitor=false',
        ...args,
      ],
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: 'echo',
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code)
            : 1
          resolvePromise({
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? err.message),
            exitCode: code,
          })
          return
        }
        resolvePromise({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: 0,
        })
      },
    )
  })
}

function writeAtomicJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const nonce = nodeRandomBytes(4).toString('hex')
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${nonce}.tmp`
  const text = `${JSON.stringify(data, null, 2)}\n`
  try {
    writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup errors
    }
    throw err
  }
}

function sanitizeRelativeSubpath(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let decoded = raw.trim()
  try {
    decoded = decodeURIComponent(decoded)
  } catch {
    throw new MetisSkillRegistryError(
      400,
      'SKILL_INVALID_SUBPATH',
      `Malformed percent-encoding in skill subpath: ${raw}`,
    )
  }
  if (!decoded) return undefined
  if (
    decoded.includes('\0') ||
    decoded.startsWith('/') ||
    decoded.startsWith('\\') ||
    /^[A-Za-z]:/.test(decoded)
  ) {
    throw new MetisSkillRegistryError(
      400,
      'SKILL_INVALID_SUBPATH',
      `Skill subpath must be relative: ${raw}`,
    )
  }
  const segments = decoded.replaceAll('\\', '/').split('/').filter(Boolean)
  if (segments.some((s) => s === '.' || s === '..')) {
    throw new MetisSkillRegistryError(
      400,
      'SKILL_INVALID_SUBPATH',
      `Skill subpath cannot contain traversal segments: ${raw}`,
    )
  }
  return segments.length > 0 ? segments.join('/') : undefined
}

function assertSafeGitRef(ref: string): void {
  if (!ref || ref.startsWith('-') || /[\s\0~^:?*[\]\\]/.test(ref)) {
    throw new MetisSkillRegistryError(
      400,
      'SKILL_INVALID_SOURCE',
      `Invalid git ref: ${ref}`,
    )
  }
}

function assertSafeGitHubSlugSegment(segment: string, label: 'owner' | 'repo'): void {
  if (
    !segment ||
    segment === '.' ||
    segment === '..' ||
    segment.startsWith('-') ||
    !/^[A-Za-z0-9_.-]+$/.test(segment)
  ) {
    throw new MetisSkillRegistryError(
      400,
      'SKILL_INVALID_SOURCE',
      `Invalid GitHub ${label}: ${segment}`,
    )
  }
}

async function assertSafePublicHost(host: string, dnsLookup: DnsLookupFn): Promise<void> {
  const cleanHost = host.trim().replace(/^\[|\]$/g, '')
  if (!cleanHost || cleanHost.includes('%')) {
    throw new MetisSkillRegistryError(400, 'SKILL_SSRF_BLOCKED', 'Invalid or zone-scoped hostname')
  }
  const addresses =
    isIP(cleanHost) !== 0
      ? [{ address: cleanHost, family: isIP(cleanHost) }]
      : await dnsLookup(cleanHost, { all: true, verbatim: true }).catch(() => {
          throw new MetisSkillRegistryError(
            400,
            'SKILL_SSRF_BLOCKED',
            `DNS resolution failed for host "${cleanHost}"`,
          )
        })

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new MetisSkillRegistryError(400, 'SKILL_SSRF_BLOCKED', `No DNS records for "${cleanHost}"`)
  }
  for (const rec of addresses) {
    const cls = classifyIpAddress(rec.address)
    if (cls !== 'public') {
      throw new MetisSkillRegistryError(
        403,
        'SKILL_SSRF_BLOCKED',
        `External skill access blocked for non-public address (${cls})`,
      )
    }
  }
}

async function assertSafeGitRepoUrl(repoUrl: string, dnsLookup: DnsLookupFn): Promise<void> {
  if (!repoUrl || repoUrl.startsWith('-') || repoUrl.includes('\0')) {
    throw new MetisSkillRegistryError(
      400,
      'SKILL_INVALID_SOURCE',
      `Invalid git repository URL: ${repoUrl}`,
    )
  }
  if (repoUrl.startsWith('https://')) {
    await assertSafeExternalUrl(repoUrl, dnsLookup)
    return
  }
  if (repoUrl.startsWith('ssh://')) {
    let url: URL
    try {
      url = new URL(repoUrl)
    } catch {
      throw new MetisSkillRegistryError(400, 'SKILL_INVALID_SOURCE', `Invalid ssh git URL: ${repoUrl}`)
    }
    if (url.password) {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_SSRF_BLOCKED',
        'SSH git URLs with embedded passwords are forbidden',
      )
    }
    await assertSafePublicHost(url.hostname, dnsLookup)
    return
  }
  if (repoUrl.startsWith('git@')) {
    const scpMatch = /^git@([^:/\s]+):(.+)$/.exec(repoUrl)
    if (!scpMatch?.[1] || !scpMatch[2]) {
      throw new MetisSkillRegistryError(400, 'SKILL_INVALID_SOURCE', `Invalid git@ URL: ${repoUrl}`)
    }
    await assertSafePublicHost(scpMatch[1], dnsLookup)
    return
  }
  throw new MetisSkillRegistryError(
    400,
    'SKILL_INVALID_SOURCE',
    `Unsupported git protocol for ${repoUrl}; only https://, ssh://, and git@ are allowed`,
  )
}

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly hasMinor: boolean
  readonly hasPatch: boolean
  readonly prerelease: readonly string[]
}

function parseSemverParts(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  if (!cleaned) return null
  const dashIdx = cleaned.indexOf('-')
  const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned
  const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : ''
  const coreParts = coreStr.split('.')
  if (coreParts.length < 1 || coreParts.length > 3) return null
  if (coreParts.some((p) => !/^\d+$/.test(p))) return null
  const major = Number.parseInt(coreParts[0]!, 10)
  const hasMinor = coreParts.length >= 2
  const hasPatch = coreParts.length >= 3
  const minor = hasMinor ? Number.parseInt(coreParts[1]!, 10) : 0
  const patch = hasPatch ? Number.parseInt(coreParts[2]!, 10) : 0
  const prerelease = preStr ? preStr.split('.').filter((s) => s.length > 0) : []
  return { major, minor, patch, hasMinor, hasPatch, prerelease }
}

function compareSemverCore(
  a: { readonly major: number; readonly minor: number; readonly patch: number },
  b: { readonly major: number; readonly minor: number; readonly patch: number },
): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

function compareSemverAsc(a: string, b: string): number {
  const pa = parseSemverParts(a)
  const pb = parseSemverParts(b)
  if (!pa || !pb) return a.localeCompare(b)
  const coreDiff = compareSemverCore(pa, pb)
  if (coreDiff !== 0) return coreDiff
  const aHasPre = pa.prerelease.length > 0
  const bHasPre = pb.prerelease.length > 0
  if (!aHasPre && !bHasPre) return 0
  // Per SemVer 2.0.0 §11: prerelease versions have lower precedence than the matching stable release.
  if (aHasPre && !bHasPre) return -1
  if (!aHasPre && bHasPre) return 1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ai = pa.prerelease[i]
    const bi = pb.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10)
      if (diff !== 0) return diff
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1
    }
  }
  return 0
}

function resolveNpmTargetVersion(
  packument: {
    readonly 'dist-tags'?: Record<string, string>
    readonly versions?: Record<string, unknown>
  },
  requestedRange?: string,
): string | undefined {
  const versions = packument.versions ?? {}
  const distTags = packument['dist-tags'] ?? {}
  const raw = requestedRange?.trim()
  if (!raw || raw === 'latest') {
    return distTags.latest
  }
  if (distTags[raw]) {
    return distTags[raw]
  }
  const isCaret = raw.startsWith('^')
  const isTilde = raw.startsWith('~')
  if (!isCaret && !isTilde && versions[raw]) {
    return raw
  }
  const stripped = raw.replace(/^[\^~]/, '')
  const lower = parseSemverParts(stripped)
  if (!lower) {
    return versions[stripped] ? stripped : distTags.latest
  }

  let upper: { readonly major: number; readonly minor: number; readonly patch: number }
  if (isTilde) {
    upper = lower.hasMinor
      ? { major: lower.major, minor: lower.minor + 1, patch: 0 }
      : { major: lower.major + 1, minor: 0, patch: 0 }
  } else if (isCaret) {
    if (!lower.hasMinor) {
      upper = { major: lower.major + 1, minor: 0, patch: 0 }
    } else if (lower.major > 0) {
      upper = { major: lower.major + 1, minor: 0, patch: 0 }
    } else if (!lower.hasPatch) {
      upper = { major: 0, minor: lower.minor + 1, patch: 0 }
    } else if (lower.minor > 0) {
      upper = { major: 0, minor: lower.minor + 1, patch: 0 }
    } else {
      upper = { major: 0, minor: 0, patch: lower.patch + 1 }
    }
  } else {
    // Partial bare version like `1` or `1.2`
    upper = !lower.hasMinor
      ? { major: lower.major + 1, minor: 0, patch: 0 }
      : !lower.hasPatch
        ? { major: lower.major, minor: lower.minor + 1, patch: 0 }
        : { major: lower.major, minor: lower.minor, patch: lower.patch + 1 }
  }

  const lowerCanonical = `${lower.major}.${lower.minor}.${lower.patch}${
    lower.prerelease.length > 0 ? `-${lower.prerelease.join('.')}` : ''
  }`
  const matching = Object.keys(versions)
    .filter((v) => {
      const candidate = parseSemverParts(v)
      if (!candidate) return false
      if (candidate.prerelease.length > 0) {
        // Only opt into prereleases on the exact same [major, minor, patch] tuple when range includes a prerelease.
        if (lower.prerelease.length === 0 || compareSemverCore(candidate, lower) !== 0) {
          return false
        }
      }
      return (
        compareSemverAsc(v, lowerCanonical) >= 0 &&
        compareSemverCore(candidate, upper) < 0
      )
    })
    .sort(compareSemverAsc)
  if (matching.length > 0) {
    return matching[matching.length - 1]
  }
  return versions[stripped] ? stripped : distTags.latest
}

function replaceDirectoryAtomically(stagedSourceDir: string, destDir: string, nowMs: number): void {
  const nonce = nodeRandomBytes(4).toString('hex')
  const tmpDest = `${destDir}.staging.${process.pid}.${nowMs}.${nonce}`
  const backupDir = `${destDir}.backup.${process.pid}.${nowMs}.${nonce}`
  let movedExisting = false
  try {
    cpSync(stagedSourceDir, tmpDest, { recursive: true })
    if (existsSync(destDir)) {
      renameSync(destDir, backupDir)
      movedExisting = true
    }
    renameSync(tmpDest, destDir)
    if (movedExisting) {
      try {
        safeRemoveSkillTree(backupDir)
      } catch {
        // best-effort backup cleanup
      }
    }
  } catch (err) {
    try {
      safeRemoveSkillTree(tmpDest)
    } catch {
      // ignore
    }
    if (movedExisting && !existsSync(destDir) && existsSync(backupDir)) {
      try {
        renameSync(backupDir, destDir)
      } catch {
        // ignore rollback failure
      }
    }
    throw err
  }
}

/**
 * Parse a user-provided external skill source string into a canonical adapter descriptor.
 * Supports: `npm:<pkg>[@range]`, `owner/repo[@ref][#skill]`, GitHub URLs, Git URLs,
 * `.skill`/`.zip`/`.tar.gz` archive URLs, direct `SKILL.md` URLs, and `.well-known` origins.
 */
export function parseExternalSkillSource(rawInput: string): ParsedExternalSkillSource {
  const trimmed = rawInput.trim()
  if (!trimmed || trimmed.includes('\0') || /\s/.test(trimmed)) {
    throw new MetisSkillRegistryError(400, 'SKILL_INVALID_SOURCE', `Invalid skill source: ${rawInput}`)
  }

  // 1. npm:<pkg>[@range]
  if (trimmed.startsWith('npm:')) {
    const body = trimmed.slice(4).trim()
    if (!body) {
      throw new MetisSkillRegistryError(400, 'SKILL_INVALID_SOURCE', 'npm source missing package name')
    }
    let packageName = body
    let requestedRange: string | undefined
    const atIdx = body.startsWith('@') ? body.indexOf('@', 1) : body.indexOf('@')
    if (atIdx > 0) {
      packageName = body.slice(0, atIdx)
      requestedRange = body.slice(atIdx + 1) || undefined
    }
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(packageName)) {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_INVALID_SOURCE',
        `Invalid npm package name: ${packageName}`,
      )
    }
    return {
      kind: 'npm',
      packageName,
      ...(requestedRange ? { requestedRange } : {}),
      canonicalUri: requestedRange ? `npm:${packageName}@${requestedRange}` : `npm:${packageName}`,
    }
  }

  // 2. SSH git URL (`git@host:owner/repo.git` or `ssh://...`)
  if (trimmed.startsWith('git@') || trimmed.startsWith('ssh://')) {
    const hashIdx = trimmed.indexOf('#')
    const base = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed
    const skillFilter = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) || undefined : undefined
    return {
      kind: 'git',
      repoUrl: base,
      ...(skillFilter ? { skillFilter } : {}),
      canonicalUri: trimmed,
    }
  }

  // 3. HTTPS URLs
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      throw new MetisSkillRegistryError(400, 'SKILL_INVALID_SOURCE', `Invalid URL: ${trimmed}`)
    }
    const skillFilter = url.hash ? url.hash.slice(1) || undefined : undefined
    const pathname = url.pathname.replace(/\/+$/, '')

    if (url.hostname === 'github.com') {
      if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(trimmed)) {
        throw new MetisSkillRegistryError(
          400,
          'SKILL_INVALID_SUBPATH',
          `GitHub URL cannot contain path traversal segments: ${trimmed}`,
        )
      }
      const parts = pathname.split('/').filter(Boolean)
      if (parts.length >= 2) {
        const owner = parts[0]!
        const repo = parts[1]!.replace(/\.git$/i, '')
        assertSafeGitHubSlugSegment(owner, 'owner')
        assertSafeGitHubSlugSegment(repo, 'repo')
        if (parts[2] === 'tree' && parts.length >= 4) {
          const requestedRef = parts[3]
          if (requestedRef) assertSafeGitRef(requestedRef)
          const subpath = sanitizeRelativeSubpath(
            parts.length > 4 ? parts.slice(4).join('/') : undefined,
          )
          return {
            kind: 'github',
            owner,
            repo,
            ...(requestedRef ? { requestedRef } : {}),
            ...(subpath ? { subpath } : {}),
            ...(skillFilter ? { skillFilter } : {}),
            canonicalUri: `${owner}/${repo}${requestedRef ? `@${requestedRef}` : ''}`,
          }
        }
        return {
          kind: 'github',
          owner,
          repo,
          ...(skillFilter ? { skillFilter } : {}),
          canonicalUri: `${owner}/${repo}`,
        }
      }
    }

    if (pathname.endsWith('.git')) {
      const cleanUrl = `${url.origin}${url.pathname}`
      return {
        kind: 'git',
        repoUrl: cleanUrl,
        ...(skillFilter ? { skillFilter } : {}),
        canonicalUri: cleanUrl,
      }
    }

    if (/\.(?:skill|zip|tar\.gz|tgz)$/i.test(pathname)) {
      return { kind: 'archive', url: trimmed, canonicalUri: trimmed }
    }

    if (/\/SKILL\.md$/i.test(pathname)) {
      return { kind: 'skill_url', url: trimmed, canonicalUri: trimmed }
    }

    return {
      kind: 'well_known',
      origin: url.origin,
      canonicalUri: url.origin,
    }
  }

  // 4. Shorthand `owner/repo[@ref][#skill]`
  const shorthandMatch =
    /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@([A-Za-z0-9._/-]+))?(?:#([A-Za-z0-9_.-]+))?$/.exec(
      trimmed,
    )
  if (shorthandMatch) {
    const owner = shorthandMatch[1]!
    const repo = shorthandMatch[2]!.replace(/\.git$/i, '')
    const requestedRef = shorthandMatch[3]
    const skillFilter = shorthandMatch[4]
    assertSafeGitHubSlugSegment(owner, 'owner')
    assertSafeGitHubSlugSegment(repo, 'repo')
    if (requestedRef) assertSafeGitRef(requestedRef)
    return {
      kind: 'github',
      owner,
      repo,
      ...(requestedRef ? { requestedRef } : {}),
      ...(skillFilter ? { skillFilter } : {}),
      canonicalUri: `${owner}/${repo}${requestedRef ? `@${requestedRef}` : ''}${
        skillFilter ? `#${skillFilter}` : ''
      }`,
    }
  }

  throw new MetisSkillRegistryError(
    400,
    'SKILL_INVALID_SOURCE',
    `Unsupported skill source format: ${rawInput} (expected owner/repo, npm:<pkg>, git URL, .skill/.zip URL, or https://<domain>)`,
  )
}

async function assertSafeExternalUrl(rawUrl: string, dnsLookup: DnsLookupFn): Promise<URL> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new MetisSkillRegistryError(400, 'SKILL_INVALID_URL', `Invalid URL: ${rawUrl}`)
  }
  if (url.protocol !== 'https:') {
    throw new MetisSkillRegistryError(
      400,
      'SKILL_SSRF_BLOCKED',
      `Only HTTPS URLs are permitted for external skill downloads (got ${url.protocol})`,
    )
  }
  if (url.username || url.password) {
    throw new MetisSkillRegistryError(
      400,
      'SKILL_SSRF_BLOCKED',
      'URLs with embedded credentials are forbidden',
    )
  }
  await assertSafePublicHost(url.hostname, dnsLookup)
  return url
}

function readNpmRegistryFromNpmrc(homeDir: string): string {
  const npmrcPath = join(homeDir, '.npmrc')
  if (!existsSync(npmrcPath)) return DEFAULT_NPM_REGISTRY
  try {
    const raw = readFileSync(npmrcPath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
      const match = /^registry\s*=\s*(\S+)$/i.exec(trimmed)
      if (match && match[1]) {
        const candidate = match[1].replace(/\/+$/, '')
        if (candidate.startsWith('https://')) return candidate
      }
    }
  } catch {
    // fallback to default npm registry
  }
  return DEFAULT_NPM_REGISTRY
}

function verifySriIntegrity(data: Buffer, integrity: string): boolean {
  const match = /^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)$/.exec(integrity.trim())
  if (!match) return false
  const alg = match[1]!
  const expectedBuf = Buffer.from(match[2]!, 'base64')
  const actualBuf = createHash(alg).update(data).digest()
  if (expectedBuf.length !== actualBuf.length) return false
  return timingSafeEqual(expectedBuf, actualBuf)
}

function stripArchiveTopDirectory(
  entries: readonly ExtractedArchiveEntry[],
): readonly ExtractedArchiveEntry[] {
  if (entries.length === 0) return entries
  const firstSegments = new Set(entries.map((e) => e.path.split('/')[0]))
  if (firstSegments.size === 1) {
    const prefix = `${[...firstSegments][0]}/`
    if (entries.every((e) => e.path.startsWith(prefix))) {
      return entries
        .map((e) => ({ path: e.path.slice(prefix.length), data: e.data }))
        .filter((e) => e.path.length > 0)
    }
  }
  return entries
}

interface DiscoveredSkillPackage {
  readonly name: string
  readonly dir: string
  readonly subpath?: string
  readonly skippedItems: readonly string[]
}

function discoverSkillsInExtractedRoot(
  extractRoot: string,
  opts?: { readonly subpath?: string; readonly skillFilter?: string },
): { readonly packages: readonly DiscoveredSkillPackage[]; readonly warnings: readonly string[] } {
  const warnings: string[] = []
  const skippedItems: string[] = []

  const safeSubpath = sanitizeRelativeSubpath(opts?.subpath)
  const searchRoot = safeSubpath
    ? resolve(extractRoot, ...safeSubpath.split('/'))
    : extractRoot
  const canonExtractRoot = resolveCanonicalPath(extractRoot) ?? resolve(extractRoot)
  const canonSearchRoot = resolveCanonicalPath(searchRoot) ?? resolve(searchRoot)
  const relFromRoot = relative(canonExtractRoot, canonSearchRoot)
  if (relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    throw new MetisSkillRegistryError(
      400,
      'SKILL_INVALID_SUBPATH',
      `Subpath "${opts?.subpath ?? ''}" escapes extraction root`,
    )
  }
  if (!existsSync(searchRoot)) {
    throw new MetisSkillRegistryError(
      404,
      'SKILL_SUBPATH_NOT_FOUND',
      `Subpath "${opts?.subpath ?? ''}" not found in package`,
    )
  }

  // Support file-level Claude Plugin command subpaths (e.g. `commands/deploy.md`) during updates
  if (lstatSync(searchRoot).isFile()) {
    if (!searchRoot.toLowerCase().endsWith('.md')) {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_INVALID_SUBPATH',
        `File subpath "${opts?.subpath ?? ''}" is not a markdown command/skill file`,
      )
    }
    const stem = basename(searchRoot)
      .slice(0, -3)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (!stem || !isValidAgentSkillName(stem)) {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_INVALID_NAME',
        `Invalid skill name derived from command file "${opts?.subpath ?? ''}"`,
      )
    }
    const raw = readFileSync(searchRoot, 'utf8')
    const convertedDir = join(extractRoot, '__converted_commands__', stem)
    mkdirSync(convertedDir, { recursive: true, mode: 0o700 })
    const content = raw.trimStart().startsWith('---')
      ? raw
      : `---\nname: ${stem}\ndescription: "Imported Claude command /${stem}"\n---\n\n${raw}`
    writeFileSync(join(convertedDir, 'SKILL.md'), content, { encoding: 'utf8', mode: 0o600 })
    return {
      packages: [
        {
          name: stem,
          dir: convertedDir,
          ...(safeSubpath ? { subpath: safeSubpath } : {}),
          skippedItems,
        },
      ],
      warnings,
    }
  }

  // Inspect Claude Plugin manifest if present (report skipped hooks/mcp cleanly)
  const claudePluginJson = join(searchRoot, '.claude-plugin', 'plugin.json')
  if (existsSync(claudePluginJson) || existsSync(join(searchRoot, 'hooks')) || existsSync(join(searchRoot, '.mcp.json'))) {
    if (existsSync(join(searchRoot, 'hooks'))) {
      skippedItems.push('hooks/ (third-party hooks are never attached to Metis PreToolUse)')
    }
    if (existsSync(join(searchRoot, '.mcp.json'))) {
      skippedItems.push('.mcp.json (external MCP servers must be configured explicitly in Settings)')
    }
  }

  const found: DiscoveredSkillPackage[] = []
  const seenNames = new Set<string>()

  const addSkillDir = (dir: string, relSubpath?: string): void => {
    const skillMd = join(dir, 'SKILL.md')
    if (!existsSync(skillMd)) return
    const raw = readFileSync(skillMd, 'utf8')
    const fallbackName = basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    const parsed = parseAgentSkillDocument(raw, { mode: 'tolerant', fallbackName })
    const name = parsed.frontmatter.name || fallbackName
    if (!name || !isValidAgentSkillName(name)) {
      warnings.push(`Skipped directory "${relSubpath ?? basename(dir)}" with invalid skill name "${name}"`)
      return
    }
    if (opts?.skillFilter && name !== opts.skillFilter) return
    if (seenNames.has(name)) return
    seenNames.add(name)
    found.push({
      name,
      dir,
      ...(relSubpath ? { subpath: relSubpath } : {}),
      skippedItems,
    })
  }

  // 1. Direct root SKILL.md
  if (existsSync(join(searchRoot, 'SKILL.md'))) {
    addSkillDir(searchRoot, safeSubpath)
  }

  // 2. Standard multi-skill directories (`skills/*/SKILL.md`, `.agents/skills/*/SKILL.md`)
  for (const containerRel of ['skills', '.agents/skills']) {
    const containerAbs = join(searchRoot, ...containerRel.split('/'))
    if (!existsSync(containerAbs) || !lstatSync(containerAbs).isDirectory()) continue
    for (const entry of readdirSync(containerAbs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const entrySubpath = safeSubpath
        ? `${safeSubpath}/${containerRel}/${entry.name}`
        : `${containerRel}/${entry.name}`
      addSkillDir(join(containerAbs, entry.name), entrySubpath)
    }
  }

  // 3. Claude Plugin legacy `commands/*.md` conversion when no skills matched or alongside skills
  const commandsDir = join(searchRoot, 'commands')
  if (existsSync(commandsDir) && lstatSync(commandsDir).isDirectory()) {
    for (const entry of readdirSync(commandsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const stem = entry.name
        .slice(0, -3)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
      if (!stem || !isValidAgentSkillName(stem) || seenNames.has(stem)) continue
      if (opts?.skillFilter && stem !== opts.skillFilter) continue
      const raw = readFileSync(join(commandsDir, entry.name), 'utf8')
      const convertedDir = join(extractRoot, '__converted_commands__', stem)
      mkdirSync(convertedDir, { recursive: true, mode: 0o700 })
      const content = raw.trimStart().startsWith('---')
        ? raw
        : `---\nname: ${stem}\ndescription: "Imported Claude command /${stem}"\n---\n\n${raw}`
      writeFileSync(join(convertedDir, 'SKILL.md'), content, { encoding: 'utf8', mode: 0o600 })
      seenNames.add(stem)
      found.push({
        name: stem,
        dir: convertedDir,
        subpath: safeSubpath ? `${safeSubpath}/commands/${entry.name}` : `commands/${entry.name}`,
        skippedItems,
      })
    }
  }

  return { packages: found, warnings }
}

/** Simple bounded line-based unified diff generator for skill updates. */
export function buildSimpleUnifiedDiff(
  beforeText: string,
  afterText: string,
  relPath: string,
): string {
  if (beforeText === afterText) return ''
  const oldLines = beforeText.length > 0 ? beforeText.replace(/\r\n/g, '\n').split('\n') : []
  const newLines = afterText.length > 0 ? afterText.replace(/\r\n/g, '\n').split('\n') : []
  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`]

  let start = 0
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1
  }
  let oldEnd = oldLines.length - 1
  let newEnd = newLines.length - 1
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1
    newEnd -= 1
  }

  const ctxStart = Math.max(0, start - 2)
  const oldCtxEnd = Math.min(oldLines.length - 1, oldEnd + 2)
  const newCtxEnd = Math.min(newLines.length - 1, newEnd + 2)
  const oldCount = oldCtxEnd >= ctxStart ? oldCtxEnd - ctxStart + 1 : 0
  const newCount = newCtxEnd >= ctxStart ? newCtxEnd - ctxStart + 1 : 0
  out.push(`@@ -${ctxStart + 1},${oldCount} +${ctxStart + 1},${newCount} @@`)

  for (let i = ctxStart; i < start; i += 1) {
    out.push(` ${oldLines[i]}`)
  }
  for (let i = start; i <= oldEnd; i += 1) {
    out.push(`-${oldLines[i]}`)
  }
  for (let i = start; i <= newEnd; i += 1) {
    out.push(`+${newLines[i]}`)
  }
  const trailingStartOld = oldEnd + 1
  const trailingLimit = Math.min(oldLines.length, trailingStartOld + 2)
  for (let i = trailingStartOld; i < trailingLimit; i += 1) {
    out.push(` ${oldLines[i]}`)
  }

  return out.slice(0, 200).join('\n')
}

function buildAuditInputFilesFromComputed(
  computed: ReturnType<typeof computeSkillDirectoryHash>,
): readonly SkillAuditInputFile[] {
  return computed.files.map((f) => {
    const isBinary = f.contentBuffer.subarray(0, 4096).includes(0)
    if (isBinary || f.bytes > MAX_SKILL_FILE_BYTES) {
      return { relativePath: f.relativePath, bytes: f.bytes, binary: isBinary }
    }
    return {
      relativePath: f.relativePath,
      bytes: f.bytes,
      content: f.contentBuffer.toString('utf8'),
    }
  })
}

/**
 * Zero-dependency external Agent Skills package manager covering GitHub/Git (incl. Claude Plugin),
 * npm direct `.tgz` + SRI (zero `postinstall`), `.well-known`/URL/archives, local/node_modules scan,
 * L0+L1 audit staging, lockfiles (`$METIS_HOME/host/skills-lock.json` & workspace `skills-lock.json` v2),
 * and `check -> diff -> apply` updates.
 */
export class MetisSkillPackageManager {
  private readonly registry: MetisSkillRegistry
  private readonly metisHome: string
  private readonly stageBaseDir: string
  private readonly lockPath: string
  private readonly auditor: MetisSkillLlmAuditor
  private readonly fetchImpl: typeof fetch
  private readonly execGitImpl: ExecGitFn
  private readonly dnsLookup: DnsLookupFn
  private readonly now: () => number
  private readonly randomBytes: (size: number) => Buffer
  private readonly homeDir: string
  private readonly stages = new Map<string, ActiveStage>()

  constructor(options: MetisSkillPackageManagerOptions) {
    this.registry = options.registry
    this.metisHome = resolve(options.metisHome)
    this.stageBaseDir = join(this.metisHome, 'tmp', 'skill-stage')
    this.lockPath = join(this.metisHome, 'host', 'skills-lock.json')
    this.auditor = options.auditor ?? new MetisSkillLlmAuditor()
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.execGitImpl = options.execGitImpl ?? defaultExecGit
    this.dnsLookup = options.dnsLookup ?? (defaultDnsLookup as unknown as DnsLookupFn)
    this.now = options.now ?? (() => Date.now())
    this.randomBytes = options.randomBytes ?? nodeRandomBytes
    this.homeDir = options.homeDir ?? homedir()
  }

  private pruneExpiredStages(): void {
    const nowMs = this.now()
    for (const [id, stage] of this.stages) {
      if (stage.expiresAtMs <= nowMs) {
        this.stages.delete(id)
        try {
          safeRemoveSkillTree(stage.stageRoot)
        } catch {
          // ignore
        }
      }
    }
    while (this.stages.size >= MAX_ACTIVE_STAGES) {
      const oldest = this.stages.keys().next().value
      if (!oldest) break
      const st = this.stages.get(oldest)
      this.stages.delete(oldest)
      if (st) {
        try {
          safeRemoveSkillTree(st.stageRoot)
        } catch {
          // ignore
        }
      }
    }
    // Best-effort sweep of orphaned staging dirs left on disk by prior crashed processes (> 1h old)
    if (existsSync(this.stageBaseDir)) {
      try {
        for (const entry of readdirSync(this.stageBaseDir)) {
          if (!entry.startsWith('stg_') && !entry.startsWith('upd_')) continue
          if (this.stages.has(entry)) continue
          const full = join(this.stageBaseDir, entry)
          try {
            const st = statSync(full)
            if (nowMs - st.mtimeMs > 60 * 60 * 1000) {
              safeRemoveSkillTree(full)
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }
  }

  dispose(): void {
    for (const stage of this.stages.values()) {
      try {
        safeRemoveSkillTree(stage.stageRoot)
      } catch {
        // ignore
      }
    }
    this.stages.clear()
  }

  private async safeFetchBuffer(rawUrl: string): Promise<{ readonly buffer: Buffer; readonly contentType: string }> {
    const MAX_REDIRECT_HOPS = 5
    let currentUrl = rawUrl
    let res: Response | undefined
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      await assertSafeExternalUrl(currentUrl, this.dnsLookup)
      res = await this.fetchImpl(currentUrl, {
        redirect: 'manual',
        headers: { 'user-agent': 'Metis-SkillPackageManager/1.0' },
      })
      if (
        res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308
      ) {
        const location = res.headers.get('location')
        if (!location) {
          throw new MetisSkillRegistryError(
            502,
            'SKILL_DOWNLOAD_FAILED',
            `Redirect response ${res.status} missing Location header for ${currentUrl}`,
          )
        }
        if (hop === MAX_REDIRECT_HOPS) {
          throw new MetisSkillRegistryError(
            502,
            'SKILL_DOWNLOAD_FAILED',
            `Too many redirects (${MAX_REDIRECT_HOPS}) while fetching ${rawUrl}`,
          )
        }
        currentUrl = new URL(location, currentUrl).toString()
        continue
      }
      break
    }
    if (!res || !res.ok) {
      throw new MetisSkillRegistryError(
        502,
        'SKILL_DOWNLOAD_FAILED',
        `Download failed with HTTP ${res?.status ?? 0} for ${currentUrl}`,
      )
    }
    const contentLength = Number.parseInt(res.headers.get('content-length') ?? '', 10)
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
      throw new MetisSkillRegistryError(
        413,
        'SKILL_DOWNLOAD_TOO_LARGE',
        `Download exceeds ${MAX_DOWNLOAD_BYTES} bytes`,
      )
    }
    const arrBuf = await res.arrayBuffer()
    if (arrBuf.byteLength > MAX_DOWNLOAD_BYTES) {
      throw new MetisSkillRegistryError(
        413,
        'SKILL_DOWNLOAD_TOO_LARGE',
        `Download exceeds ${MAX_DOWNLOAD_BYTES} bytes`,
      )
    }
    return {
      buffer: Buffer.from(arrBuf),
      contentType: res.headers.get('content-type') ?? '',
    }
  }

  private async safeFetchJson<T>(rawUrl: string): Promise<T> {
    const { buffer } = await this.safeFetchBuffer(rawUrl)
    try {
      return JSON.parse(buffer.toString('utf8')) as T
    } catch {
      throw new MetisSkillRegistryError(502, 'SKILL_INVALID_REMOTE_JSON', `Invalid JSON from ${rawUrl}`)
    }
  }

  private readGlobalLockFile(): PersistedLockFile {
    if (!existsSync(this.lockPath)) return { schemaVersion: 1, skills: {} }
    try {
      const parsed = JSON.parse(readFileSync(this.lockPath, 'utf8')) as Partial<PersistedLockFile>
      return {
        schemaVersion: 1,
        skills: parsed.skills && typeof parsed.skills === 'object' ? { ...parsed.skills } : {},
      }
    } catch {
      return { schemaVersion: 1, skills: {} }
    }
  }

  private writeGlobalLockEntry(entry: MetisSkillLockEntry): void {
    const current = this.readGlobalLockFile()
    const nextSkills: Record<string, MetisSkillLockEntry> = {}
    const merged = { ...current.skills, [entry.name]: entry }
    for (const key of Object.keys(merged).sort((a, b) => a.localeCompare(b))) {
      const item = merged[key]
      if (item) nextSkills[key] = item
    }
    writeAtomicJson(this.lockPath, { schemaVersion: 1, skills: nextSkills })
  }

  private writeWorkspaceLockEntry(projectRoot: string, entry: MetisSkillLockEntry): void {
    const wsLockPath = join(projectRoot, 'skills-lock.json')
    let existingSkills: Record<string, Record<string, unknown>> = {}
    if (existsSync(wsLockPath)) {
      try {
        const parsed = JSON.parse(readFileSync(wsLockPath, 'utf8')) as Record<string, unknown>
        if (parsed.skills && typeof parsed.skills === 'object' && !Array.isArray(parsed.skills)) {
          existingSkills = { ...(parsed.skills as Record<string, Record<string, unknown>>) }
        }
      } catch {
        // overwrite corrupt workspace lock cleanly
      }
    }
    existingSkills[entry.name] = {
      source: entry.sourceUri,
      sourceType: entry.sourceType,
      ...(entry.subpath ? { skillPath: entry.subpath } : {}),
      computedHash: entry.computedHash,
    }
    const sorted: Record<string, Record<string, unknown>> = {}
    for (const key of Object.keys(existingSkills).sort((a, b) => a.localeCompare(b))) {
      sorted[key] = existingSkills[key]!
    }
    writeAtomicJson(wsLockPath, { version: 2, skills: sorted })
  }

  private async fetchIntoStage(
    parsedSource: ParsedExternalSkillSource,
    extractDir: string,
  ): Promise<{
    readonly sourceType: MetisSkillSourceType
    readonly sourceUri: string
    readonly requestedRef?: string
    readonly resolvedRevision?: string
    readonly integrity?: string
    readonly subpath?: string
    readonly skillFilter?: string
  }> {
    mkdirSync(extractDir, { recursive: true, mode: 0o700 })

    switch (parsedSource.kind) {
      case 'github': {
        assertSafeGitHubSlugSegment(parsedSource.owner, 'owner')
        assertSafeGitHubSlugSegment(parsedSource.repo, 'repo')
        const ref = parsedSource.requestedRef ?? 'HEAD'
        assertSafeGitRef(ref)
        let resolvedRevision: string | undefined
        try {
          const lsOut = await this.execGitImpl(
            ['ls-remote', '--', `https://github.com/${parsedSource.owner}/${parsedSource.repo}.git`, ref],
            { timeoutMs: 15_000 },
          )
          if (lsOut.exitCode === 0) {
            const sha = lsOut.stdout.trim().split(/\s+/)[0]
            if (sha && /^[0-9a-f]{40}$/i.test(sha)) resolvedRevision = sha
          }
        } catch {
          // fallback cleanly when git binary is unavailable
        }
        const tarballUrl = `https://codeload.github.com/${encodeURIComponent(parsedSource.owner)}/${encodeURIComponent(parsedSource.repo)}/tar.gz/${encodeURIComponent(resolvedRevision ?? ref)}`
        const { buffer } = await this.safeFetchBuffer(tarballUrl)
        const entries = stripArchiveTopDirectory(
          extractTarGzBuffer(buffer, { maxBytes: MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES }),
        )
        writeArchiveEntriesToDir(entries, extractDir)
        return {
          sourceType: 'github',
          sourceUri: parsedSource.canonicalUri,
          ...(parsedSource.requestedRef ? { requestedRef: parsedSource.requestedRef } : {}),
          ...(resolvedRevision ? { resolvedRevision } : {}),
          ...(parsedSource.subpath ? { subpath: parsedSource.subpath } : {}),
          ...(parsedSource.skillFilter ? { skillFilter: parsedSource.skillFilter } : {}),
        }
      }

      case 'git': {
        await assertSafeGitRepoUrl(parsedSource.repoUrl, this.dnsLookup)
        if (parsedSource.requestedRef) assertSafeGitRef(parsedSource.requestedRef)
        const cloneArgs = [
          'clone',
          '--depth',
          '1',
          '--filter=blob:none',
          ...(parsedSource.requestedRef ? ['--branch', parsedSource.requestedRef] : []),
          '--',
          parsedSource.repoUrl,
          extractDir,
        ]
        const res = await this.execGitImpl(cloneArgs, { timeoutMs: 60_000 })
        if (res.exitCode !== 0) {
          throw new MetisSkillRegistryError(
            502,
            'SKILL_GIT_CLONE_FAILED',
            `git clone failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
          )
        }
        const revOut = await this.execGitImpl(['rev-parse', 'HEAD'], { cwd: extractDir, timeoutMs: 10_000 })
        const resolvedRevision = revOut.exitCode === 0 ? revOut.stdout.trim() : undefined
        safeRemoveSkillTree(join(extractDir, '.git'))
        return {
          sourceType: 'git',
          sourceUri: parsedSource.canonicalUri,
          ...(parsedSource.requestedRef ? { requestedRef: parsedSource.requestedRef } : {}),
          ...(resolvedRevision ? { resolvedRevision } : {}),
          ...(parsedSource.subpath ? { subpath: parsedSource.subpath } : {}),
          ...(parsedSource.skillFilter ? { skillFilter: parsedSource.skillFilter } : {}),
        }
      }

      case 'npm': {
        const registryBase = readNpmRegistryFromNpmrc(this.homeDir)
        const encodedPkg = parsedSource.packageName.replace('/', '%2F')
        const packument = await this.safeFetchJson<{
          readonly 'dist-tags'?: Record<string, string>
          readonly versions?: Record<
            string,
            { readonly dist?: { readonly tarball?: string; readonly integrity?: string } }
          >
        }>(`${registryBase}/${encodedPkg}`)

        const versions = packument.versions ?? {}
        const targetVersion = resolveNpmTargetVersion(packument, parsedSource.requestedRange)
        const versionMeta = targetVersion ? versions[targetVersion] : undefined
        const tarballUrl = versionMeta?.dist?.tarball
        const integrity = versionMeta?.dist?.integrity
        if (!targetVersion || !tarballUrl) {
          throw new MetisSkillRegistryError(
            404,
            'SKILL_NPM_VERSION_NOT_FOUND',
            `Could not resolve npm version for ${parsedSource.canonicalUri}`,
          )
        }
        // Direct .tgz download + cryptographic SRI verification (ZERO npm install / ZERO postinstall!)
        const { buffer } = await this.safeFetchBuffer(tarballUrl)
        if (!integrity || !verifySriIntegrity(buffer, integrity)) {
          throw new MetisSkillRegistryError(
            400,
            'SKILL_SRI_MISMATCH',
            `npm tarball integrity check failed for ${parsedSource.packageName}@${targetVersion}`,
          )
        }
        const rawEntries = stripArchiveTopDirectory(
          extractTarGzBuffer(buffer, { maxBytes: MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES }),
        )
        // Extract ONLY skills/** or root SKILL.md + references/scripts/assets (never package scripts!)
        const skillEntries = rawEntries.filter(
          (e) =>
            e.path === 'SKILL.md' ||
            e.path.startsWith('skills/') ||
            e.path.startsWith('.agents/skills/') ||
            e.path.startsWith('references/') ||
            e.path.startsWith('scripts/') ||
            e.path.startsWith('assets/'),
        )
        writeArchiveEntriesToDir(skillEntries, extractDir)
        return {
          sourceType: 'npm',
          sourceUri: `npm:${parsedSource.packageName}`,
          ...(parsedSource.requestedRange ? { requestedRef: parsedSource.requestedRange } : {}),
          resolvedRevision: targetVersion,
          integrity,
        }
      }

      case 'archive': {
        const { buffer } = await this.safeFetchBuffer(parsedSource.url)
        const entries = stripArchiveTopDirectory(
          extractSkillArchiveBuffer(buffer, { maxBytes: MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES }),
        )
        writeArchiveEntriesToDir(entries, extractDir)
        return {
          sourceType: 'archive',
          sourceUri: parsedSource.canonicalUri,
          integrity: `sha256-${createHash('sha256').update(buffer).digest('base64')}`,
        }
      }

      case 'skill_url': {
        const { buffer } = await this.safeFetchBuffer(parsedSource.url)
        if (buffer.byteLength > MAX_SKILL_FILE_BYTES) {
          throw new MetisSkillRegistryError(413, 'SKILL_FILE_TOO_LARGE', 'SKILL.md exceeds 256 KiB')
        }
        writeFileSync(join(extractDir, 'SKILL.md'), buffer, { mode: 0o600 })
        return {
          sourceType: 'url',
          sourceUri: parsedSource.canonicalUri,
          integrity: `sha256-${createHash('sha256').update(buffer).digest('base64')}`,
        }
      }

      case 'well_known': {
        const discoveryUrls = [
          `${parsedSource.origin}/.well-known/agent-skills/index.json`,
          `${parsedSource.origin}/.well-known/skills/index.json`,
        ]
        let indexData: {
          readonly skills?: readonly {
            readonly name: string
            readonly url?: string
            readonly digest?: string
            readonly files?: readonly string[]
          }[]
        } | undefined
        let baseDiscoveryUrl = discoveryUrls[0]!
        for (const candidateUrl of discoveryUrls) {
          try {
            indexData = await this.safeFetchJson(candidateUrl)
            baseDiscoveryUrl = candidateUrl
            break
          } catch {
            // try fallback discovery path
          }
        }
        if (!indexData || !Array.isArray(indexData.skills) || indexData.skills.length === 0) {
          throw new MetisSkillRegistryError(
            404,
            'SKILL_DISCOVERY_NOT_FOUND',
            `No agent skills index found at ${parsedSource.origin}/.well-known/agent-skills/index.json`,
          )
        }
        for (const item of indexData.skills.slice(0, 32)) {
          if (!item.name || !isValidAgentSkillName(item.name)) continue
          const targetUrl = item.url
            ? new URL(item.url, baseDiscoveryUrl).toString()
            : `${parsedSource.origin}/.well-known/agent-skills/${item.name}/SKILL.md`
          const { buffer } = await this.safeFetchBuffer(targetUrl)
          if (item.digest) {
            const expectedHex = item.digest.replace(/^sha256:/i, '').toLowerCase()
            const actualHex = createHash('sha256').update(buffer).digest('hex')
            if (expectedHex !== actualHex) {
              throw new MetisSkillRegistryError(
                400,
                'SKILL_DIGEST_MISMATCH',
                `Digest mismatch for well-known skill "${item.name}"`,
              )
            }
          }
          const skillOutDir = join(extractDir, 'skills', item.name)
          mkdirSync(skillOutDir, { recursive: true, mode: 0o700 })
          if (targetUrl.endsWith('.tar.gz') || targetUrl.endsWith('.tgz') || targetUrl.endsWith('.zip') || targetUrl.endsWith('.skill')) {
            const entries = stripArchiveTopDirectory(extractSkillArchiveBuffer(buffer))
            writeArchiveEntriesToDir(entries, skillOutDir)
          } else {
            writeFileSync(join(skillOutDir, 'SKILL.md'), buffer, { mode: 0o600 })
          }
        }
        return {
          sourceType: 'well-known',
          sourceUri: parsedSource.canonicalUri,
        }
      }
    }
  }

  /** Phase 1 of installation: stage, unpack safely, audit (L0+L1), and return review candidates. */
  async previewInstall(
    req: RuntimeSkillInstallPreviewRequest,
  ): Promise<RuntimeSkillInstallPreviewResponse> {
    this.pruneExpiredStages()
    const stageId = `stg_${this.randomBytes(8).toString('hex')}`
    const nowMs = this.now()
    const expiresAtMs = nowMs + STAGE_TTL_MS
    const stageRoot = join(this.stageBaseDir, stageId)
    const extractDir = join(stageRoot, 'raw')
    mkdirSync(extractDir, { recursive: true, mode: 0o700 })

    try {
      let sourceType: MetisSkillSourceType = 'archive'
      let sourceUri = ''
      let requestedRef: string | undefined
      let resolvedRevision: string | undefined
      let integrity: string | undefined
      let discovered: { readonly packages: readonly DiscoveredSkillPackage[]; readonly warnings: readonly string[] }

      if (req.archiveBase64) {
        const archiveBuf = Buffer.from(req.archiveBase64, 'base64')
        if (archiveBuf.byteLength === 0 || archiveBuf.byteLength > MAX_DOWNLOAD_BYTES) {
          throw new MetisSkillRegistryError(400, 'SKILL_ARCHIVE_TOO_LARGE', 'Invalid or oversized archive upload')
        }
        try {
          const entries = stripArchiveTopDirectory(extractSkillArchiveBuffer(archiveBuf))
          writeArchiveEntriesToDir(entries, extractDir)
        } catch (err) {
          if (err instanceof SkillArchiveError) {
            throw new MetisSkillRegistryError(400, err.code, err.message)
          }
          throw err
        }
        sourceType = 'archive'
        sourceUri = req.archiveFilename?.trim() || 'uploaded-archive.skill'
        integrity = `sha256-${createHash('sha256').update(archiveBuf).digest('base64')}`
        discovered = discoverSkillsInExtractedRoot(extractDir)
      } else if (req.localPaths && req.localPaths.length > 0) {
        const pkgs: DiscoveredSkillPackage[] = []
        const warnings: string[] = []
        for (const rawPath of req.localPaths.slice(0, 32)) {
          const absSrc = resolve(rawPath)
          if (!existsSync(join(absSrc, 'SKILL.md'))) {
            warnings.push(`Skipped missing local skill path: ${rawPath}`)
            continue
          }
          const rawMd = readFileSync(join(absSrc, 'SKILL.md'), 'utf8')
          const fallbackName = basename(absSrc)
          const parsed = parseAgentSkillDocument(rawMd, { mode: 'tolerant', fallbackName })
          const name = parsed.frontmatter.name || fallbackName
          if (!isValidAgentSkillName(name)) {
            warnings.push(`Skipped invalid local skill name: ${name}`)
            continue
          }
          const destDir = join(extractDir, 'local', name)
          mkdirSync(dirname(destDir), { recursive: true, mode: 0o700 })
          // Copy non-symlink regular files only via computeSkillDirectoryHash validation
          const computed = computeSkillDirectoryHash(absSrc)
          for (const file of computed.files) {
            const destFile = join(destDir, ...file.relativePath.split('/'))
            mkdirSync(dirname(destFile), { recursive: true, mode: 0o700 })
            writeFileSync(destFile, file.contentBuffer, { mode: 0o600 })
          }
          pkgs.push({ name, dir: destDir, subpath: absSrc, skippedItems: [] })
        }
        sourceType = req.localPaths[0]?.includes('node_modules') ? 'node_modules' : 'local'
        sourceUri = req.localPaths[0] ?? 'local'
        discovered = { packages: pkgs, warnings }
      } else if (req.source) {
        const parsedSource = parseExternalSkillSource(req.source)
        let fetched
        try {
          fetched = await this.fetchIntoStage(parsedSource, extractDir)
        } catch (err) {
          if (err instanceof SkillArchiveError) {
            throw new MetisSkillRegistryError(400, err.code, err.message)
          }
          throw err
        }
        sourceType = fetched.sourceType
        sourceUri = fetched.sourceUri
        requestedRef = fetched.requestedRef
        resolvedRevision = fetched.resolvedRevision
        integrity = fetched.integrity
        discovered = discoverSkillsInExtractedRoot(extractDir, {
          subpath: fetched.subpath,
          skillFilter: fetched.skillFilter,
        })
      } else {
        throw new MetisSkillRegistryError(
          400,
          'SKILL_INSTALL_INPUT_REQUIRED',
          'Provide source, archiveBase64, or localPaths',
        )
      }

      if (discovered.packages.length === 0) {
        throw new MetisSkillRegistryError(
          404,
          'SKILL_NONE_FOUND',
          'No valid SKILL.md packages were discovered in the provided source',
        )
      }

      const candidates: RuntimeSkillInstallPreviewCandidate[] = []
      const entriesByName = new Map<string, StagedSkillEntry>()

      for (const pkg of discovered.packages) {
        const rawMarkdown = readFileSync(join(pkg.dir, 'SKILL.md'), 'utf8')
        const hasOpenAiYaml = existsSync(join(pkg.dir, 'agents', 'openai.yaml'))
        const parsed = parseAgentSkillDocument(rawMarkdown, {
          mode: 'tolerant',
          fallbackName: pkg.name,
          hasOpenAiYaml,
        })
        const l0 = auditSkillDirectory(pkg.dir, parsed)
        const enrichedAudit = await this.auditor.enrichAudit({
          skillName: pkg.name,
          mode: 'install',
          l0Audit: l0.audit,
          files: buildAuditInputFilesFromComputed(l0.computed),
          skipLlm: req.skipLlmAudit,
        })

        const existing = this.registry.getSkill(pkg.name, { cwd: req.cwd, includeDisabled: true })
        const defaultRoles = defaultAllowedRolesForSkill({
          name: pkg.name,
          scope: 'user',
          hasScripts: enrichedAudit.scripts.length > 0,
          inlineCommandCount: enrichedAudit.inlineCommands.length,
        })

        const candidate: RuntimeSkillInstallPreviewCandidate = {
          name: pkg.name,
          description: parsed.frontmatter.description,
          dialect: l0.dialect,
          sourceType,
          sourceUri: sourceType === 'local' || sourceType === 'node_modules' ? (pkg.subpath ?? sourceUri) : sourceUri,
          ...(pkg.subpath && sourceType !== 'local' && sourceType !== 'node_modules' ? { subpath: pkg.subpath } : {}),
          ...(requestedRef ? { requestedRef } : {}),
          ...(resolvedRevision ? { resolvedRevision } : {}),
          ...(integrity ? { integrity } : {}),
          ...(existing ? { conflictScope: existing.scope } : {}),
          defaultAllowedRoles: defaultRoles,
          rawMarkdown,
          audit: enrichedAudit,
          ...(pkg.skippedItems.length > 0 ? { skippedItems: pkg.skippedItems } : {}),
          diagnostics: parsed.diagnostics,
        }
        candidates.push(candidate)
        entriesByName.set(pkg.name, {
          candidate,
          stagedDir: pkg.dir,
          contentHash: l0.computed.contentHash,
          audit: enrichedAudit,
        })
      }

      this.stages.set(stageId, {
        stageId,
        kind: 'install',
        createdAtMs: nowMs,
        expiresAtMs,
        stageRoot,
        entriesByName,
      })

      return {
        ok: true,
        phase: 'preview',
        stageId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        candidates,
        warnings: discovered.warnings,
      }
    } catch (err) {
      try {
        safeRemoveSkillTree(stageRoot)
      } catch {
        // ignore
      }
      throw err
    }
  }

  /** Phase 2 of installation: verify contentHash, atomically persist skill + lock + roleScope + trust. */
  async applyInstall(
    req: RuntimeSkillInstallApplyRequest,
  ): Promise<RuntimeSkillInstallApplyResponse> {
    this.pruneExpiredStages()
    const stage = this.stages.get(req.stageId)
    if (!stage || stage.kind !== 'install') {
      throw new MetisSkillRegistryError(
        410,
        'SKILL_STAGE_EXPIRED',
        'Install staging session expired or not found; preview again',
      )
    }

    const targetScope: 'user' | 'workspace' = req.targetScope === 'workspace' ? 'workspace' : 'user'
    let projectRoot: string | undefined
    let targetBaseDir: string
    if (targetScope === 'workspace') {
      if (!req.cwd?.trim()) {
        throw new MetisSkillRegistryError(
          400,
          'SKILL_WORKSPACE_CWD_REQUIRED',
          'cwd is required when targetScope="workspace"',
        )
      }
      projectRoot = resolveProjectRootForSkills(req.cwd)
      targetBaseDir = join(projectRoot, '.agents', 'skills')
    } else {
      targetBaseDir = this.registry.userSkillsDir
    }

    const selected = [...new Set(req.selectedNames)].filter(Boolean)
    if (selected.length === 0) {
      throw new MetisSkillRegistryError(400, 'SKILL_NO_SELECTION', 'Select at least one skill to install')
    }

    // Pre-validate all hashes before touching disk
    for (const name of selected) {
      const staged = stage.entriesByName.get(name)
      if (!staged) {
        throw new MetisSkillRegistryError(404, 'SKILL_NOT_IN_STAGE', `Skill "${name}" is not in this stage`)
      }
      const trustSel = req.trustSelection?.[name]
      if (trustSel && trustSel.expectedContentHash !== staged.contentHash) {
        throw new MetisSkillRegistryError(
          409,
          'SKILL_HASH_MISMATCH',
          `Content hash mismatch for "${name}"; re-preview before installing`,
        )
      }
    }

    const nowIso = new Date(this.now()).toISOString()
    const installed: MetisSkillDetail[] = []

    try {
      mkdirSync(targetBaseDir, { recursive: true, mode: 0o700 })
      for (const name of selected) {
        const staged = stage.entriesByName.get(name)!
        const destDir = join(targetBaseDir, name)
        replaceDirectoryAtomically(staged.stagedDir, destDir, this.now())

        const lockEntry: MetisSkillLockEntry = {
          name,
          sourceType: staged.candidate.sourceType,
          sourceUri: staged.candidate.sourceUri,
          ...(staged.candidate.subpath ? { subpath: staged.candidate.subpath } : {}),
          ...(staged.candidate.requestedRef ? { requestedRef: staged.candidate.requestedRef } : {}),
          ...(staged.candidate.resolvedRevision ? { resolvedRevision: staged.candidate.resolvedRevision } : {}),
          ...(staged.candidate.integrity ? { integrity: staged.candidate.integrity } : {}),
          computedHash: staged.contentHash,
          dialect: staged.candidate.dialect,
          installedAt: nowIso,
          updatedAt: nowIso,
        }
        if (targetScope === 'workspace' && projectRoot) {
          this.writeWorkspaceLockEntry(projectRoot, lockEntry)
        } else {
          this.writeGlobalLockEntry(lockEntry)
        }

        const trustSel = req.trustSelection?.[name]
        // Only pass workspace cwd when targeting workspace scope so installing a user-scope skill
        // never resolves and overwrites a same-named shadowing workspace skill's allowedRoles.
        const roleScopeOpts =
          targetScope === 'workspace' ? { cwd: req.cwd ?? projectRoot } : undefined
        if (trustSel?.allowedRoles && trustSel.allowedRoles.length > 0) {
          this.registry.setSkillRoleScope(name, trustSel.allowedRoles, roleScopeOpts)
        } else {
          this.registry.setSkillRoleScope(name, staged.candidate.defaultAllowedRoles, roleScopeOpts)
        }

        if (trustSel) {
          this.registry.pinTrustRecord({
            scope: targetScope,
            name,
            trustLevel: trustSel.trustLevel,
            contentHash: staged.contentHash,
            scripts: staged.audit.scripts,
            inlineCommands: staged.audit.inlineCommands,
            ...(targetScope === 'workspace' && projectRoot ? { projectRoot } : {}),
          })
        }

        const loaded = this.registry.getSkill(name, {
          ...(targetScope === 'workspace' ? { cwd: req.cwd ?? projectRoot } : {}),
          includeDisabled: true,
        })
        if (loaded) installed.push(loaded)
      }
      this.registry.notifyMutated()
    } finally {
      this.stages.delete(stage.stageId)
      try {
        safeRemoveSkillTree(stage.stageRoot)
      } catch {
        // ignore
      }
    }

    return {
      ok: true,
      phase: 'apply',
      installed,
    }
  }

  /** Step 1 of update flow: inspect remote revisions without modifying any installed skill. */
  async checkUpdates(
    req: RuntimeSkillCheckUpdatesRequest = {},
  ): Promise<RuntimeSkillCheckUpdatesResponse> {
    const listed = this.registry.listSkills({ cwd: req.cwd, includeDisabled: true })
    const nameFilter = req.names && req.names.length > 0 ? new Set(req.names) : undefined
    const entries: RuntimeSkillUpdateStatusEntry[] = []

    for (const skill of listed.skills) {
      if (nameFilter && !nameFilter.has(skill.name)) continue
      const lock = skill.lockEntry
      if (!lock) {
        if (nameFilter) {
          entries.push({
            name: skill.name,
            scope: skill.scope,
            sourceType: skill.scope === 'builtin' ? 'builtin' : 'manual',
            sourceUri: '',
            currentHash: skill.contentHash,
            lockedHash: skill.contentHash,
            locallyModified: false,
            updateAvailable: false,
            status: 'untracked',
          })
        }
        continue
      }

      const locallyModified = skill.contentHash !== lock.computedHash
      try {
        let latestRevision: string | undefined
        let updateAvailable = false

        if (lock.sourceType === 'github') {
          const parsed = parseExternalSkillSource(lock.sourceUri)
          if (parsed.kind === 'github') {
            const ref = lock.requestedRef ?? parsed.requestedRef ?? 'HEAD'
            assertSafeGitRef(ref)
            const lsOut = await this.execGitImpl(
              ['ls-remote', '--', `https://github.com/${parsed.owner}/${parsed.repo}.git`, ref],
              { timeoutMs: 15_000 },
            )
            if (lsOut.exitCode === 0) {
              const sha = lsOut.stdout.trim().split(/\s+/)[0]
              if (sha && /^[0-9a-f]{40}$/i.test(sha)) {
                latestRevision = sha
                updateAvailable = lock.resolvedRevision ? sha !== lock.resolvedRevision : true
              }
            } else {
              throw new Error(lsOut.stderr.trim() || 'git ls-remote failed')
            }
          }
        } else if (lock.sourceType === 'git') {
          const parsed = parseExternalSkillSource(lock.sourceUri)
          if (parsed.kind !== 'git') {
            throw new MetisSkillRegistryError(
              400,
              'SKILL_INVALID_SOURCE',
              `Lock entry git source is invalid: ${lock.sourceUri}`,
            )
          }
          await assertSafeGitRepoUrl(parsed.repoUrl, this.dnsLookup)
          const ref = lock.requestedRef ?? parsed.requestedRef ?? 'HEAD'
          assertSafeGitRef(ref)
          const lsOut = await this.execGitImpl(['ls-remote', '--', parsed.repoUrl, ref], {
            timeoutMs: 15_000,
          })
          if (lsOut.exitCode === 0) {
            const sha = lsOut.stdout.trim().split(/\s+/)[0]
            if (sha) {
              latestRevision = sha
              updateAvailable = lock.resolvedRevision ? sha !== lock.resolvedRevision : true
            }
          } else {
            throw new Error(lsOut.stderr.trim() || 'git ls-remote failed')
          }
        } else if (lock.sourceType === 'npm') {
          const parsed = parseExternalSkillSource(lock.sourceUri)
          if (parsed.kind === 'npm') {
            const registryBase = readNpmRegistryFromNpmrc(this.homeDir)
            const encodedPkg = parsed.packageName.replace('/', '%2F')
            const packument = await this.safeFetchJson<{
              readonly 'dist-tags'?: Record<string, string>
              readonly versions?: Record<string, unknown>
            }>(`${registryBase}/${encodedPkg}`)
            latestRevision = resolveNpmTargetVersion(
              packument,
              lock.requestedRef ?? parsed.requestedRange,
            )
            updateAvailable = Boolean(
              latestRevision && lock.resolvedRevision && latestRevision !== lock.resolvedRevision,
            )
          }
        } else if (lock.sourceType === 'local' || lock.sourceType === 'node_modules') {
          if (existsSync(lock.sourceUri)) {
            const srcHash = computeSkillDirectoryHash(lock.sourceUri).contentHash
            latestRevision = srcHash.slice(0, 12)
            updateAvailable = srcHash !== lock.computedHash
          }
        }

        entries.push({
          name: skill.name,
          scope: skill.scope,
          sourceType: lock.sourceType,
          sourceUri: lock.sourceUri,
          ...(lock.resolvedRevision ? { currentRevision: lock.resolvedRevision } : {}),
          ...(latestRevision ? { latestRevision } : {}),
          currentHash: skill.contentHash,
          lockedHash: lock.computedHash,
          locallyModified,
          updateAvailable,
          status: updateAvailable ? 'update_available' : 'up_to_date',
        })
      } catch (err) {
        entries.push({
          name: skill.name,
          scope: skill.scope,
          sourceType: lock.sourceType,
          sourceUri: lock.sourceUri,
          ...(lock.resolvedRevision ? { currentRevision: lock.resolvedRevision } : {}),
          currentHash: skill.contentHash,
          lockedHash: lock.computedHash,
          locallyModified,
          updateAvailable: false,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    return {
      ok: true,
      checkedAt: new Date(this.now()).toISOString(),
      entries,
    }
  }

  /** Step 2 of update flow: pull latest into stage, compute Unified Diffs & incremental L0+L1 audit. */
  async previewUpdate(
    req: RuntimeSkillUpdatePreviewRequest,
  ): Promise<RuntimeSkillUpdatePreviewResponse> {
    this.pruneExpiredStages()
    const currentSkill = this.registry.getSkill(req.name, { cwd: req.cwd, includeDisabled: true })
    if (!currentSkill || !currentSkill.baseDir) {
      throw new MetisSkillRegistryError(404, 'SKILL_NOT_FOUND', `Installed skill "${req.name}" not found`)
    }
    const lock = currentSkill.lockEntry
    if (!lock) {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_NO_LOCK_ENTRY',
        `Skill "${req.name}" has no upstream lock provenance to update from`,
      )
    }

    const stageId = `upd_${this.randomBytes(8).toString('hex')}`
    const nowMs = this.now()
    const expiresAtMs = nowMs + STAGE_TTL_MS
    const stageRoot = join(this.stageBaseDir, stageId)
    const extractDir = join(stageRoot, 'raw')
    mkdirSync(extractDir, { recursive: true, mode: 0o700 })

    try {
      let stagedDir: string
      let latestRevision: string | undefined
      let integrity: string | undefined

      if (lock.sourceType === 'local' || lock.sourceType === 'node_modules') {
        if (!existsSync(lock.sourceUri)) {
          throw new MetisSkillRegistryError(404, 'SKILL_SOURCE_MISSING', `Local source missing: ${lock.sourceUri}`)
        }
        const computedSrc = computeSkillDirectoryHash(lock.sourceUri)
        stagedDir = join(extractDir, currentSkill.name)
        for (const f of computedSrc.files) {
          const dest = join(stagedDir, ...f.relativePath.split('/'))
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
          writeFileSync(dest, f.contentBuffer, { mode: 0o600 })
        }
        latestRevision = computedSrc.contentHash.slice(0, 12)
      } else {
        let parsedSource = parseExternalSkillSource(lock.sourceUri)
        if (lock.requestedRef) {
          if (parsedSource.kind === 'npm') {
            parsedSource = { ...parsedSource, requestedRange: lock.requestedRef }
          } else if (parsedSource.kind === 'github' || parsedSource.kind === 'git') {
            parsedSource = { ...parsedSource, requestedRef: lock.requestedRef }
          }
        }
        const fetched = await this.fetchIntoStage(parsedSource, extractDir)
        latestRevision = fetched.resolvedRevision
        integrity = fetched.integrity
        const discovered = discoverSkillsInExtractedRoot(extractDir, {
          subpath: lock.subpath ?? fetched.subpath,
          skillFilter: currentSkill.name,
        })
        const matched = discovered.packages.find((p) => p.name === currentSkill.name) ?? discovered.packages[0]
        if (!matched) {
          throw new MetisSkillRegistryError(
            404,
            'SKILL_NOT_IN_UPSTREAM',
            `Skill "${currentSkill.name}" not found in upstream source ${lock.sourceUri}`,
          )
        }
        stagedDir = matched.dir
      }

      const oldComputed = computeSkillDirectoryHash(currentSkill.baseDir)
      const newComputed = computeSkillDirectoryHash(stagedDir)
      const rawNewMd = readFileSync(join(stagedDir, 'SKILL.md'), 'utf8')
      const parsedNew = parseAgentSkillDocument(rawNewMd, {
        mode: 'tolerant',
        fallbackName: currentSkill.name,
        hasOpenAiYaml: existsSync(join(stagedDir, 'agents', 'openai.yaml')),
      })
      const l0New = auditSkillDirectory(stagedDir, parsedNew, newComputed)

      const oldFileMap = new Map(oldComputed.files.map((f) => [f.relativePath, f]))
      const newFileMap = new Map(newComputed.files.map((f) => [f.relativePath, f]))
      const allPaths = [...new Set([...oldFileMap.keys(), ...newFileMap.keys()])].sort((a, b) =>
        a.localeCompare(b),
      )

      const diffs: RuntimeSkillUpdateFileDiff[] = []
      const diffAuditInputs: SkillAuditInputFile[] = []
      const newScriptsAdded: string[] = []

      for (const relPath of allPaths) {
        const oldF = oldFileMap.get(relPath)
        const newF = newFileMap.get(relPath)
        const isScript = relPath.startsWith('scripts/')
        if (!oldF && newF) {
          if (isScript) newScriptsAdded.push(relPath)
          const isBin = newF.contentBuffer.subarray(0, 4096).includes(0)
          const text = isBin ? '[binary file added]' : newF.contentBuffer.toString('utf8')
          const unifiedDiff = buildSimpleUnifiedDiff('', text, relPath)
          diffs.push({ relativePath: relPath, status: 'added', unifiedDiff, isScript })
          diffAuditInputs.push({ relativePath: relPath, bytes: newF.bytes, content: text, binary: isBin })
        } else if (oldF && !newF) {
          const text = oldF.contentBuffer.subarray(0, 4096).includes(0)
            ? '[binary file deleted]'
            : oldF.contentBuffer.toString('utf8')
          diffs.push({
            relativePath: relPath,
            status: 'deleted',
            unifiedDiff: buildSimpleUnifiedDiff(text, '', relPath),
            isScript,
          })
        } else if (oldF && newF && oldF.sha256 !== newF.sha256) {
          const oldBin = oldF.contentBuffer.subarray(0, 4096).includes(0)
          const newBin = newF.contentBuffer.subarray(0, 4096).includes(0)
          const oldText = oldBin ? '[binary]' : oldF.contentBuffer.toString('utf8')
          const newText = newBin ? '[binary]' : newF.contentBuffer.toString('utf8')
          const unifiedDiff = buildSimpleUnifiedDiff(oldText, newText, relPath)
          diffs.push({ relativePath: relPath, status: 'modified', unifiedDiff, isScript })
          diffAuditInputs.push({
            relativePath: `${relPath} (diff)`,
            bytes: Buffer.byteLength(unifiedDiff, 'utf8'),
            content: unifiedDiff,
            binary: oldBin || newBin,
          })
        }
      }

      const enrichedAudit = await this.auditor.enrichAudit({
        skillName: currentSkill.name,
        mode: 'update_diff',
        l0Audit: l0New.audit,
        files: diffAuditInputs.length > 0 ? diffAuditInputs : buildAuditInputFilesFromComputed(newComputed),
        skipLlm: req.skipLlmAudit,
      })

      const prevFindingKeys = new Set(
        currentSkill.audit.riskFindings.map((f) => `${f.code}|${f.file}|${f.severity}`),
      )
      const newRisksAdded = enrichedAudit.riskFindings.filter(
        (f) => !prevFindingKeys.has(`${f.code}|${f.file}|${f.severity}`),
      ).length
      const locallyModified = currentSkill.contentHash !== lock.computedHash
      const projectRoot =
        currentSkill.scope === 'workspace' && req.cwd ? resolveProjectRootForSkills(req.cwd) : undefined

      this.stages.set(stageId, {
        stageId,
        kind: 'update',
        createdAtMs: nowMs,
        expiresAtMs,
        stageRoot,
        name: currentSkill.name,
        scope: currentSkill.scope,
        ...(projectRoot ? { projectRoot } : {}),
        stagedDir,
        newContentHash: newComputed.contentHash,
        ...(latestRevision ? { latestRevision } : {}),
        ...(integrity ? { integrity } : {}),
        dialect: l0New.dialect,
        lockEntry: lock,
        locallyModified,
        audit: enrichedAudit,
      })

      return {
        ok: true,
        phase: 'preview',
        stageId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        name: currentSkill.name,
        scope: currentSkill.scope,
        currentHash: currentSkill.contentHash,
        newContentHash: newComputed.contentHash,
        ...(lock.resolvedRevision ? { currentRevision: lock.resolvedRevision } : {}),
        ...(latestRevision ? { latestRevision } : {}),
        locallyModified,
        diffs,
        newScriptsAdded,
        newRisksAdded,
        audit: enrichedAudit,
        lockEntry: lock,
        ...(currentSkill.trustRecord ? { trustRecord: currentSkill.trustRecord } : {}),
      }
    } catch (err) {
      try {
        safeRemoveSkillTree(stageRoot)
      } catch {
        // ignore
      }
      throw err
    }
  }

  /** Step 3 of update flow: verify hash & local modification consent, atomically replace & re-pin. */
  async applyUpdate(req: RuntimeSkillUpdateApplyRequest): Promise<RuntimeSkillUpdateApplyResponse> {
    if (req.trustLevel !== 'trusted' && req.trustLevel !== 'read_only') {
      throw new MetisSkillRegistryError(
        400,
        'SKILL_INVALID_TRUST_LEVEL',
        'trustLevel must be "trusted" or "read_only"',
      )
    }
    this.pruneExpiredStages()
    const stage = this.stages.get(req.stageId)
    if (!stage || stage.kind !== 'update' || stage.name !== req.name) {
      throw new MetisSkillRegistryError(
        410,
        'SKILL_STAGE_EXPIRED',
        'Update staging session expired or does not match requested skill',
      )
    }
    if (stage.newContentHash !== req.expectedNewContentHash) {
      throw new MetisSkillRegistryError(
        409,
        'SKILL_HASH_MISMATCH',
        'Staged update hash mismatch; re-run preview before applying',
      )
    }
    if (stage.locallyModified && req.overwriteLocalChanges !== true) {
      throw new MetisSkillRegistryError(
        409,
        'SKILL_LOCALLY_MODIFIED',
        `Skill "${stage.name}" has local modifications; pass overwriteLocalChanges=true to confirm replacement`,
      )
    }

    const targetDir =
      stage.scope === 'workspace' && stage.projectRoot
        ? join(stage.projectRoot, '.agents', 'skills', stage.name)
        : join(this.registry.userSkillsDir, stage.name)

    try {
      mkdirSync(dirname(targetDir), { recursive: true, mode: 0o700 })
      replaceDirectoryAtomically(stage.stagedDir, targetDir, this.now())

      const nowIso = new Date(this.now()).toISOString()
      const updatedLock: MetisSkillLockEntry = {
        ...stage.lockEntry,
        ...(stage.latestRevision ? { resolvedRevision: stage.latestRevision } : {}),
        ...(stage.integrity ? { integrity: stage.integrity } : {}),
        computedHash: stage.newContentHash,
        dialect: stage.dialect,
        updatedAt: nowIso,
      }
      if (stage.scope === 'workspace' && stage.projectRoot) {
        this.writeWorkspaceLockEntry(stage.projectRoot, updatedLock)
      } else {
        this.writeGlobalLockEntry(updatedLock)
      }

      const effectiveScopeCwd =
        stage.scope === 'workspace' ? (req.cwd ?? stage.projectRoot) : undefined
      if (req.allowedRoles && req.allowedRoles.length > 0) {
        this.registry.setSkillRoleScope(
          stage.name,
          req.allowedRoles,
          effectiveScopeCwd ? { cwd: effectiveScopeCwd } : undefined,
        )
      }
      this.registry.pinTrustRecord({
        scope: stage.scope,
        name: stage.name,
        trustLevel: req.trustLevel,
        contentHash: stage.newContentHash,
        scripts: stage.audit.scripts,
        inlineCommands: stage.audit.inlineCommands,
        ...(stage.scope === 'workspace' && stage.projectRoot ? { projectRoot: stage.projectRoot } : {}),
      })
      this.registry.notifyMutated()

      const reloaded = this.registry.getSkill(stage.name, {
        ...(effectiveScopeCwd ? { cwd: effectiveScopeCwd } : {}),
        includeDisabled: true,
      })
      if (!reloaded) {
        throw new MetisSkillRegistryError(500, 'SKILL_UPDATE_FAILED', `Failed to reload updated skill "${stage.name}"`)
      }
      return { ok: true, phase: 'apply', skill: reloaded }
    } finally {
      this.stages.delete(stage.stageId)
      try {
        safeRemoveSkillTree(stage.stageRoot)
      } catch {
        // ignore
      }
    }
  }

  /** Explicit on-demand read-only scan of unmanaged host skill folders & workspace `node_modules`. */
  discoverLocalSkills(
    req: RuntimeSkillDiscoverLocalRequest = {},
  ): RuntimeSkillDiscoverLocalResponse {
    const installedNames = new Set(
      this.registry.listSkills({ cwd: req.cwd, includeDisabled: true }).skills.map((s) => s.name),
    )
    const scannedRoots: string[] = []
    const candidates: RuntimeLocalSkillCandidate[] = []
    const seenPaths = new Set<string>()

    const scanContainer = (
      rootDir: string,
      sourceType: 'local' | 'node_modules',
      sourceLabel: string,
    ): void => {
      if (!existsSync(rootDir)) return
      let st
      try {
        st = lstatSync(rootDir)
      } catch {
        return
      }
      if (!st.isDirectory()) return
      scannedRoots.push(rootDir)
      let entries
      try {
        entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )
      } catch {
        return
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const skillDir = join(rootDir, entry.name)
        const skillMd = join(skillDir, 'SKILL.md')
        if (!existsSync(skillMd) || seenPaths.has(skillDir)) continue
        seenPaths.add(skillDir)
        try {
          const raw = readFileSync(skillMd, 'utf8')
          const parsed = parseAgentSkillDocument(raw, {
            mode: 'tolerant',
            fallbackName: entry.name,
            hasOpenAiYaml: existsSync(join(skillDir, 'agents', 'openai.yaml')),
          })
          const name = parsed.frontmatter.name || entry.name
          if (!isValidAgentSkillName(name)) continue
          const hasScripts =
            existsSync(join(skillDir, 'scripts')) &&
            lstatSync(join(skillDir, 'scripts')).isDirectory()
          candidates.push({
            name,
            description: parsed.frontmatter.description || '',
            sourceType,
            sourceLabel,
            path: skillDir,
            dialect: parsed.dialect,
            hasScripts,
            alreadyInstalled: installedNames.has(name),
          })
        } catch {
          // skip unreadable candidate cleanly
        }
      }
    }

    const hostRoots: readonly { readonly dir: string; readonly label: string }[] = [
      { dir: join(this.homeDir, '.claude', 'skills'), label: '~/.claude/skills' },
      { dir: join(this.homeDir, '.agents', 'skills'), label: '~/.agents/skills' },
      { dir: join(this.homeDir, '.cursor', 'skills'), label: '~/.cursor/skills' },
      { dir: join(this.homeDir, '.codex', 'skills'), label: '~/.codex/skills' },
    ]
    for (const root of hostRoots) {
      scanContainer(root.dir, 'local', root.label)
    }

    if (req.includeNodeModules !== false && req.cwd?.trim()) {
      const projectRoot = resolveProjectRootForSkills(req.cwd)
      const nmDir = join(projectRoot, 'node_modules')
      if (existsSync(nmDir) && lstatSync(nmDir).isDirectory()) {
        for (const entry of readdirSync(nmDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue
          if (entry.name.startsWith('@')) {
            const scopeDir = join(nmDir, entry.name)
            try {
              for (const scoped of readdirSync(scopeDir, { withFileTypes: true })) {
                if (!scoped.isDirectory()) continue
                scanContainer(
                  join(scopeDir, scoped.name, 'skills'),
                  'node_modules',
                  `node_modules/${entry.name}/${scoped.name}`,
                )
              }
            } catch {
              // ignore
            }
          } else {
            scanContainer(
              join(nmDir, entry.name, 'skills'),
              'node_modules',
              `node_modules/${entry.name}`,
            )
          }
        }
      }
    }

    return { ok: true, candidates, scannedRoots }
  }

  /** Run an on-demand L0+L1 security audit on any installed or workspace skill. */
  async auditInstalledSkill(req: RuntimeSkillAuditRequest): Promise<RuntimeSkillAuditResponse> {
    const detail = this.registry.getSkill(req.name, { cwd: req.cwd, includeDisabled: true })
    if (!detail) {
      throw new MetisSkillRegistryError(404, 'SKILL_NOT_FOUND', `Skill "${req.name}" not found`)
    }
    if (detail.scope === 'builtin' || !detail.baseDir) {
      return {
        ok: true,
        name: detail.name,
        scope: detail.scope,
        audit: detail.audit,
      }
    }
    const computed = computeSkillDirectoryHash(detail.baseDir)
    const enriched = await this.auditor.enrichAudit({
      skillName: detail.name,
      mode: 'existing',
      l0Audit: detail.audit,
      files: buildAuditInputFilesFromComputed(computed),
      skipLlm: req.skipLlmAudit,
    })
    return {
      ok: true,
      name: detail.name,
      scope: detail.scope,
      audit: enriched,
    }
  }
}
