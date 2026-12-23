import { formatUserError } from './error-messages'
import type { PendingApproval, PendingQuestion, SessionTelemetry } from './types'
import type { PendingQuestionItem, PendingQuestionOption } from './types-session'

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const unwrapEvent = (entry: unknown): Rec | null =>
  !isRec(entry) ? null : isRec(entry.event) ? entry.event : isRec(entry.payload) ? entry.payload : entry

export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

function recomputeContextPct(telemetry: SessionTelemetry): void {
  const used = telemetry.contextUsedTokens
  const win = telemetry.contextWindow
  if (used === undefined) return
  telemetry.contextTokens = formatTokenCount(used)
  telemetry.contextPct = win && win > 0 ? Math.min(100, Math.round((used / win) * 100)) : 0
}

interface ProjectionTelemetryFlags {
  hasTokenUsage: boolean
  hasContextPressure: boolean
}

const projectionFlagsByTelemetry = new WeakMap<SessionTelemetry, ProjectionTelemetryFlags>()

function getProjectionFlags(telemetry: SessionTelemetry): ProjectionTelemetryFlags {
  let flags = projectionFlagsByTelemetry.get(telemetry)
  if (!flags) {
    flags = { hasTokenUsage: false, hasContextPressure: false }
    projectionFlagsByTelemetry.set(telemetry, flags)
  }
  return flags
}

export function copyProjectionFlags(
  from: SessionTelemetry | undefined,
  to: SessionTelemetry,
): void {
  if (!from) return
  const src = projectionFlagsByTelemetry.get(from)
  if (!src) return
  const dst = getProjectionFlags(to)
  if (src.hasTokenUsage) dst.hasTokenUsage = true
  if (src.hasContextPressure) dst.hasContextPressure = true
}

