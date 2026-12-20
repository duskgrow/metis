import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { MetisNodeHandle } from "@metis/dsh-adapter";
import {
  DesktopConfigStore,
  METIS_IPC_CHANNELS,
  buildDesktopNodeList,
  registerNativeIpc,
  type DesktopSnapshot as MainDesktopSnapshot,
  type NativeIpcMain,
} from "../dist/main.js";
import {
  fetchHostFilesViaHttp,
  fetchWorkspaceFilesViaHttp,
  readHostFileViaHttp,
} from "../dist/node-rpc-helpers.js";
import type {
  DesktopSnapshot,
  SessionItem,
  ToolCallItem,
} from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith(".css") &&
      context.parentURL?.includes("/renderer/")
    ) {
      return {
        url: "data:text/javascript,export default {};",
        shortCircuit: true,
      };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(`${specifier}${ext}`, context.parentURL);
        if (existsSync(fileURLToPath(candidate))) {
          return {
            url: pathToFileURL(fileURLToPath(candidate)).href,
            shortCircuit: true,
          };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const compiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return {
        format: "module",
        source: compiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { formatUserError } = await import(
  "../renderer/bridge/error-messages.ts"
);
const { normalizeWorkspaceFiles } = await import(
  "../renderer/bridge/dsh-normalizers.ts"
);
const {
  findContainingAdditionalDirectory,
  parseInlineCodeFileRef,
  parseUserPathInput,
  resolveFileRefForWorkspace,
} = await import("../renderer/bridge/path-utils.ts");
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const {
  FilesView,
  buildFocusedFileTarget,
  createFileSnippetAttachment,
  planFilesSilentRevalidation,
} = await import("../renderer/components/FilesView.tsx");
const { ArtifactsPane } = await import(
  "../renderer/components/ArtifactsPane.tsx"
);
const {
  ToolTimeline,
  extractPrimaryToolFileRef,
  tokenizeToolIoFileRefs,
} = await import("../renderer/components/ToolTimeline.tsx");
const { AssistantBlocks } = await import(
  "../renderer/components/AssistantBlocks.tsx"
);
const { WorktreePickerPopover } = await import(
  "../renderer/components/WorktreePickerPopover.tsx"
);
const { createDesktopCommands } = await import(
  "../renderer/useDesktopCommands.ts"
);

function makeBaseSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: "sess-1",
    title: "External File Test",
    hostId: "remote-1",
    hostName: "gpu-box",
    isRemote: true,
    project: "metis",
    cwd: "/srv/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    model: "deepseek-chat",
    telemetry: {
      hostName: "gpu-box",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "0",
    },
    ...overrides,
  };
}

function makeFakeIpcMain() {
  const handlers = new Map<
    string,
    (_event: unknown, ...args: unknown[]) => unknown
  >();
  const ipcMain: NativeIpcMain = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
  const invoke = async <T = unknown>(
    channel: string,
    payload?: unknown,
  ): Promise<T> => {
    const fn = handlers.get(channel);
    assert.ok(fn, `expected IPC handler for ${channel}`);
    return (await fn({}, payload)) as T;
  };
  return { ipcMain, invoke };
}

test("path-utils: parseUserPathInput, tilde/system inline refs, and findContainingAdditionalDirectory", () => {
  // User-entered paths with spaces, quotes, tilde, file://, trailing slash, line ranges
  assert.deepEqual(parseUserPathInput('"/Users/alice/My Project/notes.md:12-20"'), {
    rawPath: "/Users/alice/My Project/notes.md",
    startLine: 12,
    endLine: 20,
    isExplicitDir: false,
  });
  assert.deepEqual(parseUserPathInput("~/.metis/config.json#L5"), {
    rawPath: "~/.metis/config.json",
    startLine: 5,
    isExplicitDir: false,
  });
  assert.deepEqual(parseUserPathInput("~"), {
    rawPath: "~",
    isExplicitDir: true,
  });
  assert.deepEqual(parseUserPathInput("/etc/nginx/"), {
    rawPath: "/etc/nginx/",
    isExplicitDir: true,
  });
  assert.deepEqual(parseUserPathInput("file:///tmp/demo%20file.txt#L3-L9"), {
    rawPath: "/tmp/demo file.txt",
    startLine: 3,
    endLine: 9,
    isExplicitDir: false,
  });
  assert.equal(parseUserPathInput("https://example.com/a.ts"), null);
  assert.equal(parseUserPathInput("javascript:alert(1)"), null);
  assert.equal(parseUserPathInput("data:text/plain,hi"), null);

  // Extended inline code refs: dotfiles & system files with rooted paths
  assert.deepEqual(parseInlineCodeFileRef("~/.bashrc"), {
    rawPath: "~/.bashrc",
  });
  assert.deepEqual(parseInlineCodeFileRef("/etc/hosts:2"), {
    rawPath: "/etc/hosts",
    startLine: 2,
  });
  assert.deepEqual(parseInlineCodeFileRef("~/.ssh/config"), {
    rawPath: "~/.ssh/config",
  });
  assert.deepEqual(resolveFileRefForWorkspace("~", "/srv/metis"), {
    kind: "external",
    localPath: "~",
  });

  // Additional directory matching (longest match, no sibling-prefix trap)
  const addDirs = ["/srv/docs", "/srv/docs/specs", "/var/log"];
  assert.equal(
    findContainingAdditionalDirectory("/srv/docs/specs/rfc.md", addDirs),
    "/srv/docs/specs",
  );
  assert.equal(
    findContainingAdditionalDirectory("/srv/docs/readme.md", addDirs),
    "/srv/docs",
  );
  assert.equal(
    findContainingAdditionalDirectory("/srv/docs-other/readme.md", addDirs),
    null,
  );
});

test("error-messages: formatUserError returns friendly Chinese messages for external/host file error codes", () => {
  assert.match(formatUserError("PATH_OUTSIDE_WORKSPACE"), /工作区之外/);
  assert.match(formatUserError("PERMISSION_DENIED"), /没有权限/);
  assert.match(formatUserError("NOT_A_FILE"), /普通文件/);
  assert.match(formatUserError("NOT_A_DIRECTORY"), /不是目录/);
  assert.match(formatUserError("INVALID_PATH"), /路径格式无效/);
  assert.match(formatUserError("MISSING_PATH"), /请输入/);
  assert.match(formatUserError("host-file/not-found"), /文件不存在/);
  assert.match(formatUserError("host-files/not-found"), /目录不存在/);
  assert.match(formatUserError("SYMLINK_LOOP"), /符号链接/);
  assert.match(formatUserError("LOCAL_ONLY"), /仅支持本机/);
});

test("native-ipc: workspacesPickFile enforces local-private only, host file channels route via nodeRpc, and viewOpenExternal still blocks file:", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-ext-ipc-"));
  try {
    const configStore = new DesktopConfigStore(join(dir, "desktop.json"));
    const cfg = configStore.loadOrInit();
    const snapshot: MainDesktopSnapshot = {
      deviceId: cfg.deviceId,
      deviceLabel: cfg.deviceLabel,
      publicKeyPem: cfg.publicKeyPem,
      hubConnected: false,
      activeNodeId: "local-private",
      nodes: buildDesktopNodeList({
        config: cfg,
        localState: {
          phase: "ready",
          originUrl: "http://127.0.0.1:4781",
          authenticatedUrl: "http://127.0.0.1:4781/?token=secret",
        },
        hubNodes: [],
        directNodes: [],
      }),
    };
    const { ipcMain, invoke } = makeFakeIpcMain();
    const rpcCalls: Array<{ nodeId: string; method: string; params: unknown }> = [];
    const pickCalls: Array<{ defaultPath?: string; title?: string }> = [];

    const handle = registerNativeIpc({
      ipcMain,
      configStore,
      getSnapshot: () => snapshot,
      refreshNodes: async () => {},
      pickLocalFile: async (opts) => {
        pickCalls.push(opts);
        return "/home/dev/outside.txt";
      },
      nodeRpc: {
        async call<T>(nodeId: string, method: string, params: unknown) {
          rpcCalls.push({ nodeId, method, params });
          return { ok: true, data: { ok: true } as T };
        },
      },
    });

    try {
      // Local pickFile succeeds
      const localPick = await invoke<{ ok: boolean; data?: { path: string | null } }>(
        METIS_IPC_CHANNELS.workspacesPickFile,
        { nodeId: "local-private", defaultPath: "/home/dev", title: "选择文件" },
      );
      assert.equal(localPick.ok, true);
      assert.equal(localPick.data?.path, "/home/dev/outside.txt");
      assert.deepEqual(pickCalls, [{ defaultPath: "/home/dev", title: "选择文件" }]);

      // Remote pickFile is rejected with LOCAL_ONLY
      const remotePick = await invoke<{ ok: boolean; code?: string }>(
        METIS_IPC_CHANNELS.workspacesPickFile,
        { nodeId: "hub:gpu" },
      );
      assert.equal(remotePick.ok, false);
      assert.equal(remotePick.code, "LOCAL_ONLY");

      // Host file channels route via nodeRpc
      const readRes = await invoke<{ ok: boolean }>(
        METIS_IPC_CHANNELS.workspaceReadHostFile,
        { nodeId: "hub:gpu", path: "/etc/hosts", startLine: 1, endLine: 10 },
      );
      assert.equal(readRes.ok, true);
      const listRes = await invoke<{ ok: boolean }>(
        METIS_IPC_CHANNELS.workspaceHostFiles,
        { nodeId: "hub:gpu", dir: "~" },
      );
      assert.equal(listRes.ok, true);
      assert.equal(rpcCalls[0]?.method, "workspace:readHostFile");
      assert.equal(rpcCalls[1]?.method, "workspace:hostFiles");

      // view:openExternal security boundary MUST remain intact
      const blockedFileUrl = await invoke<{ ok: boolean; code?: string }>(
        METIS_IPC_CHANNELS.viewOpenExternal,
        { url: "file:///etc/passwd" },
      );
      assert.equal(blockedFileUrl.ok, false);
      assert.equal(blockedFileUrl.code, "UNSAFE_URL");
    } finally {
      handle.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node-rpc-helpers: host-file/host-files forward queries, includeExternalSymlinks opt-in works, and HTTP 404 falls back gracefully for older remote nodes", async () => {
  const fetchedUrls: string[] = [];

  // 1. Modern server with /api/metis/host-file, /api/metis/host-files, and includeExternalSymlinks
  const modernHandle = {
    async fetchJson<T>(url: string): Promise<T> {
      fetchedUrls.push(url);
      if (url.startsWith("/api/metis/workspace-files")) {
        return { path: "", entries: [], truncated: false } as T;
      }
      if (url.startsWith("/api/metis/host-file?")) {
        return {
          path: "/home/alice/.metis/config.json",
          parentDir: "/home/alice/.metis",
          text: '{"ok":true}\n',
          binary: false,
          truncated: false,
          totalLines: 1,
          lines: 1,
          startLine: 1,
          endLine: 1,
          eof: true,
          size: 12,
        } as T;
      }
      if (url.startsWith("/api/metis/host-files")) {
        return {
          dir: "/home/alice",
          parentDir: "/home",
          home: "/home/alice",
          entries: [{ name: "notes.md", path: "/home/alice/notes.md", type: "file", size: 42 }],
          truncated: false,
        } as T;
      }
      throw new Error(`Unexpected url: ${url}`);
    },
  } as unknown as MetisNodeHandle;

  await fetchWorkspaceFilesViaHttp(modernHandle, "/srv/app", "", {
    includeExternalSymlinks: true,
  });
  assert.ok(fetchedUrls[0]?.includes("includeExternalSymlinks=1"));

  const hostFile = await readHostFileViaHttp(modernHandle, "~/.metis/config.json", {
    startLine: 1,
    endLine: 10,
  });
  assert.equal(hostFile.path, "/home/alice/.metis/config.json");
  assert.equal(hostFile.parentDir, "/home/alice/.metis");

  const hostFiles = await fetchHostFilesViaHttp(modernHandle, "~");
  assert.equal(hostFiles.dir, "/home/alice");
  assert.equal(hostFiles.entries.length, 1);

  // 2. Older remote node (HTTP 404 on /api/metis/host-file & host-files) falls back to workspace-file / workspace-files
  const legacyUrls: string[] = [];
  const legacyHandle = {
    async fetchJson<T>(url: string): Promise<T> {
      legacyUrls.push(url);
      if (url.startsWith("/api/metis/host-file") || url.startsWith("/api/metis/host-files")) {
        throw new Error("fetchJson failed with HTTP 404: Not Found");
      }
      if (url.startsWith("/api/metis/workspace-file?")) {
        return {
          path: "hosts",
          text: "127.0.0.1 localhost\n",
          binary: false,
          truncated: false,
          totalLines: 1,
          lines: 1,
          startLine: 1,
          endLine: 1,
          eof: true,
          size: 20,
        } as T;
      }
      if (url.startsWith("/api/metis/workspace-files?")) {
        return {
          path: "",
          entries: [{ name: "hosts", path: "hosts", type: "file", size: 20 }],
          truncated: false,
        } as T;
      }
      throw new Error(`Unexpected legacy url: ${url}`);
    },
  } as unknown as MetisNodeHandle;

  const fallbackFile = await readHostFileViaHttp(legacyHandle, "/etc/hosts");
  assert.equal(fallbackFile.path, "/etc/hosts");
  assert.equal(fallbackFile.parentDir, "/etc");
  assert.equal(fallbackFile.text, "127.0.0.1 localhost\n");
  assert.ok(
    legacyUrls.some((u) =>
      u.startsWith("/api/metis/workspace-file?cwd=%2Fetc&path=hosts"),
    ),
  );

  const fallbackDir = await fetchHostFilesViaHttp(legacyHandle, "/etc");
  assert.equal(fallbackDir.dir, "/etc");
  assert.equal(fallbackDir.parentDir, "/");
  assert.equal(fallbackDir.entries[0]?.path, "/etc/hosts");

  // Older remote node with ~ path surfaces friendly HOST_FILE_UNSUPPORTED error
  await assert.rejects(
    () => readHostFileViaHttp(legacyHandle, "~/.bashrc"),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string }).code === "HOST_FILE_UNSUPPORTED" &&
      /版本过旧/.test(err.message),
  );

  // 3. Modern node genuine 404 (host-file/not-found) does NOT trigger fallback
  let notFoundFallbackCalled = false;
  const notFoundHandle = {
    async fetchJson(): Promise<never> {
      if (notFoundFallbackCalled) {
        throw new Error("fallback should not be called");
      }
      notFoundFallbackCalled = true;
      throw new Error(
        'fetchJson failed with HTTP 404: {"ok":false,"code":"NOT_FOUND","error":"host-file/not-found"}',
      );
    },
  } as unknown as MetisNodeHandle;

  await assert.rejects(
    () => readHostFileViaHttp(notFoundHandle, "/etc/definitely-missing"),
    /host-file\/not-found/,
  );
});

