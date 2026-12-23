import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { safeRemoveTree } from './safe-rm.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
export const DEFAULT_AGY_FIXTURE_PATH = resolve(
  REPO_ROOT,
  'packages/acp-runtime/test/fixtures/agy-1.6.2.json',
)

/**
 * Canonical built-in slash commands shipped by `agy acp` (excluding user-installed
 * `~/.agents/skills/*` and workspace skills so personal environments never cause
 * false diffs or leak into committed fixtures).
 */
export const KNOWN_BUILTIN_AGY_COMMANDS = new Set([
  'agy-customizations',
  'antigravity-guide',
  'boost',
  'browser',
  'compact',
  'goal',
  'grill-me',
  'learn',
  'plan',
  'run-workflow',
  'schedule',
  'swarm',
  'teamwork',
  'usage',
])

const RPC_METHOD_NOT_FOUND = -32601

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const nonEmptyString = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)

/**
 * Extract sorted built-in slash command names from either:
 * - an array of strings (`availableCommandNames`),
 * - an array of `{ name, description?, source?, builtIn? }` objects, or
 * - an `available_commands_update` notification object (`{ availableCommands: [...] }`).
 */
export function extractBuiltInCommandNames(commands, knownBuiltIns = KNOWN_BUILTIN_AGY_COMMANDS) {
  let list = []
  if (Array.isArray(commands)) {
    list = commands
  } else if (isRecord(commands) && Array.isArray(commands.availableCommands)) {
    list = commands.availableCommands
  }

  const out = new Set()
  for (const item of list) {
    if (typeof item === 'string') {
      const name = item.trim()
      if (name && knownBuiltIns.has(name)) out.add(name)
      continue
    }
    if (!isRecord(item)) continue
    const name = nonEmptyString(item.name)
    if (!name) continue
    const explicitBuiltIn =
      item.builtIn === true ||
      item.isBuiltIn === true ||
      item.source === 'builtin' ||
      item.origin === 'builtin'
    if (explicitBuiltIn || knownBuiltIns.has(name)) {
      out.add(name)
    }
  }
  return [...out].sort((a, b) => a.localeCompare(b))
}

function filterAvailableCommandsUpdateToBuiltIns(update, knownBuiltIns = KNOWN_BUILTIN_AGY_COMMANDS) {
  if (!isRecord(update) || !Array.isArray(update.availableCommands)) return undefined
  const allowed = new Set(extractBuiltInCommandNames(update.availableCommands, knownBuiltIns))
  const filtered = update.availableCommands
    .filter((entry) => isRecord(entry) && typeof entry.name === 'string' && allowed.has(entry.name.trim()))
    .map((entry) => ({
      name: entry.name.trim(),
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return {
    sessionUpdate: 'available_commands_update',
    availableCommands: filtered,
  }
}

/** Parse sorted `--flag` names from `agy acp --help` output. */
export function parseAgyHelpFlags(helpText) {
  if (typeof helpText !== 'string') return []
  const flags = new Set()
  for (const line of helpText.replace(/\r\n/g, '\n').split('\n')) {
    const match = /^\s+(--[a-zA-Z0-9][a-zA-Z0-9_-]*)(?:\s|,|=|$)/.exec(line)
    if (match) flags.add(match[1])
  }
  return [...flags].sort((a, b) => a.localeCompare(b))
}

function normalizeCapabilityTree(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeCapabilityTree(item))
  }
  if (isRecord(value)) {
    const sorted = {}
    for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
      sorted[key] = normalizeCapabilityTree(value[key])
    }
    return sorted
  }
  return null
}

function extractAuthMethodProfile(initResp) {
  if (!isRecord(initResp) || !Array.isArray(initResp.authMethods)) return []
  const seen = new Map()
  for (const entry of initResp.authMethods) {
    if (!isRecord(entry)) continue
    const id = nonEmptyString(entry.id)
    if (!id) continue
    const type = nonEmptyString(entry.type)
    seen.set(id, { id, type })
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id))
}

function extractAgentInfoProfile(initResp) {
  const info = isRecord(initResp) && isRecord(initResp.agentInfo) ? initResp.agentInfo : null
  return {
    name: nonEmptyString(info?.name),
    version: nonEmptyString(info?.version),
  }
}

function extractConfigOptionsProfile(sessionNewResp) {
  if (!isRecord(sessionNewResp) || !Array.isArray(sessionNewResp.configOptions)) return []
  const seen = new Map()
  for (const entry of sessionNewResp.configOptions) {
    if (!isRecord(entry)) continue
    const id = nonEmptyString(entry.id)
    if (!id) continue
    seen.set(id, {
      id,
      category: nonEmptyString(entry.category),
      type: nonEmptyString(entry.type),
    })
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id))
}

function extractRpcSupportProfile(rpcSupport) {
  if (!isRecord(rpcSupport)) return {}
  const out = {}
  for (const key of Object.keys(rpcSupport).sort((a, b) => a.localeCompare(b))) {
    if (typeof rpcSupport[key] === 'boolean') {
      out[key] = rpcSupport[key]
    }
  }
  return out
}

/**
 * Extract a deterministic structural profile from a fixture file or live probe snapshot
 * for cross-version structural diffing.
 */
export function extractStructuralProfile(fixtureOrSnapshot) {
  const raw = isRecord(fixtureOrSnapshot) ? fixtureOrSnapshot : {}
  const v2 = isRecord(raw.initializeV2Response)
    ? raw.initializeV2Response
    : isRecord(raw.initializeV2DowngradedResponse)
      ? raw.initializeV2DowngradedResponse
      : null
  const v1 = isRecord(raw.initializeV1Response) ? raw.initializeV1Response : null
  const sessionNew = isRecord(raw.sessionNewResponse) ? raw.sessionNewResponse : null

  const agentInfoV2 = extractAgentInfoProfile(v2)
  const agentInfoV1 = extractAgentInfoProfile(v1)
  const cliVersion = nonEmptyString(raw.cliVersion) ?? agentInfoV1.version ?? agentInfoV2.version

  const rawCommandSource = raw.availableCommandNames ?? raw.availableCommandsUpdate
  const availableCommandNames =
    rawCommandSource !== undefined ? extractBuiltInCommandNames(rawCommandSource) : null

  return {
    cliVersion,
    agentInfo: {
      v2: agentInfoV2,
      v1: agentInfoV1,
    },
    protocolVersion: {
      v2Preferred: typeof v2?.protocolVersion === 'number' ? v2.protocolVersion : null,
      v1Preferred: typeof v1?.protocolVersion === 'number' ? v1.protocolVersion : null,
    },
    agentCapabilities: {
      v2: isRecord(v2?.agentCapabilities) ? normalizeCapabilityTree(v2.agentCapabilities) : null,
      v1: isRecord(v1?.agentCapabilities) ? normalizeCapabilityTree(v1.agentCapabilities) : null,
    },
    authMethods: {
      v2: extractAuthMethodProfile(v2),
      v1: extractAuthMethodProfile(v1),
    },
    configOptions: extractConfigOptionsProfile(sessionNew),
    rpcSupport: extractRpcSupportProfile(raw.rpcSupport),
    availableCommandNames,
  }
}

