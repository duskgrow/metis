import { formatApprovalToolName } from "../bridge/tool-display-utils";
import type {
  DesktopSnapshot,
  PendingApproval,
  PendingQuestion,
  SessionItem,
  WorkId,
} from "../bridge/types";
import {
  collectHostWorkMap,
  mergeBridgePendingInteractions,
} from "./bridge-view-utils";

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

export type UnifiedAttentionSource = "session" | "work" | "chief";

export interface UnifiedAttentionItem {
  readonly id: string;
  readonly source: UnifiedAttentionSource;
  readonly kind:
    | "approval"
    | "question"
    | "elicitation"
    | "work_conflict"
    | "work_review";
  readonly blocking: boolean;
  readonly hostId: string;
  readonly hostName: string;
  readonly sessionId?: string;
  readonly workId?: WorkId;
  readonly title: string;
  readonly project: string;
  readonly summary: string;
  readonly riskLevel?: PendingApproval["riskLevel"];
  readonly isActive: boolean;
}

export interface UnifiedAttentionSummary {
  readonly items: readonly UnifiedAttentionItem[];
  readonly running: readonly RunningAttentionItem[];
  readonly totalCount: number;
  readonly blockingCount: number;
  readonly sessionPendingCount: number;
  readonly workPendingCount: number;
  readonly runningCount: number;
  readonly chiefAttentionCount: number;
  readonly hasActivity: boolean;
}

/**
 * Single canonical attention inbox aggregator shared across TopBar, Sidebar,
 * and Metis Chief indicators so counts never diverge between surfaces.
 */