export function mergeSessionTelemetry(
  prev: SessionTelemetry | undefined,
  incoming: SessionTelemetry,
  overrides?: Partial<
    Pick<SessionTelemetry, 'hostName' | 'branch' | 'mcpConnected' | 'backgroundJobs'>
  >,
): SessionTelemetry {
  if (!prev) {
    const next: SessionTelemetry = {
      ...incoming,
      ...(overrides ?? {}),
    }
    copyProjectionFlags(incoming, next)
    return next
  }

  const next: SessionTelemetry = { ...prev }
  const incomingHasTokens =
    (incoming.uncachedInputTokens ?? 0) > 0 ||
    (incoming.cacheReadTokens ?? 0) > 0 ||
    (incoming.cacheWriteTokens ?? 0) > 0 ||
    (incoming.outputTokens ?? 0) > 0 ||
    (incoming.thoughtTokens ?? 0) > 0
  if (incomingHasTokens) {
    if (incoming.uncachedInputTokens !== undefined) {
      next.uncachedInputTokens = incoming.uncachedInputTokens
    }
    if (incoming.cacheReadTokens !== undefined) {
      next.cacheReadTokens = incoming.cacheReadTokens
    }
    if (incoming.cacheWriteTokens !== undefined) {
      next.cacheWriteTokens = incoming.cacheWriteTokens
    }
    if (incoming.outputTokens !== undefined) {
      next.outputTokens = incoming.outputTokens
    }
    if (incoming.thoughtTokens !== undefined) {
      next.thoughtTokens = incoming.thoughtTokens
    }
    if (incoming.cacheHitPct > 0) {
      next.cacheHitPct = incoming.cacheHitPct
    } else {
      const totalIn =
        (next.uncachedInputTokens ?? 0) +
        (next.cacheReadTokens ?? 0) +
        (next.cacheWriteTokens ?? 0)
      if (totalIn > 0) {
        next.cacheHitPct = Math.round(((next.cacheReadTokens ?? 0) / totalIn) * 100)
      }
    }
  } else if (incoming.cacheHitPct > 0 && next.cacheHitPct === 0) {
    next.cacheHitPct = incoming.cacheHitPct
  }

  let contextChanged = false
  if (incoming.contextWindow !== undefined && incoming.contextWindow > 0) {
    next.contextWindow = incoming.contextWindow
    contextChanged = true
  }
  if (incoming.contextUsedTokens !== undefined && incoming.contextUsedTokens > 0) {
    next.contextUsedTokens = incoming.contextUsedTokens
    if (incoming.contextTokens) next.contextTokens = incoming.contextTokens
    if (incoming.contextPct > 0) next.contextPct = incoming.contextPct
    contextChanged = true
  } else {
    if (incoming.contextTokens && !next.contextTokens) {
      next.contextTokens = incoming.contextTokens
    }
    if (incoming.contextPct > 0 && next.contextPct === 0) {
      next.contextPct = incoming.contextPct
    }
  }
  if (contextChanged && next.contextUsedTokens !== undefined && next.contextUsedTokens > 0) {
    const win = next.contextWindow
    if (win && win > 0) {
      next.contextPct = Math.min(100, Math.round((next.contextUsedTokens / win) * 100))
    }
    if (!next.contextTokens) {
      next.contextTokens = formatTokenCount(next.contextUsedTokens)
    }
  }

  if (
    incoming.systemTokens !== undefined &&
    (incoming.systemTokens > 0 || next.systemTokens === undefined)
  ) {
    next.systemTokens = incoming.systemTokens
  }
  if (
    incoming.toolsTokens !== undefined &&
    (incoming.toolsTokens > 0 || next.toolsTokens === undefined)
  ) {
    next.toolsTokens = incoming.toolsTokens
  }
  if (
    incoming.messageTokens !== undefined &&
    (incoming.messageTokens > 0 || next.messageTokens === undefined)
  ) {
    next.messageTokens = incoming.messageTokens
  }

  if (incoming.tokPerSec > 0) next.tokPerSec = incoming.tokPerSec
  if (incoming.ttftMs !== undefined && incoming.ttftMs > 0) next.ttftMs = incoming.ttftMs
  if (incoming.llmMs !== undefined && incoming.llmMs > 0) next.llmMs = incoming.llmMs
  if (incoming.toolMs !== undefined && incoming.toolMs > 0) next.toolMs = incoming.toolMs
  if (incoming.totalMs !== undefined && incoming.totalMs > 0) next.totalMs = incoming.totalMs
  if (incoming.thinkingMs !== undefined && incoming.thinkingMs > 0) next.thinkingMs = incoming.thinkingMs

  if (incoming.costCurrency !== undefined) {
    const normalizedCurrency = incoming.costCurrency.trim().toUpperCase()
    if (normalizedCurrency && normalizedCurrency !== 'USD') {
      next.costCurrency = normalizedCurrency
      delete next.costUsd
    } else if (normalizedCurrency === 'USD') {
      next.costCurrency = 'USD'
      if (incoming.costUsd !== undefined && Number.isFinite(incoming.costUsd) && incoming.costUsd >= 0) {
        next.costUsd = incoming.costUsd
      }
    }
  } else if (incoming.costUsd !== undefined && Number.isFinite(incoming.costUsd) && incoming.costUsd >= 0) {
    next.costUsd = incoming.costUsd
    if (next.costCurrency && next.costCurrency !== 'USD') {
      next.costCurrency = 'USD'
    }
  }

  if (overrides) {
    if (overrides.hostName !== undefined) next.hostName = overrides.hostName
    if (overrides.branch !== undefined) next.branch = overrides.branch
    if (overrides.mcpConnected !== undefined) next.mcpConnected = overrides.mcpConnected
    if (overrides.backgroundJobs !== undefined) next.backgroundJobs = overrides.backgroundJobs
  }

  copyProjectionFlags(prev, next)
  copyProjectionFlags(incoming, next)
  return next
}

