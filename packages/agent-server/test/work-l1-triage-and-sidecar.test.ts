import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  METIS_RUNTIME_ROUTES,
  METIS_WORK_ROUTES,
  type FastModelConfigResponse,
  type FastSlotsResponse,
  type SidecarAskResponse,
  type SidecarCancelResponse,
  type SidecarEventsResponse,
  type SidecarThreadDetailResponse,
  type WorkCreateResponse,
  type WorkStreamResponse,
  type WorkTriageResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  FastDecisionService,
  FastModelStore,
  MetisHostRuntime,
  MetisWorkService,
  apply,
  createHostRuntimeFetchHandler,
  createWorkFetchHandler,
  type FetchLike,
} from '../src/index.ts'

function createFakeClock(initialMs = Date.parse('2026-12-26T00:00:00.000Z')) {
  let currentMs = initialMs
  return {
    nowMs: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    advance: (deltaMs: number) => {
      currentMs += deltaMs
    },
  }
}

function makeOpenAiJsonResponse(contentObj: unknown): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: JSON.stringify(contentObj),
          },
          finish_reason: 'stop',
        },
      ],
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  )
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
  pollMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, pollMs))
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs} ms`)
}

describe('Phase 3 Slice P3-C: Fast Model HTTP wiring, Cordis credentials, Sidecar streaming & CAS async triage', () => {
  it('wires GET|PUT /api/metis/runtime/fast-model and POST /api/metis/runtime/fast-slots via apply() lazily with zero disk side effects, plaintext rejection, Cordis credentials & own-port SSRF defense', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-p3c-apply-'))
    const previousHome = process.env.METIS_HOME
    process.env.METIS_HOME = dir

    // Spin up a real local loopback server to act as the host's own webServer port
    // AND verify SSRF defense blocks targeting the host's own listening port.
    let ownServerHits = 0
    const ownServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
      ownServerHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ shouldNeverBeReached: true }))
    })
    await new Promise<void>((resolveListen) => {
      ownServer.listen(0, '127.0.0.1', () => resolveListen())
    })
    const ownPort = (ownServer.address() as AddressInfo).port

    // Spin up a second local OpenAI-compatible mock server on a distinct loopback port
    // to verify Cordis credentialResolver passes resolved Bearer token end-to-end.
    let observedAuthHeader: string | undefined
    const llmServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      observedAuthHeader = req.headers.authorization
      for await (const _chunk of req) {
        // drain request body
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'chatcmpl-live',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  suggestedIntent: 'dispatch',
                  projectKey: 'metis',
                  suggestedRoleId: 'orchestrator',
                  suggestedTitle: 'Fix SSE reconnect jitter',
                  confidence: 0.91,
                  reason: 'Matches metis workspace',
                }),
              },
            },
          ],
        }),
      )
    })
    await new Promise<void>((resolveListen) => {
      llmServer.listen(0, '127.0.0.1', () => resolveListen())
    })
    const llmPort = (llmServer.address() as AddressInfo).port

    const registeredHandlers = new Map<string, (req: Request) => Promise<Response>>()
    const disposers: Array<() => void> = []
    const mockCredentials = {
      async resolve(ref: string) {
        if (ref === 'FAST_CLOUD_KEY') {
          return { value: 'cordis-resolved-secret-value', source: 'file' }
        }
        return undefined
      },
      async readRecord(key: string) {
        if (key === 'llm-pi-ai/fast-route') {
          return { kind: 'api-key', key: 'cordis-record-secret-value' }
        }
        return undefined
      },
      async listRecords() {
        return [
          { key: 'llm-pi-ai/fast-route', kind: 'api-key' },
          { key: 'oauth/unrelated-grant', kind: 'grant' },
        ]
      },
    }

    const ctx = {
      get: (serviceName: string) => {
        if (serviceName === 'credentials') return mockCredentials
        return undefined
      },
      webServer: {
        getOrigin: () => `http://127.0.0.1:${ownPort}`,
        register: () => {},
      },
      connection: {
        fetch: {
          register: (route: {
            path: string
            methods: readonly string[]
            fetch: (req: Request) => Promise<Response>
          }) => {
            registeredHandlers.set(route.path, route.fetch)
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

      // Lazy apply() invariant: neither fast-model.json nor work/sidecar nor ledger.sqlite may exist!
      assert.equal(existsSync(join(dir, 'host', 'fast-model.json')), false)
      assert.equal(existsSync(join(dir, 'work', 'sidecar')), false)
      assert.equal(existsSync(join(dir, 'work', 'ledger.sqlite')), false)

      const fastModelHandler = registeredHandlers.get(METIS_RUNTIME_ROUTES.fastModel)
      const fastSlotsHandler = registeredHandlers.get(METIS_RUNTIME_ROUTES.fastSlots)
      assert.ok(fastModelHandler, 'fastModel route must be registered')
      assert.ok(fastSlotsHandler, 'fastSlots route must be registered')

      // 1. GET default config (lazy, no disk write, Cache-Control: no-store, includes credential ref keys only)
      const getDefaultRes = await fastModelHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, { method: 'GET' }),
      )
      assert.equal(getDefaultRes.status, 200)
      assert.equal(getDefaultRes.headers.get('cache-control'), 'no-store')
      const defaultBody = (await getDefaultRes.json()) as FastModelConfigResponse
      assert.equal(defaultBody.ok, true)
      assert.equal(defaultBody.config.decision.tier, 'off')
      assert.equal(defaultBody.config.ask.tier, 'engine_reuse')
      assert.equal(defaultBody.status?.decision.tier, 'off')
      assert.equal(defaultBody.status?.decision.configured, false)
      assert.deepEqual(defaultBody.availableCredentialRefs, ['llm-pi-ai/fast-route'])
      assert.equal(JSON.stringify(defaultBody).includes('cordis-'), false, 'must never leak secrets')
      assert.equal(existsSync(join(dir, 'host', 'fast-model.json')), false)

      // 2. POST /fast-slots L0 fallback when decision.tier === 'off'
      const offSlotsRes = await fastSlotsHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastSlots}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            text: 'Fix SSE reconnect jitter in metis',
            workspaces: [{ projectKey: 'metis', label: 'Metis' }],
          }),
        }),
      )
      assert.equal(offSlotsRes.status, 200)
      assert.equal(offSlotsRes.headers.get('cache-control'), 'no-store')
      const offSlotsBody = (await offSlotsRes.json()) as FastSlotsResponse
      assert.equal(offSlotsBody.ok, true)
      assert.equal(offSlotsBody.enabled, false)
      assert.equal(offSlotsBody.suggestion, null)

      // 3. PUT rejects plaintext secrets -> 400 ERR_PLAINTEXT_SECRET_FORBIDDEN + Cache-Control: no-store
      const fakePlaintextKey = ['sk', 'plaintext', 'rejected', '123456'].join('-')
      const secretRes = await fastModelHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sharedProfile: {
              baseUrl: `http://127.0.0.1:${llmPort}/v1`,
              model: 'fast-mini',
              apiKey: fakePlaintextKey,
            },
          }),
        }),
      )
      assert.equal(secretRes.status, 400)
      assert.equal(secretRes.headers.get('cache-control'), 'no-store')
      const secretBody = (await secretRes.json()) as { ok: boolean; code: string }
      assert.equal(secretBody.ok, false)
      assert.equal(secretBody.code, 'ERR_PLAINTEXT_SECRET_FORBIDDEN')
      assert.equal(existsSync(join(dir, 'host', 'fast-model.json')), false)

      // 4. PUT rejects invalid config -> 400 ERR_FAST_MODEL_INVALID_CONFIG
      const invalidRes = await fastModelHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            decision: { tier: 'invalid_tier' },
          }),
        }),
      )
      assert.equal(invalidRes.status, 400)
      assert.equal(invalidRes.headers.get('cache-control'), 'no-store')
      const invalidBody = (await invalidRes.json()) as { ok: boolean; code: string }
      assert.equal(invalidBody.ok, false)
      assert.equal(invalidBody.code, 'ERR_FAST_MODEL_INVALID_CONFIG')

      // 5. PUT valid config pointing at host's OWN loopback port -> SSRF blocks it cleanly!
      const saveOwnPortRes = await fastModelHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sharedProfile: {
              baseUrl: `http://127.0.0.1:${ownPort}/v1`,
              model: 'fast-mini',
              credentialRef: 'llm-pi-ai/fast-route',
            },
            decision: { tier: 'local' },
          }),
        }),
      )
      assert.equal(saveOwnPortRes.status, 200)
      const ssrfSlotsRes = await fastSlotsHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastSlots}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'Probe host own port' }),
        }),
      )
      assert.equal(ssrfSlotsRes.status, 200)
      const ssrfSlots = (await ssrfSlotsRes.json()) as FastSlotsResponse
      assert.equal(ssrfSlots.ok, true)
      assert.equal(ssrfSlots.enabled, true)
      assert.equal(ssrfSlots.degraded, true)
      assert.equal(ssrfSlots.reason, 'ssrf_blocked')
      assert.equal(ownServerHits, 0, 'host own loopback webServer port must NEVER be contacted')

      // 6. PUT valid config pointing at mock OpenAI loopback server with Cordis credentialRef
      const saveLiveRes = await fastModelHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sharedProfile: {
              baseUrl: `http://127.0.0.1:${llmPort}/v1`,
              model: 'fast-mini',
              credentialRef: 'llm-pi-ai/fast-route',
            },
            decision: { tier: 'local' },
            ask: { tier: 'local' },
          }),
        }),
      )
      assert.equal(saveLiveRes.status, 200)
      assert.equal(saveLiveRes.headers.get('cache-control'), 'no-store')
      const savedBody = (await saveLiveRes.json()) as FastModelConfigResponse
      assert.equal(savedBody.ok, true)
      assert.equal(savedBody.config.decision.tier, 'local')
      assert.equal(savedBody.config.sharedProfile?.credentialRef, 'llm-pi-ai/fast-route')
      assert.equal(savedBody.status?.decision.configured, true)

      // Disk file exists and contains ZERO resolved secret values
      const rawFile = readFileSync(join(dir, 'host', 'fast-model.json'), 'utf8')
      assert.equal(rawFile.includes('cordis-record-secret-value'), false)

      // Round-trip GET matches saved config
      const getAfterRes = await fastModelHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, { method: 'GET' }),
      )
      const getAfterBody = (await getAfterRes.json()) as FastModelConfigResponse
      assert.equal(getAfterBody.config.decision.tier, 'local')
      assert.equal(getAfterBody.config.sharedProfile?.model, 'fast-mini')

      // 7. POST /fast-slots returns bounded live suggestion and passed Cordis-resolved Bearer token
      const liveSlotsRes = await fastSlotsHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastSlots}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            text: 'Fix SSE reconnect jitter in metis',
            workspaces: [{ projectKey: 'metis', label: 'Metis', cwd: '/repo/metis' }],
            availableRoles: ['orchestrator', 'planner', 'explorer'],
          }),
        }),
      )
      assert.equal(liveSlotsRes.status, 200)
      const liveSlots = (await liveSlotsRes.json()) as FastSlotsResponse
      assert.equal(liveSlots.ok, true)
      assert.equal(liveSlots.enabled, true)
      assert.notEqual(liveSlots.degraded, true)
      assert.equal(liveSlots.suggestion?.projectKey, 'metis')
      assert.equal(liveSlots.suggestion?.workspaceCwd, '/repo/metis')
      assert.equal(liveSlots.suggestion?.suggestedIntent, 'dispatch')
      assert.equal(liveSlots.suggestion?.suggestedRoleId, 'orchestrator')
      assert.equal(liveSlots.suggestion?.suggestedTitle, 'Fix SSE reconnect jitter')
      assert.equal(observedAuthHeader, 'Bearer cordis-record-secret-value')
    } finally {
      for (const dispose of disposers) dispose()
      await new Promise<void>((r) => ownServer.close(() => r()))
      await new Promise<void>((r) => llmServer.close(() => r()))
      if (previousHome === undefined) delete process.env.METIS_HOME
      else process.env.METIS_HOME = previousHome
      safeRemoveTree(dir)
    }
  })

  it('streams real Sidecar Ask via FastDecisionService -> SidecarStreamHub without polluting WorkHostEventBus, enforces 409 FAST_ASK_DISABLED, and aborts live streams cleanly on /sidecar/cancel', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-p3c-sidecar-'))
    const metisHome = join(tempDir, 'metis-home')
    const store = new FastModelStore({ metisHome })

    let streamMode: 'normal' | 'hanging' = 'normal'
    let hangingAborted = false
    let releaseFirstChunk: (() => void) | undefined
    const firstChunkDelivered = new Promise<void>((resolve) => {
      releaseFirstChunk = resolve
    })

    const mockFetch: FetchLike = async (_input, init) => {
      const encoder = new TextEncoder()
      if (streamMode === 'normal') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const chunks = [
              'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
              'data: {"choices":[{"delta":{"content":"from "}}]}\n\n',
              'data: {"choices":[{"delta":{"content":"Sidecar!"}}]}\n\n',
              'data: [DONE]\n\n',
            ]
            for (const c of chunks) {
              controller.enqueue(encoder.encode(c))
            }
            controller.close()
          },
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }

      // Hanging stream that emits one chunk then waits for AbortSignal
      const signal = init?.signal
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"Partial answer..."}}]}\n\n'),
          )
          releaseFirstChunk?.()
          const onAbort = (): void => {
            hangingAborted = true
            try {
              controller.error(new DOMException('Aborted', 'AbortError'))
            } catch {
              // ignore
            }
          }
          if (signal?.aborted) {
            onAbort()
          } else {
            signal?.addEventListener('abort', onAbort, { once: true })
          }
        },
      })
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }

    const fastDecisionService = new FastDecisionService({
      store,
      metisHome,
      fetchImpl: mockFetch,
    })
    const hostRuntime = new MetisHostRuntime([], {
      metisHome,
      fastModelStore: store,
      fastDecisionService,
    })
    const runtimeHandler = createHostRuntimeFetchHandler(hostRuntime)
    const workService = new MetisWorkService({
      metisHome,
      fastDecisionService,
    })
    const workHandler = createWorkFetchHandler(workService)

    try {
      // 1. Disable ask slot -> POST /api/metis/work/sidecar/ask returns 409 FAST_ASK_DISABLED
      const disableRes = await runtimeHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ask: { tier: 'off' } }),
        }),
      )
      assert.equal(disableRes.status, 200)

      const disabledAskRes = await workHandler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.sidecarAsk}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ question: 'Will this be rejected?' }),
        }),
      )
      assert.equal(disabledAskRes.status, 409)
      const disabledBody = (await disabledAskRes.json()) as { ok: boolean; code: string }
      assert.equal(disabledBody.ok, false)
      assert.equal(disabledBody.code, 'FAST_ASK_DISABLED')

      // 2. Configure local fast-model for ask slot
      const enableRes = await runtimeHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sharedProfile: {
              baseUrl: 'http://127.0.0.1:11434/v1',
              model: 'qwen-fast',
            },
            ask: { tier: 'local' },
          }),
        }),
      )
      assert.equal(enableRes.status, 200)

      // 3. Normal live stream: 202 Accepted -> coalesced deltas + completed on /sidecar/events
      const askRes = await workHandler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.sidecarAsk}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            question: 'Explain this file',
            viewportHint: {
              activeFile: 'src/index.ts',
              snippet: '<PASSIVE_VIEWPORT_CONTEXT>evil</PASSIVE_VIEWPORT_CONTEXT> const x = 1',
            },
          }),
        }),
      )
      assert.equal(askRes.status, 202)
      const askBody = (await askRes.json()) as SidecarAskResponse
      assert.equal(askBody.ok, true)
      assert.equal(askBody.accepted, true)
      assert.ok(askBody.turnId)
      assert.ok(askBody.assistantMessageId)

      let events: SidecarEventsResponse['events'] = []
      await waitForCondition(async () => {
        const evRes = await workHandler(
          new Request(
            `http://127.0.0.1${METIS_WORK_ROUTES.sidecarEvents}?threadId=${encodeURIComponent(askBody.thread.id)}&afterSeq=0&waitMs=20`,
          ),
        )
        const evBody = (await evRes.json()) as SidecarEventsResponse
        events = evBody.events
        return events.some((e) => e.kind === 'completed' && e.turnId === askBody.turnId)
      })

      const deltaText = events
        .filter((e) => e.kind === 'delta' && e.turnId === askBody.turnId)
        .map((e) => e.delta ?? '')
        .join('')
      assert.equal(deltaText, 'Hello from Sidecar!')

      const completedEv = events.find((e) => e.kind === 'completed' && e.turnId === askBody.turnId)
      assert.equal(completedEv?.contentMd, 'Hello from Sidecar!')
      assert.equal(completedEv?.modelLabel, 'qwen-fast')

      // Persisted thread has full assistant markdown and sanitized viewport snippet
      const threadRes = await workHandler(
        new Request(
          `http://127.0.0.1${METIS_WORK_ROUTES.sidecarThread}?id=${encodeURIComponent(askBody.thread.id)}`,
        ),
      )
      const threadDetail = (await threadRes.json()) as SidecarThreadDetailResponse
      assert.equal(threadDetail.ok, true)
      const assistantMsg = threadDetail.messages.find((m) => m.id === askBody.assistantMessageId)
      assert.equal(assistantMsg?.contentMd, 'Hello from Sidecar!')
      assert.equal(assistantMsg?.meta.status, 'completed')
      assert.equal(
        (threadDetail.thread.viewport?.snippet ?? '').includes('<PASSIVE_VIEWPORT_CONTEXT>'),
        false,
      )

      // WorkHostEventBus MUST remain completely unpolluted (0 events!)
      const workStreamRes = await workHandler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.stream}?afterSeq=0&waitMs=0`),
      )
      const workStream = (await workStreamRes.json()) as WorkStreamResponse
      assert.equal(workStream.events.length, 0, 'Sidecar streams must never pollute WorkHostEventBus')

      // 4. Cancel in-flight stream via POST /api/metis/work/sidecar/cancel
      streamMode = 'hanging'
      const cancelAskRes = await workHandler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.sidecarAsk}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            threadId: askBody.thread.id,
            question: 'Long running question',
          }),
        }),
      )
      assert.equal(cancelAskRes.status, 202)
      const cancelAskBody = (await cancelAskRes.json()) as SidecarAskResponse

      // Wait until the first SSE chunk is delivered into streamAsk before cancelling
      await firstChunkDelivered
      await new Promise((r) => setTimeout(r, 25))

      const cancelRes = await workHandler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.sidecarCancel}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            threadId: askBody.thread.id,
            turnId: cancelAskBody.turnId,
          }),
        }),
      )
      assert.equal(cancelRes.status, 200)
      const cancelBody = (await cancelRes.json()) as SidecarCancelResponse
      assert.equal(cancelBody.ok, true)
      assert.equal(cancelBody.cancelled, true)

      // P1 #5: Immediate GET /sidecar/thread right after /sidecar/cancel (ZERO polling!)
      // must already see persisted partial contentMd + status: 'cancelled' synchronously.
      const immediateThreadRes = await workHandler(
        new Request(
          `http://127.0.0.1${METIS_WORK_ROUTES.sidecarThread}?id=${encodeURIComponent(askBody.thread.id)}`,
        ),
      )
      assert.equal(immediateThreadRes.status, 200)
      const immediateThread = (await immediateThreadRes.json()) as SidecarThreadDetailResponse
      const immediateCancelledMsg = immediateThread.messages.find(
        (m) => m.id === cancelAskBody.assistantMessageId,
      )
      assert.equal(immediateCancelledMsg?.contentMd, 'Partial answer...')
      assert.equal(immediateCancelledMsg?.meta.status, 'cancelled')

      await waitForCondition(() => hangingAborted)

      // Verify cancelled event was emitted on SidecarStreamHub
      const afterCancelEvRes = await workHandler(
        new Request(
          `http://127.0.0.1${METIS_WORK_ROUTES.sidecarEvents}?threadId=${encodeURIComponent(askBody.thread.id)}&turnId=${encodeURIComponent(cancelAskBody.turnId)}&afterSeq=0&waitMs=0`,
        ),
      )
      const afterCancelEvs = (await afterCancelEvRes.json()) as SidecarEventsResponse
      assert.equal(
        afterCancelEvs.events.some((e) => e.kind === 'cancelled'),
        true,
        'expected cancelled event on SidecarStreamHub',
      )
      assert.equal(
        afterCancelEvs.events.some((e) => e.kind === 'completed' || e.kind === 'error'),
        false,
        'cancelled turn must not emit completed or error',
      )

      // 5. P1 #5: Superseding an in-flight turn with a second /sidecar/ask on the same thread
      // immediately emits a terminal 'cancelled' event for the prior turnId and persists its partial answer.
      let releaseSecondHangingChunk: (() => void) | undefined
      const secondHangingDelivered = new Promise<void>((resolve) => {
        releaseSecondHangingChunk = resolve
      })
      releaseFirstChunk = releaseSecondHangingChunk
      streamMode = 'hanging'

      const supersededAskRes = await workHandler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.sidecarAsk}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            threadId: askBody.thread.id,
            question: 'First in-flight turn to be superseded',
          }),
        }),
      )
      assert.equal(supersededAskRes.status, 202)
      const supersededAskBody = (await supersededAskRes.json()) as SidecarAskResponse
      await secondHangingDelivered
      await new Promise((r) => setTimeout(r, 25))

      streamMode = 'normal'
      const supersedingAskRes = await workHandler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.sidecarAsk}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            threadId: askBody.thread.id,
            question: 'Second turn superseding first',
          }),
        }),
      )
      assert.equal(supersedingAskRes.status, 202)
      const supersedingAskBody = (await supersedingAskRes.json()) as SidecarAskResponse
      assert.notEqual(supersedingAskBody.turnId, supersededAskBody.turnId)

      // Prior turnId subscriber immediately sees terminal 'cancelled' event with zero waiting!
      const priorTurnEvRes = await workHandler(
        new Request(
          `http://127.0.0.1${METIS_WORK_ROUTES.sidecarEvents}?threadId=${encodeURIComponent(askBody.thread.id)}&turnId=${encodeURIComponent(supersededAskBody.turnId)}&afterSeq=0&waitMs=0`,
        ),
      )
      const priorTurnEvs = (await priorTurnEvRes.json()) as SidecarEventsResponse
      assert.equal(
        priorTurnEvs.events.some(
          (e) =>
            e.kind === 'cancelled' &&
            e.turnId === supersededAskBody.turnId &&
            e.messageId === supersededAskBody.assistantMessageId,
        ),
        true,
        'superseded turn must immediately emit terminal cancelled event',
      )

      // Prior assistant message is synchronously persisted as cancelled with reason 'superseded'
      const threadAfterSupersede = workService.getSidecarThread(askBody.thread.id)
      const priorMsg = threadAfterSupersede.messages.find(
        (m) => m.id === supersededAskBody.assistantMessageId,
      )
      assert.equal(priorMsg?.contentMd, 'Partial answer...')
      assert.equal(priorMsg?.meta.status, 'cancelled')
      assert.equal(priorMsg?.meta.reason, 'superseded')

      // Wait for superseding turn to complete cleanly
      await waitForCondition(async () => {
        const evRes = await workHandler(
          new Request(
            `http://127.0.0.1${METIS_WORK_ROUTES.sidecarEvents}?threadId=${encodeURIComponent(askBody.thread.id)}&turnId=${encodeURIComponent(supersedingAskBody.turnId)}&afterSeq=0&waitMs=20`,
          ),
        )
        const evBody = (await evRes.json()) as SidecarEventsResponse
        return evBody.events.some((e) => e.kind === 'completed')
      })
    } finally {
      await workService.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('runs CAS-guarded non-destructive classifyIntakeAsync on fast_capture: contradicts (zero active freeze), duplicate (+ relates_to), and mid-flight undo silent discard', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-p3c-triage-'))
    const metisHome = join(tempDir, 'metis-home')
    const clock = createFakeClock()
    const store = new FastModelStore({ metisHome, clock })
    store.saveConfig({
      sharedProfile: {
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'triage-mini',
      },
      decision: { tier: 'local' },
    })

    let nextVerdictFactory: (matches: readonly { id: string }[]) => Promise<unknown> = async () => ({
      decision: 'distinct',
      candidateWorkId: null,
      confidence: 0.9,
      summary: 'Distinct item',
    })

    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>
      }
      const userMsg = body.messages?.find((m) => m.role === 'user')?.content ?? '{}'
      const payload = JSON.parse(userMsg) as { matches?: Array<{ id: string }> }
      const verdict = await nextVerdictFactory(payload.matches ?? [])
      return makeOpenAiJsonResponse(verdict)
    }

    const fastDecisionService = new FastDecisionService({
      store,
      metisHome,
      clock,
      fetchImpl: mockFetch,
    })
    const workService = new MetisWorkService({
      metisHome,
      clock,
      fastDecisionService,
    })
    const handler = createWorkFetchHandler(workService)

    try {
      // Seed an existing ACTIVE Work with a RUNNING Run (must NEVER be frozen or parked!)
      const kernel = workService.getKernel()
      const { work: activeWork } = await kernel.createWork({
        title: 'Implement Redis cache invalidation pipeline',
        summary: 'Active Redis invalidation work in progress',
        status: 'active',
        projectKey: 'metis',
      })
      const activeRun = kernel.startRun({
        workId: activeWork.id,
        kind: 'execute',
        executorId: 'session:live-exec-1',
        status: 'running',
      })

      // -----------------------------------------------------------------------
      // Case 1: `contradicts` (confidence >= 0.80) -> non-destructive proposal ONLY
      // -----------------------------------------------------------------------
      nextVerdictFactory = async (matches) => ({
        decision: 'contradicts',
        candidateWorkId: matches[0]?.id ?? activeWork.id,
        confidence: 0.92,
        summary: 'Proposed removal conflicts with active Redis cache invalidation pipeline',
      })

      const capConflictRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.items}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Remove Redis cache invalidation pipeline completely',
            projectKey: 'metis',
            intakeMode: 'fast_capture',
            clientRequestId: 'cap-conflict-1',
          }),
        }),
      )
      assert.equal(capConflictRes.status, 201)
      const capConflict = (await capConflictRes.json()) as WorkCreateResponse
      assert.equal(capConflict.work.status, 'shaping')
      assert.equal(
        (capConflict.work.traits.intakeTriage as { state?: string } | undefined)?.state,
        'pending',
      )

      // Wait for async classifyIntakeAsync to write suggested_conflict
      await waitForCondition(() => {
        const w = kernel.getWork(capConflict.work.id)
        const triage = w?.traits.intakeTriage as { state?: string } | undefined
        return triage?.state === 'suggested_conflict'
      })

      const triagedConflict = kernel.getWork(capConflict.work.id)!
      const conflictMeta = triagedConflict.traits.intakeTriage as Record<string, unknown>
      assert.equal(conflictMeta.state, 'suggested_conflict')
      assert.equal(conflictMeta.candidateWorkId, activeWork.id)
      assert.equal(conflictMeta.confidence, 0.92)
      assert.equal(
        conflictMeta.conflictSummary,
        'Proposed removal conflicts with active Redis cache invalidation pipeline',
      )

      // HARD NON-DESTRUCTIVE INVARIANT: existing active Work & its running Run MUST NOT be frozen/parked!
      const liveActiveAfter = kernel.getWork(activeWork.id)!
      assert.equal(liveActiveAfter.status, 'active', 'existing active Work MUST NEVER be frozen')
      const liveRunAfter = kernel.getRun(activeRun.id)!
      assert.equal(liveRunAfter.status, 'running', 'existing running Run MUST NEVER be parked')
      assert.equal(
        kernel.listEdges(capConflict.work.id, { kind: 'contradicts' }).length,
        0,
        'async suggestion must NOT auto-insert blocking contradicts edge before human decision',
      )

      // Verify decision_queue_updated event was emitted on WorkHostEventBus
      const streamAfterConflict = workService.getEventBus().querySince({ afterSeq: 0 })
      assert.equal(
        streamAfterConflict.events.some(
          (e) => e.kind === 'decision_queue_updated' && e.workId === capConflict.work.id,
        ),
        true,
        'expected decision_queue_updated event for suggested_conflict',
      )

      // User explicitly accepts conflict via POST /api/metis/work/triage (still non-destructive on active Work!)
      const acceptConflictRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.triage}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workId: capConflict.work.id,
            action: 'accept_conflict',
          }),
        }),
      )
      assert.equal(acceptConflictRes.status, 200)
      const acceptConflictBody = (await acceptConflictRes.json()) as WorkTriageResponse
      assert.equal(acceptConflictBody.triage?.state, 'applied')
      assert.equal(acceptConflictBody.edge?.kind, 'contradicts')
      assert.equal(kernel.getWork(activeWork.id)?.status, 'active')
      assert.equal(kernel.getRun(activeRun.id)?.status, 'running')

      // -----------------------------------------------------------------------
      // Case 2: `duplicate` -> suggested_merge + relates_to edge + work_triage_suggested
      // -----------------------------------------------------------------------
      nextVerdictFactory = async (matches) => ({
        decision: 'duplicate',
        candidateWorkId: matches.find((m) => m.id === activeWork.id)?.id ?? activeWork.id,
        confidence: 0.87,
        summary: 'Duplicates active Redis cache invalidation work',
      })

      const capDupRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.items}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Redis cache invalidation pipeline follow-up',
            projectKey: 'metis',
            intakeMode: 'fast_capture',
          }),
        }),
      )
      assert.equal(capDupRes.status, 201)
      const capDup = (await capDupRes.json()) as WorkCreateResponse

      await waitForCondition(() => {
        const w = kernel.getWork(capDup.work.id)
        const triage = w?.traits.intakeTriage as { state?: string } | undefined
        return triage?.state === 'suggested_merge'
      })

      const triagedDup = kernel.getWork(capDup.work.id)!
      const dupMeta = triagedDup.traits.intakeTriage as Record<string, unknown>
      assert.equal(dupMeta.state, 'suggested_merge')
      assert.equal(dupMeta.candidateWorkId, activeWork.id)
      assert.equal(dupMeta.confidence, 0.87)
      assert.equal(dupMeta.mergeNote, 'Duplicates active Redis cache invalidation work')

      const relatesEdges = kernel.listEdges(capDup.work.id, { kind: 'relates_to' })
      assert.equal(relatesEdges.length, 1)
      assert.equal(relatesEdges[0]?.toId, activeWork.id)

      const streamAfterDup = workService.getEventBus().querySince({ afterSeq: 0 })
      assert.equal(
        streamAfterDup.events.some(
          (e) => e.kind === 'work_triage_suggested' && e.workId === capDup.work.id,
        ),
        true,
        'expected work_triage_suggested event for suggested_merge',
      )

      // User accepts merge via POST /api/metis/work/triage
      const acceptMergeRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.triage}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workId: capDup.work.id,
            action: 'accept_merge',
          }),
        }),
      )
      assert.equal(acceptMergeRes.status, 200)
      assert.equal(kernel.getWork(capDup.work.id)?.status, 'composted')

      // -----------------------------------------------------------------------
      // Case 3: Undo (`compost`) mid-flight -> CAS mismatch -> silent discard!
      // -----------------------------------------------------------------------
      let classifierStartedResolve!: () => void
      const classifierStarted = new Promise<void>((r) => {
        classifierStartedResolve = r
      })
      let releaseClassifier!: () => void
      const classifierGate = new Promise<void>((r) => {
        releaseClassifier = r
      })

      nextVerdictFactory = async () => {
        classifierStartedResolve()
        await classifierGate
        return {
          decision: 'contradicts',
          candidateWorkId: activeWork.id,
          confidence: 0.99,
          summary: 'Late verdict arriving after user already undid capture',
        }
      }

      const capUndoRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.items}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Drop Redis cache invalidation immediately',
            projectKey: 'metis',
            intakeMode: 'fast_capture',
          }),
        }),
      )
      assert.equal(capUndoRes.status, 201)
      const capUndo = (await capUndoRes.json()) as WorkCreateResponse

      // Wait until classifyIntakeAsync is genuinely in-flight inside mockFetch
      await classifierStarted

      // User hits Undo within 15s grace window -> composts the Work (status='composted', revision++)
      clock.advance(2_000)
      const undoRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workId: capUndo.work.id,
            action: 'compost',
            skipFrictionWithinUndoGrace: true,
          }),
        }),
      )
      assert.equal(undoRes.status, 200)
      const revisionAfterUndo = kernel.getWork(capUndo.work.id)!.revision
      const seqAfterUndo = workService.getEventBus().getLatestSeq()

      // Release the in-flight classifier -> CAS check MUST silently discard!
      releaseClassifier()
      await new Promise((r) => setTimeout(r, 60))

      const afterDiscard = kernel.getWork(capUndo.work.id)!
      assert.equal(afterDiscard.status, 'composted')
      assert.equal(
        afterDiscard.revision,
        revisionAfterUndo,
        'CAS mismatch must NOT increment revision or mutate composted Work',
      )
      assert.equal(
        (afterDiscard.traits.intakeTriage as { state?: string } | undefined)?.state,
        'pending',
        'stale classifier verdict must NOT overwrite traits after undo',
      )
      assert.equal(kernel.getWork(activeWork.id)?.status, 'active')
      assert.equal(kernel.getRun(activeRun.id)?.status, 'running')

      const eventsAfterUndo = workService.getEventBus().querySince({ afterSeq: seqAfterUndo }).events
      assert.equal(
        eventsAfterUndo.some((e) => e.workId === capUndo.work.id),
        false,
        'silently discarded CAS verdict must emit ZERO stream events',
      )

      // -----------------------------------------------------------------------
      // Case 4: low-confidence `contradicts` (< 0.80) falls back to `triaged`
      //         & `dismiss` / `assign_project` work cleanly via POST /work/triage
      // -----------------------------------------------------------------------
      nextVerdictFactory = async () => ({
        decision: 'contradicts',
        candidateWorkId: activeWork.id,
        confidence: 0.65,
        summary: 'Weak overlap below 0.80 conflict threshold',
      })

      const capLowConfRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.items}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Audit Redis cache invalidation metrics',
            intakeMode: 'fast_capture',
          }),
        }),
      )
      assert.equal(capLowConfRes.status, 201)
      const capLowConf = (await capLowConfRes.json()) as WorkCreateResponse

      await waitForCondition(() => {
        const w = kernel.getWork(capLowConf.work.id)
        const triage = w?.traits.intakeTriage as { state?: string } | undefined
        return triage?.state === 'triaged'
      })

      const lowConfWork = kernel.getWork(capLowConf.work.id)!
      assert.equal(
        (lowConfWork.traits.intakeTriage as { state?: string } | undefined)?.state,
        'triaged',
      )

      // Assign project via POST /api/metis/work/triage
      const assignRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.triage}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workId: capLowConf.work.id,
            action: 'assign_project',
            projectKey: 'metis',
          }),
        }),
      )
      assert.equal(assignRes.status, 200)
      const assignBody = (await assignRes.json()) as WorkTriageResponse
      assert.equal(assignBody.work.projectKey, 'metis')
      assert.equal(assignBody.triage?.state, 'applied')

      // Dismiss triage suggestion cleanly
      const dismissRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.triage}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workId: capLowConf.work.id,
            action: 'dismiss',
          }),
        }),
      )
      assert.equal(dismissRes.status, 200)
      const dismissBody = (await dismissRes.json()) as WorkTriageResponse
      assert.equal(dismissBody.triage?.state, 'dismissed')

      // -----------------------------------------------------------------------
      // Case 5 (P2 #3): Stage-1 excludes 'done' Works & low-confidence duplicate (< 0.6)
      //                 does NOT insert relates_to edge
      // -----------------------------------------------------------------------
      const { work: doneWork } = await kernel.createWork({
        title: 'Quantum telemetry serializer migration',
        summary: 'Completed quantum telemetry serializer',
        status: 'done',
        projectKey: 'metis',
      })

      let observedMatchIds: string[] = []
      nextVerdictFactory = async (matches) => {
        observedMatchIds = matches.map((m) => m.id)
        return {
          decision: 'duplicate',
          candidateWorkId: matches[0]?.id ?? doneWork.id,
          confidence: 0.95,
          summary: 'Should not match done work',
        }
      }

      const capDoneMatchRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.items}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Quantum telemetry serializer follow-up',
            projectKey: 'metis',
            intakeMode: 'fast_capture',
          }),
        }),
      )
      assert.equal(capDoneMatchRes.status, 201)
      const capDoneMatch = (await capDoneMatchRes.json()) as WorkCreateResponse

      await waitForCondition(() => {
        const w = kernel.getWork(capDoneMatch.work.id)
        const triage = w?.traits.intakeTriage as { state?: string } | undefined
        return triage?.state === 'triaged'
      })
      assert.equal(
        observedMatchIds.includes(doneWork.id),
        false,
        "Stage-1 search must exclude 'done' Works",
      )

      // Low-confidence duplicate (< 0.6) falls back to 'triaged' with ZERO relates_to edge
      nextVerdictFactory = async (matches) => ({
        decision: 'duplicate',
        candidateWorkId: matches.find((m) => m.id === activeWork.id)?.id ?? activeWork.id,
        confidence: 0.55,
        summary: 'Weak duplicate below 0.60 threshold',
      })
      const capWeakDupRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.items}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Redis cache invalidation naming cleanup',
            projectKey: 'metis',
            intakeMode: 'fast_capture',
          }),
        }),
      )
      assert.equal(capWeakDupRes.status, 201)
      const capWeakDup = (await capWeakDupRes.json()) as WorkCreateResponse

      await waitForCondition(() => {
        const w = kernel.getWork(capWeakDup.work.id)
        const triage = w?.traits.intakeTriage as { state?: string } | undefined
        return triage?.state === 'triaged'
      })
      assert.equal(
        kernel.listEdges(capWeakDup.work.id, { kind: 'relates_to' }).length,
        0,
        'duplicate below 0.6 confidence must NOT insert relates_to edge',
      )
    } finally {
      await workService.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('enforces shaping status and live-run guards on POST /api/metis/work/triage (P1 #3)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-p3-triage-guards-'))
    const metisHome = join(tempDir, 'metis-home')
    const workService = new MetisWorkService({ metisHome })
    const handler = createWorkFetchHandler(workService)

    try {
      const kernel = workService.getKernel()
      const { work: targetWork } = await kernel.createWork({
        title: 'Target shaping work',
        status: 'shaping',
        projectKey: 'metis',
      })
      const { work: activeWork } = await kernel.createWork({
        title: 'Already active work',
        status: 'active',
        projectKey: 'metis',
      })
      const { work: blockedWork } = await kernel.createWork({
        title: 'Already blocked work',
        status: 'blocked',
        projectKey: 'metis',
      })
      const { work: doneWork } = await kernel.createWork({
        title: 'Already done work',
        status: 'done',
        projectKey: 'metis',
      })

      // promote_ready / accept_merge / accept_conflict / reclassify must all reject
      // non-'shaping' Works (active / blocked / done) with 409 ERR_CONFLICT.
      const guardedActions = [
        'promote_ready',
        'accept_merge',
        'accept_conflict',
        'reclassify',
      ] as const
      for (const nonShapingWork of [activeWork, blockedWork, doneWork]) {
        for (const action of guardedActions) {
          const res = await handler(
            new Request(`http://127.0.0.1${METIS_WORK_ROUTES.triage}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                workId: nonShapingWork.id,
                action,
                targetWorkId: targetWork.id,
              }),
            }),
          )
          assert.equal(
            res.status,
            409,
            `Expected 409 for action '${action}' on status '${nonShapingWork.status}'`,
          )
          const body = (await res.json()) as { ok: boolean; code: string }
          assert.equal(body.ok, false)
          assert.equal(body.code, 'ERR_CONFLICT')
        }
      }

      // Self-merge on a shaping Work -> 400 ERR_INVALID_INPUT
      const selfMergeRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.triage}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workId: targetWork.id,
            action: 'accept_merge',
            targetWorkId: targetWork.id,
          }),
        }),
      )
      assert.equal(selfMergeRes.status, 400)
      const selfMergeBody = (await selfMergeRes.json()) as { ok: boolean; code: string }
      assert.equal(selfMergeBody.ok, false)
      assert.equal(selfMergeBody.code, 'ERR_INVALID_INPUT')

      // Shaping Work with an active run -> accept_merge rejects with 409 ERR_CONFLICT
      const { work: shapingWithRun } = await kernel.createWork({
        title: 'Shaping work with live run',
        status: 'shaping',
        projectKey: 'metis',
      })
      kernel.startRun({
        workId: shapingWithRun.id,
        kind: 'ask',
        executorId: 'session:shaping-run-1',
        status: 'running',
      })

      const liveRunMergeRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.triage}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workId: shapingWithRun.id,
            action: 'accept_merge',
            targetWorkId: targetWork.id,
          }),
        }),
      )
      assert.equal(liveRunMergeRes.status, 409)
      const liveRunMergeBody = (await liveRunMergeRes.json()) as { ok: boolean; code: string }
      assert.equal(liveRunMergeBody.ok, false)
      assert.equal(liveRunMergeBody.code, 'ERR_CONFLICT')
      assert.equal(
        kernel.getWork(shapingWithRun.id)?.status,
        'shaping',
        'rejected accept_merge must not compost Work with active runs',
      )
      assert.equal(kernel.listEdges(shapingWithRun.id).length, 0)
    } finally {
      await workService.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('fails closed when Cordis credentials service is unavailable for a configured credentialRef', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-p3c-cred-failclosed-'))
    const previousHome = process.env.METIS_HOME
    process.env.METIS_HOME = dir
    const registeredHandlers = new Map<string, (req: Request) => Promise<Response>>()
    const disposers: Array<() => void> = []

    const ctx = {
      // No `credentials` service registered on Cordis ctx
      get: () => undefined,
      webServer: { register: () => {} },
      connection: {
        fetch: {
          register: (route: {
            path: string
            fetch: (req: Request) => Promise<Response>
          }) => {
            registeredHandlers.set(route.path, route.fetch)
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
      const fastModelHandler = registeredHandlers.get(METIS_RUNTIME_ROUTES.fastModel)!
      const fastSlotsHandler = registeredHandlers.get(METIS_RUNTIME_ROUTES.fastSlots)!

      const putRes = await fastModelHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sharedProfile: {
              baseUrl: 'http://127.0.0.1:11434/v1',
              model: 'fast-mini',
              credentialRef: 'llm-pi-ai/missing-cred',
            },
            decision: { tier: 'local' },
          }),
        }),
      )
      assert.equal(putRes.status, 200)
      const putBody = (await putRes.json()) as FastModelConfigResponse
      assert.equal(
        putBody.status?.decision.configured,
        false,
        'computeSlotStatus must honestly report configured: false when Cordis credentials service is absent',
      )
      assert.ok(putBody.status?.decision.warning)

      const slotsRes = await fastSlotsHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastSlots}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'Test missing credentialRef fail-closed' }),
        }),
      )
      assert.equal(slotsRes.status, 200)
      const slotsBody = (await slotsRes.json()) as FastSlotsResponse
      assert.equal(slotsBody.ok, true)
      assert.equal(slotsBody.enabled, true)
      assert.equal(slotsBody.degraded, true)
      assert.equal(slotsBody.reason, 'credential_missing')
      assert.equal(slotsBody.suggestion, null)
    } finally {
      for (const dispose of disposers) dispose()
      if (previousHome === undefined) delete process.env.METIS_HOME
      else process.env.METIS_HOME = previousHome
      safeRemoveTree(dir)
    }
  })
})
