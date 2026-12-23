/**
 * Code-aware Markdown preprocessing utilities for Metis Desktop:
 *
 * 1. `normalizeLatexDelimiters`: converts LaTeX `\[...\]` -> display `$$...$$`,
 *    `\(...\)` -> inline `$...$`, expands standalone single-line `$$...$$` to
 *    multi-line display blocks (so `remark-math@6` renders `<span class="katex-display">`),
 *    and guards non-math single-`$` currency/variable prose against accidental
 *    math pairing — strictly preserving fenced code blocks, inline code spans,
 *    URLs, and existing display math blocks untouched in linear O(N) time.
 * 2. `completeStreamingMarkdown`: conservatively closes an unclosed trailing
 *    `**` bold span in the final active paragraph during streaming so raw `**`
 *    doesn't flash before the closing delimiter arrives.
 * 3. `stripInlineMarkdown`: strips inline Markdown/LaTeX syntax for plain-text
 *    previews (such as collapsed reasoning summaries).
 */

const FENCE_OPEN_RE = /^((?: {0,3}> ?)* {0,3})(`{3,}|~{3,})(.*)$/;
const DISPLAY_MATH_FENCE_RE = /^((?: {0,3}> ?)* {0,3})\$\$[ \t]*$/;
const SINGLE_LINE_DISPLAY_MATH_RE =
  /^((?: {0,3}> ?)* {0,3})\$\$(.+?)\$\$[ \t]*$/;
const BLOCKQUOTE_PREFIX_RE = /^((?: {0,3}> ?)*)(.*)$/;
const LIST_ITEM_MARKER_RE = /^( *)([-+*]|\d+[.)])( +)/;
const CJK_CHAR_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const CURRENCY_LEADING_NUMBER_RE = /^\d+(?:,\d{3})*(?:\.\d+)?/;
const CJK_TRAILING_PUNCT_RE = /[，。；：、！？（）【】《》“”‘’]$/;
const MATH_OPERATOR_OR_CMD_RE = /[\\=+\-*/^_<>|()[\]{}]/;
const ATX_HEADING_LINE_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const LIST_START_LINE_RE = /^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/;
const THEMATIC_BREAK_LINE_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

interface OpenCodeFence {
  readonly char: "`" | "~";
  readonly length: number;
  readonly bqDepth: number;
}

interface TextSegment {
  readonly kind: "verbatim" | "prose";
  readonly text: string;
}

interface BacktickRun {
  readonly start: number;
  readonly length: number;
  readonly paragraphId: number;
}

function countBlockquoteMarkers(prefix: string): number {
  let count = 0;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix.charCodeAt(i) === 0x3e) count += 1;
  }
  return count;
}

function stripLeadingBlockquotePrefix(line: string, maxDepth: number): string {
  let pos = 0;
  let stripped = 0;
  while (stripped < maxDepth && pos < line.length) {
    let spaces = 0;
    while (spaces < 3 && pos + spaces < line.length && line[pos + spaces] === " ") {
      spaces += 1;
    }
    if (pos + spaces < line.length && line[pos + spaces] === ">") {
      pos += spaces + 1;
      if (pos < line.length && line[pos] === " ") {
        pos += 1;
      }
      stripped += 1;
    } else {
      break;
    }
  }
  return line.slice(pos);
}

function matchCodeFenceOpen(lineNoCr: string): OpenCodeFence | null {
  const m = FENCE_OPEN_RE.exec(lineNoCr);
  if (!m) return null;
  const prefix = m[1] ?? "";
  const marker = m[2]!;
  const info = m[3] ?? "";
  const char = marker[0] as "`" | "~";
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return null;
  return {
    char,
    length: marker.length,
    bqDepth: countBlockquoteMarkers(prefix),
  };
}

