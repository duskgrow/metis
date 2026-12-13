import assert from 'node:assert/strict'
import test from 'node:test'
import type { DiffFileEntry, DiffLine } from '../renderer/bridge/types.ts'
import {
  MAX_DIFF_SNIPPET_LINES,
  extractDiffSelectionSnapshot,
  formatLineRangeTag,
  lineMatchesCommentAnchor,
  stepPrevDiffRowPos,
} from '../renderer/components/diff-selection-utils.ts'

function createSampleFile(): DiffFileEntry {
  return {
    path: 'src/auth/token.ts',
    status: 'modified',
    added: 4,
    removed: 3,
    hunks: [
      {
        header: '@@ -38,6 +40,7 @@ export function resolveToken(input: Input) {',
        oldStart: 38,
        oldLines: 6,
        newStart: 40,
        newLines: 7,
        lines: [
          { type: 'context', oldLine: 38, newLine: 40, content: '  const fallback = getDefault()' },
          { type: 'del', oldLine: 39, content: '  const raw = input.token || fallback' },
          { type: 'del', oldLine: 40, content: '  const mode = input.mode || "strict"' },
          { type: 'add', newLine: 41, content: '  const raw = input.token ?? fallback' },
          { type: 'add', newLine: 42, content: '  const value = a ?? b' },
          { type: 'add', newLine: 43, content: '  const mode = input.mode ?? "strict"' },
          { type: 'context', oldLine: 41, newLine: 44, content: '  return { raw, value, mode }' },
        ],
      },
      {
        header: '@@ -88,4 +91,4 @@ export function verifyToken(token: string) {',
        oldStart: 88,
        oldLines: 4,
        newStart: 91,
        newLines: 4,
        lines: [
          { type: 'context', oldLine: 88, newLine: 91, content: '  if (!token) return false' },
          { type: 'del', oldLine: 89, content: '  return token.length > 8' },
          { type: 'add', newLine: 92, content: '  return token.trim().length >= 12' },
          { type: 'context', oldLine: 90, newLine: 93, content: '}' },
        ],
      },
    ],
  }
}

test('single-line partial word selection populates focusText and full prefixed line', () => {
  const file = createSampleFile()
  const snap = extractDiffSelectionSnapshot(
    file,
    { hunkIdx: 0, lineIdx: 4 },
    { hunkIdx: 0, lineIdx: 4 },
    ' a ?? b ',
  )

  assert.ok(snap)
  assert.equal(snap.filePath, 'src/auth/token.ts')
  assert.equal(snap.side, 'new')
  assert.equal(snap.startLine, 42)
  assert.equal(snap.endLine, 42)
  assert.equal(snap.lineLabel, 'L42')
  assert.equal(snap.hunkHeader, '@@ -38,6 +40,7 @@ export function resolveToken(input: Input) {')
  assert.equal(snap.content, '+  const value = a ?? b')
  assert.equal(snap.focusText, 'a ?? b')
  assert.equal(snap.truncated, false)

  // Selecting the entire line or a 1-char token does NOT populate focusText
  const fullLineSnap = extractDiffSelectionSnapshot(
    file,
    { hunkIdx: 0, lineIdx: 4 },
    { hunkIdx: 0, lineIdx: 4 },
    '  const value = a ?? b  ',
  )
  assert.ok(fullLineSnap)
  assert.equal(fullLineSnap.focusText, undefined)

  const oneCharSnap = extractDiffSelectionSnapshot(
    file,
    { hunkIdx: 0, lineIdx: 4 },
    { hunkIdx: 0, lineIdx: 4 },
    'a',
  )
  assert.ok(oneCharSnap)
  assert.equal(oneCharSnap.focusText, undefined)
})

test('multi-line mixed del and add selection preserves both prefixes and computes new-side range', () => {
  const file = createSampleFile()
  // Pass reversed positions to verify normalization too
  const snap = extractDiffSelectionSnapshot(
    file,
    { hunkIdx: 0, lineIdx: 5 },
    { hunkIdx: 0, lineIdx: 1 },
    'const raw = input.token',
  )

  assert.ok(snap)
  assert.equal(snap.side, 'new')
  assert.equal(snap.startLine, 41)
  assert.equal(snap.endLine, 43)
  assert.equal(snap.lineLabel, 'L41–L43')
  assert.equal(snap.focusText, undefined)
  assert.equal(
    snap.content,
    [
      '-  const raw = input.token || fallback',
      '-  const mode = input.mode || "strict"',
      '+  const raw = input.token ?? fallback',
      '+  const value = a ?? b',
      '+  const mode = input.mode ?? "strict"',
    ].join('\n'),
  )
})

test('pure deleted lines selection assigns old side and old-line label', () => {
  const file = createSampleFile()
  const snap = extractDiffSelectionSnapshot(
    file,
    { hunkIdx: 0, lineIdx: 1 },
    { hunkIdx: 0, lineIdx: 2 },
  )

  assert.ok(snap)
  assert.equal(snap.side, 'old')
  assert.equal(snap.startLine, 39)
  assert.equal(snap.endLine, 40)
  assert.equal(snap.lineLabel, '旧 L39–L40')
  assert.equal(
    snap.content,
    [
      '-  const raw = input.token || fallback',
      '-  const mode = input.mode || "strict"',
    ].join('\n'),
  )

  const singleDel = extractDiffSelectionSnapshot(
    file,
    { hunkIdx: 0, lineIdx: 2 },
    { hunkIdx: 0, lineIdx: 2 },
    '"strict"',
  )
  assert.ok(singleDel)
  assert.equal(singleDel.side, 'old')
  assert.equal(singleDel.startLine, 40)
  assert.equal(singleDel.endLine, 40)
  assert.equal(singleDel.lineLabel, '旧 L40')
  assert.equal(singleDel.focusText, '"strict"')
})

