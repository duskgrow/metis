/**
 * Isomorphic Metis host environment & shell settings contract and strict validators.
 *
 * Hard invariants:
 * - ZERO `node:*` imports
 * - ZERO third-party dependencies
 * - Node 24 `erasableSyntaxOnly: true` compatible (no `enum`, no `namespace`)
 */

export const METIS_ENV_SETTINGS_SCHEMA_VERSION = 1 as const

/** Canonical shell dialect identifiers resolved by the Metis host runtime. */
export const METIS_SHELL_DIALECTS = ['posix', 'fish', 'pwsh', 'cmd'] as const

export type MetisShellDialect = (typeof METIS_SHELL_DIALECTS)[number]

/** Narrow an arbitrary value to a canonical `MetisShellDialect`. */
export function parseMetisShellDialect(value: unknown): MetisShellDialect | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_SHELL_DIALECTS.find((dialect) => dialect === normalized)
}

/** Canonical sources from which the active host shell was resolved. */
export const METIS_ENV_SHELL_SOURCES = ['override', 'env', 'platform-default'] as const

export type MetisEnvShellSource = (typeof METIS_ENV_SHELL_SOURCES)[number]

/** Narrow an arbitrary value to a canonical `MetisEnvShellSource`. */
export function parseMetisEnvShellSource(value: unknown): MetisEnvShellSource | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return METIS_ENV_SHELL_SOURCES.find((source) => source === normalized)
}

export type MetisShellSetting = 'auto' | string
export type MetisDirenvMode = 'auto' | boolean

export const METIS_TERMINAL_ISOLATION_MODES = ['auto', 'off'] as const
export type MetisTerminalIsolationMode = (typeof METIS_TERMINAL_ISOLATION_MODES)[number]

export const MIN_TERMINAL_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024
export const MIN_TERMINAL_TASKS_MAX = 16
export const MAX_TERMINAL_TASKS_MAX = 1_048_576

export interface MetisTerminalIsolationSettings {
  readonly isolationMode?: MetisTerminalIsolationMode
  readonly taskMemoryMaxBytes?: number
  readonly taskMemoryHighBytes?: number
  readonly taskMemorySwapMaxBytes?: number
  readonly taskTasksMax?: number
  readonly sliceMemoryMaxBytes?: number
  readonly sliceMemoryHighBytes?: number
  readonly sliceMemorySwapMaxBytes?: number
  readonly sliceTasksMax?: number
}

export interface MetisEnvSettings {
  readonly schemaVersion: 1
  readonly shell: MetisShellSetting
  readonly direnv: {
    readonly enabled: MetisDirenvMode
  }
  readonly terminal?: MetisTerminalIsolationSettings
}

export interface MetisEnvShellStatus {
  readonly configured: MetisShellSetting
  readonly resolved: string
  readonly dialect: MetisShellDialect
  readonly source: MetisEnvShellSource
}

export interface MetisEnvDirenvStatus {
  readonly available: boolean
  readonly binaryPath?: string
  readonly version?: string
  readonly mode: MetisDirenvMode
  readonly activeForCwd?: boolean
  readonly blockedForCwd?: boolean
  readonly envrcPath?: string
  readonly watchedCount?: number
  readonly stale?: boolean
  readonly error?: string
}

export interface MetisEnvSettingsResponse {
  readonly settings: MetisEnvSettings
  readonly shell: MetisEnvShellStatus
  readonly direnv: MetisEnvDirenvStatus
  readonly cwd?: string
}

export interface MetisUpdateEnvSettingsRequest {
  readonly shell?: MetisShellSetting
  readonly direnv?: {
    readonly enabled?: MetisDirenvMode
  }
  readonly terminal?: MetisTerminalIsolationSettings | null
}

