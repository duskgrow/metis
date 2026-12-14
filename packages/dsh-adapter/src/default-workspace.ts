import { resolveMetisDefaultWorkspaceDir } from './runtime-env.ts'

export interface DefaultWorkspaceRecordLike {
  readonly id: string
  readonly path: string
  readonly title?: string
}

export interface WorkspaceRegistryLike {
  list?(): readonly DefaultWorkspaceRecordLike[]
  initializeDefault(
    resolveDirectory: () => Promise<string>,
  ): Promise<DefaultWorkspaceRecordLike | undefined>
}

export interface InitializeMetisDefaultWorkspaceResult {
  readonly status: 'initialized' | 'skipped' | 'unavailable'
  readonly defaultDir: string
  readonly workspace?: DefaultWorkspaceRecordLike
}

function extractWorkspaceRegistry(ctx: unknown): WorkspaceRegistryLike | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const candidate =
    typeof (ctx as { get?: unknown }).get === 'function'
      ? (ctx as { get: (name: string) => unknown }).get('workspaceRegistry')
      : (ctx as { workspaceRegistry?: unknown }).workspaceRegistry
  if (
    typeof candidate !== 'object'
    || candidate === null
    || typeof (candidate as { initializeDefault?: unknown }).initializeDefault !== 'function'
  ) {
    return undefined
  }
  return candidate as WorkspaceRegistryLike
}

/**
 * Initialize Metis's default workspace (`<METIS_HOME>/workspace`) on a booted
 * runtime context when and only when the workspace registry and session history
 * are completely empty.
 *
 * Delegates eligibility checks (existing workspaces, historical/archived/live
 * sessions, and previously deleted default workspace tombstones) to the
 * runtime's `workspaceRegistry.initializeDefault()` so existing users'
 * workspaces and sessions are never modified, moved, or overwritten.
 */
export async function initializeMetisDefaultWorkspace(
  ctx: unknown,
  metisHome: string,
): Promise<InitializeMetisDefaultWorkspaceResult> {
  const defaultDir = resolveMetisDefaultWorkspaceDir(metisHome)
  const registry = extractWorkspaceRegistry(ctx)
  if (!registry) {
    return { status: 'unavailable', defaultDir }
  }

  if (typeof registry.list === 'function' && registry.list().length > 0) {
    return { status: 'skipped', defaultDir }
  }

  let resolved = false
  const workspace = await registry.initializeDefault(async () => {
    resolved = true
    return defaultDir
  })

  if (!workspace) {
    return { status: 'skipped', defaultDir }
  }

  return {
    status: resolved ? 'initialized' : 'skipped',
    defaultDir,
    workspace,
  }
}
