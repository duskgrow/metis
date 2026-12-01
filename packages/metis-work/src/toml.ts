/**
 * Strict TOML subset used by item and cycle files.
 *
 * The ledger used to parse a hand-rolled, block-oriented dialect and had to
 * guess where an item ended. Items are now one file each, so the grammar can
 * stay small and fail closed: flat keys, strings, integers, booleans and
 * arrays of those. Unknown syntax is an error, not a silently ignored line.
 */

export type TomlScalar = string | number | boolean;
export type TomlValue = TomlScalar | TomlValue[];
export type TomlRecord = Record<string, TomlValue>;

export class TomlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TomlError";
  }
}

function stripComment(line: string): string {
  let quote: "\"" | "'" | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote === "\"") {
      if (char === "\\") index += 1;
      else if (char === "\"") quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "#") return line.slice(0, index);
    if (char === "\"" || char === "'") quote = char;
  }
  return line;
}

function bracketsBalanced(text: string): boolean {
  let depth = 0;
  let quote: "\"" | "'" | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote === "\"") {
      if (char === "\\") index += 1;
      else if (char === "\"") quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "\"" || char === "'") quote = char;
    else if (char === "[") depth += 1;
    else if (char === "]") depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: "\"" | "'" | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote === "\"") {
      if (char === "\\") index += 1;
      else if (char === "\"") quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "\"" || char === "'") quote = char;
    else if (char === "[") depth += 1;
    else if (char === "]") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail !== "") parts.push(tail);
  return parts;
}

function parseScalar(raw: string): TomlScalar {
  const value = raw.trim();
  if (value === "") throw new TomlError("empty value");
  if (value.startsWith("\"")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new TomlError(`invalid string: ${value}`);
    }
    if (typeof parsed !== "string") throw new TomlError(`invalid string: ${value}`);
    return parsed;
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new TomlError(`invalid literal: ${value}`);
    return value.slice(1, -1);
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  throw new TomlError(`unsupported value: ${value}`);
}

function parseArray(raw: string): TomlValue[] {
  const value = raw.trim();
  if (!value.startsWith("[") || !value.endsWith("]")) {
    throw new TomlError(`invalid array: ${value}`);
  }
  if (!bracketsBalanced(value)) throw new TomlError(`unterminated array: ${value}`);
  const inner = value.slice(1, -1).trim();
  if (inner === "") return [];
  return splitTopLevel(inner).map((part) => {
    const trimmed = part.trim();
    if (trimmed.startsWith("[")) return parseArray(trimmed);
    return parseScalar(trimmed);
  });
}

function parseValue(raw: string): TomlValue {
  const value = raw.trim();
  return value.startsWith("[") ? parseArray(value) : parseScalar(value);
}

export function parseToml(text: string): TomlRecord {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const record: TomlRecord = {};
  let pending: { key: string; parts: string[] } | null = null;

  for (const rawLine of source.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (pending !== null) {
      if (line !== "") pending.parts.push(line);
      const joined = pending.parts.join(" ");
      if (!bracketsBalanced(joined)) continue;
      record[pending.key] = parseValue(joined);
      pending = null;
      continue;
    }
    if (line === "") continue;
    if (line.startsWith("[")) {
      throw new TomlError(`tables are not supported: ${line}`);
    }
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match === null) throw new TomlError(`invalid line: ${rawLine}`);
    const key = match[1];
    const value = match[2];
    if (key === undefined || value === undefined) throw new TomlError(`invalid line: ${rawLine}`);
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      throw new TomlError(`duplicate key: ${key}`);
    }
    if (value.trim() === "") throw new TomlError(`missing value for ${key}`);
    if (value.trim().startsWith("[") && !bracketsBalanced(value)) {
      pending = { key, parts: [value.trim()] };
      continue;
    }
    record[key] = parseValue(value);
  }

  if (pending !== null) throw new TomlError(`unterminated array: ${pending.key}`);
  return record;
}

export function formatTomlValue(value: TomlValue): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return `[${value.map((entry) => formatTomlValue(entry)).join(", ")}]`;
}

/**
 * Replace one key in place, or insert it after `id`. Comments, ordering and
 * every other line survive. The file's original line ending is preserved, so a
 * Windows checkout does not turn a one-line decision into a whole-file diff.
 */
export function setTomlLine(text: string, key: string, value: TomlValue): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const pattern = new RegExp(`^\\s*${key}\\s*=`);
  const replacement = `${key} = ${formatTomlValue(value)}`;

  const existing = lines.findIndex((line) => pattern.test(line));
  if (existing >= 0) {
    lines[existing] = replacement;
    return lines.join(eol);
  }

  const idLine = lines.findIndex((line) => /^\s*id\s*=/.test(line));
  const insertAt = idLine >= 0 ? idLine + 1 : lines.findIndex((line) => line.trim() === "");
  if (insertAt < 0) lines.push(replacement);
  else lines.splice(insertAt, 0, replacement);
  return lines.join(eol);
}

export function getTomlValue(record: TomlRecord, key: string): TomlValue | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}
