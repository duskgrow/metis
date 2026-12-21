import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  ReviewPublishOpts,
  ReviewRef,
  ReviewSyncResult,
  WorkspaceAcquireOpts,
  WorkspaceDiff,
  WorkspaceHandle,
  WorkspacePort,
  WorkspaceSnapshot,
} from '../ports/index.ts'
import {
  type Clock,
  createNodeProcessRunner,
  createSystemClock,
  type IdGen,
  type ProcessRunner,
  WorkKernelError,
  type WorkspaceDriverKind,
} from '../types.ts'

const MAX_SYMLINK_HOPS = 40
const GIT_REVSPEC_FORBIDDEN_RE = /[\s\x00-\x1f\x7f]/

export function canonicalizePathWithAncestors(targetPath: string, hops = 0): string {
  if (hops > MAX_SYMLINK_HOPS) {
    throw new WorkKernelError(
      'ERR_WORKSPACE_PATH_ESCAPE',
      `Too many symbolic link hops while resolving "${targetPath}"`,
      { targetPath },
    )
  }

  const abs = resolve(targetPath)
  const trailingSegments: string[] = []
  let cursor = abs

  while (true) {
    let lst
    try {
      lst = lstatSync(cursor)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ELOOP') {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          `Symbolic link loop detected while resolving "${targetPath}"`,
          { targetPath },
        )
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = dirname(cursor)
        if (parent === cursor) {
          return abs
        }
        trailingSegments.push(basename(cursor))
        cursor = parent
        continue
      }
      throw error
    }

    if (existsSync(cursor)) {
      let realAncestor: string
      try {
        realAncestor = realpathSync(cursor)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ELOOP') {
          throw new WorkKernelError(
            'ERR_WORKSPACE_PATH_ESCAPE',
            `Symbolic link loop detected while resolving "${targetPath}"`,
            { targetPath },
          )
        }
        throw error
      }
      return trailingSegments.length > 0
        ? join(realAncestor, ...trailingSegments.reverse())
        : realAncestor
    }

    if (lst.isSymbolicLink()) {
      // Dangling symlink: resolve its target relative to parent directory and re-canonicalize
      const linkTarget = readlinkSync(cursor)
      const resolvedLink = resolve(dirname(cursor), linkTarget)
      const nextTarget =
        trailingSegments.length > 0
          ? join(resolvedLink, ...trailingSegments.reverse())
          : resolvedLink
      return canonicalizePathWithAncestors(nextTarget, hops + 1)
    }

    const parent = dirname(cursor)
    if (parent === cursor) {
      return abs
    }
    trailingSegments.push(basename(cursor))
    cursor = parent
  }
}

export function assertPathWithinRoot(rootPath: string, candidatePath: string): string {
  if (rootPath.includes('\0') || candidatePath.includes('\0')) {
    throw new WorkKernelError(
      'ERR_WORKSPACE_PATH_ESCAPE',
      `Path contains NUL byte and is rejected`,
      { rootPath, candidatePath },
    )
  }

  const canonicalRoot = canonicalizePathWithAncestors(rootPath)
  const resolvedCandidate = resolve(canonicalRoot, candidatePath)
  const finalResolved = canonicalizePathWithAncestors(resolvedCandidate)

  const rel = relative(canonicalRoot, finalResolved)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new WorkKernelError(
      'ERR_WORKSPACE_PATH_ESCAPE',
      `Path "${candidatePath}" escapes workspace root "${canonicalRoot}"`,
      { rootPath: canonicalRoot, candidatePath, resolvedPath: finalResolved },
    )
  }
  return finalResolved
}

