import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_ROUTES,
  INTERNAL_CAPABILITIES_BASE_PATH,
  MAX_WORK_HTTP_BODY_BYTES,
  MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES,
  METIS_WORK_ROUTE_DEFS,
  METIS_RUNTIME_ROUTES,
  METIS_WORK_ROUTES,
  WORKSPACE_FILE_PATH,
  apply,
} from '../src/index.ts'

test('apply registers every ACP, Metis host runtime, and Metis Work route lazily without opening SQLite', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-acp-route-reg-'))
  const previousHome = process.env.METIS_HOME
  process.env.METIS_HOME = dir
  const registered = new Map<string, readonly string[]>()
  const webServerRoutes: Array<{ readonly kind: string; readonly path: string }> = []
  const disposers: Array<() => void> = []
  const ctx = {
    webServer: {
      register: (route: { kind: string; path: string }) => {
        webServerRoutes.push({ kind: route.kind, path: route.path })
      },
    },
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
    assert.deepEqual(
      registered.get(ACP_ROUTES.diagnostics),
      ['GET'],
    )
    for (const path of Object.values(METIS_RUNTIME_ROUTES)) {
      assert.ok(
        registered.has(path),
        `missing fetch route registration for ${path}`,
      )
    }
    assert.equal(Object.keys(METIS_RUNTIME_ROUTES).length, 39)
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.engines), ['GET'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.quotas), ['GET', 'POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.mcpCatalog), ['GET', 'POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.roles), ['GET', 'PUT', 'DELETE'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.skills), ['GET', 'PUT', 'DELETE'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.skillsInstall), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.skillsCheckUpdates), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.skillsUpdate), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.skillsDiscoverLocal), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.skillsAudit), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.permissionsBaseline), ['GET', 'PUT'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.envSettings), ['GET', 'PUT'])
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
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionQueue), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionCancel), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionConfig), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionPermission), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionPermissionMode), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionGrants), ['GET', 'POST', 'DELETE'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionQuestion), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionArchive), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionRestore), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionDelete), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionFork), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionRewind), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionEvents), ['GET'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionAttachment), ['GET'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.sessionArtifacts), ['GET'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.defaultModel), ['GET', 'PUT'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.fastModel), ['GET', 'PUT'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.fastSlots), ['POST'])
    assert.deepEqual(registered.get(METIS_RUNTIME_ROUTES.runtimeDrain), ['GET', 'POST'])

    // Verify all 32 exact static Metis Work OS routes are registered (and zero Chief v1 routes)
    for (const path of Object.values(METIS_WORK_ROUTES)) {
      assert.ok(
        registered.has(path),
        `missing fetch route registration for ${path}`,
      )
    }
    assert.equal(Object.keys(METIS_WORK_ROUTES).length, 32)
    assert.equal(
      [...registered.keys()].some((path) => path.includes('/api/metis/chief')),
      false,
      'Chief v1 routes must be completely retired',
    )
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.digest), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.items), ['GET', 'POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.item), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.itemUpdate), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.action), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.graph), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.edges), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.artifact), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.events), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.ask), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.askStatus), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.askPromote), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.hygiene), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.mount), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.recall), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.lens), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.checkin), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.evolve), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.bridge), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.bind), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.coordinator), ['GET', 'POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.packs), ['GET', 'POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.stream), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.dispatch), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.triage), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.sidecarAsk), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.sidecarCancel), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.sidecarEvents), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.sidecarPromote), ['POST'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.sidecarThreads), ['GET'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.sidecarThread), ['GET', 'DELETE'])
    assert.deepEqual(registered.get(METIS_WORK_ROUTES.autopilot), ['GET', 'POST'])
    assert.deepEqual(registered.get(WORKSPACE_FILE_PATH), ['GET', 'PUT'])

    // Critical lazy-open invariant: apply() must NOT eagerly create ledger.sqlite, acp-sessions/index.sqlite, work/sidecar, or Phase 2A/2B dirs
    assert.equal(existsSync(join(dir, 'work', 'ledger.sqlite')), false)
    assert.equal(existsSync(join(dir, 'acp-sessions', 'index.sqlite')), false)
    assert.equal(existsSync(join(dir, 'work', 'sidecar')), false)
    assert.equal(existsSync(join(dir, 'roles')), false)
    assert.equal(existsSync(join(dir, 'acp-overlay')), false)
    assert.equal(existsSync(join(dir, 'runtime', 'agy-policies')), false)
    assert.equal(existsSync(join(dir, 'sessions-meta.json')), false)
    assert.equal(existsSync(join(dir, 'host', 'env-settings.json')), false)
    assert.equal(existsSync(join(dir, 'tmp', 'terminal')), false)
    assert.equal(existsSync(join(dir, 'artifacts')), false)
    // Security invariant (M1): /api/metis/internal/capabilities MUST NOT be registered
    // on the tunneled webServer or fetch routes (always uses dedicated ephemeral 127.0.0.1:0 listener)
    assert.equal(
      webServerRoutes.some((r) => r.path === INTERNAL_CAPABILITIES_BASE_PATH),
      false,
      'internal capabilities bridge MUST NOT be mounted on tunneled webServer',
    )
    assert.equal(
      registered.has(INTERNAL_CAPABILITIES_BASE_PATH),
      false,
      'internal capabilities bridge MUST NOT be registered on connection.fetch',
    )
    // Verify in-process DSH services are attached on plain mock ctx
    assert.equal(typeof (ctx as Record<string, unknown>).metisSessionPolicy, 'object')
    assert.equal(typeof (ctx as Record<string, unknown>).metisEnvResolver, 'object')
    assert.equal(typeof (ctx as Record<string, unknown>).metisTerminalService, 'object')
    assert.equal(typeof (ctx as Record<string, unknown>).metisDelegationService, 'object')
    assert.equal(typeof (ctx as Record<string, unknown>).metisConfigService, 'object')
    assert.equal(typeof (ctx as Record<string, unknown>).metisLifecycleCoordinator, 'object')
    assert.equal(typeof (ctx as Record<string, unknown>).metisWorkService, 'object')
    assert.equal((ctx as Record<string, unknown>).metisChiefService, undefined)
  } finally {
    for (const dispose of disposers) dispose()
    if (previousHome === undefined) delete process.env.METIS_HOME
    else process.env.METIS_HOME = previousHome
    safeRemoveTree(dir)
  }
})