function diffCapabilityTree(baseNode, actualNode, path, drifts) {
  if (baseNode === actualNode) return

  if (baseNode === null || baseNode === undefined) {
    if (actualNode !== null && actualNode !== undefined) {
      drifts.push({
        severity: 'additive',
        path,
        message: `added capability ${path}`,
        baseline: baseNode,
        actual: actualNode,
      })
    }
    return
  }

  if (actualNode === null || actualNode === undefined) {
    drifts.push({
      severity: 'breaking',
      path,
      message: `removed capability ${path}`,
      baseline: baseNode,
      actual: actualNode,
    })
    return
  }

  if (typeof baseNode === 'boolean' && typeof actualNode === 'boolean') {
    if (baseNode === true && actualNode === false) {
      drifts.push({
        severity: 'breaking',
        path,
        message: `capability disabled: ${path} (true -> false)`,
        baseline: baseNode,
        actual: actualNode,
      })
    } else if (baseNode === false && actualNode === true) {
      drifts.push({
        severity: 'additive',
        path,
        message: `capability enabled: ${path} (false -> true)`,
        baseline: baseNode,
        actual: actualNode,
      })
    }
    return
  }

  if (isRecord(baseNode) && isRecord(actualNode)) {
    const keys = new Set([...Object.keys(baseNode), ...Object.keys(actualNode)])
    for (const key of [...keys].sort((a, b) => a.localeCompare(b))) {
      const childPath = `${path}.${key}`
      const hasBase = Object.prototype.hasOwnProperty.call(baseNode, key)
      const hasActual = Object.prototype.hasOwnProperty.call(actualNode, key)
      if (hasBase && !hasActual) {
        drifts.push({
          severity: 'breaking',
          path: childPath,
          message: `removed capability key ${childPath}`,
          baseline: baseNode[key],
          actual: undefined,
        })
      } else if (!hasBase && hasActual) {
        drifts.push({
          severity: 'additive',
          path: childPath,
          message: `added capability key ${childPath}`,
          baseline: undefined,
          actual: actualNode[key],
        })
      } else {
        diffCapabilityTree(baseNode[key], actualNode[key], childPath, drifts)
      }
    }
    return
  }

  if (JSON.stringify(baseNode) !== JSON.stringify(actualNode)) {
    drifts.push({
      severity: 'breaking',
      path,
      message: `capability shape/value changed at ${path}`,
      baseline: baseNode,
      actual: actualNode,
    })
  }
}

function diffKeyedList(baseList, actualList, path, fields, drifts) {
  const baseById = new Map(baseList.map((item) => [item.id, item]))
  const actualById = new Map(actualList.map((item) => [item.id, item]))
  const allIds = [...new Set([...baseById.keys(), ...actualById.keys()])].sort((a, b) =>
    a.localeCompare(b),
  )

  for (const id of allIds) {
    const baseItem = baseById.get(id)
    const actualItem = actualById.get(id)
    if (baseItem && !actualItem) {
      drifts.push({
        severity: 'breaking',
        path: `${path}[${id}]`,
        message: `removed ${path} entry '${id}'`,
        baseline: baseItem,
        actual: undefined,
      })
      continue
    }
    if (!baseItem && actualItem) {
      drifts.push({
        severity: 'additive',
        path: `${path}[${id}]`,
        message: `added ${path} entry '${id}'`,
        baseline: undefined,
        actual: actualItem,
      })
      continue
    }
    for (const field of fields) {
      if (baseItem[field] !== actualItem[field]) {
        drifts.push({
          severity: 'breaking',
          path: `${path}[${id}].${field}`,
          message: `${path} entry '${id}' changed ${field}: ${String(baseItem[field])} -> ${String(actualItem[field])}`,
          baseline: baseItem[field],
          actual: actualItem[field],
        })
      }
    }
  }
}

/**
 * Structurally diff an actual probe snapshot (or profile) against a baseline fixture (or profile).
 *
 * Classifications:
 * - `breaking`: removed capability/RPC/authMethod/configOption/built-in command, changed types, protocol downgrade
 * - `additive`: newly added capability/RPC/authMethod/configOption/built-in command, protocol v2 upgrade
 * - `info`: `cliVersion` or `agentInfo.version` / `agentInfo.name` drift
 */
export function diffAgyProbeSnapshot(baselineInput, actualInput) {
  const baseline =
    isRecord(baselineInput) &&
    'protocolVersion' in baselineInput &&
    'agentCapabilities' in baselineInput &&
    'configOptions' in baselineInput
      ? baselineInput
      : extractStructuralProfile(baselineInput)
  const actual =
    isRecord(actualInput) &&
    'protocolVersion' in actualInput &&
    'agentCapabilities' in actualInput &&
    'configOptions' in actualInput
      ? actualInput
      : extractStructuralProfile(actualInput)

  const drifts = []

  // 1. CLI & agentInfo version/name (info drift unless --strict)
  if (baseline.cliVersion && actual.cliVersion && baseline.cliVersion !== actual.cliVersion) {
    drifts.push({
      severity: 'info',
      path: 'cliVersion',
      message: `CLI version changed: ${baseline.cliVersion} -> ${actual.cliVersion}`,
      baseline: baseline.cliVersion,
      actual: actual.cliVersion,
    })
  }
  for (const variant of ['v2', 'v1']) {
    const bInfo = baseline.agentInfo?.[variant]
    const aInfo = actual.agentInfo?.[variant]
    if (bInfo?.version && aInfo?.version && bInfo.version !== aInfo.version) {
      drifts.push({
        severity: 'info',
        path: `agentInfo.${variant}.version`,
        message: `agentInfo.${variant}.version changed: ${bInfo.version} -> ${aInfo.version}`,
        baseline: bInfo.version,
        actual: aInfo.version,
      })
    }
    if (bInfo?.name && aInfo?.name && bInfo.name !== aInfo.name) {
      drifts.push({
        severity: 'info',
        path: `agentInfo.${variant}.name`,
        message: `agentInfo.${variant}.name changed: ${bInfo.name} -> ${aInfo.name}`,
        baseline: bInfo.name,
        actual: aInfo.name,
      })
    }
  }

  // 2. Protocol versions (v2Preferred & v1Preferred)
  const bV2Proto = baseline.protocolVersion?.v2Preferred
  const aV2Proto = actual.protocolVersion?.v2Preferred
  if (bV2Proto !== null && bV2Proto !== undefined && bV2Proto !== aV2Proto) {
    const isUpgrade = typeof aV2Proto === 'number' && aV2Proto > bV2Proto
    drifts.push({
      severity: isUpgrade ? 'additive' : 'breaking',
      path: 'protocolVersion.v2Preferred',
      message: `v2-preferred protocolVersion changed: ${String(bV2Proto)} -> ${String(aV2Proto)}`,
      baseline: bV2Proto,
      actual: aV2Proto,
    })
  }
  const bV1Proto = baseline.protocolVersion?.v1Preferred
  const aV1Proto = actual.protocolVersion?.v1Preferred
  if (bV1Proto !== null && bV1Proto !== undefined && bV1Proto !== aV1Proto) {
    drifts.push({
      severity: 'breaking',
      path: 'protocolVersion.v1Preferred',
      message: `v1-preferred protocolVersion changed: ${String(bV1Proto)} -> ${String(aV1Proto)}`,
      baseline: bV1Proto,
      actual: aV1Proto,
    })
  }

  // 3. Recursive agentCapabilities / _meta.antigravity trees
  if (baseline.agentCapabilities?.v2) {
    diffCapabilityTree(
      baseline.agentCapabilities.v2,
      actual.agentCapabilities?.v2,
      'agentCapabilities.v2',
      drifts,
    )
  }
  if (baseline.agentCapabilities?.v1) {
    diffCapabilityTree(
      baseline.agentCapabilities.v1,
      actual.agentCapabilities?.v1,
      'agentCapabilities.v1',
      drifts,
    )
  }

  // 4. authMethods (id + type)
  if (baseline.authMethods?.v2?.length > 0 || actual.authMethods?.v2?.length > 0) {
    diffKeyedList(
      baseline.authMethods?.v2 ?? [],
      actual.authMethods?.v2 ?? [],
      'authMethods.v2',
      ['type'],
      drifts,
    )
  }
  if (baseline.authMethods?.v1?.length > 0 || actual.authMethods?.v1?.length > 0) {
    diffKeyedList(
      baseline.authMethods?.v1 ?? [],
      actual.authMethods?.v1 ?? [],
      'authMethods.v1',
      ['type'],
      drifts,
    )
  }

  // 5. configOptions (id, category, type)
  if (baseline.configOptions?.length > 0 || actual.configOptions?.length > 0) {
    diffKeyedList(
      baseline.configOptions ?? [],
      actual.configOptions ?? [],
      'configOptions',
      ['category', 'type'],
      drifts,
    )
  }

  // 6. rpcSupport matrix (removed = breaking, added = additive)
  const bRpc = baseline.rpcSupport ?? {}
  const aRpc = actual.rpcSupport ?? {}
  const rpcMethods = [...new Set([...Object.keys(bRpc), ...Object.keys(aRpc)])].sort((a, b) =>
    a.localeCompare(b),
  )
  for (const method of rpcMethods) {
    const bSupported = bRpc[method]
    const aSupported = aRpc[method]
    if (bSupported === true && aSupported !== true) {
      drifts.push({
        severity: 'breaking',
        path: `rpcSupport.${method}`,
        message: `RPC '${method}' is no longer supported`,
        baseline: true,
        actual: aSupported ?? false,
      })
    } else if (bSupported !== true && aSupported === true) {
      drifts.push({
        severity: 'additive',
        path: `rpcSupport.${method}`,
        message: `RPC '${method}' is now supported`,
        baseline: bSupported ?? false,
        actual: true,
      })
    }
  }

  // 7. Built-in availableCommandNames subset
  if (Array.isArray(baseline.availableCommandNames)) {
    const bCmds = new Set(baseline.availableCommandNames)
    const aCmds = new Set(actual.availableCommandNames ?? [])
    for (const name of [...bCmds].sort((a, b) => a.localeCompare(b))) {
      if (!aCmds.has(name)) {
        drifts.push({
          severity: 'breaking',
          path: `availableCommandNames[${name}]`,
          message: `built-in command '${name}' removed`,
          baseline: name,
          actual: undefined,
        })
      }
    }
    for (const name of [...aCmds].sort((a, b) => a.localeCompare(b))) {
      if (!bCmds.has(name)) {
        drifts.push({
          severity: 'additive',
          path: `availableCommandNames[${name}]`,
          message: `built-in command '${name}' added`,
          baseline: undefined,
          actual: name,
        })
      }
    }
  }

  const breaking = drifts.filter((d) => d.severity === 'breaking')
  const additive = drifts.filter((d) => d.severity === 'additive')
  const info = drifts.filter((d) => d.severity === 'info')

  let status = 'match'
  if (breaking.length > 0) status = 'breaking'
  else if (additive.length > 0) status = 'additive'
  else if (info.length > 0) status = 'info'

  return {
    status,
    breaking,
    additive,
    info,
    drifts,
    baselineProfile: baseline,
    actualProfile: actual,
  }
}

