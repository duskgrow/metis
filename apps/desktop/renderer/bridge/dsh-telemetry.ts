import { formatUserError } from './error-messages'
import type { PendingApproval, PendingQuestion, SessionTelemetry } from './types'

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

export function applyProjectionsToTelemetry(telemetry: SessionTelemetry, values: Record<string, unknown>): boolean {
  let changed = false
  const cp = isRec(values.contextPressure) ? values.contextPressure : null
  if (cp) {
    const cw = num(cp.contextWindow)
    if (cw !== undefined && cw > 0) { telemetry.contextWindow = Math.round(cw); changed = true }
    const used = num(cp.projectedTokens) ?? num(cp.pressureTokens)
    if (used !== undefined && used >= 0) { telemetry.contextUsedTokens = Math.round(used); changed = true }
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
  if (input !== undefined) telemetry.uncachedInputTokens = Math.round(input)
  if (cacheRead !== undefined) telemetry.cacheReadTokens = Math.round(cacheRead)
  if (cacheWrite !== undefined) telemetry.cacheWriteTokens = Math.round(cacheWrite)
  if (output !== undefined) telemetry.outputTokens = Math.round(output)
  const totalIn = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (totalIn > 0) {
    telemetry.cacheHitPct = Math.round(((cacheRead ?? 0) / totalIn) * 100)
    telemetry.contextUsedTokens = Math.round(totalIn)
    if (!telemetry.contextWindow && contextWindowFallback && contextWindowFallback > 0) telemetry.contextWindow = Math.round(contextWindowFallback)
    recomputeContextPct(telemetry)
  }
  return true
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
    return formatUserError(raw ?? '会话执行出错')
  }
  if (data.reason === 'error' || ev.reason === 'error') {
    const raw = isRec(data.error) ? str(data.error.message) ?? str(data.error.code) : str(data.error)
    return formatUserError(raw ?? '会话执行出错')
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
  const command = str(p.command) ?? str(p.summary) ?? str(p.detail) ?? (isRec(p.input) ? JSON.stringify(p.input) : toolName)
  const displayReason = isRec(p.displayReason)
    ? (str(p.displayReason.zh) ?? str(p.displayReason.en))
    : undefined
  return { id, sessionId: str(p.sessionId) ?? sessionId, hostName, cwd: str(p.cwd) ?? '', toolName, command, riskLevel: riskRaw === 'destructive' || riskRaw === 'high' ? 'destructive' : 'write', reason: displayReason ?? str(p.reason) ?? str(p.description) ?? '需要人工确认后继续执行。' }
}

export function normalizeQuestionPayload(sessionId: string, payload: unknown): PendingQuestion | null {
  const p = isRec(payload) ? payload : {}, id = str(p.questionId) ?? str(p.id) ?? str(p.requestId), prompt = str(p.prompt) ?? str(p.question) ?? str(p.title)
  if (!id || !prompt) return null
  const options = (Array.isArray(p.options) ? p.options : []).map((opt, idx) =>
    typeof opt === 'string' ? { key: String(idx + 1), label: opt, detail: '' }
      : isRec(opt) ? { key: str(opt.key) ?? str(opt.value) ?? String(idx + 1), label: str(opt.label) ?? str(opt.title) ?? `选项 ${idx + 1}`, detail: str(opt.detail) ?? str(opt.description) ?? '' }
        : { key: String(idx + 1), label: String(opt), detail: '' },
  )
  return { id, sessionId: str(p.sessionId) ?? sessionId, prompt, options }
}
