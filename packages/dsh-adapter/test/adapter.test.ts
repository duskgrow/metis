import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  applyIsolatedRuntimeEnv,
  buildIsolatedRuntimeEnv,
  extractProcessLaunchToken,
  METIS_PROFILE_BUNDLES,
  resolveMetisAgentsHome,
  resolveMetisHostHome,
} from '../dist/index.js'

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

test('buildIsolatedRuntimeEnv isolates DSH_HOME and strips leaked host DSH env vars', () => {
  const metisHome = resolve('/tmp/metis-isolated-test')
  const dirtyParentEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    DEEPSEEK_API_KEY: 'keep-user-provider-key',
    DSH_HOME: '/home/user/.dsh',
    DSH_AGENTS_HOME: '/home/user/.agents',
    DSH_SESSION_ID: 'parent-session-leak',
    DSH_WEB_URL: 'http://127.0.0.1:9999',
    DSH_PROFILE: 'web',
    DSH_NODE_EXECUTABLE: '/app/dsh/DeepSeek Harness',
    DSH_INSTALL_DIR: '/app/dsh/resources/app.asar/dsh',
  }

  const clean = buildIsolatedRuntimeEnv({
    metisHome,
    baseEnv: dirtyParentEnv,
    dshInstallDir: '/opt/metis/runtime',
  })

  assert.equal(clean.METIS_HOME, metisHome)
  assert.equal(clean.DSH_HOME, resolveMetisHostHome(metisHome))
  assert.equal(clean.DSH_HOME, join(metisHome, 'host'))
  assert.equal(clean.DSH_AGENTS_HOME, resolveMetisAgentsHome(metisHome))
  assert.equal(clean.DSH_AGENTS_HOME, join(metisHome, 'agents'))
  assert.equal(clean.DSH_INSTALL_DIR, '/opt/metis/runtime')
  assert.equal(clean.DEEPSEEK_API_KEY, 'keep-user-provider-key')
  assert.equal(clean.DSH_SESSION_ID, undefined)
  assert.equal(clean.DSH_WEB_URL, undefined)
  assert.equal(clean.DSH_PROFILE, undefined)
  assert.equal(clean.DSH_NODE_EXECUTABLE, undefined)

  const withoutExplicitInstall = buildIsolatedRuntimeEnv({
    metisHome,
    baseEnv: dirtyParentEnv,
  })
  assert.equal(withoutExplicitInstall.DSH_INSTALL_DIR, undefined)
})

test('applyIsolatedRuntimeEnv mutates target env in-place and removes leaked vars', () => {
  const metisHome = resolve('/tmp/metis-inplace-test')
  const env: NodeJS.ProcessEnv = {
    DSH_HOME: '/should/not/survive',
    DSH_SESSION_ID: 'leaked',
  }

  const paths = applyIsolatedRuntimeEnv({ metisHome }, env)
  assert.equal(paths.metisHome, metisHome)
  assert.equal(paths.hostHome, join(metisHome, 'host'))
  assert.equal(env.DSH_HOME, join(metisHome, 'host'))
  assert.equal(env.DSH_AGENTS_HOME, join(metisHome, 'agents'))
  assert.equal(env.DSH_SESSION_ID, undefined)
})
