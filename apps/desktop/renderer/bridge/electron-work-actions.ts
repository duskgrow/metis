import {
  isNotConnected,
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import { formatUserError } from "./error-messages";
export type {
  WorkAcceptanceCheckDto,
  WorkAcceptanceCheckVerdict,
} from "@metis/protocol/work";
import type {
  DesktopSnapshot,
  RendererBridge,
  WorkBridgeNodeDto,
  WorkBridgeResponse,
  WorkCompiledBootContextDto,
  WorkDigestQuery,
  WorkDispatchResponse,
  WorkGlassBoxCardDto,
  WorkHostSnapshotState,
  WorkLensQuery,
  WorkMemoryHitDto,
  WorkMountDto,
  WorkRecordDto,
} from "./types";

type WorkBridgeMethods = Pick<
  RendererBridge,
  | "loadWorkDigest"
  | "listWorks"
  | "getWorkDetail"
  | "createWork"
  | "updateWork"
  | "performWorkAction"
  | "getWorkGraph"
  | "mutateWorkEdge"
  | "readWorkArtifact"
  | "listWorkEvents"
  | "askWork"
  | "pollWorkAsk"
  | "promoteWorkAsk"
  | "runWorkHygiene"
  | "mountWorkWorkspace"
  | "recallWorks"
  | "getWorkLens"
  | "recordWorkLifeCheckIn"
  | "evolveWork"
  | "loadWorkBridge"
  | "bindSessionToWork"
  | "getWorkCoordinator"
  | "setWorkCoordinator"
  | "listWorkPacks"
  | "mutateWorkPack"
  | "getWorkStream"
  | "dispatchWork"
  | "getWorkAutopilot"
  | "updateWorkAutopilot"
  | "triageWork"
  | "listSidecarThreads"
  | "getSidecarThread"
  | "deleteSidecarThread"
  | "askSidecar"
  | "cancelSidecar"
  | "getSidecarEvents"
  | "promoteSidecar"
>;

function isUnsupportedError(res: ElectronIpcResult | undefined): boolean {
  if (!res) return false;
  if (
    !res.ok &&
    (res.code === "WORK_UNSUPPORTED" ||
      res.code === "UNSUPPORTED" ||
      res.code === "UNSUPPORTED_METHOD")
  ) {
    return true;
  }
  const data = res.data as { readonly supported?: boolean } | undefined;
  return Boolean(res.ok && data && data.supported === false);
}

function formatWorkFailure(
  res: ElectronIpcResult | undefined,
  fallback: string,
): { readonly error: string; readonly code?: string } {
  if (!res) return { error: fallback, code: "UNAVAILABLE" };
  return {
    error: res.error ? formatUserError(res.error) : fallback,
    ...(res.code ? { code: res.code } : {}),
  };
}

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string");
  return items.length > 0 ? items : undefined;
}

function deriveMountBasename(rootPath: string | undefined): string | null {
  if (!rootPath) return null;
  const trimmed = rootPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last || /^[A-Za-z]:$/.test(last)) return null;
  return last;
}

function patchBridgeWorkMountState(
  bridge: WorkBridgeResponse,
  updatedWork: WorkRecordDto,
  updatedMount: WorkMountDto | null,
): WorkBridgeResponse {
  const workspacesSet = new Set<string>();
  if (updatedWork.projectKey?.trim()) {
    workspacesSet.add(updatedWork.projectKey.trim());
  }
  if (updatedMount && updatedMount.driver !== "null") {
    const base = deriveMountBasename(updatedMount.rootPath);
    if (base) workspacesSet.add(base);
  }
  if (Array.isArray(updatedWork.traits.workspaces)) {
    for (const item of updatedWork.traits.workspaces) {
      if (typeof item === "string" && item.trim().length > 0) {
        workspacesSet.add(item.trim());
      }
    }
  }
  const workspaces = [...workspacesSet];
  const workspaceLabel = workspaces[0] ?? null;

  let changed = false;
  const patchNodes = (
    nodes: readonly WorkBridgeNodeDto[],
  ): readonly WorkBridgeNodeDto[] => {
    let nodesChanged = false;
    const next = nodes.map((node) => {
      if (node.work.id !== updatedWork.id) return node;
      nodesChanged = true;
      return {
        ...node,
        work: updatedWork,
        mount: updatedMount,
        workspaceLabel,
        workspaces,
      };
    });
    if (nodesChanged) changed = true;
    return nodesChanged ? next : nodes;
  };

  const nextClusters = bridge.connectedClusters.map((cluster) => {
    const nextNodes = patchNodes(cluster.nodes);
    if (nextNodes === cluster.nodes) return cluster;
    const clusterWorkspaces = new Set<string>();
    for (const n of nextNodes) {
      for (const ws of n.workspaces) clusterWorkspaces.add(ws);
    }
    return {
      ...cluster,
      nodes: nextNodes,
      workspaces: [...clusterWorkspaces],
    };
  });
  const nextStandalone = patchNodes(bridge.standaloneWorks);
  if (!changed) return bridge;
  return {
    ...bridge,
    connectedClusters: nextClusters,
    standaloneWorks: nextStandalone,
  };
}

