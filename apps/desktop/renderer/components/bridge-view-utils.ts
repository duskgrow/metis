import { formatApprovalToolName } from "../bridge/tool-display-utils";
import type {
  BridgePendingInteractionDto,
  CapabilityPackDto,
  CapabilityPackId,
  DesktopSnapshot,
  PendingApproval,
  PendingQuestion,
  SessionItem,
  WorkBridgeClusterDto,
  WorkBridgeNodeDto,
  WorkBridgeResponse,
  WorkBridgeSessionSummaryDto,
  WorkBridgeSubagentSummaryDto,
  WorkEdgeDto,
  WorkEventDto,
  WorkGlassBoxCardDto,
  WorkGraphResponse,
  WorkHostSnapshotState,
  WorkId,
  WorkRecordDto,
  WorkStatus,
} from "../bridge/types";
import { WORK_STATUS_LABEL } from "./work-view-utils";

/** Alias to canonical WORK_STATUS_LABEL SSOT (work-view-utils.ts). */
export const BRIDGE_STATUS_LABEL: Readonly<Record<WorkStatus, string>> =
  WORK_STATUS_LABEL;

export const BRIDGE_EDITABLE_STATUSES: readonly WorkStatus[] = [
  "shaping",
  "ready",
  "active",
  "blocked",
  "review",
  "done",
];

export const DEFAULT_CAPABILITY_PACKS: readonly CapabilityPackDto[] = [
  {
    id: "code_workspace",
    name: "代码工作区",
    description: "在事项主页中关联代码目录、浏览文件、查看改动对比，并支持直接编辑保存。",
    defaultInstalled: true,
    installed: true,
    slots: [
      "inspector.files",
      "inspector.diff",
      "dock.terminal",
      "work.workspace_mount",
    ],
  },
  {
    id: "spaced_review",
    name: "间隔复习",
    description: "在事项主页中显示记忆复习评分卡（忘了 / 有点难 / 记住了 / 很熟），按记忆规律提醒复习。",
    defaultInstalled: false,
    installed: false,
    slots: ["work.review_rating", "overview.review_filter"],
  },
  {
    id: "recurring_habits",
    name: "周期习惯",
    description: "在事项主页中显示温和的周期打卡条（今天完成 / 今天跳过），记录连续完成情况。",
    defaultInstalled: false,
    installed: false,
    slots: ["work.habit_checkin", "overview.habit_filter"],
  },
];

export const PACK_SLOT_LABELS: Readonly<Record<string, string>> = {
  "inspector.files": "工作区文件浏览与编辑",
  "inspector.diff": "工作区改动对比视图",
  "dock.terminal": "内置终端面板",
  "work.workspace_mount": "事项关联本地目录",
  "work.review_rating": "事项页复习评分卡",
  "overview.review_filter": "事项账本到期复习筛选",
  "work.habit_checkin": "事项页周期打卡条",
  "overview.habit_filter": "事项账本习惯筛选",
  work_home_files: "工作区文件浏览与编辑",
  work_home_diff: "工作区改动对比视图",
  work_home_worktrees: "隔离目录与分支管理",
  work_cadence_review: "事项页复习评分卡",
  bridge_review_reminder: "事项账本到期复习筛选",
  work_cadence_recurring: "事项页周期打卡条",
  bridge_checkin_reminder: "事项账本习惯筛选",
};

export function formatPackSlotLabel(slot: string): string {
  return PACK_SLOT_LABELS[slot] ?? slot;
}

export function isCapabilityPackInstalled(
  packs: readonly CapabilityPackDto[] | undefined,
  packId: CapabilityPackId,
): boolean {
  if (!packs || packs.length === 0) {
    return packId === "code_workspace";
  }
  const found = packs.find((p) => p.id === packId);
  if (!found) {
    return packId === "code_workspace";
  }
  return found.installed;
}

export function formatBridgeRelativeTime(
  iso: string | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 14) return `${diffDay} 天前`;
  return iso.slice(5, 10);
}

