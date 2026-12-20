import type { MetisPromptContentPart } from '@metis/protocol/runtime'
import type { ComposerAttachment, DiffCommentPayload } from './types-session'
import type { WorkspaceDiffScope } from './types-workspace'

const CONTEXT_OPEN = '<metis_context>'
const CONTEXT_CLOSE = '</metis_context>'

const ESCAPABLE_CLOSE_TAG_RE = /<(\\*)\/(metis_context|quote|file_snippet|pasted_text|diff_snippet|diff_comments|comment|resource_link)>/g
const UNESCAPABLE_CLOSE_TAG_RE = /<(\\*)\/(metis_context|quote|file_snippet|pasted_text|diff_snippet|diff_comments|comment|resource_link)>/g

const EXT_TO_LANG: Readonly<Record<string, string>> = {
  ts: 'ts',
  tsx: 'tsx',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  jsx: 'jsx',
  mjs: 'js',
  cjs: 'js',
  json: 'json',
  md: 'md',
  mdx: 'mdx',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  py: 'py',
  rs: 'rs',
  go: 'go',
  sh: 'sh',
  bash: 'bash',
  zsh: 'zsh',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  sql: 'sql',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  java: 'java',
  kt: 'kotlin',
  rb: 'rb',
  swift: 'swift',
  php: 'php',
  diff: 'diff',
  patch: 'diff',
}

interface ParsedXmlElement {
  tag: string
  attrs: Record<string, string>
  body: string
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&#13;/g, '\r')
    .replace(/&#10;/g, '\n')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

function escapeBody(value: string): string {
  return value.replace(ESCAPABLE_CLOSE_TAG_RE, '<$1\\/$2>')
}

function unescapeBody(value: string): string {
  return value.replace(UNESCAPABLE_CLOSE_TAG_RE, (full, slashes: string, tag: string) =>
    slashes.length > 0 ? `<${slashes.slice(1)}/${tag}>` : full,
  )
}

function formatAttrs(entries: ReadonlyArray<readonly [string, string | undefined]>): string {
  const out: string[] = []
  for (const [key, value] of entries) {
    if (value !== undefined && value.length > 0) {
      out.push(`${key}="${escapeAttr(value)}"`)
    }
  }
  return out.length > 0 ? ` ${out.join(' ')}` : ''
}

function formatLineRange(startLine?: number, endLine?: number): string | undefined {
  if (startLine === undefined || !Number.isFinite(startLine)) return undefined
  const s = Math.trunc(startLine)
  if (endLine !== undefined && Number.isFinite(endLine) && Math.trunc(endLine) !== s) {
    return `${s}-${Math.trunc(endLine)}`
  }
  return String(s)
}

function parseLineRange(raw: string | undefined): { startLine?: number; endLine?: number } {
  if (!raw) return {}
  const m = /^(\d+)(?:-(\d+))?$/.exec(raw.trim())
  if (!m) return {}
  const startLine = Number(m[1])
  if (!Number.isFinite(startLine)) return {}
  if (m[2] !== undefined) {
    const endLine = Number(m[2])
    if (Number.isFinite(endLine) && endLine !== startLine) {
      return { startLine, endLine }
    }
  }
  return { startLine }
}

function inferLang(filePath?: string): string {
  if (!filePath) return ''
  const dot = filePath.lastIndexOf('.')
  if (dot < 0 || dot === filePath.length - 1) return ''
  const ext = filePath.slice(dot + 1).toLowerCase()
  return EXT_TO_LANG[ext] ?? ''
}

function chooseFence(content: string): string {
  let maxRun = 0
  let current = 0
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 96) {
      current += 1
      if (current > maxRun) maxRun = current
    } else {
      current = 0
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1))
}

function wrapFence(content: string, lang: string): string {
  const fence = chooseFence(content)
  return `${fence}${lang}\n${content}\n${fence}`
}

