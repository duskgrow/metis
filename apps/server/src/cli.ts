import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DSH_TARGET_VERSION, applyIsolatedRuntimeEnv, resolveMetisHome } from '@metis/dsh-adapter'
import {
  AuthorizedDeviceStore,
  METIS_WORK_ROUTES,
  generateDeviceKeyPair,
  signAuthExchangeRequest,
} from '@metis/protocol'
import { createHubServer } from '@metis/hub'
import { runWorkCli } from '@metis/work-core/cli'
import { METIS_VERSION } from './version.generated.js'
import {
  readServerPresence,
  resolveNodeKind,
  type ServerPresenceFile,
} from './presence.js'
import {
  cliDeviceCredentialPath,
  readCliDeviceCredential,
  resolveServerProfileBundles,
  startMetisServer,
} from './launcher.js'

export interface CliIo {
  readonly log: (line: string) => void
  readonly error: (line: string) => void
  readonly env: NodeJS.ProcessEnv
  readonly readStdin?: () => string
  readonly cwd?: string
  readonly fetchImpl?: typeof globalThis.fetch
  readonly isPidAlive?: (pid: number) => boolean
  readonly healthTimeoutMs?: number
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

const DEFAULT_CLI_HEALTH_TIMEOUT_MS = 500

const WORK_MUTATING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'add',
  'update',
  'edge',
  'compost',
  'supersede',
  'inherit',
  'review',
  'mount',
  'unmount',
  'hygiene',
  'checkin',
  'evolve',
  'artifact',
])

const WORK_HTTP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'summary',
  'spec',
  'project',
  'status',
  'cadence',
  'autonomy',
  'parent',
  'ttl',
  'priority',
  'title',
  'reason',
  'actor',
  'limit',
  'edge',
  'work',
  'override-reason',
  'allow-guard',
  'acceptance',
  'kind',
  'body',
  'rating',
  'role',
  'max-bytes',
  'note',
  'window-days',
  'min',
])

interface ParsedWorkForwardArgs {
  readonly positional: readonly string[]
  readonly flags: ReadonlyMap<string, readonly string[]>
  readonly json: boolean
  readonly help: boolean
}

function parseWorkForwardArgs(argv: readonly string[]): ParsedWorkForwardArgs {
  const positional: string[] = []
  const flags = new Map<string, string[]>()
  let json = false
  let help = false
  let endOfOptions = false

  const pushFlag = (key: string, val: string): void => {
    const existing = flags.get(key)
    if (existing) existing.push(val)
    else flags.set(key, [val])
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (!endOfOptions && token === '--') {
      endOfOptions = true
      continue
    }
    if (endOfOptions) {
      positional.push(token)
      continue
    }
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--help' || token === '-h') {
      help = true
      continue
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=')
      if (eqIdx !== -1) {
        pushFlag(token.slice(2, eqIdx), token.slice(eqIdx + 1))
        continue
      }
      const key = token.slice(2)
      if (WORK_HTTP_VALUE_FLAGS.has(key)) {
        const next = argv[i + 1]
        if (next === undefined || next === '--' || next.startsWith('--')) {
          throw new Error(`Missing value for option --${key}`)
        }
        pushFlag(key, next)
        i += 1
      } else {
        pushFlag(key, 'true')
      }
      continue
    }
    positional.push(token)
  }

  return { positional, flags, json, help }
}

function getWorkFlag(parsed: ParsedWorkForwardArgs, key: string): string | undefined {
  const vals = parsed.flags.get(key)
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined
}

function getWorkFlagAll(parsed: ParsedWorkForwardArgs, key: string): readonly string[] {
  return parsed.flags.get(key) ?? []
}

