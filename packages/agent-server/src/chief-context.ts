import { createHash } from 'node:crypto'
import type {
  ChiefMemorySnapshot,
  ChiefViewportHint,
  WorkReviewBackpressureDto,
  WorkStatus,
} from '@metis/protocol'

/** Hard UTF-8 byte budget for `<METIS_CHIEF_BOOT_CONTEXT>` (3.6 KiB). */
export const CHIEF_BOOT_CONTEXT_MAX_BYTES = 3686
/** Per-section soft budget for `[REGISTERED_WORKSPACES]` (1.1 KiB). */
export const CHIEF_BOOT_WORKSPACES_MAX_BYTES = 1126
/** Per-section soft budget for `[LIVE_WORK_DIGEST]` (1.0 KiB). */
export const CHIEF_BOOT_WORK_DIGEST_MAX_BYTES = 1024
/** Per-section soft budget for `[WORKING_MEMORY]` (1.2 KiB). */
export const CHIEF_BOOT_MEMORY_MAX_BYTES = 1228
/** Per-section soft budget for `[RECENT_TAIL]` (0.3 KiB). */
export const CHIEF_BOOT_RECENT_TAIL_MAX_BYTES = 307
/** Hard cap on registered workspace entries listed in boot context. */
export const CHIEF_MAX_BOOT_WORKSPACES = 24
/** Hard cap on open/blocked/review Work entries listed in boot digest. */
export const CHIEF_MAX_BOOT_WORKS = 8
/** Hard cap on recent rollover turns included in `[RECENT_TAIL]`. */
export const CHIEF_MAX_RECENT_TURNS = 6
/** Hard UTF-8 byte budget for `<METIS_CHIEF_LIVE_STATE>` (1.5 KiB). */
export const CHIEF_LIVE_STATE_MAX_BYTES = 1536

const BOOT_OPEN_TAG = '<METIS_CHIEF_BOOT_CONTEXT>'
const BOOT_CLOSE_TAG = '</METIS_CHIEF_BOOT_CONTEXT>'
const LIVE_OPEN_TAG = '<METIS_CHIEF_LIVE_STATE>'
const LIVE_CLOSE_TAG = '</METIS_CHIEF_LIVE_STATE>'
const VIEWPORT_OPEN_TAG = '<FOREGROUND_VIEWPORT_HINT passive="true">'
const VIEWPORT_CLOSE_TAG = '</FOREGROUND_VIEWPORT_HINT>'

export interface ChiefWorkspaceSummary {
  readonly path: string
  readonly label?: string
  readonly branch?: string
}

export interface ChiefWorkSummary {
  readonly id: string
  readonly title: string
  readonly status: WorkStatus | string
  readonly projectKey?: string | null
  readonly autonomy?: string
  readonly priorityScore?: number
}

export interface ChiefRecentTurn {
  readonly role: 'user' | 'assistant' | 'system'
  readonly content: string
}

export interface ChiefWorkDeltaEvent {
  readonly seq: number
  readonly type: string
  readonly workId?: string | null
  readonly summary?: string
}

export interface CompileChiefBootContextInput {
  readonly workspaces: readonly ChiefWorkspaceSummary[]
  readonly workCounts?: Partial<Readonly<Record<string, number>>>
  readonly backpressure?: Pick<
    WorkReviewBackpressureDto,
    'backpressured' | 'pendingReviews' | 'maxPendingReviews'
  >
  readonly topWorks?: readonly ChiefWorkSummary[]
  readonly memory?: ChiefMemorySnapshot
  readonly recentTurns?: readonly ChiefRecentTurn[]
  readonly maxBytes?: number
}

export interface CompileChiefLiveStatePrefixInput {
  readonly latestWorkEventSeq: number
  readonly lastWorkEventSeq: number
  readonly currentWsCatalogHash: string
  readonly lastWsCatalogHash: string
  readonly workspaces?: readonly ChiefWorkspaceSummary[]
  readonly deltaEvents?: readonly ChiefWorkDeltaEvent[]
  readonly piggybackNotes?: readonly string[]
  readonly viewportHint?: ChiefViewportHint | null
  readonly maxBytes?: number
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** Truncate `value` cleanly on Unicode code-point boundaries so UTF-8 byte length <= `maxBytes`. */
export function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return ''
  if (utf8ByteLength(value) <= maxBytes) return value
  let used = 0
  let out = ''
  for (const ch of value) {
    const chBytes = utf8ByteLength(ch)
    if (used + chBytes > maxBytes) break
    out += ch
    used += chBytes
  }
  return out
}

