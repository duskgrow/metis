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
import { resolveMetisDefaultModelConfigPath } from '@metis/dsh-adapter'
import {
  HOST_DEFAULT_MODEL_SCHEMA_VERSION,
  normalizeHostDefaultModelSelection,
  parseHostDefaultModelConfig,
  type HostDefaultModelConfig,
  type HostDefaultModelSelection,
} from '@metis/protocol'

export type DefaultModelChangeListener = (config: HostDefaultModelConfig) => void

export interface DefaultModelStoreOptions {
  readonly metisHome?: string
  readonly filePath?: string
  readonly now?: () => number
  readonly onChange?: DefaultModelChangeListener
  readonly logger?: {
    warn?(message: string): void
  }
}

export class DefaultModelValidationError extends Error {
  readonly code: 'INVALID_DEFAULT_MODEL'

  constructor(message: string) {
    super(message)
    this.name = 'DefaultModelValidationError'
    this.code = 'INVALID_DEFAULT_MODEL'
  }
}

function createEmptyDefaultModelConfig(): HostDefaultModelConfig {
  return {
    schemaVersion: HOST_DEFAULT_MODEL_SCHEMA_VERSION,
    defaultModel: null,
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
 * Lazy, atomic file-backed store for Metis host-level global default model SSOT
 * (`<METIS_HOME>/host/default-model.json`, mode `0o600`, ADR 0006).
 *
 * Hard invariants:
 * - Construction and reads NEVER create directories or mutate the filesystem.
 * - Only explicit `saveDefaultModel` writes disk; single-session model switches
 *   must never call into this store.
 */
export class DefaultModelStore {
  readonly filePath: string
  private readonly now: () => number
  private readonly onChange?: DefaultModelChangeListener
  private readonly logger?: { warn?(message: string): void }
  private readonly listeners = new Set<DefaultModelChangeListener>()

  constructor(options: DefaultModelStoreOptions = {}) {
    this.filePath = options.filePath
      ? resolve(options.filePath)
      : resolveMetisDefaultModelConfigPath(options.metisHome)
    this.now = options.now ?? (() => Date.now())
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
   * Read the current host default model configuration.
   * Returns `{ schemaVersion: 1, defaultModel: null }` fail-safely without touching
   * disk when the file does not exist or contains corrupted/invalid JSON.
   */
  getConfig(): HostDefaultModelConfig {
    let rawText: string
    try {
      rawText = readFileSync(this.filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return createEmptyDefaultModelConfig()
      }
      this.warn(
        `[metis-default-model] failed to read ${this.filePath}; falling back to null: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return createEmptyDefaultModelConfig()
    }

    try {
      const parsed: unknown = JSON.parse(rawText)
      return parseHostDefaultModelConfig(parsed)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      this.warn(
        `[metis-default-model] invalid default-model config in ${this.filePath}; falling back to null (${reason})`,
      )
      return createEmptyDefaultModelConfig()
    }
  }

  /** Read only the normalized default model selection (or `null` when unset). */
  getDefaultModel(): HostDefaultModelSelection | null {
    return this.getConfig().defaultModel
  }

  /**
   * Validate and atomically persist the host-level default model selection (or `null`
   * to clear). Throws `DefaultModelValidationError` before touching disk on invalid input.
   */
  saveDefaultModel(next: HostDefaultModelSelection | null): HostDefaultModelConfig {
    let normalized: HostDefaultModelSelection | null
    if (next === null) {
      normalized = null
    } else {
      normalized = normalizeHostDefaultModelSelection(next)
      if (!normalized) {
        throw new DefaultModelValidationError(
          'defaultModel must include non-empty provider and model (and model cannot be "default")',
        )
      }
    }

    const updated: HostDefaultModelConfig = {
      schemaVersion: HOST_DEFAULT_MODEL_SCHEMA_VERSION,
      defaultModel: normalized,
      updatedAtMs: this.now(),
    }
    writeTextFileAtomicSync(this.filePath, `${JSON.stringify(updated, null, 2)}\n`, 0o600)
    this.notifyListeners(updated)
    return updated
  }

  /** Subscribe to config updates; returns an idempotent unsubscribe function. */
  subscribe(listener: DefaultModelChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notifyListeners(next: HostDefaultModelConfig): void {
    this.onChange?.(next)
    for (const listener of [...this.listeners]) {
      listener(next)
    }
  }
}
