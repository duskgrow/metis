import type {
  ChiefCancelRequest,
  ChiefConfigRequest,
  ChiefDelegationSummaryDto,
  ChiefMemoryGetResponse,
  ChiefMemorySnapshot,
  ChiefMemoryUpdateRequest,
  ChiefMemoryUpdateResponse,
  ChiefMessageDto,
  ChiefNodeState,
  ChiefRolloverDto,
  ChiefRolloverRequest,
  ChiefSendRequest,
  ChiefThreadDto,
  ChiefTimelineQuery,
  DesktopSnapshot,
  FixtureName,
  HostNode,
  RendererBridge,
} from "./types";

export type MockChiefBridgeMethods = Pick<
  RendererBridge,
  | "loadChiefState"
  | "loadChiefTimeline"
  | "sendChiefMessage"
  | "updateChiefConfig"
  | "cancelChief"
  | "getChiefMemory"
  | "updateChiefMemory"
  | "rolloverChief"
>;

function engineKeyForProvider(provider: string | undefined): string {
  if (!provider) return "dsh";
  const trimmed = provider.trim();
  if (!trimmed) return "dsh";
  return trimmed.startsWith("acp:") ? trimmed : "dsh";
}

function emptyMemorySnapshot(): ChiefMemorySnapshot {
  return {
    schemaVersion: 1,
    userPreferences: [],
    activeDecisions: [],
    openThreads: [],
    recentRolloverDigest: "",
  };
}