export function buildUnifiedAttentionItems(
  snapshot: DesktopSnapshot,
): UnifiedAttentionSummary {
  const hiddenSet = new Set(snapshot.hiddenHostIds ?? []);
  const visibleHosts = (snapshot.hosts ?? []).filter(
    (h) => !hiddenSet.has(h.id) && h.lifecycle !== "hidden",
  );
  const hostById = new Map(visibleHosts.map((h) => [h.id, h]));
  const sessionsById = new Map<string, SessionItem>(
    snapshot.sessions.map((s) => [s.id, s]),
  );

  const items: UnifiedAttentionItem[] = [];
  const seenKeys = new Set<string>();
  const accountedSessionIds = new Set<string>();
  let chiefAttentionCount = 0;

  const pushItem = (item: UnifiedAttentionItem) => {
    if (seenKeys.has(item.id)) return;
    seenKeys.add(item.id);
    items.push(item);
  };

  for (const host of visibleHosts) {
    const chiefCount = snapshot.chiefByNode?.[host.id]?.pendingAttentionCount ?? 0;
    if (chiefCount > 0) chiefAttentionCount += chiefCount;

    const hostWork = snapshot.workByNode?.[host.id];
    const hostSessions = snapshot.sessions.filter(
      (s) => !s.archived && s.hostId === host.id,
    );
    for (const s of hostSessions) accountedSessionIds.add(s.id);

    if (hostWork?.status === "ready" && hostWork.bridge) {
      const worksById = collectHostWorkMap(hostWork);
      const merged = mergeBridgePendingInteractions({
        serverPending: hostWork.bridge.pendingInteractions,
        sessions: snapshot.sessions,
        pendingApprovalsBySession: snapshot.pendingApprovalsBySession,
        pendingQuestionsBySession: snapshot.pendingQuestionsBySession,
        sessionBindings: hostWork.bridge.sessionBindings,
        worksById,
        hostId: host.id,
      });

      for (const entry of merged) {
        const sid = entry.source.subagentId ?? entry.source.sessionId;
        const session = sid ? sessionsById.get(sid) : undefined;
        const kind: UnifiedAttentionItem["kind"] =
          entry.kind === "work_conflict"
            ? "work_conflict"
            : entry.kind === "work_review"
              ? "work_review"
              : entry.kind === "session_elicitation"
                ? "elicitation"
                : entry.kind === "session_question"
                  ? "question"
                  : "approval";
        const source: UnifiedAttentionSource =
          kind === "work_conflict" || kind === "work_review"
            ? "work"
            : "session";
        const rawRiskLevel =
          entry.payload.kind === "approval"
            ? entry.payload.riskLevel
            : undefined;
        const riskLevel: PendingApproval["riskLevel"] | undefined =
          rawRiskLevel === "destructive" || rawRiskLevel === "write"
            ? rawRiskLevel
            : undefined;
        const title =
          entry.source.workTitle ??
          entry.source.subagentTitle ??
          entry.source.sessionTitle ??
          session?.title ??
          (source === "work" ? "待确认事项" : "待处理会话");
        pushItem({
          id: `${host.id}:${entry.id}`,
          source,
          kind,
          blocking: entry.blocking,
          hostId: host.id,
          hostName: host.name,
          ...(sid ? { sessionId: sid } : {}),
          ...(entry.source.workId ? { workId: entry.source.workId } : {}),
          title,
          project: entry.source.workspaceLabel ?? session?.project ?? "",
          summary: entry.prompt,
          ...(riskLevel ? { riskLevel } : {}),
          isActive: Boolean(sid && sid === snapshot.activeSessionId),
        });
      }
      continue;
    }

    if (hostWork?.status === "ready" && hostWork.digest) {
      for (const card of hostWork.digest.conflictCards) {
        pushItem({
          id: `${host.id}:digest:conflict:${card.workId}`,
          source: "work",
          kind: "work_conflict",
          blocking: true,
          hostId: host.id,
          hostName: host.name,
          workId: card.workId,
          title: card.l1.title,
          project: "",
          summary: card.l1.deltaLine || "存在方案分歧，等待确认",
          isActive: false,
        });
      }
      for (const card of hostWork.digest.pendingReviewCards) {
        pushItem({
          id: `${host.id}:digest:review:${card.workId}`,
          source: "work",
          kind: "work_review",
          blocking: false,
          hostId: host.id,
          hostName: host.name,
          workId: card.workId,
          title: card.l1.title,
          project: "",
          summary: card.l1.deltaLine || "阶段成果等待确认",
          isActive: false,
        });
      }
    }

    for (const s of hostSessions) {
      const approval = snapshot.pendingApprovalsBySession[s.id];
      if (approval) {
        pushItem({
          id: `${host.id}:approval:${s.id}:${approval.id}`,
          source: "session",
          kind: "approval",
          blocking: true,
          hostId: host.id,
          hostName: s.hostName || host.name,
          sessionId: s.id,
          title:
            s.title || formatApprovalToolName(approval.toolName) || "待审批会话",
          project: s.project || approval.cwd || "",
          summary: formatApprovalSummary(approval),
          riskLevel: approval.riskLevel,
          isActive: s.id === snapshot.activeSessionId,
        });
      }
      const question = snapshot.pendingQuestionsBySession[s.id];
      if (question) {
        pushItem({
          id: `${host.id}:question:${s.id}:${question.id}`,
          source: "session",
          kind: "question",
          blocking: true,
          hostId: host.id,
          hostName: s.hostName || host.name,
          sessionId: s.id,
          title: s.title || "待回复会话",
          project: s.project || "",
          summary: question.prompt.trim() || "等待你的回复",
          isActive: s.id === snapshot.activeSessionId,
        });
      }
      if (!approval && !question && (s.status === "approval" || s.status === "question")) {
        pushItem({
          id: `${host.id}:status:${s.id}:${s.status}`,
          source: "session",
          kind: s.status,
          blocking: true,
          hostId: host.id,
          hostName: s.hostName || host.name,
          sessionId: s.id,
          title: s.title,
          project: s.project,
          summary: s.status === "approval" ? "等待操作审批" : "等待你的回复",
          isActive: s.id === snapshot.activeSessionId,
        });
      }
    }
  }

  for (const s of snapshot.sessions) {
    if (s.archived || accountedSessionIds.has(s.id) || hiddenSet.has(s.hostId)) {
      continue;
    }
    const hostName = hostById.get(s.hostId)?.name || s.hostName || "本机";
    const approval = snapshot.pendingApprovalsBySession[s.id];
    if (approval) {
      pushItem({
        id: `${s.hostId}:approval:${s.id}:${approval.id}`,
        source: "session",
        kind: "approval",
        blocking: true,
        hostId: s.hostId,
        hostName,
        sessionId: s.id,
        title:
          s.title || formatApprovalToolName(approval.toolName) || "待审批会话",
        project: s.project || approval.cwd || "",
        summary: formatApprovalSummary(approval),
        riskLevel: approval.riskLevel,
        isActive: s.id === snapshot.activeSessionId,
      });
    }
    const question = snapshot.pendingQuestionsBySession[s.id];
    if (question) {
      pushItem({
        id: `${s.hostId}:question:${s.id}:${question.id}`,
        source: "session",
        kind: "question",
        blocking: true,
        hostId: s.hostId,
        hostName,
        sessionId: s.id,
        title: s.title || "待回复会话",
        project: s.project || "",
        summary: question.prompt.trim() || "等待你的回复",
        isActive: s.id === snapshot.activeSessionId,
      });
    }
  }

  items.sort((a, b) => {
    if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
    const rankA = a.riskLevel === "destructive" ? 0 : a.source === "session" ? 1 : 2;
    const rankB = b.riskLevel === "destructive" ? 0 : b.source === "session" ? 1 : 2;
    return rankA - rankB;
  });

  const running: RunningAttentionItem[] = snapshot.sessions
    .filter(
      (s) =>
        !s.archived &&
        !hiddenSet.has(s.hostId) &&
        s.status === "running",
    )
    .map((s) => ({
      sessionId: s.id,
      title: s.title,
      hostName: s.hostName,
      project: s.project,
      elapsed: s.elapsed,
      isActive: s.id === snapshot.activeSessionId,
    }));

  const blockingCount = items.filter((item) => item.blocking).length;
  const sessionPendingCount = items.filter((item) => item.source === "session").length;
  const workPendingCount = items.filter((item) => item.source === "work").length;

  return {
    items,
    running,
    totalCount: items.length,
    blockingCount,
    sessionPendingCount,
    workPendingCount,
    runningCount: running.length,
    chiefAttentionCount,
    hasActivity: items.length > 0 || running.length > 0,
  };
}