function isCodeFenceClose(lineNoCr: string, fence: OpenCodeFence): boolean {
  const afterBq = stripLeadingBlockquotePrefix(lineNoCr, fence.bqDepth);
  const trimmedLeading = afterBq.replace(/^ {0,3}/, "");
  if (!trimmedLeading.startsWith(fence.char)) return false;
  let run = 0;
  while (run < trimmedLeading.length && trimmedLeading[run] === fence.char) {
    run += 1;
  }
  if (run < fence.length) return false;
  return trimmedLeading.slice(run).trim().length === 0;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isWhitespaceChar(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function countPrecedingBackslashes(str: string, index: number): number {
  let count = 0;
  let p = index - 1;
  while (p >= 0 && str.charCodeAt(p) === 0x5c) {
    count += 1;
    p -= 1;
  }
  return count;
}

/**
 * Split Markdown into verbatim regions (fenced code blocks, multi-line `$$`
 * display math blocks, and expanded standalone single-line `$$...$$` blocks)
 * versus prose regions eligible for inline delimiter normalization.
 */
function splitFenceAndDisplayMathSegments(markdown: string): TextSegment[] {
  const rawLines = markdown.split("\n");
  const segments: TextSegment[] = [];
  let bufKind: "verbatim" | "prose" | null = null;
  let bufLines: string[] = [];

  const pushLine = (kind: "verbatim" | "prose", line: string) => {
    if (bufKind !== null && bufKind !== kind) {
      segments.push({ kind: bufKind, text: bufLines.join("\n") });
      bufLines = [];
    }
    bufKind = kind;
    bufLines.push(line);
  };

  let activeCodeFence: OpenCodeFence | null = null;
  let activeMathFenceBqDepth: number | null = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    const hasCr = rawLine.endsWith("\r");
    const lineNoCr = hasCr ? rawLine.slice(0, -1) : rawLine;
    const cr = hasCr ? "\r" : "";

    if (activeCodeFence !== null) {
      pushLine("verbatim", rawLine);
      if (isCodeFenceClose(lineNoCr, activeCodeFence)) {
        activeCodeFence = null;
      }
      continue;
    }

    if (activeMathFenceBqDepth !== null) {
      pushLine("verbatim", rawLine);
      const mathClose = DISPLAY_MATH_FENCE_RE.exec(lineNoCr);
      if (
        mathClose &&
        countBlockquoteMarkers(mathClose[1] ?? "") <= activeMathFenceBqDepth
      ) {
        activeMathFenceBqDepth = null;
      }
      continue;
    }

    const openedFence = matchCodeFenceOpen(lineNoCr);
    if (openedFence !== null) {
      activeCodeFence = openedFence;
      pushLine("verbatim", rawLine);
      continue;
    }

    const openedMath = DISPLAY_MATH_FENCE_RE.exec(lineNoCr);
    if (openedMath !== null) {
      activeMathFenceBqDepth = countBlockquoteMarkers(openedMath[1] ?? "");
      pushLine("verbatim", rawLine);
      continue;
    }

    // Standalone single-line `$$expr$$` -> multi-line `$$\nexpr\n$$` so
    // remark-math@6 parses it as display math (`katex-display`) rather than inline.
    const singleLineDisplay = SINGLE_LINE_DISPLAY_MATH_RE.exec(lineNoCr);
    if (singleLineDisplay !== null) {
      const prefix = singleLineDisplay[1] ?? "";
      const body = singleLineDisplay[2] ?? "";
      if (!body.includes("$$") && body.trim().length > 0) {
        pushLine(
          "verbatim",
          `${prefix}$$${cr}\n${prefix}${body.trim()}${cr}\n${prefix}$$${cr}`,
        );
        continue;
      }
    }

    pushLine("prose", rawLine);
  }

  if (bufKind !== null) {
    segments.push({ kind: bufKind, text: bufLines.join("\n") });
  }
  return segments;
}

/**
 * Pre-index unescaped backtick runs in a prose segment so inline code span
 * lookup runs in strict O(N) time even on pathological inputs.
 */
interface BacktickIndex {
  readonly byStart: Map<number, { readonly length: number; readonly closeEnd: number | null }>;
}

function buildBacktickIndex(text: string): BacktickIndex {
  const byStart = new Map<
    number,
    { readonly length: number; readonly closeEnd: number | null }
  >();
  if (!text.includes("`")) {
    return { byStart };
  }

  const runs: BacktickRun[] = [];
  const len = text.length;
  let paragraphId = 0;
  let i = 0;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0a) {
      // Detect blank line (paragraph boundary)
      let j = i + 1;
      while (j < len && (text.charCodeAt(j) === 0x20 || text.charCodeAt(j) === 0x09 || text.charCodeAt(j) === 0x0d)) {
        j += 1;
      }
      if (j < len && text.charCodeAt(j) === 0x0a) {
        paragraphId += 1;
      }
      i += 1;
      continue;
    }
    if (ch === 0x60) {
      let runEnd = i + 1;
      while (runEnd < len && text.charCodeAt(runEnd) === 0x60) {
        runEnd += 1;
      }
      runs.push({ start: i, length: runEnd - i, paragraphId });
      i = runEnd;
      continue;
    }
    i += 1;
  }

  // Group runs by (paragraphId, length) and resolve matching closing runs in O(R).
  const byLength = new Map<number, BacktickRun[]>();
  for (const run of runs) {
    let list = byLength.get(run.length);
    if (!list) {
      list = [];
      byLength.set(run.length, list);
    }
    list.push(run);
  }

  for (const list of byLength.values()) {
    for (let idx = 0; idx < list.length; idx += 1) {
      const open = list[idx]!;
      // An escaped single backtick (`\``) cannot open a code span, though
      // inside an open code span backslashes are literal so it CAN close one.
      if (countPrecedingBackslashes(text, open.start) % 2 === 1) {
        byStart.set(open.start, { length: open.length, closeEnd: null });
        continue;
      }
      const next = idx + 1 < list.length ? list[idx + 1] : undefined;
      if (next && next.paragraphId === open.paragraphId) {
        byStart.set(open.start, {
          length: open.length,
          closeEnd: next.start + next.length,
        });
      } else {
        byStart.set(open.start, { length: open.length, closeEnd: null });
      }
    }
  }

  return { byStart };
}

