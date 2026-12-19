#!/usr/bin/env node
import { join } from 'node:path'
import { applyIsolatedRuntimeEnv, resolveMetisHome } from '@metis/dsh-adapter'
import { AuthorizedDeviceStore } from '@metis/protocol'
import { createHubServer } from './server.js'

const host = process.env.METIS_HUB_HOST ?? '127.0.0.1'
const port = Number(process.env.METIS_HUB_PORT ?? 4780)
const publicUrl = process.env.METIS_PUBLIC_URL
const nodeSecret = process.env.METIS_HUB_TOKEN
const authDisabled = process.env.METIS_HUB_DISABLE_AUTH === '1'
const metisHome = resolveMetisHome()
applyIsolatedRuntimeEnv({ metisHome })
const devicesFile =
  process.env.METIS_AUTHORIZED_DEVICES_FILE
  ?? join(metisHome, 'authorized_devices.json')

const deviceStore = authDisabled ? undefined : new AuthorizedDeviceStore(devicesFile)

const { server } = createHubServer({
  host,
  port,
  publicUrl,
  nodeSecret,
  stateDir: metisHome,
  nodePinsFile: join(metisHome, 'hub-nodes.json'),
  deviceStore,
  disableAuth: authDisabled,
})

server.listen(port, host, () => {
  console.log(`[metis-hub] listening on http://${host}:${port}`)
  if (publicUrl) {
    console.log(`[metis-hub] advertised public URL: ${publicUrl}`)
  }
  console.log(
    `[metis-hub] auth gate: ${authDisabled ? 'DISABLED (local dev only)' : `Ed25519 (${devicesFile})`}`,
  )
  console.log(
    '[metis-hub] ingress-agnostic: expose via Cloudflare Tunnel, Caddy/Nginx, FRP, Tailscale, or LAN',
  )
})
