import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export interface DshClientPluginModule {
  readonly inject?: readonly string[]
  readonly apply: (ctx: unknown) => unknown
}

export interface DshApiRemotesPluginModule extends DshClientPluginModule {
  readonly inject: readonly string[]
  readonly apply: (ctx: unknown) => Promise<() => Promise<void>>
}

export interface DshClientRuntimeModules {
  readonly typertRegistry: DshClientPluginModule
  readonly apiGateway: DshClientPluginModule
  readonly apiRemotes: DshApiRemotesPluginModule
}

interface BrowserModuleLoaderEntry {
  readonly id?: string
  readonly factory: (req: (specifier: string) => unknown) => unknown
}

interface MinimalBrowserWindow {
  readonly __ModuleLoader__: {
    load(entry: BrowserModuleLoaderEntry): void
  }
}

let cachedRemotesModule: DshApiRemotesPluginModule | undefined
let cachedRuntimeModulesPromise: Promise<DshClientRuntimeModules> | undefined

/**
 * Normalize a direct or Hub-proxied node base URL so it always carries a single
 * trailing slash and no query/hash. Required so `new URL('api/remote.mux', base)`
 * preserves Hub `/nodes/<nodeId>/` path prefixes.
 */
export function normalizeNodeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim()
  if (trimmed.length === 0) {
    throw new Error('dsh-adapter: node baseUrl must not be empty')
  }
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `dsh-adapter: node baseUrl must use http: or https: protocol, got ${JSON.stringify(parsed.protocol)}`,
    )
  }
  const strippedPath = parsed.pathname.replace(/\/+$/u, '')
  parsed.pathname = `${strippedPath}/`
  parsed.search = ''
  parsed.hash = ''
  return parsed.href
}

function resolveRealPath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return targetPath
  }
}

function createChainedRequire(anchors: readonly string[]): (specifier: string) => unknown {
  const loaders = anchors.map((anchor) => createRequire(anchor))
  return (specifier: string): unknown => {
    let lastError: unknown
    for (const loader of loaders) {
      try {
        return loader(specifier)
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`dsh-adapter: failed to resolve module ${JSON.stringify(specifier)}`)
  }
}

/**
 * Load `@deepseek-ai/dsh-api-remotes/client` in the current V8 realm (never via
 * `vm.runInNewContext`) so `instanceof Uint8Array` checks inside Zod binary
 * multipart codecs stay realm-consistent. Result is cached process-wide.
 */
export function loadDshApiRemotesClient(): DshApiRemotesPluginModule {
  if (cachedRemotesModule !== undefined) {
    return cachedRemotesModule
  }

  const adapterRequire = createRequire(import.meta.url)
  const remotesEntryPath = resolveRealPath(adapterRequire.resolve('@deepseek-ai/dsh-api-remotes/client'))
  const connectionPkgPath = resolveRealPath(
    adapterRequire.resolve('@deepseek-ai/dsh-client-connection/package.json'),
  )
  const dshPkgPath = resolveRealPath(adapterRequire.resolve('@deepseek-ai/dsh/package.json'))
  const bundleRequire = createChainedRequire([remotesEntryPath, connectionPkgPath, dshPkgPath])

  const code = readFileSync(remotesEntryPath, 'utf8')
  let loaded: DshApiRemotesPluginModule | undefined
  const executeBundle = new Function('window', code) as (windowObj: MinimalBrowserWindow) => void
  executeBundle({
    __ModuleLoader__: {
      load(entry) {
        if (typeof entry.factory !== 'function') {
          throw new Error('dsh-adapter: @deepseek-ai/dsh-api-remotes/client did not register a factory')
        }
        loaded = entry.factory(bundleRequire) as DshApiRemotesPluginModule
      },
    },
  })

  if (loaded === undefined || typeof loaded.apply !== 'function' || !Array.isArray(loaded.inject)) {
    throw new Error('dsh-adapter: @deepseek-ai/dsh-api-remotes/client did not export a Cordis plugin')
  }

  cachedRemotesModule = loaded
  return loaded
}

/**
 * Resolve and cache the Node-compatible Cordis client plugins required to mount
 * a full per-node DSH Remote client (`typert-registry`, `api-gateway`, `api-remotes`).
 */
export function loadDshClientRuntimeModules(): Promise<DshClientRuntimeModules> {
  if (cachedRuntimeModulesPromise !== undefined) {
    return cachedRuntimeModulesPromise
  }

  cachedRuntimeModulesPromise = (async () => {
    const adapterRequire = createRequire(import.meta.url)
    const dshPkgPath = resolveRealPath(adapterRequire.resolve('@deepseek-ai/dsh/package.json'))
    const dshRequire = createRequire(dshPkgPath)

    const typertEntry = dshRequire.resolve('@deepseek-ai/dsh-typert-registry/client')
    const gatewayEntry = dshRequire.resolve('@deepseek-ai/dsh-api-gateway/client')

    const [typertRegistry, apiGateway] = (await Promise.all([
      import(pathToFileURL(typertEntry).href),
      import(pathToFileURL(gatewayEntry).href),
    ])) as [DshClientPluginModule, DshClientPluginModule]

    const apiRemotes = loadDshApiRemotesClient()
    return { typertRegistry, apiGateway, apiRemotes }
  })()

  return cachedRuntimeModulesPromise
}
