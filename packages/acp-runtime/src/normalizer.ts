import {
  isSubagentDelegationToolName,
  isSubagentManagementToolName,
  isSubagentToolName,
} from '@metis/protocol/runtime'
import type {
  AcpAgentCapabilities,
  AcpAuthAccount,
  AcpAuthMethod,
  AcpAuthState,
  AcpAuthStatusResult,
  AcpAuthenticateResult,
  AcpCompactionStatus,
  AcpConfigOption,
  AcpConfigOptionChoice,
  AcpConfigOptionType,
  AcpElicitationFieldSchema,
  AcpElicitationFormSchema,
  AcpElicitationRequest,
  AcpForkSessionResult,
  AcpNoticeSeverity,
  AcpPlanEntry,
  AcpPlanEntryPriority,
  AcpPlanEntryStatus,
  AcpProtocolVersion,
  AcpRewindSessionResult,
  AcpSessionModeChoice,
  AcpSessionModesSnapshot,
  AcpSessionOptionsResult,
  AcpSessionState,
  AcpSlashCommand,
  AcpSubagentState,
  AcpTerminalAuthLaunchSpec,
  AcpTierInfo,
  AcpToolCallSnapshot,
  AcpUsageSnapshot,
  NormalizedSessionEvent,
  QuotaMeter,
  QuotaMeterStatus,
  QuotaPool,
  QuotaPoolState,
  QuotaSnapshot,
} from './types.ts'

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const hasMarker = (v: unknown): boolean => v === true || isRec(v)

const URL_REGEX = /https?:\/\/[^\s"'<>]+/i
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1'
}

/**
 * Defense-in-depth URL sanitization matching `@metis/protocol`'s
 * `sanitizeExternalElicitationUrl` without coupling `@metis/acp-runtime` to external packages.
 */
function sanitizeExternalActionUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (CONTROL_CHAR_RE.test(raw)) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
  if (!parsed.hostname) return undefined
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) return undefined
  return parsed.href
}

function normalizeNoticeSeverity(value: unknown): AcpNoticeSeverity {
  const raw = str(value)?.toLowerCase()
  switch (raw) {
    case 'warn':
    case 'warning':
      return 'warning'
    case 'error':
    case 'fatal':
    case 'critical':
      return 'error'
    case 'info':
    default:
      return 'info'
  }
}

function normalizeCompactionStatus(
  value: unknown,
  hints?: { readonly hasError?: boolean; readonly hasCompletion?: boolean },
): AcpCompactionStatus {
  const raw = str(value)?.toLowerCase()
  switch (raw) {
    case 'completed':
    case 'done':
    case 'finished':
    case 'succeeded':
    case 'success':
      return 'completed'
    case 'failed':
    case 'error':
    case 'errored':
      return 'failed'
    case 'started':
    case 'in_progress':
    case 'in-progress':
    case 'running':
    case 'pending':
    case 'active':
      return 'started'
    default:
      if (hints?.hasError) return 'failed'
      if (hints?.hasCompletion) return 'completed'
      return 'started'
  }
}

const UUID_PREFIXED_TOOL_CALL_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i

export { isSubagentToolName }

const INELIGIBLE_PATTERNS: readonly RegExp[] = [
  /verification\s+required/i,
  /eligibility\s+check\s+failed/i,
  /not\s+eligible\s+for\s+antigravity/i,
]

export function detectIneligibleSignal(
  text: string,
): { readonly reason: string; readonly verificationUrl?: string } | null {
  const cleaned = text.trim()
  if (!cleaned) return null
  for (const pattern of INELIGIBLE_PATTERNS) {
    if (pattern.test(cleaned)) {
      const urlMatch = URL_REGEX.exec(cleaned)
      return {
        reason: cleaned.split(/\r?\n/)[0]?.trim() || cleaned,
        ...(urlMatch ? { verificationUrl: urlMatch[0] } : {}),
      }
    }
  }
  return null
}

export function normalizeAuthMethods(raw: unknown): AcpAuthMethod[] {
  if (!Array.isArray(raw)) return []
  const out: AcpAuthMethod[] = []
  for (const item of raw) {
    if (!isRec(item)) continue
    const id = str(item.methodId) ?? str(item.id)
    if (!id) continue
    const name = str(item.name) ?? id
    const description = str(item.description)
    const type = str(item.type)
    const args = Array.isArray(item.args)
      ? item.args.filter((a): a is string => typeof a === 'string')
      : undefined
    let env: Record<string, string> | undefined
    if (Array.isArray(item.env)) {
      env = {}
      for (const entry of item.env) {
        if (isRec(entry) && typeof entry.name === 'string' && typeof entry.value === 'string') {
          env[entry.name] = entry.value
        }
      }
    } else if (isRec(item.env)) {
      env = {}
      for (const [k, v] of Object.entries(item.env)) {
        if (typeof v === 'string') env[k] = v
      }
    }
    out.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(type ? { type } : {}),
      ...(args && args.length > 0 ? { args } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
    })
  }
  return out
}

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const BLOCKED_TERMINAL_AUTH_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'SHELL',
  'ZDOTDIR',
  'NODE_OPTIONS',
  'NODE_PATH',
  'ELECTRON_RUN_AS_NODE',
  'BASH_ENV',
  'ENV',
  'IFS',
  'CDPATH',
  'PROMPT_COMMAND',
  'FPATH',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYOPT',
  'PERL5OPT',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
])

function isBlockedTerminalAuthEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (upper.startsWith('LD_') || upper.startsWith('DYLD_')) return true
  return BLOCKED_TERMINAL_AUTH_ENV_KEYS.has(upper)
}

function normalizeAuthState(
  rawState: unknown,
  hints: { readonly authenticated?: boolean; readonly required?: boolean; readonly hasAccounts: boolean },
): AcpAuthState {
  const s = str(rawState)?.toLowerCase()
  if (s) {
    switch (s) {
      case 'authenticated':
      case 'logged_in':
      case 'logged-in':
      case 'signed_in':
      case 'signed-in':
      case 'active':
      case 'ok':
      case 'valid':
        return 'authenticated'
      case 'unauthenticated':
      case 'logged_out':
      case 'logged-out':
      case 'signed_out':
      case 'signed-out':
      case 'auth_required':
      case 'login_required':
      case 'expired':
      case 'invalid':
        return 'unauthenticated'
      case 'not_required':
      case 'not-required':
      case 'none':
      case 'disabled':
      case 'anonymous':
        return 'not_required'
      case 'unknown':
        return 'unknown'
      case 'other':
      default:
        return 'other'
    }
  }
  if (hints.authenticated === true) return 'authenticated'
  if (hints.authenticated === false) return 'unauthenticated'
  if (hints.required === false) return 'not_required'
  if (hints.hasAccounts) return 'authenticated'
  return 'unknown'
}

function normalizeAuthAccount(raw: unknown): AcpAuthAccount | undefined {
  if (!isRec(raw)) return undefined
  const id = str(raw.id) ?? str(raw.accountId) ?? str(raw.account_id) ?? str(raw.sub)
  const email = str(raw.email) ?? str(raw.mail)
  const label =
    str(raw.label) ??
    str(raw.displayName) ??
    str(raw.display_name) ??
    str(raw.name) ??
    email ??
    id
  if (!label) return undefined
  const tierObj = isRec(raw.tier) ? raw.tier : undefined
  const plan =
    str(raw.plan) ??
    str(raw.tier) ??
    str(raw.subscription) ??
    (tierObj ? str(tierObj.name) ?? str(tierObj.id) : undefined)
  const active =
    typeof raw.active === 'boolean'
      ? raw.active
      : typeof raw.isActive === 'boolean'
        ? raw.isActive
        : typeof raw.selected === 'boolean'
          ? raw.selected
          : undefined
  return {
    ...(id ? { id } : {}),
    label,
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    ...(active !== undefined ? { active } : {}),
  }
}

