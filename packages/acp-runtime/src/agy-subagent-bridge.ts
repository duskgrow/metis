import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AcpToolCallSnapshot, NormalizedSessionEvent } from './types.ts'

export interface AgySubagentUsageSummary {
  readonly contextUsedTokens?: number
  readonly uncachedInputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly outputTokens?: number
  readonly totalMs?: number
  readonly turnCount?: number
}

export interface AgySubagentSnapshot {
  readonly childDriverSessionId: string
  readonly parentDriverSessionId: string
  readonly title: string
  readonly role?: string
  readonly typeName?: string
  readonly model?: string
  readonly usage?: AgySubagentUsageSummary
  readonly state: 'running' | 'idle' | 'error'
  readonly rawState?: string
  readonly stopReason?: string
  readonly spawnStepIndex?: number
  readonly cwd?: string
  readonly createdAtMs?: number
  readonly updatedAtMs?: number
  readonly lastTurnCompleted?: boolean
  readonly errorMessage?: string
  readonly replyPreview?: string
}

export interface DiscoverAgySubagentsOptions {
  readonly brainDir?: string
  readonly parentState?: 'running' | 'idle' | 'error' | string
  readonly now?: () => number
  readonly idleStaleThresholdMs?: number
}

export interface ReadAgySubagentTranscriptOptions {
  readonly brainDir?: string
  readonly parentDriverSessionId?: string
  readonly sessionId?: string
}

export interface AgySubagentTranscriptEntry {
  readonly event: NormalizedSessionEvent
  readonly timestampMs?: number
}

type Rec = Record<string, unknown>

const DEFAULT_IDLE_STALE_THRESHOLD_MS = 10_000
const REPLY_PREVIEW_MAX_CHARS = 240
const BACKGROUND_TASK_STARTED_RE =
  /Tool is running as a background task with task id:\s*([^\s\n]+)/i
const BACKGROUND_TASK_FINISHED_RE =
  /Task id "([^"]+)"\s+(?:finished|was\s+cancel(?:l)?ed)\s+with result:\s*/i

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export function getDefaultAgyBrainDir(): string {
  return join(homedir(), '.gemini', 'antigravity-cli', 'brain')
}

function parseIsoMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value)
  }
  return parseIsoMs(value)
}

function workspaceUriToPath(uri: string): string | undefined {
  const trimmed = uri.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed)
    } catch {
      return trimmed.replace(/^file:\/\//i, '')
    }
  }
  return trimmed
}

function truncatePreview(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= REPLY_PREVIEW_MAX_CHARS) return compact
  return `${compact.slice(0, REPLY_PREVIEW_MAX_CHARS - 1)}…`
}

interface ParsedInboxMessage {
  readonly id?: string
  readonly sender?: string
  readonly recipient?: string
  readonly content: string
  readonly timestampMs?: number
  readonly sourceConversationId?: string
  readonly toolName?: string
}

async function readParentInboxMessages(
  brainDir: string,
  parentDriverSessionId: string,
): Promise<ParsedInboxMessage[]> {
  const messagesDir = join(brainDir, parentDriverSessionId, '.system_generated', 'messages')
  let entries: string[]
  try {
    entries = await readdir(messagesDir)
  } catch {
    return []
  }

  const out: ParsedInboxMessage[] = []
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = await readFile(join(messagesDir, name), 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isRec(parsed)) continue
      const sender = str(parsed.sender)
      const content = typeof parsed.content === 'string' ? parsed.content : undefined
      if (!sender && content === undefined) continue
      const sourceMeta = isRec(parsed.sourceMetadata) ? parsed.sourceMetadata : undefined
      const sourceTool = sourceMeta && isRec(sourceMeta.tool) ? sourceMeta.tool : undefined
      const sourceToolCall = sourceTool && isRec(sourceTool.toolCall) ? sourceTool.toolCall : undefined
      const sourceConversationId =
        (sourceMeta ? str(sourceMeta.conversationId) : undefined) ??
        (sourceTool ? str(sourceTool.conversationId) : undefined)
      out.push({
        ...(str(parsed.id) ? { id: str(parsed.id) } : {}),
        ...(sender ? { sender } : {}),
        ...(str(parsed.recipient) ? { recipient: str(parsed.recipient) } : {}),
        content: content ?? '',
        ...(parseIsoMs(parsed.timestamp) !== undefined ? { timestampMs: parseIsoMs(parsed.timestamp) } : {}),
        ...(sourceConversationId ? { sourceConversationId } : {}),
        ...(sourceToolCall && str(sourceToolCall.name) ? { toolName: str(sourceToolCall.name) } : {}),
      })
    } catch {
      // Ignore malformed JSON or non-message metadata files (e.g. read-state maps).
    }
  }

  out.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0))
  return out
}