function createEmptyChiefThread(nodeId: string, nowIso: string): ChiefThreadDto {
  return {
    id: `chief-${nodeId}`,
    activeSessionId: `chief-ses-${nodeId}-1`,
    activeEngine: "dsh",
    activeProvider: "anthropic",
    activeModel: "claude-sonnet-4-5",
    activeEffort: "medium",
    memorySnapshot: emptyMemorySnapshot(),
    memoryUpdatedAt: null,
    memoryCoveredSeq: 0,
    contextWatermark: 0.04,
    rolloverCount: 0,
    lastWorkEventSeq: 0,
    lastWsCatalogHash: "empty",
    revision: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function createNormalChiefState(
  nodeId: string,
  opts?: { readonly pendingAttentionCount?: number; readonly offlineCached?: boolean },
): ChiefNodeState {
  const baseTime = Date.parse("2026-12-25T01:30:00.000Z");
  const isoAt = (offsetMin: number): string =>
    new Date(baseTime + offsetMin * 60_000).toISOString();
  const threadId = `chief-${nodeId}`;
  const backingSessionId = `chief-ses-${nodeId}-1`;

  const memorySnapshot: ChiefMemorySnapshot = opts?.offlineCached
    ? {
        schemaVersion: 1,
        userPreferences: ["偏好简洁的中文结论与可追溯的文件链接"],
        activeDecisions: [
          {
            workId: "wrk_relay_v2",
            summary: "远端 relay 保持只读缓存回退，断连时不清空本地时间线",
            decidedAt: isoAt(-40),
          },
        ],
        openThreads: [
          {
            topic: "恢复 nix-home SSH 隧道后同步最新检查结果",
            workspace: "relay",
            status: "waiting_host",
          },
        ],
        recentRolloverDigest: "上一段上下文已完成 relay 握手延迟基准分析。",
      }
    : {
        schemaVersion: 1,
        userPreferences: [
          "中文汇报保持克制、清晰，先给结论再列关键依据",
          "跨仓库修改一律委派对应工作区的执行角色完成",
        ],
        activeDecisions: [
          {
            workId: "wrk_chief_ui",
            summary: "Metis Chief 作为全局唯一常驻对话入口，切换引擎时静默延续摘要",
            decidedAt: isoAt(-18),
          },
          {
            workId: "wrk_auth_token",
            summary: "远程 Session Token 有效期收敛至 15 分钟并支持静默续期",
            decidedAt: isoAt(-95),
          },
        ],
        openThreads: [
          {
            topic: "Desktop Phase 3B 界面接入与键盘快捷键验证",
            workId: "wrk_chief_ui",
            childSessionId: "s-1",
            workspace: "metis",
            status: "running",
          },
          {
            topic: "跟进远端构建机 GPU 节点内存峰值",
            workspace: "relay",
            status: "monitoring",
          },
        ],
        recentRolloverDigest:
          "已完成协议层与服务端 8 条 Chief 路由校验，正在推进桌面端桥接与主界面整合。",
      };

  const messages: ChiefMessageDto[] = opts?.offlineCached
    ? [
        {
          seq: 1,
          id: `chief-msg-${nodeId}-1`,
          threadId,
          kind: "user",
          role: "user",
          backingSessionId,
          backingEventSeq: 1,
          turnId: `turn-${nodeId}-1`,
          contentMd: "帮我看一眼 nix-home 上 relay 服务最近一次压测结果。",
          blocks: [],
          meta: {},
          createdAt: isoAt(-25),
        },
        {
          seq: 2,
          id: `chief-msg-${nodeId}-2`,
          threadId,
          kind: "assistant",
          role: "assistant",
          backingSessionId,
          backingEventSeq: 2,
          turnId: `turn-${nodeId}-1`,
          contentMd:
            "离线前最后一次同步显示：`relay` P95 延迟稳定在 **38ms**，重连握手成功率 99.8%。当前节点暂不可达，以下内容以只读缓存保留；节点恢复后我会自动继续同步。",
          blocks: [],
          meta: {},
          createdAt: isoAt(-24),
        },
      ]
    : [
        {
          seq: 1,
          id: `chief-msg-${nodeId}-1`,
          threadId,
          kind: "user",
          role: "user",
          backingSessionId,
          backingEventSeq: 1,
          turnId: `turn-${nodeId}-1`,
          contentMd: "早上好，帮我梳理一下今天 Metis 这边最值得推进的几件事。",
          blocks: [],
          meta: {},
          createdAt: isoAt(-15),
        },
        {
          seq: 2,
          id: `chief-msg-${nodeId}-2`,
          threadId,
          kind: "assistant",
          role: "assistant",
          backingSessionId,
          backingEventSeq: 2,
          turnId: `turn-${nodeId}-1`,
          contentMd:
            "早上好。我已经把各工作区的近况过了一遍，目前主线很清晰：\n\n1. **Desktop Chief 桥接层**：IPC 与长轮询事件流已具备接入条件，可以先合入并验证断线/旧节点降级。\n2. **鉴权续期方案**：还剩一处弱网竞态测试待复核，确认后即可解除冻结。\n\n我已经让执行角色继续跟进桌面端验证，你随时可以插话调整优先级。",
          blocks: [],
          meta: {},
          createdAt: isoAt(-14),
        },
        {
          seq: 3,
          id: `chief-msg-${nodeId}-3`,
          threadId,
          kind: "delegation_card",
          role: "system",
          backingSessionId,
          backingEventSeq: null,
          turnId: null,
          contentMd: "Desktop 桥接实现 · metis — 执行中\n正在验证长轮询去重与旧节点 404 降级路径",
          blocks: [],
          meta: {
            childSessionId: "s-1",
            roleId: "worker",
            roleName: "执行子代理",
            title: "Desktop 桥接实现",
            workspace: "metis",
            status: "running",
            summary: "正在验证长轮询去重与旧节点 404 降级路径",
            level: "L0",
          },
          createdAt: isoAt(-12),
        },
        {
          seq: 4,
          id: `chief-msg-${nodeId}-4`,
          threadId,
          kind: "work_card",
          role: "system",
          backingSessionId,
          backingEventSeq: null,
          turnId: null,
          contentMd: "待审阅 · 统一 Chief 主对话入口与记忆抽屉",
          blocks: [],
          meta: {
            workId: "wrk_chief_ui",
            title: "统一 Chief 主对话入口与记忆抽屉",
            status: "review",
            workspace: "metis",
            level: "L1",
          },
          createdAt: isoAt(-10),
        },
        {
          seq: 5,
          id: `chief-msg-${nodeId}-5`,
          threadId,
          kind: "assistant",
          role: "assistant",
          backingSessionId,
          backingEventSeq: 3,
          turnId: `turn-${nodeId}-2`,
          contentMd:
            "补充一个细节：我在记忆里保留了你「切换模型/引擎时静默延续上下文」的偏好，所以等会如果你切到外部引擎继续聊，我会安静地接上摘要，不会打断当前对话。",
          blocks: [],
          meta: { proactive: true },
          createdAt: isoAt(-6),
        },
      ];

  const activeDelegations: ChiefDelegationSummaryDto[] = opts?.offlineCached
    ? []
    : [
        {
          childSessionId: "s-1",
          roleId: "worker",
          roleName: "执行子代理",
          title: "Desktop 桥接实现",
          workspace: "metis",
          cwd: "~/project/metis",
          workId: "wrk_chief_ui",
          status: "running",
          startedAtMs: Math.min(baseTime - 12 * 60_000, Date.now() - 2 * 60_000 - 18_000),
          lastActivityMs: Math.min(baseTime - 2 * 60_000, Date.now() - 8_000),
          summary: "正在验证长轮询去重与旧节点 404 降级路径",
        },
      ];

  const latestSeq = messages[messages.length - 1]?.seq ?? 0;

  return {
    supported: true,
    hydration: "ready",
    error: null,
    thread: {
      id: threadId,
      activeSessionId: backingSessionId,
      activeEngine: "dsh",
      activeProvider: "anthropic",
      activeModel: "claude-sonnet-4-5",
      activeEffort: "medium",
      memorySnapshot,
      memoryUpdatedAt: isoAt(-10),
      memoryCoveredSeq: latestSeq,
      contextWatermark: opts?.offlineCached ? 0.22 : 0.31,
      rolloverCount: opts?.offlineCached ? 1 : 0,
      lastWorkEventSeq: opts?.offlineCached ? 8 : 24,
      lastWsCatalogHash: "mock-ws-v1",
      revision: opts?.offlineCached ? 3 : 5,
      createdAt: isoAt(-180),
      updatedAt: isoAt(-6),
    },
    status: "idle",
    messages,
    hasMoreBefore: false,
    latestSeq,
    latestEventSeq: latestSeq,
    liveTurn: null,
    activeDelegations,
    pendingAttentionCount: opts?.pendingAttentionCount ?? 0,
    recentRollovers: [],
  };
}

export function buildMockChiefByNode(
  fixture: FixtureName,
  hosts: readonly HostNode[],
): Record<string, ChiefNodeState> {
  const nowIso = "2026-12-25T01:30:00.000Z";
  const result: Record<string, ChiefNodeState> = {};

  for (const host of hosts) {
    if (fixture === "hydrating") {
      result[host.id] = {
        supported: true,
        hydration: "loading",
        error: null,
        thread: null,
        status: "idle",
        messages: [],
        hasMoreBefore: false,
        latestSeq: 0,
        latestEventSeq: 0,
        liveTurn: null,
        activeDelegations: [],
        pendingAttentionCount: 0,
        recentRollovers: [],
      };
      continue;
    }

    if (fixture === "empty") {
      result[host.id] = {
        supported: true,
        hydration: "ready",
        error: null,
        thread: createEmptyChiefThread(host.id, nowIso),
        status: "idle",
        messages: [],
        hasMoreBefore: false,
        latestSeq: 0,
        latestEventSeq: 0,
        liveTurn: null,
        activeDelegations: [],
        pendingAttentionCount: 0,
        recentRollovers: [],
      };
      continue;
    }

    if (fixture === "offline" && host.id === "nix-home") {
      result[host.id] = createNormalChiefState(host.id, {
        offlineCached: true,
      });
      continue;
    }

    const baseState = createNormalChiefState(host.id, {
      pendingAttentionCount:
        (fixture === "approval" || fixture === "question") && host.isLocal
          ? 1
          : 0,
    });
    if (fixture === "approval" && host.isLocal && baseState.thread) {
      const approvalMsg: ChiefMessageDto = {
        seq: baseState.latestSeq + 1,
        id: `chief-msg-${host.id}-ap-1`,
        threadId: baseState.thread.id,
        kind: "approval_card",
        role: "system",
        backingSessionId: baseState.thread.activeSessionId,
        backingEventSeq: null,
        turnId: null,
        contentMd: "该命令将不可逆丢弃本地未提交改动并清空缓存目录。",
        blocks: [],
        meta: {
          approvalId: "ap-1",
          sessionId: "s-1",
          title: "执行高风险命令审批",
          command: "git reset --hard origin/main && rm -rf .metis-dev/cache",
          riskLevel: "destructive",
        },
        createdAt: "2026-12-25T01:28:00.000Z",
      };
      result[host.id] = {
        ...baseState,
        messages: [...baseState.messages, approvalMsg],
        latestSeq: approvalMsg.seq,
        latestEventSeq: approvalMsg.seq,
      };
      continue;
    }
    if (fixture === "question" && host.isLocal && baseState.thread) {
      const questionMsg: ChiefMessageDto = {
        seq: baseState.latestSeq + 1,
        id: `chief-msg-${host.id}-q-1`,
        threadId: baseState.thread.id,
        kind: "approval_card",
        role: "system",
        backingSessionId: baseState.thread.activeSessionId,
        backingEventSeq: null,
        turnId: null,
        contentMd: "",
        blocks: [],
        meta: {
          cardKind: "question",
          questionId: "q-1",
          sessionId: "s-1",
          title: "检测到当前工作区存在未提交改动，新建会话应基于哪种策略初始化分支？",
        },
        createdAt: "2026-12-25T01:28:00.000Z",
      };
      result[host.id] = {
        ...baseState,
        messages: [...baseState.messages, questionMsg],
        latestSeq: questionMsg.seq,
        latestEventSeq: questionMsg.seq,
      };
      continue;
    }
    result[host.id] = baseState;
  }

  return result;
}

export function createMockChiefActions(
  state: DesktopSnapshot,
  emit: () => void,
): MockChiefBridgeMethods {
  let msgCounter = 100;
  let rolloverCounter = 1;

  const ensureNodeState = (nodeId: string): ChiefNodeState => {
    if (!state.chiefByNode) state.chiefByNode = {};
    let entry = state.chiefByNode[nodeId];
    if (!entry) {
      const nowIso = new Date().toISOString();
      entry = {
        supported: true,
        hydration: "ready",
        error: null,
        thread: createEmptyChiefThread(nodeId, nowIso),
        status: "idle",
        messages: [],
        hasMoreBefore: false,
        latestSeq: 0,
        latestEventSeq: 0,
        liveTurn: null,
        activeDelegations: [],
        pendingAttentionCount: 0,
        recentRollovers: [],
      };
      state.chiefByNode[nodeId] = entry;
    }
    return entry;
  };

  const isHostOffline = (nodeId: string): boolean => {
    const host = state.hosts.find((h) => h.id === nodeId);
    return Boolean(host && host.status === "offline");
  };

  const appendRolloverRecord = (
    nodeId: string,
    reason: ChiefRolloverDto["reason"],
    nextProvider: string | null,
    nextModel: string | null,
    nextEffort: string | null,
    markerText: string,
  ): { readonly thread: ChiefThreadDto; readonly rollover: ChiefRolloverDto } => {
    const cur = ensureNodeState(nodeId);
    const nowIso = new Date().toISOString();
    const prevThread = cur.thread ?? createEmptyChiefThread(nodeId, nowIso);
    const nextEngine = nextProvider
      ? engineKeyForProvider(nextProvider)
      : prevThread.activeEngine;
    const rolloverId = `rollover-${nodeId}-${++rolloverCounter}`;
    const toSessionId = `chief-ses-${nodeId}-${prevThread.rolloverCount + 2}`;
    const tailMessageSeq = cur.latestSeq;

    const rollover: ChiefRolloverDto = {
      id: rolloverId,
      threadId: prevThread.id,
      fromSessionId: prevThread.activeSessionId,
      toSessionId,
      fromEngine: prevThread.activeEngine,
      toEngine: nextEngine,
      fromModel: prevThread.activeModel,
      toModel: nextModel,
      reason,
      watermarkAtRollover: prevThread.contextWatermark,
      summaryArtifactId: null,
      memorySnapshot: structuredClone(prevThread.memorySnapshot),
      tailMessageSeq,
      createdAt: nowIso,
    };

    const nextSeq = cur.latestSeq + 1;
    const markerMsg: ChiefMessageDto = {
      seq: nextSeq,
      id: `chief-rollover-msg-${rolloverId}`,
      threadId: prevThread.id,
      kind: "rollover_marker",
      role: "system",
      backingSessionId: toSessionId,
      backingEventSeq: null,
      turnId: null,
      contentMd: markerText,
      blocks: [],
      meta: {
        reason,
        fromEngine: prevThread.activeEngine,
        toEngine: nextEngine,
        fromModel: prevThread.activeModel,
        toModel: nextModel,
      },
      createdAt: nowIso,
    };

    const thread: ChiefThreadDto = {
      ...prevThread,
      activeSessionId: toSessionId,
      activeEngine: nextEngine,
      activeProvider: nextProvider,
      activeModel: nextModel,
      activeEffort: nextEffort,
      contextWatermark: 0.08,
      rolloverCount: prevThread.rolloverCount + 1,
      revision: prevThread.revision + 1,
      updatedAt: nowIso,
    };

    state.chiefByNode![nodeId] = {
      ...cur,
      supported: true,
      hydration: "ready",
      error: null,
      thread,
      status: "idle",
      liveTurn: null,
      messages: [...cur.messages, markerMsg],
      latestSeq: nextSeq,
      latestEventSeq: cur.latestEventSeq + 1,
      recentRollovers: [rollover, ...(cur.recentRollovers ?? [])].slice(0, 20),
    };

    return { thread, rollover };
  };

  return {
    async loadChiefState(nodeId: string): Promise<void> {
      const cur = ensureNodeState(nodeId);
      if (isHostOffline(nodeId)) {
        emit();
        return;
      }
      if (!cur.thread) {
        state.chiefByNode![nodeId] = {
          ...cur,
          supported: true,
          hydration: "ready",
          error: null,
          thread: createEmptyChiefThread(nodeId, new Date().toISOString()),
        };
      } else if (cur.hydration !== "ready") {
        state.chiefByNode![nodeId] = {
          ...cur,
          supported: true,
          hydration: "ready",
          error: null,
        };
      }
      emit();
    },

    async loadChiefTimeline(
      nodeId: string,
      _query?: ChiefTimelineQuery,
    ): Promise<void> {
      const cur = ensureNodeState(nodeId);
      if (!isHostOffline(nodeId) && cur.hydration !== "ready") {
        state.chiefByNode![nodeId] = {
          ...cur,
          supported: true,
          hydration: "ready",
          error: null,
        };
      }
      emit();
    },

    async sendChiefMessage(nodeId: string, req: ChiefSendRequest) {
      const hasRich =
        (Array.isArray(req.attachments) && req.attachments.length > 0) ||
        (Array.isArray(req.resourceLinks) && req.resourceLinks.length > 0) ||
        (Array.isArray(req.contentParts) && req.contentParts.length > 0);
      if (!req.text.trim() && !hasRich) {
        return { ok: false, error: "请输入消息内容或添加附件" };
      }
      if (isHostOffline(nodeId)) {
        return { ok: false, error: "当前节点离线，仅支持只读查看历史记录" };
      }
      const cur = ensureNodeState(nodeId);
      const nowIso = new Date().toISOString();
      const thread = cur.thread ?? createEmptyChiefThread(nodeId, nowIso);
      const idempotencyKey = req.idempotencyKey?.trim();
      if (idempotencyKey) {
        const dup = cur.messages.find(
          (m) =>
            m.kind === "user" && m.meta.idempotencyKey === idempotencyKey,
        );
        if (dup) {
          return { ok: true, message: structuredClone(dup) };
        }
      }

      const userSeq = cur.latestSeq + 1;
      const assistantSeq = userSeq + 1;
      const turnId = `mock-chief-turn-${++msgCounter}`;
      const userMsg: ChiefMessageDto = {
        seq: userSeq,
        id: `chief-msg-${nodeId}-${userSeq}`,
        threadId: thread.id,
        kind: "user",
        role: "user",
        backingSessionId: thread.activeSessionId,
        backingEventSeq: userSeq,
        turnId,
        contentMd: req.text,
        blocks: [],
        meta: {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(req.viewportHint ? { viewportHint: req.viewportHint } : {}),
        },
        createdAt: nowIso,
      };

      const hintWorkspace = req.viewportHint?.workspace?.trim();
      const hintWork = req.viewportHint?.workTitle?.trim();
      const contextLead = hintWork
        ? `我已结合当前事项「${hintWork}」整理好了思路：`
        : hintWorkspace
          ? `我已结合当前工作区「${hintWorkspace}」的近况梳理好安排：`
          : "收到，我来帮你统筹这件事：";
      const assistantMsg: ChiefMessageDto = {
        seq: assistantSeq,
        id: `chief-msg-${nodeId}-${assistantSeq}`,
        threadId: thread.id,
        kind: "assistant",
        role: "assistant",
        backingSessionId: thread.activeSessionId,
        backingEventSeq: assistantSeq,
        turnId,
        contentMd: `${contextLead}\n\n我会先核对相关进展与未决约束，保持当前上下文清爽；如果需要改动代码，我会委派对应工作区的执行角色处理并把结果摘要带回给你。`,
        blocks: [],
        meta: {},
        createdAt: new Date(Date.now() + 10).toISOString(),
      };

      state.chiefByNode![nodeId] = {
        ...cur,
        supported: true,
        hydration: "ready",
        error: null,
        thread: {
          ...thread,
          contextWatermark: Math.min(0.95, thread.contextWatermark + 0.04),
          updatedAt: assistantMsg.createdAt,
        },
        status: "idle",
        liveTurn: null,
        messages: [...cur.messages, userMsg, assistantMsg],
        latestSeq: assistantSeq,
        latestEventSeq: cur.latestEventSeq + 2,
      };
      emit();
      return { ok: true, message: structuredClone(userMsg) };
    },

    async updateChiefConfig(nodeId: string, req: ChiefConfigRequest) {
      if (isHostOffline(nodeId)) {
        return { ok: false, error: "当前节点离线，仅支持只读查看历史记录" };
      }
      const cur = ensureNodeState(nodeId);
      const nowIso = new Date().toISOString();
      const prevThread = cur.thread ?? createEmptyChiefThread(nodeId, nowIso);
      const nextProvider =
        req.provider !== undefined
          ? req.provider.trim() || prevThread.activeProvider
          : prevThread.activeProvider;
      const nextModel =
        req.model !== undefined
          ? req.model.trim() || prevThread.activeModel
          : prevThread.activeModel;
      const nextEffort =
        req.effort !== undefined
          ? req.effort.trim() || prevThread.activeEffort
          : prevThread.activeEffort;
      const prevEngine = prevThread.activeEngine ?? engineKeyForProvider(prevThread.activeProvider ?? undefined);
      const nextEngine = nextProvider
        ? engineKeyForProvider(nextProvider)
        : prevEngine;

      if (nextEngine !== prevEngine) {
        const label = nextModel ? `${nextEngine} / ${nextModel}` : nextEngine;
        appendRolloverRecord(
          nodeId,
          "engine_switch",
          nextProvider,
          nextModel,
          nextEffort,
          `已平滑切换至 ${label}，关键上下文与长期记忆已延续。`,
        );
      } else {
        state.chiefByNode![nodeId] = {
          ...cur,
          error: null,
          thread: {
            ...prevThread,
            activeEngine: nextEngine,
            activeProvider: nextProvider,
            activeModel: nextModel,
            activeEffort: nextEffort,
            revision: prevThread.revision + 1,
            updatedAt: nowIso,
          },
        };
      }
      emit();
      return { ok: true };
    },

    async cancelChief(nodeId: string, req?: ChiefCancelRequest) {
      const cur = ensureNodeState(nodeId);
      const childSessionId = req?.childSessionId?.trim();
      if (childSessionId) {
        state.chiefByNode![nodeId] = {
          ...cur,
          activeDelegations: cur.activeDelegations.filter(
            (d) => d.childSessionId !== childSessionId,
          ),
          messages: cur.messages.map((m) =>
            m.kind === "delegation_card" &&
            m.meta.childSessionId === childSessionId
              ? {
                  ...m,
                  meta: {
                    ...m.meta,
                    status: "cancelled",
                    summary: "已停止执行",
                  },
                }
              : m,
          ),
        };
        emit();
        return { ok: true };
      }
      state.chiefByNode![nodeId] = {
        ...cur,
        status: "idle",
        liveTurn: null,
      };
      emit();
      return { ok: true };
    },

    async getChiefMemory(nodeId: string) {
      const cur = ensureNodeState(nodeId);
      const thread =
        cur.thread ?? createEmptyChiefThread(nodeId, new Date().toISOString());
      const data: ChiefMemoryGetResponse = {
        ok: true,
        memorySnapshot: structuredClone(thread.memorySnapshot),
        memoryUpdatedAt: thread.memoryUpdatedAt,
        memoryCoveredSeq: thread.memoryCoveredSeq,
      };
      return { ok: true, data };
    },

    async updateChiefMemory(nodeId: string, req: ChiefMemoryUpdateRequest) {
      if (isHostOffline(nodeId)) {
        return { ok: false, error: "当前节点离线，仅支持只读查看历史记录" };
      }
      const cur = ensureNodeState(nodeId);
      const nowIso = new Date().toISOString();
      const prevThread = cur.thread ?? createEmptyChiefThread(nodeId, nowIso);
      const prev = prevThread.memorySnapshot;
      let nextSnapshot: ChiefMemorySnapshot = prev;

      switch (req.action) {
        case "replace": {
          if (!req.snapshot) {
            return { ok: false, error: "缺少要保存的记忆快照" };
          }
          nextSnapshot = structuredClone(req.snapshot);
          break;
        }
        case "add_preference": {
          const pref = req.preference?.trim();
          if (!pref) {
            return { ok: false, error: "偏好内容不能为空" };
          }
          nextSnapshot = {
            ...prev,
            userPreferences: prev.userPreferences.includes(pref)
              ? [...prev.userPreferences]
              : [...prev.userPreferences, pref],
          };
          break;
        }
        case "remove_preference": {
          const idx = req.index ?? -1;
          nextSnapshot = {
            ...prev,
            userPreferences: prev.userPreferences.filter((_, i) => i !== idx),
          };
          break;
        }
        case "remove_decision": {
          const idx = req.index ?? -1;
          nextSnapshot = {
            ...prev,
            activeDecisions: prev.activeDecisions.filter((_, i) => i !== idx),
          };
          break;
        }
        case "remove_thread": {
          const idx = req.index ?? -1;
          nextSnapshot = {
            ...prev,
            openThreads: prev.openThreads.filter((_, i) => i !== idx),
          };
          break;
        }
        case "clear_digest": {
          nextSnapshot = {
            ...prev,
            recentRolloverDigest: "",
          };
          break;
        }
      }

      state.chiefByNode![nodeId] = {
        ...cur,
        thread: {
          ...prevThread,
          memorySnapshot: nextSnapshot,
          memoryUpdatedAt: nowIso,
          revision: prevThread.revision + 1,
          updatedAt: nowIso,
        },
      };
      emit();

      const data: ChiefMemoryUpdateResponse = {
        ok: true,
        memorySnapshot: structuredClone(nextSnapshot),
        memoryUpdatedAt: nowIso,
      };
      return { ok: true, data };
    },

    async rolloverChief(nodeId: string, req?: ChiefRolloverRequest) {
      if (isHostOffline(nodeId)) {
        return { ok: false, error: "当前节点离线，仅支持只读查看历史记录" };
      }
      const cur = ensureNodeState(nodeId);
      const prevThread =
        cur.thread ?? createEmptyChiefThread(nodeId, new Date().toISOString());
      appendRolloverRecord(
        nodeId,
        req?.reason ?? "manual",
        prevThread.activeProvider,
        prevThread.activeModel,
        prevThread.activeEffort,
        "已无缝开启新一轮上下文，长期记忆与进行中事项已完整延续。",
      );
      emit();
      return { ok: true };
    },
  };
}
