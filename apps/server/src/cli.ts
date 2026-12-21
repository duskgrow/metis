import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DSH_TARGET_VERSION, applyIsolatedRuntimeEnv, resolveMetisHome } from '@metis/dsh-adapter'
import { AuthorizedDeviceStore, generateDeviceKeyPair } from '@metis/protocol'
import { createHubServer } from '@metis/hub'
import { runWorkCli } from '@metis/work-core/cli'
import { METIS_VERSION } from './version.generated.js'
import { resolveNodeKind } from './presence.js'
import { resolveServerProfileBundles, startMetisServer } from './launcher.js'

export interface CliIo {
  readonly log: (line: string) => void
  readonly error: (line: string) => void
  readonly env: NodeJS.ProcessEnv
  readonly readStdin?: () => string
  readonly cwd?: string
}

export function getFlag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

export function getAllFlags(args: readonly string[], name: string): string[] {
  const values: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) {
      values.push(args[i + 1]!)
    }
  }
  return values
}

export function resolveDevicesFile(args: readonly string[], env: NodeJS.ProcessEnv): string {
  const explicit = getFlag(args, '--devices-file') ?? env.METIS_AUTHORIZED_DEVICES_FILE
  if (explicit) return explicit
  return join(resolveMetisHome(env), 'authorized_devices.json')
}

export function isHeadlessServerMode(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return !(
    args.includes('--legacy-web-ui')
    || env.METIS_LEGACY_WEB_UI === '1'
    || env.METIS_SERVER_HEADLESS === '0'
  )
}

export function formatHelpText(): string {
  return `metis (headless host & hub CLI, runtime baseline ${DSH_TARGET_VERSION})

Usage:
  metis server [--host 127.0.0.1] [--port 4790] [--node-kind <persistent|private|ephemeral>] [--owner-device-id <id>] [--legacy-web-ui] [--hub-url <url>] [--hub-token <token>] [--trusted-host <host>]
  metis hub    [--host 127.0.0.1] [--port 4780] [--public-url <url>] [--node-secret <token>] [--disable-auth]
  metis work   <command> [options] [--home <dir>] [--json]
  metis pair   --device-id <id> [--label <name>] [--pubkey <path-to-pem|->]
  metis revoke --device-id <id>
  metis devices
  metis --version

Notes:
  - \`metis start\` is accepted as an alias for \`metis server\`.
  - \`metis work --help\` lists Work OS commands (stored under \`<METIS_HOME>/work/\`).
  - \`metis pair --pubkey -\` reads the PEM public key from stdin instead of a file.
  - \`metis server\` runs in API-only headless mode by default (pass \`--legacy-web-ui\` to opt in to legacy DSH Web UI).
  - All persistent state is strictly isolated under METIS_HOME (default ~/.metis).
  - \`metis server\` writes a presence file at \`<METIS_HOME>/host/server.json\` after listen (ADR 0010);
    \`--node-kind\` defaults to \`persistent\`, and \`--owner-device-id\` is only recorded for private/ephemeral nodes.
`
}

export interface ExtractedWorkHomeOption {
  readonly home?: string
  readonly forwardArgs: readonly string[]
  readonly error?: string
}

const WORK_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--summary',
  '--spec',
  '--project',
  '--status',
  '--cadence',
  '--autonomy',
  '--parent',
  '--ttl',
  '--priority',
  '--title',
  '--reason',
  '--actor',
  '--limit',
  '--edge',
  '--work',
  '--override-reason',
  '--allow-guard',
  '--acceptance',
  '--kind',
  '--body',
  '--rating',
  '--blocks',
  '--workspace',
  '--from',
  '--to',
  '--run',
  '--target',
  '--role',
  '--max-bytes',
  '--note',
  '--window-days',
  '--min',
])

