import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { MetisNodeHandle, MetisRemoteStream } from "@metis/dsh-adapter";
import type { HostSessionEventsResponse } from "@metis/protocol/runtime";
import type { StreamEvent } from "../src/ipc-contract.js";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith(".css") &&
      context.parentURL?.includes("/renderer/")
    ) {
      return {
        url: "data:text/javascript,export default {};",
        shortCircuit: true,
      };
    }
    if (
      specifier.startsWith(".") &&
      !/\.[cm]?[jt]sx?$/.test(specifier) &&
      context.parentURL?.includes("/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        try {
          const candidate = new URL(`${specifier}${ext}`, context.parentURL);
          if (existsSync(fileURLToPath(candidate))) {
            return {
              url: pathToFileURL(fileURLToPath(candidate)).href,
              shortCircuit: true,
            };
          }
        } catch {
          // Fall through.
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  extractPartialJsonStrings,
  buildStreamingToolViewPayload,
} = await import("../renderer/bridge/partial-json-tool-extractor.ts");
const {
  classifyDesktopToolKind,
  buildDesktopToolViewPayload,
  enrichToolCallFields,
} = await import("../renderer/bridge/tool-call-classifier.ts");
const { applyElectronStreamBatch, applySessionEvent } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { applyMetisSessionEventsToDesktopState } = await import(
  "../renderer/bridge/runtime-events.ts"
);
const {
  SESSION_HISTORY_CACHE_SCHEMA_VERSION: RENDERER_CACHE_SCHEMA_VERSION,
  createElectronSessionHistoryCache,
} = await import("../renderer/bridge/session-history-cache.ts");
const {
  SESSION_HISTORY_CACHE_SCHEMA_VERSION: MAIN_CACHE_SCHEMA_VERSION,
  SessionHistoryCacheStore,
} = await import("../dist/session-history-cache-store.js");
const {
  NodeStreamManager,
  MAX_ACTIVE_JOB_FOLLOWS_PER_SESSION,
} = await import("../dist/node-rpc-streams.js");

function makeTestState(sessionId = "s-dsh-1", provider = "deepseek") {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      id: "local",
      name: "本机",
      isLocal: true,
      status: "online",
      lifecycle: "active",
      endpoint: "127.0.0.1",
      projects: ["metis"],
      pendingCount: 0,
      runningCount: 1,
    },
  ];
  state.sessions = [
    {
      id: sessionId,
      title: "Streaming Tool Test",
      hostId: "local",
      hostName: "本机",
      isRemote: false,
      project: "metis",
      cwd: "/work/metis",
      branch: "main",
      status: "running",
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "刚刚",
      provider,
      engineLabel: provider.startsWith("acp:") ? "Antigravity" : "dsh",
      telemetry: {
        hostName: "本机",
        branch: "main",
        mcpConnected: 0,
        backgroundJobs: 1,
        tokPerSec: 0,
        cacheHitPct: 0,
        contextPct: 0,
        contextTokens: "",
      },
    },
  ];
  state.activeSessionId = sessionId;
  return state;
}

const noopStreamHooks = {
  onCoordinator: () => undefined,
  onHydrateNode: () => undefined,
  onRefreshModelsAndSettings: () => undefined,
};

interface MockPushStream<T> {
  readonly stream: MetisRemoteStream<T, unknown>;
  readonly push: (frame: T) => void;
  readonly end: () => void;
  readonly fail: (err: Error) => void;
  readonly isDisposed: () => boolean;
}

