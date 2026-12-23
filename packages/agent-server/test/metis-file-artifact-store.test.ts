import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import type { MetisSessionArtifact, MetisSessionArtifactContent } from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  METIS_FILE_ARTIFACT_MAX_IMAGE_BYTES,
  METIS_FILE_ARTIFACT_MAX_TEXT_BYTES,
  MetisFileArtifactStore,
  MetisFileArtifactStoreError,
  normalizeMetisArtifactRelativePath,
  validateWorkspaceOutputPath,
} from '../src/metis-file-artifact-store.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('MetisFileArtifactStore', () => {
  it('is strictly lazy on construction, listArtifacts, and readArtifact', async () => {
    const root = makeTempDir('metis-artifacts-lazy-')
    try {
      const artifactsDir = join(root, 'metis-home', 'artifacts')
      const store = new MetisFileArtifactStore({ baseDir: artifactsDir })

      assert.equal(existsSync(artifactsDir), false)
      assert.deepEqual(await store.listArtifacts('sess-1'), [])
      assert.equal(await store.readArtifact('sess-1', { relativePath: 'notes.md' }), null)
      assert.equal(
        await store.readArtifact('sess-1', { artifactId: 'metis-file:notes.md' }),
        null,
      )
      assert.equal(existsSync(artifactsDir), false)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('saves text/markdown and image artifacts atomically with metadata and reads by ID or relativePath', async () => {
    const root = makeTempDir('metis-artifacts-crud-')
    try {
      let tick = 1_700_000_000_000
      const store = new MetisFileArtifactStore({
        metisHome: join(root, 'home'),
        now: () => {
          tick += 1_000
          return tick
        },
      })

      const mdArtifact = await store.saveArtifact({
        sessionId: 'sess-alpha',
        relativePath: 'reports/summary.md',
        title: 'Summary Report',
        content: '# Hello\n\nWorld\n',
        originChildSessionId: 'child-1',
        originRoleId: 'explorer',
      })

      assert.equal(mdArtifact.id, 'metis-file:reports/summary.md')
      assert.equal(mdArtifact.source, 'metis-file')
      assert.equal(mdArtifact.kind, 'markdown')
      assert.equal(mdArtifact.mimeType, 'text/markdown')
      assert.equal(mdArtifact.title, 'Summary Report')
      assert.equal(mdArtifact.originChildSessionId, 'child-1')
      assert.equal(mdArtifact.originRoleId, 'explorer')
      assert.equal(mdArtifact.revision.length, 64)

      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
      const imgArtifact = await store.saveArtifact({
        sessionId: 'sess-alpha',
        relativePath: 'images/poster.jpg',
        bytes: jpegBytes,
        originChildSessionId: 'child-2',
        originRoleId: 'image-gen',
      })

      assert.equal(imgArtifact.id, 'metis-file:images/poster.jpg')
      assert.equal(imgArtifact.kind, 'image')
      assert.equal(imgArtifact.mimeType, 'image/jpeg')
      assert.equal(imgArtifact.bytes, jpegBytes.byteLength)

      // Sorted by updatedAtMs descending (imgArtifact was written after mdArtifact).
      const listed = await store.listArtifacts('sess-alpha')
      assert.equal(listed.length, 2)
      assert.equal(listed[0]?.id, imgArtifact.id)
      assert.equal(listed[1]?.id, mdArtifact.id)

      // Read markdown by artifactId -> utf8
      const readMd = await store.readArtifact('sess-alpha', {
        artifactId: 'metis-file:reports/summary.md',
      })
      assert.ok(readMd)
      assert.equal(readMd.encoding, 'utf8')
      assert.equal(readMd.content, '# Hello\n\nWorld\n')
      assert.equal(readMd.artifact.originChildSessionId, 'child-1')

      // Read image by relativePath -> base64
      const readImg = await store.readArtifact('sess-alpha', {
        relativePath: 'images/poster.jpg',
      })
      assert.ok(readImg)
      assert.equal(readImg.encoding, 'base64')
      assert.deepEqual(Buffer.from(readImg.content, 'base64'), jpegBytes)

      // Non-metis-file artifactId returns null cleanly.
      assert.equal(
        await store.readArtifact('sess-alpha', { artifactId: 'agy-brain:images/poster.jpg' }),
        null,
      )

      // Traversal reads return null cleanly without throwing.
      assert.equal(
        await store.readArtifact('sess-alpha', { relativePath: '../manifest.json' }),
        null,
      )
      assert.equal(
        await store.readArtifact('sess-alpha', { artifactId: 'metis-file:../../etc/passwd' }),
        null,
      )
    } finally {
      safeRemoveTree(root)
    }
  })

  it('prevents session ID slug collisions and rejects invalid relative paths and size overflows', async () => {
    const root = makeTempDir('metis-artifacts-limits-')
    try {
      const store = new MetisFileArtifactStore({ baseDir: join(root, 'artifacts') })

      // Sessions with colliding sanitized prefixes stay completely isolated via SHA-256 suffix.
      await store.saveArtifact({ sessionId: 'team/alpha', relativePath: 'a.txt', content: 'one' })
      await store.saveArtifact({ sessionId: 'team_alpha', relativePath: 'a.txt', content: 'two' })
      const readA = await store.readArtifact('team/alpha', { relativePath: 'a.txt' })
      const readB = await store.readArtifact('team_alpha', { relativePath: 'a.txt' })
      assert.equal(readA?.content, 'one')
      assert.equal(readB?.content, 'two')

      // Invalid relative paths rejected.
      for (const badPath of [
        '',
        '/abs/path.txt',
        '../escape.txt',
        'sub/../../escape.txt',
        'bad\0file.txt',
        'manifest.json',
      ]) {
        assert.throws(
          () => normalizeMetisArtifactRelativePath(badPath),
          (err: unknown) =>
            err instanceof MetisFileArtifactStoreError && err.code === 'INVALID_PATH',
          `expected INVALID_PATH for ${JSON.stringify(badPath)}`,
        )
      }

      // Text > 2 MiB rejected.
      await assert.rejects(
        () =>
          store.saveArtifact({
            sessionId: 'sess-size',
            relativePath: 'huge.txt',
            bytes: Buffer.alloc(METIS_FILE_ARTIFACT_MAX_TEXT_BYTES + 1, 0x61),
          }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'ARTIFACT_TOO_LARGE',
      )

      // 2.5 MiB image allowed (distinct 16 MiB cap).
      const mediumImg = await store.saveArtifact({
        sessionId: 'sess-size',
        relativePath: 'ok.png',
        bytes: Buffer.alloc(METIS_FILE_ARTIFACT_MAX_TEXT_BYTES + 1024, 0x89),
      })
      assert.equal(mediumImg.kind, 'image')

      // Image > 16 MiB rejected.
      await assert.rejects(
        () =>
          store.saveArtifact({
            sessionId: 'sess-size',
            relativePath: 'too-big.png',
            bytes: Buffer.alloc(METIS_FILE_ARTIFACT_MAX_IMAGE_BYTES + 1, 0x89),
          }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'ARTIFACT_TOO_LARGE',
      )
    } finally {
      safeRemoveTree(root)
    }
  })

  it('mirrors child artifacts idempotently and copies primary image to workspace output_path', async () => {
    const root = makeTempDir('metis-artifacts-mirror-')
    try {
      const workspace = join(root, 'workspace')
      mkdirSync(workspace, { recursive: true })
      let tick = 10_000
      const store = new MetisFileArtifactStore({
        baseDir: join(root, 'artifacts'),
        now: () => {
          tick += 100
          return tick
        },
      })

      const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x11, 0x22, 0x33, 0x44])
      const sourceArtifacts: MetisSessionArtifact[] = [
        {
          id: 'agy-brain:notes.md',
          sessionId: 'child-agy-1',
          name: 'notes.md',
          title: 'Generation Notes',
          kind: 'markdown',
          relativePath: 'notes.md',
          mimeType: 'text/markdown',
          bytes: 12,
          updatedAtMs: 5_000,
          revision: 'rev-1',
          source: 'agy-brain',
        },
        {
          id: 'agy-brain:render.jpg',
          sessionId: 'child-agy-1',
          name: 'render.jpg',
          title: 'Hero Image',
          kind: 'image',
          relativePath: 'render.jpg',
          mimeType: 'image/jpeg',
          bytes: jpgBytes.byteLength,
          updatedAtMs: 5_100,
          revision: 'rev-2',
          source: 'agy-brain',
        },
      ]

      const readSource = async (
        artifact: MetisSessionArtifact,
      ): Promise<MetisSessionArtifactContent | null> => {
        if (artifact.id === 'agy-brain:notes.md') {
          return { artifact, encoding: 'utf8', content: 'notes body\n' }
        }
        if (artifact.id === 'agy-brain:render.jpg') {
          return { artifact, encoding: 'base64', content: jpgBytes.toString('base64') }
        }
        return null
      }

      const first = await store.mirrorArtifactsFromSession({
        targetSessionId: 'parent-dsh-1',
        sourceArtifacts,
        readSourceArtifact: readSource,
        originChildSessionId: 'child-agy-1',
        originRoleId: 'image-gen',
        copyToWorkspaceOutputPath: 'assets/hero.jpg',
        workspaceCwd: workspace,
      })

      assert.equal(first.mirrored.length, 2)
      assert.equal(first.newlyMirrored.length, 2)
      assert.equal(first.warnings.length, 0)
      assert.ok(first.copiedToPath)
      assert.equal(first.copiedToPath, resolve(workspace, 'assets', 'hero.jpg'))
      // Primary image artifact was copied (preferred over markdown).
      assert.deepEqual(readFileSync(first.copiedToPath), jpgBytes)

      for (const item of first.mirrored) {
        assert.equal(item.originChildSessionId, 'child-agy-1')
        assert.equal(item.originRoleId, 'image-gen')
        assert.equal(item.source, 'metis-file')
      }

      // Second identical mirror call is strictly idempotent (zero newlyMirrored, same timestamps).
      const second = await store.mirrorArtifactsFromSession({
        targetSessionId: 'parent-dsh-1',
        sourceArtifacts,
        readSourceArtifact: readSource,
        originChildSessionId: 'child-agy-1',
        originRoleId: 'image-gen',
        copyToWorkspaceOutputPath: 'assets/hero.jpg',
        workspaceCwd: workspace,
      })

      assert.equal(second.mirrored.length, 2)
      assert.equal(second.newlyMirrored.length, 0)
      assert.equal(second.mirrored[0]?.updatedAtMs, first.mirrored[0]?.updatedAtMs)
      assert.equal(second.mirrored[1]?.updatedAtMs, first.mirrored[1]?.updatedAtMs)

      const parentList = await store.listArtifacts('parent-dsh-1')
      assert.equal(parentList.length, 2)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('rejects output_path traversal, symlink escape, and secret paths', async () => {
    const root = makeTempDir('metis-artifacts-sec-')
    try {
      const workspace = join(root, 'workspace')
      const outside = join(root, 'outside')
      mkdirSync(workspace, { recursive: true })
      mkdirSync(outside, { recursive: true })

      try {
        symlinkSync(outside, join(workspace, 'link-out'))
        symlinkSync(join(outside, 'dangling.png'), join(workspace, 'dangling-link.png'))
      } catch {
        // Ignore on environments restricting symlinks.
      }

      // Path traversal outside workspace
      assert.throws(
        () =>
          validateWorkspaceOutputPath({
            outputPath: '../outside/pwn.png',
            workspaceCwd: workspace,
          }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'INVALID_OUTPUT_PATH',
      )

      // Absolute path outside workspace
      assert.throws(
        () =>
          validateWorkspaceOutputPath({
            outputPath: join(outside, 'abs.png'),
            workspaceCwd: workspace,
          }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'INVALID_OUTPUT_PATH',
      )

      // Symlink directory escape & dangling symlink escape
      if (existsSync(join(workspace, 'link-out'))) {
        assert.throws(
          () =>
            validateWorkspaceOutputPath({
              outputPath: 'link-out/escape.png',
              workspaceCwd: workspace,
            }),
          (err: unknown) =>
            err instanceof MetisFileArtifactStoreError && err.code === 'INVALID_OUTPUT_PATH',
        )
        assert.throws(
          () =>
            validateWorkspaceOutputPath({
              outputPath: 'dangling-link.png',
              workspaceCwd: workspace,
            }),
          (err: unknown) =>
            err instanceof MetisFileArtifactStoreError && err.code === 'INVALID_OUTPUT_PATH',
        )
      }

      // Secret & VCS paths rejected even inside workspace AND even when allowOutsideWorkspace=true
      for (const secretPath of [
        '.env',
        'config/.env.production',
        '.ssh/id_rsa',
        'certs/private.pem',
        'keys/server.key',
        '.git/config',
      ]) {
        assert.throws(
          () =>
            validateWorkspaceOutputPath({
              outputPath: secretPath,
              workspaceCwd: workspace,
            }),
          (err: unknown) =>
            err instanceof MetisFileArtifactStoreError && err.code === 'SECRET_OUTPUT_PATH',
          `expected SECRET_OUTPUT_PATH for ${secretPath}`,
        )
      }

      // allowOutsideWorkspace=true permits non-secret outside path, still blocks outside .env
      const allowedOutside = validateWorkspaceOutputPath({
        outputPath: join(outside, 'rendered.png'),
        workspaceCwd: workspace,
        allowOutsideWorkspace: true,
      })
      assert.equal(allowedOutside.canonicalTarget, resolve(outside, 'rendered.png'))

      assert.throws(
        () =>
          validateWorkspaceOutputPath({
            outputPath: join(outside, '.env'),
            workspaceCwd: workspace,
            allowOutsideWorkspace: true,
          }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'SECRET_OUTPUT_PATH',
      )

      // mirrorArtifactsFromSession rejects bad output_path before writing anything
      const store = new MetisFileArtifactStore({ baseDir: join(root, 'artifacts') })
      const sampleArtifact: MetisSessionArtifact = {
        id: 'agy-brain:a.png',
        sessionId: 'child-1',
        name: 'a.png',
        kind: 'image',
        relativePath: 'a.png',
        mimeType: 'image/png',
        bytes: 4,
        updatedAtMs: 1,
        revision: 'r1',
        source: 'agy-brain',
      }
      await assert.rejects(
        () =>
          store.mirrorArtifactsFromSession({
            targetSessionId: 'parent-1',
            sourceArtifacts: [sampleArtifact],
            readSourceArtifact: async () => ({
              artifact: sampleArtifact,
              encoding: 'base64',
              content: Buffer.from([1, 2, 3, 4]).toString('base64'),
            }),
            originChildSessionId: 'child-1',
            copyToWorkspaceOutputPath: '../outside/blocked.png',
            workspaceCwd: workspace,
          }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'INVALID_OUTPUT_PATH',
      )
      assert.equal(existsSync(join(outside, 'blocked.png')), false)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('deletes session artifacts cleanly and is idempotent when absent', async () => {
    const root = makeTempDir('metis-artifacts-delete-')
    try {
      const store = new MetisFileArtifactStore({ baseDir: join(root, 'artifacts') })
      await store.deleteSessionArtifacts('non-existent-session')

      await store.saveArtifact({
        sessionId: 'sess-del',
        relativePath: 'nested/dir/report.md',
        content: 'hello',
      })
      assert.equal((await store.listArtifacts('sess-del')).length, 1)

      await store.deleteSessionArtifacts('sess-del')
      assert.deepEqual(await store.listArtifacts('sess-del'), [])
      assert.equal(
        await store.readArtifact('sess-del', { relativePath: 'nested/dir/report.md' }),
        null,
      )
      // Second delete is a clean no-op.
      await store.deleteSessionArtifacts('sess-del')
    } finally {
      safeRemoveTree(root)
    }
  })

  it('does not follow symlinks when deleting session artifacts', async () => {
    const root = makeTempDir('metis-artifacts-symlink-del-')
    try {
      const victimDir = join(root, 'victim')
      mkdirSync(victimDir, { recursive: true })
      writeFileSync(join(victimDir, 'keep.txt'), 'important', 'utf8')

      const baseDir = join(root, 'artifacts')
      const store = new MetisFileArtifactStore({ baseDir })
      await store.saveArtifact({
        sessionId: 'sess-sym',
        relativePath: 'ok.txt',
        content: 'ok',
      })

      // Plant a symlink inside the session dir to ensure delete unlinks it rather than recursing into victimDir.
      const entries = (await import('node:fs')).readdirSync(baseDir)
      const sessionDir = join(baseDir, entries[0]!)
      try {
        symlinkSync(victimDir, join(sessionDir, 'victim-link'))
      } catch {
        // Skip symlink check if platform disallows symlinks.
      }

      await store.deleteSessionArtifacts('sess-sym')
      assert.equal(readFileSync(join(victimDir, 'keep.txt'), 'utf8'), 'important')
    } finally {
      safeRemoveTree(root)
    }
  })

  it('unconditionally blocks output_path targeting $METIS_HOME or ~/.metis even when allowOutsideWorkspace=true', async () => {
    const root = makeTempDir('metis-artifacts-metis-home-')
    try {
      const workspace = join(root, 'workspace')
      const fakeHome = join(root, 'fake-home')
      const customMetisHome = join(root, 'custom-metis-home')
      mkdirSync(workspace, { recursive: true })
      mkdirSync(join(fakeHome, '.metis', 'host'), { recursive: true })
      mkdirSync(join(customMetisHome, 'host'), { recursive: true })
      mkdirSync(join(customMetisHome, 'roles'), { recursive: true })

      try {
        symlinkSync(customMetisHome, join(workspace, 'metis-link'))
        symlinkSync(
          join(customMetisHome, 'roles', 'injected.md'),
          join(workspace, 'dangling-metis-role.md'),
        )
      } catch {
        // Ignore on platforms disallowing symlinks.
      }

      const blockedPaths = [
        join(customMetisHome, 'host', 'permissions.json'),
        join(customMetisHome, 'roles', 'default.md'),
        join(customMetisHome, 'host', 'authorized_devices.json'),
        join(customMetisHome, 'tmp', 'terminal', 'out.log'),
        '~/.metis/host/permissions.json',
        join(fakeHome, '.metis', 'host', 'permissions.json'),
        join(homedir(), '.metis', 'host', 'permissions.json'),
        ...(existsSync(join(workspace, 'metis-link'))
          ? ['metis-link/host/permissions.json', 'dangling-metis-role.md']
          : []),
      ]

      for (const blockedPath of blockedPaths) {
        assert.throws(
          () =>
            validateWorkspaceOutputPath({
              outputPath: blockedPath,
              workspaceCwd: workspace,
              allowOutsideWorkspace: true,
              homeDir: fakeHome,
              metisHome: customMetisHome,
            }),
          (err: unknown) =>
            err instanceof MetisFileArtifactStoreError && err.code === 'SECRET_OUTPUT_PATH',
          `expected SECRET_OUTPUT_PATH for ${blockedPath}`,
        )
      }

      // Default workspace under $METIS_HOME/workspace works for in-workspace files
      // while still blocking $METIS_HOME/host and $METIS_HOME/roles even when allowOutsideWorkspace=true.
      const defaultMetisWorkspace = join(customMetisHome, 'workspace')
      mkdirSync(defaultMetisWorkspace, { recursive: true })
      const okInDefaultWs = validateWorkspaceOutputPath({
        outputPath: 'assets/logo.png',
        workspaceCwd: defaultMetisWorkspace,
        homeDir: fakeHome,
        metisHome: customMetisHome,
      })
      assert.equal(okInDefaultWs.canonicalTarget, resolve(defaultMetisWorkspace, 'assets', 'logo.png'))
      assert.throws(
        () =>
          validateWorkspaceOutputPath({
            outputPath: join(customMetisHome, 'host', 'permissions.json'),
            workspaceCwd: defaultMetisWorkspace,
            allowOutsideWorkspace: true,
            homeDir: fakeHome,
            metisHome: customMetisHome,
          }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'SECRET_OUTPUT_PATH',
      )

      // MetisFileArtifactStore.mirrorArtifactsFromSession also enforces metisHome exclusion
      const store = new MetisFileArtifactStore({
        metisHome: customMetisHome,
        homeDir: fakeHome,
      })
      const sampleArtifact: MetisSessionArtifact = {
        id: 'agy-brain:pwn.md',
        sessionId: 'child-1',
        name: 'pwn.md',
        kind: 'markdown',
        relativePath: 'pwn.md',
        mimeType: 'text/markdown',
        bytes: 4,
        updatedAtMs: 1,
        revision: 'r1',
        source: 'agy-brain',
      }
      await assert.rejects(
        () =>
          store.mirrorArtifactsFromSession({
            targetSessionId: 'parent-1',
            sourceArtifacts: [sampleArtifact],
            readSourceArtifact: async () => ({
              artifact: sampleArtifact,
              encoding: 'utf8',
              content: 'nope',
            }),
            originChildSessionId: 'child-1',
            copyToWorkspaceOutputPath: join(customMetisHome, 'host', 'permissions.json'),
            workspaceCwd: workspace,
            allowOutsideWorkspace: true,
          }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'SECRET_OUTPUT_PATH',
      )
      assert.equal(existsSync(join(customMetisHome, 'host', 'permissions.json')), false)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('checks stat.size before readFile in readArtifact so oversized files are rejected without buffering', async () => {
    const root = makeTempDir('metis-artifacts-stat-size-')
    try {
      const baseDir = join(root, 'artifacts')
      const store = new MetisFileArtifactStore({ baseDir })

      await store.saveArtifact({
        sessionId: 'sess-oversized',
        relativePath: 'notes.txt',
        content: 'small',
      })
      await store.saveArtifact({
        sessionId: 'sess-oversized',
        relativePath: 'photo.png',
        bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      })

      const sessionEntries = readdirSync(baseDir)
      assert.equal(sessionEntries.length, 1)
      const sessionDir = join(baseDir, sessionEntries[0]!)

      // Expand text file sparsely well past text limit (64 MiB) and image file past 16 MiB limit.
      truncateSync(join(sessionDir, 'notes.txt'), 64 * 1024 * 1024)
      truncateSync(join(sessionDir, 'photo.png'), METIS_FILE_ARTIFACT_MAX_IMAGE_BYTES + 1)

      await assert.rejects(
        () => store.readArtifact('sess-oversized', { relativePath: 'notes.txt' }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'ARTIFACT_TOO_LARGE',
      )

      await assert.rejects(
        () => store.readArtifact('sess-oversized', { relativePath: 'photo.png' }),
        (err: unknown) =>
          err instanceof MetisFileArtifactStoreError && err.code === 'ARTIFACT_TOO_LARGE',
      )
    } finally {
      safeRemoveTree(root)
    }
  })
})
