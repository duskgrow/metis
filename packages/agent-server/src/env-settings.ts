import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { resolveMetisEnvSettingsPath } from '@metis/dsh-adapter'
import {
  createDefaultMetisEnvSettings,
  mergeMetisEnvSettings,
  parseMetisEnvSettings,
  type MetisEnvSettings,
  type MetisUpdateEnvSettingsRequest,
} from '@metis/protocol'

export type EnvSettingsChangeListener = (settings: MetisEnvSettings) => void

export interface EnvSettingsStoreOptions {
  readonly metisHome?: string
  readonly filePath?: string
  readonly onChange?: EnvSettingsChangeListener
  readonly logger?: {
    warn?(message: string): void
  }
}

function writeTextFileAtomicSync(filePath: string, content: string, mode = 0o600): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    try {
      renameSync(tmpPath, filePath)
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        writeFileSync(filePath, content, { encoding: 'utf8', mode })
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
 * Lazy, atomic file-backed store for Metis host environment & shell settings
 * (`<METIS_HOME>/host/env-settings.json`, ADR 0006).
 *
 * Construction and reads never create directories or mutate the filesystem.
 */
export class EnvSettingsStore {
  readonly filePath: string
  private readonly onChange?: EnvSettingsChangeListener
  private readonly logger?: { warn?(message: string): void }
  private readonly listeners = new Set<EnvSettingsChangeListener>()

  constructor(options: EnvSettingsStoreOptions = {}) {
    this.filePath = options.filePath
      ? resolve(options.filePath)
      : resolveMetisEnvSettingsPath(options.metisHome)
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

  /**
   * Read the current host environment settings.
   * Returns defaults lazily without creating directories when the file does not exist.
   */
  getSettings(): MetisEnvSettings {
    let rawText: string
    try {
      rawText = readFileSync(this.filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return createDefaultMetisEnvSettings()
      }
      this.warn(
        `[metis-env-settings] failed to read ${this.filePath}; falling back to defaults: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return createDefaultMetisEnvSettings()
    }

    try {
      const parsed: unknown = JSON.parse(rawText)
      return parseMetisEnvSettings(parsed)
    } catch (err) {
      this.warn(
        `[metis-env-settings] invalid env settings in ${this.filePath}; falling back to defaults: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return createDefaultMetisEnvSettings()
    }
  }

  /**
   * Validate and merge `patch` onto the current settings, write atomically to disk,
   * notify `onChange` and all subscribers, and return the normalized settings.
   */
  saveSettings(patch: MetisUpdateEnvSettingsRequest): MetisEnvSettings {
    const current = this.getSettings()
    const next = mergeMetisEnvSettings(current, patch)
    writeTextFileAtomicSync(this.filePath, `${JSON.stringify(next, null, 2)}\n`, 0o600)
    this.notifyListeners(next)
    return next
  }

  /** Subscribe to settings updates; returns an idempotent unsubscribe function. */
  subscribe(listener: EnvSettingsChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notifyListeners(next: MetisEnvSettings): void {
    this.onChange?.(next)
    for (const listener of [...this.listeners]) {
      listener(next)
    }
  }
}