export function normalizeAuthStatusResult(raw: unknown, nowMs: number): AcpAuthStatusResult {
  const rec = isRec(raw) ? raw : {}
  const accounts: AcpAuthAccount[] = []
  if (Array.isArray(rec.accounts)) {
    for (const item of rec.accounts) {
      const normalized = normalizeAuthAccount(item)
      if (normalized) accounts.push(normalized)
    }
  } else if (isRec(rec.account)) {
    const normalized = normalizeAuthAccount(rec.account)
    if (normalized) accounts.push(normalized)
  } else if (isRec(rec.user)) {
    const normalized = normalizeAuthAccount(rec.user)
    if (normalized) accounts.push(normalized)
  }

  const rawMethods = Array.isArray(rec.authMethods)
    ? rec.authMethods
    : Array.isArray(rec.auth_methods)
      ? rec.auth_methods
      : undefined
  const authMethods = rawMethods ? normalizeAuthMethods(rawMethods) : undefined

  const state = normalizeAuthState(rec.state ?? rec.status, {
    authenticated: typeof rec.authenticated === 'boolean' ? rec.authenticated : undefined,
    required: typeof rec.required === 'boolean' ? rec.required : undefined,
    hasAccounts: accounts.length > 0,
  })

  return {
    supported: true,
    state,
    accounts,
    ...(authMethods !== undefined ? { authMethods } : {}),
    checkedAtMs: nowMs,
  }
}

export function normalizeAuthenticateResult(raw: unknown, nowMs: number): AcpAuthenticateResult {
  const rec = isRec(raw) ? raw : {}
  const verificationUrl = sanitizeExternalActionUrl(
    rec.verificationUrl ??
      rec.verification_url ??
      rec.url ??
      rec.authUrl ??
      rec.auth_url ??
      rec.loginUrl ??
      rec.login_url,
  )

  let status: AcpAuthStatusResult | undefined
  if (isRec(rec.status)) {
    status = normalizeAuthStatusResult(rec.status, nowMs)
  } else if (
    rec.state !== undefined ||
    (typeof rec.status === 'string' && rec.status.trim().length > 0) ||
    Array.isArray(rec.accounts) ||
    isRec(rec.account) ||
    typeof rec.authenticated === 'boolean'
  ) {
    status = normalizeAuthStatusResult(rec, nowMs)
  }

  const hasErrorField =
    (typeof rec.error === 'string' && rec.error.trim().length > 0) || isRec(rec.error)

  const message =
    str(rec.message) ??
    str(rec.detail) ??
    (typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : undefined) ??
    (isRec(rec.error) ? str(rec.error.message) ?? str(rec.error.detail) : undefined)

  let ok: boolean
  if (typeof rec.ok === 'boolean') {
    ok = rec.ok
  } else if (typeof rec.authenticated === 'boolean') {
    ok = rec.authenticated
  } else if (typeof rec.success === 'boolean') {
    ok = rec.success
  } else if (hasErrorField) {
    ok = false
  } else if (status !== undefined) {
    ok = status.state === 'authenticated' || status.state === 'not_required'
  } else {
    ok = true
  }

  return {
    supported: true,
    ok,
    ...(status ? { status } : {}),
    ...(verificationUrl ? { verificationUrl } : {}),
    ...(message ? { message } : {}),
  }
}

export function resolveTerminalAuthLaunchSpec(
  driverCommand: string,
  driverArgs: readonly string[],
  method: AcpAuthMethod,
): AcpTerminalAuthLaunchSpec {
  if (method.type?.trim().toLowerCase() !== 'terminal') {
    throw new Error(
      `Auth method "${method.id}" is not a terminal auth method (type: ${method.type ?? 'agent'})`,
    )
  }
  if (typeof driverCommand !== 'string' || CONTROL_CHAR_RE.test(driverCommand)) {
    throw new Error('Terminal auth launch requires a valid non-empty driver command')
  }
  const command = driverCommand.trim()
  if (!command) {
    throw new Error('Terminal auth launch requires a valid non-empty driver command')
  }

  const rawArgs = method.args && method.args.length > 0 ? method.args : driverArgs
  const args: string[] = []
  for (const arg of rawArgs) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new Error(`Invalid argument in terminal auth launch spec for method "${method.id}"`)
    }
    args.push(arg)
  }

  const env: Record<string, string> = {}
  if (method.env) {
    for (const [key, value] of Object.entries(method.env)) {
      if (typeof value !== 'string' || value.includes('\0')) continue
      if (!VALID_ENV_KEY_RE.test(key)) continue
      if (isBlockedTerminalAuthEnvKey(key)) continue
      env[key] = value
    }
  }

  return {
    methodId: method.id,
    command,
    args,
    env,
    ...(method.description ? { description: method.description } : {}),
  }
}

/**
 * Postel-tolerant normalization of ACP v1 and v2 `initialize` responses.
 */
export function normalizeInitializeResult(raw: unknown): {
  readonly capabilities: AcpAgentCapabilities
  readonly authMethods: readonly AcpAuthMethod[]
} {
  const rec = isRec(raw) ? raw : {}
  const protocolVersion: AcpProtocolVersion = rec.protocolVersion === 2 ? 2 : 1

  const info = isRec(rec.info) ? rec.info : isRec(rec.agentInfo) ? rec.agentInfo : {}
  const agentName = str(info.title) ?? str(info.name) ?? 'ACP Agent'
  const agentVersion = str(info.version)

  const caps = isRec(rec.capabilities)
    ? rec.capabilities
    : isRec(rec.agentCapabilities)
      ? rec.agentCapabilities
      : {}

  const sessionCaps =
    isRec(caps.session)
      ? caps.session
      : isRec(caps.sessionCapabilities)
        ? caps.sessionCapabilities
        : isRec(caps.session_capabilities)
          ? caps.session_capabilities
          : {}

  const promptCaps =
    isRec(sessionCaps.prompt)
      ? sessionCaps.prompt
      : isRec(caps.promptCapabilities)
        ? caps.promptCapabilities
        : {}

  const mcpCaps =
    isRec(sessionCaps.mcp)
      ? sessionCaps.mcp
      : isRec(caps.mcpCapabilities)
        ? caps.mcpCapabilities
        : isRec(caps.mcp_capabilities)
          ? caps.mcp_capabilities
          : {}

  const authCaps = isRec(caps.auth) ? caps.auth : {}
  const authMethods = normalizeAuthMethods(rec.authMethods)
  const hasV2SessionBaseline = protocolVersion === 2 && isRec(caps.session)

  const forkCaps = isRec(sessionCaps.fork) ? sessionCaps.fork : undefined
  const rewindCaps = isRec(sessionCaps.rewind) ? sessionCaps.rewind : undefined
  const supportsFork = hasMarker(sessionCaps.fork)
  const supportsRewind = hasMarker(sessionCaps.rewind)
  const supportsCursorFork =
    supportsFork &&
    (hasMarker(forkCaps?.cursor) ||
      hasMarker(forkCaps?.cursors) ||
      hasMarker(sessionCaps.cursors) ||
      hasMarker(sessionCaps.cursor))

  let rewindsFiles: boolean | undefined
  if (rewindCaps) {
    if (typeof rewindCaps.rewindsFiles === 'boolean') {
      rewindsFiles = rewindCaps.rewindsFiles
    } else if (typeof rewindCaps.rewinds_files === 'boolean') {
      rewindsFiles = rewindCaps.rewinds_files
    } else if (typeof rewindCaps.files === 'boolean') {
      rewindsFiles = rewindCaps.files
    } else if (isRec(rewindCaps.files)) {
      rewindsFiles = true
    } else if (typeof rewindCaps.rollbackFiles === 'boolean') {
      rewindsFiles = rewindCaps.rollbackFiles
    }
  }

  const capabilities: AcpAgentCapabilities = {
    protocolVersion,
    agentName,
    ...(agentVersion ? { agentVersion } : {}),
    supportsList: hasV2SessionBaseline || hasMarker(sessionCaps.list),
    supportsLoad: protocolVersion === 1 && (hasMarker(caps.loadSession) || hasMarker(caps.load_session) || hasMarker(sessionCaps.load)),
    supportsResume: hasV2SessionBaseline || hasMarker(sessionCaps.resume),
    supportsFork,
    supportsRewind,
    supportsCursorFork,
    ...(rewindsFiles !== undefined ? { rewindsFiles } : {}),
    supportsClose: hasV2SessionBaseline || hasMarker(sessionCaps.close),
    supportsDelete: hasMarker(sessionCaps.delete),
    supportsSessionOptions: hasMarker(sessionCaps.options) || hasMarker(caps.sessionOptions),
    supportsAdditionalDirectories: hasMarker(sessionCaps.additionalDirectories),
    supportsImagePrompt: hasMarker(promptCaps.image),
    supportsAudioPrompt: hasMarker(promptCaps.audio),
    supportsEmbeddedContext: hasMarker(promptCaps.embeddedContext),
    supportsHttpMcp: hasMarker(mcpCaps.http),
    supportsStdioMcp: protocolVersion === 1 ? true : hasMarker(mcpCaps.stdio) || Object.keys(mcpCaps).length === 0,
    supportsLogout: (protocolVersion === 2 && authMethods.length > 0) || hasMarker(authCaps.logout),
    supportsAuthStatus: hasMarker(authCaps.status),
    supportsQuotaStatus: hasMarker(caps.quota),
    supportsSubagents: protocolVersion === 2 || hasMarker(caps.subagents),
    ...(isRec(caps._meta) ? { vendorMeta: caps._meta } : {}),
  }

  return { capabilities, authMethods }
}

function parseBooleanValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (lower === 'true') return true
    if (lower === 'false') return false
  }
  return undefined
}

function normalizeConfigChoice(raw: unknown, inheritedGroup?: string): AcpConfigOptionChoice | undefined {
  if (!isRec(raw)) return undefined
  const value = str(raw.value) ?? str(raw.id)
  if (!value) return undefined
  const name = str(raw.name) ?? str(raw.label) ?? value
  const description = str(raw.description)
  const group = str(raw.group) ?? inheritedGroup
  return {
    value,
    name,
    ...(description ? { description } : {}),
    ...(group ? { group } : {}),
  }
}

export function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return []
  const out: AcpConfigOption[] = []
  for (const item of raw) {
    if (!isRec(item)) continue
    const id = str(item.configId) ?? str(item.id)
    if (!id) continue
    const name = str(item.name) ?? str(item.label) ?? id
    const description = str(item.description)
    const category = str(item.category)
    const rawType = str(item.type)?.toLowerCase()
    const rawOptions = Array.isArray(item.options) ? item.options : []

    const options: AcpConfigOptionChoice[] = []
    for (const opt of rawOptions) {
      if (!isRec(opt)) continue
      if (Array.isArray(opt.options)) {
        const groupName = str(opt.name) ?? str(opt.label) ?? str(opt.group)
        for (const child of opt.options) {
          const normalized = normalizeConfigChoice(child, groupName)
          if (normalized) options.push(normalized)
        }
        continue
      }
      const normalized = normalizeConfigChoice(opt)
      if (normalized) options.push(normalized)
    }

    const isBoolean =
      rawType === 'boolean' ||
      rawType === 'bool' ||
      rawType === 'toggle' ||
      (rawType === undefined && typeof item.currentValue === 'boolean' && options.length === 0)
    const type: AcpConfigOptionType = isBoolean ? 'boolean' : 'select'

    const currentValue: string | boolean | undefined =
      type === 'boolean' ? parseBooleanValue(item.currentValue) : str(item.currentValue)
    const rawDefault = item.defaultValue !== undefined ? item.defaultValue : item.default
    const defaultValue: string | boolean | undefined =
      type === 'boolean' ? parseBooleanValue(rawDefault) : str(rawDefault)

    out.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(category ? { category } : {}),
      type,
      ...(currentValue !== undefined ? { currentValue } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      options: type === 'boolean' ? [] : options,
    })
  }
  return out
}

function normalizeSessionModes(raw: unknown): AcpSessionModesSnapshot | undefined {
  if (!isRec(raw)) return undefined
  const currentModeId = str(raw.currentModeId) ?? str(raw.currentMode)
  const rawModes = Array.isArray(raw.availableModes)
    ? raw.availableModes
    : Array.isArray(raw.modes)
      ? raw.modes
      : []
  const availableModes: AcpSessionModeChoice[] = []
  for (const item of rawModes) {
    if (!isRec(item)) continue
    const id = str(item.id) ?? str(item.modeId) ?? str(item.value)
    if (!id) continue
    const name = str(item.name) ?? str(item.label) ?? id
    const description = str(item.description)
    availableModes.push({
      id,
      name,
      ...(description ? { description } : {}),
    })
  }
  if (currentModeId === undefined && availableModes.length === 0) return undefined
  return {
    ...(currentModeId !== undefined ? { currentModeId } : {}),
    availableModes,
  }
}

export function normalizeSessionOptionsResult(raw: unknown): AcpSessionOptionsResult {
  const rec = isRec(raw) ? raw : {}
  const configOptions = normalizeConfigOptions(
    Array.isArray(rec.configOptions) ? rec.configOptions : rec.options,
  )
  const modes = normalizeSessionModes(rec.modes)

  return {
    supported: true,
    configOptions,
    ...(modes ? { modes } : {}),
  }
}

export function normalizeForkSessionResult(raw: unknown): AcpForkSessionResult {
  const rec = isRec(raw) ? raw : {}
  const sessionId = str(rec.sessionId) ?? str(rec.session_id)
  const configOptions = Array.isArray(rec.configOptions)
    ? normalizeConfigOptions(rec.configOptions)
    : undefined
  const modes = normalizeSessionModes(rec.modes)
  const availableCommands = Array.isArray(rec.availableCommands)
    ? normalizeSlashCommands(rec.availableCommands)
    : undefined

  return {
    supported: true,
    ...(sessionId ? { sessionId } : {}),
    ...(configOptions !== undefined ? { configOptions } : {}),
    ...(modes ? { modes } : {}),
    ...(availableCommands !== undefined ? { availableCommands } : {}),
  }
}

export function normalizeRewindSessionResult(raw: unknown): AcpRewindSessionResult {
  const rec = isRec(raw) ? raw : {}
  const ok =
    typeof rec.ok === 'boolean'
      ? rec.ok
      : typeof rec.success === 'boolean'
        ? rec.success
        : true
  const cursorObj = isRec(rec.cursor) ? rec.cursor : undefined
  const cursorId =
    str(rec.cursorId) ??
    str(rec.cursor_id) ??
    (cursorObj ? str(cursorObj.cursorId) ?? str(cursorObj.id) : str(rec.cursor))
  const rewindsFiles =
    typeof rec.rewindsFiles === 'boolean'
      ? rec.rewindsFiles
      : typeof rec.rewinds_files === 'boolean'
        ? rec.rewinds_files
        : typeof rec.filesRewound === 'boolean'
          ? rec.filesRewound
          : undefined
  const configOptions = Array.isArray(rec.configOptions)
    ? normalizeConfigOptions(rec.configOptions)
    : undefined

  return {
    supported: true,
    ok,
    ...(cursorId ? { cursorId } : {}),
    ...(rewindsFiles !== undefined ? { rewindsFiles } : {}),
    ...(configOptions !== undefined ? { configOptions } : {}),
  }
}

function normalizePlanEntryStatus(value: unknown): AcpPlanEntryStatus {
  const raw = str(value)?.toLowerCase()
  switch (raw) {
    case 'in_progress':
    case 'in-progress':
    case 'running':
    case 'active':
      return 'in_progress'
    case 'completed':
    case 'done':
    case 'finished':
      return 'completed'
    case 'cancelled':
    case 'canceled':
    case 'skipped':
      return 'cancelled'
    case 'failed':
    case 'error':
      return 'failed'
    case 'pending':
    case 'todo':
    case 'queued':
    default:
      return 'pending'
  }
}

function normalizePlanEntryPriority(value: unknown): AcpPlanEntryPriority | undefined {
  const raw = str(value)?.toLowerCase()
  if (raw === 'high' || raw === 'medium' || raw === 'low') {
    return raw
  }
  return undefined
}

export function normalizePlanEntries(raw: unknown): AcpPlanEntry[] {
  if (!Array.isArray(raw)) return []
  const out: AcpPlanEntry[] = []
  for (const item of raw) {
    if (!isRec(item)) continue
    const content =
      str(item.content) ?? str(item.title) ?? str(item.text) ?? str(item.label)
    if (!content) continue
    const id = str(item.id) ?? str(item.entryId)
    const priority = normalizePlanEntryPriority(item.priority)
    const status = normalizePlanEntryStatus(item.status)
    out.push({
      ...(id ? { id } : {}),
      content,
      ...(priority ? { priority } : {}),
      status,
    })
  }
  return out
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw.filter((v): v is string => typeof v === 'string')
  return out.length > 0 ? out : undefined
}