export function applyProjectionsToTelemetry(telemetry: SessionTelemetry, values: Record<string, unknown>): boolean {
  let changed = false
  const flags = getProjectionFlags(telemetry)
  const cp = isRec(values.contextPressure) ? values.contextPressure : null
  if (cp) {
    const cw = num(cp.contextWindow)
    if (cw !== undefined && cw > 0) { telemetry.contextWindow = Math.round(cw); changed = true }
    const used = num(cp.projectedTokens) ?? num(cp.pressureTokens)
    if (used !== undefined && used >= 0) {
      telemetry.contextUsedTokens = Math.round(used)
      if (used > 0) flags.hasContextPressure = true
      changed = true
    }
    if (changed) recomputeContextPct(telemetry)
  }
  const cb = isRec(values.contextBreakdown) ? values.contextBreakdown : null
  if (cb) {
    const sys = num(cb.systemTokens), tools = num(cb.toolsTokens), msgs = num(cb.messageTokens)
    if (sys !== undefined) { telemetry.systemTokens = Math.round(sys); changed = true }
    if (tools !== undefined) { telemetry.toolsTokens = Math.round(tools); changed = true }
    if (msgs !== undefined) { telemetry.messageTokens = Math.round(msgs); changed = true }
  }
  const tu = isRec(values.tokenUsage) ? values.tokenUsage : null
  if (tu) {
    const uncached = num(tu.uncachedInputTokens), output = num(tu.outputTokens)
    const cacheRead = num(tu.cacheReadTokens), cacheWrite = num(tu.cacheWriteTokens)
    if (uncached !== undefined) { telemetry.uncachedInputTokens = Math.round(uncached); changed = true }
    if (output !== undefined) { telemetry.outputTokens = Math.round(output); changed = true }
    if (cacheRead !== undefined) { telemetry.cacheReadTokens = Math.round(cacheRead); changed = true }
    if (cacheWrite !== undefined) { telemetry.cacheWriteTokens = Math.round(cacheWrite); changed = true }
    if (uncached !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
      const totalIn = (telemetry.uncachedInputTokens ?? 0) + (telemetry.cacheReadTokens ?? 0) + (telemetry.cacheWriteTokens ?? 0)
      telemetry.cacheHitPct = totalIn > 0 ? Math.round(((telemetry.cacheReadTokens ?? 0) / totalIn) * 100) : 0
    }
    if (
      (uncached !== undefined && uncached > 0) ||
      (output !== undefined && output > 0) ||
      (cacheRead !== undefined && cacheRead > 0) ||
      (cacheWrite !== undefined && cacheWrite > 0)
    ) {
      flags.hasTokenUsage = true
    }
  }
  const ss = isRec(values.sessionStats) ? values.sessionStats : null
  if (ss) {
    const decodeTokens = num(ss.decodeTokens), decodeMs = num(ss.decodeMs)
    if (decodeMs !== undefined && decodeTokens !== undefined && decodeMs > 0 && decodeTokens > 0) {
      telemetry.tokPerSec = Math.round((decodeTokens / (decodeMs / 1000)) * 10) / 10
      changed = true
    }
    const ttftMs = num(ss.ttftMs), ttftSteps = num(ss.ttftSteps)
    if (ttftMs !== undefined && ttftSteps !== undefined && ttftSteps > 0) {
      telemetry.ttftMs = Math.round(ttftMs / ttftSteps); changed = true
    }
    const llmMs = num(ss.llmMs), toolMs = num(ss.toolMs)
    if (llmMs !== undefined) { telemetry.llmMs = Math.round(llmMs); changed = true }
    if (toolMs !== undefined) { telemetry.toolMs = Math.round(toolMs); changed = true }
  }
  return changed
}

export function applyProjectionChangesToTelemetry(telemetry: SessionTelemetry, changes: unknown): boolean {
  if (!Array.isArray(changes) || changes.length === 0) return false
  const values: Record<string, unknown> = {}
  for (const item of changes) {
    if (!isRec(item) || typeof item.key !== 'string') continue
    values[item.key] = item.val !== undefined ? item.val : item.value
  }
  return applyProjectionsToTelemetry(telemetry, values)
}

export function applyUsageToTelemetry(telemetry: SessionTelemetry, usage: unknown, contextWindowFallback?: number): boolean {
  if (!isRec(usage)) return false
  const input = num(usage.inputTokens) ?? num(usage.uncachedInputTokens)
  const cacheRead = num(usage.cacheReadTokens), cacheWrite = num(usage.cacheWriteTokens), output = num(usage.outputTokens)
  if (input === undefined && cacheRead === undefined && cacheWrite === undefined && output === undefined) return false
  const flags = projectionFlagsByTelemetry.get(telemetry)
  let changed = false
  if (!flags?.hasTokenUsage) {
    if (input !== undefined) { telemetry.uncachedInputTokens = Math.round(input); changed = true }
    if (cacheRead !== undefined) { telemetry.cacheReadTokens = Math.round(cacheRead); changed = true }
    if (cacheWrite !== undefined) { telemetry.cacheWriteTokens = Math.round(cacheWrite); changed = true }
    if (output !== undefined) { telemetry.outputTokens = Math.round(output); changed = true }
    const totalIn = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
    if (totalIn > 0) {
      telemetry.cacheHitPct = Math.round(((cacheRead ?? 0) / totalIn) * 100)
      changed = true
    }
  }
  const totalIn = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (!telemetry.contextWindow && contextWindowFallback && contextWindowFallback > 0) {
    telemetry.contextWindow = Math.round(contextWindowFallback)
    recomputeContextPct(telemetry)
    changed = true
  }
  if (!flags?.hasContextPressure && totalIn > 0) {
    telemetry.contextUsedTokens = Math.round(totalIn)
    recomputeContextPct(telemetry)
    changed = true
  }
  return changed
}

