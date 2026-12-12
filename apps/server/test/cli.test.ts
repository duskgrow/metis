import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  DSH_WEB_UI_DISABLED_ROW_IDS,
  METIS_PROFILE_BUNDLES,
  loadDshProfileRuntime,
} from '@metis/dsh-adapter'
import { generateDeviceKeyPair } from '@metis/protocol'
import { isHeadlessServerMode, runMetisCli } from '../dist/cli.js'
import {
  buildApiOnlyPatchContent,
  ensureMetisServerProfile,
  resolveServerProfileBundles,
  unlinkMetisProfileLinks,
} from '../dist/launcher.js'

test('metis CLI supports pair --pubkey, devices, and revoke under isolated METIS_HOME', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'metis-cli-test-'))
  try {
    const metisHome = join(tempDir, 'metis-home')
    const pubFile = join(tempDir, 'desktop.pub')
    const keys = generateDeviceKeyPair()
    writeFileSync(pubFile, keys.publicKeyPem, 'utf8')

    const logs: string[] = []
    const errors: string[] = []
    const io = {
      log: (line: string) => logs.push(line),
      error: (line: string) => errors.push(line),
      env: { METIS_HOME: metisHome },
    }

    const pairCode = await runMetisCli(
      ['pair', '--device-id', 'win-desktop', '--label', 'Windows Desktop', '--pubkey', pubFile],
      io,
    )
    assert.equal(pairCode, 0)
    assert.equal(errors.length, 0)
    assert.match(logs.at(-1) ?? '', /"deviceId": "win-desktop"/)

    const listCode = await runMetisCli(['devices'], io)
    assert.equal(listCode, 0)
    const listed = JSON.parse(logs.at(-1) ?? '{}') as { devices: Array<{ deviceId: string; revokedAt?: number }> }
    assert.equal(listed.devices.length, 1)
    assert.equal(listed.devices[0]?.deviceId, 'win-desktop')
    assert.equal(listed.devices[0]?.revokedAt, undefined)

    const revokeCode = await runMetisCli(['revoke', '--device-id', 'win-desktop'], io)
    assert.equal(revokeCode, 0)
    assert.match(logs.at(-1) ?? '', /"ok": true/)

    const dryRunCode = await runMetisCli(['server', '--dry-run'], io)
    assert.equal(dryRunCode, 0)
    assert.ok(logs.some((line) => line.includes('@metis/agent-server')))
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('ensureMetisServerProfile refreshes stale and dangling symlinks without clobbering real dirs', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'metis-profile-links-'))
  const profileDir = join(tempDir, 'profile')
  const metisScopeDir = join(profileDir, 'node_modules', '@metis')
  const staleTarget = join(tempDir, 'old-install-agent-base')
  const missingTarget = join(tempDir, 'deleted-install-agent-server')
  const realDir = join(metisScopeDir, 'protocol')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'

  try {
    mkdirSync(metisScopeDir, { recursive: true })
    mkdirSync(staleTarget, { recursive: true })
    mkdirSync(realDir, { recursive: true })
    writeFileSync(join(realDir, 'keep.txt'), 'user-owned', 'utf8')

    symlinkSync(staleTarget, join(metisScopeDir, 'agent-base'), linkType)
    symlinkSync(missingTarget, join(metisScopeDir, 'agent-server'), linkType)

    ensureMetisServerProfile(profileDir)

    const expectedBase = realpathSync(resolve(import.meta.dirname, '../../../packages/agent-base'))
    const expectedServer = realpathSync(resolve(import.meta.dirname, '../../../packages/agent-server'))

    assert.equal(realpathSync(join(metisScopeDir, 'agent-base')), expectedBase)
    assert.equal(realpathSync(join(metisScopeDir, 'agent-server')), expectedServer)
    assert.equal(lstatSync(realDir).isSymbolicLink(), false)
    assert.equal(lstatSync(realDir).isDirectory(), true)
  } finally {
    unlinkMetisProfileLinks(profileDir)
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('API-only headless mode keeps HTTP/WS bundles, disables browser UI rows via cordis.patch.yml, and loads in DSH', async () => {
  assert.deepEqual(resolveServerProfileBundles(false), METIS_PROFILE_BUNDLES.server)
  assert.deepEqual(resolveServerProfileBundles(true), METIS_PROFILE_BUNDLES.headless)
  assert.equal(resolveServerProfileBundles(true).includes('@deepseek-ai/dsh-web-app'), true)
  assert.equal(resolveServerProfileBundles(true).includes('@metis/agent-server'), true)
  assert.equal(resolveServerProfileBundles(true).includes('@metis/ui-web-plugins'), false)

  assert.equal(isHeadlessServerMode(['server'], {}), true)
  assert.equal(isHeadlessServerMode(['server', '--headless'], {}), true)
  assert.equal(isHeadlessServerMode(['server', '--legacy-web-ui'], {}), false)
  assert.equal(isHeadlessServerMode(['server'], { METIS_LEGACY_WEB_UI: '1' }), false)
  assert.equal(isHeadlessServerMode(['server'], { METIS_SERVER_HEADLESS: '0' }), false)
  assert.equal(isHeadlessServerMode(['server', '--legacy-web-ui'], { METIS_SERVER_HEADLESS: '1' }), false)

  const tempDir = mkdtempSync(join(tmpdir(), 'metis-headless-profile-'))
  const profileDir = join(tempDir, 'profile')
  try {
    ensureMetisServerProfile(profileDir, { headless: true })
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
      dsh?: { profile?: { bundles?: string[] } }
    }
    assert.deepEqual(manifest.dsh?.profile?.bundles, [...METIS_PROFILE_BUNDLES.headless])

    const patchContent = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    assert.equal(patchContent, buildApiOnlyPatchContent())
    for (const rowId of DSH_WEB_UI_DISABLED_ROW_IDS) {
      assert.match(patchContent, new RegExp(`- id: ${rowId}\\n  disabled: true`))
    }

    // Verify DSH profile loader parses all bundles + the 4 API-only disable patches cleanly
    const runtime = await loadDshProfileRuntime()
    const loaded = runtime.loadProfileDirectory('metis-server', profileDir, runtime.installAnchor) as {
      readonly skippedBundles: readonly unknown[]
      readonly patches: ReadonlyArray<{ readonly id?: string; readonly disabled?: boolean }>
    }
    assert.deepEqual(loaded.skippedBundles, [])
    assert.deepEqual(
      loaded.patches.map((p) => ({ id: p.id, disabled: p.disabled })),
      DSH_WEB_UI_DISABLED_ROW_IDS.map((id) => ({ id, disabled: true })),
    )

    // Switching back to full mode restores default empty patch if unmodified
    ensureMetisServerProfile(profileDir, { headless: false })
    assert.match(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8'), /\[\]\n$/u)

    // User-customized cordis.patch.yml is preserved
    const customPatch = '- id: custom-row\n  disabled: true\n'
    writeFileSync(join(profileDir, 'cordis.patch.yml'), customPatch, 'utf8')
    ensureMetisServerProfile(profileDir, { headless: true })
    assert.equal(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8'), customPatch)

    const flagLogs: string[] = []
    const flagCode = await runMetisCli(['server', '--dry-run'], {
      log: (line) => flagLogs.push(line),
      error: () => {},
      env: { METIS_HOME: join(tempDir, 'home') },
    })
    assert.equal(flagCode, 0)
    assert.ok(flagLogs.some((line) => line.includes('headless')))
    assert.ok(flagLogs.some((line) => line.includes('@deepseek-ai/dsh-web-app')))
    assert.ok(flagLogs.some((line) => line.includes('@metis/agent-server')))
    assert.equal(flagLogs.some((line) => line.includes('@metis/ui-web-plugins')), false)
  } finally {
    unlinkMetisProfileLinks(profileDir)
    rmSync(tempDir, { recursive: true, force: true })
  }
})