interface TranscriptSummary {
  readonly exists: boolean
  readonly mtimeMs?: number
  readonly firstCreatedAtMs?: number
  readonly lastCreatedAtMs?: number
  readonly model?: string
  readonly usage?: AgySubagentUsageSummary
  readonly lastType?: string
  readonly lastStatus?: string
  readonly lastHasContent: boolean
  readonly lastHasToolCalls: boolean
  readonly lastError?: string
  readonly completedTurn: boolean
  readonly terminalError?: string
}

async function resolveTranscriptPath(brainDir: string, childDriverSessionId: string): Promise<string | undefined> {
  const logsDir = join(brainDir, childDriverSessionId, '.system_generated', 'logs')
  for (const filename of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const candidate = join(logsDir, filename)
    try {
      const info = await stat(candidate)
      if (info.isFile()) return candidate
    } catch {
      // Try fallback transcript file.
    }
  }
  return undefined
}

async function inspectTranscriptSummary(
  brainDir: string,
  childDriverSessionId: string,
): Promise<TranscriptSummary> {
  const transcriptPath = await resolveTranscriptPath(brainDir, childDriverSessionId)
  if (!transcriptPath) {
    return {
      exists: false,
      lastHasContent: false,
      lastHasToolCalls: false,
      completedTurn: false,
    }
  }

  let mtimeMs: number | undefined
  let rawText: string
  try {
    const [info, content] = await Promise.all([stat(transcriptPath), readFile(transcriptPath, 'utf8')])
    mtimeMs = info.mtimeMs
    rawText = content
  } catch {
    return {
      exists: false,
      lastHasContent: false,
      lastHasToolCalls: false,
      completedTurn: false,
    }
  }

  let firstCreatedAtMs: number | undefined
  let lastCreatedAtMs: number | undefined
  let lastEntry: Rec | undefined
  let sentMessageToParent = false
  let lastModel: string | undefined
  let uncachedInputTokens = 0
  let sawInputTokens = false
  let cacheReadTokens = 0
  let sawCacheReadTokens = false
  let cacheWriteTokens = 0
  let sawCacheWriteTokens = false
  let outputTokens = 0
  let sawOutputTokens = false
  let latestContextUsedTokens: number | undefined
  let turnCount = 0
  const pendingBackgroundTasks = new Set<string>()

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      // Ignore partial/corrupt trailing JSONL lines while agy is writing.
      continue
    }
    if (!isRec(parsed)) continue
    const ts = parseTimestampMs(parsed.created_at) ?? parseTimestampMs(parsed.timestamp)
    if (ts !== undefined) {
      if (firstCreatedAtMs === undefined) firstCreatedAtMs = ts
      lastCreatedAtMs = ts
    }
    if (str(parsed.type)?.toUpperCase() === 'PLANNER_RESPONSE') {
      turnCount += 1
      const entryModel = str(parsed.model)
      if (entryModel) lastModel = entryModel
      const inTok = num(parsed.input_tokens)
      const outTok = num(parsed.output_tokens)
      const cacheRead = num(parsed.cache_read_tokens)
      const cacheWrite = num(parsed.cache_write_tokens)
      if (inTok !== undefined && inTok >= 0) {
        uncachedInputTokens += inTok
        sawInputTokens = true
      }
      if (outTok !== undefined && outTok >= 0) {
        outputTokens += outTok
        sawOutputTokens = true
      }
      if (cacheRead !== undefined && cacheRead >= 0) {
        cacheReadTokens += cacheRead
        sawCacheReadTokens = true
      }
      if (cacheWrite !== undefined && cacheWrite >= 0) {
        cacheWriteTokens += cacheWrite
        sawCacheWriteTokens = true
      }
      if (
        (inTok !== undefined && inTok >= 0) ||
        (cacheRead !== undefined && cacheRead >= 0) ||
        (cacheWrite !== undefined && cacheWrite >= 0)
      ) {
        const stepContext = (inTok ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
        if (stepContext > 0) {
          latestContextUsedTokens = Math.round(stepContext)
        }
      }
    }
    if (Array.isArray(parsed.tool_calls)) {
      for (const tc of parsed.tool_calls) {
        if (isRec(tc) && str(tc.name) === 'send_message') {
          sentMessageToParent = true
        }
      }
    }
    // Long-running commands execute asynchronously in agy ("background tasks").
    // Track their lifetime by task id so a "Waiting for ..." planner response
    // does not prematurely look like a completed turn while a task still runs.
    const entryContent = typeof parsed.content === 'string' ? parsed.content : ''
    const startedTaskId = entryContent.match(BACKGROUND_TASK_STARTED_RE)?.[1]
    if (startedTaskId) pendingBackgroundTasks.add(startedTaskId)
    const finishedTaskId = entryContent.match(BACKGROUND_TASK_FINISHED_RE)?.[1]
    if (finishedTaskId) pendingBackgroundTasks.delete(finishedTaskId)
    lastEntry = parsed
  }

  const totalMs =
    firstCreatedAtMs !== undefined &&
    lastCreatedAtMs !== undefined &&
    lastCreatedAtMs >= firstCreatedAtMs
      ? Math.round(lastCreatedAtMs - firstCreatedAtMs)
      : undefined
  const hasUsageData =
    latestContextUsedTokens !== undefined ||
    sawInputTokens ||
    sawCacheReadTokens ||
    sawCacheWriteTokens ||
    sawOutputTokens
  const usage: AgySubagentUsageSummary | undefined = hasUsageData
    ? {
        ...(latestContextUsedTokens !== undefined ? { contextUsedTokens: latestContextUsedTokens } : {}),
        ...(sawInputTokens ? { uncachedInputTokens: Math.round(uncachedInputTokens) } : {}),
        ...(sawCacheReadTokens ? { cacheReadTokens: Math.round(cacheReadTokens) } : {}),
        ...(sawCacheWriteTokens ? { cacheWriteTokens: Math.round(cacheWriteTokens) } : {}),
        ...(sawOutputTokens ? { outputTokens: Math.round(outputTokens) } : {}),
        ...(totalMs !== undefined && totalMs > 0 ? { totalMs } : {}),
        ...(turnCount > 0 ? { turnCount } : {}),
      }
    : undefined

  if (!lastEntry) {
    return {
      exists: true,
      ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      lastHasContent: false,
      lastHasToolCalls: false,
      completedTurn: false,
    }
  }

  const lastType = str(lastEntry.type)?.toUpperCase()
  const lastStatus = str(lastEntry.status)?.toUpperCase()
  const lastHasContent = typeof lastEntry.content === 'string' && lastEntry.content.trim().length > 0
  const lastHasToolCalls = Array.isArray(lastEntry.tool_calls) && lastEntry.tool_calls.length > 0
  const lastError = str(lastEntry.error)

  const isTerminalError =
    lastType === 'ERROR_MESSAGE' ||
    (lastType === 'PLANNER_RESPONSE' && (lastStatus === 'ERROR' || lastStatus === 'FAILED')) ||
    (lastStatus === 'FAILED' && Boolean(lastError))

  const isTerminalDone =
    !isTerminalError &&
    pendingBackgroundTasks.size === 0 &&
    ((lastType === 'PLANNER_RESPONSE' &&
      (lastStatus === 'DONE' || lastStatus === 'COMPLETED') &&
      !lastHasToolCalls) ||
      (sentMessageToParent && lastType === 'GENERIC' && (lastStatus === 'DONE' || lastStatus === 'COMPLETED')) ||
      (lastType === 'DONE' || lastType === 'COMPLETED'))

  return {
    exists: true,
    ...(mtimeMs !== undefined ? { mtimeMs } : {}),
    ...(firstCreatedAtMs !== undefined ? { firstCreatedAtMs } : {}),
    ...(lastCreatedAtMs !== undefined ? { lastCreatedAtMs } : {}),
    ...(lastModel ? { model: lastModel } : {}),
    ...(usage ? { usage } : {}),
    ...(lastType ? { lastType } : {}),
    ...(lastStatus ? { lastStatus } : {}),
    lastHasContent,
    lastHasToolCalls,
    ...(lastError ? { lastError } : {}),
    completedTurn: isTerminalDone,
    ...(isTerminalError ? { terminalError: lastError ?? 'Subagent execution failed' } : {}),
  }
}

