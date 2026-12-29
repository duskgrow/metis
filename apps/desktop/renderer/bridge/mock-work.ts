import { isForbiddenWorkspaceMetisPath } from "@metis/protocol/work";
import type {
  BridgePendingInteractionDto,
  CapabilityPackDto,
  CapabilityPackId,
  DesktopSnapshot,
  FixtureName,
  RendererBridge,
  SidecarMessageDto,
  SidecarThreadDto,
  WorkAcceptanceCheckDto,
  WorkActionRequest,
  WorkActionResponse,
  WorkArtifactDto,
  WorkArtifactId,
  WorkArtifactReadResponse,
  WorkAskPromoteRequest,
  WorkAskPromoteResponse,
  WorkAskRequest,
  WorkAskResponse,
  WorkAskStatusResponse,
  WorkAutopilotStatusDto,
  WorkBridgeClusterDto,
  WorkBridgeFeedItemDto,
  WorkBridgeNodeDto,
  WorkBridgeQuery,
  WorkBridgeResponse,
  WorkBridgeSessionSummaryDto,
  WorkBridgeSubagentSummaryDto,
  WorkCompiledBootContextDto,
  WorkContextPreviewDto,
  WorkCoordinatorQuery,
  WorkCoordinatorRequest,
  WorkCoordinatorResponse,
  WorkCreateRequest,
  WorkCreateResponse,
  WorkDetailResponse,
  WorkDigestResponse,
  WorkEdgeDto,
  WorkEventDto,
  WorkEvolutionLensView,
  WorkEvolveRequest,
  WorkEvolveResponse,
  WorkExecutionLeaseDto,
  WorkFrictionClusterDto,
  WorkFrictionClusterKind,
  WorkGlassBoxCardDto,
  WorkGraphResponse,
  WorkHeritageBundleDto,
  WorkHostSnapshotState,
  WorkHygieneResponse,
  WorkId,
  WorkIsolationKind,
  WorkLearningDecayBucket,
  WorkLearningDeckItemDto,
  WorkLearningLensView,
  WorkLeaseId,
  WorkLensQuery,
  WorkLensResponse,
  WorkLifeCheckInRequest,
  WorkLifeCheckInResponse,
  WorkLifeLensView,
  WorkLifePillarSummaryDto,
  WorkLifeRhythmItemDto,
  WorkListQuery,
  WorkLiveExecutionDto,
  WorkMemoryHitDto,
  WorkMountDto,
  WorkMountId,
  WorkMountRequest,
  WorkMountResponse,
  WorkPacksMutateRequest,
  WorkPacksResponse,
  WorkReadyFrontierEntryDto,
  WorkRecordDto,
  WorkRunDto,
  WorkRunId,
  WorkSessionBindRequest,
  WorkSessionBindResponse,
  WorkStageReadyHintDto,
  WorkStatus,
  WorkStreamEventDto,
  WorkStreamEventKind,
  WorkWorkspaceCapabilitiesDto,
} from "./types";

interface MockWorkDataset {
  works: WorkRecordDto[];
  edges: WorkEdgeDto[];
  artifacts: WorkArtifactDto[];
  artifactContents: Record<string, string>;
  runs: WorkRunDto[];
  leases: WorkExecutionLeaseDto[];
  events: WorkEventDto[];
  streamEvents: WorkStreamEventDto[];
  mounts: Record<string, WorkMountDto>;
  qaAnswers: Record<string, { answer: string; workId: WorkId }>;
  sessionBindings: Record<string, WorkId>;
  coordinatorSessions: Record<string, string>;
  installedPacks: CapabilityPackDto[];
  autopilot: WorkAutopilotStatusDto;
  nextSeq: number;
  nextStreamSeq: number;
  nextId: number;
  promotedPaths: Set<string>;
}

function buildWorkspaceCapabilities(
  mount: WorkMountDto | null,
): WorkWorkspaceCapabilitiesDto {
  if (!mount || mount.driver === "null") {
    return {
      driver: "null",
      supportsIsolatedCheckout: false,
      isolationKind: "none",
      supportsBranchRef: false,
      supportsDiff: false,
      supportsPublishReview: false,
      supportsConcurrentWriteLeases: false,
      supportsCheckpointCommit: false,
      supportsIsolatedIntegration: false,
      supportsMergeBaseDiff: false,
    };
  }
  if (mount.driver === "git") {
    return {
      driver: "git",
      supportsIsolatedCheckout: true,
      isolationKind: "git_worktree",
      supportsBranchRef: true,
      supportsDiff: true,
      supportsPublishReview: true,
      supportsConcurrentWriteLeases: true,
      supportsCheckpointCommit: true,
      supportsIsolatedIntegration: true,
      supportsMergeBaseDiff: true,
    };
  }
  return {
    driver: mount.driver,
    supportsIsolatedCheckout: false,
    isolationKind: "none",
    supportsBranchRef: false,
    supportsDiff: false,
    supportsPublishReview: false,
    supportsConcurrentWriteLeases: false,
    supportsCheckpointCommit: false,
    supportsIsolatedIntegration: false,
    supportsMergeBaseDiff: false,
  };
}

function deriveMockLiveExecution(
  work: WorkRecordDto,
  dataset: MockWorkDataset,
): WorkLiveExecutionDto {
  const workRuns = dataset.runs.filter((r) => r.workId === work.id);
  const latestRun =
    workRuns.find((r) => r.status === "running" || r.status === "queued") ??
    workRuns[0] ??
    null;

  const inferRoleId = (run: WorkRunDto | null): string | null => {
    if (!run) return null;
    if (run.kind === "audit") return "reviewer";
    if (run.kind === "ask") return "explorer";
    if (run.kind === "router") return "planner";
    if (run.kind === "execute") return "orchestrator";
    return null;
  };

  if (latestRun?.status === "running") {
    return {
      state:
        latestRun.kind === "audit"
          ? "auditing"
          : latestRun.kind === "ask"
            ? "discussing"
            : "running",
      runId: latestRun.id,
      sessionId: latestRun.executorId,
      roleId: inferRoleId(latestRun),
      stage: latestRun.stage ?? work.status,
      stopReason: latestRun.stopReason ?? null,
      summary: latestRun.summary || null,
      updatedAt: latestRun.endedAt ?? latestRun.startedAt,
    };
  }
  if (latestRun?.status === "queued") {
    return {
      state: "queued",
      runId: latestRun.id,
      sessionId: latestRun.executorId,
      roleId: inferRoleId(latestRun),
      stage: latestRun.stage ?? work.status,
      stopReason: latestRun.stopReason ?? null,
      summary: latestRun.summary || null,
      updatedAt: latestRun.startedAt,
    };
  }
  if (latestRun?.status === "paused") {
    return {
      state: "paused",
      runId: latestRun.id,
      sessionId: latestRun.executorId,
      roleId: inferRoleId(latestRun),
      stage: latestRun.stage ?? work.status,
      stopReason: latestRun.stopReason ?? "user_paused",
      summary: latestRun.summary || null,
      updatedAt: latestRun.endedAt ?? latestRun.startedAt,
    };
  }
  if (work.status === "review") {
    return {
      state: "awaiting_human",
      runId: latestRun?.id ?? null,
      sessionId: latestRun?.executorId ?? null,
      roleId: inferRoleId(latestRun),
      stage: "review",
      stopReason: latestRun?.stopReason ?? "ready_for_review",
      summary: latestRun?.summary ?? (work.summary || null),
      updatedAt: latestRun?.endedAt ?? work.updatedAt,
    };
  }
  if (work.status === "blocked") {
    return {
      state: "waiting_human",
      runId: latestRun?.id ?? null,
      sessionId: latestRun?.executorId ?? null,
      roleId: inferRoleId(latestRun),
      stage: "blocked",
      stopReason: latestRun?.stopReason ?? "blocked_external",
      summary: work.summary || null,
      updatedAt: work.updatedAt,
    };
  }
  if (latestRun?.status === "failed") {
    return {
      state: "failed",
      runId: latestRun.id,
      sessionId: latestRun.executorId,
      roleId: inferRoleId(latestRun),
      stage: latestRun.stage ?? work.status,
      stopReason: latestRun.stopReason ?? "error",
      summary: latestRun.summary || null,
      updatedAt: latestRun.endedAt ?? latestRun.startedAt,
    };
  }
  if (work.status === "shaping" && work.traits.discussing === true) {
    return {
      state: "discussing",
      runId: latestRun?.id ?? null,
      sessionId: latestRun?.executorId ?? null,
      roleId: "orchestrator",
      stage: "shaping",
      stopReason: null,
      summary:
        typeof work.traits.redirectNote === "string" && work.traits.redirectNote
          ? work.traits.redirectNote
          : "正在与主对话重新对齐方案说明",
      updatedAt: work.updatedAt,
    };
  }
  return {
    state: "idle",
    runId: latestRun?.id ?? null,
    sessionId: latestRun?.executorId ?? null,
    roleId: inferRoleId(latestRun),
    stage: work.status,
    stopReason:
      latestRun?.stopReason ??
      (work.status === "done"
        ? "completed"
        : work.status === "superseded"
          ? "superseded"
          : work.status === "composted"
            ? "composted"
            : null),
    summary: latestRun?.summary ?? null,
    updatedAt: work.updatedAt,
  };
}

function projectMockStageReady(
  work: WorkRecordDto,
): WorkStageReadyHintDto | null {
  if (
    work.status === "review" ||
    work.status === "done" ||
    work.status === "superseded" ||
    work.status === "composted"
  ) {
    return null;
  }
  const validate = (
    hint: WorkStageReadyHintDto | null,
  ): WorkStageReadyHintDto | null => {
    if (!hint) return null;
    const isShapingReadyCarryover =
      work.status === "ready" &&
      (hint.fromStage == null || hint.fromStage === "shaping");
    if (
      hint.fromStage &&
      hint.fromStage !== work.status &&
      !isShapingReadyCarryover
    ) {
      return null;
    }
    if (
      hint.targetStage &&
      hint.targetStage === work.status &&
      !isShapingReadyCarryover
    ) {
      return null;
    }
    return hint;
  };
  if (work.stageReady !== undefined) {
    return validate(work.stageReady ?? null);
  }
  const raw = work.traits?.lastStageReady;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const summary =
    typeof rec.summary === "string" && rec.summary.trim()
      ? rec.summary.trim()
      : "";
  const emittedAt =
    typeof rec.emittedAt === "string" && rec.emittedAt.trim()
      ? rec.emittedAt.trim()
      : "";
  if (!summary || !emittedAt) return null;
  return validate({
    summary,
    emittedAt,
    ...(typeof rec.fromStage === "string"
      ? { fromStage: rec.fromStage as WorkStatus }
      : {}),
    ...(typeof rec.targetStage === "string"
      ? { targetStage: rec.targetStage as WorkStatus }
      : {}),
    ...(typeof rec.originRoleId === "string"
      ? { originRoleId: rec.originRoleId }
      : {}),
    ...(typeof rec.sessionId === "string" ? { sessionId: rec.sessionId } : {}),
    ...(Array.isArray(rec.artifactIds)
      ? {
          artifactIds: rec.artifactIds.filter(
            (id): id is WorkArtifactId => typeof id === "string",
          ),
        }
      : {}),
  });
}

function buildMockContextPreview(
  work: WorkRecordDto,
  artifacts: readonly WorkArtifactDto[],
  edges: readonly WorkEdgeDto[],
  mount: WorkMountDto | null,
  previewRoleId?: string,
): WorkContextPreviewDto {
  const sections: string[] = ["WORK_HEADER"];
  const lines: string[] = [
    `[WORK_HEADER]`,
    `work_id=${work.id} status=${work.status} revision=${work.revision} title=${work.title}`,
    ...(mount ? [`workspace=${mount.rootPath}`] : []),
  ];
  if (work.livingSpec.trim()) {
    sections.push("LIVING_SPEC");
    lines.push("", "[LIVING_SPEC]", work.livingSpec.trim());
  }
  if (work.acceptance.length > 0) {
    sections.push("ACCEPTANCE_AND_OUTPUTS");
    lines.push(
      "",
      "[ACCEPTANCE_AND_OUTPUTS]",
      ...work.acceptance.map((c) => `- [pending] ${c}`),
    );
  }
  const freshArtifacts = artifacts.filter((a) => a.freshness === "fresh").slice(0, 8);
  if (freshArtifacts.length > 0) {
    sections.push("ARTIFACTS_L1");
    lines.push(
      "",
      "[ARTIFACTS_L1]",
      ...freshArtifacts.map((a) => `- ${a.id} (${a.kind}): ${a.title} — ${a.l1Summary}`),
    );
  }
  const blockers = edges.filter(
    (e) => e.kind === "blocks" && e.toId === work.id,
  );
  if (blockers.length > 0 || work.stageReady) {
    sections.push("HANDOFF_AND_GRAPH");
    lines.push("", "[HANDOFF_AND_GRAPH]");
    if (work.stageReady) {
      lines.push(`last_stage_ready: ${work.stageReady.summary}`);
    }
    if (blockers.length > 0) {
      lines.push(`blockers: ${blockers.map((b) => b.fromId).join(", ")}`);
    }
  }
  sections.push("STAGE_DIRECTIVE");
  const effectiveRole = previewRoleId?.trim() || "orchestrator";
  lines.push(
    "",
    "[STAGE_DIRECTIVE]",
    `stage=${work.status} role=${effectiveRole}: follow living spec and emit work_signal(stage_ready) when deliverables are verified.`,
  );
  const text = lines.join("\n");
  const byteLength = new TextEncoder().encode(text).byteLength;
  return {
    workId: work.id,
    revision: work.revision,
    stage: work.status,
    ...(previewRoleId?.trim() ? { roleId: previewRoleId.trim() } : {}),
    text,
    byteLength,
    maxBytes: 3600,
    hash: `mock_${work.id}_v${work.revision}_${effectiveRole}`,
    sections,
    artifactCount: freshArtifacts.length,
    blockerCount: blockers.length,
    truncated: byteLength > 3600,
  };
}

function enrichWorkRecord(
  work: WorkRecordDto,
  dataset: MockWorkDataset,
): WorkRecordDto {
  const activeLeases = dataset.leases.filter(
    (l) => l.workId === work.id && l.status === "active",
  );
  const stageReady = projectMockStageReady(work);
  return {
    ...work,
    liveExecution: deriveMockLiveExecution(work, dataset),
    activeLeases,
    stageReady,
  };
}

function buildArtifactRefs(
  workArtifacts: readonly WorkArtifactDto[],
): WorkGlassBoxCardDto["l3"]["artifactRefs"] {
  return workArtifacts.map((a) => ({
    artifactId: a.id,
    kind: a.kind,
    title: a.title,
    ...(a.stage ? { stage: a.stage } : {}),
    ...(a.mimeType ? { mimeType: a.mimeType } : {}),
    ...(a.originRoleId ? { originRoleId: a.originRoleId } : {}),
    contentHash: a.contentHash,
    uri: `metis-cas://${a.contentHash}`,
  }));
}

function pushMockStreamEvent(
  dataset: MockWorkDataset,
  kind: WorkStreamEventKind,
  opts?: {
    readonly workId?: WorkId | null;
    readonly runId?: WorkRunId | null;
    readonly sessionId?: string | null;
    readonly projectKey?: string | null;
    readonly work?: WorkRecordDto;
    readonly payload?: Readonly<Record<string, unknown>>;
  },
): WorkStreamEventDto {
  const ev: WorkStreamEventDto = {
    streamSeq: dataset.nextStreamSeq++,
    kind,
    ts: new Date().toISOString(),
    ...(opts?.workId !== undefined ? { workId: opts.workId } : {}),
    ...(opts?.runId !== undefined ? { runId: opts.runId } : {}),
    ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    ...(opts?.projectKey !== undefined ? { projectKey: opts.projectKey } : {}),
    ...(opts?.work ? { work: enrichWorkRecord(opts.work, dataset) } : {}),
    ...(opts?.payload ? { payload: opts.payload } : {}),
  };
  dataset.streamEvents.push(ev);
  if (dataset.streamEvents.length > 200) {
    dataset.streamEvents.splice(0, dataset.streamEvents.length - 200);
  }
  return ev;
}

const MOCK_STATUS_BADGE: Readonly<Record<WorkStatus, string>> = {
  shaping: "立项",
  plan_review: "方案评审",
  ready: "待开始",
  active: "进行中",
  blocked: "阻塞",
  review: "待确认",
  done: "已完成",
  superseded: "已替换",
  composted: "已放弃 · 保留经验",
};

const EMPTY_COUNTS: Record<WorkStatus, number> = {
  shaping: 0,
  plan_review: 0,
  ready: 0,
  active: 0,
  blocked: 0,
  review: 0,
  done: 0,
  superseded: 0,
  composted: 0,
};

function sanitizeMermaidText(raw: string): string {
  return raw
    .replace(/["'`[\]{}()|;#\\<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 38);
}

function toNodeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_]/g, "_");
}

function buildMockMermaid(
  works: readonly WorkRecordDto[],
  edges: readonly WorkEdgeDto[],
  direction: "LR" | "TD" = "LR",
): string {
  const lines = [`flowchart ${direction}`];
  if (works.length === 0) {
    lines.push('  empty["暂无 Work 节点"]');
    return lines.join("\n");
  }
  const idSet = new Set(works.map((w) => w.id));
  for (const w of works) {
    const label = sanitizeMermaidText(
      w.projectKey ? `${w.projectKey} · ${w.title}` : w.title,
    );
    lines.push(`  ${toNodeId(w.id)}["${label} · ${w.status}"]`);
  }
  for (const e of edges) {
    if (!idSet.has(e.fromId) || !idSet.has(e.toId)) continue;
    const from = toNodeId(e.fromId);
    const to = toNodeId(e.toId);
    if (e.kind === "contradicts") {
      lines.push(`  ${from} -.->|"contradicts"| ${to}`);
    } else if (e.kind === "supersedes") {
      lines.push(`  ${from} -.->|"supersedes"| ${to}`);
    } else if (e.kind === "discovered_from") {
      lines.push(`  ${from} -.->|"discovered"| ${to}`);
    } else if (e.kind === "relates_to") {
      lines.push(`  ${from} ---|"relates"| ${to}`);
    } else if (e.kind === "parent_of") {
      lines.push(`  ${from} -->|"parent"| ${to}`);
    } else {
      lines.push(`  ${from} -->|"blocks"| ${to}`);
    }
  }
  return lines.join("\n");
}

function computeCounts(works: readonly WorkRecordDto[]): Record<WorkStatus, number> {
  const counts: Record<WorkStatus, number> = { ...EMPTY_COUNTS };
  for (const w of works) counts[w.status] += 1;
  return counts;
}

function buildMockAcceptanceChecks(
  work: WorkRecordDto,
  workArtifacts: readonly WorkArtifactDto[],
): readonly WorkAcceptanceCheckDto[] {
  if (work.id === "wrk_review_ipc" && work.acceptance.length >= 3) {
    return [
      {
        text: work.acceptance[0]!,
        verdict: "verified",
        evidence: "work-dispatch 回归与独立审查通过",
        artifactId: "art_review_audit",
        verifiedBy: "reviewer",
      },
      {
        text: work.acceptance[1]!,
        verdict: work.status === "done" ? "verified" : "attention",
        evidence:
          work.status === "done"
            ? "已由人类实机确认通过"
            : "需你实机确认深浅双主题截图",
        artifactId: "art_ui_preview_png",
      },
      {
        text: work.acceptance[2]!,
        verdict: "verified",
        evidence: "verify:ui 与静态契约门禁通过",
        artifactId: "art_ui_proof",
        verifiedBy: "ci",
      },
      ...work.acceptance.slice(3).map((text) => ({
        text,
        verdict: (work.status === "done" ? "verified" : "pending") as
          | "verified"
          | "pending",
      })),
    ];
  }
  const doneMap =
    work.traits.acceptanceDone && typeof work.traits.acceptanceDone === "object"
      ? (work.traits.acceptanceDone as Readonly<Record<string, unknown>>)
      : {};
  const firstProof = workArtifacts.find(
    (a) => a.kind === "proof" || a.kind === "review",
  );
  return work.acceptance.map((text, idx) => {
    if (work.status === "done" || doneMap[text] === true) {
      return {
        text,
        verdict: "verified" as const,
        evidence: work.status === "done" ? "已完成归档核验" : "已通过自动化验证",
        ...(firstProof ? { artifactId: firstProof.id } : {}),
      };
    }
    if (work.status === "review") {
      return idx === 0
        ? {
            text,
            verdict: "attention" as const,
            evidence: "待你最终确认",
            ...(firstProof ? { artifactId: firstProof.id } : {}),
          }
        : {
            text,
            verdict: "verified" as const,
            evidence: "已通过自动验证",
            ...(firstProof ? { artifactId: firstProof.id } : {}),
          };
    }
    return { text, verdict: "pending" as const };
  });
}

