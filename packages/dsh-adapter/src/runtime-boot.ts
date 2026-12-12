import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { LEAKED_DSH_ENV_KEYS } from './runtime-env.ts'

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
  const { realpathSync: realpath } = await import('node:fs')
  const { createRequire: makeRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const { join, resolve } = await import('node:path')

  const rawAnchor = installDir
    ? join(resolve(installDir), 'package.json')
    : makeRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')
  // Resolve pnpm symlinks to their real .pnpm store path so sibling packages
  // like @deepseek-ai/dsh-app-boot resolve reliably on Linux/macOS.
  let anchor = rawAnchor
  try {
    anchor = realpath(rawAnchor)
  } catch {
    // Keep original anchor when running inside virtual archives (e.g. app.asar).
  }

  const dshRequire = makeRequire(anchor)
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
