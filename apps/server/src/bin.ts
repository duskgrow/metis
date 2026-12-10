#!/usr/bin/env node
/**
 * Metis Server CLI entrypoint.
 *
 * Commands:
 *   - `metis-server start [flags]` — boots DSH via `@deepseek-ai/dsh/profile-boot`
 *     with Metis bundle stack (@metis/agent-base, @metis/agent-server, @metis/ui-web-plugins).
 *   - `metis-server pair --device-id <id> [--label <name>]` — mints an Ed25519 keypair
 *     and appends its public key to authorized_devices.json.
 *   - `metis-server revoke --device-id <id>` — immediately revokes a client device.
 *   - `metis-server devices` — lists authorized / revoked devices.
 */

import { join } from 'node:path'
import { DSH_TARGET_VERSION, METIS_PROFILE_BUNDLES, resolveMetisHome } from '@metis/dsh-adapter'
import { AuthorizedDeviceStore, generateDeviceKeyPair } from '@metis/protocol'
import { startMetisServer } from './launcher.js'

const args = process.argv.slice(2)
const command = args[0] ?? 'help'

const metisHome = resolveMetisHome()
const devicesFile =
  process.env.METIS_AUTHORIZED_DEVICES_FILE
  ?? join(metisHome, 'authorized_devices.json')

function getFlag(name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function getAllFlags(name: string): string[] {
  const values: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) {
      values.push(args[i + 1]!)
    }
  }
  return values
}

async function main(): Promise<void> {
  switch (command) {
    case 'pair': {
      const deviceId = getFlag('--device-id') ?? `device-${Date.now()}`
      const label = getFlag('--label') ?? deviceId
      const pair = generateDeviceKeyPair()
      const store = new AuthorizedDeviceStore(devicesFile)
      store.addOrUpdate({
        deviceId,
        label,
        publicKeyPem: pair.publicKeyPem,
        addedAt: Date.now(),
      })
      console.log(JSON.stringify({
        ok: true,
        message: 'Authorized device registered. Store privateKeyPem securely on the client device.',
        devicesFile,
        deviceId,
        label,
        privateKeyPem: pair.privateKeyPem,
      }, null, 2))
      break
    }

    case 'revoke': {
      const deviceId = getFlag('--device-id')
      if (!deviceId) {
        console.error('error: --device-id is required')
        process.exit(1)
      }
      const store = new AuthorizedDeviceStore(devicesFile)
      const revoked = store.revoke(deviceId)
      console.log(JSON.stringify({ ok: revoked, deviceId, devicesFile }, null, 2))
      break
    }

    case 'devices': {
      const store = new AuthorizedDeviceStore(devicesFile)
      console.log(JSON.stringify(store.load(), null, 2))
      break
    }

    case 'start': {
      const dryRun = args.includes('--dry-run')
      if (dryRun) {
        console.log('[metis-server] dry-run mode (DSH baseline ' + DSH_TARGET_VERSION + ')')
        for (const bundle of METIS_PROFILE_BUNDLES.server) {
          console.log(`  - ${bundle}`)
        }
        return
      }
      const portRaw = getFlag('--port') ?? process.env.METIS_BIND_PORT
      await startMetisServer({
        profileDir: getFlag('--profile-dir'),
        host: getFlag('--host') ?? process.env.METIS_BIND_HOST ?? '127.0.0.1',
        port: portRaw !== undefined ? Number(portRaw) : 3080,
        publicUrl: getFlag('--public-url') ?? process.env.METIS_PUBLIC_URL,
        trustedHosts: getAllFlags('--trusted-host'),
        openBrowser: args.includes('--open'),
        dshInstallDir: getFlag('--dsh-dir') ?? process.env.DSH_INSTALL_DIR,
        nodeId: getFlag('--node-id') ?? process.env.METIS_NODE_ID,
        nodeName: getFlag('--node-name') ?? process.env.METIS_NODE_NAME,
        hubUrl: getFlag('--hub-url') ?? process.env.METIS_HUB_URL,
        hubToken: getFlag('--hub-token') ?? process.env.METIS_HUB_TOKEN,
        authorizedDevicesFile: devicesFile,
      })
      break
    }

    default: {
      console.log(`metis-server (DSH baseline ${DSH_TARGET_VERSION})

Usage:
  metis-server start [--host 127.0.0.1] [--port 3080] [--hub-url <url>] [--trusted-host <host>]
  metis-server pair --device-id <id> [--label <name>]
  metis-server revoke --device-id <id>
  metis-server devices
`)
      break
    }
  }
}

main().catch((error: unknown) => {
  console.error('[metis-server] fatal:', error)
  process.exit(1)
})