function extractTitledEnumFromBranches(
  rawBranches: unknown,
): { readonly enum: string[]; readonly enumNames?: string[] } | undefined {
  if (!Array.isArray(rawBranches) || rawBranches.length === 0) return undefined
  const values: string[] = []
  const names: string[] = []
  let hasLabel = false
  for (const branch of rawBranches) {
    if (!isRec(branch)) return undefined
    let val: string | undefined
    if (typeof branch.const === 'string') {
      val = branch.const
    } else if (
      Array.isArray(branch.enum) &&
      branch.enum.length === 1 &&
      typeof branch.enum[0] === 'string'
    ) {
      val = branch.enum[0]
    }
    if (val === undefined) return undefined
    const label = str(branch.title) ?? str(branch.description)
    if (label) hasLabel = true
    values.push(val)
    names.push(label ?? val)
  }
  return values.length > 0
    ? { enum: values, ...(hasLabel ? { enumNames: names } : {}) }
    : undefined
}

function normalizeElicitationFieldSchema(raw: unknown): AcpElicitationFieldSchema | undefined {
  if (!isRec(raw)) return undefined
  const rawType = str(raw.type)?.toLowerCase()
  const titledEnum =
    extractTitledEnumFromBranches(raw.oneOf) ?? extractTitledEnumFromBranches(raw.anyOf)
  let type: AcpElicitationFieldSchema['type'] | undefined
  if (
    rawType === 'string' ||
    rawType === 'number' ||
    rawType === 'integer' ||
    rawType === 'boolean' ||
    rawType === 'array'
  ) {
    type = rawType
  } else if (Array.isArray(raw.enum) || titledEnum !== undefined) {
    type = 'string'
  } else if (isRec(raw.items)) {
    type = 'array'
  }
  if (!type) return undefined

  const title = str(raw.title)
  const description = str(raw.description)
  const format = str(raw.format)
  const directEnum = normalizeStringArray(raw.enum)
  const directEnumNames = normalizeStringArray(raw.enumNames)
  const enumVals = directEnum ?? titledEnum?.enum
  const enumNames =
    directEnum !== undefined ? directEnumNames : (directEnumNames ?? titledEnum?.enumNames)
  const minLength = num(raw.minLength)
  const maxLength = num(raw.maxLength)
  const minimum = num(raw.minimum)
  const maximum = num(raw.maximum)

  let defaultVal: AcpElicitationFieldSchema['default']
  if (
    typeof raw.default === 'string' ||
    typeof raw.default === 'boolean' ||
    (typeof raw.default === 'number' && Number.isFinite(raw.default))
  ) {
    defaultVal = raw.default
  } else if (Array.isArray(raw.default)) {
    const arr = raw.default.filter((v): v is string => typeof v === 'string')
    if (arr.length === raw.default.length) defaultVal = arr
  }

  let items: AcpElicitationFieldSchema['items']
  if (type === 'array' && isRec(raw.items)) {
    const directItemEnum = normalizeStringArray(raw.items.enum)
    const directItemEnumNames = normalizeStringArray(raw.items.enumNames)
    const titledItemEnum =
      extractTitledEnumFromBranches(raw.items.anyOf) ??
      extractTitledEnumFromBranches(raw.items.oneOf)
    const itemEnum = directItemEnum ?? titledItemEnum?.enum
    const itemEnumNames =
      directItemEnum !== undefined
        ? directItemEnumNames
        : (directItemEnumNames ?? titledItemEnum?.enumNames)
    items = {
      type: 'string',
      ...(itemEnum ? { enum: itemEnum } : {}),
      ...(itemEnumNames ? { enumNames: itemEnumNames } : {}),
    }
  }

  return {
    type,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(format ? { format } : {}),
    ...(enumVals ? { enum: enumVals } : {}),
    ...(enumNames ? { enumNames } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    ...(items ? { items } : {}),
  }
}

export function normalizeElicitationFormSchema(raw: unknown): AcpElicitationFormSchema | undefined {
  if (!isRec(raw) || !isRec(raw.properties)) return undefined
  const properties: Record<string, AcpElicitationFieldSchema> = {}
  for (const [key, fieldRaw] of Object.entries(raw.properties)) {
    const normalized = normalizeElicitationFieldSchema(fieldRaw)
    if (normalized) properties[key] = normalized
  }
  const title = str(raw.title)
  const description = str(raw.description)
  const required = Array.isArray(raw.required)
    ? raw.required.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined
  return {
    type: 'object',
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  }
}

function extractElicitationSessionId(rec: Record<string, unknown>): string | undefined {
  const meta = isRec(rec._meta) ? rec._meta : undefined
  return (
    str(rec.sessionId) ??
    str(rec.conversationId) ??
    (meta
      ? (str(meta.sessionId) ??
        str(meta['antigravity.google/conversation_id']) ??
        str(meta['antigravity.google/root_conversation_id']))
      : undefined)
  )
}

export function normalizeElicitationRequest(raw: unknown): AcpElicitationRequest {
  const rec = isRec(raw) ? raw : {}
  const elicitationId = str(rec.elicitationId) ?? str(rec.id)
  const sessionId = extractElicitationSessionId(rec)
  const title = str(rec.title)
  const url = str(rec.url)
  const rawMode = str(rec.mode)?.toLowerCase()
  const mode: 'form' | 'url' = rawMode === 'url' || (!rawMode && url !== undefined) ? 'url' : 'form'
  const message = str(rec.message) ?? str(rec.prompt) ?? ''
  const schema = normalizeElicitationFormSchema(
    rec.requestedSchema !== undefined ? rec.requestedSchema : rec.schema,
  )

  return {
    ...(elicitationId ? { elicitationId } : {}),
    ...(sessionId ? { sessionId } : {}),
    message,
    mode,
    ...(title ? { title } : {}),
    ...(schema ? { schema } : {}),
    ...(url ? { url } : {}),
    raw,
  }
}

export function normalizeElicitationComplete(
  raw: unknown,
): { readonly kind: 'elicitation_complete'; readonly sessionId?: string; readonly elicitationId: string } | null {
  if (!isRec(raw)) return null
  const elicitationId = str(raw.elicitationId) ?? str(raw.id)
  if (!elicitationId) return null
  const sessionId = extractElicitationSessionId(raw)
  return {
    kind: 'elicitation_complete',
    ...(sessionId ? { sessionId } : {}),
    elicitationId,
  }
}

export function normalizeSlashCommands(raw: unknown): AcpSlashCommand[] {
  if (!Array.isArray(raw)) return []
  const out: AcpSlashCommand[] = []
  for (const item of raw) {
    if (!isRec(item)) continue
    const name = str(item.name)
    if (!name) continue
    const description = str(item.description)
    out.push({ name, ...(description ? { description } : {}) })
  }
  return out
}

function clampQuotaPercent(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10
}

/**
 * Compute canonical meter threshold status using the unified Metis rule:
 * - disabled or no numeric values => `'unavailable'` (never 0% / exhausted)
 * - remaining === 0 (or usedPercent >= 100) => `'exceeded'`
 * - remaining <= 20% (or remainingAmount / limitAmount <= 0.2) => `'warning'`
 * - otherwise => `'ok'`
 */
export function computeQuotaMeterStatus(params: {
  readonly remainingPercent?: number
  readonly usedPercent?: number
  readonly remainingAmount?: number
  readonly limitAmount?: number
  readonly usedAmount?: number
  readonly disabled?: boolean
}): QuotaMeterStatus {
  if (params.disabled === true) return 'unavailable'

  let remPct = params.remainingPercent
  if (remPct === undefined && params.usedPercent !== undefined) {
    remPct = clampQuotaPercent(100 - params.usedPercent)
  }
  if (remPct !== undefined) {
    if (remPct <= 0 || (params.usedPercent !== undefined && params.usedPercent >= 100)) {
      return 'exceeded'
    }
    if (remPct <= 20) {
      return 'warning'
    }
    return 'ok'
  }

  if (params.remainingAmount !== undefined) {
    if (params.remainingAmount <= 0) return 'exceeded'
    if (params.limitAmount !== undefined && params.limitAmount > 0) {
      if (params.remainingAmount / params.limitAmount <= 0.2) return 'warning'
    }
    return 'ok'
  }

  if (
    params.usedAmount !== undefined &&
    params.limitAmount !== undefined &&
    params.limitAmount > 0
  ) {
    const remaining = Math.max(0, params.limitAmount - params.usedAmount)
    if (remaining <= 0) return 'exceeded'
    if (remaining / params.limitAmount <= 0.2) return 'warning'
    return 'ok'
  }

  return 'unavailable'
}

/**
 * Derive aggregate pool state from its meters and informational flag:
 * - informational or empty or all meters unavailable => `'unavailable'`
 * - any valid meter exceeded => `'exhausted'`
 * - otherwise => `'available'`
 */
export function computeQuotaPoolState(
  meters: readonly QuotaMeter[],
  informational?: boolean,
): QuotaPoolState {
  if (informational === true || meters.length === 0) return 'unavailable'
  if (meters.some((m) => m.status === 'exceeded')) return 'exhausted'
  if (meters.every((m) => m.status === 'unavailable')) return 'unavailable'
  return 'available'
}

const MODELS_IN_GROUP_RE = /(?:models\s+(?:within|in)\s+this\s+group|included\s+models)\s*:\s*([^\n]+)/i

/**
 * Extract model names/IDs associated with a quota pool from structured fields
 * (`models`, `model_ids`, `modelIds`) and/or description text (`Models within this group: ...`).
 */
export function extractModelsFromQuotaGroup(
  group: Record<string, unknown>,
  description?: string,
): string[] | undefined {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (candidate: string | undefined): void => {
    if (!candidate) return
    const cleaned = candidate.replace(/\.+$/, '').trim()
    if (!cleaned) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(cleaned)
  }

  for (const field of [group.models, group.model_ids, group.modelIds]) {
    if (!Array.isArray(field)) continue
    for (const item of field) {
      if (typeof item === 'string') {
        add(item)
      } else if (isRec(item)) {
        add(str(item.id) ?? str(item.model_id) ?? str(item.modelId) ?? str(item.name))
      }
    }
  }

  const desc = description ?? str(group.description)
  if (desc) {
    const match = MODELS_IN_GROUP_RE.exec(desc)
    if (match?.[1]) {
      const parts = match[1].split(/[,;·]|\s+and\s+/i)
      for (const part of parts) {
        add(part)
      }
    }
  }

  return out.length > 0 ? out : undefined
}

export function normalizeQuotaSnapshot(
  raw: unknown,
  source: QuotaSnapshot['source'],
  nowMs: number,
): QuotaSnapshot {
  const rec = isRec(raw) ? raw : {}
  const rawPools = Array.isArray(rec.pools) ? rec.pools : []
  const pools: QuotaPool[] = []

  for (const p of rawPools) {
    if (!isRec(p)) continue
    const poolId = str(p.poolId) ?? str(p.id)
    if (!poolId) continue
    const description = str(p.description)
    const informational = p.informational === true ? true : undefined
    const models = extractModelsFromQuotaGroup(p, description)
    const rawState = str(p.state)
    const explicitState: QuotaPoolState | undefined =
      rawState === 'available' || rawState === 'exhausted' || rawState === 'unavailable'
        ? rawState
        : rawState
          ? 'unavailable'
          : undefined
    const rawMeters = Array.isArray(p.meters) ? p.meters : Array.isArray(p.buckets) ? p.buckets : []
    const meters: QuotaMeter[] = []
    for (const m of rawMeters) {
      if (!isRec(m)) continue
      const meterId = str(m.meterId) ?? str(m.id)
      if (!meterId) continue

      const disabled = m.disabled === true
      const remFrac = num(m.remaining_fraction) ?? num(m.remainingFraction)
      const rawRemPct = num(m.remainingPercent) ?? num(m.remaining_percent)
      const rawUsedPct = num(m.usedPercent) ?? num(m.used_percent)

      let remainingPercent: number | undefined
      let usedPercent: number | undefined
      if (remFrac !== undefined) {
        remainingPercent = clampQuotaPercent(remFrac * 100)
        usedPercent = clampQuotaPercent((1 - remFrac) * 100)
      } else if (rawRemPct !== undefined && rawUsedPct !== undefined) {
        remainingPercent = clampQuotaPercent(rawRemPct)
        usedPercent = clampQuotaPercent(rawUsedPct)
      } else if (rawRemPct !== undefined) {
        remainingPercent = clampQuotaPercent(rawRemPct)
        usedPercent = clampQuotaPercent(100 - remainingPercent)
      } else if (rawUsedPct !== undefined) {
        usedPercent = clampQuotaPercent(rawUsedPct)
        remainingPercent = clampQuotaPercent(100 - usedPercent)
      }

      const limitAmount = num(m.limitAmount) ?? num(m.limit_amount) ?? num(m.limit)
      let usedAmount = num(m.usedAmount) ?? num(m.used_amount) ?? num(m.used)
      let remainingAmount = num(m.remainingAmount) ?? num(m.remaining_amount) ?? num(m.remaining)
      if (limitAmount !== undefined && limitAmount > 0) {
        if (usedAmount === undefined && remainingAmount !== undefined) {
          usedAmount = Math.max(0, limitAmount - remainingAmount)
        } else if (remainingAmount === undefined && usedAmount !== undefined) {
          remainingAmount = Math.max(0, limitAmount - usedAmount)
        }
      }

      const rawStatus = str(m.status)
      const explicitStatus: QuotaMeterStatus | undefined =
        rawStatus === 'ok' ||
        rawStatus === 'warning' ||
        rawStatus === 'exceeded' ||
        rawStatus === 'unavailable'
          ? rawStatus
          : undefined

      const hasNumeric =
        remainingPercent !== undefined ||
        usedPercent !== undefined ||
        remainingAmount !== undefined ||
        (usedAmount !== undefined && limitAmount !== undefined && limitAmount > 0)

      const status: QuotaMeterStatus =
        disabled || explicitStatus === 'unavailable'
          ? 'unavailable'
          : hasNumeric
            ? computeQuotaMeterStatus({
                remainingPercent,
                usedPercent,
                remainingAmount,
                limitAmount,
                usedAmount,
                disabled,
              })
            : (explicitStatus ?? 'unavailable')

      const resetsAt = str(m.resetsAt) ?? str(m.reset_time) ?? str(m.resetTime)
      meters.push({
        meterId,
        ...(str(m.label) ? { label: str(m.label) } : {}),
        ...(usedPercent !== undefined ? { usedPercent } : {}),
        ...(remainingPercent !== undefined ? { remainingPercent } : {}),
        ...(usedAmount !== undefined ? { used: usedAmount, usedAmount } : {}),
        ...(limitAmount !== undefined ? { limit: limitAmount, limitAmount } : {}),
        ...(remainingAmount !== undefined ? { remaining: remainingAmount, remainingAmount } : {}),
        ...(str(m.unit) ? { unit: str(m.unit) } : {}),
        ...(str(m.window) ? { window: str(m.window) } : {}),
        ...(resetsAt ? { resetsAt } : {}),
        status,
      })
    }

    const derivedState = computeQuotaPoolState(meters, informational)
    const state: QuotaPoolState =
      explicitState === 'unavailable' || explicitState === 'exhausted'
        ? explicitState
        : derivedState

    pools.push({
      poolId,
      ...(str(p.label) ? { label: str(p.label) } : {}),
      ...(description ? { description } : {}),
      ...(str(p.url) ? { url: str(p.url) } : {}),
      ...(informational ? { informational: true } : {}),
      state,
      ...(models ? { models } : {}),
      meters,
    })
  }

  const displayName = str(rec.displayName)
  return {
    source,
    capturedAtMs: nowMs,
    pools,
    ...(displayName ? { displayName } : {}),
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).join('')
  }
  if (isRec(content)) {
    if (typeof content.text === 'string') return content.text
    if (content.content !== undefined) return extractTextFromContent(content.content)
  }
  return ''
}

