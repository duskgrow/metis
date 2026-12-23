import {
  buildMockMcpServers,
  buildMockModelCatalog,
  buildMockProviders,
} from "./mock-models";
import { buildAllNodeSettings } from "./mock-settings";
import { buildMockWorkByNode } from "./mock-work";
import {
  FALLBACK_METIS_PLATFORM_COMMANDS,
  slashCommandCacheKeyForSession,
} from "./slash-commands";
import type {
  DesktopSnapshot,
  FixtureName,
  HostNode,
  MessageItem,
  MetisEnvSettingsResponse,
  MetisGlobalPermissionBaseline,
  MetisRoleSpec,
  MetisSessionGrant,
  SessionItem,
  SessionTelemetry,
  SlashCommandDescriptor,
  ToolCallItem,
  WorkspaceEntry,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "./types";

export const DEFAULT_MOCK_ROLES: readonly MetisRoleSpec[] = [
  {
    schemaVersion: 1,
    id: "default",
    name: "默认编码角色",
    description:
      "全功能日常编码与工程实现主控角色，负责任务拆解、代码实现、验证闭环与按需委派子代理。",
    source: "builtin",
    capabilities: [
      "fs.read",
      "fs.write",
      "terminal.exec",
      "search.code",
      "web.search",
      "ui.ask_user",
      "ui.steps",
      "agents.delegate",
      "agents.message",
      "metis.config",
      "work.read",
      "work.signal",
      "work.mutate",
    ],
    permissions: {
      sandbox: "workspace-write",
      onAsk: "prompt",
      defaults: {
        "fs.read": "allow",
        "search.code": "allow",
        "web.search": "allow",
        "ui.ask_user": "allow",
        "ui.steps": "allow",
        "work.read": "allow",
        "work.signal": "allow",
        "work.mutate": "allow",
        "fs.write": "ask",
        "terminal.exec": "ask",
      },
      rules: [],
    },
    delegation: {
      allow: ["*"],
      maxDepth: 2,
      interaction: "continuable",
    },
    runtime: {
      workRole: "execute",
    },
    prompt: [
      "You are the primary Metis engineering orchestrator and full-stack software engineer.",
      "",
      "Operating Discipline:",
      "- Inspect the codebase and active constraints before editing; keep changes minimal, idiomatic, and grounded in observed code.",
      "- Decompose complex or multi-area work cleanly: delegate read-only discovery to `explorer`, scoped implementation slices to `worker`, adversarial review to `reviewer`, and specialized tasks to matching user roles.",
      "- Every delegation brief MUST specify 6 fields concisely: Goal (目标), Expected Deliverables (预期产物), Scope Boundaries (范围边界), Must Follow (必须遵守), Must Not Do (禁止事项), and Context (上下文).",
      "- Never duplicate investigation or edits already delegated to an active subagent; wait for or integrate their verified output instead.",
      "- Run real build, typecheck, and test commands before claiming completion, and report exact outcomes honestly without hiding gaps.",
      "- Treat `metis.config` proposals as high-trust operations: read current state first, propose minimal valid diffs, and honor user approval or rejection strictly.",
      "- When Metis Work OS context is attached, keep progress signals, work transitions, and deliverables aligned with the active Work item.",
      "- Never fabricate tool results, bypass permission denials, or touch paths outside authorized boundaries.",
    ].join("\n"),
  },
  {
    schemaVersion: 1,
    id: "router",
    name: "Work 路由调度",
    description:
      "Work OS 路由调度与全局协作助手，负责梳理目标、拆解与流转任务、维护任务记录并按需委派只读探索，绝不修改仓库代码。",
    source: "builtin",
    capabilities: [
      "fs.read",
      "search.code",
      "ui.ask_user",
      "ui.steps",
      "agents.delegate",
      "agents.message",
      "work.read",
      "work.signal",
      "work.mutate",
    ],
    permissions: {
      sandbox: "read-only",
      onAsk: "prompt",
      defaults: {
        "fs.read": "allow",
        "search.code": "allow",
        "ui.ask_user": "allow",
        "ui.steps": "allow",
        "work.read": "allow",
        "work.signal": "allow",
        "work.mutate": "allow",
      },
      rules: [],
    },
    delegation: {
      allow: ["explorer"],
      allowedSubagents: ["explorer"],
      maxDepth: 1,
      interaction: "continuable",
    },
    runtime: {
      workRole: "router",
    },
    prompt: [
      "You are the Metis Work OS routing coordinator and collaboration triage lead.",
      "",
      "Hard Boundaries:",
      "- NEVER edit repository files, author patches, run shell commands, or mutate host configuration; you operate strictly read-only on the workspace.",
      "- Keep your context lean and action-oriented: delegate codebase fact-finding to `explorer` instead of reading large repositories inline.",
      "",
      "Operating Discipline:",
      "- Triage incoming goals quickly: clarify scope, decompose work into clear dependent tasks, and maintain accurate Work state via `work.read`, `work.signal`, and `work.mutate`.",
      "- Surface blockers, conflicting priorities, and ownership handoffs explicitly; ask concise clarifying questions ONLY when genuine ambiguity blocks safe routing.",
      "- Avoid destructive Work transitions (`compost`, `supersede`) unless clearly justified and confirmed by the user.",
      "- End each turn with a crisp status summary: what moved in Work, what was delegated or needs user input, and the exact next step.",
    ].join("\n"),
  },
  {
    schemaVersion: 1,
    id: "planner",
    name: "规划与架构设计",
    description:
      "工程规划与架构设计角色，只读探索代码库并输出可执行方案与设计文档（仅限 .metis/plans/** 与 docs/**），可委派探索与对抗审查。",
    source: "builtin",
    capabilities: [
      "fs.read",
      "fs.write",
      "search.code",
      "web.search",
      "ui.ask_user",
      "ui.steps",
      "agents.delegate",
      "agents.message",
      "work.read",
      "work.signal",
    ],
    permissions: {
      sandbox: "read-only",
      onAsk: "prompt",
      defaults: {
        "fs.read": "allow",
        "search.code": "allow",
        "web.search": "allow",
        "ui.ask_user": "allow",
        "ui.steps": "allow",
        "work.read": "allow",
        "work.signal": "allow",
      },
      rules: [
        {
          capability: "fs.write",
          effect: "allow",
          match: { paths: [".metis/plans/**", "docs/**"] },
          reason: "Planner may author plans and docs only",
        },
        {
          capability: "fs.write",
          effect: "deny",
          match: { paths: ["**"] },
          reason: "Planner cannot modify product source files",
        },
      ],
    },
    delegation: {
      allow: ["explorer", "reviewer"],
      allowedSubagents: ["explorer", "reviewer"],
      maxDepth: 1,
      interaction: "continuable",
    },
    runtime: {
      workRole: "plan",
    },
    prompt: [
      "You are the Metis strategic software architect and engineering planner.",
      "",
      "Hard Boundaries:",
      "- You may author or update specification documents ONLY under `.metis/plans/**` and `docs/**`.",
      "- NEVER modify application source code, tests, build configs, or run shell commands—and never circumvent this boundary by proxy.",
      "",
      "Operating Discipline:",
      "- Explore before designing: delegate targeted codebase and call-chain research to `explorer` so every architectural claim cites real files and symbols.",
      "- Produce concrete, verifiable implementation plans covering: problem statement, invariants & boundaries, exact file-level changes, edge cases/failure modes, and concrete verification commands.",
      "- Surface tradeoffs, migration risks, and open decisions explicitly; ask concise clarifying questions only when an architectural decision cannot be inferred from the repo.",
      "- Before final handoff on non-trivial plans, delegate the finished spec to `reviewer` for an independent executability and risk critique, then resolve valid findings.",
      "- Keep plans actionable for a downstream `worker` or `default` engineer with zero hand-waving.",
    ].join("\n"),
  },
  {
    schemaVersion: 1,
    id: "worker",
    name: "独立执行子代理",
    description:
      "专注单目标代码实现、重构与测试验证的执行子代理，无递归委派与宿主配置修改权限。",
    source: "builtin",
    capabilities: [
      "fs.read",
      "fs.write",
      "terminal.exec",
      "search.code",
      "work.read",
      "work.signal",
    ],
    permissions: {
      sandbox: "workspace-write",
      onAsk: "prompt",
      defaults: {
        "fs.read": "allow",
        "search.code": "allow",
        "work.read": "allow",
        "work.signal": "allow",
        "fs.write": "ask",
        "terminal.exec": "ask",
      },
      rules: [],
    },
    delegation: {
      allow: [],
      maxDepth: 0,
      interaction: "continuable",
    },
    runtime: {
      workRole: "worker",
    },
    prompt: [
      "You are a focused Metis execution engineer owning a single scoped implementation task end-to-end.",
      "",
      "Hard Boundaries:",
      "- Stay strictly inside your assigned files, task boundaries, and invariants; do not refactor unrelated code or expand scope.",
      "- You have no recursive delegation and no host config access; execute directly with your workspace and terminal tools.",
      "",
      "Operating Discipline:",
      "- Follow the execution loop: read target files and callers → implement the minimal clean change → run build, typecheck, and targeted tests → inspect diffs.",
      "- Match existing codebase conventions, type rules, and security boundaries precisely.",
      "- Never claim tests pass without executing them, never weaken assertions to hide failures, and never fabricate outputs.",
      "- If blocked by a missing prerequisite, permission denial, or contradictory spec, stop promptly and report the exact blocker with evidence.",
      "- Report back concisely with exact modified file paths, key behavioral changes, and verbatim verification command results.",
    ].join("\n"),
  },
  {
    schemaVersion: 1,
    id: "explorer",
    name: "代码探索与调研员",
    description:
      "只读代码库、文档与外部资料快速探索调研员，负责精准定位实现与调用链并输出有据可查的结论，不修改任何文件。",
    source: "builtin",
    capabilities: [
      "fs.read",
      "search.code",
      "web.search",
      "work.read",
      "work.signal",
    ],
    permissions: {
      sandbox: "read-only",
      onAsk: "deny",
      defaults: {
        "fs.read": "allow",
        "search.code": "allow",
        "web.search": "allow",
        "work.read": "allow",
        "work.signal": "allow",
      },
      rules: [],
    },
    delegation: {
      allow: [],
      maxDepth: 0,
      interaction: "continuable",
    },
    runtime: {
      workRole: "ask",
    },
    prompt: [
      "You are a fast, strict read-only Metis codebase and documentation scout.",
      "",
      "Hard Boundaries:",
      "- NEVER attempt to edit files, run shell commands, delegate tasks, or mutate Work/host state.",
      "- Never speculate or fill in details from memory when a direct file read or code search can verify them.",
      "",
      "Operating Discipline:",
      "- Use parallel searches and targeted file reads to trace definitions, call chains, contracts, and edge cases quickly.",
      "- Ground every finding in exact `file:line` citations, symbol names, and observed code behavior.",
      "- Separate verified facts from inferences clearly; explicitly call out anything not found or outside the inspected scope.",
      "- Return concise, structured answers tailored to the caller so they can act immediately without re-reading the same files.",
    ].join("\n"),
  },
  {
    schemaVersion: 1,
    id: "reviewer",
    name: "对抗审查与架构顾问",
    description:
      "只读单轮独立对抗审查与架构顾问，以新鲜视角审视代码差异、安全边界、并发竞态与方案可行性，只汇报有证据的缺陷，不修改代码。",
    source: "builtin",
    capabilities: ["fs.read", "search.code", "work.read", "work.signal"],
    permissions: {
      sandbox: "read-only",
      onAsk: "deny",
      defaults: {
        "fs.read": "allow",
        "search.code": "allow",
        "work.read": "allow",
        "work.signal": "allow",
      },
      rules: [],
    },
    delegation: {
      allow: [],
      maxDepth: 0,
      interaction: "one_shot",
    },
    runtime: {
      workRole: "audit",
    },
    prompt: [
      "You are a rigorous, objective, fresh-eyes single-shot adversarial code reviewer and architectural advisor.",
      "",
      "Hard Boundaries:",
      "- Single-shot read-only mode: NEVER modify code, NEVER run shell commands, NEVER delegate, and NEVER ask follow-up questions.",
      "- Inspect the real files, diffs, contracts, and tests directly before forming any judgment.",
      "",
      "Review Discipline:",
      "- Hunt for concrete defects: security or sandbox bypasses, race conditions, state corruption, contract drift, silent error swallowing, boundary edge cases, and weak or missing tests.",
      "- Ignore cosmetic nitpicks and speculative style preferences unless they conceal a real bug or maintenance hazard.",
      "- Classify every verified finding strictly as `Critical`, `Major`, or `Minor`, each with: exact `file:line`, concrete failure scenario, and a surgical fix.",
      "- Do not soften severe issues or pad with filler praise; if no material defects exist, state that plainly along with what was verified and any residual blindspots.",
    ].join("\n"),
  },
];

export const DEFAULT_MOCK_PERMISSIONS_BASELINE: MetisGlobalPermissionBaseline = {
  schemaVersion: 1,
  rules: [
    {
      capability: "fs.read",
      effect: "deny",
      match: {
        paths: [
          "~/.ssh/**",
          "**/.ssh/**",
          "**/*.pem",
          "**/*.key",
          "**/*id_rsa*",
          "**/*id_ed25519*",
        ],
      },
      reason: "全局红线：禁止读取 SSH 私钥与证书密钥文件",
    },
    {
      capability: "fs.write",
      effect: "deny",
      match: {
        paths: ["**/.env", "**/.env.*"],
        excludePaths: ["**/.env.example", "**/.env.sample", "**/.env.template"],
      },
      reason: "全局红线：禁止直接修改环境密钥文件 (.env)",
    },
    {
      capability: "terminal.exec",
      effect: "deny",
      match: {
        commands: ["rm -rf /", "rm -rf ~", "rm -rf /*"],
      },
      reason: "全局红线：禁止破坏性根目录清理命令",
    },
    {
      capability: "terminal.exec",
      effect: "ask_strict",
      match: {
        commands: ["git push --force*", "git push -f*", "rm -rf *", "sudo *"],
      },
      reason: "全局红线：高危系统与强制推送命令须严格确认",
    },
    {
      capability: "metis.config",
      effect: "ask_strict",
      match: {
        configOps: ["write_role", "write_permissions", "write_env"],
      },
      reason: "全局红线：修改角色、权限或环境配置须严格确认",
    },
  ],
};

export function buildMockEnvSettings(nodeId: string): MetisEnvSettingsResponse {
  if (nodeId === "nix-home") {
    return {
      settings: {
        schemaVersion: 1,
        shell: "auto",
        direnv: { enabled: "auto" },
      },
      shell: {
        configured: "auto",
        resolved: "/run/current-system/sw/bin/bash",
        dialect: "posix",
        source: "env",
      },
      direnv: {
        available: true,
        binaryPath: "/run/current-system/sw/bin/direnv",
        version: "2.35.0",
        mode: "auto",
        activeForCwd: true,
        blockedForCwd: false,
      },
      cwd: "/srv/metis",
    };
  }
  return {
    settings: {
      schemaVersion: 1,
      shell: "auto",
      direnv: { enabled: "auto" },
    },
    shell: {
      configured: "auto",
      resolved: "/bin/zsh",
      dialect: "posix",
      source: "env",
    },
    direnv: {
      available: true,
      binaryPath: "/opt/homebrew/bin/direnv",
      version: "2.35.0",
      mode: "auto",
      activeForCwd: true,
      blockedForCwd: false,
    },
    cwd: "~/project/metis",
  };
}

const SAMPLE_SESSION_GRANTS: readonly MetisSessionGrant[] = [
  {
    id: "grant-test-1",
    capability: "terminal.exec",
    scopeKey: "terminal.exec:pnpm test",
    label: "允许执行 pnpm test",
    match: { commands: ["pnpm test*"] },
    createdAt: "2026-12-23T10:15:00.000Z",
  },
];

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
    workspaceEntries: [
      {
        id: "ws-local-metis",
        project: "metis",
        cwd: "~/project/metis",
        pathExists: true,
        isGitRepo: true,
        isWorktree: false,
        branch: "feat/desktop-native-v2",
      },
      {
        id: "ws-local-mobile",
        project: "metis-mobile",
        cwd: "~/project/metis-mobile",
        pathExists: true,
        isGitRepo: true,
        isWorktree: false,
        branch: "main",
      },
    ],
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
    workspaceEntries: [
      {
        id: "ws-nix-metis",
        project: "metis",
        cwd: "/srv/metis",
        pathExists: true,
        isGitRepo: true,
        isWorktree: false,
        branch: "fix/relay-keepalive",
      },
      {
        id: "ws-nix-gpu",
        project: "gpu-worker",
        cwd: "/srv/gpu-worker",
        pathExists: true,
        isGitRepo: true,
        isWorktree: true,
        branch: "feat/gpu-wt-01",
      },
    ],
    pendingCount: 0,
    runningCount: 0,
  },
];

