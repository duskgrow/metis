import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_ROUTES,
  MetisAcpService,
  createAcpFetchHandler,
} from '../src/acp-service.ts'

function createMultimodalFakeAcpChild(
  capturedPrompts: Array<unknown>,
): ManagedChildProcess {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  let sessionSeq = 0
  const send = (frame: Record<string, unknown>) => {
    agentToClient.write(JSON.stringify(frame) + '\n')
  }

  let buf = ''
  clientToAgent.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx = buf.indexOf('\n')
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) {
        idx = buf.indexOf('\n')
        continue
      }
      const msg = JSON.parse(line) as Record<string, unknown>
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Vision ACP Server', version: '2.0.0' },
            agentCapabilities: {
              promptCapabilities: { image: true, audio: false, embeddedContext: true },
              sessionCapabilities: { close: {}, resume: {} },
            },
            authMethods: [],
          },
        })
      } else if (msg.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `vision-sess-${++sessionSeq}`,
            configOptions: [],
          },
        })
      } else if (msg.method === 'session/prompt') {
        const params = msg.params as { sessionId: string; prompt: unknown[] }
        capturedPrompts.push(params.prompt)
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '收到图片' },
            },
          },
        })
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        })
      }
      idx = buf.indexOf('\n')
    }
  })

  return {
    stdin: clientToAgent,
    stdout: agentToClient,
    stderr: new PassThrough(),
    pid: 4242,
    kill: () => {
      clientToAgent.end()
      agentToClient.end()
      return true
    },
    onExit: () => () => {},
  }
}

