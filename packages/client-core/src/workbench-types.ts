export type NodeStatus = 'online' | 'connecting' | 'offline' | 'error'

export interface WorkbenchNode {
  readonly id: string
  readonly label: string
  readonly kind: 'local' | 'remote'
  readonly status: NodeStatus
  readonly runningCount: number
  readonly attentionCount: number
  readonly baseUrl?: string
  readonly latencyMs?: number
  readonly errorMessage?: string
}

export type SessionRunStatus =
  | 'idle'
  | 'running'
  | 'needs_approval'
  | 'needs_input'
  | 'error'

export interface WorkbenchWorkspace {
  readonly id: string
  readonly nodeId: string
  readonly name: string
  readonly path: string
  readonly branch?: string
}

export interface WorkbenchSession {
  readonly id: string
  readonly nodeId: string
  readonly workspaceId: string
  readonly workspaceName: string
  readonly workspacePath: string
  readonly branch?: string
  readonly title: string
  readonly status: SessionRunStatus
  readonly archived: boolean
  readonly pinned: boolean
  readonly orderIndex?: number
  readonly updatedAt: number
  readonly diffAdded?: number
  readonly diffRemoved?: number
  readonly hasCompletedTurn: boolean
  readonly previewText?: string
}

export type AttentionRiskTier = 'low' | 'medium' | 'destructive'

export interface AttentionItem {
  readonly id: string
  readonly nodeId: string
  readonly sessionId: string
  readonly kind: 'approval' | 'question'
  readonly title: string
  readonly summary: string
  readonly riskTier?: AttentionRiskTier
  readonly hostLabel: string
  readonly cwd: string
  readonly createdAt: number
  readonly command?: string
  readonly options?: readonly string[]
}

export type PrimarySurface = 'sessions' | 'work'
export type SessionGroupMode = 'status' | 'project'
export type ReadingDensity = 'compact' | 'standard' | 'detailed'

export interface ArchiveUndoSnapshot {
  readonly sessionId: string
  readonly previousArchived: boolean
  readonly previousActiveSessionId: string | null
}

export type ArchiveSessionResult =
  | {
      readonly ok: true
      readonly sessionId: string
      readonly undo: ArchiveUndoSnapshot
    }
  | {
      readonly ok: false
      readonly reason: 'not_found' | 'active_session'
      readonly sessionId: string
    }

export interface AttentionSummary {
  readonly approvalCount: number
  readonly questionCount: number
  readonly runningCount: number
  readonly totalAttention: number
}

export interface WorkbenchState {
  readonly nodes: readonly WorkbenchNode[]
  readonly workspaces: readonly WorkbenchWorkspace[]
  readonly sessions: readonly WorkbenchSession[]
  readonly attentionItems: readonly AttentionItem[]
  readonly activeNodeScope: 'all' | string
  readonly activeSurface: PrimarySurface
  readonly groupMode: SessionGroupMode
  readonly activeSessionId: string | null
  readonly archivedExpanded: boolean
  readonly filterQuery: string
  readonly density: ReadingDensity
  readonly inspectorOpen: boolean
  readonly terminalOpen: boolean
  readonly lastArchivedSessionId: string | null
}