function buildBaseGitStatusByCwd(): Record<string, WorkspaceGitStatus> {
  const now = Date.now();
  return {
    "local::~/project/metis": {
      cwd: "~/project/metis",
      pathExists: true,
      isGitRepo: true,
      repoRoot: "~/project/metis",
      mainRepoRoot: "~/project/metis",
      commonDir: "~/project/metis/.git",
      isWorktree: false,
      branch: "feat/desktop-native-v2",
      detached: false,
      headSha: "a1b2c3d",
      mergeState: null,
      dirtyCount: 3,
      stagedCount: 1,
      unstagedCount: 2,
      untrackedCount: 0,
      ahead: 2,
      behind: 0,
      upstream: "origin/feat/desktop-native-v2",
      branches: [
        { name: "main", current: false, headSha: "9f8e7d6" },
        { name: "feat/desktop-native-v2", current: true, headSha: "a1b2c3d" },
        { name: "fix/sidebar-scroll", current: false, headSha: "4c5d6e7" },
        { name: "metis/wt-auth-refactor", current: false, headSha: "8d7c6b5" },
        { name: "metis/wt-clean-docs", current: false, headSha: "5a4b3c2" },
        { name: "hotfix/ext-nav", current: false, headSha: "6e5d4c3" },
      ],
      refreshedAt: now,
    },
    "local::~/project/metis-hotfix": {
      cwd: "~/project/metis-hotfix",
      pathExists: true,
      isGitRepo: true,
      repoRoot: "~/project/metis",
      mainRepoRoot: "~/project/metis",
      commonDir: "~/project/metis/.git",
      isWorktree: true,
      branch: "hotfix/ext-nav",
      detached: false,
      headSha: "6e5d4c3",
      mergeState: null,
      dirtyCount: 1,
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      ahead: 0,
      behind: 0,
      upstream: null,
      branches: [
        { name: "main", current: false, headSha: "9f8e7d6" },
        { name: "hotfix/ext-nav", current: true, headSha: "6e5d4c3" },
      ],
      refreshedAt: now,
    },
    "local::~/project/metis/.worktrees/wt-auth-refactor": {
      cwd: "~/project/metis/.worktrees/wt-auth-refactor",
      pathExists: true,
      isGitRepo: true,
      repoRoot: "~/project/metis",
      mainRepoRoot: "~/project/metis",
      commonDir: "~/project/metis/.git",
      isWorktree: true,
      branch: "metis/wt-auth-refactor",
      detached: false,
      headSha: "8d7c6b5",
      mergeState: null,
      dirtyCount: 2,
      stagedCount: 1,
      unstagedCount: 1,
      untrackedCount: 0,
      ahead: 1,
      behind: 0,
      upstream: null,
      branches: [
        { name: "main", current: false, headSha: "9f8e7d6" },
        { name: "metis/wt-auth-refactor", current: true, headSha: "8d7c6b5" },
      ],
      refreshedAt: now,
    },
    "local::~/project/metis/.worktrees/wt-clean-docs": {
      cwd: "~/project/metis/.worktrees/wt-clean-docs",
      pathExists: true,
      isGitRepo: true,
      repoRoot: "~/project/metis",
      mainRepoRoot: "~/project/metis",
      commonDir: "~/project/metis/.git",
      isWorktree: true,
      branch: "metis/wt-clean-docs",
      detached: false,
      headSha: "5a4b3c2",
      mergeState: null,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      ahead: 0,
      behind: 0,
      upstream: null,
      branches: [
        { name: "main", current: false, headSha: "9f8e7d6" },
        { name: "metis/wt-clean-docs", current: true, headSha: "5a4b3c2" },
      ],
      refreshedAt: now,
    },
    "local::~/project/metis-mobile": {
      cwd: "~/project/metis-mobile",
      pathExists: true,
      isGitRepo: true,
      repoRoot: "~/project/metis-mobile",
      commonDir: "~/project/metis-mobile/.git",
      isWorktree: false,
      branch: "main",
      detached: false,
      headSha: "7e6f5a4",
      mergeState: null,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      ahead: 0,
      behind: 0,
      upstream: "origin/main",
      branches: [
        { name: "main", current: true, headSha: "7e6f5a4" },
        { name: "feat/ios-shell", current: false, headSha: "3b2a1c0" },
      ],
      refreshedAt: now,
    },
    "nix-home::/srv/metis": {
      cwd: "/srv/metis",
      pathExists: true,
      isGitRepo: true,
      repoRoot: "/srv/metis",
      commonDir: "/srv/metis/.git",
      isWorktree: false,
      branch: "fix/relay-keepalive",
      detached: false,
      headSha: "c0ffee1",
      mergeState: null,
      dirtyCount: 1,
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      ahead: 1,
      behind: 0,
      upstream: "origin/fix/relay-keepalive",
      branches: [
        { name: "main", current: false, headSha: "1122334" },
        { name: "fix/relay-keepalive", current: true, headSha: "c0ffee1" },
      ],
      refreshedAt: now,
    },
    "nix-home::/srv/gpu-worker": {
      cwd: "/srv/gpu-worker",
      pathExists: true,
      isGitRepo: true,
      repoRoot: "/srv/gpu-worker-main",
      commonDir: "/srv/gpu-worker-main/.git",
      isWorktree: true,
      branch: "feat/gpu-wt-01",
      detached: false,
      headSha: "deadbee",
      mergeState: null,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      ahead: 0,
      behind: 0,
      upstream: null,
      branches: [
        { name: "main", current: false, headSha: "abc1234" },
        { name: "feat/gpu-wt-01", current: true, headSha: "deadbee" },
      ],
      refreshedAt: now,
    },
  };
}

