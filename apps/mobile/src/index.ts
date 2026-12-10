import { MetisClientCore, type DeviceCredentials } from '@metis/client-core'
import type { NodeDescriptor } from '@metis/protocol'

export interface MobileInboxSummary {
  readonly onlineNodes: number
  readonly totalNodes: number
  readonly pendingApprovals: number
  readonly nodes: readonly NodeDescriptor[]
}

/**
 * Headless state controller for the Mobile thin client (PWA / Capacitor).
 * Connects directly to the Cloudflare-Tunneled Hub over HTTPS without VPN.
 */
export class MetisMobileController {
  private readonly client: MetisClientCore

  constructor(hubUrl: string, device?: DeviceCredentials) {
    this.client = new MetisClientCore({ hubUrl, device })
  }

  async refreshInbox(): Promise<MobileInboxSummary> {
    const nodes = await this.client.listNodes()
    const onlineNodes = nodes.filter((n) => n.status === 'online').length
    const pendingApprovals = nodes.reduce((sum, n) => sum + (n.pendingApprovals ?? 0), 0)
    return {
      onlineNodes,
      totalNodes: nodes.length,
      pendingApprovals,
      nodes,
    }
  }
}
