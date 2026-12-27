import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  getWorkMcpToolDefinitions,
  getWorkMcpToolsByteSize,
} from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  INTERNAL_CAPABILITIES_BASE_PATH,
  InternalCapabilityBridge,
  buildCapabilityMcpServerConfig,
  computeCapabilityArgsDigest,
  createInternalAgentsCapabilityHandler,
  createInternalCapabilityAuthorizer,
  createInternalConfigCapabilityHandler,
  createInternalTerminalCapabilityHandler,
  isHttpLoopbackOrigin,
  isLoopbackRemoteAddress,
  resolveCapabilityMcpShimEntrypoint,
  sanitizeCapabilityJsonObject,
  type CapabilityAuthorizationRequest,
  type InternalSearchCapabilityHandler,
  type InternalTerminalCapabilityHandler,
} from '../src/internal-capability-bridge.ts'
import { EnvSettingsStore } from '../src/env-settings.ts'
import { MetisConfigService } from '../src/metis-config-service.ts'
import { MetisTerminalService } from '../src/metis-terminal-service.ts'
import { ProjectEnvResolver } from '../src/project-env-resolver.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import {
  MAX_AGENTS_TOOLS_SCHEMA_BYTES,
  MAX_CAPABILITY_TOOL_OUTPUT_BYTES,
  MAX_CONFIG_TOOLS_SCHEMA_BYTES,
  MAX_SEARCH_TOOLS_SCHEMA_BYTES,
  MAX_TERMINAL_TOOLS_SCHEMA_BYTES,
  formatCapabilityToolOutput,
  getCapabilityMcpTools,
  getCapabilityMcpToolsByteSize,
} from '../src/metis-capability-mcp-shim.ts'

interface MockResponseCapture {
  readonly res: ServerResponse
  readonly status: () => number
  readonly headers: () => Record<string, string>
  readonly bodyText: () => string
  readonly bodyJson: () => Record<string, unknown>
}

function createMockResponse(): MockResponseCapture {
  let statusCode = 0
  let headerMap: Record<string, string> = {}
  let body = ''
  let ended = false

  const res = {
    get writableEnded() {
      return ended
    },
    destroyed: false,
    writeHead(status: number, headers?: Record<string, string>) {
      statusCode = status
      headerMap = headers ? { ...headers } : {}
      return res
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      }
      ended = true
      return res
    },
  } as unknown as ServerResponse

  return {
    res,
    status: () => statusCode,
    headers: () => headerMap,
    bodyText: () => body,
    bodyJson: () => JSON.parse(body) as Record<string, unknown>,
  }
}

function createMockRequest(options: {
  readonly method?: string
  readonly url?: string
  readonly remoteAddress?: string
  readonly headers?: Record<string, string>
  readonly body?: string | Buffer
}): IncomingMessage {
  const chunks =
    options.body === undefined
      ? []
      : [Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8')]
  const stream = Readable.from(chunks) as unknown as IncomingMessage & {
    method?: string
    url?: string
    headers: Record<string, string>
    socket: { remoteAddress?: string }
  }
  stream.method = options.method ?? 'POST'
  stream.url = options.url ?? `${INTERNAL_CAPABILITIES_BASE_PATH}/terminal/call`
  stream.headers = { ...(options.headers ?? {}) }
  stream.socket = {
    ...(options.remoteAddress !== undefined ? { remoteAddress: options.remoteAddress } : {}),
  } as unknown as IncomingMessage['socket']
  return stream
}

interface StdioRpcClient {
  sendRaw(line: string): void
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  notify(method: string, params?: Record<string, unknown>): void
  waitForAnyResponse(): Promise<Record<string, unknown>>
  close(): Promise<{ readonly code: number | null; readonly stderr: string }>
}

function spawnCapabilityShimClient(config: {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}): StdioRpcClient {
  const child = spawn(config.command, [...config.args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...config.env,
    },
  })

  let nextId = 1
  let stdoutBuf = ''
  let stderrText = ''
  const pendingById = new Map<
    number | string,
    { readonly resolve: (msg: Record<string, unknown>) => void; readonly reject: (err: Error) => void }
  >()
  const queuedNullId: Array<Record<string, unknown>> = []
  const waitingAny: Array<(msg: Record<string, unknown>) => void> = []

  const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('exit', (code) => resolveExit(code))
  })

  child.stderr.on('data', (chunk: Buffer | string) => {
    stderrText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
  })

  child.stdout.on('data', (chunk: Buffer | string) => {
    stdoutBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
    while (true) {
      const nlIdx = stdoutBuf.indexOf('\n')
      if (nlIdx === -1) break
      const line = stdoutBuf.slice(0, nlIdx).replace(/\r$/, '')
      stdoutBuf = stdoutBuf.slice(nlIdx + 1)
      if (!line.trim()) continue
      const parsed = JSON.parse(line) as Record<string, unknown>
      const id = parsed.id
      if ((typeof id === 'number' || typeof id === 'string') && pendingById.has(id)) {
        const entry = pendingById.get(id)!
        pendingById.delete(id)
        entry.resolve(parsed)
      } else if (waitingAny.length > 0) {
        const waiter = waitingAny.shift()!
        waiter(parsed)
      } else {
        queuedNullId.push(parsed)
      }
    }
  })

  child.once('exit', (code) => {
    for (const entry of pendingById.values()) {
      entry.reject(new Error(`Shim exited unexpectedly with code ${String(code)}; stderr=${stderrText}`))
    }
    pendingById.clear()
  })

  return {
    sendRaw(line: string): void {
      child.stdin.write(`${line}\n`)
    },
    request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
      const id = nextId
      nextId += 1
      return new Promise((resolveReq, rejectReq) => {
        pendingById.set(id, { resolve: resolveReq, reject: rejectReq })
        const payload = {
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      })
    },
    notify(method: string, params?: Record<string, unknown>): void {
      const payload = {
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      }
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    },
    waitForAnyResponse(): Promise<Record<string, unknown>> {
      if (queuedNullId.length > 0) {
        return Promise.resolve(queuedNullId.shift()!)
      }
      return new Promise((resolveWait) => {
        waitingAny.push(resolveWait)
      })
    },
    async close(): Promise<{ readonly code: number | null; readonly stderr: string }> {
      child.stdin.end()
      const code = await exitPromise
      return { code, stderr: stderrText }
    },
  }
}