function extractReferencedSessionIds(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of content) {
    if (!isRec(item)) continue
    if (item.type === 'session') {
      const sid = str(item.sessionId)
      if (sid && !seen.has(sid)) {
        seen.add(sid)
        ids.push(sid)
      }
    }
  }
  return ids
}

function extractTerminalIds(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of content) {
    if (!isRec(item)) continue
    const inner = item.type === 'content' && isRec(item.content) ? item.content : item
    if (inner.type === 'terminal') {
      const tid = str(inner.terminalId) ?? str(inner.terminal_id) ?? str(inner.id)
      if (tid && !seen.has(tid)) {
        seen.add(tid)
        ids.push(tid)
      }
    }
  }
  return ids
}

function extractToolTextContent(content: unknown): string | undefined {
  if (content === undefined || content === null) return undefined
  if (typeof content === 'string') return content.length > 0 ? content : undefined
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const item of content) {
      if (isRec(item) && (item.type === 'session' || item.type === 'terminal')) continue
      const part = extractTextFromContent(item)
      if (part.length > 0) parts.push(part)
    }
    return parts.length > 0 ? parts.join('\n') : undefined
  }
  if (isRec(content) && content.type !== 'session' && content.type !== 'terminal') {
    const text = extractTextFromContent(content)
    return text.length > 0 ? text : undefined
  }
  return undefined
}

