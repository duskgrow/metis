import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  classifyMcpToolAccess,
  stripMcpSyntheticInputKeys,
  type HostPermissionMode,
  type HostSessionOrigin,
  type MetisGlobalPermissionBaseline,
  type MetisRoleArchetype,
  type MetisRoleSpec,
} from '@metis/protocol'
import { executeSkillScript } from './skill-runner.ts'
import { MetisSkillRegistry, MetisSkillRegistryError } from './skills.ts'
import { expandHostCwd } from './host-runtime-env.ts'
import {
  buildPermissionEvalRequestFromMcpCall,
  decideAcpPermission,
  evaluateRolePermissionWithBuiltinSemantics,
  resolveCanonicalPath,
} from './permission-policy.ts'
import type { MetisRoleRegistry } from './roles.ts'
import type { MetisSessionPolicyRegistry } from './session-policy-registry.ts'
import {
  MetisTerminalServiceError,
  type MetisTerminalService,
} from './metis-terminal-service.ts'
import {
  MetisSearchServiceError,
  type MetisSearchService,
} from './metis-search-service.ts'
import type { MetisConfigService } from './metis-config-service.ts'
import type { MetisDelegationService } from './metis-delegation-service.ts'

export const INTERNAL_CAPABILITIES_BASE_PATH = '/api/metis/internal/capabilities'
export const DEFAULT_INTERNAL_CAPABILITY_MAX_BODY_BYTES = 256 * 1024
export const DEFAULT_APPROVAL_TICKET_TTL_MS = 120_000
export const MAX_APPROVAL_TICKETS_PER_SESSION = 64

export type InternalCapabilityScope =
  | 'terminal.exec'
  | 'search.code'
  | 'agents.delegate'
  | 'agents.message'
  | 'metis.config'
  | 'work.read'
  | 'work.signal'
  | 'work.mutate'
  | 'skills.read'
  | 'skills.exec'
export type InternalCapabilityServerName =
  | 'metis-terminal'
  | 'metis-search'
  | 'metis-agents'
  | 'metis-config'
  | 'metis-work'
  | 'metis-skills'

export interface CapabilityTokenBinding {
  readonly tokenId: string
  readonly sessionId: string
  readonly driverId: string
  readonly cwd: string
  readonly allowedCapabilities: ReadonlySet<InternalCapabilityScope>
  readonly issuedAt: number
}

export interface IssuedCapabilityToken {
  readonly token: string
  readonly binding: CapabilityTokenBinding
}

export interface IssueCapabilityTokenInput {
  readonly sessionId: string
  readonly driverId: string
  readonly cwd: string
  readonly allowedCapabilities: Iterable<InternalCapabilityScope>
}

export interface CapabilityAuthorizationRequest {
  readonly binding: CapabilityTokenBinding
  readonly server: InternalCapabilityServerName
  readonly tool: string
  readonly arguments: Record<string, unknown>
  readonly meta?: Record<string, unknown>
}

export interface CapabilityAuthorizationResult {
  readonly allowed: boolean
  readonly reason?: string
}

export type CapabilityAuthorizer = (
  request: CapabilityAuthorizationRequest,
) => Promise<CapabilityAuthorizationResult> | CapabilityAuthorizationResult

export interface InternalTerminalCapabilityHandler {
  callTool(input: {
    readonly sessionId: string
    readonly cwd: string
    readonly tool: string
    readonly arguments: Record<string, unknown>
    readonly meta?: Record<string, unknown>
  }): Promise<{ readonly result: unknown; readonly isError?: boolean }>
}

export interface InternalSearchCapabilityHandler {
  callTool(input: {
    readonly sessionId: string
    readonly cwd: string
    readonly tool: string
    readonly arguments: Record<string, unknown>
    readonly meta?: Record<string, unknown>
  }): Promise<{ readonly result: unknown; readonly isError?: boolean }>
}

export interface InternalAgentsCapabilityHandler {
  callTool(input: {
    readonly sessionId: string
    readonly cwd: string
    readonly tool: string
    readonly arguments: Record<string, unknown>
    readonly meta?: Record<string, unknown>
  }): Promise<{ readonly result: unknown; readonly isError?: boolean }>
}

export interface InternalConfigCapabilityHandler {
  callTool(input: {
    readonly sessionId: string
    readonly cwd: string
    readonly tool: string
    readonly arguments: Record<string, unknown>
    readonly meta?: Record<string, unknown>
  }): Promise<{ readonly result: unknown; readonly isError?: boolean }>
}

export interface InternalWorkCapabilityHandler {
  callTool(input: {
    readonly sessionId: string
    readonly cwd: string
    readonly tool: string
    readonly arguments: Record<string, unknown>
    readonly meta?: Record<string, unknown>
  }): Promise<{ readonly result: unknown; readonly isError?: boolean }>
}

export interface InternalSkillsCapabilityHandler {
  callTool(input: {
    readonly sessionId: string
    readonly cwd: string
    readonly tool: string
    readonly arguments: Record<string, unknown>
    readonly meta?: Record<string, unknown>
  }): Promise<{ readonly result: unknown; readonly isError?: boolean }>
}

export type CapabilityAuthResult =
  | { readonly ok: true; readonly binding: CapabilityTokenBinding }
  | { readonly ok: false; readonly status: 401 | 403; readonly error: string }

export interface InternalCapabilityBridgeOptions {
  readonly terminalHandler?: InternalTerminalCapabilityHandler
  readonly searchHandler?: InternalSearchCapabilityHandler
  readonly agentsHandler?: InternalAgentsCapabilityHandler
  readonly configHandler?: InternalConfigCapabilityHandler
  readonly workHandler?: InternalWorkCapabilityHandler
  readonly skillsHandler?: InternalSkillsCapabilityHandler
  readonly authorizeToolCall?: CapabilityAuthorizer
  readonly maxBodyBytes?: number
  readonly now?: () => number
  readonly randomBytes?: (size: number) => Buffer
}

export interface BuildCapabilityMcpServerConfigInput {
  readonly server: InternalCapabilityServerName
  readonly baseUrl: string
  readonly token: string
  readonly nodePath?: string
  readonly shimPath?: string
  readonly extraEnv?: Readonly<Record<string, string>>
}