function isErrorSystemNotice(text: string): boolean {
  return /\b(error|failed|failure|crashed|exception|aborted|timed?\s*out|terminated\s+with\s+error)\b/i.test(text)
}

function isIdleSystemNotice(text: string): boolean {
  return /\b(completed|finished|done|idle|exited|stopped|killed|cancelled|canceled)\b/i.test(text)
}

/**
 * Discover Antigravity (`agy`) subagents spawned by a parent session from the
 * local brain directory and derive accurate running / idle / error states even
 * when `agy` leaves `subagents/<child>.json` permanently at `SUBAGENT_STATE_ALIVE`.
 */
export async function discoverAgySubagents(
  parentDriverSessionId: string,
  opts: DiscoverAgySubagentsOptions = {},
): Promise<AgySubagentSnapshot[]> {
  const parentId = parentDriverSessionId.trim()
  if (!parentId) return []

  const brainDir = opts.brainDir ?? getDefaultAgyBrainDir()
  const now = opts.now ?? (() => Date.now())
  const staleThresholdMs = opts.idleStaleThresholdMs ?? DEFAULT_IDLE_STALE_THRESHOLD_MS

  const subagentsDir = join(brainDir, parentId, '.system_generated', 'subagents')
  let files: string[]
  try {
    files = await readdir(subagentsDir)
  } catch {
    return []
  }

  const jsonFiles = files.filter((f) => f.endsWith('.json'))
  if (jsonFiles.length === 0) return []

  const inboxMessages = await readParentInboxMessages(brainDir, parentId)

  const snapshots: AgySubagentSnapshot[] = []
  for (const filename of jsonFiles) {
    const filePath = join(subagentsDir, filename)
    let rawObj: unknown
    let fileStatMtimeMs: number | undefined
    let fileStatBirthtimeMs: number | undefined
    try {
      const [rawText, info] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)])
      rawObj = JSON.parse(rawText)
      fileStatMtimeMs = info.mtimeMs
      fileStatBirthtimeMs = info.birthtimeMs || info.ctimeMs || info.mtimeMs
    } catch {
      continue
    }
    if (!isRec(rawObj)) continue

    const childDriverSessionId = str(rawObj.conversationId) ?? filename.replace(/\.json$/, '')
    if (!childDriverSessionId) continue

    const descriptor = isRec(rawObj.subagentDescriptor) ? rawObj.subagentDescriptor : undefined
    const role = descriptor ? str(descriptor.role) : undefined
    const typeName = descriptor ? str(descriptor.typeName) : undefined
    const title = role ?? typeName ?? 'Subagent'
    const rawState = str(rawObj.state)
    const spawnStepIndex = num(rawObj.spawnStepIndex)

    let cwd: string | undefined
    if (Array.isArray(rawObj.workspaceUris)) {
      for (const uri of rawObj.workspaceUris) {
        if (typeof uri === 'string') {
          cwd = workspaceUriToPath(uri)
          if (cwd) break
        }
      }
    }

    const childReplies = inboxMessages.filter((m) => m.sender === childDriverSessionId)
    const latestReply = childReplies.length > 0 ? childReplies[childReplies.length - 1] : undefined
    const systemNotices = inboxMessages.filter(
      (m) =>
        m.sender === 'system' &&
        (m.sourceConversationId === childDriverSessionId || m.content.includes(childDriverSessionId)),
    )
    const latestSystemNotice = systemNotices.length > 0 ? systemNotices[systemNotices.length - 1] : undefined

    const transcript = await inspectTranscriptSummary(brainDir, childDriverSessionId)

    const createdAtMs =
      parseIsoMs(rawObj.createdAt) ??
      transcript.firstCreatedAtMs ??
      fileStatBirthtimeMs
    const logicalUpdatedAtCandidates = [
      parseIsoMs(rawObj.updatedAt),
      transcript.lastCreatedAtMs,
      latestReply?.timestampMs,
      latestSystemNotice?.timestampMs,
    ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const fsUpdatedAtCandidates = [transcript.mtimeMs, fileStatMtimeMs].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v),
    )
    const updatedAtMs =
      logicalUpdatedAtCandidates.length > 0
        ? Math.max(...logicalUpdatedAtCandidates)
        : fsUpdatedAtCandidates.length > 0
          ? Math.max(...fsUpdatedAtCandidates)
          : undefined

    const upperRawState = rawState?.toUpperCase()
    const hasNewerActiveTranscriptAfterReply =
      latestReply?.timestampMs !== undefined &&
      transcript.lastCreatedAtMs !== undefined &&
      transcript.lastCreatedAtMs > latestReply.timestampMs &&
      !transcript.completedTurn &&
      !transcript.terminalError

    let state: 'running' | 'idle' | 'error' = 'running'
    let stopReason: string | undefined
    let lastTurnCompleted: boolean | undefined
    let errorMessage: string | undefined

    if (upperRawState === 'SUBAGENT_STATE_KILLED' || upperRawState === 'SUBAGENT_STATE_CANCELLED') {
      state = 'idle'
      stopReason = 'cancelled'
    } else if (upperRawState === 'SUBAGENT_STATE_ERROR' || upperRawState === 'SUBAGENT_STATE_FAILED') {
      state = 'error'
      errorMessage = transcript.terminalError ?? latestSystemNotice?.content.trim() ?? 'Subagent failed'
    } else if (latestSystemNotice && isErrorSystemNotice(latestSystemNotice.content)) {
      state = 'error'
      errorMessage = truncatePreview(latestSystemNotice.content)
    } else if (transcript.terminalError) {
      state = 'error'
      errorMessage = transcript.terminalError
    } else if (latestReply && !hasNewerActiveTranscriptAfterReply) {
      state = 'idle'
      lastTurnCompleted = true
    } else if (transcript.completedTurn) {
      state = 'idle'
      lastTurnCompleted = true
    } else if (latestSystemNotice && isIdleSystemNotice(latestSystemNotice.content)) {
      state = 'idle'
      lastTurnCompleted = true
    } else if (
      upperRawState === 'SUBAGENT_STATE_DONE' ||
      upperRawState === 'SUBAGENT_STATE_COMPLETED' ||
      upperRawState === 'SUBAGENT_STATE_IDLE'
    ) {
      state = 'idle'
      lastTurnCompleted = true
    } else if (opts.parentState === 'idle') {
      const activityMs = transcript.mtimeMs ?? transcript.lastCreatedAtMs ?? fileStatMtimeMs
      if (activityMs === undefined || now() - activityMs >= staleThresholdMs) {
        state = 'idle'
      }
    }

    const replyPreview = latestReply && latestReply.content.trim() ? truncatePreview(latestReply.content) : undefined

    snapshots.push({
      childDriverSessionId,
      parentDriverSessionId: parentId,
      title,
      ...(role ? { role } : {}),
      ...(typeName ? { typeName } : {}),
      ...(transcript.model ? { model: transcript.model } : {}),
      ...(transcript.usage ? { usage: transcript.usage } : {}),
      state,
      ...(rawState ? { rawState } : {}),
      ...(stopReason ? { stopReason } : {}),
      ...(spawnStepIndex !== undefined ? { spawnStepIndex } : {}),
      ...(cwd ? { cwd } : {}),
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      ...(lastTurnCompleted !== undefined ? { lastTurnCompleted } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(replyPreview ? { replyPreview } : {}),
    })
  }

  snapshots.sort((a, b) => {
    const stepA = a.spawnStepIndex ?? Number.MAX_SAFE_INTEGER
    const stepB = b.spawnStepIndex ?? Number.MAX_SAFE_INTEGER
    if (stepA !== stepB) return stepA - stepB
    const createdA = a.createdAtMs ?? Number.MAX_SAFE_INTEGER
    const createdB = b.createdAtMs ?? Number.MAX_SAFE_INTEGER
    if (createdA !== createdB) return createdA - createdB
    return a.childDriverSessionId.localeCompare(b.childDriverSessionId)
  })

  return snapshots
}

