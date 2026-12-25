/**
 * Isomorphic Metis Fast Model (L1 FastDecisionPort) configuration & slot suggestion
 * protocol contract, strict validators, and plaintext-secret rejection guards.
 *
 * Hard invariants:
 * - ZERO `node:*` imports
 * - ZERO third-party dependencies
 * - Node 24 `erasableSyntaxOnly: true` compatible (no `enum`, no `namespace`, no parameter properties)
 * - ZERO plaintext API keys / tokens / secrets allowed anywhere in config payloads
 */

export const FAST_MODEL_CONFIG_SCHEMA_VERSION = 1 as const

/** Canonical execution tiers for L1 FastDecisionPort slots. */
export const FAST_MODEL_TIERS = ['off', 'local', 'fast_cloud', 'engine_reuse'] as const

export type FastModelTier = (typeof FAST_MODEL_TIERS)[number]

/** Narrow an arbitrary value to a canonical `FastModelTier`. */
export function parseFastModelTier(value: unknown): FastModelTier | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return FAST_MODEL_TIERS.find((tier) => tier === normalized)
}

/** Canonical dual-slot identifiers for L1 FastDecisionPort. */
export const FAST_MODEL_SLOT_KINDS = ['decision', 'ask'] as const

export type FastModelSlotKind = (typeof FAST_MODEL_SLOT_KINDS)[number]

/** Narrow an arbitrary value to a canonical `FastModelSlotKind`. */
export function parseFastModelSlotKind(value: unknown): FastModelSlotKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return FAST_MODEL_SLOT_KINDS.find((slot) => slot === normalized)
}

/** Canonical micro-intents for Quick Summon slot suggestion (`POST /api/metis/runtime/fast-slots`). */
export const FAST_SLOT_INTENTS = ['capture', 'dispatch', 'ask'] as const

export type FastSlotIntent = (typeof FAST_SLOT_INTENTS)[number]

/** Narrow an arbitrary value to a canonical `FastSlotIntent`. */
export function parseFastSlotIntent(value: unknown): FastSlotIntent | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return FAST_SLOT_INTENTS.find((intent) => intent === normalized)
}

/** Canonical error codes surfaced by Fast Model config validation and runtime endpoints. */
export const FAST_MODEL_ERROR_CODES = [
  'ERR_PLAINTEXT_SECRET_FORBIDDEN',
  'ERR_FAST_MODEL_INVALID_CONFIG',
  'ERR_FAST_MODEL_DISABLED',
  'ERR_FAST_MODEL_UNAVAILABLE',
  'ERR_FAST_MODEL_SSRF_BLOCKED',
  'ERR_FAST_MODEL_TIMEOUT',
  'ERR_FAST_MODEL_CREDENTIAL_MISSING',
] as const

export type FastModelErrorCode = (typeof FAST_MODEL_ERROR_CODES)[number]

/** Typed validation error carrying a canonical `FastModelErrorCode`. */
export class FastModelValidationError extends Error {
  readonly code: FastModelErrorCode