const MAX_SHELL_SETTING_LENGTH = 512
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])
const ALLOWED_TERMINAL_ISOLATION_KEYS: ReadonlySet<string> = new Set([
  'isolationMode',
  'taskMemoryMaxBytes',
  'taskMemoryHighBytes',
  'taskMemorySwapMaxBytes',
  'taskTasksMax',
  'sliceMemoryMaxBytes',
  'sliceMemoryHighBytes',
  'sliceMemorySwapMaxBytes',
  'sliceTasksMax',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getSafeProp(record: Record<string, unknown>, key: string): unknown {
  if (FORBIDDEN_OBJECT_KEYS.has(key)) return undefined
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
}

function validateShellSetting(value: unknown, fieldPath: string): MetisShellSetting {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${fieldPath}: expected a non-empty string`)
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid ${fieldPath}: must not contain control characters`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new Error(`Invalid ${fieldPath}: expected a non-empty string`)
  }
  if (trimmed.length > MAX_SHELL_SETTING_LENGTH) {
    throw new Error(
      `Invalid ${fieldPath}: length ${trimmed.length} exceeds maximum of ${MAX_SHELL_SETTING_LENGTH}`,
    )
  }
  return trimmed
}

function validateDirenvMode(value: unknown, fieldPath: string): MetisDirenvMode {
  if (value === 'auto' || typeof value === 'boolean') {
    return value
  }
  throw new Error(`Invalid ${fieldPath}: expected "auto" or a boolean`)
}

function validateTerminalIsolationMode(
  value: unknown,
  fieldPath: string,
): MetisTerminalIsolationMode {
  if (value === 'auto' || value === 'off') {
    return value
  }
  throw new Error(`Invalid ${fieldPath}: expected "auto" or "off"`)
}

function validateTerminalMemoryLimitBytes(value: unknown, fieldPath: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_TERMINAL_MEMORY_LIMIT_BYTES
  ) {
    throw new Error(
      `Invalid ${fieldPath}: expected a safe integer >= ${MIN_TERMINAL_MEMORY_LIMIT_BYTES}`,
    )
  }
  return value
}

