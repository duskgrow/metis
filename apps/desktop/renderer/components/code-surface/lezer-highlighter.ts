import { useEffect, useMemo, useState } from "react";
import {
  LanguageDescription,
  LanguageSupport,
  StreamLanguage,
  type StringStream,
} from "@codemirror/language";
import { languages as codemirrorLanguages } from "@codemirror/language-data";
import type { Parser } from "@lezer/common";
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import {
  toPlainTokenLines,
  type CodeSurfaceLanguageInfo,
  type CodeSurfacePort,
  type HighlightToken,
  type HighlightTokenClass,
  type HighlightTokenLine,
} from "./code-surface-port";

export const HIGHLIGHT_LRU_MAX_ENTRIES = 80;
export const HIGHLIGHT_LRU_MAX_CHARS = 200_000;
export const HIGHLIGHT_MAX_CHARS = 300_000;
export const HIGHLIGHT_MAX_LINES = 5_000;

interface InternalLanguageEntry {
  readonly id: string;
  readonly label: string;
  readonly desc: LanguageDescription;
}

interface CachedTokenEntry {
  readonly code: string;
  readonly lines: readonly HighlightTokenLine[];
}

export interface UseHighlightedCodeLinesResult {
  readonly lines: readonly HighlightTokenLine[];
  readonly languageLabel: string | null;
  readonly isHighlighting: boolean;
}

// ---------------------------------------------------------------------------
// Tag -> HighlightTokenClass mapping
// ---------------------------------------------------------------------------

const metisTagHighlighter = tagHighlighter([
  {
    tag: [tags.inserted],
    class: "inserted",
  },
  {
    tag: [tags.deleted],
    class: "deleted",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment, tags.quote],
    class: "comment",
  },
  {
    tag: [
      tags.string,
      tags.docString,
      tags.character,
      tags.regexp,
      tags.attributeValue,
      tags.special(tags.string),
      tags.escape,
      tags.url,
      tags.monospace,
    ],
    class: "string",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.function(tags.definition(tags.variableName)),
      tags.function(tags.definition(tags.propertyName)),
      tags.macroName,
    ],
    class: "function",
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.standard(tags.typeName),
      tags.definition(tags.typeName),
      tags.definition(tags.className),
    ],
    class: "type",
  },
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
      tags.modifier,
      tags.self,
      tags.null,
      tags.atom,
    ],
    class: "keyword",
  },
  {
    tag: [tags.tagName, tags.angleBracket],
    class: "tag",
  },
  {
    tag: [tags.number, tags.integer, tags.float, tags.bool, tags.unit, tags.color],
    class: "number",
  },
  {
    tag: [
      tags.propertyName,
      tags.attributeName,
      tags.labelName,
      tags.definition(tags.propertyName),
    ],
    class: "property",
  },
  {
    tag: [
      tags.meta,
      tags.documentMeta,
      tags.annotation,
      tags.processingInstruction,
      tags.heading,
      tags.heading1,
      tags.heading2,
      tags.heading3,
      tags.heading4,
      tags.heading5,
      tags.heading6,
      tags.link,
      tags.strong,
      tags.emphasis,
    ],
    class: "meta",
  },
  {
    tag: [
      tags.operator,
      tags.derefOperator,
      tags.arithmeticOperator,
      tags.logicOperator,
      tags.bitwiseOperator,
      tags.compareOperator,
      tags.updateOperator,
      tags.definitionOperator,
      tags.typeOperator,
      tags.controlOperator,
    ],
    class: "operator",
  },
  {
    tag: [
      tags.variableName,
      tags.definition(tags.variableName),
      tags.local(tags.variableName),
      tags.constant(tags.variableName),
      tags.standard(tags.variableName),
      tags.special(tags.variableName),
    ],
    class: "variable",
  },
]);

const TOKEN_CLASS_PRIORITY: Readonly<Record<HighlightTokenClass, number>> = {
  inserted: 1,
  deleted: 2,
  comment: 3,
  string: 4,
  function: 5,
  type: 6,
  keyword: 7,
  tag: 8,
  number: 9,
  property: 10,
  meta: 11,
  operator: 12,
  variable: 13,
  plain: 14,
};