test('InternalCapabilityBridge: token issuance, timingSafeEqual auth, scope enforcement, and revocation', async (t) => {
  let clock = 1_700_000_000_000
  const bridge = new InternalCapabilityBridge({
    now: () => clock,
  })
  t.after(async () => {
    await bridge.dispose()
  })

  const issuedTerm = bridge.issueToken({
    sessionId: 'sess-1',
    driverId: 'agy',
    cwd: '/workspace/metis',
    allowedCapabilities: ['terminal.exec'],
  })
  clock += 100
  const issuedBoth = bridge.issueToken({
    sessionId: 'sess-1',
    driverId: 'agy',
    cwd: '/workspace/metis',
    allowedCapabilities: ['terminal.exec', 'search.code'],
  })
  const issuedOtherSess = bridge.issueToken({
    sessionId: 'sess-2',
    driverId: 'claude',
    cwd: '/workspace/other',
    allowedCapabilities: ['search.code'],
  })

  assert.equal(bridge.activeTokenCount, 3)
  assert.ok(issuedTerm.token.length >= 40)
  assert.notEqual(issuedTerm.token, issuedBoth.token)
  assert.equal(issuedTerm.binding.sessionId, 'sess-1')
  assert.equal(issuedTerm.binding.driverId, 'agy')
  assert.equal(issuedTerm.binding.cwd, '/workspace/metis')
  assert.equal(issuedTerm.binding.issuedAt, 1_700_000_000_000)

  // Missing / malformed / invalid tokens -> 401
  const missingAuth = bridge.authenticate(undefined, 'terminal.exec')
  assert.equal(missingAuth.ok, false)
  if (!missingAuth.ok) assert.equal(missingAuth.status, 401)

  const malformedAuth = bridge.authenticate('Basic abc', 'terminal.exec')
  assert.equal(malformedAuth.ok, false)
  if (!malformedAuth.ok) assert.equal(malformedAuth.status, 401)

  const invalidAuth = bridge.authenticate('Bearer definitely-wrong-token', 'terminal.exec')
  assert.equal(invalidAuth.ok, false)
  if (!invalidAuth.ok) assert.equal(invalidAuth.status, 401)

  // Valid token + matching scope -> ok
  const okTerm = bridge.authenticate(`Bearer ${issuedTerm.token}`, 'terminal.exec')
  assert.equal(okTerm.ok, true)
  if (okTerm.ok) {
    assert.equal(okTerm.binding.tokenId, issuedTerm.binding.tokenId)
    assert.equal(okTerm.binding.sessionId, 'sess-1')
  }

  // Valid token + wrong scope -> 403
  const wrongScope = bridge.authenticate(`Bearer ${issuedTerm.token}`, 'search.code')
  assert.equal(wrongScope.ok, false)
  if (!wrongScope.ok) assert.equal(wrongScope.status, 403)

  // Individual revoke
  assert.equal(bridge.revokeToken(issuedTerm.token), true)
  assert.equal(bridge.revokeToken(issuedTerm.token), false)
  const afterSingleRevoke = bridge.authenticate(`Bearer ${issuedTerm.token}`, 'terminal.exec')
  assert.equal(afterSingleRevoke.ok, false)
  if (!afterSingleRevoke.ok) assert.equal(afterSingleRevoke.status, 401)

  // Session revoke leaves other sessions untouched
  assert.equal(bridge.revokeSessionTokens('sess-1'), 1)
  assert.equal(bridge.activeTokenCount, 1)
  const revokedSessAuth = bridge.authenticate(`Bearer ${issuedBoth.token}`, 'search.code')
  assert.equal(revokedSessAuth.ok, false)
  if (!revokedSessAuth.ok) assert.equal(revokedSessAuth.status, 401)

  const intactOtherSess = bridge.authenticate(`Bearer ${issuedOtherSess.token}`, 'search.code')
  assert.equal(intactOtherSess.ok, true)
})

test('InternalCapabilityBridge: loopback, method, path, body size cap, and prototype-pollution enforcement', async (t) => {
  const receivedCalls: Array<{
    readonly sessionId: string
    readonly cwd: string
    readonly tool: string
    readonly arguments: Record<string, unknown>
    readonly meta?: Record<string, unknown>
  }> = []

  const terminalHandler: InternalTerminalCapabilityHandler = {
    async callTool(input) {
      receivedCalls.push(input)
      return { result: { ok: true, echoed: input.arguments } }
    },
  }
  const searchHandler: InternalSearchCapabilityHandler = {
    async callTool(input) {
      receivedCalls.push(input)
      return { result: { files: ['src/index.ts'] } }
    },
  }

  const bridge = new InternalCapabilityBridge({
    terminalHandler,
    searchHandler,
  })
  t.after(async () => {
    await bridge.dispose()
  })

  const { token } = bridge.issueToken({
    sessionId: 'sess-bound',
    driverId: 'agy',
    cwd: '/trusted/cwd',
    allowedCapabilities: ['terminal.exec', 'search.code'],
  })

  // Loopback helper assertions
  assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true)
  assert.equal(isLoopbackRemoteAddress('::1'), true)
  assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackRemoteAddress('::FFFF:127.0.0.1'), true)
  assert.equal(isLoopbackRemoteAddress('192.168.1.10'), false)
  assert.equal(isLoopbackRemoteAddress('::ffff:192.168.1.10'), false)
  assert.equal(isLoopbackRemoteAddress(undefined), false)

  // Non-loopback remoteAddress -> 403
  {
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        remoteAddress: '192.168.1.22',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ tool: 'run_command', arguments: { command: 'ls' } }),
      }),
      cap.res,
    )
    assert.equal(cap.status(), 403)
  }

  // Non-POST method -> 405
  {
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        method: 'GET',
        remoteAddress: '127.0.0.1',
        headers: { authorization: `Bearer ${token}` },
      }),
      cap.res,
    )
    assert.equal(cap.status(), 405)
    assert.equal(cap.headers().allow, 'POST')
  }

  // Unknown path / traversal -> 404
  for (const badUrl of [
    `${INTERNAL_CAPABILITIES_BASE_PATH}/unknown`,
    `${INTERNAL_CAPABILITIES_BASE_PATH}`,
    `${INTERNAL_CAPABILITIES_BASE_PATH}/terminal/call/extra`,
    `${INTERNAL_CAPABILITIES_BASE_PATH}/terminal/../search/call`,
  ]) {
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        url: badUrl,
        remoteAddress: '127.0.0.1',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ tool: 'run_command', arguments: {} }),
      }),
      cap.res,
    )
    assert.equal(cap.status(), 404, `Expected 404 for ${badUrl}`)
  }

  // Oversized body (> 256 KiB) -> 413
  {
    const oversized = JSON.stringify({
      tool: 'run_command',
      arguments: { command: 'x'.repeat(260 * 1024) },
    })
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        remoteAddress: '::1',
        headers: { authorization: `Bearer ${token}` },
        body: oversized,
      }),
      cap.res,
    )
    assert.equal(cap.status(), 413)
  }

  // Invalid JSON & bad arguments -> 400
  for (const badBody of [
    '{not-json',
    '[]',
    JSON.stringify({ tool: '', arguments: {} }),
    JSON.stringify({ tool: 'run_command', arguments: ['not', 'an', 'object'] }),
    JSON.stringify({ tool: 'run_command', arguments: null }),
    JSON.stringify({ tool: 'run_command', arguments: {}, meta: 'bad' }),
  ]) {
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        remoteAddress: '::ffff:127.0.0.1',
        headers: { authorization: `Bearer ${token}` },
        body: badBody,
      }),
      cap.res,
    )
    assert.equal(cap.status(), 400, `Expected 400 for body=${badBody}`)
  }

  // Prefix-stripped subpath + trailing slash + prototype pollution sanitization + spoofed sessionId/cwd ignored
  {
    const rawPollutedJson =
      '{"tool":"run_command","sessionId":"evil-sess","cwd":"/etc","arguments":{"command":"echo ok","__proto__":{"polluted":true},"constructor":{"prototype":{"evil":1}},"nested":{"prototype":"drop","keep":42},"items":[{"__proto__":{"bad":2},"safe":"yes"}]},"meta":{"__proto__":{"metaBad":1},"traceId":"t-1"}}'
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        url: '/terminal/call/',
        remoteAddress: '127.0.0.1',
        headers: { authorization: `Bearer ${token}` },
        body: rawPollutedJson,
      }),
      cap.res,
    )
    assert.equal(cap.status(), 200)
    assert.equal(receivedCalls.length, 1)
    const call = receivedCalls[0]!
    assert.equal(call.sessionId, 'sess-bound')
    assert.equal(call.cwd, '/trusted/cwd')
    assert.equal(call.tool, 'run_command')
    assert.equal(Object.prototype.hasOwnProperty.call(call.arguments, '__proto__'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(call.arguments, 'constructor'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(call.arguments, 'prototype'), false)
    assert.deepEqual(call.arguments, {
      command: 'echo ok',
      nested: { keep: 42 },
      items: [{ safe: 'yes' }],
    })
    assert.deepEqual(call.meta, { traceId: 't-1' })
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
    assert.equal(({} as Record<string, unknown>).evil, undefined)
  }

  // Direct helper sanitization check
  const directSanitized = sanitizeCapabilityJsonObject(
    JSON.parse('{"a":1,"__proto__":{"x":2},"constructor":{"y":3},"prototype":{"z":4}}') as Record<
      string,
      unknown
    >,
  )
  assert.deepEqual(directSanitized, { a: 1 })
  assert.equal(Object.prototype.hasOwnProperty.call(directSanitized, '__proto__'), false)
})

