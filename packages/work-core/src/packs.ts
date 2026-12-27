import { type Clock, WorkKernelError } from './types.ts'

/** @deprecated Capability packs have been retired; code workspace is built-in. */
export const CAPABILITY_PACK_IDS = [
  'code_workspace',
  'spaced_review',
  'recurring_habits',
] as const

/** @deprecated Capability packs have been retired; code workspace is built-in. */
export type CapabilityPackId = (typeof CAPABILITY_PACK_IDS)[number]

/** @deprecated Capability packs have been retired; code workspace is built-in. */
export interface CapabilityPackDefinition {
  readonly id: CapabilityPackId
  readonly name: string
  readonly description: string
  readonly defaultInstalled: boolean
  readonly slots: readonly string[]
}

/** @deprecated Capability packs have been retired; code workspace is built-in. */
export interface CapabilityPackState extends CapabilityPackDefinition {
  readonly installed: boolean
  readonly updatedAt?: string
}

/** @deprecated Capability packs have been retired; always empty. */
export const BUILTIN_CAPABILITY_PACKS: readonly CapabilityPackDefinition[] = [] as const

const CAPABILITY_PACK_ID_SET: ReadonlySet<string> = new Set<string>(CAPABILITY_PACK_IDS)

/** @deprecated Capability packs have been retired. */
export function isCapabilityPackId(value: unknown): value is CapabilityPackId {
  return typeof value === 'string' && CAPABILITY_PACK_ID_SET.has(value)
}

/** @deprecated Capability packs have been retired. */
export function parseCapabilityPackId(value: unknown): CapabilityPackId | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return isCapabilityPackId(normalized) ? normalized : undefined
}

/** @deprecated Capability packs have been retired. */
export function assertCapabilityPackId(packId: unknown): CapabilityPackId {
  const parsed = parseCapabilityPackId(packId)
  if (!parsed) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Unknown capability pack '${String(packId)}'. Allowed: ${CAPABILITY_PACK_IDS.join(', ')}`,
      { packId },
    )
  }
  return parsed
}

/** @deprecated Capability packs have been retired. */
export function isMemoryPacksDataDir(dataDir: string): boolean {
  return dataDir === ':memory:' || dataDir.startsWith(':memory:')
}

/** @deprecated Capability packs have been retired (no-op). */
export function resetInMemoryCapabilityPacks(_dataDir?: string): void {
  // Capability packs retired; no in-memory state is retained.
}

/**
 * Capability packs have been retired; code workspace (Diff / Files / Terminal)
 * is always built-in whenever a session or Work item has a valid workspace `cwd`.
 * Always returns an empty array.
 */
export function listCapabilityPacks(_dataDir: string): CapabilityPackState[] {
  return []
}

/** @deprecated Capability packs have been retired; no-op returning `[]`. */
export function installCapabilityPack(
  _dataDir: string,
  _packId: string,
  _opts?: { readonly clock?: Clock },
): CapabilityPackState[] {
  return []
}

/** @deprecated Capability packs have been retired; no-op returning `[]`. */
export function uninstallCapabilityPack(
  _dataDir: string,
  _packId: string,
  _opts?: { readonly clock?: Clock },
): CapabilityPackState[] {
  return []
}
