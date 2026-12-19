import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_HOST_RUNTIME_CAPABILITIES,
  HOST_AUTH_TERMINAL_STATES,
  HOST_ENGINE_AUTH_STATES,
  HOST_ENGINE_PROTOCOLS,
  HOST_MCP_TRANSPORTS,
  HOST_PERMISSION_DECISIONS,
  HOST_PERMISSION_MODES,
  HOST_PROMPT_DELIVERY_MODES,
  HOST_SESSION_CONFIG_OPTION_TYPES,
  HOST_SESSION_STATES,
  METIS_ARTIFACT_KINDS,
  METIS_ARTIFACT_SOURCES,
  METIS_COMPACTION_STATUSES,
  METIS_ELICITATION_ACTIONS,
  METIS_NOTICE_SEVERITIES,
  METIS_PLAN_ENTRY_PRIORITIES,
  METIS_PLAN_ENTRY_STATUSES,
  METIS_QUESTION_MODES,
  METIS_RUNTIME_ROUTES,
  QUOTA_ERROR_CODES,
  QUOTA_METER_STATUSES,
  QUOTA_POOL_STATES,
  QUOTA_SNAPSHOT_STATUSES,
  QUOTA_SOURCE_KINDS,
  parseHostAuthTerminalState,
  parseHostEngineAuthState,
  parseHostEngineProtocol,
  parseHostMcpTransport,
  parseHostPermissionDecision,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseHostSessionConfigOptionType,
  parseHostSessionState,
  parseMetisCompactionStatus,
  parseMetisElicitationAction,
  parseMetisNoticeSeverity,
  parseMetisPlanEntryPriority,
  parseMetisPlanEntryStatus,
  parseMetisQuestionMode,
  parseMetisSessionArtifactKind,
  parseMetisSessionArtifactSource,
  parseQuotaErrorCode,
  parseQuotaMeterStatus,
  parseQuotaPoolState,
  parseQuotaSnapshotStatus,
  parseQuotaSourceKind,
  parseSlashCommandLine,
  sanitizeExternalElicitationUrl,
  type HostAuthTerminalCancelRequest,
  type HostAuthTerminalPollQuery,
  type HostAuthTerminalResponse,
  type HostAuthTerminalSnapshot,
  type HostAuthTerminalWriteRequest,
  type HostCreateSessionRequest,
  type HostEngineAuthAccount,
  type HostEngineAuthMethod,
  type HostEngineAuthStatus,
  type HostEngineAuthStatusQuery,
  type HostEngineAuthStatusResponse,
  type HostEngineAuthenticateRequest,
  type HostEngineAuthenticateResponse,
  type HostEngineCapabilities,
  type HostEngineLogoutRequest,
  type HostEngineLogoutResponse,
  type HostEngineMcpBudgetState,
  type HostEngineMcpDefaultsRequest,
  type HostEngineMcpDefaultsResponse,
  type HostMcpCatalogResponse,
  type HostMcpServerSummary,
  type HostMcpTransport,
  type HostPendingPermissionSummary,
  type HostPendingQuestion,
  type HostQuotaRefreshRequest,
  type HostQuotasResponse,
  type HostRespondPermissionRequest,
  type HostRespondPermissionResponse,
  type HostRuntimeCapabilities,
  type HostRuntimeEngineDescriptor,
  type HostSessionArtifactReadQuery,
  type HostSessionArtifactReadResponse,
  type HostSessionArtifactsQuery,
  type HostSessionArtifactsResponse,
  type HostSessionAttachmentRequest,
  type HostSessionAttachmentResponse,
  type HostSessionConfigOption,
  type HostSessionConfigRequest,
  type HostSessionConfigResponse,
  type HostSessionEventsResponse,
  type HostSessionForkRequest,
  type HostSessionForkResponse,
  type HostSessionMutationResponse,
  type HostSessionPromptRequest,
  type HostSessionQuestionReplyRequest,
  type HostSessionRewindRequest,
  type HostSessionRewindResponse,
  type HostSessionSummary,
  type MetisArtifactUpdateEvent,
  type MetisCompactionEvent,
  type MetisCursorUpdateEvent,
  type MetisMessageAttachment,
  type MetisPlanSnapshot,
  type MetisPromptAttachment,
  type MetisSessionArtifact,
  type MetisSessionArtifactContent,
  type MetisSessionArtifactKind,
  type MetisSessionArtifactSource,
  type MetisSessionEvent,
  type MetisSessionUsage,
  type MetisSubagentEvent,
  type MetisSystemNoticeEvent,
  type MetisTurnTelemetry,
  type MetisUsageEvent,
  type ProviderQuotaSnapshot,
  type SlashCommandStatePatch,
} from '../dist/index.js'

