import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DARK_TITLEBAR_SYMBOL,
  DARK_WINDOW_BG,
  DesktopConfigStore,
  LIGHT_TITLEBAR_SYMBOL,
  LIGHT_WINDOW_BG,
  METIS_IPC_CHANNELS,
  StreamCoalescer,
  TITLEBAR_HEIGHT,
  buildDesktopNodeList,
  launchNativeDesktopWindow,
  registerNativeIpc,
  resolveDesktopAppIconPath,
  resolveDesktopUiMode,
  resolveWindowBackgroundColor,
  resolveWindowChromeColors,
  toPublicDesktopSnapshot,
  type DesktopPublicConfig,
  type DesktopPublicSnapshot,
  type DesktopSnapshot,
  type DesktopTheme,
  type HostMutationResult,
  type NativeBrowserWindowLike,
  type NativeIpcMain,
  type NativeThemeLike,
  type StreamEventBatch,
  type WindowTitleBarOverlay,
} from "../dist/main.js";

function createFakeTimerDriver() {
  let nextId = 1;
  const pending = new Map<number, { delayMs: number; fn: () => void }>();
  const cancelled: number[] = [];
  return {
    pending,
    cancelled,
    schedule(fn: () => void, delayMs: number): number {
      const id = nextId++;
      pending.set(id, { delayMs, fn });
      return id;
    },
    cancel(handle: unknown): void {
      if (pending.delete(handle as number)) cancelled.push(handle as number);
    },
    runNext(): boolean {
      const first = pending.entries().next();
      if (first.done) return false;
      pending.delete(first.value[0]);
      first.value[1].fn();
      return true;
    },
  };
}

function createFakeIpcMain() {
  const handlers = new Map<
    string,
    (_event: unknown, ...args: unknown[]) => unknown
  >();
  const removed: string[] = [];
  const ipcMain: NativeIpcMain = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      if (handlers.delete(channel)) removed.push(channel);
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
  return { ipcMain, handlers, removed, invoke };
}

function makeSnapshot(configStore: DesktopConfigStore): DesktopSnapshot {
  const cfg = configStore.loadOrInit();
  return {
    deviceId: cfg.deviceId,
    deviceLabel: cfg.deviceLabel,
    publicKeyPem: cfg.publicKeyPem,
    hubUrl: cfg.hubUrl,
    hubConnected: false,
    activeNodeId: cfg.lastActiveNodeId,
    nodes: buildDesktopNodeList({
      config: cfg,
      localState: {
        phase: "ready",
        originUrl: "http://127.0.0.1:4781",
        authenticatedUrl: "http://127.0.0.1:4781/?token=secret-local-token",
      },
      hubNodes: [],
    }),
  };
}

test("resolveDesktopUiMode returns native and StreamCoalescer batches/flushes deterministically", () => {
  for (const env of [
    {},
    { METIS_DESKTOP_UI: "legacy" },
    { METIS_DESKTOP_LEGACY_SHELL: "1" },
  ]) {
    assert.equal(resolveDesktopUiMode(env), "native");
  }
  const timers = createFakeTimerDriver();
  const batches: Array<readonly string[]> = [];
  const coalescer = new StreamCoalescer<string>({
    windowMs: 16,
    schedule: timers.schedule,
    cancel: timers.cancel,
    onFlush: (events) => batches.push(events),
  });
  coalescer.push("a");
  coalescer.pushMany(["b", "c"]);
  assert.equal(timers.pending.values().next().value?.delayMs, 16);
  assert.equal(timers.runNext(), true);
  assert.deepEqual(batches, [["a", "b", "c"]]);
  coalescer.push("d");
  coalescer.flush();
  assert.equal(timers.cancelled.length, 1);
  coalescer.push("e");
  coalescer.dispose();
  assert.equal(coalescer.isDisposed, true);
  assert.deepEqual(batches, [["a", "b", "c"], ["d"], ["e"]]);
  coalescer.push("f");
  assert.equal(coalescer.pendingCount, 0);
});

