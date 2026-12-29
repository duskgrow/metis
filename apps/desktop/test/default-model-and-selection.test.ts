import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  HostDefaultModelSelection,
  MetisRoleSpec,
} from "@metis/protocol";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  HostNode,
  ModelCatalogEntry,
  RendererBridge,
  SessionItem,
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

const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { ModelSettingsTab } = await import(
  "../renderer/components/ModelSettingsTab.tsx"
);
const { resolveActiveModelEntry } = await import(
  "../renderer/components/ModelEffortPicker.tsx"
);
const { evaluateProfilePresetDiff } = await import(
  "../renderer/components/RunProfileCapsule.tsx"
);
const { FloatingComposer } = await import(
  "../renderer/components/FloatingComposer.tsx"
);
const { KeyboardProvider } = await import(
  "../renderer/keyboard/context.tsx"
);
const { cycleActiveEffort } = await import(
  "../renderer/useDesktopCommands.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { createElectronExtraActions } = await import(
  "../renderer/bridge/electron-actions.ts"
);
const { createElectronSessionActions } = await import(
  "../renderer/bridge/electron-session-actions.ts"
);
const { createElectronProviderActions } = await import(
  "../renderer/bridge/electron-provider-actions.ts"
);
const { createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { applySessionEvent } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const {
  resolveDefaultModelSelection,
  syncDraftSessionWithRolePreset,
} = await import("../renderer/bridge/role-preset-utils.ts");

// ---------------------------------------------------------------------------
// Shared Fixtures & Minimal In-Process DOM Harness
// ---------------------------------------------------------------------------

const CARBON_MODEL: ModelCatalogEntry = {
  id: "gemini-4-carbon",
  provider: "acp:agy",
  providerName: "Agy",
  displayName: "Gemini 4 Carbon",
  supportsTools: true,
  supportsVision: true,
  configured: true,
  reasoning: {
    kind: "levels",
    levels: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ],
    defaultLevel: "high",
  },
};

const NEON_MODEL: ModelCatalogEntry = {
  id: "gemini-4-neon",
  provider: "acp:agy",
  providerName: "Agy",
  displayName: "Gemini 4 Neon",
  supportsTools: true,
  supportsVision: true,
  configured: true,
  reasoning: {
    kind: "levels",
    levels: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra High" },
    ],
    defaultLevel: "xhigh",
  },
};

const DEEPSEEK_MODEL: ModelCatalogEntry = {
  id: "deepseek-chat",
  provider: "deepseek",
  providerName: "DeepSeek",
  displayName: "DeepSeek Chat",
  supportsTools: true,
  supportsVision: false,
  configured: true,
  reasoning: { kind: "none" },
};

const SAMPLE_CATALOG: readonly ModelCatalogEntry[] = [
  CARBON_MODEL,
  NEON_MODEL,
  DEEPSEEK_MODEL,
];

function makeHost(id = "local"): HostNode {
  return {
    id,
    name: "Local",
    kind: "local",
    address: "http://127.0.0.1:4096",
    status: "online",
    cpuPct: 10,
    memUsedGb: 4,
    memTotalGb: 16,
    activeSessions: 1,
    version: "1.0.0",
    projects: ["/repo/metis"],
  };
}

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    hostId: "local",
    title: id,
    project: "/repo/metis",
    cwd: "/repo/metis",
    status: "idle",
    updatedAt: "刚刚",
    updatedAtMs: 1_700_000_000_000,
    unread: false,
    messageCount: 1,
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "high",
    telemetry: {
      contextWindow: 128_000,
      contextPct: 12,
      cacheHitPct: 0,
      uncachedInputTokens: 100,
      outputTokens: 50,
    },
    ...overrides,
  };
}

function makeRole(
  id: string,
  runtime?: MetisRoleSpec["runtime"],
): MetisRoleSpec {
  return {
    schemaVersion: 1,
    id,
    name: id,
    summary: id,
    archetype: id === "planner" ? "planner" : "orchestrator",
    builtIn: true,
    enabled: true,
    origin: "builtin",
    systemPrompt: `Prompt for ${id}`,
    capabilities: {
      filesystem: "workspace_write",
      terminal: true,
      web: true,
      workMutate: true,
      metisConfig: false,
      delegation: { enabled: true, maxDepth: 2, allowedTargetRoles: [] },
    },
    ...(runtime ? { runtime } : {}),
  };
}

interface MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  cancelBubble: boolean;
  target: unknown;
  currentTarget: unknown;
  preventDefault(): void;
  stopPropagation(): void;
}

