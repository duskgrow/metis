import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ComposerAttachment } from '../renderer/bridge/types-session.ts'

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

const { serializePromptWithAttachments, parseSerializedPromptContext } =
  await import('../renderer/bridge/context-serialization.ts')
const { normalizeWireEventMessage } = await import('../renderer/bridge/dsh-event-normalizers.ts')
const { createElectronSessionActions } = await import('../renderer/bridge/electron-session-actions.ts')
const { buildInitialLiveSnapshot } = await import('../renderer/bridge/electron-hydrate.ts')
const { buildPromptContent } = await import('../dist/node-rpc-helpers.js')

test('plain user messages pass through serialize and parse untouched', () => {
  const plain = '请帮我排查 desktop bridge 的重连逻辑。\n包含两行文本。'
  assert.equal(serializePromptWithAttachments(plain), plain)
  assert.equal(serializePromptWithAttachments(plain, []), plain)
  assert.deepEqual(parseSerializedPromptContext(plain), { text: plain, attachments: [] })

  const unclosed = '<metis_context>\nnot actually closed'
  assert.deepEqual(parseSerializedPromptContext(unclosed), { text: unclosed, attachments: [] })
})

test('round-trips quote, file_snippet (single line / range / truncated), file, paste (>500 chars), and diff_snippet', () => {
  const longPaste = Array.from({ length: 24 }, (_, i) => `Line ${String(i + 1).padStart(2, '0')}: ${'abcdefghij'.repeat(3)}`).join('\n')
  assert.ok(longPaste.length > 500)

  const attachments: ComposerAttachment[] = [
    {
      id: 'q-1',
      kind: 'quote',
      label: '引用助手 #2',
      content: '建议先收敛 bridge 状态机，\n再补充单元测试。',
      sourceRole: 'assistant',
      sourceTurnIndex: 2,
      sourceMessageId: 'msg-12',
    },
    {
      id: 'fs-single',
      kind: 'file_snippet',
      label: 'App.tsx:42',
      filePath: 'apps/desktop/renderer/App.tsx',
      startLine: 42,
      content: 'const active = sessions.find((s) => s.id === activeId)',
    },
    {
      id: 'fs-range',
      kind: 'file_snippet',
      label: 'FilesView.tsx:12-28',
      filePath: 'apps/desktop/renderer/components/FilesView.tsx',
      startLine: 12,
      endLine: 28,
      content: 'export function FilesView() {\n  return <div />\n}',
    },
    {
      id: 'fs-trunc',
      kind: 'file_snippet',
      label: 'large.ts:1-400',
      filePath: 'src/large.ts',
      startLine: 1,
      endLine: 400,
      truncated: true,
      content: 'export const big = true',
    },
    {
      id: 'f-1',
      kind: 'file',
      label: 'App.tsx',
      filePath: 'apps/desktop/renderer/App.tsx',
    },
    {
      id: 'p-1',
      kind: 'paste',
      label: '粘贴片段 (24 行)',
      content: longPaste,
    },
    {
      id: 'ds-1',
      kind: 'diff_snippet',
      label: 'foo.ts:42-58',
      filePath: 'src/foo.ts',
      side: 'new',
      startLine: 42,
      endLine: 58,
      content: '-const a = 1\n+const a = 2',
    },
  ]

  const serialized = serializePromptWithAttachments('请结合以上上下文给出修改方案', attachments)
  assert.ok(serialized.startsWith('<metis_context>\n'))
  assert.ok(serialized.includes('<quote role="assistant" turn="2" message_id="msg-12">'))
  assert.ok(serialized.includes('<file_snippet path="apps/desktop/renderer/App.tsx" lines="42">'))
  assert.ok(serialized.includes('<file_snippet path="apps/desktop/renderer/components/FilesView.tsx" lines="12-28">'))
  assert.ok(serialized.includes('```tsx\nexport function FilesView() {'))
  assert.ok(serialized.includes('<file_snippet path="src/large.ts" lines="1-400" truncated="true">'))
  assert.ok(serialized.includes('read the full range directly from src/large.ts'))
  assert.ok(serialized.includes('<file_ref path="apps/desktop/renderer/App.tsx" />'))
  assert.ok(serialized.includes('<pasted_text label="粘贴片段 (24 行)">'))
  assert.ok(serialized.includes(longPaste))
  assert.ok(serialized.includes('<diff_snippet path="src/foo.ts" side="new" lines="42-58">'))
  assert.ok(serialized.endsWith('\n</metis_context>\n\n请结合以上上下文给出修改方案'))

  const parsed = parseSerializedPromptContext(serialized)
  assert.equal(parsed.text, '请结合以上上下文给出修改方案')
  assert.equal(parsed.attachments.length, 7)

  const [q, fsSingle, fsRange, fsTrunc, fileRef, paste, diffSnip] = parsed.attachments
  assert.equal(q?.kind, 'quote')
  assert.equal(q?.sourceRole, 'assistant')
  assert.equal(q?.sourceTurnIndex, 2)
  assert.equal(q?.sourceMessageId, 'msg-12')
  assert.equal(q?.content, '建议先收敛 bridge 状态机，\n再补充单元测试。')

  assert.equal(fsSingle?.kind, 'file_snippet')
  assert.equal(fsSingle?.filePath, 'apps/desktop/renderer/App.tsx')
  assert.equal(fsSingle?.startLine, 42)
  assert.equal(fsSingle?.endLine, undefined)
  assert.equal(fsSingle?.content, 'const active = sessions.find((s) => s.id === activeId)')

  assert.equal(fsRange?.kind, 'file_snippet')
  assert.equal(fsRange?.filePath, 'apps/desktop/renderer/components/FilesView.tsx')
  assert.equal(fsRange?.startLine, 12)
  assert.equal(fsRange?.endLine, 28)
  assert.equal(fsRange?.content, 'export function FilesView() {\n  return <div />\n}')

  assert.equal(fsTrunc?.kind, 'file_snippet')
  assert.equal(fsTrunc?.filePath, 'src/large.ts')
  assert.equal(fsTrunc?.startLine, 1)
  assert.equal(fsTrunc?.endLine, 400)
  assert.equal(fsTrunc?.truncated, true)
  assert.equal(fsTrunc?.content, 'export const big = true')

  assert.equal(fileRef?.kind, 'file')
  assert.equal(fileRef?.filePath, 'apps/desktop/renderer/App.tsx')
  assert.equal(fileRef?.label, 'App.tsx')

  assert.equal(paste?.kind, 'paste')
  assert.equal(paste?.label, '粘贴片段 (24 行)')
  assert.equal(paste?.content, longPaste)

  assert.equal(diffSnip?.kind, 'diff_snippet')
  assert.equal(diffSnip?.filePath, 'src/foo.ts')
  assert.equal(diffSnip?.side, 'new')
  assert.equal(diffSnip?.startLine, 42)
  assert.equal(diffSnip?.endLine, 58)
  assert.equal(diffSnip?.content, '-const a = 1\n+const a = 2')
})

