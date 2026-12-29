import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  FAST_MODEL_TIERS,
  FastModelValidationError,
  HOST_AUTH_TERMINAL_STATES,
  HOST_ENGINE_AUTH_STATES,
  HOST_ENGINE_PROTOCOLS,
  HOST_MCP_TRANSPORTS,
  HOST_PERMISSION_MODES,
  METIS_ARTIFACT_KINDS,
  METIS_ARTIFACT_SOURCES,
  METIS_ENV_SETTINGS_SCHEMA_VERSION,
  METIS_ENV_SHELL_SOURCES,
  METIS_ON_ASK_POLICIES,
  METIS_PERMISSION_EFFECTS,
  METIS_RUNTIME_ROUTES,
  METIS_SANDBOX_LEVELS,
  METIS_SHELL_DIALECTS,
  buildAuthTerminalCancelPath,
  buildAuthTerminalPollPath,
  buildEngineAuthStatusPath,
  buildEnvSettingsPath,
  buildRolePath,
  buildSessionArtifactsPath,
  buildSessionAttachmentPath,
  buildSessionEventsPath,
  buildSessionGrantsPath,
  buildSlashCommandsListPath,
  createDefaultMetisEnvSettings,
  createMetisRuntimeClient,
  deriveCompatPermissionModeFromRole,
  formatMetisInlineContextPart,
  isValidRoleId,
  mergeMetisEnvSettings,
  parseHostAuthTerminalState,
  parseHostEngineAuthState,
  parseHostEngineProtocol,
  parseHostMcpTransport,
  parseHostPermissionDecision,
  parseHostPermissionMode,
  parseMetisEnvSettings,
  parseMetisPromptContentParts,
  parseMetisSessionArtifactKind,
  parseMetisSessionArtifactSource,
  parseMetisToolViewPayload,
  parseSlashCommandLine,
  type MetisEnvSettingsResponse,
  type MetisGlobalPermissionBaseline,
  type MetisPromptContentPart,
  type MetisRoleSpec,
  type MetisSessionGrant,
  type MetisToolViewPayload,
  type RuntimeJsonTransport,
} from '../dist/index.js'

interface RecordedCall {
  readonly path: string
  readonly init?: RequestInit
}

function makeMockTransport(
  handler: (path: string, init?: RequestInit) => unknown | Promise<unknown>,
): { transport: RuntimeJsonTransport; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const transport: RuntimeJsonTransport = {
    async fetchJson(path: string, init?: RequestInit): Promise<unknown> {
      calls.push({ path, init })
      return await handler(path, init)
    },
  }
  return { transport, calls }
}

describe('client-core runtime re-exports', () => {
  it('re-exports protocol runtime constants and parsers', () => {
    assert.deepEqual(HOST_PERMISSION_MODES, ['plan', 'default', 'auto-edit', 'full-access'])
    assert.deepEqual(HOST_ENGINE_AUTH_STATES, [
      'authenticated',
      'unauthenticated',
      'not_required',
      'unknown',
      'other',
    ])
    assert.deepEqual(HOST_AUTH_TERMINAL_STATES, ['running', 'exited', 'cancelled', 'failed'])
    assert.equal(METIS_RUNTIME_ROUTES.commands, '/api/metis/commands')
    assert.equal(METIS_RUNTIME_ROUTES.mcpCatalog, '/api/metis/runtime/mcp')
    assert.equal(METIS_RUNTIME_ROUTES.roles, '/api/metis/runtime/roles')
    assert.equal(METIS_RUNTIME_ROUTES.permissionsBaseline, '/api/metis/runtime/permissions')
    assert.equal(METIS_RUNTIME_ROUTES.envSettings, '/api/metis/runtime/env-settings')
    assert.equal(METIS_RUNTIME_ROUTES.defaultModel, '/api/metis/runtime/default-model')
    assert.equal(METIS_RUNTIME_ROUTES.fastModel, '/api/metis/runtime/fast-model')
    assert.equal(METIS_RUNTIME_ROUTES.fastSlots, '/api/metis/runtime/fast-slots')
    assert.deepEqual(FAST_MODEL_TIERS, ['off', 'local', 'fast_cloud', 'engine_reuse'])
    assert.equal(METIS_RUNTIME_ROUTES.sessionGrants, '/api/metis/sessions/grants')
    assert.equal(METIS_ENV_SETTINGS_SCHEMA_VERSION, 1)
    assert.deepEqual(METIS_SHELL_DIALECTS, ['posix', 'fish', 'pwsh', 'cmd'])
    assert.deepEqual(METIS_ENV_SHELL_SOURCES, ['override', 'env', 'platform-default'])
    assert.deepEqual(createDefaultMetisEnvSettings(), {
      schemaVersion: 1,
      shell: 'auto',
      direnv: { enabled: 'auto' },
    })
    assert.deepEqual(
      mergeMetisEnvSettings(parseMetisEnvSettings({}), { shell: '/bin/zsh' }),
      { schemaVersion: 1, shell: '/bin/zsh', direnv: { enabled: 'auto' } },
    )
    assert.deepEqual(METIS_ON_ASK_POLICIES, ['prompt', 'deny'])
    assert.deepEqual(METIS_PERMISSION_EFFECTS, ['allow', 'ask', 'ask_strict', 'deny'])
    assert.deepEqual(METIS_SANDBOX_LEVELS, ['read-only', 'workspace-write', 'unrestricted'])
    assert.equal(isValidRoleId('coder_1-a'), true)
    assert.equal(isValidRoleId('../bad'), false)
    assert.equal(DEFAULT_GLOBAL_PERMISSION_BASELINE.schemaVersion, 1)
    assert.equal(METIS_RUNTIME_ROUTES.sessionArtifacts, '/api/metis/sessions/artifacts')
    assert.deepEqual(METIS_ARTIFACT_KINDS, ['markdown', 'image', 'text'])
    assert.deepEqual(METIS_ARTIFACT_SOURCES, ['agy-brain', 'acp-resource', 'metis-file'])
    assert.equal(parseMetisSessionArtifactKind('IMAGE'), 'image')
    assert.equal(parseMetisSessionArtifactSource('agy-brain'), 'agy-brain')
    assert.equal(METIS_RUNTIME_ROUTES.engineAuthStatus, '/api/metis/runtime/auth/status')
    assert.equal(METIS_RUNTIME_ROUTES.engineAuthenticate, '/api/metis/runtime/auth/login')
    assert.equal(METIS_RUNTIME_ROUTES.engineLogout, '/api/metis/runtime/auth/logout')
    assert.equal(METIS_RUNTIME_ROUTES.engineAuthTerminal, '/api/metis/runtime/auth/terminal')
    assert.deepEqual(HOST_MCP_TRANSPORTS, ['stdio', 'http', 'sse'])
    assert.equal(parseHostMcpTransport('HTTP'), 'http')
    assert.equal(parseHostPermissionMode('plan'), 'plan')
    assert.equal(parseHostEngineAuthState('AUTHENTICATED'), 'authenticated')
    assert.equal(parseHostAuthTerminalState('EXITED'), 'exited')
    assert.equal(parseSlashCommandLine('/plan test')?.name, 'plan')
  })
})

describe('buildSlashCommandsListPath', () => {
  it('returns the bare commands route when query is empty or whitespace', () => {
    assert.equal(buildSlashCommandsListPath(), '/api/metis/commands')
    assert.equal(buildSlashCommandsListPath({}), '/api/metis/commands')
    assert.equal(
      buildSlashCommandsListPath({ sessionId: '  ', provider: '', cwd: '\t' }),
      '/api/metis/commands',
    )
  })

  it('encodes sessionId, provider, and cwd query parameters', () => {
    const path = buildSlashCommandsListPath({
      sessionId: 'sess 1/a',
      provider: 'codex',
      cwd: '/work/my project/项目',
    })
    const url = new URL(`http://metis.local${path}`)
    assert.equal(url.pathname, '/api/metis/commands')
    assert.equal(url.searchParams.get('sessionId'), 'sess 1/a')
    assert.equal(url.searchParams.get('provider'), 'codex')
    assert.equal(url.searchParams.get('cwd'), '/work/my project/项目')
  })
})

describe('createMetisRuntimeClient', () => {
  it('lists and normalizes slash commands', async () => {
    const { transport, calls } = makeMockTransport(() => ({
      commands: [
        {
          name: '/plan',
          description: 'Switch session to plan mode',
          source: 'metis',
          aliases: ['/计划', 'plan-mode', '/计划', '   '],
          inputHint: ' [task] ',
          acceptsAttachments: false,
          executionKind: 'action',
        },
        {
          name: 'review:pr',
          description: 'Review pull request',
          source: 'unknown-source',
          executionKind: 'unknown-kind',
        },
        {
          name: '   ',
          description: 'invalid empty name should be dropped',
        },
        null,
      ],
    }))

    const client = createMetisRuntimeClient(transport)
    const res = await client.listCommands({ sessionId: 's-1', provider: 'claude' })

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.path, '/api/metis/commands?sessionId=s-1&provider=claude')
    assert.equal(calls[0]?.init, undefined)

    assert.deepEqual(res, {
      commands: [
        {
          name: 'plan',
          description: 'Switch session to plan mode',
          source: 'metis',
          aliases: ['计划', 'plan-mode'],
          inputHint: '[task]',
          acceptsAttachments: false,
          executionKind: 'action',
        },
        {
          name: 'review:pr',
          description: 'Review pull request',
          source: 'engine',
          executionKind: 'prompt',
        },
      ],
    })
  })

  it('handles malformed listCommands payload gracefully', async () => {
    const { transport } = makeMockTransport(() => null)
    const client = createMetisRuntimeClient(transport)
    assert.deepEqual(await client.listCommands(), { commands: [] })
  })

  it('executes a slash command with POST JSON body and normalizes result', async () => {
    const { transport, calls } = makeMockTransport(() => ({
      outcome: 'executed',
      commandName: '/plan',
      message: 'Switched to plan mode',
      statePatch: { permissionMode: 'PLAN' },
    }))

    const client = createMetisRuntimeClient(transport)
    const result = await client.executeCommand({ sessionId: 's-42', line: '/plan audit auth' })

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.path, '/api/metis/commands/execute')
    assert.equal(calls[0]?.init?.method, 'POST')
    assert.deepEqual(calls[0]?.init?.headers, { 'content-type': 'application/json' })
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      sessionId: 's-42',
      line: '/plan audit auth',
    })

    assert.deepEqual(result, {
      outcome: 'executed',
      commandName: 'plan',
      message: 'Switched to plan mode',
      statePatch: { permissionMode: 'plan' },
    })
  })

  it('normalizes unrecognized or error executeCommand payloads', async () => {
    const { transport } = makeMockTransport(() => ({
      ok: false,
      error: 'Command failed',
      statePatch: { permissionMode: 'invalid-mode' },
    }))
    const client = createMetisRuntimeClient(transport)
    const result = await client.executeCommand({ sessionId: 's-42', line: '/broken' })
    assert.deepEqual(result, {
      outcome: 'error',
      message: 'Command failed',
    })
  })

  it('sets permission mode via POST JSON body and normalizes response', async () => {
    const { transport, calls } = makeMockTransport(() => ({
      ok: true,
      sessionId: 's-9',
      mode: 'AUTO-EDIT',
    }))
    const client = createMetisRuntimeClient(transport)
    const res = await client.setPermissionMode({ sessionId: 's-9', mode: 'auto-edit' })

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.path, '/api/metis/sessions/permission-mode')
    assert.equal(calls[0]?.init?.method, 'POST')
    assert.deepEqual(calls[0]?.init?.headers, { 'content-type': 'application/json' })
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      sessionId: 's-9',
      mode: 'auto-edit',
    })
    assert.deepEqual(res, {
      ok: true,
      sessionId: 's-9',
      mode: 'auto-edit',
    })
  })

  it('falls back to requested sessionId/mode on minimal ok response and throws on ok: false', async () => {
    const minimal = makeMockTransport(() => ({ ok: true }))
    const minimalClient = createMetisRuntimeClient(minimal.transport)
    assert.deepEqual(
      await minimalClient.setPermissionMode({ sessionId: 's-1', mode: 'full-access' }),
      { ok: true, sessionId: 's-1', mode: 'full-access' },
    )

    const failing = makeMockTransport(() => ({ ok: false, error: 'Session not found' }))
    const failingClient = createMetisRuntimeClient(failing.transport)
    await assert.rejects(
      () => failingClient.setPermissionMode({ sessionId: 's-404', mode: 'plan' }),
      /Session not found/u,
    )
  })

  it('normalizes model and reasoningEffort in executeCommand statePatch', async () => {
    const { transport } = makeMockTransport(() => ({
      outcome: 'executed',
      commandName: 'model',
      message: 'Switched model',
      statePatch: {
        permissionMode: 'plan',
        model: ' claude-opus-4 ',
        reasoningEffort: ' high ',
      },
    }))
    const client = createMetisRuntimeClient(transport)
    const result = await client.executeCommand({ sessionId: 's-1', line: '/model claude-opus-4' })
    assert.deepEqual(result, {
      outcome: 'executed',
      commandName: 'model',
      message: 'Switched model',
      statePatch: {
        permissionMode: 'plan',
        model: 'claude-opus-4',
        reasoningEffort: 'high',
      },
    })
  })

  it('preserves /compact rollover sessionId, previousSessionId, and compactedSummary on executeCommand', async () => {
    const { transport } = makeMockTransport(() => ({
      outcome: 'executed',
      commandName: '/compact',
      message: 'Compacted context into new session',
      sessionId: '  s-rolled-2  ',
      previousSessionId: ' s-prev-1 ',
      compactedSummary: '## Summary\n- Kept protocol invariants\n- Ready for Phase 2B',
    }))
    const client = createMetisRuntimeClient(transport)
    const result = await client.executeCommand({ sessionId: 's-prev-1', line: '/compact' })
    assert.deepEqual(result, {
      outcome: 'executed',
      commandName: 'compact',
      message: 'Compacted context into new session',
      sessionId: 's-rolled-2',
      previousSessionId: 's-prev-1',
      compactedSummary: '## Summary\n- Kept protocol invariants\n- Ready for Phase 2B',
    })

    const { transport: emptyFieldsTransport } = makeMockTransport(() => ({
      outcome: 'executed',
      commandName: 'compact',
      sessionId: '   ',
      previousSessionId: 123,
      compactedSummary: '  \n\t  ',
    }))
    const emptyRes = await createMetisRuntimeClient(emptyFieldsTransport).executeCommand({
      sessionId: 's-prev-1',
      line: '/compact',
    })
    assert.deepEqual(emptyRes, {
      outcome: 'executed',
      commandName: 'compact',
    })
  })

  it('lists and normalizes engines with capabilities', async () => {
    assert.deepEqual(HOST_ENGINE_PROTOCOLS, ['dsh', 'acp', 'rpc'])
    assert.equal(parseHostEngineProtocol('acp'), 'acp')

    const { transport, calls } = makeMockTransport(() => ({
      engines: [
        {
          engineId: 'dsh-builtin',
          displayName: 'DeepSeek Host',
          protocol: 'DSH',
          available: true,
          capabilities: {
            supportsQueue: true,
            supportsSteer: true,
            supportsCompact: true,
          },
        },
        {
          engineId: 'codex-acp',
          protocol: 'acp',
          available: false,
        },
        { engineId: '   ' },
      ],
    }))
    const client = createMetisRuntimeClient(transport)
    const res = await client.listEngines()

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.path, METIS_RUNTIME_ROUTES.engines)
    assert.deepEqual(res, {
      engines: [
        {
          engineId: 'dsh-builtin',
          displayName: 'DeepSeek Host',
          protocol: 'dsh',
          available: true,
          capabilities: {
            supportsQueue: true,
            supportsSteer: true,
            supportsFork: false,
            supportsDelete: false,
            supportsResume: false,
            supportsQuestions: false,
            supportsPermissionModes: false,
            supportsTurnDiff: false,
            supportsSubagentCancel: false,
            supportsCompact: true,
          },
        },
        {
          engineId: 'codex-acp',
          displayName: 'codex-acp',
          protocol: 'acp',
          available: false,
          capabilities: {
            supportsQueue: false,
            supportsSteer: false,
            supportsFork: false,
            supportsDelete: false,
            supportsResume: false,
            supportsQuestions: false,
            supportsPermissionModes: false,
            supportsTurnDiff: false,
            supportsSubagentCancel: false,
            supportsCompact: false,
          },
        },
      ],
    })
  })

  it('lists, creates, prompts, cancels, configures, archives, restores, and deletes sessions', async () => {
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.sessions && !init) {
        return {
          sessions: [
            {
              sessionId: 's-1',
              engineId: 'codex-acp',
              protocol: 'acp',
              cwd: '/repo/metis',
              title: 'Architecture Review',
              state: 'running',
              archived: false,
              createdAtMs: 1000,
              lastActivityMs: 2000,
              provider: 'codex',
              model: 'gpt-5',
              effort: 'high',
              permissionMode: 'AUTO-EDIT',
              origin: 'user',
              capabilities: { supportsResume: true, supportsPermissionModes: true },
            },
            { sessionId: '' },
          ],
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessions && init?.method === 'POST') {
        return {
          ok: true,
          sessionId: 's-new',
          session: {
            sessionId: 's-new',
            engineId: 'claude-acp',
            protocol: 'acp',
            cwd: '/repo/metis',
            state: 'idle',
            archived: false,
            permissionMode: 'plan',
            capabilities: { supportsCompact: true },
          },
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionPrompt) {
        return { ok: true, accepted: true, sessionId: 's-new', turnId: 't-1' }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionCancel) {
        return { ok: true, sessionId: 's-new', cancelled: true }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionConfig) {
        return { ok: true, sessionId: 's-new', model: 'gpt-5.2', reasoningEffort: 'medium' }
      }
      if (
        path === METIS_RUNTIME_ROUTES.sessionArchive ||
        path === METIS_RUNTIME_ROUTES.sessionRestore ||
        path === METIS_RUNTIME_ROUTES.sessionDelete
      ) {
        return { ok: true }
      }
      return {}
    })

    const client = createMetisRuntimeClient(transport)

    const listed = await client.listSessions()
    assert.equal(listed.sessions.length, 1)
    assert.equal(listed.sessions[0]?.permissionMode, 'auto-edit')
    assert.equal(listed.sessions[0]?.capabilities.supportsResume, true)

    const created = await client.createSession({
      provider: 'claude',
      cwd: '/repo/metis',
      permissionMode: 'plan',
      model: 'claude-sonnet-4',
    })
    assert.equal(created.sessionId, 's-new')
    assert.equal(created.session?.engineId, 'claude-acp')
    assert.equal(created.session?.capabilities.supportsCompact, true)

    const promptRes = await client.sendPrompt({
      sessionId: 's-new',
      text: 'Summarize changes',
      mode: 'steer',
      requestId: 'req-1',
    })
    assert.deepEqual(promptRes, { ok: true, accepted: true, sessionId: 's-new', turnId: 't-1' })

    const cancelRes = await client.cancelSession({ sessionId: 's-new', isSubagent: true })
    assert.deepEqual(cancelRes, { ok: true, sessionId: 's-new', cancelled: true })

    const cfgRes = await client.setSessionConfig({
      sessionId: 's-new',
      configId: 'model',
      value: 'gpt-5.2',
    })
    assert.deepEqual(cfgRes, {
      ok: true,
      sessionId: 's-new',
      model: 'gpt-5.2',
      reasoningEffort: 'medium',
    })

    assert.deepEqual(await client.archiveSession({ sessionId: 's-new', stopActivity: true }), {
      ok: true,
      sessionId: 's-new',
    })
    assert.deepEqual(await client.restoreSession({ sessionId: 's-new' }), {
      ok: true,
      sessionId: 's-new',
    })
    assert.deepEqual(await client.deleteSession({ sessionId: 's-new', force: true }), {
      ok: true,
      sessionId: 's-new',
    })

    assert.equal(calls.length, 8)
  })

  it('rejects invalid inputs and ok: false responses on Phase 2 lifecycle methods', async () => {
    const { transport } = makeMockTransport(() => ({ ok: false, error: 'Engine offline' }))
    const client = createMetisRuntimeClient(transport)

    await assert.rejects(() => client.createSession({ provider: 'acp' }), /Engine offline/u)
    await assert.rejects(() => client.sendPrompt({ sessionId: '  ', text: 'hi' }), /sessionId/u)
    await assert.rejects(
      () => client.sendPrompt({ sessionId: 's-1', text: 'hi', mode: 'bogus' as 'send' }),
      /prompt delivery mode/u,
    )
    await assert.rejects(() => client.archiveSession({ sessionId: 's-1' }), /Engine offline/u)
  })
})