interface PendingToolCall {
  readonly toolCallId: string
  readonly name: string
  readonly args: unknown
  readonly title?: string
}

function summarizeToolTitle(name: string, args: unknown): string {
  if (isRec(args)) {
    const summary = str(args.toolSummary) ?? str(args.Title) ?? str(args.title)
    if (summary) return summary
    const targetPath = str(args.Path) ?? str(args.path) ?? str(args.AbsolutePath) ?? str(args.file_path)
    if (targetPath) return `${name} ${targetPath}`
    const cmd = str(args.CommandLine) ?? str(args.command)
    if (cmd) return `${name}: ${cmd.length > 80 ? `${cmd.slice(0, 77)}...` : cmd}`
    const query = str(args.query) ?? str(args.Query)
    if (query) return `${name}: ${query}`
  }
  return name
}

function parseDurationMsFromEntry(entry: Rec): number | undefined {
  const direct =
    num(entry.duration_ms) ??
    num(entry.durationMs) ??
    num(entry.elapsed_ms) ??
    num(entry.elapsedMs)
  if (direct !== undefined && direct >= 0) {
    return Math.round(direct)
  }
  const meta = isRec(entry.metadata)
    ? entry.metadata
    : isRec(entry.timing)
      ? entry.timing
      : undefined
  if (meta) {
    const nested =
      num(meta.duration_ms) ??
      num(meta.durationMs) ??
      num(meta.elapsed_ms) ??
      num(meta.elapsedMs)
    if (nested !== undefined && nested >= 0) {
      return Math.round(nested)
    }
  }
  const startedAt = parseTimestampMs(entry.started_at) ?? parseTimestampMs(entry.created_at)
  const completedAt = parseTimestampMs(entry.completed_at) ?? parseTimestampMs(entry.finished_at)
  if (startedAt !== undefined && completedAt !== undefined && completedAt >= startedAt) {
    return Math.round(completedAt - startedAt)
  }
  return undefined
}