test('apply registers metisEnvResolver, metisTerminalService, metisDelegationService, metisConfigService, and metisSessionPolicy via Cordis ctx.provide when available', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-cordis-provide-'))
  const previousHome = process.env.METIS_HOME
  process.env.METIS_HOME = dir
  const provided = new Map<string, unknown>()
  const webServerRoutes: Array<{ readonly path: string }> = []
  const disposers: Array<() => void> = []
  const ctx = {
    provide: (name: string, value: unknown) => {
      provided.set(name, value)
      return () => {
        provided.delete(name)
      }
    },
    webServer: {
      register: (route: { path: string }) => {
        webServerRoutes.push({ path: route.path })
      },
    },
    connection: {
      fetch: {
        register: () => {},
      },
    },
    effect: (fn: () => unknown) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
    },
  }

  try {
    apply(ctx, {})
    assert.equal(typeof provided.get('metisSessionPolicy'), 'object')
    assert.equal(typeof provided.get('metisEnvResolver'), 'object')
    assert.equal(typeof provided.get('metisTerminalService'), 'object')
    assert.equal(typeof provided.get('metisDelegationService'), 'object')
    assert.equal(typeof provided.get('metisConfigService'), 'object')
    assert.equal(typeof provided.get('metisLifecycleCoordinator'), 'object')
    assert.equal(typeof provided.get('metisWorkService'), 'object')
    assert.equal(provided.get('metisChiefService'), undefined)
    assert.equal(
      webServerRoutes.some((r) => r.path === INTERNAL_CAPABILITIES_BASE_PATH),
      false,
      'internal capabilities bridge MUST NOT be mounted on ctx.webServer',
    )
  } finally {
    for (const dispose of disposers) dispose()
    if (previousHome === undefined) delete process.env.METIS_HOME
    else process.env.METIS_HOME = previousHome
    safeRemoveTree(dir)
  }
})

