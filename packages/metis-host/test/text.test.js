import assert from "node:assert/strict";
import test from "node:test";

import {
  assertTextBudget,
  decodeText,
  decodeTextPrefix,
  MAX_TEXT_BYTES,
  TextBudgetExceededError,
} from "../lib/text.js";

test("Host text decoding rejects invalid UTF-8", () => {
  assert.throws(() => decodeText(Uint8Array.of(0xff)), TypeError);
});

test("Host text decoding enforces its wire budget with a typed error", () => {
  assert.throws(
    () => decodeText(new Uint8Array(MAX_TEXT_BYTES + 1)),
    (error) => {
      assert.ok(error instanceof TextBudgetExceededError);
      assert.match(error.message, /text exceeds/u);
      assert.equal(error.limitBytes, MAX_TEXT_BYTES);
      assert.equal(error.actualBytes, MAX_TEXT_BYTES + 1);
      return true;
    },
  );
  assert.throws(
    () => assertTextBudget(101, 100),
    (error) => {
      assert.ok(error instanceof TextBudgetExceededError);
      assert.equal(error.limitBytes, 100);
      assert.equal(error.actualBytes, 101);
      return true;
    },
  );
});

test("decodeTextPrefix trims cleanly at multi-byte UTF-8 boundaries", () => {
  const sample = Buffer.from("aé中😀z", "utf8");
  // Byte layout: a(1) + é(2) + 中(3) + 😀(4) + z(1) = 11 bytes.
  assert.equal(sample.byteLength, 11);

  assert.deepEqual(decodeTextPrefix(sample, 11), {
    text: "aé中😀z",
    truncated: false,
    totalBytes: 11,
    isBinary: false,
  });
  // Cut inside 2-byte 'é' (1 byte of 2)
  assert.deepEqual(decodeTextPrefix(sample, 2), {
    text: "a",
    truncated: true,
    totalBytes: 11,
    isBinary: false,
  });
  // Cut inside 3-byte '中' (1 or 2 bytes of 3)
  assert.deepEqual(decodeTextPrefix(sample, 4), {
    text: "aé",
    truncated: true,
    totalBytes: 11,
    isBinary: false,
  });
  assert.deepEqual(decodeTextPrefix(sample, 5), {
    text: "aé",
    truncated: true,
    totalBytes: 11,
    isBinary: false,
  });
  // Cut inside 4-byte '😀' (1, 2, or 3 bytes of 4)
  for (const limit of [7, 8, 9]) {
    assert.deepEqual(decodeTextPrefix(sample, limit), {
      text: "aé中",
      truncated: true,
      totalBytes: 11,
      isBinary: false,
    });
  }
  assert.deepEqual(decodeTextPrefix(sample, 10), {
    text: "aé中😀",
    truncated: true,
    totalBytes: 11,
    isBinary: false,
  });
});

test("decodeTextPrefix handles streaming cuts where caller provides larger totalBytes", () => {
  const full = Buffer.from("中文😀", "utf8");
  // Simulate streaming reader that stopped after 8 bytes (mid-emoji) out of 10 total.
  const partial = full.subarray(0, 8);
  assert.deepEqual(decodeTextPrefix(partial, 8, full.byteLength), {
    text: "中文",
    truncated: true,
    totalBytes: 10,
    isBinary: false,
  });
});

test("decodeTextPrefix detects NUL bytes and invalid UTF-8 as binary", () => {
  const withNul = Buffer.from([0x61, 0x00, 0x62]);
  assert.deepEqual(decodeTextPrefix(withNul, 10), {
    text: "",
    truncated: false,
    totalBytes: 3,
    isBinary: true,
  });

  const invalidUtf8 = Buffer.from([0x61, 0xff, 0xfe]);
  assert.deepEqual(decodeTextPrefix(invalidUtf8, 10), {
    text: "",
    truncated: false,
    totalBytes: 3,
    isBinary: true,
  });

  // Invalid surrogate lead + second byte right at cut boundary must still be flagged as binary.
  const surrogatePrefix = Buffer.from([0x61, 0xed, 0xa0, 0x80]);
  assert.deepEqual(decodeTextPrefix(surrogatePrefix, 3), {
    text: "",
    truncated: false,
    totalBytes: 4,
    isBinary: true,
  });
});
