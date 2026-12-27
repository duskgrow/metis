import type {
  AcpEnrichedToolCallSnapshot,
  AcpSessionEvent,
  AcpSessionEventEnvelope,
} from './acp-service.ts'

export const ACP_PERSISTED_SLIM_VERSION = 2
export const DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES = 256 * 1024
export const MIN_TOOL_CALL_OUTPUT_BYTES = 4 * 1024

export interface SlimToolCallOptions {
  readonly maxOutputBytes?: number
  readonly deduplicate?: boolean
}

export interface TruncateUtf8HeadTailResult {
  readonly text: string
  readonly truncated: boolean
  readonly omittedBytes: number
}

const MAX_PREVIEW_CHARS_FOR_OUTPUT_TAIL_GUARD = 500
const MAX_OUTPUT_TAIL_CHARS = 16 * 1024
const STRUCTURED_OVERHEAD_RESERVE_BYTES = 128
const STRUCTURED_MAX_FIELD_FLOOR_BYTES = 16 * 1024
const STRUCTURED_MIN_FIELD_FLOOR_BYTES = 256

const STRUCTURED_TEXT_KEYS = ['stdout', 'stderr', 'output', 'content'] as const
const DIFF_TEXT_KEYS = [
  'oldText',
  'newText',
  'old_text',
  'new_text',
  'before',
  'after',
  'unified',
  'diff',
  'patch',
] as const

const PLAIN_TEXT_BLOCK_KEYS = new Set(['type', 'text'])
const WRAPPED_CONTENT_BLOCK_KEYS = new Set(['type', 'content'])

const MAX_ESTIMATE_DEPTH = 6
const MAX_ESTIMATE_ITEMS_PER_LEVEL = 64
const MAX_ESTIMATE_NODE_VISITS = 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyAllowedDefinedKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined && !allowedKeys.has(key)) {
      return false
    }
  }
  return true
}

function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

export function resolveMaxToolOutputBytes(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicit !== undefined) {
    if (explicit === Number.POSITIVE_INFINITY) {
      return Number.POSITIVE_INFINITY
    }
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
      return Math.max(MIN_TOOL_CALL_OUTPUT_BYTES, Math.floor(explicit))
    }
    console.warn(
      `[metis-acp] invalid maxToolOutputBytes (${String(explicit)}); falling back to ${DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES}`,
    )
    return DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES
  }

  const rawEnv = env.METIS_ACP_MAX_TOOL_OUTPUT_BYTES
  if (rawEnv === undefined || rawEnv.trim().length === 0) {
    return DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES
  }
  const trimmed = rawEnv.trim()
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      `[metis-acp] invalid METIS_ACP_MAX_TOOL_OUTPUT_BYTES (${JSON.stringify(rawEnv)}); falling back to ${DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES}`,
    )
    return DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES
  }
  return Math.max(MIN_TOOL_CALL_OUTPUT_BYTES, Math.floor(parsed))
}

function sliceUtf8PrefixSafe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  let bytes = 0
  let i = 0
  const len = text.length
  while (i < len) {
    const cu = text.charCodeAt(i)
    let step = 1
    let cpBytes: number
    if (cu <= 0x7f) {
      cpBytes = 1
    } else if (cu <= 0x7ff) {
      cpBytes = 2
    } else if (cu >= 0xd800 && cu <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2
        cpBytes = 4
      } else {
        cpBytes = 3
      }
    } else {
      cpBytes = 3
    }
    if (bytes + cpBytes > maxBytes) {
      break
    }
    bytes += cpBytes
    i += step
  }
  return text.slice(0, i)
}

