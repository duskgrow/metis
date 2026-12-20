/**
 * Safe zero-dependency ANSI SGR & terminal control-sequence parser.
 *
 * Converts raw terminal output (including 16-color, 256-color, 24-bit TrueColor,
 * text attributes, and `\r` progress-bar overwrites) into immutable structured
 * spans suitable for direct React rendering without `dangerouslySetInnerHTML`.
 */

export interface AnsiSpan {
  readonly text: string;
  readonly fg?: string;
  readonly bg?: string;
  readonly bold?: boolean;
  readonly dim?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
}

export type AnsiLine = readonly AnsiSpan[];

interface MutableAnsiStyle {
  fg: string | undefined;
  bg: string | undefined;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
}

const STANDARD_ANSI_COLORS: readonly string[] = [
  "var(--metis-ansi-black)",
  "var(--metis-ansi-red)",
  "var(--metis-ansi-green)",
  "var(--metis-ansi-yellow)",
  "var(--metis-ansi-blue)",
  "var(--metis-ansi-magenta)",
  "var(--metis-ansi-cyan)",
  "var(--metis-ansi-white)",
  "var(--metis-ansi-bright-black)",
  "var(--metis-ansi-bright-red)",
  "var(--metis-ansi-bright-green)",
  "var(--metis-ansi-bright-yellow)",
  "var(--metis-ansi-bright-blue)",
  "var(--metis-ansi-bright-magenta)",
  "var(--metis-ansi-bright-cyan)",
  "var(--metis-ansi-bright-white)",
];

const ANSI_256_CUBE_LEVELS: readonly number[] = [0, 95, 135, 175, 215, 255];
export const MAX_ANSI_INPUT_CHARS = 256 * 1024;
const MAX_SGR_PARAM_CHARS = 512;
const MAX_SGR_TOKENS = 64;

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const rounded = Math.trunc(n);
  if (rounded < 0) return 0;
  if (rounded > 255) return 255;
  return rounded;
}

