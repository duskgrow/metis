export const DSH_TARGET_VERSION = '0.2.2-rc.5' as const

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
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const { join, resolve } = await import('node:path')

  const anchor = installDir
    ? join(resolve(installDir), 'package.json')
    : createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')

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
