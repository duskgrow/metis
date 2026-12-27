import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  FAST_MODEL_CONFIG_SCHEMA_VERSION,
  FAST_MODEL_ERROR_CODES,
  FAST_MODEL_SLOT_KINDS,
  FAST_MODEL_TIERS,
  FAST_SLOT_INTENTS,
  FastModelValidationError,
  METIS_WORK_ROUTES,
  SIDECAR_EVENT_KINDS,
  SIDECAR_MESSAGE_ROLES,
  WORK_DISPATCH_ROLE_IDS,
  WORK_INTAKE_MODES,
  WORK_INTAKE_TRIAGE_STATES,
  WORK_STREAM_EVENT_KINDS,
  WORK_TRIAGE_ACTIONS,
  createDefaultFastModelConfig,
  detectPlaintextSecretInFastModelInput,
  mergeFastModelConfig,
  parseFastModelConfig,
  parseFastModelConfigUpdateRequest,
  parseFastModelEndpointProfile,
  parseFastModelSlotConfig,
  parseFastModelSlotKind,
  parseFastModelTier,
  parseFastSlotIntent,
  parseFastSlotsRequest,
  parseFastSlotsResponse,
  parseSidecarEventKind,
  parseSidecarMessageRole,
  parseWorkDispatchRoleId,
  parseWorkIntakeMode,
  parseWorkIntakeTriageState,
  parseWorkStreamEventKind,
  parseWorkTriageAction,
} from '../dist/index.js'