function buildCardForWork(
  work: WorkRecordDto,
  dataset: MockWorkDataset,
): WorkGlassBoxCardDto {
  const conflictEdges = dataset.edges.filter(
    (e) =>
      e.kind === "contradicts" &&
      (e.fromId === work.id || e.toId === work.id),
  );
  const hasActiveConflict = conflictEdges.some((e) => {
    const peerId = e.fromId === work.id ? e.toId : e.fromId;
    const peer = dataset.works.find((w) => w.id === peerId);
    return peer && peer.status !== "superseded" && peer.status !== "composted";
  });
  const workArtifacts = dataset.artifacts.filter((a) => a.workId === work.id);
  const workRuns = dataset.runs.filter((r) => r.workId === work.id);
  const workEvents = dataset.events.filter((e) => e.workId === work.id);
  const minSeq = workEvents[0]?.seq ?? 1;
  const maxSeq = workEvents[workEvents.length - 1]?.seq ?? minSeq;

  if (hasActiveConflict) {
    const peerEdge = conflictEdges[0];
    const peerId = peerEdge
      ? peerEdge.fromId === work.id
        ? peerEdge.toId
        : peerEdge.fromId
      : undefined;
    const peerWork = peerId
      ? dataset.works.find((w) => w.id === peerId)
      : undefined;
    const peerTitle = peerWork?.title ?? "既有策略";
    const checklist = [
      "已核验不可逆影响范围（旧版桌面端需重新完成鉴权握手）",
      "已复核决策依据与对照方案的兼容性权衡",
    ];
    return {
      cardId: `crd_${work.id}`,
      workId: work.id,
      kind: "conflict",
      attentionLevel: "L3",
      createdAt: work.updatedAt,
      l1: {
        badge: "方案分歧",
        title: work.title,
        deltaLine: `与「${peerTitle}」存在互斥决策，需明确取舍后解冻`,
        risk: "high",
        reversible: false,
        intentionalFriction: true,
        confidence: 0.91,
        actions: [
          {
            id: "approve",
            label: "批准新方案",
            primary: true,
            requiresChecklist: checklist,
          },
          { id: "redirect", label: "改向调整" },
          { id: "defer", label: "延后" },
          { id: "ask_followup", label: "就地追问" },
        ],
      },
      l2: {
        rationale:
          work.livingSpec ||
          "短生命周期 Token + 静默续期可将凭据泄露窗口从进程生命周期收敛至 `15min`，但会破坏旧版客户端的静态 Cookie 复用假设。",
        rejectedOptions: [
          {
            option: "永久保留静态 LaunchToken Cookie",
            reasonRejected: "远程公网中继场景下泄露暴露面过大，无法按设备粒度即时吊销",
            tradeoffs: { 兼容性: "最优", 安全性: "偏弱" },
          },
          {
            option: "双轨并存且永不废弃旧 Cookie",
            reasonRejected: "鉴权中间件维护两套会话状态机，测试矩阵翻倍",
          },
        ],
        semanticDiffChunks: [
          {
            scope: "packages/agent-server/src/auth.ts",
            changeKind: "contract",
            summary: "引入 15min 滚动 Session Token 与 Refresh 续期端点",
            files: ["packages/agent-server/src/auth.ts"],
          },
        ],
        testProofs: [
          {
            label: "auth-exchange.test.ts",
            status: "passed",
            summary: "14/14 鉴权握手与重放防护测试通过",
            artifactId: workArtifacts[0]?.id,
          },
        ],
        seamfulBlindspots: [
          "尚未在弱网高延迟（>600ms RTT）下实测连续并发续期竞态",
          "旧版 v0.1 移动客户端未做灰度升级提示",
        ],
        acceptanceChecks: buildMockAcceptanceChecks(work, workArtifacts),
      },
      l3: {
        artifactRefs: buildArtifactRefs(workArtifacts),
        runIds: workRuns.map((r) => r.id),
        eventSeqRange: [minSeq, maxSeq],
        ...(work.workspaceMountId
          ? {
              workspaceDiffRef: {
                mountId: work.workspaceMountId,
                fromSnapId: "a1b2c3d",
                toSnapId: "HEAD",
              },
            }
          : {}),
      },
    };
  }

  if (work.status === "review") {
    return {
      cardId: `crd_${work.id}`,
      workId: work.id,
      kind: "review",
      attentionLevel: "L2",
      createdAt: work.updatedAt,
      l1: {
        badge: "待审阅",
        title: work.title,
        deltaLine:
          "16 条 Work IPC 通道与老节点 404 静默降级已接通，全部静态与契约门禁通过",
        risk: "low",
        reversible: true,
        intentionalFriction: false,
        confidence: 0.94,
        actions: [
          { id: "approve", label: "批准完成", primary: true },
          { id: "redirect", label: "改向" },
          { id: "defer", label: "延后" },
          { id: "ask_followup", label: "就地追问" },
        ],
      },
      l2: {
        rationale:
          work.livingSpec ||
          "本次改动严格遵守 **单层原生工作台** 约束：\n\n1. `node-rpc-dispatch.ts` 严格区分 HTTP 404 路由缺失（降级为 `{ supported: false }`）与业务 `ERR_NOT_FOUND`；\n2. 渲染端消费 OKLCH `--metis-*` 令牌，0 硬编码色值；\n3. 原因与影响详情本地即时展开，零额外等待。",
        rejectedOptions: [
          {
            option: "为老节点返回假演示 Work 数据",
            reasonRejected: "违反设计指南红线 #6（live 运行时严禁注入 Mock 兜底）",
          },
          {
            option: "在 Desktop 中新造一套 Turn Diff 渲染器",
            reasonRejected: "重复造轮子，改为仅在已挂载目录时条件复用现有 DiffView",
          },
        ],
        semanticDiffChunks: [
          {
            scope: "apps/desktop/src/node-rpc-dispatch.ts",
            changeKind: "logic",
            summary: "新增 dispatchWork 与 404 / ERR_NOT_FOUND 精确区分",
            files: [
              "apps/desktop/src/node-rpc-dispatch.ts",
              "apps/desktop/src/ipc-contract.ts",
            ],
          },
          {
            scope: "apps/desktop/renderer/components/WorkView.tsx",
            changeKind: "logic",
            summary: "落地控制室态势总览、因果关系图谱与规划助手停靠栏",
            files: [
              "apps/desktop/renderer/components/WorkView.tsx",
              "apps/desktop/renderer/styles/work-view.css",
            ],
          },
        ],
        testProofs: [
          {
            label: "work-dispatch.test.ts",
            status: "passed",
            summary: "HTTP 404 老节点降级与 ERR_NOT_FOUND 透传断言全部通过",
            artifactId: workArtifacts[0]?.id,
          },
          {
            label: "verify:ui (WorkView matrix)",
            status: "passed",
            summary: "深浅双主题 × 1440/960 视口 0 溢出、0 控制台错误",
            artifactId: workArtifacts[1]?.id,
          },
        ],
        seamfulBlindspots: [
          "多节点同时切换时，未自动预拉取非激活节点的图谱 DAG（按需拉取以节省带宽）",
        ],
        acceptanceChecks: buildMockAcceptanceChecks(work, workArtifacts),
      },
      l3: {
        artifactRefs: buildArtifactRefs(workArtifacts),
        runIds: workRuns.map((r) => r.id),
        eventSeqRange: [minSeq, maxSeq],
        ...(work.workspaceMountId
          ? {
              workspaceDiffRef: {
                mountId: work.workspaceMountId,
                fromSnapId: "a1b2c3d",
                toSnapId: "HEAD",
              },
            }
          : {}),
      },
    };
  }

  return {
    cardId: `crd_${work.id}`,
    workId: work.id,
    kind: "decision",
    attentionLevel: work.status === "ready" ? "L1" : "L0",
    createdAt: work.updatedAt,
    l1: {
      badge:
        work.traits.metaWork === true || work.traits.lens === "evolution"
          ? "流程改进项"
          : work.cadence === "decaying"
            ? "间隔复习"
            : work.cadence === "recurring"
              ? "周期习惯"
              : MOCK_STATUS_BADGE[work.status],
      title: work.title,
      deltaLine: work.summary || "点击查看详细说明、验收标准与文档",
      risk: "low",
      reversible: true,
      intentionalFriction: false,
      confidence: 0.86,
      actions: [
        { id: "approve", label: "推进状态", primary: true },
        { id: "ask_followup", label: "就地追问" },
      ],
    },
    l2: {
      rationale: work.livingSpec || work.summary || "尚无详细说明。",
      rejectedOptions: [],
      semanticDiffChunks: [],
      testProofs: [],
      seamfulBlindspots:
        work.traits.stale === true
          ? ["检测到上游依赖或文件发生变更，建议重新核对方案说明"]
          : [],
      acceptanceChecks: buildMockAcceptanceChecks(work, workArtifacts),
    },
    l3: {
      artifactRefs: buildArtifactRefs(workArtifacts),
      runIds: workRuns.map((r) => r.id),
      eventSeqRange: [minSeq, maxSeq],
    },
  };
}

function buildDigestFromDataset(dataset: MockWorkDataset): WorkDigestResponse {
  const counts = computeCounts(dataset.works);
  const cards = dataset.works.map((w) => buildCardForWork(w, dataset));
  const conflictCards = cards.filter((c) => c.kind === "conflict");
  const pendingReviewCards = cards.filter(
    (c) => c.kind === "review" && !conflictCards.some((cc) => cc.workId === c.workId),
  );
  const topReady: WorkReadyFrontierEntryDto[] = dataset.works
    .filter((w) => w.status === "ready")
    .sort((a, b) => b.priorityScore - a.priorityScore)
    .slice(0, 8)
    .map((w, idx) => ({
      work: enrichWorkRecord(w, dataset),
      computedScore: Number((w.priorityScore + (idx === 0 ? 12 : 4)).toFixed(1)),
      focusWeight: w.projectKey === "metis" ? 1.2 : 1.0,
      downstreamBlocksCount: dataset.edges.filter(
        (e) => e.fromId === w.id && e.kind === "blocks",
      ).length,
      urgency: w.cadence === "decaying" ? 0.85 : 0.65,
    }));

  const staleWorkIds = dataset.works
    .filter((w) => w.traits.stale === true)
    .map((w) => w.id);

  return {
    ok: true,
    supported: true,
    generatedAt: "2026-12-21T11:30:00.000Z",
    attentionLevel: "L2",
    backpressure: {
      backpressured: pendingReviewCards.length >= 6,
      pendingReviews: pendingReviewCards.length + conflictCards.length,
      maxPendingReviews: 6,
      recommendedAction:
        pendingReviewCards.length >= 6
          ? "pause_execute_run_audit_or_hygiene"
          : "dispatch_execute",
    },
    counts,
    topReady,
    pendingReviewCards,
    conflictCards,
    staleWorkIds,
    activeRuns: dataset.runs.filter(
      (r) => r.status === "running" || r.status === "queued",
    ),
    pool: {
      maxWorkers: 3,
      humanPrioritySlots: 1,
      activeBackground: 1,
      activeHuman: 0,
      availableBackground: 2,
      availableHuman: 1,
    },
    schemaVersion: 1,
  };
}

function buildGraphFromDataset(
  dataset: MockWorkDataset,
  opts?: { project?: string; includeTerminal?: boolean; direction?: "LR" | "TD" },
): WorkGraphResponse {
  const includeTerminal = opts?.includeTerminal === true;
  const works = dataset.works.filter((w) => {
    if (!includeTerminal && (w.status === "done" || w.status === "superseded" || w.status === "composted")) {
      return false;
    }
    if (opts?.project && w.projectKey !== opts.project) return false;
    return true;
  });
  const idSet = new Set(works.map((w) => w.id));
  const edges = dataset.edges.filter(
    (e) => idSet.has(e.fromId) && idSet.has(e.toId),
  );
  const digest = buildDigestFromDataset(dataset);
  return {
    ok: true,
    works: works.map((w) => enrichWorkRecord(w, dataset)),
    edges,
    readyFrontier: digest.topReady,
    mermaid: buildMockMermaid(works, edges, opts?.direction ?? "LR"),
    counts: digest.counts,
  };
}

const MS_PER_DAY = 86_400_000;
const MS_PER_HOUR = 3_600_000;

function computeMockFsrsRetrievability(
  elapsedDays: number,
  stabilityDays: number,
): number {
  const safeS = Math.max(0.1, Number.isFinite(stabilityDays) ? stabilityDays : 1);
  const safeT = Math.max(0, Number.isFinite(elapsedDays) ? elapsedDays : 0);
  return Math.pow(1 + (19 / 81) * (safeT / safeS), -0.5);
}

function solveMockFsrsThresholdDays(
  stabilityDays: number,
  targetRetrievability: number,
): number {
  const safeS = Math.max(0.1, Number.isFinite(stabilityDays) ? stabilityDays : 1);
  const safeTarget = Math.min(
    0.99,
    Math.max(0.1, Number.isFinite(targetRetrievability) ? targetRetrievability : 0.9),
  );
  const raw = safeS * (81 / 19) * (Math.pow(safeTarget, -2) - 1);
  return Number.isFinite(raw) && raw > 0 ? Math.min(365_000, raw) : 0;
}

function round4(val: number): number {
  return Number.isFinite(val) ? Number(val.toFixed(4)) : 0;
}

function buildMockLearningLens(
  dataset: MockWorkDataset,
  nowMs: number = Date.now(),
): WorkLearningLensView {
  const nowIso = new Date(nowMs).toISOString();
  const decayingWorks = dataset.works.filter(
    (w) =>
      w.cadence === "decaying" &&
      w.status !== "superseded" &&
      w.status !== "composted",
  );
  const dueNow: WorkLearningDeckItemDto[] = [];
  const within24h: WorkLearningDeckItemDto[] = [];
  const within7d: WorkLearningDeckItemDto[] = [];
  const within14d: WorkLearningDeckItemDto[] = [];
  const stable: WorkLearningDeckItemDto[] = [];
  const prerequisiteFrontier: WorkLearningDeckItemDto[] = [];

  let mastered = 0;
  let retentionSum = 0;

  for (const work of decayingWorks) {
    const cs = work.cadenceState;
    const stabilityDays =
      typeof cs.stabilityDays === "number" && Number.isFinite(cs.stabilityDays)
        ? Math.max(0.1, cs.stabilityDays)
        : 2;
    const targetRetrievability =
      typeof cs.targetRetrievability === "number" &&
      Number.isFinite(cs.targetRetrievability)
        ? Math.min(0.99, Math.max(0.1, cs.targetRetrievability))
        : 0.9;
    const rawAnchor =
      typeof cs.lastReviewedAt === "string" && Number.isFinite(Date.parse(cs.lastReviewedAt))
        ? Date.parse(cs.lastReviewedAt)
        : Number.isFinite(Date.parse(work.updatedAt))
          ? Date.parse(work.updatedAt)
          : nowMs;
    const elapsedDays = Math.max(0, (nowMs - rawAnchor) / MS_PER_DAY);
    const rawR = computeMockFsrsRetrievability(elapsedDays, stabilityDays);
    const retrievability = round4(Math.min(1, Math.max(0, rawR)));
    const thresholdDays = solveMockFsrsThresholdDays(
      stabilityDays,
      targetRetrievability,
    );
    const rawDaysUntil = Math.max(0, thresholdDays - elapsedDays);
    const daysUntilTarget = round4(rawDaysUntil);
    const hoursUntilTarget = round4(rawDaysUntil * 24);
    const dueAt = new Date(rawAnchor + thresholdDays * MS_PER_DAY).toISOString();
    const rawReviewCount =
      typeof cs.reviewCount === "number"
        ? cs.reviewCount
        : typeof cs.reps === "number"
          ? cs.reps
          : 0;
    const reviewCount = Math.max(0, Math.trunc(rawReviewCount));
    const isDueNow = work.status === "ready" || rawR < targetRetrievability;
    const isMastered = work.status === "done" && !isDueNow;

    let bucket: WorkLearningDecayBucket;
    if (isDueNow) bucket = "due_now";
    else if (rawDaysUntil <= 1) bucket = "within24h";
    else if (rawDaysUntil <= 7) bucket = "within7d";
    else if (rawDaysUntil <= 14) bucket = "within14d";
    else bucket = "stable";

    const unmetPrerequisiteIds = dataset.edges
      .filter((e) => e.kind === "blocks" && e.toId === work.id)
      .map((e) => e.fromId)
      .filter((fromId) => {
        const prereq = dataset.works.find((w) => w.id === fromId);
        return !prereq || prereq.status !== "done";
      })
      .sort((a, b) => a.localeCompare(b));
    const prerequisitesSatisfied = unmetPrerequisiteIds.length === 0;

    const item: WorkLearningDeckItemDto = {
      work,
      stabilityDays,
      targetRetrievability,
      retrievability,
      elapsedDays: round4(elapsedDays),
      daysUntilTarget,
      hoursUntilTarget,
      dueAt,
      reviewCount,
      bucket,
      isDueNow,
      isMastered,
      unmetPrerequisiteIds,
      prerequisitesSatisfied,
    };

    retentionSum += rawR;
    if (isMastered) mastered += 1;
    if (bucket === "due_now") dueNow.push(item);
    else if (bucket === "within24h") within24h.push(item);
    else if (bucket === "within7d") within7d.push(item);
    else if (bucket === "within14d") within14d.push(item);
    else stable.push(item);

    if (work.status !== "done" && prerequisitesSatisfied) {
      prerequisiteFrontier.push(item);
    }
  }

  dueNow.sort(
    (a, b) =>
      a.retrievability - b.retrievability ||
      b.work.priorityScore - a.work.priorityScore ||
      a.work.id.localeCompare(b.work.id),
  );
  const sortBySoonest = (a: WorkLearningDeckItemDto, b: WorkLearningDeckItemDto) =>
    a.hoursUntilTarget - b.hoursUntilTarget || a.work.id.localeCompare(b.work.id);
  within24h.sort(sortBySoonest);
  within7d.sort(sortBySoonest);
  within14d.sort(sortBySoonest);
  stable.sort(sortBySoonest);
  prerequisiteFrontier.sort(
    (a, b) =>
      (a.work.status === "ready" ? 0 : 1) - (b.work.status === "ready" ? 0 : 1) ||
      b.work.priorityScore - a.work.priorityScore ||
      a.work.id.localeCompare(b.work.id),
  );

  const total = decayingWorks.length;
  return {
    lens: "learning",
    generatedAt: nowIso,
    dueNow,
    tide: { within24h, within7d, within14d, stable },
    stats: {
      total,
      mastered,
      dueNowCount: dueNow.length,
      averageRetention:
        total > 0 ? round4(Math.min(1, Math.max(0, retentionSum / total))) : 0,
    },
    prerequisiteFrontier,
  };
}

function readMockCheckInTimestamps(
  cs: Readonly<Record<string, unknown>>,
): string[] {
  if (!Array.isArray(cs.checkIns)) return [];
  return cs.checkIns.filter(
    (entry): entry is string =>
      typeof entry === "string" && Number.isFinite(Date.parse(entry)),
  );
}

function buildMockLifeLens(
  dataset: MockWorkDataset,
  nowMs: number = Date.now(),
): WorkLifeLensView {
  const nowIso = new Date(nowMs).toISOString();
  const sevenDaysAgoMs = nowMs - 7 * MS_PER_DAY;
  const recurringWorks = dataset.works.filter(
    (w) =>
      w.cadence === "recurring" &&
      w.status !== "superseded" &&
      w.status !== "composted",
  );

  const rhythms: WorkLifeRhythmItemDto[] = [];
  const pillarMap = new Map<
    string,
    {
      totalRhythms: number;
      dueForGentleNudge: number;
      recentCheckIns7d: number;
      activeStreaks: number;
      streakSum: number;
    }
  >();
  let totalCheckIns7d = 0;

  for (const work of recurringWorks) {
    const cs = work.cadenceState;
    const pillar =
      typeof work.traits.pillar === "string" && work.traits.pillar.trim()
        ? work.traits.pillar.trim()
        : "general";
    const intervalDays =
      typeof cs.intervalDays === "number" && Number.isFinite(cs.intervalDays)
        ? Math.max(1, Math.min(365, cs.intervalDays))
        : 1;
    const rawStreak =
      typeof cs.currentStreak === "number"
        ? cs.currentStreak
        : typeof cs.streak === "number"
          ? cs.streak
          : 0;
    const currentStreak = Math.max(0, Math.trunc(rawStreak));
    const bestStreak = Math.max(
      typeof cs.bestStreak === "number" ? Math.max(0, Math.trunc(cs.bestStreak)) : 0,
      currentStreak,
    );
    const skipCount =
      typeof cs.skipCount === "number" && cs.skipCount > 0
        ? Math.trunc(cs.skipCount)
        : 0;
    const checkIns = readMockCheckInTimestamps(cs);
    const lastCompletedAt =
      typeof cs.lastCompletedAt === "string"
        ? cs.lastCompletedAt
        : (checkIns[checkIns.length - 1] ?? null);
    const lastSkippedAt =
      typeof cs.lastSkippedAt === "string" ? cs.lastSkippedAt : null;
    const lastCheckInAt =
      typeof cs.lastCheckInAt === "string"
        ? cs.lastCheckInAt
        : (lastCompletedAt ?? lastSkippedAt);

    let recentCheckIns7d = 0;
    for (const ts of checkIns) {
      const tsMs = Date.parse(ts);
      if (Number.isFinite(tsMs) && tsMs >= sevenDaysAgoMs && tsMs <= nowMs) {
        recentCheckIns7d += 1;
      }
    }
    totalCheckIns7d += recentCheckIns7d;

    const nextGentleWindowAt =
      typeof cs.nextDueAt === "string" && Number.isFinite(Date.parse(cs.nextDueAt))
        ? cs.nextDueAt
        : lastCheckInAt && Number.isFinite(Date.parse(lastCheckInAt))
          ? new Date(Date.parse(lastCheckInAt) + intervalDays * MS_PER_DAY).toISOString()
          : nowIso;
    const dueForGentleNudge =
      work.status === "ready" || nowMs >= Date.parse(nextGentleWindowAt);

    rhythms.push({
      work,
      pillar,
      intervalDays,
      currentStreak,
      bestStreak,
      recentCheckIns7d,
      lastCheckInAt,
      lastCompletedAt,
      lastSkippedAt,
      nextGentleWindowAt,
      dueForGentleNudge,
      skipCount,
    });

    const agg = pillarMap.get(pillar) ?? {
      totalRhythms: 0,
      dueForGentleNudge: 0,
      recentCheckIns7d: 0,
      activeStreaks: 0,
      streakSum: 0,
    };
    agg.totalRhythms += 1;
    if (dueForGentleNudge) agg.dueForGentleNudge += 1;
    agg.recentCheckIns7d += recentCheckIns7d;
    if (currentStreak > 0) agg.activeStreaks += 1;
    agg.streakSum += currentStreak;
    pillarMap.set(pillar, agg);
  }

  rhythms.sort(
    (a, b) =>
      Number(b.dueForGentleNudge) - Number(a.dueForGentleNudge) ||
      a.pillar.localeCompare(b.pillar) ||
      a.nextGentleWindowAt.localeCompare(b.nextGentleWindowAt),
  );
  const gentleNudges = rhythms.filter((r) => r.dueForGentleNudge);
  const pillarSummary: WorkLifePillarSummaryDto[] = [...pillarMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pillar, agg]) => ({
      pillar,
      totalRhythms: agg.totalRhythms,
      dueForGentleNudge: agg.dueForGentleNudge,
      recentCheckIns7d: agg.recentCheckIns7d,
      activeStreaks: agg.activeStreaks,
      averageStreak:
        agg.totalRhythms > 0
          ? Number((agg.streakSum / agg.totalRhythms).toFixed(2))
          : 0,
    }));

  return {
    lens: "life",
    generatedAt: nowIso,
    rhythms,
    gentleNudges,
    pillarSummary,
    stats: {
      totalRhythms: rhythms.length,
      dueForGentleNudgeCount: gentleNudges.length,
      totalCheckIns7d,
    },
  };
}

function classifyMockFrictionEvent(
  event: WorkEventDto,
  works: readonly WorkRecordDto[],
): {
  readonly patternKey: string;
  readonly kind: WorkFrictionClusterKind;
  readonly projectKey: string | null;
  readonly summary: string;
} | null {
  const work = event.workId ? works.find((w) => w.id === event.workId) : undefined;
  const projectKey =
    (typeof event.payload.projectKey === "string" && event.payload.projectKey.trim()) ||
    work?.projectKey ||
    null;
  const summary =
    (typeof event.payload.reason === "string" && event.payload.reason.trim()) ||
    (typeof event.payload.summary === "string" && event.payload.summary.trim()) ||
    `${event.type} by ${event.actor}`;

  if (event.type === "guard.overridden") {
    const rawGuard =
      typeof event.payload.guard === "string" ? event.payload.guard.trim().toLowerCase() : "unknown";
    return {
      patternKey: `guard:${rawGuard.replace(/[^a-z0-9]+/g, "_")}`,
      kind: "guard_override",
      projectKey,
      summary,
    };
  }
  if (event.type === "run.handback") {
    const rawBucket =
      typeof event.payload.reasonBucket === "string"
        ? event.payload.reasonBucket.trim().toLowerCase()
        : /watermark/i.test(summary)
          ? "watermark"
          : "general";
    return {
      patternKey: `handback:${rawBucket.replace(/[^a-z0-9]+/g, "_")}`,
      kind: "run_handback",
      projectKey,
      summary,
    };
  }
  if (
    event.type === "work.contradicted" ||
    event.type === "intake.contradiction_detected"
  ) {
    const scope = (projectKey ?? "global").toLowerCase().replace(/[^a-z0-9]+/g, "_");
    return {
      patternKey: `contradiction:${scope}`,
      kind: "contradiction",
      projectKey,
      summary,
    };
  }
  if (event.type === "work.superseded") {
    const scope = (projectKey ?? "global").toLowerCase().replace(/[^a-z0-9]+/g, "_");
    return {
      patternKey: `supersede_churn:${scope}`,
      kind: "supersede_churn",
      projectKey,
      summary,
    };
  }
  if (event.type === "friction.recorded") {
    const rawKind =
      typeof event.payload.kind === "string" ? event.payload.kind.trim().toLowerCase() : "general";
    return {
      patternKey: `friction:${rawKind.replace(/[^a-z0-9]+/g, "_")}`,
      kind: "friction",
      projectKey,
      summary,
    };
  }
  return null;
}

