import { MetisClientCore } from '@metis/client-core'
import type { MetisNodeHandle } from '@metis/dsh-adapter'
import type { DesktopConfig } from './config-store.js'
import type { DesktopNodeItem } from './coordinator.js'
import type { StreamEvent } from './ipc-contract.js'

export type NodeCookieExchanger = (
  node: DesktopNodeItem,
  config: DesktopConfig,
  reason: 'initial' | 'refresh',
) => Promise<string>

export interface DefaultCookieExchangeDeps {
  readonly getHubClient?: () => MetisClientCore | undefined
  readonly onHubClientRefreshed?: (client: MetisClientCore) => void
  readonly fetchImpl?: typeof fetch
}

/** Real DSH 0.2.2-rc.5 forwarded Host emit events (waterfalls & streams are wired separately). */
export const SUBSCRIBED_NODE_EVENTS: ReadonlyArray<readonly [raw: string, normalized: string]> = [
  ['api-session/added', 'session.added'],
  ['api-session/removed', 'session.removed'],
  ['api-session/status', 'session.status'],
  ['api-session/activity', 'session.activity'],
  ['api-session/error', 'session.error'],
  ['settings/document-updated', 'settings.updated'],
  ['llm/models-updated', 'models.updated'],
  ['llm/adapters-updated', 'models.updated'],
  ['permission-presets/catalog-changed', 'permissions.updated'],
  ['credentials/record-updated', 'credentials.updated'],
  ['credentials/reference-updated', 'credentials.updated'],
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractErrorText(value: unknown): string {
  if (typeof value === 'string') return value.trim() || 'Unknown session error'
  if (value instanceof Error) return value.message.trim() || value.name || 'Unknown session error'
  if (isRecord(value)) {
    for (const key of ['message', 'reason', 'detail'] as const) {
      const candidate = value[key]
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
    }
    const nested = value.error
    if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim()
    if (isRecord(nested) || nested instanceof Error) return extractErrorText(nested)
    try {
      const serialized = JSON.stringify(value)
      if (serialized && serialized !== '{}') return serialized
    } catch { /* fall through */ }
  }
  if (value === null || value === undefined) return 'Unknown session error'
  return String(value)
}

export function normalizeNodeEvent(
  nodeId: string,
  type: string,
  args: readonly unknown[],
  now: () => number,
): StreamEvent {
  const first = args[0]
  let sessionId: string | undefined
  if (typeof first === 'string' && type.startsWith('session.')) {
    sessionId = first
  } else if (isRecord(first) && typeof first.sessionId === 'string') {
    sessionId = first.sessionId
  }

  let payload: unknown
  if (type === 'session.error') {
    const raw = args.length >= 2 && typeof first === 'string' ? args[1] : first
    payload = { message: extractErrorText(raw), raw }
  } else if (type === 'session.status') {
    if (args.length >= 2 && typeof first === 'string') {
      const rawRunning = args[1]
      const running = isRecord(rawRunning) && typeof rawRunning.running === 'boolean'
        ? rawRunning.running
        : Boolean(rawRunning)
      payload = { sessionId: first, running }
    } else if (isRecord(first)) {
      payload = { ...(sessionId !== undefined ? { sessionId } : {}), running: Boolean(first.running) }
    } else {
      payload = { ...(sessionId !== undefined ? { sessionId } : {}), running: Boolean(first) }
    }
  } else {
    payload = args.length === 0 ? null : args.length === 1 ? first : args
  }

  return {
    type,
    nodeId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    timestamp: now(),
    payload,
  }
}

export function subscribeNodeEvents(
  nodeId: string,
  handle: MetisNodeHandle,
  emit: (event: StreamEvent) => void,
  now: () => number,
): Array<() => void> {
  const unsubs: Array<() => void> = []
  unsubs.push(handle.onStateChange((state) => {
    emit({ type: 'node.state', nodeId, timestamp: now(), payload: { state } })
  }))
  for (const [rawName, normalizedName] of SUBSCRIBED_NODE_EVENTS) {
    try {
      unsubs.push(handle.onEvent(rawName, (...args) => {
        emit(normalizeNodeEvent(nodeId, normalizedName, args, now))
      }))
    } catch {
      break
    }
  }
  return unsubs
}

async function exchangeLocalLaunchTokenCookie(
  authenticatedUrl: string,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  const parsed = new URL(authenticatedUrl)
  const token = parsed.searchParams.get('token')
  if (!token) return undefined
  const res = await fetchImpl(
    `${parsed.origin}/connect?token=${encodeURIComponent(token)}&interactions=answer`,
    { method: 'GET', redirect: 'manual' },
  )
  const setCookie = res.headers.get('set-cookie')
  return setCookie ? (setCookie.split(';', 1)[0]?.trim() || undefined) : undefined
}

export async function defaultExchangeNodeCookie(
  node: DesktopNodeItem,
  config: DesktopConfig,
  reason: 'initial' | 'refresh',
  deps: DefaultCookieExchangeDeps,
): Promise<string> {
  if (!node.baseUrl) throw new Error(`Node ${node.id} has no reachable baseUrl`)
  const creds = { deviceId: config.deviceId, privateKeyPem: config.privateKeyPem }
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch

  if (node.kind === 'hub') {
    if (!config.hubUrl) throw new Error(`Hub URL is not configured for node ${node.id}`)
    const existingHub = reason === 'initial' ? deps.getHubClient?.() : undefined
    const client = existingHub ?? new MetisClientCore({ hubUrl: config.hubUrl, device: creds, fetchImpl })
    const needsLogin = !existingHub || !existingHub.getHubCookieHeader() || reason === 'refresh'
    if (needsLogin) {
      await client.loginToHub()
      deps.onHubClientRefreshed?.(client)
    }
    try {
      const exchanged = await client.exchangeSessionCookie({
        baseUrl: node.baseUrl,
        mode: 'api',
        interactions: 'answer',
        device: creds,
      })
      return exchanged.cookieHeader
    } catch (error) {
      const status = typeof error === 'object' && error !== null
        ? (error as { status?: unknown }).status
        : undefined
      if (existingHub && !needsLogin && status === 401) {
        client.clearHubCookie()
        await client.loginToHub()
        deps.onHubClientRefreshed?.(client)
        const retried = await client.exchangeSessionCookie({
          baseUrl: node.baseUrl,
          mode: 'api',
          interactions: 'answer',
          device: creds,
        })
        return retried.cookieHeader
      }
      throw error
    }
  }

  // Local-private and direct nodes use an isolated client so Hub cookies never leak.
  const directClient = new MetisClientCore({ hubUrl: node.baseUrl, device: creds, fetchImpl })
  try {
    const exchanged = await directClient.exchangeSessionCookie({
      baseUrl: node.baseUrl,
      mode: 'api',
      interactions: 'answer',
      device: creds,
    })
    return exchanged.cookieHeader
  } catch (error) {
    if (node.kind === 'local-private' && node.authenticatedUrl) {
      const fallback = await exchangeLocalLaunchTokenCookie(node.authenticatedUrl, fetchImpl)
      if (fallback) return fallback
    }
    throw error
  }
}