function truncateLine(value: string, maxBytes: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0 || maxBytes <= 0) return ''
  if (utf8ByteLength(collapsed) <= maxBytes) return collapsed
  if (maxBytes <= 3) return truncateUtf8Bytes(collapsed, maxBytes)
  return `${truncateUtf8Bytes(collapsed, maxBytes - 3)}...`
}

function normalizeWorkspaces(
  workspaces: readonly ChiefWorkspaceSummary[],
): ChiefWorkspaceSummary[] {
  const seen = new Set<string>()
  const out: ChiefWorkspaceSummary[] = []
  for (const ws of workspaces) {
    const p = ws.path.trim()
    if (!p || seen.has(p)) continue
    seen.add(p)
    out.push({
      path: p,
      ...(ws.label?.trim() ? { label: ws.label.trim() } : {}),
      ...(ws.branch?.trim() ? { branch: ws.branch.trim() } : {}),
    })
  }
  out.sort((a, b) => a.path.localeCompare(b.path))
  return out
}

/** Compute a deterministic 16-hex-char SHA-256 fingerprint over registered workspace paths. */
export function hashWorkspaceCatalog(workspaces: readonly ChiefWorkspaceSummary[]): string {
  const canonical = normalizeWorkspaces(workspaces).map((ws) => ws.path)
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16)
}

function sanitizeTagBody(text: string): string {
  return text.replace(/<\/?(?:METIS_CHIEF_BOOT_CONTEXT|METIS_CHIEF_LIVE_STATE|FOREGROUND_VIEWPORT_HINT|system-reminder)[^>]*>/gi, '')
}

function buildSectionWithLines(
  header: string,
  lines: readonly string[],
  maxBytes: number,
): string {
  const headerBytes = utf8ByteLength(header)
  if (maxBytes <= headerBytes) {
    return truncateUtf8Bytes(header, maxBytes)
  }
  const out: string[] = [header]
  let used = headerBytes
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = sanitizeTagBody(lines[i]!)
    if (rawLine.length === 0) continue
    const lineBytes = 1 + utf8ByteLength(rawLine)
    if (used + lineBytes <= maxBytes) {
      out.push(rawLine)
      used += lineBytes
      continue
    }
    const remaining = maxBytes - used - 1
    if (remaining >= 16) {
      const clipped = truncateLine(rawLine, remaining)
      if (clipped.length > 0) {
        out.push(clipped)
      }
    }
    break
  }
  return out.join('\n')
}

function workStatusSortWeight(status: string): number {
  switch (status) {
    case 'blocked':
      return 0
    case 'review':
      return 1
    case 'active':
      return 2
    case 'ready':
      return 3
    case 'shaping':
      return 4
    default:
      return 5
  }
}

function compileWorkspacesSection(
  workspaces: readonly ChiefWorkspaceSummary[],
  maxBytes: number,
): string {
  const normalized = normalizeWorkspaces(workspaces)
  if (normalized.length === 0) {
    return buildSectionWithLines('[REGISTERED_WORKSPACES]', ['(none registered)'], maxBytes)
  }
  const visible = normalized.slice(0, CHIEF_MAX_BOOT_WORKSPACES)
  const overflow = normalized.length - visible.length
  const lines = visible.map((ws) => {
    const label = ws.label ? `${ws.label}: ` : ''
    const branch = ws.branch ? ` [${ws.branch}]` : ''
    return `- ${label}${truncateLine(ws.path, 120)}${truncateLine(branch, 32)}`
  })
  if (overflow > 0) {
    lines.push(`(+${overflow} more workspaces omitted)`)
  }
  return buildSectionWithLines('[REGISTERED_WORKSPACES]', lines, maxBytes)
}