function normalizeSubagentState(raw: unknown): {
  readonly state?: AcpSubagentState
  readonly stopReason?: string
  readonly errorMessage?: string
} {
  let rawStr: string | undefined
  let stopReason: string | undefined
  let errorMessage: string | undefined

  if (isRec(raw)) {
    rawStr = str(raw.state) ?? str(raw.status) ?? str(raw.type)
    stopReason = str(raw.stopReason) ?? str(raw.stop_reason)
    if (typeof raw.error === 'string' && raw.error.trim()) {
      errorMessage = raw.error.trim()
    } else if (isRec(raw.error)) {
      errorMessage = str(raw.error.message) ?? str(raw.error.detail)
    } else {
      errorMessage = str(raw.errorMessage) ?? str(raw.message)
    }
  } else {
    rawStr = str(raw)
  }

  if (!rawStr) {
    return {
      ...(stopReason ? { stopReason } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    }
  }

  const lower = rawStr.toLowerCase()
  let state: AcpSubagentState
  if (
    lower === 'running' ||
    lower === 'active' ||
    lower === 'in_progress' ||
    lower === 'busy' ||
    lower === 'alive'
  ) {
    state = 'running'
  } else if (
    lower === 'requires_action' ||
    lower === 'waiting_permission' ||
    lower === 'waiting_for_permission' ||
    lower === 'paused'
  ) {
    state = 'requires_action'
  } else if (
    lower === 'idle' ||
    lower === 'completed' ||
    lower === 'done' ||
    lower === 'killed' ||
    lower === 'canceled' ||
    lower === 'cancelled'
  ) {
    state = 'idle'
    if (!stopReason && (lower === 'killed' || lower === 'canceled' || lower === 'cancelled')) {
      stopReason = 'cancelled'
    }
  } else if (lower === 'error' || lower === 'failed') {
    state = 'error'
  } else {
    state = 'unknown'
  }

  return {
    state,
    ...(stopReason ? { stopReason } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  }
}

export function extractTierInfo(raw: unknown): AcpTierInfo | undefined {
  if (!isRec(raw)) return undefined
  const meta = isRec(raw._meta) ? raw._meta : undefined
  const agyMeta = meta && isRec(meta.antigravity) ? meta.antigravity : undefined
  const tier = agyMeta && isRec(agyMeta.tier) ? agyMeta.tier : undefined
  if (!tier) return undefined
  const id = str(tier.id)
  const name = str(tier.name)
  if (!id && !name) return undefined
  const upgradeUri = str(tier.upgradeUri)
  return {
    id: id ?? name!,
    name: name ?? id!,
    ...(upgradeUri ? { upgradeUri } : {}),
  }
}

function extractCostFields(src: Rec): {
  readonly costUsd?: number
  readonly costCurrency?: string
} {
  const costObj = isRec(src.cost) ? src.cost : undefined
  const rawCurrency =
    (costObj ? str(costObj.currency) : undefined) ??
    str(src.costCurrency) ??
    str(src.cost_currency) ??
    str(src.currency)
  const costCurrency = rawCurrency ? rawCurrency.toUpperCase() : undefined

  const explicitCostUsd = num(src.costUsd) ?? num(src.cost_usd)
  const genericAmount = costObj ? num(costObj.amount) : undefined

  let costUsd: number | undefined
  if (explicitCostUsd !== undefined && explicitCostUsd >= 0) {
    if (costCurrency === undefined || costCurrency === 'USD') {
      costUsd = explicitCostUsd
    }
  } else if (genericAmount !== undefined && genericAmount >= 0) {
    if (costCurrency === undefined || costCurrency === 'USD') {
      costUsd = genericAmount
    }
  }

  return {
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costCurrency !== undefined ? { costCurrency } : {}),
  }
}

function extractUsageFields(src: Rec): AcpUsageSnapshot | undefined {
  const inputTokens = num(src.inputTokens) ?? num(src.input_tokens) ?? num(src.promptTokens)
  const outputTokens = num(src.outputTokens) ?? num(src.output_tokens) ?? num(src.completionTokens)
  const cachedReadTokens =
    num(src.cachedReadTokens) ??
    num(src.cached_read_tokens) ??
    num(src.cachedTokens) ??
    num(src.cacheReadInputTokens) ??
    num(src.cache_read_input_tokens)
  const cachedWriteTokens =
    num(src.cachedWriteTokens) ??
    num(src.cached_write_tokens) ??
    num(src.cacheCreationInputTokens) ??
    num(src.cache_creation_input_tokens)
  const thoughtTokens =
    num(src.thoughtTokens) ??
    num(src.thought_tokens) ??
    num(src.reasoningTokens) ??
    num(src.reasoning_tokens)
  const totalTokens = num(src.totalTokens) ?? num(src.total_tokens)
  const contextUsedTokens =
    num(src.used) ?? num(src.contextUsedTokens) ?? num(src.context_used_tokens)
  const contextWindowTokens =
    num(src.size) ?? num(src.contextWindowTokens) ?? num(src.context_window_tokens)
  const model = str(src.model)
  const { costUsd, costCurrency } = extractCostFields(src)

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined &&
    contextUsedTokens === undefined &&
    contextWindowTokens === undefined &&
    model === undefined &&
    costUsd === undefined &&
    costCurrency === undefined
  ) {
    return undefined
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costCurrency !== undefined ? { costCurrency } : {}),
  }
}

function mergeUsageSnapshots(
  base: AcpUsageSnapshot | undefined,
  override: AcpUsageSnapshot | undefined,
): AcpUsageSnapshot {
  const merged: Record<string, unknown> = {
    ...base,
    ...override,
  }
  if (
    override?.costCurrency !== undefined &&
    override.costCurrency !== 'USD' &&
    override.costUsd === undefined
  ) {
    delete merged.costUsd
  } else if (
    override?.costCurrency === undefined &&
    override?.costUsd !== undefined &&
    typeof base?.costCurrency === 'string' &&
    base.costCurrency !== 'USD'
  ) {
    merged.costCurrency = 'USD'
  }
  return merged as AcpUsageSnapshot
}

export function extractTurnUsage(raw: unknown): AcpUsageSnapshot | undefined {
  if (!isRec(raw)) return undefined
  const direct = isRec(raw.usage) ? extractUsageFields(raw.usage) : undefined
  const meta = isRec(raw._meta) ? raw._meta : undefined
  const agyMeta = meta && isRec(meta.antigravity) ? meta.antigravity : undefined
  const turnUsage = agyMeta && isRec(agyMeta.turnUsage) ? extractUsageFields(agyMeta.turnUsage) : undefined
  if (!direct && !turnUsage) return undefined
  return mergeUsageSnapshots(direct, turnUsage)
}

/**
 * Normalize an inbound `session/update` notification from either ACP v1 or v2
 * into one or more engine-agnostic Metis events.
 */
