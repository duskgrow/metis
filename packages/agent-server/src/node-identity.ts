import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  createPublicKey,
  createPrivateKey,
} from 'node:crypto'
import {
  fingerprintNodePublicKey,
  generateDeviceKeyPair,
  type DeviceKeyPair,
} from '@metis/protocol'

interface NodeIdentityFile extends DeviceKeyPair {
  readonly version: 1
}

/** Load a node's persistent Ed25519 identity, creating it on first tunnel use. */
export function loadOrCreateNodeIdentity(filePath: string): DeviceKeyPair {
  if (existsSync(filePath)) {
    const data = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<NodeIdentityFile>
    if (
      data.version !== 1
      || typeof data.publicKeyPem !== 'string'
      || typeof data.privateKeyPem !== 'string'
    ) {
      throw new Error(`metis: malformed node identity file at ${filePath}`)
    }
    const derivedPublicKey = createPublicKey(createPrivateKey(data.privateKeyPem))
      .export({ type: 'spki', format: 'pem' })
      .toString()
    if (fingerprintNodePublicKey(derivedPublicKey) !== fingerprintNodePublicKey(data.publicKeyPem)) {
      throw new Error(`metis: mismatched node identity keys at ${filePath}`)
    }
    return { publicKeyPem: data.publicKeyPem, privateKeyPem: data.privateKeyPem }
  }

  const identity = generateDeviceKeyPair()
  const data: NodeIdentityFile = { version: 1, ...identity }
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  })
  return identity
}