export interface CapabilityMcpServerConfig {
  readonly name: InternalCapabilityServerName
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

export type ApprovalTicketLevel = 'ask' | 'ask_strict'

export interface RecordApprovalTicketInput {
  readonly sessionId: string
  readonly server: InternalCapabilityServerName
  readonly tool: string
  readonly argsDigest: string
  readonly approvedLevel: ApprovalTicketLevel
  readonly ttlMs?: number
}

export interface ConsumeApprovalTicketInput {
  readonly sessionId: string
  readonly server: InternalCapabilityServerName
  readonly tool: string
  readonly argsDigest: string
  readonly requiredLevel: ApprovalTicketLevel
}

export interface CreateInternalTerminalCapabilityHandlerOptions {
  readonly homeDir?: string
  readonly allowOutsideWorkspace?: (sessionId: string) => boolean
}

export interface CreateInternalCapabilityAuthorizerOptions {
  readonly bridge: InternalCapabilityBridge
  readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  readonly roleRegistry?: MetisRoleRegistry
  readonly getSessionPermissionMode?: (sessionId: string) => HostPermissionMode | undefined
  readonly homeDir?: string
}

const VALID_SCOPES: ReadonlySet<string> = new Set<InternalCapabilityScope>([
  'terminal.exec',
  'search.code',
  'agents.delegate',
  'agents.message',
  'metis.config',
  'work.read',
  'work.signal',
  'work.mutate',
  'skills.read',
  'skills.exec',
])

const UNSAFE_JSON_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const ZERO_SHA256_DIGEST = Buffer.alloc(32)
const MAX_JSON_SANITIZE_DEPTH = 32
const BEARER_HEADER_RE = /^Bearer\s+(\S+)$/i

interface StoredTokenEntry {
  readonly digest: Buffer
  readonly binding: CapabilityTokenBinding
}

interface MatchedCapabilityRoute {
  readonly requiredAnyScopes: readonly InternalCapabilityScope[]
  readonly server: InternalCapabilityServerName
}

interface StoredApprovalTicket {
  readonly server: InternalCapabilityServerName
  readonly tool: string
  readonly argsDigest: string
  readonly approvedLevel: ApprovalTicketLevel
  readonly expiresAt: number
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function canonicalizeDigestValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_SANITIZE_DEPTH) {
    throw new Error('JSON payload nesting depth exceeded')
  }
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => {
      const norm = canonicalizeDigestValue(item, depth + 1)
      return norm === undefined ? null : norm
    })
  }
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec)
    .filter((k) => !UNSAFE_JSON_KEYS.has(k))
    .sort()
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    const norm = canonicalizeDigestValue(rec[key], depth + 1)
    if (norm !== undefined) {
      Object.defineProperty(out, key, {
        value: norm,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
  }
  return out
}

/**
 * Compute a deterministic canonical sorted-key JSON SHA-256 hex digest for MCP
 * capability tool arguments after stripping synthetic summary & prototype keys.
 */
export function computeCapabilityArgsDigest(
  args: Readonly<Record<string, unknown>>,
): string {
  const stripped = stripMcpSyntheticInputKeys(args) ?? {}
  const canonical = canonicalizeDigestValue(stripped, 0)
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > MAX_JSON_SANITIZE_DEPTH) {
    throw new Error('JSON payload nesting depth exceeded')
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, depth + 1))
  }
  if (isPlainObject(value)) {
    return sanitizeCapabilityJsonObject(value, depth + 1)
  }
  return value
}

/**
 * Recursively copy a plain JSON object while stripping prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`) at every nesting level.
 */
export function sanitizeCapabilityJsonObject(
  input: Readonly<Record<string, unknown>>,
  depth = 0,
): Record<string, unknown> {
  if (depth > MAX_JSON_SANITIZE_DEPTH) {
    throw new Error('JSON payload nesting depth exceeded')
  }
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(input)) {
    if (UNSAFE_JSON_KEYS.has(key)) continue
    const sanitized = sanitizeJsonValue(input[key], depth + 1)
    Object.defineProperty(out, key, {
      value: sanitized,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }
  return out
}

/**
 * Return true strictly for local loopback TCP peer addresses
 * (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`).
 */
export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (typeof remoteAddress !== 'string') return false
  const normalized = remoteAddress.trim().toLowerCase()
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  )
}

/**
 * Validate whether `origin` is a plain HTTP loopback origin with an explicit port
 * (`http://127.0.0.1:<port>`, `http://[::1]:<port>`, or `http://localhost:<port>`).
 * Returns the normalized origin string, or `undefined` if unsuitable.
 */
export function isHttpLoopbackOrigin(origin: string | undefined): string | undefined {
  if (typeof origin !== 'string') return undefined
  const trimmed = origin.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:') return undefined
    if (parsed.username || parsed.password) return undefined
    if (!parsed.port) return undefined
    const portNum = Number.parseInt(parsed.port, 10)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return undefined
    const host = parsed.hostname.toLowerCase()
    if (host !== '127.0.0.1' && host !== '[::1]' && host !== '::1' && host !== 'localhost') {
      return undefined
    }
    return parsed.origin
  } catch {
    return undefined
  }
}

function hasForwardedProxyHeaders(
  headers: IncomingMessage['headers'] | undefined,
): boolean {
  if (!headers) return false
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase()
    if (
      (lower === 'x-forwarded-for' ||
        lower === 'forwarded' ||
        lower === 'x-real-ip') &&
      headers[key] !== undefined
    ) {
      return true
    }
  }
  return false
}

function isRelativeInsideRoot(rel: string): boolean {
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) return false
  return true
}

function hasNulByteInValue(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_SANITIZE_DEPTH) return false
  if (typeof value === 'string') return value.includes('\0')
  if (Array.isArray(value)) {
    return value.some((item) => hasNulByteInValue(item, depth + 1))
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes('\0') || hasNulByteInValue(v, depth + 1)) return true
    }
  }
  return false
}

function hasNulByteInCapabilityArgs(args: Readonly<Record<string, unknown>>): boolean {
  return hasNulByteInValue(args, 0)
}

function matchCapabilityRoute(rawUrl: string | undefined): MatchedCapabilityRoute | undefined {
  const inputUrl = rawUrl ?? '/'
  if (/(?:^|[/?#])\.\.(?:$|[/?#])|%2e%2e|%2f/i.test(inputUrl)) {
    return undefined
  }
  let pathname: string
  try {
    pathname = new URL(inputUrl, 'http://127.0.0.1').pathname
  } catch {
    return undefined
  }
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  let subpath: string
  if (normalized === INTERNAL_CAPABILITIES_BASE_PATH) {
    subpath = ''
  } else if (normalized.startsWith(`${INTERNAL_CAPABILITIES_BASE_PATH}/`)) {
    subpath = normalized.slice(INTERNAL_CAPABILITIES_BASE_PATH.length)
  } else {
    subpath = normalized
  }

  if (subpath === '/terminal/call') {
    return { requiredAnyScopes: ['terminal.exec'], server: 'metis-terminal' }
  }
  if (subpath === '/search/call') {
    return { requiredAnyScopes: ['search.code'], server: 'metis-search' }
  }
  if (subpath === '/agents/call') {
    return { requiredAnyScopes: ['agents.delegate', 'agents.message'], server: 'metis-agents' }
  }
  if (subpath === '/config/call') {
    return { requiredAnyScopes: ['metis.config'], server: 'metis-config' }
  }
  if (subpath === '/work/call') {
    return {
      requiredAnyScopes: ['work.read', 'work.signal', 'work.mutate'],
      server: 'metis-work',
    }
  }
  if (subpath === '/skills/call') {
    return {
      requiredAnyScopes: ['skills.read', 'skills.exec'],
      server: 'metis-skills',
    }
  }
  return undefined
}

function requiredScopeForSkillsTool(tool: string): InternalCapabilityScope | undefined {
  const normalized = tool.trim().toLowerCase()
  if (normalized === 'skill_load') return 'skills.read'
  if (normalized === 'skill_run') return 'skills.exec'
  return undefined
}

function requiredScopeForWorkTool(tool: string): InternalCapabilityScope | undefined {
  const normalized = tool.trim().toLowerCase()
  if (normalized === 'work_query' || normalized === 'work_recall') return 'work.read'
  if (normalized === 'work_signal') return 'work.signal'
  if (normalized === 'work_mutate') return 'work.mutate'
  return undefined
}

function sendJsonResponse(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(body))
}

function readHeaderString(
  value: string | string[] | undefined,
): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

async function readBoundedJsonBody(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string }
> {
  const rawLength = readHeaderString(req.headers?.['content-length'])
  if (rawLength !== undefined) {
    const declared = Number.parseInt(rawLength, 10)
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      return { ok: false, status: 413, error: 'Payload too large' }
    }
  }

  const chunks: Buffer[] = []
  let totalBytes = 0
  if (typeof (req as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function') {
    for await (const rawChunk of req) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      totalBytes += buf.byteLength
      if (totalBytes > maxBodyBytes) {
        return { ok: false, status: 413, error: 'Payload too large' }
      }
      chunks.push(buf)
    }
  }

  if (totalBytes === 0) {
    return { ok: false, status: 400, error: 'Empty request body' }
  }

  const rawText = Buffer.concat(chunks, totalBytes).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body' }
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object' }
  }

  return { ok: true, body: parsed }
}

