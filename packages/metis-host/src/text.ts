import { TextDecoder } from "node:util";

// JSON escaping can expand one input byte to six. Keeping text below this
// bound also keeps its response within the Rust client's 4 MiB envelope limit.
export const MAX_TEXT_BYTES = 512 * 1024;

export class TextBudgetExceededError extends Error {
  readonly limitBytes: number;
  readonly actualBytes?: number;

  constructor(limitBytes: number, actualBytes?: number, message?: string) {
    super(message ?? `text exceeds the ${limitBytes}-byte limit`);
    this.name = "TextBudgetExceededError";
    this.limitBytes = limitBytes;
    if (actualBytes !== undefined) {
      this.actualBytes = actualBytes;
    }
  }
}

export interface DecodedTextPrefix {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
  readonly isBinary: boolean;
}

export function assertTextBudget(
  byteLength: number,
  limitBytes: number = MAX_TEXT_BYTES,
): void {
  if (byteLength > limitBytes) {
    throw new TextBudgetExceededError(limitBytes, byteLength);
  }
}

export function decodeText(
  bytes: Uint8Array,
  limitBytes: number = MAX_TEXT_BYTES,
): string {
  assertTextBudget(bytes.byteLength, limitBytes);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function utf8SequenceLength(lead: number): number {
  if (lead <= 0x7f) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

function validSecondUtf8Byte(lead: number, second: number): boolean {
  if (lead === 0xe0) return second >= 0xa0 && second <= 0xbf;
  if (lead === 0xed) return second >= 0x80 && second <= 0x9f;
  if (lead === 0xf0) return second >= 0x90 && second <= 0xbf;
  if (lead === 0xf4) return second >= 0x80 && second <= 0x8f;
  return (second & 0xc0) === 0x80;
}

function trimIncompleteUtf8Tail(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength;
  if (len === 0) return bytes;

  // At most 3 trailing bytes can belong to a split multi-byte UTF-8 codepoint.
  let continuationCount = 0;
  while (
    continuationCount < 3
    && continuationCount < len
    && (bytes[len - 1 - continuationCount]! & 0xc0) === 0x80
  ) {
    continuationCount += 1;
  }

  const leadIndex = len - 1 - continuationCount;
  if (leadIndex < 0) return bytes;

  const lead = bytes[leadIndex]!;
  const expectedLen = utf8SequenceLength(lead);
  if (expectedLen === 0) return bytes;

  const actualLen = continuationCount + 1;
  if (actualLen >= expectedLen) return bytes;

  if (continuationCount >= 1 && !validSecondUtf8Byte(lead, bytes[leadIndex + 1]!)) {
    return bytes;
  }

  return bytes.subarray(0, leadIndex);
}

export function decodeTextPrefix(
  buf: Uint8Array,
  maxBytes: number = MAX_TEXT_BYTES,
  totalBytes: number = buf.byteLength,
): DecodedTextPrefix {
  const limit = Math.max(0, Math.floor(maxBytes));
  const effectiveTotal = Math.max(totalBytes, buf.byteLength);
  const clipped = buf.byteLength > limit ? buf.subarray(0, limit) : buf;
  const cutMidStream = buf.byteLength > limit || effectiveTotal > buf.byteLength;

  if (clipped.includes(0)) {
    return {
      text: "",
      truncated: false,
      totalBytes: effectiveTotal,
      isBinary: true,
    };
  }

  const candidate = cutMidStream ? trimIncompleteUtf8Tail(clipped) : clipped;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(candidate);
    return {
      text,
      truncated: candidate.byteLength < effectiveTotal,
      totalBytes: effectiveTotal,
      isBinary: false,
    };
  } catch {
    return {
      text: "",
      truncated: false,
      totalBytes: effectiveTotal,
      isBinary: true,
    };
  }
}
