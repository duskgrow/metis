import {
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
  sanitizeExternalElicitationUrl,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
  type HostPermissionMode,
  type HostSessionConfigChoice,
  type HostSessionConfigOption,
  type HostSessionState,
  type HostSessionSubagentMode,
  type HostSessionUsageSummary,
  type MetisMessageAttachment,
  type MetisPermissionRequestOption,
  type MetisPlanEntry,
  type MetisPlanSnapshot,
  type MetisSessionArtifact,
  type MetisSessionEvent,
  type MetisSessionEventBase,
  type SlashCommandDescriptor,
  type SlashCommandSource,
} from '@metis/protocol'
import {
  normalizeRawQuotaUpdateEvent,
  type NormalizeAcpQuotaEventContext,
} from './quota-mapper.ts'

export interface NormalizeAcpEventsContext extends NormalizeAcpQuotaEventContext {
  readonly origin?: 'user' | 'subagent'
  readonly parentSessionId?: string
  readonly hasPriorMessages?: boolean
}

export interface AcpEventEnvelope {
  readonly seq: number
  readonly timestamp?: number
  readonly timestampMs?: number
  readonly event: unknown
}

export interface NormalizeDshEventsOptions {
  readonly fallbackNowMs?: () => number
}

const MAX_PREVIEW_CHARS = 500
const SYSTEM_REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/gi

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

const VALID_SUBAGENT_MODES: ReadonlySet<string> = new Set<HostSessionSubagentMode>([
  'one-shot',
  'continuable',
  'external',
  'unknown',
])

function parseSubagentMode(raw: unknown): HostSessionSubagentMode | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  return VALID_SUBAGENT_MODES.has(normalized)
    ? (normalized as HostSessionSubagentMode)
    : undefined
}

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

function mapDshPresetToPermissionMode(preset: unknown): HostPermissionMode | undefined {
  if (typeof preset !== 'string') return undefined
  switch (preset.trim().toLowerCase()) {
    case 'plan':
    case 'read-only':
      return 'plan'
    case 'default':
    case 'workspace-write':
      return 'default'
    case 'auto-edit':
      return 'auto-edit'
    case 'full-access':
    case 'danger-full-access':
      return 'full-access'
    default:
      return parseHostPermissionMode(preset)
  }
}