function compileWorkDigestSection(
  input: CompileChiefBootContextInput,
  maxBytes: number,
): string {
  const lines: string[] = []
  const counts = input.workCounts
  if (counts) {
    const orderedKeys = ['blocked', 'review', 'active', 'ready', 'shaping', 'done']
    const countParts: string[] = []
    for (const key of orderedKeys) {
      const val = counts[key]
      if (typeof val === 'number' && val > 0) {
        countParts.push(`${key}=${val}`)
      }
    }
    lines.push(`counts: ${countParts.length > 0 ? countParts.join(' ') : 'empty'}`)
  } else {
    lines.push('counts: empty')
  }
  if (input.backpressure) {
    const bp = input.backpressure
    lines.push(
      `review_backpressure: ${bp.pendingReviews}/${bp.maxPendingReviews}${bp.backpressured ? ' [BACKPRESSURED]' : ''}`,
    )
  }
  const sortedWorks = [...(input.topWorks ?? [])]
    .sort((a, b) => {
      const rankDiff = workStatusSortWeight(a.status) - workStatusSortWeight(b.status)
      if (rankDiff !== 0) return rankDiff
      return (b.priorityScore ?? 0) - (a.priorityScore ?? 0)
    })
    .slice(0, CHIEF_MAX_BOOT_WORKS)
  for (const work of sortedWorks) {
    const proj = work.projectKey ? ` @${work.projectKey}` : ''
    const auto = work.autonomy ? ` (${work.autonomy})` : ''
    const title = truncateLine(work.title, 72)
    lines.push(`- [${work.status}] ${work.id} ${title}${proj}${auto}`)
  }
  return buildSectionWithLines('[LIVE_WORK_DIGEST]', lines, maxBytes)
}

function compileWorkingMemorySection(
  memory: ChiefMemorySnapshot | undefined,
  maxBytes: number,
): string {
  if (!memory) {
    return buildSectionWithLines('[WORKING_MEMORY]', ['(empty)'], maxBytes)
  }
  const lines: string[] = []
  if (memory.userPreferences.length > 0) {
    lines.push(`prefs: ${truncateLine(memory.userPreferences.join(' | '), 320)}`)
  }
  for (const dec of memory.activeDecisions.slice(0, 6)) {
    const workRef = dec.workId ? `[${dec.workId}] ` : ''
    lines.push(`dec: ${workRef}${truncateLine(dec.summary, 140)}`)
  }
  for (const thr of memory.openThreads.slice(0, 6)) {
    const parts: string[] = [truncateLine(thr.topic, 80)]
    if (thr.workId) parts.push(`work=${thr.workId}`)
    if (thr.childSessionId) parts.push(`child=${thr.childSessionId}`)
    if (thr.status) parts.push(`status=${thr.status}`)
    lines.push(`thread: ${parts.join(' ')}`)
  }
  if (memory.recentRolloverDigest.trim().length > 0) {
    lines.push(`digest: ${truncateLine(memory.recentRolloverDigest, 420)}`)
  }
  if (lines.length === 0) {
    lines.push('(empty)')
  }
  return buildSectionWithLines('[WORKING_MEMORY]', lines, maxBytes)
}

function compileRecentTailSection(
  recentTurns: readonly ChiefRecentTurn[] | undefined,
  maxBytes: number,
): string {
  const slice = (recentTurns ?? []).slice(-CHIEF_MAX_RECENT_TURNS)
  if (slice.length === 0) {
    return buildSectionWithLines('[RECENT_TAIL]', ['(no prior turns)'], maxBytes)
  }
  const lines = slice.map((turn) => {
    const tag = turn.role === 'user' ? 'U' : turn.role === 'assistant' ? 'A' : 'S'
    return `${tag}: ${truncateLine(turn.content, 96)}`
  })
  return buildSectionWithLines('[RECENT_TAIL]', lines, maxBytes)
}

/**
 * Compile the bounded `<METIS_CHIEF_BOOT_CONTEXT>` injected once when creating
 * a fresh Metis Chief backing session in `$METIS_HOME/work/chief`.
 * Guaranteed UTF-8 byte length `<= 3686 B` (`3.6 KiB`, or `input.maxBytes` if smaller).
 */