function validateTerminalSwapLimitBytes(value: unknown, fieldPath: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${fieldPath}: expected a non-negative safe integer`)
  }
  return value
}

function validateTerminalTasksMax(value: unknown, fieldPath: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_TERMINAL_TASKS_MAX ||
    value > MAX_TERMINAL_TASKS_MAX
  ) {
    throw new Error(
      `Invalid ${fieldPath}: expected a safe integer in [${MIN_TERMINAL_TASKS_MAX}, ${MAX_TERMINAL_TASKS_MAX}]`,
    )
  }
  return value
}

function parseTerminalIsolationSettings(
  raw: unknown,
  fieldPath: string,
): MetisTerminalIsolationSettings | undefined {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid ${fieldPath}: expected an object`)
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new Error(`Invalid ${fieldPath}: forbidden key "${key}"`)
    }
    if (!ALLOWED_TERMINAL_ISOLATION_KEYS.has(key)) {
      throw new Error(`Invalid ${fieldPath}: unknown key "${key}"`)
    }
  }

  const rawIsolationMode = getSafeProp(raw, 'isolationMode')
  const isolationMode =
    rawIsolationMode !== undefined
      ? validateTerminalIsolationMode(rawIsolationMode, `${fieldPath}.isolationMode`)
      : undefined

  const rawTaskMemoryMaxBytes = getSafeProp(raw, 'taskMemoryMaxBytes')
  const taskMemoryMaxBytes =
    rawTaskMemoryMaxBytes !== undefined
      ? validateTerminalMemoryLimitBytes(rawTaskMemoryMaxBytes, `${fieldPath}.taskMemoryMaxBytes`)
      : undefined

  const rawTaskMemoryHighBytes = getSafeProp(raw, 'taskMemoryHighBytes')
  const taskMemoryHighBytes =
    rawTaskMemoryHighBytes !== undefined
      ? validateTerminalMemoryLimitBytes(rawTaskMemoryHighBytes, `${fieldPath}.taskMemoryHighBytes`)
      : undefined

  const rawTaskMemorySwapMaxBytes = getSafeProp(raw, 'taskMemorySwapMaxBytes')
  const taskMemorySwapMaxBytes =
    rawTaskMemorySwapMaxBytes !== undefined
      ? validateTerminalSwapLimitBytes(
          rawTaskMemorySwapMaxBytes,
          `${fieldPath}.taskMemorySwapMaxBytes`,
        )
      : undefined

  const rawTaskTasksMax = getSafeProp(raw, 'taskTasksMax')
  const taskTasksMax =
    rawTaskTasksMax !== undefined
      ? validateTerminalTasksMax(rawTaskTasksMax, `${fieldPath}.taskTasksMax`)
      : undefined

  const rawSliceMemoryMaxBytes = getSafeProp(raw, 'sliceMemoryMaxBytes')
  const sliceMemoryMaxBytes =
    rawSliceMemoryMaxBytes !== undefined
      ? validateTerminalMemoryLimitBytes(rawSliceMemoryMaxBytes, `${fieldPath}.sliceMemoryMaxBytes`)
      : undefined

  const rawSliceMemoryHighBytes = getSafeProp(raw, 'sliceMemoryHighBytes')
  const sliceMemoryHighBytes =
    rawSliceMemoryHighBytes !== undefined
      ? validateTerminalMemoryLimitBytes(
          rawSliceMemoryHighBytes,
          `${fieldPath}.sliceMemoryHighBytes`,
        )
      : undefined

  const rawSliceMemorySwapMaxBytes = getSafeProp(raw, 'sliceMemorySwapMaxBytes')
  const sliceMemorySwapMaxBytes =
    rawSliceMemorySwapMaxBytes !== undefined
      ? validateTerminalSwapLimitBytes(
          rawSliceMemorySwapMaxBytes,
          `${fieldPath}.sliceMemorySwapMaxBytes`,
        )
      : undefined

  const rawSliceTasksMax = getSafeProp(raw, 'sliceTasksMax')
  const sliceTasksMax =
    rawSliceTasksMax !== undefined
      ? validateTerminalTasksMax(rawSliceTasksMax, `${fieldPath}.sliceTasksMax`)
      : undefined

  if (
    taskMemoryHighBytes !== undefined &&
    taskMemoryMaxBytes !== undefined &&
    taskMemoryHighBytes > taskMemoryMaxBytes
  ) {
    throw new Error(
      `Invalid ${fieldPath}: taskMemoryHighBytes (${taskMemoryHighBytes}) must not exceed taskMemoryMaxBytes (${taskMemoryMaxBytes})`,
    )
  }
  if (
    sliceMemoryHighBytes !== undefined &&
    sliceMemoryMaxBytes !== undefined &&
    sliceMemoryHighBytes > sliceMemoryMaxBytes
  ) {
    throw new Error(
      `Invalid ${fieldPath}: sliceMemoryHighBytes (${sliceMemoryHighBytes}) must not exceed sliceMemoryMaxBytes (${sliceMemoryMaxBytes})`,
    )
  }

  const normalized: MetisTerminalIsolationSettings = {
    ...(isolationMode !== undefined ? { isolationMode } : {}),
    ...(taskMemoryMaxBytes !== undefined ? { taskMemoryMaxBytes } : {}),
    ...(taskMemoryHighBytes !== undefined ? { taskMemoryHighBytes } : {}),
    ...(taskMemorySwapMaxBytes !== undefined ? { taskMemorySwapMaxBytes } : {}),
    ...(taskTasksMax !== undefined ? { taskTasksMax } : {}),
    ...(sliceMemoryMaxBytes !== undefined ? { sliceMemoryMaxBytes } : {}),
    ...(sliceMemoryHighBytes !== undefined ? { sliceMemoryHighBytes } : {}),
    ...(sliceMemorySwapMaxBytes !== undefined ? { sliceMemorySwapMaxBytes } : {}),
    ...(sliceTasksMax !== undefined ? { sliceTasksMax } : {}),
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

/** Create a fresh default `MetisEnvSettings` object. */
export function createDefaultMetisEnvSettings(): MetisEnvSettings {
  return {
    schemaVersion: METIS_ENV_SETTINGS_SCHEMA_VERSION,
    shell: 'auto',
    direnv: {
      enabled: 'auto',
    },
  }
}

/**
 * Strictly validate and normalize an arbitrary value into a canonical `MetisEnvSettings`.
 * Throws a descriptive `Error` on malformed inputs.
 */
export function parseMetisEnvSettings(raw: unknown): MetisEnvSettings {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid env settings: expected an object')
  }

  const schemaVersion = getSafeProp(raw, 'schemaVersion')
  if (schemaVersion !== undefined && schemaVersion !== METIS_ENV_SETTINGS_SCHEMA_VERSION) {
    throw new Error(
      `Invalid env settings schemaVersion: expected ${METIS_ENV_SETTINGS_SCHEMA_VERSION}, got ${JSON.stringify(schemaVersion)}`,
    )
  }

  const rawShell = getSafeProp(raw, 'shell')
  const shell: MetisShellSetting =
    rawShell !== undefined ? validateShellSetting(rawShell, 'env settings shell') : 'auto'

  const rawDirenv = getSafeProp(raw, 'direnv')
  let direnvEnabled: MetisDirenvMode = 'auto'
  if (rawDirenv !== undefined) {
    if (!isPlainRecord(rawDirenv)) {
      throw new Error('Invalid env settings direnv: expected an object')
    }
    const rawEnabled = getSafeProp(rawDirenv, 'enabled')
    if (rawEnabled !== undefined) {
      direnvEnabled = validateDirenvMode(rawEnabled, 'env settings direnv.enabled')
    }
  }

  const rawTerminal = getSafeProp(raw, 'terminal')
  const terminal =
    rawTerminal !== undefined
      ? parseTerminalIsolationSettings(rawTerminal, 'env settings terminal')
      : undefined

  return {
    schemaVersion: METIS_ENV_SETTINGS_SCHEMA_VERSION,
    shell,
    direnv: {
      enabled: direnvEnabled,
    },
    ...(terminal !== undefined ? { terminal } : {}),
  }
}

