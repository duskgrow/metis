import type {
  AssistantBlock,
  ChiefMemorySnapshot,
  ChiefNodeState,
  ChiefRolloverDto,
  ChiefThreadDto,
  DesktopSnapshot,
  ExternalEngineInfo,
  HostElicitationFieldSchema,
  HostElicitationFormSchema,
  HostEngineAuthMethod,
  HostEngineAuthStatus,
  HostEngineMcpBudgetState,
  HostHydrationState,
  HostMcpCatalogResponse,
  HostNode,
  HostSessionConfigOption,
  MessageItem,
  MetisPlanSnapshot,
  PendingApproval,
  PendingQuestion,
  ProviderQuotaSnapshot,
  SessionItem,
} from "./types";

interface CachedSessionMessages {
  sourceRef: MessageItem[];
  length: number;
  tailId: string | undefined;
  tailContentLen: number;
  tailThinkingLen: number;
  tailBlocksLen: number;
  tailLastBlockLen: number;
  tailStreaming: boolean | undefined;
  tailToolsLen: number;
  tailRunningTools: number;
  tailElapsedMs: number | undefined;
  tailTurnChangesSeq: number | undefined;
  tailTurnNumber: number | undefined;
  tailCursorId: string | undefined;
  tailReceiptStatus: string | undefined;
  tailCompactionKey: string | undefined;
  tailSystemContextKey: string | undefined;
  tailArtifactsKey: string | undefined;
  cloned: MessageItem[];
}

export interface SnapshotCloneCache {
  readonly messagesBySession: Map<string, CachedSessionMessages>;
  readonly dirtyMessageSessions: Set<string>;
  allMessagesDirty: boolean;
}

export function createSnapshotCloneCache(): SnapshotCloneCache {
  return {
    messagesBySession: new Map(),
    dirtyMessageSessions: new Set(),
    allMessagesDirty: false,
  };
}

export function markSnapshotMessagesDirty(
  cache: SnapshotCloneCache,
  sessionId?: string,
): void {
  if (sessionId === undefined) {
    cache.allMessagesDirty = true;
    return;
  }
  cache.dirtyMessageSessions.add(sessionId);
}

function cloneAssistantBlock(block: AssistantBlock): AssistantBlock {
  if (block.kind === "tools") {
    return {
      kind: "tools",
      tools: block.tools.map((t) => ({ ...t })),
    };
  }
  if (block.kind === "system_context") {
    return {
      kind: "system_context",
      note: { ...block.note },
    };
  }
  return { ...block };
}

function cloneMessageItem(msg: MessageItem): MessageItem {
  return {
    ...msg,
    ...(msg.mergedIds ? { mergedIds: [...msg.mergedIds] } : {}),
    ...(msg.blocks ? { blocks: msg.blocks.map(cloneAssistantBlock) } : {}),
    ...(msg.committedBlocks
      ? { committedBlocks: msg.committedBlocks.map(cloneAssistantBlock) }
      : {}),
    ...(msg.tools ? { tools: msg.tools.map((t) => ({ ...t })) } : {}),
    ...(msg.toolCalls
      ? { toolCalls: msg.toolCalls.map((t) => ({ ...t })) }
      : {}),
    ...(msg.attachments
      ? {
          attachments: msg.attachments.map((att) => ({
            ...att,
            ...(att.comments
              ? { comments: att.comments.map((c) => ({ ...c })) }
              : {}),
          })),
        }
      : {}),
    ...(msg.mediaAttachments
      ? {
          mediaAttachments: msg.mediaAttachments.map((m) => ({
            ...m,
            ...(m.originalDimensions
              ? { originalDimensions: { ...m.originalDimensions } }
              : {}),
          })),
        }
      : {}),
    ...(msg.contentParts
      ? { contentParts: msg.contentParts.map((part) => ({ ...part })) }
      : {}),
    ...(msg.deliverables
      ? { deliverables: msg.deliverables.map((d) => ({ ...d })) }
      : {}),
    ...(msg.artifacts
      ? { artifacts: msg.artifacts.map((a) => ({ ...a })) }
      : {}),
    ...(msg.receipt ? { receipt: { ...msg.receipt } } : {}),
    ...(msg.systemContext ? { systemContext: { ...msg.systemContext } } : {}),
    ...(msg.compaction ? { compaction: { ...msg.compaction } } : {}),
  };
}