function sliceUtf8SuffixSafe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  let bytes = 0
  let i = text.length
  while (i > 0) {
    const cu = text.charCodeAt(i - 1)
    let step = 1
    let cpBytes: number
    if (cu <= 0x7f) {
      cpBytes = 1
    } else if (cu <= 0x7ff) {
      cpBytes = 2
    } else if (cu >= 0xdc00 && cu <= 0xdfff && i - 2 >= 0) {
      const prev = text.charCodeAt(i - 2)
      if (prev >= 0xd800 && prev <= 0xdbff) {
        step = 2
        cpBytes = 4
      } else {
        cpBytes = 3
      }
    } else {
      cpBytes = 3
    }
    if (bytes + cpBytes > maxBytes) {
      break
    }
    bytes += cpBytes
    i -= step
  }
  return text.slice(i)
}

export function truncateUtf8HeadTail(text: string, maxBytes: number): TruncateUtf8HeadTailResult {
  if (maxBytes === Number.POSITIVE_INFINITY || Number.isNaN(maxBytes)) {
    return { text, truncated: false, omittedBytes: 0 }
  }
  const budget = Math.floor(maxBytes)
  if (budget <= 0) {
    const actualBytes = Buffer.byteLength(text, 'utf8')
    return { text: '', truncated: actualBytes > 0, omittedBytes: actualBytes }
  }
  if (text.length * 3 <= budget) {
    return { text, truncated: false, omittedBytes: 0 }
  }

  const actualBytes = Buffer.byteLength(text, 'utf8')
  if (actualBytes <= budget) {
    return { text, truncated: false, omittedBytes: 0 }
  }

  const worstCaseMarker = `\n\n… [metis-acp: truncated ${actualBytes} bytes of oversized tool output (total ${actualBytes} bytes)] …\n\n`
  const markerBudget = Buffer.byteLength(worstCaseMarker, 'utf8')
  if (budget < markerBudget) {
    const headOnly = sliceUtf8PrefixSafe(text, budget)
    const omittedBytes = actualBytes - Buffer.byteLength(headOnly, 'utf8')
    return { text: headOnly, truncated: true, omittedBytes }
  }

  const payloadBudget = Math.max(0, budget - markerBudget)
  const headBudget = Math.floor(payloadBudget * 0.75)
  const tailBudget = payloadBudget - headBudget
  const head = sliceUtf8PrefixSafe(text, headBudget)
  const tail = sliceUtf8SuffixSafe(text, tailBudget)
  const omittedBytes =
    actualBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8')
  const marker = `\n\n… [metis-acp: truncated ${omittedBytes} bytes of oversized tool output (total ${actualBytes} bytes)] …\n\n`
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    omittedBytes,
  }
}

function extractPlainTextBlock(block: unknown): string | undefined {
  if (typeof block === 'string') {
    return block
  }
  if (!isRecord(block)) {
    return undefined
  }
  if (block.type === 'content' && isRecord(block.content)) {
    if (!hasOnlyAllowedDefinedKeys(block, WRAPPED_CONTENT_BLOCK_KEYS)) {
      return undefined
    }
    const inner = block.content
    if (
      (inner.type === undefined || inner.type === 'text') &&
      typeof inner.text === 'string' &&
      hasOnlyAllowedDefinedKeys(inner, PLAIN_TEXT_BLOCK_KEYS)
    ) {
      return inner.text
    }
    return undefined
  }
  if (
    (block.type === undefined || block.type === 'text') &&
    typeof block.text === 'string' &&
    hasOnlyAllowedDefinedKeys(block, PLAIN_TEXT_BLOCK_KEYS)
  ) {
    return block.text
  }
  return undefined
}