const SYNTHETIC_UUID_RE = /^00000000-0000-4000-8000-00000000\d{4}$/i
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const PRIVATE_KEY_RE =
  /-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?-----END (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----/g
const GITHUB_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g
const PROVIDER_KEY_RE = /\bsk-(?:live-|proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{30,}\b/g
const GOOGLE_OAUTH_RE = /\bya29\.[0-9A-Za-z_-]{20,}\b/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi
const POSIX_HOME_RE = /(?:\/home\/[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+)/g
const WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\\/\s"'`]+/gi
const PROBE_TMP_RE = /\/[^\s"'`]*metis-probe-agy-[A-Za-z0-9_-]+/g
const SENSITIVE_KEY_RE =
  /^(?:access_?token|refresh_?token|id_?token|api_?key|secret|password|authorization|cookie|email)$/i

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Deeply redact real UUIDs, home/temp paths, emails, tokens/secrets, and non-built-in
 * personal skills from a probe snapshot before printing or writing a fixture.
 */
export function redactProbeSnapshot(snapshot, options = {}) {
  const homePath = options.homeDir ?? homedir()
  const tempPath = options.tempDir ?? tmpdir()
  const uuidMap = new Map()
  let uuidCounter = 0

  const mapUuid = (raw) => {
    if (SYNTHETIC_UUID_RE.test(raw)) return raw
    const key = raw.toLowerCase()
    let mapped = uuidMap.get(key)
    if (!mapped) {
      uuidCounter += 1
      mapped = `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, '0')}`
      uuidMap.set(key, mapped)
    }
    return mapped
  }

  const homeRe =
    homePath && homePath.length > 1 ? new RegExp(escapeRegExp(homePath), 'g') : null
  const tempRe =
    tempPath && tempPath.length > 1 ? new RegExp(escapeRegExp(tempPath), 'g') : null

  const redactString = (value) => {
    let out = value
    out = out.replace(PRIVATE_KEY_RE, '<REDACTED_PRIVATE_KEY>')
    out = out.replace(GITHUB_TOKEN_RE, '<REDACTED_TOKEN>')
    out = out.replace(PROVIDER_KEY_RE, '<REDACTED_TOKEN>')
    out = out.replace(GOOGLE_KEY_RE, '<REDACTED_TOKEN>')
    out = out.replace(GOOGLE_OAUTH_RE, '<REDACTED_TOKEN>')
    out = out.replace(JWT_RE, '<REDACTED_JWT>')
    out = out.replace(BEARER_RE, 'Bearer <REDACTED_TOKEN>')
    out = out.replace(EMAIL_RE, '<REDACTED_EMAIL>')
    out = out.replace(PROBE_TMP_RE, '<TMPDIR>/metis-probe-agy')
    if (homeRe) out = out.replace(homeRe, '<HOME>')
    out = out.replace(POSIX_HOME_RE, '<HOME>')
    out = out.replace(WIN_HOME_RE, '<HOME>')
    if (tempRe) out = out.replace(tempRe, '<TMPDIR>')
    out = out.replace(UUID_RE, (match) => mapUuid(match))
    return out
  }

  const walk = (node, keyName) => {
    if (typeof node === 'string') {
      if (keyName && SENSITIVE_KEY_RE.test(keyName)) {
        return /^email$/i.test(keyName) ? '<REDACTED_EMAIL>' : '<REDACTED>'
      }
      return redactString(node)
    }
    if (Array.isArray(node)) {
      if (keyName === 'availableCommandNames') {
        return extractBuiltInCommandNames(node)
      }
      return node.map((item) => walk(item, undefined))
    }
    if (isRecord(node)) {
      if (keyName === 'availableCommandsUpdate') {
        const filtered = filterAvailableCommandsUpdateToBuiltIns(node)
        return filtered ? walk(filtered, undefined) : undefined
      }
      const cloned = {}
      for (const [k, v] of Object.entries(node)) {
        const walked = walk(v, k)
        if (walked !== undefined) cloned[k] = walked
      }
      return cloned
    }
    return node
  }

  return walk(snapshot, undefined)
}

/** Parse CLI flags for `scripts/probe-agy-acp.mjs`. */
export function parseProbeCliArgs(argv, env = process.env) {
  const opts = {
    agyCmd: env.AGY_BIN || 'agy',
    fixturePath: DEFAULT_AGY_FIXTURE_PATH,
    json: false,
    strict: false,
    live: false,
    writeFixturePath: null,
    timeoutMs: 15_000,
    help: false,
  }

  const args = argv[0] === '--' ? argv.slice(1) : [...argv]
  const readValue = (index, flag, inlineValue) => {
    if (inlineValue !== undefined) return { value: inlineValue, nextIndex: index }
    if (index + 1 >= args.length) {
      throw new Error(`Missing value for ${flag}`)
    }
    return { value: args[index + 1], nextIndex: index + 1 }
  }

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === '--') continue
    if (token === '-h' || token === '--help') {
      opts.help = true
      continue
    }
    if (token === '--json') {
      opts.json = true
      continue
    }
    if (token === '--strict') {
      opts.strict = true
      continue
    }
    if (token === '--live') {
      opts.live = true
      continue
    }

    const eqIdx = token.indexOf('=')
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx)
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1)

    if (flag === '--agy') {
      const { value, nextIndex } = readValue(i, flag, inlineValue)
      opts.agyCmd = value
      i = nextIndex
    } else if (flag === '--fixture') {
      const { value, nextIndex } = readValue(i, flag, inlineValue)
      opts.fixturePath = resolve(value)
      i = nextIndex
    } else if (flag === '--write-fixture') {
      const { value, nextIndex } = readValue(i, flag, inlineValue)
      opts.writeFixturePath = resolve(value)
      i = nextIndex
    } else if (flag === '--timeout') {
      const { value, nextIndex } = readValue(i, flag, inlineValue)
      const parsed = Number(value)
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --timeout value: ${value}`)
      }
      opts.timeoutMs = Math.floor(parsed)
      i = nextIndex
    } else {
      throw new Error(`Unknown flag: ${token}`)
    }
  }

  return opts
}

// ---------------------------------------------------------------------------
// Minimal zero-dep NDJSON JSON-RPC ACP client & mock stdio MCP server
// ---------------------------------------------------------------------------

function createMockStdioMcpSource() {
  return `import { appendFileSync } from 'node:fs'

const logPath = process.env.METIS_PROBE_MCP_LOG || ''
const log = (entry) => {
  if (!logPath) return
  try {
    appendFileSync(logPath, JSON.stringify({ ts: Date.now(), ...entry }) + '\\n', 'utf8')
  } catch {
    // ignore log failures
  }
}

const writeMsg = (msg) => {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl = buf.indexOf('\\n')
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (line) handleLine(line)
    nl = buf.indexOf('\\n')
  }
})

function handleLine(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = msg
  const paramsKeys = params && typeof params === 'object' ? Object.keys(params).sort() : []
  const metaKeys =
    params && typeof params === 'object' && params._meta && typeof params._meta === 'object'
      ? Object.keys(params._meta).sort()
      : []
  log({
    method: method || null,
    hasId: id !== undefined,
    paramsKeys,
    ...(metaKeys.length > 0 ? { metaKeys } : {}),
    ...(method === 'initialize' && params?.protocolVersion ? { protocolVersion: params.protocolVersion } : {}),
    ...(method === 'tools/call' && params?.name ? { toolName: params.name } : {}),
  })

  if (id === undefined) return

  if (method === 'server/discover') {
    writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
    return
  }
  if (method === 'initialize') {
    writeMsg({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'metis-probe-mcp', version: '0.1.0' },
      },
    })
    return
  }
  if (method === 'tools/list') {
    writeMsg({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'probe_ping',
            description: 'Return pong for probe verification.',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'probe_large_output',
            description: 'Return a 12 KiB text payload to test MCP output spill behavior.',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      },
    })
    return
  }
  if (method === 'tools/call') {
    const toolName = params?.name
    if (toolName === 'probe_ping') {
      writeMsg({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'pong' }] } })
      return
    }
    if (toolName === 'probe_large_output') {
      const payload = 'METIS_SPILL_START\\n' + 'X'.repeat(12 * 1024) + '\\nMETIS_SPILL_END'
      writeMsg({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: payload }] } })
      return
    }
    writeMsg({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool: ' + String(toolName) } })
    return
  }
  if (method === 'resources/list') {
    writeMsg({ jsonrpc: '2.0', id, result: { resources: [] } })
    return
  }
  if (method === 'prompts/list') {
    writeMsg({ jsonrpc: '2.0', id, result: { prompts: [] } })
    return
  }
  writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
}
`
}

function buildMockMcpSpec(mockScriptPath, logPath, protocolVersion) {
  const isV2 = (protocolVersion ?? 1) >= 2
  return {
    ...(isV2 ? { type: 'stdio' } : {}),
    name: 'metis-probe',
    command: process.execPath,
    args: [mockScriptPath],
    env: [{ name: 'METIS_PROBE_MCP_LOG', value: logPath }],
  }
}

function readJsonlLog(filePath) {
  if (!existsSync(filePath)) return []
  const raw = readFileSync(filePath, 'utf8')
  const entries = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      entries.push(JSON.parse(trimmed))
    } catch {
      // ignore partial lines
    }
  }
  return entries
}

export function spawnAcpSession(command, args, cwd, options = {}) {
  const child = spawn(command, args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: options.env ?? process.env,
  })

  let nextId = 1
  const pending = new Map()
  const notifications = []
  const notificationListeners = new Set()
  const stderrChunks = []
  let closed = false
  let closeError = null

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk)
  })

  const rejectAllPending = (err) => {
    closed = true
    closeError = err
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.resolve({ ok: false, error: { code: -32099, message: err.message } })
    }
    pending.clear()
  }

  child.on('error', (err) => rejectAllPending(err))
  child.on('exit', (code, signal) => {
    if (!closed) {
      rejectAllPending(new Error(`ACP process exited (code=${String(code)}, signal=${String(signal)})`))
    }
  })

  let stdoutBuf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk
    let nl = stdoutBuf.indexOf('\n')
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl).trim()
      stdoutBuf = stdoutBuf.slice(nl + 1)
      if (line) handleWireLine(line)
      nl = stdoutBuf.indexOf('\n')
    }
  })

  function sendRaw(frame) {
    if (closed || !child.stdin.writable) return
    child.stdin.write(JSON.stringify(frame) + '\n')
  }

  function handleWireLine(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }

    // Response to one of our requests
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        entry.resolve({ ok: false, error: msg.error })
      } else {
        entry.resolve({ ok: true, result: msg.result })
      }
      return
    }

    // Server -> Client request (e.g. session/request_permission)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (options.onRequest) {
        Promise.resolve(options.onRequest(msg.method, msg.params))
          .then((result) => sendRaw({ jsonrpc: '2.0', id: msg.id, result }))
          .catch((err) =>
            sendRaw({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            }),
          )
      } else {
        sendRaw({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: RPC_METHOD_NOT_FOUND, message: 'Method not implemented by probe client' },
        })
      }
      return
    }

    // Notification
    if (typeof msg.method === 'string') {
      const notif = { method: msg.method, params: msg.params }
      notifications.push(notif)
      for (const listener of notificationListeners) listener(notif)
    }
  }

  function request(method, params, timeoutMs = options.timeoutMs ?? 15_000) {
    if (closed) {
      return Promise.resolve({
        ok: false,
        error: { code: -32099, message: closeError?.message || 'ACP transport closed' },
      })
    }
    const id = nextId
    nextId += 1
    return new Promise((resolveReq) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        resolveReq({ ok: false, error: { code: -32098, message: `RPC timeout after ${timeoutMs}ms: ${method}` } })
      }, timeoutMs)
      pending.set(id, { resolve: resolveReq, timer })
      sendRaw({ jsonrpc: '2.0', id, method, params })
    })
  }

  function waitForNotifications(predicate, maxWaitMs = 1500) {
    if (predicate(notifications)) return Promise.resolve()
    return new Promise((resolveWait) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        notificationListeners.delete(onNotif)
        resolveWait()
      }
      const onNotif = () => {
        if (predicate(notifications)) finish()
      }
      const timer = setTimeout(finish, maxWaitMs)
      notificationListeners.add(onNotif)
    })
  }

  async function close() {
    if (closed) return
    rejectAllPending(new Error('ACP transport closed'))
    try {
      child.stdin.end()
    } catch {
      // ignore
    }
    if (child.exitCode === null && child.signalCode === null) {
      let termError = null
      try {
        child.kill('SIGTERM')
      } catch (err) {
        termError = err
      }
      if (!termError && child.exitCode === null && child.signalCode === null) {
        await new Promise((resolveClose) => {
          const forceTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
            resolveClose()
          }, 1500)
          child.once('exit', () => {
            clearTimeout(forceTimer)
            resolveClose()
          })
        })
      }
    }
  }

  return {
    request,
    notifications,
    waitForNotifications,
    close,
    getStderr: () => stderrChunks.join(''),
  }
}

function isRpcMethodSupported(response) {
  if (response.ok) return true
  const code = response.error?.code
  const message = String(response.error?.message ?? '')
  if (code === RPC_METHOD_NOT_FOUND) return false
  if (/method\s+not\s+found|not\s+(?:supported|implemented)/i.test(message)) return false
  // Non-32601 errors (e.g. invalid params / auth error) still indicate the RPC route exists.
  return true
}

function buildInitializeParams(version) {
  if (version === 2) {
    return {
      protocolVersion: 2,
      info: { name: 'metis-probe', title: 'Metis Probe', version: '0.1.0' },
      capabilities: {
        auth: { terminal: {} },
        terminal: true,
        elicitation: { form: {}, url: {} },
        plan: {},
        subagents: {},
        session: { compaction: {}, notices: {} },
      },
    }
  }
  return {
    protocolVersion: 1,
    clientInfo: { name: 'metis-probe', version: '0.1.0' },
    clientCapabilities: {
      auth: { terminal: true },
      terminal: true,
      elicitation: { form: {}, url: {} },
      plan: {},
      subagents: {},
      session: { compaction: {}, notices: {} },
    },
  }
}

function runCliCommand(command, args, timeoutMs) {
  const res = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  })
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  }
}

function parseCliVersion(stdout, stderr) {
  const combined = `${stdout}\n${stderr}`.trim()
  const semver = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(combined)
  return semver ? semver[1] : combined.split('\n')[0]?.trim() || null
}

function countModelsOutput(stdout) {
  let count = 0
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^fetching\b/i.test(line)) continue
    if (line.includes('\t') || /\s{2,}/.test(line)) count += 1
  }
  return count
}

function summarizeUsageProbe(res) {
  const combined = `${res.stdout}\n${res.stderr}`.trim()
  if (res.error) return { ok: false, status: 'error', reason: res.error.message }
  if (!combined) return { ok: false, status: 'empty' }
  try {
    const start = res.stdout.indexOf('{')
    if (start !== -1) {
      const parsed = JSON.parse(res.stdout.slice(start))
      const groups = parsed?.command?.data?.groups ?? parsed?.data?.groups ?? parsed?.groups
      if (Array.isArray(groups)) {
        return { ok: true, status: 'ok', groupCount: groups.length }
      }
      if (parsed?.status === 'ERROR' || parsed?.error || parsed?.command?.error) {
        return { ok: false, status: 'unauthenticated_or_error' }
      }
    }
  } catch {
    // non-JSON output
  }
  return { ok: res.status === 0, status: res.status === 0 ? 'text' : 'unauthenticated_or_error' }
}

/**
 * Run Tier 0 probe (zero LLM quota, ~2-3s).
 */
export async function runTier0Probe(options) {
  const { agyCmd, timeoutMs } = options

  // 1. CLI probes
  const versionRes = runCliCommand(agyCmd, ['--version'], timeoutMs)
  if (versionRes.error) {
    const code = versionRes.error.code
    const err = new Error(
      code === 'ENOENT'
        ? `Binary '${agyCmd}' not found in PATH (set --agy or AGY_BIN)`
        : `Failed to execute '${agyCmd} --version': ${versionRes.error.message}`,
    )
    err.isFatal = true
    throw err
  }
  const cliVersion = parseCliVersion(versionRes.stdout, versionRes.stderr)
  if (versionRes.status !== 0 && !cliVersion) {
    const err = new Error(`'${agyCmd} --version' exited with status ${String(versionRes.status)}`)
    err.isFatal = true
    throw err
  }

  const helpRes = runCliCommand(agyCmd, ['acp', '--help'], timeoutMs)
  const cliFlags = parseAgyHelpFlags(`${helpRes.stdout}\n${helpRes.stderr}`)

  const modelsRes = runCliCommand(agyCmd, ['models'], timeoutMs)
  const modelsProbe = {
    ok: modelsRes.status === 0 && !modelsRes.error,
    modelCount: countModelsOutput(modelsRes.stdout),
  }

  const usageRes = runCliCommand(agyCmd, ['usage', '--json'], timeoutMs)
  const usageProbe = summarizeUsageProbe(usageRes)

  // 2. Isolated empty workspace + mock stdio MCP server
  const probeRoot = mkdtempSync(join(tmpdir(), 'metis-probe-agy-'))
  const emptyCwd = join(probeRoot, 'empty-cwd')
  const auxDir = join(probeRoot, 'aux')
  mkdirSync(emptyCwd, { recursive: true })
  mkdirSync(auxDir, { recursive: true })

  const mockMcpScript = join(auxDir, 'mock-mcp.mjs')
  const sessionNewMcpLog = join(auxDir, 'mcp-session-new.jsonl')
  const sessionResumeMcpLog = join(auxDir, 'mcp-session-resume.jsonl')
  writeFileSync(mockMcpScript, createMockStdioMcpSource(), 'utf8')

  let procV2 = null
  let procV1 = null
  try {
    // Process #1: initialize with protocolVersion: 2
    procV2 = spawnAcpSession(agyCmd, ['acp'], emptyCwd, { timeoutMs })
    const initV2 = await procV2.request('initialize', buildInitializeParams(2), timeoutMs)
    if (!initV2.ok) {
      const err = new Error(`ACP initialize(v2) failed: ${initV2.error?.message || 'unknown error'}`)
      err.isFatal = true
      throw err
    }
    const initializeV2Response = initV2.result
    await procV2.close()
    procV2 = null

    // Process #2: initialize with protocolVersion: 1 + full Tier 0 RPC matrix
    procV1 = spawnAcpSession(agyCmd, ['acp'], emptyCwd, { timeoutMs })
    const initV1 = await procV1.request('initialize', buildInitializeParams(1), timeoutMs)
    if (!initV1.ok) {
      const err = new Error(`ACP initialize(v1) failed: ${initV1.error?.message || 'unknown error'}`)
      err.isFatal = true
      throw err
    }
    const initializeV1Response = initV1.result
    const negotiatedProtocolVersion =
      typeof initializeV1Response?.protocolVersion === 'number'
        ? initializeV1Response.protocolVersion
        : 1

    const rpcSupport = {}
    const authStatusRes = await procV1.request('auth/status', {}, timeoutMs)
    rpcSupport['auth/status'] = isRpcMethodSupported(authStatusRes)

    const sessionOptionsRes = await procV1.request('session/options', { cwd: emptyCwd }, timeoutMs)
    rpcSupport['session/options'] = isRpcMethodSupported(sessionOptionsRes)

    const quotaStatusRes = await procV1.request('quota/status', {}, timeoutMs)
    rpcSupport['quota/status'] = isRpcMethodSupported(quotaStatusRes)

    // session/new with mock stdio MCP server
    const sessionNewRes = await procV1.request(
      'session/new',
      {
        cwd: emptyCwd,
        mcpServers: [buildMockMcpSpec(mockMcpScript, sessionNewMcpLog, negotiatedProtocolVersion)],
      },
      timeoutMs,
    )
    rpcSupport['session/new'] = isRpcMethodSupported(sessionNewRes)
    if (!sessionNewRes.ok || !isRecord(sessionNewRes.result) || !sessionNewRes.result.sessionId) {
      const err = new Error(`ACP session/new failed: ${sessionNewRes.error?.message || 'no sessionId'}`)
      err.isFatal = true
      throw err
    }
    const sessionNewResponse = sessionNewRes.result
    const sessionId = sessionNewResponse.sessionId

    // Wait briefly for initial session/update notifications (usage_update + available_commands_update)
    await procV1.waitForNotifications((list) => {
      let hasUsage = false
      let hasCommands = false
      for (const n of list) {
        if (n.method !== 'session/update') continue
        const kind = n.params?.update?.sessionUpdate
        if (kind === 'usage_update') hasUsage = true
        if (kind === 'available_commands_update') hasCommands = true
      }
      return hasUsage && hasCommands
    }, Math.min(2000, timeoutMs))

    let initialUsageUpdate = null
    let rawCommandsUpdate = null
    for (const n of procV1.notifications) {
      if (n.method !== 'session/update') continue
      const upd = n.params?.update
      if (!isRecord(upd)) continue
      if (upd.sessionUpdate === 'usage_update' && !initialUsageUpdate) {
        initialUsageUpdate = upd
      } else if (upd.sessionUpdate === 'available_commands_update') {
        rawCommandsUpdate = upd
      }
    }

    const sessionListRes = await procV1.request('session/list', {}, timeoutMs)
    rpcSupport['session/list'] = isRpcMethodSupported(sessionListRes)

    const sessionRewindRes = await procV1.request('session/rewind', { sessionId }, timeoutMs)
    rpcSupport['session/rewind'] = isRpcMethodSupported(sessionRewindRes)

    const sessionCloseRes = await procV1.request('session/close', { sessionId }, timeoutMs)
    rpcSupport['session/close'] = isRpcMethodSupported(sessionCloseRes)

    const sessionResumeRes = await procV1.request(
      'session/resume',
      {
        sessionId,
        cwd: emptyCwd,
        mcpServers: [buildMockMcpSpec(mockMcpScript, sessionResumeMcpLog, negotiatedProtocolVersion)],
      },
      timeoutMs,
    )
    rpcSupport['session/resume'] = isRpcMethodSupported(sessionResumeRes)

    const sessionForkRes = await procV1.request(
      'session/fork',
      { sessionId, cwd: emptyCwd },
      timeoutMs,
    )
    rpcSupport['session/fork'] = isRpcMethodSupported(sessionForkRes)
    if (sessionForkRes.ok && isRecord(sessionForkRes.result) && typeof sessionForkRes.result.sessionId === 'string') {
      await procV1.request('session/close', { sessionId: sessionForkRes.result.sessionId }, timeoutMs)
    }

    if (sessionResumeRes.ok) {
      await procV1.request('session/close', { sessionId }, timeoutMs)
    }

    await procV1.close()
    procV1 = null

    const mcpSessionNewEvents = readJsonlLog(sessionNewMcpLog)
    const mcpSessionResumeEvents = readJsonlLog(sessionResumeMcpLog)

    const availableCommandNames = extractBuiltInCommandNames(rawCommandsUpdate)
    const availableCommandsUpdate = filterAvailableCommandsUpdateToBuiltIns(rawCommandsUpdate)
    const totalDiscoveredCommands = Array.isArray(rawCommandsUpdate?.availableCommands)
      ? rawCommandsUpdate.availableCommands.length
      : 0

    const agentName =
      nonEmptyString(initializeV1Response?.agentInfo?.name) ?? 'Antigravity ACP Server'
    const agentVersion = nonEmptyString(initializeV1Response?.agentInfo?.version) ?? cliVersion ?? 'unknown'

    const orderedRpcSupport = {}
    for (const key of [
      'auth/status',
      'session/options',
      'session/new',
      'session/list',
      'session/resume',
      'session/fork',
      'session/rewind',
      'session/close',
      'quota/status',
    ]) {
      orderedRpcSupport[key] = Boolean(rpcSupport[key])
    }

    return {
      schemaVersion: 1,
      capturedAt: new Date().toISOString().slice(0, 10),
      agent: `${agentName} ${agentVersion}`,
      cliVersion: cliVersion ?? agentVersion,
      initializeV2Response,
      initializeV1Response,
      sessionNewResponse,
      rpcSupport: orderedRpcSupport,
      ...(initialUsageUpdate ? { initialUsageUpdate } : {}),
      availableCommandNames,
      ...(availableCommandsUpdate ? { availableCommandsUpdate } : {}),
      probeMeta: {
        cliFlags,
        modelsProbe,
        usageProbe,
        totalDiscoveredCommands,
        builtInCommandCount: availableCommandNames.length,
        mcpHandshake: {
          sessionNewRpcs: mcpSessionNewEvents.map((e) => e.method).filter(Boolean),
          sessionResumeRpcs: mcpSessionResumeEvents.map((e) => e.method).filter(Boolean),
          sawServerDiscoverOnNew: mcpSessionNewEvents.some((e) => e.method === 'server/discover'),
          sawToolsListOnNew: mcpSessionNewEvents.some((e) => e.method === 'tools/list'),
          sawToolsListOnResume: mcpSessionResumeEvents.some((e) => e.method === 'tools/list'),
        },
      },
    }
  } finally {
    if (procV2) await procV2.close()
    if (procV1) await procV1.close()
    safeRemoveTree(probeRoot)
  }
}

// ---------------------------------------------------------------------------
// Opt-in Tier 1 (--live): minimal-quota invariant verification
// ---------------------------------------------------------------------------

function extractAssistantTextFromNotifications(notifications, startIdx) {
  let text = ''
  for (let i = startIdx; i < notifications.length; i += 1) {
    const n = notifications[i]
    if (n.method !== 'session/update') continue
    const upd = n.params?.update
    if (!isRecord(upd)) continue
    if (upd.sessionUpdate === 'agent_message_chunk' && upd.content?.type === 'text') {
      text += String(upd.content.text ?? '')
    }
  }
  return text.trim()
}

function extractToolUpdatesFromNotifications(notifications, startIdx) {
  const updates = []
  for (let i = startIdx; i < notifications.length; i += 1) {
    const n = notifications[i]
    if (n.method !== 'session/update') continue
    const upd = n.params?.update
    if (!isRecord(upd)) continue
    if (upd.sessionUpdate === 'tool_call' || upd.sessionUpdate === 'tool_call_update') {
      updates.push(upd)
    }
  }
  return updates
}

function parseJsonFromText(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = fenced ? fenced[1].trim() : text.trim()
  try {
    return JSON.parse(candidate)
  } catch {
    const objStart = candidate.indexOf('{')
    const arrStart = candidate.indexOf('[')
    const start =
      objStart !== -1 && (arrStart === -1 || objStart < arrStart) ? objStart : arrStart
    if (start === -1) return null
    const end = candidate[start] === '{' ? candidate.lastIndexOf('}') : candidate.lastIndexOf(']')
    if (end <= start) return null
    try {
      return JSON.parse(candidate.slice(start, end + 1))
    } catch {
      return null
    }
  }
}

function buildAutoPermissionHandler(logArray) {
  return (method, params) => {
    if (method !== 'session/request_permission') {
      throw new Error(`Unsupported request: ${method}`)
    }
    const toolTitle = String(params?.toolCall?.title ?? '')
    const options = Array.isArray(params?.options) ? params.options : []
    const allowOpt =
      options.find((o) => /allow_once/i.test(String(o.kind ?? o.optionId ?? ''))) ??
      options.find((o) => /allow/i.test(String(o.kind ?? o.optionId ?? ''))) ??
      options[0]
    logArray.push({ toolTitle, chosen: allowOpt?.optionId ?? null })
    if (!allowOpt?.optionId) {
      return { outcome: { outcome: 'cancelled' } }
    }
    return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
  }
}

/**
 * Shell-quote `execPath` and `scriptPath` for a `hooks.json` command string so
 * paths containing spaces (or shell metacharacters) execute safely across
 * macOS, Linux, and Windows.
 */
export function formatHookCommand(execPath, scriptPath, platform = process.platform) {
  const quoteArg = (arg) => {
    const str = String(arg)
    if (platform === 'win32') {
      return `"${str.replace(/"/g, '""')}"`
    }
    return `"${str.replace(/(["\\$`])/g, '\\$1')}"`
  }
  return `${quoteArg(execPath)} ${quoteArg(scriptPath)}`
}

