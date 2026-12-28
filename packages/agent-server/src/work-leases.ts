import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { WorkDispatchIsolationMode } from '@metis/protocol'
import {
  type ExecutionLease,
  type LeaseId,
  type RunId,
  type WorkId,
  type WorkKernel,
  WorkKernelError,
  type WorkspaceCapabilities,
  type WorkspaceDriverKind,
  type WorkspaceLeaseAccess,
  type WorkspaceMount,
  canonicalizePathWithAncestors,
} from '@metis/work-core'
import { isValidGitBranchName, resolveDefaultTargetBranch } from './workspace-git.ts'

export interface WorkGitStatusProbeResult {
  readonly isGitRepo: boolean
  readonly repoRoot?: string
  readonly mainRepoRoot?: string
  readonly isWorktree?: boolean
  readonly branch?: string
  readonly headSha?: string
  readonly dirty?: boolean
  readonly dirtyCount?: number
  readonly stagedCount?: number
  readonly unstagedCount?: number
  readonly untrackedCount?: number
  readonly counts?: {
    readonly staged?: number
    readonly unstaged?: number
    readonly untracked?: number
  }
}

export interface WorkLeaseGitServiceLike {
  createWorktree(params: {
    readonly cwd: string
    readonly branchName?: string
    readonly baseRef?: string
    readonly existingBranch?: string
  }): Promise<{
    readonly ok: true
    readonly worktreePath: string
    readonly branch: string
    readonly baseRef?: string
    readonly repoRoot?: string
    readonly mainRepoRoot?: string
  }>
  removeWorktree?(params: {
    readonly worktreePath: string
    readonly cwd?: string
    readonly force?: boolean
    readonly deleteBranch?: boolean
  }): Promise<unknown>
  getWorkspaceGit?(
    cwd: string,
    options?: { readonly mode?: 'head' | 'full'; readonly includeBranches?: boolean },
  ): Promise<WorkGitStatusProbeResult>
}

export interface WorkLeaseCoordinatorOptions {
  readonly workspaceGitService?: WorkLeaseGitServiceLike
  readonly checkGitDirty?: (checkoutPath: string) => Promise<boolean>
}

export interface AcquireWorkLeaseInput {
  readonly kernel: WorkKernel
  readonly workId: WorkId
  readonly mount: WorkspaceMount
  readonly runId?: RunId | null
  readonly access: WorkspaceLeaseAccess
  readonly isolation?: WorkDispatchIsolationMode
  /** Legacy compatibility flag (maps `true` -> `'isolated'`, `false` -> `'in_place'`). */
  readonly createWorktree?: boolean
  readonly branchName?: string
  readonly baseRef?: string
  readonly actor?: string
}

export interface InPlaceGitBaselineSnapshot {
  readonly capturedAtMs: number
  readonly headSha: string | null
  /** workspace-relative POSIX path -> `${porcelainXY}:${sha256_or_stat}` */
  readonly dirtyFingerprints: Readonly<Record<string, string>>
}

const MAX_BASELINE_HASH_FILE_BYTES = 2 * 1024 * 1024
const MAX_BASELINE_HASH_FILES = 250
const MAX_BASELINE_TOTAL_HASH_BYTES = 16 * 1024 * 1024
const MAX_BASELINE_DIRTY_ENTRIES = 2_000
const MAX_LEASE_TOUCHED_PATHS = 500
const MAX_LEASE_RUN_END_FINGERPRINTS = 500

export interface UpdateInPlaceLeaseAttributionPatch {
  readonly addTouchedPaths?: Iterable<string>
  readonly ranShellExec?: boolean
  readonly runEndDirtyFingerprints?: Readonly<Record<string, string>> | null
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeLeaseRelativePath(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (
    !cleaned ||
    cleaned.includes('\0') ||
    cleaned === '.' ||
    cleaned === '..' ||
    cleaned.startsWith('/') ||
    /^[A-Za-z]:\//.test(cleaned)
  ) {
    return null
  }
  const segments = cleaned.split('/')
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    return null
  }
  return cleaned
}

function parseStoredBaselineSnapshot(raw: unknown): InPlaceGitBaselineSnapshot | null {
  if (!isPlainObjectRecord(raw)) return null
  if (!isPlainObjectRecord(raw.dirtyFingerprints)) return null
  const dirtyFingerprints: Record<string, string> = {}
  for (const [key, val] of Object.entries(raw.dirtyFingerprints)) {
    if (typeof val === 'string') {
      const normKey = normalizeLeaseRelativePath(key)
      if (normKey) dirtyFingerprints[normKey] = val
    }
  }
  return {
    capturedAtMs:
      typeof raw.capturedAtMs === 'number' && Number.isFinite(raw.capturedAtMs)
        ? raw.capturedAtMs
        : 0,
    headSha: typeof raw.headSha === 'string' && raw.headSha.trim().length > 0 ? raw.headSha.trim() : null,
    dirtyFingerprints,
  }
}