/**
 * Scan a Markdown link destination `](...)` starting at the `]` index.
 * Returns the index immediately past the closing `)`, or `-1` if unclosed.
 */
function scanLinkDestinationEnd(text: string, bracketIdx: number): number {
  const len = text.length;
  if (
    bracketIdx + 1 >= len ||
    text.charCodeAt(bracketIdx) !== 0x5d ||
    text.charCodeAt(bracketIdx + 1) !== 0x28
  ) {
    return -1;
  }
  let depth = 1;
  let i = bracketIdx + 2;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c) {
      i += 2;
      continue;
    }
    if (ch === 0x0a) {
      // Stop on blank line
      let j = i + 1;
      while (j < len && (text.charCodeAt(j) === 0x20 || text.charCodeAt(j) === 0x09 || text.charCodeAt(j) === 0x0d)) {
        j += 1;
      }
      if (j < len && text.charCodeAt(j) === 0x0a) {
        return -1;
      }
    }
    if (ch === 0x28) {
      depth += 1;
    } else if (ch === 0x29) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

function scanBareUrlEnd(text: string, start: number): number {
  const slice = text.slice(start, start + 8).toLowerCase();
  if (!slice.startsWith("http://") && !slice.startsWith("https://")) {
    return -1;
  }
  const len = text.length;
  let i = start + (slice.startsWith("https://") ? 8 : 7);
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (
      isWhitespaceChar(ch) ||
      ch === 0x3c || // <
      ch === 0x3e || // >
      ch === 0x29 || // )
      ch === 0x5d // ]
    ) {
      break;
    }
    i += 1;
  }
  return i;
}

function findNextParagraphBreak(text: string, from: number): number {
  const len = text.length;
  let i = from;
  while (i < len) {
    const nl = text.indexOf("\n", i);
    if (nl === -1) return len;
    let j = nl + 1;
    while (
      j < len &&
      (text.charCodeAt(j) === 0x20 ||
        text.charCodeAt(j) === 0x09 ||
        text.charCodeAt(j) === 0x0d)
    ) {
      j += 1;
    }
    if (j < len && text.charCodeAt(j) === 0x0a) {
      return nl;
    }
    i = nl + 1;
  }
  return len;
}

function findUnescapedSequenceOutsideCode(
  text: string,
  seq: string,
  from: number,
  limit: number,
  backticks: BacktickIndex,
): number {
  const firstCode = seq.charCodeAt(0);
  const seqLen = seq.length;
  let pos = from;

  while (pos < limit) {
    const ch = text.charCodeAt(pos);

    if (ch === 0x60) {
      const info = backticks.byStart.get(pos);
      if (info) {
        pos = info.closeEnd ?? pos + info.length;
        continue;
      }
    }

    if (
      ch === firstCode &&
      pos + seqLen <= limit &&
      text.startsWith(seq, pos) &&
      countPrecedingBackslashes(text, pos) % 2 === 0
    ) {
      return pos;
    }

    pos += 1;
  }

  return -1;
}

/**
 * Pass 2a: Convert `\[...\]` -> `$$\n...\n$$` and `\(...\)` -> `$...$` inside
 * a prose segment while preserving inline code spans, URLs, and existing `$`
 * math spans.
 */