function hasWorkBoolFlag(parsed: ParsedWorkForwardArgs, key: string): boolean {
  const val = getWorkFlag(parsed, key)
  return val === 'true' || val === '1'
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function normalizeConnectHost(rawHost: string): string {
  const trimmed = rawHost.trim().replace(/^\[|\]$/g, '')
  if (!trimmed || trimmed === '0.0.0.0' || trimmed === '*') return '127.0.0.1'
  if (trimmed === '::' || trimmed === '0:0:0:0:0:0:0:0') return '[::1]'
  if (trimmed.includes(':')) return `[${trimmed}]`
  return trimmed
}

export interface OnlineLocalHostTarget {
  readonly baseUrl: string
  readonly hostHeader: string
  readonly presence: ServerPresenceFile
}

export async function probeOnlineLocalHost(
  metisHome: string,
  io: Pick<CliIo, 'fetchImpl' | 'isPidAlive' | 'healthTimeoutMs'> = {},
): Promise<OnlineLocalHostTarget | null> {
  const presence = readServerPresence(metisHome)
  if (!presence) return null

  const isPidAlive = io.isPidAlive ?? defaultIsPidAlive
  if (!isPidAlive(presence.pid)) return null

  const connectHost = normalizeConnectHost(presence.host)
  const hostHeader = `${connectHost}:${presence.port}`
  const baseUrl = `http://${hostHeader}`
  const fetchFn = io.fetchImpl ?? globalThis.fetch
  const timeoutMs = Math.max(
    1,
    Math.min(io.healthTimeoutMs ?? DEFAULT_CLI_HEALTH_TIMEOUT_MS, DEFAULT_CLI_HEALTH_TIMEOUT_MS),
  )

  try {
    const res = await fetchFn(`${baseUrl}/metis/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    return { baseUrl, hostHeader, presence }
  } catch {
    return null
  }
}

async function exchangeLocalCliAuthCookie(
  target: OnlineLocalHostTarget,
  metisHome: string,
  fetchFn: typeof globalThis.fetch,
): Promise<string> {
  const cred = readCliDeviceCredential(metisHome)
  if (!cred) {
    throw new Error(
      `Local Metis host is online (${target.baseUrl}), but local CLI credential is missing or invalid at ${cliDeviceCredentialPath(metisHome)}`,
    )
  }
  const signed = signAuthExchangeRequest({
    host: target.hostHeader,
    deviceId: cred.deviceId,
    privateKeyPem: cred.privateKeyPem,
    mode: 'api',
    interactions: 'answer',
  })
  const res = await fetchFn(`${target.baseUrl}/metis/auth/exchange`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(signed),
  })
  if (res.status !== 200 && res.status !== 302 && res.status !== 303) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Local CLI auth exchange failed (${res.status}): ${detail || res.statusText}`)
  }
  const setCookie = res.headers.get('set-cookie')
  if (!setCookie) {
    throw new Error('Local CLI auth exchange succeeded without Set-Cookie header')
  }
  return setCookie.split(';', 1)[0] ?? ''
}

interface WorkHttpForwardSpec {
  readonly path: string
  readonly body: Record<string, unknown>
  readonly formatText: (data: Record<string, unknown>) => string
}

function buildWorkMutationHttpSpec(
  parsed: ParsedWorkForwardArgs,
  cwd: string,
): WorkHttpForwardSpec | null {
  const subcommand = parsed.positional[0]
  if (!subcommand || parsed.help || !WORK_MUTATING_SUBCOMMANDS.has(subcommand)) {
    return null
  }
  if (subcommand === 'artifact' && parsed.positional[1] !== 'add') {
    return null
  }

  const buildOverride = (): Record<string, unknown> | undefined => {
    const reason = getWorkFlag(parsed, 'override-reason')
    const allowGuards = getWorkFlagAll(parsed, 'allow-guard')
    if (!reason && allowGuards.length === 0) return undefined
    return { reason: reason ?? '', allowGuards: [...allowGuards] }
  }

  const parseNum = (raw: string | undefined, name: string): number | undefined => {
    if (raw === undefined) return undefined
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new Error(`Invalid numeric value for --${name}: ${raw}`)
    return n
  }

  switch (subcommand) {
    case 'add': {
      const title = parsed.positional.slice(1).join(' ').trim()
      if (!title) throw new Error('Usage: metis work add <title>')
      const override = buildOverride()
      const acceptance = getWorkFlagAll(parsed, 'acceptance')
      const priorityScore = parseNum(getWorkFlag(parsed, 'priority'), 'priority')
      return {
        path: METIS_WORK_ROUTES.items,
        body: {
          title,
          ...(getWorkFlag(parsed, 'summary') !== undefined ? { summary: getWorkFlag(parsed, 'summary') } : {}),
          ...(getWorkFlag(parsed, 'spec') !== undefined ? { livingSpec: getWorkFlag(parsed, 'spec') } : {}),
          ...(getWorkFlag(parsed, 'project') !== undefined ? { projectKey: getWorkFlag(parsed, 'project') } : {}),
          ...(getWorkFlag(parsed, 'status') !== undefined ? { status: getWorkFlag(parsed, 'status') } : {}),
          ...(getWorkFlag(parsed, 'cadence') !== undefined ? { cadence: getWorkFlag(parsed, 'cadence') } : {}),
          ...(getWorkFlag(parsed, 'autonomy') !== undefined ? { autonomy: getWorkFlag(parsed, 'autonomy') } : {}),
          ...(priorityScore !== undefined ? { priorityScore } : {}),
          ...(getWorkFlag(parsed, 'parent') !== undefined ? { parentId: getWorkFlag(parsed, 'parent') } : {}),
          ...(getWorkFlag(parsed, 'ttl') !== undefined ? { ttlAt: getWorkFlag(parsed, 'ttl') } : {}),
          ...(acceptance.length > 0 ? { acceptance: [...acceptance] } : {}),
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
          ...(override ? { override } : {}),
          ...(hasWorkBoolFlag(parsed, 'no-dedup') ? { skipDedup: true } : {}),
        },
        formatText: (data) => {
          const work = (data.work ?? {}) as { id?: string; status?: string; title?: string }
          return `${String(data.outcome ?? 'created')}: ${work.id ?? ''} [${work.status ?? ''}] ${work.title ?? ''}`
        },
      }
    }

    case 'update': {
      const workId = parsed.positional[1]
      if (!workId) throw new Error('Usage: metis work update <workId> [options]')
      const override = buildOverride()
      const priorityScore = parseNum(getWorkFlag(parsed, 'priority'), 'priority')
      const acceptance = getWorkFlagAll(parsed, 'acceptance')
      return {
        path: METIS_WORK_ROUTES.itemUpdate,
        body: {
          workId,
          ...(getWorkFlag(parsed, 'title') !== undefined ? { title: getWorkFlag(parsed, 'title') } : {}),
          ...(getWorkFlag(parsed, 'summary') !== undefined ? { summary: getWorkFlag(parsed, 'summary') } : {}),
          ...(getWorkFlag(parsed, 'spec') !== undefined ? { livingSpec: getWorkFlag(parsed, 'spec') } : {}),
          ...(getWorkFlag(parsed, 'status') !== undefined ? { status: getWorkFlag(parsed, 'status') } : {}),
          ...(getWorkFlag(parsed, 'cadence') !== undefined ? { cadence: getWorkFlag(parsed, 'cadence') } : {}),
          ...(getWorkFlag(parsed, 'autonomy') !== undefined ? { autonomy: getWorkFlag(parsed, 'autonomy') } : {}),
          ...(getWorkFlag(parsed, 'project') !== undefined ? { projectKey: getWorkFlag(parsed, 'project') } : {}),
          ...(priorityScore !== undefined ? { priorityScore } : {}),
          ...(getWorkFlag(parsed, 'ttl') !== undefined ? { ttlAt: getWorkFlag(parsed, 'ttl') } : {}),
          ...(acceptance.length > 0 ? { acceptance: [...acceptance] } : {}),
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
          ...(override ? { override } : {}),
        },
        formatText: (data) => {
          const work = (data.work ?? {}) as { id?: string; status?: string; revision?: number }
          return `Updated ${work.id ?? workId} [${work.status ?? ''}] rev=${work.revision ?? ''}`
        },
      }
    }

    case 'edge': {
      const fromId = parsed.positional[1]
      const kind = parsed.positional[2]
      const toId = parsed.positional[3]
      if (!fromId || !kind || !toId) {
        throw new Error('Usage: metis work edge <fromId> <kind> <toId> [--reason R] [--remove]')
      }
      const override = buildOverride()
      const remove = hasWorkBoolFlag(parsed, 'remove')
      return {
        path: METIS_WORK_ROUTES.edges,
        body: {
          op: remove ? 'remove' : 'add',
          fromId,
          kind,
          toId,
          ...(getWorkFlag(parsed, 'reason') !== undefined ? { reason: getWorkFlag(parsed, 'reason') } : {}),
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
          ...(override ? { override } : {}),
        },
        formatText: () =>
          remove
            ? `Removed edge ${fromId} -[${kind}]-> ${toId}`
            : `Added edge ${fromId} -[${kind}]-> ${toId}`,
      }
    }

    case 'compost': {
      const workId = parsed.positional[1]
      if (!workId) throw new Error('Usage: metis work compost <workId> [--reason R] [--cascade]')
      const reason = getWorkFlag(parsed, 'reason')
      return {
        path: METIS_WORK_ROUTES.action,
        body: {
          workId,
          action: 'compost',
          ...(reason !== undefined ? { reason } : {}),
          cascade: hasWorkBoolFlag(parsed, 'cascade'),
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
          frictionAck: { confirmed: true, ...(reason ? { reason } : {}) },
        },
        formatText: () => `Composted ${workId}`,
      }
    }

    case 'supersede': {
      const oldId = parsed.positional[1]
      const newId = parsed.positional[2]
      if (!oldId || !newId) {
        throw new Error('Usage: metis work supersede <oldId> <newId> [--reason R]')
      }
      const reason = getWorkFlag(parsed, 'reason')
      return {
        path: METIS_WORK_ROUTES.action,
        body: {
          workId: oldId,
          newWorkId: newId,
          action: 'supersede',
          ...(reason !== undefined ? { reason } : {}),
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
          frictionAck: { confirmed: true, ...(reason ? { reason } : {}) },
        },
        formatText: () => `Superseded ${oldId} with ${newId}`,
      }
    }

    case 'inherit': {
      const fromId = parsed.positional[1]
      const toId = parsed.positional[2]
      if (!fromId || !toId) {
        throw new Error('Usage: metis work inherit <fromId> <toId> [--edge discovered_from|supersedes]')
      }
      return {
        path: METIS_WORK_ROUTES.action,
        body: {
          workId: toId,
          sourceWorkId: fromId,
          action: 'inherit',
          ...(getWorkFlag(parsed, 'edge') !== undefined ? { edgeKind: getWorkFlag(parsed, 'edge') } : {}),
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
        },
        formatText: () => `Inherited heritage from ${fromId} -> ${toId}`,
      }
    }

    case 'review': {
      const workId = parsed.positional[1]
      const rating = getWorkFlag(parsed, 'rating') ?? parsed.positional[2]
      if (!workId || !rating) {
        throw new Error('Usage: metis work review <workId> --rating <again|hard|good|easy>')
      }
      return {
        path: METIS_WORK_ROUTES.action,
        body: {
          workId,
          action: 'review_rating',
          rating,
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
        },
        formatText: () => `Reviewed ${workId} (rating=${rating})`,
      }
    }

    case 'artifact': {
      const workId = parsed.positional[2]
      const kind = getWorkFlag(parsed, 'kind')
      const title = getWorkFlag(parsed, 'title')
      const body = getWorkFlag(parsed, 'body')
      if (!workId || !kind || !title) {
        throw new Error('Usage: metis work artifact add <workId> --kind <kind> --title <title> [--body <text>]')
      }
      return {
        path: METIS_WORK_ROUTES.action,
        body: {
          workId,
          action: 'add_artifact',
          artifact: {
            kind,
            title,
            ...(body !== undefined ? { content: body } : {}),
          },
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
        },
        formatText: () => `Added artifact "${title}" (${kind}) to ${workId}`,
      }
    }

    case 'mount': {
      const workId = parsed.positional[1]
      const driver = parsed.positional[2]
      const rawPath = parsed.positional[3] ?? ''
      if (!workId || !driver || (driver !== 'null' && !rawPath)) {
        throw new Error('Usage: metis work mount <workId> <null|folder|git> <rootPath>')
      }
      const rootPath = driver === 'null' ? '' : resolve(cwd, rawPath)
      return {
        path: METIS_WORK_ROUTES.mount,
        body: {
          op: 'mount',
          workId,
          driver,
          rootPath,
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
        },
        formatText: () => `Mounted ${driver} (${rootPath || 'null'}) onto ${workId}`,
      }
    }

    case 'unmount': {
      const workId = parsed.positional[1]
      if (!workId) throw new Error('Usage: metis work unmount <workId>')
      return {
        path: METIS_WORK_ROUTES.mount,
        body: {
          op: 'unmount',
          workId,
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
        },
        formatText: () => `Unmounted workspace from ${workId}`,
      }
    }

    case 'hygiene':
      return {
        path: METIS_WORK_ROUTES.hygiene,
        body: { actor: getWorkFlag(parsed, 'actor') ?? 'kernel:hygiene' },
        formatText: () => 'Hygiene pass complete.',
      }

    case 'checkin': {
      const workId = parsed.positional[1]
      if (!workId) {
        throw new Error('Usage: metis work checkin <workId> [--skip] [--note <text>] [--json]')
      }
      const outcome = hasWorkBoolFlag(parsed, 'skip') ? 'skipped' : 'completed'
      return {
        path: METIS_WORK_ROUTES.checkin,
        body: {
          workId,
          outcome,
          ...(getWorkFlag(parsed, 'note') !== undefined ? { note: getWorkFlag(parsed, 'note') } : {}),
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
        },
        formatText: (data) => {
          const streak = typeof data.currentStreak === 'number' ? data.currentStreak : undefined
          const best = typeof data.bestStreak === 'number' ? data.bestStreak : undefined
          const next = typeof data.nextGentleWindowAt === 'string' ? data.nextGentleWindowAt : undefined
          if (streak !== undefined && best !== undefined && next !== undefined) {
            return `Checked in ${workId} (${outcome}): streak=${streak} (best=${best}), next=${next}`
          }
          return `Recorded check-in (${outcome}) for ${workId}`
        },
      }
    }

    case 'evolve': {
      const windowDays = parseNum(getWorkFlag(parsed, 'window-days'), 'window-days')
      const minOccurrences = parseNum(getWorkFlag(parsed, 'min'), 'min')
      return {
        path: METIS_WORK_ROUTES.evolve,
        body: {
          propose: hasWorkBoolFlag(parsed, 'propose'),
          ...(windowDays !== undefined ? { windowDays } : {}),
          ...(minOccurrences !== undefined ? { minOccurrences } : {}),
          actor: getWorkFlag(parsed, 'actor') ?? 'human',
        },
        formatText: () => 'Evolution pass complete.',
      }
    }

    default:
      return null
  }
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

      // Check whether this invocation is a mutating Work OS command while the
      // local Metis host is online: if so, forward over signed HTTP so the
      // host WorkHostEventBus broadcasts real-time updates. Fall back to direct
      // SQLite ONLY when the local host is offline.
      let parsedForward: ParsedWorkForwardArgs | null = null
      let mutationSpec: WorkHttpForwardSpec | null = null
      let parseErr: string | null = null
      try {
        parsedForward = parseWorkForwardArgs(extracted.forwardArgs)
        mutationSpec = buildWorkMutationHttpSpec(parsedForward, cwd)
      } catch (err) {
        parseErr = err instanceof Error ? err.message : String(err)
      }

      if (mutationSpec !== null) {
        const onlineHost = await probeOnlineLocalHost(metisHome, io)
        if (onlineHost) {
          const fetchFn = io.fetchImpl ?? globalThis.fetch
          try {
            const cookie = await exchangeLocalCliAuthCookie(onlineHost, metisHome, fetchFn)
            const res = await fetchFn(`${onlineHost.baseUrl}${mutationSpec.path}`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                cookie,
              },
              body: JSON.stringify(mutationSpec.body),
            })
            const rawText = await res.text()
            let jsonBody: Record<string, unknown> | null = null
            try {
              jsonBody = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null
            } catch {
              jsonBody = null
            }
            if (!res.ok || (jsonBody && jsonBody.ok === false)) {
              const errMsg =
                (jsonBody && typeof jsonBody.error === 'string' && jsonBody.error) ||
                rawText ||
                `HTTP ${res.status}`
              if (parsedForward?.json) {
                io.error(JSON.stringify({ ok: false, status: res.status, error: errMsg }))
              } else {
                io.error(`error: ${errMsg}`)
              }
              return 1
            }
            const payload = jsonBody ?? { ok: true }
            if (parsedForward?.json) {
              io.log(JSON.stringify({ ok: true, data: payload }, null, 2))
            } else {
              io.log(mutationSpec.formatText(payload))
            }
            return 0
          } catch (err) {
            // Host WAS online: surface auth/HTTP failure directly; NEVER silently bypass to SQLite.
            const msg = err instanceof Error ? err.message : String(err)
            if (parsedForward?.json) {
              io.error(JSON.stringify({ ok: false, error: msg }))
            } else {
              io.error(`error: ${msg}`)
            }
            return 1
          }
        }
      } else if (parseErr !== null) {
        // Let runWorkCli produce canonical CLI usage/validation errors when offline or non-mutating.
      }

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