/**
 * Resolve the runnable entrypoint for the standalone stdio MCP shim.
 * Prefers a compiled sibling `.js` file (when running from `dist/`), and falls
 * back to the sibling `.ts` file for Node 24 native strip-types environments.
 */
export function resolveCapabilityMcpShimEntrypoint(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url))
  const jsPath = join(currentDir, 'metis-capability-mcp-shim.js')
  if (existsSync(jsPath)) {
    return jsPath
  }
  const tsPath = join(currentDir, 'metis-capability-mcp-shim.ts')
  if (existsSync(tsPath)) {
    return tsPath
  }
  return jsPath
}

/**
 * Build a stdio MCP server launch config for `metis-terminal` or `metis-search`.
 * Security invariant: the capability Bearer token is placed exclusively in `env`
 * (`METIS_CAPABILITY_TOKEN`) and NEVER in `args`.
 */
export function buildCapabilityMcpServerConfig(
  input: BuildCapabilityMcpServerConfigInput,
): CapabilityMcpServerConfig {
  const baseUrl = input.baseUrl.trim()
  const token = input.token.trim()
  if (!baseUrl || baseUrl.includes('\0')) {
    throw new Error('Invalid capability bridge baseUrl')
  }
  if (!token || token.includes('\0')) {
    throw new Error('Invalid capability bridge token')
  }
  const shimPath = input.shimPath ?? resolveCapabilityMcpShimEntrypoint()
  const env: Record<string, string> = {}
  if (input.extraEnv) {
    for (const [key, value] of Object.entries(input.extraEnv)) {
      if (
        !key ||
        key.includes('\0') ||
        typeof value !== 'string' ||
        value.includes('\0')
      ) {
        continue
      }
      env[key] = value
    }
  }
  env.METIS_CAPABILITY_URL = baseUrl
  env.METIS_CAPABILITY_TOKEN = token
  return {
    name: input.server,
    command: input.nodePath ?? process.execPath,
    args: [shimPath, '--server', input.server],
    env,
  }
}

/**
 * Memory-only loopback capability bridge authorizing ephemeral per-session
 * stdio MCP shims (`metis-terminal` and `metis-search`) against host-side
 * capability handlers and policy checks.
 */
export class InternalCapabilityBridge {
  private terminalHandler: InternalTerminalCapabilityHandler | undefined
  private searchHandler: InternalSearchCapabilityHandler | undefined
  private agentsHandler: InternalAgentsCapabilityHandler | undefined
  private configHandler: InternalConfigCapabilityHandler | undefined
  private workHandler: InternalWorkCapabilityHandler | undefined
  private skillsHandler: InternalSkillsCapabilityHandler | undefined
  private authorizeToolCall: CapabilityAuthorizer | undefined
  private readonly maxBodyBytes: number
  private readonly now: () => number
  private readonly randomBytes: (size: number) => Buffer

  private readonly tokensByDigest = new Map<string, StoredTokenEntry>()
  private readonly digestsBySession = new Map<string, Set<string>>()
  private readonly approvalTicketsBySession = new Map<string, StoredApprovalTicket[]>()

  private fallbackServer: Server | undefined
  private fallbackBaseUrl: string | undefined
  private fallbackStartPromise: Promise<string> | undefined
  private disposed = false

  constructor(options: InternalCapabilityBridgeOptions = {}) {
    this.terminalHandler = options.terminalHandler
    this.searchHandler = options.searchHandler
    this.agentsHandler = options.agentsHandler
    this.configHandler = options.configHandler
    this.workHandler = options.workHandler
    this.skillsHandler = options.skillsHandler
    this.authorizeToolCall = options.authorizeToolCall
    this.maxBodyBytes =
      typeof options.maxBodyBytes === 'number' &&
      Number.isFinite(options.maxBodyBytes) &&
      options.maxBodyBytes > 0
        ? Math.floor(options.maxBodyBytes)
        : DEFAULT_INTERNAL_CAPABILITY_MAX_BODY_BYTES
    this.now = options.now ?? Date.now
    this.randomBytes = options.randomBytes ?? nodeRandomBytes
  }

  setTerminalHandler(handler: InternalTerminalCapabilityHandler | undefined): void {
    this.terminalHandler = handler
  }

  setSearchHandler(handler: InternalSearchCapabilityHandler | undefined): void {
    this.searchHandler = handler
  }

  setAgentsHandler(handler: InternalAgentsCapabilityHandler | undefined): void {
    this.agentsHandler = handler
  }

  setConfigHandler(handler: InternalConfigCapabilityHandler | undefined): void {
    this.configHandler = handler
  }

  setWorkHandler(handler: InternalWorkCapabilityHandler | undefined): void {
    this.workHandler = handler
  }

  setSkillsHandler(handler: InternalSkillsCapabilityHandler | undefined): void {
    this.skillsHandler = handler
  }

  setAuthorizeToolCall(authorizer: CapabilityAuthorizer | undefined): void {
    this.authorizeToolCall = authorizer
  }

  get activeTokenCount(): number {
    return this.tokensByDigest.size
  }

  issueToken(input: IssueCapabilityTokenInput): IssuedCapabilityToken {
    if (this.disposed) {
      throw new Error('InternalCapabilityBridge has been disposed')
    }
    const sessionId = input.sessionId.trim()
    const driverId = input.driverId.trim()
    const cwd = input.cwd.trim()
    if (!sessionId) throw new Error('sessionId is required')
    if (!driverId) throw new Error('driverId is required')
    if (!cwd) throw new Error('cwd is required')

    const scopes = new Set<InternalCapabilityScope>()
    for (const scope of input.allowedCapabilities) {
      if (!VALID_SCOPES.has(scope)) {
        throw new Error(`Unsupported capability scope: ${String(scope)}`)
      }
      scopes.add(scope)
    }

    const token = this.randomBytes(32).toString('base64url')
    const tokenId = `cap_${this.randomBytes(8).toString('hex')}`
    const digest = sha256Digest(token)
    const digestHex = digest.toString('hex')

    const binding: CapabilityTokenBinding = {
      tokenId,
      sessionId,
      driverId,
      cwd,
      allowedCapabilities: scopes,
      issuedAt: this.now(),
    }

    this.tokensByDigest.set(digestHex, { digest, binding })
    let sessionSet = this.digestsBySession.get(sessionId)
    if (!sessionSet) {
      sessionSet = new Set<string>()
      this.digestsBySession.set(sessionId, sessionSet)
    }
    sessionSet.add(digestHex)

    return { token, binding }
  }

  revokeToken(token: string): boolean {
    if (typeof token !== 'string' || token.length === 0) return false
    const digestHex = sha256Digest(token).toString('hex')
    const existing = this.tokensByDigest.get(digestHex)
    if (!existing) return false
    this.tokensByDigest.delete(digestHex)
    const sessionSet = this.digestsBySession.get(existing.binding.sessionId)
    if (sessionSet) {
      sessionSet.delete(digestHex)
      if (sessionSet.size === 0) {
        this.digestsBySession.delete(existing.binding.sessionId)
      }
    }
    return true
  }

