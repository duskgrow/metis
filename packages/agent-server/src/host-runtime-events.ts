import { parseAgentSkillFrontmatter } from '@metis/protocol/skills'
import {
  BUILTIN_KNOWN_MCP_SERVERS,
  MCP_SYNTHETIC_INPUT_KEYS,
  METIS_WORK_MCP_SERVER,
  MUTATION_SLASH_COMMANDS,
  PATCH_LIKE_TOOL_NAMES,
  WRITE_LIKE_TOOL_NAMES,
  buildSubagentToolViewPayload,
  classifyMcpSemanticKind,
  classifyMetisToolKind,
  extractToolBrief,
  extractToolCommand,
  isBareMetisWorkToolName,
  isLazyMcpToolName,
  isMcpPrefixedToolName,
  isMetisAgentsMcpServer,
  isMetisSearchMcpServer,
  isMetisTerminalMcpServer,
  isMetisWorkMcpServer,
  isSubagentDelegationToolName,
  isSubagentManagementToolName,
  isSubagentToolName,
  isValidMetisCapabilityId,
  mapDshPermissionPreset,
  normalizeSubagentMode,
  parseExecutionContextEnvelopes,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseHostSessionConfigOptionType,
  parseHostSessionState,
  parseMcpToolCall,
  parseMetisCommandCategory,
  parseMetisCompactionStatus,
  parseMetisElicitationAction,
  parseMetisJsonObjectLenient,
  parseMetisNoticeSeverity,
  parseMetisPlanEntryPriority,
  parseMetisPlanEntryStatus,
  parseMetisPromptContentParts,
  parseMetisQuestionMode,
  parseMetisSessionArtifactKind,
  parseMetisSessionArtifactSource,
  parseMetisToolViewPayload,
  sanitizeExternalElicitationUrl,
  stripMcpSyntheticInputKeys,
  stripToolNamespace,
  unwrapMetisUserMessageEnvelope,
  type ClassifyMetisToolKindInput,
  type ParsedExecutionContextEnvelope,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
  type HostPermissionMode,
  type HostQuestionAnswerKind,
  type HostQuestionItem,
  type HostQuestionOption,
  type HostQuestionStructuredAnswer,
  type HostSessionConfigChoice,
  type HostSessionConfigOption,
  type HostSessionOrigin,
  type HostSessionState,
  type HostSessionUsageSummary,
  type MetisCommandCategory,
  type MetisMcpSemanticKind,
  type MetisMessageAttachment,
  type MetisPermissionRequestOption,
  type MetisPlanEntry,
  type MetisPlanSnapshot,
  type MetisPromptContentPart,
  type MetisSessionArtifact,
  type MetisSessionEvent,
  type MetisSessionEventBase,
  type MetisToolDiffPreview,
  type MetisToolKind,
  type MetisToolLocation,
  type MetisToolViewPayload,
  type SlashCommandDescriptor,
  type SlashCommandSource,
} from '@metis/protocol'
import {
  normalizeRawQuotaUpdateEvent,
  type NormalizeAcpQuotaEventContext,
} from './quota-mapper.ts'

export { classifyMetisToolKind, type ClassifyMetisToolKindInput }

export interface NormalizeAcpEventsContext extends NormalizeAcpQuotaEventContext {
  readonly driverSessionId?: string
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly hasPriorMessages?: boolean
  readonly knownMcpServers?: readonly string[]
}

export interface AcpEventEnvelope {
  readonly seq: number
  readonly timestamp?: number
  readonly timestampMs?: number
  readonly event: unknown
}

export interface NormalizeDshEventsOptions {
  readonly fallbackNowMs?: () => number
  readonly knownMcpServers?: readonly string[]
}

const EXECUTION_CONTEXT_STAGE_LABELS: Readonly<Record<string, string>> = {
  shaping: '立项',
  ready: '就绪',
  active: '执行',
  review: '验收',
  blocked: '受阻',
  done: '完成',
  superseded: '已替代',
  composted: '已归档',
}

function formatExecutionContextStageLabel(stage: string | undefined): string {
  if (!stage) return ''
  const key = stage.trim().toLowerCase()
  return EXECUTION_CONTEXT_STAGE_LABELS[key] ?? stage.trim()
}

function extractExecutionContextBodyLine(body: string, prefix: string): string | undefined {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith(prefix)) {
      const value = line.slice(prefix.length).trim()
      if (value.length > 0) return value
    }
  }
  return undefined
}

function extractExecutionContextSectionBullet(
  body: string,
  sectionHeader: string,
  bulletPrefix: string,
): string | undefined {
  let inSection = false
  for (const rawLine of body.split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed === sectionHeader) {
      inSection = true
      continue
    }
    if (inSection && /^\[[A-Z0-9_]+\]$/.test(trimmed)) {
      break
    }
    if (inSection && trimmed.startsWith(bulletPrefix)) {
      const rest = trimmed.slice(bulletPrefix.length).trim()
      if (rest.length > 0) return rest
    }
  }
  return undefined
}

function formatExecutionContextSystemNotice(parsed: ParsedExecutionContextEnvelope): {
  readonly label: string
  readonly detail: string
} {
  const stageLabel = formatExecutionContextStageLabel(parsed.to ?? parsed.stage)
  const fromLabel = formatExecutionContextStageLabel(parsed.from)
  switch (parsed.kind) {
    case 'work_transition': {
      const arrow = fromLabel && stageLabel ? `${fromLabel} → ${stageLabel}` : stageLabel || '阶段已更新'
      const handoff = extractExecutionContextBodyLine(parsed.body, 'handoff:')
      const detail = handoff ? `${arrow} · ${handoff.slice(0, 140)}` : arrow
      return { label: '阶段转移', detail }
    }
    case 'review_feedback': {
      const roundText = parsed.round ? ` (${parsed.round})` : ''
      const fbLine = extractExecutionContextBodyLine(parsed.body, 'reviewFeedback')
      const colonIdx = fbLine ? fbLine.indexOf(':') : -1
      const fbSummary = colonIdx >= 0 && fbLine ? fbLine.slice(colonIdx + 1).trim() : undefined
      const detail = fbSummary
        ? `自动返工${roundText} · ${fbSummary.slice(0, 160)}`
        : `自动返工${roundText} · 请根据独立审查意见修复并重新验证`
      return { label: '审查返工', detail }
    }
    case 'missing_outputs_nudge': {
      const missing = extractExecutionContextBodyLine(parsed.body, 'missingOutputs:')
      const detail = missing
        ? `请补齐预期产出：${missing.slice(0, 160)}`
        : '请补齐预期产出后再次提交验收'
      return { label: '产出补齐', detail }
    }
    case 'shaping_contract_nudge': {
      const firstViolation =
        extractExecutionContextSectionBullet(parsed.body, '[SHAPING_VIOLATIONS]', '* ') ??
        extractExecutionContextSectionBullet(parsed.body, '[SHAPING_VIOLATIONS]', '- ')
      const isMermaidRepair =
        parsed.body.includes('Conversational Mermaid syntax check failed') ||
        (firstViolation ? /\bmermaid\b/i.test(firstViolation) : false)
      const detail = firstViolation
        ? isMermaidRepair
          ? `图表语法自愈：${firstViolation.slice(0, 160)}`
          : `立项预检修复：${firstViolation.slice(0, 160)}`
        : isMermaidRepair
          ? '检测到 Mermaid 图表语法问题，正在自动修复后等待确认'
          : '请补齐立项架构图、契约与验收标准后再提交就绪'
      return { label: isMermaidRepair ? '图表自愈' : '立项预检', detail }
    }
    case 'integration_rebase': {
      const conflicts = extractExecutionContextBodyLine(parsed.body, 'conflicts:')
      const detail = conflicts
        ? `隔离分支变基重测 · 冲突文件：${conflicts.slice(0, 140)}`
        : '隔离分支合入冲突，正在隔离环境变基并重跑验证'
      return { label: '合入变基', detail }
    }
    case 'skill_invocation': {
      const skillName = parsed.skill ? `/${parsed.skill}` : '技能'
      return { label: '技能', detail: `✦ 已激活技能 ${skillName}` }
    }
    case 'skills_catalog': {
      return { label: '技能目录', detail: '已同步可用技能目录' }
    }
    case 'in_place_attribution': {
      const undeclared = extractExecutionContextBodyLine(parsed.body, 'undeclaredDirtyPaths:')
      const detail = undeclared
        ? `清理临时文件并确认交付清单 · 待甄别：${undeclared.slice(0, 140)}`
        : '清理临时文件并明确声明本事项交付路径'
      return { label: '归因清理', detail }
    }
    case 'host_restart_recovery': {
      const header = extractExecutionContextBodyLine(parsed.body, 'hostRestartRecovery(')
      const isPlanned = header?.includes('cause=planned_drain') ?? false
      return {
        label: isPlanned ? '重启续跑' : '崩溃自愈',
        detail: isPlanned
          ? `宿主优雅重启后自动续跑${stageLabel ? `（${stageLabel}）` : ''}`
          : `宿主异常重启后自动对账续跑${stageLabel ? `（${stageLabel}）` : ''}`,
      }
    }
    case 'work_delta':
    case 'work_snapshot': {
      const parts = [
        parsed.workId,
        stageLabel || undefined,
        parsed.revision !== undefined ? `v${parsed.revision}` : undefined,
      ].filter((p): p is string => Boolean(p))
      return {
        label: '事项上下文',
        detail: parts.length > 0 ? parts.join(' · ') : '已同步事项执行上下文',
      }
    }
  }
}

function extractAllSystemReminderBlocks(text: string): string[] {
  const blocks: string[] = []
  SYSTEM_REMINDER_RE.lastIndex = 0
  let match: RegExpExecArray | null = SYSTEM_REMINDER_RE.exec(text)
  while (match !== null) {
    const inner = (match[1] ?? '').trim()
    if (inner.length > 0) blocks.push(inner)
    match = SYSTEM_REMINDER_RE.exec(text)
  }
  return blocks
}

const MAX_PREVIEW_CHARS = 500
const MAX_OUTPUT_TAIL_CHARS = 16 * 1024
const MAX_TOOL_VIEW_READ_CHARS = 12 * 1024
const MAX_TOOL_VIEW_EDIT_CHARS = 16 * 1024
const MAX_TOOL_VIEW_EXECUTE_CHARS = 16 * 1024
const MAX_TOOL_VIEW_WEB_MARKDOWN_CHARS = 8 * 1024
const MAX_TOOL_VIEW_MCP_RESULT_CHARS = 8 * 1024
const MAX_TOOL_VIEW_SEARCH_GROUPS = 40
const MAX_TOOL_VIEW_SEARCH_MATCHES = 120
const MAX_TOOL_VIEW_SKILL_DESC_CHARS = 500
const MAX_TOOL_VIEW_MCP_ARGS_KEYS = 20
const MAX_TOOL_LOCATIONS = 8
const MAX_TOOL_DIFF_CHARS = 8_000
const MAX_LCS_MATRIX_CELLS = 40_000
const SYSTEM_REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/gi
const SYSTEM_REMINDER_OPEN_RE = /<system-reminder>/i
const METIS_CHILD_NOTIFICATION_BLOCK_RE =
  /<METIS_CHILD_NOTIFICATION\s+count="\d+"(?:\s+mode="piggyback")?>([\s\S]*?)<\/METIS_CHILD_NOTIFICATION>/gi
const METIS_CHILD_NOTIFICATION_STRICT_ENVELOPE_RE =
  /^\s*<METIS_CHILD_NOTIFICATION\s+count="\d+"(?:\s+mode="piggyback")?>[\s\S]*<\/METIS_CHILD_NOTIFICATION>\s*$/i
const UUID_PREFIXED_TOOL_CALL_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i
const DELEGATED_CHILD_ID_TEXT_RE =
  /(?:conversation[_-]?id|child[_-]?session[_-]?id|subagent[_-]?session[_-]?id|session[_-]?id)["'\s:=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|acp-[^\s"'`},]+)/i

const EFFORT_OPTION_IDS: ReadonlySet<string> = new Set([
  'thought_level',
  'reasoning_effort',
  'thinking_level',
  'effort',
  'variant',
])

const MODE_OPTION_IDS: ReadonlySet<string> = new Set([
  'mode',
  'permission_mode',
  'approval_mode',
])

const MODEL_OPTION_IDS: ReadonlySet<string> = new Set(['model'])

function normalizeUsageSummary(raw: unknown): HostSessionUsageSummary | undefined {
  if (!isRecord(raw)) return undefined
  const contextUsedTokens =
    finiteNumber(raw.contextUsedTokens) ?? finiteNumber(raw.contextUsed)
  const contextWindowTokens =
    finiteNumber(raw.contextWindowTokens) ?? finiteNumber(raw.contextWindow)
  const inputTokens = finiteNumber(raw.inputTokens) ?? finiteNumber(raw.uncachedInputTokens)
  const outputTokens = finiteNumber(raw.outputTokens)
  const cacheReadTokens = finiteNumber(raw.cacheReadTokens) ?? finiteNumber(raw.cachedReadTokens)
  const cacheWriteTokens = finiteNumber(raw.cacheWriteTokens) ?? finiteNumber(raw.cachedWriteTokens)
  let cacheHitPct = finiteNumber(raw.cacheHitPct)
  if (
    cacheHitPct === undefined &&
    (cacheReadTokens !== undefined || cacheWriteTokens !== undefined)
  ) {
    const totalIn = (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
    cacheHitPct = totalIn > 0 ? Math.round(((cacheReadTokens ?? 0) / totalIn) * 100) : 0
  }
  const thoughtTokens = finiteNumber(raw.thoughtTokens) ?? finiteNumber(raw.reasoningTokens)
  const totalTokens = finiteNumber(raw.totalTokens)
  const rawCurrency = optStr(raw.costCurrency)
  const costCurrency = rawCurrency ? rawCurrency.toUpperCase() : undefined
  const rawCostUsd = finiteNumber(raw.costUsd)
  const costUsd =
    rawCostUsd !== undefined &&
    rawCostUsd >= 0 &&
    (costCurrency === undefined || costCurrency === 'USD')
      ? rawCostUsd
      : undefined
  const systemTokens = finiteNumber(raw.systemTokens)
  const toolsTokens = finiteNumber(raw.toolsTokens)
  const messageTokens = finiteNumber(raw.messageTokens)

  if (
    contextUsedTokens === undefined &&
    contextWindowTokens === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    cacheHitPct === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined &&
    costUsd === undefined &&
    costCurrency === undefined &&
    systemTokens === undefined &&
    toolsTokens === undefined &&
    messageTokens === undefined
  ) {
    return undefined
  }

  return {
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costCurrency !== undefined ? { costCurrency } : {}),
    ...(systemTokens !== undefined ? { systemTokens } : {}),
    ...(toolsTokens !== undefined ? { toolsTokens } : {}),
    ...(messageTokens !== undefined ? { messageTokens } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function sanitizeNoticeActionUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  const check = sanitizeExternalElicitationUrl(value)
  return check.safe && check.url ? check.url : undefined
}

function toNonNegativeSeq(value: unknown, fallback: number): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return fallback
    const numeric = Number(trimmed)
    return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : fallback
  }
  return fallback
}

function truncatePreview(text: string): string {
  if (text.length <= MAX_PREVIEW_CHARS) return text
  return `${text.slice(0, MAX_PREVIEW_CHARS - 1)}…`
}

function stringifyPreview(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? truncatePreview(trimmed) : undefined
  }
  if (Array.isArray(value)) {
    const textParts: string[] = []
    for (const item of value) {
      if (typeof item === 'string') {
        textParts.push(item)
      } else if (isRecord(item)) {
        if (typeof item.text === 'string') {
          textParts.push(item.text)
        } else if (isRecord(item.content) && typeof item.content.text === 'string') {
          textParts.push(item.content.text)
        }
      }
    }
    if (textParts.length > 0) {
      return truncatePreview(textParts.join('\n').trim())
    }
  }
  try {
    const serialized = JSON.stringify(value)
    if (!serialized || serialized === '{}' || serialized === '[]') return undefined
    return truncatePreview(serialized)
  } catch {
    return truncatePreview(String(value))
  }
}

function mapToolStatus(raw: unknown): 'running' | 'done' | 'error' {
  if (typeof raw !== 'string') return 'running'
  switch (raw.trim().toLowerCase()) {
    case 'completed':
    case 'done':
    case 'success':
    case 'succeeded':
      return 'done'
    case 'failed':
    case 'error':
    case 'cancelled':
    case 'canceled':
    case 'aborted':
      return 'error'
    default:
      return 'running'
  }
}

export function mapAcpTrackedStateToHostState(
  rawState: string | undefined,
  archived?: boolean,
): HostSessionState {
  if (archived) return 'archived'
  switch (rawState?.trim().toLowerCase()) {
    case 'running':
      return 'running'
    case 'requires_action':
    case 'waiting_permission':
    case 'approval':
      return 'approval'
    case 'waiting_elicitation':
    case 'question':
      return 'question'
    case 'archived':
      return 'archived'
    case 'error':
      return 'error'
    default:
      return 'idle'
  }
}

function stripLeadingSlash(name: string): string {
  return name.trim().replace(/^\/+/, '')
}

/** Classify a slash command name into a canonical `MetisCommandCategory`. */
export function classifyMetisCommandCategory(name: string): MetisCommandCategory {
  const normalized = stripLeadingSlash(name).toLowerCase()
  return MUTATION_SLASH_COMMANDS.has(normalized) ? 'mutation' : 'query'
}

function truncateBoundedText(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return `${text.slice(0, maxChars - 1)}…`
}

function extractDelegatedChildIdFromOutput(
  value: unknown,
  ownDriverSessionId: string | undefined,
): string | undefined {
  const isDistinct = (candidate: string | undefined): string | undefined => {
    if (!candidate) return undefined
    const trimmed = candidate.trim()
    if (!trimmed) return undefined
    if (ownDriverSessionId && trimmed.toLowerCase() === ownDriverSessionId.toLowerCase()) {
      return undefined
    }
    return trimmed
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        const fromJson = extractDelegatedChildIdFromOutput(parsed, ownDriverSessionId)
        if (fromJson) return fromJson
      } catch {
        // Fall through to regex extraction.
      }
    }
    const match = DELEGATED_CHILD_ID_TEXT_RE.exec(trimmed)
    return isDistinct(match?.[1])
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractDelegatedChildIdFromOutput(item, ownDriverSessionId)
      if (found) return found
    }
    return undefined
  }
  if (isRecord(value)) {
    for (const key of [
      'conversationId',
      'conversation_id',
      'childSessionId',
      'child_session_id',
      'subagentSessionId',
      'subagent_session_id',
      'sessionId',
      'session_id',
    ] as const) {
      const candidate = isDistinct(optStr(value[key]))
      if (candidate) return candidate
    }
    if (typeof value.text === 'string') {
      const fromText = extractDelegatedChildIdFromOutput(value.text, ownDriverSessionId)
      if (fromText) return fromText
    }
    if (value.content !== undefined) {
      const fromContent = extractDelegatedChildIdFromOutput(value.content, ownDriverSessionId)
      if (fromContent) return fromContent
    }
    if (value.output !== undefined) {
      const fromOutput = extractDelegatedChildIdFromOutput(value.output, ownDriverSessionId)
      if (fromOutput) return fromOutput
    }
  }
  return undefined
}

function extractMcpToolCallMeta(
  tool?: Record<string, unknown>,
  ev?: Record<string, unknown>,
): {
  readonly explicitServer?: string
  readonly explicitTool?: string
  readonly meta?: Readonly<Record<string, unknown>>
} {
  const rawMeta =
    tool && isRecord(tool._meta)
      ? tool._meta
      : ev && isRecord(ev._meta)
        ? ev._meta
        : tool && isRecord(tool.meta)
          ? tool.meta
          : ev && isRecord(ev.meta)
            ? ev.meta
            : undefined
  const flatMeta = rawMeta && !isRecord(rawMeta.mcp) ? rawMeta : undefined
  const explicitServer =
    (tool ? (optStr(tool.mcpServer) ?? optStr(tool.serverName)) : undefined) ??
    (ev ? (optStr(ev.mcpServer) ?? optStr(ev.serverName)) : undefined) ??
    (flatMeta ? (optStr(flatMeta.mcpServer) ?? optStr(flatMeta.serverName)) : undefined)
  const explicitTool =
    (tool ? optStr(tool.mcpTool) : undefined) ??
    (ev ? optStr(ev.mcpTool) : undefined) ??
    (flatMeta ? optStr(flatMeta.mcpTool) : undefined)
  return {
    ...(explicitServer ? { explicitServer } : {}),
    ...(explicitTool ? { explicitTool } : {}),
    ...(rawMeta ? { meta: rawMeta } : {}),
  }
}

function parseStructuredToolInput(rawInput: unknown): Record<string, unknown> | undefined {
  if (isRecord(rawInput)) return rawInput
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (isRecord(parsed)) return parsed
      } catch {
        // Not valid JSON object input; treat as plain text.
      }
    }
  }
  return undefined
}

function isEmptyPlainRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0
}

function nonEmptyPlainRecord(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return value && Object.keys(value).length > 0 ? value : undefined
}

function resolveNormalizedToolInputs(params: {
  readonly rawInput: unknown
  readonly structuredInput: Record<string, unknown> | undefined
  readonly parsedMcp: ReturnType<typeof parseMcpToolCall>
  readonly isMcp?: boolean
  readonly isLazyCall: boolean
  readonly priorRawInput?: unknown
  readonly priorStructuredInput?: Record<string, unknown>
}): {
  readonly currentRawInput: unknown
  readonly currentStructuredInput: Record<string, unknown> | undefined
  readonly effectiveRawInput: unknown
  readonly effectiveStructuredInput: Record<string, unknown> | undefined
  readonly briefStructuredInput: Record<string, unknown> | undefined
} {
  const {
    rawInput,
    structuredInput,
    parsedMcp,
    isLazyCall,
    priorRawInput,
    priorStructuredInput,
  } = params
  const isMcp = params.isMcp ?? parsedMcp.isMcp

  const strippedEager =
    !isLazyCall && isMcp ? stripMcpSyntheticInputKeys(structuredInput) : undefined

  const currentStructuredInput = isLazyCall
    ? parsedMcp.unwrappedInput
    : isMcp
      ? strippedEager
      : structuredInput

  const currentRawInput = isLazyCall
    ? parsedMcp.unwrappedInput
    : isMcp
      ? (strippedEager ?? rawInput)
      : rawInput

  const effectiveStructuredInput = isLazyCall
    ? (nonEmptyPlainRecord(parsedMcp.unwrappedInput) ??
      priorStructuredInput ??
      parsedMcp.unwrappedInput)
    : isMcp
      ? (nonEmptyPlainRecord(strippedEager) ?? priorStructuredInput ?? strippedEager)
      : (structuredInput ?? priorStructuredInput)

  const effectiveRawInput = isLazyCall
    ? (nonEmptyPlainRecord(parsedMcp.unwrappedInput) ??
      priorRawInput ??
      parsedMcp.unwrappedInput)
    : isMcp
      ? (nonEmptyPlainRecord(strippedEager) ??
        (currentRawInput !== undefined && !isEmptyPlainRecord(currentRawInput)
          ? currentRawInput
          : undefined) ??
        priorRawInput ??
        currentRawInput)
      : (rawInput !== undefined ? rawInput : priorRawInput)

  const briefStructuredInput =
    structuredInput &&
    effectiveStructuredInput &&
    structuredInput !== effectiveStructuredInput
      ? { ...effectiveStructuredInput, ...structuredInput }
      : (structuredInput ?? effectiveStructuredInput)

  return {
    currentRawInput,
    currentStructuredInput,
    effectiveRawInput,
    effectiveStructuredInput,
    briefStructuredInput,
  }
}

function hasAnySyntheticMcpKey(record: Readonly<Record<string, unknown>>): boolean {
  for (const key of MCP_SYNTHETIC_INPUT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return true
  }
  return false
}

function sanitizeEmittedMcpRawInput(
  rawInput: unknown,
  structuredInput: Record<string, unknown> | undefined,
  isMcp: boolean,
  isLazyCall: boolean,
): unknown {
  if (!isMcp || rawInput === undefined) return rawInput
  if (isLazyCall) {
    const sanitizeLazyEnvelope = (
      envelope: Readonly<Record<string, unknown>>,
    ): { readonly record: Record<string, unknown>; readonly changed: boolean } => {
      let changed = hasAnySyntheticMcpKey(envelope)
      const strippedOuter = stripMcpSyntheticInputKeys(envelope) ?? {}
      for (const key of ['Arguments', 'arguments', 'args', 'input'] as const) {
        const nested = strippedOuter[key]
        if (isRecord(nested)) {
          if (hasAnySyntheticMcpKey(nested)) changed = true
          strippedOuter[key] = stripMcpSyntheticInputKeys(nested)
        } else if (typeof nested === 'string') {
          const parsedNested = parseStructuredToolInput(nested)
          if (parsedNested && hasAnySyntheticMcpKey(parsedNested)) {
            const strippedNested = stripMcpSyntheticInputKeys(parsedNested)
            if (strippedNested) {
              strippedOuter[key] = JSON.stringify(strippedNested)
              changed = true
            }
          }
        }
      }
      return { record: strippedOuter, changed }
    }
    if (isRecord(rawInput)) {
      return sanitizeLazyEnvelope(rawInput).record
    }
    if (typeof rawInput === 'string') {
      const parsedOuter = parseStructuredToolInput(rawInput)
      if (parsedOuter) {
        const { record, changed } = sanitizeLazyEnvelope(parsedOuter)
        return changed ? JSON.stringify(record) : rawInput
      }
    }
    return rawInput
  }
  if (isRecord(rawInput)) {
    return stripMcpSyntheticInputKeys(rawInput)
  }
  if (typeof rawInput === 'string' && structuredInput && hasAnySyntheticMcpKey(structuredInput)) {
    const stripped = stripMcpSyntheticInputKeys(structuredInput)
    return stripped ? JSON.stringify(stripped) : rawInput
  }
  return rawInput
}

function sanitizeMcpInputPreview(
  preview: string | undefined,
  isMcp: boolean,
): string | undefined {
  if (!isMcp || !preview) return preview
  const parsed = parseStructuredToolInput(preview)
  if (!parsed || !hasAnySyntheticMcpKey(parsed)) return preview
  return stringifyPreview(stripMcpSyntheticInputKeys(parsed))
}

function positiveLineNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const floored = Math.floor(value)
  return floored >= 0 ? floored : undefined
}

