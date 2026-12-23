/**
 * Pure, zero-dependency defense-in-depth SVG sanitizer & safe image data-URL builder
 * for rendering workspace/host images strictly inside `<img src={...} />`.
 *
 * NEVER render user/workspace SVG with `dangerouslySetInnerHTML`, `<object>`,
 * `<embed>`, or `<iframe>`.
 */

const RASTER_IMAGE_MIME_ALLOWLIST: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-icon",
  "image/avif",
]);

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const DANGEROUS_ELEMENTS_PATTERN =
  "script|foreignObject|iframe|object|embed|applet|audio|video|animate|animateMotion|animateTransform|set|handler|listener";

const DANGEROUS_PAIRED_TAG_RE = new RegExp(
  `<((?:[a-zA-Z_][\\w.-]*:)?(?:${DANGEROUS_ELEMENTS_PATTERN}))\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`,
  "gi",
);
const DANGEROUS_SINGLE_TAG_RE = new RegExp(
  `<\\/?(?:[a-zA-Z_][\\w.-]*:)?(?:${DANGEROUS_ELEMENTS_PATTERN})\\b[^>]*\\/?>`,
  "gi",
);
const DANGEROUS_TAG_PREFIX_RE = new RegExp(
  `<\\s*\\/?\\s*(?:[a-zA-Z_][\\w.-]*:)?(?:${DANGEROUS_ELEMENTS_PATTERN})\\b`,
  "i",
);

const STYLE_TAG_RE =
  /(<(?:[a-zA-Z_][\w.-]*:)?style\b[^>]*>)([\s\S]*?)(<\/(?:[a-zA-Z_][\w.-]*:)?style\s*>)/gi;
const NON_XML_PI_RE = /<\?(?!xml(?:\s|\?))[\s\S]*?\?>/gi;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const ATTR_URL_FUNC_RE = /url\s*\(([^)]*)\)/gi;
const SAFE_CSS_URL_ARG_RE = /^\s*['"]?\s*#[a-zA-Z0-9_:-]+\s*['"]?\s*$/;
const UNSAFE_CSS_DECL_RE =
  /\\|(?:javascript|vbscript|data)\s*:|expression\s*\(|@import|url\s*\(\s*['"]?\s*(?!#)/i;
const VALID_XML_ATTR_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_.:-]*$/;
const UNQUOTED_ATTR_FORBIDDEN_RE = /["'<>`]/;
const EVENT_HANDLER_ATTR_RE = /\b(?:[a-zA-Z_][\w.-]*:)?on[a-z]+\s*=/i;
const DOCTYPE_OR_ENTITY_RE = /<!(?:doctype|entity)\b/i;

function testRegex(re: RegExp, input: string): boolean {
  re.lastIndex = 0;
  return re.test(input);
}

const SAFE_FRAGMENT_REF_RE = /^#[a-zA-Z0-9_:-]+$/;
const SAFE_INLINE_RASTER_DATA_URI_RE =
  /^data:image\/(?:png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=\r\n\t ]+$/i;

const URL_ATTR_LOCAL_NAMES: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formaction",
]);

const PRESENTATION_URL_ATTRS: ReadonlySet<string> = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
  "shape-inside",
]);

function stripDoctypeAndEntityDeclarations(input: string): string {
  // Handle nested internal subsets such as `<!DOCTYPE svg [ <!ENTITY xxe "..."> ]>`
  let out = "";
  let i = 0;
  const len = input.length;

  while (i < len) {
    if (
      input[i] === "<" &&
      input[i + 1] === "!" &&
      (/^<!doctype\b/i.test(input.slice(i, i + 12)) ||
        /^<!entity\b/i.test(input.slice(i, i + 11)))
    ) {
      let j = i + 2;
      let bracketDepth = 0;
      let quote: string | null = null;
      while (j < len) {
        const ch = input[j]!;
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          bracketDepth += 1;
        } else if (ch === "]" && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (ch === ">" && bracketDepth === 0) {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    out += input[i]!;
    i += 1;
  }

  return out;
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));?/gi,
    (match, dec?: string, hex?: string, named?: string) => {
      if (dec) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (hex) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      switch (named?.toLowerCase()) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return match;
      }
    },
  );
}