describe('buildSessionEventsPath & getSessionEvents', () => {
  it('encodes sessionId, sinceSeq, and limit query parameters', () => {
    const path = buildSessionEventsPath({
      sessionId: 'sess/1 a',
      sinceSeq: 42.9,
      limit: 100,
    })
    const url = new URL(`http://metis.local${path}`)
    assert.equal(url.pathname, METIS_RUNTIME_ROUTES.sessionEvents)
    assert.equal(url.searchParams.get('sessionId'), 'sess/1 a')
    assert.equal(url.searchParams.get('sinceSeq'), '42')
    assert.equal(url.searchParams.get('limit'), '100')

    assert.equal(
      buildSessionEventsPath({ sessionId: 's-1', sinceSeq: 0, limit: 0 }),
      '/api/metis/sessions/events?sessionId=s-1&sinceSeq=0',
    )
    assert.throws(() => buildSessionEventsPath({ sessionId: '   ' }), /sessionId/u)
  })

  it('fetches and normalizes MetisSessionEvent batches and metadata', async () => {
    const { transport, calls } = makeMockTransport(() => ({
      sessionId: 's-7',
      protocol: 'acp',
      lastSeq: 4,
      hasMore: true,
      truncated: false,
      state: 'running',
      permissionMode: 'plan',
      model: 'gpt-5',
      effort: 'high',
      title: 'Session 7',
      availableCommands: [{ name: '/compact', description: 'Compact history', source: 'metis', executionKind: 'action' }],
      events: [
        { seq: 1, kind: 'user_message', text: 'hello', mode: 'send', timestampMs: 100 },
        { seq: 2, kind: 'assistant_delta', messageId: 'm1', text: 'world', timestampMs: 110 },
        {
          seq: 3,
          kind: 'tool_call',
          callId: 'c1',
          name: 'read_file',
          status: 'done',
          durationMs: 15,
          timestampMs: 120,
        },
        {
          seq: 4,
          kind: 'permission_request',
          requestId: 'p1',
          toolName: 'bash',
          risk: 'high',
          options: [{ optionId: 'once', label: 'Allow once' }],
          timestampMs: 130,
        },
        { seq: -1, kind: 'user_message', text: 'invalid seq should drop' },
        { seq: 5, kind: 'unknown_kind', timestampMs: 140 },
      ],
    }))

    const client = createMetisRuntimeClient(transport)
    const res = await client.getSessionEvents({ sessionId: 's-7', sinceSeq: 0, limit: 50 })

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.path, '/api/metis/sessions/events?sessionId=s-7&sinceSeq=0&limit=50')
    assert.equal(res.sessionId, 's-7')
    assert.equal(res.protocol, 'acp')
    assert.equal(res.lastSeq, 4)
    assert.equal(res.hasMore, true)
    assert.equal(res.truncated, false)
    assert.equal(res.state, 'running')
    assert.equal(res.permissionMode, 'plan')
    assert.equal(res.model, 'gpt-5')
    assert.equal(res.effort, 'high')
    assert.equal(res.title, 'Session 7')
    assert.equal(res.availableCommands?.length, 1)
    assert.equal(res.availableCommands?.[0]?.name, 'compact')
    assert.equal(res.events.length, 4)
    assert.equal(res.events[0]?.sessionId, 's-7')
    assert.equal(res.events[0]?.protocol, 'acp')
    assert.equal(res.events[3]?.kind, 'permission_request')
  })

  it('forwards multimodal attachments on sendPrompt and preserves attachments & capabilities on normalize', async () => {
    const { transport, calls } = makeMockTransport((path) => {
      if (path === '/api/metis/sessions/prompt') {
        return { ok: true, accepted: true, sessionId: 's-mm', turnId: 'turn-mm' }
      }
      if (path === '/api/metis/runtime/engines') {
        return {
          engines: [
            {
              engineId: 'dsh',
              displayName: 'DSH',
              protocol: 'dsh',
              available: true,
              capabilities: { supportsQueue: true, imageInput: true, fileUpload: true },
            },
          ],
        }
      }
      return {
        sessionId: 's-mm',
        protocol: 'dsh',
        lastSeq: 1,
        hasMore: false,
        events: [
          {
            seq: 1,
            kind: 'user_message',
            text: '[image: shot.png]',
            timestampMs: 500,
            attachments: [
              {
                type: 'image',
                attachmentId: 'att-1',
                mediaType: 'image/png',
                name: 'shot.png',
                bytes: 2048,
                width: 640,
                height: 480,
              },
              { type: 'file', attachmentId: 'att-2', name: 'notes.txt', bytes: 128 },
              { type: 'invalid-kind' },
            ],
          },
        ],
      }
    })

    const client = createMetisRuntimeClient(transport)
    const promptRes = await client.sendPrompt({
      sessionId: 's-mm',
      text: '',
      attachments: [
        { type: 'image', mediaType: 'image/png', data: 'QUJD', name: 'shot.png' },
        { type: 'file', receiptId: 'rcpt-9', name: 'notes.txt' },
      ],
    })
    assert.equal(promptRes.accepted, true)
    assert.equal(promptRes.turnId, 'turn-mm')
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      sessionId: 's-mm',
      text: '',
      attachments: [
        { type: 'image', mediaType: 'image/png', data: 'QUJD', name: 'shot.png' },
        { type: 'file', receiptId: 'rcpt-9', name: 'notes.txt' },
      ],
    })

    const enginesRes = await client.listEngines()
    assert.equal(enginesRes.engines[0]?.capabilities.imageInput, true)
    assert.equal(enginesRes.engines[0]?.capabilities.fileUpload, true)

    const evRes = await client.getSessionEvents({ sessionId: 's-mm' })
    assert.equal(evRes.events.length, 1)
    const first = evRes.events[0]
    assert.equal(first?.kind, 'user_message')
    if (first?.kind === 'user_message') {
      assert.deepEqual(first.attachments, [
        {
          type: 'image',
          attachmentId: 'att-1',
          mediaType: 'image/png',
          name: 'shot.png',
          bytes: 2048,
          width: 640,
          height: 480,
        },
        { type: 'file', attachmentId: 'att-2', name: 'notes.txt', bytes: 128 },
      ])
    }
  })

  it('fetches, refreshes, and normalizes host quotas and quota_update session events', async () => {
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.quotas && !init) {
        return {
          revision: 4,
          quotas: [
            {
              sourceKey: 'acp:agy',
              engineId: 'agy',
              displayName: 'Google Antigravity',
              source: 'cli_probe',
              status: 'ok',
              fetchedAt: 1700000001000,
              capturedAtMs: 1700000001000,
              refreshing: false,
              cooldownUntilMs: 1700000016000,
              tier: { id: 'pro', name: 'Antigravity Pro', upgradeUri: 'https://example.test/up' },
              pools: [
                {
                  poolId: 'gemini-models',
                  label: 'Gemini Models',
                  state: 'available',
                  models: ['Gemini 4 Neon', '  '],
                  meters: [
                    {
                      meterId: 'five_hour',
                      window: 'PT5H',
                      remainingPercent: 80,
                      usedPercent: 20,
                      status: 'ok',
                    },
                  ],
                },
                {
                  poolId: 'teams',
                  label: 'Gemini Teams Quota',
                  informational: true,
                  meters: [],
                },
              ],
            },
            { sourceKey: '' },
          ],
        }
      }
      if (path === METIS_RUNTIME_ROUTES.quotas && init?.method === 'POST') {
        return {
          revision: 5,
          quotas: [
            {
              sourceKey: 'acp:agy',
              source: 'cli_probe',
              status: 'auth_required',
              fetchedAt: 1700000005000,
              pools: [],
              errorCode: 'AUTH_REQUIRED',
              errorMessage: 'Please sign in again',
            },
          ],
        }
      }
      return {
        sessionId: 's-q',
        protocol: 'acp',
        lastSeq: 2,
        hasMore: false,
        events: [
          {
            seq: 2,
            sessionId: 's-q',
            protocol: 'acp',
            timestampMs: 1700000006000,
            kind: 'quota_update',
            quota: {
              sourceKey: 'acp:agy',
              source: 'cli_probe',
              status: 'ok',
              fetchedAt: 1700000006000,
              pools: [
                {
                  poolId: 'gemini-models',
                  state: 'available',
                  meters: [{ meterId: 'five_hour', remainingPercent: 60, status: 'ok' }],
                },
              ],
            },
          },
          {
            seq: 3,
            sessionId: 's-q',
            protocol: 'acp',
            timestampMs: 1700000007000,
            kind: 'quota_update',
            quota: null,
          },
        ],
      }
    })

    const client = createMetisRuntimeClient(transport)

    const fetched = await client.getQuotas()
    assert.equal(calls[0]?.path, '/api/metis/runtime/quotas')
    assert.equal(calls[0]?.init, undefined)
    assert.equal(fetched.revision, 4)
    assert.equal(fetched.quotas.length, 1)
    assert.equal(fetched.quotas[0]?.sourceKey, 'acp:agy')
    assert.deepEqual(fetched.quotas[0]?.pools[0]?.models, ['Gemini 4 Neon'])
    assert.equal(fetched.quotas[0]?.pools[1]?.informational, true)
    assert.equal(fetched.quotas[0]?.pools[1]?.state, 'unavailable')
    assert.equal(fetched.quotas[0]?.tier?.name, 'Antigravity Pro')

    const refreshed = await client.refreshQuotas({ sourceKey: 'acp:agy', mode: 'manual' })
    assert.equal(calls[1]?.path, '/api/metis/runtime/quotas')
    assert.equal(calls[1]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), {
      sourceKey: 'acp:agy',
      mode: 'manual',
    })
    assert.equal(refreshed.revision, 5)
    assert.equal(refreshed.quotas[0]?.status, 'auth_required')
    assert.equal(refreshed.quotas[0]?.errorCode, 'AUTH_REQUIRED')

    const evRes = await client.getSessionEvents({ sessionId: 's-q' })
    assert.equal(evRes.events.length, 1)
    assert.equal(evRes.events[0]?.kind, 'quota_update')
    if (evRes.events[0]?.kind === 'quota_update') {
      assert.equal(evRes.events[0].quota.sourceKey, 'acp:agy')
      assert.equal(evRes.events[0].quota.pools[0]?.meters[0]?.remainingPercent, 60)
    }
  })

  it('supports replyQuestion, boolean setSessionConfig, and normalizes plan, configOptions, and question events', async () => {
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.sessionQuestion && init?.method === 'POST') {
        return {
          ok: true,
          sessionId: 's-m2',
          requestId: 'q-form-1',
          action: 'accept',
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionConfig && init?.method === 'POST') {
        return {
          ok: true,
          sessionId: 's-m2',
          configOptions: [
            {
              id: 'web_search',
              name: 'Web Search',
              type: 'boolean',
              currentValue: true,
              defaultValue: false,
            },
          ],
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessions && !init) {
        return {
          sessions: [
            {
              sessionId: 's-m2',
              engineId: 'agy',
              protocol: 'acp',
              cwd: '/repo',
              state: 'question',
              archived: false,
              plan: {
                planId: 'plan-1',
                title: 'Build feature',
                updatedAtMs: 1700000010000,
                entries: [
                  { id: '1', content: 'Edit protocol', priority: 'high', status: 'completed' },
                ],
              },
              configOptions: [
                {
                  id: 'web_search',
                  name: 'Web Search',
                  type: 'boolean',
                  currentValue: true,
                  defaultValue: false,
                },
              ],
              pendingQuestions: [
                {
                  requestId: 'q-url-1',
                  sessionId: 's-m2',
                  mode: 'url',
                  message: 'Sign in externally',
                  url: 'https://auth.example.com/start',
                  awaitingExternal: true,
                  source: 'acp',
                },
              ],
            },
          ],
        }
      }
      return {
        sessionId: 's-m2',
        protocol: 'acp',
        lastSeq: 4,
        hasMore: false,
        plan: {
          planId: 'plan-1',
          entries: [{ id: '1', content: 'Edit protocol', status: 'completed' }],
        },
        configOptions: [
          {
            id: 'web_search',
            name: 'Web Search',
            type: 'boolean',
            currentValue: true,
            defaultValue: false,
          },
        ],
        pendingQuestions: [
          {
            requestId: 'q-url-1',
            sessionId: 's-m2',
            mode: 'url',
            url: 'https://auth.example.com/start',
            awaitingExternal: true,
            source: 'acp',
          },
        ],
        events: [
          {
            seq: 1,
            sessionId: 's-m2',
            protocol: 'acp',
            timestampMs: 1000,
            kind: 'plan_update',
            planId: 'plan-1',
            plan: {
              planId: 'plan-1',
              title: 'Build feature',
              entries: [
                { id: '1', content: 'Edit protocol', priority: 'high', status: 'in_progress' },
              ],
            },
            entries: [
              { id: '1', content: 'Edit protocol', priority: 'high', status: 'in_progress' },
            ],
          },
          {
            seq: 2,
            sessionId: 's-m2',
            protocol: 'acp',
            timestampMs: 2000,
            kind: 'state_change',
            configOptions: [
              {
                id: 'web_search',
                name: 'Web Search',
                type: 'boolean',
                currentValue: true,
                defaultValue: false,
              },
            ],
          },
          {
            seq: 3,
            sessionId: 's-m2',
            protocol: 'acp',
            timestampMs: 3000,
            kind: 'question_request',
            requestId: 'q-form-1',
            mode: 'form',
            title: 'Deploy config',
            message: 'Select region',
            source: 'acp',
            schema: {
              type: 'object',
              properties: {
                region: { type: 'string', enum: ['us-east', 'eu-west'] },
              },
              required: ['region'],
            },
          },
          {
            seq: 4,
            sessionId: 's-m2',
            protocol: 'acp',
            timestampMs: 4000,
            kind: 'question_resolved',
            requestId: 'q-form-1',
            action: 'accept',
            status: 'resolved',
            content: { region: 'us-east' },
          },
        ],
      }
    })

    const client = createMetisRuntimeClient(transport)

    const replyRes = await client.replyQuestion({
      sessionId: 's-m2',
      requestId: 'q-form-1',
      action: 'accept',
      content: { region: 'us-east' },
    })
    assert.equal(calls[0]?.path, '/api/metis/sessions/question')
    assert.equal(calls[0]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      sessionId: 's-m2',
      requestId: 'q-form-1',
      action: 'accept',
      content: { region: 'us-east' },
    })
    assert.deepEqual(replyRes, {
      ok: true,
      sessionId: 's-m2',
      requestId: 'q-form-1',
      action: 'accept',
    })

    await assert.rejects(() =>
      client.replyQuestion({ sessionId: 's-m2', requestId: '  ' }),
    )

    const cfgRes = await client.setSessionConfig({
      sessionId: 's-m2',
      configId: 'web_search',
      value: true,
    })
    assert.equal(cfgRes.configOptions?.[0]?.currentValue, true)

    const sessionsRes = await client.listSessions()
    assert.equal(sessionsRes.sessions[0]?.plan?.planId, 'plan-1')
    assert.equal(sessionsRes.sessions[0]?.configOptions?.[0]?.currentValue, true)
    assert.equal(sessionsRes.sessions[0]?.pendingQuestions?.[0]?.mode, 'url')

    const eventsRes = await client.getSessionEvents({ sessionId: 's-m2' })
    assert.equal(eventsRes.plan?.planId, 'plan-1')
    assert.equal(eventsRes.configOptions?.[0]?.id, 'web_search')
    assert.equal(eventsRes.pendingQuestions?.[0]?.requestId, 'q-url-1')
    assert.equal(eventsRes.events.length, 4)
    assert.equal(eventsRes.events[0]?.kind, 'plan_update')
    assert.equal(eventsRes.events[1]?.kind, 'state_change')
    assert.equal(eventsRes.events[2]?.kind, 'question_request')
    assert.equal(eventsRes.events[3]?.kind, 'question_resolved')
  })

  it('normalizes rich usage, sanitized system_notice, compaction_update, and top-level turnTelemetry + quota', async () => {
    const { transport } = makeMockTransport(() => ({
      sessionId: 's-m3',
      protocol: 'acp',
      lastSeq: 6,
      hasMore: false,
      turnTelemetry: {
        tokPerSec: 72.4,
        ttftMs: 140,
        llmMs: 1850,
        toolMs: 320,
        totalMs: 2170,
        outputTokens: 640,
        thinkingMs: 410,
      },
      quota: {
        sourceKey: 'acp:agy',
        engineId: 'agy',
        source: 'acp_protocol',
        status: 'ok',
        fetchedAt: 1700000010000,
        pools: [
          {
            poolId: 'gemini-models',
            state: 'available',
            meters: [{ meterId: 'five_hour', remainingPercent: 85, status: 'ok' }],
          },
        ],
      },
      events: [
        {
          seq: 1,
          sessionId: 's-m3',
          protocol: 'acp',
          timestampMs: 1000,
          kind: 'usage',
          contextUsedTokens: 28000,
          contextWindowTokens: 200000,
          inputTokens: 10000,
          outputTokens: 640,
          cachedReadTokens: 6500,
          cachedWriteTokens: 250,
          thoughtTokens: 480,
          totalTokens: 11120,
          costUsd: 0.031,
          costCurrency: 'usd',
        },
        {
          seq: 2,
          sessionId: 's-m3',
          protocol: 'acp',
          timestampMs: 2000,
          kind: 'usage',
          costUsd: 0.5,
          costCurrency: 'EUR',
        },
        {
          seq: 3,
          sessionId: 's-m3',
          protocol: 'acp',
          timestampMs: 3000,
          kind: 'system_notice',
          label: 'Quota',
          detail: 'Approaching quota limit',
          severity: 'warning',
          title: 'Quota Warning',
          code: 'QUOTA_WARN',
          actionUrl: 'https://status.example.com/quota',
        },
        {
          seq: 4,
          sessionId: 's-m3',
          protocol: 'acp',
          timestampMs: 4000,
          kind: 'system_notice',
          label: 'Unsafe',
          detail: 'Contains unsafe link',
          severity: 'error',
          actionUrl: 'javascript:alert(1)',
        },
        {
          seq: 5,
          sessionId: 's-m3',
          protocol: 'acp',
          timestampMs: 5000,
          kind: 'compaction_update',
          compactionId: 'cmp-1',
          status: 'completed',
          beforeTokens: 110000,
          afterTokens: 22000,
          summary: 'Compacted earlier turns',
        },
        {
          seq: 6,
          sessionId: 's-m3',
          protocol: 'acp',
          timestampMs: 6000,
          kind: 'compaction_update',
          status: 'not-a-valid-status',
        },
      ],
    }))

    const client = createMetisRuntimeClient(transport)
    const res = await client.getSessionEvents({ sessionId: 's-m3' })

    assert.deepEqual(res.turnTelemetry, {
      tokPerSec: 72.4,
      ttftMs: 140,
      llmMs: 1850,
      toolMs: 320,
      totalMs: 2170,
      outputTokens: 640,
      thinkingMs: 410,
    })
    assert.equal(res.quota?.sourceKey, 'acp:agy')
    assert.equal(res.quota?.pools[0]?.meters[0]?.remainingPercent, 85)

    // Invalid compaction status event (#6) should be dropped
    assert.equal(res.events.length, 5)

    assert.equal(res.events[0]?.kind, 'usage')
    if (res.events[0]?.kind === 'usage') {
      assert.equal(res.events[0].cachedReadTokens, 6500)
      assert.equal(res.events[0].cachedWriteTokens, 250)
      assert.equal(res.events[0].thoughtTokens, 480)
      assert.equal(res.events[0].totalTokens, 11120)
      assert.equal(res.events[0].costUsd, 0.031)
      assert.equal(res.events[0].costCurrency, 'USD')
    }

    assert.equal(res.events[1]?.kind, 'usage')
    if (res.events[1]?.kind === 'usage') {
      assert.equal(res.events[1].costUsd, undefined)
      assert.equal(res.events[1].costCurrency, 'EUR')
    }

    assert.equal(res.events[2]?.kind, 'system_notice')
    if (res.events[2]?.kind === 'system_notice') {
      assert.equal(res.events[2].severity, 'warning')
      assert.equal(res.events[2].title, 'Quota Warning')
      assert.equal(res.events[2].code, 'QUOTA_WARN')
      assert.equal(res.events[2].actionUrl, 'https://status.example.com/quota')
    }

    assert.equal(res.events[3]?.kind, 'system_notice')
    if (res.events[3]?.kind === 'system_notice') {
      assert.equal(res.events[3].severity, 'error')
      assert.equal(res.events[3].actionUrl, undefined)
    }

    assert.equal(res.events[4]?.kind, 'compaction_update')
    if (res.events[4]?.kind === 'compaction_update') {
      assert.equal(res.events[4].compactionId, 'cmp-1')
      assert.equal(res.events[4].status, 'completed')
      assert.equal(res.events[4].beforeTokens, 110000)
      assert.equal(res.events[4].afterTokens, 22000)
      assert.equal(res.events[4].summary, 'Compacted earlier turns')
    }
  })

  it('responds to permissions, fetches session attachments, and preserves enriched session & event fields', async () => {
    assert.equal(parseHostPermissionDecision('allow_once'), 'allow_once')

    const attPath = buildSessionAttachmentPath({
      sessionId: 'dsh/1',
      attachmentId: 'att-99',
      mediaType: 'image/png',
      bytes: 1024,
      width: 320,
      height: 240,
      name: 'screen.png',
    })
    const parsedAttUrl = new URL(`http://metis.local${attPath}`)
    assert.equal(parsedAttUrl.pathname, METIS_RUNTIME_ROUTES.sessionAttachment)
    assert.equal(parsedAttUrl.searchParams.get('sessionId'), 'dsh/1')
    assert.equal(parsedAttUrl.searchParams.get('attachmentId'), 'att-99')
    assert.equal(parsedAttUrl.searchParams.get('mediaType'), 'image/png')
    assert.equal(parsedAttUrl.searchParams.get('bytes'), '1024')
    assert.equal(parsedAttUrl.searchParams.get('width'), '320')
    assert.equal(parsedAttUrl.searchParams.get('height'), '240')
    assert.equal(parsedAttUrl.searchParams.get('name'), 'screen.png')
    assert.throws(() => buildSessionAttachmentPath({ sessionId: 's-1', attachmentId: '  ' }), /attachmentId/u)

    const enrichedSummary = {
      sessionId: 'acp-claude-1',
      engineId: 'acp:claude',
      engineDisplayName: 'Claude Code',
      protocol: 'acp',
      cwd: '/repo',
      workspaceId: 'ws-1',
      title: 'Unified',
      state: 'approval',
      archived: false,
      pinned: true,
      blank: false,
      agentAvailable: true,
      cwdExists: true,
      isWorktree: true,
      mainRepoRoot: '/repo-main',
      branch: 'feat/unified',
      lastSeq: 12,
      asOfSeq: 12,
      queuedCount: 2,
      tier: 'Pro',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'claude-sonnet-4',
          options: [{ value: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
        },
      ],
      availableCommands: [{ name: '/review', description: 'Review diff', source: 'engine', executionKind: 'prompt' }],
      pendingPermissions: [
        {
          requestId: 'perm-1',
          toolName: 'bash',
          callId: 'tc-1',
          title: 'Run tests',
          command: 'pnpm test',
          options: [{ optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' }],
          createdAtMs: 1700000000000,
        },
      ],
      usage: {
        contextUsedTokens: 1500,
        contextWindowTokens: 200000,
        cacheReadTokens: 900,
        cacheWriteTokens: 100,
        cacheHitPct: 60,
      },
      lastTelemetry: {
        tokPerSec: 38.4,
        ttftMs: 210,
        llmMs: 1100,
        toolMs: 300,
        durationMs: 1400,
        stopReason: 'end_turn',
      },
      subagentSource: 'metis-delegation',
      subagentLabel: 'Parent',
      subagentName: 'Main Agent',
      subagentCanCancel: true,
      subagentTiming: { settledMs: 500, lastTurnCompleted: true },
      subagentChildren: [{ id: 'acp-claude-sub-1', mode: 'one-shot', label: 'Researcher' }],
      capabilities: { supportsResume: true, supportsPermissionModes: true },
    }

    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.sessions && !init) {
        return { sessions: [enrichedSummary] }
      }
      if (path === METIS_RUNTIME_ROUTES.sessions && init?.method === 'POST') {
        return { ok: true, sessionId: 'acp-claude-1', session: enrichedSummary }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionPrompt) {
        return { ok: true, accepted: true, sessionId: 'acp-claude-1' }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionPermission) {
        return {
          ok: true,
          sessionId: 'acp-claude-1',
          requestId: 'perm-1',
          decision: 'allow_session',
          session: { ...enrichedSummary, state: 'running', pendingPermissions: [] },
        }
      }
      if (path.startsWith(METIS_RUNTIME_ROUTES.sessionAttachment)) {
        return {
          ok: true,
          attachment: {
            type: 'image',
            attachmentId: 'att-99',
            mediaType: 'image/png',
            bytes: 1024,
            width: 320,
            height: 240,
            name: 'screen.png',
          },
          data: 'iVBORw0KGgo=',
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionConfig) {
        return {
          ok: true,
          sessionId: 'acp-claude-1',
          model: 'claude-opus-4',
          configOptions: enrichedSummary.configOptions,
          session: enrichedSummary,
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionArchive) {
        return {
          ok: true,
          sessionId: 'acp-claude-1',
          session: { ...enrichedSummary, archived: true, state: 'archived', archivedAtMs: 1700000005000 },
          affectedSessionIds: ['acp-claude-1', 'acp-claude-sub-1'],
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionRestore) {
        return {
          ok: true,
          sessionId: 'acp-claude-1',
          session: enrichedSummary,
          affectedSessionIds: ['acp-claude-1', 'acp-claude-sub-1'],
        }
      }
      if (path.startsWith(METIS_RUNTIME_ROUTES.sessionEvents)) {
        return {
          sessionId: 'acp-claude-1',
          protocol: 'acp',
          lastSeq: 3,
          hasMore: false,
          pendingPermissions: enrichedSummary.pendingPermissions,
          configOptions: enrichedSummary.configOptions,
          usage: enrichedSummary.usage,
          lastTelemetry: enrichedSummary.lastTelemetry,
          subagentChildren: enrichedSummary.subagentChildren,
          subagentTiming: enrichedSummary.subagentTiming,
          subagentLabel: enrichedSummary.subagentLabel,
          subagentName: enrichedSummary.subagentName,
          subagentCanCancel: true,
          session: enrichedSummary,
          engine: {
            engineId: 'acp:claude',
            displayName: 'Claude Code',
            protocol: 'acp',
            tier: { id: 'pro', name: 'Pro' },
            quotaCooldownUntilMs: 1700000099000,
          },
          events: [
            {
              seq: 1,
              kind: 'tool_call',
              callId: 'tc-1',
              name: 'bash',
              toolKind: 'execute',
              status: 'done',
              rawInput: { cmd: 'pnpm test' },
              rawOutput: { exitCode: 0 },
              timestampMs: 100,
            },
            {
              seq: 2,
              kind: 'usage',
              contextUsedTokens: 1500,
              contextWindowTokens: 200000,
              cacheReadTokens: 900,
              cacheWriteTokens: 100,
              cacheHitPct: 60,
              tokPerSec: 38.4,
              ttftMs: 210,
              llmMs: 1100,
              toolMs: 300,
              durationMs: 1400,
              stopReason: 'end_turn',
              timestampMs: 110,
            },
            {
              seq: 3,
              kind: 'subagent',
              childSessionId: 'acp-claude-sub-1',
              driverChildSessionId: 'sub-1',
              title: 'Researcher',
              description: 'Inspects tests',
              cwd: '/repo',
              state: 'running',
              subagentMode: 'one-shot',
              canCancel: true,
              source: 'protocol',
              model: 'claude-sonnet-4',
              effort: 'high',
              usage: { contextUsedTokens: 400, contextWindowTokens: 200000 },
              timestampMs: 120,
            },
          ],
        }
      }
      return {}
    })

    const client = createMetisRuntimeClient(transport)

    const listed = await client.listSessions()
    assert.equal(listed.sessions[0]?.workspaceId, 'ws-1')
    assert.equal(listed.sessions[0]?.pinned, true)
    assert.equal(listed.sessions[0]?.isWorktree, true)
    assert.equal(listed.sessions[0]?.branch, 'feat/unified')
    assert.equal(listed.sessions[0]?.queuedCount, 2)
    assert.equal(listed.sessions[0]?.tier, 'Pro')
    assert.equal(listed.sessions[0]?.configOptions?.[0]?.currentValue, 'claude-sonnet-4')
    assert.equal(listed.sessions[0]?.subagentSource, 'metis-delegation')
    assert.equal(listed.sessions[0]?.pendingPermissions?.[0]?.requestId, 'perm-1')
    assert.equal(listed.sessions[0]?.usage?.cacheReadTokens, 900)
    assert.equal(listed.sessions[0]?.lastTelemetry?.tokPerSec, 38.4)
    assert.equal(listed.sessions[0]?.subagentChildren?.[0]?.id, 'acp-claude-sub-1')

    await client.createSession({
      provider: 'acp:claude',
      cwd: '/repo',
      title: 'Unified',
      additionalDirectories: ['/extra'],
      mcpServers: [{ name: 'local', command: 'node' }],
      isWorktree: true,
      mainRepoRoot: '/repo-main',
      branch: 'feat/unified',
    })
    const createBody = JSON.parse(String(calls[1]?.init?.body))
    assert.equal(createBody.title, 'Unified')
    assert.deepEqual(createBody.additionalDirectories, ['/extra'])
    assert.equal(createBody.isWorktree, true)
    assert.equal(createBody.mainRepoRoot, '/repo-main')
    assert.equal(createBody.branch, 'feat/unified')

    await client.sendPrompt({
      sessionId: 'acp-claude-1',
      text: 'Inspect file',
      resourceLinks: [{ uri: 'file:///repo/README.md', name: 'README.md', mediaType: 'text/markdown' }],
    })
    const promptBody = JSON.parse(String(calls[2]?.init?.body))
    assert.deepEqual(promptBody.resourceLinks, [
      { uri: 'file:///repo/README.md', name: 'README.md', mediaType: 'text/markdown' },
    ])

    const permRes = await client.respondPermission({
      sessionId: 'acp-claude-1',
      requestId: 'perm-1',
      decision: 'allow_session',
      rememberSession: true,
    })
    assert.equal(permRes.ok, true)
    assert.equal(permRes.decision, 'allow_session')
    assert.equal(permRes.session?.state, 'running')
    assert.deepEqual(permRes.session?.pendingPermissions, [])

    const attRes = await client.getSessionAttachment({
      sessionId: 'acp-claude-1',
      attachmentId: 'att-99',
    })
    assert.equal(attRes.ok, true)
    assert.equal(attRes.attachment.attachmentId, 'att-99')
    assert.equal(attRes.data, 'iVBORw0KGgo=')

    const cfgRes = await client.setSessionConfig({
      sessionId: 'acp-claude-1',
      model: 'claude-opus-4',
    })
    assert.equal(cfgRes.configOptions?.[0]?.id, 'model')
    assert.equal(cfgRes.session?.sessionId, 'acp-claude-1')

    const archRes = await client.archiveSession({ sessionId: 'acp-claude-1', stopActivity: true })
    assert.equal(archRes.session?.archived, true)
    assert.equal(archRes.session?.archivedAtMs, 1700000005000)
    assert.deepEqual(archRes.affectedSessionIds, ['acp-claude-1', 'acp-claude-sub-1'])

    const restRes = await client.restoreSession({ sessionId: 'acp-claude-1' })
    assert.equal(restRes.session?.archived, false)
    assert.deepEqual(restRes.affectedSessionIds, ['acp-claude-1', 'acp-claude-sub-1'])

    const evRes = await client.getSessionEvents({ sessionId: 'acp-claude-1' })
    assert.equal(evRes.pendingPermissions?.[0]?.requestId, 'perm-1')
    assert.equal(evRes.configOptions?.[0]?.id, 'model')
    assert.equal(evRes.usage?.cacheReadTokens, 900)
    assert.equal(evRes.lastTelemetry?.durationMs, 1400)
    assert.equal(evRes.subagentChildren?.[0]?.id, 'acp-claude-sub-1')
    assert.equal(evRes.subagentTiming?.settledMs, 500)
    assert.equal(evRes.subagentLabel, 'Parent')
    assert.equal(evRes.subagentName, 'Main Agent')
    assert.equal(evRes.subagentCanCancel, true)
    assert.equal(evRes.session?.engineDisplayName, 'Claude Code')
    assert.equal(evRes.engine?.tier?.name, 'Pro')
    assert.equal(evRes.events.length, 3)
    if (evRes.events[0]?.kind === 'tool_call') {
      assert.equal(evRes.events[0].toolKind, 'execute')
      assert.deepEqual(evRes.events[0].rawInput, { cmd: 'pnpm test' })
      assert.deepEqual(evRes.events[0].rawOutput, { exitCode: 0 })
    }
    if (evRes.events[1]?.kind === 'usage') {
      assert.equal(evRes.events[1].tokPerSec, 38.4)
      assert.equal(evRes.events[1].cacheHitPct, 60)
      assert.equal(evRes.events[1].stopReason, 'end_turn')
    }
    if (evRes.events[2]?.kind === 'subagent') {
      assert.equal(evRes.events[2].childSessionId, 'acp-claude-sub-1')
      assert.equal(evRes.events[2].driverChildSessionId, 'sub-1')
      assert.equal(evRes.events[2].state, 'running')
      assert.equal(evRes.events[2].usage?.contextUsedTokens, 400)
    }

    await assert.rejects(
      () =>
        client.respondPermission({
          sessionId: 'acp-claude-1',
          requestId: 'perm-1',
          decision: 'bogus' as 'reject',
        }),
      /permission decision/u,
    )
    await assert.rejects(
      () =>
        client.respondPermission({
          sessionId: 'acp-claude-1',
          requestId: '   ',
          decision: 'reject',
        }),
      /requestId/u,
    )
  })

  it('serializes long-poll waitMs, includeMeta=0, metaVersion, forwards AbortSignal, and preserves metaVersion', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    const client = createMetisRuntimeClient({
      async fetchJson(path, init) {
        calls.push({ path, init })
        return {
          sessionId: 's-lp',
          protocol: 'acp',
          events: [],
          lastSeq: 12,
          hasMore: false,
          state: 'idle',
          metaVersion: 'v-abc123',
        }
      },
    })

    const ac = new AbortController()
    const res = await client.getSessionEvents(
      {
        sessionId: 's-lp',
        sinceSeq: 12,
        limit: 50,
        waitMs: 20_000,
        includeMeta: false,
        metaVersion: 'v-prev',
      },
      { signal: ac.signal },
    )

    assert.equal(res.metaVersion, 'v-abc123')
    assert.equal(calls.length, 1)
    assert.equal(
      calls[0]?.path,
      '/api/metis/sessions/events?sessionId=s-lp&sinceSeq=12&limit=50&waitMs=20000&includeMeta=0&metaVersion=v-prev',
    )
    assert.equal(calls[0]?.init?.signal, ac.signal)
  })
})

