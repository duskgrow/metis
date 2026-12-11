import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const DSH_TARGET_VERSION = '0.2.2-rc.5' as const
export const ELECTRON_TARGET_VERSION = '44.11.5' as const

/**
 * Environment variables that could leak host DSH state/sessions or runtime binaries
 * into a Metis process when launched from another DSH terminal or host environment.
 */
export const LEAKED_DSH_ENV_KEYS = [
  'DSH_HOME',
  'DSH_AGENTS_HOME',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  'DSH_SESSION_ID',
  'DSH_WEB_URL',
  'DSH_DATA_DIR',
  'DSH_CONFIG_DIR',
  'DSH_CACHE_DIR',
  'DSH_STATE_DIR',
  'DSH_NODE_EXECUTABLE',
  'DSH_INSTALL_DIR',
  'DSH_SHELL',
] as const

/** Resolve Metis single state root (`METIS_HOME`, defaulting to `~/.metis`). */
export function resolveMetisHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.METIS_HOME?.trim()
  return configured ? resolve(configured) : join(homedir(), '.metis')
}

/** Resolve isolated underlying host runtime home under `METIS_HOME/host`. */
export function resolveMetisHostHome(metisHome: string): string {
  return join(resolve(metisHome), 'host')
}

/** Resolve isolated agent configuration root under `METIS_HOME/agents`. */
export function resolveMetisAgentsHome(metisHome: string): string {
  return join(resolve(metisHome), 'agents')
}

export interface IsolatedRuntimeEnvOptions {
  readonly metisHome: string
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly dshInstallDir?: string
  readonly agentsHome?: string
}

/**
 * Build a sanitized process environment for the embedded runtime so Metis
 * never reads or mutates the host machine's `~/.dsh` or `~/.agents` state
 * (even when launched from inside another DSH session).
 */
export function buildIsolatedRuntimeEnv(options: IsolatedRuntimeEnvOptions): NodeJS.ProcessEnv {
  const metisHome = resolve(options.metisHome)
  const hostHome = resolveMetisHostHome(metisHome)
  const agentsHome = options.agentsHome ? resolve(options.agentsHome) : resolveMetisAgentsHome(metisHome)

  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) }
  for (const key of LEAKED_DSH_ENV_KEYS) {
    delete env[key]
  }
  env.METIS_HOME = metisHome
  env.DSH_HOME = hostHome
  env.DSH_AGENTS_HOME = agentsHome
  if (options.dshInstallDir) {
    env.DSH_INSTALL_DIR = options.dshInstallDir
  }
  return env
}

/** Apply isolated runtime environment variables in-place to `targetEnv` (default: `process.env`). */
export function applyIsolatedRuntimeEnv(
  options: Omit<IsolatedRuntimeEnvOptions, 'baseEnv'>,
  targetEnv: NodeJS.ProcessEnv = process.env,
): { readonly metisHome: string; readonly hostHome: string; readonly agentsHome: string } {
  const next = buildIsolatedRuntimeEnv({ ...options, baseEnv: targetEnv })
  for (const key of LEAKED_DSH_ENV_KEYS) {
    delete targetEnv[key]
  }
  targetEnv.METIS_HOME = next.METIS_HOME
  targetEnv.DSH_HOME = next.DSH_HOME
  targetEnv.DSH_AGENTS_HOME = next.DSH_AGENTS_HOME
  if (next.DSH_INSTALL_DIR) {
    targetEnv.DSH_INSTALL_DIR = next.DSH_INSTALL_DIR
  }
  return {
    metisHome: next.METIS_HOME!,
    hostHome: next.DSH_HOME!,
    agentsHome: next.DSH_AGENTS_HOME!,
  }
}

export const METIS_PROFILE_BUNDLES = {
  server: [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@metis/agent-base',
    '@metis/agent-server',
    '@metis/ui-web-plugins',
  ],
  localPrivate: [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@metis/agent-base',
    '@metis/agent-server',
    '@metis/ui-web-plugins',
  ],
  headless: [
    '@deepseek-ai/dsh-base',
    '@metis/agent-base',
  ],
} as const

export const DSH_UPSTREAM_CONTRACT = {
  packages: [
    '@deepseek-ai/dsh',
    '@deepseek-ai/dsh-app-boot',
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@deepseek-ai/dsh-host-webserver',
    '@deepseek-ai/dsh-client-connection',
    '@deepseek-ai/dsh-api-gateway',
    '@deepseek-ai/dsh-api-remotes',
  ],
  referencedRowIds: {
    dshBase: ['system-prompt', 'agent-default-model'],
    dshWebApp: ['webserver', 'connection', 'web-runtime', 'ui-brand-official'],
  },
  connectionMethods: [
    'authenticatedUrl',
    'authorizeIndex',
    'authorizeConnect',
    'admit',
  ],
  clientSubpaths: [
    '@deepseek-ai/dsh-client-connection/client',
    '@deepseek-ai/dsh-api-gateway/client',
    '@deepseek-ai/dsh-api-remotes/client',
  ],
} as const

export interface HostConnectionLike {
  authenticatedUrl(baseUrl: string): string
  authorizeIndex(req: unknown, res: unknown): boolean
  authorizeConnect(req: unknown, res: unknown): void
}