export function normalizeSessionUpdate(
  sessionId: string,
  rawUpdate: unknown,
): NormalizedSessionEvent[] {
  if (!isRec(rawUpdate)) return []
  const kind = str(rawUpdate.sessionUpdate) ?? str(rawUpdate.type) ?? 'unknown'

  switch (kind) {
    case 'agent_message_chunk':
    case 'agent_message': {
      const text = extractTextFromContent(rawUpdate.content)
      const messageId = str(rawUpdate.messageId)
      const events: NormalizedSessionEvent[] = [
        { kind: 'message_chunk', sessionId, role: 'assistant', ...(messageId ? { messageId } : {}), text },
      ]
      const ineligible = detectIneligibleSignal(text)
      if (ineligible) {
        events.push({
          kind: 'ineligible_detected',
          sessionId,
          reason: ineligible.reason,
          ...(ineligible.verificationUrl ? { verificationUrl: ineligible.verificationUrl } : {}),
        })
      }
      return events
    }

    case 'user_message_chunk':
    case 'user_message': {
      const text = extractTextFromContent(rawUpdate.content)
      const messageId = str(rawUpdate.messageId)
      return [{ kind: 'message_chunk', sessionId, role: 'user', ...(messageId ? { messageId } : {}), text }]
    }

    case 'agent_thought_chunk':
    case 'agent_thought': {
      const text = extractTextFromContent(rawUpdate.content)
      const messageId = str(rawUpdate.messageId)
      return [{ kind: 'thought_chunk', sessionId, ...(messageId ? { messageId } : {}), text }]
    }

    case 'tool_call':
    case 'tool_call_update': {
      const toolCallId = str(rawUpdate.toolCallId) ?? str(rawUpdate.id) ?? 'unknown-tool'
      const meta = isRec(rawUpdate._meta) ? rawUpdate._meta : undefined
      const claudeCodeMeta = meta && isRec(meta.claudeCode) ? meta.claudeCode : undefined
      const agyMeta = meta && isRec(meta.antigravity) ? meta.antigravity : undefined
      const name =
        str(rawUpdate.name) ??
        (claudeCodeMeta ? str(claudeCodeMeta.toolName) : undefined) ??
        (agyMeta ? str(agyMeta.toolName) ?? str(agyMeta.name) ?? str(agyMeta.tool) : undefined) ??
        (meta ? str(meta.toolName) : undefined)
      const toolKind = str(rawUpdate.kind)
      const parentToolCallId =
        str(rawUpdate.parentToolCallId) ??
        (claudeCodeMeta ? str(claudeCodeMeta.parentToolUseId) : undefined) ??
        (agyMeta ? str(agyMeta.parentToolCallId) ?? str(agyMeta.parentToolUseId) : undefined)
      const referencedSessionIds = extractReferencedSessionIds(rawUpdate.content)
      const terminalIds = extractTerminalIds(rawUpdate.content)
      const textContent = extractToolTextContent(rawUpdate.content)
      const uuidPrefixMatch = UUID_PREFIXED_TOOL_CALL_RE.exec(toolCallId)
      const originChildDriverSessionId = uuidPrefixMatch ? uuidPrefixMatch[1] : undefined
      const isSubagentTool =
        !isSubagentManagementToolName(name) &&
        (isSubagentDelegationToolName(name) || toolKind?.toLowerCase() === 'subagent')

      const tool: AcpToolCallSnapshot = {
        toolCallId,
        ...(name ? { name } : {}),
        ...(str(rawUpdate.title) ? { title: str(rawUpdate.title) } : {}),
        ...(toolKind ? { kind: toolKind } : {}),
        ...(str(rawUpdate.status) ? { status: str(rawUpdate.status) } : {}),
        ...(rawUpdate.rawInput !== undefined ? { rawInput: rawUpdate.rawInput } : {}),
        ...(rawUpdate.rawOutput !== undefined ? { rawOutput: rawUpdate.rawOutput } : {}),
        ...(Array.isArray(rawUpdate.content) ? { content: rawUpdate.content } : {}),
        ...(Array.isArray(rawUpdate.locations) ? { locations: rawUpdate.locations } : {}),
        ...(parentToolCallId ? { parentToolCallId } : {}),
        ...(referencedSessionIds.length > 0 ? { referencedSessionIds } : {}),
        ...(terminalIds.length > 0 ? { terminalIds } : {}),
        ...(textContent !== undefined ? { textContent } : {}),
        ...(originChildDriverSessionId ? { originChildDriverSessionId } : {}),
        ...(isSubagentTool ? { isSubagentTool: true } : {}),
        ...(meta ? { _meta: meta } : {}),
      }
      return [{ kind: 'tool_call', sessionId, tool }]
    }

    case 'config_option_update':
      return [{ kind: 'config_options', sessionId, options: normalizeConfigOptions(rawUpdate.configOptions) }]

    case 'available_commands_update':
      return [{ kind: 'available_commands', sessionId, commands: normalizeSlashCommands(rawUpdate.availableCommands) }]

    case 'usage_update':
    case 'token_usage': {
      const turnUsage = extractTurnUsage(rawUpdate)
      const directUsage = extractUsageFields(rawUpdate)
      const usage = mergeUsageSnapshots(turnUsage, directUsage)
      return [{ kind: 'usage', sessionId, usage }]
    }

    case 'notice': {
      const nested = isRec(rawUpdate.notice) ? rawUpdate.notice : undefined
      const src = nested ?? rawUpdate
      const severity = normalizeNoticeSeverity(
        src.severity ?? src.level ?? rawUpdate.severity ?? rawUpdate.level,
      )
      const title = str(src.title) ?? str(rawUpdate.title)
      const rawMessage =
        str(src.description) ??
        str(src.message) ??
        str(src.detail) ??
        str(src.text) ??
        str(rawUpdate.description) ??
        str(rawUpdate.message) ??
        str(rawUpdate.detail) ??
        (src.content !== undefined ? extractTextFromContent(src.content).trim() || undefined : undefined)
      const message = rawMessage ?? title ?? ''
      const code = str(src.code) ?? str(rawUpdate.code)
      const actionObj = isRec(src.action) ? src.action : isRec(rawUpdate.action) ? rawUpdate.action : undefined
      const actionUrl = sanitizeExternalActionUrl(
        src.actionUrl ??
          src.action_url ??
          src.url ??
          rawUpdate.actionUrl ??
          rawUpdate.action_url ??
          rawUpdate.url ??
          actionObj?.url,
      )
      return [
        {
          kind: 'notice',
          sessionId,
          severity,
          ...(title ? { title } : {}),
          message,
          ...(code ? { code } : {}),
          ...(actionUrl ? { actionUrl } : {}),
        },
      ]
    }

    case 'compaction_update': {
      const nested = isRec(rawUpdate.compaction) ? rawUpdate.compaction : undefined
      const src = nested ?? rawUpdate
      const tokensObj = isRec(src.tokens)
        ? src.tokens
        : isRec(rawUpdate.tokens)
          ? rawUpdate.tokens
          : undefined
      const compactionId =
        str(src.compactionId) ??
        str(src.compaction_id) ??
        str(src.id) ??
        str(rawUpdate.compactionId) ??
        str(rawUpdate.compaction_id) ??
        str(rawUpdate.id)
      const beforeTokens =
        num(src.beforeTokens) ??
        num(src.before_tokens) ??
        num(src.tokensBefore) ??
        num(src.tokens_before) ??
        num(src.previousTokens) ??
        num(src.previous_tokens) ??
        (tokensObj ? num(tokensObj.before) : undefined)
      const afterTokens =
        num(src.afterTokens) ??
        num(src.after_tokens) ??
        num(src.tokensAfter) ??
        num(src.tokens_after) ??
        num(src.newTokens) ??
        num(src.new_tokens) ??
        (tokensObj ? num(tokensObj.after) : undefined)
      const rawSummary = src.summary !== undefined ? src.summary : rawUpdate.summary
      const summary =
        typeof rawSummary === 'string' && rawSummary.length > 0
          ? rawSummary
          : isRec(rawSummary)
            ? extractTextFromContent(rawSummary) || undefined
            : undefined
      const rawError = src.error !== undefined ? src.error : rawUpdate.error
      const errorMessage =
        str(src.errorMessage) ??
        str(src.error_message) ??
        str(rawUpdate.errorMessage) ??
        str(rawUpdate.error_message) ??
        (typeof rawError === 'string' && rawError.trim() ? rawError.trim() : undefined) ??
        (isRec(rawError) ? str(rawError.message) ?? str(rawError.detail) : undefined)
      const status = normalizeCompactionStatus(
        src.status ?? src.state ?? rawUpdate.status ?? rawUpdate.state,
        {
          hasError: errorMessage !== undefined,
          hasCompletion: afterTokens !== undefined || summary !== undefined,
        },
      )
      return [
        {
          kind: 'compaction_update',
          sessionId,
          ...(compactionId ? { compactionId } : {}),
          status,
          ...(beforeTokens !== undefined ? { beforeTokens } : {}),
          ...(afterTokens !== undefined ? { afterTokens } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(errorMessage ? { errorMessage } : {}),
        },
      ]
    }

    case 'compaction_summary_chunk': {
      const compactionId =
        str(rawUpdate.compactionId) ?? str(rawUpdate.compaction_id) ?? str(rawUpdate.id)
      const text =
        rawUpdate.content !== undefined
          ? extractTextFromContent(rawUpdate.content)
          : rawUpdate.delta !== undefined
            ? extractTextFromContent(rawUpdate.delta)
            : typeof rawUpdate.text === 'string'
              ? rawUpdate.text
              : ''
      return [
        {
          kind: 'compaction_summary_chunk',
          sessionId,
          ...(compactionId ? { compactionId } : {}),
          text,
        },
      ]
    }

    case 'session_info_update': {
      const title = str(rawUpdate.title)
      return [{ kind: 'session_info', sessionId, ...(title ? { title } : {}) }]
    }

    case 'state_update': {
      const rawState = str(rawUpdate.state)
      const state: AcpSessionState =
        rawState === 'idle' || rawState === 'running' || rawState === 'requires_action'
          ? rawState
          : 'unknown'
      const stopReason = str(rawUpdate.stopReason)
      const rawErr = isRec(rawUpdate.error) ? rawUpdate.error : undefined
      let error: { readonly code: number; readonly message: string; readonly data?: unknown } | undefined
      if (rawErr) {
        const msg = str(rawErr.message)
        if (typeof rawErr.code === 'number' && msg !== undefined) {
          error = {
            code: rawErr.code,
            message: msg,
            ...(rawErr.data !== undefined ? { data: rawErr.data } : {}),
          }
        } else if (msg !== undefined) {
          const rawCodeStr = str(rawErr.code)
          const numericCode =
            rawCodeStr && /^-?\d+$/.test(rawCodeStr) ? Number(rawCodeStr) : -32603
          const fullMsg =
            rawCodeStr && !/^-?\d+$/.test(rawCodeStr) && !msg.includes(rawCodeStr)
              ? `${rawCodeStr}: ${msg}`
              : msg
          error = {
            code: numericCode,
            message: fullMsg,
            ...(rawErr.data !== undefined ? { data: rawErr.data } : {}),
          }
        }
      }
      return [
        {
          kind: 'state_update',
          sessionId,
          state,
          ...(stopReason ? { stopReason } : {}),
          ...(error ? { error } : {}),
        },
      ]
    }

    case 'plan':
    case 'plan_update': {
      const planRec = isRec(rawUpdate.plan) ? rawUpdate.plan : undefined
      const planId =
        str(rawUpdate.planId) ??
        str(rawUpdate.id) ??
        (planRec ? str(planRec.planId) ?? str(planRec.id) : undefined)
      const title = str(rawUpdate.title) ?? (planRec ? str(planRec.title) : undefined)
      const rawEntries = Array.isArray(rawUpdate.entries)
        ? rawUpdate.entries
        : planRec && Array.isArray(planRec.entries)
          ? planRec.entries
          : []
      const removed = rawUpdate.removed === true
      return [
        {
          kind: 'plan',
          sessionId,
          ...(planId ? { planId } : {}),
          ...(title ? { title } : {}),
          entries: removed ? [] : normalizePlanEntries(rawEntries),
          ...(removed ? { removed: true } : {}),
        },
      ]
    }

    case 'plan_removed': {
      const planId = str(rawUpdate.planId) ?? str(rawUpdate.id)
      return [
        {
          kind: 'plan',
          sessionId,
          ...(planId ? { planId } : {}),
          entries: [],
          removed: true,
        },
      ]
    }

    case 'elicitation_complete': {
      const complete = normalizeElicitationComplete({ ...rawUpdate, sessionId })
      return complete ? [complete] : []
    }

    case 'subagent_update':
    case 'subagent_spawned':
    case 'subagent_state_update': {
      const nested = isRec(rawUpdate.subagent) ? rawUpdate.subagent : undefined
      const childSessionId =
        str(rawUpdate.childSessionId) ??
        str(rawUpdate.subagentSessionId) ??
        str(rawUpdate.sessionId) ??
        (nested
          ? str(nested.childSessionId) ?? str(nested.subagentSessionId) ?? str(nested.sessionId)
          : undefined)

      const titleRaw = rawUpdate.title !== undefined ? rawUpdate.title : rawUpdate.name
      const title =
        titleRaw === null
          ? null
          : str(titleRaw) ?? (nested ? str(nested.title) ?? str(nested.name) : undefined)

      const descRaw = rawUpdate.description !== undefined ? rawUpdate.description : rawUpdate.task
      const description =
        descRaw === null
          ? null
          : str(descRaw) ?? (nested ? str(nested.description) ?? str(nested.task) : undefined)

      const cwdRaw = rawUpdate.cwd !== undefined ? rawUpdate.cwd : nested?.cwd
      const cwd = cwdRaw === null ? null : str(cwdRaw)

      const caps = isRec(rawUpdate.capabilities)
        ? rawUpdate.capabilities
        : nested && isRec(nested.capabilities)
          ? nested.capabilities
          : undefined
      const hasCancelField =
        (caps !== undefined && 'cancel' in caps) || rawUpdate.canCancel !== undefined
      const canCancel = hasCancelField
        ? Boolean(caps !== undefined && 'cancel' in caps ? caps.cancel : rawUpdate.canCancel)
        : undefined

      const parsedState = normalizeSubagentState(
        rawUpdate.state !== undefined
          ? rawUpdate.state
          : rawUpdate.status !== undefined
            ? rawUpdate.status
            : nested?.state,
      )
      const state: AcpSubagentState | undefined =
        parsedState.state ?? (kind === 'subagent_spawned' ? 'running' : undefined)
      const stopReason =
        parsedState.stopReason ?? str(rawUpdate.stopReason) ?? str(rawUpdate.stop_reason)
      const topError =
        typeof rawUpdate.error === 'string' && rawUpdate.error.trim()
          ? rawUpdate.error.trim()
          : isRec(rawUpdate.error)
            ? str(rawUpdate.error.message) ?? str(rawUpdate.error.detail)
            : str(rawUpdate.errorMessage)
      const errorMessage = parsedState.errorMessage ?? topError

      return [
        {
          kind: 'subagent',
          sessionId,
          ...(childSessionId ? { childSessionId } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(state ? { state } : {}),
          ...(stopReason ? { stopReason } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(canCancel !== undefined ? { canCancel } : {}),
          source: 'protocol',
          payload: rawUpdate,
        },
      ]
    }

    case 'session_message':
    case 'session_message_chunk': {
      const text = extractTextFromContent(
        rawUpdate.content !== undefined
          ? rawUpdate.content
          : rawUpdate.text !== undefined
            ? rawUpdate.text
            : rawUpdate.message,
      )
      const messageId = str(rawUpdate.messageId) ?? str(rawUpdate.id)
      const senderSessionId =
        str(rawUpdate.senderSessionId) ?? str(rawUpdate.fromSessionId) ?? str(rawUpdate.sender)
      const recipientSessionId =
        str(rawUpdate.recipientSessionId) ?? str(rawUpdate.toSessionId) ?? str(rawUpdate.recipient)
      const rawRole = str(rawUpdate.role)
      const role: 'delegated_task' | 'child_reply' | 'system' | undefined =
        rawRole === 'delegated_task' || rawRole === 'child_reply' || rawRole === 'system'
          ? rawRole
          : undefined
      const isChunk = kind === 'session_message_chunk'

      return [
        {
          kind: 'session_message',
          sessionId,
          ...(messageId ? { messageId } : {}),
          ...(senderSessionId ? { senderSessionId } : {}),
          ...(recipientSessionId ? { recipientSessionId } : {}),
          text,
          ...(isChunk ? { isChunk: true } : {}),
          ...(role ? { role } : {}),
        },
      ]
    }

    case 'cursor_update': {
      const cursorObj = isRec(rawUpdate.cursor) ? rawUpdate.cursor : undefined
      const cursorId =
        str(rawUpdate.cursorId) ??
        str(rawUpdate.cursor_id) ??
        (cursorObj ? str(cursorObj.cursorId) ?? str(cursorObj.id) : str(rawUpdate.cursor)) ??
        str(rawUpdate.id)
      if (!cursorId) return []
      const messageId =
        str(rawUpdate.messageId) ??
        str(rawUpdate.message_id) ??
        (cursorObj ? str(cursorObj.messageId) ?? str(cursorObj.message_id) : undefined)
      const turnIndex =
        num(rawUpdate.turnIndex) ??
        num(rawUpdate.turn_index) ??
        (cursorObj ? num(cursorObj.turnIndex) ?? num(cursorObj.turn_index) : undefined)
      return [
        {
          kind: 'cursor_update',
          sessionId,
          cursorId,
          ...(messageId ? { messageId } : {}),
          ...(turnIndex !== undefined ? { turnIndex } : {}),
        },
      ]
    }

    case 'replay_complete':
      return [{ kind: 'replay_complete', sessionId }]

    default:
      return [{ kind: 'raw_unknown', sessionId, updateType: kind, payload: rawUpdate }]
  }
}