test('fallback ctx.webServer.register enforces 401/403 owner auth and 2 MiB body cap on /api/metis/work/*', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-work-fallback-auth-'))
  const previousHome = process.env.METIS_HOME
  process.env.METIS_HOME = dir
  const handlers = new Map<
    string,
    (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
  >()
  const disposers: Array<() => void> = []

  type AdmissionResult =
    | { readonly rejection: 401 | 403 }
    | { readonly peer: { readonly principal: { readonly kind: string } } }

  let nextAdmission: AdmissionResult = { rejection: 401 }

  const ctx = {
    webServer: {
      register: (route: {
        path: string
        handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
      }) => {
        handlers.set(route.path, route.handler)
      },
    },
    connection: {
      admit: () => nextAdmission,
    },
    effect: (fn: () => unknown) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
    },
  }

  const invokeRoute = async (
    path: string,
    method: string,
    bodyChunks?: readonly Buffer[],
    headers?: Record<string, string>,
  ): Promise<{ readonly status: number; readonly headers: Record<string, string>; readonly body: string }> => {
    const handler = handlers.get(path)
    assert.ok(handler, `missing fallback handler for ${path}`)
    const req = Readable.from(bodyChunks ?? []) as unknown as IncomingMessage
    req.method = method
    req.url = path
    req.headers = headers ?? {}

    const resEmitter = new EventEmitter()
    let status = 200
    let responseHeaders: Record<string, string> = {}
    let body = ''
    let writableEnded = false
    const res = Object.assign(resEmitter, {
      destroyed: false,
      get writableEnded() {
        return writableEnded
      },
      writeHead(code: number, hdrs?: Record<string, string>) {
        status = code
        responseHeaders = hdrs ?? {}
        return res
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        }
        writableEnded = true
        resEmitter.emit('close')
        return res
      },
    }) as unknown as ServerResponse

    await handler(req, res)
    return { status, headers: responseHeaders, body }
  }

  try {
    apply(ctx, {})

    for (const path of Object.values(METIS_WORK_ROUTES)) {
      assert.ok(handlers.has(path), `missing fallback webServer registration for ${path}`)
    }

    // 1. Unauthenticated (401) rejected on /api/metis/work/* without touching SQLite
    nextAdmission = { rejection: 401 }
    const unauth = await invokeRoute(METIS_WORK_ROUTES.digest, 'GET')
    assert.equal(unauth.status, 401)
    assert.equal(unauth.body, 'unauthorized')
    assert.equal(unauth.headers['cache-control'], 'no-store')
    assert.equal(existsSync(join(dir, 'work', 'ledger.sqlite')), false)

    // 2. Admission 403 rejected
    nextAdmission = { rejection: 403 }
    const forbidden = await invokeRoute(METIS_WORK_ROUTES.items, 'GET')
    assert.equal(forbidden.status, 403)
    assert.equal(forbidden.body, 'forbidden')

    // 3. Authenticated non-owner principal rejected with 403
    nextAdmission = { peer: { principal: { kind: 'guest' } } }
    const nonOwner = await invokeRoute(METIS_WORK_ROUTES.action, 'POST', [
      Buffer.from(JSON.stringify({ workId: 'wrk_1', action: 'approve' })),
    ])
    assert.equal(nonOwner.status, 403)
    assert.equal(nonOwner.body, 'forbidden')
    assert.equal(existsSync(join(dir, 'work', 'ledger.sqlite')), false)

    // 4. Owner principal passes through to Work handler (200)
    nextAdmission = { peer: { principal: { kind: 'owner' } } }
    const okDigest = await invokeRoute(METIS_WORK_ROUTES.digest, 'GET')
    assert.equal(okDigest.status, 200)
    const digestPayload = JSON.parse(okDigest.body) as { ok: boolean }
    assert.equal(digestPayload.ok, true)

    // 5. Fallback bridge enforces dedicated 2 MiB body cap on /api/metis/work/* -> 413 PAYLOAD_TOO_LARGE
    const oversizedBuf = Buffer.alloc(MAX_WORK_HTTP_BODY_BYTES + 2048, 'a')
    const tooLarge = await invokeRoute(METIS_WORK_ROUTES.items, 'POST', [oversizedBuf])
    assert.equal(tooLarge.status, 413)
    const tooLargePayload = JSON.parse(tooLarge.body) as { ok: boolean; code: string }
    assert.equal(tooLargePayload.ok, false)
    assert.equal(tooLargePayload.code, 'PAYLOAD_TOO_LARGE')

    // 6. Multimodal Work routes (dispatch / sidecar ask) opt into the larger body cap
    const dispatchDef = METIS_WORK_ROUTE_DEFS.find(
      (def) => def.path === METIS_WORK_ROUTES.dispatch,
    )
    const sidecarAskDef = METIS_WORK_ROUTE_DEFS.find(
      (def) => def.path === METIS_WORK_ROUTES.sidecarAsk,
    )
    assert.equal(dispatchDef?.maxBodyBytes, MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES)
    assert.equal(sidecarAskDef?.maxBodyBytes, MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES)
    const aboveDefaultCap = await invokeRoute(METIS_WORK_ROUTES.dispatch, 'POST', [
      Buffer.from(
        JSON.stringify({
          title: 'multimodal dispatch',
          cwd: '/tmp/not-registered',
          padding: 'a'.repeat(MAX_WORK_HTTP_BODY_BYTES + 1024),
        }),
      ),
    ])
    assert.notEqual(
      aboveDefaultCap.status,
      413,
      'dispatch must accept bodies above the 2 MiB default cap through the fallback webServer adapter',
    )
  } finally {
    for (const dispose of disposers) dispose()
    if (previousHome === undefined) delete process.env.METIS_HOME
    else process.env.METIS_HOME = previousHome
    safeRemoveTree(dir)
  }
})
