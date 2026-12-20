import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  DEFAULT_ATMOSPHERE,
  DEFAULT_FONT_PRESET,
  DesktopConfigStore,
  METIS_IPC_CHANNELS,
  buildDesktopNodeList,
  registerNativeIpc,
  sanitizeAtmosphere,
  sanitizeFontPreset,
  type DesktopAtmosphere,
  type DesktopFontPreset,
  type DesktopPublicConfig,
  type DesktopSnapshot as MainDesktopSnapshot,
  type IpcResult,
  type NativeIpcMain,
} from "../dist/main.js";
import type { DesktopSnapshot, RendererBridge } from "../renderer/bridge/types.ts";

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

const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const {
  ATMOSPHERE_STORAGE_KEY,
  FONT_PRESET_STORAGE_KEY,
  SettingsModal,
  hydrateAppearanceFromStorage,
} = await import("../renderer/components/SettingsModal.tsx");

function createFakeIpcMain() {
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

function makeMainSnapshot(configStore: DesktopConfigStore): MainDesktopSnapshot {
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
        authenticatedUrl: "http://127.0.0.1:4781/?token=secret",
      },
      hubNodes: [],
    }),
  };
}

function makeRendererSnapshot(): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: "system",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    hosts: [
      {
        id: "local",
        name: "本机",
        isLocal: true,
        status: "online",
        endpoint: "http://127.0.0.1:4781",
        projects: ["metis"],
        pendingCount: 0,
        runningCount: 0,
      },
    ],
    sessions: [],
    draftSession: null,
    activeSessionId: null,
    activeWorkspace: null,
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    identityFingerprint: "ed25519:metis-test",
    deviceId: "metis-test",
    deviceLabel: "Metis Desktop",
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----",
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
  };
}

function extractBalancedBlock(source: string, headerIndex: number): string {
  const openBrace = source.indexOf("{", headerIndex);
  assert.notEqual(openBrace, -1, `expected opening brace at index ${headerIndex}`);
  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBrace, i + 1);
    }
  }
  assert.fail(`unbalanced CSS block starting at index ${headerIndex}`);
}