function parseDurationLineMs(text: string): number | undefined {
  const match = /(?:^|\n)Duration:\s*([^\n]+)/i.exec(text)
  if (!match) return undefined
  const raw = match[1]!.trim()
  const msOnly = /^(\d+(?:\.\d+)?)\s*ms$/i.exec(raw)
  if (msOnly) return Math.round(Number(msOnly[1]))
  const secOnly = /^(\d+(?:\.\d+)?)\s*s$/i.exec(raw)
  if (secOnly) return Math.round(Number(secOnly[1]) * 1000)
  const minSec = /^(\d+)\s*m(?:\s*(\d+(?:\.\d+)?)\s*s)?$/i.exec(raw)
  if (minSec) {
    const mins = Number(minSec[1])
    const secs = minSec[2] ? Number(minSec[2]) : 0
    return Math.round((mins * 60 + secs) * 1000)
  }
  return undefined
}

function normalizeTranscriptStatus(status: unknown, hasError: boolean): AcpToolCallSnapshot['status'] {
  if (hasError) return 'failed'
  const s = str(status)?.toUpperCase()
  if (s === 'DONE' || s === 'COMPLETED' || s === 'SUCCESS') return 'completed'
  if (s === 'ERROR' || s === 'FAILED') return 'failed'
  if (s === 'CANCELLED' || s === 'CANCELED') return 'cancelled'
  if (s === 'RUNNING' || s === 'IN_PROGRESS') return 'in_progress'
  return 'completed'
}

