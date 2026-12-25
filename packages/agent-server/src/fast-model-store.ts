import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { resolveMetisFastModelConfigPath } from '@metis/dsh-adapter'
import {
  FastModelValidationError,
  createDefaultFastModelConfig,
  mergeFastModelConfig,
  parseFastModelConfig,
  parseFastModelConfigUpdateRequest,
  type FastModelConfigDto,
  type FastModelConfigUpdateRequest,
  type FastModelEndpointProfile,
  type FastModelSlotConfig,
  type FastModelSlotKind,
  type FastModelTier,
} from '@metis/protocol'

export type FastModelChangeListener = (config: FastModelConfigDto) => void

export interface FastModelStoreClock {
  nowIso(): string
}

export interface FastModelStoreOptions {
  readonly metisHome?: string
  readonly filePath?: string
  readonly clock?: FastModelStoreClock
  readonly onChange?: FastModelChangeListener
  readonly logger?: {
    warn?(message: string): void
  }
}

export interface ResolvedFastModelSlot {
  readonly slot: FastModelSlotKind
  readonly tier: FastModelTier
  readonly profile: FastModelEndpointProfile
  readonly timeoutMs?: number
}

/** Canonical default Fast Model config (`decision: off`, `ask: engine_reuse`). */
export const DEFAULT_FAST_MODEL_CONFIG: FastModelConfigDto = Object.freeze(
  createDefaultFastModelConfig(),
)

/**
 * Resolve the effective endpoint profile & timeout for one slot (`decision` or `ask`),
 * merging `sharedProfile` with per-slot `profileOverride`.
 *
 * When `profileOverride` specifies either `apiKeyEnvVar` or `credentialRef`, auth fields
 * are taken exclusively from `profileOverride` so credentials from `sharedProfile` never
 * bleed across overridden endpoints.
 */
export function resolveEffectiveSlotConfig(
  config: FastModelConfigDto,
  slot: FastModelSlotKind,
): ResolvedFastModelSlot {
  const slotConfig: FastModelSlotConfig = slot === 'decision' ? config.decision : config.ask
  const shared = config.sharedProfile ?? undefined
  const override = slotConfig.profileOverride ?? undefined

  let profile: FastModelEndpointProfile
  if (!shared && !override) {
    profile = {}
  } else if (!override) {
    profile = { ...shared }
  } else if (!shared) {
    profile = { ...override }
  } else {
    const overrideSpecifiesAuth =
      override.apiKeyEnvVar !== undefined || override.credentialRef !== undefined
    const baseUrl = override.baseUrl ?? shared.baseUrl
    const model = override.model ?? shared.model
    const apiKeyEnvVar = overrideSpecifiesAuth ? override.apiKeyEnvVar : shared.apiKeyEnvVar
    const credentialRef = overrideSpecifiesAuth ? override.credentialRef : shared.credentialRef
    const allowPrivateHttp = override.allowPrivateHttp ?? shared.allowPrivateHttp
    const timeoutMs = override.timeoutMs ?? shared.timeoutMs
    const engineId = override.engineId ?? shared.engineId
    const label = override.label ?? shared.label

    profile = {
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(apiKeyEnvVar !== undefined ? { apiKeyEnvVar } : {}),
      ...(credentialRef !== undefined ? { credentialRef } : {}),
      ...(allowPrivateHttp !== undefined ? { allowPrivateHttp } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(engineId !== undefined ? { engineId } : {}),
      ...(label !== undefined ? { label } : {}),
    }
  }

  const timeoutMs = slotConfig.timeoutMs ?? profile.timeoutMs
  return {
    slot,
    tier: slotConfig.tier,
    profile,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }
}

function writeTextFileAtomicSync(filePath: string, content: string, mode = 0o600): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, mode)
      } catch {
        // Best-effort permission hardening on POSIX filesystems.
      }
    }
    try {
      renameSync(tmpPath, filePath)
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        writeFileSync(filePath, content, { encoding: 'utf8', mode })
        if (process.platform !== 'win32') {
          try {
            chmodSync(filePath, mode)
          } catch {
            // Best-effort permission hardening.
          }
        }
        try {
          unlinkSync(tmpPath)
        } catch {
          // Best-effort cleanup of temp file.
        }
      } else {
        throw renameErr
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err
  }
}

