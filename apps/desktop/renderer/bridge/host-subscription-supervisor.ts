import {
  createSessionCatalogFeed,
  createWorkEventFeed,
  type SessionCatalogFeedHandle,
  type WorkEventFeedBatchMeta,
  type WorkEventFeedHandle,
  type WorkEventFeedTimers,
  type WorkStreamEventDto,
} from "@metis/client-core";
import type { WorkId, WorkRecordDto } from "@metis/protocol/work";
import { normalizeWorkspaces, type NormalizedWorkspaceData } from "./dsh-normalizers";
import {
  applyAuthoritativeHostSessions,
  type HydrateNodeOptions,
} from "./electron-hydrate";
import { safeInvoke, type ElectronDesktopApi } from "./electron-ipc-types";
import type {
  DesktopSnapshot,
  SessionItem,
  WorkBridgeResponse,
  WorkHostSnapshotState,
} from "./types";

export interface HostSubscriptionSupervisorDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly now?: () => number;
  readonly isDocumentHidden?: () => boolean;
  readonly workWaitMs?: number;
  readonly workCoalesceMs?: number;
  readonly workMinEmptyPollMs?: number;
  readonly catalogWaitMs?: number;
  readonly catalogMinEmptyPollMs?: number;
  readonly loadWorkDigest?: (nodeId: string) => Promise<unknown>;
  readonly loadWorkBridge?: (nodeId: string) => Promise<unknown>;
  readonly getWorkAutopilot?: (nodeId: string) => Promise<unknown>;
  readonly getWorkspaceData: (nodeId: string) => NormalizedWorkspaceData | undefined;
  readonly getSessionHydrateOptions: (nodeId: string) => HydrateNodeOptions;
  readonly onSessionsReconciled?: (
    nodeId: string,
    prevSessions: readonly SessionItem[],
  ) => void;
  readonly onSessionCatalogHint?: (nodeId: string) => void;
  readonly timers?: WorkEventFeedTimers;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface HostSubscriptionSupervisor {
  /** Reconcile active Work and Session Catalog feeds against `state.hosts`. */
  syncHosts(): void;
  /** Allocate a monotonic catalog apply token prior to starting a Tier-1 sessions fetch. */
  beginCatalogRequest(nodeId: string): number;
  /**
   * Atomically test and claim whether an authoritative `catalogSeq` snapshot from
   * `requestToken` should be applied to `state.sessions` (must be evaluated BEFORE
   * `applyAuthoritativeHostSessions` to prevent stale Tier-1 responses from overwriting
   * newer catalog long-poll snapshots).
   */
  claimCatalogSeq(
    nodeId: string,
    catalogSeq: number,
    requestToken?: number,
  ): boolean;
  /** Ensure the host's catalog feed is started/synced with the latest claimed `catalogSeq`. */
  ensureCatalogFeedStarted(nodeId: string): void;
  /** Record an authoritative Tier-1 `catalogSeq` and start/update the host's catalog feed. */
  seedCatalogSeq(nodeId: string, catalogSeq: number, requestToken?: number): void;
  /** Stop and clean up all subscriptions and cursor state for a removed host. */
  removeHost(nodeId: string): void;
  /** Pause idle host-level long-polls when hidden; immediately resume with catch-up when visible. */
  onVisibilityChanged(hidden: boolean): void;
  /** Returns true if a Bridge-level Work event feed is active (or paused-but-owned) for `nodeId`. */
  isWorkStreamActive(nodeId: string): boolean;
  /** Returns true if a Bridge-level Session Catalog feed is active (or paused-but-owned) for `nodeId`. */
  isCatalogStreamActive(nodeId: string): boolean;
  /** Tear down all host feeds and pending refresh bookkeeping. */
  dispose(): void;
}

const SESSION_HINT_WORK_EVENT_KINDS = new Set([
  "run_updated",
  "binding_updated",
  "decision_queue_updated",
]);

interface BridgeMountStreamHint {
  readonly op: "mount" | "unmount";
  readonly mountId?: string;
  readonly rootPath?: string;
}

function deriveStreamBasename(rootPath: string | undefined): string | null {
  if (!rootPath) return null;
  const trimmed = rootPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last || /^[A-Za-z]:$/.test(last)) return null;
  return last;
}