function stripLeadingSlash(name: string): string {
  return name.trim().replace(/^\/+/, '')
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

function normalizeElicitationFieldSchema(raw: unknown): HostElicitationFieldSchema | undefined {
  if (!isRecord(raw)) return undefined
  const rawType = optStr(raw.type)?.toLowerCase()
  const type: HostElicitationFieldSchema['type'] =
    rawType === 'string' ||
    rawType === 'number' ||
    rawType === 'integer' ||
    rawType === 'boolean' ||
    rawType === 'array'
      ? rawType
      : 'string'
  const title = optStr(raw.title)
  const description = optStr(raw.description)
  const format = optStr(raw.format)
  const enumVals = Array.isArray(raw.enum)
    ? raw.enum.filter((v): v is string => typeof v === 'string')
    : undefined
  const enumNames = Array.isArray(raw.enumNames)
    ? raw.enumNames.filter((v): v is string => typeof v === 'string')
    : undefined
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
    const itemEnum = Array.isArray(raw.items.enum)
      ? raw.items.enum.filter((v): v is string => typeof v === 'string')
      : undefined
    const itemEnumNames = Array.isArray(raw.items.enumNames)
      ? raw.items.enumNames.filter((v): v is string => typeof v === 'string')
      : undefined
    items = {
      ...(raw.items.type === 'string' ? { type: 'string' as const } : {}),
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
        if (typeof ev.text !== 'string') break
        const id = optStr(ev.id) ?? optStr(ev.messageId)
        const mode = parseHostPromptDeliveryMode(ev.mode)
        const attachments = normalizeMessageAttachmentsFromRaw(ev.attachments)
        seenSessionMessage = true
        pushEvent({
          ...base,
          kind: 'user_message',
          ...(id ? { id } : {}),
          text: ev.text,
          ...(attachments !== undefined ? { attachments } : {}),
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
          if (typeof ev.text !== 'string' && !attachments?.length) break
          seenSessionMessage = true
          pushEvent({
            ...base,
            kind: 'user_message',
            ...(messageId ? { id: messageId } : {}),
            text,
            ...(attachments !== undefined ? { attachments } : {}),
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
        const name =
          optStr(tool.name) ??
          optStr(tool.kind) ??
          optStr(tool.title) ??
          optStr(ev.name) ??
          'tool'
        const toolKind = optStr(tool.kind) ?? optStr(ev.toolKind)
        const summary = optStr(tool.title) ?? optStr(ev.summary)
        const status = mapToolStatus(tool.status ?? ev.status)
        const rawInput = tool.rawInput !== undefined ? tool.rawInput : ev.rawInput
        const rawOutput = tool.rawOutput !== undefined ? tool.rawOutput : ev.rawOutput
        const inputPreview =
          optStr(ev.inputPreview) ?? stringifyPreview(rawInput)
        const outputPreview =
          optStr(ev.outputPreview) ??
          stringifyPreview(tool.textContent ?? rawOutput ?? tool.content)
        const durationMs = finiteNumber(tool.durationMs) ?? finiteNumber(ev.durationMs)
        const exitCode = finiteNumber(tool.exitCode) ?? finiteNumber(ev.exitCode)
        const isSubagent =
          tool.isSubagentTool === true || ev.isSubagent === true ? true : undefined
        const refs = Array.isArray(tool.referencedSessionIds)
          ? tool.referencedSessionIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : []
        const childSessionId =
          optStr(tool.originChildDriverSessionId) ??
          optStr(ev.childSessionId) ??
          refs[0]

        pushEvent({
          ...base,
          kind: 'tool_call',
          callId,
          name,
          ...(toolKind ? { toolKind } : {}),
          ...(summary ? { summary } : {}),
          status,
          ...(inputPreview ? { inputPreview } : {}),
          ...(outputPreview ? { outputPreview } : {}),
          ...(rawInput !== undefined ? { rawInput } : {}),
          ...(rawOutput !== undefined ? { rawOutput } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(childSessionId ? { childSessionId } : {}),
        })
        break
      }

      case 'permission_request': {
        const requestId = optStr(ev.requestId) ?? optStr(ev.id) ?? `perm-${seq}`
        const toolName = optStr(ev.toolName) ?? optStr(ev.toolKind)
        const title = optStr(ev.title)
        const command = typeof ev.command === 'string' ? ev.command : undefined
        const rawRisk = optStr(ev.risk)
        const risk =
          rawRisk === 'low' || rawRisk === 'medium' || rawRisk === 'high' ? rawRisk : undefined
        const options = normalizePermissionOptions(ev.options)
        pushEvent({
          ...base,
          kind: 'permission_request',
          requestId,
          ...(toolName ? { toolName } : {}),
          ...(title ? { title } : {}),
          ...(command !== undefined ? { command } : {}),
          ...(risk ? { risk } : {}),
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
        const mode = parseMetisQuestionMode(ev.mode) ?? 'form'
        const title = optStr(ev.title)
        const message = typeof ev.message === 'string' ? ev.message : undefined
        const prompt = typeof ev.prompt === 'string' ? ev.prompt : message
        let safeUrl: string | undefined
        if (typeof ev.url === 'string' && ev.url.trim().length > 0) {
          const check = sanitizeExternalElicitationUrl(ev.url)
          if (check.safe && check.url) {
            safeUrl = check.url
          }
        }
        const schema = normalizeElicitationFormSchema(ev.schema)
        const awaitingExternal =
          typeof ev.awaitingExternal === 'boolean' ? ev.awaitingExternal : undefined
        const source = ev.source === 'dsh' || ev.source === 'acp' ? ev.source : 'acp'
        pushEvent({
          ...base,
          kind: 'question_request',
          requestId,
          mode,
          ...(title ? { title } : {}),
          ...(message !== undefined ? { message } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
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
        const note = typeof ev.note === 'string' ? ev.note : undefined
        pushEvent({
          ...base,
          kind: 'question_resolved',
          requestId,
          ...(action ? { action } : {}),
          ...(status ? { status } : {}),
          ...(content ? { content } : {}),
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
        const subagentMode = parseSubagentMode(
          ev.subagentMode ?? payloadRec?.subagentMode ?? payloadRec?.mode,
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
        if (!text && !attachments?.length) break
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

function extractTextFromDshContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
      continue
    }
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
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
  const commandNameById = new Map<string, string>()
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

        // System reminder wrapped in <system-reminder> tags -> system_notice
        let userText = rawText
        if (trimmed.includes('<system-reminder>')) {
          const stripped = trimmed.replace(SYSTEM_REMINDER_RE, '').trim()
          const reminderDetail = extractSystemReminderText(trimmed) ?? trimmed
          if (!stripped) {
            out.push({
              ...base,
              kind: 'system_notice',
              label: sourceKind ?? 'system-reminder',
              detail: reminderDetail,
              form: sourceForm ?? 'notice',
            })
            break
          }
          userText = stripped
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
        out.push({
          ...base,
          kind: 'user_message',
          ...(id ? { id } : {}),
          text: userText,
          ...(attachments !== undefined ? { attachments } : {}),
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
          if (!dedicatedToolCallIds.has(tc.callId)) {
            const inputPreview = stringifyPreview(tc.arguments)
            out.push({
              ...base,
              kind: 'tool_call',
              callId: tc.callId,
              name: tc.name,
              status: 'running',
              ...(inputPreview ? { inputPreview } : {}),
              ...(tc.arguments !== undefined ? { rawInput: tc.arguments } : {}),
            })
          }
        }
        break
      }

      case 'tool/call': {
        const callId = optStr(data.callId) ?? optStr(data.id) ?? `tool-${ev.seq}`
        const name = optStr(data.name) ?? 'tool'
        toolNameByCallId.set(callId, name)
        const rawInput = data.arguments !== undefined ? data.arguments : data.input
        const inputPreview = stringifyPreview(rawInput)
        const summary = optStr(data.summary) ?? optStr(data.title)
        const childSessionId = optStr(data.childSessionId)
        const isSubagent = data.isSubagent === true ? true : undefined
        out.push({
          ...base,
          kind: 'tool_call',
          callId,
          name,
          ...(summary ? { summary } : {}),
          status: 'running',
          ...(inputPreview ? { inputPreview } : {}),
          ...(rawInput !== undefined ? { rawInput } : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(childSessionId ? { childSessionId } : {}),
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
        const outputPreview = stringifyPreview(rawOutput) ?? errorReason
        const durationMs = finiteNumber(meta?.durationMs) ?? finiteNumber(data.durationMs)
        const exitCode = finiteNumber(meta?.exitCode) ?? finiteNumber(data.exitCode)
        const childSessionId =
          optStr(meta?.childSessionId) ?? optStr(meta?.sessionId) ?? optStr(data.childSessionId)
        const isSubagent =
          meta?.isSubagent === true || data.isSubagent === true || childSessionId !== undefined
            ? true
            : undefined

        out.push({
          ...base,
          kind: 'tool_call',
          callId,
          name,
          status: isError ? 'error' : 'done',
          ...(outputPreview ? { outputPreview } : {}),
          ...(rawOutput !== undefined ? { rawOutput } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(childSessionId ? { childSessionId } : {}),
        })
        break
      }

      case 'command/run': {
        const commandId = optStr(data.commandId)
        const rawName = optStr(data.name) ?? 'command'
        const name = stripLeadingSlash(rawName)
        if (commandId) commandNameById.set(commandId, name)
        const args = typeof data.args === 'string' && data.args.length > 0 ? data.args : undefined
        out.push({
          ...base,
          kind: 'command_receipt',
          ...(commandId ? { commandId } : {}),
          name,
          ...(args !== undefined ? { args } : {}),
          status: 'running',
        })
        break
      }

      case 'command/done': {
        const commandId = optStr(data.commandId)
        const rawName =
          optStr(data.name) ?? (commandId ? commandNameById.get(commandId) : undefined) ?? 'command'
        const name = stripLeadingSlash(rawName)
        const isError = data.kind === 'error' || data.status === 'error'
        const text = typeof data.text === 'string' ? data.text : undefined
        out.push({
          ...base,
          kind: 'command_receipt',
          ...(commandId ? { commandId } : {}),
          name,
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

      case 'approval/asked': {
        const requestId = optStr(data.id) ?? optStr(data.requestId) ?? `approval-${ev.seq}`
        const toolName = optStr(data.toolName)
        const title = optStr(data.reason) ?? optStr(data.title)
        out.push({
          ...base,
          kind: 'permission_request',
          requestId,
          ...(toolName ? { toolName } : {}),
          ...(title ? { title } : {}),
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
        const permissionMode = mapDshPresetToPermissionMode(data.preset)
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
