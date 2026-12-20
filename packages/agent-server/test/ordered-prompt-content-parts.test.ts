import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import {
  MAX_METIS_PROMPT_CONTENT_PARTS,
  METIS_RUNTIME_ROUTES,
  type MetisPromptContentPart,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService, extractUserPromptContent } from '../src/acp-service.ts'
import {
  HostRuntimeError,
  MetisHostRuntime,
  buildAcpPromptBlocks,
  buildDshPromptContent,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  type DshHostContextLike,
  type DshSessionPromptRequestLike,
} from '../src/host-runtime.ts'
import {
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
} from '../src/host-runtime-events.ts'

const IMG_1_B64 = Buffer.from('fake-png-one').toString('base64')
const IMG_2_B64 = Buffer.from('fake-png-two').toString('base64')

function createInterleavedSample(): readonly MetisPromptContentPart[] {
  return [
    { type: 'text', text: 'First look at ' },
    {
      type: 'image',
      name: 'before.png',
      mimeType: 'image/png',
      dataBase64: IMG_1_B64,
      sizeBytes: Buffer.from('fake-png-one').length,
      width: 640,
      height: 480,
    },
    {
      type: 'pasted_text',
      label: 'Stack trace (2 lines)',
      text: 'Error: boom\n  at main.ts:12',
      lineCount: 2,
    },
    { type: 'text', text: 'compare with ' },
    {
      type: 'file_ref',
      path: 'src/main.ts',
      startLine: 10,
      endLine: 25,
    },
    {
      type: 'image',
      name: 'after.png',
      mimeType: 'image/png',
      dataBase64: IMG_2_B64,
      sizeBytes: Buffer.from('fake-png-two').length,
    },
  ]
}

function createFakeAcpChild(capturedPrompts: Array<unknown>): ManagedChildProcess {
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
            agentInfo: { name: 'Ordered ACP Server', version: '1.0.0' },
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
            sessionId: `ord-sess-${++sessionSeq}`,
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
              content: { type: 'text', text: 'Ack ordered prompt' },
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
    pid: 9001,
    kill: () => {
      clientToAgent.end()
      agentToClient.end()
      return true
    },
    onExit: () => () => {},
  }
}

