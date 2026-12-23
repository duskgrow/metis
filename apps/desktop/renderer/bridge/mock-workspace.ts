import type {
  DiffFileEntry,
  HostFileReadData,
  HostFilesListing,
  WorkspaceFileNode,
  WorkspaceFileReadData,
  WorkspaceFilesSearchResult,
  WorkspaceFileWriteRequest,
  WorkspaceFileWriteResponse,
} from './types'

const METIS_DIFFS: DiffFileEntry[] = [
  {
    path: 'apps/desktop/renderer/styles/tokens.css',
    status: 'modified',
    added: 18,
    removed: 4,
    hunks: [
      {
        header: '@@ -12,9 +12,15 @@ :root[data-theme="dark"]',
        oldStart: 12,
        oldLines: 9,
        newStart: 12,
        newLines: 15,
        lines: [
          { type: 'context', oldLine: 12, newLine: 12, content: '  --metis-bg-canvas: oklch(0.18 0.006 255);' },
          { type: 'del', oldLine: 13, content: '  --metis-bg-surface: oklch(0.21 0.006 255);' },
          { type: 'add', newLine: 13, content: '  --metis-bg-surface: oklch(0.22 0.008 255);' },
          { type: 'add', newLine: 14, content: '  --metis-bg-elevated: oklch(0.25 0.009 255);' },
          { type: 'add', newLine: 15, content: '  --metis-accent-ring: oklch(0.68 0.14 250 / 0.35);' },
          { type: 'context', oldLine: 14, newLine: 16, content: '  --metis-border-subtle: oklch(0.30 0.008 255);' },
        ],
      },
    ],
  },
  {
    path: 'apps/desktop/renderer/bridge/electron-bridge.ts',
    status: 'added',
    added: 130,
    removed: 0,
    hunks: [
      {
        header: '@@ -0,0 +1,8 @@',
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 8,
        lines: [
          { type: 'add', newLine: 1, content: "import { createMockBridge } from './mock-bridge'" },
          { type: 'add', newLine: 2, content: "import type { FixtureName, RendererBridge } from './types'" },
          { type: 'add', newLine: 3, content: '' },
          { type: 'add', newLine: 4, content: 'export function createElectronBridge(fixture: FixtureName): RendererBridge {' },
          { type: 'add', newLine: 5, content: '  const fallback = createMockBridge(fixture)' },
          { type: 'add', newLine: 6, content: '  return fallback' },
          { type: 'add', newLine: 7, content: '}' },
        ],
      },
    ],
  },
  {
    path: 'packages/relay/src/keepalive.ts',
    status: 'modified',
    added: 12,
    removed: 5,
    hunks: [
      {
        header: '@@ -41,8 +41,11 @@ export class RelayKeepalive',
        oldStart: 41,
        oldLines: 8,
        newStart: 41,
        newLines: 11,
        lines: [
          { type: 'context', oldLine: 41, newLine: 41, content: '  onPong(): void {' },
          { type: 'del', oldLine: 42, content: '    this.missedPings = 0' },
          { type: 'add', newLine: 42, content: '    this.missedPings = 0' },
          { type: 'add', newLine: 43, content: '    this.lastPongAt = this.now()' },
          { type: 'add', newLine: 44, content: '    this.rescheduleProbe()' },
          { type: 'context', oldLine: 43, newLine: 45, content: '  }' },
        ],
      },
    ],
  },
]

const SECONDARY_DIFFS: DiffFileEntry[] = [
  {
    path: 'src/worker/scheduler.ts',
    status: 'modified',
    added: 9,
    removed: 3,
    hunks: [
      {
        header: '@@ -20,6 +20,10 @@ export function pickNextJob',
        oldStart: 20,
        oldLines: 6,
        newStart: 20,
        newLines: 10,
        lines: [
          { type: 'context', oldLine: 20, newLine: 20, content: '  const ready = queue.filter((j) => j.ready)' },
          { type: 'del', oldLine: 21, content: '  return ready[0]' },
          { type: 'add', newLine: 21, content: '  ready.sort((a, b) => b.priority - a.priority)' },
          { type: 'add', newLine: 22, content: '  return ready[0] ?? null' },
        ],
      },
    ],
  },
]