  revokeSessionTokens(sessionId: string): number {
    const trimmed = sessionId.trim()
    if (!trimmed) return 0
    const sessionSet = this.digestsBySession.get(trimmed)
    if (!sessionSet) return 0
    let removed = 0
    for (const digestHex of sessionSet) {
      if (this.tokensByDigest.delete(digestHex)) {
        removed += 1
      }
    }
    this.digestsBySession.delete(trimmed)
    this.approvalTicketsBySession.delete(trimmed)
    return removed
  }

  private pruneSessionTickets(sessionId: string, nowMs: number): StoredApprovalTicket[] {
    const existing = this.approvalTicketsBySession.get(sessionId)
    if (!existing || existing.length === 0) {
      this.approvalTicketsBySession.delete(sessionId)
      return []
    }
    const active = existing.filter((entry) => entry.expiresAt > nowMs)
    if (active.length === 0) {
      this.approvalTicketsBySession.delete(sessionId)
      return []
    }
    if (active.length !== existing.length) {
      this.approvalTicketsBySession.set(sessionId, active)
    }
    return active
  }

  /**
   * Clear all unused approval tickets for a session (called whenever session
   * role, permission mode, or session grants mutate).
   */
  clearApprovalTickets(sessionId: string): void {
    const trimmed = sessionId.trim()
    if (!trimmed) return
    this.approvalTicketsBySession.delete(trimmed)
  }

  /**
   * Clear all unused approval tickets across every session (called when global
   * permission baseline or role specs are mutated).
   */
  clearAllApprovalTickets(): void {
    this.approvalTicketsBySession.clear()
  }

  /**
   * Mint a bounded, short-lived, single-use ACP approval ticket for a verified
   * `metis-terminal` or `metis-search` call. Requires both a concrete canonical
   * `argsDigest` and an explicit `approvedLevel` (`'ask' | 'ask_strict'`).
   */
  recordApprovalTicket(input: RecordApprovalTicketInput): void {
    const sessionId = input.sessionId.trim()
    const tool = input.tool.trim().toLowerCase()
    const argsDigest = typeof input.argsDigest === 'string' ? input.argsDigest.trim() : ''
    if (!sessionId || !tool || !argsDigest) return
    if (input.approvedLevel !== 'ask' && input.approvedLevel !== 'ask_strict') return
    const nowMs = this.now()
    const ttlMs =
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? Math.floor(input.ttlMs)
        : DEFAULT_APPROVAL_TICKET_TTL_MS
    const list = this.pruneSessionTickets(sessionId, nowMs)
    list.push({
      server: input.server,
      tool,
      argsDigest,
      approvedLevel: input.approvedLevel,
      expiresAt: nowMs + ttlMs,
    })
    if (list.length > MAX_APPROVAL_TICKETS_PER_SESSION) {
      list.splice(0, list.length - MAX_APPROVAL_TICKETS_PER_SESSION)
    }
    this.approvalTicketsBySession.set(sessionId, list)
  }

  /**
   * Consume a single-use approval ticket matching `(sessionId, server, tool, argsDigest)`
   * and satisfying `requiredLevel`:
   * - `requiredLevel === 'ask_strict'` ONLY matches tickets with `approvedLevel === 'ask_strict'`.
   * - `requiredLevel === 'ask'` matches tickets with `approvedLevel === 'ask'` or `'ask_strict'`.
   */
  consumeApprovalTicket(input: ConsumeApprovalTicketInput): boolean {
    const sessionId = input.sessionId.trim()
    const tool = input.tool.trim().toLowerCase()
    const argsDigest = typeof input.argsDigest === 'string' ? input.argsDigest.trim() : ''
    if (!sessionId || !tool || !argsDigest) return false
    if (input.requiredLevel !== 'ask' && input.requiredLevel !== 'ask_strict') return false
    const nowMs = this.now()
    const list = this.pruneSessionTickets(sessionId, nowMs)
    if (list.length === 0) return false

    let matchIdx = -1
    if (input.requiredLevel === 'ask_strict') {
      matchIdx = list.findIndex(
        (entry) =>
          entry.server === input.server &&
          entry.tool === tool &&
          entry.argsDigest === argsDigest &&
          entry.approvedLevel === 'ask_strict',
      )
    } else {
      matchIdx = list.findIndex(
        (entry) =>
          entry.server === input.server &&
          entry.tool === tool &&
          entry.argsDigest === argsDigest &&
          entry.approvedLevel === 'ask',
      )
      if (matchIdx === -1) {
        matchIdx = list.findIndex(
          (entry) =>
            entry.server === input.server &&
            entry.tool === tool &&
            entry.argsDigest === argsDigest &&
            entry.approvedLevel === 'ask_strict',
        )
      }
    }
    if (matchIdx === -1) return false

    list.splice(matchIdx, 1)
    if (list.length === 0) {
      this.approvalTicketsBySession.delete(sessionId)
    } else {
      this.approvalTicketsBySession.set(sessionId, list)
    }
    return true
  }

  authenticate(
    authHeader: string | undefined,
    requiredScope: InternalCapabilityScope | readonly InternalCapabilityScope[],
  ): CapabilityAuthResult {
    if (typeof authHeader !== 'string') {
      return { ok: false, status: 401, error: 'Missing Authorization header' }
    }
    const match = BEARER_HEADER_RE.exec(authHeader.trim())
    if (!match?.[1]) {
      return { ok: false, status: 401, error: 'Malformed Authorization header' }
    }

    const presentedDigest = sha256Digest(match[1])
    let matchedBinding: CapabilityTokenBinding | undefined

    if (this.tokensByDigest.size === 0) {
      timingSafeEqual(presentedDigest, ZERO_SHA256_DIGEST)
    } else {
      for (const entry of this.tokensByDigest.values()) {
        if (
          entry.digest.byteLength === presentedDigest.byteLength &&
          timingSafeEqual(entry.digest, presentedDigest)
        ) {
          matchedBinding = entry.binding
        }
      }
    }

    if (!matchedBinding) {
      return { ok: false, status: 401, error: 'Invalid or revoked capability token' }
    }
    const requiredList = Array.isArray(requiredScope) ? requiredScope : [requiredScope]
    const hasScope = requiredList.some((scope) => matchedBinding.allowedCapabilities.has(scope))
    if (!hasScope) {
      const desc =
        requiredList.length === 1
          ? `'${requiredList[0]}'`
          : `(${requiredList.map((s) => `'${s}'`).join(' or ')})`
      return {
        ok: false,
        status: 403,
        error: `Capability token lacks required scope ${desc}`,
      }
    }
    return { ok: true, binding: matchedBinding }
  }