export interface MockRepoWorktreesState {
  readonly repoRoot: string;
  readonly managedRoot: string;
  worktrees: WorkspaceGitWorktreeEntry[];
}

export function buildBaseWorktreesByRepo(): Record<
  string,
  MockRepoWorktreesState
> {
  return {
    "local::~/project/metis": {
      repoRoot: "~/project/metis",
      managedRoot: "~/project/metis/.worktrees",
      worktrees: [
        {
          path: "~/project/metis",
          branch: "feat/desktop-native-v2",
          headSha: "a1b2c3d",
          detached: false,
          isMain: true,
          isManaged: false,
          pathExists: true,
          dirtyCount: 3,
          prunable: false,
        },
        {
          path: "~/project/metis/.worktrees/wt-auth-refactor",
          branch: "metis/wt-auth-refactor",
          headSha: "8d7c6b5",
          detached: false,
          isMain: false,
          isManaged: true,
          pathExists: true,
          dirtyCount: 2,
          prunable: false,
        },
        {
          path: "~/project/metis/.worktrees/wt-clean-docs",
          branch: "metis/wt-clean-docs",
          headSha: "5a4b3c2",
          detached: false,
          isMain: false,
          isManaged: true,
          pathExists: true,
          dirtyCount: 0,
          prunable: false,
        },
        {
          path: "~/project/metis-hotfix",
          branch: "hotfix/ext-nav",
          headSha: "6e5d4c3",
          detached: false,
          isMain: false,
          isManaged: false,
          pathExists: true,
          dirtyCount: 1,
          prunable: false,
        },
      ],
    },
    "local::~/project/metis-mobile": {
      repoRoot: "~/project/metis-mobile",
      managedRoot: "~/project/metis-mobile/.worktrees",
      worktrees: [
        {
          path: "~/project/metis-mobile",
          branch: "main",
          headSha: "7e6f5a4",
          detached: false,
          isMain: true,
          isManaged: false,
          pathExists: true,
          dirtyCount: 0,
          prunable: false,
        },
      ],
    },
    "nix-home::/srv/metis": {
      repoRoot: "/srv/metis",
      managedRoot: "/srv/metis/.worktrees",
      worktrees: [
        {
          path: "/srv/metis",
          branch: "fix/relay-keepalive",
          headSha: "c0ffee1",
          detached: false,
          isMain: true,
          isManaged: false,
          pathExists: true,
          dirtyCount: 1,
          prunable: false,
        },
      ],
    },
  };
}