function unwrapFence(raw: string): string {
  const openMatch = /^(`{3,})[^\n]*\r?\n/.exec(raw)
  if (!openMatch) return raw
  const fence = openMatch[1]!
  const afterOpen = openMatch[0].length
  if (raw.endsWith(`\r\n${fence}`)) {
    return raw.slice(afterOpen, raw.length - fence.length - 2)
  }
  if (raw.endsWith(`\n${fence}`)) {
    return raw.slice(afterOpen, raw.length - fence.length - 1)
  }
  return raw
}

function extractLeadingFence(raw: string): { fenced: string; rest: string } | null {
  const openMatch = /^(`{3,})[^\n]*\r?\n/.exec(raw)
  if (!openMatch) return null
  const fence = openMatch[1]!
  const afterOpen = openMatch[0].length
  let searchPos = afterOpen - 1
  while (searchPos < raw.length) {
    const idx = raw.indexOf(`\n${fence}`, searchPos)
    if (idx < 0) return null
    const fenceEnd = idx + 1 + fence.length
    const nextChar = raw[fenceEnd]
    if (nextChar === undefined || nextChar === '\n' || nextChar === '\r') {
      const contentEnd = idx > afterOpen && raw[idx - 1] === '\r' ? idx - 1 : idx
      const fenced = raw.slice(afterOpen, contentEnd)
      let restStart = fenceEnd
      if (raw[restStart] === '\r' && raw[restStart + 1] === '\n') restStart += 2
      else if (raw[restStart] === '\n') restStart += 1
      return { fenced, rest: raw.slice(restStart) }
    }
    searchPos = idx + 1
  }
  return null
}

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

function compactPreview(text: string, limit = 100): string | undefined {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

function serializeAttachment(att: ComposerAttachment): string {
  switch (att.kind) {
    case 'quote': {
      const attrs = formatAttrs([
        ['role', att.sourceRole],
        ['turn', att.sourceTurnIndex !== undefined && Number.isFinite(att.sourceTurnIndex) ? String(Math.trunc(att.sourceTurnIndex)) : undefined],
        ['message_id', att.sourceMessageId],
      ])
      const body = escapeBody(att.content ?? att.detail ?? '')
      return `<quote${attrs}>\n${body}\n</quote>`
    }
    case 'file_snippet': {
      const path = att.filePath ?? att.label
      const attrs = formatAttrs([
        ['path', path],
        ['lines', formatLineRange(att.startLine, att.endLine)],
        ['truncated', att.truncated ? 'true' : undefined],
      ])
      const code = escapeBody(att.content ?? att.detail ?? '')
      const fenced = wrapFence(code, inferLang(path))
      const note = att.truncated
        ? `\n[Snippet truncated; read the full range directly from ${path} if needed.]`
        : ''
      return `<file_snippet${attrs}>\n${fenced}${note}\n</file_snippet>`
    }
    case 'file': {
      const path = att.filePath ?? att.label
      return `<file_ref${formatAttrs([['path', path]])} />`
    }
    case 'paste': {
      const attrs = formatAttrs([['label', att.label]])
      const body = escapeBody(att.content ?? att.detail ?? '')
      return `<pasted_text${attrs}>\n${body}\n</pasted_text>`
    }
    case 'diff_snippet': {
      const path = att.filePath ?? att.label
      const attrs = formatAttrs([
        ['path', path],
        ['scope', att.scope],
        ['base', att.baseSha],
        ['turn', att.turn !== undefined && Number.isFinite(att.turn) ? String(Math.trunc(att.turn)) : undefined],
        ['side', att.side],
        ['lines', formatLineRange(att.startLine, att.endLine)],
        ['hunk', att.hunkHeader],
        ['focus', att.focusText],
        ['truncated', att.truncated ? 'true' : undefined],
      ])
      const diffText = escapeBody(att.content ?? att.detail ?? '')
      const fenced = wrapFence(diffText, 'diff')
      const note = att.truncated
        ? `\n[Diff snippet truncated; inspect the full diff for ${path} if needed.]`
        : ''
      return `<diff_snippet${attrs}>\n${fenced}${note}\n</diff_snippet>`
    }
    case 'diff_comments': {
      const comments = att.comments ?? []
      const count = comments.length > 0 ? comments.length : (att.count ?? 0)
      const sharedScope = att.scope ?? resolveUniformValue(comments, (c) => c.scope)
      const sharedBaseSha = att.baseSha ?? resolveUniformValue(comments, (c) => c.baseSha)
      const sharedTurn =
        att.turn !== undefined && Number.isFinite(att.turn)
          ? Math.trunc(att.turn)
          : resolveUniformValue(comments, (c) => (c.turn !== undefined && Number.isFinite(c.turn) ? Math.trunc(c.turn) : undefined))
      const attrs = formatAttrs([
        ['count', String(count)],
        ['scope', sharedScope],
        ['base', sharedBaseSha],
        ['turn', sharedTurn !== undefined ? String(sharedTurn) : undefined],
      ])
      if (comments.length === 0) {
        return `<diff_comments${attrs}>\n</diff_comments>`
      }
      const rendered = comments.map((c) => {
        const hasExcerpt = typeof c.codeExcerpt === 'string' && c.codeExcerpt.length > 0
        const commentTurn = c.turn !== undefined && Number.isFinite(c.turn) ? Math.trunc(c.turn) : undefined
        const cAttrs = formatAttrs([
          ['path', c.filePath],
          ['lines', formatLineRange(c.line, c.endLine)],
          ['side', c.side],
          ['hunk', c.hunkHeader],
          ['scope', c.scope && c.scope !== sharedScope ? c.scope : undefined],
          ['base', c.baseSha && c.baseSha !== sharedBaseSha ? c.baseSha : undefined],
          ['turn', commentTurn !== undefined && commentTurn !== sharedTurn ? String(commentTurn) : undefined],
          ['has_excerpt', hasExcerpt ? 'true' : undefined],
        ])
        const parts: string[] = []
        if (hasExcerpt) {
          parts.push(wrapFence(escapeBody(c.codeExcerpt!), 'diff'))
        }
        parts.push(escapeBody(c.body))
        return `<comment${cAttrs}>\n${parts.join('\n')}\n</comment>`
      })
      return `<diff_comments${attrs}>\n${rendered.join('\n')}\n</diff_comments>`
    }
    case 'image':
    case 'uploaded_file':
      return ''
  }
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*"([^"]*)"/g
  let match: RegExpExecArray | null
  while ((match = re.exec(raw)) !== null) {
    attrs[match[1]!] = unescapeAttr(match[2]!)
  }
  return attrs
}