  constructor(code: FastModelErrorCode, message: string) {
    super(message)
    this.name = 'FastModelValidationError'
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// Configuration & Slot Suggestion DTOs
// ---------------------------------------------------------------------------

/**
 * Provider-neutral endpoint profile for L1 FastDecisionPort inference.
 *
 * Security invariant: NEVER stores plaintext API keys, bearer tokens, or raw
 * credentials — ONLY `apiKeyEnvVar` or `credentialRef` is permitted.
 */
export interface FastModelEndpointProfile {
  /** Base URL for an OpenAI-compatible inference endpoint (http/https). */
  readonly baseUrl?: string
  /** Target model identifier exposed by the endpoint or reused engine. */
  readonly model?: string
  /** Environment variable name holding the API key (e.g. `OPENAI_API_KEY`). */
  readonly apiKeyEnvVar?: string
  /** Host credential store reference resolved via injected `credentialResolver`. */
  readonly credentialRef?: string
  /** Explicit opt-in required to allow plaintext HTTP or private/LAN endpoints. */
  readonly allowPrivateHttp?: boolean
  /** Optional request timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Optional host engine ID hint when tier is `engine_reuse`. */
  readonly engineId?: string
  /** Optional human-readable label for UI display. */
  readonly label?: string
}

/** Configuration for a single L1 FastDecisionPort slot (`decision` or `ask`). */
export interface FastModelSlotConfig {
  readonly tier: FastModelTier
  /** Optional per-slot endpoint profile overriding `sharedProfile`. */
  readonly profileOverride?: FastModelEndpointProfile | null
  /** Optional per-slot timeout override in milliseconds. */
  readonly timeoutMs?: number
}

/**
 * Persisted dual-slot configuration stored at `$METIS_HOME/host/fast-model.json` (`0o600`).
 *
 * Defaults:
 * - `decision.tier`: `'off'` (zero-config pure L0 deterministic operation)
 * - `ask.tier`: `'engine_reuse'` (zero extra API keys by reusing host engine)
 */
export interface FastModelConfigDto {
  readonly schemaVersion: 1
  readonly sharedProfile?: FastModelEndpointProfile | null
  readonly decision: FastModelSlotConfig
  readonly ask: FastModelSlotConfig
  readonly updatedAt?: string
}

/** Partial or full update payload accepted by `PUT /api/metis/runtime/fast-model`. */
export interface FastModelConfigUpdateRequest {
  readonly schemaVersion?: 1
  readonly sharedProfile?: FastModelEndpointProfile | null
  readonly decision?: FastModelSlotConfig
  readonly ask?: FastModelSlotConfig
}

/** Sanitized runtime availability summary for one L1 slot. */
export interface FastModelSlotStatusDto {
  readonly tier: FastModelTier
  readonly configured: boolean
  readonly effectiveLabel?: string
  readonly warning?: string
}

/** Response returned by `GET` and `PUT /api/metis/runtime/fast-model`. */
export interface FastModelConfigResponse {
  readonly ok: true
  readonly config: FastModelConfigDto
  readonly status?: {
    readonly decision: FastModelSlotStatusDto
    readonly ask: FastModelSlotStatusDto
  }
  readonly availableCredentialRefs?: readonly string[]
}

/** Workspace candidate passed to bounded L1 slot suggestion. */
export interface FastSlotsWorkspaceCandidateDto {
  readonly id?: string
  readonly projectKey: string
  readonly label?: string
  readonly cwd?: string
  readonly hostId?: string
}

/** Bounded request body for `POST /api/metis/runtime/fast-slots`. */
export interface FastSlotsRequest {
  readonly text: string
  readonly currentIntent?: FastSlotIntent
  readonly currentProjectKey?: string | null
  readonly currentCwd?: string | null
  readonly workspaces?: readonly FastSlotsWorkspaceCandidateDto[]
  readonly availableRoles?: readonly string[]
}

/** Non-destructive bounded slot suggestion returned by `L1-Decision`. */
export interface FastSlotsSuggestionDto {
  readonly projectKey?: string | null
  readonly workspaceCwd?: string | null
  readonly suggestedRoleId?: string | null
  readonly suggestedIntent?: FastSlotIntent | null
  readonly suggestedTitle?: string | null
  readonly confidence: number
  readonly reason?: string
}

/** Response returned by `POST /api/metis/runtime/fast-slots`. */
export interface FastSlotsResponse {
  readonly ok: true
  readonly enabled: boolean
  readonly degraded?: boolean
  readonly reason?: string
  readonly latencyMs?: number
  readonly suggestion: FastSlotsSuggestionDto | null
}

// ---------------------------------------------------------------------------
// Strict Validators, Plaintext Secret Rejection & Normalization
// ---------------------------------------------------------------------------

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const FORBIDDEN_SECRET_KEYS: ReadonlySet<string> = new Set([
  'apikey',
  'api_key',
  'secret',
  'secretkey',
  'secret_key',
  'token',
  'accesstoken',
  'access_token',
  'authtoken',
  'auth_token',
  'bearertoken',
  'bearer_token',
  'password',
  'passwd',
  'authorization',
  'privatekey',
  'private_key',
  'headers',
])

const ALLOWED_PROFILE_KEYS: ReadonlySet<string> = new Set([
  'baseUrl',
  'model',
  'apiKeyEnvVar',
  'credentialRef',
  'allowPrivateHttp',
  'timeoutMs',
  'engineId',
  'label',
])

const ALLOWED_SLOT_KEYS: ReadonlySet<string> = new Set([
  'tier',
  'profileOverride',
  'timeoutMs',
])

const ALLOWED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'sharedProfile',
  'decision',
  'ask',
  'updatedAt',
])

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const CREDENTIAL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const PLAINTEXT_SECRET_VALUE_RE =
  /(?:^|\s)(?:bearer\s+\S+|sk-[A-Za-z0-9_-]{8,}|sk_(?:live|test|proj)_[A-Za-z0-9_-]{8,}|pk_(?:live|test)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/i

const MAX_URL_LENGTH = 2048
const MAX_MODEL_LENGTH = 256
const MAX_LABEL_LENGTH = 128
const MAX_ENGINE_ID_LENGTH = 128
const MAX_TIMEOUT_MS = 120_000
const MIN_TIMEOUT_MS = 100
const MAX_SLOTS_TEXT_CHARS = 8_192
const MAX_SLOTS_WORKSPACES = 128
const MAX_SLOTS_ROLES = 32

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getSafeOwnEntries(record: Record<string, unknown>): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = []
  for (const [key, value] of Object.entries(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue
    out.push([key, value])
  }
  return out
}

function getSafeProp(record: Record<string, unknown>, key: string): unknown {
  if (FORBIDDEN_OBJECT_KEYS.has(key)) return undefined
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
}

function looksLikePlaintextSecret(value: string): boolean {
  return PLAINTEXT_SECRET_VALUE_RE.test(value.trim())
}

function isForbiddenSecretParamKey(key: string): boolean {
  const normalized = key.trim().toLowerCase().replace(/-/g, '_')
  if (FORBIDDEN_SECRET_KEYS.has(normalized)) return true
  const compact = normalized.replace(/_/g, '')
  if (FORBIDDEN_SECRET_KEYS.has(compact)) return true
  const withoutXPrefix = normalized.replace(/^x_/, '')
  return (
    FORBIDDEN_SECRET_KEYS.has(withoutXPrefix) ||
    FORBIDDEN_SECRET_KEYS.has(withoutXPrefix.replace(/_/g, ''))
  )
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function detectUrlPlaintextSecret(parsed: URL, fieldPath: string): string | undefined {
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return `${fieldPath} must not embed credentials in URL userinfo`
  }

  for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
    if (
      isForbiddenSecretParamKey(paramKey) ||
      looksLikePlaintextSecret(paramKey) ||
      looksLikePlaintextSecret(paramValue)
    ) {
      return `${fieldPath} must not embed credentials or secrets in URL query parameters`
    }
  }

  if (parsed.hash.length > 0) {
    const rawFragment = parsed.hash.slice(1)
    const decodedFragment = safeDecodeURIComponent(rawFragment)
    if (looksLikePlaintextSecret(rawFragment) || looksLikePlaintextSecret(decodedFragment)) {
      return `${fieldPath} must not embed credentials or secrets in URL fragment`
    }
    const fragmentParams = new URLSearchParams(rawFragment)
    for (const [fragKey, fragValue] of fragmentParams.entries()) {
      if (
        isForbiddenSecretParamKey(fragKey) ||
        looksLikePlaintextSecret(fragKey) ||
        looksLikePlaintextSecret(fragValue)
      ) {
        return `${fieldPath} must not embed credentials or secrets in URL fragment`
      }
    }
  }

  return undefined
}

