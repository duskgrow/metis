import { formatApprovalToolName } from "../bridge/tool-display-utils";
import type {
  DesktopSnapshot,
  PendingApproval,
  PendingQuestion,
  SessionItem,
} from "../bridge/types";

export interface PendingAttentionItem {
  key: string;
  sessionId: string;
  kind: "approval" | "question";
  title: string;
  hostName: string;
  project: string;
  summary: string;
  riskLevel?: PendingApproval["riskLevel"];
  isActive: boolean;
}

export interface RunningAttentionItem {
  sessionId: string;
  title: string;
  hostName: string;
  project: string;
  elapsed?: string;
  isActive: boolean;
}

export interface AttentionSummary {
  pending: PendingAttentionItem[];
  running: RunningAttentionItem[];
  pendingCount: number;
  runningCount: number;
  hasActivity: boolean;
}

function formatApprovalSummary(approval: PendingApproval): string {
  const tool = formatApprovalToolName(approval.toolName);
  const cmd = approval.command.trim();
  if (tool && cmd) return `${tool}: ${cmd}`;
  if (cmd) return cmd;
  if (tool) return tool;
  return approval.reason.trim() || "等待操作审批";
}

export interface NextPendingAttention {
  sessionId: string;
  title: string;
  hostName: string;
  kind: "approval" | "question";
  riskLevel?: PendingApproval["riskLevel"];
  remainingCount: number;
}

interface PendingAttentionCandidate {
  sessionId: string;
  title: string;
  hostName: string;
  kind: "approval" | "question";
  riskLevel?: PendingApproval["riskLevel"];
  rank: number;
}

function getAttentionPriorityRank(
  kind: "approval" | "question",
  riskLevel?: PendingApproval["riskLevel"],
): number {
  if (kind === "approval" && riskLevel === "destructive") return 0;
  if (kind === "approval") return 1;
  return 2;
}

export function findNextPendingAttention(
  sessions: readonly SessionItem[],
  approvalsBySession: Readonly<Record<string, PendingApproval>>,
  questionsBySession: Readonly<Record<string, PendingQuestion>>,
  excludeSessionId?: string | null,
): NextPendingAttention | null {
  const sessionsById = new Map<string, SessionItem>(
    sessions.map((s) => [s.id, s]),
  );
  const bySession = new Map<string, PendingAttentionCandidate>();

  const upsert = (candidate: PendingAttentionCandidate) => {
    if (excludeSessionId && candidate.sessionId === excludeSessionId) return;
    const prev = bySession.get(candidate.sessionId);
    if (!prev || candidate.rank < prev.rank) {
      bySession.set(candidate.sessionId, candidate);
    }
  };

  for (const approval of Object.values(approvalsBySession)) {
    const session = sessionsById.get(approval.sessionId);
    if (session?.archived) continue;
    upsert({
      sessionId: approval.sessionId,
      title:
        session?.title ||
        formatApprovalToolName(approval.toolName) ||
        "待审批会话",
      hostName: session?.hostName || approval.hostName || "本机",
      kind: "approval",
      riskLevel: approval.riskLevel,
      rank: getAttentionPriorityRank("approval", approval.riskLevel),
    });
  }

  for (const question of Object.values(questionsBySession)) {
    const session = sessionsById.get(question.sessionId);
    if (session?.archived) continue;
    upsert({
      sessionId: question.sessionId,
      title: session?.title || "待回复会话",
      hostName: session?.hostName || "本机",
      kind: "question",
      rank: getAttentionPriorityRank("question"),
    });
  }

  for (const s of sessions) {
    if (s.archived) continue;
    if (s.status !== "approval" && s.status !== "question") continue;
    const kind = s.status;
    upsert({
      sessionId: s.id,
      title: s.title,
      hostName: s.hostName,
      kind,
      rank: getAttentionPriorityRank(kind),
    });
  }

  const candidates = Array.from(bySession.values());
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => a.rank - b.rank);
  const best = candidates[0];
  if (!best) return null;
  return {
    sessionId: best.sessionId,
    title: best.title,
    hostName: best.hostName,
    kind: best.kind,
    ...(best.riskLevel ? { riskLevel: best.riskLevel } : {}),
    remainingCount: candidates.length,
  };
}

export function buildAttentionSummary(
  snapshot: DesktopSnapshot,
): AttentionSummary {
  const sessionsById = new Map<string, SessionItem>(
    snapshot.sessions.map((s) => [s.id, s]),
  );
  const seenPending = new Set<string>();
  const pending: PendingAttentionItem[] = [];

  const addPending = (item: PendingAttentionItem) => {
    if (seenPending.has(item.key)) return;
    seenPending.add(item.key);
    pending.push(item);
  };

  for (const approval of Object.values(snapshot.pendingApprovalsBySession)) {
    const session = sessionsById.get(approval.sessionId);
    if (session?.archived) continue;
    addPending({
      key: `${approval.sessionId}:approval`,
      sessionId: approval.sessionId,
      kind: "approval",
      title:
        session?.title ||
        formatApprovalToolName(approval.toolName) ||
        "待审批会话",
      hostName: session?.hostName || approval.hostName || "本机",
      project: session?.project || approval.cwd || "",
      summary: formatApprovalSummary(approval),
      riskLevel: approval.riskLevel,
      isActive: approval.sessionId === snapshot.activeSessionId,
    });
  }

  for (const question of Object.values(snapshot.pendingQuestionsBySession)) {
    const session = sessionsById.get(question.sessionId);
    if (session?.archived) continue;
    addPending({
      key: `${question.sessionId}:question`,
      sessionId: question.sessionId,
      kind: "question",
      title: session?.title || "待回复会话",
      hostName: session?.hostName || "本机",
      project: session?.project || "",
      summary: question.prompt.trim() || "等待你的回复",
      isActive: question.sessionId === snapshot.activeSessionId,
    });
  }

  for (const s of snapshot.sessions) {
    if (s.archived) continue;
    if (s.status !== "approval" && s.status !== "question") continue;
    const kind = s.status;
    addPending({
      key: `${s.id}:${kind}`,
      sessionId: s.id,
      kind,
      title: s.title,
      hostName: s.hostName,
      project: s.project,
      summary: kind === "approval" ? "等待操作审批" : "等待你的回复",
      isActive: s.id === snapshot.activeSessionId,
    });
  }

  const running: RunningAttentionItem[] = snapshot.sessions
    .filter((s) => !s.archived && s.status === "running")
    .map((s) => ({
      sessionId: s.id,
      title: s.title,
      hostName: s.hostName,
      project: s.project,
      elapsed: s.elapsed,
      isActive: s.id === snapshot.activeSessionId,
    }));

  return {
    pending,
    running,
    pendingCount: pending.length,
    runningCount: running.length,
    hasActivity: pending.length > 0 || running.length > 0,
  };
}