test("DesktopConfigStore defaults atmosphere to stone and fontPreset to precision, round-trips updates, and falls back on invalid values", () => {
  assert.equal(DEFAULT_ATMOSPHERE, "stone");
  assert.equal(DEFAULT_FONT_PRESET, "precision");
  assert.equal(sanitizeAtmosphere("stone"), "stone");
  assert.equal(sanitizeAtmosphere("slate"), "slate");
  assert.equal(sanitizeAtmosphere("dusk"), "dusk");
  assert.equal(sanitizeAtmosphere("neon"), undefined);
  assert.equal(sanitizeAtmosphere(null), undefined);
  assert.equal(sanitizeFontPreset("precision"), "precision");
  assert.equal(sanitizeFontPreset("reading"), "reading");
  assert.equal(sanitizeFontPreset("craft"), "craft");
  assert.equal(sanitizeFontPreset("serif"), undefined);
  assert.equal(sanitizeFontPreset(42), undefined);

  const dir = mkdtempSync(join(tmpdir(), "metis-appearance-cfg-"));
  try {
    const filePath = join(dir, "desktop-config.json");
    const store = new DesktopConfigStore(filePath);

    // 1. Fresh initialization defaults to stone / precision
    const fresh = store.loadOrInit();
    assert.equal(fresh.atmosphere, "stone");
    assert.equal(fresh.fontPreset, "precision");

    // 2. Round-trip every valid atmosphere & fontPreset
    const atmospheres: readonly DesktopAtmosphere[] = ["stone", "slate", "dusk"];
    const fontPresets: readonly DesktopFontPreset[] = [
      "precision",
      "reading",
      "craft",
    ];
    for (const atmosphere of atmospheres) {
      for (const fontPreset of fontPresets) {
        const updated = store.updateConfig({ atmosphere, fontPreset });
        assert.equal(updated.atmosphere, atmosphere);
        assert.equal(updated.fontPreset, fontPreset);
        const reloaded = store.loadOrInit();
        assert.equal(reloaded.atmosphere, atmosphere);
        assert.equal(reloaded.fontPreset, fontPreset);
      }
    }

    // 3. Backward compatibility: legacy config omitting atmosphere & fontPreset defaults safely
    const legacy = JSON.parse(readFileSync(filePath, "utf8")) as Record<
      string,
      unknown
    >;
    delete legacy.atmosphere;
    delete legacy.fontPreset;
    writeFileSync(filePath, JSON.stringify(legacy, null, 2));
    const fromLegacy = store.loadOrInit();
    assert.equal(fromLegacy.atmosphere, "stone");
    assert.equal(fromLegacy.fontPreset, "precision");

    // 4. Corrupt values on disk fall back safely
    writeFileSync(
      filePath,
      JSON.stringify(
        { ...legacy, atmosphere: "ultraviolet", fontPreset: "comic-sans" },
        null,
        2,
      ),
    );
    const fromInvalidDisk = store.loadOrInit();
    assert.equal(fromInvalidDisk.atmosphere, "stone");
    assert.equal(fromInvalidDisk.fontPreset, "precision");

    // 5. Invalid values passed to update() fall back safely
    const fromInvalidPatch = store.update({
      atmosphere: "invalid" as DesktopAtmosphere,
      fontPreset: "invalid" as DesktopFontPreset,
    });
    assert.equal(fromInvalidPatch.atmosphere, "stone");
    assert.equal(fromInvalidPatch.fontPreset, "precision");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Native IPC metis:config:get and metis:config:update persist atmosphere and fontPreset while ignoring invalid values", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-appearance-ipc-"));
  try {
    const configStore = new DesktopConfigStore(join(dir, "desktop-config.json"));
    const fakeIpc = createFakeIpcMain();
    const handle = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore,
      getSnapshot: () => makeMainSnapshot(configStore),
      refreshNodes: async () => undefined,
    });
    try {
      const initial = await fakeIpc.invoke<IpcResult<DesktopPublicConfig>>(
        METIS_IPC_CHANNELS.configGet,
      );
      assert.equal(initial.ok, true);
      if (initial.ok) {
        assert.equal(initial.data.atmosphere, "stone");
        assert.equal(initial.data.fontPreset, "precision");
      }

      const updated = await fakeIpc.invoke<IpcResult<DesktopPublicConfig>>(
        METIS_IPC_CHANNELS.configUpdate,
        { atmosphere: "dusk", fontPreset: "reading" },
      );
      assert.equal(updated.ok, true);
      if (updated.ok) {
        assert.equal(updated.data.atmosphere, "dusk");
        assert.equal(updated.data.fontPreset, "reading");
      }

      // Invalid values in an IPC patch are ignored rather than clobbering valid values
      const afterInvalid = await fakeIpc.invoke<IpcResult<DesktopPublicConfig>>(
        METIS_IPC_CHANNELS.configUpdate,
        { atmosphere: "bogus", fontPreset: "bogus" },
      );
      assert.equal(afterInvalid.ok, true);
      if (afterInvalid.ok) {
        assert.equal(afterInvalid.data.atmosphere, "dusk");
        assert.equal(afterInvalid.data.fontPreset, "reading");
      }
      assert.equal(configStore.loadOrInit().atmosphere, "dusk");
      assert.equal(configStore.loadOrInit().fontPreset, "reading");
    } finally {
      handle.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tokens.css defines compact Latin OFL fonts, 3 font presets, and full OKLCH parity across 3 atmospheres × 2 themes", () => {
  const tokensCss = readFileSync(
    fileURLToPath(
      new URL("../renderer/styles/tokens.css", import.meta.url),
    ),
    "utf8",
  );

  // 1. Compact Latin OFL-1.1 Variable Fonts only (no bloated non-Latin subsets)
  for (const woff2 of [
    "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
    "@fontsource-variable/inter/files/inter-latin-wght-italic.woff2",
    "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
    "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-italic.woff2",
  ]) {
    assert.ok(tokensCss.includes(woff2), `missing compact font asset ${woff2}`);
  }
  assert.equal(/cyrillic|greek|vietnamese|latin-ext/i.test(tokensCss), false);
  assert.match(tokensCss, /font-family:\s*"Metis CJK"/);
  assert.match(tokensCss, /size-adjust:\s*98%/);
  assert.match(
    tokensCss,
    /unicode-range:\s*U\+4E00-9FFF,\s*U\+3400-4DBF,\s*U\+3000-303F,\s*U\+FF00-FFEF/,
  );

  // 2. 3 Typography Presets on :root
  for (const preset of ["precision", "reading", "craft"] as const) {
    const marker = `:root[data-font-preset="${preset}"]`;
    const idx = tokensCss.indexOf(marker);
    assert.notEqual(idx, -1, `missing font preset block ${marker}`);
    const block = extractBalancedBlock(tokensCss, idx);
    assert.ok(block.includes("--metis-font-sans:"), `${preset} missing --metis-font-sans`);
    assert.ok(block.includes("--metis-font-prose:"), `${preset} missing --metis-font-prose`);
    assert.ok(block.includes("--metis-font-mono:"), `${preset} missing --metis-font-mono`);
    assert.match(
      block,
      /font-feature-settings:\s*"cv05"\s+1,\s*"ss01"\s+1/,
      `${preset} missing crisp Inter OpenType features`,
    );
    if (preset === "reading") {
      assert.match(block, /--metis-font-prose:[^;]*LXGW WenKai Screen/);
      assert.doesNotMatch(block, /--metis-font-sans:[^;]*LXGW WenKai/);
    }
    if (preset === "craft") {
      assert.match(
        block,
        /--metis-font-mono:[^;]*"Maple Mono NF CN",\s*"Sarasa Mono SC",\s*"Sarasa Term SC"/,
      );
    }
  }

  // 3. Zero non-OKLCH hex/rgb color literals in tokens.css
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(tokensCss), false);
  assert.equal(/\brgba?\s*\(/.test(tokensCss), false);

  // 4. Split Dark vs Light cleanly (keeps mermaid-diagram.test.ts split invariant too)
  const lightSplit = tokensCss.split('[data-theme="light"]');
  assert.equal(lightSplit.length, 2);
  const darkSection = lightSplit[0]!;
  const lightSection = lightSplit[1]!;

  const syntaxTokens = [
    "--metis-syn-keyword",
    "--metis-syn-string",
    "--metis-syn-function",
    "--metis-syn-type",
    "--metis-syn-comment",
    "--metis-syn-number",
    "--metis-syn-operator",
    "--metis-syn-property",
    "--metis-syn-variable",
    "--metis-syn-tag",
    "--metis-syn-meta",
    "--metis-syn-inserted",
    "--metis-syn-deleted",
  ] as const;

  const toolTokens = [
    "--metis-tool-read",
    "--metis-tool-edit",
    "--metis-tool-exec",
    "--metis-tool-agent",
    "--metis-tool-web",
    "--metis-tool-error",
  ] as const;

  const coreTokens = [
    "--metis-bg-chrome",
    "--metis-bg-canvas",
    "--metis-bg-surface",
    "--metis-text-primary",
    "--metis-border-subtle",
    "--metis-accent",
  ] as const;

  // Verify default Stone (dark & light) + nested Slate & Dusk blocks in BOTH dark & light
  for (const [themeLabel, section] of [
    ["dark", darkSection],
    ["light", lightSection],
  ] as const) {
    // Stone default block
    for (const token of [...coreTokens, ...syntaxTokens, ...toolTokens]) {
      assert.ok(
        section.includes(`${token}:`),
        `${themeLabel} stone missing ${token}`,
      );
    }
    assert.ok(
      section.includes('[data-atmosphere="stone"]'),
      `${themeLabel} missing explicit stone selector`,
    );

    // Slate & Dusk nested blocks must define full parity across core, syntax, and tool tokens
    for (const atmosphere of ["slate", "dusk"] as const) {
      const marker = `[data-atmosphere="${atmosphere}"]`;
      const idx = section.indexOf(marker);
      assert.notEqual(idx, -1, `${themeLabel} missing ${marker}`);
      const block = extractBalancedBlock(section, idx);
      for (const token of [...coreTokens, ...syntaxTokens, ...toolTokens]) {
        assert.ok(
          block.includes(`${token}:`),
          `${themeLabel} ${atmosphere} missing ${token}`,
        );
      }
    }

    // All --pele-* color/font tokens inherit from --metis-* custom properties
    for (const peleToken of [
      "--pele-bg",
      "--pele-fg",
      "--pele-muted",
      "--pele-line",
      "--pele-surface",
      "--pele-surface-alt",
      "--pele-border",
      "--pele-accent",
      "--pele-critical",
      "--pele-error",
      "--pele-fg-on-dark",
      "--pele-fg-on-light",
      "--pele-font",
      "--pele-font-mono",
      "--pele-radius",
      "--pele-series-1",
      "--pele-series-2",
      "--pele-series-3",
      "--pele-series-4",
      "--pele-series-5",
      "--pele-series-6",
      "--pele-series-7",
      "--pele-series-8",
    ]) {
      assert.match(
        section,
        new RegExp(`${peleToken}:\\s*var\\(--metis-`),
        `${themeLabel} ${peleToken} must inherit from a --metis-* variable`,
      );
    }
  }

  // 5. All 13 .metis-syn-* utility classes map directly to var(--metis-syn-*)
  for (const synToken of syntaxTokens) {
    const className = synToken.replace(/^--/, ".");
    assert.match(
      tokensCss,
      new RegExp(`${className.replace(".", "\\.")}\\s*\\{[^}]*color:\\s*var\\(${synToken}\\)`),
      `missing utility class ${className}`,
    );
  }
});

