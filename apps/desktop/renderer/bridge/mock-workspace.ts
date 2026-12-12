import type { DiffFileEntry, WorkspaceFileNode } from './types'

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
