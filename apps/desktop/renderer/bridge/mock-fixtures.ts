import {
  buildMockMcpServers,
  buildMockModelCatalog,
  buildMockProviders,
} from "./mock-models";
import { buildAllNodeSettings } from "./mock-settings";
import type {
  DesktopSnapshot,
  FixtureName,
  HostNode,
  MessageItem,
  SessionItem,
  SessionTelemetry,
  ToolCallItem,
} from "./types";

const DEMO_PUBLIC_KEY =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAf3qRw9QI6BtMetisDesktopLocalDeviceKey001=\n-----END PUBLIC KEY-----";

const BASE_HOSTS: HostNode[] = [
  {
    id: "local",
    name: "local-mac",
    isLocal: true,
    kind: "local-private",
    status: "online",
    lifecycle: "active",
    endpoint: "127.0.0.1:4190",
    endpointUrl: "http://127.0.0.1:4190",
    projects: ["metis", "metis-mobile"],
    pendingCount: 0,
    runningCount: 0,
  },
  {
    id: "nix-home",
    name: "nix-home",
    isLocal: false,
    kind: "hub",
    status: "online",
    lifecycle: "active",
    endpoint: "wss://hub.metis.dev/n/nix-home",
    endpointUrl: "https://hub.metis.dev/nodes/nix-home",
    projects: ["metis", "gpu-worker"],
    pendingCount: 0,
    runningCount: 0,
  },
];

const makeTelemetry = (
  hostName: string,
  branch: string,
  mcp: number,
  jobs: number,
  tps: number,
  cache: number,
  pct: number,
  tokens: string,
  extra: Partial<SessionTelemetry> = {},
): SessionTelemetry => ({
  hostName,
  branch,
  mcpConnected: mcp,
  backgroundJobs: jobs,
  tokPerSec: tps,
  cacheHitPct: cache,
  contextPct: pct,
  contextTokens: tokens,
  ...extra,
});

const withTools = (
  tools: ToolCallItem[],
): { tools: ToolCallItem[]; toolCalls: ToolCallItem[] } => ({
  tools,
  toolCalls: tools.map((t) => ({ ...t })),
});

