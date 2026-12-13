import type {
  AcpAgentCapabilities,
  AcpAuthMethod,
  AcpConfigOption,
  AcpConfigOptionChoice,
  AcpProtocolVersion,
  AcpSessionState,
  AcpSlashCommand,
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

  const capabilities: AcpAgentCapabilities = {
    protocolVersion,
    agentName,
    ...(agentVersion ? { agentVersion } : {}),
    supportsList: hasV2SessionBaseline || hasMarker(sessionCaps.list),
    supportsLoad: protocolVersion === 1 && (hasMarker(caps.loadSession) || hasMarker(caps.load_session) || hasMarker(sessionCaps.load)),
    supportsResume: hasV2SessionBaseline || hasMarker(sessionCaps.resume),
    supportsFork: hasMarker(sessionCaps.fork),
    supportsClose: hasV2SessionBaseline || hasMarker(sessionCaps.close),
    supportsDelete: hasMarker(sessionCaps.delete),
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

export function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return []
  const out: AcpConfigOption[] = []
  for (const item of raw) {
    if (!isRec(item)) continue
    const id = str(item.configId) ?? str(item.id)
    if (!id) continue
    const name = str(item.name) ?? id
    const category = str(item.category)
    const type = str(item.type) ?? 'select'
    const currentValue = str(item.currentValue)
    const rawOptions = Array.isArray(item.options) ? item.options : []
    const options: AcpConfigOptionChoice[] = []
    for (const opt of rawOptions) {
      if (!isRec(opt)) continue
      const value = str(opt.value) ?? str(opt.id)
      if (!value) continue
      const optName = str(opt.name) ?? value
      const desc = str(opt.description)
      options.push({
        value,
        name: optName,
        ...(desc ? { description: desc } : {}),
      })
    }
    out.push({
      id,
      name,
      ...(category ? { category } : {}),
      type,
      ...(currentValue ? { currentValue } : {}),
      options,
    })
  }
  return out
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
    const rawState = str(p.state)
    const state: QuotaPoolState | undefined =
      rawState === 'available' || rawState === 'exhausted' || rawState === 'unavailable'
        ? rawState
        : rawState
          ? 'unavailable'
          : undefined
    const rawMeters = Array.isArray(p.meters) ? p.meters : []
    const meters: QuotaMeter[] = []
    for (const m of rawMeters) {
      if (!isRec(m)) continue
      const meterId = str(m.meterId) ?? str(m.id)
      if (!meterId) continue
      const rawStatus = str(m.status)
      const status: QuotaMeterStatus | undefined =
        rawStatus === 'ok' || rawStatus === 'warning' || rawStatus === 'exceeded'
          ? rawStatus
          : undefined
      meters.push({
        meterId,
        ...(str(m.label) ? { label: str(m.label) } : {}),
        ...(num(m.usedPercent) !== undefined ? { usedPercent: num(m.usedPercent) } : {}),
        ...(num(m.used) !== undefined ? { used: num(m.used) } : {}),
        ...(num(m.limit) !== undefined ? { limit: num(m.limit) } : {}),
        ...(num(m.remaining) !== undefined ? { remaining: num(m.remaining) } : {}),
        ...(str(m.unit) ? { unit: str(m.unit) } : {}),
        ...(str(m.window) ? { window: str(m.window) } : {}),
        ...(str(m.resetsAt) ? { resetsAt: str(m.resetsAt) } : {}),
        ...(status ? { status } : {}),
      })
    }
    pools.push({
      poolId,
      ...(str(p.label) ? { label: str(p.label) } : {}),
      ...(str(p.description) ? { description: str(p.description) } : {}),
      ...(str(p.url) ? { url: str(p.url) } : {}),
      ...(state ? { state } : {}),
      meters,
    })
  }

  return { source, capturedAtMs: nowMs, pools }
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

export function extractTurnUsage(raw: unknown): AcpUsageSnapshot | undefined {
  if (!isRec(raw)) return undefined
  const direct = isRec(raw.usage) ? raw.usage : undefined
  const meta = isRec(raw._meta) ? raw._meta : undefined
  const agyMeta = meta && isRec(meta.antigravity) ? meta.antigravity : undefined
  const turnUsage = agyMeta && isRec(agyMeta.turnUsage) ? agyMeta.turnUsage : undefined
  const src = turnUsage ?? direct
  if (!src) return undefined

  const inputTokens = num(src.inputTokens) ?? num(src.input_tokens) ?? num(src.promptTokens)
  const outputTokens = num(src.outputTokens) ?? num(src.output_tokens) ?? num(src.completionTokens)
  const cachedReadTokens = num(src.cachedReadTokens) ?? num(src.cached_read_tokens) ?? num(src.cachedTokens)
  const cachedWriteTokens = num(src.cachedWriteTokens) ?? num(src.cached_write_tokens)
  const thoughtTokens = num(src.thoughtTokens) ?? num(src.thought_tokens)
  const totalTokens = num(src.totalTokens) ?? num(src.total_tokens)
  const contextUsedTokens = num(src.used) ?? num(src.contextUsedTokens)
  const contextWindowTokens = num(src.size) ?? num(src.contextWindowTokens)
  const costObj = isRec(src.cost) ? src.cost : undefined
  const costUsd = num(src.costUsd) ?? (costObj ? num(costObj.amount) : undefined)

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined &&
    contextUsedTokens === undefined &&
    contextWindowTokens === undefined &&
    costUsd === undefined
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
    ...(costUsd !== undefined ? { costUsd } : {}),
  }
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
  const kind = str(rawUpdate.sessionUpdate) ?? 'unknown'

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
      const tool: AcpToolCallSnapshot = {
        toolCallId,
        ...(str(rawUpdate.name) ? { name: str(rawUpdate.name) } : {}),
        ...(str(rawUpdate.title) ? { title: str(rawUpdate.title) } : {}),
        ...(str(rawUpdate.kind) ? { kind: str(rawUpdate.kind) } : {}),
        ...(str(rawUpdate.status) ? { status: str(rawUpdate.status) } : {}),
        ...(rawUpdate.rawInput !== undefined ? { rawInput: rawUpdate.rawInput } : {}),
        ...(rawUpdate.rawOutput !== undefined ? { rawOutput: rawUpdate.rawOutput } : {}),
        ...(Array.isArray(rawUpdate.content) ? { content: rawUpdate.content } : {}),
        ...(Array.isArray(rawUpdate.locations) ? { locations: rawUpdate.locations } : {}),
      }
      return [{ kind: 'tool_call', sessionId, tool }]
    }

    case 'config_option_update':
      return [{ kind: 'config_options', sessionId, options: normalizeConfigOptions(rawUpdate.configOptions) }]

    case 'available_commands_update':
      return [{ kind: 'available_commands', sessionId, commands: normalizeSlashCommands(rawUpdate.availableCommands) }]

    case 'usage_update': {
      const costObj = isRec(rawUpdate.cost) ? rawUpdate.cost : undefined
      const turnUsage = extractTurnUsage(rawUpdate)
      const usage: AcpUsageSnapshot = {
        ...turnUsage,
        ...(num(rawUpdate.used) !== undefined ? { contextUsedTokens: num(rawUpdate.used) } : {}),
        ...(num(rawUpdate.size) !== undefined ? { contextWindowTokens: num(rawUpdate.size) } : {}),
        ...(costObj && num(costObj.amount) !== undefined ? { costUsd: num(costObj.amount) } : {}),
      }
      return [{ kind: 'usage', sessionId, usage }]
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
      const error =
        rawErr && typeof rawErr.code === 'number' && typeof rawErr.message === 'string'
          ? { code: rawErr.code, message: rawErr.message, ...(rawErr.data !== undefined ? { data: rawErr.data } : {}) }
          : undefined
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
    case 'plan_update':
      return [{ kind: 'plan', sessionId, entries: Array.isArray(rawUpdate.entries) ? rawUpdate.entries : [] }]

    case 'subagent_update':
      return [
        {
          kind: 'subagent',
          sessionId,
          ...(str(rawUpdate.childSessionId) ?? str(rawUpdate.sessionId)
            ? { childSessionId: str(rawUpdate.childSessionId) ?? str(rawUpdate.sessionId) }
            : {}),
          payload: rawUpdate,
        },
      ]

    case 'replay_complete':
      return [{ kind: 'replay_complete', sessionId }]

    default:
      return [{ kind: 'raw_unknown', sessionId, updateType: kind, payload: rawUpdate }]
  }
}
