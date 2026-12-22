import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { MetisClientCore } from "@metis/client-core";
import {
  DEFAULT_ZOOM_FACTOR,
  clampZoomFactor,
  type DesktopConfig,
  type DesktopConfigStore,
  type DesktopTheme,
} from "./config-store.js";
import type { DesktopSnapshot } from "./coordinator.js";
import { METIS_IPC_CHANNELS, type DesktopConfigPatch } from "./ipc-contract.js";
import {
  registerNativeIpc,
  toPublicDesktopSnapshot,
  type NativeIpcHandle,
  type NativeIpcMain,
  type NativeIpcDeps,
  type NativeNodeRpcAdapter,
} from "./native-ipc.js";
import {
  createNodeRpcAdapter,
  type NodeConnectionPoolLike,
  type NodeRpcAdapterHandle,
} from "./node-rpc-adapter.js";
import type { SessionHistoryCacheStore } from "./session-history-cache-store.js";

// Exact CSS Color 4 sRGB conversions of renderer/styles/tokens.css `--metis-bg-chrome`:
// light: oklch(0.962 0.004 85) -> #f4f2ef, dark: oklch(0.188 0.007 260) -> #121317
export const LIGHT_WINDOW_BG = "#f4f2ef";
export const DARK_WINDOW_BG = "#121317";
export const LIGHT_TITLEBAR_SYMBOL = "#3f4452";
export const DARK_TITLEBAR_SYMBOL = "#b8bcc8";
export const TITLEBAR_HEIGHT = 40;
const ZOOM_STEP = 0.1;

export interface WindowTitleBarOverlay {
  readonly color: string;
  readonly symbolColor: string;
  readonly height: number;
}

export interface WindowChromeColors {
  readonly isDark: boolean;
  readonly backgroundColor: string;
  readonly symbolColor: string;
  readonly titleBarOverlay: WindowTitleBarOverlay;
}