export function formatBridgeClockTime(iso: string | undefined): string {
  if (!iso) return "--:--";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "--:--";
  const date = new Date(ts);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function resolveCoordinatorSessionId(
  coordinatorSessions: Readonly<Record<string, string>> | undefined,
  scopeKey: string,
  nodeId: string,
): string | null {
  if (!coordinatorSessions) return null;
  const direct = coordinatorSessions[scopeKey];
  if (direct && direct.trim().length > 0) return direct;
  if (scopeKey === "global") {
    const byHost = coordinatorSessions[`bridge:${nodeId}`];
    if (byHost && byHost.trim().length > 0) return byHost;
    const localKey = coordinatorSessions["bridge:local"];
    if (localKey && localKey.trim().length > 0) return localKey;
  }
  return null;
}

export function extractWorkWorkspaces(work: WorkRecordDto): string[] {
  const out: string[] = [];
  const raw = work.traits.workspaces;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim() && !out.includes(item.trim())) {
        out.push(item.trim());
      }
    }
  }
  if (work.projectKey && work.projectKey.trim() && !out.includes(work.projectKey.trim())) {
    out.push(work.projectKey.trim());
  }
  return out;
}

export function isWorkSpecLocked(work: WorkRecordDto): boolean {
  return work.traits.specLockedByUser === true;
}

export function formatWorkEventHuman(evt: WorkEventDto): string {
  const payload = evt.payload;
  const rawToStatus =
    typeof payload.to === "string"
      ? payload.to
      : typeof payload.toStatus === "string"
        ? payload.toStatus
        : undefined;
  const toStatus = rawToStatus
    ? (BRIDGE_STATUS_LABEL[rawToStatus as WorkStatus] ?? rawToStatus)
    : undefined;
  const reason =
    typeof payload.reason === "string" && payload.reason.trim().length > 0
      ? `（${payload.reason.trim()}）`
      : "";

  switch (evt.type) {
    case "work.created":
      return "创建了该事项";
    case "work.updated":
      return "更新了事项内容";
    case "work.status_changed":
    case "work.transitioned":
      return toStatus ? `状态调整为「${toStatus}」${reason}` : `更新了事项状态${reason}`;
    case "artifact.recorded": {
      const title = typeof payload.title === "string" ? payload.title : "";
      return title ? `保存了文档「${title}」` : "保存了新的产出文档";
    }
    case "session.bound":
      return "关联了一条对话";
    case "session.unbound":
      return "解除了对话关联";
    case "workspace.mounted":
      return "关联了本地工作目录";
    case "workspace.unmounted":
      return "取消了目录关联";
    case "life.checkin":
      return payload.outcome === "completed" ? "完成了本次周期打卡" : "跳过了本次周期打卡";
    case "signal.human_action": {
      const action = typeof payload.action === "string" ? payload.action : "";
      if (action === "approve") return `确认通过${reason}`;
      if (action === "redirect") return `提出了调整意见${reason}`;
      if (action === "defer") return `延后处理${reason}`;
      if (action === "compost") return `放弃并归档了该事项${reason}`;
      if (action === "supersede") return `替换为新方案${reason}`;
      if (action === "resolve_conflict") return `解决了方案分歧${reason}`;
      if (action === "review_rating") return "记录了一次记忆复习";
      return `执行了手动操作${reason}`;
    }
    case "intake.contradiction_detected":
    case "work.contradicted":
      return `检测到方案分歧${reason}`;
    case "coordinator.updated":
    case "coordinator.rotated":
      return "已衔接 Metis 对话上下文";
    default:
      return reason ? `系统更新${reason}` : "记录了一条状态更新";
  }
}

export interface MergePendingParams {
  readonly serverPending: readonly BridgePendingInteractionDto[];
  readonly sessions: readonly SessionItem[];
  readonly pendingApprovalsBySession: Readonly<Record<string, PendingApproval>>;
  readonly pendingQuestionsBySession: Readonly<Record<string, PendingQuestion>>;
  readonly sessionBindings: Readonly<Record<string, WorkId>>;
  readonly worksById: ReadonlyMap<WorkId, WorkRecordDto>;
  readonly hostId: string;
}

