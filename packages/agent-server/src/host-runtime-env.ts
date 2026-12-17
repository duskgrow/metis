import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter as pathDelimiter, join } from 'node:path'
import {
  buildUserShellPathProbeArgv,
  detectUserShell,
  parseUserShellPathProbeOutput,
} from '@metis/dsh-adapter'

const USER_SHELL_PATH_PROBE_TIMEOUT_MS = 10_000
const USER_SHELL_PATH_PROBE_MAX_BYTES = 1024 * 1024

let cachedUserShellPath: Promise<string | undefined> | undefined

/**
 * Expand a leading `~` or `~/` / `~\` against the host user's home directory.
 * Non-tilde paths are returned trimmed and unchanged so callers can still apply
 * strict `isAbsolute()` validation.
 */
export function expandHostCwd(
  rawCwd: string,
  homeDirOrEnv?: string | NodeJS.ProcessEnv,
): string {
  const trimmed = rawCwd.trim()
  if (!trimmed) return ''
  const resolvedHome =
    typeof homeDirOrEnv === 'string'
      ? homeDirOrEnv
      : homeDirOrEnv?.HOME?.trim() || homeDirOrEnv?.USERPROFILE?.trim() || homedir()
  if (trimmed === '~') return resolvedHome
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(resolvedHome, trimmed.slice(2))
  }
  return trimmed
}

/**
 * Merge two PATH strings while preserving priority order and removing duplicate
 * entries. Guarantees existing daemon PATH entries are never lost when adding
 * directories discovered from the user's login interactive shell.
 */
export function mergePathEntries(
  preferredPath: string | undefined,
  fallbackPath: string | undefined,
  delimiter = pathDelimiter,
): string | undefined {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const raw of [preferredPath, fallbackPath]) {
    if (!raw) continue
    for (const segment of raw.split(delimiter)) {
      const cleaned = segment.trim()
      if (!cleaned || seen.has(cleaned)) continue
      seen.add(cleaned)
      merged.push(cleaned)
    }
  }
  return merged.length > 0 ? merged.join(delimiter) : undefined
}

export interface ProbeHostUserShellPathOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly timeoutMs?: number
  readonly homeDir?: string
}

/**
 * Probe `PATH` from the user's login interactive shell on POSIX hosts so
 * headless `systemd --user` daemons and non-login SSH servers can locate user
 * binaries (`git`, `agy`, `codex`, `opencode`, `pi`, etc.).
 */
export function probeHostUserShellPath(
  options: ProbeHostUserShellPathOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return Promise.resolve(undefined)
  const env = { ...(options.env ?? process.env) }
  const shell = detectUserShell({ env, platform })
  const argv = buildUserShellPathProbeArgv(shell)
  const command = argv[0]
  if (!command) return Promise.resolve(undefined)
  const args = argv.slice(1)
  const timeoutMs = options.timeoutMs ?? USER_SHELL_PATH_PROBE_TIMEOUT_MS
  return new Promise((resolvePromise) => {
    let settled = false
    let output = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolvePromise(value)
    }
    let child: ReturnType<typeof spawn> | undefined
    try {
      child = spawn(command, args, {
        cwd: options.homeDir ?? homedir(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch {
      finish(undefined)
      return
    }
    if (!child) {
      finish(undefined)
      return
    }
    const proc = child
    timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Ignore already exited shell.
      }
      finish(undefined)
    }, timeoutMs)
    timer.unref?.()
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => {
      output += chunk
      if (output.length > USER_SHELL_PATH_PROBE_MAX_BYTES) {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore already exited shell.
        }
        finish(undefined)
      }
    })
    proc.stderr?.resume()
    proc.on('error', () => finish(undefined))
    proc.on('close', (code) => {
      finish(code === 0 ? parseUserShellPathProbeOutput(output) : undefined)
    })
  })
}

/** Process-cached login-shell PATH lookup shared by git, ACP, and future RPC engines. */
export function resolveHostUserShellPath(): Promise<string | undefined> {
  cachedUserShellPath ??= probeHostUserShellPath()
  return cachedUserShellPath
}

/** Reset the cached shell PATH probe (for deterministic tests). */
export function resetHostUserShellPathCache(): void {
  cachedUserShellPath = undefined
}

export interface ResolveHostCommandEnvOptions {
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly userShellPathResolver?: () => Promise<string | undefined>
  /** When false, replaces PATH with userShellPath verbatim when resolved (default: true, merges fallback PATH). */
  readonly mergeFallbackPath?: boolean
  readonly extraEnv?: NodeJS.ProcessEnv
  readonly deleteKeys?: readonly string[]
}

function normalizeEnvPathKey(env: NodeJS.ProcessEnv): void {
  const pathKeys = Object.keys(env).filter(
    (key) => key.toUpperCase() === 'PATH' && env[key] !== undefined,
  )
  if (pathKeys.length === 0) return
  const value = env.PATH ?? env[pathKeys[0]!]
  for (const key of pathKeys) delete env[key]
  if (value !== undefined) env.PATH = value
}

/**
 * Build a command execution environment enriched with the host user's login
 * shell `PATH`, preserving any existing `PATH` entries as fallback by default.
 */
export async function resolveHostCommandEnv(
  options: ResolveHostCommandEnvOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const baseEnv: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) }
  normalizeEnvPathKey(baseEnv)
  const extraEnv = options.extraEnv ? { ...options.extraEnv } : undefined
  if (extraEnv) normalizeEnvPathKey(extraEnv)
  const resolver = options.userShellPathResolver ?? resolveHostUserShellPath
  const userPath = await resolver().catch(() => undefined)
  const resolvedPath =
    options.mergeFallbackPath === false
      ? (userPath ?? baseEnv.PATH)
      : mergePathEntries(userPath, baseEnv.PATH)
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...(resolvedPath ? { PATH: resolvedPath } : {}),
    ...(extraEnv ?? {}),
  }
  normalizeEnvPathKey(env)
  if (options.deleteKeys) {
    for (const key of options.deleteKeys) {
      delete env[key]
    }
  }
  return env
}