function clonePlanSnapshot(
  plan: MetisPlanSnapshot | null | undefined,
): MetisPlanSnapshot | null | undefined {
  if (plan === undefined || plan === null) return plan;
  return {
    ...plan,
    entries: plan.entries.map((entry) => ({ ...entry })),
  };
}

function cloneConfigOptions(
  options: readonly HostSessionConfigOption[],
): HostSessionConfigOption[] {
  return options.map((opt) => ({
    ...opt,
    ...(opt.options ? { options: opt.options.map((c) => ({ ...c })) } : {}),
  }));
}

function cloneElicitationFieldSchema(
  field: HostElicitationFieldSchema,
): HostElicitationFieldSchema {
  return {
    ...field,
    ...(field.enum ? { enum: [...field.enum] } : {}),
    ...(field.enumNames ? { enumNames: [...field.enumNames] } : {}),
    ...(Array.isArray(field.default) ? { default: [...field.default] } : {}),
    ...(field.items
      ? {
          items: {
            ...field.items,
            ...(field.items.enum ? { enum: [...field.items.enum] } : {}),
            ...(field.items.enumNames
              ? { enumNames: [...field.items.enumNames] }
              : {}),
          },
        }
      : {}),
  };
}

function cloneElicitationFormSchema(
  schema: HostElicitationFormSchema,
): HostElicitationFormSchema {
  const properties: Record<string, HostElicitationFieldSchema> = {};
  for (const [key, field] of Object.entries(schema.properties)) {
    properties[key] = cloneElicitationFieldSchema(field);
  }
  return {
    ...schema,
    properties,
    ...(schema.required ? { required: [...schema.required] } : {}),
  };
}

function cloneProviderQuotaSnapshot(
  snap: ProviderQuotaSnapshot,
): ProviderQuotaSnapshot {
  return {
    ...snap,
    ...(snap.tier ? { tier: { ...snap.tier } } : {}),
    pools: snap.pools.map((pool) => ({
      ...pool,
      ...(pool.models ? { models: [...pool.models] } : {}),
      meters: pool.meters.map((meter) => ({ ...meter })),
    })),
  };
}

function cloneAuthMethod(method: HostEngineAuthMethod): HostEngineAuthMethod {
  return {
    ...method,
    ...(method.args ? { args: [...method.args] } : {}),
  };
}

function cloneEngineAuthStatus(
  authStatus: HostEngineAuthStatus,
): HostEngineAuthStatus {
  return {
    ...authStatus,
    accounts: authStatus.accounts.map((account) => ({ ...account })),
    authMethods: authStatus.authMethods.map(cloneAuthMethod),
  };
}

function cloneMcpCatalogResponse(
  catalog: HostMcpCatalogResponse,
): HostMcpCatalogResponse {
  const engines: Record<string, HostEngineMcpBudgetState> = {};
  for (const [k, v] of Object.entries(catalog.engines ?? {})) {
    engines[k] = {
      ...(v.maxMcpSchemaBytes !== undefined
        ? { maxMcpSchemaBytes: v.maxMcpSchemaBytes }
        : {}),
      defaultServerNames: [...v.defaultServerNames],
    };
  }
  return {
    servers: (catalog.servers ?? []).map((s) => ({ ...s })),
    engines,
  };
}