function buildMockProposal(
  patternKey: string,
  kind: WorkFrictionClusterKind,
  count: number,
  windowDays: number,
  sampleSummary: string,
  evidenceEventSeqs: readonly number[],
): WorkFrictionClusterDto["suggestedProposal"] {
  const detail = patternKey.includes(":")
    ? patternKey.slice(patternKey.indexOf(":") + 1)
    : patternKey;
  const seqStr = evidenceEventSeqs.join(", ");
  if (kind === "run_handback") {
    return {
      title: `优化 Worker 上下文分片与预检，降低退回摩擦（${detail}）`,
      rationale: `近 ${windowDays} 天内检测到 ${count} 次 '${detail}' 类型执行退回（样本：${sampleSummary}）`,
      livingSpec: `## 复盘触发依据\n- 模式键：\`${patternKey}\`\n- 频次：${count} 次（近 ${windowDays} 天）\n- 证据事件：[${seqStr}]\n\n## 改进目标\n在派发前自动裁剪大 Diff 与无关上下文指针，避免执行器反复触碰水位线退回。`,
      acceptance: [
        `复盘证据事件 [${seqStr}] 的上下文膨胀原因`,
        "为大文件变更补充预检摘要或自动拆分策略",
      ],
    };
  }
  if (kind === "guard_override") {
    return {
      title: `校准分叉护栏阈值与默认拆分模板（${detail}）`,
      rationale: `近 ${windowDays} 天内发生 ${count} 次 '${detail}' 护栏覆写（样本：${sampleSummary}）`,
      livingSpec: `## 复盘触发依据\n- 模式键：\`${patternKey}\`\n- 频次：${count} 次（近 ${windowDays} 天）\n- 证据事件：[${seqStr}]\n\n## 改进目标\n评估 '${detail}' 护栏阈值与跨端任务模板，减少合理并发拆分时的重复人工覆写。`,
      acceptance: [
        `核查护栏覆写事件 [${seqStr}] 的真实必要性`,
        "收敛跨端任务拆分规范并更新默认护栏建议",
      ],
    };
  }
  if (kind === "contradiction") {
    return {
      title: `收敛 ${detail} 领域的重复架构方案冲突`,
      rationale: `近 ${windowDays} 天内在 '${detail}' 检测到 ${count} 次规格矛盾冻结（样本：${sampleSummary}）`,
      livingSpec: `## 复盘触发依据\n- 模式键：\`${patternKey}\`\n- 频次：${count} 次（近 ${windowDays} 天）\n- 证据事件：[${seqStr}]\n\n## 改进目标\n沉淀单一权威决策产物，清理过期假设，避免后续入库反复撞车。`,
      acceptance: [
        `裁决并统一 '${detail}' 领域互斥决策记录`,
        "将已废弃策略归档或标记为 superseded",
      ],
    };
  }
  return {
    title: `治理重复出现的流程摩擦（${detail}）`,
    rationale: `近 ${windowDays} 天内检测到 ${count} 次 '${detail}' 摩擦信号（样本：${sampleSummary}）`,
    livingSpec: `## 复盘触发依据\n- 模式键：\`${patternKey}\`\n- 证据事件：[${seqStr}]\n- 样本：${sampleSummary}`,
    acceptance: [`定位并消除 '${detail}' 重复摩擦根因`],
  };
}

function buildMockEvolutionLens(
  dataset: MockWorkDataset,
  opts?: { windowDays?: number; minOccurrences?: number; nowMs?: number },
): WorkEvolutionLensView {
  const nowMs = opts?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const windowDays =
    typeof opts?.windowDays === "number" && opts.windowDays >= 1
      ? Math.min(365, Math.trunc(opts.windowDays))
      : 30;
  const minOccurrences =
    typeof opts?.minOccurrences === "number" && opts.minOccurrences >= 1
      ? Math.min(100, Math.trunc(opts.minOccurrences))
      : 2;
  const cutoffMs = nowMs - windowDays * MS_PER_DAY;

  const groups = new Map<
    string,
    {
      kind: WorkFrictionClusterKind;
      count: number;
      projectKey: string | null;
      seqs: number[];
      firstSeenAt: string;
      lastSeenAt: string;
      sampleSummary: string;
    }
  >();

  for (const ev of dataset.events) {
    const tsMs = Date.parse(ev.ts);
    if (!Number.isFinite(tsMs) || tsMs < cutoffMs || tsMs > nowMs) continue;
    const classified = classifyMockFrictionEvent(ev, dataset.works);
    if (!classified) continue;
    const existing = groups.get(classified.patternKey);
    if (existing) {
      existing.count += 1;
      existing.seqs.push(ev.seq);
      existing.lastSeenAt = ev.ts;
      existing.sampleSummary = classified.summary;
      if (!existing.projectKey && classified.projectKey) {
        existing.projectKey = classified.projectKey;
      }
    } else {
      groups.set(classified.patternKey, {
        kind: classified.kind,
        count: 1,
        projectKey: classified.projectKey,
        seqs: [ev.seq],
        firstSeenAt: ev.ts,
        lastSeenAt: ev.ts,
        sampleSummary: classified.summary,
      });
    }
  }

  const clusters: WorkFrictionClusterDto[] = [];
  for (const [patternKey, agg] of groups) {
    if (agg.count < minOccurrences) continue;
    const evidenceEventSeqs = agg.seqs.slice(-20);
    clusters.push({
      patternKey,
      kind: agg.kind,
      count: agg.count,
      projectKey: agg.projectKey,
      evidenceEventSeqs,
      firstSeenAt: agg.firstSeenAt,
      lastSeenAt: agg.lastSeenAt,
      sampleSummary: agg.sampleSummary,
      suggestedProposal: buildMockProposal(
        patternKey,
        agg.kind,
        agg.count,
        windowDays,
        agg.sampleSummary,
        evidenceEventSeqs,
      ),
    });
  }
  clusters.sort(
    (a, b) =>
      b.count - a.count ||
      b.lastSeenAt.localeCompare(a.lastSeenAt) ||
      a.patternKey.localeCompare(b.patternKey),
  );

  const openWorks = dataset.works.filter(
    (w) =>
      w.status !== "done" && w.status !== "superseded" && w.status !== "composted",
  );
  const openMetaWorks = openWorks.filter(
    (w) => w.traits.metaWork === true || w.traits.lens === "evolution",
  );
  const activePatterns = new Set<string>();
  for (const w of openWorks) {
    if (typeof w.traits.frictionPattern === "string" && w.traits.frictionPattern) {
      activePatterns.add(w.traits.frictionPattern);
    }
  }
  const unaddressedClusters = clusters.filter(
    (c) => !activePatterns.has(c.patternKey),
  );
  const totalFrictionEvents = clusters.reduce((sum, c) => sum + c.count, 0);

  return {
    lens: "evolution",
    generatedAt: nowIso,
    windowDays,
    minOccurrences,
    clusters,
    openMetaWorks,
    unaddressedClusters,
    stats: {
      clusterCount: clusters.length,
      openMetaWorkCount: openMetaWorks.length,
      unaddressedClusterCount: unaddressedClusters.length,
      totalFrictionEvents,
    },
  };
}

