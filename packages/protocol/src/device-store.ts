import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AuthorizedDevice, AuthorizedDevicesFile } from './types.js'

export class AuthorizedDeviceStore {
  private readonly filePath: string

  constructor(filePath: string) {
    this.filePath = filePath
  }

  get path(): string {
    return this.filePath
  }

  load(): AuthorizedDevicesFile {
    if (!existsSync(this.filePath)) {
      return { version: 1, devices: [] }
    }
    const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<AuthorizedDevicesFile>
    if (raw.version !== 1 || !Array.isArray(raw.devices)) {
      throw new Error(`metis: malformed authorized devices file at ${this.filePath}`)
    }
    return { version: 1, devices: raw.devices }
  }

  findActive(deviceId: string): AuthorizedDevice | undefined {
    const data = this.load()
    return data.devices.find((d) => d.deviceId === deviceId && d.revokedAt === undefined)
  }

  addOrUpdate(device: AuthorizedDevice): void {
    const data = this.load()
    const next = data.devices.filter((d) => d.deviceId !== device.deviceId)
    next.push(device)
    mkdirSync(dirname(this.filePath), { recursive: true })
    writeFileSync(
      this.filePath,
      JSON.stringify({ version: 1, devices: next } satisfies AuthorizedDevicesFile, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    )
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
      writeFileSync(
        this.filePath,
        JSON.stringify({ version: 1, devices: next } satisfies AuthorizedDevicesFile, null, 2) + '\n',
        { encoding: 'utf8', mode: 0o600 },
      )
    }
    return changed
  }
}
