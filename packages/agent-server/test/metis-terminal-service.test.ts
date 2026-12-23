import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  MAX_ECHO_COMMAND_CHARS,
  MAX_INLINE_JSON_BYTES,
  MetisTerminalService,
  MetisTerminalServiceError,
  type MetisTerminalOutputChunkEvent,
} from '../src/metis-terminal-service.ts'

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

describe('MetisTerminalService', () => {
  it('captures foreground command output, exit status, and model-safe env defaults', async () => {
    const root = makeTempDir('metis-term-fg-')
    const metisHome = join(root, 'metis-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    const service = new MetisTerminalService({ metisHome, killGraceMs: 200 })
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

    const service = new MetisTerminalService({ metisHome, killGraceMs: 200 })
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

    const service = new MetisTerminalService({ metisHome, killGraceMs: 200 })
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

    const service = new MetisTerminalService({ metisHome, killGraceMs: 200 })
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
})