describe('M4 unified engine auth, controlled auth terminal, and capabilities normalization', () => {
  it('builds encoded engine auth and terminal paths and validates required IDs', () => {
    assert.equal(
      buildEngineAuthStatusPath({ engineId: 'acp:codex' }),
      '/api/metis/runtime/auth/status?engineId=acp%3Acodex',
    )
    assert.equal(
      buildEngineAuthStatusPath({ engineId: 'acp:codex', refresh: true }),
      '/api/metis/runtime/auth/status?engineId=acp%3Acodex&refresh=1',
    )
    assert.equal(
      buildEngineAuthStatusPath({ engineId: 'acp:codex', refresh: false }),
      '/api/metis/runtime/auth/status?engineId=acp%3Acodex',
    )
    assert.throws(() => buildEngineAuthStatusPath({ engineId: '   ' }), /engineId/u)

    assert.equal(
      buildAuthTerminalPollPath({ loginSessionId: 'login/1 a' }),
      '/api/metis/runtime/auth/terminal?loginSessionId=login%2F1+a',
    )
    assert.equal(
      buildAuthTerminalPollPath({ loginSessionId: 'login-1', afterSeq: 7.9 }),
      '/api/metis/runtime/auth/terminal?loginSessionId=login-1&afterSeq=7',
    )
    assert.equal(
      buildAuthTerminalPollPath({ loginSessionId: 'login-1', afterSeq: 0 }),
      '/api/metis/runtime/auth/terminal?loginSessionId=login-1&afterSeq=0',
    )
    assert.throws(() => buildAuthTerminalPollPath({ loginSessionId: '' }), /loginSessionId/u)

    assert.equal(
      buildAuthTerminalCancelPath({ loginSessionId: 'login/1 a' }),
      '/api/metis/runtime/auth/terminal?loginSessionId=login%2F1+a',
    )
    assert.throws(() => buildAuthTerminalCancelPath({ loginSessionId: '  ' }), /loginSessionId/u)
  })

  it('supports getEngineAuthStatus, authenticateEngine, logoutEngine, and auth terminal lifecycle with URL sanitization', async () => {
    let loginCallCount = 0
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path.startsWith(METIS_RUNTIME_ROUTES.engineAuthStatus)) {
        return {
          status: {
            engineId: 'acp:codex',
            supported: true,
            state: 'AUTHENTICATED',
            accounts: [
              {
                id: 'acct-1',
                label: 'Dev Account',
                email: 'dev@example.com',
                plan: 'Pro',
                active: true,
              },
              { email: 'fallback@example.com' },
              {},
            ],
            authMethods: [
              {
                id: 'oauth',
                name: 'Browser OAuth',
                description: 'Sign in in browser',
                type: 'agent',
                args: ['login', '--browser'],
                env: { SECRET_TOKEN: 'must-never-leak' },
              },
              { id: '   ', name: 'invalid' },
            ],
            checkedAtMs: 1700000100000,
          },
        }
      }
      if (path === METIS_RUNTIME_ROUTES.engineAuthenticate && init?.method === 'POST') {
        loginCallCount += 1
        if (loginCallCount === 1) {
          return {
            ok: true,
            supported: true,
            mode: 'agent',
            verificationUrl: 'https://auth.example.com/device?code=ABCD',
            message: 'Complete verification in browser',
            status: {
              engineId: 'acp:codex',
              supported: true,
              state: 'unauthenticated',
              accounts: [],
              authMethods: [{ id: 'oauth', name: 'Browser OAuth', type: 'agent' }],
              checkedAtMs: 1700000101000,
            },
          }
        }
        if (loginCallCount === 2) {
          return {
            ok: true,
            supported: true,
            mode: 'agent',
            verificationUrl: 'http://127.0.0.1:4123/oauth/callback',
          }
        }
        if (loginCallCount === 3) {
          return {
            ok: true,
            supported: true,
            mode: 'agent',
            verificationUrl: 'javascript:alert(1)',
          }
        }
        if (loginCallCount === 4) {
          return {
            ok: true,
            supported: true,
            mode: 'agent',
            verificationUrl: 'http://evil.example.com/phish',
          }
        }
        if (loginCallCount === 5) {
          return {
            ok: true,
            supported: true,
            mode: 'terminal',
            terminalSession: {
              loginSessionId: 'login-term-1',
              engineId: 'acp:codex',
              methodId: 'cli-login',
              state: 'RUNNING',
              output: 'Enter one-time code: ',
              outputSeq: 1,
              truncated: false,
              exitCode: null,
              startedAtMs: 1700000102000,
              updatedAtMs: 1700000102500,
            },
          }
        }
        return {
          ok: false,
          supported: false,
          mode: 'agent',
          message: 'Auth not supported for this engine',
        }
      }
      if (path === METIS_RUNTIME_ROUTES.engineLogout && init?.method === 'POST') {
        return {
          ok: true,
          supported: true,
          status: {
            engineId: 'acp:codex',
            supported: true,
            state: 'unauthenticated',
            accounts: [],
            authMethods: [{ id: 'oauth', name: 'Browser OAuth' }],
            checkedAtMs: 1700000109000,
          },
          message: 'Logged out',
        }
      }
      if (path.startsWith(METIS_RUNTIME_ROUTES.engineAuthTerminal) && !init) {
        return {
          terminalSession: {
            loginSessionId: 'login-term-1',
            engineId: 'acp:codex',
            methodId: 'cli-login',
            state: 'running',
            output: 'Waiting for confirmation...\n',
            outputSeq: 2,
            exitCode: null,
            startedAtMs: 1700000102000,
            updatedAtMs: 1700000103000,
          },
        }
      }
      if (path === METIS_RUNTIME_ROUTES.engineAuthTerminal && init?.method === 'POST') {
        return {
          terminalSession: {
            loginSessionId: 'login-term-1',
            engineId: 'acp:codex',
            methodId: 'cli-login',
            state: 'exited',
            output: 'Signed in!\n',
            outputSeq: 3,
            exitCode: 0,
            startedAtMs: 1700000102000,
            updatedAtMs: 1700000104000,
          },
          authStatus: {
            engineId: 'acp:codex',
            supported: true,
            state: 'authenticated',
            accounts: [{ label: 'Dev Account', active: true }],
            authMethods: [],
            checkedAtMs: 1700000104000,
          },
        }
      }
      if (path.startsWith(METIS_RUNTIME_ROUTES.engineAuthTerminal) && init?.method === 'DELETE') {
        return {
          terminalSession: {
            loginSessionId: 'login-term-1',
            engineId: 'acp:codex',
            methodId: 'cli-login',
            state: 'cancelled',
            output: '',
            outputSeq: 4,
            exitCode: null,
            errorMessage: 'Cancelled by user',
            startedAtMs: 1700000102000,
            updatedAtMs: 1700000105000,
          },
        }
      }
      return {}
    })

    const client = createMetisRuntimeClient(transport)

    const statusRes = await client.getEngineAuthStatus({ engineId: 'acp:codex', refresh: true })
    assert.equal(
      calls[0]?.path,
      '/api/metis/runtime/auth/status?engineId=acp%3Acodex&refresh=1',
    )
    assert.equal(statusRes.status.state, 'authenticated')
    assert.equal(statusRes.status.accounts.length, 2)
    assert.equal(statusRes.status.accounts[1]?.label, 'fallback@example.com')
    assert.deepEqual(statusRes.status.authMethods, [
      {
        id: 'oauth',
        name: 'Browser OAuth',
        description: 'Sign in in browser',
        type: 'agent',
        args: ['login', '--browser'],
      },
    ])
    assert.equal('env' in (statusRes.status.authMethods[0] as unknown as Record<string, unknown>), false)

    // 1. Safe https:// verificationUrl
    const authHttps = await client.authenticateEngine({ engineId: 'acp:codex', methodId: 'oauth' })
    assert.equal(calls[1]?.path, METIS_RUNTIME_ROUTES.engineAuthenticate)
    assert.equal(calls[1]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), {
      engineId: 'acp:codex',
      methodId: 'oauth',
    })
    assert.equal(authHttps.ok, true)
    assert.equal(authHttps.mode, 'agent')
    assert.equal(authHttps.verificationUrl, 'https://auth.example.com/device?code=ABCD')

    // 2. Allowed loopback http:// verificationUrl
    const authLoopback = await client.authenticateEngine({
      engineId: 'acp:codex',
      methodId: 'oauth',
    })
    assert.equal(authLoopback.verificationUrl, 'http://127.0.0.1:4123/oauth/callback')

    // 3. Disallowed javascript: verificationUrl stripped
    const authJs = await client.authenticateEngine({ engineId: 'acp:codex', methodId: 'oauth' })
    assert.equal(authJs.verificationUrl, undefined)

    // 4. Disallowed remote http:// verificationUrl stripped
    const authEvilHttp = await client.authenticateEngine({
      engineId: 'acp:codex',
      methodId: 'oauth',
    })
    assert.equal(authEvilHttp.verificationUrl, undefined)

    // 5. Terminal auth mode
    const authTerminal = await client.authenticateEngine({
      engineId: 'acp:codex',
      methodId: 'cli-login',
    })
    assert.equal(authTerminal.mode, 'terminal')
    assert.equal(authTerminal.terminalSession?.loginSessionId, 'login-term-1')
    assert.equal(authTerminal.terminalSession?.state, 'running')
    assert.equal(authTerminal.terminalSession?.exitCode, null)

    // 6. Structured unsupported response (ok: false, supported: false) returned without throwing
    const authUnsupported = await client.authenticateEngine({
      engineId: 'dsh',
      methodId: 'none',
    })
    assert.deepEqual(authUnsupported, {
      ok: false,
      supported: false,
      mode: 'agent',
      message: 'Auth not supported for this engine',
    })

    // 7. Logout
    const logoutRes = await client.logoutEngine({ engineId: 'acp:codex' })
    assert.equal(calls[7]?.path, METIS_RUNTIME_ROUTES.engineLogout)
    assert.equal(calls[7]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[7]?.init?.body)), { engineId: 'acp:codex' })
    assert.equal(logoutRes.ok, true)
    assert.equal(logoutRes.supported, true)
    assert.equal(logoutRes.status?.state, 'unauthenticated')
    assert.equal(logoutRes.message, 'Logged out')

    // 8. Poll auth terminal
    const pollRes = await client.pollAuthTerminal({
      loginSessionId: 'login-term-1',
      afterSeq: 1,
    })
    assert.equal(
      calls[8]?.path,
      '/api/metis/runtime/auth/terminal?loginSessionId=login-term-1&afterSeq=1',
    )
    assert.equal(pollRes.terminalSession.outputSeq, 2)
    assert.equal(pollRes.terminalSession.state, 'running')

    // 9. Write auth terminal (preserves raw whitespace/newlines)
    const writeRes = await client.writeAuthTerminal({
      loginSessionId: 'login-term-1',
      input: '  123456\n',
    })
    assert.equal(calls[9]?.path, METIS_RUNTIME_ROUTES.engineAuthTerminal)
    assert.equal(calls[9]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[9]?.init?.body)), {
      loginSessionId: 'login-term-1',
      input: '  123456\n',
    })
    assert.equal(writeRes.terminalSession.state, 'exited')
    assert.equal(writeRes.terminalSession.exitCode, 0)
    assert.equal(writeRes.authStatus?.state, 'authenticated')

    // 10. Cancel auth terminal
    const cancelRes = await client.cancelAuthTerminal({ loginSessionId: 'login-term-1' })
    assert.equal(
      calls[10]?.path,
      '/api/metis/runtime/auth/terminal?loginSessionId=login-term-1',
    )
    assert.equal(calls[10]?.init?.method, 'DELETE')
    assert.equal(cancelRes.terminalSession.state, 'cancelled')
    assert.equal(cancelRes.terminalSession.errorMessage, 'Cancelled by user')

    // Validation errors
    await assert.rejects(() => client.getEngineAuthStatus({ engineId: ' ' }), /engineId/u)
    await assert.rejects(
      () => client.authenticateEngine({ engineId: 'acp:codex', methodId: '  ' }),
      /methodId/u,
    )
    await assert.rejects(() => client.logoutEngine({ engineId: '' }), /engineId/u)
    await assert.rejects(() => client.pollAuthTerminal({ loginSessionId: ' ' }), /loginSessionId/u)
    await assert.rejects(
      () => client.writeAuthTerminal({ loginSessionId: '', input: '\n' }),
      /loginSessionId/u,
    )
    await assert.rejects(
      () => client.cancelAuthTerminal({ loginSessionId: '  ' }),
      /loginSessionId/u,
    )
  })

  it('preserves extended capabilities and authStatus on listEngines, listSessions, and getSessionEvents', async () => {
    const extendedCaps = {
      supportsQueue: true,
      supportsSteer: false,
      supportsFork: true,
      supportsDelete: true,
      supportsResume: true,
      supportsQuestions: true,
      supportsPermissionModes: true,
      supportsTurnDiff: false,
      supportsSubagentCancel: true,
      supportsCompact: true,
      imageInput: true,
      fileUpload: false,
      supportsRewind: true,
      supportsCursorFork: true,
      rewindsFiles: true,
      supportsAuthStatus: true,
      supportsLogout: true,
      supportsSessionOptions: true,
      supportsAdditionalDirectories: true,
      supportsStdioMcp: true,
      supportsHttpMcp: false,
    }
    const authStatus = {
      engineId: 'acp:claude',
      supported: true,
      state: 'authenticated',
      accounts: [{ id: 'a1', label: 'Alice', email: 'alice@example.com', active: true }],
      authMethods: [{ id: 'oauth', name: 'OAuth', type: 'agent' }],
      checkedAtMs: 1700000200000,
    }

    const { transport } = makeMockTransport((path) => {
      if (path === METIS_RUNTIME_ROUTES.engines) {
        return {
          engines: [
            {
              engineId: 'acp:claude',
              displayName: 'Claude Code',
              protocol: 'acp',
              available: true,
              capabilities: extendedCaps,
              authStatus,
            },
          ],
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessions) {
        return {
          sessions: [
            {
              sessionId: 'acp-claude-9',
              engineId: 'acp:claude',
              protocol: 'acp',
              cwd: '/repo',
              state: 'idle',
              archived: false,
              capabilities: extendedCaps,
            },
          ],
        }
      }
      return {
        sessionId: 'acp-claude-9',
        protocol: 'acp',
        lastSeq: 1,
        hasMore: false,
        events: [],
        capabilities: extendedCaps,
        session: {
          sessionId: 'acp-claude-9',
          engineId: 'acp:claude',
          protocol: 'acp',
          cwd: '/repo',
          state: 'idle',
          archived: false,
          capabilities: extendedCaps,
        },
        engine: {
          engineId: 'acp:claude',
          displayName: 'Claude Code',
          protocol: 'acp',
          capabilities: extendedCaps,
          authStatus,
        },
      }
    })

    const client = createMetisRuntimeClient(transport)

    const enginesRes = await client.listEngines()
    assert.deepEqual(enginesRes.engines[0]?.capabilities, extendedCaps)
    assert.deepEqual(enginesRes.engines[0]?.authStatus, authStatus)

    const sessionsRes = await client.listSessions()
    assert.deepEqual(sessionsRes.sessions[0]?.capabilities, extendedCaps)

    const eventsRes = await client.getSessionEvents({ sessionId: 'acp-claude-9' })
    assert.deepEqual(eventsRes.capabilities, extendedCaps)
    assert.deepEqual(eventsRes.session?.capabilities, extendedCaps)
    assert.deepEqual(eventsRes.engine?.capabilities, extendedCaps)
    assert.deepEqual(eventsRes.engine?.authStatus, authStatus)
  })

  it('supports forkSession, rewindSession, cursor_update normalization, and fork lineage on session summaries', async () => {
    const forkResponses: unknown[] = [
      {
        ok: true,
        supported: true,
        session: {
          sessionId: 'acp-claude-fork-1',
          engineId: 'acp:claude',
          protocol: 'acp',
          cwd: '/repo-fork',
          title: 'Branch A',
          state: 'idle',
          archived: false,
          forkedFromSessionId: 'acp-claude-1',
          forkedAtSeq: 12,
          forkedAtCursorId: 'cur-12',
          latestCursorId: 'cur-12',
          capabilities: { supportsFork: true, supportsRewind: true, supportsCursorFork: true },
        },
      },
      {
        ok: false,
        supported: false,
        message: 'Fork is not supported by this engine',
      },
    ]
    const rewindResponses: unknown[] = [
      {
        ok: true,
        supported: true,
        sessionId: 'acp-claude-fork-1',
        cursorId: 'cur-10',
        rewindsFiles: true,
        truncatedFromSeq: 11,
        configOptions: [
          { id: 'model', name: 'Model', type: 'select', currentValue: 'claude-sonnet-4-6' },
        ],
        session: {
          sessionId: 'acp-claude-fork-1',
          engineId: 'acp:claude',
          protocol: 'acp',
          cwd: '/repo-fork',
          state: 'idle',
          archived: false,
          forkedFromSessionId: 'acp-claude-1',
          forkedAtSeq: 12,
          forkedAtCursorId: 'cur-12',
          latestCursorId: 'cur-10',
          capabilities: { supportsFork: true, supportsRewind: true, rewindsFiles: true },
        },
        message: 'Rewound session',
      },
      {
        ok: false,
        supported: false,
        message: 'Rewind is not supported',
      },
    ]
    let forkIdx = 0
    let rewindIdx = 0

    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.sessionFork && init?.method === 'POST') {
        return forkResponses[forkIdx++]
      }
      if (path === METIS_RUNTIME_ROUTES.sessionRewind && init?.method === 'POST') {
        return rewindResponses[rewindIdx++]
      }
      if (path === METIS_RUNTIME_ROUTES.sessions) {
        return {
          sessions: [
            {
              sessionId: 'acp-claude-fork-1',
              engineId: 'acp:claude',
              protocol: 'acp',
              cwd: '/repo-fork',
              state: 'idle',
              archived: false,
              forkedFromSessionId: 'acp-claude-1',
              forkedAtSeq: 12,
              forkedAtCursorId: 'cur-12',
              latestCursorId: 'cur-14',
              capabilities: { supportsFork: true },
            },
          ],
        }
      }
      if (path.startsWith(METIS_RUNTIME_ROUTES.sessionEvents)) {
        return {
          sessionId: 'acp-claude-fork-1',
          protocol: 'acp',
          lastSeq: 15,
          hasMore: false,
          events: [
            {
              seq: 14,
              kind: 'cursor_update',
              cursorId: 'cur-14',
              messageId: 'msg-7',
              turnIndex: 3,
              timestampMs: 1700000500000,
            },
            {
              seq: 15,
              kind: 'cursor_update',
              cursorId: '   ',
              timestampMs: 1700000500001,
            },
          ],
          session: {
            sessionId: 'acp-claude-fork-1',
            engineId: 'acp:claude',
            protocol: 'acp',
            cwd: '/repo-fork',
            state: 'idle',
            archived: false,
            forkedFromSessionId: 'acp-claude-1',
            forkedAtSeq: 12,
            forkedAtCursorId: 'cur-12',
            latestCursorId: 'cur-14',
            capabilities: { supportsFork: true },
          },
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    const client = createMetisRuntimeClient(transport)

    const forkRes = await client.forkSession({
      sessionId: 'acp-claude-1',
      cursorId: 'cur-12',
      atSeq: 12,
      allowMigration: true,
      title: 'Branch A',
      cwd: '/repo-fork',
      additionalDirectories: ['/extra'],
      mcpServers: [{ name: 'docs', command: 'mcp-docs' }],
    })
    assert.equal(calls[0]?.path, METIS_RUNTIME_ROUTES.sessionFork)
    assert.equal(calls[0]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      sessionId: 'acp-claude-1',
      cursorId: 'cur-12',
      atSeq: 12,
      allowMigration: true,
      title: 'Branch A',
      cwd: '/repo-fork',
      additionalDirectories: ['/extra'],
      mcpServers: [{ name: 'docs', command: 'mcp-docs' }],
    })
    assert.equal(forkRes.ok, true)
    assert.equal(forkRes.supported, true)
    assert.equal(forkRes.sessionId, 'acp-claude-fork-1')
    assert.equal(forkRes.forkedFromSessionId, 'acp-claude-1')
    assert.equal(forkRes.forkedAtSeq, 12)
    assert.equal(forkRes.forkedAtCursorId, 'cur-12')
    assert.equal(forkRes.session?.latestCursorId, 'cur-12')

    const forkUnsupported = await client.forkSession({ sessionId: 'dsh-1' })
    assert.deepEqual(forkUnsupported, {
      ok: false,
      supported: false,
      message: 'Fork is not supported by this engine',
    })

    const rewindRes = await client.rewindSession({
      sessionId: 'acp-claude-fork-1',
      cursorId: 'cur-10',
      messageId: 'msg-5',
    })
    assert.equal(calls[2]?.path, METIS_RUNTIME_ROUTES.sessionRewind)
    assert.equal(calls[2]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), {
      sessionId: 'acp-claude-fork-1',
      cursorId: 'cur-10',
      messageId: 'msg-5',
    })
    assert.equal(rewindRes.ok, true)
    assert.equal(rewindRes.supported, true)
    assert.equal(rewindRes.sessionId, 'acp-claude-fork-1')
    assert.equal(rewindRes.cursorId, 'cur-10')
    assert.equal(rewindRes.rewindsFiles, true)
    assert.equal(rewindRes.truncatedFromSeq, 11)
    assert.equal(rewindRes.configOptions?.[0]?.currentValue, 'claude-sonnet-4-6')
    assert.equal(rewindRes.session?.latestCursorId, 'cur-10')
    assert.equal(rewindRes.message, 'Rewound session')

    const rewindUnsupported = await client.rewindSession({ sessionId: 'dsh-1' })
    assert.deepEqual(rewindUnsupported, {
      ok: false,
      supported: false,
      sessionId: 'dsh-1',
      message: 'Rewind is not supported',
    })

    const listRes = await client.listSessions()
    assert.equal(listRes.sessions[0]?.forkedFromSessionId, 'acp-claude-1')
    assert.equal(listRes.sessions[0]?.forkedAtSeq, 12)
    assert.equal(listRes.sessions[0]?.forkedAtCursorId, 'cur-12')
    assert.equal(listRes.sessions[0]?.latestCursorId, 'cur-14')

    const eventsRes = await client.getSessionEvents({ sessionId: 'acp-claude-fork-1' })
    assert.equal(eventsRes.events.length, 1)
    assert.deepEqual(eventsRes.events[0], {
      seq: 14,
      sessionId: 'acp-claude-fork-1',
      protocol: 'acp',
      timestampMs: 1700000500000,
      kind: 'cursor_update',
      cursorId: 'cur-14',
      messageId: 'msg-7',
      turnIndex: 3,
    })
    assert.equal(eventsRes.session?.forkedFromSessionId, 'acp-claude-1')
    assert.equal(eventsRes.session?.latestCursorId, 'cur-14')

    // Validation errors
    await assert.rejects(() => client.forkSession({ sessionId: '  ' }), /sessionId/u)
    await assert.rejects(
      () => client.forkSession({ sessionId: 'acp-claude-1', atSeq: -1 }),
      /atSeq/u,
    )
    await assert.rejects(() => client.rewindSession({ sessionId: '' }), /sessionId/u)
  })

  it('normalizes M6 MCP catalog (stripping secrets), engine defaults, and session additionalDirectories/mcpServerNames', async () => {
    let postCallCount = 0
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.mcpCatalog && !init) {
        return {
          servers: [
            {
              name: '  filesystem  ',
              transport: 'STDIO',
              enabled: true,
              status: 'connected',
              toolsCount: 6,
              estimatedSchemaBytes: 4096,
              // Sensitive fields that MUST be stripped defensively
              env: { API_TOKEN: 'secret-value' },
              headers: { Authorization: 'Bearer super-secret' },
              command: '/usr/local/bin/mcp-fs',
              args: ['--secret'],
              url: 'https://internal.example/mcp?token=abc',
            },
            {
              name: 'filesystem',
              transport: 'stdio',
              toolsCount: 99,
            },
            {
              name: 'docs-http',
              transport: 'http',
              enabled: false,
              status: 'error',
              errorMessage: 'Auth failed',
              headers: { 'X-Api-Key': 'secret-key' },
            },
            {
              name: 'invalid-transport',
              transport: 'grpc',
            },
            {
              name: '   ',
              transport: 'sse',
            },
          ],
          engines: {
            'acp:codex': {
              maxMcpSchemaBytes: 12288,
              defaultServerNames: ['filesystem', 'filesystem', '  '],
            },
            'acp:claude': {
              maxMcpSchemaBytes: 0,
              defaultServerNames: [],
            },
          },
        }
      }
      if (path === METIS_RUNTIME_ROUTES.mcpCatalog && init?.method === 'POST') {
        postCallCount += 1
        if (postCallCount === 1) {
          return {
            ok: true,
            engineId: 'acp:codex',
            serverNames: ['filesystem'],
            totalEstimatedBytes: 4096,
            maxMcpSchemaBytes: 12288,
          }
        }
        return {
          ok: false,
          engineId: 'acp:codex',
          serverNames: ['filesystem', 'docs-http'],
          totalEstimatedBytes: 16384,
          maxMcpSchemaBytes: 12288,
          message: 'Schema budget exceeded',
        }
      }
      if (path === METIS_RUNTIME_ROUTES.engines) {
        return {
          engines: [
            {
              engineId: 'acp:codex',
              displayName: 'Codex ACP',
              protocol: 'acp',
              available: true,
              maxMcpSchemaBytes: 12288,
              defaultMcpServerNames: ['filesystem', 'filesystem'],
              capabilities: {
                supportsAdditionalDirectories: true,
                supportsStdioMcp: true,
                supportsHttpMcp: false,
              },
            },
            {
              engineId: 'acp:claude',
              displayName: 'Claude Code',
              protocol: 'acp',
              available: true,
              defaultMcpServerNames: [],
              capabilities: { supportsStdioMcp: true, supportsHttpMcp: true },
            },
          ],
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessions && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        return {
          ok: true,
          sessionId: 'acp-m6-1',
          session: {
            sessionId: 'acp-m6-1',
            engineId: 'acp:codex',
            protocol: 'acp',
            cwd: '/repo',
            state: 'idle',
            archived: false,
            additionalDirectories: body.additionalDirectories ?? ['/shared/lib'],
            mcpServerNames: body.mcpServerNames ?? ['filesystem'],
            capabilities: { supportsAdditionalDirectories: true, supportsStdioMcp: true },
          },
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    const client = createMetisRuntimeClient(transport)

    // 1. getMcpCatalog strips secrets & deduplicates
    const catalog = await client.getMcpCatalog()
    assert.equal(calls[0]?.path, METIS_RUNTIME_ROUTES.mcpCatalog)
    assert.deepEqual(catalog, {
      servers: [
        {
          name: 'filesystem',
          transport: 'stdio',
          enabled: true,
          status: 'connected',
          toolsCount: 6,
          estimatedSchemaBytes: 4096,
        },
        {
          name: 'docs-http',
          transport: 'http',
          enabled: false,
          status: 'error',
          errorMessage: 'Auth failed',
        },
      ],
      engines: {
        'acp:codex': {
          maxMcpSchemaBytes: 12288,
          defaultServerNames: ['filesystem'],
        },
        'acp:claude': {
          defaultServerNames: [],
        },
      },
    })
    const serializedCatalog = JSON.stringify(catalog)
    assert.equal(serializedCatalog.includes('secret-value'), false)
    assert.equal(serializedCatalog.includes('super-secret'), false)
    assert.equal(serializedCatalog.includes('secret-key'), false)
    assert.equal(serializedCatalog.includes('/usr/local/bin/mcp-fs'), false)
    assert.equal(serializedCatalog.includes('internal.example'), false)

    // 2. setEngineMcpDefaults (ok: true & ok: false budget rejection)
    const saved = await client.setEngineMcpDefaults({
      engineId: 'acp:codex',
      serverNames: ['filesystem', 'filesystem', '  '],
    })
    assert.equal(calls[1]?.path, METIS_RUNTIME_ROUTES.mcpCatalog)
    assert.equal(calls[1]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), {
      engineId: 'acp:codex',
      serverNames: ['filesystem'],
    })
    assert.deepEqual(saved, {
      ok: true,
      engineId: 'acp:codex',
      serverNames: ['filesystem'],
      totalEstimatedBytes: 4096,
      maxMcpSchemaBytes: 12288,
    })

    const rejected = await client.setEngineMcpDefaults({
      engineId: 'acp:codex',
      serverNames: ['filesystem', 'docs-http'],
    })
    assert.deepEqual(rejected, {
      ok: false,
      engineId: 'acp:codex',
      serverNames: ['filesystem', 'docs-http'],
      totalEstimatedBytes: 16384,
      maxMcpSchemaBytes: 12288,
      message: 'Schema budget exceeded',
    })

    // 3. listEngines preserves maxMcpSchemaBytes & defaultMcpServerNames
    const engines = await client.listEngines()
    assert.equal(engines.engines[0]?.maxMcpSchemaBytes, 12288)
    assert.deepEqual(engines.engines[0]?.defaultMcpServerNames, ['filesystem'])
    assert.equal(engines.engines[1]?.maxMcpSchemaBytes, undefined)
    assert.deepEqual(engines.engines[1]?.defaultMcpServerNames, [])

    // 4. createSession preserves mcpServerNames (including explicit empty []) & summary fields
    const createdWithMcp = await client.createSession({
      provider: 'acp:codex',
      cwd: '/repo',
      additionalDirectories: ['/shared/lib'],
      mcpServerNames: ['filesystem', 'filesystem'],
    })
    assert.deepEqual(JSON.parse(String(calls[4]?.init?.body)), {
      provider: 'acp:codex',
      cwd: '/repo',
      additionalDirectories: ['/shared/lib'],
      mcpServerNames: ['filesystem'],
    })
    assert.deepEqual(createdWithMcp.session?.additionalDirectories, ['/shared/lib'])
    assert.deepEqual(createdWithMcp.session?.mcpServerNames, ['filesystem'])

    const createdOptOutMcp = await client.createSession({
      provider: 'acp:codex',
      cwd: '/repo',
      mcpServerNames: [],
    })
    assert.deepEqual(JSON.parse(String(calls[5]?.init?.body)), {
      provider: 'acp:codex',
      cwd: '/repo',
      mcpServerNames: [],
    })
    assert.deepEqual(createdOptOutMcp.session?.mcpServerNames, [])

    // Validation error
    await assert.rejects(
      () => client.setEngineMcpDefaults({ engineId: '  ', serverNames: [] }),
      /engineId/u,
    )
  })

  it('supports M7 listSessionArtifacts, readSessionArtifact, artifact_update normalization, and summary/event artifact fields', async () => {
    assert.equal(
      buildSessionArtifactsPath({ sessionId: 'sess-art' }),
      '/api/metis/sessions/artifacts?sessionId=sess-art',
    )
    assert.equal(
      buildSessionArtifactsPath({ sessionId: 'sess-art', artifactId: 'art-1' }),
      '/api/metis/sessions/artifacts?sessionId=sess-art&artifactId=art-1',
    )
    assert.equal(
      buildSessionArtifactsPath({ sessionId: 'sess-art', relativePath: 'notes/plan.md' }),
      '/api/metis/sessions/artifacts?sessionId=sess-art&relativePath=notes%2Fplan.md',
    )
    assert.throws(() => buildSessionArtifactsPath({ sessionId: '   ' }), /sessionId/u)

    const rawArtifact1 = {
      id: 'art-1',
      sessionId: 'sess-art',
      name: 'plan.md',
      title: 'Implementation Plan',
      summary: 'M7 layer breakdown',
      artifactType: 'implementation_plan',
      kind: 'MARKDOWN',
      relativePath: 'plan.md',
      mimeType: 'text/markdown',
      bytes: 256,
      updatedAtMs: 1700000010000,
      revision: 'rev-1',
      source: 'AGY-BRAIN',
    }
    const rawArtifact2 = {
      id: 'art-2',
      relativePath: 'shots/preview.png',
      kind: 'image',
      mimeType: 'image/png',
      bytes: 4096,
      updatedAtMs: 1700000011000,
      source: 'metis-file',
    }

    const { transport, calls } = makeMockTransport((path) => {
      if (path === '/api/metis/sessions/artifacts?sessionId=sess-art') {
        return {
          sessionId: 'sess-art',
          artifacts: [
            rawArtifact1,
            // Duplicate id must be dropped
            { ...rawArtifact1, title: 'Duplicate' },
            rawArtifact2,
            // Malformed entries must be dropped
            { id: 'bad-kind', relativePath: 'x.bin', kind: 'pdf', source: 'agy-brain' },
            { id: 'bad-source', relativePath: 'y.md', kind: 'markdown', source: 'unknown' },
          ],
        }
      }
      if (path === '/api/metis/sessions/artifacts?sessionId=sess-art&artifactId=art-1') {
        return {
          content: {
            artifact: rawArtifact1,
            encoding: 'utf8',
            content: '# Plan\n\nDetails',
            truncated: false,
          },
        }
      }
      if (path === '/api/metis/sessions/artifacts?sessionId=sess-art&relativePath=shots%2Fpreview.png') {
        return {
          content: {
            artifact: rawArtifact2,
            encoding: 'base64',
            content: 'iVBORw0KGgo=',
            truncated: true,
          },
        }
      }
      if (path === '/api/metis/sessions/artifacts?sessionId=sess-art&artifactId=missing') {
        return { content: null }
      }
      if (path === METIS_RUNTIME_ROUTES.sessions) {
        return {
          sessions: [
            {
              sessionId: 'sess-art',
              engineId: 'acp:agy',
              protocol: 'acp',
              cwd: '/repo',
              state: 'idle',
              archived: false,
              artifactCount: 2,
              artifacts: [rawArtifact1, rawArtifact2],
              capabilities: {},
            },
          ],
        }
      }
      if (path.startsWith(METIS_RUNTIME_ROUTES.sessionEvents)) {
        return {
          sessionId: 'sess-art',
          protocol: 'acp',
          lastSeq: 12,
          hasMore: false,
          artifactCount: 2,
          artifacts: [rawArtifact1, rawArtifact2],
          events: [
            {
              seq: 11,
              sessionId: 'sess-art',
              protocol: 'acp',
              timestampMs: 1700000012000,
              kind: 'artifact_update',
              artifacts: [rawArtifact1, rawArtifact2],
              changedIds: ['art-2', 'art-2', '  '],
            },
            // Malformed artifact_update (non-array artifacts) must be dropped
            {
              seq: 12,
              sessionId: 'sess-art',
              protocol: 'acp',
              timestampMs: 1700000012500,
              kind: 'artifact_update',
              artifacts: 'invalid',
            },
          ],
          session: {
            sessionId: 'sess-art',
            engineId: 'acp:agy',
            protocol: 'acp',
            cwd: '/repo',
            state: 'idle',
            archived: false,
            artifactCount: 2,
            artifacts: [rawArtifact1],
            capabilities: {},
          },
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    const client = createMetisRuntimeClient(transport)

    // 1. listSessionArtifacts
    const listed = await client.listSessionArtifacts('sess-art')
    assert.equal(calls[0]?.path, '/api/metis/sessions/artifacts?sessionId=sess-art')
    assert.equal(listed.sessionId, 'sess-art')
    assert.deepEqual(listed.artifacts, [
      {
        id: 'art-1',
        sessionId: 'sess-art',
        name: 'plan.md',
        title: 'Implementation Plan',
        summary: 'M7 layer breakdown',
        artifactType: 'implementation_plan',
        kind: 'markdown',
        relativePath: 'plan.md',
        mimeType: 'text/markdown',
        bytes: 256,
        updatedAtMs: 1700000010000,
        revision: 'rev-1',
        source: 'agy-brain',
      },
      {
        id: 'art-2',
        sessionId: 'sess-art',
        name: 'preview.png',
        kind: 'image',
        relativePath: 'shots/preview.png',
        mimeType: 'image/png',
        bytes: 4096,
        updatedAtMs: 1700000011000,
        revision: '1700000011000:4096',
        source: 'metis-file',
      },
    ])

    // 2. readSessionArtifact by artifactId, relativePath, and missing null response
    const readById = await client.readSessionArtifact({ sessionId: 'sess-art', artifactId: 'art-1' })
    assert.equal(readById.content?.encoding, 'utf8')
    assert.equal(readById.content?.content, '# Plan\n\nDetails')
    assert.equal(readById.content?.truncated, false)
    assert.equal(readById.content?.artifact.id, 'art-1')

    const readByPath = await client.readSessionArtifact({
      sessionId: 'sess-art',
      relativePath: 'shots/preview.png',
    })
    assert.equal(readByPath.content?.encoding, 'base64')
    assert.equal(readByPath.content?.content, 'iVBORw0KGgo=')
    assert.equal(readByPath.content?.truncated, true)
    assert.equal(readByPath.content?.artifact.name, 'preview.png')

    const readMissing = await client.readSessionArtifact({
      sessionId: 'sess-art',
      artifactId: 'missing',
    })
    assert.deepEqual(readMissing, { content: null })

    // 3. listSessions preserves artifactCount & artifacts on summary
    const sessionsRes = await client.listSessions()
    assert.equal(sessionsRes.sessions[0]?.artifactCount, 2)
    assert.equal(sessionsRes.sessions[0]?.artifacts?.length, 2)

    // 4. getSessionEvents normalizes artifact_update and top-level/session artifacts & artifactCount
    const eventsRes = await client.getSessionEvents({ sessionId: 'sess-art', sinceSeq: 0 })
    assert.equal(eventsRes.artifactCount, 2)
    assert.equal(eventsRes.artifacts?.length, 2)
    assert.equal(eventsRes.session?.artifactCount, 2)
    assert.equal(eventsRes.session?.artifacts?.length, 1)
    assert.equal(eventsRes.events.length, 1)
    const ev = eventsRes.events[0]
    assert.ok(ev && ev.kind === 'artifact_update')
    assert.equal(ev.artifacts.length, 2)
    assert.deepEqual(ev.changedIds, ['art-2'])

    // 5. Validation errors
    await assert.rejects(() => client.listSessionArtifacts('   '), /sessionId/u)
    await assert.rejects(
      () => client.readSessionArtifact({ sessionId: 'sess-art' }),
      /artifactId or relativePath/u,
    )
  })

  it('passes through Protocol v2 tool_call and command_receipt structured fields in getSessionEvents', async () => {
    const client = createMetisRuntimeClient({
      async fetchJson() {
        return {
          sessionId: 'acp-claude-v2',
          protocol: 'acp',
          lastSeq: 4,
          hasMore: false,
          events: [
            {
              seq: 1,
              sessionId: 'acp-claude-v2',
              protocol: 'acp',
              timestampMs: 1700000100000,
              kind: 'tool_call',
              callId: 'tc-edit-1',
              name: 'edit_file',
              toolKind: 'EDIT',
              summary: 'Update runtime-client.ts',
              status: 'done',
              durationMs: 185,
              locations: [
                { path: 'packages/client-core/src/runtime-client.ts', line: 1744, endLine: 1780 },
                { path: 'packages/client-core/src/runtime-client.ts', line: 1744, endLine: 1780 },
                { path: '   ' },
              ],
              diff: {
                path: 'packages/client-core/src/runtime-client.ts',
                before: 'const a = 1\n',
                after: 'const a = 2\nconst b = 3\n',
                added: 2,
                removed: 1,
              },
              parentToolCallId: 'tc-parent-1',
              originChildSessionId: 'acp-claude-sub-1',
              isSubagent: false,
              childSessionId: 'acp-claude-sub-1',
            },
            {
              seq: 2,
              sessionId: 'acp-claude-v2',
              protocol: 'acp',
              timestampMs: 1700000101000,
              kind: 'tool_call',
              callId: 'tc-mcp-1',
              name: 'mcp__github__list_issues',
              toolKind: 'mcp',
              status: 'running',
              command: 'gh issue list',
              mcpServer: 'github',
              mcpTool: 'list_issues',
              isSubagent: true,
              delegatedChildSessionId: 'acp-claude-sub-2',
              childSessionId: 'acp-claude-sub-2',
            },
            {
              seq: 3,
              sessionId: 'acp-claude-v2',
              protocol: 'acp',
              timestampMs: 1700000102000,
              kind: 'command_receipt',
              commandId: 'cmd-1',
              name: '/model',
              args: 'gpt-5 high',
              commandArgs: 'gpt-5 high',
              commandCategory: 'MUTATION',
              status: 'success',
              text: 'Switched model',
            },
            {
              seq: 4,
              sessionId: 'acp-claude-v2',
              protocol: 'acp',
              timestampMs: 1700000103000,
              kind: 'command_receipt',
              name: 'status',
              commandCategory: 'query',
              status: 'success',
              text: 'OK',
            },
          ],
        }
      },
    })

    const res = await client.getSessionEvents({ sessionId: 'acp-claude-v2', sinceSeq: 0 })
    assert.equal(res.events.length, 4)

    const ev1 = res.events[0]
    assert.ok(ev1 && ev1.kind === 'tool_call')
    assert.equal(ev1.toolKind, 'edit')
    assert.deepEqual(ev1.locations, [
      { path: 'packages/client-core/src/runtime-client.ts', line: 1744, endLine: 1780 },
    ])
    assert.deepEqual(ev1.diff, {
      path: 'packages/client-core/src/runtime-client.ts',
      before: 'const a = 1\n',
      after: 'const a = 2\nconst b = 3\n',
      added: 2,
      removed: 1,
    })
    assert.equal(ev1.parentToolCallId, 'tc-parent-1')
    assert.equal(ev1.originChildSessionId, 'acp-claude-sub-1')
    assert.equal(ev1.delegatedChildSessionId, undefined)
    assert.equal(ev1.isSubagent, false)

    const ev2 = res.events[1]
    assert.ok(ev2 && ev2.kind === 'tool_call')
    assert.equal(ev2.toolKind, 'mcp')
    assert.equal(ev2.command, 'gh issue list')
    assert.equal(ev2.mcpServer, 'github')
    assert.equal(ev2.mcpTool, 'list_issues')
    assert.equal(ev2.delegatedChildSessionId, 'acp-claude-sub-2')
    assert.equal(ev2.originChildSessionId, undefined)
    assert.equal(ev2.isSubagent, true)

    const ev3 = res.events[2]
    assert.ok(ev3 && ev3.kind === 'command_receipt')
    assert.equal(ev3.name, 'model')
    assert.equal(ev3.args, 'gpt-5 high')
    assert.equal(ev3.commandArgs, 'gpt-5 high')
    assert.equal(ev3.commandCategory, 'mutation')

    const ev4 = res.events[3]
    assert.ok(ev4 && ev4.kind === 'command_receipt')
    assert.equal(ev4.name, 'status')
    assert.equal(ev4.commandCategory, 'query')
  })

  it('forwards ordered contentParts across send/queue/steer and normalizes contentParts on user_message events', async () => {
    assert.equal(
      formatMetisInlineContextPart({ type: 'file_ref', path: 'src/index.ts', startLine: 5 }),
      '<file_ref path="src/index.ts" lines="5" />',
    )
    assert.equal(parseMetisPromptContentParts([{ type: 'text', text: 'ok' }])?.length, 1)

    const orderedParts: readonly MetisPromptContentPart[] = [
      { type: 'text', text: 'Compare ' },
      {
        type: 'image',
        name: 'before.png',
        mimeType: 'image/png',
        dataBase64: 'iVBORw0KGgo=',
        sizeBytes: 8,
      },
      { type: 'pasted_text', label: 'Error log', text: 'boom' },
      { type: 'text', text: ' against ' },
      { type: 'file_ref', path: 'src/app.ts', startLine: 10, endLine: 20 },
      {
        type: 'image',
        name: 'after.png',
        mimeType: 'image/png',
        dataBase64: 'QUJD',
        sizeBytes: 3,
      },
    ]

    const { transport, calls } = makeMockTransport((path) => {
      if (path === METIS_RUNTIME_ROUTES.sessionPrompt) {
        return { ok: true, accepted: true, sessionId: 'sess-ordered' }
      }
      return {
        sessionId: 'sess-ordered',
        protocol: 'acp',
        lastSeq: 2,
        hasMore: false,
        events: [
          {
            seq: 1,
            sessionId: 'sess-ordered',
            protocol: 'acp',
            timestampMs: 1_700_000_200_000,
            kind: 'user_message',
            id: 'u-ord-1',
            text: 'Compare',
            contentParts: [
              { type: 'text', text: 'Compare ' },
              {
                type: 'image',
                name: 'before.png',
                mimeType: 'image/png',
                receiptId: 'att-1',
                sizeBytes: 8,
                previewUrl: 'javascript:alert(1)',
              },
              { type: 'pasted_text', label: 'Error log', text: 'boom' },
              { type: 'file_ref', path: 'src/app.ts', startLine: 10, endLine: 20 },
              { type: 'unknown_future_part', data: 123 },
            ],
          },
          {
            seq: 2,
            sessionId: 'sess-ordered',
            protocol: 'acp',
            timestampMs: 1_700_000_200_100,
            kind: 'user_message',
            id: 'u-legacy',
            text: 'plain legacy message',
          },
        ],
      }
    })

    const client = createMetisRuntimeClient(transport)
    for (const mode of ['send', 'queue', 'steer'] as const) {
      await client.sendPrompt({
        sessionId: 'sess-ordered',
        text: '',
        contentParts: orderedParts,
        mode,
      })
    }

    assert.equal(calls.length, 3)
    for (let i = 0; i < 3; i += 1) {
      const body = JSON.parse(String(calls[i]?.init?.body)) as Record<string, unknown>
      assert.equal(body.sessionId, 'sess-ordered')
      assert.equal(body.text, '')
      assert.deepEqual(body.contentParts, orderedParts)
    }
    assert.equal(JSON.parse(String(calls[0]?.init?.body)).mode, 'send')
    assert.equal(JSON.parse(String(calls[1]?.init?.body)).mode, 'queue')
    assert.equal(JSON.parse(String(calls[2]?.init?.body)).mode, 'steer')

    const evRes = await client.getSessionEvents({ sessionId: 'sess-ordered', sinceSeq: 0 })
    assert.equal(evRes.events.length, 2)
    const first = evRes.events[0]
    assert.ok(first && first.kind === 'user_message')
    assert.deepEqual(first.contentParts, [
      { type: 'text', text: 'Compare ' },
      {
        type: 'image',
        name: 'before.png',
        mimeType: 'image/png',
        sizeBytes: 8,
        receiptId: 'att-1',
      },
      { type: 'pasted_text', label: 'Error log', text: 'boom' },
      { type: 'file_ref', path: 'src/app.ts', startLine: 10, endLine: 20 },
    ])

    const second = evRes.events[1]
    assert.ok(second && second.kind === 'user_message')
    assert.equal(second.text, 'plain legacy message')
    assert.equal(second.contentParts, undefined)
  })

  it('passes through viewPayload, outputTail, and streaming on MetisToolCallEvent and re-exports parseMetisToolViewPayload', async () => {
    const validView: MetisToolViewPayload = {
      kind: 'execute',
      command: 'corepack pnpm test',
      cwd: '/repo',
      combined: '\u001b[32mPASS\u001b[0m all tests',
      exitCode: 0,
    }
    assert.deepEqual(parseMetisToolViewPayload(validView), validView)

    const longTail = `${'a'.repeat(20_000)}FINAL-LINE`
    const { transport } = makeMockTransport((path) => {
      if (path.startsWith(METIS_RUNTIME_ROUTES.sessionEvents)) {
        return {
          sessionId: 'sess-tools',
          protocol: 'acp',
          lastSeq: 3,
          hasMore: false,
          events: [
            {
              seq: 1,
              sessionId: 'sess-tools',
              protocol: 'acp',
              timestampMs: 1_000,
              kind: 'tool_call',
              callId: 'tc-exec',
              name: 'run_command',
              toolKind: 'execute',
              status: 'running',
              outputTail: longTail,
              streaming: true,
              viewPayload: validView,
            },
            {
              seq: 2,
              sessionId: 'sess-tools',
              protocol: 'acp',
              timestampMs: 1_001,
              kind: 'tool_call',
              callId: 'tc-skill',
              name: 'load_skill',
              toolKind: 'skill',
              status: 'done',
              streaming: false,
              viewPayload: {
                kind: 'skill',
                name: 'review',
                path: '.agents/skills/review/SKILL.md',
                description: 'Pre-PR review',
              },
            },
            {
              seq: 3,
              sessionId: 'sess-tools',
              protocol: 'acp',
              timestampMs: 1_002,
              kind: 'tool_call',
              callId: 'tc-legacy',
              name: 'read_file',
              toolKind: 'read',
              status: 'done',
              viewPayload: { kind: 'bogus_future_kind' },
            },
          ],
        }
      }
      return {}
    })

    const client = createMetisRuntimeClient(transport)
    const res = await client.getSessionEvents({ sessionId: 'sess-tools', sinceSeq: 0 })
    assert.equal(res.events.length, 3)

    const ev1 = res.events[0]
    assert.ok(ev1 && ev1.kind === 'tool_call')
    assert.equal(ev1.streaming, true)
    assert.equal(ev1.outputTail?.length, 16 * 1024)
    assert.equal(ev1.outputTail?.endsWith('FINAL-LINE'), true)
    assert.deepEqual(ev1.viewPayload, validView)

    const ev2 = res.events[1]
    assert.ok(ev2 && ev2.kind === 'tool_call')
    assert.equal(ev2.toolKind, 'skill')
    assert.equal(ev2.streaming, false)
    assert.deepEqual(ev2.viewPayload, {
      kind: 'skill',
      name: 'review',
      path: '.agents/skills/review/SKILL.md',
      description: 'Pre-PR review',
    })

    const ev3 = res.events[2]
    assert.ok(ev3 && ev3.kind === 'tool_call')
    assert.equal(ev3.viewPayload, undefined)
    assert.equal(ev3.outputTail, undefined)
    assert.equal(ev3.streaming, undefined)
  })
})

describe('Roles, Permissions Baseline, Session Grants, and createSession roleId/onAsk', () => {
  const sampleRole: MetisRoleSpec = {
    schemaVersion: 1,
    id: 'code-reviewer',
    name: 'Code Reviewer',
    description: 'Read-only code review role',
    source: 'user',
    capabilities: ['fs.read', 'search.code', 'work.read'],
    permissions: {
      sandbox: 'read-only',
      onAsk: 'prompt',
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
      },
      rules: [
        {
          capability: 'fs.read',
          effect: 'deny',
          match: { paths: ['**/.env'] },
          reason: 'Do not read secrets',
        },
      ],
    },
    prompt: 'Review diffs carefully without editing files.',
  }

  const sampleRoleMarkdown = `---
schemaVersion: 1
id: code-reviewer
name: Code Reviewer
description: Read-only code review role
capabilities:
  - fs.read
  - search.code
  - work.read
permissions:
  sandbox: read-only
  onAsk: prompt
---

Review diffs carefully without editing files.
`

  const sampleBaseline: MetisGlobalPermissionBaseline = {
    schemaVersion: 1,
    rules: [
      {
        capability: 'terminal.exec',
        effect: 'ask_strict',
        match: { commands: ['git push --force*'] },
        reason: 'Require strict confirmation for force push',
      },
    ],
  }

  const sampleGrant: MetisSessionGrant = {
    id: 'grant-1',
    capability: 'terminal.exec',
    scopeKey: 'cmd:pnpm test',
    label: 'Allow running pnpm test',
    match: { commands: ['pnpm test'] },
    createdAt: '2026-12-23T10:00:00.000Z',
  }

  it('encodes query parameters for buildRolePath and buildSessionGrantsPath and validates inputs', () => {
    assert.equal(buildRolePath('code-reviewer'), '/api/metis/runtime/roles?id=code-reviewer')
    assert.equal(buildRolePath('role_01'), '/api/metis/runtime/roles?id=role_01')
    assert.throws(() => buildRolePath(''), /valid role id/u)
    assert.throws(() => buildRolePath('../secret'), /valid role id/u)
    assert.throws(() => buildRolePath('Bad Role'), /valid role id/u)
    assert.throws(() => buildRolePath(' coder '), /valid role id/u)

    const grantsListPath = buildSessionGrantsPath('sess 1/a&b=2')
    const listUrl = new URL(`http://metis.local${grantsListPath}`)
    assert.equal(listUrl.pathname, METIS_RUNTIME_ROUTES.sessionGrants)
    assert.equal(listUrl.searchParams.get('sessionId'), 'sess 1/a&b=2')
    assert.equal(listUrl.searchParams.has('grantId'), false)

    const grantDeletePath = buildSessionGrantsPath('sess 1/a', 'grant #2/foo&bar')
    const deleteUrl = new URL(`http://metis.local${grantDeletePath}`)
    assert.equal(deleteUrl.pathname, METIS_RUNTIME_ROUTES.sessionGrants)
    assert.equal(deleteUrl.searchParams.get('sessionId'), 'sess 1/a')
    assert.equal(deleteUrl.searchParams.get('grantId'), 'grant #2/foo&bar')

    assert.throws(() => buildSessionGrantsPath('   '), /sessionId/u)
    assert.throws(() => buildSessionGrantsPath('sess-1', ''), /grantId/u)
    assert.throws(() => buildSessionGrantsPath('sess-1', '   '), /grantId/u)
  })

  it('forwards validated roleId and onAsk in createSession and normalizes role/grant/strict metadata', async () => {
    assert.equal(deriveCompatPermissionModeFromRole(sampleRole), 'plan')

    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.sessions && init?.method === 'POST') {
        return {
          ok: true,
          sessionId: 'sess-role-1',
          session: {
            sessionId: 'sess-role-1',
            engineId: 'dsh',
            protocol: 'dsh',
            cwd: '/repo/metis',
            state: 'approval',
            archived: false,
            roleId: 'code-reviewer',
            roleName: 'Code Reviewer',
            sessionGrants: [sampleGrant, { id: '', capability: 'invalid' }],
            pendingPermissions: [
              {
                requestId: 'perm-1',
                toolName: 'bash',
                command: 'git push --force',
                strict: true,
                capability: 'terminal.exec',
              },
            ],
            capabilities: {},
          },
        }
      }
      if (path.startsWith(METIS_RUNTIME_ROUTES.sessionEvents)) {
        return {
          sessionId: 'sess-role-1',
          protocol: 'dsh',
          lastSeq: 1,
          hasMore: false,
          events: [
            {
              seq: 1,
              kind: 'permission_request',
              requestId: 'perm-1',
              toolName: 'bash',
              command: 'git push --force',
              risk: 'high',
              strict: true,
              capability: 'terminal.exec',
              timestampMs: 1000,
            },
          ],
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    const client = createMetisRuntimeClient(transport)
    const created = await client.createSession({
      provider: 'dsh',
      cwd: '/repo/metis',
      roleId: 'code-reviewer',
      onAsk: 'deny',
    })

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.path, METIS_RUNTIME_ROUTES.sessions)
    assert.equal(calls[0]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      provider: 'dsh',
      cwd: '/repo/metis',
      roleId: 'code-reviewer',
      onAsk: 'deny',
    })
    assert.equal(created.sessionId, 'sess-role-1')
    assert.equal(created.session?.roleId, 'code-reviewer')
    assert.equal(created.session?.roleName, 'Code Reviewer')
    assert.deepEqual(created.session?.sessionGrants, [sampleGrant])
    assert.equal(created.session?.pendingPermissions?.[0]?.strict, true)
    assert.equal(created.session?.pendingPermissions?.[0]?.capability, 'terminal.exec')

    const evRes = await client.getSessionEvents({ sessionId: 'sess-role-1', sinceSeq: 0 })
    assert.equal(evRes.events.length, 1)
    const permEv = evRes.events[0]
    assert.ok(permEv && permEv.kind === 'permission_request')
    assert.equal(permEv.strict, true)
    assert.equal(permEv.capability, 'terminal.exec')

    // Validation rejects bad roleId / onAsk without calling transport
    const callsBeforeValidation = calls.length
    await assert.rejects(() => client.createSession({ roleId: 'INVALID_ROLE' }), /invalid roleId/u)
    await assert.rejects(() => client.createSession({ roleId: '../escape' }), /invalid roleId/u)
    await assert.rejects(
      () => client.createSession({ onAsk: 'allow' as 'prompt' }),
      /invalid onAsk policy/u,
    )
    assert.equal(calls.length, callsBeforeValidation)
  })

  it('supports listRoles, getRole, saveRole, and deleteRole with strict request and response validation', async () => {
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.roles && !init) {
        return { roles: [sampleRole] }
      }
      if (path === '/api/metis/runtime/roles?id=code-reviewer' && !init) {
        return { role: sampleRole, markdown: sampleRoleMarkdown }
      }
      if (path === METIS_RUNTIME_ROUTES.roles && init?.method === 'PUT') {
        return { role: sampleRole, markdown: sampleRoleMarkdown }
      }
      if (path === '/api/metis/runtime/roles?id=code-reviewer' && init?.method === 'DELETE') {
        return { deleted: true, id: 'code-reviewer', revertedToBuiltin: true }
      }
      if (path === '/api/metis/runtime/roles?id=custom-role' && init?.method === 'DELETE') {
        return { deleted: true, id: 'custom-role', revertedToBuiltin: false }
      }
      throw new Error(`Unexpected call: ${init?.method ?? 'GET'} ${path}`)
    })

    const client = createMetisRuntimeClient(transport)

    const listed = await client.listRoles()
    assert.deepEqual(listed, { roles: [sampleRole] })
    assert.equal(calls[0]?.path, '/api/metis/runtime/roles')
    assert.equal(calls[0]?.init, undefined)

    const fetched = await client.getRole('code-reviewer')
    assert.deepEqual(fetched, { role: sampleRole, markdown: sampleRoleMarkdown })
    assert.equal(calls[1]?.path, '/api/metis/runtime/roles?id=code-reviewer')
    assert.equal(calls[1]?.init, undefined)

    const savedBySpec = await client.saveRole({ spec: sampleRole })
    assert.deepEqual(savedBySpec, { role: sampleRole, markdown: sampleRoleMarkdown })
    assert.equal(calls[2]?.path, '/api/metis/runtime/roles')
    assert.equal(calls[2]?.init?.method, 'PUT')
    assert.deepEqual(calls[2]?.init?.headers, { 'content-type': 'application/json' })
    assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), { spec: sampleRole })

    const savedByMarkdown = await client.saveRole({ markdown: sampleRoleMarkdown })
    assert.deepEqual(savedByMarkdown, { role: sampleRole, markdown: sampleRoleMarkdown })
    assert.equal(calls[3]?.init?.method, 'PUT')
    assert.deepEqual(JSON.parse(String(calls[3]?.init?.body)), { markdown: sampleRoleMarkdown })

    const savedByPatch = await client.saveRole({
      patch: {
        schemaVersion: 1,
        id: 'explorer',
        extendsBuiltin: true,
        runtime: { preferredModel: 'gemini-3-flash', effort: 'low' },
      },
    })
    assert.deepEqual(savedByPatch, { role: sampleRole, markdown: sampleRoleMarkdown })
    assert.equal(calls[4]?.init?.method, 'PUT')
    assert.equal(
      (JSON.parse(String(calls[4]?.init?.body)) as { patch?: { id?: string } }).patch?.id,
      'explorer',
    )

    const deletedBuiltinOverride = await client.deleteRole('code-reviewer')
    assert.deepEqual(deletedBuiltinOverride, {
      deleted: true,
      id: 'code-reviewer',
      revertedToBuiltin: true,
    })
    assert.equal(calls[5]?.path, '/api/metis/runtime/roles?id=code-reviewer')
    assert.equal(calls[5]?.init?.method, 'DELETE')

    const deletedCustom = await client.deleteRole('custom-role')
    assert.deepEqual(deletedCustom, {
      deleted: true,
      id: 'custom-role',
      revertedToBuiltin: false,
    })

    // Input validation failures do not hit transport
    const callCount = calls.length
    await assert.rejects(() => client.getRole('Bad Id!'), /valid role id/u)
    await assert.rejects(() => client.deleteRole('../bad'), /valid role id/u)
    await assert.rejects(() => client.saveRole({}), /spec, patch, or markdown/u)
    await assert.rejects(() => client.saveRole({ markdown: '   ' }), /non-empty string/u)
    await assert.rejects(
      () => client.saveRole({ spec: { ...sampleRole, id: 'INVALID!' } }),
      /invalid role spec/u,
    )
    assert.equal(calls.length, callCount)

    // Response validation failures
    await assert.rejects(
      () => createMetisRuntimeClient(makeMockTransport(() => ({ roles: 'not-array' })).transport).listRoles(),
      /missing roles array/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ roles: [{ ...sampleRole, schemaVersion: 99 }] })).transport,
        ).listRoles(),
      /invalid role spec/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(makeMockTransport(() => ({ role: sampleRole })).transport).getRole(
          'code-reviewer',
        ),
      /missing markdown string/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ ok: false, error: 'Role not found' })).transport,
        ).getRole('code-reviewer'),
      /Role not found/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ deleted: false, id: 'code-reviewer', revertedToBuiltin: false }))
            .transport,
        ).deleteRole('code-reviewer'),
      /missing deleted: true/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ deleted: true, id: 'code-reviewer' })).transport,
        ).deleteRole('code-reviewer'),
      /missing revertedToBuiltin boolean/u,
    )
  })

  it('preserves overridesBuiltin: true across listRoles, getRole, and saveRole and rejects non-boolean values', async () => {
    const overriddenRole: MetisRoleSpec = {
      ...sampleRole,
      source: 'user',
      overridesBuiltin: true,
    }
    const { transport } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.roles && !init) {
        return {
          roles: [
            overriddenRole,
            { ...sampleRole, id: 'custom-role', source: 'user', overridesBuiltin: false },
          ],
        }
      }
      if (path === '/api/metis/runtime/roles?id=code-reviewer' && !init) {
        return { role: overriddenRole, markdown: sampleRoleMarkdown }
      }
      if (path === METIS_RUNTIME_ROUTES.roles && init?.method === 'PUT') {
        return { role: overriddenRole, markdown: sampleRoleMarkdown }
      }
      throw new Error(`Unexpected call: ${init?.method ?? 'GET'} ${path}`)
    })

    const client = createMetisRuntimeClient(transport)

    const listed = await client.listRoles()
    assert.equal(listed.roles[0]?.overridesBuiltin, true)
    assert.equal(listed.roles[1]?.overridesBuiltin, undefined)
    assert.equal(
      Object.prototype.hasOwnProperty.call(listed.roles[1] ?? {}, 'overridesBuiltin'),
      false,
    )

    const fetched = await client.getRole('code-reviewer')
    assert.equal(fetched.role.overridesBuiltin, true)

    const savedBySpec = await client.saveRole({ spec: overriddenRole })
    assert.equal(savedBySpec.role.overridesBuiltin, true)

    const savedByMarkdown = await client.saveRole({ markdown: sampleRoleMarkdown })
    assert.equal(savedByMarkdown.role.overridesBuiltin, true)

    // Reject invalid non-boolean overridesBuiltin in requests and responses
    await assert.rejects(
      () =>
        client.saveRole({
          spec: { ...sampleRole, overridesBuiltin: 'yes' as unknown as boolean },
        }),
      /invalid role spec.*overridesBuiltin/iu,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({
            roles: [{ ...sampleRole, overridesBuiltin: 'true' }],
          })).transport,
        ).listRoles(),
      /invalid role spec.*overridesBuiltin/iu,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({
            role: { ...sampleRole, overridesBuiltin: 1 },
            markdown: sampleRoleMarkdown,
          })).transport,
        ).getRole('code-reviewer'),
      /invalid role spec.*overridesBuiltin/iu,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({
            role: { ...sampleRole, overridesBuiltin: null },
            markdown: sampleRoleMarkdown,
          })).transport,
        ).saveRole({ markdown: sampleRoleMarkdown }),
      /invalid role spec.*overridesBuiltin/iu,
    )
  })

  it('supports getPermissionsBaseline and savePermissionsBaseline with strict validation', async () => {
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.permissionsBaseline && !init) {
        return { baseline: sampleBaseline }
      }
      if (path === METIS_RUNTIME_ROUTES.permissionsBaseline && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { baseline: MetisGlobalPermissionBaseline }
        return { baseline: body.baseline }
      }
      throw new Error(`Unexpected call: ${init?.method ?? 'GET'} ${path}`)
    })

    const client = createMetisRuntimeClient(transport)

    const fetched = await client.getPermissionsBaseline()
    assert.deepEqual(fetched, { baseline: sampleBaseline })
    assert.equal(calls[0]?.path, '/api/metis/runtime/permissions')
    assert.equal(calls[0]?.init, undefined)

    const updated = await client.savePermissionsBaseline(DEFAULT_GLOBAL_PERMISSION_BASELINE)
    assert.deepEqual(updated, { baseline: DEFAULT_GLOBAL_PERMISSION_BASELINE })
    assert.equal(calls[1]?.path, '/api/metis/runtime/permissions')
    assert.equal(calls[1]?.init?.method, 'PUT')
    assert.deepEqual(calls[1]?.init?.headers, { 'content-type': 'application/json' })
    assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), {
      baseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })

    // Invalid input rejected before transport
    const callCount = calls.length
    await assert.rejects(
      () =>
        client.savePermissionsBaseline({
          schemaVersion: 2 as 1,
          rules: [],
        }),
      /invalid permissions baseline/u,
    )
    await assert.rejects(
      () =>
        client.savePermissionsBaseline({
          schemaVersion: 1,
          rules: [{ capability: 'terminal.exec', effect: 'bogus' as 'deny' }],
        }),
      /invalid permissions baseline/u,
    )
    assert.equal(calls.length, callCount)

    // Invalid responses rejected
    await assert.rejects(
      () =>
        createMetisRuntimeClient(makeMockTransport(() => ({})).transport).getPermissionsBaseline(),
      /missing baseline/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({
            baseline: {
              schemaVersion: 1,
              rules: [{ capability: 'bad.cap', effect: 'deny' }],
            },
          })).transport,
        ).getPermissionsBaseline(),
      /invalid permissions baseline/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ ok: false, error: 'Write denied' })).transport,
        ).savePermissionsBaseline(sampleBaseline),
      /Write denied/u,
    )
  })

  it('supports listSessionGrants, addSessionGrant, and revokeSessionGrant with query encoding and strict validation', async () => {
    const secondGrant: MetisSessionGrant = {
      id: 'grant-2',
      capability: 'mcp:github/list_issues',
      scopeKey: 'mcp:github/list_issues',
      label: 'Allow GitHub issue listing',
      createdAt: '2026-12-23T10:05:00.000Z',
    }

    const { transport, calls } = makeMockTransport((path, init) => {
      if (path.startsWith(`${METIS_RUNTIME_ROUTES.sessionGrants}?`) && !init) {
        return { sessionId: 'sess/1 a', grants: [sampleGrant] }
      }
      if (path === METIS_RUNTIME_ROUTES.sessionGrants && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as {
          sessionId: string
          grant: Omit<MetisSessionGrant, 'id' | 'createdAt'> & { id?: string; createdAt?: string }
        }
        const created: MetisSessionGrant = {
          id: body.grant.id ?? secondGrant.id,
          capability: body.grant.capability,
          scopeKey: body.grant.scopeKey,
          label: body.grant.label,
          ...(body.grant.match !== undefined ? { match: body.grant.match } : {}),
          createdAt: body.grant.createdAt ?? secondGrant.createdAt,
        }
        return { sessionId: body.sessionId, grant: created, grants: [sampleGrant, created] }
      }
      if (path.startsWith(`${METIS_RUNTIME_ROUTES.sessionGrants}?`) && init?.method === 'DELETE') {
        const url = new URL(`http://metis.local${path}`)
        const gid = url.searchParams.get('grantId')
        if (gid) {
          return { sessionId: 'sess/1 a', revoked: true, grants: [sampleGrant] }
        }
        return { sessionId: 'sess/1 a', revoked: true, grants: [] }
      }
      throw new Error(`Unexpected call: ${init?.method ?? 'GET'} ${path}`)
    })

    const client = createMetisRuntimeClient(transport)

    const listed = await client.listSessionGrants('sess/1 a')
    assert.deepEqual(listed, { sessionId: 'sess/1 a', grants: [sampleGrant] })
    const listUrl = new URL(`http://metis.local${calls[0]?.path ?? ''}`)
    assert.equal(listUrl.pathname, '/api/metis/sessions/grants')
    assert.equal(listUrl.searchParams.get('sessionId'), 'sess/1 a')

    // addSessionGrant without id/createdAt
    const addedAuto = await client.addSessionGrant('sess/1 a', {
      capability: 'mcp:github/list_issues',
      scopeKey: 'mcp:github/list_issues',
      label: 'Allow GitHub issue listing',
    })
    assert.deepEqual(addedAuto, {
      sessionId: 'sess/1 a',
      grant: secondGrant,
      grants: [sampleGrant, secondGrant],
    })
    assert.equal(calls[1]?.path, '/api/metis/sessions/grants')
    assert.equal(calls[1]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), {
      sessionId: 'sess/1 a',
      grant: {
        capability: 'mcp:github/list_issues',
        scopeKey: 'mcp:github/list_issues',
        label: 'Allow GitHub issue listing',
      },
    })

    // addSessionGrant with explicit id, createdAt, and match
    const addedExplicit = await client.addSessionGrant('sess/1 a', sampleGrant)
    assert.deepEqual(addedExplicit.grant, sampleGrant)
    assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), {
      sessionId: 'sess/1 a',
      grant: sampleGrant,
    })

    // revokeSessionGrant for one grantId (with special chars)
    const revokedOne = await client.revokeSessionGrant('sess/1 a', 'grant/2 & test')
    assert.deepEqual(revokedOne, {
      sessionId: 'sess/1 a',
      revoked: true,
      grants: [sampleGrant],
    })
    assert.equal(calls[3]?.init?.method, 'DELETE')
    const revokeOneUrl = new URL(`http://metis.local${calls[3]?.path ?? ''}`)
    assert.equal(revokeOneUrl.pathname, '/api/metis/sessions/grants')
    assert.equal(revokeOneUrl.searchParams.get('sessionId'), 'sess/1 a')
    assert.equal(revokeOneUrl.searchParams.get('grantId'), 'grant/2 & test')

    // revokeSessionGrant without grantId clears all grants
    const revokedAll = await client.revokeSessionGrant('sess/1 a')
    assert.deepEqual(revokedAll, {
      sessionId: 'sess/1 a',
      revoked: true,
      grants: [],
    })
    assert.equal(calls[4]?.init?.method, 'DELETE')
    const revokeAllUrl = new URL(`http://metis.local${calls[4]?.path ?? ''}`)
    assert.equal(revokeAllUrl.searchParams.get('sessionId'), 'sess/1 a')
    assert.equal(revokeAllUrl.searchParams.has('grantId'), false)

    // Input validation fails before transport
    const callCount = calls.length
    await assert.rejects(() => client.listSessionGrants('  '), /sessionId/u)
    await assert.rejects(
      () =>
        client.addSessionGrant('sess-1', {
          capability: 'not.a.capability' as 'fs.read',
          scopeKey: 'k',
          label: 'l',
        }),
      /invalid session grant/u,
    )
    await assert.rejects(
      () =>
        client.addSessionGrant('sess-1', {
          capability: 'fs.read',
          scopeKey: 'k',
          label: 'l',
          id: '   ',
        }),
      /invalid session grant/u,
    )
    await assert.rejects(() => client.revokeSessionGrant('sess-1', '   '), /grantId/u)
    assert.equal(calls.length, callCount)

    // Response validation fails on malformed payloads
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ sessionId: 'sess-1', grants: 'bad' })).transport,
        ).listSessionGrants('sess-1'),
      /missing grants array/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({
            sessionId: 'sess-1',
            grants: [{ ...sampleGrant, capability: 'bogus' }],
          })).transport,
        ).listSessionGrants('sess-1'),
      /invalid session grant/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ sessionId: 'sess-1', grants: [] })).transport,
        ).addSessionGrant('sess-1', {
          capability: 'fs.read',
          scopeKey: 'k',
          label: 'l',
        }),
      /missing grant/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ sessionId: 'sess-1', grants: [] })).transport,
        ).revokeSessionGrant('sess-1', 'grant-1'),
      /missing revoked boolean/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ ok: false, error: 'Session archived' })).transport,
        ).revokeSessionGrant('sess-1'),
      /Session archived/u,
    )
  })
})