describe('HOST_PERMISSION_MODES & parseHostPermissionMode', () => {
  it('exposes the canonical permission mode list and route constants', () => {
    assert.deepEqual(HOST_PERMISSION_MODES, ['plan', 'default', 'auto-edit', 'full-access'])
    assert.equal(Object.keys(METIS_RUNTIME_ROUTES).length, 24)
    assert.deepEqual(METIS_RUNTIME_ROUTES, {
      engines: '/api/metis/runtime/engines',
      quotas: '/api/metis/runtime/quotas',
      mcpCatalog: '/api/metis/runtime/mcp',
      engineAuthStatus: '/api/metis/runtime/auth/status',
      engineAuthenticate: '/api/metis/runtime/auth/login',
      engineLogout: '/api/metis/runtime/auth/logout',
      engineAuthTerminal: '/api/metis/runtime/auth/terminal',
      commands: '/api/metis/commands',
      commandExecute: '/api/metis/commands/execute',
      sessions: '/api/metis/sessions',
      sessionPrompt: '/api/metis/sessions/prompt',
      sessionCancel: '/api/metis/sessions/cancel',
      sessionConfig: '/api/metis/sessions/config',
      sessionPermissionMode: '/api/metis/sessions/permission-mode',
      sessionPermission: '/api/metis/sessions/permission',
      sessionQuestion: '/api/metis/sessions/question',
      sessionAttachment: '/api/metis/sessions/attachment',
      sessionArchive: '/api/metis/sessions/archive',
      sessionRestore: '/api/metis/sessions/restore',
      sessionDelete: '/api/metis/sessions/delete',
      sessionFork: '/api/metis/sessions/fork',
      sessionRewind: '/api/metis/sessions/rewind',
      sessionEvents: '/api/metis/sessions/events',
      sessionArtifacts: '/api/metis/sessions/artifacts',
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

  it('validates plan, generic configOptions, and elicitation contracts and parsers', () => {
    assert.deepEqual(METIS_PLAN_ENTRY_STATUSES, [
      'pending',
      'in_progress',
      'completed',
      'cancelled',
      'failed',
    ])
    assert.deepEqual(METIS_PLAN_ENTRY_PRIORITIES, ['high', 'medium', 'low'])
    assert.deepEqual(HOST_SESSION_CONFIG_OPTION_TYPES, ['select', 'boolean'])
    assert.deepEqual(METIS_QUESTION_MODES, ['choice', 'form', 'url'])
    assert.deepEqual(METIS_ELICITATION_ACTIONS, ['accept', 'decline', 'cancel'])

    assert.equal(parseMetisPlanEntryStatus(' IN_PROGRESS '), 'in_progress')
    assert.equal(parseMetisPlanEntryStatus('unknown'), undefined)
    assert.equal(parseMetisPlanEntryPriority('HIGH'), 'high')
    assert.equal(parseMetisPlanEntryPriority(null), undefined)
    assert.equal(parseHostSessionConfigOptionType('BOOLEAN'), 'boolean')
    assert.equal(parseHostSessionConfigOptionType('text'), undefined)
    assert.equal(parseMetisQuestionMode(' URL '), 'url')
    assert.equal(parseMetisQuestionMode('other'), undefined)
    assert.equal(parseMetisElicitationAction('Decline'), 'decline')
    assert.equal(parseMetisElicitationAction('reject'), undefined)

    const plan: MetisPlanSnapshot = {
      planId: 'plan-1',
      title: 'Implement ACP capabilities',
      updatedAtMs: 1700000000000,
      entries: [
        { id: 'step-1', content: 'Update protocol contracts', priority: 'high', status: 'completed' },
        { id: 'step-2', content: 'Add tests', priority: 'medium', status: 'in_progress' },
      ],
    }

    const configOptions: readonly HostSessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'claude-sonnet-4-6',
        defaultValue: 'claude-sonnet-4-6',
        options: [{ value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', group: 'Anthropic' }],
      },
      {
        id: 'web_search',
        name: 'Web Search',
        description: 'Allow live search tool',
        type: 'boolean',
        currentValue: true,
        defaultValue: false,
      },
    ]

    const pendingQuestion: HostPendingQuestion = {
      requestId: 'q-1',
      sessionId: 's-1',
      mode: 'form',
      title: 'Project details',
      message: 'Provide release target',
      source: 'acp',
      schema: {
        type: 'object',
        properties: {
          env: { type: 'string', enum: ['staging', 'prod'], default: 'staging' },
          dryRun: { type: 'boolean', default: true },
        },
        required: ['env'],
      },
    }

    const summary: HostSessionSummary = {
      sessionId: 's-1',
      engineId: 'agy',
      protocol: 'acp',
      cwd: '/workspace',
      state: 'question',
      archived: false,
      plan,
      configOptions,
      pendingQuestions: [pendingQuestion],
      capabilities: DEFAULT_HOST_RUNTIME_CAPABILITIES,
    }

    const cfgReq: HostSessionConfigRequest = {
      sessionId: 's-1',
      configId: 'web_search',
      value: true,
    }
    const qReply: HostSessionQuestionReplyRequest = {
      sessionId: 's-1',
      requestId: 'q-1',
      action: 'accept',
      content: { env: 'staging', dryRun: true },
    }

    const events: readonly MetisSessionEvent[] = [
      {
        seq: 15,
        sessionId: 's-1',
        protocol: 'acp',
        timestampMs: 1700000000001,
        kind: 'plan_update',
        plan,
        entries: plan.entries,
        planId: 'plan-1',
      },
      {
        seq: 16,
        sessionId: 's-1',
        protocol: 'acp',
        timestampMs: 1700000000002,
        kind: 'state_change',
        configOptions,
      },
      {
        seq: 17,
        sessionId: 's-1',
        protocol: 'acp',
        timestampMs: 1700000000003,
        kind: 'question_request',
        requestId: 'q-1',
        mode: 'form',
        message: 'Provide release target',
        schema: pendingQuestion.schema,
        source: 'acp',
      },
      {
        seq: 18,
        sessionId: 's-1',
        protocol: 'acp',
        timestampMs: 1700000000004,
        kind: 'question_resolved',
        requestId: 'q-1',
        action: 'accept',
        status: 'resolved',
        content: { env: 'staging' },
      },
    ]

    assert.equal(summary.plan?.entries.length, 2)
    assert.equal(summary.configOptions?.[1]?.currentValue, true)
    assert.equal(cfgReq.value, true)
    assert.equal(qReply.action, 'accept')
    assert.equal(events.length, 4)
  })

  it('validates Milestone 3 usage, turnTelemetry, notice, compaction, and event-response parity contracts', () => {
    assert.deepEqual(METIS_NOTICE_SEVERITIES, ['info', 'warning', 'error'])
    assert.equal(parseMetisNoticeSeverity('info'), 'info')
    assert.equal(parseMetisNoticeSeverity('  WARNING '), 'warning')
    assert.equal(parseMetisNoticeSeverity('Error'), 'error')
    assert.equal(parseMetisNoticeSeverity('fatal'), undefined)
    assert.equal(parseMetisNoticeSeverity(null), undefined)

    assert.deepEqual(METIS_COMPACTION_STATUSES, ['started', 'completed', 'failed'])
    assert.equal(parseMetisCompactionStatus('started'), 'started')
    assert.equal(parseMetisCompactionStatus(' COMPLETED '), 'completed')
    assert.equal(parseMetisCompactionStatus('Failed'), 'failed')
    assert.equal(parseMetisCompactionStatus('running'), undefined)
    assert.equal(parseMetisCompactionStatus(42), undefined)

    const usageSnapshot: MetisSessionUsage = {
      contextUsedTokens: 32000,
      contextWindowTokens: 200000,
      inputTokens: 12000,
      outputTokens: 1800,
      cachedReadTokens: 8000,
      cachedWriteTokens: 500,
      thoughtTokens: 900,
      totalTokens: 14700,
      costUsd: 0.042,
      costCurrency: 'USD',
    }
    const usageEvent: MetisUsageEvent = {
      seq: 20,
      sessionId: 's-m3',
      protocol: 'acp',
      timestampMs: 1700000000020,
      kind: 'usage',
      ...usageSnapshot,
    }
    const noticeEvent: MetisSystemNoticeEvent = {
      seq: 21,
      sessionId: 's-m3',
      protocol: 'acp',
      timestampMs: 1700000000021,
      kind: 'system_notice',
      label: 'Rate limit',
      detail: 'Approaching 5-hour quota threshold',
      severity: 'warning',
      title: 'Quota Warning',
      code: 'QUOTA_NEAR_LIMIT',
      actionUrl: 'https://status.example.com/quota',
    }
    const compactionEvent: MetisCompactionEvent = {
      seq: 22,
      sessionId: 's-m3',
      protocol: 'acp',
      timestampMs: 1700000000022,
      kind: 'compaction_update',
      compactionId: 'cmp-1',
      status: 'completed',
      beforeTokens: 95000,
      afterTokens: 18000,
      summary: 'Preserved architecture decisions and test status.',
    }
    const telemetry: MetisTurnTelemetry = {
      tokPerSec: 64.5,
      ttftMs: 180,
      llmMs: 2100,
      toolMs: 450,
      totalMs: 2550,
      outputTokens: 1800,
      thinkingMs: 600,
    }
    const quota: ProviderQuotaSnapshot = {
      sourceKey: 'acp:agy',
      engineId: 'agy',
      source: 'acp_protocol',
      status: 'ok',
      fetchedAt: 1700000000022,
      pools: [],
    }
    const events: readonly MetisSessionEvent[] = [usageEvent, noticeEvent, compactionEvent]
    const response: HostSessionEventsResponse = {
      sessionId: 's-m3',
      protocol: 'acp',
      events,
      lastSeq: 22,
      hasMore: false,
      turnTelemetry: telemetry,
      quota,
    }

    assert.equal(response.events.length, 3)
    assert.equal(response.turnTelemetry?.tokPerSec, 64.5)
    assert.equal(response.turnTelemetry?.thinkingMs, 600)
    assert.equal(response.quota?.sourceKey, 'acp:agy')
    assert.equal(usageEvent.cachedReadTokens, 8000)
    assert.equal(usageEvent.costUsd, 0.042)
    assert.equal(noticeEvent.severity, 'warning')
    assert.equal(compactionEvent.afterTokens, 18000)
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

  it('validates M4 engine capabilities, unified engine auth, and auth terminal contracts', () => {
    assert.deepEqual(HOST_ENGINE_AUTH_STATES, [
      'authenticated',
      'unauthenticated',
      'not_required',
      'unknown',
      'other',
    ])
    assert.equal(parseHostEngineAuthState('authenticated'), 'authenticated')
    assert.equal(parseHostEngineAuthState('  UNAUTHENTICATED '), 'unauthenticated')
    assert.equal(parseHostEngineAuthState('Not_Required'), 'not_required')
    assert.equal(parseHostEngineAuthState('unknown'), 'unknown')
    assert.equal(parseHostEngineAuthState('OTHER'), 'other')
    assert.equal(parseHostEngineAuthState('expired'), undefined)
    assert.equal(parseHostEngineAuthState(null), undefined)

    assert.deepEqual(HOST_AUTH_TERMINAL_STATES, ['running', 'exited', 'cancelled', 'failed'])
    assert.equal(parseHostAuthTerminalState('running'), 'running')
    assert.equal(parseHostAuthTerminalState('  EXITED '), 'exited')
    assert.equal(parseHostAuthTerminalState('Cancelled'), 'cancelled')
    assert.equal(parseHostAuthTerminalState('FAILED'), 'failed')
    assert.equal(parseHostAuthTerminalState('pending'), undefined)
    assert.equal(parseHostAuthTerminalState(42), undefined)

    const engineCaps: HostEngineCapabilities = {
      supportsFork: true,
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
    const runtimeCaps: HostRuntimeCapabilities = {
      ...DEFAULT_HOST_RUNTIME_CAPABILITIES,
      ...engineCaps,
      supportsFork: true,
    }

    const authMethod: HostEngineAuthMethod = {
      id: 'oauth-browser',
      name: 'Sign in with Browser',
      description: 'Opens OAuth consent flow',
      type: 'agent',
      args: ['login', '--oauth'],
    }
    const authAccount: HostEngineAuthAccount = {
      id: 'acct-1',
      label: 'Primary Account',
      email: 'dev@example.com',
      plan: 'Pro',
      active: true,
    }
    const authStatus: HostEngineAuthStatus = {
      engineId: 'acp:codex',
      supported: true,
      state: 'authenticated',
      accounts: [authAccount],
      authMethods: [authMethod],
      checkedAtMs: 1700000000000,
    }
    const descriptor: HostRuntimeEngineDescriptor = {
      engineId: 'acp:codex',
      displayName: 'Codex ACP',
      protocol: 'acp',
      available: true,
      capabilities: runtimeCaps,
      authStatus,
    }
    const sessionSummary: HostSessionSummary = {
      sessionId: 'acp-codex-1',
      engineId: 'acp:codex',
      protocol: 'acp',
      cwd: '/repo',
      state: 'idle',
      archived: false,
      capabilities: runtimeCaps,
    }

    const terminalSnapshot: HostAuthTerminalSnapshot = {
      loginSessionId: 'login-1',
      engineId: 'acp:codex',
      methodId: 'cli-terminal',
      state: 'running',
      output: 'Open https://auth.example.com/device\n',
      outputSeq: 2,
      truncated: false,
      exitCode: null,
      startedAtMs: 1700000001000,
      updatedAtMs: 1700000002000,
    }

    const statusQuery: HostEngineAuthStatusQuery = { engineId: 'acp:codex', refresh: true }
    const statusRes: HostEngineAuthStatusResponse = { status: authStatus }
    const authReq: HostEngineAuthenticateRequest = {
      engineId: 'acp:codex',
      methodId: 'cli-terminal',
    }
    const authRes: HostEngineAuthenticateResponse = {
      ok: true,
      supported: true,
      mode: 'terminal',
      status: authStatus,
      verificationUrl: 'https://auth.example.com/device',
      terminalSession: terminalSnapshot,
    }
    const logoutReq: HostEngineLogoutRequest = { engineId: 'acp:codex' }
    const logoutRes: HostEngineLogoutResponse = {
      ok: true,
      supported: true,
      status: { ...authStatus, state: 'unauthenticated', accounts: [] },
      message: 'Signed out',
    }
    const pollQuery: HostAuthTerminalPollQuery = { loginSessionId: 'login-1', afterSeq: 2 }
    const writeReq: HostAuthTerminalWriteRequest = { loginSessionId: 'login-1', input: 'y\n' }
    const cancelReq: HostAuthTerminalCancelRequest = { loginSessionId: 'login-1' }
    const termRes: HostAuthTerminalResponse = {
      terminalSession: terminalSnapshot,
      authStatus,
    }

    assert.equal(descriptor.capabilities.supportsRewind, true)
    assert.equal(descriptor.capabilities.supportsAuthStatus, true)
    assert.equal(descriptor.authStatus?.state, 'authenticated')
    assert.equal(sessionSummary.capabilities.rewindsFiles, true)
    assert.equal(statusQuery.refresh, true)
    assert.equal(statusRes.status.accounts[0]?.email, 'dev@example.com')
    assert.equal(authReq.methodId, 'cli-terminal')
    assert.equal(authRes.terminalSession?.outputSeq, 2)
    assert.equal(logoutReq.engineId, 'acp:codex')
    assert.equal(logoutRes.status?.state, 'unauthenticated')
    assert.equal(pollQuery.afterSeq, 2)
    assert.equal(writeReq.input, 'y\n')
    assert.equal(cancelReq.loginSessionId, 'login-1')
    assert.equal(termRes.authStatus?.engineId, 'acp:codex')
  })

  it('validates M5 session fork, rewind, cursor_update event, and lineage contracts', () => {
    const forkReq: HostSessionForkRequest = {
      sessionId: 'acp-codex-1',
      cursorId: 'cur-42',
      atSeq: 18,
      allowMigration: true,
      title: 'Explore alternative',
      cwd: '/repo-alt',
      additionalDirectories: ['/shared'],
      mcpServers: [{ name: 'local', command: 'node' }],
    }

    const forkedSession: HostSessionSummary = {
      sessionId: 'acp-codex-2',
      engineId: 'acp:codex',
      protocol: 'acp',
      cwd: '/repo-alt',
      title: 'Explore alternative',
      state: 'idle',
      archived: false,
      forkedFromSessionId: 'acp-codex-1',
      forkedAtSeq: 18,
      forkedAtCursorId: 'cur-42',
      latestCursorId: 'cur-42',
      capabilities: {
        ...DEFAULT_HOST_RUNTIME_CAPABILITIES,
        supportsFork: true,
        supportsRewind: true,
        supportsCursorFork: true,
        rewindsFiles: true,
      },
    }

    const forkRes: HostSessionForkResponse = {
      ok: true,
      supported: true,
      session: forkedSession,
      sessionId: 'acp-codex-2',
      forkedFromSessionId: 'acp-codex-1',
      forkedAtSeq: 18,
      forkedAtCursorId: 'cur-42',
    }

    const rewindReq: HostSessionRewindRequest = {
      sessionId: 'acp-codex-2',
      cursorId: 'cur-40',
      messageId: 'msg-3',
    }

    const rewindRes: HostSessionRewindResponse = {
      ok: true,
      supported: true,
      sessionId: 'acp-codex-2',
      cursorId: 'cur-40',
      rewindsFiles: true,
      truncatedFromSeq: 14,
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'gpt-5',
        },
      ],
      session: { ...forkedSession, latestCursorId: 'cur-40' },
      message: 'Rewound to checkpoint cur-40',
    }

    const cursorEvent: MetisCursorUpdateEvent = {
      seq: 19,
      sessionId: 'acp-codex-2',
      protocol: 'acp',
      timestampMs: 1700000003000,
      kind: 'cursor_update',
      cursorId: 'cur-43',
      messageId: 'msg-4',
      turnIndex: 2,
    }
    const asUnion: MetisSessionEvent = cursorEvent

    assert.equal(forkReq.allowMigration, true)
    assert.equal(forkRes.session?.forkedFromSessionId, 'acp-codex-1')
    assert.equal(forkRes.forkedAtSeq, 18)
    assert.equal(forkRes.forkedAtCursorId, 'cur-42')
    assert.equal(rewindReq.cursorId, 'cur-40')
    assert.equal(rewindRes.rewindsFiles, true)
    assert.equal(rewindRes.truncatedFromSeq, 14)
    assert.equal(rewindRes.session?.latestCursorId, 'cur-40')
    assert.equal(asUnion.kind, 'cursor_update')
    assert.equal(asUnion.cursorId, 'cur-43')
    assert.equal(asUnion.turnIndex, 2)
  })

  it('validates M6 sanitized MCP catalog, engine MCP defaults, and session summary contracts', () => {
    assert.deepEqual(HOST_MCP_TRANSPORTS, ['stdio', 'http', 'sse'])
    assert.equal(parseHostMcpTransport('stdio'), 'stdio')
    assert.equal(parseHostMcpTransport('  HTTP '), 'http')
    assert.equal(parseHostMcpTransport('SSE'), 'sse')
    assert.equal(parseHostMcpTransport('ws'), undefined)
    assert.equal(parseHostMcpTransport(null), undefined)

    const transport: HostMcpTransport = 'stdio'
    const server: HostMcpServerSummary = {
      name: 'filesystem',
      transport,
      enabled: true,
      status: 'connected',
      toolsCount: 6,
      estimatedSchemaBytes: 4096,
    }
    const degradedServer: HostMcpServerSummary = {
      name: 'remote-docs',
      transport: 'http',
      enabled: true,
      status: 'error',
      errorMessage: 'Connection refused',
    }
    const budgetState: HostEngineMcpBudgetState = {
      maxMcpSchemaBytes: 12288,
      defaultServerNames: ['filesystem'],
    }
    const catalog: HostMcpCatalogResponse = {
      servers: [server, degradedServer],
      engines: {
        'acp:codex': budgetState,
      },
    }
    const defaultsReq: HostEngineMcpDefaultsRequest = {
      engineId: 'acp:codex',
      serverNames: ['filesystem', 'remote-docs'],
    }
    const defaultsRes: HostEngineMcpDefaultsResponse = {
      ok: true,
      engineId: 'acp:codex',
      serverNames: ['filesystem', 'remote-docs'],
      totalEstimatedBytes: 4096,
      maxMcpSchemaBytes: 12288,
      message: 'Saved default MCP servers',
    }
    const engine: HostRuntimeEngineDescriptor = {
      engineId: 'acp:codex',
      displayName: 'Codex ACP',
      protocol: 'acp',
      available: true,
      capabilities: {
        ...DEFAULT_HOST_RUNTIME_CAPABILITIES,
        supportsAdditionalDirectories: true,
        supportsStdioMcp: true,
        supportsHttpMcp: true,
      },
      maxMcpSchemaBytes: 12288,
      defaultMcpServerNames: ['filesystem'],
    }
    const createReq: HostCreateSessionRequest = {
      provider: 'acp:codex',
      cwd: '/repo',
      additionalDirectories: ['/shared/types'],
      mcpServerNames: ['filesystem'],
    }
    const summary: HostSessionSummary = {
      sessionId: 'acp-codex-m6',
      engineId: 'acp:codex',
      protocol: 'acp',
      cwd: '/repo',
      state: 'idle',
      archived: false,
      additionalDirectories: ['/shared/types'],
      mcpServerNames: ['filesystem'],
      capabilities: engine.capabilities,
    }

    assert.equal(METIS_RUNTIME_ROUTES.mcpCatalog, '/api/metis/runtime/mcp')
    assert.equal(catalog.servers.length, 2)
    assert.equal(catalog.engines['acp:codex']?.maxMcpSchemaBytes, 12288)
    assert.deepEqual(defaultsReq.serverNames, ['filesystem', 'remote-docs'])
    assert.equal(defaultsRes.ok, true)
    assert.equal(engine.maxMcpSchemaBytes, 12288)
    assert.deepEqual(engine.defaultMcpServerNames, ['filesystem'])
    assert.deepEqual(createReq.mcpServerNames, ['filesystem'])
    assert.deepEqual(summary.additionalDirectories, ['/shared/types'])
    assert.deepEqual(summary.mcpServerNames, ['filesystem'])
  })

  it('validates M7 unified session artifact constants, parsers, events, and query/response contracts', () => {
    assert.deepEqual(METIS_ARTIFACT_KINDS, ['markdown', 'image', 'text'])
    assert.equal(parseMetisSessionArtifactKind('markdown'), 'markdown')
    assert.equal(parseMetisSessionArtifactKind('  IMAGE '), 'image')
    assert.equal(parseMetisSessionArtifactKind('Text'), 'text')
    assert.equal(parseMetisSessionArtifactKind('pdf'), undefined)
    assert.equal(parseMetisSessionArtifactKind(null), undefined)

    assert.deepEqual(METIS_ARTIFACT_SOURCES, ['agy-brain', 'acp-resource', 'metis-file'])
    assert.equal(parseMetisSessionArtifactSource('agy-brain'), 'agy-brain')
    assert.equal(parseMetisSessionArtifactSource('  ACP-RESOURCE '), 'acp-resource')
    assert.equal(parseMetisSessionArtifactSource('Metis-File'), 'metis-file')
    assert.equal(parseMetisSessionArtifactSource('local'), undefined)
    assert.equal(parseMetisSessionArtifactSource(42), undefined)

    const kind: MetisSessionArtifactKind = 'markdown'
    const source: MetisSessionArtifactSource = 'agy-brain'
    const artifact: MetisSessionArtifact = {
      id: 'art-plan',
      sessionId: 'acp-agy-1',
      name: 'implementation_plan.md',
      title: 'Implementation Plan',
      summary: 'M7 session artifacts plan',
      artifactType: 'implementation_plan',
      kind,
      relativePath: 'implementation_plan.md',
      mimeType: 'text/markdown',
      bytes: 1024,
      updatedAtMs: 1700000010000,
      revision: 'rev-1',
      source,
    }
    const content: MetisSessionArtifactContent = {
      artifact,
      encoding: 'utf8',
      content: '# Plan\n\n- Layer 1\n',
      truncated: false,
    }
    const listQuery: HostSessionArtifactsQuery = { sessionId: 'acp-agy-1' }
    const listRes: HostSessionArtifactsResponse = {
      sessionId: 'acp-agy-1',
      artifacts: [artifact],
    }
    const readQuery: HostSessionArtifactReadQuery = {
      sessionId: 'acp-agy-1',
      artifactId: 'art-plan',
      relativePath: 'implementation_plan.md',
    }
    const readRes: HostSessionArtifactReadResponse = { content }
    const missingRes: HostSessionArtifactReadResponse = { content: null }

    const artifactEvent: MetisArtifactUpdateEvent = {
      seq: 25,
      sessionId: 'acp-agy-1',
      protocol: 'acp',
      timestampMs: 1700000010500,
      kind: 'artifact_update',
      artifacts: [artifact],
      changedIds: ['art-plan'],
    }
    const asUnion: MetisSessionEvent = artifactEvent

    const summary: HostSessionSummary = {
      sessionId: 'acp-agy-1',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: '/repo',
      state: 'idle',
      archived: false,
      artifactCount: 1,
      artifacts: [artifact],
      capabilities: DEFAULT_HOST_RUNTIME_CAPABILITIES,
    }
    const eventsRes: HostSessionEventsResponse = {
      sessionId: 'acp-agy-1',
      protocol: 'acp',
      events: [asUnion],
      lastSeq: 25,
      hasMore: false,
      artifactCount: 1,
      artifacts: [artifact],
      session: summary,
    }

    assert.equal(METIS_RUNTIME_ROUTES.sessionArtifacts, '/api/metis/sessions/artifacts')
    assert.equal(listQuery.sessionId, 'acp-agy-1')
    assert.equal(listRes.artifacts.length, 1)
    assert.equal(readQuery.artifactId, 'art-plan')
    assert.equal(readRes.content?.encoding, 'utf8')
    assert.equal(missingRes.content, null)
    assert.equal(asUnion.kind, 'artifact_update')
    assert.deepEqual(asUnion.changedIds, ['art-plan'])
    assert.equal(summary.artifactCount, 1)
    assert.equal(eventsRes.artifacts?.[0]?.id, 'art-plan')
    assert.equal(eventsRes.artifactCount, 1)
  })
})

describe('sanitizeExternalElicitationUrl', () => {
  it('allows https:// URLs and marks remote vs localhost accurately', () => {
    const remote = sanitizeExternalElicitationUrl('  https://accounts.example.com/oauth?state=abc  ')
    assert.deepEqual(remote, {
      safe: true,
      url: 'https://accounts.example.com/oauth?state=abc',
      origin: 'https://accounts.example.com',
      host: 'accounts.example.com',
      protocol: 'https:',
      isLocalhost: false,
    })

    const localHttps = sanitizeExternalElicitationUrl('https://localhost:8443/callback')
    assert.equal(localHttps.safe, true)
    assert.equal(localHttps.protocol, 'https:')
    assert.equal(localHttps.isLocalhost, true)
  })

  it('allows loopback http:// URLs with isLocalhost: true for local OAuth callbacks', () => {
    for (const candidate of [
      'http://localhost:3000/oauth/callback',
      'http://127.0.0.1:4123/auth',
      'http://[::1]:8080/login',
    ]) {
      const checked = sanitizeExternalElicitationUrl(candidate)
      assert.equal(checked.safe, true, `expected ${candidate} to be allowed`)
      assert.equal(checked.protocol, 'http:')
      assert.equal(checked.isLocalhost, true)
      assert.ok(checked.url)
      assert.ok(checked.origin)
      assert.ok(checked.host)
    }
  })

  it('rejects dangerous schemes, remote http://, control characters, and malformed URLs', () => {
    const rejected = [
      '',
      '   ',
      'not-a-url',
      'http://example.com/login',
      'http://192.168.1.10:3000/login',
      'http://localhost.evil.com/login',
      'javascript:alert(1)',
      'JAVASCRIPT:void(0)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'blob:https://example.com/1234',
      'ftp://example.com/file',
      'https://example.com/\nnewline',
      'https://example.com/\r\n',
      '\thttps://example.com/login',
      '\u0000https://example.com/login',
    ]

    for (const candidate of rejected) {
      const checked = sanitizeExternalElicitationUrl(candidate)
      assert.equal(checked.safe, false, `expected ${candidate} to be rejected`)
      assert.ok(checked.reason)
      assert.equal(checked.url, undefined)
    }
  })
})
