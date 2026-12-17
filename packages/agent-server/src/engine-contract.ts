/**
 * Protocol-agnostic Host Engine SPI shared across built-in runtime (DSH),
 * standard ACP external engines (agy, opencode, codex-acp, claude-agent-acp),
 * and future native CLI RPC engines (e.g. `pi --mode rpc`, `codex app-server`).
 */

export type EngineProtocolKind = 'dsh' | 'acp' | 'rpc'

export interface HostEngineCapabilities {
  readonly supportsQueue: boolean
  readonly supportsSteer: boolean
  readonly supportsFork: boolean
  readonly supportsDelete: boolean
  readonly supportsResume: boolean
  readonly supportsQuestions: boolean
  readonly supportsPermissionModes: boolean
  readonly supportsTurnDiff: boolean
  readonly supportsSubagentCancel: boolean
}

export interface HostEngineDescriptor {
  readonly engineId: string
  readonly displayName: string
  readonly protocol: EngineProtocolKind
  readonly capabilities: HostEngineCapabilities
}

export interface HostConfigOptionLike {
  readonly id: string
  readonly category?: string
}

export type CanonicalConfigKey = 'model' | 'effort' | 'mode'

const EFFORT_CONFIG_IDS: readonly string[] = [
  'thought_level',
  'reasoning_effort',
  'thinking_level',
  'effort',
  'variant',
]

const MODE_CONFIG_IDS: readonly string[] = ['mode', 'permission_mode', 'approval_mode']

const MODEL_CONFIG_IDS: readonly string[] = ['model']

/**
 * Resolve a requested config option ID (or canonical alias such as `effort` /
 * `thought_level` / `reasoning_effort`) against the session's advertised
 * `configOptions` so callers never have to hardcode vendor-specific config IDs.
 */
export function resolveHostConfigOptionId(
  configOptions: readonly HostConfigOptionLike[],
  requestedId: string,
  preferredIds?: readonly string[],
): string {
  const trimmed = requestedId.trim()
  if (!trimmed || configOptions.length === 0) return trimmed

  if (configOptions.some((opt) => opt.id === trimmed)) {
    return trimmed
  }

  const lower = trimmed.toLowerCase()
  const isEffortRequest =
    lower === 'effort' || EFFORT_CONFIG_IDS.includes(lower)
  const isModeRequest =
    lower === 'mode' || MODE_CONFIG_IDS.includes(lower)
  const isModelRequest =
    lower === 'model' || MODEL_CONFIG_IDS.includes(lower)

  const candidates = isEffortRequest
    ? [...(preferredIds ?? []), ...EFFORT_CONFIG_IDS]
    : isModeRequest
      ? MODE_CONFIG_IDS
      : isModelRequest
        ? MODEL_CONFIG_IDS
        : null
  if (!candidates) return trimmed

  for (const candidate of candidates) {
    const matched = configOptions.find(
      (opt) => opt.id.toLowerCase() === candidate.toLowerCase(),
    )
    if (matched) return matched.id
  }

  if (isEffortRequest) {
    const byCategory = configOptions.find((opt) => {
      const cat = opt.category?.toLowerCase() ?? ''
      return (
        cat.includes('thought') ||
        cat.includes('reason') ||
        cat.includes('think') ||
        cat.includes('effort')
      )
    })
    if (byCategory) return byCategory.id
  }
  if (isModeRequest) {
    const byCategory = configOptions.find(
      (opt) => opt.category?.toLowerCase() === 'mode',
    )
    if (byCategory) return byCategory.id
  }
  if (isModelRequest) {
    const byCategory = configOptions.find(
      (opt) => opt.category?.toLowerCase() === 'model',
    )
    if (byCategory) return byCategory.id
  }

  return trimmed
}

/**
 * Minimal lifecycle contract implemented by external host engine runtimes
 * (such as `MetisAcpService` and future `PiRpcService` / `CodexAppServerService`).
 */
export interface HostExternalEngineRuntime {
  readonly protocol: Exclude<EngineProtocolKind, 'dsh'>
  dispose(): Promise<void>
}