function pickTokenClass(rawClasses: string): HighlightTokenClass {
  const trimmed = rawClasses.trim();
  if (!trimmed) return "plain";
  if (!trimmed.includes(" ")) {
    return trimmed in TOKEN_CLASS_PRIORITY
      ? (trimmed as HighlightTokenClass)
      : "plain";
  }
  let best: HighlightTokenClass = "plain";
  let bestRank = TOKEN_CLASS_PRIORITY.plain;
  for (const part of trimmed.split(/\s+/)) {
    if (part in TOKEN_CLASS_PRIORITY) {
      const candidate = part as HighlightTokenClass;
      const rank = TOKEN_CLASS_PRIORITY[candidate];
      if (rank < bestRank) {
        best = candidate;
        bestRank = rank;
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Lightweight StreamLanguage supplements for languages absent from CM data
// ---------------------------------------------------------------------------

interface BlockCommentState {
  inBlockComment: boolean;
}

interface QuotedStringState {
  inBlockComment: boolean;
  inBlockString: boolean;
}

function consumeQuotedString(stream: StringStream, quote: string): void {
  let escaped = false;
  while (!stream.eol()) {
    const ch = stream.next();
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === quote) break;
  }
}

const jsoncStreamLanguage = StreamLanguage.define<BlockCommentState>({
  name: "jsonc",
  startState: () => ({ inBlockComment: false }),
  token(stream, state) {
    if (state.inBlockComment) {
      while (!stream.eol()) {
        if (stream.match("*/")) {
          state.inBlockComment = false;
          return "comment";
        }
        stream.next();
      }
      return "comment";
    }
    if (stream.eatSpace()) return null;
    if (stream.match("//")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("/*")) {
      state.inBlockComment = true;
      while (!stream.eol()) {
        if (stream.match("*/")) {
          state.inBlockComment = false;
          return "comment";
        }
        stream.next();
      }
      return "comment";
    }
    if (stream.peek() === '"') {
      stream.next();
      consumeQuotedString(stream, '"');
      return stream.match(/^\s*:/, false) ? "propertyName" : "string";
    }
    if (stream.match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/)) {
      return "number";
    }
    if (stream.match(/^(?:true|false)\b/)) return "bool";
    if (stream.match(/^null\b/)) return "null";
    stream.next();
    return null;
  },
});

const MAKEFILE_KEYWORDS = new Set([
  "ifeq",
  "ifneq",
  "ifdef",
  "ifndef",
  "else",
  "endif",
  "include",
  "-include",
  "sinclude",
  "export",
  "unexport",
  "override",
  "define",
  "endef",
  "undefine",
  "vpath",
  "private",
]);

const makefileStreamLanguage = StreamLanguage.define<Record<string, never>>({
  name: "makefile",
  startState: () => ({}),
  token(stream) {
    if (stream.sol()) {
      if (stream.match(/^\s*#/)) {
        stream.skipToEnd();
        return "comment";
      }
      if (stream.match(/^\.[A-Z_]+(?=\s*:)/)) {
        return "meta";
      }
      if (stream.match(/^[A-Za-z0-9_./%-]+(?=\s*:(?!=))/)) {
        return "variableName.function";
      }
      if (stream.match(/^[A-Za-z_][A-Za-z0-9_.-]*(?=\s*(?::|\+|\?|!)?=)/)) {
        return "propertyName";
      }
    }
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match(/^\$[({][^)}]+[)}]/)) return "variableName";
    if (stream.match(/^\$[@<^?*+%$]/)) return "variableName";
    if (stream.peek() === '"' || stream.peek() === "'") {
      const q = stream.next()!;
      consumeQuotedString(stream, q);
      return "string";
    }
    if (stream.match(/^(?::=|::=|\+=|\?=|!=|=)/)) return "operator";
    if (stream.match(/^-?[A-Za-z_][A-Za-z0-9_-]*/)) {
      const word = stream.current();
      if (MAKEFILE_KEYWORDS.has(word)) return "keyword";
      return null;
    }
    stream.next();
    return null;
  },
});

const GRAPHQL_KEYWORDS = new Set([
  "query",
  "mutation",
  "subscription",
  "fragment",
  "on",
  "type",
  "interface",
  "union",
  "enum",
  "input",
  "scalar",
  "schema",
  "extend",
  "directive",
  "implements",
  "repeatable",
]);