  async handleNodeRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      sendJsonResponse(res, 403, {
        ok: false,
        error: 'Forbidden: loopback access only',
      })
      return
    }

    if (hasForwardedProxyHeaders(req.headers)) {
      sendJsonResponse(res, 403, {
        ok: false,
        error: 'Forbidden: proxied or forwarded requests are not allowed',
      })
      return
    }

    const method = (req.method ?? '').toUpperCase()
    if (method !== 'POST') {
      sendJsonResponse(
        res,
        405,
        { ok: false, error: 'Method not allowed' },
        { allow: 'POST' },
      )
      return
    }

    const route = matchCapabilityRoute(req.url)
    if (!route) {
      sendJsonResponse(res, 404, { ok: false, error: 'Not found' })
      return
    }

    const authHeader = readHeaderString(req.headers?.authorization)
    const auth = this.authenticate(authHeader, route.requiredAnyScopes)
    if (!auth.ok) {
      sendJsonResponse(res, auth.status, { ok: false, error: auth.error })
      return
    }

    const parsedBody = await readBoundedJsonBody(req, this.maxBodyBytes)
    if (!parsedBody.ok) {
      sendJsonResponse(
        res,
        parsedBody.status,
        { ok: false, error: parsedBody.error },
        parsedBody.status === 413 ? { connection: 'close' } : undefined,
      )
      return
    }

    const rawBody = parsedBody.body
    if (typeof rawBody.tool !== 'string' || rawBody.tool.trim().length === 0) {
      sendJsonResponse(res, 400, {
        ok: false,
        error: 'Field "tool" must be a non-empty string',
      })
      return
    }
    const tool = rawBody.tool.trim()

    if (route.server === 'metis-work') {
      const requiredWorkScope = requiredScopeForWorkTool(tool)
      if (!requiredWorkScope) {
        sendJsonResponse(res, 400, {
          ok: false,
          isError: true,
          error: `Unknown metis-work tool: ${tool}`,
        })
        return
      }
      if (!auth.binding.allowedCapabilities.has(requiredWorkScope)) {
        sendJsonResponse(res, 403, {
          ok: false,
          isError: true,
          error: `Capability token lacks required scope '${requiredWorkScope}' for tool '${tool}'`,
        })
        return
      }
    }

    if (route.server === 'metis-skills') {
      const requiredSkillScope = requiredScopeForSkillsTool(tool)
      if (!requiredSkillScope) {
        sendJsonResponse(res, 400, {
          ok: false,
          isError: true,
          error: `Unknown metis-skills tool: ${tool}`,
        })
        return
      }
      if (!auth.binding.allowedCapabilities.has(requiredSkillScope)) {
        sendJsonResponse(res, 403, {
          ok: false,
          isError: true,
          error: `Capability token lacks required scope '${requiredSkillScope}' for tool '${tool}'`,
        })
        return
      }
    }

    const rawArgs = rawBody.arguments === undefined ? {} : rawBody.arguments
    if (!isPlainObject(rawArgs)) {
      sendJsonResponse(res, 400, {
        ok: false,
        error: 'Field "arguments" must be a plain JSON object',
      })
      return
    }

    if (rawBody.meta !== undefined && !isPlainObject(rawBody.meta)) {
      sendJsonResponse(res, 400, {
        ok: false,
        error: 'Field "meta" must be a plain JSON object when provided',
      })
      return
    }

    let sanitizedArgs: Record<string, unknown>
    let sanitizedMeta: Record<string, unknown> | undefined
    try {
      sanitizedArgs = sanitizeCapabilityJsonObject(rawArgs)
      sanitizedMeta =
        rawBody.meta !== undefined
          ? sanitizeCapabilityJsonObject(rawBody.meta)
          : undefined
    } catch (error) {
      sendJsonResponse(res, 400, {
        ok: false,
        error: error instanceof Error ? error.message : 'Invalid request payload',
      })
      return
    }

    if (this.authorizeToolCall) {
      try {
        const decision = await this.authorizeToolCall({
          binding: auth.binding,
          server: route.server,
          tool,
          arguments: sanitizedArgs,
          ...(sanitizedMeta !== undefined ? { meta: sanitizedMeta } : {}),
        })
        if (!decision.allowed) {
          sendJsonResponse(res, 403, {
            ok: false,
            isError: true,
            error: decision.reason ?? 'Permission denied by Metis policy',
          })
          return
        }
      } catch (error) {
        sendJsonResponse(res, 403, {
          ok: false,
          isError: true,
          error:
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : 'Permission denied by Metis policy',
        })
        return
      }
    }

    const handler =
      route.server === 'metis-terminal'
        ? this.terminalHandler
        : route.server === 'metis-search'
          ? this.searchHandler
          : route.server === 'metis-agents'
            ? this.agentsHandler
            : route.server === 'metis-config'
              ? this.configHandler
              : route.server === 'metis-skills'
                ? this.skillsHandler
                : this.workHandler
    if (!handler) {
      sendJsonResponse(res, 503, {
        ok: false,
        isError: true,
        error: `Internal capability handler '${route.server}' is not configured`,
      })
      return
    }

    try {
      // Security invariant: sessionId and cwd ALWAYS come from the verified token binding,
      // never from untrusted request body fields.
      const out = await handler.callTool({
        sessionId: auth.binding.sessionId,
        cwd: auth.binding.cwd,
        tool,
        arguments: sanitizedArgs,
        ...(sanitizedMeta !== undefined ? { meta: sanitizedMeta } : {}),
      })
      sendJsonResponse(res, 200, {
        ok: true,
        result: out.result,
        isError: Boolean(out.isError),
      })
    } catch (error) {
      sendJsonResponse(res, 500, {
        ok: false,
        isError: true,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async ensureLoopbackBaseUrl(preferredOrigin?: string): Promise<string> {
    if (this.disposed) {
      throw new Error('InternalCapabilityBridge has been disposed')
    }
    const usableOrigin = isHttpLoopbackOrigin(preferredOrigin)
    if (usableOrigin) {
      return `${usableOrigin}${INTERNAL_CAPABILITIES_BASE_PATH}`
    }

    if (this.fallbackBaseUrl) {
      return this.fallbackBaseUrl
    }
    if (this.fallbackStartPromise) {
      return this.fallbackStartPromise
    }

    this.fallbackStartPromise = new Promise<string>((resolvePromise, rejectPromise) => {
      const server = createServer((req, res) => {
        void this.handleNodeRequest(req, res)
      })
      const onError = (err: Error): void => {
        this.fallbackStartPromise = undefined
        rejectPromise(err)
      }
      server.once('error', onError)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError)
        const addr = server.address() as AddressInfo | null
        if (!addr || typeof addr === 'string') {
          server.close()
          this.fallbackStartPromise = undefined
          rejectPromise(new Error('Failed to resolve fallback loopback port'))
          return
        }
        if (this.disposed) {
          server.closeAllConnections?.()
          server.close()
          this.fallbackStartPromise = undefined
          rejectPromise(new Error('InternalCapabilityBridge was disposed during startup'))
          return
        }
        this.fallbackServer = server
        this.fallbackBaseUrl = `http://127.0.0.1:${addr.port}${INTERNAL_CAPABILITIES_BASE_PATH}`
        resolvePromise(this.fallbackBaseUrl)
      })
    })

    return this.fallbackStartPromise
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.tokensByDigest.clear()
    this.digestsBySession.clear()
    this.approvalTicketsBySession.clear()

    if (this.fallbackStartPromise) {
      try {
        await this.fallbackStartPromise
      } catch {
        // Ignore startup errors during disposal.
      }
    }

    const server = this.fallbackServer
    this.fallbackServer = undefined
    this.fallbackBaseUrl = undefined
    this.fallbackStartPromise = undefined

    if (server) {
      await new Promise<void>((resolvePromise) => {
        server.closeAllConnections?.()
        server.close(() => resolvePromise())
      })
    }
  }
}

function readOptionalStringArg(
  args: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return undefined
}

function readOptionalNumberArg(
  args: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value
    }
  }
  return undefined
}

function readOptionalBooleanArg(
  args: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'boolean') {
      return value
    }
  }
  return undefined
}

/**
 * Adapt `MetisTerminalService` to `InternalTerminalCapabilityHandler` for the
 * loopback `metis-terminal` MCP bridge.
 */