function parseChildElements(xml: string): ParsedXmlElement[] {
  const elements: ParsedXmlElement[] = []
  let pos = 0
  const len = xml.length

  while (pos < len) {
    while (pos < len && /\s/.test(xml[pos]!)) pos += 1
    if (pos >= len) break
    if (xml[pos] !== '<') break

    const openMatch = /^<([a-zA-Z_][a-zA-Z0-9_-]*)([^>]*?)(\/?)>/.exec(xml.slice(pos))
    if (!openMatch) break

    const tag = openMatch[1]!
    const attrStr = openMatch[2] ?? ''
    const selfClosing = openMatch[3] === '/'
    const attrs = parseAttributes(attrStr)
    pos += openMatch[0].length

    if (selfClosing) {
      elements.push({ tag, attrs, body: '' })
      continue
    }

    const closeTag = `</${tag}>`
    const closeIdx = xml.indexOf(closeTag, pos)
    if (closeIdx < 0) break

    let inner = xml.slice(pos, closeIdx)
    if (inner.startsWith('\r\n')) inner = inner.slice(2)
    else if (inner.startsWith('\n')) inner = inner.slice(1)
    if (inner.endsWith('\r\n')) inner = inner.slice(0, -2)
    else if (inner.endsWith('\n')) inner = inner.slice(0, -1)

    elements.push({ tag, attrs, body: inner })
    pos = closeIdx + closeTag.length
  }

  return elements
}

function resolveUniformValue<T, V>(items: readonly T[], pick: (item: T) => V | undefined): V | undefined {
  let found: V | undefined
  for (const item of items) {
    const val = pick(item)
    if (val === undefined) continue
    if (found === undefined) found = val
    else if (found !== val) return undefined
  }
  return found
}

function parseSide(raw: string | undefined): 'old' | 'new' | undefined {
  return raw === 'old' || raw === 'new' ? raw : undefined
}