function ansi256ToCss(code: number): string | undefined {
  if (!Number.isFinite(code)) return undefined;
  const idx = Math.trunc(code);
  if (idx < 0 || idx > 255) return undefined;
  if (idx < 16) return STANDARD_ANSI_COLORS[idx];
  if (idx < 232) {
    const offset = idx - 16;
    const r = ANSI_256_CUBE_LEVELS[Math.floor(offset / 36)] ?? 0;
    const g = ANSI_256_CUBE_LEVELS[Math.floor((offset % 36) / 6)] ?? 0;
    const b = ANSI_256_CUBE_LEVELS[offset % 6] ?? 0;
    return `rgb(${r}, ${g}, ${b})`;
  }
  const gray = 8 + (idx - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

function trueColorToCss(r: number, g: number, b: number): string {
  return `rgb(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)})`;
}

function parseOptionalInt(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resetStyle(style: MutableAnsiStyle): void {
  style.fg = undefined;
  style.bg = undefined;
  style.bold = false;
  style.dim = false;
  style.italic = false;
  style.underline = false;
}

function applyExtendedColorFromColonToken(
  parts: readonly string[],
  target: "fg" | "bg",
  style: MutableAnsiStyle,
): void {
  const mode = parseOptionalInt(parts[1]);
  if (mode === 5 && parts.length >= 3) {
    const color = ansi256ToCss(parseOptionalInt(parts[2]));
    if (color) {
      if (target === "fg") style.fg = color;
      else style.bg = color;
    }
    return;
  }
  if (mode === 2) {
    // ISO 8613-3: 38:2:<colorspace>:r:g:b OR shorthand 38:2:r:g:b
    if (parts.length >= 6) {
      const color = trueColorToCss(
        parseOptionalInt(parts[3]),
        parseOptionalInt(parts[4]),
        parseOptionalInt(parts[5]),
      );
      if (target === "fg") style.fg = color;
      else style.bg = color;
    } else if (parts.length >= 5) {
      const color = trueColorToCss(
        parseOptionalInt(parts[2]),
        parseOptionalInt(parts[3]),
        parseOptionalInt(parts[4]),
      );
      if (target === "fg") style.fg = color;
      else style.bg = color;
    }
  }
}

function applySgrSequence(rawParams: string, style: MutableAnsiStyle): void {
  if (!rawParams) {
    resetStyle(style);
    return;
  }
  if (rawParams.length > MAX_SGR_PARAM_CHARS) {
    return;
  }

  const tokens = rawParams.split(";");
  const limit = Math.min(tokens.length, MAX_SGR_TOKENS);
  let i = 0;
  while (i < limit) {
    const token = tokens[i] ?? "";
    if (token.includes(":")) {
      const subParts = token.split(":");
      const head = parseOptionalInt(subParts[0]);
      if (head === 38) {
        applyExtendedColorFromColonToken(subParts, "fg", style);
      } else if (head === 48) {
        applyExtendedColorFromColonToken(subParts, "bg", style);
      }
      i += 1;
      continue;
    }

    const code = parseOptionalInt(token);
    if (code === 0) {
      resetStyle(style);
    } else if (code === 1) {
      style.bold = true;
    } else if (code === 2) {
      style.dim = true;
    } else if (code === 3) {
      style.italic = true;
    } else if (code === 4) {
      style.underline = true;
    } else if (code === 21 || code === 22) {
      style.bold = false;
      style.dim = false;
    } else if (code === 23) {
      style.italic = false;
    } else if (code === 24) {
      style.underline = false;
    } else if (code >= 30 && code <= 37) {
      style.fg = STANDARD_ANSI_COLORS[code - 30];
    } else if (code === 39) {
      style.fg = undefined;
    } else if (code >= 40 && code <= 47) {
      style.bg = STANDARD_ANSI_COLORS[code - 40];
    } else if (code === 49) {
      style.bg = undefined;
    } else if (code >= 90 && code <= 97) {
      style.fg = STANDARD_ANSI_COLORS[8 + (code - 90)];
    } else if (code >= 100 && code <= 107) {
      style.bg = STANDARD_ANSI_COLORS[8 + (code - 100)];
    } else if (code === 38 || code === 48) {
      const target = code === 38 ? "fg" : "bg";
      const mode = parseOptionalInt(tokens[i + 1]);
      if (mode === 5) {
        if (i + 2 < limit) {
          const color = ansi256ToCss(parseOptionalInt(tokens[i + 2]));
          if (color) {
            if (target === "fg") style.fg = color;
            else style.bg = color;
          }
          i += 3;
          continue;
        }
        break;
      }
      if (mode === 2) {
        if (i + 4 < limit) {
          const color = trueColorToCss(
            parseOptionalInt(tokens[i + 2]),
            parseOptionalInt(tokens[i + 3]),
            parseOptionalInt(tokens[i + 4]),
          );
          if (target === "fg") style.fg = color;
          else style.bg = color;
          i += 5;
          continue;
        }
        break;
      }
    }
    i += 1;
  }
}

function sameSpanStyle(a: AnsiSpan, b: MutableAnsiStyle): boolean {
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    Boolean(a.bold) === b.bold &&
    Boolean(a.dim) === b.dim &&
    Boolean(a.italic) === b.italic &&
    Boolean(a.underline) === b.underline
  );
}

function buildSpan(text: string, style: MutableAnsiStyle): AnsiSpan {
  return {
    text,
    ...(style.fg !== undefined ? { fg: style.fg } : {}),
    ...(style.bg !== undefined ? { bg: style.bg } : {}),
    ...(style.bold ? { bold: true } : {}),
    ...(style.dim ? { dim: true } : {}),
    ...(style.italic ? { italic: true } : {}),
    ...(style.underline ? { underline: true } : {}),
  };
}

function pushTextToLine(
  line: AnsiSpan[],
  text: string,
  style: MutableAnsiStyle,
): void {
  if (!text) return;
  const last = line[line.length - 1];
  if (last && sameSpanStyle(last, style)) {
    line[line.length - 1] = {
      ...last,
      text: last.text + text,
    };
    return;
  }
  line.push(buildSpan(text, style));
}

/**
 * Skip an OSC (`ESC ] ... BEL/ST`) or DCS/SOS/PM/APC (`ESC P/X/^/_ ... ST`) string.
 * Returns the index immediately after the terminator (or bounded safely at EOL/EOF).
 */
function skipControlString(
  text: string,
  startIdx: number,
  allowBelTerminator: boolean,
): number {
  const len = text.length;
  let i = startIdx;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (allowBelTerminator && code === 0x07) {
      return i + 1;
    }
    if (code === 0x1b && i + 1 < len && text.charCodeAt(i + 1) === 0x5c) {
      return i + 2;
    }
    if (code === 0x9c) {
      return i + 1;
    }
    if (code === 0x0a) {
      // Unterminated control string: stop before newline so later lines stay visible.
      return i;
    }
    i += 1;
  }
  return len;
}

/**
 * Parse a CSI sequence starting right after `ESC [` or C1 `0x9B`.
 * Returns the next index plus the parsed parameter string and final command byte.
 */
function scanCsiSequence(
  text: string,
  startIdx: number,
): {
  readonly nextIdx: number;
  readonly params: string;
  readonly intermediates: string;
  readonly finalByte: string;
} {
  const len = text.length;
  let i = startIdx;
  const paramStart = i;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code >= 0x30 && code <= 0x3f) {
      i += 1;
    } else {
      break;
    }
  }
  const params = text.slice(paramStart, i);

  const interStart = i;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code <= 0x2f) {
      i += 1;
    } else {
      break;
    }
  }
  const intermediates = text.slice(interStart, i);

  if (i < len) {
    const code = text.charCodeAt(i);
    if (code >= 0x40 && code <= 0x7e) {
      return {
        nextIdx: i + 1,
        params,
        intermediates,
        finalByte: text[i]!,
      };
    }
  }

  return {
    nextIdx: i,
    params,
    intermediates,
    finalByte: "",
  };
}

/**
 * Parse ANSI-encoded terminal text into structured styled lines.
 * Safely strips non-SGR CSI/OSC/control sequences and handles `\r` line overwrites.
 */
