import type {
  DesktopSnapshot,
  FixtureName,
  RendererBridge,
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
  WorkCompiledBootContextDto,
  WorkCreateRequest,
  WorkCreateResponse,
  WorkDetailResponse,
  WorkDigestResponse,
  WorkEdgeDto,
  WorkEventDto,
  WorkGlassBoxCardDto,
  WorkGraphResponse,
  WorkHeritageBundleDto,
  WorkHostSnapshotState,
  WorkHygieneResponse,
  WorkId,
  WorkListQuery,
  WorkMemoryHitDto,
  WorkMountDto,
  WorkMountId,
  WorkMountRequest,
  WorkMountResponse,
  WorkReadyFrontierEntryDto,
  WorkRecordDto,
  WorkRunDto,
  WorkRunId,
  WorkStatus,
} from "./types";

interface MockWorkDataset {
  works: WorkRecordDto[];
  edges: WorkEdgeDto[];
  artifacts: WorkArtifactDto[];
  artifactContents: Record<string, string>;
  runs: WorkRunDto[];
  events: WorkEventDto[];
  mounts: Record<string, WorkMountDto>;
  qaAnswers: Record<string, { answer: string; workId: WorkId }>;
  nextSeq: number;
  nextId: number;
}

const EMPTY_COUNTS: Record<WorkStatus, number> = {
  shaping: 0,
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
      "已复核 L2 依据与冲突对端方案的兼容性权衡",
    ];
    return {
      cardId: `crd_${work.id}`,
      workId: work.id,
      kind: "conflict",
      attentionLevel: "L3",
      createdAt: work.updatedAt,
      l1: {
        badge: "L3 矛盾冻结",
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
      },
      l3: {
        artifactRefs: workArtifacts.map((a) => ({
          artifactId: a.id,
          kind: a.kind,
          contentHash: a.contentHash,
          uri: `metis-cas://${a.contentHash}`,
        })),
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
          "本次改动严格遵守 **单层原生工作台** 约束：\n\n1. `node-rpc-dispatch.ts` 严格区分 HTTP 404 路由缺失（降级为 `{ supported: false }`）与业务 `ERR_NOT_FOUND`；\n2. 渲染端消费 OKLCH `--metis-*` 令牌，0 硬编码色值；\n3. L1 → L2 本地 0ms 展开，零额外等待。",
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
            summary: "落地玻璃箱三层渐进披露、Mermaid 跨项目图谱与只读追问抽屉",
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
      },
      l3: {
        artifactRefs: workArtifacts.map((a) => ({
          artifactId: a.id,
          kind: a.kind,
          contentHash: a.contentHash,
          uri: `metis-cas://${a.contentHash}`,
        })),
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
        work.cadence === "decaying"
          ? "记忆复习"
          : work.cadence === "recurring"
            ? "周期节律"
            : work.status === "composted"
              ? "已堆肥 · 可继承遗产"
              : work.status === "shaping"
                ? "塑形中"
                : work.status === "ready"
                  ? "就绪前沿"
                  : work.status,
      title: work.title,
      deltaLine: work.summary || "点击展开 L2 活体规格、验收标准与产物",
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
      rationale: work.livingSpec || work.summary || "尚无详细规格说明。",
      rejectedOptions: [],
      semanticDiffChunks: [],
      testProofs: [],
      seamfulBlindspots:
        work.traits.stale === true
          ? ["检测到上游现实锚点发生变更，建议先执行保鲜巡检或复核规格"]
          : [],
    },
    l3: {
      artifactRefs: workArtifacts.map((a) => ({
        artifactId: a.id,
        kind: a.kind,
        contentHash: a.contentHash,
        uri: `metis-cas://${a.contentHash}`,
      })),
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
      work: w,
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
    works,
    edges,
    readyFrontier: digest.topReady,
    mermaid: buildMockMermaid(works, edges, opts?.direction ?? "LR"),
    counts: digest.counts,
  };
}

