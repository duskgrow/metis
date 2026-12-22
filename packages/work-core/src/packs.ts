import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Clock, createSystemClock, WorkKernelError } from './types.ts'

export const CAPABILITY_PACK_IDS = [
  'code_workspace',
  'spaced_review',
  'recurring_habits',
] as const

export type CapabilityPackId = (typeof CAPABILITY_PACK_IDS)[number]

export interface CapabilityPackDefinition {
  readonly id: CapabilityPackId
  readonly name: string
  readonly description: string
  readonly defaultInstalled: boolean
  readonly slots: readonly string[]
}

export interface CapabilityPackState extends CapabilityPackDefinition {
  readonly installed: boolean
  readonly updatedAt?: string
}

export const BUILTIN_CAPABILITY_PACKS: readonly CapabilityPackDefinition[] = [
  {
    id: 'code_workspace',
    name: '代码工作区',
    description: '提供工作区文件浏览与直编、变更对比视图、底部终端与事项目录挂载能力。',
    defaultInstalled: true,
    slots: ['inspector.files', 'inspector.diff', 'dock.terminal', 'work.workspace_mount'],
  },
  {
    id: 'spaced_review',
    name: '间隔复习',
    description: '提供记忆间隔评分与复习筛选视图，适合长期知识梳理与定期巩固。',
    defaultInstalled: false,
    slots: ['work.review_rating', 'overview.review_filter'],
  },
  {
    id: 'recurring_habits',
    name: '习惯节律',
    description: '提供周期习惯打卡与节律筛选视图，温和记录持续推进节奏。',
    defaultInstalled: false,
    slots: ['work.habit_checkin', 'overview.habit_filter'],
  },
] as const

const CAPABILITY_PACK_ID_SET: ReadonlySet<string> = new Set<string>(CAPABILITY_PACK_IDS)

const DEFAULT_INSTALLED_PACK_IDS: readonly CapabilityPackId[] = BUILTIN_CAPABILITY_PACKS
  .filter((pack) => pack.defaultInstalled)
  .map((pack) => pack.id)

interface PacksStoreDocument {
  readonly version: 1
  readonly installed: readonly CapabilityPackId[]
  readonly updatedAt?: string
}

const memoryPacksByKey = new Map<string, PacksStoreDocument>()

export function isCapabilityPackId(value: unknown): value is CapabilityPackId {
  return typeof value === 'string' && CAPABILITY_PACK_ID_SET.has(value)
}

export function parseCapabilityPackId(value: unknown): CapabilityPackId | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return isCapabilityPackId(normalized) ? normalized : undefined
}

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

export function isMemoryPacksDataDir(dataDir: string): boolean {
  return dataDir === ':memory:' || dataDir.startsWith(':memory:')
}

export function resetInMemoryCapabilityPacks(dataDir?: string): void {
  if (dataDir === undefined) {
    memoryPacksByKey.clear()
  } else {
    memoryPacksByKey.delete(dataDir)
  }
}

function normalizeInstalledList(raw: unknown): CapabilityPackId[] {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_INSTALLED_PACK_IDS]
  }
  const seen = new Set<CapabilityPackId>()
  const out: CapabilityPackId[] = []
  for (const item of raw) {
    const parsed = parseCapabilityPackId(item)
    if (parsed && !seen.has(parsed)) {
      seen.add(parsed)
      out.push(parsed)
    }
  }
  return out
}

function readPacksDoc(dataDir: string): PacksStoreDocument {
  if (isMemoryPacksDataDir(dataDir)) {
    return (
      memoryPacksByKey.get(dataDir) ?? {
        version: 1,
        installed: [...DEFAULT_INSTALLED_PACK_IDS],
      }
    )
  }

  const filePath = join(dataDir, 'packs.json')
  if (!existsSync(filePath)) {
    return {
      version: 1,
      installed: [...DEFAULT_INSTALLED_PACK_IDS],
    }
  }

  try {
    const rawText = readFileSync(filePath, 'utf8')
    const parsed: unknown = JSON.parse(rawText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        version: 1,
        installed: [...DEFAULT_INSTALLED_PACK_IDS],
      }
    }
    const obj = parsed as Record<string, unknown>
    const installed = normalizeInstalledList(obj.installed)
    const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt.trim().length > 0
      ? obj.updatedAt
      : undefined
    return {
      version: 1,
      installed,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    }
  } catch {
    return {
      version: 1,
      installed: [...DEFAULT_INSTALLED_PACK_IDS],
    }
  }
}

function writePacksDoc(dataDir: string, doc: PacksStoreDocument): void {
  if (isMemoryPacksDataDir(dataDir)) {
    memoryPacksByKey.set(dataDir, doc)
    return
  }

  mkdirSync(dataDir, { recursive: true })
  const targetPath = join(dataDir, 'packs.json')
  const tmpPath = join(
    dataDir,
    `.packs.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  )
  const serialized = `${JSON.stringify(doc, null, 2)}\n`
  try {
    writeFileSync(tmpPath, serialized, 'utf8')
    renameSync(tmpPath, targetPath)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort temp cleanup.
    }
    throw error
  }
}

function materializePackStates(doc: PacksStoreDocument): CapabilityPackState[] {
  const installedSet = new Set<CapabilityPackId>(doc.installed)
  return BUILTIN_CAPABILITY_PACKS.map((def) => ({
    ...def,
    installed: installedSet.has(def.id),
    ...(doc.updatedAt !== undefined ? { updatedAt: doc.updatedAt } : {}),
  }))
}

export function listCapabilityPacks(dataDir: string): CapabilityPackState[] {
  return materializePackStates(readPacksDoc(dataDir))
}

export function installCapabilityPack(
  dataDir: string,
  packId: string,
  opts?: { readonly clock?: Clock },
): CapabilityPackState[] {
  const validId = assertCapabilityPackId(packId)
  const current = readPacksDoc(dataDir)
  const nextSet = new Set<CapabilityPackId>(current.installed)
  nextSet.add(validId)
  const orderedInstalled = BUILTIN_CAPABILITY_PACKS
    .map((p) => p.id)
    .filter((id) => nextSet.has(id))
  const nowIso = (opts?.clock ?? createSystemClock()).nowIso()
  const nextDoc: PacksStoreDocument = {
    version: 1,
    installed: orderedInstalled,
    updatedAt: nowIso,
  }
  writePacksDoc(dataDir, nextDoc)
  return materializePackStates(nextDoc)
}

export function uninstallCapabilityPack(
  dataDir: string,
  packId: string,
  opts?: { readonly clock?: Clock },
): CapabilityPackState[] {
  const validId = assertCapabilityPackId(packId)
  const current = readPacksDoc(dataDir)
  const nextSet = new Set<CapabilityPackId>(current.installed)
  nextSet.delete(validId)
  const orderedInstalled = BUILTIN_CAPABILITY_PACKS
    .map((p) => p.id)
    .filter((id) => nextSet.has(id))
  const nowIso = (opts?.clock ?? createSystemClock()).nowIso()
  const nextDoc: PacksStoreDocument = {
    version: 1,
    installed: orderedInstalled,
    updatedAt: nowIso,
  }
  writePacksDoc(dataDir, nextDoc)
  return materializePackStates(nextDoc)
}