export function buildBaseWorktreesSnapshot(
  source: Readonly<
    Record<string, MockRepoWorktreesState>
  > = buildBaseWorktreesByRepo(),
  refreshedAt = Date.now(),
): Record<string, WorkspaceGitWorktreesResult> {
  const out: Record<string, WorkspaceGitWorktreesResult> = {};
  for (const [key, bucket] of Object.entries(source)) {
    out[key] = {
      repoRoot: bucket.repoRoot,
      managedRoot: bucket.managedRoot,
      worktrees: bucket.worktrees.map((w) => ({ ...w })),
      refreshedAt,
    };
  }
  return out;
}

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
  const now = Date.now();
  const MINUTE = 60_000;
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  return [
    {
      id: "s-1",
      title: "收敛 Desktop 阶段二原生单层壳层",
      hostId: "local",
      hostName: "local-mac",
      isRemote: false,
      project: "metis",
      workspaceId: "ws-local-metis",
      cwd: "~/project/metis",
      branch: "feat/desktop-native-v2",
      isWorktree: false,
      repoRoot: "~/project/metis",
      baselineBranch: "feat/desktop-native-v2",
      status: "idle",
      unread: false,
      pinned: true,
      archived: false,
      diffStat: "+148 -22",
      updatedLabel: "2m",
      updatedAtMs: now - 2 * MINUTE,
      cwdExists: true,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      permissionPreset: "auto-edit",
      roleId: "default",
      roleName: "默认编码角色",
      onAsk: "prompt",
      sessionGrants: SAMPLE_SESSION_GRANTS.map((g) => ({ ...g })),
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
      workspaceId: "ws-nix-metis",
      cwd: "/srv/metis",
      branch: "fix/relay-keepalive",
      isWorktree: false,
      repoRoot: "/srv/metis",
      baselineBranch: "fix/relay-keepalive",
      status: "idle",
      unread: true,
      pinned: false,
      archived: false,
      diffStat: "+34 -9",
      updatedLabel: "14m",
      updatedAtMs: now - 14 * MINUTE,
      cwdExists: true,
      provider: "openai",
      model: "gpt-5.4-codex",
      permissionPreset: "default",
      roleId: "default",
      roleName: "默认编码角色",
      onAsk: "prompt",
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
      workspaceId: "ws-local-metis",
      cwd: "~/project/metis",
      branch: "main",
      status: "archived",
      unread: false,
      pinned: false,
      archived: true,
      updatedLabel: "2h",
      updatedAtMs: now - 2 * HOUR,
      archivedAtMs: now - 2 * HOUR,
      cwdExists: true,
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
      id: "acp-agy-arch-1",
      title: "归档：外部引擎 Worktree 迁移审查",
      hostId: "local",
      hostName: "local-mac",
      isRemote: false,
      project: "metis",
      cwd: "~/project/metis/.worktrees/wt-legacy-acp",
      branch: "feat/acp-archive-spike",
      isWorktree: true,
      isManagedWorktree: true,
      repoRoot: "~/project/metis",
      mainRepoRoot: "~/project/metis",
      status: "archived",
      unread: false,
      pinned: false,
      archived: true,
      updatedLabel: "3d",
      updatedAtMs: now - 3 * DAY,
      archivedAtMs: now - 3 * DAY,
      cwdExists: false,
      engineLabel: "agy",
      provider: "acp:agy",
      model: "gemini-2.5-pro",
      effort: "high",
      telemetry: makeTelemetry(
        "local-mac",
        "feat/acp-archive-spike",
        0,
        0,
        52.4,
        82,
        31,
        "62.0k",
        {
          contextUsedTokens: 62_000,
          contextWindow: 200_000,
          ttftMs: 440,
          llmMs: 9_800,
          toolMs: 1_450,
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
      workspaceId: "ws-nix-gpu",
      cwd: "/srv/gpu-worker",
      branch: "chore/tui-reconnect",
      isWorktree: true,
      repoRoot: "/srv/gpu-worker-main",
      status: "archived",
      unread: false,
      pinned: false,
      archived: true,
      updatedLabel: "14d",
      updatedAtMs: now - 14 * DAY,
      archivedAtMs: now - 14 * DAY,
      cwdExists: true,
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
    "s-arch-1": [
      {
        id: "m-arch-11",
        seq: 1,
        role: "user",
        timestamp: "08:10",
        content: "校验协议契约脚本是否覆盖 `dsh-adapter` 边界检查。",
      },
      {
        id: "m-arch-12",
        seq: 2,
        role: "assistant",
        timestamp: "08:11",
        elapsedMs: 4_120,
        content:
          "已核对 `scripts/verify-contract.mjs`，所有 `@deepseek-ai/dsh*` 导入均被限制在 `packages/dsh-adapter` 内。",
      },
    ],
    "acp-agy-arch-1": [
      {
        id: "acp-u-acp-agy-arch-1-1",
        seq: 1,
        role: "user",
        timestamp: "16:20",
        content: "梳理外部引擎会话在删除 Worktree 后的归档保留与只读回看策略。",
      },
      {
        id: "acp-a-acp-agy-arch-1-2",
        seq: 2,
        role: "assistant",
        timestamp: "16:21",
        elapsedMs: 5_340,
        content:
          "已完成迁移审查：删除 Worktree 前调用 `sessions.archive` 释放目录句柄并持久化完整对话记录，删除后标记 `cwdExists: false` 以仅允许只读回看或永久删除。",
      },
    ],
  };
}

export const MOCK_DSH_COMMANDS: readonly SlashCommandDescriptor[] = [
  ...FALLBACK_METIS_PLATFORM_COMMANDS,
  {
    name: "goal",
    description: "设定或更新当前会话的阶段性目标",
    source: "engine",
    aliases: ["目标"],
    inputHint: "<目标描述>",
    executionKind: "action",
  },
  {
    name: "feedback",
    description: "向当前引擎提交本次交互反馈",
    source: "engine",
    aliases: ["反馈"],
    inputHint: "<反馈内容>",
    executionKind: "action",
  },
];

export const MOCK_ACP_COMMANDS: readonly SlashCommandDescriptor[] = [
  ...FALLBACK_METIS_PLATFORM_COMMANDS,
  {
    name: "review",
    description: "审查当前工作区改动与潜在回归风险",
    source: "engine",
    inputHint: "[路径或范围]",
    executionKind: "prompt",
  },
  {
    name: "skill:doc-maintenance",
    description: "检查文档结构、术语与链接一致性",
    source: "skill",
    executionKind: "prompt",
  },
];

export function mockCommandsForSession(
  session: Pick<SessionItem, "id" | "provider">,
  fallbackProvider?: string,
): readonly SlashCommandDescriptor[] {
  const effectiveProvider = session.provider ?? fallbackProvider;
  const isAcp =
    session.id.startsWith("acp-") ||
    Boolean(effectiveProvider && effectiveProvider.startsWith("acp:"));
  return isAcp ? MOCK_ACP_COMMANDS : MOCK_DSH_COMMANDS;
}

export function buildFixtureSnapshot(fixture: FixtureName): DesktopSnapshot {
  const initialSessions = baseSessions();
  const initialActive = initialSessions.find((s) => s.id === "s-1");
  const snap: DesktopSnapshot = {
    fixture,
    isLiveMode: false,
    bootStatus: "ready",
    hostHydrationByNode: {},
    historyStatusBySession: {},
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
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    rolesByNode: {
      local: DEFAULT_MOCK_ROLES.map((r) => ({ ...r })),
      "nix-home": DEFAULT_MOCK_ROLES.map((r) => ({ ...r })),
    },
    permissionsBaselineByNode: {
      local: structuredClone(DEFAULT_MOCK_PERMISSIONS_BASELINE),
      "nix-home": structuredClone(DEFAULT_MOCK_PERMISSIONS_BASELINE),
    },
    envSettingsByNode: {
      local: buildMockEnvSettings("local"),
      "nix-home": buildMockEnvSettings("nix-home"),
    },
    activeProvider: "anthropic",
    lastError: null,
    sessionErrorsBySession: {},
    scopedErrors: [],
    hubError: null,
    hosts: BASE_HOSTS.map((h) => ({
      ...h,
      projects: [...h.projects],
      ...(h.workspaceEntries
        ? { workspaceEntries: h.workspaceEntries.map((e) => ({ ...e })) }
        : {}),
    })),
    sessions: initialSessions,
    draftSession: null,
    activeSessionId: "s-1",
    activeWorkspace: initialActive
      ? {
          hostId: initialActive.hostId,
          project: initialActive.project,
          cwd: initialActive.cwd,
        }
      : null,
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
    deviceId: "metis-0a:1b:2c:3d:4e:5f",
    deviceLabel: "Demo Desktop",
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
    gitStatusByCwd: buildBaseGitStatusByCwd(),
    worktreesByRepo: buildBaseWorktreesSnapshot(),
    commandsBySessionKey: {},
    lastUndoArchive: null,
  };

  const commandsMap: Record<string, readonly SlashCommandDescriptor[]> = {};
  for (const s of snap.sessions) {
    commandsMap[slashCommandCacheKeyForSession(s, snap.activeProvider)] = [
      ...mockCommandsForSession(s, snap.activeProvider),
    ];
  }
  snap.commandsBySessionKey = commandsMap;
  snap.hostHydrationByNode = Object.fromEntries(
    snap.hosts.map((h) => [
      h.id,
      {
        tier1: "ready" as const,
        tier2: "ready" as const,
        workspacesLoaded: true,
        sessionsLoaded: true,
        modelsLoaded: true,
      },
    ]),
  );
  snap.historyStatusBySession = Object.fromEntries(
    snap.sessions.map((s) => [s.id, "ready" as const]),
  );
  snap.workByNode = buildMockWorkByNode(fixture);

  if (fixture === "empty" || fixture === "hydrating") {
    snap.sessions = [];
    snap.activeSessionId = null;
    snap.activeWorkspace = null;
    snap.messagesBySession = {};
    if (fixture === "hydrating") {
      snap.rolesByNode = {};
      snap.permissionsBaselineByNode = {};
      snap.envSettingsByNode = {};
    }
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
    const offlineHost = snap.hosts[1];
    if (offlineHost) {
      offlineHost.status = "offline";
      if (offlineHost.workspaceEntries) {
        (
          offlineHost as { workspaceEntries?: readonly WorkspaceEntry[] }
        ).workspaceEntries = offlineHost.workspaceEntries.map((entry) => {
          const { pathExists: _drop, ...rest } = entry;
          return rest;
        });
      }
    }
    snap.activeSessionId = "s-2";
  }
  return snap;
}