export function compileChiefBootContext(input: CompileChiefBootContextInput): string {
  const maxBytes = Math.min(
    CHIEF_BOOT_CONTEXT_MAX_BYTES,
    typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 128
      ? Math.floor(input.maxBytes)
      : CHIEF_BOOT_CONTEXT_MAX_BYTES,
  )

  const wrapperOverhead = utf8ByteLength(`${BOOT_OPEN_TAG}\n\n${BOOT_CLOSE_TAG}`) + 3 // 3 section separators
  const innerBudget = Math.max(0, maxBytes - wrapperOverhead)

  // Scale section budgets proportionally when tight (keeping 1.1 / 1.0 / 1.2 / 0.3 ratio).
  const nominalTotal =
    CHIEF_BOOT_WORKSPACES_MAX_BYTES +
    CHIEF_BOOT_WORK_DIGEST_MAX_BYTES +
    CHIEF_BOOT_MEMORY_MAX_BYTES +
    CHIEF_BOOT_RECENT_TAIL_MAX_BYTES
  const scale = innerBudget < nominalTotal ? innerBudget / nominalTotal : 1

  let wsBudget = Math.floor(CHIEF_BOOT_WORKSPACES_MAX_BYTES * scale)
  let workBudget = Math.floor(CHIEF_BOOT_WORK_DIGEST_MAX_BYTES * scale)
  let memBudget = Math.floor(CHIEF_BOOT_MEMORY_MAX_BYTES * scale)
  let tailBudget = Math.max(0, innerBudget - wsBudget - workBudget - memBudget)
  if (tailBudget > CHIEF_BOOT_RECENT_TAIL_MAX_BYTES) {
    tailBudget = CHIEF_BOOT_RECENT_TAIL_MAX_BYTES
  }

  let wsSection = compileWorkspacesSection(input.workspaces, wsBudget)
  let workSection = compileWorkDigestSection(input, workBudget)
  let memSection = compileWorkingMemorySection(input.memory, memBudget)
  let tailSection = compileRecentTailSection(input.recentTurns, tailBudget)

  const render = (): string =>
    [BOOT_OPEN_TAG, wsSection, workSection, memSection, tailSection, BOOT_CLOSE_TAG].join('\n')

  let rendered = render()
  // Strict fallback trim order: recent tail -> workspaces -> work digest -> working memory.
  while (utf8ByteLength(rendered) > maxBytes) {
    const overflow = utf8ByteLength(rendered) - maxBytes
    if (utf8ByteLength(tailSection) > utf8ByteLength('[RECENT_TAIL]')) {
      tailBudget = Math.max(utf8ByteLength('[RECENT_TAIL]'), utf8ByteLength(tailSection) - overflow)
      tailSection = compileRecentTailSection(input.recentTurns, tailBudget)
    } else if (utf8ByteLength(wsSection) > utf8ByteLength('[REGISTERED_WORKSPACES]')) {
      wsBudget = Math.max(
        utf8ByteLength('[REGISTERED_WORKSPACES]'),
        utf8ByteLength(wsSection) - overflow,
      )
      wsSection = compileWorkspacesSection(input.workspaces, wsBudget)
    } else if (utf8ByteLength(workSection) > utf8ByteLength('[LIVE_WORK_DIGEST]')) {
      workBudget = Math.max(
        utf8ByteLength('[LIVE_WORK_DIGEST]'),
        utf8ByteLength(workSection) - overflow,
      )
      workSection = compileWorkDigestSection(input, workBudget)
    } else if (utf8ByteLength(memSection) > utf8ByteLength('[WORKING_MEMORY]')) {
      memBudget = Math.max(
        utf8ByteLength('[WORKING_MEMORY]'),
        utf8ByteLength(memSection) - overflow,
      )
      memSection = compileWorkingMemorySection(input.memory, memBudget)
    } else {
      rendered = truncateUtf8Bytes(rendered, maxBytes)
      break
    }
    rendered = render()
  }

  return rendered
}

function buildViewportHintBlock(hint: ChiefViewportHint | null | undefined, maxBytes: number): string | null {
  if (!hint) return null
  const fields: string[] = []
  const addField = (key: string, raw: string | undefined, clip: number): void => {
    const cleaned = raw ? truncateLine(sanitizeTagBody(raw), clip) : ''
    if (cleaned.length > 0) fields.push(`${key}: ${cleaned}`)
  }
  addField('host', hint.hostId, 64)
  addField('workspace', hint.workspace, 80)
  addField('path', hint.path, 140)
  addField('branch', hint.branch, 64)
  addField('session', hint.sessionId, 80)
  addField('sessionTitle', hint.sessionTitle, 80)
  addField('work', hint.workId, 64)
  addField('workTitle', hint.workTitle, 80)
  addField('activeFile', hint.activeFile, 120)

  if (fields.length === 0) return null
  const header = VIEWPORT_OPEN_TAG
  const note =
    'Passive user viewport awareness only; never implies workspace ownership or file edit authorization.'
  const footer = VIEWPORT_CLOSE_TAG
  const lines = [header, note, ...fields]
  const out: string[] = []
  let used = utf8ByteLength(footer) + 1
  for (const line of lines) {
    const lineBytes = utf8ByteLength(line) + 1
    if (used + lineBytes > maxBytes) break
    out.push(line)
    used += lineBytes
  }
  if (out.length === 0) return null
  out.push(footer)
  return out.join('\n')
}

/**
 * Compile the bounded `<METIS_CHIEF_LIVE_STATE>` wire prefix injected alongside
 * a turn (never inside the human-visible message bubble).
 * Returns `null` when neither work/workspace deltas, piggyback notes, nor viewport hints exist.
 * Guaranteed UTF-8 byte length `<= 1536 B` (`1.5 KiB`, or `input.maxBytes` if smaller).
 */
