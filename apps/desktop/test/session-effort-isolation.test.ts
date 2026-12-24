import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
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

const {
  EffortPicker,
  ModelPicker,
  resolveEffort,
  resolveSessionEffort,
} = await import("../renderer/components/ModelEffortPicker.tsx");
const { FloatingComposer } = await import(
  "../renderer/components/FloatingComposer.tsx"
);
const { KeyboardProvider } = await import(
  "../renderer/keyboard/context.tsx"
);
const { cycleActiveEffort } = await import(
  "../renderer/useDesktopCommands.ts"
);
const { createElectronExtraActions } = await import(
  "../renderer/bridge/electron-actions.ts"
);
const { createElectronSessionActions } = await import(
  "../renderer/bridge/electron-session-actions.ts"
);
const { buildInitialLiveSnapshot, mergeNodeSessions } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");

const LEVELS_MODEL: ModelCatalogEntry = {
  id: "gpt-5",
  provider: "openai",
  providerName: "OpenAI",
  displayName: "GPT-5",
  configured: true,
  supportsTools: true,
  supportsVision: true,
  reasoning: {
    kind: "levels",
    defaultLevel: "medium",
    levels: [
      { id: "low", label: "low" },
      { id: "medium", label: "medium" },
      { id: "high", label: "high" },
    ],
  },
};

const TOGGLE_MODEL: ModelCatalogEntry = {
  id: "gemini-2.5-pro",
  provider: "google",
  providerName: "Google",
  displayName: "Gemini 2.5 Pro",
  configured: true,
  supportsTools: true,
  supportsVision: true,
  reasoning: {
    kind: "toggle",
    defaultEnabled: true,
    label: "thinking",
  },
};

const PLAIN_MODEL: ModelCatalogEntry = {
  id: "gpt-4o",
  provider: "openai",
  providerName: "OpenAI",
  displayName: "GPT-4o",
  configured: true,
  supportsTools: true,
  supportsVision: true,
  reasoning: { kind: "none" },
};

const CATALOG: readonly ModelCatalogEntry[] = [
  LEVELS_MODEL,
  TOGGLE_MODEL,
  PLAIN_MODEL,
];

function makeHost(): HostNode {
  return {
    id: "local",
    name: "本机",
    isLocal: true,
    url: "http://127.0.0.1:4781",
    status: "online",
    lifecycle: "active",
    projects: ["metis"],
    workspaceEntries: [
      { id: "ws-1", project: "metis", cwd: "/work/metis", branch: "main" },
    ],
    sessionCount: 2,
    runningCount: 0,
    approvalCount: 0,
  };
}

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    workspaceId: "ws-1",
    cwd: "/work/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    provider: "openai",
    model: "gpt-5",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    },
    ...overrides,
  };
}