export function accumulateUsageToTelemetry(
  telemetry: SessionTelemetry,
  usage: unknown,
  contextWindowFallback?: number,
): boolean {
  if (!isRec(usage)) return false
  const input = num(usage.inputTokens) ?? num(usage.uncachedInputTokens)
  const cacheRead = num(usage.cacheReadTokens), cacheWrite = num(usage.cacheWriteTokens), output = num(usage.outputTokens)
  if (input === undefined && cacheRead === undefined && cacheWrite === undefined && output === undefined) return false
  const flags = projectionFlagsByTelemetry.get(telemetry)
  let changed = false
  if (!flags?.hasTokenUsage) {
    if (input !== undefined) {
      telemetry.uncachedInputTokens = (telemetry.uncachedInputTokens ?? 0) + Math.round(input)
      changed = true
    }
    if (cacheRead !== undefined) {
      telemetry.cacheReadTokens = (telemetry.cacheReadTokens ?? 0) + Math.round(cacheRead)
      changed = true
    }
    if (cacheWrite !== undefined) {
      telemetry.cacheWriteTokens = (telemetry.cacheWriteTokens ?? 0) + Math.round(cacheWrite)
      changed = true
    }
    if (output !== undefined) {
      telemetry.outputTokens = (telemetry.outputTokens ?? 0) + Math.round(output)
      changed = true
    }
    const cumulativeIn =
      (telemetry.uncachedInputTokens ?? 0) +
      (telemetry.cacheReadTokens ?? 0) +
      (telemetry.cacheWriteTokens ?? 0)
    if (cumulativeIn > 0) {
      telemetry.cacheHitPct = Math.round(((telemetry.cacheReadTokens ?? 0) / cumulativeIn) * 100)
      changed = true
    }
  }
  const stepTotalIn = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (!telemetry.contextWindow && contextWindowFallback && contextWindowFallback > 0) {
    telemetry.contextWindow = Math.round(contextWindowFallback)
    recomputeContextPct(telemetry)
    changed = true
  }
  if (!flags?.hasContextPressure && stepTotalIn > 0) {
    telemetry.contextUsedTokens = Math.round(stepTotalIn)
    recomputeContextPct(telemetry)
    changed = true
  }
  return changed
}

export function mergeFallbackTelemetry(target: SessionTelemetry, fallback: SessionTelemetry): boolean {
  const flags = projectionFlagsByTelemetry.get(target)
  let changed = false
  const targetHasTokens =
    (target.outputTokens ?? 0) > 0 ||
    (target.uncachedInputTokens ?? 0) > 0 ||
    (target.cacheReadTokens ?? 0) > 0 ||
    (target.cacheWriteTokens ?? 0) > 0
  if (!flags?.hasTokenUsage && !targetHasTokens) {
    if (fallback.uncachedInputTokens !== undefined) { target.uncachedInputTokens = fallback.uncachedInputTokens; changed = true }
    if (fallback.cacheReadTokens !== undefined) { target.cacheReadTokens = fallback.cacheReadTokens; changed = true }
    if (fallback.cacheWriteTokens !== undefined) { target.cacheWriteTokens = fallback.cacheWriteTokens; changed = true }
    if (fallback.outputTokens !== undefined) { target.outputTokens = fallback.outputTokens; changed = true }
    if (fallback.cacheHitPct > 0) { target.cacheHitPct = fallback.cacheHitPct; changed = true }
  }
  if (!target.contextWindow && fallback.contextWindow && fallback.contextWindow > 0) {
    target.contextWindow = fallback.contextWindow
    changed = true
  }
  if (!flags?.hasContextPressure && !(target.contextUsedTokens && target.contextUsedTokens > 0) && fallback.contextUsedTokens && fallback.contextUsedTokens > 0) {
    target.contextUsedTokens = fallback.contextUsedTokens
    changed = true
  }
  if (changed && target.contextUsedTokens !== undefined) {
    recomputeContextPct(target)
  }
  return changed
}