export function mergeBridgePendingInteractions({
  serverPending,
  sessions,
  pendingApprovalsBySession,
  pendingQuestionsBySession,
  sessionBindings,
  worksById,
  hostId,
}: MergePendingParams): BridgePendingInteractionDto[] {
  const sessionById = new Map<string, SessionItem>();
  for (const s of sessions) {
    sessionById.set(s.id, s);
  }

  const seenApprovalKey = new Set<string>();
  const seenQuestionKey = new Set<string>();
  const seenApprovalSession = new Set<string>();
  const seenQuestionSession = new Set<string>();

  const merged: BridgePendingInteractionDto[] = [];

  for (const item of serverPending) {
    const sid = item.source.subagentId ?? item.source.sessionId;
    if (item.payload.kind === "approval" && sid) {
      seenApprovalKey.add(`${sid}:${item.payload.requestId}`);
      seenApprovalSession.add(sid);
      merged.push(item);
      continue;
    }
    if (
      (item.payload.kind === "choice" || item.payload.kind === "form") &&
      sid
    ) {
      const liveQ = pendingQuestionsBySession[sid];
      if (
        liveQ &&
        item.payload.kind === "choice" &&
        (item.payload.requestId === "live" || item.payload.requestId === liveQ.id)
      ) {
        seenQuestionKey.add(`${sid}:${liveQ.id}`);
        seenQuestionSession.add(sid);
        if (liveQ.mode === "form" && liveQ.schema) {
          merged.push({
            ...item,
            kind: "session_elicitation",
            prompt: liveQ.title ?? liveQ.message ?? liveQ.prompt ?? item.prompt,
            payload: {
              kind: "form",
              requestId: liveQ.id,
              ...(liveQ.title ? { title: liveQ.title } : {}),
              ...(liveQ.message ? { message: liveQ.message } : {}),
              schema: liveQ.schema as unknown as Readonly<Record<string, unknown>>,
            },
            actions: [
              { id: "accept", label: "提交信息", style: "primary" },
              { id: "decline", label: "跳过", style: "secondary" },
            ],
          });
        } else {
          const mergedOptions =
            liveQ.options.length > 0 ? liveQ.options : item.payload.options;
          const mergedQuestions =
            liveQ.questions && liveQ.questions.length > 0
              ? liveQ.questions
              : item.payload.questions;
          const mergedHeader = liveQ.header ?? item.payload.header;
          const mergedDetail = liveQ.detail ?? item.payload.detail;
          const mergedMultiSelect =
            liveQ.multiSelect !== undefined
              ? liveQ.multiSelect
              : item.payload.multiSelect;
          const mergedUrl = liveQ.url ?? item.payload.url;
          const mergedAwaitingExternal =
            liveQ.awaitingExternal !== undefined
              ? liveQ.awaitingExternal
              : item.payload.awaitingExternal;
          merged.push({
            ...item,
            kind: liveQ.mode === "url" ? "session_elicitation" : "session_question",
            prompt: liveQ.prompt || liveQ.message || liveQ.title || item.prompt,
            payload: {
              kind: "choice",
              requestId: liveQ.id,
              prompt: liveQ.prompt || liveQ.message || liveQ.title || item.prompt,
              ...(mergedHeader ? { header: mergedHeader } : {}),
              ...(mergedDetail ? { detail: mergedDetail } : {}),
              ...(mergedMultiSelect !== undefined
                ? { multiSelect: mergedMultiSelect }
                : {}),
              ...(mergedOptions && mergedOptions.length > 0
                ? { options: mergedOptions }
                : {}),
              ...(mergedQuestions && mergedQuestions.length > 0
                ? { questions: mergedQuestions }
                : {}),
              ...(mergedUrl ? { url: mergedUrl } : {}),
              ...(mergedAwaitingExternal !== undefined
                ? { awaitingExternal: mergedAwaitingExternal }
                : {}),
            },
            actions:
              liveQ.mode === "url"
                ? [
                    { id: "open_url", label: "打开确认链接", style: "primary" },
                    { id: "cancel", label: "取消", style: "secondary" },
                  ]
                : [{ id: "reply", label: "发送回复", style: "primary" }],
          });
        }
        continue;
      }
      seenQuestionKey.add(`${sid}:${item.payload.requestId}`);
      seenQuestionSession.add(sid);
      merged.push(item);
      continue;
    }
    merged.push(item);
  }

  const buildSessionSource = (session: SessionItem) => {
    const isSub = session.origin === "subagent";
    const parent =
      isSub && session.parentSessionId
        ? sessionById.get(session.parentSessionId)
        : undefined;
    const boundWorkId =
      sessionBindings[session.id] ??
      (isSub && session.parentSessionId
        ? sessionBindings[session.parentSessionId]
        : undefined);
    const boundWork = boundWorkId ? worksById.get(boundWorkId) : undefined;
    return {
      ...(session.project ? { workspaceLabel: session.project } : {}),
      ...(boundWork ? { workId: boundWork.id, workTitle: boundWork.title } : {}),
      sessionId: isSub ? (session.parentSessionId ?? session.id) : session.id,
      ...(isSub
        ? {
            sessionTitle: parent?.title ?? session.title,
            subagentId: session.id,
            subagentTitle: session.subagentLabel ?? session.subagentName ?? session.title,
          }
        : { sessionTitle: session.title }),
    };
  };

  for (const [sid, approval] of Object.entries(pendingApprovalsBySession)) {
    const session = sessionById.get(sid);
    if (!session || session.archived) continue;
    if (hostId && session.hostId !== hostId) continue;
    if (seenApprovalKey.has(`${sid}:${approval.id}`) || seenApprovalSession.has(sid)) {
      continue;
    }
    const source = buildSessionSource(session);
    merged.push({
      id: `live:approval:${sid}:${approval.id}`,
      kind: "session_approval",
      source,
      blocking: true,
      prompt:
        approval.reason?.trim() ||
        `助手请求执行 ${formatApprovalToolName(approval.toolName) || approval.toolName}`,
      impact: approval.command
        ? `准备执行：${approval.command}`
        : source.workTitle
          ? `对话已暂停，确认后继续推进「${source.workTitle}」`
          : "当前对话已暂停，等待你的确认",
      payload: {
        kind: "approval",
        requestId: approval.id,
        toolName: approval.toolName,
        ...(approval.command ? { command: approval.command } : {}),
        ...(approval.reason ? { reason: approval.reason } : {}),
        riskLevel: approval.riskLevel,
      },
      actions: [
        { id: "allow_once", label: "允许本次", style: "primary" },
        ...(approval.riskLevel !== "destructive"
          ? [{ id: "allow_session", label: "本对话允许", style: "secondary" as const }]
          : []),
        { id: "deny", label: "拒绝", style: "danger" },
      ],
      createdAt: approval.receivedAtMs
        ? new Date(approval.receivedAtMs).toISOString()
        : new Date().toISOString(),
    });
  }

  for (const [sid, question] of Object.entries(pendingQuestionsBySession)) {
    const session = sessionById.get(sid);
    if (!session || session.archived) continue;
    if (hostId && session.hostId !== hostId) continue;
    if (seenQuestionKey.has(`${sid}:${question.id}`) || seenQuestionSession.has(sid)) {
      continue;
    }
    const source = buildSessionSource(session);
    const createdAt = question.receivedAtMs
      ? new Date(question.receivedAtMs).toISOString()
      : new Date().toISOString();

    if (question.mode === "form" && question.schema) {
      merged.push({
        id: `live:question:${sid}:${question.id}`,
        kind: "session_elicitation",
        source,
        blocking: true,
        prompt: question.title ?? question.message ?? question.prompt ?? "助手需要你补充信息",
        impact: source.workTitle
          ? `对话已暂停，补充信息后继续推进「${source.workTitle}」`
          : "当前对话已暂停，等待你补充表单信息",
        payload: {
          kind: "form",
          requestId: question.id,
          ...(question.title ? { title: question.title } : {}),
          ...(question.message ? { message: question.message } : {}),
          schema: question.schema as unknown as Readonly<Record<string, unknown>>,
        },
        actions: [
          { id: "accept", label: "提交信息", style: "primary" },
          { id: "decline", label: "跳过", style: "secondary" },
        ],
        createdAt,
      });
    } else {
      const isUrl = question.mode === "url";
      merged.push({
        id: `live:question:${sid}:${question.id}`,
        kind: isUrl ? "session_elicitation" : "session_question",
        source,
        blocking: true,
        prompt: question.prompt || question.message || question.title || "助手等待你的回复",
        impact: source.workTitle
          ? `对话已暂停，回复后继续推进「${source.workTitle}」`
          : "当前对话已暂停，等待你的回复",
        payload: {
          kind: "choice",
          requestId: question.id,
          prompt: question.prompt || question.message || question.title || "请选择处理方式",
          ...(question.header ? { header: question.header } : {}),
          ...(question.detail ? { detail: question.detail } : {}),
          ...(question.multiSelect !== undefined
            ? { multiSelect: question.multiSelect }
            : {}),
          ...(question.options.length > 0 ? { options: question.options } : {}),
          ...(question.questions && question.questions.length > 0
            ? { questions: question.questions }
            : {}),
          ...(question.url ? { url: question.url } : {}),
          ...(question.awaitingExternal !== undefined
            ? { awaitingExternal: question.awaitingExternal }
            : {}),
        },
        actions: isUrl
          ? [
              { id: "open_url", label: "打开确认链接", style: "primary" },
              { id: "cancel", label: "取消", style: "secondary" },
            ]
          : [{ id: "reply", label: "发送回复", style: "primary" }],
        createdAt,
      });
    }
  }

  merged.sort((a, b) => {
    if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
    const tsCmp = b.createdAt.localeCompare(a.createdAt);
    if (tsCmp !== 0) return tsCmp;
    return a.id.localeCompare(b.id);
  });

  return merged;
}