/**
 * Read the immutable pre-work `initialBaselineSnapshot` from an `in_place` lease
 * (falling back to legacy `baselineSnapshot` for pre-upgrade leases).
 */
export function readInPlaceLeaseInitialBaseline(
  lease: ExecutionLease | null | undefined,
): InPlaceGitBaselineSnapshot | null {
  if (!lease) return null
  return (
    parseStoredBaselineSnapshot(lease.metadata.initialBaselineSnapshot) ??
    parseStoredBaselineSnapshot(lease.metadata.baselineSnapshot)
  )
}

/** Read accumulated workspace-relative touched paths persisted across execute/rework rounds. */
export function readInPlaceLeaseTouchedPaths(
  lease: ExecutionLease | null | undefined,
): readonly string[] {
  if (!lease || !Array.isArray(lease.metadata.touchedPaths)) return []
  const out = new Set<string>()
  for (const entry of lease.metadata.touchedPaths) {
    if (typeof entry !== 'string') continue
    const norm = normalizeLeaseRelativePath(entry)
    if (norm) out.add(norm)
    if (out.size >= MAX_LEASE_TOUCHED_PATHS) break
  }
  return [...out].sort()
}

/** Read whether any shell execution occurred during this `in_place` lease's lifecycle. */
export function readInPlaceLeaseRanShellExec(
  lease: ExecutionLease | null | undefined,
): boolean {
  return Boolean(lease?.metadata.ranShellExec === true)
}

/** Read the dirty-file fingerprint table captured at the end of the latest execute turn. */
export function readInPlaceLeaseRunEndFingerprints(
  lease: ExecutionLease | null | undefined,
): Readonly<Record<string, string>> | null {
  if (!lease || !isPlainObjectRecord(lease.metadata.runEndDirtyFingerprints)) return null
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, val] of Object.entries(lease.metadata.runEndDirtyFingerprints)) {
    if (typeof val !== 'string') continue
    const norm = normalizeLeaseRelativePath(key)
    if (!norm) continue
    out[norm] = val
    count += 1
    if (count >= MAX_LEASE_RUN_END_FINGERPRINTS) break
  }
  return out
}

/**
 * Persist accumulated `touchedPaths`, `ranShellExec`, and latest `runEndDirtyFingerprints`
 * onto an active `in_place` write lease without ever overwriting `initialBaselineSnapshot`.
 */
export function updateInPlaceLeaseAttributionState(
  kernel: WorkKernel,
  leaseId: LeaseId,
  patch: UpdateInPlaceLeaseAttributionPatch,
): ExecutionLease | null {
  const lease = kernel.getLease(leaseId)
  if (!lease || lease.isolationKind !== 'none') return null

  const metaPatch: Record<string, unknown> = {}

  if (patch.addTouchedPaths !== undefined) {
    const merged = new Set<string>(readInPlaceLeaseTouchedPaths(lease))
    for (const rawPath of patch.addTouchedPaths) {
      if (typeof rawPath !== 'string') continue
      const norm = normalizeLeaseRelativePath(rawPath)
      if (norm) merged.add(norm)
      if (merged.size >= MAX_LEASE_TOUCHED_PATHS) break
    }
    metaPatch.touchedPaths = [...merged].sort().slice(0, MAX_LEASE_TOUCHED_PATHS)
  }

  if (patch.ranShellExec === true || lease.metadata.ranShellExec === true) {
    metaPatch.ranShellExec = true
  } else if (patch.ranShellExec === false && lease.metadata.ranShellExec === undefined) {
    metaPatch.ranShellExec = false
  }

  if (patch.runEndDirtyFingerprints !== undefined) {
    if (patch.runEndDirtyFingerprints === null) {
      metaPatch.runEndDirtyFingerprints = null
    } else {
      const bounded: Record<string, string> = {}
      const entries = Object.entries(patch.runEndDirtyFingerprints).sort(([a], [b]) =>
        a.localeCompare(b),
      )
      for (const [key, val] of entries) {
        if (typeof val !== 'string') continue
        const norm = normalizeLeaseRelativePath(key)
        if (!norm) continue
        bounded[norm] = val
        if (Object.keys(bounded).length >= MAX_LEASE_RUN_END_FINGERPRINTS) break
      }
      metaPatch.runEndDirtyFingerprints = bounded
    }
  }

  if (Object.keys(metaPatch).length === 0) return lease
  return kernel.updateLeaseMetadata(leaseId, metaPatch)
}

