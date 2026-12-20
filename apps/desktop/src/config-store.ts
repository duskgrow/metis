import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir, hostname } from 'node:os'
import { generateDeviceKeyPair } from '@metis/protocol'

export type DesktopTheme = 'system' | 'light' | 'dark'
export type DesktopDensity = 'compact' | 'standard' | 'detailed'
export type DesktopAtmosphere = 'stone' | 'slate' | 'dusk'
export type DesktopFontPreset = 'precision' | 'reading' | 'craft'

export const MIN_ZOOM_FACTOR = 0.75
export const MAX_ZOOM_FACTOR = 2.0
export const DEFAULT_ZOOM_FACTOR = 1.0
export const DEFAULT_ATMOSPHERE: DesktopAtmosphere = 'stone'
export const DEFAULT_FONT_PRESET: DesktopFontPreset = 'precision'

export interface DesktopSshNodeConfig {
  readonly host: string
  readonly user?: string
  readonly port?: number
  readonly identityFile?: string
}

export interface DesktopDirectNodeConfig {
  readonly id: string
  readonly name: string
  readonly url: string
  /** Persisted SSH connection parameters so the bookmark can be restored. */
  readonly ssh?: DesktopSshNodeConfig
}

export interface DesktopConfig {
  readonly version: 1
  readonly deviceId: string
  readonly deviceLabel: string
  readonly publicKeyPem: string
  readonly privateKeyPem: string
  /** Optional Hub URL (e.g. https://metis.example.com or http://127.0.0.1:4780). */
  readonly hubUrl?: string
  /** Optional direct node bookmarks (for LAN / standalone servers without Hub). */
  readonly directNodes: DesktopDirectNodeConfig[]
  /** Whether to auto-spawn a private local Metis Server on startup. Default: true. */
  readonly enableLocalPrivate: boolean
  /** Last active node id for restoring selection on restart. */
  readonly lastActiveNodeId?: string
  /** Saved renderer zoom factor clamped to [0.75, 2.0]. Default: 1.0. */
  readonly zoomFactor?: number
  /** Persisted UI color theme preference. Default: 'system'. */
  readonly theme?: DesktopTheme
  /** Persisted OKLCH atmosphere theme preference. Default: 'stone'. */
  readonly atmosphere?: DesktopAtmosphere
  /** Persisted typography preset preference. Default: 'precision'. */
  readonly fontPreset?: DesktopFontPreset
  /** Default message/list density preference. Default: 'standard'. */
  readonly defaultDensity?: DesktopDensity
  /** Persisted hidden host node IDs excluded from healthy counts/alerts. */
  readonly hiddenNodeIds?: string[]
  /** Per provider/model user-chosen reasoning effort map. */
  readonly effortByModel?: Record<string, string>
}

export function clampZoomFactor(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_ZOOM_FACTOR
  const clamped = Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, value))
  return Math.round(clamped * 100) / 100
}

export function sanitizeTheme(value: unknown): DesktopTheme | undefined {
  return value === 'system' || value === 'light' || value === 'dark' ? value : undefined
}

export function sanitizeDensity(value: unknown): DesktopDensity | undefined {
  return value === 'compact' || value === 'standard' || value === 'detailed' ? value : undefined
}

export function sanitizeAtmosphere(value: unknown): DesktopAtmosphere | undefined {
  return value === 'stone' || value === 'slate' || value === 'dusk' ? value : undefined
}

export function sanitizeFontPreset(value: unknown): DesktopFontPreset | undefined {
  return value === 'precision' || value === 'reading' || value === 'craft' ? value : undefined
}

function sanitizeSshNodeConfig(value: unknown): DesktopSshNodeConfig | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const rec = value as Record<string, unknown>
  if (typeof rec.host !== 'string') return undefined
  const host = rec.host.trim()
  if (!host || host.startsWith('-') || /[\s\0]/u.test(host)) return undefined
  const user = typeof rec.user === 'string' ? rec.user.trim() : ''
  if (user && (!/^[A-Za-z0-9._-]+$/u.test(user) || user.startsWith('-'))) return undefined
  const port = typeof rec.port === 'number' ? rec.port : undefined
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) return undefined
  const identityFile = typeof rec.identityFile === 'string' ? rec.identityFile.trim() : ''
  if (identityFile.includes('\0')) return undefined
  return {
    host,
    ...(user ? { user } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(identityFile ? { identityFile } : {}),
  }
}

export function preserveDirectNodeSshMetadata(
  existing: readonly DesktopDirectNodeConfig[],
  incoming: readonly DesktopDirectNodeConfig[],
): DesktopDirectNodeConfig[] {
  const existingById = new Map(existing.map((node) => [node.id, node]))
  return incoming.map((node) => {
    const previous = existingById.get(node.id)
    return previous?.ssh ? { ...node, ssh: previous.ssh } : node
  })
}

export function sanitizeDirectNodes(value: unknown): DesktopDirectNodeConfig[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: DesktopDirectNodeConfig[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string' || typeof rec.name !== 'string' || typeof rec.url !== 'string') continue
    const id = rec.id.trim()
    const name = rec.name.trim()
    const url = rec.url.trim()
    if (id && name && url) {
      const ssh = sanitizeSshNodeConfig(rec.ssh)
      out.push({ id, name, url, ...(ssh ? { ssh } : {}) })
    }
  }
  return out
}

/** Random MAC-like Desktop device id; METIS_DEVICE_ID can override a fresh profile. */
export function generateDesktopDeviceId(
  configured = process.env.METIS_DEVICE_ID,
  random = randomBytes(6),
): string {
  const custom = typeof configured === 'string' ? configured.trim() : ''
  if (custom) {
    const sanitized = custom.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
    if (sanitized) return sanitized
  }
  if (!random || random.length !== 6) {
    throw new Error('Desktop device id requires 6 random bytes')
  }
  const bytes = [...random].map((byte) => byte.toString(16).padStart(2, '0'))
  return `metis-${bytes.join(':')}`
}

export function sanitizeHiddenNodeIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function sanitizeEffortByModel(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.trim()
    if (!key || typeof v !== 'string') continue
    const effort = v.trim()
    if (effort) out[key] = effort
  }
  return out
}

export function resolveMetisHome(): string {
  return process.env.METIS_HOME || join(homedir(), '.metis')
}

export function defaultDesktopConfigPath(): string {
  return join(resolveMetisHome(), 'desktop-config.json')
}

/**
 * Persistent configuration & Ed25519 identity store for Metis Desktop.
 * Automatically generates a stable Ed25519 device keypair on first run.
 */
export class DesktopConfigStore {
  private readonly filePath: string

  constructor(filePath = defaultDesktopConfigPath()) {
    this.filePath = filePath
  }

  get path(): string {
    return this.filePath
  }

  loadOrInit(): DesktopConfig {
    if (existsSync(this.filePath)) {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<DesktopConfig>
      if (
        parsed.version === 1
        && typeof parsed.deviceId === 'string'
        && typeof parsed.publicKeyPem === 'string'
        && typeof parsed.privateKeyPem === 'string'
      ) {
        return {
          version: 1,
          deviceId: parsed.deviceId,
          deviceLabel: parsed.deviceLabel ?? hostname(),
          publicKeyPem: parsed.publicKeyPem,
          privateKeyPem: parsed.privateKeyPem,
          hubUrl: parsed.hubUrl,
          directNodes: sanitizeDirectNodes(parsed.directNodes) ?? [],
          enableLocalPrivate: parsed.enableLocalPrivate ?? true,
          lastActiveNodeId: parsed.lastActiveNodeId,
          zoomFactor: typeof parsed.zoomFactor === 'number' ? clampZoomFactor(parsed.zoomFactor) : DEFAULT_ZOOM_FACTOR,
          theme: sanitizeTheme(parsed.theme) ?? 'system',
          atmosphere: sanitizeAtmosphere(parsed.atmosphere) ?? DEFAULT_ATMOSPHERE,
          fontPreset: sanitizeFontPreset(parsed.fontPreset) ?? DEFAULT_FONT_PRESET,
          defaultDensity: sanitizeDensity(parsed.defaultDensity) ?? 'standard',
          hiddenNodeIds: sanitizeHiddenNodeIds(parsed.hiddenNodeIds) ?? [],
          effortByModel: sanitizeEffortByModel(parsed.effortByModel) ?? {},
        }
      }
    }

    const keys = generateDeviceKeyPair()
    const fresh: DesktopConfig = {
      version: 1,
      deviceId: generateDesktopDeviceId(),
      deviceLabel: `${hostname()} (Metis Desktop)`,
      publicKeyPem: keys.publicKeyPem,
      privateKeyPem: keys.privateKeyPem,
      hubUrl: process.env.METIS_HUB_URL || undefined,
      directNodes: [],
      enableLocalPrivate: true,
      zoomFactor: DEFAULT_ZOOM_FACTOR,
      theme: 'system',
      atmosphere: DEFAULT_ATMOSPHERE,
      fontPreset: DEFAULT_FONT_PRESET,
      defaultDensity: 'standard',
      hiddenNodeIds: [],
      effortByModel: {},
    }
    this.save(fresh)
    return fresh
  }

  save(config: DesktopConfig): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    writeFileSync(this.filePath, JSON.stringify(config, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    })
  }

  update(patch: Partial<Omit<DesktopConfig, 'version'>>): DesktopConfig {
    const current = this.loadOrInit()
    const next: DesktopConfig = {
      ...current,
      ...patch,
      version: 1,
      directNodes: 'directNodes' in patch
        ? (sanitizeDirectNodes(patch.directNodes) ?? current.directNodes)
        : current.directNodes,
      zoomFactor: 'zoomFactor' in patch
        ? (typeof patch.zoomFactor === 'number' ? clampZoomFactor(patch.zoomFactor) : DEFAULT_ZOOM_FACTOR)
        : (current.zoomFactor ?? DEFAULT_ZOOM_FACTOR),
      theme: 'theme' in patch
        ? (sanitizeTheme(patch.theme) ?? 'system')
        : (current.theme ?? 'system'),
      atmosphere: 'atmosphere' in patch
        ? (sanitizeAtmosphere(patch.atmosphere) ?? DEFAULT_ATMOSPHERE)
        : (current.atmosphere ?? DEFAULT_ATMOSPHERE),
      fontPreset: 'fontPreset' in patch
        ? (sanitizeFontPreset(patch.fontPreset) ?? DEFAULT_FONT_PRESET)
        : (current.fontPreset ?? DEFAULT_FONT_PRESET),
      defaultDensity: 'defaultDensity' in patch
        ? (sanitizeDensity(patch.defaultDensity) ?? 'standard')
        : (current.defaultDensity ?? 'standard'),
      hiddenNodeIds: 'hiddenNodeIds' in patch
        ? (sanitizeHiddenNodeIds(patch.hiddenNodeIds) ?? [])
        : (current.hiddenNodeIds ?? []),
      effortByModel: 'effortByModel' in patch
        ? (sanitizeEffortByModel(patch.effortByModel) ?? {})
        : (current.effortByModel ?? {}),
    }
    this.save(next)
    return next
  }

  updateConfig(patch: Partial<Omit<DesktopConfig, 'version'>>): DesktopConfig {
    return this.update(patch)
  }
}