test("FilesView helpers: buildFocusedFileTarget opens external paths inline on local/remote, attachment jump & snippet preserve canonical path, and normalizeWorkspaceFiles preserves externalSymlink", () => {
  // Workspace path vs external path
  assert.deepEqual(
    buildFocusedFileTarget(
      { rawPath: "/srv/metis/src/index.ts", startLine: 10, endLine: 15 },
      "/srv/metis",
      1,
    ),
    { path: "src/index.ts", startLine: 10, endLine: 15, nonce: 1 },
  );
  assert.deepEqual(
    buildFocusedFileTarget(
      { rawPath: "/etc/hosts", startLine: 2, endLine: 4 },
      "/srv/metis",
      2,
    ),
    { path: "/etc/hosts", external: true, startLine: 2, endLine: 4, nonce: 2 },
  );
  assert.deepEqual(
    buildFocusedFileTarget(
      { rawPath: "~/.metis/config.json", startLine: 7 },
      "/srv/metis",
      3,
    ),
    {
      path: "~/.metis/config.json",
      external: true,
      startLine: 7,
      nonce: 3,
    },
  );

  // Quoting lines from an external file preserves full canonical path
  const snippet = createFileSnippetAttachment(
    "/home/alice/.metis/config.json",
    ["{", '  "version": 1', "}"],
    1,
    2,
  );
  assert.equal(snippet.filePath, "/home/alice/.metis/config.json");
  assert.equal(snippet.label, "config.json:1–2");
  assert.equal(snippet.detail, "/home/alice/.metis/config.json:1-2");

  // Silent workspace revalidation ignores external FocusedFileTarget
  const plan = planFilesSilentRevalidation({
    expanded: { src: true },
    selectedPath: null,
    focusedFileTarget: { path: "/etc/hosts", external: true, nonce: 9 },
    handledJumpNonce: null,
  });
  assert.deepEqual(plan.expandedPaths, ["src"]);
  assert.equal(plan.filePathToRead, null);

  // normalizeWorkspaceFiles preserves externalSymlink + resolvedPath metadata
  const nodes = normalizeWorkspaceFiles({
    path: "",
    entries: [
      {
        name: "shared.md",
        path: "shared.md",
        type: "file",
        externalSymlink: true,
        resolvedPath: "/opt/shared/shared.md",
      },
    ],
  });
  assert.equal(nodes[0]?.externalSymlink, true);
  assert.equal(nodes[0]?.resolvedPath, "/opt/shared/shared.md");
});

