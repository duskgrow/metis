import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir, hostname } from 'node:os'
import { generateDeviceKeyPair } from '@metis/protocol'

export interface DesktopDirectNodeConfig {
  readonly id: string
  readonly name: string
  readonly url: string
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
          directNodes: Array.isArray(parsed.directNodes) ? parsed.directNodes : [],
          enableLocalPrivate: parsed.enableLocalPrivate ?? true,
          lastActiveNodeId: parsed.lastActiveNodeId,
        }
      }
    }

    const keys = generateDeviceKeyPair()
    const cleanHost = hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'desktop'
    const fresh: DesktopConfig = {
      version: 1,
      deviceId: `desktop-${cleanHost}`,
      deviceLabel: `${hostname()} (Metis Desktop)`,
      publicKeyPem: keys.publicKeyPem,
      privateKeyPem: keys.privateKeyPem,
      hubUrl: process.env.METIS_HUB_URL || undefined,
      directNodes: [],
      enableLocalPrivate: true,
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
    }
    this.save(next)
    return next
  }
}