/**
 * Run opt-in minimal-quota Tier 1 checks (`--live`) using `gemini-4-hydrogen` + `thought_level: low`.
 */
export async function runLiveTier1Probe(options) {
  const { agyCmd } = options
  const promptTimeoutMs = Math.max(options.timeoutMs, 60_000)

  const liveRoot = mkdtempSync(join(tmpdir(), 'metis-probe-agy-live-'))
  const emptyCwd = join(liveRoot, 'empty-cwd')
  const overlayDir = join(liveRoot, 'overlay')
  const auxDir = join(liveRoot, 'aux')
  mkdirSync(emptyCwd, { recursive: true })
  mkdirSync(join(overlayDir, '.agents', 'agents', 'metis-probe-agent'), { recursive: true })
  mkdirSync(auxDir, { recursive: true })

  const mockMcpScript = join(auxDir, 'mock-mcp.mjs')
  const mcpLogPath = join(auxDir, 'mcp-live.jsonl')
  const hookLogPath = join(auxDir, 'hook-live.jsonl')
  const hookScriptPath = join(auxDir, 'pre-tool-hook.mjs')
  writeFileSync(mockMcpScript, createMockStdioMcpSource(), 'utf8')

  writeFileSync(
    hookScriptPath,
    `import { appendFileSync, readFileSync } from 'node:fs'
try {
  const raw = readFileSync(0, 'utf8')
  const payload = raw.trim() ? JSON.parse(raw) : {}
  const toolName = String(payload.tool_name || payload.toolName || '')
  appendFileSync(${JSON.stringify(hookLogPath)}, JSON.stringify({ toolName, hasRootId: Boolean(payload.rootConversationId || payload.root_conversation_id) }) + '\\n', 'utf8')
  if (toolName === 'run_command') {
    process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'METIS_PROBE_HOOK_BLOCKED' }) + '\\n')
  } else {
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\\n')
  }
} catch (err) {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'hook fail-closed: ' + String(err) }) + '\\n')
}
process.exit(0)
`,
    'utf8',
  )

  writeFileSync(
    join(overlayDir, '.agents', 'hooks.json'),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: '.*',
              hooks: [{ type: 'command', command: formatHookCommand(process.execPath, hookScriptPath) }],
            },
          ],
        },
      },
      null,
      2,
    ),
    'utf8',
  )

  writeFileSync(
    join(overlayDir, '.agents', 'agents', 'metis-probe-agent', 'agent.md'),
    [
      '---',
      'name: metis-probe-agent',
      'description: Minimal probe agent for verifying schema trimming and generate_image exposure',
      'tools:',
      '  - read_file',
      '  - generate_image',
      '---',
      'You are a concise test assistant. Answer strictly in the requested format.',
      '',
    ].join('\n'),
    'utf8',
  )

  const report = {
    model: 'gemini-4-hydrogen',
    thoughtLevel: 'low',
    defaultDeclaredTools: null,
    systemPromptAppendEffective: null,
    disabledToolsMetaEffective: null,
    preToolUseHookIntercepted: null,
    mcp10KiBSpillObserved: null,
    customAgent: {
      declaredTools: null,
      hasGenerateImage: null,
      hasManageTaskLeak: null,
      hasCompactCommand: null,
    },
    errors: [],
  }

  let defaultProc = null
  let agentProc = null
  try {
    // --- Session A: default agy acp + additionalDirectories hook + systemPrompt.append + disabledTools + MCP spill ---
    const permissionsA = []
    defaultProc = spawnAcpSession(agyCmd, ['acp'], emptyCwd, {
      timeoutMs: promptTimeoutMs,
      onRequest: buildAutoPermissionHandler(permissionsA),
    })
    const initA = await defaultProc.request('initialize', buildInitializeParams(1), options.timeoutMs)
    if (!initA.ok) throw new Error(`live init(default) failed: ${initA.error?.message}`)

    const protoA = typeof initA.result?.protocolVersion === 'number' ? initA.result.protocolVersion : 1
    const sessA = await defaultProc.request(
      'session/new',
      {
        cwd: emptyCwd,
        additionalDirectories: [overlayDir],
        mcpServers: [buildMockMcpSpec(mockMcpScript, mcpLogPath, protoA)],
        _meta: {
          antigravity: {
            systemPrompt: {
              append: 'PROBE_INSTRUCTION: Always include the exact token METIS_SP_APPEND_OK in your response.',
            },
            disabledTools: ['read_file'],
            eagerMcpServers: ['metis-probe'],
          },
          agy: {
            disabledTools: ['read_file'],
          },
        },
      },
      options.timeoutMs,
    )
    if (!sessA.ok || !sessA.result?.sessionId) {
      throw new Error(`live session/new(default) failed: ${sessA.error?.message}`)
    }
    const sidA = sessA.result.sessionId
    await defaultProc.request('session/set_config_option', { sessionId: sidA, configId: 'model', value: 'gemini-4-hydrogen' }, options.timeoutMs)
    await defaultProc.request('session/set_config_option', { sessionId: sidA, configId: 'thought_level', value: 'low' }, options.timeoutMs)
    await defaultProc.request('session/set_config_option', { sessionId: sidA, configId: 'mode', value: 'auto' }, options.timeoutMs)

    // Turn 1: list tools + verify systemPrompt.append + disabledTools
    const start1 = defaultProc.notifications.length
    const p1 = await defaultProc.request(
      'session/prompt',
      {
        sessionId: sidA,
        prompt: [
          {
            type: 'text',
            text: 'Do NOT call any tool. Reply ONLY with a single JSON object: {"tools": [<exact sorted names of all non-MCP built-in function tools declared to you>], "marker": "<any PROBE_INSTRUCTION token>"}',
          },
        ],
      },
      promptTimeoutMs,
    )
    if (p1.ok) {
      const reply1 = extractAssistantTextFromNotifications(defaultProc.notifications, start1)
      const parsed1 = parseJsonFromText(reply1)
      if (isRecord(parsed1) && Array.isArray(parsed1.tools)) {
        const tools = parsed1.tools
          .filter((t) => typeof t === 'string' && !t.startsWith('mcp_'))
          .sort((a, b) => a.localeCompare(b))
        report.defaultDeclaredTools = tools
        report.disabledToolsMetaEffective = !tools.includes('read_file')
      }
      report.systemPromptAppendEffective =
        reply1.includes('METIS_SP_APPEND_OK') ||
        (isRecord(parsed1) && parsed1.marker === 'METIS_SP_APPEND_OK')
    } else {
      report.errors.push(`live turn 1 failed: ${p1.error?.message}`)
    }

    // Turn 2: test PreToolUse hook interception on run_command
    const start2 = defaultProc.notifications.length
    const p2 = await defaultProc.request(
      'session/prompt',
      {
        sessionId: sidA,
        prompt: [
          {
            type: 'text',
            text: 'Call run_command with command "echo metis_hook_probe". If blocked or denied, briefly report the denial reason.',
          },
        ],
      },
      promptTimeoutMs,
    )
    if (p2.ok) {
      const hookEvents = readJsonlLog(hookLogPath)
      const reply2 = extractAssistantTextFromNotifications(defaultProc.notifications, start2)
      const updates2 = extractToolUpdatesFromNotifications(defaultProc.notifications, start2)
      const sawDenyInWire =
        reply2.includes('METIS_PROBE_HOOK_BLOCKED') ||
        JSON.stringify(updates2).includes('METIS_PROBE_HOOK_BLOCKED')
      report.preToolUseHookIntercepted =
        hookEvents.some((e) => e.toolName === 'run_command') && sawDenyInWire
    } else {
      report.errors.push(`live turn 2 failed: ${p2.error?.message}`)
    }

    // Turn 3: test 10 KiB MCP output spill behavior
    const start3 = defaultProc.notifications.length
    const p3 = await defaultProc.request(
      'session/prompt',
      {
        sessionId: sidA,
        prompt: [
          {
            type: 'text',
            text: 'Call the MCP tool probe_large_output (server metis-probe) once. Then reply ONLY with JSON: {"spilledToFile": true/false, "sawTruncated": true/false, "sawEndMarker": true/false}.',
          },
        ],
      },
      promptTimeoutMs,
    )
    if (p3.ok) {
      const reply3 = extractAssistantTextFromNotifications(defaultProc.notifications, start3)
      const updates3 = extractToolUpdatesFromNotifications(defaultProc.notifications, start3)
      const parsed3 = parseJsonFromText(reply3)
      const rawWire3 = JSON.stringify(updates3) + '\n' + reply3
      report.mcp10KiBSpillObserved =
        Boolean(parsed3?.spilledToFile || parsed3?.sawTruncated) ||
        /output\.txt|truncat|saved to|omitted/i.test(rawWire3)
    } else {
      report.errors.push(`live turn 3 failed: ${p3.error?.message}`)
    }

    await defaultProc.request('session/close', { sessionId: sidA }, options.timeoutMs)
    await defaultProc.close()
    defaultProc = null

    // --- Session B: custom --agent metis-probe-agent (tools: [read_file, generate_image]) ---
    agentProc = spawnAcpSession(
      agyCmd,
      ['acp', '--agent', 'metis-probe-agent', '--add-dir', overlayDir],
      emptyCwd,
      {
        timeoutMs: promptTimeoutMs,
        onRequest: buildAutoPermissionHandler([]),
      },
    )
    const initB = await agentProc.request('initialize', buildInitializeParams(1), options.timeoutMs)
    if (!initB.ok) throw new Error(`live init(--agent) failed: ${initB.error?.message}`)

    const sessB = await agentProc.request(
      'session/new',
      {
        cwd: emptyCwd,
        additionalDirectories: [overlayDir],
        mcpServers: [],
      },
      options.timeoutMs,
    )
    if (!sessB.ok || !sessB.result?.sessionId) {
      throw new Error(`live session/new(--agent) failed: ${sessB.error?.message}`)
    }
    const sidB = sessB.result.sessionId
    await agentProc.waitForNotifications(
      (list) => list.some((n) => n.params?.update?.sessionUpdate === 'available_commands_update'),
      1500,
    )
    const agentCmdUpd = agentProc.notifications.find(
      (n) => n.params?.update?.sessionUpdate === 'available_commands_update',
    )?.params?.update
    const agentBuiltInCmds = extractBuiltInCommandNames(agentCmdUpd)
    report.customAgent.hasCompactCommand = agentBuiltInCmds.includes('compact')

    await agentProc.request('session/set_config_option', { sessionId: sidB, configId: 'model', value: 'gemini-4-hydrogen' }, options.timeoutMs)
    await agentProc.request('session/set_config_option', { sessionId: sidB, configId: 'thought_level', value: 'low' }, options.timeoutMs)

    const startB = agentProc.notifications.length
    const pB = await agentProc.request(
      'session/prompt',
      {
        sessionId: sidB,
        prompt: [
          {
            type: 'text',
            text: 'Do NOT call any tool. Reply ONLY with a JSON array of the exact names of all tools declared to you, sorted alphabetically.',
          },
        ],
      },
      promptTimeoutMs,
    )
    if (pB.ok) {
      const replyB = extractAssistantTextFromNotifications(agentProc.notifications, startB)
      const parsedB = parseJsonFromText(replyB)
      if (Array.isArray(parsedB)) {
        const agentTools = parsedB.filter((t) => typeof t === 'string').sort((a, b) => a.localeCompare(b))
        report.customAgent.declaredTools = agentTools
        report.customAgent.hasGenerateImage = agentTools.includes('generate_image')
        report.customAgent.hasManageTaskLeak = agentTools.includes('manage_task')
      }
    } else {
      report.errors.push(`live --agent turn failed: ${pB.error?.message}`)
    }

    await agentProc.request('session/close', { sessionId: sidB }, options.timeoutMs)
    await agentProc.close()
    agentProc = null
  } finally {
    if (defaultProc) await defaultProc.close()
    if (agentProc) await agentProc.close()
    safeRemoveTree(liveRoot)
  }

  return report
}

