import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  WORKSPACE_DIFF_PATH,
  WorkspaceDiffError,
  computeWorkspaceGitDiff,
  createWorkspaceDiffFetchHandler,
} from '../src/workspace-git-diff.ts'
import { apply } from '../dist/index.js'

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Metis Test',
      GIT_AUTHOR_EMAIL: 'test@metis.local',
      GIT_COMMITTER_NAME: 'Metis Test',
      GIT_COMMITTER_EMAIL: 'test@metis.local',
    },
  }).trim()
}

function initTempRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  return dir
}

test('computeWorkspaceGitDiff returns isGitRepo: false for a non-git directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-nongit-'))
  try {
    writeFileSync(join(dir, 'notes.txt'), 'hello\n', 'utf8')
    const diff = await computeWorkspaceGitDiff(dir)
    assert.deepEqual(diff, {
      scope: 'working-tree',
      isGitRepo: false,
      total: 0,
      added: 0,
      deleted: 0,
      files: [],
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('computeWorkspaceGitDiff handles clean repo, modified, added untracked, deleted, renamed, binary, and oversized files', async () => {
  const dir = initTempRepo('metis-git-diff-')
  try {
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'app.ts'), 'const a = 1\nconst b = 2\nconst c = 3\n', 'utf8')
    writeFileSync(join(dir, 'obsolete.txt'), 'line 1\nline 2\n', 'utf8')
    writeFileSync(join(dir, 'old-name.txt'), 'stay\ncontent\n', 'utf8')
    writeFileSync(join(dir, 'tracked.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'initial commit'])

    const headSha = git(dir, ['rev-parse', '--short', 'HEAD'])

    // 1. Clean repo
    const clean = await computeWorkspaceGitDiff(dir)
    assert.equal(clean.scope, 'working-tree')
    assert.equal(clean.isGitRepo, true)
    assert.equal(clean.baseSha, headSha)
    assert.equal(clean.total, 0)
    assert.equal(clean.added, 0)
    assert.equal(clean.deleted, 0)
    assert.deepEqual(clean.files, [])

    // 2. Make working-tree mutations:
    // - modify tracked text file
    writeFileSync(join(dir, 'src', 'app.ts'), 'const a = 1\nconst b = 20\nconst c = 3\nconst d = 4\n', 'utf8')
    // - delete tracked file
    unlinkSync(join(dir, 'obsolete.txt'))
    // - rename tracked file (staged so git detects rename)
    git(dir, ['mv', 'old-name.txt', 'new-name.txt'])
    // - modify tracked binary file
    writeFileSync(join(dir, 'tracked.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]))
    // - add untracked text file
    writeFileSync(join(dir, 'src', 'added.ts'), 'export const ok = true\nexport const n = 42\n', 'utf8')
    // - add untracked binary file
    writeFileSync(join(dir, 'untracked.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]))
    // - add untracked oversized file (> 256 bytes in this test)
    writeFileSync(join(dir, 'huge.txt'), 'x'.repeat(512), 'utf8')

    const result = await computeWorkspaceGitDiff(dir, { maxFileBytes: 256 })
    assert.equal(result.scope, 'working-tree')
    assert.equal(result.isGitRepo, true)
    assert.equal(result.baseSha, headSha)
    assert.equal(result.total, 7)
    assert.equal(result.files.length, 7)

    const byPath = new Map(result.files.map((f) => [f.path, f]))

    const modified = byPath.get('src/app.ts')
    assert.ok(modified)
    assert.equal(modified.status, 'modified')
    assert.equal(modified.kind, 'text')
    assert.equal(modified.added, 2)
    assert.equal(modified.deleted, 1)
    assert.equal(modified.hunks.length, 1)
    assert.ok(modified.hunks[0]?.lines.every((line) => /^[+ -]/u.test(line)))
    assert.ok(modified.hunks[0]?.lines.includes('-const b = 2'))
    assert.ok(modified.hunks[0]?.lines.includes('+const b = 20'))
    assert.ok(modified.hunks[0]?.lines.includes('+const d = 4'))

    const deleted = byPath.get('obsolete.txt')
    assert.ok(deleted)
    assert.equal(deleted.status, 'deleted')
    assert.equal(deleted.kind, 'text')
    assert.equal(deleted.added, 0)
    assert.equal(deleted.deleted, 2)
    assert.ok(deleted.hunks[0]?.lines.includes('-line 1'))

    const renamed = byPath.get('new-name.txt')
    assert.ok(renamed)
    assert.equal(renamed.status, 'renamed')
    assert.equal(renamed.oldPath, 'old-name.txt')
    assert.equal(renamed.kind, 'text')

    const trackedBin = byPath.get('tracked.bin')
    assert.ok(trackedBin)
    assert.equal(trackedBin.kind, 'binary')
    assert.deepEqual(trackedBin.hunks, [])

    const untrackedText = byPath.get('src/added.ts')
    assert.ok(untrackedText)
    assert.equal(untrackedText.status, 'added')
    assert.equal(untrackedText.kind, 'text')
    assert.equal(untrackedText.added, 2)
    assert.equal(untrackedText.deleted, 0)
    assert.deepEqual(untrackedText.hunks, [
      {
        header: '@@ -0,0 +1,2 @@',
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 2,
        lines: ['+export const ok = true', '+export const n = 42'],
      },
    ])

    const untrackedBin = byPath.get('untracked.bin')
    assert.ok(untrackedBin)
    assert.equal(untrackedBin.status, 'added')
    assert.equal(untrackedBin.kind, 'binary')
    assert.deepEqual(untrackedBin.hunks, [])

    const oversized = byPath.get('huge.txt')
    assert.ok(oversized)
    assert.equal(oversized.status, 'added')
    assert.equal(oversized.kind, 'oversized')
    assert.deepEqual(oversized.hunks, [])

    // 3. Respects pathFilter
    const filtered = await computeWorkspaceGitDiff(dir, { pathFilter: 'src/added.ts' })
    assert.equal(filtered.files.length, 1)
    assert.equal(filtered.files[0]?.path, 'src/added.ts')

    // 4. Respects maxFiles truncation
    const capped = await computeWorkspaceGitDiff(dir, { maxFiles: 2 })
    assert.equal(capped.files.length, 2)
    assert.equal(capped.truncated, true)
    assert.equal(capped.total, 7)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('computeWorkspaceGitDiff summaryOnly fast path and single-file rename fetch with oldPathFilter', async () => {
  const dir = initTempRepo('metis-git-summary-')
  try {
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'app.ts'), 'const a = 1\nconst b = 2\nconst c = 3\n', 'utf8')
    writeFileSync(join(dir, 'obsolete.txt'), 'line 1\nline 2\n', 'utf8')
    writeFileSync(join(dir, 'old-name.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n', 'utf8')
    writeFileSync(join(dir, 'tracked.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'initial commit'])

    const headSha = git(dir, ['rev-parse', '--short', 'HEAD'])

    // Working-tree mutations including a renamed + modified file
    writeFileSync(join(dir, 'src', 'app.ts'), 'const a = 1\nconst b = 20\nconst c = 3\nconst d = 4\n', 'utf8')
    unlinkSync(join(dir, 'obsolete.txt'))
    git(dir, ['mv', 'old-name.txt', 'new-name.txt'])
    writeFileSync(join(dir, 'new-name.txt'), 'line 1\nline 2 edited\nline 3\nline 4\nline 5\n', 'utf8')
    writeFileSync(join(dir, 'tracked.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]))
    writeFileSync(join(dir, 'src', 'added.ts'), 'export const ok = true\nexport const n = 42\n', 'utf8')
    writeFileSync(join(dir, 'untracked.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]))
    writeFileSync(join(dir, 'huge.txt'), 'x'.repeat(512), 'utf8')

    // 1. summaryOnly returns accurate stats/status/kind with hunks: [] and hunksLoaded: false
    const summary = await computeWorkspaceGitDiff(dir, { summaryOnly: true, maxFileBytes: 256 })
    assert.equal(summary.scope, 'working-tree')
    assert.equal(summary.isGitRepo, true)
    assert.equal(summary.baseSha, headSha)
    assert.equal(summary.total, 7)
    assert.equal(summary.files.length, 7)
    assert.equal(summary.added, 2 + 1 + 2)
    assert.equal(summary.deleted, 1 + 2 + 1)

    const byPath = new Map(summary.files.map((f) => [f.path, f]))
    for (const file of summary.files) {
      assert.deepEqual(file.hunks, [])
      assert.equal(file.hunksLoaded, false)
    }

    const modified = byPath.get('src/app.ts')
    assert.equal(modified?.status, 'modified')
    assert.equal(modified?.kind, 'text')
    assert.equal(modified?.added, 2)
    assert.equal(modified?.deleted, 1)

    const deleted = byPath.get('obsolete.txt')
    assert.equal(deleted?.status, 'deleted')
    assert.equal(deleted?.added, 0)
    assert.equal(deleted?.deleted, 2)

    const renamed = byPath.get('new-name.txt')
    assert.equal(renamed?.status, 'renamed')
    assert.equal(renamed?.oldPath, 'old-name.txt')
    assert.equal(renamed?.added, 1)
    assert.equal(renamed?.deleted, 1)

    const trackedBin = byPath.get('tracked.bin')
    assert.equal(trackedBin?.kind, 'binary')
    assert.equal(trackedBin?.added, 0)
    assert.equal(trackedBin?.deleted, 0)

    const untrackedText = byPath.get('src/added.ts')
    assert.equal(untrackedText?.status, 'added')
    assert.equal(untrackedText?.kind, 'text')
    assert.equal(untrackedText?.added, 2)
    assert.equal(untrackedText?.deleted, 0)

    const untrackedBin = byPath.get('untracked.bin')
    assert.equal(untrackedBin?.status, 'added')
    assert.equal(untrackedBin?.kind, 'binary')

    const oversized = byPath.get('huge.txt')
    assert.equal(oversized?.status, 'added')
    assert.equal(oversized?.kind, 'oversized')

    // 2. Single-file fetch with both pathFilter and oldPathFilter preserves rename diff & hunksLoaded: true
    const renamedSingle = await computeWorkspaceGitDiff(dir, {
      pathFilter: 'new-name.txt',
      oldPathFilter: 'old-name.txt',
    })
    assert.equal(renamedSingle.files.length, 1)
    assert.equal(renamedSingle.files[0]?.path, 'new-name.txt')
    assert.equal(renamedSingle.files[0]?.oldPath, 'old-name.txt')
    assert.equal(renamedSingle.files[0]?.status, 'renamed')
    assert.equal(renamedSingle.files[0]?.hunksLoaded, true)
    assert.equal(renamedSingle.files[0]?.added, 1)
    assert.equal(renamedSingle.files[0]?.deleted, 1)
    assert.ok(renamedSingle.files[0]?.hunks[0]?.lines.includes('-line 2'))
    assert.ok(renamedSingle.files[0]?.hunks[0]?.lines.includes('+line 2 edited'))

    // 3. HTTP handler parses ?summary=1, ?oldPath=..., and rejects invalid oldPath
    const handler = createWorkspaceDiffFetchHandler()
    const badOldPath = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=${encodeURIComponent(dir)}&path=new-name.txt&oldPath=${encodeURIComponent('../escape')}`,
      ),
    )
    assert.equal(badOldPath.status, 400)

    const summaryRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=${encodeURIComponent(dir)}&summary=1`),
    )
    assert.equal(summaryRes.status, 200)
    const summaryBody = (await summaryRes.json()) as {
      files: Array<{ path: string; hunks: unknown[]; hunksLoaded?: boolean }>
    }
    assert.equal(summaryBody.files.length, 7)
    assert.ok(summaryBody.files.every((f) => f.hunks.length === 0 && f.hunksLoaded === false))

    const singleRenameRes = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=${encodeURIComponent(dir)}&path=new-name.txt&oldPath=old-name.txt`,
      ),
    )
    assert.equal(singleRenameRes.status, 200)
    const singleRenameBody = (await singleRenameRes.json()) as {
      files: Array<{ path: string; oldPath?: string; status: string; hunksLoaded?: boolean; hunks: unknown[] }>
    }
    assert.equal(singleRenameBody.files.length, 1)
    assert.equal(singleRenameBody.files[0]?.status, 'renamed')
    assert.equal(singleRenameBody.files[0]?.oldPath, 'old-name.txt')
    assert.equal(singleRenameBody.files[0]?.hunksLoaded, true)
    assert.equal(singleRenameBody.files[0]?.hunks.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('computeWorkspaceGitDiff handles unborn HEAD (initial repo with no commits)', async () => {
  const dir = initTempRepo('metis-unborn-')
  try {
    writeFileSync(join(dir, 'staged.txt'), 'hello staged\n', 'utf8')
    git(dir, ['add', 'staged.txt'])
    writeFileSync(join(dir, 'untracked.txt'), 'hello untracked\n', 'utf8')

    const result = await computeWorkspaceGitDiff(dir)
    assert.equal(result.isGitRepo, true)
    assert.equal(result.baseSha, undefined)
    assert.equal(result.files.length, 2)
    const paths = result.files.map((f) => f.path).sort()
    assert.deepEqual(paths, ['staged.txt', 'untracked.txt'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createWorkspaceDiffFetchHandler validates query params and returns 200 wire JSON', async () => {
  const dir = initTempRepo('metis-diff-route-')
  try {
    writeFileSync(join(dir, 'hello.txt'), 'a\n', 'utf8')
    git(dir, ['add', 'hello.txt'])
    git(dir, ['commit', '-m', 'init'])
    writeFileSync(join(dir, 'hello.txt'), 'a\nb\n', 'utf8')

    const handler = createWorkspaceDiffFetchHandler()

    const missingCwd = await handler(new Request(`http://127.0.0.1${WORKSPACE_DIFF_PATH}`))
    assert.equal(missingCwd.status, 400)

    const relativeCwd = await handler(new Request(`http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=relative/path`))
    assert.equal(relativeCwd.status, 400)

    const fileAsCwd = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=${encodeURIComponent(join(dir, 'hello.txt'))}`),
    )
    assert.equal(fileAsCwd.status, 400)

    const traversalFilter = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=${encodeURIComponent(dir)}&path=${encodeURIComponent('../secret')}`,
      ),
    )
    assert.equal(traversalFilter.status, 400)

    const okRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=${encodeURIComponent(dir)}`),
    )
    assert.equal(okRes.status, 200)
    const body = (await okRes.json()) as {
      scope: string
      isGitRepo: boolean
      added: number
      files: Array<{ path: string; added: number }>
    }
    assert.equal(body.scope, 'working-tree')
    assert.equal(body.isGitRepo, true)
    assert.equal(body.added, 1)
    assert.equal(body.files[0]?.path, 'hello.txt')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agent-server apply mounts GET /api/metis/workspace-diff on connection.fetch.register', async () => {
  const dir = initTempRepo('metis-apply-mount-')
  const metisHomeDir = mkdtempSync(join(tmpdir(), 'metis-apply-diff-home-'))
  const previousHome = process.env.METIS_HOME
  process.env.METIS_HOME = metisHomeDir
  const disposers: Array<() => void> = []
  try {
    writeFileSync(join(dir, 'a.txt'), 'line1\n', 'utf8')
    git(dir, ['add', 'a.txt'])
    git(dir, ['commit', '-m', 'init'])
    writeFileSync(join(dir, 'a.txt'), 'line1\nline2\n', 'utf8')

    const registeredFetchRoutes: Array<{
      path: string
      methods: readonly string[]
      requestBody: string
      fetch: (req: Request) => Promise<Response>
    }> = []

    const ctx = {
      webServer: {
        register: () => () => {},
        getOrigin: () => 'http://127.0.0.1:4790',
      },
      connection: {
        authenticatedUrl: (base: string) => `${base}?token=secret`,
        authorizeIndex: () => true,
        authorizeConnect: () => {},
        fetch: {
          register: (route: {
            path: string
            methods: readonly string[]
            requestBody: string
            fetch: (req: Request) => Promise<Response>
          }) => {
            registeredFetchRoutes.push(route)
            return () => {}
          },
        },
      },
      effect: (fn: () => (() => void) | void) => {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
    }

    apply(ctx, { authorizedDevicesFile: join(dir, 'devices.json') })
    const diffRoute = registeredFetchRoutes.find((r) => r.path === WORKSPACE_DIFF_PATH)
    assert.ok(diffRoute, 'expected /api/metis/workspace-diff to register on connection.fetch')
    assert.deepEqual(diffRoute.methods, ['GET'])
    const res = await diffRoute.fetch(
      new Request(`http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=${encodeURIComponent(dir)}`),
    )
    assert.equal(res.status, 200)
    const json = (await res.json()) as { scope: string; isGitRepo: boolean; added: number }
    assert.equal(json.scope, 'working-tree')
    assert.equal(json.isGitRepo, true)
    assert.equal(json.added, 1)
  } finally {
    for (const dispose of disposers) dispose()
    if (previousHome === undefined) delete process.env.METIS_HOME
    else process.env.METIS_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
    rmSync(metisHomeDir, { recursive: true, force: true })
  }
})

test('computeWorkspaceGitDiff surfaces GIT_NOT_FOUND (503) and GIT_DUBIOUS_OWNERSHIP (403) instead of isGitRepo: false', async () => {
  const dir = initTempRepo('metis-diff-errors-')
  try {
    await assert.rejects(
      () =>
        computeWorkspaceGitDiff(dir, {
          runGit: async () => ({
            ok: false,
            code: 'ENOENT',
            stdout: '',
            stderr: 'spawn git ENOENT',
          }),
        }),
      (err: unknown) =>
        err instanceof WorkspaceDiffError &&
        err.code === 'GIT_NOT_FOUND' &&
        err.status === 503,
    )

    await assert.rejects(
      () =>
        computeWorkspaceGitDiff(dir, {
          runGit: async () => ({
            ok: false,
            code: 128,
            stdout: '',
            stderr:
              'fatal: detected dubious ownership in repository at \'/repo\'\nTo add an exception for this directory, call:\n\tgit config --global --add safe.directory /repo',
          }),
        }),
      (err: unknown) =>
        err instanceof WorkspaceDiffError &&
        err.code === 'GIT_DUBIOUS_OWNERSHIP' &&
        err.status === 403,
    )

    // HTTP route maps WorkspaceDiffError status/code cleanly
    const handler = createWorkspaceDiffFetchHandler((cwd, opts) =>
      computeWorkspaceGitDiff(cwd, {
        ...opts,
        runGit: async () => ({
          ok: false,
          code: 'ENOENT',
          stdout: '',
          stderr: 'spawn git ENOENT',
        }),
      }),
    )
    const res = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=${encodeURIComponent(dir)}`),
    )
    assert.equal(res.status, 503)
    const body = (await res.json()) as { code: string }
    assert.equal(body.code, 'GIT_NOT_FOUND')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('computeWorkspaceGitDiff expands ~ paths and resolves symlinked subdirectories cleanly', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'metis-diff-home-'))
  const repoDir = join(fakeHome, 'repo')
  const subDir = join(repoDir, 'packages', 'app')
  const symlinkPath = join(fakeHome, 'app-link')
  try {
    mkdirSync(subDir, { recursive: true })
    git(repoDir, ['init', '-b', 'main'])
    git(repoDir, ['config', 'core.autocrlf', 'false'])
    writeFileSync(join(subDir, 'index.ts'), 'export const v = 1\n', 'utf8')
    git(repoDir, ['add', '.'])
    git(repoDir, ['commit', '-m', 'init'])
    writeFileSync(join(subDir, 'index.ts'), 'export const v = 2\n', 'utf8')

    // ~ expansion via env.HOME
    const tildeDiff = await computeWorkspaceGitDiff('~/repo', {
      env: { ...process.env, HOME: fakeHome },
    })
    assert.equal(tildeDiff.isGitRepo, true)
    assert.equal(tildeDiff.files.length, 1)
    assert.equal(tildeDiff.files[0]?.path, 'packages/app/index.ts')

    // Symlinked subdirectory diff with relative pathFilter resolves realpath subDir cleanly
    symlinkSync(subDir, symlinkPath, 'dir')
    const linkDiff = await computeWorkspaceGitDiff(symlinkPath, {
      pathFilter: 'index.ts',
    })
    assert.equal(linkDiff.isGitRepo, true)
    assert.equal(linkDiff.files.length, 1)
    assert.equal(linkDiff.files[0]?.path, 'packages/app/index.ts')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('computeWorkspaceGitDiff returns stable fingerprint, supports fingerprintOnly fast path, and detects external edits', async () => {
  const dir = initTempRepo('metis-diff-fp-')
  try {
    writeFileSync(join(dir, 'app.ts'), 'export const x = 1\n', 'utf8')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'init'])

    // 1. Clean repo: full, summaryOnly, and fingerprintOnly produce the exact same fingerprint
    const cleanFull = await computeWorkspaceGitDiff(dir)
    const cleanSummary = await computeWorkspaceGitDiff(dir, { summaryOnly: true })
    const cleanFp = await computeWorkspaceGitDiff(dir, { fingerprintOnly: true })
    assert.ok(cleanFull.fingerprint && cleanFull.fingerprint.startsWith('v1:'))
    assert.equal(cleanSummary.fingerprint, cleanFull.fingerprint)
    assert.equal(cleanFp.fingerprint, cleanFull.fingerprint)
    assert.equal(cleanFp.fingerprintOnly, true)
    assert.equal(cleanFp.total, 0)
    assert.deepEqual(cleanFp.files, [])

    // 2. Modifying a tracked file changes fingerprint
    writeFileSync(join(dir, 'app.ts'), 'export const x = 2\n', 'utf8')
    const dirty1 = await computeWorkspaceGitDiff(dir, { fingerprintOnly: true })
    assert.notEqual(dirty1.fingerprint, cleanFp.fingerprint)
    assert.equal(dirty1.total, 1)

    // 3. Re-editing the already-dirty file in place changes fingerprint (size / mtime change)
    writeFileSync(join(dir, 'app.ts'), 'export const x = 2000\n', 'utf8')
    const dirty2 = await computeWorkspaceGitDiff(dir, { fingerprintOnly: true })
    assert.notEqual(dirty2.fingerprint, dirty1.fingerprint)

    // 4. Adding an untracked file and editing it in place changes fingerprint
    writeFileSync(join(dir, 'notes.txt'), 'a\n', 'utf8')
    const untracked1 = await computeWorkspaceGitDiff(dir, { fingerprintOnly: true })
    assert.notEqual(untracked1.fingerprint, dirty2.fingerprint)
    assert.equal(untracked1.total, 2)

    writeFileSync(join(dir, 'notes.txt'), 'a\nb\n', 'utf8')
    const untracked2 = await computeWorkspaceGitDiff(dir, { fingerprintOnly: true })
    assert.notEqual(untracked2.fingerprint, untracked1.fingerprint)

    // 5. Staging and committing changes fingerprint
    git(dir, ['add', 'app.ts'])
    const staged = await computeWorkspaceGitDiff(dir, { fingerprintOnly: true })
    assert.notEqual(staged.fingerprint, untracked2.fingerprint)

    git(dir, ['commit', '-m', 'update app'])
    const committed = await computeWorkspaceGitDiff(dir, { fingerprintOnly: true })
    assert.notEqual(committed.fingerprint, staged.fingerprint)
    assert.equal(committed.total, 1)

    // 6. fingerprintOnly never invokes git diff or git ls-files
    const invokedCmds: string[][] = []
    const fpWithSpy = await computeWorkspaceGitDiff(dir, {
      fingerprintOnly: true,
      runGit: async (cwdArg, args) => {
        invokedCmds.push([...args])
        try {
          const out = execFileSync('git', [...args], {
            cwd: cwdArg,
            encoding: 'utf8',
            windowsHide: true,
          })
          return { ok: true, stdout: out, stderr: '' }
        } catch (error) {
          return { ok: false, stdout: '', stderr: String(error) }
        }
      },
    })
    assert.equal(fpWithSpy.fingerprint, committed.fingerprint)
    assert.ok(invokedCmds.every((args) => !args.includes('diff') && !args.includes('ls-files')))
    assert.ok(invokedCmds.some((args) => args.includes('status') && args.includes('--porcelain=v2')))

    // 7. HTTP handler parses ?fingerprintOnly=1
    const handler = createWorkspaceDiffFetchHandler()
    const httpRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_DIFF_PATH}?cwd=${encodeURIComponent(dir)}&fingerprintOnly=1`),
    )
    assert.equal(httpRes.status, 200)
    const httpBody = (await httpRes.json()) as {
      scope: string
      isGitRepo: boolean
      fingerprint?: string
      fingerprintOnly?: boolean
      total: number
      files: unknown[]
    }
    assert.equal(httpBody.scope, 'working-tree')
    assert.equal(httpBody.isGitRepo, true)
    assert.equal(httpBody.fingerprint, committed.fingerprint)
    assert.equal(httpBody.fingerprintOnly, true)
    assert.equal(httpBody.total, 1)
    assert.deepEqual(httpBody.files, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