test("EffortPicker and resolveSessionEffort isolate existing sessions from global effortByModel", () => {
  // 1. Session with explicit effort ignores global effortByModel
  assert.equal(resolveSessionEffort(LEVELS_MODEL, "high"), "high");
  // 2. Session with effort: undefined falls back to model's own default, NOT effortByModel
  assert.equal(resolveSessionEffort(LEVELS_MODEL, undefined), "medium");
  assert.equal(resolveSessionEffort(TOGGLE_MODEL, undefined), "on");
  assert.equal(resolveSessionEffort(TOGGLE_MODEL, "off"), "off");
  assert.equal(resolveSessionEffort(PLAIN_MODEL, "high"), undefined);

  // 3. resolveEffort (for new drafts & switching to another model) still reads effortByModel
  const globalMap = {
    "openai/gpt-5": "low",
    "google/gemini-2.5-pro": "off",
    "openai/gpt-4o": "high",
  };
  assert.equal(resolveEffort(LEVELS_MODEL, globalMap), "low");
  assert.equal(resolveEffort(TOGGLE_MODEL, globalMap), "off");
  assert.equal(resolveEffort(PLAIN_MODEL, globalMap), undefined);

  // 4. Rendered EffortPicker reflects strictly activeEffort (or model default)
  const htmlExplicit = renderToStaticMarkup(
    React.createElement(EffortPicker, {
      models: CATALOG,
      activeProvider: "openai",
      activeModel: "gpt-5",
      activeEffort: "high",
      onSelectModel: () => {},
    }),
  );
  assert.match(htmlExplicit, /effort-chip-label">high</);

  const htmlDefault = renderToStaticMarkup(
    React.createElement(EffortPicker, {
      models: CATALOG,
      activeProvider: "openai",
      activeModel: "gpt-5",
      activeEffort: undefined,
      onSelectModel: () => {},
    }),
  );
  assert.match(htmlDefault, /effort-chip-label">medium</);
});

test("cycleActiveEffort cycles strictly from session.effort instead of snapshot.effortByModel", () => {
  const calls: Array<{
    hostId: string;
    provider: string;
    model: string;
    effort?: string;
    sessionId?: string;
  }> = [];
  const bridge = {
    selectModel: async (
      hostId: string,
      provider: string,
      model: string,
      effort?: string,
      sessionId?: string,
    ) => {
      calls.push({ hostId, provider, model, effort, sessionId });
      return true;
    },
  } as unknown as RendererBridge;

  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost()];
  snap.modelCatalogByNode["local"] = [...CATALOG];
  // Session A previously chose "low" and updated global effortByModel
  snap.effortByModel = {
    "openai/gpt-5": "low",
    "google/gemini-2.5-pro": "off",
  };

  // Session B explicitly has effort: "high" -> next after "high" wraps to "low" (NOT "medium" from effortByModel="low")
  const sessionBExplicit = makeSession("s-b", {
    provider: "openai",
    model: "gpt-5",
    effort: "high",
  });
  cycleActiveEffort(snap, sessionBExplicit, bridge);
  assert.deepEqual(calls.at(-1), {
    hostId: "local",
    provider: "openai",
    model: "gpt-5",
    effort: "low",
    sessionId: "s-b",
  });

  // Session C has effort: undefined -> starts from model default ("medium") -> next is "high" (NOT "medium" from effortByModel="low")
  const sessionCDefault = makeSession("s-c", {
    provider: "openai",
    model: "gpt-5",
    effort: undefined,
  });
  cycleActiveEffort(snap, sessionCDefault, bridge);
  assert.deepEqual(calls.at(-1), {
    hostId: "local",
    provider: "openai",
    model: "gpt-5",
    effort: "high",
    sessionId: "s-c",
  });

  // Toggle model with effort: undefined -> starts from defaultEnabled (true = "on") -> toggles to "off" (NOT "on" from effortByModel="off")
  const sessionDToggle = makeSession("s-d", {
    provider: "google",
    model: "gemini-2.5-pro",
    effort: undefined,
  });
  cycleActiveEffort(snap, sessionDToggle, bridge);
  assert.deepEqual(calls.at(-1), {
    hostId: "local",
    provider: "google",
    model: "gemini-2.5-pro",
    effort: "off",
    sessionId: "s-d",
  });
});

test("changing effort in Session A does not affect Session B, switching to non-reasoning model clears effort, and new drafts still initialize from effortByModel", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()];
  state.modelCatalogByNode["local"] = [...CATALOG];
  state.activeProvider = "openai";
  state.sessions = [
    makeSession("s-a", { provider: "openai", model: "gpt-5", effort: "high" }),
    makeSession("s-b", { provider: "openai", model: "gpt-5", effort: "high" }),
    makeSession("s-c", {
      provider: "openai",
      model: "gpt-5",
      effort: undefined,
    }),
  ];
  state.activeSessionId = "s-a";

  const configUpdates: Array<Record<string, unknown>> = [];
  const selectCalls: Array<Record<string, unknown>> = [];
  const api = {
    models: {
      select: async (req: Record<string, unknown>) => {
        selectCalls.push(req);
        return { ok: true, data: {} };
      },
    },
    config: {
      update: async (patch: Record<string, unknown>) => {
        configUpdates.push(patch);
        return { ok: true, data: {} };
      },
    },
  };

  const extra = createElectronExtraActions({
    api: api as never,
    state,
    emit: () => {},
    recordError: () => {},
    refreshLiveState: async () => {},
  });

  // 1. Change Session A effort from "high" -> "low"
  const ok1 = await extra.selectModel("local", "openai", "gpt-5", "low", "s-a");
  assert.equal(ok1, true);
  assert.equal(state.sessions[0]?.effort, "low");
  assert.equal(state.sessions[1]?.effort, "high");
  assert.equal(state.sessions[2]?.effort, undefined);
  assert.equal(state.effortByModel["openai/gpt-5"], "low");
  assert.equal(configUpdates.length, 1);

  // 2. New draft still initializes from effortByModel["openai/gpt-5"] === "low"
  const sessionActions = createElectronSessionActions({
    api: api as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });
  const draft = await sessionActions.createSession("local", "metis");
  assert.ok(draft);
  assert.equal(draft.provider, "openai");
  assert.equal(draft.model, "gpt-5");
  assert.equal(draft.effort, "low");

  // 3. Switching Session A to non-reasoning model clears stale effort on Session A only
  const ok2 = await extra.selectModel(
    "local",
    "openai",
    "gpt-4o",
    undefined,
    "s-a",
  );
  assert.equal(ok2, true);
  assert.equal(state.sessions[0]?.model, "gpt-4o");
  assert.equal(state.sessions[0]?.effort, undefined);
  assert.equal(state.sessions[1]?.effort, "high");
  assert.equal(state.sessions[2]?.effort, undefined);

  // 4. Mock bridge also isolates Session A from Session B and clears effort on non-reasoning switch
  const mock = createMockBridge("normal");
  const snap0 = await mock.getSnapshot();
  const s1 = snap0.sessions.find((s) => !s.archived && s.provider && s.model);
  assert.ok(s1);
  const s2 = await mock.createSession(s1.hostId, s1.project);
  assert.ok(s2);
  await mock.selectModel(s1.hostId, "openai", "gpt-5", "high", s1.id);
  await mock.selectModel(s2.hostId, "openai", "gpt-5", "low", s2.id);
  const snapAfterMock = await mock.getSnapshot();
  assert.equal(
    snapAfterMock.sessions.find((s) => s.id === s1.id)?.effort,
    "high",
  );
  assert.equal(snapAfterMock.draftSession?.effort, "low");
  await mock.selectModel(s1.hostId, "openai", "gpt-4o", undefined, s1.id);
  const snapAfterPlain = await mock.getSnapshot();
  assert.equal(
    snapAfterPlain.sessions.find((s) => s.id === s1.id)?.effort,
    undefined,
  );
});