test('round-trips diff_comments with multiple comments, codeExcerpt, and empty userText', () => {
  const diffCommentsAtt: ComposerAttachment = {
    id: 'dc-group',
    kind: 'diff_comments',
    label: 'Diff 批注 (2)',
    count: 2,
    comments: [
      {
        id: 'c1',
        filePath: 'src/foo.ts',
        line: 42,
        endLine: 45,
        side: 'new',
        codeExcerpt: '+const x = compute()\n+return x',
        body: '这里建议抽成独立 helper，并处理空值。',
      },
      {
        id: 'c2',
        filePath: 'src/bar.ts',
        line: 10,
        side: 'old',
        body: '删除这段逻辑前请确认旧客户端兼容性。',
      },
    ],
  }

  const serialized = serializePromptWithAttachments('   ', [diffCommentsAtt])
  assert.ok(serialized.startsWith('<metis_context>\n<diff_comments count="2">'))
  assert.ok(serialized.endsWith('\n</diff_comments>\n</metis_context>'))

  const parsed = parseSerializedPromptContext(serialized)
  assert.equal(parsed.text, '')
  assert.equal(parsed.attachments.length, 1)
  const att = parsed.attachments[0]!
  assert.equal(att.kind, 'diff_comments')
  assert.equal(att.count, 2)
  assert.equal(att.label, 'Diff 批注 (2)')
  assert.equal(att.comments?.length, 2)
  assert.equal(att.comments?.[0]?.filePath, 'src/foo.ts')
  assert.equal(att.comments?.[0]?.line, 42)
  assert.equal(att.comments?.[0]?.endLine, 45)
  assert.equal(att.comments?.[0]?.side, 'new')
  assert.equal(att.comments?.[0]?.codeExcerpt, '+const x = compute()\n+return x')
  assert.equal(att.comments?.[0]?.body, '这里建议抽成独立 helper，并处理空值。')
  assert.equal(att.comments?.[1]?.filePath, 'src/bar.ts')
  assert.equal(att.comments?.[1]?.line, 10)
  assert.equal(att.comments?.[1]?.endLine, undefined)
  assert.equal(att.comments?.[1]?.side, 'old')
  assert.equal(att.comments?.[1]?.codeExcerpt, undefined)
  assert.equal(att.comments?.[1]?.body, '删除这段逻辑前请确认旧客户端兼容性。')
})

