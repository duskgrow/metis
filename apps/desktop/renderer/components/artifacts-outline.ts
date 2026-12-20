/**
 * Pure Markdown heading-section parser & TOC extractor for ArtifactsPane.
 *
 * Respects CommonMark fenced code blocks (``` / ~~~, 3+ fence chars, up to 3
 * leading spaces) so `#` comments inside code samples never split sections or
 * pollute the table of contents.
 */

export type MarkdownHeadingLevel = 1 | 2 | 3 | 4;

export interface MarkdownSection {
  readonly id: string;
  readonly level: MarkdownHeadingLevel;
  /** Clean plain-text heading label for TOC entries and accessible labels. */
  readonly title: string;
  /** Original heading inline text (may contain inline code / emphasis). */
  readonly rawTitle: string;
  /** 1-based source line number of the heading. */
  readonly line: number;
  /** Markdown body belonging directly to this heading (before child headings). */
  readonly bodyMarkdown: string;
  /** Nested child heading sections (higher heading level number). */
  readonly children: readonly MarkdownSection[];
}

export interface MarkdownTocEntry {
  readonly id: string;
  readonly level: MarkdownHeadingLevel;
  readonly title: string;
  readonly line: number;
}

export interface ParsedMarkdownDocument {
  /** Markdown content appearing before the first H1–H4 heading. */
  readonly preambleMarkdown: string;
  /** Ordered top-level heading sections (each with nested children). */
  readonly sections: readonly MarkdownSection[];
  /** Flat table-of-contents entries in exact document order. */
  readonly toc: readonly MarkdownTocEntry[];
}

interface MutableMarkdownSection {
  readonly id: string;
  readonly level: MarkdownHeadingLevel;
  readonly title: string;
  readonly rawTitle: string;
  readonly line: number;
  readonly bodyLines: string[];
  readonly children: MutableMarkdownSection[];
}