/**
 * Recursively inspect an untrusted Fast Model configuration payload for forbidden
 * secret-bearing keys (`apiKey`, `secret`, `token`, `headers`, etc.) or plaintext
 * secret values (`sk-...`, `Bearer ...`, private key blocks, URL userinfo).
 *
 * Returns a human-readable reason string if a secret is detected, or `undefined` if clean.
 */
export function detectPlaintextSecretInFastModelInput(
  raw: unknown,
  fieldPath = 'fastModel',
  depth = 0,
): string | undefined {
  if (depth > 8 || raw === null || raw === undefined) return undefined
  if (typeof raw === 'string') {
    if (looksLikePlaintextSecret(raw)) {
      return `${fieldPath} appears to contain a plaintext secret or bearer token`
    }
    return undefined
  }
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 1) {
      const hit = detectPlaintextSecretInFastModelInput(raw[i], `${fieldPath}[${i}]`, depth + 1)
      if (hit) return hit
    }
    return undefined
  }
  if (!isPlainRecord(raw)) return undefined

  for (const [key, value] of getSafeOwnEntries(raw)) {
    const lowerKey = key.toLowerCase()
    if (FORBIDDEN_SECRET_KEYS.has(lowerKey)) {
      return `${fieldPath}.${key} is forbidden; store only apiKeyEnvVar or credentialRef`
    }
    if (lowerKey === 'baseurl' && typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) {
        try {
          const parsed = new URL(trimmed)
          const urlSecretHit = detectUrlPlaintextSecret(parsed, `${fieldPath}.${key}`)
          if (urlSecretHit) {
            return urlSecretHit
          }
        } catch {
          // Malformed URL will be rejected by baseUrl validator.
        }
      }
    }
    const nestedHit = detectPlaintextSecretInFastModelInput(
      value,
      `${fieldPath}.${key}`,
      depth + 1,
    )
    if (nestedHit) return nestedHit
  }
  return undefined
}

