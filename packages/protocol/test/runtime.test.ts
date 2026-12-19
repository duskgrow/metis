import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_HOST_RUNTIME_CAPABILITIES,
  HOST_ENGINE_PROTOCOLS,
  HOST_PERMISSION_DECISIONS,
  HOST_PERMISSION_MODES,
  HOST_PROMPT_DELIVERY_MODES,
  HOST_SESSION_STATES,
  METIS_RUNTIME_ROUTES,
  QUOTA_ERROR_CODES,
  QUOTA_METER_STATUSES,
  QUOTA_POOL_STATES,
  QUOTA_SNAPSHOT_STATUSES,
  QUOTA_SOURCE_KINDS,
  parseHostEngineProtocol,
  parseHostPermissionDecision,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseHostSessionState,
  parseQuotaErrorCode,
  parseQuotaMeterStatus,
  parseQuotaPoolState,
  parseQuotaSnapshotStatus,
  parseQuotaSourceKind,
  parseSlashCommandLine,
  type HostCreateSessionRequest,
  type HostPendingPermissionSummary,
  type HostQuotaRefreshRequest,
  type HostQuotasResponse,
  type HostRespondPermissionRequest,
  type HostRespondPermissionResponse,
  type HostRuntimeCapabilities,
  type HostSessionAttachmentRequest,
  type HostSessionAttachmentResponse,
  type HostSessionConfigOption,
  type HostSessionConfigResponse,
  type HostSessionEventsResponse,
  type HostSessionMutationResponse,
  type HostSessionPromptRequest,
  type HostSessionSummary,
  type MetisMessageAttachment,
  type MetisPromptAttachment,
  type MetisSessionEvent,
  type MetisSubagentEvent,
  type ProviderQuotaSnapshot,
  type SlashCommandStatePatch,
} from '../dist/index.js'

describe('HOST_PERMISSION_MODES & parseHostPermissionMode', () => {
  it('exposes the canonical permission mode list and route constants', () => {
    assert.deepEqual(HOST_PERMISSION_MODES, ['plan', 'default', 'auto-edit', 'full-access'])
    assert.deepEqual(METIS_RUNTIME_ROUTES, {
      engines: '/api/metis/runtime/engines',
      quotas: '/api/metis/runtime/quotas',
      commands: '/api/metis/commands',
      commandExecute: '/api/metis/commands/execute',
      sessions: '/api/metis/sessions',
      sessionPrompt: '/api/metis/sessions/prompt',
      sessionCancel: '/api/metis/sessions/cancel',
      sessionConfig: '/api/metis/sessions/config',
      sessionPermissionMode: '/api/metis/sessions/permission-mode',
      sessionPermission: '/api/metis/sessions/permission',
      sessionAttachment: '/api/metis/sessions/attachment',
      sessionArchive: '/api/metis/sessions/archive',
      sessionRestore: '/api/metis/sessions/restore',
      sessionDelete: '/api/metis/sessions/delete',
      sessionEvents: '/api/metis/sessions/events',
    })
  })

  it('parses canonical modes case-insensitively with trimming', () => {
    assert.equal(parseHostPermissionMode('plan'), 'plan')
    assert.equal(parseHostPermissionMode('default'), 'default')
    assert.equal(parseHostPermissionMode('auto-edit'), 'auto-edit')
    assert.equal(parseHostPermissionMode('full-access'), 'full-access')
    assert.equal(parseHostPermissionMode('  PLAN  '), 'plan')
    assert.equal(parseHostPermissionMode('Auto-Edit'), 'auto-edit')
    assert.equal(parseHostPermissionMode('\tFULL-ACCESS\n'), 'full-access')
  })

  it('rejects unknown strings and non-string values', () => {
    for (const invalid of ['', '   ', 'yolo', 'auto_edit', 'ask', null, undefined, 42, {}, []]) {
      assert.equal(parseHostPermissionMode(invalid), undefined)
    }
  })
})

