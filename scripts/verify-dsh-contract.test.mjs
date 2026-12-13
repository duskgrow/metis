import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from './safe-rm.mjs'
import {
  findForbiddenAcpImportsInSource,
  findForbiddenImportsInSource,
  scanForbiddenAcpImports,
  scanForbiddenDshImports,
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