function cloneExternalEngineInfo(engine: ExternalEngineInfo): ExternalEngineInfo {
  return {
    ...engine,
    ...(engine.args ? { args: [...engine.args] } : {}),
    ...(engine.tier ? { tier: { ...engine.tier } } : {}),
    ...(engine.capabilities ? { capabilities: { ...engine.capabilities } } : {}),
    ...(engine.defaultMcpServerNames
      ? { defaultMcpServerNames: [...engine.defaultMcpServerNames] }
      : {}),
    ...(engine.authMethods
      ? { authMethods: engine.authMethods.map(cloneAuthMethod) }
      : {}),
    ...(engine.authStatus
      ? { authStatus: cloneEngineAuthStatus(engine.authStatus) }
      : {}),
    ...(engine.models
      ? {
          models: engine.models.map((m) => ({
            ...m,
            ...(m.efforts ? { efforts: m.efforts.map((e) => ({ ...e })) } : {}),
          })),
        }
      : {}),
    ...(engine.configOptions
      ? { configOptions: cloneConfigOptions(engine.configOptions) }
      : {}),
    ...(engine.defaultConfigOptions
      ? { defaultConfigOptions: cloneConfigOptions(engine.defaultConfigOptions) }
      : {}),
    ...(engine.quota
      ? {
          quota: {
            ...engine.quota,
            ...(engine.quota.pools
              ? {
                  pools: engine.quota.pools.map((p) => ({
                    ...p,
                    meters: p.meters.map((m) => ({ ...m })),
                  })),
                }
              : {}),
          },
        }
      : {}),
  };
}

function cloneChiefMemorySnapshot(
  snap: ChiefMemorySnapshot,
): ChiefMemorySnapshot {
  return {
    ...snap,
    userPreferences: [...snap.userPreferences],
    activeDecisions: snap.activeDecisions.map((d) => ({ ...d })),
    openThreads: snap.openThreads.map((t) => ({ ...t })),
    ...(snap.legacyCoordinatorRefs
      ? { legacyCoordinatorRefs: { ...snap.legacyCoordinatorRefs } }
      : {}),
  };
}

function cloneChiefThread(thread: ChiefThreadDto): ChiefThreadDto {
  return {
    ...thread,
    memorySnapshot: cloneChiefMemorySnapshot(thread.memorySnapshot),
  };
}

function cloneChiefRollover(rollover: ChiefRolloverDto): ChiefRolloverDto {
  return {
    ...rollover,
    memorySnapshot: cloneChiefMemorySnapshot(rollover.memorySnapshot),
  };
}

function cloneChiefNodeState(entry: ChiefNodeState): ChiefNodeState {
  return {
    ...entry,
    thread: entry.thread ? cloneChiefThread(entry.thread) : null,
    messages: entry.messages.map((m) => ({
      ...m,
      blocks: [...m.blocks],
      meta: { ...m.meta },
    })),
    liveTurn: entry.liveTurn
      ? { ...entry.liveTurn, blocks: [...entry.liveTurn.blocks] }
      : null,
    activeDelegations: entry.activeDelegations.map((d) => ({ ...d })),
    ...(entry.queuedMessages
      ? { queuedMessages: entry.queuedMessages.map((q) => ({ ...q })) }
      : {}),
    ...(entry.recentRollovers
      ? { recentRollovers: entry.recentRollovers.map(cloneChiefRollover) }
      : {}),
  };
}

function cloneHostNode(host: HostNode): HostNode {
  return {
    ...host,
    projects: [...host.projects],
    ...(host.workspaceEntries
      ? { workspaceEntries: host.workspaceEntries.map((w) => ({ ...w })) }
      : {}),
  };
}