const graphqlStreamLanguage = StreamLanguage.define<QuotedStringState>({
  name: "graphql",
  startState: () => ({ inBlockComment: false, inBlockString: false }),
  token(stream, state) {
    if (state.inBlockString) {
      while (!stream.eol()) {
        if (stream.match('"""')) {
          state.inBlockString = false;
          return "string";
        }
        stream.next();
      }
      return "string";
    }
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match('"""')) {
      state.inBlockString = true;
      while (!stream.eol()) {
        if (stream.match('"""')) {
          state.inBlockString = false;
          return "string";
        }
        stream.next();
      }
      return "string";
    }
    if (stream.peek() === '"') {
      stream.next();
      consumeQuotedString(stream, '"');
      return "string";
    }
    if (stream.match(/^@[A-Za-z_][A-Za-z0-9_]*/)) return "meta";
    if (stream.match(/^\$[A-Za-z_][A-Za-z0-9_]*/)) return "variableName";
    if (stream.match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/)) {
      return "number";
    }
    if (stream.match(/^(?:true|false)\b/)) return "bool";
    if (stream.match(/^null\b/)) return "null";
    if (stream.match(/^\.\.\./)) return "operator";
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const word = stream.current();
      if (GRAPHQL_KEYWORDS.has(word)) return "keyword";
      if (/^[A-Z]/.test(word)) return "typeName";
      if (stream.match(/^\s*[:(]/, false)) return "propertyName";
      return "variableName";
    }
    stream.next();
    return null;
  },
});

const NIX_KEYWORDS = new Set([
  "let",
  "in",
  "with",
  "inherit",
  "rec",
  "if",
  "then",
  "else",
  "assert",
  "import",
  "or",
  "builtins",
]);

const nixStreamLanguage = StreamLanguage.define<QuotedStringState>({
  name: "nix",
  startState: () => ({ inBlockComment: false, inBlockString: false }),
  token(stream, state) {
    if (state.inBlockComment) {
      while (!stream.eol()) {
        if (stream.match("*/")) {
          state.inBlockComment = false;
          return "comment";
        }
        stream.next();
      }
      return "comment";
    }
    if (state.inBlockString) {
      while (!stream.eol()) {
        if (stream.match("''")) {
          state.inBlockString = false;
          return "string";
        }
        stream.next();
      }
      return "string";
    }
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("/*")) {
      state.inBlockComment = true;
      while (!stream.eol()) {
        if (stream.match("*/")) {
          state.inBlockComment = false;
          return "comment";
        }
        stream.next();
      }
      return "comment";
    }
    if (stream.match("''")) {
      state.inBlockString = true;
      while (!stream.eol()) {
        if (stream.match("''")) {
          state.inBlockString = false;
          return "string";
        }
        stream.next();
      }
      return "string";
    }
    if (stream.peek() === '"') {
      stream.next();
      consumeQuotedString(stream, '"');
      return "string";
    }
    if (stream.match(/^<[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*>/)) {
      return "string";
    }
    if (stream.match(/^(?:\.\.?\/|\/)[A-Za-z0-9._/+-]+/)) {
      return "string";
    }
    if (stream.match(/^(?:0|[1-9]\d*)(?:\.\d+)?/)) return "number";
    if (stream.match(/^(?:true|false)\b/)) return "bool";
    if (stream.match(/^null\b/)) return "null";
    if (stream.match(/^(?:->|\/\/|\+\+|==|!=|<=|>=|&&|\|\||[?!=+*/<>])/)) {
      return "operator";
    }
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_'-]*/)) {
      const word = stream.current();
      if (NIX_KEYWORDS.has(word)) return "keyword";
      if (stream.match(/^\s*=/, false)) return "propertyName";
      return "variableName";
    }
    stream.next();
    return null;
  },
});

const htmlLanguageDesc =
  LanguageDescription.matchLanguageName(codemirrorLanguages, "HTML", false) ??
  null;