function deriveStreamNodeWorkspaces(
  work: WorkRecordDto,
  mountRootPath: string | null | undefined,
): readonly string[] {
  const set = new Set<string>();
  if (work.projectKey?.trim()) set.add(work.projectKey.trim());
  const base = deriveStreamBasename(mountRootPath ?? undefined);
  if (base) set.add(base);
  if (Array.isArray(work.traits.workspaces)) {
    for (const item of work.traits.workspaces) {
      if (typeof item === "string" && item.trim().length > 0) {
        set.add(item.trim());
      }
    }
  }
  return [...set];
}

export function hotPatchBridgeWorks(
  bridge: WorkBridgeResponse,
  upsertedById: ReadonlyMap<string, WorkRecordDto>,
  bindingPatches: ReadonlyMap<string, WorkId | null>,
  mountHintsById?: ReadonlyMap<string, BridgeMountStreamHint>,
): WorkBridgeResponse {
  let changed = false;

  const patchNodes = (
    nodes: readonly WorkBridgeResponse["standaloneWorks"][number][],
  ): readonly WorkBridgeResponse["standaloneWorks"][number][] => {
    let nodesChanged = false;
    const next = nodes.map((node) => {
      const updated = upsertedById.get(node.work.id);
      if (!updated) return node;
      nodesChanged = true;
      const hint = mountHintsById?.get(node.work.id);
      if (hint?.op === "unmount" || updated.workspaceMountId === null) {
        const nextWorkspaces = deriveStreamNodeWorkspaces(updated, null);
        return {
          ...node,
          work: updated,
          mount: null,
          workspaces: nextWorkspaces,
          workspaceLabel: nextWorkspaces[0] ?? null,
        };
      }
      if (hint?.op === "mount" && hint.rootPath) {
        const nextMount = {
          id: (hint.mountId ??
            updated.workspaceMountId ??
            node.mount?.id ??
            "mnt_stream") as NonNullable<typeof node.mount>["id"],
          driver: node.mount?.driver ?? ("folder" as const),
          rootPath: hint.rootPath,
          config: node.mount?.config ?? {},
          createdAt: node.mount?.createdAt ?? updated.updatedAt,
        };
        const nextWorkspaces = deriveStreamNodeWorkspaces(
          updated,
          nextMount.rootPath,
        );
        return {
          ...node,
          work: updated,
          mount: nextMount,
          workspaces: nextWorkspaces,
          workspaceLabel: nextWorkspaces[0] ?? null,
        };
      }
      if (updated.projectKey !== node.work.projectKey) {
        const nextWorkspaces = deriveStreamNodeWorkspaces(
          updated,
          node.mount?.driver === "null" ? null : node.mount?.rootPath,
        );
        return {
          ...node,
          work: updated,
          workspaces: nextWorkspaces,
          workspaceLabel: nextWorkspaces[0] ?? null,
        };
      }
      return { ...node, work: updated };
    });
    if (nodesChanged) changed = true;
    return nodesChanged ? next : nodes;
  };

  const nextClusters =
    upsertedById.size > 0
      ? bridge.connectedClusters.map((cluster) => {
          const nextNodes = patchNodes(cluster.nodes);
          return nextNodes === cluster.nodes
            ? cluster
            : { ...cluster, nodes: nextNodes };
        })
      : bridge.connectedClusters;

  const nextStandalone =
    upsertedById.size > 0
      ? patchNodes(bridge.standaloneWorks)
      : bridge.standaloneWorks;

  let nextSessionBindings = bridge.sessionBindings;
  if (bindingPatches.size > 0) {
    const copy: Record<string, WorkId> = { ...(bridge.sessionBindings ?? {}) };
    let bindingsChanged = false;
    for (const [sid, workId] of bindingPatches.entries()) {
      if (workId) {
        if (copy[sid] !== workId) {
          copy[sid] = workId;
          bindingsChanged = true;
        }
      } else if (sid in copy) {
        delete copy[sid];
        bindingsChanged = true;
      }
    }
    if (bindingsChanged) {
      changed = true;
      nextSessionBindings = copy;
    }
  }

  if (!changed) return bridge;
  return {
    ...bridge,
    connectedClusters: nextClusters,
    standaloneWorks: nextStandalone,
    sessionBindings: nextSessionBindings,
  };
}

