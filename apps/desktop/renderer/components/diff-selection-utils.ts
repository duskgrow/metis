import type { DiffFileEntry, DiffHunk, DiffLine, InlineDiffComment } from '../bridge/types'

export const MAX_DIFF_SNIPPET_LINES = 400
export const MAX_DIFF_SNIPPET_CHARS = 32_768

const MIN_FOCUS_TEXT_LEN = 2
const MAX_FOCUS_TEXT_LEN = 160

export type DiffSide = 'old' | 'new'
export type WorkspaceDiffScope = 'working-tree' | 'turn'

export interface DiffRowPos {
  hunkIdx: number
  lineIdx: number
}

export interface DiffSelectionSnapshot {
  filePath: string
  side: DiffSide
  startLine: number
  endLine: number
  lineLabel: string
  hunkHeader: string
  content: string
  truncated: boolean
  focusText?: string
  startPos: DiffRowPos
  endPos: DiffRowPos
}

export type DiffCommentAnchor = Pick<InlineDiffComment, 'line'> & {
  endLine?: number
  side?: DiffSide
}

type DiffFileLike = Pick<DiffFileEntry, 'path' | 'hunks'>

export function compareDiffRowPos(a: DiffRowPos, b: DiffRowPos): number {
  if (a.hunkIdx !== b.hunkIdx) return a.hunkIdx - b.hunkIdx
  return a.lineIdx - b.lineIdx
}

export function stepPrevDiffRowPos(
  file: Pick<DiffFileEntry, 'hunks'>,
  pos: DiffRowPos,
): DiffRowPos | null {
  if (pos.hunkIdx < 0 || pos.hunkIdx >= file.hunks.length) return null
  if (pos.lineIdx > 0) {
    return { hunkIdx: pos.hunkIdx, lineIdx: pos.lineIdx - 1 }
  }
  for (let h = pos.hunkIdx - 1; h >= 0; h -= 1) {
    const hunk = file.hunks[h]
    if (hunk && hunk.lines.length > 0) {
      return { hunkIdx: h, lineIdx: hunk.lines.length - 1 }
    }
  }
  return null
}

export function formatLineRangeTag(
  startLine: number,
  endLine?: number,
  side?: DiffSide,
): string {
  const start = Math.min(startLine, endLine ?? startLine)
  const end = Math.max(startLine, endLine ?? startLine)
  const range = start === end ? `L${start}` : `L${start}–L${end}`
  return side === 'old' ? `旧 ${range}` : range
}

export function lineMatchesCommentAnchor(
  line: DiffLine,
  comment: DiffCommentAnchor,
): boolean {
  const targetLine =
    comment.endLine !== undefined
      ? Math.max(comment.line, comment.endLine)
      : comment.line
  if (comment.side === 'old') {
    return line.type !== 'add' && line.oldLine === targetLine
  }
  if (comment.side === 'new') {
    return line.type !== 'del' && line.newLine === targetLine
  }
  return line.newLine !== undefined
    ? line.newLine === targetLine
    : line.oldLine === targetLine
}

function formatPrefixedDiffLine(line: DiffLine): string {
  const sig = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '
  return `${sig}${line.content}`
}

function resolveLineRange(
  lines: readonly DiffLine[],
  side: DiffSide,
  firstHunk: DiffHunk,
): { startLine: number; endLine: number } {
  const primary: number[] = []
  const fallback: number[] = []

  for (const line of lines) {
    if (side === 'old') {
      if (typeof line.oldLine === 'number') primary.push(line.oldLine)
      if (typeof line.newLine === 'number') fallback.push(line.newLine)
    } else {
      if (typeof line.newLine === 'number') primary.push(line.newLine)
      if (typeof line.oldLine === 'number') fallback.push(line.oldLine)
    }
  }

  const nums = primary.length > 0 ? primary : fallback
  if (nums.length > 0) {
    let min = nums[0]!
    let max = nums[0]!
    for (let i = 1; i < nums.length; i += 1) {
      const n = nums[i]!
      if (n < min) min = n
      if (n > max) max = n
    }
    return { startLine: min, endLine: max }
  }

  const fallbackStart =
    side === 'old'
      ? Math.max(1, firstHunk.oldStart || 1)
      : Math.max(1, firstHunk.newStart || firstHunk.oldStart || 1)
  return { startLine: fallbackStart, endLine: fallbackStart }
}