function convertSlashLatexDelimiters(text: string): string {
  if (!text.includes("\\[") && !text.includes("\\(")) {
    return text;
  }

  const len = text.length;
  const backticks = buildBacktickIndex(text);
  let out = "";
  let i = 0;
  let noDoubleDollarCloseBefore = -1;
  let noBracketCloseBefore = -1;
  let noParenCloseBefore = -1;

  while (i < len) {
    const ch = text.charCodeAt(i);

    // 1. Inline code span
    if (ch === 0x60) {
      const info = backticks.byStart.get(i);
      if (info) {
        const end = info.closeEnd ?? i + info.length;
        out += text.slice(i, end);
        i = end;
        continue;
      }
    }

    // 2. Markdown link destination `](...)`
    if (ch === 0x5d) {
      const linkEnd = scanLinkDestinationEnd(text, i);
      if (linkEnd !== -1) {
        out += text.slice(i, linkEnd);
        i = linkEnd;
        continue;
      }
    }

    // 3. Bare http(s) URL
    if (ch === 0x68 || ch === 0x48) {
      const urlEnd = scanBareUrlEnd(text, i);
      if (urlEnd !== -1) {
        out += text.slice(i, urlEnd);
        i = urlEnd;
        continue;
      }
    }

    // 4. Existing inline `$$...$$` span
    if (ch === 0x24 && i + 1 < len && text.charCodeAt(i + 1) === 0x24) {
      if (i >= noDoubleDollarCloseBefore) {
        const paraEnd = findNextParagraphBreak(text, i + 2);
        const closeIdx = findUnescapedSequenceOutsideCode(
          text,
          "$$",
          i + 2,
          paraEnd,
          backticks,
        );
        if (closeIdx !== -1) {
          out += text.slice(i, closeIdx + 2);
          i = closeIdx + 2;
          continue;
        }
        noDoubleDollarCloseBefore = paraEnd;
      }
      out += "$$";
      i += 2;
      continue;
    }

    // 5. Backslash sequences: `\\`, `\[`, `\(`, or escaped char `\x`
    if (ch === 0x5c && i + 1 < len) {
      const next = text.charCodeAt(i + 1);

      // `\[ ... \]` -> display math block (never crosses a blank-line paragraph break)
      if (next === 0x5b && i >= noBracketCloseBefore) {
        const paraEnd = findNextParagraphBreak(text, i + 2);
        const closeIdx = findUnescapedSequenceOutsideCode(
          text,
          "\\]",
          i + 2,
          paraEnd,
          backticks,
        );
        if (closeIdx === -1) {
          noBracketCloseBefore = paraEnd;
        } else {
          const rawInner = text.slice(i + 2, closeIdx);
          if (rawInner.trim().length > 0) {
            const lineStart = text.lastIndexOf("\n", i - 1) + 1;
            const beforeOnLine = text.slice(lineStart, i);
            const bqMatch = BLOCKQUOTE_PREFIX_RE.exec(beforeOnLine);
            const bqPrefix = bqMatch?.[1] ?? "";
            const afterBq = bqMatch?.[2] ?? "";

            let blockPrefix: string;
            let needLeadingNewline: boolean;
            if (afterBq.trim().length === 0) {
              blockPrefix = beforeOnLine;
              needLeadingNewline = false;
            } else {
              const listMatch = LIST_ITEM_MARKER_RE.exec(afterBq);
              const contIndent = listMatch
                ? " ".repeat(
                    listMatch[1]!.length +
                      listMatch[2]!.length +
                      listMatch[3]!.length,
                  )
                : (afterBq.match(/^ */)?.[0] ?? "");
              blockPrefix = bqPrefix + contIndent;
              needLeadingNewline = true;
            }

            let formattedInner: string;
            if (rawInner.includes("\n")) {
              formattedInner = rawInner
                .replace(/^[ \t]*\r?\n/, "")
                .replace(/\r?\n(?: {0,3}> ?)*[ \t]*$/, "");
              if (blockPrefix.length > 0) {
                formattedInner = formattedInner
                  .split("\n")
                  .map((line) => {
                    if (
                      bqPrefix.length > 0 &&
                      countBlockquoteMarkers(line) >=
                        countBlockquoteMarkers(bqPrefix)
                    ) {
                      return line;
                    }
                    if (line.startsWith(blockPrefix)) return line;
                    return `${blockPrefix}${line.trimStart()}`;
                  })
                  .join("\n");
              }
            } else {
              formattedInner = `${blockPrefix}${rawInner.trim()}`;
            }

            const openLine = needLeadingNewline
              ? `\n${blockPrefix}$$`
              : "$$";
            out += `${openLine}\n${formattedInner}\n${blockPrefix}$$`;

            // Check if non-whitespace text follows `\]` on the same line
            let afterPos = closeIdx + 2;
            const nextNl = text.indexOf("\n", afterPos);
            const lineEnd = nextNl === -1 ? len : nextNl;
            const remainderOnLine = text.slice(afterPos, lineEnd);
            if (remainderOnLine.trim().length > 0) {
              while (
                afterPos < lineEnd &&
                (text.charCodeAt(afterPos) === 0x20 ||
                  text.charCodeAt(afterPos) === 0x09)
              ) {
                afterPos += 1;
              }
              out += `\n${blockPrefix}`;
            }
            i = afterPos;
            continue;
          }
        }
      }

      // `\( ... \)` -> inline math `$...$`
      if (next === 0x28 && i >= noParenCloseBefore) {
        const paraEnd = findNextParagraphBreak(text, i + 2);
        const closeIdx = findUnescapedSequenceOutsideCode(
          text,
          "\\)",
          i + 2,
          paraEnd,
          backticks,
        );
        if (closeIdx === -1) {
          noParenCloseBefore = paraEnd;
        } else {
          const trimmedInner = text.slice(i + 2, closeIdx).trim();
          if (trimmedInner.length > 0) {
            out += `$${trimmedInner}$`;
            i = closeIdx + 2;
            continue;
          }
        }
      }

      // Any other escaped pair (`\\`, `\$`, `\[`, `\(`, etc.)
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }

    out += text[i]!;
    i += 1;
  }

  return out;
}