function execGitTextForBaseline(cwd: string, args: readonly string[]): Promise<string | null> {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        timeout: 8_000,
        maxBuffer: 4 * 1024 * 1024,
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

/**
 * Capture a lightweight Git working-tree baseline snapshot at the start of an
 * `in_place` write run so pre-existing dirty files (e.g. from concurrent Work
 * items) are 100% excluded from attributed Diff artifacts.
 */
export async function captureInPlaceGitBaseline(
  checkoutPath: string,
): Promise<InPlaceGitBaselineSnapshot | null> {
  if (!checkoutPath || !existsSync(checkoutPath) || !existsSync(join(checkoutPath, '.git'))) {
    return null
  }
  const [headRaw, porcelainRaw] = await Promise.all([
    execGitTextForBaseline(checkoutPath, ['rev-parse', 'HEAD']),
    execGitTextForBaseline(checkoutPath, ['status', '--porcelain=v1', '-uall', '-z']),
  ])
  if (porcelainRaw === null) return null

  const headSha = headRaw && headRaw.trim().length > 0 ? headRaw.trim() : null
  const dirtyFingerprints: Record<string, string> = {}
  const tokens = porcelainRaw.split('\0')
  let entryCount = 0
  let hashedFileCount = 0
  let totalHashedBytes = 0

  const recordDirtyPath = (xy: string, relPath: string, renameNote?: string): void => {
    if (entryCount >= MAX_BASELINE_DIRTY_ENTRIES) return
    const normRel = normalizeLeaseRelativePath(relPath)
    if (!normRel || Object.prototype.hasOwnProperty.call(dirtyFingerprints, normRel)) return
    entryCount += 1
    if (renameNote) {
      dirtyFingerprints[normRel] = `${xy}:${renameNote}`
      return
    }
    const fullPath = join(checkoutPath, normRel)
    try {
      const st = lstatSync(fullPath)
      if (st.isFile()) {
        if (
          st.size <= MAX_BASELINE_HASH_FILE_BYTES &&
          hashedFileCount < MAX_BASELINE_HASH_FILES &&
          totalHashedBytes + st.size <= MAX_BASELINE_TOTAL_HASH_BYTES
        ) {
          hashedFileCount += 1
          totalHashedBytes += st.size
          const digest = createHash('sha256').update(readFileSync(fullPath)).digest('hex')
          dirtyFingerprints[normRel] = `${xy}:${digest}`
        } else {
          dirtyFingerprints[normRel] = `${xy}:${st.size}:${Math.trunc(st.mtimeMs)}`
        }
      } else if (st.isSymbolicLink()) {
        dirtyFingerprints[normRel] = `${xy}:symlink`
      } else {
        dirtyFingerprints[normRel] = `${xy}:nonfile`
      }
    } catch {
      dirtyFingerprints[normRel] = `${xy}:missing`
    }
  }

  for (let i = 0; i < tokens.length && entryCount < MAX_BASELINE_DIRTY_ENTRIES; i += 1) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const rawRel = entry.slice(3).replace(/\\/g, '/')
    // For renames/copies (`R`/`C`), porcelain -z emits an extra NUL-terminated source path next.
    let origRel: string | null = null
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const nextTok = (tokens[i + 1] ?? '').replace(/\\/g, '/')
      if (nextTok) origRel = nextTok
      i += 1
    }
    if (rawRel) {
      recordDirtyPath(xy, rawRel)
    }
    if (origRel) {
      recordDirtyPath(xy, origRel, `renamed_to:${rawRel || '?'}`)
    }
  }

  return {
    capturedAtMs: Date.now(),
    headSha,
    dirtyFingerprints,
  }
}

export interface AcquireWorkLeaseResult {
  readonly lease: ExecutionLease
  readonly reused: boolean
  readonly worktreeCreated: boolean
  readonly repoRoot?: string
  readonly baselineSnapshot?: InPlaceGitBaselineSnapshot | null
}

export interface ReleaseWorkLeasesOptions {
  readonly cleanupIfClean?: boolean
  readonly deleteBranch?: boolean
  readonly detachCheckoutSessions?: (
    checkoutPath: string,
    logicalRoot: string,
  ) => Promise<void> | void
  readonly actor?: string
  readonly reason?: string
}