const EXTRA_LANGUAGE_DESCRIPTIONS: readonly LanguageDescription[] = [
  LanguageDescription.of({
    name: "JSONC",
    alias: ["jsonc"],
    extensions: ["jsonc"],
    support: new LanguageSupport(jsoncStreamLanguage),
  }),
  LanguageDescription.of({
    name: "Makefile",
    alias: ["makefile", "make", "mk", "gnumake"],
    extensions: ["mk", "mak"],
    filename: /^(?:GNU)?[Mm]akefile(?:\.[A-Za-z0-9_-]+)?$/,
    support: new LanguageSupport(makefileStreamLanguage),
  }),
  LanguageDescription.of({
    name: "GraphQL",
    alias: ["graphql", "gql"],
    extensions: ["graphql", "gql"],
    support: new LanguageSupport(graphqlStreamLanguage),
  }),
  LanguageDescription.of({
    name: "Nix",
    alias: ["nix"],
    extensions: ["nix"],
    support: new LanguageSupport(nixStreamLanguage),
  }),
  ...(htmlLanguageDesc
    ? [
        LanguageDescription.of({
          name: "Svelte",
          alias: ["svelte"],
          extensions: ["svelte"],
          load: () => htmlLanguageDesc.load(),
        }),
      ]
    : []),
];

// ---------------------------------------------------------------------------
// Language Index & Smart Resolution
// ---------------------------------------------------------------------------

const CANONICAL_META_BY_NAME: Readonly<
  Record<string, { readonly id: string; readonly label: string }>
> = {
  "C++": { id: "cpp", label: "C++" },
  "C#": { id: "csharp", label: "C#" },
  "F#": { id: "fsharp", label: "F#" },
  diff: { id: "diff", label: "Diff" },
  ProtoBuf: { id: "protobuf", label: "ProtoBuf" },
  "Properties files": { id: "ini", label: "INI" },
  "Objective-C": { id: "objc", label: "Objective-C" },
  "Objective-C++": { id: "objcpp", label: "Objective-C++" },
  "VB.NET": { id: "vbnet", label: "VB.NET" },
};

function toCanonicalLanguageMeta(desc: LanguageDescription): {
  readonly id: string;
  readonly label: string;
} {
  const override = CANONICAL_META_BY_NAME[desc.name];
  if (override) return override;
  const id = desc.name
    .toLowerCase()
    .replace(/\+/g, "p")
    .replace(/#/g, "sharp")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return { id: id || desc.name.toLowerCase(), label: desc.name };
}

const ALL_ENTRIES: readonly InternalLanguageEntry[] = [
  ...EXTRA_LANGUAGE_DESCRIPTIONS,
  ...codemirrorLanguages,
].map((desc) => {
  const meta = toCanonicalLanguageMeta(desc);
  return {
    id: meta.id,
    label: meta.label,
    desc,
  };
});

const ENTRY_BY_ID = new Map<string, InternalLanguageEntry>();
const ENTRY_BY_ALIAS = new Map<string, InternalLanguageEntry>();
const ENTRY_BY_EXT = new Map<string, InternalLanguageEntry>();

for (const entry of ALL_ENTRIES) {
  if (!ENTRY_BY_ID.has(entry.id)) {
    ENTRY_BY_ID.set(entry.id, entry);
  }
  const nameKey = entry.desc.name.toLowerCase();
  if (!ENTRY_BY_ALIAS.has(nameKey)) {
    ENTRY_BY_ALIAS.set(nameKey, entry);
  }
  if (!ENTRY_BY_ALIAS.has(entry.id)) {
    ENTRY_BY_ALIAS.set(entry.id, entry);
  }
  for (const alias of entry.desc.alias) {
    const k = alias.toLowerCase();
    if (!ENTRY_BY_ALIAS.has(k)) {
      ENTRY_BY_ALIAS.set(k, entry);
    }
  }
  for (const ext of entry.desc.extensions) {
    const k = ext.toLowerCase();
    if (k && !ENTRY_BY_EXT.has(k)) {
      ENTRY_BY_EXT.set(k, entry);
    }
  }
}

// Explicit high-signal tag aliases (fenced code blocks & short extensions)
const EXPLICIT_TAG_TO_ID: Readonly<Record<string, string>> = {
  ts: "typescript",
  typescript: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  javascript: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ecmascript: "javascript",
  node: "javascript",
  jsx: "jsx",
  py: "python",
  python: "python",
  py3: "python",
  python3: "python",
  pyw: "python",
  pyi: "python",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  c: "c",
  h: "c",
  "c++": "cpp",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  hh: "cpp",
  "c#": "csharp",
  csharp: "csharp",
  cs: "csharp",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  swift: "swift",
  rb: "ruby",
  ruby: "ruby",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  shell: "shell",
  shellscript: "shell",
  fish: "shell",
  ksh: "shell",
  env: "shell",
  dotenv: "shell",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  pwsh: "powershell",
  powershell: "powershell",
  sql: "sql",
  json: "json",
  json5: "json",
  jsonc: "jsonc",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  html: "html",
  htm: "html",
  xhtml: "html",
  xml: "xml",
  svg: "xml",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  mkd: "markdown",
  diff: "diff",
  patch: "diff",
  udiff: "diff",
  dockerfile: "dockerfile",
  docker: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  make: "makefile",
  mk: "makefile",
  gnumake: "makefile",
  cmake: "cmake",
  lua: "lua",
  proto: "protobuf",
  protobuf: "protobuf",
  graphql: "graphql",
  gql: "graphql",
  nix: "nix",
  vue: "vue",
  svelte: "svelte",
  php: "php",
  hs: "haskell",
  haskell: "haskell",
  ml: "ocaml",
  ocaml: "ocaml",
  erl: "erlang",
  erlang: "erlang",
  scala: "scala",
  clj: "clojure",
  clojure: "clojure",
  cljs: "clojurescript",
  dart: "dart",
  pl: "perl",
  perl: "perl",
  r: "r",
  jl: "julia",
  julia: "julia",
  groovy: "groovy",
  gradle: "groovy",
  fs: "fsharp",
  fsharp: "fsharp",
  "f#": "fsharp",
  wat: "webassembly",
  wast: "webassembly",
  wasm: "webassembly",
  tex: "latex",
  latex: "latex",
  ini: "ini",
  properties: "ini",
  objc: "objc",
  "objective-c": "objc",
  "objc++": "objcpp",
  "objective-c++": "objcpp",
  pug: "pug",
  jade: "pug",
  coffee: "coffeescript",
  elm: "elm",
  jinja: "jinja",
  jinja2: "jinja",
  j2: "jinja",
  liquid: "liquid",
  nginx: "nginx",
};

// Curated extension overrides (ensures .zsh, .jsonc, .mdx, .mts, etc. resolve deterministically)
const EXPLICIT_EXT_TO_ID: Readonly<Record<string, string>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  py: "python",
  pyw: "python",
  pyi: "python",
  bzl: "python",
  rs: "rust",
  go: "go",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  hh: "cpp",
  "c++": "cpp",
  "h++": "cpp",
  cs: "csharp",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  rb: "ruby",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ksh: "shell",
  env: "shell",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  sql: "sql",
  json: "json",
  json5: "json",
  jsonc: "jsonc",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  mkd: "markdown",
  diff: "diff",
  patch: "diff",
  dockerfile: "dockerfile",
  mk: "makefile",
  mak: "makefile",
  cmake: "cmake",
  lua: "lua",
  proto: "protobuf",
  graphql: "graphql",
  gql: "graphql",
  nix: "nix",
  vue: "vue",
  svelte: "svelte",
  php: "php",
  ini: "ini",
  properties: "ini",
};