function installTinyDom() {
  class TinyEvent implements MiniEvent {
    readonly type: string;
    readonly bubbles: boolean;
    readonly cancelable: boolean;
    defaultPrevented = false;
    cancelBubble = false;
    target: unknown = null;
    currentTarget: unknown = null;
    constructor(
      type: string,
      init?: { bubbles?: boolean; cancelable?: boolean },
    ) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
      this.cancelable = Boolean(init?.cancelable);
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.cancelBubble = true;
    }
  }
  class TinyNode {
    readonly nodeType: number;
    readonly nodeName: string;
    readonly childNodes: TinyNode[] = [];
    parentNode: TinyNode | null = null;
    ownerDocument: TinyDoc | null;
    nodeValue: string | null = null;
    private listeners = new Map<string, Array<(e: TinyEvent) => void>>();
    constructor(nodeType: number, nodeName: string, doc: TinyDoc | null) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = doc;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
    }
    get textContent(): string {
      if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue ?? "";
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v: string) {
      if (this.nodeType === 3 || this.nodeType === 8) {
        this.nodeValue = String(v);
        return;
      }
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes.length = 0;
      if (v && this.ownerDocument) {
        this.appendChild(this.ownerDocument.createTextNode(String(v)));
      }
    }
    appendChild<T extends TinyNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T extends TinyNode>(child: T, ref: TinyNode | null): T {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const i = this.childNodes.indexOf(ref);
      if (i < 0) return this.appendChild(child);
      child.parentNode = this;
      this.childNodes.splice(i, 0, child);
      return child;
    }
    removeChild<T extends TinyNode>(child: T): T {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) {
        this.childNodes.splice(i, 1);
        child.parentNode = null;
      }
      return child;
    }
    contains(other: TinyNode | null): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    addEventListener(type: string, fn: (e: TinyEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      if (!list.includes(fn)) list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: (e: TinyEvent) => void) {
      const list = this.listeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }
    dispatchEvent(event: TinyEvent): boolean {
      if (event.target === null) event.target = this;
      let cur: TinyNode | null = this;
      while (cur) {
        event.currentTarget = cur;
        const list = [...(cur.listeners.get(event.type) ?? [])];
        for (const fn of list) fn(event);
        if (!event.bubbles || event.cancelBubble) break;
        cur = cur.parentNode;
      }
      return !event.defaultPrevented;
    }
  }
  class TinyElement extends TinyNode {
    readonly tagName: string;
    readonly namespaceURI: string;
    readonly attrs = new Map<string, string>();
    readonly style: Record<string, string> = {};
    readonly dataset: Record<string, string> = {};
    disabled = false;
    value = "";
    defaultValue = "";
    checked = false;
    defaultChecked = false;
    selected = false;
    constructor(tag: string, doc: TinyDoc, ns?: string) {
      const name = ns ? tag : tag.toUpperCase();
      super(1, name, doc);
      this.tagName = name;
      this.namespaceURI = ns ?? "http://www.w3.org/1999/xhtml";
    }
    get className() {
      return this.attrs.get("class") ?? "";
    }
    set className(v: string) {
      this.attrs.set("class", String(v));
    }
    get id() {
      return this.attrs.get("id") ?? "";
    }
    set id(v: string) {
      this.attrs.set("id", String(v));
    }
    get children(): TinyElement[] {
      return this.childNodes.filter(
        (c): c is TinyElement => c instanceof TinyElement,
      );
    }
    setAttribute(name: string, val: string) {
      if (name === "disabled") this.disabled = true;
      this.attrs.set(name, String(val));
    }
    removeAttribute(name: string) {
      if (name === "disabled") this.disabled = false;
      this.attrs.delete(name);
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    hasAttribute(name: string) {
      return this.attrs.has(name);
    }
    getBoundingClientRect() {
      return {
        top: 200,
        left: 100,
        bottom: 224,
        right: 260,
        width: 160,
        height: 24,
        x: 100,
        y: 200,
        toJSON() {
          return this;
        },
      };
    }
    focus() {}
    blur() {}
    click() {
      if (this.disabled) return;
      this.dispatchEvent(
        new TinyEvent("click", { bubbles: true, cancelable: true }),
      );
    }
    findAll(pred: (el: TinyElement) => boolean): TinyElement[] {
      const out: TinyElement[] = [];
      const walk = (n: TinyNode) => {
        for (const c of n.childNodes) {
          if (c instanceof TinyElement) {
            if (pred(c)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelectorAll(selector: string): TinyElement[] {
      if (
        selector === '[data-testid="run-profile-model-list"] [role="option"]'
      ) {
        const list = this.findAll(
          (el) => el.getAttribute("data-testid") === "run-profile-model-list",
        )[0];
        return list
          ? list.findAll((el) => el.getAttribute("role") === "option")
          : [];
      }
      if (selector.startsWith('[data-testid="') && selector.endsWith('"]')) {
        const id = selector.slice('[data-testid="'.length, -2);
        return this.findAll((el) => el.getAttribute("data-testid") === id);
      }
      return this.findAll(
        (el) => el.tagName.toLowerCase() === selector.toLowerCase(),
      );
    }
    querySelector(selector: string): TinyElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }
  class TinyDoc extends TinyNode {
    readonly documentElement: TinyElement;
    readonly body: TinyElement;
    readonly head: TinyElement;
    defaultView: unknown = null;
    activeElement: TinyElement | null = null;
    constructor() {
      super(9, "#document", null);
      this.ownerDocument = this;
      this.documentElement = new TinyElement("html", this);
      this.head = new TinyElement("head", this);
      this.body = new TinyElement("body", this);
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(tag: string) {
      return new TinyElement(tag, this);
    }
    createElementNS(ns: string, tag: string) {
      return new TinyElement(tag, this, ns);
    }
    createDocumentFragment() {
      return new TinyNode(11, "#document-fragment", this);
    }
    createTextNode(text: string) {
      const n = new TinyNode(3, "#text", this);
      n.nodeValue = String(text);
      return n;
    }
    createComment(text: string) {
      const n = new TinyNode(8, "#comment", this);
      n.nodeValue = String(text);
      return n;
    }
  }

  class TinyIFrame extends TinyElement {}
  const doc = new TinyDoc();
  const winListeners = new Map<string, Array<(e: TinyEvent) => void>>();
  const win = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    navigator: { userAgent: "node" },
    HTMLElement: TinyElement,
    HTMLInputElement: TinyElement,
    HTMLSelectElement: TinyElement,
    HTMLTextAreaElement: TinyElement,
    HTMLIFrameElement: TinyIFrame,
    Element: TinyElement,
    Node: TinyNode,
    Event: TinyEvent,
    MouseEvent: TinyEvent,
    KeyboardEvent: TinyEvent,
    setTimeout(fn: () => void, ms?: number) {
      return globalThis.setTimeout(fn, ms);
    },
    clearTimeout(id: ReturnType<typeof globalThis.setTimeout>) {
      globalThis.clearTimeout(id);
    },
    addEventListener(type: string, fn: (e: TinyEvent) => void) {
      const list = winListeners.get(type) ?? [];
      if (!list.includes(fn)) list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: TinyEvent) => void) {
      const list = winListeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    requestAnimationFrame(cb: () => void) {
      return setTimeout(cb, 0);
    },
    cancelAnimationFrame(id: ReturnType<typeof setTimeout>) {
      clearTimeout(id);
    },
    getComputedStyle() {
      return { getPropertyValue: () => "" };
    },
    getSelection() {
      return {
        anchorNode: null,
        anchorOffset: 0,
        focusNode: null,
        focusOffset: 0,
        rangeCount: 0,
        isCollapsed: true,
        toString: () => "",
      };
    },
  };
  doc.defaultView = win;

  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    HTMLInputElement: g.HTMLInputElement,
    HTMLSelectElement: g.HTMLSelectElement,
    HTMLTextAreaElement: g.HTMLTextAreaElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    Node: g.Node,
    Event: g.Event,
    MouseEvent: g.MouseEvent,
    KeyboardEvent: g.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  g.window = win;
  g.document = doc;
  g.Element = TinyElement;
  g.HTMLElement = TinyElement;
  g.HTMLInputElement = TinyElement;
  g.HTMLSelectElement = TinyElement;
  g.HTMLTextAreaElement = TinyElement;
  g.HTMLIFrameElement = TinyIFrame;
  g.Node = TinyNode;
  g.Event = TinyEvent;
  g.MouseEvent = TinyEvent;
  g.KeyboardEvent = TinyEvent;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    doc,
    win,
    cleanup() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 1. ModelSettingsTab — Strictly reflects defaultModelByNode & calls setDefaultModel
// ---------------------------------------------------------------------------

test("ModelSettingsTab renders default badge strictly from defaultModelByNode and saves ACP/DSH defaults via setDefaultModel without mutating activeSession", async () => {
  const dom = installTinyDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  try {
    const setDefaultCalls: Array<{
      nodeId: string;
      selection: HostDefaultModelSelection | null;
    }> = [];
    const selectModelCalls: unknown[] = [];
    let nextSaveOk = true;

    const activeSession = makeSession("acp-agy-live", {
      provider: "acp:agy",
      model: "gemini-4-neon",
      effort: "xhigh",
    });

    const snap: DesktopSnapshot = {
      ...buildInitialLiveSnapshot(),
      isLiveMode: false,
      hosts: [makeHost()],
      sessions: [activeSession],
      activeSessionId: activeSession.id,
      modelCatalogByNode: { local: [...SAMPLE_CATALOG] },
      defaultModelByNode: { local: null },
      defaultModelSupportedByNode: { local: true },
    };

    const bridge = {
      setDefaultModel: async (
        nodeId: string,
        selection: HostDefaultModelSelection | null,
      ) => {
        setDefaultCalls.push({ nodeId, selection });
        if (!nextSaveOk) return false;
        snap.defaultModelByNode = {
          ...(snap.defaultModelByNode ?? {}),
          [nodeId]: selection,
        };
        return true;
      },
      selectModel: async (...args: unknown[]) => {
        selectModelCalls.push(args);
        return true;
      },
      getFastModelConfig: async () => ({
        ok: true,
        supported: true,
        config: {
          schemaVersion: 1,
          sharedProfile: { baseUrl: "", model: "", allowPrivateHttp: false },
          decision: { tier: "off" },
          ask: { tier: "off" },
        },
        credentials: [],
      }),
    } as unknown as RendererBridge;

    const renderTab = async () => {
      await act(async () => {
        root.render(
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge, snapshot: { ...snap } } },
            React.createElement(ModelSettingsTab, {
              snapshot: { ...snap },
              nodeId: "local",
              onChangeNodeId: () => {},
            }),
          ),
        );
      });
    };

    // Case A: defaultModelByNode is null — shows unset banner, NEVER marks activeSession's neon as "当前默认"
    await renderTab();
    assert.ok(
      container.querySelector('[data-testid="default-model-unset-banner"]'),
      "must render unset default model banner when defaultModelByNode[nodeId] is null",
    );
    const initialModelRows = container.findAll((el) =>
      el.className.includes("st-model-row"),
    );
    assert.ok(initialModelRows.length >= 3);
    assert.ok(
      initialModelRows.every((row) => !row.textContent.includes("当前默认")),
      "must not fabricate 当前默认 badge from activeSession or readyModels[0]",
    );
    assert.ok(
      container.textContent.includes("在对话中切换模型不会改动此项"),
      "must render explanatory default-model scope subtitle",
    );

    // Click "设为默认" on ACP model Gemini 4 Carbon
    const findRowButton = (modelLabel: string) => {
      const row = container
        .findAll((el) => el.className.includes("st-model-row"))
        .find((el) => el.textContent.includes(modelLabel));
      assert.ok(row, `expected row for ${modelLabel}`);
      return row.findAll((el) => el.tagName === "BUTTON")[0];
    };

    const carbonBtn = findRowButton("Gemini 4 Carbon");
    assert.ok(carbonBtn);
    await act(async () => {
      carbonBtn.click();
    });
    assert.equal(setDefaultCalls.length, 1);
    assert.deepEqual(setDefaultCalls[0], {
      nodeId: "local",
      selection: {
        provider: "acp:agy",
        model: "gemini-4-carbon",
        effort: "high",
      },
    });
    assert.equal(selectModelCalls.length, 0);
    assert.equal(activeSession.model, "gemini-4-neon");

    // Re-render with updated defaultModelByNode -> Carbon shows 当前默认, activeSession still Neon
    await renderTab();
    assert.equal(
      container.querySelector('[data-testid="default-model-unset-banner"]'),
      null,
    );
    const carbonRow = container
      .findAll((el) => el.className.includes("st-model-row"))
      .find((el) => el.textContent.includes("Gemini 4 Carbon"));
    assert.ok(carbonRow?.textContent.includes("当前默认"));
    const neonRow = container
      .findAll((el) => el.className.includes("st-model-row"))
      .find((el) => el.textContent.includes("Gemini 4 Neon"));
    assert.ok(neonRow?.textContent.includes("设为默认"));

    // Click "设为默认" on DSH model DeepSeek Chat
    const dsBtn = findRowButton("DeepSeek Chat");
    assert.ok(dsBtn);
    await act(async () => {
      dsBtn.click();
    });
    assert.equal(setDefaultCalls.length, 2);
    assert.deepEqual(setDefaultCalls[1], {
      nodeId: "local",
      selection: {
        provider: "deepseek",
        model: "deepseek-chat",
      },
    });
    assert.equal(selectModelCalls.length, 0);
    assert.equal(activeSession.model, "gemini-4-neon");

    // Save failure surfaces inline alert
    nextSaveOk = false;
    await renderTab();
    const carbonBtnRetry = findRowButton("Gemini 4 Carbon");
    assert.ok(carbonBtnRetry);
    await act(async () => {
      carbonBtnRetry.click();
    });
    assert.ok(
      container.textContent.includes("保存全局默认模型失败"),
      "failed setDefaultModel must show inline error",
    );

    // Unsupported legacy host renders notice and disables 设为默认 buttons
    snap.defaultModelSupportedByNode = { local: false };
    snap.defaultModelByNode = { local: null };
    await renderTab();
    assert.ok(
      container.textContent.includes("暂不支持独立全局默认模型"),
      "unsupported host must show upgrade hint",
    );
    const disabledBtns = container
      .findAll(
        (el) =>
          el.tagName === "BUTTON" && el.textContent.includes("设为默认"),
      );
    assert.ok(disabledBtns.length > 0);
    assert.ok(disabledBtns.every((b) => b.disabled));
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Single-session selectModel non-pollution + effort alignment + setDefaultModel
// ---------------------------------------------------------------------------

test("selectModel does not pollute defaultModelByNode or activeProvider, aligns incompatible effort, and setDefaultModel syncs only un-overridden drafts", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.activeProvider = "deepseek";
  state.modelCatalogByNode.local = [...SAMPLE_CATALOG];
  state.defaultModelByNode = {
    local: { provider: "acp:agy", model: "gemini-4-carbon", effort: "high" },
  };
  state.rolesByNode = {
    local: [makeRole("orchestrator")],
  };

  const liveSession = makeSession("acp-agy-s1", {
    provider: "acp:agy",
    model: "gemini-4-neon",
    effort: "xhigh",
  });
  state.sessions.push(liveSession);
  state.activeSessionId = liveSession.id;

  const modelSelectCalls: Array<Record<string, unknown>> = [];
  const savedDefaults: Array<unknown> = [];
  const api = {
    models: {
      select: async (req: Record<string, unknown>) => {
        modelSelectCalls.push(req);
        return {
          ok: true,
          data: {
            session: {
              id: liveSession.id,
              model: req.model,
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: req.model,
                  options: [{ value: "gemini-4-carbon", name: "Carbon" }],
                },
                {
                  id: "thought_level",
                  category: "thought_level",
                  currentValue: req.reasoningEffort ?? "high",
                  options: [
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                  ],
                },
              ],
            },
          },
        };
      },
    },
    runtime: {
      saveDefaultModel: async (req: {
        defaultModel: HostDefaultModelSelection | null;
      }) => {
        savedDefaults.push(req.defaultModel);
        return {
          ok: true,
          data: {
            schemaVersion: 1,
            defaultModel: req.defaultModel,
            updatedAtMs: 1_700_000_000_000,
          },
        };
      },
    },
    config: {
      update: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // Switching liveSession to carbon while passing neon's incompatible "xhigh" aligns effort to carbon's default "high"
  const ok = await extra.selectModel(
    "local",
    "acp:agy",
    "gemini-4-carbon",
    "xhigh",
    liveSession.id,
  );
  assert.equal(ok, true);
  assert.equal(modelSelectCalls.length, 1);
  assert.equal(modelSelectCalls[0]!.model, "gemini-4-carbon");
  assert.equal(modelSelectCalls[0]!.reasoningEffort, "high");
  assert.equal(liveSession.model, "gemini-4-carbon");
  assert.equal(liveSession.effort, "high");

  // Single-session selectModel must NEVER pollute state.activeProvider or defaultModelByNode
  assert.equal(state.activeProvider, "deepseek");
  assert.deepEqual(state.defaultModelByNode.local, {
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "high",
  });
  assert.deepEqual(resolveDefaultModelSelection(state, "local"), {
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "high",
  });

  // When there is no active session or draft and no explicit sessionId, selectModel returns false
  state.activeSessionId = null;
  state.draftSession = null;
  assert.equal(
    await extra.selectModel("local", "deepseek", "deepseek-chat"),
    false,
  );

  // setDefaultModel updates defaultModelByNode + un-overridden no-preset draft, without mutating liveSession
  state.draftSession = makeSession("draft-1", {
    isDraft: true,
    roleId: "orchestrator",
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "high",
    draftModelOverridden: false,
  });
  const savedOk = await extra.setDefaultModel("local", {
    provider: "deepseek",
    model: "deepseek-chat",
  });
  assert.equal(savedOk, true);
  assert.equal(savedDefaults.length, 1);
  assert.equal(state.draftSession.provider, "deepseek");
  assert.equal(state.draftSession.model, "deepseek-chat");
  assert.equal(liveSession.provider, "acp:agy");
  assert.equal(liveSession.model, "gemini-4-carbon");
});

// ---------------------------------------------------------------------------
// 3. Draft lifecycle: createSession no carry-over, setDraftRole fallback, /model protection, post-create selectModel dedup & error handling
// ---------------------------------------------------------------------------

test("draft lifecycle: setDraftRole resets to defaultModelByNode, /model sets draftModelOverridden, createSession ignores prevDraft override, and sendMessage deduplicates & verifies post-create selectModel", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.modelCatalogByNode.local = [...SAMPLE_CATALOG];
  state.defaultModelByNode = {
    local: { provider: "acp:agy", model: "gemini-4-carbon", effort: "high" },
  };
  state.rolesByNode = {
    local: [
      makeRole("orchestrator"), // no preset -> should fall back to defaultModelByNode
      makeRole("planner", {
        preferredModel: "acp:agy/gemini-4-neon",
        effort: "xhigh",
      }),
    ],
  };

  let createdSessionPayload: Record<string, unknown> = {
    id: "acp-agy-created-1",
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "high",
  };
  let nextSelectModelRes: { ok: boolean; error?: string } = { ok: true };
  const createCalls: Array<Record<string, unknown>> = [];
  const selectCalls: Array<Record<string, unknown>> = [];
  const chatSendCalls: Array<Record<string, unknown>> = [];
  const recordedErrors: string[] = [];

  const api = {
    sessions: {
      create: async (req: Record<string, unknown>) => {
        createCalls.push(req);
        return {
          ok: true,
          data: {
            sessionId: createdSessionPayload.id,
            session: createdSessionPayload,
          },
        };
      },
    },
    models: {
      select: async (req: Record<string, unknown>) => {
        selectCalls.push(req);
        return nextSelectModelRes;
      },
    },
    acp: {
      prompt: async (req: Record<string, unknown>) => {
        chatSendCalls.push(req);
        return { ok: true, data: {} };
      },
      setConfig: async (req: Record<string, unknown>) => {
        selectCalls.push(req);
        return nextSelectModelRes;
      },
    },
    chat: {
      send: async (req: Record<string, unknown>) => {
        chatSendCalls.push(req);
        return { ok: true, data: {} };
      },
    },
    config: {
      update: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: (_res, fallback) => {
      recordedErrors.push(fallback);
    },
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  // A. Create initial draft -> starts with defaultModelByNode (carbon)
  const draft1 = await sessionActions.createSession("local", "/repo/metis");
  assert.equal(draft1.provider, "acp:agy");
  assert.equal(draft1.model, "gemini-4-carbon");

  // B. Switch draft role to planner (preset neon/xhigh) -> switches to neon/xhigh
  sessionActions.setDraftRole(draft1.id, "planner");
  assert.equal(state.draftSession?.model, "gemini-4-neon");
  assert.equal(state.draftSession?.effort, "xhigh");

  // C. Switch draft role back to orchestrator (no preset) -> resets to defaultModelByNode (carbon/high), NOT stale neon
  sessionActions.setDraftRole(draft1.id, "orchestrator");
  assert.equal(state.draftSession?.provider, "acp:agy");
  assert.equal(state.draftSession?.model, "gemini-4-carbon");
  assert.equal(state.draftSession?.effort, "high");

  // D. Draft /model command sets draftModelOverridden = true so hydration syncDraftSessionWithRolePreset won't clobber it
  sessionActions.setDraftRole(draft1.id, "planner");
  await sessionActions.sendMessage(
    state.draftSession!.id,
    "/model gemini-4-carbon medium",
  );
  assert.equal(state.draftSession?.provider, "acp:agy");
  assert.equal(state.draftSession?.model, "gemini-4-carbon");
  assert.equal(state.draftSession?.effort, "medium");
  assert.equal(state.draftSession?.draftModelOverridden, true);
  assert.equal(syncDraftSessionWithRolePreset(state, "local"), false);
  assert.equal(state.draftSession?.model, "gemini-4-carbon");
  assert.equal(state.draftSession?.effort, "medium");

  // E. Creating a fresh draft does NOT inherit prevDraft's manual override:
  //    - While prevDraft is role=planner with manual /model gemini-4-carbon medium,
  //      new draft starts cleanly on planner's preset (gemini-4-neon/xhigh)
  const draft2 = await sessionActions.createSession("local", "/repo/metis");
  assert.equal(draft2.roleId, "planner");
  assert.equal(draft2.provider, "acp:agy");
  assert.equal(draft2.model, "gemini-4-neon");
  assert.equal(draft2.effort, "xhigh");
  assert.equal(draft2.draftModelOverridden, false);

  //    - While prevDraft is role=orchestrator (no preset) with manual /model gemini-4-neon low,
  //      new draft starts cleanly on host global default (gemini-4-carbon/high)
  sessionActions.setDraftRole(draft2.id, "orchestrator");
  await sessionActions.sendMessage(draft2.id, "/model gemini-4-neon low");
  assert.equal(state.draftSession?.model, "gemini-4-neon");
  const draft3 = await sessionActions.createSession("local", "/repo/metis");
  assert.equal(draft3.roleId, "orchestrator");
  assert.equal(draft3.provider, "acp:agy");
  assert.equal(draft3.model, "gemini-4-carbon");
  assert.equal(draft3.effort, "high");
  assert.equal(draft3.draftModelOverridden, false);

  // F. Sending a DSH draft where created.data.session already matches target model skips redundant api.models.select
  state.defaultModelByNode.local = {
    provider: "deepseek",
    model: "deepseek-chat",
  };
  const dshDraft1 = await sessionActions.createSession("local", "/repo/metis");
  assert.equal(dshDraft1.provider, "deepseek");
  assert.equal(dshDraft1.model, "deepseek-chat");
  createdSessionPayload = {
    id: "dsh-created-1",
    provider: "deepseek",
    model: "deepseek-chat",
  };
  selectCalls.length = 0;
  await sessionActions.sendMessage(dshDraft1.id, "Hello DSH");
  assert.equal(
    selectCalls.length,
    0,
    "must skip redundant post-create api.models.select when backend already created session with target model",
  );

  // G. When backend creates session on a different model and post-create api.models.select fails, surface error & keep authoritative createdMeta model
  const dshDraft2 = await sessionActions.createSession("local", "/repo/metis");
  createdSessionPayload = {
    id: "dsh-created-2",
    provider: "openai",
    model: "gpt-4o",
  };
  nextSelectModelRes = { ok: false, error: "model unavailable" };
  selectCalls.length = 0;
  recordedErrors.length = 0;
  state.lastError = null;
  await sessionActions.sendMessage(dshDraft2.id, "Fallback test");
  assert.equal(selectCalls.length, 1);
  assert.ok(
    Boolean(state.lastError) ||
      (state.scopedErrors ?? []).some(
        (e) => e.scope === "action" && e.sessionId === "dsh-created-2",
      ),
    "failed post-create selectModel must record a scoped action error for the created session",
  );
  const createdS2 = state.sessions.find((s) => s.id === "dsh-created-2");
  assert.equal(createdS2?.provider, "openai");
  assert.equal(createdS2?.model, "gpt-4o");
});

// ---------------------------------------------------------------------------
// 4. saveProviderConfig never hijacks active ACP session
// ---------------------------------------------------------------------------

test("saveProviderConfig does not hijack active ACP session or overwrite activeProvider, only backfills blank draft", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.activeProvider = "acp:agy";
  state.modelCatalogByNode.local = [...SAMPLE_CATALOG];
  state.defaultModelByNode = {
    local: { provider: "acp:agy", model: "gemini-4-carbon", effort: "high" },
  };
  const acpSession = makeSession("acp-agy-active", {
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "high",
  });
  state.sessions.push(acpSession);
  state.activeSessionId = acpSession.id;
  state.draftSession = makeSession("draft-blank", {
    isDraft: true,
    provider: undefined,
    model: undefined,
    effort: undefined,
  });

  const modelSelectCalls: unknown[] = [];
  const api = {
    providers: {
      save: async () => ({ ok: true, data: {} }),
    },
    models: {
      select: async (req: unknown) => {
        modelSelectCalls.push(req);
        return { ok: true, data: {} };
      },
    },
  } as unknown as ElectronDesktopApi;

  const providerActions = createElectronProviderActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    hydrateNodeModelsAndSettings: async () => {},
    hydrateAndSync: async () => {},
  });

  const res = await providerActions.saveProviderConfig("local", "deepseek", {
    apiKey: "sk-test-1234",
  });
  assert.equal(res.ok, true);
  assert.equal(
    modelSelectCalls.length,
    0,
    "saveProviderConfig must NEVER call api.models.select on an active session",
  );
  assert.equal(acpSession.provider, "acp:agy");
  assert.equal(acpSession.model, "gemini-4-carbon");
  assert.equal(state.activeProvider, "acp:agy");
  // Blank draft was backfilled from defaultModelByNode (carbon), NOT hijacked to deepseek
  assert.equal(state.draftSession.provider, "acp:agy");
  assert.equal(state.draftSession.model, "gemini-4-carbon");
});

// ---------------------------------------------------------------------------
// 5. ACP catalog backfill preserves probed per-model efforts & stream preserves effort on same model
// ---------------------------------------------------------------------------

test("ACP poller backfill preserves probed per-model efforts while appending newly discovered models, and model/selection preserves effort when model is unchanged", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.externalEnginesByNode = {
    local: [
      {
        id: "agy",
        displayName: "Agy",
        available: true,
        status: "ready",
        models: [],
      },
    ],
  };
  // Carbon was already probed with [low, medium, high] (NO xhigh)
  state.modelCatalogByNode.local = [CARBON_MODEL];
  const acpSession = makeSession("acp-agy-poll", {
    provider: "acp:agy",
    model: "gemini-4-neon",
    effort: "xhigh",
  });
  state.sessions.push(acpSession);

  const api = {
    runtime: {
      sessionEvents: async () => ({
        ok: true,
        data: {
          sessionId: acpSession.id,
          lastSeq: 1,
          hasMore: false,
          truncated: false,
          session: {
            sessionId: acpSession.id,
            engineId: "agy",
            state: "idle",
            model: "gemini-4-neon",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "gemini-4-neon",
                options: [
                  { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                  { value: "gemini-4-flash", name: "Gemini 4 Flash" },
                ],
              },
              {
                id: "thought_level",
                name: "Thought Level",
                category: "thought_level",
                type: "select",
                currentValue: "xhigh",
                options: [
                  { value: "low", name: "Low" },
                  { value: "xhigh", name: "Extra High" },
                ],
              },
            ],
          },
          events: [],
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {},
    onSessionStateUpdated: () => {},
  });
  await poller.pollOnce("local", acpSession.id);
  poller.dispose();

  const agyEntries = (state.modelCatalogByNode.local ?? []).filter(
    (m) => m.provider === "acp:agy",
  );
  const carbon = agyEntries.find((m) => m.id === "gemini-4-carbon");
  const neon = agyEntries.find((m) => m.id === "gemini-4-neon");
  const flash = agyEntries.find((m) => m.id === "gemini-4-flash");
  assert.ok(carbon && neon && flash, "must incrementally merge new models");
  assert.equal(carbon.reasoning.kind, "levels");
  if (carbon.reasoning.kind === "levels") {
    assert.deepEqual(
      carbon.reasoning.levels.map((l) => l.id),
      ["low", "medium", "high"],
      "carbon must retain its probed efforts and never inherit neon's xhigh",
    );
  }
  assert.equal(neon.reasoning.kind, "levels");
  assert.equal(
    flash.reasoning.kind,
    "none",
    "non-active newly discovered model must not inherit active model's efforts",
  );

  // Stream model/selection omitting effort when model did not change preserves existing effort
  const dshSession = makeSession("s-dsh-1", {
    provider: "openai",
    model: "gpt-5",
    effort: "high",
  });
  state.sessions.push(dshSession);
  applySessionEvent(state, "local", dshSession.id, {
    type: "model/selection",
    provider: "openai",
    model: "gpt-5",
  });
  assert.equal(
    dshSession.effort,
    "high",
    "model/selection omitting effort on unchanged model must keep session.effort",
  );
});

// ---------------------------------------------------------------------------
// 6. ModelEffortPicker honest fallback, RunProfileCapsule case-insensitive diff, cycleActiveEffort safety, ConversationPane + FloatingComposer rollback
// ---------------------------------------------------------------------------

test("ModelEffortPicker never masquerades unmatched activeModel, RunProfileCapsule compares effort case-insensitively, and cycleActiveEffort skips unmatched session model", () => {
  // Unmatched activeModel returns null instead of falling back to configured[0] (carbon)
  assert.equal(
    resolveActiveModelEntry(SAMPLE_CATALOG, "acp:agy", "gemini-4-unknown"),
    null,
  );
  // Empty activeModel falls back to configured catalog entry
  assert.equal(
    resolveActiveModelEntry(SAMPLE_CATALOG, "acp:agy", undefined)?.id,
    "gemini-4-carbon",
  );

  // RunProfileCapsule case-insensitive savedEffort comparison
  const role = makeRole("planner", {
    preferredModel: "acp:agy/gemini-4-carbon",
    effort: "High",
  });
  const diff = evaluateProfilePresetDiff({
    role,
    activeEntry: CARBON_MODEL,
    activeEffort: "high",
    models: SAMPLE_CATALOG,
    activeProvider: "acp:agy",
    effortByModel: {},
  });
  assert.equal(diff.isOverridden, false);
  assert.equal(diff.differsFromSavedPreset, false);

  // cycleActiveEffort does NOT hijack a session onto another model when session.model isn't in catalog
  const calls: unknown[] = [];
  const snap: DesktopSnapshot = {
    ...buildInitialLiveSnapshot(),
    hosts: [makeHost()],
    modelCatalogByNode: { local: [NEON_MODEL] },
  };
  const sessionOnCarbon = makeSession("acp-agy-c", {
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "high",
  });
  cycleActiveEffort(snap, sessionOnCarbon, {
    selectModel: async (...args: unknown[]) => {
      calls.push(args);
      return true;
    },
  } as unknown as RendererBridge);
  assert.equal(
    calls.length,
    0,
    "cycleActiveEffort must not fall back to another model when session.model is missing from catalog",
  );
});

test("ConversationPane forwards selectModel Promise and FloatingComposer rolls back UI when selectModel returns false", async () => {
  // Verify ConversationPane does NOT swallow the Promise with `void bridge.selectModel(...)`
  const paneSrc = readFileSync(
    fileURLToPath(
      new URL("../renderer/components/ConversationPane.tsx", import.meta.url),
    ),
    "utf8",
  );
  assert.ok(
    !paneSrc.includes("void bridge.selectModel("),
    "ConversationPane must return bridge.selectModel Promise to FloatingComposer for rollback",
  );

  // Interactive verification: FloatingComposer rolls back optimistic model selection when onSelectModel resolves false
  const dom = installTinyDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  try {
    const session = makeSession("acp-agy-rb", {
      provider: "acp:agy",
      model: "gemini-4-carbon",
      effort: "high",
    });

    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(FloatingComposer, {
            session,
            activeModels: [...SAMPLE_CATALOG],
            configurableProviders: [],
            effortByModel: {},
            activeProvider: "acp:agy",
            onSend: () => ({ ok: true }),
            onStop: () => {},
            onSelectModel: async () => false,
          }),
        ),
      );
    });

    const trigger = container.querySelector('[data-testid="run-profile-trigger"]');
    assert.ok(trigger);
    assert.ok(trigger.textContent.includes("Gemini 4 Carbon"));

    await act(async () => {
      trigger.click();
    });
    const neonOption = dom.doc.body
      .querySelectorAll('[data-testid="run-profile-model-list"] [role="option"]')
      .find((el) => el.textContent.includes("Gemini 4 Neon"));
    assert.ok(neonOption, "expected Gemini 4 Neon option in popover");

    await act(async () => {
      neonOption.click();
      await Promise.resolve();
    });

    assert.ok(
      container
        .querySelector('[data-testid="run-profile-trigger"]')!
        .textContent.includes("Gemini 4 Carbon"),
      "FloatingComposer must roll back to Gemini 4 Carbon when onSelectModel returns false",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

test("ModelSettingsTab SSR output stays clean when defaultModelByNode is populated", () => {
  const snap: DesktopSnapshot = {
    ...buildInitialLiveSnapshot(),
    isLiveMode: false,
    hosts: [makeHost()],
    modelCatalogByNode: { local: [...SAMPLE_CATALOG] },
    defaultModelByNode: {
      local: { provider: "acp:agy", model: "gemini-4-carbon", effort: "high" },
    },
    defaultModelSupportedByNode: { local: true },
  };
  const bridge = {} as unknown as RendererBridge;
  const html = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap } },
      React.createElement(ModelSettingsTab, {
        snapshot: snap,
        nodeId: "local",
        onChangeNodeId: () => {},
      }),
    ),
  );
  assert.ok(html.includes("当前默认"));
  assert.ok(!html.includes("default-model-unset-banner"));
});