export function extractProcessLaunchToken(connection: HostConnectionLike): string {
  const url = new URL(connection.authenticatedUrl('http://127.0.0.1/'))
  const token = url.searchParams.get('token')
  if (!token) {
    throw new Error('dsh-adapter: connection.authenticatedUrl() did not emit a token query parameter')
  }
  return token
}

export interface DshProfileRuntime {
  readonly installAnchor: string
  loadLayeredEnv(binName: string): unknown
  loadProfileDirectory(binName: string, dir: string, installAnchor: string): unknown
  reportSkippedBundles(binName: string, profile: unknown): void
  runProfile(options: {
    readonly environment: unknown
    readonly profile: string
    readonly resolvedProfile: {
      readonly profile: unknown
      readonly installAnchor: string
    }
    readonly patchFiles: readonly string[]
    readonly args: readonly string[]
  }): Promise<{ readonly ctx: unknown; readonly shutdown: unknown }>
}

export async function loadDshProfileRuntime(installDir?: string): Promise<DshProfileRuntime> {
  const { realpathSync } = await import('node:fs')
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const { join, resolve } = await import('node:path')

  const rawAnchor = installDir
    ? join(resolve(installDir), 'package.json')
    : createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')
  // Resolve pnpm symlinks to their real .pnpm store path so sibling packages
  // like @deepseek-ai/dsh-app-boot resolve reliably on Linux/macOS.
  let anchor = rawAnchor
  try {
    anchor = realpathSync(rawAnchor)
  } catch {
    // Keep original anchor when running inside virtual archives (e.g. app.asar).
  }

  const dshRequire = createRequire(anchor)
  const profileBootEntry = dshRequire.resolve('@deepseek-ai/dsh/profile-boot')
  const appBootEntry = dshRequire.resolve('@deepseek-ai/dsh-app-boot')

  const profileBoot = (await import(pathToFileURL(profileBootEntry).href)) as {
    INSTALL_ANCHOR?: string
    runProfile: DshProfileRuntime['runProfile']
  }
  const appBoot = (await import(pathToFileURL(appBootEntry).href)) as {
    loadLayeredEnv: DshProfileRuntime['loadLayeredEnv']
    loadProfileDirectory: DshProfileRuntime['loadProfileDirectory']
    reportSkippedBundles: DshProfileRuntime['reportSkippedBundles']
  }

  return {
    installAnchor: profileBoot.INSTALL_ANCHOR ?? anchor,
    loadLayeredEnv: appBoot.loadLayeredEnv,
    loadProfileDirectory: appBoot.loadProfileDirectory,
    reportSkippedBundles: appBoot.reportSkippedBundles,
    runProfile: profileBoot.runProfile,
  }
}

export interface NativeRuntimeProbeResult {
  readonly electron?: string
  readonly node?: string
  readonly v8?: string
  readonly loaderType: string
  readonly abi: string
}

/**
 * Probe that a target JS/Electron executable can load the upstream runtime's
 * native `node-addon-require-builtin` addon and resolve internal Node builtins.
 * Keeps all `@deepseek-ai/dsh*` internal resolution strictly inside `@metis/dsh-adapter`.
 */
export function probeNativeRuntime(
  executablePath: string,
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly timeoutMs?: number
    readonly useElectronRunAsNode?: boolean
  } = {},
): NativeRuntimeProbeResult {
  const dshPkg = realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
  const probeScript = [
    "const { createRequire } = require('node:module');",
    `const dshReq = createRequire(${JSON.stringify(dshPkg)});`,
    "const loaderPkg = dshReq.resolve('@deepseek-ai/cordis-plugin-loader/package.json');",
    "const narb = createRequire(loaderPkg)('node-addon-require-builtin');",
    "const internalLoader = narb.requireBuiltin('internal/modules/cjs/loader');",
    'console.log(JSON.stringify({',
    '  electron: process.versions.electron,',
    '  node: process.versions.node,',
    '  v8: process.versions.v8,',
    '  loaderType: typeof internalLoader,',
    '  abi: narb.getBindingInfo().abi,',
    '}));',
  ].join('\n')

  const cleanEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) }
  for (const key of LEAKED_DSH_ENV_KEYS) {
    delete cleanEnv[key]
  }
  delete cleanEnv.ELECTRON_ENABLE_LOGGING
  if (options.useElectronRunAsNode ?? true) {
    cleanEnv.ELECTRON_RUN_AS_NODE = '1'
  } else {
    delete cleanEnv.ELECTRON_RUN_AS_NODE
  }

  const result = spawnSync(executablePath, ['-e', probeScript], {
    env: cleanEnv,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 15_000,
  })

  if (result.error || result.status !== 0) {
    const errMsg = result.error ? `error=${result.error.message}, ` : ''
    throw new Error(
      `Native runtime probe failed (${errMsg}status=${String(result.status)}, signal=${String(result.signal)}):\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    )
  }

  const lines = result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  const lastLine = lines.at(-1)
  if (!lastLine) {
    throw new Error(`Native runtime probe produced empty stdout (stderr: ${result.stderr})`)
  }
  return JSON.parse(lastLine) as NativeRuntimeProbeResult
}
