import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const workspace = fileURLToPath(new URL('..', import.meta.url))
const INTERRUPT_EXIT_CODES = {
  SIGINT: 130,
  SIGTERM: 143,
}

export function formatDuration(ms) {
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const remainder = (seconds - minutes * 60).toFixed(1)
  return `${minutes}m ${remainder}s`
}

export function spawnPnpmScript(
  script,
  {
    runner = process.env.METIS_RUN_STEPS_BIN || 'pnpm',
    cwd = workspace,
    env = process.env,
    platform = process.platform,
    spawn = spawnSync,
  } = {},
) {
  const args = ['run', script]
  const options = { cwd, env, stdio: 'inherit' }
  let result = spawn(runner, args, options)
  if (
    platform === 'win32' &&
    result.error?.code === 'ENOENT' &&
    !runner.toLowerCase().endsWith('.exe')
  ) {
    result = spawn('cmd.exe', ['/d', '/s', '/c', runner, ...args], options)
  }
  if (result.error) {
    throw result.error
  }
  return {
    status: result.status,
    signal: result.signal ?? null,
  }
}

function normalizeStepOutcome(raw) {
  if (typeof raw === 'number') return { status: raw, signal: null }
  if (raw && typeof raw === 'object') {
    return { status: raw.status ?? null, signal: raw.signal ?? null }
  }
  return { status: 1, signal: null }
}

export function runSteps(
  steps,
  {
    runStep = spawnPnpmScript,
    now = () => performance.now(),
    log = (line) => console.log(line),
  } = {},
) {
  const results = []
  const totalStart = now()
  let interruptedSignal = null

  for (const step of steps) {
    log(`\n==> pnpm run ${step}`)
    const stepStart = now()
    let exitCode
    let signal = null
    let errorMessage
    try {
      const outcome = normalizeStepOutcome(runStep(step))
      signal = outcome.signal
      exitCode = signal ? (INTERRUPT_EXIT_CODES[signal] ?? 1) : (outcome.status ?? 1)
    } catch (error) {
      exitCode = 1
      errorMessage = error instanceof Error ? error.message : String(error)
      log(`error running step ${step}: ${errorMessage}`)
    }
    const durationMs = Math.max(0, now() - stepStart)
    results.push({
      step,
      exitCode,
      passed: exitCode === 0 && !signal,
      durationMs,
      ...(signal ? { signal } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    })

    if (signal && Object.hasOwn(INTERRUPT_EXIT_CODES, signal)) {
      interruptedSignal = signal
      log(`interrupted by ${signal} during step ${step}; stopping remaining steps.`)
      break
    }
  }

  const totalDurationMs = Math.max(0, now() - totalStart)
  const failed = results.filter((entry) => !entry.passed)
  const exitCode = interruptedSignal
    ? INTERRUPT_EXIT_CODES[interruptedSignal]
    : failed.length === 0
      ? 0
      : 1
  return {
    results,
    totalDurationMs,
    allPassed: failed.length === 0 && !interruptedSignal,
    exitCode,
    ...(interruptedSignal ? { interruptedSignal } : {}),
  }
}

function formatStatus(entry) {
  if (entry.passed) return 'PASS'
  if (entry.signal) return `FAIL (${entry.signal})`
  return 'FAIL'
}

export function formatSummary({ results, totalDurationMs }) {
  const stepWidth = Math.max('STEP'.length, ...results.map((entry) => entry.step.length))
  const statusWidth = Math.max('STATUS'.length, ...results.map((entry) => formatStatus(entry).length))
  const codeWidth = Math.max('CODE'.length, ...results.map((entry) => String(entry.exitCode).length))
  const durationWidth = Math.max(
    'DURATION'.length,
    ...results.map((entry) => formatDuration(entry.durationMs).length),
    formatDuration(totalDurationMs).length,
  )

  const header = [
    'STEP'.padEnd(stepWidth),
    'STATUS'.padEnd(statusWidth),
    'CODE'.padStart(codeWidth),
    'DURATION'.padStart(durationWidth),
  ].join('  ')
  const separator = '-'.repeat(header.length)
  const rows = results.map((entry) =>
    [
      entry.step.padEnd(stepWidth),
      formatStatus(entry).padEnd(statusWidth),
      String(entry.exitCode).padStart(codeWidth),
      formatDuration(entry.durationMs).padStart(durationWidth),
    ].join('  '),
  )
  const passedCount = results.filter((entry) => entry.passed).length
  const failedCount = results.length - passedCount
  const footer = `Total: ${passedCount}/${results.length} passed, ${failedCount} failed (${formatDuration(totalDurationMs)})`

  return ['', separator, header, separator, ...rows, separator, footer].join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const steps = process.argv.slice(2)
  if (steps.length === 0) {
    console.error('Usage: node scripts/run-steps.mjs <pnpm-script-1> [pnpm-script-2 ...]')
    process.exitCode = 2
  } else {
    const summary = runSteps(steps)
    console.log(formatSummary(summary))
    process.exitCode = summary.exitCode
  }
}
