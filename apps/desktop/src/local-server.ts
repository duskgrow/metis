import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { buildIsolatedRuntimeEnv, resolveMetisHome } from '@metis/dsh-adapter'

function isPlainNodeBinary(executablePath: string): boolean {
  const base = executablePath.split(/[\\/]/).pop() ?? ''
  return /^node(?:\.exe)?$/i.test(base)
}

/**
 * Resolve the runtime executable for spawning `@metis/server`.
 * Metis Desktop is self-contained: by default it reuses its own pinned Electron
 * executable (`process.execPath`) with `ELECTRON_RUN_AS_NODE=1` and never depends
 * on a system-installed `node` binary on PATH. Only an explicit `runtimeExecutable`
 * or `METIS_LOCAL_SERVER_EXECUTABLE` overrides this.
 */
export function resolveLocalServerExecutable(options: {
  readonly explicitExecutable?: string
  readonly env?: NodeJS.ProcessEnv
  readonly currentExecPath?: string
  readonly isElectronHost?: boolean
}): { readonly executable: string; readonly useElectronRunAsNode: boolean } {
  const env = options.env ?? process.env
  const currentExecPath = options.currentExecPath ?? process.execPath
  const isElectronHost = options.isElectronHost ?? typeof process.versions.electron === 'string'

  const explicit = options.explicitExecutable?.trim() || env.METIS_LOCAL_SERVER_EXECUTABLE?.trim()
  if (explicit) {
    return {
      executable: explicit,
      useElectronRunAsNode: !isPlainNodeBinary(explicit),
    }
  }

  return {
    executable: currentExecPath,
    useElectronRunAsNode: isElectronHost || !isPlainNodeBinary(currentExecPath),
  }
}

export type LocalServerPhase = 'stopped' | 'starting' | 'ready' | 'error'

export interface LocalServerState {
  readonly phase: LocalServerPhase
  /** Authenticated startup URL printed by the host runtime (http://127.0.0.1:<port>/?token=...). */
  readonly authenticatedUrl?: string
  /** Clean origin URL (http://127.0.0.1:<port>). */
  readonly originUrl?: string
  readonly error?: string
  readonly pid?: number
}

export interface ManagedLocalNodeOptions {
  /** Path to `@metis/server` dist/bin.js. */
  readonly serverBinPath: string
  /** Single Metis state root (`METIS_HOME`); embedded runtime state is isolated under `<metisHome>/host`. */
  readonly metisHome?: string
  /**
   * Executable to spawn for `@metis/server`.
   * Defaults to `METIS_LOCAL_SERVER_EXECUTABLE` if explicitly set, otherwise
   * `process.execPath` (with `ELECTRON_RUN_AS_NODE=1` when hosted inside Electron).
   */
  readonly runtimeExecutable?: string
  /** Optional explicit DSH_INSTALL_DIR when running against a local runtime install. */
  readonly dshInstallDir?: string
  /** Optional profile directory for the private local server. */
  readonly profileDir?: string
  /** Optional authorized_devices.json path (Desktop auto-authorizes itself here). */
  readonly authorizedDevicesFile?: string
  readonly host?: string
  readonly port?: number
  readonly startupTimeoutMs?: number
}

const DSH_WEB_URL_REGEX = /dsh web:\s*(https?:\/\/\S+)/i

/**
 * Manages the Desktop app's private local Metis Server instance.
 * Guarantees Desktop works completely offline / standalone when no remote Hub is configured.
 */
export class PrivateLocalServerManager extends EventEmitter {
  private child: ChildProcess | undefined
  private state: LocalServerState = { phase: 'stopped' }
  private readonly options: ManagedLocalNodeOptions
  private readonly recentLogs: string[] = []

  constructor(options: ManagedLocalNodeOptions) {
    super()
    this.options = options
  }

  getState(): LocalServerState {
    return this.state
  }

  getRecentLogs(): readonly string[] {
    return this.recentLogs
  }

  private setState(next: LocalServerState): void {
    this.state = next
    this.emit('state', next)
  }

  private pushLog(line: string): void {
    this.recentLogs.push(line)
    if (this.recentLogs.length > 200) {
      this.recentLogs.shift()
    }
    this.emit('log', line)
  }

