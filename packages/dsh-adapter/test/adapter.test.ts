import assert from 'node:assert/strict'
import test from 'node:test'
import { extractProcessLaunchToken, METIS_PROFILE_BUNDLES } from '../dist/index.js'

test('extractProcessLaunchToken reads token from authenticatedUrl', () => {
  const token = extractProcessLaunchToken({
    authenticatedUrl: (base) => `${base}?token=test-launch-token-123`,
    authorizeIndex: () => true,
    authorizeConnect: () => {},
  })
  assert.equal(token, 'test-launch-token-123')
})

test('server profile stacks @metis bundles over @deepseek-ai/dsh-base', () => {
  assert.equal(METIS_PROFILE_BUNDLES.server[0], '@deepseek-ai/dsh-base')
  assert.ok(METIS_PROFILE_BUNDLES.server.includes('@metis/agent-base'))
  assert.ok(METIS_PROFILE_BUNDLES.server.includes('@metis/agent-server'))
})
