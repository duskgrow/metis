import type { DesktopSnapshot, PendingApproval, SessionItem } from '../bridge/types'

export interface PendingAttentionItem {
  key: string
  sessionId: string
  kind: 'approval' | 'question'
  title: string
  hostName: string
  project: string
  summary: string
  riskLevel?: PendingApproval['riskLevel']
  isActive: boolean
}

export interface RunningAttentionItem {
  sessionId: string
  title: string
  hostName: string
  project: string
  elapsed?: string
  isActive: boolean
}

export interface AttentionSummary {
  pending: PendingAttentionItem[]
  running: RunningAttentionItem[]
  pendingCount: number
  runningCount: number
  hasActivity: boolean
}

function formatApprovalSummary(approval: PendingApproval): string {
  const tool = approval.toolName.trim()
  const cmd = approval.command.trim()
  if (tool && cmd) return `${tool}: ${cmd}`
  if (cmd) return cmd
  if (tool) return tool
  return approval.reason.trim() || '等待操作审批'
}

export function buildAttentionSummary(snapshot: DesktopSnapshot): AttentionSummary {
  const sessionsById = new Map<string, SessionItem>(snapshot.sessions.map((s) => [s.id, s]))
  const seenPending = new Set<string>()
  const pending: PendingAttentionItem[] = []

  const addPending = (item: PendingAttentionItem) => {
    if (seenPending.has(item.key)) return
    seenPending.add(item.key)
    pending.push(item)
  }

  if (snapshot.pendingApproval) {
    const approval = snapshot.pendingApproval
    const session = sessionsById.get(approval.sessionId)
    if (!session?.archived) {
      addPending({
        key: `${approval.sessionId}:approval`,
        sessionId: approval.sessionId,
        kind: 'approval',
        title: session?.title || approval.toolName || '待审批会话',
        hostName: session?.hostName || approval.hostName || '本机',
        project: session?.project || approval.cwd || '',
        summary: formatApprovalSummary(approval),
        riskLevel: approval.riskLevel,
        isActive: approval.sessionId === snapshot.activeSessionId,
      })
    }
  }

  if (snapshot.pendingQuestion) {
    const question = snapshot.pendingQuestion
    const session = sessionsById.get(question.sessionId)
    if (!session?.archived) {
      addPending({
        key: `${question.sessionId}:question`,
        sessionId: question.sessionId,
        kind: 'question',
        title: session?.title || '待回复会话',
        hostName: session?.hostName || '本机',
        project: session?.project || '',
        summary: question.prompt.trim() || '等待你的回复',
        isActive: question.sessionId === snapshot.activeSessionId,
      })
    }
  }

  for (const s of snapshot.sessions) {
    if (s.archived) continue
    if (s.status !== 'approval' && s.status !== 'question') continue
    const kind = s.status
    addPending({
      key: `${s.id}:${kind}`,
      sessionId: s.id,
      kind,
      title: s.title,
      hostName: s.hostName,
      project: s.project,
      summary: kind === 'approval' ? '等待操作审批' : '等待你的回复',
      isActive: s.id === snapshot.activeSessionId,
    })
  }

  const running: RunningAttentionItem[] = snapshot.sessions
    .filter((s) => !s.archived && s.status === 'running')
    .map((s) => ({
      sessionId: s.id,
      title: s.title,
      hostName: s.hostName,
      project: s.project,
      elapsed: s.elapsed,
      isActive: s.id === snapshot.activeSessionId,
    }))

  return {
    pending,
    running,
    pendingCount: pending.length,
    runningCount: running.length,
    hasActivity: pending.length > 0 || running.length > 0,
  }
}