function assertNoPlaintextSecrets(raw: unknown, fieldPath: string): void {
  const hit = detectPlaintextSecretInFastModelInput(raw, fieldPath)
  if (hit) {
    throw new FastModelValidationError('ERR_PLAINTEXT_SECRET_FORBIDDEN', hit)
  }
}

function validateBoundedText(
  value: unknown,
  fieldPath: string,
  maxLen: number,
): string {
  if (typeof value !== 'string') {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: expected a non-empty string`,
    )
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: must not contain control characters`,
    )
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: expected a non-empty string`,
    )
  }
  if (looksLikePlaintextSecret(trimmed)) {
    throw new FastModelValidationError(
      'ERR_PLAINTEXT_SECRET_FORBIDDEN',
      `Invalid ${fieldPath}: plaintext secrets are forbidden`,
    )
  }
  if (trimmed.length > maxLen) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: length ${trimmed.length} exceeds maximum of ${maxLen}`,
    )
  }
  return trimmed
}

function validateBaseUrl(value: unknown, fieldPath: string): string {
  const trimmed = validateBoundedText(value, fieldPath, MAX_URL_LENGTH)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: expected a valid http(s) URL`,
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: protocol must be http: or https:`,
    )
  }
  const urlSecretHit = detectUrlPlaintextSecret(parsed, fieldPath)
  if (urlSecretHit) {
    throw new FastModelValidationError('ERR_PLAINTEXT_SECRET_FORBIDDEN', `Invalid ${urlSecretHit}`)
  }
  if (
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: must not include query strings or fragments`,
    )
  }
  return trimmed
}

function validateApiKeyEnvVar(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string') {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: expected an environment variable name string`,
    )
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: must not contain control characters`,
    )
  }
  const trimmed = value.trim()
  if (looksLikePlaintextSecret(trimmed)) {
    throw new FastModelValidationError(
      'ERR_PLAINTEXT_SECRET_FORBIDDEN',
      `Invalid ${fieldPath}: plaintext secret detected; provide only an environment variable name`,
    )
  }
  if (!ENV_VAR_NAME_RE.test(trimmed)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: must be a valid environment variable name (e.g. OPENAI_API_KEY)`,
    )
  }
  return trimmed
}

function validateCredentialRef(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string') {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: expected a credential reference string`,
    )
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: must not contain control characters`,
    )
  }
  const trimmed = value.trim()
  if (looksLikePlaintextSecret(trimmed)) {
    throw new FastModelValidationError(
      'ERR_PLAINTEXT_SECRET_FORBIDDEN',
      `Invalid ${fieldPath}: plaintext secret detected; provide only a credential store reference`,
    )
  }
  if (trimmed.includes('..') || !CREDENTIAL_REF_RE.test(trimmed)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: expected a safe credential reference identifier`,
    )
  }
  return trimmed
}

function validateTimeoutMs(value: unknown, fieldPath: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: expected an integer number of milliseconds`,
    )
  }
  if (value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} ms`,
    )
  }
  return value
}

/** Create a fresh default `FastModelConfigDto` (`decision: off`, `ask: engine_reuse`). */
export function createDefaultFastModelConfig(): FastModelConfigDto {
  return {
    schemaVersion: FAST_MODEL_CONFIG_SCHEMA_VERSION,
    decision: { tier: 'off' },
    ask: { tier: 'engine_reuse' },
  }
}

/**
 * Strictly validate and normalize a `FastModelEndpointProfile`.
 * Rejects unknown keys, plaintext secrets (`ERR_PLAINTEXT_SECRET_FORBIDDEN`),
 * malformed URLs, and invalid `apiKeyEnvVar` / `credentialRef` identifiers.
 */
