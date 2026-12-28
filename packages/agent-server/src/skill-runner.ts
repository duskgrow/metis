import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import type { HostSessionOrigin, MetisRoleArchetype } from '@metis/protocol'
import type { MetisSkillScope, MetisSkillTrustStatus } from '@metis/protocol/skills'
import type { MetisTerminalService } from './metis-terminal-service.ts'
import { MetisSkillRegistry, MetisSkillRegistryError } from './skills.ts'

const DEFAULT_SKILL_RUN_TIMEOUT_MS = 60_000
const MAX_SKILL_RUN_TIMEOUT_MS = 300_000
const MAX_SKILL_RUN_ARGS = 64

export interface SkillScriptExecPlan {
  readonly executable: string
  readonly argv: readonly string[]
}

function readShebangLine(filePath: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(256)
    const bytesRead = readSync(fd, buf, 0, buf.length, 0)
    if (bytesRead < 2) return undefined
    const head = buf.subarray(0, bytesRead).toString('utf8')
    if (!head.startsWith('#!')) return undefined
    const nlIdx = head.indexOf('\n')
    return (nlIdx >= 0 ? head.slice(2, nlIdx) : head.slice(2)).trim()
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function isPosixExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return false
  try {
    const mode = statSync(filePath).mode
    return (mode & 0o111) !== 0
  } catch {
    return false
  }
}

/**
 * Determine a direct `shell: false` `(executable, argv)` invocation plan for a bundled skill script.
 * Arguments are passed verbatim as separate argv slots and NEVER parsed by a shell.
 */
export function resolveSkillScriptExecPlan(
  scriptAbsolutePath: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): SkillScriptExecPlan {
  const ext = extname(scriptAbsolutePath).toLowerCase()
  const shebang = readShebangLine(scriptAbsolutePath)

  // On POSIX, directly executable files with a shebang can run via kernel execve (shell: false)
  if (shebang && isPosixExecutable(scriptAbsolutePath, platform)) {
    return {
      executable: scriptAbsolutePath,
      argv: [...args],
    }
  }

  // Parse explicit interpreter from shebang when file lacks +x or on Windows
  if (shebang) {
    const tokens = shebang.split(/\s+/).filter(Boolean)
    if (tokens.length > 0) {
      if (tokens[0] === '/usr/bin/env' && tokens.length >= 2) {
        const envArgs = tokens[1] === '-S' ? tokens.slice(2) : tokens.slice(1)
        const interp = envArgs[0]
        if (interp) {
          return {
            executable: interp === 'node' ? process.execPath : interp,
            argv: [...envArgs.slice(1), scriptAbsolutePath, ...args],
          }
        }
      } else {
        const interp = tokens[0]!
        return {
          executable: interp.endsWith('/node') ? process.execPath : interp,
          argv: [...tokens.slice(1), scriptAbsolutePath, ...args],
        }
      }
    }
  }

  switch (ext) {
    case '.py':
      return {
        executable: platform === 'win32' ? 'python' : 'python3',
        argv: [scriptAbsolutePath, ...args],
      }
    case '.js':
    case '.mjs':
    case '.cjs':
      return {
        executable: process.execPath,
        argv: [scriptAbsolutePath, ...args],
      }
    case '.ts':
    case '.mts':
      return {
        executable: process.execPath,
        argv: ['--experimental-strip-types', scriptAbsolutePath, ...args],
      }
    case '.sh':
      return {
        executable: 'bash',
        argv: [scriptAbsolutePath, ...args],
      }
    case '.ps1':
      return {
        executable: 'pwsh',
        argv: ['-NoProfile', '-NonInteractive', '-File', scriptAbsolutePath, ...args],
      }
    default:
      if (isPosixExecutable(scriptAbsolutePath, platform)) {
        return {
          executable: scriptAbsolutePath,
          argv: [...args],
        }
      }
      throw new MetisSkillRegistryError(
        400,
        'SKILL_SCRIPT_UNSUPPORTED_RUNTIME',
        `Unsupported or non-executable skill script extension: ${ext || '(none)'}`,
      )
  }
}

export interface ExecuteSkillScriptInput {
  readonly registry: MetisSkillRegistry
  readonly terminalService: MetisTerminalService
  readonly sessionId: string
  readonly name: string
  readonly script: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly execCwd?: string
  readonly requireTrusted?: boolean
  readonly timeoutMs?: number
  readonly origin?: HostSessionOrigin
  readonly roleId?: string
  readonly roleArchetype?: MetisRoleArchetype | string
}

export interface ExecuteSkillScriptResult {
  readonly ok: boolean
  readonly name: string
  readonly script: string
  readonly args: readonly string[]
  readonly scope: MetisSkillScope
  readonly trustStatus: MetisSkillTrustStatus
  readonly trustVerified: boolean
  readonly taskId: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly output: string
  readonly truncated: boolean
  readonly warnings: readonly string[]
}

/**
 * Execute a bundled skill script via `MetisTerminalService` with `shell: false`,
 * live SHA-256 verification, cgroup v2 isolation, and direnv project environment.
 */
export async function executeSkillScript(
  input: ExecuteSkillScriptInput,
): Promise<ExecuteSkillScriptResult> {
  const args = Array.isArray(input.args)
    ? input.args.slice(0, MAX_SKILL_RUN_ARGS).map((item) => String(item))
    : []

  const resolved = input.registry.resolveScriptForRun({
    name: input.name,
    script: input.script,
    cwd: input.cwd,
    origin: input.origin,
    roleId: input.roleId,
    roleArchetype: input.roleArchetype,
  })
  if (input.requireTrusted && !resolved.trustVerified) {
    throw new MetisSkillRegistryError(
      403,
      'SKILL_SCRIPT_UNTRUSTED',
      `Skill "${resolved.skill.name}" script "${resolved.scriptRelativePath}" is not trusted or has drifted on disk`,
    )
  }

  const execPlan = resolveSkillScriptExecPlan(resolved.scriptAbsolutePath, args)
  const timeoutMs = Math.min(
    MAX_SKILL_RUN_TIMEOUT_MS,
    Math.max(1_000, Math.trunc(input.timeoutMs ?? DEFAULT_SKILL_RUN_TIMEOUT_MS)),
  )
  const effectiveCwd = input.execCwd?.trim() || input.cwd?.trim() || resolved.skill.baseDir || process.cwd()
  const displayCommand = `skill_run ${resolved.skill.name} ${resolved.scriptRelativePath}${
    args.length > 0 ? ` ${args.join(' ')}` : ''
  }`

  const runResult = await input.terminalService.runCommand({
    sessionId: input.sessionId,
    command: displayCommand,
    cwd: effectiveCwd,
    background: false,
    waitMs: timeoutMs,
    timeoutMs,
    directExec: execPlan,
  })

  return {
    ok: runResult.exitCode === 0,
    name: resolved.skill.name,
    script: resolved.scriptRelativePath,
    args,
    scope: resolved.skill.scope,
    trustStatus: resolved.trustStatus,
    trustVerified: resolved.trustVerified,
    taskId: runResult.taskId,
    exitCode: runResult.exitCode,
    signal: runResult.signal,
    output: runResult.output,
    truncated: runResult.truncated,
    warnings: runResult.warnings,
  }
}
