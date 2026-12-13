import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith('.') &&
      !/\.[cm]?[jt]sx?$/.test(specifier) &&
      context.parentURL?.includes('/renderer/bridge/')
    ) {
      const candidate = `${specifier}.ts`
      try {
        return { url: new URL(candidate, context.parentURL).href, shortCircuit: true }
      } catch {
        // Fall through to default resolution.
      }
    }
    return nextResolve(specifier, context)
  },
})

const {
  normalizeSettingsDescribe,
  normalizeWorkspaceFiles,
  normalizeWorkspaceFileText,
} = await import('../renderer/bridge/dsh-normalizers.ts')
const { createElectronExtraActions } = await import('../renderer/bridge/electron-actions.ts')
const { buildInitialLiveSnapshot } = await import('../renderer/bridge/electron-hydrate.ts')

test('normalizeSettingsDescribe resolves Schemastery { uid, refs } envelopes, intersect, unions, dict, secrets, revision, and writable', () => {
  const raw = {
    writable: false,
    hasDocument: true,
    namespaces: [
      {
        ns: 'agent-loop',
        autoGenerate: true,
        revision: 7,
        value: { enabled: true, mode: 'fast', maxSteps: 20, servers: { fs: { cmd: 'mcp-fs' } } },
        secrets: [{ path: ['apiToken'], set: true }],
        schema: {
          uid: 100,
          refs: {
            '1': { type: 'boolean', meta: { default: true, description: { zh: '启用循环', en: 'Enable loop' } } },
            '2': { type: 'const', value: 'fast', meta: { description: '快速模式' } },
            '3': { type: 'const', value: 'safe', meta: { description: '安全模式' } },
            '4': { type: 'union', list: [2, 3], meta: { default: 'fast' } },
            '5': { type: 'string', meta: {} },
            '6': { type: 'const', value: null, meta: {} },
            '7': { type: 'union', list: [5, 6], meta: { description: '可选前缀' } },
            '8': { type: 'number', meta: { min: 1, max: 100, step: 1, default: 20 } },
            '9': { type: 'string', meta: {} },
            '10': { type: 'array', inner: 9, meta: { default: [] } },
            '11': { type: 'object', dict: { cmd: 9 }, meta: {} },
            '12': { type: 'dict', inner: 11, meta: { default: {} } },
            '13': { type: 'string', meta: { role: 'secret' } },
            '14': { type: 'percent', meta: { default: 0.5 } },
            '20': {
              type: 'object',
              meta: {},
              dict: {
                enabled: 1,
                mode: 4,
                prefix: 7,
                maxSteps: 8,
                tags: 10,
                servers: 12,
                apiToken: 13,
              },
            },
            '21': {
              type: 'object',
              meta: {},
              dict: {
                ratio: 14,
              },
            },
            '100': {
              type: 'intersect',
              meta: {},
              list: [20, 21],
            },
          },
        },
      },
    ],
  }

  const schemas = normalizeSettingsDescribe(raw)
  assert.equal(schemas.length, 1)
  const s = schemas[0]!
  assert.equal(s.namespace, 'agent-loop')
  assert.equal(s.revision, 7)
  assert.equal(s.writable, false)
  assert.deepEqual(s.secretStates, { apiToken: true })

  const byKey = new Map(s.fields.map((f) => [f.key, f]))
  assert.equal(byKey.get('enabled')?.type, 'boolean')
  assert.equal(byKey.get('enabled')?.description, '启用循环')
  assert.equal(byKey.get('mode')?.type, 'select')
  assert.deepEqual(byKey.get('mode')?.options, [
    { value: 'fast', label: '快速模式' },
    { value: 'safe', label: '安全模式' },
  ])
  assert.equal(byKey.get('prefix')?.type, 'string')
  assert.equal(byKey.get('prefix')?.description, '可选前缀')
  assert.equal(byKey.get('maxSteps')?.type, 'number')
  assert.equal(byKey.get('maxSteps')?.min, 1)
  assert.equal(byKey.get('maxSteps')?.max, 100)
  assert.equal(byKey.get('tags')?.type, 'array')
  assert.equal(byKey.get('tags')?.itemType, 'string')
  assert.equal(byKey.get('servers')?.type, 'object')
  assert.equal(byKey.get('apiToken')?.type, 'secret')
  assert.equal(byKey.get('ratio')?.type, 'number')
  assert.equal(byKey.get('ratio')?.min, 0)
  assert.equal(byKey.get('ratio')?.max, 1)
  assert.equal(byKey.get('ratio')?.step, 0.01)
})

test('normalizeSettingsDescribe guards against cyclic Schemastery refs', () => {
  const raw = {
    writable: true,
    namespaces: [
      {
        ns: 'custom-cycle',
        autoGenerate: true,
        revision: 1,
        value: {},
        schema: {
          uid: 1,
          refs: {
            '1': { type: 'object', meta: {}, dict: { self: 2 } },
            '2': { type: 'object', meta: {}, dict: { back: 1 } },
          },
        },
      },
    ],
  }
  const schemas = normalizeSettingsDescribe(raw)
  assert.equal(schemas.length, 1)
  assert.equal(schemas[0]?.fields[0]?.key, 'self')
  assert.equal(schemas[0]?.fields[0]?.type, 'object')
})