function normalizeLocationPath(raw: Record<string, unknown>): string | undefined {
  const direct =
    optStr(raw.path) ??
    optStr(raw.filePath) ??
    optStr(raw.file_path) ??
    optStr(raw.target_file) ??
    optStr(raw.targetFile) ??
    optStr(raw.TargetFile) ??
    optStr(raw.AbsolutePath) ??
    optStr(raw.Path)
  if (direct) return direct
  const uri = optStr(raw.uri)
  if (uri && uri.toLowerCase().startsWith('file://')) {
    try {
      const parsed = new URL(uri)
      const pathname = decodeURIComponent(parsed.pathname)
      return pathname.length > 0 ? pathname : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractPatchFilePaths(patchText: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const lines = patchText.split(/\r?\n/)
  for (const line of lines) {
    let candidate: string | undefined
    const applyPatchMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/.exec(line)
    if (applyPatchMatch) {
      candidate = applyPatchMatch[1]?.trim()
    } else if (line.startsWith('+++ ')) {
      const rest = line.slice(4).split('\t')[0]?.trim()
      if (rest && rest !== '/dev/null') {
        candidate = rest.startsWith('b/') ? rest.slice(2) : rest
      }
    }
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate)
      paths.push(candidate)
    }
  }
  return paths
}

function extractToolLocations(
  rawLocations: unknown,
  rawContent: unknown,
  rawInput: unknown,
  structuredInput: Record<string, unknown> | undefined,
): MetisToolLocation[] {
  const out: MetisToolLocation[] = []
  const seenExact = new Set<string>()
  const seenPaths = new Set<string>()

  const pushLoc = (path: string | undefined, line?: number, endLine?: number): void => {
    if (!path || out.length >= MAX_TOOL_LOCATIONS) return
    const normalizedEndLine =
      endLine !== undefined && (line === undefined || endLine >= line) ? endLine : undefined
    const key = `${path}\0${line ?? ''}\0${normalizedEndLine ?? ''}`
    if (seenExact.has(key)) return
    if (line === undefined && normalizedEndLine === undefined && seenPaths.has(path)) return
    seenExact.add(key)
    seenPaths.add(path)
    out.push({
      path,
      ...(line !== undefined ? { line } : {}),
      ...(normalizedEndLine !== undefined ? { endLine: normalizedEndLine } : {}),
    })
  }

  if (Array.isArray(rawLocations)) {
    for (const item of rawLocations) {
      if (typeof item === 'string') {
        pushLoc(optStr(item))
      } else if (isRecord(item)) {
        const path = normalizeLocationPath(item)
        const line = positiveLineNumber(item.line ?? item.startLine ?? item.start_line)
        const endLine = positiveLineNumber(item.endLine ?? item.end_line)
        pushLoc(path, line, endLine)
      }
    }
  }

  if (Array.isArray(rawContent)) {
    for (const item of rawContent) {
      if (!isRecord(item)) continue
      const inner = item.type === 'content' && isRecord(item.content) ? item.content : item
      if (inner.type === 'diff') {
        pushLoc(normalizeLocationPath(inner))
      }
    }
  }

  if (structuredInput) {
    const primaryPath =
      optStr(structuredInput.path) ??
      optStr(structuredInput.file_path) ??
      optStr(structuredInput.filePath) ??
      optStr(structuredInput.target_file) ??
      optStr(structuredInput.targetFile) ??
      optStr(structuredInput.TargetFile) ??
      optStr(structuredInput.AbsolutePath) ??
      optStr(structuredInput.Path) ??
      optStr(structuredInput.filename) ??
      optStr(structuredInput.file)
    if (primaryPath) {
      const line = positiveLineNumber(
        structuredInput.line ??
          structuredInput.start_line ??
          structuredInput.startLine ??
          structuredInput.StartLine,
      )
      const endLine = positiveLineNumber(
        structuredInput.end_line ?? structuredInput.endLine ?? structuredInput.EndLine,
      )
      pushLoc(primaryPath, line, endLine)
    }

    for (const key of ['source_path', 'old_path', 'from', 'destination_path', 'new_path', 'to'] as const) {
      pushLoc(optStr(structuredInput[key]))
    }

    for (const listKey of ['paths', 'files', 'file_paths', 'filePaths', 'targets', 'SearchPaths'] as const) {
      const list = structuredInput[listKey]
      if (!Array.isArray(list)) continue
      for (const entry of list) {
        if (typeof entry === 'string') {
          pushLoc(optStr(entry))
        } else if (isRecord(entry)) {
          const p = normalizeLocationPath(entry)
          const l = positiveLineNumber(entry.line ?? entry.startLine ?? entry.start_line)
          const el = positiveLineNumber(entry.endLine ?? entry.end_line)
          pushLoc(p, l, el)
        }
      }
    }

    for (const patchKey of ['patch', 'diff', 'unified', 'input'] as const) {
      const candidate = structuredInput[patchKey]
      if (typeof candidate === 'string' && (candidate.includes('*** ') || candidate.includes('+++ '))) {
        for (const p of extractPatchFilePaths(candidate)) {
          pushLoc(p)
        }
      }
    }
  } else if (
    typeof rawInput === 'string' &&
    (rawInput.includes('*** ') || rawInput.includes('+++ '))
  ) {
    for (const p of extractPatchFilePaths(rawInput)) {
      pushLoc(p)
    }
  }

  return out
}

function splitTextLines(text: string): string[] {
  if (text.length === 0) return []
  const parts = text.split(/\r?\n/)
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop()
  }
  return parts
}

function countBeforeAfterDiffLines(
  before: string,
  after: string,
): { readonly added: number; readonly removed: number } {
  const aLines = splitTextLines(before)
  const bLines = splitTextLines(after)
  let start = 0
  const minLen = Math.min(aLines.length, bLines.length)
  while (start < minLen && aLines[start] === bLines[start]) {
    start += 1
  }
  let aEnd = aLines.length - 1
  let bEnd = bLines.length - 1
  while (aEnd >= start && bEnd >= start && aLines[aEnd] === bLines[bEnd]) {
    aEnd -= 1
    bEnd -= 1
  }
  const m = aEnd - start + 1
  const n = bEnd - start + 1
  if (m <= 0) return { added: Math.max(0, n), removed: 0 }
  if (n <= 0) return { added: 0, removed: Math.max(0, m) }

  let unchanged = 0
  if (m * n <= MAX_LCS_MATRIX_CELLS) {
    let prev = new Uint32Array(n + 1)
    let curr = new Uint32Array(n + 1)
    for (let i = 0; i < m; i += 1) {
      const aLine = aLines[start + i]
      for (let j = 0; j < n; j += 1) {
        if (aLine === bLines[start + j]) {
          curr[j + 1] = prev[j]! + 1
        } else {
          const up = prev[j + 1]!
          const left = curr[j]!
          curr[j + 1] = up >= left ? up : left
        }
      }
      const swap = prev
      prev = curr
      curr = swap
      curr.fill(0)
    }
    unchanged = prev[n]!
  } else {
    const counts = new Map<string, number>()
    for (let i = 0; i < m; i += 1) {
      const line = aLines[start + i]!
      counts.set(line, (counts.get(line) ?? 0) + 1)
    }
    for (let j = 0; j < n; j += 1) {
      const line = bLines[start + j]!
      const remaining = counts.get(line) ?? 0
      if (remaining > 0) {
        unchanged += 1
        counts.set(line, remaining - 1)
      }
    }
  }

  return {
    added: n - unchanged,
    removed: m - unchanged,
  }
}

function countUnifiedDiffLines(unified: string): { readonly added: number; readonly removed: number } {
  let added = 0
  let removed = 0
  const lines = unified.split(/\r?\n/)
  for (const line of lines) {
    if (
      line.startsWith('+++ ') ||
      line.startsWith('--- ') ||
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('@@ ') ||
      line.startsWith('*** ')
    ) {
      continue
    }
    if (line.startsWith('+') && line !== '+++') {
      added += 1
    } else if (line.startsWith('-') && line !== '---') {
      removed += 1
    }
  }
  return { added, removed }
}

function boundBeforeAfterPreview(
  before: string | undefined,
  after: string | undefined,
  maxChars = MAX_TOOL_DIFF_CHARS,
): { readonly before?: string; readonly after?: string; readonly truncated: boolean } {
  if (before !== undefined && after !== undefined) {
    if (before.length + after.length <= maxChars) {
      return { before, after, truncated: false }
    }
    const half = Math.floor(maxChars / 2)
    let beforeBudget = half
    let afterBudget = maxChars - half
    if (before.length < beforeBudget) {
      afterBudget += beforeBudget - before.length
      beforeBudget = before.length
    } else if (after.length < afterBudget) {
      beforeBudget += afterBudget - after.length
      afterBudget = after.length
    }
    return {
      before: truncateBoundedText(before, beforeBudget),
      after: truncateBoundedText(after, afterBudget),
      truncated: true,
    }
  }
  if (before !== undefined) {
    return {
      before: truncateBoundedText(before, maxChars),
      truncated: before.length > maxChars,
    }
  }
  if (after !== undefined) {
    return {
      after: truncateBoundedText(after, maxChars),
      truncated: after.length > maxChars,
    }
  }
  return { truncated: false }
}

function firstStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string') return val
  }
  return undefined
}

const UNIFIED_HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/m

function extractUnifiedStartLines(unified: string): {
  readonly oldStartLine?: number
  readonly newStartLine?: number
} {
  const match = UNIFIED_HUNK_HEADER_RE.exec(unified)
  if (!match) return {}
  const oldStartLine = Number.parseInt(match[1]!, 10)
  const newStartLine = Number.parseInt(match[2]!, 10)
  return {
    ...(Number.isFinite(oldStartLine) && oldStartLine >= 0 ? { oldStartLine } : {}),
    ...(Number.isFinite(newStartLine) && newStartLine >= 0 ? { newStartLine } : {}),
  }
}

interface ExtractedToolDiffResult {
  readonly preview: MetisToolDiffPreview
  readonly oldStartLine?: number
  readonly newStartLine?: number
  readonly truncated: boolean
}

function buildDiffResultFromRecord(
  rec: Record<string, unknown>,
  fallbackPath?: string,
  maxChars = MAX_TOOL_DIFF_CHARS,
): ExtractedToolDiffResult | undefined {
  const path = normalizeLocationPath(rec) ?? fallbackPath
  const unifiedRaw = firstStringField(rec, ['unified', 'diff', 'patch'])
  const beforeRaw = firstStringField(rec, [
    'before',
    'oldText',
    'old_text',
    'old_string',
    'oldString',
    'old_str',
    'TargetContent',
    'Target',
  ])
  const afterRaw = firstStringField(rec, [
    'after',
    'newText',
    'new_text',
    'new_string',
    'newString',
    'new_str',
    'ReplacementContent',
    'Replacement',
  ])
  const explicitAdded = finiteNumber(rec.added)
  const explicitRemoved = finiteNumber(rec.removed)
  const recOldStart = positiveLineNumber(
    rec.oldStartLine ?? rec.old_start_line ?? rec.StartLine ?? rec.startLine ?? rec.start_line ?? rec.line,
  )
  const recNewStart = positiveLineNumber(
    rec.newStartLine ?? rec.new_start_line ?? rec.StartLine ?? rec.startLine ?? rec.start_line ?? rec.line,
  )

  if (unifiedRaw !== undefined && unifiedRaw.trim().length > 0) {
    const counts =
      explicitAdded !== undefined && explicitRemoved !== undefined
        ? { added: explicitAdded, removed: explicitRemoved }
        : countUnifiedDiffLines(unifiedRaw)
    const resolvedPath = path ?? extractPatchFilePaths(unifiedRaw)[0]
    const hunkLines = extractUnifiedStartLines(unifiedRaw)
    const oldStartLine = recOldStart ?? hunkLines.oldStartLine
    const newStartLine = recNewStart ?? hunkLines.newStartLine
    return {
      preview: {
        ...(resolvedPath ? { path: resolvedPath } : {}),
        unified: truncateBoundedText(unifiedRaw, maxChars),
        added: explicitAdded ?? counts.added,
        removed: explicitRemoved ?? counts.removed,
      },
      ...(oldStartLine !== undefined ? { oldStartLine } : {}),
      ...(newStartLine !== undefined ? { newStartLine } : {}),
      truncated: unifiedRaw.length > maxChars,
    }
  }

  if (beforeRaw !== undefined || afterRaw !== undefined) {
    const counts =
      explicitAdded !== undefined && explicitRemoved !== undefined
        ? { added: explicitAdded, removed: explicitRemoved }
        : countBeforeAfterDiffLines(beforeRaw ?? '', afterRaw ?? '')
    const bounded = boundBeforeAfterPreview(beforeRaw, afterRaw, maxChars)
    return {
      preview: {
        ...(path ? { path } : {}),
        ...(bounded.before !== undefined ? { before: bounded.before } : {}),
        ...(bounded.after !== undefined ? { after: bounded.after } : {}),
        added: explicitAdded ?? counts.added,
        removed: explicitRemoved ?? counts.removed,
      },
      ...(recOldStart !== undefined ? { oldStartLine: recOldStart } : {}),
      ...(recNewStart !== undefined ? { newStartLine: recNewStart } : {}),
      truncated: bounded.truncated,
    }
  }

  return undefined
}

interface ExtractToolDiffInput {
  readonly explicitDiff?: unknown
  readonly content?: unknown
  readonly rawInput?: unknown
  readonly structuredInput?: Record<string, unknown>
  readonly name?: string
  readonly toolKind: MetisToolKind
  readonly mcpTool?: string
  readonly mcpSemanticKind?: MetisMcpSemanticKind
  readonly fallbackPath?: string
  readonly maxChars?: number
}

function extractToolDiffResult(options: ExtractToolDiffInput): ExtractedToolDiffResult | undefined {
  const {
    explicitDiff,
    content,
    rawInput,
    structuredInput,
    name,
    toolKind,
    mcpTool,
    mcpSemanticKind,
    fallbackPath,
    maxChars = MAX_TOOL_DIFF_CHARS,
  } = options

  // 1. Explicit diff object or unified diff string on event/tool/meta
  if (typeof explicitDiff === 'string' && explicitDiff.trim().length > 0) {
    const counts = countUnifiedDiffLines(explicitDiff)
    const path = fallbackPath ?? extractPatchFilePaths(explicitDiff)[0]
    const hunkLines = extractUnifiedStartLines(explicitDiff)
    return {
      preview: {
        ...(path ? { path } : {}),
        unified: truncateBoundedText(explicitDiff, maxChars),
        added: counts.added,
        removed: counts.removed,
      },
      ...hunkLines,
      truncated: explicitDiff.length > maxChars,
    }
  }
  if (isRecord(explicitDiff)) {
    const built = buildDiffResultFromRecord(explicitDiff, fallbackPath, maxChars)
    if (built) return built
  }

  // 2. ACP tool.content[] diff blocks
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!isRecord(item)) continue
      const inner = item.type === 'content' && isRecord(item.content) ? item.content : item
      if (inner.type === 'diff') {
        const built = buildDiffResultFromRecord(inner, fallbackPath, maxChars)
        if (built) return built
      }
    }
  }

  // 3. Edit / patch / write structured inputs (DSH & ACP)
  const effectiveKind = mcpSemanticKind ?? toolKind
  const effectiveBaseName = mcpTool
    ? stripToolNamespace(mcpTool).toLowerCase()
    : name
      ? stripToolNamespace(name).toLowerCase()
      : undefined
  const isPatchTool = effectiveBaseName !== undefined && PATCH_LIKE_TOOL_NAMES.has(effectiveBaseName)
  const isWriteTool = effectiveBaseName !== undefined && WRITE_LIKE_TOOL_NAMES.has(effectiveBaseName)
  const isEditLike = effectiveKind === 'edit' || isPatchTool || isWriteTool

  if (!isEditLike) return undefined

  if (
    !structuredInput &&
    typeof rawInput === 'string' &&
    (isPatchTool || rawInput.includes('*** Begin Patch') || rawInput.includes('@@ '))
  ) {
    const trimmed = rawInput.trim()
    if (trimmed.length > 0) {
      const counts = countUnifiedDiffLines(rawInput)
      const path = fallbackPath ?? extractPatchFilePaths(rawInput)[0]
      const hunkLines = extractUnifiedStartLines(rawInput)
      return {
        preview: {
          ...(path ? { path } : {}),
          unified: truncateBoundedText(rawInput, maxChars),
          added: counts.added,
          removed: counts.removed,
        },
        ...hunkLines,
        truncated: rawInput.length > maxChars,
      }
    }
  }

  if (!structuredInput) return undefined

  const inputPath = normalizeLocationPath(structuredInput) ?? fallbackPath

  // 3a. Unified / apply_patch text field inside input object
  const patchField =
    firstStringField(structuredInput, ['unified', 'diff', 'patch']) ??
    (isPatchTool ? firstStringField(structuredInput, ['input']) : undefined)
  if (patchField !== undefined && patchField.trim().length > 0) {
    const counts = countUnifiedDiffLines(patchField)
    const path = inputPath ?? extractPatchFilePaths(patchField)[0]
    const hunkLines = extractUnifiedStartLines(patchField)
    return {
      preview: {
        ...(path ? { path } : {}),
        unified: truncateBoundedText(patchField, maxChars),
        added: counts.added,
        removed: counts.removed,
      },
      ...hunkLines,
      truncated: patchField.length > maxChars,
    }
  }

  // 3b. Direct before/after replacement fields (edit, str_replace_editor, replace_file_content)
  const directEdit = buildDiffResultFromRecord(structuredInput, inputPath, maxChars)
  if (directEdit) return directEdit

  // 3c. Multi-chunk edits arrays (Edits, edits, ReplacementChunks)
  const rawChunks =
    Array.isArray(structuredInput.Edits)
      ? structuredInput.Edits
      : Array.isArray(structuredInput.edits)
        ? structuredInput.edits
        : Array.isArray(structuredInput.ReplacementChunks)
          ? structuredInput.ReplacementChunks
          : undefined
  if (rawChunks && rawChunks.length > 0) {
    const beforeParts: string[] = []
    const afterParts: string[] = []
    let totalAdded = 0
    let totalRemoved = 0
    let foundChunk = false
    let firstStartLine: number | undefined
    for (const chunk of rawChunks) {
      if (!isRecord(chunk)) continue
      const b = firstStringField(chunk, [
        'Target',
        'TargetContent',
        'old_string',
        'oldString',
        'old_str',
        'oldText',
        'before',
      ])
      const a = firstStringField(chunk, [
        'Replacement',
        'ReplacementContent',
        'new_string',
        'newString',
        'new_str',
        'newText',
        'after',
      ])
      if (b === undefined && a === undefined) continue
      foundChunk = true
      if (firstStartLine === undefined) {
        firstStartLine = positiveLineNumber(
          chunk.StartLine ?? chunk.startLine ?? chunk.start_line ?? chunk.line,
        )
      }
      const counts = countBeforeAfterDiffLines(b ?? '', a ?? '')
      totalAdded += counts.added
      totalRemoved += counts.removed
      if (b !== undefined) beforeParts.push(b)
      if (a !== undefined) afterParts.push(a)
    }
    if (foundChunk) {
      const combinedBefore = beforeParts.length > 0 ? beforeParts.join('\n') : undefined
      const combinedAfter = afterParts.length > 0 ? afterParts.join('\n') : undefined
      const bounded = boundBeforeAfterPreview(combinedBefore, combinedAfter, maxChars)
      return {
        preview: {
          ...(inputPath ? { path: inputPath } : {}),
          ...(bounded.before !== undefined ? { before: bounded.before } : {}),
          ...(bounded.after !== undefined ? { after: bounded.after } : {}),
          added: totalAdded,
          removed: totalRemoved,
        },
        ...(firstStartLine !== undefined
          ? { oldStartLine: firstStartLine, newStartLine: firstStartLine }
          : {}),
        truncated: bounded.truncated,
      }
    }
  }

  // 3d. Whole-file write / create inputs
  const isCreateMode =
    isWriteTool ||
    optStr(structuredInput.command)?.toLowerCase() === 'create'
  if (isCreateMode) {
    const contentText = firstStringField(structuredInput, [
      'content',
      'Content',
      'CodeContent',
      'file_text',
      'text',
    ])
    if (contentText !== undefined) {
      const added = splitTextLines(contentText).length
      return {
        preview: {
          ...(inputPath ? { path: inputPath } : {}),
          after: truncateBoundedText(contentText, maxChars),
          added,
          removed: 0,
        },
        oldStartLine: 1,
        newStartLine: 1,
        truncated: contentText.length > maxChars,
      }
    }
  }

  return undefined
}

function extractToolDiffPreview(
  options: Omit<ExtractToolDiffInput, 'maxChars'>,
): MetisToolDiffPreview | undefined {
  return extractToolDiffResult(options)?.preview
}

// ---------------------------------------------------------------------------
// Full Output Extraction & Structured Tool View Payload Builders
// ---------------------------------------------------------------------------

const FILE_EXT_LANGUAGE_MAP: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  py: 'python',
  rs: 'rust',
  go: 'go',
  md: 'markdown',
  mdx: 'markdown',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'fish',
  ps1: 'powershell',
  sql: 'sql',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  cs: 'csharp',
  vue: 'vue',
  svelte: 'svelte',
  graphql: 'graphql',
  gql: 'graphql',
  proto: 'protobuf',
  ini: 'ini',
  env: 'dotenv',
}

function inferLanguageFromPath(path: string): string | undefined {
  const trimmed = path.trim()
  if (!trimmed) return undefined
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed
  const lowerBase = base.toLowerCase()
  if (lowerBase === 'dockerfile' || lowerBase.startsWith('dockerfile.')) return 'dockerfile'
  if (lowerBase === 'makefile' || lowerBase === 'gnumakefile') return 'makefile'
  const dotIdx = lowerBase.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === lowerBase.length - 1) return undefined
  const ext = lowerBase.slice(dotIdx + 1)
  return FILE_EXT_LANGUAGE_MAP[ext]
}

function stripNulBytes(text: string): string {
  return text.includes('\u0000') ? text.replace(/\u0000/g, '') : text
}

function boundHeadWithFlag(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const cleaned = stripNulBytes(text)
  if (cleaned.length <= maxChars) return { text: cleaned, truncated: false }
  return { text: cleaned.slice(0, maxChars), truncated: true }
}

function boundTailWithFlag(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const cleaned = stripNulBytes(text)
  if (cleaned.length <= maxChars) return { text: cleaned, truncated: false }
  return { text: cleaned.slice(cleaned.length - maxChars), truncated: true }
}

/**
 * Extract full un-truncated output text (preserving ANSI SGR sequences and indentation)
 * from raw ACP/DSH tool output fields prior to 500-char preview truncation.
 */
function extractFullOutputText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    const cleaned = stripNulBytes(value)
    return cleaned.length > 0 ? cleaned : undefined
  }
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      if (typeof item === 'string') {
        if (item.length > 0) parts.push(item)
      } else if (isRecord(item)) {
        if (item.type === 'session' || item.type === 'terminal') continue
        if (typeof item.text === 'string' && item.text.length > 0) {
          parts.push(item.text)
        } else if (isRecord(item.content) && typeof item.content.text === 'string' && item.content.text.length > 0) {
          parts.push(item.content.text)
        }
      }
    }
    if (parts.length > 0) {
      return stripNulBytes(parts.join('\n'))
    }
    return undefined
  }
  if (isRecord(value)) {
    if (typeof value.combined === 'string' && value.combined.length > 0) {
      return stripNulBytes(value.combined)
    }
    if (typeof value.stdout === 'string' || typeof value.stderr === 'string') {
      const stdout = typeof value.stdout === 'string' ? value.stdout : ''
      const stderr = typeof value.stderr === 'string' ? value.stderr : ''
      const joined =
        stdout.length > 0 && stderr.length > 0
          ? `${stdout}${stdout.endsWith('\n') ? '' : '\n'}${stderr}`
          : stdout || stderr
      if (joined.length > 0) return stripNulBytes(joined)
    }
    const direct = firstStringField(value, ['text', 'content', 'output', 'markdown', 'body', 'result'])
    if (direct !== undefined && direct.length > 0) {
      return stripNulBytes(direct)
    }
    if (Array.isArray(value.content)) {
      const fromBlocks = extractFullOutputText(value.content)
      if (fromBlocks !== undefined && fromBlocks.length > 0) {
        return fromBlocks
      }
    }
    try {
      const serialized = JSON.stringify(value)
      if (serialized && serialized !== '{}') return stripNulBytes(serialized)
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractOutputTail(options: {
  readonly explicitOutputTail?: unknown
  readonly fullOutputText?: string
  readonly streaming?: boolean
}): string | undefined {
  if (typeof options.explicitOutputTail === 'string' && options.explicitOutputTail.length > 0) {
    return boundTailWithFlag(options.explicitOutputTail, MAX_OUTPUT_TAIL_CHARS).text
  }
  const full = options.fullOutputText
  if (full === undefined || full.length === 0) return undefined
  if (full.length <= MAX_PREVIEW_CHARS && options.streaming !== true) {
    return undefined
  }
  return boundTailWithFlag(full, MAX_OUTPUT_TAIL_CHARS).text
}

const READ_HEADER_LINE_RE = /^Showing lines (\d+)-(\d+) of (\d+)\s*$/i
const NUMBERED_LINE_RE = /^\s*(\d+)(?:→|: |\t|\| |:$)(.*)$/

function parseReadFileContent(rawText: string): {
  readonly content: string
  readonly startLine?: number
  readonly endLine?: number
  readonly totalLines?: number
} {
  let working = rawText
  let headerStart: number | undefined
  let headerEnd: number | undefined
  let totalLines: number | undefined

  const firstNewline = working.indexOf('\n')
  const firstLine = firstNewline >= 0 ? working.slice(0, firstNewline).replace(/\r$/, '') : working
  const headerMatch = READ_HEADER_LINE_RE.exec(firstLine)
  if (headerMatch) {
    headerStart = Number.parseInt(headerMatch[1]!, 10)
    headerEnd = Number.parseInt(headerMatch[2]!, 10)
    totalLines = Number.parseInt(headerMatch[3]!, 10)
    working = firstNewline >= 0 ? working.slice(firstNewline + 1) : ''
  }

  const lines = working.split(/\r?\n/)
  const hasTrailingEmpty = lines.length > 1 && lines[lines.length - 1] === ''
  const inspectLines = hasTrailingEmpty ? lines.slice(0, -1) : lines

  let matchedCount = 0
  let nonEmptyCount = 0
  let firstNum: number | undefined
  let prevNum: number | undefined
  let monotonicCount = 0
  const stripped: string[] = []

  for (const line of inspectLines) {
    if (line.length === 0) {
      stripped.push('')
      continue
    }
    nonEmptyCount += 1
    const match = NUMBERED_LINE_RE.exec(line)
    if (match) {
      const n = Number.parseInt(match[1]!, 10)
      if (Number.isFinite(n) && n >= 1) {
        matchedCount += 1
        if (firstNum === undefined) firstNum = n
        if (prevNum !== undefined && n === prevNum + 1) {
          monotonicCount += 1
        }
        prevNum = n
        stripped.push(match[2] ?? '')
        continue
      }
    }
    stripped.push(line)
  }

  const isNumbered =
    nonEmptyCount > 0 &&
    ((nonEmptyCount === 1 && matchedCount === 1 && /^\s*\d+(?:→|: |\t)/.test(inspectLines[0] ?? '')) ||
      (matchedCount >= 2 &&
        matchedCount / nonEmptyCount >= 0.8 &&
        monotonicCount >= matchedCount - 2))

  if (isNumbered) {
    return {
      content: stripped.join('\n'),
      ...(headerStart !== undefined ? { startLine: headerStart } : firstNum !== undefined ? { startLine: firstNum } : {}),
      ...(headerEnd !== undefined ? { endLine: headerEnd } : prevNum !== undefined ? { endLine: prevNum } : {}),
      ...(totalLines !== undefined ? { totalLines } : {}),
    }
  }

  return {
    content: working,
    ...(headerStart !== undefined ? { startLine: headerStart } : {}),
    ...(headerEnd !== undefined ? { endLine: headerEnd } : {}),
    ...(totalLines !== undefined ? { totalLines } : {}),
  }
}

const GREP_LINE_RE = /^((?:[A-Za-z]:[\\/])?[^:\r\n]+):(\d+)(?::\d+)?:\s?(.*)$/
const HEADING_LINE_NUM_RE = /^(\d+)[:-](.*)$/
const FILE_PATH_LIKE_RE = /^(?:[A-Za-z]:[\\/]|[./~]|[^\s:]+[\\/][^\s:]+|[^\s:]+\.[A-Za-z0-9]{1,12})$/

function parseSearchViewResults(
  rawOutput: unknown,
  fullOutputText: string | undefined,
): {
  readonly groups: readonly {
    readonly path: string
    readonly matches: readonly { readonly line?: number; readonly text: string }[]
  }[]
  readonly totalMatches: number
  readonly totalFiles: number
  readonly truncated: boolean
  readonly query?: string
  readonly scope?: string
} {
  const byFile = new Map<string, Array<{ readonly line?: number; readonly text: string }>>()
  let totalMatches = 0
  let structuredTotalMatches: number | undefined
  let structuredQuery: string | undefined
  let structuredScope: string | undefined
  let structuredTruncated = false

  const addFileOnly = (path: string): void => {
    const cleaned = path.trim()
    if (!cleaned) return
    if (!byFile.has(cleaned)) {
      byFile.set(cleaned, [])
    }
  }

  const addMatch = (path: string, line: number | undefined, text: string): void => {
    const cleaned = path.trim()
    if (!cleaned) return
    let list = byFile.get(cleaned)
    if (!list) {
      list = []
      byFile.set(cleaned, list)
    }
    list.push({
      ...(line !== undefined && line >= 1 ? { line } : {}),
      text,
    })
    totalMatches += 1
  }

  const ingestStructured = (source: unknown): boolean => {
    let items: unknown[] | undefined
    let recognizedRecord = false
    if (Array.isArray(source)) {
      items = source
    } else if (isRecord(source)) {
      structuredQuery ??= optStr(source.query) ?? optStr(source.pattern)
      structuredScope ??= optStr(source.scope) ?? optStr(source.path)
      if (source.truncated === true) {
        structuredTruncated = true
      }
      const reportedTotal = finiteNumber(source.totalMatches ?? source.total_matches)
      if (reportedTotal !== undefined && reportedTotal >= 0) {
        structuredTotalMatches = Math.floor(reportedTotal)
      }
      for (const key of ['groups', 'matches', 'results', 'hits', 'items', 'entries', 'files'] as const) {
        if (Array.isArray(source[key])) {
          items = source[key] as unknown[]
          recognizedRecord = true
          break
        }
      }
    }
    if (!items) return false
    if (items.length === 0) return recognizedRecord
    let parsedAny = recognizedRecord
    for (const item of items) {
      if (typeof item === 'string') {
        const trimmed = item.trim()
        if (trimmed.length === 0) continue
        const m = GREP_LINE_RE.exec(trimmed)
        if (m) {
          addMatch(m[1]!, Number.parseInt(m[2]!, 10), m[3] ?? '')
        } else {
          addFileOnly(trimmed)
        }
        parsedAny = true
      } else if (isRecord(item)) {
        const path =
          normalizeLocationPath(item) ??
          optStr(item.file) ??
          optStr(item.filename)
        if (!path) continue
        if (Array.isArray(item.matches)) {
          addFileOnly(path)
          for (const sub of item.matches) {
            if (isRecord(sub)) {
              const line = positiveLineNumber(sub.line ?? sub.lineNumber ?? sub.line_number)
              const text = firstStringField(sub, ['text', 'content', 'match', 'lineText', 'snippet']) ?? ''
              addMatch(path, line, text)
            } else if (typeof sub === 'string') {
              addMatch(path, undefined, sub)
            }
          }
          parsedAny = true
          continue
        }
        const line = positiveLineNumber(item.line ?? item.lineNumber ?? item.line_number)
        const text = firstStringField(item, ['text', 'content', 'match', 'lineText', 'snippet'])
        if (text !== undefined) {
          addMatch(path, line, text)
        } else {
          addFileOnly(path)
        }
        parsedAny = true
      }
    }
    return parsedAny
  }

  let parsedStructured = false
  if (rawOutput !== undefined && typeof rawOutput !== 'string') {
    parsedStructured = ingestStructured(rawOutput)
  }

  if (!parsedStructured && fullOutputText) {
    const trimmed = fullOutputText.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        parsedStructured = ingestStructured(parsed)
      } catch {
        // Fall through to line-based parsing.
      }
    } else {
      const lenient = parseMetisJsonObjectLenient(fullOutputText)
      if (lenient.record) {
        parsedStructured = ingestStructured(lenient.record)
        if (parsedStructured && lenient.truncated) {
          structuredTruncated = true
        }
      }
    }
  }

  if (!parsedStructured && fullOutputText) {
    const lines = fullOutputText.split(/\r?\n/)
    // Pass 1: path:line:text grep/ripgrep lines
    for (const rawLine of lines) {
      const line = rawLine.trimEnd()
      if (!line || line === '--') continue
      const match = GREP_LINE_RE.exec(line)
      if (match) {
        const filePath = match[1]!.trim()
        if (filePath.length > 0 && !filePath.startsWith('http://') && !filePath.startsWith('https://')) {
          addMatch(filePath, Number.parseInt(match[2]!, 10), match[3] ?? '')
        }
      }
    }

    // Pass 2: ripgrep --heading mode (path line followed by lineNum:text)
    if (byFile.size === 0) {
      let currentFile: string | undefined
      for (const rawLine of lines) {
        const line = rawLine.trimEnd()
        if (!line || line === '--') {
          currentFile = undefined
          continue
        }
        const numMatch = currentFile ? HEADING_LINE_NUM_RE.exec(line) : null
        if (numMatch && currentFile) {
          addMatch(currentFile, Number.parseInt(numMatch[1]!, 10), numMatch[2] ?? '')
        } else if (FILE_PATH_LIKE_RE.test(line.trim())) {
          currentFile = line.trim()
        } else {
          currentFile = undefined
        }
      }
    }

    // Pass 3: glob / find_files path-per-line list
    if (byFile.size === 0) {
      const pathCandidates: string[] = []
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line) continue
        if (/^(?:found|total|showing|matched)\s+\d+/i.test(line)) continue
        if (FILE_PATH_LIKE_RE.test(line)) {
          pathCandidates.push(line)
        }
      }
      for (const p of pathCandidates) {
        addFileOnly(p)
      }
    }
  }

  const totalFiles = byFile.size
  const groups: Array<{
    readonly path: string
    readonly matches: readonly { readonly line?: number; readonly text: string }[]
  }> = []
  let emittedMatches = 0
  let truncated = false

  for (const [path, fileMatches] of byFile.entries()) {
    if (groups.length >= MAX_TOOL_VIEW_SEARCH_GROUPS) {
      truncated = true
      break
    }
    const kept: Array<{ readonly line?: number; readonly text: string }> = []
    for (const m of fileMatches) {
      if (emittedMatches >= MAX_TOOL_VIEW_SEARCH_MATCHES) {
        truncated = true
        break
      }
      kept.push(m)
      emittedMatches += 1
    }
    groups.push({ path, matches: kept })
  }

  const effectiveTotalMatches =
    totalMatches > 0 && structuredTotalMatches !== undefined
      ? Math.max(totalMatches, structuredTotalMatches)
      : totalMatches
  const effectiveTotalFiles =
    totalMatches === 0 && structuredTotalMatches !== undefined
      ? Math.max(totalFiles, structuredTotalMatches)
      : totalFiles

  return {
    groups,
    totalMatches: effectiveTotalMatches,
    totalFiles: effectiveTotalFiles,
    truncated: truncated || structuredTruncated,
    ...(structuredQuery ? { query: structuredQuery } : {}),
    ...(structuredScope ? { scope: structuredScope } : {}),
  }
}