test('InternalCapabilityBridge: fallback loopback server spin-up vs preferred loopback origin & MCP config security', async (t) => {
  assert.equal(isHttpLoopbackOrigin('http://127.0.0.1:4310'), 'http://127.0.0.1:4310')
  assert.equal(isHttpLoopbackOrigin('http://[::1]:4310'), 'http://[::1]:4310')
  assert.equal(isHttpLoopbackOrigin('http://localhost:4310'), 'http://localhost:4310')
  assert.equal(isHttpLoopbackOrigin('https://127.0.0.1:4310'), undefined)
  assert.equal(isHttpLoopbackOrigin('http://192.168.1.5:4310'), undefined)
  assert.equal(isHttpLoopbackOrigin('http://127.0.0.1'), undefined)

  const bridge = new InternalCapabilityBridge({
    searchHandler: {
      async callTool() {
        return { result: { files: ['a.ts'] } }
      },
    },
  })
  t.after(async () => {
    await bridge.dispose()
  })

  // Reuses plain HTTP loopback origins directly
  assert.equal(
    await bridge.ensureLoopbackBaseUrl('http://127.0.0.1:4310'),
    `http://127.0.0.1:4310${INTERNAL_CAPABILITIES_BASE_PATH}`,
  )
  assert.equal(
    await bridge.ensureLoopbackBaseUrl('http://[::1]:4310'),
    `http://[::1]:4310${INTERNAL_CAPABILITIES_BASE_PATH}`,
  )
  assert.equal(
    await bridge.ensureLoopbackBaseUrl('http://localhost:4310'),
    `http://localhost:4310${INTERNAL_CAPABILITIES_BASE_PATH}`,
  )

  // Spins up fallback 127.0.0.1:0 server for HTTPS or non-loopback origins
  const [urlA, urlB] = await Promise.all([
    bridge.ensureLoopbackBaseUrl('https://127.0.0.1:4310'),
    bridge.ensureLoopbackBaseUrl('http://192.168.1.5:4310'),
  ])
  assert.equal(urlA, urlB)
  assert.match(urlA, /^http:\/\/127\.0\.0\.1:\d+\/api\/metis\/internal\/capabilities$/)

  const { token } = bridge.issueToken({
    sessionId: 'sess-cfg',
    driverId: 'agy',
    cwd: '/repo',
    allowedCapabilities: ['terminal.exec', 'search.code'],
  })

  // Verify real HTTP call against fallback server succeeds & oversized body returns 413
  const okRes = await fetch(`${urlA}/search/call`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ tool: 'search_files', arguments: { pattern: '*.ts' } }),
  })
  assert.equal(okRes.status, 200)
  const okJson = (await okRes.json()) as Record<string, unknown>
  assert.equal(okJson.ok, true)
  assert.deepEqual(okJson.result, { files: ['a.ts'] })

  const bigRes = await fetch(`${urlA}/search/call`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ tool: 'search_files', arguments: { pattern: 'a'.repeat(270 * 1024) } }),
  })
  assert.equal(bigRes.status, 413)

  // buildCapabilityMcpServerConfig puts token ONLY in env, NEVER in args
  const shimPath = resolveCapabilityMcpShimEntrypoint()
  assert.equal(existsSync(shimPath), true)

  const cfg = buildCapabilityMcpServerConfig({
    server: 'metis-terminal',
    baseUrl: urlA,
    token,
  })
  assert.equal(cfg.name, 'metis-terminal')
  assert.equal(cfg.command, process.execPath)
  assert.deepEqual(cfg.args, [shimPath, '--server', 'metis-terminal'])
  assert.equal(cfg.env.METIS_CAPABILITY_URL, urlA)
  assert.equal(cfg.env.METIS_CAPABILITY_TOKEN, token)
  for (const arg of cfg.args) {
    assert.equal(arg.includes(token), false, 'Bearer token must NEVER appear in argv')
  }
})

