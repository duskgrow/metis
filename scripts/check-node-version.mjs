import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export function checkNodeVersion({
  expected = readFileSync(new URL('../.node-version', import.meta.url), 'utf8').trim(),
  actual = process.versions.node,
} = {}) {
  const [expMajor, expMinor] = expected.split('.').map(Number)
  const [actMajor, actMinor] = actual.split('.').map(Number)
  if (actual === expected) {
    return { ok: true, exact: true, expected, actual }
  }
  if (actMajor === expMajor && actMinor >= expMinor) {
    return {
      ok: true,
      exact: false,
      expected,
      actual,
      warning: `Using Node.js ${actual} (pinned baseline in .node-version is ${expected}).`,
    }
  }
  return {
    ok: false,
    exact: false,
    expected,
    actual,
    error:
      `Metis requires Node.js ${expected} (or compatible ${expMajor}.>=${expMinor}.x), ` +
      `but the current runtime is ${actual}. Update your Node.js version to match .node-version.`,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = checkNodeVersion()
  if (!result.ok) {
    console.error(`[check-node] ${result.error}`)
    process.exitCode = 1
  } else if (result.warning) {
    console.warn(`[check-node] WARN: ${result.warning}`)
  } else {
    console.log(`[check-node] OK (Node.js ${result.actual})`)
  }
}
