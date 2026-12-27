import { MetisClientCore } from '@metis/client-core'
import type { NodeDescriptor, NodeStatus } from '@metis/protocol'
import type { DesktopConfig, DesktopDirectNodeConfig } from './config-store.js'
import type { LocalServerState } from './local-server.js'

export type DesktopNodeKind = 'local-private' | 'hub' | 'direct'

export type DesktopNodeStatus = NodeStatus | 'starting' | 'connecting' | 'reconnecting' | 'error'

export interface DesktopNodeItem {
  readonly id: string
  readonly name: string
  readonly kind: DesktopNodeKind
  readonly platform: string
  readonly status: DesktopNodeStatus
  readonly tags: readonly string[]
  readonly baseUrl?: string
  readonly authenticatedUrl?: string
  readonly detail?: string
  readonly pendingApprovals?: number
}

export interface DesktopSnapshot {
  readonly deviceId: string
  readonly deviceLabel: string
  readonly publicKeyPem: string
  readonly hubUrl?: string
  readonly hubConnected: boolean
  readonly hubError?: string
  readonly activeNodeId?: string
  readonly nodes: readonly DesktopNodeItem[]
}

export interface ParsedCookiePair {
  readonly name: string
  readonly value: string
  readonly path: string
  readonly httpOnly: boolean
  readonly secure: boolean
}

/**
 * Parse a `Set-Cookie` header string into fields suitable for Electron `session.cookies.set`.
 */
export function parseSetCookieHeader(raw: string, fallbackPath = '/'): ParsedCookiePair | undefined {
  const segments = raw.split(';').map((s) => s.trim()).filter(Boolean)
  const first = segments[0]
  if (!first) return undefined
  const eq = first.indexOf('=')
  if (eq <= 0) return undefined
  const name = first.slice(0, eq).trim()
  const value = first.slice(eq + 1).trim()
  let path = fallbackPath
  let httpOnly = false
  let secure = false
  for (const attr of segments.slice(1)) {
    const lower = attr.toLowerCase()
    if (lower.startsWith('path=')) {
      path = attr.slice(5).trim() || fallbackPath
    } else if (lower === 'httponly') {
      httpOnly = true
    } else if (lower === 'secure') {
      secure = true
    }
  }
  return { name, value, path, httpOnly, secure }
}

/**
 * Resolve a Desktop node's target URL and session cookies for authenticated navigation
 * (supporting both local private servers and Ed25519-protected remote nodes).
 */
export async function prepareNodeNavigation(params: {
  readonly node: DesktopNodeItem
  readonly config: DesktopConfig
  readonly client?: MetisClientCore
}): Promise<{
  readonly targetUrl: string
  readonly cookiesToInject: Array<{ readonly url: string; readonly cookie: ParsedCookiePair }>
}> {
  const { node, config, client } = params

  if (node.kind === 'local-private') {
    if (!node.authenticatedUrl) {
      throw new Error('Local private server is not ready yet')
    }
    return {
      targetUrl: node.authenticatedUrl,
      cookiesToInject: [],
    }
  }

  if (!node.baseUrl) {
    throw new Error(`Node ${node.id} has no reachable baseUrl`)
  }

  const cookiesToInject: Array<{ readonly url: string; readonly cookie: ParsedCookiePair }> = []
  const creds = { deviceId: config.deviceId, privateKeyPem: config.privateKeyPem }

  // 1. If node is behind a Hub, ensure Hub session cookie is minted first.
  const activeClient =
    client
    ?? new MetisClientCore({
      hubUrl: config.hubUrl ?? node.baseUrl,
      device: creds,
    })

  if (node.kind === 'hub' && config.hubUrl) {
    const hubCookieHeader = await activeClient.loginToHub(creds)
    const parsedHub = parseSetCookieHeader(hubCookieHeader, '/')
    if (parsedHub) {
      cookiesToInject.push({ url: new URL(config.hubUrl).origin, cookie: parsedHub })
    }
  }

  // 2. Exchange Ed25519 signature for the node's native DSH browser v1 Cookie.
  const exchanged = await activeClient.exchangeSessionCookie({
    baseUrl: node.baseUrl,
    mode: 'browser',
    device: creds,
  })

  const baseTarget = `${node.baseUrl.replace(/\/+$/, '')}/`
  const basePath = new URL(baseTarget).pathname
  for (const part of exchanged.cookieHeader.split(';')) {
    const trimmed = part.trim()
    if (!trimmed || trimmed.startsWith('metis-hub-session=')) continue
    const parsed = parseSetCookieHeader(trimmed, basePath)
    if (parsed) {
      cookiesToInject.push({ url: baseTarget, cookie: parsed })
    }
  }

  return {
    targetUrl: baseTarget,
    cookiesToInject,
  }
}

/**
 * Combine Local Private Server, Hub-discovered nodes, and direct bookmarks into one ordered list.
 */
export function buildDesktopNodeList(params: {
  readonly config: DesktopConfig
  readonly localState: LocalServerState
  readonly hubNodes: readonly NodeDescriptor[]
}): DesktopNodeItem[] {
  const items: DesktopNodeItem[] = []
  const localKnownNodeId =
    params.config.enableLocalPrivate
    && typeof params.localState.nodeId === 'string'
    && params.localState.nodeId.trim().length > 0
      ? params.localState.nodeId.trim()
      : undefined
  const matchedHubLocal =
    localKnownNodeId !== undefined
      ? params.hubNodes.find((remote) => remote.nodeId === localKnownNodeId)
      : undefined

  if (params.config.enableLocalPrivate) {
    const status =
      params.localState.phase === 'ready'
        ? 'online'
        : params.localState.phase === 'starting'
          ? 'starting'
          : params.localState.phase === 'error'
            ? 'error'
            : 'offline'
    const localTags = params.localState.reusedExternal
      ? ['local', params.localState.nodeKind ?? 'persistent']
      : ['local', 'private']
    const localDisplayName =
      matchedHubLocal?.name?.trim()
      || params.localState.hostName?.trim()
      || 'This Machine (Local)'
    items.push({
      id: 'local-private',
      name: localDisplayName,
      kind: 'local-private',
      platform: process.platform,
      status,
      tags: localTags,
      baseUrl: params.localState.originUrl,
      authenticatedUrl: params.localState.authenticatedUrl,
      detail: params.localState.error ?? params.localState.originUrl,
    })
  }

  const hubBase = params.config.hubUrl?.replace(/\/+$/, '')
  for (const remote of params.hubNodes) {
    if (localKnownNodeId !== undefined && remote.nodeId === localKnownNodeId) {
      continue
    }
    items.push({
      id: `hub:${remote.nodeId}`,
      name: remote.name,
      kind: 'hub',
      platform: remote.platform,
      status: remote.status,
      tags: remote.tags,
      baseUrl: hubBase ? `${hubBase}/nodes/${encodeURIComponent(remote.nodeId)}` : undefined,
      detail: `${remote.platform}/${remote.arch} · DSH ${remote.dshVersion}`,
      pendingApprovals: remote.pendingApprovals,
    })
  }

  for (const direct of params.config.directNodes as readonly DesktopDirectNodeConfig[]) {
    items.push({
      id: `direct:${direct.id}`,
      name: direct.name,
      kind: 'direct',
      platform: 'remote',
      status: 'online',
      tags: ['direct'],
      baseUrl: direct.url.replace(/\/+$/, ''),
      detail: direct.url,
    })
  }

  return items
}
