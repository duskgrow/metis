import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { generateDeviceKeyPair } from '@metis/protocol'
import { runMetisCli } from '../dist/cli.js'
import { ensureMetisServerProfile, unlinkMetisProfileLinks } from '../dist/launcher.js'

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
  const realDir = join(metisScopeDir, 'ui-web-plugins')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'

  try {
    mkdirSync(metisScopeDir, { recursive: true })
    mkdirSync(staleTarget, { recursive: true })
    mkdirSync(realDir, { recursive: true })
    writeFileSync(join(realDir, 'keep.txt'), 'user-owned', 'utf8')

    // 1. Stale symlink pointing to an older install / dev repo
    symlinkSync(staleTarget, join(metisScopeDir, 'agent-base'), linkType)
    // 2. Dangling symlink pointing to a removed directory
    symlinkSync(missingTarget, join(metisScopeDir, 'agent-server'), linkType)

    ensureMetisServerProfile(profileDir)

    const expectedBase = realpathSync(resolve(import.meta.dirname, '../../../packages/agent-base'))
    const expectedServer = realpathSync(resolve(import.meta.dirname, '../../../packages/agent-server'))

    assert.equal(realpathSync(join(metisScopeDir, 'agent-base')), expectedBase)
    assert.equal(realpathSync(join(metisScopeDir, 'agent-server')), expectedServer)
    // Real directory must stay untouched (not converted into a symlink)
    assert.equal(lstatSync(realDir).isSymbolicLink(), false)
    assert.equal(lstatSync(realDir).isDirectory(), true)
  } finally {
    unlinkMetisProfileLinks(profileDir)
    rmSync(tempDir, { recursive: true, force: true })
  }
})