function normalizeTodoItemStatus(
  rawStatus: unknown,
  completedFlag?: unknown,
): 'pending' | 'in_progress' | 'completed' | 'cancelled' {
  if (typeof rawStatus === 'string') {
    switch (rawStatus.trim().toLowerCase()) {
      case 'in_progress':
      case 'in-progress':
      case 'inprogress':
      case 'running':
      case 'active':
      case 'doing':
      case 'working':
        return 'in_progress'
      case 'completed':
      case 'done':
      case 'finished':
      case 'complete':
      case 'checked':
        return 'completed'
      case 'cancelled':
      case 'canceled':
      case 'skipped':
      case 'aborted':
      case 'dropped':
      case 'failed':
        return 'cancelled'
      case 'pending':
      default:
        return 'pending'
    }
  }
  if (completedFlag === true) return 'completed'
  return 'pending'
}

function extractTodoItemsFromSource(
  source: unknown,
): Array<{
  readonly id?: string
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  readonly priority?: string
}> | undefined {
  let obj: unknown = source
  if (typeof source === 'string') {
    const trimmed = source.trim()
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        obj = JSON.parse(trimmed) as unknown
      } catch {
        return undefined
      }
    } else {
      return undefined
    }
  }

  let rawList: unknown[] | undefined
  if (Array.isArray(obj)) {
    rawList = obj
  } else if (isRecord(obj)) {
    for (const key of ['todos', 'items', 'steps', 'tasks', 'entries', 'checklist', 'plan'] as const) {
      if (Array.isArray(obj[key])) {
        rawList = obj[key] as unknown[]
        break
      }
    }
    if (!rawList) {
      const singleContent =
        optStr(obj.content) ?? optStr(obj.subject) ?? optStr(obj.title) ?? optStr(obj.text)
      if (singleContent) {
        const id = optStr(obj.id) ?? optStr(obj.taskId) ?? optStr(obj.task_id)
        const priority = optStr(obj.priority)
        return [
          {
            ...(id ? { id } : {}),
            content: singleContent,
            status: normalizeTodoItemStatus(obj.status, obj.completed ?? obj.done),
            ...(priority ? { priority } : {}),
          },
        ]
      }
    }
  }

  if (!rawList) return undefined
  const out: Array<{
    readonly id?: string
    readonly content: string
    readonly status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
    readonly priority?: string
  }> = []
  for (const item of rawList) {
    if (out.length >= 100) break
    if (typeof item === 'string') {
      const text = item.trim()
      if (text) out.push({ content: text, status: 'pending' })
      continue
    }
    if (!isRecord(item)) continue
    const content =
      optStr(item.content) ??
      optStr(item.title) ??
      optStr(item.subject) ??
      optStr(item.text) ??
      optStr(item.task) ??
      optStr(item.description)
    if (!content) continue
    const id = optStr(item.id) ?? optStr(item.taskId) ?? optStr(item.task_id)
    const priority = optStr(item.priority)
    out.push({
      ...(id ? { id } : {}),
      content,
      status: normalizeTodoItemStatus(item.status, item.completed ?? item.done),
      ...(priority ? { priority } : {}),
    })
  }
  return out
}

interface ParsedStructuredAnswer {
  readonly selected: readonly string[]
  readonly custom?: string
  readonly kind?: HostQuestionAnswerKind
  readonly modelText?: string
}

const SEMANTIC_SELECTED_RE = /^\[Selected Options?\]:\s*(.+)$/i
const SEMANTIC_SUPPLEMENT_RE = /^\[Additional User Supplement \/ Constraint\]:\s*(.+)$/i
const SEMANTIC_CUSTOM_ONLY_RE = /^\[Custom Answer\s*[—-]\s*No Preset Option Selected\]:\s*(.+)$/i
const SEMANTIC_SUPPLEMENT_HINT_SUFFIX =
  '（请以所选选项为基础，同时结合并满足用户的补充说明）'
const SEMANTIC_CUSTOM_HINT_SUFFIX =
  '（用户未采纳任何预设选项，请直接按此自定义要求执行）'

function stripKnownSemanticHint(text: string, suffix: string): string {
  const trimmed = text.trim()
  if (trimmed.endsWith(suffix)) {
    return trimmed.slice(0, trimmed.length - suffix.length).trim()
  }
  return trimmed
}

function parseSemanticAnswerText(raw: string): ParsedStructuredAnswer | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const lines = trimmed.split(/\r?\n/u)
  const firstLine = lines[0]?.trim() ?? ''

  const customOnlyMatch = SEMANTIC_CUSTOM_ONLY_RE.exec(firstLine)
  if (customOnlyMatch?.[1]) {
    const rest = [customOnlyMatch[1], ...lines.slice(1)].join('\n')
    const custom = stripKnownSemanticHint(rest, SEMANTIC_CUSTOM_HINT_SUFFIX)
    if (!custom) return undefined
    return {
      selected: [],
      custom,
      kind: 'custom_only',
      modelText: trimmed,
    }
  }

  const selectedMatch = SEMANTIC_SELECTED_RE.exec(firstLine)
  if (selectedMatch?.[1]) {
    const selectedRaw = selectedMatch[1].trim()
    const isPlural = /^\[Selected Options\]:/i.test(firstLine)
    const selected = isPlural
      ? selectedRaw
          .split(/\s*,\s*/u)
          .map((s) => s.trim())
          .filter(Boolean)
      : selectedRaw
        ? [selectedRaw]
        : []
    const secondLine = lines[1]?.trim() ?? ''
    const supplementMatch = SEMANTIC_SUPPLEMENT_RE.exec(secondLine)
    if (supplementMatch?.[1]) {
      const rest = [supplementMatch[1], ...lines.slice(2)].join('\n')
      const custom = stripKnownSemanticHint(rest, SEMANTIC_SUPPLEMENT_HINT_SUFFIX)
      if (selected.length > 0 && custom) {
        return {
          selected,
          custom,
          kind: 'preset_with_supplement',
          modelText: trimmed,
        }
      }
    }
    if (selected.length > 0) {
      return {
        selected,
        kind: 'preset_only',
        modelText: trimmed,
      }
    }
  }
  return undefined
}

function parseAnswerKindField(value: unknown): HostQuestionAnswerKind | undefined {
  if (typeof value !== 'string') return undefined
  const norm = value.trim()
  if (
    norm === 'preset_only' ||
    norm === 'preset_with_supplement' ||
    norm === 'custom_only'
  ) {
    return norm
  }
  return undefined
}

function parseStructuredAnswerValue(value: unknown): ParsedStructuredAnswer | undefined {
  if (typeof value === 'string') {
    return parseSemanticAnswerText(value)
  }
  if (!isRecord(value)) return undefined
  if (value.selected !== undefined || value.custom !== undefined) {
    const selected: string[] = []
    if (Array.isArray(value.selected)) {
      for (const item of value.selected) {
        const text = optStr(item)
        if (text && !selected.includes(text)) selected.push(text)
      }
    } else if (typeof value.selected === 'string') {
      const text = value.selected.trim()
      if (text) selected.push(text)
    }
    const custom = optStr(value.custom)
    const explicitKind = parseAnswerKindField(value.kind ?? value.answerKind)
    const derivedKind: HostQuestionAnswerKind | undefined =
      explicitKind ??
      (selected.length > 0 && custom
        ? 'preset_with_supplement'
        : selected.length > 0
          ? 'preset_only'
          : custom
            ? 'custom_only'
            : undefined)
    if (selected.length === 0 && !custom) return undefined
    const modelText = optStr(value.modelText)
    return {
      selected,
      ...(custom ? { custom } : {}),
      ...(derivedKind ? { kind: derivedKind } : {}),
      ...(modelText ? { modelText } : {}),
    }
  }
  const nestedText =
    optStr(value.modelText) ??
    optStr(value.answer) ??
    optStr(value.response) ??
    optStr(value.value)
  if (nestedText) {
    return parseSemanticAnswerText(nestedText)
  }
  return undefined
}

function extractStructuredQuestionAnswers(
  raw: unknown,
): HostQuestionStructuredAnswer[] | undefined {
  const out: HostQuestionStructuredAnswer[] = []
  const pushStructured = (
    parsed: ParsedStructuredAnswer | undefined,
    questionId?: string,
  ): void => {
    if (!parsed) return
    if (parsed.selected.length === 0 && !parsed.custom) return
    out.push({
      ...(questionId ? { questionId } : {}),
      ...(parsed.kind ? { kind: parsed.kind } : {}),
      selected: parsed.selected,
      ...(parsed.custom ? { custom: parsed.custom } : {}),
      ...(parsed.modelText ? { modelText: parsed.modelText } : {}),
    })
  }

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (isRecord(item)) {
          const qid = optStr(item.questionId) ?? optStr(item.id)
          pushStructured(parseStructuredAnswerValue(item), qid)
        } else if (typeof item === 'string') {
          pushStructured(parseSemanticAnswerText(item))
        }
      }
      return
    }
    if (typeof node === 'string') {
      pushStructured(parseSemanticAnswerText(node))
      return
    }
    if (!isRecord(node)) return
    if (node.answers !== undefined) {
      visit(node.answers)
      if (out.length > 0) return
    }
    if (node.selected !== undefined || node.custom !== undefined) {
      pushStructured(
        parseStructuredAnswerValue(node),
        optStr(node.questionId) ?? optStr(node.id),
      )
      return
    }
    if (typeof node.answer === 'string') {
      pushStructured(
        parseSemanticAnswerText(node.answer),
        optStr(node.questionId) ?? optStr(node.id),
      )
      return
    }
    if (typeof node.summary === 'string') {
      pushStructured(parseSemanticAnswerText(node.summary))
    }
  }

  visit(raw)
  return out.length > 0 ? out : undefined
}

function formatAnswerValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => formatAnswerValue(item))
      .filter((item): item is string => item !== undefined)
    return parts.length > 0 ? parts.join(', ') : undefined
  }
  if (isRecord(value)) {
    const direct =
      formatAnswerValue(value.answer) ??
      formatAnswerValue(value.value) ??
      formatAnswerValue(value.label)
    if (direct) return direct
    const selectedText = formatAnswerValue(value.selected)
    const customText = formatAnswerValue(value.custom)
    if (selectedText && customText) {
      return `${selectedText} · ${customText}`
    }
    return selectedText ?? customText
  }
  return undefined
}

function parseAskUserQuestions(
  structuredInput: Record<string, unknown> | undefined,
  rawOutput: unknown,
  fullOutputText: string | undefined,
): Array<{
  readonly question: string
  readonly options?: readonly string[]
  readonly optionDescriptions?: Readonly<Record<string, string>>
  readonly answer?: string
  readonly selected?: readonly string[]
  readonly custom?: string
  readonly answerKind?: HostQuestionAnswerKind
}> {
  const rawQuestions: Array<{
    readonly id?: string
    readonly question: string
    readonly options?: readonly string[]
    readonly optionDescriptions?: Readonly<Record<string, string>>
  }> = []

  const extractOptions = (
    rawOpts: unknown,
  ): {
    readonly options?: string[]
    readonly optionDescriptions?: Record<string, string>
  } => {
    if (!Array.isArray(rawOpts)) return {}
    const opts: string[] = []
    const descriptions: Record<string, string> = {}
    let descCount = 0
    for (const opt of rawOpts) {
      if (typeof opt === 'string') {
        const s = opt.trim()
        if (s) opts.push(s)
      } else if (isRecord(opt)) {
        const label =
          optStr(opt.label) ?? optStr(opt.name) ?? optStr(opt.value) ?? optStr(opt.text)
        if (!label) continue
        opts.push(label)
        const desc = optStr(opt.description) ?? optStr(opt.detail)
        if (desc && !(label in descriptions)) {
          descriptions[label] = desc
          descCount += 1
        }
      }
    }
    return {
      ...(opts.length > 0 ? { options: opts } : {}),
      ...(descCount > 0 ? { optionDescriptions: descriptions } : {}),
    }
  }

  if (structuredInput) {
    if (Array.isArray(structuredInput.questions)) {
      for (const item of structuredInput.questions) {
        if (typeof item === 'string') {
          const q = item.trim()
          if (q) rawQuestions.push({ question: q })
        } else if (isRecord(item)) {
          const q =
            optStr(item.question) ??
            optStr(item.prompt) ??
            optStr(item.text) ??
            optStr(item.message) ??
            optStr(item.header)
          if (!q) continue
          const id = optStr(item.id) ?? optStr(item.questionId)
          const { options, optionDescriptions } = extractOptions(item.options ?? item.choices)
          rawQuestions.push({
            ...(id ? { id } : {}),
            question: q,
            ...(options ? { options } : {}),
            ...(optionDescriptions ? { optionDescriptions } : {}),
          })
        }
      }
    } else {
      const singleQ =
        optStr(structuredInput.question) ??
        optStr(structuredInput.prompt) ??
        optStr(structuredInput.message) ??
        optStr(structuredInput.text)
      if (singleQ) {
        const id = optStr(structuredInput.id) ?? optStr(structuredInput.questionId)
        const { options, optionDescriptions } = extractOptions(
          structuredInput.options ?? structuredInput.choices,
        )
        rawQuestions.push({
          ...(id ? { id } : {}),
          question: singleQ,
          ...(options ? { options } : {}),
          ...(optionDescriptions ? { optionDescriptions } : {}),
        })
      }
    }
  }

  if (rawQuestions.length === 0) return []

  // Parse answers from rawOutput / fullOutputText
  let parsedOut: unknown = rawOutput
  if (parsedOut === undefined && fullOutputText) {
    const trimmed = fullOutputText.trim()
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        parsedOut = JSON.parse(trimmed) as unknown
      } catch {
        parsedOut = trimmed
      }
    } else {
      parsedOut = trimmed
    }
  } else if (typeof parsedOut === 'string') {
    const trimmed = parsedOut.trim()
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        parsedOut = JSON.parse(trimmed) as unknown
      } catch {
        // Keep string answer.
      }
    }
  }

  const answerById = new Map<string, string>()
  const answerMap = new Map<string, string>()
  const indexedAnswers: Array<string | undefined> = []
  let singleAnswer: string | undefined

  const structuredById = new Map<string, ParsedStructuredAnswer>()
  const structuredMap = new Map<string, ParsedStructuredAnswer>()
  const indexedStructured: Array<ParsedStructuredAnswer | undefined> = []
  let singleStructured: ParsedStructuredAnswer | undefined

  const ingestAnswerContainer = (container: unknown): void => {
    if (Array.isArray(container)) {
      container.forEach((item, idx) => {
        if (isRecord(item)) {
          const explicitVal =
            item.answer ?? item.answers ?? item.value ?? item.response
          const ans = formatAnswerValue(explicitVal !== undefined ? explicitVal : item)
          const structured = parseStructuredAnswerValue(
            item.selected !== undefined || item.custom !== undefined
              ? item
              : explicitVal !== undefined
                ? explicitVal
                : item,
          )
          const itemId = optStr(item.id) ?? optStr(item.questionId)
          const itemQuestion = optStr(item.question)
          if (ans) {
            if (itemId) answerById.set(itemId, ans)
            if (itemQuestion) answerMap.set(itemQuestion, ans)
            if (indexedAnswers[idx] === undefined) indexedAnswers[idx] = ans
          }
          if (structured) {
            if (itemId) structuredById.set(itemId, structured)
            if (itemQuestion) structuredMap.set(itemQuestion, structured)
            if (indexedStructured[idx] === undefined) indexedStructured[idx] = structured
          }
        } else {
          const ans = formatAnswerValue(item)
          if (ans) indexedAnswers[idx] = ans
          const structured = parseStructuredAnswerValue(item)
          if (structured) indexedStructured[idx] = structured
        }
      })
    } else if (isRecord(container)) {
      if (container.answers !== undefined) {
        ingestAnswerContainer(container.answers)
        return
      }
      if (container.responses !== undefined) {
        ingestAnswerContainer(container.responses)
        return
      }
      if (container.selected !== undefined || container.custom !== undefined) {
        const directAns = formatAnswerValue(container)
        const directStructured = parseStructuredAnswerValue(container)
        const itemId = optStr(container.id) ?? optStr(container.questionId)
        if (directAns) {
          if (itemId) answerById.set(itemId, directAns)
          else singleAnswer = directAns
        }
        if (directStructured) {
          if (itemId) structuredById.set(itemId, directStructured)
          else singleStructured = directStructured
        }
        return
      }
      if (container.answer !== undefined) {
        singleAnswer = formatAnswerValue(container.answer)
        singleStructured = parseStructuredAnswerValue(container.answer)
        return
      }
      for (const [key, val] of Object.entries(container)) {
        const ans = formatAnswerValue(val)
        const structured = parseStructuredAnswerValue(val)
        const trimmedKey = key.trim()
        const idx = Number.parseInt(key, 10)
        const isIndex = Number.isFinite(idx) && String(idx) === trimmedKey && idx >= 0
        if (ans) {
          answerMap.set(trimmedKey, ans)
          answerById.set(trimmedKey, ans)
          if (isIndex) indexedAnswers[idx] = ans
        }
        if (structured) {
          structuredMap.set(trimmedKey, structured)
          structuredById.set(trimmedKey, structured)
          if (isIndex) indexedStructured[idx] = structured
        }
      }
    } else {
      singleAnswer = formatAnswerValue(container)
      singleStructured = parseStructuredAnswerValue(container)
    }
  }

  if (parsedOut !== undefined) {
    ingestAnswerContainer(parsedOut)
  }

  return rawQuestions.map((q, idx) => {
    const answer =
      (q.id ? (answerById.get(q.id) ?? answerMap.get(q.id)) : undefined) ??
      answerMap.get(q.question) ??
      indexedAnswers[idx] ??
      (rawQuestions.length === 1 ? singleAnswer : undefined)
    const structured =
      (q.id ? (structuredById.get(q.id) ?? structuredMap.get(q.id)) : undefined) ??
      structuredMap.get(q.question) ??
      indexedStructured[idx] ??
      (rawQuestions.length === 1 ? singleStructured : undefined) ??
      (answer ? parseSemanticAnswerText(answer) : undefined)
    return {
      question: q.question,
      ...(q.options ? { options: q.options } : {}),
      ...(q.optionDescriptions ? { optionDescriptions: q.optionDescriptions } : {}),
      ...(answer ? { answer } : {}),
      ...(structured && structured.selected.length > 0
        ? { selected: structured.selected }
        : {}),
      ...(structured?.custom ? { custom: structured.custom } : {}),
      ...(structured?.kind ? { answerKind: structured.kind } : {}),
    }
  })
}

function sanitizeSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (!parsed.hostname) return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

const MARKDOWN_LINK_RE = /\[([^\]\r\n]+)\]\((https?:\/\/[^\s)]+)\)/g

function parseWebSearchResults(
  rawOutput: unknown,
  fullOutputText: string | undefined,
): Array<{
  readonly title: string
  readonly url: string
  readonly domain?: string
  readonly snippet?: string
}> {
  const results: Array<{
    readonly title: string
    readonly url: string
    readonly domain?: string
    readonly snippet?: string
  }> = []
  const seenUrls = new Set<string>()

  const pushResult = (
    rawUrl: unknown,
    rawTitle?: unknown,
    rawDomain?: unknown,
    rawSnippet?: unknown,
  ): void => {
    if (results.length >= 30) return
    const url = sanitizeSafeHttpUrl(rawUrl)
    if (!url || seenUrls.has(url)) return
    seenUrls.add(url)
    const title = optStr(rawTitle) ?? url
    let domain = optStr(rawDomain)
    if (!domain) {
      try {
        domain = new URL(url).hostname
      } catch {
        domain = undefined
      }
    }
    const snippet = optStr(rawSnippet)
    results.push({
      title,
      url,
      ...(domain ? { domain } : {}),
      ...(snippet ? { snippet } : {}),
    })
  }

  const ingestStructured = (source: unknown): void => {
    let list: unknown[] | undefined
    if (Array.isArray(source)) {
      list = source
    } else if (isRecord(source)) {
      for (const key of ['results', 'items', 'organic', 'links', 'hits', 'sources'] as const) {
        if (Array.isArray(source[key])) {
          list = source[key] as unknown[]
          break
        }
      }
    }
    if (!list) return
    for (const item of list) {
      if (!isRecord(item)) continue
      pushResult(
        item.url ?? item.href ?? item.link,
        item.title ?? item.name,
        item.domain ?? item.host ?? item.source,
        item.snippet ?? item.description ?? item.summary ?? item.content,
      )
    }
  }

  if (rawOutput !== undefined && typeof rawOutput !== 'string') {
    ingestStructured(rawOutput)
  }

  if (results.length === 0 && fullOutputText) {
    const trimmed = fullOutputText.trim()
    if (
      (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
      (trimmed.startsWith('{') && trimmed.endsWith('}'))
    ) {
      try {
        ingestStructured(JSON.parse(trimmed) as unknown)
      } catch {
        // Fall through to markdown link parsing.
      }
    }
  }

  if (results.length === 0 && fullOutputText) {
    const lines = fullOutputText.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      MARKDOWN_LINK_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = MARKDOWN_LINK_RE.exec(line)) !== null) {
        const title = match[1]?.trim()
        const url = match[2]?.trim()
        // Optional trailing snippet on the same line (after ` - ` or `: `) or next indented line
        const afterLink = line.slice(match.index + match[0].length).replace(/^\s*[-—:]\s*/, '').trim()
        const nextLine = lines[i + 1]?.trim() ?? ''
        const snippet =
          afterLink.length > 0
            ? afterLink
            : nextLine.length > 0 && !nextLine.startsWith('-') && !nextLine.startsWith('[') && !nextLine.startsWith('#')
              ? nextLine
              : undefined
        pushResult(url, title, undefined, snippet)
      }
    }
  }

  return results
}