function baseSessions(): SessionItem[] {
  return [
    {
      id: "s-1",
      title: "收敛 Desktop 阶段二原生单层壳层",
      hostId: "local",
      hostName: "local-mac",
      isRemote: false,
      project: "metis",
      cwd: "~/project/metis",
      branch: "feat/desktop-native-v2",
      status: "idle",
      unread: false,
      pinned: true,
      archived: false,
      diffStat: "+148 -22",
      updatedLabel: "2m",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      permissionPreset: "auto-edit",
      effort: "high",
      telemetry: makeTelemetry(
        "local-mac",
        "feat/desktop-native-v2",
        3,
        0,
        68.4,
        84,
        38,
        "76.2k",
        {
          contextUsedTokens: 76_200,
          contextWindow: 200_000,
          systemTokens: 14_800,
          toolsTokens: 18_400,
          messageTokens: 43_000,
          cacheReadTokens: 64_000,
          cacheWriteTokens: 4_200,
          uncachedInputTokens: 8_000,
          outputTokens: 6_420,
          ttftMs: 420,
          llmMs: 11_200,
          toolMs: 1_240,
        },
      ),
    },
    {
      id: "s-2",
      title: "排查远程 Relay Ed25519 握手超时",
      hostId: "nix-home",
      hostName: "nix-home",
      isRemote: true,
      project: "metis",
      cwd: "/srv/metis",
      branch: "fix/relay-keepalive",
      status: "idle",
      unread: true,
      pinned: false,
      archived: false,
      diffStat: "+34 -9",
      updatedLabel: "14m",
      provider: "openai",
      model: "gpt-5.4-codex",
      permissionPreset: "default",
      effort: "medium",
      telemetry: makeTelemetry(
        "nix-home",
        "fix/relay-keepalive",
        2,
        1,
        54.2,
        79,
        52,
        "133.1k",
        {
          contextUsedTokens: 133_100,
          contextWindow: 256_000,
          systemTokens: 16_200,
          toolsTokens: 21_900,
          messageTokens: 95_000,
          cacheReadTokens: 105_100,
          cacheWriteTokens: 8_400,
          uncachedInputTokens: 19_600,
          outputTokens: 9_150,
          ttftMs: 580,
          llmMs: 18_400,
          toolMs: 3_120,
        },
      ),
    },
    {
      id: "s-arch-1",
      title: "归档：初版协议契约校验脚本",
      hostId: "local",
      hostName: "local-mac",
      isRemote: false,
      project: "metis",
      cwd: "~/project/metis",
      branch: "main",
      status: "archived",
      unread: false,
      pinned: false,
      archived: true,
      updatedLabel: "3d",
      telemetry: makeTelemetry(
        "local-mac",
        "main",
        2,
        0,
        61.5,
        91,
        24,
        "48.1k",
        {
          contextUsedTokens: 48_100,
          contextWindow: 200_000,
          systemTokens: 12_000,
          toolsTokens: 14_100,
          messageTokens: 22_000,
          cacheReadTokens: 43_800,
          cacheWriteTokens: 1_100,
          uncachedInputTokens: 3_200,
          outputTokens: 3_800,
          ttftMs: 390,
          llmMs: 7_900,
          toolMs: 820,
        },
      ),
    },
    {
      id: "s-arch-2",
      title: "归档：TUI 弱网重连状态机草案",
      hostId: "nix-home",
      hostName: "nix-home",
      isRemote: true,
      project: "gpu-worker",
      cwd: "/srv/gpu-worker",
      branch: "chore/tui-reconnect",
      status: "archived",
      unread: false,
      pinned: false,
      archived: true,
      updatedLabel: "6d",
      telemetry: makeTelemetry(
        "nix-home",
        "chore/tui-reconnect",
        1,
        0,
        49.8,
        88,
        19,
        "48.6k",
        {
          contextUsedTokens: 48_600,
          contextWindow: 256_000,
          systemTokens: 13_400,
          toolsTokens: 11_200,
          messageTokens: 24_000,
          cacheReadTokens: 42_800,
          cacheWriteTokens: 1_400,
          uncachedInputTokens: 4_400,
          outputTokens: 4_100,
          ttftMs: 510,
          llmMs: 9_200,
          toolMs: 1_050,
        },
      ),
    },
  ];
}

const S1_MARKDOWN =
  "已完成单层原生壳层结构与 `OKLCH` 令牌对齐，核心变更摘要如下：\n\n" +
  "| 模块 | 变更范围 | 状态 |\n| --- | --- | --- |\n" +
  "| `renderer/styles/tokens.css` | 浅/深色表层与焦点环令牌 | 已验证 |\n" +
  "| `renderer/bridge/electron-bridge.ts` | Electron `metisDesktop` 通道桥接 | 已接入 |\n\n" +
  "```bash\npnpm --filter @metis/desktop exec vite build\n✓ built in 640ms (0 warnings)\n```";

const S2_MARKDOWN =
  "已定位到 `RelayKeepalive.onPong()` 在系统休眠恢复后未重置探活计时器：\n\n" +
  "```ts\nonPong(): void {\n  this.missedPings = 0\n  this.lastPongAt = this.now()\n  this.rescheduleProbe()\n}\n```\n\n" +
  "建议将探活超时收敛至 `15s`，连续失败 2 次即切换节点为诚实离线态。";