describe('parseSlashCommandLine', () => {
  it('parses simple commands without arguments', () => {
    assert.deepEqual(parseSlashCommandLine('/plan'), {
      name: 'plan',
      rawName: 'plan',
      args: '',
      rawArgs: '',
      line: '/plan',
    })
    assert.deepEqual(parseSlashCommandLine('/Plan   '), {
      name: 'plan',
      rawName: 'Plan',
      args: '',
      rawArgs: '',
      line: '/Plan   ',
    })
  })

  it('parses commands with arguments and leading whitespace', () => {
    assert.deepEqual(parseSlashCommandLine('  /auto-edit   enable safe edits  '), {
      name: 'auto-edit',
      rawName: 'auto-edit',
      args: 'enable safe edits',
      rawArgs: 'enable safe edits  ',
      line: '/auto-edit   enable safe edits  ',
    })
    assert.deepEqual(parseSlashCommandLine('\t/plan /usr/local/bin'), {
      name: 'plan',
      rawName: 'plan',
      args: '/usr/local/bin',
      rawArgs: '/usr/local/bin',
      line: '/plan /usr/local/bin',
    })
  })

  it('preserves multiline arguments', () => {
    assert.deepEqual(parseSlashCommandLine('/plan 第一行\n第二行'), {
      name: 'plan',
      rawName: 'plan',
      args: '第一行\n第二行',
      rawArgs: '第一行\n第二行',
      line: '/plan 第一行\n第二行',
    })
    assert.deepEqual(parseSlashCommandLine('/plan\n第一行\n  第二行\n'), {
      name: 'plan',
      rawName: 'plan',
      args: '第一行\n  第二行',
      rawArgs: '第一行\n  第二行\n',
      line: '/plan\n第一行\n  第二行\n',
    })
    assert.deepEqual(parseSlashCommandLine('/plan\r\n第二行'), {
      name: 'plan',
      rawName: 'plan',
      args: '第二行',
      rawArgs: '第二行',
      line: '/plan\r\n第二行',
    })
  })

  it('supports colon-namespaced, hyphen/underscore, and Unicode/Chinese command names', () => {
    assert.deepEqual(parseSlashCommandLine('/Review:PR --base main'), {
      name: 'review:pr',
      rawName: 'Review:PR',
      args: '--base main',
      rawArgs: '--base main',
      line: '/Review:PR --base main',
    })
    assert.deepEqual(parseSlashCommandLine('/my_cmd-2 payload'), {
      name: 'my_cmd-2',
      rawName: 'my_cmd-2',
      args: 'payload',
      rawArgs: 'payload',
      line: '/my_cmd-2 payload',
    })
    assert.deepEqual(parseSlashCommandLine('/计划 梳理架构方案'), {
      name: '计划',
      rawName: '计划',
      args: '梳理架构方案',
      rawArgs: '梳理架构方案',
      line: '/计划 梳理架构方案',
    })
  })

  it('rejects filesystem paths, double-slash comments, empty input, and non-leading slashes', () => {
    const nonCommands = [
      '',
      '   ',
      '\n\t',
      '/',
      '/ ',
      '//comment',
      '// comment with space',
      '///triple',
      '/usr/bin',
      '/usr/local/bin',
      '/etc/hosts',
      '/.env',
      '/foo.bar',
      '/path/to/file arg',
      'hello /plan',
      'plain message',
    ]
    for (const input of nonCommands) {
      assert.equal(parseSlashCommandLine(input), undefined, `Expected undefined for ${JSON.stringify(input)}`)
    }
  })
})

