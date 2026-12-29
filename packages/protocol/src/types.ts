/** Supported node operating systems reported to the Hub. */
export type NodePlatform = 'win32' | 'darwin' | 'linux' | 'other'

/** Logical connectivity state of a managed Metis node. */
export type NodeStatus = 'online' | 'degraded' | 'offline'

/** Metadata describing one Metis Server node registered with the Hub. */
export interface NodeDescriptor {
  readonly nodeId: string
  readonly name: string
  readonly platform: NodePlatform
  readonly arch: string
  readonly dshVersion: string
  readonly metisVersion: string
  readonly tags: readonly string[]
  readonly status: NodeStatus
  readonly lastSeenAt: number
  readonly activeSessions?: number
  readonly pendingApprovals?: number
}

/** Registration payload carried by a node's outbound tunnel handshake. */
export interface NodeRegisterPayload {
  readonly nodeId: string
  readonly name: string
  readonly platform: NodePlatform
  readonly arch: string
  readonly dshVersion: string
  readonly metisVersion: string
  readonly tags?: readonly string[]
  readonly activeSessions?: number
  readonly pendingApprovals?: number
}

/** Authorized client device stored in authorized_devices.json. */
export interface AuthorizedDevice {
  readonly deviceId: string
  readonly label: string
  readonly publicKeyPem: string
  readonly addedAt: number
  readonly revokedAt?: number
}

/** File layout for authorized_devices.json. */
export interface AuthorizedDevicesFile {
  readonly version: 1
  readonly devices: AuthorizedDevice[]
}

/** Token exchange mode mapped to DSH native browser vs API cookies. */
export type ExchangeMode = 'browser' | 'api'

/** Forwarded-event interaction role for DSH /connect. */
export type InteractionRole = 'answer' | 'none'

/** Signed exchange request sent to POST /metis/auth/exchange. */
export interface AuthExchangeRequest {
  readonly deviceId: string
  readonly timestamp: number
  readonly nonce: string
  readonly mode: ExchangeMode
  readonly interactions?: InteractionRole
  readonly signature: string
}

/** Signed login request sent to POST /api/hub/auth/login. */
export interface HubLoginRequest {
  readonly deviceId: string
  readonly timestamp: number
  readonly nonce: string
  readonly signature: string
}

/** Health & capability snapshot returned by GET /metis/health. */
export interface NodeHealthSnapshot {
  readonly ok: true
  readonly nodeId: string
  readonly name: string
  readonly platform: string
  readonly metisVersion: string
  readonly dshVersion: string
  readonly uptimeSec: number
  readonly draining?: boolean
  readonly drainStartedAt?: string
}
