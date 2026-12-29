import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type {
  ActiveWorkspaceContext,
  CanvasMode,
  DesktopSnapshot,
  HostNode,
  SessionItem,
  WorkId,
  WorkRecordDto,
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

// ---------------------------------------------------------------------------
// Minimal deterministic in-process DOM harness for react-dom/client in Node.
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
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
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
    this.ctrlKey = Boolean(init.ctrlKey);
    this.metaKey = Boolean(init.metaKey);
    this.shiftKey = Boolean(init.shiftKey);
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
    event.eventPhase = 1;
    for (let i = path.length - 1; i >= 0; i--) {
      if (event.cancelBubble) break;
      const node = path[i]!;
      if (node === this) event.eventPhase = 2;
      node.invokeListeners(event, true);
    }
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

  constructor(
    nodeType: number,
    nodeName: string,
    ownerDocument: MiniDocument | null,
  ) {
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

  set nodeValue(v: string | null) {
    this._nodeValue = v;
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._nodeValue ?? "";
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    if (v && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(String(v)));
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

function matchSimpleSelector(el: MiniElement, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  const parts = s.match(/(\[[^\]]+\]|\.[^.[\]#]+|#[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+)/g);
  if (!parts) return false;
  for (const part of parts) {
    if (part.startsWith(".")) {
      const cls = part.slice(1);
      const tokens = (el.getAttribute("class") ?? "").split(/\s+/);
      if (!tokens.includes(cls)) return false;
    } else if (part.startsWith("#")) {
      if (el.getAttribute("id") !== part.slice(1)) return false;
    } else if (part.startsWith("[")) {
      const m = /^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(part);
      if (!m) return false;
      const attrName = m[1]!;
      const expected = m[2];
      const val = el.getAttribute(attrName);
      if (expected === undefined) {
        if (val === null) return false;
      } else if (val !== expected) {
        return false;
      }
    } else if (el.tagName.toLowerCase() !== part.toLowerCase()) {
      return false;
    }
  }
  return true;
}

function matchSelector(el: MiniElement, selector: string): boolean {
  for (const branch of selector.split(",")) {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    if (!matchSimpleSelector(el, tokens[tokens.length - 1]!)) continue;
    let cur: MiniElement | null = el.parentElement;
    let idx = tokens.length - 2;
    while (idx >= 0 && cur) {
      if (matchSimpleSelector(cur, tokens[idx]!)) idx--;
      cur = cur.parentElement;
    }
    if (idx < 0) return true;
  }
  return false;
}

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly attrs = new Map<string, string>();
  readonly style: Record<string, string> = {};
  value = "";
  checked = false;
  disabled = false;
  tabIndex = -1;
  readonly dataset: Record<string, string | undefined>;

  constructor(
    tag: string,
    ownerDocument: MiniDocument | null,
    ns = "http://www.w3.org/1999/xhtml",
  ) {
    super(1, tag.toUpperCase(), ownerDocument);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns;
    this.dataset = new Proxy(
      {},
      {
        get: (_target, prop: string) => {
          const kebab = prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          return this.attrs.get(`data-${kebab}`) ?? undefined;
        },
        set: (_target, prop: string, val: string) => {
          const kebab = prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          this.setAttribute(`data-${kebab}`, String(val));
          return true;
        },
      },
    );
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }

  set className(v: string) {
    this.attrs.set("class", String(v));
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }

  set id(v: string) {
    this.attrs.set("id", String(v));
  }

  setAttribute(name: string, val: string): void {
    const k = name.toLowerCase();
    this.attrs.set(k, String(val));
    if (k === "disabled") this.disabled = true;
    if (k === "tabindex") this.tabIndex = Number(val);
    if (k === "value") this.value = String(val);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  removeAttribute(name: string): void {
    const k = name.toLowerCase();
    this.attrs.delete(k);
    if (k === "disabled") this.disabled = false;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  matches(selector: string): boolean {
    return matchSelector(this, selector);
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
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus(): void {
    if (!this.ownerDocument) return;
    const prev = this.ownerDocument.activeElement;
    if (prev === this) return;
    this.ownerDocument.activeElement = this;
    if (prev) {
      prev.dispatchEvent(new MiniEvent("blur", { bubbles: false }));
      prev.dispatchEvent(new MiniEvent("focusout", { bubbles: true }));
    }
    this.dispatchEvent(new MiniEvent("focus", { bubbles: false }));
    this.dispatchEvent(new MiniEvent("focusin", { bubbles: true }));
  }

  blur(): void {
    if (!this.ownerDocument || this.ownerDocument.activeElement !== this) return;
    this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatchEvent(new MiniEvent("blur", { bubbles: false }));
    this.dispatchEvent(new MiniEvent("focusout", { bubbles: true }));
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(
      new MiniEvent("click", { bubbles: true, cancelable: true }),
    );
  }

  getBoundingClientRect() {
    return {
      left: 16,
      top: 64,
      right: 260,
      bottom: 92,
      width: 244,
      height: 28,
      x: 16,
      y: 64,
      toJSON: () => ({}),
    };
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
  private readonly storage = new Map<string, string>();
  private nextTimerId = 1;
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

  setTimeout = (_fn: () => void, _delay = 0): number => this.nextTimerId++;
  clearTimeout = (_id: number): void => {};
  requestAnimationFrame = (cb: (ts: number) => void): number => {
    cb(0);
    return this.nextTimerId++;
  };
  cancelAnimationFrame = (_id: number): void => {};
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
  define("CSS", { escape: (s: string) => s.replace(/["\\]/g, "\\$&") });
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

const bootDom = installMiniDom();
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { Sidebar } = await import("../renderer/components/Sidebar.tsx");
bootDom.restore();

const BANNED_JARGON = [
  "塑形",
  "就绪前沿",
  "堆肥",
  "背压",
  "穿透",
  "L1",
  "L2",
  "L3",
  "CAS",
  "FSRS",
  "MetaWork",
  "聚簇",
  "双环",
  "自演化",
  "玻璃箱",
  "只读问答",
  "work_mutate",
  "意图性摩擦",
  "宽容",
  "衰减潮汐",
  "今日焦点",
  "随手聊",
  "制品",
  "锚点",
  "遗产",
  "Jarvis",
  "贾维斯",
  "管家",
  "工作幕僚",
] as const;

function makeHost(overrides: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    endpoint: "http://127.0.0.1:43123",
    projects: ["metis", "notes"],
    workspaceEntries: [
      {
        id: "ws-metis",
        project: "metis",
        cwd: "/work/metis",
        isGitRepo: true,
        pathExists: true,
      },
      {
        id: "ws-notes",
        project: "notes",
        cwd: "/work/notes",
        isGitRepo: false,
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
    updatedAtMs: 1_000,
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

function makeWork(
  id: WorkId,
  overrides: Partial<WorkRecordDto> = {},
): WorkRecordDto {
  return {
    id,
    title: `Work ${id}`,
    summary: `Summary for ${id}`,
    livingSpec: "",
    status: "active",
    cadence: "once",
    cadenceState: {},
    autonomy: "auto",
    prototypeMode: false,
    workspaceMountId: "mnt_metis",
    acceptance: [],
    anchors: [],
    traits: { workspaces: ["metis"] },
    priorityScore: 50,
    ttlAt: null,
    revision: 1,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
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

interface SidebarMountProps {
  snapshot: DesktopSnapshot;
  canvasMode?: CanvasMode;
  selectedWorkId?: WorkId | null;
  hostScope?: string;
  onChangeHostScope?: (scope: string) => void;
  onHostScopeChange?: (scope: string) => void;
  decisionQueueCount?: number;
  focusedGraphProject?: string | null;
  onSelectTab?: (tab: "sessions" | "work") => void;
  onSelectWorkLedger?: () => void;
  onQuickNewWork?: () => void;
  onQuickDispatch?: () => void;
  onSelectWorkId?: (workId: WorkId) => void;
  onFocusWorkspaceInGraph?: (projectKey: string) => void;
  onFocusLiveActivityInGraph?: () => void;
  onSelectSession?: (id: string) => void;
  onCreateSession?: (hostId: string, project: string) => void;
  onOpenWorkspaceFiles?: (ctx: ActiveWorkspaceContext) => void;
  onOpenSettings?: (tab?: string) => void;
}

function mountSidebar(initial: SidebarMountProps) {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const bridge = createMockBridge("normal");
  const selectWorkspaceCalls: Array<{
    ctx: ActiveWorkspaceContext;
    opts?: { selectRecentSession?: boolean };
  }> = [];
  bridge.selectWorkspace = async (ctx, opts) => {
    selectWorkspaceCalls.push({ ctx, opts });
  };

  let currentProps = initial;
  const render = (nextProps?: Partial<SidebarMountProps>) => {
    if (nextProps) {
      currentProps = { ...currentProps, ...nextProps };
    }
    act(() => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            {
              value: {
                bridge,
                snapshot: currentProps.snapshot,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(Sidebar, {
              snapshot: currentProps.snapshot,
              canvasMode: currentProps.canvasMode ?? "work_ledger",
              selectedWorkId: currentProps.selectedWorkId ?? null,
              hostScope: currentProps.hostScope,
              onChangeHostScope: currentProps.onChangeHostScope,
              onHostScopeChange: currentProps.onHostScopeChange,
              decisionQueueCount: currentProps.decisionQueueCount,
              focusedGraphProject: currentProps.focusedGraphProject,
              onSelectTab: currentProps.onSelectTab ?? (() => {}),
              onSelectWorkLedger: currentProps.onSelectWorkLedger,
              onQuickNewWork: currentProps.onQuickNewWork,
              onQuickDispatch: currentProps.onQuickDispatch,
              onSelectWorkId: currentProps.onSelectWorkId,
              onFocusWorkspaceInGraph: currentProps.onFocusWorkspaceInGraph,
              onFocusLiveActivityInGraph:
                currentProps.onFocusLiveActivityInGraph,
              onSelectSession: currentProps.onSelectSession ?? (() => {}),
              onArchiveToggle: () => {},
              onCreateSession: currentProps.onCreateSession ?? (() => {}),
              onOpenWorkspaceFiles: currentProps.onOpenWorkspaceFiles,
              onOpenSettings: currentProps.onOpenSettings ?? (() => {}),
            }),
          ),
        ),
      );
    });
  };

  render();

  const click = (el: MiniElement | null) => {
    assert.ok(el, "expected element to click");
    act(() => {
      el.click();
    });
  };

  const contextMenu = (el: MiniElement | null) => {
    assert.ok(el, "expected element to right-click");
    act(() => {
      el.dispatchEvent(
        new MiniEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 48,
          clientY: 120,
        }),
      );
    });
  };

  const pressKey = (key: string, opts?: { ctrlKey?: boolean; metaKey?: boolean }) => {
    act(() => {
      win.dispatchEvent(
        new MiniEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key,
          ctrlKey: opts?.ctrlKey,
          metaKey: opts?.metaKey,
        }),
      );
    });
  };

  const unmount = () => {
    act(() => {
      root.unmount();
    });
    restore();
  };

  return {
    win,
    container,
    bridge,
    selectWorkspaceCalls,
    render,
    click,
    contextMenu,
    pressKey,
    unmount,
  };
}

test("P2-C: slim header merges top nav into 全局总览 with single badge/hint, 3-item '+' menu, controlled hostScope, and collapsible filter", () => {
  const snap = makeSnapshot({
    hosts: [
      makeHost(),
      makeHost({
        id: "remote-1",
        name: "gpu-box",
        isLocal: false,
        projects: ["infra-nix"],
        workspaceEntries: [
          {
            id: "ws-infra",
            project: "infra-nix",
            cwd: "/srv/infra-nix",
            isGitRepo: true,
            pathExists: true,
          },
        ],
      }),
    ],
  });

  const events: string[] = [];
  const scopeChanges: string[] = [];
  const h = mountSidebar({
    snapshot: snap,
    canvasMode: "work_ledger",
    decisionQueueCount: 0,
    hostScope: "all",
    onChangeHostScope: (s) => scopeChanges.push(`change:${s}`),
    onHostScopeChange: (s) => scopeChanges.push(`host:${s}`),
    onSelectWorkLedger: () => events.push("overview"),
    onCreateSession: (hostId, proj) => events.push(`session:${hostId}:${proj}`),
    onQuickNewWork: () => events.push("capture"),
    onQuickDispatch: () => events.push("dispatch"),
  });

  try {
    // 1. Single merged 全局总览 entry (no legacy sidebar-tab-work)
    const overviewBtn = h.container.querySelector(
      '[data-testid="sidebar-nav-overview"]',
    );
    assert.ok(overviewBtn, "expected data-testid=sidebar-nav-overview");
    assert.ok(overviewBtn.textContent.includes("全局总览"));
    assert.equal(
      h.container.querySelector('[data-testid="sidebar-tab-work"]'),
      null,
      "legacy sidebar-tab-work must be replaced by sidebar-nav-overview",
    );

    // 2. When decisionQueueCount === 0, show quiet g m hint and NO badge
    assert.equal(
      h.container.querySelector('[data-testid="sidebar-overview-badge"]'),
      null,
    );
    const hint = h.container.querySelector(
      '[data-testid="sidebar-overview-hint"]',
    );
    assert.ok(hint, "expected quiet g m hint when pending count is 0");
    assert.equal(hint.textContent.trim().toLowerCase(), "g m");

    // 3. When decisionQueueCount > 0, show single authoritative count badge and hide g m hint
    h.render({ decisionQueueCount: 4 });
    const badge = h.container.querySelector(
      '[data-testid="sidebar-overview-badge"]',
    );
    assert.ok(badge, "expected authoritative pending badge");
    assert.equal(badge.textContent.trim(), "4");
    assert.equal(
      h.container.querySelector('[data-testid="sidebar-overview-hint"]'),
      null,
    );

    // Clicking 全局总览 invokes onSelectWorkLedger
    h.click(overviewBtn);
    assert.deepEqual(events, ["overview"]);

    // 4. '+' quick-new popover menu has exact 3 items: 新建独立对话 / 记一笔事项 / 派发后台任务
    const quickNewBtn = h.container.querySelector(
      '[data-testid="sidebar-quick-new"]',
    );
    h.click(quickNewBtn);
    const quickMenu = h.container.querySelector(
      '[data-testid="sidebar-quick-new-menu"]',
    );
    assert.ok(quickMenu, "expected quick-new menu");
    const menuItems = quickMenu.querySelectorAll('[role="menuitem"]');
    assert.equal(menuItems.length, 3);
    assert.ok(menuItems[0]!.textContent.includes("新建独立对话"));
    assert.ok(menuItems[1]!.textContent.includes("记一笔事项"));
    assert.ok(menuItems[2]!.textContent.includes("派发后台任务"));

    h.click(
      h.container.querySelector('[data-testid="sidebar-quick-new-session"]'),
    );
    h.click(quickNewBtn);
    h.click(
      h.container.querySelector('[data-testid="sidebar-quick-new-work"]'),
    );
    h.click(quickNewBtn);
    h.click(
      h.container.querySelector('[data-testid="sidebar-quick-dispatch"]'),
    );
    assert.deepEqual(events, [
      "overview",
      "session:local:metis",
      "capture",
      "dispatch",
    ]);

    // 5. HostScopeHeader actionMode="workspace" & controlled hostScope callback
    const hostTrigger = h.container.querySelector(".host-scope-trigger");
    assert.ok(hostTrigger, "expected HostScopeHeader trigger");
    h.click(hostTrigger);
    const remoteOption = h.container
      .querySelectorAll(".popover-item")
      .find((el) => el.textContent.includes("gpu-box"));
    assert.ok(remoteOption, "expected gpu-box option in HostScopeHeader");
    h.click(remoteOption);
    assert.deepEqual(scopeChanges, ["change:remote-1", "host:remote-1"]);

    // Controlled hostScope filters workspaces to selected host
    h.render({ hostScope: "remote-1" });
    const wsProjects = h.container
      .querySelectorAll('[data-tree-node-kind="workspace"]')
      .map((el) => el.getAttribute("data-workspace-project"));
    assert.deepEqual(wsProjects, ["infra-nix"]);

    // 6. Filter input is collapsed at rest and expands only when filter toggle clicked
    assert.equal(h.container.querySelector(".sidebar-filter-input"), null);
    h.click(h.container.querySelector('[data-testid="sidebar-filter-toggle"]'));
    assert.ok(h.container.querySelector(".sidebar-filter-input"));
  } finally {
    h.unmount();
  }
});

test("P2-C: sidebar-live-strip unmounts cleanly when idle, sorts approval/question > running, caps at 5 with overflow, preserves data-session-id & context menu", () => {
  const idleSnap = makeSnapshot({
    sessions: [makeSession("s-idle", { status: "idle", title: "Idle Chat" })],
  });

  const selectedSessions: string[] = [];
  let focusLiveClicks = 0;
  const h = mountSidebar({
    snapshot: idleSnap,
    canvasMode: "work_ledger",
    onSelectSession: (id) => selectedSessions.push(id),
    onFocusLiveActivityInGraph: () => {
      focusLiveClicks += 1;
    },
  });

  try {
    // 1. Calm UI: completely unmounted when 0 running/approval/question sessions
    assert.equal(
      h.container.querySelector('[data-testid="sidebar-live-strip"]'),
      null,
      "sidebar-live-strip must not mount when 0 live sessions exist",
    );

    // 2. 7 live sessions (plus 1 hidden sidecar running session that must never appear)
    const liveSnap = makeSnapshot({
      sessions: [
        makeSession("run-old", {
          status: "running",
          title: "Run Old",
          updatedAtMs: 100,
        }),
        makeSession("run-mid", {
          status: "running",
          title: "Run Mid",
          updatedAtMs: 200,
        }),
        makeSession("run-new", {
          status: "running",
          title: "Run New",
          updatedAtMs: 300,
        }),
        makeSession("run-4", {
          status: "running",
          title: "Run 4",
          updatedAtMs: 250,
        }),
        makeSession("q-1", {
          status: "question",
          title: "Question Alpha",
          updatedAtMs: 50,
        }),
        makeSession("app-1", {
          status: "approval",
          title: "Approval Critical",
          updatedAtMs: 10,
        }),
        makeSession("app-2", {
          status: "approval",
          title: "Approval Newer",
          updatedAtMs: 400,
        }),
        makeSession("sidecar-run", {
          status: "running",
          title: "SIDECAR_HIDDEN",
          origin: "sidecar",
          cwd: "/home/u/.metis/work/sidecar",
          updatedAtMs: 999,
        }),
      ],
    });
    h.render({ snapshot: liveSnap });

    const strip = h.container.querySelector(
      '[data-testid="sidebar-live-strip"]',
    );
    assert.ok(strip, "expected sidebar-live-strip when live sessions exist");
    assert.equal(strip.textContent.includes("SIDECAR_HIDDEN"), false);

    const rows = strip.querySelectorAll('[data-live-strip-row="true"]');
    assert.equal(rows.length, 5, "live strip must cap at 5 rows");
    assert.deepEqual(
      rows.map((r) => r.getAttribute("data-session-id")),
      ["app-2", "app-1", "q-1", "run-new", "run-4"],
      "live strip must sort approval > question > running, recency descending",
    );

    // Overflow button shows total live count (7) and calls onFocusLiveActivityInGraph
    const moreBtn = strip.querySelector(
      '[data-testid="sidebar-live-strip-more"]',
    );
    assert.ok(moreBtn, "expected 查看全部 (7) overflow button");
    assert.equal(moreBtn.textContent.trim(), "查看全部 (7)");
    h.click(moreBtn);
    assert.equal(focusLiveClicks, 1);

    // Left-click selects session
    h.click(rows[0]!);
    assert.deepEqual(selectedSessions, ["app-2"]);

    // Right-click opens SessionContextMenu
    h.contextMenu(rows[0]!);
    const ctxMenu = h.container.querySelector(".session-context-menu");
    assert.ok(
      ctxMenu,
      "right-clicking a live strip row must open SessionContextMenu",
    );
  } finally {
    h.unmount();
  }
});

test("P2-C: workspaces default to 1-level collapsed with peripheral dot only for running/attention, auto-expand active workspace, and per-Work .sidebar-work-sessions toggles independently", () => {
  const workActive = makeWork("wrk_active_1", {
    title: "图谱工作台",
    status: "active",
    traits: { workspaces: ["metis"] },
  });
  const workBlocked = makeWork("wrk_blocked_1", {
    title: "鉴权冲突修复",
    status: "blocked",
    traits: { workspaces: ["metis"] },
  });
  const workAttention = makeWork("wrk_attn_1", {
    title: "数据库迁移审批",
    status: "active",
    traits: { workspaces: ["metis"] },
  });
  const workDone = makeWork("wrk_done_1", {
    title: "旧版协议清理",
    status: "done",
    traits: { workspaces: ["metis"] },
  });
  const workUnmounted = makeWork("wrk_unmounted_1", {
    title: "个人复盘备忘",
    status: "shaping",
    workspaceMountId: null,
    traits: {},
  });

  const sesActiveBound = makeSession("s-bound-1", {
    title: "Bound Worker 1",
    project: "metis",
    status: "idle",
  });
  const sesActiveBound2 = makeSession("s-bound-2", {
    title: "Bound Worker 2",
    project: "metis",
    status: "idle",
  });
  const sesBlockedBound = makeSession("s-blocked-1", {
    title: "Blocked Session",
    project: "metis",
    status: "idle",
  });
  const sesAttentionBound = makeSession("s-attn-1", {
    title: "Migration Approval Session",
    project: "metis",
    status: "question",
  });
  const sesNotesUnread = makeSession("s-notes-unread", {
    title: "Notes Unread",
    project: "notes",
    cwd: "/work/notes",
    status: "idle",
    unread: true,
  });
  const sesRemoteRunning = makeSession("s-remote-run", {
    title: "Nix Rebuild",
    hostId: "remote-1",
    hostName: "gpu-box",
    isRemote: true,
    project: "infra-nix",
    cwd: "/srv/infra-nix",
    status: "running",
  });

  const snap = makeSnapshot({
    hosts: [
      makeHost(),
      makeHost({
        id: "remote-1",
        name: "gpu-box",
        isLocal: false,
        projects: ["infra-nix"],
        workspaceEntries: [
          {
            id: "ws-infra",
            project: "infra-nix",
            cwd: "/srv/infra-nix",
            isGitRepo: true,
            pathExists: true,
          },
        ],
      }),
    ],
    sessions: [
      sesActiveBound,
      sesActiveBound2,
      sesBlockedBound,
      sesAttentionBound,
      sesNotesUnread,
      sesRemoteRunning,
    ],
    workByNode: {
      local: {
        status: "ready",
        works: [workActive, workBlocked, workAttention, workDone, workUnmounted],
        bridge: {
          connectedClusters: [],
          standaloneWorks: [
            {
              work: workUnmounted,
              workspaces: [],
              mount: null,
              boundSessionIds: [],
              pendingInteractions: [],
            },
          ],
          sessionBindings: {
            [sesActiveBound.id]: workActive.id,
            [sesActiveBound2.id]: workActive.id,
            [sesBlockedBound.id]: workBlocked.id,
            [sesAttentionBound.id]: workAttention.id,
          },
          pendingInteractions: [],
        },
      },
    },
  });

  const selectedWorks: WorkId[] = [];
  const graphFocusedProjects: string[] = [];
  const h = mountSidebar({
    snapshot: snap,
    canvasMode: "work_ledger",
    onSelectWorkId: (wid) => selectedWorks.push(wid),
    onFocusWorkspaceInGraph: (proj) => graphFocusedProjects.push(proj),
  });

  try {
    // 1. At rest on L0: ALL workspaces default to 1-level collapsed
    const wsHeaders = h.container.querySelectorAll(
      '[data-tree-node-kind="workspace"]',
    );
    assert.equal(wsHeaders.length, 3);
    for (const header of wsHeaders) {
      assert.equal(
        header.getAttribute("aria-expanded"),
        "false",
        `workspace ${header.getAttribute("data-workspace-project")} must default to collapsed`,
      );
    }
    assert.equal(
      h.container.querySelector('[data-testid="sidebar-ws-works-metis"]'),
      null,
      "collapsed workspace must not mount inner work subtree",
    );

    // 2. Peripheral dot appears ONLY when running/attention (infra-nix running -> dot; notes unread -> NO dot)
    assert.ok(
      h.container.querySelector('[data-testid="ws-peripheral-dot-infra-nix"]'),
      "running remote workspace must show minimal peripheral dot",
    );
    assert.equal(
      h.container.querySelector('[data-testid="ws-peripheral-dot-notes"]'),
      null,
      "unread-only idle workspace must NOT show peripheral dot (Calm UI)",
    );

    // Remote host pill renders on infra-nix, NOT on local metis
    const infraHeader = h.container.querySelector(
      '[data-workspace-project="infra-nix"]',
    )!;
    assert.ok(infraHeader.querySelector(".ws-host-pill"));
    const metisHeader = h.container.querySelector(
      '[data-workspace-project="metis"]',
    )!;
    assert.equal(metisHeader.querySelector(".ws-host-pill"), null);

    // 3. Trailing 未绑定目录 (1) defaults to collapsed single-row disclosure
    const unmountedToggle = h.container.querySelector(
      '[data-testid="sidebar-unmounted-works-toggle"]',
    );
    assert.ok(unmountedToggle, "expected single-row 未绑定目录 disclosure");
    assert.equal(unmountedToggle.getAttribute("aria-expanded"), "false");
    assert.equal(
      h.container.querySelector('[data-testid="sidebar-work-row-wrk_unmounted_1"]'),
      null,
    );

    // Clicking 未绑定目录 expands it cleanly
    h.click(unmountedToggle);
    assert.equal(unmountedToggle.getAttribute("aria-expanded"), "true");
    assert.ok(
      h.container.querySelector('[data-testid="sidebar-work-row-wrk_unmounted_1"]'),
    );

    // 4. L0 workspace row click calls onFocusWorkspaceInGraph (zero nested control room!)
    h.click(metisHeader);
    assert.deepEqual(graphFocusedProjects, ["metis"]);
    assert.equal(
      metisHeader.getAttribute("aria-expanded"),
      "false",
      "clicking workspace body on L0 focuses graph without forcing subtree expansion",
    );

    // 5. Clicking metis chevron expands metis in-place
    h.click(metisHeader.querySelector(".ws-tree-chevron"));
    assert.equal(metisHeader.getAttribute("aria-expanded"), "true");

    // Done works under metis remain collapsed single-row disclosure: 已完成 (1)
    const doneToggle = h.container.querySelector(
      '[data-testid="sidebar-done-works-toggle-metis"]',
    );
    assert.ok(doneToggle);
    assert.equal(doneToggle.getAttribute("aria-expanded"), "false");
    assert.ok(doneToggle.textContent.includes("已完成 (1)"));
    assert.equal(
      h.container.querySelector('[data-testid="sidebar-work-row-wrk_done_1"]'),
      null,
    );

    // 6. Per-Work collapsible .sidebar-work-sessions:
    // - wrk_active_1 (2 idle bound sessions) defaults to COLLAPSED with count badge "2"
    const activeWorkToggle = h.container.querySelector(
      '[data-testid="sidebar-work-toggle-wrk_active_1"]',
    );
    assert.ok(activeWorkToggle, "expected independent left chevron on Work row");
    assert.equal(activeWorkToggle.getAttribute("aria-expanded"), "false");
    assert.equal(
      h.container.querySelector(
        '[data-testid="sidebar-work-session-count-wrk_active_1"]',
      )?.textContent,
      "2",
    );
    assert.equal(
      h.container.querySelector(
        '[data-testid="sidebar-work-sessions-wrk_active_1"]',
      ),
      null,
      ".sidebar-work-sessions must default to collapsed",
    );

    // - wrk_blocked_1 (blocked Work) and wrk_attn_1 (question/approval session) auto-expand!
    assert.ok(
      h.container.querySelector(
        '[data-testid="sidebar-work-sessions-wrk_blocked_1"]',
      ),
      "blocked Work with bound session must auto-expand its bound sessions",
    );
    assert.ok(
      h.container.querySelector(
        '[data-testid="sidebar-work-sessions-wrk_attn_1"]',
      ),
      "Work containing approval/question bound session must auto-expand its bound sessions",
    );

    // Clicking Work title opens L2 WITHOUT expanding .sidebar-work-sessions
    const activeWorkMain = h.container.querySelector(
      '[data-testid="sidebar-work-row-wrk_active_1"] .sidebar-work-main',
    );
    h.click(activeWorkMain);
    assert.deepEqual(selectedWorks, ["wrk_active_1"]);
    assert.equal(
      h.container.querySelector(
        '[data-testid="sidebar-work-sessions-wrk_active_1"]',
      ),
      null,
      "clicking Work title must not toggle bound sessions collapse",
    );

    // Clicking Work chevron expands .sidebar-work-sessions WITHOUT triggering onSelectWorkId
    h.click(activeWorkToggle);
    assert.deepEqual(selectedWorks, ["wrk_active_1"]);
    assert.equal(activeWorkToggle.getAttribute("aria-expanded"), "true");
    assert.ok(
      h.container.querySelector(
        '[data-testid="sidebar-work-sessions-wrk_active_1"]',
      ),
    );

    // Clicking Work chevron again collapses .sidebar-work-sessions
    h.click(activeWorkToggle);
    assert.equal(activeWorkToggle.getAttribute("aria-expanded"), "false");
    assert.equal(
      h.container.querySelector(
        '[data-testid="sidebar-work-sessions-wrk_active_1"]',
      ),
      null,
    );

    // 7. Auto-expand when active session is inside metis -> wrk_active_1 in L3 mode
    h.click(metisHeader.querySelector(".ws-tree-chevron")); // collapse metis first
    assert.equal(metisHeader.getAttribute("aria-expanded"), "false");
    h.render({
      canvasMode: "session",
      snapshot: { ...snap, activeSessionId: sesActiveBound.id },
    });
    assert.equal(
      h.container
        .querySelector('[data-workspace-project="metis"]')
        ?.getAttribute("aria-expanded"),
      "true",
      "workspace containing active session must auto-expand",
    );
    assert.equal(
      h.container
        .querySelector('[data-workspace-project="notes"]')
        ?.getAttribute("aria-expanded"),
      "false",
      "sibling workspace without active session must remain collapsed",
    );
    assert.ok(
      h.container.querySelector(
        '[data-testid="sidebar-work-sessions-wrk_active_1"]',
      ),
      "Work containing active session must auto-expand its bound sessions",
    );

    // 8. L2/L3 workspace row click toggles expand/collapse in-place & updates activeWorkspace
    const notesHeader = h.container.querySelector(
      '[data-workspace-project="notes"]',
    )!;
    h.click(notesHeader);
    assert.equal(notesHeader.getAttribute("aria-expanded"), "true");
    assert.equal(h.selectWorkspaceCalls.length, 1);
    assert.equal(h.selectWorkspaceCalls[0]!.ctx.project, "notes");
    assert.equal(
      h.selectWorkspaceCalls[0]!.opts?.selectRecentSession,
      false,
      "L2/L3 workspace click updates activeWorkspace without hijacking session",
    );

    // 9. Right-click WorkspaceGroupMenu preserves actions + adds 在全局图谱中查看
    h.contextMenu(notesHeader);
    const wsMenu = h.container.querySelector(
      '[data-testid="workspace-group-menu"]',
    );
    assert.ok(wsMenu, "expected preserved WorkspaceGroupMenu");
    assert.ok(wsMenu.textContent.includes("新建会话"));
    assert.ok(wsMenu.textContent.includes("在全局图谱中查看"));
    assert.ok(wsMenu.textContent.includes("复制路径"));
    assert.ok(wsMenu.textContent.includes("从列表移除"));
    h.click(wsMenu.querySelector('[data-testid="workspace-menu-focus-graph"]'));
    assert.deepEqual(graphFocusedProjects, ["metis", "notes"]);

    // 10. Zero of the 29 BANNED_JARGON terms in rendered visible copy
    const visibleText = h.container.textContent;
    for (const term of BANNED_JARGON) {
      assert.equal(
        visibleText.includes(term),
        false,
        `Sidebar visible copy must not contain banned jargon "${term}"`,
      );
    }
  } finally {
    h.unmount();
  }
});

test("P2-C: keyboard arrow traversal navigates cleanly across live strip, collapsed workspaces, works, and unmounted disclosure", () => {
  const workA = makeWork("wrk_kb_1", {
    title: "键盘巡航验证",
    status: "active",
    traits: { workspaces: ["metis"] },
  });
  const boundSes = makeSession("s-kb-bound", {
    title: "KB Bound",
    project: "metis",
    status: "idle",
  });
  const runSes = makeSession("s-kb-live", {
    title: "KB Live Run",
    project: "notes",
    cwd: "/work/notes",
    status: "running",
  });

  const snap = makeSnapshot({
    sessions: [boundSes, runSes],
    workByNode: {
      local: {
        status: "ready",
        works: [workA],
        bridge: {
          connectedClusters: [],
          standaloneWorks: [],
          sessionBindings: { [boundSes.id]: workA.id },
          pendingInteractions: [],
        },
      },
    },
  });

  const h = mountSidebar({
    snapshot: snap,
    canvasMode: "work_ledger",
  });

  try {
    // Primary focus lands on first visible navigable row (live::s-kb-live)
    const primaryEl = h.container.querySelector('[data-focus-primary="true"]');
    assert.ok(primaryEl, "expected data-focus-primary=true for Mod+1 region");
    assert.equal(
      primaryEl.getAttribute("data-tree-node-id"),
      "live::s-kb-live",
    );

    // Focus live row and arrow-down to metis workspace
    act(() => {
      primaryEl.focus();
    });
    h.pressKey("ArrowDown");
    assert.equal(
      h.win.document.activeElement?.getAttribute("data-workspace-project"),
      "metis",
    );

    // ArrowRight expands metis workspace; second ArrowRight focuses work row
    h.pressKey("ArrowRight");
    assert.equal(
      h.container
        .querySelector('[data-workspace-project="metis"]')
        ?.getAttribute("aria-expanded"),
      "true",
    );
    h.pressKey("ArrowRight");
    assert.equal(
      h.win.document.activeElement?.getAttribute("data-tree-node-id"),
      "work::local::wrk_kb_1",
    );

    // ArrowRight on work row expands its bound sessions; second ArrowRight focuses bound session
    h.pressKey("ArrowRight");
    assert.ok(
      h.container.querySelector('[data-testid="sidebar-work-sessions-wrk_kb_1"]'),
    );
    h.pressKey("ArrowRight");
    assert.equal(
      h.win.document.activeElement?.getAttribute("data-session-id"),
      "s-kb-bound",
    );

    // ArrowLeft returns to parent work row, second ArrowLeft collapses bound sessions
    h.pressKey("ArrowLeft");
    assert.equal(
      h.win.document.activeElement?.getAttribute("data-tree-node-id"),
      "work::local::wrk_kb_1",
    );
    h.pressKey("ArrowLeft");
    assert.equal(
      h.container.querySelector('[data-testid="sidebar-work-sessions-wrk_kb_1"]'),
      null,
    );
  } finally {
    h.unmount();
  }
});

test("D2: Sidebar eliminates reviewer session leakage and folds completed reviews into collapsible 审查记录 (N) with Active Peek", () => {
  const workPlan = makeWork("wrk_rev_fold", {
    title: "方案评审归属测试",
    status: "plan_review",
    traits: { workspaces: ["metis"] },
  });
  const plannerSes = makeSession("s-rev-planner", {
    title: "架构规划对话",
    project: "metis",
    roleId: "planner",
    status: "idle",
  });
  const runningRevSes = makeSession("s-rev-running", {
    title: "[审查] 方案评审归属测试",
    project: "metis",
    roleId: "reviewer",
    status: "running",
  });
  const doneRevSes = makeSession("s-rev-done", {
    title: "[审查] 历史规格评审",
    project: "metis",
    roleId: "reviewer",
    status: "idle",
  });
  const histOrphanRevSes = makeSession("s-rev-hist-orphan", {
    title: "[审查] 历史孤儿审查",
    project: "other-unregistered",
    cwd: "/unregistered/dir",
    roleId: "reviewer",
    status: "idle",
  });

  const snap = makeSnapshot({
    sessions: [plannerSes, runningRevSes, doneRevSes, histOrphanRevSes],
    activeSessionId: plannerSes.id,
    workByNode: {
      local: {
        status: "ready",
        works: [workPlan],
        bridge: {
          connectedClusters: [],
          standaloneWorks: [],
          sessionBindings: {
            [plannerSes.id]: workPlan.id,
            [runningRevSes.id]: workPlan.id,
            [doneRevSes.id]: workPlan.id,
          },
          pendingInteractions: [],
        },
      },
    },
  });

  const h = mountSidebar({
    snapshot: snap,
    canvasMode: "session",
  });

  try {
    // 1. Historical [审查] reviewer session NEVER leaks into 未归属目录对话 / 独立对话
    assert.equal(
      h.container.querySelector(`[data-session-id="${histOrphanRevSes.id}"]`),
      null,
      "historical [审查] reviewer session must not leak into standalone or unmatched buckets",
    );

    // 2. Active bound session auto-expands Work sessions; running reviewer shows via Active Peek;
    // completed reviewer is collapsed inside 审查记录 (1)
    const workSessionsEl = h.container.querySelector(
      `[data-testid="sidebar-work-sessions-${workPlan.id}"]`,
    );
    assert.ok(workSessionsEl, "Work sessions must auto-expand for active bound session");
    assert.ok(
      workSessionsEl.querySelector(`[data-session-id="${runningRevSes.id}"]`),
      "running reviewer must surface via Active Peek",
    );
    assert.equal(
      workSessionsEl.querySelector(
        `[data-testid="sidebar-work-reviews-list-${workPlan.id}"]`,
      ),
      null,
      "completed review sessions must collapse by default",
    );
    const reviewsToggle = workSessionsEl.querySelector(
      `[data-testid="sidebar-work-reviews-toggle-${workPlan.id}"]`,
    );
    assert.ok(reviewsToggle, "expected 审查记录 (1) toggle button");
    assert.ok(reviewsToggle.textContent.includes("审查记录 (1)"));

    // 3. Clicking 审查记录 (1) expands completed review session
    h.click(reviewsToggle);
    const reviewsList = workSessionsEl.querySelector(
      `[data-testid="sidebar-work-reviews-list-${workPlan.id}"]`,
    );
    assert.ok(reviewsList, "clicking toggle must expand completed review list");
    assert.ok(
      reviewsList.querySelector(`[data-session-id="${doneRevSes.id}"]`),
      "completed review session must be rendered inside expanded 审查记录 list",
    );
  } finally {
    h.unmount();
  }
});