test("hydrateAppearanceFromStorage mirrors localStorage and query overrides to document dataset safely", () => {
  const makeRoot = () => ({ dataset: {} as Record<string, string> }) as unknown as HTMLElement;
  const makeStorage = (entries: Record<string, string>) => ({
    getItem(key: string) {
      return entries[key] ?? null;
    },
  });

  // Defaults when empty
  const rootDefault = makeRoot();
  const resDefault = hydrateAppearanceFromStorage({
    storage: makeStorage({}),
    root: rootDefault,
    search: "",
  });
  assert.equal(resDefault.atmosphere, "stone");
  assert.equal(resDefault.fontPreset, "precision");
  assert.equal(rootDefault.dataset.atmosphere, "stone");
  assert.equal(rootDefault.dataset.fontPreset, "precision");

  // Hydrates valid localStorage values
  const rootStored = makeRoot();
  const resStored = hydrateAppearanceFromStorage({
    storage: makeStorage({
      [ATMOSPHERE_STORAGE_KEY]: "slate",
      [FONT_PRESET_STORAGE_KEY]: "craft",
    }),
    root: rootStored,
    search: "",
  });
  assert.equal(resStored.atmosphere, "slate");
  assert.equal(resStored.fontPreset, "craft");
  assert.equal(rootStored.dataset.atmosphere, "slate");
  assert.equal(rootStored.dataset.fontPreset, "craft");

  // Falls back safely when storage holds corrupted values
  const rootInvalid = makeRoot();
  const resInvalid = hydrateAppearanceFromStorage({
    storage: makeStorage({
      [ATMOSPHERE_STORAGE_KEY]: "invalid-atmo",
      [FONT_PRESET_STORAGE_KEY]: "invalid-font",
    }),
    root: rootInvalid,
    search: "",
  });
  assert.equal(resInvalid.atmosphere, "stone");
  assert.equal(resInvalid.fontPreset, "precision");
  assert.equal(rootInvalid.dataset.atmosphere, "stone");
  assert.equal(rootInvalid.dataset.fontPreset, "precision");

  // Explicit URL query overrides storage
  const rootQuery = makeRoot();
  const resQuery = hydrateAppearanceFromStorage({
    storage: makeStorage({
      [ATMOSPHERE_STORAGE_KEY]: "stone",
      [FONT_PRESET_STORAGE_KEY]: "precision",
    }),
    root: rootQuery,
    search: "?atmosphere=dusk&fontPreset=reading",
  });
  assert.equal(resQuery.atmosphere, "dusk");
  assert.equal(resQuery.fontPreset, "reading");
  assert.equal(resQuery.hasExplicitAtmosphere, true);
  assert.equal(resQuery.hasExplicitFontPreset, true);
  assert.equal(rootQuery.dataset.atmosphere, "dusk");
  assert.equal(rootQuery.dataset.fontPreset, "reading");
});

