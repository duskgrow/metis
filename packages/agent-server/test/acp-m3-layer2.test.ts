import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import {
  METIS_RUNTIME_ROUTES,
  type HostSessionEventsResponse,
  type MetisCompactionEvent,
  type MetisSystemNoticeEvent,
  type MetisUsageEvent,
  type ProviderQuotaSnapshot,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_ROUTES,
  MetisAcpService,
  coalesceSessionEvents,
  createAcpFetchHandler,
  type AcpSessionEventEnvelope,
  type AcpSessionSummary,
} from '../src/acp-service.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createHostRuntimeFetchHandler,
  type AcpEngineServiceLike,
} from '../src/host-runtime.ts'
import { normalizeAcpEventsToMetis } from '../src/host-runtime-events.ts'

interface MockAcpController {
  readonly child: ManagedChildProcess
  send(frame: Record<string, unknown>): void
}

function createMockAcpChild(options: {
  readonly protocolVersion?: 1 | 2
  readonly onPrompt?: (
    ctrl: MockAcpController,
    params: { readonly id: unknown; readonly sessionId: string; readonly text: string },
  ) => void
} = {}): MockAcpController {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  let sessionSeq = 0

  const send = (frame: Record<string, unknown>): void => {
    if (!agentToClient.destroyed) {
      agentToClient.write(JSON.stringify(frame) + '\n')
    }
  }

  const child: ManagedChildProcess = {
    stdin: clientToAgent,
    stdout: agentToClient,
    kill: () => {
      clientToAgent.end()
      agentToClient.end()
      return true
    },
  }

  const ctrl: MockAcpController = { child, send }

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
        const version = options.protocolVersion ?? 1
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result:
            version === 2
              ? {
                  protocolVersion: 2,
                  info: { name: 'Mock ACP M3 Engine', version: '2.0.0' },
                  capabilities: {
                    session: {
                      list: {},
                      resume: {},
                      close: {},
                    },
                  },
                }
              : {
                  protocolVersion: 1,
                  agentInfo: { name: 'Mock ACP M3 Engine', version: '1.0.0' },
                  agentCapabilities: {
                    sessionCapabilities: {
                      list: {},
                      resume: {},
                      close: {},
                    },
                  },
                },
        })
      } else if (msg.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `mock-m3-session-${++sessionSeq}`,
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: 'gemini-3-pro',
                options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
              },
            ],
          },
        })
      } else if (msg.method === 'session/prompt') {
        const params = msg.params as {
          sessionId: string
          prompt?: Array<{ type?: string; text?: string }>
        }
        const text = (params.prompt ?? [])
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('\n')
        if (options.onPrompt) {
          options.onPrompt(ctrl, { id: msg.id, sessionId: params.sessionId, text })
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        }
      } else if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.id !== undefined) {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
      idx = buf.indexOf('\n')
    }
  })

  return ctrl
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('Milestone 3 Layer 2 — Rich usage, notice, compaction, and unified events parity', () => {
  it('persists rich usage fields across token_usage, usage_update, and turnUsage, and clears stale costUsd on non-USD costCurrency', async () => {
    const dir = makeTempDir('metis-m3-usage-')
    let clock = 1_700_000_000_000
    let turnIndex = 0

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      sessionsDir: join(dir, 'acp-sessions'),
      now: () => (clock += 50),
      execCommand: async () => ({ ok: false, stdout: '', stderr: '' }),
      spawnImpl: () => {
        const ctrl = createMockAcpChild({
          protocolVersion: 1,
          onPrompt: (c, { id, sessionId }) => {
            turnIndex += 1
            if (turnIndex === 1) {
              // 1) token_usage with cached/thought tokens and USD cost
              c.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'token_usage',
                    inputTokens: 1200,
                    outputTokens: 350,
                    cachedReadTokens: 800,
                    cachedWriteTokens: 120,
                    thoughtTokens: 90,
                    totalTokens: 2560,
                    used: 15_000,
                    size: 200_000,
                    cost: { amount: 0.0425, currency: 'USD' },
                  },
                },
              })
              c.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'First turn answer' },
                  },
                },
              })
              // 2) turnUsage on session/prompt result refining outputTokens & thoughtTokens
              c.send({
                jsonrpc: '2.0',
                id,
                result: {
                  stopReason: 'end_turn',
                  _meta: {
                    antigravity: {
                      turnUsage: {
                        outputTokens: 410,
                        thoughtTokens: 115,
                        totalTokens: 2645,
                      },
                    },
                  },
                },
              })
              return
            }

            // Turn 2: usage_update switches currency to EUR without USD cost -> must clear stale costUsd
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'usage_update',
                  used: 18_500,
                  size: 200_000,
                  inputTokens: 1600,
                  outputTokens: 500,
                  cachedReadTokens: 950,
                  cachedWriteTokens: 150,
                  thoughtTokens: 140,
                  totalTokens: 3340,
                  cost: { amount: 0.08, currency: 'eur' },
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              id,
              result: { stopReason: 'end_turn' },
            })
          },
        })
        return ctrl.child
      },
    })

    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(service)])
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      const session = await service.createSession({ driverId: 'agy', cwd: dir })

      // Turn 1: rich USD usage
      await service.sendPrompt({ sessionId: session.sessionId, text: 'Hello turn 1' })

      const summaryAfterT1 = service.getSessionSummary(session.sessionId)
      assert.ok(summaryAfterT1?.usage)
      assert.equal(summaryAfterT1.usage.inputTokens, 1200)
      assert.equal(summaryAfterT1.usage.outputTokens, 410)
      assert.equal(summaryAfterT1.usage.cachedReadTokens, 800)
      assert.equal(summaryAfterT1.usage.cachedWriteTokens, 120)
      assert.equal(summaryAfterT1.usage.thoughtTokens, 115)
      assert.equal(summaryAfterT1.usage.totalTokens, 2645)
      assert.equal(summaryAfterT1.usage.contextUsedTokens, 15_000)
      assert.equal(summaryAfterT1.usage.contextWindowTokens, 200_000)
      assert.equal(summaryAfterT1.usage.costUsd, 0.0425)
      assert.equal(summaryAfterT1.usage.costCurrency, 'USD')

      const res1 = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(session.sessionId)}`,
        ),
      )
      assert.equal(res1.status, 200)
      const body1 = (await res1.json()) as HostSessionEventsResponse
      const usageEvents1 = body1.events.filter((e): e is MetisUsageEvent => e.kind === 'usage')
      assert.ok(usageEvents1.length >= 1)
      const lastUsage1 = usageEvents1[usageEvents1.length - 1]!
      assert.equal(lastUsage1.inputTokens, 1200)
      assert.equal(lastUsage1.outputTokens, 410)
      assert.equal(lastUsage1.cachedReadTokens, 800)
      assert.equal(lastUsage1.cachedWriteTokens, 120)
      assert.equal(lastUsage1.thoughtTokens, 115)
      assert.equal(lastUsage1.totalTokens, 2645)
      assert.equal(lastUsage1.contextUsedTokens, 15_000)
      assert.equal(lastUsage1.contextWindowTokens, 200_000)
      assert.equal(lastUsage1.costUsd, 0.0425)
      assert.equal(lastUsage1.costCurrency, 'USD')

      // Turn 2: switch to non-USD currency clears stale costUsd
      await service.sendPrompt({ sessionId: session.sessionId, text: 'Hello turn 2' })

      const summaryAfterT2 = service.getSessionSummary(session.sessionId)
      assert.ok(summaryAfterT2?.usage)
      assert.equal(summaryAfterT2.usage.costCurrency, 'EUR')
      assert.equal(summaryAfterT2.usage.costUsd, undefined)
      assert.equal(summaryAfterT2.usage.thoughtTokens, 140)
      assert.equal(summaryAfterT2.usage.cachedReadTokens, 950)
      assert.equal(summaryAfterT2.usage.cachedWriteTokens, 150)
      assert.equal(summaryAfterT2.usage.totalTokens, 3340)

      // Persisted session JSON also has rich fields and no stale costUsd
      const persisted = JSON.parse(
        readFileSync(join(dir, 'acp-sessions', `${session.sessionId}.json`), 'utf8'),
      ) as { usage?: Record<string, unknown> }
      assert.equal(persisted.usage?.costCurrency, 'EUR')
      assert.equal('costUsd' in (persisted.usage ?? {}), false)
      assert.equal(persisted.usage?.thoughtTokens, 140)

      const res2 = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(session.sessionId)}`,
        ),
      )
      const body2 = (await res2.json()) as HostSessionEventsResponse
      const usageEvents2 = body2.events.filter((e): e is MetisUsageEvent => e.kind === 'usage')
      const lastUsage2 = usageEvents2[usageEvents2.length - 1]!
      assert.equal(lastUsage2.costCurrency, 'EUR')
      assert.equal(lastUsage2.costUsd, undefined)
      assert.equal(lastUsage2.thoughtTokens, 140)
      assert.equal(lastUsage2.cachedReadTokens, 950)
      assert.equal(lastUsage2.cachedWriteTokens, 150)
      assert.equal(lastUsage2.totalTokens, 3340)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('enforces non-USD costUsd guard in coalesceSessionEvents and normalizeAcpEventsToMetis', () => {
    const envelopes: AcpSessionEventEnvelope[] = [
      {
        seq: 1,
        timestamp: 1000,
        event: {
          kind: 'usage',
          sessionId: 's1',
          usage: { inputTokens: 100, costUsd: 0.05, costCurrency: 'USD' },
        },
      },
      {
        seq: 2,
        timestamp: 1005,
        event: {
          kind: 'usage',
          sessionId: 's1',
          usage: { outputTokens: 50, thoughtTokens: 20, costCurrency: 'CNY' },
        },
      },
    ]

    const coalesced = coalesceSessionEvents(envelopes)
    assert.equal(coalesced.length, 1)
    assert.equal(coalesced[0]!.event.kind, 'usage')
    if (coalesced[0]!.event.kind === 'usage') {
      assert.equal(coalesced[0]!.event.usage.inputTokens, 100)
      assert.equal(coalesced[0]!.event.usage.outputTokens, 50)
      assert.equal(coalesced[0]!.event.usage.thoughtTokens, 20)
      assert.equal(coalesced[0]!.event.usage.costCurrency, 'CNY')
      assert.equal(coalesced[0]!.event.usage.costUsd, undefined)
    }

    // Direct malformed raw input with non-USD costCurrency + costUsd must strip costUsd
    const normalized = normalizeAcpEventsToMetis('s1', [
      {
        seq: 1,
        timestamp: 2000,
        event: {
          kind: 'usage',
          usage: {
            inputTokens: 300,
            outputTokens: 120,
            contextUsed: 5000,
            contextWindow: 128_000,
            cachedReadTokens: 200,
            cachedWriteTokens: 40,
            thoughtTokens: 30,
            totalTokens: 690,
            costCurrency: 'jpy',
            costUsd: 150,
          },
        },
      },
    ])
    assert.equal(normalized.length, 1)
    const ev = normalized[0] as MetisUsageEvent
    assert.equal(ev.kind, 'usage')
    assert.equal(ev.contextUsedTokens, 5000)
    assert.equal(ev.contextWindowTokens, 128_000)
    assert.equal(ev.cachedReadTokens, 200)
    assert.equal(ev.cachedWriteTokens, 40)
    assert.equal(ev.thoughtTokens, 30)
    assert.equal(ev.totalTokens, 690)
    assert.equal(ev.costCurrency, 'JPY')
    assert.equal(ev.costUsd, undefined)
  })

  it('sanitizes ACP notice events at server boundary and normalizes info/warning/error into MetisSystemNoticeEvent', async () => {
    const dir = makeTempDir('metis-m3-notice-')
    let clock = 1_700_100_000_000

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      sessionsDir: join(dir, 'acp-sessions'),
      now: () => (clock += 25),
      execCommand: async () => ({ ok: false, stdout: '', stderr: '' }),
      spawnImpl: () => {
        const ctrl = createMockAcpChild({
          protocolVersion: 1,
          onPrompt: (c, { id, sessionId }) => {
            // 1) Info notice with safe https actionUrl
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'notice',
                  severity: 'info',
                  title: 'Model updated',
                  message: 'Switched to faster reasoning profile.',
                  code: 'model_profile_info',
                  actionUrl: 'https://docs.example.com/profiles',
                },
              },
            })
            // 2) Warning notice with unsafe javascript: URL (must be stripped)
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'notice',
                  severity: 'warning',
                  title: 'Context nearly full',
                  message: '90% of context window used.\u0007\u001b[31m Consider compacting.\u001b[0m',
                  code: 'context_high',
                  actionUrl: 'javascript:alert(1)',
                },
              },
            })
            // 3) Error notice with remote http://evil URL, ANSI escapes, and Bearer secret (URL stripped & secret redacted)
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'notice',
                  severity: 'error',
                  title: 'Upstream auth failure\u0000',
                  message:
                    '\u001b[31mAuth failed with Bearer supersecrettoken1234567890\u001b[0m ' +
                    'x'.repeat(1000),
                  code: 'auth_failed',
                  actionUrl: 'http://evil.example.com/phish',
                },
              },
            })
            c.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
          },
        })
        return ctrl.child
      },
    })

    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(service)])
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      const session = await service.createSession({ driverId: 'agy', cwd: dir })
      await service.sendPrompt({ sessionId: session.sessionId, text: 'Trigger notices' })

      // Verify server boundary stripped unsafe URLs in stored ACP events
      const rawAcpNotices = service
        .getSessionEvents(session.sessionId)
        .events.filter((e) => e.event.kind === 'notice')
      assert.equal(rawAcpNotices.length, 3)

      const rawInfo = rawAcpNotices[0]!.event
      const rawWarn = rawAcpNotices[1]!.event
      const rawErr = rawAcpNotices[2]!.event
      if (rawInfo.kind === 'notice' && rawWarn.kind === 'notice' && rawErr.kind === 'notice') {
        assert.equal(rawInfo.actionUrl, 'https://docs.example.com/profiles')
        assert.equal(rawWarn.actionUrl, undefined)
        assert.equal(rawWarn.message.includes('\u0007'), false)
        assert.equal(rawWarn.message.includes('\u001b'), false)
        assert.equal(rawErr.actionUrl, undefined)
        assert.equal(rawErr.title, 'Upstream auth failure')
        assert.equal(rawErr.message.includes('supersecrettoken1234567890'), false)
        assert.ok(rawErr.message.includes('[REDACTED]'))
        assert.ok(rawErr.message.length <= 240)
      }

      // Verify unified GET /api/metis/sessions/events maps into MetisSystemNoticeEvent
      const res = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(session.sessionId)}`,
        ),
      )
      assert.equal(res.status, 200)
      const body = (await res.json()) as HostSessionEventsResponse
      const notices = body.events.filter(
        (e): e is MetisSystemNoticeEvent => e.kind === 'system_notice',
      )
      assert.equal(notices.length, 3)

      assert.equal(notices[0]!.severity, 'info')
      assert.equal(notices[0]!.title, 'Model updated')
      assert.equal(notices[0]!.code, 'model_profile_info')
      assert.equal(notices[0]!.actionUrl, 'https://docs.example.com/profiles')
      assert.equal(notices[0]!.detail, 'Switched to faster reasoning profile.')
      assert.equal(notices[0]!.label, 'Model updated')

      assert.equal(notices[1]!.severity, 'warning')
      assert.equal(notices[1]!.title, 'Context nearly full')
      assert.equal(notices[1]!.code, 'context_high')
      assert.equal(notices[1]!.actionUrl, undefined)
      assert.ok(notices[1]!.detail.includes('Consider compacting.'))

      assert.equal(notices[2]!.severity, 'error')
      assert.equal(notices[2]!.title, 'Upstream auth failure')
      assert.equal(notices[2]!.code, 'auth_failed')
      assert.equal(notices[2]!.actionUrl, undefined)
      assert.equal(notices[2]!.detail.includes('supersecrettoken1234567890'), false)

      // Also verify direct defense-in-depth sanitization on raw notice & system_notice events
      const directNormalized = normalizeAcpEventsToMetis('s-direct', [
        {
          seq: 1,
          timestamp: 100,
          event: {
            kind: 'notice',
            severity: 'warning',
            title: 'Direct unsafe',
            message: 'Do not trust raw URLs',
            code: 'raw_warn',
            actionUrl: 'http://evil.invalid/steal',
          },
        },
        {
          seq: 2,
          timestamp: 101,
          event: {
            kind: 'system_notice',
            label: 'quota_alert',
            detail: 'Quota warning',
            severity: 'warning',
            title: 'Quota Alert',
            code: 'quota_low',
            actionUrl: 'https://status.example.com/quota',
          },
        },
        {
          seq: 3,
          timestamp: 102,
          event: {
            kind: 'system_notice',
            label: 'bad_link',
            detail: 'Unsafe link stripped',
            actionUrl: 'javascript:void(0)',
          },
        },
      ]) as MetisSystemNoticeEvent[]
      assert.equal(directNormalized[0]!.actionUrl, undefined)
      assert.equal(directNormalized[1]!.severity, 'warning')
      assert.equal(directNormalized[1]!.title, 'Quota Alert')
      assert.equal(directNormalized[1]!.code, 'quota_low')
      assert.equal(directNormalized[1]!.actionUrl, 'https://status.example.com/quota')
      assert.equal(directNormalized[2]!.actionUrl, undefined)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('buffers compaction_summary_chunk per compactionId, merges on completed, cleans up on failed, and enforces 16KB cap', async () => {
    const dir = makeTempDir('metis-m3-compaction-')
    let clock = 1_700_200_000_000

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      sessionsDir: join(dir, 'acp-sessions'),
      now: () => (clock += 20),
      execCommand: async () => ({ ok: false, stdout: '', stderr: '' }),
      spawnImpl: () => {
        const ctrl = createMockAcpChild({
          protocolVersion: 1,
          onPrompt: (c, { id, sessionId }) => {
            // Stale chunk before started -> must be cleared when started arrives
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_summary_chunk',
                  compactionId: 'cmp-1',
                  text: 'STALE_CHUNK_MUST_BE_CLEARED',
                },
              },
            })
            // 1) started -> chunks -> completed (without explicit summary)
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_update',
                  compactionId: 'cmp-1',
                  status: 'started',
                  beforeTokens: 150_000,
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_summary_chunk',
                  compactionId: 'cmp-1',
                  text: 'Retained architecture decisions ',
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_summary_chunk',
                  compactionId: 'cmp-1',
                  text: 'and active test failures.',
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_update',
                  compactionId: 'cmp-1',
                  status: 'completed',
                  beforeTokens: 150_000,
                  afterTokens: 28_000,
                },
              },
            })

            // 2) failed compaction cleans up partial chunks and sanitizes errorMessage
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_update',
                  compactionId: 'cmp-fail',
                  status: 'started',
                  beforeTokens: 90_000,
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_summary_chunk',
                  compactionId: 'cmp-fail',
                  text: 'Partial summary that must be discarded',
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_update',
                  compactionId: 'cmp-fail',
                  status: 'failed',
                  errorMessage: '\u001b[31mSummarizer failed: api_key=sk-secret1234567890abcdef\u001b[0m',
                },
              },
            })

            // 3) 16KB UTF-8 cap test with multibyte characters
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_update',
                  compactionId: 'cmp-cap',
                  status: 'started',
                },
              },
            })
            // 7000 * 3 bytes = 21KB > 16KB cap
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_summary_chunk',
                  compactionId: 'cmp-cap',
                  text: '中'.repeat(4000),
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_summary_chunk',
                  compactionId: 'cmp-cap',
                  text: '文'.repeat(4000),
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_update',
                  compactionId: 'cmp-cap',
                  status: 'completed',
                  beforeTokens: 180_000,
                  afterTokens: 20_000,
                },
              },
            })

            c.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
          },
        })
        return ctrl.child
      },
    })

    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(service)])
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      const session = await service.createSession({ driverId: 'agy', cwd: dir })
      await service.sendPrompt({ sessionId: session.sessionId, text: 'Run compaction flows' })

      // Raw compaction_summary_chunk must NOT pollute stored ACP events
      const rawEvents = service.getSessionEvents(session.sessionId).events
      assert.equal(
        rawEvents.some((e) => e.event.kind === 'compaction_summary_chunk'),
        false,
      )

      const res = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(session.sessionId)}`,
        ),
      )
      assert.equal(res.status, 200)
      const body = (await res.json()) as HostSessionEventsResponse
      const compactions = body.events.filter(
        (e): e is MetisCompactionEvent => e.kind === 'compaction_update',
      )
      assert.equal(compactions.length, 6)

      // cmp-1 started & completed
      const cmp1Started = compactions[0]!
      assert.equal(cmp1Started.compactionId, 'cmp-1')
      assert.equal(cmp1Started.status, 'started')
      assert.equal(cmp1Started.beforeTokens, 150_000)

      const cmp1Done = compactions[1]!
      assert.equal(cmp1Done.compactionId, 'cmp-1')
      assert.equal(cmp1Done.status, 'completed')
      assert.equal(cmp1Done.beforeTokens, 150_000)
      assert.equal(cmp1Done.afterTokens, 28_000)
      assert.equal(cmp1Done.summary, 'Retained architecture decisions and active test failures.')
      assert.equal(cmp1Done.summary?.includes('STALE_CHUNK'), false)

      // cmp-fail started & failed
      const cmpFailDone = compactions[3]!
      assert.equal(cmpFailDone.compactionId, 'cmp-fail')
      assert.equal(cmpFailDone.status, 'failed')
      assert.equal(cmpFailDone.summary, undefined)
      assert.ok(cmpFailDone.errorMessage)
      assert.equal(cmpFailDone.errorMessage.includes('sk-secret1234567890abcdef'), false)
      assert.equal(cmpFailDone.errorMessage.includes('\u001b'), false)
      assert.ok(cmpFailDone.errorMessage.includes('[REDACTED]'))

      // cmp-cap completed capped at <= 16KB UTF-8 with valid UTF-8 characters (no U+FFFD)
      const cmpCapDone = compactions[5]!
      assert.equal(cmpCapDone.compactionId, 'cmp-cap')
      assert.equal(cmpCapDone.status, 'completed')
      assert.ok(cmpCapDone.summary)
      const byteLen = Buffer.byteLength(cmpCapDone.summary, 'utf8')
      assert.ok(byteLen <= 16 * 1024, `expected <= 16384 bytes, got ${byteLen}`)
      assert.ok(byteLen > 16 * 1024 - 8, `expected near 16KB cap, got ${byteLen}`)
      assert.equal(cmpCapDone.summary.includes('\uFFFD'), false)

      // Close session cleans up cleanly without throwing
      await service.closeSession(session.sessionId)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('returns turnTelemetry and read-only cached quota on GET /api/metis/sessions/events while keeping legacy ACP route compatible', async () => {
    const dir = makeTempDir('metis-m3-events-parity-')
    let clock = 1_700_300_000_000
    let execProbeCalls = 0

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      sessionsDir: join(dir, 'acp-sessions'),
      now: () => (clock += 200),
      execCommand: async () => {
        execProbeCalls += 1
        return { ok: false, stdout: '', stderr: 'should never be called on read-only events poll' }
      },
      spawnImpl: () => {
        const ctrl = createMockAcpChild({
          protocolVersion: 1,
          onPrompt: (c, { id, sessionId }) => {
            // Emit protocol quota_update to populate read-only cache without any subprocess probe
            c.send({
              jsonrpc: '2.0',
              method: 'quota/status_update',
              params: {
                pools: [
                  {
                    poolId: 'gemini-pro',
                    label: 'Gemini Models',
                    state: 'available',
                    meters: [
                      {
                        meterId: 'weekly',
                        label: 'Weekly Remaining',
                        remainingPercent: 72,
                        status: 'ok',
                      },
                    ],
                  },
                ],
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Telemetry parity response body.' },
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'notice',
                  severity: 'info',
                  title: 'Cache hit',
                  message: 'Prompt cache active.',
                  code: 'cache_hit',
                  actionUrl: 'https://example.com/cache',
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'compaction_update',
                  compactionId: 'cmp-parity',
                  status: 'completed',
                  beforeTokens: 100_000,
                  afterTokens: 25_000,
                  summary: 'Compacted early conversation history.',
                },
              },
            })
            c.send({
              jsonrpc: '2.0',
              id,
              result: {
                stopReason: 'end_turn',
                usage: {
                  inputTokens: 900,
                  outputTokens: 250,
                  cachedReadTokens: 400,
                  thoughtTokens: 60,
                  totalTokens: 1610,
                  costUsd: 0.015,
                  costCurrency: 'USD',
                },
              },
            })
          },
        })
        return ctrl.child
      },
    })

    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(service)])
    const unifiedHandler = createHostRuntimeFetchHandler(hostRuntime)
    const legacyAcpHandler = createAcpFetchHandler(service)

    try {
      const session = await service.createSession({ driverId: 'agy', cwd: dir })
      await service.sendPrompt({ sessionId: session.sessionId, text: 'Measure telemetry & quota' })

      const probeCountBeforePoll = execProbeCalls

      // 1) Unified GET /api/metis/sessions/events
      const unifiedRes = await unifiedHandler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(session.sessionId)}`,
        ),
      )
      assert.equal(unifiedRes.status, 200)
      const unified = (await unifiedRes.json()) as HostSessionEventsResponse

      // Zero blocking probes during getSessionEvents
      assert.equal(execProbeCalls, probeCountBeforePoll)

      // Turn telemetry parity
      assert.ok(unified.turnTelemetry, 'expected turnTelemetry on HostSessionEventsResponse')
      assert.equal(typeof unified.turnTelemetry.totalMs, 'number')
      assert.equal(typeof unified.turnTelemetry.llmMs, 'number')
      assert.equal(typeof unified.turnTelemetry.toolMs, 'number')
      assert.equal(typeof unified.turnTelemetry.ttftMs, 'number')
      assert.equal(typeof unified.turnTelemetry.tokPerSec, 'number')
      assert.equal(unified.turnTelemetry.outputTokens, 250)

      // Read-only cached quota parity
      assert.ok(unified.quota, 'expected cached quota on HostSessionEventsResponse')
      assert.equal(unified.quota.sourceKey, 'acp:agy')
      assert.equal(unified.quota.engineId, 'agy')
      assert.equal(unified.quota.status, 'ok')
      assert.equal(unified.quota.pools.length, 1)
      assert.equal(unified.quota.pools[0]!.meters[0]!.remainingPercent, 72)

      // Normalized M3 event types all present
      const usageEv = unified.events.find((e): e is MetisUsageEvent => e.kind === 'usage')
      assert.ok(usageEv)
      assert.equal(usageEv.thoughtTokens, 60)
      assert.equal(usageEv.cachedReadTokens, 400)
      assert.equal(usageEv.costUsd, 0.015)

      const noticeEv = unified.events.find(
        (e): e is MetisSystemNoticeEvent => e.kind === 'system_notice',
      )
      assert.ok(noticeEv)
      assert.equal(noticeEv.severity, 'info')
      assert.equal(noticeEv.title, 'Cache hit')
      assert.equal(noticeEv.actionUrl, 'https://example.com/cache')

      const compactionEv = unified.events.find(
        (e): e is MetisCompactionEvent => e.kind === 'compaction_update',
      )
      assert.ok(compactionEv)
      assert.equal(compactionEv.status, 'completed')
      assert.equal(compactionEv.beforeTokens, 100_000)
      assert.equal(compactionEv.afterTokens, 25_000)
      assert.equal(compactionEv.summary, 'Compacted early conversation history.')

      // 2) Legacy GET /api/metis/acp/sessions/events remains fully backward-compatible
      const legacyRes = await legacyAcpHandler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(session.sessionId)}`,
        ),
      )
      assert.equal(legacyRes.status, 200)
      const legacy = (await legacyRes.json()) as {
        readonly session: AcpSessionSummary
        readonly events: readonly AcpSessionEventEnvelope[]
        readonly engine?: { readonly id: string; readonly quota?: unknown }
      }
      assert.equal(legacy.session.sessionId, session.sessionId)
      assert.equal(legacy.session.usage?.thoughtTokens, 60)
      assert.equal(legacy.session.usage?.costUsd, 0.015)
      assert.ok(legacy.session.lastTelemetry)
      assert.equal(legacy.engine?.id, 'agy')
      assert.ok(legacy.engine?.quota)
      assert.ok(legacy.events.some((e) => e.event.kind === 'notice'))
      assert.ok(legacy.events.some((e) => e.event.kind === 'compaction_update'))
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('maps optional thinkingMs on turnTelemetry and falls back cleanly when no quota is cached', async () => {
    const cachedQuota: ProviderQuotaSnapshot = {
      sourceKey: 'acp:codex',
      engineId: 'codex',
      displayName: 'Codex',
      source: 'cli_probe',
      status: 'ok',
      fetchedAt: 1_700_000_000_000,
      pools: [
        {
          poolId: 'default',
          state: 'available',
          meters: [{ meterId: '5h', remainingPercent: 88, status: 'ok' }],
        },
      ],
    }

    const mockService: AcpEngineServiceLike = {
      hasSession: (id) => id === 'acp-s1' || id === 'acp-s2',
      getSessionSummary: (id) =>
        id === 'acp-s1'
          ? {
              sessionId: 'acp-s1',
              driverId: 'codex',
              lastActivityMs: 1_700_000_001_000,
              permissionMode: 'default',
              availableCommands: [],
              lastTelemetry: {
                estimatedTokPerSec: 64.5,
                ttftMs: 180,
                llmMs: 1200,
                toolDurationMs: 300,
                totalMs: 1500,
                thinkingMs: 420,
                usage: { outputTokens: 96 },
              },
            }
          : id === 'acp-s2'
            ? {
                sessionId: 'acp-s2',
                driverId: 'claude',
                lastActivityMs: 1_700_000_001_000,
                permissionMode: 'default',
                availableCommands: [],
              }
            : undefined,
      listSessions: () => [],
      listCachedQuotas: () => [cachedQuota],
      setPermissionMode: async () => {},
      startPromptAsync: () => ({ accepted: true }),
      getSessionEvents: (sessionId) => ({
        session: mockService.getSessionSummary(sessionId)!,
        events: [],
      }),
    }

    const runtime = createAcpEngineRuntime(mockService)

    const res1 = await runtime.getSessionEvents({ sessionId: 'acp-s1' })
    assert.deepEqual(res1.turnTelemetry, {
      tokPerSec: 64.5,
      ttftMs: 180,
      llmMs: 1200,
      toolMs: 300,
      totalMs: 1500,
      outputTokens: 96,
      thinkingMs: 420,
    })
    assert.deepEqual(res1.quota, cachedQuota)

    const res2 = await runtime.getSessionEvents({ sessionId: 'acp-s2' })
    assert.equal(res2.turnTelemetry, undefined)
    assert.equal(res2.quota, undefined)
  })
})