function createRichMockDataset(): MockWorkDataset {
  const nowMs = Date.now();
  const daysAgo = (days: number): string =>
    new Date(nowMs - days * MS_PER_DAY).toISOString();
  const hoursAgo = (hours: number): string =>
    new Date(nowMs - hours * MS_PER_HOUR).toISOString();
  const hoursFromNow = (hours: number): string =>
    new Date(nowMs + hours * MS_PER_HOUR).toISOString();

  const mounts: Record<string, WorkMountDto> = {
    mnt_metis_repo: {
      id: "mnt_metis_repo",
      driver: "git",
      rootPath: "~/project/metis",
      config: { branch: "feat/desktop-native-v2" },
      createdAt: "2026-12-18T09:00:00.000Z",
    },
    mnt_metis_core: {
      id: "mnt_metis_core",
      driver: "git",
      rootPath: "~/project/metis-core",
      config: { branch: "main" },
      createdAt: "2026-12-17T08:00:00.000Z",
    },
    mnt_metis_docs: {
      id: "mnt_metis_docs",
      driver: "folder",
      rootPath: "~/project/metis-docs",
      config: {},
      createdAt: "2026-12-19T08:00:00.000Z",
    },
  };

  const works: WorkRecordDto[] = [
    {
      id: "wrk_conflict_auth",
      title: "会话鉴权 Cookie 改为短生命周期 Token + 自动续期",
      summary: "将静态 LaunchToken 升级为 15 分钟滚动 Token，与旧版长连接 Cookie 策略互斥",
      livingSpec:
        "## 方案概述\n\n采用 **15 分钟短期 Access Token + HttpOnly Refresh Token**，在公网中继节点被异常断开时可立即吊销单设备会话。\n\n> [!WARNING]\n> 该变更属于不可逆协议升级，旧版未更新的桌面端将在首次重连时触发重新签名认证。",
      status: "blocked",
      cadence: "once",
      cadenceState: {},
      autonomy: "observe",
      prototypeMode: false,
      workspaceMountId: "mnt_metis_repo",
      projectKey: "metis",
      acceptance: [
        "旧设备重连失败时给出明确升级提示而非静默白屏",
        "并发续期请求通过单飞锁（singleflight）避免误吊销",
      ],
      anchors: [{ kind: "file_exists", target: "packages/agent-server/src/auth.ts" }],
      traits: { domain: "engineering", conflictPeer: "wrk_peer_cookie" },
      priorityScore: 95,
      ttlAt: null,
      revision: 4,
      createdAt: "2026-12-19T08:15:00.000Z",
      updatedAt: "2026-12-21T10:40:00.000Z",
    },
    {
      id: "wrk_peer_cookie",
      title: "沿用长连接 LaunchToken Cookie 兼容旧客户端",
      summary: "维持宿主进程级 LaunchToken，避免旧客户端重连中断",
      livingSpec: "保持现有 Cookie 交换协议不变，优先保障内网环境零感知平滑升级。",
      status: "active",
      cadence: "once",
      cadenceState: {},
      autonomy: "observe",
      prototypeMode: false,
      workspaceMountId: "mnt_metis_repo",
      projectKey: "metis",
      acceptance: ["零破坏性变更"],
      anchors: [],
      traits: { domain: "engineering" },
      priorityScore: 60,
      ttlAt: null,
      revision: 2,
      createdAt: "2026-12-18T11:00:00.000Z",
      updatedAt: "2026-12-20T16:10:00.000Z",
    },
    {
      id: "wrk_review_ipc",
      title: "桌面端控制室视图与老节点 404 兼容契约",
      summary: "控制室态势总览、因果关系图谱、规划助手停靠栏与老节点无声降级",
      livingSpec:
        "### 核心验收\n\n- **控制室总览**：正在推进统计、需要你处理待办清单与一行快速记入。\n- **原因与影响本地展开**：点击卡片直接展示详细方案、已排除选项、验证记录与边界提示，无需等待模型响应。\n- **事项主页下钻**：集中查看产出文档、历史记录与关联对话，挂载目录后支持查看工作区改动。",
      status: "review",
      cadence: "once",
      cadenceState: {},
      autonomy: "auto",
      prototypeMode: false,
      workspaceMountId: "mnt_metis_repo",
      projectKey: "metis",
      acceptance: [
        "老版本远端节点返回 HTTP 404 时呈现清晰升级引导，零假数据",
        "深浅双主题 × 1440/960 视口零横向溢出",
        "通过 react-hooks/rules-of-hooks 与 verify:contract 校验",
      ],
      anchors: [{ kind: "file_exists", target: "apps/desktop/renderer/components/WorkView.tsx" }],
      traits: { domain: "engineering" },
      priorityScore: 90,
      ttlAt: null,
      revision: 5,
      createdAt: "2026-12-20T09:00:00.000Z",
      updatedAt: "2026-12-21T11:20:00.000Z",
    },
    {
      id: "wrk_learn_fsrs",
      title: "Rust 异步 Pin / Unpin 内存固定与自引用结构体",
      summary: "间隔复习队列 · 距离上次复习 4.2 天，掌握度接近复习阈值",
      livingSpec:
        "#### 复习要点\n\n1. 为什么跨 `.await` 持有的局部引用会让编译器生成的 `Future` 状态机成为自引用结构？\n2. `PhantomPinned` 如何取消自动实现的 `Unpin`？\n3. `Box::pin` 与栈上 `pin!` 宏在零堆分配上的权衡。",
      status: "ready",
      cadence: "decaying",
      cadenceState: {
        stabilityDays: 4.2,
        targetRetrievability: 0.9,
        difficulty: 5.8,
        reviewCount: 3,
        reps: 3,
        lapses: 1,
        lastReviewedAt: daysAgo(4.2),
        nextReviewAt: hoursAgo(1),
      },
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "learning",
      acceptance: ["能不看文档手写一个带 PhantomPinned 的最小 Future 状态机"],
      anchors: [],
      traits: { domain: "learning", lens: "learning" },
      priorityScore: 78,
      ttlAt: null,
      revision: 3,
      createdAt: daysAgo(12),
      updatedAt: hoursAgo(3),
    },
    {
      id: "wrk_learn_tokio_select",
      title: "Tokio select! 取消安全性（Cancel Safety）与状态机重入",
      summary: "24h 内到期复习 · 预计明日降至 90% 保持率阈值",
      livingSpec:
        "区分 `AsyncReadExt::read`（取消安全）与 `read_exact`（非取消安全），掌握将有状态 Future 移到循环外 `tokio::pin!` 的标准模式。",
      status: "done",
      cadence: "decaying",
      cadenceState: {
        stabilityDays: 2.5,
        targetRetrievability: 0.9,
        reviewCount: 4,
        reps: 4,
        lapses: 0,
        lastReviewedAt: daysAgo(1.9),
      },
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "learning",
      acceptance: ["列举 3 个常见非取消安全异步方法及其改写方案"],
      anchors: [],
      traits: { domain: "learning", lens: "learning" },
      priorityScore: 70,
      ttlAt: null,
      revision: 4,
      createdAt: daysAgo(18),
      updatedAt: daysAgo(1.9),
    },
    {
      id: "wrk_learn_send_sync",
      title: "Rust Send / Sync 自动 Trait 边界与跨线程所有权证明",
      summary: "前置概念已掌握，当前已可深入复习",
      livingSpec:
        "理解 `T: Sync ⇔ &T: Send` 的对称关系，以及 `Rc` / `RefCell` / `MutexGuard` 为何分别缺失 `Send` 或 `Sync`。",
      status: "shaping",
      cadence: "decaying",
      cadenceState: {
        stabilityDays: 6.0,
        targetRetrievability: 0.9,
        reviewCount: 2,
        reps: 2,
        lapses: 0,
        lastReviewedAt: daysAgo(2.0),
      },
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "learning",
      acceptance: ["能用最小反例解释为何 MutexGuard 不是 Send"],
      anchors: [],
      traits: { domain: "learning", lens: "learning" },
      priorityScore: 66,
      ttlAt: null,
      revision: 2,
      createdAt: daysAgo(9),
      updatedAt: daysAgo(2.0),
    },
    {
      id: "wrk_learn_async_drop",
      title: "SQLite WAL 写前日志与并发读写隔离机制",
      summary: "14 天内巩固复习 · 记忆保持率良好，将在 10 天后进入下轮巩固",
      livingSpec:
        "梳理 WAL Checkpoint（PASSIVE / FULL / RESTART / TRUNCATE）与单写多读快照隔离的边界条件。",
      status: "done",
      cadence: "decaying",
      cadenceState: {
        stabilityDays: 12.0,
        targetRetrievability: 0.9,
        reviewCount: 5,
        reps: 5,
        lapses: 0,
        lastReviewedAt: daysAgo(2.0),
      },
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "learning",
      acceptance: ["准确解释 WAL 膨胀时的 checkpoint 触发条件"],
      anchors: [],
      traits: { domain: "learning", lens: "learning" },
      priorityScore: 62,
      ttlAt: null,
      revision: 5,
      createdAt: daysAgo(30),
      updatedAt: daysAgo(2.0),
    },
    {
      id: "wrk_learn_sqlite_wal",
      title: "OKLCH 感知均匀色彩空间与明暗主题对比度设计",
      summary: "稳定记忆 · 稳定度 30 天，已牢固掌握",
      livingSpec:
        "利用 OKLCH 恒定感知亮度 L 构建暗/浅双主题语义令牌，配合 `color-mix(in oklch, ...)` 保持一致可读对比度。",
      status: "done",
      cadence: "decaying",
      cadenceState: {
        stabilityDays: 30.0,
        targetRetrievability: 0.9,
        reviewCount: 6,
        reps: 6,
        lapses: 0,
        lastReviewedAt: daysAgo(2.0),
      },
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "learning",
      acceptance: ["零硬编码 hex/rgb，纯语义令牌完成暗/浅双主题对比校验"],
      anchors: [],
      traits: { domain: "learning", lens: "learning" },
      priorityScore: 58,
      ttlAt: null,
      revision: 6,
      createdAt: daysAgo(45),
      updatedAt: daysAgo(2.0),
    },
    {
      id: "wrk_mobile_sync",
      title: "移动端 Work Digest 离线缓存与增量拉取",
      summary: "依赖 Desktop IPC/HTTP 契约稳定后，在 Metis Mobile 接入单手待审收件箱",
      livingSpec: "复用 `@metis/protocol/work` 与 `@metis/client-core` 的 `createMetisWorkClient`，零重复 DTO。",
      status: "ready",
      cadence: "once",
      cadenceState: {},
      autonomy: "observe",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "metis-mobile",
      acceptance: ["弱网断线时保留上次 Digest 快照并标注离线时间"],
      anchors: [],
      traits: { domain: "engineering", stale: true },
      priorityScore: 72,
      ttlAt: null,
      revision: 1,
      createdAt: "2026-12-20T15:30:00.000Z",
      updatedAt: "2026-12-21T09:10:00.000Z",
    },
    {
      id: "wrk_life_weekly",
      title: "每周日 20:00 跨项目技术债盘点与备份校验",
      summary: "周期节律 · 已连续完成 6 周，检查 ~/.metis SQLite WAL 与异地加密备份",
      livingSpec: "核对本周所有已放弃原型的经验总结，确认关键文档与密钥备份均已完成。",
      status: "active",
      cadence: "recurring",
      cadenceState: {
        cron: "0 20 * * 0",
        gentle: true,
        intervalDays: 7,
        streak: 6,
        currentStreak: 6,
        bestStreak: 6,
        skipCount: 0,
        checkIns: [daysAgo(6.5)],
        lastCompletedAt: daysAgo(6.5),
        lastCheckInAt: daysAgo(6.5),
        nextDueAt: hoursAgo(3),
      },
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "life",
      acceptance: ["完成一次 sqlite integrity_check", "清理超过 30 天无活动草稿"],
      anchors: [],
      traits: { domain: "life", lens: "life", pillar: "craft" },
      priorityScore: 55,
      ttlAt: null,
      revision: 6,
      createdAt: daysAgo(45),
      updatedAt: hoursAgo(4),
    },
    {
      id: "wrk_life_walk",
      title: "每日傍晚 30 分钟户外快走与肩颈放松",
      summary: "周期习惯 · 连续 4 天（最佳 9 天），状态欠佳可温和跳过，不产生逾期压力",
      livingSpec: "单实体持久化节律：完成即累加连胜，温和跳过不产生逾期欠账且保留历史最佳连胜记录。",
      status: "active",
      cadence: "recurring",
      cadenceState: {
        gentle: true,
        intervalDays: 1,
        currentStreak: 4,
        bestStreak: 9,
        skipCount: 1,
        checkIns: [daysAgo(4.1), daysAgo(3.1), daysAgo(2.1), daysAgo(1.1)],
        lastCompletedAt: daysAgo(1.1),
        lastCheckInAt: daysAgo(1.1),
        nextDueAt: hoursAgo(2),
      },
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "life",
      acceptance: ["离开屏幕步行至少 25 分钟"],
      anchors: [],
      traits: { domain: "life", lens: "life", pillar: "health" },
      priorityScore: 52,
      ttlAt: null,
      revision: 12,
      createdAt: daysAgo(30),
      updatedAt: hoursAgo(2),
    },
    {
      id: "wrk_life_reading",
      title: "睡前 20 分钟非技术纸质书阅读",
      summary: "周期节律 · 今日已完成打卡，下一次温和窗口为明晚",
      livingSpec: "睡前切换阅读节奏，远离工作流提示音，温和维系长期专注力。",
      status: "done",
      cadence: "recurring",
      cadenceState: {
        gentle: true,
        intervalDays: 1,
        currentStreak: 3,
        bestStreak: 5,
        skipCount: 0,
        checkIns: [daysAgo(2.2), daysAgo(1.2), hoursAgo(2)],
        lastCompletedAt: hoursAgo(2),
        lastCheckInAt: hoursAgo(2),
        nextDueAt: hoursFromNow(22),
      },
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "life",
      acceptance: ["安静阅读 20 分钟"],
      anchors: [],
      traits: { domain: "life", lens: "life", pillar: "mind" },
      priorityScore: 48,
      ttlAt: null,
      revision: 8,
      createdAt: daysAgo(20),
      updatedAt: hoursAgo(2),
    },
    {
      id: "wrk_meta_contradiction_metis",
      title: "收敛 metis 领域的重复架构方案冲突",
      summary: "流程改进项 · 由重复方案分歧记录汇总生成，等待确认落地",
      livingSpec:
        "## 复盘触发依据\n- 模式键：`contradiction:metis`\n- 证据事件：`#2, #10`\n\n## 改进目标\n统一鉴权与会话协议的单一权威决策记录，减少后续入库冲突冻结。",
      status: "shaping",
      cadence: "once",
      cadenceState: {},
      autonomy: "observe",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "metis",
      acceptance: [
        "核验鉴权协议 ADR 与旧客户端兼容边界",
        "将已废弃 Cookie 策略标记 superseded",
      ],
      anchors: [],
      traits: {
        domain: "evolution",
        lens: "evolution",
        metaWork: true,
        frictionPattern: "contradiction:metis",
        frictionKind: "contradiction",
        occurrenceCount: 2,
        evidenceEventSeqs: [2, 10],
      },
      priorityScore: 64,
      ttlAt: null,
      revision: 1,
      createdAt: daysAgo(1),
      updatedAt: hoursAgo(5),
    },
    {
      id: "wrk_shape_zero",
      title: "探索移动端单手 Work 决策收件箱手势交互",
      summary: "未绑定目录的早期立项想法：右滑确认低风险事项、长按展开详细边界说明",
      livingSpec: "纯想法阶段，暂不绑定任何代码目录。先梳理高风险不可逆事项如何防止误滑确认。",
      status: "shaping",
      cadence: "once",
      cadenceState: {},
      autonomy: "off",
      prototypeMode: true,
      workspaceMountId: null,
      projectKey: null,
      acceptance: ["产出 2 套手势交互对比草图"],
      anchors: [],
      traits: { domain: "design" },
      priorityScore: 42,
      ttlAt: "2027-01-15T00:00:00.000Z",
      revision: 1,
      createdAt: "2026-12-21T07:30:00.000Z",
      updatedAt: "2026-12-21T07:30:00.000Z",
    },
    {
      id: "wrk_gpui_composted",
      title: "GPUI 原生桌面壳原型验证",
      summary: "原型已放弃归档，核心键位模型与单层 DOM 经验已保留可供复用",
      livingSpec:
        "验证了 6 焦点区与 Helix 和弦键位，但中文 IME 组合框与中英混排排印成本过高，决定转向 Electron 单层原生壳。",
      status: "composted",
      cadence: "once",
      cadenceState: {},
      autonomy: "off",
      prototypeMode: true,
      workspaceMountId: null,
      projectKey: "metis",
      acceptance: [],
      anchors: [],
      traits: { domain: "engineering", compostReason: "中文 IME 与排版维护成本超出预期，保留键盘架构经验" },
      priorityScore: 20,
      ttlAt: null,
      revision: 4,
      createdAt: "2026-11-15T10:00:00.000Z",
      updatedAt: "2026-12-05T18:00:00.000Z",
    },
    {
      id: "wrk_bridge_core",
      title: "梳理 Work 核心接口",
      summary: "统一控制室汇总、事项关联与能力包开关协议，并保持老版本节点兼容",
      livingSpec:
        "整理控制室汇总接口、对话关联接口、协调对话接口与工作区文件安全保存接口，确保桌面端、终端端和移动端共用同一份类型定义。",
      status: "done",
      cadence: "once",
      cadenceState: {},
      autonomy: "auto",
      prototypeMode: false,
      workspaceMountId: "mnt_metis_core",
      projectKey: "metis-core",
      acceptance: [
        "控制室汇总接口返回待处理事项、关联进展与最近动态",
        "文件保存支持冲突检测，避免覆盖外部改动",
      ],
      anchors: [{ kind: "file_exists", target: "packages/protocol/src/work.ts" }],
      traits: { domain: "bridge", workspaces: ["metis-core"] },
      priorityScore: 88,
      ttlAt: null,
      revision: 3,
      createdAt: daysAgo(4),
      updatedAt: hoursAgo(6),
    },
    {
      id: "wrk_bridge_desktop",
      title: "重写 Metis 桌面端",
      summary: "落地控制室总览、对话与事项联动、文件直接编辑与子代理实时状态栏",
      livingSpec:
        "将桌面端顶部事项入口升级为清晰易懂的控制室，在对话头部显示当前关联的事项，并支持在文件面板里直接编辑、保存并自动刷新改动视图。",
      status: "active",
      cadence: "once",
      cadenceState: {},
      autonomy: "observe",
      prototypeMode: false,
      workspaceMountId: "mnt_metis_repo",
      projectKey: "metis-desktop",
      acceptance: [
        "控制室清晰展示待你确认项、跨目录事项组与近期动态",
        "支持在文件面板中直接编辑并安全保存，冲突时不静默覆盖",
        "子代理运行状态、耗时、模型和停止操作一目了然",
      ],
      anchors: [{ kind: "file_exists", target: "apps/desktop/renderer/App.tsx" }],
      traits: { domain: "bridge", workspaces: ["metis-desktop", "metis-core"] },
      priorityScore: 92,
      ttlAt: null,
      revision: 4,
      createdAt: daysAgo(3),
      updatedAt: hoursAgo(1),
    },
    {
      id: "wrk_bridge_docs",
      title: "更新跨端接入文档",
      summary: "同步桌面端、终端端与移动端接入控制室与能力包的说明文档",
      livingSpec:
        "在桌面端核心交互定型后，补充跨端接入指南、常见问题与老版本宿主兼容说明。",
      status: "shaping",
      cadence: "once",
      cadenceState: {},
      autonomy: "observe",
      prototypeMode: false,
      workspaceMountId: "mnt_metis_docs",
      projectKey: "metis-docs",
      acceptance: ["完成桌面端与移动端接入示例", "通过文档链接与格式校验"],
      anchors: [],
      traits: { domain: "bridge", workspaces: ["metis-docs"] },
      priorityScore: 76,
      ttlAt: null,
      revision: 1,
      createdAt: daysAgo(2),
      updatedAt: hoursAgo(5),
    },
    {
      id: "wrk_bridge_knowledge",
      title: "系统梳理知识体系",
      summary: "整理日常技术笔记与阅读摘录，建立清晰的主题索引",
      livingSpec:
        "无需绑定代码目录，按主题归纳常用架构模式、性能排查清单与长期阅读收获。",
      status: "active",
      cadence: "once",
      cadenceState: {},
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: null,
      acceptance: ["完成 3 个核心主题的目录整理"],
      anchors: [],
      traits: { domain: "bridge" },
      priorityScore: 60,
      ttlAt: null,
      revision: 2,
      createdAt: daysAgo(5),
      updatedAt: hoursAgo(8),
    },
    {
      id: "wrk_bridge_personal",
      title: "筹备个人计划",
      summary: "规划下一季度的学习安排、阅读书单与阶段目标",
      livingSpec:
        "把下一季度的重点目标拆成可执行的小步骤，按周回顾进展并随时调整节奏。",
      status: "shaping",
      cadence: "once",
      cadenceState: {},
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: null,
      acceptance: ["确定季度重点清单与每周回顾时间"],
      anchors: [],
      traits: { domain: "bridge" },
      priorityScore: 46,
      ttlAt: null,
      revision: 1,
      createdAt: daysAgo(2),
      updatedAt: hoursAgo(12),
    },
  ];

  const edges: WorkEdgeDto[] = [
    {
      fromId: "wrk_conflict_auth",
      toId: "wrk_peer_cookie",
      kind: "contradicts",
      reason: "短生命周期滚动 Token 与长连接进程级 LaunchToken 互斥",
      source: "intake",
      createdAt: "2026-12-21T10:30:00.000Z",
    },
    {
      fromId: "wrk_review_ipc",
      toId: "wrk_mobile_sync",
      kind: "blocks",
      reason: "移动端复用统一 Work HTTP/Client 协议契约",
      source: "planner",
      createdAt: "2026-12-20T15:35:00.000Z",
    },
    {
      fromId: "wrk_gpui_composted",
      toId: "wrk_review_ipc",
      kind: "discovered_from",
      reason: "继承 GPUI 原型沉淀的 6 焦点区、IME 安全 Esc 与单层壳设计教训",
      source: "human",
      createdAt: "2026-12-06T09:00:00.000Z",
    },
    {
      fromId: "wrk_mobile_sync",
      toId: "wrk_shape_zero",
      kind: "relates_to",
      reason: "移动端缓存模型将直接支撑单手收件箱手势交互",
      source: "human",
      createdAt: "2026-12-21T07:45:00.000Z",
    },
    {
      fromId: "wrk_learn_sqlite_wal",
      toId: "wrk_learn_send_sync",
      kind: "blocks",
      reason: "前置基础概念已掌握，解锁下一前置前沿主题",
      source: "human",
      createdAt: daysAgo(8),
    },
    {
      fromId: "wrk_bridge_core",
      toId: "wrk_bridge_desktop",
      kind: "blocks",
      reason: "桌面端控制室直接复用已定型的核心协议与客户端接口",
      source: "planner",
      createdAt: daysAgo(3),
    },
    {
      fromId: "wrk_bridge_desktop",
      toId: "wrk_bridge_docs",
      kind: "blocks",
      reason: "桌面端交互落稳后同步更新跨端接入文档",
      source: "planner",
      createdAt: daysAgo(2),
    },
  ];

  const mockPreviewPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  const artifacts: WorkArtifactDto[] = [
    {
      id: "art_shaping_wireframe",
      workId: "wrk_review_ipc",
      runId: null,
      kind: "media",
      title: "立项期三视图信息架构线框图.png",
      contentHash: "a1041a9e7c210884dd3129fe8012bb11",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "立项阶段手绘线框草图：明确左宏观、右单停靠栏与顶部 35px 心流条",
      l2Detail: { width: 1, height: 1, format: "png" },
      stage: "shaping",
      originRoleId: "planner",
      mimeType: "image/png",
      byteLength: 68,
      encoding: "base64",
      sourceRef: "design/work-os-v2-1-wireframe.png",
      createdAt: "2026-12-20T09:25:00.000Z",
    },
    {
      id: "art_shaping_design_spec",
      workId: "wrk_review_ipc",
      runId: null,
      kind: "spec",
      title: "立项方案说明：老节点 404 静默降级策略",
      contentHash: "b2041a9e7c210884dd3129fe8012bb22",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "收敛老节点 HTTP 404 判定边界与桌面端零假数据原则",
      l2Detail: {
        envelopeKind: "spec_brief_v2",
        goal: "收敛老节点 HTTP 404 静默降级边界并保证 live 运行态零假数据注入",
        sizingTier: "milestone",
        affectedModules: ["apps/desktop/src", "apps/desktop/renderer"],
        keyDecisions: [
          {
            topic: "404 降级判定",
            decision: "仅 HTTP 404 且无业务错误码时降级为 supported:false",
            tradeoff: "精确区分老节点路由缺失与正常 ERR_NOT_FOUND",
            rejected: "对所有 404 一刀切降级",
          },
        ],
        invariants: [
          "live Electron 运行时严禁在离线或未配置状态下伪造假主机或假事项",
        ],
        slices: [
          {
            id: "S1",
            title: "IPC 网关 404 判定与转发",
            archetype: "worker",
            paths: [
              "apps/desktop/src/node-rpc-dispatch.ts",
              "apps/desktop/src/ipc-contract.ts",
            ],
            intent: "精准区分老节点路由 404 与业务 ERR_NOT_FOUND",
            verification: "pnpm --filter @metis/desktop test",
          },
        ],
      },
      stage: "shaping",
      originRoleId: "planner",
      mimeType: "text/markdown",
      encoding: "utf8",
      createdAt: "2026-12-20T09:15:00.000Z",
    },
    {
      id: "art_ipc_spec",
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      kind: "spec",
      title: "Work IPC & 404 降级契约清单",
      contentHash: "a8f31c9e4b207710f4c2918ab0e92341",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "定义 16 条 metis:work:* IPC 通道与老节点 404 精确判定规则",
      l2Detail: { channels: 16, legacyFallback: "code === undefined || code === 'NOT_FOUND'" },
      stage: "active",
      originRoleId: "worker",
      mimeType: "text/markdown",
      encoding: "utf8",
      createdAt: "2026-12-21T11:00:00.000Z",
    },
    {
      id: "art_active_runtime_png",
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      kind: "media",
      title: "执行期渲染自检截图.png",
      contentHash: "c3041a9e7c210884dd3129fe8012bb33",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "执行阶段捕获的暗浅双主题联调截图（PNG）",
      l2Detail: { width: 1, height: 1, format: "png" },
      stage: "active",
      originRoleId: "worker",
      mimeType: "image/png",
      byteLength: 68,
      encoding: "base64",
      sourceRef: "verify-ui/active-selfcheck.png",
      createdAt: "2026-12-21T11:08:00.000Z",
    },
    {
      id: "art_ui_proof",
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      kind: "proof",
      title: "verify:ui 界面矩阵实测回执",
      contentHash: "c2091b7f8e34d55612a9840f3b11ee02",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "深浅双主题 × 1440/960 视口 0 溢出、0 console error",
      l2Detail: {
        envelopeKind: "delivery_brief_v2",
        filesChanged: 3,
        insertions: 148,
        deletions: 26,
        cohorts: [
          {
            sliceId: "S1",
            title: "Work IPC 分发与降级边界",
            intent: "接入 16 条 Work IPC 通道与老节点 404 静默降级",
            paths: [
              "apps/desktop/src/node-rpc-dispatch.ts",
              "apps/desktop/src/ipc-contract.ts",
            ],
            insertions: 112,
            deletions: 18,
            risk: "medium",
          },
          {
            title: "双视口渲染自检",
            intent: "确认深浅双主题与窄窗零横向溢出",
            paths: ["apps/desktop/renderer/styles/work-os-shell.css"],
            insertions: 36,
            deletions: 8,
            risk: "low",
          },
        ],
        verifications: [
          {
            command: "pnpm run verify:ui",
            passed: true,
            summary: "1440×900 与 960×720 双视口零溢出",
            criterionIds: ["AC-1", "AC-3"],
          },
        ],
        commitDraft: {
          subject: "feat(desktop): wire Work OS IPC channels with legacy 404 fallback",
          body: "精确区分老节点 HTTP 404 路由缺失与业务 ERR_NOT_FOUND。",
        },
      },
      stage: "review",
      originRoleId: "worker",
      mimeType: "text/markdown",
      encoding: "utf8",
      createdAt: "2026-12-21T11:18:00.000Z",
    },
    {
      id: "art_review_audit",
      workId: "wrk_review_ipc",
      runId: "run_audit_01",
      kind: "review",
      title: "独立审查回执：IPC 边界与 404 降级核验",
      contentHash: "f1280c4a9b773301ee4412cc98aa1120",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "只读审校通过：404 路由降级与 ERR_NOT_FOUND 边界清晰，无残留模拟数据",
      l2Detail: {
        envelopeKind: "review_brief_v2",
        verdict: "approved",
        counts: { critical: 0, major: 0, minor: 0 },
        criteriaMatrix: [
          {
            criterionId: "AC-1",
            criterion: "老节点 404 静默降级不阻塞会话",
            status: "verified",
            evidence: "node-rpc-dispatch 单测通过",
            proofLocation: "apps/desktop/src/node-rpc-dispatch.ts:1196",
          },
          {
            criterionId: "AC-2",
            criterion: "深浅双主题与窄窗零溢出",
            status: "attention",
            evidence: "待人工实机复核截图",
            proofLocation: "metis://session/artifacts/verify-ui/work-bridge-1440.png",
          },
        ],
        findings: [],
        round: 1,
        maxRounds: 3,
      },
      stage: "review",
      originRoleId: "reviewer",
      mimeType: "text/markdown",
      encoding: "utf8",
      createdAt: "2026-12-21T11:22:00.000Z",
    },
    {
      id: "art_ui_preview_png",
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      kind: "media",
      title: "控制室深浅主题实测截图",
      contentHash: "b5541a9e7c210884dd3129fe8012aa77",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "1440×900 视口控制室宏观布局实测截图（PNG）",
      l2Detail: { width: 1, height: 1, format: "png" },
      stage: "review",
      originRoleId: "worker",
      mimeType: "image/png",
      byteLength: 68,
      encoding: "base64",
      sourceRef: "verify-ui/work-bridge-1440.png",
      createdAt: "2026-12-21T11:24:00.000Z",
    },
    {
      id: "art_auth_decision",
      workId: "wrk_conflict_auth",
      runId: null,
      kind: "decision",
      title: "短期 Token 与旧 Cookie 冲突分析",
      contentHash: "d7740a21c908ff12e341009b2211aa90",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "对比短生命周期 Token 与进程 LaunchToken 的安全暴露面与升级成本",
      l2Detail: { risk: "high", reversible: false },
      stage: "blocked",
      originRoleId: "planner",
      mimeType: "text/markdown",
      encoding: "utf8",
      createdAt: "2026-12-21T10:35:00.000Z",
    },
    {
      id: "art_gpui_lesson",
      workId: "wrk_gpui_composted",
      runId: null,
      kind: "lesson",
      title: "GPUI 归档复盘：Electron 单层原生壳取舍记录",
      contentHash: "e9913f6c0a124489bc1022aa5588dd01",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "中文 IME 与排版工程成本评估；保留 6 焦点区与 Helix 键位设计",
      l2Detail: { inheritedBy: ["wrk_review_ipc"] },
      stage: "composted",
      originRoleId: "human",
      mimeType: "text/markdown",
      encoding: "utf8",
      createdAt: "2026-12-05T17:50:00.000Z",
    },
  ];

  const artifactContents: Record<string, string> = {
    art_shaping_wireframe: mockPreviewPngBase64,
    art_shaping_design_spec: [
      "# 立项方案：老节点 404 静默降级策略",
      "",
      "- 仅在明确 `HTTP 404` 且无业务错误码时提示升级引导。",
      "- 任何 live 运行态严禁注入演示数据。",
    ].join("\n"),
    art_active_runtime_png: mockPreviewPngBase64,
    art_ipc_spec: [
      "# Work IPC & 老节点 404 降级契约",
      "",
      "## 精确区分规则",
      "- 当远端节点返回 `HTTP 404` 且 `code === undefined || code === 'NOT_FOUND'` 时，判定为老版本节点未注册 `/api/metis/work/*`，读请求返回 `{ supported: false }`，写请求返回 `WORK_UNSUPPORTED`。",
      "- 当服务端返回 `HTTP 404` 且 `code === 'ERR_NOT_FOUND'` 时，代表该节点支持 Work OS 但目标 Work / Artifact 不存在，**严禁**误判为节点不支持。",
    ].join("\n"),
    art_ui_proof: [
      "# verify:ui 界面矩阵实测报告",
      "",
      "| 检查项 | 1440×900 (Dark/Light) | 960×720 (Dark/Light) |",
      "| --- | --- | --- |",
      "| 横向溢出 | 0 | 0 |",
      "| 详情本地展开 | <16ms | <16ms |",
      "| 跨项目关系图谱 | SVG 渲染通过 | SVG 渲染通过 |",
      "| 弹窗 Esc 退出 | 通过 | 通过 |",
    ].join("\n"),
    art_review_audit: [
      "# 独立审查回执（只读）",
      "",
      "- **结论**：通过（0 阻塞问题）",
      "- **核验范围**：`node-rpc-dispatch.ts` 404 路由降级、`electron-work-actions.ts` 竞态保护与 `WorkView` 令牌合规性。",
      "- **残余注意项**：多节点快速切换时按需拉取图谱，已在边界提示中注明。",
    ].join("\n"),
    art_ui_preview_png: mockPreviewPngBase64,
    art_auth_decision: [
      "# 鉴权方案冲突决策记录",
      "",
      "## 核心矛盾",
      "- **新方案**：15 分钟短生命周期 Access Token + Refresh 续期，支持按设备立即吊销。",
      "- **旧方案**：沿用进程级 `LaunchToken` Cookie，兼容既有局域网客户端。",
      "",
      "## 建议",
      "若确认升级，请完成确认清单后选择「采用短期 Token」，并同步通知移动端客户端。",
    ].join("\n"),
    art_gpui_lesson: [
      "# GPUI 原型归档复盘",
      "",
      "1. **放弃原因**：Linux/macOS/Windows 三端中文 IME 候选框定位与 `text-autospace` 中英混排自研成本远超预期。",
      "2. **保留资产**：6 大焦点区、侧栏聚焦不激活、输入法安全分层 `Esc` 与单一 `CommandRegistry` 全部无缝迁移至 Electron 单层壳。",
    ].join("\n"),
  };

  const leases: WorkExecutionLeaseDto[] = [
    {
      id: "lse_bridge_desktop_01",
      mountId: "mnt_metis_repo",
      workId: "wrk_bridge_desktop",
      runId: "run_bridge_01",
      checkoutPath: "~/project/metis/.worktrees/wrk-bridge-desktop",
      isolationKind: "git_worktree",
      access: "read_write",
      status: "active",
      baseRef: "main",
      refName: "work/wrk-bridge-desktop",
      metadata: { driver: "git", branch: "work/wrk-bridge-desktop" },
      createdAt: hoursAgo(2),
      releasedAt: null,
    },
    {
      id: "lse_review_ipc_01",
      mountId: "mnt_metis_repo",
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      checkoutPath: "~/project/metis/.worktrees/wrk-review-ipc",
      isolationKind: "git_worktree",
      access: "read_write",
      status: "released",
      baseRef: "main",
      refName: "work/wrk-review-ipc",
      metadata: { driver: "git", branch: "work/wrk-review-ipc" },
      createdAt: "2026-12-21T10:50:00.000Z",
      releasedAt: "2026-12-21T11:18:00.000Z",
    },
  ];

  const runs: WorkRunDto[] = [
    {
      id: "run_bridge_01",
      workId: "wrk_bridge_desktop",
      kind: "execute",
      executorId: "s-1",
      status: "running",
      inputsDelivered: 3,
      inputsRead: 3,
      spawnsUsed: 1,
      contextWatermark: 0.36,
      summary: "推进桌面端控制室宏观/微观重构与实时事件流接入",
      leaseId: "lse_bridge_desktop_01",
      stopReason: null,
      stage: "active",
      startedAt: hoursAgo(2),
      endedAt: null,
    },
    {
      id: "run_audit_01",
      workId: "wrk_review_ipc",
      kind: "audit",
      executorId: "reviewer-readonly",
      status: "completed",
      inputsDelivered: 1,
      inputsRead: 1,
      spawnsUsed: 0,
      contextWatermark: 0.21,
      summary: "独立只读审查通过，已生成审查回执",
      leaseId: null,
      stopReason: "ready_for_review",
      stage: "review",
      startedAt: "2026-12-21T11:19:00.000Z",
      endedAt: "2026-12-21T11:22:00.000Z",
    },
    {
      id: "run_work_01",
      workId: "wrk_review_ipc",
      kind: "execute",
      executorId: "metis-host",
      status: "completed",
      inputsDelivered: 2,
      inputsRead: 2,
      spawnsUsed: 0,
      contextWatermark: 0.42,
      summary: "完成 Desktop Work IPC 桥接与控制室 UI 初版自检",
      leaseId: "lse_review_ipc_01",
      stopReason: "ready_for_review",
      stage: "review",
      startedAt: "2026-12-21T10:50:00.000Z",
      endedAt: "2026-12-21T11:18:00.000Z",
    },
  ];

  const events: WorkEventDto[] = [
    {
      seq: 1,
      id: "evt_001",
      ts: "2026-12-20T09:00:00.000Z",
      workId: "wrk_review_ipc",
      runId: null,
      actor: "human",
      type: "work.created",
      payload: { status: "shaping", projectKey: "metis" },
    },
    {
      seq: 2,
      id: "evt_002",
      ts: daysAgo(3),
      workId: "wrk_conflict_auth",
      runId: null,
      actor: "intake-funnel",
      type: "intake.contradiction_detected",
      payload: {
        peerWorkId: "wrk_peer_cookie",
        projectKey: "metis",
        reason: "短期滚动 Token 与进程 LaunchToken 策略互斥",
        confidence: 0.91,
      },
    },
    {
      seq: 3,
      id: "evt_003",
      ts: daysAgo(2),
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      actor: "metis-host",
      type: "artifact.recorded",
      payload: { artifactId: "art_ipc_spec", kind: "spec" },
    },
    {
      seq: 4,
      id: "evt_004",
      ts: daysAgo(1),
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      actor: "metis-host",
      type: "work.transitioned",
      payload: { fromStatus: "active", toStatus: "review" },
    },
    {
      seq: 5,
      id: "evt_005",
      ts: daysAgo(6),
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      actor: "worker-1",
      type: "run.handback",
      payload: {
        projectKey: "metis",
        reasonBucket: "watermark",
        reason: "大 Diff 审阅触及 0.72 上下文水位线自动交还",
      },
    },
    {
      seq: 6,
      id: "evt_006",
      ts: daysAgo(4),
      workId: "wrk_conflict_auth",
      runId: "run_work_01",
      actor: "worker-2",
      type: "run.handback",
      payload: {
        projectKey: "metis",
        reasonBucket: "watermark",
        reason: "多文件鉴权重构日志超出单轮上下文预算",
      },
    },
    {
      seq: 7,
      id: "evt_007",
      ts: daysAgo(1.5),
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      actor: "worker-1",
      type: "run.handback",
      payload: {
        projectKey: "metis",
        reasonBucket: "watermark",
        reason: "全量测试日志回灌导致上下文水位线超限",
      },
    },
    {
      seq: 8,
      id: "evt_008",
      ts: daysAgo(5),
      workId: "wrk_review_ipc",
      runId: null,
      actor: "human",
      type: "guard.overridden",
      payload: {
        projectKey: "metis",
        guard: "ERR_FORK_MAX_CHILDREN",
        reason: "四端协议联调需并行拆分 5 项子任务",
      },
    },
    {
      seq: 9,
      id: "evt_009",
      ts: daysAgo(2.2),
      workId: "wrk_mobile_sync",
      runId: null,
      actor: "human",
      type: "guard.overridden",
      payload: {
        projectKey: "metis",
        guard: "ERR_FORK_MAX_CHILDREN",
        reason: "跨端发布核验清单超过默认子项上限",
      },
    },
    {
      seq: 10,
      id: "evt_010",
      ts: daysAgo(1.2),
      workId: "wrk_conflict_auth",
      runId: null,
      actor: "intake-funnel",
      type: "work.contradicted",
      payload: {
        projectKey: "metis",
        reason: "旧版移动端静态 Cookie 假设与短 Token 轮换冲突",
      },
    },
  ];

  const nowIso = new Date(nowMs).toISOString();

  return {
    works,
    edges,
    artifacts,
    artifactContents,
    runs,
    leases,
    events,
    streamEvents: [],
    mounts,
    qaAnswers: {},
    sessionBindings: {
      "s-1": "wrk_bridge_desktop",
    },
    coordinatorSessions: {
      "bridge:local": "s-1",
      "work:wrk_bridge_desktop": "s-1",
    },
    installedPacks: [],
    autopilot: {
      enabled: true,
      paused: false,
      pausedReason: null,
      pausedAt: null,
      activeAutoRuns: 1,
      maxAutoConcurrency: 2,
      lastHygieneAt: hoursAgo(2),
      lastSchedulerTickAt: hoursAgo(0.1),
    },
    nextSeq: 11,
    nextStreamSeq: 1,
    nextId: 100,
    promotedPaths: new Set<string>(),
  };
}