export function applyRequestContextToTelemetry(telemetry: SessionTelemetry, data: unknown): boolean {
  if (!isRec(data)) return false
  const inner = isRec(data.data) ? data.data : data
  const cw = num(inner.contextWindow)
  if (cw === undefined || cw <= 0) return false
  telemetry.contextWindow = Math.round(cw)
  recomputeContextPct(telemetry)
  return true
}

export function extractTurnEndError(entry: unknown): string | null {
  const ev = unwrapEvent(entry)
  if (!ev) return null
  const kind = str(ev.type) ?? str(ev.kind) ?? ''
  if (kind !== 'turn/end' && kind !== 'completed' && kind !== 'finish') return null
  const data = isRec(ev.data) ? ev.data : ev
  const reason = isRec(data.reason) ? data.reason : isRec(ev.reason) ? ev.reason : isRec(data.outcome) ? data.outcome : null
  if (reason && reason.kind === 'error') {
    const err = reason.error
    const raw = typeof err === 'string' ? err : isRec(err) ? str(err.message) ?? str(err.code) : str(reason.message) ?? str(reason.code) ?? str(data.error)
    return formatUserError(raw ?? '会话执行出错', { source: 'provider' })
  }
  if (data.reason === 'error' || ev.reason === 'error') {
    const raw = isRec(data.error) ? str(data.error.message) ?? str(data.error.code) : str(data.error)
    return formatUserError(raw ?? '会话执行出错', { source: 'provider' })
  }
  return null
}

export function extractSessionError(payload: unknown): string {
  const errObj = Array.isArray(payload) ? (payload.length >= 2 ? payload[1] : payload[0]) : payload
  if (typeof errObj === 'string' && errObj.trim()) return formatUserError(errObj)
  if (isRec(errObj)) {
    const nested = isRec(errObj.error) ? errObj.error : null
    const raw = str(errObj.message) ?? (nested ? str(nested.message) ?? str(nested.code) : str(errObj.error)) ?? str(errObj.code) ?? str(errObj.reason)
    if (raw) return formatUserError(raw)
  }
  return '会话执行出错'
}

export function extractStreamDelta(payload: unknown): string {
  if (typeof payload === 'string') return payload
  if (!isRec(payload)) return ''
  const target = isRec(payload.frame) ? payload.frame : payload
  if (str(target.deltaKind) === 'reasoning') return ''
  if (typeof target.delta === 'string') return target.delta
  if (typeof target.text === 'string' && str(target.type) !== 'reasoning-delta') return target.text
  if (isRec(target.delta) && typeof target.delta.text === 'string') return target.delta.text
  const chunk = target.chunk
  if (typeof chunk === 'string') return chunk
  if (isRec(chunk) && str(chunk.type) !== 'reasoning-delta' && str(chunk.type) !== 'block-end') {
    if (typeof chunk.delta === 'string') return chunk.delta
    if (typeof chunk.text === 'string') return chunk.text
    if (isRec(chunk.delta) && typeof chunk.delta.text === 'string') return chunk.delta.text
  }
  return ''
}

export function extractReasoningDelta(payload: unknown): string {
  if (!isRec(payload)) return ''
  const target = isRec(payload.frame) ? payload.frame : payload
  if (typeof target.reasoningDelta === 'string') return target.reasoningDelta
  if (str(target.deltaKind) === 'reasoning' && typeof target.delta === 'string') return target.delta
  if (str(target.type) === 'reasoning-delta' && typeof target.text === 'string') return target.text
  const chunk = target.chunk
  if (isRec(chunk) && (str(chunk.type) === 'reasoning-delta' || str(chunk.type) === 'thinking-delta')) {
    return typeof chunk.text === 'string' ? chunk.text : typeof chunk.delta === 'string' ? chunk.delta : ''
  }
  return ''
}

