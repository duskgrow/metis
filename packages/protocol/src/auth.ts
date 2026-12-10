import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from 'node:crypto'
import type {
  AuthExchangeRequest,
  ExchangeMode,
  HubLoginRequest,
  InteractionRole,
} from './types.js'

export interface DeviceKeyPair {
  readonly publicKeyPem: string
  readonly privateKeyPem: string
}

export function generateDeviceKeyPair(): DeviceKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

export function createAuthNonce(byteLength = 16): string {
  return randomBytes(byteLength).toString('base64url')
}

export function canonicalExchangeMessage(params: {
  readonly host: string
  readonly deviceId: string
  readonly timestamp: number
  readonly nonce: string
  readonly mode: ExchangeMode
  readonly interactions: InteractionRole
}): string {
  return [
    'metis-auth-exchange-v1',
    params.host.toLowerCase(),
    params.deviceId,
    String(params.timestamp),
    params.nonce,
    params.mode,
    params.interactions,
  ].join('\n')
}

export function signAuthExchangeRequest(params: {
  readonly host: string
  readonly deviceId: string
  readonly privateKeyPem: string
  readonly mode: ExchangeMode
  readonly interactions?: InteractionRole
  readonly timestamp?: number
  readonly nonce?: string
}): AuthExchangeRequest {
  const timestamp = params.timestamp ?? Date.now()
  const nonce = params.nonce ?? createAuthNonce()
  const interactions: InteractionRole = params.interactions ?? 'answer'
  const payload = canonicalExchangeMessage({
    host: params.host,
    deviceId: params.deviceId,
    timestamp,
    nonce,
    mode: params.mode,
    interactions,
  })
  const key = createPrivateKey(params.privateKeyPem)
  const sig = sign(null, Buffer.from(payload, 'utf8'), key).toString('base64url')
  return {
    deviceId: params.deviceId,
    timestamp,
    nonce,
    mode: params.mode,
    interactions,
    signature: sig,
  }
}

export interface VerifyExchangeResult {
  readonly ok: boolean
  readonly reason?: 'clock-skew' | 'invalid-signature' | 'malformed'
}

export function verifyAuthExchangeRequest(params: {
  readonly host: string
  readonly request: AuthExchangeRequest
  readonly publicKeyPem: string
  readonly now?: number
  readonly maxSkewMs?: number
}): VerifyExchangeResult {
  const { request, host, publicKeyPem } = params
  const now = params.now ?? Date.now()
  const maxSkewMs = params.maxSkewMs ?? 60_000

  if (
    !request.deviceId
    || !request.nonce
    || !request.signature
    || !Number.isSafeInteger(request.timestamp)
  ) {
    return { ok: false, reason: 'malformed' }
  }

  if (Math.abs(now - request.timestamp) > maxSkewMs) {
    return { ok: false, reason: 'clock-skew' }
  }

  const interactions: InteractionRole = request.interactions ?? 'answer'
  const message = canonicalExchangeMessage({
    host,
    deviceId: request.deviceId,
    timestamp: request.timestamp,
    nonce: request.nonce,
    mode: request.mode,
    interactions,
  })

  try {
    const key = createPublicKey(publicKeyPem)
    const sigBytes = Buffer.from(request.signature, 'base64url')
    const valid = verify(null, Buffer.from(message, 'utf8'), key, sigBytes)
    return valid ? { ok: true } : { ok: false, reason: 'invalid-signature' }
  } catch {
    return { ok: false, reason: 'invalid-signature' }
  }
}

export function canonicalHubLoginMessage(params: {
  readonly host: string
  readonly deviceId: string
  readonly timestamp: number
  readonly nonce: string
}): string {
  return [
    'metis-hub-login-v1',
    params.host.toLowerCase(),
    params.deviceId,
    String(params.timestamp),
    params.nonce,
  ].join('\n')
}

export function signHubLoginRequest(params: {
  readonly host: string
  readonly deviceId: string
  readonly privateKeyPem: string
  readonly timestamp?: number
  readonly nonce?: string
}): HubLoginRequest {
  const timestamp = params.timestamp ?? Date.now()
  const nonce = params.nonce ?? createAuthNonce()
  const message = canonicalHubLoginMessage({
    host: params.host,
    deviceId: params.deviceId,
    timestamp,
    nonce,
  })
  const key = createPrivateKey(params.privateKeyPem)
  const signature = sign(null, Buffer.from(message, 'utf8'), key).toString('base64url')
  return {
    deviceId: params.deviceId,
    timestamp,
    nonce,
    signature,
  }
}

export function verifyHubLoginRequest(params: {
  readonly host: string
  readonly request: HubLoginRequest
  readonly publicKeyPem: string
  readonly now?: number
  readonly maxSkewMs?: number
}): VerifyExchangeResult {
  const { request, host, publicKeyPem } = params
  const now = params.now ?? Date.now()
  const maxSkewMs = params.maxSkewMs ?? 60_000

  if (
    !request.deviceId
    || !request.nonce
    || !request.signature
    || !Number.isSafeInteger(request.timestamp)
  ) {
    return { ok: false, reason: 'malformed' }
  }

  if (Math.abs(now - request.timestamp) > maxSkewMs) {
    return { ok: false, reason: 'clock-skew' }
  }

  const message = canonicalHubLoginMessage({
    host,
    deviceId: request.deviceId,
    timestamp: request.timestamp,
    nonce: request.nonce,
  })

  try {
    const key = createPublicKey(publicKeyPem)
    const sigBytes = Buffer.from(request.signature, 'base64url')
    const valid = verify(null, Buffer.from(message, 'utf8'), key, sigBytes)
    return valid ? { ok: true } : { ok: false, reason: 'invalid-signature' }
  } catch {
    return { ok: false, reason: 'invalid-signature' }
  }
}