function cloneSessionItem(session: SessionItem): SessionItem {
  return {
    ...session,
    telemetry: { ...session.telemetry },
    ...(session.draftGit ? { draftGit: { ...session.draftGit } } : {}),
    ...(session.additionalDirectories
      ? { additionalDirectories: [...session.additionalDirectories] }
      : {}),
    ...(session.mcpServerNames
      ? { mcpServerNames: [...session.mcpServerNames] }
      : {}),
    ...(session.draftAdditionalDirectories
      ? { draftAdditionalDirectories: [...session.draftAdditionalDirectories] }
      : {}),
    ...(session.branchDrift ? { branchDrift: { ...session.branchDrift } } : {}),
    ...(session.subagentTiming
      ? {
          subagentTiming: {
            ...session.subagentTiming,
            ...(session.subagentTiming.active
              ? { active: { ...session.subagentTiming.active } }
              : {}),
          },
        }
      : {}),
    ...(session.subagentChildren
      ? {
          subagentChildren: session.subagentChildren.map((c) => ({ ...c })),
        }
      : {}),
    ...(session.turnChanges
      ? {
          turnChanges: session.turnChanges.map((tc) => ({
            ...tc,
            ...(tc.subagentTurns
              ? { subagentTurns: tc.subagentTurns.map((r) => ({ ...r })) }
              : {}),
          })),
        }
      : {}),
    ...(session.imageLimits
      ? {
          imageLimits: {
            ...session.imageLimits,
            ...(session.imageLimits.mediaTypes
              ? { mediaTypes: [...session.imageLimits.mediaTypes] }
              : {}),
          },
        }
      : {}),
    ...(session.plan !== undefined
      ? { plan: clonePlanSnapshot(session.plan) }
      : {}),
    ...(session.activeCompaction !== undefined
      ? {
          activeCompaction: session.activeCompaction
            ? { ...session.activeCompaction }
            : null,
        }
      : {}),
    ...(session.configOptions
      ? { configOptions: cloneConfigOptions(session.configOptions) }
      : {}),
    ...(session.capabilities
      ? { capabilities: { ...session.capabilities } }
      : {}),
    ...(session.artifacts
      ? { artifacts: session.artifacts.map((a) => ({ ...a })) }
      : {}),
    ...(session.sessionGrants
      ? { sessionGrants: session.sessionGrants.map((g) => ({ ...g })) }
      : {}),
  };
}

function countRunningTools(msg: MessageItem | undefined): number {
  if (!msg) return 0;
  let running = 0;
  const list = msg.toolCalls ?? msg.tools;
  if (list) {
    for (const t of list) {
      if (t.status === "running") running += 1;
    }
  }
  if (msg.blocks) {
    for (const block of msg.blocks) {
      if (block.kind === "tools") {
        for (const t of block.tools) {
          if (t.status === "running") running += 1;
        }
      }
    }
  }
  return running;
}

function toolListMatchesClone(
  src: readonly { readonly id: string; readonly status: string; readonly outputPreview?: string; readonly durationMs: number }[] | undefined,
  cloned: readonly { readonly id: string; readonly status: string; readonly outputPreview?: string; readonly durationMs: number }[] | undefined,
): boolean {
  if (src === cloned) return true;
  if (!src || !cloned || src.length !== cloned.length) return false;
  for (let i = 0; i < src.length; i += 1) {
    const a = src[i]!;
    const b = cloned[i]!;
    if (
      a.id !== b.id ||
      a.status !== b.status ||
      a.durationMs !== b.durationMs ||
      (a.outputPreview?.length ?? -1) !== (b.outputPreview?.length ?? -1)
    ) {
      return false;
    }
  }
  return true;
}

function messageCompactionKey(msg: MessageItem | undefined): string | undefined {
  const c = msg?.compaction;
  if (!c) return undefined;
  return `${c.compactionId ?? ""}:${c.beforeTokens ?? ""}:${c.afterTokens ?? ""}:${c.summary?.length ?? -1}`;
}

function messageSystemContextKey(
  msg: MessageItem | undefined,
): string | undefined {
  const s = msg?.systemContext;
  if (!s) return undefined;
  return `${s.label}:${s.severity ?? ""}:${s.code ?? ""}:${s.title ?? ""}:${s.detail.length}:${s.actionUrl ?? ""}:${s.retryCommand ?? ""}`;
}

function messageArtifactsKey(msg: MessageItem | undefined): string | undefined {
  const list = msg?.artifacts;
  if (!list || list.length === 0) return undefined;
  return list.map((a) => `${a.id}:${a.revision}`).join("|");
}

