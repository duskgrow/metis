import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BUILTIN_KNOWN_MCP_SERVERS,
  classifyMcpSemanticKind,
  DELETE_TOOL_NAMES,
  EDIT_TOOL_NAMES,
  EXECUTE_TOOL_NAMES,
  extractAttributedPathsFromArtifactL2,
  isBareMetisWorkToolName,
  isDeliveryBriefEnvelope,
  isMetisAgentsMcpServer,
  isMetisConfigMcpServer,
  isMetisSearchMcpServer,
  isMetisTerminalMcpServer,
  isMetisWorkMcpServer,
  MOVE_TOOL_NAMES,
  normalizeWorkL1Summary,
  parseMcpToolCall,
  parseMetisJsonObjectLenient,
  parseMetisMcpSemanticKind,
  parseWorkArtifactL2Envelope,
  stripToolNamespace,
  type DeliveryBriefL2Cohort,
  type DeliveryBriefL2Envelope,
  type DeliveryBriefL2Verification,
  type MetisRoleArchetype,
  type MetisSessionArtifact,
} from '@metis/protocol'
import {
  type Artifact,
  type ArtifactEncoding,
  type ArtifactKind,
  isMainlineWorkStatus,
  METIS_SESSION_CHANNEL_ID,
  type RunId,
  type WorkId,
  type WorkKernel,
  type WorkStatus,
} from '@metis/work-core'
import type {
  MetisFileArtifactSavedEvent,
  MetisFileArtifactStore,
} from './metis-file-artifact-store.ts'
import type { MetisSessionPolicyRegistry } from './session-policy-registry.ts'
import type { WorkHostEventBus } from './work-event-bus.ts'
import {
  captureInPlaceGitBaseline,
  type InPlaceGitBaselineSnapshot,
} from './work-leases.ts'
import { collectMergeBaseDiff } from './workspace-git.ts'

const MAX_HARVESTED_DIFF_BYTES = 64 * 1024

function extractPathsFromDiffSummary(
  attributedPaths: readonly string[] | undefined,
  changedPaths: readonly string[] | undefined,
  statusShort: string,
  stat: string,
): readonly string[] {
  const paths = new Set<string>()
  const preferredPaths =
    attributedPaths && attributedPaths.length > 0
      ? attributedPaths
      : changedPaths && changedPaths.length > 0
        ? changedPaths
        : undefined
  if (preferredPaths) {
    for (const p of preferredPaths) {
      const clean = p.trim().replace(/^"+|"+$/g, '')
      if (clean) paths.add(clean)
    }
  }
  if (paths.size === 0 && statusShort.trim().length > 0) {
    for (const rawLine of statusShort.split(/\r?\n/)) {
      if (rawLine.length < 4) continue
      const body = rawLine.slice(3).trim()
      if (!body) continue
      const renamed = body.includes(' -> ') ? body.split(' -> ').pop()!.trim() : body
      const clean = renamed.replace(/^"+|"+$/g, '')
      if (clean) paths.add(clean)
    }
  }
  if (paths.size === 0 && stat.trim().length > 0) {
    for (const rawLine of stat.split(/\r?\n/)) {
      const m = /^\s*(.+?)\s+\|\s+\d+/u.exec(rawLine)
      if (m && m[1]) {
        const clean = m[1].trim()
        if (clean) paths.add(clean)
      }
    }
  }
  return [...paths].sort()
}

function classifyCohortModuleKey(relPath: string): {
  readonly key: string
  readonly title: string
  readonly intent: string
  readonly risk: 'low' | 'medium' | 'high'
} {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  const parts = normalized.split('/').filter(Boolean)
  const isHighRiskContract =
    normalized.startsWith('packages/protocol/') ||
    normalized.endsWith('/schema.ts') ||
    normalized === 'package.json' ||
    normalized === 'pnpm-lock.yaml' ||
    /^tsconfig.*\.json$/.test(normalized)
  if (parts.length >= 2 && (parts[0] === 'packages' || parts[0] === 'apps')) {
    const key = `${parts[0]}/${parts[1]}`
    const isTestOnly = parts.includes('test') || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(normalized)
    return {
      key,
      title: key,
      intent: isHighRiskContract
        ? `更新 ${key} 公共契约与类型定义`
        : isTestOnly
          ? `补充 ${key} 自动化测试验证`
          : `更新 ${key} 核心模块实现`,
      risk: isHighRiskContract ? 'high' : isTestOnly ? 'low' : 'medium',
    }
  }
  if (parts[0] === 'docs' || normalized.endsWith('.md')) {
    return {
      key: 'docs',
      title: 'docs',
      intent: '同步设计规范与项目文档',
      risk: 'low',
    }
  }
  if (parts[0] === 'scripts') {
    return {
      key: 'scripts',
      title: 'scripts',
      intent: '更新构建与门禁校验脚本',
      risk: 'medium',
    }
  }
  const top = parts.length > 1 ? parts[0]! : 'root'
  return {
    key: top,
    title: top === 'root' ? '仓库根目录' : top,
    intent: isHighRiskContract ? '更新根目录配置与工作区契约' : `更新 ${top} 目录文件`,
    risk: isHighRiskContract ? 'high' : 'low',
  }
}

export function synthesizeDeliveryBriefCohorts(
  paths: readonly string[],
): readonly DeliveryBriefL2Cohort[] {
  if (paths.length === 0) return []
  const byKey = new Map<
    string,
    { title: string; intent: string; paths: string[]; risk: 'low' | 'medium' | 'high' }
  >()
  const riskOrder = { low: 0, medium: 1, high: 2 } as const
  for (const relPath of paths) {
    const meta = classifyCohortModuleKey(relPath)
    const existing = byKey.get(meta.key)
    if (existing) {
      existing.paths.push(relPath)
      if (riskOrder[meta.risk] > riskOrder[existing.risk]) {
        existing.risk = meta.risk
        existing.intent = meta.intent
      }
    } else {
      byKey.set(meta.key, {
        title: meta.title,
        intent: meta.intent,
        paths: [relPath],
        risk: meta.risk,
      })
    }
  }
  return [...byKey.values()].slice(0, 16)
}

export interface WorkArtifactBridgeOptions {
  readonly fileArtifactStore?: MetisFileArtifactStore
  readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  readonly eventBus?: WorkHostEventBus
  readonly getKernelIfOpen: () => WorkKernel | null
  readonly getKernel: () => WorkKernel
  readonly hasLedgerOnDisk: () => boolean
  readonly resolveRoleArchetype?: (roleId: string | null | undefined) => MetisRoleArchetype | null
  readonly captureInPlaceBaseline?: (
    checkoutPath: string,
  ) => Promise<InPlaceGitBaselineSnapshot | null>
  readonly runGitDiff?: (
    checkoutPath: string,
    attributedPaths?: readonly string[],
  ) => Promise<{
    readonly stat: string
    readonly statusShort: string
    readonly unifiedDiff: string
    readonly filesChanged: number
    readonly insertions: number
    readonly deletions: number
    readonly changedPaths?: readonly string[]
  } | null>
}

export interface MirrorSessionArtifactToWorkOptions {
  readonly runId?: RunId | null
  readonly stage?: WorkStatus | null
  readonly originRoleId?: string | null
  readonly actor?: string
}

export interface HarvestRunCompletionArtifactsInput {
  readonly kernel: WorkKernel
  readonly workId: WorkId
  readonly runId: RunId
  readonly checkoutPath?: string | null
  readonly isolationKind?: 'none' | 'git_worktree'
  readonly baseRef?: string | null
  readonly baselineSnapshot?: InPlaceGitBaselineSnapshot | null
  /** Optional already-captured current snapshot to avoid redundant git spawns and keep fail-closed semantics. */
  readonly currentSnapshot?: InPlaceGitBaselineSnapshot | null
  readonly touchedPaths?: ReadonlySet<string>
  readonly ranShellExec?: boolean
  readonly hasConcurrentInPlacePeer?: boolean
  readonly stage?: WorkStatus | null
  readonly originRoleId?: string | null
  readonly assistantText?: string
  readonly toolProofs?: ReadonlyArray<{
    readonly label: string
    readonly status: 'passed' | 'failed' | 'skipped'
    readonly summary: string
  }>
  readonly actor?: string
}

export interface RunTouchedPathsSummary {
  readonly touchedPaths: ReadonlySet<string>
  readonly ranShellExec: boolean
}

const WRITE_TOOL_NAME_SET: ReadonlySet<string> = new Set([
  'write',
  'write_file',
  'write_to_file',
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'patch',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'notebook_edit',
  'create_file',
])

const SHELL_TOOL_NAME_SET: ReadonlySet<string> = new Set([
  'run_command',
  'bash',
  'shell',
  'exec',
  'execute',
  'terminal_exec',
  'mcp__metis-terminal__run_command',
])

/** Read-only `metis-terminal` MCP tools that only inspect task output/listing and never execute shell commands. */
const METIS_TERMINAL_READONLY_TOOLS: ReadonlySet<string> = new Set([
  'task_output',
  'task_list',
])

const APPLY_PATCH_PATH_RE = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/gm
const UNIFIED_DIFF_PATH_RE = /^(?:\+{3}|-{3})\s+[ab]\/(.+?)\s*$/gm

function normalizeRelativeWorkspacePath(
  rawPath: string,
  checkoutPath: string | null | undefined,
): string | null {
  let trimmed = rawPath.trim().replace(/^"+|"+$/g, '')
  if (!trimmed || trimmed.includes('\0') || trimmed === '/dev/null') return null
  if (trimmed.startsWith('file://')) {
    try {
      trimmed = fileURLToPath(trimmed)
    } catch {
      return null
    }
  }
  if (checkoutPath && checkoutPath.trim().length > 0) {
    const absRoot = resolve(checkoutPath)
    const absTarget = isAbsolute(trimmed) ? resolve(trimmed) : resolve(absRoot, trimmed)
    const rel = relative(absRoot, absTarget)
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
      return null
    }
    return rel.replace(/\\/g, '/')
  }
  if (isAbsolute(trimmed)) return null
  const posix = trimmed.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!posix || posix === '.' || posix === '..' || posix.startsWith('../')) return null
  return posix
}

