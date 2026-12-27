import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  MAX_ECHO_COMMAND_CHARS,
  MAX_INLINE_JSON_BYTES,
  MetisTerminalService,
  MetisTerminalServiceError,
  type MetisTerminalOutputChunkEvent,
} from '../src/metis-terminal-service.ts'
import type {
  IsolatedTaskTerminationDiagnosis,
  ProcessTreeIsolator,
  ProcessTreeSpawnPlan,
} from '../src/process-tree-isolator.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((res) => setTimeout(res, intervalMs))
  }
  return predicate()
}

const DIRECT_ONLY_TEST_OVERRIDES = { isolationMode: 'off' as const }

describe('MetisTerminalService', () => {
  it('captures foreground command output, exit status, and model-safe env defaults', async () => {
    const root = makeTempDir('metis-term-fg-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const service = new MetisTerminalService({
      metisHome,
      killGraceMs: 200,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
    })
    try {
      // Strictly lazy tmp dir creation before any command runs
      assert.equal(existsSync(service.tmpDir), false)

      const deterministicShell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
      const ok = await service.runCommand({
        sessionId: 'sess-1',
        cwd,
        shell: deterministicShell,
        command: `${JSON.stringify(process.execPath)} -e "console.log([process.env.NO_COLOR, process.env.PAGER, process.env.GIT_PAGER, process.env.GIT_TERMINAL_PROMPT, process.env.CUSTOM_OVERRIDE].join('|')); console.error('err-line')"`,
        env: { CUSTOM_OVERRIDE: 'hello-override' },
      })

      assert.equal(ok.status, 'completed')
      assert.equal(ok.exitCode, 0)
      assert.equal(ok.signal, null)
      assert.match(ok.output, /1\|cat\|cat\|0\|hello-override/)
      assert.match(ok.output, /err-line/)
      assert.equal(ok.truncated, false)
      assert.equal(ok.envStale, false)

      const fail = await service.runCommand({
        sessionId: 'sess-1',
        cwd,
        shell: deterministicShell,
        command: `${JSON.stringify(process.execPath)} -e "process.stderr.write('boom\\n'); process.exit(7)"`,
      })
      assert.equal(fail.status, 'failed')
      assert.equal(fail.exitCode, 7)
      assert.match(fail.output, /boom/)
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('throttles live streaming callbacks at ~50ms and emits a guaranteed final flush on close', async () => {
    const root = makeTempDir('metis-term-stream-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const events: MetisTerminalOutputChunkEvent[] = []
    const service = new MetisTerminalService({
      metisHome,
      streamThrottleMs: 50,
      killGraceMs: 200,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
      onOutputChunk: (ev) => {
        events.push(ev)
      },
    })

    try {
      const script = [
        'for (let i = 0; i < 20; i++) process.stdout.write("burst-" + i + "\\n");',
        'setTimeout(() => {',
        '  process.stdout.write("after-delay-line\\n");',
        '  process.exit(0);',
        '}, 110);',
      ].join(' ')

      const res = await service.runCommand({
        sessionId: 'sess-stream',
        cwd,
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
      })

      assert.equal(res.status, 'completed')
      assert.ok(events.length >= 2, `expected at least 2 throttled events, got ${events.length}`)
      assert.ok(events.length <= 6, `expected coalesced events <= 6, got ${events.length}`)
      assert.equal(events[0]!.running, true)

      const last = events[events.length - 1]!
      assert.equal(last.running, false)
      assert.equal(last.exitCode, 0)
      assert.match(last.outputTail, /burst-0/)
      assert.match(last.outputTail, /after-delay-line/)

      const combinedChunks = events.map((e) => e.chunk).join('')
      assert.match(combinedChunks, /burst-19/)
      assert.match(combinedChunks, /after-delay-line/)
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('supports background tasks, offset/tail/waitMs paging, listTasks, send_input, and process-group kill', async () => {
    const root = makeTempDir('metis-term-bg-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const service = new MetisTerminalService({
      metisHome,
      killGraceMs: 200,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
    })
    try {
      // 1. Interactive background task tested with send_input + waitMs wakeup
      const interactiveScript = [
        'process.stdout.write("READY\\n");',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (d) => {',
        '  process.stdout.write("ECHO:" + d.trim() + "\\n");',
        '  if (d.includes("QUIT")) process.exit(0);',
        '});',
      ].join(' ')

      const started = await service.runCommand({
        sessionId: 'sess-bg',
        cwd,
        background: true,
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(interactiveScript)}`,
      })
      assert.equal(started.status, 'running')

      const firstChunk = await service.getTaskOutput({
        sessionId: 'sess-bg',
        taskId: started.taskId,
        offset: 0,
        waitMs: 5_000,
      })
      assert.match(firstChunk.output, /READY/)
      assert.equal(firstChunk.offset, 0)
      assert.ok(firstChunk.nextOffset > 0)

      const sendRes = await service.controlTask({
        sessionId: 'sess-bg',
        taskId: started.taskId,
        action: 'send_input',
        input: 'HELLO_QUIT\n',
      })
      assert.equal(sendRes.ok, true)

      const secondChunk = await service.getTaskOutput({
        sessionId: 'sess-bg',
        taskId: started.taskId,
        offset: firstChunk.nextOffset,
        waitMs: 5_000,
      })
      assert.match(secondChunk.output, /ECHO:HELLO_QUIT/)

      // Wait for clean exit
      const afterExit = await service.getTaskOutput({
        sessionId: 'sess-bg',
        taskId: started.taskId,
        tail: true,
        waitMs: 5_000,
      })
      assert.equal(afterExit.status, 'completed')
      assert.equal(afterExit.exitCode, 0)

      // 2. Process-group isolation kill test: parent spawns a detached-inherited grandchild sleep process
      const pidFile = join(cwd, 'grandchild.pid')
      const spawnGrandchildScript = [
        'const { spawn } = require("node:child_process");',
        'const { writeFileSync } = require("node:fs");',
        `const child = spawn(${JSON.stringify(process.execPath)}, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");`,
        'process.stdout.write("SPAWNED:" + child.pid + "\\n");',
        'setInterval(() => {}, 1000);',
      ].join(' ')

      const bgTree = await service.runCommand({
        sessionId: 'sess-bg',
        cwd,
        background: true,
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(spawnGrandchildScript)}`,
      })

      const spawnOut = await service.getTaskOutput({
        sessionId: 'sess-bg',
        taskId: bgTree.taskId,
        offset: 0,
        waitMs: 5_000,
      })
      assert.match(spawnOut.output, /SPAWNED:\d+/)
      const grandchildPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0)
      assert.equal(isProcessAlive(grandchildPid), true)

      // listTasks with includeCompleted true vs false
      const allTasks = await service.listTasks({ sessionId: 'sess-bg', includeCompleted: true })
      assert.equal(allTasks.tasks.length, 2)
      const runningOnly = await service.listTasks({ sessionId: 'sess-bg', includeCompleted: false })
      assert.equal(runningOnly.tasks.length, 1)
      assert.equal(runningOnly.tasks[0]!.taskId, bgTree.taskId)

      // Kill process group -> BOTH shell and grandchild must die!
      const killRes = await service.controlTask({
        sessionId: 'sess-bg',
        taskId: bgTree.taskId,
        action: 'kill',
      })
      assert.equal(killRes.ok, true)
      assert.equal(killRes.status, 'killed')

      const grandchildDead = await waitUntil(() => !isProcessAlive(grandchildPid), 3_000)
      assert.equal(
        grandchildDead,
        true,
        `grandchild pid ${grandchildPid} should be terminated by process-group kill`,
      )
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('enforces strict <= 9 KiB inline JSON cap on huge stdout and pages full output from disk', async () => {
    const root = makeTempDir('metis-term-cap-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    // Use a small 16 KiB ring buffer so 64 KiB output exercises disk-backed offset paging too!
    const service = new MetisTerminalService({
      metisHome,
      maxRingBufferBytes: 16 * 1024,
      killGraceMs: 200,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
    })

    try {
      // Emit 64 KiB+ with newlines (JSON escapes \n -> 2 bytes) so JSON budget binary search is exercised.
      const script = [
        'for (let i = 0; i < 1600; i++) {',
        '  process.stdout.write("LINE_" + String(i).padStart(4, "0") + "_" + "x".repeat(30) + "\\n");',
        '}',
      ].join(' ')

      const res = await service.runCommand({
        sessionId: 'sess-cap',
        cwd,
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
      })

      assert.equal(res.status, 'completed')
      assert.ok(res.totalBytes > 64 * 1024)
      assert.equal(res.truncated, true)
      assert.match(res.output, /LINE_1599_/)

      const runJsonBytes = Buffer.byteLength(JSON.stringify(res), 'utf8')
      assert.ok(
        runJsonBytes <= MAX_INLINE_JSON_BYTES,
        `runCommand JSON (${runJsonBytes} B) exceeded ${MAX_INLINE_JSON_BYTES} B`,
      )

      // Read page 1 starting at offset 0 (older than 16 KiB ring buffer -> reads from disk log!)
      const page1 = await service.getTaskOutput({
        sessionId: 'sess-cap',
        taskId: res.taskId,
        offset: 0,
        limitBytes: 8 * 1024,
        tail: false,
      })
      assert.equal(page1.offset, 0)
      assert.match(page1.output, /^LINE_0000_/)
      assert.equal(page1.hasMore, true)
      assert.ok(
        Buffer.byteLength(JSON.stringify(page1), 'utf8') <= MAX_INLINE_JSON_BYTES,
        'page1 JSON exceeded 9 KiB cap',
      )

      // Read page 2 right after page 1's nextOffset
      const page2 = await service.getTaskOutput({
        sessionId: 'sess-cap',
        taskId: res.taskId,
        offset: page1.nextOffset,
        limitBytes: 4 * 1024,
        tail: false,
      })
      assert.equal(page2.offset, page1.nextOffset)
      assert.ok(page2.output.length > 0)
      assert.ok(
        Buffer.byteLength(JSON.stringify(page2), 'utf8') <= MAX_INLINE_JSON_BYTES,
        'page2 JSON exceeded 9 KiB cap',
      )
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('enforces strict cross-session ownership isolation, envStale reporting, and dispose cleanup', async () => {
    const root = makeTempDir('metis-term-iso-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    let stale = false
    const service = new MetisTerminalService({
      metisHome,
      killGraceMs: 200,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
      envResolver: {
        resolveProjectEnv: async ({ baseEnv }) => ({
          env: { ...(baseEnv ?? process.env) },
          shell: {
            executable: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
            basename: process.platform === 'win32' ? 'cmd' : 'sh',
            dialect: process.platform === 'win32' ? 'cmd' : 'posix',
            source: 'platform-default',
            isZsh: false,
          },
          warnings: [],
          watchGeneration: 3,
          direnvActive: true,
          direnvBlocked: false,
        }),
        isEnvStale: async () => stale,
      },
    })

    try {
      const task = await service.runCommand({
        sessionId: 'session-A',
        cwd,
        background: true,
        command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('alive\\n'); setInterval(() => {}, 1000)"`,
      })

      const initialOut = await service.getTaskOutput({
        sessionId: 'session-A',
        taskId: task.taskId,
        offset: 0,
        waitMs: 3_000,
      })
      assert.equal(initialOut.envStale, false)

      // Flip env staleness -> running task reports envStale: true in both getTaskOutput and listTasks
      stale = true
      const staleOut = await service.getTaskOutput({
        sessionId: 'session-A',
        taskId: task.taskId,
        tail: true,
      })
      assert.equal(staleOut.envStale, true)

      const listA = await service.listTasks({ sessionId: 'session-A' })
      assert.equal(listA.tasks.length, 1)
      assert.equal(listA.tasks[0]!.envStale, true)

      // Session B MUST NOT see, read, or kill Session A's task
      const listB = await service.listTasks({ sessionId: 'session-B' })
      assert.equal(listB.tasks.length, 0)

      await assert.rejects(
        () =>
          service.getTaskOutput({
            sessionId: 'session-B',
            taskId: task.taskId,
          }),
        (err: unknown) =>
          err instanceof MetisTerminalServiceError && err.code === 'TASK_NOT_FOUND',
      )

      await assert.rejects(
        () =>
          service.controlTask({
            sessionId: 'session-B',
            taskId: task.taskId,
            action: 'kill',
          }),
        (err: unknown) =>
          err instanceof MetisTerminalServiceError && err.code === 'TASK_NOT_FOUND',
      )

      const expectedLogPath = join(service.tmpDir, `${task.taskId}.log`)
      const logWritten = await waitUntil(() => existsSync(expectedLogPath), 2_000)
      assert.equal(logWritten, true)

      await service.dispose()
      assert.equal(existsSync(expectedLogPath), false)

      await assert.rejects(
        () => service.listTasks({ sessionId: 'session-A' }),
        (err: unknown) => err instanceof MetisTerminalServiceError && err.code === 'DISPOSED',
      )
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('enforces foreground timeoutMs, completed-task FIFO eviction, and maxRunningTasksPerSession limit', async () => {
    const root = makeTempDir('metis-term-limits-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const service = new MetisTerminalService({
      metisHome,
      killGraceMs: 150,
      maxTasksPerSession: 3,
      maxRunningTasksPerSession: 2,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
    })

    try {
      // 1. Foreground timeout returns timed_out cleanly
      const timedOut = await service.runCommand({
        sessionId: 'sess-lim',
        cwd,
        timeoutMs: 180,
        command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
      })
      assert.equal(timedOut.status, 'timed_out')

      // 2. Spawn 3 more quick tasks -> completed tasks evict FIFO so total stays <= maxTasksPerSession (3)
      for (let i = 0; i < 3; i += 1) {
        const res = await service.runCommand({
          sessionId: 'sess-lim',
          cwd,
          command: `${JSON.stringify(process.execPath)} -e "console.log(${i})"`,
        })
        assert.equal(res.status, 'completed')
      }
      const listed = await service.listTasks({ sessionId: 'sess-lim' })
      assert.equal(listed.tasks.length, 3)

      // 3. Running tasks capped at maxRunningTasksPerSession (2)
      await service.runCommand({
        sessionId: 'sess-lim',
        cwd,
        background: true,
        command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
      })
      await service.runCommand({
        sessionId: 'sess-lim',
        cwd,
        background: true,
        command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
      })

      await assert.rejects(
        () =>
          service.runCommand({
            sessionId: 'sess-lim',
            cwd,
            background: true,
            command: `${JSON.stringify(process.execPath)} -e "console.log('blocked')"`,
          }),
        (err: unknown) =>
          err instanceof MetisTerminalServiceError && err.code === 'TOO_MANY_RUNNING_TASKS',
      )
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('pages multi-byte Chinese UTF-8 output cleanly across 4096-byte boundaries with zero U+FFFD', async () => {
    const root = makeTempDir('metis-term-utf8-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const service = new MetisTerminalService({
      metisHome,
      killGraceMs: 200,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
    })
    try {
      // 3-byte Chinese UTF-8 characters: 4096 % 3 === 1, so naive 4096-byte slicing splits mid-character!
      const expected = '中文测试汉字边界'.repeat(500)
      const script = `process.stdout.write(${JSON.stringify(expected)})`

      const res = await service.runCommand({
        sessionId: 'sess-utf8',
        cwd,
        shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
      })

      assert.equal(res.status, 'completed')
      assert.equal(res.totalBytes, Buffer.byteLength(expected, 'utf8'))
      assert.equal(res.output.includes('\uFFFD'), false, 'runCommand tail output must not contain U+FFFD')

      let offset = 0
      let reconstructed = ''
      let pageCount = 0

      while (true) {
        const page = await service.getTaskOutput({
          sessionId: 'sess-utf8',
          taskId: res.taskId,
          offset,
          limitBytes: 4096,
          tail: false,
        })
        pageCount += 1
        assert.equal(
          page.output.includes('\uFFFD'),
          false,
          `page ${pageCount} at offset ${offset} contained replacement char U+FFFD`,
        )
        assert.ok(
          Buffer.byteLength(JSON.stringify(page), 'utf8') <= MAX_INLINE_JSON_BYTES,
          `page ${pageCount} exceeded 9 KiB cap`,
        )
        assert.ok(page.nextOffset > offset, 'nextOffset must strictly advance')
        reconstructed += page.output
        offset = page.nextOffset
        if (!page.hasMore) break
        assert.ok(pageCount < 20, 'paging loop should finish within bounded pages')
      }

      assert.ok(pageCount >= 3, `expected at least 3 pages, got ${pageCount}`)
      assert.equal(offset, res.totalBytes)
      assert.equal(reconstructed, expected)

      // Mid-character offset (offset 1 lands on continuation byte of first 3-byte '中')
      const midPage = await service.getTaskOutput({
        sessionId: 'sess-utf8',
        taskId: res.taskId,
        offset: 1,
        limitBytes: 30,
        tail: false,
      })
      assert.equal(midPage.offset, 3)
      assert.equal(midPage.output.includes('\uFFFD'), false)
      assert.ok(midPage.output.startsWith('文测试'))

      // Tail mode slicing mid-character at head must also contain zero U+FFFD
      const tailPage = await service.getTaskOutput({
        sessionId: 'sess-utf8',
        taskId: res.taskId,
        limitBytes: 100,
        tail: true,
      })
      assert.equal(tailPage.output.includes('\uFFFD'), false)
      assert.ok(expected.endsWith(tailPage.output))
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('caps echoed command length so > 9 KiB commands stay strictly <= 9 KiB JSON', async () => {
    const root = makeTempDir('metis-term-bigcmd-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const streamed: MetisTerminalOutputChunkEvent[] = []
    const service = new MetisTerminalService({
      metisHome,
      killGraceMs: 200,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
      onOutputChunk: (ev) => {
        streamed.push(ev)
      },
    })

    try {
      const padding = 'a'.repeat(10_500)
      const hugeCommand = `${JSON.stringify(process.execPath)} -e "console.log('HUGE_OK')" # ${padding}`
      assert.ok(Buffer.byteLength(hugeCommand, 'utf8') > MAX_INLINE_JSON_BYTES)

      const res = await service.runCommand({
        sessionId: 'sess-bigcmd',
        cwd,
        shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
        command: hugeCommand,
      })

      assert.equal(res.status, 'completed')
      assert.match(res.output, /HUGE_OK/)
      assert.ok(res.command.length <= MAX_ECHO_COMMAND_CHARS)
      assert.ok(res.command.endsWith('...'))
      assert.ok(
        Buffer.byteLength(JSON.stringify(res), 'utf8') <= MAX_INLINE_JSON_BYTES,
        'runCommand JSON with huge command must fit within 9 KiB',
      )

      const out = await service.getTaskOutput({
        sessionId: 'sess-bigcmd',
        taskId: res.taskId,
        tail: true,
      })
      assert.ok(out.command.length <= MAX_ECHO_COMMAND_CHARS)
      assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= MAX_INLINE_JSON_BYTES)

      const listed = await service.listTasks({ sessionId: 'sess-bigcmd' })
      assert.equal(listed.tasks.length, 1)
      assert.ok(listed.tasks[0]!.command.length <= MAX_ECHO_COMMAND_CHARS)

      assert.ok(streamed.length > 0)
      for (const ev of streamed) {
        assert.ok(ev.command.length <= MAX_ECHO_COMMAND_CHARS)
      }
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('maps send_input on exited task or closed stdin (EPIPE) to TASK_NOT_RUNNING', async () => {
    const root = makeTempDir('metis-term-epipe-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const service = new MetisTerminalService({
      metisHome,
      killGraceMs: 200,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
    })
    try {
      // 1. Completed task rejects send_input with TASK_NOT_RUNNING
      const done = await service.runCommand({
        sessionId: 'sess-epipe',
        cwd,
        shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
        command: `${JSON.stringify(process.execPath)} -e "console.log('done')"`,
      })
      assert.equal(done.status, 'completed')

      await assert.rejects(
        () =>
          service.controlTask({
            sessionId: 'sess-epipe',
            taskId: done.taskId,
            action: 'send_input',
            input: 'late\n',
          }),
        (err: unknown) =>
          err instanceof MetisTerminalServiceError && err.code === 'TASK_NOT_RUNNING',
      )

      // 2. Running task that immediately closes stdin (fd 0) triggers kernel EPIPE on write
      if (process.platform !== 'win32') {
        const closedStdinTask = await service.runCommand({
          sessionId: 'sess-epipe',
          cwd,
          shell: '/bin/sh',
          background: true,
          command: `exec 0<&-; ${JSON.stringify(process.execPath)} -e "process.stdout.write('STDIN_CLOSED\\n'); setInterval(() => {}, 1000)"`,
        })

        const readyOut = await service.getTaskOutput({
          sessionId: 'sess-epipe',
          taskId: closedStdinTask.taskId,
          offset: 0,
          waitMs: 5_000,
        })
        assert.match(readyOut.output, /STDIN_CLOSED/)

        await assert.rejects(
          () =>
            service.controlTask({
              sessionId: 'sess-epipe',
              taskId: closedStdinTask.taskId,
              action: 'send_input',
              input: 'should-hit-epipe\n',
            }),
          (err: unknown) =>
            err instanceof MetisTerminalServiceError && err.code === 'TASK_NOT_RUNNING',
        )
      }
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('prevents concurrency bypass and orphan spawns during async resolveProjectEnv', async () => {
    const root = makeTempDir('metis-term-race-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    let releaseEnv!: () => void
    let envGate = new Promise<void>((res) => {
      releaseEnv = res
    })
    let envCalls = 0

    const service = new MetisTerminalService({
      metisHome,
      killGraceMs: 150,
      maxRunningTasksPerSession: 2,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
      envResolver: {
        resolveProjectEnv: async ({ baseEnv }) => {
          envCalls += 1
          await envGate
          return {
            env: { ...(baseEnv ?? process.env) },
            shell: {
              executable: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
              basename: process.platform === 'win32' ? 'cmd' : 'sh',
              dialect: process.platform === 'win32' ? 'cmd' : 'posix',
              source: 'override',
              isZsh: false,
            },
            warnings: [],
            watchGeneration: 1,
            direnvActive: false,
            direnvBlocked: false,
          }
        },
        isEnvStale: async () => false,
      },
    })

    try {
      // 1. Concurrent runCommand calls while resolveProjectEnv is pending respect maxRunningTasksPerSession (2)
      const p1 = service.runCommand({
        sessionId: 'sess-conc',
        cwd,
        background: true,
        command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
      })
      const p2 = service.runCommand({
        sessionId: 'sess-conc',
        cwd,
        background: true,
        command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
      })
      await assert.rejects(
        () =>
          service.runCommand({
            sessionId: 'sess-conc',
            cwd,
            background: true,
            command: `${JSON.stringify(process.execPath)} -e "console.log('overflow')"`,
          }),
        (err: unknown) =>
          err instanceof MetisTerminalServiceError && err.code === 'TOO_MANY_RUNNING_TASKS',
      )
      assert.equal(envCalls, 2)

      releaseEnv()
      const [t1, t2] = await Promise.all([p1, p2])
      assert.equal(t1.status, 'running')
      assert.equal(t2.status, 'running')
      await service.cleanupSession('sess-conc')

      // 2. cleanupSession() during pending resolveProjectEnv aborts spawn cleanly (no orphan file/process)
      envGate = new Promise<void>((res) => {
        releaseEnv = res
      })
      const markerCleanup = join(cwd, 'orphan-cleanup.marker')
      const cleanupSpawn = service.runCommand({
        sessionId: 'sess-clean',
        cwd,
        command: `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(${JSON.stringify(markerCleanup)}, 'spawned')"`,
      })
      await service.cleanupSession('sess-clean')
      releaseEnv()

      await assert.rejects(
        () => cleanupSpawn,
        (err: unknown) => err instanceof MetisTerminalServiceError && err.code === 'DISPOSED',
      )
      assert.equal(existsSync(markerCleanup), false)

      // 3. dispose() during pending resolveProjectEnv aborts spawn cleanly (no orphan file/process)
      envGate = new Promise<void>((res) => {
        releaseEnv = res
      })
      const markerDispose = join(cwd, 'orphan-dispose.marker')
      const disposeSpawn = service.runCommand({
        sessionId: 'sess-disp',
        cwd,
        command: `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(${JSON.stringify(markerDispose)}, 'spawned')"`,
      })
      const disposePromise = service.dispose()
      releaseEnv()

      await assert.rejects(
        () => disposeSpawn,
        (err: unknown) => err instanceof MetisTerminalServiceError && err.code === 'DISPOSED',
      )
      await disposePromise
      assert.equal(existsSync(markerDispose), false)
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('rejects NUL bytes in command/cwd and caps disk log size at maxTaskLogBytes', async () => {
    const root = makeTempDir('metis-term-hygiene-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const service = new MetisTerminalService({
      metisHome,
      killGraceMs: 200,
      maxTaskLogBytes: 2048,
      maxRingBufferBytes: 4096,
      resourceOverrides: DIRECT_ONLY_TEST_OVERRIDES,
    })

    try {
      await assert.rejects(
        () =>
          service.runCommand({
            sessionId: 'sess-hygiene',
            cwd,
            command: 'echo hi\0injected',
          }),
        (err: unknown) =>
          err instanceof MetisTerminalServiceError && err.code === 'INVALID_INPUT',
      )

      await assert.rejects(
        () =>
          service.runCommand({
            sessionId: 'sess-hygiene',
            cwd: `${cwd}\0bad`,
            command: 'echo hi',
          }),
        (err: unknown) =>
          err instanceof MetisTerminalServiceError && err.code === 'INVALID_INPUT',
      )

      // Emit 12 KiB of output -> disk log stays bounded at 2048 bytes while tail ring stays fresh
      const script =
        'for (let i = 0; i < 300; i++) process.stdout.write("ROW_" + String(i).padStart(4, "0") + "_" + "z".repeat(32) + "\\n");'
      const res = await service.runCommand({
        sessionId: 'sess-hygiene',
        cwd,
        shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
      })

      assert.equal(res.status, 'completed')
      assert.ok(res.totalBytes > 10_000)
      assert.match(res.output, /ROW_0299_/)

      const logPath = join(service.tmpDir, `${res.taskId}.log`)
      const written = await waitUntil(() => existsSync(logPath), 2_000)
      assert.equal(written, true)
      // Wait for stream close to settle disk size
      await service.getTaskOutput({
        sessionId: 'sess-hygiene',
        taskId: res.taskId,
        offset: 0,
        limitBytes: 512,
        tail: false,
      })
      assert.ok(statSync(logPath).size <= 2048, `expected disk log <= 2048 B, got ${statSync(logPath).size}`)
    } finally {
      await service.dispose()
      safeRemoveTree(root)
    }
  })

  it('handles injected OOM diagnosis, concurrent kill/cleanup races, diagnose errors, and prepareSpawn concurrency cleanly', async () => {
    const root = makeTempDir('metis-term-oom-injected-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    function createFakeChild(pid = 42424): {
      readonly child: ChildProcess
      readonly stdout: PassThrough
      readonly stderr: PassThrough
      emitClose(code: number | null, signal: NodeJS.Signals | null): void
    } {
      const ee = new EventEmitter()
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(ee, {
        pid,
        stdin,
        stdout,
        stderr,
        kill: () => true,
      }) as unknown as ChildProcess
      return {
        child,
        stdout,
        stderr,
        emitClose(code, signal) {
          stdout.end()
          stderr.end()
          ee.emit('close', code, signal)
        },
      }
    }

    try {
      // 1. Delayed OOM diagnosis with concurrent controlTask('kill'):
      //    must NOT mutate killReason, call terminateTree, or flip status to 'killed'.
      let releaseDiagnosis!: () => void
      const diagnosisGate = new Promise<void>((res) => {
        releaseDiagnosis = res
      })
      let terminateCalls = 0
      const evictedCleanedUnits: string[] = []
      const streamedEvents: MetisTerminalOutputChunkEvent[] = []
      const fake1 = createFakeChild(51001)
      const memLimit = 96 * 1024 * 1024
      const banner =
        '[metis-terminal] Process tree terminated by cgroup OOM killer (unit=metis-term-oom-test.scope, MemoryMax=96 MiB, MemorySwapMax=0 B). Reduce command memory footprint or adjust host METIS_TERMINAL_TASK_MEMORY_MAX / host/env-settings.json.'

      const oomIsolator: ProcessTreeIsolator = {
        async prepareSpawn(input) {
          return {
            executable: input.executable,
            argv: [...input.argv],
            cwd: input.cwd,
            env: input.childEnv,
            detached: true,
            backend: 'systemd-user-scope',
            unitName: `metis-term-${input.taskId}.scope`,
            memoryMaxBytes: memLimit,
            memorySwapMaxBytes: 0,
          }
        },
        terminateTree() {
          terminateCalls += 1
        },
        async diagnoseAndCleanupExit(): Promise<IsolatedTaskTerminationDiagnosis> {
          await diagnosisGate
          return {
            oomKilled: true,
            memoryMaxBytes: memLimit,
            memorySwapMaxBytes: 0,
            unitName: 'metis-term-oom-test.scope',
            diagnosticLine: banner,
          }
        },
        async cleanupTaskResources(plan) {
          if (plan.unitName) evictedCleanedUnits.push(plan.unitName)
        },
        async dispose() {},
      }

      const oomService = new MetisTerminalService({
        metisHome,
        isolator: oomIsolator,
        spawnImpl: (() => fake1.child) as unknown as typeof spawn,
        killGraceMs: 100,
        maxTasksPerSession: 2,
        onOutputChunk: (ev) => streamedEvents.push(ev),
      })

      try {
        const bg = await oomService.runCommand({
          sessionId: 'sess-oom',
          cwd,
          shell: '/bin/sh',
          background: true,
          command: 'node oom-alloc.js',
        })
        assert.equal(bg.status, 'running')
        fake1.stdout.write('allocating memory without trailing newline')
        // Trigger close (unintentional SIGKILL) -> enters async diagnoseAndCleanupExit
        fake1.emitClose(null, 'SIGKILL')
        // Allow microtask to enter finalizeTask (task.finalizing = true)
        await Promise.resolve()

        // Concurrent kill during async diagnosis window must NOT overwrite status to 'killed'
        const killPromise = oomService.controlTask({
          sessionId: 'sess-oom',
          taskId: bg.taskId,
          action: 'kill',
        })
        await Promise.resolve()
        assert.equal(terminateCalls, 0)

        releaseDiagnosis()
        const killRes = await killPromise
        assert.equal(killRes.status, 'failed')
        assert.equal(terminateCalls, 0)

        const outTail = await oomService.getTaskOutput({
          sessionId: 'sess-oom',
          taskId: bg.taskId,
          tail: true,
        })
        assert.equal(outTail.status, 'failed')
        assert.equal(outTail.oomKilled, true)
        assert.equal(outTail.memoryMaxBytes, memLimit)
        assert.ok(outTail.output.includes('allocating memory without trailing newline\n[metis-terminal] Process tree terminated by cgroup OOM killer'))
        assert.ok(Buffer.byteLength(JSON.stringify(outTail), 'utf8') <= MAX_INLINE_JSON_BYTES)

        const outHead = await oomService.getTaskOutput({
          sessionId: 'sess-oom',
          taskId: bg.taskId,
          offset: 0,
          tail: false,
        })
        assert.equal(outHead.oomKilled, true)
        assert.equal(outHead.memoryMaxBytes, memLimit)

        const listed = await oomService.listTasks({ sessionId: 'sess-oom', includeCompleted: true })
        assert.equal(listed.tasks.length, 1)
        assert.equal(listed.tasks[0]!.oomKilled, true)
        assert.equal(listed.tasks[0]!.memoryMaxBytes, memLimit)

        const finalStreamEvent = streamedEvents[streamedEvents.length - 1]
        assert.ok(finalStreamEvent)
        assert.equal(finalStreamEvent.running, false)
        assert.equal(finalStreamEvent.oomKilled, true)
        assert.equal(finalStreamEvent.memoryMaxBytes, memLimit)
        assert.ok(finalStreamEvent.outputTail.includes('[metis-terminal] Process tree terminated by cgroup OOM killer'))
      } finally {
        await oomService.dispose()
      }

      // 2. diagnoseAndCleanupExit throwing an error must NEVER deadlock finalizeTask
      const fake2 = createFakeChild(51002)
      const warnings: string[] = []
      const throwingIsolator: ProcessTreeIsolator = {
        async prepareSpawn(input): Promise<ProcessTreeSpawnPlan> {
          return {
            executable: input.executable,
            argv: [...input.argv],
            cwd: input.cwd,
            env: input.childEnv,
            detached: true,
            backend: 'systemd-user-scope',
            unitName: `metis-term-${input.taskId}.scope`,
          }
        },
        terminateTree() {},
        async diagnoseAndCleanupExit() {
          throw new Error('simulated dbus failure')
        },
        async cleanupTaskResources() {},
        async dispose() {},
      }
      const throwingService = new MetisTerminalService({
        metisHome,
        isolator: throwingIsolator,
        spawnImpl: (() => fake2.child) as unknown as typeof spawn,
        logger: { warn: (m) => warnings.push(m) },
      })
      try {
        const runPromise = throwingService.runCommand({
          sessionId: 'sess-throw',
          cwd,
          shell: '/bin/sh',
          command: 'node crash.js',
          waitMs: 5_000,
        })
        await new Promise((res) => setTimeout(res, 15))
        fake2.emitClose(null, 'SIGKILL')
        const res = await runPromise
        assert.equal(res.status, 'failed')
        assert.equal(res.oomKilled, undefined)
        assert.ok(warnings.some((w) => w.includes('simulated dbus failure')))
      } finally {
        await throwingService.dispose()
      }

      // 3. Async prepareSpawn concurrency bounds + cleanupSession aborts before spawnImpl + FIFO eviction cleans up scope resources
      let spawnCount = 0
      let releasePrepare!: () => void
      let prepareGate = new Promise<void>((res) => {
        releasePrepare = res
      })
      const cleanedEvicted: string[] = []
      const gatedIsolator: ProcessTreeIsolator = {
        async prepareSpawn(input) {
          await prepareGate
          return {
            executable: input.executable,
            argv: [...input.argv],
            cwd: input.cwd,
            env: input.childEnv,
            detached: true,
            backend: 'systemd-user-scope',
            unitName: `metis-term-${input.taskId}.scope`,
          }
        },
        terminateTree() {},
        async diagnoseAndCleanupExit() {
          return { oomKilled: false }
        },
        async cleanupTaskResources(plan) {
          if (plan.unitName) cleanedEvicted.push(plan.unitName)
        },
        async dispose() {},
      }

      const gatedChildren: Array<ReturnType<typeof createFakeChild>> = []
      const gatedService = new MetisTerminalService({
        metisHome,
        isolator: gatedIsolator,
        maxTasksPerSession: 2,
        maxRunningTasksPerSession: 2,
        spawnImpl: (() => {
          spawnCount += 1
          const fc = createFakeChild(52000 + spawnCount)
          gatedChildren.push(fc)
          return fc.child
        }) as unknown as typeof spawn,
      })

      try {
        // cleanupSession during pending prepareSpawn MUST prevent spawnImpl from ever being called
        const cancelledRun = gatedService.runCommand({
          sessionId: 'sess-gate',
          cwd,
          shell: '/bin/sh',
          command: 'echo never-spawn',
        })
        await Promise.resolve()
        await gatedService.cleanupSession('sess-gate')
        releasePrepare()
        await assert.rejects(
          () => cancelledRun,
          (err: unknown) => err instanceof MetisTerminalServiceError && err.code === 'DISPOSED',
        )
        assert.equal(spawnCount, 0)

        // Two concurrent runs with maxRunningTasksPerSession=2 reject a 3rd, and FIFO eviction cleans evicted unit
        prepareGate = Promise.resolve()
        const r1 = await gatedService.runCommand({
          sessionId: 'sess-fifo',
          cwd,
          shell: '/bin/sh',
          background: true,
          command: 'task-1',
        })
        const r2 = await gatedService.runCommand({
          sessionId: 'sess-fifo',
          cwd,
          shell: '/bin/sh',
          background: true,
          command: 'task-2',
        })
        await assert.rejects(
          () =>
            gatedService.runCommand({
              sessionId: 'sess-fifo',
              cwd,
              shell: '/bin/sh',
              background: true,
              command: 'task-3-overflow',
            }),
          (err: unknown) =>
            err instanceof MetisTerminalServiceError && err.code === 'TOO_MANY_RUNNING_TASKS',
        )

        // Finish task-1 so task-3 evicts task-1 and calls cleanupTaskResources on task-1's unit
        gatedChildren[0]!.emitClose(0, null)
        await new Promise((res) => setTimeout(res, 10))
        await gatedService.runCommand({
          sessionId: 'sess-fifo',
          cwd,
          shell: '/bin/sh',
          background: true,
          command: 'task-3',
        })
        assert.ok(cleanedEvicted.includes(`metis-term-${r1.taskId}.scope`))
        gatedChildren[1]!.emitClose(0, null)
        gatedChildren[2]!.emitClose(0, null)
        assert.equal(r2.status, 'running')
      } finally {
        await gatedService.dispose()
      }
    } finally {
      safeRemoveTree(root)
    }
  })

  it('Linux systemd --user live integration: enforces local 96 MiB cgroup OOM with clean unit teardown and kills setsid() grandchildren', async (t) => {
    if (process.platform !== 'linux') {
      t.skip('Linux systemd --user cgroup v2 scope integration test runs only on Linux')
      return
    }

    const suffix = randomBytes(4).toString('hex')
    // Use underscores so the test slice is a standalone top-level sibling under user@UID.service
    // (never nests under production metis-terminal.slice and creates zero intermediate parent slices).
    const testSlice = `metis_terminal_test_${process.pid}_${suffix}.slice`
    const stopTestSlice = (): void => {
      try {
        execFileSync('systemctl', ['--user', 'stop', testSlice], {
          stdio: 'ignore',
          timeout: 3_000,
        })
      } catch {
        // Best-effort cleanup of dedicated test slice.
      }
    }

    // Dynamic host capability probe: skip cleanly in minimal containers / non-delegated hosts
    let systemdScopeSupported = false
    try {
      const procCgroup = readFileSync('/proc/self/cgroup', 'utf8')
      const uid = typeof process.getuid === 'function' ? process.getuid() : -1
      const cgroupLine = procCgroup
        .split(/\r?\n/)
        .find((line) => line.trim().startsWith('0::'))
      if (cgroupLine && uid >= 0) {
        const controllersPath = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.controllers`
        const controllers = existsSync(controllersPath)
          ? readFileSync(controllersPath, 'utf8')
          : ''
        if (controllers.includes('memory') && controllers.includes('pids')) {
          execFileSync(
            'systemd-run',
            [
              '--user',
              '--scope',
              '--quiet',
              '--collect',
              `--unit=metis-term-test-probe-${process.pid}-${suffix}`,
              `--slice=${testSlice}`,
              '-p',
              'MemoryMax=67108864',
              '-p',
              'MemorySwapMax=0',
              '-p',
              'TasksMax=64',
              '-p',
              'OOMPolicy=kill',
              '--',
              '/bin/sh',
              '-c',
              ':',
            ],
            { stdio: 'ignore', timeout: 3_000 },
          )
          systemdScopeSupported = true
        }
      }
    } catch {
      systemdScopeSupported = false
    }

    if (!systemdScopeSupported) {
      stopTestSlice()
      t.skip('Host does not provide systemd --user cgroup v2 memory+pids delegation')
      return
    }

    const root = makeTempDir('metis-term-live-scope-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const liveEnv: NodeJS.ProcessEnv = {
      ...process.env,
      METIS_TERMINAL_SLICE_NAME: testSlice,
    }
    const streamedEvents: MetisTerminalOutputChunkEvent[] = []
    const oomMemoryMaxBytes = 96 * 1024 * 1024 // 100_663_296 B

    const service = new MetisTerminalService({
      metisHome,
      baseHostEnv: liveEnv,
      killGraceMs: 150,
      resourceOverrides: {
        taskMemoryMaxBytes: oomMemoryMaxBytes,
        taskMemorySwapMaxBytes: 0,
      },
      onOutputChunk: (ev) => streamedEvents.push(ev),
    })

    let grandchildPidToCleanup: number | null = null
    let detachedSurvivorPidToCleanup: number | null = null

    try {
      // 1. Live 96 MiB local cgroup OOM inside `/bin/sh -c` wrapping a Node allocator (256 MiB)
      const allocScript =
        'const bufs = []; for (let i = 0; i < 16; i++) { bufs.push(Buffer.alloc(16 * 1024 * 1024, 1)); } console.log("unexpected:" + bufs.length);'
      const oomResult = await service.runCommand({
        sessionId: 'sess-live-oom',
        cwd,
        shell: '/bin/sh',
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(allocScript)}`,
        waitMs: 10_000,
        timeoutMs: 15_000,
      })

      assert.equal(oomResult.status, 'failed')
      assert.equal(oomResult.oomKilled, true)
      assert.equal(oomResult.memoryMaxBytes, 100_663_296)
      assert.match(
        oomResult.output,
        /\[metis-terminal\] Process tree terminated by cgroup OOM killer/,
      )
      assert.ok(Buffer.byteLength(JSON.stringify(oomResult), 'utf8') <= MAX_INLINE_JSON_BYTES)

      const oomFinalEvent = [...streamedEvents]
        .reverse()
        .find((ev) => ev.taskId === oomResult.taskId && !ev.running)
      assert.ok(oomFinalEvent)
      assert.equal(oomFinalEvent.oomKilled, true)
      assert.equal(oomFinalEvent.memoryMaxBytes, 100_663_296)

      // Verify zero lingering `failed` systemd `.scope` stub immediately on runCommand return
      const unitName = `metis-term-${oomResult.taskId}.scope`
      const unitStateOut = execFileSync(
        'systemctl',
        ['--user', 'show', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'SubState', unitName],
        { encoding: 'utf8', timeout: 3_000 },
      )
      assert.equal(unitStateOut.includes('ActiveState=failed'), false, unitStateOut)
      assert.equal(unitStateOut.includes('SubState=failed'), false, unitStateOut)

      // 2. Kill a SIGTERM-immune grandchild that escaped PGID via setsid() (`detached: true`, stdio ignored)
      const pidFile = join(cwd, 'grandchild.pid')
      const spawnDetachedScript = [
        'const { spawn } = require("node:child_process");',
        'const { writeFileSync } = require("node:fs");',
        `const gc = spawn(${JSON.stringify(process.execPath)}, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
        'gc.unref();',
        'setInterval(() => {}, 1000);',
      ].join(' ')

      const bg = await service.runCommand({
        sessionId: 'sess-live-setsid',
        cwd,
        shell: '/bin/sh',
        background: true,
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(spawnDetachedScript)}`,
      })
      assert.equal(bg.status, 'running')

      const pidWritten = await waitUntil(() => existsSync(pidFile), 4_000)
      assert.equal(pidWritten, true)
      const grandchildPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1)
      grandchildPidToCleanup = grandchildPid
      assert.equal(isProcessAlive(grandchildPid), true)

      const killRes = await service.controlTask({
        sessionId: 'sess-live-setsid',
        taskId: bg.taskId,
        action: 'kill',
      })
      assert.equal(killRes.status, 'killed')

      const gcDead = await waitUntil(() => !isProcessAlive(grandchildPid), 3_000)
      assert.equal(gcDead, true, `setsid grandchild pid ${grandchildPid} escaped cgroup.kill`)
      grandchildPidToCleanup = null

      // 3. cleanupSession cleans up detached `nohup`-style grandchild that outlived an exited command
      const survivorPidFile = join(cwd, 'survivor.pid')
      const spawnSurvivorScript = [
        'const { spawn } = require("node:child_process");',
        'const { writeFileSync } = require("node:fs");',
        `const gc = spawn(${JSON.stringify(process.execPath)}, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });`,
        `writeFileSync(${JSON.stringify(survivorPidFile)}, String(gc.pid));`,
        'gc.unref();',
      ].join(' ')
      const doneCmd = await service.runCommand({
        sessionId: 'sess-live-survivor',
        cwd,
        shell: '/bin/sh',
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(spawnSurvivorScript)}`,
        waitMs: 5_000,
      })
      assert.equal(doneCmd.status, 'completed')
      const survivorPid = Number.parseInt(readFileSync(survivorPidFile, 'utf8').trim(), 10)
      assert.ok(Number.isInteger(survivorPid) && survivorPid > 1)
      detachedSurvivorPidToCleanup = survivorPid
      assert.equal(isProcessAlive(survivorPid), true)

      await service.cleanupSession('sess-live-survivor')
      const survivorDead = await waitUntil(() => !isProcessAlive(survivorPid), 3_000)
      assert.equal(survivorDead, true, `detached survivor pid ${survivorPid} survived cleanupSession`)
      detachedSurvivorPidToCleanup = null
    } finally {
      if (grandchildPidToCleanup !== null) {
        try {
          process.kill(grandchildPidToCleanup, 'SIGKILL')
        } catch {}
      }
      if (detachedSurvivorPidToCleanup !== null) {
        try {
          process.kill(detachedSurvivorPidToCleanup, 'SIGKILL')
        } catch {}
      }
      await service.dispose()
      stopTestSlice()
      safeRemoveTree(root)
    }
  })
})