describe('FastModel protocol contracts, defaults, and parsers', () => {
  it('exposes canonical constants and default dual-slot config (decision: off, ask: engine_reuse)', () => {
    assert.equal(FAST_MODEL_CONFIG_SCHEMA_VERSION, 1)
    assert.deepEqual(FAST_MODEL_TIERS, ['off', 'local', 'fast_cloud', 'engine_reuse'])
    assert.deepEqual(FAST_MODEL_SLOT_KINDS, ['decision', 'ask'])
    assert.deepEqual(FAST_SLOT_INTENTS, ['capture', 'dispatch', 'ask'])
    assert.ok(FAST_MODEL_ERROR_CODES.includes('ERR_PLAINTEXT_SECRET_FORBIDDEN'))

    assert.equal(parseFastModelTier(' LOCAL '), 'local')
    assert.equal(parseFastModelTier('Fast_Cloud'), 'fast_cloud')
    assert.equal(parseFastModelTier('engine_reuse'), 'engine_reuse')
    assert.equal(parseFastModelTier('off'), 'off')
    assert.equal(parseFastModelTier('cloud'), undefined)
    assert.equal(parseFastModelTier(null), undefined)

    assert.equal(parseFastModelSlotKind('DECISION'), 'decision')
    assert.equal(parseFastModelSlotKind('ask'), 'ask')
    assert.equal(parseFastModelSlotKind('other'), undefined)

    assert.equal(parseFastSlotIntent('DISPATCH'), 'dispatch')
    assert.equal(parseFastSlotIntent('unknown'), undefined)

    const defaults = createDefaultFastModelConfig()
    assert.deepEqual(defaults, {
      schemaVersion: 1,
      decision: { tier: 'off' },
      ask: { tier: 'engine_reuse' },
    })
    assert.deepEqual(parseFastModelConfig({}), defaults)
  })

  it('parses valid sharedProfile, per-slot profileOverride, and merges updates deterministically', () => {
    const parsed = parseFastModelConfig({
      schemaVersion: 1,
      sharedProfile: {
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o-mini',
        apiKeyEnvVar: 'METIS_FAST_API_KEY',
        timeoutMs: 2500,
        label: 'Fast Cloud',
      },
      decision: {
        tier: 'fast_cloud',
        timeoutMs: 1200,
      },
      ask: {
        tier: 'local',
        profileOverride: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:7b',
          credentialRef: 'provider:ollama-lan',
          allowPrivateHttp: true,
        },
      },
    })

    assert.equal(parsed.decision.tier, 'fast_cloud')
    assert.equal(parsed.decision.timeoutMs, 1200)
    assert.equal(parsed.sharedProfile?.apiKeyEnvVar, 'METIS_FAST_API_KEY')
    assert.equal(parsed.ask.tier, 'local')
    assert.equal(parsed.ask.profileOverride?.allowPrivateHttp, true)
    assert.equal(parsed.ask.profileOverride?.credentialRef, 'provider:ollama-lan')

    const patch = parseFastModelConfigUpdateRequest({
      decision: { tier: 'off', profileOverride: null },
      sharedProfile: null,
    })
    const merged = mergeFastModelConfig(parsed, patch, '2026-12-26T00:00:00.000Z')
    assert.equal(merged.sharedProfile, undefined)
    assert.equal(merged.decision.tier, 'off')
    assert.equal(merged.decision.profileOverride, null)
    assert.equal(merged.ask.tier, 'local')
    assert.equal(merged.updatedAt, '2026-12-26T00:00:00.000Z')
  })

  it('rejects plaintext API keys, secret keys, bearer tokens, and URL userinfo with ERR_PLAINTEXT_SECRET_FORBIDDEN', () => {
    const forbiddenPayloads: unknown[] = [
      { sharedProfile: { apiKey: 'sk-test-1234567890' } },
      { sharedProfile: { api_key: 'any-value' } },
      { sharedProfile: { secret: 'my-secret' } },
      { sharedProfile: { token: 'my-token' } },
      { sharedProfile: { headers: { Authorization: 'Bearer abc' } } },
      { sharedProfile: { apiKeyEnvVar: 'sk-proj-1234567890abcdef' } },
      { sharedProfile: { apiKeyEnvVar: 'Bearer some-token' } },
      { sharedProfile: { credentialRef: 'sk-1234567890abcdef' } },
      { sharedProfile: { credentialRef: 'Bearer secret123' } },
      { sharedProfile: { baseUrl: 'https://user:pass@api.example.com/v1' } },
      { sharedProfile: { baseUrl: 'https://api.example.com/v1?api_key=sk-1234567890' } },
      { sharedProfile: { baseUrl: 'https://api.example.com/v1?foo=sk-1234567890' } },
      { sharedProfile: { baseUrl: 'https://api.example.com/v1?token=opaque-secret' } },
      { sharedProfile: { baseUrl: 'https://api.example.com/v1#access_token=opaque-secret' } },
      { sharedProfile: { baseUrl: 'https://api.example.com/v1#sk-1234567890' } },
      { decision: { tier: 'fast_cloud', profileOverride: { label: 'sk-live-abcdef123456' } } },
      {
        ask: {
          tier: 'fast_cloud',
          profileOverride: { model: ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') },
        },
      },
    ]

    for (const payload of forbiddenPayloads) {
      assert.ok(
        detectPlaintextSecretInFastModelInput(payload),
        `Expected secret detector to flag ${JSON.stringify(payload)}`,
      )
      assert.throws(
        () => parseFastModelConfigUpdateRequest(payload),
        (err: unknown) =>
          err instanceof FastModelValidationError &&
          err.code === 'ERR_PLAINTEXT_SECRET_FORBIDDEN',
        `Expected ERR_PLAINTEXT_SECRET_FORBIDDEN for ${JSON.stringify(payload)}`,
      )
    }
  })

  it('rejects malformed URLs, invalid env var names, path traversal credentialRefs, and unknown keys', () => {
    assert.throws(
      () => parseFastModelEndpointProfile({ baseUrl: 'ftp://example.com/v1' }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_FAST_MODEL_INVALID_CONFIG',
    )
    assert.throws(
      () => parseFastModelEndpointProfile({ baseUrl: 'https://api.example.com/v1?version=2026' }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_FAST_MODEL_INVALID_CONFIG',
    )
    assert.throws(
      () => parseFastModelEndpointProfile({ baseUrl: 'https://api.example.com/v1#section' }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_FAST_MODEL_INVALID_CONFIG',
    )
    assert.throws(
      () => parseFastModelEndpointProfile({ baseUrl: 'https://api.example.com/v1?api_key=sk-1234567890' }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_PLAINTEXT_SECRET_FORBIDDEN',
    )
    assert.throws(
      () => parseFastModelEndpointProfile({ apiKeyEnvVar: '123_INVALID' }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_FAST_MODEL_INVALID_CONFIG',
    )
    assert.throws(
      () => parseFastModelEndpointProfile({ credentialRef: '../etc/passwd' }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_FAST_MODEL_INVALID_CONFIG',
    )
    assert.throws(
      () => parseFastModelEndpointProfile({ unknownField: true }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_FAST_MODEL_INVALID_CONFIG',
    )
    assert.throws(
      () => parseFastModelSlotConfig({ tier: 'invalid' }, 'off'),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_FAST_MODEL_INVALID_CONFIG',
    )
    assert.throws(
      () => parseFastModelEndpointProfile({ timeoutMs: 50 }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_FAST_MODEL_INVALID_CONFIG',
    )
  })

  it('validates and normalizes FastSlotsRequest and FastSlotsResponse deterministically', () => {
    const req = parseFastSlotsRequest({
      text: '  Fix SSE reconnect jitter in metis  ',
      currentIntent: 'CAPTURE',
      currentProjectKey: 'metis',
      workspaces: [
        { id: 'ws-1', projectKey: 'metis', label: 'Metis', cwd: '/home/dev/metis', hostId: 'local' },
      ],
      availableRoles: ['orchestrator', 'planner', 'explorer'],
    })
    assert.equal(req.text, 'Fix SSE reconnect jitter in metis')
    assert.equal(req.currentIntent, 'capture')
    assert.equal(req.workspaces?.length, 1)

    assert.throws(
      () => parseFastSlotsRequest({ text: '   ' }),
      (err: unknown) =>
        err instanceof FastModelValidationError && err.code === 'ERR_FAST_MODEL_INVALID_CONFIG',
    )

    const resp = parseFastSlotsResponse({
      ok: true,
      enabled: true,
      latencyMs: 142.7,
      suggestion: {
        projectKey: 'metis',
        suggestedRoleId: 'orchestrator',
        suggestedIntent: 'DISPATCH',
        confidence: 1.5,
        reason: 'Matches metis repo',
      },
    })
    assert.equal(resp.enabled, true)
    assert.equal(resp.latencyMs, 143)
    assert.equal(resp.suggestion?.confidence, 1)
    assert.equal(resp.suggestion?.suggestedIntent, 'dispatch')
    assert.equal(resp.suggestion?.projectKey, 'metis')
  })
})

describe('Work OS v2 routes & parsers', () => {
  it('exposes all 32 static work routes and parses new control-plane enums cleanly', () => {
    assert.equal(Object.keys(METIS_WORK_ROUTES).length, 32)
    assert.equal(METIS_WORK_ROUTES.autopilot, '/api/metis/work/autopilot')
    assert.equal(METIS_WORK_ROUTES.stream, '/api/metis/work/stream')
    assert.equal(METIS_WORK_ROUTES.dispatch, '/api/metis/work/dispatch')
    assert.equal(METIS_WORK_ROUTES.triage, '/api/metis/work/triage')
    assert.equal(METIS_WORK_ROUTES.sidecarThreads, '/api/metis/work/sidecar/threads')
    assert.equal(METIS_WORK_ROUTES.sidecarThread, '/api/metis/work/sidecar/thread')
    assert.equal(METIS_WORK_ROUTES.sidecarAsk, '/api/metis/work/sidecar/ask')
    assert.equal(METIS_WORK_ROUTES.sidecarCancel, '/api/metis/work/sidecar/cancel')
    assert.equal(METIS_WORK_ROUTES.sidecarEvents, '/api/metis/work/sidecar/events')
    assert.equal(METIS_WORK_ROUTES.sidecarPromote, '/api/metis/work/sidecar/promote')

    assert.deepEqual(WORK_INTAKE_MODES, ['standard', 'fast_capture'])
    assert.equal(parseWorkIntakeMode('FAST_CAPTURE'), 'fast_capture')
    assert.equal(parseWorkIntakeMode('unknown'), undefined)

    assert.deepEqual(WORK_DISPATCH_ROLE_IDS, ['orchestrator', 'planner', 'explorer'])
    assert.equal(parseWorkDispatchRoleId('EXPLORER'), 'explorer')
    assert.equal(parseWorkDispatchRoleId('chief'), undefined)

    assert.ok(WORK_STREAM_EVENT_KINDS.includes('work_triage_suggested'))
    assert.equal(parseWorkStreamEventKind('DECISION_QUEUE_UPDATED'), 'decision_queue_updated')
    assert.equal(parseWorkStreamEventKind('bogus'), undefined)

    assert.ok(WORK_INTAKE_TRIAGE_STATES.includes('suggested_conflict'))
    assert.equal(parseWorkIntakeTriageState('SUGGESTED_MERGE'), 'suggested_merge')

    assert.ok(WORK_TRIAGE_ACTIONS.includes('accept_conflict'))
    assert.equal(parseWorkTriageAction('PROMOTE_READY'), 'promote_ready')
    assert.equal(parseWorkTriageAction('delete'), undefined)

    assert.deepEqual(SIDECAR_MESSAGE_ROLES, ['user', 'assistant'])
    assert.equal(parseSidecarMessageRole('ASSISTANT'), 'assistant')
    assert.equal(parseSidecarMessageRole('system'), undefined)

    assert.deepEqual(SIDECAR_EVENT_KINDS, ['delta', 'completed', 'cancelled', 'error'])
    assert.equal(parseSidecarEventKind('CANCELLED'), 'cancelled')
    assert.equal(parseSidecarEventKind('other'), undefined)
  })
})
