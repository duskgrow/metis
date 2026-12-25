import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  HostSessionEventsResponse,
  HostSessionSummary,
} from "@metis/protocol/runtime";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  ChiefMessageDto,
  ChiefNodeState,
  DesktopSnapshot,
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
      specifier.startsWith("@xterm/") &&
      context.parentURL?.includes("/renderer/")
    ) {
      return {
        url: "data:text/javascript,export class Terminal {}; export class FitAddon {}; export class SearchAddon {}; export class Unicode11Addon {}; export class WebLinksAddon {}; export class WebglAddon {};",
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

// Minimal DOM harness (restores globals cleanly on teardown)
class ChiefMiniEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  defaultPrevented = false;
  cancelBubble = false;
  target: ChiefMiniTarget | null = null;
  currentTarget: ChiefMiniTarget | null = null;
  key = "";
  code = "";
  keyCode = 0;
  ctrlKey = false;
  metaKey = false;
  shiftKey = false;
  altKey = false;
  isComposing = false;
  repeat = false;

  constructor(
    type: string,
    init: {
      bubbles?: boolean;
      cancelable?: boolean;
      key?: string;
      code?: string;
      keyCode?: number;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      isComposing?: boolean;
      repeat?: boolean;
    } = {},
  ) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = init.cancelable ?? true;
    this.key = init.key ?? "";
    this.code = init.code ?? "";
    this.keyCode = init.keyCode ?? 0;
    this.ctrlKey = Boolean(init.ctrlKey);
    this.metaKey = Boolean(init.metaKey);
    this.shiftKey = Boolean(init.shiftKey);
    this.altKey = Boolean(init.altKey);
    this.isComposing = Boolean(init.isComposing);
    this.repeat = Boolean(init.repeat);
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {
    this.cancelBubble = true;
  }
  stopImmediatePropagation() {
    this.cancelBubble = true;
  }
}

class ChiefMiniTarget {
  private readonly listeners = new Map<
    string,
    Array<{ fn: (e: ChiefMiniEvent) => void; capture: boolean }>
  >();
  addEventListener(
    type: string,
    fn: ((e: ChiefMiniEvent) => void) | null,
    options?: boolean | { capture?: boolean },
  ) {
    if (!fn) return;
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((r) => r.fn === fn && r.capture === capture)) {
      list.push({ fn, capture });
      this.listeners.set(type, list);
    }
  }
  removeEventListener(
    type: string,
    fn: ((e: ChiefMiniEvent) => void) | null,
    options?: boolean | { capture?: boolean },
  ) {
    if (!fn) return;
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((r) => !(r.fn === fn && r.capture === capture)),
    );
  }
  protected fire(event: ChiefMiniEvent, capture: boolean) {
    for (const rec of [...(this.listeners.get(event.type) ?? [])]) {
      if (rec.capture !== capture) continue;
      event.currentTarget = this;
      rec.fn.call(this, event);
    }
  }
  protected getParent(): ChiefMiniTarget | null {
    return null;
  }
  dispatchEvent(event: ChiefMiniEvent): boolean {
    event.target = this;
    const path: ChiefMiniTarget[] = [];
    let cur: ChiefMiniTarget | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.getParent();
    }
    for (let i = path.length - 1; i >= 0; i -= 1) {
      if (event.cancelBubble) break;
      path[i]!.fire(event, true);
    }
    if (!event.cancelBubble) this.fire(event, false);
    if (event.bubbles) {
      for (let i = 1; i < path.length; i += 1) {
        if (event.cancelBubble) break;
        path[i]!.fire(event, false);
      }
    }
    event.currentTarget = null;
    return !event.defaultPrevented;
  }
}

class ChiefMiniNode extends ChiefMiniTarget {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: ChiefMiniDoc | null;
  parentNode: ChiefMiniNode | null = null;
  readonly childNodes: ChiefMiniNode[] = [];
  private _val: string | null = null;
  constructor(nodeType: number, nodeName: string, doc: ChiefMiniDoc | null) {
    super();
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = doc;
  }
  protected override getParent(): ChiefMiniTarget | null {
    return this.parentNode ?? this.ownerDocument;
  }
  get parentElement(): ChiefMiniEl | null {
    return this.parentNode instanceof ChiefMiniEl ? this.parentNode : null;
  }
  get firstChild(): ChiefMiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): ChiefMiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): ChiefMiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): ChiefMiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get nodeValue(): string | null {
    return this._val;
  }
  set nodeValue(v: string | null) {
    this._val = v;
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._val ?? "";
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._val = v;
      return;
    }
    this.childNodes.length = 0;
    if (v && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(v));
    }
  }
  get isConnected(): boolean {
    let cur: ChiefMiniNode | null = this;
    while (cur) {
      if (this.ownerDocument && cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  contains(other: ChiefMiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild<T extends ChiefMiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends ChiefMiniNode>(child: T, ref: ChiefMiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends ChiefMiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
}

function parseSimpleSelector(sel: string): (el: ChiefMiniEl) => boolean {
  const s = sel.trim();
  if (!s) return () => false;
  let rest = s;
  let tag: string | null = null;
  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rest);
  if (tagMatch) {
    tag = tagMatch[1]!.toUpperCase();
    rest = rest.slice(tagMatch[0].length);
  }
  const classes: string[] = [];
  const attrs: Array<{ name: string; op: string; val: string }> = [];
  const re =
    /\.([a-zA-Z0-9_-]+)|#([a-zA-Z0-9_-]+)|\[([^\]=~^$*]+)(?:([~^$*]?=)["']?([^"'\]]*)["']?)?\]/g;
  let id: string | null = null;
  for (const m of rest.matchAll(re)) {
    if (m[1]) classes.push(m[1]);
    else if (m[2]) id = m[2];
    else if (m[3]) attrs.push({ name: m[3], op: m[4] ?? "", val: m[5] ?? "" });
  }
  return (el) => {
    if (tag && el.tagName !== tag) return false;
    if (id && el.getAttribute("id") !== id) return false;
    for (const c of classes) if (!el.classList.contains(c)) return false;
    for (const a of attrs) {
      const got = el.getAttribute(a.name);
      if (got === null) return false;
      if (a.op === "=" && got !== a.val) return false;
      if (a.op === "^=" && !got.startsWith(a.val)) return false;
      if (a.op === "$=" && !got.endsWith(a.val)) return false;
      if (a.op === "*=" && !got.includes(a.val)) return false;
    }
    return true;
  };
}

function splitSelectorTokens(part: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let bracket = 0;
  let quote: string | null = null;
  for (const ch of part.trim()) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "[") {
      bracket += 1;
      cur += ch;
    } else if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
      cur += ch;
    } else if (/\s/.test(ch) && bracket === 0) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function matchesSelector(el: ChiefMiniEl, selector: string): boolean {
  return selector.split(",").some((part) => {
    const tokens = splitSelectorTokens(part);
    if (tokens.length === 0) return false;
    if (!parseSimpleSelector(tokens[tokens.length - 1]!)(el)) return false;
    let cur = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      const pred = parseSimpleSelector(tokens[i]!);
      while (cur && !pred(cur)) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  });
}

class ChiefMiniEl extends ChiefMiniNode {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  value = "";
  checked = false;
  disabled = false;
  tabIndex = 0;
  scrollTop = 0;
  scrollHeight = 400;
  clientHeight = 400;
  constructor(tagName: string, doc: ChiefMiniDoc) {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", v);
  }
  get classList() {
    const get = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c: string) => get().includes(c),
      add: (...cs: string[]) => {
        const s = new Set(get());
        for (const c of cs) if (c) s.add(c);
        this.className = [...s].join(" ");
      },
      remove: (...cs: string[]) => {
        const drop = new Set(cs);
        this.className = get()
          .filter((c) => !drop.has(c))
          .join(" ");
      },
    };
  }
  setAttribute(name: string, val: string) {
    const k = name.toLowerCase();
    const s = String(val);
    this.attrs.set(k, s);
    if (k.startsWith("data-")) {
      const camel = k
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = s;
    }
    if (k === "disabled") this.disabled = true;
    if (k === "tabindex") this.tabIndex = Number(s) || 0;
    if (k === "value") this.value = s;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }
  removeAttribute(name: string) {
    const k = name.toLowerCase();
    this.attrs.delete(k);
    if (k === "disabled") this.disabled = false;
  }
  get children(): ChiefMiniEl[] {
    return this.childNodes.filter((n): n is ChiefMiniEl => n instanceof ChiefMiniEl);
  }
  get innerHTML(): string {
    return "";
  }
  set innerHTML(_v: string) {
    this.childNodes.length = 0;
  }
  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
      this.dispatchEvent(new ChiefMiniEvent("focusin", { bubbles: true }));
    }
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new ChiefMiniEvent("click", { bubbles: true }));
  }
  closest(selector: string): ChiefMiniEl | null {
    let cur: ChiefMiniEl | null = this;
    while (cur) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector: string): ChiefMiniEl[] {
    const out: ChiefMiniEl[] = [];
    const visit = (n: ChiefMiniNode) => {
      for (const c of n.childNodes) {
        if (c instanceof ChiefMiniEl) {
          if (matchesSelector(c, selector)) out.push(c);
          visit(c);
        }
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector: string): ChiefMiniEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  getBoundingClientRect() {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 400,
      bottom: 40,
      width: 400,
      height: 40,
      toJSON: () => ({}),
    };
  }
  getClientRects() {
    return [];
  }
  scrollIntoView() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  override get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  override set textContent(v: string) {
    super.textContent = v;
  }
}

class ChiefMiniDoc extends ChiefMiniTarget {
  readonly nodeType = 9;
  readonly nodeName = "#document";
  readonly documentElement: ChiefMiniEl;
  readonly head: ChiefMiniEl;
  readonly body: ChiefMiniEl;
  activeElement: ChiefMiniEl;
  visibilityState = "visible";
  constructor() {
    super();
    this.documentElement = new ChiefMiniEl("html", this);
    this.head = new ChiefMiniEl("head", this);
    this.body = new ChiefMiniEl("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }
  createElement(tag: string) {
    return new ChiefMiniEl(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new ChiefMiniEl(tag, this);
  }
  createTextNode(text: string) {
    const n = new ChiefMiniNode(3, "#text", this);
    n.nodeValue = text;
    return n;
  }
  createComment(text: string) {
    const n = new ChiefMiniNode(8, "#comment", this);
    n.nodeValue = text;
    return n;
  }
  createRange() {
    return {
      setStart() {},
      setEnd() {},
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
      getClientRects: () => [],
      commonAncestorContainer: this.body,
    };
  }
  querySelectorAll(sel: string) {
    return this.documentElement.querySelectorAll(sel);
  }
  querySelector(sel: string) {
    return this.documentElement.querySelector(sel);
  }
  getElementById(id: string) {
    return this.querySelector(`#${id}`);
  }
  getSelection() {
    return null;
  }
  hasFocus() {
    return true;
  }
  createDocumentFragment() {
    return new ChiefMiniNode(11, "#document-fragment", this);
  }
}

class ChiefMiniWindow extends ChiefMiniTarget {
  readonly document = new ChiefMiniDoc();
  readonly location = {
    search: "",
    hash: "",
    pathname: "/",
    href: "http://localhost/",
  };
  readonly history = {
    replaceState() {},
    pushState() {},
  };
  innerWidth = 1440;
  innerHeight = 900;
  readonly localStorage = {
    store: new Map<string, string>(),
    getItem(k: string) {
      return this.store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      this.store.set(k, v);
    },
    removeItem(k: string) {
      this.store.delete(k);
    },
  };
  matchMedia() {
    return {
      matches: false,
      media: "",
      addEventListener() {},
      removeEventListener() {},
    };
  }
  getComputedStyle() {
    return new Proxy(
      {},
      { get: (_t, prop) => (prop === "getPropertyValue" ? () => "" : "") },
    );
  }
  requestAnimationFrame(cb: (t: number) => void): number {
    return Number(setTimeout(() => cb(Date.now()), 0));
  }
  cancelAnimationFrame(id: number) {
    clearTimeout(id);
  }
  setTimeout = globalThis.setTimeout.bind(globalThis);
  clearTimeout = globalThis.clearTimeout.bind(globalThis);
  setInterval = globalThis.setInterval.bind(globalThis);
  clearInterval = globalThis.clearInterval.bind(globalThis);
  HTMLElement = ChiefMiniEl;
  Element = ChiefMiniEl;
  Node = ChiefMiniNode;
  HTMLIFrameElement = class HTMLIFrameElementStub {};
  HTMLInputElement = ChiefMiniEl;
  HTMLTextAreaElement = ChiefMiniEl;
  HTMLButtonElement = ChiefMiniEl;
  HTMLSelectElement = ChiefMiniEl;
  ShadowRoot = class ShadowRootStub {};
  Event = ChiefMiniEvent;
  CustomEvent = ChiefMiniEvent;
  MouseEvent = ChiefMiniEvent;
  KeyboardEvent = ChiefMiniEvent;
}

function installChiefMiniDom() {
  const g = globalThis as Record<string, unknown>;
  const savedNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const saved = {
    window: g.window,
    document: g.document,
    HTMLElement: g.HTMLElement,
    Element: g.Element,
    Node: g.Node,
    Event: g.Event,
    CustomEvent: g.CustomEvent,
    MouseEvent: g.MouseEvent,
    KeyboardEvent: g.KeyboardEvent,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  const win = new ChiefMiniWindow();
  g.window = win;
  g.document = win.document;
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "node", platform: "Linux x86_64" },
    configurable: true,
    writable: true,
  });
  g.HTMLElement = ChiefMiniEl;
  g.Element = ChiefMiniEl;
  g.Node = ChiefMiniNode;
  g.Event = ChiefMiniEvent;
  g.CustomEvent = ChiefMiniEvent;
  g.MouseEvent = ChiefMiniEvent;
  g.KeyboardEvent = ChiefMiniEvent;
  g.requestAnimationFrame = win.requestAnimationFrame.bind(win);
  g.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    win,
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
      if (savedNavDesc) {
        Object.defineProperty(globalThis, "navigator", savedNavDesc);
      }
    },
  };
}

const { createRoot } = await import("react-dom/client");
const { App } = await import("../renderer/App.tsx");
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { buildFixtureSnapshot } = await import("../renderer/bridge/mock-fixtures.ts");
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { MetisChiefSurface, resolveChiefSurfaceViewState } = await import(
  "../renderer/components/MetisChiefSurface.tsx"
);
const { FloatingComposer } = await import(
  "../renderer/components/FloatingComposer.tsx"
);
const {
  ChiefApprovalCard,
  ChiefDelegationCard,
  ChiefWorkCard,
} = await import("../renderer/components/MetisChiefInlineCards.tsx");
const { MetisChiefMemoryPopover } = await import(
  "../renderer/components/MetisChiefMemoryPopover.tsx"
);
const { Sidebar } = await import("../renderer/components/Sidebar.tsx");
const { TopBar } = await import("../renderer/components/TopBar.tsx");
const { buildUnifiedAttentionItems } = await import(
  "../renderer/components/attention-summary.ts"
);
const { createDesktopCommands } = await import("../renderer/useDesktopCommands.ts");

const BANNED_PERSONA_AND_JARGON = [
  "Jarvis",
  "贾维斯",
  "管家",
  "工作幕僚",
  "刷新干净窗口",
  "塑形",
  "就绪前沿",
  "堆肥",
  "背压",
  "玻璃箱",
  "只读问答",
  "意图性摩擦",
  "衰减潮汐",
];