function collectPathsFromPatchText(
  patchText: string,
  checkoutPath: string | null | undefined,
  out: Set<string>,
): void {
  APPLY_PATCH_PATH_RE.lastIndex = 0
  let match: RegExpExecArray | null = APPLY_PATCH_PATH_RE.exec(patchText)
  while (match !== null) {
    const candidate = match[1]?.trim()
    if (candidate) {
      const rel = normalizeRelativeWorkspacePath(candidate, checkoutPath)
      if (rel) out.add(rel)
    }
    match = APPLY_PATCH_PATH_RE.exec(patchText)
  }
  UNIFIED_DIFF_PATH_RE.lastIndex = 0
  let uMatch: RegExpExecArray | null = UNIFIED_DIFF_PATH_RE.exec(patchText)
  while (uMatch !== null) {
    const candidate = uMatch[1]?.trim()
    if (candidate) {
      const rel = normalizeRelativeWorkspacePath(candidate, checkoutPath)
      if (rel) out.add(rel)
    }
    uMatch = UNIFIED_DIFF_PATH_RE.exec(patchText)
  }
}

const SINGLE_TOOL_PATH_KEYS = [
  'path',
  'Path',
  'file_path',
  'filePath',
  'FilePath',
  'TargetFile',
  'AbsolutePath',
  'target_file',
  'targetFile',
  'target_path',
  'targetPath',
  'TargetPath',
  'file',
  'filename',
  'old_path',
  'oldPath',
  'OldPath',
  'new_path',
  'newPath',
  'NewPath',
  'source',
  'Source',
  'source_path',
  'sourcePath',
  'SourcePath',
  'destination',
  'Destination',
  'destination_path',
  'destinationPath',
  'DestinationPath',
  'dest',
  'Dest',
  'from',
  'From',
  'to',
  'To',
  'target',
  'Target',
  'uri',
] as const

const ARRAY_TOOL_PATH_KEYS = [
  'paths',
  'Paths',
  'files',
  'Files',
  'file_paths',
  'filePaths',
  'FilePaths',
  'targets',
  'Targets',
  'edits',
  'Edits',
  'entries',
  'Entries',
] as const

const PATCH_TOOL_TEXT_KEYS = [
  'patch',
  'Patch',
  'diff',
  'Diff',
  'input',
  'Input',
  'unified',
  'args',
  'arguments',
  'Arguments',
] as const

function collectPathsFromToolInput(
  input: unknown,
  checkoutPath: string | null | undefined,
  out: Set<string>,
  depth = 0,
): void {
  if (input == null || depth > 3) return
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') {
          collectPathsFromToolInput(parsed, checkoutPath, out, depth + 1)
          return
        }
      } catch {
        // Not valid JSON; fall through to patch-text extraction.
      }
    }
    collectPathsFromPatchText(input, checkoutPath, out)
    return
  }
  if (typeof input !== 'object') return
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        const rel = normalizeRelativeWorkspacePath(item, checkoutPath)
        if (rel) out.add(rel)
      } else if (item && typeof item === 'object') {
        collectPathsFromToolInput(item, checkoutPath, out, depth + 1)
      }
    }
    return
  }
  const rec = input as Record<string, unknown>
  for (const key of SINGLE_TOOL_PATH_KEYS) {
    const val = rec[key]
    if (typeof val === 'string') {
      const rel = normalizeRelativeWorkspacePath(val, checkoutPath)
      if (rel) out.add(rel)
    }
  }
  for (const arrayKey of ARRAY_TOOL_PATH_KEYS) {
    const arr = rec[arrayKey]
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      if (typeof item === 'string') {
        const rel = normalizeRelativeWorkspacePath(item, checkoutPath)
        if (rel) out.add(rel)
      } else if (item && typeof item === 'object') {
        collectPathsFromToolInput(item, checkoutPath, out, depth + 1)
      }
    }
  }
  for (const patchKey of PATCH_TOOL_TEXT_KEYS) {
    const val = rec[patchKey]
    if (typeof val === 'string' && val.length > 0) {
      collectPathsFromToolInput(val, checkoutPath, out, depth + 1)
    } else if (val && typeof val === 'object') {
      collectPathsFromToolInput(val, checkoutPath, out, depth + 1)
    }
  }
}

function isWriteSemanticKind(kind: string | undefined): boolean {
  return kind === 'edit' || kind === 'delete' || kind === 'move'
}

function isWriteToolNameCandidate(candidate: string): boolean {
  return (
    candidate.length > 0 &&
    (WRITE_TOOL_NAME_SET.has(candidate) ||
      EDIT_TOOL_NAMES.has(candidate) ||
      DELETE_TOOL_NAMES.has(candidate) ||
      MOVE_TOOL_NAMES.has(candidate))
  )
}

function isExecuteToolNameCandidate(candidate: string): boolean {
  return (
    candidate.length > 0 &&
    (EXECUTE_TOOL_NAMES.has(candidate) || SHELL_TOOL_NAME_SET.has(candidate))
  )
}

/**
 * Extract workspace-relative POSIX paths touched by mutating tool calls and
 * whether any shell execution occurred during a Run (across primary + child sessions).
 */
export function extractRunTouchedRelativePaths(
  sessionEvents: readonly unknown[],
  checkoutPath?: string | null,
): RunTouchedPathsSummary {
  const touchedPaths = new Set<string>()
  let ranShellExec = false

  for (const rawEv of sessionEvents) {
    if (!rawEv || typeof rawEv !== 'object') continue
    const ev = rawEv as Record<string, unknown>
    if (ev.kind !== 'tool_call') continue

    const rawName =
      typeof ev.toolName === 'string'
        ? ev.toolName
        : typeof ev.name === 'string'
          ? ev.name
          : ''
    const normName = rawName.trim().toLowerCase()
    const strippedName = stripToolNamespace(rawName).trim().toLowerCase()
    const baseName = normName.includes('__')
      ? normName.slice(normName.lastIndexOf('__') + 2)
      : strippedName
    const toolKind = typeof ev.toolKind === 'string' ? ev.toolKind.trim().toLowerCase() : ''

    const explicitMcpServer =
      typeof ev.mcpServer === 'string' && ev.mcpServer.trim().length > 0
        ? ev.mcpServer.trim()
        : undefined
    const explicitMcpTool =
      typeof ev.mcpTool === 'string' && ev.mcpTool.trim().length > 0
        ? ev.mcpTool.trim()
        : undefined
    const parsedMcp = parseMcpToolCall({
      ...(rawName ? { name: rawName } : {}),
      ...(explicitMcpServer ? { explicitServer: explicitMcpServer } : {}),
      ...(explicitMcpTool ? { explicitTool: explicitMcpTool } : {}),
      rawInput: ev.rawInput ?? ev.input ?? ev.args ?? ev.arguments,
      knownMcpServers: BUILTIN_KNOWN_MCP_SERVERS,
      hashedBuiltinMcpServers: BUILTIN_KNOWN_MCP_SERVERS,
    })
    const mcpServer = parsedMcp.mcpServer ?? explicitMcpServer
    const mcpTool = parsedMcp.mcpTool ?? explicitMcpTool
    const mcpToolLower = mcpTool ? stripToolNamespace(mcpTool).trim().toLowerCase() : ''
    const mcpSemanticKind =
      parseMetisMcpSemanticKind(ev.mcpSemanticKind) ??
      parsedMcp.explicitSemanticKind ??
      (parsedMcp.isMcp
        ? classifyMcpSemanticKind({
            mcpServer,
            mcpTool,
            rawKind: toolKind,
            isLazyCall: parsedMcp.isLazyCall,
            annotations: parsedMcp.annotations,
            explicitSemanticKind: parsedMcp.explicitSemanticKind,
          })
        : undefined)

    const isNonWorkspaceMetisTool =
      isMetisWorkMcpServer(mcpServer) ||
      isMetisConfigMcpServer(mcpServer) ||
      isMetisTerminalMcpServer(mcpServer) ||
      isMetisAgentsMcpServer(mcpServer) ||
      isMetisSearchMcpServer(mcpServer) ||
      isBareMetisWorkToolName(rawName)

    if (isMetisTerminalMcpServer(mcpServer)) {
      // `metis-terminal` classifies all 4 tools as `mcpSemanticKind: 'execute'`; only
      // mutating/execution tools (`run_command`, `task_control`, or unknown) mark shell exec,
      // while read-only polling (`task_output`, `task_list`) does not trigger false Tier 1 runs.
      if (!mcpToolLower || !METIS_TERMINAL_READONLY_TOOLS.has(mcpToolLower)) {
        ranShellExec = true
      }
    } else if (
      !isNonWorkspaceMetisTool &&
      (toolKind === 'execute' ||
        mcpSemanticKind === 'execute' ||
        isExecuteToolNameCandidate(normName) ||
        isExecuteToolNameCandidate(strippedName) ||
        isExecuteToolNameCandidate(baseName) ||
        isExecuteToolNameCandidate(mcpToolLower))
    ) {
      ranShellExec = true
    }

    const isWriteTool =
      !isNonWorkspaceMetisTool &&
      (isWriteSemanticKind(toolKind) ||
        isWriteSemanticKind(mcpSemanticKind) ||
        isWriteToolNameCandidate(normName) ||
        isWriteToolNameCandidate(strippedName) ||
        isWriteToolNameCandidate(baseName) ||
        isWriteToolNameCandidate(mcpToolLower))

    if (!isWriteTool) continue

    collectPathsFromToolInput(ev, checkoutPath, touchedPaths)
    collectPathsFromToolInput(ev.viewPayload, checkoutPath, touchedPaths)
    collectPathsFromToolInput(ev.diff, checkoutPath, touchedPaths)
    collectPathsFromToolInput(parsedMcp.unwrappedInput, checkoutPath, touchedPaths)
    collectPathsFromToolInput(ev.input, checkoutPath, touchedPaths)
    collectPathsFromToolInput(ev.rawInput, checkoutPath, touchedPaths)
    collectPathsFromToolInput(ev.args, checkoutPath, touchedPaths)
    collectPathsFromToolInput(ev.arguments, checkoutPath, touchedPaths)
    if (Array.isArray(ev.locations)) {
      for (const loc of ev.locations) {
        if (typeof loc === 'string') {
          const rel = normalizeRelativeWorkspacePath(loc, checkoutPath)
          if (rel) touchedPaths.add(rel)
        } else if (loc && typeof loc === 'object') {
          const lRec = loc as Record<string, unknown>
          for (const key of ['path', 'Path', 'uri'] as const) {
            if (typeof lRec[key] === 'string') {
              const rel = normalizeRelativeWorkspacePath(lRec[key] as string, checkoutPath)
              if (rel) touchedPaths.add(rel)
            }
          }
        }
      }
    }
    if (Array.isArray(ev.content)) {
      for (const block of ev.content) {
        if (!block || typeof block !== 'object') continue
        const bRec = block as Record<string, unknown>
        if (bRec.type === 'diff') {
          collectPathsFromToolInput(bRec, checkoutPath, touchedPaths)
        }
      }
    }
  }

  return { touchedPaths, ranShellExec }
}

