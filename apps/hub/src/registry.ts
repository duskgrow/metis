import type { NodeDescriptor, NodeRegisterPayload } from '@metis/protocol'

/**
 * Tracks node descriptors for the Hub's public node listing. Online status is
 * driven by live tunnel connections (ADR 0009): a successful tunnel handshake
 * registers a node online, and tunnel teardown marks it offline. No time-based
 * decay is involved anymore.
 */
export class NodeRegistry {
  private readonly nodes = new Map<string, NodeDescriptor>()

  register(payload: NodeRegisterPayload, now = Date.now()): NodeDescriptor {
    const descriptor: NodeDescriptor = {
      nodeId: payload.nodeId,
      name: payload.name,
      platform: payload.platform,
      arch: payload.arch,
      dshVersion: payload.dshVersion,
      metisVersion: payload.metisVersion,
      tags: payload.tags ?? [],
      status: 'online',
      lastSeenAt: now,
      activeSessions: payload.activeSessions,
      pendingApprovals: payload.pendingApprovals,
    }
    this.nodes.set(descriptor.nodeId, descriptor)
    return descriptor
  }

  markOffline(nodeId: string): void {
    const item = this.nodes.get(nodeId)
    if (!item || item.status === 'offline') return
    this.nodes.set(nodeId, { ...item, status: 'offline' })
  }

  get(nodeId: string): NodeDescriptor | undefined {
    return this.nodes.get(nodeId)
  }

  list(): NodeDescriptor[] {
    return Array.from(this.nodes.values()).sort((a, b) => a.name.localeCompare(b.name))
  }
}