describe('Phase 3 ordered prompt wire protocol (DSH & ACP)', () => {
  it('buildDshPromptContent preserves exact interleaved [text, image, pasted_text, text, file_ref, image] order', () => {
    const parts = createInterleavedSample()
    const result = buildDshPromptContent('', undefined, parts)

    assert.deepEqual(result, [
      { type: 'text', text: 'First look at ' },
      { type: 'image', mediaType: 'image/png', data: IMG_1_B64, name: 'before.png' },
      {
        type: 'text',
        text:
          '<pasted_text label="Stack trace (2 lines)">\nError: boom\n  at main.ts:12\n</pasted_text>\n' +
          'compare with <file_ref path="src/main.ts" lines="10-25" />',
      },
      { type: 'image', mediaType: 'image/png', data: IMG_2_B64, name: 'after.png' },
    ])
  })

  it('buildDshPromptContent handles receiptId images/files, quotes, resource_links, and keeps legacy behavior intact', () => {
    const parts: readonly MetisPromptContentPart[] = [
      { type: 'quote', source: 'turn-1', text: 'previous answer' },
      { type: 'file', name: 'spec.pdf', mimeType: 'application/pdf', receiptId: 'rcpt-pdf-1' },
      {
        type: 'resource_link',
        uri: 'file:///repo/README.md',
        name: 'README.md',
        mimeType: 'text/markdown',
      },
      {
        type: 'image',
        name: 'uploaded.png',
        mimeType: 'image/png',
        receiptId: 'rcpt-img-9',
      },
      { type: 'text', text: 'done' },
    ]
    const result = buildDshPromptContent('', undefined, parts)
    assert.deepEqual(result, [
      { type: 'text', text: '<quote source="turn-1">\nprevious answer\n</quote>' },
      { type: 'file', receiptId: 'rcpt-pdf-1' },
      {
        type: 'text',
        text: '<resource_link uri="file:///repo/README.md" name="README.md" mime_type="text/markdown" />',
      },
      { type: 'image', receiptId: 'rcpt-img-9', mediaType: 'image/png', name: 'uploaded.png' },
      { type: 'text', text: 'done' },
    ])

    // Legacy call without contentParts stays 100% backward-compatible
    assert.deepEqual(
      buildDshPromptContent('legacy hello', [
        { type: 'image', mediaType: 'image/png', data: IMG_1_B64, name: 'a.png' },
        { type: 'file', receiptId: 'rcpt-legacy' },
      ]),
      [
        { type: 'text', text: 'legacy hello' },
        { type: 'image', mediaType: 'image/png', data: IMG_1_B64, name: 'a.png' },
        { type: 'file', receiptId: 'rcpt-legacy' },
      ],
    )
  })

  it('buildAcpPromptBlocks preserves exact interleaved [text, image, pasted_text, text, file_ref, image] order', () => {
    const parts = createInterleavedSample()
    const blocks = buildAcpPromptBlocks('', undefined, undefined, parts)

    assert.deepEqual(blocks, [
      { type: 'text', text: 'First look at ' },
      { type: 'image', mimeType: 'image/png', data: IMG_1_B64, name: 'before.png' },
      {
        type: 'text',
        text:
          '<pasted_text label="Stack trace (2 lines)">\nError: boom\n  at main.ts:12\n</pasted_text>\n' +
          'compare with <file_ref path="src/main.ts" lines="10-25" />',
      },
      { type: 'image', mimeType: 'image/png', data: IMG_2_B64, name: 'after.png' },
    ])
  })

  it('buildAcpPromptBlocks places resource_link and text-MIME file at exact indices and rejects binary files with 400 UNSUPPORTED_OPERATION', () => {
    const jsonB64 = Buffer.from('{"k":1}', 'utf8').toString('base64')
    const ordered: readonly MetisPromptContentPart[] = [
      { type: 'text', text: 'Intro' },
      {
        type: 'resource_link',
        uri: 'file:///repo/docs/guide.md',
        name: 'guide.md',
        mimeType: 'text/markdown',
      },
      { type: 'text', text: 'Middle' },
      {
        type: 'file',
        name: 'config.json',
        mimeType: 'application/json',
        dataBase64: jsonB64,
      },
      { type: 'quote', source: 'user', text: 'Verify keys' },
    ]
    assert.deepEqual(buildAcpPromptBlocks('', undefined, undefined, ordered), [
      { type: 'text', text: 'Intro' },
      {
        type: 'resource_link',
        uri: 'file:///repo/docs/guide.md',
        name: 'guide.md',
        mimeType: 'text/markdown',
      },
      { type: 'text', text: 'Middle' },
      {
        type: 'resource',
        resource: {
          uri: 'file:///uploaded/config.json',
          mimeType: 'application/json',
          text: '{"k":1}',
        },
      },
      { type: 'text', text: '<quote source="user">\nVerify keys\n</quote>' },
    ])

    // Binary PDF file -> 400 UNSUPPORTED_OPERATION
    assert.throws(
      () =>
        buildAcpPromptBlocks('', undefined, undefined, [
          { type: 'text', text: 'Read this' },
          {
            type: 'file',
            name: 'report.pdf',
            mimeType: 'application/pdf',
            dataBase64: Buffer.from('%PDF-1.7', 'utf8').toString('base64'),
          },
        ]),
      (err: unknown) =>
        err instanceof HostRuntimeError &&
        err.status === 400 &&
        err.code === 'UNSUPPORTED_OPERATION',
    )

    // ReceiptId-only file -> 400 UNSUPPORTED_OPERATION
    assert.throws(
      () =>
        buildAcpPromptBlocks('', undefined, undefined, [
          {
            type: 'file',
            name: 'archive.bin',
            mimeType: 'application/octet-stream',
            receiptId: 'rcpt-bin-1',
          },
        ]),
      (err: unknown) =>
        err instanceof HostRuntimeError &&
        err.status === 400 &&
        err.code === 'UNSUPPORTED_OPERATION',
    )

    // Invalid UTF-8 bytes claiming text/plain -> 400 UNSUPPORTED_OPERATION
    assert.throws(
      () =>
        buildAcpPromptBlocks('', undefined, undefined, [
          {
            type: 'file',
            name: 'bad.txt',
            mimeType: 'text/plain',
            dataBase64: Buffer.from([0xff, 0xfe, 0x00, 0x80]).toString('base64'),
          },
        ]),
      (err: unknown) =>
        err instanceof HostRuntimeError &&
        err.status === 400 &&
        err.code === 'UNSUPPORTED_OPERATION',
    )

    // Valid UTF-8 containing binary NUL byte claiming text/plain -> 400 UNSUPPORTED_OPERATION
    assert.throws(
      () =>
        buildAcpPromptBlocks('', undefined, undefined, [
          {
            type: 'file',
            name: 'spoof.txt',
            mimeType: 'text/plain',
            dataBase64: Buffer.from([0x68, 0x69, 0x00, 0x21]).toString('base64'),
          },
        ]),
      (err: unknown) =>
        err instanceof HostRuntimeError &&
        err.status === 400 &&
        err.code === 'UNSUPPORTED_OPERATION',
    )

    // Direct buildDshPromptContent rejects disallowed SVG image MIME and NUL-byte text files
    const dshFiltered = buildDshPromptContent('fallback', undefined, [
      {
        type: 'image',
        name: 'xss.svg',
        mimeType: 'image/svg+xml',
        dataBase64: IMG_1_B64,
      },
      {
        type: 'file',
        name: 'nul.txt',
        mimeType: 'text/plain',
        dataBase64: Buffer.from([0x61, 0x00, 0x62]).toString('base64'),
      },
    ])
    assert.deepEqual(dshFiltered, [{ type: 'text', text: 'fallback' }])
  })

  it('HTTP POST /api/metis/sessions/prompt accepts contentParts with empty text across send/queue/steer and enforces bounds', async () => {
    const dshPrompts: DshSessionPromptRequestLike[] = []
    const dshCtx: DshHostContextLike = {
      sessionController: {
        prompt: async (req) => {
          dshPrompts.push(req)
          return { accepted: true }
        },
      },
    }
    const runtime = new MetisHostRuntime([createDshEngineRuntime(dshCtx)])
    const handler = createHostRuntimeFetchHandler(runtime)

    // Valid with empty text + contentParts across send, queue, steer
    for (const mode of ['send', 'queue', 'steer'] as const) {
      const res = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'dsh-ord-1',
            text: '',
            mode,
            contentParts: [
              { type: 'file_ref', path: 'README.md' },
              { type: 'image', name: 'shot.png', mimeType: 'image/png', dataBase64: IMG_1_B64 },
              { type: 'text', text: 'check it' },
            ],
          }),
        }),
      )
      assert.equal(res.status, 200)
    }

    assert.equal(dshPrompts.length, 3)
    assert.equal(dshPrompts[0]?.mode, 'queue')
    assert.equal(dshPrompts[1]?.mode, 'queue')
    assert.equal(dshPrompts[2]?.mode, 'steer')
    assert.deepEqual(dshPrompts[0]?.content, [
      { type: 'text', text: '<file_ref path="README.md" />' },
      { type: 'image', mediaType: 'image/png', data: IMG_1_B64, name: 'shot.png' },
      { type: 'text', text: 'check it' },
    ])

    // Rejects whitespace-only contentParts when text is empty
    const emptyRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'dsh-ord-1',
          text: '   ',
          contentParts: [{ type: 'text', text: '  \n ' }],
        }),
      }),
    )
    assert.equal(emptyRes.status, 400)

    // Rejects disallowed image MIME in contentParts
    const svgRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'dsh-ord-1',
          text: '',
          contentParts: [
            { type: 'image', name: 'x.svg', mimeType: 'image/svg+xml', dataBase64: IMG_1_B64 },
          ],
        }),
      }),
    )
    assert.equal(svgRes.status, 400)

    // Rejects > MAX_METIS_PROMPT_CONTENT_PARTS
    const tooManyPartsRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'dsh-ord-1',
          text: '',
          contentParts: Array.from({ length: MAX_METIS_PROMPT_CONTENT_PARTS + 1 }, (_, i) => ({
            type: 'text',
            text: `t${i}`,
          })),
        }),
      }),
    )
    assert.equal(tooManyPartsRes.status, 400)
  })

  it('extractUserPromptContent preserves block order and sanitizes originalContentParts without leaking base64', () => {
    const derived = extractUserPromptContent(
      [
        { type: 'text', text: 'Start' },
        { type: 'image', mimeType: 'image/png', data: IMG_1_B64, name: 'one.png' },
        { type: 'text', text: 'Between' },
        {
          type: 'resource',
          resource: {
            uri: 'file:///uploaded/log.txt',
            mimeType: 'text/plain',
            text: 'hello',
          },
        },
        {
          type: 'resource_link',
          uri: 'file:///repo/spec.md',
          name: 'spec.md',
          mimeType: 'text/markdown',
        },
      ],
      (() => {
        let idx = 0
        return (block) => ({
          attachmentId: `att-${++idx}`,
          bytes: Buffer.from(block.data, 'base64').length,
        })
      })(),
    )

    assert.equal(derived.text, 'Start\nBetween')
    assert.deepEqual(derived.contentParts, [
      { type: 'text', text: 'Start' },
      {
        type: 'image',
        name: 'one.png',
        mimeType: 'image/png',
        sizeBytes: Buffer.from('fake-png-one').length,
        receiptId: 'att-1',
      },
      { type: 'text', text: 'Between' },
      {
        type: 'file',
        name: 'log.txt',
        mimeType: 'text/plain',
        sizeBytes: 5,
      },
      {
        type: 'resource_link',
        uri: 'file:///repo/spec.md',
        name: 'spec.md',
        mimeType: 'text/markdown',
      },
    ])
  })

  it('MetisAcpService end-to-end preserves ordered contentParts across live emission, persistence, disk reload, and normalizeAcpEventsToMetis without storing base64', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-ordered-acp-'))
    const workdir = join(root, 'work')
    mkdirSync(workdir, { recursive: true })
    const configFile = join(root, 'acp-engines.json')
    const sessionsDir = join(root, 'acp-sessions')
    const capturedPrompts: Array<unknown> = []

    try {
      const acpService = new MetisAcpService({
        configFile,
        sessionsDir,
        execCommand: async () => ({ ok: true, stdout: '/usr/bin/fake-acp\n', stderr: '', code: 0 }),
        probeClient: async () => ({
          capabilities: {
            protocolVersion: 1,
            agentName: 'Ordered ACP Server',
            agentVersion: '1.0.0',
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
        spawnImpl: () => createFakeAcpChild(capturedPrompts),
      })

      await acpService.connectEngine('agy')
      const created = await acpService.createSession({ driverId: 'agy', cwd: workdir })
      const runtime = new MetisHostRuntime([createAcpEngineRuntime(acpService)])
      const handler = createHostRuntimeFetchHandler(runtime)

      const orderedParts = createInterleavedSample()
      const res = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: created.sessionId,
            text: '',
            contentParts: orderedParts,
          }),
        }),
      )
      assert.equal(res.status, 200)

      // Wait briefly for async prompt turn to complete
      for (let i = 0; i < 40; i += 1) {
        if (capturedPrompts.length > 0 && acpService.getSessionSummary(created.sessionId)?.state === 'idle') {
          break
        }
        await new Promise((r) => setTimeout(r, 15))
      }

      // Wire prompt sent to ACP subprocess must keep exact order and omit extra `name` on image blocks
      assert.equal(capturedPrompts.length, 1)
      assert.deepEqual(capturedPrompts[0], [
        { type: 'text', text: 'First look at ' },
        { type: 'image', mimeType: 'image/png', data: IMG_1_B64 },
        {
          type: 'text',
          text:
            '<pasted_text label="Stack trace (2 lines)">\nError: boom\n  at main.ts:12\n</pasted_text>\n' +
            'compare with <file_ref path="src/main.ts" lines="10-25" />',
        },
        { type: 'image', mimeType: 'image/png', data: IMG_2_B64 },
      ])

      // Session JSON on disk MUST NOT contain raw base64 payloads
      const persistedJson = readFileSync(join(sessionsDir, `${created.sessionId}.json`), 'utf8')
      assert.equal(persistedJson.includes(IMG_1_B64), false)
      assert.equal(persistedJson.includes(IMG_2_B64), false)

      // Live normalized events preserve full ordered contentParts with out-of-line receiptIds
      const liveRaw = acpService.getSessionEvents(created.sessionId, 0)
      const liveMetis = normalizeAcpEventsToMetis(created.sessionId, liveRaw.events)
      const liveUser = liveMetis.find((e) => e.kind === 'user_message')
      assert.ok(liveUser && liveUser.kind === 'user_message')
      assert.equal(liveUser.attachments?.length, 2)
      const img1Id = liveUser.attachments?.[0]?.attachmentId
      const img2Id = liveUser.attachments?.[1]?.attachmentId
      assert.ok(img1Id && img2Id && img1Id !== img2Id)

      const expectedReplayedParts: readonly MetisPromptContentPart[] = [
        { type: 'text', text: 'First look at ' },
        {
          type: 'image',
          name: 'before.png',
          mimeType: 'image/png',
          sizeBytes: Buffer.from('fake-png-one').length,
          width: 640,
          height: 480,
          receiptId: img1Id,
        },
        {
          type: 'pasted_text',
          label: 'Stack trace (2 lines)',
          text: 'Error: boom\n  at main.ts:12',
          lineCount: 2,
        },
        { type: 'text', text: 'compare with ' },
        {
          type: 'file_ref',
          path: 'src/main.ts',
          startLine: 10,
          endLine: 25,
        },
        {
          type: 'image',
          name: 'after.png',
          mimeType: 'image/png',
          sizeBytes: Buffer.from('fake-png-two').length,
          receiptId: img2Id,
        },
      ]
      assert.deepEqual(liveUser.contentParts, expectedReplayedParts)

      await acpService.dispose()

      // Reload from disk in a fresh service instance and verify ordered contentParts survive replay
      const reloaded = new MetisAcpService({ configFile, sessionsDir })
      await reloaded.ensurePersistedSessionsLoaded()
      const reloadedRaw = reloaded.getSessionEvents(created.sessionId, 0)
      const reloadedMetis = normalizeAcpEventsToMetis(created.sessionId, reloadedRaw.events)
      const reloadedUser = reloadedMetis.find((e) => e.kind === 'user_message')
      assert.ok(reloadedUser && reloadedUser.kind === 'user_message')
      assert.deepEqual(reloadedUser.contentParts, expectedReplayedParts)

      // Both images are still fetchable out-of-line by their receiptId
      const fetchedImg1 = await reloaded.getSessionAttachment(created.sessionId, img1Id)
      const fetchedImg2 = await reloaded.getSessionAttachment(created.sessionId, img2Id)
      assert.equal(fetchedImg1.data, IMG_1_B64)
      assert.equal(fetchedImg2.data, IMG_2_B64)

      await reloaded.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('normalizeDshEventsToMetis preserves ordered interleaved contentParts while keeping legacy text & attachments populated', () => {
    const events = normalizeDshEventsToMetis('dsh-ord-replay', [
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 1,
          time: 5001,
          data: {
            message: {
              id: 'u-dsh-1',
              source: { kind: 'user-rpc', delivery: 'queue' },
              content: [
                { type: 'text', text: 'Before image ' },
                {
                  type: 'image',
                  attachment: {
                    attachmentId: 'dsh-img-1',
                    mediaType: 'image/png',
                    name: 'ui.png',
                    bytes: 4096,
                    width: 1024,
                    height: 768,
                  },
                },
                { type: 'text', text: ' between media ' },
                {
                  type: 'file',
                  attachment: {
                    attachmentId: 'dsh-file-2',
                    mediaType: 'application/pdf',
                    name: 'spec.pdf',
                    bytes: 8192,
                  },
                },
                { type: 'text', text: ' after file' },
              ],
            },
          },
        },
      },
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 2,
          time: 5002,
          data: {
            message: {
              id: 'u-dsh-plain',
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'Plain message only' }],
            },
          },
        },
      },
    ])

    assert.equal(events.length, 2)
    const first = events[0]
    assert.ok(first && first.kind === 'user_message')
    assert.equal(first.text, 'Before image \n[image: ui.png]\n between media \n[file: spec.pdf]\n after file')
    assert.equal(first.attachments?.length, 2)
    assert.deepEqual(first.contentParts, [
      { type: 'text', text: 'Before image ' },
      {
        type: 'image',
        name: 'ui.png',
        mimeType: 'image/png',
        sizeBytes: 4096,
        width: 1024,
        height: 768,
        receiptId: 'dsh-img-1',
      },
      { type: 'text', text: ' between media ' },
      {
        type: 'file',
        name: 'spec.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 8192,
        receiptId: 'dsh-file-2',
      },
      { type: 'text', text: ' after file' },
    ])

    // Single plain text message leaves contentParts undefined for backward compatibility
    const second = events[1]
    assert.ok(second && second.kind === 'user_message')
    assert.equal(second.text, 'Plain message only')
    assert.equal(second.contentParts, undefined)
  })
})