// ---------------------------------------------------------------------------
// 7. Rework Regressions: Major #2 (first-turn ACP attachments), Major #3 (effort-only role), Minor #4 (post-create selectModel)
// ---------------------------------------------------------------------------

test("Rework Major #2: blank draft sendMessage with opts.provider or qualified opts.model='acp:agy/...' preserves first-turn ACP media attachments", async () => {
  const sendCalls: Array<Record<string, unknown>> = [];
  const createCalls: Array<Record<string, unknown>> = [];
  const api = {
    sessions: {
      create: async (req: Record<string, unknown>) => {
        createCalls.push(req);
        return {
          ok: true,
          data: {
            sessionId: `acp-agy-img-${createCalls.length}`,
            session: {
              id: `acp-agy-img-${createCalls.length}`,
              provider: "acp:agy",
              model: "gemini-4-carbon",
            },
          },
        };
      },
    },
    chat: {
      send: async (req: Record<string, unknown>) => {
        sendCalls.push(req);
        return { ok: true, data: {} };
      },
    },
    models: {
      select: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const sampleImage = {
    id: "img-1",
    kind: "image" as const,
    label: "screenshot.png",
    fileName: "screenshot.png",
    mediaType: "image/png",
    sizeBytes: 12,
    dataBase64: "iVBORw0KGgo=",
  };

  // Case A: opts.provider = "acp:agy" on blank draft
  const stateA = buildInitialLiveSnapshot();
  stateA.hosts.push(makeHost());
  stateA.modelCatalogByNode.local = [...SAMPLE_CATALOG];
  stateA.draftSession = makeSession("draft-blank-a", {
    isDraft: true,
    provider: undefined,
    model: undefined,
    effort: undefined,
  });
  stateA.activeSessionId = stateA.draftSession.id;

  const actionsA = createElectronSessionActions({
    api,
    state: stateA,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const resA = await actionsA.sendMessage(
    "draft-blank-a",
    "Analyze screenshot",
    {
      provider: "acp:agy",
      model: "gemini-4-carbon",
      attachments: [sampleImage],
    },
  );
  assert.equal(resA.ok, true);
  assert.equal(sendCalls.length, 1);
  assert.ok(
    Array.isArray(sendCalls[0]!.attachments) &&
      (sendCalls[0]!.attachments as unknown[]).length === 1,
    "first-turn ACP send with opts.provider must preserve mediaAttachments",
  );

  // Case B: opts.model = "acp:agy/gemini-4-carbon" (no opts.provider) on blank draft
  const stateB = buildInitialLiveSnapshot();
  stateB.hosts.push(makeHost());
  stateB.modelCatalogByNode.local = [...SAMPLE_CATALOG];
  stateB.draftSession = makeSession("draft-blank-b", {
    isDraft: true,
    provider: undefined,
    model: undefined,
    effort: undefined,
  });
  stateB.activeSessionId = stateB.draftSession.id;

  const actionsB = createElectronSessionActions({
    api,
    state: stateB,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const resB = await actionsB.sendMessage(
    "draft-blank-b",
    "Analyze qualified model screenshot",
    {
      model: "acp:agy/gemini-4-carbon",
      attachments: [sampleImage],
    },
  );
  assert.equal(resB.ok, true);
  assert.equal(sendCalls.length, 2);
  assert.ok(
    Array.isArray(sendCalls[1]!.attachments) &&
      (sendCalls[1]!.attachments as unknown[]).length === 1,
    "first-turn ACP send with qualified opts.model='acp:agy/...' must preserve mediaAttachments",
  );
});

test("Rework Major #3: effort-only role resets to host default on setDraftRole, follows setDefaultModel, and sets draftModelOverridden on selectModel and /model", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.modelCatalogByNode.local = [...SAMPLE_CATALOG];
  state.defaultModelByNode = {
    local: { provider: "acp:agy", model: "gemini-4-carbon", effort: "high" },
  };
  state.rolesByNode = {
    local: [
      makeRole("planner", {
        preferredModel: "acp:agy/gemini-4-neon",
        effort: "xhigh",
      }),
      makeRole("effort_only", {
        effort: "low",
      }),
    ],
  };

  const api = {
    runtime: {
      saveDefaultModel: async (req: {
        defaultModel: HostDefaultModelSelection | null;
      }) => ({
        ok: true,
        data: {
          schemaVersion: 1,
          defaultModel: req.defaultModel,
          updatedAtMs: 1_700_000_000_000,
        },
      }),
    },
    config: {
      update: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });
  const extraActions = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // 1. Start on planner (neon/xhigh), then switch to effort_only -> must reset model to host default carbon with effort=low
  const draft = await sessionActions.createSession("local", "/repo/metis", undefined, {
    roleId: "planner",
  });
  assert.equal(draft.model, "gemini-4-neon");
  sessionActions.setDraftRole(draft.id, "effort_only");
  assert.equal(state.draftSession?.provider, "acp:agy");
  assert.equal(state.draftSession?.model, "gemini-4-carbon");
  assert.equal(state.draftSession?.effort, "low");
  assert.equal(state.draftSession?.draftModelOverridden, false);

  // 2. Updating global default model to neon refreshes un-overridden effort_only draft to neon + effort=low
  await extraActions.setDefaultModel("local", {
    provider: "acp:agy",
    model: "gemini-4-neon",
    effort: "xhigh",
  });
  assert.equal(state.draftSession?.model, "gemini-4-neon");
  assert.equal(state.draftSession?.effort, "low");

  // 3. Manually switching effort_only draft via selectModel to carbon sets draftModelOverridden=true
  await extraActions.selectModel(
    "local",
    "acp:agy",
    "gemini-4-carbon",
    "low",
    draft.id,
  );
  assert.equal(state.draftSession?.draftModelOverridden, true);
  assert.equal(syncDraftSessionWithRolePreset(state, "local"), false);
  assert.equal(state.draftSession?.model, "gemini-4-carbon");

  // 4. Reset role (clears override -> neon/low), then run draft /model gemini-4-carbon -> must also set draftModelOverridden=true
  sessionActions.setDraftRole(draft.id, "effort_only");
  assert.equal(state.draftSession?.model, "gemini-4-neon");
  assert.equal(state.draftSession?.draftModelOverridden, false);
  await sessionActions.sendMessage(draft.id, "/model gemini-4-carbon low");
  assert.equal(state.draftSession?.model, "gemini-4-carbon");
  assert.equal(state.draftSession?.draftModelOverridden, true);
  assert.equal(syncDraftSessionWithRolePreset(state, "local"), false);
  assert.equal(state.draftSession?.model, "gemini-4-carbon");
});

test("Rework Minor #4: post-create api.models.select treats undefined response as failure and adopts server-authoritative downgraded effort on success", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.modelCatalogByNode.local = [...SAMPLE_CATALOG];
  state.defaultModelByNode = {
    local: { provider: "acp:agy", model: "gemini-4-carbon", effort: "high" },
  };

  let createCounter = 0;
  let selectBehavior: "undefined" | "downgrade" = "undefined";
  const api = {
    sessions: {
      create: async () => {
        const id = `acp-agy-pc-${++createCounter}`;
        return {
          ok: true,
          data: {
            sessionId: id,
            session: {
              id,
              provider: "acp:agy",
              model: "gemini-4-neon",
              effort: "xhigh",
            },
          },
        };
      },
    },
    models: {
      select: async () => {
        if (selectBehavior === "undefined") {
          return undefined as unknown as { ok: true; data: Record<string, unknown> };
        }
        return {
          ok: true,
          data: {
            session: {
              id: `acp-agy-pc-${createCounter}`,
              provider: "acp:agy",
              model: "gemini-4-carbon",
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: "gemini-4-carbon",
                },
                {
                  id: "thought_level",
                  category: "thought_level",
                  currentValue: "high",
                },
              ],
            },
          },
        };
      },
    },
    chat: {
      send: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  // Case A: select returns undefined -> treated as failure, records error, keeps authoritative createdMeta (neon/xhigh)
  state.draftSession = makeSession("draft-pc-1", {
    isDraft: true,
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "xhigh",
  });
  state.activeSessionId = "draft-pc-1";
  state.lastError = null;
  await actions.sendMessage("draft-pc-1", "Hello");
  assert.ok(state.lastError, "undefined selectModel response must record an action error");
  const s1 = state.sessions.find((s) => s.id === "acp-agy-pc-1");
  assert.equal(s1?.model, "gemini-4-neon");
  assert.equal(s1?.effort, "xhigh");

  // Case B: select succeeds and server downgrades xhigh -> high -> realSession adopts server-authoritative 'high'
  selectBehavior = "downgrade";
  state.draftSession = makeSession("draft-pc-2", {
    isDraft: true,
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "xhigh",
  });
  state.activeSessionId = "draft-pc-2";
  state.lastError = null;
  await actions.sendMessage("draft-pc-2", "Hello 2");
  const s2 = state.sessions.find((s) => s.id === "acp-agy-pc-2");
  assert.equal(s2?.model, "gemini-4-carbon");
  assert.equal(s2?.effort, "high");
});