test("Desktop UI wiring: ArtifactsPane, ToolTimeline, AssistantBlocks, FilesView root switcher, WorktreePickerPopover, and Command Registry", () => {
  const wrapBridge = (bridge: unknown, child: React.ReactElement) =>
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge: bridge as never,
          snapshot: null,
          theme: "dark",
          setTheme: () => {},
        },
      },
      child,
    );

  // 1. ArtifactsPane wires onOpenFile into MarkdownBody
  const artifactHtml = renderToStaticMarkup(
    wrapBridge(
      {},
      React.createElement(ArtifactsPane, {
        sessionId: "sess-1",
        artifacts: [
          {
            id: "a1",
            sessionId: "sess-1",
            title: "Plan",
            relativePath: "plan.md",
            kind: "markdown",
            bytes: 120,
            updatedAtMs: 1000,
            revision: "r1",
            source: "agy_brain",
          },
        ],
        wide: true,
        active: true,
        initialContent: {
          artifact: {
            id: "a1",
            sessionId: "sess-1",
            title: "Plan",
            relativePath: "plan.md",
            kind: "markdown",
            bytes: 120,
            updatedAtMs: 1000,
            revision: "r1",
            source: "agy_brain",
          },
          content:
            "Inspect `/etc/hosts:1` and [Config](file:///home/dev/.metis/config.json#L4).",
          truncated: false,
        },
        onOpenFile: () => {},
      }),
    ),
  );
  assert.ok(artifactHtml.includes('data-file-ref="/etc/hosts"'));
  assert.ok(artifactHtml.includes('data-file-ref="/home/dev/.metis/config.json"'));

  // 2. ToolTimeline file ref extraction & conservative tokenization
  assert.deepEqual(
    extractPrimaryToolFileRef({
      summary: "read file",
      inputPreview: JSON.stringify({
        Path: "/home/dev/.metis/config.json",
        StartLine: 5,
        EndLine: 15,
      }),
    }),
    { rawPath: "/home/dev/.metis/config.json", startLine: 5, endLine: 15 },
  );
  assert.deepEqual(
    extractPrimaryToolFileRef({
      summary: "Read ~/.bashrc",
      inputPreview: undefined,
    }),
    { rawPath: "~/.bashrc" },
  );
  assert.equal(
    extractPrimaryToolFileRef({
      summary: "pnpm run ci --no-emit 1.2.3",
      inputPreview: '{"command":"git status --short"}',
    }),
    null,
  );

  const ioSegs = tokenizeToolIoFileRefs(
    '{"file_path":"/etc/hosts"}\nError at src/app.ts:42 and https://example.com/a.ts --flag',
  );
  const ioRefs = ioSegs.filter((s) => s.ref).map((s) => s.ref?.rawPath);
  assert.deepEqual(ioRefs, ["/etc/hosts", "src/app.ts"]);

  // AssistantBlocks threads onOpenFile into ToolTimeline
  const tool: ToolCallItem = {
    id: "t1",
    name: "read_file",
    summary: "Read /etc/hosts",
    status: "error",
    durationMs: 12,
    inputPreview: '{"file_path":"/etc/hosts"}',
    outputPreview: "Line match at src/index.ts:9",
  };
  const blocksHtml = renderToStaticMarkup(
    wrapBridge(
      {},
      React.createElement(AssistantBlocks, {
        msg: {
          id: "m1",
          seq: 1,
          role: "assistant",
          content: "",
          timestamp: "12:00",
          blocks: [{ kind: "tools", tools: [tool] }],
        },
        density: "comfortable",
        onOpenFile: () => {},
      }),
    ),
  );
  assert.ok(blocksHtml.includes('data-testid="tool-file-link"'));
  assert.ok(blocksHtml.includes('data-file-ref="/etc/hosts"'));
  assert.ok(blocksHtml.includes('class="tool-io-file-link mono"'));
  assert.ok(blocksHtml.includes('data-file-ref="src/index.ts"'));

  // 3. FilesView renders empty-workspace external path button and root switcher + open-path trigger
  const hostCapableBridge = {
    getWorkspaceFiles: async () => [],
    readHostFile: async () => ({ ok: false, error: "not-found" }),
    listHostFiles: async () => null,
    pickFile: async () => null,
  };
  const emptyFilesHtml = renderToStaticMarkup(
    wrapBridge(
      hostCapableBridge,
      React.createElement(FilesView, {
        nodeId: "remote-1",
        workspaceId: "",
        active: true,
      }),
    ),
  );
  assert.ok(emptyFilesHtml.includes('data-testid="files-empty-open-path"'));

  const workspaceFilesHtml = renderToStaticMarkup(
    wrapBridge(
      hostCapableBridge,
      React.createElement(FilesView, {
        nodeId: "local-private",
        workspaceId: "ws-1",
        cwd: "/srv/project",
        additionalDirectories: ["/srv/shared-docs", "/opt/configs"],
        isLocalHost: true,
        active: true,
      }),
    ),
  );
  assert.ok(workspaceFilesHtml.includes('data-testid="files-open-path-trigger"'));
  assert.ok(workspaceFilesHtml.includes('data-testid="files-root-switcher"'));
  assert.ok(workspaceFilesHtml.includes("/srv/shared-docs"));
  assert.ok(workspaceFilesHtml.includes("/opt/configs"));

  // 4. WorktreePickerPopover renders clickable additionalDirectories rows when onBrowseDirectory is provided
  const sessionWithExtraDirs = makeBaseSession({
    additionalDirectories: ["/srv/shared-docs", "/opt/configs"],
  });
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = undefined;
  let wtHtml = "";
  try {
    wtHtml = renderToStaticMarkup(
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(WorktreePickerPopover, {
          session: sessionWithExtraDirs,
          allSessions: [sessionWithExtraDirs],
          placement: "down",
          isDraft: false,
          hostOffline: false,
          isBusy: false,
          isArchived: false,
          onClose: () => {},
          onSelectDraftGit: () => {},
          onCreateSessionInWorktree: () => {},
          onCopyPath: () => {},
          onOpenDir: () => {},
          onBrowseDirectory: () => {},
          onRefreshWorktrees: () => {},
        }),
      ),
    );
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }
  assert.ok(wtHtml.includes('data-testid="worktree-popover-extra-dir-btn"'));
  assert.ok(wtHtml.includes('data-dir-path="/srv/shared-docs"'));

  // 5. Command Registry registers "打开外部文件 / 路径…" and calls openExternalFile
  let openedExternal = false;
  const cmds = createDesktopCommands(
    {
      current: {
        bridge: {} as never,
        snapshot: { hosts: [], sessions: [] } as unknown as DesktopSnapshot,
        activeSession: null,
        activeNodeId: "local-private",
        activeWorkspaceId: "",
        primaryTab: "sessions",
        sidebarOpen: true,
        diffPanelOpen: false,
        terminalOpen: false,
        composerTextareaRef: { current: null },
        setPrimaryTab: () => {},
        setSidebarOpen: () => {},
        setDiffPanelOpen: () => {},
        setInspectorFullWidth: () => {},
        setTerminalOpen: () => {},
        toggleCommandPalette: () => {},
        openSettings: () => {},
        toggleSettings: () => {},
        toggleShortcutSheet: () => {},
        focusNextAttention: () => {},
        openExternalFile: () => {
          openedExternal = true;
        },
        kb: { focusRegion: () => {} } as never,
      },
    },
    {
      hasActiveSession: false,
      hasActiveGitSession: false,
      isActiveWorktreeSession: false,
      hasThemeToggle: true,
    },
  );
  const openExtCmd = cmds.find((c) => c.id === "files.open-external-path");
  assert.ok(openExtCmd, "expected files.open-external-path command");
  openExtCmd.run();
  assert.equal(openedExternal, true);
});