function parseDiffScope(raw: string | undefined): WorkspaceDiffScope | undefined {
  return raw === 'working-tree' || raw === 'turn' ? raw : undefined
}

function parseIntAttr(raw: string | undefined): number | undefined {
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined
}

function parseSourceRole(raw: string | undefined): 'user' | 'assistant' | 'tool' | undefined {
  return raw === 'user' || raw === 'assistant' || raw === 'tool' ? raw : undefined
}

function stripTrailingTruncationNote(body: string, prefix: string): string {
  const lastNl = body.lastIndexOf('\n')
  if (lastNl < 0) return body
  const lastLine = body.slice(lastNl + 1)
  if (lastLine.startsWith(prefix) && lastLine.endsWith(']')) {
    const end = lastNl > 0 && body[lastNl - 1] === '\r' ? lastNl - 1 : lastNl
    return body.slice(0, end)
  }
  return body
}

function elementToAttachment(el: ParsedXmlElement, index: number): ComposerAttachment | null {
  const id = `ctx-${index + 1}`
  switch (el.tag) {
    case 'quote': {
      const content = unescapeBody(el.body)
      const sourceRole = parseSourceRole(el.attrs.role)
      const turnNum = el.attrs.turn !== undefined && /^\d+$/.test(el.attrs.turn) ? Number(el.attrs.turn) : undefined
      const sourceMessageId = el.attrs.message_id || undefined
      const roleLabel = sourceRole === 'assistant' ? '引用助手' : sourceRole === 'user' ? '引用用户' : sourceRole === 'tool' ? '引用工具' : '引用'
      const label = turnNum !== undefined ? `${roleLabel} #${turnNum}` : roleLabel
      const detail = compactPreview(content)
      return {
        id,
        kind: 'quote',
        label,
        ...(detail ? { detail } : {}),
        content,
        ...(sourceMessageId ? { sourceMessageId } : {}),
        ...(sourceRole ? { sourceRole } : {}),
        ...(turnNum !== undefined ? { sourceTurnIndex: turnNum } : {}),
      }
    }
    case 'file_snippet': {
      const filePath = el.attrs.path || ''
      const { startLine, endLine } = parseLineRange(el.attrs.lines)
      const truncated = el.attrs.truncated === 'true'
      const bodyWithoutNote = truncated ? stripTrailingTruncationNote(el.body, '[Snippet truncated;') : el.body
      const content = unescapeBody(unwrapFence(bodyWithoutNote))
      const lineSuffix = formatLineRange(startLine, endLine)
      const base = basenameOf(filePath) || 'snippet'
      const label = lineSuffix ? `${base}:${lineSuffix}` : base
      const detail = lineSuffix ? `${filePath}:${lineSuffix}` : filePath || undefined
      return {
        id,
        kind: 'file_snippet',
        label,
        ...(detail ? { detail } : {}),
        content,
        ...(filePath ? { filePath } : {}),
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(truncated ? { truncated: true } : {}),
      }
    }
    case 'file_ref': {
      const filePath = el.attrs.path || ''
      const label = basenameOf(filePath) || filePath
      return {
        id,
        kind: 'file',
        label,
        ...(filePath ? { detail: filePath, filePath } : {}),
      }
    }
    case 'pasted_text': {
      const content = unescapeBody(el.body)
      const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length
      const label = el.attrs.label || `粘贴片段 (${lineCount} 行)`
      const detail = compactPreview(content)
      return {
        id,
        kind: 'paste',
        label,
        ...(detail ? { detail } : {}),
        content,
      }
    }
    case 'diff_snippet': {
      const filePath = el.attrs.path || ''
      const scope = parseDiffScope(el.attrs.scope)
      const baseSha = el.attrs.base || undefined
      const turn = parseIntAttr(el.attrs.turn)
      const side = parseSide(el.attrs.side)
      const { startLine, endLine } = parseLineRange(el.attrs.lines)
      const hunkHeader = el.attrs.hunk || undefined
      const focusText = el.attrs.focus || undefined
      const truncated = el.attrs.truncated === 'true'
      const bodyWithoutNote = truncated ? stripTrailingTruncationNote(el.body, '[Diff snippet truncated;') : el.body
      const content = unescapeBody(unwrapFence(bodyWithoutNote))
      const lineSuffix = formatLineRange(startLine, endLine)
      const base = basenameOf(filePath) || 'diff'
      const label = lineSuffix ? `${base}:${lineSuffix}` : base
      const detail = filePath
        ? `${filePath}${lineSuffix ? `:${lineSuffix}` : ''}${side ? ` (${side})` : ''}`
        : undefined
      return {
        id,
        kind: 'diff_snippet',
        label,
        ...(detail ? { detail } : {}),
        content,
        ...(filePath ? { filePath } : {}),
        ...(scope ? { scope } : {}),
        ...(baseSha ? { baseSha } : {}),
        ...(turn !== undefined ? { turn } : {}),
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(side ? { side } : {}),
        ...(hunkHeader ? { hunkHeader } : {}),
        ...(focusText ? { focusText } : {}),
        ...(truncated ? { truncated: true } : {}),
      }
    }
    case 'diff_comments': {
      const groupScope = parseDiffScope(el.attrs.scope)
      const groupBaseSha = el.attrs.base || undefined
      const groupTurn = parseIntAttr(el.attrs.turn)
      const commentEls = parseChildElements(el.body).filter((child) => child.tag === 'comment')
      const comments: DiffCommentPayload[] = commentEls.map((child, ci) => {
        const filePath = child.attrs.path || ''
        const { startLine, endLine } = parseLineRange(child.attrs.lines ?? child.attrs.line)
        const side = parseSide(child.attrs.side)
        const hunkHeader = child.attrs.hunk || undefined
        const scope = parseDiffScope(child.attrs.scope) ?? groupScope
        const baseSha = child.attrs.base || groupBaseSha
        const turn = parseIntAttr(child.attrs.turn) ?? groupTurn
        const hasExcerpt = child.attrs.has_excerpt === 'true'
        let codeExcerpt: string | undefined
        let body: string
        if (hasExcerpt) {
          const split = extractLeadingFence(child.body)
          if (split) {
            codeExcerpt = unescapeBody(split.fenced)
            body = unescapeBody(split.rest)
          } else {
            body = unescapeBody(child.body)
          }
        } else if (child.attrs.has_excerpt === undefined && /^`{3,}diff\r?\n/.test(child.body)) {
          const split = extractLeadingFence(child.body)
          if (split && split.rest.length > 0) {
            codeExcerpt = unescapeBody(split.fenced)
            body = unescapeBody(split.rest)
          } else {
            body = unescapeBody(child.body)
          }
        } else {
          body = unescapeBody(child.body)
        }
        return {
          id: child.attrs.id || `dc-${ci + 1}`,
          filePath,
          line: startLine ?? 1,
          ...(endLine !== undefined ? { endLine } : {}),
          ...(side ? { side } : {}),
          ...(hunkHeader ? { hunkHeader } : {}),
          ...(scope ? { scope } : {}),
          ...(baseSha ? { baseSha } : {}),
          ...(turn !== undefined ? { turn } : {}),
          body,
          ...(codeExcerpt !== undefined ? { codeExcerpt } : {}),
        }
      })
      const attrCount = parseIntAttr(el.attrs.count)
      const count = comments.length > 0 ? comments.length : (attrCount ?? 0)
      const first = comments[0]
      const firstLoc = first ? `${first.filePath}:${formatLineRange(first.line, first.endLine) ?? first.line}` : undefined
      const detail = first
        ? compactPreview(`${firstLoc} · ${first.body}`)
        : undefined
      return {
        id,
        kind: 'diff_comments',
        label: `Diff 批注 (${count})`,
        ...(detail ? { detail } : {}),
        count,
        ...(groupScope ? { scope: groupScope } : {}),
        ...(groupBaseSha ? { baseSha: groupBaseSha } : {}),
        ...(groupTurn !== undefined ? { turn: groupTurn } : {}),
        ...(comments.length > 0 ? { comments } : {}),
      }
    }
    default:
      return null
  }
}

/**
 * Deterministically serialize user prompt text + structured ComposerAttachments
 * into a single LLM-readable and round-trip-parseable string.
 */
export function serializePromptWithAttachments(
  userText: string,
  attachments?: readonly ComposerAttachment[],
): string {
  if (!attachments || attachments.length === 0) return userText
  const contextAttachments = attachments.filter(
    (att) => att.kind !== 'image' && att.kind !== 'uploaded_file',
  )
  if (contextAttachments.length === 0) return userText
  const serializedItems = contextAttachments.map(serializeAttachment).filter(Boolean)
  if (serializedItems.length === 0) return userText
  const block = `${CONTEXT_OPEN}\n${serializedItems.join('\n')}\n${CONTEXT_CLOSE}`
  if (userText.trim().length === 0) return block
  return `${block}\n\n${userText}`
}

/**
 * Parse a `<metis_context>` header back into structured ComposerAttachment[]
 * plus the clean user message text. Plain messages pass through untouched.
 */
export function parseSerializedPromptContext(
  rawText: string,
): { text: string; attachments: ComposerAttachment[] } {
  let openEnd: number
  if (rawText.startsWith(`${CONTEXT_OPEN}\n`)) {
    openEnd = CONTEXT_OPEN.length + 1
  } else if (rawText.startsWith(`${CONTEXT_OPEN}\r\n`)) {
    openEnd = CONTEXT_OPEN.length + 2
  } else {
    return { text: rawText, attachments: [] }
  }

  let searchFrom = openEnd - 1
  let closeLineStart = -1
  let closeTagEnd = -1
  while (searchFrom < rawText.length) {
    const idx = rawText.indexOf(`\n${CONTEXT_CLOSE}`, searchFrom)
    if (idx < 0) break
    const afterClose = idx + 1 + CONTEXT_CLOSE.length
    const nextChar = rawText[afterClose]
    if (nextChar === undefined || nextChar === '\n' || nextChar === '\r') {
      closeLineStart = idx > openEnd && rawText[idx - 1] === '\r' ? idx - 1 : idx
      closeTagEnd = afterClose
      break
    }
    searchFrom = idx + 1
  }

  if (closeLineStart < 0 || closeTagEnd < 0) {
    return { text: rawText, attachments: [] }
  }

  const innerXml = rawText.slice(openEnd, closeLineStart)
  const elements = parseChildElements(innerXml)
  const attachments: ComposerAttachment[] = []
  for (const el of elements) {
    const att = elementToAttachment(el, attachments.length)
    if (att) attachments.push(att)
  }

  if (attachments.length === 0) {
    return { text: rawText, attachments: [] }
  }

  let rest = rawText.slice(closeTagEnd)
  if (rest.startsWith('\r\n\r\n')) rest = rest.slice(4)
  else if (rest.startsWith('\n\n')) rest = rest.slice(2)
  else if (rest.startsWith('\r\n')) rest = rest.slice(2)
  else if (rest.startsWith('\n')) rest = rest.slice(1)

  return { text: rest, attachments }
}

const INLINE_CONTEXT_OPEN_TAG_RE =
  /<(file_ref|file_snippet|pasted_text|quote|resource_link)((?:\s+[a-zA-Z_][a-zA-Z0-9_-]*="[^"]*")*)\s*(\/?)>/g

function stripSingleEdgeNewline(raw: string): string {
  let out = raw
  if (out.startsWith('\r\n')) out = out.slice(2)
  else if (out.startsWith('\n')) out = out.slice(1)
  if (out.endsWith('\r\n')) out = out.slice(0, -2)
  else if (out.endsWith('\n')) out = out.slice(0, -1)
  return out
}

/**
 * Parse inline context XML tags produced by `formatMetisInlineContextPart`
 * (`<file_ref />`, `<file_snippet>`, `<pasted_text>`, `<quote>`, `<resource_link>`)
 * inside a text fragment back into ordered `MetisPromptContentPart[]`.
 *
 * Returns `null` when no inline context tags are present or when the text is a
 * legacy `<metis_context>` envelope (handled by `parseSerializedPromptContext`).
 */
export function parseInlineContextPartsFromText(
  rawText: string,
): MetisPromptContentPart[] | null {
  if (!rawText || !rawText.includes('<')) return null
  if (
    rawText.startsWith(`${CONTEXT_OPEN}\n`) ||
    rawText.startsWith(`${CONTEXT_OPEN}\r\n`)
  ) {
    return null
  }

  const out: MetisPromptContentPart[] = []
  let cursor = 0
  let foundStructured = false
  const re = new RegExp(INLINE_CONTEXT_OPEN_TAG_RE.source, 'g')

  const pushTextChunk = (chunk: string): void => {
    if (!chunk || chunk.trim().length === 0) return
    out.push({ type: 'text', text: chunk })
  }

  while (cursor < rawText.length) {
    re.lastIndex = cursor
    const match = re.exec(rawText)
    if (!match) break

    const tag = match[1]!
    const attrStr = match[2] ?? ''
    const selfClosing = match[3] === '/'
    const tagStart = match.index
    const tagEnd = tagStart + match[0].length
    const attrs = parseAttributes(attrStr)

    let blockEnd = tagEnd
    let innerBody = ''
    if (!selfClosing) {
      const closeTag = `</${tag}>`
      const closeIdx = rawText.indexOf(closeTag, tagEnd)
      if (closeIdx < 0) {
        cursor = tagEnd
        continue
      }
      innerBody = unescapeBody(stripSingleEdgeNewline(rawText.slice(tagEnd, closeIdx)))
      blockEnd = closeIdx + closeTag.length
    }

    let part: MetisPromptContentPart | null = null
    if (tag === 'file_ref' && selfClosing && attrs.path) {
      const { startLine, endLine } = parseLineRange(attrs.lines)
      part = {
        type: 'file_ref',
        path: attrs.path,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(attrs.label ? { label: attrs.label } : {}),
      }
    } else if (tag === 'file_snippet' && !selfClosing && attrs.path) {
      const { startLine, endLine } = parseLineRange(attrs.lines)
      part = {
        type: 'file_ref',
        path: attrs.path,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(attrs.label ? { label: attrs.label } : {}),
        snippet: innerBody,
      }
    } else if (tag === 'pasted_text' && !selfClosing) {
      const lineCount =
        innerBody.length === 0 ? 0 : innerBody.split(/\r?\n/).length
      part = {
        type: 'pasted_text',
        label: attrs.label || `粘贴片段 (${lineCount} 行)`,
        text: innerBody,
        lineCount,
      }
    } else if (tag === 'quote' && !selfClosing) {
      part = {
        type: 'quote',
        text: innerBody,
        ...(attrs.source ? { source: attrs.source } : {}),
        ...(attrs.label ? { label: attrs.label } : {}),
      }
    } else if (tag === 'resource_link' && attrs.uri) {
      part = {
        type: 'resource_link',
        uri: attrs.uri,
        name: attrs.name || attrs.uri,
        ...(attrs.mime_type ? { mimeType: attrs.mime_type } : {}),
        ...(attrs.title ? { title: attrs.title } : {}),
        ...(!selfClosing && innerBody.length > 0
          ? { description: innerBody }
          : {}),
      }
    }

    if (!part) {
      cursor = tagEnd
      continue
    }

    if (tagStart > cursor) {
      pushTextChunk(rawText.slice(cursor, tagStart))
    }
    out.push(part)
    foundStructured = true
    cursor = blockEnd
  }

  if (!foundStructured) return null
  if (cursor < rawText.length) {
    pushTextChunk(rawText.slice(cursor))
  }
  return out.length > 0 ? out : null
}

/**
 * Expand any DSH-serialized inline context XML tags inside `text` entries of a
 * `MetisPromptContentPart[]` list while keeping all other parts intact in order.
 */
export function expandInlineContextTagsInContentParts(
  parts: readonly MetisPromptContentPart[],
): MetisPromptContentPart[] {
  const out: MetisPromptContentPart[] = []
  for (const part of parts) {
    if (part.type === 'text') {
      const parsed = parseInlineContextPartsFromText(part.text)
      if (parsed && parsed.length > 0) {
        out.push(...parsed)
        continue
      }
    }
    out.push({ ...part })
  }
  return out
}