const FILENAME_RULES: readonly { readonly re: RegExp; readonly id: string }[] = [
  { re: /^(?:Dockerfile|Containerfile)(?:[.-].+)?$/i, id: "dockerfile" },
  { re: /^(?:GNU)?[Mm]akefile(?:\.[A-Za-z0-9_-]+)?$/, id: "makefile" },
  { re: /^CMakeLists\.txt$/i, id: "cmake" },
  {
    re: /^\.(?:zshrc|zprofile|zshenv|zlogin|zlogout|bashrc|bash_profile|bash_aliases|profile|shrc|env(?:\.[A-Za-z0-9._-]+)?)$/i,
    id: "shell",
  },
  { re: /^(?:tsconfig|jsconfig)(?:\.[A-Za-z0-9_-]+)?\.json$/i, id: "jsonc" },
  { re: /^Cargo\.lock$/, id: "toml" },
  { re: /^(?:Gemfile|Rakefile|Brewfile|Podfile|Fastfile)$/i, id: "ruby" },
  { re: /^Jenkinsfile$/i, id: "groovy" },
  { re: /^PKGBUILD$/, id: "shell" },
  { re: /^(?:BUCK|BUILD(?:\.bazel)?)$/, id: "python" },
];

const PLAIN_TEXT_TAGS = new Set([
  "text",
  "txt",
  "plain",
  "plaintext",
  "none",
  "raw",
  "log",
  "output",
]);

function extractBasename(input: string): string {
  const cleaned = input.replace(/[\\/]+$/, "");
  const slashIdx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  return slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned;
}