const METIS_FILES: WorkspaceFileNode[] = [
  {
    path: 'apps',
    name: 'apps',
    kind: 'dir',
    children: [
      {
        path: 'apps/desktop',
        name: 'desktop',
        kind: 'dir',
        children: [
          {
            path: 'apps/desktop/renderer/App.tsx',
            name: 'App.tsx',
            kind: 'file',
            content: [
              "import { useMetisBridge } from './bridge/context'",
              '',
              'export function App() {',
              '  const { bridge, snapshot, theme, setTheme } = useMetisBridge()',
              '  if (!snapshot) return null',
              '  return <main data-theme={theme}>{snapshot.sessions.length} sessions</main>',
              '}',
            ].join('\n'),
          },
          {
            path: 'apps/desktop/renderer/styles/tokens.css',
            name: 'tokens.css',
            kind: 'file',
            content: [
              ':root[data-theme="dark"] {',
              '  --metis-bg-canvas: oklch(0.18 0.006 255);',
              '  --metis-bg-surface: oklch(0.22 0.008 255);',
              '  --metis-bg-elevated: oklch(0.25 0.009 255);',
              '  --metis-border-subtle: oklch(0.30 0.008 255);',
              '}',
            ].join('\n'),
          },
          {
            path: 'apps/desktop/src/ipc-contract.ts',
            name: 'ipc-contract.ts',
            kind: 'file',
            content: [
              'export const METIS_IPC_CHANNELS = {',
              "  workbenchSnapshot: 'metis:workbench:snapshot',",
              "  streamBatch: 'metis:stream:batch',",
              '} as const',
            ].join('\n'),
          },
        ],
      },
    ],
  },
  {
    path: 'packages',
    name: 'packages',
    kind: 'dir',
    children: [
      {
        path: 'packages/relay/src/keepalive.ts',
        name: 'keepalive.ts',
        kind: 'file',
        content: [
          'export class RelayKeepalive {',
          '  private missedPings = 0',
          '  private lastPongAt = 0',
          '  onPong(): void {',
          '    this.missedPings = 0',
          '    this.lastPongAt = Date.now()',
          '  }',
          '}',
        ].join('\n'),
      },
    ],
  },
  {
    path: 'README.md',
    name: 'README.md',
    kind: 'file',
    content: '# Metis\n\n独立多宿主 Agent 工作台套件（Desktop / TUI / Mobile）。\n',
  },
]

const SECONDARY_FILES: WorkspaceFileNode[] = [
  {
    path: 'src',
    name: 'src',
    kind: 'dir',
    children: [
      {
        path: 'src/worker/scheduler.ts',
        name: 'scheduler.ts',
        kind: 'file',
        content: 'export function pickNextJob<T extends { ready: boolean; priority: number }>(queue: T[]) {\n  return [...queue].filter((j) => j.ready).sort((a, b) => b.priority - a.priority)[0] ?? null\n}\n',
      },
    ],
  },
]

export function getMockWorkspaceDiff(_nodeId: string, workspaceId: string): DiffFileEntry[] {
  const source = workspaceId === 'metis' ? METIS_DIFFS : SECONDARY_DIFFS
  return structuredClone(source)
}

export function getMockWorkspaceFiles(_nodeId: string, workspaceId: string): WorkspaceFileNode[] {
  const source = workspaceId === 'metis' ? METIS_FILES : SECONDARY_FILES
  return structuredClone(source)
}

function collectFlatMockNodes(
  nodes: readonly WorkspaceFileNode[],
  filesOnly: boolean,
  out: WorkspaceFileNode[] = [],
): WorkspaceFileNode[] {
  for (const node of nodes) {
    if (node.kind === 'file' || !filesOnly) {
      out.push({ path: node.path, name: node.name, kind: node.kind })
    }
    if (node.children) {
      collectFlatMockNodes(node.children, filesOnly, out)
    }
  }
  return out
}

export function searchMockWorkspaceFiles(
  nodeId: string,
  workspaceId: string,
  opts?: {
    readonly query?: string
    readonly limit?: number
    readonly filesOnly?: boolean
  },
): WorkspaceFilesSearchResult {
  const tree = getMockWorkspaceFiles(nodeId, workspaceId)
  const filesOnly = opts?.filesOnly ?? true
  const flat = collectFlatMockNodes(tree, filesOnly)
  const q = opts?.query?.trim().replace(/\\/g, '/').toLowerCase() ?? ''
  const filtered = q ? flat.filter((n) => n.path.toLowerCase().includes(q)) : flat
  const limit =
    opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit >= 1
      ? Math.floor(opts.limit)
      : 2000
  const truncated = filtered.length > limit
  return {
    entries: truncated ? filtered.slice(0, limit) : filtered,
    truncated,
  }
}

function findFileContent(nodes: WorkspaceFileNode[], targetPath: string): string | null {
  for (const node of nodes) {
    if (node.kind === 'file' && node.path === targetPath) {
      return node.content ?? ''
    }
    if (node.children) {
      const nested = findFileContent(node.children, targetPath)
      if (nested !== null) return nested
    }
  }
  return null
}