function resolveFocusText(
  lines: readonly DiffLine[],
  selectedText?: string,
): string | undefined {
  if (lines.length !== 1 || !selectedText) return undefined
  const trimmedSelection = selectedText.trim()
  if (
    trimmedSelection.length < MIN_FOCUS_TEXT_LEN ||
    trimmedSelection.length > MAX_FOCUS_TEXT_LEN
  ) {
    return undefined
  }
  if (trimmedSelection.includes('\n') || trimmedSelection.includes('\r')) {
    return undefined
  }
  const trimmedLine = lines[0]!.content.trim()
  if (trimmedSelection.length >= trimmedLine.length) return undefined
  if (!trimmedLine.includes(trimmedSelection)) return undefined
  return trimmedSelection
}

function capDiffContent(rawLines: readonly string[]): {
  content: string
  truncated: boolean
} {
  let truncated = false
  let slice = rawLines
  if (slice.length > MAX_DIFF_SNIPPET_LINES) {
    slice = slice.slice(0, MAX_DIFF_SNIPPET_LINES)
    truncated = true
  }

  let content = slice.join('\n')
  if (content.length > MAX_DIFF_SNIPPET_CHARS) {
    let cut = MAX_DIFF_SNIPPET_CHARS
    const lastCode = content.charCodeAt(cut - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1
    }
    content = content.slice(0, cut)
    truncated = true
  }

  return { content, truncated }
}

interface SelectedHunkSlice {
  hunkIdx: number
  hunk: DiffHunk
  lines: DiffLine[]
  startLineIdx: number
  endLineIdx: number
}

export function extractDiffSelectionSnapshot(
  file: DiffFileLike,
  startPos: DiffRowPos,
  endPos: DiffRowPos,
  selectedText?: string,
): DiffSelectionSnapshot | null {
  if (file.hunks.length === 0) return null

  const orderedStart = compareDiffRowPos(startPos, endPos) <= 0 ? startPos : endPos
  const orderedEnd = compareDiffRowPos(startPos, endPos) <= 0 ? endPos : startPos

  const firstHunkIdx = Math.max(0, Math.min(orderedStart.hunkIdx, file.hunks.length - 1))
  const lastHunkIdx = Math.max(0, Math.min(orderedEnd.hunkIdx, file.hunks.length - 1))

  const groups: SelectedHunkSlice[] = []
  const allLines: DiffLine[] = []

  for (let h = firstHunkIdx; h <= lastHunkIdx; h += 1) {
    const hunk = file.hunks[h]
    if (!hunk || hunk.lines.length === 0) continue

    const rawFrom = h === orderedStart.hunkIdx ? orderedStart.lineIdx : 0
    const rawTo = h === orderedEnd.hunkIdx ? orderedEnd.lineIdx : hunk.lines.length - 1
    const fromLine = Math.max(0, Math.min(rawFrom, hunk.lines.length - 1))
    const toLine = Math.max(0, Math.min(rawTo, hunk.lines.length - 1))
    if (fromLine > toLine) continue

    const slice = hunk.lines.slice(fromLine, toLine + 1)
    if (slice.length === 0) continue

    groups.push({
      hunkIdx: h,
      hunk,
      lines: slice,
      startLineIdx: fromLine,
      endLineIdx: toLine,
    })
    for (const line of slice) {
      allLines.push(line)
    }
  }

  if (groups.length === 0 || allLines.length === 0) return null

  const firstGroup = groups[0]!
  const lastGroup = groups[groups.length - 1]!
  const side: DiffSide = allLines.every((l) => l.type === 'del') ? 'old' : 'new'
  const { startLine, endLine } = resolveLineRange(allLines, side, firstGroup.hunk)
  const lineLabel = formatLineRangeTag(startLine, endLine, side)
  const hunkHeader = firstGroup.hunk.header

  const rawLines: string[] = []
  const includeHunkHeaders = groups.length > 1
  for (const group of groups) {
    if (includeHunkHeaders && group.hunk.header) {
      rawLines.push(group.hunk.header)
    }
    for (const line of group.lines) {
      rawLines.push(formatPrefixedDiffLine(line))
    }
  }

  const { content, truncated } = capDiffContent(rawLines)
  const focusText = resolveFocusText(allLines, selectedText)

  return {
    filePath: file.path,
    side,
    startLine,
    endLine,
    lineLabel,
    hunkHeader,
    content,
    truncated,
    ...(focusText !== undefined ? { focusText } : {}),
    startPos: { hunkIdx: firstGroup.hunkIdx, lineIdx: firstGroup.startLineIdx },
    endPos: { hunkIdx: lastGroup.hunkIdx, lineIdx: lastGroup.endLineIdx },
  }
}