export interface ElectronWorkActionsOptions {
  /**
   * Merge in-flight optimistic `sessionBindings` hints recorded at or after
   * `fetchStartedAtMs` so a stale `work.bridge` response cannot clobber newer
   * dispatch/binding hints during refresh cooldowns.
   */
  readonly mergeOptimisticBridge?: (
    nodeId: string,
    fetchStartedAtMs: number,
    bridge: WorkBridgeResponse,
  ) => WorkBridgeResponse;
  /**
   * Invoked after `work:dispatch` succeeds so the bridge can immediately record
   * session-to-host ownership and hydrate the target host's session list.
   */
  readonly onWorkDispatched?: (
    nodeId: string,
    response: WorkDispatchResponse,
  ) => void;
  /**
   * Invoked after `work:bind` (bind or unbind) succeeds so optimistic binding
   * hints stay synchronized and never resurrect unbound/rebound sessions.
   */
  readonly onSessionBindingMutated?: (
    nodeId: string,
    sessionId: string,
    workId: string | null,
  ) => void;
  /**
   * Returns true when the Bridge-level HostSubscriptionSupervisor owns `/work/stream`
   * for `nodeId`, so `streamRevision` initializes to `0` on first Work state write.
   */
  readonly isWorkStreamSupervised?: (nodeId: string) => boolean;
}