export function normalizeApprovalPayload(hostName: string, sessionId: string, payload: unknown): PendingApproval | null {
  const p = isRec(payload) ? payload : {}, id = str(p.approvalId) ?? str(p.id) ?? str(p.requestId)
  if (!id) return null
  const toolName = str(p.toolName) ?? str(p.tool) ?? 'command', riskRaw = str(p.riskLevel) ?? str(p.risk)
  const command = str(p.command) ?? str(p.title) ?? str(p.summary) ?? str(p.detail) ?? (isRec(p.input) ? JSON.stringify(p.input) : toolName)
  const displayReason = isRec(p.displayReason)
    ? (str(p.displayReason.zh) ?? str(p.displayReason.en))
    : undefined
  const rawReason = displayReason ?? str(p.reason) ?? str(p.description) ?? '需要人工确认后继续执行。'
  const strict =
    p.strict === true ||
    (typeof p.reason === 'string' && p.reason.includes('[ask_strict]')) ||
    rawReason.includes('[ask_strict]')
  const capability = str(p.capability)
  const diffPreview = typeof p.diffPreview === 'string' && p.diffPreview.length > 0 ? p.diffPreview : undefined
  return {
    id,
    sessionId: str(p.sessionId) ?? sessionId,
    hostName,
    cwd: str(p.cwd) ?? '',
    toolName,
    command,
    riskLevel: strict || riskRaw === 'destructive' || riskRaw === 'high' ? 'destructive' : 'write',
    reason: rawReason,
    ...(strict ? { strict: true } : {}),
    ...(capability ? { capability } : {}),
    ...(diffPreview ? { diffPreview } : {}),
  }
}

const SETTLED_USER_QUESTION_STATES = new Set([
  'answered',
  'cancelled',
  'canceled',
  'closed',
  'resolved',
  'expired',
  'done',
  'completed',
])

export function normalizeQuestionOptions(rawOptions: unknown): PendingQuestionOption[] {
  if (!Array.isArray(rawOptions)) return []
  const out: PendingQuestionOption[] = []
  for (let idx = 0; idx < rawOptions.length; idx += 1) {
    const opt = rawOptions[idx]
    if (typeof opt === 'string') {
      const label = opt.trim()
      if (!label) continue
      out.push({ key: String(out.length + 1), label, detail: '' })
    } else if (isRec(opt)) {
      const label =
        str(opt.label) ??
        str(opt.title) ??
        str(opt.name) ??
        str(opt.value) ??
        `选项 ${out.length + 1}`
      const key = str(opt.key) ?? String(out.length + 1)
      const detail = str(opt.detail) ?? str(opt.description) ?? ''
      out.push({ key, label, detail })
    } else if (opt !== null && opt !== undefined) {
      const label = String(opt).trim()
      if (!label) continue
      out.push({ key: String(out.length + 1), label, detail: '' })
    }
  }
  return out
}

export function normalizeQuestionItems(
  rawQuestions: unknown,
  fallbackId = 'q',
): PendingQuestionItem[] {
  if (!Array.isArray(rawQuestions)) return []
  const out: PendingQuestionItem[] = []
  for (let idx = 0; idx < rawQuestions.length; idx += 1) {
    const rawQ = rawQuestions[idx]
    if (typeof rawQ === 'string') {
      const qText = rawQ.trim()
      if (!qText) continue
      out.push({
        id: `${fallbackId}-${out.length + 1}`,
        question: qText,
        options: [],
      })
      continue
    }
    if (!isRec(rawQ)) continue
    const question =
      str(rawQ.question) ??
      str(rawQ.prompt) ??
      str(rawQ.title) ??
      str(rawQ.message) ??
      str(rawQ.header)
    if (!question) continue
    const qId = str(rawQ.id) ?? str(rawQ.questionId) ?? `${fallbackId}-${out.length + 1}`
    const header = str(rawQ.header)
    const detail = str(rawQ.detail) ?? str(rawQ.description)
    const multiSelect = Boolean(rawQ.multiSelect ?? rawQ.multi_select)
    const intent = str(rawQ.intent)
    const options = normalizeQuestionOptions(rawQ.options ?? rawQ.choices)
    out.push({
      id: qId,
      question,
      ...(header ? { header } : {}),
      ...(detail ? { detail } : {}),
      options,
      ...(multiSelect ? { multiSelect: true } : {}),
      ...(intent ? { intent } : {}),
    })
  }
  return out
}