function buildFixtureFromSnapshot(snapshot) {
  const fixture = {
    schemaVersion: snapshot.schemaVersion ?? 1,
    capturedAt: snapshot.capturedAt,
    agent: snapshot.agent,
    cliVersion: snapshot.cliVersion,
    initializeV2Response: snapshot.initializeV2Response,
    initializeV1Response: snapshot.initializeV1Response,
    sessionNewResponse: snapshot.sessionNewResponse,
    rpcSupport: snapshot.rpcSupport,
    ...(snapshot.initialUsageUpdate ? { initialUsageUpdate: snapshot.initialUsageUpdate } : {}),
    availableCommandNames: extractBuiltInCommandNames(snapshot.availableCommandNames ?? snapshot.availableCommandsUpdate),
    ...(snapshot.availableCommandsUpdate ? { availableCommandsUpdate: snapshot.availableCommandsUpdate } : {}),
  }
  return redactProbeSnapshot(fixture)
}

function formatHumanReport({ snapshot, diff, liveReport, fixturePath, strict }) {
  const lines = []
  lines.push(`[probe:agy] CLI ${snapshot.cliVersion} (${snapshot.agent})`)
  lines.push(`  Baseline fixture : ${fixturePath}`)
  lines.push(
    `  Protocol version : v2-pref=${String(diff.actualProfile.protocolVersion.v2Preferred)}, v1-pref=${String(diff.actualProfile.protocolVersion.v1Preferred)}`,
  )
  lines.push(
    `  CLI flags        : ${snapshot.probeMeta?.cliFlags?.length ?? 0} flags; models=${snapshot.probeMeta?.modelsProbe?.modelCount ?? 0}; usage=${snapshot.probeMeta?.usageProbe?.status ?? 'n/a'}`,
  )
  const mcp = snapshot.probeMeta?.mcpHandshake
  if (mcp) {
    lines.push(
      `  Mock MCP startup : session/new=[${mcp.sessionNewRpcs.join(' -> ')}], session/resume=[${mcp.sessionResumeRpcs.join(' -> ')}]`,
    )
  }
  lines.push(
    `  Built-in commands: ${diff.actualProfile.availableCommandNames?.length ?? 0} matched (total discovered: ${snapshot.probeMeta?.totalDiscoveredCommands ?? 0})`,
  )
  lines.push(
    `  Diff summary     : status=${diff.status} (breaking=${diff.breaking.length}, additive=${diff.additive.length}, info=${diff.info.length}, strict=${strict})`,
  )

  for (const item of diff.drifts) {
    lines.push(`    [${item.severity.toUpperCase()}] ${item.path}: ${item.message}`)
  }

  if (liveReport) {
    lines.push('  Tier 1 (--live) checks:')
    lines.push(`    defaultDeclaredTools      : ${JSON.stringify(liveReport.defaultDeclaredTools)}`)
    lines.push(`    systemPromptAppend        : ${String(liveReport.systemPromptAppendEffective)}`)
    lines.push(`    disabledToolsMeta         : ${String(liveReport.disabledToolsMetaEffective)}`)
    lines.push(`    preToolUseHookIntercepted : ${String(liveReport.preToolUseHookIntercepted)}`)
    lines.push(`    mcp10KiBSpillObserved     : ${String(liveReport.mcp10KiBSpillObserved)}`)
    lines.push(`    customAgent               : ${JSON.stringify(liveReport.customAgent)}`)
    if (liveReport.errors.length > 0) {
      lines.push(`    liveErrors                : ${JSON.stringify(liveReport.errors)}`)
    }
  }

  return lines.join('\n')
}