export function createElectronWorkActions(
  api: ElectronDesktopApi,
  state: DesktopSnapshot,
  emit: () => void,
  now: () => number = () => Date.now(),
  actionOpts?: ElectronWorkActionsOptions,
): WorkBridgeMethods {
  const digestSeqByNode = new Map<string, number>();
  const graphSeqByNode = new Map<string, number>();
  const bridgeSeqByNode = new Map<string, number>();

  const nextDigestSeq = (nodeId: string): number => {
    const next = (digestSeqByNode.get(nodeId) ?? 0) + 1;
    digestSeqByNode.set(nodeId, next);
    return next;
  };
  const isLatestDigestSeq = (nodeId: string, seq: number): boolean =>
    digestSeqByNode.get(nodeId) === seq;

  const nextGraphSeq = (nodeId: string): number => {
    const next = (graphSeqByNode.get(nodeId) ?? 0) + 1;
    graphSeqByNode.set(nodeId, next);
    return next;
  };
  const isLatestGraphSeq = (nodeId: string, seq: number): boolean =>
    graphSeqByNode.get(nodeId) === seq;

  const nextBridgeSeq = (nodeId: string): number => {
    const next = (bridgeSeqByNode.get(nodeId) ?? 0) + 1;
    bridgeSeqByNode.set(nodeId, next);
    return next;
  };
  const isLatestBridgeSeq = (nodeId: string, seq: number): boolean =>
    bridgeSeqByNode.get(nodeId) === seq;

  const setNodeWorkState = (
    nodeId: string,
    patch: WorkHostSnapshotState,
  ): WorkHostSnapshotState => {
    if (!state.workByNode) state.workByNode = {};
    const prev = state.workByNode[nodeId];
    const baseStreamRevision =
      patch.streamRevision ??
      prev?.streamRevision ??
      (patch.status !== "unsupported" && actionOpts?.isWorkStreamSupervised?.(nodeId)
        ? 0
        : undefined);
    const merged: WorkHostSnapshotState = {
      ...(prev?.lastStreamSeq !== undefined
        ? { lastStreamSeq: prev.lastStreamSeq }
        : {}),
      ...(prev?.lastTouchedWorkIds !== undefined
        ? { lastTouchedWorkIds: prev.lastTouchedWorkIds }
        : {}),
      ...(prev?.lastStreamResync !== undefined
        ? { lastStreamResync: prev.lastStreamResync }
        : {}),
      ...patch,
      ...(baseStreamRevision !== undefined
        ? { streamRevision: baseStreamRevision }
        : {}),
    };
    state.workByNode[nodeId] = merged;
    emit();
    return merged;
  };

  const getNodeWorkState = (nodeId: string): WorkHostSnapshotState | undefined =>
    state.workByNode?.[nodeId];

  const isHostOffline = (nodeId: string): boolean => {
    const host = state.hosts.find((h) => h.id === nodeId);
    return Boolean(host && host.status === "offline");
  };

  return {
    async loadWorkDigest(
      nodeId: string,
      opts?: WorkDigestQuery,
    ): Promise<WorkHostSnapshotState> {
      const seq = nextDigestSeq(nodeId);
      if (isHostOffline(nodeId)) {
        return setNodeWorkState(nodeId, {
          ...(getNodeWorkState(nodeId) ?? {}),
          status: "offline",
          error: null,
          updatedAtMs: now(),
        });
      }
      if (!api.work?.digest || !api.work?.list) {
        return setNodeWorkState(nodeId, {
          status: "unsupported",
          error: null,
          updatedAtMs: now(),
        });
      }

      const initial = getNodeWorkState(nodeId);
      if (!initial || initial.status === "idle" || initial.status === "offline") {
        setNodeWorkState(nodeId, {
          ...(initial ?? {}),
          status: "loading",
          error: null,
        });
      }

      const [digestRes, listRes] = await Promise.all([
        safeInvoke(() => api.work!.digest({ nodeId, ...(opts ?? {}) })),
        safeInvoke(() =>
          api.work!.list({
            nodeId,
            ...(opts?.project ? { project: opts.project } : {}),
            ...(opts?.projectKey ? { projectKey: opts.projectKey } : {}),
            includeCards: true,
            limit: 120,
          }),
        ),
      ]);

      if (!isLatestDigestSeq(nodeId, seq)) {
        return (
          getNodeWorkState(nodeId) ?? {
            status: "idle",
            error: null,
          }
        );
      }

      const latest = getNodeWorkState(nodeId);

      if (isNotConnected(digestRes) || isNotConnected(listRes)) {
        return setNodeWorkState(nodeId, {
          ...(latest ?? {}),
          status: "offline",
          error: null,
          updatedAtMs: now(),
        });
      }

      if (isUnsupportedError(digestRes) || isUnsupportedError(listRes)) {
        return setNodeWorkState(nodeId, {
          status: "unsupported",
          error: null,
          updatedAtMs: now(),
        });
      }

      if (!digestRes?.ok || !digestRes.data) {
        const fail = formatWorkFailure(digestRes, "加载 Work Digest 失败");
        return setNodeWorkState(nodeId, {
          ...(latest ?? {}),
          status: "error",
          error: fail.error,
          updatedAtMs: now(),
        });
      }

      const works =
        listRes?.ok && listRes.data ? listRes.data.works : (latest?.works ?? []);
      const cardsByWorkId: Record<string, WorkGlassBoxCardDto> = {
        ...(listRes?.ok && listRes.data
          ? listRes.data.cardsByWorkId
          : (latest?.cardsByWorkId ?? {})),
      };
      for (const card of [
        ...digestRes.data.conflictCards,
        ...digestRes.data.pendingReviewCards,
      ]) {
        cardsByWorkId[card.workId] = card;
      }

      return setNodeWorkState(nodeId, {
        ...(latest ?? {}),
        status: "ready",
        digest: digestRes.data,
        works,
        cardsByWorkId,
        error: null,
        updatedAtMs: now(),
      });
    },

    async listWorks(nodeId, filter) {
      if (!api.work?.list) {
        return { ok: true, supported: false, works: [], cardsByWorkId: {}, total: 0 };
      }
      const res = await safeInvoke(() =>
        api.work!.list({ nodeId, ...(filter ?? {}) }),
      );
      if (isUnsupportedError(res)) {
        setNodeWorkState(nodeId, {
          status: "unsupported",
          error: null,
          updatedAtMs: now(),
        });
        return { ok: true, supported: false, works: [], cardsByWorkId: {}, total: 0 };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "获取 Work 列表失败") };
      }
      return {
        ok: true,
        supported: true,
        works: res.data.works,
        cardsByWorkId: res.data.cardsByWorkId,
        total: res.data.total,
      };
    },

    async getWorkDetail(nodeId, workId, opts) {
      if (!api.work?.get) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持 Work 详情" };
      }
      const res = await safeInvoke(() =>
        api.work!.get({
          nodeId,
          workId,
          ...(opts?.includeContextPreview !== undefined
            ? { includeContextPreview: opts.includeContextPreview }
            : {}),
          ...(opts?.previewRoleId ? { previewRoleId: opts.previewRoleId } : {}),
        }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "加载 Work 详情失败") };
      }
      return { ok: true, detail: res.data };
    },

    async createWork(nodeId, req) {
      if (!api.work?.create) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持创建 Work" };
      }
      const res = await safeInvoke(() => api.work!.create({ nodeId, ...req }));
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "创建 Work 失败") };
      }
      return { ok: true, result: res.data };
    },

    async updateWork(nodeId, req) {
      if (!api.work?.update) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持更新事项" };
      }
      const res = await safeInvoke(() => api.work!.update({ nodeId, ...req }));
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "更新事项失败") };
      }
      const latest = getNodeWorkState(nodeId);
      if (latest) {
        const updatedWork = res.data.work;
        const updatedCard = res.data.card;
        const nextWorks = latest.works
          ? latest.works.map((w) => (w.id === updatedWork.id ? updatedWork : w))
          : latest.works;
        const nextCards = latest.cardsByWorkId
          ? { ...latest.cardsByWorkId, [updatedWork.id]: updatedCard }
          : latest.cardsByWorkId;
        setNodeWorkState(nodeId, {
          ...latest,
          ...(nextWorks ? { works: nextWorks } : {}),
          ...(nextCards ? { cardsByWorkId: nextCards } : {}),
          updatedAtMs: now(),
        });
      }
      return { ok: true, work: res.data.work, card: res.data.card };
    },

    async performWorkAction(nodeId, req) {
      if (!api.work?.action) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持该 Work 操作" };
      }
      const res = await safeInvoke(() => api.work!.action({ nodeId, ...req }));
      if (!res?.ok || !res.data) {
        const fail = formatWorkFailure(res, "执行 Work 操作失败");
        const details = res?.details;
        const requiredChecklist = readStringArray(details?.requiredChecklist);
        const missingChecklistItems = readStringArray(
          details?.missingChecklistItems,
        );
        const requiresConfirmation =
          typeof details?.requiresConfirmation === "boolean"
            ? details.requiresConfirmation
            : undefined;
        return {
          ok: false,
          ...fail,
          ...(requiredChecklist ? { requiredChecklist } : {}),
          ...(missingChecklistItems ? { missingChecklistItems } : {}),
          ...(requiresConfirmation !== undefined ? { requiresConfirmation } : {}),
        };
      }
      return { ok: true, result: res.data };
    },

    async getWorkGraph(nodeId, opts) {
      const seq = nextGraphSeq(nodeId);
      if (!api.work?.graph) {
        return { ok: true, supported: false };
      }
      const res = await safeInvoke(() =>
        api.work!.graph({ nodeId, ...(opts ?? {}) }),
      );
      if (!isLatestGraphSeq(nodeId, seq)) {
        const latest = getNodeWorkState(nodeId);
        return {
          ok: true,
          supported: latest?.status !== "unsupported",
          ...(latest?.graph ? { graph: latest.graph } : {}),
        };
      }
      if (isUnsupportedError(res)) {
        setNodeWorkState(nodeId, {
          status: "unsupported",
          error: null,
          updatedAtMs: now(),
        });
        return { ok: true, supported: false };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "加载跨项目图谱失败") };
      }
      const latest = getNodeWorkState(nodeId);
      setNodeWorkState(nodeId, {
        ...(latest ?? { status: "ready" }),
        status:
          latest?.status === "unsupported"
            ? "ready"
            : (latest?.status ?? "ready"),
        graph: res.data,
        updatedAtMs: now(),
      });
      return { ok: true, supported: true, graph: res.data };
    },

    async mutateWorkEdge(nodeId, req) {
      if (!api.work?.edge) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持关系边变更" };
      }
      const res = await safeInvoke(() => api.work!.edge({ nodeId, ...req }));
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "更新关系边失败") };
      }
      return { ok: true, result: res.data };
    },

    async readWorkArtifact(nodeId, query) {
      if (!api.work?.artifactRead) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持读取产物" };
      }
      const res = await safeInvoke(() =>
        api.work!.artifactRead({ nodeId, ...query }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "读取产物内容失败") };
      }
      return { ok: true, data: res.data };
    },

    async listWorkEvents(nodeId, query) {
      if (!api.work?.events) {
        return { ok: true, supported: false, events: [] };
      }
      const res = await safeInvoke(() =>
        api.work!.events({ nodeId, ...(query ?? {}) }),
      );
      if (isUnsupportedError(res)) {
        return { ok: true, supported: false, events: [] };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "加载事件日志失败") };
      }
      return { ok: true, supported: true, events: res.data.events };
    },

    async askWork(nodeId, req) {
      if (!api.work?.ask) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持就地追问" };
      }
      const res = await safeInvoke(() => api.work!.ask({ nodeId, ...req }));
      if (!res?.ok || !res.data) {
        const fail = formatWorkFailure(res, "发起只读追问失败");
        const details = res?.details;
        const recallHits = Array.isArray(details?.recallHits)
          ? (details.recallHits as readonly WorkMemoryHitDto[])
          : undefined;
        const bootContext =
          details?.bootContext && typeof details.bootContext === "object"
            ? (details.bootContext as WorkCompiledBootContextDto)
            : undefined;
        return {
          ok: false,
          ...fail,
          ...(recallHits ? { recallHits } : {}),
          ...(bootContext ? { bootContext } : {}),
        };
      }
      return { ok: true, data: res.data };
    },

    async pollWorkAsk(nodeId, runId) {
      if (!api.work?.askStatus) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持追问轮询" };
      }
      const res = await safeInvoke(() => api.work!.askStatus({ nodeId, runId }));
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "获取追问状态失败") };
      }
      return { ok: true, data: res.data };
    },

    async promoteWorkAsk(nodeId, req) {
      if (!api.work?.askPromote) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持沉淀追问结果" };
      }
      const res = await safeInvoke(() => api.work!.askPromote({ nodeId, ...req }));
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "沉淀追问结果失败") };
      }
      return { ok: true, data: res.data };
    },

    async runWorkHygiene(nodeId, req) {
      if (!api.work?.hygiene) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持保鲜巡检" };
      }
      const res = await safeInvoke(() =>
        api.work!.hygiene({ nodeId, ...(req ?? {}) }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "保鲜巡检失败") };
      }
      return { ok: true, report: res.data };
    },

    async mountWorkWorkspace(nodeId, req) {
      if (!api.work?.mount) {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点不支持目录挂载" };
      }
      const res = await safeInvoke(() => api.work!.mount({ nodeId, ...req }));
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "目录挂载操作失败") };
      }
      const latest = getNodeWorkState(nodeId);
      if (latest) {
        const updatedWork = res.data.work;
        const updatedMount = res.data.mount ?? null;
        const nextWorks = latest.works
          ? latest.works.map((w) => (w.id === updatedWork.id ? updatedWork : w))
          : latest.works;
        const nextBridge = latest.bridge
          ? patchBridgeWorkMountState(latest.bridge, updatedWork, updatedMount)
          : latest.bridge;
        setNodeWorkState(nodeId, {
          ...latest,
          ...(nextWorks ? { works: nextWorks } : {}),
          ...(nextBridge ? { bridge: nextBridge } : {}),
          updatedAtMs: now(),
        });
      }
      return { ok: true, result: res.data };
    },

    async recallWorks(nodeId, query) {
      if (!api.work?.recall) {
        return { ok: true, supported: false };
      }
      const res = await safeInvoke(() =>
        api.work!.recall({ nodeId, ...query }),
      );
      if (isUnsupportedError(res)) {
        return { ok: true, supported: false };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "召回检索失败") };
      }
      return { ok: true, supported: true, data: res.data };
    },

    async getWorkLens(nodeId, query) {
      const normalized: WorkLensQuery =
        typeof query === "string" ? { kind: query } : query;
      if (!api.work?.lens) {
        return { ok: true, supported: false };
      }
      const res = await safeInvoke(() =>
        api.work!.lens!({ nodeId, ...normalized }),
      );
      if (isUnsupportedError(res)) {
        return { ok: true, supported: false };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "加载领域透镜失败") };
      }
      return { ok: true, supported: true, data: res.data };
    },

    async recordWorkLifeCheckIn(nodeId, req) {
      if (!api.work?.checkin) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点不支持生活节律打卡",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.checkin!({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "记录节律打卡失败") };
      }
      return { ok: true, result: res.data };
    },

    async evolveWork(nodeId, req) {
      if (!api.work?.evolve) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点不支持流程复盘分析",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.evolve!({ nodeId, ...(req ?? {}) }),
      );
      if (!res?.ok || !res.data) {
        return {
          ok: false,
          ...formatWorkFailure(res, "执行流程复盘分析失败"),
        };
      }
      return { ok: true, result: res.data };
    },

    async loadWorkBridge(nodeId, opts) {
      const seq = nextBridgeSeq(nodeId);
      if (isHostOffline(nodeId)) {
        const latest = getNodeWorkState(nodeId);
        setNodeWorkState(nodeId, {
          ...(latest ?? {}),
          status: "offline",
          error: null,
          updatedAtMs: now(),
        });
        return { ok: false, code: "NOT_CONNECTED", error: "当前节点离线" };
      }
      if (!api.work?.bridge) {
        return { ok: true, supported: false };
      }
      const fetchStartedAtMs = now();
      const res = await safeInvoke(() =>
        api.work!.bridge!({ nodeId, ...(opts ?? {}) }),
      );
      if (!isLatestBridgeSeq(nodeId, seq)) {
        const latest = getNodeWorkState(nodeId);
        return {
          ok: true,
          supported: latest?.status !== "unsupported",
          ...(latest?.bridge ? { bridge: latest.bridge } : {}),
        };
      }
      const latest = getNodeWorkState(nodeId);
      if (isNotConnected(res)) {
        setNodeWorkState(nodeId, {
          ...(latest ?? {}),
          status: "offline",
          error: null,
          updatedAtMs: now(),
        });
        return { ok: false, code: "NOT_CONNECTED", error: "当前节点未连接" };
      }
      if (isUnsupportedError(res)) {
        if (latest?.digest) {
          setNodeWorkState(nodeId, {
            ...latest,
            bridge: null,
            updatedAtMs: now(),
          });
        } else {
          setNodeWorkState(nodeId, {
            status: "unsupported",
            bridge: null,
            error: null,
            updatedAtMs: now(),
          });
        }
        return { ok: true, supported: false };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "加载控制室状态失败") };
      }
      const mergedBridge = actionOpts?.mergeOptimisticBridge
        ? actionOpts.mergeOptimisticBridge(nodeId, fetchStartedAtMs, res.data)
        : res.data;
      setNodeWorkState(nodeId, {
        ...(latest ?? { status: "ready" }),
        status:
          latest?.status === "unsupported" ||
          latest?.status === "offline" ||
          latest?.status === "idle" ||
          latest?.status === "loading"
            ? "ready"
            : (latest?.status ?? "ready"),
        bridge: mergedBridge,
        error: null,
        updatedAtMs: now(),
      });
      return { ok: true, supported: true, bridge: mergedBridge };
    },

    async bindSessionToWork(nodeId, req) {
      if (!api.work?.bind) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持对话关联事项",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.bind!({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "更新事项关联失败") };
      }
      actionOpts?.onSessionBindingMutated?.(
        nodeId,
        res.data.sessionId,
        res.data.bound ? res.data.workId : null,
      );
      const latest = getNodeWorkState(nodeId);
      if (latest?.bridge) {
        setNodeWorkState(nodeId, {
          ...latest,
          bridge: {
            ...latest.bridge,
            sessionBindings: res.data.sessionBindings,
          },
          updatedAtMs: now(),
        });
      }
      return { ok: true, result: res.data };
    },

    async getWorkCoordinator(nodeId, query) {
      if (!api.work?.coordinator) {
        return { ok: true, supported: false };
      }
      const res = await safeInvoke(() =>
        api.work!.coordinator!({ nodeId, op: "get", ...(query ?? {}) }),
      );
      if (isUnsupportedError(res)) {
        return { ok: true, supported: false };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "读取协调对话失败") };
      }
      const latest = getNodeWorkState(nodeId);
      if (latest?.bridge) {
        setNodeWorkState(nodeId, {
          ...latest,
          bridge: {
            ...latest.bridge,
            coordinatorSessions: res.data.coordinatorSessions,
          },
          updatedAtMs: now(),
        });
      }
      return { ok: true, supported: true, data: res.data };
    },

    async setWorkCoordinator(nodeId, req) {
      if (!api.work?.coordinator) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持设置协调对话",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.coordinator!({ nodeId, op: "set", ...req }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "设置协调对话失败") };
      }
      const latest = getNodeWorkState(nodeId);
      if (latest?.bridge) {
        setNodeWorkState(nodeId, {
          ...latest,
          bridge: {
            ...latest.bridge,
            coordinatorSessions: res.data.coordinatorSessions,
          },
          updatedAtMs: now(),
        });
      }
      return { ok: true, data: res.data };
    },

    async listWorkPacks(nodeId) {
      if (!api.work?.packs) {
        return {
          ok: true,
          supported: false,
          data: { ok: true, installedPacks: [] },
        };
      }
      const res = await safeInvoke(() =>
        api.work!.packs!({ nodeId, op: "list" }),
      );
      if (isUnsupportedError(res) || res?.code === "ERR_CAPABILITY_PACKS_RETIRED") {
        return {
          ok: true,
          supported: false,
          data: { ok: true, installedPacks: [] },
        };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "获取能力包列表失败") };
      }
      const latest = getNodeWorkState(nodeId);
      if (latest?.bridge) {
        setNodeWorkState(nodeId, {
          ...latest,
          bridge: {
            ...latest.bridge,
            installedPacks: res.data.installedPacks,
          },
          updatedAtMs: now(),
        });
      }
      return { ok: true, supported: true, data: res.data };
    },

    async mutateWorkPack(nodeId, req) {
      if (!api.work?.packs) {
        return {
          ok: false,
          code: "ERR_CAPABILITY_PACKS_RETIRED",
          error: "能力包机制已下线，代码工作区现为原生内置能力",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.packs!({ nodeId, op: "mutate", ...req }),
      );
      if (!res?.ok || !res.data) {
        if (res?.code === "ERR_CAPABILITY_PACKS_RETIRED") {
          return {
            ok: false,
            code: "ERR_CAPABILITY_PACKS_RETIRED",
            error: "能力包机制已下线，代码工作区现为原生内置能力",
          };
        }
        return { ok: false, ...formatWorkFailure(res, "更新能力包状态失败") };
      }
      const latest = getNodeWorkState(nodeId);
      if (latest?.bridge) {
        setNodeWorkState(nodeId, {
          ...latest,
          bridge: {
            ...latest.bridge,
            installedPacks: res.data.installedPacks,
          },
          updatedAtMs: now(),
        });
      }
      return { ok: true, data: res.data };
    },

    async getWorkStream(nodeId, query) {
      if (!api.work?.stream) {
        return { ok: true, supported: false };
      }
      const res = await safeInvoke(() =>
        api.work!.stream!({ nodeId, ...(query ?? {}) }),
      );
      if (isUnsupportedError(res)) {
        return { ok: true, supported: false };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "订阅事项事件流失败") };
      }
      return { ok: true, supported: true, data: res.data };
    },

    async dispatchWork(nodeId, req) {
      if (!api.work?.dispatch) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持派发后台任务",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.dispatch!({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "派发后台任务失败") };
      }
      actionOpts?.onWorkDispatched?.(nodeId, res.data);
      return { ok: true, data: res.data };
    },

    async getWorkAutopilot(nodeId) {
      if (!api.work?.autopilotGet) {
        return { ok: true, supported: false };
      }
      const res = await safeInvoke(() => api.work!.autopilotGet!({ nodeId }));
      if (isUnsupportedError(res)) {
        return { ok: true, supported: false };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "获取自驱调度状态失败") };
      }
      const latest = getNodeWorkState(nodeId);
      if (latest) {
        setNodeWorkState(nodeId, {
          ...latest,
          autopilot: res.data.autopilot,
          updatedAtMs: now(),
        });
      }
      return { ok: true, supported: true, data: res.data };
    },

    async updateWorkAutopilot(nodeId, req) {
      if (!api.work?.autopilotUpdate) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持自驱调度控制",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.autopilotUpdate!({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "更新自驱调度状态失败") };
      }
      const latest = getNodeWorkState(nodeId);
      if (latest) {
        setNodeWorkState(nodeId, {
          ...latest,
          autopilot: res.data.autopilot,
          updatedAtMs: now(),
        });
      }
      return { ok: true, data: res.data };
    },

    async triageWork(nodeId, req) {
      if (!api.work?.triage) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持事项分拣",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.triage!({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "事项分拣失败") };
      }
      return { ok: true, data: res.data };
    },

    async listSidecarThreads(nodeId, query) {
      if (!api.work?.sidecarThreads) {
        return { ok: true, supported: false };
      }
      const res = await safeInvoke(() =>
        api.work!.sidecarThreads!({ nodeId, ...(query ?? {}) }),
      );
      if (isUnsupportedError(res)) {
        return { ok: true, supported: false };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "获取便签问答列表失败") };
      }
      return { ok: true, supported: true, data: res.data };
    },

    async getSidecarThread(nodeId, query) {
      if (!api.work?.sidecarThreadGet) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持便签问答",
        };
      }
      const normalized = typeof query === "string" ? { id: query } : query;
      const res = await safeInvoke(() =>
        api.work!.sidecarThreadGet!({ nodeId, ...normalized }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "读取便签问答失败") };
      }
      return { ok: true, data: res.data };
    },

    async deleteSidecarThread(nodeId, query) {
      if (!api.work?.sidecarThreadDelete) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持便签问答",
        };
      }
      const normalized = typeof query === "string" ? { id: query } : query;
      const res = await safeInvoke(() =>
        api.work!.sidecarThreadDelete!({ nodeId, ...normalized }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "删除便签问答失败") };
      }
      return { ok: true, data: res.data };
    },

    async askSidecar(nodeId, req) {
      if (!api.work?.sidecarAsk) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持便签问答",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.sidecarAsk!({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "发起便签问答失败") };
      }
      return { ok: true, data: res.data };
    },

    async cancelSidecar(nodeId, req) {
      if (!api.work?.sidecarCancel) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持便签问答",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.sidecarCancel!({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "中止便签问答失败") };
      }
      return { ok: true, data: res.data };
    },

    async getSidecarEvents(nodeId, query) {
      if (!api.work?.sidecarEvents) {
        return { ok: true, supported: false };
      }
      const res = await safeInvoke(() =>
        api.work!.sidecarEvents!({ nodeId, ...(query ?? {}) }),
      );
      if (isUnsupportedError(res)) {
        return { ok: true, supported: false };
      }
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "读取便签问答事件失败") };
      }
      return { ok: true, supported: true, data: res.data };
    },

    async promoteSidecar(nodeId, req) {
      if (!api.work?.sidecarPromote) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持将便签转为事项",
        };
      }
      const res = await safeInvoke(() =>
        api.work!.sidecarPromote!({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, ...formatWorkFailure(res, "将便签转为事项失败") };
      }
      return { ok: true, data: res.data };
    },
  };
}