function createEmptyMockDataset(): MockWorkDataset {
  return {
    works: [],
    edges: [],
    artifacts: [],
    artifactContents: {},
    runs: [],
    leases: [],
    events: [],
    streamEvents: [],
    mounts: {},
    qaAnswers: {},
    sessionBindings: {},
    coordinatorSessions: {},
    installedPacks: [],
    autopilot: {
      enabled: true,
      paused: false,
      pausedReason: null,
      pausedAt: null,
      activeAutoRuns: 0,
      maxAutoConcurrency: 2,
      lastHygieneAt: null,
      lastSchedulerTickAt: null,
    },
    nextSeq: 1,
    nextStreamSeq: 1,
    nextId: 1,
    promotedPaths: new Set<string>(),
  };
}

function extractWorkWorkspaces(
  work: WorkRecordDto,
  mount: WorkMountDto | null,
): string[] {
  const out: string[] = [];
  const raw = work.traits.workspaces;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim() && !out.includes(item.trim())) {
        out.push(item.trim());
      }
    }
  }
  if (work.projectKey && !out.includes(work.projectKey)) {
    out.push(work.projectKey);
  }
  if (mount?.rootPath) {
    const base = mount.rootPath.split(/[/\\]/).filter(Boolean).pop();
    if (base && !out.includes(base)) out.push(base);
  }
  return out;
}

function buildBridgeFromDataset(
  dataset: MockWorkDataset,
  opts?: WorkBridgeQuery,
): WorkBridgeResponse {
  const nowIso = new Date().toISOString();
  const projectFilter = opts?.projectKey ?? opts?.project;
  const includeTerminal = opts?.includeTerminal === true;
  const worksById = new Map<WorkId, WorkRecordDto>(
    dataset.works.map((w) => [w.id, w]),
  );

  const visibleWorks = dataset.works.filter((w) => {
    if (
      !includeTerminal &&
      (w.status === "superseded" || w.status === "composted")
    ) {
      return false;
    }
    if (projectFilter && w.projectKey !== projectFilter) return false;
    return true;
  });

  const sessionsForWork = (workId: WorkId): WorkBridgeSessionSummaryDto[] => {
    const out: WorkBridgeSessionSummaryDto[] = [];
    for (const [sid, boundWorkId] of Object.entries(dataset.sessionBindings)) {
      if (boundWorkId !== workId) continue;
      out.push({
        sessionId: sid,
        title: sid === "s-1" ? "重构桌面端控制室与文件直编" : `关联对话 ${sid}`,
        state: sid === "s-1" ? "running" : "idle",
        cwd: "~/project/metis",
        engineId: "dsh",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        lastActivityMs: Date.now() - 45_000,
      });
    }
    return out;
  };

  const subagentsForWork = (workId: WorkId): WorkBridgeSubagentSummaryDto[] => {
    if (workId !== "wrk_bridge_desktop") return [];
    return [
      {
        sessionId: "sub-bridge-ui-1",
        parentSessionId: "s-1",
        label: "样式与令牌巡检",
        state: "running",
        mode: "one-shot",
        model: "claude-sonnet-4-6",
      },
    ];
  };

  const buildNode = (work: WorkRecordDto): WorkBridgeNodeDto => {
    const mount = work.workspaceMountId
      ? (dataset.mounts[work.workspaceMountId] ?? null)
      : null;
    const workspaces = extractWorkWorkspaces(work, mount);
    const childEdges = dataset.edges.filter(
      (e) => e.kind === "parent_of" && e.fromId === work.id,
    );
    const childDone = childEdges.filter(
      (e) => worksById.get(e.toId)?.status === "done",
    ).length;
    return {
      work: enrichWorkRecord(work, dataset),
      card: buildCardForWork(work, dataset),
      mount,
      workspaceLabel: workspaces[0] ?? null,
      workspaces,
      subtaskProgress: { done: childDone, total: childEdges.length },
      boundSessions: sessionsForWork(work.id),
      activeSubagents: subagentsForWork(work.id),
    };
  };

  // Connected cross-workspace clusters (connected components with >= 2 works via edges)
  const visibleIds = new Set<WorkId>(visibleWorks.map((w) => w.id));
  const adjacency = new Map<WorkId, Set<WorkId>>();
  for (const w of visibleWorks) adjacency.set(w.id, new Set());
  for (const e of dataset.edges) {
    if (!visibleIds.has(e.fromId) || !visibleIds.has(e.toId)) continue;
    adjacency.get(e.fromId)!.add(e.toId);
    adjacency.get(e.toId)!.add(e.fromId);
  }

  const visited = new Set<WorkId>();
  const connectedClusters: WorkBridgeClusterDto[] = [];
  const standaloneWorks: WorkBridgeNodeDto[] = [];

  // Prioritize the flagship Bridge chain first when present
  const orderedWorks = [...visibleWorks].sort((a, b) => {
    const aBridge = a.traits.domain === "bridge" ? 0 : 1;
    const bBridge = b.traits.domain === "bridge" ? 0 : 1;
    return aBridge - bBridge || b.priorityScore - a.priorityScore;
  });

  for (const w of orderedWorks) {
    if (visited.has(w.id)) continue;
    const component: WorkRecordDto[] = [];
    const queue: WorkId[] = [w.id];
    visited.add(w.id);
    while (queue.length > 0) {
      const curId = queue.shift()!;
      const cur = worksById.get(curId);
      if (cur) component.push(cur);
      for (const nextId of adjacency.get(curId) ?? []) {
        if (!visited.has(nextId)) {
          visited.add(nextId);
          queue.push(nextId);
        }
      }
    }
    if (component.length <= 1) {
      if (component[0]) standaloneWorks.push(buildNode(component[0]));
      continue;
    }
    const compIds = new Set<WorkId>(component.map((item) => item.id));
    const compEdges = dataset.edges.filter(
      (e) => compIds.has(e.fromId) && compIds.has(e.toId),
    );
    const nodes = component.map(buildNode);
    const workspaces = Array.from(
      new Set(nodes.flatMap((n) => n.workspaces)),
    );
    const boundSessions = nodes.flatMap((n) => n.boundSessions);
    const activeSubagents = nodes.flatMap((n) => n.activeSubagents);
    const doneCount = component.filter((item) => item.status === "done").length;
    const isFlagshipChain = compIds.has("wrk_bridge_desktop");
    connectedClusters.push({
      id: isFlagshipChain ? "cluster_bridge_metis" : `cluster_${component[0]!.id}`,
      title: isFlagshipChain
        ? "梳理 Work 核心接口 → 重写 Metis 桌面端 → 更新跨端接入文档"
        : component.map((item) => item.title).slice(0, 2).join(" · "),
      nodes,
      edges: compEdges,
      workspaces,
      subtaskProgress: { done: doneCount, total: component.length },
      boundSessions,
      activeSubagents,
    });
  }

  // Build up to 6-slot pendingInteractions (blocking first, everyday Chinese)
  const pendingInteractions: BridgePendingInteractionDto[] = [];
  const conflictWork = worksById.get("wrk_conflict_auth");
  if (conflictWork && conflictWork.status === "blocked") {
    const conflictCard = buildCardForWork(conflictWork, dataset);
    pendingInteractions.push({
      id: `pending_conflict_${conflictWork.id}`,
      kind: "work_conflict",
      source: {
        workspaceLabel: "metis",
        workId: conflictWork.id,
        workTitle: conflictWork.title,
      },
      blocking: true,
      prompt: "两个鉴权方案存在互斥冲突，需要你决定保留哪一套",
      impact: "确认后将解除阻塞，并同步通知关联客户端",
      payload: {
        kind: "compare",
        card: conflictCard,
        peerWorkId: "wrk_peer_cookie",
        peerWorkTitle: "沿用长连接 LaunchToken Cookie 兼容旧客户端",
        conflictReason: "短期滚动凭据与静态 Cookie 策略无法同时生效",
      },
      actions: [
        {
          id: "resolve_keep_new",
          label: "采用短期 Token",
          style: "primary",
          requiresConfirmation: true,
        },
        { id: "resolve_keep_old", label: "保留兼容方案", style: "secondary" },
      ],
      createdAt: conflictWork.updatedAt,
    });
  }

  if (dataset.works.length > 0) {
    pendingInteractions.push(
      {
        id: "pending_approval_s1",
        kind: "session_approval",
        source: {
          workspaceLabel: "metis-desktop",
          workId: "wrk_bridge_desktop",
          workTitle: "重写 Metis 桌面端",
          sessionId: "s-1",
          sessionTitle: "重构桌面端控制室与文件直编",
        },
        blocking: true,
        prompt: "执行桌面端界面回归检查命令",
        impact: "将在本地工作区运行只读界面校验，不改动远程仓库",
        payload: {
          kind: "approval",
          requestId: "apr-bridge-1",
          toolName: "run_command",
          command: "pnpm --filter @metis/desktop run verify:ui",
          reason: "确认深浅主题与窄窗口布局无溢出",
          riskLevel: "read",
          options: [
            { optionId: "allow_once", label: "允许本次", kind: "allow_once" },
            { optionId: "allow_session", label: "本对话允许", kind: "allow_session" },
            { optionId: "deny", label: "拒绝", kind: "deny" },
          ],
        },
        actions: [
          { id: "allow_once", label: "允许本次", style: "primary" },
          { id: "deny", label: "拒绝", style: "danger" },
        ],
        createdAt: nowIso,
      },
      {
        id: "pending_question_s1",
        kind: "session_question",
        source: {
          workspaceLabel: "metis-desktop",
          workId: "wrk_bridge_desktop",
          workTitle: "重写 Metis 桌面端",
          sessionId: "s-1",
          sessionTitle: "重构桌面端控制室与文件直编",
          subagentId: "sub-bridge-ui-1",
          subagentTitle: "样式与令牌巡检",
        },
        blocking: true,
        prompt: "文件面板直接编辑后，是否默认自动切到改动视图？",
        impact: "仅影响个人操作习惯，可随时在设置中调整",
        payload: {
          kind: "choice",
          requestId: "q-bridge-1",
          prompt: "保存文件后的默认反馈方式",
          options: [
            { key: "toast", label: "轻提示并后台刷新改动", detail: "留在当前文件继续编辑" },
            { key: "switch", label: "自动切换到改动标签", detail: "立即核对差异内容" },
          ],
        },
        actions: [
          { id: "toast", label: "留在当前文件", style: "primary" },
          { id: "switch", label: "切换到改动", style: "secondary" },
        ],
        createdAt: nowIso,
      },
    );
  }

  const reviewWork = worksById.get("wrk_review_ipc");
  if (reviewWork && reviewWork.status === "review") {
    const reviewCard = buildCardForWork(reviewWork, dataset);
    pendingInteractions.push({
      id: `pending_review_${reviewWork.id}`,
      kind: "work_review",
      source: {
        workspaceLabel: "metis",
        workId: reviewWork.id,
        workTitle: reviewWork.title,
      },
      blocking: false,
      prompt: "桌面端接口兼容与界面自检已完成，等待你确认收口",
      impact: "批准后将标记为已完成，并解锁后续移动端同步事项",
      payload: {
        kind: "review",
        card: reviewCard,
      },
      actions: [
        { id: "approve", label: "批准完成", style: "primary" },
        { id: "redirect", label: "提出修改意见", style: "secondary" },
      ],
      createdAt: reviewWork.updatedAt,
    });
  }

  if (dataset.works.length > 0) {
    const desktopWork = worksById.get("wrk_bridge_desktop");
    if (desktopWork) {
      pendingInteractions.push({
        id: "pending_review_bridge_docs",
        kind: "work_review",
        source: {
          workspaceLabel: "metis-docs",
          workId: "wrk_bridge_docs",
          workTitle: "更新跨端接入文档",
        },
        blocking: false,
        prompt: "已起草跨端接入文档提纲，可确认是否按此结构展开",
        impact: "确认后助手将在后台补全全部接入示例",
        payload: {
          kind: "review",
          card: buildCardForWork(
            worksById.get("wrk_bridge_docs") ?? desktopWork,
            dataset,
          ),
        },
        actions: [
          { id: "approve", label: "按提纲继续", style: "primary" },
          { id: "defer", label: "稍后处理", style: "secondary" },
        ],
        createdAt: nowIso,
      });
    }
    pendingInteractions.push({
      id: "pending_form_personal",
      kind: "session_elicitation",
      source: {
        workId: "wrk_bridge_personal",
        workTitle: "筹备个人计划",
      },
      blocking: false,
      prompt: "补充下季度每周固定回顾的时间段",
      impact: "用于安排温和的每周节奏提醒",
      payload: {
        kind: "form",
        requestId: "elic-bridge-1",
        title: "每周回顾时间",
        message: "选择最方便回顾个人计划的时段",
        schema: {
          type: "object",
          properties: {
            dayOfWeek: { type: "string", title: "星期", default: "周日晚上" },
          },
        },
      },
      actions: [
        { id: "submit", label: "保存偏好", style: "primary" },
        { id: "dismiss", label: "暂不设置", style: "secondary" },
      ],
      createdAt: nowIso,
    });
  }

  const cappedPending = pendingInteractions.slice(0, 6);
  const recentAutonomousFeed: WorkBridgeFeedItemDto[] =
    dataset.works.length === 0
      ? []
      : [
          {
            id: "feed_bridge_1",
            ts: new Date(Date.now() - 4 * 60_000).toISOString(),
            kind: "subagent",
            summary: "子代理「样式与令牌巡检」正在检查深浅双主题色彩对比度",
            workId: "wrk_bridge_desktop",
            workTitle: "重写 Metis 桌面端",
            sessionId: "sub-bridge-ui-1",
            workspaceLabel: "metis-desktop",
          },
          {
            id: "feed_bridge_2",
            ts: new Date(Date.now() - 18 * 60_000).toISOString(),
            kind: "work",
            summary: "事项「梳理 Work 核心接口」已完成，自动解除桌面端依赖阻塞",
            workId: "wrk_bridge_core",
            workTitle: "梳理 Work 核心接口",
            workspaceLabel: "metis-core",
          },
          {
            id: "feed_bridge_3",
            ts: new Date(Date.now() - 42 * 60_000).toISOString(),
            kind: "session",
            summary: "对话已关联到「重写 Metis 桌面端」，改动将实时同步到事项进展",
            workId: "wrk_bridge_desktop",
            workTitle: "重写 Metis 桌面端",
            sessionId: "s-1",
            workspaceLabel: "metis-desktop",
          },
        ];

  const activeWorkspaces = new Set<string>();
  for (const c of connectedClusters) {
    for (const ws of c.workspaces) activeWorkspaces.add(ws);
  }
  for (const n of standaloneWorks) {
    for (const ws of n.workspaces) activeWorkspaces.add(ws);
  }

  return {
    ok: true,
    supported: true,
    schemaVersion: 4,
    telemetry: {
      runningSessions: Object.keys(dataset.sessionBindings).length,
      runningSubagents: dataset.works.length > 0 ? 1 : 0,
      pendingBlockingCount: cappedPending.filter((p) => p.blocking).length,
      pendingAsyncCount: cappedPending.filter((p) => !p.blocking).length,
      autoCompletedRecentCount: dataset.works.filter((w) => w.status === "done").length,
      activeWorkspacesCount: activeWorkspaces.size,
      generatedAt: nowIso,
    },
    pendingInteractions: cappedPending,
    connectedClusters,
    standaloneWorks,
    recentAutonomousFeed,
    sessionBindings: { ...dataset.sessionBindings },
    coordinatorSessions: { ...dataset.coordinatorSessions },
    installedPacks: dataset.installedPacks.map((p) => ({ ...p })),
  };
}

function buildHostStateFromDataset(
  dataset: MockWorkDataset,
): WorkHostSnapshotState {
  const digest = buildDigestFromDataset(dataset);
  const cardsByWorkId: Record<string, WorkGlassBoxCardDto> = {};
  for (const w of dataset.works) {
    cardsByWorkId[w.id] = buildCardForWork(w, dataset);
  }
  return {
    status: "ready",
    digest,
    works: dataset.works.map((w) => enrichWorkRecord(w, dataset)),
    cardsByWorkId,
    graph: buildGraphFromDataset(dataset),
    bridge: buildBridgeFromDataset(dataset),
    autopilot: { ...dataset.autopilot },
    error: null,
    updatedAtMs: Date.now(),
  };
}

export function buildMockWorkByNode(
  fixture: FixtureName,
): Record<string, WorkHostSnapshotState> {
  if (fixture === "hydrating") {
    return {};
  }
  if (fixture === "empty") {
    return {
      local: buildHostStateFromDataset(createEmptyMockDataset()),
      "nix-home": {
        status: "unsupported",
        error: null,
        updatedAtMs: Date.now(),
      },
    };
  }
  const dataset = createRichMockDataset();
  return {
    local: buildHostStateFromDataset(dataset),
    "nix-home":
      fixture === "offline"
        ? { status: "offline", error: null, updatedAtMs: Date.now() }
        : { status: "unsupported", error: null, updatedAtMs: Date.now() },
  };
}

type MockWorkMethods = Pick<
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