  /**
   * Start the private local Metis Server and resolve once DSH reports its bound URL.
   */
  async start(): Promise<LocalServerState> {
    if (this.state.phase === 'ready' && this.child) {
      return this.state
    }
    if (this.child) {
      this.stop()
    }

    const host = this.options.host ?? '127.0.0.1'
    const port = this.options.port ?? 0
    const timeoutMs = this.options.startupTimeoutMs ?? 30_000
    const runtime = resolveLocalServerExecutable({
      explicitExecutable: this.options.runtimeExecutable,
      env: process.env,
    })

    const cliArgs = [
      this.options.serverBinPath,
      'start',
      '--host',
      host,
      '--port',
      String(port),
    ]
    if (this.options.profileDir) {
      cliArgs.push('--profile-dir', this.options.profileDir)
    }
    if (this.options.dshInstallDir) {
      cliArgs.push('--dsh-dir', this.options.dshInstallDir)
    }

    this.setState({ phase: 'starting' })

    const metisHome = this.options.metisHome ?? resolveMetisHome()
    const isolatedEnv = buildIsolatedRuntimeEnv({
      metisHome,
      baseEnv: process.env,
      dshInstallDir: this.options.dshInstallDir,
    })

    const spawnEnv: NodeJS.ProcessEnv = {
      ...isolatedEnv,
      METIS_LOCAL_PRIVATE: '1',
      ...(this.options.authorizedDevicesFile
        ? { METIS_AUTHORIZED_DEVICES_FILE: this.options.authorizedDevicesFile }
        : {}),
    }
    if (runtime.useElectronRunAsNode) {
      spawnEnv.ELECTRON_RUN_AS_NODE = '1'
    } else {
      delete spawnEnv.ELECTRON_RUN_AS_NODE
    }

    const child = spawn(runtime.executable, cliArgs, {
      env: spawnEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child

    return new Promise<LocalServerState>((resolve) => {
      let settled = false
      let stdoutBuf = ''
      let stderrBuf = ''

      const finish = (next: LocalServerState): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.setState(next)
        resolve(next)
      }

      const timer = setTimeout(() => {
        if (this.child === child) {
          this.child = undefined
        }
        try {
          child.kill()
        } catch {
          // Ignore already-exited child.
        }
        finish({
          phase: 'error',
          error: `Local private server timed out after ${timeoutMs}ms`,
          pid: child.pid,
        })
      }, timeoutMs)

      const inspectLine = (line: string): void => {
        if (!line) return
        this.pushLog(line)
        const match = DSH_WEB_URL_REGEX.exec(line)
        if (match && match[1]) {
          const authenticatedUrl = match[1].trim()
          let originUrl: string | undefined
          try {
            originUrl = new URL(authenticatedUrl).origin
          } catch {
            originUrl = undefined
          }
          finish({
            phase: 'ready',
            authenticatedUrl,
            originUrl,
            pid: child.pid,
          })
        }
      }

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuf += chunk
        const lines = stdoutBuf.split(/\r?\n/u)
        stdoutBuf = lines.pop() ?? ''
        for (const line of lines) inspectLine(line)
      })

      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        stderrBuf += chunk
        const lines = stderrBuf.split(/\r?\n/u)
        stderrBuf = lines.pop() ?? ''
        for (const line of lines) inspectLine(line)
      })

      child.once('error', (error) => {
        finish({
          phase: 'error',
          error: error.message,
        })
      })

      child.once('exit', (code, signal) => {
        if (this.child === child) {
          this.child = undefined
        }
        if (!settled) {
          const tail = this.recentLogs.slice(-5).join('\n')
          finish({
            phase: 'error',
            error: `Local server exited early (code=${String(code)}, signal=${String(signal)})${tail ? `\n${tail}` : ''}`,
          })
        } else if (this.state.phase === 'ready') {
          this.setState({
            phase: 'error',
            error: `Local server exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          })
        }
      })
    })
  }

  stop(): void {
    const child = this.child
    this.child = undefined
    this.setState({ phase: 'stopped' })
    if (!child) return
    try {
      child.kill()
    } catch {
      // Ignore already-exited child.
    }
  }
}
