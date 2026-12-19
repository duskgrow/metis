import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TunnelKeepaliveSocket } from "@metis/protocol/tunnel";
import { loadOrCreateNodeIdentity } from "../dist/node-identity.js";
import {
  startNodeTunnelClient,
  type TunnelSessionDuplex,
} from "../dist/tunnel.js";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const TEST_REGISTER = {
  nodeId: "resilience-node",
  name: "Resilience Node",
  platform: "linux",
  arch: "x64",
  dshVersion: "0.2.2-rc.5",
  metisVersion: "0.1.0",
} as const;

function createMockSessionDuplex(options: {
  readonly hangConnect?: boolean;
  readonly connectError?: Error;
} = {}): {
  readonly duplex: TunnelSessionDuplex;
  readonly pushInbound: (chunk: Uint8Array) => void;
  readonly closeSocket: () => void;
  readonly isDestroyed: () => boolean;
} {
  const emitter = new EventEmitter();
  const queue: Uint8Array[] = [];
  let sourceEnded = false;
  let notify: (() => void) | undefined;
  let destroyed = false;

  const socket: TunnelKeepaliveSocket = {
    readyState: 1,
    ping: () => {},
    terminate: () => {
      destroyed = true;
    },
    on: (event, listener) => emitter.on(event, listener),
    off: (event, listener) => emitter.off(event, listener),
    addEventListener: (type, listener) => emitter.once(type, listener),
  };

  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          while (queue.length === 0 && !sourceEnded) {
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
          }
          if (queue.length > 0) {
            return { done: false, value: queue.shift()! };
          }
          return { done: true, value: undefined };
        },
      };
    },
  };

  const duplex: TunnelSessionDuplex = {
    source,
    sink: async (input) => {
      for await (const _chunk of input) {
        if (destroyed) return;
      }
    },
    socket,
    destroy: () => {
      destroyed = true;
      sourceEnded = true;
      notify?.();
      notify = undefined;
    },
    connected: () => {
      if (options.connectError) return Promise.reject(options.connectError);
      if (options.hangConnect) return new Promise<void>(() => {});
      return Promise.resolve();
    },
  };

  return {
    duplex,
    pushInbound: (chunk) => {
      queue.push(chunk);
      notify?.();
      notify = undefined;
    },
    closeSocket: () => {
      sourceEnded = true;
      notify?.();
      notify = undefined;
      emitter.emit("close");
    },
    isDestroyed: () => destroyed,
  };
}