interface OpenFence {
  readonly char: "`" | "~";
  readonly length: number;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^ {0,3}(#{1,4})(?:[ \t]+(.*?))?[ \t]*$/;
const TRAILING_HASHES_RE = /[ \t]+#+[ \t]*$/;

function matchFenceOpen(line: string): OpenFence | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const marker = m[1]!;
  const info = m[2] ?? "";
  const char = marker[0] as "`" | "~";
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClose(line: string, fence: OpenFence): boolean {
  const trimmedLeading = line.replace(/^ {0,3}/, "");
  if (!trimmedLeading.startsWith(fence.char)) return false;
  let run = 0;
  while (run < trimmedLeading.length && trimmedLeading[run] === fence.char) {
    run += 1;
  }
  if (run < fence.length) return false;
  return trimmedLeading.slice(run).trim().length === 0;
}

/**
 * Strip common inline Markdown syntax so TOC items and aria labels read cleanly.
 */
export function stripInlineMarkdown(raw: string): string {
  return (
    raw
      // Images: ![alt](url) -> alt
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      // Links: [label](url) -> label
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      // Inline code: `code` -> code
      .replace(/`+([^`]+?)`+/g, "$1")
      // Bold / italic / strikethrough wrappers
      .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
      .replace(/(^|[^\w*])\*([^*]+)\*(?!\*)/g, "$1$2")
      .replace(/(^|[^\w_])_([^_]+)_(?!_)/g, "$1$2")
      // Escaped markdown punctuation
      .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * Generate a stable, CJK-friendly slug from a heading title.
 */
export function slugifyHeading(title: string): string {
  const normalized = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, " ")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return normalized || "section";
}

function allocateUniqueSlug(baseSlug: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseSlug)) {
    usedIds.add(baseSlug);
    return baseSlug;
  }
  let suffix = 2;
  while (usedIds.has(`${baseSlug}-${suffix}`)) {
    suffix += 1;
  }
  const unique = `${baseSlug}-${suffix}`;
  usedIds.add(unique);
  return unique;
}

function trimEdgeBlankLines(lines: readonly string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") {
    start += 1;
  }
  while (end > start && lines[end - 1]!.trim() === "") {
    end -= 1;
  }
  if (start >= end) return "";
  return lines.slice(start, end).join("\n");
}

function freezeSection(section: MutableMarkdownSection): MarkdownSection {
  return {
    id: section.id,
    level: section.level,
    title: section.title,
    rawTitle: section.rawTitle,
    line: section.line,
    bodyMarkdown: trimEdgeBlankLines(section.bodyLines),
    children: section.children.map(freezeSection),
  };
}

/**
 * Parse a Markdown document into an optional preamble, nested H1–H4 heading
 * sections, and an ordered flat TOC list.
 */
export function parseMarkdownOutline(markdown: string): ParsedMarkdownDocument {
  if (!markdown || !markdown.trim()) {
    return {
      preambleMarkdown: "",
      sections: [],
      toc: [],
    };
  }

  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const preambleLines: string[] = [];
  const rootSections: MutableMarkdownSection[] = [];
  const stack: MutableMarkdownSection[] = [];
  const toc: MarkdownTocEntry[] = [];
  const usedIds = new Set<string>();

  let currentSection: MutableMarkdownSection | null = null;
  let activeFence: OpenFence | null = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;

    if (activeFence !== null) {
      if (currentSection) {
        currentSection.bodyLines.push(line);
      } else {
        preambleLines.push(line);
      }
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const openedFence = matchFenceOpen(line);
    if (openedFence !== null) {
      activeFence = openedFence;
      if (currentSection) {
        currentSection.bodyLines.push(line);
      } else {
        preambleLines.push(line);
      }
      continue;
    }

    const headingMatch = ATX_HEADING_RE.exec(line);
    if (headingMatch) {
      const hashes = headingMatch[1]!;
      const rawContent = (headingMatch[2] ?? "")
        .replace(TRAILING_HASHES_RE, "")
        .trim();

      // Treat bare `#` with nothing after as a heading only if there is text,
      // otherwise keep it in body so stray `#` lines don't create blank TOC rows.
      if (rawContent.length > 0) {
        const level = hashes.length as MarkdownHeadingLevel;
        const cleanTitle = stripInlineMarkdown(rawContent) || rawContent;
        const id = allocateUniqueSlug(slugifyHeading(cleanTitle), usedIds);
        const section: MutableMarkdownSection = {
          id,
          level,
          title: cleanTitle,
          rawTitle: rawContent,
          line: idx + 1,
          bodyLines: [],
          children: [],
        };

        while (
          stack.length > 0 &&
          stack[stack.length - 1]!.level >= section.level
        ) {
          stack.pop();
        }
        if (stack.length > 0) {
          stack[stack.length - 1]!.children.push(section);
        } else {
          rootSections.push(section);
        }
        stack.push(section);
        currentSection = section;
        toc.push({
          id: section.id,
          level: section.level,
          title: section.title,
          line: section.line,
        });
        continue;
      }
    }

    if (currentSection) {
      currentSection.bodyLines.push(line);
    } else {
      preambleLines.push(line);
    }
  }

  return {
    preambleMarkdown: trimEdgeBlankLines(preambleLines),
    sections: rootSections.map(freezeSection),
    toc,
  };
}

/**
 * Collect every section id in document order (useful for Collapse All).
 */
export function collectAllSectionIds(
  sections: readonly MarkdownSection[],
): string[] {
  const out: string[] = [];
  const visit = (nodes: readonly MarkdownSection[]) => {
    for (const node of nodes) {
      out.push(node.id);
      if (node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(sections);
  return out;
}

/**
 * Return the ancestor section ids (from root down to the target's parent) plus
 * the target id itself, so navigating to a nested heading via TOC can auto-expand
 * any collapsed ancestor sections.
 */
export function findSectionPathIds(
  sections: readonly MarkdownSection[],
  targetId: string,
): string[] {
  const path: string[] = [];
  const dfs = (nodes: readonly MarkdownSection[]): boolean => {
    for (const node of nodes) {
      path.push(node.id);
      if (node.id === targetId) return true;
      if (node.children.length > 0 && dfs(node.children)) return true;
      path.pop();
    }
    return false;
  };
  return dfs(sections) ? path : [];
}