export function parseFastModelEndpointProfile(
  raw: unknown,
  fieldPath = 'profile',
): FastModelEndpointProfile {
  assertNoPlaintextSecrets(raw, fieldPath)
  if (!isPlainRecord(raw)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: expected an object`,
    )
  }

  for (const [key] of getSafeOwnEntries(raw)) {
    if (!ALLOWED_PROFILE_KEYS.has(key)) {
      throw new FastModelValidationError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        `Invalid ${fieldPath}: unknown key "${key}"`,
      )
    }
  }

  const rawBaseUrl = getSafeProp(raw, 'baseUrl')
  const baseUrl =
    rawBaseUrl !== undefined && rawBaseUrl !== ''
      ? validateBaseUrl(rawBaseUrl, `${fieldPath}.baseUrl`)
      : undefined

  const rawModel = getSafeProp(raw, 'model')
  const model =
    rawModel !== undefined && rawModel !== ''
      ? validateBoundedText(rawModel, `${fieldPath}.model`, MAX_MODEL_LENGTH)
      : undefined

  const rawApiKeyEnvVar = getSafeProp(raw, 'apiKeyEnvVar')
  const apiKeyEnvVar =
    rawApiKeyEnvVar !== undefined && rawApiKeyEnvVar !== ''
      ? validateApiKeyEnvVar(rawApiKeyEnvVar, `${fieldPath}.apiKeyEnvVar`)
      : undefined

  const rawCredentialRef = getSafeProp(raw, 'credentialRef')
  const credentialRef =
    rawCredentialRef !== undefined && rawCredentialRef !== ''
      ? validateCredentialRef(rawCredentialRef, `${fieldPath}.credentialRef`)
      : undefined

  const rawAllowPrivateHttp = getSafeProp(raw, 'allowPrivateHttp')
  let allowPrivateHttp: boolean | undefined
  if (rawAllowPrivateHttp !== undefined) {
    if (typeof rawAllowPrivateHttp !== 'boolean') {
      throw new FastModelValidationError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        `Invalid ${fieldPath}.allowPrivateHttp: expected a boolean`,
      )
    }
    allowPrivateHttp = rawAllowPrivateHttp
  }

  const rawTimeoutMs = getSafeProp(raw, 'timeoutMs')
  const timeoutMs =
    rawTimeoutMs !== undefined
      ? validateTimeoutMs(rawTimeoutMs, `${fieldPath}.timeoutMs`)
      : undefined

  const rawEngineId = getSafeProp(raw, 'engineId')
  const engineId =
    rawEngineId !== undefined && rawEngineId !== ''
      ? validateBoundedText(rawEngineId, `${fieldPath}.engineId`, MAX_ENGINE_ID_LENGTH)
      : undefined

  const rawLabel = getSafeProp(raw, 'label')
  const label =
    rawLabel !== undefined && rawLabel !== ''
      ? validateBoundedText(rawLabel, `${fieldPath}.label`, MAX_LABEL_LENGTH)
      : undefined

  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(apiKeyEnvVar !== undefined ? { apiKeyEnvVar } : {}),
    ...(credentialRef !== undefined ? { credentialRef } : {}),
    ...(allowPrivateHttp !== undefined ? { allowPrivateHttp } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(engineId !== undefined ? { engineId } : {}),
    ...(label !== undefined ? { label } : {}),
  }
}

/** Strictly validate and normalize a single `FastModelSlotConfig`. */
export function parseFastModelSlotConfig(
  raw: unknown,
  defaultTier: FastModelTier,
  fieldPath = 'slot',
): FastModelSlotConfig {
  assertNoPlaintextSecrets(raw, fieldPath)
  if (!isPlainRecord(raw)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid ${fieldPath}: expected an object`,
    )
  }

  for (const [key] of getSafeOwnEntries(raw)) {
    if (!ALLOWED_SLOT_KEYS.has(key)) {
      throw new FastModelValidationError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        `Invalid ${fieldPath}: unknown key "${key}"`,
      )
    }
  }

  const rawTier = getSafeProp(raw, 'tier')
  let tier: FastModelTier
  if (rawTier === undefined) {
    tier = defaultTier
  } else {
    const parsed = parseFastModelTier(rawTier)
    if (!parsed) {
      throw new FastModelValidationError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        `Invalid ${fieldPath}.tier: expected one of ${FAST_MODEL_TIERS.join(', ')}`,
      )
    }
    tier = parsed
  }

  const rawOverride = getSafeProp(raw, 'profileOverride')
  let profileOverride: FastModelEndpointProfile | null | undefined
  if (rawOverride === null) {
    profileOverride = null
  } else if (rawOverride !== undefined) {
    profileOverride = parseFastModelEndpointProfile(rawOverride, `${fieldPath}.profileOverride`)
  }

  const rawTimeoutMs = getSafeProp(raw, 'timeoutMs')
  const timeoutMs =
    rawTimeoutMs !== undefined
      ? validateTimeoutMs(rawTimeoutMs, `${fieldPath}.timeoutMs`)
      : undefined

  return {
    tier,
    ...(profileOverride !== undefined ? { profileOverride } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }
}

