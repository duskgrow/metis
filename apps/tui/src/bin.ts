#!/usr/bin/env node
/**
 * Metis TUI entrypoint (inspired by dsh-TUI's standalone host & backend-neutral channel design).
 *
 * Modes:
 *   - `metis --hub https://metis.example.com --node home-linux`
 *       Connects over HTTPS + /api/remote.mux via @metis/client-core (auto Ed25519 cookie exchange).
 *   - `metis` (no remote flags)
 *       Starts/attaches to a private local DSH/Metis host (in-process or local loopback server).
 */

import { MetisClientCore } from '@metis/client-core'
import { DSH_TARGET_VERSION } from '@metis/dsh-adapter'

const args = process.argv.slice(2)

function getFlag(name: string): string | undefined {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

const hubUrl = getFlag('--hub') ?? process.env.METIS_HUB_URL
const nodeId = getFlag('--node')

async function main(): Promise<void> {
  if (args.includes('--list') && hubUrl) {
    const client = new MetisClientCore({ hubUrl })
    const nodes = await client.listNodes()
    console.log(JSON.stringify(nodes, null, 2))
    return
  }

  console.log(`Metis TUI scaffold (DSH baseline ${DSH_TARGET_VERSION})`)
  if (hubUrl && nodeId) {
    console.log(`Mode: remote -> ${hubUrl}/nodes/${nodeId}`)
  } else if (hubUrl) {
    console.log(`Mode: hub-picker -> ${hubUrl} (pass --list or --node <id>)`)
  } else {
    console.log('Mode: local-private (will spawn or embed local Metis DSH host in M3)')
  }
}

main().catch((error: unknown) => {
  console.error('[metis-tui] fatal:', error)
  process.exit(1)
})