export function normalizeQuestionPayload(sessionId: string, payload: unknown): PendingQuestion | null {
  const p = isRec(payload) ? payload : {}
  const wait = isRec(p.wait) ? p.wait : undefined
  const id =
    str(p.questionId) ??
    str(p.callId) ??
    str(wait?.callId) ??
    str(p.id) ??
    str(p.requestId)
  if (!id) return null
  const resolvedSessionId = str(p.sessionId) ?? sessionId
  const source: 'dsh' | 'acp' | undefined =
    p.source === 'acp' ? 'acp' : p.source === 'dsh' ? 'dsh' : undefined

  if (Array.isArray(p.questions) && p.questions.length > 0) {
    const questions = normalizeQuestionItems(p.questions, id)
    if (questions.length > 0) {
      const first = questions[0]!
      const topOptions = normalizeQuestionOptions(p.options ?? p.choices)
      const options = first.options.length > 0 ? first.options : topOptions
      const header = first.header ?? str(p.header)
      const detail = first.detail ?? str(p.detail) ?? str(p.description)
      const multiSelect = Boolean(first.multiSelect ?? p.multiSelect ?? p.multi_select)
      return {
        id,
        sessionId: resolvedSessionId,
        prompt: first.question,
        options,
        questions,
        ...(header ? { header } : {}),
        ...(detail ? { detail } : {}),
        ...(multiSelect ? { multiSelect: true } : {}),
        mode: 'choice',
        source: source ?? 'dsh',
      }
    }
  }

  const prompt = str(p.prompt) ?? str(p.question) ?? str(p.title) ?? str(p.message)
  if (!prompt) return null
  const options = normalizeQuestionOptions(p.options ?? p.choices)
  const header = str(p.header)
  const detail = str(p.detail) ?? str(p.description)
  const multiSelect = Boolean(p.multiSelect ?? p.multi_select)
  return {
    id,
    sessionId: resolvedSessionId,
    prompt,
    options,
    ...(header ? { header } : {}),
    ...(detail ? { detail } : {}),
    ...(multiSelect ? { multiSelect: true } : {}),
    ...(source ? { source } : {}),
  }
}

export function extractActiveQuestionFromProjections(
  sessionId: string,
  projections: unknown,
): { readonly present: boolean; readonly question: PendingQuestion | null } {
  if (!isRec(projections)) return { present: false, question: null }
  let present = false
  let rawUserQuestions: unknown

  if (Array.isArray(projections.changes)) {
    for (const item of projections.changes) {
      if (!isRec(item)) continue
      const key = str(item.key) ?? str(item.name)
      if (key === 'userQuestions') {
        present = true
        rawUserQuestions = item.val !== undefined ? item.val : item.value
      }
    }
  }
  if (!present && isRec(projections.values) && 'userQuestions' in projections.values) {
    present = true
    rawUserQuestions = projections.values.userQuestions
  }
  if (
    !present &&
    isRec(projections.projections) &&
    isRec(projections.projections.values) &&
    'userQuestions' in projections.projections.values
  ) {
    present = true
    rawUserQuestions = projections.projections.values.userQuestions
  }
  if (!present && 'userQuestions' in projections) {
    present = true
    rawUserQuestions = projections.userQuestions
  }
  if (!present) return { present: false, question: null }
  if (!isRec(rawUserQuestions)) return { present: true, question: null }

  const activeList = Array.isArray(rawUserQuestions.active)
    ? rawUserQuestions.active
    : Array.isArray(rawUserQuestions.pending)
      ? rawUserQuestions.pending
      : Array.isArray(rawUserQuestions.items)
        ? rawUserQuestions.items
        : null

  if (activeList) {
    for (const entry of activeList) {
      if (!isRec(entry)) continue
      const entryState = str(entry.state)?.toLowerCase() ?? str(entry.status)?.toLowerCase()
      if (entryState && SETTLED_USER_QUESTION_STATES.has(entryState)) continue
      const normalized = normalizeQuestionPayload(sessionId, { ...entry, source: 'dsh' })
      if (normalized) return { present: true, question: normalized }
    }
    return { present: true, question: null }
  }

  const topState =
    str(rawUserQuestions.state)?.toLowerCase() ?? str(rawUserQuestions.status)?.toLowerCase()
  if (topState && SETTLED_USER_QUESTION_STATES.has(topState)) {
    return { present: true, question: null }
  }
  const direct = normalizeQuestionPayload(sessionId, { ...rawUserQuestions, source: 'dsh' })
  return { present: true, question: direct }
}