test("registerNativeIpc wires all channels, protects secrets, handles zoom/hosts, and delegates RPCs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-native-ipc-"));
  try {
    const configStore = new DesktopConfigStore(
      join(dir, "desktop-config.json"),
    );
    const initial = configStore.update({
      directNodes: [
        { id: "lab", name: "Lab Box", url: "http://10.0.0.5:4781" },
      ],
    });
    const fakeIpc = createFakeIpcMain();
    const timers = createFakeTimerDriver();
    const streamBatches: StreamEventBatch[] = [];
    const appliedZooms: number[] = [];
    const appliedThemes: DesktopTheme[] = [];
    const openedPaths: string[] = [];
    let openPathResult: string | Error = "";
    let refreshCount = 0;
    const getSnapshot = () => makeSnapshot(configStore);

    const handle = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore,
      getSnapshot,
      refreshNodes: async () => {
        refreshCount += 1;
      },
      applyZoomFactor: (z) => appliedZooms.push(z),
      applyTheme: (t) => appliedThemes.push(t),
      openLocalPath: async (p) => {
        openedPaths.push(p);
        if (openPathResult instanceof Error) throw openPathResult;
        return openPathResult;
      },
      sendStreamBatch: (batch) => streamBatches.push(batch),
      schedule: timers.schedule,
      cancel: timers.cancel,
      now: () => 1_700_000_000_000,
    });

    const expectedInvoke = Object.values(METIS_IPC_CHANNELS).filter(
      (ch) => ch !== METIS_IPC_CHANNELS.streamBatch,
    );
    assert.equal(fakeIpc.handlers.size, expectedInvoke.length);
    for (const ch of expectedInvoke) assert.ok(fakeIpc.handlers.has(ch));

    const snapRes = await fakeIpc.invoke<{
      ok: boolean;
      data?: DesktopPublicSnapshot;
    }>(METIS_IPC_CHANNELS.workbenchSnapshot);
    assert.equal(snapRes.ok, true);
    assert.equal(snapRes.data?.deviceId, initial.deviceId);
    assert.equal(
      snapRes.data?.nodes.every((n) => !("authenticatedUrl" in n)),
      true,
    );
    assert.equal(
      JSON.stringify(snapRes.data).includes("secret-local-token"),
      false,
    );
    assert.equal(
      toPublicDesktopSnapshot(getSnapshot()).nodes.every(
        (n) => !("authenticatedUrl" in n),
      ),
      true,
    );

    const cfgRes = await fakeIpc.invoke<{
      ok: boolean;
      data?: DesktopPublicConfig;
    }>(METIS_IPC_CHANNELS.configGet);
    assert.equal(cfgRes.ok, true);
    assert.equal("privateKeyPem" in (cfgRes.data ?? {}), false);
    assert.equal(cfgRes.data?.zoomFactor, 1);

    const updRes = await fakeIpc.invoke<{
      ok: boolean;
      data?: DesktopPublicConfig;
    }>(METIS_IPC_CHANNELS.configUpdate, {
      hubUrl: "https://hub.example.com",
      theme: "light",
      defaultDensity: "compact",
      effortByModel: { "deepseek/r1": "high" },
    });
    assert.equal(updRes.ok, true);
    assert.equal(updRes.data?.theme, "light");
    assert.equal(updRes.data?.defaultDensity, "compact");
    assert.deepEqual(updRes.data?.effortByModel, { "deepseek/r1": "high" });
    assert.deepEqual(appliedThemes, ["light"]);
    await fakeIpc.invoke(METIS_IPC_CHANNELS.configUpdate, {
      deviceLabel: "Renamed Box",
    });
    assert.deepEqual(appliedThemes, ["light"]);

    assert.deepEqual(
      await fakeIpc.invoke(
        METIS_IPC_CHANNELS.workspacesOpenPath,
        "  /tmp/workspace  ",
      ),
      { ok: true, data: { path: "/tmp/workspace" } },
    );
    assert.deepEqual(openedPaths, ["/tmp/workspace"]);
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.workspacesOpenPath, "   "),
      { ok: false, error: "invalid_path", code: "INVALID_REQUEST" },
    );
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.workspacesOpenPath, {
        path: "/tmp",
      }),
      { ok: false, error: "invalid_path", code: "INVALID_REQUEST" },
    );
    openPathResult = "No such directory";
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.workspacesOpenPath, "/missing"),
      { ok: false, error: "No such directory", code: "OPEN_PATH_FAILED" },
    );
    openPathResult = new Error("shell crash");
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.workspacesOpenPath, "/boom"),
      { ok: false, error: "shell crash", code: "OPEN_PATH_FAILED" },
    );
    openPathResult = "";

    assert.deepEqual(await fakeIpc.invoke(METIS_IPC_CHANNELS.viewGetZoom), {
      ok: true,
      data: { zoomFactor: 1 },
    });
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.viewSetZoom, { zoomFactor: 5 }),
      { ok: true, data: { zoomFactor: 2 } },
    );
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.viewSetZoom, { zoomFactor: 0.2 }),
      { ok: true, data: { zoomFactor: 0.75 } },
    );
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.viewSetZoom, {
        zoomFactor: "bad",
      }),
      { ok: false, error: "invalid_zoom_factor", code: "INVALID_REQUEST" },
    );
    assert.equal(configStore.loadOrInit().zoomFactor, 0.75);
    assert.deepEqual(appliedZooms, [2, 0.75]);
    handle.flushStream();
    assert.equal(
      streamBatches.at(-1)?.events.some((e) => e.type === "view.zoom"),
      true,
    );

    const hideRes = await fakeIpc.invoke<{
      ok: boolean;
      data?: HostMutationResult;
    }>(METIS_IPC_CHANNELS.hostsHide, { nodeId: "direct:lab" });
    assert.equal(hideRes.ok, true);
    assert.deepEqual(hideRes.data?.config.hiddenNodeIds, ["direct:lab"]);
    assert.equal(refreshCount, 1);
    const unhideRes = await fakeIpc.invoke<{
      ok: boolean;
      data?: HostMutationResult;
    }>(METIS_IPC_CHANNELS.hostsUnhide, { nodeId: "direct:lab" });
    assert.deepEqual(unhideRes.data?.config.hiddenNodeIds, []);
    const rmRes = await fakeIpc.invoke<{
      ok: boolean;
      data?: HostMutationResult;
    }>(METIS_IPC_CHANNELS.hostsRemove, { nodeId: "direct:lab" });
    assert.equal(rmRes.data?.config.directNodes.length, 0);
    assert.equal(
      rmRes.data?.snapshot.nodes.every((n) => n.id !== "direct:lab"),
      true,
    );

    handle.dispose();
    handle.dispose();
    assert.equal(fakeIpc.handlers.size, 0);
    assert.equal(fakeIpc.removed.length, expectedInvoke.length);

    const rpcCalls: Array<{ nodeId: string; method: string; params: unknown }> =
      [];
    let pickedValue: string | null = "/home/user/proj";
    const rpcHandle = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore,
      getSnapshot,
      refreshNodes: async () => {},
      pickLocalDirectory: async () => pickedValue,
      nodeRpc: {
        async call(nodeId, method, params) {
          rpcCalls.push({ nodeId, method, params });
          if (method === "workspaces:pickDir" && nodeId !== "local-private")
            return {
              ok: false,
              error: "unsupported",
              code: "UNSUPPORTED_METHOD",
            };
          return { ok: true, data: { ok: 1 } as never };
        },
      },
    });
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.workspacesPickDir, {
        nodeId: "local-private",
      }),
      { ok: true, data: { path: "/home/user/proj" } },
    );
    pickedValue = null;
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.workspacesPickDir, {
        nodeId: "local-private",
      }),
      { ok: true, data: { path: null } },
    );
    assert.equal(rpcCalls.length, 0);
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.workspacesPickDir, {
        nodeId: "direct:lab",
      }),
      { ok: false, code: "BROWSE_REQUIRED", error: "REMOTE_BROWSE_REQUIRED" },
    );
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.workspacesOpenPath, "/tmp/ws"),
      { ok: false, error: "open_path_unavailable", code: "UNAVAILABLE" },
    );
    const newChannels: Array<[string, Record<string, unknown>, string]> = [
      [
        METIS_IPC_CHANNELS.workspacesList,
        { nodeId: "local-private" },
        "workspaces:list",
      ],
      [
        METIS_IPC_CHANNELS.workspacesCreate,
        { nodeId: "local-private", path: "/tmp/a" },
        "workspaces:create",
      ],
      [
        METIS_IPC_CHANNELS.workspacesBrowseDir,
        { nodeId: "local-private", path: "/tmp" },
        "workspaces:browseDir",
      ],
      [
        METIS_IPC_CHANNELS.sessionsFollow,
        { nodeId: "local-private", sessionId: "s1" },
        "sessions:follow",
      ],
      [
        METIS_IPC_CHANNELS.sessionsUnfollow,
        { nodeId: "local-private", sessionId: "s1" },
        "sessions:unfollow",
      ],
      [
        METIS_IPC_CHANNELS.sessionsReorder,
        { nodeId: "local-private", workspaceId: "w1", sessionId: "s1" },
        "sessions:reorder",
      ],
      [
        METIS_IPC_CHANNELS.modelsListConfigurable,
        { nodeId: "local-private" },
        "models:listConfigurable",
      ],
      [
        METIS_IPC_CHANNELS.modelsDiscover,
        { nodeId: "local-private", settingsNs: "llm" },
        "models:discover",
      ],
      [
        METIS_IPC_CHANNELS.modelsSelect,
        { nodeId: "local-private", provider: "deepseek", model: "r1" },
        "models:select",
      ],
      [
        METIS_IPC_CHANNELS.credentialsDescribe,
        { nodeId: "local-private", refs: ["k1"] },
        "credentials:describe",
      ],
      [
        METIS_IPC_CHANNELS.credentialsSet,
        { nodeId: "local-private", ref: "k1", value: "v1" },
        "credentials:set",
      ],
      [
        METIS_IPC_CHANNELS.credentialsUnset,
        { nodeId: "local-private", ref: "k1" },
        "credentials:unset",
      ],
      [
        METIS_IPC_CHANNELS.settingsMutate,
        { nodeId: "local-private", namespace: "default", ops: [] },
        "settings:mutate",
      ],
      [
        METIS_IPC_CHANNELS.sessionsDelete,
        { nodeId: "local-private", sessionId: "acp-1", force: true },
        "sessions:delete",
      ],
      [
        METIS_IPC_CHANNELS.runtimeEngines,
        { nodeId: "local-private" },
        "runtime:engines",
      ],
      [
        METIS_IPC_CHANNELS.runtimeSessionEvents,
        { nodeId: "local-private", sessionId: "s1", sinceSeq: 0, limit: 50 },
        "runtime:sessionEvents",
      ],
    ];
    for (const [channel, payload, expectedMethod] of newChannels) {
      assert.equal(
        (await fakeIpc.invoke<{ ok: boolean }>(channel, payload)).ok,
        true,
      );
      assert.equal(rpcCalls.at(-1)?.method, expectedMethod);
    }
    rpcHandle.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchNativeDesktopWindow hides OS menu bar on Linux/Windows, syncs theme bg, and handles zoom shortcuts", async () => {
  assert.equal(LIGHT_WINDOW_BG, "#f4f2ef");
  assert.equal(DARK_WINDOW_BG, "#121317");
  assert.equal(resolveWindowBackgroundColor("light", true), "#f4f2ef");
  assert.equal(resolveWindowBackgroundColor("dark", false), "#121317");
  assert.equal(resolveWindowBackgroundColor("system", true), "#121317");
  assert.equal(resolveWindowBackgroundColor("system", false), "#f4f2ef");
  assert.deepEqual(resolveWindowChromeColors("dark", false).titleBarOverlay, {
    color: "#121317",
    symbolColor: DARK_TITLEBAR_SYMBOL,
    height: TITLEBAR_HEIGHT,
  });
  assert.deepEqual(resolveWindowChromeColors("light", true).titleBarOverlay, {
    color: "#f4f2ef",
    symbolColor: LIGHT_TITLEBAR_SYMBOL,
    height: TITLEBAR_HEIGHT,
  });
  const dir = mkdtempSync(join(tmpdir(), "metis-native-win-"));
  try {
    writeFileSync(join(dir, "preload-native.cjs"), "");
    const configStore = new DesktopConfigStore(
      join(dir, "desktop-config.json"),
    );
    configStore.updateConfig({ theme: "light", zoomFactor: 1.2 });
    const fakeIpc = createFakeIpcMain();
    const winOptions: Record<string, unknown>[] = [];
    const menuCalls: unknown[] = [];
    const menuVisCalls: boolean[] = [];
    const zoomHistory: number[] = [];
    const sentBatches: StreamEventBatch[] = [];
    const dialogOpts: unknown[] = [];
    const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const fakeNativeTheme: NativeThemeLike = { shouldUseDarkColors: true };
    class FakeWindow implements NativeBrowserWindowLike {
      readonly webContents = {
        loadURL: async () => {},
        send: (_ch: string, batch: unknown) => {
          sentBatches.push(batch as StreamEventBatch);
        },
        setWindowOpenHandler: () => {},
        setZoomFactor: (f: number) => {
          zoomHistory.push(f);
        },
        getZoomFactor: () => zoomHistory.at(-1) ?? 1,
        on: (ev: string, fn: (...args: unknown[]) => void) => {
          const list = wcListeners.get(ev) ?? [];
          list.push(fn);
          wcListeners.set(ev, list);
        },
      };
      constructor(opts: Record<string, unknown>) {
        winOptions.push(opts);
      }
      loadURL = async () => {};
      loadFile = async () => {};
      on = () => {};
      setMenuBarVisibility = (visible: boolean) => {
        menuVisCalls.push(visible);
      };
    }
    const session = await launchNativeDesktopWindow({
      BrowserWindow: FakeWindow,
      ipcMain: fakeIpc.ipcMain,
      shell: { openExternal: async () => {} },
      dialog: {
        showOpenDialog: async (_win, opts) => {
          dialogOpts.push(opts);
          return { canceled: false, filePaths: ["/picked/ws"] };
        },
      },
      currentDir: dir,
      configStore,
      getSnapshot: () => makeSnapshot(configStore),
      refreshNodes: async () => {},
      onConfigUpdated: async (p) => configStore.updateConfig(p as never),
      nodeRpc: { call: async () => ({ ok: true, data: {} as never }) },
      env: { METIS_RENDERER_DEV_URL: "http://127.0.0.1:5173" },
      platform: "linux",
      setApplicationMenu: (m) => menuCalls.push(m),
      nativeTheme: fakeNativeTheme,
    });
    assert.equal(fakeNativeTheme.themeSource, "light");
    assert.equal(winOptions[0]?.backgroundColor, "#f4f2ef");
    assert.equal(winOptions[0]?.autoHideMenuBar, true);
    assert.equal("titleBarStyle" in (winOptions[0] ?? {}), false);
    assert.equal(
      (winOptions[0]?.webPreferences as { spellcheck?: unknown } | undefined)
        ?.spellcheck,
      false,
    );
    assert.deepEqual(menuCalls, [null]);
    assert.deepEqual(menuVisCalls, [false]);
    assert.equal(zoomHistory[0], 1.2);
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.workspacesPickDir, {
        nodeId: "local-private",
      }),
      { ok: true, data: { path: "/picked/ws" } },
    );
    assert.deepEqual((dialogOpts[0] as { properties?: unknown })?.properties, [
      "openDirectory",
      "createDirectory",
    ]);
    let prevented = 0;
    const fireKey = (input: Record<string, unknown>) => {
      for (const fn of wcListeners.get("before-input-event") ?? [])
        fn(
          {
            preventDefault: () => {
              prevented += 1;
            },
          },
          { type: "keyDown", ...input },
        );
    };
    fireKey({ control: true, key: "=" });
    assert.equal(configStore.loadOrInit().zoomFactor, 1.3);
    fireKey({ meta: true, key: "-" });
    assert.equal(configStore.loadOrInit().zoomFactor, 1.2);
    fireKey({ control: true, key: "0" });
    assert.equal(configStore.loadOrInit().zoomFactor, 1);
    assert.equal(prevented, 3);
    session.nativeIpc.flushStream();
    const zoomEvents = sentBatches
      .flatMap((b) => b.events)
      .filter((e) => e.type === "view.zoom");
    assert.deepEqual(
      zoomEvents.map((e) => e.payload),
      [{ zoomFactor: 1.3 }, { zoomFactor: 1.2 }, { zoomFactor: 1 }],
    );
    session.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchNativeDesktopWindow configures Windows titleBarOverlay, macOS hiddenInset, live theme sync, and shell.openPath", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-native-win-chrome-"));
  try {
    writeFileSync(join(dir, "preload-native.cjs"), "");
    const configStore = new DesktopConfigStore(
      join(dir, "desktop-config.json"),
    );
    configStore.updateConfig({ theme: "system" });

    const fakeIpc = createFakeIpcMain();
    const winOptions: Record<string, unknown>[] = [];
    const bgUpdates: string[] = [];
    const overlayUpdates: WindowTitleBarOverlay[] = [];
    const openedPaths: string[] = [];
    const themeListeners = new Set<(...args: unknown[]) => void>();
    let systemDark = true;
    const fakeNativeTheme: NativeThemeLike = {
      get shouldUseDarkColors() {
        return systemDark;
      },
      themeSource: undefined,
      on(event, fn) {
        if (event === "updated") themeListeners.add(fn);
      },
      removeListener(event, fn) {
        if (event === "updated") themeListeners.delete(fn);
      },
    };
    const emitSystemThemeChange = (nextDark: boolean) => {
      systemDark = nextDark;
      for (const fn of [...themeListeners]) fn();
    };

    class FakeWindow implements NativeBrowserWindowLike {
      readonly webContents = {
        loadURL: async () => {},
        send: () => {},
        setWindowOpenHandler: () => {},
      };
      constructor(opts: Record<string, unknown>) {
        winOptions.push(opts);
      }
      loadURL = async () => {};
      loadFile = async () => {};
      on = () => {};
      setBackgroundColor = (bg: string) => {
        bgUpdates.push(bg);
      };
      setTitleBarOverlay = (opts: WindowTitleBarOverlay) => {
        overlayUpdates.push(opts);
      };
    }

    const winSession = await launchNativeDesktopWindow({
      BrowserWindow: FakeWindow,
      ipcMain: fakeIpc.ipcMain,
      shell: {
        openExternal: async () => {},
        openPath: async (localPath) => {
          openedPaths.push(localPath);
          return "";
        },
      },
      currentDir: dir,
      configStore,
      getSnapshot: () => makeSnapshot(configStore),
      refreshNodes: async () => {},
      onConfigUpdated: async (p) => configStore.updateConfig(p as never),
      nodeRpc: { call: async () => ({ ok: true, data: {} as never }) },
      env: { METIS_RENDERER_DEV_URL: "http://127.0.0.1:5173" },
      platform: "win32",
      nativeTheme: fakeNativeTheme,
    });

    assert.equal(fakeNativeTheme.themeSource, "system");
    assert.equal(winOptions[0]?.backgroundColor, "#121317");
    assert.equal(winOptions[0]?.titleBarStyle, "hidden");
    assert.equal(winOptions[0]?.autoHideMenuBar, true);
    assert.equal(
      (winOptions[0]?.webPreferences as { spellcheck?: unknown } | undefined)
        ?.spellcheck,
      false,
    );
    assert.deepEqual(winOptions[0]?.titleBarOverlay, {
      color: "#121317",
      symbolColor: "#b8bcc8",
      height: 40,
    });
    assert.equal(themeListeners.size, 1);

    emitSystemThemeChange(false);
    assert.deepEqual(bgUpdates, ["#f4f2ef"]);
    assert.deepEqual(overlayUpdates, [
      { color: "#f4f2ef", symbolColor: "#3f4452", height: 40 },
    ]);

    const updRes = await fakeIpc.invoke<{
      ok: boolean;
      data?: DesktopPublicConfig;
    }>(METIS_IPC_CHANNELS.configUpdate, { theme: "dark" });
    assert.equal(updRes.ok, true);
    assert.equal(fakeNativeTheme.themeSource, "dark");
    assert.deepEqual(bgUpdates, ["#f4f2ef", "#121317"]);
    assert.deepEqual(overlayUpdates, [
      { color: "#f4f2ef", symbolColor: "#3f4452", height: 40 },
      { color: "#121317", symbolColor: "#b8bcc8", height: 40 },
    ]);

    emitSystemThemeChange(false);
    assert.equal(bgUpdates.length, 2);
    assert.equal(overlayUpdates.length, 2);

    assert.deepEqual(
      await fakeIpc.invoke(
        METIS_IPC_CHANNELS.workspacesOpenPath,
        "C:\\work\\metis",
      ),
      { ok: true, data: { path: "C:\\work\\metis" } },
    );
    assert.deepEqual(openedPaths, ["C:\\work\\metis"]);

    winSession.dispose();
    assert.equal(themeListeners.size, 0);

    const macIpc = createFakeIpcMain();
    const macMenuCalls: unknown[] = [];
    const macOptions: Record<string, unknown>[] = [];
    const macOverlayCalls: WindowTitleBarOverlay[] = [];
    class FakeMacWindow implements NativeBrowserWindowLike {
      readonly webContents = {
        loadURL: async () => {},
        send: () => {},
        setWindowOpenHandler: () => {},
      };
      constructor(opts: Record<string, unknown>) {
        macOptions.push(opts);
      }
      loadURL = async () => {};
      loadFile = async () => {};
      on = () => {};
      setTitleBarOverlay = (opts: WindowTitleBarOverlay) => {
        macOverlayCalls.push(opts);
      };
    }
    const macSession = await launchNativeDesktopWindow({
      BrowserWindow: FakeMacWindow,
      ipcMain: macIpc.ipcMain,
      shell: { openExternal: async () => {} },
      currentDir: dir,
      configStore,
      getSnapshot: () => makeSnapshot(configStore),
      refreshNodes: async () => {},
      onConfigUpdated: async (p) => configStore.updateConfig(p as never),
      nodeRpc: { call: async () => ({ ok: true, data: {} as never }) },
      env: { METIS_RENDERER_DEV_URL: "http://127.0.0.1:5173" },
      platform: "darwin",
      setApplicationMenu: (m) => macMenuCalls.push(m),
      nativeTheme: { shouldUseDarkColors: false },
    });
    assert.deepEqual(macMenuCalls, []);
    assert.equal(macOptions[0]?.titleBarStyle, "hiddenInset");
    assert.deepEqual(macOptions[0]?.trafficLightPosition, { x: 14, y: 12 });
    assert.equal(
      (macOptions[0]?.webPreferences as { spellcheck?: unknown } | undefined)
        ?.spellcheck,
      false,
    );
    assert.equal("titleBarOverlay" in (macOptions[0] ?? {}), false);
    assert.equal("autoHideMenuBar" in (macOptions[0] ?? {}), false);
    await macIpc.invoke(METIS_IPC_CHANNELS.configUpdate, { theme: "light" });
    assert.equal(macOverlayCalls.length, 0);
    macSession.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nodesReconnect prepares the node, resets the RPC handle, and returns a fresh snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-native-reconnect-"));
  try {
    const configStore = new DesktopConfigStore(
      join(dir, "desktop-config.json"),
    );
    const fakeIpc = createFakeIpcMain();
    const calls: string[] = [];
    let prepareResult: { ok: true; data: undefined } | { ok: false; error: string; code: string } = {
      ok: true,
      data: undefined,
    };
    let refreshResult: { ok: true; data: unknown } | { ok: false; error: string; code: string } = {
      ok: true,
      data: { nodeId: "local-private", state: "connected" },
    };
    const handle = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore,
      getSnapshot: () => makeSnapshot(configStore),
      refreshNodes: async () => {
        calls.push("refresh");
      },
      prepareNodeReconnect: async (nodeId) => {
        calls.push(`prepare:${nodeId}`);
        return prepareResult;
      },
      nodeRpc: {
        call: async () => ({ ok: true, data: {} as never }),
        refreshNode: async (nodeId) => {
          calls.push(`refreshNode:${nodeId}`);
          return refreshResult;
        },
      },
    });

    const okRes = await fakeIpc.invoke<{
      ok: boolean;
      data?: DesktopPublicSnapshot;
    }>(METIS_IPC_CHANNELS.nodesReconnect, { nodeId: "local-private" });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.data?.nodes[0]?.id, "local-private");
    assert.deepEqual(calls, [
      "prepare:local-private",
      "refreshNode:local-private",
      "refresh",
    ]);

    calls.length = 0;
    prepareResult = { ok: false, error: "down", code: "LOCAL_START_FAILED" };
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.nodesReconnect, {
        nodeId: "local-private",
      }),
      { ok: false, error: "down", code: "LOCAL_START_FAILED" },
    );
    assert.deepEqual(calls, ["prepare:local-private"]);

    calls.length = 0;
    prepareResult = { ok: true, data: undefined };
    refreshResult = { ok: false, error: "timeout", code: "RECONNECT_FAILED" };
    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.nodesReconnect, {
        nodeId: "local-private",
      }),
      { ok: false, error: "timeout", code: "RECONNECT_FAILED" },
    );
    assert.deepEqual(calls, [
      "prepare:local-private",
      "refreshNode:local-private",
    ]);

    assert.deepEqual(
      await fakeIpc.invoke(METIS_IPC_CHANNELS.nodesReconnect, { nodeId: " " }),
      { ok: false, error: "invalid_request", code: "INVALID_REQUEST" },
    );
    handle.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchNativeDesktopWindow reloads a crashed renderer and suppresses stream sends until recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-native-renderer-crash-"));
  try {
    writeFileSync(join(dir, "preload-native.cjs"), "");
    const configStore = new DesktopConfigStore(
      join(dir, "desktop-config.json"),
    );
    const fakeIpc = createFakeIpcMain();
    const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let destroyed = false;
    let crashed = false;
    let reloads = 0;
    let sendCalls = 0;
    let sendError: Error | null = null;
    class FakeWindow implements NativeBrowserWindowLike {
      readonly webContents = {
        loadURL: async () => {},
        send: () => {
          sendCalls += 1;
          if (sendError) throw sendError;
        },
        setWindowOpenHandler: () => {},
        isDestroyed: () => destroyed,
        isCrashed: () => crashed,
        reload: () => {
          reloads += 1;
        },
        on: (ev: string, fn: (...args: unknown[]) => void) => {
          const list = wcListeners.get(ev) ?? [];
          list.push(fn);
          wcListeners.set(ev, list);
        },
      };
      loadURL = async () => {};
      loadFile = async () => {};
      on = () => {};
    }
    const emitWc = (ev: string, ...args: unknown[]) => {
      for (const fn of wcListeners.get(ev) ?? []) fn(...args);
    };
    const session = await launchNativeDesktopWindow({
      BrowserWindow: FakeWindow,
      ipcMain: fakeIpc.ipcMain,
      shell: { openExternal: async () => {} },
      currentDir: dir,
      configStore,
      getSnapshot: () => makeSnapshot(configStore),
      refreshNodes: async () => {},
      onConfigUpdated: async (p) => configStore.updateConfig(p as never),
      nodeRpc: { call: async () => ({ ok: true, data: {} as never }) },
      env: { METIS_RENDERER_DEV_URL: "http://127.0.0.1:5173" },
      platform: "linux",
    });

    const emitZoom = () => {
      session.nativeIpc.emitStreamEvent({
        type: "view.zoom",
        timestamp: Date.now(),
        payload: { zoomFactor: 1.2 },
      });
      session.nativeIpc.flushStream();
    };

    emitZoom();
    assert.equal(sendCalls, 1);

    crashed = true;
    emitWc("render-process-gone", {}, { reason: "oom" });
    assert.equal(reloads, 1);
    emitZoom();
    assert.equal(sendCalls, 1);

    crashed = false;
    emitWc("did-finish-load");
    emitZoom();
    assert.equal(sendCalls, 2);

    sendError = new Error("Render frame was disposed");
    emitZoom();
    assert.equal(sendCalls, 3);
    sendError = null;
    emitZoom();
    assert.equal(sendCalls, 3);

    emitWc("did-finish-load");
    emitZoom();
    assert.equal(sendCalls, 4);

    destroyed = true;
    emitZoom();
    assert.equal(sendCalls, 4);
    session.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchNativeDesktopWindow recovers stream delivery after transient webContents.send error without permanent silence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-native-transient-send-"));
  try {
    writeFileSync(join(dir, "preload-native.cjs"), "");
    const configStore = new DesktopConfigStore(
      join(dir, "desktop-config.json"),
    );
    const fakeIpc = createFakeIpcMain();
    let sendCalls = 0;
    let shouldThrow = true;
    class LiveWindow implements NativeBrowserWindowLike {
      readonly webContents = {
        loadURL: async () => {},
        send: () => {
          sendCalls += 1;
          if (shouldThrow) throw new Error("transient IPC hiccup");
        },
        setWindowOpenHandler: () => {},
        isDestroyed: () => false,
        isCrashed: () => false,
        on: () => {},
      };
      isDestroyed = () => false;
      loadURL = async () => {};
      loadFile = async () => {};
      on = () => {};
    }
    const session = await launchNativeDesktopWindow({
      BrowserWindow: LiveWindow,
      ipcMain: fakeIpc.ipcMain,
      shell: { openExternal: async () => {} },
      currentDir: dir,
      configStore,
      getSnapshot: () => makeSnapshot(configStore),
      refreshNodes: async () => {},
      onConfigUpdated: async (p) => configStore.updateConfig(p as never),
      nodeRpc: { call: async () => ({ ok: true, data: {} as never }) },
      env: { METIS_RENDERER_DEV_URL: "http://127.0.0.1:5173" },
      platform: "linux",
      rendererRecoveryDelayMs: 20,
    });

    const emitZoom = () => {
      session.nativeIpc.emitStreamEvent({
        type: "view.zoom",
        timestamp: Date.now(),
        payload: { zoomFactor: 1.1 },
      });
      session.nativeIpc.flushStream();
    };

    // First send throws -> paused immediately so burst does not spam
    emitZoom();
    assert.equal(sendCalls, 1);
    shouldThrow = false;
    emitZoom();
    assert.equal(sendCalls, 1);

    // After bounded recovery delay on live window, delivery resumes WITHOUT needing did-finish-load
    await new Promise((r) => setTimeout(r, 40));
    emitZoom();
    assert.equal(sendCalls, 2);

    session.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registerNativeIpc swallows stream batch send failures without killing the coalescer", () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-native-send-fail-"));
  try {
    const configStore = new DesktopConfigStore(
      join(dir, "desktop-config.json"),
    );
    const fakeIpc = createFakeIpcMain();
    let attempts = 0;
    const handle = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore,
      getSnapshot: () => makeSnapshot(configStore),
      refreshNodes: async () => {},
      sendStreamBatch: () => {
        attempts += 1;
        throw new Error("Render frame was disposed");
      },
    });
    handle.emitStreamEvent({
      type: "view.zoom",
      timestamp: Date.now(),
      payload: { zoomFactor: 1.1 },
    });
    assert.doesNotThrow(() => handle.flushStream());
    assert.equal(attempts, 1);
    handle.emitStreamEvent({
      type: "view.zoom",
      timestamp: Date.now(),
      payload: { zoomFactor: 1.2 },
    });
    assert.doesNotThrow(() => handle.flushStream());
    assert.equal(attempts, 2);
    handle.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registerNativeIpc view:openExternal strictly enforces sanitizeExternalElicitationUrl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-native-open-ext-"));
  try {
    const configStore = new DesktopConfigStore(
      join(dir, "desktop-config.json"),
    );
    const fakeIpc = createFakeIpcMain();
    const openedUrls: string[] = [];
    const handle = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore,
      getSnapshot: () => makeSnapshot(configStore),
      refreshNodes: async () => {},
      openExternalUrl: async (url) => {
        openedUrls.push(url);
      },
    });

    const rejectedPayloads: unknown[] = [
      null,
      undefined,
      123,
      {},
      { url: 42 },
      { url: "" },
      { url: "   " },
      { url: "javascript:alert(1)" },
      { url: "file:///etc/passwd" },
      { url: "data:text/html,<script>alert(1)</script>" },
      { url: "http://evil.example.com/oauth" },
      { url: "https://example.com/oauth\r\n" },
      { url: "\thttps://example.com/oauth" },
      { url: "https://example.com/\u0000bad" },
    ];
    for (const payload of rejectedPayloads) {
      const res = (await fakeIpc.invoke(
        METIS_IPC_CHANNELS.viewOpenExternal,
        payload,
      )) as { ok: boolean; code?: string };
      assert.equal(res.ok, false, `Expected reject for ${JSON.stringify(payload)}`);
      assert.equal(res.code, "UNSAFE_URL");
    }
    assert.deepEqual(openedUrls, []);

    const okHttps = (await fakeIpc.invoke(
      METIS_IPC_CHANNELS.viewOpenExternal,
      { url: "  https://accounts.example.com/oauth?state=1  " },
    )) as { ok: boolean; data?: { url: string } };
    assert.equal(okHttps.ok, true);
    assert.equal(okHttps.data?.url, "https://accounts.example.com/oauth?state=1");

    const okLocal = (await fakeIpc.invoke(
      METIS_IPC_CHANNELS.viewOpenExternal,
      { url: "http://127.0.0.1:8765/callback" },
    )) as { ok: boolean; data?: { url: string } };
    assert.equal(okLocal.ok, true);
    assert.equal(okLocal.data?.url, "http://127.0.0.1:8765/callback");
    assert.deepEqual(openedUrls, [
      "https://accounts.example.com/oauth?state=1",
      "http://127.0.0.1:8765/callback",
    ]);

    handle.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDesktopAppIconPath selects platform icon when present and launchNativeDesktopWindow passes it to BrowserWindow", async () => {
  const root = mkdtempSync(join(tmpdir(), "metis-desktop-icon-"));
  try {
    const distDir = join(root, "dist");
    const buildDir = join(root, "build");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "preload-native.cjs"), "");

    // Missing build dir returns undefined cleanly
    assert.equal(resolveDesktopAppIconPath(distDir, "linux"), undefined);
    assert.equal(resolveDesktopAppIconPath(distDir, "win32"), undefined);

    mkdirSync(buildDir, { recursive: true });
    const pngPath = join(buildDir, "icon.png");
    const icoPath = join(buildDir, "icon.ico");
    writeFileSync(pngPath, "png-bytes");

    // Falls back to icon.png on win32 when icon.ico is absent
    assert.equal(resolveDesktopAppIconPath(distDir, "linux"), pngPath);
    assert.equal(resolveDesktopAppIconPath(distDir, "darwin"), pngPath);
    assert.equal(resolveDesktopAppIconPath(distDir, "win32"), pngPath);

    // Prefers icon.ico on win32 when present
    writeFileSync(icoPath, "ico-bytes");
    assert.equal(resolveDesktopAppIconPath(distDir, "win32"), icoPath);
    assert.equal(resolveDesktopAppIconPath(distDir, "linux"), pngPath);

    const capturedOptions: Record<string, unknown>[] = [];
    class IconCapturingWindow implements NativeBrowserWindowLike {
      readonly webContents = {
        loadURL: async () => {},
        send: () => {},
        setWindowOpenHandler: () => {},
      };
      constructor(options: Record<string, unknown>) {
        capturedOptions.push(options);
      }
      loadURL = async () => {};
      loadFile = async () => {};
      on = () => {};
    }

    const configStore = new DesktopConfigStore(join(root, "desktop-config.json"));
    const fakeIpc = createFakeIpcMain();
    const session = await launchNativeDesktopWindow({
      BrowserWindow: IconCapturingWindow,
      ipcMain: fakeIpc.ipcMain,
      shell: { openExternal: async () => {} },
      currentDir: distDir,
      configStore,
      getSnapshot: () => makeSnapshot(configStore),
      refreshNodes: async () => {},
      onConfigUpdated: async (p) => configStore.updateConfig(p as never),
      nodeRpc: { call: async () => ({ ok: true, data: {} as never }) },
      env: { METIS_RENDERER_DEV_URL: "http://127.0.0.1:5173" },
      platform: "win32",
    });

    assert.equal(capturedOptions[0]?.icon, icoPath);
    session.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-D IPC cutover: retires all 9 chief:* channels and registers runtime:fast* + work:{stream,dispatch,triage,sidecar*} channels", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-ipc-p1d-"));
  try {
    const channelValues = Object.values(METIS_IPC_CHANNELS);
    assert.equal(
      channelValues.some((ch) => ch.startsWith("metis:chief:")),
      false,
      "All legacy metis:chief:* IPC channels must be removed",
    );

    const requiredNewChannels = [
      METIS_IPC_CHANNELS.runtimeGetFastModel,
      METIS_IPC_CHANNELS.runtimeSaveFastModel,
      METIS_IPC_CHANNELS.runtimeSuggestFastSlots,
      METIS_IPC_CHANNELS.workStream,
      METIS_IPC_CHANNELS.workDispatch,
      METIS_IPC_CHANNELS.workAutopilotGet,
      METIS_IPC_CHANNELS.workAutopilotUpdate,
      METIS_IPC_CHANNELS.workTriage,
      METIS_IPC_CHANNELS.workSidecarThreads,
      METIS_IPC_CHANNELS.workSidecarThreadGet,
      METIS_IPC_CHANNELS.workSidecarThreadDelete,
      METIS_IPC_CHANNELS.workSidecarAsk,
      METIS_IPC_CHANNELS.workSidecarCancel,
      METIS_IPC_CHANNELS.workSidecarEvents,
      METIS_IPC_CHANNELS.workSidecarPromote,
    ];
    for (const ch of requiredNewChannels) {
      assert.ok(channelValues.includes(ch), `Missing expected IPC channel ${ch}`);
    }

    const fakeIpc = createFakeIpcMain();
    const rpcCalls: Array<{ nodeId: string; method: string; params: unknown }> =
      [];
    const handle = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore: new DesktopConfigStore({ configDir: dir }),
      getSnapshot: () => ({
        deviceId: "dev-p1d",
        publicKeyPem: "pk",
        hubConnected: false,
        activeNodeId: "local-private",
        nodes: [],
      }),
      refreshNodes: async () => {},
      nodeRpc: {
        async call(nodeId, method, params) {
          rpcCalls.push({ nodeId, method, params });
          return { ok: true, data: { ok: true, method } };
        },
      },
    });

    for (const ch of requiredNewChannels) {
      const res = (await fakeIpc.invoke(ch, { nodeId: "local-private" })) as {
        ok: boolean;
        data?: { method: string };
      };
      assert.equal(res.ok, true, `IPC channel ${ch} failed`);
      assert.equal(res.data?.method, ch.replace(/^metis:/, ""));
    }
    assert.equal(rpcCalls.length, requiredNewChannels.length);
    handle.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
