import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { generateDeviceKeyPair } from '@metis/protocol'
import { runMetisCli } from '../dist/cli.js'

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