export function extractPlainTextOnlyToolContent(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length === 0) {
    return undefined
  }
  const parts: string[] = []
  for (const item of content) {
    const text = extractPlainTextBlock(item)
    if (text === undefined) {
      return undefined
    }
    if (text.length > 0) {
      parts.push(text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

type StructuredTextField =
  | {
      readonly kind: 'key'
      readonly key: (typeof STRUCTURED_TEXT_KEYS)[number]
      readonly text: string
      readonly bytes: number
    }
  | {
      readonly kind: 'content_array_text'
      readonly index: number
      readonly text: string
      readonly bytes: number
    }
  | {
      readonly kind: 'content_array_wrapped_text'
      readonly index: number
      readonly text: string
      readonly bytes: number
    }

function collectStructuredTextFields(rawOutput: Record<string, unknown>): StructuredTextField[] {
  const fields: StructuredTextField[] = []
  for (const key of STRUCTURED_TEXT_KEYS) {
    const val = rawOutput[key]
    if (typeof val === 'string' && val.length > 0) {
      fields.push({
        kind: 'key',
        key,
        text: val,
        bytes: Buffer.byteLength(val, 'utf8'),
      })
    }
  }
  if (Array.isArray(rawOutput.content)) {
    for (let i = 0; i < rawOutput.content.length; i += 1) {
      const item = rawOutput.content[i]
      if (!isRecord(item)) continue
      if (
        (item.type === undefined || item.type === 'text') &&
        typeof item.text === 'string' &&
        item.text.length > 0
      ) {
        fields.push({
          kind: 'content_array_text',
          index: i,
          text: item.text,
          bytes: Buffer.byteLength(item.text, 'utf8'),
        })
      } else if (
        item.type === 'content' &&
        isRecord(item.content) &&
        (item.content.type === undefined || item.content.type === 'text') &&
        typeof item.content.text === 'string' &&
        item.content.text.length > 0
      ) {
        fields.push({
          kind: 'content_array_wrapped_text',
          index: i,
          text: item.content.text,
          bytes: Buffer.byteLength(item.content.text, 'utf8'),
        })
      }
    }
  }
  return fields
}

function allocateStructuredFieldBudgets(
  fields: readonly StructuredTextField[],
  totalBudget: number,
  cap: number,
): number[] {
  const count = fields.length
  if (count === 0) return []
  const perFieldFloor = Math.min(
    STRUCTURED_MAX_FIELD_FLOOR_BYTES,
    Math.max(
      STRUCTURED_MIN_FIELD_FLOOR_BYTES,
      Math.floor((cap - STRUCTURED_OVERHEAD_RESERVE_BYTES) / count),
    ),
  )
  const effectiveFloor = Math.min(perFieldFloor, Math.floor(totalBudget / count))
  const budgets = fields.map((f) => Math.min(f.bytes, effectiveFloor))
  let allocated = 0
  for (const b of budgets) {
    allocated += b
  }
  const surplus = Math.max(0, totalBudget - allocated)
  let totalNeed = 0
  for (let i = 0; i < count; i += 1) {
    const field = fields[i]
    const base = budgets[i]
    if (field !== undefined && base !== undefined && field.bytes > base) {
      totalNeed += field.bytes - base
    }
  }
  if (totalNeed > 0 && surplus > 0) {
    for (let i = 0; i < count; i += 1) {
      const field = fields[i]
      const base = budgets[i]
      if (field !== undefined && base !== undefined && field.bytes > base) {
        const need = field.bytes - base
        budgets[i] =
          totalNeed <= surplus ? field.bytes : base + Math.floor(surplus * (need / totalNeed))
      }
    }
  }
  return budgets
}

function applyStructuredFieldBudgets(
  rawOutput: Record<string, unknown>,
  fields: readonly StructuredTextField[],
  budgets: readonly number[],
): { readonly value: Record<string, unknown>; readonly truncated: boolean } {
  let nextObj: Record<string, unknown> | undefined
  let nextContentArr: unknown[] | undefined
  let truncated = false

  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]
    const budget = budgets[i]
    if (field === undefined || budget === undefined || field.bytes <= budget) {
      continue
    }
    const res = truncateUtf8HeadTail(field.text, budget)
    if (!res.truncated) continue
    truncated = true
    if (nextObj === undefined) {
      nextObj = { ...rawOutput }
    }
    if (field.kind === 'key') {
      nextObj[field.key] = res.text
    } else {
      if (nextContentArr === undefined && Array.isArray(rawOutput.content)) {
        nextContentArr = [...rawOutput.content]
        nextObj.content = nextContentArr
      }
      if (nextContentArr !== undefined) {
        const origItem = nextContentArr[field.index]
        if (isRecord(origItem)) {
          if (field.kind === 'content_array_text') {
            nextContentArr[field.index] = { ...origItem, text: res.text }
          } else if (isRecord(origItem.content)) {
            nextContentArr[field.index] = {
              ...origItem,
              content: { ...origItem.content, text: res.text },
            }
          }
        }
      }
    }
  }

  return { value: nextObj ?? rawOutput, truncated }
}

function capStructuredRawOutput(
  rawOutput: Record<string, unknown>,
  cap: number,
): { readonly value: unknown; readonly truncated: boolean } {
  const fields = collectStructuredTextFields(rawOutput)
  let totalTextBytes = 0
  for (const field of fields) {
    totalTextBytes += field.bytes
  }

  const baseTextBudget = Math.max(0, cap - STRUCTURED_OVERHEAD_RESERVE_BYTES)
  let targetTextBudget = baseTextBudget

  if (totalTextBytes <= baseTextBudget) {
    const serialized = safeJsonStringify(rawOutput)
    if (serialized === undefined) {
      return { value: rawOutput, truncated: false }
    }
    const serializedBytes = Buffer.byteLength(serialized, 'utf8')
    if (serializedBytes <= cap) {
      return { value: rawOutput, truncated: false }
    }
    if (fields.length === 0) {
      const degraded = truncateUtf8HeadTail(serialized, cap)
      return { value: degraded.text, truncated: true }
    }
    targetTextBudget = Math.max(0, Math.floor(totalTextBytes * (baseTextBudget / serializedBytes)))
  }

  const pass1Budgets = allocateStructuredFieldBudgets(fields, targetTextBudget, cap)
  let current = applyStructuredFieldBudgets(rawOutput, fields, pass1Budgets)
  let serialized = safeJsonStringify(current.value)
  if (serialized === undefined) {
    return current
  }
  let serializedBytes = Buffer.byteLength(serialized, 'utf8')
  if (serializedBytes <= cap) {
    return current
  }

  // One retry pass if JSON escaping (e.g. multi-line \n -> \\n) pushed the
  // structured object slightly over cap, keeping it structured when feasible.
  if (current.truncated && targetTextBudget > 0) {
    const retryBudget = Math.max(
      0,
      Math.floor(targetTextBudget * (cap / serializedBytes)) - 64,
    )
    if (retryBudget < targetTextBudget) {
      const pass2Budgets = allocateStructuredFieldBudgets(fields, retryBudget, cap)
      const retried = applyStructuredFieldBudgets(rawOutput, fields, pass2Budgets)
      const retriedSerialized = safeJsonStringify(retried.value)
      if (retriedSerialized !== undefined) {
        current = retried
        serialized = retriedSerialized
        serializedBytes = Buffer.byteLength(retriedSerialized, 'utf8')
        if (serializedBytes <= cap) {
          return current
        }
      }
    }
  }

  const degraded = truncateUtf8HeadTail(serialized, cap)
  return { value: degraded.text, truncated: true }
}

function capDiffRecordFields(
  record: Record<string, unknown>,
  cap: number,
): { readonly record: Record<string, unknown>; readonly truncated: boolean } {
  let next: Record<string, unknown> | undefined
  let truncated = false
  for (const key of DIFF_TEXT_KEYS) {
    const val = record[key]
    if (typeof val !== 'string') continue
    const res = truncateUtf8HeadTail(val, cap)
    if (res.truncated) {
      truncated = true
      if (next === undefined) {
        next = { ...record }
      }
      next[key] = res.text
    }
  }
  return { record: next ?? record, truncated }
}

function capContentBlocks(
  content: readonly unknown[],
  cap: number,
): { readonly content: readonly unknown[]; readonly truncated: boolean } {
  let nextArr: unknown[] | undefined
  let truncated = false

  for (let i = 0; i < content.length; i += 1) {
    const item = content[i]
    let nextItem: unknown = item
    let itemTruncated = false

    if (typeof item === 'string') {
      const res = truncateUtf8HeadTail(item, cap)
      if (res.truncated) {
        nextItem = res.text
        itemTruncated = true
      }
    } else if (isRecord(item)) {
      if (item.type === 'diff') {
        const capped = capDiffRecordFields(item, cap)
        if (capped.truncated) {
          nextItem = capped.record
          itemTruncated = true
        }
      } else if (
        (item.type === undefined || item.type === 'text') &&
        typeof item.text === 'string'
      ) {
        const res = truncateUtf8HeadTail(item.text, cap)
        if (res.truncated) {
          nextItem = { ...item, text: res.text }
          itemTruncated = true
        }
      } else if (item.type === 'content' && isRecord(item.content)) {
        const inner = item.content
        if (inner.type === 'diff') {
          const capped = capDiffRecordFields(inner, cap)
          if (capped.truncated) {
            nextItem = { ...item, content: capped.record }
            itemTruncated = true
          }
        } else if (
          (inner.type === undefined || inner.type === 'text') &&
          typeof inner.text === 'string'
        ) {
          const res = truncateUtf8HeadTail(inner.text, cap)
          if (res.truncated) {
            nextItem = { ...item, content: { ...inner, text: res.text } }
            itemTruncated = true
          }
        }
      }
    }

    if (itemTruncated) {
      truncated = true
      if (nextArr === undefined) {
        nextArr = [...content]
      }
      nextArr[i] = nextItem
    }
  }

  return { content: nextArr ?? content, truncated }
}

export function capToolCallSnapshotOutput(
  tool: AcpEnrichedToolCallSnapshot,
  maxBytes?: number,
): AcpEnrichedToolCallSnapshot {
  if (maxBytes === Number.POSITIVE_INFINITY) {
    return tool
  }
  const baseCap =
    maxBytes === undefined
      ? DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES
      : resolveMaxToolOutputBytes(maxBytes, {})
  if (!Number.isFinite(baseCap)) {
    return tool
  }
  const effectiveCap = tool.streaming === true ? baseCap * 2 : baseCap

  let nextRawOutput = tool.rawOutput
  let nextTextContent = tool.textContent
  let nextOutputTail = tool.outputTail
  let nextContent = tool.content
  let didTruncate = false

  if (typeof tool.rawOutput === 'string') {
    const res = truncateUtf8HeadTail(tool.rawOutput, effectiveCap)
    if (res.truncated) {
      nextRawOutput = res.text
      didTruncate = true
    }
  } else if (isRecord(tool.rawOutput)) {
    const res = capStructuredRawOutput(tool.rawOutput, effectiveCap)
    if (res.truncated) {
      nextRawOutput = res.value
      didTruncate = true
    }
  } else if (Array.isArray(tool.rawOutput)) {
    const serialized = safeJsonStringify(tool.rawOutput)
    if (serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > effectiveCap) {
      nextRawOutput = truncateUtf8HeadTail(serialized, effectiveCap).text
      didTruncate = true
    }
  }

  if (typeof tool.textContent === 'string') {
    const res = truncateUtf8HeadTail(tool.textContent, effectiveCap)
    if (res.truncated) {
      nextTextContent = res.text
      didTruncate = true
    }
  }

  if (typeof tool.outputTail === 'string') {
    const res = truncateUtf8HeadTail(tool.outputTail, effectiveCap)
    if (res.truncated) {
      nextOutputTail = res.text
      didTruncate = true
    }
  }

  if (Array.isArray(tool.content)) {
    const res = capContentBlocks(tool.content, effectiveCap)
    if (res.truncated) {
      nextContent = res.content
      didTruncate = true
    }
  }

  if (!didTruncate) {
    return tool
  }

  return {
    ...tool,
    ...(nextRawOutput !== tool.rawOutput ? { rawOutput: nextRawOutput } : {}),
    ...(nextTextContent !== tool.textContent ? { textContent: nextTextContent } : {}),
    ...(nextOutputTail !== tool.outputTail ? { outputTail: nextOutputTail } : {}),
    ...(nextContent !== tool.content ? { content: nextContent } : {}),
    truncated: true,
  }
}

export function slimToolCallSnapshot(
  tool: AcpEnrichedToolCallSnapshot,
  opts?: SlimToolCallOptions,
): AcpEnrichedToolCallSnapshot {
  const capped = capToolCallSnapshotOutput(tool, opts?.maxOutputBytes)
  if (opts?.deduplicate === false) {
    return capped
  }

  const plainContentText = extractPlainTextOnlyToolContent(capped.content)
  let dropContent = false
  let dropTextContent = false

  if (typeof capped.rawOutput === 'string') {
    if (plainContentText !== undefined && plainContentText === capped.rawOutput) {
      dropContent = true
    }
    if (capped.textContent === capped.rawOutput) {
      dropTextContent = true
    }
  } else if (capped.rawOutput !== undefined) {
    // Preserve textContent for structured rawOutput (avoids JSON preview & keeps execute combined view).
    if (
      typeof capped.textContent === 'string' &&
      plainContentText !== undefined &&
      plainContentText === capped.textContent
    ) {
      dropContent = true
    }
  } else if (typeof capped.textContent === 'string') {
    if (plainContentText !== undefined && plainContentText === capped.textContent) {
      dropContent = true
    }
  }

  const remainingTextContent = dropTextContent ? undefined : capped.textContent
  const canonicalText =
    remainingTextContent ?? (typeof capped.rawOutput === 'string' ? capped.rawOutput : undefined)

  const dropOutputTail =
    typeof capped.outputTail === 'string' &&
    capped.outputTail.length > 0 &&
    canonicalText !== undefined &&
    !canonicalText.includes('\u0000') &&
    capped.outputTail === canonicalText &&
    canonicalText.length <= MAX_OUTPUT_TAIL_CHARS &&
    (canonicalText.length > MAX_PREVIEW_CHARS_FOR_OUTPUT_TAIL_GUARD || capped.streaming === true)

  if (!dropContent && !dropTextContent && !dropOutputTail) {
    return capped
  }

  const next: Record<string, unknown> = { ...capped }
  if (dropContent) delete next.content
  if (dropTextContent) delete next.textContent
  if (dropOutputTail) delete next.outputTail
  return next as unknown as AcpEnrichedToolCallSnapshot
}

export function slimSessionEvent(
  event: AcpSessionEvent,
  opts?: SlimToolCallOptions,
): AcpSessionEvent {
  if (event.kind !== 'tool_call') {
    return event
  }
  const slimmedTool = slimToolCallSnapshot(event.tool, opts)
  if (slimmedTool === event.tool) {
    return event
  }
  return {
    ...event,
    tool: slimmedTool,
  }
}

export function slimSessionEventEnvelope(
  envelope: AcpSessionEventEnvelope,
  opts?: SlimToolCallOptions,
): AcpSessionEventEnvelope {
  const slimmedEvent = slimSessionEvent(envelope.event, opts)
  if (slimmedEvent === envelope.event) {
    return envelope
  }
  return {
    ...envelope,
    event: slimmedEvent,
  }
}

interface EstimateBudget {
  remaining: number
}

function estimateUnknownBytes(value: unknown, depth: number, budget: EstimateBudget): number {
  if (value === null || value === undefined) return 8
  const valueType = typeof value
  if (valueType === 'boolean' || valueType === 'number' || valueType === 'symbol') return 8
  if (valueType === 'bigint') return 16
  if (valueType === 'function') return 32
  if (valueType === 'string') {
    return 24 + (value as string).length * 2
  }

  if (budget.remaining <= 0) {
    return 48
  }
  budget.remaining -= 1

  if (ArrayBuffer.isView(value)) {
    return 32 + value.byteLength
  }
  if (value instanceof ArrayBuffer) {
    return 32 + value.byteLength
  }
  if (value instanceof Date) {
    return 32
  }

  if (Array.isArray(value)) {
    const len = value.length
    const base = 32 + len * 8
    if (len === 0 || depth >= MAX_ESTIMATE_DEPTH) {
      return base
    }
    const sampleLimit = Math.min(len, MAX_ESTIMATE_ITEMS_PER_LEVEL)
    let sampledSum = 0
    let sampledCount = 0
    for (let i = 0; i < sampleLimit; i += 1) {
      if (budget.remaining <= 0) break
      sampledSum += estimateUnknownBytes(value[i], depth + 1, budget)
      sampledCount += 1
    }
    if (sampledCount === 0) return base
    const extrapolated =
      len > sampledCount ? Math.round(sampledSum * (len / sampledCount)) : sampledSum
    return base + extrapolated
  }

  if (value instanceof Map) {
    const size = value.size
    const base = 48 + size * 16
    if (size === 0 || depth >= MAX_ESTIMATE_DEPTH) {
      return base
    }
    const sampleLimit = Math.min(size, MAX_ESTIMATE_ITEMS_PER_LEVEL)
    let sampledSum = 0
    let sampledCount = 0
    for (const [k, v] of value) {
      if (sampledCount >= sampleLimit || budget.remaining <= 0) break
      sampledSum +=
        estimateUnknownBytes(k, depth + 1, budget) + estimateUnknownBytes(v, depth + 1, budget)
      sampledCount += 1
    }
    if (sampledCount === 0) return base
    const extrapolated =
      size > sampledCount ? Math.round(sampledSum * (size / sampledCount)) : sampledSum
    return base + extrapolated
  }

  if (value instanceof Set) {
    const size = value.size
    const base = 48 + size * 8
    if (size === 0 || depth >= MAX_ESTIMATE_DEPTH) {
      return base
    }
    const sampleLimit = Math.min(size, MAX_ESTIMATE_ITEMS_PER_LEVEL)
    let sampledSum = 0
    let sampledCount = 0
    for (const item of value) {
      if (sampledCount >= sampleLimit || budget.remaining <= 0) break
      sampledSum += estimateUnknownBytes(item, depth + 1, budget)
      sampledCount += 1
    }
    if (sampledCount === 0) return base
    const extrapolated =
      size > sampledCount ? Math.round(sampledSum * (size / sampledCount)) : sampledSum
    return base + extrapolated
  }

  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  const keyCount = keys.length
  const base = 48
  if (keyCount === 0) return base
  if (depth >= MAX_ESTIMATE_DEPTH) {
    return base + keyCount * 24
  }
  const sampleLimit = Math.min(keyCount, MAX_ESTIMATE_ITEMS_PER_LEVEL)
  let sampledSum = 0
  let sampledCount = 0
  for (let i = 0; i < sampleLimit; i += 1) {
    if (budget.remaining <= 0) break
    const key = keys[i]
    if (key === undefined) continue
    sampledSum += 16 + key.length * 2 + estimateUnknownBytes(record[key], depth + 1, budget)
    sampledCount += 1
  }
  if (sampledCount === 0) return base + keyCount * 24
  const extrapolated =
    keyCount > sampledCount ? Math.round(sampledSum * (keyCount / sampledCount)) : sampledSum
  return base + extrapolated
}

export function estimateEventEnvelopeBytes(envelope: AcpSessionEventEnvelope): number {
  return estimateUnknownBytes(envelope, 0, { remaining: MAX_ESTIMATE_NODE_VISITS })
}

export function estimateEventsArrayBytes(events: readonly AcpSessionEventEnvelope[]): number {
  let total = 0
  for (const envelope of events) {
    total += estimateEventEnvelopeBytes(envelope)
  }
  return total
}
