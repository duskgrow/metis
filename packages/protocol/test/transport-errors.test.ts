import assert from 'node:assert/strict'
import test from 'node:test'
import {
  METIS_TRANSPORT_ERROR_CODES,
  classifyTransportError,
  isSessionAuthError,
  isTransientTransportError,
} from '../dist/index.js'

test('classifyTransportError distinguishes Hub/Node 401 session auth from provider API key errors', () => {
  assert.equal(
    classifyTransportError(new Error('dsh-adapter: fetchJson(/api/metis/sessions) failed on node "hub:n1" with HTTP 401')),
    METIS_TRANSPORT_ERROR_CODES.SESSION_AUTH_EXPIRED,
  )
  assert.equal(
    classifyTransportError(new Error('HTTP 401 Unauthorized'), { status: 401, source: 'node' }),
    METIS_TRANSPORT_ERROR_CODES.SESSION_AUTH_EXPIRED,
  )
  assert.equal(
    classifyTransportError(new Error('metis-client: Hub listNodes failed with HTTP 401')),
    METIS_TRANSPORT_ERROR_CODES.HUB_AUTH_EXPIRED,
  )
  assert.equal(
    classifyTransportError(new Error('HTTP 401 Unauthorized'), { status: 401, source: 'hub' }),
    METIS_TRANSPORT_ERROR_CODES.HUB_AUTH_EXPIRED,
  )

  assert.equal(
    isSessionAuthError(new Error('dsh-adapter: fetchJson(/api/x) failed with HTTP 401')),
    true,
  )
  assert.equal(
    isSessionAuthError(new Error('metis-client: Hub login failed (401): expired')),
    true,
  )

  assert.equal(
    classifyTransportError(new Error('HTTP 401 Unauthorized: invalid api key')),
    METIS_TRANSPORT_ERROR_CODES.PROVIDER_API_KEY,
  )
  assert.equal(
    classifyTransportError(new Error('HTTP 401 Unauthorized'), { status: 401, source: 'provider' }),
    METIS_TRANSPORT_ERROR_CODES.PROVIDER_API_KEY,
  )
  assert.equal(
    classifyTransportError({ code: 'PROVIDER_API_KEY', message: 'bad key' }),
    METIS_TRANSPORT_ERROR_CODES.PROVIDER_API_KEY,
  )
  assert.equal(
    isSessionAuthError(new Error('HTTP 401 Unauthorized: invalid_api_key')),
    false,
  )
})

test('classifyTransportError classifies transient network, timeout, upstream unavailable, and node offline errors', () => {
  const connReset = Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })
  assert.equal(classifyTransportError(connReset), METIS_TRANSPORT_ERROR_CODES.TRANSIENT_NETWORK)
  assert.equal(isTransientTransportError(connReset), true)

  const timeoutErr = Object.assign(new Error('request timed out after 5000ms'), { name: 'TimeoutError' })
  assert.equal(classifyTransportError(timeoutErr), METIS_TRANSPORT_ERROR_CODES.TIMEOUT)
  assert.equal(isTransientTransportError(timeoutErr), true)

  const badGateway = new Error('metis-client: Hub listNodes failed with HTTP 502')
  assert.equal(classifyTransportError(badGateway), METIS_TRANSPORT_ERROR_CODES.UPSTREAM_UNAVAILABLE)
  assert.equal(isTransientTransportError(badGateway), true)
  assert.equal(
    classifyTransportError(new Error('upstream unavailable'), { status: 503 }),
    METIS_TRANSPORT_ERROR_CODES.UPSTREAM_UNAVAILABLE,
  )

  const offlineErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4790'), { code: 'ECONNREFUSED' })
  assert.equal(classifyTransportError(offlineErr), METIS_TRANSPORT_ERROR_CODES.NODE_OFFLINE)
  assert.equal(isTransientTransportError(offlineErr), false)

  // Hub's 503 node-offline must classify as NODE_OFFLINE (not retryable UPSTREAM_UNAVAILABLE).
  assert.equal(
    classifyTransportError({ error: 'node-offline', nodeId: 'home' }, { status: 503 }),
    METIS_TRANSPORT_ERROR_CODES.NODE_OFFLINE,
  )
  assert.equal(
    isTransientTransportError({ error: 'node-offline', nodeId: 'home' }, { status: 503 }),
    false,
  )

  // Hub's 401 hub-authentication-required must classify as HUB_AUTH_EXPIRED even without source: 'hub'.
  assert.equal(
    classifyTransportError({ error: 'hub-authentication-required' }, { status: 401 }),
    METIS_TRANSPORT_ERROR_CODES.HUB_AUTH_EXPIRED,
  )

  assert.equal(classifyTransportError(new Error('some unrelated validation error')), undefined)
  assert.equal(isTransientTransportError(new Error('some unrelated validation error')), false)
  assert.equal(isSessionAuthError(new Error('some unrelated validation error')), false)
})