/**
 * Parse an Antigravity (`agy`) child subagent's `transcript_full.jsonl` (falling back
 * to `transcript.jsonl`) into timestamped `AgySubagentTranscriptEntry[]`.
 * Preserves each JSONL entry's `created_at` / `timestamp` (and propagates the last
 * known entry timestamp to later steps lacking an explicit timestamp) so historical
 * transcripts retain accurate step times instead of inheriting hydration time.
 * Tolerates missing files and partial/corrupt trailing lines while `agy` is writing.
 */
export async function readAgySubagentTranscriptEntries(
  childDriverSessionId: string,
  opts: ReadAgySubagentTranscriptOptions = {},
): Promise<AgySubagentTranscriptEntry[]> {
  const childId = childDriverSessionId.trim()
  if (!childId) return []

  const brainDir = opts.brainDir ?? getDefaultAgyBrainDir()
  const targetSessionId = opts.sessionId ?? childId
  const transcriptPath = await resolveTranscriptPath(brainDir, childId)

  const entries: AgySubagentTranscriptEntry[] = []
  const pushEvent = (event: NormalizedSessionEvent, timestampMs?: number): void => {
    entries.push({
      event,
      ...(timestampMs !== undefined ? { timestampMs } : {}),
    })
  }
  let hasFinalAssistantMessage = false
  let hasChildReplyMessage = false
  let uncachedInputTokens = 0
  let sawInputTokens = false
  let cacheReadTokens = 0
  let sawCacheReadTokens = false
  let cacheWriteTokens = 0
  let sawCacheWriteTokens = false
  let outputTokens = 0
  let sawOutputTokens = false
  let latestContextUsedTokens: number | undefined
  let lastEntryTs: number | undefined

  if (transcriptPath) {
    let rawText = ''
    try {
      rawText = await readFile(transcriptPath, 'utf8')
    } catch {
      rawText = ''
    }

    const pendingTools: PendingToolCall[] = []
    const backgroundTools = new Map<string, PendingToolCall>()
    let sawFirstSystemMessage = false

    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let entry: unknown
      try {
        entry = JSON.parse(trimmed)
      } catch {
        // Safely skip partial or malformed trailing JSONL lines.
        continue
      }
      if (!isRec(entry)) continue

      const completedTs = parseTimestampMs(entry.completed_at) ?? parseTimestampMs(entry.finished_at)
      const parsedTs =
        completedTs ?? parseTimestampMs(entry.created_at) ?? parseTimestampMs(entry.timestamp)
      if (parsedTs !== undefined) {
        lastEntryTs = parsedTs
      }
      const eventTs = parsedTs ?? lastEntryTs
      const entryDurationMs = parseDurationMsFromEntry(entry)

      const stepIndex = num(entry.step_index) ?? entries.length
      const type = str(entry.type)?.toUpperCase() ?? ''
      const source = str(entry.source)?.toUpperCase() ?? ''
      const status = str(entry.status)?.toUpperCase()
      const content = typeof entry.content === 'string' ? entry.content : undefined
      const thinking = typeof entry.thinking === 'string' ? entry.thinking : undefined
      const errorText = str(entry.error)
      const exitCode = num(entry.exit_code)

      if (type === 'SYSTEM_MESSAGE' || (source === 'USER' && content !== undefined)) {
        if (type === 'SYSTEM_MESSAGE' && content) {
          const finishedMatch = BACKGROUND_TASK_FINISHED_RE.exec(content)
          if (finishedMatch) {
            const taskId = finishedMatch[1]!
            const pending = backgroundTools.get(taskId)
            if (pending) {
              backgroundTools.delete(taskId)
              const resultText = content.slice(finishedMatch.index + finishedMatch[0].length).trim()
              const exitCodeMatch = resultText.match(/Command exited with code (-?\d+)/i)
              const bgExitCode = exitCodeMatch ? Number(exitCodeMatch[1]) : undefined
              const bgDurationMs = entryDurationMs ?? parseDurationLineMs(resultText)
              const cancelled = /was\s+cancel(?:l)?ed/i.test(finishedMatch[0])
              const failed =
                !cancelled &&
                ((bgExitCode !== undefined && bgExitCode !== 0) ||
                  /terminated by signal|command was terminated/i.test(resultText))
              const toolStatus = cancelled ? 'cancelled' : failed ? 'failed' : 'completed'
              pushEvent(
                {
                  kind: 'tool_call',
                  sessionId: targetSessionId,
                  tool: {
                    toolCallId: pending.toolCallId,
                    name: pending.name,
                    ...(pending.title ? { title: pending.title } : {}),
                    status: toolStatus,
                    ...(pending.args !== undefined ? { rawInput: pending.args } : {}),
                    ...(resultText ? { textContent: resultText } : {}),
                    ...(bgDurationMs !== undefined ? { durationMs: bgDurationMs } : {}),
                    ...(bgExitCode !== undefined ? { exitCode: bgExitCode } : {}),
                    ...(bgExitCode !== undefined || resultText
                      ? {
                          rawOutput: {
                            ...(resultText ? { output: resultText } : {}),
                            ...(bgExitCode !== undefined ? { exitCode: bgExitCode } : {}),
                          },
                        }
                      : {}),
                  },
                },
                eventTs,
              )
            }
          }
        }
        if (content && content.trim()) {
          const isInitialPrompt = !sawFirstSystemMessage
          sawFirstSystemMessage = true
          pushEvent(
            {
              kind: 'session_message',
              sessionId: targetSessionId,
              messageId: `agy-step-${stepIndex}`,
              ...(opts.parentDriverSessionId ? { senderSessionId: opts.parentDriverSessionId } : {}),
              recipientSessionId: childId,
              text: content,
              role: isInitialPrompt ? 'delegated_task' : 'system',
            },
            eventTs,
          )
        }
        continue
      }

      if (type === 'ERROR_MESSAGE') {
        const msg = errorText ?? content ?? 'Subagent error'
        pushEvent(
          {
            kind: 'session_message',
            sessionId: targetSessionId,
            messageId: `agy-step-${stepIndex}`,
            text: msg,
            role: 'system',
          },
          eventTs,
        )
        continue
      }

      if (type === 'PLANNER_RESPONSE') {
        const inTok = num(entry.input_tokens)
        const outTok = num(entry.output_tokens)
        const cacheRead = num(entry.cache_read_tokens)
        const cacheWrite = num(entry.cache_write_tokens)
        if (inTok !== undefined && inTok >= 0) {
          uncachedInputTokens += inTok
          sawInputTokens = true
        }
        if (outTok !== undefined && outTok >= 0) {
          outputTokens += outTok
          sawOutputTokens = true
        }
        if (cacheRead !== undefined && cacheRead >= 0) {
          cacheReadTokens += cacheRead
          sawCacheReadTokens = true
        }
        if (cacheWrite !== undefined && cacheWrite >= 0) {
          cacheWriteTokens += cacheWrite
          sawCacheWriteTokens = true
        }
        if (
          (inTok !== undefined && inTok >= 0) ||
          (cacheRead !== undefined && cacheRead >= 0) ||
          (cacheWrite !== undefined && cacheWrite >= 0)
        ) {
          const stepContext = (inTok ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
          if (stepContext > 0) {
            latestContextUsedTokens = Math.round(stepContext)
          }
        }
        if (thinking && thinking.trim()) {
          pushEvent(
            {
              kind: 'thought_chunk',
              sessionId: targetSessionId,
              messageId: `agy-step-${stepIndex}`,
              text: thinking,
            },
            eventTs,
          )
        }

        if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
          for (let i = 0; i < entry.tool_calls.length; i += 1) {
            const rawTc = entry.tool_calls[i]
            if (!isRec(rawTc)) continue
            const name = str(rawTc.name) ?? `tool_${i}`
            const args = rawTc.args
            const toolCallId = `agy-step-${stepIndex}-tc-${i}`
            const title = summarizeToolTitle(name, args)
            pendingTools.push({ toolCallId, name, args, title })
            pushEvent(
              {
                kind: 'tool_call',
                sessionId: targetSessionId,
                tool: {
                  toolCallId,
                  name,
                  title,
                  status: 'in_progress',
                  ...(args !== undefined ? { rawInput: args } : {}),
                },
              },
              eventTs,
            )

            if (name === 'send_message' && isRec(args)) {
              const replyText = str(args.Message) ?? str(args.message) ?? str(args.content)
              if (replyText) {
                hasChildReplyMessage = true
                pushEvent(
                  {
                    kind: 'session_message',
                    sessionId: targetSessionId,
                    messageId: `${toolCallId}-reply`,
                    senderSessionId: childId,
                    ...(opts.parentDriverSessionId ? { recipientSessionId: opts.parentDriverSessionId } : {}),
                    text: replyText,
                    role: 'child_reply',
                  },
                  eventTs,
                )
              }
            }
          }
        }

        if (content && content.trim()) {
          hasFinalAssistantMessage = true
          pushEvent(
            {
              kind: 'message_chunk',
              sessionId: targetSessionId,
              role: 'assistant',
              messageId: `agy-step-${stepIndex}`,
              text: content,
            },
            eventTs,
          )
        }

        if (errorText && (status === 'ERROR' || status === 'FAILED')) {
          pushEvent(
            {
              kind: 'session_message',
              sessionId: targetSessionId,
              messageId: `agy-step-${stepIndex}-error`,
              text: errorText,
              role: 'system',
            },
            eventTs,
          )
        }
        continue
      }

      if (type === 'GENERIC') {
        const matched = pendingTools.shift()
        const isErr = status === 'ERROR' || status === 'FAILED' || Boolean(errorText) || (exitCode !== undefined && exitCode !== 0)
        const toolStatus = normalizeTranscriptStatus(status, isErr)
        const textContent = errorText
          ? content
            ? `${errorText}\n${content}`
            : errorText
          : content
        const rawOutput: unknown =
          exitCode !== undefined || errorText
            ? {
                ...(content !== undefined ? { content } : {}),
                ...(exitCode !== undefined ? { exitCode } : {}),
                ...(errorText ? { error: errorText } : {}),
              }
            : content

        if (matched) {
          const backgroundTaskId = textContent?.match(BACKGROUND_TASK_STARTED_RE)?.[1]
          if (backgroundTaskId) {
            backgroundTools.set(backgroundTaskId, matched)
          }
          pushEvent(
            {
              kind: 'tool_call',
              sessionId: targetSessionId,
              tool: {
                toolCallId: matched.toolCallId,
                name: matched.name,
                ...(matched.title ? { title: matched.title } : {}),
                status: toolStatus,
                ...(matched.args !== undefined ? { rawInput: matched.args } : {}),
                ...(rawOutput !== undefined ? { rawOutput } : {}),
                ...(textContent ? { textContent } : {}),
                ...(entryDurationMs !== undefined ? { durationMs: entryDurationMs } : {}),
                ...(exitCode !== undefined ? { exitCode } : {}),
              },
            },
            eventTs,
          )
        } else if (textContent && textContent.trim()) {
          pushEvent(
            {
              kind: 'tool_call',
              sessionId: targetSessionId,
              tool: {
                toolCallId: `agy-step-${stepIndex}`,
                name: 'tool_result',
                status: toolStatus,
                ...(rawOutput !== undefined ? { rawOutput } : {}),
                textContent,
                ...(entryDurationMs !== undefined ? { durationMs: entryDurationMs } : {}),
                ...(exitCode !== undefined ? { exitCode } : {}),
              },
            },
            eventTs,
          )
        }
        continue
      }

      // Defensive fallback for any other entry type carrying content.
      if (content && content.trim()) {
        hasFinalAssistantMessage = true
        pushEvent(
          {
            kind: 'message_chunk',
            sessionId: targetSessionId,
            role: 'assistant',
            messageId: `agy-step-${stepIndex}`,
            text: content,
          },
          eventTs,
        )
      }
    }
  }

  // Append final child reply from parent inbox if the transcript didn't include a final reply or assistant message.
  if (opts.parentDriverSessionId && !hasFinalAssistantMessage && !hasChildReplyMessage) {
    const inbox = await readParentInboxMessages(brainDir, opts.parentDriverSessionId)
    const childReplies = inbox.filter((m) => m.sender === childId && m.content.trim().length > 0)
    const latestReply = childReplies.length > 0 ? childReplies[childReplies.length - 1] : undefined
    if (latestReply) {
      const replyTs = latestReply.timestampMs ?? lastEntryTs
      pushEvent(
        {
          kind: 'session_message',
          sessionId: targetSessionId,
          ...(latestReply.id ? { messageId: latestReply.id } : {}),
          senderSessionId: childId,
          recipientSessionId: opts.parentDriverSessionId,
          text: latestReply.content,
          role: 'child_reply',
        },
        replyTs,
      )
    }
  }

  // Emit aggregated usage snapshot if PLANNER_RESPONSE steps reported token usage.
  if (
    latestContextUsedTokens !== undefined ||
    sawInputTokens ||
    sawCacheReadTokens ||
    sawCacheWriteTokens ||
    sawOutputTokens
  ) {
    const totalTokens =
      Math.round(uncachedInputTokens) +
      Math.round(cacheReadTokens) +
      Math.round(cacheWriteTokens) +
      Math.round(outputTokens)
    pushEvent(
      {
        kind: 'usage',
        sessionId: targetSessionId,
        usage: {
          ...(latestContextUsedTokens !== undefined ? { contextUsedTokens: latestContextUsedTokens } : {}),
          ...(sawInputTokens ? { inputTokens: Math.round(uncachedInputTokens) } : {}),
          ...(sawOutputTokens ? { outputTokens: Math.round(outputTokens) } : {}),
          ...(sawCacheReadTokens ? { cachedReadTokens: Math.round(cacheReadTokens) } : {}),
          ...(sawCacheWriteTokens ? { cachedWriteTokens: Math.round(cacheWriteTokens) } : {}),
          ...(totalTokens > 0 ? { totalTokens } : {}),
        },
      },
      lastEntryTs,
    )
  }

  return entries
}

/**
 * Parse an Antigravity (`agy`) child subagent's `transcript_full.jsonl` (falling back
 * to `transcript.jsonl`) into standard `NormalizedSessionEvent[]`.
 * Tolerates missing files and partial/corrupt trailing lines while `agy` is writing.
 */
export async function readAgySubagentTranscript(
  childDriverSessionId: string,
  opts: ReadAgySubagentTranscriptOptions = {},
): Promise<NormalizedSessionEvent[]> {
  const entries = await readAgySubagentTranscriptEntries(childDriverSessionId, opts)
  return entries.map((entry) => entry.event)
}