export function buildFallbackBridgeResponse(params: {
  readonly works: readonly WorkRecordDto[];
  readonly cardsByWorkId: Readonly<Record<string, WorkGlassBoxCardDto>>;
  readonly graph?: WorkGraphResponse;
  readonly sessions: readonly SessionItem[];
  readonly hostId: string;
}): WorkBridgeResponse {
  const { works, cardsByWorkId, graph, sessions, hostId } = params;
  const hostSessions = sessions.filter((s) => !s.archived && (!hostId || s.hostId === hostId));
  const runningSessions = hostSessions.filter(
    (s) => s.origin !== "subagent" && s.status === "running",
  ).length;
  const runningSubagents = hostSessions.filter(
    (s) => s.origin === "subagent" && s.status === "running",
  ).length;

  const activeWorks = works.filter(
    (w) => w.status !== "superseded" && w.status !== "composted",
  );
  const worksById = new Map<WorkId, WorkRecordDto>(activeWorks.map((w) => [w.id, w]));
  const edges = (graph?.edges ?? []).filter(
    (e) =>
      (e.kind === "blocks" || e.kind === "supersedes" || e.kind === "contradicts") &&
      worksById.has(e.fromId) &&
      worksById.has(e.toId),
  );

  const makeFallbackCard = (work: WorkRecordDto): WorkGlassBoxCardDto => {
    const existing = cardsByWorkId[work.id];
    if (existing) return existing;
    return {
      cardId: `crd_${work.id}`,
      workId: work.id,
      kind: work.status === "review" ? "review" : "decision",
      attentionLevel: "L0",
      createdAt: work.updatedAt,
      l1: {
        badge: BRIDGE_STATUS_LABEL[work.status],
        title: work.title,
        deltaLine: work.summary,
        risk: "low",
        reversible: true,
        intentionalFriction: false,
        confidence: 0.85,
        actions: [],
      },
      l2: {
        rationale: work.livingSpec,
        rejectedOptions: [],
        semanticDiffChunks: [],
        testProofs: [],
        seamfulBlindspots: [],
      },
      l3: {
        artifactRefs: [],
        runIds: [],
        eventSeqRange: [0, 0],
      },
    };
  };

  const toNode = (work: WorkRecordDto): WorkBridgeNodeDto => {
    const workspaces = extractWorkWorkspaces(work);
    const doneMap =
      work.traits.acceptanceDone && typeof work.traits.acceptanceDone === "object"
        ? (work.traits.acceptanceDone as Readonly<Record<string, unknown>>)
        : {};
    const doneCount = work.acceptance.filter((a) => doneMap[a] === true).length;
    return {
      work,
      card: makeFallbackCard(work),
      mount: null,
      workspaceLabel: workspaces[0] ?? null,
      workspaces,
      subtaskProgress: { done: doneCount, total: work.acceptance.length },
      boundSessions: [] as readonly WorkBridgeSessionSummaryDto[],
      activeSubagents: [] as readonly WorkBridgeSubagentSummaryDto[],
    };
  };

  const adj = new Map<WorkId, Set<WorkId>>();
  for (const e of edges) {
    if (!adj.has(e.fromId)) adj.set(e.fromId, new Set());
    if (!adj.has(e.toId)) adj.set(e.toId, new Set());
    adj.get(e.fromId)!.add(e.toId);
    adj.get(e.toId)!.add(e.fromId);
  }

  const visited = new Set<WorkId>();
  const connectedClusters: WorkBridgeClusterDto[] = [];
  const standaloneWorks: WorkBridgeNodeDto[] = [];

  for (const work of activeWorks) {
    if (visited.has(work.id)) continue;
    const neighbors = adj.get(work.id);
    if (!neighbors || neighbors.size === 0) {
      visited.add(work.id);
      standaloneWorks.push(toNode(work));
      continue;
    }
    const comp: WorkRecordDto[] = [];
    const q: WorkId[] = [work.id];
    visited.add(work.id);
    while (q.length > 0) {
      const cur = q.shift()!;
      const rec = worksById.get(cur);
      if (rec) comp.push(rec);
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          q.push(nxt);
        }
      }
    }
    const compSet = new Set(comp.map((w) => w.id));
    const nodes = comp.map(toNode);
    const compEdges = edges.filter((e) => compSet.has(e.fromId) && compSet.has(e.toId));
    const workspaces = Array.from(new Set(nodes.flatMap((n) => n.workspaces)));
    connectedClusters.push({
      id: `cluster:${comp[0]!.id}`,
      title: comp[0]!.title,
      nodes,
      edges: compEdges,
      workspaces,
      subtaskProgress: {
        done: comp.filter((w) => w.status === "done").length,
        total: comp.length,
      },
      boundSessions: [],
      activeSubagents: [],
    });
  }

  const pendingInteractions: BridgePendingInteractionDto[] = [];
  for (const w of activeWorks) {
    const card = makeFallbackCard(w);
    if (card.kind === "conflict") {
      pendingInteractions.push({
        id: `fallback:conflict:${w.id}`,
        kind: "work_conflict",
        source: {
          ...(w.projectKey ? { workspaceLabel: w.projectKey } : {}),
          workId: w.id,
          workTitle: w.title,
        },
        blocking: true,
        prompt: `「${w.title}」存在方案分歧，需要你决定保留方向`,
        impact: "确认方向后即可解除暂停并继续推进",
        payload: { kind: "compare", card },
        actions: [
          { id: "supersede_peer", label: "采用当前方案", style: "primary", requiresConfirmation: true },
          { id: "keep_both", label: "保留双方", style: "secondary", requiresConfirmation: true },
        ],
        createdAt: w.updatedAt,
      });
    } else if (w.status === "review") {
      pendingInteractions.push({
        id: `fallback:review:${w.id}`,
        kind: "work_review",
        source: {
          ...(w.projectKey ? { workspaceLabel: w.projectKey } : {}),
          workId: w.id,
          workTitle: w.title,
        },
        blocking: false,
        prompt: `「${w.title}」已完成阶段成果，等待你确认`,
        impact: "可按你的节奏随时确认，不阻塞当前对话",
        payload: { kind: "review", card },
        actions: [
          { id: "approve", label: "确认完成", style: "primary" },
          { id: "redirect", label: "提出修改意见", style: "secondary" },
        ],
        createdAt: w.updatedAt,
      });
    }
  }

  const wsSet = new Set<string>();
  for (const w of activeWorks) {
    for (const ws of extractWorkWorkspaces(w)) wsSet.add(ws);
  }

  return {
    ok: true,
    supported: true,
    schemaVersion: 1,
    telemetry: {
      runningSessions,
      runningSubagents,
      pendingBlockingCount: pendingInteractions.filter((p) => p.blocking).length,
      pendingAsyncCount: pendingInteractions.filter((p) => !p.blocking).length,
      autoCompletedRecentCount: works.filter((w) => w.status === "done").length,
      activeWorkspacesCount: wsSet.size,
      generatedAt: new Date().toISOString(),
    },
    pendingInteractions,
    connectedClusters,
    standaloneWorks,
    recentAutonomousFeed: [],
    sessionBindings: {},
    coordinatorSessions: {},
    installedPacks: DEFAULT_CAPABILITY_PACKS,
  };
}

