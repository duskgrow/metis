import type {
  HostEngineAuthMethod,
  HostEngineAuthStatus,
  HostEngineCapabilities,
  HostSessionConfigOption,
} from '@metis/protocol/runtime'

export type ThemePreference = 'system' | 'light' | 'dark'

export type HostLifecycleState = 'active' | 'ephemeral' | 'discovered' | 'hidden'

export interface EffortOption {
  readonly id: string
  readonly label: string
  readonly fullLabel?: string
}

export type ReasoningCapability =
  | { readonly kind: 'none' }
  | { readonly kind: 'toggle'; readonly defaultEnabled: boolean; readonly label?: string }
  | { readonly kind: 'levels'; readonly levels: readonly EffortOption[]; readonly defaultLevel?: string }

export interface ModelCatalogEntry {
  readonly id: string
  readonly provider: string
  readonly providerName: string
  readonly displayName: string
  readonly contextWindow?: number
  readonly supportsTools?: boolean
  readonly supportsVision?: boolean
  readonly reasoning: ReasoningCapability
  readonly configured: boolean
}

export type CustomProviderWireApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai'

export interface CustomProviderInput {
  readonly routeId: string
  readonly displayName: string
  readonly api: CustomProviderWireApi
  readonly baseURL: string
  readonly apiKey?: string
  readonly models: readonly string[]
}

export interface RemoteDirectoryListing {
  readonly path: string
  readonly home: string
  readonly crumbs: readonly { readonly name: string; readonly path: string }[]
  readonly entries: readonly { readonly name: string; readonly path: string; readonly hidden: boolean }[]
  readonly truncated: boolean
}

export interface ConfigurableProviderInfo {
  readonly provider: string
  readonly displayName: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly apiKeyRef: string
  readonly hasKey: boolean
  readonly baseURL?: string
  readonly defaultBaseURL?: string
  readonly models?: readonly { readonly id: string; readonly name?: string }[]
  readonly error?: string
  readonly isCustom?: boolean
  readonly api?: CustomProviderWireApi
}

export interface McpServerSummary {
  readonly name: string
  readonly status: 'connected' | 'connecting' | 'error' | 'stopped'
  readonly toolsCount?: number
  readonly error?: string
}

export interface SaveProviderConfigInput {
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly apiKeyRef?: string
  readonly apiKey?: string
  readonly unsetApiKey?: boolean
  readonly baseURL?: string
  readonly customModelId?: string
}

export type ExternalEngineStatus =
  | 'not_installed'
  | 'installed'
  | 'connecting'
  | 'auth_required'
  | 'ineligible'
  | 'ready'
  | 'error'

export interface ExternalQuotaMeter {
  readonly meterId: string
  readonly label?: string
  readonly usedPercent?: number
  readonly used?: number
  readonly limit?: number
  readonly remaining?: number
  readonly unit?: string
  readonly window?: string
  readonly resetsAt?: string
  readonly status?: 'ok' | 'warning' | 'exceeded'
}

export interface ExternalQuotaPool {
  readonly poolId: string
  readonly label?: string
  readonly description?: string
  readonly state?: 'available' | 'exhausted' | 'unavailable'
  readonly meters: readonly ExternalQuotaMeter[]
}

export interface ExternalQuotaSnapshot {
  readonly source: 'acp_protocol' | 'cli_probe' | 'local_estimate'
  readonly capturedAtMs: number
  readonly pools: readonly ExternalQuotaPool[]
}

export interface ExternalEngineModelInfo {
  readonly id: string
  readonly displayName: string
  readonly contextWindow?: number
  readonly efforts?: readonly { readonly id: string; readonly label: string }[]
  readonly defaultEffort?: string
}

export interface ExternalEngineInfo {
  readonly id: string
  readonly displayName: string
  readonly builtin: boolean
  readonly enabled: boolean
  readonly command: string
  readonly commandOverride?: string
  readonly args: readonly string[]
  readonly status: ExternalEngineStatus
  readonly commandPath?: string
  readonly version?: string
  readonly versionWarning?: string
  readonly minRecommendedVersion?: string
  readonly installDocsUrl?: string
  readonly installCommandHint?: string
  readonly models?: readonly ExternalEngineModelInfo[]
  readonly defaultConfigOptions?: readonly HostSessionConfigOption[]
  readonly configOptions?: readonly HostSessionConfigOption[]
  readonly authMethods?: readonly HostEngineAuthMethod[]
  readonly capabilities?: HostEngineCapabilities
  readonly authStatus?: HostEngineAuthStatus
  readonly maxMcpSchemaBytes?: number
  readonly defaultMcpServerNames?: readonly string[]
  readonly tier?: { readonly id: string; readonly name: string; readonly upgradeUri?: string }
  readonly quota?: ExternalQuotaSnapshot
  readonly supportsImagePrompt?: boolean
  readonly supportsAudioPrompt?: boolean
  readonly reason?: string
  readonly verificationUrl?: string
}