function createRichMockDataset(): MockWorkDataset {
  const mounts: Record<string, WorkMountDto> = {
    mnt_metis_repo: {
      id: "mnt_metis_repo",
      driver: "git",
      rootPath: "~/project/metis",
      config: { branch: "feat/desktop-native-v2" },
      createdAt: "2026-12-18T09:00:00.000Z",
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
      title: "Work OS Desktop 玻璃箱视图与老节点 404 降级契约",
      summary: "L1/L2/L3 渐进披露、Mermaid 跨项目 DAG、就地只读 Q&A 与老节点无声降级",
      livingSpec:
        "### 核心验收\n\n- **L1 扫视（<2s）**：四项状态计数、审阅背压指示器与一行极速随口记入。\n- **L2 0ms 本地展开**：点击卡片直接展示活体规格、已拒绝方案、测试回执与盲区提示，无需等待模型响应。\n- **L3 原始真相穿透**：抽屉内直读 CAS 制品、不可变 Event Log，并在已挂载仓库时条件复用 `DiffView`。",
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
      summary: "FSRS 间隔复习队列 · 距离上次复习 4.2 天，掌握度衰减至临界阈值",
      livingSpec:
        "#### 复习要点\n\n1. 为什么跨 `.await` 持有的局部引用会让编译器生成的 `Future` 状态机成为自引用结构？\n2. `PhantomPinned` 如何取消自动实现的 `Unpin`？\n3. `Box::pin` 与栈上 `pin!` 宏在零堆分配上的权衡。",
      status: "ready",
      cadence: "decaying",
      cadenceState: {
        stabilityDays: 4.2,
        difficulty: 5.8,
        reps: 3,
        lapses: 1,
        nextReviewAt: "2026-12-21T12:00:00.000Z",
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
      createdAt: "2026-12-10T14:00:00.000Z",
      updatedAt: "2026-12-21T08:00:00.000Z",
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
      livingSpec: "核对本周所有已堆肥原型的教训沉淀，确认关键文档与密钥备份均已完成。",
      status: "active",
      cadence: "recurring",
      cadenceState: { cron: "0 20 * * 0", streak: 6, lastCompletedAt: "2026-12-14T12:00:00.000Z" },
      autonomy: "off",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "life",
      acceptance: ["完成一次 sqlite integrity_check", "清理超过 30 天无活动草稿"],
      anchors: [],
      traits: { domain: "life", lens: "life" },
      priorityScore: 55,
      ttlAt: null,
      revision: 6,
      createdAt: "2026-11-01T12:00:00.000Z",
      updatedAt: "2026-12-21T09:00:00.000Z",
    },
    {
      id: "wrk_shape_zero",
      title: "探索移动端单手 Work 决策收件箱手势交互",
      summary: "零工作区早期构想：右滑批准低风险任务、长按穿透 L2 盲区说明",
      livingSpec: "纯想法塑形阶段，暂不绑定任何 Git 仓库。先梳理高危不可逆卡片如何防止误滑批准。",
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
      summary: "原型已堆肥终止，核心键位模型与单层 DOM 教训已沉淀为可继承遗产",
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
      traits: { domain: "engineering", compostReason: "中文 IME 与排版维护成本超出预期，保留键盘架构遗产" },
      priorityScore: 20,
      ttlAt: null,
      revision: 4,
      createdAt: "2026-11-15T10:00:00.000Z",
      updatedAt: "2026-12-05T18:00:00.000Z",
    },
  ];

  const edges: WorkEdgeDto[] = [
    {
      fromId: "wrk_conflict_auth",
      toId: "wrk_peer_cookie",
      kind: "contradicts",
      reason: "短生命周期滚动 Token 与长连接进程级 LaunchToken 互斥",
      createdAt: "2026-12-21T10:30:00.000Z",
    },
    {
      fromId: "wrk_review_ipc",
      toId: "wrk_mobile_sync",
      kind: "blocks",
      reason: "移动端复用统一 Work HTTP/Client 协议契约",
      createdAt: "2026-12-20T15:35:00.000Z",
    },
    {
      fromId: "wrk_gpui_composted",
      toId: "wrk_review_ipc",
      kind: "discovered_from",
      reason: "继承 GPUI 原型沉淀的 6 焦点区、IME 安全 Esc 与单层壳设计教训",
      createdAt: "2026-12-06T09:00:00.000Z",
    },
    {
      fromId: "wrk_mobile_sync",
      toId: "wrk_shape_zero",
      kind: "relates_to",
      reason: "移动端缓存模型将直接支撑单手收件箱手势交互",
      createdAt: "2026-12-21T07:45:00.000Z",
    },
  ];

  const artifacts: WorkArtifactDto[] = [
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
      createdAt: "2026-12-21T11:00:00.000Z",
    },
    {
      id: "art_ui_proof",
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      kind: "proof",
      title: "verify:ui 玻璃箱实测回执",
      contentHash: "c2091b7f8e34d55612a9840f3b11ee02",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "深浅双主题 × 1440/960 视口 0 溢出、0 console error",
      l2Detail: { passed: true, viewports: ["1440x900", "960x720"] },
      createdAt: "2026-12-21T11:18:00.000Z",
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
      createdAt: "2026-12-21T10:35:00.000Z",
    },
    {
      id: "art_gpui_lesson",
      workId: "wrk_gpui_composted",
      runId: null,
      kind: "lesson",
      title: "GPUI 堆肥遗产：Electron 单层原生壳取舍复盘",
      contentHash: "e9913f6c0a124489bc1022aa5588dd01",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "中文 IME 与排版工程成本评估；保留 6 焦点区与 Helix 键位设计",
      l2Detail: { inheritedBy: ["wrk_review_ipc"] },
      createdAt: "2026-12-05T17:50:00.000Z",
    },
  ];

  const artifactContents: Record<string, string> = {
    art_ipc_spec: [
      "# Work IPC & 老节点 404 降级契约",
      "",
      "## 精确区分规则",
      "- 当远端节点返回 `HTTP 404` 且 `code === undefined || code === 'NOT_FOUND'` 时，判定为老版本节点未注册 `/api/metis/work/*`，读请求返回 `{ supported: false }`，写请求返回 `WORK_UNSUPPORTED`。",
      "- 当服务端返回 `HTTP 404` 且 `code === 'ERR_NOT_FOUND'` 时，代表该节点支持 Work OS 但目标 Work / Artifact 不存在，**严禁**误判为节点不支持。",
    ].join("\n"),
    art_ui_proof: [
      "# verify:ui 玻璃箱矩阵实测报告",
      "",
      "| 检查项 | 1440×900 (Dark/Light) | 960×720 (Dark/Light) |",
      "| --- | --- | --- |",
      "| 横向溢出 | 0 | 0 |",
      "| L1→L2 本地展开 | <16ms | <16ms |",
      "| 跨项目 Mermaid 图谱 | SVG 渲染通过 | SVG 渲染通过 |",
      "| L3 抽屉 / Q&A Esc 退出 | 通过 | 通过 |",
    ].join("\n"),
    art_auth_decision: [
      "# 鉴权方案冲突决策记录",
      "",
      "## 核心矛盾",
      "- **新方案**：15 分钟短生命周期 Access Token + Refresh 续期，支持按设备立即吊销。",
      "- **旧方案**：沿用进程级 `LaunchToken` Cookie，兼容既有局域网客户端。",
      "",
      "## 建议",
      "若确认升级，请通过确认摩擦勾选清单后选择「留新（替代旧方案）」，并同步通知移动端客户端。",
    ].join("\n"),
    art_gpui_lesson: [
      "# GPUI 原型堆肥遗产",
      "",
      "1. **放弃原因**：Linux/macOS/Windows 三端中文 IME 候选框定位与 `text-autospace` 中英混排自研成本远超预期。",
      "2. **保留资产**：6 大焦点区、侧栏聚焦不激活、输入法安全分层 `Esc` 与单一 `CommandRegistry` 全部无缝迁移至 Electron 单层壳。",
    ].join("\n"),
  };

  const runs: WorkRunDto[] = [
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
      summary: "完成 Desktop Work IPC 桥接与玻璃箱 UI 初版自检",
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
      ts: "2026-12-21T10:30:00.000Z",
      workId: "wrk_conflict_auth",
      runId: null,
      actor: "intake-funnel",
      type: "work.contradiction_frozen",
      payload: { peerWorkId: "wrk_peer_cookie", confidence: 0.91 },
    },
    {
      seq: 3,
      id: "evt_003",
      ts: "2026-12-21T11:00:00.000Z",
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      actor: "metis-host",
      type: "artifact.recorded",
      payload: { artifactId: "art_ipc_spec", kind: "spec" },
    },
    {
      seq: 4,
      id: "evt_004",
      ts: "2026-12-21T11:18:00.000Z",
      workId: "wrk_review_ipc",
      runId: "run_work_01",
      actor: "metis-host",
      type: "work.transitioned",
      payload: { fromStatus: "active", toStatus: "review" },
    },
  ];

  return {
    works,
    edges,
    artifacts,
    artifactContents,
    runs,
    events,
    mounts,
    qaAnswers: {},
    nextSeq: 5,
    nextId: 100,
  };
}