export interface CausalGraphPositionedNode {
  readonly node: WorkBridgeNodeDto;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly col: number;
}

export interface CausalGraphPositionedEdge {
  readonly key: string;
  readonly fromId: WorkId;
  readonly toId: WorkId;
  readonly kind: "dependency" | "alternative";
  readonly path: string;
  readonly label?: string;
}

export interface CausalGraphLayout {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly CausalGraphPositionedNode[];
  readonly edges: readonly CausalGraphPositionedEdge[];
  readonly unconnected: readonly WorkBridgeNodeDto[];
}

export function computeCausalGraphLayout(
  clusters: readonly WorkBridgeClusterDto[],
  standaloneWorks: readonly WorkBridgeNodeDto[],
  extraArchivedWorks: readonly WorkRecordDto[],
  extraEdges: readonly WorkEdgeDto[],
  includeArchived: boolean,
): CausalGraphLayout {
  const nodeMap = new Map<WorkId, WorkBridgeNodeDto>();
  for (const cluster of clusters) {
    for (const node of cluster.nodes) {
      nodeMap.set(node.work.id, node);
    }
  }
  for (const node of standaloneWorks) {
    if (!nodeMap.has(node.work.id)) {
      nodeMap.set(node.work.id, node);
    }
  }
  if (includeArchived) {
    for (const w of extraArchivedWorks) {
      if (nodeMap.has(w.id)) continue;
      const workspaces = extractWorkWorkspaces(w);
      nodeMap.set(w.id, {
        work: w,
        card: {
          cardId: `crd_${w.id}`,
          workId: w.id,
          kind: "decision",
          attentionLevel: "L0",
          createdAt: w.updatedAt,
          l1: {
            badge: BRIDGE_STATUS_LABEL[w.status],
            title: w.title,
            deltaLine: w.summary,
            risk: "low",
            reversible: true,
            intentionalFriction: false,
            confidence: 0.8,
            actions: [],
          },
          l2: {
            rationale: w.livingSpec,
            rejectedOptions: [],
            semanticDiffChunks: [],
            testProofs: [],
            seamfulBlindspots: [],
          },
          l3: { artifactRefs: [], runIds: [], eventSeqRange: [0, 0] },
        },
        mount: null,
        workspaceLabel: workspaces[0] ?? null,
        workspaces,
        subtaskProgress: { done: 0, total: 0 },
        boundSessions: [],
        activeSubagents: [],
      });
    }
  }

  const visibleNodeMap = new Map<WorkId, WorkBridgeNodeDto>();
  for (const [id, node] of nodeMap) {
    const isArchived =
      node.work.status === "superseded" || node.work.status === "composted";
    if (!includeArchived && isArchived) continue;
    visibleNodeMap.set(id, node);
  }

  // Strictly 2 causal edge types: solid 'blocks' (dependency) and dashed 'supersedes' | 'contradicts' (alternative)
  const rawEdges: WorkEdgeDto[] = [];
  const edgeKeys = new Set<string>();
  const addEdgeIfValid = (e: WorkEdgeDto) => {
    if (e.kind !== "blocks" && e.kind !== "supersedes" && e.kind !== "contradicts") {
      return;
    }
    if (!visibleNodeMap.has(e.fromId) || !visibleNodeMap.has(e.toId)) return;
    if (e.fromId === e.toId) return;
    const key = `${e.fromId}|${e.kind}|${e.toId}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    rawEdges.push(e);
  };

  for (const cluster of clusters) {
    for (const e of cluster.edges) addEdgeIfValid(e);
  }
  for (const e of extraEdges) addEdgeIfValid(e);

  const connectedIds = new Set<WorkId>();
  for (const e of rawEdges) {
    connectedIds.add(e.fromId);
    connectedIds.add(e.toId);
  }

  const unconnected: WorkBridgeNodeDto[] = [];
  const connectedNodes: WorkBridgeNodeDto[] = [];
  for (const node of visibleNodeMap.values()) {
    if (connectedIds.has(node.work.id)) connectedNodes.push(node);
    else unconnected.push(node);
  }

  if (connectedNodes.length === 0) {
    return {
      width: 480,
      height: 180,
      nodes: [],
      edges: [],
      unconnected,
    };
  }

  // Topological column assignment (cycle-safe)
  const inDegree = new Map<WorkId, number>();
  const outMap = new Map<WorkId, WorkId[]>();
  for (const n of connectedNodes) {
    inDegree.set(n.work.id, 0);
    outMap.set(n.work.id, []);
  }
  for (const e of rawEdges) {
    outMap.get(e.fromId)!.push(e.toId);
    inDegree.set(e.toId, (inDegree.get(e.toId) ?? 0) + 1);
  }

  const colById = new Map<WorkId, number>();
  const queue: WorkId[] = [];
  for (const n of connectedNodes) {
    if ((inDegree.get(n.work.id) ?? 0) === 0) {
      queue.push(n.work.id);
      colById.set(n.work.id, 0);
    }
  }

  let processed = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    processed += 1;
    const curCol = colById.get(cur) ?? 0;
    for (const next of outMap.get(cur) ?? []) {
      const nextCol = Math.max(colById.get(next) ?? 0, curCol + 1);
      colById.set(next, nextCol);
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        queue.push(next);
      }
    }
  }

  if (processed < connectedNodes.length) {
    for (const n of connectedNodes) {
      if (!colById.has(n.work.id)) {
        colById.set(n.work.id, 0);
      }
    }
  }

  const cols = new Map<number, WorkBridgeNodeDto[]>();
  let maxCol = 0;
  for (const n of connectedNodes) {
    const col = colById.get(n.work.id) ?? 0;
    if (col > maxCol) maxCol = col;
    const list = cols.get(col) ?? [];
    list.push(n);
    cols.set(col, list);
  }

  const NODE_W = 216;
  const NODE_H = 74;
  const COL_GAP = 72;
  const ROW_GAP = 22;
  const PAD_X = 24;
  const PAD_Y = 24;

  const positioned: CausalGraphPositionedNode[] = [];
  const posById = new Map<WorkId, CausalGraphPositionedNode>();
  let maxRows = 1;

  for (let c = 0; c <= maxCol; c += 1) {
    const list = cols.get(c) ?? [];
    if (list.length > maxRows) maxRows = list.length;
    list.forEach((node, rowIdx) => {
      const p: CausalGraphPositionedNode = {
        node,
        col: c,
        x: PAD_X + c * (NODE_W + COL_GAP),
        y: PAD_Y + rowIdx * (NODE_H + ROW_GAP),
        width: NODE_W,
        height: NODE_H,
      };
      positioned.push(p);
      posById.set(node.work.id, p);
    });
  }

  const positionedEdges: CausalGraphPositionedEdge[] = [];
  for (const e of rawEdges) {
    const from = posById.get(e.fromId);
    const to = posById.get(e.toId);
    if (!from || !to) continue;
    const isForward = to.x >= from.x;
    const x1 = isForward ? from.x + from.width : from.x;
    const y1 = from.y + from.height / 2;
    const x2 = isForward ? to.x : to.x + to.width;
    const y2 = to.y + to.height / 2;
    const dx = Math.max(36, Math.abs(x2 - x1) * 0.45);
    const cx1 = isForward ? x1 + dx : x1 - dx;
    const cx2 = isForward ? x2 - dx : x2 + dx;
    const path = `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`;
    positionedEdges.push({
      key: `${e.fromId}|${e.kind}|${e.toId}`,
      fromId: e.fromId,
      toId: e.toId,
      kind: e.kind === "blocks" ? "dependency" : "alternative",
      path,
      ...(e.kind === "contradicts"
        ? { label: "冲突" }
        : e.kind === "supersedes"
          ? { label: "替代" }
          : {}),
    });
  }

  const width = Math.max(520, PAD_X * 2 + (maxCol + 1) * NODE_W + maxCol * COL_GAP);
  const height = Math.max(220, PAD_Y * 2 + maxRows * NODE_H + (maxRows - 1) * ROW_GAP);

  return {
    width,
    height,
    nodes: positioned,
    edges: positionedEdges,
    unconnected,
  };
}

export function collectHostWorkMap(
  hostState: WorkHostSnapshotState | undefined,
): Map<WorkId, WorkRecordDto> {
  const map = new Map<WorkId, WorkRecordDto>();
  if (!hostState) return map;
  for (const w of hostState.works ?? []) {
    map.set(w.id, w);
  }
  if (hostState.bridge) {
    for (const c of hostState.bridge.connectedClusters) {
      for (const n of c.nodes) map.set(n.work.id, n.work);
    }
    for (const n of hostState.bridge.standaloneWorks) {
      map.set(n.work.id, n.work);
    }
  }
  return map;
}

export function computeUnifiedPendingCount(
  snapshot: Pick<
    DesktopSnapshot,
    | "hosts"
    | "hiddenHostIds"
    | "sessions"
    | "pendingApprovalsBySession"
    | "pendingQuestionsBySession"
    | "workByNode"
  >,
): number {
  const hiddenSet = new Set(snapshot.hiddenHostIds ?? []);
  const visibleHosts = (snapshot.hosts ?? []).filter(
    (h) => !hiddenSet.has(h.id) && h.lifecycle !== "hidden",
  );
  const accountedSessionIds = new Set<string>();
  let total = 0;

  for (const host of visibleHosts) {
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
      total += merged.length;
      continue;
    }

    if (hostWork?.status === "ready" && hostWork.digest) {
      total +=
        hostWork.digest.conflictCards.length +
        hostWork.digest.pendingReviewCards.length;
    }

    for (const s of hostSessions) {
      if (snapshot.pendingApprovalsBySession[s.id]) total += 1;
      if (snapshot.pendingQuestionsBySession[s.id]) total += 1;
    }
  }

  for (const s of snapshot.sessions) {
    if (s.archived || accountedSessionIds.has(s.id)) continue;
    if (snapshot.pendingApprovalsBySession[s.id]) total += 1;
    if (snapshot.pendingQuestionsBySession[s.id]) total += 1;
  }

  return total;
}