export function extractWorkHomeOption(args: readonly string[]): ExtractedWorkHomeOption {
  const forwardArgs: string[] = []
  let home: string | undefined

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === '--') {
      forwardArgs.push(...args.slice(i))
      break
    }
    if (WORK_VALUE_FLAGS.has(token)) {
      forwardArgs.push(token)
      if (i + 1 < args.length) {
        forwardArgs.push(args[i + 1]!)
        i += 1
      }
      continue
    }
    if (token === '--home') {
      const value = args[i + 1]?.trim() ?? ''
      if (value.length === 0 || value.startsWith('-')) {
        const detail = value.length > 0 ? ` (got "${value}")` : ''
        return {
          forwardArgs,
          error: `error: Missing directory path for --home${detail}`,
        }
      }
      home = value
      i += 1
      continue
    }
    if (token.startsWith('--home=')) {
      const value = token.slice('--home='.length).trim()
      if (value.length === 0 || value.startsWith('-')) {
        const detail = value.length > 0 ? ` (invalid path "${value}")` : ''
        return {
          forwardArgs,
          error: `error: Missing directory path for --home${detail}`,
        }
      }
      home = value
      continue
    }
    forwardArgs.push(token)
  }

  return { home, forwardArgs }
}

export async function runMetisCli(
  argv: readonly string[],
  io: CliIo = {
    log: (line) => console.log(line),
    error: (line) => console.error(line),
    env: process.env,
  },
): Promise<number> {
  const command = argv[0] ?? 'help'
  const devicesFile = resolveDevicesFile(argv, io.env)

  if (command === '--version' || command === '-v' || command === 'version') {
    io.log(`metis ${METIS_VERSION} (runtime baseline ${DSH_TARGET_VERSION})`)
    return 0
  }

  switch (command) {
    case 'pair': {
      const deviceId = getFlag(argv, '--device-id') ?? `device-${Date.now()}`
      const label = getFlag(argv, '--label') ?? deviceId
      const pubkeyPath = getFlag(argv, '--pubkey')
      const store = new AuthorizedDeviceStore(devicesFile)

      if (pubkeyPath) {
        const fromStdin = pubkeyPath === '-'
        const sourceLabel = fromStdin ? '<stdin>' : pubkeyPath
        const publicKeyPem = (
          fromStdin
            ? (io.readStdin?.() ?? readFileSync(0, 'utf8'))
            : readFileSync(pubkeyPath, 'utf8')
        ).trim()
        if (!publicKeyPem.includes('BEGIN PUBLIC KEY')) {
          io.error(`error: ${sourceLabel} does not contain a PEM public key`)
          return 1
        }
        store.addOrUpdate({
          deviceId,
          label,
          publicKeyPem: `${publicKeyPem}\n`,
          addedAt: Date.now(),
        })
        io.log(JSON.stringify({
          ok: true,
          message: 'Existing client public key authorized.',
          devicesFile,
          deviceId,
          label,
        }, null, 2))
        return 0
      }

      const pair = generateDeviceKeyPair()
      store.addOrUpdate({
        deviceId,
        label,
        publicKeyPem: pair.publicKeyPem,
        addedAt: Date.now(),
      })
      io.log(JSON.stringify({
        ok: true,
        message: 'Authorized device registered. Store privateKeyPem securely on the client device.',
        devicesFile,
        deviceId,
        label,
        privateKeyPem: pair.privateKeyPem,
      }, null, 2))
      return 0
    }

    case 'revoke': {
      const deviceId = getFlag(argv, '--device-id')
      if (!deviceId) {
        io.error('error: --device-id is required')
        return 1
      }
      const store = new AuthorizedDeviceStore(devicesFile)
      const revoked = store.revoke(deviceId)
      io.log(JSON.stringify({ ok: revoked, deviceId, devicesFile }, null, 2))
      return 0
    }

    case 'devices': {
      const store = new AuthorizedDeviceStore(devicesFile)
      io.log(JSON.stringify(store.load(), null, 2))
      return 0
    }

    case 'hub': {
      const host = getFlag(argv, '--host') ?? io.env.METIS_HUB_HOST ?? '127.0.0.1'
      const portRaw = getFlag(argv, '--port') ?? io.env.METIS_HUB_PORT ?? '4780'
      const port = Number(portRaw)
      const publicUrl = getFlag(argv, '--public-url') ?? io.env.METIS_PUBLIC_URL
      const nodeSecret = getFlag(argv, '--node-secret') ?? io.env.METIS_HUB_TOKEN
      const authDisabled = argv.includes('--disable-auth') || io.env.METIS_HUB_DISABLE_AUTH === '1'
      const metisHome = resolveMetisHome(io.env)
      applyIsolatedRuntimeEnv({ metisHome }, io.env)
      const deviceStore = authDisabled ? undefined : new AuthorizedDeviceStore(devicesFile)

      const { server } = createHubServer({
        host,
        port,
        publicUrl,
        nodeSecret,
        stateDir: metisHome,
        deviceStore,
        disableAuth: authDisabled,
      })

      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(port, host, () => {
          io.log(`[metis-hub] listening on http://${host}:${port}`)
          if (publicUrl) {
            io.log(`[metis-hub] advertised public URL: ${publicUrl}`)
          }
          io.log(
            `[metis-hub] auth gate: ${authDisabled ? 'DISABLED (local dev only)' : `Ed25519 (${devicesFile})`}`,
          )
          resolveListen()
        })
      })
      return 0
    }

    case 'server':
    case 'start': {
      const headless = isHeadlessServerMode(argv, io.env)
      const bundles = resolveServerProfileBundles(headless)
      if (argv.includes('--dry-run')) {
        io.log(
          `[metis-server] dry-run mode (${headless ? 'headless' : 'full'}, runtime baseline ${DSH_TARGET_VERSION})`,
        )
        for (const bundle of bundles) {
          io.log(`  - ${bundle}`)
        }
        return 0
      }
      const portRaw = getFlag(argv, '--port') ?? io.env.METIS_BIND_PORT
      await startMetisServer({
        metisHome: getFlag(argv, '--home') ?? io.env.METIS_HOME,
        profileDir: getFlag(argv, '--profile-dir'),
        host: getFlag(argv, '--host') ?? io.env.METIS_BIND_HOST ?? '127.0.0.1',
        port: portRaw !== undefined ? Number(portRaw) : 4790,
        publicUrl: getFlag(argv, '--public-url') ?? io.env.METIS_PUBLIC_URL,
        trustedHosts: getAllFlags(argv, '--trusted-host'),
        openBrowser: argv.includes('--open'),
        headless,
        dshInstallDir: getFlag(argv, '--dsh-dir') ?? io.env.DSH_INSTALL_DIR,
        nodeId: getFlag(argv, '--node-id') ?? io.env.METIS_NODE_ID,
        nodeName: getFlag(argv, '--node-name') ?? io.env.METIS_NODE_NAME,
        nodeKind: resolveNodeKind(getFlag(argv, '--node-kind') ?? io.env.METIS_NODE_KIND),
        ownerDeviceId: getFlag(argv, '--owner-device-id') ?? io.env.METIS_OWNER_DEVICE_ID,
        hubUrl: getFlag(argv, '--hub-url') ?? io.env.METIS_HUB_URL,
        hubToken: getFlag(argv, '--hub-token') ?? io.env.METIS_HUB_TOKEN,
        authorizedDevicesFile: devicesFile,
      })
      return 0
    }

    case 'work': {
      const extracted = extractWorkHomeOption(argv.slice(1))
      if (extracted.error) {
        io.error(extracted.error)
        return 1
      }
      const cwd = io.cwd ?? process.cwd()
      const metisHome = extracted.home
        ? resolve(cwd, extracted.home)
        : resolveMetisHome(io.env)
      const dataDir = join(metisHome, 'work')
      const result = await runWorkCli(extracted.forwardArgs, {
        dataDir,
        cwd,
        stdout: (text) => io.log(text),
        stderr: (text) => io.error(text),
      })
      return result.exitCode
    }

    case 'help':
    case '--help':
    case '-h': {
      io.log(formatHelpText())
      return 0
    }

    default: {
      io.error(`error: unknown command \`${command}\`\n`)
      io.log(formatHelpText())
      return 1
    }
  }
}