describe('Wave 2B runtime client env settings API', () => {
  const sampleEnvResponse: MetisEnvSettingsResponse = {
    settings: {
      schemaVersion: 1,
      shell: 'auto',
      direnv: { enabled: 'auto' },
    },
    shell: {
      configured: 'auto',
      resolved: '/bin/zsh',
      dialect: 'posix',
      source: 'env',
    },
    direnv: {
      available: true,
      binaryPath: '/usr/bin/direnv',
      version: '2.35.0',
      mode: 'auto',
      activeForCwd: true,
      blockedForCwd: false,
      envrcPath: '/repo/metis/.envrc',
      watchedCount: 3,
      stale: false,
    },
    cwd: '/repo/metis',
  }

  it('builds env-settings paths with optional URL-encoded cwd', () => {
    assert.equal(buildEnvSettingsPath(), '/api/metis/runtime/env-settings')
    assert.equal(buildEnvSettingsPath({}), '/api/metis/runtime/env-settings')
    assert.equal(buildEnvSettingsPath({ cwd: '   ' }), '/api/metis/runtime/env-settings')

    const withCwd = buildEnvSettingsPath({ cwd: '/home/dev/my project&v=1' })
    const parsed = new URL(`http://metis.local${withCwd}`)
    assert.equal(parsed.pathname, METIS_RUNTIME_ROUTES.envSettings)
    assert.equal(parsed.searchParams.get('cwd'), '/home/dev/my project&v=1')
  })

  it('supports getEnvSettings and saveEnvSettings with and without cwd and validates inputs/responses', async () => {
    const { transport, calls } = makeMockTransport((path, init) => {
      const url = new URL(`http://metis.local${path}`)
      const cwd = url.searchParams.get('cwd') ?? undefined
      if (url.pathname === METIS_RUNTIME_ROUTES.envSettings && !init) {
        if (cwd) {
          return { ...sampleEnvResponse, cwd }
        }
        return {
          settings: sampleEnvResponse.settings,
          shell: sampleEnvResponse.shell,
          direnv: {
            available: false,
            mode: 'auto',
          },
        }
      }
      if (url.pathname === METIS_RUNTIME_ROUTES.envSettings && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as {
          shell?: string
          direnv?: { enabled?: 'auto' | boolean }
        }
        const nextSettings = mergeMetisEnvSettings(sampleEnvResponse.settings, body)
        return {
          settings: nextSettings,
          shell: {
            configured: nextSettings.shell,
            resolved: nextSettings.shell === 'auto' ? '/bin/zsh' : nextSettings.shell,
            dialect: nextSettings.shell.includes('fish') ? 'fish' : 'posix',
            source: nextSettings.shell === 'auto' ? 'env' : 'override',
          },
          direnv: {
            available: true,
            binaryPath: '/usr/bin/direnv',
            version: '2.35.0',
            mode: nextSettings.direnv.enabled,
            ...(cwd ? { activeForCwd: nextSettings.direnv.enabled !== false } : {}),
          },
          ...(cwd ? { cwd } : {}),
        }
      }
      throw new Error(`Unexpected call: ${init?.method ?? 'GET'} ${path}`)
    })

    const client = createMetisRuntimeClient(transport)

    // GET without cwd
    const withoutCwd = await client.getEnvSettings()
    assert.equal(calls[0]?.path, '/api/metis/runtime/env-settings')
    assert.equal(calls[0]?.init, undefined)
    assert.deepEqual(withoutCwd, {
      settings: sampleEnvResponse.settings,
      shell: sampleEnvResponse.shell,
      direnv: { available: false, mode: 'auto' },
    })

    // GET with cwd
    const withCwd = await client.getEnvSettings({ cwd: '/repo/metis & more' })
    const getUrl = new URL(`http://metis.local${calls[1]?.path ?? ''}`)
    assert.equal(getUrl.pathname, '/api/metis/runtime/env-settings')
    assert.equal(getUrl.searchParams.get('cwd'), '/repo/metis & more')
    assert.equal(calls[1]?.init, undefined)
    assert.equal(withCwd.cwd, '/repo/metis & more')
    assert.equal(withCwd.direnv.watchedCount, 3)
    assert.equal(withCwd.direnv.activeForCwd, true)

    // PUT without cwd
    const savedNoCwd = await client.saveEnvSettings({ shell: '  /usr/bin/fish  ' })
    assert.equal(calls[2]?.path, '/api/metis/runtime/env-settings')
    assert.equal(calls[2]?.init?.method, 'PUT')
    assert.deepEqual(calls[2]?.init?.headers, { 'content-type': 'application/json' })
    assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), { shell: '/usr/bin/fish' })
    assert.equal(savedNoCwd.settings.shell, '/usr/bin/fish')
    assert.equal(savedNoCwd.shell.dialect, 'fish')
    assert.equal(savedNoCwd.shell.source, 'override')
    assert.equal(savedNoCwd.cwd, undefined)

    // PUT with cwd
    const savedWithCwd = await client.saveEnvSettings(
      { direnv: { enabled: false } },
      { cwd: '/repo/metis' },
    )
    const putUrl = new URL(`http://metis.local${calls[3]?.path ?? ''}`)
    assert.equal(putUrl.pathname, '/api/metis/runtime/env-settings')
    assert.equal(putUrl.searchParams.get('cwd'), '/repo/metis')
    assert.equal(calls[3]?.init?.method, 'PUT')
    assert.deepEqual(JSON.parse(String(calls[3]?.init?.body)), { direnv: { enabled: false } })
    assert.equal(savedWithCwd.settings.direnv.enabled, false)
    assert.equal(savedWithCwd.direnv.mode, false)
    assert.equal(savedWithCwd.direnv.activeForCwd, false)
    assert.equal(savedWithCwd.cwd, '/repo/metis')

    // Invalid patches fail before calling transport
    const callCount = calls.length
    await assert.rejects(() => client.saveEnvSettings({ shell: '' }), /invalid patch/u)
    await assert.rejects(() => client.saveEnvSettings({ shell: '/bin/sh\u0000' }), /invalid patch/u)
    await assert.rejects(
      () => client.saveEnvSettings({ direnv: { enabled: 'bad' as 'auto' } }),
      /invalid patch/u,
    )
    assert.equal(calls.length, callCount)

    // Malformed server responses are rejected
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({ ok: false, error: 'Disk full' })).transport,
        ).getEnvSettings(),
      /Disk full/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(makeMockTransport(() => ({})).transport).getEnvSettings(),
      /missing settings/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({
            settings: sampleEnvResponse.settings,
            shell: { ...sampleEnvResponse.shell, dialect: 'csh' },
            direnv: sampleEnvResponse.direnv,
          })).transport,
        ).getEnvSettings(),
      /invalid shell\.dialect/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({
            settings: sampleEnvResponse.settings,
            shell: sampleEnvResponse.shell,
            direnv: { available: 'yes', mode: 'auto' },
          })).transport,
        ).getEnvSettings(),
      /missing direnv\.available boolean/u,
    )
    await assert.rejects(
      () =>
        createMetisRuntimeClient(
          makeMockTransport(() => ({
            settings: sampleEnvResponse.settings,
            shell: sampleEnvResponse.shell,
            direnv: { available: true, mode: 'invalid' },
          })).transport,
        ).saveEnvSettings({ shell: 'auto' }),
      /invalid direnv\.mode/u,
    )
  })
})

