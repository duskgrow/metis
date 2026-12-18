import assert from "node:assert/strict";
import test from "node:test";
import type { MessageItem } from "../renderer/bridge/types.ts";
import {
  formatElapsed,
  nextElapsedTickDelayMs,
  resolveActiveAssistantIndex,
} from "../renderer/components/turn-timer-utils.ts";

function makeMsg(overrides: Partial<MessageItem>): MessageItem {
  return {
    id: "m-1",
    seq: 1,
    role: "assistant",
    content: "ok",
    timestamp: "12:00",
    ...overrides,
  };
}

test("formatElapsed formats live ticking durations in calm whole seconds", () => {
  assert.equal(formatElapsed(-500, { live: true }), "0s");
  assert.equal(formatElapsed(0, { live: true }), "0s");
  assert.equal(formatElapsed(450, { live: true }), "0s");
  assert.equal(formatElapsed(999, { live: true }), "0s");
  assert.equal(formatElapsed(1000, { live: true }), "1s");
  assert.equal(formatElapsed(12_890, { live: true }), "12s");
  assert.equal(formatElapsed(59_999, { live: true }), "59s");
  assert.equal(formatElapsed(60_000, { live: true }), "1m");
  assert.equal(formatElapsed(65_400, { live: true }), "1m 5s");
  assert.equal(formatElapsed(3_600_000, { live: true }), "1h");
  assert.equal(formatElapsed(3_720_000, { live: true }), "1h 2m");
  assert.equal(formatElapsed(Number.NaN, { live: true }), "0s");
});

test("formatElapsed formats completed turn durations with <1s for positive sub-second turns", () => {
  assert.equal(formatElapsed(0), "0s");
  assert.equal(formatElapsed(1), "<1s");
  assert.equal(formatElapsed(420), "<1s");
  assert.equal(formatElapsed(999), "<1s");
  assert.equal(formatElapsed(1000), "1s");
  assert.equal(formatElapsed(12_900), "12s");
  assert.equal(formatElapsed(65_000), "1m 5s");
  assert.equal(formatElapsed(3_720_000), "1h 2m");
});

test("nextElapsedTickDelayMs aligns ticks to the next whole-second boundary", () => {
  const origin = 1_700_000_000_250;
  // Exactly on origin -> wait full 1000ms
  assert.equal(nextElapsedTickDelayMs(origin, origin), 1000);
  // 120ms past boundary -> wait 880ms
  assert.equal(nextElapsedTickDelayMs(origin + 120, origin), 880);
  // 999ms past boundary -> wait 1ms
  assert.equal(nextElapsedTickDelayMs(origin + 999, origin), 1);
  // 2000ms past origin (exact boundary) -> wait 1000ms
  assert.equal(nextElapsedTickDelayMs(origin + 2000, origin), 1000);
  // 2350ms past origin -> wait 650ms
  assert.equal(nextElapsedTickDelayMs(origin + 2350, origin), 650);
  // Clock skew where origin is in the future -> calm 1000ms
  assert.equal(nextElapsedTickDelayMs(origin - 300, origin), 1000);
});

test("resolveActiveAssistantIndex guards against marking completed turns or pre-systemContext turns active", () => {
  // Idle session -> never active
  assert.equal(
    resolveActiveAssistantIndex(
      [
        makeMsg({ id: "u1", role: "user", content: "hi" }),
        makeMsg({ id: "a1", role: "assistant", streaming: true }),
      ],
      false,
    ),
    -1,
  );

  // Actively streaming turn -> active
  assert.equal(
    resolveActiveAssistantIndex(
      [
        makeMsg({ id: "u1", role: "user", content: "hi" }),
        makeMsg({ id: "a1", role: "assistant", streaming: true }),
      ],
      true,
    ),
    1,
  );

  // In-progress assistant turn without elapsedMs (e.g. waiting on approval) -> active
  assert.equal(
    resolveActiveAssistantIndex(
      [
        makeMsg({ id: "u1", role: "user", content: "run cmd" }),
        makeMsg({ id: "a1", role: "assistant", streaming: false }),
      ],
      true,
    ),
    1,
  );

  // Trailing approval receipt after in-progress assistant turn -> still active
  assert.equal(
    resolveActiveAssistantIndex(
      [
        makeMsg({ id: "u1", role: "user", content: "run cmd" }),
        makeMsg({ id: "a1", role: "assistant", streaming: false }),
        makeMsg({
          id: "r1",
          role: "user",
          receipt: {
            kind: "approval",
            decision: "allow",
            hostLabel: "本机",
          },
        }),
      ],
      true,
    ),
    1,
  );

  // Completed assistant turn (elapsedMs set, !streaming) when session becomes busy -> NOT active
  assert.equal(
    resolveActiveAssistantIndex(
      [
        makeMsg({ id: "u1", role: "user", content: "first" }),
        makeMsg({
          id: "a1",
          role: "assistant",
          streaming: false,
          elapsedMs: 4200,
        }),
      ],
      true,
    ),
    -1,
  );

  // Assistant turn followed by non-receipt systemContext ("子代理通知") -> NEVER active
  assert.equal(
    resolveActiveAssistantIndex(
      [
        makeMsg({ id: "u1", role: "user", content: "spawn subagent" }),
        makeMsg({
          id: "a1",
          role: "assistant",
          streaming: false,
          elapsedMs: 3100,
        }),
        makeMsg({
          id: "sc1",
          role: "user",
          systemContext: {
            label: "子代理通知 · Worker 1",
            detail: "completed",
          },
        }),
      ],
      true,
    ),
    -1,
  );

  // Even without elapsedMs on prior assistant, a trailing systemContext blocks reopening it
  assert.equal(
    resolveActiveAssistantIndex(
      [
        makeMsg({ id: "u1", role: "user", content: "spawn subagent" }),
        makeMsg({ id: "a1", role: "assistant", streaming: false }),
        makeMsg({
          id: "sc1",
          role: "user",
          systemContext: {
            label: "子代理通知 · Worker 1",
            detail: "completed",
          },
        }),
      ],
      true,
    ),
    -1,
  );

  // New assistant turn created AFTER systemContext IS active
  assert.equal(
    resolveActiveAssistantIndex(
      [
        makeMsg({ id: "u1", role: "user", content: "spawn subagent" }),
        makeMsg({
          id: "a1",
          role: "assistant",
          streaming: false,
          elapsedMs: 3100,
        }),
        makeMsg({
          id: "sc1",
          role: "user",
          systemContext: {
            label: "子代理通知 · Worker 1",
            detail: "completed",
          },
        }),
        makeMsg({ id: "a2", role: "assistant", streaming: true }),
      ],
      true,
    ),
    3,
  );

  // Trailing user message waiting for next assistant message -> NOT active
  assert.equal(
    resolveActiveAssistantIndex(
      [
        makeMsg({ id: "u1", role: "user", content: "first" }),
        makeMsg({ id: "a1", role: "assistant", elapsedMs: 1200 }),
        makeMsg({ id: "u2", role: "user", content: "second" }),
      ],
      true,
    ),
    -1,
  );
});