test('cross-hunk selection within same file emits both hunk headers cleanly', () => {
  const file = createSampleFile()
  const snap = extractDiffSelectionSnapshot(
    file,
    { hunkIdx: 0, lineIdx: 5 },
    { hunkIdx: 1, lineIdx: 2 },
  )

  assert.ok(snap)
  assert.equal(snap.side, 'new')
  assert.equal(snap.startLine, 43)
  assert.equal(snap.endLine, 92)
  assert.equal(snap.lineLabel, 'L43–L92')
  assert.equal(snap.hunkHeader, file.hunks[0]!.header)
  assert.equal(
    snap.content,
    [
      '@@ -38,6 +40,7 @@ export function resolveToken(input: Input) {',
      '+  const mode = input.mode ?? "strict"',
      '   return { raw, value, mode }',
      '@@ -88,4 +91,4 @@ export function verifyToken(token: string) {',
      '   if (!token) return false',
      '-  return token.length > 8',
      '+  return token.trim().length >= 12',
    ].join('\n'),
  )
})

test('large selection is safely capped at 400 lines with truncated flag', () => {
  const manyLines: DiffLine[] = Array.from({ length: 450 }, (_, idx) => ({
    type: 'add',
    newLine: idx + 1,
    content: `const line${idx + 1} = ${idx + 1}`,
  }))
  const bigFile: DiffFileEntry = {
    path: 'src/generated.ts',
    status: 'added',
    added: 450,
    removed: 0,
    hunks: [
      {
        header: '@@ -0,0 +1,450 @@',
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 450,
        lines: manyLines,
      },
    ],
  }

  const snap = extractDiffSelectionSnapshot(
    bigFile,
    { hunkIdx: 0, lineIdx: 0 },
    { hunkIdx: 0, lineIdx: 449 },
  )
  assert.ok(snap)
  assert.equal(snap.truncated, true)
  assert.equal(snap.content.split('\n').length, MAX_DIFF_SNIPPET_LINES)
  assert.equal(snap.startLine, 1)
  assert.equal(snap.endLine, 450)
})

test('formatLineRangeTag formats single, multi-line, and old-side ranges consistently', () => {
  assert.equal(formatLineRangeTag(42), 'L42')
  assert.equal(formatLineRangeTag(42, 42), 'L42')
  assert.equal(formatLineRangeTag(42, 48), 'L42–L48')
  assert.equal(formatLineRangeTag(48, 42), 'L42–L48')
  assert.equal(formatLineRangeTag(40, undefined, 'old'), '旧 L40')
  assert.equal(formatLineRangeTag(40, 42, 'old'), '旧 L40–L42')
  assert.equal(formatLineRangeTag(42, 48, 'new'), 'L42–L48')
})

test('lineMatchesCommentAnchor distinguishes old vs new side and anchors to endLine', () => {
  const del40: DiffLine = { type: 'del', oldLine: 40, content: 'old 40' }
  const del42: DiffLine = { type: 'del', oldLine: 42, content: 'old 42' }
  const add40: DiffLine = { type: 'add', newLine: 40, content: 'new 40' }
  const add42: DiffLine = { type: 'add', newLine: 42, content: 'new 42' }
  const ctx: DiffLine = { type: 'context', oldLine: 43, newLine: 42, content: 'ctx' }

  const oldRangeComment = { line: 40, endLine: 42, side: 'old' as const }
  assert.equal(lineMatchesCommentAnchor(del40, oldRangeComment), false)
  assert.equal(lineMatchesCommentAnchor(del42, oldRangeComment), true)
  assert.equal(lineMatchesCommentAnchor(add42, oldRangeComment), false)
  assert.equal(lineMatchesCommentAnchor(ctx, oldRangeComment), false)

  const newRangeComment = { line: 40, endLine: 42, side: 'new' as const }
  assert.equal(lineMatchesCommentAnchor(add40, newRangeComment), false)
  assert.equal(lineMatchesCommentAnchor(add42, newRangeComment), true)
  assert.equal(lineMatchesCommentAnchor(ctx, newRangeComment), true)
  assert.equal(lineMatchesCommentAnchor(del42, newRangeComment), false)

  const legacyComment = { line: 40 }
  assert.equal(lineMatchesCommentAnchor(add40, legacyComment), true)
  assert.equal(lineMatchesCommentAnchor(del40, legacyComment), true)
  assert.equal(lineMatchesCommentAnchor(add42, legacyComment), false)
})

test('stepPrevDiffRowPos steps across lines and hunk boundaries cleanly', () => {
  const file = createSampleFile()
  assert.deepEqual(stepPrevDiffRowPos(file, { hunkIdx: 0, lineIdx: 3 }), { hunkIdx: 0, lineIdx: 2 })
  assert.deepEqual(stepPrevDiffRowPos(file, { hunkIdx: 1, lineIdx: 0 }), { hunkIdx: 0, lineIdx: 6 })
  assert.equal(stepPrevDiffRowPos(file, { hunkIdx: 0, lineIdx: 0 }), null)
})