/**
 * Determine whether `[openIdx, closeIdx]` represents a legitimate Pandoc/LaTeX
 * inline `$...$` span versus currency or shell-variable prose (`$5 and $10`,
 * `$100-$200`, `约$50和$x+y$`, `$HOME and $PATH`).
 */
function isValidInlineDollarMath(
  text: string,
  openIdx: number,
  closeIdx: number,
): boolean {
  if (closeIdx <= openIdx + 1) return false;
  const content = text.slice(openIdx + 1, closeIdx);
  // Rule 1: No leading whitespace after opening `$`.
  if (isWhitespaceChar(content.charCodeAt(0))) return false;
  // Rule 2: No trailing whitespace before closing `$`.
  if (isWhitespaceChar(content.charCodeAt(content.length - 1))) return false;
  // Rule 3: Closing `$` cannot be immediately followed by an ASCII digit
  // (catches `$100-$200`, `$5 and $10`, `($5/$10)`, `约$50到$100`).
  if (
    closeIdx + 1 < text.length &&
    isAsciiDigit(text.charCodeAt(closeIdx + 1))
  ) {
    return false;
  }
  // Rule 4: Reject digit-leading currency fragment accidentally pairing with a
  // later real math span across CJK text/punctuation (`约$50和$x+y$`, `价格$50，$x$`),
  // while preserving legitimate numeric math (`$0.5$`, `$2x + 1$`, `$1 + 1 = 2$`, `$100\text{元}$`).
  if (CURRENCY_LEADING_NUMBER_RE.test(content)) {
    if (CJK_TRAILING_PUNCT_RE.test(content)) {
      return false;
    }
    if (CJK_CHAR_RE.test(content) && !MATH_OPERATOR_OR_CMD_RE.test(content)) {
      return false;
    }
  }
  return true;
}

interface SingleDollarToken {
  readonly index: number;
  readonly paragraphId: number;
}

/**
 * Pass 2b: Guard currency / shell-variable `$` characters in prose so
 * `remark-math@6` never pairs `$5 and $10` or `$100-$200` as math, while
 * keeping all legitimate `$x + y$`, `$2x + 1$`, `$1 + 1 = 2$`, `$0.5$` intact.
 * Runs in strict O(N) time by pre-collecting unescaped single-`$` positions.
 */