function baseMessages(): Record<string, MessageItem[]> {
  return {
    "s-1": [
      {
        id: "m-1",
        seq: 1,
        role: "user",
        timestamp: "10:24",
        content:
          "请对照设计指南 §5，把 Desktop 渲染层收敛为单层原生 React 工作台，保持 `OKLCH` 令牌浅/深色一致。",
      },
      {
        id: "m-2",
        seq: 2,
        role: "assistant",
        timestamp: "10:25",
        elapsedMs: 12_440,
        content: S1_MARKDOWN,
        ...withTools([
          {
            id: "t-1",
            name: "read_file",
            summary: "docs/design/guide.md (§3-§5)",
            status: "done",
            durationMs: 42,
            inputPreview:
              '{ "path": "docs/design/guide.md", "startLine": 120, "endLine": 240 }',
            outputPreview:
              "Read 121 lines: §3 OKLCH 令牌体系, §5 Desktop 单层工作台布局",
          },
          {
            id: "t-2",
            name: "edit_file",
            summary: "renderer/styles/tokens.css (+18 -4)",
            status: "done",
            durationMs: 118,
            inputPreview:
              '{ "path": "apps/desktop/renderer/styles/tokens.css", "edits": 2 }',
            outputPreview:
              "Updated dark/light surface & accent ring tokens cleanly.",
          },
        ]),
        codeSnippet:
          "pnpm --filter @metis/desktop exec vite build\n✓ built in 640ms",
        deliverables: [
          {
            path: "apps/desktop/renderer/styles/tokens.css",
            added: 18,
            removed: 4,
            status: "modified",
          },
          {
            path: "apps/desktop/renderer/bridge/electron-bridge.ts",
            added: 130,
            removed: 0,
            status: "added",
          },
        ],
      },
    ],
    "s-2": [
      {
        id: "m-21",
        seq: 1,
        role: "user",
        timestamp: "10:08",
        content:
          "检查 `nix-home` 节点在休眠恢复后 WebSocket 心跳没有触发重连的原因。",
      },
      {
        id: "m-22",
        seq: 2,
        role: "assistant",
        timestamp: "10:11",
        elapsedMs: 8_620,
        content: S2_MARKDOWN,
        ...withTools([
          {
            id: "t-21",
            name: "grep",
            summary: "packages/relay/src/keepalive.ts (onPong)",
            status: "done",
            durationMs: 64,
            inputPreview:
              '{ "pattern": "onPong|missedPings", "path": "packages/relay" }',
            outputPreview: "3 matches in packages/relay/src/keepalive.ts:41-58",
          },
        ]),
        deliverables: [
          {
            path: "packages/relay/src/keepalive.ts",
            added: 12,
            removed: 5,
            status: "modified",
          },
        ],
      },
      {
        id: "m-23",
        seq: 3,
        role: "assistant",
        timestamp: "10:12",
        content: "审计回执：已批准本会话内执行只读诊断命令。",
        receipt: {
          kind: "approval",
          decision: "本会话允许 (allow_session)",
          detail: "journalctl -u metis-relay -n 40 --no-pager",
          hostLabel: "nix-home",
          cwd: "/srv/metis",
        },
      },
    ],
  };
}