/**
 * Bridge-resident multi-host subscription supervisor managing:
 * 1. Per-host `/api/metis/work/stream` long-polling across all online visible hosts
 *    regardless of active UI canvas (`session` vs `work`).
 * 2. Per-host low-frequency `/api/metis/sessions?afterCatalogSeq&waitMs` catalog
 *    long-polling for background ACP/DSH session transitions and remote mutations.
 * 3. Visibility-aware pause/resume and host-reconnect cursor re-anchoring.
 */
export function createHostSubscriptionSupervisor(
  deps: HostSubscriptionSupervisorDeps,
): HostSubscriptionSupervisor {
  const { api, state, emit } = deps;
  const now = deps.now ?? (() => Date.now());
  const isDocumentHidden = (): boolean => {
    if (deps.isDocumentHidden) return deps.isDocumentHidden();
    return (
      typeof document !== "undefined" && document.visibilityState === "hidden"
    );
  };

  let disposed = false;
  let documentHidden = isDocumentHidden();

  const workFeeds = new Map<string, WorkEventFeedHandle>();
  const catalogFeeds = new Map<string, SessionCatalogFeedHandle>();
  const unsupportedWorkNodes = new Set<string>();
  const unsupportedCatalogNodes = new Set<string>();
  const lastCatalogSeqByNode = new Map<string, number>();
  const catalogRequestSeqByNode = new Map<string, number>();
  const lastAppliedCatalogRequestSeqByNode = new Map<string, number>();
  const needsReconnectResync = new Set<string>();
  const workRefreshInFlight = new Set<string>();
  const workRefreshPending = new Set<string>();
  const workRefreshNeedsAutopilot = new Set<string>();

  const isHostEligible = (nodeId: string): boolean => {
    const host = state.hosts.find((h) => h.id === nodeId);
    return Boolean(host && host.status === "online" && host.lifecycle !== "hidden");
  };

  const beginCatalogRequest = (nodeId: string): number => {
    const next = (catalogRequestSeqByNode.get(nodeId) ?? 0) + 1;
    catalogRequestSeqByNode.set(nodeId, next);
    return next;
  };

  const tryClaimCatalogApply = (
    nodeId: string,
    requestToken: number,
    catalogSeq: number,
  ): boolean => {
    const lastApplied = lastAppliedCatalogRequestSeqByNode.get(nodeId) ?? 0;
    const prevSeq = lastCatalogSeqByNode.get(nodeId);
    if (requestToken < lastApplied) {
      // A long-poll started before an instant Tier-1 fetch can legitimately wake
      // up AFTER Tier-1 with a strictly newer monotonic catalogSeq. Accept it so
      // server pushes are never dropped while the feed cursor advances past them.
      if (prevSeq !== undefined && catalogSeq > prevSeq) {
        const appliedEpoch = beginCatalogRequest(nodeId);
        lastAppliedCatalogRequestSeqByNode.set(nodeId, appliedEpoch);
        lastCatalogSeqByNode.set(nodeId, catalogSeq);
        return true;
      }
      return false;
    }
    // Advance lastApplied past every request already in flight so an older
    // overlapping Tier-1 fetch (which may finish later due to models:list)
    // cannot regress lastCatalogSeq or overwrite newer catalog snapshots, while
    // any fresh request started AFTER a server restart gets a higher token and
    // cleanly re-anchors.
    const appliedEpoch = beginCatalogRequest(nodeId);
    lastAppliedCatalogRequestSeqByNode.set(nodeId, appliedEpoch);
    lastCatalogSeqByNode.set(nodeId, catalogSeq);
    return true;
  };

  const scheduleAuthoritativeWorkRefresh = (
    nodeId: string,
    includeAutopilot: boolean,
  ): void => {
    if (disposed || !isHostEligible(nodeId)) return;
    if (includeAutopilot) {
      workRefreshNeedsAutopilot.add(nodeId);
    }
    if (workRefreshInFlight.has(nodeId)) {
      workRefreshPending.add(nodeId);
      return;
    }
    workRefreshInFlight.add(nodeId);
    const shouldLoadAutopilot =
      workRefreshNeedsAutopilot.delete(nodeId) ||
      state.workByNode?.[nodeId]?.autopilot !== undefined;

    const tasks: Array<Promise<unknown>> = [];
    if (deps.loadWorkBridge) {
      tasks.push(deps.loadWorkBridge(nodeId).catch(() => {}));
    }
    if (deps.loadWorkDigest) {
      tasks.push(deps.loadWorkDigest(nodeId).catch(() => {}));
    }
    if (shouldLoadAutopilot && deps.getWorkAutopilot) {
      tasks.push(deps.getWorkAutopilot(nodeId).catch(() => {}));
    }

    void Promise.allSettled(tasks).finally(() => {
      workRefreshInFlight.delete(nodeId);
      if (disposed) return;
      if (workRefreshPending.delete(nodeId)) {
        scheduleAuthoritativeWorkRefresh(
          nodeId,
          workRefreshNeedsAutopilot.has(nodeId),
        );
      }
    });
  };

  const handleWorkStreamBatch = (
    nodeId: string,
    batch: readonly WorkStreamEventDto[],
    meta: WorkEventFeedBatchMeta,
  ): void => {
    if (disposed || !isHostEligible(nodeId)) return;

    const touchedIds: string[] = [];
    const seenTouched = new Set<string>();
    const upsertedById = new Map<string, WorkRecordDto>();
    const mountHintsById = new Map<string, BridgeMountStreamHint>();
    const bindingPatches = new Map<string, WorkId | null>();
    let needsSessionHint = meta.resyncRequired;
    const needsAutopilotRefresh = meta.resyncRequired;

    for (const ev of batch) {
      if (ev.workId && !seenTouched.has(ev.workId)) {
        seenTouched.add(ev.workId);
        touchedIds.push(ev.workId);
      }
      if (ev.work) {
        upsertedById.set(ev.work.id, ev.work);
        if (!seenTouched.has(ev.work.id)) {
          seenTouched.add(ev.work.id);
          touchedIds.push(ev.work.id);
        }
        const op = ev.payload?.op;
        if (op === "mount" || op === "unmount") {
          mountHintsById.set(ev.work.id, {
            op,
            ...(typeof ev.payload?.mountId === "string"
              ? { mountId: ev.payload.mountId }
              : {}),
            ...(typeof ev.payload?.rootPath === "string"
              ? { rootPath: ev.payload.rootPath }
              : {}),
          });
        }
      }
      if (ev.kind === "binding_updated" && ev.sessionId) {
        const boundFlag = ev.payload?.bound;
        if (boundFlag === false || !ev.workId) {
          bindingPatches.set(ev.sessionId, null);
        } else {
          bindingPatches.set(ev.sessionId, ev.workId);
        }
      }
      if (SESSION_HINT_WORK_EVENT_KINDS.has(ev.kind)) {
        needsSessionHint = true;
      }
    }

    if (!state.workByNode) state.workByNode = {};
    const prev = state.workByNode[nodeId];

    let nextWorks = prev?.works;
    if (upsertedById.size > 0) {
      const merged = prev?.works ? [...prev.works] : [];
      for (const [workId, record] of upsertedById.entries()) {
        const idx = merged.findIndex((w) => w.id === workId);
        if (idx >= 0) {
          merged[idx] = record;
        } else {
          merged.unshift(record);
        }
      }
      nextWorks = merged;
    }

    const nextBridge =
      prev?.bridge && (upsertedById.size > 0 || bindingPatches.size > 0)
        ? hotPatchBridgeWorks(
            prev.bridge,
            upsertedById,
            bindingPatches,
            mountHintsById,
          )
        : prev?.bridge;

    const nextState: WorkHostSnapshotState = {
      ...(prev ?? { status: "ready" }),
      status:
        prev?.status === "idle" ||
        prev?.status === "offline" ||
        prev?.status === "unsupported"
          ? "ready"
          : (prev?.status ?? "ready"),
      ...(nextWorks !== undefined ? { works: nextWorks } : {}),
      ...(nextBridge !== undefined ? { bridge: nextBridge } : {}),
      streamRevision: (prev?.streamRevision ?? 0) + 1,
      lastStreamSeq: meta.latestStreamSeq,
      lastTouchedWorkIds: touchedIds,
      lastStreamResync: meta.resyncRequired,
      updatedAtMs: now(),
    };
    state.workByNode[nodeId] = nextState;
    emit();

    scheduleAuthoritativeWorkRefresh(nodeId, needsAutopilotRefresh);
    if (needsSessionHint) {
      deps.onSessionCatalogHint?.(nodeId);
    }
  };

  const ensureWorkFeed = (nodeId: string): void => {
    if (disposed || typeof api.work?.stream !== "function") return;
    if (
      unsupportedWorkNodes.has(nodeId) ||
      state.workByNode?.[nodeId]?.status === "unsupported"
    ) {
      return;
    }

    const existing = workFeeds.get(nodeId);
    if (existing) {
      if (existing.isUnsupported()) return;
      if (documentHidden) {
        if (existing.isRunning()) existing.pause();
      } else if (existing.isPaused()) {
        existing.resume({ immediate: true });
      } else if (!existing.isRunning()) {
        existing.start();
      }
      return;
    }

    const feed = createWorkEventFeed(
      async (query) => {
        const res = await safeInvoke(() =>
          api.work!.stream!({
            nodeId,
            ...(query.afterSeq !== undefined ? { afterSeq: query.afterSeq } : {}),
            ...(query.waitMs !== undefined ? { waitMs: query.waitMs } : {}),
            ...(query.limit !== undefined ? { limit: query.limit } : {}),
            ...(query.projectKey ? { projectKey: query.projectKey } : {}),
          }),
        );
        if (!res) {
          return { ok: false, error: "work stream invoke unavailable" };
        }
        const dataRec = res.data as
          | { readonly supported?: boolean }
          | undefined;
        if (res.ok && dataRec?.supported === false) {
          return { ok: true, supported: false };
        }
        return {
          ok: res.ok,
          ...(res.code ? { code: res.code } : {}),
          ...(res.error ? { error: res.error } : {}),
          ...(res.data ? { data: res.data } : {}),
        };
      },
      {
        ...(deps.workWaitMs !== undefined ? { waitMs: deps.workWaitMs } : {}),
        ...(deps.workCoalesceMs !== undefined
          ? { coalesceMs: deps.workCoalesceMs }
          : {}),
        ...(deps.workMinEmptyPollMs !== undefined
          ? { minEmptyPollIntervalMs: deps.workMinEmptyPollMs }
          : {}),
        ...(deps.timers ? { timers: deps.timers } : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        now,
        onEvents: (batch, meta) => handleWorkStreamBatch(nodeId, batch, meta),
        onUnsupported: () => {
          unsupportedWorkNodes.add(nodeId);
          if (workFeeds.get(nodeId) === feed) {
            workFeeds.delete(nodeId);
          }
        },
      },
    );

    workFeeds.set(nodeId, feed);
    feed.start();
    if (documentHidden) {
      feed.pause();
    }
  };

  const ensureCatalogFeed = (nodeId: string, initialCatalogSeq: number): void => {
    if (disposed || typeof api.runtime?.sessions !== "function") return;
    if (unsupportedCatalogNodes.has(nodeId) || !isHostEligible(nodeId)) return;

    const existing = catalogFeeds.get(nodeId);
    if (existing) {
      if (existing.isUnsupported()) return;
      existing.setCursor(initialCatalogSeq);
      if (documentHidden) {
        if (existing.isRunning()) existing.pause();
      } else if (existing.isPaused()) {
        existing.resume({ immediate: true });
      } else if (!existing.isRunning()) {
        existing.start();
      }
      return;
    }

    let inFlightToken = 0;
    let inFlightStartedAtMs = now();

    const feed = createSessionCatalogFeed(
      async (query) => {
        inFlightToken = beginCatalogRequest(nodeId);
        inFlightStartedAtMs = now();
        const res = await safeInvoke(() =>
          api.runtime!.sessions!({
            nodeId,
            ...(query.includeSidecar ? { includeSidecar: true } : {}),
            ...(query.afterCatalogSeq !== undefined
              ? { afterCatalogSeq: query.afterCatalogSeq }
              : {}),
            ...(query.waitMs !== undefined ? { waitMs: query.waitMs } : {}),
          }),
        );
        if (!res) {
          return { ok: false, error: "runtime sessions invoke unavailable" };
        }
        return {
          ok: res.ok,
          ...(res.code ? { code: res.code } : {}),
          ...(res.error ? { error: res.error } : {}),
          ...(res.data ? { data: res.data } : {}),
        };
      },
      {
        initialCatalogSeq,
        ...(deps.catalogWaitMs !== undefined
          ? { waitMs: deps.catalogWaitMs }
          : {}),
        ...(deps.catalogMinEmptyPollMs !== undefined
          ? { minEmptyPollIntervalMs: deps.catalogMinEmptyPollMs }
          : {}),
        ...(deps.timers ? { timers: deps.timers } : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        now,
        onCatalogChanged: ({ sessions, catalogSeq }) => {
          if (disposed || !isHostEligible(nodeId)) return;
          if (!tryClaimCatalogApply(nodeId, inFlightToken, catalogSeq)) {
            const latestSeq = lastCatalogSeqByNode.get(nodeId);
            if (latestSeq !== undefined && latestSeq !== catalogSeq) {
              feed.setCursor(latestSeq);
            }
            return;
          }
          const prevSessions = [...state.sessions];
          const wsData =
            deps.getWorkspaceData(nodeId) ?? normalizeWorkspaces(undefined);
          // A catalog long-poll enumerates sessions on the server AFTER waking up,
          // so anchor freshness near response arrival (keeping a 500ms buffer for
          // concurrent in-flight WS/optimistic events, never earlier than poll start).
          const effectiveFetchStartedAtMs = Math.max(
            inFlightStartedAtMs,
            now() - 500,
          );
          const applied = applyAuthoritativeHostSessions(
            state,
            nodeId,
            sessions,
            wsData,
            effectiveFetchStartedAtMs,
            deps.getSessionHydrateOptions(nodeId),
          );
          if (!applied) return;
          deps.onSessionsReconciled?.(nodeId, prevSessions);
          emit();
        },
        onUnsupported: () => {
          unsupportedCatalogNodes.add(nodeId);
          if (catalogFeeds.get(nodeId) === feed) {
            catalogFeeds.delete(nodeId);
          }
        },
      },
    );

    catalogFeeds.set(nodeId, feed);
    feed.start();
    if (documentHidden) {
      feed.pause();
    }
  };

  const removeHost = (nodeId: string): void => {
    const wf = workFeeds.get(nodeId);
    if (wf) {
      wf.stop();
      workFeeds.delete(nodeId);
    }
    const cf = catalogFeeds.get(nodeId);
    if (cf) {
      cf.stop();
      catalogFeeds.delete(nodeId);
    }
    lastCatalogSeqByNode.delete(nodeId);
    catalogRequestSeqByNode.delete(nodeId);
    lastAppliedCatalogRequestSeqByNode.delete(nodeId);
    unsupportedWorkNodes.delete(nodeId);
    unsupportedCatalogNodes.delete(nodeId);
    needsReconnectResync.delete(nodeId);
    workRefreshPending.delete(nodeId);
    workRefreshNeedsAutopilot.delete(nodeId);
  };

  const syncHosts = (): void => {
    if (disposed) return;
    const hostById = new Map(state.hosts.map((h) => [h.id, h]));

    // Stop and prune feeds for hosts that were removed completely.
    const knownFeedNodeIds = new Set<string>([
      ...workFeeds.keys(),
      ...catalogFeeds.keys(),
      ...lastCatalogSeqByNode.keys(),
    ]);
    for (const nodeId of knownFeedNodeIds) {
      if (!hostById.has(nodeId)) {
        removeHost(nodeId);
      }
    }

    for (const host of state.hosts) {
      const eligible = host.status === "online" && host.lifecycle !== "hidden";
      if (!eligible) {
        if (host.status !== "online") {
          needsReconnectResync.add(host.id);
        }
        const wf = workFeeds.get(host.id);
        if (wf && wf.isRunning()) wf.pause();
        const cf = catalogFeeds.get(host.id);
        if (cf && cf.isRunning()) cf.pause();
        continue;
      }

      const reconnected = needsReconnectResync.delete(host.id);
      if (reconnected) {
        unsupportedWorkNodes.delete(host.id);
        unsupportedCatalogNodes.delete(host.id);
        const prevWf = workFeeds.get(host.id);
        if (prevWf) {
          prevWf.resetCursor(0);
        }
        if (
          state.workByNode?.[host.id]?.digest !== undefined ||
          state.workByNode?.[host.id]?.bridge !== undefined
        ) {
          scheduleAuthoritativeWorkRefresh(host.id, false);
        }
      }

      ensureWorkFeed(host.id);

      const seededSeq = lastCatalogSeqByNode.get(host.id);
      if (seededSeq !== undefined) {
        ensureCatalogFeed(host.id, seededSeq);
      }
    }
  };

  const claimCatalogSeq = (
    nodeId: string,
    catalogSeq: number,
    requestToken?: number,
  ): boolean => {
    if (disposed) return false;
    if (
      typeof catalogSeq !== "number" ||
      !Number.isInteger(catalogSeq) ||
      catalogSeq < 0
    ) {
      return false;
    }
    const token = requestToken ?? beginCatalogRequest(nodeId);
    return tryClaimCatalogApply(nodeId, token, catalogSeq);
  };

  const ensureCatalogFeedStarted = (nodeId: string): void => {
    if (disposed) return;
    const latestSeq = lastCatalogSeqByNode.get(nodeId);
    if (latestSeq !== undefined && isHostEligible(nodeId)) {
      ensureCatalogFeed(nodeId, latestSeq);
    }
  };

  const seedCatalogSeq = (
    nodeId: string,
    catalogSeq: number,
    requestToken?: number,
  ): void => {
    if (!claimCatalogSeq(nodeId, catalogSeq, requestToken)) {
      return;
    }
    ensureCatalogFeedStarted(nodeId);
  };

  const onVisibilityChanged = (hidden: boolean): void => {
    if (disposed) return;
    documentHidden = hidden;
    if (hidden) {
      for (const wf of workFeeds.values()) {
        if (wf.isRunning()) wf.pause();
      }
      for (const cf of catalogFeeds.values()) {
        if (cf.isRunning()) cf.pause();
      }
      return;
    }

    for (const [nodeId, wf] of workFeeds.entries()) {
      if (isHostEligible(nodeId) && wf.isPaused()) {
        wf.resume({ immediate: true });
      }
    }
    for (const [nodeId, cf] of catalogFeeds.entries()) {
      if (isHostEligible(nodeId) && cf.isPaused()) {
        cf.resume({ immediate: true });
      }
    }
    syncHosts();
  };

  return {
    syncHosts,
    beginCatalogRequest,
    claimCatalogSeq,
    ensureCatalogFeedStarted,
    seedCatalogSeq,
    removeHost,
    onVisibilityChanged,
    isWorkStreamActive(nodeId: string): boolean {
      if (
        disposed ||
        typeof api.work?.stream !== "function" ||
        unsupportedWorkNodes.has(nodeId) ||
        state.workByNode?.[nodeId]?.status === "unsupported"
      ) {
        return false;
      }
      const wf = workFeeds.get(nodeId);
      if (wf) return !wf.isUnsupported();
      return isHostEligible(nodeId);
    },
    isCatalogStreamActive(nodeId: string): boolean {
      const cf = catalogFeeds.get(nodeId);
      return Boolean(cf && !cf.isUnsupported());
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const wf of workFeeds.values()) wf.stop();
      workFeeds.clear();
      for (const cf of catalogFeeds.values()) cf.stop();
      catalogFeeds.clear();
      unsupportedWorkNodes.clear();
      unsupportedCatalogNodes.clear();
      lastCatalogSeqByNode.clear();
      catalogRequestSeqByNode.clear();
      lastAppliedCatalogRequestSeqByNode.clear();
      needsReconnectResync.clear();
      workRefreshInFlight.clear();
      workRefreshPending.clear();
      workRefreshNeedsAutopilot.clear();
    },
  };
}