function createMockPushStream<T>(): MockPushStream<T> {
  const queue: Array<
    { readonly kind: "value"; readonly value: T } | { readonly kind: "end" } | { readonly kind: "error"; readonly error: Error }
  > = [];
  const waiters: Array<{
    resolve: (res: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  let disposed = false;

  const flush = (): void => {
    while (waiters.length > 0 && queue.length > 0) {
      const waiter = waiters.shift()!;
      const item = queue.shift()!;
      if (item.kind === "value") {
        waiter.resolve({ value: item.value, done: false });
      } else if (item.kind === "end") {
        waiter.resolve({ value: undefined, done: true });
      } else {
        waiter.reject(item.error);
      }
    }
  };

  const iterator: AsyncIterator<T> = {
    next(): Promise<IteratorResult<T>> {
      if (queue.length > 0) {
        const item = queue.shift()!;
        if (item.kind === "value") {
          return Promise.resolve({ value: item.value, done: false });
        }
        if (item.kind === "end") {
          return Promise.resolve({ value: undefined, done: true });
        }
        return Promise.reject(item.error);
      }
      if (disposed) {
        return Promise.resolve({ value: undefined, done: true });
      }
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    return(): Promise<IteratorResult<T>> {
      disposed = true;
      queue.push({ kind: "end" });
      flush();
      return Promise.resolve({ value: undefined, done: true });
    },
  };

  const stream: MetisRemoteStream<T, unknown> = {
    [Symbol.asyncIterator]: () => iterator,
    send: () => undefined,
    dispose: () => {
      disposed = true;
      queue.push({ kind: "end" });
      flush();
    },
  };

  return {
    stream,
    push(frame: T) {
      if (disposed) return;
      queue.push({ kind: "value", value: frame });
      flush();
    },
    end() {
      queue.push({ kind: "end" });
      flush();
    },
    fail(error: Error) {
      queue.push({ kind: "error", error });
      flush();
    },
    isDisposed: () => disposed,
  };
}

test("1. extractPartialJsonStrings & buildStreamingToolViewPayload decode incomplete, escaped, and legacy truncated JSON", () => {
  // Incomplete mid-string with \n, \", \\, \t, \uXXXX
  const midStream =
    '{"path":"src/demo.ts","content":"const s = \\"hi\\";\\n\\tconst c = \\u0041;\\n// slash \\\\';
  const extracted = extractPartialJsonStrings(midStream);
  assert.equal(extracted.path, "src/demo.ts");
  assert.equal(
    extracted.content,
    'const s = "hi";\n\tconst c = A;\n// slash \\',
  );

  // Stops cleanly before a lone trailing backslash
  const loneBackslash = '{"path":"src/a.ts","content":"hello world\\';
  assert.deepEqual(extractPartialJsonStrings(loneBackslash), {
    path: "src/a.ts",
    content: "hello world",
  });

  // Stops cleanly before an incomplete \u00 escape
  const partialUnicode = '{"path":"src/a.ts","content":"alpha\\u00';
  assert.deepEqual(extractPartialJsonStrings(partialUnicode), {
    path: "src/a.ts",
    content: "alpha",
  });

  // Legacy 500-char server preview truncated with "…" (including right after escape)
  const legacyTruncated =
    '{"file_path":"src/legacy.ts","old_str":"const x = 1;","new_str":"const x = 2;\\nconst y = 3;…';
  const legacyFields = extractPartialJsonStrings(legacyTruncated);
  assert.equal(legacyFields.file_path, "src/legacy.ts");
  assert.equal(legacyFields.old_str, "const x = 1;");
  assert.equal(legacyFields.new_str, "const x = 2;\nconst y = 3;");

  const legacyTrailingEsc = '{"path":"src/legacy.ts","content":"abc\\…';
  assert.deepEqual(extractPartialJsonStrings(legacyTrailingEsc), {
    path: "src/legacy.ts",
    content: "abc",
  });

  // Skips nested arrays/objects and still extracts subsequent top-level fields, ignoring prototype keys
  const withNested =
    '{"__proto__":"evil","edits":[{"old":"a","new":"b"}],"path":"src/after.ts","query":"needle';
  const nestedFields = extractPartialJsonStrings(withNested);
  assert.equal(nestedFields.path, "src/after.ts");
  assert.equal(nestedFields.query, "needle");
  assert.equal(Object.prototype.hasOwnProperty.call(nestedFields, "__proto__"), false);

  // buildStreamingToolViewPayload across edit/write/patch/execute/read/search/web/skill
  const writeView = buildStreamingToolViewPayload(
    "write_file",
    '{"path":"src/new.ts","content":"line 1\\nline 2\\nline 3',
    "edit",
  );
  assert.ok(writeView && writeView.kind === "edit");
  assert.equal(writeView.path, "src/new.ts");
  assert.equal(writeView.after, "line 1\nline 2\nline 3");
  assert.equal(writeView.added, 3);
  assert.equal(writeView.removed, 0);

  const patchView = buildStreamingToolViewPayload(
    "apply_patch",
    '{"patch":"*** Begin Patch\\n*** Update File: src/p.ts\\n@@\\n-old\\n+new1\\n+new2',
    "edit",
  );
  assert.ok(patchView && patchView.kind === "edit");
  assert.equal(patchView.path, "src/p.ts");
  assert.equal(patchView.added, 2);
  assert.equal(patchView.removed, 1);

  const execView = buildStreamingToolViewPayload(
    "bash",
    '{"command":"pnpm test --filter desktop","cwd":"/work/metis',
    "execute",
  );
  assert.ok(execView && execView.kind === "execute");
  assert.equal(execView.command, "pnpm test --filter desktop");
  assert.equal(execView.cwd, "/work/metis");

  const readView = buildStreamingToolViewPayload(
    "read_file",
    '{"target_file":"src/index.ts","offset":10…',
    "read",
  );
  assert.ok(readView && readView.kind === "read");
  assert.equal(readView.path, "src/index.ts");
  assert.equal(readView.language, "typescript");

  const searchView = buildStreamingToolViewPayload(
    "grep_search",
    '{"pattern":"buildStreaming","path":"apps/desktop…',
    "search",
  );
  assert.ok(searchView && searchView.kind === "search");
  assert.equal(searchView.query, "buildStreaming");
  assert.equal(searchView.scope, "apps/desktop");

  const webView = buildStreamingToolViewPayload(
    "web_fetch",
    '{"url":"https://example.com/docs/intro…',
    "fetch",
  );
  assert.ok(webView && webView.kind === "web");
  assert.equal(webView.mode, "fetch");
  assert.equal(webView.url, "https://example.com/docs/intro");

  const skillView = buildStreamingToolViewPayload(
    "load_skill",
    '{"skill":"ui-design","path":".agents/skills/ui-design/SKILL.md…',
    "skill",
  );
  assert.ok(skillView && skillView.kind === "skill");
  assert.equal(skillView.name, "ui-design");
  assert.equal(skillView.path, ".agents/skills/ui-design/SKILL.md");
});

test("2. DSH tool-call-delta accumulates multi-chunk argumentsDelta (even when follow-up chunks omit name/id) into progressive edit viewPayload", () => {
  const state = makeTestState("s-delta-1", "deepseek");
  const chunks = [
    // Chunk 1 carries id + name + start of JSON
    {
      type: "tool-call-delta",
      index: 0,
      id: "call_edit_1",
      name: "write_file",
      argumentsDelta: '{"path":"src/live-edit.ts","con',
    },
    // Chunk 2 omits name
    {
      type: "tool-call-delta",
      index: 0,
      id: "call_edit_1",
      argumentsDelta: 'tent":"export const a = 1;\\n',
    },
    // Chunk 3 omits BOTH name and id (resolved via index 0)
    {
      type: "tool-call-delta",
      index: 0,
      argumentsDelta: "export const b = 2;\\n",
    },
    // Chunk 4 has incomplete trailing backslash at boundary
    {
      type: "tool-call-delta",
      index: 0,
      id: "call_edit_1",
      argumentsDelta: 'export const c = \\"ok\\";\\',
    },
    // Chunk 5 completes escape and closes JSON
    {
      type: "tool-call-delta",
      index: 0,
      id: "call_edit_1",
      argumentsDelta: 'n"}',
    },
  ];

  const observedLineCounts: number[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const changed = applyElectronStreamBatch(
      {
        seq: i + 1,
        flushedAt: 1000 + i * 16,
        events: [
          {
            type: "conversation.delta",
            nodeId: "local",
            sessionId: "s-delta-1",
            timestamp: 1000 + i * 16,
            payload: {
              deltaKind: "tool-call",
              tool: chunks[i],
            },
          },
        ],
      },
      state,
      noopStreamHooks,
    );
    assert.equal(changed, true, `chunk ${i + 1} must be applied and not dropped`);
    const msg = state.messagesBySession["s-delta-1"]?.[0];
    const tc = msg?.toolCalls?.[0];
    assert.ok(tc, `tool call must exist after chunk ${i + 1}`);
    assert.equal(tc.id, "call_edit_1");
    assert.equal(tc.name, "write_file");
    assert.equal(tc.streaming, true);
    assert.equal(tc.status, "running");
    assert.equal(tc.viewPayload?.kind, "edit");
    if (tc.viewPayload?.kind === "edit") {
      assert.equal(tc.viewPayload.path, "src/live-edit.ts");
      observedLineCounts.push(tc.viewPayload.added ?? 0);
    }
  }

  // Progressive line counts grow cleanly from 0 -> 1 -> 2 -> 3 -> 3
  assert.deepEqual(observedLineCounts, [0, 1, 2, 3, 3]);
  const finalStreaming = state.messagesBySession["s-delta-1"]?.[0]?.toolCalls?.[0];
  assert.ok(finalStreaming?.viewPayload?.kind === "edit");
  assert.equal(
    finalStreaming.viewPayload.after,
    'export const a = 1;\nexport const b = 2;\nexport const c = "ok";\n',
  );
  assert.deepEqual(finalStreaming.locations, [{ path: "src/live-edit.ts" }]);
  assert.equal(finalStreaming.summary, "src/live-edit.ts");

  // Durable tool/result settles streaming flag and clears temporary argsBuf
  applySessionEvent(
    state,
    "s-delta-1",
    {
      type: "tool/result",
      data: {
        callId: "call_edit_1",
        content: "Wrote src/live-edit.ts",
        durationMs: 42,
      },
    },
    10,
  );
  const settled = state.messagesBySession["s-delta-1"]?.[0]?.toolCalls?.[0];
  assert.equal(settled?.status, "done");
  assert.equal(settled?.streaming, undefined);
  assert.equal(settled?.durationMs, 42);
});

test("3. DSH job/registered -> job.follow streams coalesced ANSI stdout/stderr into execute tool call with 32 KB UTF-8 cap and leak-free cleanup", async () => {
  const sessionStream = createMockPushStream<unknown>();
  const jobStreams = new Map<string, MockPushStream<unknown>>();
  const openCalls: Array<{
    readonly service: string;
    readonly method: string;
    readonly args: readonly unknown[];
  }> = [];

  const mockHandle = {
    nodeId: "local",
    getState: () => "connected" as const,
    openStream: (
      service: string,
      method: string,
      args: readonly unknown[] = [],
    ) => {
      openCalls.push({ service, method, args });
      if (service === "session" && method === "follow") {
        return sessionStream.stream;
      }
      if (service === "job" && method === "follow") {
        const req = args[0] as { jobId: string };
        const mock = createMockPushStream<unknown>();
        jobStreams.set(req.jobId, mock);
        return mock.stream;
      }
      throw new Error(`Unsupported stream ${service}.${method}`);
    },
  } as unknown as MetisNodeHandle;

  const emitted: StreamEvent[] = [];
  const manager = new NodeStreamManager(
    "local",
    (ev) => emitted.push(ev),
    () => 5_000,
  );

  manager.followSession(mockHandle, "s-job-1");

  // Prepare DesktopSnapshot with a running bash tool call
  const state = makeTestState("s-job-1", "deepseek");
  applySessionEvent(
    state,
    "s-job-1",
    {
      type: "tool/call",
      data: {
        id: "call_bash_1",
        name: "bash",
        input: { command: "pnpm test", cwd: "/work/metis" },
      },
    },
    1,
  );

  // Send durable job/registered twice (second must be deduplicated)
  const regFrame = {
    type: "event",
    event: {
      seq: 10,
      type: "job/registered",
      data: {
        jobId: "bash-abc1",
        owner: "s-job-1",
        kind: "bash",
        label: "pnpm test",
        startedAt: 5_000,
        toolCall: { callId: "call_bash_1", rootCallId: "call_bash_1" },
      },
    },
  };
  sessionStream.push(regFrame);
  sessionStream.push(regFrame);
  await new Promise((r) => setTimeout(r, 15));

  const jobFollowOpens = openCalls.filter(
    (c) => c.service === "job" && c.method === "follow",
  );
  assert.equal(jobFollowOpens.length, 1, "must open job.follow once without duplicates");
  assert.deepEqual(jobFollowOpens[0]?.args, [
    { sessionId: "s-job-1", jobId: "bash-abc1", from: 0 },
  ]);

  const jobStream = jobStreams.get("bash-abc1")!;
  assert.ok(jobStream);

  // Stream coalesced stdout + stderr ANSI chunks
  jobStream.push({
    type: "output",
    chunks: [
      { at: 0, channel: "stdout", text: "\u001b[32mPASS\u001b[0m step 1\n" },
      { at: 16, channel: "stdout", text: "step 2\n" },
      { at: 23, channel: "stderr", text: "\u001b[31mWARN\u001b[0m noisy\n" },
    ],
    next: 40,
  });
  await new Promise((r) => setTimeout(r, 15));

  const toolOutputEvents = emitted.filter(
    (ev) =>
      ev.type === "conversation.delta" &&
      (ev.payload as Record<string, unknown>)?.deltaKind === "tool-output",
  );
  assert.equal(toolOutputEvents.length, 2, "adjacent stdout chunks coalesce before stderr");
  assert.deepEqual(toolOutputEvents[0]?.payload, {
    deltaKind: "tool-output",
    callId: "call_bash_1",
    jobId: "bash-abc1",
    channel: "stdout",
    text: "\u001b[32mPASS\u001b[0m step 1\nstep 2\n",
  });
  assert.deepEqual(toolOutputEvents[1]?.payload, {
    deltaKind: "tool-output",
    callId: "call_bash_1",
    jobId: "bash-abc1",
    channel: "stderr",
    text: "\u001b[31mWARN\u001b[0m noisy\n",
  });

  // Apply to renderer state and assert ANSI preserved & zero assistant text leak
  applyElectronStreamBatch(
    { seq: 2, flushedAt: 5010, events: toolOutputEvents },
    state,
    noopStreamHooks,
  );
  const assistantMsg = state.messagesBySession["s-job-1"]?.[0];
  assert.equal(assistantMsg?.content, "", "tool-output must NEVER leak into assistant prose");
  const bashTool = assistantMsg?.toolCalls?.[0];
  assert.equal(bashTool?.streaming, true);
  assert.equal(
    bashTool?.outputTail,
    "\u001b[32mPASS\u001b[0m step 1\nstep 2\n\u001b[31mWARN\u001b[0m noisy\n",
  );
  assert.ok(bashTool?.viewPayload && bashTool.viewPayload.kind === "execute");
  assert.equal(bashTool.viewPayload.command, "pnpm test");
  assert.equal(bashTool.viewPayload.stdout, "\u001b[32mPASS\u001b[0m step 1\nstep 2\n");
  assert.equal(bashTool.viewPayload.stderr, "\u001b[31mWARN\u001b[0m noisy\n");
  assert.equal(
    bashTool.viewPayload.combined,
    "\u001b[32mPASS\u001b[0m step 1\nstep 2\n\u001b[31mWARN\u001b[0m noisy\n",
  );

  // Exceed 32 KB UTF-8 cap using multi-byte UTF-8 + emoji without breaking surrogate pairs
  const bigChunk = `${"🔥日志行-".repeat(4000)}TAIL_END\n`;
  assert.ok(Buffer.byteLength(bigChunk, "utf8") > 32 * 1024);
  applyElectronStreamBatch(
    {
      seq: 3,
      flushedAt: 5020,
      events: [
        {
          type: "conversation.delta",
          nodeId: "local",
          sessionId: "s-job-1",
          timestamp: 5020,
          payload: {
            deltaKind: "tool-output",
            callId: "call_bash_1",
            jobId: "bash-abc1",
            channel: "stdout",
            text: bigChunk,
          },
        },
      ],
    },
    state,
    noopStreamHooks,
  );
  const cappedTool = state.messagesBySession["s-job-1"]?.[0]?.toolCalls?.[0];
  assert.ok(cappedTool?.outputTail);
  assert.ok(
    Buffer.byteLength(cappedTool.outputTail, "utf8") <= 32 * 1024,
    "outputTail must respect 32 KB UTF-8 cap",
  );
  assert.equal(cappedTool.outputTail.endsWith("TAIL_END\n"), true);
  // Ensure no broken surrogate pair at head
  const firstCode = cappedTool.outputTail.charCodeAt(0);
  assert.equal(
    firstCode >= 0xdc00 && firstCode <= 0xdfff,
    false,
    "UTF-8 tail slice must never split a surrogate pair",
  );
  assert.ok(cappedTool.viewPayload?.kind === "execute");
  assert.equal(cappedTool.viewPayload.truncated, true);

  // Terminal job status automatically closes and disposes the job follow stream
  jobStream.push({
    type: "status",
    job: { id: "bash-abc1", status: "completed" },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(jobStream.isDisposed(), true, "completed job stream must auto-dispose");

  // Cap active job follows at MAX_ACTIVE_JOB_FOLLOWS_PER_SESSION (12) and dispose all on unfollowSession
  for (let i = 0; i < MAX_ACTIVE_JOB_FOLLOWS_PER_SESSION + 3; i += 1) {
    sessionStream.push({
      type: "event",
      event: {
        seq: 100 + i,
        type: "job/registered",
        data: {
          jobId: `bash-cap-${i}`,
          owner: "s-job-1",
          kind: "bash",
          label: `cmd ${i}`,
          startedAt: 6_000,
          toolCall: { callId: `call_${i}`, rootCallId: `call_${i}` },
        },
      },
    });
  }
  await new Promise((r) => setTimeout(r, 20));
  const cappedOpens = openCalls.filter(
    (c) => c.service === "job" && c.method === "follow",
  );
  // 1 earlier completed job + 12 active jobs = 13 total opens
  assert.equal(cappedOpens.length, 1 + MAX_ACTIVE_JOB_FOLLOWS_PER_SESSION);

  manager.unfollowSession("s-job-1");
  for (let i = 0; i < MAX_ACTIVE_JOB_FOLLOWS_PER_SESSION; i += 1) {
    assert.equal(
      jobStreams.get(`bash-cap-${i}`)?.isDisposed(),
      true,
      `job stream bash-cap-${i} must dispose on unfollowSession`,
    );
  }
  manager.dispose();
});

test("4. DSH live subagent-originated tool calls route into parent delegation subagentProgress without flat leakage", () => {
  const state = makeTestState("s-dsh-parent", "deepseek");

  // Parent delegation tool call starts
  applySessionEvent(
    state,
    "s-dsh-parent",
    {
      type: "tool/call",
      data: {
        id: "call_delegate_1",
        name: "invoke_subagent",
        input: { role: "Codebase Researcher" },
        delegatedChildSessionId: "s-dsh-child-1",
      },
    },
    1,
  );

  // Child tool call arrives on parent live stream with originChildSessionId + parentToolCallId
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 2000,
      events: [
        {
          type: "conversation.delta",
          nodeId: "local",
          sessionId: "s-dsh-parent",
          timestamp: 2000,
          payload: {
            deltaKind: "tool-call",
            tool: {
              type: "tool-call-delta",
              index: 0,
              id: "call_child_read_1",
              name: "read_file",
              originChildSessionId: "s-dsh-child-1",
              parentToolCallId: "call_delegate_1",
              argumentsDelta: '{"path":"src/router.ts"}',
            },
          },
        },
      ],
    },
    state,
    noopStreamHooks,
  );

  const msg = state.messagesBySession["s-dsh-parent"]?.[0];
  assert.ok(msg);
  assert.equal(
    msg.toolCalls?.length,
    1,
    "subagent child tool call must NOT leak flat into parent toolCalls",
  );
  const parentTool = msg.toolCalls?.[0]!;
  assert.equal(parentTool.id, "call_delegate_1");
  assert.equal(parentTool.subagentProgress?.totalSteps, 1);
  assert.equal(parentTool.subagentProgress?.runningSteps, 1);
  assert.equal(parentTool.subagentProgress?.recentSteps[0]?.id, "call_child_read_1");
  assert.equal(parentTool.nestedToolCalls?.length, 1);
  assert.equal(parentTool.nestedToolCalls?.[0]?.id, "call_child_read_1");

  // Child tool/result settles inside parent subagentProgress & nestedToolCalls
  applySessionEvent(
    state,
    "s-dsh-parent",
    {
      type: "tool/result",
      data: {
        callId: "call_child_read_1",
        content: "export const router = true;",
        durationMs: 25,
      },
    },
    3,
  );
  const updatedParent = state.messagesBySession["s-dsh-parent"]?.[0]?.toolCalls?.[0]!;
  assert.equal(updatedParent.subagentProgress?.runningSteps, 0);
  assert.equal(updatedParent.subagentProgress?.completedSteps, 1);
  assert.equal(updatedParent.nestedToolCalls?.[0]?.status, "done");
});

test("5. Server-attributed agy originChildSessionId routes into parent subagentProgress + nestedToolCalls while parent UUID-prefixed tool calls stay top-level + preserves viewPayload/outputTail", () => {
  const parentUuid = "11111111-1111-4111-8111-111111111111";
  const childUuid = "22222222-2222-4222-8222-222222222222";
  // Deliberately omit parentUuid from parentSessionId to ensure parent UUID-prefixed
  // calls are never misrouted into fabricated synthetic subagent cards.
  const parentSessionId = "acp-agy-parent-session";
  const childSessionId = `acp-agy-sub-${childUuid}`;

  const state = makeTestState(parentSessionId, "acp:agy");

  const longOutput = "line-".repeat(200);
  const resp: HostSessionEventsResponse = {
    sessionId: parentSessionId,
    protocol: "acp",
    lastSeq: 5,
    hasMore: false,
    events: [
      // 1. Parent invokes subagent
      {
        seq: 1,
        sessionId: parentSessionId,
        protocol: "acp",
        timestampMs: 1000,
        kind: "tool_call",
        callId: "call_sub_1",
        name: "invoke_subagent",
        toolKind: "subagent",
        status: "running",
        isSubagent: true,
        delegatedChildSessionId: childSessionId,
        summary: "Explore codebase",
      },
      // 2. Server-attributed child tool call routes into parent delegation
      {
        seq: 2,
        sessionId: parentSessionId,
        protocol: "acp",
        timestampMs: 1100,
        kind: "tool_call",
        callId: `${childUuid}:call_child_grep_1`,
        originChildSessionId: childSessionId,
        name: "grep_search",
        status: "running",
        summary: "grep foo",
        inputPreview: '{"pattern":"foo","path":"src/…',
      },
      // 3. Child tool finishes
      {
        seq: 3,
        sessionId: parentSessionId,
        protocol: "acp",
        timestampMs: 1250,
        kind: "tool_call",
        callId: `${childUuid}:call_child_grep_1`,
        originChildSessionId: childSessionId,
        name: "grep_search",
        status: "done",
        summary: "grep foo",
        durationMs: 150,
      },
      // 4. Parent's OWN tool call with parent driver's UUID prefix must NOT be misrouted!
      {
        seq: 4,
        sessionId: parentSessionId,
        protocol: "acp",
        timestampMs: 1300,
        kind: "tool_call",
        callId: `${parentUuid}:call_own_bash_1`,
        name: "run_command",
        toolKind: "execute",
        status: "running",
        streaming: true,
        inputPreview: '{"command":"npm test","cwd":"/work/metis…',
        outputPreview: longOutput.slice(0, 500),
        outputTail: longOutput,
      },
      // 5. Server-supplied Protocol v2 viewPayload is preserved verbatim
      {
        seq: 5,
        sessionId: parentSessionId,
        protocol: "acp",
        timestampMs: 1400,
        kind: "tool_call",
        callId: "call_skill_1",
        name: "load_skill",
        status: "done",
        viewPayload: {
          kind: "skill",
          name: "review",
          path: ".agents/skills/review/SKILL.md",
          description: "Pre-commit review checklist",
        },
      },
    ],
  };

  applyMetisSessionEventsToDesktopState(state, "local", resp, {
    now: () => 2000,
  });

  const msg = state.messagesBySession[parentSessionId]?.[0];
  assert.ok(msg);

  // Only 3 top-level tools: invoke_subagent, parent's own bash, load_skill (ZERO leaked child rows!)
  const topIds = (msg.toolCalls ?? []).map((t) => t.id);
  assert.deepEqual(topIds, [
    "call_sub_1",
    `${parentUuid}:call_own_bash_1`,
    "call_skill_1",
  ]);
  const blockIds =
    msg.blocks?.flatMap((b) =>
      b.kind === "tools" ? b.tools.map((t) => t.id) : [],
    ) ?? [];
  assert.deepEqual(blockIds, topIds);

  // Child tool call routed cleanly into parent delegation's subagentProgress and nestedToolCalls
  const delegation = msg.toolCalls?.[0]!;
  assert.equal(delegation.subagentProgress?.totalSteps, 1);
  assert.equal(delegation.subagentProgress?.completedSteps, 1);
  assert.equal(delegation.subagentProgress?.runningSteps, 0);
  assert.equal(
    delegation.subagentProgress?.recentSteps[0]?.id,
    `${childUuid}:call_child_grep_1`,
  );
  assert.equal(delegation.nestedToolCalls?.length, 1);
  assert.equal(
    delegation.nestedToolCalls?.[0]?.id,
    `${childUuid}:call_child_grep_1`,
  );
  assert.equal(delegation.nestedToolCalls?.[0]?.status, "done");

  // Parent's own bash tool preserves outputTail > 500-char outputPreview & streaming: true
  const ownBash = msg.toolCalls?.[1]!;
  assert.equal(ownBash.streaming, true);
  assert.equal(ownBash.outputTail, longOutput);
  assert.ok(ownBash.viewPayload?.kind === "execute");
  assert.equal(ownBash.viewPayload.command, "npm test");
  assert.equal(ownBash.viewPayload.combined, longOutput);

  // Skill classification + explicit server viewPayload preserved
  const skillCall = msg.toolCalls?.[2]!;
  assert.equal(skillCall.toolKind, "skill");
  assert.deepEqual(skillCall.viewPayload, {
    kind: "skill",
    name: "review",
    path: ".agents/skills/review/SKILL.md",
    description: "Pre-commit review checklist",
  });
});

test("6. classifyDesktopToolKind supports skill and buildDesktopToolViewPayload covers all 10 view kinds", () => {
  assert.equal(classifyDesktopToolKind({ name: "load_skill" }), "skill");
  assert.equal(classifyDesktopToolKind({ name: "use_skill" }), "skill");
  assert.equal(classifyDesktopToolKind({ name: "custom", toolKind: "skill" }), "skill");

  // read
  const readVp = buildDesktopToolViewPayload({
    name: "read_file",
    toolKind: "read",
    inputPreview: '{"path":"src/a.ts","startLine":10…',
    outputTail: "10→export const x = 1;\n11→export const y = 2;",
  });
  assert.equal(readVp?.kind, "read");
  if (readVp?.kind === "read") {
    assert.equal(readVp.path, "src/a.ts");
    assert.equal(readVp.startLine, 10);
    assert.equal(readVp.endLine, 11);
    assert.equal(readVp.content, "export const x = 1;\nexport const y = 2;");
  }

  // search
  const searchVp = buildDesktopToolViewPayload({
    name: "grep_search",
    toolKind: "search",
    inputPreview: '{"query":"foo","path":"src"}',
    outputPreview: "src/a.ts:12:const foo = 1;\nsrc/b.ts:3:return foo;",
  });
  assert.equal(searchVp?.kind, "search");
  if (searchVp?.kind === "search") {
    assert.equal(searchVp.totalMatches, 2);
    assert.equal(searchVp.groups.length, 2);
  }

  // edit (from truncated old-server preview)
  const editEnriched = enrichToolCallFields({
    name: "str_replace_editor",
    inputPreview: '{"path":"src/e.ts","old_str":"a","new_str":"b\\nc…',
  });
  assert.equal(editEnriched.viewPayload?.kind, "edit");
  if (editEnriched.viewPayload?.kind === "edit") {
    assert.equal(editEnriched.viewPayload.path, "src/e.ts");
    assert.equal(editEnriched.viewPayload.before, "a");
    assert.equal(editEnriched.viewPayload.after, "b\nc");
  }

  // delete_move
  const moveVp = buildDesktopToolViewPayload({
    name: "move_file",
    toolKind: "move",
    rawInput: { old_path: "a.ts", new_path: "b.ts" },
  });
  assert.equal(moveVp?.kind, "delete_move");
  if (moveVp?.kind === "delete_move") {
    assert.equal(moveVp.operation, "move");
    assert.deepEqual(moveVp.entries, [{ path: "a.ts", targetPath: "b.ts" }]);
  }

  // execute
  const execVp = buildDesktopToolViewPayload({
    name: "bash",
    toolKind: "execute",
    rawInput: { command: "echo hi", cwd: "/tmp" },
    outputPreview: "truncated...",
    outputTail: "\u001b[36mfull output tail\u001b[0m",
    exitCode: 0,
  });
  assert.equal(execVp?.kind, "execute");
  if (execVp?.kind === "execute") {
    assert.equal(execVp.combined, "\u001b[36mfull output tail\u001b[0m");
    assert.equal(execVp.exitCode, 0);
  }

  // todo
  const todoVp = buildDesktopToolViewPayload({
    name: "TodoWrite",
    toolKind: "todo",
    rawInput: {
      todos: [
        { id: "1", content: "Build bridge", status: "completed" },
        { id: "2", content: "Run tests", status: "in_progress" },
      ],
    },
  });
  assert.equal(todoVp?.kind, "todo");
  if (todoVp?.kind === "todo") {
    assert.equal(todoVp.items.length, 2);
  }

  // ask_user
  const askVp = buildDesktopToolViewPayload({
    name: "ask_user",
    toolKind: "ask_user",
    rawInput: { question: "Proceed?", options: ["Yes", "No"] },
    rawOutput: { answer: "Yes" },
  });
  assert.equal(askVp?.kind, "ask_user");
  if (askVp?.kind === "ask_user") {
    assert.equal(askVp.questions[0]?.answer, "Yes");
  }

  // web
  const webVp = buildDesktopToolViewPayload({
    name: "web_search",
    toolKind: "fetch",
    rawInput: { query: "metis desktop" },
    outputPreview: "- [Metis Docs](https://example.com/metis) - Overview",
  });
  assert.equal(webVp?.kind, "web");
  if (webVp?.kind === "web") {
    assert.equal(webVp.mode, "search");
    assert.equal(webVp.results?.[0]?.url, "https://example.com/metis");
  }

  // skill
  const skillVp = buildDesktopToolViewPayload({
    name: "load_skill",
    toolKind: "skill",
    rawInput: { path: ".agents/skills/ui-design/SKILL.md" },
    outputPreview: "---\nname: ui-design\ndescription: Metis UI guide\n---\nBody",
  });
  assert.equal(skillVp?.kind, "skill");
  if (skillVp?.kind === "skill") {
    assert.equal(skillVp.name, "ui-design");
    assert.equal(skillVp.description, "Metis UI guide");
  }

  // mcp
  const mcpVp = buildDesktopToolViewPayload({
    name: "mcp__github__list_issues",
    toolKind: "mcp",
    mcpServer: "github",
    mcpTool: "list_issues",
    rawInput: { repo: "metis" },
    outputPreview: "[#1, #2]",
  });
  assert.equal(mcpVp?.kind, "mcp");
  if (mcpVp?.kind === "mcp") {
    assert.equal(mcpVp.server, "github");
    assert.equal(mcpVp.tool, "list_issues");
    assert.equal(mcpVp.resultText, "[#1, #2]");
  }
});

test("7. SESSION_HISTORY_CACHE_SCHEMA_VERSION === 2 rejects legacy v1 cache entries fail-closed in both main store and renderer cache", async () => {
  assert.equal(MAIN_CACHE_SCHEMA_VERSION, 2);
  assert.equal(RENDERER_CACHE_SCHEMA_VERSION, 2);

  const metisHome = mkdtempSync(join(tmpdir(), "metis-cache-v2-"));
  try {
    const store = new SessionHistoryCacheStore({ metisHome });
    const legacyPath = store.filePathFor("host-1", "sess-legacy-v1");
    mkdirSync(store.rootDir, { recursive: true });
    writeFileSync(
      legacyPath,
      JSON.stringify({
        schemaVersion: 1,
        hostId: "host-1",
        sessionId: "sess-legacy-v1",
        protocol: "acp",
        watermark: { lastSeq: 12 },
        messages: [
          {
            id: "m-1",
            seq: 1,
            role: "assistant",
            content: "stale pre-v2 message",
            timestamp: "10:00",
          },
        ],
        cachedAtMs: 1_000,
      }),
      "utf8",
    );

    // Main store rejects & unlinks v1 cache entry
    assert.equal(await store.readSession("host-1", "sess-legacy-v1"), null);
    assert.equal(
      existsSync(legacyPath),
      false,
      "legacy v1 disk cache file must be unlinked fail-closed",
    );

    // Writing a v1 entry directly is also rejected
    assert.equal(
      await store.writeSession({
        schemaVersion: 1,
        hostId: "host-1",
        sessionId: "sess-legacy-v1",
        protocol: "dsh",
        watermark: { asOfSeq: 1 },
        messages: [],
        cachedAtMs: 1_000,
      }),
      false,
    );

    // Writing a v2 entry succeeds and roundtrips cleanly
    const v2Entry = {
      schemaVersion: 2,
      hostId: "host-1",
      sessionId: "sess-v2",
      protocol: "acp" as const,
      watermark: { lastSeq: 20 },
      tailMsgId: "m-20",
      messages: [
        {
          id: "m-20",
          seq: 20,
          role: "assistant" as const,
          content: "fresh v2 message",
          timestamp: "10:05",
        },
      ],
      cachedAtMs: 2_000,
    };
    assert.equal(await store.writeSession(v2Entry), true);
    assert.deepEqual(await store.readSession("host-1", "sess-v2"), v2Entry);

    // Renderer cache rejects v1 payloads from IPC and requests deletion
    const deleted: Array<{ hostId: string; sessionId: string }> = [];
    const rendererCache = createElectronSessionHistoryCache({
      readSession: async () => ({
        ok: true,
        data: {
          schemaVersion: 1,
          hostId: "host-1",
          sessionId: "sess-ipc-v1",
          protocol: "dsh",
          watermark: { asOfSeq: 5 },
          messages: [],
          cachedAtMs: 1_000,
        },
      }),
      writeSession: async () => ({ ok: true, data: { written: true } }),
      deleteSession: async (req) => {
        deleted.push(req);
        return { ok: true, data: { deleted: true } };
      },
      clearHost: async () => ({ ok: true, data: { cleared: 0 } }),
    });
    assert.equal(await rendererCache.get("host-1", "sess-ipc-v1"), null);
    assert.deepEqual(deleted, [{ hostId: "host-1", sessionId: "sess-ipc-v1" }]);
  } finally {
    rmSync(metisHome, { recursive: true, force: true });
  }
});

test("9. extractPartialJsonStrings handles pathological nesting, huge inputs, and prototype-pollution keys safely", () => {
  // Deeply nested arrays/objects (10,000 levels) must not stack-overflow
  const deepNested = `{"nested":${"[".repeat(10_000)}${"]".repeat(10_000)},"path":"src/ok.ts"}`;
  const deepRes = extractPartialJsonStrings(deepNested);
  assert.equal(deepRes.path, "src/ok.ts");

  // Prototype-pollution keys are strictly dropped
  const polluted = extractPartialJsonStrings(
    '{"__proto__":"evil","constructor":"evil","prototype":"evil","command":"ls -la"}',
  );
  assert.equal(polluted.command, "ls -la");
  assert.equal(Object.prototype.hasOwnProperty.call(polluted, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(polluted, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(polluted, "prototype"), false);

  // Huge 400KB input + excessive key count stay bounded and fast
  const manyKeys = `{${Array.from({ length: 1_000 }, (_, i) => `"k${i}":"v${i}"`).join(",")}}`;
  const boundedKeys = extractPartialJsonStrings(manyKeys);
  assert.equal(Object.keys(boundedKeys).length <= 256, true);

  const hugeVal = `{"path":"src/big.ts","content":"${"x".repeat(400_000)}"}`;
  const t0 = performance.now();
  const hugeRes = extractPartialJsonStrings(hugeVal);
  assert.equal(performance.now() - t0 < 100, true);
  assert.equal(hugeRes.path, "src/big.ts");
  assert.equal((hugeRes.content?.length ?? 0) <= 256 * 1024, true);
});

test("10. Wave 2B: streaming call_mcp_tool extracts ServerName/ToolName/Arguments progressively, strips synthetic keys, and upgrades streaming edits", () => {
  // 1. Generic streaming call_mcp_tool: extracts ServerName/ToolName & nested Arguments, strips toolSummary/wrapper keys
  const genericStreaming = buildStreamingToolViewPayload(
    "call_mcp_tool",
    '{"toolSummary":"Echo greeting","ServerName":"probe_mcp","ToolName":"echo","Arguments":{"message":"hello wor',
    "mcp",
    { knownMcpServers: ["probe_mcp"] },
  );
  assert.ok(genericStreaming && genericStreaming.kind === "mcp");
  assert.equal(genericStreaming.server, "probe_mcp");
  assert.equal(genericStreaming.tool, "echo");
  assert.deepEqual(genericStreaming.args, { message: "hello wor" });
  assert.equal("toolSummary" in (genericStreaming.args ?? {}), false);
  assert.equal("ServerName" in (genericStreaming.args ?? {}), false);

  // 2. Underscore-named streaming MCP tool disambiguates via knownMcpServers and strips toolSummary
  const prefixedStreaming = buildStreamingToolViewPayload(
    "mcp_probe_mcp_echo",
    '{"toolSummary":"Ping","input":"raw-payload',
    "mcp",
    { knownMcpServers: ["probe_mcp"] },
  );
  assert.ok(prefixedStreaming && prefixedStreaming.kind === "mcp");
  assert.equal(prefixedStreaming.server, "probe_mcp");
  assert.equal(prefixedStreaming.tool, "echo");
  assert.deepEqual(prefixedStreaming.args, { input: "raw-payload" });

  // 3. Streaming call_mcp_tool with mcpSemanticKind === "edit":
  // Before content arrives -> falls back to unwrapped mcp payload
  const editBeforeContent = buildStreamingToolViewPayload(
    "call_mcp_tool",
    '{"ServerName":"fs","ToolName":"write_file","Arguments":{"path":"src/live-mcp.ts"',
    "mcp",
    { mcpSemanticKind: "edit" },
  );
  assert.ok(editBeforeContent && editBeforeContent.kind === "mcp");
  assert.equal(editBeforeContent.server, "fs");
  assert.equal(editBeforeContent.tool, "write_file");
  assert.deepEqual(editBeforeContent.args, { path: "src/live-mcp.ts" });

  // Once path + content arrive -> synthesizes progressive edit payload
  const editWithContent = buildStreamingToolViewPayload(
    "call_mcp_tool",
    '{"ServerName":"fs","ToolName":"write_file","toolSummary":"Write live-mcp.ts","Arguments":{"path":"src/live-mcp.ts","content":"export const a = 1;\\nexport const b = 2;',
    "mcp",
    { mcpSemanticKind: "edit" },
  );
  assert.ok(editWithContent && editWithContent.kind === "edit");
  assert.equal(editWithContent.path, "src/live-mcp.ts");
  assert.equal(editWithContent.after, "export const a = 1;\nexport const b = 2;");
  assert.equal(editWithContent.added, 2);
  assert.equal(editWithContent.removed, 0);

  // 4. End-to-end tool-call-delta streaming of call_mcp_tool through applyElectronStreamBatch
  const state = makeTestState("s-mcp-delta-1", "deepseek");
  state.mcpCatalogByNode = {
    local: {
      servers: [{ name: "fs", transport: "stdio", enabled: true }],
      engines: {},
    },
  };
  const chunks = [
    {
      type: "tool-call-delta",
      index: 0,
      id: "call_mcp_edit_1",
      name: "call_mcp_tool",
      argumentsDelta:
        '{"toolSummary":"Create hello.ts","ServerName":"fs","ToolName":"write_file","Arguments":{"path":"src/hello.ts",',
    },
    {
      type: "tool-call-delta",
      index: 0,
      argumentsDelta: '"content":"export const hello = 1;\\nexport const world = 2;\\n"}}',
    },
  ];

  for (let i = 0; i < chunks.length; i += 1) {
    applyElectronStreamBatch(
      {
        seq: i + 1,
        flushedAt: 2000 + i * 20,
        events: [
          {
            type: "conversation.delta",
            nodeId: "local",
            sessionId: "s-mcp-delta-1",
            timestamp: 2000 + i * 20,
            payload: { deltaKind: "tool-call", tool: chunks[i] },
          },
        ],
      },
      state,
      noopStreamHooks,
    );
  }

  const tc = state.messagesBySession["s-mcp-delta-1"]?.[0]?.toolCalls?.[0];
  assert.ok(tc);
  assert.equal(tc.toolKind, "mcp");
  assert.equal(tc.mcpServer, "fs");
  assert.equal(tc.mcpTool, "write_file");
  assert.equal(tc.mcpSemanticKind, "edit");
  assert.equal(tc.brief, "Create hello.ts");
  assert.equal(tc.viewPayload?.kind, "edit");
  if (tc.viewPayload?.kind === "edit") {
    assert.equal(tc.viewPayload.path, "src/hello.ts");
    assert.equal(tc.viewPayload.added, 2);
  }
});