function validateGitRevSpec(snap: string, label: string): string {
  if (
    typeof snap !== 'string' ||
    snap.length === 0 ||
    snap.startsWith('-') ||
    GIT_REVSPEC_FORBIDDEN_RE.test(snap) ||
    snap.includes('..') ||
    snap.includes('\\') ||
    snap.includes(':') ||
    snap.includes('@{')
  ) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Invalid git revspec for ${label}: "${snap}"`,
      { label, snap },
    )
  }
  return snap
}

function assertExistingDirectory(rootPath: string, driver: WorkspaceDriverKind): string {
  const resolved = resolve(rootPath)
  if (!existsSync(resolved)) {
    throw new WorkKernelError(
      'ERR_WORKSPACE_INVALID',
      `Workspace path does not exist for driver '${driver}': ${resolved}`,
      { driver, rootPath: resolved },
    )
  }
  const stat = statSync(resolved)
  if (!stat.isDirectory()) {
    throw new WorkKernelError(
      'ERR_WORKSPACE_INVALID',
      `Workspace path is not a directory for driver '${driver}': ${resolved}`,
      { driver, rootPath: resolved },
    )
  }
  return realpathSync(resolved)
}

function digestDirectoryShallow(rootPath: string): { treeHash: string; fileCount: number } {
  const hash = createHash('sha256')
  let fileCount = 0
  const entries = readdirSync(rootPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === '.svn' || entry.name === 'node_modules') continue
    const full = join(rootPath, entry.name)
    try {
      const st = statSync(full)
      hash.update(`${entry.name}:${entry.isDirectory() ? 'd' : 'f'}:${st.size}:${Math.trunc(st.mtimeMs)}\n`)
      if (entry.isFile()) fileCount += 1
    } catch {
      // Skip transient or unreadable entries
    }
  }
  return { treeHash: hash.digest('hex'), fileCount }
}

// ============================================================================
// 1. NullWorkspaceDriver (zero-workspace shaping / learning / life flows)
// ============================================================================

export class NullWorkspaceDriver implements WorkspacePort {
  readonly driver: WorkspaceDriverKind = 'null'
  private readonly clock: Clock
  private readonly idGen: IdGen

  constructor(deps: { readonly clock?: Clock; readonly idGen: IdGen }) {
    this.clock = deps.clock ?? createSystemClock()
    this.idGen = deps.idGen
  }

  async acquire(opts: WorkspaceAcquireOpts): Promise<WorkspaceHandle> {
    return {
      mountId: opts.mountId,
      driver: 'null',
      rootPath: '',
      workPath: '',
      baseSnapId: 'null:0',
      isolated: false,
      metadata: { mode: 'zero_workspace' },
    }
  }

  async snapshot(handle: WorkspaceHandle, label: string): Promise<WorkspaceSnapshot> {
    return {
      snapId: this.idGen.next('snp'),
      mountId: handle.mountId,
      label,
      engine: 'null',
      treeHash: '0'.repeat(64),
      parentSnapId: handle.baseSnapId,
      fileCount: 0,
      createdAt: this.clock.nowIso(),
    }
  }

  async diff(_handle: WorkspaceHandle, fromSnap: string, toSnap: string): Promise<WorkspaceDiff> {
    return {
      fromSnapId: fromSnap,
      toSnapId: toSnap,
      stats: { filesChanged: 0, insertions: 0, deletions: 0 },
      files: [],
      unifiedDiff: '',
    }
  }

  async publishReview(_handle: WorkspaceHandle, _opts: ReviewPublishOpts): Promise<ReviewRef> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'NullWorkspaceDriver does not support publishReview',
    )
  }

  async syncReview(_handle: WorkspaceHandle, _reviewRef: ReviewRef): Promise<ReviewSyncResult> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'NullWorkspaceDriver does not support syncReview',
    )
  }

  async apply(_handle: WorkspaceHandle, _snap: string): Promise<{ readonly appliedFiles: readonly string[] }> {
    return { appliedFiles: [] }
  }

  async rollback(
    _handle: WorkspaceHandle,
    _snap: string,
  ): Promise<{ readonly restoredFiles: readonly string[]; readonly removedFiles: readonly string[] }> {
    return { restoredFiles: [], removedFiles: [] }
  }
}

// ============================================================================
// 2. FolderWorkspaceDriver (plain folder delayed mount, zero pollution)
// ============================================================================

export class FolderWorkspaceDriver implements WorkspacePort {
  readonly driver: WorkspaceDriverKind = 'folder'
  private readonly clock: Clock
  private readonly idGen: IdGen

  constructor(deps: { readonly clock?: Clock; readonly idGen: IdGen }) {
    this.clock = deps.clock ?? createSystemClock()
    this.idGen = deps.idGen
  }

  async acquire(opts: WorkspaceAcquireOpts): Promise<WorkspaceHandle> {
    const canonicalRoot = assertExistingDirectory(opts.rootPath, 'folder')
    const { treeHash, fileCount } = digestDirectoryShallow(canonicalRoot)
    return {
      mountId: opts.mountId,
      driver: 'folder',
      rootPath: canonicalRoot,
      workPath: canonicalRoot,
      baseSnapId: `folder:${treeHash.slice(0, 12)}`,
      isolated: false,
      metadata: { fileCount, treeHash },
    }
  }

  async snapshot(handle: WorkspaceHandle, label: string): Promise<WorkspaceSnapshot> {
    const canonicalRoot = assertExistingDirectory(handle.rootPath, 'folder')
    const { treeHash, fileCount } = digestDirectoryShallow(canonicalRoot)
    return {
      snapId: this.idGen.next('snp'),
      mountId: handle.mountId,
      label,
      engine: 'folder_stat',
      treeHash,
      parentSnapId: handle.baseSnapId,
      fileCount,
      createdAt: this.clock.nowIso(),
    }
  }

  async diff(_handle: WorkspaceHandle, fromSnap: string, toSnap: string): Promise<WorkspaceDiff> {
    return {
      fromSnapId: fromSnap,
      toSnapId: toSnap,
      stats: { filesChanged: 0, insertions: 0, deletions: 0 },
      files: [],
      unifiedDiff: '',
    }
  }

  async publishReview(_handle: WorkspaceHandle, _opts: ReviewPublishOpts): Promise<ReviewRef> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'FolderWorkspaceDriver does not support publishReview',
    )
  }

  async syncReview(_handle: WorkspaceHandle, _reviewRef: ReviewRef): Promise<ReviewSyncResult> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'FolderWorkspaceDriver does not support syncReview',
    )
  }

  async apply(_handle: WorkspaceHandle, _snap: string): Promise<{ readonly appliedFiles: readonly string[] }> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'FolderWorkspaceDriver does not support apply',
    )
  }

  async rollback(
    _handle: WorkspaceHandle,
    _snap: string,
  ): Promise<{ readonly restoredFiles: readonly string[]; readonly removedFiles: readonly string[] }> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'FolderWorkspaceDriver does not support rollback',
    )
  }
}

// ============================================================================
// 3. GitMountDriver (thin Phase 1 Git metadata mount — no shadow engine)
// ============================================================================

interface GitMetadata {
  readonly branch: string
  readonly head: string
  readonly isWorktree: boolean
}

function readGitHeadFallback(gitMarkerPath: string): GitMetadata {
  const st = statSync(gitMarkerPath)
  const isWorktree = st.isFile()
  let gitDir = gitMarkerPath
  if (isWorktree) {
    const content = readFileSync(gitMarkerPath, 'utf8').trim()
    const match = /^gitdir:\s*(.+)$/.exec(content)
    if (match?.[1]) {
      gitDir = resolve(gitMarkerPath, '..', match[1].trim())
    }
  }

  const headFile = assertPathWithinRoot(gitDir, 'HEAD')
  if (!existsSync(headFile)) {
    return { branch: 'unknown', head: 'unborn', isWorktree }
  }
  const headRaw = readFileSync(headFile, 'utf8').trim()
  const refMatch = /^ref:\s+(.+)$/.exec(headRaw)
  if (refMatch?.[1]) {
    const refTarget = refMatch[1].trim()
    if (
      refTarget.length === 0 ||
      /[\x00-\x1f\x7f]/.test(refTarget) ||
      refTarget.includes('\\') ||
      refTarget.includes('..')
    ) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `Invalid git HEAD ref target "${refTarget}"`,
        { gitDir, refTarget },
      )
    }

    const refsRoot = assertPathWithinRoot(gitDir, 'refs')
    const refPath = assertPathWithinRoot(gitDir, refTarget)
    assertPathWithinRoot(refsRoot, refPath)
    if (refPath === refsRoot) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `Invalid git HEAD ref target "${refTarget}"`,
        { gitDir, refTarget },
      )
    }

    const headsPrefix = 'refs/heads/'
    if (refTarget.startsWith(headsPrefix)) {
      const headsRoot = assertPathWithinRoot(refsRoot, 'heads')
      assertPathWithinRoot(headsRoot, refPath)
      if (refPath === headsRoot) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          `Invalid git HEAD ref target "${refTarget}"`,
          { gitDir, refTarget },
        )
      }
      const branch = refTarget.slice(headsPrefix.length)
      const head = existsSync(refPath) ? readFileSync(refPath, 'utf8').trim() : 'unborn'
      return { branch, head, isWorktree }
    }

    const head = existsSync(refPath) ? readFileSync(refPath, 'utf8').trim() : 'unborn'
    return { branch: refTarget, head, isWorktree }
  }
  return { branch: 'HEAD', head: headRaw || 'unborn', isWorktree }
}

export class GitMountDriver implements WorkspacePort {
  readonly driver: WorkspaceDriverKind = 'git'
  private readonly clock: Clock
  private readonly idGen: IdGen
  private readonly runner: ProcessRunner

  constructor(deps: {
    readonly clock?: Clock
    readonly idGen: IdGen
    readonly runner?: ProcessRunner
  }) {
    this.clock = deps.clock ?? createSystemClock()
    this.idGen = deps.idGen
    this.runner = deps.runner ?? createNodeProcessRunner()
  }

  private async inspectGitMetadata(canonicalRoot: string): Promise<GitMetadata> {
    const gitMarker = join(canonicalRoot, '.git')
    if (!existsSync(gitMarker)) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_INVALID',
        `Directory is not a Git repository (missing .git): ${canonicalRoot}`,
        { driver: 'git', rootPath: canonicalRoot },
      )
    }

    const isWorktree = statSync(gitMarker).isFile()
    const [branchRes, headRes] = await Promise.all([
      this.runner.exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: canonicalRoot }),
      this.runner.exec('git', ['rev-parse', 'HEAD'], { cwd: canonicalRoot }),
    ])

    if (branchRes.exitCode === 0 && headRes.exitCode === 0) {
      return {
        branch: branchRes.stdout.trim() || 'HEAD',
        head: headRes.stdout.trim() || 'unborn',
        isWorktree,
      }
    }

    return readGitHeadFallback(gitMarker)
  }

  async acquire(opts: WorkspaceAcquireOpts): Promise<WorkspaceHandle> {
    const canonicalRoot = assertExistingDirectory(opts.rootPath, 'git')
    const meta = await this.inspectGitMetadata(canonicalRoot)
    return {
      mountId: opts.mountId,
      driver: 'git',
      rootPath: canonicalRoot,
      workPath: canonicalRoot,
      baseSnapId: meta.head,
      isolated: Boolean(opts.isolated && meta.isWorktree),
      metadata: {
        branch: meta.branch,
        head: meta.head,
        isWorktree: meta.isWorktree,
      },
    }
  }

  async snapshot(handle: WorkspaceHandle, label: string): Promise<WorkspaceSnapshot> {
    const canonicalRoot = assertExistingDirectory(handle.rootPath, 'git')
    const meta = await this.inspectGitMetadata(canonicalRoot)
    return {
      snapId: this.idGen.next('snp'),
      mountId: handle.mountId,
      label,
      engine: 'git_meta',
      treeHash: meta.head,
      parentSnapId: handle.baseSnapId,
      fileCount: 0,
      createdAt: this.clock.nowIso(),
    }
  }

  async diff(handle: WorkspaceHandle, fromSnap: string, toSnap: string): Promise<WorkspaceDiff> {
    const safeFrom = validateGitRevSpec(fromSnap, 'fromSnap')
    const safeTo = validateGitRevSpec(toSnap, 'toSnap')
    const canonicalRoot = assertExistingDirectory(handle.rootPath, 'git')
    const res = await this.runner.exec(
      'git',
      ['diff', '--unified=3', '--end-of-options', safeFrom, safeTo, '--'],
      {
        cwd: canonicalRoot,
      },
    )
    if (res.exitCode !== 0) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_INVALID',
        `git diff failed for ${safeFrom}..${safeTo}: ${res.stderr.trim()}`,
      )
    }
    return {
      fromSnapId: safeFrom,
      toSnapId: safeTo,
      stats: { filesChanged: 0, insertions: 0, deletions: 0 },
      files: [],
      unifiedDiff: res.stdout,
    }
  }

  async publishReview(_handle: WorkspaceHandle, _opts: ReviewPublishOpts): Promise<ReviewRef> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'GitMountDriver in Phase 1 is metadata-only; publishReview is a Phase 4 extension.',
    )
  }

  async syncReview(_handle: WorkspaceHandle, _reviewRef: ReviewRef): Promise<ReviewSyncResult> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'GitMountDriver in Phase 1 is metadata-only; syncReview is a Phase 4 extension.',
    )
  }

  async apply(_handle: WorkspaceHandle, _snap: string): Promise<{ readonly appliedFiles: readonly string[] }> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'GitMountDriver in Phase 1 is metadata-only; apply is a Phase 4 extension.',
    )
  }

  async rollback(
    _handle: WorkspaceHandle,
    _snap: string,
  ): Promise<{ readonly restoredFiles: readonly string[]; readonly removedFiles: readonly string[] }> {
    throw new WorkKernelError(
      'ERR_WORKSPACE_OP_UNSUPPORTED',
      'GitMountDriver in Phase 1 is metadata-only; rollback is a Phase 4 extension.',
    )
  }
}

export function createBuiltinWorkspaceDrivers(deps: {
  readonly clock?: Clock
  readonly idGen: IdGen
  readonly runner?: ProcessRunner
}): ReadonlyMap<WorkspaceDriverKind, WorkspacePort> {
  const map = new Map<WorkspaceDriverKind, WorkspacePort>()
  map.set('null', new NullWorkspaceDriver(deps))
  map.set('folder', new FolderWorkspaceDriver(deps))
  map.set('git', new GitMountDriver(deps))
  return map
}