function assertNoBannedCopy(text: string, label: string) {
  for (const term of BANNED_PERSONA_AND_JARGON) {
    assert.equal(
      text.includes(term),
      false,
      `${label} must not contain banned term "${term}"`,
    );
  }
}

function makeChiefNode(overrides: Partial<ChiefNodeState>): ChiefNodeState {
  const base = buildFixtureSnapshot("normal").chiefByNode!.local!;
  return {
    ...base,
    ...overrides,
  };
}

function renderChiefSsr(
  snapshot: DesktopSnapshot,
  presentation: "stage" | "drawer" | "hidden" = "stage",
): string {
  const bridge = createMockBridge("normal");
  return renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot, theme: "dark", setTheme: () => {} } },
        React.createElement(MetisChiefSurface, {
          snapshot,
          nodeId: "local",
          presentation,
          viewportHint: {
            hostId: "local",
            workspace: "metis",
            branch: "main",
            activeFile: "apps/desktop/renderer/App.tsx",
          },
          viewportContextEnabled: true,
          onToggleViewportContext: () => {},
          drawerWidth: 400,
          onChangeDrawerWidth: () => {},
          onExpandToStage: () => {},
          onCloseDrawer: () => {},
          onOpenWork: () => {},
          onOpenSession: () => {},
        }),
      ),
    ),
  );
}

test("MetisChiefSurface renders all 6 honest states with zero fake welcome screen and zero banned copy", () => {
  // 1. unsupported
  const unsupportedSnap = buildFixtureSnapshot("normal");
  unsupportedSnap.chiefByNode = {
    local: makeChiefNode({ supported: false, hydration: "ready", messages: [] }),
  };
  const unsupportedHtml = renderChiefSsr(unsupportedSnap);
  assert.ok(unsupportedHtml.includes('data-testid="chief-unsupported-state"'));
  assert.equal(unsupportedHtml.includes('data-testid="chief-empty-state"'), false);
  assertNoBannedCopy(unsupportedHtml, "unsupported");

  // 2. loading (MUST NOT show empty welcome!)
  const loadingSnap = buildFixtureSnapshot("hydrating");
  loadingSnap.chiefByNode = {
    local: makeChiefNode({
      supported: true,
      hydration: "loading",
      thread: null,
      messages: [],
    }),
  };
  const loadingHtml = renderChiefSsr(loadingSnap);
  assert.ok(loadingHtml.includes('data-testid="chief-loading-state"'));
  assert.equal(loadingHtml.includes('data-testid="chief-empty-state"'), false);
  assert.equal(loadingHtml.includes("已就绪"), false);

  // 3. empty (only when ready && 0 messages)
  const emptySnap = buildFixtureSnapshot("empty");
  const emptyHtml = renderChiefSsr(emptySnap);
  assert.ok(emptyHtml.includes('data-testid="chief-empty-state"'));
  assert.ok(emptyHtml.includes("Metis（墨提斯）"));
  assert.ok(emptyHtml.includes('data-testid="chief-starter-prompt"'));
  assertNoBannedCopy(emptyHtml, "empty");

  // 4. ready (messages, rollover marker, inline cards, liveTurn, date divider, load-older pagination, NO raw L0/L1!)
  const readySnap = buildFixtureSnapshot("normal");
  const baseMsg = readySnap.chiefByNode!.local!.messages[0]!;
  const extraMsgs: ChiefMessageDto[] = [
    {
      ...baseMsg,
      seq: 1,
      id: "m-day1",
      createdAt: "2026-12-23T08:00:00.000Z",
    },
    {
      ...baseMsg,
      seq: 2,
      id: "m-rollover",
      kind: "rollover_marker",
      role: "system",
      contentMd: "switched",
      meta: { toModel: "gpt-5.4-codex", toEngine: "acp:codex" },
      createdAt: "2026-12-25T01:20:00.000Z",
    },
    {
      ...baseMsg,
      seq: 3,
      id: "m-approval",
      kind: "approval_card",
      role: "system",
      contentMd: "需要执行构建验证",
      meta: {
        approvalId: "ap-chief-1",
        sessionId: "s-1",
        title: "运行桌面端构建",
        command: "pnpm --filter @metis/desktop build",
        riskLevel: "write",
      },
      createdAt: "2026-12-25T01:22:00.000Z",
    },
  ];
  readySnap.chiefByNode = {
    local: makeChiefNode({
      hasMoreBefore: true,
      messages: [...extraMsgs, ...readySnap.chiefByNode!.local!.messages.slice(1)],
      liveTurn: {
        turnId: "live-1",
        status: "running",
        contentMd: "正在整理跨工作区进展…",
        thinking: "先核对当前待处理项",
        blocks: [],
        startedAt: "2026-12-25T01:31:00.000Z",
        updatedAt: "2026-12-25T01:31:05.000Z",
      },
    }),
  };
  const readyHtml = renderChiefSsr(readySnap);
  assert.equal(readyHtml.includes('data-testid="chief-empty-state"'), false);
  assert.ok(readyHtml.includes('data-testid="chief-load-older-btn"'));
  assert.ok(readyHtml.includes('data-testid="chief-date-divider"'));
  assert.ok(readyHtml.includes('data-testid="chief-rollover-marker"'));
  assert.ok(readyHtml.includes("✦ 已衔接上下文 · gpt-5.4-codex"));
  assert.ok(readyHtml.includes('data-testid="chief-work-card"'));
  assert.ok(readyHtml.includes('data-testid="chief-delegation-card"'));
  assert.ok(readyHtml.includes('data-testid="chief-approval-card"'));
  assert.ok(readyHtml.includes('data-testid="chief-live-turn"'));
  assert.ok(readyHtml.includes("正在整理跨工作区进展"));
  assert.equal(readyHtml.includes("copilot-scope-select"), false);
  assert.equal(readyHtml.includes("copilot-refresh-window-btn"), false);
  assert.equal(/>L[0-3]</.test(readyHtml), false, "must never render raw L0/L1/L2/L3 tags");
  assertNoBannedCopy(readyHtml, "ready");

  // 5. offline (keeps cached timeline read-only with calm offline strip)
  const offlineSnap = buildFixtureSnapshot("normal");
  offlineSnap.hosts = offlineSnap.hosts.map((h) =>
    h.id === "local" ? { ...h, status: "offline" as const } : h,
  );
  const offlineHtml = renderChiefSsr(offlineSnap);
  assert.ok(offlineHtml.includes('data-testid="chief-offline-banner"'));
  assert.ok(offlineHtml.includes('data-testid="chief-msg-assistant"'));
  assert.equal(offlineHtml.includes('data-testid="chief-empty-state"'), false);
  assertNoBannedCopy(offlineHtml, "offline");

  // 6. error (shows inline retry notice)
  const errorSnap = buildFixtureSnapshot("normal");
  errorSnap.chiefByNode = {
    local: makeChiefNode({
      hydration: "error",
      status: "error",
      error: "连接超时",
      messages: [],
    }),
  };
  const errorHtml = renderChiefSsr(errorSnap);
  assert.ok(errorHtml.includes('data-testid="chief-error-state"'));
  assert.ok(errorHtml.includes('data-testid="chief-error-retry-btn"'));
  assert.equal(errorHtml.includes('data-testid="chief-empty-state"'), false);
  assertNoBannedCopy(errorHtml, "error");
});

test("MetisChiefSurface stays persistently mounted across chief -> session -> drawer -> close, supports dismissible viewport pill & seamless updateChiefConfig", async () => {
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const baseBridge = createMockBridge("normal");
  const snap = await baseBridge.getSnapshot();
  const sentPayloads: Array<Record<string, unknown>> = [];
  const configUpdates: Array<Record<string, unknown>> = [];
  const loadTimelineCalls: Array<{ nodeId: string; query?: unknown }> = [];
  const trackedBridge: RendererBridge = {
    ...baseBridge,
    async sendChiefMessage(nodeId, req) {
      sentPayloads.push({ nodeId, ...req });
      return baseBridge.sendChiefMessage!(nodeId, req);
    },
    async updateChiefConfig(nodeId, req) {
      configUpdates.push({ nodeId, ...req });
      return baseBridge.updateChiefConfig!(nodeId, req);
    },
    async loadChiefTimeline(nodeId, query) {
      loadTimelineCalls.push({ nodeId, query });
      return baseBridge.loadChiefTimeline!(nodeId, query);
    },
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: trackedBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(App),
        ),
      );
    });

    // 1. Lands on Chief stage; Inspector/Terminal toggles hidden on TopBar
    const initialSurface = container.querySelector('[data-chief-surface="true"]')!;
    assert.ok(initialSurface);
    assert.equal(initialSurface.getAttribute("data-presentation"), "stage");
    assert.equal(
      container.querySelector('button[aria-label="切换 Diff / 文件面板"]'),
      null,
      "Inspector toggle must be hidden on chief stage",
    );
    assert.equal(
      container.querySelector('button[aria-label="切换底部终端"]'),
      null,
      "Terminal toggle must be hidden on chief stage",
    );

    // 2. Click a session -> Chief surface stays the EXACT SAME DOM instance with presentation="hidden"
    await act(async () => {
      container.querySelector('[data-session-id="s-1"]')!.click();
    });
    const hiddenSurface = container.querySelector('[data-chief-surface="true"]')!;
    assert.equal(hiddenSurface, initialSurface, "MetisChiefSurface must never unmount across switches");
    assert.equal(hiddenSurface.getAttribute("data-presentation"), "hidden");
    assert.equal(hiddenSurface.style.display, "none");
    assert.ok(
      container.querySelector('button[aria-label="切换 Diff / 文件面板"]'),
      "Inspector toggle must appear on session canvas",
    );

    // 3. Summon drawer via TopBar Metis orb -> viewport pill appears with workspace & branch
    await act(async () => {
      container.querySelector('[data-testid="topbar-metis-orb"]')!.click();
    });
    const drawerSurface = container.querySelector('[data-chief-surface="true"]')!;
    assert.equal(drawerSurface, initialSurface);
    assert.equal(drawerSurface.getAttribute("data-presentation"), "drawer");
    const pill = drawerSurface.querySelector('[data-testid="chief-viewport-pill"]');
    assert.ok(pill, "expected foreground viewport context pill in drawer mode");

    // 4. Dismiss viewport pill with × (and verify send omits viewportHint in direct render below)
    await act(async () => {
      drawerSurface.querySelector('[data-testid="chief-viewport-pill-dismiss"]')!.click();
    });
    assert.equal(drawerSurface.querySelector('[data-testid="chief-viewport-pill"]'), null);

    // 5. Switch model via RunProfileCapsule -> calls updateChiefConfig with ZERO cross-engine error banner
    await act(async () => {
      drawerSurface.querySelector('[data-testid="run-profile-trigger"]')!.click();
    });
    const unconfToggle = drawerSurface.querySelector(".mep-unconf-toggle");
    if (unconfToggle) {
      await act(async () => {
        unconfToggle.click();
      });
    }
    const modelOption = drawerSurface
      .querySelectorAll('[data-testid="run-profile-model-list"] [role="option"]')
      .find((el) => el.textContent.includes("GPT-5.4 Codex"));
    assert.ok(modelOption, "expected GPT-5.4 Codex option in RunProfileCapsule");
    await act(async () => {
      modelOption.click();
    });
    assert.ok(configUpdates.length >= 1, "expected updateChiefConfig call on model switch");
    assert.equal(
      drawerSurface.textContent.includes("跨引擎"),
      false,
      "must never render cross-engine rotate error banner",
    );
    await act(async () => {
      win.document.dispatchEvent(new ChiefMiniEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // 6. Close drawer via close button -> returns cleanly to hidden same-instance DOM
    await act(async () => {
      drawerSurface.querySelector('[data-testid="chief-drawer-close-btn"]')!.click();
    });
    assert.equal(
      container.querySelector('[data-chief-surface="true"]')!.getAttribute("data-presentation"),
      "hidden",
    );

    // 7. Pagination + dismissed viewport pill omits viewportHint on sendChiefMessage
    const pagedSnap: DesktopSnapshot = {
      ...snap,
      chiefByNode: {
        local: makeChiefNode({
          hasMoreBefore: true,
          messages: [
            {
              ...snap.chiefByNode!.local!.messages[0]!,
              seq: 10,
              id: "msg-seq-10",
            },
          ],
        }),
      },
    };
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: trackedBridge, snapshot: pagedSnap, theme: "dark", setTheme: () => {} } },
            React.createElement(MetisChiefSurface, {
              snapshot: pagedSnap,
              nodeId: "local",
              presentation: "drawer",
              viewportHint: {
                hostId: "local",
                workspace: "metis",
                branch: "main",
                activeFile: "apps/desktop/renderer/App.tsx",
              },
              viewportContextEnabled: true,
              onToggleViewportContext: () => {},
              drawerWidth: 400,
              onChangeDrawerWidth: () => {},
              onExpandToStage: () => {},
              onCloseDrawer: () => {},
              onOpenWork: () => {},
              onOpenSession: () => {},
              externalPrompt: { text: "帮我看下当前状态", nonce: 1 },
            }),
          ),
        ),
      );
    });
    assert.ok(container.querySelector('[data-testid="chief-viewport-pill"]'));
    await act(async () => {
      container.querySelector('[data-testid="chief-viewport-pill-dismiss"]')!.click();
    });
    assert.equal(container.querySelector('[data-testid="chief-viewport-pill"]'), null);
    await act(async () => {
      container.querySelector("button.composer-action-btn")!.click();
    });
    assert.equal(sentPayloads.length, 1, "expected sendChiefMessage call with externalPrompt");
    assert.equal(
      sentPayloads[0]!.viewportHint,
      undefined,
      "dismissed viewport pill must omit viewportHint from sendChiefMessage payload",
    );
    await act(async () => {
      container.querySelector('[data-testid="chief-load-older-btn"]')!.click();
    });
    assert.ok(
      loadTimelineCalls.some(
        (c) =>
          c.nodeId === "local" &&
          typeof c.query === "object" &&
          c.query !== null &&
          (c.query as { beforeSeq?: number; limit?: number }).beforeSeq === 10 &&
          (c.query as { beforeSeq?: number; limit?: number }).limit === 60,
      ),
      `expected loadChiefTimeline({ beforeSeq: 10, limit: 60 }), got ${JSON.stringify(loadTimelineCalls)}`,
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Sidebar pinned Metis + 事项账本, Layer 1-4 delegatedByChief routing, origin==='chief' filter, TopBar orb, and CommandRegistry Mod+J/g m/g w", () => {
  const baseSnap = buildFixtureSnapshot("normal");
  const boundDelegatedSession: SessionItem = {
    ...baseSnap.sessions[0]!,
    id: "s-delegated-by-chief-bound",
    title: "由 Metis 委派的事项执行会话",
    delegatedByChief: true,
  };
  const unboundDelegatedSession: SessionItem = {
    ...baseSnap.sessions[0]!,
    id: "s-delegated-by-chief-ephemeral",
    title: "LAYER3_EPHEMERAL_EXPLORER_HIDDEN",
    delegatedByChief: true,
  };
  const hiddenChiefSession: SessionItem = {
    ...baseSnap.sessions[0]!,
    id: "s-hidden-chief",
    title: "SHOULD_BE_FILTERED_OUT",
    origin: "chief",
  };
  const localWork = baseSnap.workByNode?.local;
  const snap: DesktopSnapshot = {
    ...baseSnap,
    sessions: [
      boundDelegatedSession,
      unboundDelegatedSession,
      hiddenChiefSession,
      ...baseSnap.sessions,
    ],
    workByNode: localWork?.bridge
      ? {
          ...baseSnap.workByNode,
          local: {
            ...localWork,
            bridge: {
              ...localWork.bridge,
              sessionBindings: {
                ...localWork.bridge.sessionBindings,
                [boundDelegatedSession.id]: "wrk_review_ipc",
              },
            },
          },
        }
      : baseSnap.workByNode,
    chiefByNode: {
      local: makeChiefNode({ status: "running", pendingAttentionCount: 0 }),
    },
  };
  const bridge = createMockBridge("normal");
  const attention = buildUnifiedAttentionItems(snap);

  const sidebarHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(Sidebar, {
          snapshot: snap,
          canvasMode: "chief",
          onSelectTab: () => {},
          onSelectSession: () => {},
          onArchiveToggle: () => {},
          onCreateSession: () => {},
          onOpenSettings: () => {},
        }),
      ),
    ),
  );
  assert.ok(sidebarHtml.includes('data-testid="sidebar-nav-metis"'));
  assert.ok(sidebarHtml.includes('data-testid="sidebar-tab-work"'));
  assert.ok(sidebarHtml.includes("事项账本"));
  assert.ok(sidebarHtml.includes('data-testid="sidebar-row-delegated-tag"'));
  assert.ok(sidebarHtml.includes("Metis 委派"));
  assert.ok(sidebarHtml.includes("由 Metis 委派的事项执行会话"));
  assert.equal(sidebarHtml.includes("LAYER3_EPHEMERAL_EXPLORER_HIDDEN"), false);
  assert.equal(sidebarHtml.includes("SHOULD_BE_FILTERED_OUT"), false);
  assert.equal(sidebarHtml.includes("sidebar-ws-plan-"), false);
  if (attention.totalCount > 0) {
    assert.ok(sidebarHtml.includes(`data-testid="sidebar-metis-badge">${attention.totalCount}<`));
  }

  const topbarHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(TopBar, {
          snapshot: snap,
          activeSession: null,
          activeNodeId: "local",
          canvasMode: "chief",
          sidebarOpen: true,
          diffPanelOpen: false,
          terminalOpen: false,
          onToggleSidebar: () => {},
          onToggleDiffPanel: () => {},
          onToggleTerminal: () => {},
          onToggleChiefDrawer: () => {},
          onOpenCommandPalette: () => {},
          onSelectAttentionSession: () => {},
        }),
      ),
    ),
  );
  assert.ok(topbarHtml.includes('data-testid="topbar-metis-orb"'));
  assert.equal(topbarHtml.includes('aria-label="切换 Diff / 文件面板"'), false);
  assert.equal(topbarHtml.includes('aria-label="切换底部终端"'), false);

  // CommandRegistry bindings & terminalSafe
  let drawerToggled = 0;
  let stageOpened = 0;
  let ledgerOpened = 0;
  let contextToggled = 0;
  const cmds = createDesktopCommands(
    {
      current: {
        bridge,
        snapshot: snap,
        activeSession: null,
        activeNodeId: "local",
        activeWorkspaceId: "metis",
        primaryTab: "sessions",
        canvasMode: "session",
        chiefDrawerOpen: false,
        sidebarOpen: true,
        diffPanelOpen: false,
        terminalOpen: false,
        composerTextareaRef: { current: null },
        setPrimaryTab: () => {},
        onToggleChiefDrawer: () => {
          drawerToggled += 1;
        },
        onOpenChiefStage: () => {
          stageOpened += 1;
        },
        onOpenWorkLedger: () => {
          ledgerOpened += 1;
        },
        onToggleViewportContext: () => {
          contextToggled += 1;
        },
        setSidebarOpen: () => {},
        setDiffPanelOpen: () => {},
        setInspectorFullWidth: () => {},
        setTerminalOpen: () => {},
        toggleCommandPalette: () => {},
        openSettings: () => {},
        toggleSettings: () => {},
        toggleShortcutSheet: () => {},
        focusNextAttention: () => {},
        kb: { activeRegion: "terminal" } as never,
      },
    },
    {
      hasActiveSession: false,
      hasActiveGitSession: false,
      isActiveWorktreeSession: false,
      hasThemeToggle: true,
    },
  );

  const toggleCmd = cmds.find((c) => c.id === "chief.toggle-drawer")!;
  assert.ok(toggleCmd);
  assert.deepEqual(toggleCmd.defaultBindings, ["mod+j"]);
  assert.equal(toggleCmd.inputSafe, true);
  assert.equal(toggleCmd.terminalSafe, true);
  toggleCmd.run();

  const stageCmd = cmds.find((c) => c.id === "chief.open-stage")!;
  assert.ok(stageCmd);
  assert.deepEqual(stageCmd.defaultBindings, ["g m"]);
  stageCmd.run();

  const ledgerCmd = cmds.find((c) => c.id === "work.open-ledger")!;
  assert.ok(ledgerCmd);
  assert.deepEqual(ledgerCmd.defaultBindings, ["g w"]);
  ledgerCmd.run();

  const ctxCmd = cmds.find((c) => c.id === "chief.toggle-viewport-context")!;
  assert.ok(ctxCmd);
  assert.deepEqual(ctxCmd.defaultBindings, ["mod+shift+c"]);
  ctxCmd.run();

  const modelsCmd = cmds.find((c) => c.id === "chord.models")!;
  assert.deepEqual(modelsCmd.defaultBindings, []);

  assert.equal(drawerToggled, 1);
  assert.equal(stageOpened, 1);
  assert.equal(ledgerOpened, 1);
  assert.equal(contextToggled, 1);
});