export interface NativeThemeLike {
  readonly shouldUseDarkColors: boolean;
  themeSource?: DesktopTheme;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface NativeInputEventLike {
  readonly type?: string;
  readonly key?: string;
  readonly code?: string;
  readonly control?: boolean;
  readonly meta?: boolean;
  readonly alt?: boolean;
}

export interface NativeBrowserWindowLike {
  readonly webContents: {
    loadURL(url: string): Promise<void>;
    send(channel: string, ...args: unknown[]): void;
    setWindowOpenHandler(
      handler: (details: { url: string }) => { action: "deny" | "allow" },
    ): void;
    setZoomFactor?(factor: number): void;
    getZoomFactor?(): number;
    isDestroyed?(): boolean;
    isCrashed?(): boolean;
    reload?(): void;
    on?(event: string, listener: (...args: unknown[]) => void): void;
  };
  loadURL(url: string): Promise<void>;
  loadFile(path: string): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  once?(event: string, listener: (...args: unknown[]) => void): void;
  setMenuBarVisibility?(visible: boolean): void;
  setBackgroundColor?(backgroundColor: string): void;
  setTitleBarOverlay?(options: WindowTitleBarOverlay): void;
  isDestroyed?(): boolean;
  isMinimized?(): boolean;
  restore?(): void;
  show?(): void;
  focus?(): void;
}

export interface NativeDialogLike {
  showOpenDialog(
    browserWindow: NativeBrowserWindowLike,
    options: {
      readonly title?: string;
      readonly defaultPath?: string;
      readonly properties: readonly string[];
    },
  ): Promise<{
    readonly canceled: boolean;
    readonly filePaths: readonly string[];
  }>;
}

export interface LaunchNativeWindowDeps {
  readonly BrowserWindow: new (
    options: Record<string, unknown>,
  ) => NativeBrowserWindowLike;
  readonly ipcMain: NativeIpcMain;
  readonly shell: {
    openExternal(url: string): Promise<void>;
    openPath?(localPath: string): Promise<string>;
  };
  readonly dialog?: NativeDialogLike;
  readonly pickLocalDirectory?: (opts: {
    readonly defaultPath?: string;
    readonly title?: string;
  }) => Promise<string | null>;
  readonly pickLocalFile?: (opts: {
    readonly defaultPath?: string;
    readonly title?: string;
  }) => Promise<string | null>;
  readonly openLocalPath?: (localPath: string) => Promise<string | void>;
  readonly openExternalUrl?: (url: string) => Promise<void>;
  readonly currentDir: string;
  readonly configStore: DesktopConfigStore;
  readonly getSnapshot: () => DesktopSnapshot;
  readonly refreshNodes: () => Promise<void>;
  readonly prepareNodeReconnect?: NativeIpcDeps["prepareNodeReconnect"];
  readonly connectSshNode?: NativeIpcDeps["connectSshNode"];
  readonly onConfigUpdated: (
    patch: DesktopConfigPatch,
  ) => Promise<DesktopConfig>;
  readonly nodeRpc?: NativeNodeRpcAdapter;
  readonly sessionHistoryCacheStore?: SessionHistoryCacheStore;
  readonly pool?: NodeConnectionPoolLike;
  readonly getHubClient?: () => MetisClientCore | undefined;
  readonly onHubClientRefreshed?: (client: MetisClientCore) => void;
  readonly rendererRecoveryDelayMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly setApplicationMenu?: (menu: null) => void;
  readonly nativeTheme?: NativeThemeLike;
  readonly appIconPath?: string;
  readonly onClosed?: () => void;
}

export interface NativeWindowSession {
  readonly window: NativeBrowserWindowLike;
  readonly nativeIpc: NativeIpcHandle;
  readonly nodeRpc?: NodeRpcAdapterHandle;
  applyTheme(theme: DesktopTheme): void;
  pushSnapshot(): void;
  dispose(): void;
}

export function resolveWindowChromeColors(
  theme: DesktopTheme | undefined,
  shouldUseDarkColors: boolean,
): WindowChromeColors {
  const isDark = theme === "dark" || (theme !== "light" && shouldUseDarkColors);
  const backgroundColor = isDark ? DARK_WINDOW_BG : LIGHT_WINDOW_BG;
  const symbolColor = isDark ? DARK_TITLEBAR_SYMBOL : LIGHT_TITLEBAR_SYMBOL;
  return {
    isDark,
    backgroundColor,
    symbolColor,
    titleBarOverlay: {
      color: backgroundColor,
      symbolColor,
      height: TITLEBAR_HEIGHT,
    },
  };
}

export function resolveWindowBackgroundColor(
  theme: DesktopTheme | undefined,
  shouldUseDarkColors: boolean,
): string {
  return resolveWindowChromeColors(theme, shouldUseDarkColors).backgroundColor;
}

export function resolveDesktopAppIconPath(
  currentDir: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const buildDir = join(currentDir, "..", "build");
  const candidates =
    platform === "win32"
      ? [join(buildDir, "icon.ico"), join(buildDir, "icon.png")]
      : [join(buildDir, "icon.png")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function resolveZoomShortcutDelta(
  input: NativeInputEventLike,
): { readonly reset: boolean; readonly delta: number } | undefined {
  if (
    (input.type !== undefined && input.type !== "keyDown") ||
    (!input.control && !input.meta) ||
    input.alt
  )
    return undefined;
  if (
    input.key === "=" ||
    input.key === "+" ||
    input.code === "Equal" ||
    input.code === "NumpadAdd"
  )
    return { reset: false, delta: ZOOM_STEP };
  if (
    input.key === "-" ||
    input.key === "_" ||
    input.code === "Minus" ||
    input.code === "NumpadSubtract"
  )
    return { reset: false, delta: -ZOOM_STEP };
  if (input.key === "0" || input.code === "Digit0" || input.code === "Numpad0")
    return { reset: true, delta: 0 };
  return undefined;
}

function loadElectronRuntimeUi(): {
  readonly setApplicationMenu?: (menu: null) => void;
  readonly nativeTheme?: NativeThemeLike;
  readonly dialog?: NativeDialogLike;
} {
  if (typeof process.versions.electron !== "string") return {};
  try {
    const mod = createRequire(import.meta.url)("electron") as {
      readonly Menu?: { setApplicationMenu(menu: null): void };
      readonly nativeTheme?: NativeThemeLike;
      readonly dialog?: NativeDialogLike;
    };
    return {
      setApplicationMenu: mod.Menu
        ? (menu) => mod.Menu?.setApplicationMenu(menu)
        : undefined,
      nativeTheme: mod.nativeTheme,
      dialog: mod.dialog,
    };
  } catch {
    return {};
  }
}

export async function launchNativeDesktopWindow(
  deps: LaunchNativeWindowDeps,
): Promise<NativeWindowSession> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const preloadPath = join(deps.currentDir, "preload-native.cjs");
  if (!existsSync(preloadPath)) {
    throw new Error(`Metis Desktop native preload missing at ${preloadPath}`);
  }

  const runtimeUi = loadElectronRuntimeUi();
  const activeNativeTheme = deps.nativeTheme ?? runtimeUi.nativeTheme;
  let currentTheme: DesktopTheme =
    deps.configStore.loadOrInit().theme ?? "system";

  const setNativeThemeSource = (theme: DesktopTheme): void => {
    if (!activeNativeTheme) return;
    try {
      activeNativeTheme.themeSource = theme;
    } catch {
      // Tolerate read-only test doubles that only expose `shouldUseDarkColors`.
    }
  };

  setNativeThemeSource(currentTheme);
  const initialChrome = resolveWindowChromeColors(
    currentTheme,
    activeNativeTheme?.shouldUseDarkColors ?? false,
  );

  let mainWindow: NativeBrowserWindowLike | undefined;
  let nativeIpc: NativeIpcHandle | undefined;
  let rendererUnavailable = false;
  let rendererRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let windowClosed = false;
  let rendererCrashTimestamps: number[] = [];
  const rendererRecoveryDelayMs = deps.rendererRecoveryDelayMs ?? 250;

  const clearRendererRecoveryTimer = (): void => {
    if (rendererRecoveryTimer !== undefined) {
      clearTimeout(rendererRecoveryTimer);
      rendererRecoveryTimer = undefined;
    }
  };

  const scheduleRendererRecoveryCheck = (): void => {
    if (rendererRecoveryTimer !== undefined || cleanedUp || windowClosed) return;
    const win = mainWindow;
    if (!win || win.isDestroyed?.() || win.webContents.isDestroyed?.() || win.webContents.isCrashed?.()) {
      return;
    }
    rendererRecoveryTimer = setTimeout(() => {
      rendererRecoveryTimer = undefined;
      if (cleanedUp || windowClosed || !mainWindow) return;
      if (
        mainWindow.isDestroyed?.() ||
        mainWindow.webContents.isDestroyed?.() ||
        mainWindow.webContents.isCrashed?.()
      ) {
        return;
      }
      rendererUnavailable = false;
    }, rendererRecoveryDelayMs);
    rendererRecoveryTimer.unref?.();
  };

  const syncWindowChrome = (theme: DesktopTheme): void => {
    const chrome = resolveWindowChromeColors(
      theme,
      activeNativeTheme?.shouldUseDarkColors ?? false,
    );
    mainWindow?.setBackgroundColor?.(chrome.backgroundColor);
    if (platform === "win32") {
      mainWindow?.setTitleBarOverlay?.(chrome.titleBarOverlay);
    }
  };

  const applyTheme = (theme: DesktopTheme): void => {
    currentTheme = theme;
    setNativeThemeSource(theme);
    syncWindowChrome(theme);
  };

  const onNativeThemeUpdated = (): void => {
    if (currentTheme !== "system") return;
    syncWindowChrome("system");
  };
  activeNativeTheme?.on?.("updated", onNativeThemeUpdated);

  const ownedNodeRpc = deps.nodeRpc
    ? undefined
    : createNodeRpcAdapter({
        getNodes: () => deps.getSnapshot().nodes,
        getConfig: () => deps.configStore.loadOrInit(),
        getHubClient: deps.getHubClient,
        onHubClientRefreshed: deps.onHubClientRefreshed,
        pool: deps.pool,
        onStreamEvent: (event) => {
          nativeIpc?.emitStreamEvent(event);
        },
      });
  const activeNodeRpc: NativeNodeRpcAdapter = deps.nodeRpc ?? ownedNodeRpc!;
  let cleanedUp = false;
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    rendererUnavailable = true;
    clearRendererRecoveryTimer();
    if (activeNativeTheme?.removeListener) {
      activeNativeTheme.removeListener("updated", onNativeThemeUpdated);
    } else {
      activeNativeTheme?.off?.("updated", onNativeThemeUpdated);
    }
    nativeIpc?.dispose();
    void ownedNodeRpc?.dispose();
  };

  const activeDialog = deps.dialog ?? runtimeUi.dialog;
  const pickLocalDirectory =
    deps.pickLocalDirectory ??
    (activeDialog
      ? async (opts: {
          readonly defaultPath?: string;
          readonly title?: string;
        }): Promise<string | null> => {
          if (!mainWindow) return null;
          const res = await activeDialog.showOpenDialog(mainWindow, {
            properties: ["openDirectory", "createDirectory"],
            ...(opts.defaultPath ? { defaultPath: opts.defaultPath } : {}),
            ...(opts.title ? { title: opts.title } : {}),
          });
          return res.canceled ? null : res.filePaths[0]?.trim() || null;
        }
      : undefined);

  const pickLocalFile =
    deps.pickLocalFile ??
    (activeDialog
      ? async (opts: {
          readonly defaultPath?: string;
          readonly title?: string;
        }): Promise<string | null> => {
          if (!mainWindow) return null;
          const res = await activeDialog.showOpenDialog(mainWindow, {
            properties: ["openFile"],
            ...(opts.defaultPath ? { defaultPath: opts.defaultPath } : {}),
            ...(opts.title ? { title: opts.title } : {}),
          });
          return res.canceled ? null : res.filePaths[0]?.trim() || null;
        }
      : undefined);

  const openLocalPath =
    deps.openLocalPath ??
    (deps.shell.openPath
      ? (localPath: string): Promise<string> => deps.shell.openPath!(localPath)
      : undefined);

  const openExternalUrl =
    deps.openExternalUrl ??
    ((url: string): Promise<void> => deps.shell.openExternal(url));

  nativeIpc = registerNativeIpc({
    ipcMain: deps.ipcMain,
    configStore: deps.configStore,
    getSnapshot: deps.getSnapshot,
    refreshNodes: deps.refreshNodes,
    prepareNodeReconnect: deps.prepareNodeReconnect,
    connectSshNode: deps.connectSshNode,
    onConfigUpdated: deps.onConfigUpdated,
    nodeRpc: activeNodeRpc,
    sessionHistoryCacheStore: deps.sessionHistoryCacheStore,
    pickLocalDirectory,
    pickLocalFile,
    openLocalPath,
    openExternalUrl,
    applyTheme,
    getZoomFactor: () =>
      clampZoomFactor(
        mainWindow?.webContents.getZoomFactor?.() ??
          deps.configStore.loadOrInit().zoomFactor ??
          DEFAULT_ZOOM_FACTOR,
      ),
    applyZoomFactor: (factor) => {
      mainWindow?.webContents.setZoomFactor?.(clampZoomFactor(factor));
    },
    sendStreamBatch: (batch) => {
      if (!mainWindow || rendererUnavailable || windowClosed || cleanedUp)
        return;
      if (mainWindow.isDestroyed?.()) {
        rendererUnavailable = true;
        clearRendererRecoveryTimer();
        return;
      }
      const webContents = mainWindow.webContents;
      if (webContents.isDestroyed?.() || webContents.isCrashed?.()) return;
      try {
        webContents.send(METIS_IPC_CHANNELS.streamBatch, batch);
      } catch (error) {
        // Pause immediate burst delivery so a mid-reload/disposed frame does not
        // spam errors, and schedule a bounded recovery check if the window and
        // webContents are still alive (avoiding permanent stream silence).
        rendererUnavailable = true;
        scheduleRendererRecoveryCheck();
        console.warn(
          "[metis-desktop] failed to send stream batch to renderer:",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  });

  try {
    if (platform !== "darwin")
      (deps.setApplicationMenu ?? runtimeUi.setApplicationMenu)?.(null);
    const platformWindowOptions: Record<string, unknown> =
      platform === "win32"
        ? {
            autoHideMenuBar: true,
            titleBarStyle: "hidden",
            titleBarOverlay: initialChrome.titleBarOverlay,
          }
        : platform === "darwin"
          ? {
              titleBarStyle: "hiddenInset",
              trafficLightPosition: { x: 14, y: 12 },
            }
          : {
              autoHideMenuBar: true,
            };
    const appIconPath =
      deps.appIconPath ?? resolveDesktopAppIconPath(deps.currentDir, platform);
    mainWindow = new deps.BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 960,
      minHeight: 620,
      show: true,
      title: "Metis",
      backgroundColor: initialChrome.backgroundColor,
      ...(appIconPath ? { icon: appIconPath } : {}),
      ...platformWindowOptions,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    if (platform !== "darwin") mainWindow.setMenuBarVisibility?.(false);

    const applySavedZoom = (): void => {
      mainWindow?.webContents.setZoomFactor?.(
        clampZoomFactor(
          deps.configStore.loadOrInit().zoomFactor ?? DEFAULT_ZOOM_FACTOR,
        ),
      );
    };
    applySavedZoom();
    mainWindow.once?.("ready-to-show", applySavedZoom);
    mainWindow.webContents.on?.("did-finish-load", () => {
      if (cleanedUp || windowClosed) return;
      clearRendererRecoveryTimer();
      rendererUnavailable = false;
      applySavedZoom();
    });
    mainWindow.webContents.on?.("render-process-gone", (_event, details) => {
      if (cleanedUp || windowClosed) return;
      clearRendererRecoveryTimer();
      rendererUnavailable = true;
      const reason =
        typeof details === "object" &&
        details !== null &&
        typeof (details as { reason?: unknown }).reason === "string"
          ? (details as { reason: string }).reason
          : "unknown";
      console.error(`[metis-desktop] renderer process gone (${reason})`);
      if (reason === "clean-exit" || windowClosed || !mainWindow) return;
      const now = Date.now();
      rendererCrashTimestamps = rendererCrashTimestamps.filter(
        (at) => now - at < 30_000,
      );
      rendererCrashTimestamps.push(now);
      if (rendererCrashTimestamps.length > 3) {
        console.error(
          "[metis-desktop] renderer crashed repeatedly; auto-reload paused",
        );
        return;
      }
      console.warn("[metis-desktop] reloading window to recover renderer");
      try {
        mainWindow.webContents.reload?.();
      } catch (error) {
        console.error(
          "[metis-desktop] failed to reload renderer:",
          error instanceof Error ? error.message : String(error),
        );
      }
    });
    mainWindow.webContents.on?.("destroyed", () => {
      clearRendererRecoveryTimer();
      rendererUnavailable = true;
    });

    mainWindow.webContents.on?.("before-input-event", (event, rawInput) => {
      if (typeof rawInput !== "object" || rawInput === null) return;
      const action = resolveZoomShortcutDelta(rawInput as NativeInputEventLike);
      if (!action) return;
      (
        event as { preventDefault?: () => void } | undefined
      )?.preventDefault?.();
      const current = clampZoomFactor(
        deps.configStore.loadOrInit().zoomFactor ?? DEFAULT_ZOOM_FACTOR,
      );
      const zoomFactor = action.reset
        ? DEFAULT_ZOOM_FACTOR
        : clampZoomFactor(current + action.delta);
      mainWindow?.webContents.setZoomFactor?.(zoomFactor);
      deps.configStore.updateConfig({ zoomFactor });
      nativeIpc?.emitStreamEvent({
        type: "view.zoom",
        timestamp: Date.now(),
        payload: { zoomFactor },
      });
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith("http://") || url.startsWith("https://"))
        void deps.shell.openExternal(url);
      return { action: "deny" };
    });

    mainWindow.on("closed", () => {
      windowClosed = true;
      rendererUnavailable = true;
      mainWindow = undefined;
      cleanup();
      deps.onClosed?.();
    });

    const devUrl = env.METIS_RENDERER_DEV_URL?.trim();
    if (devUrl) {
      await mainWindow.loadURL(devUrl);
      console.log(
        "[metis-desktop] native renderer loaded from dev server:",
        devUrl,
      );
    } else {
      const rendererIndex = join(deps.currentDir, "renderer", "index.html");
      if (!existsSync(rendererIndex)) {
        throw new Error(
          `Metis Desktop native renderer bundle missing at ${rendererIndex}`,
        );
      }
      await mainWindow.loadFile(rendererIndex);
      console.log("[metis-desktop] native renderer loaded:", rendererIndex);
    }
    applySavedZoom();
  } catch (error) {
    cleanup();
    throw error;
  }

  const activeIpc = nativeIpc;
  return {
    window: mainWindow,
    nativeIpc: activeIpc,
    nodeRpc: ownedNodeRpc,
    applyTheme,
    pushSnapshot(): void {
      activeIpc.emitStreamEvent({
        type: "workbench:snapshot",
        timestamp: Date.now(),
        payload: toPublicDesktopSnapshot(deps.getSnapshot()),
      });
    },
    dispose(): void {
      cleanup();
    },
  };
}