export function parseAnsiText(rawText: string): readonly AnsiLine[] {
  if (!rawText) return [];

  let text = rawText;
  if (text.length > MAX_ANSI_INPUT_CHARS) {
    let start = text.length - MAX_ANSI_INPUT_CHARS;
    const firstCode = text.charCodeAt(start);
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff && start + 1 < text.length) {
      start += 1;
    }
    text = text.slice(start);
  }

  const style: MutableAnsiStyle = {
    fg: undefined,
    bg: undefined,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
  };

  const lines: AnsiSpan[][] = [];
  let currentLine: AnsiSpan[] = [];
  let pendingCr = false;
  let textBuf = "";

  const flushTextBuf = (): void => {
    if (!textBuf) return;
    if (pendingCr) {
      currentLine = [];
      pendingCr = false;
    }
    pushTextToLine(currentLine, textBuf, style);
    textBuf = "";
  };

  const len = text.length;
  let i = 0;
  let endedWithNewline = false;

  while (i < len) {
    const code = text.charCodeAt(i);

    if (code === 0x0a) {
      // LF
      flushTextBuf();
      lines.push(currentLine);
      currentLine = [];
      pendingCr = false;
      endedWithNewline = i === len - 1;
      i += 1;
      continue;
    }

    if (code === 0x0d) {
      // CR or CRLF
      flushTextBuf();
      if (i + 1 < len && text.charCodeAt(i + 1) === 0x0a) {
        lines.push(currentLine);
        currentLine = [];
        pendingCr = false;
        endedWithNewline = i + 1 === len - 1;
        i += 2;
      } else {
        pendingCr = true;
        i += 1;
      }
      continue;
    }

    if (code === 0x1b) {
      // ESC sequence
      flushTextBuf();
      if (i + 1 >= len) {
        i += 1;
        break;
      }
      const next = text.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI: ESC [
        const csi = scanCsiSequence(text, i + 2);
        if (
          csi.finalByte === "m" &&
          csi.intermediates === "" &&
          !/^[?<=>]/.test(csi.params)
        ) {
          applySgrSequence(csi.params, style);
        } else if (csi.finalByte === "K") {
          const mode = parseOptionalInt(csi.params);
          if (mode === 2 || (mode === 0 && pendingCr)) {
            currentLine = [];
            pendingCr = false;
          }
        }
        i = csi.nextIdx;
        continue;
      }
      if (next === 0x5d) {
        // OSC: ESC ]
        i = skipControlString(text, i + 2, true);
        continue;
      }
      if (
        next === 0x50 || // DCS: ESC P
        next === 0x58 || // SOS: ESC X
        next === 0x5e || // PM:  ESC ^
        next === 0x5f //    APC: ESC _
      ) {
        i = skipControlString(text, i + 2, false);
        continue;
      }
      // 2-byte / nF escape sequence (e.g. ESC ( B, ESC 7, ESC =, ESC >)
      let j = i + 1;
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c >= 0x20 && c <= 0x2f) {
          j += 1;
        } else {
          break;
        }
      }
      if (j < len) {
        const finalC = text.charCodeAt(j);
        if (finalC >= 0x30 && finalC <= 0x7e) {
          j += 1;
        }
      }
      i = j;
      continue;
    }

    if (code === 0x9b) {
      // 8-bit C1 CSI
      flushTextBuf();
      const csi = scanCsiSequence(text, i + 1);
      if (
        csi.finalByte === "m" &&
        csi.intermediates === "" &&
        !/^[?<=>]/.test(csi.params)
      ) {
        applySgrSequence(csi.params, style);
      } else if (csi.finalByte === "K") {
        const mode = parseOptionalInt(csi.params);
        if (mode === 2 || (mode === 0 && pendingCr)) {
          currentLine = [];
          pendingCr = false;
        }
      }
      i = csi.nextIdx;
      continue;
    }

    if (code === 0x9d) {
      // 8-bit C1 OSC
      flushTextBuf();
      i = skipControlString(text, i + 1, true);
      continue;
    }

    if (
      code === 0x90 || // 8-bit C1 DCS
      code === 0x98 || // 8-bit C1 SOS
      code === 0x9e || // 8-bit C1 PM
      code === 0x9f //    8-bit C1 APC
    ) {
      flushTextBuf();
      i = skipControlString(text, i + 1, false);
      continue;
    }

    // Strip remaining unsafe C0/DEL/C1 control bytes (preserve TAB 0x09)
    if (
      (code < 0x20 && code !== 0x09) ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f)
    ) {
      i += 1;
      continue;
    }

    textBuf += text[i]!;
    i += 1;
  }

  flushTextBuf();
  if (!endedWithNewline || lines.length === 0) {
    lines.push(currentLine);
  }

  return lines;
}

/**
 * Strip ANSI SGR / control sequences and apply `\r` line overwrites, returning
 * clean plain text suitable for clipboard copy or plain-text inspection.
 */
export function stripAnsiText(text: string): string {
  const lines = parseAnsiText(text);
  return lines
    .map((line) => line.map((span) => span.text).join(""))
    .join("\n");
}