function mockChallengeFetch(): typeof globalThis.fetch {
  return async () =>
    new Response(JSON.stringify({ challenge: "test-challenge-nonce" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
}

test("node identity is generated once and persisted in METIS_HOME", () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-node-identity-"));
  const file = join(dir, "node-identity.json");
  try {
    const first = loadOrCreateNodeIdentity(file);
    const second = loadOrCreateNodeIdentity(file);
    assert.deepEqual(second, first);
    const persisted = JSON.parse(readFileSync(file, "utf8")) as {
      version?: number;
    };
    assert.equal(persisted.version, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed hub URL is reported and retried without an unhandled rejection", async () => {
  const reported: Error[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const client = startNodeTunnelClient({
    hubUrl: "not-a-url",
    register: {
      nodeId: "invalid-url-node",
      name: "Invalid URL Node",
      platform: "linux",
      arch: "x64",
      dshVersion: "0.2.2-rc.5",
      metisVersion: "0.1.0",
    },
    localOrigin: () => undefined,
    onError: (error) => reported.push(error),
  });

  try {
    for (
      let i = 0;
      i < 100 && reported.length === 0 && unhandled.length === 0;
      i++
    ) {
      await sleep(10);
    }
    client.close();
    await sleep(20);
    assert.deepEqual(unhandled, []);
    assert.match(reported[0]?.message ?? "", /Invalid URL/u);
  } finally {
    client.close();
    process.off("unhandledRejection", onUnhandled);
  }
});

test("yamux muxer fault while WS stays open tears down session and triggers reconnect", async () => {
  const sessions: ReturnType<typeof createMockSessionDuplex>[] = [];
  const statuses: boolean[] = [];

  const client = startNodeTunnelClient({
    hubUrl: "http://127.0.0.1:4780",
    register: TEST_REGISTER,
    localOrigin: () => "http://127.0.0.1:4790",
    fetch: mockChallengeFetch(),
    sleep: async () => {},
    connectWs: () => {
      const mock = createMockSessionDuplex();
      sessions.push(mock);
      return mock.duplex;
    },
    onStatusChange: (online) => statuses.push(online),
  });

  try {
    for (let i = 0; i < 50 && sessions.length < 1; i++) await sleep(5);
    assert.equal(sessions.length, 1);
    for (let i = 0; i < 50 && statuses.length < 1; i++) await sleep(5);
    assert.equal(statuses[0], true);

    // Inject an invalid yamux frame WITHOUT emitting socket 'close' (simulating
    // an OPEN WebSocket whose yamux muxer has died).
    sessions[0]!.pushInbound(new Uint8Array([0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));

    for (let i = 0; i < 100 && sessions.length < 2; i++) await sleep(5);
    assert.equal(sessions[0]!.isDestroyed(), true, "dead muxer must immediately destroy underlying WS");
    assert.equal(sessions.length >= 2, true, "client must reconnect after muxer teardown");
    assert.equal(statuses[1], false);
    assert.equal(statuses[2], true);
  } finally {
    client.close();
  }
});

test("stalled challenge fetch and WS handshake both time out within handshakeTimeoutMs", async () => {
  // 1. Stalled challenge fetch aborts via handshakeTimeoutMs
  const challengeErrors: Error[] = [];
  const fetchClient = startNodeTunnelClient({
    hubUrl: "http://127.0.0.1:4780",
    register: TEST_REGISTER,
    localOrigin: () => "http://127.0.0.1:4790",
    handshakeTimeoutMs: 40,
    sleep: async () => sleep(10),
    fetch: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      }),
    onError: (err) => challengeErrors.push(err),
  });

  try {
    for (let i = 0; i < 100 && challengeErrors.length === 0; i++) await sleep(10);
    assert.ok(challengeErrors.length >= 1, "stalled challenge fetch must time out");
  } finally {
    fetchClient.close();
  }

  // 2. Stalled WS connected() aborts via handshakeTimeoutMs and destroys duplex
  const wsErrors: Error[] = [];
  const wsMocks: ReturnType<typeof createMockSessionDuplex>[] = [];
  let seenHandshakeTimeout = 0;
  const wsClient = startNodeTunnelClient({
    hubUrl: "http://127.0.0.1:4780",
    register: TEST_REGISTER,
    localOrigin: () => "http://127.0.0.1:4790",
    handshakeTimeoutMs: 40,
    fetch: mockChallengeFetch(),
    sleep: async () => sleep(10),
    connectWs: (_url, opts) => {
      seenHandshakeTimeout = opts.handshakeTimeout;
      const mock = createMockSessionDuplex({ hangConnect: true });
      wsMocks.push(mock);
      return mock.duplex;
    },
    onError: (err) => wsErrors.push(err),
  });

  try {
    for (let i = 0; i < 100 && wsErrors.length === 0; i++) await sleep(10);
    assert.equal(seenHandshakeTimeout, 40);
    assert.ok(wsErrors.length >= 1);
    assert.match(wsErrors[0]!.message, /timed out/u);
    assert.equal(wsMocks[0]!.isDestroyed(), true);
  } finally {
    wsClient.close();
  }
});

test("smart reconnect uses fast-reconnect after healthy sessions and jittered exponential backoff when flapping", async () => {
  let nowMs = 100_000;
  const recordedDelays: number[] = [];
  const sessions: ReturnType<typeof createMockSessionDuplex>[] = [];
  let attempt = 0;

  // deterministic sequence of scenarios:
  // attempt 0: connects, stays healthy for 20_000ms (>= 15_000ms), then drops -> fast reconnect [50, 200] -> with random=0.5 => 125ms
  // attempt 1: connects, drops rapidly after 500ms (< 15_000ms) -> backoff #0: cap=1000, equal jitter(0.5)=750ms
  // attempt 2: handshake fails immediately -> backoff #1: cap=2000, equal jitter(0.5)=1500ms
  // attempt 3: handshake fails immediately -> backoff #2: cap=4000, equal jitter(0.5)=3000ms
  // attempt 4: connects, stays healthy for 16_000ms (>= 15_000ms), then drops -> resets failures, fast reconnect => 125ms
  let releaseNextSleep: (() => void) | undefined;
  let client: ReturnType<typeof startNodeTunnelClient> | undefined;

  client = startNodeTunnelClient({
    hubUrl: "http://127.0.0.1:4780",
    register: TEST_REGISTER,
    localOrigin: () => "http://127.0.0.1:4790",
    healthySessionMs: 15_000,
    initialReconnectDelayMs: 1_000,
    maxReconnectDelayMs: 30_000,
    fastReconnectRangeMs: [50, 200],
    now: () => nowMs,
    random: () => 0.5,
    fetch: mockChallengeFetch(),
    sleep: async (ms, signal) => {
      recordedDelays.push(ms);
      if (recordedDelays.length >= 5) {
        client?.close();
        throw new Error("aborted");
      }
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        releaseNextSleep = resolve;
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    connectWs: () => {
      const idx = attempt++;
      const mock = idx === 2 || idx === 3
        ? createMockSessionDuplex({ connectError: new Error("dial failed") })
        : createMockSessionDuplex();
      sessions.push(mock);
      return mock.duplex;
    },
  });

  try {
    // Attempt 0: healthy session (20s)
    for (let i = 0; i < 50 && sessions.length < 1; i++) await sleep(5);
    await sleep(10);
    nowMs += 20_000;
    sessions[0]!.closeSocket();
    for (let i = 0; i < 50 && recordedDelays.length < 1; i++) await sleep(5);
    assert.equal(recordedDelays[0], 125);
    releaseNextSleep?.();

    // Attempt 1: rapid drop (500ms < 15s) -> exponential backoff #0
    for (let i = 0; i < 50 && sessions.length < 2; i++) await sleep(5);
    await sleep(10);
    nowMs += 500;
    sessions[1]!.closeSocket();
    for (let i = 0; i < 50 && recordedDelays.length < 2; i++) await sleep(5);
    assert.equal(recordedDelays[1], 750);
    releaseNextSleep?.();

    // Attempt 2: connect error -> exponential backoff #1
    for (let i = 0; i < 50 && recordedDelays.length < 3; i++) await sleep(5);
    assert.equal(recordedDelays[2], 1_500);
    releaseNextSleep?.();

    // Attempt 3: connect error -> exponential backoff #2
    for (let i = 0; i < 50 && recordedDelays.length < 4; i++) await sleep(5);
    assert.equal(recordedDelays[3], 3_000);
    releaseNextSleep?.();

    // Attempt 4: healthy session (16s) -> resets failures back to fast reconnect (125ms)
    for (let i = 0; i < 50 && sessions.length < 5; i++) await sleep(5);
    await sleep(10);
    nowMs += 16_000;
    sessions[4]!.closeSocket();
    for (let i = 0; i < 50 && recordedDelays.length < 5; i++) await sleep(5);
    assert.equal(recordedDelays[4], 125);
  } finally {
    client.close();
  }
});