export function createMockWorkActions(
  fixture: FixtureName,
  state: DesktopSnapshot,
  emit: () => void,
): MockWorkMethods {
  const datasetsByNode = new Map<string, MockWorkDataset>();
  const sidecarThreadsByNode = new Map<
    string,
    Array<{ thread: SidecarThreadDto; messages: SidecarMessageDto[] }>
  >();
  let sidecarSeq = 1;
  const ensureDataset = (nodeId: string): MockWorkDataset | null => {
    const host = state.hosts.find((h) => h.id === nodeId);
    if (host?.status === "offline") return null;
    if (nodeId === "nix-home") return null;
    let ds = datasetsByNode.get(nodeId);
    if (!ds) {
      ds = fixture === "empty" ? createEmptyMockDataset() : createRichMockDataset();
      datasetsByNode.set(nodeId, ds);
    }
    return ds;
  };

  const syncNodeState = (nodeId: string): WorkHostSnapshotState => {
    if (!state.workByNode) state.workByNode = {};
    const host = state.hosts.find((h) => h.id === nodeId);
    if (host?.status === "offline") {
      const next: WorkHostSnapshotState = {
        status: "offline",
        error: null,
        updatedAtMs: Date.now(),
      };
      state.workByNode[nodeId] = next;
      emit();
      return next;
    }
    if (nodeId === "nix-home") {
      const next: WorkHostSnapshotState = {
        status: "unsupported",
        error: null,
        updatedAtMs: Date.now(),
      };
      state.workByNode[nodeId] = next;
      emit();
      return next;
    }
    const ds = ensureDataset(nodeId)!;
    const next = buildHostStateFromDataset(ds);
    state.workByNode[nodeId] = next;
    emit();
    return next;
  };

  const buildBootContext = (workId: WorkId): WorkCompiledBootContextDto => ({
    role: "qa",
    runKind: "ask",
    maxBytes: 12288,
    byteLength: 1420,
    rotateAtWatermark: 0.72,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: ["work_query", "work_recall", "work_signal"],
    systemBrief: "只读查询模式：已禁用写入工具，仅可读取与检索上下文。",
    workId,
    rotatedFromRunId: null,
    failedAttempts: [],
    recallPointers: [],
    artifactPointers: [],
  });

  const buildRecallHits = (
    ds: MockWorkDataset,
    q: string,
    workId?: WorkId,
  ): WorkMemoryHitDto[] => {
    const needle = q.trim().toLowerCase();
    const hits: WorkMemoryHitDto[] = [];
    for (const w of ds.works) {
      if (workId && w.id !== workId && !needle) continue;
      const hay = `${w.title} ${w.summary} ${w.livingSpec} ${w.projectKey ?? ""}`.toLowerCase();
      if (!needle || hay.includes(needle) || w.id === workId) {
        hits.push({
          source: "work",
          id: w.id,
          workId: w.id,
          title: w.title,
          snippet: w.summary || w.livingSpec.slice(0, 120),
          score: w.id === workId ? 1.0 : 0.82,
          freshness: w.traits.stale === true ? "stale" : "fresh",
          provenanceRef: `work:${w.id}`,
        });
      }
    }
    for (const a of ds.artifacts) {
      const content = ds.artifactContents[a.id] ?? "";
      const hay = `${a.title} ${a.l1Summary} ${content}`.toLowerCase();
      if (!needle || hay.includes(needle) || a.workId === workId) {
        hits.push({
          source: "artifact",
          id: a.id,
          workId: a.workId,
          title: a.title,
          snippet: a.l1Summary,
          score: a.workId === workId ? 0.95 : 0.76,
          freshness: a.freshness,
          provenanceRef: `artifact:${a.id}`,
        });
      }
    }
    return hits.slice(0, 10);
  };

  return {
    async loadWorkDigest(nodeId) {
      return syncNodeState(nodeId);
    },

    async listWorks(nodeId, filter?: WorkListQuery) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return { ok: true, supported: false, works: [], cardsByWorkId: {}, total: 0 };
      }
      let items = [...ds.works];
      if (filter?.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        const set = new Set(statuses);
        items = items.filter((w) => set.has(w.status));
      }
      if (filter?.cadence) {
        items = items.filter((w) => w.cadence === filter.cadence);
      }
      if (filter?.lens) {
        const targetLens = filter.lens.trim().toLowerCase();
        items = items.filter(
          (w) =>
            (typeof w.traits.lens === "string" &&
              w.traits.lens.trim().toLowerCase() === targetLens) ||
            (targetLens === "evolution" && w.traits.metaWork === true),
        );
      }
      if (filter?.projectKey ?? filter?.project) {
        const pk = filter?.projectKey ?? filter?.project;
        items = items.filter((w) => w.projectKey === pk);
      }
      if (filter?.q) {
        const q = filter.q.trim().toLowerCase();
        items = items.filter((w) =>
          `${w.title} ${w.summary} ${w.livingSpec} ${w.projectKey ?? ""}`
            .toLowerCase()
            .includes(q),
        );
      }
      const cardsByWorkId: Record<string, WorkGlassBoxCardDto> = {};
      for (const w of items) cardsByWorkId[w.id] = buildCardForWork(w, ds);
      return {
        ok: true,
        supported: true,
        works: items.map((w) => enrichWorkRecord(w, ds)),
        cardsByWorkId,
        total: items.length,
      };
    },

    async getWorkDetail(nodeId, workId, opts) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const work = ds.works.find((w) => w.id === workId);
      if (!work) return { ok: false, code: "ERR_NOT_FOUND", error: `Work not found: ${workId}` };
      const enrichedWork = enrichWorkRecord(work, ds);
      const card = buildCardForWork(enrichedWork, ds);
      const edges = ds.edges.filter((e) => e.fromId === workId || e.toId === workId);
      const children = edges
        .filter((e) => e.kind === "parent_of" && e.fromId === workId)
        .map((e) => ds.works.find((w) => w.id === e.toId))
        .filter((w): w is WorkRecordDto => Boolean(w));
      const parents = edges
        .filter((e) => e.kind === "parent_of" && e.toId === workId)
        .map((e) => ds.works.find((w) => w.id === e.fromId))
        .filter((w): w is WorkRecordDto => Boolean(w));
      const artifacts = ds.artifacts.filter((a) => a.workId === workId);
      const runs = ds.runs.filter((r) => r.workId === workId);
      const leases = ds.leases.filter((l) => l.workId === workId);
      const events = ds.events.filter((e) => e.workId === workId);
      const mount = work.workspaceMountId ? (ds.mounts[work.workspaceMountId] ?? null) : null;
      const workspaceCapabilities = buildWorkspaceCapabilities(mount);
      const heritagePreview: WorkHeritageBundleDto = {
        sourceWorkId: work.id,
        sourceTitle: work.title,
        sourceStatus: work.status,
        sourceProjectKey: work.projectKey,
        extractedAt: new Date().toISOString(),
        livingSpec: work.livingSpec,
        acceptance: work.acceptance,
        items: artifacts
          .filter((a) => a.kind === "decision" || a.kind === "spec" || a.kind === "lesson")
          .map((a) => ({
            sourceWorkId: work.id,
            sourceArtifactId: a.id,
            kind: a.kind as "decision" | "spec" | "lesson",
            title: a.title,
            l1Summary: a.l1Summary,
            l2Detail: a.l2Detail,
            contentHash: a.contentHash,
            content: ds.artifactContents[a.id] ?? null,
          })),
      };
      const contextPreview = opts?.includeContextPreview
        ? buildMockContextPreview(
            enrichedWork,
            artifacts,
            edges,
            mount,
            opts.previewRoleId,
          )
        : undefined;
      const detail: WorkDetailResponse = {
        ok: true,
        work: enrichedWork,
        card,
        children: children.map((c) => enrichWorkRecord(c, ds)),
        parents: parents.map((p) => enrichWorkRecord(p, ds)),
        parentProgress: {
          parentId: work.id,
          total: children.length,
          done: children.filter((c) => c.status === "done").length,
          active: children.filter((c) => c.status === "active").length,
          review: children.filter((c) => c.status === "review").length,
          ready: children.filter((c) => c.status === "ready").length,
          blocked: children.filter((c) => c.status === "blocked").length,
          shaping: children.filter((c) => c.status === "shaping").length,
          superseded: children.filter((c) => c.status === "superseded").length,
          composted: children.filter((c) => c.status === "composted").length,
          completionRatio:
            children.length > 0
              ? children.filter((c) => c.status === "done").length / children.length
              : 0,
          allChildrenTerminal: children.every(
            (c) => c.status === "done" || c.status === "superseded" || c.status === "composted",
          ),
        },
        edges,
        artifacts,
        runs,
        events,
        heritagePreview,
        mount,
        linkedCwd: mount?.rootPath ?? null,
        leases,
        workspaceCapabilities,
        acceptanceChecks: buildMockAcceptanceChecks(work, artifacts),
        ...(contextPreview ? { contextPreview } : {}),
      };
      return { ok: true, detail };
    },

    async createWork(nodeId, req: WorkCreateRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const nowIso = new Date().toISOString();
      const id = `wrk_mock_${++ds.nextId}` as WorkId;
      const blockedByIds = req.blockedByIds ?? [];
      const hasUnmetBlocker = blockedByIds.some((bid) => {
        const blocker = ds.works.find((w) => w.id === bid);
        return (
          !blocker ||
          (blocker.status !== "done" &&
            blocker.status !== "superseded" &&
            blocker.status !== "composted")
        );
      });
      const initialStatus: WorkStatus =
        req.status ??
        (hasUnmetBlocker
          ? "blocked"
          : req.skipShaping === true
            ? "ready"
            : "shaping");
      const newWork: WorkRecordDto = {
        id,
        title: req.title.trim(),
        summary: req.summary?.trim() ?? "",
        livingSpec: req.livingSpec?.trim() ?? req.summary?.trim() ?? "",
        status: initialStatus,
        cadence: req.cadence ?? "once",
        cadenceState: req.cadenceState ?? {},
        autonomy: req.autonomy ?? "observe",
        prototypeMode: req.prototypeMode === true,
        workspaceMountId: req.workspaceMountId ?? null,
        projectKey: req.projectKey ?? null,
        acceptance: req.acceptance ? [...req.acceptance] : [],
        anchors: req.anchors ? [...req.anchors] : [],
        traits: req.traits ?? {},
        ...(req.expectedOutputs
          ? { expectedOutputs: [...req.expectedOutputs] }
          : {}),
        ...(req.sizingTier !== undefined ? { sizingTier: req.sizingTier } : {}),
        priorityScore: req.priorityScore ?? 50,
        ttlAt: req.ttlAt ?? null,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      ds.works.unshift(newWork);
      const edgeSource = req.edgeSource ?? "human";
      if (req.parentId) {
        ds.edges.push({
          fromId: req.parentId,
          toId: id,
          kind: "parent_of",
          reason: "子事项归属关系",
          source: edgeSource,
          createdAt: nowIso,
        });
      }
      for (const bid of blockedByIds) {
        ds.edges.push({
          fromId: bid,
          toId: id,
          kind: "blocks",
          reason: "前置依赖阻塞",
          source: edgeSource,
          createdAt: nowIso,
        });
      }
      ds.events.push({
        seq: ds.nextSeq++,
        id: `evt_mock_${ds.nextSeq}`,
        ts: nowIso,
        workId: id,
        runId: null,
        actor: "human",
        type: "work.created",
        payload: { title: newWork.title, cadence: newWork.cadence },
      });
      pushMockStreamEvent(ds, "work_upserted", {
        workId: id,
        projectKey: newWork.projectKey,
        work: newWork,
      });
      syncNodeState(nodeId);
      const enriched = enrichWorkRecord(newWork, ds);
      const result: WorkCreateResponse = {
        ok: true,
        outcome: "created",
        work: enriched,
        card: buildCardForWork(newWork, ds),
        verdict: { decision: "distinct", reason: "New work item captured" },
        stage1Matches: [],
      };
      return { ok: true, result };
    },

    async updateWork(nodeId, req) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const workId = req.workId ?? req.id;
      const idx = ds.works.findIndex((w) => w.id === workId);
      if (idx === -1) return { ok: false, code: "ERR_NOT_FOUND", error: `Work not found: ${workId}` };
      const cur = ds.works[idx]!;
      const nowIso = new Date().toISOString();
      const isSpecLocked =
        cur.traits.specLockedByUser === true || cur.traits.specLocked === true;
      const isHuman = !req.actor || req.actor === "human";
      if (
        !isHuman &&
        isSpecLocked &&
        req.livingSpec !== undefined &&
        req.livingSpec !== cur.livingSpec &&
        req.lockSpec !== false
      ) {
        return {
          ok: false,
          code: "ERR_CONFLICT",
          error: "该事项的方案说明已由用户锁定，助手无法覆盖",
        };
      }
      const nextTraits: Record<string, unknown> = {
        ...cur.traits,
        ...(req.traits ?? {}),
        ...(req.workspaces !== undefined ? { workspaces: [...req.workspaces] } : {}),
      };
      if (req.lockSpec === true) {
        nextTraits.specLockedByUser = true;
        nextTraits.specLockedAt = nowIso;
      } else if (req.lockSpec === false) {
        nextTraits.specLockedByUser = false;
        delete nextTraits.specLockedAt;
        delete nextTraits.specLocked;
      }
      const updated: WorkRecordDto = {
        ...cur,
        ...(req.title !== undefined ? { title: req.title } : {}),
        ...(req.summary !== undefined ? { summary: req.summary } : {}),
        ...(req.livingSpec !== undefined ? { livingSpec: req.livingSpec } : {}),
        ...(req.status !== undefined ? { status: req.status } : {}),
        ...(req.cadence !== undefined ? { cadence: req.cadence } : {}),
        ...(req.autonomy !== undefined ? { autonomy: req.autonomy } : {}),
        ...(req.projectKey !== undefined ? { projectKey: req.projectKey } : {}),
        ...(req.acceptance !== undefined ? { acceptance: [...req.acceptance] } : {}),
        ...(req.expectedOutputs !== undefined
          ? { expectedOutputs: [...req.expectedOutputs] }
          : {}),
        ...(req.sizingTier !== undefined ? { sizingTier: req.sizingTier } : {}),
        traits: nextTraits,
        revision: cur.revision + 1,
        updatedAt: nowIso,
      };
      ds.works[idx] = updated;
      pushMockStreamEvent(ds, "work_upserted", {
        workId: updated.id,
        projectKey: updated.projectKey,
        work: updated,
      });
      syncNodeState(nodeId);
      return {
        ok: true,
        work: enrichWorkRecord(updated, ds),
        card: buildCardForWork(updated, ds),
      };
    },

    async performWorkAction(nodeId, req: WorkActionRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };

      if (req.action === "promote_artifact") {
        const cleanTarget = (req.targetPath ?? "")
          .trim()
          .replace(/\\/g, "/")
          .replace(/^(?:\.\/)+/, "");
        if (
          !cleanTarget ||
          cleanTarget.startsWith("/") ||
          /^[A-Za-z]:\//.test(cleanTarget) ||
          cleanTarget.split("/").some((s) => !s || s === "." || s === "..") ||
          isForbiddenWorkspaceMetisPath(cleanTarget)
        ) {
          return {
            ok: false,
            code: "ERR_INVALID_INPUT",
            error: "目标路径无效或禁止写入 .metis 目录",
          };
        }
        const conflictKey = cleanTarget.toLowerCase();
        if (ds.promotedPaths.has(conflictKey) && req.overwrite !== true) {
          return {
            ok: false,
            code: "ERR_CONFLICT",
            error: `目标文件已存在：${cleanTarget}`,
          };
        }
        const art = req.artifactId
          ? ds.artifacts.find((a) => a.id === req.artifactId)
          : undefined;
        const content = art
          ? (ds.artifactContents[art.id] ?? art.l1Summary ?? art.title)
          : `# Promoted Artifact\n\nTarget: ${cleanTarget}\n`;
        const bytes = new TextEncoder().encode(content).byteLength;
        ds.promotedPaths.add(conflictKey);
        const workId = req.workId ?? req.id;
        const matchedWork = workId
          ? ds.works.find((w) => w.id === workId)
          : undefined;
        const eventSeq = ds.nextSeq++;
        const response: WorkActionResponse = {
          ok: true,
          action: "promote_artifact",
          ...(matchedWork
            ? {
                work: enrichWorkRecord(matchedWork, ds),
                card: buildCardForWork(matchedWork, ds),
              }
            : {}),
          unlockedWorks: [],
          eventSeq,
          promotedArtifact: {
            targetPath: cleanTarget,
            bytes,
            ...(req.artifactId ? { artifactId: req.artifactId } : {}),
            ...(req.sessionArtifactId
              ? { sessionArtifactId: req.sessionArtifactId }
              : {}),
          },
        };
        return { ok: true, result: response };
      }

      const workId = req.workId ?? req.id;
      const idx = ds.works.findIndex((w) => w.id === workId);
      if (idx === -1) return { ok: false, code: "ERR_NOT_FOUND", error: `Work not found: ${workId}` };
      const cur = ds.works[idx]!;
      const cardBefore = buildCardForWork(cur, ds);

      const primaryChecklist = cardBefore.l1.actions.find((a) => a.primary)?.requiresChecklist;
      const resolvedTargetStatus: WorkStatus | undefined =
        req.action === "approve"
          ? (req.toStatus ??
              (cur.status === "review"
                ? "done"
                : cur.status === "shaping" || cur.status === "blocked"
                  ? "ready"
                  : cur.status))
          : req.action === "redirect"
            ? (req.toStatus ??
                (cur.status === "review" || cur.status === "active" || cur.status === "blocked"
                  ? "ready"
                  : cur.status))
            : req.action === "defer"
              ? (req.toStatus ?? "shaping")
              : req.action === "takeover"
                ? (req.toStatus ?? "active")
                : req.action === "reopen"
                  ? (req.toStatus ?? "ready")
                  : req.action === "transition"
                    ? req.toStatus
                    : undefined;
      const leavingBlocked =
        cur.status === "blocked" &&
        resolvedTargetStatus !== undefined &&
        resolvedTargetStatus !== "blocked";
      const hasActiveContradiction = ds.edges.some((e) => {
        if (e.kind !== "contradicts" || (e.fromId !== cur.id && e.toId !== cur.id)) {
          return false;
        }
        const peerId = e.fromId === cur.id ? e.toId : e.fromId;
        const peer = ds.works.find((w) => w.id === peerId);
        return Boolean(peer && peer.status !== "superseded" && peer.status !== "composted");
      });
      if (leavingBlocked && hasActiveContradiction) {
        const requiredChecklist =
          primaryChecklist && primaryChecklist.length > 0
            ? primaryChecklist
            : [`Resolve active conflict on ${cur.id} via action 'resolve_conflict'`];
        return {
          ok: false,
          code: "INTENTIONAL_FRICTION_REQUIRED",
          error: `Cannot transition conflict-frozen work ${cur.id} out of 'blocked' via action '${req.action}'; use action 'resolve_conflict' with confirmed frictionAck`,
          requiredChecklist,
          missingChecklistItems: requiredChecklist,
          requiresConfirmation: true,
        };
      }

      const isDestructive =
        req.action === "compost" ||
        req.action === "supersede" ||
        req.action === "resolve_conflict";
      const providedChecklist = req.checkedItems ?? req.frictionAck?.checkedItems ?? [];
      if (
        (cardBefore.l1.intentionalFriction && req.action === "approve" && primaryChecklist) ||
        (isDestructive && req.frictionAck?.confirmed !== true)
      ) {
        const missing = (primaryChecklist ?? []).filter(
          (item) => !providedChecklist.includes(item),
        );
        if (
          (isDestructive && req.frictionAck?.confirmed !== true) ||
          missing.length > 0
        ) {
          return {
            ok: false,
            code: "INTENTIONAL_FRICTION_REQUIRED",
            error: "高风险或不可逆操作需先完成全部核对清单确认",
            requiredChecklist: primaryChecklist ?? [],
            missingChecklistItems: missing,
            requiresConfirmation: true,
          };
        }
      }

      const nowIso = new Date().toISOString();
      let updated: WorkRecordDto = { ...cur, revision: cur.revision + 1, updatedAt: nowIso };
      let addedArtifact: WorkArtifactDto | undefined;
      const unlockedWorks: WorkRecordDto[] = [];

      const isTerminalStatus = (status: WorkStatus): boolean =>
        status === "done" || status === "superseded" || status === "composted";

      const unlockDownstreamIfReady = (completedId: WorkId): void => {
        const downstreamIds = ds.edges
          .filter((e) => e.kind === "blocks" && e.fromId === completedId)
          .map((e) => e.toId);
        for (const targetId of downstreamIds) {
          const targetIdx = ds.works.findIndex((w) => w.id === targetId);
          if (targetIdx < 0) continue;
          const target = ds.works[targetIdx]!;
          if (target.status !== "blocked") continue;
          const hasUnmetBlock = ds.edges.some((e) => {
            if (e.kind !== "blocks" || e.toId !== target.id) return false;
            const upstream = ds.works.find((w) => w.id === e.fromId);
            return Boolean(upstream && !isTerminalStatus(upstream.status));
          });
          const hasConflict = ds.edges.some((e) => {
            if (
              e.kind !== "contradicts" ||
              (e.fromId !== target.id && e.toId !== target.id)
            ) {
              return false;
            }
            const peerId = e.fromId === target.id ? e.toId : e.fromId;
            const peer = ds.works.find((w) => w.id === peerId);
            return Boolean(
              peer && peer.status !== "superseded" && peer.status !== "composted",
            );
          });
          if (!hasUnmetBlock && !hasConflict) {
            const nextTarget: WorkRecordDto = {
              ...target,
              status: "ready",
              revision: target.revision + 1,
              updatedAt: nowIso,
            };
            ds.works[targetIdx] = nextTarget;
            unlockedWorks.push(enrichWorkRecord(nextTarget, ds));
          }
        }
      };

      let deliveredToSessionId: string | null | undefined;
      if (req.action === "approve") {
        const nextStatus: WorkStatus =
          req.toStatus ??
          (cur.status === "review"
            ? "done"
            : cur.status === "shaping" ||
                cur.status === "plan_review" ||
                cur.status === "blocked"
              ? "ready"
              : cur.status);
        const nextTraits: Record<string, unknown> = { ...updated.traits };
        if (nextTraits.discussing === true && nextStatus !== "shaping") {
          nextTraits.discussing = false;
        }
        if (
          (cur.status === "plan_review" || cur.status === "shaping") &&
          nextStatus === "ready"
        ) {
          nextTraits.preferredIsolation =
            req.isolation === "in_place" ? "in_place" : "isolated";
        }
        updated = { ...updated, status: nextStatus, traits: nextTraits };
      } else if (req.action === "redirect") {
        const targetStatus: WorkStatus =
          req.toStatus ??
          (cur.status === "plan_review"
            ? "shaping"
            : cur.status === "review"
              ? "active"
              : "ready");
        const nextTraits: Record<string, unknown> = { ...updated.traits };
        if (req.note?.trim()) {
          nextTraits.redirectNote = req.note.trim();
        }
        if (req.criterion?.trim()) {
          nextTraits.redirectCriterion = req.criterion.trim();
        } else {
          nextTraits.redirectCriterion = null;
        }
        if (targetStatus === "shaping") {
          nextTraits.discussing = true;
        } else if (targetStatus === "active" || nextTraits.discussing === true) {
          nextTraits.discussing = false;
        }
        updated = { ...updated, status: targetStatus, traits: nextTraits };
        const shouldDispatch =
          req.dispatchFollowup !== undefined
            ? req.dispatchFollowup
            : Boolean(req.note?.trim() || req.criterion?.trim());
        if (shouldDispatch) {
          const sessionById = new Map(state.sessions.map((s) => [s.id, s]));
          const boundTopLevel = Object.entries(ds.sessionBindings)
            .filter(([, wid]) => wid === cur.id)
            .map(([sid]) => {
              const s = sessionById.get(sid);
              if (s?.origin === "subagent" || s?.origin === "sidecar") {
                return s.parentSessionId ?? null;
              }
              return sid;
            })
            .find((sid): sid is string => Boolean(sid));
          deliveredToSessionId = boundTopLevel ?? null;
        } else {
          deliveredToSessionId = null;
        }
      } else if (req.action === "defer") {
        updated = { ...updated, status: "shaping" };
      } else if (req.action === "reopen" || req.action === "reawaken") {
        updated = { ...updated, status: req.toStatus ?? "ready" };
      } else if (req.action === "transition" && req.toStatus) {
        updated = { ...updated, status: req.toStatus };
      } else if (req.action === "compost") {
        updated = { ...updated, status: "composted" };
      } else if (req.action === "supersede") {
        updated = { ...updated, status: "superseded" };
      } else if (req.action === "override_block") {
        const blockerId = req.blockerWorkId;
        ds.edges = ds.edges.filter(
          (e) =>
            !(
              e.kind === "blocks" &&
              e.toId === cur.id &&
              (!blockerId || e.fromId === blockerId)
            ),
        );
        const remainingUnmetBlocks = ds.edges.some((e) => {
          if (e.kind !== "blocks" || e.toId !== cur.id) return false;
          const upstream = ds.works.find((w) => w.id === e.fromId);
          return Boolean(upstream && !isTerminalStatus(upstream.status));
        });
        if (!remainingUnmetBlocks && !hasActiveContradiction && cur.status === "blocked") {
          updated = { ...updated, status: "ready" };
          unlockedWorks.push(enrichWorkRecord(updated, ds));
        }
        pushMockStreamEvent(ds, "edge_updated", {
          workId: cur.id,
          projectKey: cur.projectKey,
          payload: { action: "override_block", blockerWorkId: blockerId ?? null },
        });
      } else if (req.action === "land_integration") {
        updated = {
          ...cur,
          status: "done",
          revision: cur.revision + 1,
          updatedAt: nowIso,
          traits: {
            ...cur.traits,
            awaitingLanding: null,
            integrationConflict: null,
          },
        };
      } else if (req.action === "materialize_split") {
        const proposal = req.proposal;
        if (!proposal || !Array.isArray(proposal.children) || proposal.children.length === 0) {
          return {
            ok: false,
            code: "ERR_INVALID_INPUT",
            error: "materialize_split 需要至少 1 个拆分子事项",
          };
        }
        const tempIdToWorkId = new Map<string, WorkId>();
        const createdChildren: Array<{
          work: WorkRecordDto;
          dependsOn: readonly string[];
          skipShaping: boolean;
        }> = [];
        for (const child of proposal.children) {
          const childId = `wrk_split_${++ds.nextId}` as WorkId;
          if (child.tempId) tempIdToWorkId.set(child.tempId, childId);
          const childWork: WorkRecordDto = {
            id: childId,
            title: child.title.trim(),
            summary: child.summary?.trim() ?? "",
            livingSpec: child.livingSpec?.trim() ?? child.summary?.trim() ?? "",
            status: child.skipShaping === true ? "ready" : "shaping",
            cadence: "once",
            cadenceState: {},
            autonomy: cur.autonomy,
            prototypeMode: cur.prototypeMode,
            workspaceMountId: cur.workspaceMountId,
            projectKey: cur.projectKey,
            acceptance: child.acceptance ? [...child.acceptance] : [],
            anchors: [],
            traits: {
              ...(child.boundaryReason
                ? { boundaryReason: child.boundaryReason }
                : {}),
              materializedFromParent: cur.id,
            },
            ...(child.expectedOutputs
              ? { expectedOutputs: [...child.expectedOutputs] }
              : {}),
            sizingTier: "atomic",
            priorityScore: cur.priorityScore,
            ttlAt: null,
            revision: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          createdChildren.push({
            work: childWork,
            dependsOn: child.dependsOn ?? [],
            skipShaping: child.skipShaping === true,
          });
          ds.edges.push({
            fromId: cur.id,
            toId: childId,
            kind: "parent_of",
            reason: "双向拆解物化子事项",
            source: "planner",
            createdAt: nowIso,
          });
        }
        for (const entry of createdChildren) {
          let blocked = false;
          for (const depRef of entry.dependsOn) {
            const depWorkId =
              tempIdToWorkId.get(depRef) ??
              (ds.works.some((w) => w.id === depRef) ? (depRef as WorkId) : undefined);
            if (!depWorkId || depWorkId === entry.work.id) continue;
            ds.edges.push({
              fromId: depWorkId,
              toId: entry.work.id,
              kind: "blocks",
              reason: "拆解规划前置依赖",
              source: "planner",
              createdAt: nowIso,
            });
            const depWork =
              ds.works.find((w) => w.id === depWorkId) ??
              createdChildren.find((c) => c.work.id === depWorkId)?.work;
            if (!depWork || !isTerminalStatus(depWork.status)) {
              blocked = true;
            }
          }
          const finalChild: WorkRecordDto = blocked
            ? { ...entry.work, status: "blocked" }
            : entry.work;
          ds.works.unshift(finalChild);
          if (finalChild.status === "ready") {
            unlockedWorks.push(enrichWorkRecord(finalChild, ds));
          }
        }
        updated = {
          ...updated,
          sizingTier: cur.sizingTier === "epic" ? "epic" : "milestone",
        };
      } else if (req.action === "resolve_conflict") {
        const resChoice = req.resolution ?? "keep_both";
        ds.edges = ds.edges.filter(
          (e) => !(e.kind === "contradicts" && (e.fromId === cur.id || e.toId === cur.id)),
        );
        if (resChoice === "compost_self") {
          updated = { ...updated, status: "composted" };
        } else {
          updated = { ...updated, status: "ready" };
        }
      } else if (req.action === "review_rating") {
        const reps =
          Number(cur.cadenceState.reviewCount ?? cur.cadenceState.reps ?? 0) + 1;
        const mult = req.rating === "again" ? 0.5 : req.rating === "hard" ? 1.2 : req.rating === "easy" ? 2.4 : 1.7;
        const stabilityDays = Number(
          Math.max(1, Number(cur.cadenceState.stabilityDays ?? 2) * mult).toFixed(1),
        );
        updated = {
          ...updated,
          status: req.rating === "again" ? "ready" : "done",
          cadenceState: {
            ...cur.cadenceState,
            reviewCount: reps,
            reps,
            stabilityDays,
            lastRating: req.rating ?? "good",
            lastReviewedAt: nowIso,
          },
        };
      } else if (req.action === "add_artifact" && req.artifact) {
        const artId = `art_mock_${++ds.nextId}` as WorkArtifactId;
        const rawContent = req.artifact.content ?? req.artifact.title;
        addedArtifact = {
          id: artId,
          workId: cur.id,
          runId: req.artifact.runId ?? null,
          kind: req.artifact.kind,
          title: req.artifact.title.trim(),
          contentHash: `mockhash_${ds.nextId}`,
          depAnchors: req.artifact.depAnchors ? [...req.artifact.depAnchors] : [],
          freshness: req.artifact.freshness ?? "fresh",
          l1Summary: req.artifact.l1Summary ?? req.artifact.title.trim(),
          l2Detail: req.artifact.l2Detail ?? {},
          ...(req.artifact.stage !== undefined
            ? { stage: req.artifact.stage }
            : { stage: cur.status }),
          ...(req.artifact.originRoleId !== undefined
            ? { originRoleId: req.artifact.originRoleId }
            : {}),
          ...(req.artifact.mimeType !== undefined
            ? { mimeType: req.artifact.mimeType }
            : {}),
          ...(req.artifact.encoding !== undefined
            ? { encoding: req.artifact.encoding }
            : {}),
          ...(req.artifact.sourceRef !== undefined
            ? { sourceRef: req.artifact.sourceRef }
            : {}),
          byteLength: new TextEncoder().encode(rawContent).byteLength,
          createdAt: nowIso,
        };
        ds.artifacts.unshift(addedArtifact);
        ds.artifactContents[artId] = rawContent;
      } else if (req.action === "inherit") {
        const srcId = req.sourceWorkId ?? req.targetWorkId;
        const srcArts = ds.artifacts.filter(
          (a) => a.workId === srcId && (a.kind === "lesson" || a.kind === "decision" || a.kind === "spec"),
        );
        for (const a of srcArts) {
          const clonedId = `art_mock_${++ds.nextId}` as WorkArtifactId;
          ds.artifacts.unshift({ ...a, id: clonedId, workId: cur.id, createdAt: nowIso });
          ds.artifactContents[clonedId] = ds.artifactContents[a.id] ?? a.l1Summary;
        }
      }

      ds.works[idx] = updated;
      if (isTerminalStatus(updated.status) && !isTerminalStatus(cur.status)) {
        unlockDownstreamIfReady(updated.id);
      }
      const eventSeq = ds.nextSeq++;
      ds.events.push({
        seq: eventSeq,
        id: `evt_mock_${eventSeq}`,
        ts: nowIso,
        workId: cur.id,
        runId: null,
        actor: "human",
        type: "signal.human_action",
        payload: {
          action: req.action,
          status: updated.status,
          reason: req.reason ?? req.note ?? "",
          ...(req.criterion ? { criterion: req.criterion } : {}),
        },
      });
      pushMockStreamEvent(ds, "work_upserted", {
        workId: updated.id,
        projectKey: updated.projectKey,
        work: updated,
      });
      syncNodeState(nodeId);
      const response: WorkActionResponse = {
        ok: true,
        action: req.action,
        work: enrichWorkRecord(updated, ds),
        card: buildCardForWork(updated, ds),
        unlockedWorks,
        eventSeq,
        ...(addedArtifact ? { artifact: addedArtifact } : {}),
        ...(deliveredToSessionId !== undefined ? { deliveredToSessionId } : {}),
      };
      return { ok: true, result: response };
    },

    async getWorkGraph(nodeId, opts) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false };
      const graph = buildGraphFromDataset(ds, {
        project: opts?.project ?? opts?.projectKey,
        includeTerminal: opts?.includeTerminal,
        direction: opts?.direction,
      });
      if (!state.workByNode) state.workByNode = {};
      state.workByNode[nodeId] = {
        ...(state.workByNode[nodeId] ?? { status: "ready" }),
        status: "ready",
        graph,
        updatedAtMs: Date.now(),
      };
      emit();
      return { ok: true, supported: true, graph };
    },

    async mutateWorkEdge(nodeId, req) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      if (req.op === "add") {
        const edge: WorkEdgeDto = {
          fromId: req.fromId,
          toId: req.toId,
          kind: req.kind,
          reason: req.reason ?? "",
          source: req.source ?? "human",
          createdAt: new Date().toISOString(),
        };
        ds.edges.push(edge);
        pushMockStreamEvent(ds, "edge_updated", {
          workId: req.toId,
          payload: { op: "add", fromId: req.fromId, toId: req.toId, kind: req.kind },
        });
        syncNodeState(nodeId);
        return { ok: true, result: { ok: true, op: "add", edge } };
      }
      ds.edges = ds.edges.filter(
        (e) => !(e.fromId === req.fromId && e.toId === req.toId && e.kind === req.kind),
      );
      pushMockStreamEvent(ds, "edge_updated", {
        workId: req.toId,
        payload: { op: "remove", fromId: req.fromId, toId: req.toId, kind: req.kind },
      });
      syncNodeState(nodeId);
      return { ok: true, result: { ok: true, op: "remove", removed: true } };
    },

    async readWorkArtifact(nodeId, query) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const id = query.artifactId ?? query.id;
      const art = ds.artifacts.find((a) => a.id === id);
      if (!art) return { ok: false, code: "ERR_NOT_FOUND", error: `Artifact not found: ${id}` };
      const layer = query.layer ?? "l3";
      const text = ds.artifactContents[art.id] ?? art.l1Summary;
      const encoding: "utf8" | "base64" =
        art.encoding === "base64" ? "base64" : "utf8";
      const mimeType =
        art.mimeType ??
        (encoding === "base64" ? "application/octet-stream" : "text/markdown");
      const totalBytes =
        typeof art.byteLength === "number" && art.byteLength >= 0
          ? art.byteLength
          : new TextEncoder().encode(text).byteLength;
      const offset =
        typeof query.offset === "number" &&
        Number.isFinite(query.offset) &&
        query.offset > 0
          ? Math.trunc(query.offset)
          : 0;
      const maxBytes =
        typeof query.maxBytes === "number" &&
        Number.isFinite(query.maxBytes) &&
        query.maxBytes > 0
          ? Math.trunc(query.maxBytes)
          : undefined;
      let slicedContent = text;
      let truncated = false;
      let nextOffset: number | undefined;
      if (layer === "l3" && encoding === "utf8" && (offset > 0 || maxBytes !== undefined)) {
        const enc = new TextEncoder().encode(text);
        const start = Math.min(offset, enc.byteLength);
        const end = maxBytes !== undefined ? Math.min(enc.byteLength, start + maxBytes) : enc.byteLength;
        slicedContent = new TextDecoder().decode(enc.slice(start, end));
        truncated = end < enc.byteLength;
        if (truncated) nextOffset = end;
      }
      const data: WorkArtifactReadResponse = {
        ok: true,
        layer,
        artifact: art,
        cas:
          layer === "l3"
            ? {
                content: slicedContent,
                truncated,
                totalBytes,
                contentHash: art.contentHash,
                encoding,
                mimeType,
                ...(offset > 0 ? { offset } : {}),
                ...(nextOffset !== undefined ? { nextOffset } : {}),
              }
            : null,
      };
      return { ok: true, data };
    },

    async listWorkEvents(nodeId, query) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false, events: [] };
      const events = ds.events.filter(
        (e) =>
          (!query?.workId || e.workId === query.workId) &&
          (!query?.runId || e.runId === query.runId),
      );
      return { ok: true, supported: true, events };
    },

    async askWork(nodeId, req: WorkAskRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const workId = (req.workId ?? req.id) as WorkId;
      const work = ds.works.find((w) => w.id === workId);
      if (!work) return { ok: false, code: "ERR_NOT_FOUND", error: `Work not found: ${workId}` };
      const nowIso = new Date().toISOString();
      const runId = `run_qa_${++ds.nextId}` as WorkRunId;
      const recallHits = buildRecallHits(ds, req.question, workId);
      const quoteNote = req.quoteContext?.excerpt
        ? `\n\n> 引用上下文（${req.quoteContext.label ?? req.quoteContext.sourceKind}）：${req.quoteContext.excerpt.slice(0, 140)}`
        : "";
      const answer = [
        `针对 **${work.title}** 的只读核查结论：${quoteNote}`,
        "",
        `1. 当前状态为 \`${work.status}\`（周期 \`${work.cadence}\`），共命中 **${recallHits.length}** 条本地记录与文档。`,
        `2. 问题「${req.question}」仅做查询，不会修改任何工作区文件或事项状态。`,
        "3. 如需沉淀结论，可一键点击下方 **记入笔记** 或 **派生为新 Work**。",
      ].join("\n");
      const run: WorkRunDto = {
        id: runId,
        workId,
        kind: "ask",
        executorId: "mock-qa-readonly",
        status: "completed",
        inputsDelivered: 1,
        inputsRead: 1,
        spawnsUsed: 0,
        contextWatermark: 0.14,
        summary: answer,
        startedAt: nowIso,
        endedAt: nowIso,
      };
      ds.runs.unshift(run);
      ds.qaAnswers[runId] = { answer, workId };
      const data: WorkAskResponse = {
        ok: true,
        dispatched: true,
        run,
        isolationReason: "clean_ask_isolation",
        inputEventSeq: ds.nextSeq++,
        recallHits,
        bootContext: buildBootContext(workId),
      };
      return { ok: true, data };
    },

    async pollWorkAsk(nodeId, runId) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const run = ds.runs.find((r) => r.id === runId);
      if (!run) return { ok: false, code: "ERR_NOT_FOUND", error: `Run not found: ${runId}` };
      const entry = ds.qaAnswers[runId];
      const data: WorkAskStatusResponse = {
        ok: true,
        run,
        answer: entry?.answer ?? run.summary,
        done: true,
        events: ds.events.filter((e) => e.runId === runId),
      };
      return { ok: true, data };
    },

    async promoteWorkAsk(nodeId, req: WorkAskPromoteRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const workId = (req.workId ?? req.id) as WorkId;
      const nowIso = new Date().toISOString();
      const mode = req.mode ?? "spawn_work";
      if (mode === "note") {
        const artId = `art_note_${++ds.nextId}` as WorkArtifactId;
        const artifact: WorkArtifactDto = {
          id: artId,
          workId,
          runId: req.runId ?? null,
          kind: "note",
          title: req.title,
          contentHash: `note_${ds.nextId}`,
          depAnchors: [],
          freshness: "fresh",
          l1Summary: (req.content ?? req.title).slice(0, 120),
          l2Detail: { promotedFromQa: true },
          createdAt: nowIso,
        };
        ds.artifacts.unshift(artifact);
        ds.artifactContents[artId] = req.content ?? req.title;
        syncNodeState(nodeId);
        const data: WorkAskPromoteResponse = {
          ok: true,
          mode: "note",
          artifact,
          eventSeq: ds.nextSeq++,
        };
        return { ok: true, data };
      }
      const newWorkId = `wrk_spawn_${++ds.nextId}` as WorkId;
      const newWork: WorkRecordDto = {
        id: newWorkId,
        title: req.title,
        summary: req.summary ?? (req.content ?? "").slice(0, 140),
        livingSpec: req.content ?? req.title,
        status: "shaping",
        cadence: req.cadence ?? "once",
        cadenceState: {},
        autonomy: "observe",
        prototypeMode: false,
        workspaceMountId: null,
        projectKey: req.projectKey ?? null,
        acceptance: [],
        anchors: [],
        traits: { promotedFromQa: true },
        priorityScore: 55,
        ttlAt: null,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const edge: WorkEdgeDto = {
        fromId: workId,
        toId: newWorkId,
        kind: "discovered_from",
        reason: "从就地只读 Q&A 派生的新 Work",
        createdAt: nowIso,
      };
      ds.works.unshift(newWork);
      ds.edges.push(edge);
      syncNodeState(nodeId);
      const data: WorkAskPromoteResponse = {
        ok: true,
        mode: "spawn_work",
        work: newWork,
        card: buildCardForWork(newWork, ds),
        edge,
        intakeOutcome: "created",
        eventSeq: ds.nextSeq++,
      };
      return { ok: true, data };
    },

    async runWorkHygiene(nodeId) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const staleIds = ds.works.filter((w) => w.traits.stale === true).map((w) => w.id);
      const report: WorkHygieneResponse = {
        ok: true,
        anchors: {
          autoResolvedWorkIds: [],
          staleWorkIds: staleIds,
          staleArtifactIds: [],
          checkedAnchorCount: 4,
        },
        composted: [],
        cadences: { reawakenedWorks: [] },
      };
      syncNodeState(nodeId);
      return { ok: true, report };
    },

    async mountWorkWorkspace(nodeId, req: WorkMountRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const workId = (req.workId ?? req.id) as WorkId;
      const idx = ds.works.findIndex((w) => w.id === workId);
      if (idx === -1) return { ok: false, code: "ERR_NOT_FOUND", error: `Work not found: ${workId}` };
      const cur = ds.works[idx]!;
      const nowIso = new Date().toISOString();
      const stripWorkspacesTrait = (
        traits: Readonly<Record<string, unknown>>,
      ): Readonly<Record<string, unknown>> => {
        if (!Object.prototype.hasOwnProperty.call(traits, "workspaces")) {
          return traits;
        }
        const next: Record<string, unknown> = { ...traits };
        delete next.workspaces;
        return next;
      };
      if (req.op === "unmount") {
        const activeWrite = ds.leases.find(
          (l) =>
            l.workId === workId &&
            l.status === "active" &&
            l.access === "read_write",
        );
        if (activeWrite) {
          return {
            ok: false,
            code: "ERR_CONFLICT",
            error: "存在活跃读写执行租约，请先暂停或完成执行后再取消目录关联",
          };
        }
        const updated: WorkRecordDto = {
          ...cur,
          workspaceMountId: null,
          projectKey: null,
          traits: stripWorkspacesTrait(cur.traits),
          revision: cur.revision + 1,
          updatedAt: nowIso,
        };
        ds.works[idx] = updated;
        syncNodeState(nodeId);
        pushMockStreamEvent(ds, "work_upserted", {
          workId: updated.id,
          projectKey: updated.projectKey,
          work: updated,
          payload: { op: "unmount", previousMountId: cur.workspaceMountId },
        });
        const result: WorkMountResponse = {
          ok: true,
          op: "unmount",
          work: updated,
          mount: null,
          previousMountId: cur.workspaceMountId,
        };
        return { ok: true, result };
      }
      const rootPath = req.rootPath?.trim() || "~/project/metis";
      const driver = req.driver ?? "folder";
      const existingMount = Object.values(ds.mounts).find(
        (m) => m.driver === driver && m.rootPath === rootPath,
      );
      const mountId =
        existingMount?.id ?? (`mnt_mock_${++ds.nextId}` as WorkMountId);
      const activeWrite = ds.leases.find(
        (l) =>
          l.workId === workId &&
          l.status === "active" &&
          l.access === "read_write",
      );
      if (activeWrite && activeWrite.mountId !== mountId) {
        return {
          ok: false,
          code: "ERR_CONFLICT",
          error: "存在活跃读写执行租约，无法中途切换工作目录",
        };
      }
      const mount: WorkMountDto = existingMount ?? {
        id: mountId,
        driver,
        rootPath,
        config: {},
        createdAt: nowIso,
      };
      ds.mounts[mountId] = mount;
      const derivedKey =
        driver === "null"
          ? cur.projectKey
          : typeof req.projectKey === "string" && req.projectKey.trim().length > 0
            ? req.projectKey.trim()
            : rootPath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() ?? null;
      const updated: WorkRecordDto = {
        ...cur,
        workspaceMountId: mountId,
        projectKey: derivedKey,
        traits: driver === "null" ? cur.traits : stripWorkspacesTrait(cur.traits),
        revision: cur.revision + 1,
        updatedAt: nowIso,
      };
      ds.works[idx] = updated;
      syncNodeState(nodeId);
      pushMockStreamEvent(ds, "work_upserted", {
        workId: updated.id,
        projectKey: updated.projectKey,
        work: updated,
        payload: { op: "mount", mountId, rootPath },
      });
      const result: WorkMountResponse = {
        ok: true,
        op: "mount",
        work: updated,
        mount,
        previousMountId: cur.workspaceMountId,
      };
      return { ok: true, result };
    },

    async recallWorks(nodeId, query) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false };
      const hits = buildRecallHits(ds, query.q, query.workId);
      return {
        ok: true,
        supported: true,
        data: {
          ok: true,
          query: query.q,
          onlyFresh: query.all !== true && query.onlyFresh !== false,
          hits,
        },
      };
    },

    async getWorkLens(nodeId, query) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false };
      const normalized: WorkLensQuery =
        typeof query === "string" ? { kind: query } : query;
      let data: WorkLensResponse;
      if (normalized.kind === "learning") {
        data = { ok: true, kind: "learning", view: buildMockLearningLens(ds) };
      } else if (normalized.kind === "life") {
        data = { ok: true, kind: "life", view: buildMockLifeLens(ds) };
      } else {
        data = {
          ok: true,
          kind: "evolution",
          view: buildMockEvolutionLens(ds, {
            windowDays: normalized.windowDays,
            minOccurrences: normalized.minOccurrences,
          }),
        };
      }
      return { ok: true, supported: true, data };
    },

    async recordWorkLifeCheckIn(nodeId, req: WorkLifeCheckInRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持 Metis Work OS",
        };
      }
      const workId = (req.workId ?? req.id) as WorkId | undefined;
      const idx = ds.works.findIndex((w) => w.id === workId);
      if (idx === -1) {
        return {
          ok: false,
          code: "ERR_NOT_FOUND",
          error: `Work not found: ${String(workId)}`,
        };
      }
      const cur = ds.works[idx]!;
      if (cur.cadence !== "recurring") {
        return {
          ok: false,
          code: "ERR_INVALID_INPUT",
          error: `recordLifeCheckIn requires cadence='recurring' (got '${cur.cadence}')`,
        };
      }
      if (cur.status === "superseded" || cur.status === "composted") {
        return {
          ok: false,
          code: "ERR_INVALID_INPUT",
          error: `Cannot check in to archived work ${cur.id}`,
        };
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const cs = cur.cadenceState;
      const intervalDays =
        typeof cs.intervalDays === "number" && Number.isFinite(cs.intervalDays)
          ? Math.max(1, Math.min(365, cs.intervalDays))
          : 1;
      const nextDueAt = new Date(nowMs + intervalDays * MS_PER_DAY).toISOString();
      const prevStreak =
        typeof cs.currentStreak === "number"
          ? Math.max(0, Math.trunc(cs.currentStreak))
          : typeof cs.streak === "number"
            ? Math.max(0, Math.trunc(cs.streak))
            : 0;
      const prevBest = Math.max(
        typeof cs.bestStreak === "number" ? Math.max(0, Math.trunc(cs.bestStreak)) : 0,
        prevStreak,
      );
      const prevSkipCount =
        typeof cs.skipCount === "number" && cs.skipCount > 0
          ? Math.trunc(cs.skipCount)
          : 0;
      const prevCheckIns = readMockCheckInTimestamps(cs);

      const isCompleted = req.outcome === "completed";
      const currentStreak = isCompleted ? prevStreak + 1 : 0;
      const bestStreak = isCompleted ? Math.max(prevBest, currentStreak) : prevBest;
      const skipCount = isCompleted ? prevSkipCount : prevSkipCount + 1;
      const nextCheckIns = isCompleted
        ? [...prevCheckIns, nowIso].slice(-30)
        : prevCheckIns;

      const updated: WorkRecordDto = {
        ...cur,
        status: "done",
        cadenceState: {
          ...cs,
          gentle: true,
          intervalDays,
          currentStreak,
          bestStreak,
          skipCount,
          checkIns: nextCheckIns,
          lastCheckInAt: nowIso,
          lastOutcome: req.outcome,
          nextDueAt,
          ...(isCompleted
            ? { lastCompletedAt: nowIso }
            : { lastSkippedAt: nowIso }),
          ...(req.note?.trim() ? { lastNote: req.note.trim() } : {}),
        },
        revision: cur.revision + 1,
        updatedAt: nowIso,
      };
      ds.works[idx] = updated;

      const eventSeq = ds.nextSeq++;
      const event: WorkEventDto = {
        seq: eventSeq,
        id: `evt_life_${eventSeq}`,
        ts: nowIso,
        workId: cur.id,
        runId: null,
        actor: req.actor?.trim() || "human",
        type: "life.checkin",
        payload: {
          outcome: req.outcome,
          currentStreak,
          bestStreak,
          skipCount,
          nextDueAt,
          note: req.note?.trim() ?? "",
        },
      };
      ds.events.push(event);
      syncNodeState(nodeId);

      const result: WorkLifeCheckInResponse = {
        ok: true,
        work: updated,
        card: buildCardForWork(updated, ds),
        outcome: req.outcome,
        currentStreak,
        bestStreak,
        nextGentleWindowAt: nextDueAt,
        event,
      };
      return { ok: true, result };
    },

    async evolveWork(nodeId, req?: WorkEvolveRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持 Metis Work OS",
        };
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const beforeView = buildMockEvolutionLens(ds, {
        windowDays: req?.windowDays,
        minOccurrences: req?.minOccurrences,
        nowMs,
      });

      if (req?.propose !== true) {
        const result: WorkEvolveResponse = {
          ok: true,
          proposed: false,
          generatedAt: beforeView.generatedAt,
          windowDays: beforeView.windowDays,
          minOccurrences: beforeView.minOccurrences,
          clusters: beforeView.clusters,
          createdWorks: [],
          skippedPatterns: [],
          view: beforeView,
        };
        return { ok: true, result };
      }

      const existingPatterns = new Set<string>();
      for (const w of ds.works) {
        if (w.status === "done" || w.status === "superseded" || w.status === "composted") {
          continue;
        }
        if (typeof w.traits.frictionPattern === "string" && w.traits.frictionPattern) {
          existingPatterns.add(w.traits.frictionPattern);
        }
      }

      const createdWorks: WorkRecordDto[] = [];
      const skippedPatterns: string[] = [];
      const actor = req.actor?.trim() || "lens:evolution";

      for (const cluster of beforeView.clusters) {
        if (existingPatterns.has(cluster.patternKey)) {
          skippedPatterns.push(cluster.patternKey);
          continue;
        }
        const id = `wrk_meta_${++ds.nextId}` as WorkId;
        const metaWork: WorkRecordDto = {
          id,
          title: cluster.suggestedProposal.title,
          summary: cluster.suggestedProposal.rationale,
          livingSpec: cluster.suggestedProposal.livingSpec,
          status: "shaping",
          cadence: "once",
          cadenceState: {},
          autonomy: "observe",
          prototypeMode: false,
          workspaceMountId: null,
          projectKey: cluster.projectKey ?? "metis-system",
          acceptance: [...cluster.suggestedProposal.acceptance],
          anchors: [],
          traits: {
            domain: "evolution",
            lens: "evolution",
            metaWork: true,
            frictionPattern: cluster.patternKey,
            frictionKind: cluster.kind,
            occurrenceCount: cluster.count,
            evidenceEventSeqs: [...cluster.evidenceEventSeqs],
          },
          priorityScore: 68,
          ttlAt: null,
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        ds.works.unshift(metaWork);
        const seq = ds.nextSeq++;
        ds.events.push({
          seq,
          id: `evt_evolve_${seq}`,
          ts: nowIso,
          workId: id,
          runId: null,
          actor,
          type: "evolution.meta_work_proposed",
          payload: {
            patternKey: cluster.patternKey,
            kind: cluster.kind,
            count: cluster.count,
            evidenceEventSeqs: cluster.evidenceEventSeqs,
          },
        });
        existingPatterns.add(cluster.patternKey);
        createdWorks.push(metaWork);
      }

      if (createdWorks.length > 0) {
        syncNodeState(nodeId);
      }
      const afterView = buildMockEvolutionLens(ds, {
        windowDays: beforeView.windowDays,
        minOccurrences: beforeView.minOccurrences,
        nowMs,
      });

      const result: WorkEvolveResponse = {
        ok: true,
        proposed: true,
        generatedAt: nowIso,
        windowDays: beforeView.windowDays,
        minOccurrences: beforeView.minOccurrences,
        clusters: beforeView.clusters,
        createdWorks,
        skippedPatterns,
        view: afterView,
      };
      return { ok: true, result };
    },

    async loadWorkBridge(nodeId, opts) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        const host = state.hosts.find((h) => h.id === nodeId);
        if (host?.status === "offline") {
          return { ok: false, code: "NOT_CONNECTED", error: "当前节点离线" };
        }
        return { ok: true, supported: false };
      }
      const bridge = buildBridgeFromDataset(ds, opts);
      if (!state.workByNode) state.workByNode = {};
      state.workByNode[nodeId] = {
        ...(state.workByNode[nodeId] ?? buildHostStateFromDataset(ds)),
        status: "ready",
        bridge,
        updatedAtMs: Date.now(),
      };
      emit();
      return { ok: true, supported: true, bridge };
    },

    async bindSessionToWork(nodeId, req: WorkSessionBindRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持对话关联事项",
        };
      }
      const sid = req.sessionId.trim();
      if (!sid) {
        return { ok: false, code: "ERR_INVALID_INPUT", error: "缺少对话 ID" };
      }
      if (req.action === "bind") {
        const workId = req.workId;
        if (!workId || !ds.works.some((w) => w.id === workId)) {
          return {
            ok: false,
            code: "ERR_NOT_FOUND",
            error: `未找到目标事项: ${String(workId ?? "")}`,
          };
        }
        ds.sessionBindings[sid] = workId;
        syncNodeState(nodeId);
        const result: WorkSessionBindResponse = {
          ok: true,
          action: "bind",
          sessionId: sid,
          workId,
          bound: true,
          sessionBindings: { ...ds.sessionBindings },
        };
        return { ok: true, result };
      }
      delete ds.sessionBindings[sid];
      syncNodeState(nodeId);
      const result: WorkSessionBindResponse = {
        ok: true,
        action: "unbind",
        sessionId: sid,
        workId: null,
        bound: false,
        sessionBindings: { ...ds.sessionBindings },
      };
      return { ok: true, result };
    },

    async getWorkCoordinator(nodeId, query?: WorkCoordinatorQuery) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false };
      const scopeKey = query?.scopeKey?.trim();
      const data: WorkCoordinatorResponse = {
        ok: true,
        ...(scopeKey
          ? {
              scopeKey,
              sessionId: ds.coordinatorSessions[scopeKey] ?? null,
            }
          : {}),
        coordinatorSessions: { ...ds.coordinatorSessions },
      };
      return { ok: true, supported: true, data };
    },

    async setWorkCoordinator(nodeId, req: WorkCoordinatorRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持协调对话",
        };
      }
      const scopeKey = req.scopeKey.trim();
      const sessionId = req.sessionId.trim();
      if (!scopeKey || !sessionId) {
        return {
          ok: false,
          code: "ERR_INVALID_INPUT",
          error: "缺少协调范围或对话 ID",
        };
      }
      const previousSessionId = ds.coordinatorSessions[scopeKey] ?? null;
      ds.coordinatorSessions[scopeKey] = sessionId;
      syncNodeState(nodeId);
      const data: WorkCoordinatorResponse = {
        ok: true,
        scopeKey,
        sessionId,
        previousSessionId,
        rotated: req.rotate === true && previousSessionId !== null && previousSessionId !== sessionId,
        coordinatorSessions: { ...ds.coordinatorSessions },
      };
      return { ok: true, data };
    },

    async listWorkPacks(nodeId) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false };
      const data: WorkPacksResponse = {
        ok: true,
        installedPacks: ds.installedPacks.map((p) => ({ ...p })),
      };
      return { ok: true, supported: true, data };
    },

    async mutateWorkPack(nodeId, req: WorkPacksMutateRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持能力包管理",
        };
      }
      const packId: CapabilityPackId = req.packId;
      const nowIso = new Date().toISOString();
      let found = false;
      ds.installedPacks = ds.installedPacks.map((pack) => {
        if (pack.id !== packId) return pack;
        found = true;
        return {
          ...pack,
          installed: req.action === "install",
          updatedAt: nowIso,
        };
      });
      if (!found) {
        return {
          ok: false,
          code: "ERR_NOT_FOUND",
          error: `未知能力包: ${packId}`,
        };
      }
      syncNodeState(nodeId);
      const data: WorkPacksResponse = {
        ok: true,
        action: req.action,
        packId,
        installedPacks: ds.installedPacks.map((p) => ({ ...p })),
      };
      return { ok: true, data };
    },

    async getWorkStream(nodeId, query) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false };
      const afterSeq =
        typeof query?.afterSeq === "number" && Number.isFinite(query.afterSeq)
          ? Math.max(0, Math.trunc(query.afterSeq))
          : 0;
      const projectFilter = query?.projectKey?.trim() || undefined;
      const events = ds.streamEvents
        .filter((e) => e.streamSeq > afterSeq)
        .filter((e) => !projectFilter || !e.projectKey || e.projectKey === projectFilter);
      const limit =
        typeof query?.limit === "number" && query.limit > 0
          ? Math.trunc(query.limit)
          : events.length;
      const sliced = events.slice(0, limit);
      const latestStreamSeq = Math.max(afterSeq, ds.nextStreamSeq - 1);
      return {
        ok: true,
        supported: true,
        data: {
          ok: true,
          events: sliced,
          latestStreamSeq,
        },
      };
    },

    async dispatchWork(nodeId, req) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持派发后台任务",
        };
      }
      if (req.planFirst === true && req.roleId === "explorer") {
        return {
          ok: false,
          code: "ERR_INVALID_INPUT",
          error: "planFirst 与 explorer 语义冲突，只读调研请直接派发 explorer",
        };
      }
      const effectiveRoleId: "orchestrator" | "planner" | "explorer" =
        req.planFirst === true &&
        (req.roleId === undefined ||
          req.roleId === "planner" ||
          req.roleId === "orchestrator")
          ? "planner"
          : (req.roleId ?? "planner");

      const nowIso = new Date().toISOString();
      const existingIdx = req.workId
        ? ds.works.findIndex((w) => w.id === req.workId)
        : -1;
      const existingWork = existingIdx >= 0 ? ds.works[existingIdx]! : null;

      // Resolve logical mount without overwriting an existing work's workspaceMountId!
      const findOrCreateMount = (rootPath: string): WorkMountDto => {
        const normalized = rootPath.trim();
        const existing = Object.values(ds.mounts).find(
          (m) => m.rootPath === normalized,
        );
        if (existing) return existing;
        const mountId = `mnt_dispatch_${++ds.nextId}` as WorkMountId;
        const driver = normalized.includes("docs") ? "folder" : "git";
        const created: WorkMountDto = {
          id: mountId,
          driver,
          rootPath: normalized,
          config: driver === "git" ? { branch: "main" } : {},
          createdAt: nowIso,
        };
        ds.mounts[mountId] = created;
        return created;
      };

      const existingMount =
        existingWork?.workspaceMountId && ds.mounts[existingWork.workspaceMountId]
          ? ds.mounts[existingWork.workspaceMountId]!
          : null;
      const resolvedRawCwd = req.cwd?.trim() || existingMount?.rootPath || "";
      if (!resolvedRawCwd) {
        return {
          ok: false,
          code: "ERR_INVALID_INPUT",
          error: "缺少目标工作区目录 (cwd)",
        };
      }
      const mount: WorkMountDto = existingMount ?? findOrCreateMount(resolvedRawCwd);

      const workId = existingWork
        ? existingWork.id
        : (`wrk_dispatch_${ds.nextId++}` as WorkId);
      const runId = `run_dispatch_${ds.nextId++}` as WorkRunId;
      const sessionId = `ses-dispatch-${ds.nextId++}`;
      const nextStatus: WorkStatus = existingWork
        ? effectiveRoleId === "explorer"
          ? existingWork.status
          : effectiveRoleId === "planner"
            ? existingWork.status === "shaping" || req.planFirst === true
              ? "shaping"
              : existingWork.status
            : "active"
        : effectiveRoleId === "planner"
          ? "shaping"
          : "active";

      const nextTraits: Record<string, unknown> = existingWork
        ? { ...existingWork.traits }
        : effectiveRoleId === "explorer"
          ? { researchOnly: true }
          : {};
      if (existingWork && effectiveRoleId === "orchestrator") {
        nextTraits.discussing = false;
        nextTraits.lastStageReady = null;
      }
      const effectiveDispatchedProjectKey = existingWork
        ? (typeof req.projectKey === "string" && req.projectKey.trim().length > 0
            ? req.projectKey.trim()
            : null) ??
          (existingWork.projectKey?.trim() ? existingWork.projectKey.trim() : null) ??
          (mount.rootPath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() ?? null)
        : (typeof req.projectKey === "string" && req.projectKey.trim().length > 0
            ? req.projectKey.trim()
            : null);
      if (
        existingWork &&
        effectiveDispatchedProjectKey &&
        effectiveDispatchedProjectKey !== existingWork.projectKey &&
        Object.prototype.hasOwnProperty.call(nextTraits, "workspaces")
      ) {
        delete nextTraits.workspaces;
      }

      const work: WorkRecordDto = existingWork
        ? {
            ...existingWork,
            status: nextStatus,
            workspaceMountId: existingWork.workspaceMountId ?? mount.id,
            projectKey: effectiveDispatchedProjectKey,
            traits: nextTraits,
            ...(effectiveRoleId === "orchestrator" ? { stageReady: null } : {}),
            revision: existingWork.revision + 1,
            updatedAt: nowIso,
          }
        : {
            id: workId,
            title: req.title.trim(),
            summary: req.summary?.trim() ?? req.prompt?.trim() ?? req.title.trim(),
            livingSpec: req.livingSpec ?? "",
            status: nextStatus,
            cadence: "once",
            cadenceState: {},
            autonomy: "observe",
            prototypeMode: false,
            workspaceMountId: mount.id,
            projectKey: req.projectKey ?? null,
            acceptance: req.acceptance ? [...req.acceptance] : [],
            anchors: [],
            traits: nextTraits,
            sizingTier: "atomic",
            priorityScore: 50,
            ttlAt: null,
            revision: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

      const isReadOnlyRole =
        effectiveRoleId === "explorer" || effectiveRoleId === "planner";
      const isolationMode = isReadOnlyRole
        ? "in_place"
        : (req.isolation ??
          (req.createWorktree === true
            ? "isolated"
            : req.createWorktree === false
              ? "in_place"
              : "auto"));
      const caps = buildWorkspaceCapabilities(mount);
      const wantsIsolated =
        !isReadOnlyRole &&
        caps.supportsIsolatedCheckout &&
        (isolationMode === "isolated" || isolationMode === "auto");
      const isolationKind: WorkIsolationKind = wantsIsolated
        ? caps.isolationKind
        : "none";
      const checkoutPath = wantsIsolated
        ? `${mount.rootPath.replace(/\/+$/, "")}/.worktrees/${workId}`
        : mount.rootPath;
      const refName = wantsIsolated
        ? req.worktreeBranch?.trim() || `work/${workId}`
        : null;
      const baseRef =
        req.baseBranch?.trim() || (caps.supportsBranchRef ? "main" : null);

      const lease: WorkExecutionLeaseDto = {
        id: `lse_dispatch_${++ds.nextId}` as WorkLeaseId,
        mountId: mount.id,
        workId,
        runId,
        checkoutPath,
        isolationKind,
        access: isReadOnlyRole ? "read_only" : "read_write",
        status: "active",
        baseRef,
        refName,
        metadata: {
          driver: mount.driver,
          roleId: effectiveRoleId,
          isolationRequested: isolationMode,
          ...(req.planFirst === true ? { planFirst: true } : {}),
          ...(req.handoffFromSessionId
            ? { handoffFromSessionId: req.handoffFromSessionId }
            : {}),
          ...(req.handoffSummary ? { handoffSummary: req.handoffSummary } : {}),
        },
        createdAt: nowIso,
        releasedAt: null,
      };

      const run: WorkRunDto = {
        id: runId,
        workId,
        kind: effectiveRoleId === "explorer" ? "ask" : "execute",
        executorId: sessionId,
        status: "running",
        inputsDelivered: 1,
        inputsRead: 0,
        spawnsUsed: 0,
        contextWatermark: 0,
        summary: req.handoffSummary?.trim() || req.title.trim(),
        leaseId: lease.id,
        stopReason: null,
        stage: work.status,
        startedAt: nowIso,
        endedAt: null,
      };

      if (existingIdx >= 0) {
        ds.works[existingIdx] = work;
      } else {
        ds.works.unshift(work);
      }
      ds.leases.unshift(lease);
      ds.runs.unshift(run);
      ds.sessionBindings[sessionId] = workId;
      pushMockStreamEvent(ds, "run_updated", {
        workId,
        runId,
        sessionId,
        projectKey: work.projectKey,
        work,
      });
      syncNodeState(nodeId);
      const enriched = enrichWorkRecord(work, ds);
      return {
        ok: true,
        data: {
          ok: true,
          work: enriched,
          run,
          sessionId,
          cwd: checkoutPath,
          card: buildCardForWork(work, ds),
          mount,
          lease,
          worktreeCreated: wantsIsolated && isolationKind === "git_worktree",
          ...(req.clientRequestId ? { clientRequestId: req.clientRequestId } : {}),
        },
      };
    },

    async getWorkAutopilot(nodeId) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false };
      const activeAutoRuns = ds.runs.filter(
        (r) => r.status === "running" || r.status === "queued",
      ).length;
      const autopilot: WorkAutopilotStatusDto = {
        ...ds.autopilot,
        activeAutoRuns,
      };
      return {
        ok: true,
        supported: true,
        data: { ok: true, autopilot },
      };
    },

    async updateWorkAutopilot(nodeId, req) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持自驱调度控制",
        };
      }
      const nowIso = new Date().toISOString();
      const activeAutoRuns = ds.runs.filter(
        (r) => r.status === "running" || r.status === "queued",
      ).length;
      ds.autopilot = {
        ...ds.autopilot,
        paused: req.paused,
        pausedReason: req.paused ? (req.reason?.trim() || null) : null,
        pausedAt: req.paused ? nowIso : null,
        activeAutoRuns,
      };
      syncNodeState(nodeId);
      return {
        ok: true,
        data: { ok: true, autopilot: { ...ds.autopilot } },
      };
    },

    async triageWork(nodeId, req) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持事项分拣",
        };
      }
      const targetId = req.workId ?? req.id;
      const idx = ds.works.findIndex((w) => w.id === targetId);
      if (idx < 0) {
        return { ok: false, code: "ERR_NOT_FOUND", error: "未找到对应事项" };
      }
      const prev = ds.works[idx]!;
      const nowIso = new Date().toISOString();
      const prevTriage =
        prev.traits.intakeTriage && typeof prev.traits.intakeTriage === "object"
          ? (prev.traits.intakeTriage as { candidateWorkId?: WorkId })
          : undefined;
      const nextTraits: Record<string, unknown> = { ...prev.traits };
      delete nextTraits.intakeTriage;

      let updated: WorkRecordDto = {
        ...prev,
        traits: nextTraits,
        revision: prev.revision + 1,
        updatedAt: nowIso,
      };
      let peerWork: WorkRecordDto | undefined;
      let createdEdge: WorkEdgeDto | undefined;

      if (req.action === "assign_project" && req.projectKey !== undefined) {
        updated = { ...updated, projectKey: req.projectKey };
      } else if (req.action === "promote_ready") {
        updated = { ...updated, status: "ready" };
      } else if (req.action === "accept_merge") {
        const peerId = req.targetWorkId ?? prevTriage?.candidateWorkId;
        updated = { ...updated, status: "superseded" };
        if (peerId && peerId !== prev.id) {
          const peerIdx = ds.works.findIndex((w) => w.id === peerId);
          if (peerIdx >= 0) {
            const existingPeer = ds.works[peerIdx]!;
            const mergeNote = req.note?.trim() || prev.summary || prev.title;
            peerWork = {
              ...existingPeer,
              livingSpec: existingPeer.livingSpec
                ? `${existingPeer.livingSpec}\n\n- 合并来源：${mergeNote}`
                : mergeNote,
              revision: existingPeer.revision + 1,
              updatedAt: nowIso,
            };
            ds.works[peerIdx] = peerWork;
            createdEdge = {
              fromId: peerId,
              toId: prev.id,
              kind: "supersedes",
              reason: req.note?.trim() || "入库分拣合并",
              source: "intake",
              createdAt: nowIso,
            };
            if (
              !ds.edges.some(
                (e) =>
                  e.fromId === createdEdge!.fromId &&
                  e.toId === createdEdge!.toId &&
                  e.kind === createdEdge!.kind,
              )
            ) {
              ds.edges.push(createdEdge);
            }
          }
        }
      } else if (req.action === "accept_conflict") {
        const peerId = req.targetWorkId ?? prevTriage?.candidateWorkId;
        if (peerId && peerId !== prev.id) {
          peerWork = ds.works.find((w) => w.id === peerId);
          createdEdge = {
            fromId: prev.id,
            toId: peerId,
            kind: "contradicts",
            reason: req.note?.trim() || "检测到互斥方案分歧",
            source: "intake",
            createdAt: nowIso,
          };
          if (
            !ds.edges.some(
              (e) =>
                e.fromId === createdEdge!.fromId &&
                e.toId === createdEdge!.toId &&
                e.kind === createdEdge!.kind,
            )
          ) {
            ds.edges.push(createdEdge);
          }
        }
      }

      ds.works[idx] = updated;
      pushMockStreamEvent(ds, "work_upserted", {
        workId: updated.id,
        projectKey: updated.projectKey,
        work: updated,
      });
      syncNodeState(nodeId);
      return {
        ok: true,
        data: {
          ok: true,
          action: req.action,
          work: enrichWorkRecord(updated, ds),
          ...(peerWork ? { targetWork: enrichWorkRecord(peerWork, ds) } : {}),
          ...(createdEdge ? { edge: createdEdge } : {}),
          triage: null,
        },
      };
    },

    async listSidecarThreads(nodeId, query) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false };
      const all = sidecarThreadsByNode.get(nodeId) ?? [];
      const filtered = query?.includePromoted === false
        ? all.filter((entry) => entry.thread.promotedWorkId === null)
        : all;
      const limit = query?.limit ?? filtered.length;
      return {
        ok: true,
        supported: true,
        data: {
          ok: true,
          threads: filtered.slice(0, limit).map((e) => ({ ...e.thread })),
          total: filtered.length,
        },
      };
    },

    async getSidecarThread(nodeId, query) {
      const id = typeof query === "string" ? query : (query.id ?? query.threadId ?? "");
      const list = sidecarThreadsByNode.get(nodeId) ?? [];
      const found = list.find((e) => e.thread.id === id);
      if (!found) {
        return { ok: false, code: "ERR_NOT_FOUND", error: "未找到对应便签问答" };
      }
      return {
        ok: true,
        data: {
          ok: true,
          thread: { ...found.thread },
          messages: found.messages.map((m) => ({ ...m })),
        },
      };
    },

    async deleteSidecarThread(nodeId, query) {
      const id = typeof query === "string" ? query : (query.id ?? query.threadId ?? "");
      const list = sidecarThreadsByNode.get(nodeId) ?? [];
      const next = list.filter((e) => e.thread.id !== id);
      const deleted = next.length !== list.length;
      sidecarThreadsByNode.set(nodeId, next);
      return {
        ok: true,
        data: { ok: true, threadId: id, deleted },
      };
    },

    async askSidecar(nodeId, req) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持便签问答",
        };
      }
      const list = sidecarThreadsByNode.get(nodeId) ?? [];
      const nowIso = new Date().toISOString();
      let entry = req.threadId
        ? list.find((e) => e.thread.id === req.threadId)
        : undefined;
      if (!entry) {
        const threadId = `sc_${sidecarSeq++}`;
        entry = {
          thread: {
            id: threadId,
            title: req.title?.trim() || req.question.trim().slice(0, 48),
            modelLabel: "mock-fast-ask",
            viewport: req.viewportHint ?? null,
            promotedWorkId: null,
            messageCount: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          messages: [],
        };
        list.unshift(entry);
        sidecarThreadsByNode.set(nodeId, list);
      }
      const userMessage: SidecarMessageDto = {
        seq: entry.messages.length + 1,
        id: `scm_${sidecarSeq++}`,
        threadId: entry.thread.id,
        role: "user",
        contentMd: req.question,
        meta:
          req.attachments && req.attachments.length > 0
            ? { attachments: req.attachments }
            : {},
        createdAt: nowIso,
      };
      const assistantMessageId = `scm_${sidecarSeq++}`;
      const assistantMessage: SidecarMessageDto = {
        seq: entry.messages.length + 2,
        id: assistantMessageId,
        threadId: entry.thread.id,
        role: "assistant",
        contentMd: `已收到问题：${req.question}`,
        meta: {},
        createdAt: nowIso,
      };
      entry.messages.push(userMessage, assistantMessage);
      entry.thread = {
        ...entry.thread,
        messageCount: entry.messages.length,
        updatedAt: nowIso,
      };
      return {
        ok: true,
        data: {
          ok: true,
          thread: { ...entry.thread },
          userMessage,
          turnId: `sct_${sidecarSeq++}`,
          assistantMessageId,
          accepted: true,
        },
      };
    },

    async cancelSidecar(_nodeId, req) {
      return {
        ok: true,
        data: {
          ok: true,
          threadId: req.threadId,
          ...(req.turnId ? { turnId: req.turnId } : {}),
          cancelled: true,
        },
      };
    },

    async getSidecarEvents(nodeId, query) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: true, supported: false };
      return {
        ok: true,
        supported: true,
        data: {
          ok: true,
          events: [],
          latestSeq: query?.afterSeq ?? 0,
        },
      };
    },

    async promoteSidecar(nodeId, req) {
      const ds = ensureDataset(nodeId);
      if (!ds) {
        return {
          ok: false,
          code: "WORK_UNSUPPORTED",
          error: "当前节点暂不支持将便签转为事项",
        };
      }
      const list = sidecarThreadsByNode.get(nodeId) ?? [];
      const entry = list.find((e) => e.thread.id === req.threadId);
      if (!entry) {
        return { ok: false, code: "ERR_NOT_FOUND", error: "未找到对应便签问答" };
      }
      const nowIso = new Date().toISOString();
      const workId = `wrk_sidecar_${ds.nextId++}` as WorkId;
      const work: WorkRecordDto = {
        id: workId,
        title: req.title?.trim() || entry.thread.title,
        summary: req.summary?.trim() || entry.thread.title,
        livingSpec: req.livingSpec ?? "",
        status: "shaping",
        cadence: "once",
        cadenceState: {},
        autonomy: "observe",
        prototypeMode: false,
        workspaceMountId: null,
        projectKey: req.projectKey ?? null,
        acceptance: req.acceptance ? [...req.acceptance] : [],
        anchors: [],
        traits: {},
        priorityScore: 50,
        ttlAt: null,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const artifactId = `art_sidecar_${ds.nextId++}` as WorkArtifactId;
      const artifact: WorkArtifactDto = {
        id: artifactId,
        workId,
        runId: null,
        kind: "note",
        title: `${work.title} — 便签问答记录`,
        contentHash: `mock-${artifactId}`,
        depAnchors: [],
        freshness: "fresh",
        l1Summary: work.summary,
        l2Detail: {},
        createdAt: nowIso,
      };
      ds.works.unshift(work);
      ds.artifacts.unshift(artifact);
      entry.thread = {
        ...entry.thread,
        promotedWorkId: workId,
        updatedAt: nowIso,
      };
      syncNodeState(nodeId);
      return {
        ok: true,
        data: {
          ok: true,
          thread: { ...entry.thread },
          work,
          artifact,
        },
      };
    },
  };
}
