import assert from 'node:assert/strict'
import test from 'node:test'
import {
  generateDeviceKeyPair,
  signAuthExchangeRequest,
  verifyAuthExchangeRequest,
} from '../dist/index.js'

test('Ed25519 auth exchange sign and verify roundtrip', () => {
  const keys = generateDeviceKeyPair()
  const now = 1_800_000_000_000
  const req = signAuthExchangeRequest({
    host: 'metis.example.com',
    deviceId: 'iphone-main',
    privateKeyPem: keys.privateKeyPem,
    mode: 'api',
    interactions: 'answer',
    timestamp: now,
  })

  const ok = verifyAuthExchangeRequest({
    host: 'metis.example.com',
    request: req,
    publicKeyPem: keys.publicKeyPem,
    now: now + 5_000,
  })
  assert.deepEqual(ok, { ok: true })

  const wrongHost = verifyAuthExchangeRequest({
    host: 'other.example.com',
    request: req,
    publicKeyPem: keys.publicKeyPem,
    now,
  })
  assert.deepEqual(wrongHost, { ok: false, reason: 'invalid-signature' })

  const expired = verifyAuthExchangeRequest({
    host: 'metis.example.com',
    request: req,
    publicKeyPem: keys.publicKeyPem,
    now: now + 120_000,
  })
  assert.deepEqual(expired, { ok: false, reason: 'clock-skew' })
})
