import { PeleError, renderAsync, type RenderOptions } from 'pele/lazy'
import {
  extractMarkdownMermaidBlocks,
  isForbiddenWorkspaceMetisPath,
  parseMetisArtifactUri,
  validateMarkdownRenderability,
  validateWorkArtifactL2EnvelopeStrict,
  type DeliverableComplianceViolation,
  type WorkArtifactKind,
  type WorkSizingTier,
  type WorkStatus,
} from '@metis/protocol'

/**
 * Exact same render options as `apps/desktop/renderer/components/MermaidDiagram.tsx`
 * so write-time (`T=0`) compilation guarantees 100% first-paint renderability in Desktop.
 */
export const MERMAID_VALIDATION_OPTIONS: Readonly<RenderOptions> = {
  links: false,
  images: false,
  responsive: true,
  fontSize: 14,
}

/**
 * Detects HTML formatting tags (especially `<br>`, `<br/>`, `<b>`, `<span>`, etc.)
 * that `pele` escapes as literal visible text in SVG nodes. Deliberately avoids
 * false positives on Mermaid arrows (`<|--`, `<-->`), stereotypes (`<<interface>>`),
 * and class generics (`List<String>`).
 */
const MERMAID_HTML_TAG_RE =
  /<\s*\/?\s*(?:br|hr|b|i|u|strong|em|span|div|p|font|small|sub|sup|code)\b[^>]*\/?>/i

function normalizeSlashPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

function containsHostPathLeak(text: string, metisHome?: string | null): boolean {
  if (!metisHome || typeof text !== 'string' || text.length === 0) return false
  const normHome = normalizeSlashPath(metisHome)
  if (normHome.length < 6) return false
  const normText = text.replace(/\\/g, '/')
  return normText.includes(normHome)
}

/**
 * Scans Mermaid diagram lines for HTML formatting tags (`<br>`, `<b>`, etc.) that
 * render as raw literal text in `pele` SVG output.
 */
export function detectMermaidHtmlTagViolations(
  code: string,
  options?: { readonly field?: string; readonly lineOffset?: number },
): readonly DeliverableComplianceViolation[] {
  const field = options?.field ?? 'mermaidDiagram'
  const lineOffset = options?.lineOffset ?? 1
  if (typeof code !== 'string' || code.length === 0) return []

  const violations: DeliverableComplianceViolation[] = []
  const lines = code.replace(/\r\n/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const match = MERMAID_HTML_TAG_RE.exec(line)
    if (!match) continue
    const lineNo = lineOffset + i
    const snippet = line.trim().slice(0, 120)
    violations.push({
      code: 'MERMAID_HTML_TAG',
      field,
      line: lineNo,
      message: `HTML tag "${match[0]}" found in Mermaid diagram (${field}) at line ${lineNo} ("${snippet}")`,
      hint: 'Use "\\n" inside quoted labels (e.g. A["Line 1\\nLine 2"]) instead of HTML <br> tags.',
    })
  }
  return violations
}

/**
 * Compiles a single Mermaid diagram through the real `pele/lazy` Node renderer
 * (zero DOM) and asserts valid non-empty SVG geometry plus zero HTML tag literals.
 */