function parseSkillFrontmatter(text: string): {
  readonly name?: string
  readonly description?: string
} {
  const trimmed = text.trimStart()
  if (!trimmed.startsWith('---')) return {}
  const parsed = parseAgentSkillFrontmatter(trimmed, { mode: 'tolerant' })
  return {
    ...(parsed.frontmatter.name ? { name: parsed.frontmatter.name } : {}),
    ...(parsed.frontmatter.description ? { description: parsed.frontmatter.description } : {}),
  }
}

function boundMcpArgs(
  structuredInput: Record<string, unknown> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const cleaned = stripMcpSyntheticInputKeys(structuredInput)
  if (!cleaned) return undefined
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [key, val] of Object.entries(cleaned)) {
    if (count >= MAX_TOOL_VIEW_MCP_ARGS_KEYS) break
    if (
      !key ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype' ||
      MCP_SYNTHETIC_INPUT_KEYS.has(key)
    ) {
      continue
    }
    if (val === undefined) continue
    out[key] = val
    count += 1
  }
  return count > 0 ? out : undefined
}

export interface BuildMetisToolViewPayloadInput {
  readonly name: string
  readonly toolKind: MetisToolKind
  readonly status: 'running' | 'done' | 'error'
  readonly summary?: string
  readonly brief?: string
  readonly rawInput?: unknown
  readonly structuredInput?: Record<string, unknown>
  readonly rawOutput?: unknown
  readonly content?: unknown
  readonly textContent?: string
  readonly fullOutputText?: string
  readonly explicitDiff?: unknown
  readonly locations?: readonly MetisToolLocation[]
  readonly command?: string
  readonly cwd?: string
  readonly exitCode?: number
  readonly truncated?: boolean
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly mcpSemanticKind?: MetisMcpSemanticKind
  readonly delegatedChildSessionId?: string
}

function passesMcpSemanticViewGate(
  payload: MetisToolViewPayload | undefined,
  ctx?: { readonly mcpServer?: string },
): boolean {
  if (!payload) return false
  switch (payload.kind) {
    case 'edit':
      return (
        (typeof payload.unified === 'string' && payload.unified.length > 0) ||
        payload.before !== undefined ||
        payload.after !== undefined
      )
    case 'read':
      return payload.path.trim().length > 0 && payload.content.length > 0
    case 'search':
      return (
        payload.groups.length > 0 ||
        (isMetisSearchMcpServer(ctx?.mcpServer) && Boolean(payload.query || payload.scope))
      )
    case 'delete_move':
      return payload.entries.length > 0
    case 'execute':
      return payload.command.trim().length > 0
    case 'web':
      return (
        (typeof payload.url === 'string' && payload.url.trim().length > 0) ||
        Boolean(payload.results && payload.results.length > 0) ||
        (typeof payload.markdown === 'string' && payload.markdown.trim().length > 0)
      )
    case 'todo':
      return payload.items.length > 0
    case 'ask_user':
      return payload.questions.length > 0
    case 'skill':
      return payload.name.trim().length > 0
    case 'subagent':
      return true
    case 'mcp':
      return false
  }
}