describe('MetisAcpService multimodal prompts & persistence', () => {
  it('exposes supportsImagePrompt/supportsAudioPrompt only when capabilities exist and persists structured user attachments', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-acp-mm-'))
    const workdir = join(root, 'work')
    mkdirSync(workdir, { recursive: true })
    const configFile = join(root, 'acp-engines.json')
    const sessionsDir = join(root, 'acp-sessions')
    const capturedPrompts: Array<unknown> = []

    try {
      const service = new MetisAcpService({
        configFile,
        sessionsDir,
        execCommand: async () => ({ ok: true, stdout: '/usr/bin/fake-acp\n', stderr: '', code: 0 }),
        probeClient: async () => ({
          capabilities: {
            protocolVersion: 1,
            agentName: 'Vision ACP Server',
            agentVersion: '2.0.0',
            supportsList: false,
            supportsLoad: false,
            supportsResume: true,
            supportsFork: false,
            supportsClose: true,
            supportsDelete: false,
            supportsAdditionalDirectories: false,
            supportsImagePrompt: true,
            supportsAudioPrompt: false,
            supportsEmbeddedContext: true,
            supportsHttpMcp: false,
            supportsStdioMcp: true,
            supportsLogout: false,
            supportsAuthStatus: false,
            supportsQuotaStatus: false,
            supportsSubagents: false,
          },
          authMethods: [],
        }),
        spawnImpl: () => createMultimodalFakeAcpChild(capturedPrompts),
      })

      // Before connect, capabilities are unknown -> must not fabricate supportsImagePrompt
      const beforeEngines = await service.listEngines()
      const agyBefore = beforeEngines.find((e) => e.id === 'agy')
      assert.ok(agyBefore)
      assert.equal(agyBefore.supportsImagePrompt, undefined)
      assert.equal(agyBefore.supportsAudioPrompt, undefined)

      // After connect, capabilities are populated honestly
      const connected = await service.connectEngine('agy')
      assert.equal(connected.supportsImagePrompt, true)
      assert.equal(connected.supportsAudioPrompt, false)

      const created = await service.createSession({ driverId: 'agy', cwd: workdir })
      const handler = createAcpFetchHandler(service)

      // 1. Attachment-only image prompt via HTTP route (no text field)
      const imgBase64 = Buffer.from('fake-png-bytes').toString('base64')
      const resp1 = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: created.sessionId,
            blocks: [
              {
                type: 'image',
                mimeType: 'image/png',
                data: imgBase64,
                name: 'shot.png',
              },
            ],
          }),
        }),
      )
      assert.equal(resp1.status, 200)

      // Wire block forwarded to subprocess must omit non-standard extra `name`
      assert.deepEqual(capturedPrompts[0], [
        { type: 'image', mimeType: 'image/png', data: imgBase64 },
      ])

      // 2. Text + uploaded file resource prompt
      const resp2 = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: created.sessionId,
            blocks: [
              { type: 'text', text: '请查看这份日志' },
              {
                type: 'resource',
                resource: {
                  uri: 'file:///uploaded/app.log',
                  mimeType: 'text/plain',
                  text: 'ERROR: boom',
                },
              },
            ],
          }),
        }),
      )
      assert.equal(resp2.status, 200)

      const liveEvents = service.getSessionEvents(created.sessionId, 0)
      const userEvents = liveEvents.events.filter(
        (env) => env.event.kind === 'message_chunk' && env.event.role === 'user',
      )
      assert.equal(userEvents.length, 2)

      const firstUser = userEvents[0]!.event
      assert.equal(firstUser.kind, 'message_chunk')
      assert.equal(firstUser.text, '')
      assert.equal(firstUser.attachments?.length, 1)
      const imgAtt = firstUser.attachments?.[0]
      assert.ok(imgAtt && imgAtt.type === 'image')
      assert.ok(typeof imgAtt.attachmentId === 'string' && /^[a-f0-9-]{8,64}$/.test(imgAtt.attachmentId))
      assert.equal(imgAtt.mediaType, 'image/png')
      assert.equal(imgAtt.name, 'shot.png')
      assert.equal(imgAtt.bytes, Buffer.from('fake-png-bytes').length)
      // Out-of-line storage: raw base64 data must NOT be stored inline in tracked.events or session JSON
      assert.equal(imgAtt.data, undefined)

      // Verify raw binary file exists out-of-line on disk and session JSON omits base64 payload
      const attachmentDiskPath = join(
        sessionsDir,
        'attachments',
        created.sessionId,
        `${imgAtt.attachmentId}.png`,
      )
      assert.equal(existsSync(attachmentDiskPath), true)
      assert.deepEqual(readFileSync(attachmentDiskPath), Buffer.from('fake-png-bytes'))
      const persistedJson = readFileSync(join(sessionsDir, `${created.sessionId}.json`), 'utf8')
      assert.equal(persistedJson.includes(imgBase64), false)

      // Fetch attachment via authenticated GET /api/metis/acp/sessions/attachment
      const getAttRes = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionAttachment}?sessionId=${encodeURIComponent(created.sessionId)}&attachmentId=${encodeURIComponent(imgAtt.attachmentId)}`,
        ),
      )
      assert.equal(getAttRes.status, 200)
      const getAttBody = (await getAttRes.json()) as {
        ok: boolean
        attachment: { attachmentId: string; mediaType: string; bytes: number; name?: string }
        data: string
      }
      assert.equal(getAttBody.ok, true)
      assert.equal(getAttBody.data, imgBase64)
      assert.deepEqual(getAttBody.attachment, {
        attachmentId: imgAtt.attachmentId,
        mediaType: 'image/png',
        bytes: Buffer.from('fake-png-bytes').length,
        name: 'shot.png',
      })

      // Invalid attachmentId (path traversal) -> 400; missing attachment -> 404; cross-session -> 404
      const traversalRes = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionAttachment}?sessionId=${encodeURIComponent(created.sessionId)}&attachmentId=${encodeURIComponent('../evil')}`,
        ),
      )
      assert.equal(traversalRes.status, 400)

      const missingAttRes = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionAttachment}?sessionId=${encodeURIComponent(created.sessionId)}&attachmentId=deadbeef-dead-beef-dead-beefdeadbeef`,
        ),
      )
      assert.equal(missingAttRes.status, 404)

      const otherSession = await service.createSession({ driverId: 'agy', cwd: workdir })
      const crossSessionRes = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionAttachment}?sessionId=${encodeURIComponent(otherSession.sessionId)}&attachmentId=${encodeURIComponent(imgAtt.attachmentId)}`,
        ),
      )
      assert.equal(crossSessionRes.status, 404)

      const secondUser = userEvents[1]!.event
      assert.equal(secondUser.kind, 'message_chunk')
      assert.equal(secondUser.text, '请查看这份日志')
      assert.deepEqual(secondUser.attachments, [
        {
          type: 'file',
          name: 'app.log',
          mediaType: 'text/plain',
          bytes: Buffer.byteLength('ERROR: boom', 'utf8'),
          uri: 'file:///uploaded/app.log',
        },
      ])

      await service.dispose()

      // 3. Reload from disk and verify metadata survives & attachment endpoint still serves binary
      const reloaded = new MetisAcpService({
        configFile,
        sessionsDir,
      })
      const reloadedHandler = createAcpFetchHandler(reloaded)
      await reloaded.ensurePersistedSessionsLoaded()
      const replayed = reloaded.getSessionEvents(created.sessionId, 0)
      const replayedUsers = replayed.events.filter(
        (env) => env.event.kind === 'message_chunk' && env.event.role === 'user',
      )
      assert.equal(replayedUsers.length, 2)
      assert.equal(replayedUsers[0]!.event.kind, 'message_chunk')
      assert.equal(replayedUsers[0]!.event.text, '')
      assert.equal(replayedUsers[0]!.event.attachments?.[0]?.type, 'image')
      if (replayedUsers[0]!.event.attachments?.[0]?.type === 'image') {
        assert.equal(replayedUsers[0]!.event.attachments[0].attachmentId, imgAtt.attachmentId)
        assert.equal(replayedUsers[0]!.event.attachments[0].data, undefined)
        assert.equal(replayedUsers[0]!.event.attachments[0].name, 'shot.png')
      }

      const reloadedAttRes = await reloadedHandler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionAttachment}?sessionId=${encodeURIComponent(created.sessionId)}&attachmentId=${encodeURIComponent(imgAtt.attachmentId)}`,
        ),
      )
      assert.equal(reloadedAttRes.status, 200)
      const reloadedAttBody = (await reloadedAttRes.json()) as { data: string }
      assert.equal(reloadedAttBody.data, imgBase64)

      // 4. Deleting session cleans up both session JSON and out-of-line attachment directory
      await reloaded.deleteSession(created.sessionId, { force: true })
      assert.equal(existsSync(attachmentDiskPath), false)
      assert.equal(existsSync(join(sessionsDir, 'attachments', created.sessionId)), false)
      await reloaded.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('rejects malformed blocks with HTTP 400 and oversized bodies with HTTP 413', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-acp-mm-val-'))
    const workdir = join(root, 'work')
    mkdirSync(workdir, { recursive: true })
    const configFile = join(root, 'acp-engines.json')
    const sessionsDir = join(root, 'acp-sessions')
    const capturedPrompts: Array<unknown> = []

    const service = new MetisAcpService({
      configFile,
      sessionsDir,
      spawnImpl: () => createMultimodalFakeAcpChild(capturedPrompts),
    })

    try {
      const created = await service.createSession({ driverId: 'agy', cwd: workdir })
      const handler = createAcpFetchHandler(service)

      const malformedPayloads: unknown[] = [
        { sessionId: created.sessionId, blocks: 'not-an-array' },
        { sessionId: created.sessionId, blocks: [null] },
        { sessionId: created.sessionId, blocks: [{ type: 'unknown', value: 1 }] },
        { sessionId: created.sessionId, blocks: [{ type: 'text', text: 123 }] },
        {
          sessionId: created.sessionId,
          blocks: [{ type: 'image', mimeType: 'image/svg+xml', data: 'QUJD' }],
        },
        {
          sessionId: created.sessionId,
          blocks: [{ type: 'image', mimeType: 'image/png', data: 'not!base64!' }],
        },
        {
          sessionId: created.sessionId,
          blocks: [{ type: 'resource', resource: { uri: '', text: 'hi' } }],
        },
        {
          sessionId: created.sessionId,
          blocks: [{ type: 'resource', resource: { uri: 'file:///a.txt' } }],
        },
        {
          sessionId: created.sessionId,
          blocks: [{ type: 'resource_link', uri: '' }],
        },
        {
          sessionId: created.sessionId,
          blocks: Array.from({ length: 17 }, (_, i) => ({ type: 'text', text: `b-${i}` })),
        },
      ]

      for (const payload of malformedPayloads) {
        const res = await handler(
          new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
        )
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`)
        const body = (await res.json()) as { error?: string }
        assert.equal(body.error, 'invalid_prompt_blocks')
      }

      // 413 via declared content-length header
      const headerOversized = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(21 * 1024 * 1024),
          },
          body: '{}',
        }),
      )
      assert.equal(headerOversized.status, 413)
      const headerBody = (await headerOversized.json()) as { error?: string }
      assert.equal(headerBody.error, 'body_too_large')

      // 413 via streaming body exceeding 20 MiB without content-length
      const bigChunk = new Uint8Array(1024 * 1024).fill(97) // 1 MiB of 'a'
      let chunksSent = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksSent < 21) {
            chunksSent += 1
            controller.enqueue(bigChunk)
          } else {
            controller.close()
          }
        },
      })
      const streamOversized = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: stream,
          duplex: 'half',
        } as RequestInit),
      )
      assert.equal(streamOversized.status, 413)
      const streamBody = (await streamOversized.json()) as { error?: string }
      assert.equal(streamBody.error, 'body_too_large')
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })
})