export function createInternalTerminalCapabilityHandler(
  service: MetisTerminalService,
  options: CreateInternalTerminalCapabilityHandlerOptions = {},
): InternalTerminalCapabilityHandler {
  const effectiveHomeDir = options.homeDir ?? homedir()
  return {
    async callTool(input) {
      const tool = input.tool.trim().toLowerCase()
      const args = stripMcpSyntheticInputKeys(input.arguments) ?? {}
      try {
        switch (tool) {
          case 'run_command': {
            if (
              input.cwd.includes('\0') ||
              (typeof args.command === 'string' && args.command.includes('\0')) ||
              (typeof args.cwd === 'string' && args.cwd.includes('\0'))
            ) {
              return {
                result: { error: 'Invalid NUL byte in arguments', code: 'INVALID_INPUT' },
                isError: true,
              }
            }
            const command = readOptionalStringArg(args, ['command'])
            if (!command) {
              return {
                result: { error: 'Field "command" must be a non-empty string', code: 'INVALID_INPUT' },
                isError: true,
              }
            }
            const expandedWorkspaceCwd = expandHostCwd(input.cwd, effectiveHomeDir)
            const canonicalWorkspaceCwd = resolveCanonicalPath(expandedWorkspaceCwd)
            if (!canonicalWorkspaceCwd) {
              return {
                result: { error: 'Failed to resolve workspace root path', code: 'INVALID_INPUT' },
                isError: true,
              }
            }
            const rawCwd = readOptionalStringArg(args, ['cwd'])
            let resolvedCwd = canonicalWorkspaceCwd
            if (rawCwd) {
              const expandedTarget = expandHostCwd(rawCwd, effectiveHomeDir)
              const candidateTarget = isAbsolute(expandedTarget)
                ? resolve(expandedTarget)
                : resolve(canonicalWorkspaceCwd, expandedTarget)
              const canonicalTarget = resolveCanonicalPath(candidateTarget)
              if (!canonicalTarget) {
                return {
                  result: { error: 'Failed to resolve target working directory', code: 'INVALID_INPUT' },
                  isError: true,
                }
              }
              const rel = relative(canonicalWorkspaceCwd, canonicalTarget)
              const inWorkspace = isRelativeInsideRoot(rel)
              if (!inWorkspace && options.allowOutsideWorkspace?.(input.sessionId) !== true) {
                return {
                  result: {
                    error: 'Working directory escapes workspace root',
                    code: 'PERMISSION_DENIED',
                  },
                  isError: true,
                }
              }
              resolvedCwd = canonicalTarget
            }
            const timeoutMs = readOptionalNumberArg(args, ['timeout_ms', 'timeoutMs'])
            const waitMs = readOptionalNumberArg(args, ['wait_ms', 'waitMs'])
            const background = readOptionalBooleanArg(args, ['background'])
            const result = await service.runCommand({
              sessionId: input.sessionId,
              command,
              cwd: resolvedCwd,
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              ...(waitMs !== undefined ? { waitMs } : {}),
              ...(background !== undefined ? { background } : {}),
            })
            return { result, isError: false }
          }

          case 'task_output': {
            const taskId = readOptionalStringArg(args, ['task_id', 'taskId'])
            if (!taskId) {
              return {
                result: { error: 'Field "task_id" must be a non-empty string', code: 'INVALID_INPUT' },
                isError: true,
              }
            }
            const offset = readOptionalNumberArg(args, ['offset'])
            const limitBytes = readOptionalNumberArg(args, ['limit_bytes', 'limitBytes'])
            const waitMs = readOptionalNumberArg(args, ['wait_ms', 'waitMs'])
            const tail = readOptionalBooleanArg(args, ['tail'])
            const result = await service.getTaskOutput({
              sessionId: input.sessionId,
              taskId,
              ...(offset !== undefined ? { offset } : {}),
              ...(limitBytes !== undefined ? { limitBytes } : {}),
              ...(waitMs !== undefined ? { waitMs } : {}),
              ...(tail !== undefined ? { tail } : {}),
            })
            return { result, isError: false }
          }

          case 'task_list': {
            const includeCompleted = readOptionalBooleanArg(args, [
              'include_completed',
              'includeCompleted',
            ])
            const result = await service.listTasks({
              sessionId: input.sessionId,
              ...(includeCompleted !== undefined ? { includeCompleted } : {}),
            })
            return { result, isError: false }
          }

          case 'task_control': {
            const taskId = readOptionalStringArg(args, ['task_id', 'taskId'])
            const action = readOptionalStringArg(args, ['action'])
            if (!taskId || (action !== 'kill' && action !== 'send_input')) {
              return {
                result: {
                  error: 'Fields "task_id" and "action" ("kill" | "send_input") are required',
                  code: 'INVALID_INPUT',
                },
                isError: true,
              }
            }
            const stdinInput = typeof args.input === 'string' ? args.input : undefined
            const result = await service.controlTask({
              sessionId: input.sessionId,
              taskId,
              action,
              ...(stdinInput !== undefined ? { input: stdinInput } : {}),
            })
            return { result, isError: false }
          }

          default:
            return {
              result: {
                error: `Unknown metis-terminal tool: ${input.tool}`,
                code: 'INVALID_INPUT',
              },
              isError: true,
            }
        }
      } catch (error) {
        if (error instanceof MetisTerminalServiceError) {
          return {
            result: { error: error.message, code: error.code },
            isError: true,
          }
        }
        throw error
      }
    },
  }
}

/**
 * Adapt `MetisSearchService` to `InternalSearchCapabilityHandler` for the
 * loopback `metis-search` MCP bridge.
 */
export function createInternalSearchCapabilityHandler(
  service: MetisSearchService,
): InternalSearchCapabilityHandler {
  return {
    async callTool(input) {
      const tool = input.tool.trim().toLowerCase()
      const args = stripMcpSyntheticInputKeys(input.arguments) ?? {}
      try {
        switch (tool) {
          case 'search_files': {
            if (
              input.cwd.includes('\0') ||
              (typeof args.path === 'string' && args.path.includes('\0')) ||
              (typeof args.pattern === 'string' && args.pattern.includes('\0'))
            ) {
              return {
                result: { error: 'Invalid NUL byte in arguments', code: 'INVALID_INPUT' },
                isError: true,
              }
            }
            const pattern = typeof args.pattern === 'string' ? args.pattern : undefined
            if (pattern === undefined) {
              return {
                result: { error: 'Field "pattern" must be a string', code: 'INVALID_INPUT' },
                isError: true,
              }
            }
            const subPath = readOptionalStringArg(args, ['path'])
            const maxResults = readOptionalNumberArg(args, ['max_results', 'maxResults'])
            const result = await service.searchFiles({
              cwd: input.cwd,
              pattern,
              ...(subPath !== undefined ? { path: subPath } : {}),
              ...(maxResults !== undefined ? { maxResults } : {}),
            })
            return { result, isError: false }
          }

          case 'search_content': {
            if (
              input.cwd.includes('\0') ||
              (typeof args.path === 'string' && args.path.includes('\0')) ||
              (typeof args.query === 'string' && args.query.includes('\0'))
            ) {
              return {
                result: { error: 'Invalid NUL byte in arguments', code: 'INVALID_INPUT' },
                isError: true,
              }
            }
            const query = typeof args.query === 'string' && args.query.length > 0
              ? args.query
              : undefined
            if (!query) {
              return {
                result: { error: 'Field "query" must be a non-empty string', code: 'INVALID_INPUT' },
                isError: true,
              }
            }
            const subPath = readOptionalStringArg(args, ['path'])
            const glob = readOptionalStringArg(args, ['glob'])
            const isRegex = readOptionalBooleanArg(args, ['is_regex', 'isRegex'])
            const caseSensitive = readOptionalBooleanArg(args, ['case_sensitive', 'caseSensitive'])
            const maxResults = readOptionalNumberArg(args, ['max_results', 'maxResults'])
            const result = await service.searchContent({
              cwd: input.cwd,
              query,
              ...(subPath !== undefined ? { path: subPath } : {}),
              ...(glob !== undefined ? { glob } : {}),
              ...(isRegex !== undefined ? { isRegex } : {}),
              ...(caseSensitive !== undefined ? { caseSensitive } : {}),
              ...(maxResults !== undefined ? { maxResults } : {}),
            })
            return { result, isError: false }
          }

          default:
            return {
              result: {
                error: `Unknown metis-search tool: ${input.tool}`,
                code: 'INVALID_INPUT',
              },
              isError: true,
            }
        }
      } catch (error) {
        if (error instanceof MetisSearchServiceError) {
          return {
            result: { error: error.message, code: error.code },
            isError: true,
          }
        }
        throw error
      }
    },
  }
}