export async function validateMermaidSource(
  code: string,
  options?: { readonly field?: string; readonly lineOffset?: number },
): Promise<readonly DeliverableComplianceViolation[]> {
  const field = options?.field ?? 'mermaidDiagram'
  const lineOffset = options?.lineOffset ?? 1
  const trimmed = typeof code === 'string' ? code.trim() : ''

  if (!trimmed) {
    return [
      {
        code: 'MERMAID_COMPILE_ERROR',
        field,
        line: lineOffset,
        message: `Empty Mermaid diagram in ${field}`,
        hint: 'Provide a non-empty valid Mermaid diagram (e.g. flowchart TB / sequenceDiagram / stateDiagram-v2).',
      },
    ]
  }

  const violations: DeliverableComplianceViolation[] = [
    ...detectMermaidHtmlTagViolations(code, { field, lineOffset }),
  ]

  const lines = code.replace(/\r\n/g, '\n').split('\n')
  try {
    const rendered = await renderAsync(code, { ...MERMAID_VALIDATION_OPTIONS })
    const svg = typeof rendered.svg === 'string' ? rendered.svg.trim() : ''
    if (
      !svg.startsWith('<svg') ||
      !svg.endsWith('</svg>') ||
      !(typeof rendered.width === 'number' && rendered.width > 0) ||
      !(typeof rendered.height === 'number' && rendered.height > 0)
    ) {
      violations.push({
        code: 'MERMAID_COMPILE_ERROR',
        field,
        line: lineOffset,
        message: `Mermaid compiler produced invalid or zero-size SVG in ${field}`,
        hint: 'Check diagram syntax and ensure at least one node/edge is defined.',
      })
    }
  } catch (error) {
    if (error instanceof PeleError) {
      const diagLine = typeof error.line === 'number' && error.line > 0 ? error.line : 0
      const absLine = diagLine > 0 ? lineOffset + diagLine - 1 : lineOffset
      const sourceLine = diagLine > 0 ? (lines[diagLine - 1] ?? '').trim().slice(0, 120) : ''
      const snippetPart = sourceLine ? ` ("${sourceLine}")` : ''
      const firstErrLine =
        error.message
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean) ?? error.code
      violations.push({
        code: 'MERMAID_COMPILE_ERROR',
        field,
        line: absLine,
        message: `Mermaid compile failed in ${field} at line ${absLine}${snippetPart}: [${error.code}] ${firstErrLine}`,
        hint:
          error.code === 'unsupported-diagram'
            ? 'Start the diagram with a supported Mermaid header such as flowchart TB, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, or xychart-beta.'
            : 'Quote node labels containing parentheses, brackets, colons, or slashes as Node["Label (detail)"], avoid HTML tags, and verify edge syntax.',
      })
    } else {
      const detail = error instanceof Error ? error.message : String(error)
      violations.push({
        code: 'MERMAID_COMPILE_ERROR',
        field,
        line: lineOffset,
        message: `Mermaid compile failed in ${field}: ${detail}`,
        hint: 'Verify Mermaid syntax and quote labels containing special characters.',
      })
    }
  }

  return violations
}

/**
 * Extracts every top-level ```mermaid / ~~~mermaid block from a Markdown document
 * (ignoring nested examples inside wider fences) and compiles each with `pele/lazy`.
 */
export async function validateMarkdownMermaidBlocks(
  markdown: string,
  options?: { readonly field?: string },
): Promise<readonly DeliverableComplianceViolation[]> {
  const field = options?.field ?? 'content'
  if (typeof markdown !== 'string' || markdown.length === 0) return []
  const blocks = extractMarkdownMermaidBlocks(markdown)
  if (blocks.length === 0) return []

  const violations: DeliverableComplianceViolation[] = []
  for (const block of blocks) {
    const blockViolations = await validateMermaidSource(block.code, {
      field,
      lineOffset: block.codeStartLine,
    })
    violations.push(...blockViolations)
  }
  return violations
}

export interface ValidateDeliverableComplianceInput {
  readonly artifactKind: WorkArtifactKind
  readonly title?: string
  readonly summary?: string
  readonly content?: string
  readonly path?: string
  readonly sourceRef?: string
  readonly l2?: unknown
  readonly sizingTier?: WorkSizingTier | null
  readonly stage?: WorkStatus | null
  /** When `true`, enforces a structured `spec_brief` envelope even if `l2` is omitted. */
  readonly requireSpecEnvelope?: boolean
  /** Resolved host `$METIS_HOME` root for detecting accidental host absolute path leaks. */
  readonly metisHome?: string | null
}

export interface DeliverableComplianceResult {
  readonly ok: boolean
  readonly violations: readonly DeliverableComplianceViolation[]
  readonly message: string
  readonly hint: string
}

export function formatComplianceErrorReport(
  violations: readonly DeliverableComplianceViolation[],
): { readonly message: string; readonly hint: string } {
  if (violations.length === 0) {
    return { message: '', hint: '' }
  }
  const summaryLines = violations
    .slice(0, 8)
    .map((v, idx) => `${idx + 1}. [${v.code}] ${v.message}`)
  const extra =
    violations.length > 8 ? `\n...and ${violations.length - 8} more compliance issue(s).` : ''
  const hints: string[] = []
  for (const v of violations) {
    if (v.hint && !hints.includes(v.hint)) {
      hints.push(v.hint)
      if (hints.length >= 4) break
    }
  }
  return {
    message: `Deliverable compliance check failed (${violations.length} issue${violations.length === 1 ? '' : 's'} — nothing was persisted):\n${summaryLines.join('\n')}${extra}`,
    hint:
      hints.join(' ') ||
      'Fix the reported compliance issues and re-submit work_signal(op="report_artifact") in this turn.',
  }
}

/**
 * `T=0` Deliverable-as-Compilation compliance engine executed synchronously BEFORE
 * persisting any artifact to Work CAS or `MetisFileArtifactStore`:
 * 1. Path & virtual URI boundary check (`.metis/**`, malformed `metis://`, host `$METIS_HOME` leak)
 * 2. Write-side strict L2 envelope & Conventional Commit schema validation
 * 3. Markdown renderability validation (unclosed code fences, GFM table column mismatch, protocol leaks)
 * 4. Real `pele/lazy` Mermaid SVG compilation on both `l2.mermaidDiagram` and all `content` mermaid blocks
 */