function guardCurrencyDollarsInProse(text: string): string {
  if (!text.includes("$")) return text;

  const len = text.length;
  const backticks = buildBacktickIndex(text);
  const tokens: SingleDollarToken[] = [];
  let paragraphId = 0;
  let i = 0;

  while (i < len) {
    const ch = text.charCodeAt(i);

    if (ch === 0x0a) {
      let j = i + 1;
      while (
        j < len &&
        (text.charCodeAt(j) === 0x20 ||
          text.charCodeAt(j) === 0x09 ||
          text.charCodeAt(j) === 0x0d)
      ) {
        j += 1;
      }
      if (j < len && text.charCodeAt(j) === 0x0a) {
        paragraphId += 1;
      }
      i += 1;
      continue;
    }

    if (ch === 0x60) {
      const info = backticks.byStart.get(i);
      if (info) {
        i = info.closeEnd ?? i + info.length;
        continue;
      }
    }

    if (ch === 0x5d) {
      const linkEnd = scanLinkDestinationEnd(text, i);
      if (linkEnd !== -1) {
        i = linkEnd;
        continue;
      }
    }

    if (ch === 0x68 || ch === 0x48) {
      const urlEnd = scanBareUrlEnd(text, i);
      if (urlEnd !== -1) {
        i = urlEnd;
        continue;
      }
    }

    if (ch === 0x5c && i + 1 < len) {
      i += 2;
      continue;
    }

    if (ch === 0x24) {
      // Skip `$$` (and any run of 2+ `$` chars); remark-math never pairs a
      // single `$` with `$$`.
      if (i + 1 < len && text.charCodeAt(i + 1) === 0x24) {
        let runEnd = i + 2;
        while (runEnd < len && text.charCodeAt(runEnd) === 0x24) {
          runEnd += 1;
        }
        // If this `$$` opens an inline `$$...$$` span in the same paragraph,
        // skip the entire span so inner `$` chars are untouched.
        if (runEnd - i === 2) {
          const paraEnd = findNextParagraphBreak(text, runEnd);
          const closeIdx = findUnescapedSequenceOutsideCode(
            text,
            "$$",
            runEnd,
            paraEnd,
            backticks,
          );
          if (closeIdx !== -1) {
            i = closeIdx + 2;
            continue;
          }
        }
        i = runEnd;
        continue;
      }

      tokens.push({ index: i, paragraphId });
      i += 1;
      continue;
    }

    i += 1;
  }

  if (tokens.length < 2) return text;

  const escapeIndices: number[] = [];
  let k = 0;
  while (k < tokens.length) {
    const curr = tokens[k]!;
    const next = k + 1 < tokens.length ? tokens[k + 1] : undefined;
    if (!next || next.paragraphId !== curr.paragraphId) {
      // Lone `$` left in this paragraph — remark-math will leave it literal.
      k += 1;
      continue;
    }
    if (isValidInlineDollarMath(text, curr.index, next.index)) {
      // Valid inline math span — consume both opening and closing `$`.
      k += 2;
    } else {
      // Currency or prose `$` — escape it so remark-math treats it literally,
      // and keep `next` available to pair with subsequent math spans.
      escapeIndices.push(curr.index);
      k += 1;
    }
  }

  if (escapeIndices.length === 0) return text;

  let out = "";
  let cursor = 0;
  for (const idx of escapeIndices) {
    out += text.slice(cursor, idx);
    out += "\\$";
    cursor = idx + 1;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * Normalize LaTeX delimiters (`\[...\]`, `\(...\)`, standalone `$$...$$`) and
 * guard currency `$` prose against accidental math parsing while leaving fenced
 * code blocks, inline code spans, and URLs completely untouched.
 */
export function normalizeLatexDelimiters(markdown: string): string {
  if (!markdown || (!markdown.includes("$") && !markdown.includes("\\"))) {
    return markdown;
  }

  // Step 1: Split fenced code blocks & display `$$` blocks, expanding standalone
  // single-line `$$expr$$` into multi-line display blocks.
  const firstPassSegments = splitFenceAndDisplayMathSegments(markdown);
  const afterSlash = firstPassSegments
    .map((seg) =>
      seg.kind === "verbatim" ? seg.text : convertSlashLatexDelimiters(seg.text),
    )
    .join("\n");

  if (!afterSlash.includes("$")) {
    return afterSlash;
  }

  // Step 2: Re-split so newly generated `$$\n...\n$$` blocks from `\[...\]` are
  // treated as verbatim display blocks during the single-`$` currency guard.
  const secondPassSegments = splitFenceAndDisplayMathSegments(afterSlash);
  return secondPassSegments
    .map((seg) =>
      seg.kind === "verbatim" ? seg.text : guardCurrencyDollarsInProse(seg.text),
    )
    .join("\n");
}

/**
 * Conservatively close an unclosed `**` bold delimiter in the final active
 * paragraph/line during streaming so rendered Markdown doesn't flash raw `**`.
 *
 * Strictly ignores fenced code blocks, display math blocks, inline code spans,
 * inline math spans, escaped `\*\*`, bullet lists (`* item`), `** ` with
 * leading space (e.g. `2 ** 8`), and bare trailing `**`.
 */
export function completeStreamingMarkdown(markdown: string): string {
  if (!markdown || !markdown.includes("**")) return markdown;

  const rawLines = markdown.split("\n");
  let activeCodeFence: OpenCodeFence | null = null;
  let activeMathFenceBqDepth: number | null = null;
  let activeBlockStartLine = 0;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const rawLine = rawLines[idx]!;
    const lineNoCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (activeCodeFence !== null) {
      if (isCodeFenceClose(lineNoCr, activeCodeFence)) {
        activeCodeFence = null;
        activeBlockStartLine = idx + 1;
      }
      continue;
    }

    if (activeMathFenceBqDepth !== null) {
      const mathClose = DISPLAY_MATH_FENCE_RE.exec(lineNoCr);
      if (
        mathClose &&
        countBlockquoteMarkers(mathClose[1] ?? "") <= activeMathFenceBqDepth
      ) {
        activeMathFenceBqDepth = null;
        activeBlockStartLine = idx + 1;
      }
      continue;
    }

    const openedFence = matchCodeFenceOpen(lineNoCr);
    if (openedFence !== null) {
      activeCodeFence = openedFence;
      continue;
    }

    const openedMath = DISPLAY_MATH_FENCE_RE.exec(lineNoCr);
    if (openedMath !== null) {
      activeMathFenceBqDepth = countBlockquoteMarkers(openedMath[1] ?? "");
      continue;
    }

    const strippedBq = lineNoCr.replace(/^(?: {0,3}> ?)+/, "");
    if (strippedBq.trim().length === 0) {
      activeBlockStartLine = idx + 1;
    } else if (
      ATX_HEADING_LINE_RE.test(strippedBq) ||
      LIST_START_LINE_RE.test(strippedBq) ||
      THEMATIC_BREAK_LINE_RE.test(strippedBq)
    ) {
      activeBlockStartLine = idx;
    }
  }

  // Never modify content when the stream is inside an unclosed code or math block.
  if (activeCodeFence !== null || activeMathFenceBqDepth !== null) {
    return markdown;
  }
  if (activeBlockStartLine >= rawLines.length) {
    return markdown;
  }

  const segment = rawLines.slice(activeBlockStartLine).join("\n");
  if (!segment.includes("**")) return markdown;

  const segLen = segment.length;
  const backticks = buildBacktickIndex(segment);
  let openBoldPos: number | null = null;
  let i = 0;

  while (i < segLen) {
    const ch = segment.charCodeAt(i);

    // Backslash escape: skip escaped pair (`\*`, `\\`, `` \` ``, etc.)
    if (ch === 0x5c && i + 1 < segLen) {
      i += 2;
      continue;
    }

    // Inline code span: skip closed spans; if unclosed, abort conservatively so
    // we never append `**` inside a half-streamed code span like `` `a ** b ``.
    if (ch === 0x60) {
      const info = backticks.byStart.get(i);
      if (info) {
        if (info.closeEnd === null) {
          return markdown;
        }
        i = info.closeEnd;
        continue;
      }
    }

    // Markdown link destination `](...)`: skip URL contents
    if (ch === 0x5d) {
      const linkEnd = scanLinkDestinationEnd(segment, i);
      if (linkEnd !== -1) {
        i = linkEnd;
        continue;
      }
    }

    // Skip closed inline math spans (`$$...$$` or valid `$...$`) so TeX like
    // `$f^{**}(x)$` never tricks the bold tracker.
    if (ch === 0x24) {
      if (i + 1 < segLen && segment.charCodeAt(i + 1) === 0x24) {
        const closeDouble = findUnescapedSequenceOutsideCode(
          segment,
          "$$",
          i + 2,
          segLen,
          backticks,
        );
        if (closeDouble !== -1) {
          i = closeDouble + 2;
          continue;
        }
        // Unclosed `$$` in active paragraph -> abort conservatively
        return markdown;
      }
      const closeSingle = findUnescapedSequenceOutsideCode(
        segment,
        "$",
        i + 1,
        segLen,
        backticks,
      );
      if (
        closeSingle !== -1 &&
        (closeSingle + 1 >= segLen || segment.charCodeAt(closeSingle + 1) !== 0x24) &&
        isValidInlineDollarMath(segment, i, closeSingle)
      ) {
        i = closeSingle + 1;
        continue;
      }
    }

    // Asterisk runs
    if (ch === 0x2a) {
      let runEnd = i + 1;
      while (runEnd < segLen && segment.charCodeAt(runEnd) === 0x2a) {
        runEnd += 1;
      }
      const runLen = runEnd - i;

      if (runLen === 2) {
        if (openBoldPos === null) {
          // Only open bold when followed by non-whitespace (avoids `2 ** 8` and trailing bare `**`)
          if (runEnd < segLen && !isWhitespaceChar(segment.charCodeAt(runEnd))) {
            openBoldPos = i;
          }
        } else {
          // Close bold when not preceded by whitespace
          if (i > 0 && !isWhitespaceChar(segment.charCodeAt(i - 1))) {
            openBoldPos = null;
          }
        }
      } else if (runLen === 3) {
        // Conservatively treat `***` closing an already-open `**` as closed,
        // without opening new synthetic bold spans for triple-star runs.
        if (
          openBoldPos !== null &&
          i > 0 &&
          !isWhitespaceChar(segment.charCodeAt(i - 1))
        ) {
          openBoldPos = null;
        }
      }

      i = runEnd;
      continue;
    }

    i += 1;
  }

  if (openBoldPos === null) return markdown;

  const afterOpen = segment.slice(openBoldPos + 2);
  const trimmedAfter = afterOpen.trimEnd();
  if (trimmedAfter.length === 0) return markdown;

  // Insert closing delimiter right before any trailing whitespace so streaming
  // word boundaries (`"这是 **重点 "`) don't produce invalid `"**重点 **"`!
  const trailingWhitespaceLen = afterOpen.length - trimmedAfter.length;
  const insertAt = markdown.length - trailingWhitespaceLen;

  // If the stream already emitted the first `*` of the closing `**` (e.g.
  // `"这是 **重点*"`), complete with a single `*` instead of producing `***`.
  const endsWithSingleUnescapedStar =
    trimmedAfter.endsWith("*") &&
    !trimmedAfter.endsWith("**") &&
    countPrecedingBackslashes(trimmedAfter, trimmedAfter.length - 1) % 2 === 0;
  const closing = endsWithSingleUnescapedStar ? "*" : "**";

  // Don't close if the only non-whitespace char after `**` was a bare `*`.
  if (endsWithSingleUnescapedStar && trimmedAfter.length <= 1) {
    return markdown;
  }

  return `${markdown.slice(0, insertAt)}${closing}${markdown.slice(insertAt)}`;
}

/**
 * Strip inline Markdown and LaTeX delimiter syntax so single-line plain-text
 * previews (e.g. collapsed reasoning summaries) read cleanly without raw `**`,
 * backticks, or link syntax.
 */
export function stripInlineMarkdown(text: string): string {
  if (!text) return "";

  return (
    text
      // Drop fenced code delimiter lines while preserving inner text
      .replace(/^ {0,3}(?:`{3,}|~{3,})[^\n]*$/gm, " ")
      // Strip leading blockquote / heading / list markers per line
      .replace(/^ {0,3}(?:> ?)+/gm, "")
      .replace(/^ {0,3}#{1,6}[ \t]+/gm, "")
      .replace(/^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/gm, "")
      // Images: ![alt](url) -> alt (non-backtracking linear pattern)
      .replace(/!\[([^[\]\n]*)\]\([^()\n]*\)/g, "$1")
      // Links: [label](url) -> label (non-backtracking linear pattern)
      .replace(/\[([^[\]\n]+)\]\([^()\n]*\)/g, "$1")
      // Inline code spans: `code` / ``code`` -> code
      .replace(/(`+)([^`]+?)\1/g, "$2")
      // LaTeX delimiters: \[...\] / \(...\) / $$...$$
      .replace(/\\\[([\s\S]*?)\\\]/g, "$1")
      .replace(/\\\(([\s\S]*?)\\\)/g, "$1")
      .replace(/\$\$([\s\S]*?)\$\$/g, "$1")
      // Paired bold / strikethrough (CJK-friendly: works regardless of adjacent scripts)
      .replace(/\*\*([\s\S]+?)\*\*/g, "$1")
      .replace(/~~([\s\S]+?)~~/g, "$1")
      .replace(/(^|[^\w_])__([^_]+?)__(?!\w)/g, "$1$2")
      // Paired italic (preserve snake_case identifiers like foo_bar_baz)
      .replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, "$1$2")
      .replace(/(^|[^\w_])_([^_\n]+?)_(?!\w)/g, "$1$2")
      // Unclosed streaming bold prefix like `**正在思考` or `先看**正在思考` (not spaced `2 ** 8`)
      .replace(
        /(^|[\s(（[【「“‘\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])\*\*(?=\S)/g,
        "$1",
      )
      // Unescape common Markdown backslash escapes
      .replace(/\\([\\`*_{}[\]()#+\-.!>~|$])/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
  );
}
