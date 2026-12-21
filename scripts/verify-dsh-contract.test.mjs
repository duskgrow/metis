import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from './safe-rm.mjs'
import {
  findForbiddenAcpImportsInSource,
  findForbiddenImportsInSource,
  findWorkCoreImportViolationsInSource,
  scanForbiddenAcpImports,
  scanForbiddenDshImports,
  scanWorkCoreIsolation,
} from './verify-dsh-contract.ts'

describe('verify-dsh-contract ADR 0002 forbidden-import scan', () => {
  it('detects static, dynamic, and require imports with accurate file:line', () => {
    const sample = [
      '// import x from "@deepseek-ai/dsh-base" (comment ignored)',
      '/* block comment',
      ' * require("@deepseek-ai/cordis")',
      ' */',
      "import { foo } from '@deepseek-ai/dsh-api-remotes/client'",
      "const c = require('@deepseek-ai/cordis')",
      "const s = await import('@deepseek-ai/schemastery')",
      "const ok = '@deepseek-ai/dsh-base' // plain string literal, not an import",
      "import '@deepseek-ai/dsh'",
    ].join('\n')

    const violations = findForbiddenImportsInSource(sample, 'packages/client-core/src/bad.ts')
    assert.deepEqual(violations, [
      { file: 'packages/client-core/src/bad.ts', line: 5, specifier: '@deepseek-ai/dsh-api-remotes/client' },
      { file: 'packages/client-core/src/bad.ts', line: 6, specifier: '@deepseek-ai/cordis' },
      { file: 'packages/client-core/src/bad.ts', line: 7, specifier: '@deepseek-ai/schemastery' },
      { file: 'packages/client-core/src/bad.ts', line: 9, specifier: '@deepseek-ai/dsh' },
    ])
  })

  it('skips packages/dsh-adapter, node_modules, dist, and .metis-dev while scanning packages and apps', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-contract-test-'))
    try {
      const write = (rel, content) => {
        const target = join(tempRoot, rel)
        mkdirSync(join(target, '..'), { recursive: true })
        writeFileSync(target, content, 'utf8')
      }

      write('packages/dsh-adapter/src/index.ts', "import '@deepseek-ai/dsh-base'\n")
      write('packages/client-core/dist/index.js', "import '@deepseek-ai/dsh-base'\n")
      write('packages/client-core/node_modules/pkg/index.js', "require('@deepseek-ai/cordis')\n")
      write('apps/desktop/.metis-dev/cache.js', "require('@deepseek-ai/schemastery')\n")
      write('packages/client-core/src/ok.ts', "export const ok = true\n")
      write('apps/desktop/src/leak.tsx', "import { x } from '@deepseek-ai/dsh-web-app'\n")

      const result = scanForbiddenDshImports(tempRoot)
      assert.equal(result.scannedFiles, 2)
      assert.deepEqual(result.violations, [
        { file: 'apps/desktop/src/leak.tsx', line: 1, specifier: '@deepseek-ai/dsh-web-app' },
      ])
    } finally {
      safeRemoveTree(tempRoot)
    }
  })

  it('enforces ADR 0008 boundary by isolating @agentclientprotocol/* inside packages/acp-runtime', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-acp-contract-test-'))
    try {
      const write = (rel, content) => {
        const target = join(tempRoot, rel)
        mkdirSync(join(target, '..'), { recursive: true })
        writeFileSync(target, content, 'utf8')
      }

      write('packages/acp-runtime/src/client.ts', "import { ndJsonStream } from '@agentclientprotocol/sdk'\n")
      write('packages/client-core/src/leak.ts', "import '@agentclientprotocol/sdk/experimental/v2'\n")
      write('apps/desktop/src/ok.ts', "export const ok = true\n")

      const direct = findForbiddenAcpImportsInSource(
        "import x from '@agentclientprotocol/sdk'\n",
        'apps/desktop/src/bad.ts',
      )
      assert.equal(direct.length, 1)

      const result = scanForbiddenAcpImports(tempRoot)
      assert.equal(result.scannedFiles, 2)
      assert.deepEqual(result.violations, [
        {
          file: 'packages/client-core/src/leak.ts',
          line: 1,
          specifier: '@agentclientprotocol/sdk/experimental/v2',
        },
      ])
    } finally {
      safeRemoveTree(tempRoot)
    }
  })
})

