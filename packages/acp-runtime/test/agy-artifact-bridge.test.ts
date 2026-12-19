import assert from 'node:assert/strict'
import { mkdir, mkdtemp, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_SESSION_ARTIFACT_KINDS,
  ACP_SESSION_ARTIFACT_SOURCES,
  AGY_VENDOR_PLUGIN,
  AgyArtifactError,
  listAgySessionArtifacts,
  readAgySessionArtifact,
} from '../src/index.ts'

describe('packages/acp-runtime M7 agy artifact sidecar bridge', () => {
  it('declares artifactSidecarKind on AGY_VENDOR_PLUGIN and exports canonical artifact constants', () => {
    assert.equal(AGY_VENDOR_PLUGIN.artifactSidecarKind, 'agy-brain')
    assert.deepEqual(ACP_SESSION_ARTIFACT_KINDS, ['markdown', 'image', 'text'])
    assert.deepEqual(ACP_SESSION_ARTIFACT_SOURCES, ['agy-brain', 'acp-resource'])
  })

  it('lists markdown/text/image artifacts, parses metadata sidecars, extracts H1 titles, and skips internal/hidden/scratch dirs', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-artifacts-'))
    const sessionId = 'session-art-001'
    const sessionDir = join(brainDir, sessionId)

    try {
      await mkdir(join(sessionDir, 'diagrams'), { recursive: true })
      await mkdir(join(sessionDir, '.system_generated', 'logs'), { recursive: true })
      await mkdir(join(sessionDir, '.user_uploaded'), { recursive: true })
      await mkdir(join(sessionDir, 'scratch'), { recursive: true })

      // 1. Markdown with valid metadata sidecar + YAML frontmatter + fenced code comment before H1
      const planPath = join(sessionDir, 'implementation_plan.md')
      await writeFile(
        planPath,
        [
          '---',
          'author: metis',
          '---',
          '```bash',
          '# not-a-heading',
          'echo hi',
          '```',
          '',
          '# Phase 2 Architecture Plan',
          '',
          'Body content here.',
        ].join('\n'),
        'utf8',
      )
      await writeFile(
        `${planPath}.metadata.json`,
        JSON.stringify({
          artifactType: 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN',
          summary: 'Tracks M4/M5/M7 implementation foundations',
          updatedAt: '2026-12-19T08:00:00.000Z',
          version: '2',
        }),
        'utf8',
      )

      // 2. Markdown with malformed metadata sidecar -> must fall back cleanly without throwing
      const notesPath = join(sessionDir, 'notes.md')
      await writeFile(notesPath, '# Release Notes\n\nAll good.\n', 'utf8')
      await writeFile(`${notesPath}.metadata.json`, '{corrupt-json', 'utf8')
      await utimes(notesPath, new Date('2026-12-19T07:00:00.000Z'), new Date('2026-12-19T07:00:00.000Z'))

      // 3. Nested text (mermaid) & image (png)
      const diagramPath = join(sessionDir, 'diagrams', 'flow.mmd')
      await writeFile(diagramPath, 'flowchart LR\n  A --> B\n', 'utf8')
      await utimes(diagramPath, new Date('2026-12-19T07:30:00.000Z'), new Date('2026-12-19T07:30:00.000Z'))

      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const imgPath = join(sessionDir, 'diagrams', 'preview.png')
      await writeFile(imgPath, pngBytes)
      await utimes(imgPath, new Date('2026-12-19T07:30:00.000Z'), new Date('2026-12-19T07:30:00.000Z'))

      const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8')
      const svgPath = join(sessionDir, 'diagrams', 'vector.svg')
      await writeFile(svgPath, svgBytes)
      await utimes(svgPath, new Date('2026-12-19T07:30:00.000Z'), new Date('2026-12-19T07:30:00.000Z'))

      // 4. Files that MUST be skipped
      await writeFile(join(sessionDir, '.system_generated', 'logs', 'internal.md'), '# Internal', 'utf8')
      await writeFile(join(sessionDir, '.user_uploaded', 'secret.png'), pngBytes)
      await writeFile(join(sessionDir, 'scratch', 'draft.md'), '# Scratch Draft', 'utf8')
      await writeFile(join(sessionDir, '.hidden.md'), '# Hidden', 'utf8')
      await writeFile(join(sessionDir, 'binary.bin'), Buffer.from([1, 2, 3]))

      const artifacts = await listAgySessionArtifacts(sessionId, { brainDir })
      assert.equal(artifacts.length, 5)

      // Sorted by updatedAtMs descending, tie-break by relativePath ascending
      assert.deepEqual(
        artifacts.map((a) => a.relativePath),
        [
          'implementation_plan.md',
          'diagrams/flow.mmd',
          'diagrams/preview.png',
          'diagrams/vector.svg',
          'notes.md',
        ],
      )

      const plan = artifacts[0]!
      assert.equal(plan.id, 'implementation_plan.md')
      assert.equal(plan.name, 'implementation_plan.md')
      assert.equal(plan.title, 'Phase 2 Architecture Plan')
      assert.equal(plan.summary, 'Tracks M4/M5/M7 implementation foundations')
      assert.equal(plan.artifactType, 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN')
      assert.equal(plan.kind, 'markdown')
      assert.equal(plan.mimeType, 'text/markdown')
      assert.equal(plan.updatedAtMs, Date.parse('2026-12-19T08:00:00.000Z'))
      assert.equal(plan.source, 'agy-brain')
      assert.match(plan.revision, /^\d+:\d+$/)

      const flow = artifacts[1]!
      assert.equal(flow.kind, 'text')
      assert.equal(flow.mimeType, 'text/vnd.mermaid')

      const img = artifacts[2]!
      assert.equal(img.kind, 'image')
      assert.equal(img.mimeType, 'image/png')
      assert.equal(img.bytes, pngBytes.length)

      const svg = artifacts[3]!
      assert.equal(svg.kind, 'image')
      assert.equal(svg.mimeType, 'image/svg+xml')

      const notes = artifacts[4]!
      assert.equal(notes.title, 'Release Notes')
      assert.equal(notes.summary, undefined)

      // Reading UTF-8 text and base64 image content (including SVG as base64)
      const planContent = await readAgySessionArtifact(sessionId, 'implementation_plan.md', { brainDir })
      assert.ok(planContent)
      assert.equal(planContent.encoding, 'utf8')
      assert.match(planContent.content, /# Phase 2 Architecture Plan/)
      assert.equal(planContent.entry.id, 'implementation_plan.md')

      const imgContent = await readAgySessionArtifact(sessionId, 'diagrams/preview.png', { brainDir })
      assert.ok(imgContent)
      assert.equal(imgContent.encoding, 'base64')
      assert.equal(imgContent.content, pngBytes.toString('base64'))

      const svgContent = await readAgySessionArtifact(sessionId, 'diagrams/vector.svg', { brainDir })
      assert.ok(svgContent)
      assert.equal(svgContent.encoding, 'base64')
      assert.equal(svgContent.entry.mimeType, 'image/svg+xml')
      assert.equal(svgContent.content, svgBytes.toString('base64'))
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('enforces recursion depth, max artifact count, and missing dir / file fallbacks', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-bounds-'))
    const sessionId = 'session-bounds-001'
    const sessionDir = join(brainDir, sessionId)

    try {
      // Missing session dir returns [] and null cleanly
      assert.deepEqual(await listAgySessionArtifacts('nonexistent-session', { brainDir }), [])
      assert.equal(await readAgySessionArtifact('nonexistent-session', 'plan.md', { brainDir }), null)

      await mkdir(join(sessionDir, 'a', 'b', 'c', 'd'), { recursive: true })
      await writeFile(join(sessionDir, 'root.md'), '# Root', 'utf8')
      await writeFile(join(sessionDir, 'a', 'd1.md'), '# D1', 'utf8')
      await writeFile(join(sessionDir, 'a', 'b', 'd2.md'), '# D2', 'utf8')
      await writeFile(join(sessionDir, 'a', 'b', 'c', 'd3.md'), '# D3', 'utf8')
      await writeFile(join(sessionDir, 'a', 'b', 'c', 'd', 'd4.md'), '# Too Deep', 'utf8')

      const defaultDepth = await listAgySessionArtifacts(sessionId, { brainDir })
      assert.equal(defaultDepth.some((e) => e.relativePath.endsWith('d3.md')), true)
      assert.equal(defaultDepth.some((e) => e.relativePath.endsWith('d4.md')), false)

      const capped = await listAgySessionArtifacts(sessionId, { brainDir, maxArtifacts: 2 })
      assert.equal(capped.length, 2)

      assert.equal(await readAgySessionArtifact(sessionId, 'does-not-exist.md', { brainDir }), null)
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('blocks path traversal, bad session IDs, symlink escapes, and enforces byte size caps', async () => {
    const rootTmp = await mkdtemp(join(tmpdir(), 'metis-agy-sec-'))
      const brainDir = join(rootTmp, 'brain')
      const outsideDir = join(rootTmp, 'outside')
      const sessionId = 'session-sec-001'
      const sessionDir = join(brainDir, sessionId)
      const siblingSessionDir = join(brainDir, `${sessionId}-sibling`)

    try {
      await mkdir(join(sessionDir, '.system_generated', 'logs'), { recursive: true })
      await mkdir(join(sessionDir, 'scratch'), { recursive: true })
      await mkdir(siblingSessionDir, { recursive: true })
      await mkdir(outsideDir, { recursive: true })

      const secretFile = join(outsideDir, 'secret.md')
      await writeFile(secretFile, '# Top Secret Outside Brain', 'utf8')
      const escapeLink = join(sessionDir, 'escape.md')
      await symlink(secretFile, escapeLink)

      // Sibling prefix collision (e.g. /brain/session-sec-001 vs /brain/session-sec-001-sibling)
      const siblingSecret = join(siblingSessionDir, 'sibling.md')
      await writeFile(siblingSecret, '# Sibling Session Secret', 'utf8')
      await symlink(siblingSecret, join(sessionDir, 'sibling-leak.md'))

      // Symlinked subdirectory escaping outside sessionDir
      await symlink(outsideDir, join(sessionDir, 'outside-dir'))

      // Internal symlinks targeting .system_generated, scratch, hidden file, metadata sidecar, unsupported file
      const sysInternal = join(sessionDir, '.system_generated', 'logs', 'internal.md')
      await writeFile(sysInternal, '# Internal Log', 'utf8')
      const scratchSecret = join(sessionDir, 'scratch', 'draft.md')
      await writeFile(scratchSecret, '# Scratch Secret', 'utf8')
      const hiddenFile = join(sessionDir, '.hidden.md')
      await writeFile(hiddenFile, '# Hidden Secret', 'utf8')
      const rawKeyFile = join(sessionDir, 'secret.key')
      await writeFile(rawKeyFile, 'PRIVATE KEY', 'utf8')

      await symlink(join(sessionDir, '.system_generated'), join(sessionDir, 'sys-dir-link'))
      await symlink(join(sessionDir, 'scratch'), join(sessionDir, 'scratch-dir-link'))
      await symlink(sysInternal, join(sessionDir, 'sys-file-link.md'))
      await symlink(scratchSecret, join(sessionDir, 'scratch-file-link.md'))
      await symlink(hiddenFile, join(sessionDir, 'hidden-file-link.md'))
      await symlink(rawKeyFile, join(sessionDir, 'key-alias.md'))

      // Symlinked .metadata.json sidecar escaping outside sessionDir or pointing into .system_generated
      const outsideMeta = join(outsideDir, 'leaked.metadata.json')
      await writeFile(outsideMeta, JSON.stringify({ title: 'LEAKED OUTSIDE TITLE' }), 'utf8')
      const sysMeta = join(sessionDir, '.system_generated', 'internal.metadata.json')
      await writeFile(sysMeta, JSON.stringify({ title: 'LEAKED INTERNAL TITLE' }), 'utf8')

      // Symlinked session directory escaping brainDir
      await symlink(outsideDir, join(brainDir, 'escaped-session'))

      // Legitimate large files for byte cap checks + escaped sidecars
      const bigText = join(sessionDir, 'large.txt')
      await writeFile(bigText, 'x'.repeat(2048), 'utf8')
      await symlink(outsideMeta, `${bigText}.metadata.json`)
      const bigImg = join(sessionDir, 'large.png')
      await writeFile(bigImg, Buffer.alloc(1024, 0xaa))
      await symlink(sysMeta, `${bigImg}.metadata.json`)
      await symlink(`${bigText}.metadata.json`, join(sessionDir, 'meta-alias.md'))

      // Listing MUST skip all escaping, sibling, internal-bypass, and unsupported-target symlinks
      const listed = await listAgySessionArtifacts(sessionId, { brainDir })
      assert.deepEqual(
        listed.map((e) => e.relativePath).sort(),
        ['large.png', 'large.txt'],
      )
      // Escaped and internal-dir metadata sidecars MUST be ignored
      assert.equal(listed.find((e) => e.relativePath === 'large.txt')?.title, undefined)
      assert.equal(listed.find((e) => e.relativePath === 'large.png')?.title, undefined)

      // Direct read of any escaping or internal-bypass symlink MUST throw PATH_ESCAPE
      for (const escapedRelPath of [
        'escape.md',
        'sibling-leak.md',
        'outside-dir/secret.md',
        'sys-dir-link/logs/internal.md',
        'scratch-dir-link/draft.md',
        'sys-file-link.md',
        'scratch-file-link.md',
        'hidden-file-link.md',
        'key-alias.md',
        'meta-alias.md',
      ]) {
        await assert.rejects(
          () => readAgySessionArtifact(sessionId, escapedRelPath, { brainDir }),
          (err: unknown) => err instanceof AgyArtifactError && err.code === 'PATH_ESCAPE',
          `expected PATH_ESCAPE for ${escapedRelPath}`,
        )
      }

      // Session directory itself escaping brainDir MUST throw PATH_ESCAPE
      await assert.rejects(
        () => listAgySessionArtifacts('escaped-session', { brainDir }),
        (err: unknown) => err instanceof AgyArtifactError && err.code === 'PATH_ESCAPE',
      )

      // Invalid driverSessionId values MUST throw INVALID_SESSION_ID
      for (const badId of ['', '../outside', 'a/b', 'a\\b', '.hidden', 'bad\u0000id', 'C:drive']) {
        await assert.rejects(
          () => listAgySessionArtifacts(badId, { brainDir }),
          (err: unknown) => err instanceof AgyArtifactError && err.code === 'INVALID_SESSION_ID',
        )
      }

      // Disallowed relative paths MUST throw INVALID_PATH
      for (const badPath of [
        '',
        '/etc/passwd',
        'C:/Windows/win.ini',
        'C:secret.md',
        'sub/C:secret.md',
        'large.txt:Zone.Identifier',
        '../outside/secret.md',
        'sub/../escape.md',
        'sub\\file.md',
        'file\u0000.md',
        'file\n.md',
        '.system_generated/logs/transcript.jsonl',
        '.SYSTEM_GENERATED/logs/transcript.jsonl',
        'scratch/tmp.md',
        'Scratch/tmp.md',
        'SCRATCH/tmp.md',
        '.hidden.md',
        'large.txt.metadata.json',
      ]) {
        await assert.rejects(
          () => readAgySessionArtifact(sessionId, badPath, { brainDir }),
          (err: unknown) => err instanceof AgyArtifactError && err.code === 'INVALID_PATH',
          `expected INVALID_PATH for ${JSON.stringify(badPath)}`,
        )
      }

      // Size-limit enforcement for both text and image, plus NaN fallback safety
      await assert.rejects(
        () => readAgySessionArtifact(sessionId, 'large.txt', { brainDir, maxTextBytes: 512 }),
        (err: unknown) => err instanceof AgyArtifactError && err.code === 'ARTIFACT_TOO_LARGE',
      )
      await assert.rejects(
        () => readAgySessionArtifact(sessionId, 'large.png', { brainDir, maxBinaryBytes: 256 }),
        (err: unknown) => err instanceof AgyArtifactError && err.code === 'ARTIFACT_TOO_LARGE',
      )
      const nanRead = await readAgySessionArtifact(sessionId, 'large.txt', {
        brainDir,
        maxTextBytes: Number.NaN,
      })
      assert.equal(nanRead?.entry.bytes, 2048)
      const nanList = await listAgySessionArtifacts(sessionId, {
        brainDir,
        maxDepth: Number.NaN,
        maxArtifacts: Number.NaN,
      })
      assert.equal(nanList.length, 2)
    } finally {
      await safeRemoveTree(rootTmp)
    }
  })
})