test('metis-capability-mcp-shim: strict schema byte budgets, RE2 safety, and UTF-8 safe output truncation', () => {
  const terminalTools = getCapabilityMcpTools('metis-terminal')
  const searchTools = getCapabilityMcpTools('metis-search')

  assert.deepEqual(
    terminalTools.map((tool) => tool.name),
    ['run_command', 'task_output', 'task_list', 'task_control'],
  )
  assert.deepEqual(
    searchTools.map((tool) => tool.name),
    ['search_files', 'search_content'],
  )

  const terminalBytes = getCapabilityMcpToolsByteSize('metis-terminal')
  const searchBytes = getCapabilityMcpToolsByteSize('metis-search')
  assert.ok(
    terminalBytes <= MAX_TERMINAL_TOOLS_SCHEMA_BYTES,
    `metis-terminal schema (${terminalBytes} B) exceeded ${MAX_TERMINAL_TOOLS_SCHEMA_BYTES} B budget`,
  )
  assert.ok(
    searchBytes <= MAX_SEARCH_TOOLS_SCHEMA_BYTES,
    `metis-search schema (${searchBytes} B) exceeded ${MAX_SEARCH_TOOLS_SCHEMA_BYTES} B budget`,
  )

  // Verify no regex `pattern` keywords exist in inputSchema (RE2-safe by construction)
  for (const tool of [...terminalTools, ...searchTools]) {
    for (const propSchema of Object.values(tool.inputSchema.properties)) {
      assert.equal('pattern' in propSchema, false, `Unexpected regex pattern in ${tool.name}`)
    }
  }

  // UTF-8 safe truncation strictly caps below 9,200 B without breaking surrogate pairs
  const hugeEmoji = '🚀中文测试'.repeat(2_000)
  const truncated = formatCapabilityToolOutput(hugeEmoji)
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= MAX_CAPABILITY_TOOL_OUTPUT_BYTES)
  assert.ok(truncated.endsWith('\n...[truncated]'))
  // Ensure no lone UTF-16 surrogates remain
  for (let i = 0; i < truncated.length; i += 1) {
    const code = truncated.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = truncated.charCodeAt(i + 1)
      assert.ok(next >= 0xdc00 && next <= 0xdfff, 'Broken high surrogate after UTF-8 truncation')
      i += 1
    }
  }
})

test('E2E child-process stdio MCP shim: metis-terminal and metis-search full lifecycle, policy denial, and token revocation', async (t) => {
  const terminalCalls: Array<{
    readonly sessionId: string
    readonly cwd: string
    readonly tool: string
    readonly arguments: Record<string, unknown>
    readonly meta?: Record<string, unknown>
  }> = []
  const searchCalls: Array<{
    readonly sessionId: string
    readonly cwd: string
    readonly tool: string
    readonly arguments: Record<string, unknown>
    readonly meta?: Record<string, unknown>
  }> = []
  const authRequests: CapabilityAuthorizationRequest[] = []

  let denyCommandsMatching: string | undefined

  const bridge = new InternalCapabilityBridge({
    terminalHandler: {
      async callTool(input) {
        terminalCalls.push(input)
        if (input.tool === 'run_command' && input.arguments.command === 'emit_huge') {
          return { result: { stdout: 'A'.repeat(20_000), exit_code: 0 } }
        }
        return {
          result: {
            task_id: 'term-1',
            status: 'completed',
            exit_code: 0,
            stdout: `ran ${String(input.arguments.command ?? input.tool)} in ${input.cwd}`,
          },
        }
      },
    },
    searchHandler: {
      async callTool(input) {
        searchCalls.push(input)
        return {
          result: {
            matches: [
              {
                path: `${input.cwd}/src/app.ts`,
                line: 12,
                text: `match for ${String(input.arguments.query ?? input.arguments.pattern)}`,
              },
            ],
            truncated: false,
          },
        }
      },
    },
    authorizeToolCall: async (req) => {
      authRequests.push(req)
      if (
        denyCommandsMatching &&
        req.server === 'metis-terminal' &&
        req.tool === 'run_command' &&
        String(req.arguments.command ?? '').includes(denyCommandsMatching)
      ) {
        return { allowed: false, reason: 'Blocked dangerous command by Metis policy' }
      }
      return { allowed: true }
    },
  })
  t.after(async () => {
    await bridge.dispose()
  })

  const baseUrl = await bridge.ensureLoopbackBaseUrl()
  const termIssued = bridge.issueToken({
    sessionId: 'sess-e2e-1',
    driverId: 'agy',
    cwd: '/repo/project-a',
    allowedCapabilities: ['terminal.exec'],
  })
  const searchIssued = bridge.issueToken({
    sessionId: 'sess-e2e-1',
    driverId: 'agy',
    cwd: '/repo/project-a',
    allowedCapabilities: ['search.code'],
  })

  // 1. Spawn real child process for metis-terminal
  const termConfig = buildCapabilityMcpServerConfig({
    server: 'metis-terminal',
    baseUrl,
    token: termIssued.token,
  })
  const termClient = spawnCapabilityShimClient(termConfig)

  const termInit = await termClient.request('initialize', { protocolVersion: '2025-03-26' })
  assert.deepEqual(termInit.result, {
    protocolVersion: '2025-03-26',
    capabilities: { tools: {} },
    serverInfo: { name: 'metis-terminal', version: '1.0.0' },
  })

  // Notification produces no response; verify ping succeeds cleanly right after
  termClient.notify('notifications/initialized')
  const pingRes = await termClient.request('ping')
  assert.deepEqual(pingRes.result, {})

  // server/discover MUST return JSON-RPC -32601
  const discoverRes = await termClient.request('server/discover')
  assert.equal((discoverRes.error as Record<string, unknown>)?.code, -32601)

  // Malformed JSON line returns -32700 and does NOT crash the child process
  termClient.sendRaw('{broken json')
  const parseErr = await termClient.waitForAnyResponse()
  assert.equal((parseErr.error as Record<string, unknown>)?.code, -32700)

  // tools/list returns compact terminal schema
  const termList = await termClient.request('tools/list')
  const listedTermTools = (termList.result as { tools: unknown[] }).tools
  assert.equal(listedTermTools.length, 4)
  assert.ok(Buffer.byteLength(JSON.stringify(listedTermTools), 'utf8') <= MAX_TERMINAL_TOOLS_SCHEMA_BYTES)

  // tools/call with spoofed sessionId/cwd uses ONLY token binding values
  const runCall = await termClient.request('tools/call', {
    name: 'run_command',
    arguments: { command: 'pnpm test', sessionId: 'spoofed', cwd: '/evil' },
    _meta: { requestId: 'req-1' },
  })
  const runResult = runCall.result as { content: Array<{ type: string; text: string }>; isError: boolean }
  assert.equal(runResult.isError, false)
  assert.equal(terminalCalls.length, 1)
  assert.equal(terminalCalls[0]?.sessionId, 'sess-e2e-1')
  assert.equal(terminalCalls[0]?.cwd, '/repo/project-a')
  assert.equal(terminalCalls[0]?.tool, 'run_command')
  assert.deepEqual(terminalCalls[0]?.meta, { requestId: 'req-1' })
  assert.ok(runResult.content[0]!.text.includes('ran pnpm test in /repo/project-a'))

  // Huge output capped <= 9,200 UTF-8 bytes
  const hugeCall = await termClient.request('tools/call', {
    name: 'run_command',
    arguments: { command: 'emit_huge' },
  })
  const hugeResult = hugeCall.result as { content: Array<{ type: string; text: string }>; isError: boolean }
  assert.equal(hugeResult.isError, false)
  assert.ok(Buffer.byteLength(hugeResult.content[0]!.text, 'utf8') <= MAX_CAPABILITY_TOOL_OUTPUT_BYTES)

  // Policy denial returns MCP isError: true without crashing the shim
  denyCommandsMatching = 'rm -rf'
  const deniedCall = await termClient.request('tools/call', {
    name: 'run_command',
    arguments: { command: 'rm -rf /tmp/foo' },
  })
  const deniedResult = deniedCall.result as { content: Array<{ type: string; text: string }>; isError: boolean }
  assert.equal(deniedResult.isError, true)
  assert.ok(deniedResult.content[0]!.text.includes('Blocked dangerous command by Metis policy'))
  assert.equal(terminalCalls.length, 2, 'Denied tool call must NOT invoke capability handler')

  // 2. Spawn real child process for metis-search
  const searchConfig = buildCapabilityMcpServerConfig({
    server: 'metis-search',
    baseUrl,
    token: searchIssued.token,
  })
  const searchClient = spawnCapabilityShimClient(searchConfig)

  const searchInit = await searchClient.request('initialize')
  assert.deepEqual(searchInit.result, {
    protocolVersion: '2024-11-05',
    capabilities: { tools: {} },
    serverInfo: { name: 'metis-search', version: '1.0.0' },
  })
  searchClient.notify('notifications/initialized')

  const searchDiscover = await searchClient.request('server/discover')
  assert.equal((searchDiscover.error as Record<string, unknown>)?.code, -32601)

  const searchList = await searchClient.request('tools/list')
  const listedSearchTools = (searchList.result as { tools: unknown[] }).tools
  assert.equal(listedSearchTools.length, 2)
  assert.ok(Buffer.byteLength(JSON.stringify(listedSearchTools), 'utf8') <= MAX_SEARCH_TOOLS_SCHEMA_BYTES)

  const searchCall = await searchClient.request('tools/call', {
    name: 'search_content',
    arguments: { query: 'InternalCapabilityBridge', path: 'src' },
  })
  const searchResult = searchCall.result as { content: Array<{ type: string; text: string }>; isError: boolean }
  assert.equal(searchResult.isError, false)
  assert.equal(searchCalls.length, 1)
  assert.equal(searchCalls[0]?.sessionId, 'sess-e2e-1')
  assert.equal(searchCalls[0]?.cwd, '/repo/project-a')
  assert.ok(searchResult.content[0]!.text.includes('/repo/project-a/src/app.ts'))

  // 3. Post-revocation tools/call MUST be rejected with MCP isError: true for both shims
  assert.equal(bridge.revokeSessionTokens('sess-e2e-1'), 2)

  const postRevokeTerm = await termClient.request('tools/call', {
    name: 'task_list',
    arguments: { include_completed: true },
  })
  const postRevokeTermResult = postRevokeTerm.result as {
    content: Array<{ type: string; text: string }>
    isError: boolean
  }
  assert.equal(postRevokeTermResult.isError, true)
  assert.match(postRevokeTermResult.content[0]!.text, /revoked|invalid/i)

  const postRevokeSearch = await searchClient.request('tools/call', {
    name: 'search_files',
    arguments: { pattern: '*.ts' },
  })
  const postRevokeSearchResult = postRevokeSearch.result as {
    content: Array<{ type: string; text: string }>
    isError: boolean
  }
  assert.equal(postRevokeSearchResult.isError, true)
  assert.match(postRevokeSearchResult.content[0]!.text, /revoked|invalid/i)

  // Both child shims exit cleanly on stdin EOF
  const termExit = await termClient.close()
  const searchExit = await searchClient.close()
  assert.equal(termExit.code, 0, `metis-terminal shim exited ${String(termExit.code)}: ${termExit.stderr}`)
  assert.equal(searchExit.code, 0, `metis-search shim exited ${String(searchExit.code)}: ${searchExit.stderr}`)
  assert.ok(authRequests.length >= 4)
})

