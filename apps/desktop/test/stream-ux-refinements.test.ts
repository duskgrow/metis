import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { DesktopSnapshot, MessageItem, SessionItem } from '../renderer/bridge/types.ts'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes('/renderer/bridge/')
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) {
        return { url: pathToFileURL(fileURLToPath(candidate)).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
})

const { mergeAssistantMessageIntoList, normalizeChatHistory, normalizeWireEventMessage } =
  await import('../renderer/bridge/dsh-event-normalizers.ts')
const { applyElectronStreamBatch } = await import('../renderer/bridge/electron-stream.ts')
const { formatTokenCount } = await import('../renderer/bridge/dsh-telemetry.ts')

const noopHooks = { onCoordinator: () => {}, onHydrateNode: () => {}, onRefreshModelsAndSettings: () => {} }

function makeSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: 's1',
    title: 'Demo',
    hostId: 'h1',
    hostName: '本机',
    isRemote: false,
    project: 'metis',
    cwd: '/tmp/metis',
    branch: 'main',
    status: 'idle',
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: '刚刚',
    model: 'deepseek-reasoner',
    telemetry: {
      hostName: '本机',
      branch: 'main',
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 42.5,
      cacheHitPct: 88,
      cacheReadTokens: 10000,
      contextPct: 24,
      contextTokens: '30k',
      contextUsedTokens: 30000,
      contextWindow: 128000,
    },
    ...overrides,
  }
}

test('normalizeWireEventMessage attaches usage.reasoningTokens and mergeAssistantMessageIntoList accumulates them', () => {
  const m1 = normalizeWireEventMessage(
    {
      seq: 1,
      type: 'assistant/message',
      data: {
        usage: { reasoningTokens: 420 },
        message: { role: 'assistant', content: [{ type: 'reasoning', text: '第一步思考' }] },
      },
    },
    1,
  )
  const m2 = normalizeWireEventMessage(
    {
      seq: 2,
      type: 'assistant/message',
      data: {
        usage: { reasoningTokens: 780 },
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '第二步思考' },
            { type: 'text', text: '最终答案' },
          ],
        },
      },
    },
    2,
  )
  assert.ok(m1 && m2)
  assert.equal(m1.blocks?.[0]?.kind, 'reasoning')
  if (m1.blocks?.[0]?.kind === 'reasoning') assert.equal(m1.blocks[0].reasoningTokens, 420)

  const list: MessageItem[] = []
  mergeAssistantMessageIntoList(list, m1)
  mergeAssistantMessageIntoList(list, m2)
  assert.equal(list.length, 1)
  const firstBlock = list[0]?.blocks?.[0]
  assert.equal(firstBlock?.kind, 'reasoning')
  if (firstBlock?.kind === 'reasoning') {
    assert.equal(firstBlock.reasoningTokens, 1200)
    assert.equal(formatTokenCount(firstBlock.reasoningTokens), '1.2k')
  }
})

test('normalizeChatHistory preserves reasoningTokens across multi-step assistant turns', () => {
  const history = normalizeChatHistory({
    events: [
      { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '排查问题' }] } },
      {
        seq: 2,
        type: 'assistant/message',
        data: {
          usage: { reasoningTokens: 350 },
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: '查看日志' },
              { type: 'tool-call', id: 'tc1', name: 'bash', input: { command: 'ls' } },
            ],
          },
        },
      },
      {
        seq: 3,
        type: 'tool/result',
        data: { toolCallId: 'tc1', content: 'ok', durationMs: 120 },
      },
      {
        seq: 4,
        type: 'assistant/message',
        data: {
          usage: { reasoningTokens: 510 },
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: '总结原因' },
              { type: 'text', text: '已定位问题' },
            ],
          },
        },
      },
    ],
  })
  assert.equal(history.length, 2)
  const blocks = history[1]?.blocks ?? []
  assert.equal(blocks.length, 4)
  assert.equal(blocks[0]?.kind, 'reasoning')
  if (blocks[0]?.kind === 'reasoning') assert.equal(blocks[0].reasoningTokens, 350)
  assert.equal(blocks[2]?.kind, 'reasoning')
  if (blocks[2]?.kind === 'reasoning') assert.equal(blocks[2].reasoningTokens, 510)
})

test('applyElectronStreamBatch stamps and accumulates usage.reasoningTokens onto active streaming reasoning block', () => {
  const state = {
    sessions: [makeSession()],
    messagesBySession: {},
    hosts: [],
    mcpServersByNode: {},
    terminals: [],
  } as unknown as DesktopSnapshot

  const changed = applyElectronStreamBatch(
    {
      seq: 1,
      events: [
        { type: 'conversation.delta', sessionId: 's1', payload: { type: 'reasoning-delta', text: '分析中' } },
        { type: 'conversation.delta', sessionId: 's1', payload: { usage: { reasoningTokens: 640 } } },
        { type: 'conversation.delta', sessionId: 's1', payload: { usage: { reasoningTokens: 160 } } },
      ],
    },
    state,
    noopHooks,
  )
  assert.equal(changed, true)
  const blk = state.messagesBySession['s1']?.[0]?.blocks?.[0]
  assert.equal(blk?.kind, 'reasoning')
  if (blk?.kind === 'reasoning') assert.equal(blk.reasoningTokens, 800)
})