test("mergeNodeSessions clears stale effort on model switch or non-reasoning model while preserving partial hydration", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()];
  state.modelCatalogByNode["local"] = [...CATALOG];

  const existing: SessionItem[] = [
    makeSession("s-switch", {
      provider: "openai",
      model: "gpt-5",
      effort: "high",
    }),
    makeSession("s-partial", {
      provider: "openai",
      model: "gpt-5",
      effort: "high",
    }),
    makeSession("s-plain", {
      provider: "openai",
      model: "gpt-4o",
      effort: "high", // stale effort on non-reasoning model
    }),
  ];

  const incoming: SessionItem[] = [
    // Model switched to non-reasoning gpt-4o without effort -> must clear stale "high"
    makeSession("s-switch", {
      provider: "openai",
      model: "gpt-4o",
      effort: undefined,
    }),
    // Partial summary omitting model & effort -> must preserve prev.effort ("high")
    makeSession("s-partial", {
      provider: undefined,
      model: undefined,
      effort: undefined,
    }),
    // Same model (gpt-4o) known in catalog to have reasoning.kind === "none" -> clears stale effort
    makeSession("s-plain", {
      provider: "openai",
      model: "gpt-4o",
      effort: undefined,
    }),
  ];

  const merged = mergeNodeSessions(existing, "local", incoming, state);
  const byId = new Map(merged.map((s) => [s.id, s]));
  assert.equal(byId.get("s-switch")?.model, "gpt-4o");
  assert.equal(byId.get("s-switch")?.effort, undefined);
  assert.equal(byId.get("s-partial")?.model, "gpt-5");
  assert.equal(byId.get("s-partial")?.effort, "high");
  assert.equal(byId.get("s-plain")?.model, "gpt-4o");
  assert.equal(byId.get("s-plain")?.effort, undefined);
});

test("FloatingComposer disables spellcheck, removes effortByModel from EffortPicker, and syncs cleared effort", () => {
  const session = makeSession("s-fc", {
    provider: "openai",
    model: "gpt-5",
    effort: "high",
  });
  const html = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(FloatingComposer, {
        session,
        activeModels: CATALOG,
        effortByModel: { "openai/gpt-5": "low" },
        onSend: () => {},
        onStop: () => {},
      }),
    ),
  );

  // Composer editor surface has explicit spellcheck="false"
  assert.match(
    html,
    /class="[^"]*composer-textarea[^"]*"[^>]*spellcheck="false"/,
  );
  // RunProfileCapsule displays session's own "high", NOT effortByModel's "low"
  assert.match(html, /data-testid="run-profile-effort-label"[^>]*>high</);

  // Renderer index.html disables spellcheck on <body>
  const indexHtml = readFileSync(
    new URL("../renderer/index.html", import.meta.url),
    "utf8",
  );
  assert.match(indexHtml, /<body\s+spellcheck="false">/);

  // ModelPicker keeps effortByModel only for switching to a DIFFERENT model
  const modelPickerHtml = renderToStaticMarkup(
    React.createElement(ModelPicker, {
      models: CATALOG,
      providers: [],
      activeProvider: "openai",
      activeModel: "gpt-5",
      effortByModel: { "openai/gpt-5": "low" },
      activeEffort: "high",
      onSelectModel: () => {},
    }),
  );
  assert.match(modelPickerHtml, /GPT-5/);
});

