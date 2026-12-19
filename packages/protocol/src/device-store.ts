import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AuthorizedDevice, AuthorizedDevicesFile } from './types.js'

export interface AuthorizedDeviceStoreStat {
  readonly mtimeNs: bigint
  readonly ctimeNs?: bigint
  readonly size: bigint
  readonly ino: bigint
}

export interface AuthorizedDeviceStoreFs {
  readonly statSync?: (path: string) => AuthorizedDeviceStoreStat
  readonly readFileSync?: (path: string, encoding: 'utf8') => string
}

type CachedDevices =
  | { readonly exists: false }
  | {
      readonly exists: true
      readonly mtimeNs: bigint
      readonly ctimeNs: bigint | undefined
      readonly size: bigint
      readonly ino: bigint
      readonly data: AuthorizedDevicesFile
    }

function defaultStatSync(path: string): AuthorizedDeviceStoreStat {
  const stat = statSync(path, { bigint: true })
  return { mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size, ino: stat.ino }
}

function writeFileAtomicSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(tmpPath, filePath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY') {
        writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 })
        try {
          unlinkSync(tmpPath)
        } catch {
          // Best-effort cleanup.
        }
      } else {
        throw error
      }
    }
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort cleanup.
    }
    throw error
  }
}

export class AuthorizedDeviceStore {
  private readonly filePath: string
  private readonly statFile: (path: string) => AuthorizedDeviceStoreStat
  private readonly readFile: (path: string, encoding: 'utf8') => string
  private cache: CachedDevices | undefined

  constructor(filePath: string, fsOps: AuthorizedDeviceStoreFs = {}) {
    this.filePath = filePath
    this.statFile = fsOps.statSync ?? defaultStatSync
    this.readFile = fsOps.readFileSync ?? readFileSync
  }

  get path(): string {
    return this.filePath
  }

  load(): AuthorizedDevicesFile {
    let stat: AuthorizedDeviceStoreStat
    try {
      stat = this.statFile(this.filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cache = { exists: false }
        return { version: 1, devices: [] }
      }
      throw error
    }

    if (
      this.cache?.exists
      && this.cache.mtimeNs === stat.mtimeNs
      && this.cache.ctimeNs === stat.ctimeNs
      && this.cache.size === stat.size
      && this.cache.ino === stat.ino
    ) {
      return { version: 1, devices: [...this.cache.data.devices] }
    }

    let content: string
    try {
      content = this.readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cache = { exists: false }
        return { version: 1, devices: [] }
      }
      throw error
    }

    const raw = JSON.parse(content) as Partial<AuthorizedDevicesFile>
    if (raw.version !== 1 || !Array.isArray(raw.devices)) {
      throw new Error(`metis: malformed authorized devices file at ${this.filePath}`)
    }
    const parsed: AuthorizedDevicesFile = { version: 1, devices: raw.devices }
    this.cache = {
      exists: true,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      size: stat.size,
      ino: stat.ino,
      data: parsed,
    }
    return { version: 1, devices: [...parsed.devices] }
  }

  findActive(deviceId: string): AuthorizedDevice | undefined {
    const data = this.load()
    return data.devices.find((d) => d.deviceId === deviceId && d.revokedAt === undefined)
  }

  addOrUpdate(device: AuthorizedDevice): void {
    const data = this.load()
    const next = data.devices.filter((d) => d.deviceId !== device.deviceId)
    next.push(device)
    const payload: AuthorizedDevicesFile = { version: 1, devices: next }
    writeFileAtomicSync(this.filePath, JSON.stringify(payload, null, 2) + '\n')
    this.refreshCache(payload)
  }

  revoke(deviceId: string, now = Date.now()): boolean {
    const data = this.load()
    let changed = false
    const next = data.devices.map((d) => {
      if (d.deviceId !== deviceId || d.revokedAt !== undefined) return d
      changed = true
      return { ...d, revokedAt: now }
    })
    if (changed) {
      const payload: AuthorizedDevicesFile = { version: 1, devices: next }
      writeFileAtomicSync(this.filePath, JSON.stringify(payload, null, 2) + '\n')
      this.refreshCache(payload)
    }
    return changed
  }

  private refreshCache(payload: AuthorizedDevicesFile): void {
    try {
      const stat = this.statFile(this.filePath)
      this.cache = {
        exists: true,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
        size: stat.size,
        ino: stat.ino,
        data: payload,
      }
    } catch {
      this.cache = undefined
    }
  }
}