export interface HarvestRunCompletionArtifactsResult {
  readonly diffArtifact: Artifact | null
  readonly proofArtifact: Artifact | null
}

export function isSvgMimeType(mimeType: string | null | undefined): boolean {
  if (typeof mimeType !== 'string') return false
  const base = mimeType.split(';', 1)[0]?.trim().toLowerCase()
  return base === 'image/svg+xml'
}

export function isBinaryMimeOrKind(
  kind: MetisSessionArtifact['kind'],
  mimeType: string | undefined,
): boolean {
  // Always check SVG FIRST (before kind === 'image') so .svg is stored as UTF-8 text, never binary/XSS base64.
  if (isSvgMimeType(mimeType)) return false
  if (kind === 'image') return true
  if (!mimeType) return false
  const lower = mimeType.split(';', 1)[0]!.trim().toLowerCase()
  return (
    lower.startsWith('image/') ||
    lower.startsWith('audio/') ||
    lower.startsWith('video/') ||
    lower === 'application/pdf' ||
    lower === 'application/octet-stream'
  )
}

export function isBinaryWorkArtifact(
  artifact: Pick<Artifact, 'kind' | 'encoding' | 'mimeType'>,
): boolean {
  // Always check SVG FIRST (before encoding === 'binary' or kind === 'media') so .svg is ALWAYS served as UTF-8 text.
  if (isSvgMimeType(artifact.mimeType)) return false
  if (artifact.encoding === 'binary' || artifact.encoding === 'base64') return true
  if (artifact.kind === 'media') return true
  if (typeof artifact.mimeType === 'string') {
    const lower = artifact.mimeType.split(';', 1)[0]!.trim().toLowerCase()
    if (
      lower.startsWith('image/') ||
      lower.startsWith('audio/') ||
      lower.startsWith('video/') ||
      lower === 'application/pdf' ||
      lower === 'application/octet-stream'
    ) {
      return true
    }
  }
  return false
}

function mapSessionArtifactToWorkKind(
  artifact: MetisSessionArtifact,
  originRoleId: string | null,
  originArchetype: MetisRoleArchetype | null = null,
): ArtifactKind {
  if (isBinaryMimeOrKind(artifact.kind, artifact.mimeType)) {
    return 'media'
  }
  const typeHint = artifact.artifactType?.trim().toLowerCase() ?? ''
  // Only independent `reviewer` archetype/role may produce `review` artifacts via file mirroring.
  if (originRoleId === 'reviewer' || originArchetype === 'reviewer') return 'review'
  if (typeHint === 'diff') return 'diff'
  if (typeHint === 'proof' || typeHint === 'verification' || typeHint === 'test') return 'proof'
  if (typeHint === 'decision') return 'decision'
  if (typeHint === 'lesson') return 'lesson'
  if (typeHint === 'digest') return 'digest'
  if (
    typeHint === 'spec' ||
    typeHint === 'plan' ||
    typeHint === 'implementation_plan' ||
    originRoleId === 'planner' ||
    originArchetype === 'planner'
  ) {
    return 'spec'
  }
  const lowerPath = artifact.relativePath.toLowerCase()
  if (lowerPath.includes('plan') || lowerPath.includes('spec')) return 'spec'
  if (lowerPath.includes('proof') || lowerPath.includes('test-report')) return 'proof'
  return 'note'
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function execGitText(cwd: string, args: readonly string[]): Promise<string | null> {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout) => {
        if (err) {
          resolvePromise(null)
          return
        }
        resolvePromise(stdout)
      },
    )
  })
}

function parseGitShortStat(shortStat: string): {
  readonly filesChanged: number
  readonly insertions: number
  readonly deletions: number
} {
  const filesMatch = /(\d+)\s+file/.exec(shortStat)
  const insMatch = /(\d+)\s+insertion/.exec(shortStat)
  const delMatch = /(\d+)\s+deletion/.exec(shortStat)
  return {
    filesChanged: filesMatch ? Number(filesMatch[1]) : 0,
    insertions: insMatch ? Number(insMatch[1]) : 0,
    deletions: delMatch ? Number(delMatch[1]) : 0,
  }
}

async function defaultCollectGitDiff(
  checkoutPath: string,
  attributedPaths?: readonly string[],
): Promise<{
  readonly stat: string
  readonly statusShort: string
  readonly unifiedDiff: string
  readonly filesChanged: number
  readonly insertions: number
  readonly deletions: number
  readonly changedPaths: readonly string[]
} | null> {
  if (!existsSync(checkoutPath) || !existsSync(join(checkoutPath, '.git'))) {
    return null
  }
  if (attributedPaths !== undefined && attributedPaths.length === 0) {
    return null
  }
  const pathspecArgs = attributedPaths
    ? ['--', ...attributedPaths.map((p) => `:(literal)${p}`)]
    : []
  const [statusShortRaw, shortStatRaw, diffStatRaw, unifiedRaw, nameOnlyRaw] = await Promise.all([
    execGitText(checkoutPath, ['-c', 'core.quotePath=false', 'status', '--short', ...pathspecArgs]),
    execGitText(checkoutPath, ['diff', '--shortstat', 'HEAD', ...pathspecArgs]),
    execGitText(checkoutPath, ['-c', 'core.quotePath=false', 'diff', '--stat', 'HEAD', ...pathspecArgs]),
    execGitText(checkoutPath, ['-c', 'core.quotePath=false', 'diff', 'HEAD', ...pathspecArgs]),
    execGitText(checkoutPath, ['diff', '--name-only', '-z', 'HEAD', ...pathspecArgs]),
  ])

  const statusShort = (statusShortRaw ?? '').trim()
  const diffStat = (diffStatRaw ?? '').trim()
  const shortStat = (shortStatRaw ?? '').trim()
  const unifiedDiff = (unifiedRaw ?? '').slice(0, MAX_HARVESTED_DIFF_BYTES)
  if (!statusShort && !diffStat && !unifiedDiff) {
    return null
  }

  const changedSet = new Set<string>()
  if (nameOnlyRaw) {
    for (const entry of nameOnlyRaw.split('\0')) {
      const clean = entry.replace(/\\/g, '/').trim()
      if (clean) changedSet.add(clean)
    }
  }
  const parsed = parseGitShortStat(shortStat)
  const untrackedLines = statusShort
    .split(/\r?\n/)
    .filter((line) => line.startsWith('?? '))
  for (const line of untrackedLines) {
    const p = line.slice(3).trim().replace(/^"+|"+$/g, '')
    if (p) changedSet.add(p)
  }
  const changedPaths = [...changedSet].sort()
  const filesChanged = Math.max(
    parsed.filesChanged + untrackedLines.length,
    changedPaths.length,
    statusShort ? statusShort.split(/\r?\n/).filter(Boolean).length : 0,
  )

  return {
    stat: diffStat || statusShort,
    statusShort,
    unifiedDiff,
    filesChanged,
    insertions: parsed.insertions,
    deletions: parsed.deletions,
    changedPaths,
  }
}

export interface ObservedToolProofEntry {
  readonly label: string
  readonly status: 'passed' | 'failed' | 'skipped'
  readonly summary: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readFiniteExitCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractCommandFromInputLike(input: unknown): string | undefined {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isPlainObject(parsed)) {
          return (
            readTrimmedString(parsed.command) ??
            readTrimmedString(parsed.cmd) ??
            readTrimmedString(parsed.script)
          )
        }
      } catch {
        return undefined
      }
    }
    return undefined
  }
  if (!isPlainObject(input)) return undefined
  return (
    readTrimmedString(input.command) ??
    readTrimmedString(input.cmd) ??
    readTrimmedString(input.script)
  )
}

function extractTaskIdFromInputLike(input: unknown): string | undefined {
  if (typeof input === 'string') {
    const parsed = parseMetisJsonObjectLenient(input)
    if (parsed.record) {
      return readTrimmedString(parsed.record.task_id) ?? readTrimmedString(parsed.record.taskId)
    }
    return undefined
  }
  if (!isPlainObject(input)) return undefined
  return readTrimmedString(input.task_id) ?? readTrimmedString(input.taskId)
}

function isWrapperOnlyOutputObject(rec: Record<string, unknown>): boolean {
  const keys = Object.keys(rec)
  return (
    keys.length > 0 &&
    keys.length <= 3 &&
    keys.every(
      (k) =>
        k === 'output' ||
        k === 'text' ||
        k === 'result' ||
        k === 'content' ||
        k === 'isError' ||
        k === 'duration',
    )
  )
}