function createEmptyMockDataset(): MockWorkDataset {
  return {
    works: [],
    edges: [],
    artifacts: [],
    artifactContents: {},
    runs: [],
    events: [],
    mounts: {},
    qaAnswers: {},
    nextSeq: 1,
    nextId: 1,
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
    works: dataset.works.map((w) => ({ ...w })),
    cardsByWorkId,
    graph: buildGraphFromDataset(dataset),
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
>;

export function createMockWorkActions(
  fixture: FixtureName,
  state: DesktopSnapshot,
  emit: () => void,
): MockWorkMethods {
  const datasetsByNode = new Map<string, MockWorkDataset>();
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
    systemBrief: "只读问答 Run：已机械裁除写工具与 work_mutate，仅可读取与召回上下文。",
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
      return { ok: true, supported: true, works: items, cardsByWorkId, total: items.length };
    },

    async getWorkDetail(nodeId, workId) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const work = ds.works.find((w) => w.id === workId);
      if (!work) return { ok: false, code: "ERR_NOT_FOUND", error: `Work not found: ${workId}` };
      const card = buildCardForWork(work, ds);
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
      const events = ds.events.filter((e) => e.workId === workId);
      const mount = work.workspaceMountId ? (ds.mounts[work.workspaceMountId] ?? null) : null;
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
      const detail: WorkDetailResponse = {
        ok: true,
        work,
        card,
        children,
        parents,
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
      };
      return { ok: true, detail };
    },

    async createWork(nodeId, req: WorkCreateRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
      const nowIso = new Date().toISOString();
      const id = `wrk_mock_${++ds.nextId}` as WorkId;
      const newWork: WorkRecordDto = {
        id,
        title: req.title.trim(),
        summary: req.summary?.trim() ?? "",
        livingSpec: req.livingSpec?.trim() ?? req.summary?.trim() ?? "",
        status: req.status ?? "shaping",
        cadence: req.cadence ?? "once",
        cadenceState: req.cadenceState ?? {},
        autonomy: req.autonomy ?? "observe",
        prototypeMode: req.prototypeMode === true,
        workspaceMountId: req.workspaceMountId ?? null,
        projectKey: req.projectKey ?? null,
        acceptance: req.acceptance ? [...req.acceptance] : [],
        anchors: req.anchors ? [...req.anchors] : [],
        traits: req.traits ?? {},
        priorityScore: req.priorityScore ?? 50,
        ttlAt: req.ttlAt ?? null,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      ds.works.unshift(newWork);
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
      syncNodeState(nodeId);
      const result: WorkCreateResponse = {
        ok: true,
        outcome: "created",
        work: newWork,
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
      const updated: WorkRecordDto = {
        ...cur,
        ...(req.title !== undefined ? { title: req.title } : {}),
        ...(req.summary !== undefined ? { summary: req.summary } : {}),
        ...(req.livingSpec !== undefined ? { livingSpec: req.livingSpec } : {}),
        ...(req.status !== undefined ? { status: req.status } : {}),
        ...(req.cadence !== undefined ? { cadence: req.cadence } : {}),
        ...(req.projectKey !== undefined ? { projectKey: req.projectKey } : {}),
        ...(req.acceptance !== undefined ? { acceptance: [...req.acceptance] } : {}),
        revision: cur.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      ds.works[idx] = updated;
      syncNodeState(nodeId);
      return { ok: true, work: updated, card: buildCardForWork(updated, ds) };
    },

    async performWorkAction(nodeId, req: WorkActionRequest) {
      const ds = ensureDataset(nodeId);
      if (!ds) return { ok: false, code: "WORK_UNSUPPORTED", error: "当前节点暂不支持 Metis Work OS" };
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

      if (req.action === "approve") {
        const nextStatus: WorkStatus =
          req.toStatus ??
          (cur.status === "review" ? "done" : cur.status === "shaping" || cur.status === "blocked" ? "ready" : cur.status);
        updated = { ...updated, status: nextStatus };
      } else if (req.action === "redirect") {
        updated = { ...updated, status: req.toStatus ?? "ready" };
      } else if (req.action === "defer") {
        updated = { ...updated, status: "shaping" };
      } else if (req.action === "reopen") {
        updated = { ...updated, status: req.toStatus ?? "ready" };
      } else if (req.action === "transition" && req.toStatus) {
        updated = { ...updated, status: req.toStatus };
      } else if (req.action === "compost") {
        updated = { ...updated, status: "composted" };
      } else if (req.action === "supersede") {
        updated = { ...updated, status: "superseded" };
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
        const reps = Number(cur.cadenceState.reps ?? 0) + 1;
        const mult = req.rating === "again" ? 0.5 : req.rating === "hard" ? 1.2 : req.rating === "easy" ? 2.4 : 1.7;
        const stabilityDays = Number(
          Math.max(1, Number(cur.cadenceState.stabilityDays ?? 2) * mult).toFixed(1),
        );
        updated = {
          ...updated,
          status: req.rating === "again" ? "ready" : "done",
          cadenceState: {
            ...cur.cadenceState,
            reps,
            stabilityDays,
            lastRating: req.rating ?? "good",
            lastReviewedAt: nowIso,
          },
        };
      } else if (req.action === "add_artifact" && req.artifact) {
        const artId = `art_mock_${++ds.nextId}` as WorkArtifactId;
        addedArtifact = {
          id: artId,
          workId: cur.id,
          runId: null,
          kind: req.artifact.kind,
          title: req.artifact.title.trim(),
          contentHash: `mockhash_${ds.nextId}`,
          depAnchors: [],
          freshness: "fresh",
          l1Summary: req.artifact.l1Summary ?? req.artifact.title.trim(),
          l2Detail: req.artifact.l2Detail ?? {},
          createdAt: nowIso,
        };
        ds.artifacts.unshift(addedArtifact);
        ds.artifactContents[artId] = req.artifact.content ?? req.artifact.title;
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
      const eventSeq = ds.nextSeq++;
      ds.events.push({
        seq: eventSeq,
        id: `evt_mock_${eventSeq}`,
        ts: nowIso,
        workId: cur.id,
        runId: null,
        actor: "human",
        type: "signal.human_action",
        payload: { action: req.action, status: updated.status, reason: req.reason ?? req.note ?? "" },
      });
      syncNodeState(nodeId);
      const response: WorkActionResponse = {
        ok: true,
        action: req.action,
        work: updated,
        card: buildCardForWork(updated, ds),
        unlockedWorks: [],
        eventSeq,
        ...(addedArtifact ? { artifact: addedArtifact } : {}),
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
          createdAt: new Date().toISOString(),
        };
        ds.edges.push(edge);
        syncNodeState(nodeId);
        return { ok: true, result: { ok: true, op: "add", edge } };
      }
      ds.edges = ds.edges.filter(
        (e) => !(e.fromId === req.fromId && e.toId === req.toId && e.kind === req.kind),
      );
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
      const data: WorkArtifactReadResponse = {
        ok: true,
        layer,
        artifact: art,
        cas:
          layer === "l3"
            ? {
                content: text,
                truncated: false,
                totalBytes: text.length,
                contentHash: art.contentHash,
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
        `1. 当前状态为 \`${work.status}\`（节奏 \`${work.cadence}\`），共命中 **${recallHits.length}** 条本地记忆/制品。`,
        `2. 问题「${req.question}」不会修改任何工作区文件或状态账本（已机械裁除写工具与 \`work_mutate\`）。`,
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
      if (req.op === "unmount") {
        const updated: WorkRecordDto = { ...cur, workspaceMountId: null, updatedAt: nowIso };
        ds.works[idx] = updated;
        syncNodeState(nodeId);
        const result: WorkMountResponse = {
          ok: true,
          op: "unmount",
          work: updated,
          mount: null,
          previousMountId: cur.workspaceMountId,
        };
        return { ok: true, result };
      }
      const mountId = `mnt_mock_${++ds.nextId}` as WorkMountId;
      const mount: WorkMountDto = {
        id: mountId,
        driver: req.driver ?? "folder",
        rootPath: req.rootPath?.trim() || "~/project/metis",
        config: {},
        createdAt: nowIso,
      };
      ds.mounts[mountId] = mount;
      const updated: WorkRecordDto = { ...cur, workspaceMountId: mountId, updatedAt: nowIso };
      ds.works[idx] = updated;
      syncNodeState(nodeId);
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
  };
}
