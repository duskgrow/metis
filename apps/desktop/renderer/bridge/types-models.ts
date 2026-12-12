export type ThemePreference = 'system' | 'light' | 'dark'

export type HostLifecycleState = 'active' | 'ephemeral' | 'discovered' | 'hidden'

export interface EffortOption {
  readonly id: string
  readonly label: string
  readonly fullLabel?: string
  readonly hint?: 'recommended' | 'intensive'
}

export type ReasoningCapability =
  | { readonly kind: 'none' }
  | { readonly kind: 'toggle'; readonly defaultEnabled: boolean; readonly label?: string }
  | { readonly kind: 'levels'; readonly levels: readonly EffortOption[]; readonly defaultLevel: string }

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