/**
 * Adapt `MetisDelegationService` to `InternalAgentsCapabilityHandler` for the
 * loopback `metis-agents` MCP bridge.
 */
export function createInternalAgentsCapabilityHandler(
  service: MetisDelegationService,
): InternalAgentsCapabilityHandler {
  return {
    async callTool(input) {
      const tool = input.tool.trim().toLowerCase()
      const args = stripMcpSyntheticInputKeys(input.arguments) ?? {}
      if (
        tool !== 'agent_spawn' &&
        tool !== 'agent_send' &&
        tool !== 'agent_status' &&
        tool !== 'agent_cancel'
      ) {
        return {
          result: {
            error: `Unknown metis-agents tool: ${input.tool}`,
            code: 'INVALID_INPUT',
          },
          isError: true,
        }
      }
      return service.callTool(
        { sessionId: input.sessionId, cwd: input.cwd },
        tool,
        args,
      )
    },
  }
}

export interface MetisWorkToolCallerLike {
  callTool(
    ctx: { readonly sessionId: string; readonly cwd?: string },
    tool: 'work_query' | 'work_mutate' | 'work_recall' | 'work_signal',
    args: Record<string, unknown>,
  ): Promise<{ readonly result: unknown; readonly isError?: boolean }>
}

/**
 * Adapt `MetisWorkService` to `InternalWorkCapabilityHandler` for the
 * loopback `metis-work` MCP bridge.
 */
export function createInternalWorkCapabilityHandler(
  service: MetisWorkToolCallerLike,
): InternalWorkCapabilityHandler {
  return {
    async callTool(input) {
      const tool = input.tool.trim().toLowerCase()
      const args = stripMcpSyntheticInputKeys(input.arguments) ?? {}
      if (
        tool !== 'work_query' &&
        tool !== 'work_mutate' &&
        tool !== 'work_recall' &&
        tool !== 'work_signal'
      ) {
        return {
          result: {
            error: `Unknown metis-work tool: ${input.tool}`,
            code: 'INVALID_INPUT',
          },
          isError: true,
        }
      }
      return service.callTool(
        { sessionId: input.sessionId, cwd: input.cwd },
        tool,
        args,
      )
    },
  }
}

/**
 * Adapt `MetisConfigService` to `InternalConfigCapabilityHandler` for the
 * loopback `metis-config` MCP bridge.
 */
export function createInternalConfigCapabilityHandler(
  service: MetisConfigService,
): InternalConfigCapabilityHandler {
  return {
    async callTool(input) {
      const tool = input.tool.trim().toLowerCase()
      const args = stripMcpSyntheticInputKeys(input.arguments) ?? {}
      if (tool !== 'config_read' && tool !== 'config_propose') {
        return {
          result: {
            error: `Unknown metis-config tool: ${input.tool}`,
            code: 'INVALID_INPUT',
          },
          isError: true,
        }
      }
      return service.callTool(
        { sessionId: input.sessionId, cwd: input.cwd },
        tool,
        args,
      )
    },
  }
}

export interface CreateInternalSkillsCapabilityHandlerOptions {
  readonly registry: MetisSkillRegistry
  readonly terminalService?: MetisTerminalService
  readonly getSessionRoleContext?: (sessionId: string) => {
    readonly roleId?: string
    readonly roleArchetype?: MetisRoleArchetype | string
    readonly origin?: HostSessionOrigin
    readonly hasTerminalExec?: boolean
  }
}

/**
 * Adapt `MetisSkillRegistry` + `MetisTerminalService` to `InternalSkillsCapabilityHandler`
 * for the loopback `metis-skills` MCP bridge (`skill_load` and `skill_run`).
 */