test("MetisChiefInlineCards: work_card actions & WorkFrictionConfirm, delegation_card live timer & cancelChief, approval_card risk-tier & TopBar sync", async () => {
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    // --- 1. work_card: view detail, approve (low-risk), redirect, high-risk friction, offline ---
    const baseBridge = createMockBridge("normal");
    const snap = await baseBridge.getSnapshot();
    const openedWorks: string[] = [];
    const openedSessions: string[] = [];
    const workActions: Array<{ nodeId: string; req: Record<string, unknown> }> = [];
    const frictionPayloads: Array<Record<string, unknown>> = [];
    const cancelCalls: Array<{ nodeId: string; req?: Record<string, unknown> }> = [];
    const approvalCalls: Array<Record<string, unknown>> = [];
    const questionCalls: Array<Record<string, unknown>> = [];

    let requireFrictionNext = false;
    const trackedBridge: RendererBridge = {
      ...baseBridge,
      async performWorkAction(nodeId, req) {
        workActions.push({ nodeId, req: req as unknown as Record<string, unknown> });
        if (requireFrictionNext) {
          requireFrictionNext = false;
          return {
            ok: false,
            code: "INTENTIONAL_FRICTION_REQUIRED",
            error: "需要复核确认",
            requiredChecklist: ["已核对影响范围"],
          };
        }
        return {
          ok: true,
          result: {
            ok: true,
            work: {
              id: req.workId ?? "wrk_test",
              title: "测试事项",
              summary: "",
              livingSpec: "",
              status: req.action === "redirect" ? "ready" : "done",
              cadence: "once",
              cadenceState: {},
              autonomy: "observe",
              prototypeMode: false,
              workspaceMountId: null,
              projectKey: "metis",
              acceptance: [],
              anchors: [],
              traits: {},
              priorityScore: 0,
              ttlAt: null,
              revision: 2,
              createdAt: "2026-12-25T01:00:00.000Z",
              updatedAt: "2026-12-25T01:30:00.000Z",
            },
          } as never,
        };
      },
      async cancelChief(nodeId, req) {
        cancelCalls.push({ nodeId, req: req as Record<string, unknown> | undefined });
        return { ok: true };
      },
      async respondApproval(id, decision, note, target) {
        approvalCalls.push({ id, decision, note, target });
        return true;
      },
      async respondQuestion(id, answer, target) {
        questionCalls.push({ id, answer, target });
        return true;
      },
    };

    const workMsg: ChiefMessageDto = {
      seq: 1,
      id: "wc-1",
      threadId: "chief-local",
      kind: "work_card",
      role: "system",
      backingSessionId: null,
      backingEventSeq: null,
      turnId: null,
      contentMd: "验证工作项卡片",
      blocks: [],
      meta: {
        workId: "wrk_chief_ui",
        title: "统一 Chief 主对话入口",
        status: "review",
        workspace: "metis",
        level: "L1",
      },
      createdAt: "2026-12-25T01:20:00.000Z",
    };

    const renderWith = (el: React.ReactElement, s = snap) =>
      act(async () => {
        root.render(
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(
              MetisBridgeContext.Provider,
              { value: { bridge: trackedBridge, snapshot: s, theme: "dark", setTheme: () => {} } },
              el,
            ),
          ),
        );
      });

    await renderWith(
      React.createElement(ChiefWorkCard, {
        msg: workMsg,
        snapshot: snap,
        nodeId: "local",
        hostOffline: false,
        onOpenWork: (id) => openedWorks.push(id),
        onRequestFriction: (p) => frictionPayloads.push(p as unknown as Record<string, unknown>),
      }),
    );
    assertNoBannedCopy(container.textContent, "ChiefWorkCard");
    assert.equal(/>L[0-3]</.test(container.textContent), false);

    await act(async () => {
      container.querySelector('[data-testid="chief-work-open-detail"]')!.click();
    });
    assert.deepEqual(openedWorks, ["wrk_chief_ui"]);

    // Redirect inline form (IME Enter ignored, real Enter submits)
    const setMiniInputValue = (el: ChiefMiniEl, value: string) => {
      el.value = value;
      const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
      const props = propsKey
        ? ((el as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propsKey])
        : undefined;
      if (props?.onChange) {
        props.onChange({ target: { value } });
      } else {
        el.dispatchEvent(new ChiefMiniEvent("input", { bubbles: true }));
      }
    };
    await act(async () => {
      container.querySelector('[data-testid="chief-work-redirect"]')!.click();
    });
    const redirectInput = container.querySelector(
      '[data-testid="chief-work-redirect-input"]',
    )!;
    await act(async () => {
      setMiniInputValue(redirectInput, "先补齐边界测试");
    });
    await act(async () => {
      redirectInput.dispatchEvent(
        new ChiefMiniEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
    });
    assert.equal(workActions.length, 0, "IME composing Enter must not submit redirect");
    await act(async () => {
      container.querySelector('[data-testid="chief-work-redirect-submit"]')!.click();
    });
    assert.equal(workActions.length, 1);
    assert.equal(workActions[0]!.req.action, "redirect");
    assert.equal(workActions[0]!.req.note, "先补齐边界测试");
    assert.equal(
      container.querySelector('[data-testid="chief-work-card"]')!.getAttribute("data-work-status"),
      "ready",
    );

    // Verify backend INTENTIONAL_FRICTION_REQUIRED triggers friction handler cleanly
    requireFrictionNext = true;
    await act(async () => {
      container.querySelector('[data-testid="chief-work-approve"]')!.click();
    });
    assert.equal(frictionPayloads.length, 1, "INTENTIONAL_FRICTION_REQUIRED must route to WorkFrictionConfirm");
    assert.equal(frictionPayloads[0]!.action, "approve");

    // Second click approves cleanly (non-friction)
    await act(async () => {
      container.querySelector('[data-testid="chief-work-approve"]')!.click();
    });
    assert.equal(
      container.querySelector('[data-testid="chief-work-card"]')!.getAttribute("data-work-status"),
      "done",
    );
    assert.equal(container.querySelector('[data-testid="chief-work-approve"]'), null);

    // Offline disables work mutations
    await renderWith(
      React.createElement(ChiefWorkCard, {
        key: "wc-offline",
        msg: { ...workMsg, id: "wc-offline" },
        snapshot: snap,
        nodeId: "local",
        hostOffline: true,
        onOpenWork: (id) => openedWorks.push(id),
      }),
    );
    assert.equal(
      container.querySelector('[data-testid="chief-work-approve"]')!.disabled,
      true,
    );

    // High-risk work_card routes through WorkFrictionConfirm immediately inside MetisChiefSurface
    const highRiskSnap: DesktopSnapshot = {
      ...snap,
      chiefByNode: {
        local: makeChiefNode({
          messages: [
            {
              ...workMsg,
              id: "wc-high",
              meta: {
                ...workMsg.meta,
                riskLevel: "high",
                requiresConfirmation: true,
              },
            },
          ],
        }),
      },
    };
    await renderWith(
      React.createElement(MetisChiefSurface, {
        snapshot: highRiskSnap,
        nodeId: "local",
        presentation: "stage",
        viewportHint: null,
        viewportContextEnabled: false,
        onToggleViewportContext: () => {},
        drawerWidth: 400,
        onChangeDrawerWidth: () => {},
        onExpandToStage: () => {},
        onCloseDrawer: () => {},
        onOpenWork: () => {},
        onOpenSession: () => {},
      }),
      highRiskSnap,
    );
    await act(async () => {
      container.querySelector('[data-testid="chief-work-approve"]')!.click();
    });
    assert.ok(
      container.querySelector('[data-testid="work-friction-confirm"]'),
      "high-risk work card must open WorkFrictionConfirm modal",
    );
    assert.equal(
      win.document.activeElement,
      container.querySelector('[data-testid="work-friction-cancel"]'),
      "WorkFrictionConfirm default focus must stay on Cancel",
    );
    await act(async () => {
      container.querySelector('[data-testid="work-friction-cancel"]')!.click();
    });
    assert.equal(container.querySelector('[data-testid="work-friction-confirm"]'), null);

    // --- 2. delegation_card: live elapsed timer (ticks autonomously) + open session + cancelChief (error & success) ---
    let fakeNow = Date.parse("2026-12-25T01:30:12.920Z");
    const delMsg: ChiefMessageDto = {
      seq: 2,
      id: "dc-1",
      threadId: "chief-local",
      kind: "delegation_card",
      role: "system",
      backingSessionId: null,
      backingEventSeq: null,
      turnId: null,
      contentMd: "执行子代理",
      blocks: [],
      meta: {
        childSessionId: "s-1",
        roleName: "执行子代理",
        title: "Desktop 桥接实现",
        workspace: "metis",
        branch: "feat/chief-ui",
        status: "running",
        summary: "运行类型检查",
        startedAtMs: fakeNow - 12_920,
      },
      createdAt: "2026-12-25T01:30:00.000Z",
    };
    await renderWith(
      React.createElement(ChiefDelegationCard, {
        msg: delMsg,
        snapshot: snap,
        nodeId: "local",
        hostOffline: false,
        activeDelegations: [],
        onOpenSession: (id) => openedSessions.push(id),
        now: () => fakeNow,
      }),
    );
    assert.equal(
      container.querySelector('[data-testid="chief-delegation-timer"]')!.textContent,
      "12s",
    );
    await act(async () => {
      fakeNow += 120;
      await new Promise((resolve) => setTimeout(resolve, 140));
    });
    assert.equal(
      container.querySelector('[data-testid="chief-delegation-timer"]')!.textContent,
      "13s",
      "delegation card timer must tick live via useLiveElapsedMs",
    );
    assert.ok(container.textContent.includes("metis (feat/chief-ui)"));
    assert.ok(container.textContent.includes("执行子代理"));
    await act(async () => {
      container.querySelector('[data-testid="chief-delegation-open"]')!.click();
    });
    assert.deepEqual(openedSessions, ["s-1"]);

    // Honest cancelChief failure keeps running state and shows error
    let failCancelOnce = true;
    const cancelBridge: RendererBridge = {
      ...trackedBridge,
      async cancelChief(nodeId, req) {
        cancelCalls.push({ nodeId, req: req as Record<string, unknown> | undefined });
        if (failCancelOnce) {
          failCancelOnce = false;
          return { ok: false, error: "节点拒绝停止" };
        }
        return { ok: true };
      },
    };
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: cancelBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(ChiefDelegationCard, {
              msg: delMsg,
              snapshot: snap,
              nodeId: "local",
              hostOffline: false,
              activeDelegations: [],
              onOpenSession: (id) => openedSessions.push(id),
              now: () => fakeNow,
            }),
          ),
        ),
      );
    });
    await act(async () => {
      container.querySelector('[data-testid="chief-delegation-stop"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="chief-delegation-error"]')!.textContent.includes("节点拒绝停止"));
    assert.equal(
      container.querySelector('[data-testid="chief-delegation-card"]')!.getAttribute("data-delegation-status"),
      "running",
    );

    await act(async () => {
      container.querySelector('[data-testid="chief-delegation-stop"]')!.click();
    });
    assert.equal(cancelCalls.length, 2);
    assert.deepEqual(cancelCalls[1], {
      nodeId: "local",
      req: { childSessionId: "s-1" },
    });
    assert.equal(
      container.querySelector('[data-testid="chief-delegation-card"]')!.getAttribute("data-delegation-status"),
      "cancelled",
    );
    assert.equal(container.querySelector('[data-testid="chief-delegation-stop"]'), null);

    // --- 3. approval_card: low-risk single-click, high-risk Shift+Enter, external TopBar sync, question & conflict ---
    const resolvedIds = new Set<string>();
    const resolvedLabels = new Map<string, string>();
    const seenIds = new Set<string>();

    const lowMsg: ChiefMessageDto = {
      seq: 3,
      id: "ap-low",
      threadId: "chief-local",
      kind: "approval_card",
      role: "system",
      backingSessionId: null,
      backingEventSeq: null,
      turnId: null,
      contentMd: "",
      blocks: [],
      meta: {
        approvalId: "ap-low-1",
        sessionId: "s-1",
        title: "运行测试",
        command: "pnpm test",
        riskLevel: "write",
      },
      createdAt: "2026-12-25T01:30:00.000Z",
    };
    const renderApproval = (msg: ChiefMessageDto, s: DesktopSnapshot) =>
      renderWith(
        React.createElement(ChiefApprovalCard, {
          key: msg.id,
          msg,
          snapshot: s,
          nodeId: "local",
          hostOffline: false,
          resolvedIds,
          resolvedLabels,
          seenLivePendingIds: seenIds,
          onMarkSeenLivePending: (id) => { seenIds.add(id); },
          onMarkResolved: (id, label) => {
            resolvedIds.add(id);
            resolvedLabels.set(id, label);
          },
          onOpenSession: (id) => openedSessions.push(id),
          onOpenWork: (id) => openedWorks.push(id),
          onRequestFriction: (p) => frictionPayloads.push(p as unknown as Record<string, unknown>),
        }),
        s,
      );

    await renderApproval(lowMsg, snap);
    await act(async () => {
      container.querySelector('[data-testid="chief-approval-allow"]')!.click();
    });
    assert.equal(approvalCalls.length, 1);
    assert.equal(approvalCalls[0]!.id, "ap-low-1");
    assert.equal(approvalCalls[0]!.decision, "allow_once");

    // High-risk destructive approval: single click & plain Enter MUST NOT approve; Shift+Enter MUST approve
    const highSnap: DesktopSnapshot = {
      ...snap,
      pendingApprovalsBySession: {
        "s-1": {
          id: "ap-dest-1",
          sessionId: "s-1",
          hostName: "local",
          cwd: "~/project/metis",
          toolName: "bash",
          command: "git reset --hard origin/main",
          riskLevel: "destructive",
          reason: "不可逆丢弃本地改动",
        },
      },
    };
    const highMsg: ChiefMessageDto = {
      ...lowMsg,
      id: "ap-dest",
      meta: {
        approvalId: "ap-dest-1",
        sessionId: "s-1",
        title: "高风险重置",
        command: "git reset --hard origin/main",
        riskLevel: "destructive",
      },
    };
    await renderApproval(highMsg, highSnap);
    assert.equal(highSnap.pendingApprovalsBySession["s-1"]?.id, "ap-dest-1");
    assert.ok(container.querySelector('[data-testid="chief-approval-risk-tag"]'));
    assert.equal(container.textContent.includes("本会话允许"), false);
    const allowDestBtn = container.querySelector('[data-testid="chief-approval-allow"]')!;
    assert.notEqual(win.document.activeElement, allowDestBtn);
    await act(async () => {
      allowDestBtn.click();
    });
    assert.equal(approvalCalls.length, 1, "plain click on destructive approval must NOT execute");
    assert.ok(
      container.querySelector('[data-testid="chief-high-risk-hint"]')!.classList.contains("is-emphasized"),
    );
    await act(async () => {
      allowDestBtn.dispatchEvent(new ChiefMiniEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(approvalCalls.length, 1, "plain Enter on destructive approval must NOT execute");
    await act(async () => {
      allowDestBtn.dispatchEvent(
        new ChiefMiniEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
      );
    });
    assert.equal(approvalCalls.length, 2, "Shift+Enter on destructive approval MUST execute allow_once");
    assert.equal(approvalCalls[1]!.id, "ap-dest-1");
    assert.equal(approvalCalls[1]!.decision, "allow_once");

    // External TopBar resolution sync: seen in pendingApprovalsBySession -> disappears -> resolved automatically
    const extSnap: DesktopSnapshot = {
      ...snap,
      pendingApprovalsBySession: {
        "s-1": {
          id: "ap-ext-1",
          sessionId: "s-1",
          hostName: "local",
          cwd: "~/project/metis",
          toolName: "bash",
          command: "echo sync",
          riskLevel: "write",
          reason: "",
        },
      },
    };
    const extMsg: ChiefMessageDto = {
      ...lowMsg,
      id: "ap-ext",
      meta: { approvalId: "ap-ext-1", sessionId: "s-1", title: "同步测试", riskLevel: "write" },
    };
    await renderApproval(extMsg, extSnap);
    assert.equal(
      container.querySelector('[data-testid="chief-approval-card"]')!.getAttribute("data-resolved"),
      "false",
    );
    // Simulate TopBar resolving ap-ext-1
    await renderApproval(extMsg, { ...snap, pendingApprovalsBySession: {} });
    assert.equal(
      container.querySelector('[data-testid="chief-approval-card"]')!.getAttribute("data-resolved"),
      "true",
    );
    assert.ok(container.querySelector('[data-testid="chief-approval-resolved"]'));

    // Question card
    const qMsg: ChiefMessageDto = {
      ...lowMsg,
      id: "q-card",
      meta: {
        cardKind: "question",
        questionId: "q-1",
        sessionId: "s-1",
        title: "选择分支策略",
        options: [
          { key: "1", label: "沿用当前分支" },
          { key: "2", label: "新建 Worktree" },
        ],
      },
    };
    await renderApproval(qMsg, snap);
    const optBtns = container.querySelectorAll('[data-testid="chief-question-option"]');
    assert.equal(optBtns.length, 2);
    await act(async () => {
      optBtns[1]!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="chief-question-submit"]')!.click();
    });
    assert.equal(questionCalls.length, 1);
    assert.equal(questionCalls[0]!.id, "q-1");
    assert.equal(questionCalls[0]!.answer, "新建 Worktree");

    // Conflict card routes through WorkFrictionConfirm
    const conflictMsg: ChiefMessageDto = {
      ...lowMsg,
      id: "c-card",
      meta: {
        cardKind: "conflict",
        workId: "wrk_conflict_auth",
        peerWorkTitle: "旧 Cookie 方案",
        title: "鉴权方案分歧",
        conflictReason: "与既有策略互斥",
      },
    };
    await renderApproval(conflictMsg, snap);
    await act(async () => {
      container.querySelector('[data-testid="chief-conflict-supersede"]')!.click();
    });
    assert.equal(frictionPayloads.length, 2);
    assert.equal(frictionPayloads[1]!.action, "resolve_conflict");
    assert.equal(frictionPayloads[1]!.resolution, "supersede_peer");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("MetisChiefMemoryPopover: view watermark/sections, add/remove preferences, clear digest, IME-safe Esc, offline guard", async () => {
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const baseBridge = createMockBridge("normal");
  const snap = await baseBridge.getSnapshot();
  const memoryGetCalls: string[] = [];
  const memoryUpdates: Array<{ nodeId: string; req: Record<string, unknown> }> = [];
  const openedWorks: string[] = [];
  const openedSessions: string[] = [];

  const trackedBridge: RendererBridge = {
    ...baseBridge,
    async getChiefMemory(nodeId) {
      memoryGetCalls.push(nodeId);
      return baseBridge.getChiefMemory!(nodeId);
    },
    async updateChiefMemory(nodeId, req) {
      memoryUpdates.push({ nodeId, req: req as unknown as Record<string, unknown> });
      return baseBridge.updateChiefMemory!(nodeId, req);
    },
  };

  try {
    const renderPopover = (opts?: {
      readonly hostOffline?: boolean;
      readonly open?: boolean;
      readonly onOpenChange?: (next: boolean) => void;
    }) =>
      act(async () => {
        root.render(
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(
              MetisBridgeContext.Provider,
              { value: { bridge: trackedBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
              React.createElement(MetisChiefMemoryPopover, {
                nodeId: "local",
                chiefState: snap.chiefByNode!.local,
                hostOffline: opts?.hostOffline ?? false,
                presentation: "stage",
                ...(opts?.open !== undefined ? { open: opts.open } : {}),
                ...(opts?.onOpenChange ? { onOpenChange: opts.onOpenChange } : {}),
                onOpenWork: (id) => openedWorks.push(id),
                onOpenSession: (id) => openedSessions.push(id),
              }),
            ),
          ),
        );
      });

    await renderPopover();
    await act(async () => {
      container.querySelector('[data-testid="chief-memory-trigger"]')!.click();
    });
    const pop = container.querySelector('[data-testid="chief-memory-popover"]')!;
    assert.ok(pop, "expected memory popover to open");
    assert.ok(memoryGetCalls.includes("local"), "opening while online should refresh memory");
    assertNoBannedCopy(pop.textContent, "MetisChiefMemoryPopover");
    assert.ok(pop.textContent.includes("31%"));
    assert.ok(pop.textContent.includes("已衔接 0 次"));
    assert.ok(pop.textContent.includes("长期偏好"));
    assert.ok(pop.textContent.includes("近期拍板"));
    assert.ok(pop.textContent.includes("在途线索"));
    assert.ok(pop.textContent.includes("衔接摘要"));

    // Add preference (inline input)
    const prefInput = container.querySelector('[data-testid="chief-memory-pref-input"]')!;
    const setMiniInputValue = (el: ChiefMiniEl, value: string) => {
      el.value = value;
      const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
      const props = propsKey
        ? ((el as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propsKey])
        : undefined;
      props?.onChange?.({ target: { value } });
    };
    await act(async () => {
      setMiniInputValue(prefInput, "输出保持精炼");
    });
    await act(async () => {
      container.querySelector('[data-testid="chief-memory-pref-add"]')!.click();
    });
    assert.deepEqual(memoryUpdates[0], {
      nodeId: "local",
      req: { action: "add_preference", preference: "输出保持精炼" },
    });
    assert.ok(
      container.querySelector('[data-testid="chief-memory-prefs-list"]')!.textContent.includes("输出保持精炼"),
    );

    // Remove first preference
    await act(async () => {
      container.querySelector('[data-testid="chief-memory-pref-remove-0"]')!.click();
    });
    assert.deepEqual(memoryUpdates[1], {
      nodeId: "local",
      req: { action: "remove_preference", index: 0 },
    });

    // Remove decision & thread
    await act(async () => {
      container.querySelector('[data-testid="chief-memory-decision-remove-0"]')!.click();
    });
    assert.deepEqual(memoryUpdates[2], {
      nodeId: "local",
      req: { action: "remove_decision", index: 0 },
    });
    await act(async () => {
      container.querySelector('[data-testid="chief-memory-thread-remove-1"]')!.click();
    });
    assert.deepEqual(memoryUpdates[3], {
      nodeId: "local",
      req: { action: "remove_thread", index: 1 },
    });

    // Clear digest
    await act(async () => {
      container.querySelector('[data-testid="chief-memory-clear-digest"]')!.click();
    });
    assert.deepEqual(memoryUpdates[4], {
      nodeId: "local",
      req: { action: "clear_digest" },
    });
    assert.ok(container.querySelector('[data-testid="chief-memory-digest-empty"]'));

    // Click openThread links
    await act(async () => {
      container.querySelector('[data-testid="chief-memory-thread-work-0"]')!.click();
    });
    assert.deepEqual(openedWorks, ["wrk_chief_ui"]);
    assert.equal(container.querySelector('[data-testid="chief-memory-popover"]'), null);

    // Reopen -> IME composing Esc ignored -> regular Esc closes
    await act(async () => {
      container.querySelector('[data-testid="chief-memory-trigger"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="chief-memory-popover"]'));
    await act(async () => {
      win.dispatchEvent(new ChiefMiniEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }));
    });
    assert.ok(
      container.querySelector('[data-testid="chief-memory-popover"]'),
      "IME composing Esc must not close popover",
    );
    await act(async () => {
      win.dispatchEvent(new ChiefMiniEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(container.querySelector('[data-testid="chief-memory-popover"]'), null);

    // Offline guard: disables mutations and skips network calls
    const getCallsBeforeOffline = memoryGetCalls.length;
    await renderPopover({ hostOffline: true, open: true });
    assert.equal(memoryGetCalls.length, getCallsBeforeOffline, "offline open must not call getChiefMemory");
    assert.ok(container.querySelector('[data-testid="chief-memory-offline"]'));
    assert.equal(container.querySelector('[data-testid="chief-memory-pref-input"]')!.disabled, true);
    assert.equal(container.querySelector('[data-testid="chief-memory-pref-add"]')!.disabled, true);
    assert.equal(container.querySelector('[data-testid="chief-memory-refresh"]')!.disabled, true);
    assert.equal(container.querySelector('[data-testid="chief-memory-pref-remove-0"]')!.disabled, true);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Regression (#1, #6): server-emitted approval_card/work_card meta, Shift+Enter target guard, and redirect friction preservation", async () => {
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const baseBridge = createMockBridge("normal");
  const snap = await baseBridge.getSnapshot();
  // Ensure liveApproval is absent (origin: 'chief' is hidden from /api/metis/sessions)
  const noLiveSnap: DesktopSnapshot = {
    ...snap,
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
  };

  const approvalCalls: Array<{
    id: string;
    decision: string;
    opts?: Record<string, unknown>;
  }> = [];
  const questionCalls: Array<{
    id: string;
    answer: string;
    opts?: Record<string, unknown>;
  }> = [];
  const workActions: Array<{ nodeId: string; req: Record<string, unknown> }> = [];
  const openedSessions: string[] = [];
  const frictionPayloads: Array<Record<string, unknown>> = [];

  const trackedBridge: RendererBridge = {
    ...baseBridge,
    async respondApproval(id, decision, _reason, opts) {
      approvalCalls.push({
        id,
        decision,
        opts: opts as Record<string, unknown> | undefined,
      });
      return true;
    },
    async respondQuestion(id, answer, opts) {
      questionCalls.push({
        id,
        answer,
        opts: opts as Record<string, unknown> | undefined,
      });
      return true;
    },
    async performWorkAction(nodeId, req) {
      workActions.push({ nodeId, req: req as unknown as Record<string, unknown> });
      if (!req.frictionAck?.confirmed) {
        return {
          ok: false,
          code: "INTENTIONAL_FRICTION_REQUIRED",
          error: "需要复核确认",
          requiredChecklist: ["已确认调整方向并了解影响范围"],
        };
      }
      return {
        ok: true,
        result: {
          ok: true,
          action: req.action,
          work: {
            ...noLiveSnap.workByNode!.local!.works[0]!,
            id: req.workId!,
            status: "ready",
          },
          card: noLiveSnap.workByNode!.local!.cardsByWorkId[
            Object.keys(noLiveSnap.workByNode!.local!.cardsByWorkId)[0]!
          ]!,
          unlockedWorks: [],
          eventSeq: 99,
        },
      };
    },
  };

  const renderEl = (el: React.ReactElement, s: DesktopSnapshot = noLiveSnap) =>
    act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: trackedBridge, snapshot: s, theme: "dark", setTheme: () => {} } },
            el,
          ),
        ),
      );
    });

  const resolvedIds = new Set<string>();
  const resolvedLabels = new Map<string, string>();
  const seenIds = new Set<string>();

  const makeCardMsg = (
    id: string,
    kind: ChiefMessageDto["kind"],
    meta: Record<string, unknown>,
    backingSessionId: string | null = null,
  ): ChiefMessageDto => ({
    seq: 10,
    id,
    threadId: "chief-local",
    kind,
    role: "system",
    backingSessionId,
    backingEventSeq: null,
    turnId: null,
    contentMd: "需要处理",
    blocks: [],
    meta,
    createdAt: "2026-12-25T02:00:00.000Z",
  });

  try {
    // 1. Server-emitted permission_request meta: { requestId, backingSessionId, toolName, command, risk: 'high' }
    const serverHighRiskMsg = makeCardMsg("srv-perm-high", "approval_card", {
      requestId: "req-high-1",
      backingSessionId: "ses-chief-hidden-1",
      toolName: "bash",
      command: "rm -rf build",
      risk: "high",
      level: "L3",
    });
    await renderEl(
      React.createElement(ChiefApprovalCard, {
        key: serverHighRiskMsg.id,
        msg: serverHighRiskMsg,
        snapshot: noLiveSnap,
        nodeId: "local",
        hostOffline: false,
        resolvedIds,
        resolvedLabels,
        seenLivePendingIds: seenIds,
        onMarkSeenLivePending: (id) => { seenIds.add(id); },
        onMarkResolved: (id, label) => {
          resolvedIds.add(id);
          resolvedLabels.set(id, label);
        },
        onOpenSession: (id) => openedSessions.push(id),
        onOpenWork: () => {},
      }),
    );
    const cardEl = container.querySelector('[data-testid="chief-approval-card"]')!;
    assert.equal(cardEl.getAttribute("data-card-subtype"), "approval");
    assert.equal(cardEl.getAttribute("data-risk-level"), "destructive");
    assert.ok(container.querySelector('[data-testid="chief-approval-risk-tag"]'));

    // backingSessionId resolved to sessionId for "查看对话"
    await act(async () => {
      container.querySelector('[data-testid="chief-approval-open-session"]')!.click();
    });
    assert.deepEqual(openedSessions, ["ses-chief-hidden-1"]);

    // Shift+Enter while focused on 拒绝 MUST NOT approve!
    const denyBtn = container.querySelector('[data-testid="chief-approval-deny"]')!;
    await act(async () => {
      denyBtn.dispatchEvent(
        new ChiefMiniEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
      );
    });
    assert.equal(approvalCalls.length, 0, "Shift+Enter on deny button must NOT approve");

    // Shift+Enter while focused on 查看对话 MUST NOT approve!
    const openSessionBtn = container.querySelector('[data-testid="chief-approval-open-session"]')!;
    await act(async () => {
      openSessionBtn.dispatchEvent(
        new ChiefMiniEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
      );
    });
    assert.equal(approvalCalls.length, 0, "Shift+Enter on open-session button must NOT approve");

    // Shift+Enter on card container itself DOES approve with backingSessionId!
    await act(async () => {
      cardEl.dispatchEvent(
        new ChiefMiniEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
      );
    });
    assert.equal(approvalCalls.length, 1);
    assert.deepEqual(approvalCalls[0], {
      id: "req-high-1",
      decision: "allow_once",
      opts: { sessionId: "ses-chief-hidden-1", nodeId: "local" },
    });

    // 2. msg.meta.strict === true + msg.backingSessionId fallback triggers high-risk guardrail
    const strictMsg = makeCardMsg(
      "srv-perm-strict",
      "approval_card",
      { requestId: "req-strict-1", command: "chmod 700 x" },
      "ses-fallback-backing",
    );
    strictMsg.meta = { ...strictMsg.meta, strict: true };
    await renderEl(
      React.createElement(ChiefApprovalCard, {
        key: strictMsg.id,
        msg: strictMsg,
        snapshot: noLiveSnap,
        nodeId: "local",
        hostOffline: false,
        resolvedIds,
        resolvedLabels,
        seenLivePendingIds: seenIds,
        onMarkSeenLivePending: (id) => { seenIds.add(id); },
        onMarkResolved: (id, label) => {
          resolvedIds.add(id);
          resolvedLabels.set(id, label);
        },
        onOpenSession: (id) => openedSessions.push(id),
        onOpenWork: () => {},
      }),
    );
    assert.ok(container.querySelector('[data-testid="chief-approval-risk-tag"]'));
    await act(async () => {
      container.querySelector('[data-testid="chief-approval-open-session"]')!.click();
    });
    assert.equal(openedSessions[1], "ses-fallback-backing");

    // 3. Server-emitted question_request meta: { requestId, backingSessionId, mode: 'ask' }
    const serverQuestionMsg = makeCardMsg("srv-q-mode", "approval_card", {
      requestId: "req-q-1",
      backingSessionId: "ses-chief-hidden-1",
      mode: "text",
      level: "L3",
    });
    await renderEl(
      React.createElement(ChiefApprovalCard, {
        key: serverQuestionMsg.id,
        msg: serverQuestionMsg,
        snapshot: noLiveSnap,
        nodeId: "local",
        hostOffline: false,
        resolvedIds,
        resolvedLabels,
        seenLivePendingIds: seenIds,
        onMarkSeenLivePending: (id) => { seenIds.add(id); },
        onMarkResolved: (id, label) => {
          resolvedIds.add(id);
          resolvedLabels.set(id, label);
        },
        onOpenSession: () => {},
        onOpenWork: () => {},
      }),
    );
    assert.equal(
      container.querySelector('[data-testid="chief-approval-card"]')!.getAttribute("data-card-subtype"),
      "question",
    );
    assert.equal(container.querySelector('[data-testid="chief-approval-allow"]'), null);
    assert.ok(container.querySelector('[data-testid="chief-question-input"]'));

    // 4. alertKind: 'question' and alertKind: 'conflict' on ChiefApprovalCard
    const alertQuestionMsg = makeCardMsg("srv-alert-q", "approval_card", {
      alertKind: "question",
      requestId: "req-aq-1",
      level: "L3",
    });
    await renderEl(
      React.createElement(ChiefApprovalCard, {
        key: alertQuestionMsg.id,
        msg: alertQuestionMsg,
        snapshot: noLiveSnap,
        nodeId: "local",
        hostOffline: false,
        resolvedIds,
        resolvedLabels,
        seenLivePendingIds: seenIds,
        onMarkSeenLivePending: () => {},
        onMarkResolved: () => {},
        onOpenSession: () => {},
        onOpenWork: () => {},
      }),
    );
    assert.equal(
      container.querySelector('[data-testid="chief-approval-card"]')!.getAttribute("data-card-subtype"),
      "question",
    );

    const alertConflictMsg = makeCardMsg("srv-alert-c", "approval_card", {
      alertKind: "conflict",
      workId: "wrk_c_1",
      level: "L3",
    });
    await renderEl(
      React.createElement(ChiefApprovalCard, {
        key: alertConflictMsg.id,
        msg: alertConflictMsg,
        snapshot: noLiveSnap,
        nodeId: "local",
        hostOffline: false,
        resolvedIds,
        resolvedLabels,
        seenLivePendingIds: seenIds,
        onMarkSeenLivePending: () => {},
        onMarkResolved: () => {},
        onOpenSession: () => {},
        onOpenWork: () => {},
      }),
    );
    assert.equal(
      container.querySelector('[data-testid="chief-approval-card"]')!.getAttribute("data-card-subtype"),
      "conflict",
    );
    assert.ok(container.querySelector('[data-testid="chief-conflict-supersede"]'));

    // 5. ChiefWorkCard treats alertKind: 'conflict' as conflict AND preserves action: 'redirect' + note through friction
    const workConflictMsg = makeCardMsg("srv-wc-conflict", "work_card", {
      workId: "wrk_chief_ui",
      title: "方案冲突事项",
      status: "blocked",
      alertKind: "conflict",
    });
    await renderEl(
      React.createElement(ChiefWorkCard, {
        key: workConflictMsg.id,
        msg: workConflictMsg,
        snapshot: noLiveSnap,
        nodeId: "local",
        hostOffline: false,
        onOpenWork: () => {},
        onRequestFriction: (p) => frictionPayloads.push(p as unknown as Record<string, unknown>),
      }),
    );
    assert.equal(
      container.querySelector('[data-testid="chief-work-approve"]')!.textContent,
      "复核并批准",
    );

    // Submit redirect -> backend returns INTENTIONAL_FRICTION_REQUIRED -> preserves action: 'redirect' and note
    await act(async () => {
      container.querySelector('[data-testid="chief-work-redirect"]')!.click();
    });
    const rInput = container.querySelector('[data-testid="chief-work-redirect-input"]')!;
    const setMiniVal = (el: ChiefMiniEl, value: string) => {
      el.value = value;
      const pk = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
      const props = pk
        ? ((el as unknown as Record<string, { onChange?: (e: unknown) => void }>)[pk])
        : undefined;
      props?.onChange?.({ target: { value } });
    };
    await act(async () => {
      setMiniVal(rInput, "改为增量同步策略");
    });
    await act(async () => {
      container.querySelector('[data-testid="chief-work-redirect-submit"]')!.click();
    });
    assert.equal(frictionPayloads.length, 1);
    assert.equal(frictionPayloads[0]!.action, "redirect");
    assert.equal(frictionPayloads[0]!.note, "改为增量同步策略");
    assert.equal(frictionPayloads[0]!.reason, "改为增量同步策略");

    // End-to-end inside MetisChiefSurface: confirming redirect friction sends action: 'redirect' & note
    workActions.length = 0;
    const surfaceSnap: DesktopSnapshot = {
      ...noLiveSnap,
      chiefByNode: {
        local: makeChiefNode({
          supported: true,
          hydration: "ready",
          messages: [workConflictMsg],
        }),
      },
    };
    await renderEl(
      React.createElement(MetisChiefSurface, {
        snapshot: surfaceSnap,
        nodeId: "local",
        presentation: "stage",
        viewportHint: null,
        viewportContextEnabled: false,
        onToggleViewportContext: () => {},
        drawerWidth: 400,
        onChangeDrawerWidth: () => {},
        onExpandToStage: () => {},
        onCloseDrawer: () => {},
        onOpenWork: () => {},
        onOpenSession: () => {},
      }),
      surfaceSnap,
    );
    await act(async () => {
      container.querySelector('[data-testid="chief-work-redirect"]')!.click();
    });
    const surfInput = container.querySelector('[data-testid="chief-work-redirect-input"]')!;
    await act(async () => {
      setMiniVal(surfInput, "保留旧接口并新增适配器");
    });
    await act(async () => {
      container.querySelector('[data-testid="chief-work-redirect-submit"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="work-friction-confirm"]'));
    await act(async () => {
      const cb = container.querySelector('[data-testid="work-friction-checkbox-0"]')!;
      cb.checked = true;
      const pk = Object.keys(cb).find((k) => k.startsWith("__reactProps$"));
      const props = pk
        ? ((cb as unknown as Record<string, { onChange?: (e: unknown) => void }>)[pk])
        : undefined;
      if (props?.onChange) props.onChange({ target: { checked: true } });
      else cb.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="work-friction-submit"]')!.click();
    });
    assert.equal(workActions.length, 2);
    assert.equal(workActions[1]!.req.action, "redirect");
    assert.equal(workActions[1]!.req.note, "保留旧接口并新增适配器");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Regression (#4): resolveChiefSurfaceViewState stays loading when latestSeq > 0 and messages are empty", () => {
  const readyStateWithUnreadSeq = makeChiefNode({
    supported: true,
    hydration: "ready",
    latestSeq: 5,
    messages: [],
    liveTurn: null,
  });
  assert.equal(
    resolveChiefSurfaceViewState({
      chiefState: readyStateWithUnreadSeq,
      hostOffline: false,
    }),
    "loading",
  );
  const errorStateWithUnreadSeq = makeChiefNode({
    supported: true,
    hydration: "error",
    latestSeq: 5,
    messages: [],
    liveTurn: null,
  });
  assert.equal(
    resolveChiefSurfaceViewState({
      chiefState: errorStateWithUnreadSeq,
      hostOffline: false,
    }),
    "error",
  );
  const genuinelyEmpty = makeChiefNode({
    supported: true,
    hydration: "ready",
    latestSeq: 0,
    messages: [],
    liveTurn: null,
  });
  assert.equal(
    resolveChiefSurfaceViewState({
      chiefState: genuinelyEmpty,
      hostOffline: false,
    }),
    "empty",
  );
});

test("Regression (#3, #7): drawer Esc preserves terminal PTY and chief-card inline input Esc; handleSend forwards queue/steer mode", async () => {
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const baseBridge = createMockBridge("normal");
  const baseSnap = await baseBridge.getSnapshot();
  const sentReqs: Array<Record<string, unknown>> = [];
  let drawerCloseCount = 0;

  const trackedBridge: RendererBridge = {
    ...baseBridge,
    async sendChiefMessage(_nodeId, req) {
      sentReqs.push(req as unknown as Record<string, unknown>);
      return { ok: true };
    },
  };

  const snap: DesktopSnapshot = {
    ...baseSnap,
    chiefByNode: {
      local: makeChiefNode({
        supported: true,
        hydration: "ready",
        status: "running",
        messages: [
          {
            seq: 1,
            id: "wc-esc",
            threadId: "chief-local",
            kind: "work_card",
            role: "system",
            backingSessionId: null,
            backingEventSeq: null,
            turnId: null,
            contentMd: "事项",
            blocks: [],
            meta: { workId: "wrk_chief_ui", title: "测试事项", status: "active" },
            createdAt: "2026-12-25T02:00:00.000Z",
          },
        ],
      }),
    },
  };

  // External terminal PTY element & outside text input
  const termRegion = win.document.createElement("div");
  termRegion.setAttribute("data-focus-region", "terminal");
  const termTextarea = win.document.createElement("textarea");
  termRegion.appendChild(termTextarea);
  win.document.body.appendChild(termRegion);

  const outsideInput = win.document.createElement("input");
  win.document.body.appendChild(outsideInput);

  const renderDrawer = (hasOverlay = false) =>
    act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          { hasOverlay },
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: trackedBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(MetisChiefSurface, {
              snapshot: snap,
              nodeId: "local",
              presentation: "drawer",
              viewportHint: null,
              viewportContextEnabled: false,
              onToggleViewportContext: () => {},
              drawerWidth: 400,
              onChangeDrawerWidth: () => {},
              onExpandToStage: () => {},
              onCloseDrawer: () => {
                drawerCloseCount += 1;
              },
              onOpenWork: () => {},
              onOpenSession: () => {},
            }),
          ),
        ),
      );
    });

  try {
    await renderDrawer(false);

    // 1. Terminal PTY Esc must NOT be swallowed or close drawer
    termTextarea.focus();
    const termEsc = new ChiefMiniEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      termTextarea.dispatchEvent(termEsc);
    });
    assert.equal(drawerCloseCount, 0, "drawer Esc must not close when terminal has focus");
    assert.equal(termEsc.defaultPrevented, false, "drawer Esc must preserve terminal PTY Esc");

    // 2. Outside input Esc must NOT be swallowed or close drawer
    outsideInput.focus();
    const outEsc = new ChiefMiniEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      outsideInput.dispatchEvent(outEsc);
    });
    assert.equal(drawerCloseCount, 0, "drawer Esc must not close when outside input has focus");
    assert.equal(outEsc.defaultPrevented, false);

    // 3. .chief-card-inline-input Esc closes inline redirect form, NOT drawer
    await act(async () => {
      container.querySelector('[data-testid="chief-work-redirect"]')!.click();
    });
    const redirectInput = container.querySelector('[data-testid="chief-work-redirect-input"]')!;
    redirectInput.focus();
    await act(async () => {
      redirectInput.dispatchEvent(
        new ChiefMiniEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    assert.equal(drawerCloseCount, 0, "Esc in .chief-card-inline-input must not close drawer");
    assert.equal(
      container.querySelector('[data-testid="chief-work-redirect-input"]'),
      null,
      "Esc in redirect input must close inline redirect form",
    );

    // 4. kb.hasOverlay blocks drawer Esc
    await renderDrawer(true);
    container.querySelector('[data-testid="chief-stream"]')!.focus();
    await act(async () => {
      win.dispatchEvent(new ChiefMiniEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(drawerCloseCount, 0, "kb.hasOverlay must block drawer Esc");

    // 5. Lightbox / work-drawer backdrop blocks drawer Esc
    await renderDrawer(false);
    const backdrop = win.document.createElement("div");
    backdrop.className = "work-drawer-backdrop";
    win.document.body.appendChild(backdrop);
    await act(async () => {
      win.dispatchEvent(new ChiefMiniEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(drawerCloseCount, 0, ".work-drawer-backdrop must block drawer Esc");
    backdrop.remove();

    // 6. Focus inside .composer-card blurs first without closing drawer; next Esc closes drawer
    const composerCard = container.querySelector(".composer-card")!;
    const composerTa = composerCard.querySelector("textarea") ?? composerCard;
    composerTa.focus();
    await act(async () => {
      win.dispatchEvent(new ChiefMiniEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(drawerCloseCount, 0, "first Esc inside composer must blur, not close drawer");
    await act(async () => {
      win.dispatchEvent(new ChiefMiniEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(drawerCloseCount, 1, "second Esc outside composer closes drawer");

    // 7. handleSend forwards mode: 'queue' | 'steer' and omits mode for 'send'
    const findOnSend = (el: ChiefMiniEl): ((text: string, mode: "send" | "queue" | "steer") => Promise<unknown>) | undefined => {
      const fk = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
      let fiber = fk ? ((el as unknown as Record<string, { memoizedProps?: { onSend?: unknown }; return?: unknown }>)[fk]) : null;
      while (fiber) {
        if (typeof fiber.memoizedProps?.onSend === "function") {
          return fiber.memoizedProps.onSend as (text: string, mode: "send" | "queue" | "steer") => Promise<unknown>;
        }
        fiber = fiber.return as typeof fiber;
      }
      return undefined;
    };
    const onSend = findOnSend(composerCard)!;
    assert.ok(onSend, "expected FloatingComposer onSend prop");
    await act(async () => {
      await onSend("queued msg", "queue");
      await onSend("steered msg", "steer");
      await onSend("normal msg", "send");
    });
    assert.equal(sentReqs.length, 3);
    assert.equal(sentReqs[0]!.mode, "queue");
    assert.equal(sentReqs[1]!.mode, "steer");
    assert.equal("mode" in sentReqs[2]!, false);
  } finally {
    termRegion.remove();
    outsideInput.remove();
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Regression (#8): i, Mod+., and hidden-pane commands on chief stage", async () => {
  const bridge = createMockBridge("normal");
  const snap = await bridge.getSnapshot();
  const chiefCancelCalls: string[] = [];
  const stopSessionCalls: string[] = [];
  let primaryTabChanges: string[] = [];
  let diffToggles = 0;
  let terminalToggles = 0;
  let chiefFocusCount = 0;
  let sessionFocusCount = 0;
  const focusedRegions: string[] = [];

  const trackedBridge: RendererBridge = {
    ...bridge,
    async cancelChief(nodeId) {
      chiefCancelCalls.push(nodeId);
      return { ok: true };
    },
    async stopSession(id) {
      stopSessionCalls.push(id);
    },
  };

  const runningChiefSnap: DesktopSnapshot = {
    ...snap,
    chiefByNode: {
      local: makeChiefNode({ status: "running" }),
    },
  };

  const makeCmds = (opts: {
    canvasMode: "chief" | "session" | "work_ledger";
    activeSession: SessionItem | null;
    snapshot: DesktopSnapshot;
  }) =>
    createDesktopCommands(
      {
        current: {
          bridge: trackedBridge,
          snapshot: opts.snapshot,
          activeSession: opts.activeSession,
          activeNodeId: "local",
          activeWorkspaceId: "metis",
          primaryTab: opts.canvasMode === "work_ledger" ? "work" : "sessions",
          canvasMode: opts.canvasMode,
          sidebarOpen: true,
          diffPanelOpen: false,
          terminalOpen: false,
          composerTextareaRef: {
            current: { focus: () => { sessionFocusCount += 1; } } as unknown as HTMLElement,
          },
          chiefComposerRef: {
            current: { focus: () => { chiefFocusCount += 1; } } as unknown as HTMLElement,
          },
          setPrimaryTab: (t) => { primaryTabChanges.push(t); },
          setSidebarOpen: () => {},
          setDiffPanelOpen: () => { diffToggles += 1; },
          setInspectorTab: () => {},
          setInspectorFullWidth: () => {},
          setTerminalOpen: () => { terminalToggles += 1; },
          toggleCommandPalette: () => {},
          openSettings: () => {},
          toggleSettings: () => {},
          toggleShortcutSheet: () => {},
          focusNextAttention: () => {},
          kb: {
            activeRegion: "stream",
            focusRegion: (r: string) => { focusedRegions.push(r); },
          } as never,
        },
      },
      {
        hasActiveSession: Boolean(opts.activeSession),
        hasActiveGitSession: false,
        isActiveWorktreeSession: false,
        hasThemeToggle: true,
      },
    );

  // 1. On chief stage: `i` focuses chiefComposerRef without switching to sessions
  const chiefCmds = makeCmds({
    canvasMode: "chief",
    activeSession: null,
    snapshot: runningChiefSnap,
  });
  chiefCmds.find((c) => c.id === "input.focus-composer")!.run();
  assert.equal(chiefFocusCount, 1);
  assert.equal(sessionFocusCount, 0);
  assert.deepEqual(primaryTabChanges, []);

  // 2. On chief stage: `Mod+.` calls cancelChief when Chief is running
  const { win, restore } = installChiefMiniDom();
  try {
    void win;
    chiefCmds.find((c) => c.id === "input.quote-selection")!.run();
    assert.deepEqual(chiefCancelCalls, ["local"]);
    assert.deepEqual(stopSessionCalls, []);

    // 3. On chief stage with NO active session: Mod+3, Mod+4, g d, g f, g t are no-ops
    for (const id of [
      "nav.toggle-inspector",
      "nav.toggle-terminal",
      "chord.diff",
      "chord.files",
      "chord.terminal",
    ]) {
      const cmd = chiefCmds.find((c) => c.id === id);
      assert.ok(cmd, `expected command ${id}`);
      cmd.run();
    }
    assert.equal(diffToggles, 0);
    assert.equal(terminalToggles, 0);
    assert.deepEqual(primaryTabChanges, []);

    // 4. On chief stage WITH active session: Mod+3 transitions cleanly to session
    const withSessionCmds = makeCmds({
      canvasMode: "chief",
      activeSession: snap.sessions[0]!,
      snapshot: snap,
    });
    withSessionCmds.find((c) => c.id === "nav.toggle-inspector")!.run();
    assert.deepEqual(primaryTabChanges, ["sessions"]);
    assert.equal(diffToggles, 1);
  } finally {
    restore();
  }
});

test("Regression (Major #3, Major #4, Minor #2): timeline error exits loading, ChiefApprovalCard renders question contentMd & meta.options, and g r respects canvasMode", async () => {
  // 1. Major #3: resolveChiefSurfaceViewState MUST NOT stay loading when chiefState.error is set
  const erroredWithSeq = makeChiefNode({
    supported: true,
    hydration: "error",
    latestSeq: 12,
    messages: [],
    liveTurn: null,
    error: "加载 Metis 对话历史失败",
  });
  assert.equal(
    resolveChiefSurfaceViewState({
      chiefState: erroredWithSeq,
      hostOffline: false,
    }),
    "error",
  );
  const readyFlagButErrored = makeChiefNode({
    supported: true,
    hydration: "ready",
    latestSeq: 12,
    messages: [],
    liveTurn: null,
    error: "加载 Metis 对话历史失败",
  });
  assert.notEqual(
    resolveChiefSurfaceViewState({
      chiefState: readyFlagButErrored,
      hostOffline: false,
    }),
    "loading",
  );

  // 2. Major #4: ChiefApprovalCard renders server-emitted question_request / waiting_question contentMd & meta.options
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseBridge = createMockBridge("normal");
  const snap = await baseBridge.getSnapshot();
  const noLiveSnap: DesktopSnapshot = {
    ...snap,
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
  };
  const questionAnswers: Array<{ id: string; answer: string }> = [];
  const trackedBridge: RendererBridge = {
    ...baseBridge,
    async respondQuestion(id, answer) {
      questionAnswers.push({ id, answer });
      return true;
    },
  };

  try {
    const serverQuestionMsg: ChiefMessageDto = {
      seq: 21,
      id: "srv-waiting-q",
      threadId: "chief-local",
      kind: "approval_card",
      role: "system",
      backingSessionId: "ses-chief-hidden-2",
      backingEventSeq: null,
      turnId: null,
      contentMd: "请问本次迁移要沿用旧表结构，还是新建版本表？",
      blocks: [],
      meta: {
        requestId: "req-wq-1",
        mode: "select",
        options: [
          "沿用旧表结构",
          { key: "2", label: "新建版本表", detail: "支持无损回滚" },
        ],
        level: "L3",
      },
      createdAt: "2026-12-25T02:40:00.000Z",
    };

    const renderQuestion = (msg: ChiefMessageDto) =>
      act(async () => {
        root.render(
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(
              MetisBridgeContext.Provider,
              { value: { bridge: trackedBridge, snapshot: noLiveSnap, theme: "dark", setTheme: () => {} } },
              React.createElement(ChiefApprovalCard, {
                key: msg.id,
                msg,
                snapshot: noLiveSnap,
                nodeId: "local",
                hostOffline: false,
                resolvedIds: new Set(),
                resolvedLabels: new Map(),
                seenLivePendingIds: new Set(),
                onMarkSeenLivePending: () => {},
                onMarkResolved: () => {},
                onOpenSession: () => {},
                onOpenWork: () => {},
              }),
            ),
          ),
        );
      });

    await renderQuestion(serverQuestionMsg);
    const promptEl = container.querySelector('[data-testid="chief-question-prompt"]');
    assert.ok(promptEl, "server-emitted question card must render msg.contentMd");
    assert.ok(promptEl.textContent.includes("请问本次迁移要沿用旧表结构"));
    const optBtns = container.querySelectorAll('[data-testid="chief-question-option"]');
    assert.equal(optBtns.length, 2, "must render selectable option buttons from meta.options");
    assert.ok(optBtns[0]!.textContent.includes("沿用旧表结构"));
    assert.ok(optBtns[1]!.textContent.includes("新建版本表"));
    assert.ok(optBtns[1]!.textContent.includes("支持无损回滚"));

    await act(async () => {
      optBtns[1]!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="chief-question-submit"]')!.click();
    });
    assert.deepEqual(questionAnswers, [{ id: "req-wq-1", answer: "新建版本表" }]);

    // 3. Minor #2: g r (chord.artifacts) guards canvasMode !== "session"
    const primaryTabChanges: string[] = [];
    const inspectorTabs: string[] = [];
    let diffToggles = 0;
    const makeArtifactCmds = (activeSession: SessionItem | null) =>
      createDesktopCommands(
        {
          current: {
            bridge: trackedBridge,
            snapshot: snap,
            activeSession,
            activeNodeId: "local",
            activeWorkspaceId: "metis",
            primaryTab: "sessions",
            canvasMode: "chief",
            sidebarOpen: true,
            diffPanelOpen: false,
            terminalOpen: false,
            composerTextareaRef: { current: null },
            setPrimaryTab: (t) => { primaryTabChanges.push(t); },
            setSidebarOpen: () => {},
            setDiffPanelOpen: () => { diffToggles += 1; },
            setInspectorTab: (t) => { inspectorTabs.push(t); },
            setInspectorFullWidth: () => {},
            setTerminalOpen: () => {},
            toggleCommandPalette: () => {},
            openSettings: () => {},
            toggleSettings: () => {},
            toggleShortcutSheet: () => {},
            focusNextAttention: () => {},
            kb: { activeRegion: "stream", focusRegion: () => {} } as never,
          },
        },
        {
          hasActiveSession: Boolean(activeSession),
          hasActiveGitSession: false,
          isActiveWorktreeSession: false,
          hasActiveArtifacts: true,
          hasThemeToggle: true,
        },
      );

    const noSessionGr = makeArtifactCmds(null).find((c) => c.id === "chord.artifacts")!;
    assert.ok(noSessionGr);
    noSessionGr.run();
    assert.equal(diffToggles, 0);
    assert.deepEqual(inspectorTabs, []);
    assert.deepEqual(primaryTabChanges, []);

    const sessionWithArtifact: SessionItem = {
      ...snap.sessions[0]!,
      artifactCount: 1,
    };
    const withSessionGr = makeArtifactCmds(sessionWithArtifact).find(
      (c) => c.id === "chord.artifacts",
    )!;
    withSessionGr.run();
    assert.deepEqual(primaryTabChanges, ["sessions"]);
    assert.deepEqual(inspectorTabs, ["artifacts"]);
    assert.equal(diffToggles, 1);

    // Final Minor: g r on chief canvas when artifacts panel was previously open + focused MUST keep it open (never toggle off)
    primaryTabChanges.length = 0;
    inspectorTabs.length = 0;
    const diffOpenValues: boolean[] = [];
    const openFocusedGr = createDesktopCommands(
      {
        current: {
          bridge: trackedBridge,
          snapshot: snap,
          activeSession: sessionWithArtifact,
          activeNodeId: "local",
          activeWorkspaceId: "metis",
          primaryTab: "sessions",
          canvasMode: "chief",
          sidebarOpen: true,
          diffPanelOpen: true,
          inspectorTab: "artifacts",
          terminalOpen: false,
          composerTextareaRef: { current: null },
          setPrimaryTab: (t) => { primaryTabChanges.push(t); },
          setSidebarOpen: () => {},
          setDiffPanelOpen: (v) => {
            diffOpenValues.push(typeof v === "function" ? v(true) : v);
          },
          setInspectorTab: (t) => { inspectorTabs.push(t); },
          setInspectorFullWidth: () => {},
          setTerminalOpen: () => {},
          toggleCommandPalette: () => {},
          openSettings: () => {},
          toggleSettings: () => {},
          toggleShortcutSheet: () => {},
          focusNextAttention: () => {},
          kb: { activeRegion: "inspector", focusRegion: () => {} } as never,
        },
      },
      {
        hasActiveSession: true,
        hasActiveGitSession: false,
        isActiveWorktreeSession: false,
        hasActiveArtifacts: true,
        hasThemeToggle: true,
      },
    ).find((c) => c.id === "chord.artifacts")!;
    openFocusedGr.run();
    assert.deepEqual(primaryTabChanges, ["sessions"]);
    assert.deepEqual(inspectorTabs, ["artifacts"]);
    assert.deepEqual(diffOpenValues, [true]);

    // Final Major: resolveChiefSurfaceViewState returns "error" when error + latestSeq > 0 even if status === "idle" and hydration === "ready"
    assert.equal(
      resolveChiefSurfaceViewState({
        chiefState: makeChiefNode({
          supported: true,
          hydration: "ready",
          status: "idle",
          latestSeq: 7,
          messages: [],
          liveTurn: null,
          error: "state failed",
        }),
        hostOffline: false,
      }),
      "error",
    );

    // Optional hardening: ChiefApprovalCard recognizes meta.questionId even without meta.mode
    await renderQuestion({
      seq: 22,
      id: "srv-qid-only",
      threadId: "chief-local",
      kind: "approval_card",
      role: "system",
      backingSessionId: "ses-chief-hidden-2",
      backingEventSeq: null,
      turnId: null,
      contentMd: "请补充目标分支名称",
      blocks: [],
      meta: {
        questionId: "q-id-only-1",
        level: "L3",
      },
      createdAt: "2026-12-25T02:45:00.000Z",
    });
    assert.equal(
      container.querySelector('[data-testid="chief-approval-card"]')!.getAttribute("data-card-subtype"),
      "question",
    );
    assert.ok(
      container.querySelector('[data-testid="chief-question-prompt"]')!.textContent.includes("请补充目标分支名称"),
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("MetisChiefSurface renders queuedMessages in composer-queue-bar and invokes bridge.removeQueuedMessage on click", async () => {
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseBridge = createMockBridge("normal");
  const snap = buildFixtureSnapshot("normal");
  const baseChief = snap.chiefByNode!.local!;
  const backingSid = baseChief.thread?.activeSessionId ?? "acp-agy-chief-backing";
  const queuedSnap: DesktopSnapshot = {
    ...snap,
    chiefByNode: {
      ...snap.chiefByNode,
      local: {
        ...baseChief,
        status: "running",
        thread: baseChief.thread
          ? { ...baseChief.thread, activeSessionId: backingSid, activeProvider: "acp:agy" }
          : null,
        queuedMessages: [
          {
            id: "chief-q-1",
            text: "请在本轮结束后整理总结",
            queue: "queue",
            createdAtMs: 1_700_000_000_000,
          },
        ],
      },
    },
  };

  const removedCalls: Array<{ sessionId: string; itemId: string }> = [];
  const trackedBridge: RendererBridge = {
    ...baseBridge,
    async removeQueuedMessage(sessionId, itemId) {
      removedCalls.push({ sessionId, itemId });
      return true;
    },
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: trackedBridge, snapshot: queuedSnap, theme: "dark", setTheme: () => {} } },
            React.createElement(MetisChiefSurface, {
              snapshot: queuedSnap,
              nodeId: "local",
              presentation: "stage",
              viewportHint: null,
              viewportContextEnabled: false,
              onToggleViewportContext: () => {},
              drawerWidth: 400,
              onChangeDrawerWidth: () => {},
              onExpandToStage: () => {},
              onCloseDrawer: () => {},
              onOpenWork: () => {},
              onOpenSession: () => {},
            }),
          ),
        ),
      );
    });

    const queueBar = container.querySelector('[data-testid="composer-queue-bar"]');
    assert.ok(queueBar, "MetisChiefSurface must render composer-queue-bar when queuedMessages exist");
    assert.ok(queueBar.textContent.includes("已排队 1 条"));
    assert.ok(queueBar.textContent.includes("请在本轮结束后整理总结"));

    const removeBtn = queueBar.querySelector(".composer-queue-remove") as unknown as {
      click(): void;
    } | null;
    assert.ok(removeBtn, "expected queue remove button");
    await act(async () => {
      removeBtn.click();
    });
    assert.deepEqual(removedCalls, [{ sessionId: backingSid, itemId: "chief-q-1" }]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("FloatingComposer gates queue/steer labels and disabled state on engine canQueue/canSteer (no fake Steer on ACP)", async () => {
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseSnap = buildFixtureSnapshot("normal");
  const baseSession: SessionItem = {
    ...baseSnap.sessions[0]!,
    status: "running",
    isDraft: false,
  };
  const activeModels = baseSnap.modelCatalogByNode.local ?? [];
  const sentCalls: Array<{ text: string; mode: string }> = [];

  const renderComposer = async (session: SessionItem, nonce: number) => {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(FloatingComposer, {
            key: `${session.id}-${nonce}`,
            session,
            disabled: false,
            isLiveMode: true,
            modelsLoaded: true,
            hostOnline: true,
            onSend: (text, mode) => {
              sentCalls.push({ text, mode });
              return { ok: true };
            },
            onStop: () => {},
            activeModels,
            activeProvider: session.provider,
            draftOverride: { text: "pending follow-up", nonce },
          }),
        ),
      );
    });
    const buttons = [...container.querySelectorAll("button.composer-action-btn")];
    const submitBtn = buttons.find((b) => !b.className.includes("btn-danger")) ?? null;
    return {
      submitBtn,
      title: submitBtn?.getAttribute("title") ?? "",
      label: submitBtn?.textContent?.trim() ?? "",
      disabled: submitBtn ? Boolean((submitBtn as unknown as { disabled?: boolean }).disabled) : false,
    };
  };

  try {
    // 1. ACP running session (canQueue=true, canSteer=false) -> truthful queue only, zero fake Steer
    const acp = await renderComposer(
      {
        ...baseSession,
        id: "acp-agy-live-1",
        provider: "acp:agy",
        model: "gemini-4-hydrogen",
        capabilities: {
          supportsQueue: true,
          supportsSteer: false,
        },
      },
      1,
    );
    assert.ok(acp.submitBtn, "ACP running composer with draft text should render submit button");
    assert.equal(acp.label, "排队");
    assert.equal(acp.disabled, false);
    assert.ok(acp.title.includes("加入排队"), `expected queue title, got: ${acp.title}`);
    assert.equal(acp.title.includes("Steer"), false, "ACP must NOT advertise fake Steer UI");
    await act(async () => {
      (acp.submitBtn as unknown as { click(): void }).click();
    });
    assert.deepEqual(sentCalls, [{ text: "pending follow-up", mode: "queue" }]);

    // 2. DSH running session (canQueue=true, canSteer=true) -> advertises both queue and Steer
    const dsh = await renderComposer(
      {
        ...baseSession,
        id: "dsh-live-1",
        provider: "openai",
        model: "gpt-5.4-codex",
        capabilities: {
          supportsQueue: true,
          supportsSteer: true,
        },
      },
      2,
    );
    assert.ok(dsh.submitBtn);
    assert.equal(dsh.label, "排队");
    assert.equal(dsh.disabled, false);
    assert.ok(dsh.title.includes("Enter 排队"));
    assert.ok(dsh.title.includes("Steer"));

    // 3. Unsupported engine (canQueue=false, canSteer=false) -> disabled submit button, zero fake queue/Steer copy
    const unsupported = await renderComposer(
      {
        ...baseSession,
        id: "acp-legacy-1",
        provider: "acp:agy",
        model: "gemini-4-hydrogen",
        capabilities: {
          supportsQueue: false,
          supportsSteer: false,
        },
      },
      3,
    );
    assert.ok(unsupported.submitBtn);
    assert.equal(unsupported.disabled, true, "unsupported engine must disable submit while running");
    assert.equal(unsupported.label, "发送");
    assert.equal(unsupported.title.includes("Steer"), false);
    assert.ok(unsupported.title.includes("暂不支持排队或插话"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("MetisChiefSurface streaming thinking UI: single clean 正在整理思路… line with inline non-line-taking toggle (default collapsed), zero duplicate 思考中…", async () => {
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseBridge = createMockBridge("normal");
  const baseSnap = buildFixtureSnapshot("normal");

  const makeLiveSnap = (opts: {
    readonly turnId: string;
    readonly contentMd: string;
    readonly thinking?: string;
    readonly status?: "running" | "rolling_over";
  }): DesktopSnapshot => ({
    ...baseSnap,
    chiefByNode: {
      ...baseSnap.chiefByNode,
      local: makeChiefNode({
        status: opts.status ?? "running",
        liveTurn: {
          turnId: opts.turnId,
          status: opts.status ?? "running",
          contentMd: opts.contentMd,
          ...(opts.thinking !== undefined ? { thinking: opts.thinking } : {}),
          blocks: [],
          startedAt: "2026-12-25T02:50:00.000Z",
          updatedAt: "2026-12-25T02:50:02.000Z",
        },
      }),
    },
  });

  const renderSurface = async (snap: DesktopSnapshot) => {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: baseBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(MetisChiefSurface, {
              snapshot: snap,
              nodeId: "local",
              presentation: "stage",
              viewportHint: null,
              viewportContextEnabled: false,
              onToggleViewportContext: () => {},
              drawerWidth: 400,
              onChangeDrawerWidth: () => {},
              onExpandToStage: () => {},
              onCloseDrawer: () => {},
              onOpenWork: () => {},
              onOpenSession: () => {},
            }),
          ),
        ),
      );
    });
  };

  try {
    // 1. Streaming with thinking present & empty contentMd:
    //    - NO header "思考中…" badge
    //    - NO stacked ReasoningBlockView (data-testid="reasoning-block")
    //    - ONE single chief-live-status row with "正在整理思路…" and inline toggle button (default collapsed)
    const thinkingSnap = makeLiveSnap({
      turnId: "turn-think-1",
      contentMd: "",
      thinking: "先核对子代理会话列表，再检查轮询链路。",
    });
    await renderSurface(thinkingSnap);

    assert.equal(
      container.querySelector('[data-testid="chief-status-running"]'),
      null,
      "header must not render duplicate 思考中… badge while streaming",
    );
    assert.equal(
      container.textContent.includes("思考中…"),
      false,
      "must not render duplicate 思考中… text anywhere in Chief surface during live turn",
    );
    assert.equal(
      container.querySelector('[data-testid="reasoning-block"]'),
      null,
      "must not render stacked ReasoningBlockView above 正在整理思路…",
    );

    const statusRow = container.querySelector('[data-testid="chief-live-status"]');
    assert.ok(statusRow, "expected single chief-live-status row");
    assert.ok(statusRow.textContent.includes("正在整理思路…"));

    const toggleBtn = statusRow.querySelector(
      '[data-testid="chief-live-thinking-toggle"]',
    );
    assert.ok(
      toggleBtn,
      "thinking toggle must sit inline inside chief-live-status without taking an extra row",
    );
    assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
    assert.equal(
      toggleBtn.getAttribute("aria-controls"),
      null,
      "collapsed toggle must not emit a dangling aria-controls reference",
    );
    assert.ok(toggleBtn.textContent.includes("查看思路"));
    assert.equal(
      container.querySelector('[data-testid="chief-live-thinking-content"]'),
      null,
      "thinking content must be collapsed by default",
    );
    assert.equal(
      container.textContent.includes("先核对子代理会话列表"),
      false,
    );

    // 2. Clicking the inline toggle reveals the thinking content cleanly
    await act(async () => {
      toggleBtn.click();
    });
    const toggleBtnOpen = container.querySelector(
      '[data-testid="chief-live-thinking-toggle"]',
    )!;
    assert.equal(toggleBtnOpen.getAttribute("aria-expanded"), "true");
    assert.ok(toggleBtnOpen.textContent.includes("收起思路"));
    const thinkingPanel = container.querySelector(
      '[data-testid="chief-live-thinking-content"]',
    );
    assert.ok(thinkingPanel, "clicking toggle must reveal thinking content panel");
    assert.equal(
      toggleBtnOpen.getAttribute("aria-controls"),
      thinkingPanel.getAttribute("id"),
      "expanded toggle aria-controls must match mounted thinking panel id",
    );
    assert.ok(
      thinkingPanel.textContent.includes("先核对子代理会话列表，再检查轮询链路。"),
    );

    // 2b. When contentMd arrives while thinking is open, panel remains readable and collapsible via head toggle
    await renderSurface(
      makeLiveSnap({
        turnId: "turn-think-1",
        contentMd: "已完成链路排查，结论如下。",
        thinking: "先核对子代理会话列表，再检查轮询链路。",
      }),
    );
    assert.ok(
      container.querySelector('[data-testid="chief-live-thinking-content"]'),
      "already-opened thinking panel must stay visible when contentMd starts streaming",
    );
    assert.ok(container.textContent.includes("已完成链路排查，结论如下。"));
    await act(async () => {
      container
        .querySelector('[data-testid="chief-live-thinking-toggle"]')!
        .click();
    });
    assert.equal(
      container.querySelector('[data-testid="chief-live-thinking-content"]'),
      null,
      "clicking head toggle collapses thinking panel during contentMd streaming",
    );

    // 3. Whitespace-only contentMd still displays clean 正在整理思路… + inline toggle (never blank MarkdownBody)
    await renderSurface(
      makeLiveSnap({
        turnId: "turn-ws-1",
        contentMd: "  \n\n  ",
        thinking: "跳过前导空行继续整理思路",
      }),
    );
    const wsStatusRow = container.querySelector('[data-testid="chief-live-status"]');
    assert.ok(wsStatusRow && wsStatusRow.textContent.includes("正在整理思路…"));
    assert.ok(
      wsStatusRow.querySelector('[data-testid="chief-live-thinking-toggle"]'),
    );

    // 4. status==="running" with liveTurn===null still renders clean 正在整理思路… (no header 思考中…)
    await renderSurface({
      ...baseSnap,
      chiefByNode: {
        ...baseSnap.chiefByNode,
        local: makeChiefNode({
          status: "running",
          liveTurn: null,
        }),
      },
    });
    assert.equal(
      container.querySelector('[data-testid="chief-status-running"]'),
      null,
    );
    assert.ok(
      container
        .querySelector('[data-testid="chief-live-status"]')!
        .textContent.includes("正在整理思路…"),
    );

    // 5. Empty thinking renders clean 正在整理思路… with no dead toggle button
    await renderSurface(
      makeLiveSnap({
        turnId: "turn-no-think",
        contentMd: "",
        thinking: "   ",
      }),
    );
    assert.ok(
      container
        .querySelector('[data-testid="chief-live-status"]')!
        .textContent.includes("正在整理思路…"),
    );
    assert.equal(
      container.querySelector('[data-testid="chief-live-thinking-toggle"]'),
      null,
    );

    // 6. Expanding turn A then switching to new turn B resets thinking to collapsed by default
    await renderSurface(
      makeLiveSnap({
        turnId: "turn-reset-a",
        contentMd: "",
        thinking: "轮次 A 的思考",
      }),
    );
    await act(async () => {
      container
        .querySelector('[data-testid="chief-live-thinking-toggle"]')!
        .click();
    });
    assert.ok(container.querySelector('[data-testid="chief-live-thinking-content"]'));

    await renderSurface(
      makeLiveSnap({
        turnId: "turn-reset-b",
        contentMd: "",
        thinking: "轮次 B 的思考",
      }),
    );
    assert.equal(
      container.querySelector('[data-testid="chief-live-thinking-content"]'),
      null,
      "new live turn must reset thinking panel to collapsed by default",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Integration: ChiefDelegationCard & active chip -> selectSession -> ConversationPane hydrates unhydrated acp-agy-* child, streams live, handles error & returns to Metis", async () => {
  const { win, restore } = installChiefMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  let streamListener: ((batch: unknown) => void) | undefined;
  let resolveSessionsDeferred:
    | ((res: { ok: true; data: { sessions: HostSessionSummary[] } }) => void)
    | null = null;
  let deferNextSessionsCall = false;
  let eventPollsForChild1 = 0;
  let eventPollsForChildErr = 0;

  const child1Id = "acp-agy-delegated-live-1";
  const childErrId = "acp-agy-delegated-missing-err";
  const otherSession: HostSessionSummary = {
    sessionId: "ses-unrelated-1",
    protocol: "dsh",
    engineId: "dsh",
    cwd: "/home/dev/metis",
    title: "其他日常会话",
    state: "idle",
    createdAtMs: 1_700_000_000_000,
    lastActivityMs: 1_700_000_000_500,
  };
  const child1Summary = (
    state: HostSessionSummary["state"],
  ): HostSessionSummary => ({
    sessionId: child1Id,
    protocol: "acp",
    engineId: "acp:agy",
    engineDisplayName: "Agy",
    cwd: "/home/dev/metis",
    title: "排查 Chief 委派过程可见性",
    state,
    origin: "subagent",
    parentSessionId: "ses-chief-hidden",
    delegatedByChief: true,
    subagentMode: "continuable",
    roleId: "worker",
    roleName: "执行子代理",
    createdAtMs: 1_700_000_001_000,
    lastActivityMs: 1_700_000_002_000,
  });

  const api: ElectronDesktopApi = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-int-1",
          publicKeyPem: "pk-int-1",
          hubConnected: false,
          nodes: [
            {
              id: "local",
              name: "Local",
              kind: "local-private",
              status: "online",
            },
          ],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          workspaces: [{ id: "ws-1", title: "metis", path: "/home/dev/metis" }],
        },
      }),
    },
    runtime: {
      sessions: async () => {
        if (deferNextSessionsCall) {
          deferNextSessionsCall = false;
          return await new Promise((resolve) => {
            resolveSessionsDeferred = resolve;
          });
        }
        return {
          ok: true,
          data: { sessions: [otherSession] },
        };
      },
      sessionEvents: async (req) => {
        if (req.sessionId === child1Id) {
          eventPollsForChild1 += 1;
          if (eventPollsForChild1 === 1) {
            return {
              ok: true,
              data: {
                sessionId: child1Id,
                protocol: "acp",
                state: "running",
                lastSeq: 1,
                hasMore: false,
                events: [
                  {
                    seq: 1,
                    sessionId: child1Id,
                    protocol: "acp",
                    kind: "assistant_delta",
                    timestampMs: 1_700_000_003_000,
                    messageId: "m-del-1",
                    text: "正在实时追踪子代理输出…",
                  },
                ],
                session: child1Summary("running"),
              } satisfies HostSessionEventsResponse,
            };
          }
          return {
            ok: true,
            data: {
              sessionId: child1Id,
              protocol: "acp",
              state: "idle",
              lastSeq: 2,
              hasMore: false,
              events: [
                {
                  seq: 2,
                  sessionId: child1Id,
                  protocol: "acp",
                  kind: "assistant_delta",
                  timestampMs: 1_700_000_004_000,
                  messageId: "m-del-1",
                  text: "\n已收口验证结论。",
                },
              ],
              session: child1Summary("idle"),
            } satisfies HostSessionEventsResponse,
          };
        }
        if (req.sessionId === childErrId) {
          eventPollsForChildErr += 1;
          return {
            ok: false,
            code: "SESSION_NOT_FOUND",
            error: "子代理会话记录已失效",
          };
        }
        return {
          ok: true,
          data: {
            sessionId: req.sessionId,
            protocol: "acp",
            state: "idle",
            lastSeq: 0,
            hasMore: false,
            events: [],
          } satisfies HostSessionEventsResponse,
        };
      },
    },
    models: {
      list: async () => ({ ok: true, data: [] }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      discover: async () => ({ ok: true, data: [] }),
      select: async () => ({ ok: true, data: {} }),
    },
    settings: {
      describe: async () => ({ ok: true, data: {} }),
      update: async () => ({ ok: true, data: {} }),
      mutate: async () => ({ ok: true, data: {} }),
    },
    mcp: { status: async () => ({ ok: true, data: [] }) },
    chief: {
      state: async () => ({
        ok: true,
        data: {
          ok: true,
          supported: true,
          thread: {
            id: "chief-local",
            activeSessionId: "ses-chief-hidden",
            activeEngine: "acp",
            activeProvider: "acp:agy",
            activeModel: "gemini-4-hydrogen",
            activeEffort: "high",
            memorySnapshot: {
              schemaVersion: 1,
              userPreferences: [],
              activeDecisions: [],
              openThreads: [],
              recentRolloverDigest: "",
            },
            memoryUpdatedAt: "2026-12-25T02:00:00.000Z",
            memoryCoveredSeq: 1,
            contextWatermark: 0.1,
            rolloverCount: 0,
            lastWorkEventSeq: 1,
            lastWsCatalogHash: "ws-1",
            revision: 1,
            createdAt: "2026-12-25T02:00:00.000Z",
            updatedAt: "2026-12-25T02:00:00.000Z",
          },
          status: "idle",
          activeDelegations: [
            {
              childSessionId: child1Id,
              roleId: "worker",
              roleName: "执行子代理",
              title: "排查 Chief 委派过程可见性",
              workspace: "metis",
              status: "running",
            },
            {
              childSessionId: childErrId,
              roleId: "worker",
              roleName: "执行子代理",
              title: "失效子代理测试",
              workspace: "metis",
              status: "running",
            },
          ],
          pendingAttentionCount: 0,
          latestSeq: 2,
        },
      }),
      timeline: async () => ({
        ok: true,
        data: {
          ok: true,
          threadId: "chief-local",
          messages: [
            {
              seq: 1,
              id: "cm-del-1",
              threadId: "chief-local",
              kind: "delegation_card",
              role: "system",
              backingSessionId: "ses-chief-hidden",
              backingEventSeq: 1,
              turnId: null,
              contentMd: "排查 Chief 委派过程可见性",
              blocks: [],
              meta: {
                childSessionId: child1Id,
                roleName: "执行子代理",
                title: "排查 Chief 委派过程可见性",
                workspace: "metis",
                status: "running",
              },
              createdAt: "2026-12-25T02:50:00.000Z",
            },
          ],
          hasMoreBefore: false,
          latestSeq: 1,
          liveTurn: null,
          status: "idle",
        },
      }),
      send: async () => ({ ok: false, error: "unused" }),
      config: async () => ({ ok: false, error: "unused" }),
      cancel: async () => ({ ok: false, error: "unused" }),
      events: async () => await new Promise(() => {}),
      memoryGet: async () => ({ ok: false, error: "unused" }),
      memoryUpdate: async () => ({ ok: false, error: "unused" }),
      rollover: async () => ({ ok: false, error: "unused" }),
    },
    stream: {
      onBatch: (listener) => {
        streamListener = listener;
        return () => {
          streamListener = undefined;
        };
      },
    },
  };

  const bridge = createElectronBridge(api, {
    activePollIntervalMs: 10,
    longPollWaitMs: 10,
    errorBackoffScheduleMs: [5, 10],
  });

  function LiveBridgeHarness() {
    const [snap, setSnap] = React.useState<DesktopSnapshot | null>(null);
    React.useEffect(() => {
      let alive = true;
      void bridge.getSnapshot().then((s) => {
        if (alive) setSnap(s);
      });
      const unsub = bridge.subscribe((next) => {
        if (alive) setSnap(next);
      });
      return () => {
        alive = false;
        unsub();
      };
    }, []);
    if (!snap) return null;
    return React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
      React.createElement(App),
    );
  }

  const waitUntil = async (fn: () => boolean, timeoutMs = 1_500) => {
    const deadline = Date.now() + timeoutMs;
    while (!fn()) {
      if (Date.now() > deadline) {
        throw new Error("timed out waiting for UI condition");
      }
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
    }
  };

  try {
    await act(async () => {
      root.render(React.createElement(LiveBridgeHarness));
    });

    // Wait for Chief stage & delegation card to render (child1Id is NOT in snapshot.sessions yet!)
    await waitUntil(() =>
      Boolean(container.querySelector('[data-testid="chief-delegation-open"]')),
    );
    const snapBeforeClick = await bridge.getSnapshot();
    assert.equal(
      snapBeforeClick.sessions.some((s) => s.id === child1Id),
      false,
      "precondition: child1Id must start unhydrated in state.sessions",
    );

    // 1. Click "查看过程 >" while runtime:sessions is deferred -> MUST show loading state (NEVER workspace-landing!)
    deferNextSessionsCall = true;
    await act(async () => {
      container.querySelector('[data-testid="chief-delegation-open"]')!.click();
    });
    await waitUntil(() =>
      Boolean(container.querySelector('[data-testid="session-loading-canvas"]')),
    );
    assert.equal(
      container.querySelector('[data-testid="workspace-landing"]'),
      null,
      "clicking 查看过程 > on unhydrated child must NEVER fall through to workspace-landing",
    );
    assert.ok(
      container
        .querySelector('[data-testid="session-loading-canvas"]')!
        .textContent.includes("排查 Chief 委派过程可见性"),
    );
    assert.ok(
      container.querySelector('[data-testid="subagent-instrument-back-btn"]'),
      "loading view for Chief-delegated child must still offer 返回 Metis",
    );

    // 2. Resolve deferred runtime:sessions -> hydrates child1Id into state.sessions and streams live across multiple polls!
    const resolveSess = resolveSessionsDeferred;
    assert.ok(resolveSess, "expected selectSession to trigger runtime:sessions hydration");
    resolveSessionsDeferred = null;
    await act(async () => {
      resolveSess({
        ok: true,
        data: { sessions: [otherSession, child1Summary("running")] },
      });
    });

    await waitUntil(
      () =>
        eventPollsForChild1 >= 2 &&
        container.textContent.includes("正在实时追踪子代理输出") &&
        container.textContent.includes("已收口验证结论"),
    );
    assert.equal(container.querySelector('[data-testid="workspace-landing"]'), null);
    assert.ok(
      container.querySelector('[data-testid="subagent-instrument-bar"]'),
      "hydrated delegated child must render SubagentInstrumentBar",
    );
    const backBtn = container.querySelector(
      '[data-testid="subagent-instrument-back-btn"]',
    );
    assert.ok(backBtn && backBtn.textContent.includes("返回 Metis"));

    // 3. Return back to Metis Chief stage smoothly via chiefJumpStack
    await act(async () => {
      backBtn!.click();
    });
    await waitUntil(
      () =>
        container
          .querySelector('[data-chief-surface="true"]')
          ?.getAttribute("data-presentation") === "stage",
    );

    // 4. Click bottom "进行中" chip for childErrId (fails hydration & sessionEvents) -> shows truthful error + 返回 Metis (NEVER workspace-landing!)
    const chips = [
      ...container.querySelectorAll(
        '[data-testid="chief-active-delegations"] .chief-delegation-chip',
      ),
    ];
    const errChip = chips.find((el) => el.textContent.includes("失效子代理测试"));
    assert.ok(errChip, "expected bottom 进行中 chip for childErrId");
    await act(async () => {
      errChip!.click();
    });
    await waitUntil(() =>
      Boolean(container.querySelector('[data-testid="session-error-banner"]')),
    );
    assert.equal(container.querySelector('[data-testid="workspace-landing"]'), null);
    assert.ok(
      container
        .querySelector('[data-testid="session-error-banner"]')!
        .textContent.includes("子代理会话记录已失效"),
    );
    assert.ok(
      container.querySelector('[data-testid="session-error-retry-btn"]'),
    );
    assert.ok(
      container
        .querySelector('[data-testid="subagent-instrument-back-btn"]')!
        .textContent.includes("返回 Metis"),
    );
    // Verify permanent SESSION_NOT_FOUND stops polling cleanly (no 404 retry leak!)
    assert.equal(eventPollsForChildErr, 1);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    assert.equal(
      eventPollsForChildErr,
      1,
      "SESSION_NOT_FOUND must not spin in background retry polling",
    );

    // Clicking retry clears stale error immediately into loading skeleton, then surfaces honest result
    deferNextSessionsCall = true;
    await act(async () => {
      container.querySelector('[data-testid="session-error-retry-btn"]')!.click();
    });
    await waitUntil(() =>
      Boolean(container.querySelector('[data-testid="session-loading-canvas"]')),
    );
    assert.equal(
      container.querySelector('[data-testid="session-error-banner"]'),
      null,
      "clicking Retry must clear previous error and display loading feedback",
    );
    const resolveRetrySess = resolveSessionsDeferred;
    assert.ok(resolveRetrySess);
    resolveSessionsDeferred = null;
    await act(async () => {
      resolveRetrySess({ ok: true, data: { sessions: [otherSession] } });
    });
    await waitUntil(() =>
      Boolean(container.querySelector('[data-testid="session-error-banner"]')),
    );
    assert.equal(eventPollsForChildErr, 2);
  } finally {
    streamListener?.({
      seq: 99,
      flushedAt: Date.now(),
      events: [
        {
          type: "workbench:snapshot",
          timestamp: Date.now(),
          payload: {
            deviceId: "dev-int-1",
            publicKeyPem: "pk-int-1",
            hubConnected: false,
            nodes: [
              {
                id: "local",
                name: "Local",
                kind: "local-private",
                status: "offline",
              },
            ],
          },
        },
      ],
    });
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});