export function buildFixtureSnapshot(fixture: FixtureName): DesktopSnapshot {
  const snap: DesktopSnapshot = {
    fixture,
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: "system",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {
      "anthropic/claude-sonnet-4-6": "high",
      "openai/gpt-5.4-codex": "medium",
    },
    modelCatalogByNode: {
      local: buildMockModelCatalog(),
      "nix-home": buildMockModelCatalog(),
    },
    providersByNode: {
      local: buildMockProviders(),
      "nix-home": buildMockProviders(),
    },
    mcpServersByNode: {
      local: buildMockMcpServers("local"),
      "nix-home": buildMockMcpServers("nix-home"),
    },
    activeProvider: "anthropic",
    lastError: null,
    hosts: BASE_HOSTS.map((h) => ({ ...h, projects: [...h.projects] })),
    sessions: baseSessions(),
    draftSession: null,
    activeSessionId: "s-1",
    messagesBySession: baseMessages(),
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [
      {
        id: "w-1",
        title: "夜间全量回归与契约验证",
        hostName: "nix-home",
        project: "metis",
        state: "running",
        updatedLabel: "进行中 04:12",
      },
      {
        id: "w-2",
        title: "同步多端 OKLCH 令牌清单",
        hostName: "local-mac",
        project: "metis-mobile",
        state: "queued",
        updatedLabel: "队列中",
      },
    ],
    identityFingerprint: "ed25519:7f3a:91c2:d408:e81b",
    publicKeyPem: DEMO_PUBLIC_KEY,
    hubUrl: "wss://hub.metis.dev",
    hubConnected: true,
    directNodes: [
      {
        id: "direct-gpu",
        label: "lab-gpu-01",
        url: "https://gpu01.internal:4190",
      },
    ],
    settingsByNode: buildAllNodeSettings(),
    terminals: [
      {
        id: "term-1",
        nodeId: "local",
        title: "zsh · metis",
        cwd: "~/project/metis",
        status: "open",
      },
      {
        id: "term-2",
        nodeId: "nix-home",
        title: "bash · relay",
        cwd: "/srv/metis",
        status: "open",
      },
    ],
    lastUndoArchive: null,
  };

  if (fixture === "empty") {
    snap.sessions = [];
    snap.activeSessionId = null;
    snap.messagesBySession = {};
  } else if (fixture === "running") {
    const active = snap.sessions[0];
    if (active) {
      active.status = "running";
      active.elapsed = "01:24";
      active.telemetry = {
        ...active.telemetry,
        backgroundJobs: 2,
        tokPerSec: 82,
        contextPct: 46,
      };
    }
    if (snap.hosts[0]) snap.hosts[0].runningCount = 1;
    snap.messagesBySession["s-1"] = [
      ...(snap.messagesBySession["s-1"] ?? []),
      {
        id: "m-run",
        seq: 3,
        role: "assistant",
        timestamp: "刚刚",
        streaming: true,
        content:
          "正在执行多视口布局与深浅色令牌一致性检查，实时验证无横向溢出与弹层锚定位置…\n\n```bash\npnpm --filter @metis/desktop exec tsc -p tsconfig.renderer.json --noEmit\n```",
        ...withTools([
          {
            id: "t-run",
            name: "verify_ui",
            summary: "capturing 6 states × 2 themes",
            status: "running",
            durationMs: 1840,
            inputPreview:
              '{ "fixtures": ["normal","empty","running","approval","question","offline"] }',
            outputPreview:
              "4 / 12 screenshots verified (0 horizontal overflow)",
          },
        ]),
      },
    ];
  } else if (fixture === "approval") {
    if (snap.sessions[0]) snap.sessions[0].status = "approval";
    if (snap.hosts[0]) snap.hosts[0].pendingCount = 1;
    snap.pendingApprovalsBySession["s-1"] = {
      id: "ap-1",
      sessionId: "s-1",
      hostName: "local-mac",
      cwd: "~/project/metis",
      toolName: "bash",
      command: "git reset --hard origin/main && rm -rf .metis-dev/cache",
      riskLevel: "destructive",
      reason: "该命令将不可逆丢弃本地未提交改动并清空缓存目录。",
    };
  } else if (fixture === "question") {
    if (snap.sessions[0]) snap.sessions[0].status = "question";
    if (snap.hosts[0]) snap.hosts[0].pendingCount = 1;
    snap.pendingQuestionsBySession["s-1"] = {
      id: "q-1",
      sessionId: "s-1",
      prompt:
        "检测到当前工作区存在未提交改动，新建会话应基于哪种策略初始化分支？",
      options: [
        {
          key: "1",
          label: "沿用当前分支继续",
          detail: "保留工作区改动，在当前上下文直接协作",
        },
        {
          key: "2",
          label: "新建独立 Git Worktree",
          detail: "隔离目录变更，避免污染主工作树",
        },
        {
          key: "3",
          label: "先暂存（git stash）再切新分支",
          detail: "保留快照并从 clean 状态开始",
        },
        {
          key: "4",
          label: "仅只读审查模式",
          detail: "禁用文件写入工具，仅分析代码",
        },
      ],
    };
  } else if (fixture === "offline") {
    if (snap.hosts[1]) snap.hosts[1].status = "offline";
    snap.activeSessionId = "s-2";
  }
  return snap;
}