describe('Wave 2C-1A runtime client delegation, artifact provenance, and strict diffPreview', () => {
  it('forwards and validates optional delegation fields on createSession and preserves metadata across listSessions, artifacts, and events', async () => {
    const sampleDiff =
      '--- a/permissions.json\n+++ b/permissions.json\n@@ -1 +1 @@\n-  "effect": "ask"\n+  "effect": "deny"'

    const childSummary = {
      id: 'sess-child-1',
      createdAt: 1700000001000,
      mode: 'continuable',
      label: 'Security Reviewer',
      name: 'sec-reviewer',
      delegationDepth: 1,
      roleId: 'code-reviewer',
      roleName: 'Code Reviewer',
      onAsk: 'deny',
    }

    const mirroredArtifact = {
      id: 'art-child-1',
      sessionId: 'sess-parent-1',
      name: 'audit.md',
      title: 'Security Audit',
      kind: 'markdown',
      relativePath: 'subagents/sec-reviewer/audit.md',
      mimeType: 'text/markdown',
      bytes: 1024,
      updatedAtMs: 1700000002000,
      revision: 'rev-1',
      source: 'metis-file',
      originChildSessionId: 'sess-child-1',
      originRoleId: 'code-reviewer',
    }

    const pendingPerm = {
      requestId: 'perm-cfg-1',
      toolName: 'config_propose',
      title: 'Update global permissions baseline',
      strict: true,
      capability: 'metis.config',
      diffPreview: sampleDiff,
    }

    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.sessions && init?.method === 'POST') {
        return {
          ok: true,
          sessionId: 'sess-child-1',
          session: {
            sessionId: 'sess-child-1',
            engineId: 'agy',
            protocol: 'acp',
            cwd: '/repo/metis',
            state: 'running',
            archived: false,
            roleId: 'code-reviewer',
            roleName: 'Code Reviewer',
            onAsk: 'deny',
            origin: 'subagent',
            parentSessionId: 'sess-parent-1',
            subagentMode: 'continuable',
            subagentLabel: 'Security Reviewer',
            subagentName: 'sec-reviewer',
            delegationDepth: 1,
            subagentChildren: [
              {
                id: 'sess-grandchild-1',
                mode: 'one-shot',
                label: 'Leaf Check',
                delegationDepth: 2,
                roleId: 'auditor',
                roleName: 'Auditor',
                onAsk: 'deny',
              },
            ],
            pendingPermissions: [pendingPerm],
            artifactCount: 1,
            artifacts: [mirroredArtifact],
            capabilities: { supportsSubagentCancel: true },
          },
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessions && !init) {
        return {
          sessions: [
            {
              sessionId: 'sess-parent-1',
              engineId: 'agy',
              protocol: 'acp',
              cwd: '/repo/metis',
              state: 'idle',
              archived: false,
              roleId: 'coder',
              roleName: 'Coder',
              onAsk: 'prompt',
              delegationDepth: 0,
              subagentChildren: [childSummary],
              pendingPermissions: [pendingPerm],
              artifactCount: 1,
              artifacts: [mirroredArtifact],
              capabilities: { supportsSubagentCancel: true },
            },
          ],
        }
      }
      if (path.startsWith(`${METIS_RUNTIME_ROUTES.sessionArtifacts}?`) && !path.includes('artifactId=')) {
        return {
          sessionId: 'sess-parent-1',
          artifacts: [
            mirroredArtifact,
            {
              ...mirroredArtifact,
              id: 'art-bad-role',
              originChildSessionId: 'sess-child-2',
              originRoleId: '../invalid',
            },
          ],
        }
      }
      if (path.startsWith(`${METIS_RUNTIME_ROUTES.sessionArtifacts}?`) && path.includes('artifactId=')) {
        return {
          content: {
            artifact: mirroredArtifact,
            encoding: 'utf8',
            content: '# Audit\nAll checks passed.',
          },
        }
      }
      if (path.startsWith(`${METIS_RUNTIME_ROUTES.sessionEvents}?`)) {
        return {
          sessionId: 'sess-parent-1',
          protocol: 'acp',
          lastSeq: 3,
          hasMore: false,
          roleId: 'coder',
          roleName: 'Coder',
          onAsk: 'prompt',
          delegationDepth: 0,
          subagentChildren: [childSummary],
          pendingPermissions: [pendingPerm],
          artifactCount: 1,
          artifacts: [mirroredArtifact],
          events: [
            {
              seq: 1,
              kind: 'tool_call',
              callId: 'tc-spawn-1',
              name: 'call_mcp_tool',
              toolKind: 'mcp',
              mcpServer: 'metis-agents',
              mcpTool: 'agent_spawn',
              mcpSemanticKind: 'subagent',
              brief: 'Delegate security review',
              startedAtMs: 1700000000500,
              status: 'done',
              timestampMs: 1700000001000,
            },
            {
              seq: 2,
              kind: 'permission_request',
              requestId: 'perm-cfg-1',
              toolName: 'config_propose',
              title: 'Update global permissions baseline',
              risk: 'high',
              strict: true,
              capability: 'metis.config',
              diffPreview: sampleDiff,
              timestampMs: 1700000001500,
            },
            {
              seq: 3,
              kind: 'artifact_update',
              artifacts: [mirroredArtifact],
              changedIds: ['art-child-1'],
              timestampMs: 1700000002000,
            },
          ],
        }
      }
      throw new Error(`Unexpected call: ${init?.method ?? 'GET'} ${path}`)
    })

    const client = createMetisRuntimeClient(transport)

    // 1. createSession forwards all optional delegation fields cleanly
    const created = await client.createSession({
      provider: 'agy',
      cwd: '/repo/metis',
      roleId: 'code-reviewer',
      onAsk: 'deny',
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      subagentMode: 'continuable',
      subagentLabel: 'Security Reviewer',
      subagentName: 'sec-reviewer',
      delegationDepth: 1,
      isDelegatedTurn: true,
      systemPromptAppend: 'Review only auth and permission changes.',
    })
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      provider: 'agy',
      cwd: '/repo/metis',
      roleId: 'code-reviewer',
      onAsk: 'deny',
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      subagentMode: 'continuable',
      subagentLabel: 'Security Reviewer',
      subagentName: 'sec-reviewer',
      delegationDepth: 1,
      isDelegatedTurn: true,
      systemPromptAppend: 'Review only auth and permission changes.',
    })
    assert.equal(created.session?.roleId, 'code-reviewer')
    assert.equal(created.session?.roleName, 'Code Reviewer')
    assert.equal(created.session?.onAsk, 'deny')
    assert.equal(created.session?.delegationDepth, 1)
    assert.deepEqual(created.session?.subagentChildren, [
      {
        id: 'sess-grandchild-1',
        mode: 'one-shot',
        label: 'Leaf Check',
        delegationDepth: 2,
        roleId: 'auditor',
        roleName: 'Auditor',
        onAsk: 'deny',
      },
    ])
    assert.equal(created.session?.pendingPermissions?.[0]?.strict, true)
    assert.equal(created.session?.pendingPermissions?.[0]?.diffPreview, sampleDiff)
    assert.equal(created.session?.artifactCount, 1)
    assert.equal(created.session?.artifacts?.[0]?.originChildSessionId, 'sess-child-1')
    assert.equal(created.session?.artifacts?.[0]?.originRoleId, 'code-reviewer')

    // 2. listSessions preserves all delegation, role, artifact provenance, and strict diffPreview fields
    const listed = await client.listSessions()
    assert.equal(listed.sessions.length, 1)
    const parent = listed.sessions[0]!
    assert.equal(parent.roleId, 'coder')
    assert.equal(parent.roleName, 'Coder')
    assert.equal(parent.onAsk, 'prompt')
    assert.equal(parent.delegationDepth, 0)
    assert.deepEqual(parent.subagentChildren, [childSummary])
    assert.equal(parent.pendingPermissions?.[0]?.strict, true)
    assert.equal(parent.pendingPermissions?.[0]?.diffPreview, sampleDiff)
    assert.equal(parent.artifactCount, 1)
    assert.equal(parent.artifacts?.[0]?.originChildSessionId, 'sess-child-1')
    assert.equal(parent.artifacts?.[0]?.originRoleId, 'code-reviewer')

    // 3. listSessionArtifacts & readSessionArtifact preserve valid originChildSessionId/originRoleId
    const artifactsRes = await client.listSessionArtifacts('sess-parent-1')
    assert.equal(artifactsRes.artifacts.length, 2)
    assert.equal(artifactsRes.artifacts[0]?.originChildSessionId, 'sess-child-1')
    assert.equal(artifactsRes.artifacts[0]?.originRoleId, 'code-reviewer')
    assert.equal(artifactsRes.artifacts[1]?.originChildSessionId, 'sess-child-2')
    assert.equal(artifactsRes.artifacts[1]?.originRoleId, undefined)

    const readArtRes = await client.readSessionArtifact({
      sessionId: 'sess-parent-1',
      artifactId: 'art-child-1',
    })
    assert.equal(readArtRes.content?.artifact.originChildSessionId, 'sess-child-1')
    assert.equal(readArtRes.content?.artifact.originRoleId, 'code-reviewer')

    // 4. getSessionEvents preserves top-level metadata, tool_call mcpSemanticKind, permission_request strict/diffPreview, and artifact_update provenance
    const eventsRes = await client.getSessionEvents({ sessionId: 'sess-parent-1' })
    assert.equal(eventsRes.roleId, 'coder')
    assert.equal(eventsRes.roleName, 'Coder')
    assert.equal(eventsRes.onAsk, 'prompt')
    assert.equal(eventsRes.delegationDepth, 0)
    assert.deepEqual(eventsRes.subagentChildren, [childSummary])
    assert.equal(eventsRes.pendingPermissions?.[0]?.strict, true)
    assert.equal(eventsRes.pendingPermissions?.[0]?.diffPreview, sampleDiff)
    assert.equal(eventsRes.artifactCount, 1)
    assert.equal(eventsRes.artifacts?.[0]?.originChildSessionId, 'sess-child-1')
    assert.equal(eventsRes.artifacts?.[0]?.originRoleId, 'code-reviewer')

    const toolEv = eventsRes.events[0]
    assert.equal(toolEv?.kind, 'tool_call')
    if (toolEv?.kind === 'tool_call') {
      assert.equal(toolEv.mcpServer, 'metis-agents')
      assert.equal(toolEv.mcpTool, 'agent_spawn')
      assert.equal(toolEv.mcpSemanticKind, 'subagent')
      assert.equal(toolEv.brief, 'Delegate security review')
      assert.equal(toolEv.startedAtMs, 1700000000500)
    }

    const permEv = eventsRes.events[1]
    assert.equal(permEv?.kind, 'permission_request')
    if (permEv?.kind === 'permission_request') {
      assert.equal(permEv.strict, true)
      assert.equal(permEv.capability, 'metis.config')
      assert.equal(permEv.diffPreview, sampleDiff)
    }

    const artEv = eventsRes.events[2]
    assert.equal(artEv?.kind, 'artifact_update')
    if (artEv?.kind === 'artifact_update') {
      assert.equal(artEv.artifacts[0]?.originChildSessionId, 'sess-child-1')
      assert.equal(artEv.artifacts[0]?.originRoleId, 'code-reviewer')
    }

    // 5. Invalid delegation createSession arguments fail fast before calling transport
    const callCount = calls.length
    await assert.rejects(
      () => client.createSession({ origin: 'user' as 'subagent' }),
      /invalid session origin/u,
    )
    await assert.rejects(
      () => client.createSession({ parentSessionId: '   ' }),
      /parentSessionId/u,
    )
    await assert.rejects(
      () => client.createSession({ subagentMode: 'bogus' as 'one-shot' }),
      /invalid subagentMode/u,
    )
    await assert.rejects(() => client.createSession({ delegationDepth: -1 }), /delegationDepth/u)
    await assert.rejects(() => client.createSession({ delegationDepth: 1.5 }), /delegationDepth/u)
    await assert.rejects(
      () => client.createSession({ isDelegatedTurn: 'yes' as unknown as boolean }),
      /isDelegatedTurn/u,
    )
    await assert.rejects(
      () => client.createSession({ systemPromptAppend: 42 as unknown as string }),
      /systemPromptAppend/u,
    )
    assert.equal(calls.length, callCount)
  })
})