export function createInternalSkillsCapabilityHandler(
  options: CreateInternalSkillsCapabilityHandlerOptions,
): InternalSkillsCapabilityHandler {
  return {
    async callTool(input) {
      const tool = input.tool.trim().toLowerCase()
      const args = stripMcpSyntheticInputKeys(input.arguments) ?? {}
      const sessionCtx = options.getSessionRoleContext?.(input.sessionId)

      try {
        if (tool === 'skill_load') {
          const name = readOptionalStringArg(args, ['name', 'skill', 'skill_name'])
          if (!name) {
            return {
              result: { error: 'Field "name" is required for skill_load', code: 'INVALID_INPUT' },
              isError: true,
            }
          }
          const resourcePath = readOptionalStringArg(args, ['resource_path', 'resourcePath', 'path'])
          const offset = readOptionalNumberArg(args, ['offset'])
          const limitBytes = readOptionalNumberArg(args, ['limit_bytes', 'limitBytes'])
          const inlineCommandExecutor = options.terminalService
            ? async (
                command: string,
                execOpts: { readonly cwd?: string; readonly timeoutMs: number; readonly maxOutputBytes: number },
              ) => {
                const res = await options.terminalService!.runCommand({
                  sessionId: input.sessionId,
                  command,
                  cwd: execOpts.cwd || input.cwd,
                  background: false,
                  waitMs: execOpts.timeoutMs,
                  timeoutMs: execOpts.timeoutMs,
                })
                return {
                  stdout: res.output.slice(0, execOpts.maxOutputBytes),
                  exitCode: res.exitCode ?? undefined,
                }
              }
            : undefined

          const loaded = await options.registry.loadSkill({
            name,
            ...(resourcePath ? { resourcePath } : {}),
            ...(offset !== undefined ? { offset } : {}),
            ...(limitBytes !== undefined ? { limitBytes } : {}),
            cwd: input.cwd,
            origin: sessionCtx?.origin,
            roleId: sessionCtx?.roleId,
            roleArchetype: sessionCtx?.roleArchetype,
            ...(inlineCommandExecutor ? { inlineCommandExecutor } : {}),
          })

          return {
            result: {
              ok: true,
              action: loaded.action,
              name: loaded.skill.name,
              scope: loaded.skill.scope,
              trustStatus: loaded.skill.trustStatus,
              ...(loaded.skill.path ? { path: loaded.skill.path } : {}),
              description: loaded.skill.description,
              ...(loaded.resourcePath ? { resourcePath: loaded.resourcePath } : {}),
              resources: loaded.skill.resources.map((r) => r.relativePath),
              inlineCommandsExecuted: loaded.inlineCommandsExecuted,
              truncated: loaded.truncated,
              content: loaded.content,
            },
          }
        }

        if (tool === 'skill_run') {
          if (!options.terminalService) {
            return {
              result: { error: 'Terminal service unavailable for skill_run', code: 'TERMINAL_UNAVAILABLE' },
              isError: true,
            }
          }
          const name = readOptionalStringArg(args, ['name', 'skill', 'skill_name'])
          const script = readOptionalStringArg(args, ['script', 'script_path'])
          if (!name || !script) {
            return {
              result: {
                error: 'Fields "name" and "script" are required for skill_run',
                code: 'INVALID_INPUT',
              },
              isError: true,
            }
          }
          const rawScriptArgs = Array.isArray(args.args)
            ? args.args.map((item) => String(item))
            : []
          const requestedCwd = readOptionalStringArg(args, ['cwd'])
          const sessionCwd = input.cwd?.trim() || undefined
          let execCwd = sessionCwd
          if (requestedCwd) {
            if (requestedCwd.includes('\0')) {
              return {
                result: { error: 'Invalid cwd containing NUL byte', code: 'INVALID_INPUT' },
                isError: true,
              }
            }
            const resolvedReq = resolve(sessionCwd ?? process.cwd(), requestedCwd)
            if (sessionCwd) {
              const canonSession = resolveCanonicalPath(sessionCwd) ?? resolve(sessionCwd)
              const canonReq = resolveCanonicalPath(resolvedReq) ?? resolvedReq
              const rel = relative(canonSession, canonReq)
              if (rel.startsWith('..') || isAbsolute(rel)) {
                return {
                  result: {
                    error: 'skill_run cwd must stay within the session workspace',
                    code: 'SKILL_CWD_OUTSIDE_WORKSPACE',
                  },
                  isError: true,
                }
              }
              execCwd = canonReq
            } else {
              execCwd = resolvedReq
            }
          }
          const timeoutMs = readOptionalNumberArg(args, ['timeout_ms', 'timeoutMs'])

          const runOut = await executeSkillScript({
            registry: options.registry,
            terminalService: options.terminalService,
            sessionId: input.sessionId,
            name,
            script,
            args: rawScriptArgs,
            // Trust lookup ALWAYS uses authoritative session binding cwd, never caller-controlled args.cwd.
            cwd: sessionCwd,
            ...(execCwd ? { execCwd } : {}),
            ...(sessionCtx?.hasTerminalExec === false ? { requireTrusted: true } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            origin: sessionCtx?.origin,
            roleId: sessionCtx?.roleId,
            roleArchetype: sessionCtx?.roleArchetype,
          })

          return {
            result: runOut,
            isError: !runOut.ok,
          }
        }

        return {
          result: { error: `Unknown metis-skills tool: ${input.tool}`, code: 'INVALID_INPUT' },
          isError: true,
        }
      } catch (err) {
        const code = err instanceof MetisSkillRegistryError ? err.code : 'SKILL_TOOL_ERROR'
        return {
          result: {
            ok: false,
            code,
            error: err instanceof Error ? err.message : String(err),
          },
          isError: true,
        }
      }
    },
  }
}

function buildFallbackRoleForPermissionMode(mode: HostPermissionMode): MetisRoleSpec {
  const terminalDefault =
    mode === 'full-access' ? 'allow' : mode === 'plan' ? 'deny' : 'ask'
  return {
    schemaVersion: 1,
    id: `fallback-${mode}`,
    name: `Fallback (${mode})`,
    description: 'Fallback capability policy derived from legacy session permissionMode',
    capabilities: mode === 'plan' ? ['fs.read', 'search.code'] : ['fs.read', 'search.code', 'terminal.exec'],
    permissions: {
      sandbox: mode === 'full-access' ? 'unrestricted' : mode === 'plan' ? 'read-only' : 'workspace-write',
      defaults: {
        'search.code': 'allow',
        'terminal.exec': terminalDefault,
      },
    },
    prompt: '',
  }
}

/**
 * Create the fail-closed `authorizeToolCall` guard for `InternalCapabilityBridge`.
 *
 * Enforces:
 * 1. Session role policy + Global Permission Baseline + Session Grants evaluation.
 * 2. Unconditional rejection on `'deny'` (even if an engine bypassed ACP prompting).
 * 3. Single-use ACP approval ticket consumption on `'ask'` / `'ask_strict'` (fail-closed
 *    if no matching ticket was recorded via `session/request_permission`).
 */
export function createInternalCapabilityAuthorizer(
  options: CreateInternalCapabilityAuthorizerOptions,
): CapabilityAuthorizer {
  if (options.sessionPolicyRegistry) {
    const bridgeRef = new WeakRef(options.bridge)
    const unsubscribe = options.sessionPolicyRegistry.addPolicyChangeListener((sessionId) => {
      const bridge = bridgeRef.deref()
      if (!bridge) {
        unsubscribe()
        return
      }
      bridge.clearApprovalTickets(sessionId)
    })
  }

  return (request: CapabilityAuthorizationRequest): CapabilityAuthorizationResult => {
    if (request.binding.cwd.includes('\0') || hasNulByteInCapabilityArgs(request.arguments)) {
      return {
        allowed: false,
        reason: 'Invalid NUL byte in arguments',
      }
    }

    const evalReq = buildPermissionEvalRequestFromMcpCall({
      mcpServer: request.server,
      mcpTool: request.tool,
      args: request.arguments,
      cwd: request.binding.cwd,
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    })

    let evalResult = options.sessionPolicyRegistry?.evaluateSessionTool(
      request.binding.sessionId,
      evalReq,
    )

    if (!evalResult) {
      const mode = options.getSessionPermissionMode?.(request.binding.sessionId) ?? 'default'
      const globalBaseline: MetisGlobalPermissionBaseline =
        options.roleRegistry?.getGlobalBaseline() ?? DEFAULT_GLOBAL_PERMISSION_BASELINE
      const fallbackRole = buildFallbackRoleForPermissionMode(mode)
      evalResult = evaluateRolePermissionWithBuiltinSemantics({
        role: fallbackRole,
        request: evalReq,
        globalBaseline,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      })
      // Preserve legacy mode behavior for unknown tools on built-in servers: fail closed to ask/deny.
      if (evalResult.effectiveDecision === 'allow') {
        const access = classifyMcpToolAccess({
          mcpServer: request.server,
          mcpTool: request.tool,
        })
        const modeDecision = decideAcpPermission(mode, access === 'read' ? 'mcp_read' : 'mcp_write')
        if (modeDecision === 'deny') {
          return {
            allowed: false,
            reason: `Permission mode "${mode}" denies ${request.server}/${request.tool}`,
          }
        }
        if (modeDecision === 'ask') {
          evalResult = {
            effect: 'ask',
            effectiveDecision: 'ask',
            source: 'role_default',
            reason: `Permission mode "${mode}" requires approval for ${request.server}/${request.tool}`,
          }
        }
      }
    }

    if (evalResult.effectiveDecision === 'allow') {
      return { allowed: true }
    }

    if (evalResult.effectiveDecision === 'deny') {
      return {
        allowed: false,
        reason: evalResult.reason ?? 'Permission denied by Metis policy',
      }
    }

    // Decision is 'ask' or 'ask_strict': require a verified single-use ACP approval ticket
    // matching both exact canonical argsDigest AND required approval level.
    const requiredLevel: ApprovalTicketLevel =
      evalResult.effectiveDecision === 'ask_strict' ? 'ask_strict' : 'ask'
    const argsDigest = computeCapabilityArgsDigest(request.arguments)
    const consumed = options.bridge.consumeApprovalTicket({
      sessionId: request.binding.sessionId,
      server: request.server,
      tool: request.tool,
      argsDigest,
      requiredLevel,
    })
    if (consumed) {
      return { allowed: true }
    }
    return {
      allowed: false,
      reason:
        requiredLevel === 'ask_strict'
          ? 'Tool call requires strict interactive permission approval'
          : 'Tool call requires interactive permission approval',
    }
  }
}