/**
 * Strictly validate and normalize an arbitrary value into a canonical `FastModelConfigDto`.
 * Defaults `decision.tier` to `'off'` and `ask.tier` to `'engine_reuse'`.
 */
export function parseFastModelConfig(raw: unknown): FastModelConfigDto {
  assertNoPlaintextSecrets(raw, 'fastModel')
  if (!isPlainRecord(raw)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      'Invalid fast-model config: expected an object',
    )
  }

  for (const [key] of getSafeOwnEntries(raw)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new FastModelValidationError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        `Invalid fast-model config: unknown key "${key}"`,
      )
    }
  }

  const schemaVersion = getSafeProp(raw, 'schemaVersion')
  if (schemaVersion !== undefined && schemaVersion !== FAST_MODEL_CONFIG_SCHEMA_VERSION) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid fast-model config schemaVersion: expected ${FAST_MODEL_CONFIG_SCHEMA_VERSION}, got ${JSON.stringify(schemaVersion)}`,
    )
  }

  const rawShared = getSafeProp(raw, 'sharedProfile')
  let sharedProfile: FastModelEndpointProfile | null | undefined
  if (rawShared === null) {
    sharedProfile = null
  } else if (rawShared !== undefined) {
    sharedProfile = parseFastModelEndpointProfile(rawShared, 'fastModel.sharedProfile')
  }

  const rawDecision = getSafeProp(raw, 'decision')
  const decision =
    rawDecision !== undefined
      ? parseFastModelSlotConfig(rawDecision, 'off', 'fastModel.decision')
      : { tier: 'off' as const }

  const rawAsk = getSafeProp(raw, 'ask')
  const ask =
    rawAsk !== undefined
      ? parseFastModelSlotConfig(rawAsk, 'engine_reuse', 'fastModel.ask')
      : { tier: 'engine_reuse' as const }

  const rawUpdatedAt = getSafeProp(raw, 'updatedAt')
  let updatedAt: string | undefined
  if (rawUpdatedAt !== undefined) {
    updatedAt = validateBoundedText(rawUpdatedAt, 'fastModel.updatedAt', 64)
  }

  return {
    schemaVersion: FAST_MODEL_CONFIG_SCHEMA_VERSION,
    ...(sharedProfile !== undefined ? { sharedProfile } : {}),
    decision,
    ask,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

/**
 * Strictly validate and normalize a partial `FastModelConfigUpdateRequest` for
 * `PUT /api/metis/runtime/fast-model`. Rejects plaintext secrets with
 * `FastModelValidationError('ERR_PLAINTEXT_SECRET_FORBIDDEN', ...)`.
 */
export function parseFastModelConfigUpdateRequest(raw: unknown): FastModelConfigUpdateRequest {
  assertNoPlaintextSecrets(raw, 'fastModelUpdate')
  if (!isPlainRecord(raw)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      'Invalid fast-model update request: expected an object',
    )
  }

  for (const [key] of getSafeOwnEntries(raw)) {
    if (!ALLOWED_CONFIG_KEYS.has(key) || key === 'updatedAt') {
      throw new FastModelValidationError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        `Invalid fast-model update request: unknown key "${key}"`,
      )
    }
  }

  const schemaVersion = getSafeProp(raw, 'schemaVersion')
  if (schemaVersion !== undefined && schemaVersion !== FAST_MODEL_CONFIG_SCHEMA_VERSION) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      `Invalid fast-model update schemaVersion: expected ${FAST_MODEL_CONFIG_SCHEMA_VERSION}`,
    )
  }

  const rawShared = getSafeProp(raw, 'sharedProfile')
  let sharedProfile: FastModelEndpointProfile | null | undefined
  if (rawShared === null) {
    sharedProfile = null
  } else if (rawShared !== undefined) {
    sharedProfile = parseFastModelEndpointProfile(rawShared, 'fastModelUpdate.sharedProfile')
  }

  const rawDecision = getSafeProp(raw, 'decision')
  const decision =
    rawDecision !== undefined
      ? parseFastModelSlotConfig(rawDecision, 'off', 'fastModelUpdate.decision')
      : undefined

  const rawAsk = getSafeProp(raw, 'ask')
  const ask =
    rawAsk !== undefined
      ? parseFastModelSlotConfig(rawAsk, 'engine_reuse', 'fastModelUpdate.ask')
      : undefined

  return {
    ...(schemaVersion !== undefined ? { schemaVersion: FAST_MODEL_CONFIG_SCHEMA_VERSION } : {}),
    ...(sharedProfile !== undefined ? { sharedProfile } : {}),
    ...(decision !== undefined ? { decision } : {}),
    ...(ask !== undefined ? { ask } : {}),
  }
}

/** Merge a validated update patch onto a current `FastModelConfigDto`. */
export function mergeFastModelConfig(
  current: FastModelConfigDto,
  patch: unknown,
  updatedAt?: string,
): FastModelConfigDto {
  const base = parseFastModelConfig(current)
  const update = parseFastModelConfigUpdateRequest(patch)
  const sharedProfile =
    update.sharedProfile !== undefined ? update.sharedProfile : base.sharedProfile
  const decision = update.decision !== undefined ? update.decision : base.decision
  const ask = update.ask !== undefined ? update.ask : base.ask
  const nextUpdatedAt = updatedAt ?? base.updatedAt
  return {
    schemaVersion: FAST_MODEL_CONFIG_SCHEMA_VERSION,
    ...(sharedProfile !== undefined && sharedProfile !== null ? { sharedProfile } : {}),
    decision,
    ask,
    ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
  }
}

/** Strictly validate and normalize a `FastSlotsRequest` payload. */
export function parseFastSlotsRequest(raw: unknown): FastSlotsRequest {
  if (!isPlainRecord(raw)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      'Invalid fast-slots request: expected an object',
    )
  }

  const rawText = getSafeProp(raw, 'text')
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      'Invalid fast-slots request: text must be a non-empty string',
    )
  }
  const text = rawText.trim().slice(0, MAX_SLOTS_TEXT_CHARS)

  const rawCurrentIntent = getSafeProp(raw, 'currentIntent')
  let currentIntent: FastSlotIntent | undefined
  if (rawCurrentIntent !== undefined) {
    currentIntent = parseFastSlotIntent(rawCurrentIntent)
    if (!currentIntent) {
      throw new FastModelValidationError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        `Invalid fast-slots request.currentIntent: expected one of ${FAST_SLOT_INTENTS.join(', ')}`,
      )
    }
  }

  const rawCurrentProjectKey = getSafeProp(raw, 'currentProjectKey')
  let currentProjectKey: string | null | undefined
  if (rawCurrentProjectKey === null) {
    currentProjectKey = null
  } else if (typeof rawCurrentProjectKey === 'string') {
    const trimmed = rawCurrentProjectKey.trim()
    currentProjectKey = trimmed.length > 0 ? trimmed.slice(0, 256) : null
  } else if (rawCurrentProjectKey !== undefined) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      'Invalid fast-slots request.currentProjectKey: expected a string or null',
    )
  }

  const rawCurrentCwd = getSafeProp(raw, 'currentCwd')
  let currentCwd: string | null | undefined
  if (rawCurrentCwd === null) {
    currentCwd = null
  } else if (typeof rawCurrentCwd === 'string') {
    const trimmed = rawCurrentCwd.trim()
    currentCwd = trimmed.length > 0 ? trimmed.slice(0, 1024) : null
  } else if (rawCurrentCwd !== undefined) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      'Invalid fast-slots request.currentCwd: expected a string or null',
    )
  }

  const rawWorkspaces = getSafeProp(raw, 'workspaces')
  let workspaces: FastSlotsWorkspaceCandidateDto[] | undefined
  if (rawWorkspaces !== undefined) {
    if (!Array.isArray(rawWorkspaces)) {
      throw new FastModelValidationError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        'Invalid fast-slots request.workspaces: expected an array',
      )
    }
    workspaces = []
    for (const item of rawWorkspaces) {
      if (workspaces.length >= MAX_SLOTS_WORKSPACES) break
      if (!isPlainRecord(item)) continue
      const projectKey = getSafeProp(item, 'projectKey')
      if (typeof projectKey !== 'string' || projectKey.trim().length === 0) continue
      const id = getSafeProp(item, 'id')
      const label = getSafeProp(item, 'label')
      const cwd = getSafeProp(item, 'cwd')
      const hostId = getSafeProp(item, 'hostId')
      workspaces.push({
        ...(typeof id === 'string' && id.trim().length > 0 ? { id: id.trim() } : {}),
        projectKey: projectKey.trim().slice(0, 256),
        ...(typeof label === 'string' && label.trim().length > 0
          ? { label: label.trim().slice(0, 256) }
          : {}),
        ...(typeof cwd === 'string' && cwd.trim().length > 0
          ? { cwd: cwd.trim().slice(0, 1024) }
          : {}),
        ...(typeof hostId === 'string' && hostId.trim().length > 0
          ? { hostId: hostId.trim().slice(0, 128) }
          : {}),
      })
    }
  }

  const rawAvailableRoles = getSafeProp(raw, 'availableRoles')
  let availableRoles: string[] | undefined
  if (rawAvailableRoles !== undefined) {
    if (!Array.isArray(rawAvailableRoles)) {
      throw new FastModelValidationError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        'Invalid fast-slots request.availableRoles: expected an array',
      )
    }
    availableRoles = []
    for (const item of rawAvailableRoles) {
      if (availableRoles.length >= MAX_SLOTS_ROLES) break
      if (typeof item === 'string' && item.trim().length > 0) {
        availableRoles.push(item.trim().slice(0, 64))
      }
    }
  }

  return {
    text,
    ...(currentIntent !== undefined ? { currentIntent } : {}),
    ...(currentProjectKey !== undefined ? { currentProjectKey } : {}),
    ...(currentCwd !== undefined ? { currentCwd } : {}),
    ...(workspaces !== undefined ? { workspaces } : {}),
    ...(availableRoles !== undefined ? { availableRoles } : {}),
  }
}

/** Validate and normalize a `FastSlotsResponse` payload from the host runtime. */
export function parseFastSlotsResponse(raw: unknown): FastSlotsResponse {
  if (!isPlainRecord(raw)) {
    throw new FastModelValidationError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      'Invalid fast-slots response: expected an object',
    )
  }
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : false
  const degraded = typeof raw.degraded === 'boolean' ? raw.degraded : undefined
  const reason =
    typeof raw.reason === 'string' && raw.reason.trim().length > 0 ? raw.reason.trim() : undefined
  const latencyMs =
    typeof raw.latencyMs === 'number' && Number.isFinite(raw.latencyMs) && raw.latencyMs >= 0
      ? Math.round(raw.latencyMs)
      : undefined

  let suggestion: FastSlotsSuggestionDto | null = null
  const rawSuggestion = getSafeProp(raw, 'suggestion')
  if (isPlainRecord(rawSuggestion)) {
    const rawConf = getSafeProp(rawSuggestion, 'confidence')
    const confidence =
      typeof rawConf === 'number' && Number.isFinite(rawConf)
        ? Math.min(1, Math.max(0, rawConf))
        : 0
    const projectKeyRaw = getSafeProp(rawSuggestion, 'projectKey')
    const workspaceCwdRaw = getSafeProp(rawSuggestion, 'workspaceCwd')
    const suggestedRoleIdRaw = getSafeProp(rawSuggestion, 'suggestedRoleId')
    const suggestedIntentRaw = getSafeProp(rawSuggestion, 'suggestedIntent')
    const suggestedTitleRaw = getSafeProp(rawSuggestion, 'suggestedTitle')
    const suggestionReasonRaw = getSafeProp(rawSuggestion, 'reason')

    const parsedIntent =
      suggestedIntentRaw === null
        ? null
        : suggestedIntentRaw !== undefined
          ? (parseFastSlotIntent(suggestedIntentRaw) ?? null)
          : undefined

    suggestion = {
      ...(projectKeyRaw === null || typeof projectKeyRaw === 'string'
        ? { projectKey: projectKeyRaw }
        : {}),
      ...(workspaceCwdRaw === null || typeof workspaceCwdRaw === 'string'
        ? { workspaceCwd: workspaceCwdRaw }
        : {}),
      ...(suggestedRoleIdRaw === null || typeof suggestedRoleIdRaw === 'string'
        ? { suggestedRoleId: suggestedRoleIdRaw }
        : {}),
      ...(parsedIntent !== undefined ? { suggestedIntent: parsedIntent } : {}),
      ...(suggestedTitleRaw === null || typeof suggestedTitleRaw === 'string'
        ? { suggestedTitle: suggestedTitleRaw }
        : {}),
      confidence,
      ...(typeof suggestionReasonRaw === 'string' && suggestionReasonRaw.trim().length > 0
        ? { reason: suggestionReasonRaw.trim() }
        : {}),
    }
  }

  return {
    ok: true,
    enabled,
    ...(degraded !== undefined ? { degraded } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    suggestion,
  }
}