export function readMockWorkspaceFile(_nodeId: string, targetPath: string): string | null {
  return findFileContent(METIS_FILES, targetPath) ?? findFileContent(SECONDARY_FILES, targetPath)
}

function fallbackHashHex(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export async function computeTextSha256Hex(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (subtle && typeof TextEncoder !== 'undefined') {
    try {
      const bytes = new TextEncoder().encode(text)
      const digest = await subtle.digest('SHA-256', bytes)
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
    } catch {
      // Fallback when subtle crypto is unavailable in restricted contexts
    }
  }
  return fallbackHashHex(text)
}

export interface MockWorkspaceFileEntry {
  content: string
  mtimeMs: number
  sha256: string
}

export interface MockWorkspaceFileStore {
  readFile(nodeId: string, targetPath: string): string | null
  readFileDetail(nodeId: string, targetPath: string): WorkspaceFileReadData | null
  writeFile(
    nodeId: string,
    req: WorkspaceFileWriteRequest,
  ): Promise<{
    ok: boolean
    result?: WorkspaceFileWriteResponse
    code?: string
    error?: string
    currentMtimeMs?: number
    currentSha256?: string
  }>
}

export function createMockWorkspaceFileStore(
  now: () => number = () => Date.now(),
): MockWorkspaceFileStore {
  const overrides = new Map<string, MockWorkspaceFileEntry>()
  const keyFor = (nodeId: string, targetPath: string): string =>
    `${nodeId || 'local'}::${targetPath.replace(/\\/g, '/').replace(/^\/+/, '')}`

  return {
    readFile(nodeId, targetPath) {
      const hit = overrides.get(keyFor(nodeId, targetPath))
      if (hit) return hit.content
      return readMockWorkspaceFile(nodeId, targetPath)
    },
    readFileDetail(nodeId, targetPath) {
      const hit = overrides.get(keyFor(nodeId, targetPath))
      const text = hit ? hit.content : readMockWorkspaceFile(nodeId, targetPath)
      if (text === null) return null
      const normPath = targetPath.replace(/\\/g, '/').replace(/^\/+/, '')
      const isSvg = /\.svg$/i.test(normPath)
      const lines = text.length === 0 ? 0 : text.replace(/\r\n/g, '\n').split('\n').length
      const size =
        typeof TextEncoder !== 'undefined'
          ? new TextEncoder().encode(text).byteLength
          : text.length
      return {
        path: normPath,
        text,
        binary: false,
        truncated: false,
        totalLines: lines,
        lines,
        startLine: 1,
        endLine: lines,
        eof: true,
        size,
        mtimeMs: hit?.mtimeMs ?? 1734600000000,
        ...(isSvg ? { mimeType: 'image/svg+xml' } : {}),
      }
    },
    async writeFile(nodeId, req) {
      const normPath = req.path.trim().replace(/\\/g, '/').replace(/^\/+/, '')
      if (!normPath || normPath.split('/').includes('..') || normPath.split('/').includes('.git')) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          error: '不允许写入该路径',
        }
      }
      const key = keyFor(nodeId, normPath)
      const existing = overrides.get(key)
      const baseContent = existing?.content ?? readMockWorkspaceFile(nodeId, normPath)
      const currentMtimeMs = existing?.mtimeMs ?? 1734600000000
      const currentSha256 =
        existing?.sha256 ?? (baseContent !== null ? await computeTextSha256Hex(baseContent) : '')

      if (
        req.expectedSha256 !== undefined &&
        currentSha256 &&
        req.expectedSha256.trim().toLowerCase() !== currentSha256.toLowerCase()
      ) {
        return {
          ok: false,
          code: 'FILE_CONFLICT',
          error: '文件已被外部修改，请刷新后再保存或强制覆盖',
          currentMtimeMs,
          currentSha256,
        }
      }
      if (
        req.expectedMtimeMs !== undefined &&
        Number.isFinite(req.expectedMtimeMs) &&
        Math.abs(req.expectedMtimeMs - currentMtimeMs) > 1
      ) {
        return {
          ok: false,
          code: 'FILE_CONFLICT',
          error: '文件已被外部修改，请刷新后再保存或强制覆盖',
          currentMtimeMs,
          currentSha256,
        }
      }

      const nextSha256 = await computeTextSha256Hex(req.content)
      const nextMtimeMs = Math.max(now(), currentMtimeMs + 1)
      overrides.set(key, {
        content: req.content,
        mtimeMs: nextMtimeMs,
        sha256: nextSha256,
      })
      const sizeBytes =
        typeof TextEncoder !== 'undefined'
          ? new TextEncoder().encode(req.content).byteLength
          : req.content.length
      return {
        ok: true,
        result: {
          ok: true,
          path: normPath,
          sizeBytes,
          mtimeMs: nextMtimeMs,
          sha256: nextSha256,
        },
      }
    },
  }
}

