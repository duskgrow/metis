import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import type { MetisEnvSettings } from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { EnvSettingsStore } from '../src/env-settings.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('EnvSettingsStore', () => {
  it('returns defaults lazily without creating directories on construction or reads', () => {
    const root = makeTempDir('metis-env-settings-lazy-')
    const metisHome = join(root, 'metis-home')
    try {
      const store = new EnvSettingsStore({ metisHome })
      assert.equal(store.filePath, join(metisHome, 'host', 'env-settings.json'))
      assert.equal(existsSync(metisHome), false)
      assert.equal(existsSync(dirname(store.filePath)), false)

      const settings = store.getSettings()
      assert.deepEqual(settings, {
        schemaVersion: 1,
        shell: 'auto',
        direnv: { enabled: 'auto' },
      })
      assert.equal(existsSync(metisHome), false)
      assert.equal(existsSync(store.filePath), false)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('persists settings atomically, merges partial patches, and notifies onChange + subscribers', () => {
    const root = makeTempDir('metis-env-settings-save-')
    const metisHome = join(root, 'metis-home')
    try {
      const onChangeEvents: MetisEnvSettings[] = []
      const subEvents: MetisEnvSettings[] = []
      const store = new EnvSettingsStore({
        metisHome,
        onChange: (next) => {
          onChangeEvents.push(next)
        },
      })
      const unsubscribe = store.subscribe((next) => {
        subEvents.push(next)
      })

      const first = store.saveSettings({ shell: '/bin/zsh' })
      assert.deepEqual(first, {
        schemaVersion: 1,
        shell: '/bin/zsh',
        direnv: { enabled: 'auto' },
      })
      assert.equal(existsSync(store.filePath), true)
      // Verify no temp files remain after atomic rename.
      const hostDirEntries = readdirSync(dirname(store.filePath))
      assert.deepEqual(hostDirEntries, ['env-settings.json'])

      const second = store.saveSettings({ direnv: { enabled: false } })
      assert.deepEqual(second, {
        schemaVersion: 1,
        shell: '/bin/zsh',
        direnv: { enabled: false },
      })

      unsubscribe()
      const third = store.saveSettings({ direnv: { enabled: true } })
      assert.deepEqual(third, {
        schemaVersion: 1,
        shell: '/bin/zsh',
        direnv: { enabled: true },
      })

      assert.equal(onChangeEvents.length, 3)
      assert.equal(subEvents.length, 2)
      assert.deepEqual(onChangeEvents[2], third)

      // Fresh instance reloads persisted settings cleanly.
      const reloadedStore = new EnvSettingsStore({ filePath: store.filePath })
      assert.deepEqual(reloadedStore.getSettings(), third)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('rejects invalid patches without corrupting existing persisted settings', () => {
    const root = makeTempDir('metis-env-settings-invalid-')
    const filePath = join(root, 'custom-env-settings.json')
    try {
      const store = new EnvSettingsStore({ filePath })
      store.saveSettings({ shell: '/bin/bash', direnv: { enabled: true } })
      const beforeText = readFileSync(filePath, 'utf8')

      assert.throws(() => store.saveSettings({ shell: '   ' }), /non-empty string/i)
      assert.throws(() => store.saveSettings({ shell: '/bin/sh\nrm -rf /' }), /control characters/i)
      assert.throws(
        () => store.saveSettings({ direnv: { enabled: 'always' as never } }),
        /expected "auto" or a boolean/i,
      )
      assert.throws(() => store.saveSettings(null as never), /expected an object/i)

      assert.equal(readFileSync(filePath, 'utf8'), beforeText)
      assert.deepEqual(store.getSettings(), {
        schemaVersion: 1,
        shell: '/bin/bash',
        direnv: { enabled: true },
      })
    } finally {
      safeRemoveTree(root)
    }
  })

  it('falls back gracefully to defaults if persisted file is corrupted', () => {
    const root = makeTempDir('metis-env-settings-corrupt-')
    const filePath = join(root, 'env-settings.json')
    try {
      writeFileSync(filePath, '{ not valid json', 'utf8')
      const warnings: string[] = []
      const store = new EnvSettingsStore({
        filePath,
        logger: { warn: (msg) => warnings.push(msg) },
      })
      assert.deepEqual(store.getSettings(), {
        schemaVersion: 1,
        shell: 'auto',
        direnv: { enabled: 'auto' },
      })
      assert.equal(warnings.length, 1)
    } finally {
      safeRemoveTree(root)
    }
  })
})
