import type { NodeDescriptor, NodeRegisterPayload } from '@metis/protocol'

export class NodeRegistry {
  private readonly nodes = new Map<string, NodeDescriptor>()
  private readonly offlineThresholdMs: number

  constructor(offlineThresholdMs = 45_000) {
    this.offlineThresholdMs = offlineThresholdMs
  }

  upsertHeartbeat(payload: NodeRegisterPayload, now = Date.now()): NodeDescriptor {
    const descriptor: NodeDescriptor = {
      nodeId: payload.nodeId,
      name: payload.name,
      platform: payload.platform,
      arch: payload.arch,
      dshVersion: payload.dshVersion,
      metisVersion: payload.metisVersion,
      upstreamUrl: payload.upstreamUrl.replace(/\/+$/, ''),
      tags: payload.tags ?? [],
      status: 'online',
      lastSeenAt: now,
      activeSessions: payload.activeSessions,
      pendingApprovals: payload.pendingApprovals,
    }
    this.nodes.set(descriptor.nodeId, descriptor)
    return descriptor
  }

  get(nodeId: string, now = Date.now()): NodeDescriptor | undefined {
    const item = this.nodes.get(nodeId)
    if (!item) return undefined
    const status = now - item.lastSeenAt > this.offlineThresholdMs ? 'offline' : item.status
    return { ...item, status }
  }

  list(now = Date.now()): NodeDescriptor[] {
    return Array.from(this.nodes.keys())
      .map((id) => this.get(id, now)!)
      .sort((a, b) => a.name.localeCompare(b.name))
  }
}