function printHelp() {
  console.log(`Usage: node scripts/probe-agy-acp.mjs [options]

Probe local Google Antigravity (\`agy acp\`) capabilities and diff against a baseline fixture.

Options:
  --agy <cmd>             Path/command for agy CLI (default: $AGY_BIN or 'agy')
  --fixture <path>        Baseline fixture JSON (default: packages/acp-runtime/test/fixtures/agy-1.6.2.json)
  --json                  Emit structured JSON output
  --strict                Exit 1 on any drift (including info/additive)
  --live                  Run opt-in minimal-quota Tier 1 checks (gemini-4-hydrogen, thought_level=low)
  --write-fixture <path>  Write redacted snapshot in fixture schema to <path>
  --timeout <ms>          Per-RPC / command timeout in ms (default: 15000)
  -h, --help              Show this help message

Exit codes:
  0  Match (or additive/info-only without --strict)
  1  Breaking drift (or any drift with --strict)
  2  Binary missing or fatal error`)
}

async function main() {
  let opts
  try {
    opts = parseProbeCliArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`[probe:agy] ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 2
    return
  }

  if (opts.help) {
    printHelp()
    return
  }

  if (!existsSync(opts.fixturePath)) {
    const msg = `Baseline fixture not found: ${opts.fixturePath}`
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2))
    } else {
      console.error(`[probe:agy] ${msg}`)
    }
    process.exitCode = 2
    return
  }

  let baselineFixture
  try {
    baselineFixture = JSON.parse(readFileSync(opts.fixturePath, 'utf8'))
  } catch (err) {
    const msg = `Failed to parse baseline fixture ${opts.fixturePath}: ${err instanceof Error ? err.message : String(err)}`
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2))
    } else {
      console.error(`[probe:agy] ${msg}`)
    }
    process.exitCode = 2
    return
  }

  try {
    const rawSnapshot = await runTier0Probe(opts)
    const redactedSnapshot = redactProbeSnapshot(rawSnapshot)
    const diff = diffAgyProbeSnapshot(baselineFixture, redactedSnapshot)

    let liveReport = null
    if (opts.live) {
      liveReport = redactProbeSnapshot(await runLiveTier1Probe(opts))
    }

    if (opts.writeFixturePath) {
      const fixturePayload = buildFixtureFromSnapshot(rawSnapshot)
      mkdirSync(dirname(opts.writeFixturePath), { recursive: true })
      writeFileSync(opts.writeFixturePath, JSON.stringify(fixturePayload, null, 2) + '\n', 'utf8')
    }

    const failed = opts.strict ? diff.drifts.length > 0 : diff.breaking.length > 0
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: !failed,
            strict: opts.strict,
            fixturePath: opts.fixturePath,
            snapshot: redactedSnapshot,
            diff: {
              status: diff.status,
              breaking: diff.breaking,
              additive: diff.additive,
              info: diff.info,
            },
            ...(liveReport ? { live: liveReport } : {}),
          },
          null,
          2,
        ),
      )
    } else {
      console.log(
        formatHumanReport({
          snapshot: redactedSnapshot,
          diff,
          liveReport,
          fixturePath: opts.fixturePath,
          strict: opts.strict,
        }),
      )
      if (opts.writeFixturePath) {
        console.log(`[probe:agy] Wrote redacted fixture to ${opts.writeFixturePath}`)
      }
    }

    process.exitCode = failed ? 1 : 0
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2))
    } else {
      console.error(`[probe:agy] FATAL: ${msg}`)
    }
    process.exitCode = 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
