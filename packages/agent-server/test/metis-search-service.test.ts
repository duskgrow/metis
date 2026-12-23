import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  MAX_SEARCH_JSON_BYTES,
  MetisSearchService,
  MetisSearchServiceError,
  isExcludedSecretPath,
} from '../src/metis-search-service.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function hasRipgrepInstalled(): boolean {
  const probe = spawnSync(process.platform === 'win32' ? 'rg.exe' : 'rg', ['--version'], {
    stdio: 'ignore',
  })
  return probe.status === 0
}

function createSampleWorkspace(root: string): {
  readonly workspace: string
  readonly outsideDir: string
} {
  const workspace = join(root, 'workspace')
  const outsideDir = join(root, 'outside')
  mkdirSync(join(workspace, 'src', 'nested'), { recursive: true })
  mkdirSync(join(workspace, '.ssh'), { recursive: true })
  mkdirSync(join(workspace, '.aws'), { recursive: true })
  mkdirSync(join(workspace, '.git'), { recursive: true })
  mkdirSync(join(workspace, 'node_modules', 'dep'), { recursive: true })
  mkdirSync(outsideDir, { recursive: true })

  // Normal searchable files
  writeFileSync(
    join(workspace, 'src', 'app.ts'),
    [
      'export const APP_NAME = "metis"',
      'export function findNeedleToken() { return "NEEDLE_TOKEN_42" }',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    join(workspace, 'src', 'nested', 'helper.ts'),
    'export const helperNeedle = "needle_token_42"\n',
    'utf8',
  )
  writeFileSync(
    join(workspace, 'README.md'),
    '# Metis\nContains NEEDLE_TOKEN_42 documentation.\n',
    'utf8',
  )
  // Binary file containing NUL byte (must be skipped by Node fallback)
  writeFileSync(
    join(workspace, 'src', 'blob.bin'),
    Buffer.from([0x00, 0x01, 0x02, ...Buffer.from('NEEDLE_TOKEN_42')]),
  )

  // Secret & excluded files containing the exact same search token!
  writeFileSync(join(workspace, '.env'), 'API_KEY=NEEDLE_TOKEN_42\n', 'utf8')
  writeFileSync(join(workspace, '.env.local'), 'LOCAL_SECRET=NEEDLE_TOKEN_42\n', 'utf8')
  writeFileSync(join(workspace, 'secret.pem'), '-----BEGIN KEY-----\nNEEDLE_TOKEN_42\n', 'utf8')
  writeFileSync(join(workspace, 'private.key'), 'NEEDLE_TOKEN_42\n', 'utf8')
  writeFileSync(join(workspace, '.ssh', 'id_rsa'), 'SSH_KEY_NEEDLE_TOKEN_42\n', 'utf8')
  writeFileSync(join(workspace, '.aws', 'credentials'), 'aws_secret=NEEDLE_TOKEN_42\n', 'utf8')
  writeFileSync(join(workspace, '.npmrc'), '//registry/:_authToken=NEEDLE_TOKEN_42\n', 'utf8')
  writeFileSync(join(workspace, '.git', 'config'), 'url = NEEDLE_TOKEN_42\n', 'utf8')
  writeFileSync(
    join(workspace, 'node_modules', 'dep', 'index.js'),
    'module.exports = "NEEDLE_TOKEN_42"\n',
    'utf8',
  )

  // Outside workspace file + symlink inside workspace pointing outside
  writeFileSync(join(outsideDir, 'escaped.txt'), 'OUTSIDE_NEEDLE_TOKEN_42\n', 'utf8')
  try {
    symlinkSync(outsideDir, join(workspace, 'escape-dir-link'))
    symlinkSync(join(outsideDir, 'escaped.txt'), join(workspace, 'escape-file-link.txt'))
  } catch {
    // Symlink creation may require elevated permissions on some Windows setups.
  }

  return { workspace, outsideDir }
}

describe('isExcludedSecretPath', () => {
  it('flags .git, node_modules, Global Baseline secret paths, and extra credential files', () => {
    assert.equal(isExcludedSecretPath('.env'), true)
    assert.equal(isExcludedSecretPath('apps/api/.env.local'), true)
    assert.equal(isExcludedSecretPath('certs/secret.pem'), true)
    assert.equal(isExcludedSecretPath('keys/server.key'), true)
    assert.equal(isExcludedSecretPath('.ssh/id_rsa'), true)
    assert.equal(isExcludedSecretPath('.ssh/id_ed25519'), true)
    assert.equal(isExcludedSecretPath('.aws/credentials'), true)
    assert.equal(isExcludedSecretPath('.npmrc'), true)
    assert.equal(isExcludedSecretPath('.git/HEAD'), true)
    assert.equal(isExcludedSecretPath('node_modules/foo/index.js'), true)

    assert.equal(isExcludedSecretPath('src/app.ts'), false)
    assert.equal(isExcludedSecretPath('README.md'), false)
    assert.equal(isExcludedSecretPath('.env.example'), false)
  })
})

describe('MetisSearchService', () => {
  const enginesToTest: Array<'node' | 'rg'> = hasRipgrepInstalled() ? ['rg', 'node'] : ['node']

  for (const engine of enginesToTest) {
    it(`[${engine}] searches files and content while strictly excluding secrets and outside symlinks`, async () => {
      const root = makeTempDir(`metis-search-${engine}-`)
      try {
        const { workspace } = createSampleWorkspace(root)
        const service = new MetisSearchService({ forceEngine: engine })

        // 1. searchFiles by glob
        const tsFiles = await service.searchFiles({
          cwd: workspace,
          pattern: '*.ts',
        })
        assert.equal(tsFiles.engine, engine)
        assert.deepEqual(tsFiles.files, ['src/app.ts', 'src/nested/helper.ts'])
        assert.equal(tsFiles.truncated, false)

        // 2. searchFiles matching everything MUST exclude all secret/git/node_modules/escaped files
        const allFiles = await service.searchFiles({
          cwd: workspace,
          pattern: '*',
        })
        for (const forbidden of [
          '.env',
          '.env.local',
          'secret.pem',
          'private.key',
          '.ssh/id_rsa',
          '.aws/credentials',
          '.npmrc',
          '.git/config',
          'node_modules/dep/index.js',
          'escape-dir-link/escaped.txt',
          'escape-file-link.txt',
        ]) {
          assert.equal(
            allFiles.files.includes(forbidden),
            false,
            `[${engine}] secret/excluded file leaked into searchFiles: ${forbidden}`,
          )
        }
        assert.equal(allFiles.files.includes('src/app.ts'), true)
        assert.equal(allFiles.files.includes('README.md'), true)

        // 3. searchContent (case-insensitive fixed-string) MUST exclude all secret files
        const contentRes = await service.searchContent({
          cwd: workspace,
          query: 'NEEDLE_TOKEN_42',
          caseSensitive: false,
        })
        assert.equal(contentRes.engine, engine)
        const matchedPaths = contentRes.groups.map((g) => g.path)
        assert.deepEqual(matchedPaths, ['README.md', 'src/app.ts', 'src/nested/helper.ts'])

        // 4. Case-sensitive search narrows to uppercase occurrences only
        const caseRes = await service.searchContent({
          cwd: workspace,
          query: 'NEEDLE_TOKEN_42',
          caseSensitive: true,
        })
        assert.deepEqual(
          caseRes.groups.map((g) => g.path),
          ['README.md', 'src/app.ts'],
        )

        // 5. Regex + glob filter
        const regexRes = await service.searchContent({
          cwd: workspace,
          query: 'NEEDLE_TOKEN_\\d+',
          isRegex: true,
          glob: '*.ts',
        })
        assert.deepEqual(
          regexRes.groups.map((g) => g.path),
          ['src/app.ts', 'src/nested/helper.ts'],
        )

        // 6. Attempt to bypass secret filter via explicit glob `.env*` or path `.ssh` MUST return 0 matches!
        const bypassGlob = await service.searchContent({
          cwd: workspace,
          query: 'NEEDLE_TOKEN_42',
          glob: '.env*',
        })
        assert.equal(bypassGlob.totalMatches, 0)
        assert.deepEqual(bypassGlob.groups, [])

        const bypassPath = await service.searchContent({
          cwd: workspace,
          path: '.ssh',
          query: 'NEEDLE_TOKEN_42',
        })
        assert.equal(bypassPath.totalMatches, 0)
        assert.deepEqual(bypassPath.groups, [])
      } finally {
        safeRemoveTree(root)
      }
    })
  }

  it('automatically falls back to pure-Node engine when rg binary is missing (ENOENT)', async () => {
    const root = makeTempDir('metis-search-fallback-')
    try {
      const { workspace } = createSampleWorkspace(root)
      const service = new MetisSearchService({
        forceEngine: 'auto',
        rgBinaryPath: join(root, 'definitely-missing-rg-binary'),
      })

      const filesRes = await service.searchFiles({ cwd: workspace, pattern: 'helper' })
      assert.equal(filesRes.engine, 'node')
      assert.deepEqual(filesRes.files, ['src/nested/helper.ts'])

      const contentRes = await service.searchContent({
        cwd: workspace,
        query: 'NEEDLE_TOKEN_42',
        caseSensitive: true,
      })
      assert.equal(contentRes.engine, 'node')
      assert.deepEqual(
        contentRes.groups.map((g) => g.path),
        ['README.md', 'src/app.ts'],
      )
    } finally {
      safeRemoveTree(root)
    }
  })

  it('enforces workspace confinement rejecting ../ traversal, external paths, and symlink escapes', async () => {
    const root = makeTempDir('metis-search-confine-')
    try {
      const { workspace, outsideDir } = createSampleWorkspace(root)
      const service = new MetisSearchService({ forceEngine: 'node' })

      await assert.rejects(
        () => service.searchFiles({ cwd: workspace, path: '../outside', pattern: '*' }),
        (err: unknown) =>
          err instanceof MetisSearchServiceError && err.code === 'PATH_OUTSIDE_WORKSPACE',
      )

      await assert.rejects(
        () => service.searchContent({ cwd: workspace, path: outsideDir, query: 'OUTSIDE' }),
        (err: unknown) =>
          err instanceof MetisSearchServiceError && err.code === 'PATH_OUTSIDE_WORKSPACE',
      )

      // Symlink pointing outside workspace MUST be rejected when targeted via `path`
      await assert.rejects(
        () => service.searchFiles({ cwd: workspace, path: 'escape-dir-link', pattern: '*' }),
        (err: unknown) =>
          err instanceof MetisSearchServiceError && err.code === 'PATH_OUTSIDE_WORKSPACE',
      )

      await assert.rejects(
        () =>
          service.searchContent({
            cwd: workspace,
            path: 'escape-file-link.txt',
            query: 'OUTSIDE',
          }),
        (err: unknown) =>
          err instanceof MetisSearchServiceError && err.code === 'PATH_OUTSIDE_WORKSPACE',
      )
    } finally {
      safeRemoveTree(root)
    }
  })

  it('enforces <= 8.5 KiB (and <= 9 KiB) JSON payload budget on large result sets', async () => {
    const root = makeTempDir('metis-search-budget-')
    const workspace = join(root, 'workspace')
    const deepDir = join(
      workspace,
      'very-long-package-directory-name',
      'sub-module-with-a-descriptive-name',
    )
    mkdirSync(deepDir, { recursive: true })

    try {
      const longLine = `const payload = "MATCH_TARGET_${'a'.repeat(220)}"\n`
      for (let i = 0; i < 180; i += 1) {
        const fileName = `component_implementation_module_${String(i).padStart(3, '0')}.ts`
        writeFileSync(join(deepDir, fileName), `${longLine}${longLine}`, 'utf8')
      }

      for (const engine of enginesToTest) {
        const service = new MetisSearchService({ forceEngine: engine })

        const filesRes = await service.searchFiles({
          cwd: workspace,
          pattern: '*.ts',
          maxResults: 200,
        })
        const filesJsonBytes = Buffer.byteLength(JSON.stringify(filesRes), 'utf8')
        assert.ok(
          filesJsonBytes <= MAX_SEARCH_JSON_BYTES,
          `[${engine}] searchFiles JSON (${filesJsonBytes} B) exceeded ${MAX_SEARCH_JSON_BYTES} B`,
        )
        assert.equal(filesRes.truncated, true)
        assert.ok(filesRes.files.length > 0 && filesRes.files.length < 180)

        const contentRes = await service.searchContent({
          cwd: workspace,
          query: 'MATCH_TARGET_',
          maxResults: 100,
        })
        const contentJsonBytes = Buffer.byteLength(JSON.stringify(contentRes), 'utf8')
        assert.ok(
          contentJsonBytes <= MAX_SEARCH_JSON_BYTES,
          `[${engine}] searchContent JSON (${contentJsonBytes} B) exceeded ${MAX_SEARCH_JSON_BYTES} B`,
        )
        assert.equal(contentRes.truncated, true)
        assert.ok(contentRes.groups.length > 0)
      }
    } finally {
      safeRemoveTree(root)
    }
  })

  for (const engine of enginesToTest) {
    it(`[${engine}] keeps .env.example/.env.sample/.env.template searchable while excluding .env, .env.local, and .env.mysecret`, async () => {
      const root = makeTempDir(`metis-search-env-parity-${engine}-`)
      const workspace = join(root, 'workspace')
      mkdirSync(workspace, { recursive: true })

      try {
        writeFileSync(join(workspace, '.env.example'), 'PUBLIC_KEY=ENV_PARITY_TOKEN\n', 'utf8')
        writeFileSync(join(workspace, '.env.sample'), 'SAMPLE_KEY=ENV_PARITY_TOKEN\n', 'utf8')
        writeFileSync(join(workspace, '.env.template'), 'TEMPLATE_KEY=ENV_PARITY_TOKEN\n', 'utf8')
        writeFileSync(join(workspace, '.env'), 'REAL_SECRET=ENV_PARITY_TOKEN\n', 'utf8')
        writeFileSync(join(workspace, '.env.local'), 'LOCAL_SECRET=ENV_PARITY_TOKEN\n', 'utf8')
        writeFileSync(join(workspace, '.env.mysecret'), 'CUSTOM_SECRET=ENV_PARITY_TOKEN\n', 'utf8')

        const service = new MetisSearchService({ forceEngine: engine })

        const filesRes = await service.searchFiles({ cwd: workspace, pattern: '.env*' })
        assert.equal(filesRes.engine, engine)
        assert.deepEqual(filesRes.files, ['.env.example', '.env.sample', '.env.template'])

        const contentRes = await service.searchContent({
          cwd: workspace,
          query: 'ENV_PARITY_TOKEN',
        })
        assert.equal(contentRes.engine, engine)
        assert.deepEqual(
          contentRes.groups.map((g) => g.path),
          ['.env.example', '.env.sample', '.env.template'],
        )
      } finally {
        safeRemoveTree(root)
      }
    })
  }

  it('supports Rust inline-flag regexes like (?i)foo in rg mode without JS RegExp pre-compilation', async () => {
    if (!hasRipgrepInstalled()) return
    const root = makeTempDir('metis-search-rust-regex-')
    try {
      const { workspace } = createSampleWorkspace(root)
      const service = new MetisSearchService({ forceEngine: 'rg' })

      const res = await service.searchContent({
        cwd: workspace,
        query: '(?i)needle_token_42',
        isRegex: true,
        caseSensitive: true,
      })
      assert.equal(res.engine, 'rg')
      assert.deepEqual(
        res.groups.map((g) => g.path),
        ['README.md', 'src/app.ts', 'src/nested/helper.ts'],
      )
    } finally {
      safeRemoveTree(root)
    }
  })

  it('rejects nested-quantifier ReDoS regex patterns safely in pure-Node fallback mode', async () => {
    const root = makeTempDir('metis-search-redos-')
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, 'evil.txt'), `${'a'.repeat(40)}!\n`, 'utf8')

    try {
      const service = new MetisSearchService({ forceEngine: 'node' })
      for (const unsafePattern of ['(a+)+$', '(.*a){20}', '([a-zA-Z]+)*!']) {
        await assert.rejects(
          () =>
            service.searchContent({
              cwd: workspace,
              query: unsafePattern,
              isRegex: true,
            }),
          (err: unknown) =>
            err instanceof MetisSearchServiceError && err.code === 'INVALID_INPUT',
          `expected ReDoS pattern "${unsafePattern}" to be rejected with INVALID_INPUT`,
        )
      }
    } finally {
      safeRemoveTree(root)
    }
  })

  it('propagates truncated: true when rg hits maxRgStdoutBytes cap', async () => {
    if (!hasRipgrepInstalled()) return
    const root = makeTempDir('metis-search-rg-cap-')
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })

    try {
      for (let i = 0; i < 40; i += 1) {
        writeFileSync(
          join(workspace, `long_file_name_for_stdout_cap_${String(i).padStart(3, '0')}.txt`),
          `CAP_MATCH_LINE_${i}_${'x'.repeat(60)}\n`,
          'utf8',
        )
      }

      const service = new MetisSearchService({
        forceEngine: 'rg',
        maxRgStdoutBytes: 256,
      })

      const filesRes = await service.searchFiles({
        cwd: workspace,
        pattern: '*.txt',
        maxResults: 200,
      })
      assert.equal(filesRes.engine, 'rg')
      assert.equal(filesRes.truncated, true)

      const contentRes = await service.searchContent({
        cwd: workspace,
        query: 'CAP_MATCH_LINE_',
        maxResults: 100,
      })
      assert.equal(contentRes.engine, 'rg')
      assert.equal(contentRes.truncated, true)
    } finally {
      safeRemoveTree(root)
    }
  })
})
