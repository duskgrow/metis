import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_AGY_FIXTURE_PATH,
  KNOWN_BUILTIN_AGY_COMMANDS,
  diffAgyProbeSnapshot,
  extractBuiltInCommandNames,
  extractStructuralProfile,
  formatHookCommand,
  parseAgyHelpFlags,
  parseProbeCliArgs,
  redactProbeSnapshot,
  spawnAcpSession,
} from './probe-agy-acp.mjs'

const agy162Fixture = JSON.parse(readFileSync(DEFAULT_AGY_FIXTURE_PATH, 'utf8'))
const agy1530Fixture = JSON.parse(
  readFileSync(resolve('packages/acp-runtime/test/fixtures/agy-1.5.30.json'), 'utf8'),
)

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

describe('probe-agy-acp helpers', () => {
  it('parses agy-1.6.2.json cleanly through extractStructuralProfile', () => {
    const profile = extractStructuralProfile(agy162Fixture)

    assert.equal(profile.cliVersion, '1.6.2')
    assert.deepEqual(profile.agentInfo.v2, { name: 'Antigravity ACP Server', version: '1.6.2' })
    assert.deepEqual(profile.agentInfo.v1, { name: 'Antigravity ACP Server', version: '1.6.2' })
    assert.deepEqual(profile.protocolVersion, { v2Preferred: 1, v1Preferred: 1 })
    assert.equal(profile.agentCapabilities.v1._meta.antigravity.systemPrompt.append, true)
    assert.equal(profile.agentCapabilities.v1._meta.antigravity.turnUsage, true)
    assert.equal(profile.agentCapabilities.v2.mcpCapabilities.http, true)
    assert.deepEqual(profile.authMethods.v2, [
      { id: 'agent-platform', type: null },
      { id: 'gemini-api-key', type: null },
      { id: 'oauth-personal', type: null },
    ])
    assert.deepEqual(profile.authMethods.v1, [
      { id: 'agent-platform', type: null },
      { id: 'gemini-api-key', type: null },
      { id: 'oauth-personal', type: null },
      { id: 'terminal-login', type: 'terminal' },
    ])
    assert.deepEqual(profile.configOptions, [
      { id: 'mode', category: 'mode', type: 'select' },
      { id: 'model', category: 'model', type: 'select' },
      { id: 'thought_level', category: 'thought_level', type: 'select' },
    ])
    assert.deepEqual(profile.rpcSupport, {
      'auth/status': false,
      'quota/status': false,
      'session/close': true,
      'session/fork': true,
      'session/list': true,
      'session/new': true,
      'session/options': false,
      'session/resume': true,
      'session/rewind': false,
    })
    assert.deepEqual(profile.availableCommandNames, [...KNOWN_BUILTIN_AGY_COMMANDS].sort())
  })

  it('also extracts legacy initializeV2DowngradedResponse fixtures (agy-1.5.30.json)', () => {
    const profile = extractStructuralProfile(agy1530Fixture)
    assert.equal(profile.cliVersion, '1.5.30')
    assert.deepEqual(profile.protocolVersion, { v2Preferred: 1, v1Preferred: 1 })
    assert.equal(profile.authMethods.v2.length, 3)
    assert.equal(profile.authMethods.v1.length, 4)
    assert.equal(profile.availableCommandNames, null)
  })

  it('filters built-in command names and ignores user-installed personal skills', () => {
    const mixedUpdate = {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'compact', description: 'Compact conversation' },
        { name: 'plan', description: 'Plan carefully' },
        { name: 'firecrawl-scrape', description: 'User skill from ~/.agents/skills/' },
        { name: 'my-private-workflow', description: 'Personal skill' },
        { name: 'future-native-cmd', description: 'Marked built-in', source: 'builtin' },
      ],
    }

    assert.deepEqual(extractBuiltInCommandNames(mixedUpdate), [
      'compact',
      'future-native-cmd',
      'plan',
    ])
    assert.deepEqual(extractBuiltInCommandNames(['usage', 'custom-user-skill', 'compact']), [
      'compact',
      'usage',
    ])
  })

  it('reports identical match and ignores personal skills in diffAgyProbeSnapshot', () => {
    const actual = clone(agy162Fixture)
    actual.availableCommandsUpdate.availableCommands.push({
      name: 'personal-local-skill',
      description: 'Should never cause a diff',
    })
    actual.availableCommandNames = [...actual.availableCommandNames, 'personal-local-skill']

    const diff = diffAgyProbeSnapshot(agy162Fixture, actual)
    assert.equal(diff.status, 'match')
    assert.equal(diff.breaking.length, 0)
    assert.equal(diff.additive.length, 0)
    assert.equal(diff.info.length, 0)
  })

  it('classifies additive capability, RPC, authMethod, configOption, and v2 protocol upgrades as additive', () => {
    const actual = clone(agy162Fixture)
    actual.initializeV2Response.protocolVersion = 2
    actual.initializeV1Response.agentCapabilities._meta.antigravity.mcpMaxOutputBytes = true
    actual.initializeV1Response.agentCapabilities.sessionCapabilities.rewind = {}
    actual.initializeV1Response.authMethods.push({ id: 'sso-corp', type: 'browser' })
    actual.sessionNewResponse.configOptions.push({
      id: 'sandbox_mode',
      category: 'sandbox',
      type: 'select',
    })
    actual.rpcSupport['quota/status'] = true
    actual.rpcSupport['session/rewind'] = true

    const diff = diffAgyProbeSnapshot(agy162Fixture, actual)
    assert.equal(diff.status, 'additive')
    assert.equal(diff.breaking.length, 0)
    assert.ok(diff.additive.some((d) => d.path === 'protocolVersion.v2Preferred'))
    assert.ok(
      diff.additive.some(
        (d) => d.path === 'agentCapabilities.v1._meta.antigravity.mcpMaxOutputBytes',
      ),
    )
    assert.ok(diff.additive.some((d) => d.path === 'rpcSupport.quota/status'))
    assert.ok(diff.additive.some((d) => d.path === 'rpcSupport.session/rewind'))
    assert.ok(diff.additive.some((d) => d.path === 'authMethods.v1[sso-corp]'))
    assert.ok(diff.additive.some((d) => d.path === 'configOptions[sandbox_mode]'))
  })

  it('classifies removed capabilities, RPCs, auth methods, config options, and built-in commands as breaking', () => {
    const actual = clone(agy162Fixture)
    delete actual.initializeV1Response.agentCapabilities._meta.antigravity.turnUsage
    actual.initializeV1Response.agentCapabilities.promptCapabilities.image = false
    actual.initializeV1Response.authMethods = actual.initializeV1Response.authMethods.filter(
      (m) => m.id !== 'terminal-login',
    )
    actual.sessionNewResponse.configOptions = actual.sessionNewResponse.configOptions.map((opt) =>
      opt.id === 'thought_level' ? { ...opt, type: 'boolean' } : opt,
    )
    actual.rpcSupport['session/resume'] = false
    actual.availableCommandNames = actual.availableCommandNames.filter((name) => name !== 'compact')

    const diff = diffAgyProbeSnapshot(agy162Fixture, actual)
    assert.equal(diff.status, 'breaking')
    assert.ok(diff.breaking.some((d) => d.path === 'agentCapabilities.v1._meta.antigravity.turnUsage'))
    assert.ok(diff.breaking.some((d) => d.path === 'agentCapabilities.v1.promptCapabilities.image'))
    assert.ok(diff.breaking.some((d) => d.path === 'authMethods.v1[terminal-login]'))
    assert.ok(diff.breaking.some((d) => d.path === 'configOptions[thought_level].type'))
    assert.ok(diff.breaking.some((d) => d.path === 'rpcSupport.session/resume'))
    assert.ok(diff.breaking.some((d) => d.path === 'availableCommandNames[compact]'))
  })

  it('treats version bumps as info drift only (non-breaking without --strict, failing with --strict)', () => {
    const actual = clone(agy162Fixture)
    actual.cliVersion = '1.6.3'
    actual.initializeV2Response.agentInfo.version = '1.6.3'
    actual.initializeV1Response.agentInfo.version = '1.6.3'

    const diff = diffAgyProbeSnapshot(agy162Fixture, actual)
    assert.equal(diff.status, 'info')
    assert.equal(diff.breaking.length, 0)
    assert.equal(diff.additive.length, 0)
    assert.equal(diff.info.length, 3)

    const failsDefault = diff.breaking.length > 0
    const failsStrict = diff.drifts.length > 0
    assert.equal(failsDefault, false)
    assert.equal(failsStrict, true)
  })

  it('redacts real UUIDs, home/temp paths, emails, tokens, and personal skills without mutating input', () => {
    // Construct token shapes dynamically so secret scanners never flag test fixtures.
    const fakeGhToken = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'].join('_')
    const fakeSkToken = ['sk', 'live', '1234567890abcdefghijklmnop'].join('-')
    const fakeGoogleKey = ['AIza', 'SyD1234567890abcdefGHIJKLMN01234567'].join('')
    const fakeOAuth = ['ya29', 'a0AfH6SMBxYz1234567890abcdefghij'].join('.')
    const fakePem = [
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC',
      '-----END ' + 'PRIVATE KEY-----',
    ].join('\n')

    const raw = {
      sessionNewResponse: {
        sessionId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
        secondId: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d',
        repeatedFirstId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
        alreadySynthetic: '00000000-0000-4000-8000-000000000002',
      },
      paths: {
        posix: '/home/alice/projects/secret-repo',
        mac: '/Users/bob/.gemini/antigravity-cli',
        win: 'C:\\Users\\carol\\.metis\\acp-cwd',
        tmp: '/tmp/metis-probe-agy-abc123/empty-cwd',
      },
      account: {
        email: 'developer@example.com',
        note: 'Contact dev.ops+1@company.org with Bearer supersecrettokenvalue1234',
        access_token: 'raw-secret-value',
        gh: fakeGhToken,
        sk: fakeSkToken,
        gkey: fakeGoogleKey,
        oauth: fakeOAuth,
        pem: fakePem,
      },
      availableCommandNames: ['compact', 'my-personal-skill', 'plan'],
      availableCommandsUpdate: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'compact', description: 'Compact now' },
          { name: 'my-personal-skill', description: 'Loaded from /home/alice/.agents/skills' },
        ],
      },
    }
    const before = JSON.stringify(raw)
    const redacted = redactProbeSnapshot(raw, {
      homeDir: '/home/alice',
      tempDir: '/tmp',
    })

    // Input must remain unmutated
    assert.equal(JSON.stringify(raw), before)

    // Deterministic UUID mapping
    assert.equal(redacted.sessionNewResponse.sessionId, '00000000-0000-4000-8000-000000000001')
    assert.equal(redacted.sessionNewResponse.secondId, '00000000-0000-4000-8000-000000000002')
    assert.equal(
      redacted.sessionNewResponse.repeatedFirstId,
      '00000000-0000-4000-8000-000000000001',
    )
    assert.equal(
      redacted.sessionNewResponse.alreadySynthetic,
      '00000000-0000-4000-8000-000000000002',
    )

    // Paths stripped
    assert.equal(redacted.paths.posix, '<HOME>/projects/secret-repo')
    assert.equal(redacted.paths.mac, '<HOME>/.gemini/antigravity-cli')
    assert.equal(redacted.paths.win, '<HOME>\\.metis\\acp-cwd')
    assert.equal(redacted.paths.tmp, '<TMPDIR>/metis-probe-agy/empty-cwd')

    // Emails & tokens stripped
    assert.equal(redacted.account.email, '<REDACTED_EMAIL>')
    assert.equal(redacted.account.access_token, '<REDACTED>')
    assert.match(redacted.account.note, /<REDACTED_EMAIL>/)
    assert.match(redacted.account.note, /Bearer <REDACTED_TOKEN>/)
    assert.equal(redacted.account.gh, '<REDACTED_TOKEN>')
    assert.equal(redacted.account.sk, '<REDACTED_TOKEN>')
    assert.equal(redacted.account.gkey, '<REDACTED_TOKEN>')
    assert.equal(redacted.account.oauth, '<REDACTED_TOKEN>')
    assert.equal(redacted.account.pem, '<REDACTED_PRIVATE_KEY>')

    // Personal skills stripped
    assert.deepEqual(redacted.availableCommandNames, ['compact', 'plan'])
    assert.deepEqual(redacted.availableCommandsUpdate.availableCommands, [
      { name: 'compact', description: 'Compact now' },
    ])
  })

  it('parses agy acp --help flags and CLI arguments cleanly', () => {
    const flags = parseAgyHelpFlags(`
Flags:
  --stdio        Use stdio transport
  --agent        Agent name
  -h             Show help
  --add-dir      Add directory
`)
    assert.deepEqual(flags, ['--add-dir', '--agent', '--stdio'])

    const parsed = parseProbeCliArgs(
      ['--', '--agy', '/custom/agy', '--strict', '--json', '--live', '--timeout=25000'],
      {},
    )
    assert.equal(parsed.agyCmd, '/custom/agy')
    assert.equal(parsed.strict, true)
    assert.equal(parsed.json, true)
    assert.equal(parsed.live, true)
    assert.equal(parsed.timeoutMs, 25000)

    const envDefault = parseProbeCliArgs([], { AGY_BIN: '/env/agy' })
    assert.equal(envDefault.agyCmd, '/env/agy')
  })

  it('exits with code 2 when the agy binary is missing', () => {
    const res = spawnSync(
      process.execPath,
      [resolve('scripts/probe-agy-acp.mjs'), '--agy', 'definitely-nonexistent-agy-bin-xyz'],
      { encoding: 'utf8' },
    )
    assert.equal(res.status, 2)
    assert.match(res.stderr, /not found/i)
  })

  it('shell-quotes hook command paths containing spaces across POSIX and Windows', () => {
    assert.equal(
      formatHookCommand(
        '/Applications/My Node/bin/node',
        '/var/folders/my dir/pre-tool-hook.mjs',
        'darwin',
      ),
      '"/Applications/My Node/bin/node" "/var/folders/my dir/pre-tool-hook.mjs"',
    )
    assert.equal(
      formatHookCommand('/tmp/$HOME/node', '/tmp/a`b/hook.mjs', 'linux'),
      '"/tmp/\\$HOME/node" "/tmp/a\\`b/hook.mjs"',
    )
    assert.equal(
      formatHookCommand(
        'C:\\Program Files\\nodejs\\node.exe',
        'C:\\Users\\Alice Smith\\Temp\\pre-tool-hook.mjs',
        'win32',
      ),
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice Smith\\Temp\\pre-tool-hook.mjs"',
    )
  })

  it('drains pending request timers cleanly on close() and tolerates repeated close', async () => {
    const proc = spawnAcpSession(
      process.execPath,
      ['-e', 'setInterval(() => {}, 10000)'],
      process.cwd(),
      { timeoutMs: 60_000 },
    )
    const pendingPromise = proc.request('initialize', {}, 60_000)
    await proc.close()
    const res = await pendingPromise
    assert.equal(res.ok, false)
    assert.equal(res.error?.code, -32099)
    assert.match(String(res.error?.message), /closed/i)
    // Repeated close after process exit must be a clean no-op
    await proc.close()
  })
})