test('normalizeWorkspaceFiles parses WorkspaceDirectoryListing and sorts dirs before files', () => {
  const root = normalizeWorkspaceFiles({
    path: '',
    truncated: false,
    entries: [
      { name: 'README.md', type: 'file', size: 120 },
      { name: 'src', type: 'directory' },
      { name: 'apps', type: 'directory' },
      { name: 'package.json', type: 'file', size: 400 },
      { name: 'pipe.sock', type: 'other' },
    ],
  })
  assert.deepEqual(root, [
    { path: 'apps', name: 'apps', kind: 'dir' },
    { path: 'src', name: 'src', kind: 'dir' },
    { path: 'package.json', name: 'package.json', kind: 'file' },
    { path: 'README.md', name: 'README.md', kind: 'file' },
  ])
  assert.equal(root[0]?.children, undefined)

  const sub = normalizeWorkspaceFiles({
    path: 'apps/desktop/',
    truncated: false,
    entries: [{ name: 'index.ts', type: 'file' }],
  })
  assert.deepEqual(sub, [{ path: 'apps/desktop/index.ts', name: 'index.ts', kind: 'file' }])

  assert.equal(normalizeWorkspaceFileText({ text: 'hello\nworld', lines: 2, eof: true }), 'hello\nworld')
  assert.equal(normalizeWorkspaceFileText('plain text'), 'plain text')
  assert.equal(normalizeWorkspaceFileText({}), null)
})

test('electron extra actions forward expectedRevision and sessionId for settings and workspace files', async () => {
  const state = buildInitialLiveSnapshot()
  state.activeSessionId = 'sess-default'
  const calls: Array<{ method: string; req: unknown }> = []

  const api = {
    settings: {
      describe: async () => ({ ok: true, data: { writable: true, namespaces: [] } }),
      update: async (req: unknown) => {
        calls.push({ method: 'settings.update', req })
        return { ok: true, data: {} }
      },
      mutate: async () => ({ ok: true, data: {} }),
    },
    models: {
      list: async () => ({ ok: true, data: [] }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      discover: async () => ({ ok: true, data: [] }),
      select: async () => ({ ok: true, data: {} }),
    },
    workspace: {
      diff: async () => ({ ok: true, data: [] }),
      files: async (req: unknown) => {
        calls.push({ method: 'workspace.files', req })
        const r = req as { dir?: string }
        if (r.dir === 'fail') return { ok: false, error: 'workspace-file/not-found' }
        return { ok: true, data: { path: r.dir ?? '', entries: [{ name: 'a.ts', type: 'file' }], truncated: false } }
      },
      readFile: async (req: unknown) => {
        calls.push({ method: 'workspace.readFile', req })
        const r = req as { path: string }
        if (r.path === 'bad.bin') return { ok: false, error: 'workspace-file/not-text' }
        return { ok: true, data: { text: 'console.log(1)', lines: 1, eof: true } }
      },
    },
  }

  const actions = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  })

  await actions.updateSettingsNamespace('local', 'agent-loop', { maxSteps: 30 }, 7)
  assert.deepEqual(calls[0], {
    method: 'settings.update',
    req: { nodeId: 'local', namespace: 'agent-loop', patch: { maxSteps: 30 }, expectedRevision: 7 },
  })

  const rootFiles = await actions.getWorkspaceFiles('local', '.')
  assert.deepEqual(calls[1], {
    method: 'workspace.files',
    req: { nodeId: 'local', sessionId: 'sess-default', dir: '' },
  })
  assert.deepEqual(rootFiles, [{ path: 'a.ts', name: 'a.ts', kind: 'file' }])

  const explicitSessionFiles = await actions.getWorkspaceFiles('local', 'src', 'sess-explicit')
  assert.deepEqual(calls[2], {
    method: 'workspace.files',
    req: { nodeId: 'local', sessionId: 'sess-explicit', dir: 'src' },
  })
  assert.deepEqual(explicitSessionFiles, [{ path: 'src/a.ts', name: 'a.ts', kind: 'file' }])

  await assert.rejects(() => actions.getWorkspaceFiles('local', 'fail', 'sess-explicit'), /workspace-file\/not-found/)

  const text = await actions.readWorkspaceFile('local', 'src/a.ts', 'sess-explicit')
  assert.equal(text, 'console.log(1)')
  assert.deepEqual(calls[4], {
    method: 'workspace.readFile',
    req: { nodeId: 'local', sessionId: 'sess-explicit', path: 'src/a.ts' },
  })

  await assert.rejects(() => actions.readWorkspaceFile('local', 'bad.bin', 'sess-explicit'), /workspace-file\/not-text/)
})