describe('verify-dsh-contract ADR 0012 packages/work-core zero-dependency isolation', () => {
  const createTempFixture = (files) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-work-core-contract-test-'))
    for (const [rel, content] of Object.entries(files)) {
      const target = join(tempRoot, rel)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, content, 'utf8')
    }
    return tempRoot
  }

  it('handles roots where packages/work-core does not exist cleanly', () => {
    const tempRoot = createTempFixture({
      'packages/protocol/src/index.ts': 'export const ok = true\n',
    })
    try {
      const result = scanWorkCoreIsolation(tempRoot)
      assert.deepEqual(result, {
        present: false,
        scannedFiles: 0,
        manifestViolations: [],
        importViolations: [],
      })
    } finally {
      safeRemoveTree(tempRoot)
    }
  })

  it('passes on a valid zero-dependency packages/work-core fixture and ignores strings/comments/SQL', () => {
    const tempRoot = createTempFixture({
      'packages/work-core/package.json': JSON.stringify(
        {
          name: '@metis/work-core',
          private: true,
          type: 'module',
          dependencies: {},
          devDependencies: { '@types/node': 'catalog:', typescript: 'catalog:' },
        },
        null,
        2,
      ),
      'packages/work-core/src/types.ts': 'export type WorkId = `wrk_${string}`\n',
      'packages/work-core/src/ledger/store.ts': [
        "import { DatabaseSync } from 'node:sqlite'",
        "import type { WorkId } from '../types.js'",
        "// import x from '@metis/protocol'",
        "/* export * from 'lodash' */",
        "export const sql = `select * from 'works' where id = ?`",
        'export const errMsg = "cannot transition from \'done\' to \'active\'"',
        "export const pattern = /import 'zod'/",
        'export function open(id: WorkId) { return { DatabaseSync, id } }',
      ].join('\n'),
      'packages/work-core/src/index.ts': [
        "export { open } from './ledger/store.js'",
        "export * from './types.js'",
      ].join('\n'),
      'packages/work-core/test/store.test.ts': [
        "import assert from 'node:assert/strict'",
        "import { describe, it } from 'node:test'",
        "import { open } from '../src/index.ts'",
        'describe("ok", () => { it("runs", () => assert.ok(open)) })',
      ].join('\n'),
      'packages/work-core/dist/index.js': "import 'ignored-dist-dep'\n",
    })

    try {
      const result = scanWorkCoreIsolation(tempRoot)
      assert.equal(result.present, true)
      assert.equal(result.scannedFiles, 4)
      assert.deepEqual(result.manifestViolations, [])
      assert.deepEqual(result.importViolations, [])
    } finally {
      safeRemoveTree(tempRoot)
    }
  })

  it('catches external npm imports, @metis/* host imports, bare Node builtins, and parent-dir escapes', () => {
    const tempRoot = createTempFixture({
      'packages/work-core/package.json': JSON.stringify({
        name: '@metis/work-core',
        type: 'module',
        dependencies: {},
      }),
      'packages/work-core/src/bad-npm.ts': [
        "import { z } from 'zod'",
        "export { debounce } from 'lodash'",
        "const mod = await import('better-sqlite3')",
        "const pkg = require('chalk')",
        "const resolved = require.resolve('yaml')",
        "const metaUrl = import.meta.resolve('fast-glob')",
      ].join('\n'),
      'packages/work-core/src/bad-host.mts': [
        "import type { HostSessionSummary } from '@metis/protocol/runtime'",
        "export * from '@deepseek-ai/dsh-base'",
        "import '@agentclientprotocol/sdk'",
        "import fs from 'fs'",
        "import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'",
      ].join('\n'),
      'packages/work-core/test/bad-test.mjs': [
        "import { createClient } from '@metis/client-core'",
        "const dynamicHost = await import(`@metis/agent-server`)",
      ].join('\n'),
    })

    try {
      const result = scanWorkCoreIsolation(tempRoot)
      assert.equal(result.present, true)
      assert.equal(result.scannedFiles, 3)
      assert.deepEqual(result.manifestViolations, [])
      assert.deepEqual(result.importViolations, [
        { file: 'packages/work-core/src/bad-host.mts', line: 1, specifier: '@metis/protocol/runtime' },
        { file: 'packages/work-core/src/bad-host.mts', line: 2, specifier: '@deepseek-ai/dsh-base' },
        { file: 'packages/work-core/src/bad-host.mts', line: 3, specifier: '@agentclientprotocol/sdk' },
        { file: 'packages/work-core/src/bad-host.mts', line: 4, specifier: 'fs' },
        { file: 'packages/work-core/src/bad-host.mts', line: 5, specifier: '../../../scripts/safe-rm.mjs' },
        { file: 'packages/work-core/src/bad-npm.ts', line: 1, specifier: 'zod' },
        { file: 'packages/work-core/src/bad-npm.ts', line: 2, specifier: 'lodash' },
        { file: 'packages/work-core/src/bad-npm.ts', line: 3, specifier: 'better-sqlite3' },
        { file: 'packages/work-core/src/bad-npm.ts', line: 4, specifier: 'chalk' },
        { file: 'packages/work-core/src/bad-npm.ts', line: 5, specifier: 'yaml' },
        { file: 'packages/work-core/src/bad-npm.ts', line: 6, specifier: 'fast-glob' },
        { file: 'packages/work-core/test/bad-test.mjs', line: 1, specifier: '@metis/client-core' },
        { file: 'packages/work-core/test/bad-test.mjs', line: 2, specifier: '@metis/agent-server' },
      ])
    } finally {
      safeRemoveTree(tempRoot)
    }
  })

  it('catches multi-line imports and re-exports accurately', () => {
    const sample = [
      'import {',
      '  foo,',
      '  bar,',
      "} from 'some-npm-pkg'",
      'export type {',
      '  Baz,',
      "} from '@metis/protocol'",
    ].join('\n')

    const violations = findWorkCoreImportViolationsInSource(sample, 'packages/work-core/src/multiline.ts')
    assert.deepEqual(violations, [
      { file: 'packages/work-core/src/multiline.ts', line: 4, specifier: 'some-npm-pkg' },
      { file: 'packages/work-core/src/multiline.ts', line: 7, specifier: '@metis/protocol' },
    ])
  })

  it('catches non-empty dependencies, peerDependencies, optionalDependencies, and standalone bin in package.json', () => {
    const tempRoot = createTempFixture({
      'packages/work-core/package.json': JSON.stringify({
        name: '@metis/work-core',
        type: 'module',
        bin: { work: './dist/cli/main.js' },
        dependencies: { zod: '^3.0.0' },
        peerDependencies: { '@metis/protocol': 'workspace:*' },
        optionalDependencies: { 'better-sqlite3': '^11.0.0' },
      }),
      'packages/work-core/src/index.ts': 'export const ok = true\n',
    })

    try {
      const result = scanWorkCoreIsolation(tempRoot)
      assert.equal(result.present, true)
      assert.deepEqual(result.importViolations, [])
      assert.deepEqual(
        result.manifestViolations.map((v) => v.field),
        ['dependencies', 'peerDependencies', 'optionalDependencies', 'bin'],
      )
      assert.match(result.manifestViolations[0].message, /zod/)
      assert.match(result.manifestViolations[3].message, /metis work/)
    } finally {
      safeRemoveTree(tempRoot)
    }
  })

  it('audits stray root-level and custom-subdir source files in packages/work-core while skipping dist, node_modules, and hidden dirs', () => {
    const tempRoot = createTempFixture({
      'packages/work-core/package.json': JSON.stringify({
        name: '@metis/work-core',
        type: 'module',
        dependencies: {},
      }),
      'packages/work-core/src/index.ts': 'export const ok = true\n',
      'packages/work-core/helper.ts': "import { z } from 'zod'\nexport const schema = z\n",
      'packages/work-core/scripts/stray.mjs': "import { x } from '@metis/protocol'\nexport { x }\n",
      'packages/work-core/ok-root.mts': "import { join } from 'node:path'\nimport { ok } from './src/index.ts'\nexport { join, ok }\n",
      'packages/work-core/dist/index.js': "import 'ignored-dist-dep'\n",
      'packages/work-core/node_modules/pkg/index.js': "import 'ignored-nm-dep'\n",
      'packages/work-core/.git/hook.js': "import 'ignored-git-dep'\n",
      'packages/work-core/.cache/tmp.ts': "import 'ignored-hidden-dep'\n",
    })

    try {
      const result = scanWorkCoreIsolation(tempRoot)
      assert.equal(result.present, true)
      assert.equal(result.scannedFiles, 4)
      assert.deepEqual(result.manifestViolations, [])
      assert.deepEqual(result.importViolations, [
        { file: 'packages/work-core/helper.ts', line: 1, specifier: 'zod' },
        { file: 'packages/work-core/scripts/stray.mjs', line: 1, specifier: '@metis/protocol' },
      ])
    } finally {
      safeRemoveTree(tempRoot)
    }
  })
})
