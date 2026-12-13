import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  AuthorizedDeviceStore,
  type NodeHealthSnapshot,
  type NodePlatform,
  type NodeRegisterPayload,
} from '@metis/protocol'
import { DSH_TARGET_VERSION } from '@metis/dsh-adapter'
import { createAuthExchangeHandler } from './auth-exchange.js'
import {
  WORKSPACE_DIFF_PATH,
  computeWorkspaceGitDiff,
  createWorkspaceDiffFetchHandler,
  parseUnifiedGitDiff,
  type ComputeWorkspaceGitDiffOptions,
  type WorkingTreeDiffFile,
  type WorkingTreeDiffHunk,
  type WorkingTreeDiffWireResponse,
} from './workspace-git-diff.js'

export { AuthorizedDeviceStore } from '@metis/protocol'
export { createAuthExchangeHandler } from './auth-exchange.js'
export {
  WORKSPACE_DIFF_PATH,
  computeWorkspaceGitDiff,
  createWorkspaceDiffFetchHandler,
  parseUnifiedGitDiff,
  type ComputeWorkspaceGitDiffOptions,
  type WorkingTreeDiffFile,
  type WorkingTreeDiffHunk,
  type WorkingTreeDiffWireResponse,
}

export const name = 'metis-server'
export const inject = ['webServer', 'connection']

export interface MetisServerConfig {
  readonly nodeId?: string
  readonly nodeName?: string
  readonly authorizedDevicesFile?: string
  readonly hubUrl?: string
  readonly hubToken?: string
  readonly advertisedUpstreamUrl?: string
  readonly heartbeatIntervalMs?: number
  readonly tags?: readonly string[]
}

function normalizePlatform(platform: NodeJS.Platform): NodePlatform {
  if (platform === 'win32' || platform === 'darwin' || platform === 'linux') return platform
  return 'other'
}

export function apply(ctx: Record<string, any>, config: MetisServerConfig = {}): void {
  const startedAt = Date.now()
  const nodeId = config.nodeId || hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-')
  const nodeName = config.nodeName || hostname()
  const metisHome = process.env.METIS_HOME?.trim() || join(homedir(), '.metis')
  const devicesFile =
    config.authorizedDevicesFile
    || join(metisHome, 'authorized_devices.json')

  const store = new AuthorizedDeviceStore(devicesFile)

  const healthHandler = (_req: IncomingMessage, res: ServerResponse): void => {
    const payload: NodeHealthSnapshot = {
      ok: true,
      nodeId,
      name: nodeName,
      platform: process.platform,
      metisVersion: '0.1.0',
      dshVersion: DSH_TARGET_VERSION,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(payload))
  }

  const exchangeHandler = createAuthExchangeHandler({
    store,
    connection: ctx.connection,
  })

  ctx.effect?.(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/metis/health',
      handler: healthHandler,
    }),
  )

  ctx.effect?.(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/metis/auth/exchange',
      handler: exchangeHandler,
    }),
  )

  const workspaceDiffFetchHandler = createWorkspaceDiffFetchHandler()
  if (typeof ctx.connection?.fetch?.register === 'function') {
    ctx.connection.fetch.register({
      path: WORKSPACE_DIFF_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: workspaceDiffFetchHandler,
    })
  } else if (typeof ctx.connection?.admit === 'function' && typeof ctx.webServer?.register === 'function') {
    ctx.effect?.(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: WORKSPACE_DIFF_PATH,
        handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
          const admission = ctx.connection.admit(req)
          if ('rejection' in admission) {
            res.writeHead(admission.rejection, { 'cache-control': 'no-store' })
            res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
            return
          }
          if (admission.peer?.principal?.kind !== 'owner') {
            res.writeHead(403, { 'cache-control': 'no-store' })
            res.end('forbidden')
            return
          }
          const request = new Request(new URL(req.url ?? WORKSPACE_DIFF_PATH, 'http://127.0.0.1'), {
            method: req.method ?? 'GET',
          })
          const response = await workspaceDiffFetchHandler(request)
          const headers: Record<string, string> = {}
          response.headers.forEach((value, key) => {
            headers[key] = value
          })
          res.writeHead(response.status, headers)
          res.end(await response.text())
        },
      }),
    )
  }

  ctx.effect?.(() => {
    let cancelled = false
    const announceListening = (): void => {
      if (cancelled || typeof ctx.webServer?.getOrigin !== 'function') return
      try {
        const originUrl = ctx.webServer.getOrigin() as string
        if (originUrl) {
          console.log(`[metis-server] listening: ${originUrl}`)
        }
      } catch {
        // Listener not bound yet (e.g. unit tests with stub webServer).
      }
    }
    const settled = ctx.get?.('loader')?.await?.() as Promise<unknown> | undefined
    if (settled && typeof settled.then === 'function') {
      void settled.then(() => announceListening(), () => {})
    } else {
      announceListening()
    }
    return () => {
      cancelled = true
    }
  })

  if (config.hubUrl) {
    const hubUrl = config.hubUrl.replace(/\/+$/, '')
    const intervalMs = config.heartbeatIntervalMs ?? 15_000

    const pushHeartbeat = async (): Promise<void> => {
      const upstreamUrl =
        config.advertisedUpstreamUrl
        || (typeof ctx.webServer?.getOrigin === 'function' ? ctx.webServer.getOrigin() : undefined)
      if (!upstreamUrl) return

      const payload: NodeRegisterPayload = {
        nodeId,
        name: nodeName,
        platform: normalizePlatform(process.platform),
        arch: process.arch,
        dshVersion: DSH_TARGET_VERSION,
        metisVersion: '0.1.0',
        upstreamUrl,
        tags: config.tags ?? [],
      }

      try {
        await fetch(`${hubUrl}/api/hub/nodes/heartbeat`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(config.hubToken ? { authorization: `Bearer ${config.hubToken}` } : {}),
          },
          body: JSON.stringify(payload),
        })
      } catch {
        // Retry on next heartbeat.
      }
    }

    ctx.effect?.(() => {
      void pushHeartbeat()
      const timer = setInterval(() => {
        void pushHeartbeat()
      }, intervalMs)
      timer.unref?.()
      return () => clearInterval(timer)
    })
  }
}