describe('Phase 2 & 3 runtime constants, parsers, and contracts', () => {
  it('parses canonical engine protocols, session states, and prompt delivery modes', () => {
    assert.deepEqual(HOST_ENGINE_PROTOCOLS, ['dsh', 'acp', 'rpc'])
    assert.equal(parseHostEngineProtocol('dsh'), 'dsh')
    assert.equal(parseHostEngineProtocol(' ACP '), 'acp')
    assert.equal(parseHostEngineProtocol('RPC'), 'rpc')
    assert.equal(parseHostEngineProtocol('grpc'), undefined)
    assert.equal(parseHostEngineProtocol(null), undefined)

    assert.deepEqual(HOST_SESSION_STATES, [
      'idle',
      'running',
      'approval',
      'question',
      'archived',
      'error',
    ])
    assert.equal(parseHostSessionState('running'), 'running')
    assert.equal(parseHostSessionState('  APPROVAL '), 'approval')
    assert.equal(parseHostSessionState('unknown'), undefined)

    assert.deepEqual(HOST_PROMPT_DELIVERY_MODES, ['send', 'queue', 'steer'])
    assert.equal(parseHostPromptDeliveryMode('send'), 'send')
    assert.equal(parseHostPromptDeliveryMode(' STEER '), 'steer')
    assert.equal(parseHostPromptDeliveryMode('interrupt'), undefined)
  })

  it('provides all-false DEFAULT_HOST_RUNTIME_CAPABILITIES with 10 flags', () => {
    assert.deepEqual(DEFAULT_HOST_RUNTIME_CAPABILITIES, {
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
    })
  })

  it('supports extended SlashCommandStatePatch and discriminated MetisSessionEvent union', () => {
    const patch: SlashCommandStatePatch = {
      permissionMode: 'auto-edit',
      model: 'gpt-5',
      reasoningEffort: 'high',
    }
    assert.equal(patch.model, 'gpt-5')
    assert.equal(patch.reasoningEffort, 'high')

    const base = { seq: 1, sessionId: 's-1', protocol: 'acp' as const, timestampMs: 1700000000000 }
    const events: readonly MetisSessionEvent[] = [
      { ...base, seq: 1, kind: 'user_message', text: 'hello', mode: 'send' },
      { ...base, seq: 2, kind: 'thinking_delta', messageId: 'm1', text: 'plan' },
      { ...base, seq: 3, kind: 'assistant_delta', messageId: 'm1', text: 'hi' },
      { ...base, seq: 4, kind: 'assistant_message', id: 'm1', text: 'hi!', reasoningTokens: 12 },
      { ...base, seq: 5, kind: 'tool_call', callId: 'c1', name: 'bash', status: 'done', exitCode: 0 },
      {
        ...base,
        seq: 6,
        kind: 'permission_request',
        requestId: 'p1',
        toolName: 'bash',
        risk: 'high',
        options: [{ optionId: 'allow', label: 'Allow once' }],
      },
      { ...base, seq: 7, kind: 'permission_resolved', requestId: 'p1', decision: 'allow' },
      { ...base, seq: 8, kind: 'command_receipt', name: 'model', status: 'success', text: 'gpt-5' },
      { ...base, seq: 9, kind: 'available_commands', commands: [] },
      { ...base, seq: 10, kind: 'state_change', state: 'running', model: 'gpt-5', effort: 'high' },
      { ...base, seq: 11, kind: 'usage', contextUsedTokens: 1200, contextWindowTokens: 200000 },
      { ...base, seq: 12, kind: 'turn_complete', stopReason: 'end_turn' },
      { ...base, seq: 13, kind: 'system_notice', label: 'Info', detail: 'Session resumed' },
    ]
    const response: HostSessionEventsResponse = {
      sessionId: 's-1',
      protocol: 'acp',
      events,
      lastSeq: 13,
      hasMore: false,
      state: 'idle',
      model: 'gpt-5',
      effort: 'high',
    }
    assert.equal(response.events.length, 13)
    assert.equal(response.lastSeq, 13)
  })

  it('supports multimodal prompt attachments, message attachments, and optional capability flags', () => {
    const attachments: readonly MetisPromptAttachment[] = [
      { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'diagram.png' },
      { type: 'file', receiptId: 'rcpt-1', name: 'spec.pdf', mediaType: 'application/pdf' },
    ]
    const req: HostSessionPromptRequest = {
      sessionId: 's-mm',
      text: '',
      attachments,
      mode: 'send',
    }
    assert.equal(req.attachments?.length, 2)
    assert.equal(req.text, '')

    const msgAttachments: readonly MetisMessageAttachment[] = [
      {
        type: 'image',
        attachmentId: 'att-img-1',
        mediaType: 'image/png',
        name: 'diagram.png',
        bytes: 4096,
        width: 800,
        height: 600,
      },
      { type: 'file', attachmentId: 'att-file-1', name: 'spec.pdf', bytes: 10240 },
    ]
    const ev: MetisSessionEvent = {
      seq: 1,
      sessionId: 's-mm',
      protocol: 'dsh',
      timestampMs: 1700000000000,
      kind: 'user_message',
      text: '[image: diagram.png]',
      attachments: msgAttachments,
    }
    assert.equal(ev.kind, 'user_message')
    assert.equal(ev.attachments?.length, 2)

    const caps: HostRuntimeCapabilities = {
      ...DEFAULT_HOST_RUNTIME_CAPABILITIES,
      imageInput: true,
      fileUpload: true,
    }
    assert.equal(caps.imageInput, true)
    assert.equal(caps.fileUpload, true)
  })

  it('exposes provider-neutral quota constants, parsers, and event/route contracts', () => {
    assert.deepEqual(QUOTA_SOURCE_KINDS, [
      'acp_protocol',
      'cli_probe',
      'provider_api',
      'local_estimate',
    ])
    assert.deepEqual(QUOTA_SNAPSHOT_STATUSES, [
      'ok',
      'degraded',
      'auth_required',
      'ineligible',
      'unavailable',
    ])
    assert.deepEqual(QUOTA_POOL_STATES, ['available', 'exhausted', 'unavailable'])
    assert.deepEqual(QUOTA_METER_STATUSES, ['ok', 'warning', 'exceeded', 'unavailable'])
    assert.deepEqual(QUOTA_ERROR_CODES, [
      'AUTH_REQUIRED',
      'INELIGIBLE',
      'CLI_NOT_FOUND',
      'PROBE_TIMEOUT',
      'PARSE_FAILED',
      'RATE_LIMITED',
      'UNSUPPORTED',
      'UNKNOWN',
    ])

    assert.equal(parseQuotaSourceKind(' CLI_PROBE '), 'cli_probe')
    assert.equal(parseQuotaSourceKind('unknown'), undefined)
    assert.equal(parseQuotaSnapshotStatus('DEGRADED'), 'degraded')
    assert.equal(parseQuotaSnapshotStatus(123), undefined)
    assert.equal(parseQuotaPoolState('exhausted'), 'exhausted')
    assert.equal(parseQuotaMeterStatus('unavailable'), 'unavailable')
    assert.equal(parseQuotaErrorCode('rate_limited'), 'RATE_LIMITED')
    assert.equal(parseQuotaErrorCode('bad'), undefined)

    const quota: ProviderQuotaSnapshot = {
      sourceKey: 'acp:agy',
      engineId: 'agy',
      providerId: 'google-antigravity',
      displayName: 'Google Antigravity',
      source: 'cli_probe',
      status: 'ok',
      fetchedAt: 1700000000000,
      capturedAtMs: 1700000000000,
      pools: [
        {
          poolId: 'gemini-models',
          label: 'Gemini Models',
          state: 'available',
          models: ['Gemini 4 Neon'],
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
      ],
    }

    const listResp: HostQuotasResponse = { quotas: [quota], revision: 3 }
    const refreshReq: HostQuotaRefreshRequest = { sourceKey: 'acp:agy', mode: 'manual' }
    const quotaEvent: MetisSessionEvent = {
      seq: 14,
      sessionId: 's-1',
      protocol: 'acp',
      timestampMs: 1700000000000,
      kind: 'quota_update',
      quota,
    }

    assert.equal(listResp.revision, 3)
    assert.equal(refreshReq.mode, 'manual')
    assert.equal(quotaEvent.kind, 'quota_update')
    assert.equal(quotaEvent.quota.sourceKey, 'acp:agy')
  })

  it('supports permission decisions, session attachments, enriched session metadata, and subagent events', () => {
    assert.deepEqual(HOST_PERMISSION_DECISIONS, [
      'allow_once',
      'allow_session',
      'reject',
      'cancel',
    ])
    assert.equal(parseHostPermissionDecision('allow_once'), 'allow_once')
    assert.equal(parseHostPermissionDecision(' ALLOW_SESSION '), 'allow_session')
    assert.equal(parseHostPermissionDecision('REJECT'), 'reject')
    assert.equal(parseHostPermissionDecision('cancel'), 'cancel')
    assert.equal(parseHostPermissionDecision('deny'), undefined)
    assert.equal(parseHostPermissionDecision(null), undefined)

    const configOption: HostSessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'claude-sonnet-4',
      options: [{ value: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
    }
    const pendingPerm: HostPendingPermissionSummary = {
      requestId: 'perm-1',
      toolName: 'bash',
      callId: 'tc-1',
      title: 'Run tests',
      command: 'pnpm test',
      options: [{ optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' }],
      createdAtMs: 1700000000000,
    }
    const summary: HostSessionSummary = {
      sessionId: 'acp-claude-1',
      engineId: 'acp:claude',
      engineDisplayName: 'Claude Code',
      protocol: 'acp',
      cwd: '/repo',
      workspaceId: 'ws-1',
      state: 'approval',
      archived: false,
      pinned: true,
      cwdExists: true,
      isWorktree: true,
      mainRepoRoot: '/repo-main',
      branch: 'feat/adr-0011',
      lastSeq: 12,
      asOfSeq: 12,
      queuedCount: 0,
      tier: 'Pro',
      configOptions: [configOption],
      pendingPermissions: [pendingPerm],
      usage: {
        contextUsedTokens: 1200,
        contextWindowTokens: 200000,
        cacheReadTokens: 800,
        cacheHitPct: 67,
      },
      lastTelemetry: {
        tokPerSec: 42.5,
        ttftMs: 320,
        llmMs: 1200,
        toolMs: 400,
        durationMs: 1600,
        stopReason: 'end_turn',
      },
      subagentChildren: [{ id: 'acp-claude-sub-1', mode: 'one-shot', label: 'Researcher' }],
      capabilities: DEFAULT_HOST_RUNTIME_CAPABILITIES,
    }

    const permReq: HostRespondPermissionRequest = {
      sessionId: 'acp-claude-1',
      requestId: 'perm-1',
      decision: 'allow_session',
      rememberSession: true,
    }
    const permRes: HostRespondPermissionResponse = {
      ok: true,
      sessionId: permReq.sessionId,
      requestId: permReq.requestId,
      decision: permReq.decision,
      session: summary,
    }
    const attReq: HostSessionAttachmentRequest = {
      sessionId: 'dsh-1',
      attachmentId: 'att-1',
      mediaType: 'image/png',
      bytes: 2048,
      width: 640,
      height: 480,
      name: 'shot.png',
    }
    const attRes: HostSessionAttachmentResponse = {
      ok: true,
      attachment: {
        type: 'image',
        attachmentId: 'att-1',
        mediaType: 'image/png',
        bytes: 2048,
        width: 640,
        height: 480,
        name: 'shot.png',
      },
      data: 'iVBORw0KGgo=',
    }
    const createReq: HostCreateSessionRequest = {
      provider: 'acp:claude',
      cwd: '/repo',
      title: 'Unified Session',
      additionalDirectories: ['/extra'],
      mcpServers: [{ name: 'local', command: 'node' }],
      isWorktree: true,
      mainRepoRoot: '/repo-main',
      branch: 'feat/adr-0011',
    }
    const cfgRes: HostSessionConfigResponse = {
      ok: true,
      sessionId: 'acp-claude-1',
      configOptions: [configOption],
      session: summary,
    }
    const mutRes: HostSessionMutationResponse = {
      ok: true,
      sessionId: 'acp-claude-1',
      session: summary,
      affectedSessionIds: ['acp-claude-1', 'acp-claude-sub-1'],
    }
    const subagentEvent: MetisSubagentEvent = {
      seq: 15,
      sessionId: 'acp-claude-1',
      protocol: 'acp',
      timestampMs: 1700000001000,
      kind: 'subagent',
      childSessionId: 'acp-claude-sub-1',
      driverChildSessionId: 'sub-1',
      title: 'Researcher',
      state: 'running',
      canCancel: true,
      source: 'protocol',
    }

    assert.equal(permRes.decision, 'allow_session')
    assert.equal(attReq.attachmentId, 'att-1')
    assert.equal(attRes.attachment.bytes, 2048)
    assert.equal(createReq.branch, 'feat/adr-0011')
    assert.equal(cfgRes.configOptions?.length, 1)
    assert.equal(mutRes.affectedSessionIds?.length, 2)
    assert.equal(subagentEvent.kind, 'subagent')
  })
})