export interface ReleaseWorkLeasesResult {
  readonly releasedLeaseIds: readonly string[]
  readonly cleanedCheckoutPaths: readonly string[]
  readonly retainedDirtyPaths: readonly string[]
}

const NULL_CAPABILITIES: WorkspaceCapabilities = {
  driver: 'null',
  supportsIsolatedCheckout: false,
  isolationKind: 'none',
  supportsBranchRef: false,
  supportsDiff: false,
  supportsPublishReview: false,
  supportsConcurrentWriteLeases: false,
  supportsCheckpointCommit: false,
  supportsIsolatedIntegration: false,
  supportsMergeBaseDiff: false,
}

const FOLDER_CAPABILITIES: WorkspaceCapabilities = {
  driver: 'folder',
  supportsIsolatedCheckout: false,
  isolationKind: 'none',
  supportsBranchRef: false,
  supportsDiff: false,
  supportsPublishReview: false,
  supportsConcurrentWriteLeases: false,
  supportsCheckpointCommit: false,
  supportsIsolatedIntegration: false,
  supportsMergeBaseDiff: false,
}

function defaultGitCapabilities(hasGitService: boolean): WorkspaceCapabilities {
  return {
    driver: 'git',
    supportsIsolatedCheckout: hasGitService,
    isolationKind: hasGitService ? 'git_worktree' : 'none',
    supportsBranchRef: true,
    supportsDiff: true,
    supportsPublishReview: false,
    supportsConcurrentWriteLeases: hasGitService,
    supportsCheckpointCommit: true,
    supportsIsolatedIntegration: hasGitService,
    supportsMergeBaseDiff: true,
  }
}

function normalizePathKey(rawPath: string): string {
  try {
    const canonical = canonicalizePathWithAncestors(rawPath)
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical
  } catch {
    const resolved = resolve(rawPath)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
}

function hasGitMarker(dirPath: string): boolean {
  try {
    return existsSync(join(dirPath, '.git'))
  } catch {
    return false
  }
}

async function execGitStatusPorcelain(checkoutPath: string): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    execFile(
      'git',
      ['status', '--porcelain'],
      {
        cwd: checkoutPath,
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout) => {
        if (err) {
          // Fail safe: if we cannot verify cleanliness, treat as dirty so user work is never lost.
          resolvePromise(true)
          return
        }
        resolvePromise(stdout.trim().length > 0)
      },
    )
  })
}

/**
 * VCS-agnostic host ExecutionLease coordinator.
 *
 * Adapts `WorkspaceGitService` for `git_worktree` isolation while returning
 * `supportsIsolatedCheckout: false` for `'null'` and `'folder'` mounts (no SVN driver).
 *
 * Hard invariants:
 * - `works.workspace_mount_id` stays pinned to the logical repository/folder mount
 *   and is NEVER overwritten by an ephemeral worktree path.
 * - Read-only runs (`planner`, `explorer`, `reviewer`) NEVER spawn redundant worktrees;
 *   they bind `access: 'read_only'` to the Work's live write-lease checkout or logical root.
 * - Write runs reuse an existing live `read_write` lease for the same Work before
 *   provisioning a new isolated checkout.
 * - Clean managed checkouts are removed exclusively through `workspaceGitService.removeWorktree`
 *   (never raw `rmSync`), while dirty checkouts are preserved with an honest audit event.
 */
export class WorkLeaseCoordinator {
  private readonly workspaceGitService?: WorkLeaseGitServiceLike
  private readonly checkGitDirtyImpl?: (checkoutPath: string) => Promise<boolean>

  constructor(options: WorkLeaseCoordinatorOptions = {}) {
    this.workspaceGitService = options.workspaceGitService
    this.checkGitDirtyImpl = options.checkGitDirty
  }

  /** Detect VCS-agnostic workspace capabilities for a logical mount root. */
  detectCapabilities(
    rootPath: string | null | undefined,
    driverHint?: WorkspaceDriverKind,
  ): WorkspaceCapabilities {
    if (!rootPath || rootPath.trim().length === 0 || driverHint === 'null') {
      return NULL_CAPABILITIES
    }
    if (driverHint === 'folder') {
      return FOLDER_CAPABILITIES
    }
    if (driverHint === 'git') {
      return defaultGitCapabilities(true)
    }
    if (driverHint === 'svn_rbt') {
      // Reserved boundary only — SVN is intentionally unsupported in this release.
      return {
        driver: 'svn_rbt',
        supportsIsolatedCheckout: false,
        isolationKind: 'none',
        supportsBranchRef: false,
        supportsDiff: false,
        supportsPublishReview: false,
        supportsConcurrentWriteLeases: false,
        supportsCheckpointCommit: false,
        supportsIsolatedIntegration: false,
        supportsMergeBaseDiff: false,
      }
    }
    return hasGitMarker(rootPath) ? defaultGitCapabilities(true) : FOLDER_CAPABILITIES
  }

