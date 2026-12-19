import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { ACP_ROUTES, METIS_RUNTIME_ROUTES, apply } from '../dist/index.js'

test('apply registers every ACP and Metis host runtime route with the fetch router', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-acp-route-reg-'))
  const previousHome = process.env.METIS_HOME
  process.env.METIS_HOME = dir
  const registered = new Map<string, readonly string[]>()
  const disposers: Array<() => void> = []
  const ctx = {
    webServer: { register: () => {} },
    connection: {
      fetch: {
        register: (route: { path: string; methods: readonly string[] }) => {
          registered.set(route.path, route.methods)
        },
      },
    },
    effect: (fn: () => unknown) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
    },
  }

  try {
    apply(ctx, {})
    for (const path of Object.values(ACP_ROUTES)) {
      assert.ok(
        registered.has(path),
        `missing fetch route registration for ${path}`,
      )
    }
    assert.deepEqual(
      registered.get(ACP_ROUTES.sessionPermissionMode),
      ['POST'],
    )
    assert.deepEqual(
      registered.get(ACP_ROUTES.sessionElicitation),
      ['POST'],
    )
    for (const path of Object.values(METIS_RUNTIME_ROUTES)) {
      assert.ok(
        registered.has(path),
        `missing fetch route registration for ${path}`,
      )
    }
    assert.equal(Object.keys(METIS_RUNTIME_ROUTES).length, 24)
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.engines), ['GET'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.quotas), ['GET', 'POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.mcpCatalog), ['GET', 'POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.engineAuthStatus), ['GET'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.engineAuthenticate), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.engineLogout), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.engineAuthTerminal), [
      'GET',
      'POST',
      'DELETE',
    ])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.commands), ['GET'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.commandExecute), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessions), ['GET', 'POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionPrompt), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionCancel), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionConfig), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionPermission), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionPermissionMode), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionQuestion), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionArchive), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionRestore), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionDelete), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionFork), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionRewind), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionEvents), ['GET'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionAttachment), ['GET'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionArtifacts), ['GET'])
  } finally {
    for (const dispose of disposers) dispose()
    if (previousHome === undefined) delete process.env.METIS_HOME
    else process.env.METIS_HOME = previousHome
    safeRemoveTree(dir)
  }
})