function resolveInternalEntry(
  langOrPath?: string | null,
): InternalLanguageEntry | null {
  if (!langOrPath) return null;
  let raw = langOrPath.trim();
  if (!raw) return null;

  // Strip optional markdown fence / language- prefix
  raw = raw.replace(/^```+/, "").trim();
  if (/^(?:language|lang)-/i.test(raw) && !raw.includes("/") && !raw.includes("\\")) {
    raw = raw.replace(/^(?:language|lang)-/i, "").trim();
  }
  // Strip optional trailing :line or :start-end locator on file paths
  raw = raw.replace(/:\d+(?:-\d+)?$/, "").trim();
  if (!raw) return null;

  const lowerWhole = raw.toLowerCase();
  if (PLAIN_TEXT_TAGS.has(lowerWhole)) return null;

  const hasPathSep = raw.includes("/") || raw.includes("\\");

  // 1. Direct tag match when input has no path separator (handles c++, c#, vb.net, ts, jsonc, etc.)
  if (!hasPathSep) {
    const explicitTagId = EXPLICIT_TAG_TO_ID[lowerWhole];
    if (explicitTagId) {
      return ENTRY_BY_ID.get(explicitTagId) ?? null;
    }
    const exactAlias = ENTRY_BY_ALIAS.get(lowerWhole);
    if (exactAlias) return exactAlias;
  }

  // 2. Filename pattern match on basename (handles Dockerfile*, Makefile*, CMakeLists.txt, .zshrc, tsconfig.json, etc.)
  const basename = extractBasename(raw);
  if (!basename) return null;

  for (const rule of FILENAME_RULES) {
    if (rule.re.test(basename)) {
      return ENTRY_BY_ID.get(rule.id) ?? null;
    }
  }

  // Check CodeMirror LanguageDescription filename regexes
  for (const entry of ALL_ENTRIES) {
    if (entry.desc.filename && entry.desc.filename.test(basename)) {
      return entry;
    }
  }

  // 3. Extension match on basename (lowercased)
  const dotIdx = basename.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < basename.length - 1) {
    const ext = basename.slice(dotIdx + 1).toLowerCase();
    if (PLAIN_TEXT_TAGS.has(ext)) return null;
    const explicitExtId = EXPLICIT_EXT_TO_ID[ext];
    if (explicitExtId) {
      return ENTRY_BY_ID.get(explicitExtId) ?? null;
    }
    const extEntry = ENTRY_BY_EXT.get(ext);
    if (extEntry) return extEntry;
  }

  // 4. Dotfile extensionless fallback (e.g. ".gitignore" -> null, ".vimrc" -> null)
  return null;
}

export function resolveCodeLanguage(
  langOrPath?: string | null,
): CodeSurfaceLanguageInfo | null {
  const entry = resolveInternalEntry(langOrPath);
  if (!entry) return null;
  return { id: entry.id, label: entry.label };
}

// ---------------------------------------------------------------------------
// Language Load Cache + Bounded LRU Token Cache
// ---------------------------------------------------------------------------

const loadedSupportById = new Map<string, LanguageSupport>();
const loadingPromiseById = new Map<string, Promise<LanguageSupport | null>>();
const failedLanguageIds = new Set<string>();
const tokenLruCache = new Map<string, CachedTokenEntry>();

// Pre-register any descriptors that already carry synchronous LanguageSupport
for (const entry of ALL_ENTRIES) {
  if (entry.desc.support) {
    loadedSupportById.set(entry.id, entry.desc.support);
  }
}

function getLoadedSupport(entry: InternalLanguageEntry): LanguageSupport | null {
  const cached = loadedSupportById.get(entry.id);
  if (cached) return cached;
  if (entry.desc.support) {
    loadedSupportById.set(entry.id, entry.desc.support);
    return entry.desc.support;
  }
  return null;
}

function loadEntrySupport(
  entry: InternalLanguageEntry,
): Promise<LanguageSupport | null> {
  const cached = getLoadedSupport(entry);
  if (cached) return Promise.resolve(cached);

  const inFlight = loadingPromiseById.get(entry.id);
  if (inFlight) return inFlight;

  const promise = entry.desc
    .load()
    .then((support) => {
      loadedSupportById.set(entry.id, support);
      failedLanguageIds.delete(entry.id);
      loadingPromiseById.delete(entry.id);
      return support;
    })
    .catch(() => {
      failedLanguageIds.add(entry.id);
      loadingPromiseById.delete(entry.id);
      return null;
    });

  loadingPromiseById.set(entry.id, promise);
  return promise;
}

export function isLanguageLoaded(langOrPath?: string | null): boolean {
  const entry = resolveInternalEntry(langOrPath);
  if (!entry) return false;
  return getLoadedSupport(entry) !== null;
}

/**
 * Dual 32-bit FNV-1a hash for fast, low-collision LRU cache keying.
 * Exact string equality is still checked on lookup so collisions cannot leak.
 */
function hashCodeString(code: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function makeCacheKey(langId: string, code: string): string {
  return `${langId}:${code.length}:${hashCodeString(code)}`;
}

function lruGetTokens(
  key: string,
  code: string,
): readonly HighlightTokenLine[] | null {
  const hit = tokenLruCache.get(key);
  if (!hit || hit.code !== code) return null;
  tokenLruCache.delete(key);
  tokenLruCache.set(key, hit);
  return hit.lines;
}

function lruSetTokens(
  key: string,
  code: string,
  lines: readonly HighlightTokenLine[],
): void {
  if (code.length > HIGHLIGHT_LRU_MAX_CHARS) return;
  if (tokenLruCache.has(key)) {
    tokenLruCache.delete(key);
  }
  tokenLruCache.set(key, { code, lines });
  while (tokenLruCache.size > HIGHLIGHT_LRU_MAX_ENTRIES) {
    const oldestKey = tokenLruCache.keys().next().value;
    if (oldestKey === undefined) break;
    tokenLruCache.delete(oldestKey);
  }
}

export function clearHighlightTokenCache(): void {
  tokenLruCache.clear();
}

// ---------------------------------------------------------------------------
// Core Lezer Tree -> HighlightTokenLine[] Tokenizer
// ---------------------------------------------------------------------------

function appendSegmentAcrossLines(
  lines: HighlightToken[][],
  segment: string,
  cls: HighlightTokenClass,
): void {
  if (segment.length === 0) return;
  let start = 0;
  while (start <= segment.length) {
    const nlIdx = segment.indexOf("\n", start);
    const part =
      nlIdx === -1 ? segment.slice(start) : segment.slice(start, nlIdx);
    if (part.length > 0) {
      const currentLine = lines[lines.length - 1]!;
      const prev = currentLine[currentLine.length - 1];
      if (prev && prev.cls === cls) {
        currentLine[currentLine.length - 1] = {
          text: prev.text + part,
          cls,
        };
      } else {
        currentLine.push({ text: part, cls });
      }
    }
    if (nlIdx === -1) break;
    lines.push([]);
    start = nlIdx + 1;
  }
}

function tokenizeSnippetWithParser(
  snippet: string,
  parser: Parser,
): readonly HighlightTokenLine[] {
  if (snippet.length === 0) return [[]];
  const lines: HighlightToken[][] = [[]];
  const tree = parser.parse(snippet);
  let pos = 0;

  highlightTree(tree, metisTagHighlighter, (rawFrom, rawTo, classes) => {
    const from = Math.max(pos, Math.min(rawFrom, snippet.length));
    const to = Math.max(from, Math.min(rawTo, snippet.length));
    if (from > pos) {
      appendSegmentAcrossLines(lines, snippet.slice(pos, from), "plain");
    }
    if (to > from) {
      const cls = pickTokenClass(classes);
      appendSegmentAcrossLines(lines, snippet.slice(from, to), cls);
      pos = to;
    }
  });

  if (pos < snippet.length) {
    appendSegmentAcrossLines(lines, snippet.slice(pos), "plain");
  }

  return lines;
}

/**
 * Finds a safe `\n` cutoff index so huge files (>300 KB or >5,000 lines)
 * highlight only a bounded prefix while keeping exact 1:1 line count parity
 * for the plain suffix.
 *
 * Returns:
 * - `null` when the entire file fits within bounds
 * - `-1` when even line 1 exceeds `HIGHLIGHT_MAX_CHARS` (e.g. minified bundle)
 * - `>= 0` index of the `\n` separating highlighted prefix and plain suffix
 */
function findSafeHighlightCutoff(code: string): number | null {
  const maxScan = Math.min(code.length, HIGHLIGHT_MAX_CHARS);
  let lineCount = 1;
  let lastNl = -1;

  for (let i = 0; i < maxScan; i += 1) {
    if (code.charCodeAt(i) === 10) {
      if (lineCount >= HIGHLIGHT_MAX_LINES) {
        return i;
      }
      lastNl = i;
      lineCount += 1;
    }
  }

  if (code.length <= HIGHLIGHT_MAX_CHARS) {
    return null;
  }
  return lastNl;
}

function tokenizeCodeWithSupport(
  code: string,
  langId: string,
  support: LanguageSupport,
): readonly HighlightTokenLine[] {
  const canCache = code.length <= HIGHLIGHT_LRU_MAX_CHARS;
  const cacheKey = canCache ? makeCacheKey(langId, code) : "";
  if (canCache) {
    const cached = lruGetTokens(cacheKey, code);
    if (cached) return cached;
  }

  let lines: readonly HighlightTokenLine[];
  try {
    const cutoff = findSafeHighlightCutoff(code);
    if (cutoff === null) {
      lines = tokenizeSnippetWithParser(code, support.language.parser);
    } else if (cutoff === -1) {
      lines = toPlainTokenLines(code);
    } else {
      const prefixLines = tokenizeSnippetWithParser(
        code.slice(0, cutoff),
        support.language.parser,
      );
      const suffixLines = toPlainTokenLines(code.slice(cutoff + 1));
      lines = [...prefixLines, ...suffixLines];
    }
  } catch {
    lines = toPlainTokenLines(code);
  }

  if (canCache) {
    lruSetTokens(cacheKey, code, lines);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Public Port API
// ---------------------------------------------------------------------------

export function highlightLinesSync(
  code: string,
  langOrPath?: string | null,
): readonly HighlightTokenLine[] | null {
  const entry = resolveInternalEntry(langOrPath);
  if (!entry) return null;
  const support = getLoadedSupport(entry);
  if (!support) return null;
  return tokenizeCodeWithSupport(code, entry.id, support);
}

export async function preloadLanguage(
  langOrPath?: string | null,
): Promise<boolean> {
  const entry = resolveInternalEntry(langOrPath);
  if (!entry) return false;
  const support = await loadEntrySupport(entry);
  return support !== null;
}

export async function highlightLines(
  code: string,
  langOrPath?: string | null,
): Promise<readonly HighlightTokenLine[]> {
  const entry = resolveInternalEntry(langOrPath);
  if (!entry) return toPlainTokenLines(code);
  const support = await loadEntrySupport(entry);
  if (!support) return toPlainTokenLines(code);
  return tokenizeCodeWithSupport(code, entry.id, support);
}

export const lezerCodeSurfacePort: CodeSurfacePort = {
  resolveLanguage: resolveCodeLanguage,
  highlightLinesSync,
  highlightLines,
  preloadLanguage,
};

// ---------------------------------------------------------------------------
// React Hook
// ---------------------------------------------------------------------------

export function useHighlightedCodeLines(
  code: string,
  langOrPath?: string | null,
  enabled = true,
): UseHighlightedCodeLinesResult {
  const langInfo = useMemo(
    () => (enabled ? resolveCodeLanguage(langOrPath) : null),
    [enabled, langOrPath],
  );
  const [loadTick, setLoadTick] = useState(0);

  const syncLines = useMemo(() => {
    if (!enabled || !langInfo) return null;
    void loadTick;
    return highlightLinesSync(code, langInfo.id);
  }, [code, enabled, langInfo, loadTick]);

  const plainLines = useMemo(
    () => (syncLines !== null ? null : toPlainTokenLines(code)),
    [code, syncLines],
  );

  useEffect(() => {
    if (!enabled || !langInfo || syncLines !== null) return;
    if (failedLanguageIds.has(langInfo.id)) return;
    let cancelled = false;
    void preloadLanguage(langInfo.id).then(() => {
      if (!cancelled) {
        setLoadTick((n) => n + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, langInfo, syncLines]);

  const isHighlighting = Boolean(
    enabled &&
      langInfo !== null &&
      syncLines === null &&
      !failedLanguageIds.has(langInfo.id),
  );

  return {
    lines: syncLines ?? plainLines ?? toPlainTokenLines(code),
    languageLabel: langInfo?.label ?? null,
    isHighlighting,
  };
}