test("SettingsModal Appearance tab SSR renders 氛围主题 and 字体预设 selectors with active state and specimens", () => {
  const snapshot = makeRendererSnapshot();
  const fakeBridge = {
    setThemePreference: async () => undefined,
    setZoomFactor: async () => undefined,
    setDefaultDensity: async () => undefined,
  } as unknown as RendererBridge;

  const renderAppearance = (props?: {
    atmosphere?: DesktopAtmosphere;
    fontPreset?: DesktopFontPreset;
  }) =>
    renderToStaticMarkup(
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge: fakeBridge,
            snapshot,
            theme: "dark",
            setTheme: () => undefined,
          },
        },
        React.createElement(SettingsModal, {
          snapshot,
          theme: "dark",
          onChangeTheme: () => undefined,
          onReconnectHost: () => undefined,
          onClose: () => undefined,
          initialTab: "appearance",
          ...props,
        }),
      ),
    );

  // Default state: stone + precision active
  const defaultHtml = renderAppearance();
  assert.match(defaultHtml, /主题/);
  assert.match(defaultHtml, /氛围主题/);
  assert.match(defaultHtml, /暖纸墨韵/);
  assert.match(defaultHtml, /极简微灰/);
  assert.match(defaultHtml, /静谧微蓝/);
  assert.match(defaultHtml, /st-atmo-swatch-stone/);
  assert.match(defaultHtml, /st-atmo-swatch-slate/);
  assert.match(defaultHtml, /st-atmo-swatch-dusk/);
  assert.match(defaultHtml, /dot-bg/);
  assert.match(defaultHtml, /dot-surface/);
  assert.match(defaultHtml, /dot-accent/);
  assert.match(
    defaultHtml,
    /aria-checked="true"[^>]*data-testid="atmosphere-option-stone"/,
  );
  assert.match(defaultHtml, /字体预设/);
  assert.match(defaultHtml, /精简现代/);
  assert.match(defaultHtml, /温润长文/);
  assert.match(defaultHtml, /终端匠艺/);
  assert.match(defaultHtml, /中英混排/);
  assert.match(defaultHtml, /0123 fn\(\)/);
  assert.match(
    defaultHtml,
    /aria-checked="true"[^>]*data-testid="font-preset-option-precision"/,
  );
  // Existing appearance controls preserved
  assert.match(defaultHtml, /缩放比例/);
  assert.match(defaultHtml, /110%/);
  assert.match(defaultHtml, /默认显示密度/);

  // Explicit atmosphere & fontPreset reflected as active
  const customHtml = renderAppearance({
    atmosphere: "dusk",
    fontPreset: "craft",
  });
  assert.match(
    customHtml,
    /aria-checked="true"[^>]*data-testid="atmosphere-option-dusk"/,
  );
  assert.match(
    customHtml,
    /aria-checked="false"[^>]*data-testid="atmosphere-option-stone"/,
  );
  assert.match(
    customHtml,
    /aria-checked="true"[^>]*data-testid="font-preset-option-craft"/,
  );
  assert.match(
    customHtml,
    /aria-checked="false"[^>]*data-testid="font-preset-option-precision"/,
  );
});
