import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../dist/index.js'

test('metisVersion config is reported by the health endpoint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-version-'))
  const previousHome = process.env.METIS_HOME
  process.env.METIS_HOME = dir
  const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  const ctx = {
    webServer: {
      register: (route: {
        path: string
        handler: (req: IncomingMessage, res: ServerResponse) => void
      }) => {
        handlers.set(route.path, route.handler)
      },
    },
    connection: { fetch: { register: () => {} } },
    effect: (fn: () => void) => fn(),
  }

  try {
    apply(ctx, { metisVersion: '9.8.7-nightly.1' })
    const health = handlers.get('/metis/health')
    assert.ok(health)
    let body = ''
    health({} as IncomingMessage, {
      writeHead: () => {},
      end: (chunk: string) => {
        body = chunk
      },
    } as unknown as ServerResponse)
    const payload = JSON.parse(body) as { metisVersion?: string }
    assert.equal(payload.metisVersion, '9.8.7-nightly.1')
  } finally {
    if (previousHome === undefined) delete process.env.METIS_HOME
    else process.env.METIS_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})