const MOCK_HOST_HOME = '/home/dev'

const MOCK_HOST_FILES: Readonly<Record<string, string>> = {
  '/home/dev/.metis/config.json': '{\n  "version": 1,\n  "deviceLabel": "dev-workstation"\n}\n',
  '/home/dev/notes/todo.md': '# 外部笔记\n\n- 检查 `apps/desktop/renderer/App.tsx:10`\n- 验证远程外部文件只读预览\n',
  '/etc/hosts': '127.0.0.1 localhost\n::1 localhost\n',
}

function normalizeMockHostPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, '/')
  if (trimmed === '~') return MOCK_HOST_HOME
  if (trimmed.startsWith('~/')) return `${MOCK_HOST_HOME}/${trimmed.slice(2)}`
  return trimmed.replace(/\/+$/, '') || '/'
}

function mockParentDir(normPath: string): string | null {
  if (normPath === '/') return null
  const idx = normPath.lastIndexOf('/')
  if (idx <= 0) return '/'
  return normPath.slice(0, idx)
}

export function readMockHostFile(
  _nodeId: string,
  rawPath: string,
): { ok: true; file: HostFileReadData } | { ok: false; code: string; error: string } {
  const norm = normalizeMockHostPath(rawPath)
  const content = MOCK_HOST_FILES[norm]
  if (content !== undefined) {
    const lines = content.endsWith('\n') ? content.slice(0, -1).split('\n') : content.split('\n')
    return {
      ok: true,
      file: {
        path: norm,
        parentDir: mockParentDir(norm) ?? '/',
        text: content,
        binary: false,
        truncated: false,
        totalLines: lines.length,
        lines: lines.length,
        startLine: 1,
        endLine: lines.length,
        eof: true,
        size: content.length,
        mtimeMs: 1734600000000,
      },
    }
  }
  if (norm === MOCK_HOST_HOME || norm === '/home/dev/.metis' || norm === '/home/dev/notes' || norm === '/etc') {
    return { ok: false, code: 'NOT_A_FILE', error: '目标路径不是可预览的普通文件（可能是目录或设备文件）。' }
  }
  return { ok: false, code: 'NOT_FOUND', error: '文件不存在或无法找到，请检查路径是否正确。' }
}

export function listMockHostFiles(
  _nodeId: string,
  rawDir?: string,
): { ok: true; listing: HostFilesListing } | { ok: false; code: string; error: string } {
  const dir = rawDir?.trim() ? normalizeMockHostPath(rawDir) : MOCK_HOST_HOME
  if (dir === MOCK_HOST_HOME) {
    return {
      ok: true,
      listing: {
        dir,
        parentDir: '/home',
        home: MOCK_HOST_HOME,
        entries: [
          { name: '.metis', path: '/home/dev/.metis', kind: 'dir' },
          { name: 'notes', path: '/home/dev/notes', kind: 'dir' },
        ],
        truncated: false,
      },
    }
  }
  if (dir === '/home/dev/.metis') {
    return {
      ok: true,
      listing: {
        dir,
        parentDir: MOCK_HOST_HOME,
        home: MOCK_HOST_HOME,
        entries: [
          { name: 'config.json', path: '/home/dev/.metis/config.json', kind: 'file', size: 64 },
        ],
        truncated: false,
      },
    }
  }
  if (dir === '/home/dev/notes') {
    return {
      ok: true,
      listing: {
        dir,
        parentDir: MOCK_HOST_HOME,
        home: MOCK_HOST_HOME,
        entries: [
          { name: 'todo.md', path: '/home/dev/notes/todo.md', kind: 'file', size: 96 },
        ],
        truncated: false,
      },
    }
  }
  if (dir === '/etc') {
    return {
      ok: true,
      listing: {
        dir,
        parentDir: '/',
        home: MOCK_HOST_HOME,
        entries: [
          { name: 'hosts', path: '/etc/hosts', kind: 'file', size: 32 },
        ],
        truncated: false,
      },
    }
  }
  return {
    ok: true,
    listing: {
      dir,
      parentDir: mockParentDir(dir),
      home: MOCK_HOST_HOME,
      entries: [],
      truncated: false,
    },
  }
}
