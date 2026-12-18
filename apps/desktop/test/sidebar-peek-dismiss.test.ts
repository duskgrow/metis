import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type {
  DesktopSnapshot,
  HostNode,
  SessionItem,
} from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".css") && context.parentURL?.includes("/renderer/")) {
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

// ---------------------------------------------------------------------------
// Minimal in-process DOM + fake timers harness for react-dom/client in Node.
// Keeps zero extra dependencies and restores all globals on teardown.
// ---------------------------------------------------------------------------

interface ListenerRecord {
  fn: (event: MiniEvent) => void;
  capture: boolean;
}

class MiniEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  defaultPrevented = false;
  cancelBubble = false;
  target: MiniEventTarget | null = null;
  currentTarget: MiniEventTarget | null = null;
  relatedTarget: MiniEventTarget | null = null;
  eventPhase = 0;
  timeStamp = Date.now();
  isTrusted = true;
  altKey = false;
  ctrlKey = false;
  metaKey = false;
  shiftKey = false;
  key = "";
  code = "";
  keyCode = 0;
  isComposing = false;
  clientX = 0;
  clientY = 0;
  button = 0;
  buttons = 0;

  constructor(
    type: string,
    init: {
      bubbles?: boolean;
      cancelable?: boolean;
      relatedTarget?: MiniEventTarget | null;
      altKey?: boolean;
      key?: string;
      code?: string;
      clientX?: number;
      clientY?: number;
    } = {},
  ) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.relatedTarget = init.relatedTarget ?? null;
    this.altKey = Boolean(init.altKey);
    this.key = init.key ?? "";
    this.code = init.code ?? "";
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.cancelBubble = true;
  }

  stopImmediatePropagation(): void {
    this.cancelBubble = true;
  }
}

class MiniEventTarget {
  private readonly listeners = new Map<string, ListenerRecord[]>();

  addEventListener(
    type: string,
    fn: ((event: MiniEvent) => void) | null,
    options?: boolean | { capture?: boolean },
  ): void {
    if (!fn) return;
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    if (list.some((r) => r.fn === fn && r.capture === capture)) return;
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    fn: ((event: MiniEvent) => void) | null,
    options?: boolean | { capture?: boolean },
  ): void {
    if (!fn) return;
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const next = list.filter((r) => !(r.fn === fn && r.capture === capture));
    if (next.length === 0) this.listeners.delete(type);
    else this.listeners.set(type, next);
  }

  protected invokeListeners(event: MiniEvent, capture: boolean): void {
    const list = this.listeners.get(event.type);
    if (!list) return;
    for (const rec of [...list]) {
      if (rec.capture !== capture) continue;
      event.currentTarget = this;
      rec.fn.call(this, event);
    }
  }

  protected getEventParent(): MiniEventTarget | null {
    return null;
  }

  dispatchEvent(event: MiniEvent): boolean {
    event.target = this;
    const path: MiniEventTarget[] = [];
    let cur: MiniEventTarget | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.getEventParent();
    }
    // Capture phase (outermost -> target)
    event.eventPhase = 1;
    for (let i = path.length - 1; i >= 0; i--) {
      if (event.cancelBubble) break;
      const node = path[i]!;
      if (node === this) event.eventPhase = 2;
      node.invokeListeners(event, true);
    }
    // Target + Bubble phase
    if (!event.cancelBubble) {
      event.eventPhase = 2;
      this.invokeListeners(event, false);
    }
    if (event.bubbles) {
      event.eventPhase = 3;
      for (let i = 1; i < path.length; i++) {
        if (event.cancelBubble) break;
        path[i]!.invokeListeners(event, false);
      }
    }
    event.currentTarget = null;
    event.eventPhase = 0;
    return !event.defaultPrevented;
  }
}