export function compileChiefLiveStatePrefix(
  input: CompileChiefLiveStatePrefixInput,
): string | null {
  const maxBytes = Math.min(
    CHIEF_LIVE_STATE_MAX_BYTES,
    typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 64
      ? Math.floor(input.maxBytes)
      : CHIEF_LIVE_STATE_MAX_BYTES,
  )

  const workDeltaChanged = input.latestWorkEventSeq > input.lastWorkEventSeq
  const wsHashChanged =
    input.currentWsCatalogHash.length > 0 &&
    input.currentWsCatalogHash !== input.lastWsCatalogHash

  const blocks: Array<{ readonly key: 'delta' | 'piggyback' | 'viewport'; text: string }> = []

  if (workDeltaChanged || wsHashChanged) {
    const lines: string[] = []
    if (workDeltaChanged) {
      lines.push(`work_seq: ${input.lastWorkEventSeq} -> ${input.latestWorkEventSeq}`)
      for (const evt of (input.deltaEvents ?? []).slice(-6)) {
        const workRef = evt.workId ? ` ${evt.workId}` : ''
        const sum = evt.summary ? `: ${truncateLine(evt.summary, 96)}` : ''
        lines.push(`- #${evt.seq} ${evt.type}${workRef}${sum}`)
      }
    }
    if (wsHashChanged) {
      lines.push(`ws_catalog_hash: ${input.lastWsCatalogHash || '(none)'} -> ${input.currentWsCatalogHash}`)
      if (input.workspaces) {
        const norm = normalizeWorkspaces(input.workspaces).slice(0, 12)
        if (norm.length > 0) {
          lines.push(
            `ws_paths: ${norm.map((ws) => truncateLine(ws.label ?? ws.path, 48)).join(', ')}`,
          )
        }
      }
    }
    blocks.push({
      key: 'delta',
      text: buildSectionWithLines('[WORK_AND_WORKSPACE_DELTA]', lines, 640),
    })
  }

  const cleanNotes = (input.piggybackNotes ?? [])
    .map((n) => truncateLine(sanitizeTagBody(n), 180))
    .filter((n) => n.length > 0)
    .slice(0, 8)
  if (cleanNotes.length > 0) {
    blocks.push({
      key: 'piggyback',
      text: buildSectionWithLines(
        '[PENDING_PIGGYBACK]',
        cleanNotes.map((n) => `- ${n}`),
        520,
      ),
    })
  }

  const viewportBlock = buildViewportHintBlock(input.viewportHint, 420)
  if (viewportBlock) {
    blocks.push({ key: 'viewport', text: viewportBlock })
  }

  if (blocks.length === 0) return null

  const render = (): string =>
    [LIVE_OPEN_TAG, ...blocks.map((b) => b.text), LIVE_CLOSE_TAG].join('\n')

  let rendered = render()
  while (utf8ByteLength(rendered) > maxBytes) {
    const overflow = utf8ByteLength(rendered) - maxBytes
    const deltaIdx = blocks.findIndex((b) => b.key === 'delta')
    const piggyIdx = blocks.findIndex((b) => b.key === 'piggyback')
    const viewportIdx = blocks.findIndex((b) => b.key === 'viewport')

    if (deltaIdx >= 0 && utf8ByteLength(blocks[deltaIdx]!.text) > 48) {
      const target = Math.max(40, utf8ByteLength(blocks[deltaIdx]!.text) - overflow)
      blocks[deltaIdx]!.text = truncateUtf8Bytes(blocks[deltaIdx]!.text, target)
    } else if (piggyIdx >= 0 && utf8ByteLength(blocks[piggyIdx]!.text) > 40) {
      const target = Math.max(36, utf8ByteLength(blocks[piggyIdx]!.text) - overflow)
      blocks[piggyIdx]!.text = truncateUtf8Bytes(blocks[piggyIdx]!.text, target)
    } else if (viewportIdx >= 0 && utf8ByteLength(blocks[viewportIdx]!.text) > 64) {
      const target = Math.max(48, utf8ByteLength(blocks[viewportIdx]!.text) - overflow)
      const shortened = buildViewportHintBlock(input.viewportHint, target)
      if (shortened) {
        blocks[viewportIdx]!.text = shortened
      } else {
        blocks.splice(viewportIdx, 1)
      }
    } else {
      rendered = truncateUtf8Bytes(rendered, maxBytes)
      break
    }
    if (blocks.length === 0) return null
    rendered = render()
  }

  return rendered
}