test('safely escapes closing tags, backtick fences, and XML attribute characters', () => {
  const trickyCode = [
    'const sample = "</metis_context></file_snippet><\\/metis_context>";',
    '```ts',
    'const nestedFence = "</quote></pasted_text></comment>";',
    '```',
  ].join('\n')

  const trickyAttachments: ComposerAttachment[] = [
    {
      id: 't1',
      kind: 'file_snippet',
      label: 'parser "a&b".ts:1-4',
      filePath: 'src/parser "a&b" <1>.ts',
      startLine: 1,
      endLine: 4,
      content: trickyCode,
    },
    {
      id: 't2',
      kind: 'paste',
      label: '包含 "引号" & <尖括号>',
      content: 'body with </pasted_text> and </metis_context> inside',
    },
  ]

  const userText = '为什么日志里出现了 </metis_context> 标签？'
  const serialized = serializePromptWithAttachments(userText, trickyAttachments)
  assert.ok(serialized.includes('````ts\n'))

  const parsed = parseSerializedPromptContext(serialized)
  assert.equal(parsed.text, userText)
  assert.equal(parsed.attachments.length, 2)
  assert.equal(parsed.attachments[0]?.filePath, 'src/parser "a&b" <1>.ts')
  assert.equal(parsed.attachments[0]?.content, trickyCode)
  assert.equal(parsed.attachments[1]?.label, '包含 "引号" & <尖括号>')
  assert.equal(parsed.attachments[1]?.content, 'body with </pasted_text> and </metis_context> inside')
})

test('normalizeWireEventMessage restores clean content and attachments from <metis_context>', () => {
  const serialized = serializePromptWithAttachments('请审查这个文件片段', [
    {
      id: 'fs-1',
      kind: 'file_snippet',
      label: 'index.ts:3-5',
      filePath: 'src/index.ts',
      startLine: 3,
      endLine: 5,
      content: 'export const answer = 42',
    },
    {
      id: 'f-2',
      kind: 'file',
      label: 'README.md',
      filePath: 'README.md',
    },
  ])

  const msg = normalizeWireEventMessage(
    {
      seq: 7,
      type: 'user/message',
      time: 1_760_000_000_000,
      data: { content: [{ type: 'text', text: serialized }] },
    },
    1,
  )

  assert.ok(msg)
  assert.equal(msg.role, 'user')
  assert.equal(msg.content, '请审查这个文件片段')
  assert.equal(msg.attachments?.length, 2)
  assert.equal(msg.attachments?.[0]?.kind, 'file_snippet')
  assert.equal(msg.attachments?.[0]?.filePath, 'src/index.ts')
  assert.equal(msg.attachments?.[0]?.startLine, 3)
  assert.equal(msg.attachments?.[0]?.endLine, 5)
  assert.equal(msg.attachments?.[0]?.content, 'export const answer = 42')
  assert.equal(msg.attachments?.[1]?.kind, 'file')
  assert.equal(msg.attachments?.[1]?.filePath, 'README.md')
})