class MiniNode extends MiniEventTarget {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: MiniDocument | null;
  parentNode: MiniNode | null = null;
  readonly childNodes: MiniNode[] = [];
  private _nodeValue: string | null = null;

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null) {
    super();
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  protected override getEventParent(): MiniEventTarget | null {
    return this.parentNode;
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  get nodeValue(): string | null {
    return this._nodeValue;
  }

  set nodeValue(val: string | null) {
    this._nodeValue = val === null ? null : String(val);
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._nodeValue ?? "";
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._nodeValue = String(val);
      return;
    }
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes.length = 0;
    if (val && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(String(val)));
    }
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.nodeType === 11) {
      for (const c of [...child.childNodes]) this.appendChild(c);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.nodeType === 11) {
      for (const c of [...child.childNodes]) this.insertBefore(c, ref);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  contains(other: MiniNode | null): boolean {
    let cur: MiniNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

function matchesSimpleSelector(el: MiniElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  // Support comma-separated selectors
  if (trimmed.includes(",")) {
    return trimmed.split(",").some((part) => matchesSimpleSelector(el, part));
  }
  // Support descendant combinator (space)
  const parts = trimmed.split(/\s+/);
  if (parts.length > 1) {
    const leaf = parts[parts.length - 1]!;
    if (!matchesSimpleSelector(el, leaf)) return false;
    const ancestorSel = parts.slice(0, -1).join(" ");
    let cur = el.parentElement;
    while (cur) {
      if (matchesSimpleSelector(cur, ancestorSel)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  // Parse compound selector: tag, #id, .class, [attr], [attr="val"]
  let rest = trimmed;
  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith("#")) {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) return false;
      if (el.getAttribute("id") !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith(".")) {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) return false;
      const classes = (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
      if (!classes.includes(m[1]!)) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith("[")) {
      const m = /^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(
        rest,
      );
      if (!m) return false;
      const attrName = m[1]!;
      const expected = m[2] ?? m[3] ?? m[4];
      const actual = el.getAttribute(attrName);
      if (expected === undefined) {
        if (actual === null) return false;
      } else if (actual !== expected) {
        return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly style: Record<string, string> = {};
  oninput: unknown = null;
  onchange: unknown = null;
  private readonly attrs = new Map<string, string>();
  private _value = "";
  private _checked = false;
  tabIndex = -1;

  constructor(
    tagName: string,
    ownerDocument: MiniDocument,
    namespaceURI = "http://www.w3.org/1999/xhtml",
  ) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName =
      namespaceURI === "http://www.w3.org/1999/xhtml"
        ? tagName.toUpperCase()
        : tagName;
    this.namespaceURI = namespaceURI;
  }

  get attributes(): Array<{ name: string; value: string }> {
    return Array.from(this.attrs.entries()).map(([name, value]) => ({
      name,
      value,
    }));
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(val: string) {
    this.attrs.set("id", String(val));
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(val: string) {
    this.attrs.set("class", String(val));
  }

  get value(): string {
    return this._value;
  }
  set value(val: string) {
    this._value = String(val);
  }

  get defaultValue(): string {
    return this.attrs.get("value") ?? "";
  }
  set defaultValue(val: string) {
    this.attrs.set("value", String(val));
  }

  get checked(): boolean {
    return this._checked;
  }
  set checked(val: boolean) {
    this._checked = Boolean(val);
  }

  get disabled(): boolean {
    return this.attrs.has("disabled");
  }
  set disabled(val: boolean) {
    if (val) this.attrs.set("disabled", "");
    else this.attrs.delete("disabled");
  }

  get type(): string {
    return this.attrs.get("type") ?? "";
  }
  set type(val: string) {
    this.attrs.set("type", String(val));
  }

  get dataset(): Record<string, string | undefined> {
    const attrs = this.attrs;
    return new Proxy<Record<string, string | undefined>>(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== "string") return undefined;
          const attr = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
          return attrs.get(attr);
        },
        set(_target, prop, value) {
          if (typeof prop !== "string") return true;
          const attr = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
          attrs.set(attr, String(value));
          return true;
        },
        deleteProperty(_target, prop) {
          if (typeof prop !== "string") return true;
          const attr = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
          attrs.delete(attr);
          return true;
        },
      },
    );
  }

  setAttribute(name: string, value: string): void {
    const lower = name.toLowerCase();
    this.attrs.set(lower, String(value));
    if (lower === "value") this._value = String(value);
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name.toLowerCase());
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  matches(selector: string): boolean {
    return matchesSimpleSelector(this, selector);
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const results: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.matches(selector)) results.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getBoundingClientRect(): DOMRect {
    return {
      x: 16,
      y: 120,
      top: 120,
      left: 16,
      right: 260,
      bottom: 164,
      width: 244,
      height: 44,
      toJSON() {
        return {};
      },
    };
  }

  focus(): void {
    if (!this.ownerDocument) return;
    const prev = this.ownerDocument.activeElement;
    if (prev === this) return;
    this.ownerDocument.activeElement = this;
    if (prev) {
      prev.dispatchEvent(new MiniEvent("focusout", { bubbles: true, relatedTarget: this }));
      prev.dispatchEvent(new MiniEvent("blur", { bubbles: false, relatedTarget: this }));
    }
    this.dispatchEvent(new MiniEvent("focusin", { bubbles: true, relatedTarget: prev }));
    this.dispatchEvent(new MiniEvent("focus", { bubbles: false, relatedTarget: prev }));
  }

  blur(): void {
    if (!this.ownerDocument || this.ownerDocument.activeElement !== this) return;
    this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatchEvent(new MiniEvent("focusout", { bubbles: true }));
    this.dispatchEvent(new MiniEvent("blur", { bubbles: false }));
  }

  select(): void {}

  scrollIntoView(): void {}

  attachEvent(): void {}

  detachEvent(): void {}
}

class MiniDocument extends MiniNode {
  readonly defaultView: MiniWindow;
  readonly documentElement: MiniElement;
  readonly head: MiniElement;
  readonly body: MiniElement;
  activeElement: MiniElement | null = null;
  readyState = "complete";
  oninput: unknown = null;
  onchange: unknown = null;

  constructor(win: MiniWindow) {
    super(9, "#document", null);
    this.defaultView = win;
    this.documentElement = new MiniElement("html", this);
    this.head = new MiniElement("head", this);
    this.body = new MiniElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  protected override getEventParent(): MiniEventTarget | null {
    return this.defaultView;
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createElementNS(ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this, ns);
  }

  createTextNode(text: string): MiniNode {
    const node = new MiniNode(3, "#text", this);
    node.nodeValue = String(text);
    return node;
  }

  createComment(text: string): MiniNode {
    const node = new MiniNode(8, "#comment", this);
    node.nodeValue = String(text);
    return node;
  }

  createDocumentFragment(): MiniNode {
    return new MiniNode(11, "#document-fragment", this);
  }

  querySelector(selector: string): MiniElement | null {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

interface FakeTimer {
  id: number;
  runAt: number;
  fn: () => void;
}

class MiniWindow extends MiniEventTarget {
  readonly document: MiniDocument;
  readonly location = { search: "" };
  readonly navigator = { platform: "Linux x86_64", userAgent: "NodeTest" };
  innerWidth = 1440;
  innerHeight = 900;
  readonly localStorage: {
    getItem: (k: string) => string | null;
    setItem: (k: string, v: string) => void;
    removeItem: (k: string) => void;
    clear: () => void;
  };

  nowMs = 1_000;
  private nextTimerId = 1;
  private readonly timers = new Map<number, FakeTimer>();
  private readonly storage = new Map<string, string>();

  readonly Node = MiniNode;
  readonly Element = MiniElement;
  readonly HTMLElement = MiniElement;
  readonly Event = MiniEvent;
  readonly HTMLIFrameElement = class HTMLIFrameElement {};

  constructor() {
    super();
    this.document = new MiniDocument(this);
    this.localStorage = {
      getItem: (k) => this.storage.get(k) ?? null,
      setItem: (k, v) => {
        this.storage.set(k, String(v));
      },
      removeItem: (k) => {
        this.storage.delete(k);
      },
      clear: () => {
        this.storage.clear();
      },
    };
  }

  setTimeout = (fn: () => void, delay = 0): number => {
    const id = this.nextTimerId++;
    this.timers.set(id, {
      id,
      runAt: this.nowMs + Math.max(0, Number(delay) || 0),
      fn,
    });
    return id;
  };

  clearTimeout = (id: number): void => {
    this.timers.delete(id);
  };

  requestAnimationFrame = (cb: (ts: number) => void): number => {
    return this.setTimeout(() => cb(this.nowMs), 16);
  };

  cancelAnimationFrame = (id: number): void => {
    this.clearTimeout(id);
  };

  matchMedia = () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  getSelection = () => ({
    rangeCount: 0,
    anchorNode: null,
    focusNode: null,
    anchorOffset: 0,
    focusOffset: 0,
  });

  advanceTimersByTime(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let next: FakeTimer | null = null;
      for (const timer of this.timers.values()) {
        if (timer.runAt <= target && (!next || timer.runAt < next.runAt)) {
          next = timer;
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.nowMs = next.runAt;
      next.fn();
    }
    this.nowMs = target;
  }

  get activeTimerCount(): number {
    return this.timers.size;
  }
}

function installMiniDom(): { win: MiniWindow; restore: () => void } {
  const win = new MiniWindow();
  const keys = [
    "window",
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "Event",
    "HTMLIFrameElement",
    "CSS",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;

  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }

  const define = (k: string, value: unknown) => {
    Object.defineProperty(globalThis, k, {
      value,
      configurable: true,
      writable: true,
    });
  };

  define("window", win);
  define("document", win.document);
  define("navigator", win.navigator);
  define("Node", MiniNode);
  define("Element", MiniElement);
  define("HTMLElement", MiniElement);
  define("Event", MiniEvent);
  define("HTMLIFrameElement", win.HTMLIFrameElement);
  define("CSS", {
    escape: (s: string) => s.replace(/([^\w-])/g, "\\$1"),
  });
  define("requestAnimationFrame", win.requestAnimationFrame);
  define("cancelAnimationFrame", win.cancelAnimationFrame);
  define("IS_REACT_ACT_ENVIRONMENT", true);

  return {
    win,
    restore() {
      for (const k of keys) {
        const desc = saved.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

// Install once before loading react-dom/client so React's ExecutionEnvironment
// detects a valid DOM environment, then restore immediately until each test runs.
const bootDom = installMiniDom();
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const { MetisBridgeProvider, useMetisBridge } = await import(
  "../renderer/bridge/context.tsx"
);
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { Sidebar } = await import("../renderer/components/Sidebar.tsx");
const { SidebarRow } = await import("../renderer/components/SidebarRow.tsx");
bootDom.restore();

function makeHost(overrides: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    endpoint: "http://127.0.0.1:43123",
    projects: ["metis"],
    workspaceEntries: [
      {
        id: "ws-metis",
        project: "metis",
        cwd: "/work/metis",
        pathExists: true,
      },
    ],
    pendingCount: 0,
    runningCount: 0,
    ...overrides,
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
    cwd: "/work/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    telemetry: {
      hostName: "本机",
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

function makeSnapshot(
  overrides: Partial<DesktopSnapshot> = {},
): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: "dark",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    hosts: [makeHost()],
    sessions: [],
    draftSession: null,
    activeSessionId: null,
    activeWorkspace: null,
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    identityFingerprint: "test",
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
    ...overrides,
  };
}

interface MountOptions {
  initialSnapshot: DesktopSnapshot;
  archiveSessionImpl?: (
    id: string,
    opts?: { force?: boolean },
  ) => Promise<{ ok: boolean; requiresConfirm?: boolean; error?: string }>;
  onPinToggle?: (id: string) => void;
  onSelectSession?: (id: string) => void;
}

function mountSidebar(opts: MountOptions) {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  let setSnapshotExternal: ((next: DesktopSnapshot) => void) | null = null;
  let currentSnapshot = opts.initialSnapshot;
  const archivedCalls: Array<{ id: string; force?: boolean }> = [];
  const pinnedCalls: string[] = [];

  function BridgeInterceptor({
    snapshot,
    children,
  }: {
    snapshot: DesktopSnapshot;
    children: React.ReactNode;
  }) {
    const { bridge } = useMetisBridge();
    bridge.archiveSession = async (id, archiveOpts) => {
      archivedCalls.push({ id, force: archiveOpts?.force });
      if (opts.archiveSessionImpl) {
        return opts.archiveSessionImpl(id, archiveOpts);
      }
      // Default: archive session in snapshot and return ok
      currentSnapshot = {
        ...currentSnapshot,
        sessions: currentSnapshot.sessions.map((s) =>
          s.id === id ? { ...s, archived: true, status: "archived" } : s,
        ),
      };
      setSnapshotExternal?.(currentSnapshot);
      return { ok: true };
    };
    void snapshot;
    return React.createElement(React.Fragment, null, children);
  }

  function Harness() {
    const [snap, setSnap] = React.useState<DesktopSnapshot>(opts.initialSnapshot);
    setSnapshotExternal = (next) => {
      currentSnapshot = next;
      setSnap(next);
    };
    return React.createElement(
      MetisBridgeProvider,
      null,
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(
          BridgeInterceptor,
          { snapshot: snap },
          React.createElement(Sidebar, {
            snapshot: snap,
            primaryTab: "sessions",
            onSelectTab: () => {},
            onSelectSession: (id) => opts.onSelectSession?.(id),
            onArchiveToggle: () => {},
            onPinToggle: (id) => {
              pinnedCalls.push(id);
              opts.onPinToggle?.(id);
            },
            onCreateSession: () => {},
            onOpenSettings: () => {},
          }),
        ),
      ),
    );
  }

  act(() => {
    root.render(React.createElement(Harness));
  });

  const hoverRow = (sessionId: string) => {
    const row = container.querySelector(
      `[data-session-id="${sessionId}"]`,
    );
    assert.ok(row, `Expected row for ${sessionId}`);
    act(() => {
      row.dispatchEvent(
        new MiniEvent("mouseover", { bubbles: true, relatedTarget: null }),
      );
    });
    return row;
  };

  const clickElement = (el: MiniElement) => {
    act(() => {
      el.dispatchEvent(new MiniEvent("mousedown", { bubbles: true }));
      el.dispatchEvent(new MiniEvent("mouseup", { bubbles: true }));
      el.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    });
  };

  const advance = (ms: number) => {
    act(() => {
      win.advanceTimersByTime(ms);
    });
  };

  const setSnapshot = (next: DesktopSnapshot) => {
    act(() => {
      setSnapshotExternal?.(next);
    });
  };

  const getPeekCard = () =>
    container.querySelector('[data-testid="session-peek-card"]');

  const hasPeekCard = () => getPeekCard() !== null;

  const unmount = () => {
    act(() => {
      root.unmount();
    });
    restore();
  };

  return {
    win,
    container,
    archivedCalls,
    pinnedCalls,
    hoverRow,
    clickElement,
    advance,
    setSnapshot,
    getPeekCard,
    hasPeekCard,
    unmount,
  };
}

test("hovering an inactive idle session >= 700ms shows peek card and clicking inline Archive dismisses it immediately without mouseleave", async () => {
  let resolveArchive!: (res: { ok: boolean }) => void;
  const active = makeSession("s-active", { title: "Active Session" });
  const target = makeSession("s-idle", { title: "Idle To Archive" });

  const h = mountSidebar({
    initialSnapshot: makeSnapshot({
      activeSessionId: active.id,
      sessions: [active, target],
    }),
    archiveSessionImpl: () =>
      new Promise<{ ok: boolean }>((resolve) => {
        resolveArchive = resolve;
      }),
  });

  try {
    const row = h.hoverRow("s-idle");
    h.advance(650);
    assert.equal(h.hasPeekCard(), false, "peek card must not appear before 700ms");

    h.advance(50);
    const peekCard = h.getPeekCard();
    assert.ok(peekCard, "peek card should appear at 700ms");
    assert.match(peekCard.textContent, /Idle To Archive/);

    // Click inline Archive button without firing mouseleave on the row
    const archiveBtn = row.querySelector('button[aria-label="归档会话"]');
    assert.ok(archiveBtn, "inline archive button should exist");
    h.clickElement(archiveBtn);

    // Must dismiss immediately, even before async archive resolves
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must dismiss immediately when clicking inline Archive",
    );
    assert.equal(h.archivedCalls.length, 1);
    assert.equal(h.archivedCalls[0]?.id, "s-idle");

    // Simulate snapshot removing the archived session and resolving promise
    h.setSnapshot(
      makeSnapshot({
        activeSessionId: active.id,
        sessions: [
          active,
          makeSession("s-idle", {
            title: "Idle To Archive",
            archived: true,
            status: "archived",
          }),
        ],
      }),
    );
    await act(async () => {
      resolveArchive({ ok: true });
      await Promise.resolve();
    });

    h.advance(1000);
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must remain dismissed after row unmounts",
    );
  } finally {
    h.unmount();
  }
});

test("clicking inline Archive on a session with a busy subagent opens ArchiveConfirmModal and dismisses peek card", () => {
  const active = makeSession("s-active", { title: "Active" });
  const parent = makeSession("s-parent", {
    title: "Parent With Busy Subagent",
    status: "idle",
  });
  const busySub = makeSession("s-sub", {
    title: "Running Subagent",
    origin: "subagent",
    parentSessionId: "s-parent",
    status: "running",
  });

  const h = mountSidebar({
    initialSnapshot: makeSnapshot({
      activeSessionId: active.id,
      sessions: [active, parent, busySub],
    }),
  });

  try {
    const row = h.hoverRow("s-parent");
    h.advance(700);
    assert.ok(h.getPeekCard(), "peek card should appear for inactive parent");

    const archiveBtn = row.querySelector('button[aria-label="归档会话"]');
    assert.ok(archiveBtn, "idle parent row should expose inline archive button");
    h.clickElement(archiveBtn);

    assert.ok(
      h.container.querySelector('[data-testid="archive-confirm-modal"]'),
      "archive confirm modal should open for busy subtree",
    );
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must be dismissed when archive confirm modal opens",
    );

    // Even if hover re-triggers while modal is open, peek card must stay hidden
    h.hoverRow("s-parent");
    h.advance(800);
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must not render while archive confirm modal is open",
    );
  } finally {
    h.unmount();
  }
});

test("clicking inline Archive when backend returns requiresConfirm dismisses peek card and opens ArchiveConfirmModal", async () => {
  const active = makeSession("s-active", { title: "Active" });
  const target = makeSession("s-server-busy", { title: "Server Busy Session" });

  const h = mountSidebar({
    initialSnapshot: makeSnapshot({
      activeSessionId: active.id,
      sessions: [active, target],
    }),
    archiveSessionImpl: async () => ({ ok: false, requiresConfirm: true }),
  });

  try {
    const row = h.hoverRow("s-server-busy");
    h.advance(700);
    assert.ok(h.getPeekCard(), "peek card should appear at 700ms");

    const archiveBtn = row.querySelector('button[aria-label="归档会话"]');
    assert.ok(archiveBtn);
    await act(async () => {
      archiveBtn.dispatchEvent(new MiniEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    assert.ok(
      h.container.querySelector('[data-testid="archive-confirm-modal"]'),
      "archive confirm modal should open on requiresConfirm",
    );
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must stay dismissed on requiresConfirm",
    );
  } finally {
    h.unmount();
  }
});

test("clicking inline Pin on a busy hovered session dismisses peek card", () => {
  const active = makeSession("s-active", { title: "Active" });
  const busy = makeSession("s-busy", {
    title: "Busy Session",
    status: "running",
  });

  const h = mountSidebar({
    initialSnapshot: makeSnapshot({
      activeSessionId: active.id,
      sessions: [active, busy],
    }),
  });

  try {
    const row = h.hoverRow("s-busy");
    h.advance(700);
    assert.ok(h.getPeekCard(), "peek card should appear for busy inactive session");

    const pinBtn = row.querySelector('button[aria-label="置顶会话"]');
    assert.ok(pinBtn, "busy row should expose inline pin button");
    h.clickElement(pinBtn);

    assert.deepEqual(h.pinnedCalls, ["s-busy"]);
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must dismiss immediately when clicking inline Pin",
    );
  } finally {
    h.unmount();
  }
});

test("filtering out the hovered session dismisses peek card and does not resurrect it when filter is cleared", () => {
  const active = makeSession("s-active", { title: "Alpha Active" });
  const target = makeSession("s-beta", { title: "Beta Session" });

  const h = mountSidebar({
    initialSnapshot: makeSnapshot({
      activeSessionId: active.id,
      sessions: [active, target],
    }),
  });

  try {
    h.hoverRow("s-beta");
    h.advance(700);
    assert.ok(h.getPeekCard(), "peek card should be visible before filtering");

    const filterBtn = h.container.querySelector('button[aria-label="筛选会话"]');
    assert.ok(filterBtn);
    h.clickElement(filterBtn);

    const input = h.container.querySelector('input[aria-label="筛选会话"]');
    assert.ok(input);
    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      MiniElement.prototype,
      "value",
    )?.set;
    assert.ok(nativeValueSetter);
    act(() => {
      input.focus();
      nativeValueSetter.call(input, "Alpha");
      input.dispatchEvent(new MiniEvent("input", { bubbles: true }));
      input.dispatchEvent(new MiniEvent("keyup", { bubbles: true, key: "a" }));
    });

    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must dismiss when hovered session is filtered out",
    );

    // Clear filter so s-beta returns to the DOM — peek card must stay cleared
    const clearBtn = h.container.querySelector('button[aria-label="清空筛选"]');
    assert.ok(clearBtn);
    h.clickElement(clearBtn);
    assert.ok(
      h.container.querySelector('[data-session-id="s-beta"]'),
      "s-beta row should be visible again after clearing filter",
    );
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must not reappear after filter is cleared",
    );
  } finally {
    h.unmount();
  }
});

test("collapsing workspace group in project view or subagent group dismisses peek card", () => {
  const active = makeSession("s-active", { title: "Active" });
  const parent = makeSession("s-parent", { title: "Parent Session" });
  const sub = makeSession("s-sub", {
    title: "Child Subagent",
    origin: "subagent",
    parentSessionId: "s-parent",
    status: "running",
  });

  const h = mountSidebar({
    initialSnapshot: makeSnapshot({
      activeSessionId: active.id,
      sessions: [active, parent, sub],
    }),
  });

  try {
    // 1. Subagent collapse in status view (running subagent auto-expands parent)
    assert.ok(
      h.container.querySelector('[data-session-id="s-sub"]'),
      "running subagent should be visible under parent",
    );
    h.hoverRow("s-sub");
    h.advance(700);
    assert.ok(h.getPeekCard(), "peek card should appear for hovered subagent");

    const togglePill = h.container.querySelector(
      '[data-testid="subagent-toggle-pill"]',
    );
    assert.ok(togglePill, "subagent toggle pill should exist");
    h.clickElement(togglePill);

    assert.equal(
      h.container.querySelector('[data-session-id="s-sub"]') === null,
      true,
      "subagent row should collapse",
    );
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must dismiss when subagent parent collapses",
    );

    // 2. Switch to project view and collapse workspace group
    const projectBtn = h.container
      .querySelectorAll(".segmented-mini button")
      .find((btn) => btn.textContent.includes("按项目"));
    assert.ok(projectBtn, "project group-by button should exist");
    h.clickElement(projectBtn);

    h.hoverRow("s-parent");
    h.advance(700);
    assert.ok(h.hasPeekCard(), "peek card should appear in project view");

    const chevron = h.container.querySelector("button.ws-tree-chevron");
    assert.ok(chevron, "workspace collapse chevron should exist");
    h.clickElement(chevron);

    assert.equal(
      h.container.querySelector('[data-session-id="s-parent"]') === null,
      true,
      "workspace sessions should collapse",
    );
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must dismiss when parent workspace group collapses",
    );
  } finally {
    h.unmount();
  }
});

test("live metadata updates while peeking, external unmount dismisses immediately, and window blur / active transition / pending timer clear cleanly", () => {
  const active = makeSession("s-active", { title: "Active" });
  const target = makeSession("s-live", { title: "Initial Title" });
  const second = makeSession("s-second", { title: "Second Session" });

  const h = mountSidebar({
    initialSnapshot: makeSnapshot({
      activeSessionId: active.id,
      sessions: [active, target, second],
    }),
  });

  try {
    // 1. Live metadata update while peeking
    h.hoverRow("s-live");
    h.advance(700);
    assert.match(h.getPeekCard()?.textContent ?? "", /Initial Title/);

    h.setSnapshot(
      makeSnapshot({
        activeSessionId: active.id,
        sessions: [
          active,
          makeSession("s-live", { title: "Updated Live Title" }),
          second,
        ],
      }),
    );
    assert.match(
      h.getPeekCard()?.textContent ?? "",
      /Updated Live Title/,
      "peek card should display live SessionItem metadata rather than stale snapshot",
    );

    // 2. External removal / archiving unmounts row -> peek dismissed immediately
    h.setSnapshot(
      makeSnapshot({
        activeSessionId: active.id,
        sessions: [active, second],
      }),
    );
    assert.equal(
      h.hasPeekCard(),
      false,
      "peek card must dismiss immediately when hovered session disappears from snapshot",
    );

    // Restoring session back into snapshot must NOT resurrect old peek
    h.setSnapshot(
      makeSnapshot({
        activeSessionId: active.id,
        sessions: [active, target, second],
      }),
    );
    assert.equal(h.hasPeekCard(), false);

    // 3. Window blur dismisses hover peek
    h.hoverRow("s-second");
    h.advance(700);
    assert.ok(h.hasPeekCard(), "peek card should show for s-second");
    act(() => {
      h.win.dispatchEvent(new MiniEvent("blur", { bubbles: false }));
    });
    assert.equal(
      h.hasPeekCard(),
      false,
      "hover peek card must dismiss on window blur",
    );

    // 4. Hovered row becoming active cancels pending hover timer and hides peek
    h.hoverRow("s-second");
    h.advance(400);
    h.setSnapshot(
      makeSnapshot({
        activeSessionId: "s-second",
        sessions: [active, target, second],
      }),
    );
    h.advance(500);
    assert.equal(
      h.hasPeekCard(),
      false,
      "pending hover timer must be cleared when row becomes active",
    );
  } finally {
    h.unmount();
  }
});

test("SidebarRow unmount clears pending hover timer and calls onHidePeek(id, 'hover') without spurious re-runs on re-render", () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const hideCalls: Array<{ id: string; source?: "hover" | "keyboard" }> = [];
  const showCalls: string[] = [];
  const noopDrag = {
    onStart: () => {},
    onOver: () => {},
    onLeave: () => {},
    onDrop: () => {},
    onEnd: () => {},
  };

  const renderRow = (session: SessionItem) =>
    React.createElement(SidebarRow, {
      session,
      active: false,
      groupBy: "status",
      isRenaming: false,
      draggable: false,
      isDragOver: false,
      onSelect: () => {},
      onRequestArchive: () => {},
      onRestore: () => {},
      onPinToggle: () => {},
      onStartRename: () => {},
      onCommitRename: () => {},
      onCancelRename: () => {},
      onOpenContextMenu: () => {},
      onShowPeek: (s) => showCalls.push(s.id),
      onHidePeek: (id, source) => hideCalls.push({ id, source }),
      drag: noopDrag,
    });

  try {
    const s1 = makeSession("s-row-1", { title: "Row 1" });
    act(() => {
      root.render(renderRow(s1));
    });

    // Re-rendering with a new inline onHidePeek callback must NOT spuriously trigger unmount cleanup
    act(() => {
      root.render(renderRow({ ...s1, title: "Row 1 Updated" }));
    });
    assert.equal(hideCalls.length, 0, "re-render must not call onHidePeek");

    // Start hover timer (< 700ms) then unmount row
    const rowEl = container.querySelector('[data-session-id="s-row-1"]');
    assert.ok(rowEl);
    act(() => {
      rowEl.dispatchEvent(
        new MiniEvent("mouseover", { bubbles: true, relatedTarget: null }),
      );
    });
    act(() => {
      win.advanceTimersByTime(300);
    });

    act(() => {
      root.unmount();
    });

    // Unmount must call onHidePeek(session.id, "hover") and cancel the pending timer
    assert.deepEqual(hideCalls, [{ id: "s-row-1", source: "hover" }]);
    act(() => {
      win.advanceTimersByTime(1000);
    });
    assert.equal(
      showCalls.length,
      0,
      "unmounted row must not fire pending hover peek timer",
    );
  } finally {
    restore();
  }
});

test("keyboard 'p' (sidebar.pin) dismisses an open peek card and toggles pin (N2)", () => {
  const active = makeSession("s-active", { title: "Active Session" });
  const target = makeSession("s-pin-kb", { title: "Keyboard Pin Target" });

  const h = mountSidebar({
    initialSnapshot: makeSnapshot({
      activeSessionId: active.id,
      sessions: [active, target],
    }),
  });

  try {
    const row = h.hoverRow("s-pin-kb");
    act(() => {
      row.focus();
    });
    h.advance(700);
    assert.ok(h.getPeekCard(), "peek card should be visible before pressing 'p'");

    act(() => {
      row.dispatchEvent(
        new MiniEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "p",
          code: "KeyP",
        }),
      );
    });

    assert.equal(
      h.hasPeekCard(),
      false,
      "keyboard 'p' (sidebar.pin) must dismiss an open peek card",
    );
    assert.deepEqual(h.pinnedCalls, ["s-pin-kb"]);
  } finally {
    h.unmount();
  }
});