function prefixMessageMatchesClone(src: MessageItem, cloned: MessageItem): boolean {
  if (
    src.id !== cloned.id ||
    src.content.length !== cloned.content.length ||
    (src.thinking?.length ?? -1) !== (cloned.thinking?.length ?? -1) ||
    src.streaming !== cloned.streaming ||
    src.turnChangesSeq !== cloned.turnChangesSeq ||
    src.turnNumber !== cloned.turnNumber ||
    src.cursorId !== cloned.cursorId ||
    src.elapsedMs !== cloned.elapsedMs ||
    (src.mediaAttachments?.length ?? -1) !== (cloned.mediaAttachments?.length ?? -1) ||
    src.receipt?.status !== cloned.receipt?.status ||
    (src.receipt?.detail?.length ?? -1) !== (cloned.receipt?.detail?.length ?? -1) ||
    messageCompactionKey(src) !== messageCompactionKey(cloned) ||
    messageSystemContextKey(src) !== messageSystemContextKey(cloned) ||
    messageArtifactsKey(src) !== messageArtifactsKey(cloned) ||
    (src.blocks?.length ?? -1) !== (cloned.blocks?.length ?? -1)
  ) {
    return false;
  }
  if (!toolListMatchesClone(src.toolCalls, cloned.toolCalls)) return false;
  if (!toolListMatchesClone(src.tools, cloned.tools)) return false;
  if (src.blocks && cloned.blocks) {
    for (let i = 0; i < src.blocks.length; i += 1) {
      const a = src.blocks[i]!;
      const b = cloned.blocks[i]!;
      if (a.kind !== b.kind) return false;
      if (a.kind === "tools" && b.kind === "tools") {
        if (!toolListMatchesClone(a.tools, b.tools)) return false;
      } else if (a.kind === "system_context" && b.kind === "system_context") {
        if (a.note.detail.length !== b.note.detail.length) return false;
      } else if (
        a.kind !== "tools" &&
        a.kind !== "system_context" &&
        b.kind !== "tools" &&
        b.kind !== "system_context"
      ) {
        if (a.text.length !== b.text.length) return false;
      }
    }
  }
  return true;
}

function measureTailSignature(list: MessageItem[]): Omit<
  CachedSessionMessages,
  "sourceRef" | "cloned"
> {
  const length = list.length;
  const tail = length > 0 ? list[length - 1] : undefined;
  const tailBlocks = tail?.blocks;
  const tailLastBlock =
    tailBlocks && tailBlocks.length > 0
      ? tailBlocks[tailBlocks.length - 1]
      : undefined;
  const tailLastBlockLen = tailLastBlock
    ? tailLastBlock.kind === "tools"
      ? tailLastBlock.tools.length
      : tailLastBlock.kind === "system_context"
        ? tailLastBlock.note.detail.length
        : tailLastBlock.text.length
    : -1;
  return {
    length,
    tailId: tail?.id,
    tailContentLen: tail ? tail.content.length : -1,
    tailThinkingLen: tail?.thinking !== undefined ? tail.thinking.length : -1,
    tailBlocksLen: tailBlocks ? tailBlocks.length : -1,
    tailLastBlockLen,
    tailStreaming: tail?.streaming,
    tailToolsLen:
      tail?.toolCalls !== undefined
        ? tail.toolCalls.length
        : tail?.tools !== undefined
          ? tail.tools.length
          : -1,
    tailRunningTools: countRunningTools(tail),
    tailElapsedMs: tail?.elapsedMs,
    tailTurnChangesSeq: tail?.turnChangesSeq,
    tailTurnNumber: tail?.turnNumber,
    tailCursorId: tail?.cursorId,
    tailReceiptStatus: tail?.receipt?.status,
    tailCompactionKey: messageCompactionKey(tail),
    tailSystemContextKey: messageSystemContextKey(tail),
    tailArtifactsKey: messageArtifactsKey(tail),
  };
}

function tailSignatureMatches(
  cached: CachedSessionMessages,
  sig: Omit<CachedSessionMessages, "sourceRef" | "cloned">,
): boolean {
  return (
    cached.length === sig.length &&
    cached.tailId === sig.tailId &&
    cached.tailContentLen === sig.tailContentLen &&
    cached.tailThinkingLen === sig.tailThinkingLen &&
    cached.tailBlocksLen === sig.tailBlocksLen &&
    cached.tailLastBlockLen === sig.tailLastBlockLen &&
    cached.tailStreaming === sig.tailStreaming &&
    cached.tailToolsLen === sig.tailToolsLen &&
    cached.tailRunningTools === sig.tailRunningTools &&
    cached.tailElapsedMs === sig.tailElapsedMs &&
    cached.tailTurnChangesSeq === sig.tailTurnChangesSeq &&
    cached.tailTurnNumber === sig.tailTurnNumber &&
    cached.tailCursorId === sig.tailCursorId &&
    cached.tailReceiptStatus === sig.tailReceiptStatus &&
    cached.tailCompactionKey === sig.tailCompactionKey &&
    cached.tailSystemContextKey === sig.tailSystemContextKey &&
    cached.tailArtifactsKey === sig.tailArtifactsKey
  );
}