test('M1: InternalCapabilityBridge rejects x-forwarded-for, forwarded, and x-real-ip headers with 403 Forbidden', async (t) => {
  const bridge = new InternalCapabilityBridge({
    terminalHandler: {
      async callTool() {
        return { result: { ok: true } }
      },
    },
  })
  t.after(async () => {
    await bridge.dispose()
  })

  const { token } = bridge.issueToken({
    sessionId: 'sess-fwd',
    driverId: 'agy',
    cwd: '/workspace',
    allowedCapabilities: ['terminal.exec'],
  })

  for (const headerPair of [
    { 'x-forwarded-for': '203.0.113.10' },
    { 'X-Forwarded-For': '127.0.0.1' },
    { forwarded: 'for=203.0.113.10' },
    { 'x-real-ip': '10.0.0.5' },
  ] as const) {
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: {
          authorization: `Bearer ${token}`,
          ...headerPair,
        },
        body: JSON.stringify({ tool: 'task_list', arguments: {} }),
      }),
      cap.res,
    )
    assert.equal(cap.status(), 403, `Expected 403 for headers ${JSON.stringify(headerPair)}`)
    assert.match(String(cap.bodyJson().error ?? ''), /forwarded|proxied/i)
  }

  // Real dedicated ephemeral 127.0.0.1:0 loopback server rejects x-forwarded-for / forwarded
  const baseUrl = await bridge.ensureLoopbackBaseUrl()
  for (const [hdr, val] of [
    ['x-forwarded-for', '198.51.100.7'],
    ['forwarded', 'for=198.51.100.7'],
    ['x-real-ip', '198.51.100.7'],
  ] as const) {
    const res = await fetch(`${baseUrl}/terminal/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        [hdr]: val,
      },
      body: JSON.stringify({ tool: 'task_list', arguments: {} }),
    })
    assert.equal(res.status, 403, `Expected HTTP 403 for ${hdr}`)
  }
})

test('C1: approval tickets require concrete argsDigest, enforce ask vs ask_strict levels, and clear via clearApprovalTickets', async (t) => {
  const bridge = new InternalCapabilityBridge()
  t.after(async () => {
    await bridge.dispose()
  })

  const digest = computeCapabilityArgsDigest({ command: 'git push --force origin main' })

  // Empty argsDigest is ignored (no wildcard ticket)
  bridge.recordApprovalTicket({
    sessionId: 's-lvl',
    server: 'metis-terminal',
    tool: 'run_command',
    argsDigest: '',
    approvedLevel: 'ask_strict',
  })
  assert.equal(
    bridge.consumeApprovalTicket({
      sessionId: 's-lvl',
      server: 'metis-terminal',
      tool: 'run_command',
      argsDigest: digest,
      requiredLevel: 'ask',
    }),
    false,
  )

  // 'ask' ticket MUST NOT satisfy 'ask_strict'
  bridge.recordApprovalTicket({
    sessionId: 's-lvl',
    server: 'metis-terminal',
    tool: 'run_command',
    argsDigest: digest,
    approvedLevel: 'ask',
  })
  assert.equal(
    bridge.consumeApprovalTicket({
      sessionId: 's-lvl',
      server: 'metis-terminal',
      tool: 'run_command',
      argsDigest: digest,
      requiredLevel: 'ask_strict',
    }),
    false,
  )
  // Still consumable for 'ask'
  assert.equal(
    bridge.consumeApprovalTicket({
      sessionId: 's-lvl',
      server: 'metis-terminal',
      tool: 'run_command',
      argsDigest: digest,
      requiredLevel: 'ask',
    }),
    true,
  )
  // Single-use: second consume fails
  assert.equal(
    bridge.consumeApprovalTicket({
      sessionId: 's-lvl',
      server: 'metis-terminal',
      tool: 'run_command',
      argsDigest: digest,
      requiredLevel: 'ask',
    }),
    false,
  )

  // 'ask_strict' ticket satisfies 'ask_strict' (and can also satisfy 'ask')
  bridge.recordApprovalTicket({
    sessionId: 's-lvl',
    server: 'metis-terminal',
    tool: 'run_command',
    argsDigest: digest,
    approvedLevel: 'ask_strict',
  })
  assert.equal(
    bridge.consumeApprovalTicket({
      sessionId: 's-lvl',
      server: 'metis-terminal',
      tool: 'run_command',
      argsDigest: digest,
      requiredLevel: 'ask_strict',
    }),
    true,
  )

  // clearApprovalTickets clears unused tickets for that session only
  bridge.recordApprovalTicket({
    sessionId: 's-a',
    server: 'metis-terminal',
    tool: 'run_command',
    argsDigest: digest,
    approvedLevel: 'ask',
  })
  bridge.recordApprovalTicket({
    sessionId: 's-b',
    server: 'metis-terminal',
    tool: 'run_command',
    argsDigest: digest,
    approvedLevel: 'ask',
  })
  bridge.clearApprovalTickets('s-a')
  assert.equal(
    bridge.consumeApprovalTicket({
      sessionId: 's-a',
      server: 'metis-terminal',
      tool: 'run_command',
      argsDigest: digest,
      requiredLevel: 'ask',
    }),
    false,
  )
  assert.equal(
    bridge.consumeApprovalTicket({
      sessionId: 's-b',
      server: 'metis-terminal',
      tool: 'run_command',
      argsDigest: digest,
      requiredLevel: 'ask',
    }),
    true,
  )
})

test('C3: InternalCapabilityBridge authorizer & terminal handler block symlink cwd escape, expand ~, and reject NUL bytes', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'metis-bridge-c3-'))
  const metisHome = join(rootDir, 'metis-home')
  const workspaceDir = join(rootDir, 'workspace')
  const outsideDir = join(rootDir, 'outside-secret')
  const fakeHome = join(rootDir, 'fake-home')
  const homeSub = join(fakeHome, 'outside-home-sub')
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  mkdirSync(homeSub, { recursive: true })
  symlinkSync(outsideDir, join(workspaceDir, 'escape-link'))

  const roleRegistry = new MetisRoleRegistry({
    rolesDir: join(metisHome, 'roles'),
    hostConfigDir: join(metisHome, 'host'),
  })
  const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
    metisHome,
    roleRegistry,
    homeDir: fakeHome,
  })
  const terminalService = new MetisTerminalService({
    metisHome,
    resourceOverrides: { isolationMode: 'off' },
  })
  const handler = createInternalTerminalCapabilityHandler(terminalService, {
    homeDir: fakeHome,
  })
  const bridge = new InternalCapabilityBridge({
    terminalHandler: handler,
  })
  bridge.setAuthorizeToolCall(
    createInternalCapabilityAuthorizer({
      bridge,
      sessionPolicyRegistry,
      roleRegistry,
      homeDir: fakeHome,
    }),
  )
  t.after(async () => {
    await bridge.dispose()
    await terminalService.dispose()
    safeRemoveTree(rootDir)
  })

  sessionPolicyRegistry.bindSessionRole('sess-c3', {
    roleId: 'default',
    cwd: workspaceDir,
  })
  const { token } = bridge.issueToken({
    sessionId: 'sess-c3',
    driverId: 'agy',
    cwd: workspaceDir,
    allowedCapabilities: ['terminal.exec'],
  })

  // 1. Symlink inside workspace pointing outside is rejected by authorizer (HTTP 403) even with a ticket
  const escapeArgs = { command: 'echo hi', cwd: 'escape-link' }
  bridge.recordApprovalTicket({
    sessionId: 'sess-c3',
    server: 'metis-terminal',
    tool: 'run_command',
    argsDigest: computeCapabilityArgsDigest(escapeArgs),
    approvedLevel: 'ask_strict',
  })
  {
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ tool: 'run_command', arguments: escapeArgs }),
      }),
      cap.res,
    )
    assert.equal(cap.status(), 403)
    assert.match(String(cap.bodyJson().error ?? ''), /escapes workspace/i)
  }

  // 2. Direct terminal handler also blocks symlink escape fail-closed
  const directEscape = await handler.callTool({
    sessionId: 'sess-c3',
    cwd: workspaceDir,
    tool: 'run_command',
    arguments: escapeArgs,
  })
  assert.equal(directEscape.isError, true)
  assert.match(String((directEscape.result as { error?: string }).error ?? ''), /escapes workspace/i)

  // 3. Tilde expansion `~/outside-home-sub` resolves to fakeHome (outside workspace) and is rejected
  const tildeArgs = { command: 'echo hi', cwd: '~/outside-home-sub' }
  {
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ tool: 'run_command', arguments: tildeArgs }),
      }),
      cap.res,
    )
    assert.equal(cap.status(), 403)
  }
  const directTilde = await handler.callTool({
    sessionId: 'sess-c3',
    cwd: workspaceDir,
    tool: 'run_command',
    arguments: tildeArgs,
  })
  assert.equal(directTilde.isError, true)

  // 4. NUL bytes in args.cwd and args.command rejected immediately by both authorizer and handler
  for (const nulArgs of [
    { command: 'echo hi\0bad' },
    { command: 'echo hi', cwd: 'sub\0dir' },
  ]) {
    const cap = createMockResponse()
    await bridge.handleNodeRequest(
      createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ tool: 'run_command', arguments: nulArgs }),
      }),
      cap.res,
    )
    assert.equal(cap.status(), 403)
    assert.match(String(cap.bodyJson().error ?? ''), /NUL/i)

    const directNul = await handler.callTool({
      sessionId: 'sess-c3',
      cwd: workspaceDir,
      tool: 'run_command',
      arguments: nulArgs,
    })
    assert.equal(directNul.isError, true)
    assert.equal((directNul.result as { code?: string }).code, 'INVALID_INPUT')
  }
})

test('Phase 2C: schema byte budgets for all 4 capability MCP servers and real stdio E2E for metis-agents & metis-config', async (t) => {
  const termBytes = getCapabilityMcpToolsByteSize('metis-terminal')
  const searchBytes = getCapabilityMcpToolsByteSize('metis-search')
  const agentsBytes = getCapabilityMcpToolsByteSize('metis-agents')
  const configBytes = getCapabilityMcpToolsByteSize('metis-config')

  assert.ok(termBytes <= MAX_TERMINAL_TOOLS_SCHEMA_BYTES, `metis-terminal ${termBytes}B > ${MAX_TERMINAL_TOOLS_SCHEMA_BYTES}B`)
  assert.ok(searchBytes <= MAX_SEARCH_TOOLS_SCHEMA_BYTES, `metis-search ${searchBytes}B > ${MAX_SEARCH_TOOLS_SCHEMA_BYTES}B`)
  assert.equal(agentsBytes, 1_905, `expected metis-agents schema with work_id to be exactly 1905 B, got ${agentsBytes}B`)
  assert.ok(agentsBytes <= MAX_AGENTS_TOOLS_SCHEMA_BYTES, `metis-agents ${agentsBytes}B > ${MAX_AGENTS_TOOLS_SCHEMA_BYTES}B`)
  assert.ok(configBytes <= MAX_CONFIG_TOOLS_SCHEMA_BYTES, `metis-config ${configBytes}B > ${MAX_CONFIG_TOOLS_SCHEMA_BYTES}B`)
  // All 4 capability servers + metis-work (~2,200 B) stay far under AGY's 12,288 B cap
  assert.ok(termBytes + searchBytes + agentsBytes + configBytes + 2_200 < 12_288)
  const agentsTools = getCapabilityMcpTools('metis-agents')
  assert.deepEqual(
    agentsTools.map((tool) => tool.name),
    ['agent_spawn', 'agent_send', 'agent_status', 'agent_cancel'],
  )
  const spawnProps = (agentsTools[0]!.inputSchema as { properties?: Record<string, unknown> }).properties
  assert.ok(spawnProps && 'work_id' in spawnProps, 'agent_spawn MCP schema must expose optional work_id')
  assert.deepEqual(
    getCapabilityMcpTools('metis-config').map((tool) => tool.name),
    ['config_read', 'config_propose'],
  )

  const rootDir = mkdtempSync(join(tmpdir(), 'metis-bridge-p2c-stdio-'))
  const metisHome = join(rootDir, 'metis-home')
  const workspaceDir = join(rootDir, 'workspace')
  mkdirSync(workspaceDir, { recursive: true })

  const roleRegistry = new MetisRoleRegistry({
    rolesDir: join(metisHome, 'roles'),
    hostConfigDir: join(metisHome, 'host'),
  })
  const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
    metisHome,
    roleRegistry,
    metisDelegationEnabled: true,
  })
  const envSettingsStore = new EnvSettingsStore({ metisHome })
  const projectEnvResolver = new ProjectEnvResolver({
    envSettingsStore,
    probeDirenvBinary: async () => ({ available: false }),
  })
  let configMutatedCount = 0
  const bridge = new InternalCapabilityBridge()
  const configService = new MetisConfigService({
    roleRegistry,
    envSettingsStore,
    projectEnvResolver,
    onConfigMutated: () => {
      configMutatedCount += 1
      bridge.clearAllApprovalTickets()
    },
  })

  const agentCalls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> = []
  bridge.setAgentsHandler(
    createInternalAgentsCapabilityHandler({
      callTool: async (_ctx, tool, args) => {
        agentCalls.push({ tool, args })
        if (tool === 'agent_status') {
          return { result: { children: [], total: 0, truncated: false } }
        }
        return { result: { child_session_id: 'child-1', status: 'running', role: args.role } }
      },
    } as never),
  )
  bridge.setConfigHandler(createInternalConfigCapabilityHandler(configService))
  bridge.setAuthorizeToolCall(
    createInternalCapabilityAuthorizer({
      bridge,
      sessionPolicyRegistry,
      roleRegistry,
    }),
  )

  t.after(async () => {
    await bridge.dispose()
    projectEnvResolver.dispose()
    safeRemoveTree(rootDir)
  })

  sessionPolicyRegistry.bindSessionRole('sess-p2c', { roleId: 'default', cwd: workspaceDir })
  const baseUrl = await bridge.ensureLoopbackBaseUrl()
  const { token } = bridge.issueToken({
    sessionId: 'sess-p2c',
    driverId: 'agy',
    cwd: workspaceDir,
    allowedCapabilities: ['agents.delegate', 'agents.message', 'metis.config'],
  })

  const shimPath = resolveCapabilityMcpShimEntrypoint()
  assert.equal(existsSync(shimPath), true)

  // 1. Real child-process stdio E2E for metis-agents
  const agentsClient = spawnCapabilityShimClient(
    buildCapabilityMcpServerConfig({ server: 'metis-agents', baseUrl, token, shimPath }),
  )
  try {
    const initRes = await agentsClient.request('initialize', { protocolVersion: '2024-11-05' })
    assert.equal(
      ((initRes.result as { serverInfo?: { name?: string } })?.serverInfo?.name),
      'metis-agents',
    )
    const listRes = await agentsClient.request('tools/list')
    const listedTools = (listRes.result as { tools: Array<{ name: string }> }).tools
    assert.deepEqual(
      listedTools.map((tool) => tool.name),
      ['agent_spawn', 'agent_send', 'agent_status', 'agent_cancel'],
    )

    // agent_status succeeds without ticket for default role
    const statusRes = await agentsClient.request('tools/call', {
      name: 'agent_status',
      arguments: {},
    })
    assert.equal((statusRes.result as { isError?: boolean }).isError, false)

    // agent_spawn fails closed without approval ticket
    const spawnArgs = { role: 'explorer', prompt: 'Inspect docs' }
    const deniedSpawn = await agentsClient.request('tools/call', {
      name: 'agent_spawn',
      arguments: spawnArgs,
    })
    assert.equal((deniedSpawn.result as { isError?: boolean }).isError, true)
    assert.equal(agentCalls.filter((c) => c.tool === 'agent_spawn').length, 0)

    // Record exact-args-digest 'ask' ticket -> succeeds once, then replay rejected
    bridge.recordApprovalTicket({
      sessionId: 'sess-p2c',
      server: 'metis-agents',
      tool: 'agent_spawn',
      argsDigest: computeCapabilityArgsDigest(spawnArgs),
      approvedLevel: 'ask',
    })
    const okSpawn = await agentsClient.request('tools/call', {
      name: 'agent_spawn',
      arguments: spawnArgs,
    })
    assert.equal((okSpawn.result as { isError?: boolean }).isError, false)
    assert.equal(agentCalls.filter((c) => c.tool === 'agent_spawn').length, 1)

    const replaySpawn = await agentsClient.request('tools/call', {
      name: 'agent_spawn',
      arguments: spawnArgs,
    })
    assert.equal((replaySpawn.result as { isError?: boolean }).isError, true)
  } finally {
    const closed = await agentsClient.close()
    assert.equal(closed.code, 0, closed.stderr)
  }

  // 2. Real child-process stdio E2E for metis-config
  const configClient = spawnCapabilityShimClient(
    buildCapabilityMcpServerConfig({ server: 'metis-config', baseUrl, token, shimPath }),
  )
  try {
    const listRes = await configClient.request('tools/list')
    const listedTools = (listRes.result as { tools: Array<{ name: string }> }).tools
    assert.deepEqual(
      listedTools.map((tool) => tool.name),
      ['config_read', 'config_propose'],
    )

    // config_read allowed without ticket
    const readRes = await configClient.request('tools/call', {
      name: 'config_read',
      arguments: { target: 'roles' },
    })
    assert.equal((readRes.result as { isError?: boolean }).isError, false)

    const proposeArgs = {
      target: 'env',
      action: 'upsert',
      data: { direnv: { enabled: false } },
      summary: 'Disable direnv',
    }

    // Fail-closed: rejected without ticket
    const noTicketPropose = await configClient.request('tools/call', {
      name: 'config_propose',
      arguments: proposeArgs,
    })
    assert.equal((noTicketPropose.result as { isError?: boolean }).isError, true)

    // Rejected when ticket only has 'ask' instead of 'ask_strict'
    bridge.recordApprovalTicket({
      sessionId: 'sess-p2c',
      server: 'metis-config',
      tool: 'config_propose',
      argsDigest: computeCapabilityArgsDigest(proposeArgs),
      approvedLevel: 'ask',
    })
    const weakTicketPropose = await configClient.request('tools/call', {
      name: 'config_propose',
      arguments: proposeArgs,
    })
    assert.equal((weakTicketPropose.result as { isError?: boolean }).isError, true)

    // Record 'ask_strict' ticket for proposeArgs, then try modified args -> rejected!
    bridge.recordApprovalTicket({
      sessionId: 'sess-p2c',
      server: 'metis-config',
      tool: 'config_propose',
      argsDigest: computeCapabilityArgsDigest(proposeArgs),
      approvedLevel: 'ask_strict',
    })
    const tamperedPropose = await configClient.request('tools/call', {
      name: 'config_propose',
      arguments: { ...proposeArgs, data: { direnv: { enabled: true } } },
    })
    assert.equal((tamperedPropose.result as { isError?: boolean }).isError, true)

    // Exact matching args + 'ask_strict' ticket succeeds once!
    const okPropose = await configClient.request('tools/call', {
      name: 'config_propose',
      arguments: proposeArgs,
    })
    assert.equal((okPropose.result as { isError?: boolean }).isError, false)
    assert.equal(configMutatedCount, 1)
    assert.equal(envSettingsStore.getSettings().direnv.enabled, false)

    // Single-use: replay is rejected
    const replayPropose = await configClient.request('tools/call', {
      name: 'config_propose',
      arguments: proposeArgs,
    })
    assert.equal((replayPropose.result as { isError?: boolean }).isError, true)
  } finally {
    const closed = await configClient.close()
    assert.equal(closed.code, 0, closed.stderr)
  }
})

test('Phase 1 P1-C: 3-scope metis-work bridge enforcement (work.read/work.signal/work.mutate), extraEnv, and exact shim byte budgets', async (t) => {
  // 1. Unified byte budgets vs @metis/work-core (zero +10 B drift, strict 5-role monotonic ceiling)
  for (const role of ['explorer', 'reviewer', 'worker', 'planner', 'orchestrator', 'execute', 'ask'] as const) {
    assert.equal(
      getCapabilityMcpToolsByteSize('metis-work', role),
      getWorkMcpToolsByteSize(role),
      `metis-work shim byte size must match @metis/work-core for role=${role}`,
    )
    assert.deepStrictEqual(
      getCapabilityMcpTools('metis-work', role),
      getWorkMcpToolDefinitions(role),
    )
  }
  assert.ok(getWorkMcpToolsByteSize('explorer') < getWorkMcpToolsByteSize('reviewer'))
  assert.ok(getWorkMcpToolsByteSize('reviewer') < getWorkMcpToolsByteSize('worker'))
  assert.ok(getWorkMcpToolsByteSize('worker') < getWorkMcpToolsByteSize('planner'))
  assert.ok(getWorkMcpToolsByteSize('planner') <= 1_850)
  assert.ok(getWorkMcpToolsByteSize('orchestrator') <= 2_560)

  // 2. extraEnv attaches METIS_WORK_MCP_ROLE without leaking token in args
  const cfg = buildCapabilityMcpServerConfig({
    server: 'metis-work',
    baseUrl: 'http://127.0.0.1:41234/api/metis/internal/capabilities',
    token: 'tok-work-secret-1',
    extraEnv: { METIS_WORK_MCP_ROLE: 'execute' },
  })
  assert.equal(cfg.name, 'metis-work')
  assert.equal(cfg.env.METIS_WORK_MCP_ROLE, 'execute')
  assert.equal(cfg.env.METIS_CAPABILITY_TOKEN, 'tok-work-secret-1')
  assert.equal(cfg.args.join(' ').includes('tok-work-secret-1'), false)

  // 3. 3-scope enforcement on POST /api/metis/internal/capabilities/work/call
  const calls: Array<{ tool: string; sessionId: string }> = []
  const bridge = new InternalCapabilityBridge({
    workHandler: {
      async callTool(input) {
        calls.push({ tool: input.tool, sessionId: input.sessionId })
        return { result: { ok: true, tool: input.tool } }
      },
    },
  })
  t.after(async () => {
    await bridge.dispose()
  })

  const baseUrl = await bridge.ensureLoopbackBaseUrl()
  const readOnly = bridge.issueToken({
    sessionId: 's-read-only',
    driverId: 'agy',
    cwd: '/tmp/ws',
    allowedCapabilities: ['work.read'],
  })
  const readSignal = bridge.issueToken({
    sessionId: 's-read-signal',
    driverId: 'agy',
    cwd: '/tmp/ws',
    allowedCapabilities: ['work.read', 'work.signal'],
  })
  const full = bridge.issueToken({
    sessionId: 's-full',
    driverId: 'agy',
    cwd: '/tmp/ws',
    allowedCapabilities: ['work.read', 'work.signal', 'work.mutate'],
  })

  const postWork = (token: string, tool: string) =>
    fetch(`${baseUrl}/work/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tool, arguments: { op: 'list' } }),
    })

  // work.read allows work_query & work_recall, denies work_signal & work_mutate
  assert.equal((await postWork(readOnly.token, 'work_query')).status, 200)
  assert.equal((await postWork(readOnly.token, 'work_recall')).status, 200)
  assert.equal((await postWork(readOnly.token, 'work_signal')).status, 403)
  assert.equal((await postWork(readOnly.token, 'work_mutate')).status, 403)

  // work.read + work.signal allows work_signal, still denies work_mutate
  assert.equal((await postWork(readSignal.token, 'work_signal')).status, 200)
  assert.equal((await postWork(readSignal.token, 'work_mutate')).status, 403)

  // full allows all 4 verbs
  assert.equal((await postWork(full.token, 'work_mutate')).status, 200)
  assert.deepEqual(
    calls.map((c) => `${c.sessionId}:${c.tool}`),
    [
      's-read-only:work_query',
      's-read-only:work_recall',
      's-read-signal:work_signal',
      's-full:work_mutate',
    ],
  )
})