/**
 * Lazy, atomic, secret-free file-backed store for Metis Fast Model configuration
 * (`<METIS_HOME>/host/fast-model.json`, mode `0o600`, ADR 0006 / ADR 0015).
 *
 * Hard invariants:
 * - Construction and reads NEVER create directories or mutate the filesystem.
 * - Rejects any plaintext secrets with `FastModelValidationError('ERR_PLAINTEXT_SECRET_FORBIDDEN', ...)`.
 */
export class FastModelStore {
  readonly filePath: string
  private readonly clock: FastModelStoreClock
  private readonly onChange?: FastModelChangeListener
  private readonly logger?: { warn?(message: string): void }
  private readonly listeners = new Set<FastModelChangeListener>()

  constructor(options: FastModelStoreOptions = {}) {
    this.filePath = options.filePath
      ? resolve(options.filePath)
      : resolveMetisFastModelConfigPath(options.metisHome)
    this.clock = options.clock ?? { nowIso: () => new Date().toISOString() }
    this.onChange = options.onChange
    this.logger = options.logger
  }

  private warn(message: string): void {
    if (this.logger?.warn) {
      this.logger.warn(message)
    } else {
      console.warn(message)
    }
  }

  /** Returns true if the persisted config file currently exists on disk (read-only). */
  hasConfigFile(): boolean {
    return existsSync(this.filePath)
  }

  /**
   * Read the current Fast Model configuration.
   * Returns canonical defaults (`decision: off`, `ask: engine_reuse`) lazily without
   * creating directories or files when the config file does not exist.
   */
  getConfig(): FastModelConfigDto {
    let rawText: string
    try {
      rawText = readFileSync(this.filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return createDefaultFastModelConfig()
      }
      this.warn(
        `[metis-fast-model] failed to read ${this.filePath}; falling back to defaults: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return createDefaultFastModelConfig()
    }

    try {
      const parsed: unknown = JSON.parse(rawText)
      return parseFastModelConfig(parsed)
    } catch (err) {
      const reason =
        err instanceof FastModelValidationError
          ? `${err.code}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err)
      this.warn(
        `[metis-fast-model] invalid fast-model config in ${this.filePath}; falling back to defaults (${reason})`,
      )
      return createDefaultFastModelConfig()
    }
  }

  /**
   * Strictly validate `patch` (rejecting any plaintext secrets with
   * `FastModelValidationError('ERR_PLAINTEXT_SECRET_FORBIDDEN', ...)`), merge onto the
   * current config, persist atomically with mode `0o600`, notify listeners, and return
   * the normalized configuration.
   */
  saveConfig(patch: FastModelConfigUpdateRequest | unknown): FastModelConfigDto {
    // Validate patch up-front before reading or touching disk so plaintext secrets
    // and invalid payloads fail fast with zero filesystem side effects.
    const validatedPatch = parseFastModelConfigUpdateRequest(patch)
    const current = this.getConfig()
    const next = mergeFastModelConfig(current, validatedPatch, this.clock.nowIso())
    writeTextFileAtomicSync(this.filePath, `${JSON.stringify(next, null, 2)}\n`, 0o600)
    this.notifyListeners(next)
    return next
  }

  /** Subscribe to config updates; returns an idempotent unsubscribe function. */
  subscribe(listener: FastModelChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notifyListeners(next: FastModelConfigDto): void {
    this.onChange?.(next)
    for (const listener of [...this.listeners]) {
      listener(next)
    }
  }
}

export { FastModelValidationError }