describe('FastModel runtime client methods and sidecar origin support', () => {
  it('supports getFastModelConfig, saveFastModelConfig, suggestFastSlots, and sidecar origin while rejecting plaintext secrets', async () => {
    const { transport, calls } = makeMockTransport((path) => {
      if (path === METIS_RUNTIME_ROUTES.fastModel) {
        return {
          ok: true,
          config: {
            schemaVersion: 1,
            sharedProfile: {
              baseUrl: 'https://api.example.com/v1',
              model: 'gpt-4o-mini',
              apiKeyEnvVar: 'OPENAI_API_KEY',
            },
            decision: { tier: 'fast_cloud' },
            ask: { tier: 'engine_reuse' },
          },
          status: {
            decision: { tier: 'fast_cloud', configured: true, effectiveLabel: 'gpt-4o-mini' },
            ask: { tier: 'engine_reuse', configured: true, effectiveLabel: 'Host Engine' },
          },
          availableCredentialRefs: ['provider:openai'],
        }
      }
      if (path === METIS_RUNTIME_ROUTES.fastSlots) {
        return {
          ok: true,
          enabled: true,
          latencyMs: 85,
          suggestion: {
            projectKey: 'metis',
            suggestedRoleId: 'orchestrator',
            confidence: 0.88,
          },
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessions) {
        return {
          ok: true,
          sessionId: 'sess-sidecar-1',
          session: {
            sessionId: 'sess-sidecar-1',
            engineId: 'dsh',
            protocol: 'dsh',
            cwd: '/tmp/.metis/work/sidecar',
            state: 'idle',
            archived: false,
            origin: 'sidecar',
            capabilities: {},
          },
        }
      }
      return { ok: true }
    })

    const client = createMetisRuntimeClient(transport)

    const fetched = await client.getFastModelConfig()
    assert.equal(fetched.ok, true)
    assert.equal(fetched.config.decision.tier, 'fast_cloud')
    assert.equal(fetched.config.ask.tier, 'engine_reuse')
    assert.deepEqual(fetched.availableCredentialRefs, ['provider:openai'])

    const saved = await client.saveFastModelConfig({
      decision: { tier: 'off' },
      ask: { tier: 'engine_reuse' },
    })
    assert.equal(saved.ok, true)
    assert.equal(calls[1]?.path, METIS_RUNTIME_ROUTES.fastModel)
    assert.equal(calls[1]?.init?.method, 'PUT')

    const slotsController = new AbortController()
    const slots = await client.suggestFastSlots(
      { text: 'Investigate SSE jitter', currentIntent: 'capture' },
      { signal: slotsController.signal },
    )
    assert.equal(slots.enabled, true)
    assert.equal(slots.suggestion?.projectKey, 'metis')
    assert.equal(calls[2]?.path, METIS_RUNTIME_ROUTES.fastSlots)
    assert.equal(calls[2]?.init?.signal, slotsController.signal)

    const sidecarCreated = await client.createSession({
      cwd: '/tmp/.metis/work/sidecar',
      origin: 'sidecar',
    })
    assert.equal(sidecarCreated.session?.origin, 'sidecar')

    const callCountBeforeReject = calls.length
    await assert.rejects(
      () =>
        client.saveFastModelConfig({
          sharedProfile: { apiKey: 'sk-1234567890abcdef' } as never,
        }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_PLAINTEXT_SECRET_FORBIDDEN',
    )
    assert.equal(calls.length, callCountBeforeReject)
  })

  it('forwards optional workId on createSession and preserves workId + workContextMeta in session summaries', async () => {
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.sessions && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        return {
          ok: true,
          sessionId: 'sess-work-1',
          session: {
            sessionId: 'sess-work-1',
            engineId: 'dsh',
            protocol: 'dsh',
            cwd: '/repo/metis',
            state: 'idle',
            archived: false,
            workId: body.workId,
            workContextMeta: {
              workId: body.workId,
              injected: false,
              deliveryMode: 'pending_first_turn',
              injectedRevision: 0,
              currentWorkRevision: 4,
              currentStage: 'active',
              byteLength: 1820,
              sections: ['WORK_HEADER', 'LIVING_SPEC', 'STAGE_DIRECTIVE'],
              artifactCount: 2,
              blockerCount: 0,
            },
            capabilities: {},
          },
        }
      }
      if (path === METIS_RUNTIME_ROUTES.sessions && !init) {
        return {
          sessions: [
            {
              sessionId: 'sess-work-1',
              engineId: 'dsh',
              protocol: 'dsh',
              cwd: '/repo/metis',
              state: 'idle',
              archived: false,
              workId: 'wrk_ctx_1',
              workContextMeta: {
                workId: 'wrk_ctx_1',
                injected: true,
                deliveryMode: 'injected_execution_context',
                injectedRevision: 4,
                currentWorkRevision: 4,
                currentStage: 'active',
                deliveredStage: 'active',
                lastDeliveryKind: 'work_snapshot',
                stale: false,
                byteLength: 1820,
                sections: ['WORK_HEADER', 'LIVING_SPEC', 'STAGE_DIRECTIVE'],
                artifactCount: 2,
                blockerCount: 0,
                updatedAtMs: 1700000000000,
              },
              capabilities: {},
            },
          ],
        }
      }
      throw new Error(`Unexpected call: ${path}`)
    })

    const client = createMetisRuntimeClient(transport)
    const created = await client.createSession({
      cwd: '/repo/metis',
      roleId: 'orchestrator',
      workId: 'wrk_ctx_1',
    })
    assert.equal(created.session?.workId, 'wrk_ctx_1')
    assert.equal(created.session?.workContextMeta?.deliveryMode, 'pending_first_turn')
    assert.equal(created.session?.workContextMeta?.injected, false)
    assert.equal(created.session?.workContextMeta?.currentWorkRevision, 4)
    const sent = JSON.parse(String(calls[0]?.init?.body ?? '{}')) as Record<string, unknown>
    assert.equal(sent.workId, 'wrk_ctx_1')

    const listed = await client.listSessions()
    assert.equal(listed.sessions[0]?.workId, 'wrk_ctx_1')
    assert.equal(listed.sessions[0]?.workContextMeta?.deliveryMode, 'injected_execution_context')
    assert.equal(listed.sessions[0]?.workContextMeta?.lastDeliveryKind, 'work_snapshot')
    assert.deepEqual(listed.sessions[0]?.workContextMeta?.sections, [
      'WORK_HEADER',
      'LIVING_SPEC',
      'STAGE_DIRECTIVE',
    ])

    await assert.rejects(
      () => client.createSession({ cwd: '/repo/metis', workId: '   ' }),
      /workId must be a non-empty string/,
    )
  })

  it('encodes listSessions catalog cursor query params, forwards AbortSignal, parses catalogSeq/changed, and rejects invalid negative numbers', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    let nextResponse: Record<string, unknown> = {
      sessions: [
        {
          sessionId: 'sess-cat-1',
          engineId: 'acp:agy',
          protocol: 'acp',
          cwd: '/repo/metis',
          state: 'idle',
          archived: false,
          capabilities: {},
        },
      ],
      catalogSeq: 17,
      changed: true,
    }
    const transport: RuntimeJsonTransport = {
      async fetchJson(path: string, init?: RequestInit) {
        calls.push({ path, init })
        return nextResponse
      },
    }

    const client = createMetisRuntimeClient(transport)
    const ac = new AbortController()
    const withCatalog = await client.listSessions(
      { includeSidecar: true, afterCatalogSeq: 12, waitMs: 25_000 },
      { signal: ac.signal },
    )
    assert.equal(
      calls[0]?.path,
      '/api/metis/sessions?includeSidecar=1&afterCatalogSeq=12&waitMs=25000',
    )
    assert.equal(calls[0]?.init?.signal, ac.signal)
    assert.equal(withCatalog.catalogSeq, 17)
    assert.equal(withCatalog.changed, true)
    assert.equal(withCatalog.sessions.length, 1)

    // waitMs: 0 omits waitMs while preserving afterCatalogSeq: 0
    await client.listSessions({ afterCatalogSeq: 0, waitMs: 0 })
    assert.equal(calls[1]?.path, '/api/metis/sessions?afterCatalogSeq=0')

    // Legacy response without catalogSeq or changed preserves undefined fields
    nextResponse = { sessions: [] }
    const legacy = await client.listSessions()
    assert.equal(calls[2]?.path, '/api/metis/sessions')
    assert.equal(calls[2]?.init, undefined)
    assert.equal(legacy.catalogSeq, undefined)
    assert.equal(legacy.changed, undefined)

    // Invalid negative / non-integer values are rejected before hitting transport
    await assert.rejects(
      () => client.listSessions({ afterCatalogSeq: -1 }),
      /afterCatalogSeq must be a non-negative integer/,
    )
    await assert.rejects(
      () => client.listSessions({ afterCatalogSeq: 1.5 }),
      /afterCatalogSeq must be a non-negative integer/,
    )
    await assert.rejects(
      () => client.listSessions({ waitMs: -500 }),
      /waitMs must be a non-negative integer/,
    )
    await assert.rejects(
      () => client.listSessions({ waitMs: 12.34 }),
      /waitMs must be a non-negative integer/,
    )
    assert.equal(calls.length, 3)
  })
})