export async function validateDeliverableCompliance(
  input: ValidateDeliverableComplianceInput,
): Promise<DeliverableComplianceResult> {
  const violations: DeliverableComplianceViolation[] = []

  // 1. Path, virtual URI, and host $METIS_HOME path leak checks
  if (typeof input.path === 'string' && input.path.trim().length > 0) {
    const trimmedPath = input.path.trim()
    if (trimmedPath.startsWith('metis://')) {
      if (!parseMetisArtifactUri(trimmedPath)) {
        violations.push({
          code: 'INVALID_METIS_URI',
          field: 'path',
          message: `Malformed metis:// URI in path: "${trimmedPath}"`,
          hint: 'Use a valid logical slot (e.g. "specs/<slug>.md") or canonical URI ("metis://session/artifacts/<slot>" / "metis://work/<workId>/artifact/<artifactId>").',
        })
      }
    } else if (isForbiddenWorkspaceMetisPath(trimmedPath)) {
      violations.push({
        code: 'FORBIDDEN_METIS_PATH',
        field: 'path',
        message: `Forbidden workspace .metis path: "${trimmedPath}"`,
        hint: 'Never write .metis/** into the workspace; pass inline "content" with a logical slot path such as "specs/<slug>.md" so Metis persists it under METIS_HOME.',
      })
    }
    if (containsHostPathLeak(trimmedPath, input.metisHome)) {
      violations.push({
        code: 'HOST_PATH_LEAK',
        field: 'path',
        message: 'Host METIS_HOME filesystem path must not appear in artifact path',
        hint: 'Use a logical relative slot such as "specs/<slug>.md" or a metis:// virtual URI.',
      })
    }
  }

  if (typeof input.sourceRef === 'string' && input.sourceRef.trim().length > 0) {
    const trimmedRef = input.sourceRef.trim()
    if (trimmedRef.startsWith('metis://') && !parseMetisArtifactUri(trimmedRef)) {
      violations.push({
        code: 'INVALID_METIS_URI',
        field: 'sourceRef',
        message: `Malformed metis:// URI in sourceRef: "${trimmedRef}"`,
        hint: 'Use canonical metis://work/<workId>/artifact/<artifactId> or metis://session/artifacts/<logicalSlot>.',
      })
    }
    if (containsHostPathLeak(trimmedRef, input.metisHome)) {
      violations.push({
        code: 'HOST_PATH_LEAK',
        field: 'sourceRef',
        message: 'Host METIS_HOME filesystem path must not appear in sourceRef',
        hint: 'Use metis:// virtual URIs instead of host filesystem paths.',
      })
    }
  }

  if (typeof input.content === 'string' && containsHostPathLeak(input.content, input.metisHome)) {
    violations.push({
      code: 'HOST_PATH_LEAK',
      field: 'content',
      message: 'Artifact content leaks the host METIS_HOME absolute filesystem path',
      hint: 'Refer to managed storage abstractly as "$METIS_HOME" or via metis:// virtual URIs rather than embedding host filesystem paths.',
    })
  }

  // 2. Write-side strict L2 envelope validation
  violations.push(
    ...validateWorkArtifactL2EnvelopeStrict(input.l2, {
      artifactKind: input.artifactKind,
      sizingTier: input.sizingTier,
      stage: input.stage,
      requireSpecEnvelope: input.requireSpecEnvelope,
    }),
  )

  // 3. Markdown renderability checks on inline/resolved content
  if (typeof input.content === 'string' && input.content.length > 0) {
    violations.push(...validateMarkdownRenderability(input.content, { field: 'content' }))
  }

  // 4. Real `pele/lazy` Mermaid compilation on both l2.mermaidDiagram and content ```mermaid blocks
  if (
    typeof input.l2 === 'object' &&
    input.l2 !== null &&
    !Array.isArray(input.l2) &&
    typeof (input.l2 as Record<string, unknown>).mermaidDiagram === 'string'
  ) {
    const diagram = (input.l2 as Record<string, unknown>).mermaidDiagram as string
    if (diagram.trim().length > 0) {
      violations.push(
        ...(await validateMermaidSource(diagram, {
          field: 'l2.mermaidDiagram',
          lineOffset: 1,
        })),
      )
    }
  }

  if (typeof input.content === 'string' && input.content.length > 0) {
    violations.push(...(await validateMarkdownMermaidBlocks(input.content, { field: 'content' })))
  }

  const report = formatComplianceErrorReport(violations)
  return {
    ok: violations.length === 0,
    violations,
    message: report.message,
    hint: report.hint,
  }
}
