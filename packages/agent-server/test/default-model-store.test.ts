import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DefaultModelStore,
  DefaultModelValidationError,
} from '../src/default-model-store.ts'

describe('DefaultModelStore', () => {
  it('stays lazy on construction and read when file is absent', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'metis-default-model-store-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const metisHome = join(root, 'fresh-home')

    const store = new DefaultModelStore({ metisHome, now: () => 1_700_000_000_000 })
    assert.equal(store.filePath, join(metisHome, 'host', 'default-model.json'))
    assert.equal(store.hasConfigFile(), false)
    assert.deepEqual(store.getConfig(), { schemaVersion: 1, defaultModel: null })
    assert.equal(store.getDefaultModel(), null)
    assert.equal(existsSync(metisHome), false)
  })

  it('persists atomically with mode 0o600, reloads cleanly, notifies subscribers, and clears with null', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'metis-default-model-store-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const metisHome = join(root, 'home')
    let tick = 1_700_000_000_100
    const observed: Array<unknown> = []

    const store = new DefaultModelStore({
      metisHome,
      now: () => {
        tick += 10
        return tick
      },
    })
    const unsubscribe = store.subscribe((cfg) => observed.push(cfg))

    const saved = store.saveDefaultModel({
      provider: '',
      model: 'acp:agy/gemini-4-carbon',
      effort: 'high',
    })
    assert.deepEqual(saved, {
      schemaVersion: 1,
      defaultModel: {
        provider: 'acp:agy',
        model: 'gemini-4-carbon',
        effort: 'high',
      },
      updatedAtMs: 1_700_000_000_110,
    })
    assert.equal(store.hasConfigFile(), true)
    if (process.platform !== 'win32') {
      assert.equal(statSync(store.filePath).mode & 0o777, 0o600)
    }

    // Fresh store instance reads persisted state from disk
    const reloaded = new DefaultModelStore({ metisHome })
    assert.deepEqual(reloaded.getConfig(), saved)
    assert.deepEqual(reloaded.getDefaultModel(), {
      provider: 'acp:agy',
      model: 'gemini-4-carbon',
      effort: 'high',
    })

    // Clearing to null persists explicitly
    const cleared = store.saveDefaultModel(null)
    assert.deepEqual(cleared, {
      schemaVersion: 1,
      defaultModel: null,
      updatedAtMs: 1_700_000_000_120,
    })
    assert.equal(reloaded.getDefaultModel(), null)
    assert.equal(observed.length, 2)
    unsubscribe()
    store.saveDefaultModel({ provider: 'openai', model: 'gpt-4.1' })
    assert.equal(observed.length, 2)
  })

  it('rejects invalid input before touching disk and fail-safely handles corrupted JSON', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'metis-default-model-store-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const metisHome = join(root, 'home')
    const warnings: string[] = []
    const store = new DefaultModelStore({
      metisHome,
      logger: { warn: (msg) => warnings.push(msg) },
    })

    assert.throws(
      () => store.saveDefaultModel({ provider: 'acp:agy', model: 'default' }),
      (err: unknown) => err instanceof DefaultModelValidationError,
    )
    assert.equal(existsSync(metisHome), false)

    mkdirSync(join(metisHome, 'host'), { recursive: true })
    writeFileSync(store.filePath, '{ not valid json', 'utf8')
    assert.deepEqual(store.getConfig(), { schemaVersion: 1, defaultModel: null })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /invalid default-model config/u)

    writeFileSync(
      store.filePath,
      JSON.stringify({ schemaVersion: 1, defaultModel: { provider: 'acp:agy', model: 'default' } }),
      'utf8',
    )
    assert.equal(store.getDefaultModel(), null)
    assert.equal(warnings.length, 2)
    assert.equal(typeof readFileSync(store.filePath, 'utf8'), 'string')
  })
})