/**
 * Strictly validate and normalize a partial `MetisUpdateEnvSettingsRequest` patch.
 * Throws a descriptive `Error` on malformed inputs.
 */
export function parseMetisUpdateEnvSettingsRequest(raw: unknown): MetisUpdateEnvSettingsRequest {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid env settings patch: expected an object')
  }

  const schemaVersion = getSafeProp(raw, 'schemaVersion')
  if (schemaVersion !== undefined && schemaVersion !== METIS_ENV_SETTINGS_SCHEMA_VERSION) {
    throw new Error(
      `Invalid env settings patch schemaVersion: expected ${METIS_ENV_SETTINGS_SCHEMA_VERSION}, got ${JSON.stringify(schemaVersion)}`,
    )
  }

  const rawShell = getSafeProp(raw, 'shell')
  const shell =
    rawShell !== undefined ? validateShellSetting(rawShell, 'env settings patch.shell') : undefined

  const rawDirenv = getSafeProp(raw, 'direnv')
  let direnvEnabled: MetisDirenvMode | undefined
  if (rawDirenv !== undefined) {
    if (!isPlainRecord(rawDirenv)) {
      throw new Error('Invalid env settings patch.direnv: expected an object')
    }
    const rawEnabled = getSafeProp(rawDirenv, 'enabled')
    if (rawEnabled !== undefined) {
      direnvEnabled = validateDirenvMode(rawEnabled, 'env settings patch.direnv.enabled')
    }
  }

  const rawTerminal = getSafeProp(raw, 'terminal')
  let terminal: MetisTerminalIsolationSettings | null | undefined
  if (rawTerminal === null) {
    terminal = null
  } else if (rawTerminal !== undefined) {
    terminal = parseTerminalIsolationSettings(rawTerminal, 'env settings patch.terminal')
  }

  return {
    ...(shell !== undefined ? { shell } : {}),
    ...(direnvEnabled !== undefined ? { direnv: { enabled: direnvEnabled } } : {}),
    ...(terminal !== undefined ? { terminal } : {}),
  }
}

/**
 * Validate a partial env-settings patch and merge it onto `current`, returning a
 * fresh normalized `MetisEnvSettings`.
 */
export function mergeMetisEnvSettings(
  current: MetisEnvSettings,
  patch: unknown,
): MetisEnvSettings {
  const base = parseMetisEnvSettings(current)
  const normalizedPatch = parseMetisUpdateEnvSettingsRequest(patch)

  let nextTerminal: MetisTerminalIsolationSettings | undefined
  if (normalizedPatch.terminal === null) {
    nextTerminal = undefined
  } else if (normalizedPatch.terminal !== undefined) {
    const mergedTerminal: MetisTerminalIsolationSettings = {
      ...(base.terminal ?? {}),
      ...normalizedPatch.terminal,
    }
    nextTerminal = Object.keys(mergedTerminal).length > 0 ? mergedTerminal : undefined
  } else if (base.terminal !== undefined) {
    nextTerminal = { ...base.terminal }
  }

  const mergedCandidate: MetisEnvSettings = {
    schemaVersion: METIS_ENV_SETTINGS_SCHEMA_VERSION,
    shell: normalizedPatch.shell ?? base.shell,
    direnv: {
      enabled: normalizedPatch.direnv?.enabled ?? base.direnv.enabled,
    },
    ...(nextTerminal !== undefined ? { terminal: nextTerminal } : {}),
  }
  return parseMetisEnvSettings(mergedCandidate)
}