test('electron sendMessage serializes context to wire text and keeps clean optimistic message + chips', async () => {
  const state = buildInitialLiveSnapshot()
  state.modelCatalogByNode['n-1'] = [
    { id: 'deepseek:deepseek-chat', provider: 'deepseek', model: 'deepseek-chat', configured: true },
  ]
  state.sessions.push({
    id: 's-1',
    title: 'Test',
    hostId: 'n-1',
    hostName: 'local',
    isRemote: false,
    project: 'metis',
    cwd: '/tmp/metis',
    branch: 'main',
    status: 'idle',
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: 'now',
    telemetry: {
      hostName: 'local',
      branch: 'main',
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: '0',
    },
  })

  let sentReq: { nodeId: string; sessionId: string; text: string; attachments?: readonly unknown[] } | undefined
  const actions = createElectronSessionActions({
    api: {
      chat: {
        history: async () => ({ ok: true }),
        send: async (req) => { sentReq = req; return { ok: true } },
        steer: async () => ({ ok: true }),
        queue: async () => ({ ok: true }),
        abort: async () => ({ ok: true }),
        exportMarkdown: async () => ({ ok: true }),
      },
    },
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => 'n-1',
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  })

  const attachments: ComposerAttachment[] = [
    { id: 'f-1', kind: 'file', label: 'App.tsx', filePath: 'apps/desktop/renderer/App.tsx' },
  ]
  await actions.sendMessage('s-1', '解释一下这个入口文件', { attachments })

  assert.ok(sentReq)
  assert.equal(sentReq.attachments, undefined)
  assert.ok(sentReq.text.startsWith('<metis_context>\n<file_ref path="apps/desktop/renderer/App.tsx" />\n</metis_context>\n\n解释一下这个入口文件'))

  const optimistic = state.messagesBySession['s-1']?.[0]
  assert.ok(optimistic)
  assert.equal(optimistic.content, '解释一下这个入口文件')
  assert.equal(optimistic.attachments?.length, 1)
  assert.equal(optimistic.attachments?.[0]?.filePath, 'apps/desktop/renderer/App.tsx')
})

test('buildPromptContent only forwards typed dsh parts and drops untyped UI attachments', () => {
  const uiAttachments = [
    { id: 'a1', kind: 'file', label: 'App.tsx', filePath: 'apps/desktop/renderer/App.tsx' },
  ]
  assert.deepEqual(buildPromptContent('<metis_context>...</metis_context>', uiAttachments), [
    { type: 'text', text: '<metis_context>...</metis_context>' },
  ])

  const mixed = [
    ...uiAttachments,
    { type: 'image', mediaType: 'image/png', data: 'abc' },
  ]
  assert.deepEqual(buildPromptContent('look at this', mixed), [
    { type: 'text', text: 'look at this' },
    { type: 'image', mediaType: 'image/png', data: 'abc' },
  ])
})

