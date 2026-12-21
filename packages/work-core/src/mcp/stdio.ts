import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createWorkKernel } from '../kernel.ts'
import { type WorkId, WorkKernelError } from '../types.ts'
import {
  assertValidWorkMcpRole,
  createWorkMcpServer,
  normalizeMcpActor,
  serveWorkMcpStdio,
  type WorkMcpRole,
} from './server.ts'

export interface WorkMcpStdioCliOptions {
  readonly dataDir: string
  readonly role: WorkMcpRole
  readonly boundWorkId?: WorkId
  readonly maxMessageBytes?: number
  readonly actor?: string
}

export interface WorkMcpStdioCliDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly input?: NodeJS.ReadableStream
  readonly output?: NodeJS.WritableStream
  readonly stderr?: (line: string) => void
  readonly signal?: AbortSignal
  readonly registerProcessSignals?: boolean
}

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  'data-dir',
  'home',
  'role',
  'work',
  'max-bytes',
  'actor',
])

function parsePositiveInt(raw: string, optionName: string): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Invalid --${optionName} '${raw}': expected a positive integer`,
    )
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Invalid --${optionName} '${raw}': expected a positive integer`,
    )
  }
  return parsed
}

export function parseWorkMcpStdioArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): WorkMcpStdioCliOptions {
  let explicitDataDir: string | undefined
  let explicitHome: string | undefined
  let role: WorkMcpRole = 'execute'
  let boundWorkId: WorkId | undefined
  let maxMessageBytes: number | undefined
  let rawActor: string | undefined
  const seenFlags = new Set<string>()

  const applyOption = (key: string, value: string): void => {
    if (!VALUE_FLAGS.has(key)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown option --${key}`)
    }
    if (seenFlags.has(key)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Duplicate option --${key} is not allowed`)
    }
    if (
      (key === 'data-dir' && seenFlags.has('home')) ||
      (key === 'home' && seenFlags.has('data-dir'))
    ) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        'Conflicting options --data-dir and --home cannot both be specified',
      )
    }
    seenFlags.add(key)

    if (key === 'role') {
      if (value.length === 0) {
        throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing value for --role')
      }
      role = assertValidWorkMcpRole(value)
      return
    }

    const trimmed = value.trim()
    if (trimmed.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Missing value for --${key}`)
    }
    switch (key) {
      case 'data-dir':
        if (trimmed.includes('\0')) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Invalid --data-dir: NUL byte rejected')
        }
        explicitDataDir = resolve(cwd, trimmed)
        break
      case 'home':
        if (trimmed.includes('\0')) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Invalid --home: NUL byte rejected')
        }
        explicitHome = resolve(cwd, trimmed)
        break
      case 'work':
        boundWorkId = trimmed as WorkId
        break
      case 'max-bytes':
        maxMessageBytes = parsePositiveInt(trimmed, 'max-bytes')
        break
      case 'actor':
        rawActor = value
        break
      default:
        throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown option --${key}`)
    }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token === '--') {
      if (i + 1 < argv.length) {
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Unexpected positional argument '${argv[i + 1]}'`,
        )
      }
      break
    }
    if (!token.startsWith('--')) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Unexpected positional argument '${token}'`)
    }
    const eqIdx = token.indexOf('=')
    if (eqIdx !== -1) {
      const key = token.slice(2, eqIdx)
      const val = token.slice(eqIdx + 1)
      applyOption(key, val)
      continue
    }
    const key = token.slice(2)
    if (!VALUE_FLAGS.has(key)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Unknown option --${key}`)
    }
    const next = argv[i + 1]
    if (next === undefined || next === '--' || next.startsWith('--')) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Missing value for --${key}`)
    }
    applyOption(key, next)
    i += 1
  }

  const normalizedActor = rawActor !== undefined ? normalizeMcpActor(rawActor, role) : undefined

  const envHome = env.METIS_HOME?.trim()
  const dataDir =
    explicitDataDir ??
    (explicitHome
      ? join(explicitHome, 'work')
      : join(envHome && envHome.length > 0 ? resolve(cwd, envHome) : join(homedir(), '.metis'), 'work'))

  return {
    dataDir,
    role,
    ...(boundWorkId ? { boundWorkId } : {}),
    ...(maxMessageBytes !== undefined ? { maxMessageBytes } : {}),
    ...(normalizedActor !== undefined ? { actor: normalizedActor } : {}),
  }
}

export async function runWorkMcpStdioCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: WorkMcpStdioCliDeps = {},
): Promise<number> {
  const stderr = deps.stderr ?? ((line: string) => console.error(line))
  const cwd = deps.cwd ?? process.cwd()
  const env = deps.env ?? process.env

  let parsed: WorkMcpStdioCliOptions
  try {
    parsed = parseWorkMcpStdioArgs(argv, env, cwd)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stderr(`[metis-work-mcp] ${message}`)
    return 1
  }

  const abortController = new AbortController()
  const onExternalAbort = (): void => {
    abortController.abort()
  }
  const onProcessSignal = (): void => {
    abortController.abort()
  }

  if (deps.signal) {
    if (deps.signal.aborted) {
      abortController.abort()
    } else {
      deps.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  const registerSignals = deps.registerProcessSignals !== false
  if (registerSignals) {
    process.on('SIGINT', onProcessSignal)
    process.on('SIGTERM', onProcessSignal)
  }

  const kernel = createWorkKernel({ dataDir: parsed.dataDir })
  try {
    if (parsed.boundWorkId) {
      kernel.requireWork(parsed.boundWorkId)
    }
    const server = createWorkMcpServer(kernel, {
      role: parsed.role,
      boundWorkId: parsed.boundWorkId,
      actor: parsed.actor,
      cwd,
    })
    await serveWorkMcpStdio({
      server,
      input: deps.input ?? process.stdin,
      output: deps.output ?? process.stdout,
      maxMessageBytes: parsed.maxMessageBytes,
      signal: abortController.signal,
    })
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stderr(`[metis-work-mcp] ${message}`)
    return 1
  } finally {
    kernel.close()
    deps.signal?.removeEventListener('abort', onExternalAbort)
    if (registerSignals) {
      process.off('SIGINT', onProcessSignal)
      process.off('SIGTERM', onProcessSignal)
    }
  }
}

function isMainModule(): boolean {
  const entryArg = process.argv[1]
  if (!entryArg) return false
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url))
    const argvPath = realpathSync(resolve(entryArg))
    return selfPath === argvPath
  } catch {
    return pathToFileURL(resolve(entryArg)).href === import.meta.url
  }
}

if (isMainModule()) {
  void runWorkMcpStdioCli().then((code) => {
    if (code !== 0) {
      process.exitCode = code
    }
  })
}