  /**
   * Resolve the logical repository/folder root for a workspace cwd so that
   * `works.workspace_mount_id` always points to the stable logical root rather
   * than an ephemeral worktree checkout directory.
   */
  async resolveLogicalWorkspace(cwd: string): Promise<{
    readonly driver: WorkspaceDriverKind
    readonly rootPath: string
    readonly capabilities: WorkspaceCapabilities
  }> {
    const canonicalCwd = canonicalizePathWithAncestors(cwd)
    if (typeof this.workspaceGitService?.getWorkspaceGit === 'function') {
      try {
        const gitInfo = await this.workspaceGitService.getWorkspaceGit(canonicalCwd, {
          mode: 'head',
        })
        if (gitInfo.isGitRepo) {
          const logicalRoot = gitInfo.mainRepoRoot ?? gitInfo.repoRoot ?? canonicalCwd
          const canonicalLogical = canonicalizePathWithAncestors(logicalRoot)
          return {
            driver: 'git',
            rootPath: canonicalLogical,
            capabilities: defaultGitCapabilities(true),
          }
        }
      } catch {
        // Fall through to filesystem detection.
      }
    }

    const isGit = hasGitMarker(canonicalCwd)
    return {
      driver: isGit ? 'git' : 'folder',
      rootPath: canonicalCwd,
      capabilities: isGit ? defaultGitCapabilities(true) : FOLDER_CAPABILITIES,
    }
  }

  /**
   * Upsert and return the logical workspace mount without polluting it with
   * ephemeral worktree paths.
   */
  upsertLogicalMount(
    kernel: WorkKernel,
    logical: { readonly driver: WorkspaceDriverKind; readonly rootPath: string },
  ): WorkspaceMount {
    return kernel.repo.upsertMount({
      driver: logical.driver,
      rootPath: logical.rootPath,
      config: {},
    })
  }