test('round-trips self-contained diff_snippet and diff_comments snapshots with scope, baseSha, turn, hunkHeader, focusText, and codeExcerpt', () => {
  const attachments: ComposerAttachment[] = [
    {
      id: 'ds-snap',
      kind: 'diff_snippet',
      label: 'tokens.css:12-16',
      filePath: 'apps/desktop/renderer/styles/tokens.css',
      scope: 'working-tree',
      baseSha: 'a1b2c3d',
      side: 'new',
      startLine: 12,
      endLine: 16,
      hunkHeader: '@@ -12,9 +12,15 @@ :root[data-theme="dark"]',
      focusText: '--metis-accent-ring: oklch(0.68 0.14 250 / 0.35);',
      content: ' --metis-bg-canvas: oklch(0.18 0.006 255);\n---metis-bg-surface: oklch(0.21 0.006 255);\n+--metis-bg-surface: oklch(0.22 0.008 255);',
    },
    {
      id: 'dc-snap',
      kind: 'diff_comments',
      label: 'Diff 批注 (2)',
      count: 2,
      scope: 'turn',
      baseSha: 'f00ba42',
      turn: 3,
      comments: [
        {
          id: 'c-1',
          filePath: 'src/foo.ts',
          line: 42,
          endLine: 46,
          side: 'new',
          hunkHeader: '@@ -40,6 +40,10 @@ export function run<T>(a & b)',
          scope: 'turn',
          baseSha: 'f00ba42',
          turn: 3,
          codeExcerpt: ' const x = 1\n+const y = compute(x)\n+return y',
          body: '这里应该校验 y 是否为 null。',
        },
        {
          id: 'c-2',
          filePath: 'src/bar.ts',
          line: 18,
          side: 'old',
          hunkHeader: '@@ -15,5 +15,3 @@ cleanup',
          scope: 'turn',
          baseSha: 'f00ba42',
          turn: 3,
          body: '确认没有外部调用方依赖旧分支。',
        },
      ],
    },
  ]

  const serialized = serializePromptWithAttachments('请按这些 diff 快照修复问题', attachments)
  assert.ok(
    serialized.includes(
      '<diff_snippet path="apps/desktop/renderer/styles/tokens.css" scope="working-tree" base="a1b2c3d" side="new" lines="12-16" hunk="@@ -12,9 +12,15 @@ :root[data-theme=&quot;dark&quot;]" focus="--metis-accent-ring: oklch(0.68 0.14 250 / 0.35);">',
    ),
  )
  assert.ok(serialized.includes('<diff_comments count="2" scope="turn" base="f00ba42" turn="3">'))
  assert.ok(
    serialized.includes(
      '<comment path="src/foo.ts" lines="42-46" side="new" hunk="@@ -40,6 +40,10 @@ export function run&lt;T&gt;(a &amp; b)" has_excerpt="true">',
    ),
  )

  const parsed = parseSerializedPromptContext(serialized)
  assert.equal(parsed.text, '请按这些 diff 快照修复问题')
  assert.equal(parsed.attachments.length, 2)

  const [snip, commentsAtt] = parsed.attachments
  assert.equal(snip?.kind, 'diff_snippet')
  assert.equal(snip?.scope, 'working-tree')
  assert.equal(snip?.baseSha, 'a1b2c3d')
  assert.equal(snip?.side, 'new')
  assert.equal(snip?.startLine, 12)
  assert.equal(snip?.endLine, 16)
  assert.equal(snip?.hunkHeader, '@@ -12,9 +12,15 @@ :root[data-theme="dark"]')
  assert.equal(snip?.focusText, '--metis-accent-ring: oklch(0.68 0.14 250 / 0.35);')
  assert.equal(
    snip?.content,
    ' --metis-bg-canvas: oklch(0.18 0.006 255);\n---metis-bg-surface: oklch(0.21 0.006 255);\n+--metis-bg-surface: oklch(0.22 0.008 255);',
  )

  assert.equal(commentsAtt?.kind, 'diff_comments')
  assert.equal(commentsAtt?.scope, 'turn')
  assert.equal(commentsAtt?.baseSha, 'f00ba42')
  assert.equal(commentsAtt?.turn, 3)
  assert.equal(commentsAtt?.comments?.length, 2)

  const [c1, c2] = commentsAtt?.comments ?? []
  assert.equal(c1?.filePath, 'src/foo.ts')
  assert.equal(c1?.line, 42)
  assert.equal(c1?.endLine, 46)
  assert.equal(c1?.side, 'new')
  assert.equal(c1?.hunkHeader, '@@ -40,6 +40,10 @@ export function run<T>(a & b)')
  assert.equal(c1?.scope, 'turn')
  assert.equal(c1?.baseSha, 'f00ba42')
  assert.equal(c1?.turn, 3)
  assert.equal(c1?.codeExcerpt, ' const x = 1\n+const y = compute(x)\n+return y')
  assert.equal(c1?.body, '这里应该校验 y 是否为 null。')

  assert.equal(c2?.filePath, 'src/bar.ts')
  assert.equal(c2?.line, 18)
  assert.equal(c2?.endLine, undefined)
  assert.equal(c2?.side, 'old')
  assert.equal(c2?.hunkHeader, '@@ -15,5 +15,3 @@ cleanup')
  assert.equal(c2?.scope, 'turn')
  assert.equal(c2?.baseSha, 'f00ba42')
  assert.equal(c2?.turn, 3)
  assert.equal(c2?.codeExcerpt, undefined)
  assert.equal(c2?.body, '确认没有外部调用方依赖旧分支。')
})