describe('Host default model runtime client methods', () => {
  it('supports getDefaultModelConfig and saveDefaultModelConfig with strict validation', async () => {
    let stored: { provider: string; model: string; effort?: string } | null = null
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_RUNTIME_ROUTES.defaultModel) {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body ?? '{}')) as {
            defaultModel: { provider: string; model: string; effort?: string } | null
          }
          stored = body.defaultModel
          return {
            ok: true,
            defaultModel: stored,
            updatedAtMs: 1_700_000_000_500,
          }
        }
        return {
          ok: true,
          defaultModel: stored,
          ...(stored ? { updatedAtMs: 1_700_000_000_500 } : {}),
        }
      }
      return { ok: true }
    })

    const client = createMetisRuntimeClient(transport)
    const initial = await client.getDefaultModelConfig()
    assert.deepEqual(initial, { ok: true, defaultModel: null })
    assert.equal(calls[0]?.path, METIS_RUNTIME_ROUTES.defaultModel)

    const saved = await client.saveDefaultModelConfig({
      defaultModel: { provider: '', model: 'acp:agy/gemini-4-carbon', effort: 'high' },
    })
    assert.deepEqual(saved, {
      ok: true,
      defaultModel: {
        provider: 'acp:agy',
        model: 'gemini-4-carbon',
        effort: 'high',
      },
      updatedAtMs: 1_700_000_000_500,
    })
    assert.equal(calls[1]?.init?.method, 'PUT')

    const reloaded = await client.getDefaultModelConfig()
    assert.deepEqual(reloaded.defaultModel, {
      provider: 'acp:agy',
      model: 'gemini-4-carbon',
      effort: 'high',
    })

    const cleared = await client.saveDefaultModelConfig({ defaultModel: null })
    assert.deepEqual(cleared.defaultModel, null)

    const countBeforeReject = calls.length
    await assert.rejects(
      () =>
        client.saveDefaultModelConfig({
          defaultModel: { provider: 'acp:agy', model: 'default' },
        }),
      /saveDefaultModelConfig invalid request/u,
    )
    assert.equal(calls.length, countBeforeReject)

    const badTransport = makeMockTransport(() => ({ ok: true, defaultModel: { provider: '', model: 'default' } }))
    const badClient = createMetisRuntimeClient(badTransport.transport)
    await assert.rejects(() => badClient.getDefaultModelConfig(), /invalid defaultModel/u)
  })
})