test("ModelPicker uses effortByModel only when switching to a different model and FloatingComposer clears stale effort on prop update", async () => {
  class TinyEvent {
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
      this.listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    }
    dispatchEvent(event: TinyEvent): boolean {
      event.target = this;
      let cur: TinyNode | null = this;
      while (cur && !event.cancelBubble) {
        event.currentTarget = cur;
        for (const fn of [...(cur.listeners.get(event.type) ?? [])]) {
          fn.call(cur, event);
        }
        cur = event.bubbles ? cur.parentNode : null;
      }
      return !event.defaultPrevented;
    }
  }
  class TinyEl extends TinyNode {
    readonly tagName: string;
    readonly namespaceURI: string;
    readonly style: Record<string, string> = {};
    readonly dataset: Record<string, string> = {};
    value = "";
    scrollHeight = 44;
    private attrs = new Map<string, string>();
    constructor(tag: string, doc: TinyDoc, ns = "http://www.w3.org/1999/xhtml") {
      super(1, tag.toUpperCase(), doc);
      this.tagName = ns === "http://www.w3.org/1999/xhtml" ? tag.toUpperCase() : tag;
      this.namespaceURI = ns;
    }
    get className() {
      return this.attrs.get("class") ?? "";
    }
    set className(v: string) {
      this.attrs.set("class", String(v));
    }
    focus() {}
    setAttribute(k: string, v: string) {
      this.attrs.set(k.toLowerCase(), String(v));
    }
    setAttributeNS(_ns: string | null, k: string, v: string) {
      this.setAttribute(k, v);
    }
    removeAttribute(k: string) {
      this.attrs.delete(k.toLowerCase());
    }
    getAttribute(k: string) {
      return this.attrs.get(k.toLowerCase()) ?? null;
    }
    findAll(pred: (el: TinyEl) => boolean, acc: TinyEl[] = []): TinyEl[] {
      for (const c of this.childNodes) {
        if (c instanceof TinyEl) {
          if (pred(c)) acc.push(c);
          c.findAll(pred, acc);
        }
      }
      return acc;
    }
    findFirst(pred: (el: TinyEl) => boolean): TinyEl | null {
      return this.findAll(pred)[0] ?? null;
    }
  }
  class TinyDoc extends TinyNode {
    readonly defaultView: Record<string, unknown>;
    readonly body: TinyEl;
    readonly documentElement: TinyEl;
    constructor(win: Record<string, unknown>) {
      super(9, "#document", null);
      this.defaultView = win;
      this.documentElement = new TinyEl("html", this);
      this.body = new TinyEl("body", this);
      this.appendChild(this.documentElement);
      this.documentElement.appendChild(this.body);
    }
    createElement(tag: string) {
      return new TinyEl(tag, this);
    }
    createElementNS(ns: string, tag: string) {
      return new TinyEl(tag, this, ns);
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
    querySelector() {
      return null;
    }
  }

  const win: Record<string, unknown> = {
    location: { search: "" },
    navigator: { platform: "Linux", userAgent: "NodeTest" },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    HTMLIFrameElement: class {},
  };
  const doc = new TinyDoc(win);
  win.document = doc;

  const keys = [
    "window",
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "Event",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }
  const setGlobal = (k: string, value: unknown) => {
    Object.defineProperty(globalThis, k, {
      configurable: true,
      writable: true,
      value,
    });
  };
  setGlobal("window", win);
  setGlobal("document", doc);
  setGlobal("navigator", win.navigator);
  setGlobal("Node", TinyNode);
  setGlobal("Element", TinyEl);
  setGlobal("HTMLElement", TinyEl);
  setGlobal("Event", TinyEvent);
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  try {
    // 1. ModelPicker: clicking the SAME model does NOT pull effort from effortByModel;
    //    clicking a DIFFERENT model DOES initialize effort from effortByModel.
    const selected: Array<{ p: string; m: string; eff?: string }> = [];
    await act(async () => {
      root.render(
        React.createElement(ModelPicker, {
          models: CATALOG,
          providers: [],
          activeProvider: "openai",
          activeModel: "gpt-5",
          activeEffort: "high",
          effortByModel: {
            "openai/gpt-5": "low",
            "google/gemini-2.5-pro": "off",
          },
          open: true,
          onSelectModel: (p, m, eff) => selected.push({ p, m, eff }),
        }),
      );
    });

    const options = container.findAll(
      (el) => el.tagName === "BUTTON" && el.getAttribute("role") === "option",
    );
    const sameBtn = options.find((el) => el.textContent.includes("GPT-5"));
    const diffBtn = options.find((el) => el.textContent.includes("Gemini 2.5 Pro"));
    const plainBtn = options.find((el) => el.textContent.includes("GPT-4o"));
    assert.ok(sameBtn && diffBtn && plainBtn);

    await act(async () => {
      sameBtn.dispatchEvent(new TinyEvent("click", { bubbles: true }));
    });
    assert.equal(selected.length, 0, "clicking already-active model must not overwrite effort from effortByModel");

    await act(async () => {
      diffBtn.dispatchEvent(new TinyEvent("click", { bubbles: true }));
    });
    assert.deepEqual(selected.at(-1), {
      p: "google",
      m: "gemini-2.5-pro",
      eff: "off",
    });

    await act(async () => {
      plainBtn.dispatchEvent(new TinyEvent("click", { bubbles: true }));
    });
    assert.deepEqual(selected.at(-1), {
      p: "openai",
      m: "gpt-4o",
      eff: undefined,
    });

    // 2. FloatingComposer: when session.effort clears to undefined on same session id,
    //    local effort state clears (does NOT stay stuck on stale "high")
    const sHigh = makeSession("s-sync", {
      provider: "openai",
      model: "gpt-5",
      effort: "high",
    });
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(FloatingComposer, {
            session: sHigh,
            activeModels: CATALOG,
            effortByModel: { "openai/gpt-5": "low" },
            onSend: () => {},
            onStop: () => {},
          }),
        ),
      );
    });
    const effBefore = container.findFirst(
      (el) => el.getAttribute("data-testid") === "run-profile-effort-label",
    );
    assert.equal(effBefore?.textContent.trim(), "high");

    // Same session transitions to effort: undefined -> RunProfileCapsule must fall back to model default ("medium"), NOT stay stuck at "high"
    const sCleared = makeSession("s-sync", {
      provider: "openai",
      model: "gpt-5",
      effort: undefined,
    });
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(FloatingComposer, {
            session: sCleared,
            activeModels: CATALOG,
            effortByModel: { "openai/gpt-5": "low" },
            onSend: () => {},
            onStop: () => {},
          }),
        ),
      );
    });
    const effAfterClear = container.findFirst(
      (el) => el.getAttribute("data-testid") === "run-profile-effort-label",
    );
    assert.equal(effAfterClear?.textContent.trim(), "medium");

    // Switching same session to non-reasoning model hides effort segment cleanly
    const sPlain = makeSession("s-sync", {
      provider: "openai",
      model: "gpt-4o",
      effort: undefined,
    });
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(FloatingComposer, {
            session: sPlain,
            activeModels: CATALOG,
            effortByModel: { "openai/gpt-5": "low" },
            onSend: () => {},
            onStop: () => {},
          }),
        ),
      );
    });
    const effOnPlain = container.findFirst(
      (el) => el.getAttribute("data-testid") === "run-profile-effort-label",
    );
    assert.equal(effOnPlain, null);
  } finally {
    act(() => {
      root.unmount();
    });
    for (const k of keys) {
      const prev = saved.get(k);
      if (prev) Object.defineProperty(globalThis, k, prev);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});

test("/model slash command clears stale effort when switching to another model without explicit reasoningEffort", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()];
  state.sessions = [
    makeSession("s-slash", {
      provider: "openai",
      model: "gpt-5",
      effort: "high",
    }),
  ];
  const actions = createElectronSessionActions({
    api: {
      commands: {
        execute: async () => ({
          ok: true,
          data: {
            outcome: "executed",
            commandName: "model",
            message: "已切换模型为 openai/gpt-4o",
            statePatch: {
              provider: "openai",
              model: "gpt-4o",
            },
          },
        }),
      },
    } as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const res = await actions.sendMessage("s-slash", "/model openai/gpt-4o");
  assert.deepEqual(res, { ok: true });
  assert.equal(state.sessions[0]?.model, "gpt-4o");
  assert.equal(state.sessions[0]?.effort, undefined);
});
