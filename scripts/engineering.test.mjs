import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { resolveDesktopLaunchPlan } from '../apps/desktop/scripts/launch-electron.mjs'
import { checkNodeVersion } from './check-node-version.mjs'
import { validateCommitMessage } from './check-commit.mjs'
import { parseAddedLinesFromDiff, scanLinesForSecrets } from './pr-guard.mjs'
import { extractListedSkills, extractRelativeMarkdownLinks, parseSkillFrontmatter } from './check-docs.mjs'
import { formatSummary, runSteps } from './run-steps.mjs'
import {
  HEADLESS_WORKSPACE_PACKAGES,
  mergeRuntimeDependencies,
  readBuiltServerVersion,
  readDshBaselineVersion,
  readHeadlessRuntimeDependencies,
  readRuntimeDependencies,
  renderPosixLauncher,
  renderWindowsLauncher,
  stripWorkspaceDepsForBundle,
} from './package-host.mjs'
import {
  DESKTOP_WORKSPACE_PACKAGES,
  renderDesktopPnpmWorkspace,
  renderDesktopRuntimeManifest,
} from './package-desktop.mjs'

describe('engineering scripts', () => {
  it('validates Node.js version compatibility against .node-version', () => {
    assert.equal(checkNodeVersion({ expected: '24.21.0', actual: '24.21.0' }).ok, true)
    assert.equal(checkNodeVersion({ expected: '24.21.0', actual: '24.22.1' }).ok, true)
    assert.equal(checkNodeVersion({ expected: '24.21.0', actual: '22.14.0' }).ok, false)
  })

  it('validates lightweight Conventional Commits (English header + optional Chinese body)', () => {
    assert.equal(validateCommitMessage('feat(desktop): add compact node rail').ok, true)
    assert.equal(
      validateCommitMessage('fix(hub): isolate node cookies (#42)\n\n修复多主机同域 Cookie 串扰。\n\n- 增加回归测试').ok,
      true,
    )
    assert.equal(validateCommitMessage('feat(hub): 中文标题').ok, false)
    assert.equal(validateCommitMessage('feat(hub): valid\n\n<!-- leftover comment -->').ok, false)
    assert.equal(
      validateCommitMessage('feat(hub): valid\n\nCo-Authored-By: Claude <noreply@anthropic.com>').ok,
      false,
    )
  })

  it('accepts commit messages on stdin with or without a -- separator', () => {
    for (const args of [['-'], ['--', '-']]) {
      const result = spawnSync(process.execPath, [resolve('scripts/check-commit.mjs'), ...args], {
        input: 'fix(release): isolate runtime temp files\n',
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /\[check-commit\] OK/)
    }
  })

  it('detects secret shapes while respecting pr-guard:allow markers', () => {
    const sampleSecret = ['sk', 'live', '1234567890abcdefghijklmnop'].join('-')
    const diff = [
      '+++ b/example.ts',
      '@@ -1,0 +1,3 @@',
      `+const fake = "${sampleSecret}"`,
      `+const docSample = "${sampleSecret}" // pr-guard:allow`,
      '+const clean = "hello"',
    ].join('\n')
    const added = parseAddedLinesFromDiff(diff)
    const findings = scanLinesForSecrets(added, 'example.ts')
    assert.equal(findings.length, 1)
    assert.equal(findings[0].rule, 'provider-api-key')
  })

  it('parses skill frontmatter strictly and rejects unquoted colons', () => {
    const good = '---\nname: doc-maintenance\ndescription: "Keep docs clean: canonical rules"\ncompatibility: Node 24+\nmetadata:\n  owner: metis\n---\n# Body\n'
    const parsedGood = parseSkillFrontmatter(good)
    assert.deepEqual(parsedGood.errors, [])
    assert.equal(parsedGood.fields.name, 'doc-maintenance')
    assert.equal(parsedGood.fields.compatibility, 'Node 24+')
    assert.deepEqual(parsedGood.fields.metadata, { owner: 'metis' })

    const multiline = '---\nname: multi-skill\ndescription: >\n  Line one\n  line two\n---\n# Body\n'
    const parsedMulti = parseSkillFrontmatter(multiline)
    assert.deepEqual(parsedMulti.errors, [])
    assert.equal(parsedMulti.fields.description, 'Line one line two')

    const bad = '---\nname: doc--maintenance\ndescription: Keep docs clean: unquoted colon\n---\n# Body\n'
    const parsedBad = parseSkillFrontmatter(bad)
    assert.ok(parsedBad.errors.length >= 2)
  })

  it('extracts listed skills and relative markdown links while skipping fenced code blocks', () => {
    const agents = '## Skills\n\n- `doc-maintenance` — docs discipline\n- `review` — diff review\n'
    assert.deepEqual(extractListedSkills(agents), ['doc-maintenance', 'review'])

    const md = [
      'See [Architecture](./docs/architecture.md) and [External](https://example.com).',
      '```md',
      'Ignored [broken](./does-not-exist.md)',
      '```',
    ].join('\n')
    const links = extractRelativeMarkdownLinks(md)
    assert.equal(links.length, 1)
    assert.equal(links[0].target, './docs/architecture.md')
  })

  it('runs steps without short-circuiting and formats a readable summary', () => {
    let t = 0
    const summary = runSteps(['check:node', 'check:docs'], {
      runStep: (step) => ({ status: step === 'check:node' ? 1 : 0, signal: null }),
      now: () => (t += 100),
      log: () => {},
    })
    assert.equal(summary.allPassed, false)
    assert.equal(summary.results.length, 2)
    assert.equal(summary.results[1].passed, true)
    assert.match(formatSummary(summary), /Total: 1\/2 passed, 1 failed/)
  })

  it('generates self-contained host launchers and strips workspace/dev fields for bundle manifests', () => {
    assert.match(readDshBaselineVersion(), /^\d+\.\d+\.\d+/)
    assert.match(renderPosixLauncher(), /runtime\/node.*@metis\/server\/dist\/bin\.js/)
    assert.match(renderWindowsLauncher(), /runtime\\node\.exe.*@metis\\server\\dist\\bin\.js/)
    const cleaned = stripWorkspaceDepsForBundle({
      name: '@metis/server',
      version: '0.1.0',
      dependencies: { '@metis/hub': 'workspace:*', ws: '^8.0.0' },
      devDependencies: { typescript: 'catalog:' },
      scripts: { build: 'tsc' },
    })
    assert.deepEqual(cleaned.dependencies, { ws: '^8.0.0' })
    assert.equal(cleaned.devDependencies, undefined)
    assert.equal(cleaned.scripts, undefined)
  })

  it('merges the headless runtime dependency union and rejects conflicting ranges', () => {
    const catalog = { ws: '^8.18.3' }
    const merged = mergeRuntimeDependencies(
      [
        {
          name: '@metis/one',
          dependencies: {
            '@metis/two': 'workspace:*',
            'it-ws': '6.1.5',
            ws: 'catalog:',
          },
        },
        { name: '@metis/two', dependencies: { ws: 'catalog:' } },
      ],
      {
        dshVersion: '0.2.2-rc.5',
        resolveCatalogVersion: (dep) => catalog[dep],
      },
    )
    assert.deepEqual(merged, {
      '@deepseek-ai/dsh': '0.2.2-rc.5',
      'it-ws': '6.1.5',
      ws: '^8.18.3',
    })
    assert.throws(
      () =>
        mergeRuntimeDependencies(
          [
            { name: '@metis/one', dependencies: { ws: 'catalog:' } },
            { name: '@metis/conflict', dependencies: { ws: '^9.0.0' } },
          ],
          {
            dshVersion: '0.2.2-rc.5',
            resolveCatalogVersion: (dep) => catalog[dep],
          },
        ),
      /Conflicting runtime dependency ranges for ws/,
    )

    const actual = readHeadlessRuntimeDependencies()
    assert.equal(actual['@deepseek-ai/dsh'], readDshBaselineVersion())
    assert.ok(actual.ws)
    assert.ok(actual['it-ws'])
    assert.ok(Object.values(actual).every((range) => !String(range).startsWith('workspace:') && range !== 'catalog:'))
    assert.ok(
      HEADLESS_WORKSPACE_PACKAGES.some(
        (pkg) =>
          pkg.name === '@metis/work-core' &&
          pkg.relDir === 'packages/work-core' &&
          pkg.assets.includes('package.json') &&
          pkg.assets.includes('dist'),
      ),
      'HEADLESS_WORKSPACE_PACKAGES must bundle @metis/work-core',
    )
  })

  it('assembles desktop runtime manifests and workspace settings for cross-target installs', () => {
    assert.ok(
      DESKTOP_WORKSPACE_PACKAGES.some(
        (pkg) => pkg.name === '@metis/client-core' && pkg.assets.includes('dist'),
      ),
      'Desktop bundle must include @metis/client-core for main-process imports',
    )
    const desktopDeps = readRuntimeDependencies(undefined, DESKTOP_WORKSPACE_PACKAGES)
    assert.equal(desktopDeps['@deepseek-ai/dsh'], readDshBaselineVersion())
    assert.ok(
      Object.values(desktopDeps).every(
        (range) => !String(range).startsWith('workspace:') && range !== 'catalog:',
      ),
    )

    const winWorkspace = renderDesktopPnpmWorkspace('win32', 'x64')
    assert.match(winWorkspace, /nodeLinker: hoisted/)
    assert.match(winWorkspace, /\n {4}- win32\n/)
    assert.match(winWorkspace, /\n {4}- x64\n/)
    assert.doesNotMatch(winWorkspace, /libc:/)
    assert.match(renderDesktopPnpmWorkspace('linux', 'x64'), /libc:\n {4}- glibc/)
    assert.throws(() => renderDesktopPnpmWorkspace('darwin', 'arm64'), /Unsupported desktop platform/)

    const manifest = renderDesktopRuntimeManifest({
      version: '0.1.0',
      dependencies: { ws: '^8.18.3' },
      packageManager: 'pnpm@11.28.5',
    })
    assert.equal(manifest.type, 'module')
    assert.equal(manifest.main, './dist/electron-main.js')
    assert.equal(manifest.packageManager, 'pnpm@11.28.5')
    assert.deepEqual(manifest.dependencies, { ws: '^8.18.3' })
  })

  it('reads the built server version from the generated version module (manifest SSOT)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'metis-host-version-'))
    try {
      const srcDir = join(tmp, 'apps', 'server', 'src')
      mkdirSync(srcDir, { recursive: true })
      const genFile = join(srcDir, 'version.generated.ts')
      writeFileSync(genFile, "export const METIS_VERSION = '0.1.0-nightly.20261215'\n", 'utf8')
      assert.equal(readBuiltServerVersion(tmp), '0.1.0-nightly.20261215')
      writeFileSync(genFile, 'export const SOMETHING_ELSE = 1\n', 'utf8')
      assert.throws(() => readBuiltServerVersion(tmp), /Cannot parse METIS_VERSION/)
      rmSync(genFile, { force: true })
      assert.throws(() => readBuiltServerVersion(tmp), /Missing .*version\.generated\.ts/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('isolates dev:desktop METIS_HOME by default while honoring explicit overrides and --prod-home', () => {
    const fakeAppDir = resolve('/tmp/metis-repo/apps/desktop')
    const expectedDefault = resolve('/tmp/metis-repo/.metis-dev/desktop')

    // 1. Default dev launch isolates into .metis-dev/desktop and strips ELECTRON_RUN_AS_NODE
    //    plus leaked host DSH_* variables so Desktop runs self-contained.
    const def = resolveDesktopLaunchPlan(
      [],
      {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_NODE_EXECUTABLE: 'D:\\app\\dsh\\DeepSeek Harness.exe',
        DSH_INSTALL_DIR: 'D:\\app\\dsh\\resources\\app.asar\\dsh',
        DSH_HOME: 'C:\\Users\\dev\\.dsh',
      },
      fakeAppDir,
    )
    assert.equal(def.env.METIS_HOME, expectedDefault)
    assert.equal(def.env.ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(def.env.DSH_NODE_EXECUTABLE, undefined)
    assert.equal(def.env.DSH_INSTALL_DIR, undefined)
    assert.equal(def.env.DSH_HOME, undefined)
    assert.deepEqual(def.passArgs, [])

    // 2. Explicit METIS_HOME and METIS_LOCAL_SERVER_EXECUTABLE are preserved
    const explicit = resolveDesktopLaunchPlan(
      [],
      { METIS_HOME: '/tmp/custom-home', METIS_LOCAL_SERVER_EXECUTABLE: '/custom/node' },
      fakeAppDir,
    )
    assert.equal(explicit.env.METIS_HOME, '/tmp/custom-home')
    assert.equal(explicit.env.METIS_LOCAL_SERVER_EXECUTABLE, '/custom/node')

    // 3. --dev-home <dir> after pnpm `--` separator sets custom dir and strips both tokens
    const custom = resolveDesktopLaunchPlan(['--', '--dev-home', '.metis-dev', '--inspect'], {}, fakeAppDir)
    assert.equal(custom.env.METIS_HOME, resolve('.metis-dev'))
    assert.deepEqual(custom.passArgs, ['--inspect'])

    // 4. --prod-home opts out of dev isolation so Desktop falls back to ~/.metis
    const prod = resolveDesktopLaunchPlan(['--', '--prod-home'], {}, fakeAppDir)
    assert.equal(prod.env.METIS_HOME, undefined)
    assert.deepEqual(prod.passArgs, [])
  })
})