/**
 * Fast structural snapshot cloner replacing 60Hz deep `structuredClone(state)`.
 *
 * Clones the top-level `DesktopSnapshot`, top-level arrays, record maps, and
 * any active/dirty session's messages while reusing detached immutable arrays
 * for untouched inactive sessions (e.g., 2000-message histories).
 */
export function cloneDesktopSnapshotShallow(
  state: DesktopSnapshot,
  opts?: {
    readonly cache?: SnapshotCloneCache;
    readonly dirtyMessageSessions?: ReadonlySet<string>;
  },
): DesktopSnapshot {
  const cache = opts?.cache;
  const extraDirty = opts?.dirtyMessageSessions;
  const messagesBySession: Record<string, MessageItem[]> = {};

  if (cache) {
    const presentIds = new Set<string>();
    for (const [sid, list] of Object.entries(state.messagesBySession)) {
      presentIds.add(sid);
      const sig = measureTailSignature(list);
      const cached = cache.messagesBySession.get(sid);
      const isExplicitlyDirty =
        cache.allMessagesDirty ||
        cache.dirtyMessageSessions.has(sid) ||
        Boolean(extraDirty?.has(sid));

      if (
        cached &&
        !isExplicitlyDirty &&
        cached.sourceRef === list &&
        tailSignatureMatches(cached, sig)
      ) {
        messagesBySession[sid] = cached.cloned;
        continue;
      }

      let nextCloned: MessageItem[];
      const tail = list.length > 0 ? list[list.length - 1] : undefined;
      if (
        cached &&
        !cache.allMessagesDirty &&
        cached.sourceRef === list &&
        list.length === cached.length &&
        list.length > 0 &&
        cached.cloned.length === list.length &&
        tail &&
        tail.streaming === true &&
        cached.tailId === tail.id
      ) {
        // Streaming fast-path: reuse untouched prefix clones while still
        // detecting and re-cloning any earlier message mutated in place.
        nextCloned = cached.cloned.slice();
        for (let i = 0; i < list.length - 1; i += 1) {
          if (!prefixMessageMatchesClone(list[i]!, cached.cloned[i]!)) {
            nextCloned[i] = cloneMessageItem(list[i]!);
          }
        }
        nextCloned[nextCloned.length - 1] = cloneMessageItem(tail);
      } else {
        nextCloned = list.map(cloneMessageItem);
      }

      cache.messagesBySession.set(sid, {
        sourceRef: list,
        ...sig,
        cloned: nextCloned,
      });
      messagesBySession[sid] = nextCloned;
    }

    for (const cachedSid of cache.messagesBySession.keys()) {
      if (!presentIds.has(cachedSid)) {
        cache.messagesBySession.delete(cachedSid);
      }
    }
    cache.dirtyMessageSessions.clear();
    cache.allMessagesDirty = false;
  } else {
    for (const [sid, list] of Object.entries(state.messagesBySession)) {
      messagesBySession[sid] = list.map(cloneMessageItem);
    }
  }

  let hostHydrationByNode: Record<string, HostHydrationState> | undefined;
  if (state.hostHydrationByNode) {
    hostHydrationByNode = {};
    for (const [k, v] of Object.entries(state.hostHydrationByNode)) {
      hostHydrationByNode[k] = { ...v };
    }
  }

  const pendingApprovalsBySession: Record<string, PendingApproval> = {};
  for (const [k, v] of Object.entries(state.pendingApprovalsBySession)) {
    pendingApprovalsBySession[k] = { ...v };
  }

  const pendingQuestionsBySession: Record<string, PendingQuestion> = {};
  for (const [k, v] of Object.entries(state.pendingQuestionsBySession)) {
    pendingQuestionsBySession[k] = {
      ...v,
      options: v.options.map((o) => ({ ...o })),
      ...(v.schema ? { schema: cloneElicitationFormSchema(v.schema) } : {}),
    };
  }

  const externalEnginesByNode: Record<string, ExternalEngineInfo[]> = {};
  for (const [k, list] of Object.entries(state.externalEnginesByNode)) {
    externalEnginesByNode[k] = list.map(cloneExternalEngineInfo);
  }

  const mcpCatalogByNode: Record<string, HostMcpCatalogResponse> = {};
  for (const [k, catalog] of Object.entries(state.mcpCatalogByNode ?? {})) {
    mcpCatalogByNode[k] = cloneMcpCatalogResponse(catalog);
  }

  const quotaByNodeSource: Record<string, ProviderQuotaSnapshot> = {};
  for (const [k, snap] of Object.entries(state.quotaByNodeSource)) {
    quotaByNodeSource[k] = cloneProviderQuotaSnapshot(snap);
  }

  let chiefByNode: Record<string, ChiefNodeState> | undefined;
  if (state.chiefByNode) {
    chiefByNode = {};
    for (const [k, entry] of Object.entries(state.chiefByNode)) {
      chiefByNode[k] = cloneChiefNodeState(entry);
    }
  }

  return {
    ...state,
    ...(hostHydrationByNode ? { hostHydrationByNode } : {}),
    ...(state.historyStatusBySession
      ? { historyStatusBySession: { ...state.historyStatusBySession } }
      : {}),
    hiddenHostIds: [...state.hiddenHostIds],
    effortByModel: { ...state.effortByModel },
    modelCatalogByNode: { ...state.modelCatalogByNode },
    providersByNode: { ...state.providersByNode },
    mcpServersByNode: { ...state.mcpServersByNode },
    mcpCatalogByNode,
    externalEnginesByNode,
    quotaByNodeSource,
    ...(state.commandsBySessionKey
      ? { commandsBySessionKey: { ...state.commandsBySessionKey } }
      : {}),
    ...(state.runtimeEnginesByNode
      ? { runtimeEnginesByNode: { ...state.runtimeEnginesByNode } }
      : {}),
    ...(state.rolesByNode
      ? { rolesByNode: { ...state.rolesByNode } }
      : {}),
    ...(state.permissionsBaselineByNode
      ? { permissionsBaselineByNode: { ...state.permissionsBaselineByNode } }
      : {}),
    ...(state.envSettingsByNode
      ? { envSettingsByNode: { ...state.envSettingsByNode } }
      : {}),
    ...(state.sessionErrorsBySession
      ? { sessionErrorsBySession: { ...state.sessionErrorsBySession } }
      : {}),
    scopedErrors: (state.scopedErrors ?? []).map((e) => ({ ...e })),
    hosts: state.hosts.map(cloneHostNode),
    sessions: state.sessions.map(cloneSessionItem),
    draftSession: state.draftSession
      ? cloneSessionItem(state.draftSession)
      : null,
    activeWorkspace: state.activeWorkspace ? { ...state.activeWorkspace } : null,
    messagesBySession,
    pendingApprovalsBySession,
    pendingQuestionsBySession,
    queuedMessagesBySession: { ...state.queuedMessagesBySession },
    workItems: state.workItems.map((w) => ({ ...w })),
    ...(state.workByNode ? { workByNode: { ...state.workByNode } } : {}),
    ...(chiefByNode ? { chiefByNode } : {}),
    directNodes: state.directNodes.map((n) => ({ ...n })),
    settingsByNode: { ...state.settingsByNode },
    terminals: state.terminals.map((t) => ({ ...t })),
    gitStatusByCwd: { ...state.gitStatusByCwd },
    worktreesByRepo: { ...state.worktreesByRepo },
    ...(state.diffRevisionByCwd
      ? { diffRevisionByCwd: { ...state.diffRevisionByCwd } }
      : {}),
    lastUndoArchive: state.lastUndoArchive ? { ...state.lastUndoArchive } : null,
  };
}