function hasUnsafeCssUrlReference(value: string): boolean {
  const decoded = decodeXmlEntities(value);
  const stripped = decoded.replace(CSS_COMMENT_RE, "");
  if (stripped.includes("\\")) return true;
  if (/(?:javascript|vbscript|data)\s*:|expression\s*\(/i.test(stripped)) {
    return true;
  }
  ATTR_URL_FUNC_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_URL_FUNC_RE.exec(stripped)) !== null) {
    if (!SAFE_CSS_URL_ARG_RE.test(match[1] ?? "")) {
      return true;
    }
  }
  return false;
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttrValue(value: string, quoteChar: string): string {
  let escaped = escapeXmlText(value);
  if (quoteChar === '"') {
    escaped = escaped.replace(/"/g, "&quot;");
  } else if (quoteChar === "'") {
    escaped = escaped.replace(/'/g, "&apos;");
  }
  return escaped;
}

function decodeCssEscapes(css: string): string {
  if (!css.includes("\\")) return css;
  return css
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
      return String.fromCodePoint(code);
    })
    .replace(/\\([\s\S])/g, "$1");
}

function scrubUnsafeCssGlobal(cssText: string): string {
  let current = cssText;
  for (let pass = 0; pass < 4; pass += 1) {
    let next = decodeCssEscapes(current)
      .replace(CSS_COMMENT_RE, "")
      .replace(/\/\*[\s\S]*$/g, "")
      .replace(/@import\b[^;{}]*(?:;|$)/gi, "")
      .replace(/@charset\b[^;{}]*(?:;|$)/gi, "")
      .replace(/url\s*\(([^)]*)\)/gi, (_m, arg: string) =>
        SAFE_CSS_URL_ARG_RE.test(arg) ? `url(${arg.trim()})` : "",
      )
      .replace(
        /url\s*\((?!\s*['"]?\s*#[a-zA-Z0-9_:-]+\s*['"]?\s*\))/gi,
        "",
      )
      .replace(/expression\s*\([^)]*\)?/gi, "")
      .replace(/(?:javascript|vbscript|data)\s*:[^;{}'"]*/gi, "")
      .replace(/\\/g, "");
    if (next === current) break;
    current = next;
  }
  return current;
}

function splitCssDeclarations(body: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < body.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ";") {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (start < body.length) {
    parts.push(body.slice(start));
  }
  return parts;
}

function sanitizeInlineStyleValue(styleText: string): string {
  const withoutComments = decodeXmlEntities(styleText)
    .replace(CSS_COMMENT_RE, "")
    .replace(/\/\*[\s\S]*$/g, "");
  const safeDeclarations: string[] = [];
  for (const part of splitCssDeclarations(withoutComments)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (UNSAFE_CSS_DECL_RE.test(trimmed) || hasUnsafeCssUrlReference(trimmed)) {
      continue;
    }
    if (trimmed.includes("<")) {
      continue;
    }
    const scrubbed = scrubUnsafeCssGlobal(trimmed).trim();
    if (!scrubbed) continue;
    safeDeclarations.push(scrubbed);
  }
  return safeDeclarations.join(";");
}

function sanitizeCssRuleBlocks(css: string): string {
  let out = "";
  let i = 0;
  const len = css.length;
  let quote: string | null = null;

  while (i < len) {
    const ch = css[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += css[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "{") {
      // Find matching `}` respecting quotes and nested `{...}` blocks.
      let j = i + 1;
      let innerQuote: string | null = null;
      let hasNestedOpen = false;
      let depth = 1;
      while (j < len && depth > 0) {
        const c = css[j]!;
        if (innerQuote) {
          if (c === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (c === innerQuote) innerQuote = null;
          j += 1;
          continue;
        }
        if (c === '"' || c === "'") {
          innerQuote = c;
        } else if (c === "{") {
          depth += 1;
          hasNestedOpen = true;
        } else if (c === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
        j += 1;
      }
      if (depth === 0 && !hasNestedOpen) {
        const body = css.slice(i + 1, j);
        out += `{${sanitizeInlineStyleValue(body)}}`;
        i = j + 1;
        continue;
      }
      // Outer wrapper (e.g. `@media { ... }`) or unclosed `{`: emit `{` and
      // continue scanning inner blocks; global scrub still protects everything.
      out += "{";
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }

  return out;
}

function sanitizeSvgStyleSheet(cssText: string): string {
  // Unwrap CDATA wrappers inside <style> so @import / url(...) cannot hide inside CDATA.
  const unwrapped = cssText.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1");
  let decoded = decodeXmlEntities(unwrapped);

  // Strip any dangerous or breakout tags smuggled via XML entities (e.g. `&lt;/style&gt;&lt;script&gt;...`).
  for (let pass = 0; pass < 8; pass += 1) {
    const next = decoded
      .replace(DANGEROUS_PAIRED_TAG_RE, "")
      .replace(DANGEROUS_SINGLE_TAG_RE, "");
    if (next === decoded) break;
    decoded = next;
  }
  decoded = decoded.replace(/<\/?[a-zA-Z][^>]*>/g, "");

  const withoutComments = decoded
    .replace(CSS_COMMENT_RE, "")
    .replace(/\/\*[\s\S]*$/g, "");
  // Drop @import (including backslash-escaped variants) and @charset rules.
  const withoutAtImports = withoutComments
    .replace(/@[a-z\\-]*import\b[^;{}]*(?:;|$)/gi, "")
    .replace(/@[^\s;{}]*\\[^;{}]*(?:;|$)/gi, "")
    .replace(/@charset\b[^;{}]*(?:;|$)/gi, "");

  // Sanitize declaration blocks with a quote-aware scanner, then run a whole-stylesheet
  // global scrub so quoted `"}"; background: url(...)`, nested at-rules, or unclosed quotes
  // can never bypass dangerous CSS filtering.
  const blockSanitized = sanitizeCssRuleBlocks(withoutAtImports);
  const globallyScrubbed = scrubUnsafeCssGlobal(blockSanitized);

  // Escape XML special characters so decoded text can NEVER break out of `<style>` in XML.
  return escapeXmlText(globallyScrubbed);
}

function isSafeSvgUrlAttrValue(localName: string, rawValue: string): boolean {
  // `action` and `formaction` are never valid/safe in static SVG images.
  if (localName === "action" || localName === "formaction") {
    return false;
  }
  const trimmed = decodeXmlEntities(rawValue).trim();
  if (!trimmed) return false;
  if (SAFE_FRAGMENT_REF_RE.test(trimmed)) return true;
  if (localName === "href" && SAFE_INLINE_RASTER_DATA_URI_RE.test(trimmed)) {
    return true;
  }
  return false;
}

function sanitizeTagAttributes(rawAttrs: string): {
  readonly sanitized: string;
  readonly hasXmlns: boolean;
} {
  const kept: string[] = [];
  let hasXmlns = false;
  let i = 0;
  const len = rawAttrs.length;

  while (i < len) {
    // Skip whitespace and stray slashes (handles `<svg/onload=...>`)
    while (i < len && (/[\s/]/.test(rawAttrs[i]!))) {
      i += 1;
    }
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(rawAttrs[i]!)) {
      i += 1;
    }
    const attrName = rawAttrs.slice(nameStart, i);
    if (!attrName) {
      i += 1;
      continue;
    }

    // Skip whitespace before `=`
    while (i < len && /\s/.test(rawAttrs[i]!)) {
      i += 1;
    }

    let hasValue = false;
    let isQuoted = false;
    let quoteClosed = true;
    let quoteChar = '"';
    let attrValue = "";

    if (i < len && rawAttrs[i] === "=") {
      hasValue = true;
      i += 1;
      while (i < len && /\s/.test(rawAttrs[i]!)) {
        i += 1;
      }
      if (i < len && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
        isQuoted = true;
        quoteChar = rawAttrs[i]!;
        i += 1;
        const valStart = i;
        while (i < len && rawAttrs[i] !== quoteChar) {
          i += 1;
        }
        attrValue = rawAttrs.slice(valStart, i);
        if (i < len && rawAttrs[i] === quoteChar) {
          i += 1;
        } else {
          quoteClosed = false;
        }
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(rawAttrs[i]!)) {
          i += 1;
        }
        attrValue = rawAttrs.slice(valStart, i);
        quoteChar = '"';
      }
    }

    // Drop malformed attribute names, unterminated quoted values, or unquoted
    // values attempting quote/tag breakout (e.g. `x=a"onload="alert(1)"y="b`).
    if (!VALID_XML_ATTR_NAME_RE.test(attrName)) {
      continue;
    }
    if (hasValue && !quoteClosed) {
      continue;
    }
    if (hasValue && !isQuoted && UNQUOTED_ATTR_FORBIDDEN_RE.test(attrValue)) {
      continue;
    }

    const lowerName = attrName.toLowerCase();
    const colonIdx = lowerName.indexOf(":");
    const localName = colonIdx >= 0 ? lowerName.slice(colonIdx + 1) : lowerName;

    // Strip all event handlers (e.g., onload, onerror, onclick, svg:onload)
    if (lowerName.startsWith("on") || localName.startsWith("on")) {
      continue;
    }

    // Check URL-bearing attributes (href, xlink:href, x:href, src, action, formaction)
    if (URL_ATTR_LOCAL_NAMES.has(localName)) {
      if (!hasValue || !isSafeSvgUrlAttrValue(localName, attrValue)) {
        continue;
      }
      const escapedUrl = escapeXmlAttrValue(
        decodeXmlEntities(attrValue).trim(),
        quoteChar,
      );
      kept.push(`${attrName}=${quoteChar}${escapedUrl}${quoteChar}`);
      continue;
    }

    // Sanitize inline style attributes
    if (lowerName === "style") {
      if (!hasValue) continue;
      const safeStyle = sanitizeInlineStyleValue(attrValue);
      if (safeStyle) {
        const escaped = escapeXmlAttrValue(safeStyle, quoteChar);
        kept.push(`style=${quoteChar}${escaped}${quoteChar}`);
      }
      continue;
    }

    // Sanitize presentation URL attributes (fill, stroke, filter, clip-path, mask, marker-*, etc.)
    if (PRESENTATION_URL_ATTRS.has(lowerName)) {
      if (hasValue && hasUnsafeCssUrlReference(attrValue)) {
        continue;
      }
    } else if (
      hasValue &&
      /url\s*\(/i.test(decodeXmlEntities(attrValue).replace(CSS_COMMENT_RE, "")) &&
      hasUnsafeCssUrlReference(attrValue)
    ) {
      continue;
    }

    if (lowerName === "xmlns") {
      hasXmlns = true;
    }

    if (hasValue) {
      const escapedVal = escapeXmlAttrValue(
        decodeXmlEntities(attrValue),
        quoteChar,
      );
      kept.push(`${attrName}=${quoteChar}${escapedVal}${quoteChar}`);
    } else {
      kept.push(attrName);
    }
  }

  return {
    sanitized: kept.length > 0 ? ` ${kept.join(" ")}` : "",
    hasXmlns,
  };
}

function sanitizeAllOpeningTags(svg: string): string | null {
  let out = "";
  let i = 0;
  const len = svg.length;
  let handledRootSvg = false;

  while (i < len) {
    const lt = svg.indexOf("<", i);
    if (lt < 0) {
      out += svg.slice(i);
      break;
    }
    out += svg.slice(i, lt);

    // Preserve comments, processing instructions, CDATA, closing tags
    if (svg.startsWith("<!--", lt)) {
      const end = svg.indexOf("-->", lt + 4);
      if (end < 0) {
        return null;
      }
      out += svg.slice(lt, end + 3);
      i = end + 3;
      continue;
    }
    if (svg.startsWith("<![CDATA[", lt)) {
      const end = svg.indexOf("]]>", lt + 9);
      if (end < 0) {
        return null;
      }
      out += svg.slice(lt, end + 3);
      i = end + 3;
      continue;
    }
    if (svg.startsWith("<?", lt)) {
      const end = svg.indexOf("?>", lt + 2);
      if (end < 0) {
        return null;
      }
      out += svg.slice(lt, end + 2);
      i = end + 2;
      continue;
    }
    if (svg[lt + 1] === "/" || svg[lt + 1] === "!") {
      const gt = svg.indexOf(">", lt + 2);
      if (gt < 0) {
        return null;
      }
      out += svg.slice(lt, gt + 1);
      i = gt + 1;
      continue;
    }

    // Parse opening or self-closing tag name
    let nameEnd = lt + 1;
    while (nameEnd < len && /[a-zA-Z0-9_.:-]/.test(svg[nameEnd]!)) {
      nameEnd += 1;
    }
    const tagName = svg.slice(lt + 1, nameEnd);
    if (!tagName || !/^[a-zA-Z]/.test(tagName)) {
      out += "<";
      i = lt + 1;
      continue;
    }

    // Find closing `>` respecting single/double quotes
    let j = nameEnd;
    let quote: string | null = null;
    while (j < len) {
      const ch = svg[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j += 1;
    }
    if (j >= len) {
      // Unterminated tag or unbalanced quotes: fail closed.
      return null;
    }

    let rawAttrs = svg.slice(nameEnd, j);
    let selfClosing = false;
    const trimmedRight = rawAttrs.trimEnd();
    if (trimmedRight.endsWith("/")) {
      selfClosing = true;
      rawAttrs = trimmedRight.slice(0, -1);
    }

    const { sanitized, hasXmlns } = sanitizeTagAttributes(rawAttrs);
    const isRootSvg =
      !handledRootSvg && tagName.toLowerCase() === "svg";
    if (isRootSvg) {
      handledRootSvg = true;
    }
    const xmlnsInject =
      isRootSvg && !hasXmlns ? ' xmlns="http://www.w3.org/2000/svg"' : "";

    out += `<${tagName}${xmlnsInject}${sanitized}${selfClosing ? " />" : ">"}`;
    i = j + 1;
  }

  return out;
}

function hasSuspiciousSvgRemainder(svg: string): boolean {
  if (
    testRegex(DANGEROUS_SINGLE_TAG_RE, svg) ||
    DANGEROUS_TAG_PREFIX_RE.test(svg) ||
    DOCTYPE_OR_ENTITY_RE.test(svg) ||
    testRegex(NON_XML_PI_RE, svg)
  ) {
    return true;
  }

  // Verify no `<style>` body contains raw `<` or surviving dangerous CSS.
  STYLE_TAG_RE.lastIndex = 0;
  let styleMatch: RegExpExecArray | null;
  while ((styleMatch = STYLE_TAG_RE.exec(svg)) !== null) {
    const body = styleMatch[2] ?? "";
    if (body.includes("<")) return true;
    const decoded = decodeXmlEntities(body);
    if (
      /@import\b/i.test(decoded) ||
      hasUnsafeCssUrlReference(decoded)
    ) {
      return true;
    }
  }

  // Verify every opening tag has balanced quotes and zero `on*=` event handlers.
  let i = 0;
  const len = svg.length;
  while (i < len) {
    const lt = svg.indexOf("<", i);
    if (lt < 0) break;
    if (svg.startsWith("<!--", lt)) {
      const end = svg.indexOf("-->", lt + 4);
      if (end < 0) return true;
      i = end + 3;
      continue;
    }
    if (svg.startsWith("<![CDATA[", lt)) {
      const end = svg.indexOf("]]>", lt + 9);
      if (end < 0) return true;
      i = end + 3;
      continue;
    }
    if (svg.startsWith("<?", lt)) {
      const end = svg.indexOf("?>", lt + 2);
      if (end < 0) return true;
      i = end + 2;
      continue;
    }
    if (svg[lt + 1] === "/" || svg[lt + 1] === "!") {
      const gt = svg.indexOf(">", lt + 2);
      if (gt < 0) return true;
      i = gt + 1;
      continue;
    }

    let nameEnd = lt + 1;
    while (nameEnd < len && /[a-zA-Z0-9_.:-]/.test(svg[nameEnd]!)) {
      nameEnd += 1;
    }
    const tagName = svg.slice(lt + 1, nameEnd);
    if (!tagName || !/^[a-zA-Z]/.test(tagName)) {
      i = lt + 1;
      continue;
    }

    let j = nameEnd;
    let quote: string | null = null;
    while (j < len) {
      const ch = svg[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j += 1;
    }
    if (j >= len) return true;

    const rawAttrs = svg.slice(nameEnd, j);
    const attrNamesOnly = rawAttrs
      .replace(/"[^"]*"/g, " ")
      .replace(/'[^']*'/g, " ");
    if (
      attrNamesOnly.includes('"') ||
      attrNamesOnly.includes("'") ||
      EVENT_HANDLER_ATTR_RE.test(attrNamesOnly)
    ) {
      return true;
    }

    i = j + 1;
  }

  return false;
}

function hasValidSvgRoot(markup: string): boolean {
  let idx = 0;
  const len = markup.length;
  while (idx < len) {
    while (idx < len && /\s/.test(markup[idx]!)) idx += 1;
    if (markup.startsWith("<!--", idx)) {
      const end = markup.indexOf("-->", idx + 4);
      if (end < 0) return false;
      idx = end + 3;
      continue;
    }
    if (markup.startsWith("<?", idx)) {
      const end = markup.indexOf("?>", idx + 2);
      if (end < 0) return false;
      idx = end + 2;
      continue;
    }
    break;
  }
  return /^<svg(?=[\s/>:])/i.test(markup.slice(idx));
}

/**
 * Sanitize raw SVG markup for safe rendering inside `<img src="data:image/svg+xml;base64,...">`.
 * Returns `null` if the input is not valid SVG markup with an `<svg` root element.
 */
export function sanitizeSvgForImage(rawSvg: string): string | null {
  if (typeof rawSvg !== "string") return null;
  if (rawSvg.includes("\0")) return null;

  let cleaned = rawSvg;
  if (cleaned.startsWith("\uFEFF")) {
    cleaned = cleaned.slice(1);
  }
  cleaned = cleaned.trim();
  if (!cleaned) return null;

  // 1. Strip DOCTYPE / ENTITY declarations and non-xml processing instructions (e.g. <?xml-stylesheet?>).
  cleaned = stripDoctypeAndEntityDeclarations(cleaned)
    .replace(NON_XML_PI_RE, "")
    .trim();

  if (!hasValidSvgRoot(cleaned)) {
    return null;
  }

  // 2. Strip dangerous paired elements to a fixed point (defeats nested smuggling like `<scr<script></script>ipt>`).
  let pairedConverged = false;
  for (let pass = 0; pass < 8; pass += 1) {
    const next = cleaned.replace(DANGEROUS_PAIRED_TAG_RE, "");
    if (next === cleaned) {
      pairedConverged = true;
      break;
    }
    cleaned = next;
  }
  if (
    !pairedConverged &&
    (testRegex(DANGEROUS_PAIRED_TAG_RE, cleaned) ||
      testRegex(DANGEROUS_SINGLE_TAG_RE, cleaned))
  ) {
    return null;
  }

  // 3. Strip any remaining unpaired/self-closing dangerous tags to a fixed point.
  let singleConverged = false;
  for (let pass = 0; pass < 8; pass += 1) {
    const next = cleaned.replace(DANGEROUS_SINGLE_TAG_RE, "");
    if (next === cleaned) {
      singleConverged = true;
      break;
    }
    cleaned = next;
  }
  if (
    !singleConverged &&
    (testRegex(DANGEROUS_SINGLE_TAG_RE, cleaned) ||
      testRegex(DANGEROUS_PAIRED_TAG_RE, cleaned))
  ) {
    return null;
  }

  // 4. Sanitize `<style>` stylesheets (drop `@import`, CSS escapes, external `url(...)`, and XML tag breakout).
  cleaned = cleaned.replace(
    STYLE_TAG_RE,
    (_match, open: string, body: string, close: string) =>
      `${open}${sanitizeSvgStyleSheet(body)}${close}`,
  );

  // 5. Tokenize and sanitize every opening tag's attributes (strips `on*`, unsafe URLs, unsafe inline styles).
  const sanitizedTags = sanitizeAllOpeningTags(cleaned);
  if (sanitizedTags === null) {
    return null;
  }
  cleaned = sanitizedTags.trim();

  if (!hasValidSvgRoot(cleaned)) {
    return null;
  }

  // 6. Final fail-closed post-check: reject if any dangerous element, DOCTYPE/ENTITY,
  //    unsafe `<style>` construct, or unescaped `on*=` attribute survived.
  if (hasSuspiciousSvgRemainder(cleaned)) {
    return null;
  }

  return cleaned;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < len;
    const hasB2 = i + 2 < len;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;

    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 0x3f]!;
    out += BASE64_ALPHABET[(triple >> 12) & 0x3f]!;
    out += hasB1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f]! : "=";
    out += hasB2 ? BASE64_ALPHABET[triple & 0x3f]! : "=";
  }
  return out;
}

/**
 * Build a safe `data:<mime>;base64,...` URL for `<img src={...}>` from a strict allowlist
 * of image MIME types.
 * - For `image/svg+xml`, `base64OrSvgText` is treated as raw SVG text, passed through
 *   `sanitizeSvgForImage`, and UTF-8 base64 encoded.
 * - For allowlisted raster MIME types, `base64OrSvgText` is validated as base64.
 * - Returns `null` for disallowed MIME types, invalid SVG, or invalid base64.
 */
export function buildSafeImageDataUrlFromMedia(
  mimeType: string,
  base64OrSvgText: string,
): string | null {
  if (typeof mimeType !== "string" || typeof base64OrSvgText !== "string") {
    return null;
  }
  const normMime = mimeType.trim().toLowerCase();

  if (normMime === "image/svg+xml") {
    const sanitized = sanitizeSvgForImage(base64OrSvgText);
    if (!sanitized) return null;
    const utf8Bytes = new TextEncoder().encode(sanitized);
    return `data:image/svg+xml;base64,${uint8ArrayToBase64(utf8Bytes)}`;
  }

  if (!RASTER_IMAGE_MIME_ALLOWLIST.has(normMime)) {
    return null;
  }

  const compact = base64OrSvgText.replace(/\s+/g, "");
  if (
    compact.length === 0 ||
    compact.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)
  ) {
    return null;
  }

  return `data:${normMime};base64,${compact}`;
}