function buildToolViewPayloadForKind(
  input: BuildMetisToolViewPayloadInput,
  effectiveKind: MetisToolKind,
  effectiveName: string,
  isMcpSemanticProjection: boolean,
): MetisToolViewPayload | undefined {
  const {
    status,
    summary,
    rawInput,
    structuredInput,
    rawOutput,
    content,
    textContent,
    explicitDiff,
    locations = [],
    command,
    exitCode,
    mcpServer,
    mcpTool,
    mcpSemanticKind,
  } = input

  const fullOutputText =
    input.fullOutputText ??
    extractFullOutputText(textContent ?? rawOutput ?? content)

  switch (effectiveKind) {
    case 'read': {
      const path =
        locations[0]?.path ??
        (structuredInput ? normalizeLocationPath(structuredInput) : undefined) ??
        (structuredInput ? optStr(structuredInput.filename) ?? optStr(structuredInput.file) : undefined)
      if (!path) return undefined
      // Don't fabricate an empty file view while a read call is still running without output.
      if (fullOutputText === undefined && rawOutput === undefined && textContent === undefined && status === 'running') {
        return undefined
      }
      const rawReadText =
        typeof textContent === 'string'
          ? textContent
          : isRecord(rawOutput) && typeof rawOutput.content === 'string'
            ? rawOutput.content
            : fullOutputText ?? ''
      const parsed = parseReadFileContent(rawReadText)
      const bounded = boundHeadWithFlag(parsed.content, MAX_TOOL_VIEW_READ_CHARS)
      const inputStart =
        locations[0]?.line ??
        (structuredInput
          ? positiveLineNumber(
              structuredInput.startLine ??
                structuredInput.start_line ??
                structuredInput.StartLine ??
                structuredInput.from_line ??
                structuredInput.fromLine ??
                structuredInput.line ??
                structuredInput.offset,
            )
          : undefined)
      const normalizedInputStart = inputStart === 0 ? 1 : inputStart
      const startLine = normalizedInputStart ?? parsed.startLine
      const inputLimit = structuredInput
        ? positiveLineNumber(structuredInput.limit ?? structuredInput.line_count ?? structuredInput.num_lines)
        : undefined
      const rawEnd =
        locations[0]?.endLine ??
        (structuredInput
          ? positiveLineNumber(
              structuredInput.endLine ??
                structuredInput.end_line ??
                structuredInput.EndLine ??
                structuredInput.to_line ??
                structuredInput.toLine,
            )
          : undefined) ??
        parsed.endLine ??
        (startLine !== undefined && inputLimit !== undefined && inputLimit > 0
          ? startLine + inputLimit - 1
          : undefined)
      const endLine =
        rawEnd !== undefined && (startLine === undefined || rawEnd >= startLine)
          ? rawEnd
          : undefined
      const totalLines =
        (isRecord(rawOutput)
          ? positiveLineNumber(rawOutput.totalLines ?? rawOutput.total_lines ?? rawOutput.lineCount)
          : undefined) ?? parsed.totalLines
      const language =
        (isRecord(rawOutput) ? optStr(rawOutput.language) : undefined) ??
        (structuredInput ? optStr(structuredInput.language) : undefined) ??
        inferLanguageFromPath(path)

      return parseMetisToolViewPayload({
        kind: 'read',
        path,
        ...(startLine !== undefined && startLine >= 1 ? { startLine } : {}),
        ...(endLine !== undefined && endLine >= 1 ? { endLine } : {}),
        ...(totalLines !== undefined ? { totalLines } : {}),
        ...(language ? { language } : {}),
        content: bounded.text,
        ...(bounded.truncated || input.truncated ? { truncated: true } : {}),
      })
    }

    case 'search': {
      const parsed = parseSearchViewResults(rawOutput, fullOutputText)
      const query =
        (structuredInput
          ? optStr(structuredInput.query) ??
            optStr(structuredInput.Query) ??
            optStr(structuredInput.pattern) ??
            optStr(structuredInput.Pattern) ??
            optStr(structuredInput.regex) ??
            optStr(structuredInput.search) ??
            optStr(structuredInput.term) ??
            optStr(structuredInput.glob) ??
            optStr(structuredInput.text)
          : undefined) ?? parsed.query
      const scope =
        (structuredInput
          ? optStr(structuredInput.path) ??
            optStr(structuredInput.SearchPath) ??
            optStr(structuredInput.SearchDirectory) ??
            optStr(structuredInput.directory) ??
            optStr(structuredInput.dir) ??
            optStr(structuredInput.cwd) ??
            optStr(structuredInput.root) ??
            optStr(structuredInput.scope) ??
            optStr(structuredInput.include)
          : undefined) ??
        locations[0]?.path ??
        parsed.scope
      if (!query && !scope && parsed.groups.length === 0) return undefined
      return parseMetisToolViewPayload({
        kind: 'search',
        ...(query ? { query } : {}),
        ...(scope ? { scope } : {}),
        totalMatches: parsed.totalMatches,
        totalFiles: parsed.totalFiles,
        groups: parsed.groups,
        ...(parsed.truncated || input.truncated ? { truncated: true } : {}),
      })
    }

    case 'edit': {
      const diffRes = extractToolDiffResult({
        explicitDiff,
        content,
        rawInput,
        structuredInput,
        name: effectiveName,
        toolKind: effectiveKind,
        ...(mcpTool ? { mcpTool } : {}),
        ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
        fallbackPath: locations[0]?.path,
        maxChars: MAX_TOOL_VIEW_EDIT_CHARS,
      })
      if (!diffRes) return undefined
      const oldStartLine = diffRes.oldStartLine ?? locations[0]?.line
      const newStartLine = diffRes.newStartLine ?? locations[0]?.line
      return parseMetisToolViewPayload({
        kind: 'edit',
        ...(diffRes.preview.path ? { path: diffRes.preview.path } : {}),
        ...(oldStartLine !== undefined ? { oldStartLine } : {}),
        ...(newStartLine !== undefined ? { newStartLine } : {}),
        ...(diffRes.preview.added !== undefined ? { added: diffRes.preview.added } : {}),
        ...(diffRes.preview.removed !== undefined ? { removed: diffRes.preview.removed } : {}),
        ...(diffRes.preview.unified !== undefined ? { unified: diffRes.preview.unified } : {}),
        ...(diffRes.preview.before !== undefined ? { before: diffRes.preview.before } : {}),
        ...(diffRes.preview.after !== undefined ? { after: diffRes.preview.after } : {}),
        ...(diffRes.truncated || input.truncated ? { truncated: true } : {}),
      })
    }

    case 'delete':
    case 'move': {
      const operation: 'delete' | 'move' = effectiveKind === 'move' ? 'move' : 'delete'
      const entries: Array<{ readonly path: string; readonly targetPath?: string }> = []
      const seen = new Set<string>()
      const pushEntry = (path: string | undefined, targetPath?: string): void => {
        if (!path || entries.length >= 64) return
        const key = `${path}\0${targetPath ?? ''}`
        if (seen.has(key)) return
        seen.add(key)
        entries.push({
          path,
          ...(targetPath ? { targetPath } : {}),
        })
      }

      if (structuredInput) {
        if (operation === 'move') {
          const src =
            optStr(structuredInput.source_path) ??
            optStr(structuredInput.sourcePath) ??
            optStr(structuredInput.old_path) ??
            optStr(structuredInput.oldPath) ??
            optStr(structuredInput.from) ??
            optStr(structuredInput.source) ??
            optStr(structuredInput.src) ??
            normalizeLocationPath(structuredInput)
          const dst =
            optStr(structuredInput.destination_path) ??
            optStr(structuredInput.destinationPath) ??
            optStr(structuredInput.new_path) ??
            optStr(structuredInput.newPath) ??
            optStr(structuredInput.to) ??
            optStr(structuredInput.destination) ??
            optStr(structuredInput.dest) ??
            optStr(structuredInput.targetPath) ??
            optStr(structuredInput.target_path) ??
            optStr(structuredInput.target)
          if (src) pushEntry(src, dst)
        } else {
          pushEntry(normalizeLocationPath(structuredInput))
        }

        for (const listKey of ['entries', 'moves', 'renames', 'paths', 'files', 'targets'] as const) {
          const rawList = structuredInput[listKey]
          if (!Array.isArray(rawList)) continue
          for (const item of rawList) {
            if (typeof item === 'string') {
              pushEntry(optStr(item))
            } else if (isRecord(item)) {
              const p =
                optStr(item.source_path) ??
                optStr(item.old_path) ??
                optStr(item.from) ??
                optStr(item.source) ??
                normalizeLocationPath(item)
              const t =
                operation === 'move'
                  ? (optStr(item.destination_path) ??
                    optStr(item.new_path) ??
                    optStr(item.to) ??
                    optStr(item.destination) ??
                    optStr(item.targetPath) ??
                    optStr(item.target_path))
                  : undefined
              pushEntry(p, t)
            }
          }
        }
      }

      if (entries.length === 0) {
        if (operation === 'move' && locations.length >= 2) {
          pushEntry(locations[0]!.path, locations[1]!.path)
        } else {
          for (const loc of locations) {
            pushEntry(loc.path)
          }
        }
      }

      if (entries.length === 0) return undefined
      return parseMetisToolViewPayload({
        kind: 'delete_move',
        operation,
        entries,
      })
    }

    case 'execute': {
      let metisTerminalRec: Record<string, unknown> | undefined
      let metisTerminalTruncatedFromEnvelope = false
      const isMetisTerminalShape = (candidate: unknown): candidate is Record<string, unknown> =>
        isRecord(candidate) &&
        (candidate.taskId !== undefined ||
          candidate.task_id !== undefined ||
          candidate.output !== undefined ||
          candidate.outputTail !== undefined ||
          candidate.stdout !== undefined ||
          candidate.stderr !== undefined ||
          candidate.exitCode !== undefined ||
          candidate.exit_code !== undefined)
      if (isMetisTerminalMcpServer(mcpServer)) {
        const parsedFromRaw = parseMetisJsonObjectLenient(rawOutput)
        if (isMetisTerminalShape(parsedFromRaw.record)) {
          metisTerminalRec = parsedFromRaw.record
          metisTerminalTruncatedFromEnvelope = parsedFromRaw.truncated
        } else if (fullOutputText) {
          const parsedFromText = parseMetisJsonObjectLenient(fullOutputText)
          if (isMetisTerminalShape(parsedFromText.record)) {
            metisTerminalRec = parsedFromText.record
            metisTerminalTruncatedFromEnvelope = parsedFromText.truncated
          }
        }
      }

      const isMetisTerminalRunCommand =
        isMetisTerminalMcpServer(mcpServer) && mcpTool?.trim().toLowerCase() === 'run_command'
      const extractedCommand =
        command ??
        extractToolCommand({
          structuredInput,
          toolKind: 'execute',
        }) ??
        (isMetisTerminalRunCommand && metisTerminalRec
          ? optStr(metisTerminalRec.command)
          : undefined)
      const resolvedCommand = isMcpSemanticProjection
        ? extractedCommand
        : (extractedCommand ?? summary ?? effectiveName)
      if (!resolvedCommand) return undefined
      const cwd =
        input.cwd ??
        (structuredInput
          ? optStr(structuredInput.cwd) ??
            optStr(structuredInput.Cwd) ??
            optStr(structuredInput.workdir) ??
            optStr(structuredInput.working_directory) ??
            optStr(structuredInput.workingDirectory) ??
            optStr(structuredInput.dir)
          : undefined) ??
        (metisTerminalRec ? optStr(metisTerminalRec.cwd) : undefined)
      const outputSource = metisTerminalRec ?? (isRecord(rawOutput) ? rawOutput : undefined)
      const resolvedExitCode =
        exitCode ??
        (outputSource
          ? finiteNumber(outputSource.exitCode ?? outputSource.exit_code ?? outputSource.code)
          : undefined)

      let stdout: string | undefined
      let stderr: string | undefined
      let combined: string | undefined
      let wasTruncated =
        input.truncated === true ||
        metisTerminalRec?.truncated === true ||
        metisTerminalTruncatedFromEnvelope

      if (
        outputSource &&
        (typeof outputSource.stdout === 'string' || typeof outputSource.stderr === 'string')
      ) {
        if (typeof outputSource.stdout === 'string' && outputSource.stdout.length > 0) {
          const b = boundTailWithFlag(outputSource.stdout, MAX_TOOL_VIEW_EXECUTE_CHARS)
          stdout = b.text
          if (b.truncated) wasTruncated = true
        }
        if (typeof outputSource.stderr === 'string' && outputSource.stderr.length > 0) {
          const b = boundTailWithFlag(outputSource.stderr, MAX_TOOL_VIEW_EXECUTE_CHARS)
          stderr = b.text
          if (b.truncated) wasTruncated = true
        }
        if (!metisTerminalRec && typeof textContent === 'string' && textContent.length > 0) {
          const b = boundTailWithFlag(textContent, MAX_TOOL_VIEW_EXECUTE_CHARS)
          combined = b.text
          if (b.truncated) wasTruncated = true
        }
      } else if (
        metisTerminalRec &&
        (typeof metisTerminalRec.output === 'string' ||
          typeof metisTerminalRec.outputTail === 'string')
      ) {
        const rawTermText =
          typeof metisTerminalRec.output === 'string'
            ? metisTerminalRec.output
            : (metisTerminalRec.outputTail as string)
        if (rawTermText.length > 0) {
          const b = boundTailWithFlag(rawTermText, MAX_TOOL_VIEW_EXECUTE_CHARS)
          combined = b.text
          if (b.truncated) wasTruncated = true
        }
      } else if (!metisTerminalRec && fullOutputText !== undefined && fullOutputText.length > 0) {
        const b = boundTailWithFlag(fullOutputText, MAX_TOOL_VIEW_EXECUTE_CHARS)
        combined = b.text
        if (b.truncated) wasTruncated = true
      }

      return parseMetisToolViewPayload({
        kind: 'execute',
        command: resolvedCommand,
        ...(input.brief ? { brief: input.brief } : {}),
        ...(cwd ? { cwd } : {}),
        ...(stdout !== undefined ? { stdout } : {}),
        ...(stderr !== undefined ? { stderr } : {}),
        ...(combined !== undefined ? { combined } : {}),
        ...(resolvedExitCode !== undefined ? { exitCode: resolvedExitCode } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      })
    }

    case 'todo': {
      const items =
        extractTodoItemsFromSource(structuredInput) ??
        extractTodoItemsFromSource(rawOutput) ??
        extractTodoItemsFromSource(fullOutputText)
      if (items === undefined) return undefined
      return parseMetisToolViewPayload({
        kind: 'todo',
        items,
      })
    }

    case 'ask_user': {
      const questions = parseAskUserQuestions(structuredInput, rawOutput, fullOutputText)
      if (questions.length === 0) return undefined
      return parseMetisToolViewPayload({
        kind: 'ask_user',
        questions,
      })
    }

    case 'fetch': {
      const baseName = stripToolNamespace(effectiveName).toLowerCase()
      const query = structuredInput
        ? optStr(structuredInput.query) ??
          optStr(structuredInput.Query) ??
          optStr(structuredInput.q) ??
          optStr(structuredInput.search_query)
        : undefined
      const url = sanitizeSafeHttpUrl(
        structuredInput
          ? structuredInput.url ??
              structuredInput.Url ??
              structuredInput.uri ??
              structuredInput.href ??
              structuredInput.link
          : undefined,
      )
      const parsedResults = parseWebSearchResults(rawOutput, fullOutputText)
      const isSearchMode =
        baseName.includes('search') ||
        (query !== undefined && url === undefined) ||
        (parsedResults.length > 0 && url === undefined)
      const mode: 'search' | 'fetch' = isSearchMode ? 'search' : 'fetch'

      let markdown: string | undefined
      let wasTruncated = input.truncated === true
      if (mode === 'fetch' || parsedResults.length === 0) {
        const rawMarkdown =
          isRecord(rawOutput) && typeof rawOutput.markdown === 'string'
            ? rawOutput.markdown
            : fullOutputText
        if (rawMarkdown !== undefined && rawMarkdown.trim().length > 0) {
          const b = boundHeadWithFlag(rawMarkdown, MAX_TOOL_VIEW_WEB_MARKDOWN_CHARS)
          markdown = b.text
          if (b.truncated) wasTruncated = true
        }
      }

      if (!query && !url && parsedResults.length === 0 && markdown === undefined) {
        return undefined
      }

      return parseMetisToolViewPayload({
        kind: 'web',
        mode,
        ...(query ? { query } : {}),
        ...(url ? { url } : {}),
        ...(mode === 'search' && parsedResults.length > 0 ? { results: parsedResults } : {}),
        ...(markdown !== undefined ? { markdown } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      })
    }

    case 'skill': {
      const parsedOutObj = isRecord(rawOutput)
        ? rawOutput
        : fullOutputText
          ? parseMetisJsonObjectLenient(fullOutputText)?.record
          : undefined
      const frontmatter = fullOutputText ? parseSkillFrontmatter(fullOutputText) : {}
      const path =
        (structuredInput
          ? optStr(structuredInput.path) ??
            optStr(structuredInput.skillPath) ??
            optStr(structuredInput.skill_path) ??
            normalizeLocationPath(structuredInput)
          : undefined) ??
        (parsedOutObj ? optStr(parsedOutObj.path) ?? optStr(parsedOutObj.skillPath) : undefined) ??
        locations[0]?.path
      let pathDerivedName: string | undefined
      if (path) {
        const parts = path.split(/[\\/]/).filter(Boolean)
        const last = parts[parts.length - 1]
        if (last && last.toLowerCase() === 'skill.md' && parts.length >= 2) {
          pathDerivedName = parts[parts.length - 2]
        } else if (last) {
          pathDerivedName = last.replace(/\.md$/i, '')
        }
      }
      const explicitSkillName =
        (structuredInput
          ? optStr(structuredInput.name) ??
            optStr(structuredInput.skill) ??
            optStr(structuredInput.skillName) ??
            optStr(structuredInput.skill_name) ??
            optStr(structuredInput.id)
          : undefined) ??
        (parsedOutObj
          ? optStr(parsedOutObj.name) ?? optStr(parsedOutObj.skillName) ?? optStr(parsedOutObj.skill)
          : undefined) ??
        frontmatter.name ??
        pathDerivedName
      const skillName = isMcpSemanticProjection
        ? explicitSkillName
        : (explicitSkillName ?? summary ?? effectiveName)
      if (!skillName) return undefined
      const rawDesc =
        (structuredInput ? optStr(structuredInput.description) : undefined) ??
        (parsedOutObj
          ? optStr(parsedOutObj.description) ?? optStr(parsedOutObj.summary)
          : undefined) ??
        frontmatter.description
      const description = rawDesc
        ? truncateBoundedText(rawDesc, MAX_TOOL_VIEW_SKILL_DESC_CHARS)
        : undefined
      const toolLower = effectiveName ? stripToolNamespace(effectiveName).toLowerCase() : ''
      const script =
        (structuredInput ? optStr(structuredInput.script) ?? optStr(structuredInput.script_path) : undefined) ??
        (parsedOutObj ? optStr(parsedOutObj.script) : undefined)
      const resourcePath =
        (structuredInput
          ? optStr(structuredInput.resource_path) ?? optStr(structuredInput.resourcePath)
          : undefined) ??
        (parsedOutObj ? optStr(parsedOutObj.resourcePath) : undefined)
      const action =
        toolLower === 'skill_run' || script !== undefined
          ? 'run'
          : resourcePath !== undefined || parsedOutObj?.action === 'load_resource'
            ? 'load_resource'
            : 'load'
      const scope = parsedOutObj ? optStr(parsedOutObj.scope) : undefined
      const trustStatus = parsedOutObj ? optStr(parsedOutObj.trustStatus) : undefined
      const resources =
        parsedOutObj && Array.isArray(parsedOutObj.resources)
          ? parsedOutObj.resources.filter((r): r is string => typeof r === 'string')
          : undefined
      const rawArgs =
        (structuredInput && Array.isArray(structuredInput.args) ? structuredInput.args : undefined) ??
        (parsedOutObj && Array.isArray(parsedOutObj.args) ? parsedOutObj.args : undefined)
      const args = rawArgs ? rawArgs.map((a) => String(a)) : undefined
      const exitCode =
        parsedOutObj && typeof parsedOutObj.exitCode === 'number' && Number.isInteger(parsedOutObj.exitCode)
          ? parsedOutObj.exitCode
          : undefined
      const stdout =
        action === 'run'
          ? (parsedOutObj && typeof parsedOutObj.output === 'string'
              ? parsedOutObj.output
              : parsedOutObj && typeof parsedOutObj.stdout === 'string'
                ? parsedOutObj.stdout
                : undefined)
          : undefined
      const stderr =
        action === 'run' && parsedOutObj && typeof parsedOutObj.stderr === 'string'
          ? parsedOutObj.stderr
          : undefined
      const truncated = parsedOutObj?.truncated === true ? true : undefined
      const inlineCommandsExecuted =
        parsedOutObj && typeof parsedOutObj.inlineCommandsExecuted === 'number'
          ? parsedOutObj.inlineCommandsExecuted
          : undefined
      return parseMetisToolViewPayload({
        kind: 'skill',
        name: skillName,
        action,
        ...(path ? { path } : {}),
        ...(description ? { description } : {}),
        ...(scope ? { scope } : {}),
        ...(trustStatus ? { trustStatus } : {}),
        ...(resourcePath ? { resourcePath } : {}),
        ...(resources && resources.length > 0 ? { resources } : {}),
        ...(script ? { script } : {}),
        ...(args && args.length > 0 ? { args } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(stdout !== undefined ? { stdout } : {}),
        ...(stderr !== undefined ? { stderr } : {}),
        ...(truncated ? { truncated: true } : {}),
        ...(inlineCommandsExecuted !== undefined ? { inlineCommandsExecuted } : {}),
      })
    }

    case 'subagent': {
      return buildSubagentToolViewPayload({
        name: effectiveName,
        ...(mcpServer ? { mcpServer } : {}),
        ...(mcpTool ? { mcpTool } : {}),
        status,
        ...(summary ? { summary } : {}),
        ...(input.delegatedChildSessionId
          ? { delegatedChildSessionId: input.delegatedChildSessionId }
          : {}),
        ...(structuredInput ? { structuredInput } : {}),
        ...(rawInput !== undefined ? { rawInput } : {}),
        ...(rawOutput !== undefined ? { rawOutput } : {}),
        ...(fullOutputText !== undefined ? { fullOutputText } : {}),
        ...(input.truncated === true ? { truncated: true } : {}),
      })
    }

    case 'mcp': {
      const resolvedTool = mcpTool ?? stripToolNamespace(effectiveName) ?? effectiveName
      const args = boundMcpArgs(structuredInput)
      let resultText: string | undefined
      let wasTruncated = input.truncated === true
      if (fullOutputText !== undefined && fullOutputText.length > 0) {
        const b = boundHeadWithFlag(fullOutputText, MAX_TOOL_VIEW_MCP_RESULT_CHARS)
        resultText = b.text
        if (b.truncated) wasTruncated = true
      }
      return parseMetisToolViewPayload({
        kind: 'mcp',
        ...(mcpServer ? { server: mcpServer } : {}),
        tool: resolvedTool,
        ...(args ? { args } : {}),
        ...(resultText !== undefined ? { resultText } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      })
    }

    default:
      return undefined
  }
}

/**
 * Build a bounded canonical `MetisToolViewPayload` from full (pre-500-char-truncation)
 * ACP or DSH tool call inputs and outputs.
 */
export function buildMetisToolViewPayload(
  input: BuildMetisToolViewPayloadInput,
): MetisToolViewPayload | undefined {
  if (
    input.toolKind === 'mcp' &&
    input.mcpSemanticKind &&
    !isMetisWorkMcpServer(input.mcpServer)
  ) {
    const semanticPayload = buildToolViewPayloadForKind(
      input,
      input.mcpSemanticKind,
      input.mcpTool ?? input.name,
      true,
    )
    if (passesMcpSemanticViewGate(semanticPayload, { mcpServer: input.mcpServer })) {
      return semanticPayload
    }
  }
  return buildToolViewPayloadForKind(input, input.toolKind, input.name, false)
}

function extractParentToolCallId(
  tool?: Record<string, unknown>,
  ev?: Record<string, unknown>,
): string | undefined {
  const toolMeta = tool && isRecord(tool._meta) ? tool._meta : undefined
  const claudeCodeMeta = toolMeta && isRecord(toolMeta.claudeCode) ? toolMeta.claudeCode : undefined
  return (
    (tool ? optStr(tool.parentToolCallId) : undefined) ??
    (ev ? optStr(ev.parentToolCallId) : undefined) ??
    (claudeCodeMeta ? optStr(claudeCodeMeta.parentToolUseId) : undefined)
  )
}

function resolveAcpChildSessionId(rawId: string, driverId?: string): string {
  if (rawId.startsWith('acp-')) return rawId
  return driverId ? `acp-${driverId}-sub-${rawId}` : rawId
}

function extractUuidPrefixFromCallId(callId: string): string | undefined {
  const match = UUID_PREFIXED_TOOL_CALL_RE.exec(callId)
  return match ? match[1] : undefined
}

function classifySlashCommandSource(
  name: string,
  description: string,
  category?: string,
): SlashCommandSource {
  if (category && category.toLowerCase().includes('skill')) return 'skill'
  if (name.toLowerCase().startsWith('skill:')) return 'skill'
  if (/\bskill\b|技能/i.test(description)) return 'skill'
  return 'engine'
}

function normalizeSlashCommandDescriptors(rawCommands: unknown): SlashCommandDescriptor[] {
  if (!Array.isArray(rawCommands)) return []
  const seen = new Set<string>()
  const out: SlashCommandDescriptor[] = []
  for (const item of rawCommands) {
    if (!isRecord(item)) continue
    const rawName = optStr(item.name)
    if (!rawName) continue
    const name = stripLeadingSlash(rawName)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    const description = typeof item.description === 'string' ? item.description.trim() : ''
    const inputHint =
      optStr(item.inputHint) ??
      (isRecord(item.input) ? optStr(item.input.hint) : undefined)
    const rawSource = optStr(item.source)
    const source: SlashCommandSource =
      rawSource === 'metis' || rawSource === 'engine' || rawSource === 'skill'
        ? rawSource
        : classifySlashCommandSource(name, description, optStr(item.category))
    const rawExecKind = optStr(item.executionKind)
    const executionKind = rawExecKind === 'action' ? 'action' : 'prompt'

    out.push({
      name,
      description,
      source,
      ...(inputHint ? { inputHint } : {}),
      executionKind,
    })
  }
  return out
}

function normalizePermissionOptions(raw: unknown): MetisPermissionRequestOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const options: MetisPermissionRequestOption[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const optionId = optStr(item.optionId) ?? optStr(item.id)
    const label = optStr(item.label) ?? optStr(item.name) ?? optionId
    if (!optionId || !label) continue
    const kind = optStr(item.kind)
    options.push({
      optionId,
      label,
      ...(kind ? { kind } : {}),
    })
  }
  return options.length > 0 ? options : undefined
}

export function toHostSessionConfigOptions(rawOptions: unknown): HostSessionConfigOption[] {
  if (!Array.isArray(rawOptions)) return []
  const seen = new Set<string>()
  const out: HostSessionConfigOption[] = []

  for (const item of rawOptions) {
    if (!isRecord(item)) continue
    const id = optStr(item.id)
    if (!id || seen.has(id)) continue
    seen.add(id)

    const name = optStr(item.name) ?? id
    const description = optStr(item.description)
    const category = optStr(item.category)
    const parsedType = parseHostSessionConfigOptionType(item.type)
    const inferredType =
      parsedType ??
      (typeof item.currentValue === 'boolean' || typeof item.defaultValue === 'boolean'
        ? 'boolean'
        : 'select')

    if (inferredType === 'boolean') {
      const defaultValue = typeof item.defaultValue === 'boolean' ? item.defaultValue : undefined
      const currentValue =
        typeof item.currentValue === 'boolean'
          ? item.currentValue
          : typeof item.value === 'boolean'
            ? item.value
            : (defaultValue ?? false)
      out.push({
        id,
        name,
        ...(description ? { description } : {}),
        ...(category ? { category } : {}),
        type: 'boolean',
        currentValue,
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      })
      continue
    }

    const choices: HostSessionConfigChoice[] = []
    if (Array.isArray(item.options)) {
      const seenValues = new Set<string>()
      for (const rawChoice of item.options) {
        if (!isRecord(rawChoice)) continue
        const value = optStr(rawChoice.value) ?? optStr(rawChoice.id)
        if (!value || seenValues.has(value)) continue
        seenValues.add(value)
        const choiceName = optStr(rawChoice.name) ?? optStr(rawChoice.label) ?? value
        const choiceDesc = optStr(rawChoice.description)
        const choiceGroup = optStr(rawChoice.group)
        choices.push({
          value,
          name: choiceName,
          ...(choiceDesc ? { description: choiceDesc } : {}),
          ...(choiceGroup ? { group: choiceGroup } : {}),
        })
      }
    }

    const defaultValue = optStr(item.defaultValue)
    const currentValue =
      optStr(item.currentValue) ?? optStr(item.value) ?? defaultValue ?? choices[0]?.value ?? ''

    out.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(category ? { category } : {}),
      type: 'select',
      currentValue,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(choices.length > 0 ? { options: choices } : {}),
    })
  }

  return out
}

function normalizePlanEntries(rawEntries: unknown): MetisPlanEntry[] {
  if (!Array.isArray(rawEntries)) return []
  const out: MetisPlanEntry[] = []
  for (const item of rawEntries) {
    if (!isRecord(item)) continue
    const content = optStr(item.content) ?? optStr(item.title) ?? optStr(item.text)
    if (!content) continue
    const id = optStr(item.id)
    const status = parseMetisPlanEntryStatus(item.status) ?? 'pending'
    const priority = parseMetisPlanEntryPriority(item.priority)
    out.push({
      ...(id ? { id } : {}),
      content,
      ...(priority ? { priority } : {}),
      status,
    })
  }
  return out
}

function normalizeSessionArtifactsFromRaw(
  sessionId: string,
  rawArtifacts: unknown,
): MetisSessionArtifact[] {
  if (!Array.isArray(rawArtifacts)) return []
  const out: MetisSessionArtifact[] = []
  for (const item of rawArtifacts) {
    if (!isRecord(item)) continue
    const id = optStr(item.id)
    const name = optStr(item.name)
    const relativePath = optStr(item.relativePath)
    const mimeType = optStr(item.mimeType)
    const revision = optStr(item.revision)
    const kind = parseMetisSessionArtifactKind(item.kind)
    const source = parseMetisSessionArtifactSource(item.source)
    const bytes = finiteNumber(item.bytes)
    const updatedAtMs = finiteNumber(item.updatedAtMs)
    if (
      !id ||
      !name ||
      !relativePath ||
      !mimeType ||
      !revision ||
      !kind ||
      !source ||
      bytes === undefined ||
      bytes < 0 ||
      updatedAtMs === undefined
    ) {
      continue
    }
    const title = optStr(item.title)
    const summary = optStr(item.summary)
    const artifactType = optStr(item.artifactType)
    out.push({
      id,
      sessionId: optStr(item.sessionId) ?? sessionId,
      name,
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      ...(artifactType ? { artifactType } : {}),
      kind,
      relativePath,
      mimeType,
      bytes,
      updatedAtMs,
      revision,
      source,
    })
  }
  return out
}

function extractTitledEnumFromBranches(
  rawBranches: unknown,
): { readonly enum: string[]; readonly enumNames?: string[] } | undefined {
  if (!Array.isArray(rawBranches) || rawBranches.length === 0) return undefined
  const values: string[] = []
  const names: string[] = []
  let hasLabel = false
  for (const branch of rawBranches) {
    if (!isRecord(branch)) return undefined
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
    const label = optStr(branch.title) ?? optStr(branch.description)
    if (label) hasLabel = true
    values.push(val)
    names.push(label ?? val)
  }
  return values.length > 0
    ? { enum: values, ...(hasLabel ? { enumNames: names } : {}) }
    : undefined
}

function normalizeHostQuestionOptions(rawOptions: unknown): HostQuestionOption[] | undefined {
  if (!Array.isArray(rawOptions)) return undefined
  const out: HostQuestionOption[] = []
  for (const opt of rawOptions) {
    if (typeof opt === 'string') {
      const label = opt.trim()
      if (!label) continue
      out.push({ key: String(out.length + 1), label })
    } else if (isRecord(opt)) {
      const label =
        optStr(opt.label) ?? optStr(opt.title) ?? optStr(opt.name) ?? optStr(opt.value)
      if (!label) continue
      const key = optStr(opt.key) ?? String(out.length + 1)
      const detail = optStr(opt.detail) ?? optStr(opt.description)
      const description = optStr(opt.description)
      out.push({
        key,
        label,
        ...(detail ? { detail } : {}),
        ...(description ? { description } : {}),
      })
    }
  }
  return out.length > 0 ? out : undefined
}

function normalizeHostQuestionItems(
  rawQuestions: unknown,
  fallbackId: string,
): HostQuestionItem[] | undefined {
  if (!Array.isArray(rawQuestions)) return undefined
  const out: HostQuestionItem[] = []
  for (const item of rawQuestions) {
    if (typeof item === 'string') {
      const q = item.trim()
      if (!q) continue
      out.push({ id: `${fallbackId}-${out.length + 1}`, question: q })
      continue
    }
    if (!isRecord(item)) continue
    const question =
      optStr(item.question) ??
      optStr(item.prompt) ??
      optStr(item.title) ??
      optStr(item.message) ??
      optStr(item.header)
    if (!question) continue
    const id = optStr(item.id) ?? optStr(item.questionId) ?? `${fallbackId}-${out.length + 1}`
    const header = optStr(item.header)
    const detail = optStr(item.detail) ?? optStr(item.description)
    const options = normalizeHostQuestionOptions(item.options ?? item.choices)
    const multiSelect = Boolean(item.multiSelect ?? item.multi_select)
    const intent = optStr(item.intent)
    out.push({
      id,
      question,
      ...(header ? { header } : {}),
      ...(detail ? { detail } : {}),
      ...(options ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
      ...(intent ? { intent } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function normalizeElicitationFieldSchema(raw: unknown): HostElicitationFieldSchema | undefined {
  if (!isRecord(raw)) return undefined
  const rawType = optStr(raw.type)?.toLowerCase()
  const titledEnum =
    extractTitledEnumFromBranches(raw.oneOf) ?? extractTitledEnumFromBranches(raw.anyOf)
  const type: HostElicitationFieldSchema['type'] =
    rawType === 'string' ||
    rawType === 'number' ||
    rawType === 'integer' ||
    rawType === 'boolean' ||
    rawType === 'array'
      ? rawType
      : isRecord(raw.items)
        ? 'array'
        : 'string'
  const title = optStr(raw.title)
  const description = optStr(raw.description)
  const format = optStr(raw.format)
  const directEnum = Array.isArray(raw.enum)
    ? raw.enum.filter((v): v is string => typeof v === 'string')
    : undefined
  const directEnumNames = Array.isArray(raw.enumNames)
    ? raw.enumNames.filter((v): v is string => typeof v === 'string')
    : undefined
  const enumVals = directEnum && directEnum.length > 0 ? directEnum : titledEnum?.enum
  const enumNames =
    directEnum && directEnum.length > 0
      ? directEnumNames
      : (directEnumNames ?? titledEnum?.enumNames)
  const minLength = finiteNumber(raw.minLength)
  const maxLength = finiteNumber(raw.maxLength)
  const minimum = finiteNumber(raw.minimum)
  const maximum = finiteNumber(raw.maximum)
  let defaultVal: HostElicitationFieldSchema['default']
  if (
    typeof raw.default === 'string' ||
    typeof raw.default === 'number' ||
    typeof raw.default === 'boolean'
  ) {
    defaultVal = raw.default
  } else if (Array.isArray(raw.default)) {
    const arr = raw.default.filter((v): v is string => typeof v === 'string')
    defaultVal = arr
  }
  let items: HostElicitationFieldSchema['items']
  if (isRecord(raw.items)) {
    const directItemEnum = Array.isArray(raw.items.enum)
      ? raw.items.enum.filter((v): v is string => typeof v === 'string')
      : undefined
    const directItemEnumNames = Array.isArray(raw.items.enumNames)
      ? raw.items.enumNames.filter((v): v is string => typeof v === 'string')
      : undefined
    const titledItemEnum =
      extractTitledEnumFromBranches(raw.items.anyOf) ??
      extractTitledEnumFromBranches(raw.items.oneOf)
    const itemEnum =
      directItemEnum && directItemEnum.length > 0 ? directItemEnum : titledItemEnum?.enum
    const itemEnumNames =
      directItemEnum && directItemEnum.length > 0
        ? directItemEnumNames
        : (directItemEnumNames ?? titledItemEnum?.enumNames)
    items = {
      ...(raw.items.type === 'string' || (itemEnum && itemEnum.length > 0)
        ? { type: 'string' as const }
        : {}),
      ...(itemEnum && itemEnum.length > 0 ? { enum: itemEnum } : {}),
      ...(itemEnumNames && itemEnumNames.length > 0 ? { enumNames: itemEnumNames } : {}),
    }
  }
  return {
    type,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(format ? { format } : {}),
    ...(enumVals && enumVals.length > 0 ? { enum: enumVals } : {}),
    ...(enumNames && enumNames.length > 0 ? { enumNames } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    ...(items ? { items } : {}),
  }
}

function normalizeElicitationFormSchema(raw: unknown): HostElicitationFormSchema | undefined {
  if (!isRecord(raw) || !isRecord(raw.properties)) return undefined
  const properties: Record<string, HostElicitationFieldSchema> = {}
  for (const [key, value] of Object.entries(raw.properties)) {
    const field = normalizeElicitationFieldSchema(value)
    if (field) properties[key] = field
  }
  const title = optStr(raw.title)
  const description = optStr(raw.description)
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

function extractConfigChangesFromOptions(rawOptions: unknown): {
  readonly model?: string
  readonly effort?: string
  readonly permissionMode?: HostPermissionMode
} {
  if (!Array.isArray(rawOptions)) return {}
  let model: string | undefined
  let effort: string | undefined
  let permissionMode: HostPermissionMode | undefined

  for (const opt of rawOptions) {
    if (!isRecord(opt)) continue
    const id = optStr(opt.id)?.toLowerCase() ?? ''
    const category = optStr(opt.category)?.toLowerCase() ?? ''
    const value = optStr(opt.currentValue) ?? optStr(opt.value)
    if (!value) continue

    if (MODEL_OPTION_IDS.has(id) || category === 'model') {
      model = value
    } else if (
      EFFORT_OPTION_IDS.has(id) ||
      category.includes('thought') ||
      category.includes('reason') ||
      category.includes('think') ||
      category.includes('effort')
    ) {
      effort = value
    } else if (MODE_OPTION_IDS.has(id) || category === 'mode') {
      const parsed = parseHostPermissionMode(value)
      if (parsed) permissionMode = parsed
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  }
}

/**
 * Normalize ACP session event envelopes into unified `MetisSessionEvent` items.
 * Preserves strictly increasing `seq` and `timestampMs` with `protocol: 'acp'`.
 */
export function normalizeAcpEventsToMetis(
  sessionId: string,
  envelopes: readonly AcpEventEnvelope[],
  nowMs: () => number = Date.now,
  context?: NormalizeAcpEventsContext,
): MetisSessionEvent[] {
  if (!Array.isArray(envelopes)) return []
  const out: MetisSessionEvent[] = []
  let prevSeq = 0
  let seenSessionMessage = context?.hasPriorMessages === true
  const acpToolContextByCallId = new Map<
    string,
    {
      readonly name?: string
      readonly rawInput?: unknown
      readonly structuredInput?: Record<string, unknown>
      readonly locations?: readonly MetisToolLocation[]
      readonly command?: string
      readonly brief?: string
      readonly startedAtMs?: number
      readonly mcpServer?: string
      readonly mcpTool?: string
      readonly mcpSemanticKind?: MetisMcpSemanticKind
      readonly isLazyCall?: boolean
    }
  >()

  for (const envelope of envelopes) {
    if (!isRecord(envelope)) continue
    const rawSeq = toNonNegativeSeq(envelope.seq, prevSeq + 1)
    const seq = rawSeq > prevSeq ? rawSeq : prevSeq + 1
    const timestampMs =
      finiteNumber(envelope.timestampMs) ?? finiteNumber(envelope.timestamp) ?? nowMs()

    const ev = envelope.event
    if (!isRecord(ev)) continue
    const kind = optStr(ev.kind)
    if (!kind) continue

    const base: MetisSessionEventBase = {
      seq,
      sessionId,
      protocol: 'acp',
      timestampMs,
    }

    const pushEvent = (event: MetisSessionEvent): void => {
      out.push(event)
      prevSeq = event.seq
    }

    switch (kind) {
      case 'user_message': {
        const contentParts = parseMetisPromptContentParts(ev.contentParts)
        const attachments = normalizeMessageAttachmentsFromRaw(ev.attachments)
        if (typeof ev.text !== 'string' && !attachments?.length && !contentParts?.length) break
        const id = optStr(ev.id) ?? optStr(ev.messageId)
        const mode = parseHostPromptDeliveryMode(ev.mode)
        seenSessionMessage = true
        pushEvent({
          ...base,
          kind: 'user_message',
          ...(id ? { id } : {}),
          text: typeof ev.text === 'string' ? ev.text : '',
          ...(attachments !== undefined ? { attachments } : {}),
          ...(contentParts !== undefined ? { contentParts } : {}),
          ...(mode ? { mode } : {}),
        })
        break
      }

      case 'message_delta':
      case 'message_chunk': {
        const messageId = optStr(ev.messageId) ?? optStr(ev.id)
        if (ev.role === 'user') {
          const text = typeof ev.text === 'string' ? ev.text : ''
          const attachments = normalizeMessageAttachmentsFromRaw(ev.attachments)
          const contentParts = parseMetisPromptContentParts(ev.contentParts)
          if (typeof ev.text !== 'string' && !attachments?.length && !contentParts?.length) break
          seenSessionMessage = true
          pushEvent({
            ...base,
            kind: 'user_message',
            ...(messageId ? { id: messageId } : {}),
            text,
            ...(attachments !== undefined ? { attachments } : {}),
            ...(contentParts !== undefined ? { contentParts } : {}),
          })
        } else {
          if (typeof ev.text !== 'string') break
          seenSessionMessage = true
          pushEvent({
            ...base,
            kind: 'assistant_delta',
            ...(messageId ? { messageId } : {}),
            text: ev.text,
          })
        }
        break
      }

      case 'assistant_message': {
        if (typeof ev.text !== 'string') break
        const id = optStr(ev.id) ?? optStr(ev.messageId)
        const thinking = typeof ev.thinking === 'string' ? ev.thinking : undefined
        const reasoningTokens = finiteNumber(ev.reasoningTokens)
        const turnNumber = finiteNumber(ev.turnNumber)
        seenSessionMessage = true
        pushEvent({
          ...base,
          kind: 'assistant_message',
          ...(id ? { id } : {}),
          text: ev.text,
          ...(thinking !== undefined ? { thinking } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          ...(turnNumber !== undefined ? { turnNumber } : {}),
        })
        break
      }

      case 'thought_delta':
      case 'thought_chunk': {
        if (typeof ev.text !== 'string') break
        const messageId = optStr(ev.messageId) ?? optStr(ev.id)
        pushEvent({
          ...base,
          kind: 'thinking_delta',
          ...(messageId ? { messageId } : {}),
          text: ev.text,
        })
        break
      }

      case 'tool_call':
      case 'tool_call_update': {
        const tool = isRecord(ev.tool) ? ev.tool : ev
        const callId =
          optStr(tool.toolCallId) ?? optStr(tool.callId) ?? optStr(ev.callId) ?? `tool-${seq}`
        const priorCtx = acpToolContextByCallId.get(callId)
        const name =
          optStr(tool.name) ??
          optStr(ev.name) ??
          priorCtx?.name ??
          optStr(tool.kind) ??
          optStr(tool.title) ??
          'tool'
        const rawToolKind = optStr(tool.kind) ?? optStr(ev.toolKind)
        const summary = optStr(tool.title) ?? optStr(ev.summary)
        const status = mapToolStatus(tool.status ?? ev.status)
        const rawInput = tool.rawInput !== undefined ? tool.rawInput : ev.rawInput
        const rawOutput = tool.rawOutput !== undefined ? tool.rawOutput : ev.rawOutput
        const structuredInput = parseStructuredToolInput(rawInput)
        const { explicitServer, explicitTool, meta: rawToolMeta } = extractMcpToolCallMeta(
          tool,
          ev,
        )
        const parsedMcp = parseMcpToolCall({
          name,
          ...(rawInput !== undefined ? { rawInput } : {}),
          ...(structuredInput ? { structuredInput } : {}),
          ...(explicitServer ? { explicitServer } : {}),
          ...(explicitTool ? { explicitTool } : {}),
          ...(rawToolMeta ? { meta: rawToolMeta } : {}),
          knownMcpServers: context?.knownMcpServers ?? BUILTIN_KNOWN_MCP_SERVERS,
          ...(context?.driverId === 'agy'
            ? { hashedBuiltinMcpServers: BUILTIN_KNOWN_MCP_SERVERS }
            : {}),
        })
        const mcpServer = parsedMcp.mcpServer ?? priorCtx?.mcpServer
        const mcpTool = parsedMcp.mcpTool ?? priorCtx?.mcpTool
        const isLazyCall = parsedMcp.isLazyCall || priorCtx?.isLazyCall === true
        const isMcpCall =
          parsedMcp.isMcp ||
          Boolean(mcpServer || mcpTool || priorCtx?.mcpServer || priorCtx?.mcpTool)
        const {
          currentRawInput,
          currentStructuredInput,
          effectiveRawInput,
          effectiveStructuredInput,
          briefStructuredInput,
        } = resolveNormalizedToolInputs({
          rawInput,
          structuredInput,
          parsedMcp,
          isMcp: isMcpCall,
          isLazyCall,
          priorRawInput: priorCtx?.rawInput,
          priorStructuredInput: priorCtx?.structuredInput,
        })
        const emittedRawInput = sanitizeEmittedMcpRawInput(
          rawInput,
          structuredInput,
          isMcpCall,
          isLazyCall,
        )
        const textContent =
          typeof tool.textContent === 'string'
            ? tool.textContent
            : typeof ev.textContent === 'string'
              ? ev.textContent
              : undefined
        const fullOutputText = extractFullOutputText(textContent ?? rawOutput ?? tool.content ?? ev.content)
        const inputPreview =
          sanitizeMcpInputPreview(optStr(ev.inputPreview), isMcpCall) ??
          stringifyPreview(currentRawInput)
        const outputPreview =
          optStr(ev.outputPreview) ??
          stringifyPreview(textContent ?? rawOutput ?? tool.content)
        const streaming =
          typeof tool.streaming === 'boolean'
            ? tool.streaming
            : typeof ev.streaming === 'boolean'
              ? ev.streaming
              : undefined
        const outputTail = extractOutputTail({
          explicitOutputTail: tool.outputTail ?? ev.outputTail,
          fullOutputText,
          streaming,
        })
        const durationMs = finiteNumber(tool.durationMs) ?? finiteNumber(ev.durationMs)
        const exitCode = finiteNumber(tool.exitCode) ?? finiteNumber(ev.exitCode)
        const startedAtMs =
          priorCtx?.startedAtMs ??
          finiteNumber(tool.startedAtMs) ??
          finiteNumber(ev.startedAtMs) ??
          timestampMs
        const parentToolCallId = extractParentToolCallId(tool, ev)

        const ownDriverSessionId = optStr(context?.driverSessionId)
        const matchesOwnDriverSession = (candidate: string | undefined): boolean =>
          Boolean(
            candidate &&
              ownDriverSessionId &&
              candidate.toLowerCase() === ownDriverSessionId.toLowerCase(),
          )

        const explicitOriginChildId =
          optStr(tool.originChildSessionId) ??
          optStr(ev.originChildSessionId) ??
          optStr(tool.originChildDriverSessionId) ??
          optStr(ev.originChildDriverSessionId)
        const uuidPrefixedOriginId = extractUuidPrefixFromCallId(callId)
        const rawOriginChildId =
          explicitOriginChildId ??
          (matchesOwnDriverSession(uuidPrefixedOriginId) ? undefined : uuidPrefixedOriginId)
        const candidateOriginChildSessionId =
          rawOriginChildId && !matchesOwnDriverSession(rawOriginChildId)
            ? resolveAcpChildSessionId(rawOriginChildId, context?.driverId)
            : undefined
        // Guard: on a session's own stream (parent or child), a UUID prefix matching the
        // session itself or its driverSessionId is NOT a leaked nested child tool.
        const originChildSessionId =
          candidateOriginChildSessionId &&
          candidateOriginChildSessionId !== sessionId &&
          !(rawOriginChildId && sessionId.endsWith(`-sub-${rawOriginChildId}`))
            ? candidateOriginChildSessionId
            : undefined

        let isSubagent: boolean | undefined
        let delegatedChildSessionId: string | undefined
        let childSessionId: string | undefined

        if (originChildSessionId) {
          isSubagent = false
          childSessionId = originChildSessionId
        } else {
          const refs = Array.isArray(tool.referencedSessionIds)
            ? tool.referencedSessionIds.filter(
                (item): item is string =>
                  typeof item === 'string' &&
                  item.trim().length > 0 &&
                  !matchesOwnDriverSession(item),
              )
            : []
          const mcpToolLower = mcpTool?.trim().toLowerCase()
          const isMetisDelegationMcp = Boolean(
            isMetisAgentsMcpServer(mcpServer) &&
              (mcpToolLower === 'agent_spawn' || mcpToolLower === 'agent_send'),
          )
          const isMetisManagementMcp = Boolean(
            isMetisAgentsMcpServer(mcpServer) &&
              (mcpToolLower === 'agent_status' || mcpToolLower === 'agent_cancel'),
          )
          const isManagementTool = isMetisManagementMcp || isSubagentManagementToolName(name)
          const isBareMetisDelegation =
            !isManagementTool &&
            Boolean(
              isMetisDelegationMcp ||
                ((!mcpServer || isMetisAgentsMcpServer(mcpServer)) &&
                  /(?:^|[:/._-])(agent_spawn|agent_send)$/i.test(name.trim())),
            )
          const isDelegationNamed =
            !isManagementTool &&
            (tool.isSubagentTool === true ||
              ev.isSubagent === true ||
              isMetisDelegationMcp ||
              isSubagentDelegationToolName(name) ||
              rawToolKind?.toLowerCase() === 'subagent')
          if (!isManagementTool) {
            const explicitDelegatedId =
              optStr(tool.delegatedChildSessionId) ?? optStr(ev.delegatedChildSessionId)
            const inputDelegatedId =
              isDelegationNamed &&
              (mcpToolLower === 'agent_send' || /(?:^|[:/._-])agent_send$/i.test(name.trim()))
                ? extractDelegatedChildIdFromOutput(effectiveStructuredInput, ownDriverSessionId)
                : undefined
            const rawDerivedDelegatedId =
              refs[0] ??
              optStr(ev.childSessionId) ??
              (isDelegationNamed
                ? (extractDelegatedChildIdFromOutput(
                    rawOutput ?? textContent ?? tool.content ?? ev.content,
                    ownDriverSessionId,
                  ) ?? inputDelegatedId)
                : undefined)
            const hasDelegatedId = Boolean(explicitDelegatedId || rawDerivedDelegatedId)
            if (
              tool.isSubagentTool === true ||
              ev.isSubagent === true ||
              isBareMetisDelegation ||
              hasDelegatedId
            ) {
              isSubagent = true
              if (explicitDelegatedId) {
                // Already canonicalized by acp-service (verbatim for cross-engine Metis IDs).
                delegatedChildSessionId = explicitDelegatedId.trim()
                childSessionId = delegatedChildSessionId
              } else if (rawDerivedDelegatedId) {
                delegatedChildSessionId = isBareMetisDelegation
                  ? rawDerivedDelegatedId.trim()
                  : resolveAcpChildSessionId(rawDerivedDelegatedId, context?.driverId)
                childSessionId = delegatedChildSessionId
              }
            }
          }
        }

        const forceMcpKind =
          isMcpCall &&
          !mcpServer &&
          !isMcpPrefixedToolName(name) &&
          !isLazyMcpToolName(name)
        const toolKind = classifyMetisToolKind({
          name,
          ...(forceMcpKind
            ? { rawKind: 'mcp' }
            : rawToolKind
              ? { rawKind: rawToolKind }
              : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
          ...(mcpServer ? { mcpServer } : {}),
        })
        const mcpSemanticKind: MetisMcpSemanticKind | undefined =
          toolKind === 'mcp'
            ? (classifyMcpSemanticKind({
                ...(mcpServer ? { mcpServer } : {}),
                ...(mcpTool ? { mcpTool } : {}),
                ...(rawToolKind ? { rawKind: rawToolKind } : {}),
                isLazyCall,
                ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
                ...(parsedMcp.explicitSemanticKind
                  ? { explicitSemanticKind: parsedMcp.explicitSemanticKind }
                  : {}),
              }) ?? priorCtx?.mcpSemanticKind)
            : undefined

        const locations = extractToolLocations(
          tool.locations ?? ev.locations,
          tool.content ?? ev.content,
          currentRawInput,
          currentStructuredInput,
        )
        const diff = isMetisWorkMcpServer(mcpServer)
          ? undefined
          : extractToolDiffPreview({
              explicitDiff: tool.diff ?? ev.diff,
              content: tool.content ?? ev.content,
              rawInput: currentRawInput,
              structuredInput: currentStructuredInput,
              name,
              toolKind,
              ...(mcpTool ? { mcpTool } : {}),
              ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
              fallbackPath: locations[0]?.path,
            })
        if (
          diff?.path &&
          locations.length < MAX_TOOL_LOCATIONS &&
          !locations.some((loc) => loc.path === diff.path)
        ) {
          locations.push({ path: diff.path })
        }
        const command = extractToolCommand({
          explicitCommand: tool.command ?? ev.command,
          structuredInput: currentStructuredInput,
          toolKind: mcpSemanticKind ?? toolKind,
        })
        const effectiveLocations = locations.length > 0 ? locations : (priorCtx?.locations ?? [])
        const effectiveCommand = command ?? priorCtx?.command
        const brief =
          extractToolBrief({
            explicitBrief: tool.brief ?? ev.brief ?? parsedMcp.toolSummary,
            structuredInput: briefStructuredInput,
            title: tool.title,
            summary,
            command: effectiveCommand,
            name,
            ...(mcpServer ? { mcpServer } : {}),
            ...(mcpTool ? { mcpTool } : {}),
          }) ?? priorCtx?.brief
        const explicitViewPayload = parseMetisToolViewPayload(tool.viewPayload ?? ev.viewPayload)
        const viewPayload =
          explicitViewPayload ??
          buildMetisToolViewPayload({
            name,
            toolKind,
            status,
            ...(summary ? { summary } : {}),
            ...(brief ? { brief } : {}),
            ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
            ...(effectiveStructuredInput ? { structuredInput: effectiveStructuredInput } : {}),
            ...(rawOutput !== undefined ? { rawOutput } : {}),
            ...(tool.content !== undefined
              ? { content: tool.content }
              : ev.content !== undefined
                ? { content: ev.content }
                : {}),
            ...(textContent !== undefined ? { textContent } : {}),
            ...(fullOutputText !== undefined ? { fullOutputText } : {}),
            ...(tool.diff !== undefined
              ? { explicitDiff: tool.diff }
              : ev.diff !== undefined
                ? { explicitDiff: ev.diff }
                : {}),
            locations: effectiveLocations,
            ...(effectiveCommand ? { command: effectiveCommand } : {}),
            ...(optStr(tool.cwd) ?? optStr(ev.cwd) ? { cwd: optStr(tool.cwd) ?? optStr(ev.cwd) } : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(tool.truncated === true || ev.truncated === true ? { truncated: true } : {}),
            ...(mcpServer ? { mcpServer } : {}),
            ...(mcpTool ? { mcpTool } : {}),
            ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
            ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
          })

        acpToolContextByCallId.set(callId, {
          name,
          ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
          ...(effectiveStructuredInput ? { structuredInput: effectiveStructuredInput } : {}),
          ...(effectiveLocations.length > 0 ? { locations: effectiveLocations } : {}),
          ...(effectiveCommand ? { command: effectiveCommand } : {}),
          ...(brief ? { brief } : {}),
          startedAtMs,
          ...(mcpServer ? { mcpServer } : {}),
          ...(mcpTool ? { mcpTool } : {}),
          ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
          ...(isLazyCall ? { isLazyCall: true } : {}),
        })

        pushEvent({
          ...base,
          kind: 'tool_call',
          callId,
          name,
          toolKind,
          ...(summary ? { summary } : {}),
          ...(brief ? { brief } : {}),
          startedAtMs,
          status,
          ...(inputPreview ? { inputPreview } : {}),
          ...(outputPreview ? { outputPreview } : {}),
          ...(outputTail !== undefined ? { outputTail } : {}),
          ...(streaming !== undefined ? { streaming } : {}),
          ...(viewPayload !== undefined ? { viewPayload } : {}),
          ...(emittedRawInput !== undefined ? { rawInput: emittedRawInput } : {}),
          ...(rawOutput !== undefined ? { rawOutput } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(locations.length > 0 ? { locations } : {}),
          ...(diff ? { diff } : {}),
          ...(command ? { command } : {}),
          ...(mcpServer ? { mcpServer } : {}),
          ...(mcpTool ? { mcpTool } : {}),
          ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
          ...(parentToolCallId ? { parentToolCallId } : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(childSessionId ? { childSessionId } : {}),
          ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
          ...(originChildSessionId ? { originChildSessionId } : {}),
        })
        break
      }

      case 'command_receipt': {
        const rawName = optStr(ev.name)
        if (!rawName) break
        const name = stripLeadingSlash(rawName)
        const commandId = optStr(ev.commandId)
        const args =
          typeof ev.commandArgs === 'string' && ev.commandArgs.length > 0
            ? ev.commandArgs
            : typeof ev.args === 'string' && ev.args.length > 0
              ? ev.args
              : undefined
        const rawStatus = optStr(ev.status)?.toLowerCase()
        const status: 'running' | 'success' | 'error' =
          rawStatus === 'running' || rawStatus === 'error' ? rawStatus : 'success'
        const text = typeof ev.text === 'string' ? ev.text : undefined
        const commandCategory =
          parseMetisCommandCategory(ev.commandCategory) ?? classifyMetisCommandCategory(name)
        pushEvent({
          ...base,
          kind: 'command_receipt',
          ...(commandId ? { commandId } : {}),
          name,
          ...(args !== undefined ? { args, commandArgs: args } : {}),
          commandCategory,
          status,
          ...(text !== undefined ? { text } : {}),
        })
        break
      }

      case 'permission_request': {
        const requestId = optStr(ev.requestId) ?? optStr(ev.id) ?? `perm-${seq}`
        const toolName = optStr(ev.toolName) ?? optStr(ev.toolKind)
        const title = optStr(ev.title)
        const diffPreview =
          typeof ev.diffPreview === 'string' && ev.diffPreview.length > 0
            ? ev.diffPreview
            : undefined
        const command =
          typeof ev.command === 'string' ? ev.command : diffPreview
        const rawRisk = optStr(ev.risk)
        const risk =
          rawRisk === 'low' || rawRisk === 'medium' || rawRisk === 'high' ? rawRisk : undefined
        const strict = typeof ev.strict === 'boolean' ? ev.strict : undefined
        const rawCapability = optStr(ev.capability)
        const capability =
          rawCapability && isValidMetisCapabilityId(rawCapability) ? rawCapability : undefined
        const options = normalizePermissionOptions(ev.options)
        pushEvent({
          ...base,
          kind: 'permission_request',
          requestId,
          ...(toolName ? { toolName } : {}),
          ...(title ? { title } : {}),
          ...(command !== undefined ? { command } : {}),
          ...(diffPreview !== undefined ? { diffPreview } : {}),
          ...(risk ? { risk } : {}),
          ...(strict !== undefined ? { strict } : {}),
          ...(capability ? { capability } : {}),
          ...(options ? { options } : {}),
        })
        break
      }

      case 'permission_resolved': {
        const requestId = optStr(ev.requestId) ?? optStr(ev.id) ?? `perm-${seq}`
        const decision = optStr(ev.decision) ?? optStr(ev.outcome) ?? 'resolved'
        const note = typeof ev.note === 'string' ? ev.note : undefined
        pushEvent({
          ...base,
          kind: 'permission_resolved',
          requestId,
          decision,
          ...(note !== undefined ? { note } : {}),
        })
        break
      }

      case 'available_commands': {
        pushEvent({
          ...base,
          kind: 'available_commands',
          commands: normalizeSlashCommandDescriptors(ev.commands),
        })
        break
      }

      case 'config_options':
      case 'config_update': {
        const rawOptions = ev.options ?? ev.configOptions
        const fromOptions = extractConfigChangesFromOptions(rawOptions)
        const configOptions = toHostSessionConfigOptions(rawOptions)
        const model = optStr(ev.model) ?? fromOptions.model
        const effort = optStr(ev.effort) ?? optStr(ev.reasoningEffort) ?? optStr(ev.thoughtLevel) ?? fromOptions.effort
        const permissionMode =
          parseHostPermissionMode(ev.permissionMode) ?? fromOptions.permissionMode
        pushEvent({
          ...base,
          kind: 'state_change',
          ...(permissionMode ? { permissionMode } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(configOptions.length > 0 ? { configOptions } : {}),
        })
        break
      }

      case 'plan':
      case 'plan_update': {
        const removed = ev.removed === true
        const rawPlan = isRecord(ev.plan) ? ev.plan : undefined
        const rawEntries = Array.isArray(ev.entries)
          ? ev.entries
          : rawPlan && Array.isArray(rawPlan.entries)
            ? rawPlan.entries
            : []
        const entries = removed ? [] : normalizePlanEntries(rawEntries)
        const planId = optStr(ev.planId) ?? (rawPlan ? optStr(rawPlan.planId) : undefined)
        const title = optStr(ev.title) ?? (rawPlan ? optStr(rawPlan.title) : undefined)
        const updatedAtMs =
          (rawPlan ? finiteNumber(rawPlan.updatedAtMs) : undefined) ?? timestampMs
        const plan: MetisPlanSnapshot | null = removed
          ? null
          : {
              ...(planId ? { planId } : {}),
              ...(title ? { title } : {}),
              entries,
              updatedAtMs,
            }
        pushEvent({
          ...base,
          kind: 'plan_update',
          plan,
          entries,
          ...(planId ? { planId } : {}),
          ...(removed ? { removed: true } : {}),
        })
        break
      }

      case 'question_request': {
        const requestId = optStr(ev.requestId) ?? optStr(ev.elicitationId) ?? `question-${seq}`
        const questions = normalizeHostQuestionItems(ev.questions, requestId)
        const firstQuestion = questions?.[0]
        const options = normalizeHostQuestionOptions(ev.options ?? ev.choices) ?? firstQuestion?.options
        const schema = normalizeElicitationFormSchema(ev.schema)
        const mode =
          parseMetisQuestionMode(ev.mode) ??
          (typeof ev.url === 'string' && ev.url.trim().length > 0
            ? 'url'
            : schema
              ? 'form'
              : options || questions
                ? 'choice'
                : 'form')
        const title = optStr(ev.title)
        const header = optStr(ev.header) ?? firstQuestion?.header
        const detail = optStr(ev.detail) ?? firstQuestion?.detail
        const multiSelect = Boolean(ev.multiSelect ?? ev.multi_select ?? firstQuestion?.multiSelect)
        const message = typeof ev.message === 'string' ? ev.message : undefined
        const prompt =
          typeof ev.prompt === 'string'
            ? ev.prompt
            : firstQuestion?.question ?? message
        let safeUrl: string | undefined
        if (typeof ev.url === 'string' && ev.url.trim().length > 0) {
          const check = sanitizeExternalElicitationUrl(ev.url)
          if (check.safe && check.url) {
            safeUrl = check.url
          }
        }
        const awaitingExternal =
          typeof ev.awaitingExternal === 'boolean' ? ev.awaitingExternal : undefined
        const source = ev.source === 'dsh' || ev.source === 'acp' ? ev.source : 'acp'
        pushEvent({
          ...base,
          kind: 'question_request',
          requestId,
          mode,
          ...(title ? { title } : {}),
          ...(header ? { header } : {}),
          ...(detail ? { detail } : {}),
          ...(message !== undefined ? { message } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(multiSelect ? { multiSelect: true } : {}),
          ...(options ? { options } : {}),
          ...(questions ? { questions } : {}),
          ...(safeUrl ? { url: safeUrl } : {}),
          ...(schema ? { schema } : {}),
          ...(awaitingExternal !== undefined ? { awaitingExternal } : {}),
          source,
        })
        break
      }

      case 'question_resolved': {
        const requestId = optStr(ev.requestId) ?? optStr(ev.elicitationId) ?? `question-${seq}`
        const action = parseMetisElicitationAction(ev.action)
        const rawStatus = optStr(ev.status)?.toLowerCase()
        const status =
          rawStatus === 'resolved' ||
          rawStatus === 'cancelled' ||
          rawStatus === 'declined' ||
          rawStatus === 'completed'
            ? rawStatus
            : undefined
        const content = isRecord(ev.content) ? ev.content : undefined
        const answers =
          extractStructuredQuestionAnswers(ev.answers) ??
          extractStructuredQuestionAnswers(content)
        const note = typeof ev.note === 'string' ? ev.note : undefined
        pushEvent({
          ...base,
          kind: 'question_resolved',
          requestId,
          ...(action ? { action } : {}),
          ...(status ? { status } : {}),
          ...(content ? { content } : {}),
          ...(answers ? { answers } : {}),
          ...(note !== undefined ? { note } : {}),
        })
        break
      }

      case 'elicitation_complete': {
        const requestId = optStr(ev.elicitationId) ?? optStr(ev.requestId) ?? `question-${seq}`
        pushEvent({
          ...base,
          kind: 'question_resolved',
          requestId,
          status: 'completed',
        })
        break
      }

      case 'session_info':
      case 'session_info_update': {
        const title = optStr(ev.title)
        pushEvent({
          ...base,
          kind: 'state_change',
          ...(title ? { title } : {}),
        })
        break
      }

      case 'state_change': {
        const state =
          parseHostSessionState(ev.state) ??
          (typeof ev.state === 'string' ? mapAcpTrackedStateToHostState(ev.state) : undefined)
        const permissionMode = parseHostPermissionMode(ev.permissionMode)
        const model = optStr(ev.model)
        const effort = optStr(ev.effort) ?? optStr(ev.reasoningEffort) ?? optStr(ev.thoughtLevel)
        const title = optStr(ev.title)
        const configOptions = toHostSessionConfigOptions(ev.configOptions)
        pushEvent({
          ...base,
          kind: 'state_change',
          ...(state ? { state } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(title ? { title } : {}),
          ...(configOptions.length > 0 ? { configOptions } : {}),
        })
        break
      }

      case 'state_update': {
        const stopReason = optStr(ev.stopReason)
        const errorText = isRecord(ev.error)
          ? optStr(ev.error.message)
          : typeof ev.error === 'string'
            ? optStr(ev.error)
            : undefined
        if (ev.state === 'idle' && (stopReason || errorText)) {
          pushEvent({
            ...base,
            kind: 'turn_complete',
            ...(stopReason ? { stopReason } : {}),
            ...(errorText ? { error: errorText } : {}),
          })
        } else {
          const state = mapAcpTrackedStateToHostState(optStr(ev.state))
          pushEvent({
            ...base,
            kind: 'state_change',
            state,
          })
        }
        break
      }

      case 'usage': {
        const usage = isRecord(ev.usage) ? ev.usage : ev
        const telemetry = isRecord(ev.telemetry) ? ev.telemetry : undefined
        const normalizedUsage = normalizeUsageSummary(usage)
        const cachedReadTokens =
          finiteNumber(usage.cachedReadTokens) ?? finiteNumber(usage.cacheReadTokens)
        const cachedWriteTokens =
          finiteNumber(usage.cachedWriteTokens) ?? finiteNumber(usage.cacheWriteTokens)
        const explicitCacheHitPct =
          finiteNumber(usage.cacheHitPct) ??
          finiteNumber(telemetry?.cacheHitPct) ??
          finiteNumber(ev.cacheHitPct)
        const tokPerSec =
          finiteNumber(usage.tokPerSec) ??
          finiteNumber(usage.estimatedTokPerSec) ??
          finiteNumber(telemetry?.tokPerSec) ??
          finiteNumber(telemetry?.estimatedTokPerSec) ??
          finiteNumber(ev.tokPerSec) ??
          finiteNumber(ev.estimatedTokPerSec)
        const ttftMs =
          finiteNumber(usage.ttftMs) ??
          finiteNumber(telemetry?.ttftMs) ??
          finiteNumber(ev.ttftMs)
        const llmMs =
          finiteNumber(usage.llmMs) ??
          finiteNumber(telemetry?.llmMs) ??
          finiteNumber(ev.llmMs)
        const toolMs =
          finiteNumber(usage.toolMs) ??
          finiteNumber(usage.toolDurationMs) ??
          finiteNumber(telemetry?.toolMs) ??
          finiteNumber(telemetry?.toolDurationMs) ??
          finiteNumber(ev.toolMs) ??
          finiteNumber(ev.toolDurationMs)
        const durationMs =
          finiteNumber(usage.durationMs) ??
          finiteNumber(usage.totalMs) ??
          finiteNumber(telemetry?.durationMs) ??
          finiteNumber(telemetry?.totalMs) ??
          finiteNumber(ev.durationMs) ??
          finiteNumber(ev.totalMs)
        const stopReason =
          optStr(usage.stopReason) ??
          optStr(telemetry?.stopReason) ??
          optStr(ev.stopReason)
        pushEvent({
          ...base,
          kind: 'usage',
          ...(normalizedUsage ?? {}),
          ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
          ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
          ...(explicitCacheHitPct !== undefined ? { cacheHitPct: explicitCacheHitPct } : {}),
          ...(tokPerSec !== undefined ? { tokPerSec } : {}),
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          ...(llmMs !== undefined ? { llmMs } : {}),
          ...(toolMs !== undefined ? { toolMs } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(stopReason ? { stopReason } : {}),
        })
        break
      }

      case 'turn_complete': {
        const stopReason = optStr(ev.stopReason)
        const error = isRecord(ev.error)
          ? optStr(ev.error.message)
          : typeof ev.error === 'string'
            ? ev.error
            : undefined
        pushEvent({
          ...base,
          kind: 'turn_complete',
          ...(stopReason ? { stopReason } : {}),
          ...(error !== undefined ? { error } : {}),
        })
        break
      }

      case 'subagent': {
        const rawChildId = optStr(ev.childSessionId)
        const payloadRec = isRecord(ev.payload) ? ev.payload : undefined
        const explicitMetisId =
          optStr(ev.childMetisSessionId) ??
          (payloadRec ? optStr(payloadRec.childMetisSessionId) : undefined)
        if (!explicitMetisId && !rawChildId) break

        const childSessionId =
          explicitMetisId ??
          (context?.driverId && rawChildId && !rawChildId.startsWith('acp-')
            ? `acp-${context.driverId}-sub-${rawChildId}`
            : rawChildId!)
        const driverChildSessionId =
          rawChildId && rawChildId !== childSessionId ? rawChildId : undefined
        const title = optStr(ev.title)
        const description = optStr(ev.description)
        const cwd = optStr(ev.cwd)
        const rawState = optStr(ev.state)
        const state = rawState
          ? (parseHostSessionState(rawState) ?? mapAcpTrackedStateToHostState(rawState))
          : undefined
        const subagentMode = normalizeSubagentMode(
          ev.subagentMode ?? ev.mode ?? payloadRec?.subagentMode ?? payloadRec?.mode,
        )
        const stopReason = optStr(ev.stopReason)
        const errorMessage = optStr(ev.errorMessage)
        const canCancel = typeof ev.canCancel === 'boolean' ? ev.canCancel : undefined
        const source = optStr(ev.source)
        const model = optStr(ev.model) ?? (payloadRec ? optStr(payloadRec.model) : undefined)
        const effort =
          optStr(ev.effort) ??
          (payloadRec
            ? (optStr(payloadRec.thoughtLevel) ??
              optStr(payloadRec.reasoningEffort) ??
              optStr(payloadRec.effort))
            : undefined)
        const usage = normalizeUsageSummary(ev.usage ?? payloadRec?.usage)

        pushEvent({
          ...base,
          kind: 'subagent',
          childSessionId,
          ...(driverChildSessionId ? { driverChildSessionId } : {}),
          ...(title ? { title } : {}),
          ...(description ? { description } : {}),
          ...(cwd ? { cwd } : {}),
          ...(state ? { state } : {}),
          ...(subagentMode ? { subagentMode } : {}),
          ...(stopReason ? { stopReason } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(canCancel !== undefined ? { canCancel } : {}),
          ...(source ? { source } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(usage ? { usage } : {}),
          ...(ev.payload !== undefined ? { payload: ev.payload } : {}),
        })
        break
      }

      case 'session_message': {
        const text = typeof ev.text === 'string' ? ev.text : ''
        const attachments = normalizeMessageAttachmentsFromRaw(ev.attachments)
        const contentParts = parseMetisPromptContentParts(ev.contentParts)
        if (!text && !attachments?.length && !contentParts?.length) break
        const messageId = optStr(ev.messageId)
        const senderSessionId = optStr(ev.senderSessionId)
        const isChunk = ev.isChunk === true
        const rawRole = optStr(ev.role)
        const senderMatchesParent = Boolean(
          senderSessionId &&
            context?.parentSessionId &&
            (senderSessionId === context.parentSessionId ||
              context.parentSessionId.endsWith(senderSessionId)),
        )
        const effectiveRole: 'delegated_task' | 'child_reply' | 'system' =
          rawRole === 'delegated_task' || rawRole === 'child_reply' || rawRole === 'system'
            ? rawRole
            : context?.origin === 'subagent' && !seenSessionMessage
              ? 'delegated_task'
              : senderMatchesParent
                ? 'delegated_task'
                : context?.origin === 'subagent'
                  ? 'child_reply'
                  : 'system'
        seenSessionMessage = true

        if (effectiveRole === 'system') {
          pushEvent({
            ...base,
            kind: 'system_notice',
            ...(messageId ? { id: messageId } : {}),
            label: 'system',
            detail: text,
            subagentRole: 'system',
            ...(isChunk ? { isChunk: true } : {}),
            ...(senderSessionId ? { senderSessionId } : {}),
          })
        } else if (effectiveRole === 'delegated_task') {
          pushEvent({
            ...base,
            kind: 'user_message',
            ...(messageId ? { id: messageId } : {}),
            text,
            ...(attachments !== undefined ? { attachments } : {}),
            ...(contentParts !== undefined ? { contentParts } : {}),
            subagentRole: 'delegated_task',
            ...(isChunk ? { isChunk: true } : {}),
            ...(senderSessionId ? { senderSessionId } : {}),
          })
        } else if (isChunk) {
          pushEvent({
            ...base,
            kind: 'assistant_delta',
            ...(messageId ? { messageId } : {}),
            text,
            subagentRole: 'child_reply',
            ...(senderSessionId ? { senderSessionId } : {}),
          })
        } else {
          pushEvent({
            ...base,
            kind: 'assistant_message',
            ...(messageId ? { id: messageId } : {}),
            text,
            subagentRole: 'child_reply',
            ...(senderSessionId ? { senderSessionId } : {}),
          })
        }
        break
      }

      case 'notice': {
        const severity = parseMetisNoticeSeverity(ev.severity) ?? 'info'
        const title = optStr(ev.title)
        const code = optStr(ev.code)
        const rawMessage =
          typeof ev.message === 'string' && ev.message.trim().length > 0
            ? ev.message.trim()
            : typeof ev.detail === 'string' && ev.detail.trim().length > 0
              ? ev.detail.trim()
              : undefined
        const detail = rawMessage ?? title ?? ''
        const label = optStr(ev.label) ?? title ?? code ?? severity
        const form = optStr(ev.form)
        const actionUrl = sanitizeNoticeActionUrl(ev.actionUrl)
        pushEvent({
          ...base,
          kind: 'system_notice',
          label,
          detail,
          ...(form ? { form } : {}),
          severity,
          ...(title ? { title } : {}),
          ...(code ? { code } : {}),
          ...(actionUrl ? { actionUrl } : {}),
        })
        break
      }

      case 'system_notice': {
        const label = optStr(ev.label) ?? 'system'
        const detail = typeof ev.detail === 'string' ? ev.detail : ''
        const form = optStr(ev.form)
        const severity = parseMetisNoticeSeverity(ev.severity) ?? parseMetisNoticeSeverity(form)
        const title = optStr(ev.title)
        const code = optStr(ev.code)
        const actionUrl = sanitizeNoticeActionUrl(ev.actionUrl)
        pushEvent({
          ...base,
          kind: 'system_notice',
          label,
          detail,
          ...(form ? { form } : {}),
          ...(severity ? { severity } : {}),
          ...(title ? { title } : {}),
          ...(code ? { code } : {}),
          ...(actionUrl ? { actionUrl } : {}),
        })
        break
      }

      case 'compaction_update': {
        const status = parseMetisCompactionStatus(ev.status)
        if (!status) break
        const compactionId = optStr(ev.compactionId)
        const beforeTokens = finiteNumber(ev.beforeTokens)
        const afterTokens = finiteNumber(ev.afterTokens)
        const summary =
          typeof ev.summary === 'string' && ev.summary.trim().length > 0
            ? ev.summary
            : undefined
        const errorMessage = optStr(ev.errorMessage)
        pushEvent({
          ...base,
          kind: 'compaction_update',
          ...(compactionId ? { compactionId } : {}),
          status,
          ...(beforeTokens !== undefined ? { beforeTokens } : {}),
          ...(afterTokens !== undefined ? { afterTokens } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(errorMessage ? { errorMessage } : {}),
        })
        break
      }

      case 'ineligible_detected': {
        const detail = optStr(ev.reason) ?? 'Engine account ineligible'
        pushEvent({
          ...base,
          kind: 'system_notice',
          label: 'ineligible',
          detail,
        })
        break
      }

      case 'quota_update': {
        const quota = normalizeRawQuotaUpdateEvent(ev, timestampMs, context)
        if (quota) {
          pushEvent({
            ...base,
            kind: 'quota_update',
            quota,
          })
        }
        break
      }

      case 'cursor_update': {
        const cursorId = optStr(ev.cursorId)
        if (!cursorId) break
        const messageId = optStr(ev.messageId)
        const turnIndex = finiteNumber(ev.turnIndex)
        pushEvent({
          ...base,
          kind: 'cursor_update',
          cursorId,
          ...(messageId ? { messageId } : {}),
          ...(turnIndex !== undefined ? { turnIndex } : {}),
        })
        break
      }

      case 'artifact_update': {
        const artifacts = normalizeSessionArtifactsFromRaw(sessionId, ev.artifacts)
        const changedIds = Array.isArray(ev.changedIds)
          ? ev.changedIds.filter(
              (item): item is string => typeof item === 'string' && item.trim().length > 0,
            )
          : undefined
        pushEvent({
          ...base,
          kind: 'artifact_update',
          artifacts,
          ...(changedIds !== undefined ? { changedIds } : {}),
        })
        break
      }

      default:
        break
    }
  }

  return out
}

// ---------------------------------------------------------------------------
// DSH Session Event Normalization
// ---------------------------------------------------------------------------

interface UnwrappedDshEvent {
  readonly type: string
  readonly seq: number
  readonly timestampMs: number
  readonly data: unknown
}

/** Extract the non-negative numeric `seq` from a raw DSH event record if present. */
export function extractDshRecordSeq(raw: unknown): number | undefined {
  if (!isRecord(raw)) return undefined
  const inner = raw.type === 'event' && isRecord(raw.event) ? raw.event : raw
  if (typeof inner.seq === 'number' && Number.isFinite(inner.seq) && inner.seq >= 0) {
    return Math.floor(inner.seq)
  }
  if (typeof inner.seq === 'string' && inner.seq.trim().length > 0) {
    const numeric = Number(inner.seq.trim())
    if (Number.isFinite(numeric) && numeric >= 0) return Math.floor(numeric)
  }
  return undefined
}

function unwrapDshEvent(
  raw: unknown,
  fallbackSeq: number,
  fallbackNowMs: () => number,
): UnwrappedDshEvent | undefined {
  if (!isRecord(raw)) return undefined
  const inner =
    raw.type === 'event' && isRecord(raw.event) ? raw.event : raw
  const surfaceOp =
    inner.surfaceOp !== undefined
      ? inner.surfaceOp
      : raw !== inner
        ? raw.surfaceOp
        : undefined
  if (surfaceOp !== undefined && surfaceOp !== 'append') {
    return undefined
  }
  const type = optStr(inner.type)
  if (!type) return undefined
  const seq = toNonNegativeSeq(inner.seq, fallbackSeq)
  const timestampMs =
    finiteNumber(inner.time) ??
    finiteNumber(inner.timestampMs) ??
    finiteNumber(inner.timestamp) ??
    fallbackNowMs()
  return {
    type,
    seq,
    timestampMs,
    data: inner.data,
  }
}

function normalizeMessageAttachmentsFromRaw(raw: unknown): MetisMessageAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const attachments: MetisMessageAttachment[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (item.type !== 'image' && item.type !== 'file') continue
    const attachmentId = optStr(item.attachmentId)
    const mediaType = optStr(item.mediaType) ?? optStr(item.mimeType)
    const name = optStr(item.name)
    const bytes = finiteNumber(item.bytes)
    const width = finiteNumber(item.width)
    const height = finiteNumber(item.height)
    const data = typeof item.data === 'string' && item.data.length > 0 ? item.data : undefined
    attachments.push({
      type: item.type,
      ...(attachmentId ? { attachmentId } : {}),
      ...(mediaType ? { mediaType } : {}),
      ...(name ? { name } : {}),
      ...(bytes !== undefined ? { bytes } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(data !== undefined ? { data } : {}),
    })
  }
  return attachments.length > 0 ? attachments : undefined
}

function extractAttachmentsFromDshContent(content: unknown): MetisMessageAttachment[] | undefined {
  if (!Array.isArray(content)) return undefined
  const attachments: MetisMessageAttachment[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') {
      const att = isRecord(block.attachment) ? block.attachment : undefined
      const attachmentId = optStr(att?.attachmentId) ?? optStr(block.attachmentId)
      const mediaType = optStr(att?.mediaType) ?? optStr(block.mediaType) ?? optStr(block.mimeType)
      const name = optStr(att?.name) ?? optStr(block.name)
      const bytes = finiteNumber(att?.bytes) ?? finiteNumber(block.bytes)
      const width = finiteNumber(att?.width) ?? finiteNumber(block.width)
      const height = finiteNumber(att?.height) ?? finiteNumber(block.height)
      const rawOrig = isRecord(att?.originalDimensions)
        ? att.originalDimensions
        : isRecord(block.originalDimensions)
          ? block.originalDimensions
          : undefined
      const origW = rawOrig ? finiteNumber(rawOrig.width) : undefined
      const origH = rawOrig ? finiteNumber(rawOrig.height) : undefined
      const data = typeof block.data === 'string' && block.data.length > 0 ? block.data : undefined
      attachments.push({
        type: 'image',
        ...(attachmentId ? { attachmentId } : {}),
        ...(mediaType ? { mediaType } : {}),
        ...(name ? { name } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(origW !== undefined && origH !== undefined
          ? { originalDimensions: { width: origW, height: origH } }
          : {}),
        ...(data !== undefined ? { data } : {}),
      })
    } else if (block.type === 'file') {
      const att = isRecord(block.attachment) ? block.attachment : undefined
      const attachmentId = optStr(att?.attachmentId) ?? optStr(block.attachmentId)
      const mediaType = optStr(att?.mediaType) ?? optStr(block.mediaType) ?? optStr(block.mimeType)
      const name = optStr(att?.name) ?? optStr(block.name)
      const bytes = finiteNumber(att?.bytes) ?? finiteNumber(block.bytes)
      attachments.push({
        type: 'file',
        ...(attachmentId ? { attachmentId } : {}),
        ...(mediaType ? { mediaType } : {}),
        ...(name ? { name } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
      })
    }
  }
  return attachments.length > 0 ? attachments : undefined
}

interface DshUserContentExtractOptions {
  readonly stripSystemReminders?: boolean
  readonly unwrapFirstUserMessageEnvelope?: boolean
}

function cleanDshUserTextBlock(
  raw: string,
  opts: DshUserContentExtractOptions | undefined,
  state: { unwrappedFirstText: boolean },
): string {
  const stripReminders = opts?.stripSystemReminders !== false
  let cleaned =
    stripReminders && SYSTEM_REMINDER_OPEN_RE.test(raw)
      ? raw.replace(SYSTEM_REMINDER_RE, '').trim()
      : raw
  if (
    opts?.unwrapFirstUserMessageEnvelope === true &&
    !state.unwrappedFirstText &&
    cleaned.trim().length > 0
  ) {
    state.unwrappedFirstText = true
    cleaned = unwrapMetisUserMessageEnvelope(cleaned)
  }
  return cleaned
}

function extractContentPartsFromDshContent(
  content: unknown,
  opts?: DshUserContentExtractOptions,
): MetisPromptContentPart[] | undefined {
  if (!Array.isArray(content)) return undefined
  const parts: MetisPromptContentPart[] = []
  const textState = { unwrappedFirstText: false }
  const toNonNegInt = (v: unknown): number | undefined => {
    const n = finiteNumber(v)
    return n !== undefined && n >= 0 ? Math.floor(n) : undefined
  }
  const toPosInt = (v: unknown): number | undefined => {
    const n = toNonNegInt(v)
    return n !== undefined && n > 0 ? n : undefined
  }
  for (const block of content) {
    if (typeof block === 'string') {
      const cleaned = cleanDshUserTextBlock(block, opts, textState)
      if (cleaned.length > 0) parts.push({ type: 'text', text: cleaned })
      continue
    }
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const cleaned = cleanDshUserTextBlock(block.text, opts, textState)
      if (cleaned.length > 0) parts.push({ type: 'text', text: cleaned })
    } else if (block.type === 'image') {
      const att = isRecord(block.attachment) ? block.attachment : undefined
      const receiptId =
        optStr(att?.attachmentId) ??
        optStr(block.attachmentId) ??
        optStr(att?.receiptId) ??
        optStr(block.receiptId)
      const mimeType = (
        optStr(att?.mediaType) ??
        optStr(block.mediaType) ??
        optStr(block.mimeType) ??
        'image/png'
      ).toLowerCase()
      const name = optStr(att?.name) ?? optStr(block.name) ?? 'image'
      const sizeBytes =
        toNonNegInt(att?.bytes) ??
        toNonNegInt(block.bytes) ??
        toNonNegInt(att?.sizeBytes) ??
        toNonNegInt(block.sizeBytes)
      const width = toPosInt(att?.width) ?? toPosInt(block.width)
      const height = toPosInt(att?.height) ?? toPosInt(block.height)
      const dataBase64 =
        typeof block.data === 'string' && block.data.length > 0 ? block.data : undefined
      parts.push({
        type: 'image',
        name,
        mimeType,
        ...(dataBase64 !== undefined ? { dataBase64 } : {}),
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(receiptId ? { receiptId } : {}),
      })
    } else if (block.type === 'file') {
      const att = isRecord(block.attachment) ? block.attachment : undefined
      const receiptId =
        optStr(att?.attachmentId) ??
        optStr(block.attachmentId) ??
        optStr(att?.receiptId) ??
        optStr(block.receiptId)
      const mimeType = (
        optStr(att?.mediaType) ??
        optStr(block.mediaType) ??
        optStr(block.mimeType) ??
        'application/octet-stream'
      ).toLowerCase()
      const name = optStr(att?.name) ?? optStr(block.name) ?? 'file'
      const sizeBytes =
        toNonNegInt(att?.bytes) ??
        toNonNegInt(block.bytes) ??
        toNonNegInt(att?.sizeBytes) ??
        toNonNegInt(block.sizeBytes)
      parts.push({
        type: 'file',
        name,
        mimeType,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        ...(receiptId ? { receiptId } : {}),
      })
    } else {
      const parsed = parseMetisPromptContentParts([block])
      if (parsed && parsed.length > 0) {
        parts.push(...parsed)
      }
    }
  }
  if (parts.length === 0) return undefined
  if (!parts.some((p) => p.type !== 'text') && parts.length <= 1) {
    return undefined
  }
  return parts
}

function extractTextFromDshContent(
  content: unknown,
  opts?: DshUserContentExtractOptions,
): string {
  const stripReminders = opts?.stripSystemReminders === true
  const unwrapFirst = opts?.unwrapFirstUserMessageEnvelope === true
  const textState = { unwrappedFirstText: false }
  if (typeof content === 'string') {
    if (!stripReminders && !unwrapFirst) return content
    return cleanDshUserTextBlock(content, { stripSystemReminders: stripReminders, unwrapFirstUserMessageEnvelope: unwrapFirst }, textState)
  }
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      const text =
        stripReminders || unwrapFirst
          ? cleanDshUserTextBlock(
              block,
              {
                stripSystemReminders: stripReminders,
                unwrapFirstUserMessageEnvelope: unwrapFirst,
              },
              textState,
            )
          : block
      if (!stripReminders || text.length > 0) parts.push(text)
      continue
    }
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text =
        stripReminders || unwrapFirst
          ? cleanDshUserTextBlock(
              block.text,
              {
                stripSystemReminders: stripReminders,
                unwrapFirstUserMessageEnvelope: unwrapFirst,
              },
              textState,
            )
          : block.text
      if (!stripReminders || text.length > 0) parts.push(text)
    } else if (block.type === 'image') {
      const name = isRecord(block.attachment) ? optStr(block.attachment.name) : undefined
      parts.push(name ? `[image: ${name}]` : '[image]')
    } else if (block.type === 'file') {
      const name = isRecord(block.attachment) ? optStr(block.attachment.name) : undefined
      parts.push(name ? `[file: ${name}]` : '[file]')
    }
  }
  return parts.join('\n')
}

interface ExtractedAssistantParts {
  readonly text: string
  readonly thinking?: string
  readonly toolCalls: ReadonlyArray<{
    readonly callId: string
    readonly name: string
    readonly arguments?: unknown
  }>
}

function extractAssistantParts(content: unknown): ExtractedAssistantParts {
  if (typeof content === 'string') {
    return { text: content, toolCalls: [] }
  }
  if (!Array.isArray(content)) {
    return { text: '', toolCalls: [] }
  }
  const textParts: string[] = []
  const thinkingParts: string[] = []
  const toolCalls: Array<{
    readonly callId: string
    readonly name: string
    readonly arguments?: unknown
  }> = []

  for (const block of content) {
    if (typeof block === 'string') {
      textParts.push(block)
      continue
    }
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (
      (block.type === 'reasoning' || block.type === 'thinking') &&
      typeof block.text === 'string'
    ) {
      thinkingParts.push(block.text)
    } else if (block.type === 'tool-call' || block.type === 'tool_use') {
      const callId = optStr(block.id) ?? optStr(block.callId)
      const name = optStr(block.name)
      if (callId && name) {
        toolCalls.push({
          callId,
          name,
          arguments: block.arguments ?? block.input,
        })
      }
    }
  }

  const thinking = thinkingParts.join('\n').trim()
  return {
    text: textParts.join(''),
    ...(thinking.length > 0 ? { thinking } : {}),
    toolCalls,
  }
}

function extractSystemReminderText(text: string): string | undefined {
  SYSTEM_REMINDER_RE.lastIndex = 0
  const matches: string[] = []
  let match: RegExpExecArray | null
  while ((match = SYSTEM_REMINDER_RE.exec(text)) !== null) {
    const inner = match[1]?.trim()
    if (inner) matches.push(inner)
  }
  if (matches.length === 0) return undefined
  return matches.join('\n')
}

function formatMetisChildNotificationDetail(reminderText: string): string {
  METIS_CHILD_NOTIFICATION_BLOCK_RE.lastIndex = 0
  const blocks: string[] = []
  let match: RegExpExecArray | null
  while ((match = METIS_CHILD_NOTIFICATION_BLOCK_RE.exec(reminderText)) !== null) {
    const inner = match[1]?.trim()
    if (inner) blocks.push(inner)
  }
  if (blocks.length > 0) {
    return blocks.join('\n\n')
  }
  return reminderText
    .replace(/<\/?METIS_CHILD_NOTIFICATION\b[^>]*>/gi, '')
    .trim()
}

/**
 * Normalize DSH session log events (raw `SessionEvent` or `SessionEventEntry`
 * `{ type: 'event', event }` wrappers) into unified `MetisSessionEvent` items.
 * Strictly preserves numeric `seq`, `timestampMs`, and `protocol: 'dsh'`.
 */
export function normalizeDshEventsToMetis(
  sessionId: string,
  rawEvents: readonly unknown[],
  opts: NormalizeDshEventsOptions = {},
): MetisSessionEvent[] {
  if (!Array.isArray(rawEvents)) return []
  const fallbackNowMs = opts.fallbackNowMs ?? Date.now
  const unwrapped: UnwrappedDshEvent[] = []
  for (let i = 0; i < rawEvents.length; i += 1) {
    const item = unwrapDshEvent(rawEvents[i], i + 1, fallbackNowMs)
    if (item) unwrapped.push(item)
  }

  // Track tool/call IDs that already have dedicated `tool/call` events so we
  // don't emit duplicate tool_call entries when assistant/message also carries
  // `tool-call` content blocks.
  const dedicatedToolCallIds = new Set<string>()
  for (const ev of unwrapped) {
    if (ev.type === 'tool/call' && isRecord(ev.data)) {
      const callId = optStr(ev.data.callId) ?? optStr(ev.data.id)
      if (callId) dedicatedToolCallIds.add(callId)
    }
  }

  const toolNameByCallId = new Map<string, string>()
  const toolContextByCallId = new Map<
    string,
    {
      readonly rawInput?: unknown
      readonly structuredInput?: Record<string, unknown>
      readonly locations?: readonly MetisToolLocation[]
      readonly command?: string
      readonly summary?: string
      readonly brief?: string
      readonly startedAtMs?: number
      readonly mcpServer?: string
      readonly mcpTool?: string
      readonly mcpSemanticKind?: MetisMcpSemanticKind
      readonly isLazyCall?: boolean
    }
  >()
  const commandNameById = new Map<string, string>()
  const commandArgsById = new Map<string, string>()
  const out: MetisSessionEvent[] = []
  let prevEventSeq = 0

  for (const ev of unwrapped) {
    const seq = ev.seq > prevEventSeq ? ev.seq : prevEventSeq + 1
    prevEventSeq = seq
    const base: MetisSessionEventBase = {
      seq,
      sessionId,
      protocol: 'dsh',
      timestampMs: ev.timestampMs,
    }
    const data = isRecord(ev.data) ? ev.data : {}

    switch (ev.type) {
      case 'user/message': {
        const msg = isRecord(data.message) ? data.message : data
        const source = isRecord(msg.source) ? msg.source : undefined
        const sourceKind = optStr(source?.kind)
        const sourceForm = optStr(source?.form)
        const rawText = extractTextFromDshContent(msg.content ?? data.text)
        const trimmed = rawText.trim()

        // System reminder wrapped in <system-reminder> tags -> execution context / system_notice
        let userText = rawText
        let sawExecutionContext = false
        if (SYSTEM_REMINDER_OPEN_RE.test(trimmed)) {
          const stripped = trimmed.replace(SYSTEM_REMINDER_RE, '').trim()
          const reminderBlocks = extractAllSystemReminderBlocks(trimmed)
          for (const blockInner of reminderBlocks) {
            const parsedExecList = parseExecutionContextEnvelopes(blockInner)
            if (parsedExecList.length > 0) {
              sawExecutionContext = true
              for (const parsedExec of parsedExecList) {
                const shouldEmitNotice =
                  !stripped ||
                  parsedExec.kind === 'work_transition' ||
                  parsedExec.kind === 'review_feedback' ||
                  parsedExec.kind === 'missing_outputs_nudge' ||
                  parsedExec.kind === 'shaping_contract_nudge' ||
                  parsedExec.kind === 'integration_rebase' ||
                  parsedExec.kind === 'in_place_attribution' ||
                  parsedExec.kind === 'skill_invocation'
                if (shouldEmitNotice) {
                  const notice = formatExecutionContextSystemNotice(parsedExec)
                  out.push({
                    ...base,
                    kind: 'system_notice',
                    label: notice.label,
                    detail: notice.detail,
                    form: 'notice',
                  })
                }
              }
              continue
            }
            if (METIS_CHILD_NOTIFICATION_STRICT_ENVELOPE_RE.test(blockInner)) {
              out.push({
                ...base,
                kind: 'system_notice',
                label: 'system',
                detail: formatMetisChildNotificationDetail(blockInner),
                subagentRole: 'system',
              })
              continue
            }
            if (!stripped) {
              out.push({
                ...base,
                kind: 'system_notice',
                label: sourceKind ?? 'system-reminder',
                detail: blockInner,
                form: sourceForm ?? 'notice',
              })
            }
          }
          if (!stripped) {
            if (reminderBlocks.length === 0) {
              const reminderDetail = extractSystemReminderText(trimmed) ?? trimmed
              out.push({
                ...base,
                kind: 'system_notice',
                label: sourceKind ?? 'system-reminder',
                detail: reminderDetail,
                form: sourceForm ?? 'notice',
              })
            }
            break
          }
          userText = Array.isArray(msg.content)
            ? extractTextFromDshContent(msg.content, {
                stripSystemReminders: true,
                unwrapFirstUserMessageEnvelope: sawExecutionContext,
              }).trim()
            : sawExecutionContext
              ? unwrapMetisUserMessageEnvelope(stripped)
              : stripped
        }

        // Non-human injected contexts (notice/snapshot/instructions/catalog/relay/recall)
        const isSyntheticSource =
          sourceForm !== undefined ||
          (sourceKind !== undefined &&
            sourceKind !== 'user' &&
            sourceKind !== 'user-rpc' &&
            sourceKind !== 'retry' &&
            sourceKind !== 'retry-rpc')

        if (isSyntheticSource) {
          const summary = optStr(source?.summary)
          const detail = summary ?? trimmed
          if (detail.length > 0) {
            out.push({
              ...base,
              kind: 'system_notice',
              label: sourceKind ?? 'system',
              detail,
              ...(sourceForm ? { form: sourceForm } : {}),
            })
          }
          break
        }

        const id = optStr(msg.id)
        const mode = parseHostPromptDeliveryMode(data.mode ?? source?.delivery)
        const attachments = extractAttachmentsFromDshContent(msg.content)
        const contentParts = extractContentPartsFromDshContent(msg.content, {
          stripSystemReminders: true,
          unwrapFirstUserMessageEnvelope: sawExecutionContext,
        })
        out.push({
          ...base,
          kind: 'user_message',
          ...(id ? { id } : {}),
          text: userText,
          ...(attachments !== undefined ? { attachments } : {}),
          ...(contentParts !== undefined ? { contentParts } : {}),
          ...(mode ? { mode } : {}),
        })
        break
      }

      case 'assistant/message': {
        const msg = isRecord(data.message) ? data.message : data
        const parts = extractAssistantParts(msg.content ?? data.text)
        const id = optStr(msg.id)
        const usage = isRecord(data.usage) ? data.usage : undefined
        const reasoningTokens = finiteNumber(usage?.reasoningTokens ?? data.reasoningTokens)
        const turnNumber = finiteNumber(data.turn ?? data.turnNumber)

        if (parts.text.length > 0 || parts.thinking !== undefined || parts.toolCalls.length === 0) {
          out.push({
            ...base,
            kind: 'assistant_message',
            ...(id ? { id } : {}),
            text: parts.text,
            ...(parts.thinking !== undefined ? { thinking: parts.thinking } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            ...(turnNumber !== undefined ? { turnNumber } : {}),
          })
        }

        for (const tc of parts.toolCalls) {
          toolNameByCallId.set(tc.callId, tc.name)
          const structuredInput = parseStructuredToolInput(tc.arguments)
          const parsedMcp = parseMcpToolCall({
            name: tc.name,
            ...(tc.arguments !== undefined ? { rawInput: tc.arguments } : {}),
            ...(structuredInput ? { structuredInput } : {}),
            knownMcpServers: opts.knownMcpServers ?? BUILTIN_KNOWN_MCP_SERVERS,
          })
          const priorCtx = toolContextByCallId.get(tc.callId)
          const isBareWorkTool =
            !parsedMcp.isMcp &&
            !parsedMcp.mcpServer &&
            !priorCtx?.mcpServer &&
            isBareMetisWorkToolName(tc.name)
          const mcpServer =
            parsedMcp.mcpServer ??
            priorCtx?.mcpServer ??
            (isBareWorkTool ? METIS_WORK_MCP_SERVER : undefined)
          const mcpTool =
            parsedMcp.mcpTool ??
            priorCtx?.mcpTool ??
            (isBareWorkTool ? tc.name.trim().toLowerCase() : undefined)
          const isLazyCall = parsedMcp.isLazyCall || priorCtx?.isLazyCall === true
          const isMcpCall =
            parsedMcp.isMcp ||
            Boolean(mcpServer || mcpTool || priorCtx?.mcpServer || priorCtx?.mcpTool)
          const {
            currentRawInput,
            effectiveRawInput,
            effectiveStructuredInput,
            briefStructuredInput,
          } = resolveNormalizedToolInputs({
            rawInput: tc.arguments,
            structuredInput,
            parsedMcp,
            isMcp: isMcpCall,
            isLazyCall,
            priorRawInput: priorCtx?.rawInput,
            priorStructuredInput: priorCtx?.structuredInput,
          })
          const emittedRawInput = sanitizeEmittedMcpRawInput(
            tc.arguments,
            structuredInput,
            isMcpCall,
            isLazyCall,
          )
          const mcpToolLower = mcpTool?.trim().toLowerCase()
          const isDshManagement =
            isSubagentManagementToolName(tc.name) ||
            (isMetisAgentsMcpServer(mcpServer) &&
              (mcpToolLower === 'agent_status' || mcpToolLower === 'agent_cancel'))
          const isDshDelegation =
            !isDshManagement &&
            Boolean(
              (isMetisAgentsMcpServer(mcpServer) &&
                (mcpToolLower === 'agent_spawn' || mcpToolLower === 'agent_send')) ||
                ((!mcpServer || isMetisAgentsMcpServer(mcpServer)) &&
                  /(?:^|[:/._-])(agent_spawn|agent_send)$/i.test(tc.name.trim())),
            )
          const isAgentSendInput =
            isDshDelegation &&
            (mcpToolLower === 'agent_send' || /(?:^|[:/._-])agent_send$/i.test(tc.name.trim()))
          const delegatedChildSessionId = isAgentSendInput
            ? extractDelegatedChildIdFromOutput(effectiveStructuredInput, undefined)
            : undefined
          const isSubagent = isDshDelegation ? true : undefined
          const forceMcpKind =
            (parsedMcp.isMcp || Boolean(mcpTool)) &&
            !mcpServer &&
            !isMcpPrefixedToolName(tc.name) &&
            !isLazyMcpToolName(tc.name)
          const toolKind = classifyMetisToolKind({
            name: tc.name,
            ...(forceMcpKind ? { rawKind: 'mcp' } : {}),
            ...(isSubagent !== undefined ? { isSubagent } : {}),
            ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
            ...(mcpServer ? { mcpServer } : {}),
          })
          const mcpSemanticKind: MetisMcpSemanticKind | undefined =
            toolKind === 'mcp'
              ? (classifyMcpSemanticKind({
                  ...(mcpServer ? { mcpServer } : {}),
                  ...(mcpTool ? { mcpTool } : {}),
                  isLazyCall,
                  ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
                  ...(parsedMcp.explicitSemanticKind
                    ? { explicitSemanticKind: parsedMcp.explicitSemanticKind }
                    : {}),
                }) ?? priorCtx?.mcpSemanticKind)
              : undefined
          const locations = extractToolLocations(
            undefined,
            undefined,
            effectiveRawInput,
            effectiveStructuredInput,
          )
          const diff = isMetisWorkMcpServer(mcpServer)
            ? undefined
            : extractToolDiffPreview({
                rawInput: effectiveRawInput,
                structuredInput: effectiveStructuredInput,
                name: tc.name,
                toolKind,
                ...(mcpTool ? { mcpTool } : {}),
                ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
                fallbackPath: locations[0]?.path,
              })
          if (
            diff?.path &&
            locations.length < MAX_TOOL_LOCATIONS &&
            !locations.some((loc) => loc.path === diff.path)
          ) {
            locations.push({ path: diff.path })
          }
          const command = extractToolCommand({
            structuredInput: effectiveStructuredInput,
            toolKind: mcpSemanticKind ?? toolKind,
          })
          const startedAtMs = priorCtx?.startedAtMs ?? ev.timestampMs
          const brief =
            extractToolBrief({
              explicitBrief: parsedMcp.toolSummary,
              structuredInput: briefStructuredInput,
              command,
              name: tc.name,
              ...(mcpServer ? { mcpServer } : {}),
              ...(mcpTool ? { mcpTool } : {}),
            }) ?? priorCtx?.brief
          toolContextByCallId.set(tc.callId, {
            ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
            ...(effectiveStructuredInput ? { structuredInput: effectiveStructuredInput } : {}),
            ...(locations.length > 0 ? { locations } : {}),
            ...(command ? { command } : {}),
            ...(brief ? { brief } : {}),
            startedAtMs,
            ...(mcpServer ? { mcpServer } : {}),
            ...(mcpTool ? { mcpTool } : {}),
            ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
            ...(isLazyCall ? { isLazyCall: true } : {}),
          })
          if (!dedicatedToolCallIds.has(tc.callId)) {
            const inputPreview = stringifyPreview(currentRawInput)
            const viewPayload = buildMetisToolViewPayload({
              name: tc.name,
              toolKind,
              status: 'running',
              ...(brief ? { brief } : {}),
              ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
              ...(effectiveStructuredInput ? { structuredInput: effectiveStructuredInput } : {}),
              locations,
              ...(command ? { command } : {}),
              ...(mcpServer ? { mcpServer } : {}),
              ...(mcpTool ? { mcpTool } : {}),
              ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
              ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
            })
            out.push({
              ...base,
              kind: 'tool_call',
              callId: tc.callId,
              name: tc.name,
              toolKind,
              ...(brief ? { brief } : {}),
              startedAtMs,
              status: 'running',
              ...(inputPreview ? { inputPreview } : {}),
              ...(viewPayload !== undefined ? { viewPayload } : {}),
              ...(emittedRawInput !== undefined ? { rawInput: emittedRawInput } : {}),
              ...(locations.length > 0 ? { locations } : {}),
              ...(diff ? { diff } : {}),
              ...(command ? { command } : {}),
              ...(mcpServer ? { mcpServer } : {}),
              ...(mcpTool ? { mcpTool } : {}),
              ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
              ...(isSubagent !== undefined ? { isSubagent } : {}),
              ...(delegatedChildSessionId
                ? { childSessionId: delegatedChildSessionId, delegatedChildSessionId }
                : {}),
            })
          }
        }
        break
      }

      case 'tool/call': {
        const meta = isRecord(data.meta) ? data.meta : undefined
        const callId = optStr(data.callId) ?? optStr(data.id) ?? `tool-${ev.seq}`
        const name = optStr(data.name) ?? 'tool'
        toolNameByCallId.set(callId, name)
        const rawInput = data.arguments !== undefined ? data.arguments : data.input
        const structuredInput = parseStructuredToolInput(rawInput)
        const { explicitServer, explicitTool, meta: rawToolMeta } = extractMcpToolCallMeta(data)
        const parsedMcp = parseMcpToolCall({
          name,
          ...(rawInput !== undefined ? { rawInput } : {}),
          ...(structuredInput ? { structuredInput } : {}),
          ...(explicitServer ? { explicitServer } : {}),
          ...(explicitTool ? { explicitTool } : {}),
          ...(rawToolMeta ? { meta: rawToolMeta } : {}),
          knownMcpServers: opts.knownMcpServers ?? BUILTIN_KNOWN_MCP_SERVERS,
        })
        const priorCtx = toolContextByCallId.get(callId)
        const isBareWorkTool =
          !parsedMcp.isMcp &&
          !parsedMcp.mcpServer &&
          !priorCtx?.mcpServer &&
          isBareMetisWorkToolName(name)
        const mcpServer =
          parsedMcp.mcpServer ??
          priorCtx?.mcpServer ??
          (isBareWorkTool ? METIS_WORK_MCP_SERVER : undefined)
        const mcpTool =
          parsedMcp.mcpTool ??
          priorCtx?.mcpTool ??
          (isBareWorkTool ? name.trim().toLowerCase() : undefined)
        const isLazyCall = parsedMcp.isLazyCall || priorCtx?.isLazyCall === true
        const isMcpCall =
          parsedMcp.isMcp ||
          Boolean(mcpServer || mcpTool || priorCtx?.mcpServer || priorCtx?.mcpTool)
        const {
          currentRawInput,
          effectiveRawInput,
          effectiveStructuredInput,
          briefStructuredInput,
        } = resolveNormalizedToolInputs({
          rawInput,
          structuredInput,
          parsedMcp,
          isMcp: isMcpCall,
          isLazyCall,
          priorRawInput: priorCtx?.rawInput,
          priorStructuredInput: priorCtx?.structuredInput,
        })
        const emittedRawInput = sanitizeEmittedMcpRawInput(
          rawInput,
          structuredInput,
          isMcpCall,
          isLazyCall,
        )
        const inputPreview = stringifyPreview(currentRawInput)
        const summary = optStr(data.summary) ?? optStr(data.title)
        const parentToolCallId = optStr(data.parentToolCallId) ?? optStr(meta?.parentToolCallId)

        const rawOriginChildId =
          optStr(data.originChildSessionId) ?? optStr(meta?.originChildSessionId)
        let isSubagent: boolean | undefined
        let delegatedChildSessionId: string | undefined
        let originChildSessionId: string | undefined
        let childSessionId: string | undefined

        if (rawOriginChildId && rawOriginChildId !== sessionId) {
          originChildSessionId = rawOriginChildId
          isSubagent = false
          childSessionId = rawOriginChildId
        } else {
          const mcpToolLower = mcpTool?.trim().toLowerCase()
          const isDshManagement =
            isSubagentManagementToolName(name) ||
            (isMetisAgentsMcpServer(mcpServer) &&
              (mcpToolLower === 'agent_status' || mcpToolLower === 'agent_cancel'))
          const isDshDelegation =
            !isDshManagement &&
            Boolean(
              (isMetisAgentsMcpServer(mcpServer) &&
                (mcpToolLower === 'agent_spawn' || mcpToolLower === 'agent_send')) ||
                ((!mcpServer || isMetisAgentsMcpServer(mcpServer)) &&
                  /(?:^|[:/._-])(agent_spawn|agent_send)$/i.test(name.trim())),
            )
          const isAgentSendInput =
            isDshDelegation &&
            (/(?:^|[:/._-])agent_send$/i.test(name.trim()) || mcpToolLower === 'agent_send')
          if (!isDshManagement) {
            const rawDelegatedId =
              optStr(data.delegatedChildSessionId) ??
              optStr(meta?.delegatedChildSessionId) ??
              optStr(meta?.childSessionId) ??
              optStr(data.childSessionId) ??
              (isAgentSendInput
                ? extractDelegatedChildIdFromOutput(effectiveStructuredInput, undefined)
                : undefined)
            if (
              data.isSubagent === true ||
              meta?.isSubagent === true ||
              isDshDelegation ||
              rawDelegatedId !== undefined
            ) {
              isSubagent = true
              if (rawDelegatedId) {
                delegatedChildSessionId = rawDelegatedId
                childSessionId = rawDelegatedId
              }
            }
          }
        }

        const rawToolKind = optStr(data.toolKind) ?? optStr(data.kind)
        const forceMcpKind =
          isMcpCall &&
          !mcpServer &&
          !isMcpPrefixedToolName(name) &&
          !isLazyMcpToolName(name)
        const toolKind = classifyMetisToolKind({
          name,
          ...(forceMcpKind
            ? { rawKind: 'mcp' }
            : rawToolKind
              ? { rawKind: rawToolKind }
              : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
          ...(mcpServer ? { mcpServer } : {}),
        })
        const mcpSemanticKind: MetisMcpSemanticKind | undefined =
          toolKind === 'mcp'
            ? (classifyMcpSemanticKind({
                ...(mcpServer ? { mcpServer } : {}),
                ...(mcpTool ? { mcpTool } : {}),
                ...(rawToolKind ? { rawKind: rawToolKind } : {}),
                isLazyCall,
                ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
                ...(parsedMcp.explicitSemanticKind
                  ? { explicitSemanticKind: parsedMcp.explicitSemanticKind }
                  : {}),
              }) ?? priorCtx?.mcpSemanticKind)
            : undefined
        const locations = extractToolLocations(
          data.locations ?? meta?.locations,
          undefined,
          effectiveRawInput,
          effectiveStructuredInput,
        )
        const diff = isMetisWorkMcpServer(mcpServer)
          ? undefined
          : extractToolDiffPreview({
              explicitDiff: data.diff ?? meta?.diff,
              rawInput: effectiveRawInput,
              structuredInput: effectiveStructuredInput,
              name,
              toolKind,
              ...(mcpTool ? { mcpTool } : {}),
              ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
              fallbackPath: locations[0]?.path,
            })
        if (
          diff?.path &&
          locations.length < MAX_TOOL_LOCATIONS &&
          !locations.some((loc) => loc.path === diff.path)
        ) {
          locations.push({ path: diff.path })
        }
        const command = extractToolCommand({
          explicitCommand: data.command,
          structuredInput: effectiveStructuredInput,
          toolKind: mcpSemanticKind ?? toolKind,
        })
        const startedAtMs =
          priorCtx?.startedAtMs ??
          finiteNumber(data.startedAtMs) ??
          finiteNumber(meta?.startedAtMs) ??
          ev.timestampMs
        const brief =
          extractToolBrief({
            explicitBrief:
              data.brief ??
              meta?.brief ??
              data.description ??
              meta?.description ??
              parsedMcp.toolSummary,
            structuredInput: briefStructuredInput,
            title: data.title,
            summary,
            command,
            name,
            ...(mcpServer ? { mcpServer } : {}),
            ...(mcpTool ? { mcpTool } : {}),
          }) ?? priorCtx?.brief
        const viewPayload =
          parseMetisToolViewPayload(data.viewPayload ?? meta?.viewPayload) ??
          buildMetisToolViewPayload({
            name,
            toolKind,
            status: 'running',
            ...(summary ? { summary } : {}),
            ...(brief ? { brief } : {}),
            ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
            ...(effectiveStructuredInput ? { structuredInput: effectiveStructuredInput } : {}),
            ...(data.diff !== undefined
              ? { explicitDiff: data.diff }
              : meta?.diff !== undefined
                ? { explicitDiff: meta.diff }
                : {}),
            locations,
            ...(command ? { command } : {}),
            ...(optStr(data.cwd) ?? optStr(meta?.cwd) ? { cwd: optStr(data.cwd) ?? optStr(meta?.cwd) } : {}),
            ...(mcpServer ? { mcpServer } : {}),
            ...(mcpTool ? { mcpTool } : {}),
            ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
            ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
          })
        toolContextByCallId.set(callId, {
          ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
          ...(effectiveStructuredInput ? { structuredInput: effectiveStructuredInput } : {}),
          ...(locations.length > 0 ? { locations } : {}),
          ...(command ? { command } : {}),
          ...(summary ? { summary } : {}),
          ...(brief ? { brief } : {}),
          startedAtMs,
          ...(mcpServer ? { mcpServer } : {}),
          ...(mcpTool ? { mcpTool } : {}),
          ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
          ...(isLazyCall ? { isLazyCall: true } : {}),
        })

        out.push({
          ...base,
          kind: 'tool_call',
          callId,
          name,
          toolKind,
          ...(summary ? { summary } : {}),
          ...(brief ? { brief } : {}),
          startedAtMs,
          status: 'running',
          ...(inputPreview ? { inputPreview } : {}),
          ...(viewPayload !== undefined ? { viewPayload } : {}),
          ...(emittedRawInput !== undefined ? { rawInput: emittedRawInput } : {}),
          ...(locations.length > 0 ? { locations } : {}),
          ...(diff ? { diff } : {}),
          ...(command ? { command } : {}),
          ...(mcpServer ? { mcpServer } : {}),
          ...(mcpTool ? { mcpTool } : {}),
          ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
          ...(parentToolCallId ? { parentToolCallId } : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(childSessionId ? { childSessionId } : {}),
          ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
          ...(originChildSessionId ? { originChildSessionId } : {}),
        })
        break
      }

      case 'tool/result': {
        const msg = isRecord(data.message) ? data.message : undefined
        const msgSource = isRecord(msg?.source) ? msg.source : undefined
        const meta = isRecord(data.meta) ? data.meta : undefined
        const callId =
          optStr(msg?.toolCallId) ??
          optStr(msgSource?.callId) ??
          optStr(data.callId) ??
          `tool-${ev.seq}`
        const name = optStr(data.name) ?? toolNameByCallId.get(callId) ?? 'tool'
        const isError = Boolean(msg?.isError === true || data.isError === true || isRecord(data.error))
        const errorReason = isRecord(data.error) ? optStr(data.error.reason) : undefined
        const rawOutput =
          msg?.content !== undefined
            ? msg.content
            : data.content !== undefined
              ? data.content
              : data.output
        const fullOutputText = extractFullOutputText(rawOutput) ?? errorReason
        const outputPreview = stringifyPreview(rawOutput) ?? errorReason
        const outputTail = extractOutputTail({
          explicitOutputTail: data.outputTail ?? meta?.outputTail,
          fullOutputText,
        })
        const durationMs = finiteNumber(meta?.durationMs) ?? finiteNumber(data.durationMs)
        const exitCode = finiteNumber(meta?.exitCode) ?? finiteNumber(data.exitCode)
        const parentToolCallId = optStr(meta?.parentToolCallId) ?? optStr(data.parentToolCallId)
        const priorCtx = toolContextByCallId.get(callId)

        const { explicitServer, explicitTool, meta: rawToolMeta } = extractMcpToolCallMeta(data)
        const parsedMcp = parseMcpToolCall({
          name,
          ...(explicitServer ? { explicitServer } : {}),
          ...(explicitTool ? { explicitTool } : {}),
          ...(rawToolMeta ? { meta: rawToolMeta } : {}),
          knownMcpServers: opts.knownMcpServers ?? BUILTIN_KNOWN_MCP_SERVERS,
        })
        const isBareWorkTool =
          !parsedMcp.isMcp &&
          !parsedMcp.mcpServer &&
          !priorCtx?.mcpServer &&
          isBareMetisWorkToolName(name)
        const mcpServer =
          parsedMcp.mcpServer ??
          priorCtx?.mcpServer ??
          (isBareWorkTool ? METIS_WORK_MCP_SERVER : undefined)
        const mcpTool =
          parsedMcp.mcpTool ??
          priorCtx?.mcpTool ??
          (isBareWorkTool ? name.trim().toLowerCase() : undefined)
        const mcpToolLower = mcpTool?.trim().toLowerCase()
        const isLazyCall = parsedMcp.isLazyCall || priorCtx?.isLazyCall === true

        const rawOriginChildId =
          optStr(meta?.originChildSessionId) ?? optStr(data.originChildSessionId)
        let isSubagent: boolean | undefined
        let delegatedChildSessionId: string | undefined
        let originChildSessionId: string | undefined
        let childSessionId: string | undefined

        if (rawOriginChildId && rawOriginChildId !== sessionId) {
          originChildSessionId = rawOriginChildId
          isSubagent = false
          childSessionId = rawOriginChildId
        } else {
          const isDshManagement =
            isSubagentManagementToolName(name) ||
            (isMetisAgentsMcpServer(mcpServer) &&
              (mcpToolLower === 'agent_status' || mcpToolLower === 'agent_cancel'))
          const isMetisDshDelegation =
            !isDshManagement &&
            Boolean(
              (isMetisAgentsMcpServer(mcpServer) &&
                (mcpToolLower === 'agent_spawn' || mcpToolLower === 'agent_send')) ||
                ((!mcpServer || isMetisAgentsMcpServer(mcpServer)) &&
                  /(?:^|[:/._-])(agent_spawn|agent_send)$/i.test(name.trim())),
            )
          const isDshDelegation =
            !isDshManagement && (isMetisDshDelegation || isSubagentDelegationToolName(name))
          const isAgentSendResult =
            isMetisDshDelegation &&
            (mcpToolLower === 'agent_send' || /(?:^|[:/._-])agent_send$/i.test(name.trim()))
          if (!isDshManagement) {
            const rawDelegatedId =
              optStr(meta?.delegatedChildSessionId) ??
              optStr(data.delegatedChildSessionId) ??
              optStr(meta?.childSessionId) ??
              optStr(meta?.sessionId) ??
              optStr(data.childSessionId) ??
              (isDshDelegation
                ? (extractDelegatedChildIdFromOutput(rawOutput, undefined) ??
                  (isAgentSendResult
                    ? extractDelegatedChildIdFromOutput(priorCtx?.structuredInput, undefined)
                    : undefined))
                : undefined)
            if (
              meta?.isSubagent === true ||
              data.isSubagent === true ||
              isMetisDshDelegation ||
              rawDelegatedId !== undefined
            ) {
              isSubagent = true
              if (rawDelegatedId) {
                delegatedChildSessionId = rawDelegatedId
                childSessionId = rawDelegatedId
              }
            }
          }
        }
        const rawToolKind = optStr(data.toolKind) ?? optStr(meta?.toolKind)
        const isMcpCall =
          parsedMcp.isMcp ||
          Boolean(mcpServer || mcpTool || priorCtx?.mcpServer || priorCtx?.mcpTool)
        const forceMcpKind =
          isMcpCall &&
          !mcpServer &&
          !isMcpPrefixedToolName(name) &&
          !isLazyMcpToolName(name)
        const toolKind = classifyMetisToolKind({
          name,
          ...(forceMcpKind
            ? { rawKind: 'mcp' }
            : rawToolKind
              ? { rawKind: rawToolKind }
              : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
          ...(mcpServer ? { mcpServer } : {}),
        })
        const mcpSemanticKind: MetisMcpSemanticKind | undefined =
          toolKind === 'mcp'
            ? (classifyMcpSemanticKind({
                ...(mcpServer ? { mcpServer } : {}),
                ...(mcpTool ? { mcpTool } : {}),
                ...(rawToolKind ? { rawKind: rawToolKind } : {}),
                isLazyCall,
                ...(parsedMcp.annotations ? { annotations: parsedMcp.annotations } : {}),
                ...(parsedMcp.explicitSemanticKind
                  ? { explicitSemanticKind: parsedMcp.explicitSemanticKind }
                  : {}),
              }) ?? priorCtx?.mcpSemanticKind)
            : undefined
        const locations = extractToolLocations(
          meta?.locations ?? data.locations,
          undefined,
          undefined,
          undefined,
        )
        const diff = isMetisWorkMcpServer(mcpServer)
          ? undefined
          : extractToolDiffPreview({
              explicitDiff: meta?.diff ?? data.diff,
              name,
              toolKind,
              ...(mcpTool ? { mcpTool } : {}),
              ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
              fallbackPath: locations[0]?.path,
            })
        if (
          diff?.path &&
          locations.length < MAX_TOOL_LOCATIONS &&
          !locations.some((loc) => loc.path === diff.path)
        ) {
          locations.push({ path: diff.path })
        }
        const effectiveLocations = locations.length > 0 ? locations : (priorCtx?.locations ?? [])
        const startedAtMs =
          priorCtx?.startedAtMs ??
          finiteNumber(meta?.startedAtMs) ??
          finiteNumber(data.startedAtMs) ??
          ev.timestampMs
        const brief =
          extractToolBrief({
            explicitBrief:
              data.brief ??
              meta?.brief ??
              data.description ??
              meta?.description ??
              parsedMcp.toolSummary,
            structuredInput: priorCtx?.structuredInput,
            summary: priorCtx?.summary,
            command: priorCtx?.command,
            name,
            ...(mcpServer ? { mcpServer } : {}),
            ...(mcpTool ? { mcpTool } : {}),
          }) ?? priorCtx?.brief
        const viewPayload =
          parseMetisToolViewPayload(data.viewPayload ?? meta?.viewPayload) ??
          buildMetisToolViewPayload({
            name,
            toolKind,
            status: isError ? 'error' : 'done',
            ...(priorCtx?.summary ? { summary: priorCtx.summary } : {}),
            ...(brief ? { brief } : {}),
            ...(priorCtx?.rawInput !== undefined ? { rawInput: priorCtx.rawInput } : {}),
            ...(priorCtx?.structuredInput ? { structuredInput: priorCtx.structuredInput } : {}),
            ...(rawOutput !== undefined ? { rawOutput } : {}),
            ...(fullOutputText !== undefined ? { fullOutputText } : {}),
            ...(meta?.diff !== undefined
              ? { explicitDiff: meta.diff }
              : data.diff !== undefined
                ? { explicitDiff: data.diff }
                : {}),
            locations: effectiveLocations,
            ...(priorCtx?.command ? { command: priorCtx.command } : {}),
            ...(optStr(meta?.cwd) ?? optStr(data.cwd)
              ? { cwd: optStr(meta?.cwd) ?? optStr(data.cwd) }
              : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(mcpServer ? { mcpServer } : {}),
            ...(mcpTool ? { mcpTool } : {}),
            ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
            ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
          })

        out.push({
          ...base,
          kind: 'tool_call',
          callId,
          name,
          toolKind,
          ...(brief ? { brief } : {}),
          startedAtMs,
          status: isError ? 'error' : 'done',
          ...(outputPreview ? { outputPreview } : {}),
          ...(outputTail !== undefined ? { outputTail } : {}),
          ...(viewPayload !== undefined ? { viewPayload } : {}),
          ...(rawOutput !== undefined ? { rawOutput } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(locations.length > 0 ? { locations } : {}),
          ...(diff ? { diff } : {}),
          ...(mcpServer ? { mcpServer } : {}),
          ...(mcpTool ? { mcpTool } : {}),
          ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
          ...(parentToolCallId ? { parentToolCallId } : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(childSessionId ? { childSessionId } : {}),
          ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
          ...(originChildSessionId ? { originChildSessionId } : {}),
        })
        break
      }

      case 'command/run': {
        const commandId = optStr(data.commandId)
        const rawName = optStr(data.name) ?? 'command'
        const name = stripLeadingSlash(rawName)
        if (commandId) commandNameById.set(commandId, name)
        const args = typeof data.args === 'string' && data.args.length > 0 ? data.args : undefined
        if (commandId && args !== undefined) commandArgsById.set(commandId, args)
        const commandCategory =
          parseMetisCommandCategory(data.commandCategory) ?? classifyMetisCommandCategory(name)
        out.push({
          ...base,
          kind: 'command_receipt',
          ...(commandId ? { commandId } : {}),
          name,
          ...(args !== undefined ? { args, commandArgs: args } : {}),
          commandCategory,
          status: 'running',
        })
        break
      }

      case 'command/done': {
        const commandId = optStr(data.commandId)
        const rawName =
          optStr(data.name) ?? (commandId ? commandNameById.get(commandId) : undefined) ?? 'command'
        const name = stripLeadingSlash(rawName)
        const args =
          (typeof data.args === 'string' && data.args.length > 0 ? data.args : undefined) ??
          (commandId ? commandArgsById.get(commandId) : undefined)
        const commandCategory =
          parseMetisCommandCategory(data.commandCategory) ?? classifyMetisCommandCategory(name)
        const isError = data.kind === 'error' || data.status === 'error'
        const text = typeof data.text === 'string' ? data.text : undefined
        out.push({
          ...base,
          kind: 'command_receipt',
          ...(commandId ? { commandId } : {}),
          name,
          ...(args !== undefined ? { args, commandArgs: args } : {}),
          commandCategory,
          status: isError ? 'error' : 'success',
          ...(text !== undefined ? { text } : {}),
        })
        break
      }

      case 'turn/end': {
        const reason = data.reason
        let stopReason: string | undefined
        let error: string | undefined
        if (typeof reason === 'string') {
          stopReason = optStr(reason)
        } else if (isRecord(reason)) {
          stopReason = optStr(reason.kind)
          if (reason.kind === 'error' && isRecord(reason.error)) {
            error = optStr(reason.error.message)
          } else if (typeof reason.error === 'string') {
            error = optStr(reason.error)
          }
        }
        if (error === undefined && typeof data.error === 'string') {
          error = optStr(data.error)
        }
        out.push({
          ...base,
          kind: 'turn_complete',
          ...(stopReason ? { stopReason } : {}),
          ...(error !== undefined ? { error } : {}),
        })
        break
      }

      case 'user-questions/asked':
      case 'question/asked':
      case 'question/requested': {
        const wait = isRecord(data.wait) ? data.wait : undefined
        const requestId =
          optStr(data.callId) ??
          optStr(data.questionId) ??
          optStr(wait?.callId) ??
          optStr(data.id) ??
          optStr(data.requestId) ??
          `question-${ev.seq}`
        const questions = normalizeHostQuestionItems(data.questions, requestId)
        const firstQuestion = questions?.[0]
        const options =
          firstQuestion?.options ?? normalizeHostQuestionOptions(data.options ?? data.choices)
        const prompt =
          firstQuestion?.question ?? optStr(data.prompt) ?? optStr(data.question) ?? optStr(data.title)
        const header = firstQuestion?.header ?? optStr(data.header)
        const detail = firstQuestion?.detail ?? optStr(data.detail)
        const multiSelect = Boolean(
          firstQuestion?.multiSelect ?? data.multiSelect ?? data.multi_select,
        )
        out.push({
          ...base,
          kind: 'question_request',
          requestId,
          mode: 'choice',
          ...(prompt ? { prompt } : {}),
          ...(header ? { header } : {}),
          ...(detail ? { detail } : {}),
          ...(multiSelect ? { multiSelect: true } : {}),
          ...(options ? { options } : {}),
          ...(questions ? { questions } : {}),
          source: 'dsh',
        })
        break
      }

      case 'user-questions/answered':
      case 'user-questions/cancelled':
      case 'question/resolved': {
        const requestId =
          optStr(data.callId) ??
          optStr(data.questionId) ??
          optStr(data.id) ??
          optStr(data.requestId) ??
          `question-${ev.seq}`
        const isCancelled =
          ev.type === 'user-questions/cancelled' ||
          optStr(data.outcome)?.toLowerCase() === 'cancelled'
        const content: Record<string, unknown> | undefined = isRecord(data.content)
          ? data.content
          : data.answers !== undefined
            ? { answers: data.answers }
            : data.answer !== undefined
              ? { answer: data.answer }
              : undefined
        const answers =
          extractStructuredQuestionAnswers(data.answers) ??
          extractStructuredQuestionAnswers(data.answer) ??
          extractStructuredQuestionAnswers(content)
        out.push({
          ...base,
          kind: 'question_resolved',
          requestId,
          status: isCancelled ? 'cancelled' : 'resolved',
          ...(content ? { content } : {}),
          ...(answers ? { answers } : {}),
        })
        break
      }

      case 'approval/asked': {
        const requestId = optStr(data.id) ?? optStr(data.requestId) ?? `approval-${ev.seq}`
        const toolName = optStr(data.toolName)
        const reason = optStr(data.reason)
        const summary = optStr(data.summary)
        const title = optStr(data.title) ?? reason ?? summary
        const diffPreview =
          typeof data.diffPreview === 'string' && data.diffPreview.length > 0
            ? data.diffPreview
            : undefined
        const command =
          typeof data.command === 'string' ? data.command : diffPreview
        const isStrict =
          data.strict === true ||
          (reason !== undefined && reason.includes('[ask_strict]')) ||
          (summary !== undefined && summary.includes('[ask_strict]')) ||
          (title !== undefined && title.includes('[ask_strict]'))
        const rawCapability = optStr(data.capability)
        const capability =
          rawCapability && isValidMetisCapabilityId(rawCapability) ? rawCapability : undefined
        out.push({
          ...base,
          kind: 'permission_request',
          requestId,
          ...(toolName ? { toolName } : {}),
          ...(title ? { title } : {}),
          ...(command !== undefined ? { command } : {}),
          ...(diffPreview !== undefined ? { diffPreview } : {}),
          ...(isStrict ? { strict: true } : {}),
          ...(capability ? { capability } : {}),
        })
        break
      }

      case 'approval/decided': {
        const requestId = optStr(data.id) ?? optStr(data.requestId) ?? `approval-${ev.seq}`
        const decision = optStr(data.outcome) ?? optStr(data.decision) ?? 'resolved'
        const note = typeof data.note === 'string' ? data.note : undefined
        out.push({
          ...base,
          kind: 'permission_resolved',
          requestId,
          decision,
          ...(note !== undefined ? { note } : {}),
        })
        break
      }

      case 'permission/preset': {
        const permissionMode = mapDshPermissionPreset(data.preset)
        if (permissionMode) {
          out.push({
            ...base,
            kind: 'state_change',
            permissionMode,
          })
        }
        break
      }

      case 'plan/mode': {
        if (typeof data.active === 'boolean') {
          out.push({
            ...base,
            kind: 'state_change',
            permissionMode: data.active ? 'plan' : 'default',
          })
        }
        break
      }

      case 'model/selection': {
        const model = optStr(data.model)
        const effort = optStr(data.reasoningEffort)
        if (model || effort) {
          out.push({
            ...base,
            kind: 'state_change',
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
          })
        }
        break
      }

      case 'session/title': {
        const title = optStr(data.title)
        if (title) {
          out.push({
            ...base,
            kind: 'state_change',
            title,
          })
        }
        break
      }

      case 'usage':
      case 'session/usage': {
        const usage = isRecord(data.usage) ? data.usage : data
        const normalizedUsage = normalizeUsageSummary(usage)
        const tokPerSec =
          finiteNumber(usage.tokPerSec) ??
          finiteNumber(usage.estimatedTokPerSec) ??
          finiteNumber(data.tokPerSec)
        const ttftMs = finiteNumber(usage.ttftMs) ?? finiteNumber(data.ttftMs)
        const llmMs = finiteNumber(usage.llmMs) ?? finiteNumber(data.llmMs)
        const toolMs =
          finiteNumber(usage.toolMs) ??
          finiteNumber(usage.toolDurationMs) ??
          finiteNumber(data.toolMs)
        const durationMs =
          finiteNumber(usage.durationMs) ??
          finiteNumber(usage.totalMs) ??
          finiteNumber(data.durationMs)
        const stopReason = optStr(usage.stopReason) ?? optStr(data.stopReason)
        if (
          normalizedUsage !== undefined ||
          tokPerSec !== undefined ||
          ttftMs !== undefined ||
          llmMs !== undefined ||
          toolMs !== undefined ||
          durationMs !== undefined ||
          stopReason !== undefined
        ) {
          out.push({
            ...base,
            kind: 'usage',
            ...(normalizedUsage ?? {}),
            ...(tokPerSec !== undefined ? { tokPerSec } : {}),
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            ...(llmMs !== undefined ? { llmMs } : {}),
            ...(toolMs !== undefined ? { toolMs } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(stopReason ? { stopReason } : {}),
          })
        }
        break
      }

      default:
        break
    }
  }

  return out
}
