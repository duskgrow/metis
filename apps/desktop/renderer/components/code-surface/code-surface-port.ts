/**
 * Narrow, renderer-agnostic code highlighting port.
 *
 * Today the Desktop renderer binds this port to CodeMirror 6 + Lezer
 * (`lezer-highlighter.ts`). A future native Rust client can provide a
 * `tree-sitter` implementation of `CodeSurfacePort` without touching any
 * UI consumer (`CodeSurface`, `FilesView`, `DiffView`, `MarkdownBody`, etc.).
 */

export type HighlightTokenClass =
  | "keyword"
  | "string"
  | "function"
  | "type"
  | "comment"
  | "number"
  | "operator"
  | "property"
  | "variable"
  | "tag"
  | "meta"
  | "inserted"
  | "deleted"
  | "plain";

export const HIGHLIGHT_TOKEN_CLASSES: readonly HighlightTokenClass[] = [
  "keyword",
  "string",
  "function",
  "type",
  "comment",
  "number",
  "operator",
  "property",
  "variable",
  "tag",
  "meta",
  "inserted",
  "deleted",
  "plain",
] as const;

export interface HighlightToken {
  readonly text: string;
  readonly cls: HighlightTokenClass;
}

export type HighlightTokenLine = readonly HighlightToken[];

export interface CodeSurfaceLanguageInfo {
  readonly id: string;
  readonly label: string;
}

export interface CodeSurfacePort {
  resolveLanguage(langOrPath?: string | null): CodeSurfaceLanguageInfo | null;
  highlightLinesSync(
    code: string,
    langOrPath?: string | null,
  ): readonly HighlightTokenLine[] | null;
  highlightLines(
    code: string,
    langOrPath?: string | null,
  ): Promise<readonly HighlightTokenLine[]>;
  preloadLanguage(langOrPath?: string | null): Promise<boolean>;
}

/**
 * Splits raw code into plain token lines with exact 1:1 line-count parity
 * against `code.split("\n")`. Empty lines are represented as empty arrays `[]`
 * so `line.map((t) => t.text).join("") === rawLine` holds for every line.
 */
export function toPlainTokenLines(code: string): readonly HighlightTokenLine[] {
  const rawLines = code.split("\n");
  const result: HighlightTokenLine[] = new Array(rawLines.length);
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    result[i] = raw.length > 0 ? [{ text: raw, cls: "plain" }] : [];
  }
  return result;
}