  /**
   * Acquire (or reuse) an `ExecutionLease` for a Work run.
   *
   * - `access === 'read_only'` reuses the checkout path of the Work's active write lease
   *   if present on disk, otherwise uses `mount.rootPath`. Never spawns a worktree.
   * - `access === 'read_write'` reuses an existing live `read_write` lease for the same Work
   *   when available; otherwise creates an isolated `git_worktree` checkout when requested
   *   (`isolation === 'isolated' || (isolation === 'auto' && capabilities.supportsIsolatedCheckout)`).
   */
  async acquireLeaseForRun(input: AcquireWorkLeaseInput): Promise<AcquireWorkLeaseResult> {
    const { kernel, workId, mount, access } = input
    const actor = input.actor ?? 'system:lease'
    const capabilities = this.detectCapabilities(mount.rootPath, mount.driver)

    if (access === 'read_only') {
      const activeWrite = kernel.findActiveWriteLeaseForWork(workId, mount.id)
      const targetCheckoutPath =
        activeWrite &&
        activeWrite.checkoutPath.trim().length > 0 &&
        existsSync(activeWrite.checkoutPath)
          ? activeWrite.checkoutPath
          : mount.rootPath
      const lease = kernel.createLease({
        mountId: mount.id,
        workId,
        runId: input.runId ?? null,
        checkoutPath: targetCheckoutPath,
        isolationKind: 'none',
        access: 'read_only',
        baseRef: activeWrite?.baseRef ?? null,
        refName: activeWrite?.refName ?? null,
        metadata: {
          ...(activeWrite ? { inheritedFromWriteLeaseId: activeWrite.id } : {}),
          mode: activeWrite ? 'read_active_write_checkout' : 'read_logical_root',
        },
        actor,
      })
      return {
        lease,
        reused: Boolean(activeWrite),
        worktreeCreated: false,
        repoRoot: mount.rootPath,
      }
    }

    // Write run: reuse live active write lease for the same Work whenever still intact on disk.
    const existingWrite = kernel.findActiveWriteLeaseForWork(workId, mount.id)
    if (
      existingWrite &&
      existingWrite.checkoutPath.trim().length > 0 &&
      existsSync(existingWrite.checkoutPath)
    ) {
      const wantsIsolated =
        input.isolation === 'isolated' || input.createWorktree === true
      const existingIsIsolated = existingWrite.isolationKind !== 'none'
      if (!wantsIsolated || existingIsIsolated) {
        let reusedLease = existingWrite
        let baselineSnapshot: InPlaceGitBaselineSnapshot | null = null
        if (!existingIsIsolated && mount.driver === 'git') {
          const existingInitial = readInPlaceLeaseInitialBaseline(existingWrite)
          if (existingInitial) {
            baselineSnapshot = existingInitial
            if (!existingWrite.metadata.initialBaselineSnapshot) {
              reusedLease = kernel.updateLeaseMetadata(existingWrite.id, {
                initialBaselineSnapshot: existingInitial,
              })
            }
          } else {
            baselineSnapshot = await captureInPlaceGitBaseline(existingWrite.checkoutPath).catch(
              () => null,
            )
            if (baselineSnapshot) {
              reusedLease = kernel.updateLeaseMetadata(existingWrite.id, {
                initialBaselineSnapshot: baselineSnapshot,
              })
            }
          }
        }
        return {
          lease: reusedLease,
          reused: true,
          worktreeCreated: false,
          repoRoot:
            typeof reusedLease.metadata.repoRoot === 'string'
              ? reusedLease.metadata.repoRoot
              : mount.rootPath,
          ...(baselineSnapshot ? { baselineSnapshot } : {}),
        }
      }
    }

    const effectiveIsolation: WorkDispatchIsolationMode =
      input.isolation ??
      (input.createWorktree === true
        ? 'isolated'
        : input.createWorktree === false
          ? 'in_place'
          : 'in_place')

    const wantsIsolated =
      effectiveIsolation === 'isolated' ||
      (effectiveIsolation === 'auto' &&
        capabilities.supportsIsolatedCheckout &&
        mount.driver === 'git' &&
        Boolean(this.workspaceGitService))

    if (wantsIsolated) {
      if (!capabilities.supportsIsolatedCheckout) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_OP_UNSUPPORTED',
          `Workspace driver '${mount.driver}' does not support isolated checkout leases`,
          { driver: mount.driver, rootPath: mount.rootPath, isolation: effectiveIsolation },
        )
      }
      if (!this.workspaceGitService) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_OP_UNSUPPORTED',
          'Workspace Git service is unavailable to create an isolated worktree lease',
          { driver: mount.driver, rootPath: mount.rootPath },
        )
      }

      const rawBaseRef = input.baseRef?.trim()
      const resolvedMountTarget =
        !rawBaseRef || rawBaseRef === 'HEAD'
          ? await resolveDefaultTargetBranch(mount.rootPath).catch(() => null)
          : null
      const effectiveBaseRef =
        rawBaseRef && rawBaseRef !== 'HEAD' ? rawBaseRef : (resolvedMountTarget ?? undefined)

      const wt = await this.workspaceGitService.createWorktree({
        cwd: mount.rootPath,
        ...(input.branchName ? { branchName: input.branchName } : {}),
        ...(effectiveBaseRef ? { baseRef: effectiveBaseRef } : {}),
      })
      const repoRoot = wt.repoRoot ?? wt.mainRepoRoot ?? mount.rootPath
      const baseCommitSha = await execGitTextForBaseline(wt.worktreePath, ['rev-parse', 'HEAD'])
        .then((res) => (res && /^[0-9a-f]{40}$/i.test(res.trim()) ? res.trim() : null))
        .catch(() => null)
      const targetBranch =
        (effectiveBaseRef && isValidGitBranchName(effectiveBaseRef) ? effectiveBaseRef : null) ??
        (wt.baseRef && isValidGitBranchName(wt.baseRef) ? wt.baseRef : null) ??
        (await resolveDefaultTargetBranch(repoRoot).catch(() => null))
      const persistedBaseRef =
        (wt.baseRef && wt.baseRef !== 'HEAD' ? wt.baseRef : null) ??
        targetBranch ??
        baseCommitSha ??
        null
      let lease: ExecutionLease
      try {
        lease = kernel.store.transaction(() => {
          if (existingWrite) {
            kernel.releaseLease(existingWrite.id, {
              actor,
              metadata: { reason: 'superseded_by_isolated_lease' },
            })
          }
          return kernel.createLease({
            mountId: mount.id,
            workId,
            runId: input.runId ?? null,
            checkoutPath: wt.worktreePath,
            isolationKind: 'git_worktree',
            access: 'read_write',
            baseRef: persistedBaseRef,
            refName: wt.branch ?? null,
            metadata: {
              repoRoot,
              managedWorktree: true,
              isolationRequested: effectiveIsolation,
              ...(targetBranch ? { targetBranch } : {}),
              ...(baseCommitSha ? { baseCommitSha } : {}),
            },
            actor,
          })
        })
      } catch (dbErr) {
        if (this.workspaceGitService.removeWorktree) {
          await this.workspaceGitService
            .removeWorktree({
              worktreePath: wt.worktreePath,
              cwd: repoRoot,
              force: true,
              deleteBranch: true,
            })
            .catch(() => {})
        }
        throw dbErr
      }
      return {
        lease,
        reused: false,
        worktreeCreated: true,
        repoRoot,
      }
    }

    const baselineSnapshot =
      mount.driver === 'git'
        ? await captureInPlaceGitBaseline(mount.rootPath).catch(() => null)
        : null
    const lease = kernel.store.transaction(() => {
      if (existingWrite) {
        kernel.releaseLease(existingWrite.id, {
          actor,
          metadata: { reason: 'superseded_missing_checkout' },
        })
      }
      return kernel.createLease({
        mountId: mount.id,
        workId,
        runId: input.runId ?? null,
        checkoutPath: mount.rootPath,
        isolationKind: 'none',
        access: 'read_write',
        baseRef: null,
        refName: null,
        metadata: {
          mode: 'in_place',
          isolationRequested: effectiveIsolation,
          touchedPaths: [],
          ranShellExec: false,
          runEndDirtyFingerprints: null,
          ...(baselineSnapshot ? { initialBaselineSnapshot: baselineSnapshot } : {}),
        },
        actor,
      })
    })
    return {
      lease,
      reused: false,
      worktreeCreated: false,
      repoRoot: mount.rootPath,
      ...(baselineSnapshot ? { baselineSnapshot } : {}),
    }
  }

  /**
   * Release a newly provisioned lease on synchronous dispatch rollback (force-removes
   * the freshly created worktree that never ran any agent turn).
   */
  async rollbackNewlyCreatedLease(
    kernel: WorkKernel,
    acquired: AcquireWorkLeaseResult,
    actor = 'system:dispatch_rollback',
  ): Promise<void> {
    if (acquired.worktreeCreated && this.workspaceGitService?.removeWorktree) {
      await this.workspaceGitService
        .removeWorktree({
          worktreePath: acquired.lease.checkoutPath,
          ...(acquired.repoRoot ? { cwd: acquired.repoRoot } : {}),
          force: true,
          deleteBranch: true,
        })
        .catch(() => {})
    }
    if (!acquired.reused) {
      try {
        kernel.releaseLease(acquired.lease.id, {
          actor,
          metadata: { reason: 'dispatch_rollback' },
        })
      } catch {
        // Best-effort lease release on rollback.
      }
    }
  }

  /**
   * Check whether a Git checkout directory has uncommitted or untracked changes.
   * Fails safe to `true` (dirty) when cleanliness cannot be verified.
   */
  async isCheckoutDirty(checkoutPath: string): Promise<boolean> {
    if (!existsSync(checkoutPath)) return false
    if (this.checkGitDirtyImpl) {
      return this.checkGitDirtyImpl(checkoutPath)
    }
    if (typeof this.workspaceGitService?.getWorkspaceGit === 'function') {
      try {
        const probe = await this.workspaceGitService.getWorkspaceGit(checkoutPath, {
          mode: 'full',
        })
        if (probe.isGitRepo) {
          if (typeof probe.dirty === 'boolean') return probe.dirty
          if (typeof probe.dirtyCount === 'number' && Number.isFinite(probe.dirtyCount)) {
            return probe.dirtyCount > 0
          }
          if (
            typeof probe.stagedCount === 'number' ||
            typeof probe.unstagedCount === 'number' ||
            typeof probe.untrackedCount === 'number'
          ) {
            return (
              (probe.stagedCount ?? 0) > 0 ||
              (probe.unstagedCount ?? 0) > 0 ||
              (probe.untrackedCount ?? 0) > 0
            )
          }
          if (probe.counts) {
            return (
              (probe.counts.staged ?? 0) > 0 ||
              (probe.counts.unstaged ?? 0) > 0 ||
              (probe.counts.untracked ?? 0) > 0
            )
          }
        }
      } catch {
        // Fall through to direct git status check.
      }
    }
    return execGitStatusPorcelain(checkoutPath)
  }

  /**
   * Release all active leases for `workId` and remove clean managed checkouts.
   *
   * Dirty managed checkouts are NEVER forcibly destroyed: they remain intact on disk
   * and an honest `lease.cleanup_skipped_dirty` event is appended to the Work ledger.
   */
  async releaseWorkLeases(
    kernel: WorkKernel,
    workId: WorkId,
    opts: ReleaseWorkLeasesOptions = {},
  ): Promise<ReleaseWorkLeasesResult> {
    const cleanupIfClean = opts.cleanupIfClean !== false
    const actor = opts.actor ?? 'system:lease'
    const reason = opts.reason ?? 'work_settled'
    const activeLeases = kernel.listLeases({ workId, status: 'active', limit: 100 })
    if (activeLeases.length === 0) {
      return {
        releasedLeaseIds: [],
        cleanedCheckoutPaths: [],
        retainedDirtyPaths: [],
      }
    }

    const allActiveLeases = kernel.listLeases({ status: 'active', limit: 500 })
    const releasedLeaseIds: string[] = []
    const cleanedCheckoutPaths: string[] = []
    const retainedDirtyPaths: string[] = []
    const checkedPaths = new Set<string>()

    for (const lease of activeLeases) {
      const mount = kernel.repo.getMount(lease.mountId)
      const isManagedWorktree =
        lease.isolationKind === 'git_worktree' &&
        lease.checkoutPath.trim().length > 0 &&
        (!mount || normalizePathKey(lease.checkoutPath) !== normalizePathKey(mount.rootPath))

      if (cleanupIfClean && isManagedWorktree) {
        const pathKey = normalizePathKey(lease.checkoutPath)
        if (!checkedPaths.has(pathKey)) {
          checkedPaths.add(pathKey)
          const sharedWithOtherWork = allActiveLeases.some(
            (other) =>
              other.workId !== workId &&
              other.checkoutPath.trim().length > 0 &&
              normalizePathKey(other.checkoutPath) === pathKey,
          )
          if (!sharedWithOtherWork && existsSync(lease.checkoutPath)) {
            const dirty = await this.isCheckoutDirty(lease.checkoutPath)
            if (dirty) {
              retainedDirtyPaths.push(lease.checkoutPath)
              try {
                kernel.appendEvent({
                  workId,
                  runId: lease.runId,
                  actor,
                  type: 'lease.cleanup_skipped_dirty',
                  payload: {
                    leaseId: lease.id,
                    checkoutPath: lease.checkoutPath,
                    reason: 'dirty_checkout_preserved',
                  },
                })
              } catch {
                // Best-effort audit event.
              }
            } else if (this.workspaceGitService?.removeWorktree) {
              const repoRoot =
                typeof lease.metadata.repoRoot === 'string' && lease.metadata.repoRoot.trim()
                  ? lease.metadata.repoRoot
                  : mount?.rootPath
              const logicalRoot = repoRoot ?? mount?.rootPath ?? lease.checkoutPath
              if (typeof opts.detachCheckoutSessions === 'function') {
                try {
                  await opts.detachCheckoutSessions(lease.checkoutPath, logicalRoot)
                } catch {
                  // Best-effort session detach/re-anchor before worktree cleanup.
                }
              }
              try {
                await this.workspaceGitService.removeWorktree({
                  worktreePath: lease.checkoutPath,
                  ...(repoRoot ? { cwd: repoRoot } : {}),
                  force: false,
                  deleteBranch: opts.deleteBranch === true,
                })
                cleanedCheckoutPaths.push(lease.checkoutPath)
                try {
                  kernel.appendEvent({
                    workId,
                    runId: lease.runId,
                    actor,
                    type: 'lease.checkout_cleaned',
                    payload: {
                      leaseId: lease.id,
                      checkoutPath: lease.checkoutPath,
                      deleteBranch: opts.deleteBranch === true,
                    },
                  })
                } catch {
                  // Best-effort audit event.
                }
              } catch {
                retainedDirtyPaths.push(lease.checkoutPath)
                try {
                  kernel.appendEvent({
                    workId,
                    runId: lease.runId,
                    actor,
                    type: 'lease.cleanup_skipped_dirty',
                    payload: {
                      leaseId: lease.id,
                      checkoutPath: lease.checkoutPath,
                      reason: 'remove_worktree_refused',
                    },
                  })
                } catch {
                  // Best-effort audit event.
                }
              }
            }
          }
        }
      }

      try {
        kernel.releaseLease(lease.id, { actor, metadata: { reason } })
        releasedLeaseIds.push(lease.id)
      } catch {
        // Lease may already be released concurrently.
      }
    }

    return {
      releasedLeaseIds,
      cleanedCheckoutPaths,
      retainedDirtyPaths,
    }
  }
}
