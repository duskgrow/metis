import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fingerprintNodePublicKey } from '@metis/protocol'

interface HubNodePin {
  readonly publicKeyPem: string
  readonly fingerprint: string
}

interface HubNodePinsFile {
  readonly version: 1
  readonly nodes: Record<string, HubNodePin>
}

export type NodePinResult =
  | { readonly ok: true; readonly fingerprint: string }
  | { readonly ok: false }

/** Persistent trust-on-first-use mapping from nodeId to Ed25519 public key. */
export class HubNodePinStore {
  private readonly filePath?: string
  private readonly nodes: Map<string, HubNodePin>

  constructor(filePath?: string) {
    this.filePath = filePath
    this.nodes = new Map(Object.entries(this.load()))
  }

  verifyOrPin(nodeId: string, publicKeyPem: string): NodePinResult {
    const fingerprint = fingerprintNodePublicKey(publicKeyPem)
    const existing = this.nodes.get(nodeId)
    if (existing) {
      return existing.fingerprint === fingerprint ? { ok: true, fingerprint } : { ok: false }
    }

    this.nodes.set(nodeId, { publicKeyPem, fingerprint })
    this.persist()
    return { ok: true, fingerprint }
  }

  private load(): Record<string, HubNodePin> {
    if (!this.filePath || !existsSync(this.filePath)) return {}
    const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<HubNodePinsFile>
    if (raw.version !== 1 || !raw.nodes || typeof raw.nodes !== 'object' || Array.isArray(raw.nodes)) {
      throw new Error(`metis: malformed hub node pin file at ${this.filePath}`)
    }
    return raw.nodes
  }

  private persist(): void {
    if (!this.filePath) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const data: HubNodePinsFile = { version: 1, nodes: Object.fromEntries(this.nodes) }
    writeFileSync(this.filePath, JSON.stringify(data, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    })
  }
}