function extractTerminalOutputEnvelope(
  rawOutput: unknown,
  outputPreview: unknown,
): {
  readonly taskId?: string
  readonly command?: string
  readonly exitCode?: number
  readonly status?: string
  readonly isError?: boolean
} | null {
  const inspectRecord = (
    rec: Record<string, unknown>,
  ): {
    readonly taskId?: string
    readonly command?: string
    readonly exitCode?: number
    readonly status?: string
    readonly isError?: boolean
  } | null => {
    const hasTerminalShape =
      rec.taskId !== undefined ||
      rec.task_id !== undefined ||
      rec.exitCode !== undefined ||
      rec.exit_code !== undefined ||
      rec.command !== undefined ||
      rec.status !== undefined
    if (!hasTerminalShape) return null
    const taskId = readTrimmedString(rec.taskId) ?? readTrimmedString(rec.task_id)
    const command = readTrimmedString(rec.command)
    const exitCode =
      readFiniteExitCode(rec.exitCode) ??
      readFiniteExitCode(rec.exit_code) ??
      readFiniteExitCode(rec.code)
    const status = readTrimmedString(rec.status)?.toLowerCase()
    const isError = rec.isError === true ? true : undefined
    if (
      taskId === undefined &&
      command === undefined &&
      exitCode === undefined &&
      status === undefined &&
      isError === undefined
    ) {
      return null
    }
    return {
      ...(taskId !== undefined ? { taskId } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(isError ? { isError: true } : {}),
    }
  }

  const unwrapCandidate = (
    candidate: unknown,
    depth = 0,
  ): {
    readonly taskId?: string
    readonly command?: string
    readonly exitCode?: number
    readonly status?: string
    readonly isError?: boolean
  } | null => {
    if (candidate === undefined || candidate === null || depth > 4) return null

    // Reuse `@metis/protocol`'s `parseMetisJsonObjectLenient` so AGY `Duration:` headers,
    // MCP `content` arrays, `{ output / text / result }` string wrappers, and shim
    // `\n...[truncated]` partial JSON envelopes all extract `taskId`/`command`/`status`/`exitCode`.
    const parsed = parseMetisJsonObjectLenient(candidate)
    if (parsed.record) {
      const inspected = inspectRecord(parsed.record)
      if (inspected) {
        const outerIsError =
          isPlainObject(candidate) && candidate.isError === true ? true : inspected.isError
        return {
          ...inspected,
          ...(outerIsError ? { isError: true } : {}),
        }
      }
      // Handle nested object wrappers such as `{ output: { taskId, exitCode, status } }`
      if (isWrapperOnlyOutputObject(parsed.record)) {
        for (const key of ['output', 'result', 'text', 'content'] as const) {
          const nested = parsed.record[key]
          if (nested !== undefined && nested !== candidate) {
            const inner = unwrapCandidate(nested, depth + 1)
            if (inner) {
              return {
                ...inner,
                ...(parsed.record.isError === true ? { isError: true } : {}),
              }
            }
          }
        }
        if (parsed.record.isError === true) {
          return { isError: true }
        }
      }
    }
    return null
  }

  const fromRaw = unwrapCandidate(rawOutput)
  const fromPreview = typeof outputPreview === 'string' ? unwrapCandidate(outputPreview) : null
  if (fromRaw && fromPreview) {
    return {
      ...(fromRaw.taskId ?? fromPreview.taskId ? { taskId: fromRaw.taskId ?? fromPreview.taskId } : {}),
      ...(fromRaw.command ?? fromPreview.command
        ? { command: fromRaw.command ?? fromPreview.command }
        : {}),
      ...(fromRaw.exitCode !== undefined
        ? { exitCode: fromRaw.exitCode }
        : fromPreview.exitCode !== undefined
          ? { exitCode: fromPreview.exitCode }
          : {}),
      ...(fromRaw.status ?? fromPreview.status ? { status: fromRaw.status ?? fromPreview.status } : {}),
      ...(fromRaw.isError || fromPreview.isError ? { isError: true } : {}),
    }
  }
  return fromRaw ?? fromPreview
}

export interface ExtractObservedToolProofsOptions {
  /**
   * Optional mutable map carried across turns for the same session so a background
   * `metis-terminal/run_command` launched on Turn 1 can resolve its command when
   * `metis-terminal/task_output({ task_id })` finishes on Turn 2 (even if output is truncated).
   */
  readonly commandByTaskId?: Map<string, string>
}

export interface TimedObservedToolProofEntry {
  readonly proof: ObservedToolProofEntry
  readonly observedAtMs?: number
}

function extractEventTimestampMs(rawEv: Record<string, unknown>): number | undefined {
  for (const key of ['timestampMs', 'tsMs', 'completedAtMs', 'startedAtMs'] as const) {
    const val = rawEv[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  const tsStr = readTrimmedString(rawEv.ts) ?? readTrimmedString(rawEv.timestamp)
  if (tsStr) {
    const parsed = Date.parse(tsStr)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * Extract real host-observed shell/command execution proofs from normalized Metis session events
 * along with best-effort event timestamps (`observedAtMs`) for chronological parent/child merging.
 * Supports canonical `MetisToolCallEvent` (`kind === 'tool_call'`) emitted by both DSH and ACP
 * runtimes as well as legacy synthetic test events (`tool_result` / `command_result` /
 * `exec_result` / `tool_call_completed`).
 *
 * Security invariant (anti-forgery): NEVER converts untrusted agent `signal.report_artifact`
 * events or free-form assistant text into observed tool proofs.
 */
export function extractTimedObservedToolProofsFromSessionEvents(
  sessionEvents: readonly unknown[],
  opts: ExtractObservedToolProofsOptions = {},
): readonly TimedObservedToolProofEntry[] {
  const proofs: TimedObservedToolProofEntry[] = []
  const commandByTaskId = opts.commandByTaskId ?? new Map<string, string>()
  const callStateById = new Map<
    string,
    {
      command?: string
      taskId?: string
      isExecuteTool: boolean
      isTaskOutput: boolean
      summary?: string
      observedAtMs?: number
    }
  >()
  const proofIndexByCallId = new Map<string, number>()

  for (const rawEv of sessionEvents) {
    if (!isPlainObject(rawEv)) continue
    const rawKind =
      typeof rawEv.kind === 'string'
        ? rawEv.kind.trim().toLowerCase()
        : typeof rawEv.type === 'string'
          ? rawEv.type.trim().toLowerCase()
          : ''
    const evTsMs = extractEventTimestampMs(rawEv)

    // 1. Canonical MetisToolCallEvent (`kind === 'tool_call'`)
    if (rawKind === 'tool_call') {
      const callId =
        readTrimmedString(rawEv.callId) ??
        readTrimmedString(rawEv.toolCallId) ??
        readTrimmedString(rawEv.id)
      const prevState = callId ? callStateById.get(callId) : undefined

      const rawName = readTrimmedString(rawEv.toolName) ?? readTrimmedString(rawEv.name) ?? ''
      const normName = rawName.toLowerCase()
      const strippedName = stripToolNamespace(rawName).trim().toLowerCase()
      const baseName = normName.includes('__')
        ? normName.slice(normName.lastIndexOf('__') + 2)
        : strippedName
      const toolKind = readTrimmedString(rawEv.toolKind)?.toLowerCase() ?? ''
      const explicitMcpServer = readTrimmedString(rawEv.mcpServer)
      const explicitMcpTool = readTrimmedString(rawEv.mcpTool)
      const parsedMcp = parseMcpToolCall({
        ...(rawName ? { name: rawName } : {}),
        ...(explicitMcpServer ? { explicitServer: explicitMcpServer } : {}),
        ...(explicitMcpTool ? { explicitTool: explicitMcpTool } : {}),
        rawInput: rawEv.rawInput ?? rawEv.input ?? rawEv.args ?? rawEv.arguments,
        knownMcpServers: BUILTIN_KNOWN_MCP_SERVERS,
        hashedBuiltinMcpServers: BUILTIN_KNOWN_MCP_SERVERS,
      })
      const mcpServer = parsedMcp.mcpServer ?? explicitMcpServer
      const mcpTool = parsedMcp.mcpTool ?? explicitMcpTool
      const mcpToolLower = mcpTool ? stripToolNamespace(mcpTool).trim().toLowerCase() : ''
      const mcpSemanticKind =
        parseMetisMcpSemanticKind(rawEv.mcpSemanticKind) ??
        parsedMcp.explicitSemanticKind ??
        (parsedMcp.isMcp
          ? classifyMcpSemanticKind({
              mcpServer,
              mcpTool,
              rawKind: toolKind,
              isLazyCall: parsedMcp.isLazyCall,
              annotations: parsedMcp.annotations,
              explicitSemanticKind: parsedMcp.explicitSemanticKind,
            })
          : undefined)

      const isNonShellMetisTool =
        isMetisWorkMcpServer(mcpServer) ||
        isMetisConfigMcpServer(mcpServer) ||
        isMetisAgentsMcpServer(mcpServer) ||
        isMetisSearchMcpServer(mcpServer) ||
        isBareMetisWorkToolName(rawName)

      const isTerminalServer = isMetisTerminalMcpServer(mcpServer)
      const isTaskOutput = isTerminalServer && mcpToolLower === 'task_output'
      const isTerminalPollOrControl =
        isTerminalServer && (mcpToolLower === 'task_list' || mcpToolLower === 'task_control')

      const viewPayload = isPlainObject(rawEv.viewPayload) ? rawEv.viewPayload : undefined
      const isExecuteViewPayload = viewPayload?.kind === 'execute'

      const isExecuteTool =
        prevState?.isExecuteTool ||
        (!isNonShellMetisTool &&
          !isTerminalPollOrControl &&
          (isExecuteViewPayload ||
            (isTerminalServer && (!mcpToolLower || mcpToolLower === 'run_command' || isTaskOutput)) ||
            toolKind === 'execute' ||
            mcpSemanticKind === 'execute' ||
            isExecuteToolNameCandidate(normName) ||
            isExecuteToolNameCandidate(strippedName) ||
            isExecuteToolNameCandidate(baseName) ||
            isExecuteToolNameCandidate(mcpToolLower)))

      const outputEnv = extractTerminalOutputEnvelope(rawEv.rawOutput, rawEv.outputPreview)
      const resolvedTaskId =
        outputEnv?.taskId ??
        extractTaskIdFromInputLike(parsedMcp.unwrappedInput) ??
        extractTaskIdFromInputLike(rawEv.rawInput) ??
        extractTaskIdFromInputLike(rawEv.input) ??
        extractTaskIdFromInputLike(rawEv.args) ??
        extractTaskIdFromInputLike(rawEv.arguments) ??
        prevState?.taskId

      const resolvedCommand =
        readTrimmedString(rawEv.command) ??
        (isExecuteViewPayload ? readTrimmedString(viewPayload?.command) : undefined) ??
        extractCommandFromInputLike(parsedMcp.unwrappedInput) ??
        extractCommandFromInputLike(rawEv.rawInput) ??
        extractCommandFromInputLike(rawEv.input) ??
        extractCommandFromInputLike(rawEv.args) ??
        extractCommandFromInputLike(rawEv.arguments) ??
        outputEnv?.command ??
        prevState?.command ??
        (resolvedTaskId ? commandByTaskId.get(resolvedTaskId) : undefined)

      if (resolvedTaskId && resolvedCommand) {
        commandByTaskId.set(resolvedTaskId, resolvedCommand)
        if (commandByTaskId.size > 128) {
          const oldestKey = commandByTaskId.keys().next().value
          if (oldestKey !== undefined) commandByTaskId.delete(oldestKey)
        }
      }

      const resolvedSummary = readTrimmedString(rawEv.summary) ?? prevState?.summary
      const resolvedObservedAtMs = evTsMs ?? prevState?.observedAtMs

      if (callId) {
        callStateById.set(callId, {
          ...(resolvedCommand !== undefined ? { command: resolvedCommand } : {}),
          ...(resolvedTaskId !== undefined ? { taskId: resolvedTaskId } : {}),
          isExecuteTool,
          isTaskOutput: prevState?.isTaskOutput || isTaskOutput,
          ...(resolvedSummary !== undefined ? { summary: resolvedSummary } : {}),
          ...(resolvedObservedAtMs !== undefined ? { observedAtMs: resolvedObservedAtMs } : {}),
        })
      }

      if (!isExecuteTool) continue

      const eventStatus = readTrimmedString(rawEv.status)?.toLowerCase() ?? ''
      if (eventStatus !== 'done' && eventStatus !== 'error') {
        continue
      }

      // Skip non-terminal background metis-terminal launches (`status: 'running'`)
      if (outputEnv?.status === 'running') {
        continue
      }

      const exitCode =
        readFiniteExitCode(rawEv.exitCode) ??
        (isExecuteViewPayload ? readFiniteExitCode(viewPayload?.exitCode) : undefined) ??
        outputEnv?.exitCode

      // For `task_output` polling, only record when the underlying task reached a terminal state
      // with a known command and terminal exitCode/status.
      const effectiveIsTaskOutput = prevState?.isTaskOutput || isTaskOutput
      if (
        effectiveIsTaskOutput &&
        exitCode === undefined &&
        outputEnv?.status !== 'completed' &&
        outputEnv?.status !== 'failed' &&
        outputEnv?.status !== 'killed' &&
        outputEnv?.status !== 'timed_out'
      ) {
        continue
      }

      if (!resolvedCommand) {
        continue
      }

      let proofStatus: 'passed' | 'failed' | 'skipped'
      if (eventStatus === 'error' || outputEnv?.isError === true) {
        proofStatus = 'failed'
      } else if (exitCode !== undefined) {
        proofStatus = exitCode === 0 ? 'passed' : 'failed'
      } else if (
        outputEnv?.status === 'failed' ||
        outputEnv?.status === 'killed' ||
        outputEnv?.status === 'timed_out'
      ) {
        proofStatus = 'failed'
      } else {
        proofStatus = 'passed'
      }

      const label = resolvedCommand.slice(0, 512)
      const summary =
        exitCode !== undefined
          ? `${label.slice(0, 140)} (exit ${exitCode})`
          : resolvedSummary
            ? resolvedSummary.slice(0, 200)
            : `${label.slice(0, 140)}: ${proofStatus}`

      const timedEntry: TimedObservedToolProofEntry = {
        proof: { label, status: proofStatus, summary },
        ...(resolvedObservedAtMs !== undefined ? { observedAtMs: resolvedObservedAtMs } : {}),
      }
      if (callId && proofIndexByCallId.has(callId)) {
        proofs[proofIndexByCallId.get(callId)!] = timedEntry
      } else {
        if (callId) {
          proofIndexByCallId.set(callId, proofs.length)
        }
        proofs.push(timedEntry)
      }
      continue
    }

    // 2. Legacy synthetic tool/command result event shapes (kept for backward compatibility)
    if (
      rawKind !== 'tool_result' &&
      rawKind !== 'command_result' &&
      rawKind !== 'exec_result' &&
      rawKind !== 'tool_call_completed'
    ) {
      continue
    }
    const payload = isPlainObject(rawEv.payload) ? rawEv.payload : rawEv
    const exitCode = readFiniteExitCode(payload.exitCode) ?? readFiniteExitCode(rawEv.exitCode)
    const rawStatus =
      (readTrimmedString(payload.status) ?? readTrimmedString(rawEv.status) ?? '').toLowerCase()
    let status: 'passed' | 'failed' | 'skipped' | null = null
    if (exitCode !== undefined) {
      status = exitCode === 0 ? 'passed' : 'failed'
    } else if (rawStatus === 'passed' || rawStatus === 'ok' || rawStatus === 'succeeded') {
      status = 'passed'
    } else if (rawStatus === 'failed' || rawStatus === 'error') {
      status = 'failed'
    } else if (rawStatus === 'skipped') {
      status = 'skipped'
    }
    if (!status) continue

    const label =
      readTrimmedString(payload.label)?.slice(0, 512) ??
      readTrimmedString(payload.command)?.slice(0, 512) ??
      readTrimmedString(payload.toolName) ??
      readTrimmedString(rawEv.command)?.slice(0, 512) ??
      readTrimmedString(rawEv.toolName) ??
      'command'
    const summary =
      readTrimmedString(payload.summary)?.slice(0, 200) ??
      readTrimmedString(rawEv.summary)?.slice(0, 200) ??
      (exitCode !== undefined ? `${label.slice(0, 140)} (exit ${exitCode})` : `${label.slice(0, 140)}: ${status}`)
    proofs.push({
      proof: { label, status, summary },
      ...(evTsMs !== undefined ? { observedAtMs: evTsMs } : {}),
    })
  }

  return proofs
}

/**
 * Extract real host-observed shell/command execution proofs from normalized Metis session events.
 */
export function extractObservedToolProofsFromSessionEvents(
  sessionEvents: readonly unknown[],
  opts: ExtractObservedToolProofsOptions = {},
): readonly ObservedToolProofEntry[] {
  return extractTimedObservedToolProofsFromSessionEvents(sessionEvents, opts).map((item) => item.proof)
}

function stripLeadingShellEnvAssignments(segment: string): string {
  let rest = segment.trim()
  while (rest.length > 0) {
    const match = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:[^'])*'|[^\s]+)\s+/.exec(rest)
    if (!match) break
    rest = rest.slice(match[0].length).trimStart()
  }
  return rest
}

function normalizeVerificationCommandForMatch(raw: string): string {
  return stripLeadingShellEnvAssignments(raw).trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Split a shell command by top-level `&&` outside single/double quotes.
 * Returns `null` if top-level `;`, `||`, or unquoted newlines appear (since
 * `;` / `||` can mask failing commands with exit code 0, e.g. `pnpm test || true`).
 */
function splitStrictAndChain(raw: string): readonly string[] | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const segments: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      current += ch
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble) {
      if (ch === ';' || ch === '\n' || ch === '\r') {
        return null
      }
      if (ch === '|' && trimmed[i + 1] === '|') {
        return null
      }
      if (ch === '&' && trimmed[i + 1] === '&') {
        const norm = normalizeVerificationCommandForMatch(current)
        if (norm) segments.push(norm)
        current = ''
        i += 1
        continue
      }
    }
    current += ch
  }
  if (inSingle || inDouble) return null
  const tail = normalizeVerificationCommandForMatch(current)
  if (tail) segments.push(tail)
  return segments.length > 0 ? segments : null
}

function observedMatchesDeclaredSegment(
  declaredSegment: string,
  observedLabel: string,
  observedStatus: ObservedToolProofEntry['status'],
): boolean {
  const normObserved = normalizeVerificationCommandForMatch(observedLabel)
  if (!declaredSegment || !normObserved) return false
  if (declaredSegment === normObserved) return true

  // Strict `&&` chain match: a passing `cmdA && cmdB` certifies `cmdA` and `cmdB`
  // individually because `&&` requires every segment to exit 0, whereas `;` or `||`
  // returns null from `splitStrictAndChain` and NEVER certifies sub-commands.
  const observedSegments = splitStrictAndChain(observedLabel)
  if (!observedSegments) return false
  if (observedStatus === 'passed' || observedStatus === 'failed') {
    return observedSegments.includes(declaredSegment)
  }
  return false
}

/**
 * Cross-checks agent-declared `delivery_brief` verifications against real observed
 * host `toolProofs` (anti-forgery Algedonic Bypass). Any verification claimed as
 * `passed: true` without an observed passing tool receipt covering every `&&` segment
 * (or contradicted by a later failed receipt) is stamped `unverifiedClaim: true` and
 * escalated into `algedonicAlerts`.
 */
export function crossCheckDeliveryVerificationsAgainstToolProofs(
  declaredVerifications: readonly DeliveryBriefL2Verification[],
  observedProofs: readonly ObservedToolProofEntry[],
): {
  readonly verifications: readonly DeliveryBriefL2Verification[]
  readonly algedonicAlerts: readonly string[]
  readonly unverifiedCount: number
} {
  // Collapse multi-run / red-green TDD observed receipts first so superseded earlier failures
  // never leak into `verifications` or falsely trigger L0 `failing_test_proof` bounces, while
  // preserving true chronological regressions (passed -> later failed).
  const effectiveObserved = collapseLatestObservedToolProofs(observedProofs)
  const alerts: string[] = []
  const alertSet = new Set<string>()
  const merged: DeliveryBriefL2Verification[] = []
  const coveredObservedIndexes = new Set<number>()
  let unverifiedCount = 0

  for (const claimed of declaredVerifications) {
    const strictDeclaredSegments = splitStrictAndChain(claimed.command)
    const requiredSegments =
      strictDeclaredSegments && strictDeclaredSegments.length > 0
        ? strictDeclaredSegments
        : [normalizeVerificationCommandForMatch(claimed.command)].filter((s) => s.length > 0)

    let allSegmentsVerified = requiredSegments.length > 0
    for (const seg of requiredSegments) {
      const matchingIndexes: number[] = []
      for (let i = 0; i < effectiveObserved.length; i += 1) {
        if (
          observedMatchesDeclaredSegment(
            seg,
            effectiveObserved[i]!.label,
            effectiveObserved[i]!.status,
          )
        ) {
          matchingIndexes.push(i)
        }
      }
      for (const idx of matchingIndexes) {
        coveredObservedIndexes.add(idx)
      }
      const latestMatched =
        matchingIndexes.length > 0
          ? effectiveObserved[matchingIndexes[matchingIndexes.length - 1]!]
          : null
      if (!latestMatched || latestMatched.status !== 'passed') {
        allSegmentsVerified = false
      }
    }

    if (claimed.passed) {
      if (allSegmentsVerified) {
        merged.push({
          ...claimed,
          unverifiedClaim: false,
        })
      } else {
        unverifiedCount += 1
        const alertMsg = `未观测到真实通过回执: ${claimed.command}`
        if (!alertSet.has(alertMsg)) {
          alertSet.add(alertMsg)
          alerts.push(alertMsg)
        }
        merged.push({
          ...claimed,
          unverifiedClaim: true,
        })
      }
    } else {
      merged.push({
        ...claimed,
        ...(claimed.unverifiedClaim !== undefined ? { unverifiedClaim: claimed.unverifiedClaim } : {}),
      })
    }
  }

  for (let i = 0; i < effectiveObserved.length; i += 1) {
    if (coveredObservedIndexes.has(i)) continue
    const obs = effectiveObserved[i]!
    merged.push({
      command: obs.label,
      passed: obs.status === 'passed',
      summary: obs.summary,
      unverifiedClaim: false,
    })
  }

  return {
    verifications: merged,
    algedonicAlerts: alerts,
    unverifiedCount,
  }
}

/**
 * Collapse chronological observed tool proofs so each normalized command keeps ONLY its
 * latest outcome in chronological order of latest occurrence, and any earlier failure for
 * a command is superseded when a later passing strict `&&` chain covers that command.
 * Prevents red-green TDD runs from retaining stale `failedCount > 0` and preserves
 * 3+ attempt status flips (`[failed, passed, failed]` -> final `failed`).
 */
export function collapseLatestObservedToolProofs(
  proofs: readonly ObservedToolProofEntry[],
): readonly ObservedToolProofEntry[] {
  const collapsed: Array<{
    readonly normKey: string
    readonly entry: ObservedToolProofEntry
  }> = []

  for (const entry of proofs) {
    const normKey = normalizeVerificationCommandForMatch(entry.label)
    if (!normKey) continue

    for (let i = collapsed.length - 1; i >= 0; i -= 1) {
      const prev = collapsed[i]!
      if (prev.normKey === normKey) {
        collapsed.splice(i, 1)
        continue
      }
      if (
        entry.status === 'passed' &&
        prev.entry.status === 'failed' &&
        observedMatchesDeclaredSegment(prev.normKey, entry.label, 'passed')
      ) {
        collapsed.splice(i, 1)
      }
    }

    collapsed.push({ normKey, entry })
  }

  return collapsed.map((item) => item.entry)
}

function resolveCurrentRoundReworkCutoff(
  kernel: WorkKernel,
  workId: WorkId,
  _stage: WorkStatus,
): string | null {
  try {
    const recentEvents = kernel.listEvents({
      workId,
      type: 'work.status_changed',
      order: 'desc',
      limit: 50,
    })
    for (const ev of recentEvents) {
      const from = typeof ev.payload.from === 'string' ? ev.payload.from : ''
      const to = typeof ev.payload.to === 'string' ? ev.payload.to : ''
      // Leaving `review` or `done` into any working/re-planning stage (single-hop `review -> active`
      // or multi-hop `review -> ready -> active` / `review -> shaping -> ready -> active` /
      // `done -> ready -> active`) starts a fresh verification round: prior-round passing proofs
      // must NEVER certify unrun claims in the new round.
      if ((from === 'review' || from === 'done') && to !== 'review' && to !== 'done') {
        return ev.ts
      }
    }
  } catch {
    // Best-effort event lookup.
  }
  return null
}

function collectHistoricalStageToolProofs(
  artifacts: readonly Artifact[],
  stage: WorkStatus,
  opts: {
    readonly reworkCutoffTs?: string | null
    readonly currentRunId?: RunId | null
  } = {},
): readonly ObservedToolProofEntry[] {
  // `kernel.listArtifacts` returns DESC (`created_at DESC, id DESC`); sort into true
  // chronological order (oldest -> newest) so a newer passing re-run overrides an older failure.
  const ordered = artifacts
    .map((art, index) => ({ art, index }))
    .sort((a, b) => {
      if (a.art.createdAt !== b.art.createdAt) {
        return a.art.createdAt < b.art.createdAt ? -1 : 1
      }
      // On ties in DESC inputs, higher index is older -> comes earlier.
      return b.index - a.index
    })

  // F-14: Never let prior-round proofs created before/at the latest review artifact or
  // `review/done -> active` rework transition certify unrun claims in a new rework round.
  let lastReviewOrderedIdx = -1
  let lastReviewTs: string | null = null
  for (let i = 0; i < ordered.length; i += 1) {
    const art = ordered[i]!.art
    if (art.kind === 'review') {
      lastReviewOrderedIdx = i
      lastReviewTs = art.createdAt
    }
  }
  const reworkCutoffTs = opts.reworkCutoffTs ?? null

  const out: ObservedToolProofEntry[] = []
  for (let i = 0; i < ordered.length; i += 1) {
    if (i <= lastReviewOrderedIdx) continue
    const { art } = ordered[i]!
    if (art.freshness !== 'fresh' || art.kind !== 'proof') continue
    if (art.stage && art.stage !== stage) continue
    if (lastReviewTs && art.createdAt < lastReviewTs) continue
    if (reworkCutoffTs) {
      if (art.createdAt < reworkCutoffTs) continue
      if (art.createdAt === reworkCutoffTs && opts.currentRunId && art.runId !== opts.currentRunId) {
        continue
      }
    }
    const rawProofs = art.l2Detail.testProofs
    if (!Array.isArray(rawProofs)) continue
    for (const item of rawProofs) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const label = typeof rec.label === 'string' ? rec.label.trim() : ''
      const status =
        rec.status === 'passed' || rec.status === 'failed' || rec.status === 'skipped'
          ? rec.status
          : null
      const summary = typeof rec.summary === 'string' ? rec.summary : ''
      if (label && status) {
        out.push({ label, status, summary })
      }
    }
  }
  return out
}

function findLatestAgentDeclaredDeliveryBrief(
  artifacts: readonly Artifact[],
): DeliveryBriefL2Envelope | null {
  let newestArt: Artifact | null = null
  let newestBrief: DeliveryBriefL2Envelope | null = null
  for (const art of artifacts) {
    if (art.freshness !== 'fresh' || art.kind === 'review') continue
    if (
      typeof art.sourceRef === 'string' &&
      (art.sourceRef.startsWith('git-diff:') || art.sourceRef.startsWith('run-proof:'))
    ) {
      continue
    }
    const parsed = parseWorkArtifactL2Envelope(art.l2Detail)
    if (!isDeliveryBriefEnvelope(parsed)) continue
    // Strict `>` comparison ensures newest `createdAt` wins and preserves first-seen tie-break
    // for DESC `kernel.listArtifacts` results (`ORDER BY created_at DESC, id DESC`).
    if (!newestArt || art.createdAt > newestArt.createdAt) {
      newestArt = art
      newestBrief = parsed
    }
  }
  return newestBrief
}

function mergeDeclaredMetadataIntoDiffCohorts(
  diffCohorts: readonly DeliveryBriefL2Cohort[],
  declaredCohorts: readonly DeliveryBriefL2Cohort[] | undefined,
): readonly DeliveryBriefL2Cohort[] {
  if (!declaredCohorts || declaredCohorts.length === 0) return diffCohorts
  return diffCohorts.map((cohort) => {
    const cohortPathSet = new Set(cohort.paths.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')))
    const matched = declaredCohorts.find((dc) =>
      dc.paths.some((dp) => {
        const norm = dp.replace(/\\/g, '/').replace(/^\.\//, '')
        return cohortPathSet.has(norm)
      }),
    )
    if (!matched) return cohort
    return {
      ...cohort,
      ...(matched.sliceId ? { sliceId: matched.sliceId } : {}),
      ...(matched.intent && matched.intent !== '代码变更' ? { intent: matched.intent } : {}),
      ...(matched.risk ? { risk: matched.risk } : {}),
    }
  })
}

/**
 * Dual-warehouse multimodal artifact bridge between `MetisFileArtifactStore`
 * (session-scoped files/images) and the Work OS SQLite/CAS `artifacts` ledger.
 */
export class WorkArtifactBridge {
  private readonly options: WorkArtifactBridgeOptions
  private unsubscribeStore: (() => void) | null = null
  private disposed = false

  constructor(options: WorkArtifactBridgeOptions) {
    this.options = options
    if (options.fileArtifactStore) {
      this.unsubscribeStore = options.fileArtifactStore.onArtifactSaved((event) => {
        this.handleFileArtifactSaved(event)
      })
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeStore?.()
    this.unsubscribeStore = null
  }

  private resolveBoundWorkAndRun(sessionId: string): {
    readonly kernel: WorkKernel
    readonly workId: WorkId
    readonly runId: RunId | null
    readonly roleId: string | null
  } | null {
    if (this.disposed) return null
    const policyBinding = this.options.sessionPolicyRegistry?.getSessionBinding(sessionId)
    let kernel = this.options.getKernelIfOpen()
    if (!kernel) {
      if (!this.options.hasLedgerOnDisk()) return null
      // If we have a policy registry and this session has no workId, avoid cold-opening SQLite.
      if (this.options.sessionPolicyRegistry && !policyBinding?.workId) return null
      kernel = this.options.getKernel()
    }

    const sub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, sessionId)
    const workId =
      (sub?.active ? sub.workId : undefined) ??
      (policyBinding?.workId as WorkId | undefined)
    if (!workId) return null
    const work = kernel.getWork(workId)
    if (!work) return null

    return {
      kernel,
      workId,
      runId: sub?.active ? sub.runId : null,
      roleId: policyBinding?.roleId ?? null,
    }
  }

  private handleFileArtifactSaved(event: MetisFileArtifactSavedEvent): void {
    if (this.disposed) return
    const resolved =
      this.resolveBoundWorkAndRun(event.sessionId) ??
      (event.originChildSessionId ? this.resolveBoundWorkAndRun(event.originChildSessionId) : null)
    if (!resolved) return

    try {
      const mirrored = this.mirrorSingleArtifact(
        resolved.kernel,
        event.sessionId,
        resolved.workId,
        event.artifact,
        event.bytes,
        {
          runId: resolved.runId,
          originRoleId: event.originRoleId ?? resolved.roleId,
          actor: `bridge:metis-file:${event.sessionId}`,
        },
      )
      if (mirrored && this.options.eventBus) {
        const work = resolved.kernel.getWork(resolved.workId)
        this.options.eventBus.publish({
          kind: 'work_upserted',
          workId: resolved.workId,
          runId: mirrored.runId,
          sessionId: event.sessionId,
          projectKey: work?.projectKey ?? null,
          ...(work ? { work } : {}),
          payload: {
            reason: 'artifact_mirrored',
            artifactId: mirrored.id,
            artifactKind: mirrored.kind,
            sourceRef: mirrored.sourceRef,
          },
        })
      }
    } catch {
      // Best-effort bridge mirroring; never disrupt file store writes.
    }
  }

  /**
   * Idempotently mirror one session artifact into the Work ledger `artifacts` table.
   * Returns the existing or newly created `Artifact` record (`null` only if Work missing).
   */
  mirrorSingleArtifact(
    kernel: WorkKernel,
    sessionId: string,
    workId: WorkId,
    sessionArtifact: MetisSessionArtifact,
    rawBytes: Buffer | Uint8Array,
    opts: MirrorSessionArtifactToWorkOptions = {},
  ): Artifact | null {
    const work = kernel.getWork(workId)
    if (!work) return null

    const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes)
    const contentHash = sha256Hex(bytes)
    const sourceRef = `metis-file:${sessionId}:${sessionArtifact.id}`

    const exactMatch = kernel.findArtifactBySourceRefAndHash(workId, sourceRef, contentHash)
    if (exactMatch) {
      return exactMatch
    }

    // Deduplicate dual-write mirroring when `work_signal(report_artifact)` already persisted
    // the exact same contentHash into Work CAS (`metis://work/...`) before mirroring into
    // `MetisFileArtifactStore` (without conflating distinct `metis-file:` session artifacts
    // that happen to share identical bytes across stages).
    const existingFreshSameHash = kernel
      .listArtifacts({ workId, freshness: 'fresh', limit: 200 })
      .find(
        (art) =>
          art.contentHash === contentHash &&
          typeof art.sourceRef === 'string' &&
          art.sourceRef.startsWith('metis://work/'),
      )
    if (existingFreshSameHash) {
      return existingFreshSameHash
    }

    const stage: WorkStatus =
      opts.stage !== undefined && opts.stage !== null && isMainlineWorkStatus(opts.stage)
        ? opts.stage
        : kernel.resolveWorkMainlineStage(work)
    const originRoleId =
      opts.originRoleId ?? sessionArtifact.originRoleId ?? null
    const binary = isBinaryMimeOrKind(sessionArtifact.kind, sessionArtifact.mimeType)
    const encoding: ArtifactEncoding = binary ? 'binary' : 'utf8'
    const originArchetype = this.options.resolveRoleArchetype?.(originRoleId) ?? null
    const workKind = mapSessionArtifactToWorkKind(sessionArtifact, originRoleId, originArchetype)
    const title =
      sessionArtifact.title?.trim() ||
      sessionArtifact.name?.trim() ||
      sessionArtifact.relativePath
    const l1Summary =
      sessionArtifact.summary?.trim() ||
      `${title} (${sessionArtifact.mimeType}, ${bytes.byteLength} B)`

    return kernel.recordArtifact({
      workId,
      runId: opts.runId ?? null,
      kind: workKind,
      title,
      content: binary ? new Uint8Array(bytes) : bytes.toString('utf8'),
      l1Summary,
      l2Detail: {
        sessionId,
        sessionArtifactId: sessionArtifact.id,
        relativePath: sessionArtifact.relativePath,
        mimeType: sessionArtifact.mimeType,
        byteLength: bytes.byteLength,
        ...(sessionArtifact.originChildSessionId
          ? { originChildSessionId: sessionArtifact.originChildSessionId }
          : {}),
        ...(originRoleId ? { originRoleId } : {}),
      },
      stage,
      originRoleId,
      mimeType: sessionArtifact.mimeType,
      byteLength: bytes.byteLength,
      encoding,
      sourceRef,
      actor: opts.actor ?? `bridge:metis-file:${sessionId}`,
    })
  }

  /**
   * Lazily mirror all artifacts currently stored for `sessionId` in `MetisFileArtifactStore`
   * into `workId` (idempotent by `(sourceRef, contentHash)`).
   */
  async syncSessionArtifactsToWork(
    kernel: WorkKernel,
    sessionId: string,
    workId: WorkId,
    opts: MirrorSessionArtifactToWorkOptions = {},
  ): Promise<readonly Artifact[]> {
    const store = this.options.fileArtifactStore
    if (!store) return []
    const items = await store.listArtifacts(sessionId).catch(() => [])
    if (items.length === 0) return []

    const results: Artifact[] = []
    for (const item of items) {
      const read = await store
        .readArtifact(sessionId, { artifactId: item.id })
        .catch(() => null)
      if (!read) continue
      const bytes =
        read.encoding === 'base64'
          ? Buffer.from(read.content, 'base64')
          : Buffer.from(read.content, 'utf8')
      const mirrored = this.mirrorSingleArtifact(kernel, sessionId, workId, item, bytes, opts)
      if (mirrored) results.push(mirrored)
    }
    return results
  }

  /**
   * Harvest workspace Git diff stats (`diff` artifact) and verification proof summaries
   * (`proof` artifact) upon execute run completion.
   */
  async harvestRunCompletionArtifacts(
    input: HarvestRunCompletionArtifactsInput,
  ): Promise<HarvestRunCompletionArtifactsResult> {
    const { kernel, workId, runId } = input
    const work = kernel.getWork(workId)
    if (!work) {
      return { diffArtifact: null, proofArtifact: null }
    }
    const stage: WorkStatus =
      input.stage !== undefined && input.stage !== null && isMainlineWorkStatus(input.stage)
        ? input.stage
        : kernel.resolveWorkMainlineStage(work)
    const actor = input.actor ?? 'system:artifact_bridge'
    const existing = kernel.listArtifacts({ workId, limit: 200 })

    let diffArtifact: Artifact | null = null
    if (input.checkoutPath && input.checkoutPath.trim().length > 0) {
      let attributedPaths: readonly string[] | undefined
      let verifiedPaths: readonly string[] | undefined
      let attributionSource: 'verified_execution' | 'declared_brief_fallback' | undefined
      let skipDiffHarvest = false

      if (input.isolationKind === 'none' && !this.options.runGitDiff) {
        const captureFn = this.options.captureInPlaceBaseline ?? captureInPlaceGitBaseline
        const currentSnapshot =
          input.currentSnapshot !== undefined
            ? input.currentSnapshot
            : await captureFn(input.checkoutPath).catch(() => null)
        if (!currentSnapshot) {
          // Fail closed on `in_place` checkouts: NEVER fall through to an unfiltered
          // repo-wide `git diff HEAD` when `git status` fails/times out, otherwise unrelated
          // human edits would be laundered into `diff.l2Detail.cohorts` -> Tier 0 `ownPaths`.
          skipDiffHarvest = true
        } else {
          const currentDirtyKeys = new Set(Object.keys(currentSnapshot.dirtyFingerprints))
          const touchedInDirty = new Set<string>()
          if (input.touchedPaths) {
            for (const p of input.touchedPaths) {
              const norm = p.trim().replace(/\\/g, '/').replace(/^\.\//, '')
              if (currentDirtyKeys.has(norm)) {
                touchedInDirty.add(norm)
              }
            }
          }

          // Collect explicitly declared paths from fresh non-review work artifacts
          // (e.g. `delivery_brief_v1` reported via `work_signal(report_artifact)`).
          const declaredInDirty = new Set<string>()
          for (const art of existing) {
            if (art.freshness !== 'fresh' || art.kind === 'review') continue
            if (
              typeof art.sourceRef === 'string' &&
              (art.sourceRef.startsWith('git-diff:') || art.sourceRef.startsWith('run-proof:'))
            ) {
              continue
            }
            for (const p of extractAttributedPathsFromArtifactL2(art.l2Detail)) {
              if (currentDirtyKeys.has(p)) {
                declaredInDirty.add(p)
              }
            }
          }

          // Tier 0 Hard Lock A: STRICT explicit provenance whitelist ONLY!
          // Never sweep undeclared working-tree delta paths into the harvested review diff.
          // Persist tool-verified paths separately from brief-declared paths so Hard Lock D2
          // cannot be bypassed by mixing verified + unverified paths under a blind peer.
          verifiedPaths = [...touchedInDirty].sort()
          const whitelist = new Set<string>([...touchedInDirty, ...declaredInDirty])
          attributedPaths = [...whitelist].sort()

          if (touchedInDirty.size > 0) {
            attributionSource = 'verified_execution'
          } else if (declaredInDirty.size > 0) {
            attributionSource = 'declared_brief_fallback'
          }

          if (attributedPaths.length === 0) {
            skipDiffHarvest = true
            let hasNewDeltaSinceBaseline = !input.baselineSnapshot
            if (input.baselineSnapshot) {
              const baselineFp = input.baselineSnapshot.dirtyFingerprints
              for (const [relPath, fp] of Object.entries(currentSnapshot.dirtyFingerprints)) {
                if (baselineFp[relPath] !== fp) {
                  hasNewDeltaSinceBaseline = true
                  break
                }
              }
            }
            if (
              input.hasConcurrentInPlacePeer === true &&
              currentDirtyKeys.size > 0 &&
              hasNewDeltaSinceBaseline
            ) {
              kernel.appendEvent({
                workId,
                runId,
                actor,
                type: 'artifact.diff_skipped_shared_dirty_tree',
                payload: {
                  reason: 'concurrent_in_place_peer_without_attributed_paths',
                  dirtyCount: currentDirtyKeys.size,
                },
              })
            }
          }
        }
      }

      if (!skipDiffHarvest) {
        const diffData = this.options.runGitDiff
          ? await this.options.runGitDiff(input.checkoutPath, attributedPaths).catch(() => null)
          : input.isolationKind === 'git_worktree' &&
              typeof input.baseRef === 'string' &&
              input.baseRef.trim().length > 0
            ? await collectMergeBaseDiff(
                input.checkoutPath,
                input.baseRef.trim(),
                attributedPaths,
              ).catch(() => null)
            : await defaultCollectGitDiff(input.checkoutPath, attributedPaths).catch(() => null)
        if (diffData && (diffData.filesChanged > 0 || diffData.unifiedDiff.trim().length > 0)) {
          const diffContent = [
            diffData.stat ? `# Diff Stat\n${diffData.stat}` : '',
            diffData.unifiedDiff ? `\n# Unified Diff\n${diffData.unifiedDiff}` : '',
          ]
            .filter(Boolean)
            .join('\n')
          const contentHash = sha256Hex(diffContent)
          const sourceRef = `git-diff:${runId}`
          const reworkCutoffTs = resolveCurrentRoundReworkCutoff(kernel, workId, stage)
          const latestReviewTsForDiff = existing.reduce<string | null>(
            (maxTs, a) => (a.kind === 'review' && (!maxTs || a.createdAt > maxTs) ? a.createdAt : maxTs),
            null,
          )
          const declaredBrief = findLatestAgentDeclaredDeliveryBrief(existing)
          const observedProofs: ObservedToolProofEntry[] = [
            ...collectHistoricalStageToolProofs(existing, stage, {
              reworkCutoffTs,
              currentRunId: runId,
            }),
            ...(input.toolProofs ?? []),
          ]
          const crossChecked = crossCheckDeliveryVerificationsAgainstToolProofs(
            declaredBrief?.verifications ?? [],
            observedProofs,
          )
          const combinedAlerts = Array.from(
            new Set([
              ...(declaredBrief?.algedonicAlerts ?? []),
              ...crossChecked.algedonicAlerts,
            ]),
          )
          const dup = existing.find((a) => {
            if (a.kind !== 'diff') return false
            if (a.sourceRef === sourceRef) return true
            if (a.contentHash !== contentHash) return false
            if (latestReviewTsForDiff && a.createdAt <= latestReviewTsForDiff) return false
            if (reworkCutoffTs && a.createdAt <= reworkCutoffTs) return false
            // Do not reuse a prior diff artifact whose verification status changed (e.g.
            // previously flagged unverifiedClaim=true, now verified after re-running CI).
            const prevVerifs = Array.isArray(a.l2Detail.verifications) ? a.l2Detail.verifications : []
            if (JSON.stringify(prevVerifs) !== JSON.stringify(crossChecked.verifications)) {
              return false
            }
            return true
          })
          if (dup) {
            diffArtifact = dup
          } else {
            const l1Summary = normalizeWorkL1Summary(
              `变更 ${diffData.filesChanged} 个文件 (+${diffData.insertions}/-${diffData.deletions})`,
              100,
            )
            const diffDataChangedPaths =
              'changedPaths' in diffData && Array.isArray(diffData.changedPaths)
                ? diffData.changedPaths
                : undefined
            const diffPaths = extractPathsFromDiffSummary(
              attributedPaths,
              diffDataChangedPaths,
              diffData.statusShort,
              diffData.stat,
            )
            const synthesizedCohorts = synthesizeDeliveryBriefCohorts(diffPaths)
            const cohorts = mergeDeclaredMetadataIntoDiffCohorts(
              synthesizedCohorts,
              declaredBrief?.cohorts,
            )
            diffArtifact = kernel.recordArtifact({
              workId,
              runId,
              kind: 'diff',
              title: `代码变更摘要 (${diffData.filesChanged} 文件)`,
              content: diffContent,
              l1Summary,
              l2Detail: {
                envelopeKind: 'delivery_brief_v2',
                filesChanged: diffData.filesChanged,
                insertions: diffData.insertions,
                deletions: diffData.deletions,
                ...(declaredBrief?.mermaidDiagram ? { mermaidDiagram: declaredBrief.mermaidDiagram } : {}),
                ...(combinedAlerts.length > 0 ? { algedonicAlerts: combinedAlerts } : {}),
                cohorts,
                verifications: crossChecked.verifications,
                ...(declaredBrief?.deviations && declaredBrief.deviations.length > 0
                  ? { deviations: declaredBrief.deviations }
                  : {}),
                ...(declaredBrief?.residualRisks && declaredBrief.residualRisks.length > 0
                  ? { residualRisks: declaredBrief.residualRisks }
                  : {}),
                ...(declaredBrief?.commitDraft ? { commitDraft: declaredBrief.commitDraft } : {}),
                stat: diffData.stat,
                statusShort: diffData.statusShort,
                ...(attributedPaths ? { attributedPaths } : {}),
                ...(verifiedPaths !== undefined ? { verifiedPaths } : {}),
                ...(attributionSource ? { attributionSource } : {}),
              },
              stage,
              originRoleId: input.originRoleId ?? null,
              mimeType: 'text/x-diff',
              encoding: 'utf8',
              sourceRef,
              actor,
            })
          }
        }
      }
    }

    let proofArtifact: Artifact | null = null
    // Only harvest real verification proofs from host-observed tool/command execution events —
    // NEVER synthesize passing proofs from untrusted free-form assistant prose!
    const reworkCutoffTsForProof = resolveCurrentRoundReworkCutoff(kernel, workId, stage)
    const combinedProofs = [...(input.toolProofs ?? [])]
    if (combinedProofs.length > 0) {
      const dedupedProofs = collapseLatestObservedToolProofs(combinedProofs)
      const proofContent = dedupedProofs
        .map((p) => `- [${p.status.toUpperCase()}] ${p.label}: ${p.summary}`)
        .join('\n')
      const contentHash = sha256Hex(proofContent)
      const sourceRef = `run-proof:${runId}`
      const latestReviewTsForDup = existing.reduce<string | null>(
        (maxTs, a) => (a.kind === 'review' && (!maxTs || a.createdAt > maxTs) ? a.createdAt : maxTs),
        null,
      )
      const declaredBrief = !diffArtifact ? findLatestAgentDeclaredDeliveryBrief(existing) : null
      const crossChecked = declaredBrief
        ? crossCheckDeliveryVerificationsAgainstToolProofs(
            declaredBrief.verifications,
            [
              ...collectHistoricalStageToolProofs(existing, stage, {
                reworkCutoffTs: reworkCutoffTsForProof,
                currentRunId: runId,
              }),
              ...dedupedProofs,
            ],
          )
        : null
      const mergedAlerts = crossChecked
        ? Array.from(
            new Set([
              ...(declaredBrief?.algedonicAlerts ?? []),
              ...crossChecked.algedonicAlerts,
            ]),
          )
        : []
      const includeDeliveryBriefOnProof =
        Boolean(declaredBrief && crossChecked) &&
        ((crossChecked?.verifications.length ?? 0) > 0 || mergedAlerts.length > 0)
      const dup = existing.find((a) => {
        if (a.kind !== 'proof') return false
        if (a.sourceRef === sourceRef) return true
        if (a.contentHash !== contentHash) return false
        if (latestReviewTsForDup && a.createdAt <= latestReviewTsForDup) return false
        if (reworkCutoffTsForProof && a.createdAt <= reworkCutoffTsForProof) return false
        if (includeDeliveryBriefOnProof && crossChecked) {
          const prevVerifs = Array.isArray(a.l2Detail.verifications) ? a.l2Detail.verifications : []
          if (JSON.stringify(prevVerifs) !== JSON.stringify(crossChecked.verifications)) {
            return false
          }
          const prevAlerts = Array.isArray(a.l2Detail.algedonicAlerts)
            ? a.l2Detail.algedonicAlerts
            : []
          if (JSON.stringify(prevAlerts) !== JSON.stringify(mergedAlerts)) {
            return false
          }
        }
        return true
      })
      if (dup) {
        proofArtifact = dup
      } else {
        const passedCount = dedupedProofs.filter((p) => p.status === 'passed').length
        const failedCount = dedupedProofs.filter((p) => p.status === 'failed').length
        proofArtifact = kernel.recordArtifact({
          workId,
          runId,
          kind: 'proof',
          title: `验证证据 (${passedCount}/${dedupedProofs.length} 通过)`,
          content: proofContent,
          l1Summary: normalizeWorkL1Summary(
            failedCount > 0
              ? `验证完成：${passedCount} 通过，${failedCount} 失败`
              : `验证通过：${dedupedProofs.map((p) => p.label).join(', ')}`,
            100,
          ),
          l2Detail: {
            testProofs: dedupedProofs,
            passedCount,
            failedCount,
            ...(includeDeliveryBriefOnProof && declaredBrief && crossChecked
              ? {
                  envelopeKind: 'delivery_brief_v2',
                  filesChanged: declaredBrief.filesChanged,
                  insertions: declaredBrief.insertions,
                  deletions: declaredBrief.deletions,
                  cohorts: declaredBrief.cohorts,
                  verifications: crossChecked.verifications,
                  ...(mergedAlerts.length > 0 ? { algedonicAlerts: mergedAlerts } : {}),
                  ...(declaredBrief.deviations ? { deviations: declaredBrief.deviations } : {}),
                  ...(declaredBrief.residualRisks
                    ? { residualRisks: declaredBrief.residualRisks }
                    : {}),
                  ...(declaredBrief.commitDraft ? { commitDraft: declaredBrief.commitDraft } : {}),
                }
              : {}),
          },
          stage,
          originRoleId: input.originRoleId ?? null,
          mimeType: 'text/markdown',
          encoding: 'utf8',
          sourceRef,
          actor,
        })
      }
    } else if (!diffArtifact) {
      const declaredBrief = findLatestAgentDeclaredDeliveryBrief(existing)
      if (declaredBrief && declaredBrief.verifications.length > 0) {
        const observedProofs = collectHistoricalStageToolProofs(existing, stage, {
          reworkCutoffTs: reworkCutoffTsForProof,
          currentRunId: runId,
        })
        const crossChecked = crossCheckDeliveryVerificationsAgainstToolProofs(
          declaredBrief.verifications,
          observedProofs,
        )
        if (crossChecked.unverifiedCount > 0) {
          const mergedAlerts = Array.from(
            new Set([...(declaredBrief.algedonicAlerts ?? []), ...crossChecked.algedonicAlerts]),
          )
          const alertContent = mergedAlerts.map((a) => `- ${a}`).join('\n')
          const sourceRef = `run-proof:${runId}`
          const dup = existing.find((a) => a.kind === 'proof' && a.sourceRef === sourceRef)
          proofArtifact =
            dup ??
            kernel.recordArtifact({
              workId,
              runId,
              kind: 'proof',
              title: `验证实证核验告警 (${crossChecked.unverifiedCount} 项未观测)`,
              content: alertContent,
              l1Summary: normalizeWorkL1Summary(
                `未观测到 ${crossChecked.unverifiedCount} 项申报验证命令的真实通过回执`,
                100,
              ),
              l2Detail: {
                envelopeKind: 'delivery_brief_v2',
                filesChanged: declaredBrief.filesChanged,
                insertions: declaredBrief.insertions,
                deletions: declaredBrief.deletions,
                cohorts: declaredBrief.cohorts,
                verifications: crossChecked.verifications,
                algedonicAlerts: mergedAlerts,
                ...(declaredBrief.deviations ? { deviations: declaredBrief.deviations } : {}),
                ...(declaredBrief.residualRisks
                  ? { residualRisks: declaredBrief.residualRisks }
                  : {}),
                ...(declaredBrief.commitDraft ? { commitDraft: declaredBrief.commitDraft } : {}),
              },
              stage,
              originRoleId: input.originRoleId ?? null,
              mimeType: 'text/markdown',
              encoding: 'utf8',
              sourceRef,
              actor,
            })
        }
      }
    }

    return { diffArtifact, proofArtifact }
  }
}
